import { execFile, spawn, type ChildProcess } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { SidecarError } from "../errors.ts";
import { isRecord } from "../util.ts";
import type { HindsightClient } from "./hindsightClient.ts";

const execFileAsync = promisify(execFile);

const GITLOG_HEAD_PREFIX = "gitlog-head:";
const PROJECT_RETAIN_TAG = "project:{gitProject}";
const GIT_TIMEOUT_MS = 5_000;
const GIT_LOG_TIMEOUT_MS = 30_000;
const GIT_LOG_MAX_BUFFER = 32 * 1024 * 1024;
const DEEPEN_TIMEOUT_MS = 15 * 60_000;
const MAX_OUTPUT_CHARS = 8_192;
const BANK_ID_MAX_LEN = 128;
const MAX_COMMITS_LIMIT = 5_000;
const MAX_SINCE_DAYS = 3_650;
const MAX_GITLOG_CHARS = 500_000;
const GITLOG_US = "\x1f";
const GITLOG_RS = "\x1e";
const GITLOG_DIVIDER = "\n\n---\n\n";
const RESERVED_TAG_PREFIX = /^(source|harness):/u;
const OBSERVATION_SCOPE_MODES = new Set([
  "shared",
  "combined",
  "per_tag",
  "all_combinations",
  "per_source",
]);

export type ProjectRepoSyncStatus =
  | "up_to_date"
  | "outdated"
  | "not_seeded"
  | "no_commits"
  | "unbound"
  | "unknown";

export type ProjectRepoSeedJobState = "idle" | "queued" | "running" | "done" | "error";

export interface ProjectMemoryRepoStatus {
  readonly path: string;
  readonly name: string;
  readonly isWorkspaceRoot: boolean;
  readonly isExternal: boolean;
  readonly branch: string | null;
  readonly currentHead: string | null;
  readonly seededHead: string | null;
  readonly commitsBehind: number | null;
  readonly syncStatus: ProjectRepoSyncStatus;
  readonly jobState: ProjectRepoSeedJobState;
  readonly jobMessage: string | null;
  readonly jobError: string | null;
  readonly jobUpdatedAt: string | null;
}

export interface ProjectMemoryStatusResponse {
  readonly workspaceRoot: string;
  readonly isScratch: boolean;
  readonly bound: boolean;
  readonly bankId: string | null;
  readonly defaultBankId: string;
  readonly worktreePath: string;
  readonly worktreeMapped: boolean;
  readonly retainTags: readonly string[];
  readonly hasExternalFolders: boolean;
  readonly externalFolderPaths: readonly string[];
  readonly deepenAvailable: boolean;
  readonly hindsightReachable: boolean;
  readonly hindsightError: string | null;
  readonly repos: readonly ProjectMemoryRepoStatus[];
}

export interface ProjectMemoryBindInput {
  readonly workspaceRoot: string;
  readonly bankId?: string | null;
  readonly ensureMode?: boolean;
  readonly repoPaths?: readonly string[];
}

export interface ProjectMemoryBindResponse {
  readonly changed: boolean;
  readonly skippedReason: "scratch" | "already_mapped" | null;
  readonly status: ProjectMemoryStatusResponse;
}

export interface ProjectMemoryUnbindResponse {
  readonly changed: boolean;
  readonly removedBankId: string | null;
  readonly status: ProjectMemoryStatusResponse;
}

export interface ProjectMemorySeedRange {
  readonly maxCommits?: number;
  readonly sinceDays?: number;
  readonly sinceDate?: string;
  readonly allCommits?: boolean;
}

export interface ProjectMemorySeedInput extends ProjectMemorySeedRange {
  readonly workspaceRoot: string;
  readonly repoPaths?: readonly string[];
  readonly extraRepoPaths?: readonly string[];
  readonly bankId?: string | null;
  readonly force?: boolean;
}

export interface ProjectMemorySeedResponse {
  readonly bankId: string;
  readonly started: readonly string[];
  readonly skipped: ReadonlyArray<{ readonly path: string; readonly reason: string }>;
  readonly status: ProjectMemoryStatusResponse;
}

export interface DeepenRunArgs {
  readonly deepenScriptPath: string;
  readonly repoPath: string;
  readonly bankId: string;
  readonly configPath: string;
  readonly extraArgs?: readonly string[];
  readonly extraEnv?: Readonly<Record<string, string>>;
}

export interface DeepenRunResult {
  readonly ok: boolean;
  readonly output: string;
  readonly error?: string;
}

export type ProjectMemoryHindsightClient = Pick<HindsightClient, "getDocumentTags"> &
  Partial<Pick<HindsightClient, "hasGitlogStrategy" | "retainDocument" | "waitForOperation">>;

export interface ProjectMemoryServiceOptions {
  readonly hindsightClient: ProjectMemoryHindsightClient;
  readonly configPath?: string;
  readonly homeDir?: string;
  readonly t3StateDir?: string;
  readonly deepenScriptPath?: string;
  readonly runDeepen?: (args: DeepenRunArgs) => Promise<DeepenRunResult>;
  readonly now?: () => Date;
}

interface RepoJobRecord {
  state: ProjectRepoSeedJobState;
  message: string | null;
  error: string | null;
  updatedAt: string | null;
}

function expandHomeDir(inputPath: string, homeDir: string): string {
  const expanded =
    inputPath === "~" || inputPath.startsWith("~/")
      ? path.join(homeDir, inputPath.slice(1))
      : inputPath;
  const resolved = path.resolve(expanded);
  return resolved === path.sep ? resolved : resolved.replace(/\/+$/u, "");
}

function isWithinDir(target: string, base: string): boolean {
  return target === base || target.startsWith(base + path.sep);
}

function normalizeAbsoluteWorkspaceRoot(raw: string, homeDir: string): string {
  const trimmed = raw.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/u.test(trimmed)) {
    throw new SidecarError("invalid_request", '"workspaceRoot" must be a valid path.', 400);
  }
  const expanded =
    trimmed === "~" || trimmed.startsWith("~/") ? path.join(homeDir, trimmed.slice(1)) : trimmed;
  if (!path.isAbsolute(expanded)) {
    throw new SidecarError("invalid_request", '"workspaceRoot" must be an absolute path.', 400);
  }
  const normalized = path.resolve(expanded).replace(/\/+$/u, "") || path.sep;
  if (normalized === path.sep || normalized === homeDir) {
    throw new SidecarError(
      "invalid_request",
      '"workspaceRoot" cannot be the filesystem root or home directory.',
      400,
    );
  }
  return normalized;
}

