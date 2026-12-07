import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

import { SidecarError } from "../errors.ts";
import { isRecord } from "../util.ts";
import type {
  TaskFolderRepositoryRecord,
  TaskFolderRowRecord,
  WorktreeSharedThread,
} from "./types.ts";

const EXPECTED_TASK_FOLDER_COLUMNS: ReadonlySet<string> = new Set([
  "root",
  "real_root",
  "project_id",
  "project_root",
  "anchor",
  "project_path",
  "project_is_worktree",
  "repositories_json",
  "created_at",
]);

const EXPECTED_REPOSITORY_KEYS: ReadonlySet<string> = new Set([
  "repositoryPath",
  "worktreePath",
  "name",
]);

const ACTIVE_RUN_STATUSES = ["queued", "preparing", "starting", "running", "waiting"] as const;
const BUSY_TIMEOUT_MS = 5_000;

interface TableInfoRow {
  readonly name: string;
  readonly pk: number;
}

interface RawTaskFolderRow {
  readonly root: unknown;
  readonly real_root: unknown;
  readonly project_id: unknown;
  readonly project_root: unknown;
  readonly anchor: unknown;
  readonly project_path: unknown;
  readonly project_is_worktree: unknown;
  readonly repositories_json: unknown;
  readonly created_at: unknown;
}

interface ThreadProjectionRow {
  readonly thread_id: string;
  readonly title: string;
  readonly archived_at: string | null;
  readonly deleted_at: string | null;
  readonly active_provider_thread_id: string | null;
  readonly worktree_path: string | null;
}

