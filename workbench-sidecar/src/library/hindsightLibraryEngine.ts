import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import { DEFAULT_LIBRARY_KNOWLEDGE_BANK_ID } from "../config.ts";
import { SidecarError } from "../errors.ts";
import type {
  HindsightClient,
  HindsightKnowledgeBankInfo,
  HindsightKnowledgeDocument,
  HindsightKnowledgePassageMedia,
  HindsightKnowledgeSearchResult,
  HindsightKnowledgeTextItem,
} from "../memory/hindsightClient.ts";
import { isRecord } from "../util.ts";
import { encodeLibraryMentionItemId } from "./mentions.ts";
import {
  LibraryStorage,
  getLibraryMediaCategory,
  getLibraryMimeType,
  validateLibraryRelativePath,
} from "./storage.ts";
import {
  LIBRARY_MEDIA_CATEGORIES,
  LIBRARY_SEARCH_BUDGETS,
  type LibraryDocumentsByMediaType,
  type LibraryIndexState,
  type LibraryMediaCategory,
  type LibrarySearchBudget,
  type LibrarySearchHit,
  type LibrarySearchResponse,
  type LibraryStatusResponse,
} from "./types.ts";

export const LIBRARY_SYNC_MANIFEST_FILENAME = ".hindsight-kb-sync.json";
export const LIBRARY_SYNC_INDEX_FORMAT_VERSION = 2;
// Ingest text files one at a time to avoid peak memory spikes in local Hindsight embedding workers.
const TEXT_INGEST_BATCH_SIZE = 1;
const DEFAULT_SEARCH_LIMIT = 10;
const MAX_SEARCH_LIMIT = 50;
const MAX_QUERY_LENGTH = 1_000;
const DEFAULT_POLL_INTERVAL_MS = 1_500;
const DEFAULT_WAIT_OPERATIONS_TIMEOUT_MS = 60_000;

export interface LibraryTriggerIndexOptions {
  readonly rebuild?: boolean;
  readonly wait?: boolean;
}

export interface LibrarySearchInput {
  readonly query: string;
  readonly folder?: string;
  readonly limit?: number;
  readonly budget?: LibrarySearchBudget;
  readonly mediaTypes?: readonly LibraryMediaCategory[];
  readonly signal?: AbortSignal;
}

export interface LibraryIndexEngine {
  readonly bankId: string;
  getStatus(): Promise<LibraryStatusResponse>;
  triggerIndex(options?: LibraryTriggerIndexOptions): Promise<{
    readonly started: boolean;
    readonly waited: boolean;
  }>;
  search(input: LibrarySearchInput): Promise<LibrarySearchResponse>;
  fetchPassageMedia(
    documentId: string,
    passageIndex: number,
    signal?: AbortSignal,
  ): Promise<HindsightKnowledgePassageMedia>;
  dispose(): void;
}

export interface LibrarySyncManifestEntry {
  readonly documentId: string;
  readonly sizeBytes: number;
  readonly mtimeMs: number;
  readonly mediaType: LibraryMediaCategory;
  readonly status: "ready" | "pending" | "failed";
  readonly operationId: string | null;
  readonly lastError: string | null;
  readonly blueprintSizeBytes?: number | null;
  readonly blueprintMtimeMs?: number | null;
  readonly blueprintStatus?: "fresh" | "stale" | "missing" | null;
}

export interface LibrarySyncManifest {
  readonly version: 1;
  readonly indexFormatVersion?: number;
  readonly bankId: string;
  readonly updatedAt: number;
  readonly files: Readonly<Record<string, LibrarySyncManifestEntry>>;
}

export type HindsightKnowledgeBankClient = Pick<
  HindsightClient,
  | "ensureKnowledgeBank"
  | "getKnowledgeBank"
  | "listKnowledgeDocuments"
  | "deleteKnowledgeDocument"
  | "ingestKnowledgeText"
  | "ingestKnowledgeFiles"
  | "getKnowledgeOperation"
  | "searchKnowledgeBank"
  | "fetchKnowledgePassageMedia"
>;

export interface HindsightLibraryEngineOptions {
  readonly storage: LibraryStorage;
  readonly hindsight: HindsightKnowledgeBankClient;
  readonly bankId?: string;
  readonly getActiveCrawlJobs?: () => number;
  readonly pollIntervalMs?: number;
  readonly waitOperationsTimeoutMs?: number;
  readonly now?: () => number;
}

function isLibraryMediaCategory(value: unknown): value is LibraryMediaCategory {
  return (
    typeof value === "string" && (LIBRARY_MEDIA_CATEGORIES as readonly string[]).includes(value)
  );
}

function normalizeMediaCategory(
  raw: string | null | undefined,
  fallbackPath?: string,
): LibraryMediaCategory {
  if (isLibraryMediaCategory(raw)) return raw;
  return (fallbackPath ? getLibraryMediaCategory(fallbackPath) : null) ?? "text";
}

export function validateKnowledgeBankId(raw: string | undefined): string {
  const value = (raw ?? DEFAULT_LIBRARY_KNOWLEDGE_BANK_ID).trim();
  if (value.length === 0) return DEFAULT_LIBRARY_KNOWLEDGE_BANK_ID;
  if (value.startsWith("_") || value.length > 128 || /[\u0000-\u001f\u007f/\\\s]/u.test(value)) {
    throw new SidecarError(
      "invalid_config",
      "知识库 ID 不能以下划线 _ 开头，且不能包含空白或路径分隔符。",
      400,
    );
  }
  return value;
}

export function libraryDocumentIdForPath(relPath: string): string {
  const digest = createHash("sha256").update(relPath, "utf8").digest("hex").slice(0, 32);
  return `lib-${digest}`;
}

