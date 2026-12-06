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

export type PromptPredictDegradedCode =
  | "missing_key"
  | "rate_limited"
  | "timeout"
  | "provider_failed";

export interface PromptPredictRequest {
  readonly prefix: string;
  readonly suffix?: string;
  readonly threadId?: string | null;
  readonly projectId?: string | null;
  readonly workspaceRoot?: string | null;
  readonly freshSession?: boolean;
  readonly manual?: boolean;
  readonly signal?: AbortSignal;
}

export interface PromptPredictResult {
  readonly completion: string;
  readonly replaceChars: number;
  readonly cached: boolean;
  readonly model: string | null;
  readonly degraded?: PromptPredictDegradedCode;
}

export interface PromptPredictServiceLike {
  predict(request: PromptPredictRequest): Promise<PromptPredictResult>;
}
