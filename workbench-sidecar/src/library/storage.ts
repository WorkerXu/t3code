import { randomUUID } from "node:crypto";
import { createWriteStream, existsSync, type Dirent } from "node:fs";
import fs from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

import {
  MAX_ARCHIFY_BLUEPRINT_BYTES,
  MAX_ARCHIFY_HTML_BYTES,
  inspectArchifyHtmlFile,
} from "../archify/detect.ts";
import type {
  ArchifyBlueprintFormat,
  ArchifyBlueprintPairing,
  ArchifyBlueprintStatus,
  ArchifyKind,
  LibraryEntryArchifyMeta,
} from "../archify/types.ts";
import { SidecarError } from "../errors.ts";
import { isRecord, readString } from "../util.ts";
import {
  readLibraryIndexableText,
  type LoadedIndexableLibraryText,
} from "./archifyText.ts";
import type {
  HistoricalAttachmentItem,
  ImportedAttachmentsResult,
  LibraryEntry,
  LibraryFilePreview,
  LibraryMediaCategory,
  LibraryStorageSummary,
  LibraryTreeResponse,
} from "./types.ts";

export const ARCHIFY_BLUEPRINTS_DIR = ".archify-blueprints";
export const DEFAULT_ARCHIFY_LIBRARY_FOLDER = "架构图";

export const MAX_LIBRARY_UPLOAD_BYTES = 200 * 1024 * 1024;
export const BINARY_SNIFF_BYTES = 4 * 1024;
export const UNSUPPORTED_FILE_TYPE_MESSAGE =
  "不支持该文件格式，当前支持文本/Markdown/代码、PDF/Office 文档、图片及音视频文件。";

const MAX_RELATIVE_PATH_LENGTH = 512;
const MAX_SEGMENT_BYTES = 220;
const DEFAULT_PREVIEW_MAX_CHARS = 64_000;
const MIN_PREVIEW_MAX_CHARS = 1_000;
const MAX_PREVIEW_MAX_CHARS = 500_000;
const MAX_HISTORICAL_ATTACHMENTS = 500;
const MAX_IMPORT_BATCH_SIZE = 50;
const SQLITE_BUSY_TIMEOUT_MS = 3_000;

export const TEXT_LIBRARY_EXTENSIONS: ReadonlySet<string> = new Set([
  ".md",
  ".markdown",
  ".mdx",
  ".txt",
  ".rst",
  ".adoc",
  ".html",
  ".htm",
  ".json",
  ".jsonc",
  ".jsonl",
  ".yaml",
  ".yml",
  ".toml",
  ".xml",
  ".csv",
  ".tsv",
  ".ts",
  ".mts",
  ".cts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".py",
  ".go",
  ".rs",
  ".java",
  ".c",
  ".cc",
  ".cpp",
  ".h",
  ".hpp",
  ".cs",
  ".sh",
  ".bash",
  ".zsh",
  ".fish",
  ".sql",
  ".css",
  ".scss",
  ".less",
  ".vue",
  ".svelte",
  ".astro",
  ".swift",
  ".kt",
  ".kts",
  ".scala",
  ".rb",
  ".php",
  ".graphql",
  ".gql",
  ".proto",
  ".tf",
  ".hcl",
  ".ini",
  ".conf",
  ".cfg",
  ".log",
  ".tex",
  ".org",
  ".lua",
  ".r",
  ".dart",
  ".ex",
  ".exs",
  ".erl",
  ".hs",
  ".ml",
  ".clj",
  ".zig",
  ".nim",
]);

export const DOCUMENT_LIBRARY_EXTENSIONS: ReadonlySet<string> = new Set([
  ".pdf",
  ".docx",
  ".pptx",
  ".xlsx",
  ".doc",
  ".ppt",
  ".xls",
  ".odt",
  ".epub",
]);

export const IMAGE_LIBRARY_EXTENSIONS: ReadonlySet<string> = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
]);

export const AUDIO_LIBRARY_EXTENSIONS: ReadonlySet<string> = new Set([
  ".mp3",
  ".wav",
  ".m4a",
  ".ogg",
  ".flac",
  ".aac",
]);

export const VIDEO_LIBRARY_EXTENSIONS: ReadonlySet<string> = new Set([
  ".mp4",
  ".mov",
  ".webm",
  ".mkv",
]);

export const ALLOWED_LIBRARY_EXTENSIONS: ReadonlySet<string> = new Set([
  ...TEXT_LIBRARY_EXTENSIONS,
  ...DOCUMENT_LIBRARY_EXTENSIONS,
  ...IMAGE_LIBRARY_EXTENSIONS,
  ...AUDIO_LIBRARY_EXTENSIONS,
  ...VIDEO_LIBRARY_EXTENSIONS,
]);

export const ALLOWED_LIBRARY_BASENAMES: ReadonlySet<string> = new Set(["dockerfile", "makefile"]);

const LIBRARY_MIME_TYPES: Readonly<Record<string, string>> = {
  ".pdf": "application/pdf",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".doc": "application/msword",
  ".ppt": "application/vnd.ms-powerpoint",
  ".xls": "application/vnd.ms-excel",
  ".odt": "application/vnd.oasis.opendocument.text",
  ".epub": "application/epub+zip",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".ogg": "audio/ogg",
  ".flac": "audio/flac",
  ".aac": "audio/aac",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".mkv": "video/x-matroska",
  ".md": "text/markdown; charset=utf-8",
  ".markdown": "text/markdown; charset=utf-8",
  ".mdx": "text/markdown; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".jsonc": "application/json; charset=utf-8",
  ".jsonl": "application/x-ndjson; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".tsv": "text/tab-separated-values; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".yaml": "text/yaml; charset=utf-8",
  ".yml": "text/yaml; charset=utf-8",
};

function normalizeExtLookup(extOrFileName: string): {
  readonly base: string;
  readonly ext: string;
} {
  const trimmed = extOrFileName.trim().toLowerCase();
  if (!trimmed) return { base: "", ext: "" };
  if (trimmed.startsWith(".") && !trimmed.includes("/") && trimmed.lastIndexOf(".") === 0) {
    return { base: trimmed, ext: trimmed };
  }
  const base = path.posix.basename(trimmed);
  if (ALLOWED_LIBRARY_BASENAMES.has(base)) {
    return { base, ext: base };
  }
  const ext = path.posix.extname(base);
  return { base, ext };
}

export function getLibraryMediaCategory(extOrFileName: string): LibraryMediaCategory | null {
  const { base, ext } = normalizeExtLookup(extOrFileName);
  if (!base) return null;
  if (ALLOWED_LIBRARY_BASENAMES.has(base)) return "text";
  if (!ext) return null;
  if (TEXT_LIBRARY_EXTENSIONS.has(ext)) return "text";
  if (DOCUMENT_LIBRARY_EXTENSIONS.has(ext)) return "document";
  if (IMAGE_LIBRARY_EXTENSIONS.has(ext)) return "image";
  if (AUDIO_LIBRARY_EXTENSIONS.has(ext)) return "audio";
  if (VIDEO_LIBRARY_EXTENSIONS.has(ext)) return "video";
  return null;
}

export function getLibraryMimeType(extOrFileName: string): string {
  const { base, ext } = normalizeExtLookup(extOrFileName);
  if (ALLOWED_LIBRARY_BASENAMES.has(base)) {
    return "text/plain; charset=utf-8";
  }
  if (ext && LIBRARY_MIME_TYPES[ext]) {
    return LIBRARY_MIME_TYPES[ext]!;
  }
  if (ext && TEXT_LIBRARY_EXTENSIONS.has(ext)) {
    return "text/plain; charset=utf-8";
  }
  return "application/octet-stream";
}

export function isAllowedLibraryFileName(fileName: string): boolean {
  const base = path.posix.basename(fileName).trim();
  if (!base || base.startsWith(".")) return false;
  return getLibraryMediaCategory(base) !== null;
}

export function assertAllowedLibraryFileName(fileName: string): void {
  if (!isAllowedLibraryFileName(fileName)) {
    throw new SidecarError("unsupported_file_type", UNSUPPORTED_FILE_TYPE_MESSAGE, 400);
  }
}

export function containsNulByte(buffer: Uint8Array): boolean {
  const limit = Math.min(buffer.byteLength, BINARY_SNIFF_BYTES);
  for (let i = 0; i < limit; i += 1) {
    if (buffer[i] === 0) return true;
  }
  return false;
}

export function sanitizeLibraryFileName(raw: string | null | undefined): string {
  if (typeof raw !== "string" || raw.trim() === "") {
    throw new SidecarError("invalid_filename", "请提供有效的文件名。", 400);
  }
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    decoded = raw;
  }
  if (/[\u0000-\u001f\u007f]/u.test(decoded)) {
    throw new SidecarError("invalid_filename", "文件名包含非法控制字符。", 400);
  }
  if (decoded.includes("/") || decoded.includes("\\")) {
    throw new SidecarError("invalid_filename", "文件名不能包含路径分隔符。", 400);
  }
  const base = decoded.trim();
  if (!base || base === "." || base === ".." || base.startsWith(".")) {
    throw new SidecarError("invalid_filename", "文件名不合法，不能以点号开头或为相对路径。", 400);
  }
  let safe = base;
  if (Buffer.byteLength(safe, "utf8") > MAX_SEGMENT_BYTES) {
    const ext = path.posix.extname(safe);
    const safeExt = ext.length > 0 && ext.length <= 24 ? ext : "";
    const stem = safeExt ? safe.slice(0, -safeExt.length) : safe;
    const budget = Math.max(16, MAX_SEGMENT_BYTES - Buffer.byteLength(safeExt, "utf8"));
    let truncated = "";
    for (const ch of stem) {
      if (Buffer.byteLength(truncated + ch, "utf8") > budget) break;
      truncated += ch;
    }
    safe = `${truncated.trim() || "document"}${safeExt}`;
  }
  return safe;
}

