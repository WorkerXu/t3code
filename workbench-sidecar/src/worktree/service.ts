import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

import { SidecarError } from "../errors.ts";
import { isRecord } from "../util.ts";
import {
  casRemoveRepositoryFromTaskFolder,
  casRollbackTaskFolderRepositories,
  isWithinPath,
  readCurrentTaskFolderRepositories,
  readTaskFolderAndThreads,
  realLocation,
  recheckThreadsIdle,
} from "./db.ts";
import { inspectWorktreeStatus, runGitWorktreeRemove, verifyLinkedWorktree } from "./git.ts";
import { inspectRepoGitSafety } from "./gitSafety.ts";
import type {
  TaskFolderRepositoryRecord,
  TaskFolderRowRecord,
  WorktreeProcessOccupant,
  WorktreeRemovalBlocker,
  WorktreeRemoveRepositoryExecuteInput,
  WorktreeRemoveRepositoryExecuteResult,
  WorktreeRemoveRepositoryPreflightInput,
  WorktreeRemoveRepositoryPreflightResult,
  WorktreeRepoGitSafetyReport,
} from "./types.ts";

export interface WorktreeRemovalServiceOptions {
  readonly databasePath: string;
  readonly workbenchDataDir: string;
  /** Override `/proc` root in tests. */
  readonly procRoot?: string;
  /** Optional test seams to deterministically simulate concurrent races. */
  readonly onBeforeDbWrite?: () => Promise<void> | void;
  readonly onAfterDbWrite?: () => Promise<void> | void;
  readonly onBeforeGitRemove?: () => Promise<void> | void;
  readonly onAfterGitRemove?: () => Promise<void> | void;
}

interface RemovalOperationLog {
  readonly opId: string;
  readonly startedAt: string;
  readonly threadId: string;
  readonly taskFolderRoot: string;
  readonly repositoryPath: string;
  readonly worktreePath: string;
  readonly repositoryName: string;
  readonly force: boolean;
  readonly status: "db_updated" | "rollback_failed" | "git_remove_failed";
  readonly detail?: string;
}

function parseLenientJson(raw: string): unknown {
  let stripped = raw.replace(
    /("(?:[^"\\]|\\.)*")|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g,
    (match, stringLiteral: string | undefined) => (stringLiteral ? match : " "),
  );
  stripped = stripped.replace(
    /("(?:[^"\\]|\\.)*")|,(\s*[}\]])/g,
    (match, stringLiteral: string | undefined, bracket: string | undefined) =>
      stringLiteral ? match : (bracket ?? ""),
  );
  return JSON.parse(stripped);
}

