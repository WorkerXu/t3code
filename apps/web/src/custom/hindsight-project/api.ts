import {
  WorkbenchApiError,
  describeWorkbenchError,
  type HindsightPageTriggerData,
} from "../workbench/api";

const HINDSIGHT_BASE = "/api/workbench/hindsight";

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

type ProjectCustomPageCapacityLevel = "normal" | "warning" | "critical";

export interface ProjectCustomPageSummaryData {
  readonly id: string;
  readonly mentalModelId: string | null;
  readonly name: string;
  readonly parentId: string | null;
  readonly folderPath: string;
  readonly sourceQuery: string;
  readonly consultScenario: string;
  readonly globalConsult?: boolean;
  readonly defaultPinned?: boolean;
  readonly tags: readonly string[];
  readonly isStale: boolean;
  readonly lastRefreshedAt: string | null;
  readonly lastRefreshFailedAt: string | null;
  readonly refreshCron: string | null;
  readonly trigger?: HindsightPageTriggerData | null;
  readonly documentTokens?: number | null;
  readonly maxTokens?: number | null;
  readonly capacityRatio?: number | null;
  readonly capacityLevel?: ProjectCustomPageCapacityLevel;
  readonly deltaOperationsSkippedCount?: number;
}

export interface ProjectCustomFolderNodeData {
  readonly kind: "folder";
  readonly id: string;
  readonly name: string;
  readonly parentId: string | null;
  readonly folderPath: string;
  readonly consultScenario?: string;
  readonly globalConsult?: boolean;
  readonly defaultPinned?: boolean;
  readonly timestamp: string | null;
  readonly children: readonly ProjectCustomTreeNodeData[];
}

export interface ProjectCustomPageTreeNodeData extends ProjectCustomPageSummaryData {
  readonly kind: "page";
}

export type ProjectCustomTreeNodeData = ProjectCustomFolderNodeData | ProjectCustomPageTreeNodeData;

export interface ProjectCustomPagesResponseData {
  readonly bankId: string | null;
  readonly tree: readonly ProjectCustomTreeNodeData[];
  readonly pages: readonly ProjectCustomPageSummaryData[];
}

export interface ProjectCustomPageDetailData extends ProjectCustomPageSummaryData {
  readonly bankId: string;
  readonly body: string;
  readonly markdown: string;
  readonly maxTokens: number | null;
  readonly createdAt: string | null;
  readonly lastFullRefreshedAt: string | null;
}

export interface ProjectCustomPageSearchHitData {
  readonly pageId: string;
  readonly name: string;
  readonly folderPath: string;
  readonly score: number;
  readonly rank: number;
  readonly snippet?: string;
  readonly updatedAt?: string | null;
}

interface ProjectCustomPageSearchResponseData {
  readonly bankId: string | null;
  readonly query: string;
  readonly hits: readonly ProjectCustomPageSearchHitData[];
}

interface ProjectCustomPagePreviewOverlapData {
  readonly pageId: string;
  readonly name: string;
  readonly folderPath: string;
  readonly score: number;
}

export type ProjectCustomPagePreviewResponseData =
  | {
      readonly mode: "edit-diff";
      readonly bankId: string;
      readonly currentContent: string;
      readonly candidateContent: string;
      readonly diff: string;
      readonly basedOnCount: number | null;
      readonly documentTokens: number | null;
      readonly maxTokens: number;
      readonly capacityRatio: number | null;
      readonly capacityLevel: ProjectCustomPageCapacityLevel;
      readonly warnings: readonly string[];
    }
  | {
      readonly mode: "create-preview";
      readonly bankId: string;
      readonly candidateContent: string;
      readonly basedOnCount: number;
      readonly documentTokens: number | null;
      readonly maxTokens: number;
      readonly capacityRatio: number | null;
      readonly capacityLevel: ProjectCustomPageCapacityLevel;
      readonly overlappingPages: readonly ProjectCustomPagePreviewOverlapData[];
      readonly warnings: readonly string[];
    };

