/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom workbench API error messages */
// @effect-diagnostics extendsNativeError:off - Fetch wrapper reports through React state.
import { fetchWorkbenchHealth } from "../skill-search/api";

const WORKBENCH_BASE = "/api/workbench";

export interface WorkbenchSettingsData {
  readonly geminiModel: string;
  readonly geminiTimeoutMs: number;
  readonly webPublicUrl: string | null;
  readonly jarvisVersion: string;
  readonly jarvisReleaseApiUrl: string;
  readonly jarvisDownloadBaseUrl: string;
  readonly jarvisExecutable: string | null;
  readonly dingtalkDwsVersion: string;
  readonly dingtalkDwsDownloadUrl: string;
  readonly dingtalkDwsSha256: string;
  readonly dingtalkDwsChecksumsUrl: string;
  readonly dingtalkDwsExecutable: string | null;
  readonly dingtalkHome: string | null;
  readonly dingtalkCodexHome: string | null;
}

export interface ModelServiceStatusData {
  readonly provider: "gemini";
  readonly modelName: string;
  readonly timeoutMs: number;
  readonly gemini: {
    readonly configured: boolean;
    readonly masked: string | null;
  };
}

export interface ModelTestResultData {
  readonly ok: boolean;
  readonly latencyMs: number;
  readonly errorCode: string | null;
}

export interface ModelTestJobData {
  readonly state: "idle" | "running" | "done";
  readonly result?: ModelTestResultData;
}

export class WorkbenchApiError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status: number) {
    super(message);
    this.name = "WorkbenchApiError";
    this.code = code;
    this.status = status;
  }
}

export function describeWorkbenchError(code: string, fallback?: string): string {
  switch (code) {
    case "missing_key":
      return "请先保存 Gemini API 密钥。";
    case "unauthorized":
      return "T3 登录鉴权失败：请刷新页面或重新登录后重试。";
    case "forbidden":
      return "当前会话缺少操作权限，无法修改本机工作台配置。";
    case "quota_exhausted":
      return "Gemini 配额已用尽，请检查账号配额。";
    case "rate_limited":
      return "Gemini 请求过于频繁，请稍后重试。";
    case "timeout":
      return "请求超时，请检查网络连接后重试。";
    case "network":
    case "workbench_unreachable":
      return "无法连接本机工作台服务，请确认 Sidecar 正在运行。";
    case "not_local_environment":
      return "此配置仅在运行工作台 Sidecar 的本机环境可用。";
    case "invalid_secret":
      return "密钥格式无效：长度需在 8～512 位之间且不能包含空白字符。";
    case "invalid_model":
      return "Gemini 模型名称格式无效。";
    case "invalid_setting":
      return fallback ?? "配置项格式无效，请检查后重试。";
    default:
      return fallback ?? `请求失败（${code}）。`;
  }
}

