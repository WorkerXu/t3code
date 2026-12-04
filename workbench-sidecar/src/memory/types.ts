export const HINDSIGHT_FACT_TYPES = ["world", "experience", "observation"] as const;
export type HindsightFactType = (typeof HINDSIGHT_FACT_TYPES)[number];

export const HINDSIGHT_BUDGETS = ["low", "mid", "high"] as const;
export type HindsightBudget = (typeof HINDSIGHT_BUDGETS)[number];

export const HINDSIGHT_TAGS_MATCH_MODES = [
  "any",
  "all",
  "any_strict",
  "all_strict",
  "exact",
] as const;
export type HindsightTagsMatch = (typeof HINDSIGHT_TAGS_MATCH_MODES)[number];

export interface HindsightBankInfo {
  readonly bankId: string;
  readonly name: string | null;
  readonly factCount: number;
  readonly lastWriteAt: string | null;
  readonly updatedAt: string | null;
}

export interface HindsightBanksResponse {
  readonly banks: readonly HindsightBankInfo[];
  readonly suggestedBankId: string | null;
}

export interface HindsightBankConfigResponse {
  readonly bankId: string;
  readonly recallPreferObservations: boolean;
}

export interface HindsightMentalModelItem {
  readonly id: string;
  readonly name: string;
  readonly content: string;
  readonly lastRefreshedAt: string | null;
}

export interface HindsightTemporalWindow {
  readonly start: string;
  readonly end: string;
}

export interface HindsightRecallMinScores {
  readonly semantic?: number;
  readonly keyword?: number;
  readonly reranker?: number;
  readonly final?: number;
}

export interface HindsightRecallRequest {
  readonly bankId: string;
  readonly query: string;
  readonly types?: readonly HindsightFactType[];
  readonly budget?: HindsightBudget;
  readonly maxTokens?: number;
  readonly queryTimestamp?: string | null;
  readonly includeChunks?: boolean;
  readonly includeEntities?: boolean;
  readonly preferObservations?: boolean | null;
  readonly tags?: readonly string[];
  readonly tagsMatch?: HindsightTagsMatch;
  readonly temporalWindow?: HindsightTemporalWindow | null;
  readonly minScores?: HindsightRecallMinScores;
}

export interface HindsightRecallItem {
  readonly id: string;
  readonly bankId: string;
  readonly type: string;
  readonly text: string;
  readonly context: string | null;
  readonly entities: readonly string[];
  readonly tags: readonly string[];
  readonly occurredStart: string | null;
  readonly occurredEnd: string | null;
  readonly mentionedAt: string | null;
  readonly documentId: string | null;
  readonly chunkId: string | null;
  readonly chunkText: string | null;
}

export interface HindsightRecallResponse {
  readonly bankId: string;
  readonly query: string;
  readonly results: readonly HindsightRecallItem[];
  readonly entitiesCount: number;
  readonly chunksCount: number;
}

export interface HindsightSelectedItemRef {
  readonly kind: "memory";
  readonly bankId: string;
  readonly id: string;
}

export interface MemoryOptimizeResponse {
  readonly optimizedPrompt: string;
  readonly notes: string | null;
}
