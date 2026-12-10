import crypto from "node:crypto";

import { SidecarError, upstream } from "../errors.ts";
import type { FetchLike } from "../auth.ts";
import { isRecord, readBoundedResponse } from "../util.ts";

const SKILLS_SH_SEARCH_URL = "https://www.skills.sh/api/search";
const SKILLS_SH_DOWNLOAD_URL = "https://skills.sh/api/download";
const GITHUB_API = "https://api.github.com";
const CODELOAD = "https://codeload.github.com";
const MAX_SEARCH_RESPONSE_BYTES = 1024 * 1024;
const MAX_SEARCH_LIMIT = 200;
const MAX_SNAPSHOT_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_MARKDOWN_BYTES = 256 * 1024;
const MAX_TREE_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_LISTED_SKILL_FILES = 64;
const MAX_FRONTMATTER_SCAN_CANDIDATES = 24;
const DEFAULT_MAX_ARCHIVE_BYTES = 96 * 1024 * 1024;
const ARCHIVE_DOWNLOAD_TIMEOUT_MS = 60_000;
const TEST_PATH_SEGMENT_PATTERN = /(?:^|\/)(?:tests?|__tests__|fixtures?)(?:\/|$)/iu;
const COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$/u;
const SOURCE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/u;
const SKILL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/u;
const RELATIVE_FILE_PATTERN = /^[A-Za-z0-9._/@ -]{1,240}$/u;

export interface SkillSearchItem {
  readonly id: string;
  readonly source: string;
  readonly skillId: string;
  readonly name: string;
  readonly installs: number;
}

export interface SkillFrontmatterEntry {
  readonly key: string;
  readonly value: string;
}

export interface SkillPreview {
  readonly name: string;
  readonly source: string;
  readonly description: string;
  readonly contentPreview: string;
  readonly markdown: string;
  readonly frontmatter: ReadonlyArray<SkillFrontmatterEntry>;
  readonly files: ReadonlyArray<string>;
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

/** Reads `name`, `description`, and ordered front matter fields out of a SKILL.md block. */
export function parseSkillMarkdown(text: string): {
  readonly name: string | null;
  readonly description: string | null;
  readonly body: string;
  readonly frontmatter: ReadonlyArray<SkillFrontmatterEntry>;
} {
  const normalized = text.replace(/\r\n/gu, "\n");
  if (!normalized.startsWith("---\n")) {
    return { name: null, description: null, body: normalized, frontmatter: [] };
  }
  const end = normalized.indexOf("\n---", 4);
  if (end === -1) return { name: null, description: null, body: normalized, frontmatter: [] };
  const blockEnd = normalized.indexOf("\n", end + 1);
  const frontMatter = normalized.slice(4, end);
  const body = blockEnd === -1 ? "" : normalized.slice(blockEnd + 1);
  const lines = frontMatter.split("\n");
  const values: Record<string, string> = {};
  const orderedKeys: string[] = [];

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
    if (key.length > 0 && value.length > 0) {
      if (!(key in values)) orderedKeys.push(key);
      values[key] = value;
    }
  }

  const frontmatter: SkillFrontmatterEntry[] = orderedKeys.map((key) => ({
    key,
    value: key === "description" ? compact(values[key] ?? "") : (values[key] ?? ""),
  }));

  return {
    name: values.name ?? null,
    description: values.description === undefined ? null : compact(values.description),
    body,
    frontmatter,
  };
}

interface TreeEntry {
  readonly path: string;
  readonly type: string;
  readonly sha: string | null;
}

function gitBlobSha(contents: string): string {
  const buf = Buffer.from(contents, "utf8");
  return crypto.createHash("sha1").update(`blob ${buf.byteLength}\0`).update(buf).digest("hex");
}

function skillNamesMatch(frontmatterName: string, skillId: string): boolean {
  const a = frontmatterName.trim().toLowerCase();
  const base = (skillId.split("/").pop() ?? skillId).trim().toLowerCase();
  return a === base || a === skillId.trim().toLowerCase();
}

