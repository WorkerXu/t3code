import assert from "node:assert/strict";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { SidecarError } from "../src/errors.ts";
import { ReadOnlyRelationWorker } from "../src/state/readOnlyWorker.ts";
import {
  isT3ThreadLaunchToolName,
  ThreadLaunchRelations,
  type ThreadLaunchRelationsResult,
} from "../src/state/ThreadLaunchRelations.ts";

const NOW = Date.parse("2026-11-28T12:00:00.000Z");
const LOCAL_ENV = "env-local";

const SCHEMA = `
  CREATE TABLE orchestration_v2_projection_threads (
    thread_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    title TEXT NOT NULL,
    archived_at TEXT,
    deleted_at TEXT,
    payload_json TEXT NOT NULL
  );
  CREATE TABLE orchestration_v2_projection_turn_items (
    turn_item_id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    run_id TEXT,
    node_id TEXT,
    provider_thread_id TEXT,
    provider_turn_id TEXT,
    parent_item_id TEXT,
    ordinal INTEGER NOT NULL,
    type TEXT NOT NULL,
    status TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    inline_work_output INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX orchestration_v2_projection_turn_items_thread_type_idx
    ON orchestration_v2_projection_turn_items(thread_id, type, status);
`;

interface ThreadInput {
  readonly id: string;
  readonly parentThreadId?: string | null;
  readonly relationshipToParent?: "fork" | "subagent" | null;
  readonly forkedFromType?: string | null;
  readonly archivedAt?: string | null;
  readonly deletedAt?: string | null;
}

interface ToolInput {
  readonly id: string;
  readonly threadId: string;
  readonly status?: string;
  readonly updatedAt?: string;
  readonly toolName?: string;
  readonly output?: unknown;
  readonly input?: unknown;
  readonly payloadStatus?: string;
}

function threadPayload(input: ThreadInput): string {
  return JSON.stringify({
    lineage: {
      parentThreadId: input.parentThreadId ?? null,
      relationshipToParent: input.relationshipToParent ?? null,
      rootThreadId: input.parentThreadId ?? input.id,
    },
    forkedFrom:
      input.forkedFromType === undefined || input.forkedFromType === null
        ? null
        : { type: input.forkedFromType },
  });
}

function toolPayload(input: ToolInput): string {
  return JSON.stringify({
    type: "dynamic_tool",
    toolName: input.toolName ?? "t3-code.t3_thread_launch",
    ...(input.payloadStatus === undefined ? {} : { status: input.payloadStatus }),
    input: input.input ?? {},
    ...(input.output === undefined ? {} : { output: input.output }),
    completedAt: input.updatedAt ?? "2026-11-28T11:59:00.000Z",
  });
}

function insertThread(database: DatabaseSync, input: ThreadInput): void {
  database
    .prepare(
      `INSERT INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, archived_at, deleted_at, payload_json
      ) VALUES (?, 'project', ?, ?, ?, ?)`,
    )
    .run(
      input.id,
      input.id,
      input.archivedAt ?? null,
      input.deletedAt ?? null,
      threadPayload(input),
    );
}

function insertTool(database: DatabaseSync, input: ToolInput): void {
  database
    .prepare(
      `INSERT INTO orchestration_v2_projection_turn_items (
        turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json
      ) VALUES (?, ?, 1, 'dynamic_tool', ?, ?, ?)`,
    )
    .run(
      input.id,
      input.threadId,
      input.status ?? "completed",
      input.updatedAt ?? "2026-11-28T11:59:00.000Z",
      toolPayload(input),
    );
}

function updateTool(database: DatabaseSync, input: ToolInput): void {
  database
    .prepare(
      `UPDATE orchestration_v2_projection_turn_items
       SET status = ?, updated_at = ?, payload_json = ?
       WHERE turn_item_id = ?`,
    )
    .run(
      input.status ?? "completed",
      input.updatedAt ?? "2026-11-28T11:59:00.000Z",
      toolPayload(input),
      input.id,
    );
}

function deleteTool(database: DatabaseSync, id: string): void {
  database
    .prepare("DELETE FROM orchestration_v2_projection_turn_items WHERE turn_item_id = ?")
    .run(id);
}

function makeService(
  databasePath: string,
  overrides: Partial<ConstructorParameters<typeof ThreadLaunchRelations>[0]> = {},
): ThreadLaunchRelations {
  return new ThreadLaunchRelations({
    databasePath,
    now: () => NOW,
    ...overrides,
  });
}

