import fs from "node:fs";
import path from "node:path";

import { SidecarError } from "../errors.ts";
import { readThreadWorktreeOwnership, realLocation } from "./db.ts";
import { execGit } from "./git.ts";
import {
  detectInProgressOperation,
  formatInProgressOperation,
  gitRefExists,
  inspectDirtyFiles,
  inspectRepoGitSafety,
  resolveDefaultBranch,
  resolveLinkedWorktreeRegistration,
  resolvePrimaryRemote,
} from "./gitSafety.ts";
import type {
  TaskFolderRowRecord,
  WorktreeInspectThreadInput,
  WorktreeInspectThreadResult,
  WorktreeMergeToDefaultInput,
  WorktreeMergeToDefaultResult,
  WorktreeRepoGitSafetyReport,
} from "./types.ts";

const INSPECT_CONCURRENCY = 4;
const GIT_FETCH_TIMEOUT_MS = 20_000;
const GIT_PUSH_TIMEOUT_MS = 30_000;

export interface WorktreeSafetyServiceOptions {
  readonly databasePath: string;
}

interface RepoInspectTarget {
  readonly repositoryPath: string;
  readonly worktreePath: string;
  readonly name: string;
  readonly isProjectRoot: boolean;
}

function validateNonEmptyString(value: string, fieldName: string): void {
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value.length > 4096 ||
    /[\u0000-\u001f\u007f]/u.test(value)
  ) {
    throw new SidecarError("invalid_request", `"${fieldName}" 参数无效。`, 400);
  }
}

function validateAbsolutePath(value: string, fieldName: string): void {
  validateNonEmptyString(value, fieldName);
  if (!path.isAbsolute(value)) {
    throw new SidecarError("invalid_request", `"${fieldName}" 必须是绝对路径。`, 400);
  }
}

function sameResolvedOrRealPath(left: string, right: string): boolean {
  const leftResolved = path.resolve(left);
  const rightResolved = path.resolve(right);
  if (leftResolved === rightResolved) return true;
  return realLocation(leftResolved) === realLocation(rightResolved);
}

function directoryHasGitMetadata(dirPath: string): boolean {
  try {
    const stat = fs.statSync(dirPath);
    if (!stat.isDirectory()) return false;
    fs.lstatSync(path.join(dirPath, ".git"));
    return true;
  } catch {
    return false;
  }
}

function collectTaskFolderTargets(
  taskFolder: TaskFolderRowRecord,
): ReadonlyArray<RepoInspectTarget> {
  const seenWorktreePaths = new Set<string>();
  const targets: RepoInspectTarget[] = [];

  if (taskFolder.projectIsWorktree) {
    const projectRealWt = realLocation(path.resolve(taskFolder.projectPath));
    const matchingEntry = taskFolder.repositories.find((entry) =>
      sameResolvedOrRealPath(entry.worktreePath, taskFolder.projectPath),
    );
    seenWorktreePaths.add(projectRealWt);
    targets.push({
      repositoryPath: matchingEntry?.repositoryPath ?? taskFolder.projectRoot,
      worktreePath: taskFolder.projectPath,
      name:
        matchingEntry?.name ??
        (path.basename(taskFolder.projectRoot) || path.basename(taskFolder.projectPath)),
      isProjectRoot: true,
    });
  }

  for (const repo of taskFolder.repositories) {
    const realWt = realLocation(path.resolve(repo.worktreePath));
    if (seenWorktreePaths.has(realWt)) continue;
    seenWorktreePaths.add(realWt);
    targets.push({
      repositoryPath: repo.repositoryPath,
      worktreePath: repo.worktreePath,
      name: repo.name,
      isProjectRoot: false,
    });
  }

  return targets;
}

