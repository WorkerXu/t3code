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
  containsSensitiveCredential,
  extractConversationContext,
  parseAndSanitizePrediction,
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
    configured,
    gemini: { configured, masked: configured ? "AIza...1234" : null },
    openai: {
      configured: false,
      masked: null,
      baseUrl: "https://api.openai.com/v1",
      modelName: "gpt-4o-mini",
      keys: [],
    },
    keys: [],
  };
}

describe("cleanPrefixForPrediction", () => {
  it("replaces model chips in-place with readable short names and preserves sentence grammar", () => {
    const cleaned = cleanPrefixForPrediction(
      "让 model:codex/eshetang/gpt-6.2-astra 和 (model:antigravity/claude-opus-5-5), 对比一下",
    );
    assert.equal(
      cleaned.prosePrefix,
      "让 [模型:gpt-6.2-astra] 和 ([模型:claude-opus-5-5]), 对比一下",
    );
    assert.deepEqual(cleaned.mentionedModels, ["gpt-6.2-astra", "claude-opus-5-5"]);
    assert.equal(cleaned.hasProse, true);
  });

  it("reports hasProse=false when only model chips are present", () => {
    const cleaned = cleanPrefixForPrediction(
      "model:codex/eshetang/gpt-6.2-astra model:antigravity/claude-opus-5-5 ",
    );
    assert.equal(cleaned.hasProse, false);
    assert.deepEqual(cleaned.mentionedModels, ["gpt-6.2-astra", "claude-opus-5-5"]);
  });
});