export function validateLibraryRelativePath(
  raw: string | null | undefined,
  options: { readonly allowEmpty?: boolean } = {},
): string {
  if (raw === undefined || raw === null) {
    if (options.allowEmpty) return "";
    throw new SidecarError("invalid_path", "路径不能为空。", 400);
  }
  if (typeof raw !== "string") {
    throw new SidecarError("invalid_path", "路径必须是字符串。", 400);
  }
  if (/[\u0000-\u001f\u007f]/u.test(raw)) {
    throw new SidecarError("invalid_path", "路径包含非法控制字符。", 400);
  }
  const trimmed = raw.trim();
  if (trimmed === "") {
    if (options.allowEmpty) return "";
    throw new SidecarError("invalid_path", "路径不能为空。", 400);
  }
  if (trimmed.length > MAX_RELATIVE_PATH_LENGTH) {
    throw new SidecarError("invalid_path", "路径过长。", 400);
  }
  if (trimmed.startsWith("/") || trimmed.includes("\\") || /^[a-zA-Z]:/u.test(trimmed)) {
    throw new SidecarError("invalid_path", "仅允许资料库内的相对路径。", 400);
  }
  const withoutTrailing = trimmed.replace(/\/+$/u, "");
  if (withoutTrailing === "") {
    throw new SidecarError("invalid_path", "路径不合法。", 400);
  }
  const segments = withoutTrailing.split("/");
  for (const segment of segments) {
    if (segment.length === 0 || segment === "." || segment === ".." || segment.startsWith(".")) {
      throw new SidecarError("invalid_path", "路径包含不允许的段（如 .. 或隐藏目录）。", 400);
    }
    if (Buffer.byteLength(segment, "utf8") > MAX_SEGMENT_BYTES) {
      throw new SidecarError("invalid_path", "路径段名称过长。", 400);
    }
  }
  return segments.join("/");
}

