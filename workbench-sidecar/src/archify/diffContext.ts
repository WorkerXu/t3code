import fs from "node:fs/promises";
import path from "node:path";

import { SidecarError } from "../errors.ts";
import { defaultArchifyGitExecutor, type ArchifyGitExecutor } from "./gitInfo.ts";
import type {
  ArchifyDiffContextResponse,
  ArchifyDiffFileEntry,
  ArchifyDiffKind,
  ArchifyDiffModuleSummary,
} from "./types.ts";

export const DIFF_CONTEXT_GIT_TIMEOUT_MS = 5_000;
export const MAX_DIFF_FILES = 80;
const MAX_DIFF_BUFFER_BYTES = 4 * 1024 * 1024;
const MAX_UNTRACKED_COUNT_LINES_BYTES = 512 * 1024;
const MONOREPO_ROOT_PREFIXES: ReadonlySet<string> = new Set([
  "apps",
  "packages",
  "services",
  "crates",
  "libs",
]);

function isGitTimeoutError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const record = error as {
    readonly killed?: unknown;
    readonly signal?: unknown;
    readonly code?: unknown;
  };
  return (
    record.killed === true ||
    record.signal === "SIGTERM" ||
    record.signal === "SIGKILL" ||
    record.code === "ETIMEDOUT"
  );
}

function validateOptionalGitRef(raw: string | undefined, fieldName: string): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (
    trimmed.length > 256 ||
    trimmed.startsWith("-") ||
    trimmed.includes("..") ||
    !/^[A-Za-z0-9._/@^{}~-]+$/u.test(trimmed)
  ) {
    throw new SidecarError("invalid_request", `"${fieldName}" 不是有效的 Git 引用。`, 400);
  }
  return trimmed;
}

function validateOptionalCommitSha(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (!/^[0-9a-f]{4,64}$/iu.test(trimmed)) {
    throw new SidecarError("invalid_request", '"commitSha" 必须是合法的十六进制提交哈希。', 400);
  }
  return trimmed;
}

/**
 * Parses `git diff --numstat -z` output.
 * Format:
 * - Normal entry: `<add>\t<del>\t<path>\0`
 * - Rename/copy entry: `<add>\t<del>\t\0<oldPath>\0<newPath>\0`
 */
function parseNumstatZ(stdout: string): Map<string, { additions: number; deletions: number }> {
  const result = new Map<string, { additions: number; deletions: number }>();
  if (!stdout) return result;
  const tokens = stdout.split("\0");
  let idx = 0;
  while (idx < tokens.length) {
    const token = tokens[idx]!;
    idx += 1;
    if (!token) continue;
    const parts = token.split("\t");
    if (parts.length < 3) continue;
    const addRaw = parts[0]!;
    const delRaw = parts[1]!;
    const pathPart = parts.slice(2).join("\t");
    const additions = /^\d+$/u.test(addRaw) ? Number(addRaw) : 0;
    const deletions = /^\d+$/u.test(delRaw) ? Number(delRaw) : 0;
    let filePath = pathPart;
    if (pathPart === "") {
      // Rename/copy: next two NUL tokens are oldPath and newPath.
      const _oldPath = tokens[idx] ?? "";
      const newPath = tokens[idx + 1] ?? "";
      idx += 2;
      filePath = newPath || _oldPath;
    }
    if (filePath) {
      result.set(filePath, { additions, deletions });
    }
  }
  return result;
}

/**
 * Parses `git diff --name-status -z` output.
 * Format:
 * - Standard: `<status>\0<path>\0`
 * - Rename/copy (`Rxxx`/`Cxxx`): `<status>\0<oldPath>\0<newPath>\0`
 */
function parseNameStatusZ(stdout: string): Array<{ readonly path: string; readonly status: string }> {
  const result: Array<{ readonly path: string; readonly status: string }> = [];
  if (!stdout) return result;
  const tokens = stdout.split("\0");
  let idx = 0;
  while (idx < tokens.length) {
    const rawStatus = tokens[idx];
    idx += 1;
    if (!rawStatus) continue;
    const statusCode = rawStatus[0]!.toUpperCase();
    if (statusCode === "R" || statusCode === "C") {
      const _oldPath = tokens[idx] ?? "";
      const newPath = tokens[idx + 1] ?? "";
      idx += 2;
      if (newPath) {
        result.push({ path: newPath, status: statusCode });
      }
    } else {
      const filePath = tokens[idx] ?? "";
      idx += 1;
      if (filePath) {
        result.push({ path: filePath, status: statusCode });
      }
    }
  }
  return result;
}