export function defaultBankIdForWorkspace(workspaceRoot: string): string {
  const rawName = path.basename(workspaceRoot).trim();
  const sanitized = rawName
    .replace(/[\s/\\?#%]+/gu, "-")
    .replace(/[\u0000-\u001f\u007f]/gu, "")
    .replace(/^-+|-+$/gu, "");
  const suffix = (sanitized || "project").slice(0, 96);
  return `coding-agent::${suffix}`;
}

export function validateBankId(raw: string): string {
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > BANK_ID_MAX_LEN ||
    /[\u0000-\u001f\u007f\s/\\?#%]/u.test(trimmed)
  ) {
    throw new SidecarError(
      "invalid_request",
      "记忆库名称无效：不能为空、不能包含空白字符或 / \\ ? # %，长度不超过 128。",
      400,
    );
  }
  return trimmed;
}

function isScratchWorkspace(workspaceRoot: string, homeDir: string, t3StateDir: string): boolean {
  const scratchRoots = [
    path.resolve(homeDir, ".t3", "scratch"),
    path.resolve(t3StateDir, "scratch"),
  ];
  return scratchRoots.some((root) => isWithinDir(workspaceRoot, root));
}

function resolveT3WorktreesRoot(homeDir: string, t3StateDir: string): string {
  const defaultRoot = path.resolve(homeDir, ".t3", "worktrees");
  try {
    const rawText = readFileSync(path.join(t3StateDir, "settings.json"), "utf8");
    const parsed: unknown = JSON.parse(rawText);
    if (isRecord(parsed) && typeof parsed.worktreesDirectory === "string") {
      const configured = parsed.worktreesDirectory.trim();
      if (configured.length > 0) {
        const expanded =
          configured === "~" || configured.startsWith("~/")
            ? path.join(homeDir, configured.slice(1))
            : configured;
        if (path.isAbsolute(expanded)) {
          const resolved = path.resolve(expanded);
          if (path.dirname(resolved) !== resolved) {
            return resolved;
          }
        }
      }
    }
  } catch {
    // Fall back to default T3 worktrees directory when settings.json is absent or unreadable.
  }
  return defaultRoot;
}

function isGitRepoDirectory(directory: string): boolean {
  try {
    const stat = lstatSync(path.join(directory, ".git"));
    return stat.isDirectory() || stat.isFile();
  } catch {
    return false;
  }
}

function ownsGitHistory(directory: string): boolean {
  try {
    return lstatSync(path.join(directory, ".git")).isDirectory();
  } catch {
    return false;
  }
}

function safeChildDirs(directory: string): string[] {
  try {
    return readdirSync(directory, { withFileTypes: true })
      .filter(
        (entry) =>
          entry.isDirectory() && !entry.name.startsWith(".") && entry.name !== "node_modules",
      )
      .map((entry) => path.join(directory, entry.name))
      .toSorted();
  } catch {
    return [];
  }
}

function discoverWorkspaceGitRepos(
  workspaceRoot: string,
  extraRepoPaths: readonly string[],
  homeDir: string,
): {
  readonly repoPaths: readonly string[];
  readonly externalFolderPaths: readonly string[];
} {
  const seen = new Set<string>();
  const repoPaths: string[] = [];
  const externalSet = new Set<string>();

  const addRepo = (candidate: string) => {
    const normalized = path.resolve(candidate);
    if (seen.has(normalized)) return;
    if (!isGitRepoDirectory(normalized)) return;
    seen.add(normalized);
    repoPaths.push(normalized);
  };

  if (existsSync(workspaceRoot)) {
    if (isGitRepoDirectory(workspaceRoot)) {
      addRepo(workspaceRoot);
    }
    for (const child of safeChildDirs(workspaceRoot)) {
      if (ownsGitHistory(child)) {
        addRepo(child);
        continue;
      }
      if (isGitRepoDirectory(child)) continue;
      for (const nested of safeChildDirs(child)) {
        if (ownsGitHistory(nested)) {
          addRepo(nested);
        }
      }
    }
  }

  for (const rawPath of extraRepoPaths) {
    const trimmed = rawPath.trim();
    if (!trimmed || /[\u0000-\u001f\u007f]/u.test(trimmed)) continue;
    const expanded = expandHomeDir(trimmed, homeDir);
    if (!path.isAbsolute(expanded)) continue;
    if (!isWithinDir(expanded, workspaceRoot)) {
      externalSet.add(expanded);
    }
    addRepo(expanded);
  }

  return {
    repoPaths,
    externalFolderPaths: [...externalSet].toSorted(),
  };
}

async function runGitCommand(repoPath: string, args: readonly string[]): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["-C", repoPath, "-c", "log.showSignature=false", ...args],
      {
        encoding: "utf8",
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: 1024 * 1024,
        env: { ...process.env, GIT_NO_LAZY_FETCH: "1" },
      },
    );
    return stdout.trim();
  } catch {
    return null;
  }
}

async function readGitHead(repoPath: string): Promise<string | null> {
  const sha = await runGitCommand(repoPath, ["rev-parse", "HEAD"]);
  return sha && /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u.test(sha) ? sha : null;
}

async function readGitBranch(repoPath: string, hasHead: boolean): Promise<string | null> {
  const branch = await runGitCommand(repoPath, ["symbolic-ref", "--short", "-q", "HEAD"]);
  if (branch) return branch;
  return hasHead ? "detached" : null;
}

