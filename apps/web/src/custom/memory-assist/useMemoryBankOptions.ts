import { useEffect, useState } from "react";

import { fetchMemoryBankOptions, type HindsightBankOptionsResponseData } from "../workbench/api";

const DEFAULT_STALE_TIME_MS = 2_000;

interface CachedBankOptions {
  readonly data: HindsightBankOptionsResponseData;
  readonly fetchedAt: number;
}

interface UseMemoryBankOptionsConfig {
  readonly staleTimeMs?: number;
}

const bankOptionsCache = new Map<string, CachedBankOptions>();

export function clearMemoryBankOptionsCache(): void {
  bankOptionsCache.clear();
}

export function useMemoryBankOptions(
  environmentId: string,
  bankId: string | null | undefined,
  enabled = true,
  options?: UseMemoryBankOptionsConfig,
): {
  readonly data: HindsightBankOptionsResponseData | null;
  readonly loading: boolean;
} {
  const trimmedBank = bankId?.trim() || "";
  const cacheKey =
    enabled && environmentId && trimmedBank ? `${environmentId}\0${trimmedBank}` : "";
  const cachedEntry = cacheKey ? bankOptionsCache.get(cacheKey) : undefined;
  const staleTimeMs = Math.max(0, options?.staleTimeMs ?? DEFAULT_STALE_TIME_MS);

  const [state, setState] = useState<{
    readonly key: string;
    readonly data: HindsightBankOptionsResponseData | null;
    readonly fetchedAt: number;
  } | null>(null);

  const resolvedData =
    state?.key === cacheKey
      ? cachedEntry && cachedEntry.fetchedAt > state.fetchedAt
        ? cachedEntry.data
        : state.data
      : (cachedEntry?.data ?? null);
  const loading = Boolean(cacheKey) && resolvedData === null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- stale-while-revalidate fetch and cache for bank tags and mental models from sidecar
  useEffect(() => {
    if (!cacheKey) return;
    const entry = bankOptionsCache.get(cacheKey);
    if (entry && staleTimeMs > 0 && Date.now() - entry.fetchedAt < staleTimeMs) return;
    const controller = new AbortController();
    void fetchMemoryBankOptions(environmentId, trimmedBank, controller.signal)
      .then((loaded) => {
        if (controller.signal.aborted) return;
        const fetchedAt = Date.now();
        bankOptionsCache.set(cacheKey, { data: loaded, fetchedAt });
        setState({ key: cacheKey, data: loaded, fetchedAt });
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        if (err instanceof DOMException && err.name === "AbortError") return;
        if (bankOptionsCache.has(cacheKey)) return;
        setState({
          key: cacheKey,
          data: { bankId: trimmedBank, tags: [], mentalModels: [] },
          fetchedAt: 0,
        });
      });
    return () => {
      controller.abort();
    };
  }, [cacheKey, environmentId, staleTimeMs, trimmedBank]);

  return {
    data: resolvedData,
    loading,
  };
}