async function mapWithConcurrency<T, R>(
  items: ReadonlyArray<T>,
  limit: number,
  mapper: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  const worker = async (): Promise<void> => {
    while (true) {
      const currentIndex = nextIndex;
      if (currentIndex >= items.length) return;
      nextIndex += 1;
      results[currentIndex] = await mapper(items[currentIndex]!);
    }
  };

  const workerCount = Math.min(Math.max(1, limit), items.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}

export class WorktreeSafetyService {
  readonly #databasePath: string;
  readonly #repoLocks = new Map<string, Promise<unknown>>();

  constructor(options: WorktreeSafetyServiceOptions) {
    this.#databasePath = options.databasePath;
  }

  async inspectThread(input: WorktreeInspectThreadInput): Promise<WorktreeInspectThreadResult> {
    validateNonEmptyString(input.threadId, "threadId");
    validateAbsolutePath(input.worktreePath, "worktreePath");
    const fetchRemote = input.fetchRemote === true;

    const ownership = readThreadWorktreeOwnership({
      databasePath: this.#databasePath,
      threadId: input.threadId,
      worktreePath: input.worktreePath,
    });
    if (ownership.threadMissing) {
      throw new SidecarError("thread_not_found", "未找到对应的会话记录。", 404);
    }
    if (ownership.threadDeleted) {
      throw new SidecarError("thread_deleted", "当前会话已删除。", 409);
    }

    let targets: ReadonlyArray<RepoInspectTarget> = [];

    if (ownership.taskFolder !== null) {
      if (!ownership.taskFolderMatchesThread) {
        throw new SidecarError("thread_worktree_mismatch", "目标工作树不属于当前会话。", 403);
      }
      targets = collectTaskFolderTargets(ownership.taskFolder).filter((target) =>
        directoryHasGitMetadata(target.worktreePath),
      );
    } else {
      if (
        ownership.threadWorktreePath === null ||
        !sameResolvedOrRealPath(ownership.threadWorktreePath, input.worktreePath)
      ) {
        throw new SidecarError("thread_worktree_mismatch", "目标工作树不属于当前会话。", 403);
      }
      const registration = await resolveLinkedWorktreeRegistration(input.worktreePath);
      if (registration !== null) {
        targets = [
          {
            repositoryPath: registration.repositoryPath,
            worktreePath: registration.realWorktreePath,
            name:
              path.basename(registration.repositoryPath) ||
              path.basename(registration.realWorktreePath),
            isProjectRoot: true,
          },
        ];
      }
    }

    if (targets.length === 0) {
      return {
        threadId: input.threadId,
        worktreePath: input.worktreePath,
        fetchedRemote: fetchRemote,
        hasWarnings: false,
        repositories: [],
      };
    }

    const reports = await mapWithConcurrency(
      targets,
      INSPECT_CONCURRENCY,
      async (target): Promise<WorktreeRepoGitSafetyReport | null> => {
        try {
          return await inspectRepoGitSafety({
            repositoryPath: target.repositoryPath,
            worktreePath: target.worktreePath,
            name: target.name,
            isProjectRoot: target.isProjectRoot,
            fetchRemote,
          });
        } catch {
          return null;
        }
      },
    );

    const repositories = reports.filter(
      (report): report is WorktreeRepoGitSafetyReport => report !== null,
    );

    return {
      threadId: input.threadId,
      worktreePath: input.worktreePath,
      fetchedRemote: fetchRemote,
      hasWarnings: repositories.some((repo) => repo.hasWarnings),
      repositories,
    };
  }

  async mergeToDefault(input: WorktreeMergeToDefaultInput): Promise<WorktreeMergeToDefaultResult> {
    validateNonEmptyString(input.threadId, "threadId");
    validateAbsolutePath(input.worktreePath, "worktreePath");
    validateAbsolutePath(input.repositoryPath, "repositoryPath");

    const ownership = readThreadWorktreeOwnership({
      databasePath: this.#databasePath,
      threadId: input.threadId,
      worktreePath: input.worktreePath,
    });
    if (ownership.threadMissing) {
      throw new SidecarError("thread_not_found", "未找到对应的会话记录。", 404);
    }
    if (ownership.threadDeleted) {
      throw new SidecarError("thread_deleted", "当前会话已删除，无法执行合并。", 409);
    }

    let target: RepoInspectTarget;

    if (ownership.taskFolder !== null) {
      if (!ownership.taskFolderMatchesThread) {
        throw new SidecarError(
          "thread_worktree_mismatch",
          "目标工作树不属于当前会话，已拒绝执行合并。",
          403,
        );
      }
      const candidates = collectTaskFolderTargets(ownership.taskFolder);
      const matched = candidates.find((entry) =>
        sameResolvedOrRealPath(entry.repositoryPath, input.repositoryPath),
      );
      if (matched === undefined) {
        throw new SidecarError(
          "repository_not_in_task_folder",
          "目标仓库不在当前会话的 TaskFolder 记录中，已拒绝执行合并。",
          404,
        );
      }
      const allowedWorktreeInput =
        sameResolvedOrRealPath(input.worktreePath, matched.worktreePath) ||
        sameResolvedOrRealPath(input.worktreePath, ownership.taskFolder.projectPath) ||
        sameResolvedOrRealPath(input.worktreePath, ownership.taskFolder.root) ||
        (ownership.threadWorktreePath !== null &&
          sameResolvedOrRealPath(input.worktreePath, ownership.threadWorktreePath));
      if (!allowedWorktreeInput) {
        throw new SidecarError(
          "thread_worktree_mismatch",
          "工作树路径与目标仓库不匹配，已拒绝执行合并。",
          403,
        );
      }
      target = matched;
    } else {
      if (
        ownership.threadWorktreePath === null ||
        !sameResolvedOrRealPath(ownership.threadWorktreePath, input.worktreePath)
      ) {
        throw new SidecarError(
          "thread_worktree_mismatch",
          "目标工作树不属于当前会话，已拒绝执行合并。",
          403,
        );
      }
      const registration = await resolveLinkedWorktreeRegistration(input.worktreePath);
      if (registration === null) {
        throw new SidecarError("invalid_worktree", "目标目录不是合法的 Git 工作树。", 409);
      }
      if (!sameResolvedOrRealPath(registration.repositoryPath, input.repositoryPath)) {
        throw new SidecarError(
          "repository_mismatch",
          "源仓库路径与当前工作树不匹配，已拒绝执行合并。",
          403,
        );
      }
      target = {
        repositoryPath: registration.repositoryPath,
        worktreePath: registration.realWorktreePath,
        name:
          path.basename(registration.repositoryPath) ||
          path.basename(registration.realWorktreePath),
        isProjectRoot: true,
      };
    }

    const repoLockKey = realLocation(path.resolve(target.repositoryPath));
    return this.#withRepoLock(repoLockKey, () =>
      this.#executeMergeToDefault({
        target,
        push: input.push !== false,
      }),
    );
  }

  async #executeMergeToDefault(input: {
    readonly target: RepoInspectTarget;
    readonly push: boolean;
  }): Promise<WorktreeMergeToDefaultResult> {
    const { target, push } = input;

    // 1. Validate linked worktree & clean worktree state.
    const registration = await resolveLinkedWorktreeRegistration(target.worktreePath);
    if (
      registration === null ||
      !sameResolvedOrRealPath(registration.repositoryPath, target.repositoryPath)
    ) {
      throw new SidecarError(
        "invalid_worktree",
        `工作树「${target.name}」无效或未正确关联源仓库，无法合并。`,
        409,
      );
    }

    const worktreeDirty = await inspectDirtyFiles(registration.realWorktreePath);
    if (worktreeDirty.dirtyCount > 0) {
      throw new SidecarError(
        "dirty_worktree",
        `工作树「${target.name}」存在 ${String(worktreeDirty.dirtyCount)} 处未提交或未跟踪改动，请先提交后再合并。`,
        409,
        {
          dirtyCount: worktreeDirty.dirtyCount,
          dirtyFiles: worktreeDirty.dirtyFiles.map((file) => `${file.status} ${file.path}`),
        },
      );
    }

    const worktreeOp = detectInProgressOperation(registration.gitDir);
    if (worktreeOp !== null) {
      throw new SidecarError(
        "worktree_operation_in_progress",
        `工作树「${target.name}」存在未完成的 ${formatInProgressOperation(worktreeOp)} 操作，请先处理后再合并。`,
        409,
      );
    }

    const [branchResult, branchHeadResult] = await Promise.all([
      execGit({
        cwd: registration.realWorktreePath,
        args: ["symbolic-ref", "--quiet", "--short", "HEAD"],
      }),
      execGit({
        cwd: registration.realWorktreePath,
        args: ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"],
      }),
    ]);

    const branch =
      !branchResult.timedOut && branchResult.exitCode === 0
        ? branchResult.stdout.trim() || null
        : null;
    if (branch === null) {
      throw new SidecarError(
        "detached_head",
        `工作树「${target.name}」当前处于游离 HEAD 状态，无法自动合并到默认分支。`,
        409,
      );
    }

    const branchHeadSha =
      !branchHeadResult.timedOut && branchHeadResult.exitCode === 0
        ? branchHeadResult.stdout.trim() || null
        : null;
    if (branchHeadSha === null) {
      throw new SidecarError(
        "empty_repository",
        `工作树「${target.name}」尚无提交记录，无法合并。`,
        409,
      );
    }

    // 2. Validate source repository state (must be valid non-bare repo, clean, no in-progress op).
    let realRepoPath: string;
    try {
      const repoStat = fs.statSync(target.repositoryPath);
      if (!repoStat.isDirectory()) {
        throw new SidecarError(
          "invalid_source_repository",
          `源仓库路径不是目录：${target.repositoryPath}`,
          409,
        );
      }
      realRepoPath = fs.realpathSync(target.repositoryPath);
    } catch (error) {
      if (error instanceof SidecarError) throw error;
      throw new SidecarError(
        "invalid_source_repository",
        `源仓库目录不存在或不可访问：${target.repositoryPath}`,
        409,
      );
    }

    const [insideWorkTreeResult, repoGitDirResult] = await Promise.all([
      execGit({
        cwd: realRepoPath,
        args: ["rev-parse", "--is-inside-work-tree"],
      }),
      execGit({
        cwd: realRepoPath,
        args: ["rev-parse", "--absolute-git-dir"],
      }),
    ]);
    if (
      insideWorkTreeResult.timedOut ||
      insideWorkTreeResult.exitCode !== 0 ||
      insideWorkTreeResult.stdout.trim() !== "true" ||
      repoGitDirResult.timedOut ||
      repoGitDirResult.exitCode !== 0
    ) {
      throw new SidecarError(
        "invalid_source_repository",
        `源仓库「${target.name}」不是有效的 Git 工作区仓库，无法执行本地合并。`,
        409,
      );
    }

    const repoGitDir = path.resolve(realRepoPath, repoGitDirResult.stdout.replace(/[\r\n]+$/u, ""));
    const repoOp = detectInProgressOperation(repoGitDir);
    if (repoOp !== null) {
      throw new SidecarError(
        "source_repo_operation_in_progress",
        `源仓库「${target.name}」存在未完成的 ${formatInProgressOperation(repoOp)} 操作，已安全中止合并。`,
        409,
      );
    }

    const repoDirty = await inspectDirtyFiles(realRepoPath);
    if (repoDirty.dirtyCount > 0) {
      throw new SidecarError(
        "source_repo_dirty",
        `源仓库「${target.name}」存在 ${String(repoDirty.dirtyCount)} 处未提交或未跟踪改动，已安全中止合并（不会自动暂存），请先清理源仓库工作区。`,
        409,
        {
          dirtyCount: repoDirty.dirtyCount,
          dirtyFiles: repoDirty.dirtyFiles.map((file) => `${file.status} ${file.path}`),
        },
      );
    }

    // 3. Resolve remote & default branch, and enforce source repo is already checked out on defaultBranch.
    const remoteName = await resolvePrimaryRemote(realRepoPath);
    const defaultBranch = await resolveDefaultBranch({
      worktreePath: registration.realWorktreePath,
      repositoryPath: realRepoPath,
      remoteName,
    });
    if (defaultBranch === null) {
      throw new SidecarError(
        "default_branch_not_found",
        `未识别到源仓库「${target.name}」的默认分支（main/master），无法自动合并。`,
        409,
      );
    }
    if (branch === defaultBranch) {
      throw new SidecarError(
        "already_on_default_branch",
        `工作树当前已在默认分支「${defaultBranch}」上，无需本地合并。`,
        409,
      );
    }

    const sourceBranchResult = await execGit({
      cwd: realRepoPath,
      args: ["symbolic-ref", "--quiet", "--short", "HEAD"],
    });
    const sourceBranch =
      !sourceBranchResult.timedOut && sourceBranchResult.exitCode === 0
        ? sourceBranchResult.stdout.trim() || null
        : null;
    if (sourceBranch !== defaultBranch) {
      const currentDesc = sourceBranch !== null ? `分支「${sourceBranch}」` : "游离 HEAD 状态";
      throw new SidecarError(
        "source_repo_wrong_branch",
        `源仓库「${target.name}」当前检出在${currentDesc}，而非默认分支「${defaultBranch}」，已安全中止合并（不会静默切换分支）。`,
        409,
        {
          ...(sourceBranch !== null ? { currentBranch: sourceBranch } : {}),
          defaultBranch,
        },
      );
    }

    // 4. If remote exists, fetch default branch and ff-only sync local defaultBranch.
    if (remoteName !== null) {
      const fetchResult = await execGit({
        cwd: realRepoPath,
        args: ["fetch", "--prune", "--", remoteName, defaultBranch],
        timeoutMs: GIT_FETCH_TIMEOUT_MS,
      });
      const remoteDefaultRef = `refs/remotes/${remoteName}/${defaultBranch}`;
      const hasRemoteDefaultRef = await gitRefExists(realRepoPath, remoteDefaultRef);
      if (fetchResult.timedOut) {
        throw new SidecarError(
          "fetch_failed",
          `拉取远端「${remoteName}/${defaultBranch}」超时，已中止合并以避免基于过期分支提交。`,
          409,
        );
      }
      if (fetchResult.exitCode !== 0 && !/couldn't find remote ref/iu.test(fetchResult.stderr)) {
        throw new SidecarError(
          "fetch_failed",
          `拉取远端「${remoteName}/${defaultBranch}」失败：${fetchResult.stderr.trim() || "请检查网络或认证配置。"}`,
          409,
        );
      }
      if (hasRemoteDefaultRef) {
        const ffSyncResult = await execGit({
          cwd: realRepoPath,
          args: ["merge", "--ff-only", "--", remoteDefaultRef],
        });
        if (ffSyncResult.timedOut || ffSyncResult.exitCode !== 0) {
          throw new SidecarError(
            "default_branch_diverged",
            `源仓库本地默认分支「${defaultBranch}」与远端「${remoteName}/${defaultBranch}」已分叉，无法快进同步，请先手动同步源仓库默认分支。`,
            409,
          );
        }
      }
    }

    // 5. Check whether branch is already merged into source repo HEAD.
    const alreadyMergedResult = await execGit({
      cwd: realRepoPath,
      args: ["merge-base", "--is-ancestor", branchHeadSha, "HEAD"],
    });
    let alreadyMerged = false;
    let merged = false;
    let fastForward = false;

    if (!alreadyMergedResult.timedOut && alreadyMergedResult.exitCode === 0) {
      alreadyMerged = true;
    } else {
      // 6. Attempt ff-only merge first, then standard --no-edit merge; abort cleanly on conflict.
      const ffMergeResult = await execGit({
        cwd: realRepoPath,
        args: ["merge", "--ff-only", "--", branch],
      });
      if (!ffMergeResult.timedOut && ffMergeResult.exitCode === 0) {
        merged = true;
        fastForward = true;
      } else {
        const normalMergeResult = await execGit({
          cwd: realRepoPath,
          args: ["merge", "--no-edit", "--", branch],
        });
        if (!normalMergeResult.timedOut && normalMergeResult.exitCode === 0) {
          merged = true;
          fastForward = false;
        } else {
          const conflictFilesResult = await execGit({
            cwd: realRepoPath,
            args: ["diff", "--name-only", "--diff-filter=U"],
          });
          const conflictFiles =
            !conflictFilesResult.timedOut && conflictFilesResult.exitCode === 0
              ? conflictFilesResult.stdout
                  .split(/\r?\n/u)
                  .map((line) => line.trim())
                  .filter((line) => line.length > 0)
              : [];
          if (fs.existsSync(path.join(repoGitDir, "MERGE_HEAD"))) {
            await execGit({
              cwd: realRepoPath,
              args: ["merge", "--abort"],
            });
          }
          if (conflictFiles.length > 0) {
            throw new SidecarError(
              "merge_conflict",
              `合并分支「${branch}」到「${defaultBranch}」发生冲突（${String(conflictFiles.length)} 个文件），已自动中止合并并保持原状，请先在工作树 rebase 主分支解决冲突。`,
              409,
              { conflictFiles },
            );
          }
          const rawReason =
            normalMergeResult.stderr.trim() ||
            normalMergeResult.stdout.trim() ||
            "请检查源仓库状态。";
          throw new SidecarError(
            "merge_conflict",
            `合并分支「${branch}」到「${defaultBranch}」失败，已自动中止合并并保持原状：${rawReason}`,
            409,
          );
        }
      }
    }

    const headShaResult = await execGit({
      cwd: realRepoPath,
      args: ["rev-parse", "HEAD"],
    });
    const commitSha =
      !headShaResult.timedOut && headShaResult.exitCode === 0 ? headShaResult.stdout.trim() : "";

    // 7. Optional push to remote. On failure return 200 with pushed: false & pushError.
    let pushed = false;
    let pushError: string | null = null;
    if (push && remoteName !== null) {
      const pushResult = await execGit({
        cwd: realRepoPath,
        args: ["push", "--", remoteName, defaultBranch],
        timeoutMs: GIT_PUSH_TIMEOUT_MS,
      });
      if (!pushResult.timedOut && pushResult.exitCode === 0) {
        pushed = true;
      } else {
        pushError = pushResult.timedOut
          ? "推送到远端超时（30 秒）。"
          : pushResult.stderr.trim() || pushResult.stdout.trim() || "推送到远端失败。";
      }
    }

    return {
      repositoryName: target.name,
      branch,
      defaultBranch,
      remoteName,
      merged,
      alreadyMerged,
      fastForward,
      pushed,
      pushError,
      commitSha,
    };
  }

  async #withRepoLock<T>(repoKey: string, task: () => Promise<T>): Promise<T> {
    const previous = this.#repoLocks.get(repoKey) ?? Promise.resolve();
    const next = previous.then(task, task);
    const marker = next.then(
      () => undefined,
      () => undefined,
    );
    this.#repoLocks.set(repoKey, marker);
    try {
      return await next;
    } finally {
      if (this.#repoLocks.get(repoKey) === marker) {
        this.#repoLocks.delete(repoKey);
      }
    }
  }
}