async function countCommitsSince(repoPath: string, sinceSha: string): Promise<number | null> {
  if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u.test(sinceSha)) return null;
  const output = await runGitCommand(repoPath, ["rev-list", "--count", `${sinceSha}..HEAD`]);
  if (output === null) return null;
  const parsed = Number.parseInt(output, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function readConfigObject(configPath: string): Record<string, unknown> {
  if (!existsSync(configPath)) return {};
  let rawText: string;
  try {
    rawText = readFileSync(configPath, "utf8");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new SidecarError("hindsight_config_error", `无法读取 Hindsight 配置：${message}`, 500);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new SidecarError(
      "hindsight_config_error",
      "~/.hindsight/coding-agent.json 不是合法的 JSON，请先修复该文件。",
      500,
    );
  }
  if (!isRecord(parsed)) {
    throw new SidecarError(
      "hindsight_config_error",
      "~/.hindsight/coding-agent.json 顶层必须是 JSON 对象。",
      500,
    );
  }
  return { ...parsed };
}

function writeConfigObjectAtomic(configPath: string, data: Record<string, unknown>): void {
  const dir = path.dirname(configPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tempPath = `${configPath}.tmp.${String(process.pid)}.${String(Date.now())}`;
  const serialized = `${JSON.stringify(data, null, 2)}\n`;
  try {
    writeFileSync(tempPath, serialized, { encoding: "utf8", mode: 0o600 });
    renameSync(tempPath, configPath);
    chmodSync(configPath, 0o600);
  } catch (error) {
    try {
      unlinkSync(tempPath);
    } catch {
      // Ignore cleanup errors.
    }
    const message = error instanceof Error ? error.message : String(error);
    throw new SidecarError("hindsight_config_error", `写入 Hindsight 配置失败：${message}`, 500);
  }
}

function findMappedEntry(
  mapPathToBank: Record<string, string>,
  targetPath: string,
  homeDir: string,
): { readonly key: string; readonly bankId: string } | null {
  for (const [key, value] of Object.entries(mapPathToBank)) {
    if (expandHomeDir(key, homeDir) === targetPath) {
      return { key, bankId: value };
    }
  }
  return null;
}

function readStringMap(raw: unknown): Record<string, string> {
  const result: Record<string, string> = {};
  if (!isRecord(raw)) return result;
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === "string" && v.trim().length > 0) {
      result[k] = v.trim();
    }
  }
  return result;
}

function readBankRetainTags(rawConfig: Record<string, unknown>, bankId: string): string[] {
  if (!isRecord(rawConfig.banks)) return [];
  const entry = rawConfig.banks[bankId];
  if (!isRecord(entry) || !Array.isArray(entry.retainTags)) return [];
  return entry.retainTags.filter(
    (tag): tag is string => typeof tag === "string" && tag.trim().length > 0,
  );
}

function ensureBankRetainTag(rawConfig: Record<string, unknown>, bankId: string): void {
  const banks: Record<string, unknown> = isRecord(rawConfig.banks) ? { ...rawConfig.banks } : {};
  const existing = isRecord(banks[bankId]) ? { ...banks[bankId] } : {};
  const currentTags = Array.isArray(existing.retainTags)
    ? existing.retainTags.filter(
        (tag): tag is string => typeof tag === "string" && tag.trim().length > 0,
      )
    : [];
  if (!currentTags.includes(PROJECT_RETAIN_TAG)) {
    currentTags.push(PROJECT_RETAIN_TAG);
  }
  existing.retainTags = currentTags;
  banks[bankId] = existing;
  rawConfig.banks = banks;
}

function cleanupDefaultBankEntryIfUnused(
  rawConfig: Record<string, unknown>,
  mapPathToBank: Record<string, string>,
  bankId: string,
): void {
  const stillReferenced = Object.values(mapPathToBank).some((value) => value === bankId);
  if (stillReferenced) return;
  if (!isRecord(rawConfig.banks)) return;
  const entry = rawConfig.banks[bankId];
  if (!isRecord(entry)) return;
  const keys = Object.keys(entry);
  if (
    keys.length === 1 &&
    keys[0] === "retainTags" &&
    Array.isArray(entry.retainTags) &&
    entry.retainTags.length === 1 &&
    entry.retainTags[0] === PROJECT_RETAIN_TAG
  ) {
    const banks: Record<string, unknown> = { ...rawConfig.banks };
    delete banks[bankId];
    if (Object.keys(banks).length === 0) {
      delete rawConfig.banks;
    } else {
      rawConfig.banks = banks;
    }
  }
}

function summarizeDeepenOutput(output: string): string {
  const lines = output
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const fullText = lines.join("\n");
  if (/\[gitlog\]\s+(?:current with HEAD|no new non-merge commits)/iu.test(fullText)) {
    return "提交历史已是最新";
  }
  if (/\[gitlog\]\s+no commits found/iu.test(fullText)) {
    return "暂无可导入提交";
  }
  const appendedMatch = /\[gitlog\]\s+appending\s+(\d+)\s+new commit/iu.exec(fullText);
  if (appendedMatch?.[1]) {
    return `已增量导入 ${appendedMatch[1]} 条新提交`;
  }
  const doneMatch = /\[gitlog\]\s+done:\s+(\d+)\s+commit messages/iu.exec(fullText);
  if (doneMatch?.[1]) {
    return `已导入 ${doneMatch[1]} 条提交`;
  }
  const ingestingMatch = /\[gitlog\]\s+ingesting last\s+(\d+)\s+commit messages/iu.exec(fullText);
  if (ingestingMatch?.[1]) {
    return `已导入 ${ingestingMatch[1]} 条提交`;
  }
  if (lines.some((line) => line.includes("deepen complete") || line.includes("✅"))) {
    return "提交历史导入完成";
  }
  const gitlogLine = lines.findLast(
    (line) => line.includes("[gitlog]") || line.includes("[deepen]"),
  );
  if (gitlogLine) return gitlogLine.slice(0, 180);
  const last = lines.at(-1);
  return last ? last.slice(0, 180) : "提交历史导入完成";
}

function isValidCalendarDate(raw: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(raw);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  );
}

