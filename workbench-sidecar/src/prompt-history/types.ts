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

export type PromptPredictFeedbackEvent =
  | "shown"
  | "accepted_full"
  | "accepted_chunk"
  | "dismissed"
  | "client_timeout";

export interface PromptPredictFeedbackInput {
  readonly event: PromptPredictFeedbackEvent;
  readonly latencyMs?: number;
}

export interface PromptPredictStats {
  readonly requests: number;
  readonly cacheHits: number;
  readonly modelCalls: number;
  readonly nonEmpty: number;
  readonly emptyAbstain: number;
  readonly filteredEmpty: number;
  readonly degraded: number;
  readonly aborted: number;
  readonly shown: number;
  readonly acceptedFull: number;
  readonly acceptedChunk: number;
  readonly dismissed: number;
  readonly clientTimeout: number;
  readonly modelLatencyP50Ms: number | null;
  readonly modelLatencyP95Ms: number | null;
  readonly e2eShownP50Ms: number | null;
  readonly e2eShownP95Ms: number | null;
}

export interface PromptPredictServiceLike {
  predict(request: PromptPredictRequest): Promise<PromptPredictResult>;
  recordFeedback?: (input: PromptPredictFeedbackInput) => void;
  getStats?: () => PromptPredictStats;
}
