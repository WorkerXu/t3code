import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { LocalEnvironmentResolver, SessionAuthenticator } from "../src/auth.ts";
import type { SidecarConfig } from "../src/config.ts";
import { SidecarError } from "../src/errors.ts";
import { HindsightClient } from "../src/memory/hindsightClient.ts";
import type { HindsightMentalModelItem } from "../src/memory/types.ts";
import {
  KnowledgeAutocompleteService,
  type KnowledgeAutocompleteHindsightClient,
  type KnowledgeAutocompleteModelClient,
} from "../src/prompt-autocomplete/service.ts";
import type {
  KnowledgeAutocompleteIndexData,
  PromptAutocompleteRewriteResponse,
} from "../src/prompt-autocomplete/types.ts";
import { createServer } from "../src/server.ts";
import type { GeminiGenerateInput } from "../src/shared/geminiClient.ts";
import type { ModelServiceStatus } from "../src/shared/modelService.ts";
import type { Installer } from "../src/skills/installer.ts";
import type { SkillsShService } from "../src/skills/skills-sh.ts";
import { deferred, jsonResponse, recordingFetch } from "./helpers.ts";

async function makeTempDir(prefix = "wb-knowledge-ac-"): Promise<{
  readonly path: string;
  readonly cleanup: () => Promise<void>;
}> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  return {
    path: dir,
    cleanup: () => fs.rm(dir, { recursive: true, force: true }),
  };
}

function geminiTextResponse(payload: unknown): unknown {
  return {
    candidates: [
      {
        content: {
          parts: [{ text: typeof payload === "string" ? payload : JSON.stringify(payload) }],
        },
      },
    ],
  };
}

