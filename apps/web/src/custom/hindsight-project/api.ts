import { WorkbenchApiError, describeWorkbenchError } from "../workbench/api";

const HINDSIGHT_BASE = "/api/workbench/hindsight";

export type ProjectRepoSyncStatus =
  | "up_to_date"
  | "outdated"
  | "not_seeded"
  | "no_commits"
  | "unbound"
  | "unknown";

export type ProjectRepoSeedJobState = "idle" | "queued" | "running" | "done" | "error";

export interface ProjectMemoryRepoStatusData {
  readonly path: string;
  readonly name: string;
  readonly isWorkspaceRoot: boolean;
  readonly isExternal: boolean;
  readonly branch: string | null;
  readonly currentHead: string | null;
  readonly seededHead: string | null;
  readonly commitsBehind: number | null;
  readonly syncStatus: ProjectRepoSyncStatus;
  readonly jobState: ProjectRepoSeedJobState;
  readonly jobMessage: string | null;
  readonly jobError: string | null;
  readonly jobUpdatedAt: string | null;
}

export interface ProjectMemoryStatusData {
  readonly workspaceRoot: string;
  readonly isScratch: boolean;
  readonly bound: boolean;
  readonly bankId: string | null;
  readonly defaultBankId: string;
  readonly worktreePath: string;
  readonly worktreeMapped: boolean;
  readonly retainTags: readonly string[];
  readonly hasExternalFolders: boolean;
  readonly externalFolderPaths: readonly string[];
  readonly deepenAvailable: boolean;
  readonly hindsightReachable: boolean;
  readonly hindsightError: string | null;
  readonly repos: readonly ProjectMemoryRepoStatusData[];
}

export interface ProjectMemoryBindResultData {
  readonly changed: boolean;
  readonly skippedReason: "scratch" | "already_mapped" | null;
  readonly status: ProjectMemoryStatusData;
}

export interface ProjectMemoryUnbindResultData {
  readonly changed: boolean;
  readonly removedBankId: string | null;
  readonly status: ProjectMemoryStatusData;
}

export interface ProjectMemorySeedRange {
  readonly maxCommits?: number;
  readonly sinceDays?: number;
  readonly sinceDate?: string;
  readonly allCommits?: boolean;
}

export interface ProjectMemorySeedResultData {
  readonly bankId: string;
  readonly started: readonly string[];
  readonly skipped: ReadonlyArray<{ readonly path: string; readonly reason: string }>;
  readonly status: ProjectMemoryStatusData;
}

type ProjectMemoryChangeListener = (workspaceRoot: string) => void;
const changeListeners = new Set<ProjectMemoryChangeListener>();

export function notifyProjectMemoryChanged(workspaceRoot: string): void {
  const normalized = workspaceRoot.trim().replace(/\/+$/u, "");
  for (const listener of changeListeners) {
    listener(normalized);
  }
}

export function subscribeProjectMemoryChanged(listener: ProjectMemoryChangeListener): () => void {
  changeListeners.add(listener);
  return () => {
    changeListeners.delete(listener);
  };
}

async function requestHindsightJson<T>(path: string, init: RequestInit = {}): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${HINDSIGHT_BASE}${path}`, {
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
    throw new WorkbenchApiError(code, describeWorkbenchError(code, message), response.status);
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

export async function fetchProjectMemoryStatus(input: {
  readonly environmentId: string;
  readonly workspaceRoot: string;
  readonly repoPaths?: readonly string[];
  readonly signal?: AbortSignal;
}): Promise<ProjectMemoryStatusData> {
  const params = new URLSearchParams({
    environmentId: input.environmentId,
    workspaceRoot: input.workspaceRoot,
  });
  for (const repoPath of input.repoPaths ?? []) {
    if (repoPath.trim().length > 0) params.append("repoPath", repoPath.trim());
  }
  return requestHindsightJson<ProjectMemoryStatusData>(`/project?${params.toString()}`, {
    method: "GET",
    ...(input.signal ? { signal: input.signal } : {}),
  });
}

export async function bindProjectMemory(input: {
  readonly environmentId: string;
  readonly workspaceRoot: string;
  readonly bankId?: string;
  readonly ensureMode?: boolean;
  readonly repoPaths?: readonly string[];
}): Promise<ProjectMemoryBindResultData> {
  const result = await requestHindsightJson<ProjectMemoryBindResultData>("/project/bind", {
    method: "POST",
    body: JSON.stringify({
      environmentId: input.environmentId,
      workspaceRoot: input.workspaceRoot,
      ...(input.bankId !== undefined ? { bankId: input.bankId } : {}),
      ...(input.ensureMode !== undefined ? { ensureMode: input.ensureMode } : {}),
      ...(input.repoPaths !== undefined ? { repoPaths: input.repoPaths } : {}),
    }),
  });
  notifyProjectMemoryChanged(input.workspaceRoot);
  return result;
}

export async function unbindProjectMemory(input: {
  readonly environmentId: string;
  readonly workspaceRoot: string;
  readonly repoPaths?: readonly string[];
}): Promise<ProjectMemoryUnbindResultData> {
  const result = await requestHindsightJson<ProjectMemoryUnbindResultData>("/project/unbind", {
    method: "POST",
    body: JSON.stringify({
      environmentId: input.environmentId,
      workspaceRoot: input.workspaceRoot,
      ...(input.repoPaths !== undefined ? { repoPaths: input.repoPaths } : {}),
    }),
  });
  notifyProjectMemoryChanged(input.workspaceRoot);
  return result;
}

export async function seedProjectMemory(
  input: {
    readonly environmentId: string;
    readonly workspaceRoot: string;
    readonly repoPaths?: readonly string[];
    readonly extraRepoPaths?: readonly string[];
    readonly bankId?: string;
    readonly force?: boolean;
  } & ProjectMemorySeedRange,
): Promise<ProjectMemorySeedResultData> {
  const result = await requestHindsightJson<ProjectMemorySeedResultData>("/project/seed", {
    method: "POST",
    body: JSON.stringify({
      environmentId: input.environmentId,
      workspaceRoot: input.workspaceRoot,
      ...(input.repoPaths !== undefined ? { repoPaths: input.repoPaths } : {}),
      ...(input.extraRepoPaths !== undefined ? { extraRepoPaths: input.extraRepoPaths } : {}),
      ...(input.bankId !== undefined ? { bankId: input.bankId } : {}),
      ...(input.force !== undefined ? { force: input.force } : {}),
      ...(input.maxCommits !== undefined ? { maxCommits: input.maxCommits } : {}),
      ...(input.sinceDays !== undefined ? { sinceDays: input.sinceDays } : {}),
      ...(input.sinceDate !== undefined ? { sinceDate: input.sinceDate } : {}),
      ...(input.allCommits !== undefined ? { allCommits: input.allCommits } : {}),
    }),
  });
  notifyProjectMemoryChanged(input.workspaceRoot);
  return result;
}