export function parseSeedRangeInput(raw: {
  readonly maxCommits?: unknown;
  readonly sinceDays?: unknown;
  readonly sinceDate?: unknown;
  readonly allCommits?: unknown;
}): ProjectMemorySeedRange | null {
  let maxCommits: number | undefined;
  if (raw.maxCommits !== undefined && raw.maxCommits !== null) {
    if (
      typeof raw.maxCommits !== "number" ||
      !Number.isInteger(raw.maxCommits) ||
      raw.maxCommits < 1 ||
      raw.maxCommits > MAX_COMMITS_LIMIT
    ) {
      throw new SidecarError(
        "invalid_request",
        `"maxCommits" must be an integer between 1 and ${String(MAX_COMMITS_LIMIT)}.`,
        400,
      );
    }
    maxCommits = raw.maxCommits;
  }

  let sinceDays: number | undefined;
  if (raw.sinceDays !== undefined && raw.sinceDays !== null) {
    if (
      typeof raw.sinceDays !== "number" ||
      !Number.isInteger(raw.sinceDays) ||
      raw.sinceDays < 1 ||
      raw.sinceDays > MAX_SINCE_DAYS
    ) {
      throw new SidecarError(
        "invalid_request",
        `"sinceDays" must be an integer between 1 and ${String(MAX_SINCE_DAYS)}.`,
        400,
      );
    }
    sinceDays = raw.sinceDays;
  }

  let sinceDate: string | undefined;
  if (raw.sinceDate !== undefined && raw.sinceDate !== null) {
    if (typeof raw.sinceDate !== "string" || !isValidCalendarDate(raw.sinceDate)) {
      throw new SidecarError(
        "invalid_request",
        '"sinceDate" must be a valid calendar date in YYYY-MM-DD format.',
        400,
      );
    }
    sinceDate = raw.sinceDate;
  }

  let allCommits: boolean | undefined;
  if (raw.allCommits !== undefined && raw.allCommits !== null) {
    if (typeof raw.allCommits !== "boolean") {
      throw new SidecarError("invalid_request", '"allCommits" must be a boolean.', 400);
    }
    allCommits = raw.allCommits;
  }

  if (sinceDays !== undefined && sinceDate !== undefined) {
    throw new SidecarError(
      "invalid_request",
      '"sinceDays" and "sinceDate" cannot be combined.',
      400,
    );
  }

  if (
    allCommits === true &&
    (maxCommits !== undefined || sinceDays !== undefined || sinceDate !== undefined)
  ) {
    throw new SidecarError(
      "invalid_request",
      '"allCommits" cannot be combined with "maxCommits", "sinceDays", or "sinceDate".',
      400,
    );
  }

  if (
    maxCommits === undefined &&
    sinceDays === undefined &&
    sinceDate === undefined &&
    allCommits !== true
  ) {
    return null;
  }

  return {
    ...(maxCommits !== undefined ? { maxCommits } : {}),
    ...(sinceDays !== undefined ? { sinceDays } : {}),
    ...(sinceDate !== undefined ? { sinceDate } : {}),
    ...(allCommits === true ? { allCommits: true } : {}),
  };
}

interface ExtractedGitCommit {
  readonly date: string;
  readonly authorIso: string;
  readonly text: string;
}

async function extractGitLogCommits(
  repoPath: string,
  range: ProjectMemorySeedRange,
  now: Date,
  signal?: AbortSignal,
): Promise<readonly ExtractedGitCommit[]> {
  const effectiveMax = range.maxCommits ?? MAX_COMMITS_LIMIT;
  const args = [
    "-C",
    repoPath,
    "-c",
    "log.showSignature=false",
    "log",
    "-n",
    String(effectiveMax),
    "--no-merges",
    "--reverse",
    "--date=short",
    `--format=%h${GITLOG_US}%ad${GITLOG_US}%aI${GITLOG_US}%an${GITLOG_US}%s${GITLOG_US}%b${GITLOG_RS}`,
  ];
  if (range.sinceDate) {
    args.push(`--since=${range.sinceDate} 00:00:00`);
  } else if (range.sinceDays !== undefined) {
    const cutoffIso = new Date(now.getTime() - range.sinceDays * 86_400_000).toISOString();
    args.push(`--since=${cutoffIso}`);
  }

  const { stdout } = await execFileAsync("git", args, {
    encoding: "utf8",
    timeout: GIT_LOG_TIMEOUT_MS,
    maxBuffer: GIT_LOG_MAX_BUFFER,
    env: { ...process.env, GIT_NO_LAZY_FETCH: "1" },
    ...(signal ? { signal } : {}),
  });

  const commits: ExtractedGitCommit[] = [];
  for (const rawRecord of stdout.split(GITLOG_RS)) {
    const trimmed = rawRecord.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(GITLOG_US);
    const sha = parts[0]?.trim() ?? "";
    const date = parts[1]?.trim() ?? "";
    const authorIso = parts[2]?.trim() ?? "";
    const author = parts[3] ?? "";
    const subj = parts[4] ?? "";
    const body = parts.slice(5).join(GITLOG_US).trim();
    if (!sha || !date) continue;
    const msg = body ? `${subj}\n\n${body}` : subj;
    commits.push({
      date,
      authorIso,
      text: `${sha} ${date} ${author}\n${msg}`,
    });
  }
  return commits;
}

function buildGitlogDocument(
  records: readonly ExtractedGitCommit[],
  maxChars = MAX_GITLOG_CHARS,
): {
  readonly content: string;
  readonly count: number;
  readonly oldestDate: string;
  readonly newestDate: string;
  readonly newestAuthorIso: string;
  readonly truncated: boolean;
} {
  const full = records.map((r) => r.text).join(GITLOG_DIVIDER);
  let kept: ExtractedGitCommit[];
  let truncated = false;
  if (full.length <= maxChars) {
    kept = [...records];
  } else {
    truncated = true;
    const selectedFromNewest: ExtractedGitCommit[] = [];
    let totalLen = 0;
    for (let i = records.length - 1; i >= 0; i -= 1) {
      const rec = records[i]!;
      const extra =
        selectedFromNewest.length === 0 ? rec.text.length : GITLOG_DIVIDER.length + rec.text.length;
      if (totalLen + extra <= maxChars) {
        selectedFromNewest.push(rec);
        totalLen += extra;
      } else if (selectedFromNewest.length === 0) {
        selectedFromNewest.push({
          ...rec,
          text: rec.text.slice(0, maxChars),
        });
        break;
      } else {
        break;
      }
    }
    kept = selectedFromNewest.reverse();
  }

  let oldestDate = kept[0]!.date;
  let newestDate = kept[0]!.date;
  for (const rec of kept) {
    if (rec.date < oldestDate) oldestDate = rec.date;
    if (rec.date > newestDate) newestDate = rec.date;
  }
  return {
    content: kept.map((r) => r.text).join(GITLOG_DIVIDER),
    count: kept.length,
    oldestDate,
    newestDate,
    newestAuthorIso: kept.at(-1)!.authorIso,
    truncated,
  };
}

