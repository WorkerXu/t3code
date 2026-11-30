import { SidecarError, upstream } from "../errors.ts";
import type { FetchLike } from "../auth.ts";
import { isRecord, readBoundedResponse } from "../util.ts";

const SKILLS_SH_SEARCH_URL = "https://www.skills.sh/api/search";
const GITHUB_API = "https://api.github.com";
const CODELOAD = "https://codeload.github.com";
const MAX_SEARCH_RESPONSE_BYTES = 1024 * 1024;
const MAX_MARKDOWN_BYTES = 256 * 1024;
const MAX_TREE_RESPONSE_BYTES = 8 * 1024 * 1024;
const COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$/u;
const SOURCE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/u;
const SKILL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/u;

export interface SkillSearchItem {
  readonly id: string;
  readonly source: string;
  readonly skillId: string;
  readonly name: string;
  readonly installs: number;
}

export interface SkillPreview {
  readonly name: string;
  readonly source: string;
  readonly description: string;
  readonly contentPreview: string;
  readonly repoUrl: string;
  readonly commitSha: string;
  readonly archiveUrl: string;
  readonly skillPath: string;
}

export function parseGithubSource(source: string): string {
  const value = source.trim();
  if (!SOURCE_PATTERN.test(value)) {
    throw new SidecarError("invalid_source", "Skill source must be a GitHub owner/repo.", 400);
  }
  const [owner, repo] = value.split("/");
  if (owner === undefined || repo === undefined || owner === "." || repo === "." || repo === "..") {
    throw new SidecarError("invalid_source", "Skill source must be a GitHub owner/repo.", 400);
  }
  return `${owner}/${repo}`;
}

export function parseSkillId(skillId: string): string {
  const value = skillId.trim();
  if (!SKILL_ID_PATTERN.test(value) || value.split("/").some((part) => part === "..")) {
    throw new SidecarError("invalid_skill_id", "Skill id is not usable.", 400);
  }
  return value;
}

export function requireCommitSha(value: unknown): string {
  if (typeof value !== "string" || !COMMIT_SHA_PATTERN.test(value)) {
    throw new SidecarError(
      "invalid_commit",
      "Skill installs must pin a 40-character GitHub commit SHA.",
      400,
    );
  }
  return value;
}

export function archiveUrlFor(source: string, commitSha: string): string {
  return `${CODELOAD}/${source}/tar.gz/${commitSha}`;
}

export function repoUrlFor(source: string): string {
  return `https://github.com/${source}`;
}

function compact(value: string): string {
  return value.replace(/\s+/gu, " ").trim();
}

/** Reads `name` and `description` out of a SKILL.md front matter block. */
export function parseSkillMarkdown(text: string): {
  readonly name: string | null;
  readonly description: string | null;
  readonly body: string;
} {
  const normalized = text.replace(/\r\n/gu, "\n");
  if (!normalized.startsWith("---\n")) {
    return { name: null, description: null, body: normalized };
  }
  const end = normalized.indexOf("\n---", 4);
  if (end === -1) return { name: null, description: null, body: normalized };
  const blockEnd = normalized.indexOf("\n", end + 1);
  const frontMatter = normalized.slice(4, end);
  const body = blockEnd === -1 ? "" : normalized.slice(blockEnd + 1);
  const lines = frontMatter.split("\n");
  const values: Record<string, string> = {};

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    const match = /^([A-Za-z0-9_-]+):[ \t]*(.*)$/u.exec(line);
    if (match === null) continue;
    const key = match[1] ?? "";
    let value = (match[2] ?? "").trim();
    if (/^[>|][+-]?$/u.test(value)) {
      const blockStyle = value.startsWith("|") ? "\n" : " ";
      const collected: string[] = [];
      while (index + 1 < lines.length && /^(?:[ \t]|$)/u.test(lines[index + 1] ?? "")) {
        index += 1;
        collected.push((lines[index] ?? "").replace(/^[ \t]{1,4}/u, ""));
      }
      value = collected.join(blockStyle).trim();
    } else if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    if (key.length > 0 && value.length > 0) values[key] = value;
  }

  return {
    name: values.name ?? null,
    description: values.description === undefined ? null : compact(values.description),
    body,
  };
}

