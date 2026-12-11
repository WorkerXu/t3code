import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";

import type { SidecarConfig } from "../src/config.ts";
import { SidecarError } from "../src/errors.ts";
import { HindsightClient } from "../src/memory/hindsightClient.ts";
import { HindsightPageDraftStore } from "../src/memory/pageDrafts.ts";
import { ProjectMemoryService } from "../src/memory/projectMemory.ts";
import { createServer } from "../src/server.ts";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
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

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("HindsightPageDraftStore", () => {
  it("rejects path traversal and malformed draft IDs with 400", async () => {
    const dataDir = createTempDir("t3-drafts-sec-");
    const store = new HindsightPageDraftStore({ dataDir });

    const invalidIds = [
      "../etc/passwd",
      "..\\windows\\system32",
      "foo/bar",
      "abc",
      "-leading-dash",
      "has space",
      "a".repeat(81),
      "draft.json",
    ];
    for (const badId of invalidIds) {
      await assert.rejects(
        () => store.getDraft(badId),
        (err: unknown) =>
          err instanceof SidecarError && err.status === 400 && err.code === "invalid_request",
      );
    }

    await assert.rejects(
      () => store.getDraft("draft-missing-01"),
      (err: unknown) =>
        err instanceof SidecarError &&
        err.status === 404 &&
        err.code === "hindsight_draft_not_found",
    );
  });

  it("parses create-preview and edit-diff drafts, auto-computing diff and capacityRatio", async () => {
    const dataDir = createTempDir("t3-drafts-parse-");
    const store = new HindsightPageDraftStore({ dataDir });
    mkdirSync(store.draftDir, { recursive: true });

    // Edit draft without explicit mode, diff, capacityRatio, capacityLevel
    writeFileSync(
      path.join(store.draftDir, "draft-edit-auto.json"),
      JSON.stringify({
        bankId: "主工作区",
        pageId: "kp-tools",
        mentalModelId: "mm-tools",
        name: "本机工具清单与运维经验",
        sourceQuery: "整理本机工具与运维经验",
        consultScenario: "涉及本机工具选型",
        tags: ["tools", "ops", "tools"],
        maxTokens: 4096,
        trigger: { refresh_cron: "15 * * * *", fact_types: ["world", "experience"] },
        preview: {
          mode: "edit-diff",
          currentContent: "# 工具清单\n\n旧工具：foo\n保留行",
          candidateContent: "# 工具清单\n\n新工具：bar\n保留行",
          basedOnCount: 7,
          documentTokens: 3600,
          maxTokens: 4096,
          warnings: ["容量偏高"],
        },
      }),
      "utf8",
    );

    const editDraft = await store.getDraft("draft-edit-auto");
    assert.equal(editDraft.id, "draft-edit-auto");
    assert.equal(editDraft.mode, "edit");
    assert.deepEqual(editDraft.tags, ["tools", "ops"]);
    assert.deepEqual(editDraft.trigger, {
      refreshCron: "15 * * * *",
      factTypes: ["world", "experience"],
    });
    assert.ok(editDraft.preview && editDraft.preview.mode === "edit-diff");
    assert.equal(editDraft.preview.bankId, "主工作区");
    assert.ok(editDraft.preview.diff.includes("-旧工具：foo"));
    assert.ok(editDraft.preview.diff.includes("+新工具：bar"));
    assert.ok(
      editDraft.preview.capacityRatio !== null &&
        Math.abs(editDraft.preview.capacityRatio - 3600 / 4096) < 1e-6,
    );
    assert.equal(editDraft.preview.capacityLevel, "warning");
    assert.deepEqual(editDraft.preview.warnings, ["容量偏高"]);

    // Create draft with create-preview and critical capacity auto-calc
    writeFileSync(
      path.join(store.draftDir, "draft-create-video.json"),
      JSON.stringify({
        bankId: "主工作区",
        name: "视频提取与本地转写",
        newFolderName: "工具目录",
        sourceQuery: "总结视频提取与转写流程",
        consultScenario: "涉及视频下载与转写",
        maxTokens: 2048,
        preview: {
          mode: "create-preview",
          candidateContent: "# 视频提取\n\n优先使用 ydt。",
          basedOnCount: 5,
          documentTokens: 1980,
          overlappingPages: [
            { pageId: "kp-tools", name: "本机工具清单", folderPath: "", score: 0.78 },
          ],
          warnings: ["与已有页面存在部分重叠"],
        },
      }),
      "utf8",
    );

    const createDraft = await store.getDraft("draft-create-video");
    assert.equal(createDraft.mode, "create");
    assert.equal(createDraft.newFolderName, "工具目录");
    assert.ok(createDraft.preview && createDraft.preview.mode === "create-preview");
    assert.equal(createDraft.preview.maxTokens, 2048);
    assert.equal(createDraft.preview.capacityLevel, "critical");
    assert.equal(createDraft.preview.overlappingPages.length, 1);
    assert.equal(createDraft.preview.overlappingPages[0]?.pageId, "kp-tools");
  });

  it("rejects malformed JSON and oversized draft files, and lazily cleans expired drafts", async () => {
    const dataDir = createTempDir("t3-drafts-err-");
    let currentTime = Date.parse("2026-12-04T12:00:00Z");
    const store = new HindsightPageDraftStore({
      dataDir,
      now: () => currentTime,
    });
    mkdirSync(store.draftDir, { recursive: true });

    // Malformed JSON
    writeFileSync(path.join(store.draftDir, "draft-broken-json.json"), "{not-json", "utf8");
    await assert.rejects(
      () => store.getDraft("draft-broken-json"),
      (err: unknown) => err instanceof SidecarError && err.status === 400,
    );

    // Oversized file (> 1 MiB)
    writeFileSync(
      path.join(store.draftDir, "draft-too-big.json"),
      JSON.stringify({ name: "big", sourceQuery: "x".repeat(1024 * 1024 + 64) }),
      "utf8",
    );
    await assert.rejects(
      () => store.getDraft("draft-too-big"),
      (err: unknown) => err instanceof SidecarError && err.status === 400,
    );

    // Expired file (> 14 days old)
    const expiredPath = path.join(store.draftDir, "draft-old-expired.json");
    writeFileSync(expiredPath, JSON.stringify({ name: "old", sourceQuery: "q" }), "utf8");
    const twentyDaysAgo = new Date(currentTime - 20 * 24 * 60 * 60 * 1000);
    utimesSync(expiredPath, twentyDaysAgo, twentyDaysAgo);

    await assert.rejects(
      () => store.getDraft("draft-old-expired"),
      (err: unknown) =>
        err instanceof SidecarError &&
        err.status === 404 &&
        err.code === "hindsight_draft_not_found",
    );
    assert.equal(existsSync(expiredPath), false);
  });

  it("atomically marks a draft applied with 0600 permissions while preserving fields", async () => {
    const dataDir = createTempDir("t3-drafts-apply-");
    const fixedNow = Date.parse("2026-12-04T12:30:00Z");
    const store = new HindsightPageDraftStore({ dataDir, now: () => fixedNow });

    await store.saveDraft({
      id: "draft-20261204-video",
      mode: "create",
      bankId: "主工作区",
      name: "视频提取与本地转写",
      sourceQuery: "整理视频提取流程",
      trigger: { tagsMatch: "any_strict", keep_trace: true, custom_flag: true },
    });

    const updated = await store.markApplied("draft-20261204-video", {
      pageId: "kp-video-99",
      name: "视频提取与本地转写",
    });

    assert.equal(updated.appliedAt, "2026-12-04T12:30:00.000Z");
    assert.equal(updated.appliedPageId, "kp-video-99");
    assert.deepEqual(updated.trigger, { tagsMatch: "any_strict", keepTrace: true });

    const filePath = path.join(store.draftDir, "draft-20261204-video.json");
    const mode = statSync(filePath).mode & 0o777;
    assert.equal(mode, 0o600);
    const persisted = JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown>;
    assert.equal(persisted.appliedAt, "2026-12-04T12:30:00.000Z");
    assert.equal(persisted.appliedPageId, "kp-video-99");
    assert.deepEqual(persisted.trigger, {
      tagsMatch: "any_strict",
      keep_trace: true,
      custom_flag: true,
    });
  });
});

