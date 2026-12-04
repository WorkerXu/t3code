import { useEffect, useState } from "react";

import { fetchMemoryBankOptions, type HindsightBankOptionsResponseData } from "../workbench/api";

const CACHE_TTL_MS = 60_000;

interface CachedBankOptions {
  readonly data: HindsightBankOptionsResponseData;
  readonly fetchedAt: number;
}

const bankOptionsCache = new Map<string, CachedBankOptions>();

export function clearMemoryBankOptionsCache(): void {
  bankOptionsCache.clear();
}

export function useMemoryBankOptions(
  environmentId: string,
  bankId: string | null | undefined,
  enabled = true,
): {
  readonly data: HindsightBankOptionsResponseData | null;
  readonly loading: boolean;
} {
  const trimmedBank = bankId?.trim() || "";
  const cacheKey =
    enabled && environmentId && trimmedBank ? `${environmentId}\0${trimmedBank}` : "";
  const cachedEntry = cacheKey ? bankOptionsCache.get(cacheKey) : undefined;

  const [state, setState] = useState<{
    readonly key: string;
    readonly data: HindsightBankOptionsResponseData | null;
  } | null>(null);

  const resolvedData = state?.key === cacheKey ? state.data : (cachedEntry?.data ?? null);
  const loading = Boolean(cacheKey) && resolvedData === null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches and caches bank tags and mental models from sidecar for searchable multi-select controls
  useEffect(() => {
    if (!cacheKey) return;
    const entry = bankOptionsCache.get(cacheKey);
    if (entry && Date.now() - entry.fetchedAt < CACHE_TTL_MS) return;
    const controller = new AbortController();
    void fetchMemoryBankOptions(environmentId, trimmedBank, controller.signal)
      .then((loaded) => {
        if (controller.signal.aborted) return;
        bankOptionsCache.set(cacheKey, { data: loaded, fetchedAt: Date.now() });
        setState({ key: cacheKey, data: loaded });
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        if (err instanceof DOMException && err.name === "AbortError") return;
        setState({
          key: cacheKey,
          data: { bankId: trimmedBank, tags: [], mentalModels: [] },
        });
      });
    return () => {
      controller.abort();
    };
  }, [cacheKey, environmentId, trimmedBank]);

  return {
    data: resolvedData,
    loading,
  };
}
