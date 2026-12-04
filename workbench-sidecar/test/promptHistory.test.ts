import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";

import { LocalEnvironmentResolver, SessionAuthenticator } from "../src/auth.ts";
import type { SidecarConfig } from "../src/config.ts";
import {
  cleanPromptText,
  extractHumanMessageText,
  extractPromptEntries,
  looksLikeStacktraceOrLogLine,
  normalizePromptHistoryKey,
  splitLineIntoClauses,
} from "../src/prompt-history/cleaner.ts";
import { PromptHistoryService } from "../src/prompt-history/service.ts";
import type { PromptHistoryIndexData } from "../src/prompt-history/types.ts";
import { createServer } from "../src/server.ts";
import type { Installer } from "../src/skills/installer.ts";
import type { SkillsShService } from "../src/skills/skills-sh.ts";

const SCHEMA = `
  CREATE TABLE orchestration_v2_projection_threads (
    thread_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    title TEXT NOT NULL,
    payload_json TEXT NOT NULL
  );
  CREATE TABLE orchestration_v2_projection_messages (
    message_id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    run_id TEXT,
    node_id TEXT,
    role TEXT NOT NULL,
    streaming INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    payload_json TEXT NOT NULL
  );
`;

async function makeTempDir(prefix = "wb-prompt-history-"): Promise<{
  readonly path: string;
  readonly cleanup: () => Promise<void>;
}> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  return {
    path: dir,
    cleanup: () => fs.rm(dir, { recursive: true, force: true }),
  };
}

function createTempDb(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  db.exec(SCHEMA);
  return db;
}

function insertThread(db: DatabaseSync, threadId: string, projectId: string): void {
  db.prepare(
    `INSERT OR REPLACE INTO orchestration_v2_projection_threads
     (thread_id, project_id, title, payload_json) VALUES (?, ?, ?, '{}')`,
  ).run(threadId, projectId, threadId);
}

function insertMessage(
  db: DatabaseSync,
  input: {
    readonly messageId: string;
    readonly threadId: string;
    readonly role?: string;
    readonly createdAt?: string;
    readonly payload: Record<string, unknown>;
  },
): void {
  const createdAt = input.createdAt ?? "2026-12-03T10:00:00.000Z";
  db.prepare(
    `INSERT INTO orchestration_v2_projection_messages
     (message_id, thread_id, role, streaming, created_at, updated_at, payload_json)
     VALUES (?, ?, ?, 0, ?, ?, ?)`,
  ).run(
    input.messageId,
    input.threadId,
    input.role ?? "user",
    createdAt,
    createdAt,
    JSON.stringify(input.payload),
  );
}

function listen(server: http.Server): Promise<{ origin: string; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("Unexpected server address"));
        return;
      }
      resolve({
        origin: `http://127.0.0.1:${String(address.port)}`,
        close: () =>
          new Promise<void>((res, rej) => server.close((err) => (err ? rej(err) : res()))),
      });
    });
  });
}

