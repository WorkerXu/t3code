import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { LocalEnvironmentResolver, SessionAuthenticator } from "../src/auth.ts";
import type { SidecarConfig } from "../src/config.ts";
import { SerialQueue } from "../src/magpie.ts";
import { combineMemoryRecall, splitRecallClauses } from "../src/memory/recall.ts";
import {
  MemoryService,
  encodeMemoryMentionIds,
  matchProjectKeyForCwd,
  type MagpieMemoryClientLike,
} from "../src/memory/service.ts";
import type { MagpieMemoryItem } from "../src/memory/types.ts";
import { createServer } from "../src/server.ts";
import { Logger } from "../src/shared/logger.ts";
import type { ModelService } from "../src/shared/modelService.ts";
import type { Installer } from "../src/skills/installer.ts";
import type { SkillsShService } from "../src/skills/skills-sh.ts";

async function makeTempDir(): Promise<{ path: string; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wb-memory-test-"));
  return {
    path: dir,
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}

function listen(server: http.Server): Promise<{ origin: string; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("Unexpected address"));
        return;
      }
      resolve({
        origin: `http://127.0.0.1:${address.port}`,
        close: () =>
          new Promise<void>((res, rej) => server.close((err) => (err ? rej(err) : res()))),
      });
    });
  });
}

function makeMemory(
  overrides: Partial<MagpieMemoryItem> & { id: string; text: string },
): MagpieMemoryItem {
  return {
    kind: "fact",
    scope: "global",
    scopeLabel: "全局",
    tags: [],
    why: "",
    origin: "user",
    status: "active",
    pinned: false,
    created: "2026-11-30T10:00:00Z",
    updated: "2026-11-30T10:00:00Z",
    edited: "2026-11-30T10:00:00Z",
    ...overrides,
  };
}

describe("Memory recall algorithm", () => {
  const sampleMemories: MagpieMemoryItem[] = [
    makeMemory({
      id: "m_name",
      kind: "profile",
      scope: "global",
      scopeLabel: "全局",
      text: "我的名字叫许涛，文末署名写许涛。",
      why: "用户在个人署名要求中明确说明",
    }),
    makeMemory({
      id: "m_cron_global",
      kind: "procedure",
      scope: "global",
      scopeLabel: "全局",
      text: "查 cron 进度：先登录 India 主机核对迁移记录，再按各环节状态与积压情况汇总汇报。",
      why: "多轮确认的 cron 进度排查流程",
    }),
    makeMemory({
      id: "m_cron_other",
      kind: "fact",
      scope: "project:dir:/home/ubuntu/ai-workbench",
      scopeLabel: "AI工作台",
      text: "dfv3-quick 的 cron 部署在 India 的 /var/www/dfv2，汇报 cron 进度要覆盖所有任务环节。",
      why: "其他项目的 cron 事实",
    }),
    makeMemory({
      id: "m_curr_proj_pinned",
      kind: "rule",
      scope: "project:dir:/home/ubuntu/t3code",
      scopeLabel: "t3code",
      pinned: true,
      text: "在 t3code 仓库改前端后必须执行 vp run check:changed 校验。",
    }),
    makeMemory({
      id: "m_archived",
      kind: "procedure",
      scope: "global",
      scopeLabel: "全局",
      status: "archived",
      text: "旧版 cron 进度查询（已废弃）",
    }),
    makeMemory({
      id: "m_noise_other",
      kind: "fact",
      scope: "project:dir:/home/ubuntu/other-app",
      scopeLabel: "其他应用",
      text: "旧系统部署日志在 /var/log/legacy.log。",
    }),
  ];

  it("splits multi-intent Chinese prompts and recalls both cron and name across projects", () => {
    const clauses = splitRecallClauses("cron进度，最后署名写入我的名字");
    assert.deepEqual(clauses, ["cron进度", "最后署名写入我的名字"]);

    for (const currentProjectKey of [
      "dir:/home/ubuntu/t3code",
      "dir:/home/ubuntu/unrelated",
      null,
    ]) {
      const hits = combineMemoryRecall({
        query: "cron进度，最后署名写入我的名字",
        memories: sampleMemories,
        currentProjectKey,
        semanticRanksByClause: new Map(),
      });
      const ids = hits.map((entry) => entry.memory.id);
      assert.ok(ids.includes("m_name"), `expected m_name in ${JSON.stringify(ids)}`);
      assert.ok(ids.includes("m_cron_global"), `expected m_cron_global in ${JSON.stringify(ids)}`);
      assert.ok(!ids.includes("m_archived"), "archived memory must never be recalled");
      assert.ok(hits.length <= 4);
    }
  });

  it("returns 0 hits for casual chatter and at most 1 tentative semantic hit when no keywords match", () => {
    const chatter = combineMemoryRecall({
      query: "你好啊",
      memories: sampleMemories,
      currentProjectKey: "dir:/home/ubuntu/t3code",
      semanticRanksByClause: new Map([["你好啊", ["m_name", "m_cron_global"]]]),
    });
    assert.equal(chatter.length, 0);

    const polite = combineMemoryRecall({
      query: "嗯嗯好的知道了谢谢",
      memories: sampleMemories,
      currentProjectKey: "dir:/home/ubuntu/t3code",
      semanticRanksByClause: new Map([["嗯嗯好的知道了谢谢", ["m_name"]]]),
    });
    assert.equal(polite.length, 0);

    // Non-chatter query with concrete terms but zero literal hits -> at most 1 tentative semantic pick
    const semanticOnly = combineMemoryRecall({
      query: "请把这次周报模板格式统一整理",
      memories: sampleMemories,
      currentProjectKey: "dir:/home/ubuntu/t3code",
      semanticRanksByClause: new Map([
        ["请把这次周报模板格式统一整理", ["m_noise_other", "m_curr_proj_pinned", "m_name"]],
      ]),
    });
    assert.equal(semanticOnly.length, 1);
    assert.equal(semanticOnly[0]?.memory.id, "m_curr_proj_pinned");
    assert.equal(semanticOnly[0]?.matchKind, "semantic");
    assert.equal(semanticOnly[0]?.tentative, true);
  });

  it("matches longest project root for cwd", () => {
    const key = matchProjectKeyForCwd(
      [
        { key: "dir:/home/ubuntu", name: "ubuntu", roots: ["/home/ubuntu"] },
        { key: "dir:/home/ubuntu/t3code", name: "t3code", roots: ["/home/ubuntu/t3code"] },
      ],
      "/home/ubuntu/t3code/apps/web",
    );
    assert.equal(key, "dir:/home/ubuntu/t3code");
  });
});