async function list(
  service: ThreadLaunchRelations,
  threadId: string,
  threadEnvironmentId?: string,
): Promise<ThreadLaunchRelationsResult> {
  return service.listForThread({
    threadId,
    localEnvironmentId: LOCAL_ENV,
    ...(threadEnvironmentId !== undefined ? { threadEnvironmentId } : {}),
  });
}

async function withDatabase(
  run: (input: { readonly database: DatabaseSync; readonly databasePath: string }) => Promise<void>,
  options: { readonly schema?: boolean; readonly migrate?: boolean } = {},
): Promise<void> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "workbench-thread-launches-"));
  const databasePath = path.join(directory, "statev2.sqlite");
  const database = new DatabaseSync(databasePath);
  try {
    if (options.migrate !== false) database.exec("PRAGMA journal_mode = WAL;");
    if (options.schema !== false) database.exec(SCHEMA);
    await run({ database, databasePath });
  } finally {
    database.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
}

function deferred<T>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

test("returns direct children and their parent in both directions", async () => {
  await withDatabase(async ({ database, databasePath }) => {
    insertThread(database, { id: "parent" });
    insertThread(database, { id: "child" });
    insertTool(database, {
      id: "launch-child",
      threadId: "parent",
      output: { threadId: "child" },
    });
    const service = makeService(databasePath);
    try {
      assert.deepEqual(await list(service, "parent"), {
        threadId: "parent",
        relations: [
          {
            source: "t3_thread_launch",
            direction: "child",
            parentThreadId: "parent",
            childThreadId: "child",
            parentEnvironmentId: LOCAL_ENV,
            childEnvironmentId: LOCAL_ENV,
            launchedAt: "2026-11-28T11:59:00.000Z",
            targetArchived: false,
          },
        ],
        truncated: false,
      });
      assert.deepEqual((await list(service, "child")).relations, [
        {
          source: "t3_thread_launch",
          direction: "parent",
          parentThreadId: "parent",
          childThreadId: "child",
          parentEnvironmentId: LOCAL_ENV,
          childEnvironmentId: LOCAL_ENV,
          launchedAt: "2026-11-28T11:59:00.000Z",
          targetArchived: false,
        },
      ]);
    } finally {
      service.close();
    }
  });
});

test("an idle launch is found from the tool output without messages", async () => {
  await withDatabase(async ({ database, databasePath }) => {
    insertThread(database, { id: "parent" });
    insertThread(database, { id: "idle-child" });
    insertTool(database, {
      id: "idle-launch",
      threadId: "parent",
      output: { threadId: "idle-child" },
    });
    const service = makeService(databasePath);
    try {
      assert.equal((await list(service, "parent")).relations[0]?.childThreadId, "idle-child");
    } finally {
      service.close();
    }
  });
});

test("does not treat create_threads, t3_thread_send, or delegate_task as launches", async () => {
  await withDatabase(async ({ database, databasePath }) => {
    insertThread(database, { id: "parent" });
    insertThread(database, { id: "created" });
    insertThread(database, { id: "sent" });
    insertThread(database, {
      id: "delegated",
      parentThreadId: "parent",
      relationshipToParent: "subagent",
    });
    insertTool(database, {
      id: "create",
      threadId: "parent",
      toolName: "t3-code.create_threads",
      output: { threads: [{ threadId: "created" }] },
    });
    insertTool(database, {
      id: "send",
      threadId: "parent",
      toolName: "t3-code.t3_thread_send",
      output: { threadId: "sent" },
    });
    insertTool(database, {
      id: "delegate",
      threadId: "parent",
      toolName: "t3-code.delegate_task",
      output: { threadId: "delegated" },
    });
    insertTool(database, {
      id: "fake-launch-to-subagent",
      threadId: "parent",
      output: { threadId: "delegated" },
    });
    const service = makeService(databasePath);
    try {
      assert.deepEqual((await list(service, "parent")).relations, []);
    } finally {
      service.close();
    }
  });
});

