import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, it } from "node:test";

import type { SidecarConfig } from "../src/config.ts";
import { SidecarError } from "../src/errors.ts";
import { HindsightClient } from "../src/memory/hindsightClient.ts";
import {
  DEFAULT_FULL_REFRESH_CRON,
  ProjectMemoryService,
  defaultBankIdForWorkspace,
  extractConsultScenarioFromToolGuide,
  extractFolderConsultScenarioFromToolGuide,
  isPluginDefaultTrigger,
  resolveHourlyHashedCron,
  updateFolderToolGuideExtraRouting,
  updateToolGuideExtraRouting,
} from "../src/memory/projectMemory.ts";
import { handleProjectMemoryRoute } from "../src/memory/projectMemoryRoutes.ts";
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

async function readBodyJson(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return null;
  return JSON.parse(raw);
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
  trigger: {
    refresh_cron: string | null;
    fact_types: string[];
    tags_match: string;
  } | null;
  body?: string;
  max_tokens?: number;
  document_tokens?: number | null;
  document_budget?: number | null;
  delta_operations_skipped?: unknown[] | null;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("ProjectMemoryService", () => {
  it("reports unbound, bound, scratch, and external folder statuses from local config", async () => {
    const homeDir = createTempDir("t3-pm-status-");
    const t3StateDir = path.join(homeDir, ".t3", "userdata");
    const configPath = path.join(homeDir, ".hindsight", "coding-agent.json");
    const workspaceRoot = path.join(homeDir, "projects", "suite");
    const insideRepo = path.join(workspaceRoot, "suite-api");
    const externalRepo = path.join(homeDir, "other", "shared-lib");
    mkdirSync(workspaceRoot, { recursive: true });

    const service = new ProjectMemoryService({
      configPath,
      homeDir,
      t3StateDir,
    });

    const unboundStatus = await service.getProjectStatus({
      workspaceRoot,
      repoPaths: [insideRepo, externalRepo, "~/other/extra-lib"],
    });
    assert.equal(unboundStatus.workspaceRoot, workspaceRoot);
    assert.equal(unboundStatus.isScratch, false);
    assert.equal(unboundStatus.bound, false);
    assert.equal(unboundStatus.bankId, null);
    assert.equal(unboundStatus.defaultBankId, "coding-agent::suite");
    assert.equal(unboundStatus.worktreePath, path.join(homeDir, ".t3", "worktrees", "suite"));
    assert.equal(unboundStatus.worktreeMapped, false);
    assert.deepEqual(unboundStatus.retainTags, []);
    assert.equal(unboundStatus.hasExternalFolders, true);
    assert.deepEqual(unboundStatus.externalFolderPaths, [
      path.join(homeDir, "other", "extra-lib"),
      externalRepo,
    ]);

    await service.bindProject({ workspaceRoot });
    const boundStatus = await service.getProjectStatus({
      workspaceRoot,
      repoPaths: [insideRepo],
    });
    assert.equal(boundStatus.bound, true);
    assert.equal(boundStatus.bankId, "coding-agent::suite");
    assert.equal(boundStatus.worktreeMapped, true);
    assert.deepEqual(boundStatus.retainTags, ["project:{gitProject}"]);
    assert.equal(boundStatus.hasExternalFolders, false);
    assert.deepEqual(boundStatus.externalFolderPaths, []);

    const scratchRoot = path.join(homeDir, ".t3", "scratch", "2026-12-02-tmp");
    const scratchStatus = await service.getProjectStatus({ workspaceRoot: scratchRoot });
    assert.equal(scratchStatus.isScratch, true);
    assert.equal(scratchStatus.bound, false);
    assert.equal(scratchStatus.bankId, null);
  });

  it("binds a multi-repo project, preserves unrelated config, and respects ensureMode", async () => {
    const homeDir = createTempDir("t3-pm-home-");
    const t3StateDir = path.join(homeDir, ".t3", "userdata");
    const configPath = path.join(homeDir, ".hindsight", "coding-agent.json");
    mkdirSync(path.dirname(configPath), { recursive: true });
    writeFileSync(
      configPath,
      JSON.stringify(
        {
          apiUrl: "http://127.0.0.1:8888",
          apiToken: "synthetic-test-token-do-not-use",
          autoInject: "recall",
          mapPathToBank: {
            [path.join(homeDir, ".t3", "scratch")]: "coding-agent::t3-scratch",
          },
        },
        null,
        2,
      ),
      { mode: 0o600 },
    );

    const workspaceRoot = path.join(homeDir, "projects", "team-alpha");
    mkdirSync(workspaceRoot, { recursive: true });

    const service = new ProjectMemoryService({
      configPath,
      homeDir,
      t3StateDir,
    });

    assert.equal(defaultBankIdForWorkspace(workspaceRoot), "coding-agent::team-alpha");

    const bound = await service.bindProject({ workspaceRoot, ensureMode: true });
    assert.equal(bound.changed, true);
    assert.equal(bound.skippedReason, null);
    assert.equal(bound.status.bound, true);
    assert.equal(bound.status.bankId, "coding-agent::team-alpha");
    assert.equal(bound.status.worktreeMapped, true);
    assert.deepEqual(bound.status.retainTags, ["project:{gitProject}"]);

    const written = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
    assert.equal(written.apiToken, "synthetic-test-token-do-not-use");
    assert.equal(written.autoInject, "recall");
    assert.equal(statSync(configPath).mode & 0o777, 0o600);

    const second = await service.bindProject({
      workspaceRoot,
      bankId: "coding-agent::override-attempt",
      ensureMode: true,
    });
    assert.equal(second.changed, false);
    assert.equal(second.skippedReason, "already_mapped");
    assert.equal(second.status.bankId, "coding-agent::team-alpha");

    const scratchRoot = path.join(homeDir, ".t3", "scratch", "2026-12-02-tmp");
    const scratch = await service.bindProject({ workspaceRoot: scratchRoot, ensureMode: true });
    assert.equal(scratch.changed, false);
    assert.equal(scratch.skippedReason, "scratch");
    assert.equal(scratch.status.isScratch, true);
  });

  it("renames bank, cleans up unused default retainTags entry, and unbinds cleanly without dropping custom bank settings", async () => {
    const homeDir = createTempDir("t3-pm-unbind-");
    const t3StateDir = path.join(homeDir, ".t3", "userdata");
    const configPath = path.join(homeDir, ".hindsight", "coding-agent.json");
    const workspaceRoot = path.join(homeDir, "projects", "demo-app");
    mkdirSync(workspaceRoot, { recursive: true });

    const service = new ProjectMemoryService({
      configPath,
      homeDir,
      t3StateDir,
    });

    await service.bindProject({ workspaceRoot });
    const renamed = await service.bindProject({
      workspaceRoot,
      bankId: "coding-agent::custom-demo",
    });
    assert.equal(renamed.changed, true);
    assert.equal(renamed.status.bankId, "coding-agent::custom-demo");
    assert.equal(renamed.status.worktreeMapped, true);

    const afterRename = JSON.parse(readFileSync(configPath, "utf8")) as {
      mapPathToBank?: Record<string, string>;
      banks?: Record<string, Record<string, unknown>>;
    };
    assert.equal(afterRename.banks?.["coding-agent::demo-app"], undefined);
    assert.deepEqual(afterRename.banks?.["coding-agent::custom-demo"]?.retainTags, [
      "project:{gitProject}",
    ]);
    assert.equal(
      afterRename.mapPathToBank?.[path.join(homeDir, ".t3", "worktrees", "demo-app")],
      "coding-agent::custom-demo",
    );

    afterRename.banks!["coding-agent::custom-demo"]!.customNote = "keep-me";
    writeFileSync(configPath, JSON.stringify(afterRename, null, 2), "utf8");

    const unbound = await service.unbindProject({ workspaceRoot });
    assert.equal(unbound.changed, true);
    assert.equal(unbound.removedBankId, "coding-agent::custom-demo");
    assert.equal(unbound.status.bound, false);
    assert.equal(unbound.status.bankId, null);
    assert.equal(unbound.status.worktreeMapped, false);

    const afterUnbind = JSON.parse(readFileSync(configPath, "utf8")) as {
      mapPathToBank?: Record<string, string>;
      banks?: Record<string, Record<string, unknown>>;
    };
    assert.equal(afterUnbind.mapPathToBank?.[workspaceRoot], undefined);
    assert.equal(
      afterUnbind.mapPathToBank?.[path.join(homeDir, ".t3", "worktrees", "demo-app")],
      undefined,
    );
    assert.equal(afterUnbind.banks?.["coding-agent::custom-demo"]?.customNote, "keep-me");
  });

  it("returns 404 not_found for removed project/seed route", async () => {
    const homeDir = createTempDir("t3-pm-route-");
    const t3StateDir = path.join(homeDir, ".t3", "userdata");
    const configPath = path.join(homeDir, ".hindsight", "coding-agent.json");
    const workspaceRoot = path.join(homeDir, "projects", "route-proj");
    mkdirSync(workspaceRoot, { recursive: true });

    const service = new ProjectMemoryService({
      configPath,
      homeDir,
      t3StateDir,
    });

    const stream = Readable.from([
      Buffer.from(
        JSON.stringify({
          environmentId: "env-local",
          workspaceRoot,
        }),
        "utf8",
      ),
    ]) as Readable & Partial<IncomingMessage>;
    stream.method = "POST";
    stream.headers = { "content-type": "application/json" };

    const emitter = new EventEmitter();
    const fakeResponse = Object.assign(emitter, {
      statusCode: 0,
      writableEnded: false,
      setHeader: () => fakeResponse,
      end: () => {
        fakeResponse.writableEnded = true;
        return fakeResponse;
      },
    });

    await assert.rejects(
      () =>
        handleProjectMemoryRoute(
          "project/seed",
          stream as IncomingMessage,
          fakeResponse as unknown as ServerResponse,
          new URL("http://127.0.0.1/api/workbench/hindsight/project/seed"),
          service,
          {
            requireSessionScope: async () => "session-1",
            requireLocalEnv: async () => {},
            requireJsonContentType: () => {},
          },
        ),
      (error: unknown) => {
        assert.ok(error instanceof SidecarError);
        assert.equal(error.status, 404);
        assert.equal(error.code, "not_found");
        return true;
      },
    );
  });

  it("manages custom pages and user folders with Initiatives/default filtering, root-only customPages anti-duplication, and toolGuideExtra sync", async () => {
    const homeDir = createTempDir("t3-pm-pages-");
    const t3StateDir = path.join(homeDir, ".t3", "userdata");
    const configPath = path.join(homeDir, ".hindsight", "coding-agent.json");
    const workspaceRoot = path.join(homeDir, "agent");
    mkdirSync(workspaceRoot, { recursive: true });
    mkdirSync(path.dirname(configPath), { recursive: true });

    let seq = 100;
    const nodes = new Map<string, FakeNode>();
    const seedNode = (node: FakeNode) => {
      nodes.set(node.id, node);
    };

    // 5 built-in default pages + Initiatives folder with child + 1 existing root custom page
    seedNode({
      id: "kp-default-1",
      kind: "page",
      name: "Component map",
      parent_id: null,
      mental_model_id: "mm-def-1",
      managed: false,
      description: "default 1",
      tags: [],
      timestamp: "2026-12-04T09:00:00Z",
      is_stale: false,
      last_refresh_failed_at: null,
      trigger: null,
    });
    seedNode({
      id: "kp-default-2",
      kind: "page",
      name: "Core concepts",
      parent_id: null,
      mental_model_id: "mm-def-2",
      managed: false,
      description: "default 2",
      tags: [],
      timestamp: "2026-12-04T09:00:00Z",
      is_stale: false,
      last_refresh_failed_at: null,
      trigger: null,
    });
    seedNode({
      id: "kp-default-3",
      kind: "page",
      name: "Conventions and patterns",
      parent_id: null,
      mental_model_id: "mm-def-3",
      managed: false,
      description: "default 3",
      tags: [],
      timestamp: "2026-12-04T09:00:00Z",
      is_stale: false,
      last_refresh_failed_at: null,
      trigger: null,
    });
    seedNode({
      id: "kp-default-4",
      kind: "page",
      name: "Key decisions and rationale",
      parent_id: null,
      mental_model_id: "mm-def-4",
      managed: false,
      description: "default 4",
      tags: [],
      timestamp: "2026-12-04T09:00:00Z",
      is_stale: false,
      last_refresh_failed_at: null,
      trigger: null,
    });
    seedNode({
      id: "kp-default-5",
      kind: "page",
      name: "Initiatives and enhancements",
      parent_id: null,
      mental_model_id: "mm-def-5",
      managed: false,
      description: "default 5",
      tags: [],
      timestamp: "2026-12-04T09:00:00Z",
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
      timestamp: "2026-12-04T09:00:00Z",
      is_stale: false,
      last_refresh_failed_at: null,
      trigger: null,
    });
    seedNode({
      id: "kp-init-child",
      kind: "page",
      name: "Some tracked initiative",
      parent_id: "kf-init",
      mental_model_id: "mm-init-child",
      managed: false,
      description: "init child",
      tags: [],
      timestamp: "2026-12-04T09:00:00Z",
      is_stale: false,
      last_refresh_failed_at: null,
      trigger: null,
    });
    seedNode({
      id: "kp-custom-1",
      kind: "page",
      name: "T3 工作台开发与上线约定",
      parent_id: null,
      mental_model_id: "mm-custom-1",
      managed: false,
      description: "总结 T3 二开规范。 此库多项目共用。",
      tags: [],
      timestamp: "2026-12-04T10:36:45Z",
      is_stale: true,
      last_refresh_failed_at: null,
      trigger: {
        refresh_cron: "36 * * * *",
        fact_types: ["world", "experience", "observation"],
        tags_match: "all",
      },
      body: "# T3 开发约定\n\n不要修改 apps/server。",
      max_tokens: 4096,
    });

    const buildTree = (parentId: string | null): unknown[] =>
      [...nodes.values()]
        .filter((node) => node.parent_id === parentId)
        .map((node) => ({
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
          children: node.kind === "folder" ? buildTree(node.id) : [],
        }));

    const refreshCalls: Array<{ readonly mmId: string; readonly body: unknown }> = [];
    const createPageBodies: Array<Record<string, unknown>> = [];
    const patchNodeBodies: Array<{
      readonly nodeId: string;
      readonly body: Record<string, unknown>;
    }> = [];
    const deletedNodeIds: string[] = [];

    const fakeHindsight = http.createServer(async (req, res) => {
      const url = req.url ?? "/";
      const body = (await readBodyJson(req)) as Record<string, unknown> | null;
      const bankPrefix = `/v1/default/banks/${encodeURIComponent("主工作区")}`;

      if (req.method === "GET" && url === `${bankPrefix}/pages/tree`) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ roots: buildTree(null) }));
        return;
      }

      if (req.method === "GET" && url.startsWith(`${bankPrefix}/pages/`)) {
        const pageId = decodeURIComponent(url.slice(`${bankPrefix}/pages/`.length));
        const node = nodes.get(pageId);
        if (!node || node.kind !== "page") {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ detail: "not found" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: node.id,
            name: node.name,
            type: "page",
            description: node.description,
            tags: node.tags,
            timestamp: node.timestamp,
            body: node.body ?? "",
            markdown: `---\nid: "${node.id}"\ntitle: "${node.name}"\n---\n\n${node.body ?? "No content yet."}`,
          }),
        );
        return;
      }

      if (req.method === "GET" && url.startsWith(`${bankPrefix}/mental-models/`)) {
        const mmId = decodeURIComponent(url.slice(`${bankPrefix}/mental-models/`.length));
        const node = [...nodes.values()].find((entry) => entry.mental_model_id === mmId);
        if (!node) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ detail: "not found" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        const hasReflectMeta =
          node.document_tokens !== undefined ||
          node.document_budget !== undefined ||
          node.delta_operations_skipped !== undefined;
        res.end(
          JSON.stringify({
            id: mmId,
            bank_id: "主工作区",
            name: node.name,
            source_query: node.description,
            content: node.body ?? "",
            tags: node.tags,
            max_tokens: node.max_tokens ?? 4096,
            ...(hasReflectMeta
              ? {
                  reflect_response: {
                    document_tokens: node.document_tokens ?? null,
                    document_budget: node.document_budget ?? null,
                    delta_operations_skipped: node.delta_operations_skipped ?? [],
                  },
                }
              : {}),
            trigger: node.trigger,
            last_refreshed_at: node.timestamp,
            last_memory_seen_at: node.timestamp,
            last_refresh_failed_at: node.last_refresh_failed_at,
            last_full_refreshed_at: node.timestamp,
            created_at: "2026-12-04T09:58:00Z",
            is_stale: node.is_stale,
          }),
        );
        return;
      }

      if (req.method === "POST" && url === `${bankPrefix}/pages/folders`) {
        seq += 1;
        const folder: FakeNode = {
          id: `kf-${seq}`,
          kind: "folder",
          name: String(body?.name ?? ""),
          parent_id: typeof body?.parent_id === "string" ? body.parent_id : null,
          mental_model_id: null,
          managed: false,
          description: null,
          tags: [],
          timestamp: "2026-12-04T11:00:00Z",
          is_stale: false,
          last_refresh_failed_at: null,
          trigger: null,
        };
        nodes.set(folder.id, folder);
        res.writeHead(201, { "content-type": "application/json" });
        res.end(JSON.stringify({ ...folder, children: [] }));
        return;
      }

      if (req.method === "POST" && url === `${bankPrefix}/pages`) {
        createPageBodies.push(body ?? {});
        seq += 1;
        const page: FakeNode = {
          id: `kp-${seq}`,
          kind: "page",
          name: String(body?.name ?? ""),
          parent_id: typeof body?.parent_id === "string" ? body.parent_id : null,
          mental_model_id: `mm-${seq}`,
          managed: false,
          description: String(body?.source_query ?? ""),
          tags: Array.isArray(body?.tags) ? (body.tags as string[]) : [],
          timestamp: null,
          is_stale: false,
          last_refresh_failed_at: null,
          trigger: (body?.trigger as FakeNode["trigger"]) ?? null,
          body: "",
          max_tokens: typeof body?.max_tokens === "number" ? body.max_tokens : 4096,
        };
        nodes.set(page.id, page);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            page_id: page.id,
            mental_model_id: page.mental_model_id,
            operation_id: `op-${seq}`,
          }),
        );
        return;
      }

      if (req.method === "PATCH" && url.startsWith(`${bankPrefix}/pages/nodes/`)) {
        const nodeId = decodeURIComponent(url.slice(`${bankPrefix}/pages/nodes/`.length));
        const node = nodes.get(nodeId);
        if (!node) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ detail: "not found" }));
          return;
        }
        patchNodeBodies.push({ nodeId, body: body ?? {} });
        if (typeof body?.name === "string") node.name = body.name;
        if ("parent_id" in (body ?? {})) {
          node.parent_id = typeof body?.parent_id === "string" ? body.parent_id : null;
        }
        if (typeof body?.source_query === "string") node.description = body.source_query;
        if (Array.isArray(body?.tags)) node.tags = body.tags as string[];
        if (typeof body?.max_tokens === "number") node.max_tokens = body.max_tokens;
        if (body?.trigger && typeof body.trigger === "object") {
          const t = body.trigger as Record<string, unknown>;
          node.trigger = {
            refresh_cron:
              typeof t.refresh_cron === "string"
                ? t.refresh_cron
                : (node.trigger?.refresh_cron ?? null),
            fact_types: node.trigger?.fact_types ?? ["world", "experience", "observation"],
            tags_match: node.trigger?.tags_match ?? "all",
          };
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ...node, children: [] }));
        return;
      }

      if (req.method === "DELETE" && url.startsWith(`${bankPrefix}/pages/nodes/`)) {
        const nodeId = decodeURIComponent(url.slice(`${bankPrefix}/pages/nodes/`.length));
        deletedNodeIds.push(nodeId);
        const deleteRecursive = (id: string) => {
          const childIds: string[] = [];
          for (const child of nodes.values()) {
            if (child.parent_id === id) childIds.push(child.id);
          }
          for (const childId of childIds) {
            deleteRecursive(childId);
          }
          nodes.delete(id);
        };
        deleteRecursive(nodeId);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({}));
        return;
      }

      if (
        req.method === "POST" &&
        url.startsWith(`${bankPrefix}/mental-models/`) &&
        url.endsWith("/refresh")
      ) {
        const mmId = decodeURIComponent(
          url.slice(`${bankPrefix}/mental-models/`.length, -"/refresh".length),
        );
        refreshCalls.push({ mmId, body });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ operation_id: "op-refresh-1", status: "queued" }));
        return;
      }

      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ detail: "not found" }));
    });

    const hindsightListener = await listen(fakeHindsight);
    writeFileSync(
      configPath,
      JSON.stringify(
        {
          apiUrl: `http://127.0.0.1:${hindsightListener.port}`,
          apiToken: "synthetic-token",
          mapPathToBank: {
            [workspaceRoot]: "主工作区",
            [path.join(homeDir, ".t3", "worktrees", "agent")]: "主工作区",
          },
          banks: {
            主工作区: {
              retainTags: ["project:{gitProject}"],
              pageScope: "此库多项目共用。",
              toolGuideExtra:
                "通用提示保留。\n- 涉及 t3code 二开 → 先读「T3 工作台开发与上线约定」",
              customPages: {
                "T3 工作台开发与上线约定": {
                  source_query: "总结 T3 二开规范。",
                },
              },
            },
          },
        },
        null,
        2,
      ),
      { mode: 0o600 },
    );

    const hindsightClient = new HindsightClient({ configPath, homeDir });
    const projectMemory = new ProjectMemoryService({
      configPath,
      homeDir,
      t3StateDir,
      hindsight: hindsightClient,
    });
    const sidecarConfig: SidecarConfig = {
      host: "127.0.0.1",
      port: 0,
      t3ServerOrigin: "http://127.0.0.1:5733",
      t3StateDir,
      t3DatabasePath: path.join(homeDir, "statev2.sqlite"),
      workbenchDataDir: homeDir,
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
      projectMemory,
    });

    const sidecar = await listen(server);
    const base = `http://127.0.0.1:${sidecar.port}`;
    const postHeaders = {
      cookie: "t3_session=ok",
      origin: base,
      "content-type": "application/json",
    };

    const readConfig = () =>
      JSON.parse(readFileSync(configPath, "utf8")) as {
        banks: Record<
          string,
          {
            customPages?: Record<string, { source_query: string; tags?: string[] }>;
            toolGuideExtra?: string;
          }
        >;
      };

    try {
      // 1. List pages via worktree path: filters out 5 defaults & Initiatives folder/children
      const listRes = await fetch(
        `${base}/api/workbench/hindsight/project/pages?environmentId=env-local&workspaceRoot=${encodeURIComponent(path.join(homeDir, ".t3", "worktrees", "agent", "t3-worktree-1"))}`,
        { headers: { cookie: "t3_session=ok" } },
      );
      assert.equal(listRes.status, 200);
      const listJson = (await listRes.json()) as {
        bankId: string;
        tree: Array<{ kind: string; id: string; name: string }>;
        pages: Array<{
          id: string;
          name: string;
          sourceQuery: string;
          consultScenario: string;
          isStale: boolean;
          folderPath: string;
        }>;
      };
      assert.equal(listJson.bankId, "主工作区");
      assert.equal(listJson.pages.length, 1);
      assert.equal(listJson.pages[0]?.name, "T3 工作台开发与上线约定");
      assert.equal(listJson.pages[0]?.sourceQuery, "总结 T3 二开规范。");
      assert.equal(listJson.pages[0]?.consultScenario, "涉及 t3code 二开");
      assert.equal(listJson.pages[0]?.isStale, true);
      assert.equal(listJson.pages[0]?.folderPath, "");

      // 2. Get page detail
      const detailRes = await fetch(
        `${base}/api/workbench/hindsight/project/page?environmentId=env-local&bankId=${encodeURIComponent("主工作区")}&pageId=kp-custom-1`,
        { headers: { cookie: "t3_session=ok" } },
      );
      assert.equal(detailRes.status, 200);
      const detailJson = (await detailRes.json()) as {
        body: string;
        markdown: string;
        maxTokens: number;
        refreshCron: string;
        mentalModelId: string;
      };
      assert.ok(detailJson.body.includes("不要修改 apps/server"));
      assert.ok(detailJson.markdown.startsWith("---"));
      assert.equal(detailJson.maxTokens, 4096);
      assert.equal(detailJson.refreshCron, "36 * * * *");
      assert.equal(detailJson.mentalModelId, "mm-custom-1");

      // 3. Reject reserved names on page & folder create
      const reservedPageRes = await fetch(`${base}/api/workbench/hindsight/project/pages`, {
        method: "POST",
        headers: postHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          bankId: "主工作区",
          name: "Component map",
          sourceQuery: "invalid",
        }),
      });
      assert.equal(reservedPageRes.status, 400);

      const reservedFolderRes = await fetch(`${base}/api/workbench/hindsight/project/folders`, {
        method: "POST",
        headers: postHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          bankId: "主工作区",
          name: "Initiatives",
        }),
      });
      assert.equal(reservedFolderRes.status, 400);

      // 4. Create root custom page -> appends pageScope, sets hashed cron, writes customPages & toolGuideExtra
      const createRootRes = await fetch(`${base}/api/workbench/hindsight/project/pages`, {
        method: "POST",
        headers: postHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          bankId: "主工作区",
          name: "部署手册",
          sourceQuery: "总结本机服务部署与重启约定。",
          consultScenario: "涉及服务重启或发布",
          globalConsult: true,
          tags: ["ops"],
          maxTokens: 2048,
        }),
      });
      assert.equal(createRootRes.status, 200);
      const createRootJson = (await createRootRes.json()) as {
        page: { id: string; mentalModelId: string; refreshCron: string };
      };
      const rootPageId = createRootJson.page.id;
      assert.equal(
        createRootJson.page.refreshCron,
        resolveHourlyHashedCron("主工作区", "部署手册"),
      );
      assert.equal(
        createPageBodies[0]?.source_query,
        "总结本机服务部署与重启约定。 此库多项目共用。",
      );
      assert.equal(statSync(configPath).mode & 0o777, 0o600);
      const cfgAfterRootCreate = readConfig();
      assert.deepEqual(cfgAfterRootCreate.banks["主工作区"]?.customPages?.["部署手册"], {
        source_query: "总结本机服务部署与重启约定。",
        tags: ["ops"],
      });
      assert.ok(
        cfgAfterRootCreate.banks["主工作区"]?.toolGuideExtra?.includes(
          "- 涉及服务重启或发布 → 先读「部署手册」",
        ),
      );

      // 5. Create user folder & subfolder, then create page inside subfolder
      const folderRes = await fetch(`${base}/api/workbench/hindsight/project/folders`, {
        method: "POST",
        headers: postHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          bankId: "主工作区",
          name: "前端规范",
        }),
      });
      assert.equal(folderRes.status, 200);
      const folderId = ((await folderRes.json()) as { folder: { id: string } }).folder.id;

      const subFolderRes = await fetch(`${base}/api/workbench/hindsight/project/folders`, {
        method: "POST",
        headers: postHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          bankId: "主工作区",
          name: "弹窗",
          parentId: folderId,
        }),
      });
      assert.equal(subFolderRes.status, 200);
      const subFolderId = ((await subFolderRes.json()) as { folder: { id: string } }).folder.id;

      // Create page inside subfolder -> MUST NOT write to customPages, MUST write toolGuideExtra
      const nestedPageRes = await fetch(`${base}/api/workbench/hindsight/project/pages`, {
        method: "POST",
        headers: postHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          bankId: "主工作区",
          name: "弹窗交互细节",
          parentId: subFolderId,
          sourceQuery: "总结弹窗焦点与 Esc 行为。",
          consultScenario: "涉及弹窗叠层交互",
          globalConsult: true,
        }),
      });
      assert.equal(nestedPageRes.status, 200);
      const nestedPageJson = (await nestedPageRes.json()) as {
        page: { id: string; parentId: string; folderPath: string };
      };
      assert.equal(nestedPageJson.page.parentId, subFolderId);
      assert.equal(nestedPageJson.page.folderPath, "前端规范/弹窗");

      const cfgAfterNestedCreate = readConfig();
      assert.equal(
        cfgAfterNestedCreate.banks["主工作区"]?.customPages?.["弹窗交互细节"],
        undefined,
        "Folder-nested page must NOT be written into coding-agent.json customPages",
      );
      assert.ok(
        cfgAfterNestedCreate.banks["主工作区"]?.toolGuideExtra?.includes(
          "- 涉及弹窗叠层交互 → 先读「弹窗交互细节」",
        ),
      );

      // Verify tree & flat pages include nested folder and page with folderPath
      const treeRes = await fetch(
        `${base}/api/workbench/hindsight/project/pages?environmentId=env-local&bankId=${encodeURIComponent("主工作区")}`,
        { headers: { cookie: "t3_session=ok" } },
      );
      const treeJson = (await treeRes.json()) as {
        tree: Array<{ kind: string; name: string; children?: unknown[] }>;
        pages: Array<{ id: string; name: string; folderPath: string; sourceQuery: string }>;
      };
      const nestedInFlat = treeJson.pages.find((p) => p.name === "弹窗交互细节");
      assert.equal(nestedInFlat?.folderPath, "前端规范/弹窗");
      assert.equal(nestedInFlat?.sourceQuery, "总结弹窗焦点与 Esc 行为。");

      // 6. Move root page ("部署手册") into folder -> MUST remove from customPages, keep toolGuideExtra!
      const moveToFolderRes = await fetch(`${base}/api/workbench/hindsight/project/pages`, {
        method: "PATCH",
        headers: postHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          bankId: "主工作区",
          pageId: rootPageId,
          name: "线上部署手册",
          parentId: folderId,
          consultScenario: "涉及线上发布",
        }),
      });
      assert.equal(moveToFolderRes.status, 200);
      const cfgAfterMoveToFolder = readConfig();
      assert.equal(cfgAfterMoveToFolder.banks["主工作区"]?.customPages?.["部署手册"], undefined);
      assert.equal(
        cfgAfterMoveToFolder.banks["主工作区"]?.customPages?.["线上部署手册"],
        undefined,
        "Page moved from root to folder must be removed from customPages",
      );
      assert.ok(
        cfgAfterMoveToFolder.banks["主工作区"]?.toolGuideExtra?.includes(
          "- 涉及线上发布 → 先读「线上部署手册」",
        ),
      );

      // 7. Move page from folder back to root -> MUST write back into customPages!
      const moveBackToRootRes = await fetch(`${base}/api/workbench/hindsight/project/pages`, {
        method: "PATCH",
        headers: postHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          bankId: "主工作区",
          pageId: rootPageId,
          parentId: null,
        }),
      });
      assert.equal(moveBackToRootRes.status, 200);
      const cfgAfterMoveToRoot = readConfig();
      assert.equal(
        cfgAfterMoveToRoot.banks["主工作区"]?.customPages?.["线上部署手册"]?.source_query,
        "总结本机服务部署与重启约定。",
      );

      // 8. Rename folder & reject cycle move
      const renameFolderRes = await fetch(`${base}/api/workbench/hindsight/project/folders`, {
        method: "PATCH",
        headers: postHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          bankId: "主工作区",
          folderId,
          name: "UI 规范",
        }),
      });
      assert.equal(renameFolderRes.status, 200);

      const cycleMoveRes = await fetch(`${base}/api/workbench/hindsight/project/folders`, {
        method: "PATCH",
        headers: postHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          bankId: "主工作区",
          folderId,
          parentId: subFolderId,
        }),
      });
      assert.equal(cycleMoveRes.status, 400);

      // 9. Manual refresh (default/null) vs immediate full refresh
      const defaultRefreshRes = await fetch(
        `${base}/api/workbench/hindsight/project/pages/refresh`,
        {
          method: "POST",
          headers: postHeaders,
          body: JSON.stringify({
            environmentId: "env-local",
            bankId: "主工作区",
            pageId: rootPageId,
            mode: null,
          }),
        },
      );
      assert.equal(defaultRefreshRes.status, 200);
      assert.equal(refreshCalls.length, 1);
      assert.deepEqual(refreshCalls[0]?.body, {});

      const refreshRes = await fetch(`${base}/api/workbench/hindsight/project/pages/refresh`, {
        method: "POST",
        headers: postHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          bankId: "主工作区",
          pageId: rootPageId,
          mode: "full",
        }),
      });
      assert.equal(refreshRes.status, 200);
      assert.equal(refreshCalls.length, 2);
      assert.deepEqual(refreshCalls[1]?.body, { mode: "full" });

      // 10. Delete folder -> deletes subtree on Hindsight & removes child page routing lines from toolGuideExtra
      const deleteFolderRes = await fetch(`${base}/api/workbench/hindsight/project/folders`, {
        method: "DELETE",
        headers: postHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          bankId: "主工作区",
          folderId,
        }),
      });
      assert.equal(deleteFolderRes.status, 200);
      const deleteFolderJson = (await deleteFolderRes.json()) as { deletedPageCount: number };
      assert.equal(deleteFolderJson.deletedPageCount, 1);
      assert.ok(deletedNodeIds.includes(folderId));
      const cfgAfterDeleteFolder = readConfig();
      assert.ok(
        !cfgAfterDeleteFolder.banks["主工作区"]?.toolGuideExtra?.includes("弹窗交互细节"),
        "Deleted child page routing line must be removed from toolGuideExtra",
      );
      assert.ok(
        cfgAfterDeleteFolder.banks["主工作区"]?.toolGuideExtra?.includes("通用提示保留。"),
        "Unrelated text in toolGuideExtra must be preserved",
      );

      // 11. Delete root page -> removes from Hindsight, customPages, and toolGuideExtra
      const deletePageRes = await fetch(`${base}/api/workbench/hindsight/project/pages`, {
        method: "DELETE",
        headers: postHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          bankId: "主工作区",
          pageId: rootPageId,
        }),
      });
      assert.equal(deletePageRes.status, 200);
      const cfgAfterDeletePage = readConfig();
      assert.equal(cfgAfterDeletePage.banks["主工作区"]?.customPages?.["线上部署手册"], undefined);
      assert.ok(!cfgAfterDeletePage.banks["主工作区"]?.toolGuideExtra?.includes("线上部署手册"));
      assert.ok(
        cfgAfterDeletePage.banks["主工作区"]?.toolGuideExtra?.includes("T3 工作台开发与上线约定"),
      );
      assert.ok(patchNodeBodies.length >= 2);
    } finally {
      await sidecar.close();
      await hindsightListener.close();
    }
  });

  it("computes real token capacity ratios and levels (<80% normal, 80%-94% warning, >=95% critical) with body fallback", async () => {
    const homeDir = createTempDir("t3-pm-capacity-");
    const t3StateDir = path.join(homeDir, ".t3", "userdata");
    const configPath = path.join(homeDir, ".hindsight", "coding-agent.json");
    const workspaceRoot = path.join(homeDir, "agent");
    mkdirSync(workspaceRoot, { recursive: true });
    mkdirSync(path.dirname(configPath), { recursive: true });

    const nodes: FakeNode[] = [
      {
        id: "kp-normal",
        kind: "page",
        name: "常规页面",
        parent_id: null,
        mental_model_id: "mm-normal",
        managed: false,
        description: "normal page",
        tags: [],
        timestamp: "2026-12-04T10:00:00Z",
        is_stale: false,
        last_refresh_failed_at: null,
        trigger: null,
        body: "短正文",
        max_tokens: 4096,
        document_tokens: 2048,
        document_budget: 4096,
        delta_operations_skipped: [],
      },
      {
        id: "kp-warning",
        kind: "page",
        name: "预警页面",
        parent_id: null,
        mental_model_id: "mm-warning",
        managed: false,
        description: "warning page",
        tags: [],
        timestamp: "2026-12-04T10:00:00Z",
        is_stale: false,
        last_refresh_failed_at: null,
        trigger: null,
        body: "较长正文",
        max_tokens: 4096,
        document_tokens: 3519,
        document_budget: null,
        delta_operations_skipped: [],
      },
      {
        id: "kp-critical",
        kind: "page",
        name: "高危页面",
        parent_id: null,
        mental_model_id: "mm-critical",
        managed: false,
        description: "critical page",
        tags: [],
        timestamp: "2026-12-04T10:00:00Z",
        is_stale: false,
        last_refresh_failed_at: null,
        trigger: null,
        body: "接近上限正文",
        max_tokens: 8192,
        document_tokens: 3920,
        document_budget: 4096,
        delta_operations_skipped: ["append_section"],
      },
      {
        id: "kp-fallback",
        kind: "page",
        name: "无统计兜底页",
        parent_id: null,
        mental_model_id: "mm-fallback",
        managed: false,
        description: "fallback page",
        tags: [],
        timestamp: "2026-12-04T10:00:00Z",
        is_stale: false,
        last_refresh_failed_at: null,
        trigger: null,
        body: "一二三四五六七八九十".repeat(50),
        max_tokens: 4096,
        document_tokens: null,
        document_budget: null,
        delta_operations_skipped: null,
      },
    ];

    const fakeHindsight = http.createServer((req, res) => {
      const url = req.url ?? "/";
      const bankPrefix = `/v1/default/banks/${encodeURIComponent("主工作区")}`;
      if (req.method === "GET" && url === `${bankPrefix}/pages/tree`) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            roots: nodes.map((node) => ({ ...node, children: [] })),
          }),
        );
        return;
      }
      if (req.method === "GET" && url.startsWith(`${bankPrefix}/pages/`)) {
        const pageId = decodeURIComponent(url.slice(`${bankPrefix}/pages/`.length));
        const node = nodes.find((entry) => entry.id === pageId);
        if (!node) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: node.id,
            name: node.name,
            type: "page",
            description: node.description,
            tags: [],
            timestamp: node.timestamp,
            body: node.body ?? "",
            markdown: node.body ?? "",
          }),
        );
        return;
      }
      if (req.method === "GET" && url.startsWith(`${bankPrefix}/mental-models/`)) {
        const mmId = decodeURIComponent(url.slice(`${bankPrefix}/mental-models/`.length));
        const node = nodes.find((entry) => entry.mental_model_id === mmId);
        if (!node) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: mmId,
            bank_id: "主工作区",
            name: node.name,
            source_query: node.description,
            content: node.body ?? "",
            tags: [],
            max_tokens: node.max_tokens ?? null,
            reflect_response: {
              document_tokens: node.document_tokens ?? null,
              document_budget: node.document_budget ?? null,
              delta_operations_skipped: node.delta_operations_skipped ?? null,
            },
            trigger: null,
            last_refreshed_at: node.timestamp,
            last_refresh_failed_at: null,
            last_full_refreshed_at: node.timestamp,
            created_at: node.timestamp,
            is_stale: false,
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const hindsightListener = await listen(fakeHindsight);
    writeFileSync(
      configPath,
      JSON.stringify({
        apiUrl: `http://127.0.0.1:${hindsightListener.port}`,
        apiToken: "synthetic-token",
        mapPathToBank: { [workspaceRoot]: "主工作区" },
      }),
      "utf8",
    );

    const hindsight = new HindsightClient({ configPath, homeDir });
    const service = new ProjectMemoryService({ configPath, homeDir, t3StateDir, hindsight });

    try {
      const list = await service.listCustomPages({ bankId: "主工作区" });
      const byId = new Map(list.pages.map((page) => [page.id, page]));

      const normal = byId.get("kp-normal");
      assert.equal(normal?.documentTokens, 2048);
      assert.equal(normal?.maxTokens, 4096);
      assert.equal(normal?.capacityLevel, "normal");
      assert.equal(normal?.capacityRatio, 2048 / 4096);

      const warning = byId.get("kp-warning");
      assert.equal(warning?.documentTokens, 3519);
      assert.equal(warning?.maxTokens, 4096);
      assert.equal(warning?.capacityLevel, "warning");
      assert.equal(Math.round((warning?.capacityRatio ?? 0) * 100), 86);

      const critical = byId.get("kp-critical");
      assert.equal(critical?.documentTokens, 3920);
      assert.equal(critical?.maxTokens, 4096); // prefers document_budget over max_tokens
      assert.equal(critical?.capacityLevel, "critical");
      assert.equal(critical?.deltaOperationsSkippedCount, 1);

      const fallback = byId.get("kp-fallback");
      assert.ok((fallback?.documentTokens ?? 0) > 400);
      assert.equal(fallback?.maxTokens, 4096);
      assert.equal(fallback?.capacityLevel, "normal");

      const detail = await service.getCustomPage({ bankId: "主工作区", pageId: "kp-critical" });
      assert.equal(detail.documentTokens, 3920);
      assert.equal(detail.maxTokens, 4096);
      assert.equal(detail.capacityLevel, "critical");
      assert.equal(detail.deltaOperationsSkippedCount, 1);
    } finally {
      await hindsightListener.close();
    }
  });

  it("supports custom page hit-test search and read-only preview (dry-run-refresh, edited-query diff, and create preview with overlap detection)", async () => {
    const homeDir = createTempDir("t3-pm-preview-");
    const t3StateDir = path.join(homeDir, ".t3", "userdata");
    const configPath = path.join(homeDir, ".hindsight", "coding-agent.json");
    const workspaceRoot = path.join(homeDir, "agent");
    mkdirSync(workspaceRoot, { recursive: true });
    mkdirSync(path.dirname(configPath), { recursive: true });

    const dryRunCalls: string[] = [];
    const reflectBodies: Array<Record<string, unknown>> = [];
    const mutationCalls: string[] = [];

    const treeRoots = [
      {
        id: "kp-def-1",
        kind: "page",
        name: "Component map",
        parent_id: null,
        mental_model_id: "mm-def-1",
        managed: false,
        description: "default",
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
            name: "Init item",
            parent_id: "kf-init",
            mental_model_id: "mm-init-1",
            managed: false,
            description: "init",
            tags: [],
            timestamp: "2026-12-04T09:00:00Z",
            is_stale: false,
            last_refresh_failed_at: null,
            trigger: null,
            children: [],
          },
        ],
      },
      {
        id: "kp-ui",
        kind: "page",
        name: "页面与交互实现规范",
        parent_id: null,
        mental_model_id: "mm-ui",
        managed: false,
        description: "整理 Web 页面与弹窗规范。 此库多项目共用。",
        tags: ["ui"],
        timestamp: "2026-12-04T10:00:00Z",
        is_stale: false,
        last_refresh_failed_at: null,
        trigger: null,
        children: [],
      },
      {
        id: "kf-ops",
        kind: "folder",
        name: "运维",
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
            id: "kp-deploy",
            kind: "page",
            name: "上线约定",
            parent_id: "kf-ops",
            mental_model_id: "mm-deploy",
            managed: false,
            description: "总结上线流程",
            tags: [],
            timestamp: "2026-12-04T10:00:00Z",
            is_stale: false,
            last_refresh_failed_at: null,
            trigger: null,
            children: [],
          },
        ],
      },
    ];

    const fakeHindsight = http.createServer(async (req, res) => {
      const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      const pathname = reqUrl.pathname;
      const body = (await readBodyJson(req)) as Record<string, unknown> | null;
      const bankPrefix = `/v1/default/banks/${encodeURIComponent("主工作区")}`;

      if (
        req.method === "PATCH" ||
        req.method === "DELETE" ||
        (req.method === "POST" && pathname === `${bankPrefix}/pages`)
      ) {
        mutationCalls.push(`${req.method} ${pathname}`);
      }

      if (req.method === "GET" && pathname === `${bankPrefix}/pages/tree`) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ roots: treeRoots }));
        return;
      }

      if (req.method === "GET" && pathname === `${bankPrefix}/pages/search`) {
        const q = reqUrl.searchParams.get("q") ?? "";
        const results = q.includes("无命中")
          ? []
          : [
              { id: "kp-def-1", name: "Component map", snippet: "def", score: 1.0 },
              { id: "kp-init-1", name: "Init item", snippet: "init", score: 0.99 },
              {
                id: "kp-ui",
                name: "页面与交互实现规范",
                snippet: "ui",
                score: 0.95,
                updated_at: "2026-12-04T10:00:00Z",
              },
              {
                id: "kp-deploy",
                name: "上线约定",
                snippet: "ops",
                score: 0.62,
                updated_at: "2026-12-03T08:00:00Z",
              },
            ];
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ results, total: results.length }));
        return;
      }

      if (req.method === "GET" && pathname === `${bankPrefix}/pages/kp-ui`) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "kp-ui",
            name: "页面与交互实现规范",
            type: "page",
            description: "整理 Web 页面与弹窗规范。 此库多项目共用。",
            tags: ["ui"],
            timestamp: "2026-12-04T10:00:00Z",
            body: "# 页面规范\n\n第一行\n旧规则",
            markdown: "# 页面规范\n\n第一行\n旧规则",
          }),
        );
        return;
      }

      if (
        req.method === "POST" &&
        pathname === `${bankPrefix}/mental-models/mm-ui/dry-run-refresh`
      ) {
        dryRunCalls.push("mm-ui");
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            mental_model_id: "mm-ui",
            name: "页面与交互实现规范",
            requested_mode: "delta",
            effective_mode: "delta",
            outcome: "content_written",
            would_persist: true,
            current_content: "# 页面规范\n\n第一行\n旧规则",
            candidate_content: "# 页面规范\n\n第一行\n新规则",
            preview_content: "# 页面规范\n\n第一行\n新规则",
            diff: "@@ -1,4 +1,4 @@\n # 页面规范\n \n 第一行\n-旧规则\n+新规则",
            based_on: { observation: [{ id: "m1" }, { id: "m2" }, { id: "m3" }] },
            warnings: ["delta_trimmed"],
          }),
        );
        return;
      }

      if (req.method === "POST" && pathname === `${bankPrefix}/reflect`) {
        reflectBodies.push(body ?? {});
        const query = String(body?.query ?? "");
        const isCreate = query.includes("新建主题");
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            text: isCreate
              ? "# 新主题\n\n首版试生成内容。"
              : "# 页面规范\n\n第一行\n改写后的新规则",
            based_on: {
              memories: isCreate
                ? [{ id: "m-1", type: "world", text: "一条支撑记忆" }]
                : [
                    { id: "m-1", type: "world", text: "记忆1" },
                    { id: "m-2", type: "experience", text: "记忆2" },
                    { id: "m-3", type: "observation", text: "记忆3" },
                  ],
            },
          }),
        );
        return;
      }

      res.writeHead(404);
      res.end();
    });

    const hindsightListener = await listen(fakeHindsight);
    const initialConfigText = JSON.stringify(
      {
        apiUrl: `http://127.0.0.1:${hindsightListener.port}`,
        apiToken: "synthetic-token",
        mapPathToBank: { [workspaceRoot]: "主工作区" },
        banks: {
          主工作区: {
            pageScope: "此库多项目共用。",
            customPages: {
              页面与交互实现规范: { source_query: "整理 Web 页面与弹窗规范。" },
            },
          },
        },
      },
      null,
      2,
    );
    writeFileSync(configPath, initialConfigText, "utf8");

    const hindsight = new HindsightClient({ configPath, homeDir });
    const projectMemory = new ProjectMemoryService({ configPath, homeDir, t3StateDir, hindsight });
    const sidecarConfig: SidecarConfig = {
      host: "127.0.0.1",
      port: 0,
      t3ServerOrigin: "http://127.0.0.1:5733",
      t3StateDir,
      t3DatabasePath: path.join(homeDir, "statev2.sqlite"),
      workbenchDataDir: homeDir,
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

    const server = createServer({
      config: sidecarConfig,
      skills: {} as never,
      installer: {} as never,
      auth: {
        isAuthenticated: async () => true,
        readSessionAccess: async () => ({
          authenticated: true,
          permissions: new Set(["orchestration:read"]),
        }),
      } as never,
      localEnvironment: { get: async () => "env-local" } as never,
      threadLaunchRelations: {
        listForThread: async () => ({ threadId: "", children: [], parent: null }),
      } as never,
      projectMemory,
    });

    const sidecar = await listen(server);
    const base = `http://127.0.0.1:${sidecar.port}`;
    const postHeaders = {
      cookie: "t3_session=ok",
      origin: base,
      "content-type": "application/json",
    };

    try {
      // 1. Search hit test filters out Component map & Initiatives child, preserving nested folderPath & 1-based rank
      const searchRes = await fetch(
        `${base}/api/workbench/hindsight/project/pages/search?environmentId=env-local&bankId=${encodeURIComponent("主工作区")}&q=${encodeURIComponent("弹窗规范")}`,
        { headers: { cookie: "t3_session=ok" } },
      );
      assert.equal(searchRes.status, 200);
      const searchJson = (await searchRes.json()) as {
        hits: Array<{
          pageId: string;
          name: string;
          folderPath: string;
          rank: number;
          snippet: string | null;
          updatedAt: string | null;
        }>;
      };
      assert.deepEqual(
        searchJson.hits.map((h) => ({
          pageId: h.pageId,
          name: h.name,
          folderPath: h.folderPath,
          rank: h.rank,
          snippet: h.snippet,
          updatedAt: h.updatedAt,
        })),
        [
          {
            pageId: "kp-ui",
            name: "页面与交互实现规范",
            folderPath: "",
            rank: 1,
            snippet: "ui",
            updatedAt: "2026-12-04T10:00:00Z",
          },
          {
            pageId: "kp-deploy",
            name: "上线约定",
            folderPath: "运维",
            rank: 2,
            snippet: "ops",
            updatedAt: "2026-12-03T08:00:00Z",
          },
        ],
      );

      // 2. Edit preview with unchanged sourceQuery uses native dry-run-refresh
      const dryRunRes = await fetch(`${base}/api/workbench/hindsight/project/pages/preview`, {
        method: "POST",
        headers: postHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          bankId: "主工作区",
          pageId: "kp-ui",
          mentalModelId: "mm-ui",
          name: "页面与交互实现规范",
          sourceQuery: "整理 Web 页面与弹窗规范。",
          maxTokens: 4096,
        }),
      });
      assert.equal(dryRunRes.status, 200);
      const dryRunJson = (await dryRunRes.json()) as {
        mode: string;
        diff: string;
        warnings: string[];
        basedOnCount: number | null;
      };
      assert.equal(dryRunJson.mode, "edit-diff");
      assert.equal(dryRunCalls.length, 1);
      assert.equal(reflectBodies.length, 0);
      assert.ok(dryRunJson.diff.includes("-旧规则"));
      assert.ok(dryRunJson.diff.includes("+新规则"));
      assert.deepEqual(dryRunJson.warnings, ["delta_trimmed"]);
      assert.equal(dryRunJson.basedOnCount, 3);

      // 3. Edit preview with changed sourceQuery calls read-only reflect with pageScope + exclude_mental_models and computes unified diff
      const editedRes = await fetch(`${base}/api/workbench/hindsight/project/pages/preview`, {
        method: "POST",
        headers: postHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          bankId: "主工作区",
          pageId: "kp-ui",
          mentalModelId: "mm-ui",
          name: "页面与交互实现规范",
          sourceQuery: "整理 Web 页面、弹窗与无障碍规范。",
          tags: ["ui"],
          maxTokens: 2048,
        }),
      });
      assert.equal(editedRes.status, 200);
      const editedJson = (await editedRes.json()) as {
        mode: string;
        diff: string;
        basedOnCount: number;
        maxTokens: number;
      };
      assert.equal(editedJson.mode, "edit-diff");
      assert.equal(editedJson.basedOnCount, 3);
      assert.equal(editedJson.maxTokens, 2048);
      assert.ok(editedJson.diff.includes("-旧规则"));
      assert.ok(editedJson.diff.includes("+改写后的新规则"));
      assert.deepEqual(reflectBodies[0], {
        query: "整理 Web 页面、弹窗与无障碍规范。 此库多项目共用。",
        budget: "mid",
        fact_types: ["world", "experience", "observation"],
        max_tokens: 2048,
        tags: ["ui"],
        tags_match: "all",
        exclude_mental_models: true,
        include: { facts: {} },
      });

      // 4. Create preview runs read-only reflect + overlap search, surfacing low-memory warning and high-overlap custom pages (>=0.7)
      const createRes = await fetch(`${base}/api/workbench/hindsight/project/pages/preview`, {
        method: "POST",
        headers: postHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          bankId: "主工作区",
          name: "新建弹窗样式指南",
          sourceQuery: "新建主题：整理前端弹窗样式。",
          maxTokens: 4096,
        }),
      });
      assert.equal(createRes.status, 200);
      const createJson = (await createRes.json()) as {
        mode: string;
        candidateContent: string;
        basedOnCount: number;
        overlappingPages: Array<{ pageId: string; name: string; score: number }>;
        warnings: string[];
      };
      assert.equal(createJson.mode, "create-preview");
      assert.ok(createJson.candidateContent.includes("首版试生成内容"));
      assert.equal(createJson.basedOnCount, 1);
      // Only kp-ui (0.95 >= 0.7) is flagged; kp-deploy (0.62) & defaults/Initiatives are excluded
      assert.deepEqual(
        createJson.overlappingPages.map((p) => p.pageId),
        ["kp-ui"],
      );
      assert.ok(createJson.warnings.some((w) => w.includes("支撑记忆仅 1 条")));
      assert.ok(createJson.warnings.some((w) => w.includes("页面与交互实现规范")));

      // Verify preview and search performed ZERO mutations on Hindsight or coding-agent.json
      assert.deepEqual(mutationCalls, []);
      assert.equal(readFileSync(configPath, "utf8"), initialConfigText);
    } finally {
      await sidecar.close();
      await hindsightListener.close();
    }
  });

  it("validates full 16-field triggers, removes custom-trigger root pages from customPages, preserves custom cron on rename, and supports dryRunOnly + trigger-aware preview", async () => {
    const homeDir = createTempDir("t3-pm-trigger-");
    const t3StateDir = path.join(homeDir, ".t3", "userdata");
    const configPath = path.join(homeDir, ".hindsight", "coding-agent.json");
    const workspaceRoot = path.join(homeDir, "agent");
    mkdirSync(workspaceRoot, { recursive: true });
    mkdirSync(path.dirname(configPath), { recursive: true });

    let seq = 1;
    const nodes = new Map<string, Record<string, unknown>>();
    const createPayloads: Array<Record<string, unknown>> = [];
    const patchPayloads: Array<Record<string, unknown>> = [];
    const reflectPayloads: Array<Record<string, unknown>> = [];
    const dryRunCalls: string[] = [];

    const fakeHindsight = http.createServer(async (req, res) => {
      const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      const pathname = reqUrl.pathname;
      const body = (await readBodyJson(req)) as Record<string, unknown> | null;
      const bankPrefix = `/v1/default/banks/${encodeURIComponent("主工作区")}`;

      if (req.method === "GET" && pathname === `${bankPrefix}/pages/tree`) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            roots: [...nodes.values()].map((node) => ({ ...node, children: [] })),
          }),
        );
        return;
      }

      if (req.method === "GET" && pathname.startsWith(`${bankPrefix}/pages/`)) {
        const pageId = decodeURIComponent(pathname.slice(`${bankPrefix}/pages/`.length));
        const node = nodes.get(pageId);
        if (!node) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: node.id,
            name: node.name,
            type: "page",
            description: node.description,
            tags: node.tags,
            timestamp: "2026-12-04T10:00:00Z",
            body: "# 原正文\n\n旧内容",
            markdown: "# 原正文\n\n旧内容",
          }),
        );
        return;
      }

      if (req.method === "GET" && pathname.startsWith(`${bankPrefix}/mental-models/`)) {
        const mmId = decodeURIComponent(pathname.slice(`${bankPrefix}/mental-models/`.length));
        const node = [...nodes.values()].find((entry) => entry.mental_model_id === mmId);
        if (!node) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: mmId,
            bank_id: "主工作区",
            name: node.name,
            source_query: node.description,
            content: "# 原正文\n\n旧内容",
            tags: node.tags,
            max_tokens: node.max_tokens ?? 4096,
            trigger: node.trigger,
            last_refreshed_at: "2026-12-04T10:00:00Z",
            is_stale: false,
          }),
        );
        return;
      }

      if (req.method === "POST" && pathname === `${bankPrefix}/pages`) {
        createPayloads.push(body ?? {});
        seq += 1;
        const page = {
          id: `kp-${seq}`,
          kind: "page",
          name: body?.name,
          parent_id: body?.parent_id ?? null,
          mental_model_id: `mm-${seq}`,
          managed: false,
          description: body?.source_query,
          tags: body?.tags ?? [],
          timestamp: "2026-12-04T10:00:00Z",
          is_stale: false,
          last_refresh_failed_at: null,
          trigger: body?.trigger ?? null,
          max_tokens: body?.max_tokens ?? 4096,
        };
        nodes.set(page.id, page);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            page_id: page.id,
            mental_model_id: page.mental_model_id,
            operation_id: `op-${seq}`,
          }),
        );
        return;
      }

      if (req.method === "PATCH" && pathname.startsWith(`${bankPrefix}/pages/nodes/`)) {
        const nodeId = decodeURIComponent(pathname.slice(`${bankPrefix}/pages/nodes/`.length));
        const node = nodes.get(nodeId);
        if (!node) {
          res.writeHead(404);
          res.end();
          return;
        }
        patchPayloads.push(body ?? {});
        if (typeof body?.name === "string") node.name = body.name;
        if (typeof body?.source_query === "string") node.description = body.source_query;
        if (Array.isArray(body?.tags)) node.tags = body.tags;
        if (typeof body?.max_tokens === "number") node.max_tokens = body.max_tokens;
        if (body?.trigger && typeof body.trigger === "object") {
          node.trigger = {
            ...(node.trigger as Record<string, unknown> | null),
            ...(body.trigger as Record<string, unknown>),
          };
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ...node, children: [] }));
        return;
      }

      if (
        req.method === "POST" &&
        pathname.startsWith(`${bankPrefix}/mental-models/`) &&
        pathname.endsWith("/dry-run-refresh")
      ) {
        const mmId = decodeURIComponent(
          pathname.slice(`${bankPrefix}/mental-models/`.length, -"/dry-run-refresh".length),
        );
        dryRunCalls.push(mmId);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            mental_model_id: mmId,
            name: "测试页",
            outcome: "content_written",
            would_persist: true,
            current_content: "# 原正文\n\n旧内容",
            candidate_content: "# 原正文\n\n演练新内容",
            preview_content: "# 原正文\n\n演练新内容",
            diff: "@@ -1,3 +1,3 @@\n # 原正文\n \n-旧内容\n+演练新内容",
            based_on: { world: [{ id: "m1" }] },
            warnings: [],
          }),
        );
        return;
      }

      if (req.method === "POST" && pathname === `${bankPrefix}/reflect`) {
        reflectPayloads.push(body ?? {});
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            text: "# 原正文\n\n按新筛选规则预览",
            based_on: { memories: [{ id: "m1", type: "world", text: "fact" }] },
          }),
        );
        return;
      }

      res.writeHead(404);
      res.end();
    });

    const hindsightListener = await listen(fakeHindsight);
    writeFileSync(
      configPath,
      JSON.stringify({
        apiUrl: `http://127.0.0.1:${hindsightListener.port}`,
        apiToken: "synthetic-token",
        mapPathToBank: { [workspaceRoot]: "主工作区" },
      }),
      "utf8",
    );

    const hindsight = new HindsightClient({ configPath, homeDir });
    const service = new ProjectMemoryService({ configPath, homeDir, t3StateDir, hindsight });

    const readConfig = () =>
      JSON.parse(readFileSync(configPath, "utf8")) as {
        banks?: Record<
          string,
          {
            customPages?: Record<string, unknown>;
            toolGuideExtra?: string;
          }
        >;
      };

    try {
      // 1. Reject invalid 4-field cron
      await assert.rejects(
        () =>
          service.createCustomPage({
            bankId: "主工作区",
            name: "坏周期页",
            sourceQuery: "测试",
            trigger: { refreshCron: "0 3 * *" },
          }),
        (err: unknown) => err instanceof SidecarError && err.status === 400,
      );

      // 2. Create root page with default trigger -> gets weekly Sunday 03:00 full_refresh_cron
      //    and stays eligible for coding-agent.json customPages
      const created = await service.createCustomPage({
        bankId: "主工作区",
        name: "运维指南",
        sourceQuery: "总结运维约定",
        consultScenario: "涉及运维变更",
        globalConsult: true,
        tags: ["ops"],
      });
      const pageId = created.page.id;
      assert.equal(DEFAULT_FULL_REFRESH_CRON, "0 3 * * 0");
      assert.deepEqual(createPayloads[0]?.trigger, {
        refresh_after_consolidation: false,
        refresh_cron: resolveHourlyHashedCron("主工作区", "运维指南"),
        full_refresh_cron: "0 3 * * 0",
        fact_types: ["world", "experience", "observation"],
        tags_match: "all",
      });
      assert.equal(created.page.trigger?.fullRefreshCron, "0 3 * * 0");
      assert.equal(isPluginDefaultTrigger(created.page.trigger, "主工作区", "运维指南"), true);
      assert.ok(readConfig().banks?.["主工作区"]?.customPages?.["运维指南"]);
      assert.ok(readConfig().banks?.["主工作区"]?.toolGuideExtra?.includes("运维指南"));

      // 3. Update root page with full custom trigger (refreshAfterConsolidation=true forces refresh_cron=null,
      //    all 18 fields supported incl. tagGroups & responseSchema, and page MUST be removed from coding-agent.json customPages while keeping toolGuideExtra)
      const updated = await service.updateCustomPage({
        bankId: "主工作区",
        pageId,
        trigger: {
          mode: "full",
          refreshAfterConsolidation: true,
          refreshCron: "0 3 * * *", // must be cleared because refreshAfterConsolidation is true
          fullRefreshCron: "0 3 * * 0",
          minRefreshIntervalSeconds: 600,
          factTypes: ["world", "observation"],
          excludeMentalModels: false,
          excludeMentalModelIds: ["mm-a", " mm-a ", ""],
          tagsMatch: "any_strict",
          tagGroups: [
            { and: [{ tags: ["ops"], match: "all_strict" }, { not: { tags: ["deprecated"] } }] },
          ],
          includeChunks: true,
          recallMaxTokens: 2048,
          recallChunksMaxTokens: 1024,
          reflectSearchObservationsMaxTokens: 1536,
          reflectSearchObservationsIncludeEntities: false,
          budget: "high",
          responseSchema: { type: "object", properties: { summary: { type: "string" } } },
          keepTrace: true,
        },
      });
      assert.deepEqual(patchPayloads[0]?.trigger, {
        mode: "full",
        refresh_after_consolidation: true,
        refresh_cron: null,
        full_refresh_cron: "0 3 * * 0",
        min_refresh_interval_seconds: 600,
        fact_types: ["world", "observation"],
        tags_match: "any_strict",
        tag_groups: [
          { and: [{ tags: ["ops"], match: "all_strict" }, { not: { tags: ["deprecated"] } }] },
        ],
        exclude_mental_models: false,
        exclude_mental_model_ids: ["mm-a"],
        include_chunks: true,
        recall_max_tokens: 2048,
        recall_chunks_max_tokens: 1024,
        reflect_search_observations_max_tokens: 1536,
        reflect_search_observations_include_entities: false,
        budget: "high",
        response_schema: { type: "object", properties: { summary: { type: "string" } } },
        keep_trace: true,
      });
      assert.equal(updated.page.trigger?.mode, "full");
      assert.equal(updated.page.trigger?.refreshAfterConsolidation, true);
      assert.equal(updated.page.trigger?.refreshCron, null);
      assert.equal(updated.page.trigger?.fullRefreshCron, "0 3 * * 0");
      assert.equal(updated.page.trigger?.minRefreshIntervalSeconds, 600);
      assert.deepEqual(updated.page.trigger?.tagGroups, [
        { and: [{ tags: ["ops"], match: "all_strict" }, { not: { tags: ["deprecated"] } }] },
      ]);
      assert.deepEqual(updated.page.trigger?.responseSchema, {
        type: "object",
        properties: { summary: { type: "string" } },
      });
      assert.deepEqual(updated.page.trigger?.excludeMentalModelIds, ["mm-a"]);
      assert.equal(updated.page.trigger?.keepTrace, true);

      // Must be removed from coding-agent.json customPages to prevent deepen.js reset, while preserving toolGuideExtra
      assert.equal(readConfig().banks?.["主工作区"]?.customPages, undefined);
      assert.ok(readConfig().banks?.["主工作区"]?.toolGuideExtra?.includes("运维指南"));

      // 4. Switch to custom cron schedule -> forces refresh_after_consolidation=false; then rename MUST NOT clobber custom cron
      await service.updateCustomPage({
        bankId: "主工作区",
        pageId,
        trigger: { refreshAfterConsolidation: false, refreshCron: "0 3 * * *" },
      });
      assert.deepEqual(patchPayloads[1]?.trigger, {
        refresh_after_consolidation: false,
        refresh_cron: "0 3 * * *",
      });

      const renamedCustom = await service.updateCustomPage({
        bankId: "主工作区",
        pageId,
        name: "线上运维指南",
      });
      assert.equal(patchPayloads[2]?.trigger, undefined);
      assert.equal(renamedCustom.page.trigger?.refreshCron, "0 3 * * *");
      assert.equal(readConfig().banks?.["主工作区"]?.customPages, undefined);
      assert.ok(readConfig().banks?.["主工作区"]?.toolGuideExtra?.includes("线上运维指南"));

      // 5. dryRunOnly preview calls native dryRunRefreshMentalModel directly without sourceQuery
      const dryRunRes = await service.previewCustomPage({
        bankId: "主工作区",
        pageId,
        dryRunOnly: true,
      });
      assert.equal(dryRunRes.mode, "edit-diff");
      assert.equal(dryRunCalls.length, 1);
      assert.equal(reflectPayloads.length, 0);

      // 6. Edit preview with modified trigger read params falls back to reflect forwarding saved + overridden advanced params
      const previewChangedTrigger = await service.previewCustomPage({
        bankId: "主工作区",
        pageId,
        name: "线上运维指南",
        sourceQuery: "总结运维约定",
        tags: ["ops"],
        maxTokens: 4096,
        trigger: {
          tagsMatch: "exact",
          tagGroups: null,
          factTypes: ["world"],
          excludeMentalModels: false,
          excludeMentalModelIds: ["mm-x"],
          budget: "low",
        },
      });
      assert.equal(previewChangedTrigger.mode, "edit-diff");
      assert.equal(dryRunCalls.length, 1); // did NOT call dry-run-refresh
      assert.deepEqual(reflectPayloads[0], {
        query: "总结运维约定",
        budget: "low",
        fact_types: ["world"],
        max_tokens: 4096,
        tags: ["ops"],
        tags_match: "exact",
        exclude_mental_model_ids: ["mm-x"],
        reflect_search_observations_max_tokens: 1536,
        reflect_search_observations_include_entities: false,
        response_schema: { type: "object", properties: { summary: { type: "string" } } },
        include: { facts: {} },
      });

      // 6b. Edit preview with tagGroups uses tag_groups instead of flat tags/tags_match
      await service.previewCustomPage({
        bankId: "主工作区",
        pageId,
        name: "线上运维指南",
        sourceQuery: "总结运维约定",
        tags: ["ops"],
        maxTokens: 4096,
        trigger: {
          tagGroups: [{ or: [{ tags: ["ops"] }, { tags: ["deploy"], resolve: "fuzzy" }] }],
          reflectSearchObservationsMaxTokens: 2000,
          reflectSearchObservationsIncludeEntities: true,
          responseSchema: null,
        },
      });
      assert.deepEqual(reflectPayloads[1], {
        query: "总结运维约定",
        budget: "high",
        fact_types: ["world", "observation"],
        max_tokens: 4096,
        tag_groups: [{ or: [{ tags: ["ops"] }, { tags: ["deploy"], resolve: "fuzzy" }] }],
        exclude_mental_model_ids: ["mm-a"],
        reflect_search_observations_max_tokens: 2000,
        reflect_search_observations_include_entities: true,
        include: { facts: {} },
      });

      // 6c. Invalid tagGroups / responseSchema rejected with 400
      await assert.rejects(
        () =>
          service.updateCustomPage({
            bankId: "主工作区",
            pageId,
            trigger: { tagGroups: [{ and: [] }] as never },
          }),
        (err: unknown) => err instanceof SidecarError && err.status === 400,
      );
      await assert.rejects(
        () =>
          service.updateCustomPage({
            bankId: "主工作区",
            pageId,
            trigger: { responseSchema: ["bad"] as never },
          }),
        (err: unknown) => err instanceof SidecarError && err.status === 400,
      );

      // 7. Restoring default trigger (including clearing tagGroups & responseSchema) brings root page back into coding-agent.json customPages
      await service.updateCustomPage({
        bankId: "主工作区",
        pageId,
        trigger: {
          refreshAfterConsolidation: false,
          refreshCron: resolveHourlyHashedCron("主工作区", "线上运维指南"),
          tagsMatch: "all",
          tagGroups: null,
          responseSchema: null,
          factTypes: ["world", "experience", "observation"],
        },
      });
      assert.ok(readConfig().banks?.["主工作区"]?.customPages?.["线上运维指南"]);
      assert.equal(
        "full_refresh_cron" in ((patchPayloads[3]?.trigger as Record<string, unknown>) ?? {}),
        false,
      );

      // 8. Create with partial trigger (omitting fullRefreshCron) -> defaults to "0 3 * * 0"
      const createdPartial = await service.createCustomPage({
        bankId: "主工作区",
        name: "部分选项页",
        sourceQuery: "整理部分选项",
        trigger: { tagsMatch: "any" },
      });
      assert.equal(
        (createPayloads[1]?.trigger as Record<string, unknown> | undefined)?.full_refresh_cron,
        "0 3 * * 0",
      );
      assert.equal(createdPartial.page.trigger?.fullRefreshCron, "0 3 * * 0");

      // 9. Create with fullRefreshCron: null or "" -> explicitly disabled (null), and update omitting it keeps null
      const createdDisabledNull = await service.createCustomPage({
        bankId: "主工作区",
        name: "禁用完整刷新页",
        sourceQuery: "禁用定期完整刷新",
        trigger: { fullRefreshCron: null },
      });
      assert.equal(
        (createPayloads[2]?.trigger as Record<string, unknown> | undefined)?.full_refresh_cron,
        null,
      );
      assert.equal(createdDisabledNull.page.trigger?.fullRefreshCron, null);

      const createdDisabledEmpty = await service.createCustomPage({
        bankId: "主工作区",
        name: "空串禁用完整刷新页",
        sourceQuery: "空串禁用定期完整刷新",
        trigger: { fullRefreshCron: "" },
      });
      assert.equal(
        (createPayloads[3]?.trigger as Record<string, unknown> | undefined)?.full_refresh_cron,
        null,
      );
      assert.equal(createdDisabledEmpty.page.trigger?.fullRefreshCron, null);

      const updatedDisabled = await service.updateCustomPage({
        bankId: "主工作区",
        pageId: createdDisabledNull.page.id,
        trigger: { tagsMatch: "any_strict" },
      });
      const disabledPatchTrigger = (patchPayloads[4]?.trigger ?? {}) as Record<string, unknown>;
      assert.equal("full_refresh_cron" in disabledPatchTrigger, false);
      assert.equal(updatedDisabled.page.trigger?.fullRefreshCron, null);

      // 10. Create with custom fullRefreshCron -> sends custom cron verbatim
      const createdCustomFull = await service.createCustomPage({
        bankId: "主工作区",
        name: "每月完整刷新页",
        sourceQuery: "每月完整刷新",
        trigger: { fullRefreshCron: "0 3 1 * *" },
      });
      assert.equal(
        (createPayloads[4]?.trigger as Record<string, unknown> | undefined)?.full_refresh_cron,
        "0 3 1 * *",
      );
      assert.equal(createdCustomFull.page.trigger?.fullRefreshCron, "0 3 1 * *");

      assert.equal(createPayloads.length, 5);
    } finally {
      await hindsightListener.close();
    }
  });

  it("extracts and updates folder consultScenario routing without colliding with single-page routes", () => {
    // 1. Add folder route to empty guide -> includes default header
    const created = updateFolderToolGuideExtraRouting(undefined, {
      newPath: "工具",
      scenario: "涉及本机 CLI、视频或 MCP 工具",
    });
    assert.ok(created);
    assert.ok(created.includes("- 涉及本机 CLI、视频或 MCP 工具 → 先查「工具」目录下的知识页"));
    assert.equal(
      extractFolderConsultScenarioFromToolGuide(created, "工具"),
      "涉及本机 CLI、视频或 MCP 工具",
    );
    // Single-page extractor ignores folder routes
    assert.equal(extractConsultScenarioFromToolGuide(created, "工具"), "");

    // 2. Coexistence with single-page routes (both directions)
    const withPage = updateToolGuideExtraRouting(created, {
      newName: "工具",
      scenario: "涉及工具总览页",
    });
    assert.ok(withPage);
    assert.equal(extractConsultScenarioFromToolGuide(withPage, "工具"), "涉及工具总览页");
    assert.equal(
      extractFolderConsultScenarioFromToolGuide(withPage, "工具"),
      "涉及本机 CLI、视频或 MCP 工具",
    );

    // 3. Migrate folder route path & update scenario without harming same-name single-page route
    const migrated = updateFolderToolGuideExtraRouting(withPage, {
      oldPath: "工具",
      newPath: "开发工具",
      scenario: "涉及本机 CLI 与 MCP",
    });
    assert.ok(migrated);
    assert.equal(extractFolderConsultScenarioFromToolGuide(migrated, "工具"), "");
    assert.equal(
      extractFolderConsultScenarioFromToolGuide(migrated, "开发工具"),
      "涉及本机 CLI 与 MCP",
    );
    assert.equal(extractConsultScenarioFromToolGuide(migrated, "工具"), "涉及工具总览页");

    // 4. Delete folder route preserves single-page route; deleting last route returns undefined
    const withoutFolder = updateFolderToolGuideExtraRouting(migrated, {
      oldPath: "开发工具",
      newPath: "开发工具",
      scenario: "",
    });
    assert.ok(withoutFolder);
    assert.equal(extractFolderConsultScenarioFromToolGuide(withoutFolder, "开发工具"), "");
    assert.equal(extractConsultScenarioFromToolGuide(withoutFolder, "工具"), "涉及工具总览页");

    const clearedAll = updateToolGuideExtraRouting(withoutFolder, {
      oldName: "工具",
      newName: "工具",
      scenario: "",
    });
    assert.equal(clearedAll, undefined);

    // 5. Supports ASCII arrow `->` and nested paths
    const asciiGuide = "- 涉及视频转写 -> 先查「工具/视频」目录下的知识页";
    assert.equal(
      extractFolderConsultScenarioFromToolGuide(asciiGuide, "工具/视频"),
      "涉及视频转写",
    );
  });

  it("persists folder consultScenario across create, edit, clear, rename/move descendant migration, and subtree delete", async () => {
    const homeDir = createTempDir("t3-pm-folder-scenario-");
    const t3StateDir = path.join(homeDir, ".t3", "userdata");
    const configPath = path.join(homeDir, ".hindsight", "coding-agent.json");
    const workspaceRoot = path.join(homeDir, "agent");
    mkdirSync(workspaceRoot, { recursive: true });
    mkdirSync(path.dirname(configPath), { recursive: true });

    let seq = 200;
    const nodes = new Map<string, FakeNode>();
    nodes.set("kp-keep-1", {
      id: "kp-keep-1",
      kind: "page",
      name: "T3 开发约定",
      parent_id: null,
      mental_model_id: "mm-keep-1",
      managed: false,
      description: "保留单页",
      tags: [],
      timestamp: "2026-12-04T10:00:00Z",
      is_stale: false,
      last_refresh_failed_at: null,
      trigger: null,
      body: "# T3 开发约定",
    });

    const buildTree = (parentId: string | null): unknown[] =>
      [...nodes.values()]
        .filter((node) => node.parent_id === parentId)
        .map((node) => ({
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
          children: node.kind === "folder" ? buildTree(node.id) : [],
        }));

    const fakeHindsight = http.createServer(async (req, res) => {
      const url = req.url ?? "/";
      const body = (await readBodyJson(req)) as Record<string, unknown> | null;
      const bankPrefix = `/v1/default/banks/${encodeURIComponent("主工作区")}`;

      if (req.method === "GET" && url === `${bankPrefix}/pages/tree`) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ roots: buildTree(null) }));
        return;
      }

      if (req.method === "GET" && url.startsWith(`${bankPrefix}/mental-models/`)) {
        const mmId = decodeURIComponent(url.slice(`${bankPrefix}/mental-models/`.length));
        const node = [...nodes.values()].find((entry) => entry.mental_model_id === mmId);
        if (!node) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: mmId,
            bank_id: "主工作区",
            name: node.name,
            source_query: node.description,
            content: node.body ?? "",
            tags: [],
            max_tokens: 4096,
            trigger: null,
            last_refreshed_at: node.timestamp,
            last_refresh_failed_at: null,
            last_full_refreshed_at: node.timestamp,
            created_at: node.timestamp,
            is_stale: false,
          }),
        );
        return;
      }

      if (req.method === "POST" && url === `${bankPrefix}/pages/folders`) {
        seq += 1;
        const folder: FakeNode = {
          id: `kf-${seq}`,
          kind: "folder",
          name: String(body?.name ?? ""),
          parent_id: typeof body?.parent_id === "string" ? body.parent_id : null,
          mental_model_id: null,
          managed: false,
          description: null,
          tags: [],
          timestamp: "2026-12-04T11:00:00Z",
          is_stale: false,
          last_refresh_failed_at: null,
          trigger: null,
        };
        nodes.set(folder.id, folder);
        res.writeHead(201, { "content-type": "application/json" });
        res.end(JSON.stringify({ ...folder, children: [] }));
        return;
      }

      if (req.method === "PATCH" && url.startsWith(`${bankPrefix}/pages/nodes/`)) {
        const nodeId = decodeURIComponent(url.slice(`${bankPrefix}/pages/nodes/`.length));
        const node = nodes.get(nodeId);
        if (!node) {
          res.writeHead(404);
          res.end();
          return;
        }
        if (typeof body?.name === "string") node.name = body.name;
        if ("parent_id" in (body ?? {})) {
          node.parent_id = typeof body?.parent_id === "string" ? body.parent_id : null;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ...node, children: [] }));
        return;
      }

      if (req.method === "DELETE" && url.startsWith(`${bankPrefix}/pages/nodes/`)) {
        const nodeId = decodeURIComponent(url.slice(`${bankPrefix}/pages/nodes/`.length));
        const deleteRecursive = (id: string) => {
          const childIds: string[] = [];
          for (const child of nodes.values()) {
            if (child.parent_id === id) childIds.push(child.id);
          }
          for (const childId of childIds) deleteRecursive(childId);
          nodes.delete(id);
        };
        deleteRecursive(nodeId);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({}));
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
          mapPathToBank: { [workspaceRoot]: "主工作区" },
          banks: {
            主工作区: {
              retainTags: ["project:{gitProject}"],
              toolGuideExtra:
                "命中以下场景时在动手前先调 hindsight_search_pages / hindsight_read_page 查阅对应页面：\n- 涉及 t3code 二开 → 先读「T3 开发约定」",
            },
          },
        },
        null,
        2,
      ),
      { mode: 0o600 },
    );

    const hindsightClient = new HindsightClient({ configPath, homeDir });
    const projectMemory = new ProjectMemoryService({
      configPath,
      homeDir,
      t3StateDir,
      hindsight: hindsightClient,
    });
    const sidecarConfig: SidecarConfig = {
      host: "127.0.0.1",
      port: 0,
      t3ServerOrigin: "http://127.0.0.1:5733",
      t3StateDir,
      t3DatabasePath: path.join(homeDir, "statev2.sqlite"),
      workbenchDataDir: homeDir,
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
      projectMemory,
    });

    const sidecar = await listen(server);
    const base = `http://127.0.0.1:${sidecar.port}`;
    const postHeaders = {
      cookie: "t3_session=ok",
      origin: base,
      "content-type": "application/json",
    };

    const readGuide = (): string | undefined => {
      const cfg = JSON.parse(readFileSync(configPath, "utf8")) as {
        banks?: Record<string, { toolGuideExtra?: string }>;
      };
      return cfg.banks?.["主工作区"]?.toolGuideExtra;
    };

    try {
      // 1. Create root folder with consultScenario + child folder with consultScenario + archive folder without scenario
      const toolsRes = await fetch(`${base}/api/workbench/hindsight/project/folders`, {
        method: "POST",
        headers: postHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          bankId: "主工作区",
          name: "工具",
          consultScenario: "涉及本机 CLI 或 MCP 工具",
          globalConsult: true,
        }),
      });
      assert.equal(toolsRes.status, 200);
      const toolsJson = (await toolsRes.json()) as {
        folder: { id: string; folderPath: string; consultScenario: string };
      };
      assert.equal(toolsJson.folder.folderPath, "工具");
      assert.equal(toolsJson.folder.consultScenario, "涉及本机 CLI 或 MCP 工具");
      assert.equal(statSync(configPath).mode & 0o777, 0o600);
      assert.ok(readGuide()?.includes("- 涉及本机 CLI 或 MCP 工具 → 先查「工具」目录下的知识页"));

      const videoRes = await fetch(`${base}/api/workbench/hindsight/project/folders`, {
        method: "POST",
        headers: postHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          bankId: "主工作区",
          name: "视频",
          parentId: toolsJson.folder.id,
          consultScenario: "涉及视频下载与转写",
          globalConsult: true,
        }),
      });
      assert.equal(videoRes.status, 200);
      const videoJson = (await videoRes.json()) as {
        folder: { id: string; folderPath: string; consultScenario: string };
      };
      assert.equal(videoJson.folder.folderPath, "工具/视频");
      assert.equal(videoJson.folder.consultScenario, "涉及视频下载与转写");

      const archiveRes = await fetch(`${base}/api/workbench/hindsight/project/folders`, {
        method: "POST",
        headers: postHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          bankId: "主工作区",
          name: "归档",
        }),
      });
      assert.equal(archiveRes.status, 200);
      const archiveId = ((await archiveRes.json()) as { folder: { id: string } }).folder.id;

      // 2. GET /project/pages tree hydrates consultScenario on folders
      const listRes = await fetch(
        `${base}/api/workbench/hindsight/project/pages?environmentId=env-local&bankId=${encodeURIComponent("主工作区")}`,
        { headers: { cookie: "t3_session=ok" } },
      );
      assert.equal(listRes.status, 200);
      const listJson = (await listRes.json()) as {
        tree: Array<{
          kind: string;
          id: string;
          name: string;
          consultScenario?: string;
          children?: Array<{ kind: string; id: string; name: string; consultScenario?: string }>;
        }>;
      };
      const toolsNode = listJson.tree.find(
        (n) => n.kind === "folder" && n.id === toolsJson.folder.id,
      );
      assert.equal(toolsNode?.consultScenario, "涉及本机 CLI 或 MCP 工具");
      const videoNode = toolsNode?.children?.find((n) => n.id === videoJson.folder.id);
      assert.equal(videoNode?.consultScenario, "涉及视频下载与转写");

      // 3. Edit folder consultScenario (modify, then clear, then set again)
      const editScenarioRes = await fetch(`${base}/api/workbench/hindsight/project/folders`, {
        method: "PATCH",
        headers: postHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          bankId: "主工作区",
          folderId: toolsJson.folder.id,
          consultScenario: "涉及本机 CLI、视频或 MCP 工具",
        }),
      });
      assert.equal(editScenarioRes.status, 200);
      assert.equal(
        ((await editScenarioRes.json()) as { folder: { consultScenario: string } }).folder
          .consultScenario,
        "涉及本机 CLI、视频或 MCP 工具",
      );
      assert.ok(
        readGuide()?.includes("- 涉及本机 CLI、视频或 MCP 工具 → 先查「工具」目录下的知识页"),
      );

      const clearScenarioRes = await fetch(`${base}/api/workbench/hindsight/project/folders`, {
        method: "PATCH",
        headers: postHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          bankId: "主工作区",
          folderId: toolsJson.folder.id,
          consultScenario: "",
        }),
      });
      assert.equal(clearScenarioRes.status, 200);
      assert.equal(
        ((await clearScenarioRes.json()) as { folder: { consultScenario: string } }).folder
          .consultScenario,
        "",
      );
      assert.equal(extractFolderConsultScenarioFromToolGuide(readGuide(), "工具"), "");
      assert.equal(
        extractFolderConsultScenarioFromToolGuide(readGuide(), "工具/视频"),
        "涉及视频下载与转写",
      );

      // Re-set scenario before rename & move
      const restoreScenarioRes = await fetch(`${base}/api/workbench/hindsight/project/folders`, {
        method: "PATCH",
        headers: postHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          bankId: "主工作区",
          folderId: toolsJson.folder.id,
          consultScenario: "涉及效率工具链",
          globalConsult: true,
        }),
      });
      assert.equal(restoreScenarioRes.status, 200);

      // 4. Rename parent folder without passing consultScenario -> migrates BOTH self & child folder routes
      const renameRes = await fetch(`${base}/api/workbench/hindsight/project/folders`, {
        method: "PATCH",
        headers: postHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          bankId: "主工作区",
          folderId: toolsJson.folder.id,
          name: "效率工具",
        }),
      });
      assert.equal(renameRes.status, 200);
      const renameJson = (await renameRes.json()) as {
        folder: { folderPath: string; consultScenario: string };
      };
      assert.equal(renameJson.folder.folderPath, "效率工具");
      assert.equal(renameJson.folder.consultScenario, "涉及效率工具链");
      const guideAfterRename = readGuide();
      assert.equal(extractFolderConsultScenarioFromToolGuide(guideAfterRename, "工具"), "");
      assert.equal(extractFolderConsultScenarioFromToolGuide(guideAfterRename, "工具/视频"), "");
      assert.equal(
        extractFolderConsultScenarioFromToolGuide(guideAfterRename, "效率工具"),
        "涉及效率工具链",
      );
      assert.equal(
        extractFolderConsultScenarioFromToolGuide(guideAfterRename, "效率工具/视频"),
        "涉及视频下载与转写",
      );
      // Single-page route untouched
      assert.equal(
        extractConsultScenarioFromToolGuide(guideAfterRename, "T3 开发约定"),
        "涉及 t3code 二开",
      );

      // 5. Move parent folder under another folder ("归档") -> migrates BOTH self & child folder routes
      const moveRes = await fetch(`${base}/api/workbench/hindsight/project/folders`, {
        method: "PATCH",
        headers: postHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          bankId: "主工作区",
          folderId: toolsJson.folder.id,
          parentId: archiveId,
        }),
      });
      assert.equal(moveRes.status, 200);
      const moveJson = (await moveRes.json()) as {
        folder: { folderPath: string; consultScenario: string };
      };
      assert.equal(moveJson.folder.folderPath, "归档/效率工具");
      assert.equal(moveJson.folder.consultScenario, "涉及效率工具链");
      const guideAfterMove = readGuide();
      assert.equal(extractFolderConsultScenarioFromToolGuide(guideAfterMove, "效率工具"), "");
      assert.equal(extractFolderConsultScenarioFromToolGuide(guideAfterMove, "效率工具/视频"), "");
      assert.equal(
        extractFolderConsultScenarioFromToolGuide(guideAfterMove, "归档/效率工具"),
        "涉及效率工具链",
      );
      assert.equal(
        extractFolderConsultScenarioFromToolGuide(guideAfterMove, "归档/效率工具/视频"),
        "涉及视频下载与转写",
      );

      // 6. Delete ancestor folder ("归档") -> cleans up all descendant folder routes without harming single-page route
      const deleteArchiveRes = await fetch(`${base}/api/workbench/hindsight/project/folders`, {
        method: "DELETE",
        headers: postHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          bankId: "主工作区",
          folderId: archiveId,
        }),
      });
      assert.equal(deleteArchiveRes.status, 200);
      const guideAfterDelete = readGuide();
      assert.equal(
        extractFolderConsultScenarioFromToolGuide(guideAfterDelete, "归档/效率工具"),
        "",
      );
      assert.equal(
        extractFolderConsultScenarioFromToolGuide(guideAfterDelete, "归档/效率工具/视频"),
        "",
      );
      assert.equal(
        extractConsultScenarioFromToolGuide(guideAfterDelete, "T3 开发约定"),
        "涉及 t3code 二开",
      );
    } finally {
      await sidecar.close();
      await hindsightListener.close();
    }
  });
});
