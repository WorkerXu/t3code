import assert from "node:assert/strict";
import fs from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";
import { describe, test } from "node:test";

import { LocalEnvironmentResolver, SessionAuthenticator } from "../src/auth.ts";
import { readConfig, type SidecarConfig } from "../src/config.ts";
import { SidecarError } from "../src/errors.ts";
import {
  FirecrawlService,
  type FirecrawlCliOutput,
  type FirecrawlScrapeRunInput,
} from "../src/firecrawl/service.ts";
import {
  LibraryCrawlService,
  type CrawlExitResult,
  type CrawlSpawnInput,
} from "../src/library/crawlService.ts";
import {
  LIBRARY_MENTION_MAX_FILE_CHARS,
  LibraryMentionService,
  decodeLibraryMentionItemId,
  encodeLibraryMentionItemId,
} from "../src/library/mentions.ts";
import {
  LibraryStorage,
  MAX_LIBRARY_UPLOAD_BYTES,
  UNSUPPORTED_FILE_TYPE_MESSAGE,
  isAllowedLibraryFileName,
  validateLibraryRelativePath,
} from "../src/library/storage.ts";
import { CURATED_LIBRARY_MODELS, DEFAULT_LIBRARY_EMBEDDING_MODEL } from "../src/library/types.ts";
import {
  ZvecLibraryRunner,
  parseZgDetailOutput,
  parseZgStatusOutput,
  type ZgCommandInput,
  type ZgCommandOutput,
} from "../src/library/zvecRunner.ts";
import { createServer } from "../src/server.ts";
import { MENTION_MAX_TURN_CHARS } from "../src/shared/mentions.ts";
import type { Installer } from "../src/skills/installer.ts";
import type { SkillsShService } from "../src/skills/skills-sh.ts";
import type { ThreadLaunchRelationReader } from "../src/state/ThreadLaunchRelations.ts";
import { deferred, jsonResponse, recordingFetch } from "./helpers.ts";

function makeFakeStreamRequest(
  chunks: readonly (Buffer | string)[],
  headers: Readonly<Record<string, string>> = {},
): IncomingMessage {
  const readable = Readable.from(chunks);
  return Object.assign(readable, { headers }) as unknown as IncomingMessage;
}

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

function makeFirecrawlScrapeOutput(
  url: string,
  markdown: string,
  title = "Example Docs",
): FirecrawlCliOutput {
  return {
    stdout: JSON.stringify({
      success: true,
      data: {
        markdown,
        metadata: {
          title,
          description: "Docs summary",
          sourceURL: url,
          url,
          statusCode: 200,
          contentType: "text/html; charset=utf-8",
          engine: "local-fetch",
        },
      },
      source: "local",
    }),
    stderr: "",
    exitCode: 0,
    signal: null,
    timedOut: false,
  };
}

const SAMPLE_ZG_STATUS_READY = `
  Coverage    #################### 100%  3 / 3 files

  Embedding   local/multilingual-e5-small
              384 dimensions · cosine
  FTS         tokenizer=jieba filters=lowercase

  Storage     .zvec-grep/index
`;

const SAMPLE_ZG_STATUS_UNCONFIGURED = `
  Coverage    Unavailable (index not configured)

  Embedding   Not configured
  FTS         Not configured

  Storage     .zvec-grep/index
`;

const SAMPLE_ZG_DETAIL = `Context: /tmp/zg-spike workspace index
Coverage: ranked_sample
Files: 2

File: docs/deploy.md

  #1 heading 前端发布流程 score=0.9919
  Range: 3-5  Status: fresh
  Kind: markdown
  Heading: 前端发布流程
  Heading level: 2
  Scope: T3 工作台部署与发布指南
  Source:
    3\t## 前端发布流程
    4\t前端打包产物位于 apps/web/dist
    5\t  rsync -a --delete apps/web/dist/ /target/

  #3 heading 健康检查 score=0.7102
  Range: 12  Status: fresh
  Kind: markdown
  Heading: 健康检查
  Heading level: 3
  Source:
    12\tcurl -i https://example.com/api/workbench/health

File: notes/plain.txt

  #2 chunk score=0.8450
  Range: 1-2  Status: fresh
  Kind: text
  Source:
    1\t发布前先跑 typecheck 和 test
    2\t再构建 dist/index.mjs
`;

