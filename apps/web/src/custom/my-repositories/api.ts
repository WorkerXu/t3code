import { WorkbenchApiError, describeWorkbenchError } from "../workbench/api";

const REPOS_BASE = "/api/workbench/repos";

export type RepositorySource = "github" | "gitlab";

export type RepositorySourceFilter = "all" | RepositorySource;

export type RepositoryVisibility = "private" | "internal" | "public";

export type RepositoryCloneTransport = "native" | "mac-ssh";

export interface RepositoryEntryData {
  readonly id: string;
  readonly source: RepositorySource;
  readonly host: string;
  readonly fullName: string;
  readonly name: string;
  readonly displayName?: string;
  readonly owner: string;
  readonly description: string;
  readonly visibility: RepositoryVisibility;
  readonly archived: boolean;
  readonly defaultBranch: string | null;
  readonly webUrl: string;
  readonly cloneUrl: string;
  readonly sshUrl: string;
  readonly httpUrl: string;
  readonly updatedAt: string | null;
  readonly cloneTransport: RepositoryCloneTransport;
}

export interface RepositorySourceStatusData {
  readonly source: RepositorySource;
  readonly host: string;
  readonly status: "ready" | "unconfigured" | "error";
  readonly account: string | null;
  readonly totalCached: number;
  readonly errorCode: string | null;
  readonly errorMessage: string | null;
  readonly needsToken?: boolean;
}

export interface RepositorySearchResultData {
  readonly items: readonly RepositoryEntryData[];
  readonly totalMatched: number;
  readonly sources: {
    readonly github: RepositorySourceStatusData;
    readonly gitlab: RepositorySourceStatusData;
  };
  readonly fetchedAt: string;
}

export interface GitLabConfigStatusData {
  readonly baseUrl: string;
  readonly host: string;
  readonly sshHost: string;
  readonly token: {
    readonly configured: boolean;
    readonly masked: string | null;
  };
}

export interface GitLabConnectionTestResultData {
  readonly ok: boolean;
  readonly sshOk: boolean;
  readonly apiOk: boolean;
  readonly username: string | null;
  readonly message: string;
}

export interface GitLabMintTokenResultData {
  readonly token: {
    readonly configured: boolean;
    readonly masked: string | null;
  };
  readonly username: string | null;
  readonly expiresNote: string;
}

export interface RepositoryCloneResultData {
  readonly path: string;
  readonly remoteUrl: string;
  readonly source: RepositorySource;
  readonly sshHost: string;
}

export type GitLabCloneStage =
  | "connecting"
  | "counting"
  | "compressing"
  | "receiving"
  | "resolving"
  | "updating"
  | "done";

export interface GitLabCloneProgressData {
  readonly stage: GitLabCloneStage;
  readonly stageLabel: string;
  readonly stagePercent: number | null;
  readonly overallPercent: number;
  readonly transferred: string | null;
  readonly speed: string | null;
  readonly elapsedMs: number;
}

export type GitLabCloneJobState = "running" | "done" | "error" | "cancelled";

export interface GitLabCloneJobData {
  readonly jobId: string;
  readonly state: GitLabCloneJobState;
  readonly destinationPath: string;
  readonly progress: GitLabCloneProgressData;
  readonly result?: RepositoryCloneResultData;
  readonly error?: {
    readonly code: string;
    readonly message: string;
  };
}

class ReposApiError extends WorkbenchApiError {
  readonly details: Readonly<Record<string, unknown>> | undefined;

  constructor(
    code: string,
    message: string,
    status: number,
    details?: Readonly<Record<string, unknown>>,
  ) {
    super(code, message, status);
    this.name = "ReposApiError";
    this.details = details;
  }
}