describe("Hindsight page-draft routes", () => {
  it("resolves existing root folder collisions, loads currentPage in edit mode, and handles apply permissions", async () => {
    const homeDir = createTempDir("t3-draft-route-");
    const dataDir = path.join(homeDir, ".config", "t3code-workbench");
    const t3StateDir = path.join(homeDir, ".t3", "userdata");
    const configPath = path.join(homeDir, ".hindsight", "coding-agent.json");
    const workspaceRoot = path.join(homeDir, "work", "suite");
    mkdirSync(workspaceRoot, { recursive: true });
    mkdirSync(path.dirname(configPath), { recursive: true });
    writeFileSync(
      configPath,
      JSON.stringify({
        mapPathToBank: {
          [workspaceRoot]: "主工作区",
        },
        banks: {
          主工作区: {
            toolGuideExtra: "- 涉及工具排查 → 先读「本机工具清单」",
          },
        },
      }),
      "utf8",
    );

    const fakeHindsight = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === `/v1/default/banks/${encodeURIComponent("主工作区")}/pages/tree`) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            roots: [
              {
                id: "kf-tools",
                kind: "folder",
                name: "工具目录",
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
                    id: "kf-nested",
                    kind: "folder",
                    name: "音视频",
                    parent_id: "kf-tools",
                    mental_model_id: null,
                    managed: false,
                    description: null,
                    tags: [],
                    timestamp: "2026-12-04T10:00:00Z",
                    is_stale: false,
                    last_refresh_failed_at: null,
                    trigger: null,
                    children: [],
                  },
                  {
                    id: "kp-existing",
                    kind: "page",
                    name: "本机工具清单",
                    parent_id: "kf-tools",
                    mental_model_id: "mm-existing",
                    managed: false,
                    description: "原源查询",
                    tags: ["ops"],
                    timestamp: "2026-12-04T10:00:00Z",
                    is_stale: false,
                    last_refresh_failed_at: null,
                    trigger: {
                      refresh_cron: "10 * * * *",
                      fact_types: ["world"],
                      tags_match: "all",
                    },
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
        url.pathname === `/v1/default/banks/${encodeURIComponent("主工作区")}/pages/kp-existing`
      ) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "kp-existing",
            name: "本机工具清单",
            description: "原源查询",
            tags: ["ops"],
            timestamp: "2026-12-04T10:00:00Z",
            body: "# 原正文",
            markdown: "# 原正文",
          }),
        );
        return;
      }
      if (url.pathname === `/v1/default/banks/${encodeURIComponent("主工作区")}/pages/kp-gone`) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ detail: "Not found" }));
        return;
      }
      if (
        url.pathname ===
        `/v1/default/banks/${encodeURIComponent("主工作区")}/mental-models/mm-existing`
      ) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "mm-existing",
            name: "本机工具清单",
            source_query: "原源查询",
            content: "# 原正文",
            tags: ["ops"],
            max_tokens: 4096,
            is_stale: false,
            last_refreshed_at: "2026-12-04T10:00:00Z",
          }),
        );
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ detail: "not found" }));
    });

    const hindsightListener = await listen(fakeHindsight);
    const hindsightClient = new HindsightClient({
      configPath,
      apiUrl: `http://127.0.0.1:${hindsightListener.port}`,
      homeDir,
    });
    const projectMemory = new ProjectMemoryService({
      configPath,
      homeDir,
      t3StateDir,
      hindsight: hindsightClient,
    });
    const pageDrafts = new HindsightPageDraftStore({ dataDir });

    await pageDrafts.saveDraft({
      id: "draft-folder-collide",
      mode: "create",
      name: "视频提取与本地转写",
      newFolderName: "工具目录",
      sourceQuery: "整理视频提取流程",
      preview: {
        mode: "create-preview",
        candidateContent: "# 视频提取",
        basedOnCount: 4,
        documentTokens: 900,
        maxTokens: 4096,
      },
    });
    await pageDrafts.saveDraft({
      id: "draft-edit-existing",
      mode: "edit",
      bankId: "主工作区",
      pageId: "kp-existing",
      name: "本机工具清单（更新）",
      sourceQuery: "更新后的源查询",
    });
    await pageDrafts.saveDraft({
      id: "draft-edit-missing",
      mode: "edit",
      bankId: "主工作区",
      pageId: "kp-gone",
      name: "已删页面草稿",
      sourceQuery: "回退草稿源查询",
    });

    let sessionPermissions = new Set(["orchestration:read", "orchestration:operate"]);

    const sidecarConfig: SidecarConfig = {
      host: "127.0.0.1",
      port: 0,
      t3ServerOrigin: "http://127.0.0.1:5733",
      t3StateDir,
      t3DatabasePath: path.join(t3StateDir, "statev2.sqlite"),
      workbenchDataDir: dataDir,
      homeDir,
      magpieBaseUrl: "http://127.0.0.1:3430",
      magpieWebKey: null,
      magpieConfigDir: path.join(homeDir, ".config", "magpie"),
      magpieLibraryDir: path.join(homeDir, ".config", "magpie", "library"),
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
        readSessionAccess: async () => ({
          authenticated: true,
          permissions: sessionPermissions,
        }),
      } as never,
      localEnvironment: { get: async () => "env-local" } as never,
      threadLaunchRelations: {
        listForThread: async () => ({ threadId: "", children: [], parent: null }),
      } as never,
      projectMemory,
      pageDrafts,
    });

    const sidecar = await listen(server);
    const base = `http://127.0.0.1:${sidecar.port}`;

    try {
      // 1. GET draft with newFolderName matching existing root folder resolves to parentId
      const res1 = await fetch(
        `${base}/api/workbench/hindsight/project/page-draft?environmentId=env-local&draftId=draft-folder-collide&workspaceRoot=${encodeURIComponent(workspaceRoot)}`,
        { headers: { cookie: "t3_session=ok" } },
      );
      assert.equal(res1.status, 200);
      const body1 = (await res1.json()) as {
        bankId: string | null;
        folderOptions: Array<{ id: string; label: string }>;
        draft: {
          parentId: string | null;
          newFolderName: string | null;
          preview: { bankId: string };
        };
      };
      assert.equal(body1.bankId, "主工作区");
      assert.equal(body1.draft.parentId, "kf-tools");
      assert.equal(body1.draft.newFolderName, null);
      assert.equal(body1.draft.preview.bankId, "主工作区");
      assert.deepEqual(body1.folderOptions, [
        { id: "kf-tools", label: "工具目录" },
        { id: "kf-nested", label: "工具目录/音视频" },
      ]);

      // 2. GET edit draft loads currentPage metadata including trigger
      const res2 = await fetch(
        `${base}/api/workbench/hindsight/project/page-draft?environmentId=env-local&draftId=draft-edit-existing`,
        { headers: { cookie: "t3_session=ok" } },
      );
      assert.equal(res2.status, 200);
      const body2 = (await res2.json()) as {
        currentPage: {
          id: string;
          mentalModelId: string;
          name: string;
          trigger: {
            refreshCron?: string | null;
            factTypes?: string[] | null;
            tagsMatch?: string | null;
          } | null;
        } | null;
      };
      assert.equal(body2.currentPage?.id, "kp-existing");
      assert.equal(body2.currentPage?.mentalModelId, "mm-existing");
      assert.equal(body2.currentPage?.trigger?.refreshCron, "10 * * * *");
      assert.deepEqual(body2.currentPage?.trigger?.factTypes, ["world"]);
      assert.equal(body2.currentPage?.trigger?.tagsMatch, "all");

      // 3. GET edit draft whose target page was deleted returns warning without crashing
      const res3 = await fetch(
        `${base}/api/workbench/hindsight/project/page-draft?environmentId=env-local&draftId=draft-edit-missing`,
        { headers: { cookie: "t3_session=ok" } },
      );
      assert.equal(res3.status, 200);
      const body3 = (await res3.json()) as {
        currentPage: unknown;
        currentPageWarning?: string;
        draft: { name: string };
      };
      assert.equal(body3.currentPage, null);
      assert.ok(body3.currentPageWarning && body3.currentPageWarning.includes("不存在"));
      assert.equal(body3.draft.name, "已删页面草稿");

      // 4. POST apply rejects read-only session (403)
      sessionPermissions = new Set(["orchestration:read"]);
      const forbiddenRes = await fetch(`${base}/api/workbench/hindsight/project/page-draft/apply`, {
        method: "POST",
        headers: {
          cookie: "t3_session=ok",
          origin: base,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          environmentId: "env-local",
          draftId: "draft-folder-collide",
          pageId: "kp-new-1",
        }),
      });
      assert.equal(forbiddenRes.status, 403);

      // 5. POST apply succeeds with operate scope and persists appliedAt/appliedPageId
      sessionPermissions = new Set(["orchestration:read", "orchestration:operate"]);
      const applyRes = await fetch(`${base}/api/workbench/hindsight/project/page-draft/apply`, {
        method: "POST",
        headers: {
          cookie: "t3_session=ok",
          origin: base,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          environmentId: "env-local",
          draftId: "draft-folder-collide",
          pageId: "kp-new-1",
          name: "视频提取与本地转写",
        }),
      });
      assert.equal(applyRes.status, 200);
      const applyJson = (await applyRes.json()) as {
        draft: { appliedAt: string | null; appliedPageId: string | null };
      };
      assert.ok(applyJson.draft.appliedAt);
      assert.equal(applyJson.draft.appliedPageId, "kp-new-1");
    } finally {
      await sidecar.close();
      await hindsightListener.close();
    }
  });

  it("parses globalConsult, tagGroups, and responseSchema in both camelCase and snake_case", async () => {
    const dataDir = createTempDir("t3-drafts-adv-");
    const store = new HindsightPageDraftStore({ dataDir });
    mkdirSync(store.draftDir, { recursive: true });

    writeFileSync(
      path.join(store.draftDir, "draft-adv-snake.json"),
      JSON.stringify({
        bankId: "主工作区",
        name: "高级选项草稿",
        sourceQuery: "整理高级规则",
        consultScenario: "涉及发布核验",
        global_consult: true,
        trigger: {
          tag_groups: [{ and: [{ tags: ["release"], match: "all_strict" }] }],
          response_schema: { type: "object", properties: { items: { type: "array" } } },
          reflect_search_observations_max_tokens: 2048,
          reflect_search_observations_include_entities: false,
          keep_trace: true,
        },
      }),
      "utf8",
    );

    const parsed = await store.getDraft("draft-adv-snake");
    assert.equal(parsed.globalConsult, true);
    assert.deepEqual(parsed.trigger, {
      tagGroups: [{ and: [{ tags: ["release"], match: "all_strict" }] }],
      responseSchema: { type: "object", properties: { items: { type: "array" } } },
      reflectSearchObservationsMaxTokens: 2048,
      reflectSearchObservationsIncludeEntities: false,
      keepTrace: true,
    });

    writeFileSync(
      path.join(store.draftDir, "draft-adv-clear.json"),
      JSON.stringify({
        bankId: "主工作区",
        mode: "edit",
        pageId: "kp-1",
        globalConsult: false,
        trigger: {
          tagGroups: [],
          responseSchema: null,
        },
      }),
      "utf8",
    );

    const cleared = await store.getDraft("draft-adv-clear");
    assert.equal(cleared.globalConsult, false);
    assert.deepEqual(cleared.trigger, {
      tagGroups: null,
      responseSchema: null,
    });
  });
});
