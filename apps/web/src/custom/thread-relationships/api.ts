import { EnvironmentId, ThreadId } from "@t3tools/contracts";

import { fetchWorkbenchHealth } from "../skill-search/api";

const THREAD_LAUNCHES_PATH = "/api/workbench/thread-launches";
const MAX_THREAD_ID_LENGTH = 512;
const MAX_ENVIRONMENT_ID_LENGTH = 256;
const MAX_RELATIONS = 100;

export type ThreadLaunchDirection = "parent" | "child";

export interface ThreadLaunchRelation {
  readonly direction: ThreadLaunchDirection;
  /** The environment of the thread on the other side of the edge. */
  readonly environmentId: EnvironmentId;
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

function isEnvironmentId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= MAX_ENVIRONMENT_ID_LENGTH &&
    !/[\u0000-\u001f\u007f]/u.test(value)
  );
}

function isTimestamp(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

/**
 * Reads local and cross-environment t3_thread_launch relationships from the
 * local workbench sidecar. The hook performs the local-environment and
 * sidecar-health gates before calling this.
 */
export async function fetchThreadLaunchRelations(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly threadEnvironmentId?: EnvironmentId | undefined;
  readonly signal?: AbortSignal | undefined;
}): Promise<ThreadLaunchRelationsResult> {
  const params = new URLSearchParams({
    environmentId: input.environmentId,
    threadId: input.threadId,
  });
  if (
    input.threadEnvironmentId !== undefined &&
    input.threadEnvironmentId !== input.environmentId
  ) {
    params.set("threadEnvironmentId", input.threadEnvironmentId);
  }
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

  const queriedEnvironmentId = input.threadEnvironmentId ?? input.environmentId;
  const relations: ThreadLaunchRelation[] = [];
  const seen = new Set<string>();
  for (const value of body.relations) {
    if (
      !isRecord(value) ||
      value.source !== "t3_thread_launch" ||
      (value.direction !== "parent" && value.direction !== "child") ||
      !isThreadId(value.parentThreadId) ||
      !isThreadId(value.childThreadId) ||
      !isTimestamp(value.launchedAt) ||
      typeof value.targetArchived !== "boolean"
    ) {
      throw new Error("Thread launch relation response is invalid.");
    }
    if (
      (value.parentEnvironmentId !== undefined && !isEnvironmentId(value.parentEnvironmentId)) ||
      (value.childEnvironmentId !== undefined && !isEnvironmentId(value.childEnvironmentId))
    ) {
      throw new Error("Thread launch relation response is invalid.");
    }
    const parentEnvironmentId =
      value.parentEnvironmentId !== undefined
        ? value.parentEnvironmentId.trim()
        : input.environmentId;
    const childEnvironmentId =
      value.childEnvironmentId !== undefined
        ? value.childEnvironmentId.trim()
        : input.environmentId;
    if (
      value.parentThreadId === value.childThreadId &&
      parentEnvironmentId === childEnvironmentId
    ) {
      throw new Error("Thread launch relation response is invalid.");
    }
    const otherThreadId = value.direction === "parent" ? value.parentThreadId : value.childThreadId;
    const otherEnvironmentId =
      value.direction === "parent" ? parentEnvironmentId : childEnvironmentId;
    const currentThreadId =
      value.direction === "parent" ? value.childThreadId : value.parentThreadId;
    const currentEnvironmentId =
      value.direction === "parent" ? childEnvironmentId : parentEnvironmentId;
    const directedKey = `${value.direction}:${otherEnvironmentId}\u0000${otherThreadId}`;
    if (
      currentThreadId !== input.threadId ||
      currentEnvironmentId !== queriedEnvironmentId ||
      seen.has(directedKey)
    ) {
      continue;
    }
    seen.add(directedKey);
    relations.push({
      direction: value.direction,
      environmentId: EnvironmentId.make(otherEnvironmentId),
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