function pickSkillPath(
  tree: readonly { readonly path: string; readonly type: string }[],
  skillId: string,
): string | null {
  const candidates = tree
    .filter((entry) => entry.type === "blob" && entry.path.endsWith("/SKILL.md"))
    .map((entry) => entry.path.slice(0, -"/SKILL.md".length))
    .filter((directory) => {
      const segments = directory.split("/");
      const base = segments[segments.length - 1] ?? "";
      return base === skillId || directory === skillId || directory.endsWith(`/${skillId}`);
    });
  if (candidates.length === 0) return null;
  candidates.sort((left, right) => {
    if (left === skillId) return -1;
    if (right === skillId) return 1;
    return left.split("/").length - right.split("/").length || left.localeCompare(right);
  });
  return candidates[0] ?? null;
}

/**
 * A single-skill repository keeps `SKILL.md` at the root. Only fall back to it
 * when no subfolder names the skill, so multi-skill repos stay unambiguous.
 */
function pickRootSkillPath(
  tree: readonly { readonly path: string; readonly type: string }[],
): string | null {
  return tree.some((entry) => entry.type === "blob" && entry.path === "SKILL.md") ? "" : null;
}

export interface SkillsShOptions {
  readonly fetchImpl?: FetchLike;
  readonly timeoutMs?: number;
  readonly githubToken?: string | null;
  readonly now?: () => number;
  readonly cacheTtlMs?: number;
  readonly maxArchiveBytes?: number;
}

export class SkillsShService {
  readonly #fetch: FetchLike;
  readonly #timeoutMs: number;
  readonly #githubToken: string | null;
  readonly #now: () => number;
  readonly #cacheTtlMs: number;
  readonly #maxArchiveBytes: number;
  readonly #repoCache = new Map<string, { readonly expiresAt: number; readonly value: RepoRef }>();
  readonly #treeCache = new Map<
    string,
    readonly { readonly path: string; readonly type: string }[]
  >();
  readonly #previewCache = new Map<
    string,
    { readonly expiresAt: number; readonly value: SkillPreview }
  >();

  constructor(options: SkillsShOptions = {}) {
    this.#fetch = options.fetchImpl ?? globalThis.fetch;
    this.#timeoutMs = options.timeoutMs ?? 15000;
    this.#githubToken = options.githubToken ?? null;
    this.#now = options.now ?? Date.now;
    this.#cacheTtlMs = options.cacheTtlMs ?? 5 * 60 * 1000;
    this.#maxArchiveBytes = options.maxArchiveBytes ?? 32 * 1024 * 1024;
  }

  async search(query: string, limit: number): Promise<{ query: string; items: SkillSearchItem[] }> {
    const trimmed = query.trim();
    if (trimmed.length === 0) {
      throw new SidecarError("invalid_query", "Search query is required.", 400);
    }
    if (trimmed.length > 200) {
      throw new SidecarError("invalid_query", "Search query is too long.", 400);
    }
    const boundedLimit = Number.isFinite(limit) ? Math.min(Math.max(Math.trunc(limit), 1), 50) : 20;
    const url = new URL(SKILLS_SH_SEARCH_URL);
    url.searchParams.set("q", trimmed);
    url.searchParams.set("limit", String(boundedLimit));
    const response = await this.#request(url, { accept: "application/json" });
    const body = await readBoundedResponse(response, MAX_SEARCH_RESPONSE_BYTES).catch(() => null);
    if (body === null || response.status !== 200) {
      throw upstream("search_failed", "skills.sh did not answer the search.");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(body.toString("utf8"));
    } catch {
      throw upstream("search_failed", "skills.sh returned an unreadable search response.");
    }
    const skills = isRecord(parsed) ? parsed.skills : undefined;
    const items: SkillSearchItem[] = [];
    if (Array.isArray(skills)) {
      for (const entry of skills) {
        if (!isRecord(entry)) continue;
        const id = entry.id;
        const source = entry.source;
        const skillId = entry.skillId;
        const name = entry.name;
        if (typeof id !== "string" || typeof skillId !== "string") continue;
        if (typeof source !== "string" || !SOURCE_PATTERN.test(source)) continue;
        items.push({
          id,
          source,
          skillId,
          name: typeof name === "string" && name.length > 0 ? name : skillId,
          installs: typeof entry.installs === "number" ? entry.installs : 0,
        });
      }
    }
    const resolvedQuery =
      isRecord(parsed) && typeof parsed.query === "string" ? parsed.query : trimmed;
    return { query: resolvedQuery, items };
  }