function isWithinRoot(candidate: string, root: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

function parentPosixPath(relPath: string): string {
  const idx = relPath.lastIndexOf("/");
  return idx === -1 ? "" : relPath.slice(0, idx);
}

function fileExtensionOf(name: string): string {
  const lower = name.toLowerCase();
  if (ALLOWED_LIBRARY_BASENAMES.has(lower)) return lower;
  return path.posix.extname(lower);
}

function sanitizeArchifyBundleFileName(rawName: string | undefined, kind: ArchifyKind): string {
  const fallbackStem = kind === "explainer" ? "explainer" : "diagram";
  if (typeof rawName !== "string" || rawName.trim() === "") {
    return `${fallbackStem}.archify.html`;
  }
  let cleaned = rawName
    .trim()
    .replace(/[\u0000-\u001f\u007f/\\]+/gu, "-")
    .replace(/\s+/gu, " ")
    .replace(/^\.+/u, "")
    .trim();
  if (/\.archify\.html?$/iu.test(cleaned)) {
    cleaned = cleaned.replace(/\.archify\.html?$/iu, "").trim();
  } else if (/\.html?$/iu.test(cleaned)) {
    cleaned = cleaned.replace(/\.html?$/iu, "").trim();
  }
  const stem = cleaned.replace(/^\.+|\.+$/gu, "").trim() || fallbackStem;
  return sanitizeLibraryFileName(`${stem}.archify.html`);
}

interface ArchifyBlueprintPaths {
  readonly relPath: string;
  readonly absPath: string;
  readonly realRoot: string;
  readonly dirAbs: string;
  readonly jsonAbs: string;
  readonly mdAbs: string;
  readonly metaAbs: string;
}

interface StoredBlueprintMeta {
  readonly status?: ArchifyBlueprintStatus;
  readonly format?: ArchifyBlueprintFormat;
  readonly pairing?: ArchifyBlueprintPairing | null;
  readonly updatedAt?: number;
}

export interface LibraryArchifyBlueprintStat {
  readonly status: ArchifyBlueprintStatus;
  readonly format: ArchifyBlueprintFormat | null;
  readonly pairing: ArchifyBlueprintPairing | null;
  readonly sizeBytes: number;
  readonly mtimeMs: number | null;
  readonly absPath: string | null;
}

export interface LibraryArchifyBlueprintReadResult extends LibraryArchifyBlueprintStat {
  readonly path: string;
  readonly content: string | null;
}

function dedupCandidateName(fileName: string, attempt: number): string {
  if (attempt <= 1) return fileName;
  const lower = fileName.toLowerCase();
  if (ALLOWED_LIBRARY_BASENAMES.has(lower)) {
    return `${fileName}-${String(attempt)}.txt`;
  }
  const ext = path.posix.extname(fileName);
  const stem = ext ? fileName.slice(0, -ext.length) : fileName;
  return `${stem}-${String(attempt)}${ext}`;
}

async function readHeadBytes(filePath: string, limit: number): Promise<Buffer> {
  const handle = await fs.open(filePath, "r");
  try {
    const buffer = Buffer.alloc(limit);
    const { bytesRead } = await handle.read(buffer, 0, limit, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

function attachmentFileExtension(fileName: string): string {
  const extension = path.extname(fileName).toLowerCase();
  if (extension === ".part" || !/^\.[a-z0-9]{1,10}$/u.test(extension)) {
    return ".bin";
  }
  return extension;
}

function isSelfGeneratedLibraryAttachmentName(displayName: string): boolean {
  const lower = displayName.trim().toLowerCase();
  if (!lower.endsWith(".md")) return false;
  return lower.startsWith("library-") || lower.startsWith("knowledge-");
}

function matchHistoricalAttachment(
  available: readonly HistoricalAttachmentItem[],
  requestedId: string,
): HistoricalAttachmentItem | null {
  let byDiskName: HistoricalAttachmentItem | null = null;
  let byDiskStem: HistoricalAttachmentItem | null = null;
  for (const item of available) {
    if (item.attachmentId === requestedId) {
      return item;
    }
    if (byDiskName === null && item.diskName === requestedId) {
      byDiskName = item;
    }
    if (byDiskStem === null) {
      const ext = path.extname(item.diskName);
      const stem = ext ? item.diskName.slice(0, -ext.length) : item.diskName;
      if (stem && stem === requestedId) {
        byDiskStem = item;
      }
    }
  }
  return byDiskName ?? byDiskStem;
}

interface AttachmentDbMeta {
  readonly attachmentId: string;
  readonly name: string;
  readonly threadId: string | null;
  readonly threadTitle: string | null;
  readonly createdAt: string | null;
}

function tableExists(db: DatabaseSync, tableName: string): boolean {
  const row = db
    .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
    .get(tableName) as { ok: number } | undefined;
  return row?.ok === 1;
}

function readHistoricalAttachmentMetadata(databasePath: string): {
  readonly byDiskName: ReadonlyMap<string, AttachmentDbMeta>;
  readonly byId: ReadonlyMap<string, AttachmentDbMeta>;
} {
  const byDiskName = new Map<string, AttachmentDbMeta>();
  const byId = new Map<string, AttachmentDbMeta>();
  if (!databasePath || !existsSync(databasePath)) {
    return { byDiskName, byId };
  }

  let db: DatabaseSync | null = null;
  try {
    const url = pathToFileURL(databasePath);
    url.searchParams.set("mode", "ro");
    db = new DatabaseSync(url.href, {
      readOnly: true,
      timeout: SQLITE_BUSY_TIMEOUT_MS,
    });
    db.exec("PRAGMA query_only = ON");
    db.exec(`PRAGMA busy_timeout = ${String(SQLITE_BUSY_TIMEOUT_MS)}`);

    const threadTitles = new Map<string, string>();
    if (tableExists(db, "orchestration_v2_projection_threads")) {
      const threadRows = db
        .prepare("SELECT thread_id, title FROM orchestration_v2_projection_threads")
        .all() as Array<{ readonly thread_id: unknown; readonly title: unknown }>;
      for (const row of threadRows) {
        if (
          typeof row.thread_id === "string" &&
          typeof row.title === "string" &&
          row.title.trim()
        ) {
          threadTitles.set(row.thread_id, row.title.trim());
        }
      }
    }
    if (tableExists(db, "projection_threads")) {
      const threadRows = db
        .prepare("SELECT thread_id, title FROM projection_threads")
        .all() as Array<{ readonly thread_id: unknown; readonly title: unknown }>;
      for (const row of threadRows) {
        if (
          typeof row.thread_id === "string" &&
          typeof row.title === "string" &&
          row.title.trim() &&
          !threadTitles.has(row.thread_id)
        ) {
          threadTitles.set(row.thread_id, row.title.trim());
        }
      }
    }

    const recordAttachment = (
      entry: unknown,
      threadId: string | null,
      createdAt: string | null,
    ) => {
      if (!isRecord(entry)) return;
      const id = readString(entry, "id");
      const name = readString(entry, "name");
      if (!id || !name) return;
      const meta: AttachmentDbMeta = {
        attachmentId: id,
        name,
        threadId,
        threadTitle: threadId ? (threadTitles.get(threadId) ?? null) : null,
        createdAt,
      };
      if (!byId.has(id)) {
        byId.set(id, meta);
      }
      const ext = attachmentFileExtension(name);
      const diskName = `${id}${ext}`;
      if (!byDiskName.has(diskName)) {
        byDiskName.set(diskName, meta);
      }
    };

    if (tableExists(db, "orchestration_v2_projection_messages")) {
      const rows = db
        .prepare(
          `SELECT thread_id, created_at, payload_json
           FROM orchestration_v2_projection_messages
           WHERE payload_json LIKE '%attachments%'
             AND payload_json NOT LIKE '%"attachments":[]%'
           ORDER BY created_at DESC`,
        )
        .all() as Array<{
        readonly thread_id: unknown;
        readonly created_at: unknown;
        readonly payload_json: unknown;
      }>;
      for (const row of rows) {
        if (typeof row.payload_json !== "string") continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(row.payload_json);
        } catch {
          continue;
        }
        if (!isRecord(parsed) || !Array.isArray(parsed.attachments)) continue;
        const threadId = typeof row.thread_id === "string" ? row.thread_id : null;
        const createdAt = typeof row.created_at === "string" ? row.created_at : null;
        for (const attachment of parsed.attachments) {
          recordAttachment(attachment, threadId, createdAt);
        }
      }
    }

    if (tableExists(db, "projection_thread_messages")) {
      const rows = db
        .prepare(
          `SELECT thread_id, created_at, attachments_json
           FROM projection_thread_messages
           WHERE attachments_json IS NOT NULL
             AND attachments_json != ''
             AND attachments_json != '[]'
           ORDER BY created_at DESC`,
        )
        .all() as Array<{
        readonly thread_id: unknown;
        readonly created_at: unknown;
        readonly attachments_json: unknown;
      }>;
      for (const row of rows) {
        if (typeof row.attachments_json !== "string") continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(row.attachments_json);
        } catch {
          continue;
        }
        if (!Array.isArray(parsed)) continue;
        const threadId = typeof row.thread_id === "string" ? row.thread_id : null;
        const createdAt = typeof row.created_at === "string" ? row.created_at : null;
        for (const attachment of parsed) {
          recordAttachment(attachment, threadId, createdAt);
        }
      }
    }
  } catch {
    // Read-only metadata enrichment is best-effort; disk listing still stays safe and functional.
  } finally {
    db?.close();
  }

  return { byDiskName, byId };
}

export interface LibraryStorageOptions {
  readonly libraryDir: string;
  readonly t3StateDir?: string;
  readonly t3DatabasePath?: string;
}

export class LibraryStorage {
  readonly #libraryDir: string;
  readonly #t3StateDir: string | null;
  readonly #t3DatabasePath: string | null;

  constructor(options: LibraryStorageOptions) {
    this.#libraryDir = path.resolve(options.libraryDir);
    this.#t3StateDir = options.t3StateDir ? path.resolve(options.t3StateDir) : null;
    this.#t3DatabasePath = options.t3DatabasePath
      ? path.resolve(options.t3DatabasePath)
      : this.#t3StateDir
        ? path.join(this.#t3StateDir, "statev2.sqlite")
        : null;
  }

  get rootDir(): string {
    return this.#libraryDir;
  }

  async ensureRoot(): Promise<string> {
    await fs.mkdir(this.#libraryDir, { recursive: true, mode: 0o700 });
    await fs.chmod(this.#libraryDir, 0o700).catch(() => undefined);
    return fs.realpath(this.#libraryDir);
  }

  /**
   * Resolves a validated POSIX relative path strictly inside the realpath of `libraryDir`,
   * rejecting any symlink encountered along the path or any escape outside root.
   */
  async resolveSafePath(
    rawRelPath: string,
    options: { readonly allowEmpty?: boolean } = {},
  ): Promise<{ readonly relPath: string; readonly absPath: string; readonly realRoot: string }> {
    const relPath = validateLibraryRelativePath(rawRelPath, options);
    const realRoot = await this.ensureRoot();
    if (relPath === "") {
      return { relPath: "", absPath: realRoot, realRoot };
    }

    const segments = relPath.split("/");
    let current = realRoot;
    for (const segment of segments) {
      current = path.join(current, segment);
      if (!isWithinRoot(current, realRoot)) {
        throw new SidecarError("invalid_path", "目标路径超出资料库根目录范围。", 400);
      }
      try {
        const stat = await fs.lstat(current);
        if (stat.isSymbolicLink()) {
          throw new SidecarError("invalid_path", "资料库不允许访问符号链接路径。", 400);
        }
      } catch (error) {
        if (error instanceof SidecarError) throw error;
        const errno = error as NodeJS.ErrnoException;
        if (errno.code === "ENOENT") {
          break;
        }
        throw error;
      }
    }

    const absPath = path.resolve(realRoot, ...segments);
    if (!isWithinRoot(absPath, realRoot)) {
      throw new SidecarError("invalid_path", "目标路径超出资料库根目录范围。", 400);
    }

    // Verify the nearest existing ancestor resolves inside realRoot.
    let ancestor = absPath;
    for (;;) {
      try {
        const realAncestor = await fs.realpath(ancestor);
        if (!isWithinRoot(realAncestor, realRoot)) {
          throw new SidecarError("invalid_path", "目标路径解析后超出资料库根目录。", 400);
        }
        break;
      } catch (error) {
        if (error instanceof SidecarError) throw error;
        const errno = error as NodeJS.ErrnoException;
        if (errno.code !== "ENOENT") throw error;
        const nextParent = path.dirname(ancestor);
        if (nextParent === ancestor) break;
        ancestor = nextParent;
      }
    }

    return { relPath, absPath, realRoot };
  }

  async ensureFolder(rawFolderPath: string): Promise<{
    readonly relPath: string;
    readonly absPath: string;
  }> {
    const { relPath, absPath, realRoot } = await this.resolveSafePath(rawFolderPath, {
      allowEmpty: true,
    });
    if (relPath === "") {
      return { relPath: "", absPath: realRoot };
    }
    try {
      const stat = await fs.lstat(absPath);
      if (stat.isSymbolicLink()) {
        throw new SidecarError("invalid_path", "资料库不允许访问符号链接目录。", 400);
      }
      if (!stat.isDirectory()) {
        throw new SidecarError("invalid_path", "目标路径已被同名文件占用。", 409, {
          conflict: true,
        });
      }
    } catch (error) {
      if (error instanceof SidecarError) throw error;
      const errno = error as NodeJS.ErrnoException;
      if (errno.code !== "ENOENT") throw error;
      await fs.mkdir(absPath, { recursive: true, mode: 0o700 });
    }
    const realTarget = await fs.realpath(absPath);
    if (!isWithinRoot(realTarget, realRoot)) {
      throw new SidecarError("invalid_path", "目标目录解析后超出资料库根目录。", 400);
    }
    return { relPath, absPath: realTarget };
  }

  async createFolder(rawPath: string): Promise<LibraryEntry> {
    const { relPath, absPath } = await this.resolveSafePath(rawPath, { allowEmpty: false });
    try {
      const existing = await fs.lstat(absPath);
      if (existing.isSymbolicLink()) {
        throw new SidecarError("invalid_path", "资料库不允许访问符号链接目录。", 400);
      }
      if (!existing.isDirectory()) {
        throw new SidecarError("folder_conflict", "目标路径已存在同名文件。", 409, {
          conflict: true,
        });
      }
    } catch (error) {
      if (error instanceof SidecarError) throw error;
      const errno = error as NodeJS.ErrnoException;
      if (errno.code !== "ENOENT") throw error;
      await fs.mkdir(absPath, { recursive: true, mode: 0o700 });
    }
    const stat = await fs.stat(absPath);
    const fileCount = await this.#countFilesUnder(absPath);
    return {
      kind: "folder",
      name: path.posix.basename(relPath),
      path: relPath,
      parentPath: parentPosixPath(relPath),
      sizeBytes: 0,
      mtimeMs: stat.mtimeMs,
      fileCount,
    };
  }

  async deleteFolder(rawPath: string): Promise<{ readonly path: string }> {
    const { relPath, absPath, realRoot } = await this.resolveSafePath(rawPath, {
      allowEmpty: false,
    });
    if (absPath === realRoot) {
      throw new SidecarError("invalid_path", "不能删除资料库根目录。", 400);
    }
    let stat: Awaited<ReturnType<typeof fs.lstat>>;
    try {
      stat = await fs.lstat(absPath);
    } catch (error) {
      const errno = error as NodeJS.ErrnoException;
      if (errno.code === "ENOENT") {
        throw new SidecarError("not_found", "目录不存在。", 404);
      }
      throw error;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new SidecarError("invalid_path", "目标不是有效的目录。", 400);
    }
    await fs.rm(absPath, { recursive: true, force: true });
    return { path: relPath };
  }

  async getSummary(): Promise<LibraryStorageSummary> {
    const realRoot = await this.ensureRoot();
    const totals = await this.#scanStats(realRoot);
    return {
      rootDir: realRoot,
      fileCount: totals.fileCount,
      folderCount: totals.folderCount,
      totalBytes: totals.totalBytes,
    };
  }

  async countIndexableFiles(): Promise<number> {
    const summary = await this.getSummary();
    return summary.fileCount;
  }

  async listTree(rawFolder = ""): Promise<LibraryTreeResponse> {
    const { relPath, absPath, realRoot } = await this.resolveSafePath(rawFolder, {
      allowEmpty: true,
    });
    let dirStat: Awaited<ReturnType<typeof fs.lstat>>;
    try {
      dirStat = await fs.lstat(absPath);
    } catch (error) {
      const errno = error as NodeJS.ErrnoException;
      if (errno.code === "ENOENT") {
        throw new SidecarError("not_found", "目录不存在。", 404);
      }
      throw error;
    }
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw new SidecarError("invalid_path", "目标路径不是目录。", 400);
    }

    const dirents = await fs.readdir(absPath, { withFileTypes: true });
    const folders: LibraryEntry[] = [];
    const files: LibraryEntry[] = [];

    for (const dirent of dirents) {
      if (dirent.name.startsWith(".") || dirent.isSymbolicLink()) continue;
      const childAbs = path.join(absPath, dirent.name);
      const childRel = relPath ? `${relPath}/${dirent.name}` : dirent.name;
      if (dirent.isDirectory()) {
        const stat = await fs.stat(childAbs).catch(() => null);
        if (!stat) continue;
        const fileCount = await this.#countFilesUnder(childAbs);
        folders.push({
          kind: "folder",
          name: dirent.name,
          path: childRel,
          parentPath: relPath,
          sizeBytes: 0,
          mtimeMs: stat.mtimeMs,
          fileCount,
        });
      } else if (dirent.isFile()) {
        if (!isAllowedLibraryFileName(dirent.name)) continue;
        const stat = await fs.stat(childAbs).catch(() => null);
        if (!stat) continue;
        const ext = fileExtensionOf(dirent.name);
        const archify =
          ext === ".html" || ext === ".htm"
            ? await this.#detectLibraryArchifyMeta(childAbs, childRel, stat.size, stat.mtimeMs)
            : undefined;
        files.push({
          kind: "file",
          name: dirent.name,
          path: childRel,
          parentPath: relPath,
          sizeBytes: stat.size,
          mtimeMs: stat.mtimeMs,
          ext,
          mediaType: getLibraryMediaCategory(ext) ?? "text",
          mimeType: getLibraryMimeType(ext),
          ...(archify ? { archify } : {}),
        });
      }
    }

    folders.sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
    files.sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
    const stats = await this.#scanStats(realRoot);

    return {
      rootDir: realRoot,
      folder: relPath,
      folders,
      files,
      entries: [...folders, ...files],
      allFolders: stats.allFolders,
      totalFiles: stats.fileCount,
      totalBytes: stats.totalBytes,
    };
  }

  /**
   * Lists ALL folders across the library (for sidebar navigation) and ALL indexable files
   * recursively under `rawFolder` (or the entire library when `rawFolder` is empty).
   */
  async listRecursiveTree(rawFolder = ""): Promise<{
    readonly folders: readonly {
      readonly path: string;
      readonly name: string;
      readonly parentPath: string;
      readonly fileCount: number;
      readonly updatedAt: number;
    }[];
    readonly files: readonly {
      readonly path: string;
      readonly name: string;
      readonly folder: string;
      readonly extension: string;
      readonly mediaType: LibraryMediaCategory;
      readonly mimeType: string;
      readonly sizeBytes: number;
      readonly updatedAt: number;
      readonly archify?: LibraryEntryArchifyMeta;
    }[];
    readonly totalFiles: number;
    readonly totalSizeBytes: number;
  }> {
    const { relPath, absPath, realRoot } = await this.resolveSafePath(rawFolder, {
      allowEmpty: true,
    });
    let dirStat: Awaited<ReturnType<typeof fs.lstat>>;
    try {
      dirStat = await fs.lstat(absPath);
    } catch (error) {
      const errno = error as NodeJS.ErrnoException;
      if (errno.code === "ENOENT") {
        throw new SidecarError("not_found", "目录不存在。", 404);
      }
      throw error;
    }
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw new SidecarError("invalid_path", "目标路径不是目录。", 400);
    }

    const allFolders: Array<{
      readonly path: string;
      readonly name: string;
      readonly parentPath: string;
      readonly fileCount: number;
      readonly updatedAt: number;
    }> = [];
    const matchedFiles: Array<{
      readonly path: string;
      readonly name: string;
      readonly folder: string;
      readonly extension: string;
      readonly mediaType: LibraryMediaCategory;
      readonly mimeType: string;
      readonly sizeBytes: number;
      readonly updatedAt: number;
      readonly archify?: LibraryEntryArchifyMeta;
    }> = [];
    let totalFiles = 0;
    let totalSizeBytes = 0;

    const folderMatchesPrefix = (fileFolder: string): boolean => {
      if (!relPath) return true;
      return fileFolder === relPath || fileFolder.startsWith(`${relPath}/`);
    };

    const walk = async (absDir: string, relPrefix: string): Promise<number> => {
      let subtreeFiles = 0;
      const dirents = await fs.readdir(absDir, { withFileTypes: true }).catch(() => []);
      for (const dirent of dirents) {
        if (dirent.name.startsWith(".") || dirent.isSymbolicLink()) continue;
        const childAbs = path.join(absDir, dirent.name);
        const childRel = relPrefix ? `${relPrefix}/${dirent.name}` : dirent.name;
        if (dirent.isDirectory()) {
          const stat = await fs.stat(childAbs).catch(() => null);
          if (!stat) continue;
          const childCount = await walk(childAbs, childRel);
          subtreeFiles += childCount;
          allFolders.push({
            path: childRel,
            name: dirent.name,
            parentPath: relPrefix,
            fileCount: childCount,
            updatedAt: Math.round(stat.mtimeMs),
          });
        } else if (dirent.isFile() && isAllowedLibraryFileName(dirent.name)) {
          const stat = await fs.stat(childAbs).catch(() => null);
          if (!stat) continue;
          subtreeFiles += 1;
          totalFiles += 1;
          totalSizeBytes += stat.size;
          if (folderMatchesPrefix(relPrefix)) {
            const ext = fileExtensionOf(dirent.name);
            const archify =
              ext === ".html" || ext === ".htm"
                ? await this.#detectLibraryArchifyMeta(childAbs, childRel, stat.size, stat.mtimeMs)
                : undefined;
            matchedFiles.push({
              path: childRel,
              name: dirent.name,
              folder: relPrefix,
              extension: ext,
              mediaType: getLibraryMediaCategory(ext) ?? "text",
              mimeType: getLibraryMimeType(ext),
              sizeBytes: stat.size,
              updatedAt: Math.round(stat.mtimeMs),
              ...(archify ? { archify } : {}),
            });
          }
        }
      }
      return subtreeFiles;
    };

    await walk(realRoot, "");
    allFolders.sort((a, b) => a.path.localeCompare(b.path, "zh-CN"));
    matchedFiles.sort((a, b) => b.updatedAt - a.updatedAt || a.path.localeCompare(b.path, "zh-CN"));
    return {
      folders: allFolders,
      files: matchedFiles,
      totalFiles,
      totalSizeBytes,
    };
  }

  async listAllIndexableFiles(): Promise<
    readonly {
      readonly relPath: string;
      readonly absPath: string;
      readonly name: string;
      readonly folder: string;
      readonly ext: string;
      readonly mediaType: LibraryMediaCategory;
      readonly mimeType: string;
      readonly sizeBytes: number;
      readonly mtimeMs: number;
    }[]
  > {
    const realRoot = await this.ensureRoot();
    const files: Array<{
      readonly relPath: string;
      readonly absPath: string;
      readonly name: string;
      readonly folder: string;
      readonly ext: string;
      readonly mediaType: LibraryMediaCategory;
      readonly mimeType: string;
      readonly sizeBytes: number;
      readonly mtimeMs: number;
    }> = [];

    const walk = async (absDir: string, relPrefix: string): Promise<void> => {
      const dirents = await fs.readdir(absDir, { withFileTypes: true }).catch(() => []);
      for (const dirent of dirents) {
        if (dirent.name.startsWith(".") || dirent.isSymbolicLink()) continue;
        const childAbs = path.join(absDir, dirent.name);
        const childRel = relPrefix ? `${relPrefix}/${dirent.name}` : dirent.name;
        if (dirent.isDirectory()) {
          await walk(childAbs, childRel);
        } else if (dirent.isFile() && isAllowedLibraryFileName(dirent.name)) {
          const stat = await fs.stat(childAbs).catch(() => null);
          if (!stat) continue;
          const ext = fileExtensionOf(dirent.name);
          files.push({
            relPath: childRel,
            absPath: childAbs,
            name: dirent.name,
            folder: relPrefix,
            ext,
            mediaType: getLibraryMediaCategory(ext) ?? "text",
            mimeType: getLibraryMimeType(ext),
            sizeBytes: stat.size,
            mtimeMs: stat.mtimeMs,
          });
        }
      }
    };

    await walk(realRoot, "");
    files.sort((a, b) => a.relPath.localeCompare(b.relPath));
    return files;
  }

  async resolveExistingFile(rawPath: string): Promise<{
    readonly relPath: string;
    readonly absPath: string;
    readonly name: string;
    readonly ext: string;
    readonly mediaType: LibraryMediaCategory;
    readonly mimeType: string;
    readonly sizeBytes: number;
    readonly mtimeMs: number;
  }> {
    const { relPath, absPath, realRoot } = await this.resolveSafePath(rawPath, {
      allowEmpty: false,
    });
    const name = path.posix.basename(relPath);
    assertAllowedLibraryFileName(name);

    let stat: Awaited<ReturnType<typeof fs.lstat>>;
    try {
      stat = await fs.lstat(absPath);
    } catch (error) {
      const errno = error as NodeJS.ErrnoException;
      if (errno.code === "ENOENT") {
        throw new SidecarError("not_found", `本地资料文件不存在：${relPath}`, 404);
      }
      throw error;
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new SidecarError("invalid_path", "目标不是有效的资料文件。", 400);
    }
    const realAbs = await fs.realpath(absPath);
    if (!isWithinRoot(realAbs, realRoot)) {
      throw new SidecarError("invalid_path", "目标路径解析后超出资料库根目录。", 400);
    }
    const ext = fileExtensionOf(name);
    const mediaType = getLibraryMediaCategory(ext) ?? "text";
    return {
      relPath,
      absPath: realAbs,
      name,
      ext,
      mediaType,
      mimeType: getLibraryMimeType(ext),
      sizeBytes: stat.size,
      mtimeMs: stat.mtimeMs,
    };
  }

  async saveUploadedStream(input: {
    readonly request: IncomingMessage;
    readonly rawFileName: string | null | undefined;
    readonly folder?: string;
    readonly overwrite?: boolean;
  }): Promise<{ readonly file: LibraryEntry; readonly overwritten: boolean }> {
    const fileName = sanitizeLibraryFileName(input.rawFileName);
    assertAllowedLibraryFileName(fileName);
    const mediaType = getLibraryMediaCategory(fileName) ?? "text";

    const rawContentLength = input.request.headers["content-length"];
    if (typeof rawContentLength === "string" && /^\d+$/u.test(rawContentLength.trim())) {
      const declaredLength = Number(rawContentLength.trim());
      if (declaredLength === 0) {
        throw new SidecarError("empty_upload", "不能上传空文件。", 400);
      }
      if (declaredLength > MAX_LIBRARY_UPLOAD_BYTES) {
        throw new SidecarError("payload_too_large", "单个文件大小不能超过 200 MiB。", 413);
      }
    }

    const { relPath: folderRel, absPath: targetDir } = await this.ensureFolder(input.folder ?? "");
    const partPath = path.join(targetDir, `.t3-upload-${randomUUID()}.part`);
    const writeStream = createWriteStream(partPath, { flags: "wx", mode: 0o600 });

    let sizeBytes = 0;
    let sniffedBytes = 0;
    let streamError: Error | null = null;
    writeStream.once("error", (err) => {
      streamError = err;
    });

    try {
      for await (const rawChunk of input.request) {
        if (streamError) throw streamError;
        const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk as string);
        if (chunk.byteLength === 0) continue;

        sizeBytes += chunk.byteLength;
        if (sizeBytes > MAX_LIBRARY_UPLOAD_BYTES) {
          throw new SidecarError("payload_too_large", "单个文件大小不能超过 200 MiB。", 413);
        }

        if (mediaType === "text" && sniffedBytes < BINARY_SNIFF_BYTES) {
          const remaining = BINARY_SNIFF_BYTES - sniffedBytes;
          const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
          if (containsNulByte(slice)) {
            throw new SidecarError("unsupported_file_type", UNSUPPORTED_FILE_TYPE_MESSAGE, 400);
          }
          sniffedBytes += slice.byteLength;
        }

        if (!writeStream.write(chunk)) {
          await new Promise<void>((resolve, reject) => {
            const cleanup = () => {
              writeStream.off("drain", onDrain);
              writeStream.off("error", onErr);
              writeStream.off("close", onClose);
            };
            const onDrain = () => {
              cleanup();
              resolve();
            };
            const onErr = (err: Error) => {
              cleanup();
              reject(err);
            };
            const onClose = () => {
              cleanup();
              reject(new Error("Upload write stream closed prematurely."));
            };
            writeStream.once("drain", onDrain);
            writeStream.once("error", onErr);
            writeStream.once("close", onClose);
          });
        }
      }
      if (streamError) throw streamError;
      await new Promise<void>((resolve, reject) => {
        const cleanup = () => {
          writeStream.off("error", onErr);
          writeStream.off("finish", onFinish);
        };
        const onErr = (err: Error) => {
          cleanup();
          reject(err);
        };
        const onFinish = () => {
          cleanup();
          resolve();
        };
        writeStream.once("error", onErr);
        writeStream.once("finish", onFinish);
        writeStream.end();
      });

      if (sizeBytes === 0) {
        throw new SidecarError("empty_upload", "不能上传空文件。", 400);
      }

      return await this.#commitTempFile({
        partPath,
        targetDir,
        folderRel,
        fileName,
        overwrite: input.overwrite === true,
      });
    } catch (error) {
      writeStream.destroy();
      await fs.rm(partPath, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  async saveTextFile(input: {
    readonly fileName: string;
    readonly content: string;
    readonly folder?: string;
    readonly overwrite?: boolean;
  }): Promise<{ readonly file: LibraryEntry; readonly overwritten: boolean }> {
    const fileName = sanitizeLibraryFileName(input.fileName);
    assertAllowedLibraryFileName(fileName);
    const buffer = Buffer.from(input.content, "utf8");
    if (buffer.byteLength === 0) {
      throw new SidecarError("empty_upload", "不能写入空文件。", 400);
    }
    if (buffer.byteLength > MAX_LIBRARY_UPLOAD_BYTES) {
      throw new SidecarError("payload_too_large", "单个文件大小不能超过 200 MiB。", 413);
    }
    if (containsNulByte(buffer)) {
      throw new SidecarError("unsupported_file_type", UNSUPPORTED_FILE_TYPE_MESSAGE, 400);
    }

    const { relPath: folderRel, absPath: targetDir } = await this.ensureFolder(input.folder ?? "");
    const partPath = path.join(targetDir, `.t3-upload-${randomUUID()}.part`);
    try {
      await fs.writeFile(partPath, buffer, { mode: 0o600 });
      return await this.#commitTempFile({
        partPath,
        targetDir,
        folderRel,
        fileName,
        overwrite: input.overwrite === true,
      });
    } catch (error) {
      await fs.rm(partPath, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  /**
   * Atomically overwrites an existing (or target) text file at an exact relative library path.
   * Strictly validates relative path, rejects symlinks along the path or at the target, and uses
   * temporary-file + rename replacement.
   */
  async overwriteTextFile(rawRelPath: string, content: string): Promise<LibraryEntry> {
    const { relPath, absPath, realRoot } = await this.resolveSafePath(rawRelPath, {
      allowEmpty: false,
    });
    const fileName = sanitizeLibraryFileName(path.posix.basename(relPath));
    assertAllowedLibraryFileName(fileName);
    const buffer = Buffer.from(content, "utf8");
    if (buffer.byteLength === 0) {
      throw new SidecarError("empty_upload", "不能写入空文件。", 400);
    }
    if (buffer.byteLength > MAX_LIBRARY_UPLOAD_BYTES) {
      throw new SidecarError("payload_too_large", "单个文件大小不能超过 200 MiB。", 413);
    }
    if (containsNulByte(buffer)) {
      throw new SidecarError("unsupported_file_type", UNSUPPORTED_FILE_TYPE_MESSAGE, 400);
    }

    const folderRel = parentPosixPath(relPath);
    const { absPath: targetDir } = await this.ensureFolder(folderRel);
    const destPath = path.join(targetDir, fileName);
    if (!isWithinRoot(destPath, realRoot) || path.resolve(destPath) !== path.resolve(absPath)) {
      throw new SidecarError("invalid_path", "目标路径校验失败。", 400);
    }

    try {
      const existing = await fs.lstat(destPath);
      if (existing.isSymbolicLink()) {
        throw new SidecarError("invalid_path", "资料库不允许覆盖符号链接文件。", 400);
      }
      if (!existing.isFile()) {
        throw new SidecarError("file_exists", "目标路径存在同名目录。", 409, {
          conflict: true,
        });
      }
    } catch (error) {
      if (error instanceof SidecarError) throw error;
      const errno = error as NodeJS.ErrnoException;
      if (errno.code !== "ENOENT") throw error;
    }

    const partPath = path.join(targetDir, `.t3-upload-${randomUUID()}.part`);
    try {
      await fs.writeFile(partPath, buffer, { mode: 0o600 });
      const committed = await this.#commitTempFile({
        partPath,
        targetDir,
        folderRel,
        fileName,
        overwrite: true,
      });
      await this.markArchifyBlueprintStale(relPath);
      return committed.file;
    } catch (error) {
      await fs.rm(partPath, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  /**
   * Computes controlled sibling paths under `.archify-blueprints/` for a validated HTML relative
   * path without passing `.archify-blueprints` through public `validateLibraryRelativePath`.
   */
  async #blueprintPathFor(htmlRelPath: string): Promise<ArchifyBlueprintPaths> {
    const resolved = await this.resolveSafePath(htmlRelPath, { allowEmpty: false });
    const parentDir = path.dirname(resolved.absPath);
    const baseName = path.posix.basename(resolved.relPath);
    const dirAbs = path.join(parentDir, ARCHIFY_BLUEPRINTS_DIR);
    const jsonAbs = path.join(dirAbs, `${baseName}.json`);
    const mdAbs = path.join(dirAbs, `${baseName}.md`);
    const metaAbs = path.join(dirAbs, `${baseName}.meta.json`);
    if (
      !isWithinRoot(dirAbs, resolved.realRoot) ||
      !isWithinRoot(jsonAbs, resolved.realRoot) ||
      !isWithinRoot(mdAbs, resolved.realRoot) ||
      !isWithinRoot(metaAbs, resolved.realRoot)
    ) {
      throw new SidecarError("invalid_path", "蓝图路径超出资料库根目录范围。", 400);
    }
    return {
      relPath: resolved.relPath,
      absPath: resolved.absPath,
      realRoot: resolved.realRoot,
      dirAbs,
      jsonAbs,
      mdAbs,
      metaAbs,
    };
  }

  async #readStoredBlueprintMeta(metaAbs: string): Promise<StoredBlueprintMeta | null> {
    try {
      const stat = await fs.lstat(metaAbs);
      if (stat.isSymbolicLink() || !stat.isFile() || stat.size > 16 * 1024) return null;
      const raw = await fs.readFile(metaAbs, "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (!isRecord(parsed)) return null;
      const status =
        parsed.status === "fresh" || parsed.status === "stale" ? parsed.status : undefined;
      const format =
        parsed.format === "json" || parsed.format === "markdown" ? parsed.format : undefined;
      const pairing =
        parsed.pairing === "verified" || parsed.pairing === "weak"
          ? parsed.pairing
          : parsed.pairing === null
            ? null
            : undefined;
      const updatedAt = typeof parsed.updatedAt === "number" ? parsed.updatedAt : undefined;
      return {
        ...(status !== undefined ? { status } : {}),
        ...(format !== undefined ? { format } : {}),
        ...(pairing !== undefined ? { pairing } : {}),
        ...(updatedAt !== undefined ? { updatedAt } : {}),
      };
    } catch {
      return null;
    }
  }

  async #writeBlueprintAtomic(dirAbs: string, targetAbs: string, data: Buffer): Promise<void> {
    const tmpPath = path.join(dirAbs, `.t3-bp-${randomUUID()}.tmp`);
    try {
      await fs.writeFile(tmpPath, data, { mode: 0o600 });
      await fs.rename(tmpPath, targetAbs);
    } catch (error) {
      await fs.rm(tmpPath, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  async #detectLibraryArchifyMeta(
    absPath: string,
    relPath: string,
    sizeBytes: number,
    mtimeMs: number,
  ): Promise<LibraryEntryArchifyMeta | undefined> {
    let inspected;
    try {
      inspected = await inspectArchifyHtmlFile(absPath, { sizeBytes, mtimeMs });
    } catch {
      return undefined;
    }
    if (!inspected.detection.isArchify || !inspected.detection.kind) {
      return undefined;
    }
    const bpStat = await this.getArchifyBlueprintStat(relPath).catch(() => null);
    const blueprintStatus: ArchifyBlueprintStatus = bpStat?.status ?? "missing";
    return {
      isArchify: true,
      kind: inspected.detection.kind,
      hasBlueprint: blueprintStatus !== "missing",
      blueprintStatus,
    };
  }

  async getArchifyBlueprintStat(rawHtmlRelPath: string): Promise<LibraryArchifyBlueprintStat> {
    const bp = await this.#blueprintPathFor(rawHtmlRelPath);
    try {
      const dirStat = await fs.lstat(bp.dirAbs);
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
        return {
          status: "missing",
          format: null,
          pairing: null,
          sizeBytes: 0,
          mtimeMs: null,
          absPath: null,
        };
      }
      const realDir = await fs.realpath(bp.dirAbs);
      if (!isWithinRoot(realDir, bp.realRoot)) {
        return {
          status: "missing",
          format: null,
          pairing: null,
          sizeBytes: 0,
          mtimeMs: null,
          absPath: null,
        };
      }
    } catch {
      return {
        status: "missing",
        format: null,
        pairing: null,
        sizeBytes: 0,
        mtimeMs: null,
        absPath: null,
      };
    }

    let bpAbs: string | null = null;
    let format: ArchifyBlueprintFormat | null = null;
    let bpStat: Awaited<ReturnType<typeof fs.lstat>> | null = null;

    for (const candidate of [
      { abs: bp.jsonAbs, fmt: "json" as const },
      { abs: bp.mdAbs, fmt: "markdown" as const },
    ]) {
      try {
        const st = await fs.lstat(candidate.abs);
        if (!st.isSymbolicLink() && st.isFile()) {
          const realCandidate = await fs.realpath(candidate.abs);
          if (isWithinRoot(realCandidate, bp.realRoot)) {
            bpAbs = realCandidate;
            format = candidate.fmt;
            bpStat = st;
            break;
          }
        }
      } catch {
        // Not present; try next format.
      }
    }

    if (!bpAbs || !format || !bpStat) {
      return {
        status: "missing",
        format: null,
        pairing: null,
        sizeBytes: 0,
        mtimeMs: null,
        absPath: null,
      };
    }

    const meta = await this.#readStoredBlueprintMeta(bp.metaAbs);
    const status: ArchifyBlueprintStatus = meta?.status === "stale" ? "stale" : "fresh";
    return {
      status,
      format: meta?.format ?? format,
      pairing: meta?.pairing ?? null,
      sizeBytes: bpStat.size,
      mtimeMs: bpStat.mtimeMs,
      absPath: bpAbs,
    };
  }

  async readArchifyBlueprint(rawHtmlRelPath: string): Promise<LibraryArchifyBlueprintReadResult> {
    const htmlInfo = await this.resolveExistingFile(rawHtmlRelPath);
    const stat = await this.getArchifyBlueprintStat(htmlInfo.relPath);
    if (stat.status === "missing" || !stat.absPath || !stat.format) {
      return {
        path: htmlInfo.relPath,
        status: "missing",
        format: null,
        pairing: null,
        content: null,
        sizeBytes: 0,
        mtimeMs: null,
        absPath: null,
      };
    }
    if (stat.sizeBytes > MAX_ARCHIFY_BLUEPRINT_BYTES) {
      throw new SidecarError("payload_too_large", "配对蓝图文件超过 2 MB 上限。", 413);
    }
    const raw = await fs.readFile(stat.absPath);
    if (containsNulByte(raw)) {
      throw new SidecarError("unsupported_file_type", "配对蓝图文件包含非法二进制字节。", 400);
    }
    return {
      path: htmlInfo.relPath,
      status: stat.status,
      format: stat.format,
      pairing: stat.pairing,
      content: raw.toString("utf8"),
      sizeBytes: stat.sizeBytes,
      mtimeMs: stat.mtimeMs,
      absPath: stat.absPath,
    };
  }

  async markArchifyBlueprintStale(rawHtmlRelPath: string): Promise<boolean> {
    const stat = await this.getArchifyBlueprintStat(rawHtmlRelPath);
    if (stat.status === "missing" || !stat.format) return false;
    const bp = await this.#blueprintPathFor(rawHtmlRelPath);
    const payload: StoredBlueprintMeta = {
      status: "stale",
      format: stat.format,
      pairing: stat.pairing,
      updatedAt: Date.now(),
    };
    await this.#writeBlueprintAtomic(
      bp.dirAbs,
      bp.metaAbs,
      Buffer.from(`${JSON.stringify(payload, null, 2)}\n`, "utf8"),
    );
    return true;
  }

  async saveArchifyBundle(input: {
    readonly htmlContent: string;
    readonly kind: ArchifyKind;
    readonly blueprintContent?: string | null;
    readonly blueprintFormat?: ArchifyBlueprintFormat | null;
    readonly blueprintPairing?: ArchifyBlueprintPairing | null;
    readonly folder?: string;
    readonly name?: string;
  }): Promise<{
    readonly entry: LibraryEntry;
    readonly hasBlueprint: boolean;
    readonly blueprintPath: string | null;
    readonly blueprintPairing: ArchifyBlueprintPairing | null;
  }> {
    const htmlBuffer = Buffer.from(input.htmlContent, "utf8");
    if (htmlBuffer.byteLength === 0) {
      throw new SidecarError("empty_upload", "不能写入空 HTML 文件。", 400);
    }
    if (htmlBuffer.byteLength > MAX_ARCHIFY_HTML_BYTES) {
      throw new SidecarError("payload_too_large", "Archify HTML 文件超过 15 MB 上限。", 413);
    }
    if (containsNulByte(htmlBuffer)) {
      throw new SidecarError("unsupported_file_type", UNSUPPORTED_FILE_TYPE_MESSAGE, 400);
    }

    let blueprintBuffer: Buffer | null = null;
    let blueprintFormat: ArchifyBlueprintFormat | null = null;
    if (typeof input.blueprintContent === "string" && input.blueprintContent.trim().length > 0) {
      blueprintBuffer = Buffer.from(input.blueprintContent, "utf8");
      if (blueprintBuffer.byteLength > MAX_ARCHIFY_BLUEPRINT_BYTES) {
        throw new SidecarError("payload_too_large", "Archify 蓝图内容超过 2 MB 上限。", 413);
      }
      if (containsNulByte(blueprintBuffer)) {
        throw new SidecarError("unsupported_file_type", "蓝图内容包含非法二进制字节。", 400);
      }
      blueprintFormat = input.blueprintFormat ?? "json";
      if (blueprintFormat === "json") {
        try {
          JSON.parse(input.blueprintContent);
        } catch {
          throw new SidecarError("invalid_request", "JSON 蓝图格式无效。", 400);
        }
      }
    }

    const folder = input.folder === undefined ? DEFAULT_ARCHIFY_LIBRARY_FOLDER : input.folder;
    const fileName = sanitizeArchifyBundleFileName(input.name, input.kind);
    const saved = await this.saveTextFile({
      fileName,
      content: input.htmlContent,
      folder,
      overwrite: false,
    });

    let blueprintPath: string | null = null;
    let hasBlueprint = false;
    let blueprintPairing: ArchifyBlueprintPairing | null = null;

    if (blueprintBuffer !== null && blueprintFormat !== null) {
      const bp = await this.#blueprintPathFor(saved.file.path);
      try {
        try {
          const dirStat = await fs.lstat(bp.dirAbs);
          if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
            throw new SidecarError("invalid_path", "蓝图存储目录被非法对象占用。", 409);
          }
        } catch (error) {
          if (error instanceof SidecarError) throw error;
          const errno = error as NodeJS.ErrnoException;
          if (errno.code !== "ENOENT") throw error;
          await fs.mkdir(bp.dirAbs, { recursive: true, mode: 0o700 });
        }
        const realBpDir = await fs.realpath(bp.dirAbs);
        if (!isWithinRoot(realBpDir, bp.realRoot)) {
          throw new SidecarError("invalid_path", "蓝图存储目录超出资料库根目录范围。", 400);
        }
        const targetAbs = blueprintFormat === "markdown" ? bp.mdAbs : bp.jsonAbs;
        const alternateAbs = blueprintFormat === "markdown" ? bp.jsonAbs : bp.mdAbs;
        await this.#writeBlueprintAtomic(bp.dirAbs, targetAbs, blueprintBuffer);
        await fs.rm(alternateAbs, { force: true }).catch(() => undefined);
        blueprintPairing = input.blueprintPairing ?? null;
        const meta: StoredBlueprintMeta = {
          status: "fresh",
          format: blueprintFormat,
          pairing: blueprintPairing,
          updatedAt: Date.now(),
        };
        await this.#writeBlueprintAtomic(
          bp.dirAbs,
          bp.metaAbs,
          Buffer.from(`${JSON.stringify(meta, null, 2)}\n`, "utf8"),
        );
        blueprintPath = await fs.realpath(targetAbs);
        hasBlueprint = true;
      } catch (error) {
        await fs.unlink(bp.absPath).catch(() => undefined);
        throw error;
      }
    }

    const entry: LibraryEntry = {
      ...saved.file,
      archify: {
        isArchify: true,
        kind: input.kind,
        hasBlueprint,
        blueprintStatus: hasBlueprint ? "fresh" : "missing",
      },
    };
    return {
      entry,
      hasBlueprint,
      blueprintPath,
      blueprintPairing,
    };
  }

  async readIndexableText(rawPath: string): Promise<LoadedIndexableLibraryText> {
    return readLibraryIndexableText(this, rawPath);
  }

  async readFileText(rawPath: string): Promise<{
    readonly relPath: string;
    readonly absPath: string;
    readonly name: string;
    readonly ext: string;
    readonly mediaType: "text";
    readonly mimeType: string;
    readonly sizeBytes: number;
    readonly mtimeMs: number;
    readonly text: string;
  }> {
    const info = await this.resolveExistingFile(rawPath);
    if (info.mediaType !== "text") {
      throw new SidecarError("unsupported_file_type", "该文件不是纯文本文档。", 400);
    }
    if (info.sizeBytes > MAX_LIBRARY_UPLOAD_BYTES) {
      throw new SidecarError("payload_too_large", "文件过大，无法读取预览。", 413);
    }
    const raw = await fs.readFile(info.absPath);
    if (containsNulByte(raw)) {
      throw new SidecarError("unsupported_file_type", UNSUPPORTED_FILE_TYPE_MESSAGE, 400);
    }
    return {
      relPath: info.relPath,
      absPath: info.absPath,
      name: info.name,
      ext: info.ext,
      mediaType: "text",
      mimeType: info.mimeType,
      sizeBytes: info.sizeBytes,
      mtimeMs: info.mtimeMs,
      text: raw.toString("utf8"),
    };
  }

  async readFilePreview(rawPath: string, rawMaxChars?: number): Promise<LibraryFilePreview> {
    const info = await this.resolveExistingFile(rawPath);
    if (info.mediaType !== "text") {
      return {
        path: info.relPath,
        name: info.name,
        ext: info.ext,
        mediaType: info.mediaType,
        mimeType: info.mimeType,
        previewableAsText: false,
        sizeBytes: info.sizeBytes,
        mtimeMs: info.mtimeMs,
        totalLines: 0,
        totalChars: 0,
        content: "",
        truncated: false,
      };
    }
    const maxChars =
      typeof rawMaxChars === "number" && Number.isFinite(rawMaxChars)
        ? Math.min(MAX_PREVIEW_MAX_CHARS, Math.max(MIN_PREVIEW_MAX_CHARS, Math.floor(rawMaxChars)))
        : DEFAULT_PREVIEW_MAX_CHARS;
    const loaded = await this.readFileText(rawPath);
    const totalLines = loaded.text.length === 0 ? 0 : loaded.text.split(/\r?\n/u).length;
    const truncated = loaded.text.length > maxChars;
    const content = truncated ? loaded.text.slice(0, maxChars) : loaded.text;
    return {
      path: loaded.relPath,
      name: loaded.name,
      ext: loaded.ext,
      mediaType: "text",
      mimeType: loaded.mimeType,
      previewableAsText: true,
      sizeBytes: loaded.sizeBytes,
      mtimeMs: loaded.mtimeMs,
      totalLines,
      totalChars: loaded.text.length,
      content,
      truncated,
    };
  }

  async renameOrMoveFile(rawPath: string, rawNextPath: string): Promise<LibraryEntry> {
    const src = await this.resolveSafePath(rawPath, { allowEmpty: false });
    const dst = await this.resolveSafePath(rawNextPath, { allowEmpty: false });
    const dstName = path.posix.basename(dst.relPath);
    assertAllowedLibraryFileName(dstName);

    let srcStat: Awaited<ReturnType<typeof fs.lstat>>;
    try {
      srcStat = await fs.lstat(src.absPath);
    } catch (error) {
      const errno = error as NodeJS.ErrnoException;
      if (errno.code === "ENOENT") {
        throw new SidecarError("not_found", "源文件不存在。", 404);
      }
      throw error;
    }
    if (srcStat.isSymbolicLink() || !srcStat.isFile()) {
      throw new SidecarError("invalid_path", "只能重命名或移动普通文件。", 400);
    }

    if (src.relPath === dst.relPath) {
      const ext = fileExtensionOf(dstName);
      return {
        kind: "file",
        name: dstName,
        path: dst.relPath,
        parentPath: parentPosixPath(dst.relPath),
        sizeBytes: srcStat.size,
        mtimeMs: srcStat.mtimeMs,
        ext,
        mediaType: getLibraryMediaCategory(ext) ?? "text",
        mimeType: getLibraryMimeType(ext),
      };
    }

    const dstParent = parentPosixPath(dst.relPath);
    if (dstParent) {
      await this.ensureFolder(dstParent);
    }

    try {
      await fs.lstat(dst.absPath);
      throw new SidecarError("file_exists", "目标路径已存在同名文件或目录。", 409, {
        conflict: true,
      });
    } catch (error) {
      if (error instanceof SidecarError) throw error;
      const errno = error as NodeJS.ErrnoException;
      if (errno.code !== "ENOENT") throw error;
    }

    const srcBp = await this.#blueprintPathFor(src.relPath);
    const dstBp = await this.#blueprintPathFor(dst.relPath);
    const srcBpFiles: Array<{ readonly src: string; readonly dst: string }> = [];
    for (const pair of [
      { src: srcBp.jsonAbs, dst: dstBp.jsonAbs },
      { src: srcBp.mdAbs, dst: dstBp.mdAbs },
      { src: srcBp.metaAbs, dst: dstBp.metaAbs },
    ]) {
      try {
        const st = await fs.lstat(pair.src);
        if (!st.isSymbolicLink() && st.isFile()) {
          srcBpFiles.push(pair);
        }
      } catch {
        // Paired file does not exist.
      }
    }

    await fs.rename(src.absPath, dst.absPath);

    if (srcBpFiles.length > 0) {
      const movedPairs: Array<{ readonly src: string; readonly dst: string }> = [];
      const backedUpDst: Array<{ readonly orig: string; readonly backup: string }> = [];
      try {
        try {
          const dirStat = await fs.lstat(dstBp.dirAbs);
          if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
            throw new SidecarError("blueprint_move_failed", "目标蓝图目录不可用。", 500);
          }
        } catch (error) {
          if (error instanceof SidecarError) throw error;
          const errno = error as NodeJS.ErrnoException;
          if (errno.code !== "ENOENT") throw error;
          await fs.mkdir(dstBp.dirAbs, { recursive: true, mode: 0o700 });
        }
        const realDstBpDir = await fs.realpath(dstBp.dirAbs);
        if (!isWithinRoot(realDstBpDir, dstBp.realRoot)) {
          throw new SidecarError("blueprint_move_failed", "目标蓝图目录超出资料库范围。", 500);
        }

        // Displace any stale leftover blueprint files at destination before moving source files.
        for (const dstCandidate of [dstBp.jsonAbs, dstBp.mdAbs, dstBp.metaAbs]) {
          let existingStat: Awaited<ReturnType<typeof fs.lstat>> | null = null;
          try {
            existingStat = await fs.lstat(dstCandidate);
          } catch (error) {
            const errno = error as NodeJS.ErrnoException;
            if (errno.code === "ENOENT") continue;
            throw error;
          }
          if (existingStat.isSymbolicLink() || !existingStat.isFile()) {
            throw new SidecarError(
              "blueprint_move_failed",
              "目标蓝图路径存在冲突目录或符号链接。",
              500,
            );
          }
          const backupPath = path.join(dstBp.dirAbs, `.t3-bp-backup-${randomUUID()}`);
          await fs.rename(dstCandidate, backupPath);
          backedUpDst.push({ orig: dstCandidate, backup: backupPath });
        }

        for (const pair of srcBpFiles) {
          await fs.rename(pair.src, pair.dst);
          movedPairs.push(pair);
        }

        for (const backup of backedUpDst) {
          await fs.rm(backup.backup, { force: true }).catch(() => undefined);
        }
        if (srcBp.dirAbs !== dstBp.dirAbs) {
          await fs.rmdir(srcBp.dirAbs).catch(() => undefined);
        }
      } catch (bpError) {
        // Roll back moved blueprint files, displaced destination backups, and HTML rename.
        for (let i = movedPairs.length - 1; i >= 0; i -= 1) {
          const pair = movedPairs[i]!;
          await fs.rename(pair.dst, pair.src).catch(() => undefined);
        }
        for (let i = backedUpDst.length - 1; i >= 0; i -= 1) {
          const backup = backedUpDst[i]!;
          await fs.rename(backup.backup, backup.orig).catch(() => undefined);
        }
        await fs.rename(dst.absPath, src.absPath).catch(() => undefined);
        throw bpError;
      }
    }

    const nextStat = await fs.stat(dst.absPath);
    const dstExt = fileExtensionOf(dstName);
    const archify =
      dstExt === ".html" || dstExt === ".htm"
        ? await this.#detectLibraryArchifyMeta(
            dst.absPath,
            dst.relPath,
            nextStat.size,
            nextStat.mtimeMs,
          )
        : undefined;
    return {
      kind: "file",
      name: dstName,
      path: dst.relPath,
      parentPath: dstParent,
      sizeBytes: nextStat.size,
      mtimeMs: nextStat.mtimeMs,
      ext: dstExt,
      mediaType: getLibraryMediaCategory(dstExt) ?? "text",
      mimeType: getLibraryMimeType(dstExt),
      ...(archify ? { archify } : {}),
    };
  }

  async deleteFile(rawPath: string): Promise<{ readonly path: string }> {
    const { relPath, absPath } = await this.resolveSafePath(rawPath, { allowEmpty: false });
    let stat: Awaited<ReturnType<typeof fs.lstat>>;
    try {
      stat = await fs.lstat(absPath);
    } catch (error) {
      const errno = error as NodeJS.ErrnoException;
      if (errno.code === "ENOENT") {
        throw new SidecarError("not_found", "文件不存在。", 404);
      }
      throw error;
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new SidecarError("invalid_path", "目标不是普通文件。", 400);
    }
    const bp = await this.#blueprintPathFor(relPath);
    await fs.unlink(absPath);
    await Promise.all([
      fs.rm(bp.jsonAbs, { force: true }).catch(() => undefined),
      fs.rm(bp.mdAbs, { force: true }).catch(() => undefined),
      fs.rm(bp.metaAbs, { force: true }).catch(() => undefined),
    ]);
    await fs.rmdir(bp.dirAbs).catch(() => undefined);
    return { path: relPath };
  }

  async listHistoricalAttachments(
    options: { readonly maxItems?: number } = {},
  ): Promise<readonly HistoricalAttachmentItem[]> {
    if (!this.#t3StateDir) return [];
    const attachmentsDir = path.join(this.#t3StateDir, "attachments");
    let realAttachmentsDir: string;
    try {
      realAttachmentsDir = await fs.realpath(attachmentsDir);
    } catch {
      return [];
    }

    let dirents: Dirent[];
    try {
      dirents = await fs.readdir(realAttachmentsDir, { withFileTypes: true });
    } catch {
      return [];
    }

    const dbMeta = this.#t3DatabasePath
      ? readHistoricalAttachmentMetadata(this.#t3DatabasePath)
      : {
          byDiskName: new Map<string, AttachmentDbMeta>(),
          byId: new Map<string, AttachmentDbMeta>(),
        };

    const items: HistoricalAttachmentItem[] = [];
    for (const dirent of dirents) {
      if (
        !dirent.isFile() ||
        dirent.isSymbolicLink() ||
        dirent.name.startsWith(".") ||
        dirent.name.startsWith("pending-") ||
        dirent.name.endsWith(".part")
      ) {
        continue;
      }

      const absFile = path.join(realAttachmentsDir, dirent.name);
      const realFile = await fs.realpath(absFile).catch(() => null);
      if (!realFile || !isWithinRoot(realFile, realAttachmentsDir)) continue;

      const stat = await fs.stat(realFile).catch(() => null);
      if (!stat || !stat.isFile() || stat.size === 0 || stat.size > MAX_LIBRARY_UPLOAD_BYTES) {
        continue;
      }

      const extFromDisk = path.extname(dirent.name);
      const idFromDisk = extFromDisk ? dirent.name.slice(0, -extFromDisk.length) : dirent.name;
      const meta = dbMeta.byDiskName.get(dirent.name) ?? dbMeta.byId.get(idFromDisk) ?? null;
      const rawDisplayName = meta?.name?.trim() || dirent.name;
      const displayName =
        getLibraryMediaCategory(rawDisplayName) !== null
          ? rawDisplayName
          : extFromDisk && getLibraryMediaCategory(dirent.name) !== null
            ? `${rawDisplayName}${extFromDisk}`
            : rawDisplayName;

      if (isSelfGeneratedLibraryAttachmentName(displayName)) continue;

      const mediaType = getLibraryMediaCategory(displayName);
      if (!mediaType) continue;

      if (mediaType === "text") {
        const head = await readHeadBytes(realFile, BINARY_SNIFF_BYTES).catch(() => null);
        if (!head || containsNulByte(head)) continue;
      }

      const ext = fileExtensionOf(displayName);
      items.push({
        attachmentId: meta?.attachmentId ?? dirent.name,
        diskName: dirent.name,
        name: displayName,
        ext,
        mediaType,
        mimeType: getLibraryMimeType(ext),
        sizeBytes: stat.size,
        mtimeMs: stat.mtimeMs,
        threadId: meta?.threadId ?? null,
        threadTitle: meta?.threadTitle ?? null,
        createdAt: meta?.createdAt ?? null,
      });
    }

    items.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const maxItems = options.maxItems ?? MAX_HISTORICAL_ATTACHMENTS;
    return Number.isFinite(maxItems) ? items.slice(0, maxItems) : items;
  }

  async resolveHistoricalAttachmentFile(rawAttachmentId: string): Promise<{
    readonly absPath: string;
    readonly diskName: string;
    readonly name: string;
    readonly mediaType: LibraryMediaCategory;
    readonly mimeType: string;
    readonly sizeBytes: number;
  }> {
    if (
      typeof rawAttachmentId !== "string" ||
      rawAttachmentId.trim() === "" ||
      rawAttachmentId.length > 512 ||
      /[\u0000-\u001f\u007f/\\]/u.test(rawAttachmentId)
    ) {
      throw new SidecarError("invalid_request", "无效的历史附件 ID。", 400);
    }
    const requestedId = rawAttachmentId.trim();
    if (requestedId === "." || requestedId === "..") {
      throw new SidecarError("invalid_request", "无效的历史附件 ID。", 400);
    }
    if (!this.#t3StateDir) {
      throw new SidecarError("not_found", "历史附件不存在。", 404);
    }
    const attachmentsDir = path.join(this.#t3StateDir, "attachments");
    const realAttachmentsDir = await fs.realpath(attachmentsDir).catch(() => null);
    if (!realAttachmentsDir) {
      throw new SidecarError("not_found", "历史附件不存在。", 404);
    }

    const available = await this.listHistoricalAttachments({ maxItems: Number.POSITIVE_INFINITY });
    const match = matchHistoricalAttachment(available, requestedId);
    if (!match || path.basename(match.diskName) !== match.diskName) {
      throw new SidecarError("not_found", "历史附件不存在或不支持预览。", 404);
    }

    const srcAbs = path.join(realAttachmentsDir, match.diskName);
    let lstat: Awaited<ReturnType<typeof fs.lstat>>;
    try {
      lstat = await fs.lstat(srcAbs);
    } catch (error) {
      const errno = error as NodeJS.ErrnoException;
      if (errno.code === "ENOENT") {
        throw new SidecarError("not_found", "历史附件不存在。", 404);
      }
      throw error;
    }
    if (lstat.isSymbolicLink() || !lstat.isFile()) {
      throw new SidecarError("not_found", "历史附件不存在。", 404);
    }

    const realSrc = await fs.realpath(srcAbs).catch(() => null);
    if (!realSrc || !isWithinRoot(realSrc, realAttachmentsDir)) {
      throw new SidecarError("not_found", "历史附件不存在。", 404);
    }

    const stat = await fs.stat(realSrc).catch(() => null);
    if (!stat || !stat.isFile() || stat.size === 0 || stat.size > MAX_LIBRARY_UPLOAD_BYTES) {
      throw new SidecarError("not_found", "历史附件不存在。", 404);
    }

    return {
      absPath: realSrc,
      diskName: match.diskName,
      name: match.name,
      mediaType: match.mediaType,
      mimeType: match.mimeType,
      sizeBytes: stat.size,
    };
  }

  async importHistoricalAttachments(input: {
    readonly attachmentIds: readonly string[];
    readonly folder?: string;
    readonly nameOverrides?: Readonly<Record<string, string>>;
  }): Promise<ImportedAttachmentsResult> {
    if (!Array.isArray(input.attachmentIds) || input.attachmentIds.length === 0) {
      throw new SidecarError("invalid_request", "请至少选择一个历史附件。", 400);
    }
    if (input.attachmentIds.length > MAX_IMPORT_BATCH_SIZE) {
      throw new SidecarError(
        "invalid_request",
        `单次最多导入 ${String(MAX_IMPORT_BATCH_SIZE)} 个历史附件。`,
        400,
      );
    }

    const available = await this.listHistoricalAttachments({ maxItems: Number.POSITIVE_INFINITY });
    const byId = new Map<string, HistoricalAttachmentItem>();
    const byDiskName = new Map<string, HistoricalAttachmentItem>();
    const byDiskStem = new Map<string, HistoricalAttachmentItem>();
    for (const item of available) {
      byId.set(item.attachmentId, item);
      byDiskName.set(item.diskName, item);
      const ext = path.extname(item.diskName);
      const stem = ext ? item.diskName.slice(0, -ext.length) : item.diskName;
      if (stem && !byDiskStem.has(stem)) {
        byDiskStem.set(stem, item);
      }
    }

    const { relPath: folderRel, absPath: targetDir } = await this.ensureFolder(input.folder ?? "");
    const attachmentsDir = this.#t3StateDir ? path.join(this.#t3StateDir, "attachments") : null;
    const realAttachmentsDir = attachmentsDir
      ? await fs.realpath(attachmentsDir).catch(() => null)
      : null;

    const imported: LibraryEntry[] = [];
    const skipped: { readonly attachmentId: string; readonly reason: string }[] = [];
    const seen = new Set<string>();

    for (const rawId of input.attachmentIds) {
      if (typeof rawId !== "string" || rawId.trim() === "") continue;
      const requestedId = rawId.trim();
      if (seen.has(requestedId)) continue;
      seen.add(requestedId);

      const match =
        byId.get(requestedId) ?? byDiskName.get(requestedId) ?? byDiskStem.get(requestedId);
      if (!match || !realAttachmentsDir) {
        skipped.push({
          attachmentId: requestedId,
          reason: "附件不存在或不是资料库支持的文件格式。",
        });
        continue;
      }

      const srcAbs = path.join(realAttachmentsDir, match.diskName);
      const realSrc = await fs.realpath(srcAbs).catch(() => null);
      if (!realSrc || !isWithinRoot(realSrc, realAttachmentsDir)) {
        skipped.push({ attachmentId: requestedId, reason: "附件路径校验失败。" });
        continue;
      }

      const overrideName = input.nameOverrides?.[requestedId]?.trim();
      const rawTargetName = overrideName || match.name;
      const targetDisplayName =
        getLibraryMediaCategory(rawTargetName) !== null
          ? rawTargetName
          : match.ext && getLibraryMediaCategory(`${rawTargetName}${match.ext}`) !== null
            ? `${rawTargetName}${match.ext}`
            : rawTargetName;

      let safeName: string;
      try {
        safeName = sanitizeLibraryFileName(targetDisplayName);
        assertAllowedLibraryFileName(safeName);
      } catch {
        skipped.push({ attachmentId: requestedId, reason: "文件名不符合资料库格式要求。" });
        continue;
      }

      const partPath = path.join(targetDir, `.t3-upload-${randomUUID()}.part`);
      try {
        await fs.copyFile(realSrc, partPath);
        await fs.chmod(partPath, 0o600).catch(() => undefined);
        const committed = await this.#commitTempFile({
          partPath,
          targetDir,
          folderRel,
          fileName: safeName,
          overwrite: false,
        });
        imported.push(committed.file);
      } catch (error) {
        await fs.rm(partPath, { force: true }).catch(() => undefined);
        skipped.push({
          attachmentId: requestedId,
          reason: error instanceof SidecarError ? error.message : "复制附件失败。",
        });
      }
    }

    return { imported, skipped };
  }

  async #commitTempFile(input: {
    readonly partPath: string;
    readonly targetDir: string;
    readonly folderRel: string;
    readonly fileName: string;
    readonly overwrite: boolean;
  }): Promise<{ readonly file: LibraryEntry; readonly overwritten: boolean }> {
    if (input.overwrite) {
      const destPath = path.join(input.targetDir, input.fileName);
      let existed = false;
      try {
        const existing = await fs.lstat(destPath);
        if (existing.isSymbolicLink() || existing.isDirectory()) {
          throw new SidecarError("file_exists", "目标路径存在同名目录或符号链接。", 409, {
            conflict: true,
          });
        }
        existed = true;
      } catch (error) {
        if (error instanceof SidecarError) throw error;
        const errno = error as NodeJS.ErrnoException;
        if (errno.code !== "ENOENT") throw error;
      }
      await fs.rename(input.partPath, destPath);
      const stat = await fs.stat(destPath);
      const relPath = input.folderRel ? `${input.folderRel}/${input.fileName}` : input.fileName;
      if (existed) {
        await this.markArchifyBlueprintStale(relPath).catch(() => undefined);
      }
      const ext = fileExtensionOf(input.fileName);
      return {
        file: {
          kind: "file",
          name: input.fileName,
          path: relPath,
          parentPath: input.folderRel,
          sizeBytes: stat.size,
          mtimeMs: stat.mtimeMs,
          ext,
          mediaType: getLibraryMediaCategory(ext) ?? "text",
          mimeType: getLibraryMimeType(ext),
        },
        overwritten: existed,
      };
    }

    for (let attempt = 1; attempt <= 999; attempt += 1) {
      const candidateName = dedupCandidateName(input.fileName, attempt);
      const destPath = path.join(input.targetDir, candidateName);
      try {
        await fs.link(input.partPath, destPath);
        await fs.unlink(input.partPath).catch(() => undefined);
        const stat = await fs.stat(destPath);
        const relPath = input.folderRel ? `${input.folderRel}/${candidateName}` : candidateName;
        const ext = fileExtensionOf(candidateName);
        return {
          file: {
            kind: "file",
            name: candidateName,
            path: relPath,
            parentPath: input.folderRel,
            sizeBytes: stat.size,
            mtimeMs: stat.mtimeMs,
            ext,
            mediaType: getLibraryMediaCategory(ext) ?? "text",
            mimeType: getLibraryMimeType(ext),
          },
          overwritten: false,
        };
      } catch (error) {
        const errno = error as NodeJS.ErrnoException;
        if (errno.code === "EEXIST") continue;
        throw error;
      }
    }

    throw new SidecarError("file_exists", "同名文件过多，请重命名后再上传。", 409, {
      conflict: true,
    });
  }

  async #countFilesUnder(absDir: string): Promise<number> {
    let count = 0;
    const dirents = await fs.readdir(absDir, { withFileTypes: true }).catch(() => []);
    for (const dirent of dirents) {
      if (dirent.name.startsWith(".") || dirent.isSymbolicLink()) continue;
      const childAbs = path.join(absDir, dirent.name);
      if (dirent.isDirectory()) {
        count += await this.#countFilesUnder(childAbs);
      } else if (dirent.isFile() && isAllowedLibraryFileName(dirent.name)) {
        count += 1;
      }
    }
    return count;
  }

  async #scanStats(realRoot: string): Promise<{
    readonly fileCount: number;
    readonly folderCount: number;
    readonly totalBytes: number;
    readonly allFolders: readonly string[];
  }> {
    let fileCount = 0;
    let folderCount = 0;
    let totalBytes = 0;
    const allFolders: string[] = [];

    const walk = async (absDir: string, relPrefix: string): Promise<void> => {
      const dirents = await fs.readdir(absDir, { withFileTypes: true }).catch(() => []);
      for (const dirent of dirents) {
        if (dirent.name.startsWith(".") || dirent.isSymbolicLink()) continue;
        const childAbs = path.join(absDir, dirent.name);
        const childRel = relPrefix ? `${relPrefix}/${dirent.name}` : dirent.name;
        if (dirent.isDirectory()) {
          folderCount += 1;
          allFolders.push(childRel);
          await walk(childAbs, childRel);
        } else if (dirent.isFile() && isAllowedLibraryFileName(dirent.name)) {
          const stat = await fs.stat(childAbs).catch(() => null);
          if (!stat) continue;
          fileCount += 1;
          totalBytes += stat.size;
        }
      }
    };

    await walk(realRoot, "");
    allFolders.sort((a, b) => a.localeCompare(b, "zh-CN"));
    return { fileCount, folderCount, totalBytes, allFolders };
  }
}