function checkCustomWorktreeLayout(projectRoot: string): WorktreeRemovalBlocker | null {
  const projectFile = path.join(projectRoot, "t3.json");
  let raw: string;
  try {
    raw = fs.readFileSync(projectFile, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    return {
      code: "project_file_unreadable",
      message: `无法读取项目配置文件 ${projectFile}，已安全拒绝移除。`,
    };
  }

  let parsed: unknown;
  try {
    parsed = parseLenientJson(raw);
  } catch {
    return null;
  }

  if (isRecord(parsed) && parsed.worktreeLayout !== undefined && parsed.worktreeLayout !== null) {
    return {
      code: "custom_worktree_layout",
      message: "该项目在 t3.json 中声明了自定义 worktreeLayout，不支持原地移除单个子仓库。",
    };
  }
  return null;
}

function findMatchingRepository(
  taskFolder: TaskFolderRowRecord,
  requestedRepositoryPath: string,
): TaskFolderRepositoryRecord | null {
  const exact = taskFolder.repositories.find(
    (entry) => entry.repositoryPath === requestedRepositoryPath,
  );
  if (exact !== undefined) return exact;
  const resolvedRequested = path.resolve(requestedRepositoryPath);
  const byResolved = taskFolder.repositories.find(
    (entry) => path.resolve(entry.repositoryPath) === resolvedRequested,
  );
  if (byResolved !== undefined) return byResolved;
  const realRequested = realLocation(resolvedRequested);
  return (
    taskFolder.repositories.find(
      (entry) => realLocation(path.resolve(entry.repositoryPath)) === realRequested,
    ) ?? null
  );
}

function validateTargetPathInvariants(
  taskFolder: TaskFolderRowRecord,
  target: TaskFolderRepositoryRecord,
): WorktreeRemovalBlocker | null {
  const resolvedRoot = path.resolve(taskFolder.root);
  const realRoot = realLocation(resolvedRoot);
  const resolvedProjectPath = path.resolve(taskFolder.projectPath);
  const realProjectPath = realLocation(resolvedProjectPath);
  const resolvedTarget = path.resolve(target.worktreePath);
  const realTarget = realLocation(resolvedTarget);

  if (
    resolvedTarget === resolvedRoot ||
    realTarget === realRoot ||
    !isWithinPath(resolvedTarget, resolvedRoot) ||
    !isWithinPath(realTarget, realRoot)
  ) {
    return {
      code: "unsafe_worktree_path",
      message: "目标子仓库路径未严格落在当前 TaskFolder 目录范围内，已拒绝移除。",
    };
  }

  if (resolvedTarget === resolvedProjectPath || realTarget === realProjectPath) {
    return {
      code: "cannot_remove_project_root",
      message: "不能移除当前对话的主项目工作树目录。",
    };
  }

  if (
    isWithinPath(resolvedProjectPath, resolvedTarget) ||
    isWithinPath(realProjectPath, realTarget)
  ) {
    return {
      code: "unsafe_worktree_path",
      message: "目标子仓库目录是主项目目录的父目录，已拒绝移除。",
    };
  }

  for (const other of taskFolder.repositories) {
    if (
      other.repositoryPath === target.repositoryPath &&
      other.worktreePath === target.worktreePath
    ) {
      continue;
    }
    const resolvedOther = path.resolve(other.worktreePath);
    const realOther = realLocation(resolvedOther);
    if (isWithinPath(resolvedOther, resolvedTarget) || isWithinPath(realOther, realTarget)) {
      return {
        code: "unsafe_worktree_path",
        message: `目标子仓库目录包含其他已挂载子仓库（${other.name}），请先移除嵌套子仓库。`,
      };
    }
  }

  return null;
}

export function findProcessesUsingDirectory(
  targetWorktreePath: string,
  procRoot = "/proc",
): ReadonlyArray<WorktreeProcessOccupant> {
  const resolvedTarget = path.resolve(targetWorktreePath);
  const realTarget = realLocation(resolvedTarget);
  let entries: string[];
  try {
    entries = fs.readdirSync(procRoot);
  } catch {
    return [];
  }

  const occupants: WorktreeProcessOccupant[] = [];
  for (const entry of entries) {
    if (!/^\d+$/u.test(entry)) continue;
    const pid = Number(entry);
    if (!Number.isSafeInteger(pid) || pid <= 0) continue;

    let rawCwd: string;
    try {
      rawCwd = fs.readlinkSync(path.join(procRoot, entry, "cwd"));
    } catch {
      // Gracefully ignore EACCES / ENOENT / ESRCH.
      continue;
    }

    const normalizedCwd = rawCwd.endsWith(" (deleted)")
      ? rawCwd.slice(0, -" (deleted)".length)
      : rawCwd;
    if (!path.isAbsolute(normalizedCwd)) continue;

    const resolvedCwd = path.resolve(normalizedCwd);
    const realCwd = realLocation(resolvedCwd);
    if (!isWithinPath(resolvedCwd, resolvedTarget) && !isWithinPath(realCwd, realTarget)) {
      continue;
    }

    let command = "unknown";
    try {
      const comm = fs.readFileSync(path.join(procRoot, entry, "comm"), "utf8").trim();
      if (comm.length > 0) command = comm.slice(0, 64);
    } catch {
      try {
        const cmdline = fs
          .readFileSync(path.join(procRoot, entry, "cmdline"), "utf8")
          .replace(/\0+/gu, " ")
          .trim();
        if (cmdline.length > 0) command = cmdline.slice(0, 80);
      } catch {
        command = "unknown";
      }
    }

    occupants.push({ pid, command, cwd: normalizedCwd });
  }
  occupants.sort((left, right) => left.pid - right.pid);
  return occupants;
}

function formatOccupantBlocker(
  occupants: ReadonlyArray<WorktreeProcessOccupant>,
): WorktreeRemovalBlocker {
  const preview = occupants
    .slice(0, 4)
    .map((proc) => `PID ${String(proc.pid)} (${proc.command})`)
    .join("、");
  const suffix = occupants.length > 4 ? ` 等 ${String(occupants.length)} 个进程` : "";
  return {
    code: "worktree_in_use",
    message: `检测到有进程当前工作目录位于该子仓库内：${preview}${suffix}，请先关闭相关终端或进程后再试。`,
  };
}

/**
 * Step 6: Walks bottom-up removing ONLY empty intermediate directories via non-recursive
 * `rmdir`, stopping strictly before `taskFolder.projectPath` and `taskFolder.root`.
 * Never runs recursive deletion and never creates symlinks back to the original repository.
 */
async function cleanupEmptyIntermediateParents(input: {
  readonly worktreePath: string;
  readonly taskFolder: TaskFolderRowRecord;
}): Promise<void> {
  const resolvedRoot = path.resolve(input.taskFolder.root);
  const realRoot = realLocation(resolvedRoot);
  const resolvedProjectPath = path.resolve(input.taskFolder.projectPath);
  const realProjectPath = realLocation(resolvedProjectPath);

  const shouldStopAt = (dir: string): boolean => {
    const resolved = path.resolve(dir);
    const real = realLocation(resolved);
    if (
      resolved === resolvedRoot ||
      real === realRoot ||
      resolved === resolvedProjectPath ||
      real === realProjectPath
    ) {
      return true;
    }
    if (!isWithinPath(resolved, resolvedRoot) || !isWithinPath(real, realRoot)) {
      return true;
    }
    return false;
  };

  let current = path.dirname(path.resolve(input.worktreePath));
  while (!shouldStopAt(current)) {
    try {
      await fsp.rmdir(current);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT") {
        const next = path.dirname(current);
        if (next === current) break;
        current = next;
        continue;
      }
      // ENOTEMPTY / EEXIST / EBUSY / EACCES: leave non-empty or protected directory intact.
      break;
    }
    const next = path.dirname(current);
    if (next === current) break;
    current = next;
  }
}

