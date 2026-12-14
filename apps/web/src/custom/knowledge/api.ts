import {
  WorkbenchApiError,
  describeWorkbenchError,
  type HindsightBudget,
  type HindsightFactType,
  type HindsightTagsMatch,
} from "../workbench/api";

const HINDSIGHT_BASE = "/api/workbench/hindsight";

export type HindsightPageTriggerMode = "delta" | "full";
export type KnowledgePageCapacityLevel = "normal" | "warning" | "critical";
export type KnowledgeSystemPageKind = "builtin" | "initiative";
export type KnowledgeStatusFilter = "all" | "stale" | "capacity" | "failed";
export type HindsightTagGroupResolve = "exact" | "fuzzy";

export type HindsightTagGroupData =
  | {
      readonly tags: readonly string[];
      readonly match?: HindsightTagsMatch;
      readonly resolve?: HindsightTagGroupResolve;
    }
  | { readonly and: readonly HindsightTagGroupData[] }
  | { readonly or: readonly HindsightTagGroupData[] }
  | { readonly not: HindsightTagGroupData };

export interface HindsightPageTriggerData {
  readonly mode?: HindsightPageTriggerMode | null;
  readonly refreshAfterConsolidation?: boolean | null;
  readonly refreshCron?: string | null;
  readonly fullRefreshCron?: string | null;
  readonly minRefreshIntervalSeconds?: number | null;
  readonly factTypes?: readonly HindsightFactType[] | null;
  readonly excludeMentalModels?: boolean | null;
  readonly excludeMentalModelIds?: readonly string[] | null;
  readonly tagsMatch?: HindsightTagsMatch | null;
  readonly tagGroups?: readonly HindsightTagGroupData[] | null;
  readonly includeChunks?: boolean | null;
  readonly recallMaxTokens?: number | null;
  readonly recallChunksMaxTokens?: number | null;
  readonly reflectSearchObservationsMaxTokens?: number | null;
  readonly reflectSearchObservationsIncludeEntities?: boolean | null;
  readonly budget?: HindsightBudget | null;
  readonly responseSchema?: Readonly<Record<string, unknown>> | null;
  readonly keepTrace?: boolean | null;
}

export interface KnowledgeCustomPageSummary {
  readonly id: string;
  readonly mentalModelId: string | null;
  readonly name: string;
  readonly parentId: string | null;
  readonly folderPath: string;
  readonly sourceQuery: string;
  readonly consultScenario: string;
  readonly globalConsult: boolean;
  readonly tags: readonly string[];
  readonly isStale: boolean;
  readonly lastRefreshedAt: string | null;
  readonly lastRefreshFailedAt: string | null;
  readonly refreshCron: string | null;
  readonly trigger: HindsightPageTriggerData | null;
  readonly documentTokens: number | null;
  readonly maxTokens: number | null;
  readonly capacityRatio: number | null;
  readonly capacityLevel: KnowledgePageCapacityLevel;
  readonly deltaOperationsSkippedCount: number;
}

export interface KnowledgeFolderNode {
  readonly kind: "folder";
  readonly id: string;
  readonly name: string;
  readonly parentId: string | null;
  readonly folderPath: string;
  readonly consultScenario: string;
  readonly globalConsult: boolean;
  readonly timestamp: string | null;
  readonly children: readonly KnowledgeTreeNode[];
}

export interface KnowledgePageTreeNode extends KnowledgeCustomPageSummary {
  readonly kind: "page";
}

export type KnowledgeTreeNode = KnowledgeFolderNode | KnowledgePageTreeNode;

export interface KnowledgeSystemPageSummary {
  readonly id: string;
  readonly mentalModelId: string | null;
  readonly name: string;
  readonly kind: KnowledgeSystemPageKind;
  readonly folderPath: string;
  readonly description: string | null;
  readonly tags: readonly string[];
  readonly isStale: boolean;
  readonly updatedAt: string | null;
  readonly lastRefreshedAt: string | null;
  readonly lastRefreshFailedAt: string | null;
}

