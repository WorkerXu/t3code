import { SidecarError } from "../errors.ts";
import { isRecord } from "../util.ts";
import { runCommand, type ExecCommandRunner } from "./exec.ts";
import type { RepositoryEntry, RepositoryVisibility } from "./types.ts";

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
