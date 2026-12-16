import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import http, { type IncomingMessage } from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, test } from "node:test";
import { promisify } from "node:util";

import {
  ARCHIFY_VIEWER_CSP,
  injectArchifyBridge,
  serializeInlineScriptJson,
  validateBridgeToken,
} from "../src/archify/bridge.ts";
import {
  clearArchifyDetectionCache,
  detectArchifyHtmlContent,
  extractArchifySemanticDigest,
  getArchifyDetectionCacheSize,
  inspectArchifyHtmlFile,
  pairWorkspaceBlueprint,
} from "../src/archify/detect.ts";
import { collectArchifyDiffContext } from "../src/archify/diffContext.ts";
import { inspectWorkspaceGitRepo, normalizeGitRemoteUrl } from "../src/archify/gitInfo.ts";
import {
  ArchifyWorkspaceRootsResolver,
  resolveWorkspacePath,
} from "../src/archify/workspaceRoots.ts";
import { LocalEnvironmentResolver, SessionAuthenticator } from "../src/auth.ts";
import type { SidecarConfig } from "../src/config.ts";
import { SidecarError } from "../src/errors.ts";
import { FirecrawlService } from "../src/firecrawl/service.ts";
import { LibraryCrawlService } from "../src/library/crawlService.ts";
import {
  HindsightLibraryEngine,
  LIBRARY_SYNC_INDEX_FORMAT_VERSION,
  LIBRARY_SYNC_MANIFEST_FILENAME,
  libraryDocumentIdForPath,
} from "../src/library/hindsightLibraryEngine.ts";
import {
  LIBRARY_MENTION_MAX_FILE_CHARS,
  LibraryMentionService,
  encodeLibraryMentionItemId,
} from "../src/library/mentions.ts";
import { LIBRARY_RAW_SANDBOX_CSP, shouldSandboxRawResponse } from "../src/library/routes.ts";
import { ARCHIFY_BLUEPRINTS_DIR, LibraryStorage } from "../src/library/storage.ts";
import { HindsightClient } from "../src/memory/hindsightClient.ts";
import { createServer } from "../src/server.ts";
import type { Installer } from "../src/skills/installer.ts";
import type { SkillsShService } from "../src/skills/skills-sh.ts";
import { ProjectWorkspacesReader } from "../src/state/ProjectWorkspacesReader.ts";
import type { ThreadLaunchRelationReader } from "../src/state/ThreadLaunchRelations.ts";
import { jsonResponse, recordingFetch } from "./helpers.ts";

const execFileAsync = promisify(execFile);

const TEST_BRIDGE_TOKEN = "12345678-1234-4abc-8def-1234567890ab";

function makeConfig(overrides: Partial<SidecarConfig> = {}): SidecarConfig {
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

function makeSampleDiagramHtml(
  options: {
    readonly title?: string;
    readonly subtitle?: string;
    readonly repoUrl?: string;
    readonly revision?: string;
    readonly verifiedEvidence?: boolean;
    readonly extraBody?: string;
  } = {},
): string {
  const title = options.title ?? "Checkout Platform Rollout";
  const subtitle = options.subtitle ?? "Edge to ledger write flow";
  const evidenceJson =
    options.verifiedEvidence === false
      ? JSON.stringify({
          verified: false,
          repository: { url: "https://github.com/acme/shop", revision: "abc1234" },
          nodes: {},
        })
      : JSON.stringify({
          verified: true,
          referenceCount: 2,
          repository: {
            url: options.repoUrl ?? "https://github.com/acme/shop.git",
            revision: options.revision ?? "1111111111111111111111111111111111111111",
            shortRevision: (options.revision ?? "1111111").slice(0, 7),
            label: "acme/shop",
          },
          nodes: {
            edge: [
              {
                path: "src/gateway/edge.ts",
                line: 12,
                endLine: 45,
                label: "Edge router",
                href: "https://github.com/acme/shop/blob/1111111/src/gateway/edge.ts#L12-L45",
              },
            ],
            ledger: [
              {
                path: "src/ledger/writer.ts",
                line: 88,
                endLine: 110,
                label: "Ledger writer",
              },
            ],
          },
        });
  const explanationsJson = JSON.stringify({
    edge: "Terminates TLS and routes traffic to Checkout API.",
    ledger: "Persists double-entry ledger rows in PostgreSQL.",
  });

  return `<!DOCTYPE html>
<html lang="en" data-theme="dark">
<head>
  <meta charset="UTF-8">
  <meta name="archify-reader-contract" content="declared-wide-v1">
  <title>${title} Diagram</title>
  <style>
    @font-face { src: url("data:font/woff2;base64,AAAABBBBCCCCDDDD"); }
  </style>
</head>
<body>
  <header>
    <h1>${title}</h1>
    <p class="subtitle">${subtitle}</p>
  </header>
  <div class="diagram-container">
    <svg viewBox="0 0 800 400" data-diagram-type="architecture">
      <style>svg [data-node-id] { stroke-width: 1px; }</style>
      <g data-node-id="edge" data-node-label="Edge Gateway" data-node-kind="cloud" data-node-sublabel="TLS + routing"></g>
      <g data-node-id="ledger" data-node-label="Ledger Service" data-node-kind="backend" data-node-sublabel="Double-entry"></g>
      <path data-edge-from="edge" data-edge-to="ledger" data-edge-label="gRPC commit" />
    </svg>
  </div>
  <div class="toolbar"><button id="btn-export" type="button">Export</button></div>
  <div class="relationship-lens-actions">
    <button id="btn-focus-clear" type="button">x</button>
    <button id="btn-focus-copy" type="button">Copy link</button>
  </div>
  <div id="focus-evidence-links"></div>
  <script id="archify-explanations-data" type="application/json">${explanationsJson}</script>
  <script id="archify-source-evidence-data" type="application/json">${evidenceJson}</script>
  <script>window.__FAKE_OBFUSCATED_BUNDLE__ = "SUPER_SECRET_SCRIPT_MARKER_DO_NOT_INDEX";</script>
  ${options.extraBody ?? ""}
</body>
</html>`;
}

function makeSampleExplainerHtml(title = "为什么缓存未命中会变慢？"): string {
  const prepared = {
    schemaVersion: 1,
    kind: "archify-explainer-prepared",
    document: {
      schema_version: 1,
      diagram_type: "explainer",
      meta: { title, locale: "zh-CN" },
      answer: {
        summary: "未命中时需要串联查询数据库与同步写回缓存。",
        reasons: ["命中时直接返回内存值", "未命中需等待数据库查询", "同步回填位于响应路径上"],
        scope: "旁路缓存读路径",
      },
      panels: [{ id: "p1", title: "耗时拆分", summary: "数据库 RT 占总延迟 78%。" }],
      sources: {
        s1: { title: "Cache Client", path: "src/cache/client.ts" },
      },
    },
  };
  return `<!doctype html>
<html lang="zh-CN" data-archify-artifact="explainer">
<head>
  <meta charset="utf-8">
  <title>${title} · Archify</title>
</head>
<body>
  <button type="button" data-theme-choice="light">浅色</button>
  <button type="button" data-theme-choice="dark">深色</button>
  <script type="application/json" id="archify-explainer-prepared">${JSON.stringify(prepared)}</script>
  <script>console.log("EXPLAINER_RUNTIME_SCRIPT_NOISE");</script>
</body>
</html>`;
}

function makeSampleBlueprintJson(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema_version: 1,
    diagram_type: "architecture",
    meta: {
      title: "Checkout Platform Rollout",
      subtitle: "Blueprint authoritative architecture",
    },
    boundaries: [
      { id: "core-zone", label: "Core Payment Zone", description: "PCI isolated subnet" },
    ],
    components: [
      {
        id: "edge",
        label: "Edge Gateway",
        type: "cloud",
        sublabel: "TLS termination",
        description: "Routes incoming HTTPS traffic",
        sources: [{ path: "src/gateway/edge.ts", line: 12, endLine: 45 }],
      },
      {
        id: "ledger",
        label: "Ledger Service",
        type: "backend",
        description: "Writes immutable accounting entries with idempotency key",
        sources: [{ path: "src/ledger/writer.ts", line: 88, endLine: 110 }],
      },
    ],
    connections: [
      { from: "edge", to: "ledger", label: "gRPC commit", description: "Transactional write" },
    ],
    ...overrides,
  };
}

