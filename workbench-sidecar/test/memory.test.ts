import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import type { SidecarConfig } from "../src/config.ts";
import { HindsightClient } from "../src/memory/hindsightClient.ts";
import { buildHindsightMemoryInjection } from "../src/memory/memoryPrompt.ts";
import { encodeHindsightMentionItem, MemoryService } from "../src/memory/service.ts";
import {
  buildTurnContextReflectPrompt,
  countCodePoints,
  extractRetrievalClues,
  TURN_CONTEXT_LIMITS,
} from "../src/memory/turnContextPrompt.ts";
import { createServer } from "../src/server.ts";
import { Logger } from "../src/shared/logger.ts";

interface RecordedRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: http.IncomingHttpHeaders;
  readonly body: unknown;
}

function listen(
  server: http.Server,
): Promise<{ readonly port: number; readonly close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("Unexpected server address."));
        return;
      }
      resolve({
        port: addr.port,
        close: () =>
          new Promise<void>((res, rej) => {
            server.close((err) => (err ? rej(err) : res()));
          }),
      });
    });
  });
}

async function readBodyJson(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

describe("Hindsight prompt replication", () => {
  it("wraps selected memory content in <hindsight_memory> without prohibiting further memory search", () => {
    const wrapped = buildHindsightMemoryInjection(
      "1. [观察 · coding-agent::t3-scratch]\nUse pnpm.",
    );
    assert.ok(wrapped.startsWith("<hindsight_memory>\n"));
    assert.ok(wrapped.endsWith("\n</hindsight_memory>"));
    assert.ok(wrapped.includes("From Hindsight memory"));
    assert.ok(!wrapped.includes("不要再调用记忆搜索工具"));
    assert.ok(!wrapped.includes("无需再调用记忆工具"));
  });
});

describe("Hindsight memory reflect service & sidecar routes", () => {
  it("forwards raw reflect query, caches answer & evidence, aborts on cancel, rejects removed recall/optimize/prompt-autocomplete routes with 404, and expands reflect/memory/page mentions", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "t3-hindsight-test-"));
    const recorded: RecordedRequest[] = [];
    let slowReflectAborted = false;
    let resolveSlowReflectStarted: (() => void) | null = null;
    const slowReflectStarted = new Promise<void>((resolve) => {
      resolveSlowReflectStarted = resolve;
    });
    let resolveSlowReflectAborted: (() => void) | null = null;
    const slowReflectAbortedDone = new Promise<void>((resolve) => {
      resolveSlowReflectAborted = resolve;
    });

    const fakeHindsight = http.createServer(async (req, res) => {
      const url = req.url ?? "/";
      const body = await readBodyJson(req);
      recorded.push({ method: req.method ?? "GET", url, headers: req.headers, body });

      if (req.headers.authorization !== "Bearer synthetic-test-token") {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ detail: "unauthorized" }));
        return;
      }

      if (req.method === "GET" && url.startsWith("/v1/default/banks?")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            banks: [
              {
                bank_id: "coding-agent::t3-scratch",
                name: "coding-agent::t3-scratch",
                fact_count: 113,
                last_write_at: "2026-12-02T07:37:48Z",
                updated_at: "2026-12-02T07:37:48Z",
              },
              {
                bank_id: "coding-agent::codexhost-workbench",
                name: "coding-agent::codexhost-workbench",
                fact_count: 34,
                last_write_at: "2026-12-02T07:59:34Z",
                updated_at: "2026-12-02T07:59:34Z",
              },
            ],
            total: 2,
            limit: 100,
            offset: 0,
          }),
        );
        return;
      }

      if (req.method === "GET" && url === "/v1/default/banks/coding-agent%3A%3At3-scratch/config") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            bank_id: "coding-agent::t3-scratch",
            config: { recall_prefer_observations: true },
            overrides: {},
          }),
        );
        return;
      }

      if (
        req.method === "POST" &&
        url === "/v1/default/banks/coding-agent%3A%3At3-scratch/reflect"
      ) {
        const rec = body as { query?: string } | null;
        if (rec?.query === "__SLOW_ABORT__") {
          res.on("close", () => {
            if (!res.writableEnded) {
              slowReflectAborted = true;
              resolveSlowReflectAborted?.();
            }
          });
          resolveSlowReflectStarted?.();
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            text: "## 结论\n\n本机 Sidecar 运行在 3880 端口，部署时不重启 t3code.service。",
            based_on: {
              memories: [
                {
                  id: "mem-1",
                  type: "observation",
                  text: "Workbench Sidecar 端口为 3880。",
                  context: "部署记录",
                  tags: ["ops"],
                  occurred_start: "2026-12-02T00:00:00Z",
                  occurred_end: null,
                  mentioned_at: "2026-12-02T08:00:00Z",
                  document_id: "doc-1",
                  chunk_id: "chunk-1",
                },
              ],
              mental_models: [
                {
                  id: "mm-guide-1",
                  text: "# T3 工作台开发与上线约定\n\n不要修改 apps/server。",
                  context: "T3 工作台开发与上线约定",
                },
              ],
              directives: [
                {
                  id: "dir-1",
                  name: "简洁风格",
                  content: "少用行内代码反引号。",
                },
              ],
            },
            usage: {
              input_tokens: 1800,
              output_tokens: 420,
              total_tokens: 2220,
              cached_tokens: 200,
              thoughts_tokens: 50,
            },
            trace: {
              tool_calls: [
                { tool: "search_mental_models", duration_ms: 120 },
                { tool: "recall", duration_ms: 230 },
              ],
              llm_calls: [
                { scope: "agent_1", duration_ms: 900 },
                { scope: "agent_2", duration_ms: 1100 },
              ],
            },
          }),
        );
        return;
      }

      if (
        req.method === "GET" &&
        url === "/v1/default/banks/coding-agent%3A%3At3-scratch/memories/uncached-mem-99"
      ) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "uncached-mem-99",
            type: "world",
            text: "未命中本地缓存时从 Hindsight 拉回的记忆。",
            context: "live lookup",
          }),
        );
        return;
      }

      if (
        req.method === "GET" &&
        url === "/v1/default/banks/coding-agent%3A%3At3-scratch/pages/tree"
      ) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            roots: [
              {
                id: "kp-page-1",
                kind: "page",
                name: "页面与交互实现规范",
                parent_id: null,
                mental_model_id: "mm-page-1",
                managed: false,
                description: "前端规范",
                tags: [],
                timestamp: "2026-12-04T10:00:00Z",
                is_stale: false,
                last_refresh_failed_at: null,
                trigger: null,
                children: [],
              },
              {
                id: "kf-tools",
                kind: "folder",
                name: "工具",
                parent_id: null,
                mental_model_id: null,
                managed: false,
                description: null,
                tags: [],
                timestamp: "2026-12-04T10:00:00Z",
                is_stale: false,
                last_refresh_failed_at: null,
                trigger: null,
                children: [
                  {
                    id: "kp-guide-1",
                    kind: "page",
                    name: "T3 工作台开发与上线约定",
                    parent_id: "kf-tools",
                    mental_model_id: "mm-guide-1",
                    managed: false,
                    description: "开发与上线约定",
                    tags: [],
                    timestamp: "2026-12-04T10:00:00Z",
                    is_stale: false,
                    last_refresh_failed_at: null,
                    trigger: null,
                    children: [],
                  },
                ],
              },
            ],
          }),
        );
        return;
      }

      if (
        req.method === "GET" &&
        url === "/v1/default/banks/coding-agent%3A%3At3-scratch/pages/kp-page-1"
      ) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "kp-page-1",
            name: "页面与交互实现规范",
            type: "page",
            description: "前端规范",
            tags: [],
            timestamp: "2026-12-04T10:00:00Z",
            body: "# 页面与交互实现规范\n\n标题直指动作，文案禁用全角破折号。",
            markdown: "---\ntitle: 页面与交互实现规范\n---\n\n# 页面与交互实现规范",
          }),
        );
        return;
      }

      if (
        req.method === "GET" &&
        url === "/v1/default/banks/coding-agent%3A%3At3-scratch/pages/kp-unlisted-1"
      ) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "kp-unlisted-1",
            name: "树外知识页",
            type: "page",
            description: "fallback",
            tags: [],
            timestamp: "2026-12-04T10:00:00Z",
            body: "# 树外知识页\n\n大段正文不应被直接展开塞入上下文。",
            markdown: "# 树外知识页\n\n大段正文不应被直接展开塞入上下文。",
          }),
        );
        return;
      }

      if (
        req.method === "GET" &&
        url === "/v1/default/banks/coding-agent%3A%3At3-scratch/mental-models/mm-guide-1"
      ) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "mm-guide-1",
            bank_id: "coding-agent::t3-scratch",
            name: "T3 工作台开发与上线约定",
            content: "# T3 工作台开发与上线约定\n\n最新正文：只改 custom 与 sidecar。",
          }),
        );
        return;
      }

      if (
        req.method === "GET" &&
        url === "/v1/default/banks/coding-agent%3A%3At3-scratch/mental-models/mm-standalone-1"
      ) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "mm-standalone-1",
            bank_id: "coding-agent::t3-scratch",
            name: "独立心智模型",
            content: "非页面心智模型回退正文内容。",
          }),
        );
        return;
      }

      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ detail: "not found" }));
    });

    const hindsightListener = await listen(fakeHindsight);
    const configPath = path.join(tmpDir, "coding-agent.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        apiUrl: `http://127.0.0.1:${hindsightListener.port}`,
        apiToken: "synthetic-test-token",
        mapPathToBank: {
          "/home/ubuntu/.t3/scratch": "coding-agent::t3-scratch",
        },
      }),
      "utf8",
    );

    const logger = new Logger(tmpDir);
    const hindsightClient = new HindsightClient({
      configPath,
      homeDir: tmpDir,
      reflectTimeoutMs: 5_000,
    });
    const memoryService = new MemoryService({
      hindsight: hindsightClient,
      logger,
    });

    const sidecarConfig: SidecarConfig = {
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
      hindsightConfigPath: configPath,
      hindsightApiUrl: null,
      hindsightApiToken: null,
      fetchTimeoutMs: 5_000,
    };

    const server = createServer({
      config: sidecarConfig,
      skills: {} as never,
      installer: {} as never,
      auth: {
        isAuthenticated: async () => true,
        readSessionAccess: async () => ({ authenticated: true, permissions: null }),
      } as never,
      localEnvironment: {
        get: async () => "env-local",
      } as never,
      threadLaunchRelations: {
        listForThread: async () => ({ threadId: "", children: [], parent: null }),
      } as never,
      memory: memoryService,
    });

    const sidecar = await listen(server);
    const base = `http://127.0.0.1:${sidecar.port}`;
    const headers = {
      cookie: "t3_session=ok",
      origin: base,
      "content-type": "application/json",
    };

    try {
      // 1. Banks & bank-config remain functional
      const banksMatched = await fetch(
        `${base}/api/workbench/memory/banks?environmentId=env-local&projectCwd=${encodeURIComponent("/home/ubuntu/.t3/scratch")}`,
        { headers: { cookie: "t3_session=ok" } },
      );
      assert.equal(banksMatched.status, 200);
      const banksJson = (await banksMatched.json()) as {
        banks: Array<{ bankId: string }>;
        suggestedBankId: string | null;
      };
      assert.equal(banksJson.banks.length, 2);
      assert.equal(banksJson.suggestedBankId, "coding-agent::t3-scratch");

      const cfgRes = await fetch(
        `${base}/api/workbench/memory/bank-config?environmentId=env-local&bankId=${encodeURIComponent("coding-agent::t3-scratch")}`,
        { headers: { cookie: "t3_session=ok" } },
      );
      assert.equal(cfgRes.status, 200);
      assert.deepEqual(await cfgRes.json(), {
        bankId: "coding-agent::t3-scratch",
        recallPreferObservations: true,
      });

      // 2. Removed recall, optimize, and prompt-autocomplete routes return 404
      const removedRecallRes = await fetch(`${base}/api/workbench/memory/recall`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          environmentId: "env-local",
          bankId: "coding-agent::t3-scratch",
          query: "test",
        }),
      });
      assert.equal(removedRecallRes.status, 404);

      const removedOptimizeRes = await fetch(`${base}/api/workbench/memory/optimize`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          environmentId: "env-local",
          prompt: "test",
          items: [{ kind: "memory", bankId: "coding-agent::t3-scratch", id: "mem-1" }],
        }),
      });
      assert.equal(removedOptimizeRes.status, 404);

      const removedAutocompleteRes = await fetch(
        `${base}/api/workbench/prompt-autocomplete/knowledge?environmentId=env-local`,
        { headers: { cookie: "t3_session=ok" } },
      );
      assert.equal(removedAutocompleteRes.status, 404);

      // 3. Raw Hindsight reflect without outer prompt wrapper
      const reflectRes = await fetch(`${base}/api/workbench/memory/reflect`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          environmentId: "env-local",
          bankId: "coding-agent::t3-scratch",
          query: "Sidecar 部署端口和重启规则是什么？",
          budget: "high",
          factTypes: ["world", "observation"],
        }),
      });
      assert.equal(reflectRes.status, 200);
      const reflectJson = (await reflectRes.json()) as {
        reflectId: string;
        bankId: string;
        query: string;
        text: string;
        basedOn: {
          memories: Array<{ id: string; text: string }>;
          mentalModels: Array<{ id: string; name: string }>;
          directives: Array<{ id: string; name: string }>;
        };
        usage: { inputTokens: number; outputTokens: number };
        trace: {
          toolCallsCount: number;
          toolCallsDurationMs: number;
          llmCallsCount: number;
          llmCallsDurationMs: number;
        };
      };
      assert.ok(reflectJson.reflectId.length > 0);
      assert.equal(reflectJson.query, "Sidecar 部署端口和重启规则是什么？");
      assert.ok(reflectJson.text.includes("3880"));
      assert.equal(reflectJson.basedOn.memories.length, 1);
      assert.equal(reflectJson.basedOn.mentalModels.length, 1);
      assert.equal(reflectJson.basedOn.directives.length, 1);
      assert.equal(reflectJson.usage.inputTokens, 1800);
      assert.equal(reflectJson.usage.outputTokens, 420);
      assert.deepEqual(reflectJson.trace, {
        toolCallsCount: 2,
        toolCallsDurationMs: 350,
        llmCallsCount: 2,
        llmCallsDurationMs: 2000,
      });

      const upstreamReflect = recorded.find((r) => r.url.endsWith("/reflect"));
      assert.deepEqual(upstreamReflect?.body, {
        query: "Sidecar 部署端口和重启规则是什么？",
        budget: "high",
        fact_types: ["world", "observation"],
        include: {
          facts: {},
          tool_calls: {},
        },
      });

      // 4. AbortController cancellation aborts upstream reflect
      const abortController = new AbortController();
      const abortPromise = fetch(`${base}/api/workbench/memory/reflect`, {
        method: "POST",
        headers,
        signal: abortController.signal,
        body: JSON.stringify({
          environmentId: "env-local",
          bankId: "coding-agent::t3-scratch",
          query: "__SLOW_ABORT__",
        }),
      });
      await slowReflectStarted;
      abortController.abort();
      await assert.rejects(() => abortPromise);
      await slowReflectAbortedDone;
      assert.equal(slowReflectAborted, true);

      // 5. Expand mentions for all 3 kinds:
      //    reflect (cached), memory (cached + uncached live),
      //    page (kp-* in tree, mm-* reverse-mapped to kp-* with folderPath, kp-* fallback via getPage, standalone mm-* fallback)
      const recordedBeforeExpand = recorded.length;
      const mentionRefs = [
        {
          kind: "reflect" as const,
          bankId: "coding-agent::t3-scratch",
          id: reflectJson.reflectId,
        },
        { kind: "memory" as const, bankId: "coding-agent::t3-scratch", id: "mem-1" },
        { kind: "memory" as const, bankId: "coding-agent::t3-scratch", id: "uncached-mem-99" },
        { kind: "page" as const, bankId: "coding-agent::t3-scratch", id: "kp-page-1" },
        { kind: "page" as const, bankId: "coding-agent::t3-scratch", id: "mm-guide-1" },
        { kind: "page" as const, bankId: "coding-agent::t3-scratch", id: "kp-unlisted-1" },
        { kind: "page" as const, bankId: "coding-agent::t3-scratch", id: "mm-standalone-1" },
      ];
      const expandRes = await fetch(`${base}/api/workbench/mentions/expand`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          environmentId: "env-local",
          mentions: mentionRefs.map((ref) => ({
            sourceId: "memory",
            itemId: encodeHindsightMentionItem(ref),
          })),
        }),
      });
      assert.equal(expandRes.status, 200);
      const expandJson = (await expandRes.json()) as {
        blocks: Array<{
          sourceId: string;
          delivery?: "inline" | "attachment";
          filename: string;
          text: string;
        }>;
      };
      assert.equal(expandJson.blocks.length, 3);

      const inlineBlock = expandJson.blocks[0];
      assert.equal(inlineBlock?.sourceId, "memory");
      assert.equal(inlineBlock?.delivery, "inline");
      assert.equal(inlineBlock?.filename, "hindsight-page-index.txt");
      const inlineText = inlineBlock?.text ?? "";
      assert.ok(inlineText.startsWith("<hindsight_memory>"));
      assert.ok(inlineText.endsWith("</hindsight_memory>"));
      // Compact page ref for root kp-* page (no full body, no redundant read instruction)
      assert.ok(
        inlineText.includes(
          "[知识页 · 页面与交互实现规范 · coding-agent::t3-scratch]\npage_id: kp-page-1",
        ),
      );
      assert.ok(!inlineText.includes("文案禁用全角破折号"));
      assert.ok(!inlineText.includes("hindsight_read_page"));
      assert.ok(!inlineText.includes("请先用"));
      // mm-* mapped to real kp-* page via page tree, with folderPath, without dumping body
      assert.ok(
        inlineText.includes(
          "[知识页 · T3 工作台开发与上线约定 · coding-agent::t3-scratch]\n目录：工具\npage_id: kp-guide-1",
        ),
      );
      assert.ok(!inlineText.includes("最新正文：只改 custom 与 sidecar"));
      // Unlisted kp-* verified via getPage still outputs compact page_id without body
      assert.ok(
        inlineText.includes(
          "[知识页 · 树外知识页 · coding-agent::t3-scratch]\npage_id: kp-unlisted-1",
        ),
      );
      assert.ok(!inlineText.includes("大段正文不应被直接展开塞入上下文"));
      // Reflect, memories, and orphaned mental model body must NOT leak into the inline index block
      assert.ok(!inlineText.includes("本机 Sidecar 运行在 3880 端口"));
      assert.ok(!inlineText.includes("Workbench Sidecar 端口为 3880"));
      assert.ok(!inlineText.includes("非页面心智模型回退正文内容。"));

      const reflectBlock = expandJson.blocks[1];
      assert.equal(reflectBlock?.sourceId, "memory");
      assert.equal(reflectBlock?.delivery, "attachment");
      assert.equal(reflectBlock?.filename, "hindsight-reflect.md");
      const reflectText = reflectBlock?.text ?? "";
      assert.ok(!reflectText.includes("<hindsight_memory>"));
      assert.ok(!reflectText.includes("</hindsight_memory>"));
      assert.ok(reflectText.startsWith("# Hindsight 反思结论"));
      assert.ok(reflectText.includes("coding-agent::t3-scratch"));
      assert.ok(reflectText.includes("Sidecar 部署端口和重启规则是什么？"));
      assert.ok(reflectText.includes("本机 Sidecar 运行在 3880 端口"));

      const memoriesBlock = expandJson.blocks[2];
      assert.equal(memoriesBlock?.sourceId, "memory");
      assert.equal(memoriesBlock?.delivery, "attachment");
      assert.equal(memoriesBlock?.filename, "hindsight-memories.md");
      const memoriesText = memoriesBlock?.text ?? "";
      assert.ok(!memoriesText.includes("<hindsight_memory>"));
      assert.ok(!memoriesText.includes("</hindsight_memory>"));
      assert.ok(memoriesText.startsWith("# 引用记忆"));
      assert.ok(memoriesText.includes("Workbench Sidecar 端口为 3880"));
      assert.ok(memoriesText.includes("未命中本地缓存时从 Hindsight 拉回的记忆"));
      // Standalone non-page mental model safely falls back to full content in attachment delivery
      assert.ok(memoriesText.includes("独立心智模型"));
      assert.ok(memoriesText.includes("非页面心智模型回退正文内容。"));

      // Single pages/tree call reused across all page mentions for the same bankId
      const expandRequests = recorded.slice(recordedBeforeExpand);
      const treeRequests = expandRequests.filter((r) => r.url.endsWith("/pages/tree"));
      assert.equal(treeRequests.length, 1);

      // 5b. Pure page selection -> 1 inline block only
      const purePageRes = await fetch(`${base}/api/workbench/mentions/expand`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          environmentId: "env-local",
          mentions: [
            {
              sourceId: "memory",
              itemId: encodeHindsightMentionItem({
                kind: "page",
                bankId: "coding-agent::t3-scratch",
                id: "kp-page-1",
              }),
            },
            {
              sourceId: "memory",
              itemId: encodeHindsightMentionItem({
                kind: "page",
                bankId: "coding-agent::t3-scratch",
                id: "mm-guide-1",
              }),
            },
          ],
        }),
      });
      assert.equal(purePageRes.status, 200);
      const purePageJson = (await purePageRes.json()) as {
        blocks: Array<{ delivery?: string; filename: string; text: string }>;
      };
      assert.equal(purePageJson.blocks.length, 1);
      assert.equal(purePageJson.blocks[0]?.delivery, "inline");
      assert.equal(purePageJson.blocks[0]?.filename, "hindsight-page-index.txt");
      assert.ok(purePageJson.blocks[0]?.text.includes("page_id: kp-page-1"));
      assert.ok(purePageJson.blocks[0]?.text.includes("目录：工具\npage_id: kp-guide-1"));

      // 5c. Pure memories selection -> merged into 1 Markdown attachment
      const pureMemoriesRes = await fetch(`${base}/api/workbench/mentions/expand`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          environmentId: "env-local",
          mentions: [
            {
              sourceId: "memory",
              itemId: encodeHindsightMentionItem({
                kind: "memory",
                bankId: "coding-agent::t3-scratch",
                id: "mem-1",
              }),
            },
            {
              sourceId: "memory",
              itemId: encodeHindsightMentionItem({
                kind: "memory",
                bankId: "coding-agent::t3-scratch",
                id: "uncached-mem-99",
              }),
            },
          ],
        }),
      });
      assert.equal(pureMemoriesRes.status, 200);
      const pureMemoriesJson = (await pureMemoriesRes.json()) as {
        blocks: Array<{ delivery?: string; filename: string; text: string }>;
      };
      assert.equal(pureMemoriesJson.blocks.length, 1);
      assert.equal(pureMemoriesJson.blocks[0]?.delivery, "attachment");
      assert.equal(pureMemoriesJson.blocks[0]?.filename, "hindsight-memories.md");
      assert.ok(!pureMemoriesJson.blocks[0]?.text.includes("<hindsight_memory>"));
      assert.ok(pureMemoriesJson.blocks[0]?.text.includes("## 1. 观察 · coding-agent::t3-scratch"));
      assert.ok(pureMemoriesJson.blocks[0]?.text.includes("## 2. 世界 · coding-agent::t3-scratch"));
      assert.ok(pureMemoriesJson.blocks[0]?.text.includes("上下文：live lookup"));

      // 5d. Pure orphaned mm-* fallback -> classified as attachment (hindsight-mental-model.md)
      const pureOrphanRes = await fetch(`${base}/api/workbench/mentions/expand`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          environmentId: "env-local",
          mentions: [
            {
              sourceId: "memory",
              itemId: encodeHindsightMentionItem({
                kind: "page",
                bankId: "coding-agent::t3-scratch",
                id: "mm-standalone-1",
              }),
            },
          ],
        }),
      });
      assert.equal(pureOrphanRes.status, 200);
      const pureOrphanJson = (await pureOrphanRes.json()) as {
        blocks: Array<{ delivery?: string; filename: string; text: string }>;
      };
      assert.equal(pureOrphanJson.blocks.length, 1);
      assert.equal(pureOrphanJson.blocks[0]?.delivery, "attachment");
      assert.equal(pureOrphanJson.blocks[0]?.filename, "hindsight-mental-model.md");
      assert.ok(!pureOrphanJson.blocks[0]?.text.includes("<hindsight_memory>"));
      assert.ok(pureOrphanJson.blocks[0]?.text.includes("非页面心智模型回退正文内容。"));

      // 5e. Pure reflect selection (2 reflects) -> 1 clean Markdown attachment with numbered sections
      const secondReflectRes = await fetch(`${base}/api/workbench/memory/reflect`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          environmentId: "env-local",
          bankId: "coding-agent::t3-scratch",
          query: "第二次反思：服务重启边界是什么？",
        }),
      });
      assert.equal(secondReflectRes.status, 200);
      const secondReflectJson = (await secondReflectRes.json()) as { reflectId: string };
      const pureReflectRes = await fetch(`${base}/api/workbench/mentions/expand`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          environmentId: "env-local",
          mentions: [
            {
              sourceId: "memory",
              itemId: encodeHindsightMentionItem({
                kind: "reflect",
                bankId: "coding-agent::t3-scratch",
                id: reflectJson.reflectId,
              }),
            },
            {
              sourceId: "memory",
              itemId: encodeHindsightMentionItem({
                kind: "reflect",
                bankId: "coding-agent::t3-scratch",
                id: secondReflectJson.reflectId,
              }),
            },
          ],
        }),
      });
      assert.equal(pureReflectRes.status, 200);
      const pureReflectJson = (await pureReflectRes.json()) as {
        blocks: Array<{ delivery?: string; filename: string; text: string }>;
      };
      assert.equal(pureReflectJson.blocks.length, 1);
      assert.equal(pureReflectJson.blocks[0]?.delivery, "attachment");
      assert.equal(pureReflectJson.blocks[0]?.filename, "hindsight-reflect.md");
      assert.ok(!pureReflectJson.blocks[0]?.text.includes("<hindsight_memory>"));
      assert.ok(
        pureReflectJson.blocks[0]?.text.includes("## 1. Sidecar 部署端口和重启规则是什么？"),
      );
      assert.ok(pureReflectJson.blocks[0]?.text.includes("## 2. 第二次反思：服务重启边界是什么？"));

      // 6. Missing page fails closed with 404 memory_not_found
      const missingRes = await fetch(`${base}/api/workbench/mentions/expand`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          environmentId: "env-local",
          mentions: [
            {
              sourceId: "memory",
              itemId: encodeHindsightMentionItem({
                kind: "page",
                bankId: "coding-agent::t3-scratch",
                id: "kp-missing-404",
              }),
            },
          ],
        }),
      });
      assert.equal(missingRes.status, 404);
      const missingJson = (await missingRes.json()) as { error?: { code?: string } };
      assert.equal(missingJson.error?.code, "memory_not_found");
    } finally {
      await sidecar.close();
      await hindsightListener.close();
      await logger.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("supports bank-options aggregation, extended reflect parameters + structuredOutput, and memory/page detail while removing memory/pages", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "t3-hindsight-v2-test-"));
    const reflectBodies: Array<Record<string, unknown>> = [];
    const tagRequests: string[] = [];

    const fakeHindsight = http.createServer(async (req, res) => {
      const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      const pathname = parsedUrl.pathname;
      const body = (await readBodyJson(req)) as Record<string, unknown> | null;
      const bankPrefix = `/v1/default/banks/${encodeURIComponent("主工作区")}`;

      if (req.method === "GET" && pathname === `${bankPrefix}/tags`) {
        const source = parsedUrl.searchParams.get("source") ?? "";
        tagRequests.push(`${source}:${parsedUrl.searchParams.get("limit") ?? ""}`);
        if (source === "memories") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              items: [
                { tag: "ops", count: 120 },
                { tag: "beta", count: 5 },
                { tag: "alpha", count: 5 },
              ],
            }),
          );
          return;
        }
        if (source === "mental_models") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              items: [
                { tag: "ops", count: 3 },
                { tag: "model-only", count: 10 },
              ],
            }),
          );
          return;
        }
      }

      if (req.method === "GET" && pathname === `${bankPrefix}/mental-models`) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            items: [
              {
                id: "mm-page-1",
                name: "部署约定",
                is_page: true,
                tags: ["ops"],
                max_tokens: 4096,
                last_refreshed_at: "2026-12-04T10:00:00Z",
              },
              {
                id: "mm-plain-2",
                name: "纯心智模型",
                is_page: false,
                tags: [],
                max_tokens: 2048,
                last_refreshed_at: null,
              },
            ],
          }),
        );
        return;
      }

      if (req.method === "POST" && pathname === `${bankPrefix}/reflect`) {
        reflectBodies.push(body ?? {});
        const hasSchema = Boolean(body?.response_schema);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            text: "综合反思回答。",
            based_on: { memories: [], mental_models: [], directives: [] },
            ...(hasSchema ? { structured_output: { port: 3880, restartMainService: false } } : {}),
          }),
        );
        return;
      }

      if (req.method === "GET" && pathname === `${bankPrefix}/pages/tree`) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            roots: [
              {
                id: "kp-builtin-1",
                kind: "page",
                name: "Component map",
                parent_id: null,
                mental_model_id: "mm-b1",
                managed: false,
                description: "built-in",
                tags: [],
                timestamp: "2026-12-04T09:00:00Z",
                is_stale: false,
                last_refresh_failed_at: null,
                trigger: null,
                children: [],
              },
              {
                id: "kf-init",
                kind: "folder",
                name: "Initiatives",
                parent_id: null,
                mental_model_id: null,
                managed: false,
                description: null,
                tags: [],
                timestamp: "2026-12-04T09:00:00Z",
                is_stale: false,
                last_refresh_failed_at: null,
                trigger: null,
                children: [
                  {
                    id: "kp-init-1",
                    kind: "page",
                    name: "Hindsight 集成",
                    parent_id: "kf-init",
                    mental_model_id: "mm-i1",
                    managed: false,
                    description: "init",
                    tags: [],
                    timestamp: "2026-12-04T09:30:00Z",
                    is_stale: false,
                    last_refresh_failed_at: null,
                    trigger: null,
                    children: [],
                  },
                ],
              },
              {
                id: "kf-docs",
                kind: "folder",
                name: "工程规范",
                parent_id: null,
                mental_model_id: null,
                managed: false,
                description: null,
                tags: [],
                timestamp: "2026-12-04T09:00:00Z",
                is_stale: false,
                last_refresh_failed_at: null,
                trigger: null,
                children: [
                  {
                    id: "kp-custom-nested",
                    kind: "page",
                    name: "部署手册",
                    parent_id: "kf-docs",
                    mental_model_id: "mm-c1",
                    managed: false,
                    description: "custom",
                    tags: ["ops"],
                    timestamp: "2026-12-04T10:15:00Z",
                    is_stale: false,
                    last_refresh_failed_at: null,
                    trigger: null,
                    children: [],
                  },
                ],
              },
            ],
          }),
        );
        return;
      }

      if (req.method === "GET" && pathname === `${bankPrefix}/pages/search`) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            results: [
              {
                id: "kp-builtin-1",
                name: "Component map",
                mental_model_id: "mm-b1",
                source_query: "map",
                snippet: "Built-in architecture overview",
                score: 0.98,
                updated_at: "2026-12-04T09:00:00Z",
              },
              {
                id: "kp-custom-nested",
                name: "部署手册",
                mental_model_id: "mm-c1",
                source_query: "deploy",
                snippet: "Sidecar 运行在 3880 端口",
                score: 0.92,
                updated_at: "2026-12-04T10:15:00Z",
              },
              {
                id: "kp-init-1",
                name: "Hindsight 集成",
                mental_model_id: "mm-i1",
                source_query: "init",
                snippet: "Initiative page snippet",
                score: 0.85,
                updated_at: "2026-12-04T09:30:00Z",
              },
            ],
          }),
        );
        return;
      }

      if (req.method === "GET" && pathname === `${bankPrefix}/pages/kp-builtin-1`) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "kp-builtin-1",
            name: "Component map",
            type: "page",
            description: "Architecture map",
            tags: ["arch"],
            timestamp: "2026-12-04T09:00:00Z",
            body: "# Component map\n\nFull built-in content.",
            markdown: "---\ntitle: Component map\n---\n\n# Component map\n\nFull built-in content.",
          }),
        );
        return;
      }

      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ detail: "not found" }));
    });

    const hindsightListener = await listen(fakeHindsight);
    const configPath = path.join(tmpDir, "coding-agent.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        apiUrl: `http://127.0.0.1:${hindsightListener.port}`,
        apiToken: "synthetic-test-token",
        mapPathToBank: {
          "/home/ubuntu/agent": "主工作区",
        },
      }),
      "utf8",
    );

    const logger = new Logger(tmpDir);
    const hindsightClient = new HindsightClient({ configPath, homeDir: tmpDir });
    const memoryService = new MemoryService({ hindsight: hindsightClient, logger });
    const sidecarConfig: SidecarConfig = {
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
      hindsightConfigPath: configPath,
      hindsightApiUrl: null,
      hindsightApiToken: null,
      fetchTimeoutMs: 5_000,
    };

    const server = createServer({
      config: sidecarConfig,
      skills: {} as never,
      installer: {} as never,
      auth: {
        isAuthenticated: async () => true,
        readSessionAccess: async () => ({ authenticated: true, permissions: null }),
      } as never,
      localEnvironment: { get: async () => "env-local" } as never,
      threadLaunchRelations: {
        listForThread: async () => ({ threadId: "", children: [], parent: null }),
      } as never,
      memory: memoryService,
    });

    const sidecar = await listen(server);
    const base = `http://127.0.0.1:${sidecar.port}`;
    const headers = {
      cookie: "t3_session=ok",
      origin: base,
      "content-type": "application/json",
    };

    try {
      // 1. GET /api/workbench/memory/bank-options merges & sorts tags and parses mentalModels
      const optsRes = await fetch(
        `${base}/api/workbench/memory/bank-options?environmentId=env-local&bankId=${encodeURIComponent("主工作区")}`,
        { headers: { cookie: "t3_session=ok" } },
      );
      assert.equal(optsRes.status, 200);
      const optsJson = (await optsRes.json()) as {
        bankId: string;
        tags: Array<{ tag: string; memoryCount: number; mentalModelCount: number; count: number }>;
        mentalModels: Array<{
          id: string;
          name: string;
          isPage: boolean;
          maxTokens: number | null;
        }>;
      };
      assert.equal(optsJson.bankId, "主工作区");
      assert.deepEqual(tagRequests.toSorted(), ["memories:500", "mental_models:500"]);
      assert.deepEqual(optsJson.tags, [
        { tag: "ops", memoryCount: 120, mentalModelCount: 3, count: 123 },
        { tag: "model-only", memoryCount: 0, mentalModelCount: 10, count: 10 },
        { tag: "alpha", memoryCount: 5, mentalModelCount: 0, count: 5 },
        { tag: "beta", memoryCount: 5, mentalModelCount: 0, count: 5 },
      ]);
      assert.deepEqual(optsJson.mentalModels, [
        {
          id: "mm-page-1",
          name: "部署约定",
          isPage: true,
          tags: ["ops"],
          maxTokens: 4096,
          lastRefreshedAt: "2026-12-04T10:00:00Z",
        },
        {
          id: "mm-plain-2",
          name: "纯心智模型",
          isPage: false,
          tags: [],
          maxTokens: 2048,
          lastRefreshedAt: null,
        },
      ]);

      // 2. POST /api/workbench/memory/reflect forwards extended options + returns structuredOutput
      const reflectExtRes = await fetch(`${base}/api/workbench/memory/reflect`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          environmentId: "env-local",
          bankId: "主工作区",
          query: "提取端口",
          budget: "low",
          factTypes: ["world"],
          maxTokens: 2048,
          includeFacts: false,
          includeToolCalls: false,
          tags: ["ops", "ops"],
          tagsMatch: "all_strict",
          excludeMentalModels: false,
          excludeMentalModelIds: ["mm-plain-2", "mm-plain-2"],
          responseSchema: { type: "object", properties: { port: { type: "number" } } },
        }),
      });
      assert.equal(reflectExtRes.status, 200);
      const reflectExtJson = (await reflectExtRes.json()) as { structuredOutput: unknown };
      assert.deepEqual(reflectExtJson.structuredOutput, { port: 3880, restartMainService: false });
      assert.deepEqual(reflectBodies[0], {
        query: "提取端口",
        budget: "low",
        fact_types: ["world"],
        max_tokens: 2048,
        tags: ["ops"],
        tags_match: "all_strict",
        exclude_mental_model_ids: ["mm-plain-2"],
        response_schema: { type: "object", properties: { port: { type: "number" } } },
      });

      // Validation errors on reflect
      const badTokensRes = await fetch(`${base}/api/workbench/memory/reflect`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          environmentId: "env-local",
          bankId: "主工作区",
          query: "test",
          maxTokens: 64,
        }),
      });
      assert.equal(badTokensRes.status, 400);

      const badSchemaRes = await fetch(`${base}/api/workbench/memory/reflect`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          environmentId: "env-local",
          bankId: "主工作区",
          query: "test",
          responseSchema: ["not-an-object"],
        }),
      });
      assert.equal(badSchemaRes.status, 400);

      // 3. Removed GET /api/workbench/memory/pages returns 404
      const removedPagesRes = await fetch(
        `${base}/api/workbench/memory/pages?environmentId=env-local&projectCwd=${encodeURIComponent("/home/ubuntu/agent")}`,
        { headers: { cookie: "t3_session=ok" } },
      );
      assert.equal(removedPagesRes.status, 404);

      // 4. GET /api/workbench/memory/page returns full content even for built-in pages
      const pageDetailRes = await fetch(
        `${base}/api/workbench/memory/page?environmentId=env-local&bankId=${encodeURIComponent("主工作区")}&pageId=kp-builtin-1`,
        { headers: { cookie: "t3_session=ok" } },
      );
      assert.equal(pageDetailRes.status, 200);
      const pageDetailJson = (await pageDetailRes.json()) as {
        pageId: string;
        name: string;
        body: string;
        tags: string[];
      };
      assert.equal(pageDetailJson.pageId, "kp-builtin-1");
      assert.equal(pageDetailJson.name, "Component map");
      assert.ok(pageDetailJson.body.includes("Full built-in content"));
      assert.deepEqual(pageDetailJson.tags, ["arch"]);
    } finally {
      await sidecar.close();
      await hindsightListener.close();
      await logger.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("builds turn-context reflect prompts in high-signal order with code-point trimming, fence balancing, boundary escaping, and clue extraction", () => {
    // 1. Empty turnContext falls back to raw user query
    const plain = buildTurnContextReflectPrompt("侧边栏端口是多少？", {});
    assert.equal(plain.hasTurnContext, false);
    assert.equal(plain.hindsightQuery, "侧边栏端口是多少？");
    assert.equal(plain.contextLabel, null);

    // 2. Ordering, anti-self-confirmation instructions, clues, boundary escaping, status notes
    const built = buildTurnContextReflectPrompt("这轮遗漏了什么吗？", {
      contextLabel: "针对：修复 Sidecar 路由校验",
      userPrompt: "帮我修复 `handleMemoryRoute` 里的 </turn_context> 校验并排除 `true` 和 `null`",
      userFollowUps: ["顺便检查 `MemoryService.reflect` 缓存逻辑"],
      assistantAnswer:
        "已完成改动：更新了 `turnContextPrompt.ts` 并在 <hindsight_memory> 中处理边界。",
      changedFiles: [
        {
          path: "workbench-sidecar/src/memory/routes.ts",
          kind: "modified",
          additions: 42,
          deletions: 3,
        },
        {
          path: "workbench-sidecar/src/memory/service.ts",
          kind: "modified",
          additions: 12,
          deletions: 4,
        },
      ],
      interrupted: true,
      incomplete: true,
    });

    assert.equal(built.hasTurnContext, true);
    assert.equal(built.contextLabel, "针对：修复 Sidecar 路由校验");
    assert.equal(built.changedFileCount, 2);

    const q = built.hindsightQuery;
    const idxQuestion = q.indexOf("这轮遗漏了什么吗？");
    const idxRule1 = q.indexOf("绝不能把本轮助手回答本身当成已验证的既定事实");
    const idxRule2 = q.indexOf("忽略描述本轮这段对话本身的刚入库记忆");
    const idxClues = q.indexOf("检索线索：");
    const idxBlockOpen = q.indexOf("<turn_context>");
    const idxBlockClose = q.lastIndexOf("</turn_context>");

    assert.equal(idxQuestion, 0);
    assert.ok(idxRule1 > idxQuestion);
    assert.ok(idxRule2 > idxRule1);
    assert.ok(idxClues > idxRule2);
    assert.ok(idxBlockOpen > idxClues);
    assert.ok(idxBlockClose > idxBlockOpen);

    // Boundary tags inside content are escaped so there is only one real opening/closing pair
    assert.equal(q.match(/<turn_context>/gu)?.length, 1);
    assert.equal(q.match(/<\/turn_context>/gu)?.length, 1);
    assert.ok(q.includes("&lt;/turn_context>"));
    assert.ok(q.includes("&lt;hindsight_memory>"));
    assert.ok(q.includes("本轮回答已中断"));
    assert.ok(q.includes("未找到本轮提问"));

    // Clues include changed files and distinctive backtick identifiers, excluding stop words
    assert.ok(built.retrievalClues.includes("workbench-sidecar/src/memory/routes.ts"));
    assert.ok(built.retrievalClues.includes("handleMemoryRoute"));
    assert.ok(built.retrievalClues.includes("MemoryService.reflect"));
    assert.ok(!built.retrievalClues.includes("true"));
    assert.ok(!built.retrievalClues.includes("null"));

    // Clues are capped at 12
    const manyClues = extractRetrievalClues({
      changedFiles: Array.from({ length: 15 }, (_, i) => ({ path: `src/module_${String(i)}.ts` })),
      assistantAnswer: "Updated `extraIdentifierOne` and `extraIdentifierTwo`.",
    });
    assert.equal(manyClues.length, TURN_CONTEXT_LIMITS.maxRetrievalClues);

    // 3. Surrogate-pair safe code-point trimming, code-fence balancing, and 4000-cp overall cap
    const emojiChunk = "🧠🚀".repeat(500); // 1000 code points, 2000 UTF-16 code units
    const fencedAnswer = [
      "```ts",
      ...Array.from({ length: 120 }, (_, i) => `const line_${String(i)} = "${"甲".repeat(30)}";`),
      "```",
      "结尾总结：所有测试通过。",
    ].join("\n");
    const capped = buildTurnContextReflectPrompt("检查规范冲突", {
      userPrompt: emojiChunk,
      userFollowUps: Array.from({ length: 5 }, (_, i) => `插话${String(i)}：${"乙".repeat(200)}`),
      assistantAnswer: fencedAnswer,
      changedFiles: Array.from({ length: 25 }, (_, i) => ({
        path: `apps/web/src/custom/memory-assist/component_${String(i)}.tsx`,
        kind: "modified",
        additions: i,
        deletions: 1,
      })),
    });

    assert.equal(
      Buffer.from(capped.hindsightQuery, "utf8").toString("utf8"),
      capped.hindsightQuery,
    );
    assert.ok(capped.changedFileCount <= TURN_CONTEXT_LIMITS.changedFilesMaxCount);
    assert.ok(capped.contextBlockCodePoints <= TURN_CONTEXT_LIMITS.totalContextChars);
    assert.ok(capped.hindsightQuery.includes("[…已省略 "));
    assert.ok(capped.hindsightQuery.includes("结尾总结：所有测试通过。"));

    // Verify code fences inside the <turn_context> block are balanced (even count)
    const blockMatch = /<turn_context>([\s\S]*)<\/turn_context>/u.exec(capped.hindsightQuery);
    assert.ok(blockMatch);
    assert.ok(countCodePoints(blockMatch[0]) <= TURN_CONTEXT_LIMITS.totalContextChars);
    const fenceCount = blockMatch[1]?.match(/^[ \t]*`{3,}/gmu)?.length ?? 0;
    assert.equal(fenceCount % 2, 0);
  });

  it("isolates short userQuery from hindsightQuery, includes contextLabel in next-turn expansion, redacts context body in debug logs, and validates turnContext with 400", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "t3-hindsight-turn-ctx-"));
    const upstreamQueries: string[] = [];
    const loggedMeta: Array<{ readonly event: string; readonly meta: Record<string, unknown> }> =
      [];

    const fakeHindsight = http.createServer(async (req, res) => {
      const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      const body = (await readBodyJson(req)) as Record<string, unknown> | null;
      if (
        req.method === "POST" &&
        parsedUrl.pathname === `/v1/default/banks/${encodeURIComponent("主工作区")}/reflect`
      ) {
        upstreamQueries.push(String(body?.query ?? ""));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            text: "历史规范要求不要修改 apps/server。",
            based_on: { memories: [], mental_models: [], directives: [] },
          }),
        );
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ detail: "not found" }));
    });

    const hindsightListener = await listen(fakeHindsight);
    const configPath = path.join(tmpDir, "coding-agent.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        apiUrl: `http://127.0.0.1:${hindsightListener.port}`,
        apiToken: "synthetic-test-token",
      }),
      "utf8",
    );

    const logger = new Logger(tmpDir);
    const origDebug = logger.debug.bind(logger);
    logger.debug = (event: string, meta?: Record<string, unknown>) => {
      loggedMeta.push({ event, meta: meta ?? {} });
      return origDebug(event, meta);
    };

    const hindsightClient = new HindsightClient({ configPath, homeDir: tmpDir });
    const memoryService = new MemoryService({ hindsight: hindsightClient, logger });
    const sidecarConfig: SidecarConfig = {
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
      hindsightConfigPath: configPath,
      hindsightApiUrl: null,
      hindsightApiToken: null,
      fetchTimeoutMs: 5_000,
    };

    const server = createServer({
      config: sidecarConfig,
      skills: {} as never,
      installer: {} as never,
      auth: {
        isAuthenticated: async () => true,
        readSessionAccess: async () => ({ authenticated: true, permissions: null }),
      } as never,
      localEnvironment: { get: async () => "env-local" } as never,
      threadLaunchRelations: {
        listForThread: async () => ({ threadId: "", children: [], parent: null }),
      } as never,
      memory: memoryService,
    });

    const sidecar = await listen(server);
    const base = `http://127.0.0.1:${sidecar.port}`;
    const headers = {
      cookie: "t3_session=ok",
      origin: base,
      "content-type": "application/json",
    };

    try {
      const secretTurnPhrase = "PRIVATE_TURN_BODY_SHOULD_NOT_LEAK_TO_LOGS_OR_NEXT_TURN";
      const reflectRes = await fetch(`${base}/api/workbench/memory/reflect`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          environmentId: "env-local",
          bankId: "主工作区",
          query: "这轮遗漏了什么吗？",
          turnContext: {
            contextLabel: "针对：新增带上下文反思",
            userPrompt: `请帮我实现上下文反思 ${secretTurnPhrase}`,
            assistantAnswer: "已新增 `turnContextPrompt.ts` 并更新路由。",
            changedFiles: [
              {
                path: "workbench-sidecar/src/memory/turnContextPrompt.ts",
                kind: "added",
                additions: 120,
                deletions: 0,
              },
            ],
          },
        }),
      });
      assert.equal(reflectRes.status, 200);
      const reflectJson = (await reflectRes.json()) as {
        reflectId: string;
        query: string;
        contextLabel: string | null;
        text: string;
      };

      // Response keeps ONLY short userQuery + contextLabel
      assert.equal(reflectJson.query, "这轮遗漏了什么吗？");
      assert.equal(reflectJson.contextLabel, "针对：新增带上下文反思");

      // Upstream Hindsight received full assembled prompt
      assert.equal(upstreamQueries.length, 1);
      assert.ok(upstreamQueries[0]!.startsWith("这轮遗漏了什么吗？\n\n"));
      assert.ok(upstreamQueries[0]!.includes(secretTurnPhrase));
      assert.ok(upstreamQueries[0]!.includes("<turn_context>"));

      // Debug log records metadata only, never raw turn context body
      const doneLog = loggedMeta.find((entry) => entry.event === "memory.reflect.done");
      assert.ok(doneLog);
      assert.equal(doneLog.meta.hasTurnContext, true);
      assert.equal(doneLog.meta.changedFileCount, 1);
      assert.equal(doneLog.meta.hindsightQueryLength, upstreamQueries[0]!.length);
      assert.ok(!JSON.stringify(doneLog.meta).includes(secretTurnPhrase));

      // Expanding reflect mention uses `问题：query（contextLabel）` and NEVER embeds full turn context
      const expandRes = await fetch(`${base}/api/workbench/mentions/expand`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          environmentId: "env-local",
          mentions: [
            {
              sourceId: "memory",
              itemId: encodeHindsightMentionItem({
                kind: "reflect",
                bankId: "主工作区",
                id: reflectJson.reflectId,
              }),
            },
          ],
        }),
      });
      assert.equal(expandRes.status, 200);
      const expandJson = (await expandRes.json()) as {
        blocks: Array<{ delivery?: string; filename: string; text: string }>;
      };
      assert.equal(expandJson.blocks.length, 1);
      assert.equal(expandJson.blocks[0]?.delivery, "attachment");
      assert.equal(expandJson.blocks[0]?.filename, "hindsight-reflect.md");
      const expandedText = expandJson.blocks[0]?.text ?? "";
      assert.ok(!expandedText.includes("<hindsight_memory>"));
      assert.ok(expandedText.includes("- 记忆库：主工作区"));
      assert.ok(expandedText.includes("- 问题：这轮遗漏了什么吗？（针对：新增带上下文反思）"));
      assert.ok(!expandedText.includes(secretTurnPhrase));

      // Route validation rejects invalid turnContext shapes with 400
      const badPayloads = [
        { turnContext: "not-an-object" },
        { turnContext: { userFollowUps: [123] } },
        { turnContext: { userFollowUps: Array.from({ length: 21 }, () => "x") } },
        { turnContext: { changedFiles: [{ path: "   " }] } },
        { turnContext: { changedFiles: [{ path: "a.ts", additions: -1 }] } },
        { turnContext: { interrupted: "yes" } },
        { turnContext: { userPrompt: "a".repeat(12_001) } },
      ];
      for (const bad of badPayloads) {
        const res = await fetch(`${base}/api/workbench/memory/reflect`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            environmentId: "env-local",
            bankId: "主工作区",
            query: "test",
            ...bad,
          }),
        });
        assert.equal(res.status, 400, `Expected 400 for payload: ${JSON.stringify(bad)}`);
      }
    } finally {
      await sidecar.close();
      await hindsightListener.close();
      await logger.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("preserves inline page index first and shares remaining MENTION_MAX_TURN_CHARS budget fairly across attachment blocks", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "t3-hindsight-budget-test-"));
    const hugeReflectText = `REFLECT_START ${"R".repeat(95_000)} REFLECT_END`;
    const hugeMemoryText = `MEMORY_START ${"M".repeat(95_000)} MEMORY_END`;

    const fakeHindsight = http.createServer(async (req, res) => {
      const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      const pathname = parsedUrl.pathname;
      const bankPrefix = `/v1/default/banks/${encodeURIComponent("bank-budget")}`;

      if (req.method === "POST" && pathname === `${bankPrefix}/reflect`) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            text: hugeReflectText,
            based_on: {
              memories: [
                {
                  id: "mem-huge-1",
                  bank_id: "bank-budget",
                  type: "world",
                  text: hugeMemoryText,
                  context: null,
                  tags: [],
                },
              ],
              mental_models: [],
              directives: [],
            },
          }),
        );
        return;
      }

      if (req.method === "GET" && pathname === `${bankPrefix}/pages/tree`) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            roots: [
              {
                kind: "page",
                id: "kp-small-index",
                name: "精简索引页",
                parent_id: null,
                mental_model_id: null,
                managed: false,
                description: null,
                tags: [],
                timestamp: "2026-12-08T00:00:00Z",
                is_stale: false,
                last_refresh_failed_at: null,
                trigger: null,
                children: [],
              },
            ],
          }),
        );
        return;
      }

      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ detail: "not found" }));
    });

    const hindsightListener = await listen(fakeHindsight);
    const configPath = path.join(tmpDir, "coding-agent.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        apiUrl: `http://127.0.0.1:${hindsightListener.port}`,
        apiToken: "synthetic-test-token",
      }),
      "utf8",
    );

    const logger = new Logger(tmpDir);
    const hindsightClient = new HindsightClient({
      configPath,
      homeDir: tmpDir,
      reflectTimeoutMs: 5_000,
    });
    const memoryService = new MemoryService({ hindsight: hindsightClient, logger });
    const sidecarConfig: SidecarConfig = {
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
      hindsightConfigPath: configPath,
      hindsightApiUrl: null,
      hindsightApiToken: null,
      fetchTimeoutMs: 5_000,
    };
    const server = createServer({
      config: sidecarConfig,
      skills: {} as never,
      installer: {} as never,
      auth: {
        isAuthenticated: async () => true,
        readSessionAccess: async () => ({ authenticated: true, permissions: null }),
      } as never,
      localEnvironment: { get: async () => "env-local" } as never,
      threadLaunchRelations: {
        listForThread: async () => ({ threadId: "", children: [], parent: null }),
      } as never,
      memory: memoryService,
    });
    const sidecar = await listen(server);
    const base = `http://127.0.0.1:${sidecar.port}`;
    const headers = {
      cookie: "t3_session=ok",
      origin: base,
      "content-type": "application/json",
    };

    try {
      const reflectRes = await fetch(`${base}/api/workbench/memory/reflect`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          environmentId: "env-local",
          bankId: "bank-budget",
          query: "超长预算测试",
        }),
      });
      assert.equal(reflectRes.status, 200);
      const { reflectId } = (await reflectRes.json()) as { reflectId: string };

      const expandRes = await fetch(`${base}/api/workbench/mentions/expand`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          environmentId: "env-local",
          mentions: [
            {
              sourceId: "memory",
              itemId: encodeHindsightMentionItem({
                kind: "reflect",
                bankId: "bank-budget",
                id: reflectId,
              }),
            },
            {
              sourceId: "memory",
              itemId: encodeHindsightMentionItem({
                kind: "memory",
                bankId: "bank-budget",
                id: "mem-huge-1",
              }),
            },
            {
              sourceId: "memory",
              itemId: encodeHindsightMentionItem({
                kind: "page",
                bankId: "bank-budget",
                id: "kp-small-index",
              }),
            },
          ],
        }),
      });
      assert.equal(expandRes.status, 200);
      const expandJson = (await expandRes.json()) as {
        blocks: Array<{ delivery?: string; filename: string; text: string }>;
      };
      assert.equal(expandJson.blocks.length, 3);
      const totalChars = expandJson.blocks.reduce((sum, block) => sum + block.text.length, 0);
      assert.ok(totalChars <= 131_072);

      // Inline page index block must be preserved completely intact without truncation
      const inlineBlock = expandJson.blocks[0]!;
      assert.equal(inlineBlock.delivery, "inline");
      assert.equal(inlineBlock.filename, "hindsight-page-index.txt");
      assert.ok(inlineBlock.text.includes("page_id: kp-small-index"));
      assert.ok(inlineBlock.text.endsWith("</hindsight_memory>"));
      assert.ok(!inlineBlock.text.includes("已达单轮上下文上限"));

      // Both large attachments must be preserved fairly (neither dropped)
      const reflectBlock = expandJson.blocks[1]!;
      const memoryBlock = expandJson.blocks[2]!;
      assert.equal(reflectBlock.delivery, "attachment");
      assert.equal(reflectBlock.filename, "hindsight-reflect.md");
      assert.ok(reflectBlock.text.includes("REFLECT_START"));
      assert.ok(reflectBlock.text.includes("已达单轮上下文上限"));
      assert.ok(reflectBlock.text.length > 50_000);

      assert.equal(memoryBlock.delivery, "attachment");
      assert.equal(memoryBlock.filename, "hindsight-memories.md");
      assert.ok(memoryBlock.text.includes("MEMORY_START"));
      assert.ok(memoryBlock.text.includes("已达单轮上下文上限"));
      assert.ok(memoryBlock.text.length > 50_000);
    } finally {
      await sidecar.close();
      await hindsightListener.close();
      await logger.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("merges configured tag=true entity_labels into getBankOptions without overwriting counts and degrades gracefully on config errors", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "t3-hindsight-entity-labels-opts-"));
    let configMode: "valid" | "error500" | "malformed" = "valid";

    const fakeHindsight = http.createServer((req, res) => {
      const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      const pathname = parsedUrl.pathname;
      const bankPrefix = `/v1/default/banks/${encodeURIComponent("主工作区")}`;

      if (req.method === "GET" && pathname === `${bankPrefix}/tags`) {
        const source = parsedUrl.searchParams.get("source") ?? "";
        if (source === "memories") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              items: [
                { tag: "ops", count: 20 },
                { tag: "repo:t3code", count: 1 },
              ],
            }),
          );
          return;
        }
        if (source === "mental_models") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              items: [{ tag: "repo:t3code", count: 2 }],
            }),
          );
          return;
        }
      }

      if (req.method === "GET" && pathname === `${bankPrefix}/mental-models`) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            items: [
              {
                id: "mm-1",
                name: "部署约定",
                is_page: true,
                tags: ["ops"],
                max_tokens: 4096,
                last_refreshed_at: null,
              },
            ],
          }),
        );
        return;
      }

      if (req.method === "GET" && pathname === `${bankPrefix}/config`) {
        if (configMode === "error500") {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ detail: "config store unavailable" }));
          return;
        }
        if (configMode === "malformed") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({ bank_id: "主工作区", config: { entity_labels: "not-an-array" } }),
          );
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            bank_id: "主工作区",
            config: {
              entity_labels: [
                {
                  key: "repo",
                  type: "multi-values",
                  tag: true,
                  values: [
                    { value: "t3code", description: "Already has counts" },
                    { value: "product-hub", description: "Zero count repo" },
                    { value: "  colab  ", description: "Trimmed repo" },
                    { value: "colab", description: "Duplicate value" },
                    { value: "   ", description: "Blank ignored" },
                  ],
                },
                {
                  key: "knowledge",
                  type: "value",
                  tag: true,
                  values: [{ value: "convention" }, { value: "architecture" }],
                },
                {
                  key: "scope",
                  // type omitted -> defaults to "value"
                  tag: true,
                  values: [{ value: "host" }],
                },
                {
                  key: "internal",
                  type: "multi-values",
                  tag: false,
                  values: [{ value: "should-ignore" }],
                },
                {
                  key: "untagged",
                  type: "value",
                  values: [{ value: "missing-tag-flag" }],
                },
                {
                  key: "   ",
                  type: "value",
                  tag: true,
                  values: [{ value: "blank-key" }],
                },
                {
                  key: "notes",
                  type: "text",
                  tag: true,
                  values: [{ value: "unsupported-type" }],
                },
              ],
            },
          }),
        );
        return;
      }

      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ detail: "not found" }));
    });

    const hindsightListener = await listen(fakeHindsight);
    const configPath = path.join(tmpDir, "coding-agent.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        apiUrl: `http://127.0.0.1:${hindsightListener.port}`,
        apiToken: "synthetic-test-token",
      }),
      "utf8",
    );

    const logger = new Logger(tmpDir);
    const hindsightClient = new HindsightClient({ configPath, homeDir: tmpDir });
    const memoryService = new MemoryService({ hindsight: hindsightClient, logger });

    try {
      const merged = await memoryService.getBankOptions("主工作区");
      assert.equal(merged.bankId, "主工作区");
      assert.equal(merged.mentalModels.length, 1);
      assert.deepEqual(merged.tags, [
        { tag: "ops", memoryCount: 20, mentalModelCount: 0, count: 20 },
        { tag: "repo:t3code", memoryCount: 1, mentalModelCount: 2, count: 3 },
        { tag: "knowledge:architecture", memoryCount: 0, mentalModelCount: 0, count: 0 },
        { tag: "knowledge:convention", memoryCount: 0, mentalModelCount: 0, count: 0 },
        { tag: "repo:colab", memoryCount: 0, mentalModelCount: 0, count: 0 },
        { tag: "repo:product-hub", memoryCount: 0, mentalModelCount: 0, count: 0 },
        { tag: "scope:host", memoryCount: 0, mentalModelCount: 0, count: 0 },
      ]);

      // Degrade gracefully on 500 config error
      configMode = "error500";
      const degraded500 = await memoryService.getBankOptions("主工作区");
      assert.deepEqual(degraded500.tags, [
        { tag: "ops", memoryCount: 20, mentalModelCount: 0, count: 20 },
        { tag: "repo:t3code", memoryCount: 1, mentalModelCount: 2, count: 3 },
      ]);
      assert.equal(degraded500.mentalModels.length, 1);

      // Degrade gracefully on malformed entity_labels payload
      configMode = "malformed";
      const degradedMalformed = await memoryService.getBankOptions("主工作区");
      assert.deepEqual(degradedMalformed.tags, [
        { tag: "ops", memoryCount: 20, mentalModelCount: 0, count: 20 },
        { tag: "repo:t3code", memoryCount: 1, mentalModelCount: 2, count: 3 },
      ]);
      assert.equal(degradedMalformed.mentalModels.length, 1);
    } finally {
      await hindsightListener.close();
      await logger.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
