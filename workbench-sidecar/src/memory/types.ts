export const HINDSIGHT_FACT_TYPES = ["world", "experience", "observation"] as const;
export type HindsightFactType = (typeof HINDSIGHT_FACT_TYPES)[number];

export const HINDSIGHT_BUDGETS = ["low", "mid", "high"] as const;
export type HindsightBudget = (typeof HINDSIGHT_BUDGETS)[number];

export const HINDSIGHT_TAGS_MATCHES = ["any", "all", "any_strict", "all_strict", "exact"] as const;
export type HindsightTagsMatch = (typeof HINDSIGHT_TAGS_MATCHES)[number];

export const HINDSIGHT_PAGE_TRIGGER_MODES = ["delta", "full"] as const;
export type HindsightPageTriggerMode = (typeof HINDSIGHT_PAGE_TRIGGER_MODES)[number];

export const HINDSIGHT_TAG_GROUP_RESOLVES = ["exact", "fuzzy"] as const;
export type HindsightTagGroupResolve = (typeof HINDSIGHT_TAG_GROUP_RESOLVES)[number];

export interface HindsightTagGroupLeaf {
  readonly tags: readonly string[];
  readonly match?: HindsightTagsMatch;
  readonly resolve?: HindsightTagGroupResolve;
}

export interface HindsightTagGroupAnd {
  readonly and: readonly HindsightTagGroup[];
}

export interface HindsightTagGroupOr {
  readonly or: readonly HindsightTagGroup[];
}

export interface HindsightTagGroupNot {
  readonly not: HindsightTagGroup;
}

export type HindsightTagGroup =
  | HindsightTagGroupLeaf
  | HindsightTagGroupAnd
  | HindsightTagGroupOr
  | HindsightTagGroupNot;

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

export interface HindsightTagItem {
  readonly tag: string;
  readonly count: number;
}

export interface HindsightAggregatedTagItem {
  readonly tag: string;
  readonly memoryCount: number;
  readonly mentalModelCount: number;
  readonly count: number;
}

export interface HindsightMentalModelSummary {
  readonly id: string;
  readonly name: string;
  readonly isPage: boolean;
  readonly tags: readonly string[];
  readonly maxTokens: number | null;
  readonly lastRefreshedAt: string | null;
}

export interface HindsightBankOptionsResponse {
  readonly bankId: string;
  readonly tags: readonly HindsightAggregatedTagItem[];
  readonly mentalModels: readonly HindsightMentalModelSummary[];
}

export interface HindsightReflectChangedFile {
  readonly path: string;
  readonly kind?: string;
  readonly additions?: number;
  readonly deletions?: number;
}

export interface HindsightReflectTurnContext {
  readonly contextLabel?: string;
  readonly userPrompt?: string;
  readonly userFollowUps?: readonly string[];
  readonly assistantAnswer?: string;
  readonly changedFiles?: readonly HindsightReflectChangedFile[];
  readonly interrupted?: boolean;
  readonly incomplete?: boolean;
}

export interface HindsightReflectRequest {
  readonly bankId: string;
  readonly query: string;
  readonly budget?: HindsightBudget;
  readonly factTypes?: readonly HindsightFactType[];
  readonly maxTokens?: number;
  readonly includeFacts?: boolean;
  readonly includeToolCalls?: boolean;
  readonly tags?: readonly string[];
  readonly tagsMatch?: HindsightTagsMatch;
  readonly tagGroups?: readonly HindsightTagGroup[];
  readonly excludeMentalModels?: boolean;
  readonly excludeMentalModelIds?: readonly string[];
  readonly reflectSearchObservationsMaxTokens?: number;
  readonly reflectSearchObservationsIncludeEntities?: boolean;
  readonly responseSchema?: Readonly<Record<string, unknown>> | null;
  readonly turnContext?: HindsightReflectTurnContext;
}

export interface HindsightReflectMemoryItem {
  readonly id: string;
  readonly bankId: string;
  readonly type: string;
  readonly text: string;
  readonly context: string | null;
  readonly tags: readonly string[];
  readonly occurredStart: string | null;
  readonly occurredEnd: string | null;
  readonly mentionedAt: string | null;
  readonly documentId: string | null;
  readonly chunkId: string | null;
}

