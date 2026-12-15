import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";

import {
  MAX_ARCHIFY_BLUEPRINT_BYTES,
  MAX_ARCHIFY_HTML_BYTES,
  detectArchifyHtmlContent,
  pairWorkspaceBlueprint,
} from "../archify/detect.ts";
import type { ArchifyBlueprintFormat, ArchifyBlueprintPairing } from "../archify/types.ts";
import {
  resolveWorkspacePath,
  type ArchifyWorkspaceRootsResolver,
} from "../archify/workspaceRoots.ts";
import { SidecarError } from "../errors.ts";
import { isRecord, readJsonBody, readString, sendJson } from "../util.ts";
import {
  type LibraryClipConflictStrategy,
  type LibraryClipService,
  type LibraryClipSource,
} from "./clipService.ts";
import type { LibraryClipTokenStore } from "./clipToken.ts";
import {
  type LibraryCrawlService,
  validateCrawlBooleanOption,
  validateCrawlBrowserMode,
  validateCrawlConcurrency,
  validateCrawlPathPatterns,
} from "./crawlService.ts";
import type { LibraryClipMode } from "./firecrawlHtml.ts";
import type { LibraryIndexEngine } from "./hindsightLibraryEngine.ts";
import type { LibraryMentionService } from "./mentions.ts";
import { type LibraryStorage, getLibraryMediaCategory, getLibraryMimeType } from "./storage.ts";
import {
  LIBRARY_MEDIA_CATEGORIES,
  LIBRARY_SEARCH_BUDGETS,
  type LibraryCrawlJob,
  type LibraryCrawlMode,
  type LibraryEntry,
  type LibraryFilePreview,
  type LibraryMediaCategory,
  type LibrarySearchBudget,
  type LibraryStatusResponse,
} from "./types.ts";
import { buildLibraryClipperUserscript } from "./userscriptTemplate.ts";

function serializeFolderEntry(entry: LibraryEntry) {
  return {
    path: entry.path,
    name: entry.name,
    parentPath: entry.parentPath,
    fileCount: entry.fileCount ?? 0,
    updatedAt: Math.round(entry.mtimeMs),
  };
}

function serializeFileEntry(entry: LibraryEntry) {
  const ext = entry.ext ?? "";
  return {
    path: entry.path,
    name: entry.name,
    folder: entry.parentPath,
    extension: ext,
    mediaType: entry.mediaType ?? getLibraryMediaCategory(ext || entry.name) ?? "text",
    mimeType: entry.mimeType ?? getLibraryMimeType(ext || entry.name),
    sizeBytes: entry.sizeBytes,
    updatedAt: Math.round(entry.mtimeMs),
    ...(entry.archify ? { archify: entry.archify } : {}),
  };
}

function serializeFileFromPreview(preview: LibraryFilePreview) {
  const dir = path.posix.dirname(preview.path);
  return {
    path: preview.path,
    name: preview.name,
    folder: dir === "." ? "" : dir,
    extension: preview.ext,
    mediaType: preview.mediaType,
    mimeType: preview.mimeType,
    sizeBytes: preview.sizeBytes,
    updatedAt: Math.round(preview.mtimeMs),
  };
}

function serializeStatus(status: LibraryStatusResponse, activeCrawlJobs: number) {
  return {
    engine: status.engine,
    bankId: status.bankId,
    available: status.available,
    errorCode: status.available ? null : "hindsight_kb_unavailable",
    errorMessage: status.errorMessage,
    libraryDir: status.libraryDir,
    index: {
      state: status.index.state === "not_indexed" ? "stale" : status.index.state,
      indexedFiles: status.index.indexedFiles,
      pendingFiles: status.index.pendingFiles,
      failedFiles: status.index.failedFiles,
      totalFiles: status.index.totalFiles,
      documentsByMediaType: status.index.documentsByMediaType,
      lastIndexedAt: status.index.lastIndexedAt,
      lastError: status.index.lastError,
    },
    activeCrawlJobs,
  };
}

function safeHostFromUrl(rawUrl: string): string {
  try {
    return new URL(rawUrl).host;
  } catch {
    return rawUrl;
  }
}

function serializeCrawlJob(job: LibraryCrawlJob) {
  const state =
    job.status === "completed" ? "done" : job.status === "failed" ? "error" : job.status;
  return {
    jobId: job.jobId,
    url: job.url,
    host: safeHostFromUrl(job.url),
    mode: job.mode,
    folder: job.folder,
    limit: job.limit,
    maxDepth: job.maxDepth,
    browser: job.browser,
    entireDomain: job.entireDomain,
    includePaths: [...job.includePaths],
    excludePaths: [...job.excludePaths],
    concurrency: job.concurrency,
    ignoreRobots: job.ignoreRobots,
    state,
    savedFiles: job.savedCount,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    error: job.error,
  };
}

function parseTimestampMs(raw: string | null): number | null {
  if (!raw) return null;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

export interface LibraryRouteDeps {
  readonly storage: LibraryStorage;
  readonly runner: LibraryIndexEngine;
  readonly crawl: LibraryCrawlService;
  readonly mentions: LibraryMentionService;
  readonly clip?: LibraryClipService;
  readonly clipToken?: LibraryClipTokenStore;
  readonly archifyWorkspaceRoots?: ArchifyWorkspaceRootsResolver;
}

const MAX_CAPTURE_BODY_BYTES = 5 * 1024 * 1024;
const MAX_ARCHIFY_SAVE_BODY_BYTES = 20 * 1024 * 1024;

async function readBoundedJsonBody(
  request: IncomingMessage,
  maxBytes: number,
  tooLargeMessage = "剪藏提交体积超出 5 MiB 上限。",
): Promise<Readonly<Record<string, unknown>>> {
  const rawLength = request.headers["content-length"];
  if (typeof rawLength === "string" && /^\d+$/u.test(rawLength.trim())) {
    if (Number(rawLength.trim()) > maxBytes) {
      throw new SidecarError("body_too_large", tooLargeMessage, 413);
    }
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    total += buffer.byteLength;
    if (total > maxBytes) {
      throw new SidecarError("body_too_large", tooLargeMessage, 413);
    }
    chunks.push(buffer);
  }
  if (total === 0) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new SidecarError("invalid_json", "Request body must be JSON.", 400);
  }
  if (!isRecord(parsed)) {
    throw new SidecarError("invalid_json", "Request body must be a JSON object.", 400);
  }
  return parsed;
}

function optionalRawBodyString(
  source: Readonly<Record<string, unknown>>,
  key: string,
): string | undefined {
  const raw = source[key];
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string") {
    throw new SidecarError("invalid_request", `"${key}" must be a string.`, 400);
  }
  return raw;
}

export interface LibraryRouteHelpers {
  readonly requireSessionScope: (
    scope: "orchestration:read" | "orchestration:operate",
  ) => Promise<string | null>;
  readonly requireLocalEnv: (environmentId: string) => Promise<void>;
  readonly requireJsonContentType: (request: IncomingMessage) => void;
  readonly resolveTrustedOrigin?: (options: {
    readonly sessionOrigin: string | null;
    readonly requestedOrigin?: string | undefined;
  }) => string;
}

