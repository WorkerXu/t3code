export const MAGPIE_MEMORY_KINDS = [
  "profile",
  "preference",
  "rule",
  "fact",
  "reference",
  "procedure",
  "episode",
] as const;

export type MagpieMemoryKind = (typeof MAGPIE_MEMORY_KINDS)[number];

export type MagpieMemoryStatus = "active" | "candidate" | "archived" | "superseded";

export type MagpieMemoryOrigin = "user" | "agent" | "inferred";

export interface MagpieMemoryProject {
  readonly key: string;
  readonly name: string;
  readonly roots: readonly string[];
}

export interface MagpieMemoryItem {
  readonly id: string;
  readonly text: string;
  readonly kind: MagpieMemoryKind;
  readonly scope: string;
  readonly scopeLabel: string;
  readonly tags: readonly string[];
  readonly why: string;
  readonly origin: MagpieMemoryOrigin;
  readonly status: MagpieMemoryStatus;
  readonly pinned: boolean;
  readonly created: string;
  readonly updated: string;
  readonly edited: string;
}

export type MemoryScopeTier = "project" | "global" | "other";

export interface MemoryRecallCandidate {
  readonly memory: MagpieMemoryItem;
  readonly matchKind: "keyword" | "semantic";
  readonly matchedClauses: readonly string[];
  readonly matchedTerms: readonly string[];
  readonly scopeTier: MemoryScopeTier;
  readonly tentative: boolean;
}

export interface MemoryListResponse {
  readonly memories: readonly MagpieMemoryItem[];
  readonly projects: readonly MagpieMemoryProject[];
  readonly currentProjectKey: string | null;
  readonly semanticEnabled: boolean;
}

export interface MemoryRecallResponse {
  readonly candidates: readonly MemoryRecallCandidate[];
  readonly currentProjectKey: string | null;
  readonly semanticUsed: boolean;
}

export interface MemoryDraftTurn {
  readonly role: "user" | "assistant";
  readonly text: string;
}

export interface MemoryDraftResponse {
  readonly text: string;
  readonly kind: MagpieMemoryKind;
  readonly scope: string;
  readonly why: string;
  readonly fallback: boolean;
  readonly error: string | null;
  readonly similarMemories: readonly MagpieMemoryItem[];
}

export interface MemoryOptimizeResponse {
  readonly optimizedPrompt: string;
  readonly notes: string | null;
}
