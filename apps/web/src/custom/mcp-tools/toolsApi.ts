import { WorkbenchApiError, describeWorkbenchError } from "../workbench/api";

const WORKBENCH_TOOLS_BASE = "/api/workbench/tools";

export interface McpToolDefinitionData {
  readonly name: string;
  readonly description: string;
}

export interface McpServerMetadataData {
  readonly name: string;
  readonly source: "antigravity_cache" | "probed" | "none";
  readonly tools: readonly McpToolDefinitionData[];
  readonly instructions: string | null;
  readonly note: string;
  readonly probing: boolean;
  readonly lastError: string | null;
  readonly updatedAt: string | null;
}

export interface ToolsMetadataResponseData {
  readonly servers: Readonly<Record<string, McpServerMetadataData>>;
  readonly probingMcpNames: readonly string[];
}

export interface ToolSearchCandidatePayload {
  readonly id: string;
  readonly kind: "mcp" | "skill";
  readonly name: string;
  readonly displayName?: string;
  readonly description?: string;
  readonly transportType?: "stdio" | "http";
  readonly sourceLabel?: string;
}

export interface ToolSearchResultItemData {
  readonly id: string;
  readonly kind: "mcp" | "skill";
  readonly name: string;
  readonly matchKind: "exact" | "hybrid" | "semantic" | "lexical";
  readonly similarity: number | null;
  readonly snippet: string;
}

export interface ToolSearchResponseData {
  readonly query: string;
  readonly mode: "hybrid" | "lexical";
  readonly degraded: boolean;
  readonly items: readonly ToolSearchResultItemData[];
  readonly probingMcpNames: readonly string[];
}

export interface PinnedSkillItemData {
  readonly name: string;
  readonly displayName?: string;
  readonly description?: string;
}

export type ThreadPinnedSkillsPrepareReasonData =
  | "first_turn"
  | "fresh_session"
  | "compaction"
  | "provider_changed"
  | "changed"
  | "cleared";

export interface ThreadPinnedSkillsData {
  readonly environmentId: string;
  readonly threadId: string;
  readonly providerInstanceId: string;
  readonly revision: number;
  readonly items: readonly PinnedSkillItemData[];
  readonly pendingInjection: boolean;
  readonly lastInjectedAt: string | null;
  readonly lastInjectedReason: ThreadPinnedSkillsPrepareReasonData | null;
}

export interface ThreadPinnedSkillsCommitStateData {
  readonly signature: string;
  readonly compactionId: string | null;
  readonly providerInstanceId: string;
  readonly reason: ThreadPinnedSkillsPrepareReasonData;
  readonly cleared: boolean;
}

export interface ThreadPinnedSkillsPrepareData {
  readonly shouldInject: boolean;
  readonly reason?: ThreadPinnedSkillsPrepareReasonData;
  readonly skillCount?: number;
  readonly block?: { readonly text: string };
  readonly commitState?: ThreadPinnedSkillsCommitStateData;
}

