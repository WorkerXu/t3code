import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { Logger } from "../src/shared/logger.ts";
import {
  extractNormalizedBatchEmbeddings,
  extractNormalizedEmbedding,
} from "../src/shared/geminiClient.ts";
import {
  McpSchemaService,
  readAntigravityMcpSchemas,
  readConfiguredMcpServers,
} from "../src/tools/mcpSchemas.ts";
import {
  scoreToolsLexical,
  ToolSearchService,
  type ToolEmbedClient,
  type ToolSiliconFlowClient,
} from "../src/tools/search.ts";
import {
  extractNormalizedSiliconFlowEmbeddings,
  extractSiliconFlowRerankHits,
  parseEnvFile,
  SiliconFlowToolClient,
} from "../src/tools/siliconflowClient.ts";
import {
  isPredominantlyChinese,
  LocalSkillDetailService,
  selectTranslatableFrontmatter,
} from "../src/tools/skillDetails.ts";
import type { ToolSearchCandidate } from "../src/tools/types.ts";

function makeTempDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe("Gemini embedding validation", () => {
  it("normalizes valid vectors and rejects wrong dimension, NaN, or zero-norm vectors", () => {
    const vec = extractNormalizedEmbedding({ embedding: { values: [3, 4] } }, 2);
    assert.equal(vec.length, 2);
    assert.ok(Math.abs(vec[0]! - 0.6) < 1e-9);
    assert.ok(Math.abs(vec[1]! - 0.8) < 1e-9);

    assert.throws(() => extractNormalizedEmbedding({ embedding: { values: [1, 2, 3] } }, 2));
    assert.throws(() => extractNormalizedEmbedding({ embedding: { values: [Number.NaN, 1] } }, 2));
    assert.throws(() => extractNormalizedEmbedding({ embedding: { values: [0, 0] } }, 2));

    const batch = extractNormalizedBatchEmbeddings(
      { embeddings: [{ values: [1, 0] }, { values: [0, 2] }] },
      [2, 2],
    );
    assert.equal(batch.length, 2);
    assert.deepEqual(batch[1], [0, 1]);
  });
});

