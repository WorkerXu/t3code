import { create } from "zustand";

import {
  fetchPromptAutocompleteKnowledge,
  fetchPromptHistoryIndex,
  type KnowledgeAutocompleteCardData,
  type PromptAutocompleteRewriteSuggestionData,
  type PromptHistoryEntryData,
  type PromptHistoryEntryKind,
} from "../workbench/api";
import { cleanClientPromptText, extractClientPromptEntries } from "./cleaner";

export const PROMPT_AUTOCOMPLETE_ENABLED_STORAGE_KEY =
  "t3code:workbench:prompt-autocomplete-enabled-v1";
export const PROMPT_AUTOCOMPLETE_KNOWLEDGE_ENABLED_STORAGE_KEY =
  "t3code:workbench:prompt-autocomplete-knowledge-enabled-v1";
export const PROMPT_AUTOCOMPLETE_RECALL_ENABLED_STORAGE_KEY =
  "t3code:workbench:prompt-autocomplete-recall-enabled-v1";
export const PROMPT_AUTOCOMPLETE_REWRITE_ENABLED_STORAGE_KEY =
  "t3code:workbench:prompt-autocomplete-rewrite-enabled-v1";

export const REWRITE_CACHE_TTL_MS = 5 * 60_000;

const STALE_AFTER_MS = 60_000;
const KNOWLEDGE_STALE_AFTER_MS = 60_000;
const MAX_KNOWLEDGE_SCOPES = 16;
const MAX_REWRITE_LRU_ENTRIES = 32;
const MAX_FULL_ENTRIES = 2_000;
const MAX_CLAUSE_ENTRIES = 3_000;
const MAX_PROJECT_IDS = 10;

export interface RewriteCacheEntry {
  readonly suggestions: readonly PromptAutocompleteRewriteSuggestionData[];
  readonly at: number;
}

export interface KnowledgeAutocompleteBucket {
  readonly cards: readonly KnowledgeAutocompleteCardData[];
  readonly revision: number;
  readonly updatedAt: string;
  readonly modelAvailable: boolean;
  readonly lastFetchedAt: number;
}

export function makeKnowledgeScopeKey(environmentId: string, projectCwd?: string | null): string {
  return `${environmentId}\u0000${projectCwd?.trim() ?? ""}`;
}

function readStoredBoolean(storageKey: string): boolean {
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (raw === null) return true;
    return raw !== "false" && raw !== "0";
  } catch {
    return true;
  }
}

function writeStoredBoolean(storageKey: string, enabled: boolean): void {
  try {
    window.localStorage.setItem(storageKey, enabled ? "true" : "false");
  } catch {
    // Ignore storage failures in restricted environments.
  }
}

function mergeProjectIds(
  existing: readonly string[],
  incoming: readonly string[],
): readonly string[] {
  const next: string[] = [];
  const seen = new Set<string>();
  for (const id of [...incoming, ...existing]) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    next.push(id);
    if (next.length >= MAX_PROJECT_IDS) break;
  }
  return next;
}

function upsertEntryInMap(
  map: Map<string, PromptHistoryEntryData>,
  text: string,
  kind: PromptHistoryEntryKind,
  timestampIso: string,
  projectId: string | null,
): void {
  const key = text.toLowerCase();
  const existing = map.get(key);
  if (existing) {
    const existingMs = Date.parse(existing.lastUsedAt);
    const nextMs = Date.parse(timestampIso);
    const useIncoming = !Number.isFinite(existingMs) || nextMs >= existingMs;
    map.set(key, {
      text: useIncoming ? text : existing.text,
      kind: existing.kind === "full" || kind === "full" ? "full" : "clause",
      count: existing.count + 1,
      lastUsedAt: useIncoming ? timestampIso : existing.lastUsedAt,
      projectIds:
        projectId && projectId.length > 0
          ? mergeProjectIds(existing.projectIds, [projectId])
          : existing.projectIds,
    });
    return;
  }
  map.set(key, {
    text,
    kind,
    count: 1,
    lastUsedAt: timestampIso,
    projectIds: projectId && projectId.length > 0 ? [projectId] : [],
  });
}