export function isWithinPath(candidate: string, root: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

/** Matches `TaskFolderStore.ts`: resolves the nearest existing ancestor plus remaining segments. */
export function realLocation(target: string): string {
  try {
    return fs.realpathSync(target);
  } catch {
    const parent = path.dirname(target);
    if (parent === target) return target;
    return path.join(realLocation(parent), path.basename(target));
  }
}

function ancestorPaths(target: string): string[] {
  const result = [target];
  for (let parent = path.dirname(target); parent !== result.at(-1); parent = path.dirname(parent)) {
    result.push(parent);
  }
  return result;
}

function sqliteErrorCode(error: unknown): number | null {
  if (!isRecord(error)) return null;
  const code = error.errcode;
  return typeof code === "number" && Number.isInteger(code) ? code : null;
}

function mapSqliteError(error: unknown): SidecarError {
  if (error instanceof SidecarError) return error;
  const code = sqliteErrorCode(error);
  if (code !== null && ((code & 255) === 5 || (code & 255) === 6)) {
    return new SidecarError("state_busy", "本地 T3 数据库正忙，请稍后重试。", 503);
  }
  const message = error instanceof Error ? error.message : "";
  if (/database is locked|SQLITE_BUSY|SQLITE_LOCKED/iu.test(message)) {
    return new SidecarError("state_busy", "本地 T3 数据库正忙，请稍后重试。", 503);
  }
  if (/no such table|no such column|malformed database schema/iu.test(message)) {
    return new SidecarError(
      "schema_contract_mismatch",
      "本地 T3 数据库结构与预期契约不符，已安全中止。",
      409,
    );
  }
  return new SidecarError("state_unavailable", "无法访问本地 T3 数据库。", 503);
}

function openReadOnly(databasePath: string): DatabaseSync {
  if (!fs.existsSync(databasePath)) {
    throw new SidecarError("state_unavailable", "未找到本地 T3 数据库。", 503);
  }
  const url = pathToFileURL(databasePath);
  url.searchParams.set("mode", "ro");
  const db = new DatabaseSync(url.href, {
    readOnly: true,
    timeout: BUSY_TIMEOUT_MS,
  });
  try {
    db.exec("PRAGMA query_only = ON");
    db.exec(`PRAGMA busy_timeout = ${String(BUSY_TIMEOUT_MS)}`);
    return db;
  } catch (error) {
    db.close();
    throw mapSqliteError(error);
  }
}

/**
 * Dedicated short-lived read-write connection exclusively for single-column CAS
 * updates to `task_folders.repositories_json`. Never shared with the read-only worker.
 */
function openShortWrite(databasePath: string): DatabaseSync {
  if (!fs.existsSync(databasePath)) {
    throw new SidecarError("state_unavailable", "未找到本地 T3 数据库。", 503);
  }
  const db = new DatabaseSync(databasePath, { timeout: BUSY_TIMEOUT_MS });
  try {
    db.exec(`PRAGMA busy_timeout = ${String(BUSY_TIMEOUT_MS)}`);
    return db;
  } catch (error) {
    db.close();
    throw mapSqliteError(error);
  }
}

function tableExists(db: DatabaseSync, tableName: string): boolean {
  const row = db
    .prepare(
      `SELECT 1 AS ok
       FROM sqlite_master
       WHERE type = 'table' AND name = ?
       LIMIT 1`,
    )
    .get(tableName) as { ok: number } | undefined;
  return row?.ok === 1;
}

/**
 * Verifies the `task_folders` table matches migration 105's exact column set,
 * sole primary key `root`, and has zero triggers. Refuses any schema drift.
 */
export function assertTaskFoldersSchemaContract(db: DatabaseSync): void {
  const columns = db.prepare("PRAGMA table_info(task_folders)").all() as unknown as TableInfoRow[];
  if (columns.length !== EXPECTED_TASK_FOLDER_COLUMNS.size) {
    throw new SidecarError(
      "schema_contract_mismatch",
      "task_folders 表列结构与预期契约（迁移 105）不一致，已安全熔断，未修改数据库。",
      409,
    );
  }
  const seen = new Set<string>();
  for (const column of columns) {
    if (!EXPECTED_TASK_FOLDER_COLUMNS.has(column.name) || seen.has(column.name)) {
      throw new SidecarError(
        "schema_contract_mismatch",
        `task_folders 表包含未预期的列 "${column.name}"，已安全熔断，未修改数据库。`,
        409,
      );
    }
    seen.add(column.name);
    const expectedPk = column.name === "root" ? 1 : 0;
    if (column.pk !== expectedPk) {
      throw new SidecarError(
        "schema_contract_mismatch",
        "task_folders 表主键与预期契约（root）不一致，已安全熔断，未修改数据库。",
        409,
      );
    }
  }

  const triggerRow = db
    .prepare(
      `SELECT COUNT(*) AS count
       FROM sqlite_master
       WHERE type = 'trigger' AND lower(tbl_name) = 'task_folders'`,
    )
    .get() as { count: number } | undefined;
  if ((triggerRow?.count ?? 0) !== 0) {
    throw new SidecarError(
      "schema_contract_mismatch",
      "task_folders 表上存在未预期的数据库触发器，已安全熔断，未修改数据库。",
      409,
    );
  }
}

/**
 * Strictly validates `repositories_json`: must be a JSON array whose elements each
 * contain ONLY `{ repositoryPath: string, worktreePath: string, name: string }`.
 */
export function parseStrictTaskFolderRepositories(
  rawJson: unknown,
): ReadonlyArray<TaskFolderRepositoryRecord> {
  if (typeof rawJson !== "string") {
    throw new SidecarError(
      "schema_contract_mismatch",
      "task_folders.repositories_json 不是合法字符串，已安全熔断。",
      409,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new SidecarError(
      "schema_contract_mismatch",
      "task_folders.repositories_json JSON 解析失败，已安全熔断。",
      409,
    );
  }
  if (!Array.isArray(parsed)) {
    throw new SidecarError(
      "schema_contract_mismatch",
      "task_folders.repositories_json 必须是数组，已安全熔断。",
      409,
    );
  }
  const result: TaskFolderRepositoryRecord[] = [];
  for (const entry of parsed) {
    if (!isRecord(entry)) {
      throw new SidecarError(
        "schema_contract_mismatch",
        "task_folders.repositories_json 包含非对象元素，已安全熔断。",
        409,
      );
    }
    const keys = Object.keys(entry);
    if (
      keys.length !== EXPECTED_REPOSITORY_KEYS.size ||
      !keys.every((key) => EXPECTED_REPOSITORY_KEYS.has(key))
    ) {
      throw new SidecarError(
        "schema_contract_mismatch",
        "task_folders.repositories_json 包含未知字段或缺失字段，已安全熔断，未修改数据库。",
        409,
      );
    }
    const repositoryPath = entry.repositoryPath;
    const worktreePath = entry.worktreePath;
    const name = entry.name;
    if (
      typeof repositoryPath !== "string" ||
      repositoryPath.trim().length === 0 ||
      typeof worktreePath !== "string" ||
      worktreePath.trim().length === 0 ||
      typeof name !== "string" ||
      name.trim().length === 0
    ) {
      throw new SidecarError(
        "schema_contract_mismatch",
        "task_folders.repositories_json 条目字段类型异常，已安全熔断。",
        409,
      );
    }
    result.push({ repositoryPath, worktreePath, name });
  }
  return result;
}

function decodeTaskFolderRow(row: RawTaskFolderRow): TaskFolderRowRecord {
  if (
    typeof row.root !== "string" ||
    row.root.length === 0 ||
    typeof row.real_root !== "string" ||
    row.real_root.length === 0 ||
    typeof row.project_id !== "string" ||
    row.project_id.length === 0 ||
    typeof row.project_root !== "string" ||
    row.project_root.length === 0 ||
    typeof row.anchor !== "string" ||
    row.anchor.length === 0 ||
    typeof row.project_path !== "string" ||
    row.project_path.length === 0 ||
    (row.project_is_worktree !== 0 && row.project_is_worktree !== 1) ||
    typeof row.repositories_json !== "string" ||
    typeof row.created_at !== "string"
  ) {
    throw new SidecarError(
      "schema_contract_mismatch",
      "task_folders 记录字段格式与预期契约不符，已安全熔断。",
      409,
    );
  }
  return {
    root: row.root,
    realRoot: row.real_root,
    projectId: row.project_id,
    projectRoot: row.project_root,
    anchor: row.anchor,
    projectPath: row.project_path,
    projectIsWorktree: row.project_is_worktree === 1,
    repositories: parseStrictTaskFolderRepositories(row.repositories_json),
    rawRepositoriesJson: row.repositories_json,
    createdAt: row.created_at,
  };
}

export function findContainingTaskFolderInDb(
  db: DatabaseSync,
  targetPath: string,
): TaskFolderRowRecord | null {
  assertTaskFoldersSchemaContract(db);
  if (!path.isAbsolute(targetPath)) return null;
  const named = path.resolve(targetPath);
  const candidates = [...new Set([...ancestorPaths(named), ...ancestorPaths(realLocation(named))])];
  if (candidates.length === 0) return null;
  const placeholders = candidates.map(() => "?").join(", ");
  const row = db
    .prepare(
      `SELECT
         root,
         real_root,
         project_id,
         project_root,
         anchor,
         project_path,
         project_is_worktree,
         repositories_json,
         created_at
       FROM task_folders
       WHERE root IN (${placeholders}) OR real_root IN (${placeholders})
       ORDER BY length(root) DESC
       LIMIT 1`,
    )
    .get(...candidates, ...candidates) as RawTaskFolderRow | undefined;
  return row === undefined ? null : decodeTaskFolderRow(row);
}

export interface ThreadTaskFolderInspection {
  readonly targetThreadMissing: boolean;
  readonly targetThreadDeleted: boolean;
  readonly targetThreadArchived: boolean;
  readonly targetThreadWorktreeMismatch: boolean;
  readonly sharedThreads: ReadonlyArray<WorktreeSharedThread>;
  readonly busyReasons: ReadonlyArray<string>;
}

function pathBelongsToTaskFolder(candidatePath: string, taskFolder: TaskFolderRowRecord): boolean {
  if (!path.isAbsolute(candidatePath)) return false;
  const resolvedCandidate = path.resolve(candidatePath);
  const realCandidate = realLocation(resolvedCandidate);
  const resolvedRoot = path.resolve(taskFolder.root);
  const resolvedRealRoot = path.resolve(taskFolder.realRoot);
  return (
    isWithinPath(resolvedCandidate, resolvedRoot) ||
    isWithinPath(realCandidate, resolvedRealRoot) ||
    isWithinPath(realCandidate, resolvedRoot)
  );
}

function inspectThreadsInDb(
  db: DatabaseSync,
  input: {
    readonly threadId: string;
    readonly taskFolder: TaskFolderRowRecord;
  },
): ThreadTaskFolderInspection {
  if (
    !tableExists(db, "orchestration_v2_projection_threads") ||
    !tableExists(db, "orchestration_v2_projection_runs")
  ) {
    throw new SidecarError(
      "schema_contract_mismatch",
      "本地 T3 数据库缺少会话或运行投影表，已安全中止。",
      409,
    );
  }

  const targetRow = db
    .prepare(
      `SELECT
         thread_id,
         title,
         archived_at,
         deleted_at,
         active_provider_thread_id,
         CASE WHEN json_valid(payload_json)
           THEN json_extract(payload_json, '$.worktreePath')
           ELSE NULL END AS worktree_path
       FROM orchestration_v2_projection_threads
       WHERE thread_id = ?
       LIMIT 1`,
    )
    .get(input.threadId) as ThreadProjectionRow | undefined;

  if (targetRow === undefined) {
    return {
      targetThreadMissing: true,
      targetThreadDeleted: false,
      targetThreadArchived: false,
      targetThreadWorktreeMismatch: false,
      sharedThreads: [],
      busyReasons: [],
    };
  }

  const targetThreadDeleted = targetRow.deleted_at !== null;
  const targetThreadArchived = targetRow.archived_at !== null;
  const targetThreadWorktreeMismatch =
    typeof targetRow.worktree_path !== "string" ||
    !pathBelongsToTaskFolder(targetRow.worktree_path, input.taskFolder);

  const candidateRows = db
    .prepare(
      `SELECT
         thread_id,
         title,
         archived_at,
         deleted_at,
         active_provider_thread_id,
         json_extract(payload_json, '$.worktreePath') AS worktree_path
       FROM orchestration_v2_projection_threads
       WHERE deleted_at IS NULL
         AND json_valid(payload_json)
         AND json_extract(payload_json, '$.worktreePath') IS NOT NULL`,
    )
    .all() as unknown as ThreadProjectionRow[];

  const memberThreads = new Map<string, ThreadProjectionRow>();
  for (const row of candidateRows) {
    if (
      typeof row.worktree_path === "string" &&
      pathBelongsToTaskFolder(row.worktree_path, input.taskFolder)
    ) {
      memberThreads.set(row.thread_id, row);
    }
  }
  if (!targetThreadDeleted && !memberThreads.has(targetRow.thread_id)) {
    memberThreads.set(targetRow.thread_id, targetRow);
  }

  const sharedThreads: WorktreeSharedThread[] = [];
  for (const row of memberThreads.values()) {
    if (row.thread_id === input.threadId) continue;
    sharedThreads.push({
      threadId: row.thread_id,
      title: row.title || row.thread_id,
      archived: row.archived_at !== null,
    });
  }
  sharedThreads.sort((left, right) => left.threadId.localeCompare(right.threadId));

  const threadIds = [...memberThreads.keys()];
  const busyReasons: string[] = [];
  if (threadIds.length > 0) {
    const threadPlaceholders = threadIds.map(() => "?").join(", ");
    const runStatusPlaceholders = ACTIVE_RUN_STATUSES.map(() => "?").join(", ");

    const activeRuns = db
      .prepare(
        `SELECT thread_id, run_id, status
         FROM orchestration_v2_projection_runs
         WHERE thread_id IN (${threadPlaceholders})
           AND status IN (${runStatusPlaceholders})`,
      )
      .all(...threadIds, ...ACTIVE_RUN_STATUSES) as unknown as Array<{
      readonly thread_id: string;
      readonly run_id: string;
      readonly status: string;
    }>;
    for (const run of activeRuns) {
      const owner = memberThreads.get(run.thread_id);
      const label =
        run.thread_id === input.threadId
          ? "当前会话"
          : `共享会话「${owner?.title || run.thread_id}」`;
      busyReasons.push(`${label}存在未结束的运行任务（状态：${run.status}）。`);
    }

    if (tableExists(db, "orchestration_v2_projection_runtime_requests")) {
      const pendingRequests = db
        .prepare(
          `SELECT thread_id, kind
           FROM orchestration_v2_projection_runtime_requests
           WHERE thread_id IN (${threadPlaceholders})
             AND status = 'pending'`,
        )
        .all(...threadIds) as unknown as Array<{
        readonly thread_id: string;
        readonly kind: string;
      }>;
      for (const req of pendingRequests) {
        const owner = memberThreads.get(req.thread_id);
        const label =
          req.thread_id === input.threadId
            ? "当前会话"
            : `共享会话「${owner?.title || req.thread_id}」`;
        busyReasons.push(`${label}存在待处理的交互请求（${req.kind}）。`);
      }
    }

    if (tableExists(db, "orchestration_v2_projection_provider_threads")) {
      const pendingProviderThreads = db
        .prepare(
          `SELECT thread_id, provider_thread_id
           FROM orchestration_v2_projection_provider_threads
           WHERE thread_id IN (${threadPlaceholders})
             AND json_valid(payload_json)
             AND json_array_length(payload_json, '$.pendingBackgroundTasks') > 0`,
        )
        .all(...threadIds) as unknown as Array<{
        readonly thread_id: string;
        readonly provider_thread_id: string;
      }>;
      for (const row of pendingProviderThreads) {
        const owner = memberThreads.get(row.thread_id);
        if (
          owner?.active_provider_thread_id !== null &&
          owner?.active_provider_thread_id !== undefined &&
          owner.active_provider_thread_id !== row.provider_thread_id
        ) {
          continue;
        }
        const label =
          row.thread_id === input.threadId
            ? "当前会话"
            : `共享会话「${owner?.title || row.thread_id}」`;
        busyReasons.push(`${label}存在挂起的后台任务。`);
      }
    }

    if (tableExists(db, "orchestration_v2_projection_turn_items")) {
      const pendingItems = db
        .prepare(
          `SELECT item.thread_id, item.type, item.status, item.payload_json
           FROM orchestration_v2_projection_turn_items AS item
           LEFT JOIN orchestration_v2_projection_runs AS run ON run.run_id = item.run_id
           WHERE item.thread_id IN (${threadPlaceholders})
             AND item.type IN ('command_execution', 'dynamic_tool', 'subagent')
             AND item.status IN ('pending', 'running', 'waiting')
             AND (run.status IS NULL OR run.status != 'rolled_back')`,
        )
        .all(...threadIds) as unknown as Array<{
        readonly thread_id: string;
        readonly type: string;
        readonly status: string;
        readonly payload_json: string;
      }>;
      for (const item of pendingItems) {
        if (item.type === "dynamic_tool") {
          try {
            const parsed: unknown = JSON.parse(item.payload_json);
            if (isRecord(parsed) && isRecord(parsed.input) && parsed.input.persistent === true) {
              continue;
            }
          } catch {
            // Treat unparseable payload conservatively as active background work.
          }
        }
        const owner = memberThreads.get(item.thread_id);
        const label =
          item.thread_id === input.threadId
            ? "当前会话"
            : `共享会话「${owner?.title || item.thread_id}」`;
        busyReasons.push(`${label}存在活跃后台项（${item.type}/${item.status}）。`);
      }
    }

    if (tableExists(db, "orchestration_v2_projection_subagents")) {
      const activeSubagents = db
        .prepare(
          `SELECT thread_id, status
           FROM orchestration_v2_projection_subagents
           WHERE thread_id IN (${threadPlaceholders})
             AND status IN ('pending', 'running', 'waiting')`,
        )
        .all(...threadIds) as unknown as Array<{
        readonly thread_id: string;
        readonly status: string;
      }>;
      for (const subagent of activeSubagents) {
        const owner = memberThreads.get(subagent.thread_id);
        const label =
          subagent.thread_id === input.threadId
            ? "当前会话"
            : `共享会话「${owner?.title || subagent.thread_id}」`;
        busyReasons.push(`${label}存在活跃子代理（状态：${subagent.status}）。`);
      }
    }

    if (tableExists(db, "orchestration_v2_effect_outbox")) {
      const pendingEffects = db
        .prepare(
          `SELECT thread_id, effect_type, status
           FROM orchestration_v2_effect_outbox
           WHERE thread_id IN (${threadPlaceholders})
             AND status IN ('pending', 'running')
             AND effect_type NOT IN ('thread-content.purge', 'thread-title.generate')`,
        )
        .all(...threadIds) as unknown as Array<{
        readonly thread_id: string;
        readonly effect_type: string;
        readonly status: string;
      }>;
      for (const effect of pendingEffects) {
        const owner = memberThreads.get(effect.thread_id);
        const label =
          effect.thread_id === input.threadId
            ? "当前会话"
            : `共享会话「${owner?.title || effect.thread_id}」`;
        busyReasons.push(`${label}存在未完成后台效果（${effect.effect_type}）。`);
      }
    }
  }

  return {
    targetThreadMissing: false,
    targetThreadDeleted,
    targetThreadArchived,
    targetThreadWorktreeMismatch,
    sharedThreads,
    busyReasons: [...new Set(busyReasons)],
  };
}

export function readTaskFolderAndThreads(input: {
  readonly databasePath: string;
  readonly threadId: string;
  readonly worktreePath: string;
}): {
  readonly taskFolder: TaskFolderRowRecord | null;
  readonly threads: ThreadTaskFolderInspection | null;
} {
  const db = openReadOnly(input.databasePath);
  try {
    const taskFolder = findContainingTaskFolderInDb(db, input.worktreePath);
    if (taskFolder === null) {
      return { taskFolder: null, threads: null };
    }
    const threads = inspectThreadsInDb(db, { threadId: input.threadId, taskFolder });
    return { taskFolder, threads };
  } catch (error) {
    throw mapSqliteError(error);
  } finally {
    db.close();
  }
}

export function recheckThreadsIdle(input: {
  readonly databasePath: string;
  readonly threadId: string;
  readonly taskFolder: TaskFolderRowRecord;
}): ThreadTaskFolderInspection {
  const db = openReadOnly(input.databasePath);
  try {
    return inspectThreadsInDb(db, {
      threadId: input.threadId,
      taskFolder: input.taskFolder,
    });
  } catch (error) {
    throw mapSqliteError(error);
  } finally {
    db.close();
  }
}

/**
 * Step 1: Dedicated short `BEGIN IMMEDIATE` transaction performing a single-column CAS
 * update on `task_folders.repositories_json`. Runs zero Git or filesystem commands inside.
 */
export function casRemoveRepositoryFromTaskFolder(input: {
  readonly databasePath: string;
  readonly root: string;
  readonly expectedOldRepositoriesJson: string;
  readonly targetRepositoryPath: string;
  readonly targetWorktreePath: string;
}): {
  readonly nextRepositories: ReadonlyArray<TaskFolderRepositoryRecord>;
  readonly nextRepositoriesJson: string;
} {
  const db = openShortWrite(input.databasePath);
  let inTransaction = false;
  try {
    db.exec("BEGIN IMMEDIATE");
    inTransaction = true;

    assertTaskFoldersSchemaContract(db);

    const row = db
      .prepare("SELECT repositories_json FROM task_folders WHERE root = ? LIMIT 1")
      .get(input.root) as { repositories_json: unknown } | undefined;
    if (row === undefined) {
      throw new SidecarError("task_folder_not_found", "未找到对应的 TaskFolder 记录。", 404);
    }

    const currentRepositories = parseStrictTaskFolderRepositories(row.repositories_json);
    if (row.repositories_json !== input.expectedOldRepositoriesJson) {
      throw new SidecarError(
        "cas_conflict",
        "TaskFolder 子仓库列表已被其他操作更新，请刷新后重试。",
        409,
        { conflict: true },
      );
    }

    const nextRepositories = currentRepositories.filter(
      (entry) =>
        !(
          entry.repositoryPath === input.targetRepositoryPath &&
          entry.worktreePath === input.targetWorktreePath
        ),
    );
    if (nextRepositories.length !== currentRepositories.length - 1) {
      throw new SidecarError(
        "repository_not_in_task_folder",
        "目标子仓库已不在当前 TaskFolder 记录中。",
        409,
        { conflict: true },
      );
    }

    const nextRepositoriesJson = JSON.stringify(nextRepositories);
    const updateResult = db
      .prepare(
        `UPDATE task_folders
         SET repositories_json = ?
         WHERE root = ? AND repositories_json = ?`,
      )
      .run(nextRepositoriesJson, input.root, input.expectedOldRepositoriesJson);

    if (updateResult.changes !== 1) {
      throw new SidecarError(
        "cas_conflict",
        "TaskFolder 子仓库列表并发变更，CAS 更新未生效，请刷新后重试。",
        409,
        { conflict: true },
      );
    }

    db.exec("COMMIT");
    inTransaction = false;
    return { nextRepositories, nextRepositoriesJson };
  } catch (error) {
    if (inTransaction) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // Ignore rollback failure on an already-aborted transaction.
      }
    }
    throw mapSqliteError(error);
  } finally {
    db.close();
  }
}

