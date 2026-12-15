import { probeArchifyFiles, type ArchifyProbeItem } from "../workbench/api";

const MAX_BATCH_SIZE = 20;

interface PendingProbeWaiter {
  readonly resolve: (item: ArchifyProbeItem | null) => void;
  readonly reject: (error: unknown) => void;
}

interface PendingBatchGroup {
  readonly environmentId: string;
  readonly threadId: string;
  readonly paths: Map<string, PendingProbeWaiter[]>;
}

const probeCache = new Map<string, ArchifyProbeItem>();
const pendingGroups = new Map<string, PendingBatchGroup>();
let flushScheduled = false;

function buildCacheKey(environmentId: string, threadId: string, path: string): string {
  return `${environmentId}\0${threadId}\0${path}`;
}

function buildGroupKey(environmentId: string, threadId: string): string {
  return `${environmentId}\0${threadId}`;
}

async function flushPendingGroups(): Promise<void> {
  flushScheduled = false;
  const groups = [...pendingGroups.values()];
  pendingGroups.clear();

  await Promise.all(
    groups.map(async (group) => {
      const entries = [...group.paths.entries()];
      for (let start = 0; start < entries.length; start += MAX_BATCH_SIZE) {
        const chunk = entries.slice(start, start + MAX_BATCH_SIZE);
        const paths = chunk.map(([path]) => path);
        try {
          const response = await probeArchifyFiles(group.environmentId, {
            threadId: group.threadId,
            paths,
          });
          const itemByPath = new Map<string, ArchifyProbeItem>();
          for (const item of response.items) {
            itemByPath.set(item.path, item);
          }
          for (const [path, waiters] of chunk) {
            const matched = itemByPath.get(path) ?? { path, isArchify: false };
            probeCache.set(buildCacheKey(group.environmentId, group.threadId, path), matched);
            for (const waiter of waiters) {
              waiter.resolve(matched);
            }
          }
        } catch (error) {
          for (const [, waiters] of chunk) {
            for (const waiter of waiters) {
              waiter.reject(error);
            }
          }
        }
      }
    }),
  );
}

export function getCachedArchifyProbe(
  environmentId: string,
  threadId: string,
  path: string,
): ArchifyProbeItem | undefined {
  return probeCache.get(buildCacheKey(environmentId, threadId, path));
}

export function invalidateArchifyProbeCache(options?: {
  readonly environmentId?: string;
  readonly threadId?: string;
  readonly path?: string;
}): void {
  if (!options) {
    probeCache.clear();
    return;
  }
  if (options.environmentId && options.threadId && options.path) {
    probeCache.delete(buildCacheKey(options.environmentId, options.threadId, options.path));
    return;
  }
  for (const key of probeCache.keys()) {
    const [envId, threadId, path] = key.split("\0");
    if (options.environmentId && envId !== options.environmentId) continue;
    if (options.threadId && threadId !== options.threadId) continue;
    if (options.path && path !== options.path) continue;
    probeCache.delete(key);
  }
}

export function probeArchifyFile(input: {
  readonly environmentId: string;
  readonly threadId: string;
  readonly path: string;
  readonly forceRefresh?: boolean;
}): Promise<ArchifyProbeItem | null> {
  const path = input.path.trim();
  if (!input.environmentId || !input.threadId || !path) {
    return Promise.resolve(null);
  }

  const cacheKey = buildCacheKey(input.environmentId, input.threadId, path);
  if (input.forceRefresh) {
    probeCache.delete(cacheKey);
  } else {
    const cached = probeCache.get(cacheKey);
    if (cached !== undefined) {
      return Promise.resolve(cached);
    }
  }

  return new Promise<ArchifyProbeItem | null>((resolve, reject) => {
    const groupKey = buildGroupKey(input.environmentId, input.threadId);
    let group = pendingGroups.get(groupKey);
    if (!group) {
      group = {
        environmentId: input.environmentId,
        threadId: input.threadId,
        paths: new Map(),
      };
      pendingGroups.set(groupKey, group);
    }
    const waiters = group.paths.get(path);
    if (waiters) {
      waiters.push({ resolve, reject });
    } else {
      group.paths.set(path, [{ resolve, reject }]);
    }

    if (!flushScheduled) {
      flushScheduled = true;
      queueMicrotask(() => {
        void flushPendingGroups();
      });
    }
  });
}

export function probeArchifyFileBatch(input: {
  readonly environmentId: string;
  readonly threadId: string;
  readonly paths: readonly string[];
  readonly forceRefresh?: boolean;
}): Promise<ReadonlyMap<string, ArchifyProbeItem | null>> {
  const uniquePaths = [...new Set(input.paths.map((item) => item.trim()).filter(Boolean))];
  if (uniquePaths.length === 0) {
    return Promise.resolve(new Map());
  }
  return Promise.all(
    uniquePaths.map(async (path) => {
      const item = await probeArchifyFile({
        environmentId: input.environmentId,
        threadId: input.threadId,
        path,
        ...(input.forceRefresh !== undefined ? { forceRefresh: input.forceRefresh } : {}),
      });
      return [path, item] as const;
    }),
  ).then((pairs) => new Map(pairs));
}