function mergeServerAndLocalEntries(
  serverEntries: readonly PromptHistoryEntryData[],
  localEntries: readonly PromptHistoryEntryData[],
): readonly PromptHistoryEntryData[] {
  const byKey = new Map<string, PromptHistoryEntryData>();
  for (const entry of serverEntries) {
    byKey.set(entry.text.toLowerCase(), entry);
  }
  for (const local of localEntries) {
    const key = local.text.toLowerCase();
    const server = byKey.get(key);
    if (!server) {
      byKey.set(key, local);
      continue;
    }
    const serverMs = Date.parse(server.lastUsedAt);
    const localMs = Date.parse(local.lastUsedAt);
    if (Number.isFinite(localMs) && (!Number.isFinite(serverMs) || localMs > serverMs)) {
      byKey.set(key, {
        text: local.text,
        kind: server.kind === "full" || local.kind === "full" ? "full" : "clause",
        count: Math.max(server.count, local.count),
        lastUsedAt: local.lastUsedAt,
        projectIds: mergeProjectIds(server.projectIds, local.projectIds),
      });
    }
  }
  return boundEntries([...byKey.values()]);
}

function boundEntries(
  entries: readonly PromptHistoryEntryData[],
): readonly PromptHistoryEntryData[] {
  const full: PromptHistoryEntryData[] = [];
  const clause: PromptHistoryEntryData[] = [];
  for (const entry of entries) {
    if (entry.kind === "full") full.push(entry);
    else clause.push(entry);
  }
  if (full.length <= MAX_FULL_ENTRIES && clause.length <= MAX_CLAUSE_ENTRIES) {
    return [...full, ...clause];
  }
  const byRecencyAndCount = (a: PromptHistoryEntryData, b: PromptHistoryEntryData) =>
    Date.parse(b.lastUsedAt) - Date.parse(a.lastUsedAt) || b.count - a.count;
  full.sort(byRecencyAndCount);
  clause.sort(byRecencyAndCount);
  return [...full.slice(0, MAX_FULL_ENTRIES), ...clause.slice(0, MAX_CLAUSE_ENTRIES)];
}

const inflightByEnv = new Map<string, Promise<void>>();
const inflightKnowledgeByScope = new Map<string, Promise<void>>();

function trimKnowledgeScopes(
  scopes: Readonly<Record<string, KnowledgeAutocompleteBucket>>,
): Readonly<Record<string, KnowledgeAutocompleteBucket>> {
  const entries = Object.entries(scopes);
  if (entries.length <= MAX_KNOWLEDGE_SCOPES) return scopes;
  entries.sort((left, right) => right[1].lastFetchedAt - left[1].lastFetchedAt);
  return Object.fromEntries(entries.slice(0, MAX_KNOWLEDGE_SCOPES));
}

interface PromptAutocompleteState {
  readonly enabled: boolean;
  readonly knowledgeEnabled: boolean;
  readonly recallEnabled: boolean;
  readonly rewriteEnabled: boolean;
  readonly entries: readonly PromptHistoryEntryData[];
  readonly localRecorded: readonly PromptHistoryEntryData[];
  readonly loadedEnvironmentId: string | null;
  readonly lastFetchedAt: number | null;
  readonly revision: number;
  readonly status: "idle" | "loading" | "ready" | "error";
  readonly knowledgeByScope: Readonly<Record<string, KnowledgeAutocompleteBucket>>;
  readonly rewriteCache: Readonly<Record<string, RewriteCacheEntry>>;

