import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

import { SidecarError } from "../errors.ts";
import { isRecord } from "../util.ts";

export interface ProjectWorkspacesSnapshot {
  readonly projectId: string;
  readonly workspaceRoot: string | null;
  readonly worktreePaths: readonly string[];
  /** Most recent active non-subagent thread skill overrides (`skillName -> enabled`) keyed by worktree path. */
  readonly worktreeSkillOverrides?: Readonly<Record<string, Readonly<Record<string, boolean>>>>;
}

export interface ThreadWorktreeSnapshot {
  readonly projectId: string;
  readonly threadId: string;
  readonly workspaceRoot: string | null;
  readonly worktreePath: string | null;
  readonly skillOverrides: Readonly<Record<string, boolean>> | null;
}

export interface ThreadWorkspaceRootsSnapshot {
  readonly found: boolean;
  readonly threadId: string;
  readonly projectId: string | null;
  readonly workspaceRoot: string | null;
  readonly worktreePath: string | null;
  readonly subRepoPaths: readonly string[];
}

export interface ProjectWorkspacesReaderLike {
  readProjectWorkspaces(input: { readonly projectId: string }): Promise<ProjectWorkspacesSnapshot>;
  readThreadWorktree?(input: {
    readonly projectId: string;
    readonly threadId: string;
  }): Promise<ThreadWorktreeSnapshot>;
  readThreadWorkspaceByThreadId?(input: {
    readonly threadId: string;
  }): Promise<ThreadWorkspaceRootsSnapshot>;
}

function openReadOnly(databasePath: string): DatabaseSync {
  const url = pathToFileURL(databasePath);
  url.searchParams.set("mode", "ro");
  const db = new DatabaseSync(url.href, {
    readOnly: true,
    timeout: 500,
  });
  try {
    db.exec("PRAGMA query_only = ON");
    db.exec("PRAGMA busy_timeout = 500");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function listTableNames(db: DatabaseSync): ReadonlySet<string> {
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
    readonly name?: unknown;
  }>;
  const names = new Set<string>();
  for (const row of rows) {
    if (typeof row.name === "string") names.add(row.name);
  }
  return names;
}

function listColumnNames(db: DatabaseSync, tableName: string): ReadonlySet<string> {
  const rows = db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{
    readonly name?: unknown;
  }>;
  const names = new Set<string>();
  for (const row of rows) {
    if (typeof row.name === "string") names.add(row.name);
  }
  return names;
}

function isDelegatedOrSubagentThreadId(threadId: string): boolean {
  return threadId.startsWith("thread:subagent:") || threadId.startsWith("thread:delegated-task:");
}

function parseSkillOverrides(rawJson: unknown): Readonly<Record<string, boolean>> | null {
  if (typeof rawJson !== "string" || !rawJson.trim()) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || !isRecord(parsed.skills)) return null;
  const out: Record<string, boolean> = {};
  for (const [key, value] of Object.entries(parsed.skills)) {
    const trimmed = key.trim();
    if (!trimmed || typeof value !== "boolean") continue;
    out[trimmed] = value;
  }
  return Object.keys(out).length > 0 ? out : null;
}

export class ProjectWorkspacesReader implements ProjectWorkspacesReaderLike {
  readonly #databasePath: string;

  constructor(databasePath: string) {
    this.#databasePath = databasePath;
  }

