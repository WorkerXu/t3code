import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";

import type { SidecarConfig } from "../src/config.ts";
import { HindsightClient } from "../src/memory/hindsightClient.ts";
import {
  ProjectMemoryService,
  extractConsultScenarioFromToolGuide,
  extractFolderConsultScenarioFromToolGuide,
} from "../src/memory/projectMemory.ts";
import { ThreadPinnedPagesStore } from "../src/memory/threadPinnedPages.ts";
import { createServer } from "../src/server.ts";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

async function listen(server: http.Server): Promise<{
  readonly port: number;
  readonly close: () => Promise<void>;
}> {
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected numeric listen port");
  }
  return {
    port: address.port,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

interface FakeNode {
  id: string;
  kind: "folder" | "page";
  name: string;
  parent_id: string | null;
  mental_model_id: string | null;
  managed: boolean;
  description: string | null;
  tags: string[];
  timestamp: string | null;
  is_stale: boolean;
  last_refresh_failed_at: string | null;
  trigger: Record<string, unknown> | null;
  body?: string;
}

function buildNestedTree(allNodes: Map<string, FakeNode>, parentId: string | null): unknown[] {
  const out: unknown[] = [];
  for (const node of allNodes.values()) {
    if (node.parent_id !== parentId) continue;
    out.push({
      id: node.id,
      kind: node.kind,
      name: node.name,
      parent_id: node.parent_id,
      mental_model_id: node.mental_model_id,
      managed: node.managed,
      description: node.description,
      tags: node.tags,
      timestamp: node.timestamp,
      is_stale: node.is_stale,
      last_refresh_failed_at: node.last_refresh_failed_at,
      trigger: node.trigger,
      children: node.kind === "folder" ? buildNestedTree(allNodes, node.id) : [],
    });
  }
  return out;
}

function collectSubtreeIds(allNodes: Map<string, FakeNode>, targetId: string, out: Set<string>) {
  out.add(targetId);
  for (const node of allNodes.values()) {
    if (node.parent_id === targetId) {
      collectSubtreeIds(allNodes, node.id, out);
    }
  }
}

async function createTestHarness(
  options: {
    readonly bankId?: string;
    readonly initialToolGuideExtra?: string;
    readonly permissions?: ReadonlySet<string> | null;
  } = {},
) {
  const bankId = options.bankId ?? "主工作区";
  const homeDir = createTempDir("t3-pinned-pages-");
  const workbenchDataDir = path.join(homeDir, "workbench-data");
  const t3StateDir = path.join(homeDir, ".t3", "userdata");
  const configPath = path.join(homeDir, ".hindsight", "coding-agent.json");
  const workspaceRoot = path.join(homeDir, "agent");
  const unboundWorkspaceRoot = path.join(homeDir, "other-unbound");
  mkdirSync(workspaceRoot, { recursive: true });
  mkdirSync(unboundWorkspaceRoot, { recursive: true });
  mkdirSync(path.dirname(configPath), { recursive: true });

  let seq = 10;
  const nodes = new Map<string, FakeNode>();
  const seedNode = (node: FakeNode) => {
    nodes.set(node.id, node);
  };

  seedNode({
    id: "kp-default-1",
    kind: "page",
    name: "Component map",
    parent_id: null,
    mental_model_id: "mm-def-1",
    managed: false,
    description: "default",
    tags: [],
    timestamp: "2026-12-06T01:00:00Z",
    is_stale: false,
    last_refresh_failed_at: null,
    trigger: null,
  });
  seedNode({
    id: "kf-init",
    kind: "folder",
    name: "Initiatives",
    parent_id: null,
    mental_model_id: null,
    managed: false,
    description: null,
    tags: [],
    timestamp: "2026-12-06T01:00:00Z",
    is_stale: false,
    last_refresh_failed_at: null,
    trigger: null,
  });
  seedNode({
    id: "kp-global-existing",
    kind: "page",
    name: "全局约定页",
    parent_id: null,
    mental_model_id: "mm-global-existing",
    managed: false,
    description: "全局约定查询",
    tags: [],
    timestamp: "2026-12-06T02:00:00Z",
    is_stale: false,
    last_refresh_failed_at: null,
    trigger: null,
    body: "# 全局约定页\n\n正文内容",
  });

  let searchShouldFail = false;
  const searchRequests: Array<{ q: string; limit: number }> = [];
  let customSearchResults: Array<{
    id: string;
    name: string;
    mental_model_id?: string | null;
    snippet: string;
    score: number;
  }> | null = null;

  const fakeHindsight = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = reqUrl.pathname;
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const rawBody = Buffer.concat(chunks).toString("utf8");
    const body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : null;
    const bankPrefix = `/v1/default/banks/${encodeURIComponent(bankId)}`;

    if (req.method === "GET" && pathname === `${bankPrefix}/pages/tree`) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ roots: buildNestedTree(nodes, null) }));
      return;
    }

    if (req.method === "GET" && pathname === `${bankPrefix}/pages/search`) {
      const q = reqUrl.searchParams.get("q") ?? "";
      const limit = Number(reqUrl.searchParams.get("limit") ?? "10");
      searchRequests.push({ q, limit });
      if (searchShouldFail) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ detail: "search boom" }));
        return;
      }
      const results =
        customSearchResults ??
        [...nodes.values()]
          .filter((n) => n.kind === "page")
          .map((n, index) => ({
            id: n.id,
            name: n.name,
            mental_model_id: n.mental_model_id,
            snippet: n.description ?? n.name,
            score: 0.9 - index * 0.1,
          }));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ results: results.slice(0, Math.max(1, limit)) }));
      return;
    }

    if (req.method === "GET" && pathname.startsWith(`${bankPrefix}/pages/`)) {
      const pageId = decodeURIComponent(pathname.slice(`${bankPrefix}/pages/`.length));
      const found = nodes.get(pageId);
      if (!found || found.kind !== "page") {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: found.id,
          name: found.name,
          description: found.description,
          tags: found.tags,
          timestamp: found.timestamp,
          body: found.body ?? `# ${found.name}`,
          markdown: found.body ?? `# ${found.name}`,
        }),
      );
      return;
    }

    if (req.method === "GET" && pathname.startsWith(`${bankPrefix}/mental-models/`)) {
      const mmId = decodeURIComponent(pathname.slice(`${bankPrefix}/mental-models/`.length));
      const found = [...nodes.values()].find((n) => n.mental_model_id === mmId);
      if (!found) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: mmId,
          name: found.name,
          source_query: found.description ?? "",
          content: found.body ?? "",
          tags: found.tags,
          max_tokens: 4096,
          is_stale: found.is_stale,
          last_refreshed_at: found.timestamp,
          trigger: found.trigger,
        }),
      );
      return;
    }

    if (req.method === "POST" && pathname === `${bankPrefix}/pages` && body) {
      seq += 1;
      const pageId = `kp-new-${String(seq)}`;
      const mmId = `mm-new-${String(seq)}`;
      seedNode({
        id: pageId,
        kind: "page",
        name: String(body.name ?? ""),
        parent_id: typeof body.parent_id === "string" ? body.parent_id : null,
        mental_model_id: mmId,
        managed: false,
        description: String(body.source_query ?? ""),
        tags: Array.isArray(body.tags) ? (body.tags as string[]) : [],
        timestamp: "2026-12-06T03:00:00Z",
        is_stale: false,
        last_refresh_failed_at: null,
        trigger: (body.trigger as Record<string, unknown> | null) ?? null,
        body: `# ${String(body.name ?? "")}`,
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({ page_id: pageId, mental_model_id: mmId, operation_id: `op-${seq}` }),
      );
      return;
    }

    if (req.method === "POST" && pathname === `${bankPrefix}/pages/folders` && body) {
      seq += 1;
      const folderId = `kf-new-${String(seq)}`;
      const created: FakeNode = {
        id: folderId,
        kind: "folder",
        name: String(body.name ?? ""),
        parent_id: typeof body.parent_id === "string" ? body.parent_id : null,
        mental_model_id: null,
        managed: false,
        description: null,
        tags: [],
        timestamp: "2026-12-06T03:00:00Z",
        is_stale: false,
        last_refresh_failed_at: null,
        trigger: null,
      };
      seedNode(created);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ...created, children: [] }));
      return;
    }

    if (req.method === "PATCH" && pathname.startsWith(`${bankPrefix}/pages/nodes/`) && body) {
      const nodeId = decodeURIComponent(pathname.slice(`${bankPrefix}/pages/nodes/`.length));
      const existing = nodes.get(nodeId);
      if (!existing) {
        res.writeHead(404);
        res.end();
        return;
      }
      if (typeof body.name === "string") existing.name = body.name;
      if ("parent_id" in body) {
        existing.parent_id = typeof body.parent_id === "string" ? body.parent_id : null;
      }
      if (typeof body.source_query === "string") existing.description = body.source_query;
      if (Array.isArray(body.tags)) existing.tags = body.tags as string[];
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ...existing, children: [] }));
      return;
    }

    if (req.method === "DELETE" && pathname.startsWith(`${bankPrefix}/pages/nodes/`)) {
      const nodeId = decodeURIComponent(pathname.slice(`${bankPrefix}/pages/nodes/`.length));
      const idsToDelete = new Set<string>();
      collectSubtreeIds(nodes, nodeId, idsToDelete);
      for (const id of idsToDelete) nodes.delete(id);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ deleted: true }));
      return;
    }

    res.writeHead(404);
    res.end();
  });

  const hindsightListener = await listen(fakeHindsight);
  writeFileSync(
    configPath,
    JSON.stringify(
      {
        apiUrl: `http://127.0.0.1:${hindsightListener.port}`,
        apiToken: "synthetic-token",
        mapPathToBank: { [workspaceRoot]: bankId },
        banks: {
          [bankId]: {
            retainTags: ["project:{gitProject}"],
            ...(options.initialToolGuideExtra
              ? { toolGuideExtra: options.initialToolGuideExtra }
              : {}),
          },
        },
      },
      null,
      2,
    ),
    { mode: 0o600 },
  );

  const hindsight = new HindsightClient({ configPath, homeDir });
  const pinnedStore = new ThreadPinnedPagesStore({ dataDir: workbenchDataDir });
  const projectMemory = new ProjectMemoryService({
    configPath,
    homeDir,
    t3StateDir,
    hindsight,
    threadPinnedPagesStore: pinnedStore,
  });

  const sidecarConfig: SidecarConfig = {
    host: "127.0.0.1",
    port: 0,
    t3ServerOrigin: "http://127.0.0.1:5733",
    t3StateDir,
    t3DatabasePath: path.join(homeDir, "statev2.sqlite"),
    workbenchDataDir,
    homeDir,
    magpieBaseUrl: "http://127.0.0.1:3430",
    magpieWebKey: null,
    magpieConfigDir: homeDir,
    magpieLibraryDir: homeDir,
    allowedOrigins: [],
    trustedProxyProto: false,
    githubToken: null,
    geminiTestOrigin: null,
    hindsightConfigPath: configPath,
    hindsightApiUrl: null,
    hindsightApiToken: null,
    fetchTimeoutMs: 5_000,
  };

  let currentPermissions: ReadonlySet<string> | null = options.permissions ?? null;

  const server = createServer({
    config: sidecarConfig,
    skills: {} as never,
    installer: {} as never,
    auth: {
      isAuthenticated: async () => true,
      readSessionAccess: async () => ({
        authenticated: true,
        permissions: currentPermissions,
      }),
    } as never,
    localEnvironment: { get: async () => "env-local" } as never,
    threadLaunchRelations: {
      listForThread: async () => ({ threadId: "", children: [], parent: null }),
    } as never,
    projectMemory,
    threadPinnedPages: pinnedStore,
  });

  const sidecar = await listen(server);
  const base = `http://127.0.0.1:${sidecar.port}`;
  const writeHeaders = {
    cookie: "t3_session=ok",
    origin: base,
    "content-type": "application/json",
  };
  const readHeaders = {
    cookie: "t3_session=ok",
  };

  const readCodingAgentGuide = (): string | undefined => {
    const cfg = JSON.parse(readFileSync(configPath, "utf8")) as {
      banks?: Record<string, { toolGuideExtra?: string }>;
    };
    return cfg.banks?.[bankId]?.toolGuideExtra;
  };

  return {
    bankId,
    base,
    workspaceRoot,
    unboundWorkspaceRoot,
    workbenchDataDir,
    t3StateDir,
    configPath,
    pinnedStore,
    writeHeaders,
    readHeaders,
    readCodingAgentGuide,
    searchRequests,
    setSearchShouldFail: (next: boolean) => {
      searchShouldFail = next;
    },
    setCustomSearchResults: (
      next: Array<{
        id: string;
        name: string;
        mental_model_id?: string | null;
        snippet: string;
        score: number;
      }> | null,
    ) => {
      customSearchResults = next;
    },
    setPermissions: (next: ReadonlySet<string> | null) => {
      currentPermissions = next;
    },
    close: async () => {
      await sidecar.close();
      await hindsightListener.close();
    },
  };
}

