import { ThreadId, type EnvironmentId } from "@t3tools/contracts";

import { fetchWorkbenchHealth } from "../skill-search/api";

const THREAD_LAUNCHES_PATH = "/api/workbench/thread-launches";
const MAX_THREAD_ID_LENGTH = 512;
const MAX_RELATIONS = 100;

export type ThreadLaunchDirection = "parent" | "child";

export interface ThreadLaunchRelation {
  readonly direction: ThreadLaunchDirection;
  /** The thread on the other side of the edge. */
  readonly threadId: ThreadId;
  readonly launchedAt: string;
  readonly targetArchived: boolean;
}

export interface ThreadLaunchRelationsResult {
  readonly threadId: ThreadId;
  readonly relations: ReadonlyArray<ThreadLaunchRelation>;
  readonly truncated: boolean;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isThreadId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= MAX_THREAD_ID_LENGTH &&
    !/[\u0000-\u001f\u007f]/u.test(value)
  );
}

function isTimestamp(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

/**
 * Reads local t3_thread_launch relationships. The hook performs the local
 * environment and sidecar-health gates before calling this.
 */
export async function fetchThreadLaunchRelations(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly signal?: AbortSignal | undefined;
}): Promise<ThreadLaunchRelationsResult> {
  const params = new URLSearchParams({
    environmentId: input.environmentId,
    threadId: input.threadId,
  });
  const response = await fetch(`${THREAD_LAUNCHES_PATH}?${params.toString()}`, {
    credentials: "include",
    headers: { accept: "application/json" },
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  });
  if (!response.ok) throw new Error(`Thread launch relation request failed: ${response.status}`);

  const body: unknown = await response.json();
  if (
    !isRecord(body) ||
    body.threadId !== input.threadId ||
    !Array.isArray(body.relations) ||
    body.relations.length > MAX_RELATIONS ||
    typeof body.truncated !== "boolean"
  ) {
    throw new Error("Thread launch relation response is invalid.");
  }

  const relations: ThreadLaunchRelation[] = [];
  const seen = new Set<string>();
  for (const value of body.relations) {
    if (
      !isRecord(value) ||
      value.source !== "t3_thread_launch" ||
      (value.direction !== "parent" && value.direction !== "child") ||
      !isThreadId(value.parentThreadId) ||
      !isThreadId(value.childThreadId) ||
      value.parentThreadId === value.childThreadId ||
      !isTimestamp(value.launchedAt) ||
      typeof value.targetArchived !== "boolean"
    ) {
      throw new Error("Thread launch relation response is invalid.");
    }
    const otherThreadId = value.direction === "parent" ? value.parentThreadId : value.childThreadId;
    const currentThreadId =
      value.direction === "parent" ? value.childThreadId : value.parentThreadId;
    const directedKey = `${value.direction}:${otherThreadId}`;
    if (currentThreadId !== input.threadId || seen.has(directedKey)) continue;
    seen.add(directedKey);
    relations.push({
      direction: value.direction,
      threadId: ThreadId.make(otherThreadId),
      launchedAt: value.launchedAt,
      targetArchived: value.targetArchived,
    });
  }
  return {
    threadId: ThreadId.make(input.threadId),
    relations,
    truncated: body.truncated,
  };
}

export { fetchWorkbenchHealth };
