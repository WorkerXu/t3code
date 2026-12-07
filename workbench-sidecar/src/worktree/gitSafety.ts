import fs from "node:fs";
import path from "node:path";

import { execGit, MAX_PREVIEW_FILES, parsePorcelainZ, sameFileIdentity } from "./git.ts";
import type {
  WorktreeCommitPreview,
  WorktreeDirtyFile,
  WorktreeInProgressOperation,
  WorktreeRepoGitSafetyReport,
} from "./types.ts";

const GIT_FETCH_TIMEOUT_MS = 20_000;
const MAX_COMMIT_PREVIEWS = 5;

export interface InspectRepoGitSafetyInput {
  readonly repositoryPath: string;
  readonly worktreePath: string;
  readonly name: string;
  readonly isProjectRoot?: boolean;
  readonly fetchRemote?: boolean;
}

export interface LinkedWorktreeRegistration {
  readonly realWorktreePath: string;
  readonly repositoryPath: string;
  readonly gitDir: string;
  readonly commonDir: string;
}

export function formatInProgressOperation(operation: WorktreeInProgressOperation): string {
  switch (operation) {
    case "rebase":
      return "rebase";
    case "merge":
      return "merge";
    case "cherry-pick":
      return "cherry-pick";
    case "revert":
      return "revert";
    case "bisect":
      return "bisect";
  }
}

export function detectInProgressOperation(gitDir: string): WorktreeInProgressOperation | null {
  if (
    fs.existsSync(path.join(gitDir, "rebase-merge")) ||
    fs.existsSync(path.join(gitDir, "rebase-apply"))
  ) {
    return "rebase";
  }
  if (fs.existsSync(path.join(gitDir, "MERGE_HEAD"))) {
    return "merge";
  }
  if (fs.existsSync(path.join(gitDir, "CHERRY_PICK_HEAD"))) {
    return "cherry-pick";
  }
  if (fs.existsSync(path.join(gitDir, "REVERT_HEAD"))) {
    return "revert";
  }
  if (fs.existsSync(path.join(gitDir, "BISECT_LOG"))) {
    return "bisect";
  }
  return null;
}

export async function inspectDirtyFiles(cwd: string): Promise<{
  readonly dirtyCount: number;
  readonly dirtyFiles: ReadonlyArray<WorktreeDirtyFile>;
}> {
  const result = await execGit({
    cwd,
    args: [
      "-c",
      "status.showUntrackedFiles=all",
      "status",
      "--porcelain",
      "--untracked-files=all",
      "--ignore-submodules=none",
      "-z",
    ],
  });
  if (result.timedOut || result.exitCode !== 0) {
    throw new Error(result.stderr.trim() || "git status 检查未提交改动失败。");
  }
  const allDirty = parsePorcelainZ(result.stdout)
    .filter((entry) => entry.xy !== "!!")
    .map((entry) => ({
      status: entry.xy.trim() || "?",
      path: entry.path,
    }));
  return {
    dirtyCount: allDirty.length,
    dirtyFiles: allDirty.slice(0, MAX_PREVIEW_FILES),
  };
}

export async function resolvePrimaryRemote(cwd: string): Promise<string | null> {
  const result = await execGit({
    cwd,
    args: ["remote"],
  });
  if (result.timedOut || result.exitCode !== 0) return null;
  const remotes = result.stdout
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (remotes.length === 0) return null;
  if (remotes.includes("origin")) return "origin";
  return remotes[0] ?? null;
}

export async function gitRefExists(cwd: string, fullRef: string): Promise<boolean> {
  const result = await execGit({
    cwd,
    args: ["show-ref", "--verify", "--quiet", "--", fullRef],
  });
  return !result.timedOut && result.exitCode === 0;
}

async function resolveCurrentBranch(cwd: string): Promise<string | null> {
  try {
    if (!fs.statSync(cwd).isDirectory()) return null;
  } catch {
    return null;
  }
  const result = await execGit({
    cwd,
    args: ["symbolic-ref", "--quiet", "--short", "HEAD"],
  });
  if (result.timedOut || result.exitCode !== 0) return null;
  const branch = result.stdout.trim();
  return branch.length > 0 ? branch : null;
}