/**
 * Step 3 / Step 5 CAS rollback: restores `oldRepositoriesJson` ONLY IF the database
 * still holds `expectedCurrentRepositoriesJson`, never overwriting a concurrent write.
 */
export function casRollbackTaskFolderRepositories(input: {
  readonly databasePath: string;
  readonly root: string;
  readonly expectedCurrentRepositoriesJson: string;
  readonly oldRepositoriesJson: string;
}): boolean {
  const db = openShortWrite(input.databasePath);
  let inTransaction = false;
  try {
    db.exec("BEGIN IMMEDIATE");
    inTransaction = true;

    assertTaskFoldersSchemaContract(db);
    const updateResult = db
      .prepare(
        `UPDATE task_folders
         SET repositories_json = ?
         WHERE root = ? AND repositories_json = ?`,
      )
      .run(input.oldRepositoriesJson, input.root, input.expectedCurrentRepositoriesJson);

    db.exec("COMMIT");
    inTransaction = false;
    return updateResult.changes === 1;
  } catch {
    if (inTransaction) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // Ignore rollback failure on an already-aborted transaction.
      }
    }
    return false;
  } finally {
    db.close();
  }
}

/**
 * Step 7 final check: re-reads `task_folders.repositories_json` to detect the rare race
 * where the T3 server overwrote the whole row with an earlier in-memory snapshot.
 */