export interface KnowledgePagesResponse {
  readonly bankId: string | null;
  readonly tree: readonly KnowledgeTreeNode[];
  readonly pages: readonly KnowledgeCustomPageSummary[];
  readonly systemPages: readonly KnowledgeSystemPageSummary[];
}

export interface KnowledgePageDetail extends KnowledgeCustomPageSummary {
  readonly bankId: string;
  readonly body: string;
  readonly markdown: string;
  readonly createdAt: string | null;
  readonly lastFullRefreshedAt: string | null;
  readonly isSystem: boolean;
  readonly systemKind: KnowledgeSystemPageKind | null;
}

export interface KnowledgePageSearchHit {
  readonly pageId: string;
  readonly name: string;
  readonly folderPath: string;
  readonly isSystem: boolean;
  readonly systemKind: KnowledgeSystemPageKind | null;
  readonly score: number;
  readonly rank: number;
  readonly snippet: string;
  readonly updatedAt: string | null;
}

interface KnowledgePageSearchResponse {
  readonly bankId: string | null;
  readonly query: string;
  readonly hits: readonly KnowledgePageSearchHit[];
}

export interface KnowledgePagePreviewResponse {
  readonly mode: "dry-run";
  readonly bankId: string;
  readonly pageId: string | null;
  readonly mentalModelId: string;
  readonly outcome: string;
  readonly wouldPersist: boolean;
  readonly currentContent: string;
  readonly candidateContent: string;
  readonly diff: string;
  readonly basedOnCount: number | null;
  readonly documentTokens: number;
  readonly maxTokens: number;
  readonly capacityRatio: number | null;
  readonly capacityLevel: KnowledgePageCapacityLevel;
  readonly warnings: readonly string[];
}

interface KnowledgeBatchRefreshItem {
  readonly pageId: string;
  readonly name: string;
  readonly ok: boolean;
  readonly operationId?: string | null;
  readonly error?: string;
}

export interface KnowledgeBatchRefreshResponse {
  readonly bankId: string;
  readonly mode: "delta" | "full";
  readonly total: number;
  readonly succeeded: number;
  readonly failed: number;
  readonly items: readonly KnowledgeBatchRefreshItem[];
}

export function isKnowledgeAbortError(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === "AbortError") ||
    (error instanceof Error && error.name === "AbortError")
  );
}

export function isLinkedReadOnlyPathname(pathname: string): boolean {
  return pathname === "/linked" || pathname.startsWith("/linked/");
}

function readNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function fallbackHttpStatusMessage(status: number): string {
  if (status === 401 || status === 403) return "无权限访问知识库接口，请刷新登录状态。";
  if (status === 404) return "目标知识页或记忆库不存在。";
  if (status === 409) return "同名知识页或目录已存在。";
  if (status >= 500) return `本地工作台服务暂不可用（HTTP ${String(status)}）。`;
  return `请求失败（HTTP ${String(status)}）。`;
}

async function parseErrorResponse(response: Response): Promise<WorkbenchApiError> {
  let code = "workbench_error";
  let message: string | undefined;
  try {
    const body: unknown = await response.json();
    if (typeof body === "object" && body !== null && !Array.isArray(body)) {
      const record = body as { code?: unknown; error?: unknown; message?: unknown };
      if (typeof record.error === "object" && record.error !== null) {
        const err = record.error as { code?: unknown; message?: unknown };
        const errCode = readNonEmptyString(err.code);
        if (errCode) code = errCode;
        message = readNonEmptyString(err.message);
      } else {
        const errText = readNonEmptyString(record.error);
        if (errText) message = errText;
      }
      if (!message) {
        message = readNonEmptyString(record.message);
      }
      if (code === "workbench_error") {
        const topCode = readNonEmptyString(record.code);
        if (topCode) code = topCode;
      }
    }
    if (!message && code === "workbench_error") {
      message = fallbackHttpStatusMessage(response.status);
    }
  } catch {
    message = fallbackHttpStatusMessage(response.status);
  }
  return new WorkbenchApiError(code, describeWorkbenchError(code, message), response.status);
}