function moduleForPath(relPath: string): string {
  const normalized = relPath.replace(/\\/gu, "/").replace(/^\/+/u, "");
  const parts = normalized.split("/").filter(Boolean);
  if (parts.length <= 1) return "(root)";
  if (parts.length >= 3 && MONOREPO_ROOT_PREFIXES.has(parts[0]!.toLowerCase())) {
    return `${parts[0]!}/${parts[1]!}`;
  }
  return parts[0]!;
}

function buildModuleSummary(files: readonly ArchifyDiffFileEntry[]): readonly ArchifyDiffModuleSummary[] {
  const counts = new Map<string, number>();
  for (const file of files) {
    const mod = moduleForPath(file.path);
    counts.set(mod, (counts.get(mod) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .slice(0, 20)
    .map(([module, fileCount]) => ({ module, fileCount }));
}

async function countUntrackedAdditions(repoRoot: string, relPath: string): Promise<number> {
  try {
    const absPath = path.join(repoRoot, relPath);
    const stat = await fs.lstat(absPath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_UNTRACKED_COUNT_LINES_BYTES) {
      return 0;
    }
    const buf = await fs.readFile(absPath);
    for (let i = 0; i < Math.min(buf.byteLength, 2048); i += 1) {
      if (buf[i] === 0) return 0;
    }
    if (buf.byteLength === 0) return 0;
    const text = buf.toString("utf8");
    return text.endsWith("\n") ? text.split("\n").length - 1 : text.split("\n").length;
  } catch {
    return 0;
  }
}

export async function collectArchifyDiffContext(input: {
  readonly repoPath: string;
  readonly kind: ArchifyDiffKind;
  readonly baseRef?: string;
  readonly commitSha?: string;
  readonly execGit?: ArchifyGitExecutor;
  readonly timeoutMs?: number;
}): Promise<ArchifyDiffContextResponse> {
  const execGit = input.execGit ?? defaultArchifyGitExecutor;
  const timeoutMs = input.timeoutMs ?? DIFF_CONTEXT_GIT_TIMEOUT_MS;
  const requestedBaseRef = validateOptionalGitRef(input.baseRef, "baseRef");
  const requestedCommitSha = validateOptionalCommitSha(input.commitSha);

  const runGit = async (args: readonly string[]): Promise<string> => {
    try {
      const { stdout } = await execGit(args, {
        timeoutMs,
        maxBuffer: MAX_DIFF_BUFFER_BYTES,
      });
      return stdout;
    } catch (error) {
      if (isGitTimeoutError(error)) {
        throw new SidecarError("git_timeout", "Git 变更采集超时，请缩小范围后重试。", 504);
      }
      throw error;
    }
  };

  let repoRoot: string;
  try {
    repoRoot = path.resolve((await runGit(["-C", input.repoPath, "rev-parse", "--show-toplevel"])).trim());
  } catch (error) {
    if (error instanceof SidecarError) throw error;
    throw new SidecarError("not_a_git_repo", "目标目录不是有效的 Git 仓库。", 400);
  }

  const repoName = path.basename(repoRoot);
  const [branchName, headSha, hasOriginRemote] = await Promise.all([
    runGit(["-C", repoRoot, "symbolic-ref", "--short", "HEAD"])
      .then((out) => out.trim() || null)
      .catch((error) => {
        if (error instanceof SidecarError && error.code === "git_timeout") throw error;
        return null;
      }),
    runGit(["-C", repoRoot, "rev-parse", "HEAD"])
      .then((out) => out.trim() || null)
      .catch((error) => {
        if (error instanceof SidecarError && error.code === "git_timeout") throw error;
        return null;
      }),
    runGit(["-C", repoRoot, "remote", "get-url", "origin"])
      .then((out) => out.trim().length > 0)
      .catch((error) => {
        if (error instanceof SidecarError && error.code === "git_timeout") throw error;
        return false;
      }),
  ]);

  let resolvedBaseRef: string | null = requestedBaseRef ?? null;
  let mergeBaseSha: string | null = null;
  const allFiles: ArchifyDiffFileEntry[] = [];

  const collectDiffPair = async (diffBaseArgs: readonly string[], diffTree = false) => {
    const cmd = diffTree
      ? ["-C", repoRoot, "diff-tree", "--no-commit-id", "-r", "--root", "-M", "-z"]
      : ["-C", repoRoot, "diff", "-M", "-z"];
    const [numstatOut, statusOut] = await Promise.all([
      runGit([...cmd, "--numstat", ...diffBaseArgs]),
      runGit([...cmd, "--name-status", ...diffBaseArgs]),
    ]);
    const statsByPath = parseNumstatZ(numstatOut);
    const statusEntries = parseNameStatusZ(statusOut);
    const seen = new Set<string>();
    for (const entry of statusEntries) {
      seen.add(entry.path);
      const stat = statsByPath.get(entry.path) ?? { additions: 0, deletions: 0 };
      allFiles.push({
        path: entry.path,
        status: entry.status,
        additions: stat.additions,
        deletions: stat.deletions,
      });
    }
    for (const [filePath, stat] of statsByPath.entries()) {
      if (seen.has(filePath)) continue;
      allFiles.push({
        path: filePath,
        status: "M",
        additions: stat.additions,
        deletions: stat.deletions,
      });
    }
  };

  if (input.kind === "branch") {
    if (!resolvedBaseRef) {
      const originHead = await runGit([
        "-C",
        repoRoot,
        "symbolic-ref",
        "--short",
        "refs/remotes/origin/HEAD",
      ])
        .then((out) => out.trim() || null)
        .catch(() => null);
      if (originHead) {
        resolvedBaseRef = originHead;
      } else {
        for (const candidate of ["origin/main", "origin/master", "main", "master"]) {
          const exists = await runGit(["-C", repoRoot, "rev-parse", "--verify", "--quiet", candidate])
            .then((out) => out.trim().length > 0)
            .catch(() => false);
          if (exists) {
            resolvedBaseRef = candidate;
            break;
          }
        }
      }
    }

    if (resolvedBaseRef && headSha) {
      mergeBaseSha = await runGit(["-C", repoRoot, "merge-base", resolvedBaseRef, headSha])
        .then((out) => out.trim() || null)
        .catch((error) => {
          if (error instanceof SidecarError && error.code === "git_timeout") throw error;
          return null;
        });
      const rangeStart = mergeBaseSha ?? resolvedBaseRef;
      await collectDiffPair([`${rangeStart}..${headSha}`]);
    }
  } else if (input.kind === "commit") {
    const targetCommit = requestedCommitSha ?? headSha;
    if (targetCommit) {
      await collectDiffPair([targetCommit], true);
    }
  } else if (input.kind === "unstaged" || input.kind === "turn") {
    if (input.kind === "turn" && (requestedCommitSha || resolvedBaseRef)) {
      const targetRef = requestedCommitSha ?? resolvedBaseRef!;
      await collectDiffPair([targetRef]);
    } else if (headSha) {
      await collectDiffPair(["HEAD"]);
    } else {
      await collectDiffPair(["--cached"]);
    }

    const untrackedOut = await runGit([
      "-C",
      repoRoot,
      "ls-files",
      "--others",
      "--exclude-standard",
      "-z",
    ]).catch((error) => {
      if (error instanceof SidecarError && error.code === "git_timeout") throw error;
      return "";
    });
    const existingPaths = new Set(allFiles.map((file) => file.path));
    const untrackedPaths = untrackedOut.split("\0").filter((entry) => entry.length > 0);
    for (const relPath of untrackedPaths) {
      if (existingPaths.has(relPath)) continue;
      existingPaths.add(relPath);
      const additions =
        allFiles.length < MAX_DIFF_FILES ? await countUntrackedAdditions(repoRoot, relPath) : 0;
      allFiles.push({
        path: relPath,
        status: "?",
        additions,
        deletions: 0,
      });
    }
  }

  let totalAdditions = 0;
  let totalDeletions = 0;
  for (const file of allFiles) {
    totalAdditions += file.additions;
    totalDeletions += file.deletions;
  }

  const totalChangedFiles = allFiles.length;
  const truncated = totalChangedFiles > MAX_DIFF_FILES;
  const recommendedSkill: "archify-pr" | "archify-compare" =
    input.kind === "branch" || input.kind === "commit" ? "archify-pr" : "archify-compare";

  return {
    repoPath: repoRoot,
    repoName,
    kind: input.kind,
    branchName,
    headSha,
    baseRef: resolvedBaseRef,
    mergeBaseSha,
    hasOriginRemote,
    recommendedSkill,
    totalChangedFiles,
    totalAdditions,
    totalDeletions,
    truncated,
    files: truncated ? allFiles.slice(0, MAX_DIFF_FILES) : allFiles,
    moduleSummary: buildModuleSummary(allFiles),
  };
}
