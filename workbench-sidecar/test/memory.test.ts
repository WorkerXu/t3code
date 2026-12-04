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

      // 5. Expand mentions for all 3 kinds: reflect (cached), memory (cached + uncached live), page (kp-* live + mm-* live)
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
        blocks: Array<{ sourceId: string; filename: string; text: string }>;
      };
      assert.equal(expandJson.blocks.length, 1);
      const expandedText = expandJson.blocks[0]?.text ?? "";
      assert.ok(expandedText.startsWith("<hindsight_memory>"));
      assert.ok(expandedText.endsWith("</hindsight_memory>"));
      assert.ok(expandedText.includes("[反思 · coding-agent::t3-scratch]"));
      assert.ok(expandedText.includes("本机 Sidecar 运行在 3880 端口"));
      assert.ok(expandedText.includes("Workbench Sidecar 端口为 3880"));
      assert.ok(expandedText.includes("未命中本地缓存时从 Hindsight 拉回的记忆"));
      assert.ok(expandedText.includes("[知识页 · 页面与交互实现规范 · coding-agent::t3-scratch]"));
      assert.ok(expandedText.includes("文案禁用全角破折号"));
      assert.ok(
        expandedText.includes("[知识页 · T3 工作台开发与上线约定 · coding-agent::t3-scratch]"),
      );
      assert.ok(expandedText.includes("最新正文：只改 custom 与 sidecar"));
    } finally {
      await sidecar.close();
      await hindsightListener.close();
      await logger.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
