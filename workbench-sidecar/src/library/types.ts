import type { LibraryEntryArchifyMeta } from "../archify/types.ts";

export const LIBRARY_MEDIA_CATEGORIES = ["text", "document", "image", "audio", "video"] as const;
export type LibraryMediaCategory = (typeof LIBRARY_MEDIA_CATEGORIES)[number];

export type LibraryIndexState =
  | "empty"
  | "not_indexed"
  | "indexing"
  | "ready"
  | "stale"
  | "error"
  | "unavailable";

export type LibraryDocumentsByMediaType = Readonly<Partial<Record<LibraryMediaCategory, number>>>;

export interface LibraryIndexStatus {
  readonly state: LibraryIndexState;
  readonly indexing: boolean;
  readonly queued: boolean;
  readonly indexedFiles: number;
  readonly pendingFiles: number;
  readonly failedFiles: number;
  readonly totalFiles: number;
  readonly documentsByMediaType: LibraryDocumentsByMediaType;
  readonly lastIndexedAt: number | null;
  readonly lastError: string | null;
}

export interface LibraryStorageSummary {
  readonly rootDir: string;
  readonly fileCount: number;
  readonly folderCount: number;
  readonly totalBytes: number;
}

export interface LibraryStatusResponse {
  readonly engine: "hindsight_kb";
  readonly bankId: string;
  readonly available: boolean;
  readonly errorCode: "hindsight_kb_unavailable" | null;
  readonly errorMessage: string | null;
  readonly libraryDir: string;
  readonly index: LibraryIndexStatus;
  readonly storage: LibraryStorageSummary;
  readonly activeCrawlJobs: number;
}

export interface LibraryEntry {
  readonly kind: "folder" | "file";
  readonly name: string;
  readonly path: string;
  readonly parentPath: string;
  readonly sizeBytes: number;
  readonly mtimeMs: number;
  readonly ext?: string;
  readonly mediaType?: LibraryMediaCategory;
  readonly mimeType?: string;
  readonly fileCount?: number;
  readonly archify?: LibraryEntryArchifyMeta;
}

export interface LibraryTreeResponse {
  readonly rootDir: string;
  readonly folder: string;
  readonly folders: readonly LibraryEntry[];
  readonly files: readonly LibraryEntry[];
  readonly entries: readonly LibraryEntry[];
  readonly allFolders: readonly string[];
  readonly totalFiles: number;
  readonly totalBytes: number;
}

export interface LibraryFilePreview {
  readonly path: string;
  readonly name: string;
  readonly ext: string;
  readonly mediaType: LibraryMediaCategory;
  readonly mimeType: string;
  readonly previewableAsText: boolean;
  readonly sizeBytes: number;
  readonly mtimeMs: number;
  readonly totalLines: number;
  readonly totalChars: number;
  readonly content: string;
  readonly truncated: boolean;
}

export interface LibrarySearchHit {
  readonly rank: number;
  readonly path: string;
  readonly mediaType: LibraryMediaCategory;
  readonly mimeType: string;
  readonly documentId: string;
  readonly passageIndex: number;
  readonly page: number | null;
  readonly startMs: number | null;
  readonly endMs: number | null;
  readonly hasPassageMedia: boolean;
  readonly score: number | null;
  readonly startLine: number;
  readonly endLine: number;
  readonly heading: string | null;
  readonly scope: string | null;
  readonly snippet: string;
  readonly mentionItemId: string;
}

export const LIBRARY_SEARCH_BUDGETS = ["low", "mid", "high"] as const;
export type LibrarySearchBudget = (typeof LIBRARY_SEARCH_BUDGETS)[number];

export interface LibrarySearchResponse {
  readonly query: string;
  readonly folder: string;
  readonly budget: LibrarySearchBudget;
  readonly mediaTypes: readonly LibraryMediaCategory[];
  readonly hits: readonly LibrarySearchHit[];
  readonly totalHits: number;
  readonly durationMs: number;
  readonly indexState?: LibraryIndexState;
  readonly notice?: string;
}

export type LibraryCrawlMode = "scrape" | "crawl";
export type LibraryCrawlBrowserMode = "auto" | "never" | "always";
export type LibraryCrawlJobStatus = "running" | "completed" | "failed" | "cancelled";

export interface LibraryCrawlJob {
  readonly jobId: string;
  readonly mode: LibraryCrawlMode;
  readonly url: string;
  readonly folder: string;
  readonly status: LibraryCrawlJobStatus;
  readonly limit: number;
  readonly maxDepth: number;
  readonly browser: LibraryCrawlBrowserMode;
  readonly entireDomain: boolean;
  readonly includePaths: readonly string[];
  readonly excludePaths: readonly string[];
  readonly concurrency: number | null;
  readonly ignoreRobots: boolean;
  readonly savedCount: number;
  readonly savedFiles: readonly string[];
  readonly startedAt: number;
  readonly finishedAt: number | null;
  readonly error: string | null;
}

export interface HistoricalAttachmentItem {
  readonly attachmentId: string;
  readonly diskName: string;
  readonly name: string;
  readonly ext: string;
  readonly mediaType: LibraryMediaCategory;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly mtimeMs: number;
  readonly threadId: string | null;
  readonly threadTitle: string | null;
  readonly createdAt: string | null;
}

export interface ImportedAttachmentsResult {
  readonly imported: readonly LibraryEntry[];
  readonly skipped: readonly {
    readonly attachmentId: string;
    readonly reason: string;
  }[];
}

export type LibraryMentionPayload =
  | {
      readonly kind: "snippet";
      readonly path: string;
      readonly startLine: number;
      readonly endLine: number;
      readonly heading?: string;
    }
  | {
      readonly kind: "passage";
      readonly path: string;
      readonly mediaType?: LibraryMediaCategory;
      readonly documentId?: string;
      readonly passageIndex?: number;
      readonly page?: number | null;
      readonly startMs?: number | null;
      readonly endMs?: number | null;
      readonly snippet?: string;
    }
  | {
      readonly kind: "file";
      readonly path: string;
    };

export interface ExpandedLibraryMentionBlock {
  readonly sourceId: "library";
  readonly delivery: "attachment";
  readonly filename: string;
  readonly text: string;
  readonly title: string;
}
