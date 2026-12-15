import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http, { type IncomingMessage } from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";
import { describe, test } from "node:test";

import { LocalEnvironmentResolver, SessionAuthenticator } from "../src/auth.ts";
import {
  DEFAULT_LIBRARY_KNOWLEDGE_BANK_ID,
  readConfig,
  type SidecarConfig,
} from "../src/config.ts";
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
  HindsightLibraryEngine,
  LIBRARY_SYNC_MANIFEST_FILENAME,
  findSnippetLineRange,
  libraryDocumentIdForPath,
  libraryFolderTagsForPath,
} from "../src/library/hindsightLibraryEngine.ts";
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
  getLibraryMediaCategory,
  getLibraryMimeType,
  isAllowedLibraryFileName,
  validateLibraryRelativePath,
} from "../src/library/storage.ts";
import { HindsightClient } from "../src/memory/hindsightClient.ts";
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

interface MockStoredKbDoc {
  document_id: string;
  filename: string;
  content_type: string;
  media_type: "text" | "document" | "image" | "audio" | "video";
  size_bytes: number;
  status: "pending" | "processing" | "ready" | "failed";
  error: string | null;
  passage_count: number;
  tags: string[];
  text: string;
  bytes: Buffer;
}

interface MockFileIngestRecord {
  readonly bankId: string;
  readonly filename: string;
  readonly contentType: string;
  readonly requestJson: unknown;
  readonly byteLength: number;
}

interface MockSearchRecord {
  readonly bankId: string;
  readonly body: Record<string, unknown>;
}

interface MockKbServerHandle {
  readonly baseUrl: string;
  readonly banks: Set<string>;
  readonly docsByBank: Map<string, Map<string, MockStoredKbDoc>>;
  readonly operations: Map<
    string,
    {
      bankId: string;
      documentIds: string[];
      status: "pending" | "running" | "completed" | "failed";
      errorMessage: string | null;
      pollsRemaining: number;
    }
  >;
  readonly passageMedia: Map<string, { readonly contentType: string; readonly bytes: Buffer }>;
  readonly textIngestCalls: Array<{
    readonly bankId: string;
    readonly body: Record<string, unknown>;
  }>;
  readonly fileIngestCalls: MockFileIngestRecord[];
  readonly deleteCalls: Array<{ readonly bankId: string; readonly documentId: string }>;
  readonly searchCalls: MockSearchRecord[];
  setFileIngestPollsBeforeReady: (count: number) => void;
  setOnTextIngestHook: (hook: (() => Promise<void>) | null) => void;
  close: () => Promise<void>;
}

async function readBodyBuffer(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
  }
  return Buffer.concat(chunks);
}

function parseMultipartForm(
  body: Buffer,
  contentType: string,
): Array<{
  readonly name: string;
  readonly filename: string | null;
  readonly contentType: string | null;
  readonly data: Buffer;
}> {
  const boundaryMatch = /boundary=([^;\s]+)/iu.exec(contentType);
  assert.ok(boundaryMatch?.[1], `Missing multipart boundary in ${contentType}`);
  const boundary = boundaryMatch[1]!.replace(/^"|"$/gu, "");
  const delimiter = Buffer.from(`--${boundary}`);
  const parts: Array<{
    readonly name: string;
    readonly filename: string | null;
    readonly contentType: string | null;
    readonly data: Buffer;
  }> = [];

  let cursor = body.indexOf(delimiter);
  while (cursor !== -1) {
    cursor += delimiter.byteLength;
    if (body.subarray(cursor, cursor + 2).toString("utf8") === "--") break;
    if (body.subarray(cursor, cursor + 2).toString("utf8") === "\r\n") cursor += 2;

    const headerEnd = body.indexOf(Buffer.from("\r\n\r\n"), cursor);
    if (headerEnd === -1) break;
    const rawHeaders = body.subarray(cursor, headerEnd).toString("utf8");
    const dataStart = headerEnd + 4;
    const nextBoundary = body.indexOf(delimiter, dataStart);
    if (nextBoundary === -1) break;
    const dataEnd =
      nextBoundary >= 2 && body.subarray(nextBoundary - 2, nextBoundary).toString("utf8") === "\r\n"
        ? nextBoundary - 2
        : nextBoundary;

    const nameMatch = /name="([^"]+)"/iu.exec(rawHeaders);
    const filenameMatch = /filename="([^"]+)"/iu.exec(rawHeaders);
    const ctMatch = /^content-type:\s*(.+)$/imu.exec(rawHeaders);
    parts.push({
      name: nameMatch?.[1] ?? "",
      filename: filenameMatch?.[1] ?? null,
      contentType: ctMatch?.[1]?.trim() ?? null,
      data: body.subarray(dataStart, dataEnd),
    });
    cursor = nextBoundary;
  }
  return parts;
}