describe("MemoryService & HTTP routes", () => {
  it("lists, recalls, expands mentions, optimizes prompts, drafts with fallback, and saves to Magpie", async () => {
    const tmp = await makeTempDir();
    try {
      const logger = new Logger(tmp.path);
      const savedCalls: unknown[] = [];
      let nextId = 1;
      const storeState = {
        projects: {
          "dir:/home/ubuntu/t3code": {
            key: "dir:/home/ubuntu/t3code",
            name: "t3code",
            roots: ["/home/ubuntu/t3code"],
          },
        },
        memories: [
          {
            id: "m_name",
            text: "我的名字叫许涛，文末署名写许涛。",
            kind: "profile",
            scope: "global",
            tags: [] as string[],
            why: "个人署名",
            origin: "user",
            status: "active",
            pinned: true,
            created: "2026-11-30T10:00:00Z",
            updated: "2026-11-30T10:00:00Z",
            edited: "2026-11-30T10:00:00Z",
          },
          {
            id: "m_cron",
            text: "查 cron 进度：先登录 India 主机核对迁移记录，再按各环节汇总汇报。",
            kind: "procedure",
            scope: "global",
            tags: [] as string[],
            why: "标准排查步骤",
            origin: "user",
            status: "active",
            pinned: false,
            created: "2026-11-30T10:01:00Z",
            updated: "2026-11-30T10:01:00Z",
            edited: "2026-11-30T10:01:00Z",
          },
        ],
      };

      const fakeMagpie: MagpieMemoryClientLike = {
        get: async (pathname) => {
          if (pathname === "/api/memory") return storeState;
          if (pathname === "/api/memory/semantic") {
            return { on: true, installed: true, downloading: false, reading: false };
          }
          throw new Error(`unexpected GET ${pathname}`);
        },
        call: async (pathname, body) => {
          if (pathname === "/api/memory/rank") {
            return { ids: ["m_cron", "m_name"] };
          }
          if (pathname === "/api/memory") {
            savedCalls.push(body);
            const rec = body as {
              id?: string;
              text: string;
              kind: string;
              scope: string;
              why?: string;
              tags?: string[];
            };
            const id = rec.id ?? `m_new_${nextId++}`;
            const updatedEntry = {
              id,
              text: rec.text,
              kind: rec.kind,
              scope: rec.scope,
              tags: rec.tags ?? [],
              why: rec.why ?? "",
              origin: "user",
              status: "active",
              pinned: false,
              created: "2026-11-30T12:00:00Z",
              updated: "2026-11-30T12:00:00Z",
              edited: "2026-11-30T12:00:00Z",
            };
            const existingIdx = storeState.memories.findIndex((m) => m.id === id);
            if (existingIdx >= 0) storeState.memories[existingIdx] = updatedEntry;
            else storeState.memories.push(updatedEntry);
            return storeState;
          }
          throw new Error(`unexpected POST ${pathname}`);
        },
      };

      let shouldFailModel = false;
      const fakeModel: Pick<ModelService, "generateContent"> = {
        generateContent: async (req) => {
          if (shouldFailModel) throw new Error("quota exceeded");
          if (req.systemInstruction?.includes("提示词融合优化助手")) {
            assert.ok(req.prompt.includes("我的名字叫许涛"));
            assert.ok(req.prompt.includes("India 主机"));
            return {
              candidates: [
                {
                  content: {
                    parts: [
                      {
                        text: JSON.stringify({
                          optimizedPrompt:
                            "请先登录 India 主机核对迁移记录，按各环节汇总汇报 cron 进度，最后署名写入：许涛。",
                          notes: "已融合 cron 排查流程与署名信息",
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
                        text: "查 cron 进度时先确认 India 主机迁移日志，并分模块列出最新状态。",
                        kind: "procedure",
                        scope: "global",
                        why: "用户在对话中明确要求的 cron 汇报规范",
                      }),
                    },
                  ],
                },
              },
            ],
          };
        },
      };

      const memoryService = new MemoryService({
        magpie: fakeMagpie,
        magpieWrites: new SerialQueue(),
        model: fakeModel,
        logger,
      });

      const fakeT3 = await listen(
        http.createServer((req, res) => {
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
        }),
      );

      const config: SidecarConfig = {
        host: "127.0.0.1",
        port: 0,
        t3ServerOrigin: fakeT3.origin,
        allowedOrigins: [],
        trustedProxyProto: false,
        t3StateDir: tmp.path,
        t3DatabasePath: path.join(tmp.path, "statev2.sqlite"),
        homeDir: tmp.path,
        magpieBaseUrl: "http://127.0.0.1:1",
        magpieWebKey: null,
        magpieConfigDir: tmp.path,
        magpieLibraryDir: tmp.path,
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
        memory: memoryService,
      });
      const bound = await listen(server);
      const headers = {
        origin: bound.origin,
        cookie: "sid=ok",
        "content-type": "application/json",
      };

      try {
        // 1. GET /api/workbench/memory/list
        const listRes = await fetch(
          `${bound.origin}/api/workbench/memory/list?environmentId=env-local&projectCwd=${encodeURIComponent("/home/ubuntu/t3code/apps/web")}`,
          { headers: { origin: bound.origin, cookie: "sid=ok" } },
        );
        assert.equal(listRes.status, 200);
        const listBody = (await listRes.json()) as {
          currentProjectKey: string | null;
          memories: MagpieMemoryItem[];
          semanticEnabled: boolean;
        };
        assert.equal(listBody.currentProjectKey, "dir:/home/ubuntu/t3code");
        assert.equal(listBody.semanticEnabled, true);
        assert.equal(listBody.memories.length, 2);

        // 2. POST /api/workbench/memory/recall
        const recallRes = await fetch(`${bound.origin}/api/workbench/memory/recall`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            environmentId: "env-local",
            query: "cron进度，最后署名写入我的名字",
            projectCwd: "/home/ubuntu/t3code",
          }),
        });
        assert.equal(recallRes.status, 200);
        const recallBody = (await recallRes.json()) as {
          candidates: { memory: MagpieMemoryItem }[];
          semanticUsed: boolean;
        };
        assert.equal(recallBody.semanticUsed, true);
        const recalledIds = recallBody.candidates.map((c) => c.memory.id);
        assert.ok(recalledIds.includes("m_name"));
        assert.ok(recalledIds.includes("m_cron"));

        // 3. POST /api/workbench/mentions/expand with sourceId "memory"
        const expandRes = await fetch(`${bound.origin}/api/workbench/mentions/expand`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            environmentId: "env-local",
            mentions: [
              {
                sourceId: "memory",
                itemId: encodeMemoryMentionIds(["m_cron", "m_name"]),
                label: "已选记忆（2 条）",
              },
            ],
          }),
        });
        assert.equal(expandRes.status, 200);
        const expandBody = (await expandRes.json()) as {
          blocks: { sourceId: string; filename: string; text: string }[];
        };
        assert.equal(expandBody.blocks.length, 1);
        assert.equal(expandBody.blocks[0]?.sourceId, "memory");
        assert.equal(expandBody.blocks[0]?.filename, "magpie-memory-context.txt");
        assert.ok(expandBody.blocks[0]?.text.includes("非必要不要再调用记忆搜索工具重复查询"));
        assert.ok(expandBody.blocks[0]?.text.includes("许涛"));
        assert.ok(expandBody.blocks[0]?.text.includes("India 主机"));

        // 4. POST /api/workbench/memory/optimize
        const optRes = await fetch(`${bound.origin}/api/workbench/memory/optimize`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            environmentId: "env-local",
            prompt: "cron进度，最后署名写入我的名字",
            memoryIds: ["m_cron", "m_name"],
          }),
        });
        assert.equal(optRes.status, 200);
        const optBody = (await optRes.json()) as { optimizedPrompt: string; notes: string | null };
        assert.ok(optBody.optimizedPrompt.includes("许涛"));
        assert.ok(optBody.optimizedPrompt.includes("India 主机"));

        // 5. POST /api/workbench/memory/draft (normal + similarMemories + fallback)
        const draftRes = await fetch(`${bound.origin}/api/workbench/memory/draft`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            environmentId: "env-local",
            targetText: "已按 India 主机迁移日志完成 cron 进度汇总",
            turns: [
              { role: "user", text: "帮我查 cron 进度" },
              { role: "assistant", text: "已按 India 主机迁移日志完成 cron 进度汇总" },
            ],
            mode: "conversation",
            projectCwd: "/home/ubuntu/t3code",
          }),
        });
        assert.equal(draftRes.status, 200);
        const draftBody = (await draftRes.json()) as {
          text: string;
          kind: string;
          scope: string;
          fallback: boolean;
          similarMemories: MagpieMemoryItem[];
        };
        assert.equal(draftBody.fallback, false);
        assert.equal(draftBody.kind, "procedure");
        assert.ok(draftBody.similarMemories.some((m) => m.id === "m_cron"));

        shouldFailModel = true;
        const fallbackDraftRes = await fetch(`${bound.origin}/api/workbench/memory/draft`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            environmentId: "env-local",
            targetText: "兜底原文内容",
            turns: [],
            mode: "single",
          }),
        });
        assert.equal(fallbackDraftRes.status, 200);
        const fallbackDraftBody = (await fallbackDraftRes.json()) as {
          text: string;
          fallback: boolean;
          error: string | null;
        };
        assert.equal(fallbackDraftBody.fallback, true);
        assert.equal(fallbackDraftBody.text, "兜底原文内容");
        assert.ok(fallbackDraftBody.error);

        // 6. POST /api/workbench/memory/save (create and update existing)
        const saveRes = await fetch(`${bound.origin}/api/workbench/memory/save`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            environmentId: "env-local",
            text: "新的全局部署规范",
            kind: "rule",
            scope: "global",
            why: "测试保存",
          }),
        });
        assert.equal(saveRes.status, 200);
        const saveBody = (await saveRes.json()) as { memory: MagpieMemoryItem; updated: boolean };
        assert.equal(saveBody.updated, false);
        assert.equal(saveBody.memory.text, "新的全局部署规范");

        const updateRes = await fetch(`${bound.origin}/api/workbench/memory/save`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            environmentId: "env-local",
            id: "m_cron",
            text: "查 cron 进度（更新版）：登录 India 主机并分环节汇总。",
            kind: "procedure",
            scope: "global",
            why: "更新旧条",
          }),
        });
        assert.equal(updateRes.status, 200);
        const updateBody = (await updateRes.json()) as {
          memory: MagpieMemoryItem;
          updated: boolean;
        };
        assert.equal(updateBody.updated, true);
        assert.equal(updateBody.memory.id, "m_cron");
        assert.equal(savedCalls.length, 2);
      } finally {
        await bound.close();
        await fakeT3.close();
        await logger.close();
      }
    } finally {
      await tmp.cleanup();
    }
  });
});