export interface ThreadPinnedKnowledgeItemRefData {
  readonly kind: "page" | "folder";
  readonly id: string;
  readonly lastKnownName?: string;
  readonly lastKnownFolderPath?: string;
}

export interface HydratedThreadPinnedKnowledgeItemData {
  readonly kind: "page" | "folder";
  readonly id: string;
  readonly name: string;
  readonly folderPath: string;
  readonly consultScenario: string;
  readonly globalConsult: boolean;
  readonly exists: boolean;
}

export type ThreadPinnedPagesPrepareReason =
  | "first_turn"
  | "fresh_session"
  | "compaction"
  | "provider_changed"
  | "changed"
  | "cleared"
  | "auto_search";

export interface ThreadPinnedPagesResponseData {
  readonly bound: boolean;
  readonly bankId: string | null;
  readonly items: readonly HydratedThreadPinnedKnowledgeItemData[];
  readonly usingProjectDefaults: boolean;
  readonly pendingInjection: boolean;
  readonly lastInjectedAt: string | null;
  readonly lastInjectedReason?: ThreadPinnedPagesPrepareReason | null;
}

export interface ThreadPinnedPagesCommitStateData {
  readonly bankId: string;
  readonly signature: string;
  readonly compactionId: string | null;
  readonly providerInstanceId?: string | null;
  readonly reason?: ThreadPinnedPagesPrepareReason;
}

export interface ThreadPinnedPagesPrepareResponseData {
  readonly shouldInject: boolean;
  readonly reason?: ThreadPinnedPagesPrepareReason;
  readonly pinnedCount?: number;
  readonly autoMatchedCount?: number;
  readonly autoSearchSkippedReason?: "first_turn_hook_active";
  readonly block?: {
    readonly filename: string;
    readonly text: string;
  };
  readonly commitState?: ThreadPinnedPagesCommitStateData;
}