export function readTaskFolderAndThreadBranch(input: {
  readonly databasePath: string;
  readonly threadId: string;
  readonly worktreePath: string;
}): {
  readonly taskFolder: TaskFolderRowRecord | null;
  readonly threadBranchFromDb: string | null;
} {
  const db = openReadOnly(input.databasePath);
  try {
    const taskFolder = findContainingTaskFolderInDb(db, input.worktreePath);
    if (taskFolder === null) {
      return { taskFolder: null, threadBranchFromDb: null };
    }
    let threadBranchFromDb: string | null = null;
    if (tableExists(db, "orchestration_v2_projection_threads")) {
      const row = db
        .prepare(
          `SELECT
             CASE WHEN json_valid(payload_json)
               THEN json_extract(payload_json, '$.branch')
               ELSE NULL END AS branch
           FROM orchestration_v2_projection_threads
           WHERE thread_id = ?
           LIMIT 1`,
        )
        .get(input.threadId) as { branch: unknown } | undefined;
      if (typeof row?.branch === "string") {
        const trimmed = row.branch.trim();
        if (trimmed.length > 0) {
          threadBranchFromDb = trimmed;
        }
      }
    }
    return { taskFolder, threadBranchFromDb };
  } catch (error) {
    throw mapSqliteError(error);
  } finally {
    db.close();
  }
}