async function requestToolsJson<T>(path: string, init: RequestInit = {}): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${WORKBENCH_TOOLS_BASE}${path}`, {
      ...init,
      credentials: "include",
      headers: {
        accept: "application/json",
        ...(init.body === undefined ? {} : { "content-type": "application/json" }),
        ...(init.headers as Record<string, string> | undefined),
      },
    });
  } catch {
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
        message = `服务暂时不可用（HTTP ${String(response.status)}），请稍后重试。`;
      }
    }
    throw new WorkbenchApiError(code, describeWorkbenchError(code, message), response.status);
  }
  try {
    const parsed = (await response.json()) as { readonly ok?: boolean; readonly data: T };
    return parsed.data;
  } catch {
    throw new WorkbenchApiError(
      "invalid_response",
      "服务返回了非预期格式的数据，请刷新后重试。",
      response.status,
    );
  }
}

export async function fetchToolsMetadata(input: {
  readonly environmentId: string;
  readonly projectId?: string | null;
  readonly autoProbe?: boolean;
  readonly signal?: AbortSignal;
}): Promise<ToolsMetadataResponseData> {
  const params = new URLSearchParams({ environmentId: input.environmentId });
  if (input.projectId) params.set("projectId", input.projectId);
  if (input.autoProbe === false) params.set("autoProbe", "0");
  return requestToolsJson<ToolsMetadataResponseData>(`/metadata?${params.toString()}`, {
    method: "GET",
    ...(input.signal ? { signal: input.signal } : {}),
  });
}

export async function syncMcpTools(input: {
  readonly environmentId: string;
  readonly projectId?: string | null;
  readonly serverNames?: readonly string[];
  readonly signal?: AbortSignal;
}): Promise<ToolsMetadataResponseData> {
  return requestToolsJson<ToolsMetadataResponseData>("/mcp-sync", {
    method: "POST",
    body: JSON.stringify({
      environmentId: input.environmentId,
      ...(input.projectId ? { projectId: input.projectId } : {}),
      ...(input.serverNames ? { serverNames: input.serverNames } : {}),
    }),
    ...(input.signal ? { signal: input.signal } : {}),
  });
}

export async function saveMcpNote(input: {
  readonly environmentId: string;
  readonly name: string;
  readonly note: string;
  readonly signal?: AbortSignal;
}): Promise<{ readonly name: string; readonly note: string }> {
  return requestToolsJson<{ readonly name: string; readonly note: string }>("/mcp-note", {
    method: "PUT",
    body: JSON.stringify({
      environmentId: input.environmentId,
      name: input.name,
      note: input.note,
    }),
    ...(input.signal ? { signal: input.signal } : {}),
  });
}

export async function searchWorkbenchTools(input: {
  readonly environmentId: string;
  readonly projectId?: string | null;
  readonly query: string;
  readonly kindFilter?: "all" | "mcp" | "skill";
  readonly candidates: readonly ToolSearchCandidatePayload[];
  readonly signal?: AbortSignal;
}): Promise<ToolSearchResponseData> {
  return requestToolsJson<ToolSearchResponseData>("/search", {
    method: "POST",
    body: JSON.stringify({
      environmentId: input.environmentId,
      ...(input.projectId ? { projectId: input.projectId } : {}),
      query: input.query,
      ...(input.kindFilter ? { kindFilter: input.kindFilter } : {}),
      candidates: input.candidates,
    }),
    ...(input.signal ? { signal: input.signal } : {}),
  });
}

export async function fetchThreadPinnedSkills(input: {
  readonly environmentId: string;
  readonly threadId: string;
  readonly providerInstanceId: string;
  readonly latestCompactionId?: string | null;
  readonly signal?: AbortSignal;
}): Promise<ThreadPinnedSkillsData> {
  const params = new URLSearchParams({
    environmentId: input.environmentId,
    threadId: input.threadId,
    providerInstanceId: input.providerInstanceId,
  });
  if (input.latestCompactionId) params.set("latestCompactionId", input.latestCompactionId);
  return requestToolsJson<ThreadPinnedSkillsData>(`/pinned-skills?${params.toString()}`, {
    method: "GET",
    ...(input.signal ? { signal: input.signal } : {}),
  });
}

export async function updateThreadPinnedSkills(input: {
  readonly environmentId: string;
  readonly threadId: string;
  readonly providerInstanceId: string;
  readonly items: readonly PinnedSkillItemData[];
  readonly expectedRevision?: number;
  readonly latestCompactionId?: string | null;
  readonly signal?: AbortSignal;
}): Promise<ThreadPinnedSkillsData> {
  return requestToolsJson<ThreadPinnedSkillsData>("/pinned-skills", {
    method: "PUT",
    body: JSON.stringify({
      environmentId: input.environmentId,
      threadId: input.threadId,
      providerInstanceId: input.providerInstanceId,
      items: input.items,
      ...(input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision } : {}),
      ...(input.latestCompactionId ? { latestCompactionId: input.latestCompactionId } : {}),
    }),
    ...(input.signal ? { signal: input.signal } : {}),
  });
}

export async function prepareThreadPinnedSkillsForSend(input: {
  readonly environmentId: string;
  readonly threadId: string;
  readonly providerInstanceId: string;
  readonly latestCompactionId?: string | null;
  readonly freshSession?: boolean;
  readonly forceCompaction?: boolean;
  readonly isFirstTurn?: boolean;
  readonly signal?: AbortSignal;
}): Promise<ThreadPinnedSkillsPrepareData> {
  return requestToolsJson<ThreadPinnedSkillsPrepareData>("/pinned-skills/prepare", {
    method: "POST",
    body: JSON.stringify({
      environmentId: input.environmentId,
      threadId: input.threadId,
      providerInstanceId: input.providerInstanceId,
      ...(input.latestCompactionId ? { latestCompactionId: input.latestCompactionId } : {}),
      ...(input.freshSession ? { freshSession: true } : {}),
      ...(input.forceCompaction ? { forceCompaction: true } : {}),
      ...(input.isFirstTurn ? { isFirstTurn: true } : {}),
    }),
    ...(input.signal ? { signal: input.signal } : {}),
  });
}

export async function markThreadPinnedSkillsInjected(input: {
  readonly environmentId: string;
  readonly threadId: string;
  readonly providerInstanceId: string;
  readonly signature: string;
  readonly compactionId?: string | null;
  readonly messageId?: string | null;
  readonly reason?: ThreadPinnedSkillsPrepareReasonData;
  readonly cleared?: boolean;
}): Promise<{ readonly lastInjectedAt: string }> {
  return requestToolsJson<{ readonly lastInjectedAt: string }>("/pinned-skills/mark-injected", {
    method: "POST",
    body: JSON.stringify({
      environmentId: input.environmentId,
      threadId: input.threadId,
      providerInstanceId: input.providerInstanceId,
      signature: input.signature,
      ...(input.compactionId ? { compactionId: input.compactionId } : {}),
      ...(input.messageId ? { messageId: input.messageId } : {}),
      ...(input.reason ? { reason: input.reason } : {}),
      ...(input.cleared ? { cleared: true } : {}),
    }),
  });
}

export interface LocalSkillFrontmatterEntryData {
  readonly key: string;
  readonly value: string;
}

export interface LocalSkillDetailData {
  readonly name: string;
  readonly description: string;
  readonly frontmatter: readonly LocalSkillFrontmatterEntryData[];
  readonly markdown: string;
  readonly contentHash: string;
}

export interface LocalSkillTranslateData {
  readonly translatedMarkdown: string;
  readonly translatedFrontmatter: Readonly<Record<string, string>>;
  readonly cached: boolean;
}

export interface ToolDescriptionTranslateData {
  readonly translations: Readonly<Record<string, string>>;
  readonly degraded: boolean;
  readonly cachedCount: number;
  readonly translatedCount: number;
}

export async function fetchLocalSkillDetail(input: {
  readonly environmentId: string;
  readonly skillPath: string;
  readonly fallbackName?: string;
  readonly fallbackDescription?: string;
  readonly signal?: AbortSignal;
}): Promise<LocalSkillDetailData> {
  return requestToolsJson<LocalSkillDetailData>("/skill-detail", {
    method: "POST",
    body: JSON.stringify({
      environmentId: input.environmentId,
      skillPath: input.skillPath,
      ...(input.fallbackName ? { fallbackName: input.fallbackName } : {}),
      ...(input.fallbackDescription ? { fallbackDescription: input.fallbackDescription } : {}),
    }),
    ...(input.signal ? { signal: input.signal } : {}),
  });
}

export async function translateLocalSkillDetail(input: {
  readonly environmentId: string;
  readonly contentHash?: string;
  readonly markdown: string;
  readonly frontmatter?: readonly LocalSkillFrontmatterEntryData[];
  readonly description?: string;
  readonly signal?: AbortSignal;
}): Promise<LocalSkillTranslateData> {
  return requestToolsJson<LocalSkillTranslateData>("/skill-translate", {
    method: "POST",
    body: JSON.stringify({
      environmentId: input.environmentId,
      ...(input.contentHash ? { contentHash: input.contentHash } : {}),
      markdown: input.markdown,
      ...(input.frontmatter && input.frontmatter.length > 0
        ? { frontmatter: input.frontmatter }
        : {}),
      ...(input.description ? { description: input.description } : {}),
    }),
    ...(input.signal ? { signal: input.signal } : {}),
  });
}

export async function translateToolDescriptions(input: {
  readonly environmentId: string;
  readonly items: readonly { readonly id: string; readonly text: string }[];
  readonly signal?: AbortSignal;
}): Promise<ToolDescriptionTranslateData> {
  return requestToolsJson<ToolDescriptionTranslateData>("/translate-descriptions", {
    method: "POST",
    body: JSON.stringify({
      environmentId: input.environmentId,
      items: input.items,
    }),
    ...(input.signal ? { signal: input.signal } : {}),
  });
}
