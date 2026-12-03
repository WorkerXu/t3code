import fs from "node:fs";
import path from "node:path";

import { SidecarError } from "../errors.ts";
import { runCommand, type ExecCommandOutput } from "../repos/exec.ts";
import { isWithinPath, readTaskFolderAndThreadBranch, realLocation } from "./db.ts";
import { cleanGitEnv } from "./git.ts";
import type {
  TaskFolderRowRecord,
  WorktreeCleanupAddBranchInput,
  WorktreeCleanupAddBranchResult,
  WorktreeInspectAddBranchInput,
  WorktreeInspectAddBranchResult,
  WorktreePrepareAddBranchInput,
  WorktreePrepareAddBranchResult,
} from "./types.ts";

const GIT_TIMEOUT_MS = 30_000;
const GIT_FETCH_TIMEOUT_MS = 12_000;
const GIT_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const PREPARED_BRANCH_TTL_MS = 30 * 60 * 1000;
const PREPARED_BRANCH_MAX_ENTRIES = 200;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/u;
const COMMIT_SHA_RE = /^[0-9a-f]{40,64}$/iu;

export interface WorktreeAddBranchServiceOptions {
  readonly databasePath: string;
  readonly fetchTimeoutMs?: number;
  readonly preparedTtlMs?: number;
  readonly maxPreparedEntries?: number;
  readonly now?: () => number;
}

interface PreparedBranchRecord {
  readonly commitSha: string;
  readonly createdAt: number;
}

async function execGit(input: {
  readonly cwd: string;
  readonly args: readonly string[];
  readonly timeoutMs?: number;
}): Promise<ExecCommandOutput> {
  return runCommand({
    command: "git",
    args: input.args,
    cwd: input.cwd,
    env: cleanGitEnv(),
    timeoutMs: input.timeoutMs ?? GIT_TIMEOUT_MS,
    maxOutputBytes: GIT_MAX_OUTPUT_BYTES,
  });
}

function assertAbsoluteCleanPath(raw: string, fieldName: string): string {
  if (raw.length === 0 || CONTROL_CHAR_RE.test(raw) || !path.isAbsolute(raw)) {
    throw new SidecarError("invalid_request", `"${fieldName}" 必须是有效的绝对路径。`, 400);
  }
  return path.resolve(raw);
}

function validateBaseRefSyntax(baseRef: string): void {
  if (
    baseRef.length === 0 ||
    /\s/u.test(baseRef) ||
    CONTROL_CHAR_RE.test(baseRef) ||
    baseRef.startsWith("-") ||
    baseRef.includes("..") ||
    baseRef === "HEAD" ||
    baseRef.startsWith("/") ||
    baseRef.endsWith("/")
  ) {
    throw new SidecarError("invalid_base_branch", "基准分支名称格式无效。", 400);
  }
}

async function assertValidGitRepository(resolvedRepoPath: string): Promise<void> {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolvedRepoPath);
  } catch {
    throw new SidecarError("invalid_repository", "目标仓库目录不存在或不可访问。", 400);
  }
  if (!stat.isDirectory()) {
    throw new SidecarError("invalid_repository", "目标路径不是目录。", 400);
  }
  try {
    fs.statSync(path.join(resolvedRepoPath, ".git"));
  } catch {
    throw new SidecarError("invalid_repository", "目标路径不是有效的 Git 仓库。", 400);
  }
  const result = await execGit({
    cwd: resolvedRepoPath,
    args: ["rev-parse", "--git-dir"],
  });
  if (result.timedOut || result.exitCode !== 0) {
    throw new SidecarError("invalid_repository", "目标路径不是有效的 Git 仓库。", 400);
  }
}

async function localBranchExists(repoPath: string, branchName: string): Promise<boolean> {
  const result = await execGit({
    cwd: repoPath,
    args: ["show-ref", "--verify", "--quiet", `refs/heads/${branchName}`],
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
    args: ["symbolic-ref", "--short", "-q", "HEAD"],
  });
  if (result.timedOut || result.exitCode !== 0) return null;
  const trimmed = result.stdout.trim();
  return trimmed.length > 0 ? trimmed : null;
}

async function resolveDefaultBranch(repoPath: string): Promise<string | null> {
  const originHead = await execGit({
    cwd: repoPath,
    args: ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"],
  });
  if (!originHead.timedOut && originHead.exitCode === 0) {
    const raw = originHead.stdout.trim();
    const prefix = "refs/remotes/origin/";
    if (raw.startsWith(prefix) && raw.length > prefix.length) {
      return raw.slice(prefix.length);
    }
  }
  return resolveCurrentBranch(repoPath);
}