export function libraryFolderTagsForPath(relPath: string): readonly string[] {
  const segments = relPath.split("/").filter((seg) => seg.length > 0);
  if (segments.length <= 1) {
    return ["folder:__root__"];
  }
  const tags: string[] = [];
  let prefix = "";
  for (let i = 0; i < segments.length - 1; i += 1) {
    prefix = prefix ? `${prefix}/${segments[i]!}` : segments[i]!;
    tags.push(`folder:${prefix}`);
  }
  return tags;
}

export function findSnippetLineRange(
  fileText: string,
  snippet: string,
): {
  readonly startLine: number;
  readonly endLine: number;
  readonly heading: string | null;
} {
  const normalizedFile = fileText.replace(/\r\n?/gu, "\n");
  const lines = normalizedFile.split("\n");
  const trimmedSnippet = snippet.replace(/\r\n?/gu, "\n").trim();

  let startLine = 1;
  let endLine = 1;

  if (trimmedSnippet.length > 0 && normalizedFile.length > 0) {
    const exactIdx = normalizedFile.indexOf(trimmedSnippet);
    if (exactIdx !== -1) {
      startLine = normalizedFile.slice(0, exactIdx).split("\n").length;
      const snippetLineCount = trimmedSnippet.split("\n").length;
      endLine = Math.min(lines.length, startLine + snippetLineCount - 1);
    } else {
      const snippetLines = trimmedSnippet
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length >= 4);
      const anchor = snippetLines[0];
      if (anchor) {
        const lineIdx = lines.findIndex((line) => line.includes(anchor));
        if (lineIdx !== -1) {
          startLine = lineIdx + 1;
          endLine = Math.min(lines.length, startLine + Math.max(0, snippetLines.length - 1));
        }
      }
    }
  }

  let heading: string | null = null;
  for (let idx = Math.min(startLine - 1, lines.length - 1); idx >= 0; idx -= 1) {
    const match = /^\s*#{1,6}\s+(.+?)\s*$/u.exec(lines[idx] ?? "");
    if (match?.[1]?.trim()) {
      heading = match[1].trim();
      break;
    }
  }

  return { startLine, endLine: Math.max(startLine, endLine), heading };
}

function normalizeDocumentsByMediaType(
  raw: Readonly<Record<string, number>> | undefined,
): LibraryDocumentsByMediaType {
  const result: Partial<Record<LibraryMediaCategory, number>> = {};
  if (!raw) return result;
  for (const category of LIBRARY_MEDIA_CATEGORIES) {
    const count = raw[category];
    if (typeof count === "number" && Number.isFinite(count) && count > 0) {
      result[category] = Math.round(count);
    }
  }
  return result;
}

function isTerminalFailure(error: unknown): boolean {
  if (!(error instanceof SidecarError)) return false;
  return (
    error.code === "hindsight_unreachable" ||
    error.code === "hindsight_auth_error" ||
    error.code === "hindsight_timeout" ||
    error.code === "cancelled"
  );
}

function normalizeOperationStatus(status: string): "pending" | "completed" | "failed" {
  const lower = status.trim().toLowerCase();
  if (lower === "completed" || lower === "done" || lower === "ready" || lower === "succeeded") {
    return "completed";
  }
  if (lower === "failed" || lower === "error" || lower === "cancelled") {
    return "failed";
  }
  return "pending";
}

