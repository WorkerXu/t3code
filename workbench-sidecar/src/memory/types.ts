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

export interface HindsightPageTriggerWirePayload {
  readonly mode?: HindsightPageTriggerMode | null;
  readonly refresh_after_consolidation?: boolean | null;
  readonly refresh_cron?: string | null;
  readonly full_refresh_cron?: string | null;
  readonly min_refresh_interval_seconds?: number | null;
  readonly fact_types?: readonly HindsightFactType[] | null;
  readonly exclude_mental_models?: boolean | null;
  readonly exclude_mental_model_ids?: readonly string[] | null;
  readonly tags_match?: HindsightTagsMatch | null;
  readonly tag_groups?: readonly HindsightTagGroup[] | null;
  readonly include_chunks?: boolean | null;
  readonly recall_max_tokens?: number | null;
  readonly recall_chunks_max_tokens?: number | null;
  readonly reflect_search_observations_max_tokens?: number | null;
  readonly reflect_search_observations_include_entities?: boolean | null;
  readonly budget?: HindsightBudget | null;
  readonly response_schema?: Readonly<Record<string, unknown>> | null;
  readonly keep_trace?: boolean | null;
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

export interface HindsightCreateFolderPayload {
  readonly name: string;
  readonly parent_id?: string | null;
}

export interface HindsightCreatePagePayload {
  readonly name: string;
  readonly source_query: string;
  readonly parent_id?: string | null;
  readonly tags?: readonly string[];
  readonly max_tokens?: number;
  readonly trigger?: HindsightPageTriggerWirePayload;
}

export interface HindsightCreatePageResult {
  readonly pageId: string;
  readonly mentalModelId: string;
  readonly operationId: string | null;
}

export interface HindsightUpdatePageNodePayload {
  readonly name?: string;
  readonly parent_id?: string | null;
  readonly source_query?: string;
  readonly tags?: readonly string[];
  readonly max_tokens?: number;
  readonly trigger?: HindsightPageTriggerWirePayload;
}

export interface HindsightRefreshMentalModelResult {
  readonly operationId: string;
  readonly status: string;
}

export interface HindsightDryRunRefreshResult {
  readonly mentalModelId: string;
  readonly name: string;
  readonly outcome: string;
  readonly wouldPersist: boolean;
  readonly currentContent: string;
  readonly candidateContent: string;
  readonly previewContent: string;
  readonly diff: string;
  readonly basedOnCount: number | null;
  readonly documentTokens: number | null;
  readonly warnings: readonly string[];
}

export interface HindsightPageSearchHit {
  readonly id: string;
  readonly name: string;
  readonly mentalModelId: string | null;
  readonly sourceQuery: string | null;
  readonly snippet: string;
  readonly score: number;
  readonly updatedAt: string | null;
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

export interface HindsightRepoEntityLabelValue {
  readonly value: string;
  readonly description: string;
}

export interface HindsightRepoEntityLabelGroup {
  readonly key: "repo";
  readonly type: "multi-values";
  readonly tag: true;
  readonly optional: boolean;
  readonly description: string;
  readonly values: readonly HindsightRepoEntityLabelValue[];
}

export interface RepoEntityLabelsSyncError {
  readonly bankId: string;
  readonly code: string;
  readonly message: string;
}

export interface RepoEntityLabelsSyncResult {
  readonly ok: boolean;
  readonly syncedBanks: readonly string[];
  readonly skippedBanks: readonly string[];
  readonly errors: readonly RepoEntityLabelsSyncError[];
}