describe("parseAndSanitizePrediction & sanitizePredictedCompletion", () => {
  it("trims duplicated Chinese prefix tail and full prefix echoes", () => {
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

  it("handles English word-boundary overlap, raw leading spaces, and punctuation joining without corrupting words", () => {
    assert.equal(
      "update the " + sanitizePredictedCompletion(" theme colors", "update the "),
      "update the theme colors",
    );
    assert.equal(
      "check the" + sanitizePredictedCompletion(" api boundary cases", "check the"),
      "check the api boundary cases",
    );
    assert.equal(
      "make sure" + sanitizePredictedCompletion(" really works", "make sure"),
      "make sure really works",
    );
    assert.equal(
      "please check the command " +
        sanitizePredictedCompletion("and review", "please check the command "),
      "please check the command and review",
    );
    assert.equal(
      "add logging in" + sanitizePredictedCompletion(" index.ts", "add logging in"),
      "add logging in index.ts",
    );
    assert.equal(
      "use the" + sanitizePredictedCompletion(" then() api", "use the"),
      "use the then() api",
    );
    assert.equal(
      "Fix the login bug." + sanitizePredictedCompletion("Then add tests", "Fix the login bug."),
      "Fix the login bug. Then add tests",
    );
    assert.equal(
      "文件夹太多了，" + sanitizePredictedCompletion("，可以默认折叠", "文件夹太多了，"),
      "文件夹太多了，可以默认折叠",
    );
    assert.equal(
      sanitizePredictedCompletion(" api boundary cases", "check the", "cases carefully"),
      " api boundary ",
    );
  });

  it("parses <REPLACE:origTail> typo/shorthand corrections, narrows shared prefix, and inserts valid delimiter before model tokens", () => {
    const typo = parseAndSanitizePrediction(
      "<REPLACE:排两个>派发两个子任务审查你的方案，模型用model:codex/eshetang/gpt-6.2-astra 和 model:antigravity/claude-opus-5-5",
      "排两个",
    );
    assert.equal(typo.replaceChars, 3);
    assert.equal(
      typo.completion,
      "派发两个子任务审查你的方案，模型用 model:codex/eshetang/gpt-6.2-astra 和 model:antigravity/claude-opus-5-5",
    );

    const narrowed = parseAndSanitizePrediction(
      "<REPLACE:方案不错，排两个>方案不错，派发两个子任务审查你的方案",
      "方案不错，排两个",
    );
    assert.equal(narrowed.replaceChars, 3);
    assert.equal(narrowed.completion, "派发两个子任务审查你的方案");

    // Rejects mismatched <REPLACE:...> tail safely
    const invalid = parseAndSanitizePrediction("<REPLACE:不存在>替换内容", "排两个");
    assert.deepEqual(invalid, { completion: "", replaceChars: 0 });
  });

  it("preserves full dual-model completions without slicing on dots inside model slugs or filenames", () => {
    const dualModel =
      "审查你的方案，模型用 model:codex/eshetang/gpt-6.2-astra 和 model:antigravity/claude-opus-5-5";
    const result = sanitizePredictedCompletion(dualModel, "派发两个子任务");
    assert.equal(result, dualModel);
    assert.ok(!result.endsWith("gpt-6."));
  });

  it("strips quotes, markdown fences, extra lines, assistant voice, and partial <NONE> abstentions", () => {
    assert.equal(
      sanitizePredictedCompletion(
        "```\n“也不好看，默认显示3个再展开”\n第二行忽略\n```",
        "文件夹多了",
      ),
      "也不好看，默认显示3个再展开",
    );
    assert.equal(sanitizePredictedCompletion("<NONE>", "随便输入"), "");
    assert.equal(sanitizePredictedCompletion("<NONE> 线索不足", "随便输入"), "");
    assert.equal(sanitizePredictedCompletion("NONE", "随便输入"), "");
    assert.equal(sanitizePredictedCompletion("好的，我来帮你改成折叠列表", "文件夹多了"), "");
    assert.equal(sanitizePredictedCompletion("Sure, I can help with that", "Please update"), "");
  });

  it("allows natural single-character Chinese endings, strips leaked model placeholders, and truncates on Chinese word boundaries", () => {
    assert.equal(sanitizePredictedCompletion("下", "请先测试一"), "下");
    assert.equal(sanitizePredictedCompletion("吗", "可以默认折叠"), "吗");
    assert.equal(sanitizePredictedCompletion("a", "check the "), "");

    // Strips leaked [模型:...] placeholder echoes when rawPrefix uses model:instance/slug
    const deduped = parseAndSanitizePrediction(
      "[模型:gpt-6.2-astra] 对比一下这两个方案",
      "model:codex/eshetang/gpt-6.2-astra 对比一下",
      "",
      "[模型:gpt-6.2-astra] 对比一下",
    );
    assert.equal(deduped.completion, "这两个方案");

    // Word-boundary truncation avoids chopping a Chinese word like "数据库" down to "数"
    const longWithoutPunct = `${"请帮我全面检查线上接口和任务调度逻辑以及".repeat(4)}查一下数据库里的记录状态`;
    const capped = sanitizePredictedCompletion(longWithoutPunct, "帮我");
    assert.ok(capped.length > 0 && capped.length <= 84);
    assert.ok(!capped.endsWith("数"), `expected word-safe cut without dangling 数, got: ${capped}`);
  });

  it("detects sensitive credentials before sending to model", () => {
    assert.equal(containsSensitiveCredential("Authorization: Bearer eyJhbGciOiJIUzI1NiJ9"), true);
    assert.equal(containsSensitiveCredential("api_key=sk-1234567890abcdefghij"), true);
    assert.equal(containsSensitiveCredential("帮我查一下登录接口的报错"), false);
  });
});

describe("selectRelevantHistoryExamples (strict contextual + homophone recall)", () => {
  it("recalls matching dual-model dispatch via homophone only on dispatch intent, blocks off-topic hijacks, and excludes recent thread messages", () => {
    const entries: PromptHistoryEntry[] = [
      {
        text: "派发两个子任务审查你的方案， 模型用model:codex/eshetang/gpt-6.2-astra 和 model:antigravity/claude-opus-5-5",
        kind: "full",
        count: 2,
        lastUsedAt: "2026-12-06T12:00:00.000Z",
        projectIds: ["p-main"],
      },
      {
        text: "派发子任务 xhigh 去干",
        kind: "full",
        count: 7,
        lastUsedAt: "2026-12-06T11:00:00.000Z",
        projectIds: ["p-main"],
      },
      {
        text: "skill upper有825个字？完整说一下我看看",
        kind: "full",
        count: 2,
        lastUsedAt: "2026-12-06T11:30:00.000Z",
        projectIds: ["p-main"],
      },
      {
        text: "帮我看一下线上日志里的报错原因",
        kind: "full",
        count: 2,
        lastUsedAt: "2026-12-06T11:45:00.000Z",
        projectIds: ["p-main"],
      },
      {
        text: "请用 Authorization: Bearer sk-secret-token-1234567890 登录",
        kind: "full",
        count: 9,
        lastUsedAt: "2026-12-06T12:30:00.000Z",
        projectIds: ["p-other"],
      },
    ];

    // Homophone dispatch prefix recalls matching dual-model workflow without unrelated noise
    const dispatchMatch = selectRelevantHistoryExamples(entries, "排两个", "p-other", 5);
    assert.ok(
      dispatchMatch.some((item) => item.includes("派发两个子任务审查你的方案")),
      `expected homophone recall for 排两个, got: ${JSON.stringify(dispatchMatch)}`,
    );
    assert.ok(!dispatchMatch.some((item) => item.includes("派发子任务 xhigh")));
    assert.ok(!dispatchMatch.some((item) => item.includes("Bearer")));

    // Ordinary non-dispatch inputs MUST NOT pull model:xxx/yyy templates or unrelated habits
    assert.deepEqual(selectRelevantHistoryExamples(entries, "这个方案我认可，", "p-main", 5), []);
    assert.deepEqual(selectRelevantHistoryExamples(entries, "fix the", "p-main", 5), []);

    // "帮我看一下" recalls only the genuinely matching prompt, not loose 2-char coincidence
    const lookMatch = selectRelevantHistoryExamples(entries, "帮我看一下", "p-main", 5);
    assert.deepEqual(lookMatch, ["帮我看一下线上日志里的报错原因"]);

    // Excludes messages just sent in the current thread so the predictor never parrots them
    const excluded = selectRelevantHistoryExamples(entries, "帮我看一下", "p-main", 5, [
      "帮我看一下线上日志里的报错原因",
    ]);
    assert.deepEqual(excluded, []);
  });
});

describe("extractConversationContext & PromptPredictService", () => {
  it("preserves latest user turn even when a single run has >30 assistant progress updates and honors freshSession", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "wb-prompt-predict-"));
    try {
      const workspaceDir = path.join(tmpDir, "workspace");
      await fs.mkdir(path.join(workspaceDir, "t3code"), { recursive: true });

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
        "u1",
        "thread-1",
        "run-1",
        "user",
        "2026-12-06T10:00:00.000Z",
        "2026-12-06T10:00:00.000Z",
        JSON.stringify({ text: "把右侧常驻知识页超过3项的折叠起来" }),
      );
      // 35 assistant progress messages in the same run
      for (let i = 1; i <= 35; i += 1) {
        const sec = String(i).padStart(2, "0");
        insertMsg.run(
          `a-${String(i)}`,
          "thread-1",
          "run-1",
          "assistant",
          `2026-12-06T10:01:${sec}.000Z`,
          `2026-12-06T10:01:${sec}.000Z`,
          JSON.stringify({
            text:
              i === 35
                ? "已在 [ThreadPinnedPagesSection.tsx](file:///home/ubuntu/t3code/ThreadPinnedPagesSection.tsx) 完成折叠，需要我继续改项目设置吗？"
                : `进度更新 ${String(i)}...`,
          }),
        );
      }
      db.close();

      const pinnedStore = new ThreadPinnedPagesStore({ dataDir: tmpDir });
      await pinnedStore.setThreadPinnedItems({
        threadId: "thread-1",
        bankId: "bank-1",
        items: [{ kind: "page", id: "kp-1", lastKnownName: "T3 工作台开发与上线约定" }],
      });

      // Authoritative projectId from thread overrides mismatched client projectId
      const ctx = extractConversationContext({
        databasePath: dbPath,
        threadId: "thread-1",
        projectId: "proj-wrong-client",
        threadPinnedPages: pinnedStore,
      });
      assert.equal(ctx.projectId, "proj-main");
      assert.equal(ctx.projectTitle, "主工作区");
      assert.equal(ctx.threadTitle, "工作台优化");
      assert.deepEqual(ctx.pinnedNames, ["T3 工作台开发与上线约定"]);
      assert.equal(ctx.turns.length, 2);
      assert.equal(ctx.turns[0]?.role, "user");
      assert.equal(ctx.turns[0]?.text, "把右侧常驻知识页超过3项的折叠起来");
      assert.equal(ctx.turns[1]?.role, "assistant");
      assert.ok(ctx.turns[1]?.text.includes("需要我继续改项目设置吗"));

      // After /clear (freshSession=true), prior turns are skipped
      const freshCtx = extractConversationContext({
        databasePath: dbPath,
        threadId: "thread-1",
        projectId: "proj-main",
        freshSession: true,
        threadPinnedPages: pinnedStore,
      });
      assert.equal(freshCtx.turns.length, 0);
      assert.ok(freshCtx.contextVersion.startsWith("fresh|"));
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("deduplicates concurrent requests, remembers thinkingLevel fallback, preserves English leading spaces, skips secrets, and reuses cache", async () => {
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

      // Concurrent identical requests coalesce into a single Gemini call
      let releaseFirst!: () => void;
      const firstGate = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      nextResponse = async () => {
        await firstGate;
        return geminiTextResponse("也不好看，可以也默认只显示几个再展开吗");
      };
      const p1 = service.predict({
        prefix: "model:codex/eshetang/gpt-6.2-astra 项目设置里的文件夹多了",
        threadId: "t-1",
        projectId: "p-1",
      });
      const p2 = service.predict({
        prefix: "model:codex/eshetang/gpt-6.2-astra 项目设置里的文件夹多了",
        threadId: "t-1",
        projectId: "p-1",
      });
      releaseFirst();
      const [r1, r2] = await Promise.all([p1, p2]);
      assert.equal(r1.completion, "也不好看，可以也默认只显示几个再展开吗");
      assert.equal(r2.completion, r1.completion);
      assert.equal(calls.length, 1);
      assert.ok(calls[0]?.prompt.includes("当前对话:项目设置优化"));
      assert.ok(calls[0]?.prompt.includes("本条已选模型:gpt-6.2-astra"));
      assert.ok(calls[0]?.prompt.includes("[模型:gpt-6.2-astra] 项目设置里的文件夹多了"));
      assert.ok(!calls[0]?.prompt.includes("仓库:"));
      assert.ok(!calls[0]?.prompt.includes("【高频常用指令】"));

      // Prefix-continuation cache hit
      const continued = await service.predict({
        prefix: "model:codex/eshetang/gpt-6.2-astra 项目设置里的文件夹多了也不好看，",
        threadId: "t-1",
        projectId: "p-1",
      });
      assert.equal(continued.completion, "可以也默认只显示几个再展开吗");
      assert.equal(continued.cached, true);
      assert.equal(calls.length, 1);

      // Empty <NONE> responses are NOT cached so subsequent retries can succeed
      let retryCount = 0;
      nextResponse = async () => {
        retryCount += 1;
        return retryCount === 1 ? geminiTextResponse("<NONE>") : geminiTextResponse("并补上单测");
      };
      const emptyFirst = await service.predict({ prefix: "把接口超时改短", threadId: "t-1" });
      assert.equal(emptyFirst.completion, "");
      const retrySecond = await service.predict({ prefix: "把接口超时改短", threadId: "t-1" });
      assert.equal(retrySecond.completion, "并补上单测");
      assert.equal(retrySecond.cached, false);

      // Long drafts > 700 chars preserve opening goal via 【草稿开头】 alongside cursor tail
      nextResponse = async () => geminiTextResponse("顺便把日志也补齐");
      const longDraft = `目标是把登录鉴权流程重构得更简洁。${"补充细节说明内容。".repeat(90)}最后一步把`;
      await service.predict({ prefix: longDraft, threadId: "t-1" });
      assert.ok(calls.at(-1)?.prompt.includes("【草稿开头】目标是把登录鉴权流程重构得更简洁。"));

      // Stats reflect requests, cache hits, abstains, and recorded feedback
      service.recordFeedback({ event: "shown", latencyMs: 420 });
      service.recordFeedback({ event: "accepted_full" });
      const stats = service.getStats();
      assert.ok(stats.requests >= 4);
      assert.ok(stats.emptyAbstain >= 1);
      assert.equal(stats.shown, 1);
      assert.equal(stats.acceptedFull, 1);
      assert.equal(stats.e2eShownP50Ms, 420);

      // End-to-end English leading space preservation from raw Gemini parts
      nextResponse = async () => geminiTextResponse(" api boundary cases");
      const english = await service.predict({
        prefix: "check the",
        threadId: "t-1",
      });
      assert.equal("check the" + english.completion, "check the api boundary cases");

      // Sensitive credential input skips Gemini completely
      const callsBeforeSecret = calls.length;
      const secretRes = await service.predict({
        prefix: "Authorization: Bearer sk-1234567890abcdef",
        threadId: "t-1",
      });
      assert.equal(secretRes.completion, "");
      assert.equal(calls.length, callsBeforeSecret);

      // thinkingLevel invalid_params fallback is remembered for subsequent calls on the same model
      let failOnce = true;
      nextResponse = async () => {
        if (failOnce) {
          failOnce = false;
          throw new SidecarError("invalid_params", "thinkingConfig unsupported", 400);
        }
        return geminiTextResponse("再跑一遍单测");
      };
      const fb1 = await service.predict({ prefix: "改完以后记得", threadId: "t-1" });
      assert.equal(fb1.completion, "再跑一遍单测");
      const callsAfterFb1 = calls.length;
      nextResponse = async () => geminiTextResponse("再检查一下日志");
      const fb2 = await service.predict({ prefix: "上线之前还要", threadId: "t-1" });
      assert.equal(fb2.completion, "再检查一下日志");
      assert.equal(calls.length, callsAfterFb1 + 1);
      assert.equal(calls.at(-1)?.thinkingLevel, undefined);

      // Model chips alone without prose return empty without calling model
      const callsBeforeChips = calls.length;
      const chipsOnly = await service.predict({
        prefix: "model:codex/eshetang/gpt-6.2-astra ",
        threadId: "t-1",
      });
      assert.equal(chipsOnly.completion, "");
      assert.equal(calls.length, callsBeforeChips);

      // Degraded missing_key returns cleanly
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

  it("isolates old project pinned page names after a thread moves to another bound or unbound project", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "wb-prompt-predict-move-"));
    try {
      const workspaceA = path.join(tmpDir, "proj-a");
      const workspaceB = path.join(tmpDir, "proj-b");
      const workspaceC = path.join(tmpDir, "proj-c-unbound");
      await fs.mkdir(workspaceA, { recursive: true });
      await fs.mkdir(workspaceB, { recursive: true });
      await fs.mkdir(workspaceC, { recursive: true });

      const dbPath = path.join(tmpDir, "statev2.sqlite");
      const db = new DatabaseSync(dbPath);
      db.exec(SCHEMA);
      db.prepare(
        "INSERT INTO projection_projects (project_id, title, workspace_root, tracked_folders_json) VALUES (?, ?, ?, '[]')",
      ).run("proj-a", "项目 A", workspaceA);
      db.prepare(
        "INSERT INTO projection_projects (project_id, title, workspace_root, tracked_folders_json) VALUES (?, ?, ?, '[]')",
      ).run("proj-b", "项目 B", workspaceB);
      db.prepare(
        "INSERT INTO projection_projects (project_id, title, workspace_root, tracked_folders_json) VALUES (?, ?, ?, '[]')",
      ).run("proj-c", "项目 C", workspaceC);
      db.prepare(
        "INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, payload_json) VALUES (?, ?, ?, '{}')",
      ).run("thread-move", "proj-a", "迁移会话");
      db.close();

      const pinnedStore = new ThreadPinnedPagesStore({ dataDir: tmpDir });
      await pinnedStore.setThreadPinnedItems({
        threadId: "thread-move",
        bankId: "bank-a",
        items: [{ kind: "page", id: "kp-a", lastKnownName: "项目A专属架构页" }],
      });
      await pinnedStore.setDefaultPinnedItems("bank-b", [
        { kind: "page", id: "kp-b-def", lastKnownName: "项目B默认规范页" },
      ]);

      const resolveBankForWorkspace = (root: string): string | null => {
        if (root === workspaceA) return "bank-a";
        if (root === workspaceB) return "bank-b";
        return null;
      };

      const prompts: string[] = [];
      let nowMs = 1_760_000_000_000;
      const service = new PromptPredictService({
        databasePath: dbPath,
        promptHistory: new PromptHistoryService({ databasePath: dbPath }),
        modelService: {
          status: async () => makeModelStatus(true),
          generateContent: async (input) => {
            prompts.push(input.prompt);
            return geminiTextResponse("继续处理当前任务");
          },
        },
        threadPinnedPages: pinnedStore,
        resolveBankForWorkspace,
        now: () => nowMs,
      });

      // Initially in Project A: Project A's pinned page is included
      const ctxA = extractConversationContext({
        databasePath: dbPath,
        threadId: "thread-move",
        projectId: "proj-a",
        threadPinnedPages: pinnedStore,
        resolveBankForWorkspace,
      });
      assert.deepEqual(ctxA.pinnedNames, ["项目A专属架构页"]);

      await service.predict({
        prefix: "帮我检查一下",
        threadId: "thread-move",
        projectId: "proj-a",
      });
      assert.ok(prompts[0]?.includes("常驻页:项目A专属架构页"));

      // Move thread from Project A -> Project B (bound to bank-b)
      const dbMoveB = new DatabaseSync(dbPath);
      dbMoveB
        .prepare(
          "UPDATE orchestration_v2_projection_threads SET project_id = ? WHERE thread_id = ?",
        )
        .run("proj-b", "thread-move");
      dbMoveB.close();

      // Within the 5s context cache window, cache must still invalidate on project_id change
      nowMs += 500;
      const ctxB = extractConversationContext({
        databasePath: dbPath,
        threadId: "thread-move",
        projectId: "proj-a",
        threadPinnedPages: pinnedStore,
        resolveBankForWorkspace,
      });
      assert.equal(ctxB.projectId, "proj-b");
      assert.deepEqual(ctxB.pinnedNames, ["项目B默认规范页"]);

      await service.predict({
        prefix: "帮我检查一下",
        threadId: "thread-move",
        projectId: "proj-a",
      });
      assert.ok(!prompts[1]?.includes("项目A专属架构页"));
      assert.ok(prompts[1]?.includes("常驻页:项目B默认规范页"));

      // Move thread from Project B -> Project C (unbound)
      const dbMoveC = new DatabaseSync(dbPath);
      dbMoveC
        .prepare(
          "UPDATE orchestration_v2_projection_threads SET project_id = ? WHERE thread_id = ?",
        )
        .run("proj-c", "thread-move");
      dbMoveC.close();

      nowMs += 500;
      const ctxC = extractConversationContext({
        databasePath: dbPath,
        threadId: "thread-move",
        projectId: "proj-c",
        threadPinnedPages: pinnedStore,
        resolveBankForWorkspace,
      });
      assert.equal(ctxC.projectId, "proj-c");
      assert.deepEqual(ctxC.pinnedNames, []);

      await service.predict({
        prefix: "帮我检查一下",
        threadId: "thread-move",
        projectId: "proj-c",
      });
      assert.ok(!prompts[2]?.includes("常驻页:"));
      assert.ok(!prompts[2]?.includes("项目A专属架构页"));
      assert.ok(!prompts[2]?.includes("项目B默认规范页"));
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("POST /api/workbench/prompt-history/predict", () => {
  it("enforces operate scope, JSON content-type, propagates client disconnect abort, and rejects removed /index route", async () => {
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
      const fakeFetch: typeof fetch = async (input, init) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.endsWith("/api/auth/session")) {
          const cookie =
            init?.headers && typeof init.headers === "object" && "cookie" in init.headers
              ? String((init.headers as Record<string, string>).cookie)
              : "";
          const scopes = cookie.includes("readonly")
            ? ["orchestration:read"]
            : ["orchestration:read", "orchestration:operate"];
          return new Response(JSON.stringify({ authenticated: true, scopes }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.endsWith("/.well-known/t3/environment")) {
          return new Response(JSON.stringify({ environmentId: "env-local" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response("not found", { status: 404 });
      };

      const received: Array<{ readonly prefix: string; readonly freshSession?: boolean }> = [];
      let signalAbortedResolve: (() => void) | null = null;
      const signalAbortedPromise = new Promise<void>((resolve) => {
        signalAbortedResolve = resolve;
      });
      let predictStartedResolve: (() => void) | null = null;
      const predictStartedPromise = new Promise<void>((resolve) => {
        predictStartedResolve = resolve;
      });

      const feedbackReceived: Array<{ readonly event: string; readonly latencyMs?: number }> = [];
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
          recordFeedback: (input) => {
            feedbackReceived.push(input);
          },
          getStats: () => ({
            requests: 10,
            cacheHits: 2,
            modelCalls: 8,
            nonEmpty: 7,
            emptyAbstain: 1,
            filteredEmpty: 0,
            degraded: 0,
            aborted: 0,
            shown: feedbackReceived.filter((x) => x.event === "shown").length,
            acceptedFull: feedbackReceived.filter((x) => x.event === "accepted_full").length,
            acceptedChunk: 0,
            dismissed: 0,
            clientTimeout: 0,
            modelLatencyP50Ms: 520,
            modelLatencyP95Ms: 810,
            e2eShownP50Ms: 610,
            e2eShownP95Ms: 900,
          }),
          predict: async (req) => {
            received.push({
              prefix: req.prefix,
              ...(req.freshSession ? { freshSession: true } : {}),
            });
            if (req.prefix === "__hang_for_abort__") {
              predictStartedResolve?.();
              await new Promise<void>((resolve) => {
                if (req.signal?.aborted) {
                  signalAbortedResolve?.();
                  resolve();
                  return;
                }
                req.signal?.addEventListener(
                  "abort",
                  () => {
                    signalAbortedResolve?.();
                    resolve();
                  },
                  { once: true },
                );
              });
              return { completion: "", replaceChars: 0, cached: false, model: null };
            }
            return {
              completion: "派发两个子任务审查你的方案",
              replaceChars: 3,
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

      // Removed /index route returns 404
      const removedIndex = await fetch(
        `${baseUrl}/api/workbench/prompt-history/index?environmentId=env-local`,
        { headers: { cookie: "t3_session=valid" } },
      );
      assert.equal(removedIndex.status, 404);

      const getRes = await fetch(`${baseUrl}/api/workbench/prompt-history/predict`, {
        method: "GET",
      });
      assert.equal(getRes.status, 405);

      // Readonly session cannot invoke paid Gemini prediction
      const readonlyRes = await fetch(`${baseUrl}/api/workbench/prompt-history/predict`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: "t3_session=readonly",
          origin: config.t3ServerOrigin,
        },
        body: JSON.stringify({ environmentId: "env-local", prefix: "排两个" }),
      });
      assert.equal(readonlyRes.status, 403);

      // Missing JSON Content-Type is rejected
      const badContentType = await fetch(`${baseUrl}/api/workbench/prompt-history/predict`, {
        method: "POST",
        headers: {
          "content-type": "text/plain",
          cookie: "t3_session=valid",
          origin: config.t3ServerOrigin,
        },
        body: JSON.stringify({ environmentId: "env-local", prefix: "排两个" }),
      });
      assert.equal(badContentType.status, 415);

      // Valid request returns completion + replaceChars and forwards freshSession
      const okRes = await fetch(`${baseUrl}/api/workbench/prompt-history/predict`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: "t3_session=valid",
          origin: config.t3ServerOrigin,
        },
        body: JSON.stringify({
          environmentId: "env-local",
          prefix: "排两个",
          threadId: "thread-1",
          projectId: "proj-1",
          freshSession: true,
        }),
      });
      assert.equal(okRes.status, 200);
      const body = (await okRes.json()) as {
        ok: boolean;
        data: { completion: string; replaceChars: number; cached: boolean; model: string };
      };
      assert.equal(body.ok, true);
      assert.equal(body.data.completion, "派发两个子任务审查你的方案");
      assert.equal(body.data.replaceChars, 3);
      assert.equal(received[0]?.freshSession, true);

      // Client disconnect after body finishes propagates abort to promptPredict.predict via response.close
      const abortController = new AbortController();
      const hangingFetch = fetch(`${baseUrl}/api/workbench/prompt-history/predict`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: "t3_session=valid",
          origin: config.t3ServerOrigin,
        },
        body: JSON.stringify({
          environmentId: "env-local",
          prefix: "__hang_for_abort__",
        }),
        signal: abortController.signal,
      }).catch(() => undefined);

      await predictStartedPromise;
      abortController.abort();
      await signalAbortedPromise;
      await hangingFetch;

      // Anonymous feedback + stats routes
      const fbRes = await fetch(`${baseUrl}/api/workbench/prompt-history/feedback`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: "t3_session=valid",
          origin: config.t3ServerOrigin,
        },
        body: JSON.stringify({
          environmentId: "env-local",
          event: "shown",
          latencyMs: 540,
        }),
      });
      assert.equal(fbRes.status, 200);
      const badFbRes = await fetch(`${baseUrl}/api/workbench/prompt-history/feedback`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: "t3_session=valid",
          origin: config.t3ServerOrigin,
        },
        body: JSON.stringify({
          environmentId: "env-local",
          event: "unknown_event",
        }),
      });
      assert.equal(badFbRes.status, 400);

      const statsRes = await fetch(
        `${baseUrl}/api/workbench/prompt-history/stats?environmentId=env-local`,
        {
          headers: { cookie: "t3_session=readonly" },
        },
      );
      assert.equal(statsRes.status, 200);
      const statsBody = (await statsRes.json()) as {
        ok: boolean;
        data: { shown: number; modelLatencyP50Ms: number };
      };
      assert.equal(statsBody.ok, true);
      assert.equal(statsBody.data.shown, 1);
      assert.equal(statsBody.data.modelLatencyP50Ms, 520);
    } finally {
      if (server) {
        await new Promise<void>((resolve) => server!.close(() => resolve()));
      }
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
