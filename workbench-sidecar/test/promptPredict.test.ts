import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";

import { LocalEnvironmentResolver, SessionAuthenticator } from "../src/auth.ts";
import type { SidecarConfig } from "../src/config.ts";
import { SidecarError } from "../src/errors.ts";
import { ThreadPinnedPagesStore } from "../src/memory/threadPinnedPages.ts";
import {
  cleanPrefixForPrediction,
  extractConversationContext,
  PromptPredictService,
  sanitizePredictedCompletion,
  selectRelevantHistoryExamples,
} from "../src/prompt-history/predict.ts";
import { PromptHistoryService } from "../src/prompt-history/service.ts";
import type { PromptHistoryEntry } from "../src/prompt-history/types.ts";
import { createServer } from "../src/server.ts";
import type { GeminiGenerateInput } from "../src/shared/geminiClient.ts";
import type { ModelServiceStatus } from "../src/shared/modelService.ts";
import type { Installer } from "../src/skills/installer.ts";
import type { SkillsShService } from "../src/skills/skills-sh.ts";

const SCHEMA = `
  CREATE TABLE projection_projects (
    project_id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    workspace_root TEXT NOT NULL,
    tracked_folders_json TEXT NOT NULL DEFAULT '[]'
  );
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

function geminiTextResponse(text: string): unknown {
  return {
    candidates: [
      {
        finishReason: "STOP",
        content: {
          parts: [{ text }],
        },
      },
    ],
  };
}

function makeModelStatus(
  configured = true,
  modelName = "gemini-3.5-flash-lite",
): ModelServiceStatus {
  return {
    provider: "gemini",
    modelName,
    timeoutMs: 20_000,
    gemini: { configured, masked: configured ? "AIza...1234" : null },
    keys: [],
  };
}

describe("cleanPrefixForPrediction", () => {
  it("extracts model mention chips into metadata and leaves clean prose prefix", () => {
    const cleaned = cleanPrefixForPrediction(
      "model:codex/eshetang/gpt-6.2-astra model:antigravity/claude-opus-5-5 派发两个子任务，结合当前",
    );
    assert.equal(cleaned.prosePrefix, "派发两个子任务，结合当前");
    assert.deepEqual(cleaned.mentionedModels, ["gpt-6.2-astra", "claude-opus-5-5"]);
  });

  it("returns empty prosePrefix when only model chips are present", () => {
    const cleaned = cleanPrefixForPrediction(
      "model:codex/eshetang/gpt-6.2-astra model:antigravity/claude-opus-5-5 ",
    );
    assert.equal(cleaned.prosePrefix.trim(), "");
    assert.deepEqual(cleaned.mentionedModels, ["gpt-6.2-astra", "claude-opus-5-5"]);
  });
});

describe("sanitizePredictedCompletion", () => {
  it("trims duplicated prefix tail and full prefix echoes", () => {
    assert.equal(
      sanitizePredictedCompletion("文件夹多了也不好看，也默认折叠吧", "项目设置里的文件夹多了"),
      "也不好看，也默认折叠吧",
    );
    assert.equal(
      sanitizePredictedCompletion(
        "项目设置里的文件夹多了也不好看，可以折叠吗",
        "项目设置里的文件夹多了",
      ),
      "也不好看，可以折叠吗",
    );
  });

  it("strips quotes, markdown fences, extra lines, and <NONE> abstention sentinel", () => {
    assert.equal(
      sanitizePredictedCompletion(
        "```\n“也不好看，默认显示3个再展开”\n第二行忽略\n```",
        "文件夹多了",
      ),
      "也不好看，默认显示3个再展开",
    );
    assert.equal(sanitizePredictedCompletion("<NONE>", "随便输入"), "");
    assert.equal(sanitizePredictedCompletion("NONE", "随便输入"), "");
  });

  it("rejects assistant-voiced answers", () => {
    assert.equal(sanitizePredictedCompletion("好的，我来帮你改成折叠列表", "文件夹多了"), "");
    assert.equal(sanitizePredictedCompletion("Sure, I can help with that", "Please update"), "");
  });

  it("preserves single leading space between ASCII words and trims suffix overlap", () => {
    assert.equal(
      sanitizePredictedCompletion(" api boundary cases", "check the", "cases carefully"),
      " api boundary ",
    );
    assert.equal(
      sanitizePredictedCompletion("也不好看，默认折叠", "文件夹多了", "默认折叠吧"),
      "也不好看，",
    );
  });

  it("caps long completions at a clause boundary", () => {
    const longText =
      "也不好看，可以像右侧常驻知识页那样默认只显示前3项，超出的再点展开，另外还要记得测亮暗主题和切项目重置";
    const result = sanitizePredictedCompletion(longText, "项目设置里的文件夹多了");
    assert.ok(result.length <= 48, `expected <= 48 chars, got ${String(result.length)}: ${result}`);
    assert.ok(result.endsWith("，") || result.endsWith("。"), `got: ${result}`);
  });
});

describe("selectRelevantHistoryExamples", () => {
  it("prefers overlapping and same-project full/clause prompts while excluding exact self and suffixes", () => {
    const entries: PromptHistoryEntry[] = [
      {
        text: "项目设置里的文件夹多了",
        kind: "full",
        count: 5,
        lastUsedAt: "2026-12-06T12:00:00.000Z",
        projectIds: ["p-1"],
      },
      {
        text: "右侧常驻知识页超过3个就折叠展开",
        kind: "full",
        count: 3,
        lastUsedAt: "2026-12-06T11:00:00.000Z",
        projectIds: ["p-1"],
      },
      {
        text: "合并到本地 main 不要推远端",
        kind: "full",
        count: 8,
        lastUsedAt: "2026-12-06T10:00:00.000Z",
        projectIds: ["p-1"],
      },
      {
        text: "后缀片段应忽略",
        kind: "suffix",
        count: 10,
        lastUsedAt: "2026-12-06T12:00:00.000Z",
        projectIds: ["p-1"],
      },
      {
        text: "项目设置里的其他页面检查一下",
        kind: "clause",
        count: 2,
        lastUsedAt: "2026-12-05T10:00:00.000Z",
        projectIds: ["p-2"],
      },
    ];

    const selected = selectRelevantHistoryExamples(entries, "项目设置里的文件夹多了", "p-1", 5);
    assert.ok(!selected.includes("项目设置里的文件夹多了"));
    assert.ok(!selected.includes("后缀片段应忽略"));
    assert.equal(selected[0], "项目设置里的其他页面检查一下");
    assert.ok(selected.includes("右侧常驻知识页超过3个就折叠展开"));
    assert.ok(selected.includes("合并到本地 main 不要推远端"));
  });
});

describe("extractConversationContext & PromptPredictService", () => {
  it("extracts recent thread turns, collapses assistant progress updates per run, and loads project & pinned context", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "wb-prompt-predict-"));
    try {
      const workspaceDir = path.join(tmpDir, "workspace");
      await fs.mkdir(path.join(workspaceDir, "t3code"), { recursive: true });
      await fs.mkdir(path.join(workspaceDir, "saas-bff"), { recursive: true });

      const dbPath = path.join(tmpDir, "statev2.sqlite");
      const db = new DatabaseSync(dbPath);
      db.exec(SCHEMA);
      db.prepare(
        "INSERT INTO projection_projects (project_id, title, workspace_root, tracked_folders_json) VALUES (?, ?, ?, ?)",
      ).run(
        "proj-main",
        "主工作区",
        workspaceDir,
        JSON.stringify([{ name: "Luxury", path: "/x/Luxury" }]),
      );
      db.prepare(
        "INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, payload_json) VALUES (?, ?, ?, '{}')",
      ).run("thread-1", "proj-main", "工作台优化");

      const insertMsg = db.prepare(
        `INSERT INTO orchestration_v2_projection_messages
         (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
         VALUES (?, ?, ?, ?, 0, ?, ?, ?)`,
      );
      insertMsg.run(
        "m1",
        "thread-1",
        "run-1",
        "user",
        "2026-12-06T10:00:00.000Z",
        "2026-12-06T10:00:00.000Z",
        JSON.stringify({ text: "把右侧常驻知识页超过3项的折叠起来" }),
      );
      insertMsg.run(
        "m2",
        "thread-1",
        "run-1",
        "assistant",
        "2026-12-06T10:00:10.000Z",
        "2026-12-06T10:00:10.000Z",
        JSON.stringify({ text: "正在跑测试..." }),
      );
      insertMsg.run(
        "m3",
        "thread-1",
        "run-1",
        "assistant",
        "2026-12-06T10:00:30.000Z",
        "2026-12-06T10:00:30.000Z",
        JSON.stringify({
          text: "已在 [ThreadPinnedPagesSection.tsx](file:///home/ubuntu/t3code/ThreadPinnedPagesSection.tsx) 实现默认展示前3项并支持展开收起。",
        }),
      );
      insertMsg.run(
        "m4",
        "thread-1",
        null,
        "user",
        "2026-12-06T10:01:00.000Z",
        "2026-12-06T10:01:00.000Z",
        JSON.stringify({ text: "/compact" }),
      );
      db.close();

      const pinnedStore = new ThreadPinnedPagesStore({ dataDir: tmpDir });
      await pinnedStore.setThreadPinnedItems({
        threadId: "thread-1",
        bankId: "bank-1",
        items: [
          {
            kind: "page",
            id: "kp-1",
            lastKnownName: "T3 工作台开发与上线约定",
          },
        ],
      });

      const ctx = extractConversationContext({
        databasePath: dbPath,
        threadId: "thread-1",
        projectId: null,
        workspaceRoot: null,
        threadPinnedPages: pinnedStore,
      });

      assert.equal(ctx.projectId, "proj-main");
      assert.equal(ctx.projectTitle, "主工作区");
      assert.equal(ctx.threadTitle, "工作台优化");
      assert.deepEqual(ctx.pinnedNames, ["T3 工作台开发与上线约定"]);
      assert.ok(ctx.folderNames.includes("Luxury"));
      assert.ok(ctx.folderNames.includes("t3code"));
      assert.equal(ctx.turns.length, 2);
      assert.equal(ctx.turns[0]?.role, "user");
      assert.equal(ctx.turns[0]?.text, "把右侧常驻知识页超过3项的折叠起来");
      assert.equal(ctx.turns[1]?.role, "assistant");
      assert.ok(ctx.turns[1]?.text.includes("ThreadPinnedPagesSection.tsx"));
      assert.ok(!ctx.turns[1]?.text.includes("file:///"));
      assert.ok(!ctx.turns[1]?.text.includes("正在跑测试"));
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("predicts via low-latency plain text + stopSequences, strips model chips, reuses cache, and handles abstention/fallback/degradation", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "wb-prompt-predict-svc-"));
    try {
      const dbPath = path.join(tmpDir, "statev2.sqlite");
      const db = new DatabaseSync(dbPath);
      db.exec(SCHEMA);
      db.prepare(
        "INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, payload_json) VALUES (?, ?, ?, '{}')",
      ).run("t-1", "p-1", "项目设置优化");
      db.prepare(
        `INSERT INTO orchestration_v2_projection_messages
         (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
         VALUES ('m1', 't-1', 'r1', 'user', 0, '2026-12-06T10:00:00.000Z', '2026-12-06T10:00:00.000Z', ?)`,
      ).run(JSON.stringify({ text: "把右侧常驻知识页做成默认只显示3个再展开" }));
      db.close();

      const promptHistory = new PromptHistoryService({ databasePath: dbPath });
      const calls: Array<Omit<GeminiGenerateInput, "model">> = [];
      let nextResponse: () => Promise<unknown> = async () =>
        geminiTextResponse("也不好看，可以也默认只显示几个再展开吗");

      const service = new PromptPredictService({
        databasePath: dbPath,
        promptHistory,
        modelService: {
          status: async () => makeModelStatus(true),
          generateContent: async (input) => {
            calls.push(input);
            return await nextResponse();
          },
        },
      });

      const first = await service.predict({
        prefix: "model:codex/eshetang/gpt-6.2-astra 项目设置里的文件夹多了",
        threadId: "t-1",
        projectId: "p-1",
      });
      assert.equal(first.completion, "也不好看，可以也默认只显示几个再展开吗");
      assert.equal(first.cached, false);
      assert.equal(calls.length, 1);
      assert.equal(calls[0]?.thinkingLevel, "minimal");
      assert.deepEqual(calls[0]?.stopSequences, ["\n"]);
      assert.equal(calls[0]?.responseSchema, undefined);
      assert.ok(calls[0]?.prompt.includes("本条提及模型:gpt-6.2-astra"));
      assert.ok(calls[0]?.prompt.includes("<prefix>项目设置里的文件夹多了</prefix>"));

      // Exact cache hit -> no model call.
      const exactCached = await service.predict({
        prefix: "model:codex/eshetang/gpt-6.2-astra 项目设置里的文件夹多了",
        threadId: "t-1",
        projectId: "p-1",
      });
      assert.equal(exactCached.completion, first.completion);
      assert.equal(exactCached.cached, true);
      assert.equal(calls.length, 1);

      // Prefix-continuation cache hit -> user typed "也不好看，" matching the prediction start.
      const continued = await service.predict({
        prefix: "model:codex/eshetang/gpt-6.2-astra 项目设置里的文件夹多了也不好看，",
        threadId: "t-1",
        projectId: "p-1",
      });
      assert.equal(continued.completion, "可以也默认只显示几个再展开吗");
      assert.equal(continued.cached, true);
      assert.equal(calls.length, 1);

      // <NONE> abstention returns empty.
      nextResponse = async () => geminiTextResponse("<NONE>");
      const abstained = await service.predict({
        prefix: "随便试试新前缀",
        threadId: "t-1",
        projectId: "p-1",
      });
      assert.equal(abstained.completion, "");

      // Fallback when thinkingLevel triggers invalid_params.
      let attempt = 0;
      nextResponse = async () => {
        attempt += 1;
        if (attempt === 1) {
          throw new SidecarError("invalid_params", "thinkingConfig unsupported", 400);
        }
        return geminiTextResponse("再跑一遍单测");
      };
      const fallbackResult = await service.predict({
        prefix: "改完以后记得",
        threadId: "t-1",
        projectId: "p-1",
      });
      assert.equal(fallbackResult.completion, "再跑一遍单测");
      assert.equal(attempt, 2);

      // Model chips alone without prose return empty without calling model.
      const chipsOnly = await service.predict({
        prefix: "model:codex/eshetang/gpt-6.2-astra ",
        threadId: "t-1",
      });
      assert.equal(chipsOnly.completion, "");

      // Degraded missing_key returns cleanly without throwing.
      const noKeyService = new PromptPredictService({
        databasePath: dbPath,
        promptHistory,
        modelService: {
          status: async () => makeModelStatus(false),
          generateContent: async () => {
            throw new Error("should not be called");
          },
        },
      });
      const degraded = await noKeyService.predict({
        prefix: "项目设置里的文件夹多了",
        threadId: "t-1",
      });
      assert.equal(degraded.completion, "");
      assert.equal(degraded.degraded, "missing_key");
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("POST /api/workbench/prompt-history/predict", () => {
  it("validates method/auth/environment and returns predicted completion", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "wb-prompt-predict-http-"));
    let server: http.Server | null = null;
    try {
      const config: SidecarConfig = {
        host: "127.0.0.1",
        port: 0,
        t3ServerOrigin: "http://127.0.0.1:5733",
        t3StateDir: tmpDir,
        t3DatabasePath: path.join(tmpDir, "statev2.sqlite"),
        workbenchDataDir: tmpDir,
        homeDir: tmpDir,
        magpieBaseUrl: "http://127.0.0.1:3430",
        magpieWebKey: null,
        magpieConfigDir: tmpDir,
        magpieLibraryDir: tmpDir,
        allowedOrigins: [],
        trustedProxyProto: false,
        githubToken: null,
        geminiTestOrigin: null,
        fetchTimeoutMs: 5_000,
      };
      const fakeFetch: typeof fetch = async (input) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.endsWith("/api/auth/session")) {
          return new Response(
            JSON.stringify({ authenticated: true, scopes: ["orchestration:read"] }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.endsWith("/.well-known/t3/environment")) {
          return new Response(JSON.stringify({ environmentId: "env-local" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response("not found", { status: 404 });
      };

      const received: unknown[] = [];
      server = createServer({
        config,
        skills: {} as SkillsShService,
        installer: {} as Installer,
        auth: new SessionAuthenticator({
          origin: config.t3ServerOrigin,
          fetchImpl: fakeFetch,
          timeoutMs: 2_000,
        }),
        localEnvironment: new LocalEnvironmentResolver({
          origin: config.t3ServerOrigin,
          fetchImpl: fakeFetch,
          timeoutMs: 2_000,
        }),
        threadLaunchRelations: {
          listForThread: async () => ({ threadId: "", children: [], parent: null }),
          close: async () => undefined,
        } as never,
        promptPredict: {
          predict: async (req) => {
            received.push(req);
            return {
              completion: "也像右侧常驻知识页一样默认折叠吧",
              cached: false,
              model: "gemini-3.5-flash-lite",
            };
          },
        },
      });

      await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
      const addr = server.address();
      assert.ok(addr && typeof addr === "object");
      const baseUrl = `http://127.0.0.1:${String(addr.port)}`;

      const getRes = await fetch(`${baseUrl}/api/workbench/prompt-history/predict`, {
        method: "GET",
      });
      assert.equal(getRes.status, 405);

      const okRes = await fetch(`${baseUrl}/api/workbench/prompt-history/predict`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: "t3_session=valid",
          origin: config.t3ServerOrigin,
        },
        body: JSON.stringify({
          environmentId: "env-local",
          prefix: "项目设置里的文件夹多了",
          threadId: "thread-1",
          projectId: "proj-1",
        }),
      });
      assert.equal(okRes.status, 200);
      const body = (await okRes.json()) as {
        ok: boolean;
        data: { completion: string; cached: boolean; model: string };
      };
      assert.equal(body.ok, true);
      assert.equal(body.data.completion, "也像右侧常驻知识页一样默认折叠吧");
      assert.equal(received.length, 1);
    } finally {
      if (server) {
        await new Promise<void>((resolve) => server!.close(() => resolve()));
      }
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