describe("prompt-history cleaner & clause splitter", () => {
  it("filters strictly to human-authored user messages", () => {
    assert.equal(
      extractHumanMessageText({ role: "user", payload: { text: "帮我检查构建错误" } }),
      "帮我检查构建错误",
    );
    assert.equal(
      extractHumanMessageText({
        role: "user",
        payload: { text: "帮我检查构建错误", createdBy: "user" },
      }),
      "帮我检查构建错误",
    );
    assert.equal(
      extractHumanMessageText({ role: "assistant", payload: { text: "回复内容" } }),
      null,
    );
    assert.equal(
      extractHumanMessageText({
        role: "user",
        payload: { text: "agent injected", createdBy: "agent" },
      }),
      null,
    );
    assert.equal(
      extractHumanMessageText({
        role: "user",
        payload: { text: "scheduled run", scheduledTaskId: "task-1" },
      }),
      null,
    );
    assert.equal(
      extractHumanMessageText({
        role: "user",
        payload: { text: "guest message", context: { guest: { name: "Bob", text: "hi" } } },
      }),
      null,
    );
    assert.equal(
      extractHumanMessageText({
        role: "user",
        payload: { text: "[Triggered by schedule task: nightly]\n\nrun checks" },
      }),
      null,
    );
    assert.equal(
      extractHumanMessageText({
        role: "user",
        messageId: "scheduled-task-message:task-1:123:scheduled",
        payload: { text: "nightly job" },
      }),
      null,
    );
  });

  it("cleans Ultrathink prefix, trailing context blocks, inline context refs, and excludes boilerplate", () => {
    const withUltrathinkAndContexts = [
      "Ultrathink:\n帮我排查 @terminal-1:1-5 的报错 [app.ts](t3-context://v1/file/file_123) [Assistant quote](t3-citation://v1/e/t/m?text=abc&start=0&end=3&prefix=&suffix=) @context:mem_1 [[ref-tag]]",
      "<terminal_context>",
      "- Terminal 1 lines 1-5:",
      "Error: boom",
      "</terminal_context>",
      '<review_comment file="a.ts">fix this</review_comment>',
    ].join("\n");
    assert.equal(cleanPromptText(withUltrathinkAndContexts), "帮我排查 的报错");

    assert.equal(
      cleanPromptText(
        "检查页面样式\n<element_context>\n- div.hero:\n<div></div>\n</element_context>\n<preview_annotation>\nPage: home\n</preview_annotation>",
      ),
      "检查页面样式",
    );
    assert.equal(
      cleanPromptText(
        "Ultrathink:\n[User attached one or more files without additional text. Respond using the conversation context and the attached files.]",
      ),
      "",
    );
    assert.equal(cleanPromptText("PLEASE IMPLEMENT THIS PLAN:\n# Step 1\nDo X"), "");
    assert.equal(cleanPromptText("/model gpt-5"), "");
    assert.equal(
      cleanPromptText("  修复   多个   空格  \r\n\r\n\r\n  第二行  "),
      "修复 多个 空格\n\n第二行",
    );
  });

  it("splits clauses on Chinese & English delimiters without breaking decimals, URLs, or filenames", () => {
    assert.deepEqual(splitLineIntoClauses("检查 api.ts 和 0.1.13，实现时注意说明书问题！"), [
      "检查 api.ts 和 0.1.13",
      "实现时注意说明书问题",
    ]);
    assert.deepEqual(
      splitLineIntoClauses(
        "Check https://example.com/a.b?x=1,2 and api.ts, then verify 0.1.13. Run tests?",
      ),
      ["Check https://example.com/a.b?x=1,2 and api.ts", "then verify 0.1.13", "Run tests"],
    );
  });

  it("extracts full + clause + suffix entries while excluding short noise, duplicate clauses, long dumps, code fences, and stacktraces", () => {
    // Short noisy prompts (< 4 chars) are excluded
    assert.deepEqual(extractPromptEntries("好的"), { full: null, clauses: [], suffixes: [] });
    assert.deepEqual(extractPromptEntries("继续"), { full: null, clauses: [], suffixes: [] });
    assert.deepEqual(extractPromptEntries("好的。"), { full: null, clauses: [], suffixes: [] });

    // Single-sentence prompt should NOT duplicate itself as a clause or suffix
    assert.deepEqual(extractPromptEntries("实现时注意说明书问题。"), {
      full: "实现时注意说明书问题。",
      clauses: [],
      suffixes: [],
    });

    // Multi-clause prompt extracts full, distinct clauses, and trailing multi-clause suffix (skipping suffix identical to full)
    assert.deepEqual(extractPromptEntries("先排查构建报错，实现时注意说明书问题，最后跑完整测试"), {
      full: "先排查构建报错，实现时注意说明书问题，最后跑完整测试",
      clauses: ["先排查构建报错", "实现时注意说明书问题", "最后跑完整测试"],
      suffixes: ["实现时注意说明书问题，最后跑完整测试"],
    });

    // Prompts with code fences or stacktraces skip full and skip code/stack lines for clauses
    const withStacktrace = [
      "帮我看看为什么启动失败",
      "TypeError: Cannot read properties of undefined (reading 'foo')",
      "    at startServer (/app/src/server.ts:42:10)",
      "```ts",
      "const broken = obj.foo;",
      "```",
      "修复后补齐单测",
    ].join("\n");
    assert.deepEqual(extractPromptEntries(withStacktrace), {
      full: null,
      clauses: ["帮我看看为什么启动失败", "修复后补齐单测"],
      suffixes: [],
    });

    // Prompts > 280 chars or > 5 lines skip full
    const sixLines = [
      "第一条规范说明",
      "第二条规范说明",
      "第三条规范说明",
      "第四条规范说明",
      "第五条规范说明",
      "第六条规范说明",
    ].join("\n");
    const extractedSix = extractPromptEntries(sixLines);
    assert.equal(extractedSix.full, null);
    assert.equal(extractedSix.clauses.length, 6);
    assert.deepEqual(extractedSix.suffixes, []);

    const longOneLine = `${"实现时注意接口兼容性，".repeat(30)}`;
    const extractedLong = extractPromptEntries(longOneLine);
    assert.equal(extractedLong.full, null);
    assert.deepEqual(extractedLong.clauses, ["实现时注意接口兼容性"]);
    assert.deepEqual(extractedLong.suffixes, [
      "实现时注意接口兼容性，实现时注意接口兼容性",
      "实现时注意接口兼容性，实现时注意接口兼容性，实现时注意接口兼容性",
    ]);
  });

  it("normalizes CJK/ASCII spacing and punctuation deterministically and extracts 2- and 3-clause suffixes preserving original delimiters", () => {
    assert.equal(
      normalizePromptHistoryKey("派发 high 子代理，做完回收工作树"),
      normalizePromptHistoryKey("派发high子代理, 做完回收工作树"),
    );
    assert.equal(
      normalizePromptHistoryKey("检查  API  和  v2 版本！是否需要重启？"),
      normalizePromptHistoryKey("检查API和v2版本! 是否需要重启?"),
    );
    // Spaces between ASCII words remain intact
    assert.notEqual(
      normalizePromptHistoryKey("run full build"),
      normalizePromptHistoryKey("runfullbuild"),
    );

    const fourClauses = "先修登录报错，再补齐单测, 派发 high 子代理实现; 做完回收工作树。";
    const extracted = extractPromptEntries(fourClauses);
    assert.equal(extracted.full, fourClauses);
    assert.deepEqual(extracted.suffixes, [
      "派发 high 子代理实现; 做完回收工作树",
      "再补齐单测, 派发 high 子代理实现; 做完回收工作树",
    ]);

    // Suffix longer than 120 chars is skipped while shorter 2-clause tail is kept
    const longMiddle = "这是一段非常长非常长的中间需求描述内容".repeat(7);
    const withLongTail = `开头，${longMiddle}，派发 high 子代理，做完回收工作树`;
    const longTailExtracted = extractPromptEntries(withLongTail);
    assert.deepEqual(longTailExtracted.suffixes, ["派发 high 子代理，做完回收工作树"]);
  });

  it("filters pasted chat-log lines with optional bullet prefixes while keeping normal date/time questions", () => {
    const chatLogLines = [
      "- 2026-11-18 18:06 徐涛：@许涛 帮我看看发布脚本",
      "• 2026-11-18 18:06:15 张三: 帮忙查一下线上接口",
      "* 18:06 李四：收到，马上排查",
      "18:06:30 Alice Wang: please check the logs",
      "2026-11-18 18:06 徐涛：@许涛 帮我整理，顺便发给我",
      "- [18:06] 王五(产品)：确认一下验收时间",
      "- 2026-11-18 18:06:00 INFO worker started",
    ];
    for (const line of chatLogLines) {
      assert.equal(looksLikeStacktraceOrLogLine(line), true, `should filter chat log: ${line}`);
      assert.deepEqual(extractPromptEntries(line), { full: null, clauses: [], suffixes: [] });
    }

    // Mixed prompt containing user instruction + pasted chat-log lines: keep only user instruction clause
    const mixed = [
      "帮我根据下面聊天记录梳理待办",
      "- 2026-11-18 18:06 徐涛：@许涛 帮我看看发布脚本，顺便核对版本",
      "• 2026-11-18 18:07 李四：好的我马上查",
    ].join("\n");
    assert.deepEqual(extractPromptEntries(mixed), {
      full: null,
      clauses: ["帮我根据下面聊天记录梳理待办"],
      suffixes: [],
    });

    // Normal user prompts mentioning dates or times must NOT be filtered
    const normalPrompts = [
      "帮我查一下 2026-11-18 的部署日志",
      "- 帮我查一下 2026-11-18 的部署日志",
      "18:06 之后帮我查一下接口超时原因",
      "2026-11-18 的部署日志帮我查一下",
    ];
    for (const prompt of normalPrompts) {
      assert.equal(looksLikeStacktraceOrLogLine(prompt), false, `must not filter: ${prompt}`);
      assert.equal(extractPromptEntries(prompt).full, prompt);
    }
  });
});