function listSkillFiles(tree: readonly TreeEntry[], skillPath: string): string[] {
  const prefix = skillPath.length === 0 ? "" : `${skillPath}/`;
  const files: string[] = [];
  for (const entry of tree) {
    if (entry.type !== "blob") continue;
    if (prefix.length > 0) {
      if (!entry.path.startsWith(prefix)) continue;
      files.push(entry.path.slice(prefix.length));
    } else {
      if (entry.path.startsWith(".git/")) continue;
      files.push(entry.path);
    }
  }
  files.sort((left, right) => {
    if (left === "SKILL.md") return -1;
    if (right === "SKILL.md") return 1;
    return left.localeCompare(right);
  });
  return files.slice(0, MAX_LISTED_SKILL_FILES);
}

function sanitizeRelativeSkillFile(raw: string): string {
  const normalized = raw.trim().replace(/^\/+/u, "");
  if (
    normalized.length === 0 ||
    !RELATIVE_FILE_PATTERN.test(normalized) ||
    normalized.split("/").some((segment) => segment === "" || segment === "." || segment === "..")
  ) {
    throw new SidecarError("invalid_request", "filePath is not a valid relative skill path.", 400);
  }
  return normalized;
}

function sanitizeSkillDirPath(raw: string): string {
  const trimmed = raw.trim().replace(/^\/+|\/+$/gu, "");
  if (trimmed.length === 0) return "";
  if (
    !RELATIVE_FILE_PATTERN.test(trimmed) ||
    trimmed.split("/").some((segment) => segment === "" || segment === "." || segment === "..")
  ) {
    throw new SidecarError("invalid_request", "skillPath is not a valid directory path.", 400);
  }
  return trimmed;
}

function hasHiddenSegment(directory: string): boolean {
  return directory.split("/").some((segment) => segment.startsWith("."));
}

function compareSkillCandidateDirs(left: string, right: string): number {
  const leftTest = TEST_PATH_SEGMENT_PATTERN.test(left) ? 1 : 0;
  const rightTest = TEST_PATH_SEGMENT_PATTERN.test(right) ? 1 : 0;
  if (leftTest !== rightTest) return leftTest - rightTest;
  const leftHidden = hasHiddenSegment(left) ? 1 : 0;
  const rightHidden = hasHiddenSegment(right) ? 1 : 0;
  if (leftHidden !== rightHidden) return leftHidden - rightHidden;
  const leftSkillsPrefix = left === "skills" || left.startsWith("skills/") ? 0 : 1;
  const rightSkillsPrefix = right === "skills" || right.startsWith("skills/") ? 0 : 1;
  if (leftSkillsPrefix !== rightSkillsPrefix) return leftSkillsPrefix - rightSkillsPrefix;
  const leftDepth = left.length === 0 ? 0 : left.split("/").length;
  const rightDepth = right.length === 0 ? 0 : right.split("/").length;
  return leftDepth - rightDepth || left.localeCompare(right);
}

function pickSkillPath(tree: readonly TreeEntry[], skillId: string): string | null {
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
    return compareSkillCandidateDirs(left, right);
  });
  return candidates[0] ?? null;
}

/**
 * A single-skill repository keeps `SKILL.md` at the root. Only fall back to it
 * when no subfolder names the skill, so multi-skill repos stay unambiguous.
 */
function pickRootSkillPath(tree: readonly TreeEntry[]): string | null {
  return tree.some((entry) => entry.type === "blob" && entry.path === "SKILL.md") ? "" : null;
}

