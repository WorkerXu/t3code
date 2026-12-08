import { SidecarError } from "../errors.ts";
import { isRecord } from "../util.ts";
import { runCommand, type ExecCommandRunner } from "./exec.ts";
import type { GitHubCreateVisibility, RepositoryEntry, RepositoryVisibility } from "./types.ts";

export interface GitHubCreateRepositoryParams {
  readonly name: string;
  readonly visibility: GitHubCreateVisibility;
  readonly description?: string;
  readonly addReadme?: boolean;
}

const GITHUB_REPO_NAME_PATTERN = /^[A-Za-z0-9._-]+$/u;

export function validateGitHubRepositoryName(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new SidecarError("invalid_request", "请输入仓库名称。", 400);
  }
  if (trimmed.length > 100) {
    throw new SidecarError("invalid_request", "仓库名称长度不能超过 100 个字符。", 400);
  }
  if (trimmed === "." || trimmed === "..") {
    throw new SidecarError("invalid_request", "仓库名称不能为 . 或 ..。", 400);
  }
  if (/\.git$/iu.test(trimmed)) {
    throw new SidecarError("invalid_request", "仓库名称不能以 .git 结尾。", 400);
  }
  if (!GITHUB_REPO_NAME_PATTERN.test(trimmed)) {
    throw new SidecarError(
      "invalid_request",
      "仓库名称仅允许字母、数字、点（.）、下划线（_）和短横线（-），不能包含空格或路径分隔符。",
      400,
    );
  }
  return trimmed;
}

export interface GitHubFetcherOptions {
  readonly githubToken?: string | null;
  readonly timeoutMs?: number;
  readonly runner?: ExecCommandRunner;
  readonly fetchImpl?: typeof fetch;
}

export interface GitHubFetchResult {
  readonly items: readonly RepositoryEntry[];
  readonly account: string | null;
}

const MAX_GITHUB_PAGES = 5;
const GITHUB_PER_PAGE = 100;

function readText(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  return typeof value === "string" ? value.trim() : "";
}

function parseVisibility(record: Record<string, unknown>): RepositoryVisibility {
  const raw = readText(record, "visibility").toLowerCase();
  if (raw === "private" || raw === "internal" || raw === "public") return raw;
  return record.private === true ? "private" : "public";
}

export function mapGitHubRepository(raw: unknown): RepositoryEntry | null {
  if (!isRecord(raw)) return null;
  const fullName = readText(raw, "full_name");
  const name = readText(raw, "name");
  if (!fullName || !name) return null;
  const ownerObj = isRecord(raw.owner) ? raw.owner : null;
  const owner =
    (ownerObj ? readText(ownerObj, "login") : "") || fullName.split("/").slice(0, -1).join("/");
  const webUrl = readText(raw, "html_url") || `https://github.com/${fullName}`;
  const httpUrl = readText(raw, "clone_url") || `${webUrl}.git`;
  const sshUrl = readText(raw, "ssh_url") || `git@github.com:${fullName}.git`;
  const updatedAt = readText(raw, "pushed_at") || readText(raw, "updated_at") || null;
  const defaultBranch = readText(raw, "default_branch") || null;

  return {
    id: `github:${fullName.toLowerCase()}`,
    source: "github",
    host: "github.com",
    fullName,
    name,
    owner,
    description: readText(raw, "description"),
    visibility: parseVisibility(raw),
    archived: raw.archived === true,
    defaultBranch,
    webUrl,
    cloneUrl: httpUrl,
    sshUrl,
    httpUrl,
    updatedAt,
    cloneTransport: "native",
  };
}

export class GitHubRepositoryFetcher {
  readonly #githubToken: string | null;
  readonly #timeoutMs: number;
  readonly #runner: ExecCommandRunner;
  readonly #fetch: typeof fetch;

  constructor(options: GitHubFetcherOptions = {}) {
    this.#githubToken = options.githubToken?.trim() || null;
    this.#timeoutMs = options.timeoutMs ?? 20_000;
    this.#runner = options.runner ?? runCommand;
    this.#fetch = options.fetchImpl ?? fetch;
  }