describe("LibraryStorage security, CRUD, deduplication & historical attachments", () => {
  test("validates relative paths and rejects traversal, absolute paths, dot-prefixed segments, and .zvec-grep", () => {
    assert.equal(validateLibraryRelativePath("", { allowEmpty: true }), "");
    assert.equal(validateLibraryRelativePath("docs/guides/deploy.md"), "docs/guides/deploy.md");
    assert.equal(validateLibraryRelativePath("docs/guides/"), "docs/guides");

    const invalid = [
      "../secret.md",
      "docs/../../etc/passwd",
      "/etc/passwd",
      "docs\\file.md",
      "C:\\Windows\\win.ini",
      ".zvec-grep",
      ".zvec-grep/index",
      "docs/.hidden/a.md",
      ".env",
      "docs/./a.md",
      "docs//a.md",
      "bad\u0000name.md",
      "bad\nname.md",
    ];
    for (const candidate of invalid) {
      assert.throws(
        () => validateLibraryRelativePath(candidate),
        (err: unknown) => err instanceof SidecarError && err.status === 400,
        `Expected rejection for ${JSON.stringify(candidate)}`,
      );
    }
  });

  test("enforces pure-text extension whitelist including Dockerfile/Makefile and rejects binaries", async () => {
    assert.equal(isAllowedLibraryFileName("README.md"), true);
    assert.equal(isAllowedLibraryFileName("notes.TXT"), true);
    assert.equal(isAllowedLibraryFileName("Dockerfile"), true);
    assert.equal(isAllowedLibraryFileName("Makefile"), true);
    assert.equal(isAllowedLibraryFileName("schema.graphql"), true);
    assert.equal(isAllowedLibraryFileName("photo.png"), false);
    assert.equal(isAllowedLibraryFileName("manual.pdf"), false);
    assert.equal(isAllowedLibraryFileName("slides.pptx"), false);
    assert.equal(isAllowedLibraryFileName("archive.zip"), false);
    assert.equal(isAllowedLibraryFileName(".hidden.md"), false);

    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "workbench-lib-storage-"));
    try {
      const storage = new LibraryStorage({ libraryDir: path.join(tmp, "library") });

      // Reject disallowed extension
      await assert.rejects(
        () =>
          storage.saveUploadedStream({
            request: makeFakeStreamRequest([Buffer.from("fake pdf bytes")]),
            rawFileName: "spec.pdf",
          }),
        (err: unknown) =>
          err instanceof SidecarError &&
          err.status === 400 &&
          err.message === UNSUPPORTED_FILE_TYPE_MESSAGE,
      );

      // Reject binary NUL bytes disguised as .md
      await assert.rejects(
        () =>
          storage.saveUploadedStream({
            request: makeFakeStreamRequest([Buffer.from([0x23, 0x20, 0x00, 0x41, 0x42])]),
            rawFileName: "disguised.md",
          }),
        (err: unknown) =>
          err instanceof SidecarError &&
          err.status === 400 &&
          err.message === UNSUPPORTED_FILE_TYPE_MESSAGE,
      );

      // Reject empty upload
      await assert.rejects(
        () =>
          storage.saveUploadedStream({
            request: makeFakeStreamRequest([]),
            rawFileName: "empty.md",
          }),
        (err: unknown) =>
          err instanceof SidecarError && err.code === "empty_upload" && err.status === 400,
      );

      // Reject > 50 MiB via content-length header
      await assert.rejects(
        () =>
          storage.saveUploadedStream({
            request: makeFakeStreamRequest([Buffer.from("hi")], {
              "content-length": String(MAX_LIBRARY_UPLOAD_BYTES + 1),
            }),
            rawFileName: "huge.txt",
          }),
        (err: unknown) =>
          err instanceof SidecarError && err.code === "payload_too_large" && err.status === 413,
      );

      // Reject path traversal in filename header
      await assert.rejects(
        () =>
          storage.saveUploadedStream({
            request: makeFakeStreamRequest([Buffer.from("hello")]),
            rawFileName: encodeURIComponent("../escape.md"),
          }),
        (err: unknown) => err instanceof SidecarError && err.status === 400,
      );
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("blocks symlink escape, hides .zvec-grep, supports folder/file CRUD and deduplication", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "workbench-lib-crud-"));
    try {
      const libraryDir = path.join(tmp, "library");
      const outsideFile = path.join(tmp, "outside.txt");
      await fs.writeFile(outsideFile, "top secret outside library", "utf8");

      const storage = new LibraryStorage({ libraryDir });
      await storage.ensureRoot();

      // Create symlink inside library pointing outside
      await fs.symlink(outsideFile, path.join(libraryDir, "escape.txt"));
      // Create hidden .zvec-grep directory
      await fs.mkdir(path.join(libraryDir, ".zvec-grep", "index"), { recursive: true });
      await fs.writeFile(path.join(libraryDir, ".zvec-grep", "index", "meta.json"), "{}", "utf8");

      await assert.rejects(
        () => storage.readFilePreview("escape.txt"),
        (err: unknown) =>
          err instanceof SidecarError && err.code === "invalid_path" && err.status === 400,
      );

      // Root folder cannot be deleted
      await assert.rejects(
        () => storage.deleteFolder(""),
        (err: unknown) => err instanceof SidecarError && err.status === 400,
      );

      // Create nested folder & upload with Chinese filename + deduplication + overwrite
      const createdFolder = await storage.createFolder("docs/发布");
      assert.equal(createdFolder.path, "docs/发布");

      const up1 = await storage.saveUploadedStream({
        request: makeFakeStreamRequest([Buffer.from("# 第一版\n内容一", "utf8")]),
        rawFileName: encodeURIComponent("指南.md"),
        folder: "docs/发布",
      });
      assert.equal(up1.file.path, "docs/发布/指南.md");
      assert.equal(up1.overwritten, false);

      const up2 = await storage.saveUploadedStream({
        request: makeFakeStreamRequest([Buffer.from("# 第二版\n内容二", "utf8")]),
        rawFileName: encodeURIComponent("指南.md"),
        folder: "docs/发布",
      });
      assert.equal(up2.file.path, "docs/发布/指南-2.md");
      assert.equal(up2.overwritten, false);

      const up3 = await storage.saveUploadedStream({
        request: makeFakeStreamRequest([Buffer.from("# 覆盖版\n内容三", "utf8")]),
        rawFileName: encodeURIComponent("指南.md"),
        folder: "docs/发布",
        overwrite: true,
      });
      assert.equal(up3.file.path, "docs/发布/指南.md");
      assert.equal(up3.overwritten, true);

      // Tree hides .zvec-grep and symlinks
      const rootTree = await storage.listTree("");
      assert.deepEqual(
        rootTree.entries.map((entry) => entry.path),
        ["docs"],
      );
      assert.deepEqual(rootTree.allFolders, ["docs", "docs/发布"]);
      assert.equal(rootTree.totalFiles, 2);

      // Preview & rename/move & delete
      const preview = await storage.readFilePreview("docs/发布/指南.md");
      assert.equal(preview.content, "# 覆盖版\n内容三");
      assert.equal(preview.totalLines, 2);

      const moved = await storage.renameOrMoveFile("docs/发布/指南-2.md", "archive/指南备份.md");
      assert.equal(moved.path, "archive/指南备份.md");

      // Conflict on rename to existing file
      await assert.rejects(
        () => storage.renameOrMoveFile("archive/指南备份.md", "docs/发布/指南.md"),
        (err: unknown) => err instanceof SidecarError && err.status === 409,
      );

      await storage.deleteFile("archive/指南备份.md");
      await storage.deleteFolder("docs");
      assert.equal(await storage.countIndexableFiles(), 0);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("lists and imports historical T3 text attachments read-only from statev2.sqlite + attachments/", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "workbench-lib-att-"));
    try {
      const t3StateDir = path.join(tmp, "t3state");
      const attachmentsDir = path.join(t3StateDir, "attachments");
      const dbPath = path.join(t3StateDir, "statev2.sqlite");
      await fs.mkdir(attachmentsDir, { recursive: true });

      const db = new DatabaseSync(dbPath);
      db.exec(`
        CREATE TABLE orchestration_v2_projection_threads (
          thread_id TEXT PRIMARY KEY,
          title TEXT NOT NULL
        );
        CREATE TABLE orchestration_v2_projection_messages (
          message_id TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL,
          created_at TEXT NOT NULL,
          payload_json TEXT NOT NULL
        );
      `);
      db.prepare(
        "INSERT INTO orchestration_v2_projection_threads (thread_id, title) VALUES (?, ?)",
      ).run("thread-1", "部署排查会话");
      db.prepare(
        "INSERT INTO orchestration_v2_projection_messages (message_id, thread_id, created_at, payload_json) VALUES (?, ?, ?, ?)",
      ).run(
        "msg-1",
        "thread-1",
        "2026-12-08T08:00:00.000Z",
        JSON.stringify({
          attachments: [
            {
              type: "file",
              id: "thread-1-aaa-md",
              name: "架构方案.md",
              mimeType: "text/markdown",
              sizeBytes: 32,
            },
            {
              type: "image",
              id: "thread-1-bbb",
              name: "screenshot.png",
              mimeType: "image/png",
              sizeBytes: 128,
            },
          ],
        }),
      );
      db.close();

      await fs.writeFile(
        path.join(attachmentsDir, "thread-1-aaa-md.md"),
        "# 架构方案\n本地索引",
        "utf8",
      );
      await fs.writeFile(
        path.join(attachmentsDir, "thread-1-bbb.png"),
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]),
      );
      await fs.writeFile(
        path.join(attachmentsDir, "thread-1-ccc-txt.txt"),
        Buffer.from([0x61, 0x00, 0x62]), // binary NUL disguised as txt
      );

      const storage = new LibraryStorage({
        libraryDir: path.join(tmp, "library"),
        t3StateDir,
        t3DatabasePath: dbPath,
      });

      const list = await storage.listHistoricalAttachments();
      assert.equal(list.length, 1);
      assert.equal(list[0]!.attachmentId, "thread-1-aaa-md");
      assert.equal(list[0]!.name, "架构方案.md");
      assert.equal(list[0]!.threadTitle, "部署排查会话");

      const imported = await storage.importHistoricalAttachments({
        attachmentIds: ["thread-1-aaa-md", "missing-id"],
        folder: "imported",
      });
      assert.equal(imported.imported.length, 1);
      assert.equal(imported.imported[0]!.path, "imported/架构方案.md");
      assert.equal(imported.skipped.length, 1);
      assert.equal(imported.skipped[0]!.attachmentId, "missing-id");

      const preview = await storage.readFilePreview("imported/架构方案.md");
      assert.equal(preview.content, "# 架构方案\n本地索引");
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});

describe("zg output parsers", () => {
  test("parseZgStatusOutput parses ready and unconfigured zg 0.3.1 status output", () => {
    const ready = parseZgStatusOutput(SAMPLE_ZG_STATUS_READY);
    assert.equal(ready.configured, true);
    assert.equal(ready.coveragePercent, 100);
    assert.equal(ready.indexedFiles, 3);
    assert.equal(ready.totalFiles, 3);
    assert.equal(ready.embeddingModel, "local/multilingual-e5-small");
    assert.equal(ready.dims, 384);
    assert.equal(ready.metric, "cosine");
    assert.equal(ready.fts, "tokenizer=jieba filters=lowercase");
    assert.equal(ready.storage, ".zvec-grep/index");

    const unconfigured = parseZgStatusOutput(SAMPLE_ZG_STATUS_UNCONFIGURED);
    assert.equal(unconfigured.configured, false);
    assert.equal(unconfigured.coveragePercent, 0);
    assert.equal(unconfigured.indexedFiles, 0);
    assert.equal(unconfigured.embeddingModel, null);
    assert.equal(unconfigured.fts, null);
  });

  test("parseZgDetailOutput parses multi-file hits, single-line range, gutter stripping, and No matches.", () => {
    const hits = parseZgDetailOutput(SAMPLE_ZG_DETAIL);
    assert.equal(hits.length, 3);

    // Sorted by rank ascending (#1, #2, #3)
    assert.equal(hits[0]!.rank, 1);
    assert.equal(hits[0]!.path, "docs/deploy.md");
    assert.equal(hits[0]!.entityType, "heading");
    assert.equal(hits[0]!.label, "前端发布流程");
    assert.equal(hits[0]!.score, 0.9919);
    assert.equal(hits[0]!.startLine, 3);
    assert.equal(hits[0]!.endLine, 5);
    assert.equal(hits[0]!.status, "fresh");
    assert.equal(hits[0]!.kind, "markdown");
    assert.equal(hits[0]!.heading, "前端发布流程");
    assert.equal(hits[0]!.headingLevel, 2);
    assert.equal(hits[0]!.scope, "T3 工作台部署与发布指南");
    assert.equal(
      hits[0]!.snippet,
      "## 前端发布流程\n前端打包产物位于 apps/web/dist\n  rsync -a --delete apps/web/dist/ /target/",
    );
    const decodedMention = decodeLibraryMentionItemId(hits[0]!.mentionItemId);
    assert.deepEqual(decodedMention, {
      kind: "snippet",
      path: "docs/deploy.md",
      startLine: 3,
      endLine: 5,
      heading: "前端发布流程",
    });

    // Rank #2 from second file without Heading/Scope
    assert.equal(hits[1]!.rank, 2);
    assert.equal(hits[1]!.path, "notes/plain.txt");
    assert.equal(hits[1]!.heading, null);
    assert.equal(hits[1]!.scope, null);
    assert.equal(hits[1]!.startLine, 1);
    assert.equal(hits[1]!.endLine, 2);
    assert.equal(hits[1]!.snippet, "发布前先跑 typecheck 和 test\n再构建 dist/index.mjs");

    // Rank #3 with single-line Range: 12
    assert.equal(hits[2]!.rank, 3);
    assert.equal(hits[2]!.path, "docs/deploy.md");
    assert.equal(hits[2]!.startLine, 12);
    assert.equal(hits[2]!.endLine, 12);
    assert.equal(hits[2]!.snippet, "curl -i https://example.com/api/workbench/health");

    assert.deepEqual(parseZgDetailOutput("No matches.\n"), []);
    assert.deepEqual(parseZgDetailOutput("   "), []);
  });
});