function createTestT3Database(
  dbPath: string,
  records: {
    readonly projectId: string;
    readonly workspaceRoot: string;
    readonly threadId: string;
    readonly worktreePath: string | null;
    readonly taskFolder?: {
      readonly root: string;
      readonly realRoot: string;
      readonly projectPath: string;
      readonly repositories: readonly {
        readonly repositoryPath: string;
        readonly worktreePath: string;
        readonly name: string;
      }[];
    };
  },
): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE projection_projects (
        project_id TEXT PRIMARY KEY,
        workspace_root TEXT,
        deleted_at TEXT
      );
      CREATE TABLE orchestration_v2_projection_threads (
        thread_id TEXT PRIMARY KEY,
        project_id TEXT,
        payload_json TEXT,
        deleted_at TEXT,
        archived_at TEXT,
        updated_at TEXT
      );
      CREATE TABLE task_folders (
        root TEXT PRIMARY KEY,
        real_root TEXT,
        project_id TEXT,
        project_root TEXT,
        anchor TEXT,
        project_path TEXT,
        project_is_worktree INTEGER,
        repositories_json TEXT,
        created_at TEXT
      );
    `);
    db.prepare(
      "INSERT INTO projection_projects (project_id, workspace_root, deleted_at) VALUES (?, ?, NULL)",
    ).run(records.projectId, records.workspaceRoot);
    db.prepare(
      `INSERT INTO orchestration_v2_projection_threads
       (thread_id, project_id, payload_json, deleted_at, archived_at, updated_at)
       VALUES (?, ?, ?, NULL, NULL, '2026-12-15T00:00:00Z')`,
    ).run(
      records.threadId,
      records.projectId,
      JSON.stringify(records.worktreePath ? { worktreePath: records.worktreePath } : {}),
    );
    if (records.taskFolder) {
      db.prepare(
        `INSERT INTO task_folders
         (root, real_root, project_id, project_root, anchor, project_path, project_is_worktree, repositories_json, created_at)
         VALUES (?, ?, ?, ?, 'a', ?, 1, ?, '2026-12-15T00:00:00Z')`,
      ).run(
        records.taskFolder.root,
        records.taskFolder.realRoot,
        records.projectId,
        records.workspaceRoot,
        records.taskFolder.projectPath,
        JSON.stringify(records.taskFolder.repositories),
      );
    }
  } finally {
    db.close();
  }
}

async function runGit(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-C", cwd, ...args], {
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Tester",
      GIT_AUTHOR_EMAIL: "tester@example.com",
      GIT_COMMITTER_NAME: "Tester",
      GIT_COMMITTER_EMAIL: "tester@example.com",
    },
  });
  return stdout.trim();
}

interface MockStoredDoc {
  document_id: string;
  filename: string;
  text: string;
  status: "ready";
  tags: string[];
}

async function startMinimalMockKbServer(): Promise<{
  readonly baseUrl: string;
  readonly docs: Map<string, MockStoredDoc>;
  readonly ingestedTexts: Array<{
    readonly documentId: string;
    readonly text: string;
    readonly filename: string;
  }>;
  close: () => Promise<void>;
}> {
  const docs = new Map<string, MockStoredDoc>();
  const ingestedTexts: Array<{
    readonly documentId: string;
    readonly text: string;
    readonly filename: string;
  }> = [];

  const readBody = async (req: IncomingMessage): Promise<string> => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
    }
    return Buffer.concat(chunks).toString("utf8");
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const method = req.method ?? "GET";
    const send = (status: number, body: unknown) => {
      res.statusCode = status;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(body));
    };

    if (url.pathname === "/v1/default/knowledge-banks" && method === "POST") {
      send(201, { bank_id: "library" });
      return;
    }

    if (/^\/v1\/default\/knowledge-banks\/[^/]+$/u.test(url.pathname)) {
      if (method === "GET") {
        send(200, {
          bank_id: "library",
          document_count: docs.size,
          passage_count: docs.size,
          ready_count: docs.size,
          pending_count: 0,
          failed_count: 0,
          documents_by_media_type: { text: docs.size },
        });
        return;
      }
      if (method === "PUT") {
        send(200, { ok: true });
        return;
      }
    }

    if (
      /^\/v1\/default\/knowledge-banks\/[^/]+\/documents$/u.test(url.pathname) &&
      method === "GET"
    ) {
      send(200, {
        documents: [...docs.values()].map((d) => ({
          document_id: d.document_id,
          filename: d.filename,
          media_type: "text",
          status: d.status,
          tags: d.tags,
        })),
      });
      return;
    }

    const delMatch = /^\/v1\/default\/knowledge-banks\/[^/]+\/documents\/([^/]+)$/u.exec(
      url.pathname,
    );
    if (delMatch && method === "DELETE") {
      docs.delete(decodeURIComponent(delMatch[1]!));
      send(200, { ok: true });
      return;
    }

    if (
      /^\/v1\/default\/knowledge-banks\/[^/]+\/ingest$/u.test(url.pathname) &&
      method === "POST"
    ) {
      const parsed = JSON.parse(await readBody(req)) as {
        items: Array<{ document_id: string; text: string; filename?: string; tags?: string[] }>;
      };
      const documentIds: string[] = [];
      for (const item of parsed.items ?? []) {
        documentIds.push(item.document_id);
        docs.set(item.document_id, {
          document_id: item.document_id,
          filename: item.filename ?? item.document_id,
          text: item.text,
          status: "ready",
          tags: item.tags ?? [],
        });
        ingestedTexts.push({
          documentId: item.document_id,
          text: item.text,
          filename: item.filename ?? item.document_id,
        });
      }
      send(200, { document_ids: documentIds, operation_ids: [], unchanged_document_ids: [] });
      return;
    }

    if (
      /^\/v1\/default\/knowledge-banks\/[^/]+\/search$/u.test(url.pathname) &&
      method === "POST"
    ) {
      const parsed = JSON.parse(await readBody(req)) as { query: string };
      const q = (parsed.query ?? "").toLowerCase();
      const results: unknown[] = [];
      for (const doc of docs.values()) {
        const lines = doc.text.split("\n");
        const matchIdx = lines.findIndex((line) => line.toLowerCase().includes(q));
        if (matchIdx !== -1) {
          const snippet = lines.slice(matchIdx, Math.min(lines.length, matchIdx + 2)).join("\n");
          results.push({
            document_id: doc.document_id,
            filename: doc.filename,
            media_type: "text",
            index: 0,
            text: snippet,
            score: 0.95,
          });
        }
      }
      send(200, { results });
      return;
    }

    send(404, { error: "not_found" });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  return {
    baseUrl: `http://127.0.0.1:${String(addr.port)}`,
    docs,
    ingestedTexts,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe("Archify security: workspace roots & symlink rejection (P0-2)", () => {
  test("resolves thread roots from read-only sqlite, prioritizes worktreePath, and blocks traversal & symlinks", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "t3-archify-roots-"));
    try {
      const workspaceRoot = path.join(tmp, "project-main");
      const worktreeRoot = path.join(tmp, "worktree-a");
      const subRepoRoot = path.join(tmp, "worktree-a-subrepo");
      const outsideDir = path.join(tmp, "outside-secret");
      await fs.mkdir(path.join(workspaceRoot, "docs"), { recursive: true });
      await fs.mkdir(path.join(worktreeRoot, "diagrams"), { recursive: true });
      await fs.mkdir(subRepoRoot, { recursive: true });
      await fs.mkdir(outsideDir, { recursive: true });

      const wtDiagram = path.join(worktreeRoot, "diagrams", "arch.html");
      const wsDiagram = path.join(workspaceRoot, "docs", "ws.html");
      const subDiagram = path.join(subRepoRoot, "sub.html");
      const outsideFile = path.join(outsideDir, "secret.html");
      await fs.writeFile(wtDiagram, makeSampleDiagramHtml());
      await fs.writeFile(wsDiagram, makeSampleDiagramHtml());
      await fs.writeFile(subDiagram, makeSampleDiagramHtml());
      await fs.writeFile(outsideFile, makeSampleDiagramHtml({ title: "SECRET" }));

      // Symlinks: intermediate dir escaping outside, leaf file escaping outside, leaf file inside
      const escapingDirLink = path.join(worktreeRoot, "escape-dir");
      const escapingFileLink = path.join(worktreeRoot, "diagrams", "escape-file.html");
      const internalFileLink = path.join(worktreeRoot, "diagrams", "internal-link.html");
      await fs.symlink(outsideDir, escapingDirLink);
      await fs.symlink(outsideFile, escapingFileLink);
      await fs.symlink(wtDiagram, internalFileLink);

      const dbPath = path.join(tmp, "statev2.sqlite");
      createTestT3Database(dbPath, {
        projectId: "proj-1",
        workspaceRoot,
        threadId: "thread-1",
        worktreePath: worktreeRoot,
        taskFolder: {
          root: worktreeRoot,
          realRoot: await fs.realpath(worktreeRoot),
          projectPath: worktreeRoot,
          repositories: [
            { repositoryPath: workspaceRoot, worktreePath: subRepoRoot, name: "subrepo" },
          ],
        },
      });

      const resolver = new ArchifyWorkspaceRootsResolver({
        projectWorkspaces: new ProjectWorkspacesReader(dbPath),
      });

      const roots = await resolver.resolveForThread("thread-1");
      assert.equal(roots.effectiveCwd, await fs.realpath(worktreeRoot));

      // Relative path resolves against worktreePath first
      const relResolved = await resolveWorkspacePath(roots, "diagrams/arch.html", {
        expect: "file",
      });
      assert.equal(relResolved.realPath, await fs.realpath(wtDiagram));

      // Absolute path inside project.workspaceRoot & sub-repo allowed
      const wsResolved = await resolveWorkspacePath(roots, wsDiagram, { expect: "file" });
      assert.equal(wsResolved.realPath, await fs.realpath(wsDiagram));
      const subResolved = await resolveWorkspacePath(roots, subDiagram, { expect: "file" });
      assert.equal(subResolved.realPath, await fs.realpath(subDiagram));

      // Traversal outside allowed roots -> 403
      await assert.rejects(
        () => resolveWorkspacePath(roots, "../outside-secret/secret.html", { expect: "file" }),
        (err: unknown) =>
          err instanceof SidecarError &&
          err.status === 403 &&
          err.code === "path_outside_workspace",
      );
      await assert.rejects(
        () => resolveWorkspacePath(roots, outsideFile, { expect: "file" }),
        (err: unknown) =>
          err instanceof SidecarError &&
          err.status === 403 &&
          err.code === "path_outside_workspace",
      );

      // Symlink traversal (intermediate dir, escaping file, AND internal symlink) -> 403
      await assert.rejects(
        () => resolveWorkspacePath(roots, "escape-dir/secret.html", { expect: "file" }),
        (err: unknown) =>
          err instanceof SidecarError && err.status === 403 && err.code === "symlink_not_allowed",
      );
      await assert.rejects(
        () => resolveWorkspacePath(roots, "diagrams/escape-file.html", { expect: "file" }),
        (err: unknown) =>
          err instanceof SidecarError && err.status === 403 && err.code === "symlink_not_allowed",
      );
      await assert.rejects(
        () => resolveWorkspacePath(roots, "diagrams/internal-link.html", { expect: "file" }),
        (err: unknown) =>
          err instanceof SidecarError && err.status === 403 && err.code === "symlink_not_allowed",
      );

      // Unknown threadId -> 404
      await assert.rejects(
        () => resolver.resolveForThread("thread-nonexistent"),
        (err: unknown) => err instanceof SidecarError && err.status === 404,
      );
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});