  async listRepositories(): Promise<GitHubFetchResult> {
    try {
      return await this.#listViaGhCli();
    } catch (error) {
      if (this.#githubToken && error instanceof SidecarError && error.code === "gh_unavailable") {
        return await this.#listViaTokenApi(this.#githubToken);
      }
      throw error;
    }
  }

  async createRepository(input: GitHubCreateRepositoryParams): Promise<RepositoryEntry> {
    const payload: {
      readonly name: string;
      readonly private: boolean;
      readonly description?: string;
      readonly auto_init: boolean;
    } = {
      name: input.name,
      private: input.visibility === "private",
      ...(input.description ? { description: input.description } : {}),
      auto_init: input.addReadme ?? true,
    };
    try {
      return await this.#createViaGhCli(payload);
    } catch (error) {
      if (this.#githubToken && error instanceof SidecarError && error.code === "gh_unavailable") {
        return await this.#createViaTokenApi(this.#githubToken, payload);
      }
      throw error;
    }
  }

  async #createViaGhCli(payload: {
    readonly name: string;
    readonly private: boolean;
    readonly description?: string;
    readonly auto_init: boolean;
  }): Promise<RepositoryEntry> {
    let output;
    try {
      output = await this.#runner({
        command: "gh",
        args: ["api", "--method", "POST", "user/repos", "--input", "-"],
        stdin: JSON.stringify(payload),
        timeoutMs: this.#timeoutMs,
      });
    } catch (error) {
      if (isMissingBinary(error)) {
        throw new SidecarError("gh_unavailable", "本机未安装 gh CLI。", 503);
      }
      throw new SidecarError("github_create_failed", "调用 gh CLI 创建仓库失败。", 502);
    }

    if (output.timedOut) {
      throw new SidecarError("github_timeout", "创建 GitHub 仓库超时，请稍后重试。", 504);
    }
    if (output.exitCode !== 0) {
      throw mapGitHubCreateCliFailure(output.stderr, output.stdout, output.exitCode);
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(output.stdout);
    } catch {
      throw new SidecarError("github_invalid_response", "GitHub 返回了无效的 JSON 数据。", 502);
    }
    const mapped = mapGitHubRepository(parsed);
    if (!mapped) {
      throw new SidecarError("github_invalid_response", "GitHub 返回的仓库数据格式异常。", 502);
    }
    return mapped;
  }

  async #createViaTokenApi(
    token: string,
    payload: {
      readonly name: string;
      readonly private: boolean;
      readonly description?: string;
      readonly auto_init: boolean;
    },
  ): Promise<RepositoryEntry> {
    let response: Response;
    try {
      response = await this.#fetch("https://api.github.com/user/repos", {
        method: "POST",
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "user-agent": "t3code-workbench-sidecar",
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
    } catch (error) {
      if (isTimeoutError(error)) {
        throw new SidecarError("github_timeout", "创建 GitHub 仓库超时，请稍后重试。", 504);
      }
      throw new SidecarError("github_create_failed", "请求 GitHub API 创建仓库失败。", 502);
    }

    if (!response.ok) {
      const bodyText = await response.text().catch(() => "");
      throw mapGitHubCreateHttpFailure(response.status, bodyText);
    }

    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch {
      throw new SidecarError("github_invalid_response", "GitHub 返回了无效的 JSON 数据。", 502);
    }
    const mapped = mapGitHubRepository(parsed);
    if (!mapped) {
      throw new SidecarError("github_invalid_response", "GitHub 返回的仓库数据格式异常。", 502);
    }
    return mapped;
  }

  async #listViaGhCli(): Promise<GitHubFetchResult> {
    const repos: RepositoryEntry[] = [];
    const seen = new Set<string>();

    for (let page = 1; page <= MAX_GITHUB_PAGES; page += 1) {
      let output;
      try {
        output = await this.#runner({
          command: "gh",
          args: [
            "api",
            `user/repos?per_page=${String(GITHUB_PER_PAGE)}&page=${String(page)}&sort=updated&affiliation=owner,collaborator,organization_member`,
          ],
          timeoutMs: this.#timeoutMs,
        });
      } catch (error) {
        if (isMissingBinary(error)) {
          throw new SidecarError("gh_unavailable", "本机未安装 gh CLI。", 503);
        }
        throw new SidecarError("github_fetch_failed", "调用 gh CLI 失败。", 502);
      }

      if (output.timedOut) {
        throw new SidecarError("github_timeout", "拉取 GitHub 仓库超时，请稍后重试。", 504);
      }
      if (output.exitCode !== 0) {
        const stderr = output.stderr.trim();
        if (/not logged in|authentication|auth login|401/iu.test(stderr)) {
          throw new SidecarError(
            "github_unauthenticated",
            "本机 gh CLI 未登录 GitHub，请先运行 gh auth login。",
            401,
          );
        }
        throw new SidecarError(
          "github_fetch_failed",
          `拉取 GitHub 仓库失败：${truncateError(stderr || `exit ${String(output.exitCode)}`)}`,
          502,
        );
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(output.stdout);
      } catch {
        throw new SidecarError("github_invalid_response", "GitHub 返回了无效的 JSON 数据。", 502);
      }
      if (!Array.isArray(parsed)) {
        throw new SidecarError("github_invalid_response", "GitHub 返回的数据格式异常。", 502);
      }

      for (const entry of parsed) {
        const mapped = mapGitHubRepository(entry);
        if (!mapped || seen.has(mapped.id)) continue;
        seen.add(mapped.id);
        repos.push(mapped);
      }
      if (parsed.length < GITHUB_PER_PAGE) break;
    }

    const account = await this.#readGhAccount();
    return { items: repos, account };
  }

  async #readGhAccount(): Promise<string | null> {
    try {
      const output = await this.#runner({
        command: "gh",
        args: ["api", "user", "--jq", ".login"],
        timeoutMs: Math.min(this.#timeoutMs, 8_000),
      });
      if (output.exitCode === 0 && !output.timedOut) {
        const login = output.stdout.trim();
        if (login.length > 0 && !/\s/u.test(login)) return login;
      }
    } catch {
      // Account label is optional metadata.
    }
    return null;
  }

  async #listViaTokenApi(token: string): Promise<GitHubFetchResult> {
    const repos: RepositoryEntry[] = [];
    const seen = new Set<string>();

    for (let page = 1; page <= MAX_GITHUB_PAGES; page += 1) {
      const response = await this.#fetch(
        `https://api.github.com/user/repos?per_page=${String(GITHUB_PER_PAGE)}&page=${String(page)}&sort=updated&affiliation=owner,collaborator,organization_member`,
        {
          headers: {
            accept: "application/vnd.github+json",
            authorization: `Bearer ${token}`,
            "user-agent": "t3code-workbench-sidecar",
          },
          signal: AbortSignal.timeout(this.#timeoutMs),
        },
      );
      if (!response.ok) {
        throw new SidecarError(
          "github_fetch_failed",
          `拉取 GitHub 仓库失败（HTTP ${String(response.status)}）。`,
          502,
        );
      }
      const parsed: unknown = await response.json();
      if (!Array.isArray(parsed)) break;
      for (const entry of parsed) {
        const mapped = mapGitHubRepository(entry);
        if (!mapped || seen.has(mapped.id)) continue;
        seen.add(mapped.id);
        repos.push(mapped);
      }
      if (parsed.length < GITHUB_PER_PAGE) break;
    }
    return { items: repos, account: null };
  }
}

