/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom my-repositories search hook */
import { useEffect, useRef, useState } from "react";

import {
  searchMyRepositories,
  type RepositorySearchResultData,
  type RepositorySourceFilter,
} from "./api";

export interface UseMyRepositoriesSearchResult {
  readonly data: RepositorySearchResultData | null;
  readonly isLoading: boolean;
  readonly isRefreshing: boolean;
  readonly error: string | null;
}

const QUERY_DEBOUNCE_MS = 160;

export function useMyRepositoriesSearch(input: {
  readonly active: boolean;
  readonly environmentId: string | null;
  readonly query: string;
  readonly sourceFilter: RepositorySourceFilter;
  readonly refreshNonce: number;
}): UseMyRepositoriesSearchResult {
  const [data, setData] = useState<RepositorySearchResultData | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const lastRefreshNonceRef = useRef(input.refreshNonce);
  const lastQueryRef = useRef(input.query);
  const hasLoadedRef = useRef(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches remote repository catalog from workbench sidecar when query/source/refresh changes
  useEffect(() => {
    if (!input.active || input.environmentId === null) {
      return;
    }

    const forceRefresh = input.refreshNonce !== lastRefreshNonceRef.current;
    const queryChanged = input.query !== lastQueryRef.current;
    lastRefreshNonceRef.current = input.refreshNonce;
    lastQueryRef.current = input.query;

    const controller = new AbortController();
    const delayMs = !forceRefresh && hasLoadedRef.current && queryChanged ? QUERY_DEBOUNCE_MS : 0;

    const runFetch = () => {
      if (forceRefresh) {
        setIsRefreshing(true);
      } else if (!hasLoadedRef.current) {
        setIsLoading(true);
      }
      setError(null);

      void searchMyRepositories({
        environmentId: input.environmentId!,
        query: input.query,
        source: input.sourceFilter,
        refresh: forceRefresh,
        limit: 1000,
        signal: controller.signal,
      })
        .then((result) => {
          if (controller.signal.aborted) return;
          hasLoadedRef.current = true;
          setData(result);
          setIsLoading(false);
          setIsRefreshing(false);
        })
        .catch((err: unknown) => {
          if (controller.signal.aborted) return;
          if (err instanceof DOMException && err.name === "AbortError") return;
          setIsLoading(false);
          setIsRefreshing(false);
          setError(err instanceof Error ? err.message : "加载仓库列表失败。");
        });
    };

    if (delayMs === 0) {
      runFetch();
      return () => {
        controller.abort();
      };
    }

    const timer = window.setTimeout(runFetch, delayMs);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [input.active, input.environmentId, input.query, input.sourceFilter, input.refreshNonce]);

  return { data, isLoading, isRefreshing, error };
}
