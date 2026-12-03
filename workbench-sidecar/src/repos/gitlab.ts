import { createHash, randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, readdir, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { SidecarError } from "../errors.ts";
import type { Logger } from "../shared/logger.ts";
import type { SecretStatus, SecretStore } from "../shared/secrets.ts";
import { isRecord } from "../util.ts";
import { GitCloneProgressTracker } from "./cloneProgress.ts";
import { runCommand, type ExecCommandRunner } from "./exec.ts";
import type {
  GitLabConfigStatus,
  GitLabConnectionTestResult,
  GitLabMintTokenResult,
  RepositoryCloneProgress,
  RepositoryCloneResult,
  RepositoryEntry,
  RepositoryVisibility,
} from "./types.ts";

export const GITLAB_TOKEN_SECRET_NAME = "gitlab-token";

const MAX_GITLAB_MEMBER_PAGES = 5;
const GITLAB_PER_PAGE = 100;
const GITLAB_SEARCH_PER_PAGE = 50;
const SSH_HOST_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const REPO_PATH_SEGMENT = /^[A-Za-z0-9._-]+$/u;
const MAX_CONTROL_SOCKET_PATH_LEN = 85;

export function resolveSshControlSocketPath(sshHost: string): {
  readonly dir: string;
  readonly socketPath: string;
} {
  let uid = "u";
  try {
    const rawUid = os.userInfo().uid;
    if (typeof rawUid === "number" && rawUid >= 0) uid = String(rawUid);
  } catch {
    uid = "u";
  }
  const hash = createHash("sha256").update(sshHost).digest("hex").slice(0, 12);
  const primaryDir = path.join(os.tmpdir(), `t3-ssh-${uid}`);
  const primaryPath = path.join(primaryDir, `m-${hash}`);
  if (primaryPath.length <= MAX_CONTROL_SOCKET_PATH_LEN) {
    return { dir: primaryDir, socketPath: primaryPath };
  }
  const fallbackDir = path.join("/tmp", `t3-ssh-${uid}`);
  return { dir: fallbackDir, socketPath: path.join(fallbackDir, `m-${hash}`) };
}

export interface GitLabSettingsView {
  readonly baseUrl: string;
  readonly sshHost: string;
}

export interface GitLabProviderOptions {
  readonly dataDir: string;
  readonly homeDir: string;
  readonly secrets: SecretStore;
  readonly logger: Logger;
  readonly getSettings: () => Promise<GitLabSettingsView>;
  readonly timeoutMs?: number;
  readonly cloneTimeoutMs?: number;
  readonly runner?: ExecCommandRunner;
}

export interface GitLabListResult {
  readonly items: readonly RepositoryEntry[];
  readonly account: string | null;
}

export interface PreparedGitLabCloneTarget {
  readonly host: string;
  readonly sshHost: string;
  readonly safeSshUrl: string;
  readonly resolvedDest: string;
  readonly destExisted: boolean;
}

export function extractGitLabHost(baseUrl: string): string {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new SidecarError("invalid_setting", "GitLab 地址格式无效。", 400);
  }
  const host = url.hostname.trim().toLowerCase();
  if (!host || !/^[a-z0-9.-]+$/u.test(host) || host.startsWith("-")) {
    throw new SidecarError("invalid_setting", "GitLab 主机名格式无效。", 400);
  }
  return host;
}

export function assertValidSshHost(sshHost: string): string {
  const trimmed = sshHost.trim();
  if (!SSH_HOST_PATTERN.test(trimmed)) {
    throw new SidecarError("invalid_setting", "Mac SSH 别名格式无效。", 400);
  }
  return trimmed;
}