interface ThreadPinnedPagesMarkInjectedResponseData {
  readonly ok: true;
  readonly threadId: string;
  readonly bankId: string;
  readonly lastInjectedSignature: string;
  readonly lastInjectedCompactionId: string | null;
  readonly lastInjectedAt: string;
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

export async function fetchProjectCustomPages(input: {
  readonly environmentId: string;
  readonly bankId?: string | null;
  readonly workspaceRoot?: string | null;
  readonly signal?: AbortSignal;
}): Promise<ProjectCustomPagesResponseData> {
  const params = new URLSearchParams({ environmentId: input.environmentId });
  if (input.bankId?.trim()) params.set("bankId", input.bankId.trim());
  if (input.workspaceRoot?.trim()) params.set("workspaceRoot", input.workspaceRoot.trim());
  return requestHindsightJson<ProjectCustomPagesResponseData>(
    `/project/pages?${params.toString()}`,
    {
      method: "GET",
      ...(input.signal ? { signal: input.signal } : {}),
    },
  );
}

export async function fetchProjectCustomPage(input: {
  readonly environmentId: string;
  readonly bankId?: string | null;
  readonly workspaceRoot?: string | null;
  readonly pageId: string;
  readonly signal?: AbortSignal;
}): Promise<ProjectCustomPageDetailData> {
  const params = new URLSearchParams({
    environmentId: input.environmentId,
    pageId: input.pageId,
  });
  if (input.bankId?.trim()) params.set("bankId", input.bankId.trim());
  if (input.workspaceRoot?.trim()) params.set("workspaceRoot", input.workspaceRoot.trim());
  return requestHindsightJson<ProjectCustomPageDetailData>(`/project/page?${params.toString()}`, {
    method: "GET",
    ...(input.signal ? { signal: input.signal } : {}),
  });
}

export async function createProjectCustomPage(input: {
  readonly environmentId: string;
  readonly bankId?: string | null;
  readonly workspaceRoot?: string | null;
  readonly name: string;
  readonly sourceQuery: string;
  readonly parentId?: string | null;
  readonly consultScenario?: string;
  readonly globalConsult?: boolean;
  readonly tags?: readonly string[];
  readonly maxTokens?: number;
  readonly trigger?: HindsightPageTriggerData | null;
}): Promise<{ readonly page: ProjectCustomPageSummaryData; readonly operationId: string | null }> {
  return requestHindsightJson<{
    readonly page: ProjectCustomPageSummaryData;
    readonly operationId: string | null;
  }>("/project/pages", {
    method: "POST",
    body: JSON.stringify({
      environmentId: input.environmentId,
      ...(input.bankId ? { bankId: input.bankId } : {}),
      ...(input.workspaceRoot ? { workspaceRoot: input.workspaceRoot } : {}),
      name: input.name,
      sourceQuery: input.sourceQuery,
      ...(input.parentId !== undefined ? { parentId: input.parentId } : {}),
      ...(input.consultScenario !== undefined ? { consultScenario: input.consultScenario } : {}),
      ...(input.globalConsult !== undefined ? { globalConsult: input.globalConsult } : {}),
      ...(input.tags !== undefined ? { tags: [...input.tags] } : {}),
      ...(input.maxTokens !== undefined ? { maxTokens: input.maxTokens } : {}),
      ...(input.trigger !== undefined ? { trigger: input.trigger } : {}),
    }),
  });
}

export async function updateProjectCustomPage(input: {
  readonly environmentId: string;
  readonly bankId?: string | null;
  readonly workspaceRoot?: string | null;
  readonly pageId: string;
  readonly previousName?: string;
  readonly name?: string;
  readonly parentId?: string | null;
  readonly sourceQuery?: string;
  readonly consultScenario?: string;
  readonly globalConsult?: boolean;
  readonly tags?: readonly string[];
  readonly maxTokens?: number;
  readonly trigger?: HindsightPageTriggerData | null;
}): Promise<{ readonly page: ProjectCustomPageSummaryData }> {
  return requestHindsightJson<{ readonly page: ProjectCustomPageSummaryData }>("/project/pages", {
    method: "PATCH",
    body: JSON.stringify({
      environmentId: input.environmentId,
      ...(input.bankId ? { bankId: input.bankId } : {}),
      ...(input.workspaceRoot ? { workspaceRoot: input.workspaceRoot } : {}),
      pageId: input.pageId,
      ...(input.previousName !== undefined ? { previousName: input.previousName } : {}),
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.parentId !== undefined ? { parentId: input.parentId } : {}),
      ...(input.sourceQuery !== undefined ? { sourceQuery: input.sourceQuery } : {}),
      ...(input.consultScenario !== undefined ? { consultScenario: input.consultScenario } : {}),
      ...(input.globalConsult !== undefined ? { globalConsult: input.globalConsult } : {}),
      ...(input.tags !== undefined ? { tags: [...input.tags] } : {}),
      ...(input.maxTokens !== undefined ? { maxTokens: input.maxTokens } : {}),
      ...(input.trigger !== undefined ? { trigger: input.trigger } : {}),
    }),
  });
}

export async function deleteProjectCustomPage(input: {
  readonly environmentId: string;
  readonly bankId?: string | null;
  readonly workspaceRoot?: string | null;
  readonly pageId: string;
  readonly name?: string;
}): Promise<{ readonly deleted: true; readonly pageId: string; readonly name: string | null }> {
  return requestHindsightJson<{
    readonly deleted: true;
    readonly pageId: string;
    readonly name: string | null;
  }>("/project/pages", {
    method: "DELETE",
    body: JSON.stringify({
      environmentId: input.environmentId,
      ...(input.bankId ? { bankId: input.bankId } : {}),
      ...(input.workspaceRoot ? { workspaceRoot: input.workspaceRoot } : {}),
      pageId: input.pageId,
      ...(input.name !== undefined ? { name: input.name } : {}),
    }),
  });
}