async function startMockHindsightKbServer(): Promise<MockKbServerHandle> {
  const banks = new Set<string>();
  const docsByBank = new Map<string, Map<string, MockStoredKbDoc>>();
  const operations = new Map<
    string,
    {
      bankId: string;
      documentIds: string[];
      status: "pending" | "running" | "completed" | "failed";
      errorMessage: string | null;
      pollsRemaining: number;
    }
  >();
  const passageMedia = new Map<string, { readonly contentType: string; readonly bytes: Buffer }>();
  const textIngestCalls: Array<{
    readonly bankId: string;
    readonly body: Record<string, unknown>;
  }> = [];
  const fileIngestCalls: MockFileIngestRecord[] = [];
  const deleteCalls: Array<{ readonly bankId: string; readonly documentId: string }> = [];
  const searchCalls: MockSearchRecord[] = [];

  let fileIngestPollsBeforeReady = 0;
  let onTextIngestHook: (() => Promise<void>) | null = null;
  let opSeq = 0;

  const ensureBankMap = (bankId: string): Map<string, MockStoredKbDoc> => {
    let map = docsByBank.get(bankId);
    if (!map) {
      map = new Map();
      docsByBank.set(bankId, map);
    }
    return map;
  };

  const server = http.createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const pathname = url.pathname;
      const send = (status: number, body: unknown) => {
        res.statusCode = status;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(body));
      };

      // POST /v1/default/knowledge-banks
      if (pathname === "/v1/default/knowledge-banks" && req.method === "POST") {
        const parsed = JSON.parse((await readBodyBuffer(req)).toString("utf8")) as {
          bank_id?: string;
        };
        const bankId = parsed.bank_id ?? "";
        if (!bankId || bankId.startsWith("_")) {
          send(400, { detail: "bank_id cannot start with underscore" });
          return;
        }
        if (banks.has(bankId)) {
          send(409, { detail: "knowledge bank already exists" });
          return;
        }
        banks.add(bankId);
        ensureBankMap(bankId);
        send(201, { bank_id: bankId });
        return;
      }

      // GET /v1/default/knowledge-banks/{bank_id}
      const bankMatch = /^\/v1\/default\/knowledge-banks\/([^/]+)$/u.exec(pathname);
      if (bankMatch && req.method === "GET") {
        const bankId = decodeURIComponent(bankMatch[1]!);
        if (!banks.has(bankId)) {
          send(404, { detail: "knowledge bank not found" });
          return;
        }
        const docs = [...ensureBankMap(bankId).values()];
        const documentsByMediaType: Record<string, number> = {};
        let readyCount = 0;
        let pendingCount = 0;
        let failedCount = 0;
        let passageCount = 0;
        for (const doc of docs) {
          documentsByMediaType[doc.media_type] = (documentsByMediaType[doc.media_type] ?? 0) + 1;
          passageCount += doc.passage_count;
          if (doc.status === "ready") readyCount += 1;
          else if (doc.status === "failed") failedCount += 1;
          else pendingCount += 1;
        }
        send(200, {
          bank_id: bankId,
          document_count: docs.length,
          passage_count: passageCount,
          ready_count: readyCount,
          pending_count: pendingCount,
          failed_count: failedCount,
          documents_by_media_type: documentsByMediaType,
          last_document_at: docs.length > 0 ? "2026-12-15T06:00:00Z" : null,
        });
        return;
      }

      // GET /v1/default/knowledge-banks/{bank_id}/documents
      const docsMatch = /^\/v1\/default\/knowledge-banks\/([^/]+)\/documents$/u.exec(pathname);
      if (docsMatch && req.method === "GET") {
        const bankId = decodeURIComponent(docsMatch[1]!);
        if (!banks.has(bankId)) {
          send(404, { detail: "not found" });
          return;
        }
        const docs = [...ensureBankMap(bankId).values()].map((d) => ({
          document_id: d.document_id,
          filename: d.filename,
          content_type: d.content_type,
          media_type: d.media_type,
          size_bytes: d.size_bytes,
          status: d.status,
          error: d.error,
          passage_count: d.passage_count,
          tags: d.tags,
          document_url: `/v1/default/knowledge-banks/${bankId}/documents/${d.document_id}/file`,
        }));
        send(200, { documents: docs, total: docs.length });
        return;
      }

      // DELETE /v1/default/knowledge-banks/{bank_id}/documents/{document_id}
      const docDelMatch = /^\/v1\/default\/knowledge-banks\/([^/]+)\/documents\/([^/]+)$/u.exec(
        pathname,
      );
      if (docDelMatch && req.method === "DELETE") {
        const bankId = decodeURIComponent(docDelMatch[1]!);
        const docId = decodeURIComponent(docDelMatch[2]!);
        deleteCalls.push({ bankId, documentId: docId });
        const map = ensureBankMap(bankId);
        if (!map.has(docId)) {
          send(404, { detail: "document not found" });
          return;
        }
        map.delete(docId);
        send(200, { deleted: true });
        return;
      }

      // POST /v1/default/knowledge-banks/{bank_id}/ingest
      const ingestMatch = /^\/v1\/default\/knowledge-banks\/([^/]+)\/ingest$/u.exec(pathname);
      if (ingestMatch && req.method === "POST") {
        const bankId = decodeURIComponent(ingestMatch[1]!);
        const body = JSON.parse((await readBodyBuffer(req)).toString("utf8")) as Record<
          string,
          unknown
        >;
        textIngestCalls.push({ bankId, body });
        if (onTextIngestHook) {
          await onTextIngestHook();
        }
        const items = Array.isArray(body.items) ? body.items : [];
        const map = ensureBankMap(bankId);
        const documentIds: string[] = [];
        for (const rawItem of items) {
          const item = rawItem as {
            document_id: string;
            text: string;
            filename: string;
            tags?: string[];
          };
          documentIds.push(item.document_id);
          map.set(item.document_id, {
            document_id: item.document_id,
            filename: item.filename,
            content_type: "text/markdown",
            media_type: "text",
            size_bytes: Buffer.byteLength(item.text, "utf8"),
            status: "ready",
            error: null,
            passage_count: 1,
            tags: Array.isArray(item.tags) ? item.tags : [],
            text: item.text,
            bytes: Buffer.from(item.text, "utf8"),
          });
        }
        send(200, {
          document_ids: documentIds,
          operation_ids: [],
          unchanged_document_ids: [],
        });
        return;
      }

      // POST /v1/default/knowledge-banks/{bank_id}/files/ingest
      const filesIngestMatch = /^\/v1\/default\/knowledge-banks\/([^/]+)\/files\/ingest$/u.exec(
        pathname,
      );
      if (filesIngestMatch && req.method === "POST") {
        const bankId = decodeURIComponent(filesIngestMatch[1]!);
        const rawBody = await readBodyBuffer(req);
        const ct = String(req.headers["content-type"] ?? "");
        const parts = parseMultipartForm(rawBody, ct);
        const fileParts = parts.filter((p) => p.name === "files");
        const requestPart = parts.find((p) => p.name === "request");
        const requestJson = requestPart
          ? (JSON.parse(requestPart.data.toString("utf8")) as {
              files?: Array<{ document_id?: string; tags?: string[] }>;
            })
          : {};
        const reqFiles = Array.isArray(requestJson.files) ? requestJson.files : [];
        const map = ensureBankMap(bankId);
        const documentIds: string[] = [];
        opSeq += 1;
        const opId = `op-${String(opSeq)}`;

        fileParts.forEach((part, idx) => {
          const meta = reqFiles[idx];
          const docId = meta?.document_id ?? `auto-${String(idx)}`;
          const tags = Array.isArray(meta?.tags) ? meta.tags : [];
          const filename = part.filename ?? `${docId}.bin`;
          const mediaType = getLibraryMediaCategory(filename) ?? "document";
          fileIngestCalls.push({
            bankId,
            filename,
            contentType: part.contentType ?? "",
            requestJson,
            byteLength: part.data.byteLength,
          });
          documentIds.push(docId);
          map.set(docId, {
            document_id: docId,
            filename,
            content_type: part.contentType ?? "application/octet-stream",
            media_type: mediaType,
            size_bytes: part.data.byteLength,
            status: fileIngestPollsBeforeReady > 0 ? "pending" : "ready",
            error: null,
            passage_count: 1,
            tags,
            text: `Multimodal summary for ${filename}`,
            bytes: part.data,
          });
          passageMedia.set(`${docId}:0`, {
            contentType: mediaType === "image" ? (part.contentType ?? "image/png") : "image/png",
            bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
          });
        });

        operations.set(opId, {
          bankId,
          documentIds,
          status: fileIngestPollsBeforeReady > 0 ? "running" : "completed",
          errorMessage: null,
          pollsRemaining: fileIngestPollsBeforeReady,
        });

        send(202, {
          document_ids: documentIds,
          operation_ids: [opId],
          unchanged_document_ids: [],
        });
        return;
      }

      // GET /v1/default/knowledge-banks/{bank_id}/operations/{operation_id}
      const opMatch = /^\/v1\/default\/knowledge-banks\/([^/]+)\/operations\/([^/]+)$/u.exec(
        pathname,
      );
      if (opMatch && req.method === "GET") {
        const opId = decodeURIComponent(opMatch[2]!);
        const op = operations.get(opId);
        if (!op) {
          send(404, { detail: "operation not found" });
          return;
        }
        if (op.pollsRemaining > 0) {
          op.pollsRemaining -= 1;
          if (op.pollsRemaining === 0) {
            op.status = "completed";
            const map = ensureBankMap(op.bankId);
            for (const docId of op.documentIds) {
              const doc = map.get(docId);
              if (doc) doc.status = "ready";
            }
          }
        }
        send(200, {
          operation_id: opId,
          status: op.status,
          error_message: op.errorMessage,
        });
        return;
      }

      // POST /v1/default/knowledge-banks/{bank_id}/search
      const searchMatch = /^\/v1\/default\/knowledge-banks\/([^/]+)\/search$/u.exec(pathname);
      if (searchMatch && req.method === "POST") {
        const bankId = decodeURIComponent(searchMatch[1]!);
        if (!banks.has(bankId)) {
          send(404, { detail: "knowledge bank not found" });
          return;
        }
        const body = JSON.parse((await readBodyBuffer(req)).toString("utf8")) as Record<
          string,
          unknown
        >;
        searchCalls.push({ bankId, body });

        const reqTags = Array.isArray(body.tags) ? (body.tags as string[]) : [];
        const reqMediaTypes = Array.isArray(body.media_types) ? (body.media_types as string[]) : [];
        const docs = [...ensureBankMap(bankId).values()];
        const results = docs
          .filter((doc) => {
            if (doc.status !== "ready") return false;
            if (reqTags.length > 0 && !reqTags.every((t) => doc.tags.includes(t))) return false;
            if (reqMediaTypes.length > 0 && !reqMediaTypes.includes(doc.media_type)) return false;
            return true;
          })
          .map((doc) => {
            const isPdf = doc.media_type === "document";
            const isTimed = doc.media_type === "audio" || doc.media_type === "video";
            const hasMedia = doc.media_type !== "text";
            return {
              index: 0,
              media_type: doc.media_type,
              text: doc.text,
              page: isPdf ? 3 : null,
              start_ms: isTimed ? 12_000 : null,
              end_ms: isTimed ? 25_000 : null,
              passage_url: hasMedia
                ? `/v1/default/knowledge-banks/${bankId}/documents/${doc.document_id}/passages/0/media`
                : null,
              document_id: doc.document_id,
              filename: doc.filename,
              tags: doc.tags,
              document_url: `/v1/default/knowledge-banks/${bankId}/documents/${doc.document_id}/file`,
            };
          });
        send(200, { results });
        return;
      }

      // GET /v1/default/knowledge-banks/{bank_id}/documents/{document_id}/passages/{index}/media
      const mediaMatch =
        /^\/v1\/default\/knowledge-banks\/([^/]+)\/documents\/([^/]+)\/passages\/(\d+)\/media$/u.exec(
          pathname,
        );
      if (mediaMatch && req.method === "GET") {
        const docId = decodeURIComponent(mediaMatch[2]!);
        const index = mediaMatch[3]!;
        const found = passageMedia.get(`${docId}:${index}`);
        if (!found) {
          send(404, { detail: "passage media not found" });
          return;
        }
        res.statusCode = 200;
        res.setHeader("content-type", found.contentType);
        res.setHeader("content-length", String(found.bytes.byteLength));
        res.end(found.bytes);
        return;
      }

      send(404, { detail: `Unhandled mock route: ${req.method} ${pathname}` });
    })();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  assert.ok(address && typeof address !== "string");

  return {
    baseUrl: `http://127.0.0.1:${String(address.port)}`,
    banks,
    docsByBank,
    operations,
    passageMedia,
    textIngestCalls,
    fileIngestCalls,
    deleteCalls,
    searchCalls,
    setFileIngestPollsBeforeReady: (count: number) => {
      fileIngestPollsBeforeReady = count;
    },
    setOnTextIngestHook: (hook: (() => Promise<void>) | null) => {
      onTextIngestHook = hook;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe("LibraryStorage security, multimodal support, CRUD, deduplication & historical attachments", () => {
  test("validates relative paths and rejects traversal, absolute paths, and dot-prefixed segments", () => {
    assert.equal(validateLibraryRelativePath("", { allowEmpty: true }), "");
    assert.equal(validateLibraryRelativePath("docs/guides/deploy.md"), "docs/guides/deploy.md");
    assert.equal(validateLibraryRelativePath("docs/guides/"), "docs/guides");

    const invalid = [
      "../secret.md",
      "docs/../../etc/passwd",
      "/etc/passwd",
      "docs\\file.md",
      "C:\\Windows\\win.ini",
      LIBRARY_SYNC_MANIFEST_FILENAME,
      ".hidden/a.md",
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

  test("enforces multimodal extension whitelist, media categorization, MIME types, and text-only NUL check", async () => {
    assert.equal(isAllowedLibraryFileName("README.md"), true);
    assert.equal(isAllowedLibraryFileName("notes.TXT"), true);
    assert.equal(isAllowedLibraryFileName("Dockerfile"), true);
    assert.equal(isAllowedLibraryFileName("Makefile"), true);
    assert.equal(isAllowedLibraryFileName("schema.graphql"), true);
    assert.equal(isAllowedLibraryFileName("manual.pdf"), true);
    assert.equal(isAllowedLibraryFileName("slides.pptx"), true);
    assert.equal(isAllowedLibraryFileName("photo.png"), true);
    assert.equal(isAllowedLibraryFileName("recording.mp3"), true);
    assert.equal(isAllowedLibraryFileName("demo.mp4"), true);

    assert.equal(getLibraryMediaCategory(".md"), "text");
    assert.equal(getLibraryMediaCategory("Dockerfile"), "text");
    assert.equal(getLibraryMediaCategory(".pdf"), "document");
    assert.equal(getLibraryMediaCategory(".docx"), "document");
    assert.equal(getLibraryMediaCategory(".png"), "image");
    assert.equal(getLibraryMediaCategory(".mp3"), "audio");
    assert.equal(getLibraryMediaCategory(".mp4"), "video");
    assert.equal(getLibraryMediaCategory(".zip"), null);

    assert.equal(getLibraryMimeType(".pdf"), "application/pdf");
    assert.equal(getLibraryMimeType(".png"), "image/png");
    assert.equal(getLibraryMimeType(".mp3"), "audio/mpeg");
    assert.equal(getLibraryMimeType(".mp4"), "video/mp4");

    assert.equal(isAllowedLibraryFileName("archive.zip"), false);
    assert.equal(isAllowedLibraryFileName("malware.exe"), false);
    assert.equal(isAllowedLibraryFileName(".hidden.md"), false);

    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "workbench-lib-storage-"));
    try {
      const storage = new LibraryStorage({ libraryDir: path.join(tmp, "library") });

      // Reject disallowed extension
      await assert.rejects(
        () =>
          storage.saveUploadedStream({
            request: makeFakeStreamRequest([Buffer.from("zip bytes")]),
            rawFileName: "archive.zip",
          }),
        (err: unknown) =>
          err instanceof SidecarError &&
          err.status === 400 &&
          err.message === UNSUPPORTED_FILE_TYPE_MESSAGE,
      );

      // Reject binary NUL bytes disguised as .md (text category still checked)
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

      // Allow binary NUL bytes for multimodal extensions (PDF, PNG, MP4)
      const pdfSaved = await storage.saveUploadedStream({
        request: makeFakeStreamRequest([Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0x01])]),
        rawFileName: "spec.pdf",
      });
      assert.equal(pdfSaved.file.mediaType, "document");
      assert.equal(pdfSaved.file.mimeType, "application/pdf");

      const pngSaved = await storage.saveUploadedStream({
        request: makeFakeStreamRequest([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x02])]),
        rawFileName: "diagram.png",
      });
      assert.equal(pngSaved.file.mediaType, "image");
      assert.equal(pngSaved.file.mimeType, "image/png");

      const mp4Saved = await storage.saveUploadedStream({
        request: makeFakeStreamRequest([
          Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]),
        ]),
        rawFileName: "clip.mp4",
      });
      assert.equal(mp4Saved.file.mediaType, "video");
      assert.equal(mp4Saved.file.mimeType, "video/mp4");

      // Non-text readFilePreview returns preview metadata with previewableAsText: false without error
      const pdfPreview = await storage.readFilePreview("spec.pdf");
      assert.equal(pdfPreview.previewableAsText, false);
      assert.equal(pdfPreview.mediaType, "document");
      assert.equal(pdfPreview.mimeType, "application/pdf");
      assert.equal(pdfPreview.content, "");
      assert.equal(pdfPreview.totalLines, 0);
      assert.equal(pdfPreview.truncated, false);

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

      // Reject > 200 MiB via content-length header
      assert.equal(MAX_LIBRARY_UPLOAD_BYTES, 200 * 1024 * 1024);
      await assert.rejects(
        () =>
          storage.saveUploadedStream({
            request: makeFakeStreamRequest([Buffer.from("hi")], {
              "content-length": String(MAX_LIBRARY_UPLOAD_BYTES + 1),
            }),
            rawFileName: "huge.mp4",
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

  test("blocks symlink escape, hides dotfiles, supports folder/file CRUD and deduplication", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "workbench-lib-crud-"));
    try {
      const libraryDir = path.join(tmp, "library");
      const outsideFile = path.join(tmp, "outside.txt");
      await fs.writeFile(outsideFile, "top secret outside library", "utf8");

      const storage = new LibraryStorage({ libraryDir });
      await storage.ensureRoot();

      // Create symlink inside library pointing outside
      await fs.symlink(outsideFile, path.join(libraryDir, "escape.txt"));
      // Create hidden sync manifest and legacy dot-directories
      await fs.writeFile(
        path.join(libraryDir, LIBRARY_SYNC_MANIFEST_FILENAME),
        JSON.stringify({ version: 1, bankId: "workbench-library", updatedAt: 1, files: {} }),
        "utf8",
      );
      await fs.mkdir(path.join(libraryDir, ".hidden-meta"), { recursive: true });
      await fs.writeFile(path.join(libraryDir, ".hidden-meta", "meta.json"), "{}", "utf8");

      await assert.rejects(
        () => storage.readFilePreview("escape.txt"),
        (err: unknown) =>
          err instanceof SidecarError && err.code === "invalid_path" && err.status === 400,
      );
      await assert.rejects(
        () => storage.resolveExistingFile("escape.txt"),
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

      // Tree hides dotfiles and symlinks
      const rootTree = await storage.listTree("");
      assert.deepEqual(
        rootTree.entries.map((entry) => entry.path),
        ["docs"],
      );
      assert.deepEqual(rootTree.allFolders, ["docs", "docs/发布"]);
      assert.equal(rootTree.totalFiles, 2);

      // Preview & rename/move & delete
      const preview = await storage.readFilePreview("docs/发布/指南.md");
      assert.equal(preview.previewableAsText, true);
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

  test("lists and imports historical multimodal T3 attachments read-only from statev2.sqlite + attachments/", async () => {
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
      ).run("thread-1", "多模态资料会话");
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
            {
              type: "file",
              id: "thread-1-pdf",
              name: "白皮书.pdf",
              mimeType: "application/pdf",
              sizeBytes: 256,
            },
            {
              type: "file",
              id: "thread-1-self-lib",
              name: "library-deploy.md",
              mimeType: "text/markdown",
              sizeBytes: 64,
            },
            {
              type: "file",
              id: "thread-1-self-kb",
              name: "knowledge-guide.md",
              mimeType: "text/markdown",
              sizeBytes: 64,
            },
            {
              type: "file",
              id: "thread-1-user-lib-img",
              name: "library-diagram.png",
              mimeType: "image/png",
              sizeBytes: 64,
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
        path.join(attachmentsDir, "thread-1-pdf.pdf"),
        Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0x2d]),
      );
      await fs.writeFile(
        path.join(attachmentsDir, "thread-1-self-lib.md"),
        "# 本地资料 · deploy.md",
        "utf8",
      );
      await fs.writeFile(
        path.join(attachmentsDir, "thread-1-self-kb.md"),
        "# 知识页 · guide.md",
        "utf8",
      );
      await fs.writeFile(
        path.join(attachmentsDir, "thread-1-user-lib-img.png"),
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      );
      await fs.writeFile(
        path.join(attachmentsDir, "thread-1-ccc-txt.txt"),
        Buffer.from([0x61, 0x00, 0x62]), // binary NUL disguised as txt -> rejected
      );
      await fs.writeFile(
        path.join(attachmentsDir, "thread-1-ddd.zip"),
        Buffer.from([0x50, 0x4b, 0x03, 0x04]), // unsupported zip -> rejected
      );
      const outsideSecret = path.join(tmp, "outside-secret.png");
      await fs.writeFile(outsideSecret, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01]));
      await fs.symlink(outsideSecret, path.join(attachmentsDir, "escape-link.png"));
      await fs.mkdir(path.join(attachmentsDir, "nested-dir.png"), { recursive: true });

      const storage = new LibraryStorage({
        libraryDir: path.join(tmp, "library"),
        t3StateDir,
        t3DatabasePath: dbPath,
      });

      const list = await storage.listHistoricalAttachments();
      assert.equal(list.length, 4);
      const byId = new Map(list.map((item) => [item.attachmentId, item]));
      assert.equal(byId.get("thread-1-aaa-md")?.mediaType, "text");
      assert.equal(byId.get("thread-1-bbb")?.mediaType, "image");
      assert.equal(byId.get("thread-1-bbb")?.name, "screenshot.png");
      assert.equal(byId.get("thread-1-pdf")?.mediaType, "document");
      assert.equal(byId.get("thread-1-pdf")?.name, "白皮书.pdf");
      assert.equal(byId.get("thread-1-user-lib-img")?.mediaType, "image");
      assert.equal(byId.has("thread-1-self-lib"), false);
      assert.equal(byId.has("thread-1-self-kb"), false);

      // resolveHistoricalAttachmentFile matches attachmentId / diskName / diskStem and rejects unsafe targets
      const resolvedById = await storage.resolveHistoricalAttachmentFile("thread-1-bbb");
      assert.equal(resolvedById.name, "screenshot.png");
      assert.equal(resolvedById.diskName, "thread-1-bbb.png");
      assert.equal(resolvedById.mediaType, "image");
      assert.equal(resolvedById.mimeType, "image/png");
      assert.equal(resolvedById.sizeBytes, 5);
      const resolvedByDiskName = await storage.resolveHistoricalAttachmentFile("thread-1-pdf.pdf");
      assert.equal(resolvedByDiskName.name, "白皮书.pdf");
      assert.equal(resolvedByDiskName.mimeType, "application/pdf");
      const resolvedByStem = await storage.resolveHistoricalAttachmentFile("thread-1-aaa-md");
      assert.equal(resolvedByStem.name, "架构方案.md");
      assert.equal(resolvedByStem.mimeType, "text/markdown; charset=utf-8");

      await assert.rejects(
        () => storage.resolveHistoricalAttachmentFile("../outside-secret.png"),
        (err: unknown) => err instanceof SidecarError && err.status === 400,
      );
      await assert.rejects(
        () => storage.resolveHistoricalAttachmentFile("escape-link.png"),
        (err: unknown) =>
          err instanceof SidecarError && err.code === "not_found" && err.status === 404,
      );
      await assert.rejects(
        () => storage.resolveHistoricalAttachmentFile("nested-dir.png"),
        (err: unknown) =>
          err instanceof SidecarError && err.code === "not_found" && err.status === 404,
      );
      await assert.rejects(
        () => storage.resolveHistoricalAttachmentFile("thread-1-self-lib"),
        (err: unknown) =>
          err instanceof SidecarError && err.code === "not_found" && err.status === 404,
      );
      await assert.rejects(
        () => storage.resolveHistoricalAttachmentFile("does-not-exist"),
        (err: unknown) =>
          err instanceof SidecarError && err.code === "not_found" && err.status === 404,
      );

      const imported = await storage.importHistoricalAttachments({
        attachmentIds: ["thread-1-aaa-md", "thread-1-bbb", "thread-1-pdf", "missing-id"],
        folder: "imported",
      });
      assert.equal(imported.imported.length, 3);
      assert.deepEqual(
        imported.imported.map((entry) => entry.path).sort(),
        ["imported/screenshot.png", "imported/架构方案.md", "imported/白皮书.pdf"].sort(),
      );
      assert.equal(imported.skipped.length, 1);
      assert.equal(imported.skipped[0]!.attachmentId, "missing-id");

      const mdPreview = await storage.readFilePreview("imported/架构方案.md");
      assert.equal(mdPreview.content, "# 架构方案\n本地索引");
      const pngPreview = await storage.readFilePreview("imported/screenshot.png");
      assert.equal(pngPreview.previewableAsText, false);
      assert.equal(pngPreview.mediaType, "image");
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});

describe("HindsightLibraryEngine helpers, config, sync, rebuild, polling & search", () => {
  test("validates readConfig WORKBENCH_LIBRARY_KB_ID and helper utilities", () => {
    const cfgDefault = readConfig({ HOME: "/home/alice" });
    assert.equal(cfgDefault.libraryDir, "/home/alice/.config/t3code-workbench/library");
    assert.equal(cfgDefault.libraryKnowledgeBankId, DEFAULT_LIBRARY_KNOWLEDGE_BANK_ID);

    const cfgOverride = readConfig({
      HOME: "/home/alice",
      WORKBENCH_LIBRARY_DIR: "/data/my-lib/",
      WORKBENCH_LIBRARY_KB_ID: "custom-kb-1",
    });
    assert.equal(cfgOverride.libraryDir, "/data/my-lib");
    assert.equal(cfgOverride.libraryKnowledgeBankId, "custom-kb-1");

    assert.throws(
      () => readConfig({ HOME: "/home/alice", WORKBENCH_LIBRARY_KB_ID: "_reserved" }),
      (err: unknown) => err instanceof SidecarError && err.code === "invalid_config",
    );

    const id1 = libraryDocumentIdForPath("a/b/demo.pdf");
    const id2 = libraryDocumentIdForPath("a/b/demo.pdf");
    assert.equal(id1, id2);
    assert.match(id1, /^lib-[0-9a-f]{32}$/u);

    assert.deepEqual(libraryFolderTagsForPath("a/b/demo.pdf"), ["folder:a", "folder:a/b"]);
    assert.deepEqual(libraryFolderTagsForPath("root.md"), ["folder:__root__"]);

    const located = findSnippetLineRange(
      "# 标题\n\n## 部署流程\n执行构建命令\n推送静态产物\n",
      "执行构建命令\n推送静态产物",
    );
    assert.equal(located.startLine, 4);
    assert.equal(located.endLine, 5);
    assert.equal(located.heading, "部署流程");
  });

  test("syncs text + multimodal files, verifies multipart request JSON, polls async ops, handles incremental/delete/rebuild & filtered search", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "workbench-lib-kb-"));
    const mockKb = await startMockHindsightKbServer();
    try {
      mockKb.setFileIngestPollsBeforeReady(2);
      const storage = new LibraryStorage({ libraryDir: path.join(tmp, "library") });
      const hindsight = new HindsightClient({ apiUrl: mockKb.baseUrl, homeDir: tmp });
      const engine = new HindsightLibraryEngine({
        storage,
        hindsight,
        pollIntervalMs: 50,
        waitOperationsTimeoutMs: 5_000,
      });

      // 1. Initial empty status auto-creates bank on 404
      const emptyStatus = await engine.getStatus();
      assert.equal(emptyStatus.engine, "hindsight_kb");
      assert.equal(emptyStatus.bankId, "workbench-library");
      assert.equal(emptyStatus.available, true);
      assert.equal(emptyStatus.errorCode, null);
      assert.equal(emptyStatus.index.state, "empty");
      assert.ok(mockKb.banks.has("workbench-library"));

      // 2. Add text + PDF + PNG + MP4 across folders
      await storage.saveTextFile({
        fileName: "guide.md",
        folder: "docs/backend",
        content: "# 后端指南\n\n## 鉴权\n使用本地会话 Cookie 校验。\n",
      });
      await storage.saveUploadedStream({
        request: makeFakeStreamRequest([Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0x31])]),
        rawFileName: "spec.pdf",
        folder: "docs/backend",
      });
      await storage.saveUploadedStream({
        request: makeFakeStreamRequest([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x32])]),
        rawFileName: "arch.png",
        folder: "assets",
      });
      await storage.saveUploadedStream({
        request: makeFakeStreamRequest([
          Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]),
        ]),
        rawFileName: "demo.mp4",
        folder: "media",
      });

      // 3. Trigger index with wait=true (polls pending operations until ready)
      const outcome = await engine.triggerIndex({ wait: true });
      assert.equal(outcome.started, true);
      assert.equal(outcome.waited, true);

      // Verify text ingest used /ingest with hierarchical folder tags
      assert.equal(mockKb.textIngestCalls.length, 1);
      const textItems = mockKb.textIngestCalls[0]!.body.items as Array<{
        document_id: string;
        filename: string;
        tags: string[];
      }>;
      assert.equal(textItems.length, 1);
      assert.equal(textItems[0]!.filename, "docs/backend/guide.md");
      assert.equal(textItems[0]!.document_id, libraryDocumentIdForPath("docs/backend/guide.md"));
      assert.deepEqual(textItems[0]!.tags, ["folder:docs", "folder:docs/backend"]);

      // Verify multimodal files/ingest multipart contract: filename preserves relPath, MIME accurate, request JSON strictly { files: [{ document_id, tags }] }
      assert.equal(mockKb.fileIngestCalls.length, 3);
      const pdfCall = mockKb.fileIngestCalls.find((c) => c.filename === "docs/backend/spec.pdf");
      assert.ok(pdfCall);
      assert.equal(pdfCall.contentType, "application/pdf");
      assert.deepEqual(pdfCall.requestJson, {
        files: [
          {
            document_id: libraryDocumentIdForPath("docs/backend/spec.pdf"),
            tags: ["folder:docs", "folder:docs/backend"],
          },
        ],
      });
      const mp4Call = mockKb.fileIngestCalls.find((c) => c.filename === "media/demo.mp4");
      assert.ok(mp4Call);
      assert.equal(mp4Call.contentType, "video/mp4");
      assert.deepEqual(mp4Call.requestJson, {
        files: [
          {
            document_id: libraryDocumentIdForPath("media/demo.mp4"),
            tags: ["folder:media"],
          },
        ],
      });

      const readyStatus = await engine.getStatus();
      assert.equal(readyStatus.index.state, "ready");
      assert.equal(readyStatus.index.indexedFiles, 4);
      assert.equal(readyStatus.index.pendingFiles, 0);
      assert.equal(readyStatus.index.failedFiles, 0);
      assert.equal(readyStatus.index.totalFiles, 4);
      assert.deepEqual(readyStatus.index.documentsByMediaType, {
        text: 1,
        document: 1,
        image: 1,
        video: 1,
      });

      // 4. Incremental sync skips unchanged files
      await engine.triggerIndex({ wait: true });
      assert.equal(mockKb.textIngestCalls.length, 1);
      assert.equal(mockKb.fileIngestCalls.length, 3);

      // 5. Delete local file -> incremental sync removes remote document
      await storage.deleteFile("assets/arch.png");
      await engine.triggerIndex({ wait: true });
      assert.ok(
        mockKb.deleteCalls.some(
          (d) => d.documentId === libraryDocumentIdForPath("assets/arch.png"),
        ),
      );
      assert.equal(mockKb.docsByBank.get("workbench-library")?.size, 3);

      // 6. Search filtered by folder and mediaTypes
      const folderSearch = await engine.search({
        query: "鉴权",
        folder: "docs",
      });
      assert.equal(folderSearch.hits.length, 2);
      const lastFolderReq = mockKb.searchCalls.at(-1)!.body;
      assert.deepEqual(lastFolderReq.tags, ["folder:docs"]);
      assert.equal(lastFolderReq.tags_match, "all_strict");
      assert.equal(lastFolderReq.enable_reranking, true);

      const textHit = folderSearch.hits.find((h) => h.path === "docs/backend/guide.md");
      assert.ok(textHit);
      assert.equal(textHit.mediaType, "text");
      assert.equal(textHit.hasPassageMedia, false);
      assert.equal(textHit.startLine, 1);

      const pdfHit = folderSearch.hits.find((h) => h.path === "docs/backend/spec.pdf");
      assert.ok(pdfHit);
      assert.equal(pdfHit.mediaType, "document");
      assert.equal(pdfHit.page, 3);
      assert.equal(pdfHit.hasPassageMedia, true);
      const decodedPdfMention = decodeLibraryMentionItemId(pdfHit.mentionItemId);
      assert.equal(decodedPdfMention.kind, "passage");
      if (decodedPdfMention.kind === "passage") {
        assert.equal(decodedPdfMention.path, "docs/backend/spec.pdf");
        assert.equal(decodedPdfMention.page, 3);
      }

      const videoSearch = await engine.search({
        query: "演示视频",
        mediaTypes: ["video"],
      });
      assert.equal(videoSearch.hits.length, 1);
      assert.equal(videoSearch.hits[0]!.path, "media/demo.mp4");
      assert.equal(videoSearch.hits[0]!.startMs, 12_000);
      assert.equal(videoSearch.hits[0]!.endMs, 25_000);
      assert.deepEqual(mockKb.searchCalls.at(-1)!.body.media_types, ["video"]);

      // 7. Rebuild deletes all existing remote docs and re-ingests everything
      const deletesBeforeRebuild = mockKb.deleteCalls.length;
      const textIngestsBeforeRebuild = mockKb.textIngestCalls.length;
      const fileIngestsBeforeRebuild = mockKb.fileIngestCalls.length;
      await engine.triggerIndex({ rebuild: true, wait: true });
      assert.equal(mockKb.deleteCalls.length - deletesBeforeRebuild, 3);
      assert.equal(mockKb.textIngestCalls.length - textIngestsBeforeRebuild, 1);
      assert.equal(mockKb.fileIngestCalls.length - fileIngestsBeforeRebuild, 2);

      engine.dispose();
    } finally {
      await mockKb.close();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("coalesces rapid triggerIndex calls and reports hindsight_kb_unavailable when Hindsight is unreachable", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "workbench-lib-coalesce-"));
    const mockKb = await startMockHindsightKbServer();
    try {
      const storage = new LibraryStorage({ libraryDir: path.join(tmp, "library") });
      await storage.saveTextFile({ fileName: "a.md", content: "# Hello" });

      const firstEntered = deferred<void>();
      const firstGate = deferred<void>();
      let ingestCount = 0;
      mockKb.setOnTextIngestHook(async () => {
        ingestCount += 1;
        if (ingestCount === 1) {
          firstEntered.resolve();
          await firstGate.promise;
        }
      });

      const hindsight = new HindsightClient({ apiUrl: mockKb.baseUrl, homeDir: tmp });
      const engine = new HindsightLibraryEngine({ storage, hindsight });

      void engine.triggerIndex();
      await firstEntered.promise;

      const statusDuring = await engine.getStatus();
      assert.equal(statusDuring.index.state, "indexing");
      assert.equal(statusDuring.index.indexing, true);

      void engine.triggerIndex();
      void engine.triggerIndex();
      const followUp = engine.triggerIndex({ rebuild: true, wait: true });

      const statusQueued = await engine.getStatus();
      assert.equal(statusQueued.index.queued, true);

      firstGate.resolve();
      await followUp;

      // Coalesced into initial run + 1 follow-up rebuild
      assert.equal(mockKb.textIngestCalls.length, 2);
      engine.dispose();

      // Unreachable Hindsight reports hindsight_kb_unavailable
      const offlineClient = new HindsightClient({
        apiUrl: "http://127.0.0.1:1",
        homeDir: tmp,
        fetchImpl: async () => {
          throw new Error("ECONNREFUSED");
        },
      });
      const offlineEngine = new HindsightLibraryEngine({ storage, hindsight: offlineClient });
      const offlineStatus = await offlineEngine.getStatus();
      assert.equal(offlineStatus.engine, "hindsight_kb");
      assert.equal(offlineStatus.available, false);
      assert.equal(offlineStatus.errorCode, "hindsight_kb_unavailable");
      assert.equal(offlineStatus.index.state, "unavailable");
      offlineEngine.dispose();
    } finally {
      await mockKb.close();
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

      await fs.writeFile(path.join(spawnInputs[0]!.outDir, "intro.md"), "# Intro", "utf8");
      await fs.writeFile(path.join(spawnInputs[0]!.outDir, "api.md"), "# API", "utf8");

      const jobsDuring = await crawlService.listJobs();
      const active = jobsDuring.find((j) => j.jobId === crawlRes.job.jobId);
      assert.equal(active?.status, "running");
      assert.equal(active?.savedCount, 2);

      const cancelled = await crawlService.cancelJob(crawlRes.job.jobId);
      assert.equal(cancelled.cancelled, true);
      assert.equal(cancelled.dismissed, false);
      assert.equal(cancelled.job.status, "cancelled");
      assert.equal(cancelCalls, 1);

      const dismissed = await crawlService.cancelJob(crawlRes.job.jobId);
      assert.equal(dismissed.cancelled, false);
      assert.equal(dismissed.dismissed, true);
      const jobsAfterDismiss = await crawlService.listJobs();
      assert.equal(
        jobsAfterDismiss.some((j) => j.jobId === crawlRes.job.jobId),
        false,
      );

      await secondIndexTriggered.promise;
      assert.equal(indexTriggers, 2);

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

      const beforeInvalidCount = spawnInputs.length;
      for (const bad of [
        { browser: "chrome" as never },
        { concurrency: 0 },
        { concurrency: 17 },
        { concurrency: 2.5 },
        { includePaths: ["[unclosed"] },
        { excludePaths: ["(bad"] },
        { includePaths: Array.from({ length: 21 }, (_, idx) => `^/p${String(idx)}/`) },
        { includePaths: ["a".repeat(257)] },
      ]) {
        await assert.rejects(
          () => crawlService.start({ url: "https://docs.example.com/", mode: "crawl", ...bad }),
          (err: unknown) => err instanceof SidecarError && err.status === 400,
        );
      }
      assert.equal(spawnInputs.length, beforeInvalidCount);

      crawlService.dispose();
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});