test("recognizes only T3 Code aliases and bare launch names", () => {
  for (const name of [
    "t3_thread_launch",
    "t3-code.t3_thread_launch",
    "t3_code:t3_thread_launch",
    "t3-code/t3_thread_launch",
    "t3code · t3_thread_launch",
    "t3-code-direct.t3_thread_launch",
    "t3_code_direct.t3_thread_launch",
    "mcp__t3-code__t3_thread_launch",
    "mcp__t3_code_direct__t3_thread_launch",
    "mcp-t3-code__t3_thread_launch",
    "t3-code-thread-1_t3_thread_launch",
    "  t3-code.t3_thread_launch completed  ",
  ]) {
    assert.equal(isT3ThreadLaunchToolName(name), true, name);
  }
  for (const name of [
    null,
    "",
    "other.t3_thread_launch",
    "mcp__other__t3_thread_launch",
    "t3-code-foreign.other_t3_thread_launch",
    "t3-code.delegate_task",
    "t3-code.t3_thread_launch_extra",
  ]) {
    assert.equal(isT3ThreadLaunchToolName(name), false, String(name));
  }
});

test("skips failed and cancelled calls and every error envelope shape", async () => {
  await withDatabase(async ({ database, databasePath }) => {
    insertThread(database, { id: "parent" });
    const children = [
      "status-failed",
      "payload-failed",
      "is-error",
      "snake-error",
      "tagged-error",
      "error-object",
      "nested-error",
    ];
    for (const child of children) insertThread(database, { id: child });
    insertTool(database, {
      id: "status-failed",
      threadId: "parent",
      status: "failed",
      output: { threadId: "status-failed" },
    });
    insertTool(database, {
      id: "payload-failed",
      threadId: "parent",
      payloadStatus: "cancelled",
      output: { threadId: "payload-failed" },
    });
    insertTool(database, {
      id: "is-error",
      threadId: "parent",
      output: { threadId: "is-error", isError: true },
    });
    insertTool(database, {
      id: "snake-error",
      threadId: "parent",
      output: { threadId: "snake-error", is_error: true },
    });
    insertTool(database, {
      id: "tagged-error",
      threadId: "parent",
      output: { threadId: "tagged-error", _tag: "OrchestratorMcpFailure" },
    });
    insertTool(database, {
      id: "error-object",
      threadId: "parent",
      output: { threadId: "error-object", error: { message: "failed" } },
    });
    insertTool(database, {
      id: "nested-error",
      threadId: "parent",
      output: {
        content: [{ type: "text", text: JSON.stringify({ threadId: "nested-error", error: {} }) }],
      },
    });
    const service = makeService(databasePath);
    try {
      assert.deepEqual((await list(service, "parent")).relations, []);
    } finally {
      service.close();
    }
  });
});

test("unwraps strings, content block text, and nested text objects", async () => {
  await withDatabase(async ({ database, databasePath }) => {
    insertThread(database, { id: "parent" });
    for (const child of ["string-envelope", "block-string", "block-object"]) {
      insertThread(database, { id: child });
    }
    insertTool(database, {
      id: "string-envelope",
      threadId: "parent",
      output: JSON.stringify({ structuredContent: { threadId: "string-envelope" } }),
    });
    insertTool(database, {
      id: "block-string",
      threadId: "parent",
      output: {
        content: [{ type: "text", text: JSON.stringify({ threadId: "block-string" }) }],
      },
    });
    insertTool(database, {
      id: "block-object",
      threadId: "parent",
      output: {
        content: [
          {
            type: "text",
            text: { text: JSON.stringify({ result: { threadId: "block-object" } }) },
          },
        ],
      },
    });
    const service = makeService(databasePath);
    try {
      assert.deepEqual(
        (await list(service, "parent")).relations.map((relation) => relation.childThreadId).sort(),
        ["block-object", "block-string", "string-envelope"],
      );
    } finally {
      service.close();
    }
  });
});

test("keeps archived targets and removes deleted or non-top-level targets", async () => {
  await withDatabase(async ({ database, databasePath }) => {
    insertThread(database, { id: "parent" });
    insertThread(database, {
      id: "archived-child",
      archivedAt: "2026-11-27T00:00:00.000Z",
    });
    insertThread(database, {
      id: "deleted-child",
      deletedAt: "2026-11-27T00:00:00.000Z",
    });
    insertThread(database, {
      id: "fork-child",
      parentThreadId: "parent",
      relationshipToParent: "fork",
    });
    insertTool(database, {
      id: "archived",
      threadId: "parent",
      output: { threadId: "archived-child" },
    });
    insertTool(database, {
      id: "deleted",
      threadId: "parent",
      output: { threadId: "deleted-child" },
    });
    insertTool(database, {
      id: "fork",
      threadId: "parent",
      output: { threadId: "fork-child" },
    });
    const service = makeService(databasePath);
    try {
      const result = await list(service, "parent");
      assert.deepEqual(
        result.relations.map((relation) => [relation.childThreadId, relation.targetArchived]),
        [["archived-child", true]],
      );
    } finally {
      service.close();
    }
  });
});