function readConfiguredRetainTags(rawConfig: Record<string, unknown>, bankId: string): string[] {
  const bankEntry = isRecord(rawConfig.banks) ? rawConfig.banks[bankId] : undefined;
  const rawTags =
    isRecord(bankEntry) && Array.isArray(bankEntry.retainTags)
      ? bankEntry.retainTags
      : Array.isArray(rawConfig.retainTags)
        ? rawConfig.retainTags
        : [];
  return rawTags.filter((tag): tag is string => typeof tag === "string" && tag.trim().length > 0);
}

function readConfiguredObservationScopes(
  rawConfig: Record<string, unknown>,
  bankId: string,
): string | readonly (readonly string[])[] {
  const bankEntry = isRecord(rawConfig.banks) ? rawConfig.banks[bankId] : undefined;
  const rawValue =
    isRecord(bankEntry) && bankEntry.observationScopes !== undefined
      ? bankEntry.observationScopes
      : rawConfig.observationScopes;
  if (typeof rawValue === "string") {
    return OBSERVATION_SCOPE_MODES.has(rawValue) ? rawValue : "shared";
  }
  if (Array.isArray(rawValue)) {
    const scopes = rawValue
      .filter((scope): scope is unknown[] => Array.isArray(scope))
      .map((scope) =>
        scope.filter((tag): tag is string => typeof tag === "string" && tag.trim().length > 0),
      );
    if (scopes.length > 0) return scopes;
  }
  return "shared";
}

function resolveRetainTagsAndScopes(
  rawConfig: Record<string, unknown>,
  bankId: string,
  repoName: string,
  head: string,
): {
  readonly tags: readonly string[];
  readonly observationScopes: string | readonly (readonly string[])[];
} {
  const configuredTags = readConfiguredRetainTags(rawConfig, bankId)
    .map((tag) =>
      tag
        .replace(/\{gitProject\}/gu, repoName)
        .replace(/\{project\}/gu, repoName)
        .replace(/\{bankId\}/gu, bankId)
        .trim(),
    )
    .filter((tag) => tag.length > 0 && !RESERVED_TAG_PREFIX.test(tag));

  const tags = [
    ...new Set([...configuredTags, "source:git", "source:git-log", `${GITLOG_HEAD_PREFIX}${head}`]),
  ];

  const configuredScopes = readConfiguredObservationScopes(rawConfig, bankId);
  const observationScopes =
    configuredScopes === "per_source"
      ? [
          [],
          ...[...new Set(tags.filter((tag) => tag.startsWith("source:")))]
            .toSorted()
            .map((source) => [source]),
        ]
      : configuredScopes;

  return { tags, observationScopes };
}

export class ProjectMemoryService {
  readonly #hindsightClient: ProjectMemoryHindsightClient;
  readonly #configPath: string;
  readonly #homeDir: string;
  readonly #t3StateDir: string;
  readonly #deepenScriptPath: string;
  readonly #runDeepenOverride: ((args: DeepenRunArgs) => Promise<DeepenRunResult>) | null;
  readonly #now: () => Date;
  #configLock: Promise<unknown> = Promise.resolve();
  readonly #bankQueues = new Map<string, Promise<void>>();
  readonly #jobs = new Map<string, RepoJobRecord>();
  readonly #activeChildren = new Set<ChildProcess>();
  readonly #activeControllers = new Set<AbortController>();

  constructor(options: ProjectMemoryServiceOptions) {
    this.#hindsightClient = options.hindsightClient;
    this.#homeDir = (options.homeDir ?? os.homedir()).replace(/\/+$/u, "");
    this.#configPath =
      options.configPath ?? path.join(this.#homeDir, ".hindsight", "coding-agent.json");
    this.#t3StateDir = options.t3StateDir ?? path.join(this.#homeDir, ".t3", "userdata");
    this.#deepenScriptPath =
      options.deepenScriptPath ??
      path.join(this.#homeDir, ".hindsight", "coding-agents", "dist", "deepen.js");
    this.#runDeepenOverride = options.runDeepen ?? null;
    this.#now = options.now ?? (() => new Date());
  }

  #withConfigLock<T>(operation: () => Promise<T> | T): Promise<T> {
    const next = this.#configLock.then(operation, operation);
    this.#configLock = next.catch(() => {});
    return next;
  }

  #jobKey(bankId: string, repoPath: string): string {
    return `${bankId}::${path.resolve(repoPath)}`;
  }

