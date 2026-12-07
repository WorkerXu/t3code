import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import {
  extractNormalizedBatchEmbeddings,
  extractNormalizedEmbedding,
} from "../src/shared/geminiClient.ts";
import {
  McpSchemaService,
  readAntigravityMcpSchemas,
  readConfiguredMcpServers,
} from "../src/tools/mcpSchemas.ts";
import { ThreadPinnedSkillsStore } from "../src/tools/pinnedSkills.ts";
import { scoreToolsLexical, ToolSearchService, type ToolEmbedClient } from "../src/tools/search.ts";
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
            if (item.text.includes("quarkclouddrive")) return [0, 0.9, 0.1, 0];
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
});

describe("ThreadPinnedSkillsStore", () => {
  it("enforces optimistic revisions, isolates provider instances, and emits one-shot cleared notice", () => {
    const root = makeTempDir("t3-pinned-skills-");
    try {
      const store = new ThreadPinnedSkillsStore({ dataDir: root });
      const initial = store.get({
        environmentId: "env-1",
        threadId: "thread-1",
        providerInstanceId: "antigravity",
      });
      assert.equal(initial.revision, 0);
      assert.equal(initial.items.length, 0);

      const saved = store.update({
        environmentId: "env-1",
        threadId: "thread-1",
        providerInstanceId: "antigravity",
        expectedRevision: 0,
        items: [{ name: "quarkclouddrive", description: "夸克网盘操作" }],
      });
      assert.equal(saved.revision, 1);
      assert.equal(saved.pendingInjection, true);

      // Stale revision rejected with 409.
      assert.throws(() => {
        store.update({
          environmentId: "env-1",
          threadId: "thread-1",
          providerInstanceId: "antigravity",
          expectedRevision: 0,
          items: [],
        });
      });

      // Another provider instance on the same thread stays isolated.
      const codexView = store.get({
        environmentId: "env-1",
        threadId: "thread-1",
        providerInstanceId: "codex",
      });
      assert.equal(codexView.items.length, 0);

      const prepared1 = store.prepareForSend({
        environmentId: "env-1",
        threadId: "thread-1",
        providerInstanceId: "antigravity",
        isFirstTurn: true,
      });
      assert.equal(prepared1.shouldInject, true);
      assert.equal(prepared1.reason, "first_turn");
      assert.ok(prepared1.block?.text.includes("quarkclouddrive"));

      store.markInjected({
        environmentId: "env-1",
        threadId: "thread-1",
        providerInstanceId: "antigravity",
        signature: prepared1.commitState!.signature,
        compactionId: null,
        reason: "first_turn",
      });

      // Unchanged next turn does not re-inject.
      const prepared2 = store.prepareForSend({
        environmentId: "env-1",
        threadId: "thread-1",
        providerInstanceId: "antigravity",
      });
      assert.equal(prepared2.shouldInject, false);

      // Clearing last item triggers one-shot "cleared" notice, then cleans up after commit.
      store.update({
        environmentId: "env-1",
        threadId: "thread-1",
        providerInstanceId: "antigravity",
        expectedRevision: 1,
        items: [],
      });
      const preparedCleared = store.prepareForSend({
        environmentId: "env-1",
        threadId: "thread-1",
        providerInstanceId: "antigravity",
      });
      assert.equal(preparedCleared.shouldInject, true);
      assert.equal(preparedCleared.reason, "cleared");
      assert.equal(preparedCleared.commitState?.cleared, true);

      store.markInjected({
        environmentId: "env-1",
        threadId: "thread-1",
        providerInstanceId: "antigravity",
        signature: "",
        cleared: true,
      });

      const preparedAfterClear = store.prepareForSend({
        environmentId: "env-1",
        threadId: "thread-1",
        providerInstanceId: "antigravity",
      });
      assert.equal(preparedAfterClear.shouldInject, false);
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
});