export interface LibraryExternalRouteHelpers {
  readonly requireJsonContentType: (request: IncomingMessage) => void;
}

const CLIPPER_SCRIPT_FILENAME = "t3-library-clipper.user.js";

function parseCaptureMode(rawMode: string | undefined): LibraryClipMode | undefined {
  if (rawMode === undefined) return undefined;
  if (rawMode !== "main" && rawMode !== "full") {
    throw new SidecarError("invalid_request", '"mode" must be "main" or "full".', 400);
  }
  return rawMode;
}

function parseConflictStrategy(
  rawOnConflict: string | undefined,
): LibraryClipConflictStrategy | undefined {
  if (rawOnConflict === undefined) return undefined;
  if (rawOnConflict !== "overwrite" && rawOnConflict !== "save_as_new") {
    throw new SidecarError(
      "invalid_request",
      '"onConflict" must be "overwrite" or "save_as_new".',
      400,
    );
  }
  return rawOnConflict;
}

function requireQueryString(url: URL, key: string): string {
  const value = url.searchParams.get(key) ?? "";
  if (value.trim() === "" || value.length > 512 || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new SidecarError("invalid_request", `"${key}" is required.`, 400);
  }
  return value;
}

function requireBodyString(
  source: Readonly<Record<string, unknown>>,
  key: string,
  maxLength = 2_048,
): string {
  const value = readString(source, key);
  if (value === null || value.length > maxLength) {
    throw new SidecarError("invalid_request", `"${key}" is required.`, 400);
  }
  return value;
}

function optionalBodyString(
  source: Readonly<Record<string, unknown>>,
  key: string,
  maxLength = 2_048,
): string | undefined {
  const raw = source[key];
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string" || raw.length > maxLength) {
    throw new SidecarError("invalid_request", `"${key}" must be a valid string.`, 400);
  }
  return raw;
}

function optionalBodyBoolean(
  source: Readonly<Record<string, unknown>>,
  key: string,
): boolean | undefined {
  const raw = source[key];
  if (raw === undefined) return undefined;
  if (typeof raw !== "boolean") {
    throw new SidecarError("invalid_request", `"${key}" must be a boolean.`, 400);
  }
  return raw;
}

function optionalBodyNumber(
  source: Readonly<Record<string, unknown>>,
  key: string,
): number | undefined {
  const raw = source[key];
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    throw new SidecarError("invalid_request", `"${key}" must be a finite number.`, 400);
  }
  return raw;
}

function requireOctetStreamContentType(request: IncomingMessage): void {
  const header = request.headers["content-type"];
  const mediaType =
    typeof header === "string" ? (header.split(";")[0]?.trim().toLowerCase() ?? "") : "";
  if (mediaType !== "application/octet-stream") {
    throw new SidecarError(
      "unsupported_media_type",
      "Library uploads must use content-type: application/octet-stream.",
      415,
    );
  }
}

function decodeJobId(raw: string): string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    throw new SidecarError("invalid_request", "Invalid crawl jobId.", 400);
  }
  if (decoded.trim() === "" || decoded.length > 128 || /[\u0000-\u001f\u007f/\\]/u.test(decoded)) {
    throw new SidecarError("invalid_request", "Invalid crawl jobId.", 400);
  }
  return decoded;
}

function triggerBackgroundIndex(runner: LibraryIndexEngine): boolean {
  void runner.triggerIndex().catch(() => undefined);
  return true;
}

function parseMediaTypesOption(raw: unknown): readonly LibraryMediaCategory[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) {
    throw new SidecarError("invalid_request", '"mediaTypes" must be an array of strings.', 400);
  }
  const result: LibraryMediaCategory[] = [];
  const seen = new Set<LibraryMediaCategory>();
  for (const item of raw) {
    if (
      typeof item !== "string" ||
      !(LIBRARY_MEDIA_CATEGORIES as readonly string[]).includes(item)
    ) {
      throw new SidecarError(
        "invalid_request",
        '"mediaTypes" items must be one of text, document, image, audio, video.',
        400,
      );
    }
    const category = item as LibraryMediaCategory;
    if (!seen.has(category)) {
      seen.add(category);
      result.push(category);
    }
  }
  return result;
}

function parseSearchBudgetOption(raw: unknown): LibrarySearchBudget | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string" || !(LIBRARY_SEARCH_BUDGETS as readonly string[]).includes(raw)) {
    throw new SidecarError("invalid_request", '"budget" must be one of low, mid, high.', 400);
  }
  return raw as LibrarySearchBudget;
}

function parseSingleByteRange(
  header: string,
  sizeBytes: number,
): { readonly start: number; readonly end: number } | null {
  if (sizeBytes <= 0) return null;
  const trimmed = header.trim();
  const match = /^bytes=(\d*)-(\d*)$/iu.exec(trimmed);
  if (!match) return null;
  const rawStart = match[1] ?? "";
  const rawEnd = match[2] ?? "";
  if (rawStart === "" && rawEnd === "") return null;

  if (rawStart === "") {
    const suffixLength = Number(rawEnd);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) return null;
    const start = Math.max(0, sizeBytes - suffixLength);
    return { start, end: sizeBytes - 1 };
  }

  const start = Number(rawStart);
  if (!Number.isSafeInteger(start) || start < 0 || start >= sizeBytes) return null;
  if (rawEnd === "") {
    return { start, end: sizeBytes - 1 };
  }
  const parsedEnd = Number(rawEnd);
  if (!Number.isSafeInteger(parsedEnd) || parsedEnd < start) return null;
  return { start, end: Math.min(parsedEnd, sizeBytes - 1) };
}