function escapeCurlConfigValue(value: string, label: string): string {
  if (/[\r\n\0]/u.test(value)) {
    throw new SidecarError("invalid_request", `${label} 包含非法控制字符。`, 400);
  }
  return value.replace(/\\/gu, "\\\\").replace(/"/gu, '\\"');
}

export function buildCurlConfigStdin(url: string, token: string | null): string {
  const lines = [`url = "${escapeCurlConfigValue(url, "URL")}"`];
  if (token) {
    lines.push(`header = "PRIVATE-TOKEN: ${escapeCurlConfigValue(token, "Token")}"`);
  }
  return `${lines.join("\n")}\n`;
}

export function validateGitLabSshUrl(rawUrl: string, expectedHost: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed || /\s/u.test(trimmed) || trimmed.startsWith("-")) {
    throw new SidecarError("invalid_request", "仓库 SSH 地址格式无效。", 400);
  }
  const normalizedExpected = expectedHost.trim().toLowerCase();

  let repoPath: string | null = null;
  const scpMatch = /^git@([a-z0-9.-]+):([^:\s]+)$/iu.exec(trimmed);
  if (scpMatch) {
    const host = (scpMatch[1] ?? "").toLowerCase();
    if (host !== normalizedExpected) {
      throw new SidecarError(
        "invalid_request",
        `仓库地址主机 ${host} 与当前配置的 GitLab 主机 ${normalizedExpected} 不一致。`,
        400,
      );
    }
    repoPath = scpMatch[2] ?? "";
  } else if (/^ssh:\/\//iu.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new SidecarError("invalid_request", "仓库 SSH 地址格式无效。", 400);
    }
    if (parsed.hostname.toLowerCase() !== normalizedExpected) {
      throw new SidecarError(
        "invalid_request",
        `仓库地址主机 ${parsed.hostname} 与当前配置的 GitLab 主机 ${normalizedExpected} 不一致。`,
        400,
      );
    }
    if (parsed.username !== "git" || parsed.password || parsed.search || parsed.hash) {
      throw new SidecarError("invalid_request", "仓库 SSH 地址包含不支持的参数。", 400);
    }
    repoPath = parsed.pathname.replace(/^\/+/u, "");
  }

  if (!repoPath) {
    throw new SidecarError("invalid_request", "仅支持配置主机下的 GitLab SSH 地址。", 400);
  }
  const stripped = repoPath.replace(/\.git$/iu, "");
  const segments = stripped.split("/");
  if (
    segments.length < 2 ||
    segments.some(
      (segment) =>
        segment.length === 0 ||
        segment === "." ||
        segment === ".." ||
        segment.startsWith("-") ||
        !REPO_PATH_SEGMENT.test(segment),
    )
  ) {
    throw new SidecarError("invalid_request", "仓库路径包含非法字符。", 400);
  }
  return trimmed;
}

export function resolveCloneDestination(rawDestination: string, homeDir: string): string {
  const trimmed = rawDestination.trim();
  if (!trimmed || /[\0\r\n]/u.test(trimmed)) {
    throw new SidecarError("invalid_request", "目标目录路径无效。", 400);
  }
  const normalizedHome = path.resolve(homeDir);
  let expanded = trimmed;
  if (trimmed === "~") {
    expanded = normalizedHome;
  } else if (trimmed.startsWith("~/")) {
    expanded = path.join(normalizedHome, trimmed.slice(2));
  }
  if (!path.isAbsolute(expanded)) {
    throw new SidecarError("invalid_request", "克隆目标路径必须是绝对路径。", 400);
  }
  const resolved = path.resolve(expanded);
  if (resolved === "/" || resolved === normalizedHome) {
    throw new SidecarError(
      "invalid_request",
      "不能直接克隆到根目录或用户主目录，请指定子目录。",
      400,
    );
  }
  return resolved;
}

export function buildMacSshWrapperScript(): string {
  return [
    "#!/bin/sh",
    "set -eu",
    'if [ "$#" -lt 2 ]; then',
    '  echo "Usage: mac-gitlab-ssh.sh <mac-ssh-host> [ssh-args...]" >&2',
    "  exit 2",
    "fi",
    'MAC_HOST="$1"',
    "shift",
    'case "$MAC_HOST" in',
    '  ""|-*|*[!A-Za-z0-9._-]*)',
    '    echo "Invalid Mac SSH host alias." >&2',
    "    exit 2",
    "    ;;",
    "esac",
    'quoted=""',
    'for arg in "$@"; do',
    "  esc=$(printf '%s' \"$arg\" | sed \"s/'/'\\\\\\\\''/g\")",
    "  quoted=\"$quoted '$esc'\"",
    "done",
    'exec ssh -o BatchMode=yes -T -- "$MAC_HOST" "exec ssh -o BatchMode=yes -T$quoted"',
    "",
  ].join("\n");
}

