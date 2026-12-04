export type KnowledgeCardSourceKind = "learn-doc" | "skill" | "hindsight-page";

export type KnowledgeCardCompiledBy = "model" | "heuristic";

export interface KnowledgeAutocompleteCard {
  readonly id: string;
  readonly docKey: string;
  readonly sourceKind: KnowledgeCardSourceKind;
  readonly sourceLabel: string;
  readonly sourceRef: string;
  readonly bankId: string | null;
  readonly triggers: readonly string[];
  readonly checklist: readonly string[];
  readonly templatePrompt: string;
  readonly updatedAt: string;
}

export interface KnowledgeDocument {
  readonly docKey: string;
  readonly sourceKind: KnowledgeCardSourceKind;
  readonly sourceLabel: string;
  readonly sourceRef: string;
  readonly bankId: string | null;
  readonly title: string;
  readonly description: string | null;
  readonly content: string;
  readonly contentHash: string;
  readonly updatedAt: string;
}

export type KnowledgeSourceLoadResult =
  | { readonly status: "ok"; readonly documents: readonly KnowledgeDocument[] }
  | { readonly status: "unavailable" };

export interface KnowledgeSource {
  readonly kind: KnowledgeCardSourceKind;
  readonly scope: "global" | "bank";
  loadDocuments(options?: {
    readonly bankId?: string | null;
    readonly signal?: AbortSignal;
  }): Promise<KnowledgeSourceLoadResult>;
}

export interface KnowledgeAutocompleteIndexData {
  readonly cards: readonly KnowledgeAutocompleteCard[];
  readonly revision: number;
  readonly updatedAt: string;
  readonly modelAvailable: boolean;
}

export type PromptAutocompleteRewriteMode = "cards" | "recall";

export interface PromptAutocompleteRewriteSuggestion {
  readonly text: string;
  readonly cardId: string;
  readonly sourceKind?: KnowledgeCardSourceKind | "recall";
  readonly sourceLabel?: string;
}

export interface PromptAutocompleteRewriteResponse {
  readonly suggestions: readonly PromptAutocompleteRewriteSuggestion[];
  readonly cacheable?: boolean;
}

export interface KnowledgeAutocompleteServiceLike {
  getKnowledge(options?: {
    readonly projectCwd?: string | null;
  }): Promise<KnowledgeAutocompleteIndexData>;
  rewritePrompt(
    input: {
      readonly prompt: string;
      readonly mode?: PromptAutocompleteRewriteMode;
      readonly matchedCardIds?: readonly string[];
      readonly projectCwd?: string | null;
      readonly noProject?: boolean;
    },
    signal?: AbortSignal,
  ): Promise<PromptAutocompleteRewriteResponse>;
  warmUp(): Promise<void>;
  dispose(): void;
}