test("preserves cross-environment launches in both directions and dedupes retries", async () => {
  await withDatabase(async ({ database, databasePath }) => {
    insertThread(database, { id: "parent" });
    insertThread(database, { id: "archived-parent", archivedAt: "2026-11-27T00:00:00.000Z" });
    insertThread(database, { id: "deleted-parent", deletedAt: "2026-11-27T00:00:00.000Z" });
    insertThread(database, { id: "local-child" });
    // Intentionally do NOT insert "remote-child" in local SQLite; it lives on env-remote.
    insertTool(database, {
      id: "local-1",
      threadId: "parent",
      output: { threadId: "local-child" },
    });
    insertTool(database, {
      id: "local-2",
      threadId: "parent",
      output: { threadId: "local-child" },
      updatedAt: "2026-11-28T11:58:00.000Z",
    });
    insertTool(database, {
      id: "remote-1",
      threadId: "parent",
      input: { environmentId: "env-remote" },
      output: { threadId: "remote-child" },
      updatedAt: "2026-11-28T11:57:00.000Z",
    });
    insertTool(database, {
      id: "remote-retry",
      threadId: "parent",
      input: { environmentId: "env-remote" },
      output: { threadId: "remote-child" },
      updatedAt: "2026-11-28T11:59:30.000Z",
    });
    insertTool(database, {
      id: "remote-from-archived",
      threadId: "archived-parent",
      input: { environmentId: "env-remote" },
      output: { threadId: "remote-archived-child" },
      updatedAt: "2026-11-28T11:56:00.000Z",
    });
    insertTool(database, {
      id: "remote-from-deleted",
      threadId: "deleted-parent",
      input: { environmentId: "env-remote" },
      output: { threadId: "remote-deleted-child" },
      updatedAt: "2026-11-28T11:55:00.000Z",
    });
    insertTool(database, {
      id: "remote-invalid-env",
      threadId: "parent",
      input: { environmentId: "bad\nenv" },
      output: { threadId: "ignored-child" },
    });
    const service = makeService(databasePath);
    try {
      assert.deepEqual((await list(service, "parent")).relations, [
        {
          source: "t3_thread_launch",
          direction: "child",
          parentThreadId: "parent",
          childThreadId: "local-child",
          parentEnvironmentId: LOCAL_ENV,
          childEnvironmentId: LOCAL_ENV,
          launchedAt: "2026-11-28T11:58:00.000Z",
          targetArchived: false,
        },
        {
          source: "t3_thread_launch",
          direction: "child",
          parentThreadId: "parent",
          childThreadId: "remote-child",
          parentEnvironmentId: LOCAL_ENV,
          childEnvironmentId: "env-remote",
          launchedAt: "2026-11-28T11:57:00.000Z",
          targetArchived: false,
        },
      ]);
      // Querying remote-child with threadEnvironmentId returns its local parent.
      assert.deepEqual((await list(service, "remote-child", "env-remote")).relations, [
        {
          source: "t3_thread_launch",
          direction: "parent",
          parentThreadId: "parent",
          childThreadId: "remote-child",
          parentEnvironmentId: LOCAL_ENV,
          childEnvironmentId: "env-remote",
          launchedAt: "2026-11-28T11:57:00.000Z",
          targetArchived: false,
        },
      ]);
      // Archived local parent is preserved with targetArchived: true; deleted parent is excluded.
      assert.deepEqual((await list(service, "remote-archived-child", "env-remote")).relations, [
        {
          source: "t3_thread_launch",
          direction: "parent",
          parentThreadId: "archived-parent",
          childThreadId: "remote-archived-child",
          parentEnvironmentId: LOCAL_ENV,
          childEnvironmentId: "env-remote",
          launchedAt: "2026-11-28T11:56:00.000Z",
          targetArchived: true,
        },
      ]);
      assert.deepEqual((await list(service, "remote-deleted-child", "env-remote")).relations, []);
      // Querying remote-child under the wrong environment (local or another remote) returns nothing.
      assert.deepEqual((await list(service, "remote-child")).relations, []);
      assert.deepEqual((await list(service, "remote-child", "env-other")).relations, []);

      assert.equal(
        (await list(service, "local-child")).relations[0]?.launchedAt,
        "2026-11-28T11:58:00.000Z",
      );
      deleteTool(database, "local-2");
      assert.equal(
        (await list(service, "parent")).relations.find((r) => r.childThreadId === "local-child")
          ?.launchedAt,
        "2026-11-28T11:59:00.000Z",
      );
      deleteTool(database, "local-1");
      assert.deepEqual((await list(service, "local-child")).relations, []);
    } finally {
      service.close();
    }
  });
});