async function listRemotes(repoPath: string): Promise<readonly string[]> {
  const result = await execGit({
    cwd: repoPath,
    args: ["remote"],
  });
  if (result.timedOut || result.exitCode !== 0) return [];
  return result.stdout
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .sort((left, right) => right.length - left.length);
}

function splitRemoteRef(
  baseRef: string,
  remotes: readonly string[],
): { readonly remote: string; readonly branch: string } | null {
  for (const remote of remotes) {
    const prefix = `${remote}/`;
    if (baseRef.startsWith(prefix) && baseRef.length > prefix.length) {
      const branch = baseRef.slice(prefix.length);
      if (branch.length > 0 && !remote.startsWith("-") && !branch.startsWith("-")) {
        return { remote, branch };
      }
    }
  }
  const slashIndex = baseRef.indexOf("/");
  if (slashIndex <= 0 || slashIndex === baseRef.length - 1) return null;
  const remote = baseRef.slice(0, slashIndex);
  const branch = baseRef.slice(slashIndex + 1);
  if (remote.startsWith("-") || branch.startsWith("-")) return null;
  return { remote, branch };
}

async function resolveCommitSha(repoPath: string, fullRef: string): Promise<string | null> {
  const result = await execGit({
    cwd: repoPath,
    args: ["rev-parse", "--verify", "--quiet", `${fullRef}^{commit}`],
  });
  if (result.timedOut || result.exitCode !== 0) return null;
  const sha = result.stdout.trim();
  return COMMIT_SHA_RE.test(sha) ? sha : null;
}

async function isBranchCheckedOutInAnyWorktree(
  repoPath: string,
  threadBranch: string,
): Promise<boolean> {
  const result = await execGit({
    cwd: repoPath,
    args: ["worktree", "list", "--porcelain"],
  });
  if (result.timedOut || result.exitCode !== 0) {
    // Conservatively treat inability to inspect worktrees as checked out.
    return true;
  }
  const targetLine = `branch refs/heads/${threadBranch}`;
  for (const line of result.stdout.split(/\r?\n/u)) {
    if (line.trim() === targetLine) return true;
  }
  return false;
}

export class WorktreeAddBranchService {
  readonly #databasePath: string;
  readonly #fetchTimeoutMs: number;
  readonly #preparedTtlMs: number;
  readonly #maxPreparedEntries: number;
  readonly #now: () => number;
  readonly #preparedBranches = new Map<string, PreparedBranchRecord>();

  constructor(options: WorktreeAddBranchServiceOptions) {
    this.#databasePath = options.databasePath;
    this.#fetchTimeoutMs = options.fetchTimeoutMs ?? GIT_FETCH_TIMEOUT_MS;
    this.#preparedTtlMs = options.preparedTtlMs ?? PREPARED_BRANCH_TTL_MS;
    this.#maxPreparedEntries = options.maxPreparedEntries ?? PREPARED_BRANCH_MAX_ENTRIES;
    this.#now = options.now ?? (() => Date.now());
  }

