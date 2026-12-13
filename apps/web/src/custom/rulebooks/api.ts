import { WorkbenchApiError, describeWorkbenchError } from "../workbench/api";

const RULEBOOKS_BASE = "/api/workbench/rulebooks";

export interface RulebookGroup {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  readonly order: number;
}

export interface RulebookPackSummary {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly group: string;
  readonly summaryLines: readonly string[];
  readonly skillPath: string;
  readonly hasScripts: boolean;
  readonly scriptFiles: readonly string[];
  readonly boundRepos: readonly string[];
  readonly boundProjects: readonly string[];
  readonly updatedAt: string | null;
}

export interface RulebookPackDetail extends RulebookPackSummary {
  readonly body: string;
  readonly rawMarkdown: string;
}

export interface RulebookAvailableRepo {
  readonly id: string;
  readonly name: string;
  readonly path: string;
}

export interface RulebooksOverviewResponse {
  readonly repoDir: string;
  readonly initialized: boolean;
  readonly groups: readonly RulebookGroup[];
  readonly packs: readonly RulebookPackSummary[];
  readonly repoBindings: Readonly<Record<string, readonly string[]>>;
  readonly projectBindings: Readonly<Record<string, readonly string[]>>;
  readonly availableRepos: readonly RulebookAvailableRepo[];
}

export interface RulebookCommitEntry {
  readonly sha: string;
  readonly shortSha: string;
  readonly message: string;
  readonly author: string;
  readonly date: string;
  readonly files: readonly string[];
}

export interface RulebookCommitDiff {
  readonly sha: string;
  readonly shortSha: string;
  readonly message: string;
  readonly author: string;
  readonly date: string;
  readonly stat: string;
  readonly diff: string;
  readonly truncated: boolean;
}

export type RulebookPrepareReason =
  | "first_turn"
  | "fresh_session"
  | "compaction"
  | "provider_changed"
  | "changed"
  | "cleared";

export type RulebookThreadSource = "repo" | "project" | "thread_pinned";

export interface ResolvedThreadRulebookItem {
  readonly pack: RulebookPackSummary;
  readonly source: RulebookThreadSource;
  readonly matchedRepos: readonly string[];
  readonly suppressed: boolean;
}

export interface RulebookThreadResolveResponse {
  readonly threadId: string;
  readonly items: readonly ResolvedThreadRulebookItem[];
  readonly pinnedPackIds: readonly string[];
  readonly suppressedPackIds: readonly string[];
  readonly activeCount: number;
  readonly pendingInjection: boolean;
  readonly lastInjectedAt: string | null;
  readonly lastInjectedReason: RulebookPrepareReason | null;
}

export interface RulebookPrepareSendCommitState {
  readonly signature: string;
  readonly compactionId: string | null;
  readonly providerInstanceId: string | null;
  readonly reason: RulebookPrepareReason;
}

interface RulebookPrepareSendResponse {
  readonly shouldInject: boolean;
  readonly reason?: RulebookPrepareReason;
  readonly activeCount: number;
  readonly activePackIds: readonly string[];
  readonly block?: {
    readonly filename: "thread-rulebooks-guide.txt";
    readonly text: string;
  };
  readonly commitState?: RulebookPrepareSendCommitState;
}

interface RulebookMarkInjectedResponse {
  readonly ok: true;
  readonly threadId: string;
  readonly lastInjectedSignature: string;
  readonly lastInjectedCompactionId: string | null;
  readonly lastInjectedProviderInstanceId: string | null;
  readonly lastInjectedMessageId: string | null;
  readonly lastInjectedReason: RulebookPrepareReason | null;
  readonly lastInjectedAt: string;
}

interface SaveRulebookPackResult {
  readonly pack: RulebookPackDetail;
  readonly commitSha: string | null;
}

interface DeleteRulebookPackResult {
  readonly deleted: true;
  readonly id: string;
  readonly commitSha: string | null;
}

interface SaveGroupsResult {
  readonly groups: readonly RulebookGroup[];
  readonly commitSha: string | null;
}

