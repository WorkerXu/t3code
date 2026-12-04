import { create } from "zustand";

import {
  fetchProjectCustomPages,
  subscribeProjectPagesChanged,
  type ProjectCustomPageSummaryData,
} from "../hindsight-project/api";
import {
  fetchPromptHistoryIndex,
  type PromptHistoryEntryData,
  type PromptHistoryEntryKind,
} from "../workbench/api";
import {
  cleanClientPromptText,
  extractClientPromptEntries,
  normalizePromptHistoryKey,
} from "./cleaner";

export const PROMPT_AUTOCOMPLETE_ENABLED_STORAGE_KEY =
  "t3code:workbench:prompt-autocomplete-enabled-v1";
export const PROMPT_AUTOCOMPLETE_PAGES_ENABLED_STORAGE_KEY =
  "t3code:workbench:prompt-autocomplete-pages-enabled-v1";

const STALE_AFTER_MS = 60_000;
const PAGES_STALE_AFTER_MS = 60_000;
const MAX_PAGE_SCOPES = 16;
const MAX_FULL_ENTRIES = 2_000;
const MAX_SUFFIX_ENTRIES = 1_500;
const MAX_CLAUSE_ENTRIES = 3_000;
const MIN_SUFFIX_COUNT = 2;
const MAX_PROJECT_IDS = 10;

export interface ProjectPagesAutocompleteBucket {
  readonly bankId: string | null;
  readonly pages: readonly ProjectCustomPageSummaryData[];
  readonly lastFetchedAt: number;
}

