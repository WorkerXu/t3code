import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";

import { LocalEnvironmentResolver, SessionAuthenticator } from "../src/auth.ts";
import type { SidecarConfig } from "../src/config.ts";
import { HindsightClient } from "../src/memory/hindsightClient.ts";
import { ProjectMemoryService } from "../src/memory/projectMemory.ts";
import {
  RepoEntityLabelsSyncer,
  buildRepoEntityLabelGroup,
  mergeRepoEntityLabelGroup,
} from "../src/memory/repoEntityLabelsSync.ts";
import { createServer } from "../src/server.ts";
import { Logger } from "../src/shared/logger.ts";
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

interface SeedProjectRow {
  readonly projectId: string;
  readonly workspaceRoot: string;
  readonly trackedFoldersJson: string;
  readonly deletedAt?: string | null;
}

function writeProjectsSqlite(databasePath: string, rows: readonly SeedProjectRow[]): void {
  mkdirSync(path.dirname(databasePath), { recursive: true });
  const db = new DatabaseSync(databasePath);
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS projection_projects (
        project_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        workspace_root TEXT NOT NULL,
        tracked_folders_json TEXT NOT NULL DEFAULT '[]',
        deleted_at TEXT
      );
      DELETE FROM projection_projects;
    `);
    const stmt = db.prepare(
      "INSERT INTO projection_projects (project_id, title, workspace_root, tracked_folders_json, deleted_at) VALUES (?, ?, ?, ?, ?)",
    );
    for (const row of rows) {
      stmt.run(
        row.projectId,
        path.basename(row.workspaceRoot),
        row.workspaceRoot,
        row.trackedFoldersJson,
        row.deletedAt ?? null,
      );
    }
  } finally {
    db.close();
  }
}

interface MockHindsightRequestLog {
  readonly method: string;
  readonly pathname: string;
  readonly bankId: string;
  readonly body: unknown;
}

interface MockHindsightBankState {
  entityLabels: Record<string, unknown>[];
}

async function withMockHindsightHttpServer(
  initialBanks: Readonly<Record<string, readonly Record<string, unknown>[]>>,
  run: (ctx: {
    readonly origin: string;
    readonly banks: Map<string, MockHindsightBankState>;
    readonly requests: MockHindsightRequestLog[];
    readonly holdNextGet: () => {
      readonly arrived: Promise<void>;
      readonly release: () => void;
    };
    readonly waitForPatch: (
      predicate: (bankId: string, labels: readonly Record<string, unknown>[]) => boolean,
    ) => Promise<void>;
    readonly getMaxInFlightForBank: (bankId: string) => number;
  }) => Promise<void>,
): Promise<void> {
  const banks = new Map<string, MockHindsightBankState>();
  for (const [bankId, labels] of Object.entries(initialBanks)) {
    banks.set(bankId, {
      entityLabels: labels.map((entry) => structuredClone(entry)),
    });
  }
  const requests: MockHindsightRequestLog[] = [];
  const inFlightByBank = new Map<string, number>();
  const maxInFlightByBank = new Map<string, number>();
  let pendingGetHold: {
    readonly onArrive: () => void;
    readonly gate: Promise<void>;
  } | null = null;
  const patchWaiters: Array<{
    readonly predicate: (bankId: string, labels: readonly Record<string, unknown>[]) => boolean;
    readonly resolve: () => void;
  }> = [];

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const match = /^\/v1\/default\/banks\/([^/]+)\/config$/u.exec(url.pathname);
    if (!match?.[1]) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ detail: "not found" }));
      return;
    }

    const bankId = decodeURIComponent(match[1]);
    const currentInFlight = (inFlightByBank.get(bankId) ?? 0) + 1;
    inFlightByBank.set(bankId, currentInFlight);
    maxInFlightByBank.set(bankId, Math.max(maxInFlightByBank.get(bankId) ?? 0, currentInFlight));

    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const parsedBody = rawBody.length > 0 ? (JSON.parse(rawBody) as unknown) : null;

      requests.push({
        method: req.method ?? "GET",
        pathname: url.pathname,
        bankId,
        body: parsedBody,
      });

      if (req.method === "GET" && pendingGetHold !== null) {
        const hold = pendingGetHold;
        pendingGetHold = null;
        hold.onArrive();
        await hold.gate;
      }

      const bank = banks.get(bankId);
      if (!bank) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ detail: `Bank '${bankId}' not found` }));
        return;
      }

      if (req.method === "GET") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            bank_id: bankId,
            config: {
              recall_prefer_observations: true,
              entity_labels: bank.entityLabels,
            },
            overrides: {},
          }),
        );
        return;
      }

      if (req.method === "PATCH") {
        const updates = (parsedBody as { updates?: { entity_labels?: Record<string, unknown>[] } })
          ?.updates;
        if (Array.isArray(updates?.entity_labels)) {
          // Simulate Hindsight 1.3.0 normalizing default `fields: {}` on stored groups.
          bank.entityLabels = updates.entity_labels.map((group) => ({
            fields: {},
            ...structuredClone(group),
          }));
          for (let i = patchWaiters.length - 1; i >= 0; i -= 1) {
            const waiter = patchWaiters[i]!;
            if (waiter.predicate(bankId, bank.entityLabels)) {
              patchWaiters.splice(i, 1);
              waiter.resolve();
            }
          }
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            bank_id: bankId,
            config: {
              recall_prefer_observations: true,
              entity_labels: bank.entityLabels,
            },
            overrides: {
              entity_labels: bank.entityLabels,
            },
          }),
        );
        return;
      }

      res.writeHead(405, { "content-type": "application/json" });
      res.end(JSON.stringify({ detail: "method not allowed" }));
    } finally {
      inFlightByBank.set(bankId, Math.max(0, (inFlightByBank.get(bankId) ?? 1) - 1));
    }
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  const origin = `http://127.0.0.1:${String(addr.port)}`;
  try {
    await run({
      origin,
      banks,
      requests,
      holdNextGet: () => {
        let onArrive!: () => void;
        let release!: () => void;
        const arrived = new Promise<void>((resolve) => {
          onArrive = resolve;
        });
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        pendingGetHold = { onArrive, gate };
        return { arrived, release };
      },
      waitForPatch: (predicate) => {
        for (const [bId, state] of banks.entries()) {
          if (predicate(bId, state.entityLabels)) {
            return Promise.resolve();
          }
        }
        return new Promise<void>((resolve) => {
          patchWaiters.push({ predicate, resolve });
        });
      },
      getMaxInFlightForBank: (bankId) => maxInFlightByBank.get(bankId) ?? 0,
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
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
  const authenticated = options.authenticated ?? true;
  const permissions = options.permissions ?? ["orchestration:read", "orchestration:operate"];
  const localEnvironmentFetch = recordingFetch(() =>
    jsonResponse({ environmentId: "env-local" }),
  ).fetch;
  const authFetch = recordingFetch(() =>
    jsonResponse(authenticated ? { authenticated: true, permissions } : { authenticated: false }),
  ).fetch;

  const config: SidecarConfig = {
    host: "127.0.0.1",
    port: 0,
    t3ServerOrigin: "http://127.0.0.1:5733",
    t3StateDir: path.join(options.homeDir, ".t3", "userdata"),
    t3DatabasePath: path.join(options.homeDir, ".t3", "userdata", "statev2.sqlite"),
    workbenchDataDir: options.workbenchDataDir,
    homeDir: options.homeDir,
    magpieBaseUrl: "http://127.0.0.1:3430",
    magpieWebKey: null,
    magpieConfigDir: path.join(options.homeDir, ".config", "magpie"),
    magpieLibraryDir: path.join(options.homeDir, ".config", "magpie", "library"),
    allowedOrigins: [],
    trustedProxyProto: false,
    githubToken: null,
    geminiTestOrigin: null,
    fetchTimeoutMs: 5000,
  };

  const server = createServer({
    config,
    skills: {} as SkillsShService,
    installer: {} as Installer,
    auth: new SessionAuthenticator({
      origin: config.t3ServerOrigin,
      timeoutMs: 1000,
      fetchImpl: authFetch,
    }),
    localEnvironment: new LocalEnvironmentResolver({
      origin: config.t3ServerOrigin,
      timeoutMs: 1000,
      fetchImpl: localEnvironmentFetch,
    }),
    threadLaunchRelations: {
      listForThread: async () => ({ threadId: "", relations: [], truncated: false }),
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

const SAMPLE_KNOWLEDGE_GROUP: Record<string, unknown> = {
  key: "knowledge",
  type: "multi-values",
  tag: true,
  optional: true,
  fields: {},
  description: "Routing labels for Hindsight pages.",
  values: [
    { value: "decision", description: "Technical decision" },
    { value: "convention", description: "Project convention" },
  ],
};

const SAMPLE_CUSTOM_GROUP: Record<string, unknown> = {
  key: "domain",
  type: "value",
  tag: false,
  optional: true,
  description: "Custom domain label",
  values: [{ value: "billing", description: "Billing domain" }],
};

describe("RepoEntityLabelsSyncer", () => {
  it("builds deterministic repo LabelGroup with root names first, deduped, and case-insensitively sorted", () => {
    const group = buildRepoEntityLabelGroup({
      rootNames: ["zeta", "Alpha", "zeta"],
      repoNames: ["t3code", "Luxury", "codexhost-workbench", "Alpha", "t3code"],
    });

    assert.equal(group.key, "repo");
    assert.equal(group.type, "multi-values");
    assert.equal(group.tag, true);
    assert.equal(group.optional, false);
    assert.equal(
      group.description,
      "Required repository or workspace root scope for every fact. Select one or more specific repository names whenever the fact belongs to specific repositories; for cross-repo conventions, global rules, shared tooling, host deployment/environment, or anything not tied to a specific repository, always select the workspace root name (Alpha, zeta). Never leave empty.",
    );
    assert.deepEqual(group.values, [
      {
        value: "Alpha",
        description:
          "Workspace root (global rules, cross-repo conventions, shared tooling, host environment, or general fallback when no specific repository applies)",
      },
      {
        value: "zeta",
        description:
          "Workspace root (global rules, cross-repo conventions, shared tooling, host environment, or general fallback when no specific repository applies)",
      },
      { value: "codexhost-workbench", description: "Repository codexhost-workbench" },
      { value: "Luxury", description: "Repository Luxury" },
      { value: "t3code", description: "Repository t3code" },
    ]);

    const withoutRoot = buildRepoEntityLabelGroup({
      rootNames: [],
      repoNames: ["t3code"],
    });
    assert.equal(withoutRoot.optional, true);
  });

  it("preserves knowledge and user-created entity_labels groups, updates repo in place, and recognizes normalized equality with fields: {}", () => {
    const target = buildRepoEntityLabelGroup({
      rootNames: ["agent"],
      repoNames: ["t3code", "Luxury"],
    });

    // Append when absent
    const appended = mergeRepoEntityLabelGroup(
      [SAMPLE_KNOWLEDGE_GROUP, SAMPLE_CUSTOM_GROUP],
      target,
    );
    assert.equal(appended.changed, true);
    assert.equal(appended.nextLabels.length, 3);
    assert.deepEqual(appended.nextLabels[0], SAMPLE_KNOWLEDGE_GROUP);
    assert.deepEqual(appended.nextLabels[1], SAMPLE_CUSTOM_GROUP);
    assert.equal(appended.nextLabels[2]?.key, "repo");

    // Idempotent even when Hindsight adds default `fields: {}`
    const normalizedExisting = [
      SAMPLE_KNOWLEDGE_GROUP,
      { ...appended.nextLabels[2], fields: {} },
      SAMPLE_CUSTOM_GROUP,
    ];
    const unchanged = mergeRepoEntityLabelGroup(normalizedExisting, target);
    assert.equal(unchanged.changed, false);

    // Updating repo preserves original slot and order of all other groups
    const nextTarget = buildRepoEntityLabelGroup({
      rootNames: ["agent"],
      repoNames: ["t3code"],
    });
    const updated = mergeRepoEntityLabelGroup(normalizedExisting, nextTarget);
    assert.equal(updated.changed, true);
    assert.equal(updated.nextLabels.length, 3);
    assert.deepEqual(updated.nextLabels[0], SAMPLE_KNOWLEDGE_GROUP);
    assert.equal(updated.nextLabels[1]?.key, "repo");
    assert.deepEqual(updated.nextLabels[2], SAMPLE_CUSTOM_GROUP);
  });

  it("syncs multi-repo projects from read-only sqlite, unions multi-project banks, skips single-repo/scratch/deleted, and caches fingerprints", async () => {
    const homeDir = createTempDir("t3-repo-labels-");
    const t3StateDir = path.join(homeDir, ".t3", "userdata");
    const dbPath = path.join(t3StateDir, "statev2.sqlite");
    const configPath = path.join(homeDir, ".hindsight", "coding-agent.json");

    const agentRoot = path.join(homeDir, "agent");
    const extraRoot = path.join(homeDir, "Extra");
    const singleRoot = path.join(homeDir, "single-repo");
    const scratchRoot = path.join(homeDir, ".t3", "scratch");
    const deletedRoot = path.join(homeDir, "deleted-suite");

    await withMockHindsightHttpServer(
      {
        主工作区: [SAMPLE_KNOWLEDGE_GROUP, SAMPLE_CUSTOM_GROUP],
        "bank-single": [SAMPLE_KNOWLEDGE_GROUP],
        无项目: [SAMPLE_KNOWLEDGE_GROUP],
      },
      async ({ origin, banks, requests }) => {
        mkdirSync(path.dirname(configPath), { recursive: true });
        writeFileSync(
          configPath,
          JSON.stringify(
            {
              apiUrl: origin,
              mapPathToBank: {
                [agentRoot]: "主工作区",
                [extraRoot]: "主工作区",
                [singleRoot]: "bank-single",
                [scratchRoot]: "无项目",
                [deletedRoot]: "主工作区",
              },
            },
            null,
            2,
          ),
          "utf8",
        );

        writeProjectsSqlite(dbPath, [
          {
            projectId: "p-scratch",
            workspaceRoot: scratchRoot,
            trackedFoldersJson: "[]",
          },
          {
            projectId: "p-single",
            workspaceRoot: singleRoot,
            trackedFoldersJson: "[]",
          },
          {
            projectId: "p-deleted",
            workspaceRoot: deletedRoot,
            trackedFoldersJson: JSON.stringify([
              { path: path.join(deletedRoot, "ghost-repo"), name: "ghost-repo" },
            ]),
            deletedAt: "2026-12-10T00:00:00Z",
          },
          {
            projectId: "p-agent",
            workspaceRoot: `${agentRoot}/`,
            trackedFoldersJson: JSON.stringify([
              { path: path.join(agentRoot, "t3code"), name: "t3code", discovered: true },
              { path: path.join(agentRoot, "Luxury"), name: "Luxury", discovered: true },
              // Missing name falls back to path basename
              { path: `${path.join(agentRoot, "colab")}/` },
              // Same name as root gets deduplicated
              { path: path.join(agentRoot, "agent"), name: "agent" },
            ]),
          },
          {
            projectId: "p-extra",
            workspaceRoot: extraRoot,
            trackedFoldersJson: JSON.stringify([
              { path: path.join(extraRoot, "shared-lib"), name: "shared-lib" },
              { path: path.join(extraRoot, "t3code"), name: "t3code" },
            ]),
          },
        ]);

        // Prove strictly read-only SQLite access by making the DB file read-only (0o444)
        chmodSync(dbPath, 0o444);

        const hindsight = new HindsightClient({ configPath, homeDir });
        const syncer = new RepoEntityLabelsSyncer({
          configPath,
          homeDir,
          t3StateDir,
          databasePath: dbPath,
          hindsight,
        });

        // First sync: only 主工作区 gets GET + PATCH; bank-single and 无项目 are completely untouched
        const first = await syncer.syncOnce();
        assert.equal(first.ok, true);
        assert.deepEqual(first.syncedBanks, ["主工作区"]);
        assert.deepEqual(first.skippedBanks, []);
        assert.deepEqual(first.errors, []);

        assert.equal(requests.filter((r) => r.bankId === "bank-single").length, 0);
        assert.equal(requests.filter((r) => r.bankId === "无项目").length, 0);
        assert.equal(requests.filter((r) => r.method === "GET").length, 1);
        assert.equal(requests.filter((r) => r.method === "PATCH").length, 1);

        const savedLabels = banks.get("主工作区")!.entityLabels;
        assert.equal(savedLabels.length, 3);
        assert.equal(savedLabels[0]?.key, "knowledge");
        assert.equal(savedLabels[1]?.key, "domain");
        const repoGroup = savedLabels[2]!;
        assert.equal(repoGroup.key, "repo");
        assert.equal(repoGroup.type, "multi-values");
        assert.equal(repoGroup.tag, true);
        assert.equal(repoGroup.optional, false);
        assert.equal(
          repoGroup.description,
          "Required repository or workspace root scope for every fact. Select one or more specific repository names whenever the fact belongs to specific repositories; for cross-repo conventions, global rules, shared tooling, host deployment/environment, or anything not tied to a specific repository, always select the workspace root name (agent, Extra). Never leave empty.",
        );
        assert.deepEqual(repoGroup.values, [
          {
            value: "agent",
            description:
              "Workspace root (global rules, cross-repo conventions, shared tooling, host environment, or general fallback when no specific repository applies)",
          },
          {
            value: "Extra",
            description:
              "Workspace root (global rules, cross-repo conventions, shared tooling, host environment, or general fallback when no specific repository applies)",
          },
          { value: "colab", description: "Repository colab" },
          { value: "Luxury", description: "Repository Luxury" },
          { value: "shared-lib", description: "Repository shared-lib" },
          { value: "t3code", description: "Repository t3code" },
        ]);

        // Second sync with unchanged state: ZERO network requests (fingerprint cache hit)
        const requestCountBeforeSecond = requests.length;
        const second = await syncer.syncOnce();
        assert.equal(second.ok, true);
        assert.deepEqual(second.syncedBanks, []);
        assert.deepEqual(second.skippedBanks, ["主工作区"]);
        assert.equal(requests.length, requestCountBeforeSecond);

        // Fresh syncer (cold cache) against already-synced Hindsight: 1 GET, 0 PATCH
        const coldSyncer = new RepoEntityLabelsSyncer({
          configPath,
          homeDir,
          t3StateDir,
          databasePath: dbPath,
          hindsight,
        });
        const coldBefore = requests.length;
        const coldRes = await coldSyncer.syncOnce();
        assert.equal(coldRes.ok, true);
        assert.deepEqual(coldRes.syncedBanks, []);
        assert.deepEqual(coldRes.skippedBanks, ["主工作区"]);
        const coldReqs = requests.slice(coldBefore);
        assert.equal(coldReqs.filter((r) => r.method === "GET").length, 1);
        assert.equal(coldReqs.filter((r) => r.method === "PATCH").length, 0);

        // Restore write permission for cleanup
        chmodSync(dbPath, 0o644);
      },
    );
  });

  it("removes deleted folder from repo enum without touching other groups, and leaves entity_labels untouched when all multi-repo projects are cleared or unbound", async () => {
    const homeDir = createTempDir("t3-repo-labels-delete-");
    const t3StateDir = path.join(homeDir, ".t3", "userdata");
    const dbPath = path.join(t3StateDir, "statev2.sqlite");
    const configPath = path.join(homeDir, ".hindsight", "coding-agent.json");
    const agentRoot = path.join(homeDir, "agent");

    await withMockHindsightHttpServer(
      { 主工作区: [SAMPLE_KNOWLEDGE_GROUP] },
      async ({ origin, banks, requests }) => {
        mkdirSync(path.dirname(configPath), { recursive: true });
        writeFileSync(
          configPath,
          JSON.stringify({ apiUrl: origin, mapPathToBank: { [agentRoot]: "主工作区" } }, null, 2),
          "utf8",
        );

        writeProjectsSqlite(dbPath, [
          {
            projectId: "p-agent",
            workspaceRoot: agentRoot,
            trackedFoldersJson: JSON.stringify([
              { path: path.join(agentRoot, "t3code"), name: "t3code" },
              { path: path.join(agentRoot, "legacy-app"), name: "legacy-app" },
            ]),
          },
        ]);

        const hindsight = new HindsightClient({ configPath, homeDir });
        const syncer = new RepoEntityLabelsSyncer({
          configPath,
          homeDir,
          t3StateDir,
          databasePath: dbPath,
          hindsight,
        });

        assert.equal((await syncer.syncOnce()).ok, true);
        assert.deepEqual(
          (banks.get("主工作区")!.entityLabels[1]!.values as Array<{ value: string }>).map(
            (v) => v.value,
          ),
          ["agent", "legacy-app", "t3code"],
        );

        // Delete one folder: enum updates to remove legacy-app; knowledge group preserved
        writeProjectsSqlite(dbPath, [
          {
            projectId: "p-agent",
            workspaceRoot: agentRoot,
            trackedFoldersJson: JSON.stringify([
              { path: path.join(agentRoot, "t3code"), name: "t3code" },
            ]),
          },
        ]);

        const afterDelete = await syncer.syncOnce();
        assert.equal(afterDelete.ok, true);
        assert.deepEqual(afterDelete.syncedBanks, ["主工作区"]);
        assert.equal(banks.get("主工作区")!.entityLabels.length, 2);
        assert.equal(banks.get("主工作区")!.entityLabels[0]?.key, "knowledge");
        assert.deepEqual(
          (banks.get("主工作区")!.entityLabels[1]!.values as Array<{ value: string }>).map(
            (v) => v.value,
          ),
          ["agent", "t3code"],
        );

        // Clear all tracked folders: bank must NOT be destructively cleared
        const snapshotBeforeClear = structuredClone(banks.get("主工作区")!.entityLabels);
        const requestsBeforeClear = requests.length;
        writeProjectsSqlite(dbPath, [
          {
            projectId: "p-agent",
            workspaceRoot: agentRoot,
            trackedFoldersJson: "[]",
          },
        ]);

        const afterClear = await syncer.syncOnce();
        assert.equal(afterClear.ok, true);
        assert.deepEqual(afterClear.syncedBanks, []);
        assert.equal(requests.length, requestsBeforeClear);
        assert.deepEqual(banks.get("主工作区")!.entityLabels, snapshotBeforeClear);
      },
    );
  });

  it("retries without caching fingerprint when bank returns 404 or Hindsight is offline", async () => {
    const homeDir = createTempDir("t3-repo-labels-retry-");
    const t3StateDir = path.join(homeDir, ".t3", "userdata");
    const dbPath = path.join(t3StateDir, "statev2.sqlite");
    const configPath = path.join(homeDir, ".hindsight", "coding-agent.json");
    const workbenchDataDir = path.join(homeDir, ".config", "t3code-workbench");
    const agentRoot = path.join(homeDir, "agent");

    writeProjectsSqlite(dbPath, [
      {
        projectId: "p-agent",
        workspaceRoot: agentRoot,
        trackedFoldersJson: JSON.stringify([
          { path: path.join(agentRoot, "t3code"), name: "t3code" },
        ]),
      },
    ]);

    const logger = new Logger(workbenchDataDir);

    // 1. Bank 404 initially, then created later
    await withMockHindsightHttpServer({}, async ({ origin, banks }) => {
      mkdirSync(path.dirname(configPath), { recursive: true });
      writeFileSync(
        configPath,
        JSON.stringify({ apiUrl: origin, mapPathToBank: { [agentRoot]: "future-bank" } }, null, 2),
        "utf8",
      );

      const hindsight = new HindsightClient({ configPath, homeDir });
      const syncer = new RepoEntityLabelsSyncer({
        configPath,
        homeDir,
        t3StateDir,
        databasePath: dbPath,
        hindsight,
        logger,
      });

      const failed = await syncer.syncOnce();
      assert.equal(failed.ok, false);
      assert.deepEqual(failed.syncedBanks, []);
      assert.equal(failed.errors.length, 1);
      assert.equal(failed.errors[0]?.bankId, "future-bank");
      assert.equal(failed.errors[0]?.code, "hindsight_not_found");

      // Bank is now created in Hindsight -> next retry must succeed
      banks.set("future-bank", { entityLabels: [SAMPLE_KNOWLEDGE_GROUP] });
      const recovered = await syncer.syncOnce();
      assert.equal(recovered.ok, true);
      assert.deepEqual(recovered.syncedBanks, ["future-bank"]);
      assert.deepEqual(recovered.errors, []);
      assert.equal(banks.get("future-bank")!.entityLabels.length, 2);
      assert.equal(banks.get("future-bank")!.entityLabels[1]?.key, "repo");
    });

    // 2. Hindsight completely unreachable -> does not throw, reports hindsight_unreachable
    const unreachableClient = new HindsightClient({
      configPath,
      apiUrl: "http://127.0.0.1:1",
      homeDir,
      fetchImpl: async () => {
        throw new TypeError("fetch failed: ECONNREFUSED");
      },
    });
    const offlineSyncer = new RepoEntityLabelsSyncer({
      configPath,
      homeDir,
      t3StateDir,
      databasePath: dbPath,
      hindsight: unreachableClient,
      logger,
    });
    const offlineResult = await offlineSyncer.syncOnce();
    assert.equal(offlineResult.ok, false);
    assert.equal(offlineResult.errors.length, 1);
    assert.equal(offlineResult.errors[0]?.code, "hindsight_unreachable");

    await logger.close();
  });

  it("serializes concurrent syncs per bank and supports background start/stop polling", async () => {
    const homeDir = createTempDir("t3-repo-labels-serial-");
    const t3StateDir = path.join(homeDir, ".t3", "userdata");
    const dbPath = path.join(t3StateDir, "statev2.sqlite");
    const configPath = path.join(homeDir, ".hindsight", "coding-agent.json");
    const agentRoot = path.join(homeDir, "agent");

    await withMockHindsightHttpServer(
      { 主工作区: [SAMPLE_KNOWLEDGE_GROUP] },
      async ({ origin, banks, holdNextGet, waitForPatch, getMaxInFlightForBank }) => {
        mkdirSync(path.dirname(configPath), { recursive: true });
        writeFileSync(
          configPath,
          JSON.stringify({ apiUrl: origin, mapPathToBank: { [agentRoot]: "主工作区" } }, null, 2),
          "utf8",
        );
        writeProjectsSqlite(dbPath, [
          {
            projectId: "p-agent",
            workspaceRoot: agentRoot,
            trackedFoldersJson: JSON.stringify([
              { path: path.join(agentRoot, "repo-a"), name: "repo-a" },
            ]),
          },
        ]);

        const hindsight = new HindsightClient({ configPath, homeDir });
        const syncer = new RepoEntityLabelsSyncer({
          configPath,
          homeDir,
          t3StateDir,
          databasePath: dbPath,
          hindsight,
          initialDelayMs: 5,
          pollIntervalMs: 15,
        });

        // Concurrent sync calls for the same bank must never overlap in flight
        const hold = holdNextGet();
        const p1 = syncer.syncOnce({ bankId: "主工作区" });
        await hold.arrived;
        const p2 = syncer.syncOnce({ bankId: "主工作区" });
        const p3 = syncer.syncOnce({ bankId: "主工作区" });
        hold.release();

        const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
        assert.equal(r1.ok, true);
        assert.equal(r2.ok, true);
        assert.equal(r3.ok, true);
        assert.equal(getMaxInFlightForBank("主工作区"), 1);
        assert.equal(r1.syncedBanks.length + r2.syncedBanks.length + r3.syncedBanks.length, 1);

        // Background poller picks up newly added folder automatically and stops cleanly
        const syncedRepoB = waitForPatch((bankId, labels) => {
          if (bankId !== "主工作区") return false;
          const repoGroup = labels.find((entry) => entry.key === "repo");
          return (
            Array.isArray(repoGroup?.values) &&
            (repoGroup.values as Array<{ value: string }>).some((v) => v.value === "repo-b")
          );
        });
        writeProjectsSqlite(dbPath, [
          {
            projectId: "p-agent",
            workspaceRoot: agentRoot,
            trackedFoldersJson: JSON.stringify([
              { path: path.join(agentRoot, "repo-a"), name: "repo-a" },
              { path: path.join(agentRoot, "repo-b"), name: "repo-b" },
            ]),
          },
        ]);
        syncer.start();
        try {
          await syncedRepoB;
          const finalRepo = banks
            .get("主工作区")!
            .entityLabels.find((entry) => entry.key === "repo");
          assert.ok(finalRepo && Array.isArray(finalRepo.values));
          assert.deepEqual(
            (finalRepo.values as Array<{ value: string }>).map((v) => v.value),
            ["agent", "repo-a", "repo-b"],
          );
        } finally {
          syncer.stop();
        }
      },
    );
  });

  it("triggers best-effort repo labels sync on bindProject and exposes guarded POST /project/sync-repo-labels route", async () => {
    const homeDir = createTempDir("t3-repo-labels-route-");
    const t3StateDir = path.join(homeDir, ".t3", "userdata");
    const dbPath = path.join(t3StateDir, "statev2.sqlite");
    const configPath = path.join(homeDir, ".hindsight", "coding-agent.json");
    const workbenchDataDir = path.join(homeDir, ".config", "t3code-workbench");
    mkdirSync(workbenchDataDir, { recursive: true });

    const suiteRoot = path.join(homeDir, "suite");
    const otherRoot = path.join(homeDir, "other-suite");
    mkdirSync(suiteRoot, { recursive: true });
    mkdirSync(otherRoot, { recursive: true });

    writeProjectsSqlite(dbPath, [
      {
        projectId: "p-suite",
        workspaceRoot: suiteRoot,
        trackedFoldersJson: JSON.stringify([
          { path: path.join(suiteRoot, "api"), name: "api" },
          { path: path.join(suiteRoot, "web"), name: "web" },
        ]),
      },
      {
        projectId: "p-other",
        workspaceRoot: otherRoot,
        trackedFoldersJson: JSON.stringify([
          { path: path.join(otherRoot, "mobile"), name: "mobile" },
        ]),
      },
    ]);

    await withMockHindsightHttpServer(
      {
        "coding-agent::suite": [SAMPLE_KNOWLEDGE_GROUP],
        "coding-agent::other": [SAMPLE_KNOWLEDGE_GROUP],
      },
      async ({ origin: hindsightOrigin, banks }) => {
        mkdirSync(path.dirname(configPath), { recursive: true });
        writeFileSync(
          configPath,
          JSON.stringify(
            {
              apiUrl: hindsightOrigin,
              mapPathToBank: {
                [otherRoot]: "coding-agent::other",
              },
            },
            null,
            2,
          ),
          "utf8",
        );

        const hindsight = new HindsightClient({ configPath, homeDir });
        const service = new ProjectMemoryService({
          configPath,
          homeDir,
          t3StateDir,
          t3DatabasePath: dbPath,
          hindsight,
        });

        // 1. bindProject triggers best-effort sync for the bound bank
        const bindResult = await service.bindProject({
          workspaceRoot: suiteRoot,
          bankId: "coding-agent::suite",
        });
        assert.equal(bindResult.changed, true);
        assert.equal(bindResult.status.bound, true);
        assert.equal(bindResult.repoLabelsSync?.ok, true);
        assert.deepEqual(bindResult.repoLabelsSync?.syncedBanks, ["coding-agent::suite"]);
        assert.deepEqual(
          (
            banks.get("coding-agent::suite")!.entityLabels[1]!.values as Array<{ value: string }>
          ).map((v) => v.value),
          ["suite", "api", "web"],
        );

        // 2. bindProject still succeeds when bank returns 404 in Hindsight
        const missingBankBind = await service.bindProject({
          workspaceRoot: suiteRoot,
          bankId: "coding-agent::not-created-yet",
        });
        assert.equal(missingBankBind.changed, true);
        assert.equal(missingBankBind.status.bankId, "coding-agent::not-created-yet");
        assert.equal(missingBankBind.repoLabelsSync?.ok, false);
        assert.equal(missingBankBind.repoLabelsSync?.errors[0]?.code, "hindsight_not_found");

        // Re-bind back to coding-agent::suite and add a new folder in sqlite
        await service.bindProject({
          workspaceRoot: suiteRoot,
          bankId: "coding-agent::suite",
        });
        writeProjectsSqlite(dbPath, [
          {
            projectId: "p-suite",
            workspaceRoot: suiteRoot,
            trackedFoldersJson: JSON.stringify([
              { path: path.join(suiteRoot, "api"), name: "api" },
              { path: path.join(suiteRoot, "web"), name: "web" },
              { path: path.join(suiteRoot, "worker"), name: "worker" },
            ]),
          },
          {
            projectId: "p-other",
            workspaceRoot: otherRoot,
            trackedFoldersJson: JSON.stringify([
              { path: path.join(otherRoot, "mobile"), name: "mobile" },
            ]),
          },
        ]);

        // 3. Guarded HTTP route tests
        await withSidecarServer(
          { homeDir, workbenchDataDir, projectMemory: service },
          async (sidecarOrigin) => {
            const writeHeaders = {
              "content-type": "application/json",
              cookie: "t3_session=valid",
              origin: sidecarOrigin,
            };

            // Wrong method -> 405
            const getRes = await fetch(
              `${sidecarOrigin}/api/workbench/hindsight/project/sync-repo-labels?environmentId=env-local`,
              { headers: { cookie: "t3_session=valid" } },
            );
            assert.equal(getRes.status, 405);

            // Wrong content-type -> 415
            const badCtRes = await fetch(
              `${sidecarOrigin}/api/workbench/hindsight/project/sync-repo-labels`,
              {
                method: "POST",
                headers: {
                  "content-type": "text/plain",
                  cookie: "t3_session=valid",
                  origin: sidecarOrigin,
                },
                body: "{}",
              },
            );
            assert.equal(badCtRes.status, 415);

            // Non-local environmentId -> 400 not_local_environment
            const remoteRes = await fetch(
              `${sidecarOrigin}/api/workbench/hindsight/project/sync-repo-labels`,
              {
                method: "POST",
                headers: writeHeaders,
                body: JSON.stringify({
                  environmentId: "env-remote",
                  workspaceRoot: suiteRoot,
                }),
              },
            );
            assert.equal(remoteRes.status, 400);
            const remoteBody = (await remoteRes.json()) as { error?: { code?: string } };
            assert.equal(remoteBody.error?.code, "not_local_environment");

            // Targeted sync by workspaceRoot -> syncs only coding-agent::suite, leaves coding-agent::other unsynced for now
            const workspaceSyncRes = await fetch(
              `${sidecarOrigin}/api/workbench/hindsight/project/sync-repo-labels`,
              {
                method: "POST",
                headers: writeHeaders,
                body: JSON.stringify({
                  environmentId: "env-local",
                  workspaceRoot: suiteRoot,
                }),
              },
            );
            assert.equal(workspaceSyncRes.status, 200);
            const workspaceSyncBody = (await workspaceSyncRes.json()) as {
              ok: boolean;
              syncedBanks: string[];
              skippedBanks: string[];
              errors: unknown[];
            };
            assert.deepEqual(workspaceSyncBody, {
              ok: true,
              syncedBanks: ["coding-agent::suite"],
              skippedBanks: [],
              errors: [],
            });
            assert.deepEqual(
              (
                banks.get("coding-agent::suite")!.entityLabels[1]!.values as Array<{
                  value: string;
                }>
              ).map((v) => v.value),
              ["suite", "api", "web", "worker"],
            );
            assert.equal(banks.get("coding-agent::other")!.entityLabels.length, 1);

            // Global sync (no workspaceRoot/bankId) -> syncs coding-agent::other and skips cached coding-agent::suite
            const allSyncRes = await fetch(
              `${sidecarOrigin}/api/workbench/hindsight/project/sync-repo-labels`,
              {
                method: "POST",
                headers: writeHeaders,
                body: JSON.stringify({
                  environmentId: "env-local",
                }),
              },
            );
            assert.equal(allSyncRes.status, 200);
            const allSyncBody = (await allSyncRes.json()) as {
              ok: boolean;
              syncedBanks: string[];
              skippedBanks: string[];
              errors: unknown[];
            };
            assert.deepEqual(allSyncBody, {
              ok: true,
              syncedBanks: ["coding-agent::other"],
              skippedBanks: ["coding-agent::suite"],
              errors: [],
            });
            assert.deepEqual(
              (
                banks.get("coding-agent::other")!.entityLabels[1]!.values as Array<{
                  value: string;
                }>
              ).map((v) => v.value),
              ["other-suite", "mobile"],
            );
          },
        );

        // 4. Read-only session (missing orchestration:operate) -> 403 forbidden
        await withSidecarServer(
          {
            homeDir,
            workbenchDataDir,
            projectMemory: service,
            authenticated: true,
            permissions: ["orchestration:read"],
          },
          async (sidecarOrigin) => {
            const forbiddenRes = await fetch(
              `${sidecarOrigin}/api/workbench/hindsight/project/sync-repo-labels`,
              {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  cookie: "t3_session=valid",
                  origin: sidecarOrigin,
                },
                body: JSON.stringify({ environmentId: "env-local" }),
              },
            );
            assert.equal(forbiddenRes.status, 403);
            const forbiddenBody = (await forbiddenRes.json()) as { error?: { code?: string } };
            assert.equal(forbiddenBody.error?.code, "forbidden");
          },
        );

        // 5. Unauthenticated request -> 401 unauthorized
        await withSidecarServer(
          { homeDir, workbenchDataDir, projectMemory: service, authenticated: false },
          async (sidecarOrigin) => {
            const unauthRes = await fetch(
              `${sidecarOrigin}/api/workbench/hindsight/project/sync-repo-labels`,
              {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  origin: sidecarOrigin,
                },
                body: JSON.stringify({ environmentId: "env-local" }),
              },
            );
            assert.equal(unauthRes.status, 401);
            const unauthBody = (await unauthRes.json()) as { error?: { code?: string } };
            assert.equal(unauthBody.error?.code, "unauthorized");
          },
        );
      },
    );
  });
});