function normalizeRemoteDocStatus(status: string): "ready" | "pending" | "failed" {
  const lower = status.trim().toLowerCase();
  if (lower === "ready" || lower === "completed") return "ready";
  if (lower === "failed" || lower === "error") return "failed";
  return "pending";
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref();
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

interface PendingSyncRequest {
  rebuild: boolean;
  readonly promise: Promise<void>;
  readonly resolve: () => void;
  readonly reject: (error: unknown) => void;
}

export class HindsightLibraryEngine implements LibraryIndexEngine {
  readonly #storage: LibraryStorage;
  readonly #hindsight: HindsightKnowledgeBankClient;
  readonly #bankId: string;
  readonly #getActiveCrawlJobs: () => number;
  readonly #pollIntervalMs: number;
  readonly #waitOperationsTimeoutMs: number;
  readonly #now: () => number;

  #runningSync: Promise<void> | null = null;
  #pendingSync: PendingSyncRequest | null = null;
  #pollTimer: NodeJS.Timeout | null = null;
  #pollingOps = false;
  #lastIndexedAt: number | null = null;
  #lastError: string | null = null;
  #disposed = false;
  readonly #activeControllers = new Set<AbortController>();

  constructor(options: HindsightLibraryEngineOptions) {
    this.#storage = options.storage;
    this.#hindsight = options.hindsight;
    this.#bankId = validateKnowledgeBankId(options.bankId);
    this.#getActiveCrawlJobs = options.getActiveCrawlJobs ?? (() => 0);
    this.#pollIntervalMs = Math.max(50, options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
    this.#waitOperationsTimeoutMs = Math.max(
      200,
      options.waitOperationsTimeoutMs ?? DEFAULT_WAIT_OPERATIONS_TIMEOUT_MS,
    );
    this.#now = options.now ?? Date.now;
  }

  get bankId(): string {
    return this.#bankId;
  }

  isIndexing(): boolean {
    return this.#runningSync !== null;
  }

  async waitForIdle(): Promise<void> {
    while (this.#runningSync !== null) {
      await this.#runningSync.catch(() => undefined);
    }
  }

  #createAbortController(externalSignal?: AbortSignal): {
    readonly controller: AbortController;
    readonly cleanup: () => void;
  } {
    const controller = new AbortController();
    this.#activeControllers.add(controller);
    const onAbort = () => controller.abort();
    if (externalSignal?.aborted || this.#disposed) {
      controller.abort();
    } else {
      externalSignal?.addEventListener("abort", onAbort, { once: true });
    }
    return {
      controller,
      cleanup: () => {
        externalSignal?.removeEventListener("abort", onAbort);
        this.#activeControllers.delete(controller);
      },
    };
  }

  async #manifestPath(): Promise<string> {
    const rootDir = await this.#storage.ensureRoot();
    return path.join(rootDir, LIBRARY_SYNC_MANIFEST_FILENAME);
  }

  async #readManifest(): Promise<LibrarySyncManifest> {
    const empty: LibrarySyncManifest = {
      version: 1,
      indexFormatVersion: LIBRARY_SYNC_INDEX_FORMAT_VERSION,
      bankId: this.#bankId,
      updatedAt: 0,
      files: {},
    };
    try {
      const filePath = await this.#manifestPath();
      const raw = await fs.readFile(filePath, "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (!isRecord(parsed) || parsed.bankId !== this.#bankId || !isRecord(parsed.files)) {
        return empty;
      }
      const files: Record<string, LibrarySyncManifestEntry> = {};
      for (const [relPath, entry] of Object.entries(parsed.files)) {
        if (!isRecord(entry) || typeof entry.documentId !== "string" || !entry.documentId) {
          continue;
        }
        const status =
          entry.status === "ready" || entry.status === "pending" || entry.status === "failed"
            ? entry.status
            : "ready";
        const blueprintStatus =
          entry.blueprintStatus === "fresh" ||
          entry.blueprintStatus === "stale" ||
          entry.blueprintStatus === "missing"
            ? entry.blueprintStatus
            : null;
        files[relPath] = {
          documentId: entry.documentId,
          sizeBytes: typeof entry.sizeBytes === "number" ? entry.sizeBytes : 0,
          mtimeMs: typeof entry.mtimeMs === "number" ? entry.mtimeMs : 0,
          mediaType: normalizeMediaCategory(
            typeof entry.mediaType === "string" ? entry.mediaType : null,
            relPath,
          ),
          status,
          operationId:
            typeof entry.operationId === "string" && entry.operationId.trim().length > 0
              ? entry.operationId.trim()
              : null,
          lastError:
            typeof entry.lastError === "string" && entry.lastError.trim().length > 0
              ? entry.lastError.trim()
              : null,
          ...(typeof entry.blueprintSizeBytes === "number" || entry.blueprintSizeBytes === null
            ? { blueprintSizeBytes: entry.blueprintSizeBytes }
            : {}),
          ...(typeof entry.blueprintMtimeMs === "number" || entry.blueprintMtimeMs === null
            ? { blueprintMtimeMs: entry.blueprintMtimeMs }
            : {}),
          ...(blueprintStatus !== null ? { blueprintStatus } : {}),
        };
      }
      return {
        version: 1,
        indexFormatVersion:
          typeof parsed.indexFormatVersion === "number" &&
          Number.isFinite(parsed.indexFormatVersion)
            ? parsed.indexFormatVersion
            : 1,
        bankId: this.#bankId,
        updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : 0,
        files,
      };
    } catch {
      return empty;
    }
  }

  async #writeManifest(files: Readonly<Record<string, LibrarySyncManifestEntry>>): Promise<void> {
    const rootDir = await this.#storage.ensureRoot();
    const targetPath = path.join(rootDir, LIBRARY_SYNC_MANIFEST_FILENAME);
    const tmpPath = path.join(rootDir, `.hindsight-kb-sync-${randomUUID()}.tmp`);
    const payload: LibrarySyncManifest = {
      version: 1,
      indexFormatVersion: LIBRARY_SYNC_INDEX_FORMAT_VERSION,
      bankId: this.#bankId,
      updatedAt: this.#now(),
      files,
    };
    await fs.writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
    await fs.rename(tmpPath, targetPath);
  }

  async #probeKnowledgeBank(signal?: AbortSignal): Promise<{
    readonly available: boolean;
    readonly bankInfo: HindsightKnowledgeBankInfo | null;
    readonly errorMessage: string | null;
  }> {
    try {
      const info = await this.#hindsight.getKnowledgeBank(this.#bankId, signal);
      if (info !== null) {
        return { available: true, bankInfo: info, errorMessage: null };
      }
      await this.#hindsight.ensureKnowledgeBank(this.#bankId, signal);
      return {
        available: true,
        bankInfo: {
          bankId: this.#bankId,
          documentCount: 0,
          passageCount: 0,
          readyCount: 0,
          pendingCount: 0,
          failedCount: 0,
          documentsByMediaType: {},
          lastDocumentAt: null,
        },
        errorMessage: null,
      };
    } catch (error) {
      const message =
        error instanceof SidecarError ? error.message : "Hindsight 知识库服务暂不可用。";
      return { available: false, bankInfo: null, errorMessage: message };
    }
  }

  async getStatus(): Promise<LibraryStatusResponse> {
    const [summary, manifest] = await Promise.all([
      this.#storage.getSummary(),
      this.#readManifest(),
    ]);
    const { controller, cleanup } = this.#createAbortController();
    let probe: {
      readonly available: boolean;
      readonly bankInfo: HindsightKnowledgeBankInfo | null;
      readonly errorMessage: string | null;
    };
    try {
      probe = await this.#probeKnowledgeBank(controller.signal);
    } finally {
      cleanup();
    }

    const totalFiles = summary.fileCount;
    let manifestFailedCount = 0;
    let firstManifestError: string | null = null;
    let hasManifestPendingOps = false;
    for (const entry of Object.values(manifest.files)) {
      if (entry.status === "failed") {
        manifestFailedCount += 1;
        if (!firstManifestError && entry.lastError) {
          firstManifestError = entry.lastError;
        }
      } else if (entry.status === "pending" && entry.operationId) {
        hasManifestPendingOps = true;
      }
    }

    if (!probe.available || !probe.bankInfo) {
      return {
        engine: "hindsight_kb",
        bankId: this.#bankId,
        available: false,
        errorCode: "hindsight_kb_unavailable",
        errorMessage: probe.errorMessage ?? "Hindsight 知识库服务暂不可用。",
        libraryDir: summary.rootDir,
        index: {
          state: "unavailable",
          indexing: false,
          queued: this.#pendingSync !== null,
          indexedFiles: 0,
          pendingFiles: 0,
          failedFiles: 0,
          totalFiles,
          documentsByMediaType: {},
          lastIndexedAt: this.#lastIndexedAt,
          lastError: probe.errorMessage ?? this.#lastError,
        },
        storage: summary,
        activeCrawlJobs: this.#getActiveCrawlJobs(),
      };
    }

    const bankInfo = probe.bankInfo;
    const syncRunning = this.#runningSync !== null;
    const indexedFiles = totalFiles === 0 ? 0 : Math.min(totalFiles, bankInfo.readyCount);
    const pendingFiles = totalFiles === 0 ? 0 : bankInfo.pendingCount;
    const failedFiles =
      totalFiles === 0
        ? 0
        : Math.min(totalFiles, Math.max(bankInfo.failedCount, manifestFailedCount));
    const documentsByMediaType = normalizeDocumentsByMediaType(bankInfo.documentsByMediaType);

    if (pendingFiles > 0 && hasManifestPendingOps && !this.#disposed) {
      this.#scheduleOperationPoll();
    }

    let state: LibraryIndexState;
    if (syncRunning || pendingFiles > 0) {
      state = "indexing";
    } else if (totalFiles === 0) {
      state = "empty";
    } else if (this.#lastError !== null || failedFiles > 0) {
      state = "error";
    } else if (indexedFiles < totalFiles) {
      state = "stale";
    } else {
      state = "ready";
    }

    const parsedRemoteAt = bankInfo.lastDocumentAt
      ? Date.parse(bankInfo.lastDocumentAt)
      : Number.NaN;
    const lastIndexedAt =
      this.#lastIndexedAt ?? (Number.isFinite(parsedRemoteAt) ? parsedRemoteAt : null);
    const lastError =
      state === "error"
        ? (this.#lastError ?? firstManifestError ?? "部分文件索引失败。")
        : this.#lastError;

    return {
      engine: "hindsight_kb",
      bankId: this.#bankId,
      available: true,
      errorCode: null,
      errorMessage: null,
      libraryDir: summary.rootDir,
      index: {
        state,
        indexing: state === "indexing",
        queued: this.#pendingSync !== null,
        indexedFiles,
        pendingFiles,
        failedFiles,
        totalFiles,
        documentsByMediaType,
        lastIndexedAt,
        lastError,
      },
      storage: summary,
      activeCrawlJobs: this.#getActiveCrawlJobs(),
    };
  }

  async triggerIndex(
    options: LibraryTriggerIndexOptions = {},
  ): Promise<{ readonly started: boolean; readonly waited: boolean }> {
    if (this.#disposed) {
      throw new SidecarError("service_unavailable", "本地资料库服务正在关闭。", 503);
    }

    const rebuild = options.rebuild === true;
    let runPromise: Promise<void>;
    if (this.#runningSync === null) {
      runPromise = this.#startSyncLoop({ rebuild });
    } else {
      if (!this.#pendingSync) {
        let resolvePending!: () => void;
        let rejectPending!: (error: unknown) => void;
        const promise = new Promise<void>((resolve, reject) => {
          resolvePending = resolve;
          rejectPending = reject;
        });
        promise.catch(() => undefined);
        this.#pendingSync = {
          rebuild,
          promise,
          resolve: resolvePending,
          reject: rejectPending,
        };
      } else {
        this.#pendingSync.rebuild = this.#pendingSync.rebuild || rebuild;
      }
      runPromise = this.#pendingSync.promise;
    }

    if (options.wait === true) {
      await runPromise;
      await this.#waitForPendingOperations();
      return { started: true, waited: true };
    }
    return { started: true, waited: false };
  }

  #startSyncLoop(initial: { readonly rebuild: boolean }): Promise<void> {
    const firstRun = this.#executeSyncOnce(initial);
    const loop = firstRun.finally(async () => {
      while (!this.#disposed && this.#pendingSync !== null) {
        const next = this.#pendingSync;
        this.#pendingSync = null;
        try {
          await this.#executeSyncOnce({ rebuild: next.rebuild });
          next.resolve();
        } catch (error) {
          next.reject(error);
        }
      }
      this.#runningSync = null;
    });
    loop.catch(() => undefined);
    this.#runningSync = loop;
    return firstRun;
  }

  async #executeSyncOnce(input: { readonly rebuild: boolean }): Promise<void> {
    if (this.#disposed) return;
    const { controller, cleanup } = this.#createAbortController();
    const signal = controller.signal;

    try {
      await this.#hindsight.ensureKnowledgeBank(this.#bankId, signal);
      if (this.#disposed) return;

      const [localFiles, remoteDocs, existingManifest] = await Promise.all([
        this.#storage.listAllIndexableFiles(),
        this.#hindsight.listKnowledgeDocuments(this.#bankId, signal),
        this.#readManifest(),
      ]);
      if (this.#disposed) return;

      const localById = new Map<string, (typeof localFiles)[number]>();
      for (const file of localFiles) {
        localById.set(libraryDocumentIdForPath(file.relPath), file);
      }

      const remoteById = new Map<string, HindsightKnowledgeDocument>();
      for (const doc of remoteDocs) {
        remoteById.set(doc.documentId, doc);
      }

      if (input.rebuild) {
        for (const doc of remoteDocs) {
          if (this.#disposed) return;
          await this.#hindsight.deleteKnowledgeDocument(this.#bankId, doc.documentId, signal);
        }
      } else {
        for (const doc of remoteDocs) {
          if (this.#disposed) return;
          if (!localById.has(doc.documentId)) {
            await this.#hindsight.deleteKnowledgeDocument(this.#bankId, doc.documentId, signal);
          }
        }
      }

      if (localFiles.length === 0) {
        await this.#writeManifest({});
        this.#stopOperationPoll();
        this.#lastError = null;
        this.#lastIndexedAt = this.#now();
        return;
      }

      const nextManifestFiles: Record<string, LibrarySyncManifestEntry> = {};
      const textToIngest: Array<(typeof localFiles)[number]> = [];
      const binaryToIngest: Array<(typeof localFiles)[number]> = [];
      const blueprintFingerprintByPath = new Map<
        string,
        {
          readonly blueprintSizeBytes: number | null;
          readonly blueprintMtimeMs: number | null;
          readonly blueprintStatus: "fresh" | "stale" | "missing";
        }
      >();
      const formatUpgraded =
        (existingManifest.indexFormatVersion ?? 1) < LIBRARY_SYNC_INDEX_FORMAT_VERSION;

      for (const file of localFiles) {
        const docId = libraryDocumentIdForPath(file.relPath);
        const prevEntry = input.rebuild ? undefined : existingManifest.files[file.relPath];
        const remoteDoc = input.rebuild ? undefined : remoteById.get(docId);
        const isHtml = file.ext === ".html" || file.ext === ".htm";

        let bpFingerprint: {
          readonly blueprintSizeBytes: number | null;
          readonly blueprintMtimeMs: number | null;
          readonly blueprintStatus: "fresh" | "stale" | "missing";
        } | null = null;
        if (isHtml) {
          const bpStat = await this.#storage
            .getArchifyBlueprintStat(file.relPath)
            .catch(() => null);
          bpFingerprint = {
            blueprintSizeBytes:
              bpStat && bpStat.status !== "missing" ? bpStat.sizeBytes : null,
            blueprintMtimeMs:
              bpStat && bpStat.status !== "missing" && bpStat.mtimeMs !== null
                ? bpStat.mtimeMs
                : null,
            blueprintStatus: bpStat?.status ?? "missing",
          };
          blueprintFingerprintByPath.set(file.relPath, bpFingerprint);
        }

        const blueprintUnchanged =
          !isHtml ||
          bpFingerprint === null ||
          (prevEntry !== undefined &&
            (prevEntry.blueprintSizeBytes ?? null) === bpFingerprint.blueprintSizeBytes &&
            (typeof prevEntry.blueprintMtimeMs === "number"
              ? Math.round(prevEntry.blueprintMtimeMs)
              : null) ===
              (bpFingerprint.blueprintMtimeMs !== null
                ? Math.round(bpFingerprint.blueprintMtimeMs)
                : null) &&
            (prevEntry.blueprintStatus ?? "missing") === bpFingerprint.blueprintStatus);

        const unchanged =
          !input.rebuild &&
          !(formatUpgraded && isHtml) &&
          prevEntry !== undefined &&
          remoteDoc !== undefined &&
          prevEntry.documentId === docId &&
          prevEntry.sizeBytes === file.sizeBytes &&
          Math.round(prevEntry.mtimeMs) === Math.round(file.mtimeMs) &&
          blueprintUnchanged &&
          normalizeRemoteDocStatus(remoteDoc.status) !== "failed";

        if (unchanged && remoteDoc) {
          const remoteStatus = normalizeRemoteDocStatus(remoteDoc.status);
          nextManifestFiles[file.relPath] = {
            documentId: docId,
            sizeBytes: file.sizeBytes,
            mtimeMs: file.mtimeMs,
            mediaType: file.mediaType,
            status: remoteStatus,
            operationId: remoteStatus === "pending" ? prevEntry.operationId : null,
            lastError: remoteStatus === "failed" ? (remoteDoc.error ?? prevEntry.lastError) : null,
            ...(bpFingerprint ? bpFingerprint : {}),
          };
          continue;
        }

        if (file.mediaType === "text") {
          textToIngest.push(file);
        } else {
          binaryToIngest.push(file);
        }
      }

      // Ingest text files in bounded batches
      for (let offset = 0; offset < textToIngest.length; offset += TEXT_INGEST_BATCH_SIZE) {
        if (this.#disposed) return;
        const batch = textToIngest.slice(offset, offset + TEXT_INGEST_BATCH_SIZE);
        const batchItems: HindsightKnowledgeTextItem[] = [];
        const batchFiles: Array<(typeof localFiles)[number]> = [];

        for (const file of batch) {
          const bpFp = blueprintFingerprintByPath.get(file.relPath);
          try {
            const loaded = await this.#storage.readIndexableText(file.relPath);
            if (loaded.text.length === 0) {
              nextManifestFiles[file.relPath] = {
                documentId: libraryDocumentIdForPath(file.relPath),
                sizeBytes: file.sizeBytes,
                mtimeMs: file.mtimeMs,
                mediaType: file.mediaType,
                status: "failed",
                operationId: null,
                lastError: "文本文件内容为空。",
                ...(bpFp ? bpFp : {}),
              };
              continue;
            }
            batchFiles.push(file);
            batchItems.push({
              documentId: libraryDocumentIdForPath(file.relPath),
              text: loaded.text,
              filename: file.relPath,
              tags: libraryFolderTagsForPath(file.relPath),
            });
          } catch (error) {
            nextManifestFiles[file.relPath] = {
              documentId: libraryDocumentIdForPath(file.relPath),
              sizeBytes: file.sizeBytes,
              mtimeMs: file.mtimeMs,
              mediaType: file.mediaType,
              status: "failed",
              operationId: null,
              lastError: error instanceof Error ? error.message : "读取本地文本文件失败。",
              ...(bpFp ? bpFp : {}),
            };
          }
        }

        if (batchItems.length === 0) continue;

        try {
          const ingestRes = await this.#hindsight.ingestKnowledgeText(this.#bankId, batchItems, {
            async: true,
            signal,
          });
          const unchangedSet = new Set(ingestRes.unchangedDocumentIds);
          const opId = ingestRes.operationIds[0] ?? null;
          for (const file of batchFiles) {
            const docId = libraryDocumentIdForPath(file.relPath);
            const isPending = opId !== null && !unchangedSet.has(docId);
            const bpFp = blueprintFingerprintByPath.get(file.relPath);
            nextManifestFiles[file.relPath] = {
              documentId: docId,
              sizeBytes: file.sizeBytes,
              mtimeMs: file.mtimeMs,
              mediaType: file.mediaType,
              status: isPending ? "pending" : "ready",
              operationId: isPending ? opId : null,
              lastError: null,
              ...(bpFp ? bpFp : {}),
            };
          }
        } catch (error) {
          if (isTerminalFailure(error)) throw error;
          // Fall back to per-file ingest so a single invalid document doesn't fail the batch.
          for (let i = 0; i < batchFiles.length; i += 1) {
            const file = batchFiles[i]!;
            const item = batchItems[i]!;
            const bpFp = blueprintFingerprintByPath.get(file.relPath);
            try {
              const singleRes = await this.#hindsight.ingestKnowledgeText(this.#bankId, [item], {
                async: true,
                signal,
              });
              const opId = singleRes.operationIds[0] ?? null;
              const isPending =
                opId !== null && !singleRes.unchangedDocumentIds.includes(item.documentId);
              nextManifestFiles[file.relPath] = {
                documentId: item.documentId,
                sizeBytes: file.sizeBytes,
                mtimeMs: file.mtimeMs,
                mediaType: file.mediaType,
                status: isPending ? "pending" : "ready",
                operationId: isPending ? opId : null,
                lastError: null,
                ...(bpFp ? bpFp : {}),
              };
            } catch (singleErr) {
              if (isTerminalFailure(singleErr)) throw singleErr;
              nextManifestFiles[file.relPath] = {
                documentId: item.documentId,
                sizeBytes: file.sizeBytes,
                mtimeMs: file.mtimeMs,
                mediaType: file.mediaType,
                status: "failed",
                operationId: null,
                lastError: singleErr instanceof Error ? singleErr.message : "文本入库失败。",
                ...(bpFp ? bpFp : {}),
              };
            }
          }
        }
      }

      // Ingest multimodal/binary files individually
      for (const file of binaryToIngest) {
        if (this.#disposed) return;
        const docId = libraryDocumentIdForPath(file.relPath);
        try {
          const bytes = await fs.readFile(file.absPath);
          const ingestRes = await this.#hindsight.ingestKnowledgeFiles(
            this.#bankId,
            [
              {
                documentId: docId,
                filename: file.relPath,
                contentType: file.mimeType,
                bytes,
                tags: libraryFolderTagsForPath(file.relPath),
              },
            ],
            { signal },
          );
          const unchanged = ingestRes.unchangedDocumentIds.includes(docId);
          const opId = ingestRes.operationIds[0] ?? null;
          const isPending = !unchanged && opId !== null;
          nextManifestFiles[file.relPath] = {
            documentId: docId,
            sizeBytes: file.sizeBytes,
            mtimeMs: file.mtimeMs,
            mediaType: file.mediaType,
            status: isPending ? "pending" : "ready",
            operationId: isPending ? opId : null,
            lastError: null,
          };
        } catch (error) {
          if (isTerminalFailure(error)) throw error;
          nextManifestFiles[file.relPath] = {
            documentId: docId,
            sizeBytes: file.sizeBytes,
            mtimeMs: file.mtimeMs,
            mediaType: file.mediaType,
            status: "failed",
            operationId: null,
            lastError: error instanceof Error ? error.message : "多模态文件入库失败。",
          };
        }
      }

      await this.#writeManifest(nextManifestFiles);

      const hasPending = Object.values(nextManifestFiles).some(
        (entry) => entry.status === "pending" && entry.operationId !== null,
      );
      const firstFailed = Object.values(nextManifestFiles).find(
        (entry) => entry.status === "failed",
      );
      this.#lastError = firstFailed ? (firstFailed.lastError ?? "部分文件索引失败。") : null;
      this.#lastIndexedAt = this.#now();

      if (hasPending) {
        this.#scheduleOperationPoll();
      } else {
        this.#stopOperationPoll();
      }
    } catch (error) {
      this.#lastError = error instanceof Error ? error.message : "知识库同步索引失败。";
      throw error;
    } finally {
      cleanup();
    }
  }

  #scheduleOperationPoll(): void {
    if (this.#disposed || this.#pollTimer !== null) return;
    this.#pollTimer = setInterval(() => {
      void this.#pollPendingOperationsOnce().catch(() => undefined);
    }, this.#pollIntervalMs);
    this.#pollTimer.unref();
  }

  #stopOperationPoll(): void {
    if (this.#pollTimer !== null) {
      clearInterval(this.#pollTimer);
      this.#pollTimer = null;
    }
  }

  async #pollPendingOperationsOnce(): Promise<boolean> {
    if (this.#disposed || this.#pollingOps) return false;
    this.#pollingOps = true;
    const { controller, cleanup } = this.#createAbortController();

    try {
      const manifest = await this.#readManifest();
      const pendingOps = new Set<string>();
      for (const entry of Object.values(manifest.files)) {
        if (entry.status === "pending" && entry.operationId) {
          pendingOps.add(entry.operationId);
        }
      }
      if (pendingOps.size === 0) {
        this.#stopOperationPoll();
        return false;
      }

      const opResults = new Map<
        string,
        {
          readonly state: "pending" | "completed" | "failed" | "missing";
          readonly error: string | null;
        }
      >();

      for (const opId of pendingOps) {
        if (this.#disposed) return false;
        const op = await this.#hindsight
          .getKnowledgeOperation(this.#bankId, opId, controller.signal)
          .catch(() => null);
        if (op === null) {
          opResults.set(opId, { state: "missing", error: null });
        } else {
          opResults.set(opId, {
            state: normalizeOperationStatus(op.status),
            error: op.errorMessage,
          });
        }
      }

      const hasMissingOp = [...opResults.values()].some((res) => res.state === "missing");
      const remoteById = new Map<string, HindsightKnowledgeDocument>();
      if (hasMissingOp) {
        const docs = await this.#hindsight
          .listKnowledgeDocuments(this.#bankId, controller.signal)
          .catch(() => []);
        for (const doc of docs) {
          remoteById.set(doc.documentId, doc);
        }
      }

      const updatedFiles: Record<string, LibrarySyncManifestEntry> = { ...manifest.files };
      let changed = false;
      let remainingPending = false;
      let firstFailedError: string | null = null;

      for (const [relPath, entry] of Object.entries(manifest.files)) {
        if (entry.status === "failed") {
          if (!firstFailedError && entry.lastError) firstFailedError = entry.lastError;
          continue;
        }
        if (entry.status !== "pending" || !entry.operationId) continue;

        const opRes = opResults.get(entry.operationId);
        if (!opRes) {
          remainingPending = true;
          continue;
        }
        if (opRes.state === "completed") {
          updatedFiles[relPath] = {
            ...entry,
            status: "ready",
            operationId: null,
            lastError: null,
          };
          changed = true;
        } else if (opRes.state === "failed") {
          const errMsg = opRes.error ?? "多模态文件处理失败。";
          updatedFiles[relPath] = {
            ...entry,
            status: "failed",
            operationId: null,
            lastError: errMsg,
          };
          if (!firstFailedError) firstFailedError = errMsg;
          changed = true;
        } else if (opRes.state === "missing") {
          const doc = remoteById.get(entry.documentId);
          if (doc) {
            const docStatus = normalizeRemoteDocStatus(doc.status);
            if (docStatus !== "pending") {
              updatedFiles[relPath] = {
                ...entry,
                status: docStatus,
                operationId: null,
                lastError: docStatus === "failed" ? (doc.error ?? "多模态文件处理失败。") : null,
              };
              if (docStatus === "failed" && !firstFailedError) {
                firstFailedError = doc.error ?? "多模态文件处理失败。";
              }
              changed = true;
            } else {
              remainingPending = true;
            }
          } else {
            remainingPending = true;
          }
        } else {
          remainingPending = true;
        }
      }

      if (changed) {
        await this.#writeManifest(updatedFiles);
        this.#lastIndexedAt = this.#now();
        this.#lastError = firstFailedError;
      }

      if (!remainingPending) {
        this.#stopOperationPoll();
      }
      return remainingPending;
    } finally {
      cleanup();
      this.#pollingOps = false;
    }
  }

  async #waitForPendingOperations(): Promise<void> {
    const deadline = this.#now() + this.#waitOperationsTimeoutMs;
    while (!this.#disposed) {
      const stillPending = await this.#pollPendingOperationsOnce().catch(() => false);
      if (!stillPending) return;
      if (this.#now() >= deadline) return;
      await delay(this.#pollIntervalMs);
    }
  }

  async search(input: LibrarySearchInput): Promise<LibrarySearchResponse> {
    const query = typeof input.query === "string" ? input.query.trim() : "";
    if (
      query.length === 0 ||
      query.length > MAX_QUERY_LENGTH ||
      /[\u0000-\u001f\u007f]/u.test(query)
    ) {
      throw new SidecarError("invalid_request", "请输入有效的检索关键词。", 400);
    }
    const limit =
      typeof input.limit === "number" && Number.isFinite(input.limit)
        ? Math.min(MAX_SEARCH_LIMIT, Math.max(1, Math.floor(input.limit)))
        : DEFAULT_SEARCH_LIMIT;
    const folder = validateLibraryRelativePath(input.folder ?? "", { allowEmpty: true });
    let budget: LibrarySearchBudget = "mid";
    if (input.budget !== undefined) {
      if (!(LIBRARY_SEARCH_BUDGETS as readonly string[]).includes(input.budget)) {
        throw new SidecarError("invalid_request", `不支持的检索预算：${String(input.budget)}`, 400);
      }
      budget = input.budget;
    }
    const mediaTypes: LibraryMediaCategory[] = [];
    if (input.mediaTypes) {
      const seen = new Set<LibraryMediaCategory>();
      for (const candidate of input.mediaTypes) {
        if (!isLibraryMediaCategory(candidate)) {
          throw new SidecarError(
            "invalid_request",
            `不支持的媒体类型筛选：${String(candidate)}`,
            400,
          );
        }
        if (!seen.has(candidate)) {
          seen.add(candidate);
          mediaTypes.push(candidate);
        }
      }
    }

    const startedAt = this.#now();
    const localFiles = await this.#storage.listAllIndexableFiles();
    if (localFiles.length === 0) {
      return {
        query,
        folder,
        budget,
        mediaTypes,
        hits: [],
        totalHits: 0,
        durationMs: Math.max(0, this.#now() - startedAt),
        indexState: "empty",
      };
    }

    const localByDocId = new Map<string, (typeof localFiles)[number]>();
    const localByRelPath = new Map<string, (typeof localFiles)[number]>();
    for (const file of localFiles) {
      localByDocId.set(libraryDocumentIdForPath(file.relPath), file);
      localByRelPath.set(file.relPath, file);
    }
    const manifest = await this.#readManifest();
    const manifestByDocId = new Map<string, string>();
    for (const [relPath, entry] of Object.entries(manifest.files)) {
      manifestByDocId.set(entry.documentId, relPath);
    }

    const { controller, cleanup } = this.#createAbortController(input.signal);
    let rawResults: readonly HindsightKnowledgeSearchResult[];
    try {
      rawResults = await this.#hindsight.searchKnowledgeBank(
        this.#bankId,
        {
          query,
          budget,
          maxTokens: 4096,
          ...(folder ? { tags: [`folder:${folder}`], tagsMatch: "all_strict" as const } : {}),
          ...(mediaTypes.length > 0 ? { mediaTypes } : {}),
          enableReranking: true,
        },
        controller.signal,
      );
    } catch (error) {
      if (error instanceof SidecarError && error.code === "hindsight_not_found") {
        void this.triggerIndex().catch(() => undefined);
        return {
          query,
          folder,
          budget,
          mediaTypes,
          hits: [],
          totalHits: 0,
          durationMs: Math.max(0, this.#now() - startedAt),
          indexState: "indexing",
          notice: "知识库索引尚未就绪，已自动触发后台同步，请稍后重试。",
        };
      }
      throw error;
    } finally {
      cleanup();
    }

    const textCache = new Map<string, string | null>();
    const hits: LibrarySearchHit[] = [];

    for (const result of rawResults) {
      if (hits.length >= limit) break;

      let relPath: string | null = localByDocId.get(result.documentId)?.relPath ?? null;
      if (!relPath) {
        const fromManifest = manifestByDocId.get(result.documentId);
        if (fromManifest && localByRelPath.has(fromManifest)) {
          relPath = fromManifest;
        }
      }
      if (!relPath && result.filename) {
        try {
          const validated = validateLibraryRelativePath(result.filename, { allowEmpty: false });
          if (localByRelPath.has(validated)) {
            relPath = validated;
          }
        } catch {
          // Ignore unmappable remote filename.
        }
      }
      if (!relPath) continue;

      if (folder && relPath !== folder && !relPath.startsWith(`${folder}/`)) {
        continue;
      }

      const localFile = localByRelPath.get(relPath);
      const mediaType = normalizeMediaCategory(result.mediaType, relPath);
      const mimeType = localFile?.mimeType ?? getLibraryMimeType(relPath);
      const snippet = result.text.trim();

      let startLine = 1;
      let endLine = 1;
      let heading: string | null = null;

      if (mediaType === "text") {
        let fileText = textCache.get(relPath);
        if (fileText === undefined) {
          try {
            fileText = (await this.#storage.readIndexableText(relPath)).text;
          } catch {
            fileText = null;
          }
          textCache.set(relPath, fileText);
        }
        if (fileText !== null) {
          const located = findSnippetLineRange(fileText, snippet);
          startLine = located.startLine;
          endLine = located.endLine;
          heading = located.heading;
        }
      }

      const hasPassageMedia =
        typeof result.passageUrl === "string" && result.passageUrl.trim().length > 0;
      const mentionItemId =
        mediaType === "text"
          ? encodeLibraryMentionItemId({
              kind: "snippet",
              path: relPath,
              startLine,
              endLine,
              ...(heading ? { heading } : {}),
            })
          : encodeLibraryMentionItemId({
              kind: "passage",
              path: relPath,
              mediaType,
              documentId: result.documentId,
              passageIndex: result.index,
              page: result.page,
              startMs: result.startMs,
              endMs: result.endMs,
              ...(snippet ? { snippet } : {}),
            });

      hits.push({
        rank: hits.length + 1,
        path: relPath,
        mediaType,
        mimeType,
        documentId: result.documentId,
        passageIndex: result.index,
        page: result.page,
        startMs: result.startMs,
        endMs: result.endMs,
        hasPassageMedia,
        score: result.score,
        startLine,
        endLine,
        heading,
        scope: null,
        snippet,
        mentionItemId,
      });
    }

    if (hits.length === 0 && this.isIndexing()) {
      return {
        query,
        folder,
        budget,
        mediaTypes,
        hits: [],
        totalHits: 0,
        durationMs: Math.max(0, this.#now() - startedAt),
        indexState: "indexing",
        notice: "资料库正在后台构建索引，暂未返回匹配结果，请等待索引完成后重试。",
      };
    }

    return {
      query,
      folder,
      budget,
      mediaTypes,
      hits,
      totalHits: hits.length,
      durationMs: Math.max(0, this.#now() - startedAt),
    };
  }

  async fetchPassageMedia(
    documentId: string,
    passageIndex: number,
    signal?: AbortSignal,
  ): Promise<HindsightKnowledgePassageMedia> {
    const { controller, cleanup } = this.#createAbortController(signal);
    try {
      return await this.#hindsight.fetchKnowledgePassageMedia(
        this.#bankId,
        documentId,
        passageIndex,
        controller.signal,
      );
    } finally {
      cleanup();
    }
  }

  dispose(): void {
    this.#disposed = true;
    this.#stopOperationPoll();
    for (const controller of this.#activeControllers) {
      controller.abort();
    }
    this.#activeControllers.clear();
    if (this.#pendingSync) {
      const pending = this.#pendingSync;
      this.#pendingSync = null;
      pending.reject(new SidecarError("service_unavailable", "本地资料库服务正在关闭。", 503));
    }
  }
}