export function readCurrentTaskFolderRepositories(input: {
  readonly databasePath: string;
  readonly root: string;
}): ReadonlyArray<TaskFolderRepositoryRecord> | null {
  const db = openReadOnly(input.databasePath);
  try {
    assertTaskFoldersSchemaContract(db);
    const row = db
      .prepare("SELECT repositories_json FROM task_folders WHERE root = ? LIMIT 1")
      .get(input.root) as { repositories_json: unknown } | undefined;
    if (row === undefined) return null;
    return parseStrictTaskFolderRepositories(row.repositories_json);
  } finally {
    db.close();
  }
}

export interface ThreadWorktreeOwnership {
  readonly threadMissing: boolean;
  readonly threadDeleted: boolean;
  readonly threadWorktreePath: string | null;
  readonly taskFolder: TaskFolderRowRecord | null;
  readonly taskFolderMatchesThread: boolean;
}

export function readThreadWorktreeOwnership(input: {
  readonly databasePath: string;
  readonly threadId: string;
  readonly worktreePath: string;
}): ThreadWorktreeOwnership {
  const db = openReadOnly(input.databasePath);
  try {
    if (!tableExists(db, "orchestration_v2_projection_threads")) {
      throw new SidecarError(
        "schema_contract_mismatch",
        "本地 T3 数据库缺少会话投影表，已安全中止。",
        409,
      );
    }

    const targetRow = db
      .prepare(
        `SELECT
           thread_id,
           deleted_at,
           CASE WHEN json_valid(payload_json)
             THEN json_extract(payload_json, '$.worktreePath')
             ELSE NULL END AS worktree_path
         FROM orchestration_v2_projection_threads
         WHERE thread_id = ?
         LIMIT 1`,
      )
      .get(input.threadId) as
      | {
          readonly thread_id: string;
          readonly deleted_at: string | null;
          readonly worktree_path: unknown;
        }
      | undefined;

    if (targetRow === undefined) {
      return {
        threadMissing: true,
        threadDeleted: false,
        threadWorktreePath: null,
        taskFolder: null,
        taskFolderMatchesThread: false,
      };
    }

    const threadDeleted = targetRow.deleted_at !== null;
    const threadWorktreePath =
      typeof targetRow.worktree_path === "string" && targetRow.worktree_path.trim().length > 0
        ? targetRow.worktree_path
        : null;

    let taskFolder: TaskFolderRowRecord | null = null;
    if (tableExists(db, "task_folders")) {
      taskFolder = findContainingTaskFolderInDb(db, input.worktreePath);
    }

    const taskFolderMatchesThread =
      taskFolder !== null &&
      threadWorktreePath !== null &&
      pathBelongsToTaskFolder(threadWorktreePath, taskFolder);

    return {
      threadMissing: false,
      threadDeleted,
      threadWorktreePath,
      taskFolder,
      taskFolderMatchesThread,
    };
  } catch (error) {
    throw mapSqliteError(error);
  } finally {
    db.close();
  }
}
