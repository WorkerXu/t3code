export type FsEntryKind = "directory" | "file" | "symlink";

export type FsEntryTargetKind = "directory" | "file" | "unknown";

export type FsPickerSortField = "name" | "mtime" | "size";

export type FsPickerSortOrder = "asc" | "desc";

export type FsPickerSearchMode = "directory" | "file" | "both";

export type FsPickerRootId = "project" | "home" | "desktop" | "downloads" | "documents";

export interface FsPickerRoot {
  readonly id: FsPickerRootId;
  readonly label: string;
  readonly path: string;
}

export interface FsPickerRootsResponse {
  readonly roots: readonly FsPickerRoot[];
  readonly homeDir: string;
  readonly sep: string;
}

export interface FsPickerEntry {
  readonly name: string;
  readonly path: string;
  readonly kind: FsEntryKind;
  readonly targetKind: FsEntryTargetKind;
  readonly isHidden: boolean;
  readonly size: number;
  readonly mtimeMs: number;
  readonly extension: string;
  readonly isGitRepo: boolean;
}

export interface FsPickerListResponse {
  readonly dir: string;
  readonly parentDir: string | null;
  readonly entries: readonly FsPickerEntry[];
  readonly totalCount: number;
  readonly truncated: boolean;
}

export type FsPickerPreviewKind = "text" | "readme" | "binary" | "directory" | "unreadable";

export interface FsPickerPreviewResponse {
  readonly path: string;
  readonly name: string;
  readonly kind: FsEntryKind;
  readonly targetKind: FsEntryTargetKind;
  readonly size: number;
  readonly mtimeMs: number;
  readonly isGitRepo: boolean;
  readonly gitBranch: string | null;
  readonly childCount: number | null;
  readonly childCountMore: boolean;
  readonly previewKind: FsPickerPreviewKind;
  readonly previewText: string | null;
  readonly truncated: boolean;
}

export interface FsPickerSearchInput {
  readonly rootDir: string;
  readonly query: string;
  readonly mode: FsPickerSearchMode;
  readonly semantic?: boolean;
  readonly includeHidden?: boolean;
  readonly limit?: number;
  readonly signal?: AbortSignal;
}

export interface FsPickerSearchItem {
  readonly path: string;
  readonly relativePath: string;
  readonly name: string;
  readonly kind: FsEntryKind;
  readonly targetKind: FsEntryTargetKind;
  readonly isGitRepo: boolean;
  readonly size: number;
  readonly mtimeMs: number;
  readonly score: number;
  readonly snippet?: string | null;
  readonly reason?: string | null;
}

export interface FsPickerSearchResponse {
  readonly items: readonly FsPickerSearchItem[];
  readonly truncated: boolean;
  readonly durationMs: number;
  readonly semantic: boolean;
  readonly degraded: boolean;
  readonly degradedReason?: string | null;
}

export interface FsPickerMkdirResponse {
  readonly entry: FsPickerEntry;
}

export interface FsPickerDeleteDirResponse {
  readonly deletedPath: string;
  readonly parentDir: string;
}

export interface SemanticIntentExpansion {
  readonly nameTerms: readonly string[];
  readonly contentTerms: readonly string[];
  readonly extensions: readonly string[];
}