describe("LibraryMentionService text & multimodal expansion", () => {
  test("expands text snippets, caps full text files, expands multimodal files/passages with absPath & metadata, and fails closed on missing files", async () => {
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
      await storage.saveUploadedStream({
        request: makeFakeStreamRequest([Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0x01])]),
        rawFileName: "report.pdf",
        folder: "docs",
      });
      await storage.saveUploadedStream({
        request: makeFakeStreamRequest([
          Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]),
        ]),
        rawFileName: "walkthrough.mp4",
        folder: "media",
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
      const pdfFileId = encodeLibraryMentionItemId({
        kind: "file",
        path: "docs/report.pdf",
      });
      const pdfPassageId = encodeLibraryMentionItemId({
        kind: "passage",
        path: "docs/report.pdf",
        mediaType: "document",
        documentId: libraryDocumentIdForPath("docs/report.pdf"),
        passageIndex: 2,
        page: 3,
        snippet: "第 3 页给出了核心架构图。",
      });
      const videoPassageId = encodeLibraryMentionItemId({
        kind: "passage",
        path: "media/walkthrough.mp4",
        mediaType: "video",
        documentId: libraryDocumentIdForPath("media/walkthrough.mp4"),
        passageIndex: 1,
        startMs: 12_000,
        endMs: 25_000,
        snippet: "演示如何配置知识库同步。",
      });

      const blocks = await service.expandMentions([
        { sourceId: "library", itemId: snippetId },
        { sourceId: "library", itemId: fileId },
        { sourceId: "library", itemId: pdfFileId },
        { sourceId: "library", itemId: pdfPassageId },
        { sourceId: "library", itemId: videoPassageId },
      ]);
      assert.equal(blocks.length, 5);

      assert.equal(blocks[0]!.sourceId, "library");
      assert.equal(blocks[0]!.delivery, "attachment");
      assert.equal(blocks[0]!.filename, "library-guide.md");
      assert.equal(blocks[0]!.title, "guide.md · 核心章节");
      assert.match(blocks[0]!.text, /# 本地资料 · guide\.md/u);
      assert.match(blocks[0]!.text, /- 路径：docs\/guide\.md/u);
      assert.match(blocks[0]!.text, /- 本地绝对路径：/u);
      assert.match(blocks[0]!.text, /- 章节：核心章节/u);
      assert.match(blocks[0]!.text, /- 行号：L3-L8/u);
      assert.match(blocks[0]!.text, /Line 3\nLine 4\nLine 5\nLine 6\nLine 7\nLine 8/u);

      assert.equal(blocks[1]!.filename, "library-huge.txt.md");
      assert.match(blocks[1]!.text, /48,000 字符上限截断/u);
      assert.ok(blocks[1]!.text.length < LIBRARY_MENTION_MAX_FILE_CHARS + 500);

      assert.equal(blocks[2]!.title, "report.pdf");
      assert.match(blocks[2]!.text, /- 本地绝对路径：.*docs\/report\.pdf/u);
      assert.match(blocks[2]!.text, /- 媒体类型：document \(application\/pdf\)/u);
      assert.match(blocks[2]!.text, /read_file/u);

      assert.equal(blocks[3]!.title, "report.pdf · 第 3 页");
      assert.match(blocks[3]!.text, /- 页码：第 3 页/u);
      assert.match(blocks[3]!.text, /第 3 页给出了核心架构图/u);

      assert.equal(blocks[4]!.title, "walkthrough.mp4 · 00:12–00:25");
      assert.match(blocks[4]!.text, /- 媒体类型：video \(video\/mp4\)/u);
      assert.match(blocks[4]!.text, /- 时间段：00:12–00:25/u);
      assert.match(blocks[4]!.text, /演示如何配置知识库同步/u);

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

describe("End-to-end HTTP routes via createServer (Hindsight KB + multimodal)", () => {
  test("exercises all /api/workbench/library/* endpoints including /raw Range 206, /passage-media, multimodal search & mentions", async () => {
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
    await fs.writeFile(
      path.join(t3StateDir, "attachments", "t1-22222222-2222-2222-2222-222222222222.png"),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    );
    await fs.writeFile(
      path.join(t3StateDir, "attachments", "library-self-context.md"),
      "# 本地资料 · 自动附带上下文",
      "utf8",
    );

    const mockKb = await startMockHindsightKbServer();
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
    const hindsight = new HindsightClient({ apiUrl: mockKb.baseUrl, homeDir: tmp });
    const runner = new HindsightLibraryEngine({
      storage,
      hindsight,
      pollIntervalMs: 50,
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
    const baseUrl = `http://127.0.0.1:${String(address.port)}`;
    const cookieHeaders = { cookie: "t3_session=ok", origin: baseUrl };

    try {
      // 1. Initial empty status has Hindsight KB fields and zero legacy zvec fields
      const statusEmptyRes = await fetch(
        `${baseUrl}/api/workbench/library/status?environmentId=env-local`,
        { headers: cookieHeaders },
      );
      assert.equal(statusEmptyRes.status, 200);
      const statusEmpty = (await statusEmptyRes.json()) as Record<string, unknown>;
      assert.equal(statusEmpty.engine, "hindsight_kb");
      assert.equal(statusEmpty.bankId, "workbench-library");
      assert.equal(statusEmpty.available, true);
      assert.equal(statusEmpty.errorCode, null);
      assert.equal("availableModels" in statusEmpty, false);
      assert.equal("embeddingModel" in statusEmpty, false);
      assert.equal("zgExecutable" in statusEmpty, false);
      assert.equal("zgVersion" in statusEmpty, false);
      const idx = statusEmpty.index as Record<string, unknown>;
      assert.equal(idx.state, "empty");
      assert.equal("ftsInfo" in idx, false);

      // 2. Reject wrong environmentId (remote machine)
      const remoteRes = await fetch(
        `${baseUrl}/api/workbench/library/status?environmentId=env-remote`,
        { headers: cookieHeaders },
      );
      assert.equal(remoteRes.status, 400);

      // 3. Create folder
      const mkdirRes = await fetch(`${baseUrl}/api/workbench/library/folders`, {
        method: "POST",
        headers: { ...cookieHeaders, "content-type": "application/json" },
        body: JSON.stringify({ environmentId: "env-local", path: "docs" }),
      });
      assert.equal(mkdirRes.status, 200);

      // 4. Upload enforces strict application/octet-stream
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

      // 5. Upload text (.md), PDF (.pdf), image (.png), video (.mp4)
      const deployDoc = [
        "# T3 工作台部署与发布指南",
        "",
        "## 前端发布流程",
        "前端打包产物位于 apps/web/dist",
        "  rsync -a --delete apps/web/dist/ /target/",
      ].join("\n");
      const uploadMdRes = await fetch(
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
      assert.equal(uploadMdRes.status, 200);
      const uploadedMd = (await uploadMdRes.json()) as {
        ok: boolean;
        file: { path: string; mediaType: string };
      };
      assert.equal(uploadedMd.file.path, "docs/deploy.md");
      assert.equal(uploadedMd.file.mediaType, "text");

      const pdfBytes = Buffer.from("%PDF-1.7\n0123456789", "utf8");
      const uploadPdfRes = await fetch(
        `${baseUrl}/api/workbench/library/upload?environmentId=env-local&folder=docs`,
        {
          method: "POST",
          headers: {
            ...cookieHeaders,
            "content-type": "application/octet-stream",
            "x-workbench-filename": "manual.pdf",
          },
          body: pdfBytes,
        },
      );
      assert.equal(uploadPdfRes.status, 200);

      const videoBytes = Buffer.from("0123456789ABCDEF", "utf8");
      const uploadMp4Res = await fetch(
        `${baseUrl}/api/workbench/library/upload?environmentId=env-local&folder=media`,
        {
          method: "POST",
          headers: {
            ...cookieHeaders,
            "content-type": "application/octet-stream",
            "x-workbench-filename": "demo.mp4",
          },
          body: videoBytes,
        },
      );
      assert.equal(uploadMp4Res.status, 200);

      // 6. Tree & file preview (text vs non-text)
      const treeRes = await fetch(
        `${baseUrl}/api/workbench/library/tree?environmentId=env-local&folder=docs`,
        { headers: cookieHeaders },
      );
      assert.equal(treeRes.status, 200);
      const tree = (await treeRes.json()) as {
        files: Array<{ path: string; mediaType: string; mimeType: string }>;
      };
      assert.deepEqual(tree.files.map((f) => f.path).sort(), ["docs/deploy.md", "docs/manual.pdf"]);
      assert.equal(tree.files.find((f) => f.path === "docs/manual.pdf")?.mediaType, "document");

      const previewTextRes = await fetch(
        `${baseUrl}/api/workbench/library/file?environmentId=env-local&path=${encodeURIComponent("docs/deploy.md")}&maxChars=2000`,
        { headers: cookieHeaders },
      );
      assert.equal(previewTextRes.status, 200);
      const previewText = (await previewTextRes.json()) as {
        ok: boolean;
        previewableAsText: boolean;
        mediaType: string;
        content: string;
      };
      assert.equal(previewText.previewableAsText, true);
      assert.equal(previewText.mediaType, "text");
      assert.match(previewText.content, /前端发布流程/u);

      const previewPdfRes = await fetch(
        `${baseUrl}/api/workbench/library/file?environmentId=env-local&path=${encodeURIComponent("docs/manual.pdf")}`,
        { headers: cookieHeaders },
      );
      assert.equal(previewPdfRes.status, 200);
      const previewPdf = (await previewPdfRes.json()) as {
        ok: boolean;
        previewableAsText: boolean;
        mediaType: string;
        mimeType: string;
        content: string;
      };
      assert.equal(previewPdf.previewableAsText, false);
      assert.equal(previewPdf.mediaType, "document");
      assert.equal(previewPdf.mimeType, "application/pdf");
      assert.equal(previewPdf.content, "");

      // 6b. GET /raw full + Range: bytes=0-3 -> 206 Partial Content + 416 + traversal 400
      const rawFullRes = await fetch(
        `${baseUrl}/api/workbench/library/raw?environmentId=env-local&path=${encodeURIComponent("media/demo.mp4")}`,
        { headers: { cookie: "t3_session=ok" } },
      );
      assert.equal(rawFullRes.status, 200);
      assert.equal(rawFullRes.headers.get("content-type"), "video/mp4");
      assert.equal(rawFullRes.headers.get("accept-ranges"), "bytes");
      assert.equal(
        Buffer.from(await rawFullRes.arrayBuffer()).toString("utf8"),
        "0123456789ABCDEF",
      );

      const rawRangeRes = await fetch(
        `${baseUrl}/api/workbench/library/raw?environmentId=env-local&path=${encodeURIComponent("media/demo.mp4")}`,
        { headers: { cookie: "t3_session=ok", range: "bytes=0-3" } },
      );
      assert.equal(rawRangeRes.status, 206);
      assert.equal(rawRangeRes.headers.get("content-type"), "video/mp4");
      assert.equal(rawRangeRes.headers.get("accept-ranges"), "bytes");
      assert.equal(rawRangeRes.headers.get("content-range"), "bytes 0-3/16");
      assert.equal(rawRangeRes.headers.get("content-length"), "4");
      assert.equal(Buffer.from(await rawRangeRes.arrayBuffer()).toString("utf8"), "0123");

      const rawBadRangeRes = await fetch(
        `${baseUrl}/api/workbench/library/raw?environmentId=env-local&path=${encodeURIComponent("media/demo.mp4")}`,
        { headers: { cookie: "t3_session=ok", range: "bytes=999-1000" } },
      );
      assert.equal(rawBadRangeRes.status, 416);

      const rawTraversalRes = await fetch(
        `${baseUrl}/api/workbench/library/raw?environmentId=env-local&path=${encodeURIComponent("../secret.txt")}`,
        { headers: { cookie: "t3_session=ok" } },
      );
      assert.equal(rawTraversalRes.status, 400);

      // 7. Reindex with rebuild + wait
      const reindexRes = await fetch(`${baseUrl}/api/workbench/library/reindex`, {
        method: "POST",
        headers: { ...cookieHeaders, "content-type": "application/json" },
        body: JSON.stringify({
          environmentId: "env-local",
          rebuild: true,
          wait: true,
        }),
      });
      assert.equal(reindexRes.status, 200);
      const reindexBody = (await reindexRes.json()) as {
        ok: boolean;
        waited: boolean;
        index: { state: string; indexedFiles: number; totalFiles: number };
        status: { engine: string; bankId: string };
      };
      assert.equal(reindexBody.ok, true);
      assert.equal(reindexBody.waited, true);
      assert.equal(reindexBody.status.engine, "hindsight_kb");
      assert.equal(reindexBody.index.state, "ready");
      assert.equal(reindexBody.index.indexedFiles, 3);

      // 8. Search with folder & mediaTypes filter
      const searchRes = await fetch(`${baseUrl}/api/workbench/library/search`, {
        method: "POST",
        headers: { ...cookieHeaders, "content-type": "application/json" },
        body: JSON.stringify({
          environmentId: "env-local",
          query: "前端发布",
          folder: "docs",
          mediaTypes: ["text", "document"],
          limit: 5,
        }),
      });
      assert.equal(searchRes.status, 200);
      const searchBody = (await searchRes.json()) as {
        budget: string;
        hits: Array<{
          path: string;
          mediaType: string;
          documentId: string;
          passageIndex: number;
          page: number | null;
          hasPassageMedia: boolean;
          mentionItemId: string;
        }>;
      };
      assert.equal(searchBody.budget, "mid");
      assert.equal(searchBody.hits.length, 2);
      const textHit = searchBody.hits.find((h) => h.path === "docs/deploy.md")!;
      const pdfHit = searchBody.hits.find((h) => h.path === "docs/manual.pdf")!;
      assert.equal(pdfHit.mediaType, "document");
      assert.equal(pdfHit.page, 3);
      assert.equal(pdfHit.hasPassageMedia, true);

      // 8a. Search with explicit budget ("high") and reject invalid budget
      const highBudgetRes = await fetch(`${baseUrl}/api/workbench/library/search`, {
        method: "POST",
        headers: { ...cookieHeaders, "content-type": "application/json" },
        body: JSON.stringify({
          environmentId: "env-local",
          query: "前端发布",
          budget: "high",
          limit: 5,
        }),
      });
      assert.equal(highBudgetRes.status, 200);
      const highBudgetBody = (await highBudgetRes.json()) as { budget: string };
      assert.equal(highBudgetBody.budget, "high");
      const lastSearchCall = mockKb.searchCalls.at(-1);
      assert.equal(lastSearchCall?.body.budget, "high");

      const invalidBudgetRes = await fetch(`${baseUrl}/api/workbench/library/search`, {
        method: "POST",
        headers: { ...cookieHeaders, "content-type": "application/json" },
        body: JSON.stringify({
          environmentId: "env-local",
          query: "前端发布",
          budget: "extreme",
        }),
      });
      assert.equal(invalidBudgetRes.status, 400);

      // 8b. GET /passage-media proxies binary passage media + Content-Type
      const passageMediaRes = await fetch(
        `${baseUrl}/api/workbench/library/passage-media?environmentId=env-local&documentId=${encodeURIComponent(pdfHit.documentId)}&index=${String(pdfHit.passageIndex)}`,
        { headers: { cookie: "t3_session=ok" } },
      );
      assert.equal(passageMediaRes.status, 200);
      assert.equal(passageMediaRes.headers.get("content-type"), "image/png");
      const mediaBuf = Buffer.from(await passageMediaRes.arrayBuffer());
      assert.equal(mediaBuf[0], 0x89);
      assert.equal(mediaBuf[1], 0x50);

      // 9. Expand text + multimodal mentions via /api/workbench/mentions/expand
      const mentionRes = await fetch(`${baseUrl}/api/workbench/mentions/expand`, {
        method: "POST",
        headers: { ...cookieHeaders, "content-type": "application/json" },
        body: JSON.stringify({
          environmentId: "env-local",
          mentions: [
            { sourceId: "library", itemId: textHit.mentionItemId },
            { sourceId: "library", itemId: pdfHit.mentionItemId },
          ],
        }),
      });
      assert.equal(mentionRes.status, 200);
      const mentionBody = (await mentionRes.json()) as {
        blocks: Array<{ sourceId: string; delivery: string; filename: string; text: string }>;
      };
      assert.equal(mentionBody.blocks.length, 2);
      assert.equal(mentionBody.blocks[0]!.filename, "library-deploy.md");
      assert.match(mentionBody.blocks[0]!.text, /前端打包产物位于/u);
      assert.equal(mentionBody.blocks[1]!.filename, "library-manual.pdf.md");
      assert.match(mentionBody.blocks[1]!.text, /第 3 页/u);
      assert.match(mentionBody.blocks[1]!.text, /read_file/u);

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

      // 11. Historical multimodal attachments list, attachment-raw preview streaming & import
      const attListRes = await fetch(
        `${baseUrl}/api/workbench/library/attachments?environmentId=env-local`,
        { headers: cookieHeaders },
      );
      assert.equal(attListRes.status, 200);
      const attList = (await attListRes.json()) as {
        items: Array<{ attachmentId: string; fileName: string; mediaType: string }>;
      };
      assert.equal(attList.items.length, 2);
      assert.equal(
        attList.items.some((item) => item.fileName === "library-self-context.md"),
        false,
      );
      const pngItem = attList.items.find((item) => item.mediaType === "image")!;
      const mdItem = attList.items.find((item) => item.mediaType === "text")!;
      assert.ok(pngItem);
      assert.ok(mdItem);

      // 11b. GET & HEAD /attachment-raw (image, text, Range 206, 416, security guards)
      const attRawPngRes = await fetch(
        `${baseUrl}/api/workbench/library/attachment-raw?environmentId=env-local&attachmentId=${encodeURIComponent(pngItem.attachmentId)}`,
        { headers: { cookie: "t3_session=ok" } },
      );
      assert.equal(attRawPngRes.status, 200);
      assert.equal(attRawPngRes.headers.get("content-type"), "image/png");
      assert.equal(attRawPngRes.headers.get("accept-ranges"), "bytes");
      assert.equal(attRawPngRes.headers.get("cache-control"), "private, max-age=60");
      assert.equal(attRawPngRes.headers.get("x-content-type-options"), "nosniff");
      assert.deepEqual(
        Buffer.from(await attRawPngRes.arrayBuffer()),
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      );

      const attRawMdRes = await fetch(
        `${baseUrl}/api/workbench/library/attachment-raw?environmentId=env-local&attachmentId=${encodeURIComponent(mdItem.attachmentId)}`,
        { headers: { cookie: "t3_session=ok" } },
      );
      assert.equal(attRawMdRes.status, 200);
      assert.equal(attRawMdRes.headers.get("content-type"), "text/markdown; charset=utf-8");
      assert.equal(await attRawMdRes.text(), "# 历史附件\n来自旧对话的笔记");

      const attRawHeadRes = await fetch(
        `${baseUrl}/api/workbench/library/attachment-raw?environmentId=env-local&attachmentId=${encodeURIComponent(pngItem.attachmentId)}&download=1`,
        { method: "HEAD", headers: { cookie: "t3_session=ok" } },
      );
      assert.equal(attRawHeadRes.status, 200);
      assert.equal(attRawHeadRes.headers.get("content-type"), "image/png");
      assert.equal(attRawHeadRes.headers.get("content-length"), "8");
      assert.match(attRawHeadRes.headers.get("content-disposition") ?? "", /^attachment;/u);
      assert.equal((await attRawHeadRes.arrayBuffer()).byteLength, 0);

      const attRawRangeRes = await fetch(
        `${baseUrl}/api/workbench/library/attachment-raw?environmentId=env-local&attachmentId=${encodeURIComponent(pngItem.attachmentId)}`,
        { headers: { cookie: "t3_session=ok", range: "bytes=0-3" } },
      );
      assert.equal(attRawRangeRes.status, 206);
      assert.equal(attRawRangeRes.headers.get("content-type"), "image/png");
      assert.equal(attRawRangeRes.headers.get("content-range"), "bytes 0-3/8");
      assert.equal(attRawRangeRes.headers.get("content-length"), "4");
      assert.deepEqual(
        Buffer.from(await attRawRangeRes.arrayBuffer()),
        Buffer.from([0x89, 0x50, 0x4e, 0x47]),
      );

      const attRawBadRangeRes = await fetch(
        `${baseUrl}/api/workbench/library/attachment-raw?environmentId=env-local&attachmentId=${encodeURIComponent(pngItem.attachmentId)}`,
        { headers: { cookie: "t3_session=ok", range: "bytes=999-1000" } },
      );
      assert.equal(attRawBadRangeRes.status, 416);

      const attRawTraversalRes = await fetch(
        `${baseUrl}/api/workbench/library/attachment-raw?environmentId=env-local&attachmentId=${encodeURIComponent("../secret.png")}`,
        { headers: { cookie: "t3_session=ok" } },
      );
      assert.equal(attRawTraversalRes.status, 400);

      const attRawMissingRes = await fetch(
        `${baseUrl}/api/workbench/library/attachment-raw?environmentId=env-local&attachmentId=missing-attachment`,
        { headers: { cookie: "t3_session=ok" } },
      );
      assert.equal(attRawMissingRes.status, 404);

      const attRawSelfFilteredRes = await fetch(
        `${baseUrl}/api/workbench/library/attachment-raw?environmentId=env-local&attachmentId=${encodeURIComponent("library-self-context.md")}`,
        { headers: { cookie: "t3_session=ok" } },
      );
      assert.equal(attRawSelfFilteredRes.status, 404);

      const attRawUnauthRes = await fetch(
        `${baseUrl}/api/workbench/library/attachment-raw?environmentId=env-local&attachmentId=${encodeURIComponent(pngItem.attachmentId)}`,
      );
      assert.equal(attRawUnauthRes.status, 401);

      const attRawRemoteRes = await fetch(
        `${baseUrl}/api/workbench/library/attachment-raw?environmentId=env-remote&attachmentId=${encodeURIComponent(pngItem.attachmentId)}`,
        { headers: { cookie: "t3_session=ok" } },
      );
      assert.equal(attRawRemoteRes.status, 400);

      const importRes = await fetch(`${baseUrl}/api/workbench/library/import-attachments`, {
        method: "POST",
        headers: { ...cookieHeaders, "content-type": "application/json" },
        body: JSON.stringify({
          environmentId: "env-local",
          attachmentIds: attList.items.map((item) => item.attachmentId),
          folder: "history",
        }),
      });
      assert.equal(importRes.status, 200);
      const importBody = (await importRes.json()) as { imported: Array<{ path: string }> };
      assert.equal(importBody.imported.length, 2);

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
      await mockKb.close();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});
