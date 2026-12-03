/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom my-repositories search hook */
import { useEffect, useRef, useState } from "react";

import {
  searchMyRepositories,
  type RepositoryEntryData,
  type RepositorySearchResultData,
  type RepositorySourceFilter,
} from "./api";
import { rankRepositoriesLocal } from "./fuzzy";

export interface UseMyRepositoriesSearchResult {
  readonly data: RepositorySearchResultData | null;
  readonly isLoading: boolean;
  readonly isRefreshing: boolean;
  readonly isSearchingRemote: boolean;
  readonly error: string | null;
}

const REMOTE_SEARCH_DEBOUNCE_MS = 350;
const REMOTE_SEARCH_LOCAL_MATCH_THRESHOLD = 5;

const catalogCache = new Map<string, RepositorySearchResultData>();

function mergeUniqueRepos(
  base: readonly RepositoryEntryData[],
  extra: readonly RepositoryEntryData[],
): readonly RepositoryEntryData[] {
  if (extra.length === 0) return base;
  const seen = new Set<string>();
  const merged: RepositoryEntryData[] = [];
  for (const repo of base) {
    if (seen.has(repo.id)) continue;
    seen.add(repo.id);
    merged.push(repo);
  }
  for (const repo of extra) {
    if (seen.has(repo.id)) continue;
    seen.add(repo.id);
    merged.push(repo);
  }
  return merged;
}

export function useMyRepositoriesSearch(input: {
  readonly active: boolean;
  readonly environmentId: string | null;
  readonly query: string;
  readonly sourceFilter: RepositorySourceFilter;
  readonly refreshNonce: number;
}): UseMyRepositoriesSearchResult {
  const [catalogState, setCatalogState] = useState<{
    readonly environmentId: string | null;
    readonly result: RepositorySearchResultData | null;
  }>(() => ({
    environmentId: input.environmentId,
    result: input.environmentId ? (catalogCache.get(input.environmentId) ?? null) : null,
  }));
  const [settledRequest, setSettledRequest] = useState<{
    readonly key: string | null;
    readonly error: string | null;
  }>({
    key: null,
    error: null,
  });
  const [extraRemoteState, setExtraRemoteState] = useState<{
    readonly key: string | null;
    readonly items: readonly RepositoryEntryData[];
  }>({
    key: null,
    items: [],
  });
  const [activeRemoteKey, setActiveRemoteKey] = useState<string | null>(null);
  const lastRefreshNonceRef = useRef(input.refreshNonce);
  const searchedRemoteQueriesRef = useRef<Set<string>>(new Set());

  const requestKey =
    input.active && input.environmentId !== null
      ? `${input.environmentId}:${String(input.refreshNonce)}`
      : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads repository catalog from local sidecar on open or manual refresh with instant cache display
  useEffect(() => {
    if (!input.active || input.environmentId === null || requestKey === null) {
      return;
    }

    const envId = input.environmentId;
    const forceRefresh = input.refreshNonce !== lastRefreshNonceRef.current;
    lastRefreshNonceRef.current = input.refreshNonce;
    if (forceRefresh) {
      searchedRemoteQueriesRef.current.clear();
    }

    const cached = catalogCache.get(envId) ?? null;
    const controller = new AbortController();
    void searchMyRepositories({
      environmentId: envId,
      source: "all",
      refresh: forceRefresh,
      limit: 1000,
      signal: controller.signal,
    })
      .then((result) => {
        if (controller.signal.aborted) return;
        catalogCache.set(envId, result);
        setCatalogState({ environmentId: envId, result });
        setSettledRequest({ key: requestKey, error: null });
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        if (err instanceof DOMException && err.name === "AbortError") return;
        setSettledRequest({
          key: requestKey,
          error:
            cached === null || forceRefresh
              ? err instanceof Error
                ? err.message
                : "加载仓库列表失败。"
              : null,
        });
      });

    return () => {
      controller.abort();
    };
  }, [input.active, input.environmentId, input.refreshNonce, requestKey]);

  const activeCatalog =
    catalogState.environmentId === input.environmentId
      ? catalogState.result
      : input.environmentId
        ? (catalogCache.get(input.environmentId) ?? null)
        : null;
  const activeExtraRemote = extraRemoteState.key === requestKey ? extraRemoteState.items : [];

  const data: RepositorySearchResultData | null = (() => {
    if (activeCatalog === null) return null;
    const merged = mergeUniqueRepos(activeCatalog.items, activeExtraRemote);
    const filteredBySource =
      input.sourceFilter === "all"
        ? merged
        : merged.filter((repo) => repo.source === input.sourceFilter);
    const ranked = rankRepositoriesLocal(filteredBySource, input.query, 1000);
    return {
      items: ranked.items,
      totalMatched: ranked.totalMatched,
      sources: activeCatalog.sources,
      fetchedAt: activeCatalog.fetchedAt,
    };
  })();

  const isRequestPending = requestKey !== null && settledRequest.key !== requestKey;
  const isRefreshing = isRequestPending && input.refreshNonce > 0;
  const isLoading = isRequestPending && !isRefreshing && activeCatalog === null;
  const error =
    requestKey !== null && settledRequest.key === requestKey ? settledRequest.error : null;

  const trimmedQuery = input.query.trim();
  const gitlabReady = activeCatalog?.sources.gitlab.status === "ready";
  const localMatchedCount = data?.totalMatched ?? 0;
  const shouldSearchRemote =
    input.active &&
    input.environmentId !== null &&
    requestKey !== null &&
    gitlabReady &&
    input.sourceFilter !== "github" &&
    trimmedQuery.length >= 2 &&
    localMatchedCount < REMOTE_SEARCH_LOCAL_MATCH_THRESHOLD;
  const expectedRemoteKey =
    shouldSearchRemote && requestKey !== null
      ? `${requestKey}:${trimmedQuery.toLowerCase()}`
      : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- performs debounced non-blocking background GitLab remote search when local matches are few
  useEffect(() => {
    if (
      !shouldSearchRemote ||
      input.environmentId === null ||
      requestKey === null ||
      expectedRemoteKey === null
    ) {
      return;
    }

    if (searchedRemoteQueriesRef.current.has(expectedRemoteKey)) {
      return;
    }

    const envId = input.environmentId;
    const remoteKey = expectedRemoteKey;
    const catalogKey = requestKey;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      setActiveRemoteKey(remoteKey);
      void searchMyRepositories({
        environmentId: envId,
        query: trimmedQuery,
        source: "gitlab",
        remote: true,
        limit: 100,
        signal: controller.signal,
      })
        .then((remoteResult) => {
          if (controller.signal.aborted) return;
          searchedRemoteQueriesRef.current.add(remoteKey);
          if (remoteResult.items.length > 0) {
            setExtraRemoteState((prev) => ({
              key: catalogKey,
              items: mergeUniqueRepos(
                prev.key === catalogKey ? prev.items : [],
                remoteResult.items,
              ),
            }));
          }
          setActiveRemoteKey((prev) => (prev === remoteKey ? null : prev));
        })
        .catch(() => {
          if (controller.signal.aborted) return;
          setActiveRemoteKey((prev) => (prev === remoteKey ? null : prev));
        });
    }, REMOTE_SEARCH_DEBOUNCE_MS);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [shouldSearchRemote, input.environmentId, requestKey, expectedRemoteKey, trimmedQuery]);

  const isSearchingRemote = expectedRemoteKey !== null && activeRemoteKey === expectedRemoteKey;

  return { data, isLoading, isRefreshing, isSearchingRemote, error };
}