  async preview(input: {
    readonly source: string;
    readonly skillId: string;
  }): Promise<SkillPreview> {
    const source = parseGithubSource(input.source);
    const skillId = parseSkillId(input.skillId);
    const cacheKey = `${source}#${skillId}`;
    const cached = this.#previewCache.get(cacheKey);
    if (cached !== undefined && cached.expiresAt > this.#now()) return cached.value;

    const repo = await this.#resolveRepo(source);
    const skillPath = await this.#resolveSkillPath(source, repo.commitSha, skillId);
    const markdownPath = skillPath.length === 0 ? "SKILL.md" : `${skillPath}/SKILL.md`;
    const markdownUrl = new URL(
      `https://raw.githubusercontent.com/${source}/${repo.commitSha}/${markdownPath}`,
    );
    const response = await this.#request(markdownUrl, { accept: "text/plain" });
    const body = await readBoundedResponse(response, MAX_MARKDOWN_BYTES).catch(() => null);
    if (body === null || response.status !== 200) {
      throw new SidecarError(
        "skill_not_found",
        "skills.sh listed this skill, but its SKILL.md could not be read.",
        404,
      );
    }
    const markdown = parseSkillMarkdown(body.toString("utf8"));
    const value: SkillPreview = {
      name: markdown.name ?? skillId.split("/").pop() ?? skillId,
      source,
      description: markdown.description ?? "",
      contentPreview: compact(markdown.body).slice(0, 600),
      repoUrl: repoUrlFor(source),
      commitSha: repo.commitSha,
      archiveUrl: archiveUrlFor(source, repo.commitSha),
      skillPath,
    };
    this.#previewCache.set(cacheKey, { expiresAt: this.#now() + this.#cacheTtlMs, value });
    return value;
  }

  async resolveSkillPath(source: string, commitSha: string, skillId: string): Promise<string> {
    const normalizedSource = parseGithubSource(source);
    requireCommitSha(commitSha);
    const normalizedSkillId = parseSkillId(skillId);
    return this.#resolveSkillPath(normalizedSource, commitSha, normalizedSkillId);
  }

  async downloadArchive(source: string, commitSha: string): Promise<Buffer> {
    const normalizedSource = parseGithubSource(source);
    const sha = requireCommitSha(commitSha);
    const response = await this.#request(new URL(archiveUrlFor(normalizedSource, sha)), {
      accept: "application/x-gzip",
    });
    const body = await readBoundedResponse(
      response,
      this.#maxArchiveBytes,
      "archive_too_large",
    ).catch((error: unknown) => {
      if (error instanceof SidecarError) throw error;
      throw upstream("download_failed", "Could not download the skill archive.");
    });
    if (response.status !== 200) {
      throw new SidecarError(
        "download_failed",
        "GitHub did not return the pinned skill archive.",
        502,
      );
    }
    return body;
  }

  async #resolveRepo(source: string): Promise<RepoRef> {
    const cached = this.#repoCache.get(source);
    if (cached !== undefined && cached.expiresAt > this.#now()) return cached.value;
    const metaResponse = await this.#request(
      new URL(`${GITHUB_API}/repos/${source}`),
      this.#githubHeaders(),
    );
    const metaBody = await readBoundedResponse(metaResponse, MAX_MARKDOWN_BYTES).catch(() => null);
    if (metaResponse.status === 404) {
      throw new SidecarError("repo_not_found", "GitHub repository was not found.", 404);
    }
    if (metaBody === null || metaResponse.status !== 200) {
      throw upstream("github_unavailable", "GitHub did not answer the repository lookup.");
    }
    let meta: unknown;
    try {
      meta = JSON.parse(metaBody.toString("utf8"));
    } catch {
      throw upstream("github_unavailable", "GitHub returned an unreadable repository response.");
    }
    const defaultBranch = isRecord(meta) ? meta.default_branch : undefined;
    if (typeof defaultBranch !== "string" || defaultBranch.length === 0) {
      throw upstream("github_unavailable", "GitHub did not report a default branch.");
    }
    const commitResponse = await this.#request(
      new URL(`${GITHUB_API}/repos/${source}/commits/${encodeURIComponent(defaultBranch)}`),
      this.#githubHeaders("application/vnd.github.sha"),
    );
    const commitBody = await readBoundedResponse(commitResponse, MAX_MARKDOWN_BYTES).catch(
      () => null,
    );
    if (commitBody === null || commitResponse.status !== 200) {
      throw upstream("github_unavailable", "GitHub did not answer the commit lookup.");
    }
    const rawCommitText = commitBody.toString("utf8").trim();
    let sha: unknown;
    if (COMMIT_SHA_PATTERN.test(rawCommitText)) {
      sha = rawCommitText;
    } else {
      let commit: unknown;
      try {
        commit = JSON.parse(rawCommitText);
      } catch {
        throw upstream("github_unavailable", "GitHub returned an unreadable commit response.");
      }
      sha = isRecord(commit) ? commit.sha : undefined;
    }
    if (typeof sha !== "string" || !COMMIT_SHA_PATTERN.test(sha)) {
      throw upstream("github_unavailable", "GitHub did not report a usable commit SHA.");
    }
    const value: RepoRef = { defaultBranch, commitSha: sha };
    this.#repoCache.set(source, { expiresAt: this.#now() + 60_000, value });
    return value;
  }

  async #resolveSkillPath(source: string, commitSha: string, skillId: string): Promise<string> {
    const cacheKey = `${source}@${commitSha}`;
    let tree = this.#treeCache.get(cacheKey);
    if (tree === undefined) {
      const response = await this.#request(
        new URL(`${GITHUB_API}/repos/${source}/git/trees/${commitSha}?recursive=1`),
        this.#githubHeaders(),
      );
      const body = await readBoundedResponse(response, MAX_TREE_RESPONSE_BYTES).catch(() => null);
      if (body === null || response.status !== 200) {
        throw upstream("github_unavailable", "GitHub did not answer the tree lookup.");
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(body.toString("utf8"));
      } catch {
        throw upstream("github_unavailable", "GitHub returned an unreadable tree response.");
      }
      const rawTree = isRecord(parsed) ? parsed.tree : undefined;
      const entries: { path: string; type: string }[] = [];
      if (Array.isArray(rawTree)) {
        for (const entry of rawTree) {
          if (!isRecord(entry)) continue;
          if (typeof entry.path !== "string" || typeof entry.type !== "string") continue;
          entries.push({ path: entry.path, type: entry.type });
        }
      }
      tree = entries;
      this.#treeCache.set(cacheKey, tree);
    }
    return pickSkillPath(tree, skillId) ?? pickRootSkillPath(tree) ?? skillId;
  }

  #githubHeaders(accept = "application/vnd.github+json"): Readonly<Record<string, string>> {
    return {
      accept,
      "user-agent": "t3code-workbench-sidecar",
      ...(this.#githubToken === null ? {} : { authorization: `Bearer ${this.#githubToken}` }),
    };
  }

  async #request(url: URL, headers: Readonly<Record<string, string>>): Promise<Response> {
    try {
      return await this.#fetch(url, {
        headers,
        redirect: "follow",
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
    } catch {
      throw upstream("network_failed", "Could not reach the skill service.");
    }
  }
}

interface RepoRef {
  readonly defaultBranch: string;
  readonly commitSha: string;
}