export interface HindsightReflectMentalModelItem {
  readonly id: string;
  readonly bankId: string;
  readonly name: string;
  readonly text: string;
  readonly context: string | null;
}

export interface HindsightReflectDirectiveItem {
  readonly id: string;
  readonly name: string;
  readonly content: string;
}

export interface HindsightTokenUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly cachedTokens: number;
  readonly thoughtsTokens: number;
}

export interface HindsightReflectTraceSummary {
  readonly toolCallsCount: number;
  readonly toolCallsDurationMs: number;
  readonly llmCallsCount: number;
  readonly llmCallsDurationMs: number;
}

export interface HindsightReflectResponse {
  readonly reflectId: string;
  readonly bankId: string;
  readonly query: string;
  readonly contextLabel?: string | null;
  readonly text: string;
  readonly basedOn: {
    readonly memories: readonly HindsightReflectMemoryItem[];
    readonly mentalModels: readonly HindsightReflectMentalModelItem[];
    readonly directives: readonly HindsightReflectDirectiveItem[];
  };
  readonly usage: HindsightTokenUsage | null;
  readonly trace: HindsightReflectTraceSummary | null;
  readonly structuredOutput: unknown | null;
}

export type HindsightSelectedItemKind = "reflect" | "memory" | "page";

export interface HindsightSelectedItemRef {
  readonly kind: HindsightSelectedItemKind;
  readonly bankId: string;
  readonly id: string;
}

export interface HindsightPageTrigger {
  readonly mode?: HindsightPageTriggerMode | null;
  readonly refreshAfterConsolidation?: boolean | null;
  readonly refreshCron?: string | null;
  readonly fullRefreshCron?: string | null;
  readonly minRefreshIntervalSeconds?: number | null;
  readonly factTypes?: readonly HindsightFactType[] | null;
  readonly excludeMentalModels?: boolean | null;
  readonly excludeMentalModelIds?: readonly string[] | null;
  readonly tagsMatch?: HindsightTagsMatch | null;
  readonly tagGroups?: readonly HindsightTagGroup[] | null;
  readonly includeChunks?: boolean | null;
  readonly recallMaxTokens?: number | null;
  readonly recallChunksMaxTokens?: number | null;
  readonly reflectSearchObservationsMaxTokens?: number | null;
  readonly reflectSearchObservationsIncludeEntities?: boolean | null;
  readonly budget?: HindsightBudget | null;
  readonly responseSchema?: Readonly<Record<string, unknown>> | null;
  readonly keepTrace?: boolean | null;
}

export interface HindsightPageNode {
  readonly id: string;
  readonly kind: "folder" | "page";
  readonly name: string;
  readonly parentId: string | null;
  readonly mentalModelId: string | null;
  readonly managed: boolean;
  readonly description: string | null;
  readonly tags: readonly string[];
  readonly timestamp: string | null;
  readonly isStale: boolean;
  readonly lastRefreshFailedAt: string | null;
  readonly trigger: HindsightPageTrigger | null;
  readonly children: readonly HindsightPageNode[];
}

export interface HindsightPageDetailRaw {
  readonly id: string;
  readonly name: string;
  readonly type: string;
  readonly description: string | null;
  readonly tags: readonly string[];
  readonly timestamp: string | null;
  readonly body: string;
  readonly markdown: string;
}

export interface HindsightMentalModelDetail {
  readonly id: string;
  readonly bankId: string;
  readonly name: string;
  readonly sourceQuery: string | null;
  readonly content: string;
  readonly tags: readonly string[];
  readonly maxTokens: number | null;
  readonly documentTokens: number | null;
  readonly documentBudget: number | null;
  readonly deltaOperationsSkippedCount: number;
  readonly trigger: HindsightPageTrigger | null;
  readonly lastRefreshedAt: string | null;
  readonly lastMemorySeenAt: string | null;
  readonly lastRefreshFailedAt: string | null;
  readonly lastFullRefreshedAt: string | null;
  readonly createdAt: string | null;
  readonly isStale: boolean;
}

export interface MemoryPageDetailResponse {
  readonly bankId: string;
  readonly pageId: string;
  readonly name: string;
  readonly body: string;
  readonly markdown: string;
  readonly description: string | null;
  readonly tags: readonly string[];
  readonly updatedAt: string | null;
}