async function requestReposJson<T>(path: string, init: RequestInit = {}): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${REPOS_BASE}${path}`, {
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
    let details: Readonly<Record<string, unknown>> | undefined;
    try {
      const body: unknown = await response.json();
      if (typeof body === "object" && body !== null) {
        const rec = body as { error?: unknown; message?: unknown };
        if (typeof rec.error === "object" && rec.error !== null) {
          const err = rec.error as { code?: unknown; message?: unknown; details?: unknown };
          if (typeof err.code === "string" && err.code.trim()) code = err.code;
          if (typeof err.message === "string" && err.message.trim()) message = err.message;
          if (
            typeof err.details === "object" &&
            err.details !== null &&
            !Array.isArray(err.details)
          ) {
            details = err.details as Readonly<Record<string, unknown>>;
          }
        } else if (typeof rec.error === "string" && rec.error.trim()) {
          message = rec.error;
        }
        if (!message && typeof rec.message === "string" && rec.message.trim()) {
          message = rec.message;
        }
      }
    } catch {
      if (response.status >= 500) {
        message = `服务暂时不可用（HTTP ${String(response.status)}），请确认工作台 Sidecar 正常运行。`;
      }
    }
    if (!message && response.status >= 400) {
      message = `请求失败（HTTP ${String(response.status)}，${code}）。`;
    }
    throw new ReposApiError(code, describeWorkbenchError(code, message), response.status, details);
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

export async function searchMyRepositories(input: {
  readonly environmentId: string;
  readonly query?: string;
  readonly source?: RepositorySourceFilter;
  readonly refresh?: boolean;
  readonly remote?: boolean;
  readonly limit?: number;
  readonly signal?: AbortSignal;
}): Promise<RepositorySearchResultData> {
  const params = new URLSearchParams({
    environmentId: input.environmentId,
    source: input.source ?? "all",
  });
  if (input.query && input.query.trim().length > 0) params.set("q", input.query.trim());
  if (input.refresh) params.set("refresh", "1");
  if (input.remote) params.set("remote", "1");
  if (input.limit !== undefined) params.set("limit", String(input.limit));
  return requestReposJson<RepositorySearchResultData>(`/search?${params.toString()}`, {
    method: "GET",
    ...(input.signal ? { signal: input.signal } : {}),
  });
}

export async function fetchGitLabConfigStatus(
  environmentId: string,
  signal?: AbortSignal,
): Promise<GitLabConfigStatusData> {
  const params = new URLSearchParams({ environmentId });
  return requestReposJson<GitLabConfigStatusData>(`/gitlab/status?${params.toString()}`, {
    method: "GET",
    ...(signal ? { signal } : {}),
  });
}

export async function saveGitLabConfig(
  environmentId: string,
  patch: { readonly baseUrl?: string; readonly sshHost?: string },
): Promise<GitLabConfigStatusData> {
  return requestReposJson<GitLabConfigStatusData>("/gitlab/config", {
    method: "PUT",
    body: JSON.stringify({ environmentId, ...patch }),
  });
}

export async function saveGitLabToken(
  environmentId: string,
  token: string,
): Promise<{
  readonly token: { readonly configured: boolean; readonly masked: string | null };
  readonly username: string | null;
}> {
  return requestReposJson("/gitlab/token", {
    method: "POST",
    body: JSON.stringify({ environmentId, token }),
  });
}

export async function clearGitLabToken(
  environmentId: string,
): Promise<{ readonly token: { readonly configured: boolean; readonly masked: string | null } }> {
  const params = new URLSearchParams({ environmentId });
  return requestReposJson(`/gitlab/token?${params.toString()}`, {
    method: "DELETE",
  });
}

export async function mintGitLabTokenViaSsh(
  environmentId: string,
): Promise<GitLabMintTokenResultData> {
  return requestReposJson<GitLabMintTokenResultData>("/gitlab/token/ssh-mint", {
    method: "POST",
    body: JSON.stringify({ environmentId }),
  });
}

export async function testGitLabConnection(
  environmentId: string,
): Promise<GitLabConnectionTestResultData> {
  return requestReposJson<GitLabConnectionTestResultData>("/gitlab/test", {
    method: "POST",
    body: JSON.stringify({ environmentId }),
  });
}

const DEFAULT_CLONE_POLL_INTERVAL_MS = 800;

export function isGitLabCloneCancelledError(error: unknown): boolean {
  if (error instanceof DOMException && error.name === "AbortError") return true;
  return error instanceof WorkbenchApiError && error.code === "clone_cancelled";
}

function waitWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new DOMException("Clone cancelled", "AbortError"));
  }
  return new Promise<void>((resolve, reject) => {
    const timer = globalThis.setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      globalThis.clearTimeout(timer);
      reject(new DOMException("Clone cancelled", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function startGitLabCloneJob(input: {
  readonly environmentId: string;
  readonly sshUrl: string;
  readonly destinationPath: string;
  readonly signal?: AbortSignal;
}): Promise<GitLabCloneJobData> {
  return requestReposJson<GitLabCloneJobData>("/clone/start", {
    method: "POST",
    ...(input.signal ? { signal: input.signal } : {}),
    body: JSON.stringify({
      environmentId: input.environmentId,
      source: "gitlab",
      sshUrl: input.sshUrl,
      destinationPath: input.destinationPath,
    }),
  });
}

export async function fetchGitLabCloneJobStatus(input: {
  readonly environmentId: string;
  readonly jobId: string;
  readonly signal?: AbortSignal;
}): Promise<GitLabCloneJobData> {
  const params = new URLSearchParams({
    environmentId: input.environmentId,
    jobId: input.jobId,
  });
  return requestReposJson<GitLabCloneJobData>(`/clone/status?${params.toString()}`, {
    method: "GET",
    ...(input.signal ? { signal: input.signal } : {}),
  });
}

export async function cancelGitLabCloneJob(input: {
  readonly environmentId: string;
  readonly jobId: string;
}): Promise<GitLabCloneJobData> {
  return requestReposJson<GitLabCloneJobData>("/clone/cancel", {
    method: "POST",
    body: JSON.stringify({
      environmentId: input.environmentId,
      jobId: input.jobId,
    }),
  });
}

function createCancelledCloneError(): WorkbenchApiError {
  return new WorkbenchApiError("clone_cancelled", "已取消克隆。", 0);
}

export async function cloneGitLabRepository(input: {
  readonly environmentId: string;
  readonly sshUrl: string;
  readonly destinationPath: string;
  readonly onProgress?: (job: GitLabCloneJobData) => void;
  readonly signal?: AbortSignal;
  readonly pollIntervalMs?: number;
}): Promise<RepositoryCloneResultData> {
  if (input.signal?.aborted) {
    throw createCancelledCloneError();
  }

  let job: GitLabCloneJobData;
  try {
    job = await startGitLabCloneJob({
      environmentId: input.environmentId,
      sshUrl: input.sshUrl,
      destinationPath: input.destinationPath,
      ...(input.signal ? { signal: input.signal } : {}),
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      throw createCancelledCloneError();
    }
    throw error;
  }

  const cancelOnServer = async () => {
    try {
      await cancelGitLabCloneJob({
        environmentId: input.environmentId,
        jobId: job.jobId,
      });
    } catch {
      // Best-effort cancellation on sidecar.
    }
  };

  if (input.signal?.aborted) {
    await cancelOnServer();
    throw createCancelledCloneError();
  }

  input.onProgress?.(job);
  const pollIntervalMs = input.pollIntervalMs ?? DEFAULT_CLONE_POLL_INTERVAL_MS;

  while (job.state === "running") {
    try {
      await waitWithAbort(pollIntervalMs, input.signal);
      job = await fetchGitLabCloneJobStatus({
        environmentId: input.environmentId,
        jobId: job.jobId,
        ...(input.signal ? { signal: input.signal } : {}),
      });
    } catch (error) {
      if (input.signal?.aborted || (error instanceof DOMException && error.name === "AbortError")) {
        await cancelOnServer();
        throw createCancelledCloneError();
      }
      throw error;
    }
    input.onProgress?.(job);
  }

  if (job.state === "done") {
    if (!job.result) {
      throw new WorkbenchApiError("invalid_response", "克隆已完成但未返回目录路径。", 500);
    }
    return job.result;
  }

  if (job.state === "cancelled") {
    throw createCancelledCloneError();
  }

  const code = job.error?.code ?? "clone_failed";
  const message = describeWorkbenchError(code, job.error?.message);
  throw new WorkbenchApiError(code, message, 500);
}

export interface CreateGitHubRepositoryInput {
  readonly environmentId: string;
  readonly name: string;
  readonly visibility: "private" | "public";
  readonly description?: string;
  readonly addReadme?: boolean;
  readonly destinationPath: string;
  readonly signal?: AbortSignal;
}

export interface CreateGitHubRepositoryResultData {
  readonly repository: RepositoryEntryData;
  readonly path: string;
  readonly remoteUrl: string;
}

export async function createGitHubRepository(
  input: CreateGitHubRepositoryInput,
): Promise<CreateGitHubRepositoryResultData> {
  return requestReposJson<CreateGitHubRepositoryResultData>("/github/create", {
    method: "POST",
    ...(input.signal ? { signal: input.signal } : {}),
    body: JSON.stringify({
      environmentId: input.environmentId,
      name: input.name,
      visibility: input.visibility,
      ...(input.description !== undefined && input.description.length > 0
        ? { description: input.description }
        : {}),
      ...(input.addReadme !== undefined ? { addReadme: input.addReadme } : {}),
      destinationPath: input.destinationPath,
    }),
  });
}

export interface ProjectFolderDeleteBlockerData {
  readonly code: string;
  readonly message: string;
  readonly details?: readonly string[];
}

export interface ProjectFolderDeletePreflightData {
  readonly canDelete: boolean;
  readonly requiresForce: boolean;
  readonly folderPath: string;
  readonly folderName: string;
  readonly workspaceRoot: string;
  readonly isGitRepo: boolean;
  readonly hasRemote: boolean;
  readonly branch: string | null;
  readonly entryCount: number;
  readonly dirtyFiles: readonly { readonly xy: string; readonly path: string }[];
  readonly dirtyFileCount: number;
  readonly unpushedBranches: readonly {
    readonly branch: string;
    readonly ahead: number;
    readonly upstream: string;
  }[];
  readonly localOnlyBranches: readonly string[];
  readonly linkedWorktrees: readonly { readonly path: string; readonly branch: string | null }[];
  readonly occupyingPids: readonly number[];
  readonly blockers: readonly ProjectFolderDeleteBlockerData[];
}

export interface ProjectFolderDeleteExecuteData {
  readonly deleted: true;
  readonly deletedPath: string;
  readonly folderName: string;
}

export async function preflightDeleteProjectFolder(input: {
  readonly environmentId: string;
  readonly workspaceRoot: string;
  readonly folderPath: string;
  readonly signal?: AbortSignal;
}): Promise<ProjectFolderDeletePreflightData> {
  return requestReposJson<ProjectFolderDeletePreflightData>("/folder-delete/preflight", {
    method: "POST",
    ...(input.signal ? { signal: input.signal } : {}),
    body: JSON.stringify({
      environmentId: input.environmentId,
      workspaceRoot: input.workspaceRoot,
      folderPath: input.folderPath,
    }),
  });
}

export async function executeDeleteProjectFolder(input: {
  readonly environmentId: string;
  readonly workspaceRoot: string;
  readonly folderPath: string;
  readonly confirmName: string;
  readonly force?: boolean;
}): Promise<ProjectFolderDeleteExecuteData> {
  return requestReposJson<ProjectFolderDeleteExecuteData>("/folder-delete", {
    method: "POST",
    body: JSON.stringify({
      environmentId: input.environmentId,
      workspaceRoot: input.workspaceRoot,
      folderPath: input.folderPath,
      confirmName: input.confirmName,
      ...(input.force === true ? { force: true } : {}),
    }),
  });
}
