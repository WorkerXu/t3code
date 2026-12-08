import assert from "node:assert/strict";
import { access, chmod, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";
import { describe, it } from "node:test";
import { MessageChannel } from "node:worker_threads";

import { LocalEnvironmentResolver, SessionAuthenticator } from "../src/auth.ts";
import type { SidecarConfig } from "../src/config.ts";
import {
  dingtalkA2uiCreate,
  dingtalkA2uiUpdate,
  dingtalkThreadWebUrl,
} from "../src/dingtalk/a2ui.ts";
import {
  DingTalkAgentCatalog,
  DingTalkAgentSettingsStore,
  parseFlatTomlStrings,
} from "../src/dingtalk/agents.ts";
import {
  DIRECT_DISPATCH_NAME,
  DingTalkDispatcher,
  humanizeProgressStep,
  splitDingTalkText,
} from "../src/dingtalk/dispatch.ts";
import { DingTalkDwsClient } from "../src/dingtalk/dws/client.ts";
import { DingTalkDwsInstaller } from "../src/dingtalk/dws/install.ts";
import {
  DingTalkSendPolicy,
  SEND_ALLOWLIST_ENV,
  TEST_MESSAGE_PREFIX,
} from "../src/dingtalk/dws/sendPolicy.ts";
import { DingTalkLiveStore } from "../src/dingtalk/liveStore.ts";
import {
  DingTalkMentionService,
  encodeDingTalkConversation,
  encodeDingTalkMessages,
} from "../src/dingtalk/mentions.ts";
import { parseMessages, previewOfMessage } from "../src/dingtalk/parse.ts";
import { DingTalkService } from "../src/dingtalk/service.ts";
import type { DingTalkSettingsView } from "../src/dingtalk/types.ts";
import {
  DingTalkUploadStore,
  MAX_IMAGE_UPLOAD_BYTES,
  sanitizeUploadFileName,
} from "../src/dingtalk/uploads.ts";
import { createServer } from "../src/server.ts";
import { Logger } from "../src/shared/logger.ts";
import { ModelService } from "../src/shared/modelService.ts";
import { SecretStore } from "../src/shared/secrets.ts";
import { WorkbenchSettingsStore } from "../src/shared/settingsStore.ts";
import type { Installer } from "../src/skills/installer.ts";
import type { SkillsShService } from "../src/skills/skills-sh.ts";
import { ThreadProgressReader } from "../src/state/ThreadProgressReader.ts";

async function makeTempDir() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "dingtalk-test-"));
  return {
    path: dir,
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}

async function listen(
  server: http.Server,
): Promise<{ origin: string; close: () => Promise<void> }> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${String(address.port)}`,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  };
}

async function startFakeServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ origin: string; close: () => Promise<void> }> {
  return listen(http.createServer(handler));
}

function createSyntheticProgressDb(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE orchestration_v2_projection_runs (
      run_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      ordinal INTEGER NOT NULL,
      provider TEXT NOT NULL,
      provider_thread_id TEXT,
      status TEXT NOT NULL,
      requested_at TEXT NOT NULL,
      completed_at TEXT,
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
      payload_json TEXT NOT NULL
    );
    CREATE TABLE orchestration_v2_projection_messages (
      message_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      run_id TEXT,
      node_id TEXT,
      role TEXT NOT NULL,
      streaming INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      payload_json TEXT NOT NULL
    );
  `);
  return db;
}

async function writeFakeDws(dir: string, logPath: string): Promise<string> {
  const scriptPath = path.join(dir, "fake-dws.mjs");
  const script = `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(args) + "\\n");
const out = (v) => process.stdout.write(JSON.stringify(v));
if (args[0] === "--version") {
  process.stdout.write("dws version v1.0.68\\n");
} else if (args[0] === "auth" && args[1] === "status") {
  out({ authenticated: true, user_id: "u-self", user_name: "测试用户", corp_name: "测试企业" });
} else if (args[0] === "chat" && args[1] === "message" && args[2] === "list-unread-conversations") {
  out({
    result: {
      conversations: [
        { openConversationId: "cid-group-1", title: "普通群", singleChat: false, unreadPoint: 2, lastMsgCreateAt: 1760000000000, notificationOff: 0 },
      ],
    },
  });
} else if (args[0] === "chat" && args[1] === "+conversation-info") {
  out({
    result: {
      conversationInfo: { openConversationId: "cid-group-1", title: "普通群", singleChat: false, memberCount: 3, groupType: "normal" },
    },
  });
} else if (args[0] === "chat" && args[1] === "message" && args[2] === "list") {
  out({
    messages: [
      {
        messageId: "m-1",
        conversationId: "cid-group-1",
        sender: "张三",
        senderOpenDingTalkId: "dt-user-1",
        createTime: 1760000000000,
        text: "【工作台测试】帮我排查发货接口超时",
      },
    ],
    hasMore: false,
  });
} else if (args[0] === "chat" && args[1] === "message" && args[2] === "send") {
  out({ success: true, openTaskId: "task-send-1" });
} else if (args[0] === "chat" && args[1] === "message" && args[2] === "send-a2ui-card") {
  out({ success: true, bizId: "biz-card-1" });
} else if (args[0] === "chat" && args[1] === "message" && args[2] === "update-a2ui-card") {
  out({ success: true });
} else if (args[0] === "chat" && args[1] === "mark-read") {
  if (args.includes("m-fail")) {
    out({ success: false, error: { code: "mark_read_err", message: "simulated failure" } });
  } else {
    out({ success: true });
  }
} else if (args[0] === "chat" && args[1] === "clear-red-point") {
  out({ success: true });
} else if (args[0] === "chat" && args[1] === "clear-all-red-point") {
  out({ success: true });
} else {
  out({ success: false, error: { code: "unknown_cmd", message: args.join(" ") } });
}
`;
  await writeFile(scriptPath, script, { mode: 0o755 });
  await chmod(scriptPath, 0o755);
  return scriptPath;
}

describe("dingtalk helpers, TOML parser, send policy & A2UI", () => {
  it("parses Codex agent TOML strings without external dependencies", () => {
    const parsed = parseFlatTomlStrings(`
# Agent config
name = "order-helper"
description = '负责排查订单与发货问题'
model = "gpt-5.4"
model_reasoning_effort = "high"
developer_instructions = """
第一行指引
第二行指引
"""
`);
    assert.equal(parsed.name, "order-helper");
    assert.equal(parsed.description, "负责排查订单与发货问题");
    assert.equal(parsed.model, "gpt-5.4");
    assert.equal(parsed.model_reasoning_effort, "high");
    assert.equal(parsed.developer_instructions, "第一行指引\n第二行指引\n");
  });

  it("enforces send allowlist and prefixes test messages", async () => {
    const policy = new DingTalkSendPolicy({
      environment: { [SEND_ALLOWLIST_ENV]: "cid-allowed" },
      readParentEnvironment: async () => "",
    });
    assert.equal(await policy.restricted(), true);
    await policy.assertTarget({ group: "cid-allowed" });
    await assert.rejects(() => policy.assertTarget({ group: "cid-other" }));
    await assert.rejects(() => policy.assertTarget({ openDingTalkId: "u-1" }));

    const prepared = await policy.prepare([
      "chat",
      "message",
      "send",
      "--conversation-id",
      "cid-allowed",
      "--content",
      "hello",
      "--yes",
    ]);
    assert.equal(prepared[prepared.indexOf("--content") + 1], `${TEST_MESSAGE_PREFIX}hello`);

    // Allowlist permits mark-read & clear-red-point only for allowlisted conversation
    const markReadAllowed = await policy.prepare([
      "chat",
      "mark-read",
      "--conversation-id",
      "cid-allowed",
      "--message-id",
      "m-1",
    ]);
    assert.deepEqual(markReadAllowed, [
      "chat",
      "mark-read",
      "--conversation-id",
      "cid-allowed",
      "--message-id",
      "m-1",
    ]);
    const clearRedAllowed = await policy.prepare([
      "chat",
      "clear-red-point",
      "--conversation-id",
      "cid-allowed",
    ]);
    assert.deepEqual(clearRedAllowed, [
      "chat",
      "clear-red-point",
      "--conversation-id",
      "cid-allowed",
    ]);
    await assert.rejects(
      () =>
        policy.prepare([
          "chat",
          "mark-read",
          "--conversation-id",
          "cid-other",
          "--message-id",
          "m-1",
        ]),
      { code: "dingtalk_send_not_allowed", status: 403 },
    );
    await assert.rejects(
      () => policy.prepare(["chat", "clear-red-point", "--conversation-id", "cid-other"]),
      { code: "dingtalk_send_not_allowed", status: 403 },
    );
    await assert.rejects(
      () => policy.prepare(["chat", "clear-red-point", "--open-dingtalk-id", "u-1"]),
      { code: "dingtalk_send_not_allowed", status: 403 },
    );
    await assert.rejects(() => policy.prepare(["chat", "clear-all-red-point"]), {
      code: "dingtalk_send_not_allowed",
      status: 403,
    });
    await assert.rejects(() => policy.prepare(["chat", "+conversation-clear-all-red-point"]), {
      code: "dingtalk_send_not_allowed",
      status: 403,
    });

    // Unrestricted mode allows all read-sync commands
    const openPolicy = new DingTalkSendPolicy({
      environment: {},
      readParentEnvironment: async () => "",
    });
    assert.equal(await openPolicy.restricted(), false);
    assert.deepEqual(await openPolicy.prepare(["chat", "clear-all-red-point"]), [
      "chat",
      "clear-all-red-point",
    ]);
    assert.deepEqual(
      await openPolicy.prepare([
        "chat",
        "mark-read",
        "--conversation-id",
        "cid-any",
        "--message-id",
        "m-9",
      ]),
      ["chat", "mark-read", "--conversation-id", "cid-any", "--message-id", "m-9"],
    );
  });

  it("builds v3 A2UI cards with T3 Code thread URL format", () => {
    const url = dingtalkThreadWebUrl("https://t3.example.com/", "env-local", "thread-1");
    assert.equal(url, "https://t3.example.com/env-local/thread-1");

    const createJson = dingtalkA2uiCreate({
      phase: "running",
      steps: [
        { id: "execution", kind: "tool", title: "智能体执行", detail: "准备中", status: "running" },
      ],
      status: "正在调用工具…",
      answer: "",
      mentions: '<a atId="dt-user-1">张三</a>',
      agentName: "order-helper",
      senderName: "张三",
      sourceSummary: "排查发货超时",
      projectName: "orders",
      startedAt: 1760000000000,
      threadUrl: url,
    });
    assert.ok(createJson.includes("createSurface"));
    assert.ok(createJson.includes("SpinLoading_L_outlined"));
    assert.ok(createJson.includes("shimmer"));
    assert.ok(!createJson.includes("项目："));
    assert.ok(!createJson.includes("回复 "));

    const updateJson = dingtalkA2uiUpdate({
      phase: "completed",
      steps: [
        { id: "execution", kind: "context", title: "理解问题", detail: "已完成", status: "done" },
      ],
      status: "已完成",
      answer: "根因是连接池耗尽。",
      mentions: '<a atId="dt-user-1">张三</a>',
      startedAt: 1760000000000,
      finishedAt: 1760000005000,
      threadUrl: url,
    });
    assert.ok(updateJson.includes("updateDataModel"));
    assert.ok(updateJson.includes("executionPanelDone"));
    assert.ok(updateJson.includes("https://t3.example.com/env-local/thread-1"));
    assert.ok(updateJson.includes("根因是连接池耗尽。"));
    assert.ok(!updateJson.includes("项目："));
  });

  it("keeps live store bounded in memory and records dispatch marks", () => {
    const store = new DingTalkLiveStore({ maxBytes: 1024 * 1024 });
    store.applyConversations(
      [
        {
          conversationId: "cid-1",
          title: "普通群",
          singleChat: false,
          unreadCount: 1,
          lastMessageAt: 1_000,
          muted: false,
        },
      ],
      { now: 2_000 },
    );
    store.recordDispatch(
      {
        messageId: "m-1",
        conversationId: "cid-1",
        senderName: "张三",
        createdAt: 1_000,
        text: "测试",
        unsupported: false,
        mine: false,
      },
      { agentId: "order-helper", name: "order-helper", threadId: "t-1" },
      2_000,
    );
    const msg = store.message("cid-1", "m-1");
    assert.equal(msg?.dispatchedAgents?.[0]?.threadId, "t-1");
  });
});