export async function resolveDefaultBranch(input: {
  readonly worktreePath: string;
  readonly repositoryPath: string;
  readonly remoteName: string | null;
}): Promise<string | null> {
  const { worktreePath, repositoryPath, remoteName } = input;
  if (remoteName !== null) {
    const remoteHead = await execGit({
      cwd: worktreePath,
      args: ["symbolic-ref", "--quiet", `refs/remotes/${remoteName}/HEAD`],
    });
    if (!remoteHead.timedOut && remoteHead.exitCode === 0) {
      const raw = remoteHead.stdout.trim();
      const prefix = `refs/remotes/${remoteName}/`;
      if (raw.startsWith(prefix) && raw.length > prefix.length) {
        const candidate = raw.slice(prefix.length);
        if (
          (await gitRefExists(worktreePath, `refs/remotes/${remoteName}/${candidate}`)) ||
          (await gitRefExists(worktreePath, `refs/heads/${candidate}`))
        ) {
          return candidate;
        }
      }
    }
    if (await gitRefExists(worktreePath, `refs/remotes/${remoteName}/main`)) return "main";
    if (await gitRefExists(worktreePath, `refs/remotes/${remoteName}/master`)) return "master";
  }

  if (await gitRefExists(worktreePath, "refs/heads/main")) return "main";
  if (await gitRefExists(worktreePath, "refs/heads/master")) return "master";

  if (remoteName === null) {
    return resolveCurrentBranch(repositoryPath);
  }
  return null;
}

export async function resolveDefaultBranchRef(
  cwd: string,
  defaultBranch: string | null,
  remoteName: string | null,
): Promise<string | null> {
  if (defaultBranch === null) return null;
  if (remoteName !== null) {
    const remoteRef = `refs/remotes/${remoteName}/${defaultBranch}`;
    if (await gitRefExists(cwd, remoteRef)) return remoteRef;
  }
  const localRef = `refs/heads/${defaultBranch}`;
  if (await gitRefExists(cwd, localRef)) return localRef;
  return null;
}

async function countCommits(cwd: string, rangeArgs: readonly string[]): Promise<number> {
  const result = await execGit({
    cwd,
    args: ["rev-list", "--count", ...rangeArgs],
  });
  if (result.timedOut || result.exitCode !== 0) return 0;
  const parsed = Number.parseInt(result.stdout.trim(), 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
}

async function readCommitPreviews(
  cwd: string,
  rangeArgs: readonly string[],
): Promise<ReadonlyArray<WorktreeCommitPreview>> {
  const result = await execGit({
    cwd,
    args: ["log", "-n", String(MAX_COMMIT_PREVIEWS), "--format=%H%x1f%h%x1f%s", ...rangeArgs],
  });
  if (result.timedOut || result.exitCode !== 0) return [];
  const previews: WorktreeCommitPreview[] = [];
  for (const line of result.stdout.split(/\r?\n/u)) {
    if (line.length === 0) continue;
    const [sha, shortSha, ...rest] = line.split("\x1f");
    if (!sha || !shortSha) continue;
    previews.push({
      sha,
      shortSha,
      subject: rest.join("\x1f").trim(),
    });
  }
  return previews;
}

/**
 * Verifies that `worktreePath` is a valid linked Git worktree bidirectionally registered
 * with a source repository, without rejecting locked worktrees or worktrees with submodules.
 */
export async function resolveLinkedWorktreeRegistration(
  worktreePath: string,
): Promise<LinkedWorktreeRegistration | null> {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(worktreePath);
  } catch {
    return null;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) return null;

  let realWorktreePath: string;
  try {
    realWorktreePath = fs.realpathSync(worktreePath);
  } catch {
    return null;
  }

  const gitFile = path.join(realWorktreePath, ".git");
  let gitStat: fs.Stats;
  try {
    gitStat = fs.lstatSync(gitFile);
  } catch {
    return null;
  }
  if (!gitStat.isFile()) return null;

  let gitFileContent: string;
  try {
    gitFileContent = fs.readFileSync(gitFile, "utf8");
  } catch {
    return null;
  }
  const prefix = "gitdir: ";
  const rawPointer = gitFileContent.startsWith(prefix)
    ? gitFileContent.slice(prefix.length).replace(/[\r\n]+$/u, "")
    : "";
  if (rawPointer.length === 0) return null;
  const pointedAdminDir = path.resolve(realWorktreePath, rawPointer);

  const [adminDirResult, commonDirResult] = await Promise.all([
    execGit({
      cwd: realWorktreePath,
      args: ["rev-parse", "--absolute-git-dir"],
    }),
    execGit({
      cwd: realWorktreePath,
      args: ["rev-parse", "--git-common-dir"],
    }),
  ]);
  if (
    adminDirResult.timedOut ||
    adminDirResult.exitCode !== 0 ||
    commonDirResult.timedOut ||
    commonDirResult.exitCode !== 0
  ) {
    return null;
  }

  const adminDir = path.resolve(realWorktreePath, adminDirResult.stdout.replace(/[\r\n]+$/u, ""));
  if (!sameFileIdentity(adminDir, pointedAdminDir)) return null;

  const commonDir = path.resolve(realWorktreePath, commonDirResult.stdout.replace(/[\r\n]+$/u, ""));
  if (!sameFileIdentity(path.dirname(adminDir), path.join(commonDir, "worktrees"))) {
    return null;
  }

  let backlinkRaw: string;
  try {
    backlinkRaw = fs.readFileSync(path.join(adminDir, "gitdir"), "utf8").trim();
  } catch {
    return null;
  }
  const backlink = path.resolve(adminDir, backlinkRaw);
  if (
    path.basename(backlink) !== ".git" ||
    !sameFileIdentity(path.dirname(backlink), realWorktreePath)
  ) {
    return null;
  }

  const repositoryPath =
    path.basename(commonDir) === ".git" && fs.existsSync(path.dirname(commonDir))
      ? path.dirname(commonDir)
      : commonDir;

  return {
    realWorktreePath,
    repositoryPath,
    gitDir: adminDir,
    commonDir,
  };
}

