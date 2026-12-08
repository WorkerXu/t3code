export interface LibraryEmbeddingModelInfo {
  readonly id: string;
  readonly label: string;
  readonly dims: number;
  readonly sizeLabel: string;
  readonly description: string;
}

export const DEFAULT_LIBRARY_EMBEDDING_MODEL = "local/qwen3-embedding-0.6b";

export const CURATED_LIBRARY_MODELS: readonly LibraryEmbeddingModelInfo[] = [
  {
    id: "local/qwen3-embedding-0.6b",
    label: "Qwen3 Embedding 0.6B（推荐·中文最强）",
    dims: 1024,
    sizeLabel: "639 MB",
    description: "中文与代码语义最强，8192 上下文",
  },
  {
    id: "local/multilingual-e5-small",
    label: "Multilingual E5 Small（均衡）",
    dims: 384,
    sizeLabel: "118 MB",
    description: "中英双语 Transformer，轻量均衡",
  },
  {
    id: "local/bekko-256-int8",
    label: "Bekko 256 INT8（极速）",
    dims: 256,
    sizeLabel: "54 MB",
    description: "超快静态向量表，长章节 32K 上下文",
  },
  {
    id: "local/embeddinggemma-300m",
    label: "EmbeddingGemma 300M",
    dims: 768,
    sizeLabel: "334 MB",
    description: "Google 多语言轻量本地模型",
  },
] as const;

export const CURATED_LIBRARY_MODEL_IDS: ReadonlySet<string> = new Set(
  CURATED_LIBRARY_MODELS.map((model) => model.id),
);

export type LibraryIndexState =
  | "empty"
  | "not_indexed"
  | "indexing"
  | "ready"
  | "stale"
  | "error"
  | "unavailable";

export interface LibraryEngineStatus {
  readonly available: boolean;
  readonly binary: string;
  readonly version: string | null;
  readonly error?: string;
}

export interface LibraryIndexStatus {
  readonly state: LibraryIndexState;
  readonly indexing: boolean;
  readonly queued: boolean;
  readonly indexedFiles: number;
  readonly totalFiles: number;
  readonly coveragePercent: number;
  readonly embeddingModel: string;
  readonly activeEmbeddingModel: string | null;
  readonly dims: number | null;
  readonly fts: string | null;
  readonly storage: string | null;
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
  readonly engine: LibraryEngineStatus;
  readonly index: LibraryIndexStatus;
  readonly storage: LibraryStorageSummary;
  readonly models: readonly LibraryEmbeddingModelInfo[];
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
  readonly fileCount?: number;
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
  readonly sizeBytes: number;
  readonly mtimeMs: number;
  readonly totalLines: number;
  readonly totalChars: number;
  readonly content: string;
  readonly truncated: boolean;
}

export type LibrarySearchMode = "hybrid" | "vector" | "fts";

export interface LibrarySearchHit {
  readonly rank: number;
  readonly path: string;
  readonly entityType: string;
  readonly label: string;
  readonly score: number;
  readonly startLine: number;
  readonly endLine: number;
  readonly status: string | null;
  readonly kind: string | null;
  readonly heading: string | null;
  readonly headingLevel: number | null;
  readonly scope: string | null;
  readonly snippet: string;
  readonly mentionItemId: string;
}

export interface LibrarySearchResponse {
  readonly query: string;
  readonly mode: LibrarySearchMode;
  readonly folder: string;
  readonly embeddingModel: string;
  readonly hits: readonly LibrarySearchHit[];
  readonly totalHits: number;
  readonly durationMs: number;
  readonly indexState?: LibraryIndexState;
  readonly notice?: string;
}

export interface ParsedZgStatus {
  readonly configured: boolean;
  readonly coveragePercent: number;
  readonly indexedFiles: number;
  readonly totalFiles: number;
  readonly coverageDetail: string | null;
  readonly embeddingModel: string | null;
  readonly dims: number | null;
  readonly metric: string | null;
  readonly fts: string | null;
  readonly storage: string | null;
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