interface InternalPreflightEvaluation {
  readonly result: WorktreeRemoveRepositoryPreflightResult;
  readonly taskFolder: TaskFolderRowRecord;
  readonly target: TaskFolderRepositoryRecord;
  readonly realWorktreePath: string | null;
}

export class WorktreeRemovalService {
  readonly #databasePath: string;
  readonly #opsDir: string;
  readonly #procRoot: string;
  readonly #onBeforeDbWrite: (() => Promise<void> | void) | undefined;
  readonly #onAfterDbWrite: (() => Promise<void> | void) | undefined;
  readonly #onBeforeGitRemove: (() => Promise<void> | void) | undefined;
  readonly #onAfterGitRemove: (() => Promise<void> | void) | undefined;
  readonly #rootLocks = new Map<string, Promise<unknown>>();

  constructor(options: WorktreeRemovalServiceOptions) {
    this.#databasePath = options.databasePath;
    this.#opsDir = path.join(options.workbenchDataDir, "worktree-removal-ops");
    this.#procRoot = options.procRoot ?? "/proc";
    this.#onBeforeDbWrite = options.onBeforeDbWrite;
    this.#onAfterDbWrite = options.onAfterDbWrite;
    this.#onBeforeGitRemove = options.onBeforeGitRemove;
    this.#onAfterGitRemove = options.onAfterGitRemove;
  }