  #preparedKey(resolvedRepoPath: string, threadBranch: string): string {
    return `${realLocation(resolvedRepoPath)}\0${threadBranch}`;
  }

  #prunePreparedBranches(): void {
    const cutoff = this.#now() - this.#preparedTtlMs;
    for (const [key, record] of this.#preparedBranches) {
      if (record.createdAt < cutoff) {
        this.#preparedBranches.delete(key);
      }
    }
    while (this.#preparedBranches.size > this.#maxPreparedEntries) {
      const oldestKey = this.#preparedBranches.keys().next().value;
      if (oldestKey === undefined) break;
      this.#preparedBranches.delete(oldestKey);
    }
  }

  async #resolveValidatedContext(input: {
    readonly threadId: string;
    readonly worktreePath: string;
    readonly repositoryPath: string;
  }): Promise<{
    readonly taskFolder: TaskFolderRowRecord;
    readonly resolvedRepoPath: string;
    readonly threadBranch: string;
  }> {
    const resolvedWorktreePath = assertAbsoluteCleanPath(input.worktreePath, "worktreePath");
    const resolvedRepoPath = assertAbsoluteCleanPath(input.repositoryPath, "repositoryPath");
    await assertValidGitRepository(resolvedRepoPath);

    const { taskFolder, threadBranchFromDb } = readTaskFolderAndThreadBranch({
      databasePath: this.#databasePath,
      threadId: input.threadId,
      worktreePath: resolvedWorktreePath,
    });
    if (taskFolder === null) {
      throw new SidecarError("task_folder_not_found", "未找到对应的工作树任务目录。", 404);
    }

    const realRepoPath = realLocation(resolvedRepoPath);
    const alreadyAdded = taskFolder.repositories.some((entry) => {
      const entryResolved = path.resolve(entry.repositoryPath);
      return entryResolved === resolvedRepoPath || realLocation(entryResolved) === realRepoPath;
    });
    if (alreadyAdded) {
      throw new SidecarError(
        "repository_already_in_task_folder",
        "该仓库已加入当前工作树会话。",
        409,
      );
    }

    const resolvedAnchor = path.resolve(taskFolder.anchor);
    if (!isWithinPath(resolvedRepoPath, resolvedAnchor)) {
      throw new SidecarError(
        "repository_outside_anchor",
        "该仓库超出当前工作树任务目录的锚点范围，无法加入。",
        400,
      );
    }

    // Mirrors TaskFolders.ts L1445-1453: prefer active checkout HEAD over projected thread.branch.
    const checkedOut = taskFolder.projectIsWorktree
      ? taskFolder.projectPath
      : taskFolder.repositories[0]?.worktreePath;
    const checkedOutBranch =
      checkedOut !== undefined ? await resolveCurrentBranch(checkedOut) : null;
    const threadBranch = checkedOutBranch ?? threadBranchFromDb;
    if (threadBranch === null || threadBranch.length === 0) {
      throw new SidecarError("thread_branch_missing", "无法解析当前工作树会话的分支名。", 409);
    }

    if (
      CONTROL_CHAR_RE.test(threadBranch) ||
      /\s/u.test(threadBranch) ||
      threadBranch.startsWith("-")
    ) {
      throw new SidecarError("invalid_thread_branch", "当前工作树会话分支名无效。", 400);
    }
    const formatCheck = await execGit({
      cwd: resolvedRepoPath,
      args: ["check-ref-format", `refs/heads/${threadBranch}`],
    });
    if (formatCheck.timedOut || formatCheck.exitCode !== 0) {
      throw new SidecarError("invalid_thread_branch", "当前工作树会话分支名不合法。", 400);
    }

    return { taskFolder, resolvedRepoPath, threadBranch };
  }

  async inspectAddBranch(
    input: WorktreeInspectAddBranchInput,
  ): Promise<WorktreeInspectAddBranchResult> {
    const { resolvedRepoPath, threadBranch } = await this.#resolveValidatedContext(input);
    const [threadBranchAlreadyExists, defaultBranch] = await Promise.all([
      localBranchExists(resolvedRepoPath, threadBranch),
      resolveDefaultBranch(resolvedRepoPath),
    ]);
    return {
      threadBranch,
      threadBranchAlreadyExists,
      defaultBranch,
    };
  }

  async prepareAddBranch(
    input: WorktreePrepareAddBranchInput,
  ): Promise<WorktreePrepareAddBranchResult> {
    const { resolvedRepoPath, threadBranch } = await this.#resolveValidatedContext(input);

    if (await localBranchExists(resolvedRepoPath, threadBranch)) {
      return {
        prepared: false,
        alreadyExists: true,
        threadBranch,
        baseRef: null,
        commitSha: null,
      };
    }

    validateBaseRefSyntax(input.baseRef);
    const isRemote = input.isRemote === true;
    const remotes = await listRemotes(resolvedRepoPath);

    let fullRef: string;
    let commitSha: string;
    let hostBranchName: string;

    if (isRemote) {
      const split = splitRemoteRef(input.baseRef, remotes);
      if (split === null) {
        throw new SidecarError(
          "invalid_base_branch",
          "远程基准分支格式必须为 <remote>/<branch>。",
          400,
        );
      }
      const refFormat = await execGit({
        cwd: resolvedRepoPath,
        args: ["check-ref-format", `refs/remotes/${input.baseRef}`],
      });
      if (refFormat.timedOut || refFormat.exitCode !== 0) {
        throw new SidecarError("invalid_base_branch", "基准分支名称格式无效。", 400);
      }

      // Best-effort short-timeout fetch; offline or unreachable remotes silently fall back to local refs.
      await execGit({
        cwd: resolvedRepoPath,
        args: ["fetch", "--no-tags", "--", split.remote, split.branch],
        timeoutMs: this.#fetchTimeoutMs,
      }).catch(() => undefined);

      fullRef = `refs/remotes/${input.baseRef}`;
      const sha = await resolveCommitSha(resolvedRepoPath, fullRef);
      if (sha === null) {
        throw new SidecarError(
          "invalid_base_branch",
          `未找到远程基准分支「${input.baseRef}」。`,
          400,
        );
      }
      commitSha = sha;
      hostBranchName = split.branch;
    } else {
      const refFormat = await execGit({
        cwd: resolvedRepoPath,
        args: ["check-ref-format", `refs/heads/${input.baseRef}`],
      });
      if (refFormat.timedOut || refFormat.exitCode !== 0) {
        throw new SidecarError("invalid_base_branch", "基准分支名称格式无效。", 400);
      }

      const localFullRef = `refs/heads/${input.baseRef}`;
      const localSha = await resolveCommitSha(resolvedRepoPath, localFullRef);
      if (localSha !== null) {
        fullRef = localFullRef;
        commitSha = localSha;
        hostBranchName = input.baseRef;
      } else {
        const remoteFullRef = `refs/remotes/${input.baseRef}`;
        const remoteSha = await resolveCommitSha(resolvedRepoPath, remoteFullRef);
        if (remoteSha === null) {
          throw new SidecarError(
            "invalid_base_branch",
            `未找到基准分支「${input.baseRef}」。`,
            400,
          );
        }
        fullRef = remoteFullRef;
        commitSha = remoteSha;
        hostBranchName = splitRemoteRef(input.baseRef, remotes)?.branch ?? input.baseRef;
      }
    }

    const createResult = await execGit({
      cwd: resolvedRepoPath,
      args: ["branch", "--no-track", "--", threadBranch, commitSha],
    });
    if (createResult.timedOut || createResult.exitCode !== 0) {
      if (await localBranchExists(resolvedRepoPath, threadBranch)) {
        return {
          prepared: false,
          alreadyExists: true,
          threadBranch,
          baseRef: null,
          commitSha: null,
        };
      }
      throw new SidecarError(
        "branch_create_failed",
        createResult.stderr.trim() || `无法创建本地分支「${threadBranch}」。`,
        409,
      );
    }

    // Mirrors GitVcsDriverCore.ts L7021-7035 merge-base config keys (best-effort, non-blocking).
    try {
      await execGit({
        cwd: resolvedRepoPath,
        args: ["config", "--", `branch.${threadBranch}.t3-merge-base`, hostBranchName],
      });
      if (fullRef.startsWith("refs/remotes/")) {
        await execGit({
          cwd: resolvedRepoPath,
          args: ["config", "--", `branch.${threadBranch}.t3-merge-base-ref`, fullRef],
        });
      }
    } catch {
      // Non-fatal: T3 falls back to default merge-base detection.
    }

    this.#prunePreparedBranches();
    const key = this.#preparedKey(resolvedRepoPath, threadBranch);
    this.#preparedBranches.delete(key);
    this.#preparedBranches.set(key, {
      commitSha,
      createdAt: this.#now(),
    });
    this.#prunePreparedBranches();

    return {
      prepared: true,
      alreadyExists: false,
      threadBranch,
      baseRef: input.baseRef,
      commitSha,
    };
  }

  async cleanupAddBranch(
    input: WorktreeCleanupAddBranchInput,
  ): Promise<WorktreeCleanupAddBranchResult> {
    const resolvedRepoPath = assertAbsoluteCleanPath(input.repositoryPath, "repositoryPath");
    if (
      input.threadBranch.length === 0 ||
      CONTROL_CHAR_RE.test(input.threadBranch) ||
      /\s/u.test(input.threadBranch) ||
      input.threadBranch.startsWith("-")
    ) {
      throw new SidecarError("invalid_request", '"threadBranch" 格式无效。', 400);
    }
    if (!COMMIT_SHA_RE.test(input.commitSha)) {
      throw new SidecarError("invalid_request", '"commitSha" 格式无效。', 400);
    }

    this.#prunePreparedBranches();
    const key = this.#preparedKey(resolvedRepoPath, input.threadBranch);
    const record = this.#preparedBranches.get(key);
    if (record === undefined || record.commitSha !== input.commitSha) {
      return { cleaned: false };
    }

    const currentSha = await resolveCommitSha(resolvedRepoPath, `refs/heads/${input.threadBranch}`);
    if (currentSha !== input.commitSha) {
      return { cleaned: false };
    }

    if (await isBranchCheckedOutInAnyWorktree(resolvedRepoPath, input.threadBranch)) {
      return { cleaned: false };
    }

    const deleteResult = await execGit({
      cwd: resolvedRepoPath,
      args: ["branch", "-D", "--", input.threadBranch],
    });
    if (deleteResult.timedOut || deleteResult.exitCode !== 0) {
      return { cleaned: false };
    }

    this.#preparedBranches.delete(key);
    return { cleaned: true };
  }
}