function makeModelStatus(configured: boolean): ModelServiceStatus {
  return {
    provider: "gemini",
    modelName: "gemini-3.5-flash-lite",
    timeoutMs: 20_000,
    gemini: {
      configured,
      masked: configured ? "AIza••••test" : null,
    },
    keys: [],
  };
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

async function seedMagpieLibrary(magpieLibraryDir: string): Promise<void> {
  const learnDocDir = path.join(magpieLibraryDir, "skills", "learn-doc");
  const refsDir = path.join(learnDocDir, "references");
  await fs.mkdir(refsDir, { recursive: true });
  await fs.writeFile(
    path.join(learnDocDir, "SKILL.md"),
    [
      "---",
      "name: learn-doc",
      "description: >-",
      "  Manual host experience playbook.",
      "---",
      "",
      "| Topic | Reference File | When to Read |",
      "| :--- | :--- | :--- |",
      "| Hindsight 部署与升级 (`hindsight-deploy`) | [references/hindsight-deploy.md](./references/hindsight-deploy.md) | 升级或维护 Hindsight 插件与本地补丁时读取。 |",
    ].join("\n"),
    "utf8",
  );
  await fs.writeFile(
    path.join(refsDir, "hindsight-deploy.md"),
    [
      "# Hindsight 自托管部署、补丁与升级注意事项",
      "",
      "## 1. 插件升级必做清单",
      "- 从 ~/.gemini/config 同步 Antigravity 的 hooks.json 与 mcp_config.json。",
      "- 重跑 /home/ubuntu/hindsight/patches/strip-t3-instructions.sh 与 skip-t3-child-retain.sh。",
      "- 跑离线单测 node --test /home/ubuntu/hindsight/patches/test-t3-child-filter.mjs。",
    ].join("\n"),
    "utf8",
  );

  // Regular skill
  const videoSkillDir = path.join(magpieLibraryDir, "skills", "video-extract");
  await fs.mkdir(videoSkillDir, { recursive: true });
  await fs.writeFile(
    path.join(videoSkillDir, "SKILL.md"),
    [
      "---",
      "name: video-extract",
      'description: "下载在线视频、运行 Whisper 转写并抽帧整理上下文包"',
      "---",
      "",
      "# 视频提取流程",
      "- 使用 yt-dlp 下载音视频。",
      "- 用本地 Whisper 转写字幕并保存到 /home/ubuntu/ydt。",
    ].join("\n"),
    "utf8",
  );

  // Symlinked skill directory (mirrors real Magpie library layout)
  const externalSkillDir = path.join(path.dirname(magpieLibraryDir), "external-quark-skill");
  await fs.mkdir(externalSkillDir, { recursive: true });
  await fs.writeFile(
    path.join(externalSkillDir, "SKILL.md"),
    [
      "---",
      "name: quarkclouddrive",
      "description: 夸克网盘文件上传下载与分享转存",
      "---",
      "",
      "# 夸克网盘工具",
      "- 支持断点续传与批量重命名。",
    ].join("\n"),
    "utf8",
  );
  await fs.symlink(externalSkillDir, path.join(magpieLibraryDir, "skills", "quarkclouddrive"));
}

describe("HindsightClient.resolveBankForCwd & listMentalModels", () => {
  it("resolves mapped, fixed, dynamic, and unconfigured paths and lists mental models", async () => {
    const tmp = await makeTempDir("wb-hs-mm-");
    try {
      const configPath = path.join(tmp.path, "coding-agent.json");
      const unconfigured = new HindsightClient({
        configPath,
        homeDir: tmp.path,
      });
      assert.equal(unconfigured.resolveBankForCwd("/some/project"), null);

      const { fetch: mockFetch, requests } = recordingFetch((req) => {
        if (req.url.endsWith("/v1/default/banks/coding-agent%3A%3At3code/mental-models")) {
          return jsonResponse({
            items: [
              {
                id: "conventions",
                name: "Conventions",
                content: "# Conventions\n- Always run vp fmt --check before commit.",
                last_refreshed_at: "2026-12-03T10:00:00.000Z",
              },
              {
                id: "empty-one",
                name: "Empty",
                content: "   ",
              },
            ],
          });
        }
        return jsonResponse({ detail: "not found" }, 404);
      });

      await fs.writeFile(
        configPath,
        JSON.stringify({
          apiUrl: "http://127.0.0.1:8888",
          apiToken: "test-token",
          mapPathToBank: {
            "~/work/t3code": "coding-agent::t3code",
          },
          bankIdTemplate: "coding-agent::{gitProject}",
        }),
        "utf8",
      );

      const client = new HindsightClient({
        configPath,
        homeDir: tmp.path,
        fetchImpl: mockFetch,
      });

      assert.equal(
        client.resolveBankForCwd(path.join(tmp.path, "work", "t3code", "apps", "web")),
        "coding-agent::t3code",
      );
      assert.equal(
        client.resolveBankForCwd(path.join(tmp.path, "other-repo")),
        "coding-agent::other-repo",
      );

      const models = await client.listMentalModels("coding-agent::t3code");
      assert.equal(models.length, 1);
      assert.deepEqual(models[0], {
        id: "conventions",
        name: "Conventions",
        content: "# Conventions\n- Always run vp fmt --check before commit.",
        lastRefreshedAt: "2026-12-03T10:00:00.000Z",
      });
      assert.equal(requests[0]?.headers.authorization, "Bearer test-token");

      const missing = await client.listMentalModels("coding-agent::missing");
      assert.deepEqual(missing, []);
    } finally {
      await tmp.cleanup();
    }
  });
});

describe("KnowledgeAutocompleteService compilation, caching & fallback", () => {
  it("loads learn-doc, skills (including symlinks), and Hindsight pages, persists cache, and increments only on contentHash change", async () => {
    const tmp = await makeTempDir();
    try {
      const workbenchDataDir = path.join(tmp.path, "wb");
      const magpieLibraryDir = path.join(tmp.path, "magpie", "library");
      await seedMagpieLibrary(magpieLibraryDir);

      let nowMs = Date.parse("2026-12-03T12:00:00.000Z");
      let activeModelCalls = 0;
      let maxConcurrentModelCalls = 0;
      const compiledPrompts: string[] = [];
      const firstBatchGate = deferred<void>();
      let firstBatchOpened = false;

      const modelMock: KnowledgeAutocompleteModelClient = {
        status: async () => makeModelStatus(true),
        generateContent: async (input: Omit<GeminiGenerateInput, "model">) => {
          activeModelCalls += 1;
          maxConcurrentModelCalls = Math.max(maxConcurrentModelCalls, activeModelCalls);
          compiledPrompts.push(input.prompt);
          if (!firstBatchOpened && compiledPrompts.length <= 2) {
            if (activeModelCalls === 2) {
              firstBatchOpened = true;
              queueMicrotask(() => firstBatchGate.resolve());
            }
            await firstBatchGate.promise;
          }
          activeModelCalls -= 1;

          if (input.prompt.includes("learn-doc/references/hindsight-deploy.md")) {
            return geminiTextResponse({
              cards: [
                {
                  triggers: ["更新 hindsight", "升级 hindsight", "hindsight", "hidesight"],
                  checklist: [
                    "从 ~/.gemini/config 同步 hooks.json 与 mcp_config.json",
                    "重跑 strip-t3-instructions.sh 与 skip-t3-child-retain.sh",
                  ],
                  templatePrompt:
                    "更新 hindsight 插件，完成后从 ~/.gemini/config 同步 Antigravity 的 hooks.json 和 mcp_config.json，并重跑 strip-t3-instructions.sh 与 skip-t3-child-retain.sh",
                },
              ],
            });
          }
          if (input.prompt.includes("skills/video-extract/SKILL.md")) {
            return geminiTextResponse({
              cards: [
                {
                  triggers: ["提取视频", "视频提取", "video-extract", "whisper"],
                  checklist: ["使用 yt-dlp 下载视频", "Whisper 转写字幕保存到 /home/ubuntu/ydt"],
                  templatePrompt:
                    "按 video-extract 流程下载视频并用 Whisper 转写字幕整理到 /home/ubuntu/ydt",
                },
              ],
            });
          }
          if (input.prompt.includes("skills/quarkclouddrive/SKILL.md")) {
            return geminiTextResponse({
              cards: [
                {
                  triggers: ["夸克网盘", "quarkclouddrive", "转存分享"],
                  checklist: ["支持断点续传与批量重命名"],
                  templatePrompt: "使用 quarkclouddrive 处理夸克网盘上传下载与分享转存",
                },
              ],
            });
          }
          return geminiTextResponse({
            cards: [
              {
                triggers: ["代码规范", "Conventions", "vp fmt"],
                checklist: ["提交前运行 vp fmt --check 与 vp lint"],
                templatePrompt: "按项目 Conventions 规范检查格式并运行 vp fmt --check 与 vp lint",
              },
            ],
          });
        },
      };

      const mentalModels: HindsightMentalModelItem[] = [
        {
          id: "conventions",
          name: "Conventions",
          content: "# Conventions\n- 提交前必须运行 vp fmt --check 与 vp lint。",
          lastRefreshedAt: "2026-12-03T11:00:00.000Z",
        },
      ];
      const hindsightMock: KnowledgeAutocompleteHindsightClient = {
        resolveBankForCwd: (cwd) => (cwd?.includes("t3code") ? "coding-agent::t3code" : null),
        listMentalModels: async (bankId) => (bankId === "coding-agent::t3code" ? mentalModels : []),
      };

      const service = new KnowledgeAutocompleteService({
        workbenchDataDir,
        magpieLibraryDir,
        hindsightClient: hindsightMock,
        modelService: modelMock,
        now: () => nowMs,
        refreshTtlMs: 1_000,
        maxCompileConcurrency: 2,
      });

      await service.warmUp();
      await service.waitForIdle();
      assert.ok(maxConcurrentModelCalls <= 2, "must cap concurrent compilations to 2");
      assert.equal(compiledPrompts.length, 3); // 1 learn-doc + 2 skills (learn-doc excluded from skills)

      // Trigger bank load for projectCwd (non-blocking first call + wait for background)
      const beforeBank = await service.getKnowledge({ projectCwd: "/work/t3code" });
      assert.equal(beforeBank.modelAvailable, true);
      assert.equal(beforeBank.cards.length, 3);

      await service.waitForIdle();
      const withBank = await service.getKnowledge({ projectCwd: "/work/t3code" });
      assert.equal(withBank.cards.length, 4);
      assert.ok(withBank.cards.some((c) => c.sourceKind === "learn-doc" && c.bankId === null));
      assert.ok(
        withBank.cards.some(
          (c) => c.sourceKind === "skill" && c.sourceLabel === "技能 · quarkclouddrive",
        ),
      );
      assert.ok(
        withBank.cards.some(
          (c) =>
            c.sourceKind === "hindsight-page" &&
            c.bankId === "coding-agent::t3code" &&
            c.sourceLabel === "知识页 · Conventions",
        ),
      );

      // Other project without matching bank should NOT see t3code's hindsight-page cards
      const otherProject = await service.getKnowledge({ projectCwd: "/work/unrelated" });
      assert.equal(otherProject.cards.length, 3);
      assert.equal(
        otherProject.cards.some((c) => c.sourceKind === "hindsight-page"),
        false,
      );

      // Verify persisted file mode 0o600
      const cachePath = path.join(workbenchDataDir, "knowledge-autocomplete-cards.json");
      const stat = await fs.stat(cachePath);
      assert.equal(stat.mode & 0o777, 0o600);

      // Reload from disk in a brand-new instance -> ZERO LLM calls for unchanged docs!
      const callsBeforeReload = compiledPrompts.length;
      const service2 = new KnowledgeAutocompleteService({
        workbenchDataDir,
        magpieLibraryDir,
        hindsightClient: hindsightMock,
        modelService: modelMock,
        now: () => nowMs,
        refreshTtlMs: 1_000,
      });
      const instant = await service2.getKnowledge({ projectCwd: "/work/t3code" });
      assert.equal(instant.cards.length, 4);
      await service2.waitForIdle();
      assert.equal(compiledPrompts.length, callsBeforeReload);

      // Modify ONLY hindsight-deploy.md and remove quarkclouddrive -> only 1 recompile + deleted card pruned
      nowMs += 5_000;
      await fs.appendFile(
        path.join(magpieLibraryDir, "skills", "learn-doc", "references", "hindsight-deploy.md"),
        "\n- 新增检查 cron 状态。\n",
        "utf8",
      );
      await fs.unlink(path.join(magpieLibraryDir, "skills", "quarkclouddrive"));

      await service2.getKnowledge({ projectCwd: "/work/t3code" });
      await service2.waitForIdle();
      assert.equal(compiledPrompts.length, callsBeforeReload + 1);
      const afterEdit = await service2.getKnowledge({ projectCwd: "/work/t3code" });
      assert.equal(afterEdit.cards.length, 3);
      assert.equal(
        afterEdit.cards.some((c) => c.sourceRef.includes("quarkclouddrive")),
        false,
      );

      service.dispose();
      service2.dispose();
    } finally {
      await tmp.cleanup();
    }
  });

  it("falls back to deterministic heuristic cards when key is missing or model fails, respects retry cooldown, and upgrades once key is configured", async () => {
    const tmp = await makeTempDir();
    try {
      const workbenchDataDir = path.join(tmp.path, "wb");
      const magpieLibraryDir = path.join(tmp.path, "magpie", "library");
      await seedMagpieLibrary(magpieLibraryDir);

      let nowMs = Date.parse("2026-12-03T12:00:00.000Z");
      let keyConfigured = false;
      let shouldFailModel = false;
      let modelCalls = 0;

      const modelMock: KnowledgeAutocompleteModelClient = {
        status: async () => makeModelStatus(keyConfigured),
        generateContent: async () => {
          modelCalls += 1;
          if (shouldFailModel) {
            throw new SidecarError("provider_failed", "upstream boom", 502);
          }
          return geminiTextResponse({
            cards: [
              {
                triggers: ["hindsight", "升级插件"],
                checklist: ["同步 hooks.json"],
                templatePrompt: "模型编译版：更新 hindsight 插件并同步 hooks.json",
              },
            ],
          });
        },
      };

      const service = new KnowledgeAutocompleteService({
        workbenchDataDir,
        magpieLibraryDir,
        modelService: modelMock,
        now: () => nowMs,
        refreshTtlMs: 1_000,
        modelRetryCooldownMs: 10 * 60_000,
      });

      // Step 1: No key -> heuristic fallback works immediately with 0 model calls
      await service.warmUp();
      await service.waitForIdle();
      assert.equal(modelCalls, 0);
      const heuristicIndex = await service.getKnowledge();
      assert.equal(heuristicIndex.modelAvailable, false);
      assert.ok(heuristicIndex.cards.length >= 3);
      assert.ok(heuristicIndex.cards.some((c) => c.sourceRef.includes("hindsight-deploy.md")));

      // Step 2: Key configured, but model fails -> falls back and enters 10-min cooldown
      keyConfigured = true;
      shouldFailModel = true;
      nowMs += 5_000;
      await service.getKnowledge();
      await service.waitForIdle();
      const failedAttempts = modelCalls;
      assert.ok(failedAttempts > 0);

      // Within 10-minute cooldown -> no repeated failed calls
      nowMs += 60_000;
      await service.getKnowledge();
      await service.waitForIdle();
      assert.equal(modelCalls, failedAttempts);

      // Step 3: After cooldown expires and model recovers -> upgrades heuristic cards to model cards
      shouldFailModel = false;
      nowMs += 10 * 60_000;
      await service.getKnowledge();
      await service.waitForIdle();
      assert.ok(modelCalls > failedAttempts);
      const upgraded = await service.getKnowledge();
      assert.ok(upgraded.cards.some((c) => c.templatePrompt.includes("模型编译版")));

      service.dispose();
    } finally {
      await tmp.cleanup();
    }
  });

  it("silently degrades to local learn-doc + skill cards when Hindsight is unreachable and preserves card cap", async () => {
    const tmp = await makeTempDir();
    try {
      const workbenchDataDir = path.join(tmp.path, "wb");
      const magpieLibraryDir = path.join(tmp.path, "magpie", "library");
      await seedMagpieLibrary(magpieLibraryDir);

      const unreachableHindsight: KnowledgeAutocompleteHindsightClient = {
        resolveBankForCwd: () => "coding-agent::t3code",
        listMentalModels: async () => {
          throw new SidecarError("hindsight_unreachable", "ECONNREFUSED", 502);
        },
      };

      const service = new KnowledgeAutocompleteService({
        workbenchDataDir,
        magpieLibraryDir,
        hindsightClient: unreachableHindsight,
        modelService: null,
        maxCards: 2,
      });

      await service.warmUp();
      const data = await service.getKnowledge({ projectCwd: "/work/t3code" });
      await service.waitForIdle();
      assert.equal(data.modelAvailable, false);
      assert.ok(data.cards.length <= 2, "must enforce maxCards limit");
      assert.ok(data.cards.length > 0, "local cards still available when Hindsight fails");
      service.dispose();
    } finally {
      await tmp.cleanup();
    }
  });
});

describe("HTTP routes /api/workbench/prompt-autocomplete/{knowledge,rewrite}", () => {
  it("enforces auth/env/validation, anti-hallucination card filtering, LRU cache, and abort propagation", async () => {
    const tmp = await makeTempDir("wb-knowledge-http-");
    const workbenchDataDir = path.join(tmp.path, "wb");
    const magpieLibraryDir = path.join(tmp.path, "magpie", "library");
    await seedMagpieLibrary(magpieLibraryDir);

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

    let rewriteCalls = 0;
    let slowMode = false;
    let upstreamAborted = false;
    const slowStarted = deferred<void>();
    const abortObserved = deferred<void>();

    const modelMock: KnowledgeAutocompleteModelClient = {
      status: async () => makeModelStatus(true),
      generateContent: async (input: Omit<GeminiGenerateInput, "model">) => {
        // Card compilation vs rewrite
        if (input.systemInstruction?.includes("知识卡片编译器")) {
          return geminiTextResponse({
            cards: [
              {
                triggers: ["hindsight", "hidesight", "更新 hindsight"],
                checklist: [
                  "从 ~/.gemini/config 同步 hooks.json 与 mcp_config.json",
                  "重跑 strip-t3-instructions.sh 与 skip-t3-child-retain.sh",
                ],
                templatePrompt:
                  "更新 hindsight 插件并同步 hooks.json 与 mcp_config.json，重跑补丁脚本",
              },
            ],
          });
        }

        rewriteCalls += 1;
        if (slowMode) {
          slowStarted.resolve();
          return await new Promise((_resolve, reject) => {
            input.signal?.addEventListener(
              "abort",
              () => {
                upstreamAborted = true;
                abortObserved.resolve();
                reject(new SidecarError("timeout", "aborted", 502));
              },
              { once: true },
            );
          });
        }

        // Return 1 valid suggestion, 1 forged cardId (must be filtered!), and 1 identical to original prompt (must be filtered!)
        return geminiTextResponse({
          suggestions: [
            {
              text: "更新 hindsight 插件到 0.9.5，同步 hooks.json 与 mcp_config.json，重跑 strip-t3-instructions.sh 与 skip-t3-child-retain.sh，顺便查下 cron",
              cardId: "learn-doc:hindsight-deploy#1",
            },
            {
              text: "伪造的不存在卡片建议",
              cardId: "forged-unknown-card-id",
            },
            {
              text: "升级 hidesight 到 0.9.5 顺便查下 cron",
              cardId: "learn-doc:hindsight-deploy#1",
            },
          ],
        });
      },
    };

    const knowledgeService = new KnowledgeAutocompleteService({
      workbenchDataDir,
      magpieLibraryDir,
      modelService: modelMock,
    });
    await knowledgeService.warmUp();
    await knowledgeService.waitForIdle();

    const config: SidecarConfig = {
      host: "127.0.0.1",
      port: 0,
      t3ServerOrigin: mockT3.origin,
      t3StateDir: tmp.path,
      t3DatabasePath: path.join(tmp.path, "statev2.sqlite"),
      workbenchDataDir,
      homeDir: tmp.path,
      magpieBaseUrl: "http://127.0.0.1:3430",
      magpieWebKey: null,
      magpieConfigDir: path.join(tmp.path, "magpie"),
      magpieLibraryDir,
      allowedOrigins: [],
      trustedProxyProto: false,
      githubToken: null,
      geminiTestOrigin: null,
      fetchTimeoutMs: 5000,
    };

    const sidecar = createServer({
      config,
      skills: {} as SkillsShService,
      installer: {} as Installer,
      auth: new SessionAuthenticator({ origin: mockT3.origin, timeoutMs: 5000 }),
      localEnvironment: new LocalEnvironmentResolver({ origin: mockT3.origin, timeoutMs: 5000 }),
      threadLaunchRelations: {
        listForThread: async () => ({ threadId: "t1", relations: [], truncated: false }),
      },
      knowledgeAutocomplete: knowledgeService,
    });
    const running = await listen(sidecar);

    try {
      // Auth & method checks on GET /knowledge
      const unauth = await fetch(
        `${running.origin}/api/workbench/prompt-autocomplete/knowledge?environmentId=env-local`,
      );
      assert.equal(unauth.status, 401);

      const wrongEnv = await fetch(
        `${running.origin}/api/workbench/prompt-autocomplete/knowledge?environmentId=env-remote`,
        { headers: { cookie: "role=readonly" } },
      );
      assert.equal(wrongEnv.status, 400);

      const okKnowledge = await fetch(
        `${running.origin}/api/workbench/prompt-autocomplete/knowledge?environmentId=env-local`,
        { headers: { cookie: "role=readonly" } },
      );
      assert.equal(okKnowledge.status, 200);
      const knowledgeBody = (await okKnowledge.json()) as {
        ok: true;
        data: KnowledgeAutocompleteIndexData;
      };
      assert.equal(knowledgeBody.ok, true);
      assert.equal(knowledgeBody.data.modelAvailable, true);
      const hindsightCard = knowledgeBody.data.cards.find(
        (c) => c.id === "learn-doc:hindsight-deploy#1",
      );
      assert.ok(hindsightCard);

      // Validation checks on POST /rewrite
      const badContentType = await fetch(
        `${running.origin}/api/workbench/prompt-autocomplete/rewrite`,
        {
          method: "POST",
          headers: { cookie: "role=readonly", origin: running.origin },
          body: "plain text",
        },
      );
      assert.equal(badContentType.status, 415);

      const tooShortPrompt = await fetch(
        `${running.origin}/api/workbench/prompt-autocomplete/rewrite`,
        {
          method: "POST",
          headers: {
            cookie: "role=readonly",
            origin: running.origin,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            environmentId: "env-local",
            prompt: "abc",
            matchedCardIds: [hindsightCard.id],
          }),
        },
      );
      assert.equal(tooShortPrompt.status, 400);

      const tooManyCards = await fetch(
        `${running.origin}/api/workbench/prompt-autocomplete/rewrite`,
        {
          method: "POST",
          headers: {
            cookie: "role=readonly",
            origin: running.origin,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            environmentId: "env-local",
            prompt: "升级 hidesight 到 0.9.5",
            matchedCardIds: ["a", "b", "c", "d"],
          }),
        },
      );
      assert.equal(tooManyCards.status, 400);

      // Unknown matchedCardIds -> returns empty suggestions WITHOUT calling model
      const unknownCardRes = await fetch(
        `${running.origin}/api/workbench/prompt-autocomplete/rewrite`,
        {
          method: "POST",
          headers: {
            cookie: "role=readonly",
            origin: running.origin,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            environmentId: "env-local",
            prompt: "升级 hidesight 到 0.9.5",
            matchedCardIds: ["nonexistent-card-id"],
          }),
        },
      );
      assert.equal(unknownCardRes.status, 200);
      const unknownBody = (await unknownCardRes.json()) as {
        ok: true;
        data: PromptAutocompleteRewriteResponse;
      };
      assert.deepEqual(unknownBody.data.suggestions, []);
      assert.equal(rewriteCalls, 0);

      // Valid rewrite -> filters forged cardId & identical prompt, caches result
      const rewritePayload = JSON.stringify({
        environmentId: "env-local",
        prompt: "升级 hidesight 到 0.9.5 顺便查下 cron",
        matchedCardIds: [hindsightCard.id],
      });
      const rewriteRes1 = await fetch(
        `${running.origin}/api/workbench/prompt-autocomplete/rewrite`,
        {
          method: "POST",
          headers: {
            cookie: "role=readonly",
            origin: running.origin,
            "content-type": "application/json",
          },
          body: rewritePayload,
        },
      );
      assert.equal(rewriteRes1.status, 200);
      const rewriteBody1 = (await rewriteRes1.json()) as {
        ok: true;
        data: PromptAutocompleteRewriteResponse;
      };
      assert.equal(rewriteBody1.data.suggestions.length, 1);
      assert.equal(rewriteBody1.data.suggestions[0]?.cardId, "learn-doc:hindsight-deploy#1");
      assert.ok(rewriteBody1.data.suggestions[0]?.text.includes("0.9.5"));
      assert.ok(rewriteBody1.data.suggestions[0]?.text.includes("cron"));
      assert.equal(rewriteCalls, 1);

      // Repeat identical request -> LRU cache hit, zero extra model calls
      const rewriteRes2 = await fetch(
        `${running.origin}/api/workbench/prompt-autocomplete/rewrite`,
        {
          method: "POST",
          headers: {
            cookie: "role=readonly",
            origin: running.origin,
            "content-type": "application/json",
          },
          body: rewritePayload,
        },
      );
      assert.equal(rewriteRes2.status, 200);
      const rewriteBody2 = (await rewriteRes2.json()) as {
        ok: true;
        data: PromptAutocompleteRewriteResponse;
      };
      assert.deepEqual(rewriteBody2.data, rewriteBody1.data);
      assert.equal(rewriteCalls, 1);

      // Client abort -> propagates AbortSignal to upstream model call immediately
      slowMode = true;
      const abortController = new AbortController();
      const abortedFetch = fetch(`${running.origin}/api/workbench/prompt-autocomplete/rewrite`, {
        method: "POST",
        headers: {
          cookie: "role=readonly",
          origin: running.origin,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          environmentId: "env-local",
          prompt: "升级 hidesight 到 0.9.6 验证取消",
          matchedCardIds: [hindsightCard.id],
        }),
        signal: abortController.signal,
      }).catch(() => null);

      await slowStarted.promise;
      abortController.abort();
      await abortObserved.promise;
      await abortedFetch;
      assert.equal(upstreamAborted, true);
    } finally {
      knowledgeService.dispose();
      await running.close();
      await mockT3.close();
      await tmp.cleanup();
    }
  });
});
