import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentId, OrchestrationV2ThreadShell, ThreadId } from "@t3tools/contracts";

import type { ThreadLaunchDirection, ThreadLaunchRelation } from "./api";

export interface ThreadLaunchRow {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly direction: ThreadLaunchDirection;
  readonly launchedAt: string;
  readonly archived: boolean;
  readonly title: string;
  readonly status: string | null;
  /** The live or archived shell, when this client has one. */
  readonly shell: OrchestrationV2ThreadShell | null;
}

export function buildThreadLaunchRows(input: {
  readonly environmentId: EnvironmentId;
  readonly currentThreadId: ThreadId;
  readonly relations: ReadonlyArray<ThreadLaunchRelation>;
  readonly existingNeighborIds: ReadonlySet<ThreadId>;
  readonly existingNeighborKeys?: ReadonlySet<string> | undefined;
  readonly hiddenKeys: ReadonlySet<string>;
  readonly hidingAnywhere: boolean;
  readonly liveShells: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>;
  readonly archivedShells: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>;
  readonly resolvedTitles: Readonly<Record<string, string>>;
  readonly titleLookupSettled: boolean;
}): ReadonlyArray<ThreadLaunchRow> {
  const byTargetKey = new Map<string, ThreadLaunchRelation>();
  for (const relation of input.relations) {
    const isSameEnv = relation.environmentId === input.environmentId;
    if (isSameEnv && relation.threadId === input.currentThreadId) continue;
    const targetKey = threadKey({
      environmentId: relation.environmentId,
      threadId: relation.threadId,
    });
    if (isSameEnv && input.existingNeighborIds.has(relation.threadId)) continue;
    if (input.existingNeighborKeys?.has(targetKey) === true) continue;
    if (input.hiddenKeys.has(targetKey)) continue;
    if (isSameEnv) {
      const liveShell = input.liveShells.get(relation.threadId);
      if (input.hidingAnywhere && liveShell === undefined) continue;
    }
    const known = byTargetKey.get(targetKey);
    if (known === undefined || (known.direction === "child" && relation.direction === "parent")) {
      byTargetKey.set(targetKey, relation);
    }
  }

  const rows: ThreadLaunchRow[] = [];
  for (const relation of byTargetKey.values()) {
    const isSameEnv = relation.environmentId === input.environmentId;
    if (!isSameEnv) {
      rows.push({
        environmentId: relation.environmentId,
        threadId: relation.threadId,
        direction: relation.direction,
        launchedAt: relation.launchedAt,
        archived: relation.targetArchived,
        title: relation.threadId,
        status: null,
        shell: null,
      });
      continue;
    }
    const liveShell = input.liveShells.get(relation.threadId);
    const archivedShell = input.archivedShells.get(relation.threadId);
    const resolvedTitle = Object.hasOwn(input.resolvedTitles, relation.threadId)
      ? input.resolvedTitles[relation.threadId]
      : undefined;
    if (input.titleLookupSettled && liveShell === undefined && resolvedTitle === undefined) {
      continue;
    }
    const title = liveShell?.title ?? resolvedTitle ?? archivedShell?.title ?? relation.threadId;
    rows.push({
      environmentId: relation.environmentId,
      threadId: relation.threadId,
      direction: relation.direction,
      launchedAt: relation.launchedAt,
      archived: relation.targetArchived || archivedShell !== undefined,
      title,
      status: liveShell?.activityRunStatus ?? liveShell?.status ?? archivedShell?.status ?? null,
      shell: liveShell ?? archivedShell ?? null,
    });
  }

  rows.sort(
    (left, right) =>
      (left.direction === right.direction ? 0 : left.direction === "parent" ? -1 : 1) ||
      Date.parse(right.launchedAt) - Date.parse(left.launchedAt) ||
      left.threadId.localeCompare(right.threadId) ||
      left.environmentId.localeCompare(right.environmentId),
  );
  return rows;
}
