import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, it } from "node:test";

import { LocalEnvironmentResolver, SessionAuthenticator } from "../src/auth.ts";
import type { SidecarConfig } from "../src/config.ts";
import { SidecarError } from "../src/errors.ts";
import { HindsightClient } from "../src/memory/hindsightClient.ts";
import { PageScenarioStore } from "../src/memory/pageScenarioStore.ts";
import {
  DEFAULT_FULL_REFRESH_CRON,
  ProjectMemoryService,
  defaultBankIdForWorkspace,
  resolveHourlyHashedCron,
} from "../src/memory/projectMemory.ts";
import { handleProjectMemoryRoute } from "../src/memory/projectMemoryRoutes.ts";
import { createServer } from "../src/server.ts";
import type { Installer } from "../src/skills/installer.ts";
import type { SkillsShService } from "../src/skills/skills-sh.ts";
import type { ThreadLaunchRelationReader } from "../src/state/ThreadLaunchRelations.ts";
import { jsonResponse, recordingFetch } from "./helpers.ts";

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

interface MockNode {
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
  children: MockNode[];
}

interface MockMentalModel {
  id: string;
  bank_id: string;
  name: string;
  source_query: string;
  content: string;
  tags: string[];
  max_tokens: number;
  trigger: Record<string, unknown> | null;
  is_stale: boolean;
  last_refreshed_at: string | null;
  last_full_refreshed_at: string | null;
  created_at: string;
  reflect_response?: {
    document_tokens?: number;
    document_budget?: number;
    delta_operations_skipped?: unknown[];
  };
}