function isTimeoutError(error: unknown): boolean {
  if (
    error instanceof DOMException &&
    (error.name === "TimeoutError" || error.name === "AbortError")
  ) {
    return true;
  }
  return (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    ((error as { name?: unknown }).name === "TimeoutError" ||
      (error as { name?: unknown }).name === "AbortError")
  );
}

function extractGitHubErrorJson(text: string): {
  readonly status: number | null;
  readonly summary: string;
} {
  if (!text.trim()) return { status: null, summary: "" };
  try {
    const parsed: unknown = JSON.parse(text);
    if (!isRecord(parsed)) return { status: null, summary: "" };
    const parts: string[] = [];
    const message = readText(parsed, "message");
    if (message) parts.push(message);
    if (Array.isArray(parsed.errors)) {
      for (const item of parsed.errors) {
        if (typeof item === "string" && item.trim()) {
          parts.push(item.trim());
        } else if (isRecord(item)) {
          const errMessage = readText(item, "message");
          const errCode = readText(item, "code");
          if (errMessage) parts.push(errMessage);
          else if (errCode) parts.push(errCode);
        }
      }
    }
    const rawStatus = parsed.status;
    const status =
      typeof rawStatus === "number"
        ? rawStatus
        : typeof rawStatus === "string" && /^\d{3}$/u.test(rawStatus.trim())
          ? Number(rawStatus.trim())
          : null;
    return { status, summary: parts.join(" ") };
  } catch {
    return { status: null, summary: "" };
  }
}