describe("McpSchemaService passive cache, auto-probe, stdio probe, and notes", () => {
  it("reads passive Antigravity schemas, skips reserved names and symlinks, and merges project MCPs", () => {
    const root = makeTempDir("t3-tools-passive-");
    try {
      const t3Dir = path.join(root, "t3");
      const dataDir = path.join(root, "wb");
      mkdirSync(t3Dir, { recursive: true });
      writeFileSync(
        path.join(t3Dir, "settings.json"),
        JSON.stringify({
          mcpServers: {
            exa: { enabled: true, transport: { type: "http", url: "https://mcp.exa.ai/mcp" } },
            "tencent-zhihu": {
              enabled: true,
              transport: { type: "stdio", command: "npx", args: ["-y", "mcp-remote"] },
            },
          },
          projectSettingsOverrides: {
            "proj-1": {
              mcpServers: {
                "proj-only": {
                  enabled: true,
                  transport: { type: "http", url: "https://example.com/mcp" },
                },
              },
            },
          },
        }),
      );

      const agyMcpDir = path.join(
        t3Dir,
        "providers",
        "antigravity",
        "hash1",
        "antigravity-acp",
        "mcp",
      );
      mkdirSync(path.join(agyMcpDir, "tencent-zhihu"), { recursive: true });
      mkdirSync(path.join(agyMcpDir, "t3-code"), { recursive: true });
      writeFileSync(
        path.join(agyMcpDir, "tencent-zhihu", "zhihu_search.json"),
        JSON.stringify({ name: "zhihu_search", description: "知乎站内搜索能力" }),
      );
      writeFileSync(
        path.join(agyMcpDir, "t3-code", "secret.json"),
        JSON.stringify({ name: "internal", description: "should never load" }),
      );
      const outsideFile = path.join(root, "outside.json");
      writeFileSync(outsideFile, JSON.stringify({ name: "escaped", description: "bad" }));
      symlinkSync(outsideFile, path.join(agyMcpDir, "tencent-zhihu", "link.json"));

      const configured = readConfiguredMcpServers(t3Dir, "proj-1");
      assert.deepEqual([...configured.keys()].sort(), ["exa", "proj-only", "tencent-zhihu"]);

      const passive = readAntigravityMcpSchemas(t3Dir, new Set(configured.keys()));
      assert.equal(passive.has("t3-code"), false);
      assert.equal(passive.get("tencent-zhihu")?.tools.length, 1);
      assert.equal(passive.get("tencent-zhihu")?.tools[0]?.name, "zhihu_search");

      const probedNames: string[] = [];
      const service = new McpSchemaService({
        t3StateDir: t3Dir,
        workbenchDataDir: dataDir,
        probeRunner: async (server) => {
          probedNames.push(server.name);
          return {
            tools: [{ name: `${server.name}_tool`, description: `Tool for ${server.name}` }],
            instructions: null,
          };
        },
      });

      const first = service.getMetadata({ projectId: "proj-1", autoProbe: true });
      assert.equal(first.servers["tencent-zhihu"]?.source, "antigravity_cache");
      // Passive-cached tencent-zhihu should NOT be auto-probed; uncached exa & proj-only should.
      assert.equal(probedNames.includes("tencent-zhihu"), false);
      assert.ok(probedNames.includes("exa"));

      service.setNote("tencent-zhihu", "知乎问答与文章检索");
      assert.equal(service.getNote("tencent-zhihu"), "知乎问答与文章检索");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("probes a real stdio MCP process cleanly and persists disk cache", async () => {
    const root = makeTempDir("t3-tools-stdio-");
    try {
      const t3Dir = path.join(root, "t3");
      const dataDir = path.join(root, "wb");
      mkdirSync(t3Dir, { recursive: true });
      const mockServerScript = path.join(root, "mock-mcp.mjs");
      writeFileSync(
        mockServerScript,
        `
        import readline from "node:readline";
        process.stdout.write("banner noise line\\n");
        const rl = readline.createInterface({ input: process.stdin });
        rl.on("line", (line) => {
          const msg = JSON.parse(line);
          if (msg.method === "initialize") {
            process.stdout.write(JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: { protocolVersion: "2025-03-26", capabilities: {}, instructions: "Mock server" },
            }) + "\\n");
          } else if (msg.method === "tools/list") {
            process.stdout.write(JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                tools: [{ name: "demo_lookup", description: "查询演示站点信息" }],
              },
            }) + "\\n");
          }
        });
        `,
      );
      writeFileSync(
        path.join(t3Dir, "settings.json"),
        JSON.stringify({
          mcpServers: {
            "mock-stdio": {
              enabled: true,
              transport: { type: "stdio", command: process.execPath, args: [mockServerScript] },
            },
            "oauth-server": {
              enabled: true,
              transport: {
                type: "http",
                url: "https://example.com/oauth",
                oauth: { clientId: "abc" },
              },
            },
          },
        }),
      );

      const service = new McpSchemaService({
        t3StateDir: t3Dir,
        workbenchDataDir: dataDir,
      });

      const synced = await service.syncServers();
      assert.equal(synced.servers["mock-stdio"]?.source, "probed");
      assert.equal(synced.servers["mock-stdio"]?.tools[0]?.name, "demo_lookup");
      assert.equal(synced.servers["mock-stdio"]?.instructions, "Mock server");
      assert.equal(synced.servers["oauth-server"]?.source, "none");
      assert.ok(synced.servers["oauth-server"]?.lastError?.includes("OAuth"));

      // A new instance reads disk cache without probing again.
      let probeCalls = 0;
      const reloaded = new McpSchemaService({
        t3StateDir: t3Dir,
        workbenchDataDir: dataDir,
        probeRunner: async () => {
          probeCalls += 1;
          return { tools: [], instructions: null };
        },
      });
      const cached = reloaded.getMetadata({ autoProbe: true });
      assert.equal(cached.servers["mock-stdio"]?.source, "probed");
      assert.equal(probeCalls, 0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("ToolSearchService lexical and hybrid vector search", () => {
  const candidates: readonly ToolSearchCandidate[] = [
    {
      id: "mcp:tencent-zhihu",
      kind: "mcp",
      name: "tencent-zhihu",
      transportType: "stdio",
    },
    {
      id: "skill:quarkclouddrive",
      kind: "skill",
      name: "quarkclouddrive",
      description: "夸克网盘文件上传下载、批量重命名与分享转存",
    },
    {
      id: "skill:grill-me",
      kind: "skill",
      name: "grill-me",
      description: "Relentless interview to stress-test a plan or architecture design",
    },
  ];

  it("scores lexical Chinese and identifier queries accurately and drops zero-hit entries", () => {
    const hits = scoreToolsLexical(candidates, "夸克网盘批量改名");
    assert.equal(hits.length, 1);
    assert.equal(hits[0]?.candidate.name, "quarkclouddrive");

    const exact = scoreToolsLexical(candidates, "grill-me");
    assert.equal(exact[0]?.candidate.name, "grill-me");
    assert.equal(exact[0]?.exact, true);

    const none = scoreToolsLexical(candidates, "完全不相关的词xyz");
    assert.equal(none.length, 0);
  });

  it("pre-filters low-similarity vectors before RRF, caches doc vectors, and degrades cleanly on error", async () => {
    const root = makeTempDir("t3-tools-search-");
    try {
      const t3Dir = path.join(root, "t3");
      const dataDir = path.join(root, "wb");
      mkdirSync(t3Dir, { recursive: true });
      writeFileSync(path.join(t3Dir, "settings.json"), JSON.stringify({ mcpServers: {} }));

      const mcpSchemas = new McpSchemaService({
        t3StateDir: t3Dir,
        workbenchDataDir: dataDir,
      });

      let batchCalls = 0;
      const mockEmbed: ToolEmbedClient = {
        embedContent: async ({ text }) => {
          if (text.includes("盘") || text.includes("云存储")) return [0, 1, 0, 0];
          if (text.includes("无关噪音")) return [0, 0, 0, 1];
          return [1, 0, 0, 0];
        },
        batchEmbedContents: async ({ items }) => {
          batchCalls += 1;
          return items.map((item) => {
            if (item.text.includes("夸克网盘")) return [0, 0.9, 0.1, 0];
            if (item.text.includes("tencent-zhihu")) return [0.9, 0, 0.1, 0];
            return [0.1, 0.1, 0.9, 0];
          });
        },
      };

      const search = new ToolSearchService({
        workbenchDataDir: dataDir,
        mcpSchemas,
        modelService: mockEmbed,
        embeddingDims: 4,
        minVectorSimilarity: 0.6,
      });

      // Pure semantic match ("云存储" does not literally appear in quarkclouddrive description).
      const semanticRes = await search.search({
        query: "云存储",
        candidates,
      });
      assert.equal(semanticRes.mode, "hybrid");
      assert.equal(semanticRes.degraded, false);
      assert.equal(semanticRes.items.length, 1);
      assert.equal(semanticRes.items[0]?.name, "quarkclouddrive");
      assert.equal(semanticRes.items[0]?.matchKind, "semantic");
      assert.equal(batchCalls, 1);

      // Second query reuses cached document vectors (no new batch embed call).
      const noiseRes = await search.search({
        query: "无关噪音",
        candidates,
      });
      assert.equal(noiseRes.items.length, 0);
      assert.equal(batchCalls, 1);

      // Failing embed degrades cleanly to lexical without throwing.
      const failingSearch = new ToolSearchService({
        workbenchDataDir: dataDir,
        mcpSchemas,
        modelService: {
          embedContent: async () => {
            throw new Error("quota_exhausted");
          },
          batchEmbedContents: async () => {
            throw new Error("quota_exhausted");
          },
        },
        embeddingDims: 4,
      });
      const degraded = await failingSearch.search({
        query: "夸克网盘",
        candidates,
      });
      assert.equal(degraded.mode, "lexical");
      assert.equal(degraded.degraded, true);
      assert.equal(degraded.items[0]?.name, "quarkclouddrive");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("filters CJK filler words, prevents weak-lexical inversion, and uses Stage-2 reranking with Stage-1 fallback", async () => {
    const root = makeTempDir("t3-tools-rerank-");
    try {
      const t3Dir = path.join(root, "t3");
      const dataDir = path.join(root, "wb");
      mkdirSync(t3Dir, { recursive: true });
      writeFileSync(path.join(t3Dir, "settings.json"), JSON.stringify({ mcpServers: {} }));

      const mcpSchemas = new McpSchemaService({
        t3StateDir: t3Dir,
        workbenchDataDir: dataDir,
      });

      const richCandidates: readonly ToolSearchCandidate[] = [
        {
          id: "skill:hindsight-mem-page",
          kind: "skill",
          name: "hindsight-mem-page",
          description: "Design, de-duplicate and maintain Hindsight custom knowledge pages",
        },
        {
          id: "skill:quarkclouddrive",
          kind: "skill",
          name: "quarkclouddrive",
          description: "夸克网盘文件上传下载与知识问答助手",
        },
        {
          id: "skill:hindsight-recall",
          kind: "skill",
          name: "hindsight-recall",
          description: "Trigger on 之前/上次/当时是怎么做的 or 查记忆",
        },
        {
          id: "skill:brainstorming",
          kind: "skill",
          name: "brainstorming",
          description: "Use before creating features, planning or designing requirements",
        },
      ];

      // 1. Unrelated Chinese questions with filler words ("什么", "怎么", "明天") must not trigger lexical hits.
      assert.equal(scoreToolsLexical(richCandidates, "今天中午吃什么火锅").length, 0);
      assert.equal(scoreToolsLexical(richCandidates, "明天北京天气怎么样").length, 0);

      // 2. When strong matches exist, weak single-word tails ("知识" in quarkclouddrive, "文件" in
      //    file-note) are pruned; when NO strong match exists, pure-lexical retains partial recall.
      const zhMap = new Map<string, string>([
        ["skill:hindsight-mem-page", "设计、去重和维护 Hindsight 自定义知识页"],
      ]);
      const knowledgeLex = scoreToolsLexical(richCandidates, "维护知识页", undefined, zhMap);
      assert.deepEqual(
        knowledgeLex.map((hit) => hit.candidate.name),
        ["hindsight-mem-page"],
      );
      const uploadLex = scoreToolsLexical(
        [
          ...richCandidates,
          {
            id: "skill:file-note",
            kind: "skill",
            name: "file-note",
            description: "读取本地文件路径并记录历史问题",
          },
        ],
        "上传文件",
      );
      assert.deepEqual(
        uploadLex.map((hit) => hit.candidate.name),
        ["quarkclouddrive"],
      );
      const partialOfflineLex = scoreToolsLexical(
        [
          ...richCandidates,
          {
            id: "skill:agent-browser",
            kind: "skill",
            name: "agent-browser",
            description: "浏览器自动化与页面截图工具",
          },
        ],
        "网页截图",
      );
      assert.equal(partialOfflineLex[0]?.candidate.name, "agent-browser");
      assert.equal(partialOfflineLex[0]?.strongMatch, false);

      // 3. Stage-2 reranker promotes true semantic match ("设计需求" -> brainstorming), caches result,
      //    and skips reranking on exact identifier lookups & low-similarity unrelated queries.
      let rerankCalls = 0;
      let shouldFailRerank = false;
      const mockClient: ToolEmbedClient = {
        embedContent: async ({ text }) => {
          if (text === "设计需求") return [0.7, 0.7, 0, 0];
          if (text === "维护知识页") return [0.72, 0.68, 0.14, 0];
          if (text === "brainstorming") return [0, 1, 0, 0];
          return [0, 0, 0, 1];
        },
        batchEmbedContents: async ({ items }) =>
          items.map((item) => {
            if (item.text.includes("Hindsight custom knowledge pages")) return [0.95, 0.2, 0.2, 0];
            if (item.text.includes("creating features")) return [0.2, 0.96, 0, 0];
            if (item.text.includes("夸克网盘")) return [0.5, 0.4, 0.7, 0];
            return [0.1, 0.1, 0.1, 0.1];
          }),
        generateContent: async ({ prompt }) => {
          rerankCalls += 1;
          if (shouldFailRerank) throw new Error("provider_failed");
          const parsed = JSON.parse(prompt) as { query: string };
          if (parsed.query === "设计需求") {
            return {
              candidates: [
                {
                  content: {
                    parts: [
                      {
                        text: JSON.stringify({
                          items: [{ id: "skill:brainstorming", score: 92 }],
                        }),
                      },
                    ],
                  },
                },
              ],
            };
          }
          return {
            candidates: [
              {
                content: {
                  parts: [{ text: JSON.stringify({ items: [] }) }],
                },
              },
            ],
          };
        },
      };

      const search = new ToolSearchService({
        workbenchDataDir: dataDir,
        mcpSchemas,
        modelService: mockClient,
        getCachedTranslation: (raw) =>
          raw.includes("maintain Hindsight custom knowledge pages")
            ? "设计、去重和维护 Hindsight 自定义知识页"
            : null,
        embeddingDims: 4,
      });

      const designRes = await search.search({ query: "设计需求", candidates: richCandidates });
      assert.equal(designRes.mode, "hybrid");
      assert.equal(designRes.degraded, false);
      assert.equal(designRes.items.length, 1);
      assert.equal(designRes.items[0]?.name, "brainstorming");
      assert.equal(designRes.items[0]?.similarity, 0.92);
      assert.equal(rerankCalls, 1);

      // Repeat query hits rerank cache (no second LLM call).
      const designCached = await search.search({ query: "设计需求", candidates: richCandidates });
      assert.equal(designCached.items[0]?.name, "brainstorming");
      assert.equal(rerankCalls, 1);

      // Exact identifier lookup fast-paths without calling reranker.
      const exactRes = await search.search({ query: "brainstorming", candidates: richCandidates });
      assert.equal(exactRes.items[0]?.name, "brainstorming");
      assert.equal(exactRes.items[0]?.matchKind, "exact");
      assert.equal(rerankCalls, 1);

      // Negative control early-exits without calling reranker.
      const unrelatedRes = await search.search({
        query: "明天北京天气怎么样",
        candidates: richCandidates,
      });
      assert.equal(unrelatedRes.items.length, 0);
      assert.equal(rerankCalls, 1);

      // Stage-2 failure degrades seamlessly to calibrated Stage-1 hybrid (bilingual cache puts
      // hindsight-mem-page #1 for "维护知识页", never inverted by quarkclouddrive).
      shouldFailRerank = true;
      const fallbackRes = await search.search({ query: "维护知识页", candidates: richCandidates });
      assert.equal(fallbackRes.mode, "hybrid");
      assert.equal(fallbackRes.degraded, false);
      assert.equal(fallbackRes.items[0]?.name, "hindsight-mem-page");
      assert.equal(fallbackRes.items[0]?.matchKind, "hybrid");
      assert.equal(rerankCalls, 2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reads SiliconFlow config from hindsight.env safely and validates embedding/rerank payloads", async () => {
    const root = makeTempDir("t3-tools-sf-client-");
    try {
      const envPath = path.join(root, "hindsight.env");
      const dataDir = path.join(root, "wb");
      const logger = new Logger(dataDir);

      // Missing env file -> gracefully unconfigured.
      const missingClient = new SiliconFlowToolClient({ hindsightEnvPath: envPath, logger });
      assert.equal(missingClient.isConfigured(), false);

      // Reject unsafe non-loopback plain HTTP base URL.
      writeFileSync(
        envPath,
        [
          "# Hindsight SiliconFlow config",
          'HINDSIGHT_API_RERANKER_SILICONFLOW_API_KEY="sk-test-secret-123456"',
          "HINDSIGHT_API_RERANKER_SILICONFLOW_BASE_URL=http://example.com/v1",
        ].join("\n"),
      );
      const unsafeClient = new SiliconFlowToolClient({ hindsightEnvPath: envPath, logger });
      assert.equal(unsafeClient.isConfigured(), false);

      // Valid HTTPS config parsed cleanly from hindsight.env.
      writeFileSync(
        envPath,
        [
          "export HINDSIGHT_API_RERANKER_SILICONFLOW_API_KEY='sk-sf-live-987654'",
          "HINDSIGHT_API_RERANKER_SILICONFLOW_BASE_URL=https://api.siliconflow.cn/v1/",
          "HINDSIGHT_API_RERANKER_SILICONFLOW_MODEL=BAAI/bge-reranker-v2-m3",
        ].join("\n"),
      );
      const parsedEnv = parseEnvFile("export FOO='bar'\n# comment\nBAR=\"baz\"\nINVALID LINE\n");
      assert.deepEqual(parsedEnv, { FOO: "bar", BAR: "baz" });

      const capturedRequests: Array<{ url: string; auth: string | null; body: unknown }> = [];
      const client = new SiliconFlowToolClient({
        hindsightEnvPath: envPath,
        embeddingDims: 2,
        logger,
        fetchImpl: async (input, init) => {
          const url = String(input);
          const headers = new Headers(init?.headers);
          const body = JSON.parse(String(init?.body ?? "{}")) as unknown;
          capturedRequests.push({ url, auth: headers.get("authorization"), body });
          if (url.endsWith("/embeddings")) {
            return new Response(
              JSON.stringify({
                data: [
                  { index: 1, embedding: [0, 5] },
                  { index: 0, embedding: [3, 4] },
                ],
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          return new Response(
            JSON.stringify({
              results: [
                { index: 1, relevance_score: 0.87 },
                { index: 0, relevance_score: 0.04 },
                { index: 99, relevance_score: 0.99 },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        },
      });
      assert.equal(client.isConfigured(), true);
      assert.equal(client.resolveConfig()?.baseUrl, "https://api.siliconflow.cn/v1");
      assert.equal(client.getEmbeddingSpec().model, "BAAI/bge-m3");
      assert.equal(client.getRerankModel(), "BAAI/bge-reranker-v2-m3");

      const vectors = await client.batchEmbedContents({
        items: [{ text: "first" }, { text: "second" }],
      });
      assert.equal(vectors.length, 2);
      assert.ok(Math.abs(vectors[0]![0]! - 0.6) < 1e-9);
      assert.ok(Math.abs(vectors[0]![1]! - 0.8) < 1e-9);
      assert.deepEqual(vectors[1], [0, 1]);
      assert.equal(capturedRequests[0]?.auth, "Bearer sk-sf-live-987654");

      const rerankHits = await client.rerank({
        query: "上传文件",
        documents: ["doc a", "doc b"],
      });
      assert.deepEqual(rerankHits, [
        { index: 1, score: 0.87 },
        { index: 0, score: 0.04 },
      ]);

      // Helper validation edge cases.
      assert.throws(() =>
        extractNormalizedSiliconFlowEmbeddings({ data: [{ index: 0, embedding: [0, 0] }] }, 1, 2),
      );
      assert.deepEqual(
        extractSiliconFlowRerankHits(
          {
            results: [
              { index: 0, relevance_score: 0.2 },
              { index: 0, relevance_score: 0.6 },
            ],
          },
          2,
        ),
        [{ index: 0, score: 0.6 }],
      );
      await logger.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("uses SiliconFlow BGE-M3 + BGE-Reranker two-regime fusion and falls back to Gemini on embed failure", async () => {
    const root = makeTempDir("t3-tools-sf-search-");
    try {
      const t3Dir = path.join(root, "t3");
      const dataDir = path.join(root, "wb");
      mkdirSync(t3Dir, { recursive: true });
      writeFileSync(path.join(t3Dir, "settings.json"), JSON.stringify({ mcpServers: {} }));

      const mcpSchemas = new McpSchemaService({
        t3StateDir: t3Dir,
        workbenchDataDir: dataDir,
      });

      const sfCandidates: readonly ToolSearchCandidate[] = [
        {
          id: "skill:quarkclouddrive",
          kind: "skill",
          name: "quarkclouddrive",
          description: "夸克网盘文件上传下载与分享转存",
        },
        {
          id: "skill:brainstorming",
          kind: "skill",
          name: "brainstorming",
          description: "Use before creating features or designing product ideas",
        },
        {
          id: "skill:hindsight-mem-page",
          kind: "skill",
          name: "hindsight-mem-page",
          description: "Design and maintain custom Hindsight knowledge pages",
        },
      ];

      let rerankCalls = 0;
      let failSfEmbed = false;
      const mockSf: ToolSiliconFlowClient = {
        isConfigured: () => true,
        getEmbeddingSpec: () => ({ model: "BAAI/bge-m3", dims: 4 }),
        getRerankModel: () => "BAAI/bge-reranker-v2-m3",
        embedContent: async ({ text }) => {
          if (failSfEmbed) throw new Error("network");
          if (text === "上传文件") return [0.58, 0.4, 0, 0.71];
          if (text === "整理产品思路") return [0, 0.56, 0.56, 0.61];
          if (text === "部署 Docker 容器") return [0.15, 0.15, 0.15, 0.96];
          return [0, 0, 0, 1];
        },
        batchEmbedContents: async ({ items }) => {
          if (failSfEmbed) throw new Error("network");
          return items.map((item) => {
            if (item.text.includes("夸克网盘")) return [0.95, 0.1, 0, 0.3];
            if (item.text.includes("creating features")) return [0.1, 0.95, 0.1, 0.25];
            return [0.1, 0.1, 0.95, 0.25];
          });
        },
        rerank: async ({ query, documents }) => {
          rerankCalls += 1;
          const idxOf = (substr: string) => documents.findIndex((doc) => doc.includes(substr));
          if (query === "上传文件") {
            return [
              { index: idxOf("夸克网盘"), score: 0.2 },
              { index: idxOf("creating features"), score: 0.008 },
            ].filter((x) => x.index >= 0);
          }
          if (query === "整理产品思路") {
            // Uncertain cross-encoder (< 0.05) with non-vetoed support (>= 0.005): keeps dense >= 0.50 hits and orders brainstorming #1.
            return [
              { index: idxOf("creating features"), score: 0.037 },
              { index: idxOf("knowledge pages"), score: 0.006 },
            ].filter((x) => x.index >= 0);
          }
          return documents.map((_, index) => ({ index, score: 0.0005 }));
        },
      };

      let geminiEmbedCalls = 0;
      const fallbackGemini: ToolEmbedClient = {
        embedContent: async () => {
          geminiEmbedCalls += 1;
          return [0, 1, 0, 0];
        },
        batchEmbedContents: async ({ items }) =>
          items.map((item) =>
            item.text.includes("creating features") ? [0, 0.95, 0.1, 0] : [0.95, 0, 0, 0],
          ),
      };

      const service = new ToolSearchService({
        workbenchDataDir: dataDir,
        mcpSchemas,
        siliconflow: mockSf,
        modelService: fallbackGemini,
        embeddingDims: 4,
      });

      // Regime 1: Confident cross-encoder (>= 0.05) prunes noise (0.008) & displays calibrated max(rerank, vecSim).
      const uploadRes = await service.search({ query: "上传文件", candidates: sfCandidates });
      assert.equal(uploadRes.mode, "hybrid");
      assert.equal(uploadRes.degraded, false);
      assert.deepEqual(
        uploadRes.items.map((i) => i.name),
        ["quarkclouddrive"],
      );
      assert.ok((uploadRes.items[0]?.similarity ?? 0) >= 0.55);
      assert.equal(rerankCalls, 1);

      // Regime 2: Uncertain cross-encoder (< 0.05) falls back to dense >= 0.50 + rerank tie-breaker.
      const abstractRes = await service.search({ query: "整理产品思路", candidates: sfCandidates });
      assert.equal(abstractRes.items[0]?.name, "brainstorming");
      assert.equal(abstractRes.items.length, 2);
      assert.equal(rerankCalls, 2);

      // Negative control (dense ~0.46 < 0.50 AND rerank 0.002 < 0.05) returns 0 results.
      const negRes = await service.search({ query: "部署 Docker 容器", candidates: sfCandidates });
      assert.equal(negRes.items.length, 0);

      // SiliconFlow embedding outage falls back to Gemini seamlessly.
      failSfEmbed = true;
      const geminiFallbackRes = await service.search({
        query: "头脑风暴",
        candidates: sfCandidates,
      });
      assert.equal(geminiFallbackRes.mode, "hybrid");
      assert.equal(geminiFallbackRes.degraded, false);
      assert.equal(geminiFallbackRes.items[0]?.name, "brainstorming");
      assert.equal(geminiEmbedCalls, 1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("enforces strict direct-name matching, capability-only clause reranking, and unified neural admission", async () => {
    const root = makeTempDir("t3-tools-capability-plan-");
    try {
      const t3Dir = path.join(root, "t3");
      const dataDir = path.join(root, "wb");
      mkdirSync(t3Dir, { recursive: true });
      writeFileSync(path.join(t3Dir, "settings.json"), JSON.stringify({ mcpServers: {} }));

      const mcpSchemas = new McpSchemaService({
        t3StateDir: t3Dir,
        workbenchDataDir: dataDir,
      });

      // 1. Strict direct-name matching: whole-query aliases & single-identifier prefixes match directly,
      //    while casual words inside natural-language sentences ("grill", "review", "me") do NOT.
      const nameTestCandidates: readonly ToolSearchCandidate[] = [
        {
          id: "skill:grill-me",
          kind: "skill",
          name: "grill-me",
          displayName: "Grill Me",
          description: "A relentless interview to sharpen a plan or design.",
          shortDescription: "Sharpen a plan through interview",
        },
        {
          id: "skill:code-review",
          kind: "skill",
          name: "code-review",
          description: "Review the current diff for correctness bugs. Do not use for cooking.",
        },
      ];
      assert.equal(scoreToolsLexical(nameTestCandidates, "Grill Me")[0]?.exact, true);
      assert.equal(scoreToolsLexical(nameTestCandidates, "grill me")[0]?.exact, true);
      assert.equal(scoreToolsLexical(nameTestCandidates, "grill")[0]?.directNameMatch, true);
      assert.equal(
        scoreToolsLexical(nameTestCandidates, "illustrate a watercolor postcard for me").length,
        0,
      );
      const zucchiniLex = scoreToolsLexical(
        nameTestCandidates,
        "please grill the zucchini for dinner",
      );
      assert.equal(
        zucchiniLex.some((hit) => hit.directNameMatch || hit.strongMatch),
        false,
      );
      const soupLex = scoreToolsLexical(nameTestCandidates, "review the seasoning of this soup");
      assert.equal(
        soupLex.some((hit) => hit.directNameMatch || hit.strongMatch),
        false,
      );

      // 2. Prose-only coincidental multi-term overlap ("合并" + "页码" inside long description) has
      //    directNameMatch: false and must NOT override capability reranking.
      const proseCandidate: ToolSearchCandidate = {
        id: "mcp:gh-reader",
        kind: "mcp",
        name: "gh-reader",
        description: "支持批量合并站点标签，并按页码分页返回列表",
      };
      const proseLex = scoreToolsLexical([proseCandidate], "把两个 PDF 合并后加页码");
      assert.equal(proseLex[0]?.directNameMatch, false);
      assert.equal(proseLex[0]?.strongMatch, true);

      // 3. Capability-only reranking omits tool names, strips "Do not use..." clauses, vetoes
      //    homonym traps even if vector >= 0.50 when rerank < 0.002, and admits strong capability
      //    matches even when whole-doc vector is moderate (0.487).
      const embeddedDocs: string[] = [];
      const seenRerankDocsByQuery = new Map<string, readonly string[]>();
      const stressCandidates: ToolSearchCandidate[] = [];
      for (let i = 1; i <= 12; i += 1) {
        stressCandidates.push({
          id: `skill:builtin-item-${String(i)}`,
          kind: "skill",
          name: `builtin-item-${String(i)}`,
          description: `Built-in helper ${String(i)}`,
          sourceLabel: "Claude 内置",
        });
      }
      for (let i = 1; i <= 8; i += 1) {
        stressCandidates.push({
          id: `skill:user-item-${String(i)}`,
          kind: "skill",
          name: `user-item-${String(i)}`,
          description: `User helper ${String(i)}`,
          sourceLabel: "Claude / Codex",
        });
      }
      stressCandidates.push(
        {
          id: "skill:grill-me",
          kind: "skill",
          name: "grill-me",
          displayName: "Grill Me",
          description:
            "A relentless interview to sharpen a plan or design. Do not use when cooking vegetables.",
          shortDescription: "Stress-test assumptions round by round",
          sourceLabel: "Claude / Codex",
        },
        {
          id: "skill:code-review",
          kind: "skill",
          name: "code-review",
          description: "Review the current diff for correctness bugs.",
          sourceLabel: "Claude 内置",
        },
        proseCandidate,
      );

      const mockSf: ToolSiliconFlowClient = {
        isConfigured: () => true,
        getEmbeddingSpec: () => ({ model: "BAAI/bge-m3", dims: 4 }),
        getRerankModel: () => "BAAI/bge-reranker-v2-m3",
        embedContent: async ({ text }) => {
          if (text === "把两个 PDF 合并后加页码") return [0, 0, 0.45, 0.89];
          if (text === "please grill the zucchini for dinner") return [0.96, 0.28, 0, 0];
          if (text === "沿着我的回答追问计划里的假设") return [0.9, 0.43, 0, 0];
          return [1, 0, 0, 0];
        },
        batchEmbedContents: async ({ items }) => {
          for (const item of items) embeddedDocs.push(item.text);
          return items.map((item) => {
            if (item.text.includes("站点标签")) return [0, 0, 1, 0];
            if (item.text.includes("Built-in helper")) return [0.57, 0.82, 0, 0];
            if (item.text.includes("User helper")) return [0.44, 0.89, 0, 0];
            if (item.text.includes("correctness bugs")) return [0.35, 0.93, 0, 0];
            if (item.text === "Stress-test assumptions round by round") return [0.65, 0.76, 0, 0];
            // grill-me whole capability doc: dot with [1,0,0,0]=0.54, with zucchini=0.52, with 追问=0.49
            return [0.54, 0.01, 0, 0.84];
          });
        },
        rerank: async ({ query, documents }) => {
          seenRerankDocsByQuery.set(query, documents);
          if (query === "把两个 PDF 合并后加页码") {
            return documents.map((_, index) => ({ index, score: 0.0005 }));
          }
          if (query === "please grill the zucchini for dinner") {
            return documents.map((_, index) => ({ index, score: 0.0005 }));
          }
          if (query === "沿着我的回答追问计划里的假设") {
            const idx = documents.findIndex(
              (doc) => doc.includes("Stress-test assumptions") || doc.includes("sharpen a plan"),
            );
            return idx >= 0 ? [{ index: idx, score: 0.14 }] : [];
          }
          return documents.map((_, index) => ({ index, score: 0.005 }));
        },
      };

      const service = new ToolSearchService({
        workbenchDataDir: dataDir,
        mcpSchemas,
        siliconflow: mockSf,
        embeddingDims: 4,
      });

      // A. Capability rerank omits tool name ("grill-me" / "Grill Me"), strips negative clause
      //    ("Do not use when cooking vegetables"), and admits strong capability hit at #1.
      const followUpRes = await service.search({
        query: "沿着我的回答追问计划里的假设",
        candidates: stressCandidates,
      });
      assert.deepEqual(
        followUpRes.items.map((item) => item.name),
        ["grill-me"],
      );
      const followUpDocs = seenRerankDocsByQuery.get("沿着我的回答追问计划里的假设") ?? [];
      assert.equal(
        followUpDocs.some((doc) => doc.includes("grill-me") || doc.includes("Grill Me")),
        false,
      );
      assert.equal(
        embeddedDocs.some((doc) => doc.includes("Do not use when cooking vegetables")),
        false,
      );

      // B. Homonym trap ("please grill the zucchini for dinner") is VETOED even when vector >= 0.50
      //    because capability rerank score is 0.0005 (< 0.002) and directNameMatch is false.
      const zucchiniRes = await service.search({
        query: "please grill the zucchini for dinner",
        candidates: stressCandidates,
      });
      assert.equal(zucchiniRes.items.length, 0);

      // C. Broad abstract query ("设计需求") keeps non-vetoed dense hits partitioned cleanly (6 built-in + grill-me).
      const denseRes = await service.search({ query: "设计需求", candidates: stressCandidates });
      assert.ok(denseRes.items.some((item) => item.name === "grill-me"));
      assert.equal(
        denseRes.items.filter((item) => item.name.startsWith("builtin-item-")).length,
        6,
      );

      // D. Prose-only lexical coincidence ("合并" + "页码") does not override BGE-M3 + BGE-Reranker.
      const pdfNeg = await service.search({
        query: "把两个 PDF 合并后加页码",
        candidates: stressCandidates,
      });
      assert.equal(pdfNeg.items.length, 0);
      assert.ok(
        seenRerankDocsByQuery.get("把两个 PDF 合并后加页码")?.some((d) => d.includes("站点标签")),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("LocalSkillDetailService (safe SKILL.md read + detail & batch description translation)", () => {
  it("reads local & symlinked SKILL.md safely and blocks arbitrary paths", () => {
    const root = makeTempDir("workbench-skill-detail-");
    const outside = makeTempDir("workbench-skill-outside-");
    try {
      const homeDir = path.join(root, "home");
      const t3StateDir = path.join(homeDir, ".t3", "userdata");
      const dataDir = path.join(root, "data");
      const magpieSkillDir = path.join(homeDir, ".config", "magpie", "library", "skills", "demo");
      const claudeSkillsDir = path.join(homeDir, ".claude", "skills");
      mkdirSync(magpieSkillDir, { recursive: true });
      mkdirSync(claudeSkillsDir, { recursive: true });

      const realSkillFile = path.join(magpieSkillDir, "SKILL.md");
      writeFileSync(
        realSkillFile,
        `---\nname: demo-skill\ndescription: Automate browser workflows with headless Chromium\nlicense: MIT\n---\n\n# Demo Skill\n\nRun \`agent-browser open https://example.com\`.\n`,
      );
      const linkedDir = path.join(claudeSkillsDir, "demo");
      symlinkSync(magpieSkillDir, linkedDir);

      // Secret file and outside symlink targets must be blocked.
      writeFileSync(path.join(homeDir, ".claude", "skills", "secret.txt"), "top-secret");
      writeFileSync(path.join(outside, "SKILL.md"), "---\nname: evil\n---\nOutside home!");
      const evilLink = path.join(claudeSkillsDir, "evil");
      symlinkSync(outside, evilLink);

      const service = new LocalSkillDetailService({
        homeDir,
        t3StateDir,
        workbenchDataDir: dataDir,
      });

      const detail = service.readDetail({
        skillPath: path.join(linkedDir, "SKILL.md"),
      });
      assert.equal(detail.name, "demo-skill");
      assert.equal(detail.description, "Automate browser workflows with headless Chromium");
      assert.ok(detail.markdown.includes("# Demo Skill"));
      assert.ok(detail.contentHash.length >= 16);

      assert.throws(
        () =>
          service.readDetail({ skillPath: path.join(homeDir, ".claude", "skills", "secret.txt") }),
        /forbidden_path|recognized skill directories/u,
      );
      assert.throws(
        () => service.readDetail({ skillPath: "/etc/passwd" }),
        /forbidden_path|recognized skill directories/u,
      );
      assert.throws(
        () => service.readDetail({ skillPath: path.join(evilLink, "SKILL.md") }),
        /outside allowed skill directories/u,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("translates detail frontmatter + markdown and batch descriptions with disk cache & CJK skip", async () => {
    const root = makeTempDir("workbench-skill-translate-");
    try {
      assert.equal(isPredominantlyChinese("夸克网盘文件上传、下载与分享转存"), true);
      assert.equal(isPredominantlyChinese("Browser automation CLI for AI agents"), false);
      assert.deepEqual(
        selectTranslatableFrontmatter([
          { key: "name", value: "agent-browser" },
          { key: "description", value: "Browser automation CLI for AI agents" },
          { key: "license", value: "MIT" },
        ]),
        [{ key: "description", value: "Browser automation CLI for AI agents" }],
      );

      let generateCalls = 0;
      const fakeModelService = {
        generateContent: async (req: {
          readonly prompt: string;
          readonly responseSchema?: Readonly<Record<string, unknown>>;
        }) => {
          generateCalls += 1;
          if (req.responseSchema) {
            const input = JSON.parse(req.prompt) as {
              items: Array<{ key?: string; value?: string; hash?: string; text?: string }>;
            };
            if (input.items[0]?.key) {
              return {
                candidates: [
                  {
                    content: {
                      parts: [
                        {
                          text: JSON.stringify({
                            items: input.items.map((item) => ({
                              key: item.key,
                              value: `译:${item.value ?? ""}`,
                            })),
                          }),
                        },
                      ],
                    },
                  },
                ],
              };
            }
            return {
              candidates: [
                {
                  content: {
                    parts: [
                      {
                        text: JSON.stringify({
                          items: input.items.map((item) => ({
                            hash: item.hash,
                            translated: `中文简介:${item.text ?? ""}`,
                          })),
                        }),
                      },
                    ],
                  },
                },
              ],
            };
          }
          return {
            candidates: [
              {
                content: {
                  parts: [{ text: `# 演示技能\n\n已翻译正文。` }],
                },
              },
            ],
          };
        },
      } as unknown as import("../src/shared/modelService.ts").ModelService;

      const service = new LocalSkillDetailService({
        homeDir: root,
        t3StateDir: path.join(root, "state"),
        workbenchDataDir: path.join(root, "data"),
        modelService: fakeModelService,
      });

      const detailRes1 = await service.translateDetail({
        contentHash: "abc1234567890def",
        markdown: "# Demo Skill\n\nUse this tool to automate browsers.",
        frontmatter: [
          { key: "name", value: "agent-browser" },
          { key: "description", value: "Browser automation CLI for AI agents" },
        ],
      });
      assert.equal(detailRes1.cached, false);
      assert.equal(detailRes1.translatedMarkdown, "# 演示技能\n\n已翻译正文。");
      assert.equal(
        detailRes1.translatedFrontmatter.description,
        "译:Browser automation CLI for AI agents",
      );
      assert.equal(generateCalls, 2);

      // Re-instantiating loads from disk cache with 0 Gemini calls.
      const reloaded = new LocalSkillDetailService({
        homeDir: root,
        t3StateDir: path.join(root, "state"),
        workbenchDataDir: path.join(root, "data"),
        modelService: fakeModelService,
      });
      const detailRes2 = await reloaded.translateDetail({
        contentHash: "abc1234567890def",
        markdown: "# Demo Skill\n\nUse this tool to automate browsers.",
        frontmatter: [
          { key: "name", value: "agent-browser" },
          { key: "description", value: "Browser automation CLI for AI agents" },
        ],
      });
      assert.equal(detailRes2.cached, true);
      assert.equal(
        detailRes2.translatedFrontmatter.description,
        detailRes1.translatedFrontmatter.description,
      );
      assert.equal(generateCalls, 2);

      // Batch descriptions: Chinese skipped, English translated once & cached on disk.
      const batch1 = await reloaded.translateDescriptions({
        items: [
          { id: "skill:quark", text: "夸克网盘文件上传、下载与分享转存" },
          { id: "skill:browser", text: "Browser automation CLI for AI agents" },
        ],
      });
      assert.equal(batch1.degraded, false);
      assert.equal(batch1.translations["skill:quark"], "夸克网盘文件上传、下载与分享转存");
      assert.equal(
        batch1.translations["skill:browser"],
        "中文简介:Browser automation CLI for AI agents",
      );
      assert.equal(generateCalls, 3);

      const batch2 = await reloaded.translateDescriptions({
        items: [{ id: "skill:browser", text: "Browser automation CLI for AI agents" }],
      });
      assert.equal(batch2.cachedCount, 1);
      assert.equal(batch2.translatedCount, 0);
      assert.equal(generateCalls, 3);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("scores candidate sourceLabel in lexical search for provider/built-in filtering", () => {
    const candidates: ToolSearchCandidate[] = [
      {
        id: "skill:anthropic-skills:pdf",
        kind: "skill",
        name: "anthropic-skills:pdf",
        description: "Work with PDF files",
        sourceLabel: "Claude 内置",
      },
      {
        id: "skill:openai-docs",
        kind: "skill",
        name: "openai-docs",
        description: "OpenAI docs",
        sourceLabel: "Codex 内置",
      },
    ];
    const claudeHits = scoreToolsLexical(candidates, "Claude");
    assert.deepEqual(
      claudeHits.map((h) => h.candidate.id),
      ["skill:anthropic-skills:pdf"],
    );
    const codexHits = scoreToolsLexical(candidates, "Codex");
    assert.deepEqual(
      codexHits.map((h) => h.candidate.id),
      ["skill:openai-docs"],
    );
  });

  it("reads batch skill manual policies safely while skipping invalid, missing, and escaping paths", () => {
    const root = makeTempDir("workbench-skill-policies-");
    const outside = makeTempDir("workbench-skill-policies-outside-");
    try {
      const homeDir = path.join(root, "home");
      const t3StateDir = path.join(homeDir, ".t3", "userdata");
      const dataDir = path.join(root, "data");

      const magpieSkill = path.join(homeDir, ".config", "magpie", "library", "skills", "grill-me");
      const codexSkillsDir = path.join(homeDir, ".codex", "skills");
      const codexSystemSkill = path.join(codexSkillsDir, ".system", "create-statusline");
      mkdirSync(path.join(magpieSkill, "agents"), { recursive: true });
      mkdirSync(path.join(codexSystemSkill, "agents"), { recursive: true });

      writeFileSync(
        path.join(magpieSkill, "SKILL.md"),
        "---\nname: grill-me\ndisable-model-invocation: true\n---\n# Grill Me\n",
      );
      writeFileSync(
        path.join(magpieSkill, "agents", "openai.yaml"),
        'interface:\n  display_name: "Grill Me"\npolicy:\n  allow_implicit_invocation: false\n',
      );
      symlinkSync(magpieSkill, path.join(codexSkillsDir, "grill-me"));

      writeFileSync(
        path.join(codexSystemSkill, "SKILL.md"),
        "---\nname: create-statusline\n---\n# Statusline\n",
      );
      writeFileSync(
        path.join(codexSystemSkill, "agents", "openai.yaml"),
        "policy:\n  allow_implicit_invocation: false\n",
      );

      writeFileSync(
        path.join(outside, "SKILL.md"),
        "---\nname: evil\ndisable-model-invocation: true\n---\n",
      );
      const evilLink = path.join(codexSkillsDir, "evil");
      symlinkSync(outside, evilLink);

      const service = new LocalSkillDetailService({
        homeDir,
        t3StateDir,
        workbenchDataDir: dataDir,
      });

      const grillPath = path.join(codexSkillsDir, "grill-me", "SKILL.md");
      const sysPath = path.join(codexSystemSkill, "SKILL.md");
      const missingPath = path.join(codexSkillsDir, "missing", "SKILL.md");
      const evilPath = path.join(evilLink, "SKILL.md");

      const result = service.readPolicies({
        skillPaths: [grillPath, sysPath, missingPath, evilPath, "/etc/passwd", "relative/SKILL.md"],
      });

      assert.deepEqual(result.policiesByPath, {
        [grillPath]: { disableModelInvocation: true, codexManualOnly: true },
        [sysPath]: { disableModelInvocation: false, codexManualOnly: true },
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });
});