describe("ZvecLibraryRunner queue coalescing, model switch & empty-library handling", () => {
  test("skips zg --index and removes stale .zvec-grep when library is empty", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "workbench-lib-empty-"));
    try {
      const libraryDir = path.join(tmp, "library");
      const wbDir = path.join(tmp, "wb");
      const storage = new LibraryStorage({ libraryDir });
      await storage.ensureRoot();
      await fs.mkdir(path.join(libraryDir, ".zvec-grep", "index"), { recursive: true });

      const calls: ZgCommandInput[] = [];
      const runner = new ZvecLibraryRunner({
        storage,
        workbenchDataDir: wbDir,
        zgBin: "/fake/zg",
        execCommand: async (input): Promise<ZgCommandOutput> => {
          calls.push(input);
          if (input.args[0] === "--version") {
            return { stdout: "0.3.1\n", stderr: "", exitCode: 0, signal: null, timedOut: false };
          }
          return { stdout: "", stderr: "", exitCode: 0, signal: null, timedOut: false };
        },
      });

      await runner.triggerIndex({ wait: true });
      // Never spawned zg --index on empty library
      assert.equal(calls.filter((c) => c.args[0] === "--index").length, 0);
      // Stale .zvec-grep cleaned up
      await assert.rejects(() => fs.stat(path.join(libraryDir, ".zvec-grep")));

      const status = await runner.getStatus();
      assert.equal(status.engine.available, true);
      assert.equal(status.engine.version, "0.3.1");
      assert.equal(status.index.state, "empty");
      assert.equal(status.models.length, CURATED_LIBRARY_MODELS.length);

      const emptySearch = await runner.search({ query: "测试" });
      assert.deepEqual(emptySearch.hits, []);
      assert.equal(emptySearch.indexState, "empty");
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("coalesces rapid uploads into at most 1 follow-up index and rebuilds on model switch", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "workbench-lib-queue-"));
    try {
      const libraryDir = path.join(tmp, "library");
      const wbDir = path.join(tmp, "wb");
      const storage = new LibraryStorage({ libraryDir });
      await storage.saveTextFile({ fileName: "a.md", content: "# Hello" });

      const indexCalls: ZgCommandInput[] = [];
      const firstGate = deferred<void>();
      let firstEntered = deferred<void>();

      const runner = new ZvecLibraryRunner({
        storage,
        workbenchDataDir: wbDir,
        zgBin: "/fake/zg",
        execCommand: async (input): Promise<ZgCommandOutput> => {
          if (input.args[0] === "--index") {
            indexCalls.push(input);
            assert.equal(input.env.ZVEC_GREP_HOME, path.join(wbDir, "zvec-grep-home"));
            assert.equal(input.env.ZVEC_GREP_MODEL_CACHE, path.join(wbDir, "zvec-grep-cache"));
            if (indexCalls.length === 1) {
              firstEntered.resolve();
              await firstGate.promise;
            }
          }
          if (input.args[0] === "--version") {
            return { stdout: "0.3.1\n", stderr: "", exitCode: 0, signal: null, timedOut: false };
          }
          if (input.args[0] === "--status") {
            return {
              stdout: SAMPLE_ZG_STATUS_READY,
              stderr: "",
              exitCode: 0,
              signal: null,
              timedOut: false,
            };
          }
          return { stdout: "", stderr: "", exitCode: 0, signal: null, timedOut: false };
        },
      });

      // Trigger first run, wait until it is executing
      void runner.triggerIndex();
      await firstEntered.promise;

      // Fire 4 more rapid triggers while Run #1 is still in flight
      void runner.triggerIndex();
      void runner.triggerIndex();
      void runner.triggerIndex();
      const lastWait = runner.triggerIndex({ wait: true });

      // Release Run #1 and await the single coalesced follow-up run
      firstGate.resolve();
      await lastWait;

      // Total zg --index calls = 2 (initial + 1 coalesced follow-up), NEVER 5
      assert.equal(indexCalls.length, 2);
      assert.deepEqual(indexCalls[0]!.args, [
        "--index",
        "--embedding",
        DEFAULT_LIBRARY_EMBEDDING_MODEL,
        "--mode",
        "direct",
        "--color",
        "never",
      ]);

      // Reject remote/unknown embedding model
      await assert.rejects(
        () => runner.triggerIndex({ embeddingModel: "qwen/text-embedding-v4", wait: true }),
        (err: unknown) =>
          err instanceof SidecarError &&
          err.code === "invalid_embedding_model" &&
          err.status === 400,
      );

      // Switching local model persists library-config.json and forces --rebuild
      await runner.triggerIndex({ embeddingModel: "local/bekko-256-int8", wait: true });
      assert.equal(indexCalls.length, 3);
      assert.deepEqual(indexCalls[2]!.args, [
        "--index",
        "--embedding",
        "local/bekko-256-int8",
        "--rebuild",
        "--mode",
        "direct",
        "--color",
        "never",
      ]);

      const persisted = JSON.parse(
        await fs.readFile(path.join(wbDir, "library-config.json"), "utf8"),
      );
      assert.equal(persisted.embeddingModel, "local/bekko-256-int8");

      // New runner instance reads persisted model
      const reloaded = new ZvecLibraryRunner({
        storage,
        workbenchDataDir: wbDir,
        zgBin: "/fake/zg",
      });
      assert.equal(await reloaded.getConfiguredEmbeddingModel(), "local/bekko-256-int8");
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("supports vector/fts modes, No matches., ZG.ENGINE.NOT_FOUND recovery, and readConfig overrides", async () => {
    const cfgDefault = readConfig({ HOME: "/home/alice" });
    assert.equal(cfgDefault.libraryDir, "/home/alice/.config/t3code-workbench/library");
    assert.equal(cfgDefault.zgBin, null);
    assert.equal(cfgDefault.libraryEmbeddingModel, DEFAULT_LIBRARY_EMBEDDING_MODEL);

    const cfgOverride = readConfig({
      HOME: "/home/alice",
      WORKBENCH_LIBRARY_DIR: "/data/my-lib/",
      WORKBENCH_ZG_BIN: "/opt/bin/zg",
      WORKBENCH_LIBRARY_EMBEDDING_MODEL: "local/bekko-256-int8",
    });
    assert.equal(cfgOverride.libraryDir, "/data/my-lib");
    assert.equal(cfgOverride.zgBin, "/opt/bin/zg");
    assert.equal(cfgOverride.libraryEmbeddingModel, "local/bekko-256-int8");

    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "workbench-lib-modes-"));
    try {
      const storage = new LibraryStorage({ libraryDir: path.join(tmp, "library") });
      await storage.saveTextFile({ fileName: "doc.md", content: "# Doc\nhello" });

      const seen: ZgCommandInput[] = [];
      let indexRan = false;
      const runner = new ZvecLibraryRunner({
        storage,
        workbenchDataDir: path.join(tmp, "wb"),
        zgBin: "/fake/zg",
        execCommand: async (input): Promise<ZgCommandOutput> => {
          seen.push(input);
          if (input.args[0] === "--index") {
            indexRan = true;
            return { stdout: "", stderr: "", exitCode: 0, signal: null, timedOut: false };
          }
          if (input.args[0] === "--vector") {
            return {
              stdout: "No matches.\n",
              stderr: "",
              exitCode: 0,
              signal: null,
              timedOut: false,
            };
          }
          if (input.args[0] === "--fts") {
            return {
              stdout: "",
              stderr: "Error[ZG.ENGINE.NOT_FOUND]: No index found in /tmp/lib",
              exitCode: 1,
              signal: null,
              timedOut: false,
            };
          }
          return { stdout: "", stderr: "", exitCode: 0, signal: null, timedOut: false };
        },
      });

      const vecRes = await runner.search({ query: "semantic", mode: "vector", limit: 3 });
      assert.deepEqual(vecRes.hits, []);
      assert.equal(seen[0]!.args[0], "--vector");

      const ftsRes = await runner.search({ query: "exact", mode: "fts" });
      assert.deepEqual(ftsRes.hits, []);
      assert.ok(ftsRes.notice);
      await runner.waitForIdle();
      assert.equal(indexRan, true);
      runner.dispose();
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("returns indexing status and search notice immediately without spawning zg --status or search while indexing is in progress", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "workbench-lib-indexing-fast-"));
    try {
      const storage = new LibraryStorage({ libraryDir: path.join(tmp, "library") });
      await storage.saveTextFile({ fileName: "a.md", content: "# A" });
      await storage.saveTextFile({ fileName: "b.md", content: "# B" });
      await storage.saveTextFile({ fileName: "c.md", content: "# C" });

      const calls: ZgCommandInput[] = [];
      const indexEntered = deferred<void>();
      const indexGate = deferred<void>();
      let indexCallCount = 0;

      const runner = new ZvecLibraryRunner({
        storage,
        workbenchDataDir: path.join(tmp, "wb"),
        zgBin: "/fake/zg",
        execCommand: async (input): Promise<ZgCommandOutput> => {
          calls.push(input);
          if (input.args[0] === "--version") {
            return { stdout: "0.3.1\n", stderr: "", exitCode: 0, signal: null, timedOut: false };
          }
          if (input.args[0] === "--status") {
            return {
              stdout: SAMPLE_ZG_STATUS_READY,
              stderr: "",
              exitCode: 0,
              signal: null,
              timedOut: false,
            };
          }
          if (input.args[0] === "--index") {
            indexCallCount += 1;
            if (indexCallCount === 1) {
              indexEntered.resolve();
              await indexGate.promise;
            }
            return { stdout: "", stderr: "", exitCode: 0, signal: null, timedOut: false };
          }
          if (
            input.args[0] === "--hybrid" ||
            input.args[0] === "--vector" ||
            input.args[0] === "--fts"
          ) {
            return {
              stdout: SAMPLE_ZG_DETAIL,
              stderr: "",
              exitCode: 0,
              signal: null,
              timedOut: false,
            };
          }
          return { stdout: "", stderr: "", exitCode: 0, signal: null, timedOut: false };
        },
      });

      // Seed cached engine + parsed status before indexing starts
      const beforeStatus = await runner.getStatus();
      assert.equal(beforeStatus.engine.version, "0.3.1");
      assert.equal(beforeStatus.index.indexedFiles, 3);
      assert.equal(beforeStatus.index.activeEmbeddingModel, "local/multilingual-e5-small");

      // Add a 4th file and hold background indexing in flight
      await storage.saveTextFile({ fileName: "d.md", content: "# D" });
      void runner.triggerIndex();
      await indexEntered.promise;

      const callCountWhileIndexingStarted = calls.length;

      const statusDuring = await runner.getStatus();
      assert.equal(calls.length, callCountWhileIndexingStarted);
      assert.equal(statusDuring.engine.available, true);
      assert.equal(statusDuring.engine.version, "0.3.1");
      assert.equal(statusDuring.index.state, "indexing");
      assert.equal(statusDuring.index.indexing, true);
      assert.equal(statusDuring.index.queued, false);
      assert.equal(statusDuring.index.totalFiles, 4);
      assert.equal(statusDuring.index.indexedFiles, 3);
      assert.equal(statusDuring.index.activeEmbeddingModel, "local/multilingual-e5-small");
      assert.equal(statusDuring.index.dims, 384);
      assert.equal(statusDuring.index.fts, "tokenizer=jieba filters=lowercase");

      // Queueing another index reflects queued: true without spawning zg --status
      void runner.triggerIndex();
      const statusQueued = await runner.getStatus();
      assert.equal(calls.length, callCountWhileIndexingStarted);
      assert.equal(statusQueued.index.queued, true);

      // Search returns immediately with empty hits + indexing notice without spawning zg
      const searchDuring = await runner.search({ query: "前端发布", mode: "hybrid" });
      assert.equal(calls.length, callCountWhileIndexingStarted);
      assert.deepEqual(searchDuring.hits, []);
      assert.equal(searchDuring.totalHits, 0);
      assert.equal(searchDuring.indexState, "indexing");
      assert.equal(
        searchDuring.notice,
        "资料库正在后台构建索引，暂不可执行检索，请等待索引完成后重试。",
      );

      // Release indexing and verify normal status & search resume once idle
      indexGate.resolve();
      await runner.waitForIdle();

      const statusAfter = await runner.getStatus();
      assert.equal(statusAfter.index.indexing, false);
      assert.ok(
        calls.slice(callCountWhileIndexingStarted).some((call) => call.args[0] === "--status"),
      );

      const searchAfter = await runner.search({ query: "前端发布", mode: "hybrid" });
      assert.equal(searchAfter.hits.length, 3);
      assert.equal(searchAfter.notice, undefined);
      runner.dispose();
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});

describe("LibraryCrawlService SSRF blocking, scrape, whole-site crawl & cancel", () => {
  test("blocks localhost/private/non-http URLs, scrapes single page, crawls with progress/cancel, and triggers index", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "workbench-lib-crawl-"));
    try {
      const storage = new LibraryStorage({ libraryDir: path.join(tmp, "library") });
      let indexTriggers = 0;
      const secondIndexTriggered = deferred<void>();
      const runnerStub = {
        triggerIndex: async () => {
          indexTriggers += 1;
          if (indexTriggers === 2) secondIndexTriggered.resolve();
          return { started: true, waited: false };
        },
      };
      const scrapeInputs: FirecrawlScrapeRunInput[] = [];
      const firecrawl = new FirecrawlService({
        executable: "/fake/firecrawl-local",
        runScrape: async (input) => {
          scrapeInputs.push(input);
          return makeFirecrawlScrapeOutput(
            input.args[1]!,
            "## 部署步骤\n先构建再同步。",
            "部署指南",
          );
        },
      });

      const spawnInputs: CrawlSpawnInput[] = [];
      let cancelCalls = 0;
      const crawlExitGate = deferred<CrawlExitResult>();

      const crawlService = new LibraryCrawlService({
        storage,
        runner: runnerStub,
        firecrawl,
        spawnCrawl: (input) => {
          spawnInputs.push(input);
          return {
            pid: 99999,
            exited: crawlExitGate.promise,
            cancel: () => {
              cancelCalls += 1;
              crawlExitGate.resolve({ exitCode: null, signal: "SIGTERM", stderr: "" });
            },
          };
        },
      });

      // SSRF blocked targets
      for (const badUrl of [
        "http://localhost:3880/api",
        "http://127.0.0.1:8080/",
        "http://192.168.1.10/admin",
        "http://10.0.0.5/secret",
        "file:///etc/passwd",
      ]) {
        await assert.rejects(
          () => crawlService.start({ url: badUrl, mode: "crawl" }),
          (err: unknown) => err instanceof SidecarError && err.status === 400,
          `Expected SSRF/invalid rejection for ${badUrl}`,
        );
      }

      // Single-page scrape writes frontmatter + markdown and triggers index
      const scrapeRes = await crawlService.start({
        url: "https://example.com/deploy",
        mode: "scrape",
        folder: "web",
      });
      assert.equal(scrapeRes.job.status, "completed");
      assert.equal(scrapeRes.job.savedCount, 1);
      assert.equal(scrapeRes.file?.path, "web/部署指南.md");
      assert.equal(indexTriggers, 1);
      assert.equal(scrapeInputs[0]?.timeoutMs, 45_000);
      assert.ok(scrapeInputs[0]?.args.includes("45000"));

      const scrapedFile = await storage.readFilePreview("web/部署指南.md");
      assert.match(scrapedFile.content, /source_url: "https:\/\/example\.com\/deploy"/u);
      assert.match(scrapedFile.content, /# 部署指南/u);
      assert.match(scrapedFile.content, /先构建再同步/u);

      // Whole-site crawl clamps limit (999 -> 500) and maxDepth (15 -> 10), preserves default CLI args, and tracks progress
      const crawlRes = await crawlService.start({
        url: "https://docs.example.com/guide",
        mode: "crawl",
        folder: "sites/example",
        limit: 999,
        maxDepth: 15,
      });
      assert.equal(crawlRes.job.status, "running");
      assert.equal(crawlRes.job.limit, 500);
      assert.equal(crawlRes.job.maxDepth, 10);
      assert.equal(crawlRes.job.browser, "auto");
      assert.equal(crawlRes.job.entireDomain, false);
      assert.deepEqual(crawlRes.job.includePaths, []);
      assert.deepEqual(crawlRes.job.excludePaths, []);
      assert.equal(crawlRes.job.concurrency, null);
      assert.equal(crawlRes.job.ignoreRobots, false);
      assert.equal(spawnInputs.length, 1);
      assert.deepEqual(spawnInputs[0]!.args, [
        "crawl",
        "https://docs.example.com/guide",
        "--public-only",
        "--limit",
        "500",
        "--max-depth",
        "10",
        "-o",
        spawnInputs[0]!.outDir,
      ]);

      // Simulate crawl writing 2 markdown pages
      await fs.writeFile(path.join(spawnInputs[0]!.outDir, "intro.md"), "# Intro", "utf8");
      await fs.writeFile(path.join(spawnInputs[0]!.outDir, "api.md"), "# API", "utf8");

      const jobsDuring = await crawlService.listJobs();
      const active = jobsDuring.find((j) => j.jobId === crawlRes.job.jobId);
      assert.equal(active?.status, "running");
      assert.equal(active?.savedCount, 2);

      // Cancel running job
      const cancelled = await crawlService.cancelJob(crawlRes.job.jobId);
      assert.equal(cancelled.cancelled, true);
      assert.equal(cancelled.dismissed, false);
      assert.equal(cancelled.job.status, "cancelled");
      assert.equal(cancelCalls, 1);

      // Dismissing a finished/cancelled job removes it permanently from listJobs()
      const dismissed = await crawlService.cancelJob(crawlRes.job.jobId);
      assert.equal(dismissed.cancelled, false);
      assert.equal(dismissed.dismissed, true);
      const jobsAfterDismiss = await crawlService.listJobs();
      assert.equal(
        jobsAfterDismiss.some((j) => j.jobId === crawlRes.job.jobId),
        false,
      );

      // Await the deterministic post-crawl index trigger (savedCount > 0)
      await secondIndexTriggered.promise;
      assert.equal(indexTriggers, 2);

      // Verify newest-20 job cap
      for (let i = 0; i < 22; i += 1) {
        await crawlService.start({
          url: `https://example.com/page-${String(i)}`,
          mode: "scrape",
          folder: "web",
        });
      }
      const cappedJobs = await crawlService.listJobs();
      assert.equal(cappedJobs.length, 20);

      crawlService.dispose();
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("forwards all 6 advanced crawl flags safely with --public-only, accepts limit=500/maxDepth=10, and validates bad options", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "workbench-lib-crawl-adv-"));
    try {
      const storage = new LibraryStorage({ libraryDir: path.join(tmp, "library") });
      const runnerStub = {
        triggerIndex: async () => ({ started: true, waited: false }),
      };
      const firecrawl = new FirecrawlService({
        executable: "/fake/firecrawl-local",
        runScrape: async (input) => makeFirecrawlScrapeOutput(input.args[1]!, "# Stub", "Stub"),
      });

      const spawnInputs: CrawlSpawnInput[] = [];
      const crawlService = new LibraryCrawlService({
        storage,
        runner: runnerStub,
        firecrawl,
        spawnCrawl: (input) => {
          spawnInputs.push(input);
          return {
            pid: 88888,
            exited: Promise.resolve({ exitCode: 0, signal: null, stderr: "" }),
            cancel: () => undefined,
          };
        },
      });

      // 1. All 6 advanced flags + limit 500 + maxDepth 10 + leading-dash regex safely passed with `=`
      const advRes = await crawlService.start({
        url: "https://docs.example.com/start",
        mode: "crawl",
        folder: "sites/adv",
        limit: 500,
        maxDepth: 10,
        browser: "never",
        entireDomain: true,
        includePaths: ["  ^/docs/  ", "", "-foo"],
        excludePaths: ["^/blog/", "  "],
        concurrency: 8,
        ignoreRobots: true,
      });
      assert.equal(advRes.job.limit, 500);
      assert.equal(advRes.job.maxDepth, 10);
      assert.equal(advRes.job.browser, "never");
      assert.equal(advRes.job.entireDomain, true);
      assert.deepEqual(advRes.job.includePaths, ["^/docs/", "-foo"]);
      assert.deepEqual(advRes.job.excludePaths, ["^/blog/"]);
      assert.equal(advRes.job.concurrency, 8);
      assert.equal(advRes.job.ignoreRobots, true);

      assert.equal(spawnInputs.length, 1);
      assert.deepEqual(spawnInputs[0]!.args, [
        "crawl",
        "https://docs.example.com/start",
        "--public-only",
        "--limit",
        "500",
        "--max-depth",
        "10",
        "-o",
        spawnInputs[0]!.outDir,
        "--browser=never",
        "--entire-domain",
        "--include=^/docs/",
        "--include=-foo",
        "--exclude=^/blog/",
        "--concurrency=8",
        "--ignore-robots",
      ]);

      // 2. browser: "always" passes --browser=always; browser: "auto" omits --browser
      await crawlService.start({
        url: "https://docs.example.com/spa",
        mode: "crawl",
        browser: "always",
      });
      assert.ok(spawnInputs[1]!.args.includes("--public-only"));
      assert.ok(spawnInputs[1]!.args.includes("--browser=always"));

      await crawlService.start({
        url: "https://docs.example.com/default",
        mode: "crawl",
        browser: "auto",
      });
      assert.deepEqual(spawnInputs[2]!.args, [
        "crawl",
        "https://docs.example.com/default",
        "--public-only",
        "--limit",
        "50",
        "--max-depth",
        "2",
        "-o",
        spawnInputs[2]!.outDir,
      ]);

      // 3. Invalid options throw HTTP 400 SidecarError without spawning
      const beforeInvalidCount = spawnInputs.length;
      await assert.rejects(
        () =>
          crawlService.start({
            url: "https://docs.example.com/",
            mode: "crawl",
            browser: "chrome" as never,
          }),
        (err: unknown) => err instanceof SidecarError && err.status === 400,
      );
      await assert.rejects(
        () =>
          crawlService.start({
            url: "https://docs.example.com/",
            mode: "crawl",
            concurrency: 0,
          }),
        (err: unknown) => err instanceof SidecarError && err.status === 400,
      );
      await assert.rejects(
        () =>
          crawlService.start({
            url: "https://docs.example.com/",
            mode: "crawl",
            concurrency: 17,
          }),
        (err: unknown) => err instanceof SidecarError && err.status === 400,
      );
      await assert.rejects(
        () =>
          crawlService.start({
            url: "https://docs.example.com/",
            mode: "crawl",
            concurrency: 2.5,
          }),
        (err: unknown) => err instanceof SidecarError && err.status === 400,
      );
      await assert.rejects(
        () =>
          crawlService.start({
            url: "https://docs.example.com/",
            mode: "crawl",
            includePaths: ["[unclosed"],
          }),
        (err: unknown) =>
          err instanceof SidecarError &&
          err.status === 400 &&
          err.message.includes("包含路径规则不是有效的正则表达式"),
      );
      await assert.rejects(
        () =>
          crawlService.start({
            url: "https://docs.example.com/",
            mode: "crawl",
            excludePaths: ["(bad"],
          }),
        (err: unknown) =>
          err instanceof SidecarError &&
          err.status === 400 &&
          err.message.includes("排除路径规则不是有效的正则表达式"),
      );
      await assert.rejects(
        () =>
          crawlService.start({
            url: "https://docs.example.com/",
            mode: "crawl",
            includePaths: Array.from({ length: 21 }, (_, idx) => `^/p${String(idx)}/`),
          }),
        (err: unknown) => err instanceof SidecarError && err.status === 400,
      );
      await assert.rejects(
        () =>
          crawlService.start({
            url: "https://docs.example.com/",
            mode: "crawl",
            includePaths: ["a".repeat(257)],
          }),
        (err: unknown) => err instanceof SidecarError && err.status === 400,
      );
      assert.equal(spawnInputs.length, beforeInvalidCount);

      crawlService.dispose();
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});

describe("LibraryMentionService expansion", () => {
  test("expands snippet with +-2 context lines, caps full file at 48,000 chars, and fails closed on missing file", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "workbench-lib-mention-"));
    try {
      const storage = new LibraryStorage({ libraryDir: path.join(tmp, "library") });
      const lines = Array.from({ length: 12 }, (_, idx) => `Line ${String(idx + 1)}`);
      await storage.saveTextFile({
        fileName: "guide.md",
        folder: "docs",
        content: lines.join("\n"),
      });
      await storage.saveTextFile({
        fileName: "huge.txt",
        content: "X".repeat(LIBRARY_MENTION_MAX_FILE_CHARS + 500),
      });

      const service = new LibraryMentionService({ storage });

      const snippetId = encodeLibraryMentionItemId({
        kind: "snippet",
        path: "docs/guide.md",
        startLine: 5,
        endLine: 6,
        heading: "核心章节",
      });
      const fileId = encodeLibraryMentionItemId({
        kind: "file",
        path: "huge.txt",
      });

      const blocks = await service.expandMentions([
        { sourceId: "library", itemId: snippetId },
        { sourceId: "library", itemId: fileId },
      ]);
      assert.equal(blocks.length, 2);

      assert.equal(blocks[0]!.sourceId, "library");
      assert.equal(blocks[0]!.delivery, "attachment");
      assert.equal(blocks[0]!.filename, "library-guide.md");
      assert.equal(blocks[0]!.title, "guide.md · 核心章节");
      assert.match(blocks[0]!.text, /# 本地资料 · guide\.md/u);
      assert.match(blocks[0]!.text, /- 路径：docs\/guide\.md/u);
      assert.match(blocks[0]!.text, /- 章节：核心章节/u);
      assert.match(blocks[0]!.text, /- 行号：L3-L8/u);
      assert.match(blocks[0]!.text, /Line 3\nLine 4\nLine 5\nLine 6\nLine 7\nLine 8/u);
      assert.doesNotMatch(blocks[0]!.text, /Line 2\n/u);
      assert.doesNotMatch(blocks[0]!.text, /Line 9/u);

      assert.equal(blocks[1]!.filename, "library-huge.txt.md");
      assert.match(blocks[1]!.text, /48,000 字符上限截断/u);
      assert.ok(blocks[1]!.text.length < LIBRARY_MENTION_MAX_FILE_CHARS + 500);

      // Missing file throws 404
      const missingId = encodeLibraryMentionItemId({ kind: "file", path: "docs/missing.md" });
      await assert.rejects(
        () => service.expandMentions([{ sourceId: "library", itemId: missingId }]),
        (err: unknown) => err instanceof SidecarError && err.status === 404,
      );
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});

describe("End-to-end HTTP routes via createServer", () => {
  test("exercises all /api/workbench/library/* endpoints and /api/workbench/mentions/expand for sourceId=library", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "workbench-lib-http-"));
    const wbDir = path.join(tmp, "wb");
    const t3StateDir = path.join(tmp, "t3state");
    const libraryDir = path.join(wbDir, "library");
    await fs.mkdir(path.join(t3StateDir, "attachments"), { recursive: true });
    await fs.writeFile(
      path.join(t3StateDir, "attachments", "t1-11111111-1111-1111-1111-111111111111-md.md"),
      "# 历史附件\n来自旧对话的笔记",
      "utf8",
    );

    const config = makeConfig({
      t3StateDir,
      t3DatabasePath: path.join(t3StateDir, "statev2.sqlite"),
      workbenchDataDir: wbDir,
      libraryDir,
      homeDir: tmp,
    });
    const localEnvironment = new LocalEnvironmentResolver({
      origin: config.t3ServerOrigin,
      fetchImpl: recordingFetch(() => jsonResponse({ environmentId: "env-local" })).fetch,
      cacheTtlMs: 10,
    });
    const auth = new SessionAuthenticator({
      origin: config.t3ServerOrigin,
      fetchImpl: recordingFetch(() =>
        jsonResponse({
          authenticated: true,
          permissions: ["orchestration:read", "orchestration:operate"],
        }),
      ).fetch,
    });

    const storage = new LibraryStorage({
      libraryDir,
      t3StateDir,
      t3DatabasePath: config.t3DatabasePath,
    });
    const zgCalls: ZgCommandInput[] = [];
    const runner = new ZvecLibraryRunner({
      storage,
      workbenchDataDir: wbDir,
      zgBin: "/fake/zg",
      execCommand: async (input): Promise<ZgCommandOutput> => {
        zgCalls.push(input);
        if (input.args[0] === "--version") {
          return { stdout: "0.3.1\n", stderr: "", exitCode: 0, signal: null, timedOut: false };
        }
        if (input.args[0] === "--status") {
          return {
            stdout: SAMPLE_ZG_STATUS_READY,
            stderr: "",
            exitCode: 0,
            signal: null,
            timedOut: false,
          };
        }
        if (
          input.args[0] === "--hybrid" ||
          input.args[0] === "--vector" ||
          input.args[0] === "--fts"
        ) {
          return {
            stdout: SAMPLE_ZG_DETAIL,
            stderr: "",
            exitCode: 0,
            signal: null,
            timedOut: false,
          };
        }
        return { stdout: "", stderr: "", exitCode: 0, signal: null, timedOut: false };
      },
    });
    const firecrawl = new FirecrawlService({
      executable: "/fake/firecrawl-local",
      runScrape: async (input) =>
        makeFirecrawlScrapeOutput(input.args[1]!, "# Web Note\nHello from web", "Web Note"),
    });
    const crawlSpawnInputs: CrawlSpawnInput[] = [];
    const crawl = new LibraryCrawlService({
      storage,
      runner,
      firecrawl,
      spawnCrawl: (input) => {
        crawlSpawnInputs.push(input);
        const done = deferred<CrawlExitResult>();
        void fs
          .writeFile(path.join(input.outDir, "page-1.md"), "# Page 1", "utf8")
          .then(() => done.resolve({ exitCode: 0, signal: null, stderr: "" }));
        return {
          pid: 12345,
          exited: done.promise,
          cancel: () => done.resolve({ exitCode: null, signal: "SIGTERM", stderr: "" }),
        };
      },
    });
    const mentions = new LibraryMentionService({ storage });

    const server = createServer({
      config,
      skills: { search: async () => ({ query: "", items: [] }) } as unknown as SkillsShService,
      installer: {} as unknown as Installer,
      auth,
      localEnvironment,
      threadLaunchRelations: {
        listForThread: async () => ({ launched: [], launchedBy: null }),
      } as unknown as ThreadLaunchRelationReader,
      firecrawl,
      library: { storage, runner, crawl, mentions },
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const cookieHeaders = { cookie: "t3_session=ok", origin: baseUrl };

    try {
      // 1. Initial empty status
      const statusEmptyRes = await fetch(
        `${baseUrl}/api/workbench/library/status?environmentId=env-local`,
        {
          headers: cookieHeaders,
        },
      );
      assert.equal(statusEmptyRes.status, 200);
      const statusEmpty = (await statusEmptyRes.json()) as {
        available: boolean;
        zgVersion: string;
        embeddingModel: string;
        index: { state: string };
      };
      assert.equal(statusEmpty.available, true);
      assert.equal(statusEmpty.zgVersion, "0.3.1");
      assert.equal(statusEmpty.embeddingModel, "local/qwen3-embedding-0.6b");
      assert.equal(statusEmpty.index.state, "empty");

      // 2. Reject wrong environmentId (remote machine)
      const remoteRes = await fetch(
        `${baseUrl}/api/workbench/library/status?environmentId=env-remote`,
        {
          headers: cookieHeaders,
        },
      );
      assert.equal(remoteRes.status, 400);

      // 3. Create folder
      const mkdirRes = await fetch(`${baseUrl}/api/workbench/library/folders`, {
        method: "POST",
        headers: { ...cookieHeaders, "content-type": "application/json" },
        body: JSON.stringify({ environmentId: "env-local", path: "docs" }),
      });
      assert.equal(mkdirRes.status, 200);

      // 4. Upload enforces strict application/octet-stream (blocks CSRF simple content-type)
      const badUploadRes = await fetch(
        `${baseUrl}/api/workbench/library/upload?environmentId=env-local&folder=docs`,
        {
          method: "POST",
          headers: {
            ...cookieHeaders,
            "content-type": "text/plain",
            "x-workbench-filename": "deploy.md",
          },
          body: "# Deploy",
        },
      );
      assert.equal(badUploadRes.status, 415);

      // 5. Valid streaming upload
      const deployDoc = [
        "# T3 工作台部署与发布指南",
        "",
        "## 前端发布流程",
        "前端打包产物位于 apps/web/dist",
        "  rsync -a --delete apps/web/dist/ /target/",
      ].join("\n");
      const uploadRes = await fetch(
        `${baseUrl}/api/workbench/library/upload?environmentId=env-local&folder=docs`,
        {
          method: "POST",
          headers: {
            ...cookieHeaders,
            "content-type": "application/octet-stream",
            "x-workbench-filename": encodeURIComponent("deploy.md"),
          },
          body: Buffer.from(deployDoc, "utf8"),
        },
      );
      assert.equal(uploadRes.status, 200);
      const uploaded = (await uploadRes.json()) as { ok: boolean; file: { path: string } };
      assert.equal(uploaded.ok, true);
      assert.equal(uploaded.file.path, "docs/deploy.md");

      // 6. Tree & file preview
      const treeRes = await fetch(
        `${baseUrl}/api/workbench/library/tree?environmentId=env-local&folder=docs`,
        { headers: cookieHeaders },
      );
      assert.equal(treeRes.status, 200);
      const tree = (await treeRes.json()) as { files: Array<{ path: string }> };
      assert.deepEqual(
        tree.files.map((f) => f.path),
        ["docs/deploy.md"],
      );

      const previewRes = await fetch(
        `${baseUrl}/api/workbench/library/file?environmentId=env-local&path=${encodeURIComponent("docs/deploy.md")}&maxChars=2000`,
        { headers: cookieHeaders },
      );
      assert.equal(previewRes.status, 200);
      const preview = (await previewRes.json()) as {
        ok: boolean;
        content: string;
        file: { path: string; folder: string; extension: string };
      };
      assert.equal(preview.file.path, "docs/deploy.md");
      assert.equal(preview.file.folder, "docs");
      assert.match(preview.content, /前端发布流程/u);

      // 7. Reindex with wait=true and model switch
      const reindexRes = await fetch(`${baseUrl}/api/workbench/library/reindex`, {
        method: "POST",
        headers: { ...cookieHeaders, "content-type": "application/json" },
        body: JSON.stringify({
          environmentId: "env-local",
          embeddingModel: "local/bekko-256-int8",
          wait: true,
        }),
      });
      assert.equal(reindexRes.status, 200);
      const reindexBody = (await reindexRes.json()) as {
        ok: boolean;
        waited: boolean;
        index: { state: string };
        status: { embeddingModel: string };
      };
      assert.equal(reindexBody.ok, true);
      assert.equal(reindexBody.waited, true);
      assert.equal(reindexBody.status.embeddingModel, "local/bekko-256-int8");

      // 8. Search with folder glob filter
      const searchRes = await fetch(`${baseUrl}/api/workbench/library/search`, {
        method: "POST",
        headers: { ...cookieHeaders, "content-type": "application/json" },
        body: JSON.stringify({
          environmentId: "env-local",
          query: "前端发布",
          folder: "docs",
          limit: 5,
          mode: "hybrid",
        }),
      });
      assert.equal(searchRes.status, 200);
      const searchBody = (await searchRes.json()) as {
        hits: Array<{ path: string; mentionItemId: string }>;
      };
      assert.equal(searchBody.hits.length, 3);
      const searchCall = zgCalls.find((c) => c.args[0] === "--hybrid");
      assert.ok(searchCall);
      assert.ok(searchCall.args.includes("-g"));
      assert.ok(searchCall.args.includes("docs/**"));

      // 9. Expand library mention via /api/workbench/mentions/expand
      const mentionRes = await fetch(`${baseUrl}/api/workbench/mentions/expand`, {
        method: "POST",
        headers: { ...cookieHeaders, "content-type": "application/json" },
        body: JSON.stringify({
          environmentId: "env-local",
          mentions: [{ sourceId: "library", itemId: searchBody.hits[0]!.mentionItemId }],
        }),
      });
      assert.equal(mentionRes.status, 200);
      const mentionBody = (await mentionRes.json()) as {
        blocks: Array<{ sourceId: string; delivery: string; filename: string; text: string }>;
      };
      assert.equal(mentionBody.blocks.length, 1);
      assert.equal(mentionBody.blocks[0]!.sourceId, "library");
      assert.equal(mentionBody.blocks[0]!.delivery, "attachment");
      assert.equal(mentionBody.blocks[0]!.filename, "library-deploy.md");
      assert.match(mentionBody.blocks[0]!.text, /前端打包产物位于/u);

      // 9b. Turn budget cap across multiple large library file mentions (<= MENTION_MAX_TURN_CHARS)
      await storage.saveTextFile({ fileName: "big1.md", content: "A".repeat(47_000) });
      await storage.saveTextFile({ fileName: "big2.md", content: "B".repeat(47_000) });
      await storage.saveTextFile({ fileName: "big3.md", content: "C".repeat(47_000) });
      const budgetRes = await fetch(`${baseUrl}/api/workbench/mentions/expand`, {
        method: "POST",
        headers: { ...cookieHeaders, "content-type": "application/json" },
        body: JSON.stringify({
          environmentId: "env-local",
          mentions: [
            {
              sourceId: "library",
              itemId: encodeLibraryMentionItemId({ kind: "file", path: "big1.md" }),
            },
            {
              sourceId: "library",
              itemId: encodeLibraryMentionItemId({ kind: "file", path: "big2.md" }),
            },
            {
              sourceId: "library",
              itemId: encodeLibraryMentionItemId({ kind: "file", path: "big3.md" }),
            },
          ],
        }),
      });
      assert.equal(budgetRes.status, 200);
      const budgetBody = (await budgetRes.json()) as { blocks: Array<{ text: string }> };
      assert.equal(budgetBody.blocks.length, 3);
      const totalExpandedChars = budgetBody.blocks.reduce((sum, b) => sum + b.text.length, 0);
      assert.ok(totalExpandedChars <= MENTION_MAX_TURN_CHARS);

      // 10. Scrape & crawl endpoints + job list + cancel route
      const scrapeHttpRes = await fetch(`${baseUrl}/api/workbench/library/crawl`, {
        method: "POST",
        headers: { ...cookieHeaders, "content-type": "application/json" },
        body: JSON.stringify({
          environmentId: "env-local",
          url: "https://example.com/note",
          mode: "scrape",
          folder: "web",
        }),
      });
      assert.equal(scrapeHttpRes.status, 200);
      const scrapeHttpBody = (await scrapeHttpRes.json()) as {
        job: { jobId: string; state: string; host: string; savedFiles: number };
      };
      assert.equal(scrapeHttpBody.job.state, "done");
      assert.equal(scrapeHttpBody.job.host, "example.com");
      assert.equal(scrapeHttpBody.job.savedFiles, 1);

      const listJobsRes = await fetch(
        `${baseUrl}/api/workbench/library/crawl?environmentId=env-local`,
        { headers: cookieHeaders },
      );
      assert.equal(listJobsRes.status, 200);
      const listJobs = (await listJobsRes.json()) as { jobs: Array<{ jobId: string }> };
      assert.equal(listJobs.jobs.length, 1);

      const cancelDoneRes = await fetch(
        `${baseUrl}/api/workbench/library/crawl/${encodeURIComponent(scrapeHttpBody.job.jobId)}?environmentId=env-local`,
        { method: "DELETE", headers: cookieHeaders },
      );
      assert.equal(cancelDoneRes.status, 200);

      // 10b. Whole-site crawl HTTP endpoint with all 6 advanced options + 400 validation checks
      const crawlAdvHttpRes = await fetch(`${baseUrl}/api/workbench/library/crawl`, {
        method: "POST",
        headers: { ...cookieHeaders, "content-type": "application/json" },
        body: JSON.stringify({
          environmentId: "env-local",
          url: "https://docs.example.com/start",
          mode: "crawl",
          folder: "web/adv",
          limit: 500,
          maxDepth: 10,
          browser: "always",
          entireDomain: true,
          includePaths: ["^/docs/", "-foo"],
          excludePaths: ["^/blog/"],
          concurrency: 4,
          ignoreRobots: true,
        }),
      });
      assert.equal(crawlAdvHttpRes.status, 200);
      const crawlAdvHttpBody = (await crawlAdvHttpRes.json()) as {
        job: {
          limit: number;
          maxDepth: number;
          browser: string;
          entireDomain: boolean;
          includePaths: string[];
          excludePaths: string[];
          concurrency: number | null;
          ignoreRobots: boolean;
        };
      };
      assert.equal(crawlAdvHttpBody.job.limit, 500);
      assert.equal(crawlAdvHttpBody.job.maxDepth, 10);
      assert.equal(crawlAdvHttpBody.job.browser, "always");
      assert.equal(crawlAdvHttpBody.job.entireDomain, true);
      assert.deepEqual(crawlAdvHttpBody.job.includePaths, ["^/docs/", "-foo"]);
      assert.deepEqual(crawlAdvHttpBody.job.excludePaths, ["^/blog/"]);
      assert.equal(crawlAdvHttpBody.job.concurrency, 4);
      assert.equal(crawlAdvHttpBody.job.ignoreRobots, true);
      assert.equal(crawlSpawnInputs.length, 1);
      assert.ok(crawlSpawnInputs[0]!.args.includes("--public-only"));
      assert.ok(crawlSpawnInputs[0]!.args.includes("--browser=always"));
      assert.ok(crawlSpawnInputs[0]!.args.includes("--entire-domain"));
      assert.ok(crawlSpawnInputs[0]!.args.includes("--include=-foo"));
      assert.ok(crawlSpawnInputs[0]!.args.includes("--exclude=^/blog/"));
      assert.ok(crawlSpawnInputs[0]!.args.includes("--concurrency=4"));
      assert.ok(crawlSpawnInputs[0]!.args.includes("--ignore-robots"));

      const invalidHttpPayloads = [
        { browser: "chromium" },
        { concurrency: 0 },
        { concurrency: 17 },
        { concurrency: 2.5 },
        { includePaths: ["[invalid"] },
        { excludePaths: ["(invalid"] },
        { includePaths: Array.from({ length: 21 }, (_, idx) => `^/p${String(idx)}`) },
        { entireDomain: "yes" },
        { ignoreRobots: 1 },
      ];
      for (const badFields of invalidHttpPayloads) {
        const badRes = await fetch(`${baseUrl}/api/workbench/library/crawl`, {
          method: "POST",
          headers: { ...cookieHeaders, "content-type": "application/json" },
          body: JSON.stringify({
            environmentId: "env-local",
            url: "https://docs.example.com/start",
            mode: "crawl",
            ...badFields,
          }),
        });
        assert.equal(badRes.status, 400, `Expected HTTP 400 for ${JSON.stringify(badFields)}`);
      }

      // 11. Historical attachments list & import
      const attListRes = await fetch(
        `${baseUrl}/api/workbench/library/attachments?environmentId=env-local`,
        { headers: cookieHeaders },
      );
      assert.equal(attListRes.status, 200);
      const attList = (await attListRes.json()) as {
        items: Array<{ attachmentId: string; fileName: string; extension: string }>;
      };
      assert.equal(attList.items.length, 1);

      const importRes = await fetch(`${baseUrl}/api/workbench/library/import-attachments`, {
        method: "POST",
        headers: { ...cookieHeaders, "content-type": "application/json" },
        body: JSON.stringify({
          environmentId: "env-local",
          attachmentIds: [attList.items[0]!.attachmentId],
          folder: "history",
        }),
      });
      assert.equal(importRes.status, 200);
      const importBody = (await importRes.json()) as { imported: Array<{ path: string }> };
      assert.equal(importBody.imported.length, 1);

      // 12. Rename file, delete file, delete folder
      const renameRes = await fetch(`${baseUrl}/api/workbench/library/file`, {
        method: "PATCH",
        headers: { ...cookieHeaders, "content-type": "application/json" },
        body: JSON.stringify({
          environmentId: "env-local",
          path: "docs/deploy.md",
          nextPath: "docs/deploy-v2.md",
        }),
      });
      assert.equal(renameRes.status, 200);

      const deleteFileRes = await fetch(
        `${baseUrl}/api/workbench/library/file?environmentId=env-local&path=${encodeURIComponent("docs/deploy-v2.md")}`,
        { method: "DELETE", headers: cookieHeaders },
      );
      assert.equal(deleteFileRes.status, 200);

      const deleteFolderRes = await fetch(
        `${baseUrl}/api/workbench/library/folders?environmentId=env-local&path=docs`,
        { method: "DELETE", headers: cookieHeaders },
      );
      assert.equal(deleteFolderRes.status, 200);
    } finally {
      crawl.dispose();
      runner.dispose();
      await runner.waitForIdle();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("HTTP /library/status and /library/search return immediately with indexing state and Chinese notice during background indexing", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "workbench-lib-http-indexing-"));
    const wbDir = path.join(tmp, "wb");
    const libraryDir = path.join(wbDir, "library");

    const config = makeConfig({
      workbenchDataDir: wbDir,
      libraryDir,
      homeDir: tmp,
    });
    const localEnvironment = new LocalEnvironmentResolver({
      origin: config.t3ServerOrigin,
      fetchImpl: recordingFetch(() => jsonResponse({ environmentId: "env-local" })).fetch,
      cacheTtlMs: 10,
    });
    const auth = new SessionAuthenticator({
      origin: config.t3ServerOrigin,
      fetchImpl: recordingFetch(() =>
        jsonResponse({
          authenticated: true,
          permissions: ["orchestration:read", "orchestration:operate"],
        }),
      ).fetch,
    });

    const storage = new LibraryStorage({ libraryDir });
    await storage.saveTextFile({ fileName: "guide.md", content: "# 部署手册\n内容" });

    const zgCalls: ZgCommandInput[] = [];
    const indexEntered = deferred<void>();
    const indexGate = deferred<void>();
    const runner = new ZvecLibraryRunner({
      storage,
      workbenchDataDir: wbDir,
      zgBin: "/fake/zg",
      execCommand: async (input): Promise<ZgCommandOutput> => {
        zgCalls.push(input);
        if (input.args[0] === "--index") {
          indexEntered.resolve();
          await indexGate.promise;
          return { stdout: "", stderr: "", exitCode: 0, signal: null, timedOut: false };
        }
        return { stdout: "", stderr: "", exitCode: 0, signal: null, timedOut: false };
      },
    });
    const firecrawl = new FirecrawlService({
      executable: "/fake/firecrawl-local",
      runScrape: async (input) => makeFirecrawlScrapeOutput(input.args[1]!, "# Stub", "Stub"),
    });
    const crawl = new LibraryCrawlService({ storage, runner, firecrawl });
    const mentions = new LibraryMentionService({ storage });

    const server = createServer({
      config,
      skills: { search: async () => ({ query: "", items: [] }) } as unknown as SkillsShService,
      installer: {} as unknown as Installer,
      auth,
      localEnvironment,
      threadLaunchRelations: {
        listForThread: async () => ({ launched: [], launchedBy: null }),
      } as unknown as ThreadLaunchRelationReader,
      firecrawl,
      library: { storage, runner, crawl, mentions },
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const cookieHeaders = { cookie: "t3_session=ok", origin: baseUrl };

    try {
      void runner.triggerIndex();
      await indexEntered.promise;
      const callsBeforeHttp = zgCalls.length;

      const statusRes = await fetch(
        `${baseUrl}/api/workbench/library/status?environmentId=env-local`,
        { headers: cookieHeaders },
      );
      assert.equal(statusRes.status, 200);
      const statusBody = (await statusRes.json()) as {
        available: boolean;
        index: { state: string; totalFiles: number };
      };
      assert.equal(statusBody.available, true);
      assert.equal(statusBody.index.state, "indexing");
      assert.equal(statusBody.index.totalFiles, 1);

      const searchRes = await fetch(`${baseUrl}/api/workbench/library/search`, {
        method: "POST",
        headers: { ...cookieHeaders, "content-type": "application/json" },
        body: JSON.stringify({
          environmentId: "env-local",
          query: "部署手册",
          mode: "hybrid",
        }),
      });
      assert.equal(searchRes.status, 200);
      const searchBody = (await searchRes.json()) as {
        hits: unknown[];
        indexState?: string;
        notice?: string;
      };
      assert.deepEqual(searchBody.hits, []);
      assert.equal(searchBody.indexState, "indexing");
      assert.equal(
        searchBody.notice,
        "资料库正在后台构建索引，暂不可执行检索，请等待索引完成后重试。",
      );

      // Neither status nor search spawned any additional zg subprocess while indexing
      assert.equal(zgCalls.length, callsBeforeHttp);
    } finally {
      indexGate.resolve();
      crawl.dispose();
      runner.dispose();
      await runner.waitForIdle();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});