interface UpdateBindingsResult {
  readonly repoBindings: Readonly<Record<string, readonly string[]>>;
  readonly projectBindings: Readonly<Record<string, readonly string[]>>;
  readonly commitSha: string | null;
}

interface RollbackRulebooksResult {
  readonly rolledBackToSha: string;
  readonly shortSha: string;
  readonly packId: string | null;
  readonly commitSha: string | null;
  readonly changed: boolean;
}

export interface ImportHindsightPageResult {
  readonly pack: RulebookPackDetail;
  readonly commitSha: string | null;
  readonly importedFrom: {
    readonly bankId: string;
    readonly pageId: string;
    readonly pageName: string;
  };
}

export interface MagpieAgentInfo {
  readonly id: string;
  readonly name: string;
  readonly primary: boolean;
}

export interface MagpieSkillItem {
  readonly name: string;
  readonly description: string;
  readonly group: string | null;
  readonly source: string | null;
  readonly sourceUrl?: string | null;
  readonly manual?: boolean;
  readonly kind?: string | null;
  readonly agents: readonly string[];
  readonly path: string | null;
  readonly skillMdPath?: string | null;
}

export interface MagpieSkillsOverview {
  readonly available: boolean;
  readonly reason: string | null;
  readonly sharedSkills: boolean;
  readonly skillRouter: boolean;
  readonly knownAgents: readonly string[];
  readonly knownAgentItems?: readonly MagpieAgentInfo[];
  readonly groups: readonly string[];
  readonly skills: readonly MagpieSkillItem[];
}

interface SetMagpieSkillAgentsResult {
  readonly name: string;
  readonly agents: readonly string[];
  readonly skill: MagpieSkillItem | null;
  readonly overview: MagpieSkillsOverview;
}

interface RulebookTranslateResponse {
  readonly translated: string;
  readonly cached: boolean;
  readonly alreadyChinese: boolean;
}

interface RulebooksHistoryResponse {
  readonly commits: readonly RulebookCommitEntry[];
}

function readNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function fallbackHttpStatusMessage(status: number): string {
  if (status === 401 || status === 403) return "无权限访问规范库接口，请刷新登录状态。";
  if (status === 404) return "目标规范包或接口不存在。";
  if (status === 413) return "规范正文超过 512 KB 上限，无法保存。";
  if (status >= 500) return `本地工作台服务暂不可用（HTTP ${String(status)}）。`;
  return `请求失败（HTTP ${String(status)}）。`;
}