function encodeContentDispositionFileName(name: string): string {
  const asciiFallback = name.replace(/[^\x20-\x7e]/gu, "_").replace(/["\\]/gu, "_");
  return `filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

async function streamFileRange(
  absPath: string,
  response: ServerResponse,
  range?: { readonly start: number; readonly end: number },
): Promise<void> {
  const stream = createReadStream(
    absPath,
    range ? { start: range.start, end: range.end } : undefined,
  );
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (err?: unknown) => {
      if (settled) return;
      settled = true;
      response.off("close", onClose);
      response.off("finish", onFinish);
      response.off("error", onRespError);
      stream.off("error", onStreamError);
      if (err !== undefined) reject(err);
      else resolve();
    };
    const onClose = () => {
      stream.destroy();
      finish();
    };
    const onFinish = () => finish();
    const onRespError = () => {
      stream.destroy();
      finish();
    };
    const onStreamError = (err: Error) => {
      if (!response.headersSent) {
        finish(err);
      } else {
        response.destroy(err);
        finish();
      }
    };
    response.once("close", onClose);
    response.once("finish", onFinish);
    response.once("error", onRespError);
    stream.once("error", onStreamError);
    stream.pipe(response);
  });
}

const SANDBOXED_RAW_MIME_TYPES: ReadonlySet<string> = new Set([
  "text/html",
  "image/svg+xml",
  "application/xml",
  "text/xml",
]);

const SANDBOXED_RAW_EXTENSIONS: ReadonlySet<string> = new Set([".html", ".htm", ".svg", ".xml"]);

export const LIBRARY_RAW_SANDBOX_CSP = "sandbox allow-scripts allow-downloads";

export function shouldSandboxRawResponse(fileInfo: {
  readonly name: string;
  readonly mimeType: string;
}): boolean {
  const baseMime = (fileInfo.mimeType.split(";")[0] ?? "").trim().toLowerCase();
  if (SANDBOXED_RAW_MIME_TYPES.has(baseMime)) return true;
  const ext = path.posix.extname(fileInfo.name.trim()).toLowerCase();
  return SANDBOXED_RAW_EXTENSIONS.has(ext);
}

async function sendRawFileStreamResponse(
  request: IncomingMessage,
  response: ServerResponse,
  fileInfo: {
    readonly absPath: string;
    readonly name: string;
    readonly mediaType: LibraryMediaCategory;
    readonly mimeType: string;
    readonly sizeBytes: number;
  },
  options: {
    readonly download: boolean;
    readonly cacheControl: string;
  },
): Promise<void> {
  const contentType =
    fileInfo.mediaType === "text" && !/charset=/iu.test(fileInfo.mimeType)
      ? `${fileInfo.mimeType}; charset=utf-8`
      : fileInfo.mimeType;

  response.setHeader("content-type", contentType);
  response.setHeader("accept-ranges", "bytes");
  response.setHeader("x-content-type-options", "nosniff");
  response.setHeader("cache-control", options.cacheControl);
  if (shouldSandboxRawResponse(fileInfo)) {
    response.setHeader("content-security-policy", LIBRARY_RAW_SANDBOX_CSP);
  }
  response.setHeader(
    "content-disposition",
    `${options.download ? "attachment" : "inline"}; ${encodeContentDispositionFileName(fileInfo.name)}`,
  );

  const rangeHeader = typeof request.headers.range === "string" ? request.headers.range : null;
  if (rangeHeader) {
    const parsedRange = parseSingleByteRange(rangeHeader, fileInfo.sizeBytes);
    if (!parsedRange) {
      response.statusCode = 416;
      response.setHeader("content-range", `bytes */${String(fileInfo.sizeBytes)}`);
      response.setHeader("content-length", "0");
      response.end();
      return;
    }
    const chunkLength = parsedRange.end - parsedRange.start + 1;
    response.statusCode = 206;
    response.setHeader(
      "content-range",
      `bytes ${String(parsedRange.start)}-${String(parsedRange.end)}/${String(fileInfo.sizeBytes)}`,
    );
    response.setHeader("content-length", String(chunkLength));
    if (request.method === "HEAD") {
      response.end();
      return;
    }
    await streamFileRange(fileInfo.absPath, response, parsedRange);
    return;
  }

  response.statusCode = 200;
  response.setHeader("content-length", String(fileInfo.sizeBytes));
  if (request.method === "HEAD") {
    response.end();
    return;
  }
  await streamFileRange(fileInfo.absPath, response);
}

export async function handleLibraryRoute(
  action: string,
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  deps: LibraryRouteDeps,
  helpers: LibraryRouteHelpers,
): Promise<void> {
  if (action === "status") {
    if (request.method !== "GET") {
      throw new SidecarError("method_not_allowed", "Use GET for library status.", 405);
    }
    await helpers.requireSessionScope("orchestration:read");
    await helpers.requireLocalEnv(requireQueryString(url, "environmentId"));
    const status = await deps.runner.getStatus();
    sendJson(response, 200, serializeStatus(status, deps.crawl.activeJobCount()));
    return;
  }

  if (action === "tree") {
    if (request.method !== "GET") {
      throw new SidecarError("method_not_allowed", "Use GET for library tree.", 405);
    }
    await helpers.requireSessionScope("orchestration:read");
    await helpers.requireLocalEnv(requireQueryString(url, "environmentId"));
    const folder = url.searchParams.get("folder") ?? "";
    sendJson(response, 200, await deps.storage.listRecursiveTree(folder));
    return;
  }

  if (action === "folders") {
    if (request.method === "POST") {
      await helpers.requireSessionScope("orchestration:operate");
      helpers.requireJsonContentType(request);
      const body = await readJsonBody(request);
      await helpers.requireLocalEnv(requireBodyString(body, "environmentId", 512));
      const folderPath = requireBodyString(body, "path", 512);
      const folder = await deps.storage.createFolder(folderPath);
      sendJson(response, 200, { ok: true, folder: serializeFolderEntry(folder) });
      return;
    }
    if (request.method === "DELETE") {
      await helpers.requireSessionScope("orchestration:operate");
      await helpers.requireLocalEnv(requireQueryString(url, "environmentId"));
      const folderPath = url.searchParams.get("path") ?? "";
      const deleted = await deps.storage.deleteFolder(folderPath);
      const indexingTriggered = triggerBackgroundIndex(deps.runner);
      sendJson(response, 200, {
        ok: true,
        deleted: true,
        deletedPath: deleted.path,
        path: deleted.path,
        indexingTriggered,
      });
      return;
    }
    throw new SidecarError("method_not_allowed", "Use POST or DELETE for library folders.", 405);
  }

  if (action === "upload") {
    if (request.method !== "POST") {
      throw new SidecarError("method_not_allowed", "Use POST for library upload.", 405);
    }
    await helpers.requireSessionScope("orchestration:operate");
    requireOctetStreamContentType(request);
    await helpers.requireLocalEnv(requireQueryString(url, "environmentId"));
    const folder = url.searchParams.get("folder") ?? "";
    const rawOverwrite = url.searchParams.get("overwrite");
    const overwrite = rawOverwrite === "1" || rawOverwrite === "true";
    const rawFileName =
      typeof request.headers["x-workbench-filename"] === "string"
        ? request.headers["x-workbench-filename"]
        : null;
    if (!rawFileName) {
      throw new SidecarError("invalid_filename", "缺少 X-Workbench-Filename 请求头。", 400);
    }
    const saved = await deps.storage.saveUploadedStream({
      request,
      rawFileName,
      folder,
      overwrite,
    });
    const indexingTriggered = triggerBackgroundIndex(deps.runner);
    sendJson(response, 200, {
      ok: true,
      file: serializeFileEntry(saved.file),
      overwritten: saved.overwritten,
      indexingTriggered,
    });
    return;
  }

  if (action === "file") {
    if (request.method === "GET") {
      await helpers.requireSessionScope("orchestration:read");
      await helpers.requireLocalEnv(requireQueryString(url, "environmentId"));
      const relPath = requireQueryString(url, "path");
      const rawMaxChars = url.searchParams.get("maxChars");
      let maxChars: number | undefined;
      if (rawMaxChars !== null && rawMaxChars.trim() !== "") {
        const parsed = Number(rawMaxChars);
        if (!Number.isFinite(parsed) || parsed <= 0) {
          throw new SidecarError("invalid_request", '"maxChars" must be a positive number.', 400);
        }
        maxChars = parsed;
      }
      const file = await deps.storage.readFilePreview(relPath, maxChars);
      sendJson(response, 200, {
        ok: true,
        file: serializeFileFromPreview(file),
        previewableAsText: file.previewableAsText,
        mediaType: file.mediaType,
        mimeType: file.mimeType,
        content: file.content,
        truncated: file.truncated,
        totalChars: file.totalChars,
        totalLines: file.totalLines,
      });
      return;
    }
    if (request.method === "PATCH") {
      await helpers.requireSessionScope("orchestration:operate");
      helpers.requireJsonContentType(request);
      const body = await readJsonBody(request);
      await helpers.requireLocalEnv(requireBodyString(body, "environmentId", 512));
      const relPath = requireBodyString(body, "path", 512);
      const nextPath = requireBodyString(body, "nextPath", 512);
      const file = await deps.storage.renameOrMoveFile(relPath, nextPath);
      const indexingTriggered = triggerBackgroundIndex(deps.runner);
      sendJson(response, 200, {
        ok: true,
        file: serializeFileEntry(file),
        previousPath: relPath,
        indexingTriggered,
      });
      return;
    }
    if (request.method === "DELETE") {
      await helpers.requireSessionScope("orchestration:operate");
      await helpers.requireLocalEnv(requireQueryString(url, "environmentId"));
      const relPath = requireQueryString(url, "path");
      const deleted = await deps.storage.deleteFile(relPath);
      const indexingTriggered = triggerBackgroundIndex(deps.runner);
      sendJson(response, 200, {
        ok: true,
        deleted: true,
        deletedPath: deleted.path,
        path: deleted.path,
        indexingTriggered,
      });
      return;
    }
    throw new SidecarError(
      "method_not_allowed",
      "Use GET, PATCH, or DELETE for library file.",
      405,
    );
  }

  if (action === "raw") {
    if (request.method !== "GET" && request.method !== "HEAD") {
      throw new SidecarError("method_not_allowed", "Use GET or HEAD for library raw file.", 405);
    }
    await helpers.requireSessionScope("orchestration:read");
    await helpers.requireLocalEnv(requireQueryString(url, "environmentId"));
    const relPath = requireQueryString(url, "path");
    const fileInfo = await deps.storage.resolveExistingFile(relPath);
    const rawDownload = url.searchParams.get("download");
    const download = rawDownload === "1" || rawDownload === "true";

    await sendRawFileStreamResponse(request, response, fileInfo, {
      download,
      cacheControl: "private, no-cache",
    });
    return;
  }

  if (action === "attachment-raw") {
    if (request.method !== "GET" && request.method !== "HEAD") {
      throw new SidecarError(
        "method_not_allowed",
        "Use GET or HEAD for library historical attachment raw file.",
        405,
      );
    }
    await helpers.requireSessionScope("orchestration:read");
    await helpers.requireLocalEnv(requireQueryString(url, "environmentId"));
    const attachmentId = requireQueryString(url, "attachmentId");
    const fileInfo = await deps.storage.resolveHistoricalAttachmentFile(attachmentId);
    const rawDownload = url.searchParams.get("download");
    const download = rawDownload === "1" || rawDownload === "true";

    await sendRawFileStreamResponse(request, response, fileInfo, {
      download,
      cacheControl: "private, max-age=60",
    });
    return;
  }

  if (action === "passage-media") {
    if (request.method !== "GET") {
      throw new SidecarError("method_not_allowed", "Use GET for library passage media.", 405);
    }
    const controller = new AbortController();
    const onClose = () => {
      if (!response.writableFinished) controller.abort();
    };
    if (response.destroyed || response.writableEnded) {
      controller.abort();
    } else {
      response.once("close", onClose);
    }
    try {
      await helpers.requireSessionScope("orchestration:read");
      await helpers.requireLocalEnv(requireQueryString(url, "environmentId"));
      const documentId = requireQueryString(url, "documentId").trim();
      if (!/^[A-Za-z0-9._:-]{1,128}$/u.test(documentId)) {
        throw new SidecarError("invalid_request", '"documentId" is invalid.', 400);
      }
      const rawIndex = requireQueryString(url, "index").trim();
      if (!/^\d{1,7}$/u.test(rawIndex)) {
        throw new SidecarError("invalid_request", '"index" must be a non-negative integer.', 400);
      }
      const passageIndex = Number(rawIndex);
      if (controller.signal.aborted) return;
      const media = await deps.runner.fetchPassageMedia(
        documentId,
        passageIndex,
        controller.signal,
      );
      if (!response.writableEnded && !response.destroyed) {
        response.statusCode = 200;
        response.setHeader("content-type", media.contentType);
        response.setHeader("content-length", String(media.bytes.byteLength));
        response.setHeader("x-content-type-options", "nosniff");
        response.setHeader("cache-control", "private, max-age=300");
        response.end(media.bytes);
      }
    } catch (error) {
      if (controller.signal.aborted && (response.destroyed || response.writableEnded)) {
        return;
      }
      throw error;
    } finally {
      response.off("close", onClose);
    }
    return;
  }

  if (action === "search") {
    if (request.method !== "POST") {
      throw new SidecarError("method_not_allowed", "Use POST for library search.", 405);
    }
    const controller = new AbortController();
    const onClose = () => {
      if (!response.writableFinished) controller.abort();
    };
    if (response.destroyed || response.writableEnded) {
      controller.abort();
    } else {
      response.once("close", onClose);
    }
    try {
      await helpers.requireSessionScope("orchestration:read");
      helpers.requireJsonContentType(request);
      const body = await readJsonBody(request);
      await helpers.requireLocalEnv(requireBodyString(body, "environmentId", 512));
      const query = requireBodyString(body, "query", 1_000);
      const folder = optionalBodyString(body, "folder", 512);
      const limit = optionalBodyNumber(body, "limit");
      const budget = parseSearchBudgetOption(body.budget);
      const mediaTypes = parseMediaTypesOption(body.mediaTypes);
      if (controller.signal.aborted) return;
      const result = await deps.runner.search({
        query,
        ...(folder !== undefined ? { folder } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(budget !== undefined ? { budget } : {}),
        ...(mediaTypes !== undefined ? { mediaTypes } : {}),
        signal: controller.signal,
      });
      if (!response.writableEnded && !response.destroyed) {
        sendJson(response, 200, {
          query: result.query,
          folder: result.folder,
          budget: result.budget,
          mediaTypes: result.mediaTypes,
          durationMs: result.durationMs,
          ...(result.indexState ? { indexState: result.indexState } : {}),
          ...(result.notice ? { notice: result.notice } : {}),
          hits: result.hits.map((hit) => {
            const dir = path.posix.dirname(hit.path);
            return {
              id: `${hit.documentId}:${String(hit.passageIndex)}:${String(hit.rank)}`,
              path: hit.path,
              fileName: path.posix.basename(hit.path),
              folder: dir === "." ? "" : dir,
              rank: hit.rank,
              score: hit.score,
              mediaType: hit.mediaType,
              mimeType: hit.mimeType,
              documentId: hit.documentId,
              passageIndex: hit.passageIndex,
              page: hit.page,
              startMs: hit.startMs,
              endMs: hit.endMs,
              hasPassageMedia: hit.hasPassageMedia,
              kind: hit.mediaType,
              heading: hit.heading,
              scope: hit.scope,
              startLine: hit.startLine,
              endLine: hit.endLine,
              snippet: hit.snippet,
              mentionItemId: hit.mentionItemId,
            };
          }),
        });
      }
    } catch (error) {
      if (controller.signal.aborted && (response.destroyed || response.writableEnded)) {
        return;
      }
      throw error;
    } finally {
      response.off("close", onClose);
    }
    return;
  }

  if (action === "reindex") {
    if (request.method !== "POST") {
      throw new SidecarError("method_not_allowed", "Use POST for library reindex.", 405);
    }
    await helpers.requireSessionScope("orchestration:operate");
    helpers.requireJsonContentType(request);
    const body = await readJsonBody(request);
    await helpers.requireLocalEnv(requireBodyString(body, "environmentId", 512));
    const rebuild = optionalBodyBoolean(body, "rebuild");
    const wait = optionalBodyBoolean(body, "wait");
    const outcome = await deps.runner.triggerIndex({
      ...(rebuild !== undefined ? { rebuild } : {}),
      ...(wait !== undefined ? { wait } : {}),
    });
    const status = await deps.runner.getStatus();
    const serialized = serializeStatus(status, deps.crawl.activeJobCount());
    sendJson(response, 200, {
      ok: true,
      started: outcome.started,
      waited: outcome.waited,
      index: serialized.index,
      status: serialized,
    });
    return;
  }

  if (action === "crawl") {
    if (request.method === "GET") {
      await helpers.requireSessionScope("orchestration:read");
      await helpers.requireLocalEnv(requireQueryString(url, "environmentId"));
      const jobs = await deps.crawl.listJobs();
      sendJson(response, 200, { jobs: jobs.map(serializeCrawlJob) });
      return;
    }
    if (request.method === "POST") {
      const controller = new AbortController();
      const onClose = () => {
        if (!response.writableFinished) controller.abort();
      };
      if (response.destroyed || response.writableEnded) {
        controller.abort();
      } else {
        response.once("close", onClose);
      }
      try {
        await helpers.requireSessionScope("orchestration:operate");
        helpers.requireJsonContentType(request);
        const body = await readJsonBody(request);
        await helpers.requireLocalEnv(requireBodyString(body, "environmentId", 512));
        const targetUrl = requireBodyString(body, "url", 2_048);
        const rawMode = requireBodyString(body, "mode", 32);
        if (rawMode !== "scrape" && rawMode !== "crawl") {
          throw new SidecarError("invalid_request", '"mode" must be "scrape" or "crawl".', 400);
        }
        const mode: LibraryCrawlMode = rawMode;
        const folder = optionalBodyString(body, "folder", 512);
        const limit = optionalBodyNumber(body, "limit");
        const maxDepth = optionalBodyNumber(body, "maxDepth");
        const browser = mode === "crawl" ? validateCrawlBrowserMode(body.browser) : undefined;
        const entireDomain =
          mode === "crawl"
            ? validateCrawlBooleanOption(body.entireDomain, "「跟随整个域名」")
            : undefined;
        const includePaths =
          mode === "crawl"
            ? validateCrawlPathPatterns(body.includePaths, "包含路径规则")
            : undefined;
        const excludePaths =
          mode === "crawl"
            ? validateCrawlPathPatterns(body.excludePaths, "排除路径规则")
            : undefined;
        const concurrency = mode === "crawl" ? validateCrawlConcurrency(body.concurrency) : null;
        const ignoreRobots =
          mode === "crawl"
            ? validateCrawlBooleanOption(body.ignoreRobots, "「忽略 robots.txt」")
            : undefined;
        if (controller.signal.aborted) return;
        const result = await deps.crawl.start({
          url: targetUrl,
          mode,
          ...(folder !== undefined ? { folder } : {}),
          ...(limit !== undefined ? { limit } : {}),
          ...(maxDepth !== undefined ? { maxDepth } : {}),
          ...(browser !== undefined ? { browser } : {}),
          ...(entireDomain !== undefined ? { entireDomain } : {}),
          ...(includePaths !== undefined ? { includePaths } : {}),
          ...(excludePaths !== undefined ? { excludePaths } : {}),
          ...(concurrency !== null ? { concurrency } : {}),
          ...(ignoreRobots !== undefined ? { ignoreRobots } : {}),
          ...(mode === "scrape" ? { signal: controller.signal } : {}),
        });
        if (!response.writableEnded && !response.destroyed) {
          sendJson(response, 200, {
            ok: true,
            job: serializeCrawlJob(result.job),
            ...(result.file ? { file: serializeFileEntry(result.file) } : {}),
          });
        }
      } catch (error) {
        if (controller.signal.aborted && (response.destroyed || response.writableEnded)) {
          return;
        }
        throw error;
      } finally {
        response.off("close", onClose);
      }
      return;
    }
    throw new SidecarError("method_not_allowed", "Use GET or POST for library crawl.", 405);
  }

  const crawlJobMatch = /^crawl\/([^/]+)$/u.exec(action);
  if (crawlJobMatch) {
    if (request.method !== "DELETE") {
      throw new SidecarError("method_not_allowed", "Use DELETE to cancel a crawl job.", 405);
    }
    await helpers.requireSessionScope("orchestration:operate");
    await helpers.requireLocalEnv(requireQueryString(url, "environmentId"));
    const jobId = decodeJobId(crawlJobMatch[1]!);
    const result = await deps.crawl.cancelJob(jobId);
    sendJson(response, 200, {
      ok: true,
      cancelled: result.cancelled,
      dismissed: result.dismissed,
      job: serializeCrawlJob(result.job),
    });
    return;
  }

  if (action === "attachments") {
    if (request.method !== "GET") {
      throw new SidecarError("method_not_allowed", "Use GET for library attachments.", 405);
    }
    await helpers.requireSessionScope("orchestration:read");
    await helpers.requireLocalEnv(requireQueryString(url, "environmentId"));
    const attachments = await deps.storage.listHistoricalAttachments();
    sendJson(response, 200, {
      items: attachments.map((item) => ({
        attachmentId: item.attachmentId,
        fileName: item.name,
        extension: item.ext,
        mediaType: item.mediaType,
        mimeType: item.mimeType,
        sizeBytes: item.sizeBytes,
        threadTitle: item.threadTitle,
        createdAt: parseTimestampMs(item.createdAt) ?? Math.round(item.mtimeMs),
      })),
    });
    return;
  }

  if (action === "import-attachments") {
    if (request.method !== "POST") {
      throw new SidecarError("method_not_allowed", "Use POST for library import-attachments.", 405);
    }
    await helpers.requireSessionScope("orchestration:operate");
    helpers.requireJsonContentType(request);
    const body = await readJsonBody(request);
    await helpers.requireLocalEnv(requireBodyString(body, "environmentId", 512));
    if (
      !Array.isArray(body.attachmentIds) ||
      !body.attachmentIds.every((id) => typeof id === "string")
    ) {
      throw new SidecarError(
        "invalid_request",
        '"attachmentIds" must be an array of strings.',
        400,
      );
    }
    const folder = optionalBodyString(body, "folder", 512);
    let nameOverrides: Record<string, string> | undefined;
    if (isRecord(body.nameOverrides)) {
      nameOverrides = {};
      for (const [key, value] of Object.entries(body.nameOverrides)) {
        if (typeof value === "string" && value.trim().length > 0 && value.length <= 255) {
          nameOverrides[key] = value.trim();
        }
      }
    }
    const result = await deps.storage.importHistoricalAttachments({
      attachmentIds: body.attachmentIds,
      ...(folder !== undefined ? { folder } : {}),
      ...(nameOverrides ? { nameOverrides } : {}),
    });
    const indexingTriggered =
      result.imported.length > 0 ? triggerBackgroundIndex(deps.runner) : false;
    sendJson(response, 200, {
      ok: true,
      imported: result.imported.map(serializeFileEntry),
      skipped: result.skipped,
      indexingTriggered,
    });
    return;
  }

  if (action === "capture") {
    if (request.method !== "POST") {
      throw new SidecarError("method_not_allowed", "Use POST for library capture.", 405);
    }
    if (!deps.clip) {
      throw new SidecarError("service_unavailable", "网页剪藏服务未启用。", 503);
    }
    const controller = new AbortController();
    const onClose = () => {
      if (!response.writableFinished) controller.abort();
    };
    if (response.destroyed || response.writableEnded) {
      controller.abort();
    } else {
      response.once("close", onClose);
    }
    try {
      await helpers.requireSessionScope("orchestration:operate");
      helpers.requireJsonContentType(request);
      const body = await readBoundedJsonBody(request, MAX_CAPTURE_BODY_BYTES);
      await helpers.requireLocalEnv(requireBodyString(body, "environmentId", 512));
      const rawSource = requireBodyString(body, "source", 32);
      if (rawSource !== "paste" && rawSource !== "bookmarklet" && rawSource !== "userscript") {
        throw new SidecarError(
          "invalid_request",
          '"source" must be "paste", "bookmarklet", or "userscript".',
          400,
        );
      }
      const source: LibraryClipSource = rawSource;
      const targetUrl = optionalBodyString(body, "url", 2_048);
      const title = optionalBodyString(body, "title", 512);
      const html = optionalRawBodyString(body, "html");
      const text = optionalRawBodyString(body, "text");
      const folder = optionalBodyString(body, "folder", 512);
      const mode = parseCaptureMode(optionalBodyString(body, "mode", 32));
      const selectionOnly = optionalBodyBoolean(body, "selectionOnly");
      const postsCaptured = optionalBodyNumber(body, "postsCaptured");
      if (controller.signal.aborted) return;
      const result = await deps.clip.capture({
        source,
        ...(targetUrl !== undefined ? { url: targetUrl } : {}),
        ...(title !== undefined ? { title } : {}),
        ...(html !== undefined ? { html } : {}),
        ...(text !== undefined ? { text } : {}),
        ...(folder !== undefined ? { folder } : {}),
        ...(mode !== undefined ? { mode } : {}),
        ...(selectionOnly !== undefined ? { selectionOnly } : {}),
        ...(postsCaptured !== undefined ? { postsCaptured } : {}),
        signal: controller.signal,
      });
      if (!response.writableEnded && !response.destroyed) {
        sendJson(response, 200, result);
      }
    } catch (error) {
      if (controller.signal.aborted && (response.destroyed || response.writableEnded)) {
        return;
      }
      throw error;
    } finally {
      response.off("close", onClose);
    }
    return;
  }

  if (action === "capture/commit") {
    if (request.method !== "POST") {
      throw new SidecarError("method_not_allowed", "Use POST for library capture commit.", 405);
    }
    if (!deps.clip) {
      throw new SidecarError("service_unavailable", "网页剪藏服务未启用。", 503);
    }
    await helpers.requireSessionScope("orchestration:operate");
    helpers.requireJsonContentType(request);
    const body = await readJsonBody(request);
    await helpers.requireLocalEnv(requireBodyString(body, "environmentId", 512));
    const captureId = requireBodyString(body, "captureId", 128);
    const folder = optionalBodyString(body, "folder", 512);
    const title = optionalBodyString(body, "title", 512);
    const onConflict = parseConflictStrategy(optionalBodyString(body, "onConflict", 32));
    const result = await deps.clip.commit({
      captureId,
      ...(folder !== undefined ? { folder } : {}),
      ...(title !== undefined ? { title } : {}),
      ...(onConflict !== undefined ? { onConflict } : {}),
    });
    sendJson(response, 200, {
      ok: true,
      entry: serializeFileEntry(result.entry),
      skipped: result.skipped,
      overwritten: result.overwritten,
      indexTriggered: result.indexTriggered,
    });
    return;
  }

  if (action === "clip-token") {
    if (!deps.clipToken) {
      throw new SidecarError("service_unavailable", "剪藏令牌服务未启用。", 503);
    }
    if (request.method === "GET") {
      await helpers.requireSessionScope("orchestration:operate");
      await helpers.requireLocalEnv(requireQueryString(url, "environmentId"));
      const status = await deps.clipToken.getStatus();
      sendJson(response, 200, {
        ok: true,
        configured: status.configured,
        masked: status.masked,
      });
      return;
    }
    if (request.method === "DELETE") {
      await helpers.requireSessionScope("orchestration:operate");
      await helpers.requireLocalEnv(requireQueryString(url, "environmentId"));
      const status = await deps.clipToken.clear();
      sendJson(response, 200, {
        ok: true,
        configured: status.configured,
        masked: status.masked,
      });
      return;
    }
    throw new SidecarError("method_not_allowed", "Use GET or DELETE for library clip-token.", 405);
  }

  if (action === "clip-token/rotate") {
    if (request.method !== "POST") {
      throw new SidecarError("method_not_allowed", "Use POST for library clip-token rotate.", 405);
    }
    if (!deps.clipToken) {
      throw new SidecarError("service_unavailable", "剪藏令牌服务未启用。", 503);
    }
    await helpers.requireSessionScope("orchestration:operate");
    helpers.requireJsonContentType(request);
    const body = await readJsonBody(request);
    await helpers.requireLocalEnv(requireBodyString(body, "environmentId", 512));
    const status = await deps.clipToken.rotate();
    sendJson(response, 200, {
      ok: true,
      configured: status.configured,
      masked: status.masked,
    });
    return;
  }

  if (action === "clipper-script") {
    if (request.method !== "POST") {
      throw new SidecarError("method_not_allowed", "Use POST for library clipper-script.", 405);
    }
    if (!deps.clipToken) {
      throw new SidecarError("service_unavailable", "剪藏令牌服务未启用。", 503);
    }
    const sessionOrigin = await helpers.requireSessionScope("orchestration:operate");
    helpers.requireJsonContentType(request);
    const body = await readJsonBody(request);
    await helpers.requireLocalEnv(requireBodyString(body, "environmentId", 512));
    const requestedOrigin = optionalBodyString(body, "origin", 512);
    if (!helpers.resolveTrustedOrigin) {
      throw new SidecarError("service_unavailable", "来源地址校验未就绪。", 503);
    }
    const origin = helpers.resolveTrustedOrigin({ sessionOrigin, requestedOrigin });
    const token = await deps.clipToken.readToken();
    if (!token) {
      throw new SidecarError(
        "clip_token_not_configured",
        "尚未生成剪藏令牌，请先生成令牌后再获取安装脚本。",
        409,
      );
    }
    const status = await deps.clipToken.getStatus();
    const script = buildLibraryClipperUserscript({ origin, token });
    sendJson(response, 200, {
      ok: true,
      filename: CLIPPER_SCRIPT_FILENAME,
      script,
      masked: status.masked,
    });
    return;
  }

  if (action === "clipper.user.js") {
    if (request.method !== "GET") {
      throw new SidecarError("method_not_allowed", "Use GET for library clipper userscript.", 405);
    }
    if (!deps.clipToken) {
      throw new SidecarError("service_unavailable", "剪藏令牌服务未启用。", 503);
    }
    const sessionOrigin = await helpers.requireSessionScope("orchestration:operate");
    await helpers.requireLocalEnv(requireQueryString(url, "environmentId"));
    if (!helpers.resolveTrustedOrigin) {
      throw new SidecarError("service_unavailable", "来源地址校验未就绪。", 503);
    }
    const origin = helpers.resolveTrustedOrigin({ sessionOrigin });
    const token = await deps.clipToken.readToken();
    if (!token) {
      throw new SidecarError(
        "clip_token_not_configured",
        "尚未生成剪藏令牌，请先在 T3 资料库生成令牌后再安装脚本。",
        409,
      );
    }
    const script = buildLibraryClipperUserscript({ origin, token });
    const rawDownload = url.searchParams.get("download");
    const download = rawDownload === "1" || rawDownload === "true";
    const body = Buffer.from(script, "utf8");
    response.statusCode = 200;
    response.setHeader("content-type", "application/javascript; charset=utf-8");
    response.setHeader("content-length", String(body.byteLength));
    response.setHeader("cache-control", "no-store");
    response.setHeader("x-content-type-options", "nosniff");
    response.setHeader(
      "content-disposition",
      `${download ? "attachment" : "inline"}; filename="${CLIPPER_SCRIPT_FILENAME}"`,
    );
    response.end(body);
    return;
  }

  if (action === "archify/save") {
    if (request.method !== "POST") {
      throw new SidecarError("method_not_allowed", "Use POST for library archify save.", 405);
    }
    await helpers.requireSessionScope("orchestration:operate");
    helpers.requireJsonContentType(request);
    const body = await readBoundedJsonBody(
      request,
      MAX_ARCHIFY_SAVE_BODY_BYTES,
      "Archify 保存体积超出 20 MiB 上限。",
    );
    await helpers.requireLocalEnv(requireBodyString(body, "environmentId", 512));

    const threadId = optionalBodyString(body, "threadId", 256);
    const htmlPath = optionalBodyString(body, "htmlPath", 4_096);
    const rawHtmlContent = optionalRawBodyString(body, "htmlContent");
    const blueprintPath = optionalBodyString(body, "blueprintPath", 4_096);
    const rawBlueprintContent = optionalRawBodyString(body, "blueprintContent");
    const folder = optionalBodyString(body, "folder", 512);
    const requestedName = optionalBodyString(body, "name", 256);

    if (!htmlPath && (rawHtmlContent === undefined || rawHtmlContent.length === 0)) {
      throw new SidecarError(
        "invalid_request",
        'Either "htmlPath" or non-empty "htmlContent" is required.',
        400,
      );
    }

    let htmlContent: string;
    let htmlBuffer: Buffer | undefined;
    let resolvedHtmlRealPath: string | null = null;
    let resolvedWorkspace: Awaited<ReturnType<ArchifyWorkspaceRootsResolver["resolveForThread"]>> | null =
      null;

    if (htmlPath) {
      if (!threadId || threadId.trim().length === 0) {
        throw new SidecarError(
          "invalid_request",
          '"threadId" is required when "htmlPath" is supplied.',
          400,
        );
      }
      if (!deps.archifyWorkspaceRoots) {
        throw new SidecarError("service_unavailable", "Archify 工作区解析服务未启用。", 503);
      }
      resolvedWorkspace = await deps.archifyWorkspaceRoots.resolveForThread(threadId);
      const target = await resolveWorkspacePath(resolvedWorkspace, htmlPath, { expect: "file" });
      if (target.stat.size > MAX_ARCHIFY_HTML_BYTES) {
        throw new SidecarError("payload_too_large", "Archify HTML 文件超过 15 MB 上限。", 413);
      }
      htmlBuffer = await fs.readFile(target.realPath);
      htmlContent = htmlBuffer.toString("utf8");
      resolvedHtmlRealPath = target.realPath;
    } else {
      htmlContent = rawHtmlContent!;
      if (Buffer.byteLength(htmlContent, "utf8") > MAX_ARCHIFY_HTML_BYTES) {
        throw new SidecarError("payload_too_large", "Archify HTML 文件超过 15 MB 上限。", 413);
      }
    }

    const detection = detectArchifyHtmlContent(htmlContent);
    if (!detection.isArchify || !detection.kind) {
      throw new SidecarError("not_archify_html", "目标内容不是有效的 Archify HTML 产物。", 400);
    }

    let blueprintContent: string | null = null;
    let blueprintFormat: ArchifyBlueprintFormat | null = null;
    let blueprintPairing: ArchifyBlueprintPairing | null = null;

    const decodeDirectBlueprint = (
      content: string,
      hintPath?: string,
    ): { readonly content: string; readonly format: ArchifyBlueprintFormat } => {
      if (Buffer.byteLength(content, "utf8") > MAX_ARCHIFY_BLUEPRINT_BYTES) {
        throw new SidecarError("payload_too_large", "Archify 蓝图内容超过 2 MB 上限。", 413);
      }
      const lowerHint = (hintPath ?? "").toLowerCase();
      if (lowerHint.endsWith(".md")) {
        return { content, format: "markdown" };
      }
      try {
        JSON.parse(content);
        return { content, format: "json" };
      } catch {
        if (detection.kind === "explainer") {
          return { content, format: "markdown" };
        }
        throw new SidecarError("invalid_request", "蓝图内容必须是有效的 JSON。", 400);
      }
    };

    if (rawBlueprintContent !== undefined && rawBlueprintContent.trim().length > 0) {
      const decoded = decodeDirectBlueprint(rawBlueprintContent);
      blueprintContent = decoded.content;
      blueprintFormat = decoded.format;
      blueprintPairing = "verified";
    } else if (blueprintPath && blueprintPath.trim().length > 0) {
      if (!resolvedWorkspace) {
        if (!threadId || threadId.trim().length === 0) {
          throw new SidecarError(
            "invalid_request",
            '"threadId" is required when "blueprintPath" is supplied.',
            400,
          );
        }
        if (!deps.archifyWorkspaceRoots) {
          throw new SidecarError("service_unavailable", "Archify 工作区解析服务未启用。", 503);
        }
        resolvedWorkspace = await deps.archifyWorkspaceRoots.resolveForThread(threadId);
      }
      const bpTarget = await resolveWorkspacePath(resolvedWorkspace, blueprintPath, {
        expect: "file",
      });
      if (bpTarget.stat.size > MAX_ARCHIFY_BLUEPRINT_BYTES) {
        throw new SidecarError("payload_too_large", "Archify 蓝图文件超过 2 MB 上限。", 413);
      }
      const bpText = await fs.readFile(bpTarget.realPath, "utf8");
      const decoded = decodeDirectBlueprint(bpText, bpTarget.realPath);
      blueprintContent = decoded.content;
      blueprintFormat = decoded.format;
      blueprintPairing = "verified";
    } else if (resolvedHtmlRealPath && resolvedWorkspace) {
      const paired = await pairWorkspaceBlueprint({
        htmlRealPath: resolvedHtmlRealPath,
        ...(htmlBuffer ? { htmlBuffer } : {}),
        kind: detection.kind,
        workspace: resolvedWorkspace,
      });
      if (paired.hasBlueprint && paired.content && paired.format) {
        blueprintContent = paired.content;
        blueprintFormat = paired.format;
        blueprintPairing = paired.blueprintPairing;
      }
    }

    const derivedName =
      requestedName?.trim() ||
      (htmlPath ? path.basename(htmlPath) : undefined) ||
      detection.title ||
      (detection.kind === "explainer" ? "explainer" : "diagram");

    const saved = await deps.storage.saveArchifyBundle({
      htmlContent,
      kind: detection.kind,
      ...(blueprintContent !== null ? { blueprintContent } : {}),
      ...(blueprintFormat !== null ? { blueprintFormat } : {}),
      blueprintPairing,
      ...(folder !== undefined ? { folder } : {}),
      name: derivedName,
    });
    triggerBackgroundIndex(deps.runner);

    sendJson(response, 200, {
      entry: serializeFileEntry(saved.entry),
      hasBlueprint: saved.hasBlueprint,
      blueprintPairing: saved.blueprintPairing,
    });
    return;
  }

  if (action === "archify/blueprint") {
    if (request.method !== "GET") {
      throw new SidecarError("method_not_allowed", "Use GET for library archify blueprint.", 405);
    }
    await helpers.requireSessionScope("orchestration:read");
    await helpers.requireLocalEnv(requireQueryString(url, "environmentId"));
    const relPath = requireQueryString(url, "path");
    const bp = await deps.storage.readArchifyBlueprint(relPath);
    sendJson(response, 200, {
      path: bp.path,
      status: bp.status,
      format: bp.format,
      content: bp.content,
      sizeBytes: bp.sizeBytes,
      mtimeMs: bp.mtimeMs,
    });
    return;
  }

  throw new SidecarError("not_found", "Unknown library route.", 404);
}

export async function handleLibraryExternalRoute(
  extAction: string,
  request: IncomingMessage,
  response: ServerResponse,
  deps: LibraryRouteDeps,
  helpers: LibraryExternalRouteHelpers,
): Promise<void> {
  if (!deps.clipToken || !deps.clip) {
    throw new SidecarError("service_unavailable", "网页剪藏外部接口未启用。", 503);
  }
  const authorized = await deps.clipToken.verifyBearerHeader(request.headers.authorization);
  if (!authorized) {
    throw new SidecarError(
      "clip_token_invalid",
      "剪藏令牌无效或已停用，请在 T3 资料库重新安装剪藏脚本。",
      401,
    );
  }

  if (extAction === "folders") {
    if (request.method !== "GET") {
      throw new SidecarError("method_not_allowed", "Use GET for external library folders.", 405);
    }
    const tree = await deps.storage.listRecursiveTree("");
    const folders = [...tree.folders]
      .sort((left, right) => left.path.localeCompare(right.path))
      .map((folder) => ({
        path: folder.path,
        name: folder.name,
        fileCount: folder.fileCount,
      }));
    sendJson(response, 200, { ok: true, folders });
    return;
  }

  if (extAction === "capture") {
    if (request.method !== "POST") {
      throw new SidecarError("method_not_allowed", "Use POST for external library capture.", 405);
    }
    const controller = new AbortController();
    const onClose = () => {
      if (!response.writableFinished) controller.abort();
    };
    if (response.destroyed || response.writableEnded) {
      controller.abort();
    } else {
      response.once("close", onClose);
    }
    try {
      helpers.requireJsonContentType(request);
      const body = await readBoundedJsonBody(request, MAX_CAPTURE_BODY_BYTES);
      const rawSource = optionalBodyString(body, "source", 32);
      if (rawSource !== undefined && rawSource !== "userscript") {
        throw new SidecarError("invalid_request", '"source" must be "userscript".', 400);
      }
      const targetUrl = optionalBodyString(body, "url", 2_048);
      const title = optionalBodyString(body, "title", 512);
      const html = optionalRawBodyString(body, "html");
      const text = optionalRawBodyString(body, "text");
      const folder = optionalBodyString(body, "folder", 512);
      const mode = parseCaptureMode(optionalBodyString(body, "mode", 32));
      const selectionOnly = optionalBodyBoolean(body, "selectionOnly");
      const postsCaptured = optionalBodyNumber(body, "postsCaptured");
      if (controller.signal.aborted) return;
      const result = await deps.clip.capture({
        source: "userscript",
        ...(targetUrl !== undefined ? { url: targetUrl } : {}),
        ...(title !== undefined ? { title } : {}),
        ...(html !== undefined ? { html } : {}),
        ...(text !== undefined ? { text } : {}),
        ...(folder !== undefined ? { folder } : {}),
        ...(mode !== undefined ? { mode } : {}),
        ...(selectionOnly !== undefined ? { selectionOnly } : {}),
        ...(postsCaptured !== undefined ? { postsCaptured } : {}),
        signal: controller.signal,
      });
      if (!response.writableEnded && !response.destroyed) {
        sendJson(response, 200, result);
      }
    } catch (error) {
      if (controller.signal.aborted && (response.destroyed || response.writableEnded)) {
        return;
      }
      throw error;
    } finally {
      response.off("close", onClose);
    }
    return;
  }

  if (extAction === "commit") {
    if (request.method !== "POST") {
      throw new SidecarError("method_not_allowed", "Use POST for external library commit.", 405);
    }
    helpers.requireJsonContentType(request);
    const body = await readJsonBody(request);
    const captureId = requireBodyString(body, "captureId", 128);
    const folder = optionalBodyString(body, "folder", 512);
    const title = optionalBodyString(body, "title", 512);
    const onConflict = parseConflictStrategy(optionalBodyString(body, "onConflict", 32));
    const result = await deps.clip.commit({
      captureId,
      ...(folder !== undefined ? { folder } : {}),
      ...(title !== undefined ? { title } : {}),
      ...(onConflict !== undefined ? { onConflict } : {}),
    });
    sendJson(response, 200, {
      ok: true,
      entry: serializeFileEntry(result.entry),
      skipped: result.skipped,
      overwritten: result.overwritten,
      indexTriggered: result.indexTriggered,
    });
    return;
  }

  throw new SidecarError("not_found", "Unknown external library route.", 404);
}