export async function refreshProjectCustomPage(input: {
  readonly environmentId: string;
  readonly bankId?: string | null;
  readonly workspaceRoot?: string | null;
  readonly pageId?: string;
  readonly mentalModelId?: string;
  readonly mode?: "full" | "default" | null;
}): Promise<{
  readonly operationId: string;
  readonly status: string;
  readonly mentalModelId: string;
}> {
  return requestHindsightJson("/project/pages/refresh", {
    method: "POST",
    body: JSON.stringify({
      environmentId: input.environmentId,
      ...(input.bankId ? { bankId: input.bankId } : {}),
      ...(input.workspaceRoot ? { workspaceRoot: input.workspaceRoot } : {}),
      ...(input.pageId ? { pageId: input.pageId } : {}),
      ...(input.mentalModelId ? { mentalModelId: input.mentalModelId } : {}),
      ...(input.mode !== undefined ? { mode: input.mode } : {}),
    }),
  });
}

export async function createProjectCustomFolder(input: {
  readonly environmentId: string;
  readonly bankId?: string | null;
  readonly workspaceRoot?: string | null;
  readonly name: string;
  readonly parentId?: string | null;
  readonly consultScenario?: string;
  readonly globalConsult?: boolean;
}): Promise<{ readonly folder: ProjectCustomFolderNodeData }> {
  return requestHindsightJson<{ readonly folder: ProjectCustomFolderNodeData }>(
    "/project/folders",
    {
      method: "POST",
      body: JSON.stringify({
        environmentId: input.environmentId,
        ...(input.bankId ? { bankId: input.bankId } : {}),
        ...(input.workspaceRoot ? { workspaceRoot: input.workspaceRoot } : {}),
        name: input.name,
        ...(input.parentId !== undefined ? { parentId: input.parentId } : {}),
        ...(input.consultScenario !== undefined ? { consultScenario: input.consultScenario } : {}),
        ...(input.globalConsult !== undefined ? { globalConsult: input.globalConsult } : {}),
      }),
    },
  );
}

export async function updateProjectCustomFolder(input: {
  readonly environmentId: string;
  readonly bankId?: string | null;
  readonly workspaceRoot?: string | null;
  readonly folderId: string;
  readonly name?: string;
  readonly parentId?: string | null;
  readonly consultScenario?: string;
  readonly globalConsult?: boolean;
}): Promise<{ readonly folder: ProjectCustomFolderNodeData }> {
  return requestHindsightJson<{ readonly folder: ProjectCustomFolderNodeData }>(
    "/project/folders",
    {
      method: "PATCH",
      body: JSON.stringify({
        environmentId: input.environmentId,
        ...(input.bankId ? { bankId: input.bankId } : {}),
        ...(input.workspaceRoot ? { workspaceRoot: input.workspaceRoot } : {}),
        folderId: input.folderId,
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.parentId !== undefined ? { parentId: input.parentId } : {}),
        ...(input.consultScenario !== undefined ? { consultScenario: input.consultScenario } : {}),
        ...(input.globalConsult !== undefined ? { globalConsult: input.globalConsult } : {}),
      }),
    },
  );
}

export async function deleteProjectCustomFolder(input: {
  readonly environmentId: string;
  readonly bankId?: string | null;
  readonly workspaceRoot?: string | null;
  readonly folderId: string;
}): Promise<{
  readonly deleted: true;
  readonly folderId: string;
  readonly name: string;
  readonly deletedPageCount: number;
}> {
  return requestHindsightJson<{
    readonly deleted: true;
    readonly folderId: string;
    readonly name: string;
    readonly deletedPageCount: number;
  }>("/project/folders", {
    method: "DELETE",
    body: JSON.stringify({
      environmentId: input.environmentId,
      ...(input.bankId ? { bankId: input.bankId } : {}),
      ...(input.workspaceRoot ? { workspaceRoot: input.workspaceRoot } : {}),
      folderId: input.folderId,
    }),
  });
}

export async function searchProjectCustomPages(input: {
  readonly environmentId: string;
  readonly bankId?: string | null;
  readonly workspaceRoot?: string | null;
  readonly q: string;
  readonly signal?: AbortSignal;
}): Promise<ProjectCustomPageSearchResponseData> {
  const params = new URLSearchParams({
    environmentId: input.environmentId,
    q: input.q,
  });
  if (input.bankId?.trim()) params.set("bankId", input.bankId.trim());
  if (input.workspaceRoot?.trim()) params.set("workspaceRoot", input.workspaceRoot.trim());
  return requestHindsightJson<ProjectCustomPageSearchResponseData>(
    `/project/pages/search?${params.toString()}`,
    {
      method: "GET",
      ...(input.signal ? { signal: input.signal } : {}),
    },
  );
}