test("refreshes new rows and same-row pending output after commits", async () => {
  await withDatabase(async ({ database, databasePath }) => {
    insertThread(database, { id: "parent" });
    insertThread(database, { id: "first-child" });
    insertThread(database, { id: "late-child" });
    insertTool(database, {
      id: "first",
      threadId: "parent",
      output: { threadId: "first-child" },
      updatedAt: "2026-11-28T11:58:00.000Z",
    });
    const service = makeService(databasePath, { chunkSize: 2 });
    try {
      assert.equal((await list(service, "parent")).relations.length, 1);

      insertTool(database, {
        id: "late",
        threadId: "parent",
        status: "running",
      });
      assert.equal((await list(service, "parent")).relations.length, 1);

      updateTool(database, {
        id: "late",
        threadId: "parent",
        status: "completed",
        output: { threadId: "late-child" },
      });
      assert.deepEqual(
        (await list(service, "parent")).relations.map((relation) => relation.childThreadId),
        ["late-child", "first-child"],
      );
    } finally {
      service.close();
    }
  });
});

test("cleans a pending row when it disappears", async () => {
  await withDatabase(async ({ database, databasePath }) => {
    insertThread(database, { id: "parent" });
    insertTool(database, {
      id: "transient",
      threadId: "parent",
      status: "running",
    });
    const service = makeService(databasePath);
    try {
      assert.deepEqual((await list(service, "parent")).relations, []);
      deleteTool(database, "transient");
      assert.deepEqual((await list(service, "parent")).relations, []);
    } finally {
      service.close();
    }
  });
});

test("allows a recently completed long-running launch to receive its late output", async () => {
  await withDatabase(async ({ database, databasePath }) => {
    let now = NOW;
    const reader = makeService(databasePath, { now: () => now });
    const tool = { id: "late-output", threadId: "parent" };
    try {
      for (const id of ["parent", "child"]) insertThread(database, { id });
      insertTool(database, { ...tool, status: "running" });
      await list(reader, "parent");
      now += 60 * 60 * 1000;
      const updatedAt = new Date(now).toISOString();
      updateTool(database, { ...tool, updatedAt });
      assert.deepEqual((await list(reader, "parent")).relations, []);
      updateTool(database, { ...tool, updatedAt, output: { threadId: "child" } });
      assert.equal((await list(reader, "child")).relations[0]?.parentThreadId, "parent");
    } finally {
      reader.close();
    }
  });
});

test("serializes concurrent refreshes with one scan", async () => {
  await withDatabase(async ({ database, databasePath }) => {
    insertThread(database, { id: "parent" });
    insertThread(database, { id: "child" });
    insertTool(database, {
      id: "launch",
      threadId: "parent",
      output: { threadId: "child" },
    });
    insertTool(database, {
      id: "noise-1",
      threadId: "parent",
      toolName: "t3-code.t3_thread_read",
    });
    insertTool(database, {
      id: "noise-2",
      threadId: "parent",
      toolName: "t3-code.t3_thread_read",
    });
    const entered = deferred<void>();
    const release = deferred<void>();
    let yields = 0;
    const service = makeService(databasePath, {
      chunkSize: 1,
      yieldBetweenChunks: async () => {
        yields += 1;
        if (yields === 1) {
          entered.resolve();
          await release.promise;
        }
      },
    });
    try {
      const first = list(service, "parent");
      await entered.promise;
      const second = list(service, "parent");
      release.resolve();
      const [left, right] = await Promise.all([first, second]);
      assert.deepEqual(left, right);
      assert.equal(yields, 2);
    } finally {
      service.close();
    }
  });
});

