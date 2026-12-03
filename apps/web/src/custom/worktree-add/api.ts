import { WorkbenchApiError, describeWorkbenchError } from "../workbench/api";

const WORKTREE_BASE = "/api/workbench/worktree";

export interface InspectAddWorktreeBranchResult {
  readonly threadBranch: string;
  readonly threadBranchAlreadyExists: boolean;
  readonly defaultBranch: string | null;
}

export interface PrepareAddWorktreeBranchResult {
  readonly prepared: boolean;
  readonly alreadyExists: boolean;
  readonly threadBranch: string;
  readonly baseRef: string | null;
  readonly commitSha: string | null;
}

export interface CleanupAddWorktreeBranchResult {
  readonly cleaned: boolean;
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
        ? "当前会话缺少源代码写入（source-control:write）权限。"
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

export async function inspectAddWorktreeBranch(input: {
  readonly environmentId: string;
  readonly threadId: string;
  readonly worktreePath: string;
  readonly repositoryPath: string;
  readonly signal?: AbortSignal;
}): Promise<InspectAddWorktreeBranchResult> {
  return requestWorktreeJson<InspectAddWorktreeBranchResult>("/inspect-add-branch", {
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

export async function prepareAddWorktreeBranch(input: {
  readonly environmentId: string;
  readonly threadId: string;
  readonly worktreePath: string;
  readonly repositoryPath: string;
  readonly baseRef: string;
  readonly isRemote?: boolean;
  readonly signal?: AbortSignal;
}): Promise<PrepareAddWorktreeBranchResult> {
  return requestWorktreeJson<PrepareAddWorktreeBranchResult>("/prepare-add-branch", {
    method: "POST",
    body: JSON.stringify({
      environmentId: input.environmentId,
      threadId: input.threadId,
      worktreePath: input.worktreePath,
      repositoryPath: input.repositoryPath,
      baseRef: input.baseRef,
      ...(input.isRemote === undefined ? {} : { isRemote: input.isRemote }),
    }),
    ...(input.signal ? { signal: input.signal } : {}),
  });
}

export async function cleanupAddWorktreeBranch(input: {
  readonly environmentId: string;
  readonly repositoryPath: string;
  readonly threadBranch: string;
  readonly commitSha: string;
}): Promise<CleanupAddWorktreeBranchResult> {
  return requestWorktreeJson<CleanupAddWorktreeBranchResult>("/cleanup-add-branch", {
    method: "POST",
    body: JSON.stringify({
      environmentId: input.environmentId,
      repositoryPath: input.repositoryPath,
      threadBranch: input.threadBranch,
      commitSha: input.commitSha,
    }),
  });
}