describe("PromptHistoryService SQLite scanning & caching", () => {
  it("returns empty index gracefully when database file or table does not exist", async () => {
    const tmp = await makeTempDir();
    try {
      const missingPath = path.join(tmp.path, "nonexistent.sqlite");
      const service = new PromptHistoryService({
        databasePath: missingPath,
        now: () => Date.parse("2026-12-03T12:00:00.000Z"),
      });

      const empty = await service.getIndex();
      assert.deepEqual(empty.entries, []);
      assert.equal(empty.revision, 1);
      // Must never create the missing DB file (strictly read-only).
      await assert.rejects(() => fs.access(missingPath));

      // Create an empty DB without orchestration tables
      const emptyDbPath = path.join(tmp.path, "empty.sqlite");
      const emptyDb = new DatabaseSync(emptyDbPath);
      emptyDb.exec("CREATE TABLE unrelated (id INTEGER PRIMARY KEY)");
      emptyDb.close();

      const serviceNoTable = new PromptHistoryService({ databasePath: emptyDbPath });
      const noTableIndex = await serviceNoTable.getIndex();
      assert.deepEqual(noTableIndex.entries, []);
    } finally {
      await tmp.cleanup();
    }
  });

  it("deduplicates case-insensitively, accumulates count/lastUsedAt/projectIds, bounds size, and scans incrementally", async () => {
    const tmp = await makeTempDir();
    try {
      const dbPath = path.join(tmp.path, "statev2.sqlite");
      const db = createTempDb(dbPath);
      const nowMs = Date.parse("2026-12-03T12:00:00.000Z");

      // Insert 12 distinct projects to test projectIds bound (max 10)
      for (let i = 1; i <= 12; i += 1) {
        insertThread(db, `t-${i}`, `proj-${i}`);
      }

      // Same English prompt repeated with different casing across 12 projects
      for (let i = 1; i <= 12; i += 1) {
        insertMessage(db, {
          messageId: `m-repeat-${i}`,
          threadId: `t-${i}`,
          createdAt: `2026-12-03T10:${String(i).padStart(2, "0")}:00.000Z`,
          payload: { text: i === 12 ? "Run Full Build Check" : "run full build check" },
        });
      }

      // Non-human messages must be excluded
      insertMessage(db, {
        messageId: "m-agent",
        threadId: "t-1",
        payload: { text: "Agent automated prompt text", createdBy: "agent" },
      });
      insertMessage(db, {
        messageId: "m-sched",
        threadId: "t-1",
        payload: { text: "Scheduled task prompt text", scheduledTaskId: "sched-1" },
      });
      insertMessage(db, {
        messageId: "m-guest",
        threadId: "t-1",
        payload: { text: "Guest prompt text", context: { guest: { name: "G", text: "hi" } } },
      });
      insertMessage(db, {
        messageId: "m-assistant",
        threadId: "t-1",
        role: "assistant",
        payload: { text: "Assistant response text" },
      });

      // Multi-clause Chinese prompt
      insertMessage(db, {
        messageId: "m-cn-1",
        threadId: "t-2",
        createdAt: "2026-12-03T11:30:00.000Z",
        payload: { text: "先排查 sidecar 接口，实现时注意说明书问题" },
      });
      db.close();

      const service = new PromptHistoryService({
        databasePath: dbPath,
        maxFullEntries: 2,
        maxClauseEntries: 2,
        now: () => nowMs,
      });

      const first = await service.getIndex();
      assert.equal(first.revision, 1);

      const repeated = first.entries.find(
        (entry) => entry.text.toLowerCase() === "run full build check",
      );
      assert.ok(repeated);
      assert.equal(repeated.text, "Run Full Build Check"); // keeps latest original casing
      assert.equal(repeated.kind, "full");
      assert.equal(repeated.count, 12);
      assert.equal(repeated.lastUsedAt, "2026-12-03T10:12:00.000Z");
      assert.equal(repeated.projectIds.length, 10); // bounded to 10 distinct projects
      assert.equal(repeated.projectIds[0], "proj-12");

      // Excluded non-human prompts never appear
      assert.equal(
        first.entries.some(
          (e) =>
            e.text.includes("Agent automated") ||
            e.text.includes("Scheduled task") ||
            e.text.includes("Guest prompt") ||
            e.text.includes("Assistant response"),
        ),
        false,
      );

      // Clauses extracted from Chinese prompt
      assert.ok(
        first.entries.some((e) => e.kind === "clause" && e.text === "实现时注意说明书问题"),
      );

      // Second read with no DB changes returns cached revision without rescanning
      const cached = await service.getIndex();
      assert.equal(cached.revision, first.revision);

      // Append a new row -> incremental rowid scan picks it up and bumps revision
      const dbAppend = new DatabaseSync(dbPath);
      insertMessage(dbAppend, {
        messageId: "m-new-1",
        threadId: "t-1",
        createdAt: "2026-12-03T11:55:00.000Z",
        payload: { text: "只修改前端自定义目录" },
      });
      dbAppend.close();

      const updated = await service.getIndex();
      assert.equal(updated.revision, first.revision + 1);
      // Bounded to maxFullEntries=2: highest frecency full entries win
      const fullEntries = updated.entries.filter((e) => e.kind === "full");
      assert.equal(fullEntries.length, 2);

      // Replace DB file with a brand new file (different inode) -> resets cache cleanly
      const replacementPath = path.join(tmp.path, "replacement.sqlite");
      const dbNew = createTempDb(replacementPath);
      insertThread(dbNew, "t-fresh", "proj-fresh");
      insertMessage(dbNew, {
        messageId: "m-fresh-1",
        threadId: "t-fresh",
        createdAt: "2026-12-03T11:59:00.000Z",
        payload: { text: "全新数据库中的唯一提示词" },
      });
      dbNew.close();
      await fs.rename(replacementPath, dbPath);

      const afterReplace = await service.getIndex();
      assert.equal(afterReplace.entries.length, 1);
      assert.equal(afterReplace.entries[0]?.text, "全新数据库中的唯一提示词");
      assert.deepEqual(afterReplace.entries[0]?.projectIds, ["proj-fresh"]);
    } finally {
      await tmp.cleanup();
    }
  });

  it("filters one-off suffixes, indexes suffixes with count >= 2, and merges CJK/ASCII spacing & punctuation variants keeping latest natural text", async () => {
    const tmp = await makeTempDir();
    try {
      const dbPath = path.join(tmp.path, "statev2.sqlite");
      const db = createTempDb(dbPath);
      const nowMs = Date.parse("2026-12-03T12:00:00.000Z");

      insertThread(db, "t-1", "proj-1");
      insertMessage(db, {
        messageId: "m-1",
        threadId: "t-1",
        createdAt: "2026-12-03T10:00:00.000Z",
        payload: { text: "实现需求A，派发high子代理实现, 做完回收工作树" },
      });
      insertMessage(db, {
        messageId: "m-2",
        threadId: "t-1",
        createdAt: "2026-12-03T11:00:00.000Z",
        payload: { text: "实现需求B，派发 high 子代理实现，做完回收工作树" },
      });
      insertMessage(db, {
        messageId: "m-3",
        threadId: "t-1",
        createdAt: "2026-12-03T11:30:00.000Z",
        payload: { text: "一次性需求C，临时检查一下脚本，别改配置" },
      });
      db.close();

      const service = new PromptHistoryService({
        databasePath: dbPath,
        now: () => nowMs,
      });

      const snapshot = await service.getIndex();

      // Repeated suffix merged across CJK/ASCII space & punctuation differences, keeping latest wording
      const repeatedSuffix = snapshot.entries.find(
        (e) =>
          e.kind === "suffix" &&
          normalizePromptHistoryKey(e.text) ===
            normalizePromptHistoryKey("派发high子代理实现,做完回收工作树"),
      );
      assert.ok(repeatedSuffix);
      assert.equal(repeatedSuffix.text, "派发 high 子代理实现，做完回收工作树");
      assert.equal(repeatedSuffix.count, 2);
      assert.equal(repeatedSuffix.lastUsedAt, "2026-12-03T11:00:00.000Z");

      // Clauses also merge across CJK/ASCII space variants and keep latest wording
      const repeatedClause = snapshot.entries.find(
        (e) =>
          e.kind === "clause" &&
          normalizePromptHistoryKey(e.text) === normalizePromptHistoryKey("派发high子代理实现"),
      );
      assert.ok(repeatedClause);
      assert.equal(repeatedClause.text, "派发 high 子代理实现");
      assert.equal(repeatedClause.count, 2);

      // Single-occurrence suffix must be filtered out of snapshot
      assert.equal(
        snapshot.entries.some((e) => e.kind === "suffix" && e.text.includes("临时检查一下脚本")),
        false,
      );
    } finally {
      await tmp.cleanup();
    }
  });
});