async function requestKnowledgeJson<T>(path: string, init: RequestInit = {}): Promise<T> {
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
    if (isKnowledgeAbortError(error)) throw error;
    throw new WorkbenchApiError(
      "workbench_unreachable",
      describeWorkbenchError("workbench_unreachable"),
      0,
    );
  }
  if (!response.ok) {
    throw await parseErrorResponse(response);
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

export async function fetchKnowledgePages(input: {
  readonly environmentId: string;
  readonly bankId?: string | null;
  readonly workspaceRoot?: string | null;
  readonly signal?: AbortSignal;
}): Promise<KnowledgePagesResponse> {
  const params = new URLSearchParams({ environmentId: input.environmentId });
  if (input.bankId) params.set("bankId", input.bankId);
  if (input.workspaceRoot) params.set("workspaceRoot", input.workspaceRoot);
  return requestKnowledgeJson<KnowledgePagesResponse>(`/project/pages?${params.toString()}`, {
    method: "GET",
    ...(input.signal ? { signal: input.signal } : {}),
  });
}

export async function fetchKnowledgePage(input: {
  readonly environmentId: string;
  readonly bankId?: string | null;
  readonly workspaceRoot?: string | null;
  readonly pageId: string;
  readonly signal?: AbortSignal;
}): Promise<KnowledgePageDetail> {
  const params = new URLSearchParams({
    environmentId: input.environmentId,
    pageId: input.pageId,
  });
  if (input.bankId) params.set("bankId", input.bankId);
  if (input.workspaceRoot) params.set("workspaceRoot", input.workspaceRoot);
  return requestKnowledgeJson<KnowledgePageDetail>(`/project/page?${params.toString()}`, {
    method: "GET",
    ...(input.signal ? { signal: input.signal } : {}),
  });
}

export async function createKnowledgePage(input: {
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
}): Promise<{ readonly page: KnowledgeCustomPageSummary; readonly operationId: string | null }> {
  return requestKnowledgeJson("/project/pages", {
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
      ...(input.tags !== undefined ? { tags: input.tags } : {}),
      ...(input.maxTokens !== undefined ? { maxTokens: input.maxTokens } : {}),
      ...(input.trigger !== undefined ? { trigger: input.trigger } : {}),
    }),
  });
}

export async function updateKnowledgePage(input: {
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
}): Promise<{ readonly page: KnowledgeCustomPageSummary }> {
  return requestKnowledgeJson("/project/pages", {
    method: "PUT",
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
      ...(input.tags !== undefined ? { tags: input.tags } : {}),
      ...(input.maxTokens !== undefined ? { maxTokens: input.maxTokens } : {}),
      ...(input.trigger !== undefined ? { trigger: input.trigger } : {}),
    }),
  });
}

