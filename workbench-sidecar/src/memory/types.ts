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

export interface HindsightReflectRequest {
  readonly bankId: string;
  readonly query: string;
  readonly usePluginPrompt?: boolean;
  readonly budget?: HindsightBudget;
  readonly maxTokens?: number;
  readonly factTypes?: readonly HindsightFactType[];
  readonly includeFacts?: boolean;
  readonly includeToolCalls?: boolean;
  readonly tags?: readonly string[];
  readonly tagsMatch?: HindsightTagsMatch;
  readonly excludeMentalModels?: boolean;
  readonly excludeMentalModelIds?: readonly string[];
}

export interface HindsightReflectBasedOnMemory {
  readonly id: string;
  readonly bankId: string;
  readonly type: string;
  readonly text: string;
  readonly context: string | null;
  readonly tags: readonly string[];
  readonly occurredStart: string | null;
  readonly occurredEnd: string | null;
  readonly mentionedAt: string | null;
}

export interface HindsightReflectBasedOnMentalModel {
  readonly id: string;
  readonly bankId: string;
  readonly text: string;
  readonly context: string | null;
}

export interface HindsightReflectBasedOnDirective {
  readonly id: string;
  readonly bankId: string;
  readonly name: string;
  readonly content: string;
}

export interface HindsightReflectToolCall {
  readonly tool: string;
  readonly input: unknown;
  readonly output?: unknown;
  readonly durationMs: number;
  readonly iteration: number;
}

export interface HindsightReflectUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
}

export interface HindsightReflectResponse {
  readonly reflectId: string;
  readonly bankId: string;
  readonly query: string;
  readonly usedPluginPrompt: boolean;
  readonly budget: HindsightBudget;
  readonly text: string;
  readonly basedOn: {
    readonly memories: readonly HindsightReflectBasedOnMemory[];
    readonly mentalModels: readonly HindsightReflectBasedOnMentalModel[];
    readonly directives: readonly HindsightReflectBasedOnDirective[];
  };
  readonly toolCalls: readonly HindsightReflectToolCall[];
  readonly usage: HindsightReflectUsage | null;
}

export type HindsightSelectedItemRef =
  | { readonly kind: "memory"; readonly bankId: string; readonly id: string }
  | { readonly kind: "reflect"; readonly bankId: string; readonly reflectId: string }
  | { readonly kind: "mental_model"; readonly bankId: string; readonly id: string }
  | { readonly kind: "directive"; readonly bankId: string; readonly id: string };

export interface MemoryOptimizeResponse {
  readonly optimizedPrompt: string;
  readonly notes: string | null;
}