function readText(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  return typeof value === "string" ? value.trim() : "";
}

function parseGitLabVisibility(record: Record<string, unknown>): RepositoryVisibility {
  const raw = readText(record, "visibility").toLowerCase();
  if (raw === "private" || raw === "internal" || raw === "public") return raw;
  return "private";
}

export function mapGitLabRepository(
  raw: unknown,
  host: string,
  baseUrl: string,
): RepositoryEntry | null {
  if (!isRecord(raw)) return null;
  const fullName = readText(raw, "path_with_namespace");
  const pathName = readText(raw, "path");
  const rawName = readText(raw, "name");
  const name = pathName || rawName;
  if (!fullName || !name) return null;
  const rawNameWithNamespace = readText(raw, "name_with_namespace");
  const displayName =
    rawName && rawName.toLowerCase() !== name.toLowerCase()
      ? rawName
      : rawNameWithNamespace &&
          rawNameWithNamespace.replace(/\s*\/\s*/gu, "/").toLowerCase() !== fullName.toLowerCase()
        ? rawNameWithNamespace
        : undefined;
  const idVal =
    typeof raw.id === "number" || typeof raw.id === "string"
      ? String(raw.id)
      : fullName.toLowerCase();
  const namespace = isRecord(raw.namespace) ? raw.namespace : null;
  const owner =
    (namespace ? readText(namespace, "full_path") || readText(namespace, "path") : "") ||
    fullName.split("/").slice(0, -1).join("/");
  const webUrl = readText(raw, "web_url") || `${baseUrl.replace(/\/+$/u, "")}/${fullName}`;
  const sshUrl = readText(raw, "ssh_url_to_repo") || `git@${host}:${fullName}.git`;
  const httpUrl = readText(raw, "http_url_to_repo") || `${webUrl}.git`;
  const updatedAt = readText(raw, "last_activity_at") || readText(raw, "updated_at") || null;
  const defaultBranch = readText(raw, "default_branch") || null;

  return {
    id: `gitlab:${idVal}`,
    source: "gitlab",
    host,
    fullName,
    name,
    ...(displayName ? { displayName } : {}),
    owner,
    description: readText(raw, "description"),
    visibility: parseGitLabVisibility(raw),
    archived: raw.archived === true,
    defaultBranch,
    webUrl,
    cloneUrl: sshUrl,
    sshUrl,
    httpUrl,
    updatedAt,
    cloneTransport: "mac-ssh",
  };
}

export function parseGitLabWelcomeUser(text: string): string | null {
  const match = /Welcome to GitLab,\s*@([A-Za-z0-9._-]+)!/u.exec(text);
  return match?.[1] ?? null;
}

export function parseMintedPersonalAccessToken(text: string): string | null {
  const match = /^Token:\s*(\S+)\s*$/mu.exec(text);
  const token = match?.[1]?.trim() ?? "";
  if (!token || token.length < 8 || /\s/u.test(token)) return null;
  return token;
}

export class GitLabRepositoryProvider {
  readonly #dataDir: string;
  readonly #homeDir: string;
  readonly #secrets: SecretStore;
  readonly #logger: Logger;
  readonly #getSettings: () => Promise<GitLabSettingsView>;
  readonly #timeoutMs: number;
  readonly #cloneTimeoutMs: number;
  readonly #runner: ExecCommandRunner;

  constructor(options: GitLabProviderOptions) {
    this.#dataDir = options.dataDir;
    this.#homeDir = options.homeDir;
    this.#secrets = options.secrets;
    this.#logger = options.logger;
    this.#getSettings = options.getSettings;
    this.#timeoutMs = options.timeoutMs ?? 20_000;
    this.#cloneTimeoutMs = options.cloneTimeoutMs ?? 15 * 60_000;
    this.#runner = options.runner ?? runCommand;
  }