export async function deleteKnowledgePage(input: {
  readonly environmentId: string;
  readonly bankId?: string | null;
  readonly workspaceRoot?: string | null;
  readonly pageId: string;
  readonly name?: string;
}): Promise<{ readonly deleted: true; readonly pageId: string; readonly name: string | null }> {
  return requestKnowledgeJson("/project/pages", {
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

export async function createKnowledgeFolder(input: {
  readonly environmentId: string;
  readonly bankId?: string | null;
  readonly workspaceRoot?: string | null;
  readonly name: string;
  readonly parentId?: string | null;
  readonly consultScenario?: string;
  readonly globalConsult?: boolean;
}): Promise<{ readonly folder: KnowledgeFolderNode }> {
  return requestKnowledgeJson("/project/folders", {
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
  });
}

export async function updateKnowledgeFolder(input: {
  readonly environmentId: string;
  readonly bankId?: string | null;
  readonly workspaceRoot?: string | null;
  readonly folderId: string;
  readonly name?: string;
  readonly parentId?: string | null;
  readonly consultScenario?: string;
  readonly globalConsult?: boolean;
}): Promise<{ readonly folder: KnowledgeFolderNode }> {
  return requestKnowledgeJson("/project/folders", {
    method: "PUT",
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
  });
}

export async function deleteKnowledgeFolder(input: {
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
  return requestKnowledgeJson("/project/folders", {
    method: "DELETE",
    body: JSON.stringify({
      environmentId: input.environmentId,
      ...(input.bankId ? { bankId: input.bankId } : {}),
      ...(input.workspaceRoot ? { workspaceRoot: input.workspaceRoot } : {}),
      folderId: input.folderId,
    }),
  });
}

export async function refreshKnowledgePage(input: {
  readonly environmentId: string;
  readonly bankId?: string | null;
  readonly workspaceRoot?: string | null;
  readonly pageId?: string;
  readonly mentalModelId?: string;
  readonly mode: "delta" | "full";
}): Promise<{
  readonly operationId: string;
  readonly status: string;
  readonly mentalModelId: string;
  readonly mode: "delta" | "full";
}> {
  return requestKnowledgeJson("/project/pages/refresh", {
    method: "POST",
    body: JSON.stringify({
      environmentId: input.environmentId,
      ...(input.bankId ? { bankId: input.bankId } : {}),
      ...(input.workspaceRoot ? { workspaceRoot: input.workspaceRoot } : {}),
      ...(input.pageId ? { pageId: input.pageId } : {}),
      ...(input.mentalModelId ? { mentalModelId: input.mentalModelId } : {}),
      mode: input.mode,
    }),
  });
}

export async function searchKnowledgePages(input: {
  readonly environmentId: string;
  readonly bankId?: string | null;
  readonly workspaceRoot?: string | null;
  readonly q: string;
  readonly signal?: AbortSignal;
}): Promise<KnowledgePageSearchResponse> {
  const params = new URLSearchParams({
    environmentId: input.environmentId,
    q: input.q,
  });
  if (input.bankId) params.set("bankId", input.bankId);
  if (input.workspaceRoot) params.set("workspaceRoot", input.workspaceRoot);
  return requestKnowledgeJson<KnowledgePageSearchResponse>(
    `/project/pages/search?${params.toString()}`,
    {
      method: "GET",
      ...(input.signal ? { signal: input.signal } : {}),
    },
  );
}

export async function previewKnowledgePage(input: {
  readonly environmentId: string;
  readonly bankId?: string | null;
  readonly workspaceRoot?: string | null;
  readonly pageId?: string;
  readonly mentalModelId?: string;
  readonly maxTokens?: number;
  readonly signal?: AbortSignal;
}): Promise<KnowledgePagePreviewResponse> {
  return requestKnowledgeJson<KnowledgePagePreviewResponse>("/project/pages/preview", {
    method: "POST",
    body: JSON.stringify({
      environmentId: input.environmentId,
      ...(input.bankId ? { bankId: input.bankId } : {}),
      ...(input.workspaceRoot ? { workspaceRoot: input.workspaceRoot } : {}),
      ...(input.pageId ? { pageId: input.pageId } : {}),
      ...(input.mentalModelId ? { mentalModelId: input.mentalModelId } : {}),
      ...(input.maxTokens !== undefined ? { maxTokens: input.maxTokens } : {}),
    }),
    ...(input.signal ? { signal: input.signal } : {}),
  });
}

export async function batchRefreshKnowledgePages(input: {
  readonly environmentId: string;
  readonly bankId?: string | null;
  readonly workspaceRoot?: string | null;
  readonly mode: "delta" | "full";
  readonly folderId?: string;
  readonly pageIds?: readonly string[];
  readonly staleOnly?: boolean;
  readonly signal?: AbortSignal;
}): Promise<KnowledgeBatchRefreshResponse> {
  return requestKnowledgeJson<KnowledgeBatchRefreshResponse>("/project/pages/refresh-batch", {
    method: "POST",
    body: JSON.stringify({
      environmentId: input.environmentId,
      ...(input.bankId ? { bankId: input.bankId } : {}),
      ...(input.workspaceRoot ? { workspaceRoot: input.workspaceRoot } : {}),
      mode: input.mode,
      ...(input.folderId ? { folderId: input.folderId } : {}),
      ...(input.pageIds !== undefined ? { pageIds: input.pageIds } : {}),
      ...(input.staleOnly !== undefined ? { staleOnly: input.staleOnly } : {}),
    }),
    ...(input.signal ? { signal: input.signal } : {}),
  });
}