export function makePagesScopeKey(environmentId: string, projectCwd?: string | null): string {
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

function mergeEntryKind(
  existing: PromptHistoryEntryKind,
  incoming: PromptHistoryEntryKind,
): PromptHistoryEntryKind {
  if (existing === "full" || incoming === "full") return "full";
  if (existing === "suffix" || incoming === "suffix") return "suffix";
  return "clause";
}

function upsertEntryInMap(
  map: Map<string, PromptHistoryEntryData>,
  text: string,
  kind: PromptHistoryEntryKind,
  timestampIso: string,
  projectId: string | null,
): PromptHistoryEntryData | null {
  const key = normalizePromptHistoryKey(text);
  if (key.length === 0) return null;
  const existing = map.get(key);
  if (existing) {
    const existingMs = Date.parse(existing.lastUsedAt);
    const nextMs = Date.parse(timestampIso);
    const useIncoming = !Number.isFinite(existingMs) || nextMs >= existingMs;
    const nextEntry: PromptHistoryEntryData = {
      text: useIncoming ? text : existing.text,
      kind: mergeEntryKind(existing.kind, kind),
      count: existing.count + 1,
      lastUsedAt: useIncoming ? timestampIso : existing.lastUsedAt,
      projectIds:
        projectId && projectId.length > 0
          ? mergeProjectIds(existing.projectIds, [projectId])
          : existing.projectIds,
    };
    map.set(key, nextEntry);
    return nextEntry;
  }
  const created: PromptHistoryEntryData = {
    text,
    kind,
    count: 1,
    lastUsedAt: timestampIso,
    projectIds: projectId && projectId.length > 0 ? [projectId] : [],
  };
  map.set(key, created);
  return created;
}

function mergeServerAndLocalEntries(
  serverEntries: readonly PromptHistoryEntryData[],
  localEntries: readonly PromptHistoryEntryData[],
): readonly PromptHistoryEntryData[] {
  const byKey = new Map<string, PromptHistoryEntryData>();
  for (const entry of serverEntries) {
    const key = normalizePromptHistoryKey(entry.text);
    if (key.length > 0) {
      byKey.set(key, entry);
    }
  }
  for (const local of localEntries) {
    const key = normalizePromptHistoryKey(local.text);
    if (key.length === 0) continue;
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
        kind: mergeEntryKind(server.kind, local.kind),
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
  const suffix: PromptHistoryEntryData[] = [];
  const clause: PromptHistoryEntryData[] = [];
  for (const entry of entries) {
    if (entry.kind === "full") {
      full.push(entry);
    } else if (entry.kind === "suffix") {
      if (entry.count >= MIN_SUFFIX_COUNT) {
        suffix.push(entry);
      }
    } else {
      clause.push(entry);
    }
  }
  if (
    full.length <= MAX_FULL_ENTRIES &&
    suffix.length <= MAX_SUFFIX_ENTRIES &&
    clause.length <= MAX_CLAUSE_ENTRIES
  ) {
    return [...full, ...suffix, ...clause];
  }
  const byRecencyAndCount = (a: PromptHistoryEntryData, b: PromptHistoryEntryData) =>
    Date.parse(b.lastUsedAt) - Date.parse(a.lastUsedAt) || b.count - a.count;
  full.sort(byRecencyAndCount);
  suffix.sort(byRecencyAndCount);
  clause.sort(byRecencyAndCount);
  return [
    ...full.slice(0, MAX_FULL_ENTRIES),
    ...suffix.slice(0, MAX_SUFFIX_ENTRIES),
    ...clause.slice(0, MAX_CLAUSE_ENTRIES),
  ];
}

const inflightByEnv = new Map<string, Promise<void>>();
const inflightPagesByScope = new Map<string, Promise<void>>();

function trimPageScopes(
  scopes: Readonly<Record<string, ProjectPagesAutocompleteBucket>>,
): Readonly<Record<string, ProjectPagesAutocompleteBucket>> {
  const entries = Object.entries(scopes);
  if (entries.length <= MAX_PAGE_SCOPES) return scopes;
  entries.sort((left, right) => right[1].lastFetchedAt - left[1].lastFetchedAt);
  return Object.fromEntries(entries.slice(0, MAX_PAGE_SCOPES));
}

interface PromptAutocompleteState {
  readonly enabled: boolean;
  readonly pagesEnabled: boolean;
  readonly entries: readonly PromptHistoryEntryData[];
  readonly localRecorded: readonly PromptHistoryEntryData[];
  readonly loadedEnvironmentId: string | null;
  readonly lastFetchedAt: number | null;
  readonly revision: number;
  readonly status: "idle" | "loading" | "ready" | "error";
  readonly pagesByScope: Readonly<Record<string, ProjectPagesAutocompleteBucket>>;
  readonly pagesVersion: number;

  setEnabled: (enabled: boolean) => void;
  setPagesEnabled: (enabled: boolean) => void;
  ensureLoaded: (
    environmentId: string,
    options?: { readonly force?: boolean; readonly nowMs?: number },
  ) => Promise<void>;
  ensurePagesLoaded: (
    environmentId: string,
    projectCwd?: string | null,
    options?: { readonly force?: boolean; readonly nowMs?: number },
  ) => Promise<void>;
  invalidatePagesCache: () => void;
  recordSentPrompt: (text: string, projectId?: string | null, nowIso?: string) => void;
}

export const usePromptAutocompleteStore = create<PromptAutocompleteState>((set, get) => ({
  enabled: readStoredBoolean(PROMPT_AUTOCOMPLETE_ENABLED_STORAGE_KEY),
  pagesEnabled: readStoredBoolean(PROMPT_AUTOCOMPLETE_PAGES_ENABLED_STORAGE_KEY),
  entries: [],
  localRecorded: [],
  loadedEnvironmentId: null,
  lastFetchedAt: null,
  revision: 0,
  status: "idle",
  pagesByScope: {},
  pagesVersion: 0,

  setEnabled: (enabled) => {
    writeStoredBoolean(PROMPT_AUTOCOMPLETE_ENABLED_STORAGE_KEY, enabled);
    set({ enabled });
  },

  setPagesEnabled: (pagesEnabled) => {
    writeStoredBoolean(PROMPT_AUTOCOMPLETE_PAGES_ENABLED_STORAGE_KEY, pagesEnabled);
    set({ pagesEnabled });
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

  ensurePagesLoaded: async (environmentId, projectCwd = null, options = {}) => {
    if (!environmentId) return;
    const state = get();
    if (!state.enabled || !state.pagesEnabled) return;

    const trimmedCwd = projectCwd?.trim() ?? "";
    const scopeKey = makePagesScopeKey(environmentId, trimmedCwd);
    if (!trimmedCwd) {
      set((current) => ({
        pagesByScope: trimPageScopes({
          ...current.pagesByScope,
          [scopeKey]: {
            bankId: null,
            pages: [],
            lastFetchedAt: Date.now(),
          },
        }),
      }));
      return;
    }

    const nowMs = options.nowMs ?? Date.now();
    const existing = state.pagesByScope[scopeKey];
    if (!options.force && existing && nowMs - existing.lastFetchedAt < PAGES_STALE_AFTER_MS) {
      return;
    }

    const inflight = inflightPagesByScope.get(scopeKey);
    if (inflight) {
      return inflight;
    }

    const request = fetchProjectCustomPages({
      environmentId,
      workspaceRoot: trimmedCwd,
    })
      .then((res) => {
        set((current) => ({
          pagesByScope: trimPageScopes({
            ...current.pagesByScope,
            [scopeKey]: {
              bankId: res.bankId,
              pages: res.pages,
              lastFetchedAt: Date.now(),
            },
          }),
        }));
      })
      .catch(() => {
        // Silent degradation: keep existing cached pages if any.
      })
      .finally(() => {
        inflightPagesByScope.delete(scopeKey);
      });

    inflightPagesByScope.set(scopeKey, request);
    return request;
  },

  invalidatePagesCache: () => {
    inflightPagesByScope.clear();
    set((state) => ({
      pagesByScope: {},
      pagesVersion: state.pagesVersion + 1,
    }));
  },

  recordSentPrompt: (text, projectId = null, nowIso) => {
    const cleaned = cleanClientPromptText(text);
    if (cleaned.length === 0) return;
    const extracted = extractClientPromptEntries(cleaned);
    if (
      extracted.full === null &&
      extracted.clauses.length === 0 &&
      extracted.suffixes.length === 0
    ) {
      return;
    }

    const timestampIso = nowIso ?? new Date().toISOString();
    set((state) => {
      const entriesMap = new Map<string, PromptHistoryEntryData>();
      for (const entry of state.entries) {
        const key = normalizePromptHistoryKey(entry.text);
        if (key.length > 0) {
          entriesMap.set(key, entry);
        }
      }
      const localMap = new Map<string, PromptHistoryEntryData>();
      for (const entry of state.localRecorded) {
        const key = normalizePromptHistoryKey(entry.text);
        if (key.length > 0) {
          localMap.set(key, entry);
        }
      }

      if (extracted.full !== null) {
        upsertEntryInMap(entriesMap, extracted.full, "full", timestampIso, projectId);
        upsertEntryInMap(localMap, extracted.full, "full", timestampIso, projectId);
      }
      for (const clause of extracted.clauses) {
        upsertEntryInMap(entriesMap, clause, "clause", timestampIso, projectId);
        upsertEntryInMap(localMap, clause, "clause", timestampIso, projectId);
      }
      for (const suffix of extracted.suffixes) {
        const updatedLocal = upsertEntryInMap(localMap, suffix, "suffix", timestampIso, projectId);
        const suffixKey = normalizePromptHistoryKey(suffix);
        if (suffixKey.length === 0) continue;
        if (entriesMap.has(suffixKey)) {
          upsertEntryInMap(entriesMap, suffix, "suffix", timestampIso, projectId);
        } else if (updatedLocal && updatedLocal.count >= MIN_SUFFIX_COUNT) {
          entriesMap.set(suffixKey, updatedLocal);
        }
      }

      return {
        entries: boundEntries([...entriesMap.values()]),
        localRecorded: [...localMap.values()].slice(-200),
      };
    });
  },
}));

// Automatically invalidate cached custom pages when Project Settings adds/edits/deletes pages or folders.
subscribeProjectPagesChanged(() => {
  usePromptAutocompleteStore.getState().invalidatePagesCache();
});