function createFakeHindsightBackend(bankId: string) {
  let seq = 100;
  const roots: MockNode[] = [
    {
      id: "kp-builtin-1",
      kind: "page",
      name: "Component map",
      parent_id: null,
      mental_model_id: "mm-builtin-1",
      managed: false,
      description: "Architecture component map",
      tags: ["arch"],
      timestamp: "2026-12-12T10:00:00Z",
      is_stale: false,
      last_refresh_failed_at: null,
      trigger: null,
      children: [],
    },
    {
      id: "kf-initiatives",
      kind: "folder",
      name: "Initiatives",
      parent_id: null,
      mental_model_id: null,
      managed: true,
      description: null,
      tags: [],
      timestamp: "2026-12-12T10:00:00Z",
      is_stale: false,
      last_refresh_failed_at: null,
      trigger: null,
      children: [
        {
          id: "kp-init-1",
          kind: "page",
          name: "知识库重构",
          parent_id: "kf-initiatives",
          mental_model_id: "mm-init-1",
          managed: false,
          description: "Initiative summary",
          tags: ["plan"],
          timestamp: "2026-12-13T09:00:00Z",
          is_stale: true,
          last_refresh_failed_at: null,
          trigger: null,
          children: [],
        },
      ],
    },
    {
      id: "kf-ops",
      kind: "folder",
      name: "运维手册",
      parent_id: null,
      mental_model_id: null,
      managed: false,
      description: null,
      tags: [],
      timestamp: "2026-12-12T08:00:00Z",
      is_stale: false,
      last_refresh_failed_at: null,
      trigger: null,
      children: [
        {
          id: "kp-ops-1",
          kind: "page",
          name: "部署清单",
          parent_id: "kf-ops",
          mental_model_id: "mm-ops-1",
          managed: false,
          description: "整理部署步骤与端口分配",
          tags: ["deploy"],
          timestamp: "2026-12-13T08:00:00Z",
          is_stale: false,
          last_refresh_failed_at: null,
          trigger: {
            mode: "delta",
            refresh_after_consolidation: false,
            refresh_cron: "15 * * * *",
            full_refresh_cron: "0 3 * * 0",
          },
          children: [],
        },
      ],
    },
  ];

  const bodies = new Map<string, string>([
    ["kp-builtin-1", "# Component map\n\nCore architecture overview."],
    ["kp-init-1", "# 知识库重构\n\nUnified /knowledge workspace plan."],
    ["kp-ops-1", "# 部署清单\n\nNginx 代理到 127.0.0.1:3880。"],
  ]);

  const mentalModels = new Map<string, MockMentalModel>([
    [
      "mm-builtin-1",
      {
        id: "mm-builtin-1",
        bank_id: bankId,
        name: "Component map",
        source_query: "Summarize system components",
        content: "# Component map\n\nCore architecture overview.",
        tags: ["arch"],
        max_tokens: 4096,
        trigger: null,
        is_stale: false,
        last_refreshed_at: "2026-12-12T10:00:00Z",
        last_full_refreshed_at: null,
        created_at: "2026-12-01T00:00:00Z",
        reflect_response: { document_tokens: 900, document_budget: 4096 },
      },
    ],
    [
      "mm-init-1",
      {
        id: "mm-init-1",
        bank_id: bankId,
        name: "知识库重构",
        source_query: "Track knowledge refactor initiative",
        content: "# 知识库重构\n\nUnified /knowledge workspace plan.",
        tags: ["plan"],
        max_tokens: 4096,
        trigger: null,
        is_stale: true,
        last_refreshed_at: "2026-12-13T09:00:00Z",
        last_full_refreshed_at: null,
        created_at: "2026-12-10T00:00:00Z",
        reflect_response: { document_tokens: 1200, document_budget: 4096 },
      },
    ],
    [
      "mm-ops-1",
      {
        id: "mm-ops-1",
        bank_id: bankId,
        name: "部署清单",
        source_query: "整理部署步骤与端口分配",
        content: "# 部署清单\n\nNginx 代理到 127.0.0.1:3880。",
        tags: ["deploy"],
        max_tokens: 4096,
        trigger: {
          mode: "delta",
          refresh_after_consolidation: false,
          refresh_cron: "15 * * * *",
          full_refresh_cron: "0 3 * * 0",
        },
        is_stale: false,
        last_refreshed_at: "2026-12-13T08:00:00Z",
        last_full_refreshed_at: "2026-12-13T03:00:00Z",
        created_at: "2026-12-05T00:00:00Z",
        reflect_response: { document_tokens: 3400, document_budget: 4096 },
      },
    ],
  ]);

  const refreshCalls: Array<{ readonly mmId: string; readonly body: Record<string, unknown> }> = [];
  const dryRunCalls: Array<{ readonly mmId: string }> = [];
  const failRefreshMentalModelIds = new Set<string>();
  const dryRunOverrides = new Map<string, Record<string, unknown>>();
  const createPagePayloads: Array<Record<string, unknown>> = [];
  const updateNodePayloads: Array<{
    readonly nodeId: string;
    readonly body: Record<string, unknown>;
  }> = [];

  const findNodeWithParent = (
    list: MockNode[],
    id: string,
  ): { list: MockNode[]; index: number; node: MockNode } | null => {
    for (let i = 0; i < list.length; i += 1) {
      const node = list[i]!;
      if (node.id === id) return { list, index: i, node };
      const nested = findNodeWithParent(node.children, id);
      if (nested) return nested;
    }
    return null;
  };

  const bankPrefix = `/v1/default/banks/${encodeURIComponent(bankId)}`;

  const { fetch } = recordingFetch((request) => {
    const parsedUrl = new URL(request.url);
    const pathname = parsedUrl.pathname;
    const body = request.body ? (JSON.parse(request.body) as Record<string, unknown>) : {};

    if (request.method === "GET" && pathname === `${bankPrefix}/pages/tree`) {
      return jsonResponse({ roots });
    }

    if (request.method === "GET" && pathname === `${bankPrefix}/pages/search`) {
      const q = (parsedUrl.searchParams.get("q") ?? "").toLowerCase();
      const results: Array<Record<string, unknown>> = [];
      const walk = (nodes: MockNode[]) => {
        for (const node of nodes) {
          if (node.kind === "page") {
            const text = `${node.name}\n${node.description ?? ""}\n${bodies.get(node.id) ?? ""}`;
            if (text.toLowerCase().includes(q)) {
              results.push({
                id: node.id,
                name: node.name,
                mental_model_id: node.mental_model_id,
                source_query: node.description,
                snippet: (bodies.get(node.id) ?? "").slice(0, 80),
                score: 0.91,
                updated_at: node.timestamp,
              });
            }
          } else {
            walk(node.children);
          }
        }
      };
      walk(roots);
      return jsonResponse({ results });
    }

    if (request.method === "POST" && pathname === `${bankPrefix}/pages/folders`) {
      seq += 1;
      const folderId = `kf-${String(seq)}`;
      const parentId = typeof body.parent_id === "string" ? body.parent_id : null;
      const folder: MockNode = {
        id: folderId,
        kind: "folder",
        name: String(body.name),
        parent_id: parentId,
        mental_model_id: null,
        managed: false,
        description: null,
        tags: [],
        timestamp: "2026-12-13T11:00:00Z",
        is_stale: false,
        last_refresh_failed_at: null,
        trigger: null,
        children: [],
      };
      if (parentId) {
        const parent = findNodeWithParent(roots, parentId);
        if (!parent) return jsonResponse({ detail: "parent not found" }, 404);
        parent.node.children.push(folder);
      } else {
        roots.push(folder);
      }
      return jsonResponse(folder);
    }

    if (request.method === "POST" && pathname === `${bankPrefix}/pages`) {
      createPagePayloads.push(body);
      seq += 1;
      const pageId = `kp-${String(seq)}`;
      const mmId = `mm-${String(seq)}`;
      const parentId = typeof body.parent_id === "string" ? body.parent_id : null;
      const trigger =
        typeof body.trigger === "object" && body.trigger !== null
          ? (body.trigger as Record<string, unknown>)
          : null;
      const node: MockNode = {
        id: pageId,
        kind: "page",
        name: String(body.name),
        parent_id: parentId,
        mental_model_id: mmId,
        managed: false,
        description: String(body.source_query ?? ""),
        tags: Array.isArray(body.tags) ? (body.tags as string[]) : [],
        timestamp: "2026-12-13T11:05:00Z",
        is_stale: false,
        last_refresh_failed_at: null,
        trigger,
        children: [],
      };
      if (parentId) {
        const parent = findNodeWithParent(roots, parentId);
        if (!parent) return jsonResponse({ detail: "parent not found" }, 404);
        parent.node.children.push(node);
      } else {
        roots.push(node);
      }
      bodies.set(pageId, `# ${node.name}\n\nGenerated by memory engine.`);
      mentalModels.set(mmId, {
        id: mmId,
        bank_id: bankId,
        name: node.name,
        source_query: String(body.source_query ?? ""),
        content: `# ${node.name}\n\nGenerated by memory engine.`,
        tags: node.tags,
        max_tokens: typeof body.max_tokens === "number" ? body.max_tokens : 4096,
        trigger,
        is_stale: false,
        last_refreshed_at: "2026-12-13T11:05:00Z",
        last_full_refreshed_at: null,
        created_at: "2026-12-13T11:05:00Z",
        reflect_response: {
          document_tokens: 512,
          document_budget: typeof body.max_tokens === "number" ? body.max_tokens : 4096,
        },
      });
      return jsonResponse({ page_id: pageId, mental_model_id: mmId, operation_id: `op-${seq}` });
    }

    if (request.method === "PATCH" && pathname.startsWith(`${bankPrefix}/pages/nodes/`)) {
      const nodeId = decodeURIComponent(pathname.slice(`${bankPrefix}/pages/nodes/`.length));
      updateNodePayloads.push({ nodeId, body });
      const found = findNodeWithParent(roots, nodeId);
      if (!found) return jsonResponse({ detail: "node not found" }, 404);
      const { list, index, node } = found;
      if (typeof body.name === "string") node.name = body.name;
      if (typeof body.source_query === "string") node.description = body.source_query;
      if (Array.isArray(body.tags)) node.tags = body.tags as string[];
      if ("trigger" in body && typeof body.trigger === "object" && body.trigger !== null) {
        node.trigger = { ...node.trigger, ...(body.trigger as Record<string, unknown>) };
      }
      if ("parent_id" in body) {
        const nextParentId = typeof body.parent_id === "string" ? body.parent_id : null;
        if (nextParentId !== node.parent_id) {
          list.splice(index, 1);
          node.parent_id = nextParentId;
          if (nextParentId) {
            const target = findNodeWithParent(roots, nextParentId);
            if (!target) return jsonResponse({ detail: "parent not found" }, 404);
            target.node.children.push(node);
          } else {
            roots.push(node);
          }
        }
      }
      if (node.mental_model_id) {
        const mm = mentalModels.get(node.mental_model_id);
        if (mm) {
          mm.name = node.name;
          if (typeof body.source_query === "string") mm.source_query = body.source_query;
          if (Array.isArray(body.tags)) mm.tags = [...node.tags];
          if (typeof body.max_tokens === "number") {
            mm.max_tokens = body.max_tokens;
            if (mm.reflect_response) mm.reflect_response.document_budget = body.max_tokens;
          }
          if (node.trigger) mm.trigger = { ...node.trigger };
        }
      }
      return jsonResponse(node);
    }

    if (request.method === "DELETE" && pathname.startsWith(`${bankPrefix}/pages/nodes/`)) {
      const nodeId = decodeURIComponent(pathname.slice(`${bankPrefix}/pages/nodes/`.length));
      const found = findNodeWithParent(roots, nodeId);
      if (!found) return jsonResponse({ detail: "node not found" }, 404);
      found.list.splice(found.index, 1);
      return new Response(null, { status: 204 });
    }

    if (request.method === "GET" && pathname.startsWith(`${bankPrefix}/pages/`)) {
      const pageId = decodeURIComponent(pathname.slice(`${bankPrefix}/pages/`.length));
      const found = findNodeWithParent(roots, pageId);
      if (!found || found.node.kind !== "page") {
        return jsonResponse({ detail: "page not found" }, 404);
      }
      const bodyText = bodies.get(pageId) ?? "";
      return jsonResponse({
        id: found.node.id,
        name: found.node.name,
        type: "page",
        description: found.node.description,
        tags: found.node.tags,
        timestamp: found.node.timestamp,
        body: bodyText,
        markdown: bodyText,
      });
    }

    if (
      request.method === "POST" &&
      pathname.startsWith(`${bankPrefix}/mental-models/`) &&
      pathname.endsWith("/dry-run-refresh")
    ) {
      const mmId = decodeURIComponent(
        pathname.slice(`${bankPrefix}/mental-models/`.length, -"/dry-run-refresh".length),
      );
      dryRunCalls.push({ mmId });
      const mm = mentalModels.get(mmId);
      if (!mm) return jsonResponse({ detail: "mental model not found" }, 404);
      const override = dryRunOverrides.get(mmId);
      if (override) return jsonResponse(override);
      const candidate = `${mm.content}\n\n## 新增检查项\n\n- 确认端口与健康检查通过。`;
      return jsonResponse({
        mental_model_id: mm.id,
        name: mm.name,
        outcome: "content_written",
        would_persist: true,
        current_content: mm.content,
        candidate_content: candidate,
        preview_content: candidate,
        diff: "",
        based_on: {
          memories: [{ id: "m1" }, { id: "m2" }, { id: "m3" }],
          observations: [{ id: "o1" }],
        },
        document_tokens: 3600,
        warnings: ["接近容量上限，建议拆分页面"],
      });
    }

    if (
      request.method === "POST" &&
      pathname.startsWith(`${bankPrefix}/mental-models/`) &&
      pathname.endsWith("/refresh")
    ) {
      const mmId = decodeURIComponent(
        pathname.slice(`${bankPrefix}/mental-models/`.length, -"/refresh".length),
      );
      refreshCalls.push({ mmId, body });
      if (failRefreshMentalModelIds.has(mmId)) {
        return jsonResponse({ detail: `refresh failed for ${mmId}` }, 500);
      }
      return jsonResponse({ operation_id: `op-refresh-${refreshCalls.length}`, status: "queued" });
    }

    if (request.method === "GET" && pathname.startsWith(`${bankPrefix}/mental-models/`)) {
      const mmId = decodeURIComponent(pathname.slice(`${bankPrefix}/mental-models/`.length));
      const mm = mentalModels.get(mmId);
      if (!mm) return jsonResponse({ detail: "mental model not found" }, 404);
      return jsonResponse(mm);
    }

    return jsonResponse({ detail: `unhandled ${request.method} ${pathname}` }, 404);
  });

  return {
    fetch,
    roots,
    bodies,
    mentalModels,
    refreshCalls,
    dryRunCalls,
    failRefreshMentalModelIds,
    dryRunOverrides,
    createPagePayloads,
    updateNodePayloads,
  };
}

