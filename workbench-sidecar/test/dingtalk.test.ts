import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";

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
import { DingTalkDispatcher } from "../src/dingtalk/dispatch.ts";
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
import { DingTalkService } from "../src/dingtalk/service.ts";
import type { DingTalkSettingsView } from "../src/dingtalk/types.ts";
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
});
