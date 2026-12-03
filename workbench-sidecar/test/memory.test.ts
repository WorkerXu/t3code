import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import type { SidecarConfig } from "../src/config.ts";
import { HindsightClient } from "../src/memory/hindsightClient.ts";
import {
  buildHindsightMemoryInjection,
  buildPluginReflectQuery,
} from "../src/memory/reflectPrompt.ts";
import { encodeHindsightMentionItem, MemoryService } from "../src/memory/service.ts";
import { createServer } from "../src/server.ts";
import { Logger } from "../src/shared/logger.ts";
import type { ModelService } from "../src/shared/modelService.ts";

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
  it("builds the verbatim Hindsight coding-agent plugin reflect query", () => {
    const query = buildPluginReflectQuery("fix websocket reconnect backoff");
    assert.ok(
      query.startsWith(
        "A developer is starting a coding session in this repository with this goal:",
      ),
    );
    assert.ok(query.includes("<goal>\nfix websocket reconnect backoff\n</goal>"));
    assert.ok(query.includes("Declarative, past-tense, attributed facts only"));
    assert.ok(
      query.includes("You are a historian reporting the record, not a planner assigning work."),
    );
    assert.ok(
      query.includes("Report DECISIONS and their rationale, never the current implementation"),
    );
  });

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