async function parseErrorResponse(response: Response): Promise<WorkbenchApiError> {
  let code = "workbench_error";
  let message: string | undefined;
  try {
    const body: unknown = await response.json();
    if (typeof body === "object" && body !== null) {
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

export function isRulebooksAbortError(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === "AbortError") ||
    (error instanceof Error && error.name === "AbortError")
  );
}

export async function requestRulebooksJson<T>(path: string, init: RequestInit = {}): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${RULEBOOKS_BASE}${path}`, {
      ...init,
      credentials: "include",
      headers: {
        accept: "application/json",
        ...(init.body === undefined ? {} : { "content-type": "application/json" }),
        ...(init.headers as Record<string, string> | undefined),
      },
    });
  } catch (error) {
    if (isRulebooksAbortError(error)) {
      throw error;
    }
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

export async function fetchRulebooksOverview(
  environmentId: string,
  signal?: AbortSignal,
): Promise<RulebooksOverviewResponse> {
  const params = new URLSearchParams({ environmentId });
  return await requestRulebooksJson<RulebooksOverviewResponse>(`/overview?${params.toString()}`, {
    method: "GET",
    ...(signal ? { signal } : {}),
  });
}

export async function fetchRulebookPack(
  input: {
    readonly environmentId: string;
    readonly id: string;
  },
  signal?: AbortSignal,
): Promise<RulebookPackDetail> {
  const params = new URLSearchParams({
    environmentId: input.environmentId,
    id: input.id,
  });
  return await requestRulebooksJson<RulebookPackDetail>(`/pack?${params.toString()}`, {
    method: "GET",
    ...(signal ? { signal } : {}),
  });
}

export async function saveRulebookPack(input: {
  readonly environmentId: string;
  readonly id: string;
  readonly title?: string;
  readonly description?: string;
  readonly group?: string;
  readonly summaryLines?: readonly string[];
  readonly body?: string;
  readonly boundRepos?: readonly string[];
  readonly boundProjects?: readonly string[];
  readonly commitMessage?: string;
}): Promise<SaveRulebookPackResult> {
  return await requestRulebooksJson<SaveRulebookPackResult>("/pack", {
    method: "PUT",
    body: JSON.stringify({
      environmentId: input.environmentId,
      id: input.id,
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(input.group !== undefined ? { group: input.group } : {}),
      ...(input.summaryLines !== undefined ? { summaryLines: [...input.summaryLines] } : {}),
      ...(input.body !== undefined ? { body: input.body } : {}),
      ...(input.boundRepos !== undefined ? { boundRepos: [...input.boundRepos] } : {}),
      ...(input.boundProjects !== undefined ? { boundProjects: [...input.boundProjects] } : {}),
      ...(input.commitMessage !== undefined ? { commitMessage: input.commitMessage } : {}),
    }),
  });
}

export async function deleteRulebookPack(input: {
  readonly environmentId: string;
  readonly id: string;
}): Promise<DeleteRulebookPackResult> {
  return await requestRulebooksJson<DeleteRulebookPackResult>("/pack/delete", {
    method: "POST",
    body: JSON.stringify({
      environmentId: input.environmentId,
      id: input.id,
    }),
  });
}

export async function saveRulebookGroups(input: {
  readonly environmentId: string;
  readonly groups: readonly RulebookGroup[];
}): Promise<SaveGroupsResult> {
  return await requestRulebooksJson<SaveGroupsResult>("/groups", {
    method: "PUT",
    body: JSON.stringify({
      environmentId: input.environmentId,
      groups: input.groups,
    }),
  });
}

export async function setRulebookPackBindings(input: {
  readonly environmentId: string;
  readonly packId: string;
  readonly repos?: readonly string[];
  readonly projects?: readonly string[];
}): Promise<UpdateBindingsResult> {
  return await requestRulebooksJson<UpdateBindingsResult>("/bindings", {
    method: "PUT",
    body: JSON.stringify({
      environmentId: input.environmentId,
      packId: input.packId,
      ...(input.repos !== undefined ? { repos: [...input.repos] } : {}),
      ...(input.projects !== undefined ? { projects: [...input.projects] } : {}),
    }),
  });
}

export async function fetchRulebooksHistory(
  input: {
    readonly environmentId: string;
    readonly packId?: string | null;
    readonly limit?: number;
  },
  signal?: AbortSignal,
): Promise<RulebooksHistoryResponse> {
  const params = new URLSearchParams({ environmentId: input.environmentId });
  if (input.packId?.trim()) params.set("packId", input.packId.trim());
  if (input.limit !== undefined) params.set("limit", String(input.limit));
  return await requestRulebooksJson<RulebooksHistoryResponse>(`/history?${params.toString()}`, {
    method: "GET",
    ...(signal ? { signal } : {}),
  });
}

export async function fetchRulebookCommitDiff(
  input: {
    readonly environmentId: string;
    readonly sha: string;
  },
  signal?: AbortSignal,
): Promise<RulebookCommitDiff> {
  const params = new URLSearchParams({
    environmentId: input.environmentId,
    sha: input.sha,
  });
  return await requestRulebooksJson<RulebookCommitDiff>(`/commit-diff?${params.toString()}`, {
    method: "GET",
    ...(signal ? { signal } : {}),
  });
}

export async function rollbackRulebooks(input: {
  readonly environmentId: string;
  readonly sha: string;
  readonly packId?: string | null;
}): Promise<RollbackRulebooksResult> {
  return await requestRulebooksJson<RollbackRulebooksResult>("/rollback", {
    method: "POST",
    body: JSON.stringify({
      environmentId: input.environmentId,
      sha: input.sha,
      ...(input.packId?.trim() ? { packId: input.packId.trim() } : {}),
    }),
  });
}

export async function importRulebookFromHindsightPage(
  input: {
    readonly environmentId: string;
    readonly bankId: string;
    readonly pageId: string;
    readonly packId: string;
    readonly group?: string;
    readonly repos?: readonly string[];
    readonly projects?: readonly string[];
  },
  signal?: AbortSignal,
): Promise<ImportHindsightPageResult> {
  return await requestRulebooksJson<ImportHindsightPageResult>("/import-hindsight-page", {
    method: "POST",
    ...(signal ? { signal } : {}),
    body: JSON.stringify({
      environmentId: input.environmentId,
      bankId: input.bankId,
      pageId: input.pageId,
      packId: input.packId,
      ...(input.group !== undefined ? { group: input.group } : {}),
      ...(input.repos !== undefined ? { repos: [...input.repos] } : {}),
      ...(input.projects !== undefined ? { projects: [...input.projects] } : {}),
    }),
  });
}

export async function translateRulebookContent(
  input: {
    readonly environmentId: string;
    readonly content?: string;
    readonly packId?: string;
  },
  signal?: AbortSignal,
): Promise<RulebookTranslateResponse> {
  return await requestRulebooksJson<RulebookTranslateResponse>("/translate", {
    method: "POST",
    ...(signal ? { signal } : {}),
    body: JSON.stringify({
      environmentId: input.environmentId,
      ...(input.content !== undefined ? { content: input.content } : {}),
      ...(input.packId !== undefined ? { packId: input.packId } : {}),
    }),
  });
}

export async function resolveThreadRulebooks(
  input: {
    readonly environmentId: string;
    readonly threadId: string;
    readonly projectId?: string | null;
    readonly workspaceRoot?: string | null;
    readonly repoNames?: readonly string[];
    readonly repoPaths?: readonly string[];
    readonly latestCompactionId?: string | null;
    readonly providerInstanceId?: string | null;
  },
  signal?: AbortSignal,
): Promise<RulebookThreadResolveResponse> {
  return await requestRulebooksJson<RulebookThreadResolveResponse>("/thread/resolve", {
    method: "POST",
    ...(signal ? { signal } : {}),
    body: JSON.stringify({
      environmentId: input.environmentId,
      threadId: input.threadId,
      ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
      ...(input.workspaceRoot !== undefined ? { workspaceRoot: input.workspaceRoot } : {}),
      ...(input.repoNames !== undefined ? { repoNames: [...input.repoNames] } : {}),
      ...(input.repoPaths !== undefined ? { repoPaths: [...input.repoPaths] } : {}),
      ...(input.latestCompactionId !== undefined
        ? { latestCompactionId: input.latestCompactionId }
        : {}),
      ...(input.providerInstanceId !== undefined
        ? { providerInstanceId: input.providerInstanceId }
        : {}),
    }),
  });
}

export async function updateThreadRulebookOverrides(input: {
  readonly environmentId: string;
  readonly threadId: string;
  readonly pinnedPackIds: readonly string[];
  readonly suppressedPackIds: readonly string[];
  readonly projectId?: string | null;
  readonly workspaceRoot?: string | null;
  readonly repoNames?: readonly string[];
  readonly repoPaths?: readonly string[];
  readonly latestCompactionId?: string | null;
  readonly providerInstanceId?: string | null;
}): Promise<RulebookThreadResolveResponse> {
  return await requestRulebooksJson<RulebookThreadResolveResponse>("/thread/overrides", {
    method: "PUT",
    body: JSON.stringify({
      environmentId: input.environmentId,
      threadId: input.threadId,
      pinnedPackIds: [...input.pinnedPackIds],
      suppressedPackIds: [...input.suppressedPackIds],
      ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
      ...(input.workspaceRoot !== undefined ? { workspaceRoot: input.workspaceRoot } : {}),
      ...(input.repoNames !== undefined ? { repoNames: [...input.repoNames] } : {}),
      ...(input.repoPaths !== undefined ? { repoPaths: [...input.repoPaths] } : {}),
      ...(input.latestCompactionId !== undefined
        ? { latestCompactionId: input.latestCompactionId }
        : {}),
      ...(input.providerInstanceId !== undefined
        ? { providerInstanceId: input.providerInstanceId }
        : {}),
    }),
  });
}

export async function prepareThreadRulebooksForSend(
  input: {
    readonly environmentId: string;
    readonly threadId: string;
    readonly projectId?: string | null;
    readonly workspaceRoot?: string | null;
    readonly repoNames?: readonly string[];
    readonly repoPaths?: readonly string[];
    readonly latestCompactionId?: string | null;
    readonly providerInstanceId?: string | null;
    readonly freshSession?: boolean;
    readonly forceCompaction?: boolean;
    readonly isFirstTurn?: boolean;
  },
  signal?: AbortSignal,
): Promise<RulebookPrepareSendResponse> {
  return await requestRulebooksJson<RulebookPrepareSendResponse>("/thread/prepare-send", {
    method: "POST",
    ...(signal ? { signal } : {}),
    body: JSON.stringify({
      environmentId: input.environmentId,
      threadId: input.threadId,
      ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
      ...(input.workspaceRoot !== undefined ? { workspaceRoot: input.workspaceRoot } : {}),
      ...(input.repoNames !== undefined ? { repoNames: [...input.repoNames] } : {}),
      ...(input.repoPaths !== undefined ? { repoPaths: [...input.repoPaths] } : {}),
      ...(input.latestCompactionId !== undefined
        ? { latestCompactionId: input.latestCompactionId }
        : {}),
      ...(input.providerInstanceId !== undefined
        ? { providerInstanceId: input.providerInstanceId }
        : {}),
      ...(input.freshSession !== undefined ? { freshSession: input.freshSession } : {}),
      ...(input.forceCompaction !== undefined ? { forceCompaction: input.forceCompaction } : {}),
      ...(input.isFirstTurn !== undefined ? { isFirstTurn: input.isFirstTurn } : {}),
    }),
  });
}

export async function markThreadRulebooksInjected(input: {
  readonly environmentId: string;
  readonly threadId: string;
  readonly signature: string;
  readonly compactionId?: string | null;
  readonly providerInstanceId?: string | null;
  readonly messageId?: string | null;
  readonly reason?: RulebookPrepareReason | null;
}): Promise<RulebookMarkInjectedResponse> {
  return await requestRulebooksJson<RulebookMarkInjectedResponse>("/thread/mark-injected", {
    method: "POST",
    body: JSON.stringify({
      environmentId: input.environmentId,
      threadId: input.threadId,
      signature: input.signature,
      ...(input.compactionId !== undefined ? { compactionId: input.compactionId } : {}),
      ...(input.providerInstanceId !== undefined
        ? { providerInstanceId: input.providerInstanceId }
        : {}),
      ...(input.messageId !== undefined ? { messageId: input.messageId } : {}),
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
    }),
  });
}

export async function fetchMagpieSkillsOverview(
  environmentId: string,
  signal?: AbortSignal,
): Promise<MagpieSkillsOverview> {
  const params = new URLSearchParams({ environmentId });
  return await requestRulebooksJson<MagpieSkillsOverview>(`/magpie?${params.toString()}`, {
    method: "GET",
    ...(signal ? { signal } : {}),
  });
}

export async function setMagpieSkillAgents(input: {
  readonly environmentId: string;
  readonly name: string;
  readonly agents: readonly string[];
}): Promise<SetMagpieSkillAgentsResult> {
  return await requestRulebooksJson<SetMagpieSkillAgentsResult>("/magpie/agents", {
    method: "POST",
    body: JSON.stringify({
      environmentId: input.environmentId,
      name: input.name,
      agents: [...input.agents],
    }),
  });
}