describe("GET /api/workbench/prompt-history/index HTTP route", () => {
  it("enforces session auth, local environment check, GET method, and returns index payload", async () => {
    const tmp = await makeTempDir();
    const dbPath = path.join(tmp.path, "statev2.sqlite");
    const db = createTempDb(dbPath);
    insertThread(db, "t-1", "proj-1");
    insertMessage(db, {
      messageId: "m-1",
      threadId: "t-1",
      createdAt: "2026-12-03T11:00:00.000Z",
      payload: { text: "帮我检查一下打包产物，注意不要重启服务" },
    });
    db.close();

    const t3Mock = http.createServer((req, res) => {
      if (req.url === "/.well-known/t3/environment") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ environmentId: "env-local" }));
        return;
      }
      if (req.url === "/api/auth/session") {
        res.writeHead(200, { "content-type": "application/json" });
        const cookie = req.headers.cookie ?? "";
        if (cookie.includes("role=readonly")) {
          res.end(JSON.stringify({ authenticated: true, permissions: ["orchestration:read"] }));
          return;
        }
        res.end(JSON.stringify({ authenticated: false }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const mockT3 = await listen(t3Mock);

    const config: SidecarConfig = {
      host: "127.0.0.1",
      port: 0,
      t3ServerOrigin: mockT3.origin,
      t3StateDir: tmp.path,
      t3DatabasePath: dbPath,
      workbenchDataDir: path.join(tmp.path, "wb"),
      homeDir: tmp.path,
      magpieBaseUrl: "http://127.0.0.1:3430",
      magpieWebKey: null,
      magpieConfigDir: path.join(tmp.path, "magpie"),
      magpieLibraryDir: path.join(tmp.path, "magpie", "library"),
      allowedOrigins: [],
      trustedProxyProto: false,
      githubToken: null,
      geminiTestOrigin: null,
      fetchTimeoutMs: 5000,
    };

    const promptHistory = new PromptHistoryService({ databasePath: dbPath });
    const sidecar = createServer({
      config,
      skills: {} as SkillsShService,
      installer: {} as Installer,
      auth: new SessionAuthenticator({ origin: mockT3.origin, timeoutMs: 5000 }),
      localEnvironment: new LocalEnvironmentResolver({ origin: mockT3.origin, timeoutMs: 5000 }),
      threadLaunchRelations: {
        listForThread: async () => ({ threadId: "t1", relations: [], truncated: false }),
      },
      promptHistory,
    });
    const running = await listen(sidecar);

    try {
      const unauth = await fetch(
        `${running.origin}/api/workbench/prompt-history/index?environmentId=env-local`,
      );
      assert.equal(unauth.status, 401);

      const wrongMethod = await fetch(
        `${running.origin}/api/workbench/prompt-history/index?environmentId=env-local`,
        {
          method: "POST",
          headers: { cookie: "role=readonly", origin: running.origin },
        },
      );
      assert.equal(wrongMethod.status, 405);

      const remoteEnv = await fetch(
        `${running.origin}/api/workbench/prompt-history/index?environmentId=env-remote`,
        { headers: { cookie: "role=readonly" } },
      );
      assert.equal(remoteEnv.status, 400);

      const okRes = await fetch(
        `${running.origin}/api/workbench/prompt-history/index?environmentId=env-local`,
        { headers: { cookie: "role=readonly" } },
      );
      assert.equal(okRes.status, 200);
      const body = (await okRes.json()) as { ok: true; data: PromptHistoryIndexData };
      assert.equal(body.ok, true);
      assert.equal(typeof body.data.updatedAt, "string");
      assert.equal(body.data.revision, 1);
      assert.ok(
        body.data.entries.some(
          (e) => e.kind === "full" && e.text === "帮我检查一下打包产物，注意不要重启服务",
        ),
      );
      assert.ok(
        body.data.entries.some((e) => e.kind === "clause" && e.text === "注意不要重启服务"),
      );
    } finally {
      promptHistory.close();
      await running.close();
      await mockT3.close();
      await tmp.cleanup();
    }
  });

  it("prunes internal stored entries with hysteresis when exceeding maxStoredEntries", async () => {
    const tmp = await makeTempDir();
    try {
      const dbPath = path.join(tmp.path, "statev2.sqlite");
      const nowMs = Date.parse("2026-12-03T12:00:00.000Z");
      const db = createTempDb(dbPath);
      try {
        // 3 old single-use entries
        insertMessage(db, {
          messageId: "old-1",
          threadId: "t1",
          createdAt: "2026-09-01T00:00:00.000Z",
          payload: { text: "旧的一次性提示词一", createdBy: "user", creationSource: "web" },
        });
        insertMessage(db, {
          messageId: "old-2",
          threadId: "t1",
          createdAt: "2026-09-02T00:00:00.000Z",
          payload: { text: "旧的一次性提示词二", createdBy: "user", creationSource: "web" },
        });
        insertMessage(db, {
          messageId: "old-3",
          threadId: "t1",
          createdAt: "2026-09-03T00:00:00.000Z",
          payload: { text: "旧的一次性提示词三", createdBy: "user", creationSource: "web" },
        });
        // 1 old but high-frequency entry (4 times)
        for (let i = 0; i < 4; i += 1) {
          insertMessage(db, {
            messageId: `freq-${i}`,
            threadId: "t1",
            createdAt: "2026-10-01T00:00:00.000Z",
            payload: { text: "高频复用历史提示词", createdBy: "user", creationSource: "web" },
          });
        }
        // 3 recent entries -> total 7 distinct entries > maxStoredEntries (6) -> prunes to 4
        insertMessage(db, {
          messageId: "new-1",
          threadId: "t1",
          createdAt: "2026-12-03T09:00:00.000Z",
          payload: { text: "最近常用提示词一", createdBy: "user", creationSource: "web" },
        });
        insertMessage(db, {
          messageId: "new-2",
          threadId: "t1",
          createdAt: "2026-12-03T10:00:00.000Z",
          payload: { text: "最近常用提示词二", createdBy: "user", creationSource: "web" },
        });
        insertMessage(db, {
          messageId: "new-3",
          threadId: "t1",
          createdAt: "2026-12-03T11:00:00.000Z",
          payload: { text: "最近常用提示词三", createdBy: "user", creationSource: "web" },
        });
      } finally {
        db.close();
      }

      const service = new PromptHistoryService({
        databasePath: dbPath,
        maxStoredEntries: 6,
        pruneTargetEntries: 4,
        now: () => nowMs,
      });

      const snapshot = await service.getIndex();
      assert.equal(service.storedEntryCount, 4);
      const texts = snapshot.entries.map((e) => e.text);
      assert.ok(texts.includes("最近常用提示词一"));
      assert.ok(texts.includes("最近常用提示词二"));
      assert.ok(texts.includes("最近常用提示词三"));
      assert.ok(texts.includes("高频复用历史提示词"));
      assert.ok(!texts.includes("旧的一次性提示词一"));
      assert.ok(!texts.includes("旧的一次性提示词二"));
      assert.ok(!texts.includes("旧的一次性提示词三"));
      service.close();
    } finally {
      await tmp.cleanup();
    }
  });
});