function makeTestConfig(overrides: Partial<SidecarConfig>): SidecarConfig {
  return {
    host: "127.0.0.1",
    port: 0,
    t3ServerOrigin: "http://127.0.0.1:5733",
    t3StateDir: "/nonexistent",
    t3DatabasePath: "/nonexistent/statev2.sqlite",
    workbenchDataDir: "/nonexistent-workbench",
    homeDir: "/home/tester",
    magpieBaseUrl: "http://127.0.0.1:3881",
    magpieWebKey: null,
    magpieConfigDir: "/nonexistent-magpie",
    magpieLibraryDir: "/nonexistent-magpie",
    allowedOrigins: [],
    trustedProxyProto: false,
    githubToken: null,
    geminiTestOrigin: null,
    fetchTimeoutMs: 5000,
    ...overrides,
  };
}

async function withSidecarServer(
  options: {
    readonly homeDir: string;
    readonly workbenchDataDir: string;
    readonly projectMemory: ProjectMemoryService;
    readonly authenticated?: boolean;
    readonly permissions?: readonly string[];
  },
  run: (origin: string) => Promise<void>,
): Promise<void> {
  const config = makeTestConfig({
    homeDir: options.homeDir,
    t3StateDir: path.join(options.homeDir, ".t3", "userdata"),
    t3DatabasePath: path.join(options.homeDir, ".t3", "userdata", "statev2.sqlite"),
    workbenchDataDir: options.workbenchDataDir,
    magpieConfigDir: path.join(options.homeDir, ".config", "magpie"),
    magpieLibraryDir: path.join(options.homeDir, ".config", "magpie", "library"),
  });
  const localEnvironment = new LocalEnvironmentResolver({
    origin: config.t3ServerOrigin,
    timeoutMs: 1000,
    fetchImpl: recordingFetch(() => jsonResponse({ environmentId: "env-local" })).fetch,
  });
  const auth = new SessionAuthenticator({
    origin: config.t3ServerOrigin,
    timeoutMs: 1000,
    fetchImpl: recordingFetch(() =>
      jsonResponse({
        authenticated: options.authenticated !== false,
        permissions: options.permissions ?? ["orchestration:read", "orchestration:operate"],
      }),
    ).fetch,
  });

  const server = createServer({
    config,
    skills: {} as SkillsShService,
    installer: {} as Installer,
    auth,
    localEnvironment,
    threadLaunchRelations: {
      listByParent: async () => [],
      listAll: async () => [],
      close: async () => {},
    } as unknown as ThreadLaunchRelationReader,
    projectMemory: options.projectMemory,
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  const origin = `http://127.0.0.1:${String(addr.port)}`;
  try {
    await run(origin);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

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

    afterRename.banks!["coding-agent::custom-demo"]!.customNote = "keep-me";
    writeFileSync(configPath, JSON.stringify(afterRename, null, 2), "utf8");

    const unbound = await service.unbindProject({ workspaceRoot });
    assert.equal(unbound.changed, true);
    assert.equal(unbound.removedBankId, "coding-agent::custom-demo");
    assert.equal(unbound.status.bound, false);
    assert.equal(unbound.status.bankId, null);

    const afterUnbind = JSON.parse(readFileSync(configPath, "utf8")) as {
      mapPathToBank?: Record<string, string>;
      banks?: Record<string, Record<string, unknown>>;
    };
    assert.equal(afterUnbind.mapPathToBank?.[workspaceRoot], undefined);
    assert.equal(afterUnbind.banks?.["coding-agent::custom-demo"]?.customNote, "keep-me");
  });

  it("supports full Hindsight knowledge pages & folders CRUD, systemPages listing, refresh, search, dual-write, and scenario persistence over HTTP", async () => {
    const homeDir = createTempDir("t3-pm-pages-");
    const workbenchDataDir = path.join(homeDir, ".config", "t3code-workbench");
    const configPath = path.join(homeDir, ".hindsight", "coding-agent.json");
    const workspaceRoot = path.join(homeDir, "projects", "workbench");
    mkdirSync(workspaceRoot, { recursive: true });
    mkdirSync(workbenchDataDir, { recursive: true });

    const bankId = "coding-agent::workbench";
    const scenarioFile = path.join(workbenchDataDir, "hindsight-thread-pinned-pages.json");
    writeFileSync(
      scenarioFile,
      JSON.stringify(
        {
          version: 1,
          banks: {
            [bankId]: {
              defaultPinnedItems: [{ kind: "page", id: "legacy-keep" }],
            },
          },
          threads: {
            "legacy-thread-1": { bankId, items: [], updatedAt: "2026-12-10T00:00:00Z" },
          },
        },
        null,
        2,
      ),
      { mode: 0o600 },
    );

    const fake = createFakeHindsightBackend(bankId);
    const hindsight = new HindsightClient({
      configPath,
      apiUrl: "http://127.0.0.1:8888",
      homeDir,
      fetchImpl: fake.fetch,
    });
    const pageScenarioStore = new PageScenarioStore({ dataDir: workbenchDataDir });
    const service = new ProjectMemoryService({
      configPath,
      homeDir,
      t3StateDir: path.join(homeDir, ".t3", "userdata"),
      hindsight,
      pageScenarioStore,
    });
    await service.bindProject({ workspaceRoot, bankId });

    const authGetHeaders = {
      cookie: "t3_session=valid",
    };
    const jsonHeaders = {
      "content-type": "application/json",
      cookie: "t3_session=valid",
    };

    await withSidecarServer(
      { homeDir, workbenchDataDir, projectMemory: service },
      async (origin) => {
        const writeHeaders = { ...jsonHeaders, origin };

        // 1. Removed agent-docs route returns 404
        const oldAgentDocsRes = await fetch(
          `${origin}/api/workbench/agent-docs/overview?environmentId=env-local`,
          { headers: authGetHeaders },
        );
        assert.equal(oldAgentDocsRes.status, 404);

        // 2. GET project/pages returns custom tree, flat pages, and systemPages (builtin + initiative)
        const listRes = await fetch(
          `${origin}/api/workbench/hindsight/project/pages?environmentId=env-local&workspaceRoot=${encodeURIComponent(workspaceRoot)}`,
          { headers: authGetHeaders },
        );
        assert.equal(listRes.status, 200);
        const listed = (await listRes.json()) as {
          bankId: string;
          tree: Array<{ kind: string; id: string; name: string; children?: unknown[] }>;
          pages: Array<{ id: string; name: string; folderPath: string; capacityLevel: string }>;
          systemPages: Array<{ id: string; name: string; kind: string; folderPath: string }>;
        };
        assert.equal(listed.bankId, bankId);
        assert.equal(listed.pages.length, 1);
        assert.equal(listed.pages[0]?.id, "kp-ops-1");
        assert.equal(listed.pages[0]?.folderPath, "运维手册");
        assert.equal(listed.pages[0]?.capacityLevel, "warning");
        assert.equal(listed.systemPages.length, 2);
        assert.deepEqual(
          listed.systemPages.map((p) => ({ id: p.id, kind: p.kind, folderPath: p.folderPath })),
          [
            { id: "kp-builtin-1", kind: "builtin", folderPath: "" },
            { id: "kp-init-1", kind: "initiative", folderPath: "Initiatives" },
          ],
        );

        // 3. GET project/page returns full body + metadata for custom and system pages
        const customDetailRes = await fetch(
          `${origin}/api/workbench/hindsight/project/page?environmentId=env-local&bankId=${encodeURIComponent(bankId)}&pageId=kp-ops-1`,
          { headers: authGetHeaders },
        );
        assert.equal(customDetailRes.status, 200);
        const customDetail = (await customDetailRes.json()) as {
          id: string;
          isSystem: boolean;
          systemKind: string | null;
          body: string;
          sourceQuery: string;
          capacityLevel: string;
        };
        assert.equal(customDetail.isSystem, false);
        assert.equal(customDetail.systemKind, null);
        assert.match(customDetail.body, /127\.0\.0\.1:3880/);
        assert.equal(customDetail.sourceQuery, "整理部署步骤与端口分配");
        assert.equal(customDetail.capacityLevel, "warning");

        const sysDetailRes = await fetch(
          `${origin}/api/workbench/hindsight/project/page?environmentId=env-local&bankId=${encodeURIComponent(bankId)}&pageId=kp-builtin-1`,
          { headers: authGetHeaders },
        );
        assert.equal(sysDetailRes.status, 200);
        const sysDetail = (await sysDetailRes.json()) as {
          id: string;
          isSystem: boolean;
          systemKind: string | null;
          body: string;
        };
        assert.equal(sysDetail.isSystem, true);
        assert.equal(sysDetail.systemKind, "builtin");
        assert.match(sysDetail.body, /Core architecture overview/);

        // 4. POST project/pages rejects body / content fields (never accepts manual body write)
        const rejectBodyRes = await fetch(`${origin}/api/workbench/hindsight/project/pages`, {
          method: "POST",
          headers: writeHeaders,
          body: JSON.stringify({
            environmentId: "env-local",
            bankId,
            name: "禁止正文",
            sourceQuery: "总结规范",
            body: "# manual",
          }),
        });
        assert.equal(rejectBodyRes.status, 400);

        const rejectContentRes = await fetch(`${origin}/api/workbench/hindsight/project/pages`, {
          method: "POST",
          headers: writeHeaders,
          body: JSON.stringify({
            environmentId: "env-local",
            bankId,
            name: "禁止正文2",
            sourceQuery: "总结规范",
            content: "# manual",
          }),
        });
        assert.equal(rejectContentRes.status, 400);

        // 5. POST project/pages creates root page -> dual writes coding-agent.json customPages & toolGuideExtra
        const createRootRes = await fetch(`${origin}/api/workbench/hindsight/project/pages`, {
          method: "POST",
          headers: writeHeaders,
          body: JSON.stringify({
            environmentId: "env-local",
            bankId,
            name: "发布规范",
            sourceQuery: "汇总前后端构建、校验和线上核验步骤",
            consultScenario: "涉及发布上线时",
            globalConsult: true,
            tags: ["release", "ops"],
            maxTokens: 4096,
          }),
        });
        assert.equal(createRootRes.status, 200);
        const createdRoot = (await createRootRes.json()) as {
          page: { id: string; name: string; globalConsult: boolean; refreshCron: string | null };
          operationId: string | null;
        };
        assert.equal(createdRoot.page.name, "发布规范");
        assert.equal(createdRoot.page.globalConsult, true);
        assert.equal(createdRoot.page.refreshCron, resolveHourlyHashedCron(bankId, "发布规范"));
        assert.equal(fake.createPagePayloads.length, 1);
        assert.equal("body" in fake.createPagePayloads[0]!, false);
        assert.equal("content" in fake.createPagePayloads[0]!, false);
        assert.equal(
          (fake.createPagePayloads[0]!.trigger as Record<string, unknown>).full_refresh_cron,
          DEFAULT_FULL_REFRESH_CRON,
        );

        const cfgAfterCreate = JSON.parse(readFileSync(configPath, "utf8")) as {
          banks?: Record<
            string,
            {
              customPages?: Record<string, { source_query: string; tags?: string[] }>;
              toolGuideExtra?: string;
            }
          >;
        };
        assert.equal(
          cfgAfterCreate.banks?.[bankId]?.customPages?.["发布规范"]?.source_query,
          "汇总前后端构建、校验和线上核验步骤",
        );
        assert.match(
          cfgAfterCreate.banks?.[bankId]?.toolGuideExtra ?? "",
          /涉及发布上线时 → 先读「发布规范」/,
        );

        // 6. Create nested page with local scenario (non-global) -> stored in PageScenarioStore without clobbering legacy fields
        const createNestedRes = await fetch(`${origin}/api/workbench/hindsight/project/pages`, {
          method: "POST",
          headers: writeHeaders,
          body: JSON.stringify({
            environmentId: "env-local",
            bankId,
            parentId: "kf-ops",
            name: "回滚预案",
            sourceQuery: "汇总线上回滚步骤",
            consultScenario: "需要回滚版本时",
            globalConsult: false,
            trigger: {
              mode: "full",
              refreshAfterConsolidation: true,
              budget: "high",
              factTypes: ["world", "experience"],
              excludeMentalModels: true,
              keepTrace: true,
            },
          }),
        });
        assert.equal(createNestedRes.status, 200);
        const createdNested = (await createNestedRes.json()) as {
          page: { id: string; folderPath: string; globalConsult: boolean; consultScenario: string };
        };
        assert.equal(createdNested.page.folderPath, "运维手册");
        assert.equal(createdNested.page.globalConsult, false);
        assert.equal(createdNested.page.consultScenario, "需要回滚版本时");

        const scenarioJson = JSON.parse(readFileSync(scenarioFile, "utf8")) as {
          banks: Record<string, Record<string, unknown>>;
          threads: Record<string, unknown>;
        };
        assert.equal(statSync(scenarioFile).mode & 0o777, 0o600);
        assert.ok(scenarioJson.threads["legacy-thread-1"]);
        assert.deepEqual(scenarioJson.banks[bankId]?.defaultPinnedItems, [
          { kind: "page", id: "legacy-keep" },
        ]);
        assert.equal(
          (scenarioJson.banks[bankId]?.pageScenarios as Record<string, string>)?.[
            createdNested.page.id
          ],
          "需要回滚版本时",
        );

        // 7. PUT project/pages rejects body/content AND rejects system page edit with 403
        const editBodyReject = await fetch(`${origin}/api/workbench/hindsight/project/pages`, {
          method: "PUT",
          headers: writeHeaders,
          body: JSON.stringify({
            environmentId: "env-local",
            bankId,
            pageId: createdRoot.page.id,
            body: "hack",
          }),
        });
        assert.equal(editBodyReject.status, 400);

        const editSystemReject = await fetch(`${origin}/api/workbench/hindsight/project/pages`, {
          method: "PUT",
          headers: writeHeaders,
          body: JSON.stringify({
            environmentId: "env-local",
            bankId,
            pageId: "kp-builtin-1",
            name: "Renamed built-in",
          }),
        });
        assert.equal(editSystemReject.status, 403);

        // 8. PUT project/pages updates metadata & renames root page -> updates coding-agent.json
        const updateRootRes = await fetch(`${origin}/api/workbench/hindsight/project/pages`, {
          method: "PUT",
          headers: writeHeaders,
          body: JSON.stringify({
            environmentId: "env-local",
            bankId,
            pageId: createdRoot.page.id,
            name: "上线核验规范",
            sourceQuery: "汇总上线核验与健康检查口径",
            consultScenario: "准备发布新版本时",
            globalConsult: true,
          }),
        });
        assert.equal(updateRootRes.status, 200);
        const updatedRoot = (await updateRootRes.json()) as {
          page: { name: string; sourceQuery: string; consultScenario: string };
        };
        assert.equal(updatedRoot.page.name, "上线核验规范");
        const cfgAfterUpdate = JSON.parse(readFileSync(configPath, "utf8")) as {
          banks?: Record<
            string,
            {
              customPages?: Record<string, { source_query: string }>;
              toolGuideExtra?: string;
            }
          >;
        };
        assert.equal(cfgAfterUpdate.banks?.[bankId]?.customPages?.["发布规范"], undefined);
        assert.equal(
          cfgAfterUpdate.banks?.[bankId]?.customPages?.["上线核验规范"]?.source_query,
          "汇总上线核验与健康检查口径",
        );
        assert.match(
          cfgAfterUpdate.banks?.[bankId]?.toolGuideExtra ?? "",
          /准备发布新版本时 → 先读「上线核验规范」/,
        );

        // 9. Folder CRUD (create, rename/move, cycle protection, delete)
        const createFolderRes = await fetch(`${origin}/api/workbench/hindsight/project/folders`, {
          method: "POST",
          headers: writeHeaders,
          body: JSON.stringify({
            environmentId: "env-local",
            bankId,
            name: "前端规范",
            consultScenario: "修改页面布局时",
            globalConsult: true,
          }),
        });
        assert.equal(createFolderRes.status, 200);
        const createdFolder = (await createFolderRes.json()) as {
          folder: { id: string; name: string; folderPath: string };
        };
        assert.equal(createdFolder.folder.folderPath, "前端规范");

        const renameFolderRes = await fetch(`${origin}/api/workbench/hindsight/project/folders`, {
          method: "PUT",
          headers: writeHeaders,
          body: JSON.stringify({
            environmentId: "env-local",
            bankId,
            folderId: createdFolder.folder.id,
            name: "界面规范",
            parentId: "kf-ops",
          }),
        });
        assert.equal(renameFolderRes.status, 200);
        const renamedFolder = (await renameFolderRes.json()) as {
          folder: { folderPath: string };
        };
        assert.equal(renamedFolder.folder.folderPath, "运维手册/界面规范");

        // Moving folder into itself is rejected
        const cycleRes = await fetch(`${origin}/api/workbench/hindsight/project/folders`, {
          method: "PATCH",
          headers: writeHeaders,
          body: JSON.stringify({
            environmentId: "env-local",
            bankId,
            folderId: createdFolder.folder.id,
            parentId: createdFolder.folder.id,
          }),
        });
        assert.equal(cycleRes.status, 400);

        const delFolderRes = await fetch(`${origin}/api/workbench/hindsight/project/folders`, {
          method: "DELETE",
          headers: writeHeaders,
          body: JSON.stringify({
            environmentId: "env-local",
            bankId,
            folderId: createdFolder.folder.id,
          }),
        });
        assert.equal(delFolderRes.status, 200);

        // 10. Refresh delta & full (custom page + system page)
        const deltaRefreshRes = await fetch(
          `${origin}/api/workbench/hindsight/project/pages/refresh`,
          {
            method: "POST",
            headers: writeHeaders,
            body: JSON.stringify({
              environmentId: "env-local",
              bankId,
              pageId: "kp-ops-1",
              mode: "delta",
            }),
          },
        );
        assert.equal(deltaRefreshRes.status, 200);
        assert.deepEqual(fake.refreshCalls[0], { mmId: "mm-ops-1", body: {} });

        const fullRefreshRes = await fetch(
          `${origin}/api/workbench/hindsight/project/pages/refresh`,
          {
            method: "POST",
            headers: writeHeaders,
            body: JSON.stringify({
              environmentId: "env-local",
              bankId,
              pageId: "kp-builtin-1",
              mode: "full",
            }),
          },
        );
        assert.equal(fullRefreshRes.status, 200);
        assert.deepEqual(fake.refreshCalls[1], { mmId: "mm-builtin-1", body: { mode: "full" } });

        // 11. Search pages across both custom and system pages
        const searchRes = await fetch(
          `${origin}/api/workbench/hindsight/project/pages/search?environmentId=env-local&bankId=${encodeURIComponent(bankId)}&q=architecture`,
          { headers: authGetHeaders },
        );
        assert.equal(searchRes.status, 200);
        const searched = (await searchRes.json()) as {
          hits: Array<{ pageId: string; isSystem: boolean; systemKind: string | null }>;
        };
        assert.equal(searched.hits.length, 1);
        assert.equal(searched.hits[0]?.pageId, "kp-builtin-1");
        assert.equal(searched.hits[0]?.isSystem, true);
        assert.equal(searched.hits[0]?.systemKind, "builtin");

        // 12. DELETE project/pages refuses built-in page with 403 and deletes custom page cleanly
        const delSysRes = await fetch(`${origin}/api/workbench/hindsight/project/pages`, {
          method: "DELETE",
          headers: writeHeaders,
          body: JSON.stringify({
            environmentId: "env-local",
            bankId,
            pageId: "kp-builtin-1",
          }),
        });
        assert.equal(delSysRes.status, 403);

        const delCustomRes = await fetch(`${origin}/api/workbench/hindsight/project/pages`, {
          method: "DELETE",
          headers: writeHeaders,
          body: JSON.stringify({
            environmentId: "env-local",
            bankId,
            pageId: createdRoot.page.id,
          }),
        });
        assert.equal(delCustomRes.status, 200);
        const cfgAfterDelete = JSON.parse(readFileSync(configPath, "utf8")) as {
          banks?: Record<string, { customPages?: unknown; toolGuideExtra?: string }>;
        };
        assert.equal(cfgAfterDelete.banks?.[bankId]?.customPages, undefined);
        assert.equal(cfgAfterDelete.banks?.[bankId]?.toolGuideExtra, undefined);

        // 13. Non-local env rejected (400 not_local_environment) and missing content-type rejected (415)
        const remoteRes = await fetch(
          `${origin}/api/workbench/hindsight/project/pages?environmentId=env-remote&bankId=${encodeURIComponent(bankId)}`,
          { headers: authGetHeaders },
        );
        assert.equal(remoteRes.status, 400);
        const remoteErr = (await remoteRes.json()) as { error?: { code?: string } };
        assert.equal(remoteErr.error?.code, "not_local_environment");

        const badCtRes = await fetch(`${origin}/api/workbench/hindsight/project/pages`, {
          method: "POST",
          headers: { "content-type": "text/plain", cookie: "t3_session=valid", origin },
          body: "{}",
        });
        assert.equal(badCtRes.status, 415);
      },
    );

    // 14. Unauthenticated request returns 401 JSON
    await withSidecarServer(
      { homeDir, workbenchDataDir, projectMemory: service, authenticated: false },
      async (origin) => {
        const res = await fetch(
          `${origin}/api/workbench/hindsight/project/pages?environmentId=env-local&bankId=${encodeURIComponent(bankId)}`,
        );
        assert.equal(res.status, 401);
        const payload = (await res.json()) as { error?: { code?: string } };
        assert.equal(payload.error?.code, "unauthorized");
      },
    );
  });

  it("supports dry-run preview, batch refresh (folderId, pageIds, staleOnly, partial failure isolation), and full advanced page parameter round-trip over HTTP", async () => {
    const homeDir = createTempDir("t3-pm-advanced-");
    const workbenchDataDir = path.join(homeDir, ".config", "t3code-workbench");
    const configPath = path.join(homeDir, ".hindsight", "coding-agent.json");
    const workspaceRoot = path.join(homeDir, "projects", "workbench");
    mkdirSync(workspaceRoot, { recursive: true });
    mkdirSync(workbenchDataDir, { recursive: true });

    const bankId = "coding-agent::workbench";
    const fake = createFakeHindsightBackend(bankId);

    // Add a nested subfolder with a stale page and an orphan page without mentalModelId inside kf-ops
    const opsFolder = fake.roots.find((node) => node.id === "kf-ops")!;
    opsFolder.children.push({
      id: "kf-ops-sub",
      kind: "folder",
      name: "监控告警",
      parent_id: "kf-ops",
      mental_model_id: null,
      managed: false,
      description: null,
      tags: [],
      timestamp: "2026-12-13T08:00:00Z",
      is_stale: false,
      last_refresh_failed_at: null,
      trigger: null,
      children: [
        {
          id: "kp-ops-sub-1",
          kind: "page",
          name: "告警阈值",
          parent_id: "kf-ops-sub",
          mental_model_id: "mm-ops-sub-1",
          managed: false,
          description: "汇总告警阈值",
          tags: ["alert"],
          timestamp: "2026-12-13T08:00:00Z",
          is_stale: true,
          last_refresh_failed_at: null,
          trigger: null,
          children: [],
        },
        {
          id: "kp-ops-orphan",
          kind: "page",
          name: "无模型占位页",
          parent_id: "kf-ops-sub",
          mental_model_id: null,
          managed: false,
          description: "placeholder",
          tags: [],
          timestamp: null,
          is_stale: true,
          last_refresh_failed_at: null,
          trigger: null,
          children: [],
        },
      ],
    });
    fake.bodies.set("kp-ops-sub-1", "# 告警阈值\n\nCPU > 85% 触发告警。");
    fake.mentalModels.set("mm-ops-sub-1", {
      id: "mm-ops-sub-1",
      bank_id: bankId,
      name: "告警阈值",
      source_query: "汇总告警阈值",
      content: "# 告警阈值\n\nCPU > 85% 触发告警。",
      tags: ["alert"],
      max_tokens: 4096,
      trigger: null,
      is_stale: true,
      last_refreshed_at: "2026-12-13T08:00:00Z",
      last_full_refreshed_at: null,
      created_at: "2026-12-10T00:00:00Z",
      reflect_response: { document_tokens: 600, document_budget: 4096 },
    });

    const hindsight = new HindsightClient({
      configPath,
      apiUrl: "http://127.0.0.1:8888",
      homeDir,
      fetchImpl: fake.fetch,
    });
    const pageScenarioStore = new PageScenarioStore({ dataDir: workbenchDataDir });
    const service = new ProjectMemoryService({
      configPath,
      homeDir,
      t3StateDir: path.join(homeDir, ".t3", "userdata"),
      hindsight,
      pageScenarioStore,
    });
    await service.bindProject({ workspaceRoot, bankId });

    const authGetHeaders = { cookie: "t3_session=valid" };

    await withSidecarServer(
      { homeDir, workbenchDataDir, projectMemory: service },
      async (origin) => {
        const writeHeaders = {
          "content-type": "application/json",
          cookie: "t3_session=valid",
          origin,
        };

        // 1. Dry-run preview on custom page computes unified diff and does not mutate online content
        const bodyBefore = fake.bodies.get("kp-ops-1");
        const previewRes = await fetch(`${origin}/api/workbench/hindsight/project/pages/preview`, {
          method: "POST",
          headers: writeHeaders,
          body: JSON.stringify({
            environmentId: "env-local",
            bankId,
            pageId: "kp-ops-1",
          }),
        });
        assert.equal(previewRes.status, 200);
        const preview = (await previewRes.json()) as {
          mode: string;
          pageId: string;
          mentalModelId: string;
          currentContent: string;
          candidateContent: string;
          diff: string;
          basedOnCount: number | null;
          documentTokens: number;
          maxTokens: number;
          capacityRatio: number;
          capacityLevel: string;
          warnings: string[];
        };
        assert.equal(preview.mode, "dry-run");
        assert.equal(preview.pageId, "kp-ops-1");
        assert.equal(preview.mentalModelId, "mm-ops-1");
        assert.equal(preview.currentContent, bodyBefore);
        assert.match(preview.candidateContent, /新增检查项/);
        assert.match(preview.diff, /^@@ /mu);
        assert.match(preview.diff, /^\+## 新增检查项/mu);
        assert.equal(preview.basedOnCount, 4);
        assert.equal(preview.documentTokens, 3600);
        assert.equal(preview.maxTokens, 4096);
        assert.equal(preview.capacityLevel, "warning");
        assert.deepEqual(preview.warnings, ["接近容量上限，建议拆分页面"]);
        assert.equal(fake.bodies.get("kp-ops-1"), bodyBefore);

        // Dry-run preview validation errors
        const missingTargetRes = await fetch(
          `${origin}/api/workbench/hindsight/project/pages/preview`,
          {
            method: "POST",
            headers: writeHeaders,
            body: JSON.stringify({ environmentId: "env-local", bankId }),
          },
        );
        assert.equal(missingTargetRes.status, 400);

        const missingModelRes = await fetch(
          `${origin}/api/workbench/hindsight/project/pages/preview`,
          {
            method: "POST",
            headers: writeHeaders,
            body: JSON.stringify({
              environmentId: "env-local",
              bankId,
              pageId: "kp-ops-orphan",
            }),
          },
        );
        assert.equal(missingModelRes.status, 404);

        // 2. Batch refresh by folderId (recursively refreshes descendant pages with mentalModelId, skips orphan)
        const folderBatchRes = await fetch(
          `${origin}/api/workbench/hindsight/project/pages/refresh-batch`,
          {
            method: "POST",
            headers: writeHeaders,
            body: JSON.stringify({
              environmentId: "env-local",
              bankId,
              folderId: "kf-ops",
              mode: "full",
            }),
          },
        );
        assert.equal(folderBatchRes.status, 200);
        const folderBatch = (await folderBatchRes.json()) as {
          mode: string;
          total: number;
          succeeded: number;
          failed: number;
          items: Array<{ pageId: string; name: string; ok: boolean; error?: string }>;
        };
        assert.equal(folderBatch.mode, "full");
        assert.equal(folderBatch.total, 2);
        assert.equal(folderBatch.succeeded, 2);
        assert.equal(folderBatch.failed, 0);
        assert.deepEqual(
          folderBatch.items.map((item) => item.pageId),
          ["kp-ops-1", "kp-ops-sub-1"],
        );
        assert.deepEqual(fake.refreshCalls.slice(-2), [
          { mmId: "mm-ops-1", body: { mode: "full" } },
          { mmId: "mm-ops-sub-1", body: { mode: "full" } },
        ]);

        // 3. Batch refresh by staleOnly: true (includes stale system + custom pages, skips orphan)
        const staleBatchRes = await fetch(
          `${origin}/api/workbench/hindsight/project/pages/refresh-batch`,
          {
            method: "POST",
            headers: writeHeaders,
            body: JSON.stringify({
              environmentId: "env-local",
              bankId,
              staleOnly: true,
              mode: "delta",
            }),
          },
        );
        assert.equal(staleBatchRes.status, 200);
        const staleBatch = (await staleBatchRes.json()) as {
          total: number;
          succeeded: number;
          failed: number;
          items: Array<{ pageId: string; ok: boolean }>;
        };
        assert.equal(staleBatch.total, 2);
        assert.equal(staleBatch.succeeded, 2);
        assert.equal(staleBatch.failed, 0);
        assert.deepEqual(
          staleBatch.items.map((item) => item.pageId),
          ["kp-init-1", "kp-ops-sub-1"],
        );

        // 4. Batch refresh by pageIds with partial failure isolation
        fake.failRefreshMentalModelIds.add("mm-ops-sub-1");
        const partialBatchRes = await fetch(
          `${origin}/api/workbench/hindsight/project/pages/refresh-batch`,
          {
            method: "POST",
            headers: writeHeaders,
            body: JSON.stringify({
              environmentId: "env-local",
              bankId,
              pageIds: ["kp-ops-1", "kp-ops-sub-1", "kp-ops-orphan", "kp-nonexistent"],
              mode: "delta",
            }),
          },
        );
        assert.equal(partialBatchRes.status, 200);
        const partialBatch = (await partialBatchRes.json()) as {
          total: number;
          succeeded: number;
          failed: number;
          items: Array<{ pageId: string; name: string; ok: boolean; error?: string }>;
        };
        assert.equal(partialBatch.total, 2);
        assert.equal(partialBatch.succeeded, 1);
        assert.equal(partialBatch.failed, 1);
        assert.equal(partialBatch.items[0]?.pageId, "kp-ops-1");
        assert.equal(partialBatch.items[0]?.ok, true);
        assert.equal(partialBatch.items[1]?.pageId, "kp-ops-sub-1");
        assert.equal(partialBatch.items[1]?.ok, false);
        assert.ok(partialBatch.items[1]?.error);
        fake.failRefreshMentalModelIds.clear();

        // Missing selector rejected with 400; missing folder rejected with 404
        const noSelectorRes = await fetch(
          `${origin}/api/workbench/hindsight/project/pages/refresh-batch`,
          {
            method: "POST",
            headers: writeHeaders,
            body: JSON.stringify({ environmentId: "env-local", bankId }),
          },
        );
        assert.equal(noSelectorRes.status, 400);

        const missingFolderRes = await fetch(
          `${origin}/api/workbench/hindsight/project/pages/refresh-batch`,
          {
            method: "POST",
            headers: writeHeaders,
            body: JSON.stringify({
              environmentId: "env-local",
              bankId,
              folderId: "kf-missing",
            }),
          },
        );
        assert.equal(missingFolderRes.status, 404);

        // 5. Full advanced parameters write + readback on createCustomPage & updateCustomPage
        const tagGroups = [
          {
            and: [
              { tags: ["repo:t3code"], match: "all" },
              { not: { tags: ["deprecated"], match: "any" } },
            ],
          },
        ];
        const responseSchema = {
          type: "object",
          properties: {
            summary: { type: "string" },
            checks: { type: "array", items: { type: "string" } },
          },
          required: ["summary"],
        };
        const createAdvRes = await fetch(`${origin}/api/workbench/hindsight/project/pages`, {
          method: "POST",
          headers: writeHeaders,
          body: JSON.stringify({
            environmentId: "env-local",
            bankId,
            parentId: "kf-ops",
            name: "高阶配置页",
            sourceQuery: "汇总高阶配置策略与约束",
            consultScenario: "调整 Hindsight 知识页刷新参数时",
            globalConsult: true,
            tags: ["repo:t3code", "knowledge:convention"],
            maxTokens: 6144,
            trigger: {
              mode: "delta",
              refreshAfterConsolidation: false,
              refreshCron: "0 3 * * *",
              fullRefreshCron: "0 3 1 * *",
              budget: "high",
              tagsMatch: "any_strict",
              tagGroups,
              responseSchema,
              excludeMentalModels: true,
              includeChunks: true,
            },
          }),
        });
        assert.equal(createAdvRes.status, 200);
        const createdAdv = (await createAdvRes.json()) as { page: { id: string } };

        const readBackRes = await fetch(
          `${origin}/api/workbench/hindsight/project/page?environmentId=env-local&bankId=${encodeURIComponent(bankId)}&pageId=${encodeURIComponent(createdAdv.page.id)}`,
          { headers: authGetHeaders },
        );
        assert.equal(readBackRes.status, 200);
        const readBack = (await readBackRes.json()) as {
          tags: string[];
          maxTokens: number;
          consultScenario: string;
          globalConsult: boolean;
          trigger: {
            tagsMatch: string;
            tagGroups: unknown;
            responseSchema: unknown;
            refreshAfterConsolidation: boolean;
            refreshCron: string | null;
            fullRefreshCron: string | null;
            budget: string;
            excludeMentalModels: boolean;
            includeChunks: boolean;
          };
        };
        assert.deepEqual(readBack.tags, ["repo:t3code", "knowledge:convention"]);
        assert.equal(readBack.maxTokens, 6144);
        assert.equal(readBack.consultScenario, "调整 Hindsight 知识页刷新参数时");
        assert.equal(readBack.globalConsult, true);
        assert.equal(readBack.trigger.tagsMatch, "any_strict");
        assert.deepEqual(readBack.trigger.tagGroups, tagGroups);
        assert.deepEqual(readBack.trigger.responseSchema, responseSchema);
        assert.equal(readBack.trigger.refreshAfterConsolidation, false);
        assert.equal(readBack.trigger.refreshCron, "0 3 * * *");
        assert.equal(readBack.trigger.fullRefreshCron, "0 3 1 * *");
        assert.equal(readBack.trigger.budget, "high");
        assert.equal(readBack.trigger.excludeMentalModels, true);
        assert.equal(readBack.trigger.includeChunks, true);

        // Update advanced parameters: switch to refreshAfterConsolidation=true and clear tagGroups/responseSchema
        const updateAdvRes = await fetch(`${origin}/api/workbench/hindsight/project/pages`, {
          method: "PUT",
          headers: writeHeaders,
          body: JSON.stringify({
            environmentId: "env-local",
            bankId,
            pageId: createdAdv.page.id,
            maxTokens: 3072,
            consultScenario: "仅本地查阅场景",
            globalConsult: false,
            trigger: {
              refreshAfterConsolidation: true,
              refreshCron: null,
              fullRefreshCron: null,
              budget: "low",
              tagsMatch: "exact",
              tagGroups: null,
              responseSchema: null,
              excludeMentalModels: false,
              includeChunks: false,
            },
          }),
        });
        assert.equal(updateAdvRes.status, 200);

        const readAfterUpdateRes = await fetch(
          `${origin}/api/workbench/hindsight/project/page?environmentId=env-local&bankId=${encodeURIComponent(bankId)}&pageId=${encodeURIComponent(createdAdv.page.id)}`,
          { headers: authGetHeaders },
        );
        assert.equal(readAfterUpdateRes.status, 200);
        const readAfterUpdate = (await readAfterUpdateRes.json()) as typeof readBack;
        assert.equal(readAfterUpdate.maxTokens, 3072);
        assert.equal(readAfterUpdate.consultScenario, "仅本地查阅场景");
        assert.equal(readAfterUpdate.globalConsult, false);
        assert.equal(readAfterUpdate.trigger.refreshAfterConsolidation, true);
        assert.equal(readAfterUpdate.trigger.refreshCron, null);
        assert.equal(readAfterUpdate.trigger.fullRefreshCron, null);
        assert.equal(readAfterUpdate.trigger.budget, "low");
        assert.equal(readAfterUpdate.trigger.tagsMatch, "exact");
        assert.equal(readAfterUpdate.trigger.tagGroups, null);
        assert.equal(readAfterUpdate.trigger.responseSchema, null);
        assert.equal(readAfterUpdate.trigger.excludeMentalModels, false);
        assert.equal(readAfterUpdate.trigger.includeChunks, false);
      },
    );
  });

  it("keeps removed draft, seed, and pinned-pages routes returning 404 not_found", async () => {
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

    const removedRoutes: ReadonlyArray<{ readonly method: string; readonly action: string }> = [
      { method: "POST", action: "project/seed" },
      { method: "GET", action: "project/page-draft" },
      { method: "POST", action: "project/page-draft/apply" },
      { method: "GET", action: "thread-pinned-pages" },
      { method: "PUT", action: "thread-pinned-pages" },
      { method: "POST", action: "thread-pinned-pages/prepare" },
    ];

    for (const route of removedRoutes) {
      const stream = Readable.from([
        Buffer.from(
          JSON.stringify({
            environmentId: "env-local",
            workspaceRoot,
          }),
          "utf8",
        ),
      ]) as Readable & Partial<IncomingMessage>;
      stream.method = route.method;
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
            route.action,
            stream as IncomingMessage,
            fakeResponse as unknown as ServerResponse,
            new URL(`http://127.0.0.1/api/workbench/hindsight/${route.action}`),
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
    }
  });
});
