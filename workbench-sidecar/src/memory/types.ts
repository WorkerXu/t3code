export const HINDSIGHT_FACT_TYPES = ["world", "experience", "observation"] as const;
export type HindsightFactType = (typeof HINDSIGHT_FACT_TYPES)[number];

export const HINDSIGHT_BUDGETS = ["low", "mid", "high"] as const;
export type HindsightBudget = (typeof HINDSIGHT_BUDGETS)[number];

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

export interface HindsightReflectRequest {
  readonly bankId: string;
  readonly query: string;
  readonly budget?: HindsightBudget;
  readonly factTypes?: readonly HindsightFactType[];
  readonly maxTokens?: number;
  readonly tags?: readonly string[];
  readonly tagsMatch?: "any" | "all" | "any_strict" | "all_strict" | "exact";
  readonly excludeMentalModels?: boolean;
  readonly includeToolCalls?: boolean;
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
  readonly text: string;
  readonly basedOn: {
    readonly memories: readonly HindsightReflectMemoryItem[];
    readonly mentalModels: readonly HindsightReflectMentalModelItem[];
    readonly directives: readonly HindsightReflectDirectiveItem[];
  };
  readonly usage: HindsightTokenUsage | null;
  readonly trace: HindsightReflectTraceSummary | null;
}

export type HindsightSelectedItemKind = "reflect" | "memory" | "page";

export interface HindsightSelectedItemRef {
  readonly kind: HindsightSelectedItemKind;
  readonly bankId: string;
  readonly id: string;
}

export interface HindsightPageTrigger {
  readonly mode?: string | null;
  readonly refreshAfterConsolidation?: boolean | null;
  readonly refreshCron?: string | null;
  readonly fullRefreshCron?: string | null;
  readonly factTypes?: readonly string[] | null;
  readonly tagsMatch?: string | null;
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
  readonly trigger?: {
    readonly fact_types?: readonly HindsightFactType[];
    readonly tags_match?: "all" | "any" | "all_strict" | "any_strict" | "exact";
    readonly refresh_cron?: string | null;
    readonly refresh_after_consolidation?: boolean;
  };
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
  readonly trigger?: {
    readonly fact_types?: readonly HindsightFactType[];
    readonly tags_match?: "all" | "any" | "all_strict" | "any_strict" | "exact";
    readonly refresh_cron?: string | null;
    readonly refresh_after_consolidation?: boolean;
  };
}

export interface HindsightRefreshMentalModelResult {
  readonly operationId: string;
  readonly status: string;
}

export interface HindsightPageSearchHit {
  readonly id: string;
  readonly name: string;
  readonly snippet: string;
  readonly score: number;
  readonly updatedAt: string | null;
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
