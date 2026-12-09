import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";

export const DISPATCHED_SHELF_LABEL = "已分派";
export const DISPATCHED_SHELF_EXPANDED_KEY = "t3code:sidebar:dispatched-expanded";

interface DispatchedThreadCandidate {
  readonly id: string;
  readonly delegatedFrom?: unknown;
  readonly createdBy?: string | null | undefined;
  readonly creationSource?: string | null | undefined;
  readonly source?:
    | {
        readonly createdBy?: string | null | undefined;
        readonly creationSource?: string | null | undefined;
        readonly delegatedFrom?: unknown;
      }
    | null
    | undefined;
}

export function isDispatchedTopLevelThread(thread: DispatchedThreadCandidate): boolean {
  const createdBy = thread.createdBy ?? thread.source?.createdBy;
  const creationSource = thread.creationSource ?? thread.source?.creationSource;
  const delegatedFrom = thread.delegatedFrom ?? thread.source?.delegatedFrom;
  return (
    (createdBy === "agent" && creationSource === "mcp") ||
    delegatedFrom != null ||
    thread.id.startsWith("mcp:launch:")
  );
}

export function splitActiveAndDispatchedThreads<T extends DispatchedThreadCandidate>(
  activeThreads: readonly T[],
): {
  readonly activeThreads: readonly T[];
  readonly dispatchedThreads: readonly T[];
} {
  const regular: T[] = [];
  const dispatched: T[] = [];
  for (const thread of activeThreads) {
    if (isDispatchedTopLevelThread(thread)) {
      dispatched.push(thread);
    } else {
      regular.push(thread);
    }
  }
  return {
    activeThreads: regular,
    dispatchedThreads: dispatched,
  };
}

export function resolveVisibleDispatchedThreads<
  T extends { readonly environmentId: EnvironmentId; readonly id: ThreadId },
>(input: {
  readonly dispatchedThreads: readonly T[];
  readonly expanded: boolean;
  readonly routeThreadKey: string | null;
}): readonly T[] {
  if (input.expanded) return input.dispatchedThreads;
  if (input.routeThreadKey === null) return [];
  const routeThread = input.dispatchedThreads.find(
    (thread) =>
      scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)) === input.routeThreadKey,
  );
  return routeThread === undefined ? [] : [routeThread];
}