  setEnabled: (enabled: boolean) => void;
  setKnowledgeEnabled: (enabled: boolean) => void;
  setRecallEnabled: (enabled: boolean) => void;
  setRewriteEnabled: (enabled: boolean) => void;
  ensureLoaded: (
    environmentId: string,
    options?: { readonly force?: boolean; readonly nowMs?: number },
  ) => Promise<void>;
  ensureKnowledgeLoaded: (
    environmentId: string,
    projectCwd?: string | null,
    options?: { readonly force?: boolean; readonly nowMs?: number },
  ) => Promise<void>;
  cacheRewriteSuggestions: (
    key: string,
    suggestions: readonly PromptAutocompleteRewriteSuggestionData[],
    nowMs?: number,
  ) => void;
  recordSentPrompt: (text: string, projectId?: string | null, nowIso?: string) => void;
}

export const usePromptAutocompleteStore = create<PromptAutocompleteState>((set, get) => ({
  enabled: readStoredBoolean(PROMPT_AUTOCOMPLETE_ENABLED_STORAGE_KEY),
  knowledgeEnabled: readStoredBoolean(PROMPT_AUTOCOMPLETE_KNOWLEDGE_ENABLED_STORAGE_KEY),
  recallEnabled: readStoredBoolean(PROMPT_AUTOCOMPLETE_RECALL_ENABLED_STORAGE_KEY),
  rewriteEnabled: readStoredBoolean(PROMPT_AUTOCOMPLETE_REWRITE_ENABLED_STORAGE_KEY),
  entries: [],
  localRecorded: [],
  loadedEnvironmentId: null,
  lastFetchedAt: null,
  revision: 0,
  status: "idle",
  knowledgeByScope: {},
  rewriteCache: {},

  setEnabled: (enabled) => {
    writeStoredBoolean(PROMPT_AUTOCOMPLETE_ENABLED_STORAGE_KEY, enabled);
    set({ enabled });
  },

  setKnowledgeEnabled: (knowledgeEnabled) => {
    writeStoredBoolean(PROMPT_AUTOCOMPLETE_KNOWLEDGE_ENABLED_STORAGE_KEY, knowledgeEnabled);
    set({ knowledgeEnabled });
  },

  setRecallEnabled: (recallEnabled) => {
    writeStoredBoolean(PROMPT_AUTOCOMPLETE_RECALL_ENABLED_STORAGE_KEY, recallEnabled);
    set({ recallEnabled });
  },

  setRewriteEnabled: (rewriteEnabled) => {
    writeStoredBoolean(PROMPT_AUTOCOMPLETE_REWRITE_ENABLED_STORAGE_KEY, rewriteEnabled);
    set({ rewriteEnabled });
  },

  ensureLoaded: async (environmentId, options = {}) => {
    if (!environmentId) return;
    const state = get();
    if (!state.enabled) return;

    const nowMs = options.nowMs ?? Date.now();
    const sameEnv = state.loadedEnvironmentId === environmentId;
    if (
      !options.force &&
      sameEnv &&
      state.lastFetchedAt !== null &&
      nowMs - state.lastFetchedAt < STALE_AFTER_MS
    ) {
      return;
    }

    const existingInflight = inflightByEnv.get(environmentId);
    if (existingInflight) {
      return existingInflight;
    }

    const isBackgroundRefresh = sameEnv && state.entries.length > 0;
    if (!isBackgroundRefresh) {
      set({ status: "loading" });
    }

    const request = fetchPromptHistoryIndex(environmentId)
      .then((index) => {
        const current = get();
        const serverUpdatedMs = Date.parse(index.updatedAt);
        const remainingLocal = current.localRecorded.filter((entry) => {
          const entryMs = Date.parse(entry.lastUsedAt);
          return (
            !Number.isFinite(serverUpdatedMs) ||
            (Number.isFinite(entryMs) && entryMs > serverUpdatedMs)
          );
        });
        const merged = mergeServerAndLocalEntries(index.entries, remainingLocal);
        set({
          entries: merged,
          localRecorded: remainingLocal,
          loadedEnvironmentId: environmentId,
          lastFetchedAt: Date.now(),
          revision: index.revision,
          status: "ready",
        });
      })
      .catch(() => {
        if (!isBackgroundRefresh) {
          set({ status: "error", lastFetchedAt: Date.now() });
        }
      })
      .finally(() => {
        inflightByEnv.delete(environmentId);
      });

    inflightByEnv.set(environmentId, request);
    return request;
  },

  ensureKnowledgeLoaded: async (environmentId, projectCwd = null, options = {}) => {
    if (!environmentId) return;
    const state = get();
    if (!state.enabled || !state.knowledgeEnabled) return;

    const scopeKey = makeKnowledgeScopeKey(environmentId, projectCwd);
    const nowMs = options.nowMs ?? Date.now();
    const existing = state.knowledgeByScope[scopeKey];
    if (!options.force && existing && nowMs - existing.lastFetchedAt < KNOWLEDGE_STALE_AFTER_MS) {
      return;
    }

    const inflight = inflightKnowledgeByScope.get(scopeKey);
    if (inflight) {
      return inflight;
    }

    const request = fetchPromptAutocompleteKnowledge(environmentId, projectCwd)
      .then((index) => {
        set((current) => ({
          knowledgeByScope: trimKnowledgeScopes({
            ...current.knowledgeByScope,
            [scopeKey]: {
              cards: index.cards,
              revision: index.revision,
              updatedAt: index.updatedAt,
              modelAvailable: index.modelAvailable,
              lastFetchedAt: Date.now(),
            },
          }),
        }));
      })
      .catch(() => {
        // Silent degradation: keep existing cached cards if any.
      })
      .finally(() => {
        inflightKnowledgeByScope.delete(scopeKey);
      });

    inflightKnowledgeByScope.set(scopeKey, request);
    return request;
  },

  cacheRewriteSuggestions: (key, suggestions, nowMs) => {
    if (!key) return;
    const timestamp = nowMs ?? Date.now();
    set((state) => {
      const next: Record<string, RewriteCacheEntry> = {};
      const entries = Object.entries(state.rewriteCache).filter(
        ([entryKey, entryValue]) =>
          entryKey !== key && timestamp - entryValue.at <= REWRITE_CACHE_TTL_MS,
      );
      const kept =
        entries.length >= MAX_REWRITE_LRU_ENTRIES
          ? entries.slice(entries.length - MAX_REWRITE_LRU_ENTRIES + 1)
          : entries;
      for (const [entryKey, entryValue] of kept) {
        next[entryKey] = entryValue;
      }
      next[key] = { suggestions, at: timestamp };
      return { rewriteCache: next };
    });
  },

  recordSentPrompt: (text, projectId = null, nowIso) => {
    const cleaned = cleanClientPromptText(text);
    if (cleaned.length === 0) return;
    const extracted = extractClientPromptEntries(cleaned);
    if (extracted.full === null && extracted.clauses.length === 0) return;

    const timestampIso = nowIso ?? new Date().toISOString();
    set((state) => {
      const entriesMap = new Map<string, PromptHistoryEntryData>();
      for (const entry of state.entries) {
        entriesMap.set(entry.text.toLowerCase(), entry);
      }
      const localMap = new Map<string, PromptHistoryEntryData>();
      for (const entry of state.localRecorded) {
        localMap.set(entry.text.toLowerCase(), entry);
      }

      if (extracted.full !== null) {
        upsertEntryInMap(entriesMap, extracted.full, "full", timestampIso, projectId);
        upsertEntryInMap(localMap, extracted.full, "full", timestampIso, projectId);
      }
      for (const clause of extracted.clauses) {
        upsertEntryInMap(entriesMap, clause, "clause", timestampIso, projectId);
        upsertEntryInMap(localMap, clause, "clause", timestampIso, projectId);
      }

      return {
        entries: boundEntries([...entriesMap.values()]),
        localRecorded: [...localMap.values()].slice(-200),
      };
    });
  },
}));