export async function previewProjectCustomPage(input: {
  readonly environmentId: string;
  readonly bankId?: string | null;
  readonly workspaceRoot?: string | null;
  readonly pageId?: string | null;
  readonly mentalModelId?: string | null;
  readonly name?: string;
  readonly sourceQuery?: string;
  readonly tags?: readonly string[];
  readonly maxTokens?: number;
  readonly dryRunOnly?: boolean;
  readonly trigger?: HindsightPageTriggerData | null;
  readonly signal?: AbortSignal;
}): Promise<ProjectCustomPagePreviewResponseData> {
  return requestHindsightJson<ProjectCustomPagePreviewResponseData>("/project/pages/preview", {
    method: "POST",
    ...(input.signal ? { signal: input.signal } : {}),
    body: JSON.stringify({
      environmentId: input.environmentId,
      ...(input.bankId ? { bankId: input.bankId } : {}),
      ...(input.workspaceRoot ? { workspaceRoot: input.workspaceRoot } : {}),
      ...(input.pageId ? { pageId: input.pageId } : {}),
      ...(input.mentalModelId ? { mentalModelId: input.mentalModelId } : {}),
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.sourceQuery !== undefined ? { sourceQuery: input.sourceQuery } : {}),
      ...(input.tags !== undefined ? { tags: [...input.tags] } : {}),
      ...(input.maxTokens !== undefined ? { maxTokens: input.maxTokens } : {}),
      ...(input.dryRunOnly === true ? { dryRunOnly: true } : {}),
      ...(input.trigger !== undefined ? { trigger: input.trigger } : {}),
    }),
  });
}

export async function fetchThreadPinnedPages(input: {
  readonly environmentId: string;
  readonly threadId: string;
  readonly bankId?: string | null;
  readonly workspaceRoot?: string | null;
  readonly latestCompactionId?: string | null;
  readonly providerInstanceId?: string | null;
  readonly signal?: AbortSignal;
}): Promise<ThreadPinnedPagesResponseData> {
  const params = new URLSearchParams({
    environmentId: input.environmentId,
    threadId: input.threadId,
  });
  if (input.bankId?.trim()) params.set("bankId", input.bankId.trim());
  if (input.workspaceRoot?.trim()) params.set("workspaceRoot", input.workspaceRoot.trim());
  if (input.latestCompactionId?.trim()) {
    params.set("latestCompactionId", input.latestCompactionId.trim());
  }
  if (input.providerInstanceId?.trim()) {
    params.set("providerInstanceId", input.providerInstanceId.trim());
  }
  return requestHindsightJson<ThreadPinnedPagesResponseData>(
    `/thread/pinned-pages?${params.toString()}`,
    {
      method: "GET",
      ...(input.signal ? { signal: input.signal } : {}),
    },
  );
}

export async function updateThreadPinnedPages(input: {
  readonly environmentId: string;
  readonly threadId: string;
  readonly bankId?: string | null;
  readonly workspaceRoot?: string | null;
  readonly latestCompactionId?: string | null;
  readonly providerInstanceId?: string | null;
  readonly items: readonly ThreadPinnedKnowledgeItemRefData[];
}): Promise<ThreadPinnedPagesResponseData> {
  return requestHindsightJson<ThreadPinnedPagesResponseData>("/thread/pinned-pages", {
    method: "PUT",
    body: JSON.stringify({
      environmentId: input.environmentId,
      threadId: input.threadId,
      ...(input.bankId ? { bankId: input.bankId } : {}),
      ...(input.workspaceRoot ? { workspaceRoot: input.workspaceRoot } : {}),
      ...(input.latestCompactionId ? { latestCompactionId: input.latestCompactionId } : {}),
      ...(input.providerInstanceId ? { providerInstanceId: input.providerInstanceId } : {}),
      items: input.items,
    }),
  });
}

