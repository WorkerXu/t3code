import type { EnvironmentId } from "@t3tools/contracts";
import { useEffect, useState } from "react";

import { resolveWorkbenchLocalEnvironment } from "../workbench/api";

interface WorkbenchHostDisk {
  readonly freeBytes: number;
  readonly totalBytes: number;
}

interface HostDiskCacheEntry {
  readonly value: WorkbenchHostDisk | null;
  readonly expiresAt: number;
}

interface HostDiskHookState {
  readonly environmentId: EnvironmentId;
  readonly value: WorkbenchHostDisk | null;
}

const HOST_DISK_CACHE_TTL_MS = 10_000;
const HOST_DISK_POLL_INTERVAL_MS = 15_000;

const hostDiskCache = new Map<string, HostDiskCacheEntry>();

export function resetWorkbenchHostDiskCache(): void {
  hostDiskCache.clear();
}

function readCachedHostDisk(environmentId: string): WorkbenchHostDisk | null | undefined {
  const entry = hostDiskCache.get(environmentId);
  if (entry === undefined) return undefined;
  if (Date.now() >= entry.expiresAt) {
    hostDiskCache.delete(environmentId);
    return undefined;
  }
  return entry.value;
}

function writeCachedHostDisk(environmentId: string, value: WorkbenchHostDisk | null): void {
  hostDiskCache.set(environmentId, {
    value,
    expiresAt: Date.now() + HOST_DISK_CACHE_TTL_MS,
  });
}

function sameHostDisk(left: WorkbenchHostDisk | null, right: WorkbenchHostDisk | null): boolean {
  if (left === right) return true;
  if (left === null || right === null) return false;
  return left.freeBytes === right.freeBytes && left.totalBytes === right.totalBytes;
}

function parseHostDiskBody(body: unknown): WorkbenchHostDisk | null {
  if (typeof body !== "object" || body === null) return null;
  const record = body as { readonly ok?: unknown; readonly data?: unknown };
  if (record.ok !== true || typeof record.data !== "object" || record.data === null) return null;
  const data = record.data as { readonly freeBytes?: unknown; readonly totalBytes?: unknown };
  if (
    typeof data.freeBytes !== "number" ||
    typeof data.totalBytes !== "number" ||
    !Number.isFinite(data.freeBytes) ||
    !Number.isFinite(data.totalBytes) ||
    data.freeBytes < 0 ||
    data.totalBytes <= 0
  ) {
    return null;
  }
  return {
    freeBytes: Math.min(data.freeBytes, data.totalBytes),
    totalBytes: data.totalBytes,
  };
}

async function fetchWorkbenchHostDisk(
  environmentId: EnvironmentId,
  signal: AbortSignal,
): Promise<WorkbenchHostDisk | null> {
  try {
    const localEnvironmentId = await resolveWorkbenchLocalEnvironment(environmentId);
    if (signal.aborted || localEnvironmentId !== environmentId) {
      return null;
    }
    const params = new URLSearchParams({ environmentId });
    const response = await fetch(`/api/workbench/host-disk?${params.toString()}`, {
      method: "GET",
      credentials: "include",
      headers: { accept: "application/json" },
      signal,
    });
    if (!response.ok) return null;
    return parseHostDiskBody(await response.json());
  } catch {
    return null;
  }
}

export function useWorkbenchHostDisk(
  environmentId: EnvironmentId,
  enabled: boolean,
): { readonly freeBytes: number; readonly totalBytes: number } | null {
  const [diskState, setDiskState] = useState<HostDiskHookState | null>(() => {
    if (!enabled) return null;
    const cached = readCachedHostDisk(environmentId);
    return cached === undefined ? null : { environmentId, value: cached };
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls local sidecar host-disk endpoint as a read-only fallback when server telemetry omits disk capacity
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    let activeController: AbortController | null = null;

    const load = async (allowCache: boolean) => {
      if (allowCache) {
        const cached = readCachedHostDisk(environmentId);
        if (cached !== undefined) {
          await Promise.resolve();
          if (!cancelled) {
            setDiskState((previous) =>
              previous !== null &&
              previous.environmentId === environmentId &&
              sameHostDisk(previous.value, cached)
                ? previous
                : { environmentId, value: cached },
            );
          }
          return;
        }
      }
      activeController?.abort();
      const controller = new AbortController();
      activeController = controller;
      const value = await fetchWorkbenchHostDisk(environmentId, controller.signal);
      if (cancelled || controller.signal.aborted) return;
      writeCachedHostDisk(environmentId, value);
      setDiskState((previous) =>
        previous !== null &&
        previous.environmentId === environmentId &&
        sameHostDisk(previous.value, value)
          ? previous
          : { environmentId, value },
      );
    };

    void load(true);
    const interval = globalThis.setInterval(() => {
      void load(false);
    }, HOST_DISK_POLL_INTERVAL_MS);

    return () => {
      cancelled = true;
      activeController?.abort();
      globalThis.clearInterval(interval);
    };
  }, [environmentId, enabled]);

  if (!enabled || diskState === null || diskState.environmentId !== environmentId) {
    return null;
  }
  return diskState.value;
}
