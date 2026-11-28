import { useAtomValue } from "@effect/atom-react";
import {
  type ArchivedSnapshotEntry,
  createArchivedThreadSnapshotsAtomFamily,
  makeArchivedThreadsEnvironmentKey,
} from "@t3tools/client-runtime/state/threads";
import type { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";

import { orchestrationEnvironment } from "../state/orchestration";
import { serverEnvironment } from "../state/server";
import { environmentThreadShells } from "../state/threads";
import { appAtomRegistry } from "../rpc/atomRegistry";

function archivedSnapshotAtom(environmentId: EnvironmentId) {
  return orchestrationEnvironment.archivedShellSnapshot({
    environmentId,
    input: {},
  });
}

const archivedSnapshotsAtom = createArchivedThreadSnapshotsAtomFamily({
  getSnapshotAtom: archivedSnapshotAtom,
  hiddenThreadTagsAtom: serverEnvironment.hiddenThreadTagsAtom,
  hiddenThreadKeysAtom: environmentThreadShells.hiddenThreadKeysAtom,
  liveThreadRefsAtom: environmentThreadShells.threadRefsAtom,
  anyEnvironmentHidingAtom: environmentThreadShells.anyEnvironmentHidingAtom,
  labelPrefix: "web:archived-thread-snapshots",
});

export function refreshArchivedThreadsForEnvironment(environmentId: EnvironmentId): void {
  appAtomRegistry.refresh(archivedSnapshotAtom(environmentId));
}

/**
 * Waits for the archive page for one environment, fetching it when the cache is
 * cold. Cascade traversal needs every archived parent link, so callers must
 * treat `false` (or a throw) as "cannot prove the family is complete".
 */
export async function ensureArchivedThreadsLoaded(environmentId: EnvironmentId): Promise<boolean> {
  const atom = archivedSnapshotAtom(environmentId);
  const current = appAtomRegistry.get(atom);
  if (AsyncResult.isSuccess(current) && !current.waiting) return true;
  const result = await executeAtomQuery(appAtomRegistry, atom, {
    label: "web:archived-thread-snapshots",
    reportFailure: false,
    reportDefect: false,
    refresh: AsyncResult.isFailure(current) && !current.waiting,
  });
  return AsyncResult.isSuccess(result);
}

/**
 * The already-loaded archive page for one environment, if any. Fork traversal
 * uses it only as a parent-link graph; archived rows never become visible list
 * entries through this read.
 */
export function readArchivedThreadSnapshotsForEnvironment(
  environmentId: EnvironmentId,
): ArchivedSnapshotEntry | null {
  const result = appAtomRegistry.get(archivedSnapshotAtom(environmentId));
  return AsyncResult.isSuccess(result) && !result.waiting
    ? { environmentId, snapshot: result.value }
    : null;
}

export function useArchivedThreadSnapshots(environmentIds: ReadonlyArray<EnvironmentId>): {
  readonly snapshots: ReadonlyArray<ArchivedSnapshotEntry>;
  readonly error: string | null;
  readonly isLoading: boolean;
  readonly refresh: () => void;
} {
  const environmentKey = makeArchivedThreadsEnvironmentKey(environmentIds);
  const result = useAtomValue(archivedSnapshotsAtom(environmentKey));
  const refresh = () => {
    for (const environmentId of environmentIds) {
      appAtomRegistry.refresh(archivedSnapshotAtom(environmentId));
    }
  };

  return {
    ...result,
    refresh,
  };
}
