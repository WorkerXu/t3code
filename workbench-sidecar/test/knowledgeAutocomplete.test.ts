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
import type { HindsightRecallRequest } from "../src/memory/types.ts";
import {
  DEFAULT_RECALL_REWRITE_TOTAL_TIMEOUT_MS,
  DEFAULT_RECALL_TIMEOUT_MS,
  DEFAULT_REWRITE_TIMEOUT_MS,
  isGenericActionOnlyPrompt,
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
      "| 视频提取 (`video-extract`) | [references/video-extract.md](./references/video-extract.md) | 下载在线视频并本地转写字幕时读取。 |",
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
  await fs.writeFile(
    path.join(refsDir, "video-extract.md"),
    [
      "# 视频提取与解析流程",
      "",
      "## 1. 离线链路",
      "- 默认使用 /home/ubuntu/ydt/bin/ydt 下载视频并抽帧转写。",
      "- 产物落在 /home/ubuntu/ydt/items/ 目录。",
    ].join("\n"),
    "utf8",
  );

  // Regular skill (must be ignored by default — only learn-doc is indexed)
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
        if (
          req.url.endsWith(
            "/v1/default/banks/coding-agent%3A%3At3code/mental-models?detail=content",
          )
        ) {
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
  it("loads and compiles only learn-doc by default, prunes legacy skill and hindsight-page cache entries to disk, never calls listMentalModels, and increments only on contentHash change", async () => {
    const tmp = await makeTempDir();
    try {
      const workbenchDataDir = path.join(tmp.path, "wb");
      const magpieLibraryDir = path.join(tmp.path, "magpie", "library");
      await seedMagpieLibrary(magpieLibraryDir);

      // Seed a legacy persisted cache containing obsolete `skill` and `hindsight-page` records to verify auto-pruning.
      await fs.mkdir(workbenchDataDir, { recursive: true });
      const cachePath = path.join(workbenchDataDir, "knowledge-autocomplete-cards.json");
      await fs.writeFile(
        cachePath,
        JSON.stringify({
          version: 1,
          updatedAt: "2026-12-03T10:00:00.000Z",
          documents: {
            "skill:quarkclouddrive": {
              docKey: "skill:quarkclouddrive",
              sourceKind: "skill",
              bankId: null,
              contentHash: "legacy-hash",
              compiledBy: "model",
              updatedAt: "2026-12-03T10:00:00.000Z",
              cards: [
                {
                  id: "skill:quarkclouddrive#1",
                  docKey: "skill:quarkclouddrive",
                  sourceKind: "skill",
                  sourceLabel: "技能 · quarkclouddrive",
                  sourceRef: "skills/quarkclouddrive/SKILL.md",
                  bankId: null,
                  triggers: ["夸克网盘", "quarkclouddrive"],
                  checklist: ["支持断点续传"],
                  templatePrompt: "使用 quarkclouddrive 上传下载",
                  updatedAt: "2026-12-03T10:00:00.000Z",
                },
              ],
            },
            "hindsight-page:coding-agent::t3code:conventions": {
              docKey: "hindsight-page:coding-agent::t3code:conventions",
              sourceKind: "hindsight-page",
              bankId: "coding-agent::t3code",
              contentHash: "legacy-page-hash",
              compiledBy: "model",
              updatedAt: "2026-12-03T10:00:00.000Z",
              cards: [
                {
                  id: "hindsight-page:coding-agent::t3code:conventions#1",
                  docKey: "hindsight-page:coding-agent::t3code:conventions",
                  sourceKind: "hindsight-page",
                  sourceLabel: "知识页 · Conventions",
                  sourceRef: "Conventions",
                  bankId: "coding-agent::t3code",
                  triggers: ["代码规范", "Conventions", "vp fmt"],
                  checklist: ["提交前运行 vp fmt --check 与 vp lint"],
                  templatePrompt: "修改代码提交前记得跑 vp fmt --check 和 vp lint",
                  updatedAt: "2026-12-03T10:00:00.000Z",
                },
              ],
            },
          },
        }),
        "utf8",
      );

      let nowMs = Date.parse("2026-12-03T12:00:00.000Z");
      let activeModelCalls = 0;
      let maxConcurrentModelCalls = 0;
      const compiledInputs: Array<Omit<GeminiGenerateInput, "model">> = [];
      const firstBatchGate = deferred<void>();
      let firstBatchOpened = false;

      const modelMock: KnowledgeAutocompleteModelClient = {
        status: async () => makeModelStatus(true),
        generateContent: async (input: Omit<GeminiGenerateInput, "model">) => {
          activeModelCalls += 1;
          maxConcurrentModelCalls = Math.max(maxConcurrentModelCalls, activeModelCalls);
          compiledInputs.push(input);
          if (!firstBatchOpened && compiledInputs.length <= 2) {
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
                    "更新 hindsight 插件，完成后同步 hooks.json 和 mcp_config.json，并重跑两个补丁脚本",
                },
              ],
            });
          }
          return geminiTextResponse({
            cards: [
              {
                triggers: ["提取视频", "视频提取", "video-extract", "ydt"],
                checklist: ["使用 /home/ubuntu/ydt/bin/ydt 离线链路"],
                templatePrompt: "用 /home/ubuntu/ydt/bin/ydt 下载视频并完成抽帧和本地转写",
              },
            ],
          });
        },
      };

      let listMentalModelsCalls = 0;
      const hindsightWithMentalModels = {
        resolveBankForCwd: (cwd: string | null | undefined) =>
          cwd?.includes("t3code") ? "coding-agent::t3code" : null,
        listMentalModels: async () => {
          listMentalModelsCalls += 1;
          return [];
        },
        recall: async () => ({ results: [], entitiesCount: 0, chunksCount: 0 }),
      };

      const service = new KnowledgeAutocompleteService({
        workbenchDataDir,
        magpieLibraryDir,
        hindsightClient: hindsightWithMentalModels,
        modelService: modelMock,
        now: () => nowMs,
        refreshTtlMs: 1_000,
        maxCompileConcurrency: 2,
      });

      await service.warmUp();
      await service.waitForIdle();
      assert.ok(maxConcurrentModelCalls <= 2, "must cap concurrent compilations to 2");
      assert.equal(compiledInputs.length, 2); // Only 2 learn-doc refs (regular skills and hindsight pages excluded)
      assert.ok(compiledInputs.every((call) => call.thinkingLevel === "minimal"));
      assert.ok(
        compiledInputs.every(
          (call) =>
            !call.prompt.includes("skills/quarkclouddrive/SKILL.md") &&
            !call.prompt.includes("hindsight-page"),
        ),
      );

      // Legacy persisted `skill` and `hindsight-page` cache entries must be purged from memory and persisted disk file.
      const persistedAfterWarmup = JSON.parse(await fs.readFile(cachePath, "utf8")) as {
        documents: Record<string, unknown>;
      };
      assert.equal("skill:quarkclouddrive" in persistedAfterWarmup.documents, false);
      assert.equal(
        "hindsight-page:coding-agent::t3code:conventions" in persistedAfterWarmup.documents,
        false,
      );
      assert.equal("learn-doc:hindsight-deploy" in persistedAfterWarmup.documents, true);
      assert.equal("learn-doc:video-extract" in persistedAfterWarmup.documents, true);

      // getKnowledge for a mapped projectCwd must return only learn-doc cards and never invoke listMentalModels.
      const knowledge = await service.getKnowledge({ projectCwd: "/work/t3code" });
      await service.waitForIdle();
      assert.equal(listMentalModelsCalls, 0);
      assert.equal(knowledge.modelAvailable, true);
      assert.equal(knowledge.cards.length, 2);
      assert.ok(knowledge.cards.every((c) => c.sourceKind === "learn-doc" && c.bankId === null));

      const otherProject = await service.getKnowledge({ projectCwd: "/work/unrelated" });
      assert.equal(otherProject.cards.length, 2);
      assert.ok(otherProject.cards.every((c) => c.sourceKind === "learn-doc"));

      // Verify persisted file mode 0o600
      const stat = await fs.stat(cachePath);
      assert.equal(stat.mode & 0o777, 0o600);

      // Reload from disk in a brand-new instance -> ZERO LLM calls for unchanged docs and ZERO listMentalModels calls!
      const callsBeforeReload = compiledInputs.length;
      const service2 = new KnowledgeAutocompleteService({
        workbenchDataDir,
        magpieLibraryDir,
        hindsightClient: hindsightWithMentalModels,
        modelService: modelMock,
        now: () => nowMs,
        refreshTtlMs: 1_000,
      });
      const instant = await service2.getKnowledge({ projectCwd: "/work/t3code" });
      assert.equal(instant.cards.length, 2);
      await service2.waitForIdle();
      assert.equal(compiledInputs.length, callsBeforeReload);
      assert.equal(listMentalModelsCalls, 0);

      // Modify ONLY hindsight-deploy.md and remove video-extract.md -> only 1 recompile + deleted card pruned
      nowMs += 5_000;
      await fs.appendFile(
        path.join(magpieLibraryDir, "skills", "learn-doc", "references", "hindsight-deploy.md"),
        "\n- 新增检查 cron 状态。\n",
        "utf8",
      );
      await fs.unlink(
        path.join(magpieLibraryDir, "skills", "learn-doc", "references", "video-extract.md"),
      );

      await service2.getKnowledge({ projectCwd: "/work/t3code" });
      await service2.waitForIdle();
      assert.equal(compiledInputs.length, callsBeforeReload + 1);
      const afterEdit = await service2.getKnowledge({ projectCwd: "/work/t3code" });
      assert.equal(afterEdit.cards.length, 1);
      assert.equal(
        afterEdit.cards.some((c) => c.sourceRef.includes("video-extract.md")),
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
      assert.ok(heuristicIndex.cards.length >= 2);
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

  it("silently serves local learn-doc cards when Hindsight is unreachable and preserves card cap", async () => {
    const tmp = await makeTempDir();
    try {
      const workbenchDataDir = path.join(tmp.path, "wb");
      const magpieLibraryDir = path.join(tmp.path, "magpie", "library");
      await seedMagpieLibrary(magpieLibraryDir);

      const unreachableHindsight: KnowledgeAutocompleteHindsightClient = {
        resolveBankForCwd: () => "coding-agent::t3code",
        recall: async () => {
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
    const rewriteModelInputs: Array<Omit<GeminiGenerateInput, "model">> = [];
    let slowMode = false;
    let upstreamAborted = false;
    const slowStarted = deferred<void>();
    const abortObserved = deferred<void>();

    const modelMock: KnowledgeAutocompleteModelClient = {
      status: async () => makeModelStatus(true),
      generateContent: async (input: Omit<GeminiGenerateInput, "model">) => {
        // Card compilation vs rewrite
        if (input.systemInstruction?.includes("卡片编译器")) {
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
        rewriteModelInputs.push(input);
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

        if (input.prompt.includes("今天中午吃什么")) {
          return geminiTextResponse({ suggestions: [] });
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
            prompt: "a",
            matchedCardIds: [hindsightCard.id],
          }),
        },
      );
      assert.equal(tooShortPrompt.status, 400);

      const invalidMode = await fetch(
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
            mode: "invalid",
            prompt: "部署",
          }),
        },
      );
      assert.equal(invalidMode.status, 400);

      const invalidNoProject = await fetch(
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
            mode: "recall",
            prompt: "部署",
            noProject: "yes",
          }),
        },
      );
      assert.equal(invalidNoProject.status, 400);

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
      assert.equal(rewriteBody1.data.cacheable, true);
      assert.equal(rewriteBody1.data.suggestions.length, 1);
      assert.equal(rewriteBody1.data.suggestions[0]?.cardId, "learn-doc:hindsight-deploy#1");
      assert.ok(rewriteBody1.data.suggestions[0]?.text.includes("0.9.5"));
      assert.ok(rewriteBody1.data.suggestions[0]?.text.includes("cron"));
      assert.equal(rewriteCalls, 1);
      assert.equal(rewriteModelInputs[0]?.thinkingLevel, "minimal");
      assert.equal(rewriteModelInputs[0]?.maxOutputTokens, 256);
      assert.match(rewriteModelInputs[0]?.systemInstruction ?? "", /0 到 2 条/);
      assert.match(rewriteModelInputs[0]?.systemInstruction ?? "", /返回空数组/);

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

      // Unrelated card rewrite -> model returns { suggestions: [] }, served cleanly and cached in LRU
      const emptyRewritePayload = JSON.stringify({
        environmentId: "env-local",
        mode: "cards",
        prompt: "今天中午吃什么",
        matchedCardIds: [hindsightCard.id],
      });
      const emptyRewriteRes1 = await fetch(
        `${running.origin}/api/workbench/prompt-autocomplete/rewrite`,
        {
          method: "POST",
          headers: {
            cookie: "role=readonly",
            origin: running.origin,
            "content-type": "application/json",
          },
          body: emptyRewritePayload,
        },
      );
      assert.equal(emptyRewriteRes1.status, 200);
      const emptyRewriteBody1 = (await emptyRewriteRes1.json()) as {
        ok: true;
        data: PromptAutocompleteRewriteResponse;
      };
      assert.deepEqual(emptyRewriteBody1.data.suggestions, []);
      assert.equal(rewriteCalls, 2);

      const emptyRewriteRes2 = await fetch(
        `${running.origin}/api/workbench/prompt-autocomplete/rewrite`,
        {
          method: "POST",
          headers: {
            cookie: "role=readonly",
            origin: running.origin,
            "content-type": "application/json",
          },
          body: emptyRewritePayload,
        },
      );
      assert.equal(emptyRewriteRes2.status, 200);
      const emptyRewriteBody2 = (await emptyRewriteRes2.json()) as {
        ok: true;
        data: PromptAutocompleteRewriteResponse;
      };
      assert.deepEqual(emptyRewriteBody2.data.suggestions, []);
      assert.equal(rewriteCalls, 2);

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

  it("enforces 6s recall / 8s end-to-end budget pass-through and strictly caches only normal results", async () => {
    assert.equal(DEFAULT_RECALL_TIMEOUT_MS, 6_000);
    assert.equal(DEFAULT_REWRITE_TIMEOUT_MS, 8_000);
    assert.equal(DEFAULT_RECALL_REWRITE_TOTAL_TIMEOUT_MS, 8_000);

    const tmp = await makeTempDir("wb-knowledge-budget-cache-");
    const hangServer = http.createServer((_req, _res) => {
      // Intentionally never responds so recallTotalTimeoutMs aborts the request.
    });
    const hanging = await listen(hangServer);
    try {
      const workbenchDataDir = path.join(tmp.path, "wb");
      const magpieLibraryDir = path.join(tmp.path, "magpie", "library");
      await seedMagpieLibrary(magpieLibraryDir);

      let nowMs = Date.parse("2026-12-04T02:00:00.000Z");
      let recallBehavior:
        | "ok"
        | "advance-2500"
        | "advance-7800"
        | "throw"
        | "personal-fail"
        | "hang" = "ok";
      let modelBehavior: "ok" | "empty-valid" | "throw" | "invalid-json" | "empty-text" = "ok";
      let modelConfigured = true;
      let recallCount = 0;
      let modelCount = 0;
      let recallAbortedByTimeout = false;
      const recordedModelTimeouts: Array<number | undefined> = [];

      const makeItem = (id: string, text: string) => ({
        id,
        bankId: "coding-agent::t3code",
        type: "observation",
        text,
        context: null,
        entities: [],
        tags: [],
        occurredStart: null,
        occurredEnd: null,
        mentionedAt: null,
        documentId: null,
        chunkId: null,
        chunkText: null,
      });

      const hindsightMock: KnowledgeAutocompleteHindsightClient = {
        resolveBankForCwd: () => "coding-agent::t3code",
        recall: async (req, signal) => {
          recallCount += 1;
          if (recallBehavior === "hang") {
            try {
              await fetch(`${hanging.origin}/hang`, { signal });
            } catch (error) {
              if (signal?.aborted) {
                recallAbortedByTimeout = true;
              }
              throw error;
            }
            return { results: [], entitiesCount: 0, chunksCount: 0 };
          }
          if (recallBehavior === "throw") {
            throw new SidecarError("hindsight_unreachable", "ECONNREFUSED", 502);
          }
          if (recallBehavior === "personal-fail" && req.query.includes("用户身份")) {
            throw new SidecarError("hindsight_timeout", "personal timeout", 504);
          }
          if (recallBehavior === "advance-2500") {
            nowMs += 2_500;
          } else if (recallBehavior === "advance-7800") {
            nowMs += 7_800;
          }
          return {
            results: [makeItem("m1", "t3code 部署前需要先跑 web build 和 sidecar build")],
            entitiesCount: 0,
            chunksCount: 0,
          };
        },
      };

      const modelMock: KnowledgeAutocompleteModelClient = {
        status: async () => makeModelStatus(modelConfigured),
        generateContent: async (input: Omit<GeminiGenerateInput, "model">) => {
          if (input.systemInstruction?.includes("卡片编译器")) {
            return geminiTextResponse({
              cards: [
                {
                  triggers: ["hindsight", "升级 hindsight"],
                  checklist: ["重跑 strip-t3-instructions.sh"],
                  templatePrompt: "升级 hindsight 后重跑 strip-t3-instructions.sh",
                },
              ],
            });
          }
          modelCount += 1;
          recordedModelTimeouts.push(input.timeoutMs);
          if (modelBehavior === "throw") {
            throw new SidecarError("timeout", "gemini timeout", 504);
          }
          if (modelBehavior === "invalid-json") {
            return geminiTextResponse("not valid json {{{");
          }
          if (modelBehavior === "empty-text") {
            return { candidates: [{ content: { parts: [{ text: "   " }] } }] };
          }
          if (modelBehavior === "empty-valid") {
            return geminiTextResponse({ suggestions: [] });
          }
          if (input.systemInstruction?.includes("贴合原意改写助手")) {
            return geminiTextResponse({
              suggestions: [
                {
                  text: "升级 hindsight 到最新版本并重跑 strip-t3-instructions.sh",
                  cardId: "learn-doc:hindsight-deploy#1",
                },
              ],
            });
          }
          return geminiTextResponse({
            suggestions: [{ text: "部署前先跑 web 和 sidecar build" }],
          });
        },
      };

      const service = new KnowledgeAutocompleteService({
        workbenchDataDir,
        magpieLibraryDir,
        hindsightClient: hindsightMock,
        modelService: modelMock,
        now: () => nowMs,
      });
      await service.warmUp();
      await service.waitForIdle();

      // 1. Recall takes 2500ms of 8000ms total budget -> Gemini receives remaining 5500ms budget & caches
      recallBehavior = "advance-2500";
      modelBehavior = "ok";
      const budgetRes = await service.rewritePrompt({
        mode: "recall",
        prompt: "检查部署流程",
        projectCwd: "/work/t3code",
      });
      assert.equal(budgetRes.cacheable, true);
      assert.equal(budgetRes.suggestions.length, 1);
      assert.equal(recordedModelTimeouts.at(-1), 5_500);

      const recallsAfterBudget = recallCount;
      const modelsAfterBudget = modelCount;
      const budgetCached = await service.rewritePrompt({
        mode: "recall",
        prompt: "检查部署流程",
        projectCwd: "/work/t3code",
      });
      assert.deepEqual(budgetCached, budgetRes);
      assert.equal(recallCount, recallsAfterBudget);
      assert.equal(modelCount, modelsAfterBudget);

      // 2. End-to-end budget exhausted (7800ms elapsed, only 200ms < 300ms remaining) -> skips Gemini, cacheable: false, NOT cached
      recallBehavior = "advance-7800";
      const modelsBeforeExhaust = modelCount;
      const exhaustedRes = await service.rewritePrompt({
        mode: "recall",
        prompt: "预算耗尽测试",
        projectCwd: "/work/t3code",
      });
      assert.deepEqual(exhaustedRes, { suggestions: [], cacheable: false });
      assert.equal(modelCount, modelsBeforeExhaust, "must not call Gemini with <300ms left");

      // Next identical call retries upstream because previous failure was NOT cached
      recallBehavior = "ok";
      const recoveredExhausted = await service.rewritePrompt({
        mode: "recall",
        prompt: "预算耗尽测试",
        projectCwd: "/work/t3code",
      });
      assert.equal(recoveredExhausted.cacheable, true);
      assert.equal(recoveredExhausted.suggestions.length, 1);
      assert.equal(modelCount, modelsBeforeExhaust + 1);

      // 3. Upstream recall failure -> cacheable: false, NOT cached, retries next time
      recallBehavior = "throw";
      const failedRecall = await service.rewritePrompt({
        mode: "recall",
        prompt: "召回失败重试测试",
        projectCwd: "/work/t3code",
      });
      assert.deepEqual(failedRecall, { suggestions: [], cacheable: false });

      recallBehavior = "ok";
      const recoveredRecall = await service.rewritePrompt({
        mode: "recall",
        prompt: "召回失败重试测试",
        projectCwd: "/work/t3code",
      });
      assert.equal(recoveredRecall.cacheable, true);
      assert.equal(recoveredRecall.suggestions.length, 1);

      // 4. Personal context recall failure while main recall succeeds -> degraded cacheable: false, NOT cached
      recallBehavior = "personal-fail";
      const degradedPersonal = await service.rewritePrompt({
        mode: "recall",
        prompt: "我这里的部署方案",
        projectCwd: "/work/t3code",
      });
      assert.equal(degradedPersonal.cacheable, false);
      const recallsBeforePersonalRetry = recallCount;
      recallBehavior = "ok";
      const recoveredPersonal = await service.rewritePrompt({
        mode: "recall",
        prompt: "我这里的部署方案",
        projectCwd: "/work/t3code",
      });
      assert.equal(recoveredPersonal.cacheable, true);
      assert.ok(recallCount > recallsBeforePersonalRetry);

      // 5. Gemini failure, invalid JSON, and empty text in mode=recall -> cacheable: false, NOT cached
      for (const badMode of ["throw", "invalid-json", "empty-text"] as const) {
        modelBehavior = badMode;
        const prompt = `召回模型异常-${badMode}`;
        const badRes = await service.rewritePrompt({
          mode: "recall",
          prompt,
          projectCwd: "/work/t3code",
        });
        assert.deepEqual(badRes, { suggestions: [], cacheable: false });

        modelBehavior = "ok";
        const retryRes = await service.rewritePrompt({
          mode: "recall",
          prompt,
          projectCwd: "/work/t3code",
        });
        assert.equal(retryRes.cacheable, true);
        assert.equal(retryRes.suggestions.length, 1);
      }

      // 6. mode=cards: Gemini failure / invalid JSON -> cacheable: false (not cached); normal empty JSON -> cacheable: true (cached)
      modelBehavior = "invalid-json";
      const badCards = await service.rewritePrompt({
        mode: "cards",
        prompt: "升级 hindsight 补丁",
        matchedCardIds: ["learn-doc:hindsight-deploy#1"],
      });
      assert.deepEqual(badCards, { suggestions: [], cacheable: false });

      modelBehavior = "throw";
      const throwCards = await service.rewritePrompt({
        mode: "cards",
        prompt: "升级 hindsight 补丁",
        matchedCardIds: ["learn-doc:hindsight-deploy#1"],
      });
      assert.deepEqual(throwCards, { suggestions: [], cacheable: false });

      modelBehavior = "empty-valid";
      const emptyCards = await service.rewritePrompt({
        mode: "cards",
        prompt: "升级 hindsight 补丁",
        matchedCardIds: ["learn-doc:hindsight-deploy#1"],
      });
      assert.deepEqual(emptyCards, { suggestions: [], cacheable: true });
      const modelsAfterEmptyCards = modelCount;
      const emptyCardsCached = await service.rewritePrompt({
        mode: "cards",
        prompt: "升级 hindsight 补丁",
        matchedCardIds: ["learn-doc:hindsight-deploy#1"],
      });
      assert.deepEqual(emptyCardsCached, { suggestions: [], cacheable: true });
      assert.equal(modelCount, modelsAfterEmptyCards);

      // 7. Model unconfigured -> cacheable: false, retries once configured
      modelConfigured = false;
      const unconfiguredRes = await service.rewritePrompt({
        mode: "recall",
        prompt: "未配置模型重试",
        projectCwd: "/work/t3code",
      });
      assert.deepEqual(unconfiguredRes, { suggestions: [], cacheable: false });

      modelConfigured = true;
      modelBehavior = "ok";
      const configuredRes = await service.rewritePrompt({
        mode: "recall",
        prompt: "未配置模型重试",
        projectCwd: "/work/t3code",
      });
      assert.equal(configuredRes.cacheable, true);
      assert.equal(configuredRes.suggestions.length, 1);

      // 8. Stage 1 recall timeout is capped by recallTotalTimeoutMs (Math.min(6000, 500) = 500ms) and not cached
      const shortBudgetService = new KnowledgeAutocompleteService({
        workbenchDataDir,
        magpieLibraryDir,
        hindsightClient: hindsightMock,
        modelService: modelMock,
        recallTotalTimeoutMs: 500,
      });
      recallBehavior = "hang";
      const timedOutRecall = await shortBudgetService.rewritePrompt({
        mode: "recall",
        prompt: "端到端超时中止测试",
        projectCwd: "/work/t3code",
      });
      assert.deepEqual(timedOutRecall, { suggestions: [], cacheable: false });
      assert.equal(recallAbortedByTimeout, true);

      recallBehavior = "ok";
      const retryShortBudget = await shortBudgetService.rewritePrompt({
        mode: "recall",
        prompt: "端到端超时中止测试",
        projectCwd: "/work/t3code",
      });
      assert.equal(retryShortBudget.cacheable, true);
      assert.equal(retryShortBudget.suggestions.length, 1);

      shortBudgetService.dispose();
      service.dispose();
    } finally {
      hangServer.closeAllConnections();
      await hanging.close().catch(() => undefined);
      await tmp.cleanup();
    }
  });

  it("supports mode=recall: cleans memories, fuses hits, short-circuits on 0 hits, caches personal context for implicit refs, honors unrelated empty return, caches results, and aborts recall", async () => {
    const tmp = await makeTempDir("wb-knowledge-recall-");
    const workbenchDataDir = path.join(tmp.path, "wb");
    const magpieLibraryDir = path.join(tmp.path, "magpie", "library");
    await seedMagpieLibrary(magpieLibraryDir);

    let nowMs = Date.parse("2026-12-04T01:00:00.000Z");
    const recallCalls: HindsightRecallRequest[] = [];
    const modelInputs: Array<Omit<GeminiGenerateInput, "model">> = [];
    const modelPrompts: string[] = [];
    let holdRecallForAbort = false;
    const recallStarted = deferred<void>();
    const recallAborted = deferred<void>();

    const makeRecallItem = (id: string, text: string, bankId = "coding-agent::t3code") => ({
      id,
      bankId,
      type: "observation",
      text,
      context: null,
      entities: [],
      tags: [],
      occurredStart: null,
      occurredEnd: null,
      mentionedAt: null,
      documentId: null,
      chunkId: null,
      chunkText: null,
    });

    const hindsightMock: KnowledgeAutocompleteHindsightClient = {
      resolveBankForCwd: (cwd) => {
        if (cwd?.includes("t3code")) return "coding-agent::t3code";
        if (cwd?.includes("scratch")) return "无项目";
        return null;
      },
      recall: async (req, signal) => {
        recallCalls.push(req);
        if (holdRecallForAbort) {
          recallStarted.resolve();
          return await new Promise((_resolve, reject) => {
            signal?.addEventListener(
              "abort",
              () => {
                recallAborted.resolve();
                reject(new SidecarError("cancelled", "aborted", 400));
              },
              { once: true },
            );
          });
        }
        if (req.query.includes("用户身份")) {
          return {
            results: [
              makeRecallItem(
                "p1",
                "REF-ID: conv-1。用户常驻新加坡，平时关注新加坡本地科技与财经新闻 | When: 2026-12-01",
                req.bankId,
              ),
              makeRecallItem(
                "p2",
                "用户偏好极简中文回复，不用反引号包普通词 | Involving: user",
                req.bankId,
              ),
              makeRecallItem("p3", "助手报告已测试 Recall 返回 20 条结果", req.bankId),
            ],
            entitiesCount: 0,
            chunksCount: 0,
          };
        }
        if (req.query === "部署") {
          return {
            results: [
              makeRecallItem(
                "r1",
                "REF-ID: conversation:abc123。t3code 部署前必须跑 vp run --filter @t3tools/web build 与 workbench-sidecar npm run build | When: 2026-12-03 | Involving: user",
              ),
              makeRecallItem(
                "r2",
                "助手报告已将 Recall 返回 76 条结果的诊断完成，用于测试召回噪音",
              ),
              makeRecallItem(
                "r3",
                "Agent reported that Hindsight recall diagnostics returned 12 items",
              ),
              makeRecallItem(
                "r4",
                "t3code 部署前必须跑 vp run --filter @t3tools/web build 与 workbench-sidecar npm run build",
              ),
              makeRecallItem("r5", "生产服务禁止未经确认直接重启 systemd"),
            ],
            entitiesCount: 0,
            chunksCount: 0,
          };
        }
        if (req.query === "新加坡天气") {
          return {
            results: [
              makeRecallItem("np1", "用户常驻新加坡，关注新加坡每日天气和温度变化", req.bankId),
            ],
            entitiesCount: 0,
            chunksCount: 0,
          };
        }
        if (req.query === "无关主题测试") {
          return {
            results: [makeRecallItem("u1", "用户昨天修改了按钮颜色")],
            entitiesCount: 0,
            chunksCount: 0,
          };
        }
        if (req.query === "纯噪音查询") {
          return {
            results: [
              makeRecallItem("n1", "助手核查称 Recall 返回了 15 条记忆诊断结果"),
              makeRecallItem("n2", "<hindsight_memory> From Hindsight memory internal test"),
            ],
            entitiesCount: 0,
            chunksCount: 0,
          };
        }
        return { results: [], entitiesCount: 0, chunksCount: 0 };
      },
    };

    const modelMock: KnowledgeAutocompleteModelClient = {
      status: async () => makeModelStatus(true),
      generateContent: async (input: Omit<GeminiGenerateInput, "model">) => {
        modelInputs.push(input);
        modelPrompts.push(input.prompt);
        if (input.prompt.includes("用户原句：\n部署")) {
          if (input.prompt.includes("无项目草稿")) {
            return geminiTextResponse({ suggestions: [] });
          }
          return geminiTextResponse({
            suggestions: [
              {
                text: "部署 `t3code` 前先跑 web 和 workbench-sidecar 构建，不要直接重启线上 systemd",
              },
              {
                text: "部署",
              },
            ],
          });
        }
        if (input.prompt.includes("用户原句：\n新加坡天气")) {
          return geminiTextResponse({
            suggestions: [{ text: "帮我查一下今天新加坡的天气和温度" }],
          });
        }
        if (input.prompt.includes("用户原句：\n我这里的新闻")) {
          return geminiTextResponse({
            suggestions: [{ text: "帮我查一下今天新加坡本地的最新科技和财经新闻" }],
          });
        }
        if (input.prompt.includes("用户原句：\n按之前习惯整理")) {
          return geminiTextResponse({
            suggestions: [{ text: "按极简中文风格整理，不要用反引号包普通词" }],
          });
        }
        if (input.prompt.includes("用户原句：\n无关主题测试")) {
          return geminiTextResponse({ suggestions: [] });
        }
        return geminiTextResponse({ suggestions: [] });
      },
    };

    const service = new KnowledgeAutocompleteService({
      workbenchDataDir,
      magpieLibraryDir,
      hindsightClient: hindsightMock,
      modelService: modelMock,
      now: () => nowMs,
    });

    const t3Mock = http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      if (req.url === "/.well-known/t3/environment") {
        res.end(JSON.stringify({ environmentId: "env-local" }));
        return;
      }
      if (req.url === "/api/auth/session") {
        res.end(JSON.stringify({ authenticated: true, permissions: ["orchestration:read"] }));
        return;
      }
      res.end("{}");
    });
    const mockT3 = await listen(t3Mock);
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
      knowledgeAutocomplete: service,
    });
    const running = await listen(sidecar);

    const postRecall = async (
      payload: Record<string, unknown>,
      signal?: AbortSignal,
    ): Promise<PromptAutocompleteRewriteResponse> => {
      const res = await fetch(`${running.origin}/api/workbench/prompt-autocomplete/rewrite`, {
        method: "POST",
        headers: {
          cookie: "role=readonly",
          origin: running.origin,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          environmentId: "env-local",
          mode: "recall",
          ...payload,
        }),
        ...(signal ? { signal } : {}),
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as { ok: true; data: PromptAutocompleteRewriteResponse };
      return body.data;
    };

    try {
      // 1. Missing or unresolved projectCwd -> silent empty suggestions, zero recall / zero model calls
      const noCwd = await postRecall({ prompt: "部署" });
      assert.deepEqual(noCwd.suggestions, []);
      const unknownCwd = await postRecall({ prompt: "部署", projectCwd: "/work/other" });
      assert.deepEqual(unknownCwd.suggestions, []);
      assert.equal(recallCalls.length, 0);
      assert.equal(modelPrompts.length, 0);

      // 2. Short 2-char Chinese prompt hits recall, cleans metadata/noise, dedupes, strips backticks, returns recall metadata
      const deployRes = await postRecall({ prompt: "部署", projectCwd: "/work/t3code" });
      assert.equal(deployRes.cacheable, true);
      assert.deepEqual(deployRes.suggestions, [
        {
          text: "部署 t3code 前先跑 web 和 workbench-sidecar 构建，不要直接重启线上 systemd",
          cardId: "recall",
          sourceKind: "recall",
          sourceLabel: "记忆",
        },
      ]);
      assert.equal(recallCalls.length, 1);
      assert.deepEqual(recallCalls[0], {
        bankId: "coding-agent::t3code",
        query: "部署",
        types: ["observation"],
        budget: "low",
        maxTokens: 600,
        includeEntities: false,
        includeChunks: false,
        minScores: { reranker: 0.12 },
      });
      assert.equal(modelPrompts.length, 1);
      assert.equal(modelInputs[0]?.thinkingLevel, "minimal");
      assert.equal(modelInputs[0]?.maxOutputTokens, 256);
      assert.equal(modelPrompts[0]!.includes("REF-ID:"), false);
      assert.equal(modelPrompts[0]!.includes("| When:"), false);
      assert.equal(modelPrompts[0]!.includes("76 条结果"), false);
      assert.equal(modelPrompts[0]!.includes("Agent reported"), false);
      assert.equal(modelPrompts[0]!.includes("用户个人背景与偏好"), false);

      // 3. Cache hit for identical recall prompt -> zero extra recall & model calls
      const deployCached = await postRecall({ prompt: "部署", projectCwd: "/work/t3code" });
      assert.deepEqual(deployCached, deployRes);
      assert.equal(recallCalls.length, 1);
      assert.equal(modelPrompts.length, 1);

      // 4. Zero-hit (and noise-only) recall -> zero-model short-circuit
      const emptyHits = await postRecall({ prompt: "零命中查询", projectCwd: "/work/t3code" });
      assert.equal(emptyHits.cacheable, true);
      assert.deepEqual(emptyHits.suggestions, []);
      const recallsAfterEmpty = recallCalls.length;
      const emptyHitsCached = await postRecall({
        prompt: "零命中查询",
        projectCwd: "/work/t3code",
      });
      assert.equal(emptyHitsCached.cacheable, true);
      assert.deepEqual(emptyHitsCached.suggestions, []);
      assert.equal(recallCalls.length, recallsAfterEmpty);
      const noiseOnly = await postRecall({ prompt: "纯噪音查询", projectCwd: "/work/t3code" });
      assert.equal(noiseOnly.cacheable, true);
      assert.deepEqual(noiseOnly.suggestions, []);
      assert.equal(
        modelPrompts.length,
        1,
        "Gemini must NOT be called when cleaned memories are empty",
      );

      // 5. Personal-reference prompt triggers lazy personal context cache (even when main recall has 0 hits)
      const recallCountBeforePersonal = recallCalls.length;
      const newsRes = await postRecall({ prompt: "我这里的新闻", projectCwd: "/work/t3code" });
      assert.deepEqual(newsRes.suggestions, [
        {
          text: "帮我查一下今天新加坡本地的最新科技和财经新闻",
          cardId: "recall",
          sourceKind: "recall",
          sourceLabel: "记忆",
        },
      ]);
      assert.equal(recallCalls.length, recallCountBeforePersonal + 2);
      const profileCall = recallCalls.find((call) => call.query.includes("用户身份"));
      assert.deepEqual(profileCall, {
        bankId: "coding-agent::t3code",
        query: "用户身份 所在地 时区 语言偏好 个人习惯",
        types: ["observation", "world"],
        budget: "low",
        maxTokens: 400,
        includeEntities: false,
        includeChunks: false,
        minScores: { reranker: 0.1 },
      });
      const newsPrompt = modelPrompts.at(-1)!;
      assert.ok(newsPrompt.includes("用户个人背景与偏好"));
      assert.ok(newsPrompt.includes("新加坡"));
      assert.equal(newsPrompt.includes("REF-ID:"), false);
      assert.equal(newsPrompt.includes("Recall 返回"), false);

      // Second personal-reference prompt within 10-min TTL reuses cached personal context (only 1 new recall for main query)
      nowMs += 2 * 60_000;
      const recallCountBeforeSecondPersonal = recallCalls.length;
      const habitRes = await postRecall({ prompt: "按之前习惯整理", projectCwd: "/work/t3code" });
      assert.equal(habitRes.suggestions.length, 1);
      assert.equal(recallCalls.length, recallCountBeforeSecondPersonal + 1);
      assert.ok(modelPrompts.at(-1)!.includes("极简中文回复"));

      // 6. Model returns empty suggestions when memories are unrelated
      const unrelatedRes = await postRecall({ prompt: "无关主题测试", projectCwd: "/work/t3code" });
      assert.equal(unrelatedRes.cacheable, true);
      assert.deepEqual(unrelatedRes.suggestions, []);

      // 6b. Generic action-only prompts short-circuit at 0ms with 0 recall and 0 Gemini calls
      for (const genericPrompt of [
        "帮我整理一份",
        "帮我整理一下",
        "帮我看看",
        "帮我写一个",
        "帮我处理一下",
        "整理一下",
      ]) {
        assert.equal(isGenericActionOnlyPrompt(genericPrompt), true, genericPrompt);
      }
      for (const specificPrompt of [
        "部署",
        "我这里的新闻",
        "按之前习惯整理",
        "帮我按偏好整理一下",
        "帮我整理一份周报",
        "帮我看看 api.ts",
      ]) {
        assert.equal(isGenericActionOnlyPrompt(specificPrompt), false, specificPrompt);
      }
      const recallsBeforeGeneric = recallCalls.length;
      const modelsBeforeGeneric = modelPrompts.length;
      const generic1 = await postRecall({ prompt: "帮我整理一份", projectCwd: "/work/t3code" });
      const generic2 = await postRecall({
        prompt: "帮我整理一下",
        projectCwd: "/work/scratch",
        noProject: true,
      });
      assert.equal(generic1.cacheable, true);
      assert.equal(generic2.cacheable, true);
      assert.deepEqual(generic1.suggestions, []);
      assert.deepEqual(generic2.suggestions, []);
      assert.equal(recallCalls.length, recallsBeforeGeneric);
      assert.equal(modelPrompts.length, modelsBeforeGeneric);

      // 6c. noProject flag isolates cache key, adds anti-topic-guessing redline, and still rewrites explicit topics
      const noProjSameCwd = await postRecall({
        prompt: "部署",
        projectCwd: "/work/t3code",
        noProject: true,
      });
      assert.deepEqual(noProjSameCwd.suggestions, []);
      const noProjCall = modelInputs.at(-1)!;
      assert.ok(noProjCall.systemInstruction?.includes("无项目红线"));
      assert.ok(noProjCall.prompt.includes("无项目草稿"));
      assert.equal(noProjCall.thinkingLevel, "minimal");
      assert.equal(noProjCall.maxOutputTokens, 256);

      const noProjExplicit = await postRecall({
        prompt: "新加坡天气",
        projectCwd: "/work/scratch",
        noProject: true,
      });
      assert.deepEqual(noProjExplicit.suggestions, [
        {
          text: "帮我查一下今天新加坡的天气和温度",
          cardId: "recall",
          sourceKind: "recall",
          sourceLabel: "记忆",
        },
      ]);
      assert.equal(recallCalls.at(-1)?.bankId, "无项目");
      assert.ok(modelInputs.at(-1)?.systemInstruction?.includes("无项目红线"));

      // 7. Disconnect aborts in-flight hindsight.recall immediately
      holdRecallForAbort = true;
      const abortController = new AbortController();
      const pending = postRecall(
        { prompt: "断开中止测试", projectCwd: "/work/t3code" },
        abortController.signal,
      ).catch(() => null);
      await recallStarted.promise;
      abortController.abort();
      await recallAborted.promise;
      await pending;
    } finally {
      service.dispose();
      await running.close();
      await mockT3.close();
      await tmp.cleanup();
    }
  });
});
