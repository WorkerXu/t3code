import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

import { SidecarError } from "../errors.ts";

export interface ProjectWorkspacesSnapshot {
  readonly projectId: string;
  readonly workspaceRoot: string | null;
  readonly worktreePaths: readonly string[];
}

export interface ProjectWorkspacesReaderLike {
  readProjectWorkspaces(input: { readonly projectId: string }): Promise<ProjectWorkspacesSnapshot>;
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
      return { projectId: "", workspaceRoot: null, worktreePaths: [] };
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
        return { projectId, workspaceRoot: null, worktreePaths: [] };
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

      if (tables.has("orchestration_v2_projection_threads")) {
        const rows = db
          .prepare(
            `SELECT DISTINCT json_extract(payload_json, '$.worktreePath') AS worktree_path
             FROM orchestration_v2_projection_threads
             WHERE project_id = ?
               AND deleted_at IS NULL
               AND json_extract(payload_json, '$.worktreePath') IS NOT NULL`,
          )
          .all(projectId) as Array<{ readonly worktree_path?: unknown }>;
        for (const row of rows) {
          addCandidate(row.worktree_path);
        }
      }

      return {
        projectId,
        workspaceRoot,
        worktreePaths: [...worktreeSet],
      };
    } catch (error) {
      if (error instanceof SidecarError) throw error;
      throw new SidecarError("state_unavailable", "无法读取本地 T3 项目工作区信息。", 503);
    } finally {
      db?.close();
    }
  }
}