export async function inspectRepoGitSafety(
  input: InspectRepoGitSafetyInput,
): Promise<WorktreeRepoGitSafetyReport> {
  const realWorktreePath = (() => {
    try {
      return fs.realpathSync(input.worktreePath);
    } catch {
      return path.resolve(input.worktreePath);
    }
  })();
  const realRepoPath = (() => {
    try {
      return fs.realpathSync(input.repositoryPath);
    } catch {
      return path.resolve(input.repositoryPath);
    }
  })();

  const remoteName = await resolvePrimaryRemote(realWorktreePath);
  const hasRemote = remoteName !== null;

  let fetchError: string | null = null;
  if (input.fetchRemote === true && remoteName !== null) {
    const fetchResult = await execGit({
      cwd: realWorktreePath,
      args: ["fetch", "--prune", "--", remoteName],
      timeoutMs: GIT_FETCH_TIMEOUT_MS,
    });
    if (fetchResult.timedOut) {
      fetchError = "拉取远端状态超时（20 秒），以下结果基于本地缓存引用。";
    } else if (fetchResult.exitCode !== 0) {
      fetchError = fetchResult.stderr.trim() || "拉取远端状态失败，以下结果基于本地缓存引用。";
    }
  }

  const [dirtyStatus, branchResult, headShaResult, gitDirResult] = await Promise.all([
    inspectDirtyFiles(realWorktreePath),
    execGit({
      cwd: realWorktreePath,
      args: ["symbolic-ref", "--quiet", "--short", "HEAD"],
    }),
    execGit({
      cwd: realWorktreePath,
      args: ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"],
    }),
    execGit({
      cwd: realWorktreePath,
      args: ["rev-parse", "--absolute-git-dir"],
    }),
  ]);

  const branch =
    !branchResult.timedOut && branchResult.exitCode === 0
      ? branchResult.stdout.trim() || null
      : null;
  const headSha =
    !headShaResult.timedOut && headShaResult.exitCode === 0
      ? headShaResult.stdout.trim() || null
      : null;
  const gitDir =
    !gitDirResult.timedOut && gitDirResult.exitCode === 0
      ? path.resolve(realWorktreePath, gitDirResult.stdout.replace(/[\r\n]+$/u, ""))
      : null;
  const inProgressOperation = gitDir !== null ? detectInProgressOperation(gitDir) : null;

  let upstreamRef: string | null = null;
  let noUpstreamBranch = false;
  let unpushedCommitCount = 0;
  let unpushedCommits: ReadonlyArray<WorktreeCommitPreview> = [];

  if (hasRemote && headSha !== null) {
    const upstreamResult = await execGit({
      cwd: realWorktreePath,
      args: ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"],
    });
    if (
      !upstreamResult.timedOut &&
      upstreamResult.exitCode === 0 &&
      upstreamResult.stdout.trim().length > 0
    ) {
      upstreamRef = upstreamResult.stdout.trim();
      unpushedCommitCount = await countCommits(realWorktreePath, [`${upstreamRef}..HEAD`]);
      if (unpushedCommitCount > 0) {
        unpushedCommits = await readCommitPreviews(realWorktreePath, [`${upstreamRef}..HEAD`]);
      }
    } else {
      unpushedCommitCount = await countCommits(realWorktreePath, ["HEAD", "--not", "--remotes"]);
      if (unpushedCommitCount > 0) {
        noUpstreamBranch = true;
        unpushedCommits = await readCommitPreviews(realWorktreePath, [
          "HEAD",
          "--not",
          "--remotes",
        ]);
      }
    }
  }

  const defaultBranch = await resolveDefaultBranch({
    worktreePath: realWorktreePath,
    repositoryPath: realRepoPath,
    remoteName,
  });
  const defaultBranchRef = await resolveDefaultBranchRef(
    realWorktreePath,
    defaultBranch,
    remoteName,
  );
  const isOnDefaultBranch = branch !== null && defaultBranch !== null && branch === defaultBranch;

  let isMergedIntoDefaultBranch: boolean | null = null;
  let unmergedCommitCount = 0;
  let unmergedCommits: ReadonlyArray<WorktreeCommitPreview> = [];

  if (headSha !== null && defaultBranchRef !== null) {
    const ancestorResult = await execGit({
      cwd: realWorktreePath,
      args: ["merge-base", "--is-ancestor", "HEAD", defaultBranchRef],
    });
    if (!ancestorResult.timedOut && ancestorResult.exitCode === 0) {
      isMergedIntoDefaultBranch = true;
      // If HEAD is already on the remote default branch (e.g. merged to main & pushed),
      // stale tracking refs like origin/feature must not keep reporting unpushed warnings.
      if (defaultBranchRef.startsWith("refs/remotes/")) {
        unpushedCommitCount = 0;
        unpushedCommits = [];
        noUpstreamBranch = false;
      }
    } else if (!ancestorResult.timedOut && ancestorResult.exitCode === 1) {
      isMergedIntoDefaultBranch = false;
      unmergedCommitCount = await countCommits(realWorktreePath, [`${defaultBranchRef}..HEAD`]);
      if (unmergedCommitCount > 0) {
        unmergedCommits = await readCommitPreviews(realWorktreePath, [`${defaultBranchRef}..HEAD`]);
      }
    }
  }

  const hasWarnings =
    dirtyStatus.dirtyCount > 0 ||
    unpushedCommitCount > 0 ||
    isMergedIntoDefaultBranch === false ||
    inProgressOperation !== null ||
    (branch === null && headSha !== null);

  const canMergeToDefault =
    dirtyStatus.dirtyCount === 0 &&
    inProgressOperation === null &&
    branch !== null &&
    defaultBranch !== null &&
    !isOnDefaultBranch &&
    isMergedIntoDefaultBranch === false;

  let mergeBlockedReason: string | null = null;
  if (!canMergeToDefault) {
    if (inProgressOperation !== null) {
      mergeBlockedReason = `当前存在未完成的 ${formatInProgressOperation(inProgressOperation)} 操作，请先处理后再合并。`;
    } else if (dirtyStatus.dirtyCount > 0) {
      mergeBlockedReason = `工作区有 ${String(dirtyStatus.dirtyCount)} 处未提交改动，请先提交后再合并。`;
    } else if (isMergedIntoDefaultBranch === true) {
      mergeBlockedReason = null;
    } else if (headSha === null) {
      mergeBlockedReason = "当前仓库尚无提交记录。";
    } else if (branch === null) {
      mergeBlockedReason = "当前处于游离 HEAD 状态，无法自动合并到默认分支。";
    } else if (defaultBranch === null) {
      mergeBlockedReason = "未识别到默认分支（main/master），无法自动合并。";
    } else if (isOnDefaultBranch) {
      mergeBlockedReason = `当前已在默认分支「${defaultBranch}」上，无需本地合并。`;
    } else {
      mergeBlockedReason = `无法确认与默认分支「${defaultBranch}」的合并状态。`;
    }
  }

  return {
    repositoryName: input.name,
    repositoryPath: input.repositoryPath,
    worktreePath: input.worktreePath,
    isProjectRoot: input.isProjectRoot === true,
    branch,
    headSha,
    inProgressOperation,
    dirtyCount: dirtyStatus.dirtyCount,
    dirtyFiles: dirtyStatus.dirtyFiles,
    remoteName,
    hasRemote,
    upstreamRef,
    noUpstreamBranch,
    unpushedCommitCount,
    unpushedCommits,
    defaultBranch,
    defaultBranchRef,
    isOnDefaultBranch,
    isMergedIntoDefaultBranch,
    unmergedCommitCount,
    unmergedCommits,
    fetchError,
    hasWarnings,
    canMergeToDefault,
    mergeBlockedReason,
  };
}