describe("Hindsight memory service & sidecar routes", () => {
  it("lists banks, reads bank config, forwards customizable recall & reflect params, expands >8 mixed mentions, and optimizes prompt", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "t3-hindsight-test-"));
    const recorded: RecordedRequest[] = [];
    let forceReflectError = false;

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
        url === "/v1/default/banks/coding-agent%3A%3At3-scratch/memories/recall"
      ) {
        // Return 12 items to prove no 4/6/8 cap or pagination truncation
        const results = Array.from({ length: 12 }, (_, idx) => ({
          id: `mem-${idx + 1}`,
          type: idx % 3 === 0 ? "observation" : idx % 3 === 1 ? "world" : "experience",
          text: `记忆条目 #${idx + 1}：详细记录了关键约束。`,
          context: idx === 0 ? "2026-12-02 会话" : null,
          entities: idx === 0 ? ["Hindsight", "T3 Code"] : [],
          tags: idx === 0 ? ["source:conversation"] : [],
          occurred_start: "2026-12-02T00:00:00Z",
          occurred_end: null,
          mentioned_at: "2026-12-02T08:00:00Z",
          document_id: `doc-${idx + 1}`,
          chunk_id: idx === 0 ? "chunk-1" : null,
        }));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            results,
            entities: { Hindsight: { canonical_name: "Hindsight" } },
            chunks: { "chunk-1": { id: "chunk-1", text: "原始分块正文片段", chunk_index: 0 } },
          }),
        );
        return;
      }

      if (
        req.method === "POST" &&
        url === "/v1/default/banks/coding-agent%3A%3At3-scratch/reflect"
      ) {
        if (forceReflectError) {
          res.writeHead(503, { "content-type": "application/json" });
          res.end(JSON.stringify({ detail: "upstream overloaded" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            text: "历史决策确认：直接对接 Hindsight recall 与 reflect，不保留 Magpie 检索。",
            based_on: {
              memories: [
                {
                  id: "ref-mem-1",
                  type: "observation",
                  text: "用户确认彻底下线旧 Magpie 记忆检索与本机 BGE-M3 索引。",
                  context: "设计决策",
                  tags: ["decision"],
                  mentioned_at: "2026-12-02T08:17:00Z",
                },
              ],
              mental_models: [
                {
                  id: "mm-1",
                  text: "架构总览：Sidecar 托管工作台能力。",
                  context: "Architecture",
                },
              ],
              directives: [
                {
                  id: "dir-1",
                  name: "回复风格",
                  content: "保持简洁直接，避免反引号。",
                },
              ],
            },
            trace: {
              tool_calls: [
                {
                  tool: "search_observations",
                  input: { query: "Hindsight recall reflect" },
                  output: { count: 1 },
                  duration_ms: 420,
                  iteration: 1,
                },
              ],
            },
            usage: {
              input_tokens: 1200,
              output_tokens: 180,
              total_tokens: 1380,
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

    const modelCalls: Array<{ readonly systemInstruction: string; readonly prompt: string }> = [];
    const fakeModel: Pick<ModelService, "generateContent"> = {
      generateContent: async (req) => {
        modelCalls.push({
          systemInstruction: req.systemInstruction ?? "",
          prompt: req.prompt,
        });
        return {
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      optimizedPrompt: "结合历史决策重构匹配记忆模块，直接对接 Hindsight。",
                      notes: "已融合 11 条记忆与 Reflect 结论",
                    }),
                  },
                ],
              },
            },
          ],
        };
      },
    };

    const logger = new Logger(tmpDir);
    const hindsightClient = new HindsightClient({
      configPath,
      homeDir: tmpDir,
      recallTimeoutMs: 5_000,
      reflectTimeoutMs: 5_000,
    });
    const memoryService = new MemoryService({
      hindsight: hindsightClient,
      model: fakeModel,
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
      // 1. Banks endpoint: suggests matching bank when present, null when unmatched (no error!)
      const banksMatched = await fetch(
        `${base}/api/workbench/memory/banks?environmentId=env-local&projectCwd=${encodeURIComponent("/home/ubuntu/.t3/scratch")}`,
        { headers: { cookie: "t3_session=ok" } },
      );
      assert.equal(banksMatched.status, 200);
      const banksMatchedJson = (await banksMatched.json()) as {
        banks: Array<{ bankId: string; factCount: number }>;
        suggestedBankId: string | null;
      };
      assert.equal(banksMatchedJson.banks.length, 2);
      assert.equal(banksMatchedJson.suggestedBankId, "coding-agent::t3-scratch");

      const banksUnmatched = await fetch(
        `${base}/api/workbench/memory/banks?environmentId=env-local&projectCwd=${encodeURIComponent("/tmp/some-unregistered-folder")}`,
        { headers: { cookie: "t3_session=ok" } },
      );
      assert.equal(banksUnmatched.status, 200);
      const banksUnmatchedJson = (await banksUnmatched.json()) as {
        banks: unknown[];
        suggestedBankId: string | null;
      };
      assert.equal(banksUnmatchedJson.banks.length, 2);
      assert.equal(banksUnmatchedJson.suggestedBankId, null);

      // 2. Bank config endpoint
      const cfgRes = await fetch(
        `${base}/api/workbench/memory/bank-config?environmentId=env-local&bankId=${encodeURIComponent("coding-agent::t3-scratch")}`,
        { headers: { cookie: "t3_session=ok" } },
      );
      assert.equal(cfgRes.status, 200);
      assert.deepEqual(await cfgRes.json(), {
        bankId: "coding-agent::t3-scratch",
        recallPreferObservations: true,
      });

      // 3. Recall with custom params + reversed temporalWindow validation
      const reversedRes = await fetch(`${base}/api/workbench/memory/recall`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          environmentId: "env-local",
          bankId: "coding-agent::t3-scratch",
          query: "查找约束",
          temporalWindow: { start: "2026-12-02T10:00", end: "2026-12-01T10:00" },
        }),
      });
      assert.equal(reversedRes.status, 400);

      const recallRes = await fetch(`${base}/api/workbench/memory/recall`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          environmentId: "env-local",
          bankId: "coding-agent::t3-scratch",
          query: "Hindsight 召回参数",
          types: ["world", "experience", "observation"],
          budget: "high",
          maxTokens: 8192,
          queryTimestamp: "2026-12-02T09:00",
          includeChunks: true,
          includeEntities: true,
          preferObservations: true,
          tags: ["source:conversation"],
          tagsMatch: "all",
          temporalWindow: { start: "2026-12-01T00:00", end: "2026-12-02T23:59" },
        }),
      });
      assert.equal(recallRes.status, 200);
      const recallJson = (await recallRes.json()) as {
        results: Array<{ id: string; chunkText: string | null }>;
        entitiesCount: number;
        chunksCount: number;
      };
      assert.equal(recallJson.results.length, 12);
      assert.equal(recallJson.results[0]?.chunkText, "原始分块正文片段");
      assert.equal(recallJson.entitiesCount, 1);
      assert.equal(recallJson.chunksCount, 1);

      const upstreamRecall = recorded.find((r) => r.url.endsWith("/memories/recall"));
      assert.deepEqual(upstreamRecall?.body, {
        query: "Hindsight 召回参数",
        types: ["world", "experience", "observation"],
        budget: "high",
        max_tokens: 8192,
        include: {
          entities: { max_tokens: 500 },
          chunks: { max_tokens: 8192 },
        },
        prefer_observations: true,
        query_timestamp: "2026-12-02T09:00",
        temporal_window: { start: "2026-12-01T00:00", end: "2026-12-02T23:59" },
        tags: ["source:conversation"],
        tags_match: "all",
      });

      // 4. Reflect with plugin prompt replication (default) AND raw mode
      const reflectPluginRes = await fetch(`${base}/api/workbench/memory/reflect`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          environmentId: "env-local",
          bankId: "coding-agent::t3-scratch",
          query: "重构匹配记忆接入 Hindsight",
          usePluginPrompt: true,
          budget: "low",
          maxTokens: 4096,
          factTypes: ["observation", "world"],
          includeFacts: true,
          includeToolCalls: true,
          excludeMentalModels: false,
          excludeMentalModelIds: ["mm-skip"],
        }),
      });
      assert.equal(reflectPluginRes.status, 200);
      const reflectJson = (await reflectPluginRes.json()) as {
        reflectId: string;
        usedPluginPrompt: boolean;
        text: string;
        basedOn: { memories: unknown[]; mentalModels: unknown[]; directives: unknown[] };
        toolCalls: unknown[];
        usage: { totalTokens: number } | null;
      };
      assert.equal(reflectJson.usedPluginPrompt, true);
      assert.equal(reflectJson.basedOn.memories.length, 1);
      assert.equal(reflectJson.basedOn.mentalModels.length, 1);
      assert.equal(reflectJson.basedOn.directives.length, 1);
      assert.equal(reflectJson.toolCalls.length, 1);
      assert.equal(reflectJson.usage?.totalTokens, 1380);

      const upstreamReflectPlugin = recorded.find((r) => r.url.endsWith("/reflect"));
      assert.ok(upstreamReflectPlugin);
      const upstreamReflectBody = upstreamReflectPlugin.body as {
        query: string;
        include: unknown;
      };
      assert.equal(
        upstreamReflectBody.query,
        buildPluginReflectQuery("重构匹配记忆接入 Hindsight"),
      );
      assert.deepEqual(upstreamReflectBody.include, { facts: {}, tool_calls: {} });

      // Reflect raw mode (usePluginPrompt: false)
      const reflectRawRes = await fetch(`${base}/api/workbench/memory/reflect`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          environmentId: "env-local",
          bankId: "coding-agent::t3-scratch",
          query: "直接提问原句",
          usePluginPrompt: false,
          budget: "mid",
        }),
      });
      assert.equal(reflectRawRes.status, 200);
      const reflectCalls = recorded.filter((r) => r.url.endsWith("/reflect"));
      assert.ok(reflectCalls[1]);
      assert.equal((reflectCalls[1].body as { query: string }).query, "直接提问原句");

      // Reflect upstream error fails loudly without silent fallback
      forceReflectError = true;
      const reflectErrRes = await fetch(`${base}/api/workbench/memory/reflect`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          environmentId: "env-local",
          bankId: "coding-agent::t3-scratch",
          query: "触发失败",
        }),
      });
      assert.equal(reflectErrRes.status, 502);
      forceReflectError = false;

      // 5. Expand mentions with >8 items (10 recalled memories + 1 uncached live memory + 1 reflect + 1 mental model + 1 directive)
      const mentionRefs = [
        ...Array.from({ length: 10 }, (_, idx) => ({
          kind: "memory" as const,
          bankId: "coding-agent::t3-scratch",
          id: `mem-${idx + 1}`,
        })),
        { kind: "memory" as const, bankId: "coding-agent::t3-scratch", id: "uncached-mem-99" },
        {
          kind: "reflect" as const,
          bankId: "coding-agent::t3-scratch",
          reflectId: reflectJson.reflectId,
        },
        { kind: "mental_model" as const, bankId: "coding-agent::t3-scratch", id: "mm-1" },
        { kind: "directive" as const, bankId: "coding-agent::t3-scratch", id: "dir-1" },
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
      assert.equal(expandJson.blocks[0]?.filename, "hindsight-memory-context.txt");
      const expandedText = expandJson.blocks[0]?.text ?? "";
      assert.ok(expandedText.startsWith("<hindsight_memory>"));
      assert.ok(expandedText.endsWith("</hindsight_memory>"));
      assert.ok(expandedText.includes("记忆条目 #10"));
      assert.ok(expandedText.includes("未命中本地缓存时从 Hindsight 拉回的记忆"));
      assert.ok(expandedText.includes("Reflect 反思"));
      assert.ok(expandedText.includes("架构总览"));
      assert.ok(expandedText.includes("保持简洁直接"));
      assert.ok(!expandedText.includes("不要再调用记忆搜索工具"));

      // 6. Optimize prompt with >8 items + reflect conclusion; verify no "don't search memory" instruction
      const optimizeRes = await fetch(`${base}/api/workbench/memory/optimize`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          environmentId: "env-local",
          prompt: "重构记忆模块",
          items: mentionRefs,
        }),
      });
      assert.equal(optimizeRes.status, 200);
      const optimizeJson = (await optimizeRes.json()) as {
        optimizedPrompt: string;
        notes: string | null;
      };
      assert.ok(optimizeJson.optimizedPrompt.includes("Hindsight"));
      assert.equal(modelCalls.length, 1);
      assert.ok(!modelCalls[0]!.systemInstruction.includes("无需再调用记忆工具"));
      assert.ok(modelCalls[0]!.prompt.includes("记忆条目 #10"));
      assert.ok(modelCalls[0]!.prompt.includes("Reflect 反思"));
    } finally {
      await sidecar.close();
      await hindsightListener.close();
      await logger.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