export async function updateProjectDefaultPinnedPages(input: {
  readonly environmentId: string;
  readonly bankId?: string | null;
  readonly workspaceRoot?: string | null;
  readonly items: readonly ThreadPinnedKnowledgeItemRefData[];
}): Promise<{
  readonly bankId: string;
  readonly items: readonly ThreadPinnedKnowledgeItemRefData[];
}> {
  return requestHindsightJson("/project/default-pinned-pages", {
    method: "PUT",
    body: JSON.stringify({
      environmentId: input.environmentId,
      ...(input.bankId ? { bankId: input.bankId } : {}),
      ...(input.workspaceRoot ? { workspaceRoot: input.workspaceRoot } : {}),
      items: input.items,
    }),
  });
}

export async function prepareThreadPinnedPagesForSend(input: {
  readonly environmentId: string;
  readonly threadId: string;
  readonly bankId?: string | null;
  readonly workspaceRoot?: string | null;
  readonly latestCompactionId?: string | null;
  readonly providerInstanceId?: string | null;
  readonly freshSession?: boolean;
  readonly forceCompaction?: boolean;
  readonly isFirstTurn?: boolean;
  readonly excludePageIds?: readonly string[];
  readonly autoSearchQuery?: string | null;
  readonly autoSearchLimit?: number;
  readonly signal?: AbortSignal;
}): Promise<ThreadPinnedPagesPrepareResponseData> {
  return requestHindsightJson<ThreadPinnedPagesPrepareResponseData>(
    "/thread/pinned-pages/prepare-send",
    {
      method: "POST",
      ...(input.signal ? { signal: input.signal } : {}),
      body: JSON.stringify({
        environmentId: input.environmentId,
        threadId: input.threadId,
        ...(input.bankId ? { bankId: input.bankId } : {}),
        ...(input.workspaceRoot ? { workspaceRoot: input.workspaceRoot } : {}),
        ...(input.latestCompactionId !== undefined
          ? { latestCompactionId: input.latestCompactionId }
          : {}),
        ...(input.providerInstanceId !== undefined
          ? { providerInstanceId: input.providerInstanceId }
          : {}),
        ...(input.freshSession !== undefined ? { freshSession: input.freshSession } : {}),
        ...(input.forceCompaction !== undefined ? { forceCompaction: input.forceCompaction } : {}),
        ...(input.isFirstTurn !== undefined ? { isFirstTurn: input.isFirstTurn } : {}),
        ...(input.excludePageIds && input.excludePageIds.length > 0
          ? { excludePageIds: [...input.excludePageIds] }
          : {}),
        ...(input.autoSearchQuery?.trim() ? { autoSearchQuery: input.autoSearchQuery.trim() } : {}),
        ...(input.autoSearchLimit !== undefined ? { autoSearchLimit: input.autoSearchLimit } : {}),
      }),
    },
  );
}

export async function markThreadPinnedPagesInjected(input: {
  readonly environmentId: string;
  readonly threadId: string;
  readonly bankId: string;
  readonly signature: string;
  readonly compactionId?: string | null;
  readonly providerInstanceId?: string | null;
  readonly messageId?: string | null;
  readonly reason?: ThreadPinnedPagesPrepareReason | null;
}): Promise<ThreadPinnedPagesMarkInjectedResponseData> {
  return requestHindsightJson<ThreadPinnedPagesMarkInjectedResponseData>(
    "/thread/pinned-pages/mark-injected",
    {
      method: "POST",
      body: JSON.stringify({
        environmentId: input.environmentId,
        threadId: input.threadId,
        bankId: input.bankId,
        signature: input.signature,
        ...(input.compactionId !== undefined ? { compactionId: input.compactionId } : {}),
        ...(input.providerInstanceId !== undefined
          ? { providerInstanceId: input.providerInstanceId }
          : {}),
        ...(input.messageId !== undefined ? { messageId: input.messageId } : {}),
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
      }),
    },
  );
}