describe("ThreadProgressReader, DingTalkDispatcher & mentions expand", () => {
  it("reads run status, turn item progress, and assistant answer from read-only SQLite", async () => {
    const tmp = await makeTempDir();
    try {
      const dbPath = path.join(tmp.path, "statev2.sqlite");
      const db = createSyntheticProgressDb(dbPath);
      db.prepare(
        `INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
         VALUES ('r-1', 't-1', 1, 'codex', 'completed', '2026-10-01T00:00:00Z', '{}')`,
      ).run();
      db.prepare(
        `INSERT INTO orchestration_v2_projection_turn_items (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
         VALUES ('ti-1', 't-1', 'r-1', 1, 'tool_call', 'completed', '2026-10-01T00:00:01Z', '{"title":"检查发货日志"}')`,
      ).run();
      db.prepare(
        `INSERT INTO orchestration_v2_projection_messages (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
         VALUES ('msg-1', 't-1', 'r-1', 'assistant', 0, '2026-10-01T00:00:02Z', '2026-10-01T00:00:02Z', '{"text":"已完成排查：超时源于下游连接池满。"}')`,
      ).run();
      db.close();

      const reader = new ThreadProgressReader(dbPath);
      const snapshot = await reader.readThreadProgress({ threadId: "t-1", runId: "r-1" });
      assert.equal(snapshot.status, "completed");
      assert.equal(snapshot.progress, "检查发货日志");
      assert.equal(snapshot.answer, "已完成排查：超时源于下游连接池满。");
    } finally {
      await tmp.cleanup();
    }
  });

  it("follows single-hop and multi-hop restartContinuationOfRunId chains, preserves true interrupts, and guards against cycles", async () => {
    const tmp = await makeTempDir();
    try {
      const dbPath = path.join(tmp.path, "statev2.sqlite");
      const db = createSyntheticProgressDb(dbPath);

      // 1. Single-hop continuation: r1 interrupted -> r2 completed
      db.prepare(
        `INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
         VALUES (?, ?, ?, 'codex', ?, '2026-10-01T00:00:00Z', ?)`,
      ).run("r-single-1", "t-single", 1, "interrupted", "{}");
      db.prepare(
        `INSERT INTO orchestration_v2_projection_messages (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
         VALUES ('m-s1', 't-single', 'r-single-1', 'assistant', 0, '2026-10-01T00:00:01Z', '2026-10-01T00:00:01Z', '{"text":"半截旧回复"}')`,
      ).run();
      db.prepare(
        `INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
         VALUES (?, ?, ?, 'codex', ?, '2026-10-01T00:00:05Z', ?)`,
      ).run(
        "r-single-2",
        "t-single",
        2,
        "completed",
        JSON.stringify({ restartContinuationOfRunId: "r-single-1" }),
      );
      db.prepare(
        `INSERT INTO orchestration_v2_projection_turn_items (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
         VALUES ('ti-s2', 't-single', 'r-single-2', 1, 'tool_call', 'completed', '2026-10-01T00:00:06Z', '{"title":"续跑核验完成"}')`,
      ).run();
      db.prepare(
        `INSERT INTO orchestration_v2_projection_messages (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
         VALUES ('m-s2', 't-single', 'r-single-2', 'assistant', 0, '2026-10-01T00:00:07Z', '2026-10-01T00:00:07Z', '{"text":"重启续跑后的最终答复"}')`,
      ).run();

      // 2. Multi-hop continuation: r1 interrupted -> r2 interrupted -> r3 running
      db.prepare(
        `INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
         VALUES (?, ?, ?, 'codex', ?, '2026-10-01T00:01:00Z', ?)`,
      ).run("r-multi-1", "t-multi", 1, "interrupted", "{}");
      db.prepare(
        `INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
         VALUES (?, ?, ?, 'codex', ?, '2026-10-01T00:01:10Z', ?)`,
      ).run(
        "r-multi-2",
        "t-multi",
        2,
        "interrupted",
        JSON.stringify({ restartContinuationOfRunId: "r-multi-1" }),
      );
      db.prepare(
        `INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
         VALUES (?, ?, ?, 'codex', ?, '2026-10-01T00:01:20Z', ?)`,
      ).run(
        "r-multi-3",
        "t-multi",
        3,
        "running",
        JSON.stringify({ restartContinuationOfRunId: "r-multi-2" }),
      );
      db.prepare(
        `INSERT INTO orchestration_v2_projection_turn_items (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
         VALUES ('ti-m3', 't-multi', 'r-multi-3', 1, 'tool_call', 'running', '2026-10-01T00:01:21Z', '{"title":"第三次续跑中"}')`,
      ).run();

      // 3. True interrupt (no continuation)
      db.prepare(
        `INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
         VALUES (?, ?, ?, 'codex', ?, '2026-10-01T00:02:00Z', ?)`,
      ).run("r-stop-1", "t-stop", 1, "interrupted", "{}");

      // 4. Cycle protection: self-loop and 2-node cycle
      db.prepare(
        `INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
         VALUES (?, ?, ?, 'codex', ?, '2026-10-01T00:03:00Z', ?)`,
      ).run(
        "r-self-1",
        "t-self",
        1,
        "interrupted",
        JSON.stringify({ restartContinuationOfRunId: "r-self-1" }),
      );
      db.prepare(
        `INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
         VALUES (?, ?, ?, 'codex', ?, '2026-10-01T00:04:00Z', ?)`,
      ).run(
        "r-cyc-1",
        "t-cyc",
        1,
        "interrupted",
        JSON.stringify({ restartContinuationOfRunId: "r-cyc-2" }),
      );
      db.prepare(
        `INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
         VALUES (?, ?, ?, 'codex', ?, '2026-10-01T00:04:05Z', ?)`,
      ).run(
        "r-cyc-2",
        "t-cyc",
        2,
        "running",
        JSON.stringify({ restartContinuationOfRunId: "r-cyc-1" }),
      );
      db.close();

      const reader = new ThreadProgressReader(dbPath);

      const single = await reader.readThreadProgress({ threadId: "t-single", runId: "r-single-1" });
      assert.equal(single.runId, "r-single-2");
      assert.equal(single.status, "completed");
      assert.equal(single.progress, "续跑核验完成");
      assert.equal(single.answer, "重启续跑后的最终答复");

      const multi = await reader.readThreadProgress({ threadId: "t-multi", runId: "r-multi-1" });
      assert.equal(multi.runId, "r-multi-3");
      assert.equal(multi.status, "running");
      assert.equal(multi.progress, "第三次续跑中");
      assert.equal(multi.answer, null);

      const stopped = await reader.readThreadProgress({ threadId: "t-stop", runId: "r-stop-1" });
      assert.equal(stopped.runId, "r-stop-1");
      assert.equal(stopped.status, "interrupted");

      const selfLoop = await reader.readThreadProgress({ threadId: "t-self", runId: "r-self-1" });
      assert.equal(selfLoop.runId, "r-self-1");
      assert.equal(selfLoop.status, "interrupted");

      const twoCycle = await reader.readThreadProgress({ threadId: "t-cyc", runId: "r-cyc-1" });
      assert.equal(twoCycle.runId, "r-cyc-2");
      assert.equal(twoCycle.status, "running");
    } finally {
      await tmp.cleanup();
    }
  });

  it("waits briefly on interrupted run for restart continuation takeover before confirming cancellation", async () => {
    const tmp = await makeTempDir();
    try {
      const dataDir = path.join(tmp.path, "wb-data-restart");
      const dbPath = path.join(tmp.path, "statev2.sqlite");
      const db = createSyntheticProgressDb(dbPath);
      db.prepare(
        `INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
         VALUES ('r-cont-1', 't-cont', 1, 'codex', 'interrupted', '2026-10-01T00:00:00Z', '{}')`,
      ).run();
      db.prepare(
        `INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
         VALUES ('r-cancel-1', 't-cancel', 1, 'codex', 'interrupted', '2026-10-01T00:00:00Z', '{}')`,
      ).run();
      db.close();

      const logger = new Logger(dataDir);
      const cardUpdates: Array<{ bizId: string; flowStatus: string; content: string }> = [];
      let currentNow = 1_760_000_000_000;
      const waiters: Array<() => void> = [];
      const notify = () => {
        for (const fn of waiters.splice(0)) fn();
      };
      const waitUntil = async (predicate: () => boolean) => {
        if (predicate()) return;
        const channel = new MessageChannel();
        channel.port1.on("message", () => undefined);
        try {
          await new Promise<void>((resolve) => {
            const check = () => {
              if (predicate()) resolve();
              else waiters.push(check);
            };
            waiters.push(check);
          });
        } finally {
          channel.port1.close();
          channel.port2.close();
        }
      };

      const fakeMessage = {
        messageId: "m-restart-1",
        conversationId: "cid-group-restart",
        senderName: "测试用户",
        senderId: "dt-user-1",
        createdAt: currentNow,
        text: "请排查线上告警",
        unsupported: false,
        mine: false,
      };
      const fakeConv = {
        conversationId: "cid-group-restart",
        title: "告警群",
        singleChat: false,
        unreadCount: 0,
        lastMessageAt: currentNow,
        muted: false,
      };
      const fakeService = {
        message: async () => fakeMessage,
        conversation: async () => fakeConv,
        resolveDirectPeerId: async () => null,
        recordDispatch: () => undefined,
        restoreDispatchMarks: () => undefined,
      } as unknown as DingTalkService;

      let cardSeq = 0;
      const fakeClient = {
        testSendMode: async () => false,
        executable: async () => "/opt/dws/dws",
        environment: async () => ({ HOME: "/home/tester" }),
        messages: async () => ({ messages: [], hasMore: false, nextCursor: null, errorCode: null }),
        assertCanSend: async () => undefined,
        sendA2uiCard: async () => {
          cardSeq += 1;
          return { ok: true, bizId: `biz-restart-${cardSeq}`, errorCode: null };
        },
        updateA2uiCard: async (input: { bizId: string; flowStatus: string; content: string }) => {
          cardUpdates.push(input);
          notify();
          return { ok: true, errorCode: null };
        },
        sendMessage: async () => ({ ok: true, openTaskId: "task-r", errorCode: null }),
      } as unknown as DingTalkDwsClient;

      const realReader = new ThreadProgressReader(dbPath);
      const readsByThread = new Map<string, number>();
      const instrumentedReader = {
        readThreadProgress: async (input: { threadId: string; runId?: string | null }) => {
          const count = (readsByThread.get(input.threadId) ?? 0) + 1;
          readsByThread.set(input.threadId, count);
          const snapshot = await realReader.readThreadProgress(input);
          notify();
          return snapshot;
        },
      };

      const dispatcher = new DingTalkDispatcher({
        service: fakeService,
        settings: { read: async () => ({}) } as unknown as DingTalkAgentSettingsStore,
        agents: {
          listWithSettings: async () => ({ agents: [] }),
        } as unknown as DingTalkAgentCatalog,
        model: { generateContent: async () => null } as unknown as ModelService,
        client: fakeClient,
        progressReader: instrumentedReader,
        logger,
        dataDir,
        now: () => currentNow,
        pollIntervalMs: 10,
        interruptGraceMs: 5_000,
      });

      try {
        // Case A: r-cont-1 is interrupted initially, then continuation r-cont-2 takes over within grace window -> finishes with r-cont-2's answer.
        await dispatcher.track({
          conversationId: "cid-group-restart",
          messageId: "m-restart-1",
          agentId: "direct:t-cont",
          threadId: "t-cont",
          runId: "r-cont-1",
          environmentId: "env-local",
          replyScope: "group",
        });

        await waitUntil(() => (readsByThread.get("t-cont") ?? 0) >= 2);
        // Must NOT have cancelled yet inside grace window
        assert.equal(
          cardUpdates.some((u) => u.bizId === "biz-restart-1" && u.flowStatus === "FINISH"),
          false,
        );

        // Now T3 server creates continuation run r-cont-2 and completes it
        const rw = new DatabaseSync(dbPath);
        rw.prepare(
          `INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
           VALUES ('r-cont-2', 't-cont', 2, 'codex', 'completed', '2026-10-01T00:00:03Z', ?)`,
        ).run(JSON.stringify({ restartContinuationOfRunId: "r-cont-1" }));
        rw.prepare(
          `INSERT INTO orchestration_v2_projection_messages (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
           VALUES ('m-cont-2', 't-cont', 'r-cont-2', 'assistant', 0, '2026-10-01T00:00:04Z', '2026-10-01T00:00:04Z', '{"text":"续跑完成：根因已定位"}')`,
        ).run();
        rw.close();

        await waitUntil(() =>
          cardUpdates.some(
            (u) => u.bizId === "biz-restart-1" && u.content.includes("续跑完成：根因已定位"),
          ),
        );
        assert.ok(
          cardUpdates.some(
            (u) =>
              u.bizId === "biz-restart-1" &&
              u.flowStatus === "FINISH" &&
              u.content.includes("续跑完成：根因已定位"),
          ),
        );

        // Case B: r-cancel-1 is truly interrupted with no continuation -> cancels once grace window expires.
        await dispatcher.track({
          conversationId: "cid-group-restart",
          messageId: "m-restart-1",
          agentId: "direct:t-cancel",
          threadId: "t-cancel",
          runId: "r-cancel-1",
          environmentId: "env-local",
          replyScope: "group",
        });

        await waitUntil(() => (readsByThread.get("t-cancel") ?? 0) >= 1);
        assert.equal(
          cardUpdates.some((u) => u.bizId === "biz-restart-2" && u.content.includes("处理已中断")),
          false,
        );

        // Advance virtual clock past interruptGraceMs
        currentNow += 6_000;
        await waitUntil(() =>
          cardUpdates.some(
            (u) => u.bizId === "biz-restart-2" && u.content.includes("处理已中断，可重新派发"),
          ),
        );
        assert.ok(
          cardUpdates.some(
            (u) => u.bizId === "biz-restart-2" && u.content.includes("处理已中断，可重新派发"),
          ),
        );
      } finally {
        dispatcher.dispose();
        await logger.close();
      }
    } finally {
      await tmp.cleanup();
    }
  });

  it("scores, prepares, tracks dispatch with A2UI updates, and expands mentions via HTTP", async () => {
    const tmp = await makeTempDir();
    try {
      const dwsLog = path.join(tmp.path, "dws.log");
      const fakeDws = await writeFakeDws(tmp.path, dwsLog);
      const projectDir = path.join(tmp.path, "orders-repo");
      const codexHome = path.join(tmp.path, "codex-home");
      await mkdir(projectDir, { recursive: true });
      await mkdir(path.join(codexHome, "agents"), { recursive: true });
      await writeFile(
        path.join(codexHome, "agents", "order-helper.toml"),
        `name = "order-helper"\ndescription = "排查订单和发货超时"\ndeveloper_instructions = "先查日志再结论"\n`,
      );

      const dbPath = path.join(tmp.path, "statev2.sqlite");
      const db = createSyntheticProgressDb(dbPath);
      db.prepare(
        `INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
         VALUES ('r-9', 't-9', 1, 'codex', 'completed', '2026-10-01T00:00:00Z', '{}')`,
      ).run();
      db.prepare(
        `INSERT INTO orchestration_v2_projection_messages (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
         VALUES ('msg-9', 't-9', 'r-9', 'assistant', 0, '2026-10-01T00:00:02Z', '2026-10-01T00:00:02Z', '{"text":"发货接口已恢复。"}')`,
      ).run();
      db.close();

      const logger = new Logger(tmp.path);
      const settingsStore = new WorkbenchSettingsStore(tmp.path);
      await settingsStore.update({
        dingtalkDwsExecutable: fakeDws,
        dingtalkHome: tmp.path,
        dingtalkCodexHome: codexHome,
        webPublicUrl: "https://t3.example.com",
      });
      const readDtSettings = async (): Promise<DingTalkSettingsView> => {
        const s = await settingsStore.read();
        return {
          dwsVersion: s.dingtalkDwsVersion,
          dwsDownloadUrl: s.dingtalkDwsDownloadUrl,
          dwsSha256: s.dingtalkDwsSha256,
          dwsChecksumsUrl: s.dingtalkDwsChecksumsUrl,
          dwsExecutable: s.dingtalkDwsExecutable,
          home: s.dingtalkHome ?? tmp.path,
          codexHome: s.dingtalkCodexHome ?? codexHome,
        };
      };
      const installer = new DingTalkDwsInstaller({
        dataDir: tmp.path,
        logger,
        getSettings: readDtSettings,
      });
      const client = new DingTalkDwsClient({
        dataDir: tmp.path,
        logger,
        getSettings: readDtSettings,
        installer,
        sendPolicy: {
          environment: { [SEND_ALLOWLIST_ENV]: "cid-group-1" },
          readParentEnvironment: async () => "",
        },
      });
      const service = new DingTalkService({ logger, client, installer });
      const agentSettings = new DingTalkAgentSettingsStore(tmp.path);
      await agentSettings.save("order-helper", {
        enabled: true,
        replyScope: "group",
        projectId: "proj-1",
        projectName: "orders",
        projectPath: projectDir,
      });
      const agentCatalog = new DingTalkAgentCatalog({
        getSettings: readDtSettings,
        magpie: null,
        logger,
      });
      const progressReader = new ThreadProgressReader(dbPath);
      const dispatcher = new DingTalkDispatcher({
        service,
        settings: agentSettings,
        agents: agentCatalog,
        model: {
          generateContent: async () => ({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        scores: [
                          {
                            agentId: "order-helper",
                            score: 92,
                            reason: "负责订单与发货排查",
                          },
                        ],
                      }),
                    },
                  ],
                },
              },
            ],
          }),
        },
        client,
        progressReader,
        logger,
        pollIntervalMs: 10,
        getWebPublicUrl: async () => "https://t3.example.com",
      });

      const scored = await dispatcher.score("cid-group-1", "m-1");
      assert.equal(scored.failed, false);
      assert.equal(scored.suggestedAgentId, "order-helper");
      assert.equal(scored.candidates[0]?.score, 0.92);
      assert.equal(scored.candidates[0]?.reason, "负责订单与发货排查");

      const prepared = await dispatcher.prepare("cid-group-1", "m-1", ["order-helper"]);
      assert.equal(prepared.items[0]?.ok, true);
      assert.equal(prepared.items[0]?.projectId, "proj-1");
      assert.ok(prepared.items[0]?.prompt?.includes("[codexhost DingTalk dispatch]"));

      const tracked = await dispatcher.track({
        conversationId: "cid-group-1",
        messageId: "m-1",
        agentId: "order-helper",
        threadId: "t-9",
        runId: "r-9",
        environmentId: "env-local",
      });
      assert.equal(tracked.ok, true);
      assert.equal(tracked.cardSent, true);

      // Mentions prime & HTTP /api/workbench/mentions/expand
      const mentions = new DingTalkMentionService({
        service,
        client,
        getDwsCommand: () => fakeDws,
      });
      mentions.primeMessages(
        "cid-group-1",
        ["m-1"],
        {
          conversationId: "cid-group-1",
          title: "普通群",
          singleChat: false,
          unreadCount: 0,
          lastMessageAt: 1760000000000,
          muted: false,
        },
        [
          {
            messageId: "m-1",
            conversationId: "cid-group-1",
            senderName: "张三",
            createdAt: 1760000000000,
            text: "【工作台测试】帮我排查发货接口超时",
            unsupported: false,
            mine: false,
          },
        ],
      );

      const fakeT3 = await startFakeServer((req, res) => {
        if (req.url === "/api/auth/session") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              authenticated: true,
              permissions: ["orchestration:read", "orchestration:operate"],
            }),
          );
          return;
        }
        if (req.url === "/.well-known/t3/environment") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ environmentId: "env-local" }));
          return;
        }
        res.writeHead(404).end();
      });

      const config: SidecarConfig = {
        host: "127.0.0.1",
        port: 0,
        t3ServerOrigin: fakeT3.origin,
        allowedOrigins: [],
        trustedProxyProto: false,
        t3StateDir: tmp.path,
        t3DatabasePath: dbPath,
        homeDir: tmp.path,
        magpieBaseUrl: "http://127.0.0.1:1",
        magpieWebKey: null,
        magpieConfigDir: path.join(tmp.path, "mc"),
        magpieLibraryDir: path.join(tmp.path, "ml"),
        workbenchDataDir: tmp.path,
        githubToken: null,
        geminiTestOrigin: null,
        fetchTimeoutMs: 5_000,
      };
      const server = createServer({
        config,
        skills: {} as SkillsShService,
        installer: {} as Installer,
        auth: new SessionAuthenticator({ origin: fakeT3.origin, timeoutMs: 5_000 }),
        localEnvironment: new LocalEnvironmentResolver({ origin: fakeT3.origin, timeoutMs: 5_000 }),
        threadLaunchRelations: {
          listForThread: async ({ threadId }) => ({ threadId, relations: [], truncated: false }),
        },
        settingsStore,
        modelService: new ModelService({
          secrets: new SecretStore(tmp.path),
          logger,
          getSettings: () => settingsStore.read(),
        }),
        dingtalk: {
          installer,
          client,
          service,
          agentSettings,
          agentCatalog,
          dispatcher,
          mentions,
        },
      });
      const bound = await listen(server);
      try {
        const expandRes = await fetch(`${bound.origin}/api/workbench/mentions/expand`, {
          method: "POST",
          headers: {
            origin: bound.origin,
            cookie: "sid=ok",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            environmentId: "env-local",
            mentions: [
              {
                sourceId: "dingtalk",
                itemId: encodeDingTalkMessages("cid-group-1", ["m-1"]),
                label: "普通群",
              },
            ],
          }),
        });
        assert.equal(expandRes.status, 200);
        const expandBody = (await expandRes.json()) as {
          blocks: { sourceId: string; filename: string; text: string }[];
        };
        assert.equal(expandBody.blocks.length, 1);
        assert.equal(expandBody.blocks[0]?.sourceId, "dingtalk");
        assert.ok(expandBody.blocks[0]?.text.includes("[codexhost DingTalk]"));
        assert.ok(expandBody.blocks[0]?.text.includes("帮我排查发货接口超时"));

        // Over 4 unique items rejected
        const overLimit = await fetch(`${bound.origin}/api/workbench/mentions/expand`, {
          method: "POST",
          headers: {
            origin: bound.origin,
            cookie: "sid=ok",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            environmentId: "env-local",
            mentions: [1, 2, 3, 4, 5].map((i) => ({
              sourceId: "dingtalk",
              itemId: encodeDingTalkConversation(`cid-${i}`),
            })),
          }),
        });
        assert.equal(overLimit.status, 400);
      } finally {
        dispatcher.dispose();
        mentions.dispose();
        await service.dispose();
        await client.dispose();
        await logger.close();
        await bound.close();
        await fakeT3.close();
      }
    } finally {
      await tmp.cleanup();
    }
  });

  it("resets cleared unread counts, baselines viewed unread counts, and covers second-precision timestamps", () => {
    const store = new DingTalkLiveStore();
    const t0 = 1796035252920;
    store.applyConversations(
      [
        {
          conversationId: "cid-1",
          title: "devOps 监控",
          singleChat: false,
          unreadCount: 2,
          lastMessageAt: t0,
          muted: false,
          atMe: true,
        },
      ],
      { now: t0 },
    );
    store.applyMessages({
      conversationId: "cid-1",
      messages: [
        {
          messageId: "m-1",
          conversationId: "cid-1",
          senderName: "bot",
          createdAt: 1796035252000,
          text: "alert",
          unsupported: false,
          mine: false,
        },
      ],
      hasMore: false,
      nextCursor: null,
      preview: "alert",
      now: t0,
    });

    // Marking viewed with second-truncated message timestamp still covers the .920 ms conversation timestamp.
    store.markViewed("cid-1", 1796035252000, t0 + 100);
    assert.ok(store.viewedAt("cid-1") >= t0);
    assert.equal(store.effectiveUnreadCount("cid-1"), 0);

    // One new message arrives while DingTalk still reports total unreadPoint=3 (2 old + 1 new).
    store.applyConversations(
      [
        {
          conversationId: "cid-1",
          title: "devOps 监控",
          singleChat: false,
          unreadCount: 3,
          lastMessageAt: t0 + 5_000,
          muted: false,
        },
      ],
      { now: t0 + 5_000 },
    );
    assert.equal(store.effectiveUnreadCount("cid-1"), 1);

    // When DingTalk no longer lists the conversation as unread, cached entry resets unreadCount to 0.
    const mark = store.eventMark();
    store.applyConversations([], { now: t0 + 10_000, eventsAfter: mark });
    assert.equal(store.row("cid-1")?.unreadCount, 0);
    assert.equal(store.row("cid-1")?.atMe, false);
    assert.equal(store.effectiveUnreadCount("cid-1"), 0);

    // A single subsequent realtime event increments from 0 to 1, not from stale 3 to 4.
    store.applyEvent({
      message: {
        messageId: "m-2",
        conversationId: "cid-1",
        senderName: "bot",
        createdAt: t0 + 15_000,
        text: "new alert",
        unsupported: false,
        mine: false,
      },
      preview: "new alert",
      title: "devOps 监控",
      singleChat: false,
      atMe: false,
      now: t0 + 15_000,
    });
    assert.equal(store.effectiveUnreadCount("cid-1"), 1);

    // Optimistic local-send message with ms precision is replaced by real second-precision message.
    store.applyEvent({
      message: {
        messageId: "local-send:task-9",
        conversationId: "cid-1",
        senderName: "许涛",
        createdAt: t0 + 20_456,
        text: "@徐涛 好的",
        unsupported: false,
        mine: true,
      },
      preview: "@徐涛 好的",
      title: "devOps 监控",
      singleChat: false,
      atMe: false,
      now: t0 + 20_456,
    });
    store.applyMessages({
      conversationId: "cid-1",
      messages: [
        {
          messageId: "msg-real-9",
          conversationId: "cid-1",
          senderName: "许涛",
          createdAt: t0 + 20_000,
          text: "@徐涛 好的",
          unsupported: false,
          mine: true,
        },
      ],
      hasMore: false,
      nextCursor: null,
      preview: "@徐涛 好的",
      now: t0 + 21_000,
    });
    const deduped = store.messages("cid-1", 10, t0 + 21_000)?.messages ?? [];
    assert.equal(deduped.filter((m) => m.text === "@徐涛 好的").length, 1);
    assert.equal(deduped[0]?.messageId, "msg-real-9");
  });

  it("sends group reply with @mentions and @all placeholders and ai-tag disabled", async () => {
    const tmp = await makeTempDir();
    try {
      const logPath = path.join(tmp.path, "dws-send.log");
      const fakeDws = await writeFakeDws(tmp.path, logPath);
      const logger = new Logger(path.join(tmp.path, "logs"));
      const installer = {
        resolveExecutable: async () => fakeDws,
        status: async () => ({
          installed: true,
          version: "v1.0.68",
          installing: false,
          error: null,
        }),
      } as unknown as DingTalkDwsInstaller;
      const client = new DingTalkDwsClient({
        dataDir: tmp.path,
        installer,
        logger,
        getSettings: async () =>
          ({
            clientId: "",
            clientSecretConfigured: false,
          }) as unknown as DingTalkSettingsView,
        sendPolicy: { environment: {} },
      });
      const service = new DingTalkService({ logger, client, installer });
      try {
        await service.conversations();
        const streamEvents: { type: string; conversationId?: string }[] = [];
        const unsubscribe = service.subscribe((ev) => streamEvents.push(ev));
        const sent = await service.sendMessage({
          conversationId: "cid-group-1",
          text: "@张三 @所有人 已经处理好了",
          mentions: [{ openDingTalkId: "dt-user-1", name: "张三" }],
          atAll: true,
        });
        unsubscribe();
        assert.equal(sent.ok, true);
        assert.equal(sent.openTaskId, "task-send-1");
        assert.ok(
          streamEvents.some((ev) => ev.type === "message" && ev.conversationId === "cid-group-1"),
        );

        const { readFile } = await import("node:fs/promises");
        const calls = (await readFile(logPath, "utf8"))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as string[]);
        const sendCall = calls.find(
          (args) => args[0] === "chat" && args[1] === "message" && args[2] === "send",
        );
        assert.ok(sendCall);
        assert.ok(sendCall.includes("--ai-tag=false"));
        assert.equal(sendCall[sendCall.indexOf("--conversation-id") + 1], "cid-group-1");
        assert.equal(sendCall[sendCall.indexOf("--at-open-dingtalk-ids") + 1], "dt-user-1");
        assert.ok(sendCall.includes("--at-all"));
        assert.equal(
          sendCall[sendCall.indexOf("--content") + 1],
          "<@dt-user-1> <@all> 已经处理好了",
        );
      } finally {
        await service.dispose();
        await client.dispose();
        await logger.close();
      }
    } finally {
      await tmp.cleanup();
    }
  });

  it("humanizes non-Codex tool progress without leaking [路径] and splits long fallback text", () => {
    const readStep = humanizeProgressStep("Read [路径]");
    assert.deepEqual(readStep, {
      kind: "context",
      title: "核对内容",
      detail: "正在核对相关资料",
    });
    const bashStep = humanizeProgressStep("Bash [路径]/script.sh");
    assert.deepEqual(bashStep, {
      kind: "command",
      title: "核验细节",
      detail: "正在核验结果",
    });
    const longText = `${"第一段分析结果。".repeat(300)}\n\n${"第二段排查结论。".repeat(300)}`;
    const chunks = splitDingTalkText(longText, 3_500);
    assert.ok(chunks.length >= 2);
    assert.ok(chunks[0]?.startsWith("(1/"));
    assert.ok(chunks.every((chunk) => chunk.length <= 3_600));
  });

  it("supports direct dispatch, dws context guide, deduped track, card-failure fallback, pending auto-track, and restart recovery", async () => {
    const tmp = await makeTempDir();
    try {
      const dataDir = path.join(tmp.path, "data");
      const logger = new Logger(path.join(tmp.path, "logs"));
      const cardCreates: unknown[] = [];
      const cardUpdates: unknown[] = [];
      const textSends: {
        target: unknown;
        content: string;
        atOpenDingTalkIds?: readonly string[];
      }[] = [];
      const waiters: Array<() => void> = [];
      const notify = () => {
        for (const fn of waiters.splice(0)) fn();
      };
      const waitUntil = (predicate: () => boolean): Promise<void> => {
        if (predicate()) return Promise.resolve();
        return new Promise((resolve) => {
          const channel = new MessageChannel();
          channel.port1.on("message", () => undefined);
          const check = () => {
            if (predicate()) {
              channel.port1.close();
              channel.port2.close();
              resolve();
            } else {
              waiters.push(check);
            }
          };
          waiters.push(check);
        });
      };
      let cardShouldFail = false;

      const fakeMessage = {
        messageId: "m-rich-1",
        conversationId: "cid-group-9",
        senderName: "王五",
        senderId: "dt-wangwu",
        createdAt: 1760000100000,
        text: "请帮我查一下这个报错截图",
        unsupported: false,
        mine: false,
        quotedMessage: { senderName: "赵六", text: "之前也出现过锁库存失败" },
        resources: [
          {
            kind: "image" as const,
            name: "err.png",
            resourceId: "media-999",
            resourceIdType: "mediaId",
          },
        ],
      };
      const fakeConv = {
        conversationId: "cid-group-9",
        title: "订单排查群",
        singleChat: false,
        unreadCount: 1,
        lastMessageAt: 1760000100000,
        muted: false,
      };
      const directMineMessage = {
        messageId: "m-dm-self",
        conversationId: "cid-dm-1",
        senderName: "许涛",
        senderId: "dt-self",
        createdAt: 1760000200000,
        text: "我自己发的私聊消息",
        unsupported: false,
        mine: true,
      };
      const directConv = {
        conversationId: "cid-dm-1",
        title: "潘建开",
        singleChat: true,
        unreadCount: 0,
        lastMessageAt: 1760000200000,
        muted: false,
      };

      const recordedMarks: { conversationId: string; messageId: string; mark: unknown }[] = [];
      const fakeService = {
        message: async (cid: string, mid: string) =>
          cid === "cid-dm-1" && mid === "m-dm-self" ? directMineMessage : fakeMessage,
        conversation: async (cid: string) => (cid === "cid-dm-1" ? directConv : fakeConv),
        resolveDirectPeerId: async () => "dt-peer-pan",
        recordDispatch: (msg: { conversationId: string; messageId: string }, mark: unknown) => {
          recordedMarks.push({
            conversationId: msg.conversationId,
            messageId: msg.messageId,
            mark,
          });
        },
        restoreDispatchMarks: () => undefined,
      } as unknown as DingTalkService;

      const fakeClient = {
        testSendMode: async () => false,
        executable: async () => "/opt/dws/dws",
        environment: async () => ({ HOME: "/home/tester" }),
        messages: async () => ({
          messages: [],
          hasMore: false,
          nextCursor: null,
          errorCode: "cli_failed",
        }),
        assertCanSend: async () => undefined,
        sendA2uiCard: async (input: unknown) => {
          cardCreates.push(input);
          if (cardShouldFail) return { ok: false, bizId: null, errorCode: "card_err" };
          return { ok: true, bizId: `biz-${cardCreates.length}`, errorCode: null };
        },
        updateA2uiCard: async (input: unknown) => {
          cardUpdates.push(input);
          notify();
          return { ok: true, errorCode: null };
        },
        sendMessage: async (input: {
          target: unknown;
          content: string;
          atOpenDingTalkIds?: readonly string[];
        }) => {
          textSends.push(input);
          notify();
          return { ok: true, openTaskId: "task-fallback", errorCode: null };
        },
      } as unknown as DingTalkDwsClient;

      const threadStates = new Map<
        string,
        { status: "unknown" | "running" | "completed"; answer: string | null }
      >();
      const fakeProgressReader = {
        readThreadProgress: async ({ threadId }: { threadId: string }) => {
          const state = threadStates.get(threadId) ?? { status: "unknown" as const, answer: null };
          return {
            threadId,
            runId: state.status === "unknown" ? null : "run-1",
            status: state.status,
            progress: state.status === "running" ? "Read /home/tester/app.ts" : null,
            answer: state.answer,
            error: null,
          };
        },
      };

      const fakeAgents = {
        listWithSettings: async () => ({ agents: [] }),
      } as unknown as DingTalkAgentCatalog;
      const fakeSettings = {
        read: async () => ({}),
      } as unknown as DingTalkAgentSettingsStore;
      const fakeModel = {
        generateContent: async () => null,
      } as unknown as ModelService;

      const dispatcher = new DingTalkDispatcher({
        service: fakeService,
        settings: fakeSettings,
        agents: fakeAgents,
        model: fakeModel,
        client: fakeClient,
        progressReader: fakeProgressReader,
        logger,
        dataDir,
        pollIntervalMs: 25,
      });

      try {
        // 1. Direct dispatch prepare: check prompt contents, dws guide, context-failed note, title, and unique agentIds
        const prep1 = await dispatcher.prepare("cid-group-9", "m-rich-1", [], {
          environmentId: "env-local",
          directDispatch: {
            projectId: "proj-1",
            projectName: "orders",
            instructions: "只分析原因不要改代码",
            replyScope: "group",
          },
        });
        const item1 = prep1.items[0]!;
        assert.equal(item1.ok, true);
        assert.equal(item1.name, DIRECT_DISPATCH_NAME);
        assert.ok(item1.threadId);
        assert.equal(item1.agentId, `direct:${item1.threadId}`);
        assert.ok(item1.title?.startsWith("直接派发 · 订单排查群 · "));
        assert.ok(item1.prompt?.includes('HOME="/home/tester" "/opt/dws/dws"'));
        assert.ok(item1.prompt?.includes("--page-all --max-items 100"));
        assert.ok(item1.prompt?.includes('--group "cid-group-9"'));
        assert.ok(item1.prompt?.includes("download-media"));
        assert.ok(item1.prompt?.includes("drive +download"));
        assert.ok(item1.prompt?.includes("m-rich-1"));
        assert.ok(item1.prompt?.includes("media-999"));
        assert.ok(item1.prompt?.includes("之前也出现过锁库存失败"));
        assert.ok(item1.prompt?.includes("读取历史上下文失败"));
        assert.ok(item1.prompt?.includes("只分析原因不要改代码"));
        assert.ok(!item1.prompt?.includes("spawn_agent"));

        // 2. Duplicate track() on the same threadId only sends ONE card
        threadStates.set(item1.threadId!, { status: "running", answer: null });
        const [t1, t2] = await Promise.all([
          dispatcher.track({
            conversationId: "cid-group-9",
            messageId: "m-rich-1",
            agentId: item1.agentId,
            threadId: item1.threadId!,
            environmentId: "env-local",
          }),
          dispatcher.track({
            conversationId: "cid-group-9",
            messageId: "m-rich-1",
            agentId: item1.agentId,
            threadId: item1.threadId!,
            environmentId: "env-local",
          }),
        ]);
        assert.equal(t1.cardSent, true);
        assert.equal(t2.cardSent, true);
        assert.equal(cardCreates.length, 1);

        // Complete item1
        threadStates.set(item1.threadId!, { status: "completed", answer: "定位到锁超时" });
        await waitUntil(() => cardUpdates.length >= 1);
        assert.ok(cardUpdates.length >= 1);

        // 3. Second direct dispatch on same message without calling track() (browser closed) + card creation fails -> fallback split text
        cardShouldFail = true;
        const prep2 = await dispatcher.prepare("cid-group-9", "m-rich-1", [], {
          environmentId: "env-local",
          directDispatch: {
            projectId: "proj-1",
            projectName: "orders",
            replyScope: "group",
          },
        });
        const item2 = prep2.items[0]!;
        assert.notEqual(item2.agentId, item1.agentId);
        const hugeAnswer = `${"详细排查报告第一部分。".repeat(250)}\n\n${"详细排查报告第二部分。".repeat(250)}`;
        threadStates.set(item2.threadId!, { status: "completed", answer: hugeAnswer });
        await waitUntil(() => textSends.length >= 2);
        assert.ok(textSends.length >= 2);
        assert.ok(textSends[0]?.content.startsWith("<@dt-wangwu> (1/"));
        assert.deepEqual(textSends[0]?.atOpenDingTalkIds, ["dt-wangwu"]);
        // Both direct dispatches recorded distinct marks
        assert.ok(
          recordedMarks.some((m) => (m.mark as { agentId: string }).agentId === item1.agentId) &&
            recordedMarks.some((m) => (m.mark as { agentId: string }).agentId === item2.agentId),
        );

        // 4. 1:1 chat dispatching own message sends to peer (dt-peer-pan), not self (dt-self)
        cardShouldFail = false;
        const prepDm = await dispatcher.prepare("cid-dm-1", "m-dm-self", [], {
          environmentId: "env-local",
          directDispatch: { projectId: "proj-1", projectName: "orders", replyScope: "direct" },
        });
        const dmItem = prepDm.items[0]!;
        assert.equal(dmItem.ok, true);
        threadStates.set(dmItem.threadId!, { status: "running", answer: null });
        const dmTrack = await dispatcher.track({
          conversationId: "cid-dm-1",
          messageId: "m-dm-self",
          agentId: dmItem.agentId,
          threadId: dmItem.threadId!,
          environmentId: "env-local",
        });
        assert.equal(dmTrack.cardSent, true);
        const lastCard = cardCreates.at(-1) as { target: { openDingTalkId?: string } };
        assert.equal(lastCard.target.openDingTalkId, "dt-peer-pan");

        // 5. Simulate sidecar restart while dmItem is still running -> recover() resumes and finishes card
        const updatesBeforeRestart = cardUpdates.length;
        dispatcher.dispose();
        const recovered = new DingTalkDispatcher({
          service: fakeService,
          settings: fakeSettings,
          agents: fakeAgents,
          model: fakeModel,
          client: fakeClient,
          progressReader: fakeProgressReader,
          logger,
          dataDir,
          pollIntervalMs: 25,
        });
        try {
          await recovered.recover();
          threadStates.set(dmItem.threadId!, { status: "completed", answer: "重启后恢复完成" });
          await waitUntil(() => cardUpdates.length > updatesBeforeRestart);
          assert.ok(cardUpdates.length > updatesBeforeRestart);
        } finally {
          recovered.dispose();
        }
      } finally {
        dispatcher.dispose();
        await logger.close();
      }
    } finally {
      await tmp.cleanup();
    }
  });

  it("keeps low-frequency tracking past 1h, falls back to text if card expired, and stops after 24h cap", async () => {
    const tmp = await makeTempDir();
    try {
      const dataDir = path.join(tmp.path, "wb-data-long");
      const logger = new Logger(dataDir);
      const cardUpdates: { bizId: string; flowStatus: string; content: string }[] = [];
      const textSends: {
        target: unknown;
        content: string;
        atOpenDingTalkIds?: readonly string[];
      }[] = [];
      let updateCardOk = true;
      let currentNow = 1_760_000_000_000;
      const waiters: Array<() => void> = [];
      const notify = () => {
        for (const fn of waiters.splice(0)) fn();
      };
      const waitUntil = async (predicate: () => boolean) => {
        if (predicate()) return;
        const channel = new MessageChannel();
        channel.port1.on("message", () => undefined);
        try {
          await new Promise<void>((resolve) => {
            const check = () => {
              if (predicate()) resolve();
              else waiters.push(check);
            };
            waiters.push(check);
          });
        } finally {
          channel.port1.close();
          channel.port2.close();
        }
      };

      const fakeMessage = {
        messageId: "m-long-1",
        conversationId: "cid-group-long",
        senderName: "赵六",
        senderId: "dt-zhaoliu",
        createdAt: 1_760_000_000_000,
        text: "请完整回归所有模块",
        unsupported: false,
        mine: false,
      };
      const fakeConv = {
        conversationId: "cid-group-long",
        title: "长任务测试群",
        singleChat: false,
        unreadCount: 0,
        lastMessageAt: 1_760_000_000_000,
        muted: false,
      };
      const fakeService = {
        message: async () => fakeMessage,
        conversation: async () => fakeConv,
        resolveDirectPeerId: async () => null,
        recordDispatch: () => undefined,
        restoreDispatchMarks: () => undefined,
      } as unknown as DingTalkService;

      let cardSeq = 0;
      const fakeClient = {
        testSendMode: async () => false,
        executable: async () => "/opt/dws/dws",
        environment: async () => ({ HOME: "/home/tester" }),
        messages: async () => ({ messages: [], hasMore: false, nextCursor: null, errorCode: null }),
        assertCanSend: async () => undefined,
        sendA2uiCard: async () => {
          cardSeq += 1;
          return { ok: true, bizId: `biz-long-${cardSeq}`, errorCode: null };
        },
        updateA2uiCard: async (input: { bizId: string; flowStatus: string; content: string }) => {
          cardUpdates.push(input);
          notify();
          return { ok: updateCardOk, errorCode: updateCardOk ? null : "card_expired" };
        },
        sendMessage: async (input: {
          target: unknown;
          content: string;
          atOpenDingTalkIds?: readonly string[];
        }) => {
          textSends.push(input);
          notify();
          return { ok: true, openTaskId: "task-long", errorCode: null };
        },
      } as unknown as DingTalkDwsClient;

      const threadStates = new Map<
        string,
        { status: "unknown" | "running" | "completed"; answer: string | null; reads: number }
      >();
      const fakeProgressReader = {
        readThreadProgress: async ({ threadId }: { threadId: string }) => {
          const state = threadStates.get(threadId) ?? {
            status: "unknown" as const,
            answer: null,
            reads: 0,
          };
          state.reads += 1;
          threadStates.set(threadId, state);
          notify();
          return {
            threadId,
            runId: state.status === "unknown" ? null : "run-long",
            status: state.status,
            progress: state.status === "running" ? "正在执行回归测试" : null,
            answer: state.answer,
            error: null,
          };
        },
      };

      const dispatcher = new DingTalkDispatcher({
        service: fakeService,
        settings: { read: async () => ({}) } as unknown as DingTalkAgentSettingsStore,
        agents: {
          listWithSettings: async () => ({ agents: [] }),
        } as unknown as DingTalkAgentCatalog,
        model: { generateContent: async () => null } as unknown as ModelService,
        client: fakeClient,
        progressReader: fakeProgressReader,
        logger,
        dataDir,
        now: () => currentNow,
        pollIntervalMs: 10,
        longRunPollIntervalMs: 25,
        longRunThresholdMs: 60 * 60_000,
        maxTrackingMs: 24 * 60 * 60_000,
      });

      try {
        // 1. Duration formatting past 1 hour in A2UI card
        const longCardJson = dingtalkA2uiUpdate({
          phase: "completed",
          steps: [{ id: "s1", kind: "answer", title: "完成", detail: "已汇总", status: "done" }],
          status: "已完成",
          answer: "长任务回归完成",
          mentions: null,
          startedAt: 1_000,
          finishedAt: 1_000 + 3_720_000, // 1h 2m
        });
        assert.ok(longCardJson.includes("1 小时 2 分"));

        // 2. Task runs past 1h -> does NOT fail at 1h, stays tracking, finishes after 1.5h
        const prep1 = await dispatcher.prepare("cid-group-long", "m-long-1", [], {
          environmentId: "env-local",
          directDispatch: { projectId: "proj-1", projectName: "orders", replyScope: "group" },
        });
        const tid1 = prep1.items[0]!.threadId!;
        threadStates.set(tid1, { status: "running", answer: null, reads: 0 });
        await dispatcher.track({
          conversationId: "cid-group-long",
          messageId: "m-long-1",
          agentId: prep1.items[0]!.agentId,
          threadId: tid1,
          environmentId: "env-local",
        });

        // Advance virtual clock to 75 minutes (> 1h threshold)
        currentNow += 75 * 60_000;
        await waitUntil(() => (threadStates.get(tid1)?.reads ?? 0) >= 2);
        // Must NOT have sent a FINISH timeout update
        assert.equal(
          cardUpdates.some((u) => u.bizId === "biz-long-1" && u.flowStatus === "FINISH"),
          false,
        );

        // Now complete at 90 minutes -> updates card with final answer
        currentNow += 15 * 60_000;
        threadStates.set(tid1, {
          status: "completed",
          answer: "90 分钟长任务已完成",
          reads: threadStates.get(tid1)?.reads ?? 0,
        });
        await waitUntil(() =>
          cardUpdates.some((u) => u.bizId === "biz-long-1" && u.flowStatus === "FINISH"),
        );
        const finish1 = cardUpdates.find(
          (u) => u.bizId === "biz-long-1" && u.flowStatus === "FINISH",
        );
        assert.ok(finish1?.content.includes("90 分钟长任务已完成"));

        // 3. Past 1h and card expired on DingTalk -> falls back to plain message with @mention
        updateCardOk = false;
        const prep2 = await dispatcher.prepare("cid-group-long", "m-long-1", [], {
          environmentId: "env-local",
          directDispatch: { projectId: "proj-1", projectName: "orders", replyScope: "group" },
        });
        const tid2 = prep2.items[0]!.threadId!;
        threadStates.set(tid2, { status: "running", answer: null, reads: 0 });
        await dispatcher.track({
          conversationId: "cid-group-long",
          messageId: "m-long-1",
          agentId: prep2.items[0]!.agentId,
          threadId: tid2,
          environmentId: "env-local",
        });
        currentNow += 2 * 60 * 60_000;
        threadStates.set(tid2, { status: "completed", answer: "卡片过期兜底回复", reads: 0 });
        await waitUntil(() => textSends.length >= 1);
        assert.ok(textSends[0]?.content.includes("<@dt-zhaoliu> 卡片过期兜底回复"));
        assert.deepEqual(textSends[0]?.atOpenDingTalkIds, ["dt-zhaoliu"]);

        // 4. Past 24h cap while still running -> stops tracking with 24h notice
        updateCardOk = true;
        const prep3 = await dispatcher.prepare("cid-group-long", "m-long-1", [], {
          environmentId: "env-local",
          directDispatch: { projectId: "proj-1", projectName: "orders", replyScope: "group" },
        });
        const tid3 = prep3.items[0]!.threadId!;
        threadStates.set(tid3, { status: "running", answer: null, reads: 0 });
        await dispatcher.track({
          conversationId: "cid-group-long",
          messageId: "m-long-1",
          agentId: prep3.items[0]!.agentId,
          threadId: tid3,
          environmentId: "env-local",
        });
        currentNow += 25 * 60 * 60_000;
        await waitUntil(() =>
          cardUpdates.some((u) => u.bizId === "biz-long-3" && u.flowStatus === "FINISH"),
        );
        const finish3 = cardUpdates.find(
          (u) => u.bizId === "biz-long-3" && u.flowStatus === "FINISH",
        );
        assert.ok(finish3?.content.includes("超过 24 小时仍未完成"));
      } finally {
        dispatcher.dispose();
        await logger.close();
      }
    } finally {
      await tmp.cleanup();
    }
  });

  it("syncs mark-read, fallback clear-red-point, deduplication, and mark-all-read via client, service, and HTTP routes", async () => {
    const tmp = await makeTempDir();
    try {
      const { readFile } = await import("node:fs/promises");
      const dwsLog = path.join(tmp.path, "dws-read-sync.log");
      const fakeDws = await writeFakeDws(tmp.path, dwsLog);
      const logger = new Logger(path.join(tmp.path, "logs"));
      const settingsStore = new WorkbenchSettingsStore(tmp.path);
      await settingsStore.update({
        dingtalkDwsExecutable: fakeDws,
        dingtalkHome: tmp.path,
        dingtalkCodexHome: tmp.path,
      });
      const readDtSettings = async (): Promise<DingTalkSettingsView> => {
        const s = await settingsStore.read();
        return {
          dwsVersion: s.dingtalkDwsVersion,
          dwsDownloadUrl: s.dingtalkDwsDownloadUrl,
          dwsSha256: s.dingtalkDwsSha256,
          dwsChecksumsUrl: s.dingtalkDwsChecksumsUrl,
          dwsExecutable: s.dingtalkDwsExecutable,
          home: s.dingtalkHome ?? tmp.path,
          codexHome: s.dingtalkCodexHome ?? tmp.path,
        };
      };
      const installer = new DingTalkDwsInstaller({
        dataDir: tmp.path,
        logger,
        getSettings: readDtSettings,
      });
      let currentNow = 1_760_000_010_000;
      const client = new DingTalkDwsClient({
        dataDir: tmp.path,
        logger,
        getSettings: readDtSettings,
        installer,
        sendPolicy: { environment: {}, readParentEnvironment: async () => "" },
      });
      const service = new DingTalkService({
        logger,
        client,
        installer,
        now: () => currentNow,
      });

      const readCalls = async (): Promise<string[][]> => {
        const raw = await readFile(dwsLog, "utf8").catch(() => "");
        return raw
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as string[]);
      };

      const fakeT3 = await startFakeServer((req, res) => {
        if (req.url === "/api/auth/session") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              authenticated: true,
              permissions: ["orchestration:read", "orchestration:operate"],
            }),
          );
          return;
        }
        if (req.url === "/.well-known/t3/environment") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ environmentId: "env-local" }));
          return;
        }
        res.writeHead(404).end();
      });

      const dbPath = path.join(tmp.path, "statev2.sqlite");
      createSyntheticProgressDb(dbPath).close();
      const agentSettings = new DingTalkAgentSettingsStore(tmp.path);
      const agentCatalog = new DingTalkAgentCatalog({
        getSettings: readDtSettings,
        magpie: null,
        logger,
      });
      const dispatcher = new DingTalkDispatcher({
        service,
        settings: agentSettings,
        agents: agentCatalog,
        model: { generateContent: async () => null },
        client,
        progressReader: new ThreadProgressReader(dbPath),
        logger,
      });
      const mentions = new DingTalkMentionService({
        service,
        client,
        getDwsCommand: () => fakeDws,
      });

      const config: SidecarConfig = {
        host: "127.0.0.1",
        port: 0,
        t3ServerOrigin: fakeT3.origin,
        allowedOrigins: [],
        trustedProxyProto: false,
        t3StateDir: tmp.path,
        t3DatabasePath: dbPath,
        homeDir: tmp.path,
        magpieBaseUrl: "http://127.0.0.1:1",
        magpieWebKey: null,
        magpieConfigDir: path.join(tmp.path, "mc"),
        magpieLibraryDir: path.join(tmp.path, "ml"),
        workbenchDataDir: tmp.path,
        githubToken: null,
        geminiTestOrigin: null,
        fetchTimeoutMs: 5_000,
      };
      const server = createServer({
        config,
        skills: {} as SkillsShService,
        installer: {} as Installer,
        auth: new SessionAuthenticator({ origin: fakeT3.origin, timeoutMs: 5_000 }),
        localEnvironment: new LocalEnvironmentResolver({ origin: fakeT3.origin, timeoutMs: 5_000 }),
        threadLaunchRelations: {
          listForThread: async ({ threadId }) => ({ threadId, relations: [], truncated: false }),
        },
        settingsStore,
        modelService: new ModelService({
          secrets: new SecretStore(tmp.path),
          logger,
          getSettings: () => settingsStore.read(),
        }),
        dingtalk: {
          installer,
          client,
          service,
          agentSettings,
          agentCatalog,
          dispatcher,
          mentions,
        },
      });
      const bound = await listen(server);

      const postJson = (route: string, body: unknown) =>
        fetch(`${bound.origin}${route}`, {
          method: "POST",
          headers: {
            origin: bound.origin,
            cookie: "sid=ok",
            "content-type": "application/json",
          },
          body: JSON.stringify(body),
        });

      try {
        // Warm conversations list so cid-group-1 is in liveStore with unreadCount=2
        const listBefore = await service.conversations();
        assert.equal(listBefore.conversations[0]?.conversationId, "cid-group-1");
        assert.equal(listBefore.conversations[0]?.unreadCount, 2);

        const streamEvents: string[] = [];
        const unsub = service.subscribe((ev) => streamEvents.push(ev.type));

        // 1. Method & body validation on routes
        const getMarkRead = await fetch(`${bound.origin}/api/workbench/dingtalk/mark-read`, {
          headers: { origin: bound.origin, cookie: "sid=ok" },
        });
        assert.equal(getMarkRead.status, 405);
        const getMarkAll = await fetch(`${bound.origin}/api/workbench/dingtalk/mark-all-read`, {
          headers: { origin: bound.origin, cookie: "sid=ok" },
        });
        assert.equal(getMarkAll.status, 405);

        const missingCid = await postJson("/api/workbench/dingtalk/mark-read", {
          environmentId: "env-local",
        });
        assert.equal(missingCid.status, 400);

        const badMsgId = await postJson("/api/workbench/dingtalk/mark-read", {
          environmentId: "env-local",
          conversationId: "cid-group-1",
          messageId: 123,
        });
        assert.equal(badMsgId.status, 400);

        const badTimestamp = await postJson("/api/workbench/dingtalk/mark-read", {
          environmentId: "env-local",
          conversationId: "cid-group-1",
          lastMessageAt: -5,
        });
        assert.equal(badTimestamp.status, 400);

        // 2. mark-read with real messageId -> calls dws chat mark-read & clears unread
        const firstRead = await postJson("/api/workbench/dingtalk/mark-read", {
          environmentId: "env-local",
          conversationId: "cid-group-1",
          messageId: "m-1",
          lastMessageAt: 1_760_000_000_000,
        });
        assert.equal(firstRead.status, 200);
        const firstBody = (await firstRead.json()) as {
          ok: boolean;
          mode: string;
          deduplicated: boolean;
          unreadCount: number;
          messageId: string | null;
        };
        assert.equal(firstBody.ok, true);
        assert.equal(firstBody.mode, "mark-read");
        assert.equal(firstBody.deduplicated, false);
        assert.equal(firstBody.unreadCount, 0);
        assert.equal(firstBody.messageId, "m-1");
        assert.ok(streamEvents.includes("conversations"));

        // 3. Duplicate mark-read with same (conversationId, messageId) -> deduplicated, no extra dws call
        const callsAfterFirst = (await readCalls()).filter(
          (args) => args[0] === "chat" && args[1] === "mark-read",
        );
        assert.equal(callsAfterFirst.length, 1);
        assert.deepEqual(callsAfterFirst[0], [
          "chat",
          "mark-read",
          "--conversation-id",
          "cid-group-1",
          "--message-id",
          "m-1",
          "--format",
          "json",
        ]);

        const secondRead = await postJson("/api/workbench/dingtalk/mark-read", {
          environmentId: "env-local",
          conversationId: "cid-group-1",
          messageId: "m-1",
          lastMessageAt: 1_760_000_000_000,
        });
        assert.equal(secondRead.status, 200);
        const secondBody = (await secondRead.json()) as { deduplicated: boolean };
        assert.equal(secondBody.deduplicated, true);
        assert.equal(
          (await readCalls()).filter((args) => args[0] === "chat" && args[1] === "mark-read")
            .length,
          1,
        );

        // 4. force: true bypasses sequential cache for explicit manual re-sync
        const forcedRead = await postJson("/api/workbench/dingtalk/mark-read", {
          environmentId: "env-local",
          conversationId: "cid-group-1",
          messageId: "m-1",
          force: true,
        });
        assert.equal(forcedRead.status, 200);
        const forcedBody = (await forcedRead.json()) as { deduplicated: boolean };
        assert.equal(forcedBody.deduplicated, false);
        assert.equal(
          (await readCalls()).filter((args) => args[0] === "chat" && args[1] === "mark-read")
            .length,
          2,
        );

        // 5. Failed mark-read returns 502 and is NOT cached as synced
        const failedRead = await postJson("/api/workbench/dingtalk/mark-read", {
          environmentId: "env-local",
          conversationId: "cid-group-1",
          messageId: "m-fail",
        });
        assert.equal(failedRead.status, 502);
        const retryFailedRead = await postJson("/api/workbench/dingtalk/mark-read", {
          environmentId: "env-local",
          conversationId: "cid-group-1",
          messageId: "m-fail",
        });
        assert.equal(retryFailedRead.status, 502);
        assert.equal(
          (await readCalls()).filter(
            (args) => args[0] === "chat" && args[1] === "mark-read" && args.includes("m-fail"),
          ).length,
          2,
        );

        // 6. Missing messageId or synthetic local-send: messageId falls back to clear-red-point + debounces
        const fallbackRead = await postJson("/api/workbench/dingtalk/mark-read", {
          environmentId: "env-local",
          conversationId: "cid-group-1",
          messageId: "local-send:task-1",
        });
        assert.equal(fallbackRead.status, 200);
        const fallbackBody = (await fallbackRead.json()) as {
          mode: string;
          messageId: string | null;
          deduplicated: boolean;
        };
        assert.equal(fallbackBody.mode, "clear-red-point");
        assert.equal(fallbackBody.messageId, null);
        assert.equal(fallbackBody.deduplicated, false);

        // Immediate repeat without messageId within debounce window is deduplicated
        const fallbackDup = await postJson("/api/workbench/dingtalk/mark-read", {
          environmentId: "env-local",
          conversationId: "cid-group-1",
        });
        assert.equal(fallbackDup.status, 200);
        const fallbackDupBody = (await fallbackDup.json()) as { deduplicated: boolean };
        assert.equal(fallbackDupBody.deduplicated, true);
        const clearPointCalls = (await readCalls()).filter(
          (args) => args[0] === "chat" && args[1] === "clear-red-point",
        );
        assert.equal(clearPointCalls.length, 1);
        assert.deepEqual(clearPointCalls[0], [
          "chat",
          "clear-red-point",
          "--conversation-id",
          "cid-group-1",
          "--format",
          "json",
        ]);

        // 7. Concurrent in-flight markRead calls share one dws invocation
        const [conc1, conc2] = await Promise.all([
          service.markRead({ conversationId: "cid-group-1", messageId: "m-concurrent" }),
          service.markRead({ conversationId: "cid-group-1", messageId: "m-concurrent" }),
        ]);
        assert.equal(conc1.ok, true);
        assert.equal(conc2.ok, true);
        assert.equal(
          (await readCalls()).filter(
            (args) =>
              args[0] === "chat" && args[1] === "mark-read" && args.includes("m-concurrent"),
          ).length,
          1,
        );

        // 8. Backward compatibility: mark-viewed still returns 200 {}
        const viewedRes = await postJson("/api/workbench/dingtalk/mark-viewed", {
          environmentId: "env-local",
          conversationId: "cid-group-1",
          lastMessageAt: 1_760_000_000_000,
          active: true,
        });
        assert.equal(viewedRes.status, 200);
        assert.deepEqual(await viewedRes.json(), {});

        // 9. mark-all-read calls clear-all-red-point and clears all local unread state
        currentNow += 5_000;
        const freshStore = new DingTalkLiveStore();
        freshStore.applyConversations(
          [
            {
              conversationId: "cid-a",
              title: "群 A",
              singleChat: false,
              unreadCount: 3,
              lastMessageAt: 1_760_000_000_000,
              muted: false,
              atMe: true,
            },
            {
              conversationId: "cid-b",
              title: "群 B",
              singleChat: true,
              unreadCount: 1,
              lastMessageAt: 1_760_000_001_000,
              muted: false,
            },
          ],
          { now: currentNow },
        );
        assert.equal(freshStore.markAllViewed(currentNow), 2);
        assert.equal(freshStore.effectiveUnreadCount("cid-a"), 0);
        assert.equal(freshStore.effectiveUnreadCount("cid-b"), 0);
        assert.equal(freshStore.row("cid-a")?.atMe, false);

        const markAllRes = await postJson("/api/workbench/dingtalk/mark-all-read", {
          environmentId: "env-local",
        });
        assert.equal(markAllRes.status, 200);
        const markAllBody = (await markAllRes.json()) as { ok: boolean; clearedCount: number };
        assert.equal(markAllBody.ok, true);
        const clearAllCalls = (await readCalls()).filter(
          (args) => args[0] === "chat" && args[1] === "clear-all-red-point",
        );
        assert.equal(clearAllCalls.length, 1);
        assert.deepEqual(clearAllCalls[0], ["chat", "clear-all-red-point", "--format", "json"]);

        unsub();
      } finally {
        dispatcher.dispose();
        mentions.dispose();
        await service.dispose();
        await client.dispose();
        await logger.close();
        await bound.close();
        await fakeT3.close();
      }

      // 10. Restricted allowlist blocks non-allowlisted mark-read and blocks mark-all-read with 403
      const restrictedClient = new DingTalkDwsClient({
        dataDir: tmp.path,
        logger: new Logger(path.join(tmp.path, "logs-r")),
        getSettings: readDtSettings,
        installer,
        sendPolicy: {
          environment: { [SEND_ALLOWLIST_ENV]: "cid-allowed" },
          readParentEnvironment: async () => "",
        },
      });
      const restrictedService = new DingTalkService({
        logger: new Logger(path.join(tmp.path, "logs-rs")),
        client: restrictedClient,
        installer,
      });
      try {
        const okAllowed = await restrictedService.markRead({
          conversationId: "cid-allowed",
          messageId: "m-100",
        });
        assert.equal(okAllowed.ok, true);
        await assert.rejects(
          () =>
            restrictedService.markRead({
              conversationId: "cid-blocked",
              messageId: "m-101",
            }),
          { code: "dingtalk_send_not_allowed", status: 403 },
        );
        await assert.rejects(() => restrictedService.markAllRead(), {
          code: "dingtalk_send_not_allowed",
          status: 403,
        });
      } finally {
        await restrictedService.dispose();
        await restrictedClient.dispose();
      }
    } finally {
      await tmp.cleanup();
    }
  });

  it("enforces DingTalkSendPolicy allowlist for --msg-type file sends and markdown image sends", async () => {
    const policy = new DingTalkSendPolicy({
      environment: { [SEND_ALLOWLIST_ENV]: "cid-allowed" },
      readParentEnvironment: async () => "",
    });

    const allowedFileArgs = await policy.prepare([
      "chat",
      "message",
      "send",
      "--ai-tag=false",
      "--conversation-id",
      "cid-allowed",
      "--msg-type",
      "file",
      "--file",
      "/tmp/report.pdf",
      "--timeout",
      "300",
      "--yes",
    ]);
    assert.deepEqual(allowedFileArgs, [
      "chat",
      "message",
      "send",
      "--ai-tag=false",
      "--conversation-id",
      "cid-allowed",
      "--msg-type",
      "file",
      "--file",
      "/tmp/report.pdf",
      "--timeout",
      "300",
      "--yes",
    ]);

    const allowedInlineImageArgs = await policy.prepare([
      "chat",
      "message",
      "send",
      "--ai-tag=false",
      "--conversation-id",
      "cid-allowed",
      "--content",
      "![图片](/tmp/image-1.png)",
      "--timeout",
      "60",
      "--yes",
    ]);
    assert.equal(
      allowedInlineImageArgs[allowedInlineImageArgs.indexOf("--content") + 1],
      `${TEST_MESSAGE_PREFIX}![图片](/tmp/image-1.png)`,
    );

    await assert.rejects(
      () =>
        policy.prepare([
          "chat",
          "message",
          "send",
          "--conversation-id",
          "cid-blocked",
          "--msg-type",
          "file",
          "--file",
          "/tmp/report.pdf",
          "--yes",
        ]),
      { code: "dingtalk_send_not_allowed", status: 403 },
    );
    await assert.rejects(
      () =>
        policy.prepare([
          "chat",
          "message",
          "send",
          "--open-dingtalk-id",
          "dt-user-1",
          "--msg-type",
          "file",
          "--file",
          "/tmp/report.pdf",
          "--yes",
        ]),
      { code: "dingtalk_send_not_allowed", status: 403 },
    );
    await assert.rejects(
      () =>
        policy.prepare([
          "chat",
          "message",
          "send",
          "--user",
          "u-1",
          "--msg-type",
          "file",
          "--file",
          "/tmp/report.pdf",
          "--yes",
        ]),
      { code: "dingtalk_send_not_allowed", status: 403 },
    );
    await assert.rejects(
      () =>
        policy.prepare([
          "chat",
          "message",
          "send",
          "--conversation-id",
          "cid-allowed",
          "--msg-type",
          "file",
          "--yes",
        ]),
      { code: "dingtalk_send_not_allowed", status: 403 },
    );
  });

  it("streams browser-local image/file uploads, validates CSRF/magic/size/TTL/binding, and handles mixed & partial-failure sends", async () => {
    const tmp = await makeTempDir();
    try {
      const { readFile } = await import("node:fs/promises");
      const dwsLog = path.join(tmp.path, "dws-media-send.log");
      const failFlagPath = path.join(tmp.path, "fail-once.flag");
      await writeFile(failFlagPath, "1", "utf8");

      const fakeDws = path.join(tmp.path, "fake-dws-media.mjs");
      await writeFile(
        fakeDws,
        `#!/usr/bin/env node
import { appendFileSync, existsSync, unlinkSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(dwsLog)}, JSON.stringify(args) + "\\n");
const out = (v) => process.stdout.write(JSON.stringify(v));
if (args[0] === "--version") {
  process.stdout.write("dws version v1.0.68\\n");
} else if (args[0] === "auth" && args[1] === "status") {
  out({ authenticated: true, user_id: "u-self", user_name: "测试用户", corp_name: "测试企业" });
} else if (args[0] === "chat" && args[1] === "message" && args[2] === "list-unread-conversations") {
  out({
    result: {
      conversations: [
        { openConversationId: "cid-group-1", title: "普通群", singleChat: false, unreadPoint: 0, lastMsgCreateAt: 1760000000000, notificationOff: 0 },
      ],
    },
  });
} else if (args[0] === "chat" && args[1] === "+conversation-info") {
  const idx = args.indexOf("--group");
  const cid = idx >= 0 ? args[idx + 1] : "cid-group-1";
  out({
    result: {
      conversationInfo: { openConversationId: cid, title: "普通群", singleChat: false, memberCount: 3, groupType: "normal" },
    },
  });
} else if (args[0] === "chat" && args[1] === "message" && args[2] === "list") {
  out({ messages: [], hasMore: false });
} else if (args[0] === "chat" && args[1] === "message" && args[2] === "send") {
  const fileIdx = args.indexOf("--file");
  if (fileIdx >= 0) {
    const filePath = args[fileIdx + 1] || "";
    if (!existsSync(filePath)) {
      out({ success: false, error: { code: "file_missing", message: "missing file" } });
      process.exit(0);
    }
    if (filePath.includes("flaky.pdf") && existsSync(${JSON.stringify(failFlagPath)})) {
      unlinkSync(${JSON.stringify(failFlagPath)});
      out({ success: false, error: { code: "upload_timeout", message: "simulated file failure" } });
      process.exit(0);
    }
    out({ success: true, openTaskId: "task-file-ok" });
  } else {
    out({ success: true, openTaskId: "task-msg-ok" });
  }
} else {
  out({ success: true });
}
`,
        { mode: 0o755 },
      );
      await chmod(fakeDws, 0o755);

      const uploadRoot = path.join(tmp.path, "staged-uploads");
      await mkdir(uploadRoot, { recursive: true });
      let currentNow = 1_760_000_000_000;
      const uploadStore = new DingTalkUploadStore({
        now: () => currentNow,
        ttlMs: 10 * 60_000,
        maxPending: 20,
        baseTempDir: uploadRoot,
        sweepIntervalMs: 60_000,
      });

      const logger = new Logger(path.join(tmp.path, "logs"));
      const settingsStore = new WorkbenchSettingsStore(tmp.path);
      await settingsStore.update({
        dingtalkDwsExecutable: fakeDws,
        dingtalkHome: tmp.path,
        dingtalkCodexHome: tmp.path,
      });
      const readDtSettings = async (): Promise<DingTalkSettingsView> => {
        const s = await settingsStore.read();
        return {
          dwsVersion: s.dingtalkDwsVersion,
          dwsDownloadUrl: s.dingtalkDwsDownloadUrl,
          dwsSha256: s.dingtalkDwsSha256,
          dwsChecksumsUrl: s.dingtalkDwsChecksumsUrl,
          dwsExecutable: s.dingtalkDwsExecutable,
          home: s.dingtalkHome ?? tmp.path,
          codexHome: s.dingtalkCodexHome ?? tmp.path,
        };
      };
      const installer = new DingTalkDwsInstaller({
        dataDir: tmp.path,
        logger,
        getSettings: readDtSettings,
      });
      const client = new DingTalkDwsClient({
        dataDir: tmp.path,
        logger,
        getSettings: readDtSettings,
        installer,
        sendPolicy: { environment: {}, readParentEnvironment: async () => "" },
      });
      const service = new DingTalkService({
        logger,
        client,
        installer,
        now: () => currentNow,
        uploadStore,
      });

      const fakeT3 = await startFakeServer((req, res) => {
        if (req.url === "/api/auth/session") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              authenticated: true,
              permissions: ["orchestration:read", "orchestration:operate"],
            }),
          );
          return;
        }
        if (req.url === "/.well-known/t3/environment") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ environmentId: "env-local" }));
          return;
        }
        res.writeHead(404).end();
      });

      const dbPath = path.join(tmp.path, "statev2.sqlite");
      createSyntheticProgressDb(dbPath).close();
      const agentSettings = new DingTalkAgentSettingsStore(tmp.path);
      const agentCatalog = new DingTalkAgentCatalog({
        getSettings: readDtSettings,
        magpie: null,
        logger,
      });
      const dispatcher = new DingTalkDispatcher({
        service,
        settings: agentSettings,
        agents: agentCatalog,
        model: { generateContent: async () => null },
        client,
        progressReader: new ThreadProgressReader(dbPath),
        logger,
      });
      const mentions = new DingTalkMentionService({
        service,
        client,
        getDwsCommand: () => fakeDws,
      });
      const config: SidecarConfig = {
        host: "127.0.0.1",
        port: 0,
        t3ServerOrigin: fakeT3.origin,
        allowedOrigins: [],
        trustedProxyProto: false,
        t3StateDir: tmp.path,
        t3DatabasePath: dbPath,
        homeDir: tmp.path,
        magpieBaseUrl: "http://127.0.0.1:1",
        magpieWebKey: null,
        magpieConfigDir: path.join(tmp.path, "mc"),
        magpieLibraryDir: path.join(tmp.path, "ml"),
        workbenchDataDir: tmp.path,
        githubToken: null,
        geminiTestOrigin: null,
        fetchTimeoutMs: 5_000,
      };
      const server = createServer({
        config,
        skills: {} as SkillsShService,
        installer: {} as Installer,
        auth: new SessionAuthenticator({ origin: fakeT3.origin, timeoutMs: 5_000 }),
        localEnvironment: new LocalEnvironmentResolver({ origin: fakeT3.origin, timeoutMs: 5_000 }),
        threadLaunchRelations: {
          listForThread: async ({ threadId }) => ({ threadId, relations: [], truncated: false }),
        },
        settingsStore,
        modelService: new ModelService({
          secrets: new SecretStore(tmp.path),
          logger,
          getSettings: () => settingsStore.read(),
        }),
        dingtalk: {
          installer,
          client,
          service,
          agentSettings,
          agentCatalog,
          dispatcher,
          mentions,
        },
      });
      const bound = await listen(server);

      const PNG_BYTES = Buffer.from([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44,
        0x52,
      ]);
      const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
      const WEBP_BYTES = Buffer.from("RIFF\x24\x00\x00\x00WEBPVP8 ", "latin1");

      const uploadRaw = (input: {
        kind: string;
        conversationId?: string;
        environmentId?: string;
        contentType?: string;
        fileName?: string;
        mime?: string;
        body: Buffer;
      }) => {
        const params = new URLSearchParams({
          environmentId: input.environmentId ?? "env-local",
          conversationId: input.conversationId ?? "cid-group-1",
          kind: input.kind,
        });
        const headers: Record<string, string> = {
          origin: bound.origin,
          cookie: "sid=ok",
          "content-type": input.contentType ?? "application/octet-stream",
        };
        if (input.fileName !== undefined) {
          headers["x-workbench-filename"] = encodeURIComponent(input.fileName);
        }
        if (input.mime !== undefined) {
          headers["x-workbench-mime"] = input.mime;
        }
        return fetch(`${bound.origin}/api/workbench/dingtalk/upload?${params.toString()}`, {
          method: "POST",
          headers,
          body: new Uint8Array(input.body),
        });
      };

      const postSend = (body: unknown) =>
        fetch(`${bound.origin}/api/workbench/dingtalk/send`, {
          method: "POST",
          headers: {
            origin: bound.origin,
            cookie: "sid=ok",
            "content-type": "application/json",
          },
          body: JSON.stringify(body),
        });

      const readDwsCalls = async (): Promise<string[][]> => {
        const raw = await readFile(dwsLog, "utf8").catch(() => "");
        return raw
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as string[]);
      };

      try {
        // 1. Filename sanitization edge cases
        assert.equal(sanitizeUploadFileName("../../etc/passwd"), "passwd");
        assert.equal(
          sanitizeUploadFileName(encodeURIComponent("C:\\Users\\demo\\中文报告 (终版).xlsx")),
          "中文报告 (终版).xlsx",
        );
        assert.equal(sanitizeUploadFileName(".."), "attachment.bin");
        assert.equal(sanitizeUploadFileName("bad\u0000\nname..pdf"), "badname.pdf");

        // 2. CSRF protection: reject simple Content-Types with 415
        for (const badType of [
          "text/plain",
          "application/x-www-form-urlencoded",
          "multipart/form-data; boundary=abc",
          "application/json",
        ]) {
          const res = await uploadRaw({ kind: "image", contentType: badType, body: PNG_BYTES });
          assert.equal(res.status, 415);
        }

        // 3. Reject empty upload (400) and spoofed image magic bytes (400), deleting temp files
        const emptyRes = await uploadRaw({
          kind: "file",
          fileName: "empty.txt",
          body: Buffer.alloc(0),
        });
        assert.equal(emptyRes.status, 400);

        const spoofedRes = await uploadRaw({
          kind: "image",
          fileName: "fake.png",
          mime: "image/png",
          body: Buffer.from("<html>not really a png</html>"),
        });
        assert.equal(spoofedRes.status, 400);
        const spoofedBody = (await spoofedRes.json()) as { error: { code: string } };
        assert.equal(spoofedBody.error.code, "invalid_image");
        assert.equal(uploadStore.size(), 0);

        // 4. Reject oversized image (> 10 MiB) with 413 (both content-length and chunked streaming)
        const overLimitBuffer = Buffer.alloc(MAX_IMAGE_UPLOAD_BYTES + 1024);
        PNG_BYTES.copy(overLimitBuffer);
        const oversizedRes = await uploadRaw({
          kind: "image",
          fileName: "huge.png",
          body: overLimitBuffer,
        });
        assert.equal(oversizedRes.status, 413);

        // Streamed chunked overflow without content-length header directly into uploadStore
        const streamedOverflow = Readable.from([
          PNG_BYTES,
          Buffer.alloc(6 * 1024 * 1024),
          Buffer.alloc(5 * 1024 * 1024),
        ]) as unknown as IncomingMessage;
        (streamedOverflow as { headers: Record<string, string> }).headers = {};
        await assert.rejects(
          () =>
            uploadStore.stageStream({
              request: streamedOverflow,
              environmentId: "env-local",
              conversationId: "cid-group-1",
              kind: "image",
              rawFileName: "streamed.png",
            }),
          { code: "payload_too_large", status: 413 },
        );
        assert.equal(uploadStore.size(), 0);

        // 5. Valid PNG upload: safe fixed filename on disk, 0o700 dir, DELETE removes temp dir
        const pngRes = await uploadRaw({
          kind: "image",
          fileName: "evil](http://x)截图.png",
          mime: "image/png",
          body: PNG_BYTES,
        });
        assert.equal(pngRes.status, 200);
        const pngMeta = (await pngRes.json()) as {
          uploadId: string;
          kind: string;
          mimeType: string;
          sizeBytes: number;
        };
        assert.equal(pngMeta.kind, "image");
        assert.equal(pngMeta.mimeType, "image/png");
        assert.equal(pngMeta.sizeBytes, PNG_BYTES.length);
        const pngStaged = uploadStore.get(pngMeta.uploadId)!;
        assert.ok(pngStaged);
        assert.equal(path.basename(pngStaged.filePath), `image-${pngMeta.uploadId}.png`);
        const dirStat = await stat(pngStaged.dirPath);
        assert.equal(dirStat.mode & 0o777, 0o700);

        // Delete staged upload via DELETE endpoint
        const delRes = await fetch(
          `${bound.origin}/api/workbench/dingtalk/upload?environmentId=env-local&conversationId=cid-group-1&uploadId=${encodeURIComponent(pngMeta.uploadId)}`,
          { method: "DELETE", headers: { origin: bound.origin, cookie: "sid=ok" } },
        );
        assert.equal(delRes.status, 200);
        assert.equal(uploadStore.get(pngMeta.uploadId), null);
        await assert.rejects(() => access(pngStaged.dirPath));

        // 6. Pure image send (empty text) + conversation/kind binding check
        const pureImgRes = await uploadRaw({
          kind: "image",
          fileName: "shot.webp",
          body: WEBP_BYTES,
        });
        assert.equal(pureImgRes.status, 200);
        const pureImg = (await pureImgRes.json()) as { uploadId: string; mimeType: string };
        assert.equal(pureImg.mimeType, "image/webp");
        const pureImgDir = uploadStore.get(pureImg.uploadId)!.dirPath;

        // Wrong conversationId rejected with 400
        const wrongConvRes = await postSend({
          environmentId: "env-local",
          conversationId: "cid-other",
          text: "",
          imageUploadIds: [pureImg.uploadId],
        });
        assert.equal(wrongConvRes.status, 400);

        // Wrong kind (passing image uploadId in fileUploadIds) rejected with 400
        const wrongKindRes = await postSend({
          environmentId: "env-local",
          conversationId: "cid-group-1",
          text: "",
          fileUploadIds: [pureImg.uploadId],
        });
        assert.equal(wrongKindRes.status, 400);

        // Pure image send succeeds & cleans up temp dir
        const pureSendRes = await postSend({
          environmentId: "env-local",
          conversationId: "cid-group-1",
          text: "",
          imageUploadIds: [pureImg.uploadId],
        });
        assert.equal(pureSendRes.status, 200);
        const pureSendBody = (await pureSendRes.json()) as {
          ok: boolean;
          textSent: boolean;
          sentImageUploadIds: string[];
          sentFileUploadIds: string[];
          failedItems: unknown[];
        };
        assert.equal(pureSendBody.ok, true);
        assert.equal(pureSendBody.textSent, false);
        assert.deepEqual(pureSendBody.sentImageUploadIds, [pureImg.uploadId]);
        assert.deepEqual(pureSendBody.sentFileUploadIds, []);
        assert.deepEqual(pureSendBody.failedItems, []);
        await assert.rejects(() => access(pureImgDir));

        const callsAfterPure = await readDwsCalls();
        const pureSendCall = callsAfterPure.findLast(
          (args) => args[0] === "chat" && args[1] === "message" && args[2] === "send",
        );
        assert.ok(pureSendCall);
        assert.equal(pureSendCall[pureSendCall.indexOf("--timeout") + 1], "60");
        assert.match(
          pureSendCall[pureSendCall.indexOf("--content") + 1] ?? "",
          /^!\[图片\]\(.+\/image-.+\.webp\)$/u,
        );

        // 7. Text + 3 inline images + @mention, and > 3 images rejected with 400
        const threeIds: string[] = [];
        for (const [idx, bytes] of [PNG_BYTES, JPEG_BYTES, WEBP_BYTES].entries()) {
          const r = await uploadRaw({ kind: "image", fileName: `p${idx}.png`, body: bytes });
          assert.equal(r.status, 200);
          threeIds.push(((await r.json()) as { uploadId: string }).uploadId);
        }
        const fourthRes = await uploadRaw({ kind: "image", fileName: "p4.png", body: PNG_BYTES });
        const fourthId = ((await fourthRes.json()) as { uploadId: string }).uploadId;

        const tooManyRes = await postSend({
          environmentId: "env-local",
          conversationId: "cid-group-1",
          text: "超过三张",
          imageUploadIds: [...threeIds, fourthId],
        });
        assert.equal(tooManyRes.status, 400);
        const tooManyBody = (await tooManyRes.json()) as { error: { code: string } };
        assert.equal(tooManyBody.error.code, "too_many_images");

        const multiImgSendRes = await postSend({
          environmentId: "env-local",
          conversationId: "cid-group-1",
          text: "@张三 请看这三张截图",
          mentions: [{ openDingTalkId: "dt-user-1", name: "张三" }],
          imageUploadIds: threeIds,
        });
        assert.equal(multiImgSendRes.status, 200);
        const callsAfterThree = await readDwsCalls();
        const threeCall = callsAfterThree.findLast(
          (args) => args[0] === "chat" && args[1] === "message" && args[2] === "send",
        );
        assert.ok(threeCall);
        assert.equal(threeCall[threeCall.indexOf("--at-open-dingtalk-ids") + 1], "dt-user-1");
        const threeContent = threeCall[threeCall.indexOf("--content") + 1] ?? "";
        assert.ok(threeContent.startsWith("<@dt-user-1> 请看这三张截图\n\n"));
        assert.equal((threeContent.match(/!\[图片\]\(/gu) ?? []).length, 3);

        // 8. Mixed text + image + 2 files: partial failure preserves failed file on disk for retry
        const goodFileRes = await uploadRaw({
          kind: "file",
          fileName: "需求方案.txt",
          mime: "text/plain",
          body: Buffer.from("需求内容"),
        });
        const goodFile = (await goodFileRes.json()) as { uploadId: string; name: string };
        assert.equal(goodFile.name, "需求方案.txt");
        const goodFileDir = uploadStore.get(goodFile.uploadId)!.dirPath;

        const flakyFileRes = await uploadRaw({
          kind: "file",
          fileName: "flaky.pdf",
          mime: "application/pdf",
          body: Buffer.from("%PDF-1.7 test"),
        });
        const flakyFile = (await flakyFileRes.json()) as { uploadId: string; name: string };
        const flakyFileRecord = uploadStore.get(flakyFile.uploadId)!;

        const mixedRes = await postSend({
          environmentId: "env-local",
          conversationId: "cid-group-1",
          text: "附件请查收",
          imageUploadIds: [fourthId],
          fileUploadIds: [goodFile.uploadId, flakyFile.uploadId],
        });
        assert.equal(mixedRes.status, 200);
        const mixedBody = (await mixedRes.json()) as {
          ok: boolean;
          textSent: boolean;
          sentImageUploadIds: string[];
          sentFileUploadIds: string[];
          failedItems: { kind: string; uploadId?: string; name?: string; errorCode: string }[];
        };
        assert.equal(mixedBody.ok, false);
        assert.equal(mixedBody.textSent, true);
        assert.deepEqual(mixedBody.sentImageUploadIds, [fourthId]);
        assert.deepEqual(mixedBody.sentFileUploadIds, [goodFile.uploadId]);
        assert.equal(mixedBody.failedItems.length, 1);
        assert.equal(mixedBody.failedItems[0]?.uploadId, flakyFile.uploadId);
        assert.equal(mixedBody.failedItems[0]?.errorCode, "upload_timeout");

        // Good file temp dir cleaned up, failed file STILL exists on disk for retry
        await assert.rejects(() => access(goodFileDir));
        await access(flakyFileRecord.filePath);

        // Verify dws was invoked with --msg-type file --file <path-with-sanitized-basename> --timeout 300
        const callsAfterMixed = await readDwsCalls();
        const goodFileCall = callsAfterMixed.find(
          (args) =>
            args.includes("--msg-type") &&
            args.includes("file") &&
            args.some((arg) => arg.endsWith("/需求方案.txt")),
        );
        assert.ok(goodFileCall);
        assert.equal(goodFileCall[goodFileCall.indexOf("--timeout") + 1], "300");

        // Retry ONLY the failed file without re-uploading -> succeeds and deletes temp dir!
        const retryRes = await postSend({
          environmentId: "env-local",
          conversationId: "cid-group-1",
          text: "",
          fileUploadIds: [flakyFile.uploadId],
        });
        assert.equal(retryRes.status, 200);
        const retryBody = (await retryRes.json()) as { ok: boolean; sentFileUploadIds: string[] };
        assert.equal(retryBody.ok, true);
        assert.deepEqual(retryBody.sentFileUploadIds, [flakyFile.uploadId]);
        await assert.rejects(() => access(flakyFileRecord.dirPath));

        // 9. TTL expiration sweep & dispose cleanup
        const ttlFileRes = await uploadRaw({
          kind: "file",
          fileName: "ttl.txt",
          body: Buffer.from("expire me"),
        });
        const ttlFileId = ((await ttlFileRes.json()) as { uploadId: string }).uploadId;
        const ttlFileDir = uploadStore.get(ttlFileId)!.dirPath;
        currentNow += 11 * 60_000;
        const expiredSend = await postSend({
          environmentId: "env-local",
          conversationId: "cid-group-1",
          text: "",
          fileUploadIds: [ttlFileId],
        });
        assert.equal(expiredSend.status, 400);
        await assert.rejects(() => access(ttlFileDir));

        const disposeFileRes = await uploadRaw({
          kind: "file",
          fileName: "dispose.txt",
          body: Buffer.from("cleanup on dispose"),
        });
        const disposeFileId = ((await disposeFileRes.json()) as { uploadId: string }).uploadId;
        const disposeFileDir = uploadStore.get(disposeFileId)!.dirPath;
        await access(disposeFileDir);

        // 10. Parse verification for sent markdown-inline images & files and liveStore reconciliation
        const parsedMediaMessages = parseMessages(
          {
            messages: [
              {
                messageId: "m-img-md",
                conversationId: "cid-group-1",
                sender: "测试用户",
                createTime: 1760000100000,
                text: "请看这张图\n\n![图片](@lADPDe7s1234567890)",
                resourceRefs: [
                  {
                    resourceId: "@lADPDe7s1234567890",
                    resourceIdType: "mediaId",
                    contentType: "image",
                  },
                ],
              },
              {
                messageId: "m-img-pure-mediaid",
                conversationId: "cid-group-1",
                sender: "测试用户",
                createTime: 1760000090000,
                text: "![图片](mediaid:media-999)",
                resourceRefs: [{ resourceId: "media-999", type: "mediaId" }],
              },
              {
                messageId: "m-file-sent",
                conversationId: "cid-group-1",
                sender: "测试用户",
                createTime: 1760000080000,
                text: "[文件] 需求方案.txt",
                resourceRefs: [
                  {
                    resourceId: "file-node-1",
                    resourceIdType: "fileId",
                    contentType: "file",
                    name: "需求方案.txt",
                    size: 1024,
                  },
                ],
              },
            ],
          },
          null,
        );
        const byId = new Map(parsedMediaMessages.map((m) => [m.messageId, m]));
        const imgMd = byId.get("m-img-md")!;
        assert.equal(imgMd.text, "请看这张图");
        assert.equal(imgMd.unsupported, false);
        assert.equal(imgMd.resources?.length, 1);
        assert.equal(imgMd.resources?.[0]?.kind, "image");
        assert.equal(imgMd.resources?.[0]?.resourceId, "@lADPDe7s1234567890");

        const imgPure = byId.get("m-img-pure-mediaid")!;
        assert.equal(imgPure.text, "");
        assert.equal(imgPure.unsupported, false);
        assert.equal(imgPure.resources?.[0]?.kind, "image");
        assert.equal(imgPure.resources?.[0]?.resourceId, "media-999");

        const fileSentMsg = byId.get("m-file-sent")!;
        assert.equal(fileSentMsg.text, "");
        assert.equal(fileSentMsg.unsupported, false);
        assert.equal(fileSentMsg.resources?.[0]?.kind, "file");
        assert.equal(fileSentMsg.resources?.[0]?.name, "需求方案.txt");
        assert.equal(previewOfMessage(fileSentMsg), "测试用户：[文件] 需求方案.txt");

        // Reconciling real file message replaces local-send optimistic file message
        const reconcileStore = new DingTalkLiveStore();
        reconcileStore.applyMessages({
          conversationId: "cid-group-1",
          messages: [],
          hasMore: false,
          nextCursor: null,
          preview: null,
          now: 1760000080000,
        });
        reconcileStore.applyEvent({
          message: {
            messageId: "local-send:file:u-1",
            conversationId: "cid-group-1",
            senderName: "测试用户",
            createdAt: 1760000082000,
            text: "",
            unsupported: false,
            mine: true,
            resources: [
              {
                kind: "file",
                name: "需求方案.txt",
                sizeBytes: 1024,
                resourceId: "local-file:u-1",
                resourceIdType: "local",
              },
            ],
          },
          preview: "我：[文件] 需求方案.txt",
          title: "普通群",
          singleChat: false,
          atMe: false,
          now: 1760000082000,
        });
        reconcileStore.applyMessages({
          conversationId: "cid-group-1",
          messages: [fileSentMsg],
          hasMore: false,
          nextCursor: null,
          preview: previewOfMessage(fileSentMsg),
          now: 1760000085000,
        });
        const reconciled = reconcileStore.messages("cid-group-1", 10, 1760000085000);
        assert.equal(reconciled?.messages.length, 1);
        assert.equal(reconciled?.messages[0]?.messageId, "m-file-sent");

        await service.dispose();
        await assert.rejects(() => access(disposeFileDir));
      } finally {
        dispatcher.dispose();
        mentions.dispose();
        await service.dispose();
        await client.dispose();
        await logger.close();
        await bound.close();
        await fakeT3.close();
      }
    } finally {
      await tmp.cleanup();
    }
  });
});