  async getStatus(): Promise<GitLabConfigStatus> {
    const settings = await this.#getSettings();
    const token = await this.#secrets.status(GITLAB_TOKEN_SECRET_NAME);
    return {
      baseUrl: settings.baseUrl,
      host: extractGitLabHost(settings.baseUrl),
      sshHost: assertValidSshHost(settings.sshHost),
      token,
    };
  }

  async saveToken(
    rawToken: string,
  ): Promise<{ readonly token: SecretStatus; readonly username: string | null }> {
    const trimmed = rawToken.trim();
    if (trimmed.length < 8 || trimmed.length > 512 || /\s/u.test(trimmed)) {
      throw new SidecarError(
        "invalid_secret",
        "GitLab Token 格式无效（长度需在 8～512 位且不含空白）。",
        400,
      );
    }
    const settings = await this.#getSettings();
    const user = await this.#verifyApiToken(settings, trimmed);
    const status = await this.#secrets.set(GITLAB_TOKEN_SECRET_NAME, trimmed);
    void this.#logger.info("gitlab_token_saved", { host: extractGitLabHost(settings.baseUrl) });
    return { token: status, username: user.username };
  }

  async clearToken(): Promise<SecretStatus> {
    const status = await this.#secrets.clear(GITLAB_TOKEN_SECRET_NAME);
    void this.#logger.info("gitlab_token_cleared", {});
    return status;
  }

  async testConnection(): Promise<GitLabConnectionTestResult> {
    const settings = await this.#getSettings();
    const host = extractGitLabHost(settings.baseUrl);
    const sshHost = assertValidSshHost(settings.sshHost);

    let sshOk = false;
    let sshUser: string | null = null;
    let sshError: string | null = null;
    try {
      const greeting = await this.#runMacSshGitLab(sshHost, host, []);
      const combined = `${greeting.stdout}\n${greeting.stderr}`;
      sshUser = parseGitLabWelcomeUser(combined);
      if (sshUser) {
        sshOk = true;
      } else {
        sshError = truncateError(combined || `SSH 退出码 ${String(greeting.exitCode)}`);
      }
    } catch (error) {
      sshError = error instanceof Error ? error.message : "无法通过 Mac SSH 连接内网 GitLab。";
    }

    const token = await this.#secrets.read(GITLAB_TOKEN_SECRET_NAME);
    if (!token) {
      return {
        ok: sshOk,
        sshOk,
        apiOk: false,
        username: sshUser,
        message: sshOk
          ? `Mac SSH 到 ${host} 正常（@${sshUser ?? "unknown"}），尚未配置只读 Token（用于模糊搜索私有仓库）。`
          : `Mac SSH 到 ${host} 失败：${sshError ?? "连接超时"}`,
      };
    }

    try {
      const apiUser = await this.#verifyApiToken(settings, token);
      const username = apiUser.username ?? sshUser;
      return {
        ok: sshOk,
        sshOk,
        apiOk: true,
        username,
        message: sshOk
          ? `连接正常：API 与 Mac SSH 均已就绪（@${username ?? "unknown"}）。`
          : `API Token 有效（@${username ?? "unknown"}），但 Mac SSH 克隆通道异常：${sshError ?? "连接失败"}`,
      };
    } catch (error) {
      const apiErr = error instanceof Error ? error.message : "API Token 校验失败。";
      return {
        ok: false,
        sshOk,
        apiOk: false,
        username: sshUser,
        message: sshOk
          ? `Mac SSH 正常（@${sshUser ?? "unknown"}），但 GitLab API Token 校验失败：${apiErr}`
          : `SSH 与 API 均失败：${sshError ?? apiErr}`,
      };
    }
  }