describe("Archify detect, blueprint pairing (P0-4), digest & bridge injection", () => {
  test("detects diagram/explainer, validates evidence, caches by (realPath, size, mtime), and extracts clean semantic digest", async () => {
    clearArchifyDetectionCache();
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "t3-archify-detect-"));
    try {
      const diagramPath = path.join(tmp, "arch.html");
      const diagramHtml = makeSampleDiagramHtml();
      await fs.writeFile(diagramPath, diagramHtml, "utf8");

      const first = await inspectArchifyHtmlFile(diagramPath);
      assert.equal(first.detection.isArchify, true);
      assert.equal(first.detection.kind, "diagram");
      assert.equal(first.detection.title, "Checkout Platform Rollout");
      assert.equal(first.detection.diagramType, "architecture");
      assert.equal(first.detection.hasSourceEvidence, true);
      assert.equal(first.detection.evidenceRepository?.url, "https://github.com/acme/shop.git");
      assert.equal(getArchifyDetectionCacheSize(), 1);

      // Second call hits LRU cache
      const second = await inspectArchifyHtmlFile(diagramPath, {
        sizeBytes: first.sizeBytes,
        mtimeMs: first.mtimeMs,
      });
      assert.deepEqual(second.detection, first.detection);
      assert.equal(getArchifyDetectionCacheSize(), 1);

      // Unverified evidence -> hasSourceEvidence: false
      const unverified = detectArchifyHtmlContent(
        makeSampleDiagramHtml({ verifiedEvidence: false }),
      );
      assert.equal(unverified.isArchify, true);
      assert.equal(unverified.hasSourceEvidence, false);

      // Explainer detection
      const explainerHtml = makeSampleExplainerHtml();
      const expDet = detectArchifyHtmlContent(explainerHtml);
      assert.equal(expDet.isArchify, true);
      assert.equal(expDet.kind, "explainer");
      assert.equal(expDet.diagramType, "explainer");
      assert.equal(expDet.title, "为什么缓存未命中会变慢？");

      // Non-Archify plain HTML
      assert.equal(
        detectArchifyHtmlContent("<!doctype html><html><body><h1>Hi</h1></body></html>").isArchify,
        false,
      );

      // Semantic digest WITH blueprint JSON
      const bp = makeSampleBlueprintJson();
      const digestWithBp = extractArchifySemanticDigest({ html: diagramHtml, blueprintJson: bp });
      assert.match(digestWithBp, /# Checkout Platform Rollout/u);
      assert.match(digestWithBp, /Core Payment Zone/u);
      assert.match(digestWithBp, /Edge Gateway/u);
      assert.match(digestWithBp, /src\/ledger\/writer\.ts:L88-L110/u);
      assert.match(digestWithBp, /Edge Gateway -> Ledger Service：gRPC commit/u);
      assert.doesNotMatch(digestWithBp, /SUPER_SECRET_SCRIPT_MARKER/u);
      assert.doesNotMatch(digestWithBp, /base64/u);

      // Semantic digest WITHOUT blueprint JSON (falls back to HTML semantic extraction)
      const digestNoBp = extractArchifySemanticDigest({ html: diagramHtml });
      assert.match(digestNoBp, /# Checkout Platform Rollout/u);
      assert.match(digestNoBp, /Edge to ledger write flow/u);
      assert.match(digestNoBp, /Edge Gateway/u);
      assert.match(digestNoBp, /Ledger Service/u);
      assert.match(digestNoBp, /Terminates TLS and routes traffic/u);
      assert.match(digestNoBp, /src\/gateway\/edge\.ts:L12-L45/u);
      assert.doesNotMatch(digestNoBp, /SUPER_SECRET_SCRIPT_MARKER/u);
      assert.doesNotMatch(digestNoBp, /AAAABBBBCCCCDDDD/u);

      // Explainer semantic digest without blueprint
      const expDigest = extractArchifySemanticDigest({ html: explainerHtml });
      assert.match(expDigest, /未命中时需要串联查询数据库与同步写回缓存/u);
      assert.match(expDigest, /数据库 RT 占总延迟 78%/u);
      assert.doesNotMatch(expDigest, /EXPLAINER_RUNTIME_SCRIPT_NOISE/u);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("pairs blueprints strictly via .delivery.json (verified) and falls back only to unique candidate.json / candidate.archify.md (weak)", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "t3-archify-pair-"));
    try {
      const wsDir = path.join(tmp, "ws");
      const outsideDir = path.join(tmp, "outside");
      await fs.mkdir(wsDir, { recursive: true });
      await fs.mkdir(outsideDir, { recursive: true });

      const realWs = await fs.realpath(wsDir);
      const workspace = {
        threadId: "t-1",
        effectiveCwd: realWs,
        roots: [{ rawRoot: wsDir, realRoot: realWs }],
      };

      const htmlBytes = Buffer.from(makeSampleDiagramHtml(), "utf8");
      const bpJson = JSON.stringify(makeSampleBlueprintJson(), null, 2);
      const bpBytes = Buffer.from(bpJson, "utf8");
      const htmlSha = createHash("sha256").update(htmlBytes).digest("hex");
      const bpSha = createHash("sha256").update(bpBytes).digest("hex");

      // 1. Strong pairing via <stem>.delivery.json with matching sha256
      const d1 = path.join(realWs, "case-verified");
      await fs.mkdir(d1, { recursive: true });
      const html1 = path.join(d1, "arch.html");
      const ir1 = path.join(d1, "spec.architecture.json");
      await fs.writeFile(html1, htmlBytes);
      await fs.writeFile(ir1, bpBytes);
      await fs.writeFile(
        path.join(d1, "arch.delivery.json"),
        JSON.stringify({
          schemaVersion: 1,
          input: "spec.architecture.json",
          specification: { sha256: bpSha, bytes: bpBytes.byteLength },
          artifact: { sha256: htmlSha, bytes: htmlBytes.byteLength },
        }),
      );
      const res1 = await pairWorkspaceBlueprint({
        htmlRealPath: html1,
        htmlBuffer: htmlBytes,
        kind: "diagram",
        workspace,
      });
      assert.equal(res1.hasBlueprint, true);
      assert.equal(res1.blueprintPairing, "verified");
      assert.equal(res1.blueprintPath, ir1);
      assert.equal(res1.diagramType, "architecture");

      // 2. Delivery with mismatched sha256 -> fails closed (even if candidate.json exists!)
      const d2 = path.join(realWs, "case-bad-sha");
      await fs.mkdir(d2, { recursive: true });
      const html2 = path.join(d2, "arch.html");
      await fs.writeFile(html2, htmlBytes);
      await fs.writeFile(path.join(d2, "candidate.json"), bpBytes);
      await fs.writeFile(
        path.join(d2, "arch.delivery.json"),
        JSON.stringify({
          input: "candidate.json",
          specification: { sha256: "0".repeat(64) },
        }),
      );
      const res2 = await pairWorkspaceBlueprint({
        htmlRealPath: html2,
        htmlBuffer: htmlBytes,
        kind: "diagram",
        workspace,
      });
      assert.equal(res2.hasBlueprint, false);

      // 3. Delivery pointing outside workspace / symlink -> fails closed
      const d3 = path.join(realWs, "case-outside-input");
      await fs.mkdir(d3, { recursive: true });
      const html3 = path.join(d3, "arch.html");
      const outsideIr = path.join(outsideDir, "escape.json");
      await fs.writeFile(html3, htmlBytes);
      await fs.writeFile(outsideIr, bpBytes);
      await fs.writeFile(path.join(d3, "arch.delivery.json"), JSON.stringify({ input: outsideIr }));
      const res3 = await pairWorkspaceBlueprint({
        htmlRealPath: html3,
        htmlBuffer: htmlBytes,
        kind: "diagram",
        workspace,
      });
      assert.equal(res3.hasBlueprint, false);

      // 4. Weak pairing: no delivery, unique candidate.json + unrelated package.json
      const d4 = path.join(realWs, "case-weak");
      await fs.mkdir(d4, { recursive: true });
      const html4 = path.join(d4, "arch.html");
      const cand4 = path.join(d4, "candidate.json");
      await fs.writeFile(html4, htmlBytes);
      await fs.writeFile(cand4, bpBytes);
      await fs.writeFile(path.join(d4, "package.json"), JSON.stringify({ name: "unrelated" }));
      const res4 = await pairWorkspaceBlueprint({
        htmlRealPath: html4,
        htmlBuffer: htmlBytes,
        kind: "diagram",
        workspace,
      });
      assert.equal(res4.hasBlueprint, true);
      assert.equal(res4.blueprintPairing, "weak");
      assert.equal(res4.blueprintPath, cand4);

      // 5. Ambiguous weak pairing: two valid IR JSONs -> rejected
      await fs.writeFile(path.join(d4, "second.json"), bpBytes);
      const res5 = await pairWorkspaceBlueprint({
        htmlRealPath: html4,
        htmlBuffer: htmlBytes,
        kind: "diagram",
        workspace,
      });
      assert.equal(res5.hasBlueprint, false);

      // 6. Invalid candidate.json missing required IR keys -> rejected
      const d6 = path.join(realWs, "case-invalid-candidate");
      await fs.mkdir(d6, { recursive: true });
      const html6 = path.join(d6, "arch.html");
      await fs.writeFile(html6, htmlBytes);
      await fs.writeFile(path.join(d6, "candidate.json"), JSON.stringify({ nodes: [] }));
      const res6 = await pairWorkspaceBlueprint({
        htmlRealPath: html6,
        htmlBuffer: htmlBytes,
        kind: "diagram",
        workspace,
      });
      assert.equal(res6.hasBlueprint, false);

      // 7. Explainer weak pairing via candidate.archify.md
      const d7 = path.join(realWs, "case-explainer-weak");
      await fs.mkdir(d7, { recursive: true });
      const html7 = path.join(d7, "explainer.html");
      const md7 = path.join(d7, "candidate.archify.md");
      await fs.writeFile(html7, makeSampleExplainerHtml(), "utf8");
      await fs.writeFile(md7, "# 缓存解释\n\n详细说明正文。", "utf8");
      const res7 = await pairWorkspaceBlueprint({
        htmlRealPath: html7,
        kind: "explainer",
        workspace,
      });
      assert.equal(res7.hasBlueprint, true);
      assert.equal(res7.blueprintPairing, "weak");
      assert.equal(res7.format, "markdown");
      assert.equal(res7.blueprintPath, md7);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("bridge injection escapes HTML/script breakouts, enforces CSP, toggles data-embed, and injects before last </body>", () => {
    assert.throws(() => validateBridgeToken("not-a-uuid"), SidecarError);
    assert.throws(() => validateBridgeToken("<script>alert(1)</script>"), SidecarError);
    assert.equal(validateBridgeToken(TEST_BRIDGE_TOKEN), TEST_BRIDGE_TOKEN);

    const escaped = serializeInlineScriptJson({ title: "</script><img src=x>&" });
    assert.equal(escaped.includes("<"), false);
    assert.equal(escaped.includes(">"), false);
    assert.equal(escaped.includes("&"), false);
    assert.match(escaped, /\\u003c\/script\\u003e\\u003cimg/u);

    const maliciousTitle = 'Checkout </script><script>alert("xss")</script> & <demo>';
    const rawHtml = makeSampleDiagramHtml({
      title: "Safe",
      extraBody: '<script>var s = "</body>";</script>',
    });

    // embed: false -> MUST NOT add data-embed="true" (preserves #btn-export)
    const fullView = injectArchifyBridge({
      html: rawHtml,
      bridgeToken: TEST_BRIDGE_TOKEN,
      kind: "diagram",
      title: maliciousTitle,
      hasSourceEvidence: true,
      embed: false,
    });
    assert.match(
      fullView,
      new RegExp(
        `<head>\\s*<meta http-equiv="Content-Security-Policy" content="${ARCHIFY_VIEWER_CSP.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}">`,
        "u",
      ),
    );
    assert.equal(fullView.includes('data-embed="true"'), false);
    assert.equal(fullView.includes('</script><script>alert("xss")'), false);
    assert.match(fullView, /\\u003c\/script\\u003e\\u003cscript\\u003ealert/u);
    assert.match(fullView, /data-t3-bridge-ui="true"/u);
    assert.match(fullView, /t3-archify:ready/u);
    assert.match(fullView, /t3-archify:set-theme/u);
    assert.match(fullView, /t3-archify:open-source/u);
    assert.match(fullView, /t3-archify:ask-node/u);
    assert.match(fullView, /t3-archify:open-external/u);
    assert.match(fullView, /t3-archify:export-fallback/u);
    // Injected before the FINAL </body>, not the string literal inside the earlier script
    const bridgeStartTag = '<script data-t3-bridge-ui="true">';
    const bridgeIdx = fullView.lastIndexOf(bridgeStartTag);
    const bridgeEndIdx = fullView.indexOf("</script>", bridgeIdx);
    const lastBodyIdx = fullView.toLowerCase().lastIndexOf("</body>");
    const fakeBodyIdx = fullView.indexOf('var s = "</body>"');
    assert.ok(bridgeIdx > fakeBodyIdx && bridgeIdx < lastBodyIdx);
    assert.ok(bridgeEndIdx > bridgeIdx);
    // Injected bridge JS must parse cleanly as valid JavaScript (guards template-literal escaping bugs)
    const bridgeScriptBody = fullView.slice(bridgeIdx + bridgeStartTag.length, bridgeEndIdx);
    assert.doesNotThrow(() => new Function(bridgeScriptBody));
    assert.doesNotMatch(fullView, /<html[^>]*data-t3-embed="true"/u);
    assert.doesNotMatch(fullView, /<html[^>]*data-present="true"/u);

    // embed: true on diagram -> uses interactive data-t3-embed + data-present (NOT static data-embed)
    const embedView = injectArchifyBridge({
      html: rawHtml,
      bridgeToken: TEST_BRIDGE_TOKEN,
      kind: "diagram",
      title: "Compact",
      hasSourceEvidence: false,
      embed: true,
    });
    assert.match(embedView, /<html[^>]*data-t3-embed="true"[^>]*>/u);
    assert.match(embedView, /<html[^>]*data-present="true"[^>]*>/u);
    assert.equal(embedView.includes('data-embed="true"'), false);

    // embed: true on explainer -> sets data-t3-embed without forcing diagram presentation stage
    const embedExplainer = injectArchifyBridge({
      html: "<!DOCTYPE html><html><head></head><body><main>doc</main></body></html>",
      bridgeToken: TEST_BRIDGE_TOKEN,
      kind: "explainer",
      title: "Explainer",
      hasSourceEvidence: false,
      embed: true,
    });
    assert.match(embedExplainer, /<html[^>]*data-t3-embed="true"[^>]*>/u);
    assert.doesNotMatch(embedExplainer, /<html[^>]*data-present="true"/u);
    const expStart = embedExplainer.lastIndexOf(bridgeStartTag);
    const expEnd = embedExplainer.indexOf("</script>", expStart);
    assert.doesNotThrow(
      () => new Function(embedExplainer.slice(expStart + bridgeStartTag.length, expEnd)),
    );

    // Missing <head> -> prepends CSP meta at document start
    const headless = injectArchifyBridge({
      html: "<body><div>hi</div></body>",
      bridgeToken: TEST_BRIDGE_TOKEN,
      kind: "explainer",
      title: "Headless",
      hasSourceEvidence: false,
    });
    assert.ok(
      headless.startsWith(
        `<meta http-equiv="Content-Security-Policy" content="${ARCHIFY_VIEWER_CSP}">`,
      ),
    );
  });
});

describe("Archify library dual-bundle storage, cascade transactions & rollback (P0-5 & P1-10)", () => {
  test("saves auto-numbered bundles, preserves pairing across renames/cross-folder moves, rolls back on blueprint failure, deletes cleanly, and marks stale on overwrite", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "t3-archify-lib-"));
    try {
      const storage = new LibraryStorage({ libraryDir: path.join(tmp, "library") });
      const html = makeSampleDiagramHtml();
      const bp = JSON.stringify(makeSampleBlueprintJson(), null, 2);

      // 1. Save twice -> auto-numbered checkout.archify.html and checkout.archify-2.html
      const first = await storage.saveArchifyBundle({
        htmlContent: html,
        kind: "diagram",
        blueprintContent: bp,
        blueprintFormat: "json",
        blueprintPairing: "verified",
        name: "checkout",
      });
      assert.equal(first.entry.path, "架构图/checkout.archify.html");
      assert.equal(first.hasBlueprint, true);
      assert.equal(first.entry.archify?.isArchify, true);
      assert.equal(first.entry.archify?.hasBlueprint, true);
      assert.equal(first.entry.archify?.blueprintStatus, "fresh");

      const second = await storage.saveArchifyBundle({
        htmlContent: html,
        kind: "diagram",
        blueprintContent: bp,
        blueprintFormat: "json",
        blueprintPairing: "weak",
        name: "checkout",
      });
      assert.equal(second.entry.path, "架构图/checkout.archify-2.html");
      assert.equal(second.hasBlueprint, true);

      // Public path access into .archify-blueprints is rejected
      await assert.rejects(
        () =>
          storage.resolveExistingFile(
            `架构图/${ARCHIFY_BLUEPRINTS_DIR}/checkout.archify.html.json`,
          ),
        (err: unknown) => err instanceof SidecarError && err.status === 400,
      );

      // listRecursiveTree attaches archify metadata and hides .archify-blueprints
      const tree1 = await storage.listRecursiveTree("");
      assert.equal(
        tree1.folders.some((f) => f.path.includes(ARCHIFY_BLUEPRINTS_DIR)),
        false,
      );
      assert.equal(tree1.files.length, 2);
      const f1 = tree1.files.find((f) => f.path === "架构图/checkout.archify.html")!;
      assert.deepEqual(f1.archify, {
        isArchify: true,
        kind: "diagram",
        hasBlueprint: true,
        blueprintStatus: "fresh",
      });

      // 2. Rename stripping .archify suffix -> still recognized by content & keeps blueprint!
      const renamed = await storage.renameOrMoveFile(
        "架构图/checkout.archify.html",
        "架构图/plain-architecture.html",
      );
      assert.equal(renamed.path, "架构图/plain-architecture.html");
      assert.equal(renamed.archify?.isArchify, true);
      assert.equal(renamed.archify?.hasBlueprint, true);
      const bpAfterRename = await storage.readArchifyBlueprint("架构图/plain-architecture.html");
      assert.equal(bpAfterRename.status, "fresh");
      assert.equal(bpAfterRename.format, "json");
      assert.equal(bpAfterRename.content, bp);

      // 3. Cross-directory move with stale leftover conflict at destination
      await storage.createFolder("归档");
      const archiveBpDir = path.join(storage.rootDir, "归档", ARCHIFY_BLUEPRINTS_DIR);
      await fs.mkdir(archiveBpDir, { recursive: true });
      await fs.writeFile(
        path.join(archiveBpDir, "moved.html.json"),
        '{"stale":"leftover"}',
        "utf8",
      );

      const moved = await storage.renameOrMoveFile(
        "架构图/plain-architecture.html",
        "归档/moved.html",
      );
      assert.equal(moved.path, "归档/moved.html");
      const bpAfterMove = await storage.readArchifyBlueprint("归档/moved.html");
      assert.equal(bpAfterMove.status, "fresh");
      assert.equal(bpAfterMove.content, bp);

      // 4. Failure rollback: block destination .archify-blueprints/moved-fail.html.json with a directory!
      await storage.createFolder("坏目录");
      const badBpDir = path.join(storage.rootDir, "坏目录", ARCHIFY_BLUEPRINTS_DIR);
      await fs.mkdir(path.join(badBpDir, "moved-fail.html.json"), { recursive: true });

      await assert.rejects(
        () => storage.renameOrMoveFile("归档/moved.html", "坏目录/moved-fail.html"),
        (err: unknown) => err instanceof SidecarError && err.code === "blueprint_move_failed",
      );
      // Verify BOTH HTML and blueprint rolled back to 归档/moved.html!
      const stillThere = await storage.resolveExistingFile("归档/moved.html");
      assert.equal(stillThere.relPath, "归档/moved.html");
      const stillHasBp = await storage.readArchifyBlueprint("归档/moved.html");
      assert.equal(stillHasBp.status, "fresh");
      assert.equal(stillHasBp.content, bp);
      await assert.rejects(() => storage.resolveExistingFile("坏目录/moved-fail.html"));

      // 5. overwriteTextFile marks paired blueprint stale
      await storage.overwriteTextFile(
        "归档/moved.html",
        makeSampleDiagramHtml({ title: "Updated Without Blueprint" }),
      );
      const bpStale = await storage.readArchifyBlueprint("归档/moved.html");
      assert.equal(bpStale.status, "stale");
      const treeAfterOverwrite = await storage.listRecursiveTree("归档");
      assert.equal(treeAfterOverwrite.files[0]?.archify?.blueprintStatus, "stale");

      // 6. deleteFile cleans up paired blueprint + meta
      const bpAbsBeforeDelete = bpStale.absPath!;
      assert.ok(bpAbsBeforeDelete);
      await storage.deleteFile("归档/moved.html");
      await assert.rejects(() => fs.stat(bpAbsBeforeDelete));
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});

describe("Unified readIndexableText across Hindsight KB index, search & mentions (P1-9)", () => {
  test("upgrades v1 manifest to v2 re-indexing HTML, re-indexes on blueprint-only changes, aligns search line numbers & mention expansion", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "t3-archify-idx-"));
    const mockKb = await startMinimalMockKbServer();
    try {
      const libraryDir = path.join(tmp, "library");
      const storage = new LibraryStorage({ libraryDir });
      const hindsight = new HindsightClient({
        apiUrl: mockKb.baseUrl,
        homeDir: tmp,
      });
      const engine = new HindsightLibraryEngine({
        storage,
        hindsight,
        bankId: "library",
        pollIntervalMs: 50,
      });
      const mentions = new LibraryMentionService({ storage });

      // Save normal markdown + Archify dual bundle + Archify HTML without blueprint
      await storage.saveTextFile({
        fileName: "notes.md",
        content: "# Notes\nNormal markdown note.\n",
      });
      const savedBundle = await storage.saveArchifyBundle({
        htmlContent: makeSampleDiagramHtml(),
        kind: "diagram",
        blueprintContent: JSON.stringify(makeSampleBlueprintJson(), null, 2),
        blueprintFormat: "json",
        blueprintPairing: "verified",
        folder: "架构图",
        name: "checkout",
      });
      const savedNoBp = await storage.saveArchifyBundle({
        htmlContent: makeSampleDiagramHtml({ title: "Standalone Diagram" }),
        kind: "diagram",
        folder: "架构图",
        name: "standalone",
      });

      // Seed a legacy v1 manifest (no indexFormatVersion) + pre-existing remote docs so
      // we verify that upgrading to indexFormatVersion: 2 forces re-index of .html ONLY.
      const notesInfo = await storage.resolveExistingFile("notes.md");
      const bundleInfo = await storage.resolveExistingFile(savedBundle.entry.path);
      const notesDocId = libraryDocumentIdForPath("notes.md");
      const bundleDocId = libraryDocumentIdForPath(savedBundle.entry.path);
      mockKb.docs.set(notesDocId, {
        document_id: notesDocId,
        filename: "notes.md",
        text: "# Notes\nNormal markdown note.\n",
        status: "ready",
        tags: ["folder:__root__"],
      });
      mockKb.docs.set(bundleDocId, {
        document_id: bundleDocId,
        filename: savedBundle.entry.path,
        text: "<html>OLD RAW HTML</html>",
        status: "ready",
        tags: ["folder:架构图"],
      });
      await fs.writeFile(
        path.join(libraryDir, LIBRARY_SYNC_MANIFEST_FILENAME),
        JSON.stringify({
          version: 1,
          bankId: "library",
          updatedAt: 1,
          files: {
            "notes.md": {
              documentId: notesDocId,
              sizeBytes: notesInfo.sizeBytes,
              mtimeMs: notesInfo.mtimeMs,
              mediaType: "text",
              status: "ready",
              operationId: null,
              lastError: null,
            },
            [savedBundle.entry.path]: {
              documentId: bundleDocId,
              sizeBytes: bundleInfo.sizeBytes,
              mtimeMs: bundleInfo.mtimeMs,
              mediaType: "text",
              status: "ready",
              operationId: null,
              lastError: null,
            },
          },
        }),
      );

      await engine.triggerIndex({ wait: true });

      // notes.md stayed untouched (not re-ingested), while both Archify HTMLs were indexed as clean Markdown!
      assert.equal(
        mockKb.ingestedTexts.some((i) => i.filename === "notes.md"),
        false,
      );
      const indexedBundle = mockKb.ingestedTexts.find((i) => i.filename === savedBundle.entry.path);
      assert.ok(indexedBundle);
      assert.match(indexedBundle.text, /Core Payment Zone/u);
      assert.doesNotMatch(indexedBundle.text, /SUPER_SECRET_SCRIPT_MARKER/u);
      assert.doesNotMatch(indexedBundle.text, /base64/u);

      // Verify manifest upgraded to indexFormatVersion: 2 with blueprint fingerprint
      const manifestRaw = JSON.parse(
        await fs.readFile(path.join(libraryDir, LIBRARY_SYNC_MANIFEST_FILENAME), "utf8"),
      ) as {
        indexFormatVersion: number;
        files: Record<string, { blueprintStatus?: string; blueprintSizeBytes?: number }>;
      };
      assert.equal(manifestRaw.indexFormatVersion, LIBRARY_SYNC_INDEX_FORMAT_VERSION);
      assert.equal(manifestRaw.files[savedBundle.entry.path]?.blueprintStatus, "fresh");
      assert.ok((manifestRaw.files[savedBundle.entry.path]?.blueprintSizeBytes ?? 0) > 0);

      // Next sync without changes -> 0 new ingests
      const ingestCountBefore = mockKb.ingestedTexts.length;
      await engine.triggerIndex({ wait: true });
      assert.equal(mockKb.ingestedTexts.length, ingestCountBefore);

      // Modify ONLY the paired blueprint (HTML size/mtime untouched) -> triggers re-index!
      const bpBefore = await storage.readArchifyBlueprint(savedBundle.entry.path);
      assert.ok(bpBefore.absPath);
      const updatedBp = makeSampleBlueprintJson({
        components: [
          {
            id: "settlement",
            label: "Settlement Clearing Engine",
            type: "backend",
            description: "Unique search phrase QUARTZ_SETTLEMENT_TOKEN for line matching",
          },
        ],
      });
      await fs.writeFile(bpBefore.absPath, JSON.stringify(updatedBp, null, 2), "utf8");
      await engine.triggerIndex({ wait: true });
      assert.equal(mockKb.ingestedTexts.length, ingestCountBefore + 1);
      assert.match(mockKb.ingestedTexts.at(-1)!.text, /QUARTZ_SETTLEMENT_TOKEN/u);

      // Search locates accurate line number (> 1) & heading inside readIndexableText,
      // and snippet mention expansion slices the exact matching lines!
      const searchRes = await engine.search({ query: "QUARTZ_SETTLEMENT_TOKEN" });
      assert.equal(searchRes.hits.length, 1);
      const hit = searchRes.hits[0]!;
      assert.equal(hit.path, savedBundle.entry.path);
      assert.ok(hit.startLine > 1, `Expected startLine > 1, got ${String(hit.startLine)}`);
      assert.equal(hit.heading, "节点与组件");

      const expandedSnippet = await mentions.expandMentions([
        { sourceId: "library", itemId: hit.mentionItemId },
      ]);
      assert.equal(expandedSnippet.length, 1);
      assert.match(expandedSnippet[0]!.text, /QUARTZ_SETTLEMENT_TOKEN/u);
      assert.doesNotMatch(expandedSnippet[0]!.text, /SUPER_SECRET_SCRIPT_MARKER/u);

      // File mention WITH fresh blueprint -> outputs Archify blueprint context with BOTH paths
      const fileMentionWithBp = await mentions.expandMentions([
        {
          sourceId: "library",
          itemId: encodeLibraryMentionItemId({ kind: "file", path: savedBundle.entry.path }),
        },
      ]);
      assert.match(fileMentionWithBp[0]!.text, /Archify 架构图蓝图上下文/u);
      assert.match(fileMentionWithBp[0]!.text, /HTML 绝对路径：/u);
      assert.match(fileMentionWithBp[0]!.text, /蓝图绝对路径：/u);
      assert.match(fileMentionWithBp[0]!.text, /QUARTZ_SETTLEMENT_TOKEN/u);
      assert.ok(fileMentionWithBp[0]!.text.length <= LIBRARY_MENTION_MAX_FILE_CHARS);

      // File mention WITHOUT blueprint -> outputs concise semantic digest, NEVER raw HTML
      const fileMentionNoBp = await mentions.expandMentions([
        {
          sourceId: "library",
          itemId: encodeLibraryMentionItemId({ kind: "file", path: savedNoBp.entry.path }),
        },
      ]);
      assert.match(fileMentionNoBp[0]!.text, /Archify 架构图语义摘要/u);
      assert.match(fileMentionNoBp[0]!.text, /Standalone Diagram/u);
      assert.doesNotMatch(fileMentionNoBp[0]!.text, /SUPER_SECRET_SCRIPT_MARKER/u);

      // Oversized blueprint (> 48,000 chars) -> strictly <= 48,000 chars + read_file hint with blueprint path
      const hugeBp = JSON.stringify({
        schema_version: 1,
        diagram_type: "architecture",
        meta: { title: "Huge" },
        components: Array.from({ length: 600 }, (_, i) => ({
          id: `n${String(i)}`,
          label: `Service Node ${String(i)}`,
          description: "x".repeat(120),
        })),
      });
      const hugeSaved = await storage.saveArchifyBundle({
        htmlContent: makeSampleDiagramHtml({ title: "Huge Diagram" }),
        kind: "diagram",
        blueprintContent: hugeBp,
        blueprintFormat: "json",
        blueprintPairing: "verified",
        folder: "架构图",
        name: "huge",
      });
      const hugeMention = await mentions.expandMentions([
        {
          sourceId: "library",
          itemId: encodeLibraryMentionItemId({ kind: "file", path: hugeSaved.entry.path }),
        },
      ]);
      assert.ok(hugeMention[0]!.text.length <= LIBRARY_MENTION_MAX_FILE_CHARS);
      assert.match(hugeMention[0]!.text, /read_file/u);
      assert.ok(hugeSaved.blueprintPath && hugeMention[0]!.text.includes(hugeSaved.blueprintPath));

      engine.dispose();
    } finally {
      await mockKb.close();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});

describe("Archify git repo matching & diff-context (branch, unstaged, commit, turn, timeout)", () => {
  test("normalizes remote URLs, detects revision drift, collects all diff kinds, and surfaces 504 on timeout", async () => {
    assert.equal(
      normalizeGitRemoteUrl("git@github.com:Acme/Shop.git"),
      normalizeGitRemoteUrl("https://github.com/acme/shop"),
    );

    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "t3-archify-git-"));
    try {
      const repoDir = path.join(tmp, "shop-repo");
      await fs.mkdir(repoDir, { recursive: true });
      await runGit(repoDir, ["init", "-b", "main"]);
      await runGit(repoDir, ["remote", "add", "origin", "git@github.com:acme/shop.git"]);

      await fs.mkdir(path.join(repoDir, "apps", "web", "src"), { recursive: true });
      await fs.writeFile(
        path.join(repoDir, "apps", "web", "src", "index.ts"),
        "export const a = 1;\n",
      );
      await runGit(repoDir, ["add", "."]);
      await runGit(repoDir, ["commit", "-m", "initial"]);
      const baseSha = await runGit(repoDir, ["rev-parse", "HEAD"]);

      // Matching repo + matching revision -> repoMatched: true, revisionDrift: false
      const matchedInfo = await inspectWorkspaceGitRepo(repoDir, {
        url: "https://github.com/acme/shop.git",
        revision: baseSha,
      });
      assert.equal(matchedInfo.repoRoot, await fs.realpath(repoDir));
      assert.equal(matchedInfo.repoMatched, true);
      assert.equal(matchedInfo.revisionDrift, false);
      assert.equal(matchedInfo.headSha, baseSha);

      // Feature branch commit -> revisionDrift: true
      await runGit(repoDir, ["checkout", "-b", "feat/ledger"]);
      await fs.mkdir(path.join(repoDir, "packages", "ledger"), { recursive: true });
      await fs.writeFile(
        path.join(repoDir, "packages", "ledger", "writer.ts"),
        "export function writeLedger() {\n  return true;\n}\n",
      );
      await fs.writeFile(
        path.join(repoDir, "apps", "web", "src", "index.ts"),
        "export const a = 2;\nexport const b = 3;\n",
      );
      await runGit(repoDir, ["add", "."]);
      await runGit(repoDir, ["commit", "-m", "add ledger"]);
      const headSha = await runGit(repoDir, ["rev-parse", "HEAD"]);

      const driftedInfo = await inspectWorkspaceGitRepo(repoDir, {
        url: "https://github.com/acme/shop",
        revision: baseSha,
      });
      assert.equal(driftedInfo.repoMatched, true);
      assert.equal(driftedInfo.revisionDrift, true);
      assert.equal(driftedInfo.headSha, headSha);
      assert.equal(driftedInfo.evidenceRevision, baseSha);

      // 1. kind: "branch" -> recommendedSkill: "archify-pr"
      const branchDiff = await collectArchifyDiffContext({
        repoPath: repoDir,
        kind: "branch",
        baseRef: "main",
      });
      assert.equal(branchDiff.recommendedSkill, "archify-pr");
      assert.equal(branchDiff.branchName, "feat/ledger");
      assert.equal(branchDiff.mergeBaseSha, baseSha);
      assert.equal(branchDiff.hasOriginRemote, true);
      assert.equal(branchDiff.totalChangedFiles, 2);
      assert.equal(branchDiff.totalAdditions, 5);
      assert.equal(branchDiff.totalDeletions, 1);
      assert.equal(branchDiff.truncated, false);
      assert.ok(branchDiff.moduleSummary.some((m) => m.module === "apps/web" && m.fileCount === 1));
      assert.ok(
        branchDiff.moduleSummary.some((m) => m.module === "packages/ledger" && m.fileCount === 1),
      );

      // 2. kind: "commit" -> recommendedSkill: "archify-pr"
      const commitDiff = await collectArchifyDiffContext({
        repoPath: repoDir,
        kind: "commit",
        commitSha: headSha,
      });
      assert.equal(commitDiff.recommendedSkill, "archify-pr");
      assert.equal(commitDiff.totalChangedFiles, 2);

      // 3. kind: "unstaged" & "turn" -> recommendedSkill: "archify-compare", captures dirty + untracked
      await fs.writeFile(
        path.join(repoDir, "packages", "ledger", "writer.ts"),
        "export function writeLedger() {\n  return 42;\n}\n",
      );
      await fs.writeFile(path.join(repoDir, "untracked.ts"), "line1\nline2\n");
      const unstagedDiff = await collectArchifyDiffContext({
        repoPath: repoDir,
        kind: "unstaged",
      });
      assert.equal(unstagedDiff.recommendedSkill, "archify-compare");
      assert.equal(unstagedDiff.totalChangedFiles, 2);
      assert.ok(
        unstagedDiff.files.some(
          (f) => f.path === "untracked.ts" && f.status === "?" && f.additions === 2,
        ),
      );

      const turnDiff = await collectArchifyDiffContext({
        repoPath: repoDir,
        kind: "turn",
      });
      assert.equal(turnDiff.recommendedSkill, "archify-compare");
      assert.equal(turnDiff.totalChangedFiles, 2);

      // 4. Timeout -> 504 git_timeout
      await assert.rejects(
        () =>
          collectArchifyDiffContext({
            repoPath: repoDir,
            kind: "branch",
            execGit: async () => {
              const err = Object.assign(new Error("Command timed out"), {
                killed: true,
                signal: "SIGTERM",
              });
              throw err;
            },
          }),
        (err: unknown) =>
          err instanceof SidecarError && err.status === 504 && err.code === "git_timeout",
      );
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});

describe("HTTP integration: library raw CSP sandbox (P0-1) + /api/workbench/archify/* + /api/workbench/library/archify/*", () => {
  test("exercises security headers, forged path/symlink rejection, non-Archify rejection, probe/view/diff-context, and library dual-bundle save/blueprint", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "t3-archify-http-"));
    const mockKb = await startMinimalMockKbServer();
    const workspaceRoot = path.join(tmp, "workspace");
    const outsideDir = path.join(tmp, "outside");
    const libraryDir = path.join(tmp, "library");
    const t3StateDir = path.join(tmp, "t3-state");
    const dbPath = path.join(t3StateDir, "statev2.sqlite");

    await fs.mkdir(path.join(workspaceRoot, "diagrams"), { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });
    await fs.mkdir(path.join(t3StateDir, "attachments"), { recursive: true });

    // Initialize git repo inside workspaceRoot
    await runGit(workspaceRoot, ["init", "-b", "main"]);
    await runGit(workspaceRoot, ["remote", "add", "origin", "https://github.com/acme/shop.git"]);
    await fs.writeFile(path.join(workspaceRoot, "README.md"), "# Shop\n");
    await runGit(workspaceRoot, ["add", "."]);
    await runGit(workspaceRoot, ["commit", "-m", "init"]);
    const headSha = await runGit(workspaceRoot, ["rev-parse", "HEAD"]);

    // Place Archify diagram + delivery.json + blueprint, plain HTML, outside HTML, and symlink
    const diagramHtml = makeSampleDiagramHtml({ revision: headSha });
    const bpText = JSON.stringify(makeSampleBlueprintJson(), null, 2);
    const diagramAbs = path.join(workspaceRoot, "diagrams", "checkout.html");
    const bpAbs = path.join(workspaceRoot, "diagrams", "checkout.architecture.json");
    await fs.writeFile(diagramAbs, diagramHtml, "utf8");
    await fs.writeFile(bpAbs, bpText, "utf8");
    await fs.writeFile(
      path.join(workspaceRoot, "diagrams", "checkout.delivery.json"),
      JSON.stringify({
        input: "checkout.architecture.json",
        specification: { sha256: createHash("sha256").update(bpText, "utf8").digest("hex") },
        artifact: { sha256: createHash("sha256").update(diagramHtml, "utf8").digest("hex") },
      }),
      "utf8",
    );
    await fs.writeFile(
      path.join(workspaceRoot, "diagrams", "plain.html"),
      "<!doctype html><html><body><h1>Not Archify</h1></body></html>",
      "utf8",
    );
    const outsideHtml = path.join(outsideDir, "secret.html");
    await fs.writeFile(outsideHtml, diagramHtml, "utf8");
    await fs.symlink(outsideHtml, path.join(workspaceRoot, "diagrams", "symlink.html"));

    createTestT3Database(dbPath, {
      projectId: "proj-1",
      workspaceRoot,
      threadId: "thread-local-1",
      worktreePath: null,
    });

    const storage = new LibraryStorage({
      libraryDir,
      t3StateDir,
      t3DatabasePath: dbPath,
    });
    const hindsight = new HindsightClient({ apiUrl: mockKb.baseUrl, homeDir: tmp });
    const runner = new HindsightLibraryEngine({ storage, hindsight, bankId: "library" });
    const firecrawl = new FirecrawlService({ homeDir: tmp });
    const crawl = new LibraryCrawlService({ storage, runner, firecrawl });
    const mentions = new LibraryMentionService({ storage });
    const workspaceRoots = new ArchifyWorkspaceRootsResolver({
      projectWorkspaces: new ProjectWorkspacesReader(dbPath),
    });

    const { fetch: authFetch } = recordingFetch((req) => {
      if (req.url.endsWith("/.well-known/t3/environment")) {
        return jsonResponse({ environmentId: "env-local" });
      }
      if (req.url.endsWith("/api/auth/session")) {
        return jsonResponse({
          authenticated: true,
          permissions: ["orchestration:read", "orchestration:operate"],
        });
      }
      return jsonResponse({}, 404);
    });

    const server = createServer({
      config: makeConfig({
        t3StateDir,
        t3DatabasePath: dbPath,
        workbenchDataDir: path.join(tmp, "wb"),
        homeDir: tmp,
      }),
      skills: {} as SkillsShService,
      installer: {} as Installer,
      auth: new SessionAuthenticator({ origin: "http://127.0.0.1:5733", fetchImpl: authFetch }),
      localEnvironment: new LocalEnvironmentResolver({
        origin: "http://127.0.0.1:5733",
        fetchImpl: authFetch,
      }),
      threadLaunchRelations: {
        listForThread: async () => ({ threadId: "t", launched: [], parent: null }),
      } as unknown as ThreadLaunchRelationReader,
      library: {
        storage,
        runner,
        crawl,
        mentions,
        archifyWorkspaceRoots: workspaceRoots,
      },
      archify: {
        workspaceRoots,
        libraryStorage: storage,
      },
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const baseUrl = `http://127.0.0.1:${String(address.port)}`;
    const headers = {
      cookie: "t3_session=ok",
      origin: baseUrl,
      "content-type": "application/json",
    };

    try {
      // P0-1: Library raw CSP sandbox header
      assert.equal(
        shouldSandboxRawResponse({ name: "a.html", mimeType: "text/html; charset=utf-8" }),
        true,
      );
      assert.equal(shouldSandboxRawResponse({ name: "a.htm", mimeType: "text/plain" }), true);
      assert.equal(
        shouldSandboxRawResponse({ name: "icon.svg", mimeType: "application/octet-stream" }),
        true,
      );
      assert.equal(shouldSandboxRawResponse({ name: "blob", mimeType: "image/svg+xml" }), true);
      assert.equal(
        shouldSandboxRawResponse({ name: "data.xml", mimeType: "application/xml; charset=utf-8" }),
        true,
      );
      assert.equal(shouldSandboxRawResponse({ name: "feed", mimeType: "text/xml" }), true);
      assert.equal(
        shouldSandboxRawResponse({ name: "notes.md", mimeType: "text/markdown; charset=utf-8" }),
        false,
      );
      assert.equal(shouldSandboxRawResponse({ name: "pic.png", mimeType: "image/png" }), false);

      await storage.saveTextFile({
        fileName: "xss-test.html",
        content: "<html><body><script>alert(1)</script></body></html>",
      });
      await storage.saveTextFile({
        fileName: "feed.xml",
        content: "<?xml version='1.0'?><root/>",
      });
      await storage.saveTextFile({
        fileName: "safe.md",
        content: "# Safe Markdown\n",
      });

      const rawHtmlRes = await fetch(
        `${baseUrl}/api/workbench/library/raw?environmentId=env-local&path=xss-test.html`,
        { headers: { cookie: "t3_session=ok" } },
      );
      assert.equal(rawHtmlRes.status, 200);
      assert.equal(rawHtmlRes.headers.get("content-security-policy"), LIBRARY_RAW_SANDBOX_CSP);
      assert.match(rawHtmlRes.headers.get("content-disposition") ?? "", /^inline;/u);

      // download=1 preserves Content-Disposition: attachment AND CSP header!
      const rawHtmlDownloadRes = await fetch(
        `${baseUrl}/api/workbench/library/raw?environmentId=env-local&path=xss-test.html&download=1`,
        { headers: { cookie: "t3_session=ok" } },
      );
      assert.equal(rawHtmlDownloadRes.status, 200);
      assert.equal(
        rawHtmlDownloadRes.headers.get("content-security-policy"),
        LIBRARY_RAW_SANDBOX_CSP,
      );
      assert.match(rawHtmlDownloadRes.headers.get("content-disposition") ?? "", /^attachment;/u);

      const rawXmlRes = await fetch(
        `${baseUrl}/api/workbench/library/raw?environmentId=env-local&path=feed.xml`,
        { headers: { cookie: "t3_session=ok" } },
      );
      assert.equal(rawXmlRes.status, 200);
      assert.equal(rawXmlRes.headers.get("content-security-policy"), LIBRARY_RAW_SANDBOX_CSP);

      const rawMdRes = await fetch(
        `${baseUrl}/api/workbench/library/raw?environmentId=env-local&path=safe.md`,
        { headers: { cookie: "t3_session=ok" } },
      );
      assert.equal(rawMdRes.status, 200);
      assert.equal(rawMdRes.headers.get("content-security-policy"), null);

      // POST /api/workbench/archify/probe: reject missing threadId even when forged workspaceRoot is passed
      const probeNoThread = await fetch(`${baseUrl}/api/workbench/archify/probe`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          environmentId: "env-local",
          workspaceRoot: outsideDir,
          paths: ["secret.html"],
        }),
      });
      assert.equal(probeNoThread.status, 400);

      const probeRes = await fetch(`${baseUrl}/api/workbench/archify/probe`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          environmentId: "env-local",
          threadId: "thread-local-1",
          workspaceRoot: outsideDir, // MUST be ignored!
          paths: [
            "diagrams/checkout.html",
            "diagrams/plain.html",
            "diagrams/symlink.html",
            outsideHtml,
          ],
        }),
      });
      assert.equal(probeRes.status, 200);
      const probeBody = (await probeRes.json()) as {
        items: Array<{
          path: string;
          isArchify: boolean;
          kind?: string;
          hasBlueprint?: boolean;
          blueprintPairing?: string;
          hasSourceEvidence?: boolean;
        }>;
      };
      assert.equal(probeBody.items.length, 4);
      assert.equal(probeBody.items[0]?.isArchify, true);
      assert.equal(probeBody.items[0]?.kind, "diagram");
      assert.equal(probeBody.items[0]?.hasBlueprint, true);
      assert.equal(probeBody.items[0]?.blueprintPairing, "verified");
      assert.equal(probeBody.items[0]?.hasSourceEvidence, true);
      // plain HTML, symlink, and outside path all fail closed as isArchify: false
      assert.equal(probeBody.items[1]?.isArchify, false);
      assert.equal(probeBody.items[2]?.isArchify, false);
      assert.equal(probeBody.items[3]?.isArchify, false);

      // POST /api/workbench/archify/view (workspace + security guards)
      const viewOk = await fetch(`${baseUrl}/api/workbench/archify/view`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          environmentId: "env-local",
          source: "workspace",
          threadId: "thread-local-1",
          path: "diagrams/checkout.html",
          bridgeToken: TEST_BRIDGE_TOKEN,
          embed: false,
        }),
      });
      assert.equal(viewOk.status, 200);
      const viewBody = (await viewOk.json()) as {
        html: string;
        kind: string;
        title: string;
        hasBlueprint: boolean;
        blueprintPairing: string | null;
        repoRoot: string | null;
        repoMatched: boolean;
        revisionDrift: boolean;
        headSha: string | null;
      };
      assert.equal(viewBody.kind, "diagram");
      assert.equal(viewBody.hasBlueprint, true);
      assert.equal(viewBody.blueprintPairing, "verified");
      assert.equal(viewBody.repoRoot, await fs.realpath(workspaceRoot));
      assert.equal(viewBody.repoMatched, true);
      assert.equal(viewBody.revisionDrift, false);
      assert.equal(viewBody.headSha, headSha);
      assert.match(viewBody.html, /Content-Security-Policy/u);
      assert.equal(viewBody.html.includes('data-embed="true"'), false);

      // Reject forged outside path, symlink, and non-Archify HTML on view
      const viewOutside = await fetch(`${baseUrl}/api/workbench/archify/view`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          environmentId: "env-local",
          source: "workspace",
          threadId: "thread-local-1",
          path: outsideHtml,
          bridgeToken: TEST_BRIDGE_TOKEN,
        }),
      });
      assert.equal(viewOutside.status, 403);

      const viewSymlink = await fetch(`${baseUrl}/api/workbench/archify/view`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          environmentId: "env-local",
          source: "workspace",
          threadId: "thread-local-1",
          path: "diagrams/symlink.html",
          bridgeToken: TEST_BRIDGE_TOKEN,
        }),
      });
      assert.equal(viewSymlink.status, 403);

      const viewPlain = await fetch(`${baseUrl}/api/workbench/archify/view`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          environmentId: "env-local",
          source: "workspace",
          threadId: "thread-local-1",
          path: "diagrams/plain.html",
          bridgeToken: TEST_BRIDGE_TOKEN,
        }),
      });
      assert.equal(viewPlain.status, 400);

      // POST /api/workbench/library/archify/save & GET /blueprint & view(library)
      const saveRes = await fetch(`${baseUrl}/api/workbench/library/archify/save`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          environmentId: "env-local",
          threadId: "thread-local-1",
          htmlPath: "diagrams/checkout.html",
          folder: "架构图",
        }),
      });
      assert.equal(saveRes.status, 200);
      const saveBody = (await saveRes.json()) as {
        entry: { path: string; archify?: { isArchify: true; kind: string; hasBlueprint: boolean } };
        hasBlueprint: boolean;
        blueprintPairing: string | null;
      };
      assert.equal(saveBody.entry.path, "架构图/checkout.archify.html");
      assert.equal(saveBody.hasBlueprint, true);
      assert.equal(saveBody.blueprintPairing, "verified");
      assert.equal(saveBody.entry.archify?.isArchify, true);

      // Reject saving non-Archify HTML content
      const saveNonArchify = await fetch(`${baseUrl}/api/workbench/library/archify/save`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          environmentId: "env-local",
          htmlContent: "<html><body>plain</body></html>",
        }),
      });
      assert.equal(saveNonArchify.status, 400);

      // Reject saving with symlink blueprintPath or outside htmlPath
      const saveSymlinkBp = await fetch(`${baseUrl}/api/workbench/library/archify/save`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          environmentId: "env-local",
          threadId: "thread-local-1",
          htmlPath: "diagrams/checkout.html",
          blueprintPath: "diagrams/symlink.html",
        }),
      });
      assert.equal(saveSymlinkBp.status, 403);

      const saveOutsideHtml = await fetch(`${baseUrl}/api/workbench/library/archify/save`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          environmentId: "env-local",
          threadId: "thread-local-1",
          htmlPath: outsideHtml,
        }),
      });
      assert.equal(saveOutsideHtml.status, 403);

      // Direct htmlContent + blueprintContent save into default folder "架构图"
      const saveDirectRes = await fetch(`${baseUrl}/api/workbench/library/archify/save`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          environmentId: "env-local",
          htmlContent: makeSampleExplainerHtml("直存解释页"),
          blueprintContent: "# 直存解释页\n\nMarkdown 蓝图。",
          name: "direct-explainer",
        }),
      });
      assert.equal(saveDirectRes.status, 200);
      const saveDirectBody = (await saveDirectRes.json()) as {
        entry: { path: string; archify?: { kind: string; hasBlueprint: boolean } };
        hasBlueprint: boolean;
      };
      assert.equal(saveDirectBody.entry.path, "架构图/direct-explainer.archify.html");
      assert.equal(saveDirectBody.entry.archify?.kind, "explainer");
      assert.equal(saveDirectBody.hasBlueprint, true);

      // GET /api/workbench/library/archify/blueprint
      const bpRes = await fetch(
        `${baseUrl}/api/workbench/library/archify/blueprint?environmentId=env-local&path=${encodeURIComponent(saveBody.entry.path)}`,
        { headers: { cookie: "t3_session=ok" } },
      );
      assert.equal(bpRes.status, 200);
      const bpBody = (await bpRes.json()) as {
        path: string;
        status: string;
        format: string;
        content: string;
        sizeBytes: number;
      };
      assert.equal(bpBody.path, saveBody.entry.path);
      assert.equal(bpBody.status, "fresh");
      assert.equal(bpBody.format, "json");
      assert.equal(bpBody.content, bpText);
      assert.ok(bpBody.sizeBytes > 0);

      // View from library source with embed: true
      const viewLibRes = await fetch(`${baseUrl}/api/workbench/archify/view`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          environmentId: "env-local",
          source: "library",
          path: saveBody.entry.path,
          bridgeToken: TEST_BRIDGE_TOKEN,
          embed: true,
        }),
      });
      assert.equal(viewLibRes.status, 200);
      const viewLibBody = (await viewLibRes.json()) as {
        html: string;
        hasBlueprint: boolean;
        repoRoot: string | null;
      };
      assert.equal(viewLibBody.hasBlueprint, true);
      assert.equal(viewLibBody.repoRoot, null);
      assert.match(viewLibBody.html, /data-t3-embed="true"/u);
      assert.match(viewLibBody.html, /data-present="true"/u);
      assert.equal(viewLibBody.html.includes('data-embed="true"'), false);

      // POST /api/workbench/archify/diff-context
      const diffOk = await fetch(`${baseUrl}/api/workbench/archify/diff-context`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          environmentId: "env-local",
          threadId: "thread-local-1",
          repoPath: workspaceRoot,
          kind: "unstaged",
        }),
      });
      assert.equal(diffOk.status, 200);
      const diffBody = (await diffOk.json()) as {
        recommendedSkill: string;
        hasOriginRemote: boolean;
        totalChangedFiles: number;
      };
      assert.equal(diffBody.recommendedSkill, "archify-compare");
      assert.equal(diffBody.hasOriginRemote, true);
      assert.ok(diffBody.totalChangedFiles >= 1);

      // diff-context rejects repoPath outside allowed workspace roots
      const diffOutside = await fetch(`${baseUrl}/api/workbench/archify/diff-context`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          environmentId: "env-local",
          threadId: "thread-local-1",
          repoPath: outsideDir,
          kind: "branch",
        }),
      });
      assert.equal(diffOutside.status, 403);
    } finally {
      crawl.dispose();
      runner.dispose();
      await runner.waitForIdle();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await mockKb.close();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});
