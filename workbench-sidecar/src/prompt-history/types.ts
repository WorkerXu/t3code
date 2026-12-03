export type PromptHistoryEntryKind = "full" | "clause";

export interface PromptHistoryEntry {
  readonly text: string;
  readonly kind: PromptHistoryEntryKind;
  readonly count: number;
  readonly lastUsedAt: string;
  readonly projectIds: readonly string[];
}

export interface PromptHistoryIndexData {
  readonly entries: readonly PromptHistoryEntry[];
  readonly updatedAt: string;
  readonly revision: number;
}

export interface PromptHistoryServiceLike {
  getIndex(): Promise<PromptHistoryIndexData>;
  close?: () => void;
}