  async readProjectWorkspaces(input: {
    readonly projectId: string;
  }): Promise<ProjectWorkspacesSnapshot> {
    const projectId = input.projectId.trim();
    if (!projectId) {
      return { projectId: "", workspaceRoot: null, worktreePaths: [], worktreeSkillOverrides: {} };
    }
    if (!fs.existsSync(this.#databasePath)) {
      throw new SidecarError("state_unavailable", "未找到本地 T3 数据库。", 503);
    }

    let db: DatabaseSync | null = null;
    try {
      db = openReadOnly(this.#databasePath);
      const tables = listTableNames(db);
      if (!tables.has("projection_projects")) {
        throw new SidecarError("state_unavailable", "本地 T3 项目表不可用。", 503);
      }

      const projectRow = db
        .prepare(
          "SELECT workspace_root FROM projection_projects WHERE project_id = ? AND deleted_at IS NULL LIMIT 1",
        )
        .get(projectId) as { readonly workspace_root?: unknown } | undefined;

      const workspaceRoot =
        typeof projectRow?.workspace_root === "string" && projectRow.workspace_root.trim()
          ? projectRow.workspace_root.trim()
          : null;

      if (workspaceRoot === null) {
        return { projectId, workspaceRoot: null, worktreePaths: [], worktreeSkillOverrides: {} };
      }

      const worktreeSet = new Set<string>();
      const addCandidate = (value: unknown) => {
        if (typeof value !== "string") return;
        const trimmed = value.trim();
        if (!trimmed || trimmed === workspaceRoot) return;
        worktreeSet.add(trimmed);
      };

      if (tables.has("task_folders")) {
        const rows = db
          .prepare("SELECT root, project_path FROM task_folders WHERE project_id = ?")
          .all(projectId) as Array<{
          readonly root?: unknown;
          readonly project_path?: unknown;
        }>;
        for (const row of rows) {
          addCandidate(row.root);
          addCandidate(row.project_path);
        }
      }

      const worktreeSkillOverrides: Record<string, Readonly<Record<string, boolean>>> = {};

      if (tables.has("orchestration_v2_projection_threads")) {
        const columns = listColumnNames(db, "orchestration_v2_projection_threads");
        const hasArchived = columns.has("archived_at");
        const hasUpdated = columns.has("updated_at");
        const orderClause = hasUpdated
          ? "ORDER BY updated_at DESC, rowid DESC"
          : "ORDER BY rowid DESC";
        const rows = db
          .prepare(
            `SELECT
               thread_id,
               ${hasArchived ? "archived_at" : "NULL AS archived_at"},
               json_extract(payload_json, '$.worktreePath') AS worktree_path,
               json_extract(payload_json, '$.toolOverrides') AS tool_overrides_json
             FROM orchestration_v2_projection_threads
             WHERE project_id = ?
               AND deleted_at IS NULL
               AND json_extract(payload_json, '$.worktreePath') IS NOT NULL
             ${orderClause}`,
          )
          .all(projectId) as Array<{
          readonly thread_id?: unknown;
          readonly archived_at?: unknown;
          readonly worktree_path?: unknown;
          readonly tool_overrides_json?: unknown;
        }>;
        for (const row of rows) {
          addCandidate(row.worktree_path);
          if (typeof row.worktree_path !== "string") continue;
          const wtPath = row.worktree_path.trim();
          if (!wtPath || wtPath === workspaceRoot) continue;
          if (row.archived_at !== null && row.archived_at !== undefined) continue;
          if (typeof row.thread_id === "string" && isDelegatedOrSubagentThreadId(row.thread_id)) {
            continue;
          }
          if (Object.hasOwn(worktreeSkillOverrides, wtPath)) continue;
          const skillOverrides = parseSkillOverrides(row.tool_overrides_json);
          if (skillOverrides !== null) {
            worktreeSkillOverrides[wtPath] = skillOverrides;
          }
        }
      }

      return {
        projectId,
        workspaceRoot,
        worktreePaths: [...worktreeSet],
        worktreeSkillOverrides,
      };
    } catch (error) {
      if (error instanceof SidecarError) throw error;
      throw new SidecarError("state_unavailable", "无法读取本地 T3 项目工作区信息。", 503);
    } finally {
      db?.close();
    }
  }

  async readThreadWorktree(input: {
    readonly projectId: string;
    readonly threadId: string;
  }): Promise<ThreadWorktreeSnapshot> {
    const projectId = input.projectId.trim();
    const threadId = input.threadId.trim();
    if (!projectId || !threadId) {
      return {
        projectId,
        threadId,
        workspaceRoot: null,
        worktreePath: null,
        skillOverrides: null,
      };
    }
    if (!fs.existsSync(this.#databasePath)) {
      throw new SidecarError("state_unavailable", "未找到本地 T3 数据库。", 503);
    }

    let db: DatabaseSync | null = null;
    try {
      db = openReadOnly(this.#databasePath);
      const tables = listTableNames(db);
      if (
        !tables.has("projection_projects") ||
        !tables.has("orchestration_v2_projection_threads")
      ) {
        throw new SidecarError("state_unavailable", "本地 T3 项目或会话表不可用。", 503);
      }

      const projectRow = db
        .prepare(
          "SELECT workspace_root FROM projection_projects WHERE project_id = ? AND deleted_at IS NULL LIMIT 1",
        )
        .get(projectId) as { readonly workspace_root?: unknown } | undefined;

      const workspaceRoot =
        typeof projectRow?.workspace_root === "string" && projectRow.workspace_root.trim()
          ? projectRow.workspace_root.trim()
          : null;

      const threadRow = db
        .prepare(
          `SELECT
             json_extract(payload_json, '$.worktreePath') AS worktree_path,
             json_extract(payload_json, '$.toolOverrides') AS tool_overrides_json
           FROM orchestration_v2_projection_threads
           WHERE thread_id = ?
             AND project_id = ?
             AND deleted_at IS NULL
           LIMIT 1`,
        )
        .get(threadId, projectId) as
        | {
            readonly worktree_path?: unknown;
            readonly tool_overrides_json?: unknown;
          }
        | undefined;

      const worktreePath =
        typeof threadRow?.worktree_path === "string" && threadRow.worktree_path.trim()
          ? threadRow.worktree_path.trim()
          : null;

      return {
        projectId,
        threadId,
        workspaceRoot,
        worktreePath,
        skillOverrides: parseSkillOverrides(threadRow?.tool_overrides_json),
      };
    } catch (error) {
      if (error instanceof SidecarError) throw error;
      throw new SidecarError("state_unavailable", "无法读取本地 T3 会话工作区信息。", 503);
    } finally {
      db?.close();
    }
  }

  async readThreadWorkspaceByThreadId(input: {
    readonly threadId: string;
  }): Promise<ThreadWorkspaceRootsSnapshot> {
    const threadId = input.threadId.trim();
    if (!threadId) {
      return {
        found: false,
        threadId: "",
        projectId: null,
        workspaceRoot: null,
        worktreePath: null,
        subRepoPaths: [],
      };
    }
    if (!fs.existsSync(this.#databasePath)) {
      throw new SidecarError("state_unavailable", "未找到本地 T3 数据库。", 503);
    }

    let db: DatabaseSync | null = null;
    try {
      db = openReadOnly(this.#databasePath);
      const tables = listTableNames(db);
      let projectId: string | null = null;
      let worktreePath: string | null = null;
      let found = false;

      if (tables.has("orchestration_v2_projection_threads")) {
        const columns = listColumnNames(db, "orchestration_v2_projection_threads");
        const hasDeletedAt = columns.has("deleted_at");
        const row = db
          .prepare(
            `SELECT
               project_id,
               CASE WHEN json_valid(payload_json)
                 THEN json_extract(payload_json, '$.worktreePath')
                 ELSE NULL END AS worktree_path
             FROM orchestration_v2_projection_threads
             WHERE thread_id = ?
               ${hasDeletedAt ? "AND deleted_at IS NULL" : ""}
             LIMIT 1`,
          )
          .get(threadId) as
          | { readonly project_id?: unknown; readonly worktree_path?: unknown }
          | undefined;
        if (row !== undefined) {
          found = true;
          projectId =
            typeof row.project_id === "string" && row.project_id.trim()
              ? row.project_id.trim()
              : null;
          worktreePath =
            typeof row.worktree_path === "string" && row.worktree_path.trim()
              ? row.worktree_path.trim()
              : null;
        }
      }

      if (!found && tables.has("projection_threads")) {
        const columns = listColumnNames(db, "projection_threads");
        const hasDeletedAt = columns.has("deleted_at");
        const hasWorktreePath = columns.has("worktree_path");
        const row = db
          .prepare(
            `SELECT
               project_id,
               ${hasWorktreePath ? "worktree_path" : "NULL AS worktree_path"}
             FROM projection_threads
             WHERE thread_id = ?
               ${hasDeletedAt ? "AND deleted_at IS NULL" : ""}
             LIMIT 1`,
          )
          .get(threadId) as
          | { readonly project_id?: unknown; readonly worktree_path?: unknown }
          | undefined;
        if (row !== undefined) {
          found = true;
          projectId =
            typeof row.project_id === "string" && row.project_id.trim()
              ? row.project_id.trim()
              : null;
          worktreePath =
            typeof row.worktree_path === "string" && row.worktree_path.trim()
              ? row.worktree_path.trim()
              : null;
        }
      }

      if (!found) {
        return {
          found: false,
          threadId,
          projectId: null,
          workspaceRoot: null,
          worktreePath: null,
          subRepoPaths: [],
        };
      }

      let workspaceRoot: string | null = null;
      if (projectId && tables.has("projection_projects")) {
        const projectCols = listColumnNames(db, "projection_projects");
        const hasDeletedAt = projectCols.has("deleted_at");
        const projectRow = db
          .prepare(
            `SELECT workspace_root
             FROM projection_projects
             WHERE project_id = ?
               ${hasDeletedAt ? "AND deleted_at IS NULL" : ""}
             LIMIT 1`,
          )
          .get(projectId) as { readonly workspace_root?: unknown } | undefined;
        workspaceRoot =
          typeof projectRow?.workspace_root === "string" && projectRow.workspace_root.trim()
            ? projectRow.workspace_root.trim()
            : null;
      }

      const subRepoSet = new Set<string>();
      const addSubRepo = (candidate: unknown) => {
        if (typeof candidate !== "string") return;
        const trimmed = candidate.trim();
        if (!trimmed || trimmed === worktreePath || trimmed === workspaceRoot) return;
        subRepoSet.add(trimmed);
      };

      if (worktreePath && tables.has("task_folders")) {
        const tfCols = listColumnNames(db, "task_folders");
        const hasRealRoot = tfCols.has("real_root");
        const hasProjectPath = tfCols.has("project_path");
        const hasRepositoriesJson = tfCols.has("repositories_json");
        const whereClause = projectId && tfCols.has("project_id") ? "WHERE project_id = ?" : "";
        const rows = (
          whereClause
            ? db
                .prepare(
                  `SELECT
                     root,
                     ${hasRealRoot ? "real_root" : "NULL AS real_root"},
                     ${hasProjectPath ? "project_path" : "NULL AS project_path"},
                     ${hasRepositoriesJson ? "repositories_json" : "NULL AS repositories_json"}
                   FROM task_folders
                   ${whereClause}`,
                )
                .all(projectId)
            : db
                .prepare(
                  `SELECT
                     root,
                     ${hasRealRoot ? "real_root" : "NULL AS real_root"},
                     ${hasProjectPath ? "project_path" : "NULL AS project_path"},
                     ${hasRepositoriesJson ? "repositories_json" : "NULL AS repositories_json"}
                   FROM task_folders`,
                )
                .all()
        ) as Array<{
          readonly root?: unknown;
          readonly real_root?: unknown;
          readonly project_path?: unknown;
          readonly repositories_json?: unknown;
        }>;

        const matchesThreadWorktree = (candidate: unknown): boolean => {
          if (typeof candidate !== "string" || !candidate.trim()) return false;
          const base = candidate.trim().replace(/\/+$/u, "");
          const target = worktreePath.replace(/\/+$/u, "");
          return target === base || target.startsWith(`${base}/`) || base.startsWith(`${target}/`);
        };

        for (const row of rows) {
          const matched =
            matchesThreadWorktree(row.root) ||
            matchesThreadWorktree(row.real_root) ||
            matchesThreadWorktree(row.project_path);
          if (!matched) continue;
          addSubRepo(row.root);
          addSubRepo(row.real_root);
          addSubRepo(row.project_path);
          if (typeof row.repositories_json === "string" && row.repositories_json.trim()) {
            try {
              const parsed: unknown = JSON.parse(row.repositories_json);
              if (Array.isArray(parsed)) {
                for (const repo of parsed) {
                  if (isRecord(repo)) {
                    addSubRepo(repo.worktreePath);
                  }
                }
              }
            } catch {
              // Ignore malformed repositories_json; primary worktreePath / workspaceRoot still apply.
            }
          }
        }
      }

      return {
        found: true,
        threadId,
        projectId,
        workspaceRoot,
        worktreePath,
        subRepoPaths: [...subRepoSet],
      };
    } catch (error) {
      if (error instanceof SidecarError) throw error;
      throw new SidecarError("state_unavailable", "无法读取本地 T3 会话工作区信息。", 503);
    } finally {
      db?.close();
    }
  }
}