  #readJob(bankId: string | null, repoPath: string): RepoJobRecord {
    if (!bankId) {
      return { state: "idle", message: null, error: null, updatedAt: null };
    }
    return (
      this.#jobs.get(this.#jobKey(bankId, repoPath)) ?? {
        state: "idle",
        message: null,
        error: null,
        updatedAt: null,
      }
    );
  }

  #setJob(bankId: string, repoPath: string, patch: Partial<RepoJobRecord>): void {
    const key = this.#jobKey(bankId, repoPath);
    const current = this.#jobs.get(key) ?? {
      state: "idle",
      message: null,
      error: null,
      updatedAt: null,
    };
    this.#jobs.set(key, {
      ...current,
      ...patch,
      updatedAt: this.#now().toISOString(),
    });
  }

  #isDeepenAvailable(): boolean {
    return this.#runDeepenOverride !== null || existsSync(this.#deepenScriptPath);
  }

  #spawnDeepen(args: DeepenRunArgs): Promise<DeepenRunResult> {
    if (this.#runDeepenOverride) {
      return this.#runDeepenOverride(args);
    }
    return new Promise((resolve) => {
      const child = spawn(
        process.execPath,
        [
          args.deepenScriptPath,
          "--repo",
          args.repoPath,
          "--bank",
          args.bankId,
          "--config",
          args.configPath,
          ...(args.extraArgs ?? []),
        ],
        {
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
          ...(args.extraEnv ? { env: { ...process.env, ...args.extraEnv } } : {}),
        },
      );
      this.#activeChildren.add(child);
      let output = "";
      const append = (chunk: Buffer) => {
        output += chunk.toString("utf8");
        if (output.length > MAX_OUTPUT_CHARS) {
          output = output.slice(-MAX_OUTPUT_CHARS);
        }
      };
      child.stdout?.on("data", append);
      child.stderr?.on("data", append);

      let settled = false;
      const finish = (result: DeepenRunResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.#activeChildren.delete(child);
        resolve(result);
      };

      const timer = setTimeout(() => {
        try {
          child.kill("SIGTERM");
        } catch {
          // Ignore kill failures on already-exited child.
        }
        finish({
          ok: false,
          output,
          error: "提交历史导入超时（15 分钟），请稍后重试。",
        });
      }, DEEPEN_TIMEOUT_MS);

      child.on("error", (error) => {
        finish({
          ok: false,
          output,
          error: `启动 deepen.js 失败：${error.message}`,
        });
      });

      child.on("close", (code) => {
        if (code === 0) {
          finish({ ok: true, output });
        } else {
          const tail = output
            .split(/\r?\n/u)
            .map((line) => line.trim())
            .filter((line) => line.length > 0)
            .slice(-3)
            .join(" | ");
          finish({
            ok: false,
            output,
            error: tail || `deepen.js 退出异常（code ${String(code)}）。`,
          });
        }
      });
    });
  }

  async #runCustomRangeSeed(
    bankId: string,
    repoPath: string,
    range: ProjectMemorySeedRange,
  ): Promise<void> {
    const controller = new AbortController();
    this.#activeControllers.add(controller);
    try {
      const head = await readGitHead(repoPath);
      if (head === null) {
        this.#setJob(bankId, repoPath, {
          state: "done",
          message: "所选范围内暂无提交",
          error: null,
        });
        return;
      }

      const commits = await extractGitLogCommits(repoPath, range, this.#now(), controller.signal);
      if (commits.length === 0) {
        this.#setJob(bankId, repoPath, {
          state: "done",
          message: "所选范围内暂无提交",
          error: null,
        });
        return;
      }

      const doc = buildGitlogDocument(commits);
      this.#setJob(bankId, repoPath, {
        state: "running",
        message: `正在导入 ${String(doc.count)} 条提交（${doc.oldestDate} ~ ${doc.newestDate}）…`,
        error: null,
      });

      if (this.#hindsightClient.hasGitlogStrategy) {
        const hasStrategy = await this.#hindsightClient.hasGitlogStrategy(
          bankId,
          controller.signal,
        );
        if (!hasStrategy && this.#isDeepenAvailable()) {
          const initResult = await this.#spawnDeepen({
            deepenScriptPath: this.#deepenScriptPath,
            repoPath,
            bankId,
            configPath: this.#configPath,
            extraArgs: ["--git-ingest", "none"],
            extraEnv: { HINDSIGHT_RETAIN_SESSIONS: "0" },
          });
          if (!initResult.ok) {
            throw new Error(initResult.error ?? "初始化记忆库策略失败。");
          }
          if (controller.signal.aborted) {
            throw new SidecarError("cancelled", "请求已取消。", 400);
          }
        }
      }

      if (!this.#hindsightClient.retainDocument) {
        throw new Error("当前 Hindsight 客户端不支持自定义范围导入。");
      }

      const repoName = path.basename(repoPath);
      const rawConfig = readConfigObject(this.#configPath);
      const { tags, observationScopes } = resolveRetainTagsAndScopes(
        rawConfig,
        bankId,
        repoName,
        head,
      );

      const retainResult = await this.#hindsightClient.retainDocument(
        {
          bankId,
          content: doc.content,
          context: `git commit-message history for ${repoName}`,
          documentId: `gitlog:${repoName}`,
          tags,
          strategy: "gitlog",
          observationScopes,
          timestamp: doc.newestAuthorIso || null,
        },
        controller.signal,
      );

      if (retainResult.operationId && this.#hindsightClient.waitForOperation) {
        const opResult = await this.#hindsightClient.waitForOperation(
          bankId,
          retainResult.operationId,
          {
            signal: controller.signal,
            timeoutMs: DEEPEN_TIMEOUT_MS,
          },
        );
        if (opResult.status !== "completed") {
          throw new Error(
            opResult.error ??
              (opResult.status === "cancelled"
                ? "Hindsight 记忆提取已取消。"
                : `Hindsight 记忆提取失败（${opResult.status}）。`),
          );
        }
      }

      const suffix = doc.truncated ? "，已截断更早提交" : "";
      this.#setJob(bankId, repoPath, {
        state: "done",
        message: `已导入 ${String(doc.count)} 条提交（${doc.oldestDate} ~ ${doc.newestDate}）${suffix}`,
        error: null,
      });
    } finally {
      this.#activeControllers.delete(controller);
    }
  }

  #enqueueSeedJob(bankId: string, repoPath: string, range: ProjectMemorySeedRange | null): void {
    this.#setJob(bankId, repoPath, {
      state: "queued",
      message: "等待导入…",
      error: null,
    });
    const prev = this.#bankQueues.get(bankId) ?? Promise.resolve();
    const run = prev
      .catch(() => {})
      .then(async () => {
        if (range !== null) {
          this.#setJob(bankId, repoPath, {
            state: "running",
            message: "正在读取提交历史…",
            error: null,
          });
          try {
            await this.#runCustomRangeSeed(bankId, repoPath, range);
          } catch (error) {
            this.#setJob(bankId, repoPath, {
              state: "error",
              message: null,
              error: error instanceof Error ? error.message : "提交历史导入失败。",
            });
          }
          return;
        }

        this.#setJob(bankId, repoPath, {
          state: "running",
          message: "正在增量导入提交历史…",
          error: null,
        });
        const result = await this.#spawnDeepen({
          deepenScriptPath: this.#deepenScriptPath,
          repoPath,
          bankId,
          configPath: this.#configPath,
        });
        if (result.ok) {
          this.#setJob(bankId, repoPath, {
            state: "done",
            message: summarizeDeepenOutput(result.output),
            error: null,
          });
        } else {
          this.#setJob(bankId, repoPath, {
            state: "error",
            message: null,
            error: result.error ?? "提交历史导入失败。",
          });
        }
      });
    this.#bankQueues.set(bankId, run);
  }

  async getProjectStatus(input: {
    readonly workspaceRoot: string;
    readonly repoPaths?: readonly string[];
    readonly signal?: AbortSignal;
  }): Promise<ProjectMemoryStatusResponse> {
    const normalizedRoot = normalizeAbsoluteWorkspaceRoot(input.workspaceRoot, this.#homeDir);
    const isScratch = isScratchWorkspace(normalizedRoot, this.#homeDir, this.#t3StateDir);
    const worktreesRoot = resolveT3WorktreesRoot(this.#homeDir, this.#t3StateDir);
    const worktreePath = path.join(worktreesRoot, path.basename(normalizedRoot));
    const defaultBankId = defaultBankIdForWorkspace(normalizedRoot);

    const rawConfig = readConfigObject(this.#configPath);
    const mapPathToBank = readStringMap(rawConfig.mapPathToBank);
    const rootEntry = findMappedEntry(mapPathToBank, normalizedRoot, this.#homeDir);
    const worktreeEntry = findMappedEntry(mapPathToBank, worktreePath, this.#homeDir);

    const bound = !isScratch && rootEntry !== null;
    const bankId = bound ? rootEntry.bankId : null;
    const worktreeMapped =
      bankId !== null && worktreeEntry !== null && worktreeEntry.bankId === bankId;
    const retainTags = bankId !== null ? readBankRetainTags(rawConfig, bankId) : [];

    const { repoPaths, externalFolderPaths } = discoverWorkspaceGitRepos(
      normalizedRoot,
      input.repoPaths ?? [],
      this.#homeDir,
    );

    let hindsightReachable = true;
    let hindsightError: string | null = null;

    const repos: ProjectMemoryRepoStatus[] = [];
    for (const repoPath of repoPaths) {
      const name = path.basename(repoPath);
      const isWorkspaceRoot = repoPath === normalizedRoot;
      const isExternal = !isWithinDir(repoPath, normalizedRoot);
      const currentHead = await readGitHead(repoPath);
      const branch = await readGitBranch(repoPath, currentHead !== null);
      const job = this.#readJob(bankId, repoPath);

      let seededHead: string | null = null;
      let commitsBehind: number | null = null;
      let syncStatus: ProjectRepoSyncStatus;

      if (currentHead === null) {
        syncStatus = "no_commits";
      } else if (bankId === null) {
        syncStatus = "unbound";
      } else if (!hindsightReachable) {
        syncStatus = "unknown";
      } else {
        try {
          const tags = await this.#hindsightClient.getDocumentTags(
            bankId,
            `gitlog:${name}`,
            input.signal,
          );
          const headTag = tags?.find((tag) => tag.startsWith(GITLOG_HEAD_PREFIX));
          seededHead = headTag ? headTag.slice(GITLOG_HEAD_PREFIX.length) : null;
          if (seededHead === null) {
            syncStatus = "not_seeded";
          } else if (seededHead === currentHead) {
            syncStatus = "up_to_date";
            commitsBehind = 0;
          } else {
            const behind = await countCommitsSince(repoPath, seededHead);
            commitsBehind = behind;
            syncStatus = behind === 0 ? "up_to_date" : "outdated";
          }
        } catch (error) {
          hindsightReachable = false;
          hindsightError =
            error instanceof Error ? error.message : "无法连接 Hindsight 服务查询同步状态。";
          syncStatus = "unknown";
        }
      }

      repos.push({
        path: repoPath,
        name,
        isWorkspaceRoot,
        isExternal,
        branch,
        currentHead,
        seededHead,
        commitsBehind,
        syncStatus,
        jobState: job.state,
        jobMessage: job.message,
        jobError: job.error,
        jobUpdatedAt: job.updatedAt,
      });
    }

    return {
      workspaceRoot: normalizedRoot,
      isScratch,
      bound,
      bankId,
      defaultBankId,
      worktreePath,
      worktreeMapped,
      retainTags,
      hasExternalFolders: externalFolderPaths.length > 0,
      externalFolderPaths,
      deepenAvailable: this.#runDeepenOverride !== null || existsSync(this.#deepenScriptPath),
      hindsightReachable,
      hindsightError,
      repos,
    };
  }

  async bindProject(
    input: ProjectMemoryBindInput,
    signal?: AbortSignal,
  ): Promise<ProjectMemoryBindResponse> {
    const normalizedRoot = normalizeAbsoluteWorkspaceRoot(input.workspaceRoot, this.#homeDir);
    const isScratch = isScratchWorkspace(normalizedRoot, this.#homeDir, this.#t3StateDir);
    if (isScratch) {
      const status = await this.getProjectStatus({
        workspaceRoot: normalizedRoot,
        ...(input.repoPaths ? { repoPaths: input.repoPaths } : {}),
        ...(signal ? { signal } : {}),
      });
      return { changed: false, skippedReason: "scratch", status };
    }

    const worktreesRoot = resolveT3WorktreesRoot(this.#homeDir, this.#t3StateDir);
    const worktreePath = path.join(worktreesRoot, path.basename(normalizedRoot));
    const requestedBankId =
      input.bankId && input.bankId.trim().length > 0
        ? validateBankId(input.bankId)
        : defaultBankIdForWorkspace(normalizedRoot);

    const writeOutcome = await this.#withConfigLock(() => {
      const rawConfig = readConfigObject(this.#configPath);
      const mapPathToBank = readStringMap(rawConfig.mapPathToBank);
      const existingRoot = findMappedEntry(mapPathToBank, normalizedRoot, this.#homeDir);
      const existingWorktree = findMappedEntry(mapPathToBank, worktreePath, this.#homeDir);

      if (input.ensureMode === true && existingRoot !== null) {
        return { changed: false, skippedReason: "already_mapped" as const };
      }

      const previousBankId = existingRoot?.bankId ?? null;
      if (existingRoot && existingRoot.key !== normalizedRoot) {
        delete mapPathToBank[existingRoot.key];
      }
      mapPathToBank[normalizedRoot] = requestedBankId;

      const worktreeBelongsToAnotherBank =
        existingWorktree !== null &&
        existingWorktree.bankId !== requestedBankId &&
        existingWorktree.bankId !== previousBankId;

      if (!(input.ensureMode === true && worktreeBelongsToAnotherBank)) {
        if (existingWorktree && existingWorktree.key !== worktreePath) {
          delete mapPathToBank[existingWorktree.key];
        }
        mapPathToBank[worktreePath] = requestedBankId;
      }

      rawConfig.mapPathToBank = mapPathToBank;
      ensureBankRetainTag(rawConfig, requestedBankId);

      if (previousBankId && previousBankId !== requestedBankId) {
        cleanupDefaultBankEntryIfUnused(rawConfig, mapPathToBank, previousBankId);
      }

      writeConfigObjectAtomic(this.#configPath, rawConfig);
      return { changed: true, skippedReason: null };
    });

    const status = await this.getProjectStatus({
      workspaceRoot: normalizedRoot,
      ...(input.repoPaths ? { repoPaths: input.repoPaths } : {}),
      ...(signal ? { signal } : {}),
    });
    return {
      changed: writeOutcome.changed,
      skippedReason: writeOutcome.skippedReason,
      status,
    };
  }

  async unbindProject(
    input: {
      readonly workspaceRoot: string;
      readonly repoPaths?: readonly string[];
    },
    signal?: AbortSignal,
  ): Promise<ProjectMemoryUnbindResponse> {
    const normalizedRoot = normalizeAbsoluteWorkspaceRoot(input.workspaceRoot, this.#homeDir);
    const worktreesRoot = resolveT3WorktreesRoot(this.#homeDir, this.#t3StateDir);
    const worktreePath = path.join(worktreesRoot, path.basename(normalizedRoot));

    const writeOutcome = await this.#withConfigLock(() => {
      const rawConfig = readConfigObject(this.#configPath);
      const mapPathToBank = readStringMap(rawConfig.mapPathToBank);
      const existingRoot = findMappedEntry(mapPathToBank, normalizedRoot, this.#homeDir);
      if (existingRoot === null) {
        return { changed: false, removedBankId: null };
      }
      const removedBankId = existingRoot.bankId;
      delete mapPathToBank[existingRoot.key];

      const existingWorktree = findMappedEntry(mapPathToBank, worktreePath, this.#homeDir);
      if (existingWorktree && existingWorktree.bankId === removedBankId) {
        delete mapPathToBank[existingWorktree.key];
      }

      if (Object.keys(mapPathToBank).length === 0) {
        delete rawConfig.mapPathToBank;
      } else {
        rawConfig.mapPathToBank = mapPathToBank;
      }
      cleanupDefaultBankEntryIfUnused(rawConfig, mapPathToBank, removedBankId);
      writeConfigObjectAtomic(this.#configPath, rawConfig);
      return { changed: true, removedBankId };
    });

    const status = await this.getProjectStatus({
      workspaceRoot: normalizedRoot,
      ...(input.repoPaths ? { repoPaths: input.repoPaths } : {}),
      ...(signal ? { signal } : {}),
    });
    return {
      changed: writeOutcome.changed,
      removedBankId: writeOutcome.removedBankId,
      status,
    };
  }

  async triggerSeed(
    input: ProjectMemorySeedInput,
    signal?: AbortSignal,
  ): Promise<ProjectMemorySeedResponse> {
    const normalizedRoot = normalizeAbsoluteWorkspaceRoot(input.workspaceRoot, this.#homeDir);
    const range = parseSeedRangeInput(input);
    if (range === null && !this.#isDeepenAvailable()) {
      throw new SidecarError(
        "deepen_unavailable",
        `未找到 Hindsight 插件脚本：${this.#deepenScriptPath}`,
        503,
      );
    }

    const extraPaths = [...(input.extraRepoPaths ?? []), ...(input.repoPaths ?? [])];
    const currentStatus = await this.getProjectStatus({
      workspaceRoot: normalizedRoot,
      repoPaths: extraPaths,
      ...(signal ? { signal } : {}),
    });

    const bankId =
      input.bankId && input.bankId.trim().length > 0
        ? validateBankId(input.bankId)
        : currentStatus.bankId;
    if (!bankId) {
      throw new SidecarError(
        "project_not_bound",
        "当前项目尚未启用统一记忆库，请先开启后再导入提交历史。",
        400,
      );
    }

    const explicitTargets =
      input.repoPaths && input.repoPaths.length > 0
        ? new Set(input.repoPaths.map((p) => expandHomeDir(p, this.#homeDir)))
        : null;

    const targetRepos =
      explicitTargets !== null
        ? currentStatus.repos.filter((repo) => explicitTargets.has(repo.path))
        : currentStatus.repos;

    if (explicitTargets !== null && targetRepos.length === 0) {
      throw new SidecarError("invalid_request", "指定的仓库路径不存在或不是有效的 Git 仓库。", 400);
    }

    const started: string[] = [];
    const skipped: Array<{ readonly path: string; readonly reason: string }> = [];

    for (const repo of targetRepos) {
      if (repo.currentHead === null) {
        skipped.push({ path: repo.path, reason: "no_commits" });
        continue;
      }
      if (repo.jobState === "queued" || repo.jobState === "running") {
        skipped.push({ path: repo.path, reason: "already_running" });
        continue;
      }
      if (
        range === null &&
        explicitTargets === null &&
        input.force !== true &&
        repo.syncStatus === "up_to_date"
      ) {
        skipped.push({ path: repo.path, reason: "up_to_date" });
        continue;
      }
      this.#enqueueSeedJob(bankId, repo.path, range);
      started.push(repo.path);
    }

    const nextStatus = await this.getProjectStatus({
      workspaceRoot: normalizedRoot,
      repoPaths: extraPaths,
      ...(signal ? { signal } : {}),
    });

    return {
      bankId,
      started,
      skipped,
      status: nextStatus,
    };
  }

  /** Wait for all queued background seed tasks (used by tests). */
  async drainForTests(): Promise<void> {
    await Promise.all([...this.#bankQueues.values()].map((p) => p.catch(() => {})));
  }

  dispose(): void {
    for (const controller of this.#activeControllers) {
      controller.abort();
    }
    this.#activeControllers.clear();
    for (const child of this.#activeChildren) {
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore kill failures during shutdown.
      }
    }
    this.#activeChildren.clear();
  }
}
