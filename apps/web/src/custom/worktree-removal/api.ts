import { WorkbenchApiError, describeWorkbenchError } from "../workbench/api";

const WORKTREE_BASE = "/api/workbench/worktree";

export interface WorktreeRemovalBlockerData {
  readonly code: string;
  readonly message: string;
}

export interface WorktreeDirtyFileData {
  readonly status: string;
  readonly path: string;
}

export interface WorktreeIgnoredEntryData {
  readonly path: string;
  readonly sensitive: boolean;
}

export interface WorktreeSharedThreadData {
  readonly threadId: string;
  readonly title: string;
  readonly archived: boolean;
}

export interface WorktreeRemovePreflightData {
  readonly canRemove: boolean;
  readonly blockers: readonly WorktreeRemovalBlockerData[];
  readonly dirtyFiles: readonly WorktreeDirtyFileData[];
  readonly dirtyCount: number;
  readonly ignoredEntries: readonly WorktreeIgnoredEntryData[];
  readonly ignoredCount: number;
  readonly sharedThreads: readonly WorktreeSharedThreadData[];
  readonly isOutsideProjectCwd: boolean;
  readonly requiresForce: boolean;
  readonly requiresSharedConfirm: boolean;
  readonly repositoryName: string;
  readonly repositoryPath: string;
  readonly worktreePath: string;
  readonly branch: string | null;
}

export interface WorktreeRemoveExecuteData {
  readonly removed: true;
  readonly resurrected: boolean;
  readonly repositoryName: string;
  readonly repositoryPath: string;
  readonly worktreePath: string;
  readonly branchPreserved: string | null;
  readonly remainingRepositories: ReadonlyArray<{
    readonly repositoryPath: string;
    readonly worktreePath: string;
    readonly name: string;
  }>;
}

async function requestWorktreeJson<T>(path: string, init: RequestInit = {}): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${WORKTREE_BASE}${path}`, {
      ...init,
      credentials: "include",
      headers: {
        accept: "application/json",
        ...(init.body === undefined ? {} : { "content-type": "application/json" }),
        ...(init.headers as Record<string, string> | undefined),
      },
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    throw new WorkbenchApiError(
      "workbench_unreachable",
      describeWorkbenchError("workbench_unreachable"),
      0,
    );
  }

  if (!response.ok) {
    let code = "workbench_error";
    let message: string | undefined;
    try {
      const body: unknown = await response.json();
      if (typeof body === "object" && body !== null && "error" in body) {
        const err = (body as { error?: unknown }).error;
        if (typeof err === "object" && err !== null) {
          const rec = err as { code?: unknown; message?: unknown };
          if (typeof rec.code === "string") code = rec.code;
          if (typeof rec.message === "string") message = rec.message;
        }
      }
    } catch {
      if (response.status >= 500) {
        message = `服务暂时不可用（HTTP ${String(response.status)}），请确认工作台 Sidecar 正常运行。`;
      }
    }
    const displayMessage =
      code === "forbidden"
        ? "当前会话缺少源代码写入（source-control:write）权限，无法移除子仓库。"
        : describeWorkbenchError(code, message);
    throw new WorkbenchApiError(code, displayMessage, response.status);
  }

  try {
    return (await response.json()) as T;
  } catch {
    throw new WorkbenchApiError(
      "invalid_response",
      "服务返回了非预期格式的数据，请刷新后重试。",
      response.status,
    );
  }
}

export async function preflightWorktreeRemoval(input: {
  readonly environmentId: string;
  readonly threadId: string;
  readonly worktreePath: string;
  readonly repositoryPath: string;
  readonly signal?: AbortSignal;
}): Promise<WorktreeRemovePreflightData> {
  return requestWorktreeJson<WorktreeRemovePreflightData>("/remove-repository/preflight", {
    method: "POST",
    body: JSON.stringify({
      environmentId: input.environmentId,
      threadId: input.threadId,
      worktreePath: input.worktreePath,
      repositoryPath: input.repositoryPath,
    }),
    ...(input.signal ? { signal: input.signal } : {}),
  });
}

export async function executeWorktreeRemoval(input: {
  readonly environmentId: string;
  readonly threadId: string;
  readonly worktreePath: string;
  readonly repositoryPath: string;
  readonly force?: boolean;
  readonly allowShared?: boolean;
  readonly signal?: AbortSignal;
}): Promise<WorktreeRemoveExecuteData> {
  return requestWorktreeJson<WorktreeRemoveExecuteData>("/remove-repository", {
    method: "POST",
    body: JSON.stringify({
      environmentId: input.environmentId,
      threadId: input.threadId,
      worktreePath: input.worktreePath,
      repositoryPath: input.repositoryPath,
      ...(input.force === true ? { force: true } : {}),
      ...(input.allowShared === true ? { allowShared: true } : {}),
    }),
    ...(input.signal ? { signal: input.signal } : {}),
  });
}