test("reopens when the database file is replaced", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "workbench-thread-replace-"));
  const databasePath = path.join(directory, "statev2.sqlite");
  const first = new DatabaseSync(databasePath);
  let service: ThreadLaunchRelations | null = null;
  try {
    first.exec("PRAGMA journal_mode = WAL;");
    first.exec(SCHEMA);
    insertThread(first, { id: "parent-1" });
    insertThread(first, { id: "child-1" });
    insertTool(first, {
      id: "launch-1",
      threadId: "parent-1",
      output: { threadId: "child-1" },
    });
    service = makeService(databasePath);
    assert.equal((await list(service, "parent-1")).relations[0]?.childThreadId, "child-1");
    first.close();

    await fs.rename(databasePath, `${databasePath}.old`);
    await fs.rm(`${databasePath}-wal`, { force: true });
    await fs.rm(`${databasePath}-shm`, { force: true });
    const second = new DatabaseSync(databasePath);
    try {
      second.exec("PRAGMA journal_mode = WAL;");
      second.exec(SCHEMA);
      insertThread(second, { id: "parent-2" });
      insertThread(second, { id: "child-2" });
      insertTool(second, {
        id: "launch-2",
        threadId: "parent-2",
        output: { threadId: "child-2" },
      });
      assert.equal((await list(service, "parent-2")).relations[0]?.childThreadId, "child-2");
    } finally {
      second.close();
    }
  } finally {
    service?.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("does not modify the database or WAL while reading", async () => {
  await withDatabase(async ({ database, databasePath }) => {
    insertThread(database, { id: "parent" });
    insertThread(database, { id: "child" });
    insertTool(database, {
      id: "launch",
      threadId: "parent",
      output: { threadId: "child" },
    });
    database.exec("PRAGMA wal_checkpoint(PASSIVE);");
    const hash = async (file: string) => {
      try {
        return crypto
          .createHash("sha256")
          .update(await fs.readFile(file))
          .digest("hex");
      } catch {
        return null;
      }
    };
    const before = {
      database: await hash(databasePath),
      wal: await hash(`${databasePath}-wal`),
    };
    const service = makeService(databasePath);
    try {
      assert.equal((await list(service, "parent")).relations.length, 1);
    } finally {
      service.close();
    }
    assert.deepEqual(
      {
        database: await hash(databasePath),
        wal: await hash(`${databasePath}-wal`),
      },
      before,
    );
  });
});

test("maps missing files and schemas to stable sidecar errors", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "workbench-thread-missing-"));
  const missingService = makeService(path.join(directory, "missing.sqlite"));
  try {
    await assert.rejects(
      () => list(missingService, "parent"),
      (error) =>
        error instanceof SidecarError && error.status === 503 && error.code === "state_unavailable",
    );
  } finally {
    missingService.close();
  }
  await withDatabase(
    async ({ database, databasePath }) => {
      database.exec("CREATE TABLE unrelated(id INTEGER)");
      const service = makeService(databasePath);
      try {
        await assert.rejects(
          () => list(service, "parent"),
          (error) =>
            error instanceof SidecarError &&
            error.status === 503 &&
            error.code === "schema_unavailable",
        );
      } finally {
        service.close();
      }
    },
    { schema: false },
  );
  await fs.rm(directory, { recursive: true, force: true });
});