function listSkillCandidates(tree: readonly TreeEntry[]): string[] {
  const seen = new Set<string>();
  const dirs: string[] = [];
  for (const entry of tree) {
    if (entry.type !== "blob") continue;
    let dir: string | null = null;
    if (entry.path === "SKILL.md") {
      dir = "";
    } else if (entry.path.endsWith("/SKILL.md")) {
      dir = entry.path.slice(0, -"/SKILL.md".length);
    }
    if (dir === null || seen.has(dir)) continue;
    seen.add(dir);
    dirs.push(dir);
  }
  dirs.sort(compareSkillCandidateDirs);
  return dirs;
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
  readonly #treeCache = new Map<string, readonly TreeEntry[]>();
  readonly #resolvedPathCache = new Map<string, string>();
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
    this.#maxArchiveBytes = options.maxArchiveBytes ?? DEFAULT_MAX_ARCHIVE_BYTES;
  }

  async search(
    query: string,
    limit: number,
  ): Promise<{ query: string; items: SkillSearchItem[]; rawCount: number; hasMore: boolean }> {
    const trimmed = query.trim();
    if (trimmed.length === 0) {
      throw new SidecarError("invalid_query", "Search query is required.", 400);
    }
    if (trimmed.length > 200) {
      throw new SidecarError("invalid_query", "Search query is too long.", 400);
    }
    const boundedLimit = Number.isFinite(limit)
      ? Math.min(Math.max(Math.trunc(limit), 1), MAX_SEARCH_LIMIT)
      : 20;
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
    const rawCount = Array.isArray(skills) ? skills.length : 0;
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
    const hasMore = boundedLimit < MAX_SEARCH_LIMIT && rawCount >= boundedLimit;
    return { query: resolvedQuery, items, rawCount, hasMore };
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
    const tree = await this.#loadTree(source, repo.commitSha);
    const resolved = await this.#resolveSkillWithMarkdown(source, repo.commitSha, skillId, tree);
    const markdown = parseSkillMarkdown(resolved.markdownText);
    const value: SkillPreview = {
      name: markdown.name ?? skillId.split("/").pop() ?? skillId,
      source,
      description: markdown.description ?? "",
      contentPreview: compact(markdown.body).slice(0, 600),
      markdown: markdown.body,
      frontmatter: markdown.frontmatter,
      files: listSkillFiles(tree, resolved.skillPath),
      repoUrl: repoUrlFor(source),
      commitSha: repo.commitSha,
      archiveUrl: archiveUrlFor(source, repo.commitSha),
      skillPath: resolved.skillPath,
    };
    this.#previewCache.set(cacheKey, { expiresAt: this.#now() + this.#cacheTtlMs, value });
    return value;
  }

  async resolveSkillPath(source: string, commitSha: string, skillId: string): Promise<string> {
    const normalizedSource = parseGithubSource(source);
    requireCommitSha(commitSha);
    const normalizedSkillId = parseSkillId(skillId);
    const pathKey = `${normalizedSource}@${commitSha}#${normalizedSkillId}`;
    const cached = this.#resolvedPathCache.get(pathKey);
    if (cached !== undefined) return cached;
    const tree = await this.#loadTree(normalizedSource, commitSha);
    const dirCandidate = pickSkillPath(tree, normalizedSkillId);
    if (dirCandidate !== null) {
      this.#resolvedPathCache.set(pathKey, dirCandidate);
      return dirCandidate;
    }
    const viaSnapshot = await this.#lookupViaSnapshot(normalizedSource, normalizedSkillId, tree);
    if (viaSnapshot !== null) {
      this.#resolvedPathCache.set(pathKey, viaSnapshot.skillPath);
      return viaSnapshot.skillPath;
    }
    const viaFrontmatter = await this.#lookupViaFrontmatterScan(
      normalizedSource,
      commitSha,
      normalizedSkillId,
      tree,
      new Set(),
    );
    if (viaFrontmatter !== null) {
      this.#resolvedPathCache.set(pathKey, viaFrontmatter.skillPath);
      return viaFrontmatter.skillPath;
    }
    const fallback = pickRootSkillPath(tree) ?? normalizedSkillId;
    return fallback;
  }

  async readSkillFile(input: {
    readonly source: string;
    readonly commitSha: string;
    readonly skillPath: string;
    readonly filePath: string;
  }): Promise<{ readonly filePath: string; readonly content: string }> {
    const source = parseGithubSource(input.source);
    const commitSha = requireCommitSha(input.commitSha);
    const skillPath = sanitizeSkillDirPath(input.skillPath);
    const filePath = sanitizeRelativeSkillFile(input.filePath);
    const fullPath = skillPath.length === 0 ? filePath : `${skillPath}/${filePath}`;
    const url = new URL(`https://raw.githubusercontent.com/${source}/${commitSha}/${fullPath}`);
    const response = await this.#request(url, { accept: "text/plain" });
    const body = await readBoundedResponse(response, MAX_MARKDOWN_BYTES).catch(() => null);
    if (body === null || response.status !== 200) {
      throw new SidecarError("skill_file_not_found", `Could not read ${filePath}.`, 404);
    }
    return { filePath, content: body.toString("utf8") };
  }

  async downloadArchive(source: string, commitSha: string): Promise<Buffer> {
    const normalizedSource = parseGithubSource(source);
    const sha = requireCommitSha(commitSha);
    const response = await this.#request(
      new URL(archiveUrlFor(normalizedSource, sha)),
      {
        accept: "application/x-gzip",
      },
      Math.max(this.#timeoutMs, ARCHIVE_DOWNLOAD_TIMEOUT_MS),
    );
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

  async #loadTree(source: string, commitSha: string): Promise<readonly TreeEntry[]> {
    const cacheKey = `${source}@${commitSha}`;
    const cached = this.#treeCache.get(cacheKey);
    if (cached !== undefined) return cached;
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
    const entries: TreeEntry[] = [];
    if (Array.isArray(rawTree)) {
      for (const entry of rawTree) {
        if (!isRecord(entry)) continue;
        if (typeof entry.path !== "string" || typeof entry.type !== "string") continue;
        entries.push({
          path: entry.path,
          type: entry.type,
          sha:
            typeof entry.sha === "string" && COMMIT_SHA_PATTERN.test(entry.sha) ? entry.sha : null,
        });
      }
    }
    this.#treeCache.set(cacheKey, entries);
    return entries;
  }

  async #fetchRawMarkdown(
    source: string,
    commitSha: string,
    skillPath: string,
  ): Promise<string | null> {
    const markdownPath = skillPath.length === 0 ? "SKILL.md" : `${skillPath}/SKILL.md`;
    const url = new URL(`https://raw.githubusercontent.com/${source}/${commitSha}/${markdownPath}`);
    const response = await this.#request(url, { accept: "text/plain" });
    const body = await readBoundedResponse(response, MAX_MARKDOWN_BYTES).catch(() => null);
    if (body === null || response.status !== 200) return null;
    return body.toString("utf8");
  }

  async #lookupViaSnapshot(
    source: string,
    skillId: string,
    tree: readonly TreeEntry[],
  ): Promise<{ readonly skillPath: string; readonly markdownText: string } | null> {
    const snapshotUrl = new URL(
      `${SKILLS_SH_DOWNLOAD_URL}/${source}/${encodeURIComponent(skillId)}`,
    );
    let response: Response;
    try {
      response = await this.#request(snapshotUrl, { accept: "application/json" });
    } catch {
      return null;
    }
    const body = await readBoundedResponse(response, MAX_SNAPSHOT_RESPONSE_BYTES).catch(() => null);
    if (body === null || response.status !== 200) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(body.toString("utf8"));
    } catch {
      return null;
    }
    const files = isRecord(parsed) && Array.isArray(parsed.files) ? parsed.files : null;
    if (files === null) return null;
    let markdownText: string | null = null;
    for (const file of files) {
      if (!isRecord(file)) continue;
      if (typeof file.path !== "string" || typeof file.contents !== "string") continue;
      if (file.path === "SKILL.md" || file.path.endsWith("/SKILL.md")) {
        markdownText = file.contents;
        break;
      }
    }
    if (markdownText === null) return null;
    const candidateShas = new Set<string>([gitBlobSha(markdownText)]);
    if (markdownText.includes("\r\n")) {
      candidateShas.add(gitBlobSha(markdownText.replace(/\r\n/gu, "\n")));
    }
    const matches = tree.filter(
      (entry) =>
        entry.type === "blob" &&
        (entry.path === "SKILL.md" || entry.path.endsWith("/SKILL.md")) &&
        entry.sha !== null &&
        candidateShas.has(entry.sha),
    );
    if (matches.length !== 1) return null;
    const hit = matches[0]!;
    const skillPath = hit.path === "SKILL.md" ? "" : hit.path.slice(0, -"/SKILL.md".length);
    return { skillPath, markdownText };
  }

  async #resolveSkillWithMarkdown(
    source: string,
    commitSha: string,
    skillId: string,
    tree: readonly TreeEntry[],
  ): Promise<{ readonly skillPath: string; readonly markdownText: string }> {
    const pathKey = `${source}@${commitSha}#${skillId}`;
    const cachedPath = this.#resolvedPathCache.get(pathKey);
    if (cachedPath !== undefined) {
      const text = await this.#fetchRawMarkdown(source, commitSha, cachedPath);
      if (text !== null) return { skillPath: cachedPath, markdownText: text };
    }

    // 1. Fast path: directory name matches skillId (verify front matter name when present).
    const checkedPaths = new Set<string>();
    const dirCandidate = pickSkillPath(tree, skillId);
    let fallbackCandidate: { readonly skillPath: string; readonly markdownText: string } | null =
      null;
    if (dirCandidate !== null) {
      checkedPaths.add(dirCandidate);
      const text = await this.#fetchRawMarkdown(source, commitSha, dirCandidate);
      if (text !== null) {
        const parsed = parseSkillMarkdown(text);
        if (parsed.name === null || skillNamesMatch(parsed.name, skillId)) {
          this.#resolvedPathCache.set(pathKey, dirCandidate);
          return { skillPath: dirCandidate, markdownText: text };
        }
        fallbackCandidate = { skillPath: dirCandidate, markdownText: text };
      }
    } else {
      const rootCandidate = pickRootSkillPath(tree);
      if (rootCandidate !== null) {
        checkedPaths.add(rootCandidate);
        const text = await this.#fetchRawMarkdown(source, commitSha, rootCandidate);
        if (text !== null) {
          const parsed = parseSkillMarkdown(text);
          if (parsed.name === null || skillNamesMatch(parsed.name, skillId)) {
            this.#resolvedPathCache.set(pathKey, rootCandidate);
            return { skillPath: rootCandidate, markdownText: text };
          }
          fallbackCandidate = { skillPath: rootCandidate, markdownText: text };
        }
      }
    }

    // 2. Acceleration path: skills.sh snapshot -> Git blob SHA-1 lookup in pinned tree.
    const viaSnapshot = await this.#lookupViaSnapshot(source, skillId, tree);
    if (viaSnapshot !== null) {
      this.#resolvedPathCache.set(pathKey, viaSnapshot.skillPath);
      return viaSnapshot;
    }

    // 3. Bounded front matter scan when directory name differs from skillId and snapshot SHA is stale.
    const viaFrontmatter = await this.#lookupViaFrontmatterScan(
      source,
      commitSha,
      skillId,
      tree,
      checkedPaths,
    );
    if (viaFrontmatter !== null) {
      this.#resolvedPathCache.set(pathKey, viaFrontmatter.skillPath);
      return viaFrontmatter;
    }

    // 4. Fall back to the directory/root match if one was readable despite mismatched front matter.
    if (fallbackCandidate !== null) {
      this.#resolvedPathCache.set(pathKey, fallbackCandidate.skillPath);
      return fallbackCandidate;
    }

    throw new SidecarError(
      "skill_not_found",
      "skills.sh listed this skill, but its SKILL.md could not be read.",
      404,
    );
  }

  async #lookupViaFrontmatterScan(
    source: string,
    commitSha: string,
    skillId: string,
    tree: readonly TreeEntry[],
    checkedPaths: ReadonlySet<string>,
  ): Promise<{ readonly skillPath: string; readonly markdownText: string } | null> {
    const candidates = listSkillCandidates(tree)
      .filter((candidate) => !checkedPaths.has(candidate))
      .slice(0, MAX_FRONTMATTER_SCAN_CANDIDATES);
    for (const candidate of candidates) {
      let text: string | null;
      try {
        text = await this.#fetchRawMarkdown(source, commitSha, candidate);
      } catch {
        continue;
      }
      if (text === null) continue;
      const parsed = parseSkillMarkdown(text);
      if (parsed.name !== null && skillNamesMatch(parsed.name, skillId)) {
        return { skillPath: candidate, markdownText: text };
      }
    }
    return null;
  }

  #githubHeaders(accept = "application/vnd.github+json"): Readonly<Record<string, string>> {
    return {
      accept,
      "user-agent": "t3code-workbench-sidecar",
      ...(this.#githubToken === null ? {} : { authorization: `Bearer ${this.#githubToken}` }),
    };
  }

  async #request(
    url: URL,
    headers: Readonly<Record<string, string>>,
    timeoutMs: number = this.#timeoutMs,
  ): Promise<Response> {
    try {
      return await this.#fetch(url, {
        headers,
        redirect: "follow",
        signal: AbortSignal.timeout(timeoutMs),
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