async function requestJson<T>(path: string, init: RequestInit = {}): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${WORKBENCH_BASE}${path}`, {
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
        message = `服务暂时不可用（HTTP ${response.status}），请确认本机服务正常运行后重试。`;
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

export async function resolveWorkbenchLocalEnvironment(
  expectedEnvironmentId: string | null,
): Promise<string | null> {
  if (!expectedEnvironmentId) return null;
  const health = await fetchWorkbenchHealth();
  if (!health || health.localEnvironmentId !== expectedEnvironmentId) return null;
  return expectedEnvironmentId;
}

export async function fetchWorkbenchSettings(
  environmentId: string,
  signal?: AbortSignal,
): Promise<WorkbenchSettingsData> {
  const params = new URLSearchParams({ environmentId });
  const data = await requestJson<{ settings: WorkbenchSettingsData }>(
    `/settings?${params.toString()}`,
    { method: "GET", ...(signal ? { signal } : {}) },
  );
  return data.settings;
}

export async function updateWorkbenchSettings(
  environmentId: string,
  settings: Partial<WorkbenchSettingsData>,
  signal?: AbortSignal,
): Promise<WorkbenchSettingsData> {
  const data = await requestJson<{ settings: WorkbenchSettingsData }>("/settings", {
    method: "PUT",
    body: JSON.stringify({ environmentId, settings }),
    ...(signal ? { signal } : {}),
  });
  return data.settings;
}

export async function fetchModelServiceStatus(
  environmentId: string,
  signal?: AbortSignal,
): Promise<ModelServiceStatusData> {
  const params = new URLSearchParams({ environmentId });
  return requestJson<ModelServiceStatusData>(`/model-service/status?${params.toString()}`, {
    method: "GET",
    ...(signal ? { signal } : {}),
  });
}

export async function saveGeminiApiKey(
  environmentId: string,
  key: string,
  signal?: AbortSignal,
): Promise<ModelServiceStatusData> {
  return requestJson<ModelServiceStatusData>("/model-service/key", {
    method: "POST",
    body: JSON.stringify({ environmentId, key }),
    ...(signal ? { signal } : {}),
  });
}

export async function clearGeminiApiKey(
  environmentId: string,
  signal?: AbortSignal,
): Promise<ModelServiceStatusData> {
  const params = new URLSearchParams({ environmentId });
  return requestJson<ModelServiceStatusData>(`/model-service/key?${params.toString()}`, {
    method: "DELETE",
    ...(signal ? { signal } : {}),
  });
}

export async function startModelServiceTest(
  environmentId: string,
  signal?: AbortSignal,
): Promise<ModelTestJobData> {
  return requestJson<ModelTestJobData>("/model-service/test/start", {
    method: "POST",
    body: JSON.stringify({ environmentId }),
    ...(signal ? { signal } : {}),
  });
}

export async function fetchModelServiceTestStatus(
  environmentId: string,
  signal?: AbortSignal,
): Promise<ModelTestJobData> {
  const params = new URLSearchParams({ environmentId });
  return requestJson<ModelTestJobData>(`/model-service/test/status?${params.toString()}`, {
    method: "GET",
    ...(signal ? { signal } : {}),
  });
}

export interface JarvisStatusData {
  readonly installed: boolean;
  readonly version: string | null;
  readonly platform: string | null;
  readonly configuredVersion: string;
  readonly configuredPlatform: "linux-arm64";
  readonly authenticated: boolean;
  readonly userName: string | null;
  readonly userId: number | null;
  readonly errorCode: string | null;
}

export interface JarvisInstallJobData {
  readonly state: "idle" | "running" | "installed" | "failed";
  readonly version: string | null;
  readonly received: number;
  readonly total: number | null;
  readonly errorCode: string | null;
}

export interface JarvisLoginSessionData {
  readonly state: "running";
  readonly authUrl: string;
  readonly callbackPort: number;
  readonly expiresAt: string;
}

export interface JarvisProjectData {
  readonly id: number;
  readonly name: string;
}

export interface JarvisProjectListData {
  readonly available: boolean;
  readonly errorCode: string | null;
  readonly projects: readonly JarvisProjectData[];
  readonly complete: boolean;
  readonly userId: number | null;
}

export interface JarvisConditionData {
  readonly key: string;
  readonly kind: "scope" | "status" | "priority" | "severity" | "order" | "time" | "title";
  readonly label: string;
}

export interface JarvisBugData {
  readonly id: number;
  readonly projectId: number;
  readonly projectName?: string;
  readonly title: string;
  readonly status?: number;
  readonly priority?: number;
  readonly severity?: number;
  readonly creatorId?: number;
  readonly assigneeId?: number;
  readonly createdAt?: string;
  readonly updatedAt?: string;
}

export interface JarvisSearchResultData {
  readonly available: boolean;
  readonly errorCode: string | null;
  readonly conditions: readonly JarvisConditionData[];
  readonly bugs: readonly JarvisBugData[];
  readonly total: number;
  readonly capped: boolean;
}

export interface JarvisSearchJobData {
  readonly state: "running" | "done" | "unknown";
  readonly result?: JarvisSearchResultData;
}

export async function fetchJarvisStatus(
  environmentId: string,
  signal?: AbortSignal,
): Promise<JarvisStatusData> {
  const params = new URLSearchParams({ environmentId });
  return requestJson<JarvisStatusData>(`/jarvis/status?${params.toString()}`, {
    method: "GET",
    ...(signal ? { signal } : {}),
  });
}

export async function startJarvisInstall(
  environmentId: string,
  signal?: AbortSignal,
): Promise<JarvisInstallJobData> {
  return requestJson<JarvisInstallJobData>("/jarvis/install/start", {
    method: "POST",
    body: JSON.stringify({ environmentId }),
    ...(signal ? { signal } : {}),
  });
}

export async function fetchJarvisInstallStatus(
  environmentId: string,
  signal?: AbortSignal,
): Promise<JarvisInstallJobData> {
  const params = new URLSearchParams({ environmentId });
  return requestJson<JarvisInstallJobData>(`/jarvis/install/status?${params.toString()}`, {
    method: "GET",
    ...(signal ? { signal } : {}),
  });
}

export async function startJarvisLogin(
  environmentId: string,
  signal?: AbortSignal,
): Promise<JarvisLoginSessionData> {
  return requestJson<JarvisLoginSessionData>("/jarvis/login/start", {
    method: "POST",
    body: JSON.stringify({ environmentId }),
    ...(signal ? { signal } : {}),
  });
}

export async function fetchJarvisLoginSession(
  environmentId: string,
  signal?: AbortSignal,
): Promise<{ session: JarvisLoginSessionData | null }> {
  const params = new URLSearchParams({ environmentId });
  return requestJson<{ session: JarvisLoginSessionData | null }>(
    `/jarvis/login/session?${params.toString()}`,
    {
      method: "GET",
      ...(signal ? { signal } : {}),
    },
  );
}

export async function completeJarvisLogin(
  environmentId: string,
  callbackUrl: string,
  signal?: AbortSignal,
): Promise<{ ok: true }> {
  return requestJson<{ ok: true }>("/jarvis/login/complete", {
    method: "POST",
    body: JSON.stringify({ environmentId, callbackUrl }),
    ...(signal ? { signal } : {}),
  });
}

export async function cancelJarvisLogin(
  environmentId: string,
  signal?: AbortSignal,
): Promise<{ cancelled: true }> {
  return requestJson<{ cancelled: true }>("/jarvis/login/cancel", {
    method: "POST",
    body: JSON.stringify({ environmentId }),
    ...(signal ? { signal } : {}),
  });
}

export async function fetchJarvisProjects(
  environmentId: string,
  query?: string,
  signal?: AbortSignal,
): Promise<JarvisProjectListData> {
  const params = new URLSearchParams({ environmentId });
  if (query?.trim()) params.set("query", query.trim());
  return requestJson<JarvisProjectListData>(`/jarvis/projects?${params.toString()}`, {
    method: "GET",
    ...(signal ? { signal } : {}),
  });
}

export async function fetchJarvisLastProject(
  environmentId: string,
  userId: number,
  signal?: AbortSignal,
): Promise<{ project: JarvisProjectData | null }> {
  const params = new URLSearchParams({ environmentId, userId: String(userId) });
  return requestJson<{ project: JarvisProjectData | null }>(
    `/jarvis/last-project?${params.toString()}`,
    {
      method: "GET",
      ...(signal ? { signal } : {}),
    },
  );
}

export async function rememberJarvisProject(
  environmentId: string,
  userId: number,
  project: JarvisProjectData,
  signal?: AbortSignal,
): Promise<{ saved: true }> {
  return requestJson<{ saved: true }>("/jarvis/remember-project", {
    method: "POST",
    body: JSON.stringify({ environmentId, userId, project }),
    ...(signal ? { signal } : {}),
  });
}

export async function previewJarvisBugs(
  environmentId: string,
  projectId: number,
  title: string,
  signal?: AbortSignal,
): Promise<JarvisSearchResultData> {
  return requestJson<JarvisSearchResultData>("/jarvis/bug-preview", {
    method: "POST",
    body: JSON.stringify({ environmentId, projectId, title }),
    ...(signal ? { signal } : {}),
  });
}

export async function startJarvisBugSearch(
  environmentId: string,
  params: {
    readonly projectId: number;
    readonly query: string;
    readonly requestId: string;
    readonly omit?: readonly string[];
  },
  signal?: AbortSignal,
): Promise<JarvisSearchJobData> {
  return requestJson<JarvisSearchJobData>("/jarvis/bug-search/start", {
    method: "POST",
    body: JSON.stringify({ environmentId, ...params }),
    ...(signal ? { signal } : {}),
  });
}

export async function fetchJarvisBugSearchStatus(
  environmentId: string,
  requestId: string,
  signal?: AbortSignal,
): Promise<JarvisSearchJobData> {
  const params = new URLSearchParams({ environmentId, requestId });
  return requestJson<JarvisSearchJobData>(`/jarvis/bug-search/status?${params.toString()}`, {
    method: "GET",
    ...(signal ? { signal } : {}),
  });
}

export async function cancelJarvisBugSearch(
  environmentId: string,
  requestId: string,
  signal?: AbortSignal,
): Promise<{ cancelled: true }> {
  return requestJson<{ cancelled: true }>("/jarvis/bug-search/cancel", {
    method: "POST",
    body: JSON.stringify({ environmentId, requestId }),
    ...(signal ? { signal } : {}),
  });
}

export async function primeJarvisBugDetail(
  environmentId: string,
  projectId: number,
  bugId: number,
  signal?: AbortSignal,
): Promise<{ available: boolean; errorCode: string | null }> {
  return requestJson<{ available: boolean; errorCode: string | null }>("/jarvis/prime-detail", {
    method: "POST",
    body: JSON.stringify({ environmentId, projectId, bugId }),
    ...(signal ? { signal } : {}),
  });
}

export interface DingTalkDwsStatusData {
  readonly installed: boolean;
  readonly managed: boolean;
  readonly version: string | null;
  readonly expectedVersion: string;
  readonly executable: string | null;
  readonly installing: boolean;
  readonly installError: string | null;
  readonly downloadedBytes: number;
  readonly totalBytes: number | null;
}

export interface DingTalkAuthStatusData {
  readonly installed: boolean;
  readonly authenticated: boolean;
  readonly userId: string | null;
  readonly userName: string | null;
  readonly corpName: string | null;
  readonly errorCode: string | null;
}

export interface DingTalkLoginStateData {
  readonly state: "idle" | "pending" | "authenticated" | "failed";
  readonly userCode: string | null;
  readonly verificationUri: string | null;
  readonly expiresAt: number | null;
  readonly errorCode: string | null;
}

export interface DingTalkStatusData {
  readonly dws: DingTalkDwsStatusData;
  readonly auth: DingTalkAuthStatusData;
  readonly login: DingTalkLoginStateData;
  readonly events: {
    readonly running: boolean;
    readonly pid: number | null;
    readonly restarts: number;
  };
}

export interface DingTalkConversationData {
  readonly conversationId: string;
  readonly title: string;
  readonly singleChat: boolean;
  readonly unreadCount: number;
  readonly lastMessageAt: number | null;
  readonly muted: boolean;
  readonly preview?: string;
  readonly groupType?: string | null;
  readonly memberCount?: number | null;
  readonly atMe?: boolean;
}

export interface DingTalkDispatchMarkData {
  readonly agentId: string;
  readonly name: string;
  readonly threadId: string;
}

export interface DingTalkMessageData {
  readonly messageId: string;
  readonly conversationId: string;
  readonly senderName: string;
  readonly senderId?: string;
  readonly createdAt: number;
  readonly text: string;
  readonly unsupported: boolean;
  readonly mine: boolean;
  readonly bot?: boolean;
  readonly quotedMessage?: { readonly senderName: string; readonly text: string };
  readonly reactions?: readonly { readonly emoji: string; readonly count: number }[];
  readonly resources?: readonly {
    readonly kind: "image" | "file";
    readonly name?: string;
    readonly sizeBytes?: number;
    readonly resourceId: string;
    readonly resourceIdType: string;
  }[];
  readonly dispatchedAgents?: readonly DingTalkDispatchMarkData[];
  readonly cardTitle?: string | null;
}

export interface DingTalkAgentData {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly model: string | null;
  readonly reasoningEffort: string | null;
  readonly source: "magpie" | "codex" | "both";
  readonly enabled: boolean;
  readonly replyScope: "group" | "direct";
  readonly projectId: string | null;
  readonly projectName: string | null;
  readonly projectPath: string | null;
  readonly ready: boolean;
}

export interface DingTalkScoreResultData {
  readonly candidates: readonly {
    readonly agentId: string;
    readonly name: string;
    readonly description: string;
    readonly ready: boolean;
    readonly score: number | null;
    readonly reason?: string | null;
    readonly alreadyDispatched: boolean;
  }[];
  readonly failed: boolean;
  readonly suggestedAgentId: string | null;
  readonly errorCode: string | null;
}

export interface DirectDispatchRequest {
  readonly projectId: string;
  readonly projectName?: string | null;
  readonly instructions?: string | null;
  readonly replyScope?: "group" | "direct";
}

export interface PreparedDispatchItemData {
  readonly agentId: string;
  readonly name: string;
  readonly ok: boolean;
  readonly error: string | null;
  readonly threadId?: string;
  readonly projectId?: string;
  readonly projectName?: string;
  readonly replyScope?: "group" | "direct";
  readonly title?: string;
  readonly prompt?: string;
  readonly model?: string | null;
  readonly reasoningEffort?: string | null;
}

export async function fetchDingTalkStatus(
  environmentId: string,
  refresh = false,
  signal?: AbortSignal,
): Promise<DingTalkStatusData> {
  const params = new URLSearchParams({ environmentId, ...(refresh ? { refresh: "1" } : {}) });
  return requestJson<DingTalkStatusData>(`/dingtalk/status?${params.toString()}`, {
    method: "GET",
    ...(signal ? { signal } : {}),
  });
}

export async function startDingTalkDwsInstall(
  environmentId: string,
  signal?: AbortSignal,
): Promise<{ started: boolean; version: string }> {
  return requestJson<{ started: boolean; version: string }>("/dingtalk/dws/install", {
    method: "POST",
    body: JSON.stringify({ environmentId }),
    ...(signal ? { signal } : {}),
  });
}

export async function startDingTalkLogin(
  environmentId: string,
  signal?: AbortSignal,
): Promise<DingTalkLoginStateData> {
  return requestJson<DingTalkLoginStateData>("/dingtalk/login/start", {
    method: "POST",
    body: JSON.stringify({ environmentId }),
    ...(signal ? { signal } : {}),
  });
}

export async function cancelDingTalkLogin(
  environmentId: string,
  signal?: AbortSignal,
): Promise<{ cancelled: true }> {
  return requestJson<{ cancelled: true }>("/dingtalk/login/cancel", {
    method: "POST",
    body: JSON.stringify({ environmentId }),
    ...(signal ? { signal } : {}),
  });
}

export async function fetchDingTalkConversations(
  environmentId: string,
  options: {
    readonly activeConversationId?: string | null;
    readonly signal?: AbortSignal;
  } = {},
): Promise<{
  available: boolean;
  conversations: readonly DingTalkConversationData[];
  pending: boolean;
  errorCode: string | null;
}> {
  const params = new URLSearchParams({
    environmentId,
    activeConversationId: options.activeConversationId ?? "",
  });
  return requestJson(`/dingtalk/conversations?${params.toString()}`, {
    method: "GET",
    ...(options.signal ? { signal: options.signal } : {}),
  });
}

export async function fetchDingTalkMessages(
  environmentId: string,
  conversationId: string,
  options: {
    readonly limit?: number;
    readonly before?: number;
    readonly signal?: AbortSignal;
  } = {},
): Promise<{
  available: boolean;
  conversation: DingTalkConversationData | null;
  messages: readonly DingTalkMessageData[];
  hasMore: boolean;
  nextCursor: number | null;
  cachedAt?: number | null;
  refreshing?: boolean;
  pending: boolean;
  errorCode: string | null;
}> {
  const params = new URLSearchParams({
    environmentId,
    conversationId,
    ...(options.limit ? { limit: String(options.limit) } : {}),
    ...(options.before ? { before: String(options.before) } : {}),
  });
  return requestJson(`/dingtalk/messages?${params.toString()}`, {
    method: "GET",
    ...(options.signal ? { signal: options.signal } : {}),
  });
}

export async function searchDingTalk(
  environmentId: string,
  query: string,
  signal?: AbortSignal,
): Promise<
  | { pending: true; startedAt: number }
  | {
      pending: false;
      available: boolean;
      conversations: readonly DingTalkConversationData[];
      messages: readonly (DingTalkMessageData & { conversationTitle?: string })[];
      errorCode: string | null;
    }
> {
  const params = new URLSearchParams({ environmentId, q: query });
  return requestJson(`/dingtalk/search?${params.toString()}`, {
    method: "GET",
    ...(signal ? { signal } : {}),
  });
}

export async function markDingTalkViewed(
  environmentId: string,
  conversationId: string,
  lastMessageAt: number,
  active = true,
): Promise<void> {
  await requestJson("/dingtalk/mark-viewed", {
    method: "POST",
    body: JSON.stringify({ environmentId, conversationId, lastMessageAt, active }),
    ...(!active ? { keepalive: true } : {}),
  });
}

export interface DingTalkMemberData {
  readonly openDingTalkId: string;
  readonly name: string;
}

export async function fetchDingTalkMembers(
  environmentId: string,
  conversationId: string,
  signal?: AbortSignal,
): Promise<{
  available: boolean;
  members: readonly DingTalkMemberData[];
  errorCode: string | null;
}> {
  const params = new URLSearchParams({ environmentId, conversationId });
  return requestJson(`/dingtalk/members?${params.toString()}`, {
    method: "GET",
    ...(signal ? { signal } : {}),
  });
}

export async function sendDingTalkMessage(
  environmentId: string,
  input: {
    readonly conversationId: string;
    readonly text: string;
    readonly mentions?: readonly DingTalkMemberData[];
    readonly atAll?: boolean;
  },
): Promise<{
  ok: boolean;
  openTaskId: string | null;
  errorCode: string | null;
}> {
  return requestJson("/dingtalk/send", {
    method: "POST",
    body: JSON.stringify({
      environmentId,
      conversationId: input.conversationId,
      text: input.text,
      mentions: input.mentions ?? [],
      atAll: input.atAll === true,
    }),
  });
}

export async function prefetchDingTalkConversations(
  environmentId: string,
  conversationIds: readonly string[],
): Promise<void> {
  if (conversationIds.length === 0) return;
  await requestJson("/dingtalk/prefetch", {
    method: "POST",
    body: JSON.stringify({ environmentId, conversationIds }),
  });
}

export function dingtalkStreamUrl(environmentId: string): string {
  const params = new URLSearchParams({ environmentId });
  return `/api/workbench/dingtalk/stream?${params.toString()}`;
}

export function dingtalkMediaUrl(input: {
  readonly environmentId: string;
  readonly conversationId: string;
  readonly messageId: string;
  readonly resourceId: string;
  readonly resourceIdType: string;
  readonly name?: string | undefined;
  readonly download?: boolean | undefined;
}): string {
  const params = new URLSearchParams({
    environmentId: input.environmentId,
    conversationId: input.conversationId,
    messageId: input.messageId,
    resourceId: input.resourceId,
    resourceIdType: input.resourceIdType,
  });
  if (input.name) params.set("name", input.name);
  if (input.download) params.set("download", "1");
  return `${WORKBENCH_BASE}/dingtalk/media?${params.toString()}`;
}

export async function primeDingTalkMentionMessages(
  environmentId: string,
  input: {
    readonly conversationId: string;
    readonly messageIds: readonly string[];
    readonly conversation: DingTalkConversationData | null;
    readonly messages: readonly DingTalkMessageData[];
  },
): Promise<void> {
  await requestJson("/dingtalk/mention-prime", {
    method: "POST",
    body: JSON.stringify({ environmentId, ...input }),
  });
}

export async function fetchDingTalkAgents(
  environmentId: string,
  refresh = false,
  signal?: AbortSignal,
): Promise<{ agents: readonly DingTalkAgentData[]; magpieError: string | null }> {
  const params = new URLSearchParams({ environmentId, ...(refresh ? { refresh: "1" } : {}) });
  return requestJson(`/dingtalk/agents?${params.toString()}`, {
    method: "GET",
    ...(signal ? { signal } : {}),
  });
}

export async function saveDingTalkAgentSetting(
  environmentId: string,
  input: {
    readonly id: string;
    readonly enabled: boolean;
    readonly replyScope: "group" | "direct";
    readonly projectId: string | null;
    readonly projectName: string | null;
    readonly projectPath: string | null;
  },
): Promise<void> {
  await requestJson("/dingtalk/agents/save", {
    method: "POST",
    body: JSON.stringify({ environmentId, ...input }),
  });
}

export async function scoreDingTalkDispatch(
  environmentId: string,
  conversationId: string,
  messageId: string,
  signal?: AbortSignal,
): Promise<DingTalkScoreResultData> {
  return requestJson("/dingtalk/dispatch/score", {
    method: "POST",
    body: JSON.stringify({ environmentId, conversationId, messageId }),
    ...(signal ? { signal } : {}),
  });
}

export async function prepareDingTalkDispatch(
  environmentId: string,
  conversationId: string,
  messageId: string,
  agentIds: readonly string[],
  options: {
    readonly extraInstructions?: string | null;
    readonly directDispatch?: DirectDispatchRequest | null;
  } = {},
): Promise<{ items: readonly PreparedDispatchItemData[] }> {
  return requestJson("/dingtalk/dispatch/prepare", {
    method: "POST",
    body: JSON.stringify({
      environmentId,
      conversationId,
      messageId,
      ...(options.directDispatch
        ? { directDispatch: options.directDispatch }
        : {
            agentIds,
            ...(options.extraInstructions?.trim()
              ? { extraInstructions: options.extraInstructions.trim() }
              : {}),
          }),
    }),
  });
}

export async function trackDingTalkDispatch(
  environmentId: string,
  input: {
    readonly conversationId: string;
    readonly messageId: string;
    readonly agentId: string;
    readonly threadId: string;
    readonly runId?: string | null;
    readonly replyScope?: "group" | "direct";
    readonly projectName?: string | null;
    readonly agentName?: string | null;
  },
): Promise<{ ok: boolean; cardSent: boolean; error: string | null }> {
  return requestJson("/dingtalk/dispatch/track", {
    method: "POST",
    body: JSON.stringify({ environmentId, ...input }),
  });
}

export interface WorkbenchMentionExpandItem {
  readonly sourceId: "dingtalk" | "jarvis" | "memory";
  readonly itemId: string;
  readonly label?: string;
}

export interface ExpandedMentionBlockData {
  readonly sourceId: "dingtalk" | "jarvis" | "memory";
  readonly filename: string;
  readonly text: string;
}

export async function expandWorkbenchMentions(
  environmentId: string,
  mentions: readonly WorkbenchMentionExpandItem[],
  requestId?: string,
  signal?: AbortSignal,
): Promise<{ blocks: readonly ExpandedMentionBlockData[] }> {
  return requestJson("/mentions/expand", {
    method: "POST",
    body: JSON.stringify({
      environmentId,
      mentions,
      ...(requestId ? { requestId } : {}),
    }),
    ...(signal ? { signal } : {}),
  });
}

export type MagpieMemoryKind =
  | "profile"
  | "preference"
  | "rule"
  | "fact"
  | "reference"
  | "procedure"
  | "episode";

export type MagpieMemoryStatus = "active" | "candidate" | "archived" | "superseded";
export type MagpieMemoryOrigin = "user" | "agent" | "inferred";

export interface MagpieMemoryProjectData {
  readonly key: string;
  readonly name: string;
  readonly roots: readonly string[];
}

export interface MagpieMemoryItemData {
  readonly id: string;
  readonly text: string;
  readonly kind: MagpieMemoryKind;
  readonly scope: string;
  readonly scopeLabel: string;
  readonly tags: readonly string[];
  readonly why: string;
  readonly origin: MagpieMemoryOrigin;
  readonly status: MagpieMemoryStatus;
  readonly pinned: boolean;
  readonly created: string;
  readonly updated: string;
  readonly edited: string;
}

export interface MemoryRecallCandidateData {
  readonly memory: MagpieMemoryItemData;
  readonly matchKind: "keyword" | "semantic";
  readonly matchedClauses: readonly string[];
  readonly matchedTerms: readonly string[];
  readonly scopeTier: "project" | "global" | "other";
  readonly tentative: boolean;
}

export interface MemoryListResponseData {
  readonly memories: readonly MagpieMemoryItemData[];
  readonly projects: readonly MagpieMemoryProjectData[];
  readonly currentProjectKey: string | null;
  readonly semanticEnabled: boolean;
}

export interface MemoryRecallResponseData {
  readonly candidates: readonly MemoryRecallCandidateData[];
  readonly currentProjectKey: string | null;
  readonly semanticUsed: boolean;
}

export interface MemoryOptimizeResponseData {
  readonly optimizedPrompt: string;
  readonly notes: string | null;
}

export interface MemoryDraftTurnInput {
  readonly role: "user" | "assistant";
  readonly text: string;
}

export interface MemoryDraftResponseData {
  readonly text: string;
  readonly kind: MagpieMemoryKind;
  readonly scope: string;
  readonly why: string;
  readonly fallback: boolean;
  readonly error: string | null;
  readonly similarMemories: readonly MagpieMemoryItemData[];
}

export interface MemorySaveResponseData {
  readonly memory: MagpieMemoryItemData;
  readonly updated: boolean;
}

export async function fetchMemoryList(
  environmentId: string,
  options: {
    readonly projectCwd?: string | null;
    readonly includeAllStatuses?: boolean;
    readonly refresh?: boolean;
  } = {},
  signal?: AbortSignal,
): Promise<MemoryListResponseData> {
  const params = new URLSearchParams({ environmentId });
  if (options.projectCwd) params.set("projectCwd", options.projectCwd);
  if (options.includeAllStatuses) params.set("all", "1");
  if (options.refresh) params.set("refresh", "1");
  return requestJson(`/memory/list?${params.toString()}`, {
    method: "GET",
    ...(signal ? { signal } : {}),
  });
}

export async function recallMemories(
  environmentId: string,
  input: {
    readonly query: string;
    readonly projectCwd?: string | null;
    readonly limit?: number;
  },
  signal?: AbortSignal,
): Promise<MemoryRecallResponseData> {
  return requestJson("/memory/recall", {
    method: "POST",
    body: JSON.stringify({
      environmentId,
      query: input.query,
      ...(input.projectCwd ? { projectCwd: input.projectCwd } : {}),
      ...(input.limit !== undefined ? { limit: input.limit } : {}),
    }),
    ...(signal ? { signal } : {}),
  });
}

export async function optimizePromptWithMemories(
  environmentId: string,
  input: {
    readonly prompt: string;
    readonly memoryIds: readonly string[];
    readonly projectCwd?: string | null;
  },
  signal?: AbortSignal,
): Promise<MemoryOptimizeResponseData> {
  return requestJson("/memory/optimize", {
    method: "POST",
    body: JSON.stringify({
      environmentId,
      prompt: input.prompt,
      memoryIds: [...input.memoryIds],
      ...(input.projectCwd ? { projectCwd: input.projectCwd } : {}),
    }),
    ...(signal ? { signal } : {}),
  });
}

export async function draftMemoryFromConversation(
  environmentId: string,
  input: {
    readonly targetText: string;
    readonly turns: readonly MemoryDraftTurnInput[];
    readonly mode?: "conversation" | "single";
    readonly projectCwd?: string | null;
  },
  signal?: AbortSignal,
): Promise<MemoryDraftResponseData> {
  return requestJson("/memory/draft", {
    method: "POST",
    body: JSON.stringify({
      environmentId,
      targetText: input.targetText,
      turns: input.turns,
      ...(input.mode ? { mode: input.mode } : {}),
      ...(input.projectCwd ? { projectCwd: input.projectCwd } : {}),
    }),
    ...(signal ? { signal } : {}),
  });
}

export async function saveMemoryToMagpie(
  environmentId: string,
  input: {
    readonly id?: string | null;
    readonly text: string;
    readonly kind: MagpieMemoryKind;
    readonly scope: string;
    readonly why?: string;
    readonly tags?: readonly string[];
  },
): Promise<MemorySaveResponseData> {
  return requestJson("/memory/save", {
    method: "POST",
    body: JSON.stringify({
      environmentId,
      ...(input.id ? { id: input.id } : {}),
      text: input.text,
      kind: input.kind,
      scope: input.scope,
      why: input.why ?? "",
      tags: input.tags ?? [],
    }),
  });
}
