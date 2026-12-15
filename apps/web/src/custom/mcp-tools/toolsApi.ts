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

export interface NativeMcpServerData {
  readonly name: string;
  readonly transportType: "stdio" | "http";
  readonly summary: string;
  readonly sourceLabel: string;
  readonly managedByT3: boolean;
}

export interface ToolsMetadataResponseData {
  readonly servers: Readonly<Record<string, McpServerMetadataData>>;
  readonly probingMcpNames: readonly string[];
  readonly nativeServers?: readonly NativeMcpServerData[];
}

export interface ToolSearchCandidatePayload {
  readonly id: string;
  readonly kind: "mcp" | "skill";
  readonly name: string;
  readonly displayName?: string;
  readonly description?: string;
  readonly shortDescription?: string;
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
  readonly driver?: string | null;
  readonly cwd?: string | null;
  readonly autoProbe?: boolean;
  readonly signal?: AbortSignal;
}): Promise<ToolsMetadataResponseData> {
  const params = new URLSearchParams({ environmentId: input.environmentId });
  if (input.projectId) params.set("projectId", input.projectId);
  if (input.driver) params.set("driver", input.driver);
  if (input.cwd) params.set("cwd", input.cwd);
  if (input.autoProbe === false) params.set("autoProbe", "0");
  return requestToolsJson<ToolsMetadataResponseData>(`/metadata?${params.toString()}`, {
    method: "GET",
    ...(input.signal ? { signal: input.signal } : {}),
  });
}

export async function syncMcpTools(input: {
  readonly environmentId: string;
  readonly projectId?: string | null;
  readonly driver?: string | null;
  readonly cwd?: string | null;
  readonly serverNames?: readonly string[];
  readonly signal?: AbortSignal;
}): Promise<ToolsMetadataResponseData> {
  return requestToolsJson<ToolsMetadataResponseData>("/mcp-sync", {
    method: "POST",
    body: JSON.stringify({
      environmentId: input.environmentId,
      ...(input.projectId ? { projectId: input.projectId } : {}),
      ...(input.driver ? { driver: input.driver } : {}),
      ...(input.cwd ? { cwd: input.cwd } : {}),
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
  readonly driver?: string | null;
  readonly cwd?: string | null;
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
      ...(input.driver ? { driver: input.driver } : {}),
      ...(input.cwd ? { cwd: input.cwd } : {}),
      query: input.query,
      ...(input.kindFilter ? { kindFilter: input.kindFilter } : {}),
      candidates: input.candidates,
    }),
    ...(input.signal ? { signal: input.signal } : {}),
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

export interface LocalSkillManualPolicyData {
  readonly disableModelInvocation: boolean;
  readonly codexManualOnly: boolean;
}

export interface LocalSkillPoliciesResponseData {
  readonly policiesByPath: Readonly<Record<string, LocalSkillManualPolicyData>>;
}

export async function fetchLocalSkillPolicies(input: {
  readonly environmentId: string;
  readonly skillPaths: readonly string[];
  readonly signal?: AbortSignal;
}): Promise<LocalSkillPoliciesResponseData> {
  return requestToolsJson<LocalSkillPoliciesResponseData>("/skill-policies", {
    method: "POST",
    body: JSON.stringify({
      environmentId: input.environmentId,
      skillPaths: input.skillPaths,
    }),
    ...(input.signal ? { signal: input.signal } : {}),
  });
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
  readonly skillPath?: string;
  readonly contentHash?: string;
  readonly markdown?: string;
  readonly frontmatter?: readonly LocalSkillFrontmatterEntryData[];
  readonly description?: string;
  readonly signal?: AbortSignal;
}): Promise<LocalSkillTranslateData> {
  return requestToolsJson<LocalSkillTranslateData>("/skill-translate", {
    method: "POST",
    body: JSON.stringify({
      environmentId: input.environmentId,
      ...(input.skillPath ? { skillPath: input.skillPath } : {}),
      ...(input.contentHash ? { contentHash: input.contentHash } : {}),
      ...(input.markdown !== undefined ? { markdown: input.markdown } : {}),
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

export interface AntigravityBuiltInSkillData {
  readonly name: string;
  readonly description: string;
  readonly path: string;
  readonly userInvocationOnly: boolean;
}

export interface AntigravityBuiltInSkillsResponseData {
  readonly skills: readonly AntigravityBuiltInSkillData[];
}

export async function fetchAntigravityBuiltInSkills(input: {
  readonly environmentId: string;
  readonly signal?: AbortSignal;
}): Promise<AntigravityBuiltInSkillsResponseData> {
  const params = new URLSearchParams({ environmentId: input.environmentId });
  return requestToolsJson<AntigravityBuiltInSkillsResponseData>(
    `/antigravity-builtin-skills?${params.toString()}`,
    {
      method: "GET",
      ...(input.signal ? { signal: input.signal } : {}),
    },
  );
}

export interface AntigravitySkillsSyncFailureData {
  readonly directory: string;
  readonly error: string;
}

export interface AntigravitySkillsSyncResponseData {
  readonly projectId: string;
  readonly excludedSkills: readonly string[];
  readonly syncedDirectories: readonly string[];
  readonly unchangedDirectories: readonly string[];
  readonly skippedTracked: readonly string[];
  readonly failedDirectories: readonly AntigravitySkillsSyncFailureData[];
}

export async function syncAntigravityProjectSkills(input: {
  readonly environmentId: string;
  readonly projectId: string;
  readonly threadId?: string | undefined;
  readonly disabledSkills?: readonly string[];
  readonly signal?: AbortSignal;
}): Promise<AntigravitySkillsSyncResponseData> {
  return requestToolsJson<AntigravitySkillsSyncResponseData>("/antigravity-skills-sync", {
    method: "POST",
    body: JSON.stringify({
      environmentId: input.environmentId,
      projectId: input.projectId,
      ...(input.threadId ? { threadId: input.threadId } : {}),
      ...(input.disabledSkills !== undefined ? { disabledSkills: input.disabledSkills } : {}),
    }),
    ...(input.signal ? { signal: input.signal } : {}),
  });
}