describe("Thread pinned knowledge pages & consultScenario decoupling", () => {
  it("decouples consultScenario from coding-agent.json toolGuideExtra by default and supports toggling globalConsult and deletion cleanup", async () => {
    const h = await createTestHarness({
      initialToolGuideExtra:
        "命中以下场景时在动手前先调 hindsight_search_pages / hindsight_read_page 查阅对应页面：\n- 涉及全局约定 → 先读「全局约定页」",
    });
    try {
      // 1. Create page WITHOUT globalConsult -> saved locally, NOT written to coding-agent.json toolGuideExtra
      const localPageRes = await fetch(`${h.base}/api/workbench/hindsight/project/pages`, {
        method: "POST",
        headers: h.writeHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          bankId: h.bankId,
          name: "本地页面",
          sourceQuery: "总结本地业务知识",
          consultScenario: "涉及本地页面业务",
        }),
      });
      assert.equal(localPageRes.status, 200);
      const localPageJson = (await localPageRes.json()) as {
        page: {
          id: string;
          consultScenario: string;
          globalConsult: boolean;
          defaultPinned: boolean;
        };
      };
      const localPageId = localPageJson.page.id;
      assert.equal(localPageJson.page.consultScenario, "涉及本地页面业务");
      assert.equal(localPageJson.page.globalConsult, false);
      assert.equal(localPageJson.page.defaultPinned, false);
      assert.equal(
        extractConsultScenarioFromToolGuide(h.readCodingAgentGuide(), "本地页面"),
        "",
        "New page without globalConsult must not pollute coding-agent.json toolGuideExtra",
      );
      assert.equal(h.pinnedStore.getPageScenario(h.bankId, localPageId), "涉及本地页面业务");

      // 2. Create folder WITHOUT globalConsult -> local only; create another folder WITH globalConsult: true -> global
      const localFolderRes = await fetch(`${h.base}/api/workbench/hindsight/project/folders`, {
        method: "POST",
        headers: h.writeHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          bankId: h.bankId,
          name: "局部模块",
          consultScenario: "涉及局部模块开发",
        }),
      });
      assert.equal(localFolderRes.status, 200);
      const localFolderJson = (await localFolderRes.json()) as {
        folder: { id: string; consultScenario: string; globalConsult: boolean };
      };
      const localFolderId = localFolderJson.folder.id;
      assert.equal(localFolderJson.folder.consultScenario, "涉及局部模块开发");
      assert.equal(localFolderJson.folder.globalConsult, false);
      assert.equal(
        extractFolderConsultScenarioFromToolGuide(h.readCodingAgentGuide(), "局部模块"),
        "",
      );
      assert.equal(h.pinnedStore.getFolderScenario(h.bankId, localFolderId), "涉及局部模块开发");

      const globalFolderRes = await fetch(`${h.base}/api/workbench/hindsight/project/folders`, {
        method: "POST",
        headers: h.writeHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          bankId: h.bankId,
          name: "全局目录",
          consultScenario: "涉及全局目录规则",
          globalConsult: true,
        }),
      });
      assert.equal(globalFolderRes.status, 200);
      const globalFolderJson = (await globalFolderRes.json()) as {
        folder: { id: string; consultScenario: string; globalConsult: boolean };
      };
      const globalFolderId = globalFolderJson.folder.id;
      assert.equal(globalFolderJson.folder.globalConsult, true);
      assert.equal(
        extractFolderConsultScenarioFromToolGuide(h.readCodingAgentGuide(), "全局目录"),
        "涉及全局目录规则",
      );
      assert.equal(h.pinnedStore.getFolderScenario(h.bankId, globalFolderId), "");

      // 3. List pages & get single page hydrate globalConsult accurately
      const listRes = await fetch(
        `${h.base}/api/workbench/hindsight/project/pages?environmentId=env-local&bankId=${encodeURIComponent(h.bankId)}`,
        { headers: h.readHeaders },
      );
      const listJson = (await listRes.json()) as {
        pages: Array<{ id: string; consultScenario: string; globalConsult: boolean }>;
        tree: Array<{ kind: string; id: string; consultScenario: string; globalConsult: boolean }>;
      };
      const listedGlobal = listJson.pages.find((p) => p.id === "kp-global-existing");
      const listedLocal = listJson.pages.find((p) => p.id === localPageId);
      assert.equal(listedGlobal?.globalConsult, true);
      assert.equal(listedGlobal?.consultScenario, "涉及全局约定");
      assert.equal(listedLocal?.globalConsult, false);
      assert.equal(listedLocal?.consultScenario, "涉及本地页面业务");

      const detailRes = await fetch(
        `${h.base}/api/workbench/hindsight/project/page?environmentId=env-local&bankId=${encodeURIComponent(h.bankId)}&pageId=${encodeURIComponent(localPageId)}`,
        { headers: h.readHeaders },
      );
      const detailJson = (await detailRes.json()) as {
        consultScenario: string;
        globalConsult: boolean;
      };
      assert.equal(detailJson.consultScenario, "涉及本地页面业务");
      assert.equal(detailJson.globalConsult, false);

      // 4. Edit local page WITHOUT passing globalConsult -> stays local!
      const editLocalRes = await fetch(`${h.base}/api/workbench/hindsight/project/pages`, {
        method: "PATCH",
        headers: h.writeHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          bankId: h.bankId,
          pageId: localPageId,
          consultScenario: "涉及本地页面更新",
        }),
      });
      assert.equal(editLocalRes.status, 200);
      const editLocalJson = (await editLocalRes.json()) as {
        page: { consultScenario: string; globalConsult: boolean };
      };
      assert.equal(editLocalJson.page.consultScenario, "涉及本地页面更新");
      assert.equal(editLocalJson.page.globalConsult, false);
      assert.equal(extractConsultScenarioFromToolGuide(h.readCodingAgentGuide(), "本地页面"), "");

      // 5. Promote local page to globalConsult: true -> writes toolGuideExtra and deletes local scenario
      const promoteRes = await fetch(`${h.base}/api/workbench/hindsight/project/pages`, {
        method: "PATCH",
        headers: h.writeHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          bankId: h.bankId,
          pageId: localPageId,
          globalConsult: true,
        }),
      });
      assert.equal(promoteRes.status, 200);
      const promoteJson = (await promoteRes.json()) as {
        page: { consultScenario: string; globalConsult: boolean };
      };
      assert.equal(promoteJson.page.globalConsult, true);
      assert.equal(
        extractConsultScenarioFromToolGuide(h.readCodingAgentGuide(), "本地页面"),
        "涉及本地页面更新",
      );
      assert.equal(h.pinnedStore.getPageScenario(h.bankId, localPageId), "");

      // 6. Demote global page to globalConsult: false -> removes from toolGuideExtra and stores locally
      const demoteRes = await fetch(`${h.base}/api/workbench/hindsight/project/pages`, {
        method: "PATCH",
        headers: h.writeHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          bankId: h.bankId,
          pageId: localPageId,
          globalConsult: false,
        }),
      });
      assert.equal(demoteRes.status, 200);
      const demoteJson = (await demoteRes.json()) as {
        page: { consultScenario: string; globalConsult: boolean };
      };
      assert.equal(demoteJson.page.globalConsult, false);
      assert.equal(demoteJson.page.consultScenario, "涉及本地页面更新");
      assert.equal(extractConsultScenarioFromToolGuide(h.readCodingAgentGuide(), "本地页面"), "");
      assert.equal(h.pinnedStore.getPageScenario(h.bankId, localPageId), "涉及本地页面更新");

      // 7. Pin in defaults and in a thread, then delete page -> cleans scenario & defaultPinnedItems, keeps thread ref as exists: false
      await fetch(`${h.base}/api/workbench/hindsight/project/default-pinned-pages`, {
        method: "PUT",
        headers: h.writeHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          bankId: h.bankId,
          items: [
            { kind: "page", id: localPageId, lastKnownName: "本地页面" },
            { kind: "folder", id: localFolderId, lastKnownName: "局部模块" },
          ],
        }),
      });
      await fetch(`${h.base}/api/workbench/hindsight/thread/pinned-pages`, {
        method: "PUT",
        headers: h.writeHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          threadId: "thread-del-check",
          bankId: h.bankId,
          items: [{ kind: "page", id: localPageId }],
        }),
      });

      const delPageRes = await fetch(`${h.base}/api/workbench/hindsight/project/pages`, {
        method: "DELETE",
        headers: h.writeHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          bankId: h.bankId,
          pageId: localPageId,
        }),
      });
      assert.equal(delPageRes.status, 200);
      assert.equal(h.pinnedStore.getPageScenario(h.bankId, localPageId), "");
      assert.deepEqual(
        h.pinnedStore.getDefaultPinnedItems(h.bankId).map((i) => i.id),
        [localFolderId],
      );

      const afterDelThreadRes = await fetch(
        `${h.base}/api/workbench/hindsight/thread/pinned-pages?environmentId=env-local&threadId=thread-del-check&bankId=${encodeURIComponent(h.bankId)}`,
        { headers: h.readHeaders },
      );
      const afterDelThread = (await afterDelThreadRes.json()) as {
        items: Array<{ id: string; name: string; exists: boolean }>;
      };
      assert.equal(afterDelThread.items.length, 1);
      assert.equal(afterDelThread.items[0]?.id, localPageId);
      assert.equal(afterDelThread.items[0]?.name, "本地页面");
      assert.equal(afterDelThread.items[0]?.exists, false);

      // Delete folder -> cleans local folderScenario & defaultPinnedItems
      const delFolderRes = await fetch(`${h.base}/api/workbench/hindsight/project/folders`, {
        method: "DELETE",
        headers: h.writeHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          bankId: h.bankId,
          folderId: localFolderId,
        }),
      });
      assert.equal(delFolderRes.status, 200);
      assert.equal(h.pinnedStore.getFolderScenario(h.bankId, localFolderId), "");
      assert.deepEqual(h.pinnedStore.getDefaultPinnedItems(h.bankId), []);
    } finally {
      await h.close();
    }
  });

  it("handles project defaults inheritance, thread explicit empty override, all 5 prepare-send triggers, excludePageIds, mark-injected persistence, and 0600 permissions", async () => {
    const h = await createTestHarness();
    try {
      // Unbound workspace returns bound: false and shouldInject: false
      const unboundGet = await fetch(
        `${h.base}/api/workbench/hindsight/thread/pinned-pages?environmentId=env-local&threadId=t-unbound&workspaceRoot=${encodeURIComponent(h.unboundWorkspaceRoot)}`,
        { headers: h.readHeaders },
      );
      assert.equal(unboundGet.status, 200);
      assert.deepEqual(await unboundGet.json(), {
        bound: false,
        bankId: null,
        items: [],
        usingProjectDefaults: false,
        pendingInjection: false,
        lastInjectedAt: null,
      });

      const unboundPrepare = await fetch(
        `${h.base}/api/workbench/hindsight/thread/pinned-pages/prepare-send`,
        {
          method: "POST",
          headers: h.writeHeaders,
          body: JSON.stringify({
            environmentId: "env-local",
            threadId: "t-unbound",
            workspaceRoot: h.unboundWorkspaceRoot,
          }),
        },
      );
      assert.equal(unboundPrepare.status, 200);
      assert.deepEqual(await unboundPrepare.json(), { shouldInject: false });

      // Seed a folder, a page inside it (with local scenario), and a root page (without scenario)
      const folderRes = await fetch(`${h.base}/api/workbench/hindsight/project/folders`, {
        method: "POST",
        headers: h.writeHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          workspaceRoot: h.workspaceRoot,
          name: "前端规范",
          consultScenario: "涉及 UI 与样式",
        }),
      });
      const folderId = ((await folderRes.json()) as { folder: { id: string } }).folder.id;

      const pageARes = await fetch(`${h.base}/api/workbench/hindsight/project/pages`, {
        method: "POST",
        headers: h.writeHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          workspaceRoot: h.workspaceRoot,
          name: "弹窗规范",
          parentId: folderId,
          sourceQuery: "总结弹窗规范",
          consultScenario: "涉及弹窗叠层与焦点",
        }),
      });
      const pageA = (
        (await pageARes.json()) as {
          page: { id: string; mentalModelId: string };
        }
      ).page;

      const pageBRes = await fetch(`${h.base}/api/workbench/hindsight/project/pages`, {
        method: "POST",
        headers: h.writeHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          workspaceRoot: h.workspaceRoot,
          name: "发布清单",
          sourceQuery: "总结发布步骤",
        }),
      });
      const pageB = ((await pageBRes.json()) as { page: { id: string } }).page;

      // Set project default pinned items = [pageA, folder]
      const setDefaultsRes = await fetch(
        `${h.base}/api/workbench/hindsight/project/default-pinned-pages`,
        {
          method: "PUT",
          headers: h.writeHeaders,
          body: JSON.stringify({
            environmentId: "env-local",
            workspaceRoot: h.workspaceRoot,
            items: [
              { kind: "page", id: pageA.id },
              { kind: "folder", id: folderId },
              { kind: "page", id: pageA.id }, // duplicate must be deduped
            ],
          }),
        },
      );
      assert.equal(setDefaultsRes.status, 200);
      const defaultsJson = (await setDefaultsRes.json()) as {
        bankId: string;
        items: Array<{ kind: string; id: string }>;
      };
      assert.equal(defaultsJson.bankId, h.bankId);
      assert.equal(defaultsJson.items.length, 2);

      // Verify GET /project/pages reflects defaultPinned: true
      const listPagesRes = await fetch(
        `${h.base}/api/workbench/hindsight/project/pages?environmentId=env-local&workspaceRoot=${encodeURIComponent(h.workspaceRoot)}`,
        { headers: h.readHeaders },
      );
      const listPagesJson = (await listPagesRes.json()) as {
        pages: Array<{ id: string; defaultPinned: boolean }>;
        tree: Array<{ kind: string; id: string; defaultPinned: boolean }>;
      };
      assert.equal(listPagesJson.pages.find((p) => p.id === pageA.id)?.defaultPinned, true);
      assert.equal(listPagesJson.pages.find((p) => p.id === pageB.id)?.defaultPinned, false);
      assert.equal(
        listPagesJson.tree.find((n) => n.kind === "folder" && n.id === folderId)?.defaultPinned,
        true,
      );

      // New thread t-1 inherits defaults
      const getT1 = await fetch(
        `${h.base}/api/workbench/hindsight/thread/pinned-pages?environmentId=env-local&threadId=t-1&workspaceRoot=${encodeURIComponent(h.workspaceRoot)}`,
        { headers: h.readHeaders },
      );
      const t1Initial = (await getT1.json()) as {
        bound: boolean;
        usingProjectDefaults: boolean;
        pendingInjection: boolean;
        lastInjectedAt: string | null;
        items: Array<{
          kind: string;
          id: string;
          name: string;
          folderPath: string;
          exists: boolean;
        }>;
      };
      assert.equal(t1Initial.bound, true);
      assert.equal(t1Initial.usingProjectDefaults, true);
      assert.equal(t1Initial.pendingInjection, true);
      assert.equal(t1Initial.lastInjectedAt, null);
      assert.equal(t1Initial.items.length, 2);

      // 1. First turn prepare-send -> reason: "first_turn", does NOT mutate lastInjectedSignature
      const prep1 = await fetch(
        `${h.base}/api/workbench/hindsight/thread/pinned-pages/prepare-send`,
        {
          method: "POST",
          headers: h.writeHeaders,
          body: JSON.stringify({
            environmentId: "env-local",
            threadId: "t-1",
            workspaceRoot: h.workspaceRoot,
          }),
        },
      );
      assert.equal(prep1.status, 200);
      const prep1Json = (await prep1.json()) as {
        shouldInject: boolean;
        reason: string;
        block: { filename: string; text: string };
        commitState: { bankId: string; signature: string; compactionId: string | null };
      };
      assert.equal(prep1Json.shouldInject, true);
      assert.equal(prep1Json.reason, "first_turn");
      assert.equal(prep1Json.block.filename, "thread-knowledge-guide.txt");
      assert.ok(
        prep1Json.block.text.includes(
          `- 涉及弹窗叠层与焦点 → 先读「弹窗规范」(page_id: ${pageA.id})（目录：前端规范）`,
        ),
      );
      assert.ok(prep1Json.block.text.includes("- 涉及 UI 与样式 → 先查「前端规范」目录下的知识页"));

      // Calling prepare-send again BEFORE mark-injected still returns first_turn
      const prep1Repeat = await fetch(
        `${h.base}/api/workbench/hindsight/thread/pinned-pages/prepare-send`,
        {
          method: "POST",
          headers: h.writeHeaders,
          body: JSON.stringify({
            environmentId: "env-local",
            threadId: "t-1",
            workspaceRoot: h.workspaceRoot,
          }),
        },
      );
      assert.equal(((await prep1Repeat.json()) as { reason: string }).reason, "first_turn");

      // excludePageIds omits pageA (supports matching by mentalModelId too!)
      const prepExcluded = await fetch(
        `${h.base}/api/workbench/hindsight/thread/pinned-pages/prepare-send`,
        {
          method: "POST",
          headers: h.writeHeaders,
          body: JSON.stringify({
            environmentId: "env-local",
            threadId: "t-1",
            workspaceRoot: h.workspaceRoot,
            excludePageIds: [pageA.mentalModelId],
          }),
        },
      );
      const prepExcludedJson = (await prepExcluded.json()) as {
        shouldInject: boolean;
        block: { text: string };
      };
      assert.equal(prepExcludedJson.shouldInject, true);
      assert.ok(!prepExcludedJson.block.text.includes(pageA.id));
      assert.ok(prepExcludedJson.block.text.includes("前端规范"));

      // Commit via mark-injected -> persists state, sets 0600 file / 0700 dir, snapshots default items onto t-1
      const mark1 = await fetch(
        `${h.base}/api/workbench/hindsight/thread/pinned-pages/mark-injected`,
        {
          method: "POST",
          headers: h.writeHeaders,
          body: JSON.stringify({
            environmentId: "env-local",
            threadId: "t-1",
            bankId: prep1Json.commitState.bankId,
            signature: prep1Json.commitState.signature,
            compactionId: prep1Json.commitState.compactionId,
          }),
        },
      );
      assert.equal(mark1.status, 200);
      assert.equal(statSync(h.workbenchDataDir).mode & 0o777, 0o700);
      assert.equal(statSync(h.pinnedStore.filePath).mode & 0o777, 0o600);

      // Updating project defaults afterwards does NOT affect already-snapshotted t-1!
      await fetch(`${h.base}/api/workbench/hindsight/project/default-pinned-pages`, {
        method: "PUT",
        headers: h.writeHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          workspaceRoot: h.workspaceRoot,
          items: [{ kind: "page", id: pageB.id }],
        }),
      });

      // 2. Unchanged follow-up turn -> shouldInject: false (even with excludePageIds)
      const prepUnchanged = await fetch(
        `${h.base}/api/workbench/hindsight/thread/pinned-pages/prepare-send`,
        {
          method: "POST",
          headers: h.writeHeaders,
          body: JSON.stringify({
            environmentId: "env-local",
            threadId: "t-1",
            workspaceRoot: h.workspaceRoot,
            excludePageIds: [pageA.id],
          }),
        },
      );
      assert.deepEqual(await prepUnchanged.json(), { shouldInject: false });

      const getT1AfterMark = await fetch(
        `${h.base}/api/workbench/hindsight/thread/pinned-pages?environmentId=env-local&threadId=t-1&workspaceRoot=${encodeURIComponent(h.workspaceRoot)}`,
        { headers: h.readHeaders },
      );
      const t1AfterMark = (await getT1AfterMark.json()) as {
        pendingInjection: boolean;
        usingProjectDefaults: boolean;
        lastInjectedAt: string | null;
      };
      assert.equal(t1AfterMark.pendingInjection, false);
      assert.equal(t1AfterMark.usingProjectDefaults, false);
      assert.ok(t1AfterMark.lastInjectedAt !== null);

      // 3. Compaction triggers re-injection (reason: "compaction")
      const prepCompact = await fetch(
        `${h.base}/api/workbench/hindsight/thread/pinned-pages/prepare-send`,
        {
          method: "POST",
          headers: h.writeHeaders,
          body: JSON.stringify({
            environmentId: "env-local",
            threadId: "t-1",
            workspaceRoot: h.workspaceRoot,
            latestCompactionId: "comp-item-1",
          }),
        },
      );
      const prepCompactJson = (await prepCompact.json()) as {
        shouldInject: boolean;
        reason: string;
        commitState: { bankId: string; signature: string; compactionId: string | null };
      };
      assert.equal(prepCompactJson.shouldInject, true);
      assert.equal(prepCompactJson.reason, "compaction");
      assert.equal(prepCompactJson.commitState.compactionId, "comp-item-1");

      await fetch(`${h.base}/api/workbench/hindsight/thread/pinned-pages/mark-injected`, {
        method: "POST",
        headers: h.writeHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          threadId: "t-1",
          ...prepCompactJson.commitState,
        }),
      });

      // Same compactionId does NOT re-trigger
      const prepSameCompact = await fetch(
        `${h.base}/api/workbench/hindsight/thread/pinned-pages/prepare-send`,
        {
          method: "POST",
          headers: h.writeHeaders,
          body: JSON.stringify({
            environmentId: "env-local",
            threadId: "t-1",
            workspaceRoot: h.workspaceRoot,
            latestCompactionId: "comp-item-1",
          }),
        },
      );
      assert.deepEqual(await prepSameCompact.json(), { shouldInject: false });

      // 4. freshSession (/clear) triggers re-injection (reason: "fresh_session")
      const prepFresh = await fetch(
        `${h.base}/api/workbench/hindsight/thread/pinned-pages/prepare-send`,
        {
          method: "POST",
          headers: h.writeHeaders,
          body: JSON.stringify({
            environmentId: "env-local",
            threadId: "t-1",
            workspaceRoot: h.workspaceRoot,
            latestCompactionId: "comp-item-1",
            freshSession: true,
          }),
        },
      );
      const prepFreshJson = (await prepFresh.json()) as {
        shouldInject: boolean;
        reason: string;
      };
      assert.equal(prepFreshJson.shouldInject, true);
      assert.equal(prepFreshJson.reason, "fresh_session");

      // 5. Modifying pinned list OR editing a pinned page's consultScenario triggers reason: "changed"
      const putChanged = await fetch(`${h.base}/api/workbench/hindsight/thread/pinned-pages`, {
        method: "PUT",
        headers: h.writeHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          threadId: "t-1",
          workspaceRoot: h.workspaceRoot,
          items: [{ kind: "page", id: pageB.id }],
        }),
      });
      const putChangedJson = (await putChanged.json()) as { pendingInjection: boolean };
      assert.equal(putChangedJson.pendingInjection, true);

      const prepChanged = await fetch(
        `${h.base}/api/workbench/hindsight/thread/pinned-pages/prepare-send`,
        {
          method: "POST",
          headers: h.writeHeaders,
          body: JSON.stringify({
            environmentId: "env-local",
            threadId: "t-1",
            workspaceRoot: h.workspaceRoot,
            latestCompactionId: "comp-item-1",
          }),
        },
      );
      const prepChangedJson = (await prepChanged.json()) as {
        shouldInject: boolean;
        reason: string;
        block: { text: string };
        commitState: { bankId: string; signature: string; compactionId: string | null };
      };
      assert.equal(prepChangedJson.shouldInject, true);
      assert.equal(prepChangedJson.reason, "changed");
      assert.ok(prepChangedJson.block.text.includes(`- 「发布清单」(page_id: ${pageB.id})`));

      await fetch(`${h.base}/api/workbench/hindsight/thread/pinned-pages/mark-injected`, {
        method: "POST",
        headers: h.writeHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          threadId: "t-1",
          ...prepChangedJson.commitState,
        }),
      });

      // Editing pageB's local consultScenario also changes signature -> triggers "changed"
      await fetch(`${h.base}/api/workbench/hindsight/project/pages`, {
        method: "PATCH",
        headers: h.writeHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          workspaceRoot: h.workspaceRoot,
          pageId: pageB.id,
          consultScenario: "涉及生产发布",
        }),
      });
      const prepScenarioChanged = await fetch(
        `${h.base}/api/workbench/hindsight/thread/pinned-pages/prepare-send`,
        {
          method: "POST",
          headers: h.writeHeaders,
          body: JSON.stringify({
            environmentId: "env-local",
            threadId: "t-1",
            workspaceRoot: h.workspaceRoot,
            latestCompactionId: "comp-item-1",
          }),
        },
      );
      const prepScenarioChangedJson = (await prepScenarioChanged.json()) as {
        shouldInject: boolean;
        reason: string;
        block: { text: string };
      };
      assert.equal(prepScenarioChangedJson.shouldInject, true);
      assert.equal(prepScenarioChangedJson.reason, "changed");
      assert.ok(
        prepScenarioChangedJson.block.text.includes(
          `- 涉及生产发布 → 先读「发布清单」(page_id: ${pageB.id})`,
        ),
      );

      // 6. Clearing thread pinned items after prior injection -> reason: "cleared"
      await fetch(`${h.base}/api/workbench/hindsight/thread/pinned-pages`, {
        method: "PUT",
        headers: h.writeHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          threadId: "t-1",
          workspaceRoot: h.workspaceRoot,
          items: [],
        }),
      });

      const prepCleared = await fetch(
        `${h.base}/api/workbench/hindsight/thread/pinned-pages/prepare-send`,
        {
          method: "POST",
          headers: h.writeHeaders,
          body: JSON.stringify({
            environmentId: "env-local",
            threadId: "t-1",
            workspaceRoot: h.workspaceRoot,
            latestCompactionId: "comp-item-1",
          }),
        },
      );
      const prepClearedJson = (await prepCleared.json()) as {
        shouldInject: boolean;
        reason: string;
        block: { filename: string; text: string };
        commitState: { bankId: string; signature: string; compactionId: string | null };
      };
      assert.equal(prepClearedJson.shouldInject, true);
      assert.equal(prepClearedJson.reason, "cleared");
      assert.equal(prepClearedJson.block.filename, "thread-knowledge-guide.txt");
      assert.equal(prepClearedJson.block.text, "本对话常驻知识页已清空，后续按常规检索处理即可。");
      assert.equal(prepClearedJson.commitState.signature, "");

      await fetch(`${h.base}/api/workbench/hindsight/thread/pinned-pages/mark-injected`, {
        method: "POST",
        headers: h.writeHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          threadId: "t-1",
          ...prepClearedJson.commitState,
        }),
      });

      // Subsequent turn after cleared commit does NOT re-inject
      const prepAfterCleared = await fetch(
        `${h.base}/api/workbench/hindsight/thread/pinned-pages/prepare-send`,
        {
          method: "POST",
          headers: h.writeHeaders,
          body: JSON.stringify({
            environmentId: "env-local",
            threadId: "t-1",
            workspaceRoot: h.workspaceRoot,
            latestCompactionId: "comp-item-2",
            freshSession: true,
          }),
        },
      );
      assert.deepEqual(await prepAfterCleared.json(), { shouldInject: false });

      // 7. Brand-new thread t-2 explicitly cleared before Turn 1 overrides project defaults and never injects
      const putEmptyT2 = await fetch(`${h.base}/api/workbench/hindsight/thread/pinned-pages`, {
        method: "PUT",
        headers: h.writeHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          threadId: "t-2",
          workspaceRoot: h.workspaceRoot,
          items: [],
        }),
      });
      const t2Json = (await putEmptyT2.json()) as {
        usingProjectDefaults: boolean;
        items: unknown[];
        pendingInjection: boolean;
      };
      assert.equal(t2Json.usingProjectDefaults, false);
      assert.deepEqual(t2Json.items, []);
      assert.equal(t2Json.pendingInjection, false);

      const prepT2 = await fetch(
        `${h.base}/api/workbench/hindsight/thread/pinned-pages/prepare-send`,
        {
          method: "POST",
          headers: h.writeHeaders,
          body: JSON.stringify({
            environmentId: "env-local",
            threadId: "t-2",
            workspaceRoot: h.workspaceRoot,
          }),
        },
      );
      assert.deepEqual(await prepT2.json(), { shouldInject: false });
    } finally {
      await h.close();
    }
  });

  it("enforces orchestration:operate permission on write routes (returns 403 for read-only sessions)", async () => {
    const h = await createTestHarness({
      permissions: new Set(["orchestration:read"]),
    });
    try {
      const readRes = await fetch(
        `${h.base}/api/workbench/hindsight/thread/pinned-pages?environmentId=env-local&threadId=t-ro&workspaceRoot=${encodeURIComponent(h.workspaceRoot)}`,
        { headers: h.readHeaders },
      );
      assert.equal(readRes.status, 200);

      const prepareRes = await fetch(
        `${h.base}/api/workbench/hindsight/thread/pinned-pages/prepare-send`,
        {
          method: "POST",
          headers: h.writeHeaders,
          body: JSON.stringify({
            environmentId: "env-local",
            threadId: "t-ro",
            workspaceRoot: h.workspaceRoot,
          }),
        },
      );
      assert.equal(prepareRes.status, 200);

      const putThreadRes = await fetch(`${h.base}/api/workbench/hindsight/thread/pinned-pages`, {
        method: "PUT",
        headers: h.writeHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          threadId: "t-ro",
          workspaceRoot: h.workspaceRoot,
          items: [],
        }),
      });
      assert.equal(putThreadRes.status, 403);

      const putDefaultRes = await fetch(
        `${h.base}/api/workbench/hindsight/project/default-pinned-pages`,
        {
          method: "PUT",
          headers: h.writeHeaders,
          body: JSON.stringify({
            environmentId: "env-local",
            workspaceRoot: h.workspaceRoot,
            items: [],
          }),
        },
      );
      assert.equal(putDefaultRes.status, 403);

      const markRes = await fetch(
        `${h.base}/api/workbench/hindsight/thread/pinned-pages/mark-injected`,
        {
          method: "POST",
          headers: h.writeHeaders,
          body: JSON.stringify({
            environmentId: "env-local",
            threadId: "t-ro",
            bankId: h.bankId,
            signature: "abc",
          }),
        },
      );
      assert.equal(markRes.status, 403);
    } finally {
      await h.close();
    }
  });

  it("supports one-shot autoSearchQuery in prepare-send (merged, standalone, deduped, graceful degradation)", async () => {
    const h = await createTestHarness();
    try {
      h.setCustomSearchResults([
        {
          id: "kp-global-existing",
          name: "全局约定页",
          mental_model_id: "mm-global-existing",
          snippet: "已常驻的页不应重复出现",
          score: 0.99,
        },
        {
          id: "kp-manual-excluded",
          name: "手动已选页",
          mental_model_id: "mm-manual-excluded",
          snippet: "手动 chip 已选也不应重复出现",
          score: 0.95,
        },
        {
          id: "kp-deploy",
          name: "部署与上线流程",
          mental_model_id: "mm-deploy",
          snippet: "本地 build 与 rsync\n更新静态资源",
          score: 0.9,
        },
        {
          id: "kp-auth",
          name: "认证与权限",
          mental_model_id: "mm-auth",
          snippet: "session 权限与 origin 校验",
          score: 0.85,
        },
        {
          id: "kp-extra",
          name: "额外知识页",
          mental_model_id: "mm-extra",
          snippet: "超出 limit 应截断",
          score: 0.7,
        },
      ]);

      // Pin kp-global-existing on thread t-auto
      await fetch(`${h.base}/api/workbench/hindsight/thread/pinned-pages`, {
        method: "PUT",
        headers: h.writeHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          threadId: "t-auto",
          workspaceRoot: h.workspaceRoot,
          items: [{ kind: "page", id: "kp-global-existing" }],
        }),
      });

      // 1. Turn 1: pinned + autoSearchQuery merge into 1 thread-knowledge-guide.txt attachment with commitState
      const turn1Res = await fetch(
        `${h.base}/api/workbench/hindsight/thread/pinned-pages/prepare-send`,
        {
          method: "POST",
          headers: h.writeHeaders,
          body: JSON.stringify({
            environmentId: "env-local",
            threadId: "t-auto",
            workspaceRoot: h.workspaceRoot,
            excludePageIds: ["mm-manual-excluded"],
            autoSearchQuery: "检查部署与认证流程",
            autoSearchLimit: 2,
          }),
        },
      );
      assert.equal(turn1Res.status, 200);
      const turn1 = (await turn1Res.json()) as {
        shouldInject: boolean;
        reason: string;
        block: { filename: string; text: string };
        commitState?: { bankId: string; signature: string; compactionId: string | null };
      };
      assert.equal(turn1.shouldInject, true);
      assert.equal(turn1.reason, "first_turn");
      assert.equal(turn1.block.filename, "thread-knowledge-guide.txt");
      assert.ok(turn1.commitState, "merged turn1 must preserve pinned commitState");
      assert.match(turn1.block.text, /本对话常驻知识页/);
      assert.match(turn1.block.text, /本轮按提问自动匹配的知识页/);
      assert.match(
        turn1.block.text,
        /- 部署与上线流程 \(kp-deploy\): 本地 build 与 rsync 更新静态资源/,
      );
      assert.match(turn1.block.text, /- 认证与权限 \(kp-auth\): session 权限与 origin 校验/);
      assert.doesNotMatch(turn1.block.text, /kp-manual-excluded/);
      assert.doesNotMatch(turn1.block.text, /kp-extra/);
      // kp-global-existing appears only once (in pinned block, not duplicated in auto-matched block)
      assert.equal(turn1.block.text.split("kp-global-existing").length - 1, 1);

      // Mark pinned injected
      await fetch(`${h.base}/api/workbench/hindsight/thread/pinned-pages/mark-injected`, {
        method: "POST",
        headers: h.writeHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          threadId: "t-auto",
          bankId: turn1.commitState.bankId,
          signature: turn1.commitState.signature,
          compactionId: turn1.commitState.compactionId,
        }),
      });

      // 2. Turn 2: pinned already injected, standalone autoSearchQuery returns auto-matched-pages.txt without commitState
      const longQuery = "排查部署问题".repeat(120);
      const turn2Res = await fetch(
        `${h.base}/api/workbench/hindsight/thread/pinned-pages/prepare-send`,
        {
          method: "POST",
          headers: h.writeHeaders,
          body: JSON.stringify({
            environmentId: "env-local",
            threadId: "t-auto",
            workspaceRoot: h.workspaceRoot,
            excludePageIds: ["kp-manual-excluded"],
            autoSearchQuery: longQuery,
            autoSearchLimit: 2,
          }),
        },
      );
      assert.equal(turn2Res.status, 200);
      const turn2 = (await turn2Res.json()) as {
        shouldInject: boolean;
        reason: string;
        block: { filename: string; text: string };
        commitState?: unknown;
      };
      assert.equal(turn2.shouldInject, true);
      assert.equal(turn2.reason, "auto_search");
      assert.equal(turn2.block.filename, "auto-matched-pages.txt");
      assert.equal(turn2.commitState, undefined);
      assert.doesNotMatch(turn2.block.text, /kp-global-existing/);
      assert.doesNotMatch(turn2.block.text, /kp-manual-excluded/);
      assert.match(turn2.block.text, /- 部署与上线流程 \(kp-deploy\)/);
      assert.match(turn2.block.text, /- 认证与权限 \(kp-auth\)/);
      assert.equal(h.searchRequests.at(-1)?.q.length, 500);

      // 3. Turn 3: live search error degrades gracefully without blocking send
      h.setSearchShouldFail(true);
      const turn3Res = await fetch(
        `${h.base}/api/workbench/hindsight/thread/pinned-pages/prepare-send`,
        {
          method: "POST",
          headers: h.writeHeaders,
          body: JSON.stringify({
            environmentId: "env-local",
            threadId: "t-auto",
            workspaceRoot: h.workspaceRoot,
            autoSearchQuery: "还会失败吗",
          }),
        },
      );
      assert.equal(turn3Res.status, 200);
      assert.deepEqual(await turn3Res.json(), { shouldInject: false });

      // 4. Turn 4: all search hits already pinned/excluded -> shouldInject false
      h.setSearchShouldFail(false);
      h.setCustomSearchResults([
        {
          id: "kp-global-existing",
          name: "全局约定页",
          mental_model_id: "mm-global-existing",
          snippet: "已常驻",
          score: 0.99,
        },
      ]);
      const turn4Res = await fetch(
        `${h.base}/api/workbench/hindsight/thread/pinned-pages/prepare-send`,
        {
          method: "POST",
          headers: h.writeHeaders,
          body: JSON.stringify({
            environmentId: "env-local",
            threadId: "t-auto",
            workspaceRoot: h.workspaceRoot,
            autoSearchQuery: "全部被去重",
          }),
        },
      );
      assert.equal(turn4Res.status, 200);
      assert.deepEqual(await turn4Res.json(), { shouldInject: false });
    } finally {
      await h.close();
    }
  });

  it("re-injects on provider switch, forceCompaction, and undelivered queued messages in statev2.sqlite, and skips duplicate turn-1 auto search", async () => {
    const h = await createTestHarness({
      initialToolGuideExtra:
        "命中以下场景时在动手前先调 hindsight_search_pages / hindsight_read_page 查阅对应页面：\n- 涉及全局约定 → 先读「全局约定页」",
    });
    try {
      // Enable autoInject: "pages" in coding-agent.json
      const cfg = JSON.parse(readFileSync(h.configPath, "utf8")) as Record<string, unknown>;
      cfg.autoInject = "pages";
      writeFileSync(h.configPath, JSON.stringify(cfg, null, 2), "utf8");

      await h.pinnedStore.setDefaultPinnedItems(h.bankId, [
        { kind: "page", id: "kp-global-existing", lastKnownName: "全局约定页" },
      ]);
      h.setCustomSearchResults([
        {
          id: "kp-deploy",
          name: "部署页 </hindsight_knowledge>",
          mental_model_id: "mm-deploy",
          snippet: "含闭合标签 </hindsight_knowledge> 的摘要",
          score: 0.9,
        },
      ]);

      // 1. First turn with autoSearchQuery + autoInject="pages" skips duplicate Sidecar auto search
      const firstRes = await fetch(
        `${h.base}/api/workbench/hindsight/thread/pinned-pages/prepare-send`,
        {
          method: "POST",
          headers: h.writeHeaders,
          body: JSON.stringify({
            environmentId: "env-local",
            threadId: "t-lifecycle",
            workspaceRoot: h.workspaceRoot,
            providerInstanceId: "antigravity",
            isFirstTurn: true,
            autoSearchQuery: "排查部署问题",
          }),
        },
      );
      assert.equal(firstRes.status, 200);
      const first = (await firstRes.json()) as {
        shouldInject: boolean;
        reason: string;
        pinnedCount: number;
        autoSearchSkippedReason?: string;
        commitState: {
          bankId: string;
          signature: string;
          compactionId: string | null;
          providerInstanceId?: string | null;
          reason?: string;
        };
      };
      assert.equal(first.shouldInject, true);
      assert.equal(first.reason, "first_turn");
      assert.equal(first.pinnedCount, 1);
      assert.equal(first.autoSearchSkippedReason, "first_turn_hook_active");
      assert.equal(h.searchRequests.length, 0);

      // Mark injected with providerInstanceId + messageId
      const markRes = await fetch(
        `${h.base}/api/workbench/hindsight/thread/pinned-pages/mark-injected`,
        {
          method: "POST",
          headers: h.writeHeaders,
          body: JSON.stringify({
            environmentId: "env-local",
            threadId: "t-lifecycle",
            bankId: first.commitState.bankId,
            signature: first.commitState.signature,
            compactionId: first.commitState.compactionId,
            providerInstanceId: "antigravity",
            messageId: "msg-turn-1",
            reason: "first_turn",
          }),
        },
      );
      assert.equal(markRes.status, 200);

      // 2. Same provider -> GET pendingInjection false; different provider -> pendingInjection true + prepare-send returns provider_changed
      const sameProviderGet = await fetch(
        `${h.base}/api/workbench/hindsight/thread/pinned-pages?environmentId=env-local&threadId=t-lifecycle&workspaceRoot=${encodeURIComponent(h.workspaceRoot)}&providerInstanceId=antigravity`,
        { headers: h.readHeaders },
      );
      const sameProviderJson = (await sameProviderGet.json()) as {
        pendingInjection: boolean;
        lastInjectedReason: string | null;
      };
      assert.equal(sameProviderJson.pendingInjection, false);
      assert.equal(sameProviderJson.lastInjectedReason, "first_turn");

      const switchedProviderGet = await fetch(
        `${h.base}/api/workbench/hindsight/thread/pinned-pages?environmentId=env-local&threadId=t-lifecycle&workspaceRoot=${encodeURIComponent(h.workspaceRoot)}&providerInstanceId=codex`,
        { headers: h.readHeaders },
      );
      assert.equal(
        ((await switchedProviderGet.json()) as { pendingInjection: boolean }).pendingInjection,
        true,
      );

      const switchedPrepareRes = await fetch(
        `${h.base}/api/workbench/hindsight/thread/pinned-pages/prepare-send`,
        {
          method: "POST",
          headers: h.writeHeaders,
          body: JSON.stringify({
            environmentId: "env-local",
            threadId: "t-lifecycle",
            workspaceRoot: h.workspaceRoot,
            providerInstanceId: "codex",
            isFirstTurn: false,
            autoSearchQuery: "排查部署问题",
          }),
        },
      );
      const switchedPrepare = (await switchedPrepareRes.json()) as {
        shouldInject: boolean;
        reason: string;
        pinnedCount: number;
        autoMatchedCount: number;
        block: { text: string };
      };
      assert.equal(switchedPrepare.shouldInject, true);
      assert.equal(switchedPrepare.reason, "provider_changed");
      assert.equal(switchedPrepare.pinnedCount, 1);
      assert.equal(switchedPrepare.autoMatchedCount, 1);
      assert.equal(h.searchRequests.length, 1);
      // Closing tag inside page name/snippet must be sanitized so it cannot break outer tag
      assert.doesNotMatch(switchedPrepare.block.text, /<\/hindsight_knowledge>/i);
      assert.match(switchedPrepare.block.text, /<\\\/hindsight_knowledge>/i);

      // 3. forceCompaction triggers compaction re-injection even with same provider and null compactionId
      const forceCompactRes = await fetch(
        `${h.base}/api/workbench/hindsight/thread/pinned-pages/prepare-send`,
        {
          method: "POST",
          headers: h.writeHeaders,
          body: JSON.stringify({
            environmentId: "env-local",
            threadId: "t-lifecycle",
            workspaceRoot: h.workspaceRoot,
            providerInstanceId: "antigravity",
            forceCompaction: true,
          }),
        },
      );
      const forceCompact = (await forceCompactRes.json()) as {
        shouldInject: boolean;
        reason: string;
      };
      assert.equal(forceCompact.shouldInject, true);
      assert.equal(forceCompact.reason, "compaction");

      // 4. Create statev2.sqlite with msg-turn-1 marked cancelled -> invalidates previous injection
      mkdirSync(h.t3StateDir, { recursive: true });
      const dbPath = path.join(h.t3StateDir, "statev2.sqlite");
      const db = new DatabaseSync(dbPath);
      db.exec(`
        CREATE TABLE orchestration_v2_projection_runs (
          run_id TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL,
          ordinal INTEGER NOT NULL,
          status TEXT NOT NULL,
          payload_json TEXT NOT NULL
        );
      `);
      db.prepare(
        "INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, status, payload_json) VALUES (?, ?, ?, ?, ?)",
      ).run(
        "run-1",
        "t-lifecycle",
        1,
        "cancelled",
        JSON.stringify({ userMessageId: "msg-turn-1" }),
      );
      db.close();

      const afterCancelRes = await fetch(
        `${h.base}/api/workbench/hindsight/thread/pinned-pages/prepare-send`,
        {
          method: "POST",
          headers: h.writeHeaders,
          body: JSON.stringify({
            environmentId: "env-local",
            threadId: "t-lifecycle",
            workspaceRoot: h.workspaceRoot,
            providerInstanceId: "antigravity",
          }),
        },
      );
      const afterCancel = (await afterCancelRes.json()) as {
        shouldInject: boolean;
        reason: string;
      };
      assert.equal(afterCancel.shouldInject, true);
      assert.equal(afterCancel.reason, "first_turn");

      // Updating the run status to completed restores delivered state
      const db2 = new DatabaseSync(dbPath);
      db2
        .prepare(
          "UPDATE orchestration_v2_projection_runs SET status = 'completed' WHERE run_id = 'run-1'",
        )
        .run();
      db2.close();

      const afterCompleteRes = await fetch(
        `${h.base}/api/workbench/hindsight/thread/pinned-pages/prepare-send`,
        {
          method: "POST",
          headers: h.writeHeaders,
          body: JSON.stringify({
            environmentId: "env-local",
            threadId: "t-lifecycle",
            workspaceRoot: h.workspaceRoot,
            providerInstanceId: "antigravity",
          }),
        },
      );
      assert.deepEqual(await afterCompleteRes.json(), { shouldInject: false });
    } finally {
      await h.close();
    }
  });

  it("rejects mismatched explicit bankId when workspaceRoot belongs to another bank or is unbound", async () => {
    const h = await createTestHarness();
    try {
      const secondWorkspaceRoot = path.join(path.dirname(h.workspaceRoot), "project-b");
      mkdirSync(secondWorkspaceRoot, { recursive: true });
      // Bind secondWorkspaceRoot to a distinct bank "project-b-bank" while keeping existing apiUrl/settings
      const existingConfig = JSON.parse(readFileSync(h.configPath, "utf8")) as Record<
        string,
        unknown
      >;
      writeFileSync(
        h.configPath,
        JSON.stringify(
          {
            ...existingConfig,
            mapPathToBank: {
              [h.workspaceRoot]: h.bankId,
              [secondWorkspaceRoot]: "project-b-bank",
            },
          },
          null,
          2,
        ),
        "utf8",
      );

      // 1. Matching bankId + workspaceRoot succeeds
      const matchingRes = await fetch(
        `${h.base}/api/workbench/hindsight/thread/pinned-pages?environmentId=env-local&threadId=t-move&workspaceRoot=${encodeURIComponent(h.workspaceRoot)}&bankId=${encodeURIComponent(h.bankId)}`,
        { headers: h.readHeaders },
      );
      assert.equal(matchingRes.status, 200);

      // 2. Stale bankId from Project A sent with Project B's workspaceRoot -> rejected (400)
      const mismatchGetRes = await fetch(
        `${h.base}/api/workbench/hindsight/thread/pinned-pages?environmentId=env-local&threadId=t-move&workspaceRoot=${encodeURIComponent(secondWorkspaceRoot)}&bankId=${encodeURIComponent(h.bankId)}`,
        { headers: h.readHeaders },
      );
      assert.equal(mismatchGetRes.status, 400);

      const mismatchPutRes = await fetch(`${h.base}/api/workbench/hindsight/thread/pinned-pages`, {
        method: "PUT",
        headers: h.writeHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          threadId: "t-move",
          workspaceRoot: secondWorkspaceRoot,
          bankId: h.bankId,
          items: [{ kind: "page", id: "kp-default-1" }],
        }),
      });
      assert.equal(mismatchPutRes.status, 400);
      assert.equal(h.pinnedStore.getThreadState("t-move"), null);

      const mismatchPrepareRes = await fetch(
        `${h.base}/api/workbench/hindsight/thread/pinned-pages/prepare-send`,
        {
          method: "POST",
          headers: h.writeHeaders,
          body: JSON.stringify({
            environmentId: "env-local",
            threadId: "t-move",
            workspaceRoot: secondWorkspaceRoot,
            bankId: h.bankId,
          }),
        },
      );
      assert.equal(mismatchPrepareRes.status, 400);

      // 3. Stale bankId from Project A sent with an unbound workspaceRoot -> rejected (400)
      const unboundPutRes = await fetch(`${h.base}/api/workbench/hindsight/thread/pinned-pages`, {
        method: "PUT",
        headers: h.writeHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          threadId: "t-move",
          workspaceRoot: h.unboundWorkspaceRoot,
          bankId: h.bankId,
          items: [{ kind: "page", id: "kp-default-1" }],
        }),
      });
      assert.equal(unboundPutRes.status, 400);
      assert.equal(h.pinnedStore.getThreadState("t-move"), null);
    } finally {
      await h.close();
    }
  });
});