function mapGitHubCreateCliFailure(
  stderr: string,
  stdout: string,
  exitCode: number | null,
): SidecarError {
  const fromJson = extractGitHubErrorJson(stdout);
  const trimmedStderr = stderr.trim();
  const combined = [trimmedStderr, fromJson.summary || stdout.trim()].filter(Boolean).join("\n");

  if (/name already exists|already exists on this account|already_exists/iu.test(combined)) {
    return new SidecarError(
      "github_repo_exists",
      "GitHub 账号下已存在同名仓库，请更换仓库名或前往「我的仓库」直接克隆。",
      409,
    );
  }
  if (
    fromJson.status === 401 ||
    /not logged in|auth login|bad credentials|requires authentication|HTTP\s+401|\b401\s+Unauthorized/iu.test(
      combined,
    )
  ) {
    return new SidecarError(
      "github_unauthenticated",
      "本机 gh CLI 未登录 GitHub，请先运行 gh auth login。",
      401,
    );
  }
  if (
    fromJson.status === 403 ||
    /HTTP\s+403|\b403\s+Forbidden|forbidden|resource not accessible|insufficient.*scope|missing.*scope|must have.*scope/iu.test(
      combined,
    )
  ) {
    return new SidecarError(
      "github_forbidden",
      "当前 GitHub 凭证缺少建库权限（repo），请重新登录授权。",
      403,
    );
  }
  const detail = truncateError(
    trimmedStderr || fromJson.summary || stdout.trim() || `exit ${String(exitCode)}`,
  );
  return new SidecarError("github_create_failed", `创建 GitHub 仓库失败：${detail}`, 502);
}

function mapGitHubCreateHttpFailure(httpStatus: number, bodyText: string): SidecarError {
  const fromJson = extractGitHubErrorJson(bodyText);
  const combined = fromJson.summary || bodyText;
  if (
    httpStatus === 422 &&
    /name already exists|already exists on this account|already_exists/iu.test(combined)
  ) {
    return new SidecarError(
      "github_repo_exists",
      "GitHub 账号下已存在同名仓库，请更换仓库名或前往「我的仓库」直接克隆。",
      409,
    );
  }
  if (httpStatus === 401) {
    return new SidecarError(
      "github_unauthenticated",
      "本机 gh CLI 未登录 GitHub，请先运行 gh auth login。",
      401,
    );
  }
  if (httpStatus === 403) {
    return new SidecarError(
      "github_forbidden",
      "当前 GitHub 凭证缺少建库权限（repo），请重新登录授权。",
      403,
    );
  }
  const detail = truncateError(combined || `HTTP ${String(httpStatus)}`);
  return new SidecarError(
    "github_create_failed",
    `创建 GitHub 仓库失败（HTTP ${String(httpStatus)}）：${detail}`,
    502,
  );
}

function isMissingBinary(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

function truncateError(text: string): string {
  const compact = text.replace(/\s+/gu, " ").trim();
  return compact.length > 180 ? `${compact.slice(0, 179)}…` : compact;
}