  async mintTokenViaSsh(): Promise<GitLabMintTokenResult> {
    const settings = await this.#getSettings();
    const host = extractGitLabHost(settings.baseUrl);
    const sshHost = assertValidSshHost(settings.sshHost);
    const stamp = new Date().toISOString().slice(0, 10).replaceAll("-", "");
    const tokenName = `t3code-repos-${stamp}`;

    const attempts: ReadonlyArray<{ readonly ttl: number; readonly label: string }> = [
      { ttl: 365, label: "有效期 365 天" },
      { ttl: 30, label: "有效期 30 天" },
    ];

    let lastFailure = "内网 GitLab 未返回有效 Token。";
    for (const attempt of attempts) {
      const out = await this.#runMacSshGitLab(sshHost, host, [
        "personal_access_token",
        tokenName,
        "read_api",
        String(attempt.ttl),
      ]);
      const combined = `${out.stdout}\n${out.stderr}`;
      const token = parseMintedPersonalAccessToken(out.stdout);
      if (out.exitCode === 0 && token) {
        const verified = await this.#verifyApiToken(settings, token);
        const status = await this.#secrets.set(GITLAB_TOKEN_SECRET_NAME, token);
        void this.#logger.info("gitlab_token_minted_via_ssh", { host, ttlDays: attempt.ttl });
        return {
          token: status,
          username: verified.username,
          expiresNote: `已生成只读 Token（read_api，${attempt.label}）`,
        };
      }
      lastFailure = truncateError(combined || `exit ${String(out.exitCode)}`);
      if (!/ttl|expir|lifetime|max/iu.test(combined)) {
        break;
      }
    }

    throw new SidecarError(
      "gitlab_ssh_mint_failed",
      `通过 Mac SSH 生成 GitLab 只读 Token 失败：${lastFailure}`,
      502,
    );
  }

  async listBaseRepositories(): Promise<GitLabListResult> {
    const settings = await this.#getSettings();
    const token = await this.#secrets.read(GITLAB_TOKEN_SECRET_NAME);
    if (!token) {
      throw new SidecarError(
        "gitlab_token_missing",
        "尚未配置内网 GitLab 只读 Token（read_api）。",
        401,
      );
    }

    const host = extractGitLabHost(settings.baseUrl);
    const repos: RepositoryEntry[] = [];
    const seen = new Set<string>();
    const addBatch = (rawList: unknown[]) => {
      for (const item of rawList) {
        const mapped = mapGitLabRepository(item, host, settings.baseUrl);
        if (!mapped || seen.has(mapped.id)) continue;
        seen.add(mapped.id);
        repos.push(mapped);
      }
    };

    // Fetch page 1 first to establish the ControlMaster SSH connection cleanly, then reuse it in parallel.
    const firstPage = await this.#fetchApiArray(
      settings,
      `/api/v4/projects?membership=true&simple=true&archived=false&order_by=last_activity_at&sort=desc&per_page=${String(GITLAB_PER_PAGE)}&page=1`,
      token,
    );
    addBatch(firstPage);

    const remainingMemberPagesPromise: Promise<unknown[][]> =
      firstPage.length < GITLAB_PER_PAGE
        ? Promise.resolve([])
        : (async () => {
            const pages: unknown[][] = [];
            for (let page = 2; page <= MAX_GITLAB_MEMBER_PAGES; page += 1) {
              const batch = await this.#fetchApiArray(
                settings,
                `/api/v4/projects?membership=true&simple=true&archived=false&order_by=last_activity_at&sort=desc&per_page=${String(GITLAB_PER_PAGE)}&page=${String(page)}`,
                token,
              );
              pages.push(batch);
              if (batch.length < GITLAB_PER_PAGE) break;
            }
            return pages;
          })();

    // Also include recent visible internal/public repos so company repos the user can read are searchable immediately.
    const visibleBatchPromise: Promise<unknown[]> = this.#fetchApiArray(
      settings,
      `/api/v4/projects?simple=true&archived=false&order_by=last_activity_at&sort=desc&per_page=${String(GITLAB_PER_PAGE)}&page=1`,
      token,
    ).catch(() => []);

    const accountPromise: Promise<string | null> = this.#verifyApiToken(settings, token)
      .then((user) => user.username)
      .catch(() => null);

    const [remainingBatches, visibleBatch, account] = await Promise.all([
      remainingMemberPagesPromise,
      visibleBatchPromise,
      accountPromise,
    ]);
    for (const batch of remainingBatches) {
      addBatch(batch);
    }
    addBatch(visibleBatch);

    return { items: repos, account };
  }

  async searchRemoteRepositories(query: string): Promise<readonly RepositoryEntry[]> {
    const trimmed = query.trim();
    if (trimmed.length < 2) return [];
    const settings = await this.#getSettings();
    const token = await this.#secrets.read(GITLAB_TOKEN_SECRET_NAME);
    if (!token) return [];
    const host = extractGitLabHost(settings.baseUrl);
    const encoded = encodeURIComponent(trimmed);
    const batch = await this.#fetchApiArray(
      settings,
      `/api/v4/projects?search=${encoded}&simple=true&order_by=last_activity_at&sort=desc&per_page=${String(GITLAB_SEARCH_PER_PAGE)}`,
      token,
    );
    const items: RepositoryEntry[] = [];
    for (const raw of batch) {
      const mapped = mapGitLabRepository(raw, host, settings.baseUrl);
      if (mapped) items.push(mapped);
    }
    return items;
  }

  async prepareCloneTarget(input: {
    readonly sshUrl: string;
    readonly destinationPath: string;
  }): Promise<PreparedGitLabCloneTarget> {
    const settings = await this.#getSettings();
    const host = extractGitLabHost(settings.baseUrl);
    const sshHost = assertValidSshHost(settings.sshHost);
    const safeSshUrl = validateGitLabSshUrl(input.sshUrl, host);
    const resolvedDest = resolveCloneDestination(input.destinationPath, this.#homeDir);

    let destExisted = false;
    try {
      const stat = await lstat(resolvedDest);
      destExisted = true;
      if (!stat.isDirectory()) {
        throw new SidecarError("destination_exists", "目标路径已存在同名文件，请更换路径。", 409);
      }
      const existingEntries = await readdir(resolvedDest);
      if (existingEntries.length > 0) {
        throw new SidecarError(
          "destination_exists",
          "目标目录已存在且非空，请更换目录名或直接通过「本地文件夹」添加。",
          409,
        );
      }
    } catch (error) {
      if (error instanceof SidecarError) throw error;
      if (!isMissing(error)) {
        throw new SidecarError("destination_error", "无法检查目标克隆目录。", 500);
      }
    }

    return {
      host,
      sshHost,
      safeSshUrl,
      resolvedDest,
      destExisted,
    };
  }

  async executePreparedClone(
    target: PreparedGitLabCloneTarget,
    options?: {
      readonly onProgress?: (progress: RepositoryCloneProgress) => void;
      readonly signal?: AbortSignal;
      readonly now?: () => number;
    },
  ): Promise<RepositoryCloneResult> {
    const { host, sshHost, safeSshUrl, resolvedDest, destExisted } = target;
    const now = options?.now ?? (() => Date.now());
    const startedAtMs = now();
    const tracker = new GitCloneProgressTracker(0);

    const cleanupPartial = async () => {
      if (!destExisted) {
        await rm(resolvedDest, { recursive: true, force: true }).catch(() => undefined);
      }
    };

    if (options?.signal?.aborted) {
      await cleanupPartial();
      throw new SidecarError("clone_cancelled", "已取消克隆。", 409);
    }

    const parentDir = path.dirname(resolvedDest);
    await mkdir(parentDir, { recursive: true });
    const wrapperPath = await this.ensureMacSshWrapper();
    if (/['\r\n\0]/u.test(wrapperPath)) {
      throw new SidecarError("invalid_config", "SSH 中转脚本路径包含非法字符。", 500);
    }
    const sshCommand = `'${wrapperPath}' ${sshHost}`;

    let output;
    try {
      output = await this.#runner({
        command: "git",
        args: [
          "clone",
          "--progress",
          "-c",
          `core.sshCommand=${sshCommand}`,
          "--",
          safeSshUrl,
          resolvedDest,
        ],
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C", LANGUAGE: "C" },
        timeoutMs: this.#cloneTimeoutMs,
        ...(options?.signal ? { signal: options.signal } : {}),
        ...(options?.onProgress
          ? {
              onStderrChunk: (chunk: string) => {
                const progress = tracker.feed(chunk, Math.max(0, now() - startedAtMs));
                options.onProgress?.(progress);
              },
            }
          : {}),
      });
    } catch (error) {
      await cleanupPartial();
      if (options?.signal?.aborted) {
        throw new SidecarError("clone_cancelled", "已取消克隆。", 409);
      }
      if (isMissing(error)) {
        throw new SidecarError("git_unavailable", "本机未安装 git。", 503);
      }
      throw new SidecarError("clone_failed", "启动 git clone 失败。", 502);
    }

    if (output.cancelled || options?.signal?.aborted) {
      await cleanupPartial();
      throw new SidecarError("clone_cancelled", "已取消克隆。", 409);
    }

    if (output.timedOut || output.exitCode !== 0) {
      await cleanupPartial();
      if (output.timedOut) {
        throw new SidecarError(
          "clone_timeout",
          "通过 Mac SSH 克隆仓库超时，请检查 Mac 网络后重试。",
          504,
        );
      }
      const detail = truncateError(
        output.stderr || output.stdout || `exit ${String(output.exitCode)}`,
      );
      throw new SidecarError("clone_failed", `克隆内网 GitLab 仓库失败：${detail}`, 502);
    }

    if (options?.onProgress) {
      options.onProgress(tracker.markDone(Math.max(0, now() - startedAtMs)));
    }

    void this.#logger.info("gitlab_repo_cloned", {
      host,
      sshHost,
      destination: resolvedDest,
    });

    return {
      path: resolvedDest,
      remoteUrl: safeSshUrl,
      source: "gitlab",
      sshHost,
    };
  }

  async cloneRepository(input: {
    readonly sshUrl: string;
    readonly destinationPath: string;
    readonly onProgress?: (progress: RepositoryCloneProgress) => void;
    readonly signal?: AbortSignal;
  }): Promise<RepositoryCloneResult> {
    const target = await this.prepareCloneTarget({
      sshUrl: input.sshUrl,
      destinationPath: input.destinationPath,
    });
    return await this.executePreparedClone(target, {
      ...(input.onProgress ? { onProgress: input.onProgress } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
    });
  }

  async ensureMacSshWrapper(): Promise<string> {
    const binDir = path.join(this.#dataDir, "bin");
    const target = path.join(binDir, "mac-gitlab-ssh.sh");
    await mkdir(binDir, { recursive: true, mode: 0o700 });
    await chmod(binDir, 0o700).catch(() => undefined);
    const tmp = path.join(binDir, `.mac-gitlab-ssh.${randomUUID()}.tmp`);
    try {
      await writeFile(tmp, buildMacSshWrapperScript(), { mode: 0o700, flag: "wx" });
      await rename(tmp, target);
      await chmod(target, 0o700);
    } finally {
      await rm(tmp, { force: true }).catch(() => undefined);
    }
    return target;
  }

  async #verifyApiToken(
    settings: GitLabSettingsView,
    token: string,
  ): Promise<{ readonly username: string | null }> {
    const parsed = await this.#fetchApiJson(settings, "/api/v4/user", token);
    if (!isRecord(parsed)) {
      throw new SidecarError("gitlab_invalid_response", "GitLab 用户信息返回格式异常。", 502);
    }
    const username = readText(parsed, "username") || null;
    return { username };
  }

  async #fetchApiArray(
    settings: GitLabSettingsView,
    apiPath: string,
    token: string,
  ): Promise<unknown[]> {
    const parsed = await this.#fetchApiJson(settings, apiPath, token);
    if (!Array.isArray(parsed)) {
      throw new SidecarError("gitlab_invalid_response", "GitLab 仓库列表返回格式异常。", 502);
    }
    return parsed;
  }

  async #fetchApiJson(
    settings: GitLabSettingsView,
    apiPath: string,
    token: string,
  ): Promise<unknown> {
    const sshHost = assertValidSshHost(settings.sshHost);
    const fullUrl = `${settings.baseUrl.replace(/\/+$/u, "")}${apiPath}`;
    const curlStdin = buildCurlConfigStdin(fullUrl, token);
    const { dir: controlDir, socketPath: controlPath } = resolveSshControlSocketPath(sshHost);
    await mkdir(controlDir, { recursive: true, mode: 0o700 }).catch(() => undefined);
    await chmod(controlDir, 0o700).catch(() => undefined);

    let output;
    try {
      output = await this.#runner({
        command: "ssh",
        args: [
          "-o",
          "BatchMode=yes",
          "-o",
          "ConnectTimeout=10",
          "-o",
          "ControlMaster=auto",
          "-o",
          "ControlPersist=300",
          "-o",
          `ControlPath=${controlPath}`,
          "-T",
          "--",
          sshHost,
          "curl -sS --max-time 15 -w '\\n%{http_code}' -K -",
        ],
        stdin: curlStdin,
        timeoutMs: this.#timeoutMs,
      });
    } catch (error) {
      if (isMissing(error)) {
        throw new SidecarError("ssh_unavailable", "本机未安装 ssh 客户端。", 503);
      }
      throw new SidecarError("mac_ssh_unreachable", `无法连接 Mac SSH（${sshHost}）。`, 502);
    }

    if (output.timedOut) {
      throw new SidecarError("gitlab_timeout", `经 Mac（${sshHost}）请求内网 GitLab 超时。`, 504);
    }
    if (output.exitCode !== 0) {
      const detail = truncateError(
        output.stderr || output.stdout || `exit ${String(output.exitCode)}`,
      );
      if (
        /connection refused|could not resolve|timed out|permission denied|host key/iu.test(detail)
      ) {
        throw new SidecarError(
          "mac_ssh_unreachable",
          `无法通过 Mac SSH（${sshHost}）访问内网：${detail}`,
          502,
        );
      }
      throw new SidecarError("gitlab_fetch_failed", `请求内网 GitLab 失败：${detail}`, 502);
    }

    const trimmedOut = output.stdout.replace(/\r?\n$/u, "");
    const splitIdx = trimmedOut.lastIndexOf("\n");
    const statusText = splitIdx === -1 ? trimmedOut.trim() : trimmedOut.slice(splitIdx + 1).trim();
    const bodyText = splitIdx === -1 ? "" : trimmedOut.slice(0, splitIdx);
    const httpStatus = Number(statusText);

    if (!Number.isInteger(httpStatus) || httpStatus < 100 || httpStatus > 599) {
      throw new SidecarError(
        "gitlab_invalid_response",
        "内网 GitLab 返回了无效的 HTTP 状态码。",
        502,
      );
    }
    if (httpStatus === 401 || httpStatus === 403) {
      throw new SidecarError(
        "gitlab_unauthorized",
        "内网 GitLab Token 无效、已过期或缺少 read_api 权限。",
        401,
      );
    }
    if (httpStatus >= 400) {
      throw new SidecarError(
        "gitlab_fetch_failed",
        `内网 GitLab 接口返回 HTTP ${String(httpStatus)}。`,
        502,
      );
    }

    try {
      return JSON.parse(bodyText);
    } catch {
      throw new SidecarError("gitlab_invalid_response", "内网 GitLab 返回了无效 JSON。", 502);
    }
  }

  async #runMacSshGitLab(sshHost: string, gitlabHost: string, extraArgs: readonly string[]) {
    const safeArgs = extraArgs.map((arg) => {
      if (!/^[A-Za-z0-9._,-]+$/u.test(arg)) {
        throw new SidecarError("invalid_request", "SSH 参数包含非法字符。", 400);
      }
      return arg;
    });
    const innerCommand = [
      "ssh",
      "-o",
      "BatchMode=yes",
      "-o",
      "ConnectTimeout=10",
      "-T",
      `git@${gitlabHost}`,
      ...safeArgs,
    ].join(" ");

    let output;
    try {
      output = await this.#runner({
        command: "ssh",
        args: ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-T", "--", sshHost, innerCommand],
        timeoutMs: this.#timeoutMs,
      });
    } catch (error) {
      if (isMissing(error)) {
        throw new SidecarError("ssh_unavailable", "本机未安装 ssh 客户端。", 503);
      }
      throw new SidecarError("mac_ssh_unreachable", `无法连接 Mac SSH（${sshHost}）。`, 502);
    }
    if (output.timedOut) {
      throw new SidecarError("mac_ssh_timeout", `连接 Mac SSH（${sshHost}）超时。`, 504);
    }
    return output;
  }
}

function isMissing(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

function truncateError(text: string): string {
  const compact = text.replace(/\s+/gu, " ").trim();
  return compact.length > 220 ? `${compact.slice(0, 219)}…` : compact;
}