  async preflight(
    input: WorktreeRemoveRepositoryPreflightInput,
  ): Promise<WorktreeRemoveRepositoryPreflightResult> {
    const evaluated = await this.#evaluate(input, { includeGitSafety: true });
    return evaluated.result;
  }

  async removeRepository(
    input: WorktreeRemoveRepositoryExecuteInput,
  ): Promise<WorktreeRemoveRepositoryExecuteResult> {
    this.#validateInput(input);
    const initialLookup = readTaskFolderAndThreads({
      databasePath: this.#databasePath,
      threadId: input.threadId,
      worktreePath: input.worktreePath,
    });
    if (initialLookup.taskFolder === null) {
      throw new SidecarError(
        "task_folder_not_found",
        "未找到该工作树对应的 TaskFolder 记录。",
        404,
      );
    }

    return this.#withRootLock(initialLookup.taskFolder.root, async () => {
      const evaluated = await this.#evaluate(input, { includeGitSafety: false });
      const { result, taskFolder, target, realWorktreePath } = evaluated;

      if (result.blockers.length > 0 || !result.canRemove || realWorktreePath === null) {
        throw new SidecarError(
          "worktree_blocked",
          result.blockers[0]?.message ?? "当前状态不满足安全移除条件。",
          409,
          { blockers: result.blockers.map((blocker) => blocker.message) },
        );
      }

      if (result.sharedThreads.length > 0 && input.allowShared !== true) {
        throw new SidecarError(
          "shared_task_folder_requires_confirmation",
          `当前工作树正由另外 ${String(result.sharedThreads.length)} 个会话共用，请确认后再移除。`,
          409,
          {
            sharedThreadCount: result.sharedThreads.length,
            sharedThreadIds: result.sharedThreads.map((thread) => thread.threadId),
          },
        );
      }

      if (result.dirtyCount > 0 && input.force !== true) {
        throw new SidecarError(
          "dirty_worktree",
          `子仓库「${target.name}」存在 ${String(result.dirtyCount)} 处未提交或未跟踪改动，需要勾选强制移除以丢弃这些改动。`,
          409,
          {
            dirtyCount: result.dirtyCount,
            dirtyFiles: result.dirtyFiles.map((file) => `${file.status} ${file.path}`),
          },
        );
      }

      const force = input.force === true;
      const oldRepositoriesJson = taskFolder.rawRepositoriesJson;

      if (this.#onBeforeDbWrite) await this.#onBeforeDbWrite();

      // Step 1: Short CAS transaction updating ONLY `task_folders.repositories_json`.
      const { nextRepositories, nextRepositoriesJson } = casRemoveRepositoryFromTaskFolder({
        databasePath: this.#databasePath,
        root: taskFolder.root,
        expectedOldRepositoriesJson: oldRepositoriesJson,
        targetRepositoryPath: target.repositoryPath,
        targetWorktreePath: target.worktreePath,
      });

      // Step 2: Persist lightweight operation log under WORKBENCH_DATA_DIR.
      const opId = `${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
      const opLogPath = path.join(this.#opsDir, `${opId}.json`);
      const baseLog: RemovalOperationLog = {
        opId,
        startedAt: new Date().toISOString(),
        threadId: input.threadId,
        taskFolderRoot: taskFolder.root,
        repositoryPath: target.repositoryPath,
        worktreePath: target.worktreePath,
        repositoryName: target.name,
        force,
        status: "db_updated",
      };
      try {
        await this.#writeOpLog(opLogPath, baseLog);
      } catch (error) {
        casRollbackTaskFolderRepositories({
          databasePath: this.#databasePath,
          root: taskFolder.root,
          expectedCurrentRepositoriesJson: nextRepositoriesJson,
          oldRepositoriesJson,
        });
        throw new SidecarError(
          "op_log_write_failed",
          `无法写入工作树移除操作日志，已回滚数据库记录：${error instanceof Error ? error.message : String(error)}`,
          500,
        );
      }

      if (this.#onAfterDbWrite) await this.#onAfterDbWrite();

      // Step 3: Immediately re-check thread idle status and `/proc/*/cwd` occupancy.
      const recheckedThreads = recheckThreadsIdle({
        databasePath: this.#databasePath,
        threadId: input.threadId,
        taskFolder,
      });
      const recheckedOccupants = findProcessesUsingDirectory(realWorktreePath, this.#procRoot);
      const recheckProblems: string[] = [];
      if (recheckedThreads.targetThreadMissing || recheckedThreads.targetThreadDeleted) {
        recheckProblems.push("当前会话已删除。");
      }
      if (recheckedThreads.targetThreadArchived) {
        recheckProblems.push("当前会话已归档。");
      }
      if (recheckedThreads.targetThreadWorktreeMismatch) {
        recheckProblems.push("当前会话的工作树路径与目标 TaskFolder 不一致。");
      }
      for (const reason of recheckedThreads.busyReasons) {
        recheckProblems.push(reason);
      }
      if (recheckedOccupants.length > 0) {
        recheckProblems.push(formatOccupantBlocker(recheckedOccupants).message);
      }
      if (recheckProblems.length > 0) {
        const rolledBack = casRollbackTaskFolderRepositories({
          databasePath: this.#databasePath,
          root: taskFolder.root,
          expectedCurrentRepositoriesJson: nextRepositoriesJson,
          oldRepositoriesJson,
        });
        if (rolledBack) {
          await this.#deleteOpLog(opLogPath);
        } else {
          await this.#writeOpLog(opLogPath, {
            ...baseLog,
            status: "rollback_failed",
            detail: recheckProblems.join(" "),
          }).catch(() => undefined);
        }
        throw new SidecarError(
          "worktree_busy_recheck",
          rolledBack
            ? `移除前二次检查发现状态变化，已安全中止并回滚：${recheckProblems[0]}`
            : `移除前二次检查发现状态变化且记录已并发更新，未执行删盘：${recheckProblems[0]}`,
          409,
          { blockers: recheckProblems },
        );
      }

      if (this.#onBeforeGitRemove) await this.#onBeforeGitRemove();

      // Step 4: Execute `git worktree remove` (single `--force` only when force===true, never delete branch).
      const removeOutput = await runGitWorktreeRemove({
        repositoryPath: target.repositoryPath,
        realWorktreePath,
        force,
      });

      // Step 5: Roll back `repositories_json` via CAS if Git removal failed.
      if (removeOutput.timedOut || removeOutput.exitCode !== 0) {
        const detail = removeOutput.timedOut
          ? "git worktree remove 执行超时。"
          : removeOutput.stderr.trim() ||
            removeOutput.stdout.trim() ||
            "git worktree remove 返回非零退出码。";
        const rolledBack = casRollbackTaskFolderRepositories({
          databasePath: this.#databasePath,
          root: taskFolder.root,
          expectedCurrentRepositoriesJson: nextRepositoriesJson,
          oldRepositoriesJson,
        });
        const dirStillExists = fs.existsSync(realWorktreePath);
        if (rolledBack && dirStillExists) {
          await this.#deleteOpLog(opLogPath);
        } else {
          await this.#writeOpLog(opLogPath, {
            ...baseLog,
            status: rolledBack ? "git_remove_failed" : "rollback_failed",
            detail,
          }).catch(() => undefined);
        }
        throw new SidecarError(
          "git_worktree_remove_failed",
          rolledBack
            ? `移除工作树目录失败（已自动回滚数据库记录）：${detail}`
            : `移除工作树目录失败，且数据库记录已被并发修改未能自动回滚：${detail}`,
          409,
        );
      }

      // Step 6: Clean empty intermediate parent directories (non-recursive rmdir, no symlinks), clear op log.
      await cleanupEmptyIntermediateParents({
        worktreePath: target.worktreePath,
        taskFolder,
      });
      await this.#deleteOpLog(opLogPath);

      if (this.#onAfterGitRemove) await this.#onAfterGitRemove();

      // Step 7: Final check for the rare concurrent server `addRepository` whole-row overwrite resurrection.
      const finalRepositories = readCurrentTaskFolderRepositories({
        databasePath: this.#databasePath,
        root: taskFolder.root,
      });
      const resurrected =
        finalRepositories !== null &&
        finalRepositories.some(
          (entry) =>
            entry.repositoryPath === target.repositoryPath ||
            entry.worktreePath === target.worktreePath,
        );

      return {
        removed: true,
        resurrected,
        repositoryName: target.name,
        repositoryPath: target.repositoryPath,
        worktreePath: target.worktreePath,
        branchPreserved: result.branch,
        remainingRepositories: finalRepositories ?? nextRepositories,
      };
    });
  }

  #validateInput(input: WorktreeRemoveRepositoryPreflightInput): void {
    const check = (value: string, name: string) => {
      if (
        typeof value !== "string" ||
        value.trim().length === 0 ||
        value.length > 4096 ||
        /[\u0000-\u001f\u007f]/u.test(value)
      ) {
        throw new SidecarError("invalid_request", `"${name}" 参数无效。`, 400);
      }
    };
    check(input.threadId, "threadId");
    check(input.worktreePath, "worktreePath");
    check(input.repositoryPath, "repositoryPath");
    if (!path.isAbsolute(input.worktreePath)) {
      throw new SidecarError("invalid_request", '"worktreePath" 必须是绝对路径。', 400);
    }
    if (!path.isAbsolute(input.repositoryPath)) {
      throw new SidecarError("invalid_request", '"repositoryPath" 必须是绝对路径。', 400);
    }
  }

  async #evaluate(
    input: WorktreeRemoveRepositoryPreflightInput,
    options: { readonly includeGitSafety: boolean },
  ): Promise<InternalPreflightEvaluation> {
    this.#validateInput(input);

    const { taskFolder, threads } = readTaskFolderAndThreads({
      databasePath: this.#databasePath,
      threadId: input.threadId,
      worktreePath: input.worktreePath,
    });
    if (taskFolder === null || threads === null) {
      throw new SidecarError(
        "task_folder_not_found",
        "未找到该工作树对应的 TaskFolder 记录。",
        404,
      );
    }

    const target = findMatchingRepository(taskFolder, input.repositoryPath);
    if (target === null) {
      throw new SidecarError(
        "repository_not_in_task_folder",
        "目标子仓库不在当前对话的 TaskFolder 记录中。",
        404,
      );
    }

    const blockers: WorktreeRemovalBlocker[] = [];

    const pathBlocker = validateTargetPathInvariants(taskFolder, target);
    if (pathBlocker !== null) blockers.push(pathBlocker);

    const layoutBlocker = checkCustomWorktreeLayout(taskFolder.projectRoot);
    if (layoutBlocker !== null) blockers.push(layoutBlocker);

    if (threads.targetThreadMissing) {
      blockers.push({
        code: "thread_not_found",
        message: "未找到当前会话记录，无法移除子仓库。",
      });
    } else if (threads.targetThreadDeleted) {
      blockers.push({
        code: "thread_deleted",
        message: "当前会话已删除，不能修改其工作树。",
      });
    } else if (threads.targetThreadArchived) {
      blockers.push({
        code: "thread_archived",
        message: "当前会话已归档，请先取消归档后再移除子仓库（避免与自动清理冲突）。",
      });
    } else if (threads.targetThreadWorktreeMismatch) {
      blockers.push({
        code: "thread_worktree_mismatch",
        message: "当前会话的工作树路径与目标 TaskFolder 不一致。",
      });
    }

    for (const busyReason of threads.busyReasons) {
      blockers.push({
        code: "thread_busy",
        message: busyReason,
      });
    }

    const occupants = findProcessesUsingDirectory(target.worktreePath, this.#procRoot);
    if (occupants.length > 0) {
      blockers.push(formatOccupantBlocker(occupants));
    }

    const verification = await verifyLinkedWorktree({
      repositoryPath: target.repositoryPath,
      worktreePath: target.worktreePath,
    });

    let dirtyFiles: WorktreeRemoveRepositoryPreflightResult["dirtyFiles"] = [];
    let dirtyCount = 0;
    let ignoredEntries: WorktreeRemoveRepositoryPreflightResult["ignoredEntries"] = [];
    let ignoredCount = 0;
    let branch: string | null = null;
    let realWorktreePath: string | null = null;
    let gitSafety: WorktreeRepoGitSafetyReport | null = null;

    if (!verification.ok) {
      blockers.push(verification.blocker);
    } else {
      realWorktreePath = verification.realWorktreePath;
      branch = verification.branch;
      try {
        const status = await inspectWorktreeStatus({
          realWorktreePath: verification.realWorktreePath,
          gitFile: verification.gitFile,
        });
        dirtyFiles = status.dirtyFiles;
        dirtyCount = status.dirtyCount;
        ignoredEntries = status.ignoredEntries;
        ignoredCount = status.ignoredCount;
      } catch (error) {
        blockers.push({
          code: "git_status_failed",
          message: `检查子仓库工作区状态失败：${error instanceof Error ? error.message : String(error)}`,
        });
      }
      if (options.includeGitSafety) {
        try {
          gitSafety = await inspectRepoGitSafety({
            repositoryPath: target.repositoryPath,
            worktreePath: target.worktreePath,
            name: target.name,
            isProjectRoot: false,
            fetchRemote: input.fetchRemote === true,
          });
        } catch {
          gitSafety = null;
        }
      }
    }

    const isOutsideProjectCwd = !isWithinPath(
      realLocation(path.resolve(target.worktreePath)),
      realLocation(path.resolve(taskFolder.projectPath)),
    );

    const result: WorktreeRemoveRepositoryPreflightResult = {
      canRemove: blockers.length === 0,
      blockers,
      dirtyFiles,
      dirtyCount,
      ignoredEntries,
      ignoredCount,
      sharedThreads: threads.sharedThreads,
      isOutsideProjectCwd,
      requiresForce: dirtyCount > 0,
      requiresSharedConfirm: threads.sharedThreads.length > 0,
      repositoryName: target.name,
      repositoryPath: target.repositoryPath,
      worktreePath: target.worktreePath,
      branch,
      gitSafety,
    };

    return { result, taskFolder, target, realWorktreePath };
  }

  async #writeOpLog(filePath: string, log: RemovalOperationLog): Promise<void> {
    await fsp.mkdir(this.#opsDir, { recursive: true });
    const tempPath = `${filePath}.tmp`;
    await fsp.writeFile(tempPath, `${JSON.stringify(log, null, 2)}\n`, "utf8");
    await fsp.rename(tempPath, filePath);
  }

  async #deleteOpLog(filePath: string): Promise<void> {
    await fsp.unlink(filePath).catch(() => undefined);
  }

  async #withRootLock<T>(root: string, task: () => Promise<T>): Promise<T> {
    const previous = this.#rootLocks.get(root) ?? Promise.resolve();
    const next = previous.then(task, task);
    const marker = next.then(
      () => undefined,
      () => undefined,
    );
    this.#rootLocks.set(root, marker);
    try {
      return await next;
    } finally {
      if (this.#rootLocks.get(root) === marker) {
        this.#rootLocks.delete(root);
      }
    }
  }
}