test("refuses a WAL database whose shared-memory file is missing", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "workbench-thread-wal-"));
  const databasePath = path.join(directory, "statev2.sqlite");
  const database = new DatabaseSync(databasePath);
  try {
    database.exec(SCHEMA);
    database.exec("PRAGMA journal_mode = WAL;");
    database.close();
    await fs.writeFile(`${databasePath}-wal`, Buffer.alloc(0));
    await fs.rm(`${databasePath}-shm`, { force: true });
    const service = makeService(databasePath);
    try {
      await assert.rejects(
        () => list(service, "parent"),
        (error) =>
          error instanceof SidecarError &&
          error.status === 503 &&
          error.code === "state_unavailable",
      );
    } finally {
      service.close();
    }
  } finally {
    try {
      database.close();
    } catch {
      // Already closed in the success path.
    }
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("caps relations at 100 and reports truncation", async () => {
  await withDatabase(async ({ database, databasePath }) => {
    insertThread(database, { id: "parent" });
    for (let index = 0; index < 105; index += 1) {
      const child = `child-${String(index)}`;
      insertThread(database, { id: child });
      insertTool(database, {
        id: `launch-${String(index)}`,
        threadId: "parent",
        output: { threadId: child },
        updatedAt: new Date(NOW - index * 1_000).toISOString(),
      });
    }
    const service = makeService(databasePath, { maxRelations: 100 });
    try {
      const result = await list(service, "parent");
      assert.equal(result.relations.length, 100);
      assert.equal(result.truncated, true);
      assert.equal(result.relations[0]?.childThreadId, "child-0");
      database.exec(
        "UPDATE orchestration_v2_projection_threads SET deleted_at='deleted' WHERE thread_id IN ('child-0','child-1','child-2','child-3','child-4')",
      );
      const remaining = await list(service, "parent");
      assert.equal(remaining.relations.length, 100);
      assert.equal(remaining.truncated, false);
    } finally {
      service.close();
    }
  });
});

test("reads a live WAL in a read-only mount and cannot create companions when the writer is gone", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "synthetic-readonly-worker-"));
  const databasePath = path.join(directory, "statev2.sqlite");
  const query = { threadId: "parent", localEnvironmentId: LOCAL_ENV };
  const reader = new ReadOnlyRelationWorker(databasePath);
  const writer = new DatabaseSync(databasePath);
  try {
    writer.exec("PRAGMA journal_mode=WAL;");
    writer.exec(SCHEMA);
    insertThread(writer, { id: "parent" });
    insertThread(writer, { id: "child" });
    insertTool(writer, { id: "proof", threadId: "parent", output: { threadId: "child" } });
    insertTool(writer, {
      id: "proof-remote",
      threadId: "parent",
      input: { environmentId: "env-colab" },
      output: { threadId: "remote-child" },
    });
    const before = await fs.readFile(`${databasePath}-shm`);
    if (spawnSync("bwrap", ["--ro-bind", "/", "/", "--", "true"]).status === 0) {
      assert.equal((await reader.listForThread(query)).relations[0]?.childThreadId, "child");
      assert.deepEqual(
        (
          await reader.listForThread({
            threadId: "remote-child",
            localEnvironmentId: LOCAL_ENV,
            threadEnvironmentId: "env-colab",
          })
        ).relations.map((relation) => [
          relation.direction,
          relation.parentEnvironmentId,
          relation.parentThreadId,
          relation.childEnvironmentId,
        ]),
        [["parent", LOCAL_ENV, "parent", "env-colab"]],
      );
    } else {
      await assert.rejects(
        reader.listForThread(query),
        (error) => error instanceof SidecarError && error.code === "state_unavailable",
      );
    }
    assert.deepEqual(await fs.readFile(`${databasePath}-shm`), before);
  } finally {
    await reader.close();
    writer.close();
  }
  const cold = new ReadOnlyRelationWorker(databasePath);
  try {
    assert.deepEqual(await fs.readdir(directory), ["statev2.sqlite"]);
    await assert.rejects(
      cold.listForThread(query),
      (error) => error instanceof SidecarError && error.code === "state_unavailable",
    );
    assert.deepEqual(await fs.readdir(directory), ["statev2.sqlite"]);
  } finally {
    await cold.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("recovers from an interrupted incremental window without retaining partial edges", async () => {
  await withDatabase(async ({ database, databasePath }) => {
    let fail = false;
    const service = makeService(databasePath, {
      chunkSize: 1,
      yieldBetweenChunks: async () => {
        if (fail) throw new Error("synthetic interrupted scan");
      },
    });
    try {
      for (const id of ["parent", "child"]) insertThread(database, { id });
      assert.deepEqual((await list(service, "parent")).relations, []);
      insertTool(database, { id: "transient", threadId: "parent", output: { threadId: "child" } });
      insertTool(database, { id: "noise", threadId: "parent", toolName: "other" });
      fail = true;
      await assert.rejects(
        list(service, "parent"),
        (error) => error instanceof SidecarError && error.status === 503,
      );
      deleteTool(database, "transient");
      fail = false;
      assert.deepEqual((await list(service, "parent")).relations, []);
    } finally {
      service.close();
    }
  });
});

test("maps an exclusive writer lock to a recoverable state_busy", async () => {
  await withDatabase(
    async ({ database, databasePath }) => {
      const reader = makeService(databasePath);
      try {
        database.exec("BEGIN EXCLUSIVE;");
        await assert.rejects(
          list(reader, "parent"),
          (error) => error instanceof SidecarError && error.code === "state_busy",
        );
        database.exec("ROLLBACK;");
        assert.deepEqual((await list(reader, "parent")).relations, []);
      } finally {
        reader.close();
      }
    },
    { migrate: false },
  );
});
