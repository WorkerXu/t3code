/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom workbench API error messages */
// @effect-diagnostics extendsNativeError:off - Fetch wrapper reports through React state.
import { fetchWorkbenchHealth } from "../skill-search/api";

const WORKBENCH_BASE = "/api/workbench";

export type ModelServiceProvider = "gemini" | "openai";

export interface WorkbenchSettingsData {
  readonly modelProvider?: ModelServiceProvider;
  readonly geminiModel: string;
  readonly geminiTimeoutMs: number;
  readonly openaiBaseUrl?: string;
  readonly openaiModel?: string;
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
  readonly gitlabBaseUrl?: string;
  readonly gitlabSshHost?: string;
}

export interface GeminiKeyLastTestData {
  readonly ok: boolean;
  readonly latencyMs: number;
  readonly errorCode: string | null;
  readonly testedAt: string;
  readonly retryAfterMs?: number | null;
  readonly quotaScope?: "day" | "minute" | null;
}

export interface ModelTestResultData {
  readonly ok: boolean;
  readonly latencyMs: number;
  readonly errorCode: string | null;
  readonly retryAfterMs?: number | null;
  readonly quotaScope?: "day" | "minute" | null;
}

export interface GeminiKeySummaryData {
  readonly id: string;
  readonly label: string;
  readonly masked: string;
  readonly isPrimary: boolean;
  readonly cooldownUntil: number | null;
  readonly cooldownSource?: "server" | "fallback" | null;
  readonly quotaScope?: "day" | "minute" | null;
  readonly lastErrorCode: string | null;
  readonly lastTest: GeminiKeyLastTestData | null;
}

export interface ModelProviderStatusData {
  readonly configured: boolean;
  readonly masked: string | null;
  readonly modelName?: string;
  readonly keys?: readonly GeminiKeySummaryData[];
}

export interface OpenAIProviderStatusData {
  readonly configured: boolean;
  readonly masked: string | null;
  readonly baseUrl: string;
  readonly modelName: string;
  readonly keys: readonly GeminiKeySummaryData[];
}

export interface ModelServiceStatusData {
  readonly provider: ModelServiceProvider;
  readonly modelName: string;
  readonly timeoutMs: number;
  readonly configured?: boolean;
  readonly gemini: ModelProviderStatusData;
  readonly openai?: OpenAIProviderStatusData;
  readonly keys: readonly GeminiKeySummaryData[];
}

export interface GeminiKeyTestResponseData {
  readonly provider?: ModelServiceProvider;
  readonly keyId: string;
  readonly result: ModelTestResultData;
  readonly status: ModelServiceStatusData;
}

export interface ModelServiceConfigUpdate {
  readonly provider?: ModelServiceProvider;
  readonly geminiModel?: string;
  readonly openaiBaseUrl?: string;
  readonly openaiModel?: string;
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
      return "请先保存模型服务 API 密钥。";
    case "unauthorized":
      return "T3 登录鉴权失败：请刷新页面或重新登录后重试。";
    case "forbidden":
      return "当前会话缺少操作权限，无法修改本机工作台配置。";
    case "quota_exhausted":
      return "模型服务配额已用尽，请检查账号配额。";
    case "rate_limited":
      return "模型服务请求过于频繁，请稍后重试。";
    case "timeout":
      return fallback ?? "请求超时，请检查网络连接后重试。";
    case "network":
    case "workbench_unreachable":
      return "无法连接本机工作台服务，请确认 Sidecar 正在运行。";
    case "not_local_environment":
      return "此配置仅在运行工作台 Sidecar 的本机环境可用。";
    case "duplicate_key":
      return "该密钥已存在";
    case "key_not_found":
      return "密钥不存在";
    case "too_many_keys":
      return "最多配置 20 条密钥";
    case "invalid_label":
      return "备注最多 32 个字符";
    case "invalid_secret":
      return "密钥格式无效";
    case "invalid_model":
      return "模型名称格式无效。";
    case "invalid_setting":
      return fallback ?? "配置项格式无效，请检查后重试。";
    case "firecrawl_not_installed":
      return fallback ?? "本机未安装 firecrawl-local，请先安装后再抓取网页。";
    case "blocked_target":
      return fallback ?? "出于安全限制，暂不允许抓取本机或内网地址。";
    case "empty_webpage":
      return fallback ?? "未能从该网页提取到有效正文内容。";
    case "scrape_failed":
      return fallback ?? "抓取网页失败，请确认链接可公开访问后重试。";
    case "invalid_url":
      return fallback ?? "请输入有效的 http 或 https 公开网页链接。";
    case "clip_expired":
      return fallback ?? "剪藏预览已过期，请重新粘贴或再次点击书签剪藏。";
    case "clip_empty":
      return fallback ?? "剪藏内容为空，请先复制网页正文后再粘贴。";
    case "clip_url_only":
      return (
        fallback ?? "检测到只粘贴了网页链接而无正文内容，请复制网页正文后粘贴，或改用「抓取入库」。"
      );
    case "clip_token_not_configured":
      return fallback ?? "尚未生成剪藏令牌，请先生成令牌后再安装脚本。";
    case "clip_token_invalid":
      return fallback ?? "剪藏令牌无效或已停用，请前往「脚本剪藏」重新安装脚本。";
    case "body_too_large":
    case "payload_too_large":
      return fallback ?? "提交内容体积超出限制，请精简选区后重试。";
    case "unsupported_file_type":
      return fallback ?? "不支持该文件格式，当前支持文本/代码、PDF/Office 文档、图片及音视频。";
    case "file_too_large":
      return fallback ?? "文件体积超出限制，无法上传到资料库。";
    case "file_exists":
      return fallback ?? "目标目录已存在同名文件。";
    case "file_not_found":
      return fallback ?? "资料库中未找到该文件。";
    case "folder_not_found":
      return fallback ?? "资料库中未找到该合集目录。";
    case "folder_not_empty":
      return fallback ?? "该合集目录非空，请先移除其中的文档。";
    case "invalid_path":
      return fallback ?? "路径或名称格式无效，请检查后重试。";
    case "hindsight_kb_unavailable":
      return fallback ?? "Hindsight 知识库暂不可用，请确认本机 Hindsight 服务正在运行。";
    case "gh_unavailable":
      return fallback ?? "本机未安装 gh CLI。";
    case "github_unauthenticated":
      return fallback ?? "本机 gh CLI 未登录 GitHub，请先运行 gh auth login。";
    case "github_forbidden":
      return fallback ?? "当前 GitHub 凭证缺少建库权限（repo），请重新登录授权。";
    case "github_repo_exists":
      return fallback ?? "GitHub 账号下已存在同名仓库，请更换仓库名或前往「我的仓库」直接克隆。";
    case "github_timeout":
      return fallback ?? "创建 GitHub 仓库超时，请稍后重试。";
    case "github_created_clone_failed":
      return fallback ?? "GitHub 仓库已创建，但本地克隆失败，可前往「我的仓库」重新克隆。";
    case "destination_exists":
      return fallback ?? "目标目录已存在，请更换路径。";
    case "slack_not_configured":
    case "slack_unauthenticated":
      return fallback ?? "尚未配置 Slack 令牌，请先粘贴 xoxp- User OAuth Token。";
    case "slack_invalid_token":
      return (
        fallback ?? "Slack Token 无效或缺少权限，请确认粘贴的是已安装的 xoxp- User OAuth Token。"
      );
    case "slack_rate_limited":
      return fallback ?? "Slack 接口请求过于频繁，请稍后再试。";
    case "slack_channel_not_found":
      return fallback ?? "未找到该 Slack 频道或私聊，请刷新频道列表。";
    case "slack_api_error":
      return fallback ?? "Slack 接口调用失败，请稍后重试。";
    default:
      return fallback ?? `请求失败（${code}）。`;
  }
}

function readNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function fallbackHttpStatusMessage(status: number): string {
  return status >= 500
    ? `服务暂时不可用（HTTP ${status}），请确认本机服务正常运行后重试。`
    : `请求被拒绝或返回异常（HTTP ${status}），请稍后重试。`;
}

async function parseWorkbenchErrorResponse(response: Response): Promise<WorkbenchApiError> {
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
    throw await parseWorkbenchErrorResponse(response);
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

export async function updateModelServiceConfig(
  environmentId: string,
  config: ModelServiceConfigUpdate,
  signal?: AbortSignal,
): Promise<ModelServiceStatusData> {
  return requestJson<ModelServiceStatusData>("/model-service/config", {
    method: "PUT",
    body: JSON.stringify({
      environmentId,
      ...config,
    }),
    ...(signal ? { signal } : {}),
  });
}

export async function addModelServiceApiKey(
  environmentId: string,
  provider: ModelServiceProvider,
  key: string,
  label?: string,
  signal?: AbortSignal,
): Promise<ModelServiceStatusData> {
  return requestJson<ModelServiceStatusData>("/model-service/keys", {
    method: "POST",
    body: JSON.stringify({
      environmentId,
      ...(provider === "openai" ? { provider } : {}),
      key,
      ...(label !== undefined ? { label } : {}),
    }),
    ...(signal ? { signal } : {}),
  });
}

export async function deleteModelServiceApiKey(
  environmentId: string,
  provider: ModelServiceProvider,
  keyId: string,
  signal?: AbortSignal,
): Promise<ModelServiceStatusData> {
  const params = new URLSearchParams({ environmentId });
  if (provider === "openai") params.set("provider", provider);
  return requestJson<ModelServiceStatusData>(
    `/model-service/keys/${encodeURIComponent(keyId)}?${params.toString()}`,
    {
      method: "DELETE",
      ...(signal ? { signal } : {}),
    },
  );
}

export async function promoteModelServiceApiKey(
  environmentId: string,
  provider: ModelServiceProvider,
  keyId: string,
  signal?: AbortSignal,
): Promise<ModelServiceStatusData> {
  return requestJson<ModelServiceStatusData>(
    `/model-service/keys/${encodeURIComponent(keyId)}/promote`,
    {
      method: "POST",
      body: JSON.stringify({
        environmentId,
        ...(provider === "openai" ? { provider } : {}),
      }),
      ...(signal ? { signal } : {}),
    },
  );
}

export async function testModelServiceApiKey(
  environmentId: string,
  provider: ModelServiceProvider,
  keyId: string,
  signal?: AbortSignal,
): Promise<GeminiKeyTestResponseData> {
  return requestJson<GeminiKeyTestResponseData>(
    `/model-service/keys/${encodeURIComponent(keyId)}/test`,
    {
      method: "POST",
      body: JSON.stringify({
        environmentId,
        ...(provider === "openai" ? { provider } : {}),
      }),
      ...(signal ? { signal } : {}),
    },
  );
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
  readonly errorMessage?: string | null;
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
  queryOrOptions?:
    | string
    | {
        readonly query?: string;
        readonly refresh?: boolean;
        readonly signal?: AbortSignal;
      },
  signalOrOptions?:
    | AbortSignal
    | {
        readonly refresh?: boolean;
        readonly signal?: AbortSignal;
      },
): Promise<JarvisProjectListData> {
  const query = typeof queryOrOptions === "string" ? queryOrOptions : queryOrOptions?.query;
  const secondOptions =
    signalOrOptions !== undefined && !(signalOrOptions instanceof AbortSignal)
      ? signalOrOptions
      : undefined;
  const signal =
    signalOrOptions instanceof AbortSignal
      ? signalOrOptions
      : (secondOptions?.signal ??
        (typeof queryOrOptions === "object" ? queryOrOptions?.signal : undefined));
  const refresh =
    secondOptions?.refresh === true ||
    (typeof queryOrOptions === "object" && queryOrOptions?.refresh === true);

  const params = new URLSearchParams({ environmentId });
  if (query?.trim()) params.set("query", query.trim());
  if (refresh) params.set("refresh", "1");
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
  readonly pinned?: boolean;
  readonly lastSentAt?: number | null;
  readonly preview?: string;
  readonly groupType?: string | null;
  readonly memberCount?: number | null;
  readonly atMe?: boolean;
}

export interface DingTalkMuteResultData {
  readonly ok: boolean;
  readonly conversationId: string;
  readonly muted: boolean;
  readonly errorCode: string | null;
}

export interface DingTalkAtMeSummaryData {
  readonly authenticated: boolean;
  readonly count: number;
  readonly directCount?: number;
  readonly atMeCount?: number;
  readonly conversations: readonly {
    readonly conversationId: string;
    readonly title: string;
    readonly unreadCount: number;
    readonly lastMessageAt: number | null;
    readonly singleChat?: boolean;
  }[];
}

export interface DingTalkDispatchMarkData {
  readonly agentId: string;
  readonly name: string;
  readonly threadId: string;
}

export interface DingTalkMessageCardData {
  readonly kind: "link" | "card" | "chain" | "unsupported";
  readonly label?: string;
  readonly title: string;
  readonly description?: string;
  readonly url?: string;
  readonly host?: string;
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
  readonly card?: DingTalkMessageCardData | null;
  readonly format?: "text" | "markdown";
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

export async function fetchDingTalkRecents(
  environmentId: string,
  options: {
    readonly refresh?: boolean;
    readonly signal?: AbortSignal;
  } = {},
): Promise<{
  available: boolean;
  conversations: readonly DingTalkConversationData[];
  cachedAt: number | null;
  refreshing: boolean;
  pending: boolean;
  errorCode: string | null;
}> {
  const params = new URLSearchParams({
    environmentId,
    ...(options.refresh ? { refresh: "1" } : {}),
  });
  return requestJson(`/dingtalk/recents?${params.toString()}`, {
    method: "GET",
    ...(options.signal ? { signal: options.signal } : {}),
  });
}

export async function setDingTalkConversationMuted(
  environmentId: string,
  input: {
    readonly conversationId: string;
    readonly muted: boolean;
  },
): Promise<DingTalkMuteResultData> {
  return requestJson<DingTalkMuteResultData>("/dingtalk/mute", {
    method: "POST",
    body: JSON.stringify({
      environmentId,
      conversationId: input.conversationId,
      muted: input.muted,
    }),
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

export interface DingTalkMarkReadResultData {
  readonly ok: boolean;
  readonly conversationId: string;
  readonly messageId: string | null;
  readonly mode: "mark-read" | "clear-red-point";
  readonly deduplicated: boolean;
  readonly unreadCount: number;
  readonly viewedAt: number;
  readonly errorCode: string | null;
}

export async function markDingTalkRead(
  environmentId: string,
  input: {
    readonly conversationId: string;
    readonly messageId?: string | null;
    readonly lastMessageAt?: number | null;
    readonly force?: boolean;
  },
): Promise<DingTalkMarkReadResultData> {
  return requestJson<DingTalkMarkReadResultData>("/dingtalk/mark-read", {
    method: "POST",
    body: JSON.stringify({
      environmentId,
      conversationId: input.conversationId,
      ...(input.messageId ? { messageId: input.messageId } : {}),
      ...(input.lastMessageAt !== undefined && input.lastMessageAt !== null
        ? { lastMessageAt: input.lastMessageAt }
        : {}),
      ...(input.force === true ? { force: true } : {}),
    }),
  });
}

export interface DingTalkMarkAllReadResultData {
  readonly ok: boolean;
  readonly clearedCount: number;
  readonly errorCode: string | null;
}

export async function markAllDingTalkRead(
  environmentId: string,
): Promise<DingTalkMarkAllReadResultData> {
  return requestJson<DingTalkMarkAllReadResultData>("/dingtalk/mark-all-read", {
    method: "POST",
    body: JSON.stringify({ environmentId }),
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

export interface DingTalkUploadedAttachmentData {
  readonly uploadId: string;
  readonly kind: "image" | "file";
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
}

export interface DingTalkSendFailedItemData {
  readonly kind: "text" | "image" | "file";
  readonly uploadId?: string;
  readonly name?: string;
  readonly errorCode: string;
}

export interface DingTalkSendResultData {
  readonly ok: boolean;
  readonly openTaskId: string | null;
  readonly errorCode: string | null;
  readonly textSent?: boolean;
  readonly sentImageUploadIds?: readonly string[];
  readonly sentFileUploadIds?: readonly string[];
  readonly failedItems?: readonly DingTalkSendFailedItemData[];
}

export async function uploadDingTalkAttachment(
  environmentId: string,
  input: {
    readonly conversationId: string;
    readonly kind: "image" | "file";
    readonly file: Blob;
    readonly fileName?: string;
    readonly mimeType?: string;
  },
  signal?: AbortSignal,
): Promise<DingTalkUploadedAttachmentData> {
  const params = new URLSearchParams({
    environmentId,
    conversationId: input.conversationId,
    kind: input.kind,
  });
  const rawName = input.fileName ?? (input.file instanceof File ? input.file.name : "");
  const rawMime = (input.mimeType ?? input.file.type ?? "").replace(/[^\x20-\x7e]/gu, "").trim();
  const headers: Record<string, string> = {
    accept: "application/json",
    "content-type": "application/octet-stream",
  };
  if (rawName) {
    headers["x-workbench-filename"] = encodeURIComponent(rawName);
  }
  if (rawMime) {
    headers["x-workbench-mime"] = rawMime;
  }
  let response: Response;
  try {
    response = await fetch(`${WORKBENCH_BASE}/dingtalk/upload?${params.toString()}`, {
      method: "POST",
      credentials: "include",
      headers,
      body: input.file,
      ...(signal ? { signal } : {}),
    });
  } catch {
    throw new WorkbenchApiError(
      "workbench_unreachable",
      describeWorkbenchError("workbench_unreachable"),
      0,
    );
  }
  if (!response.ok) {
    throw await parseWorkbenchErrorResponse(response);
  }
  try {
    return (await response.json()) as DingTalkUploadedAttachmentData;
  } catch {
    throw new WorkbenchApiError(
      "invalid_response",
      "服务返回了非预期格式的数据，请刷新后重试。",
      response.status,
    );
  }
}

export async function deleteDingTalkAttachment(
  environmentId: string,
  conversationId: string,
  uploadId: string,
): Promise<void> {
  const params = new URLSearchParams({ environmentId, conversationId, uploadId });
  await requestJson(`/dingtalk/upload?${params.toString()}`, {
    method: "DELETE",
  });
}

export async function sendDingTalkMessage(
  environmentId: string,
  input: {
    readonly conversationId: string;
    readonly text: string;
    readonly mentions?: readonly DingTalkMemberData[];
    readonly atAll?: boolean;
    readonly imageUploadIds?: readonly string[];
    readonly fileUploadIds?: readonly string[];
  },
): Promise<DingTalkSendResultData> {
  return requestJson<DingTalkSendResultData>("/dingtalk/send", {
    method: "POST",
    body: JSON.stringify({
      environmentId,
      conversationId: input.conversationId,
      text: input.text,
      mentions: input.mentions ?? [],
      atAll: input.atAll === true,
      ...(input.imageUploadIds && input.imageUploadIds.length > 0
        ? { imageUploadIds: input.imageUploadIds }
        : {}),
      ...(input.fileUploadIds && input.fileUploadIds.length > 0
        ? { fileUploadIds: input.fileUploadIds }
        : {}),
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

export async function fetchDingTalkAtMeSummary(input: {
  readonly environmentId: string;
  readonly reconcile?: boolean;
  readonly signal?: AbortSignal;
}): Promise<DingTalkAtMeSummaryData> {
  const params = new URLSearchParams({
    environmentId: input.environmentId,
    ...(input.reconcile ? { reconcile: "1" } : {}),
  });
  return requestJson<DingTalkAtMeSummaryData>(`/dingtalk/at-me-summary?${params.toString()}`, {
    method: "GET",
    ...(input.signal ? { signal: input.signal } : {}),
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
    readonly includeLinkContent?: boolean;
  } = {},
): Promise<{ items: readonly PreparedDispatchItemData[] }> {
  return requestJson("/dingtalk/dispatch/prepare", {
    method: "POST",
    body: JSON.stringify({
      environmentId,
      conversationId,
      messageId,
      ...(options.includeLinkContent === true ? { includeLinkContent: true } : {}),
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

export interface WebpageScrapeData {
  readonly url: string;
  readonly finalUrl: string;
  readonly host: string;
  readonly title: string;
  readonly description: string | null;
  readonly markdown: string;
  readonly engine: string | null;
  readonly truncated: boolean;
  readonly fetchedAt: number;
  readonly cached: boolean;
}

export async function scrapeWorkbenchWebpage(
  environmentId: string,
  url: string,
  options: {
    readonly refresh?: boolean;
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
  } = {},
): Promise<{ readonly webpage: WebpageScrapeData }> {
  return requestJson("/webpage/scrape", {
    method: "POST",
    body: JSON.stringify({
      environmentId,
      url,
      ...(options.refresh === true ? { refresh: true } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    }),
    ...(options.signal ? { signal: options.signal } : {}),
  });
}

export interface WorkbenchMentionExpandItem {
  readonly sourceId: "dingtalk" | "jarvis" | "memory" | "library" | "slack";
  readonly itemId: string;
  readonly label?: string;
}

export interface ExpandedMentionBlockData {
  readonly sourceId: "dingtalk" | "jarvis" | "memory" | "library" | "slack";
  readonly delivery?: "inline" | "attachment";
  readonly filename: string;
  readonly text: string;
  readonly title?: string;
  readonly url?: string;
  readonly host?: string;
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

export type HindsightFactType = "world" | "experience" | "observation";
export type HindsightBudget = "low" | "mid" | "high";
export type HindsightTagsMatch = "any" | "all" | "any_strict" | "all_strict" | "exact";

export interface HindsightBankInfoData {
  readonly bankId: string;
  readonly name: string | null;
  readonly factCount: number;
  readonly lastWriteAt: string | null;
  readonly updatedAt: string | null;
}

export interface HindsightBanksResponseData {
  readonly banks: readonly HindsightBankInfoData[];
  readonly suggestedBankId: string | null;
}

export interface HindsightAggregatedTagItemData {
  readonly tag: string;
  readonly memoryCount: number;
  readonly mentalModelCount: number;
  readonly count: number;
}

export interface HindsightMentalModelSummaryData {
  readonly id: string;
  readonly name: string;
  readonly isPage: boolean;
  readonly tags: readonly string[];
  readonly maxTokens: number | null;
  readonly lastRefreshedAt: string | null;
}

export interface HindsightBankOptionsResponseData {
  readonly bankId: string;
  readonly tags: readonly HindsightAggregatedTagItemData[];
  readonly mentalModels: readonly HindsightMentalModelSummaryData[];
}

export interface HindsightReflectMemoryItemData {
  readonly id: string;
  readonly bankId: string;
  readonly type: string;
  readonly text: string;
  readonly context: string | null;
  readonly tags: readonly string[];
  readonly occurredStart: string | null;
  readonly occurredEnd: string | null;
  readonly mentionedAt: string | null;
  readonly documentId: string | null;
  readonly chunkId: string | null;
}

export interface HindsightReflectMentalModelItemData {
  readonly id: string;
  readonly bankId: string;
  readonly name: string;
  readonly text: string;
  readonly context: string | null;
}

export interface HindsightReflectDirectiveItemData {
  readonly id: string;
  readonly name: string;
  readonly content: string;
}

export interface HindsightTokenUsageData {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly cachedTokens: number;
  readonly thoughtsTokens: number;
}

export interface HindsightReflectTraceSummaryData {
  readonly toolCallsCount: number;
  readonly toolCallsDurationMs: number;
  readonly llmCallsCount: number;
  readonly llmCallsDurationMs: number;
}

export interface HindsightReflectChangedFileData {
  readonly path: string;
  readonly kind?: string;
  readonly additions?: number;
  readonly deletions?: number;
}

export interface HindsightReflectTurnContextData {
  readonly contextLabel?: string;
  readonly userPrompt?: string;
  readonly userFollowUps?: readonly string[];
  readonly assistantAnswer?: string;
  readonly changedFiles?: readonly HindsightReflectChangedFileData[];
  readonly interrupted?: boolean;
  readonly incomplete?: boolean;
}

export interface HindsightReflectRequestData {
  readonly bankId: string;
  readonly query: string;
  readonly budget?: HindsightBudget;
  readonly factTypes?: readonly HindsightFactType[];
  readonly maxTokens?: number;
  readonly includeFacts?: boolean;
  readonly includeToolCalls?: boolean;
  readonly tags?: readonly string[];
  readonly tagsMatch?: HindsightTagsMatch;
  readonly excludeMentalModels?: boolean;
  readonly excludeMentalModelIds?: readonly string[];
  readonly responseSchema?: Readonly<Record<string, unknown>> | null;
  readonly turnContext?: HindsightReflectTurnContextData;
}

export interface HindsightReflectResponseData {
  readonly reflectId: string;
  readonly bankId: string;
  readonly query: string;
  readonly contextLabel?: string | null;
  readonly text: string;
  readonly basedOn: {
    readonly memories: readonly HindsightReflectMemoryItemData[];
    readonly mentalModels: readonly HindsightReflectMentalModelItemData[];
    readonly directives: readonly HindsightReflectDirectiveItemData[];
  };
  readonly usage: HindsightTokenUsageData | null;
  readonly trace: HindsightReflectTraceSummaryData | null;
  readonly structuredOutput?: unknown | null;
}

export interface MemoryPageDetailResponseData {
  readonly bankId: string;
  readonly pageId: string;
  readonly name: string;
  readonly body: string;
  readonly markdown: string;
  readonly description: string | null;
  readonly tags: readonly string[];
  readonly updatedAt: string | null;
}

export type HindsightSelectedItemKindData = "reflect" | "memory" | "page";

export interface HindsightSelectedItemRefData {
  readonly kind: HindsightSelectedItemKindData;
  readonly bankId: string;
  readonly id: string;
}

export async function fetchMemoryBanks(
  environmentId: string,
  options: { readonly projectCwd?: string | null } = {},
  signal?: AbortSignal,
): Promise<HindsightBanksResponseData> {
  const params = new URLSearchParams({ environmentId });
  if (options.projectCwd) params.set("projectCwd", options.projectCwd);
  return requestJson(`/memory/banks?${params.toString()}`, {
    method: "GET",
    ...(signal ? { signal } : {}),
  });
}

export async function fetchMemoryBankOptions(
  environmentId: string,
  bankId: string,
  signal?: AbortSignal,
): Promise<HindsightBankOptionsResponseData> {
  const params = new URLSearchParams({ environmentId, bankId });
  return requestJson(`/memory/bank-options?${params.toString()}`, {
    method: "GET",
    ...(signal ? { signal } : {}),
  });
}

export async function fetchMemoryPageDetail(
  environmentId: string,
  bankId: string,
  pageId: string,
  signal?: AbortSignal,
): Promise<MemoryPageDetailResponseData> {
  const params = new URLSearchParams({ environmentId, bankId, pageId });
  return requestJson(`/memory/page?${params.toString()}`, {
    method: "GET",
    ...(signal ? { signal } : {}),
  });
}

export async function reflectHindsightMemories(
  environmentId: string,
  input: HindsightReflectRequestData,
  signal?: AbortSignal,
): Promise<HindsightReflectResponseData> {
  return requestJson("/memory/reflect", {
    method: "POST",
    body: JSON.stringify({
      environmentId,
      bankId: input.bankId,
      query: input.query,
      ...(input.budget ? { budget: input.budget } : {}),
      ...(input.factTypes ? { factTypes: [...input.factTypes] } : {}),
      ...(input.maxTokens !== undefined ? { maxTokens: input.maxTokens } : {}),
      ...(input.includeFacts !== undefined ? { includeFacts: input.includeFacts } : {}),
      ...(input.includeToolCalls !== undefined ? { includeToolCalls: input.includeToolCalls } : {}),
      ...(input.tags && input.tags.length > 0 ? { tags: [...input.tags] } : {}),
      ...(input.tagsMatch !== undefined ? { tagsMatch: input.tagsMatch } : {}),
      ...(input.excludeMentalModels !== undefined
        ? { excludeMentalModels: input.excludeMentalModels }
        : {}),
      ...(input.excludeMentalModelIds && input.excludeMentalModelIds.length > 0
        ? { excludeMentalModelIds: [...input.excludeMentalModelIds] }
        : {}),
      ...(input.responseSchema ? { responseSchema: input.responseSchema } : {}),
      ...(input.turnContext ? { turnContext: input.turnContext } : {}),
    }),
    ...(signal ? { signal } : {}),
  });
}

export interface PredictPromptCompletionInput {
  readonly environmentId: string;
  readonly prefix: string;
  readonly suffix?: string;
  readonly threadId?: string | null;
  readonly projectId?: string | null;
  readonly freshSession?: boolean;
  readonly manual?: boolean;
}

export interface PromptPredictData {
  readonly completion: string;
  readonly replaceChars?: number;
  readonly cached: boolean;
  readonly model: string | null;
  readonly degraded?: "missing_key" | "rate_limited" | "timeout" | "provider_failed";
}

export async function predictPromptCompletion(
  input: PredictPromptCompletionInput,
  signal?: AbortSignal,
): Promise<PromptPredictData> {
  const response = await requestJson<{ readonly ok: true; readonly data: PromptPredictData }>(
    "/prompt-history/predict",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
      ...(signal ? { signal } : {}),
    },
  );
  return response.data;
}

export function reportPromptAutocompleteFeedback(input: {
  readonly environmentId: string;
  readonly event: "shown" | "accepted_full" | "accepted_chunk" | "dismissed" | "client_timeout";
  readonly latencyMs?: number;
}): void {
  void requestJson<{ readonly ok: true }>("/prompt-history/feedback", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  }).catch(() => undefined);
}

export type LibraryMediaType = "text" | "document" | "image" | "audio" | "video";

export interface LibraryStatusData {
  readonly engine: "hindsight_kb";
  readonly bankId: string;
  readonly available: boolean;
  readonly errorCode: string | null;
  readonly errorMessage: string | null;
  readonly libraryDir: string;
  readonly index: {
    readonly state: "empty" | "ready" | "indexing" | "stale" | "error" | "unavailable";
    readonly indexedFiles: number;
    readonly pendingFiles: number;
    readonly failedFiles: number;
    readonly totalFiles: number;
    readonly documentsByMediaType: Readonly<Partial<Record<LibraryMediaType, number>>>;
    readonly lastIndexedAt: number | null;
    readonly lastError: string | null;
  };
  readonly activeCrawlJobs: number;
}

export interface LibraryFolderEntry {
  readonly path: string;
  readonly name: string;
  readonly parentPath: string;
  readonly fileCount: number;
  readonly updatedAt: number;
}

export type LibraryArchifyKind = "diagram" | "explainer";
export type LibraryArchifyBlueprintStatus = "fresh" | "stale" | "missing";

export interface LibraryArchifyMetadata {
  readonly isArchify: true;
  readonly kind: LibraryArchifyKind;
  readonly hasBlueprint: boolean;
  readonly blueprintStatus?: LibraryArchifyBlueprintStatus;
}

export interface LibraryFileEntry {
  readonly path: string;
  readonly name: string;
  readonly folder: string;
  readonly extension: string;
  readonly mediaType: LibraryMediaType;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly updatedAt: number;
  readonly archify?: LibraryArchifyMetadata;
}

export interface LibraryTreeResponse {
  readonly folders: readonly LibraryFolderEntry[];
  readonly files: readonly LibraryFileEntry[];
  readonly totalFiles: number;
  readonly totalSizeBytes: number;
}

export interface LibraryFileContentResponse {
  readonly file: LibraryFileEntry;
  readonly previewableAsText: boolean;
  readonly mediaType: LibraryMediaType;
  readonly mimeType: string;
  readonly content: string;
  readonly truncated: boolean;
  readonly totalChars: number;
  readonly totalLines: number;
}

export interface LibrarySearchHitData {
  readonly id: string;
  readonly path: string;
  readonly fileName: string;
  readonly folder: string;
  readonly rank: number;
  readonly score: number | null;
  readonly mediaType: LibraryMediaType;
  readonly mimeType: string;
  readonly documentId: string;
  readonly passageIndex: number;
  readonly page: number | null;
  readonly startMs: number | null;
  readonly endMs: number | null;
  readonly hasPassageMedia: boolean;
  readonly kind: string;
  readonly heading: string | null;
  readonly scope: string | null;
  readonly startLine: number;
  readonly endLine: number;
  readonly snippet: string;
  readonly mentionItemId?: string;
}

export type LibraryIndexState =
  | "empty"
  | "not_indexed"
  | "indexing"
  | "ready"
  | "stale"
  | "error"
  | "unavailable";

export type LibrarySearchBudget = "low" | "mid" | "high";

export interface LibrarySearchResponse {
  readonly query: string;
  readonly budget?: LibrarySearchBudget;
  readonly mediaTypes: readonly LibraryMediaType[];
  readonly durationMs: number;
  readonly hits: readonly LibrarySearchHitData[];
  readonly indexState?: LibraryIndexState;
  readonly notice?: string;
}

export type LibraryCrawlBrowserMode = "auto" | "never" | "always";

export interface LibraryCrawlJobData {
  readonly jobId: string;
  readonly url: string;
  readonly host: string;
  readonly mode: "scrape" | "crawl";
  readonly folder: string;
  readonly limit: number;
  readonly maxDepth: number;
  readonly browser: LibraryCrawlBrowserMode;
  readonly entireDomain: boolean;
  readonly includePaths: readonly string[];
  readonly excludePaths: readonly string[];
  readonly concurrency: number | null;
  readonly ignoreRobots: boolean;
  readonly state: "running" | "indexing" | "done" | "error" | "cancelled";
  readonly savedFiles: number;
  readonly startedAt: number;
  readonly finishedAt: number | null;
  readonly error: string | null;
}

export interface LibraryHistoricalAttachmentData {
  readonly attachmentId: string;
  readonly fileName: string;
  readonly extension: string;
  readonly mediaType: LibraryMediaType;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly threadTitle: string;
  readonly createdAt: number;
}

export interface LibraryImportAttachmentsResponse {
  readonly ok: true;
  readonly imported: readonly LibraryFileEntry[];
  readonly skipped: readonly { readonly attachmentId: string; readonly reason: string }[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parentFolderOf(relPath: string): string {
  const idx = relPath.lastIndexOf("/");
  return idx === -1 ? "" : relPath.slice(0, idx);
}

function baseNameOf(relPath: string): string {
  const idx = relPath.lastIndexOf("/");
  return idx === -1 ? relPath : relPath.slice(idx + 1);
}

function safeHostOf(rawUrl: string): string {
  try {
    return new URL(rawUrl).host;
  } catch {
    return "";
  }
}

const VALID_LIBRARY_MEDIA_TYPES: ReadonlySet<string> = new Set<LibraryMediaType>([
  "text",
  "document",
  "image",
  "audio",
  "video",
]);

function inferMediaTypeFromExt(extOrName: string): LibraryMediaType {
  const lower = extOrName.trim().toLowerCase();
  const dot = lower.lastIndexOf(".");
  const ext = dot >= 0 ? lower.slice(dot) : lower;
  if (
    ext === ".pdf" ||
    ext === ".doc" ||
    ext === ".docx" ||
    ext === ".ppt" ||
    ext === ".pptx" ||
    ext === ".xls" ||
    ext === ".xlsx" ||
    ext === ".odt" ||
    ext === ".epub"
  ) {
    return "document";
  }
  if (ext === ".png" || ext === ".jpg" || ext === ".jpeg" || ext === ".webp" || ext === ".gif") {
    return "image";
  }
  if (
    ext === ".mp3" ||
    ext === ".wav" ||
    ext === ".m4a" ||
    ext === ".ogg" ||
    ext === ".flac" ||
    ext === ".aac"
  ) {
    return "audio";
  }
  if (ext === ".mp4" || ext === ".mov" || ext === ".webm" || ext === ".mkv") {
    return "video";
  }
  return "text";
}

function normalizeLibraryMediaType(raw: unknown, fallbackExtOrName = ""): LibraryMediaType {
  if (typeof raw === "string" && VALID_LIBRARY_MEDIA_TYPES.has(raw)) {
    return raw as LibraryMediaType;
  }
  return inferMediaTypeFromExt(fallbackExtOrName);
}

function normalizeDocumentsByMediaType(
  raw: unknown,
): Readonly<Partial<Record<LibraryMediaType, number>>> {
  const out: Partial<Record<LibraryMediaType, number>> = {};
  if (!isRecord(raw)) return out;
  for (const [key, value] of Object.entries(raw)) {
    if (VALID_LIBRARY_MEDIA_TYPES.has(key) && typeof value === "number" && Number.isFinite(value)) {
      out[key as LibraryMediaType] = Math.max(0, Math.round(value));
    }
  }
  return out;
}

function normalizeLibraryIndexState(rawState: unknown): LibraryStatusData["index"]["state"] {
  switch (rawState) {
    case "ready":
    case "indexing":
    case "stale":
    case "error":
    case "unavailable":
    case "empty":
      return rawState;
    case "not_indexed":
      return "stale";
    default:
      return "empty";
  }
}

function normalizeLibraryIndex(rawIndex: unknown): LibraryStatusData["index"] {
  const index = isRecord(rawIndex) ? rawIndex : {};
  return {
    state: normalizeLibraryIndexState(index.state),
    indexedFiles: typeof index.indexedFiles === "number" ? index.indexedFiles : 0,
    pendingFiles: typeof index.pendingFiles === "number" ? index.pendingFiles : 0,
    failedFiles: typeof index.failedFiles === "number" ? index.failedFiles : 0,
    totalFiles: typeof index.totalFiles === "number" ? index.totalFiles : 0,
    documentsByMediaType: normalizeDocumentsByMediaType(index.documentsByMediaType),
    lastIndexedAt: typeof index.lastIndexedAt === "number" ? index.lastIndexedAt : null,
    lastError: typeof index.lastError === "string" ? index.lastError : null,
  };
}

function normalizeLibraryStatus(raw: unknown): LibraryStatusData {
  if (!isRecord(raw)) {
    throw new WorkbenchApiError(
      "invalid_response",
      "服务返回了非预期格式的数据，请刷新后重试。",
      200,
    );
  }
  const storage = isRecord(raw.storage) ? raw.storage : {};
  const available = Boolean(raw.available);
  return {
    engine: "hindsight_kb",
    bankId: typeof raw.bankId === "string" && raw.bankId ? raw.bankId : "workbench-library",
    available,
    errorCode:
      typeof raw.errorCode === "string"
        ? raw.errorCode
        : available
          ? null
          : "hindsight_kb_unavailable",
    errorMessage: typeof raw.errorMessage === "string" ? raw.errorMessage : null,
    libraryDir:
      typeof raw.libraryDir === "string"
        ? raw.libraryDir
        : typeof storage.rootDir === "string"
          ? storage.rootDir
          : "",
    index: normalizeLibraryIndex(raw.index),
    activeCrawlJobs: typeof raw.activeCrawlJobs === "number" ? raw.activeCrawlJobs : 0,
  };
}

function normalizeLibraryFolderEntry(raw: unknown): LibraryFolderEntry {
  const rec = isRecord(raw) ? raw : {};
  const path = typeof rec.path === "string" ? rec.path : "";
  return {
    path,
    name: typeof rec.name === "string" && rec.name ? rec.name : baseNameOf(path),
    parentPath: typeof rec.parentPath === "string" ? rec.parentPath : parentFolderOf(path),
    fileCount: typeof rec.fileCount === "number" ? rec.fileCount : 0,
    updatedAt:
      typeof rec.updatedAt === "number"
        ? rec.updatedAt
        : typeof rec.mtimeMs === "number"
          ? rec.mtimeMs
          : 0,
  };
}

function normalizeLibraryArchifyMetadata(raw: unknown): LibraryArchifyMetadata | undefined {
  if (!isRecord(raw) || raw.isArchify !== true) return undefined;
  const kind: LibraryArchifyKind = raw.kind === "explainer" ? "explainer" : "diagram";
  const hasBlueprint = raw.hasBlueprint === true;
  const blueprintStatus: LibraryArchifyBlueprintStatus | undefined =
    raw.blueprintStatus === "fresh" ||
    raw.blueprintStatus === "stale" ||
    raw.blueprintStatus === "missing"
      ? raw.blueprintStatus
      : undefined;
  return {
    isArchify: true,
    kind,
    hasBlueprint,
    ...(blueprintStatus !== undefined ? { blueprintStatus } : {}),
  };
}

function normalizeLibraryFileEntry(raw: unknown): LibraryFileEntry {
  const rec = isRecord(raw) ? raw : {};
  const path = typeof rec.path === "string" ? rec.path : "";
  const name = typeof rec.name === "string" && rec.name ? rec.name : baseNameOf(path);
  const extension =
    typeof rec.extension === "string" ? rec.extension : typeof rec.ext === "string" ? rec.ext : "";
  const mediaType = normalizeLibraryMediaType(rec.mediaType, extension || name);
  const mimeType =
    typeof rec.mimeType === "string" && rec.mimeType
      ? rec.mimeType
      : mediaType === "text"
        ? "text/plain; charset=utf-8"
        : "application/octet-stream";
  const archify = normalizeLibraryArchifyMetadata(rec.archify);
  return {
    path,
    name,
    folder:
      typeof rec.folder === "string"
        ? rec.folder
        : typeof rec.parentPath === "string"
          ? rec.parentPath
          : parentFolderOf(path),
    extension,
    mediaType,
    mimeType,
    sizeBytes: typeof rec.sizeBytes === "number" ? rec.sizeBytes : 0,
    updatedAt:
      typeof rec.updatedAt === "number"
        ? rec.updatedAt
        : typeof rec.mtimeMs === "number"
          ? rec.mtimeMs
          : 0,
    ...(archify !== undefined ? { archify } : {}),
  };
}

function normalizeLibraryCrawlJob(raw: unknown): LibraryCrawlJobData {
  const rec = isRecord(raw) ? raw : {};
  const url = typeof rec.url === "string" ? rec.url : "";
  const rawState = typeof rec.state === "string" ? rec.state : rec.status;
  let state: LibraryCrawlJobData["state"];
  switch (rawState) {
    case "running":
    case "indexing":
    case "done":
    case "error":
    case "cancelled":
      state = rawState;
      break;
    case "completed":
      state = "done";
      break;
    case "failed":
      state = "error";
      break;
    default:
      state = "running";
  }
  const savedFiles =
    typeof rec.savedFiles === "number"
      ? rec.savedFiles
      : typeof rec.savedCount === "number"
        ? rec.savedCount
        : Array.isArray(rec.savedFiles)
          ? rec.savedFiles.length
          : 0;
  const browser: LibraryCrawlBrowserMode =
    rec.browser === "never" || rec.browser === "always" ? rec.browser : "auto";
  const entireDomain = rec.entireDomain === true;
  const includePaths = Array.isArray(rec.includePaths)
    ? rec.includePaths.filter((item): item is string => typeof item === "string" && item.length > 0)
    : [];
  const excludePaths = Array.isArray(rec.excludePaths)
    ? rec.excludePaths.filter((item): item is string => typeof item === "string" && item.length > 0)
    : [];
  const concurrency =
    typeof rec.concurrency === "number" && Number.isInteger(rec.concurrency)
      ? rec.concurrency
      : null;
  const ignoreRobots = rec.ignoreRobots === true;
  return {
    jobId: typeof rec.jobId === "string" ? rec.jobId : "",
    url,
    host: typeof rec.host === "string" && rec.host ? rec.host : safeHostOf(url),
    mode: rec.mode === "crawl" ? "crawl" : "scrape",
    folder: typeof rec.folder === "string" ? rec.folder : "",
    limit: typeof rec.limit === "number" ? rec.limit : 50,
    maxDepth: typeof rec.maxDepth === "number" ? rec.maxDepth : 2,
    browser,
    entireDomain,
    includePaths,
    excludePaths,
    concurrency,
    ignoreRobots,
    state,
    savedFiles,
    startedAt: typeof rec.startedAt === "number" ? rec.startedAt : 0,
    finishedAt: typeof rec.finishedAt === "number" ? rec.finishedAt : null,
    error: typeof rec.error === "string" ? rec.error : null,
  };
}

function parseOptionalLibraryIndexState(rawState: unknown): LibraryIndexState | undefined {
  switch (rawState) {
    case "empty":
    case "not_indexed":
    case "indexing":
    case "ready":
    case "stale":
    case "error":
    case "unavailable":
      return rawState;
    default:
      return undefined;
  }
}

function normalizeLibrarySearchResponse(raw: unknown): LibrarySearchResponse {
  const rec = isRecord(raw) ? raw : {};
  const rawHits = Array.isArray(rec.hits) ? rec.hits : [];
  const hits: LibrarySearchHitData[] = rawHits.map((entry, idx) => {
    const h = isRecord(entry) ? entry : {};
    const path = typeof h.path === "string" ? h.path : "";
    const fileName = typeof h.fileName === "string" && h.fileName ? h.fileName : baseNameOf(path);
    const rank = typeof h.rank === "number" ? h.rank : idx + 1;
    const startLine = typeof h.startLine === "number" ? h.startLine : 1;
    const endLine = typeof h.endLine === "number" ? h.endLine : startLine;
    const mediaType = normalizeLibraryMediaType(h.mediaType, fileName || path);
    const mimeType =
      typeof h.mimeType === "string" && h.mimeType
        ? h.mimeType
        : mediaType === "text"
          ? "text/plain; charset=utf-8"
          : "application/octet-stream";
    const documentId = typeof h.documentId === "string" ? h.documentId : "";
    const passageIndex =
      typeof h.passageIndex === "number" && Number.isFinite(h.passageIndex)
        ? Math.max(0, Math.round(h.passageIndex))
        : 0;
    const page =
      typeof h.page === "number" && Number.isFinite(h.page) && h.page >= 1
        ? Math.round(h.page)
        : null;
    const startMs =
      typeof h.startMs === "number" && Number.isFinite(h.startMs) && h.startMs >= 0
        ? Math.round(h.startMs)
        : null;
    const endMs =
      typeof h.endMs === "number" && Number.isFinite(h.endMs) && h.endMs >= 0
        ? Math.round(h.endMs)
        : null;
    const mentionItemId = readNonEmptyString(h.mentionItemId);
    return {
      id:
        typeof h.id === "string" && h.id
          ? h.id
          : `${documentId || path}:${String(passageIndex)}:${String(rank)}`,
      path,
      fileName,
      folder: typeof h.folder === "string" ? h.folder : parentFolderOf(path),
      rank,
      score: typeof h.score === "number" && Number.isFinite(h.score) ? h.score : null,
      mediaType,
      mimeType,
      documentId,
      passageIndex,
      page,
      startMs,
      endMs,
      hasPassageMedia: h.hasPassageMedia === true,
      kind: typeof h.kind === "string" ? h.kind : mediaType,
      heading: typeof h.heading === "string" ? h.heading : null,
      scope: typeof h.scope === "string" ? h.scope : null,
      startLine,
      endLine,
      snippet: typeof h.snippet === "string" ? h.snippet : "",
      ...(mentionItemId !== undefined ? { mentionItemId } : {}),
    };
  });
  const mediaTypes = Array.isArray(rec.mediaTypes)
    ? rec.mediaTypes.filter(
        (item): item is LibraryMediaType =>
          typeof item === "string" && VALID_LIBRARY_MEDIA_TYPES.has(item),
      )
    : [];
  const indexState = parseOptionalLibraryIndexState(rec.indexState);
  const notice = readNonEmptyString(rec.notice);
  const budget: LibrarySearchBudget | undefined =
    rec.budget === "low" || rec.budget === "mid" || rec.budget === "high" ? rec.budget : undefined;
  return {
    query: typeof rec.query === "string" ? rec.query : "",
    ...(budget !== undefined ? { budget } : {}),
    mediaTypes,
    durationMs: typeof rec.durationMs === "number" ? rec.durationMs : 0,
    hits,
    ...(indexState !== undefined ? { indexState } : {}),
    ...(notice !== undefined ? { notice } : {}),
  };
}

export async function fetchLibraryStatus(
  environmentId: string,
  signal?: AbortSignal,
): Promise<LibraryStatusData> {
  const params = new URLSearchParams({ environmentId });
  const raw = await requestJson<unknown>(`/library/status?${params.toString()}`, {
    method: "GET",
    ...(signal ? { signal } : {}),
  });
  return normalizeLibraryStatus(raw);
}

export async function fetchLibraryTree(
  environmentId: string,
  options: { readonly folder?: string; readonly signal?: AbortSignal } = {},
): Promise<LibraryTreeResponse> {
  const params = new URLSearchParams({ environmentId });
  if (options.folder) params.set("folder", options.folder);
  const raw = await requestJson<unknown>(`/library/tree?${params.toString()}`, {
    method: "GET",
    ...(options.signal ? { signal: options.signal } : {}),
  });
  const rec = isRecord(raw) ? raw : {};
  const folderMap = new Map<string, LibraryFolderEntry>();
  const fileMap = new Map<string, LibraryFileEntry>();

  const addTreePayload = (payload: Record<string, unknown>) => {
    if (Array.isArray(payload.folders)) {
      for (const entry of payload.folders) {
        const normalized = normalizeLibraryFolderEntry(entry);
        if (normalized.path) folderMap.set(normalized.path, normalized);
      }
    }
    if (Array.isArray(payload.files)) {
      for (const entry of payload.files) {
        const normalized = normalizeLibraryFileEntry(entry);
        if (normalized.path) fileMap.set(normalized.path, normalized);
      }
    }
  };

  addTreePayload(rec);

  // Real Sidecar listTree returns direct children plus `allFolders`. When browsing the
  // full library tree (no `folder` filter), expand subfolders so all files and nested
  // collection counts are available in one call.
  if (!options.folder && Array.isArray(rec.allFolders) && rec.allFolders.length > 0) {
    const allFolders = rec.allFolders
      .filter((entry): entry is string => typeof entry === "string" && entry.length > 0)
      .slice(0, 60);
    for (const folderPath of allFolders) {
      if (!folderMap.has(folderPath)) {
        folderMap.set(folderPath, normalizeLibraryFolderEntry({ path: folderPath }));
      }
    }
    const subResults = await Promise.all(
      allFolders.map(async (folderPath) => {
        const subParams = new URLSearchParams({ environmentId, folder: folderPath });
        try {
          const subRaw = await requestJson<unknown>(`/library/tree?${subParams.toString()}`, {
            method: "GET",
            ...(options.signal ? { signal: options.signal } : {}),
          });
          return isRecord(subRaw) ? subRaw : null;
        } catch {
          return null;
        }
      }),
    );
    for (const sub of subResults) {
      if (sub) addTreePayload(sub);
    }
  }

  const files = [...fileMap.values()];
  const folders = [...folderMap.values()];
  const totalFiles = typeof rec.totalFiles === "number" ? rec.totalFiles : files.length;
  const totalSizeBytes =
    typeof rec.totalSizeBytes === "number"
      ? rec.totalSizeBytes
      : typeof rec.totalBytes === "number"
        ? rec.totalBytes
        : files.reduce((sum, file) => sum + file.sizeBytes, 0);

  return { folders, files, totalFiles, totalSizeBytes };
}

export async function createLibraryFolder(
  environmentId: string,
  path: string,
  signal?: AbortSignal,
): Promise<{ readonly ok: true; readonly folder: LibraryFolderEntry }> {
  const raw = await requestJson<{ readonly ok: true; readonly folder: unknown }>(
    "/library/folders",
    {
      method: "POST",
      body: JSON.stringify({ environmentId, path }),
      ...(signal ? { signal } : {}),
    },
  );
  return { ok: true, folder: normalizeLibraryFolderEntry(raw.folder) };
}

export async function deleteLibraryFolder(
  environmentId: string,
  path: string,
  signal?: AbortSignal,
): Promise<{ readonly ok: true; readonly deletedPath: string }> {
  const params = new URLSearchParams({ environmentId, path });
  const raw = await requestJson<Record<string, unknown>>(`/library/folders?${params.toString()}`, {
    method: "DELETE",
    ...(signal ? { signal } : {}),
  });
  const deletedPath =
    typeof raw.deletedPath === "string"
      ? raw.deletedPath
      : typeof raw.path === "string"
        ? raw.path
        : path;
  return { ok: true, deletedPath };
}

export async function uploadLibraryFile(
  environmentId: string,
  input: {
    readonly file: Blob;
    readonly fileName?: string;
    readonly folder?: string;
    readonly overwrite?: boolean;
  },
  signal?: AbortSignal,
): Promise<{
  readonly ok: true;
  readonly file: LibraryFileEntry;
  readonly indexingTriggered: boolean;
}> {
  const params = new URLSearchParams({ environmentId });
  if (input.folder) params.set("folder", input.folder);
  if (input.overwrite === true) params.set("overwrite", "1");
  const rawName = input.fileName ?? (input.file instanceof File ? input.file.name : "");
  const headers: Record<string, string> = {
    Accept: "application/json",
    "Content-Type": "application/octet-stream",
  };
  if (rawName) {
    headers["X-Workbench-Filename"] = encodeURIComponent(rawName);
  }
  let response: Response;
  try {
    response = await fetch(`${WORKBENCH_BASE}/library/upload?${params.toString()}`, {
      method: "POST",
      credentials: "include",
      headers,
      body: input.file,
      ...(signal ? { signal } : {}),
    });
  } catch {
    throw new WorkbenchApiError(
      "workbench_unreachable",
      describeWorkbenchError("workbench_unreachable"),
      0,
    );
  }
  if (!response.ok) {
    throw await parseWorkbenchErrorResponse(response);
  }
  try {
    const raw = (await response.json()) as Record<string, unknown>;
    return {
      ok: true,
      file: normalizeLibraryFileEntry(raw.file),
      indexingTriggered: Boolean(raw.indexingTriggered),
    };
  } catch {
    throw new WorkbenchApiError(
      "invalid_response",
      "服务返回了非预期格式的数据，请刷新后重试。",
      response.status,
    );
  }
}

export async function fetchLibraryFile(
  environmentId: string,
  path: string,
  options: { readonly maxChars?: number; readonly signal?: AbortSignal } = {},
): Promise<LibraryFileContentResponse> {
  const params = new URLSearchParams({ environmentId, path });
  if (options.maxChars !== undefined) params.set("maxChars", String(options.maxChars));
  const raw = await requestJson<Record<string, unknown>>(`/library/file?${params.toString()}`, {
    method: "GET",
    ...(options.signal ? { signal: options.signal } : {}),
  });
  const fileRec = isRecord(raw.file) ? raw.file : {};
  const file = normalizeLibraryFileEntry(fileRec);
  const content =
    typeof raw.content === "string"
      ? raw.content
      : typeof fileRec.content === "string"
        ? fileRec.content
        : "";
  const truncated =
    typeof raw.truncated === "boolean"
      ? raw.truncated
      : typeof fileRec.truncated === "boolean"
        ? fileRec.truncated
        : false;
  const totalChars = typeof raw.totalChars === "number" ? raw.totalChars : content.length;
  const totalLines =
    typeof raw.totalLines === "number"
      ? raw.totalLines
      : typeof fileRec.totalLines === "number"
        ? fileRec.totalLines
        : content.length === 0
          ? 0
          : content.split(/\r?\n/u).length;
  const mediaType = normalizeLibraryMediaType(
    raw.mediaType ?? file.mediaType,
    file.extension || file.name,
  );
  const mimeType = typeof raw.mimeType === "string" && raw.mimeType ? raw.mimeType : file.mimeType;
  const previewableAsText =
    typeof raw.previewableAsText === "boolean" ? raw.previewableAsText : mediaType === "text";
  return {
    file,
    previewableAsText,
    mediaType,
    mimeType,
    content,
    truncated,
    totalChars,
    totalLines,
  };
}

export function buildLibraryRawUrl(
  environmentId: string,
  path: string,
  options: { readonly download?: boolean } = {},
): string {
  const params = new URLSearchParams({ environmentId, path });
  if (options.download) {
    params.set("download", "1");
  }
  return `${WORKBENCH_BASE}/library/raw?${params.toString()}`;
}

export function buildLibraryHistoricalAttachmentRawUrl(
  environmentId: string,
  attachmentId: string,
  options: { readonly download?: boolean } = {},
): string {
  const params = new URLSearchParams({ environmentId, attachmentId });
  if (options.download) {
    params.set("download", "1");
  }
  return `${WORKBENCH_BASE}/library/attachment-raw?${params.toString()}`;
}

const MAX_HISTORICAL_ATTACHMENT_TEXT_PREVIEW_BYTES = 64 * 1024;

function parseContentRangeExceedsEnd(contentRange: string | null): boolean {
  if (!contentRange) return false;
  const match = /^bytes\s+\d+-(\d+)\/(\d+)$/iu.exec(contentRange.trim());
  if (!match) return false;
  const end = Number(match[1]);
  const total = Number(match[2]);
  return Number.isFinite(end) && Number.isFinite(total) && total > end + 1;
}

export async function fetchLibraryHistoricalAttachmentText(
  environmentId: string,
  attachmentId: string,
  signal?: AbortSignal,
): Promise<{ readonly content: string; readonly truncated: boolean }> {
  const url = buildLibraryHistoricalAttachmentRawUrl(environmentId, attachmentId);
  let response: Response;
  try {
    response = await fetch(url, {
      method: "GET",
      credentials: "include",
      headers: {
        range: `bytes=0-${String(MAX_HISTORICAL_ATTACHMENT_TEXT_PREVIEW_BYTES)}`,
      },
      ...(signal ? { signal } : {}),
    });
  } catch {
    throw new WorkbenchApiError(
      "workbench_unreachable",
      describeWorkbenchError("workbench_unreachable"),
      0,
    );
  }
  if (!response.ok) {
    throw await parseWorkbenchErrorResponse(response);
  }

  let truncated = parseContentRangeExceedsEnd(response.headers.get("content-range"));
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  if (response.body) {
    const reader = response.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        const remaining = MAX_HISTORICAL_ATTACHMENT_TEXT_PREVIEW_BYTES - totalBytes;
        if (value.byteLength > remaining) {
          if (remaining > 0) {
            chunks.push(value.subarray(0, remaining));
            totalBytes += remaining;
          }
          truncated = true;
          await reader.cancel().catch(() => undefined);
          break;
        }
        chunks.push(value);
        totalBytes += value.byteLength;
      }
    } finally {
      reader.releaseLock();
    }
  } else {
    const rawBytes = new Uint8Array(await response.arrayBuffer());
    if (rawBytes.byteLength > MAX_HISTORICAL_ATTACHMENT_TEXT_PREVIEW_BYTES) {
      chunks.push(rawBytes.subarray(0, MAX_HISTORICAL_ATTACHMENT_TEXT_PREVIEW_BYTES));
      totalBytes = MAX_HISTORICAL_ATTACHMENT_TEXT_PREVIEW_BYTES;
      truncated = true;
    } else {
      chunks.push(rawBytes);
      totalBytes = rawBytes.byteLength;
    }
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  const decoder = new TextDecoder("utf-8");
  const content = truncated ? decoder.decode(combined, { stream: true }) : decoder.decode(combined);
  return { content, truncated };
}

export function buildLibraryPassageMediaUrl(
  environmentId: string,
  documentId: string,
  index: number,
): string {
  const params = new URLSearchParams({
    environmentId,
    documentId,
    index: String(index),
  });
  return `${WORKBENCH_BASE}/library/passage-media?${params.toString()}`;
}

export async function renameLibraryFile(
  environmentId: string,
  path: string,
  nextPath: string,
  signal?: AbortSignal,
): Promise<{ readonly ok: true; readonly file: LibraryFileEntry }> {
  const raw = await requestJson<{ readonly ok: true; readonly file: unknown }>("/library/file", {
    method: "PATCH",
    body: JSON.stringify({ environmentId, path, nextPath }),
    ...(signal ? { signal } : {}),
  });
  return { ok: true, file: normalizeLibraryFileEntry(raw.file) };
}

export async function deleteLibraryFile(
  environmentId: string,
  path: string,
  signal?: AbortSignal,
): Promise<{ readonly ok: true; readonly deletedPath: string }> {
  const params = new URLSearchParams({ environmentId, path });
  const raw = await requestJson<Record<string, unknown>>(`/library/file?${params.toString()}`, {
    method: "DELETE",
    ...(signal ? { signal } : {}),
  });
  const deletedPath =
    typeof raw.deletedPath === "string"
      ? raw.deletedPath
      : typeof raw.path === "string"
        ? raw.path
        : path;
  return { ok: true, deletedPath };
}

export async function searchLibrary(
  environmentId: string,
  input: {
    readonly query: string;
    readonly folder?: string;
    readonly limit?: number;
    readonly budget?: LibrarySearchBudget;
    readonly mediaTypes?: readonly LibraryMediaType[];
  },
  signal?: AbortSignal,
): Promise<LibrarySearchResponse> {
  const raw = await requestJson<unknown>("/library/search", {
    method: "POST",
    body: JSON.stringify({
      environmentId,
      query: input.query,
      ...(input.folder ? { folder: input.folder } : {}),
      ...(input.limit !== undefined ? { limit: input.limit } : {}),
      ...(input.budget ? { budget: input.budget } : {}),
      ...(input.mediaTypes && input.mediaTypes.length > 0
        ? { mediaTypes: [...input.mediaTypes] }
        : {}),
    }),
    ...(signal ? { signal } : {}),
  });
  return normalizeLibrarySearchResponse(raw);
}

export async function reindexLibrary(
  environmentId: string,
  options: {
    readonly rebuild?: boolean;
    readonly wait?: boolean;
    readonly signal?: AbortSignal;
  } = {},
): Promise<{
  readonly ok: true;
  readonly started: boolean;
  readonly index: LibraryStatusData["index"];
}> {
  const raw = await requestJson<Record<string, unknown>>("/library/reindex", {
    method: "POST",
    body: JSON.stringify({
      environmentId,
      ...(options.rebuild !== undefined ? { rebuild: options.rebuild } : {}),
      ...(options.wait !== undefined ? { wait: options.wait } : {}),
    }),
    ...(options.signal ? { signal: options.signal } : {}),
  });
  if (isRecord(raw.status)) {
    const normalizedStatus = normalizeLibraryStatus(raw.status);
    return {
      ok: true,
      started: Boolean(raw.started),
      index: normalizedStatus.index,
    };
  }
  return {
    ok: true,
    started: Boolean(raw.started),
    index: normalizeLibraryIndex(raw.index),
  };
}

export async function startLibraryCrawl(
  environmentId: string,
  input: {
    readonly url: string;
    readonly mode: "scrape" | "crawl";
    readonly folder?: string;
    readonly limit?: number;
    readonly maxDepth?: number;
    readonly browser?: LibraryCrawlBrowserMode;
    readonly entireDomain?: boolean;
    readonly includePaths?: readonly string[];
    readonly excludePaths?: readonly string[];
    readonly concurrency?: number;
    readonly ignoreRobots?: boolean;
  },
  signal?: AbortSignal,
): Promise<{ readonly ok: true; readonly job: LibraryCrawlJobData }> {
  const raw = await requestJson<{ readonly ok: true; readonly job: unknown }>("/library/crawl", {
    method: "POST",
    body: JSON.stringify({
      environmentId,
      url: input.url,
      mode: input.mode,
      ...(input.folder ? { folder: input.folder } : {}),
      ...(input.limit !== undefined ? { limit: input.limit } : {}),
      ...(input.maxDepth !== undefined ? { maxDepth: input.maxDepth } : {}),
      ...(input.browser !== undefined ? { browser: input.browser } : {}),
      ...(input.entireDomain !== undefined ? { entireDomain: input.entireDomain } : {}),
      ...(input.includePaths !== undefined ? { includePaths: [...input.includePaths] } : {}),
      ...(input.excludePaths !== undefined ? { excludePaths: [...input.excludePaths] } : {}),
      ...(input.concurrency !== undefined ? { concurrency: input.concurrency } : {}),
      ...(input.ignoreRobots !== undefined ? { ignoreRobots: input.ignoreRobots } : {}),
    }),
    ...(signal ? { signal } : {}),
  });
  return { ok: true, job: normalizeLibraryCrawlJob(raw.job) };
}

export async function fetchLibraryCrawlJobs(
  environmentId: string,
  signal?: AbortSignal,
): Promise<{ readonly jobs: readonly LibraryCrawlJobData[] }> {
  const params = new URLSearchParams({ environmentId });
  const raw = await requestJson<{ readonly jobs?: readonly unknown[] }>(
    `/library/crawl?${params.toString()}`,
    {
      method: "GET",
      ...(signal ? { signal } : {}),
    },
  );
  const jobs = Array.isArray(raw.jobs) ? raw.jobs.map(normalizeLibraryCrawlJob) : [];
  return { jobs };
}

export async function cancelLibraryCrawlJob(
  environmentId: string,
  jobId: string,
  signal?: AbortSignal,
): Promise<{ readonly ok: true; readonly job: LibraryCrawlJobData }> {
  const params = new URLSearchParams({ environmentId });
  const raw = await requestJson<{ readonly ok: true; readonly job: unknown }>(
    `/library/crawl/${encodeURIComponent(jobId)}?${params.toString()}`,
    {
      method: "DELETE",
      ...(signal ? { signal } : {}),
    },
  );
  return { ok: true, job: normalizeLibraryCrawlJob(raw.job) };
}

export async function fetchLibraryHistoricalAttachments(
  environmentId: string,
  signal?: AbortSignal,
): Promise<{ readonly items: readonly LibraryHistoricalAttachmentData[] }> {
  const params = new URLSearchParams({ environmentId });
  const raw = await requestJson<Record<string, unknown>>(
    `/library/attachments?${params.toString()}`,
    {
      method: "GET",
      ...(signal ? { signal } : {}),
    },
  );
  const list = Array.isArray(raw.items)
    ? raw.items
    : Array.isArray(raw.attachments)
      ? raw.attachments
      : [];
  const items: LibraryHistoricalAttachmentData[] = list.map((entry) => {
    const rec = isRecord(entry) ? entry : {};
    const mtimeMs = typeof rec.mtimeMs === "number" ? rec.mtimeMs : 0;
    const createdAt =
      typeof rec.createdAt === "number"
        ? rec.createdAt
        : typeof rec.createdAt === "string"
          ? Date.parse(rec.createdAt) || mtimeMs
          : mtimeMs;
    const fileName =
      typeof rec.fileName === "string"
        ? rec.fileName
        : typeof rec.name === "string"
          ? rec.name
          : "";
    const extension =
      typeof rec.extension === "string"
        ? rec.extension
        : typeof rec.ext === "string"
          ? rec.ext
          : "";
    const mediaType = normalizeLibraryMediaType(rec.mediaType, extension || fileName);
    const mimeType =
      typeof rec.mimeType === "string" && rec.mimeType
        ? rec.mimeType
        : mediaType === "text"
          ? "text/plain; charset=utf-8"
          : "application/octet-stream";
    return {
      attachmentId: typeof rec.attachmentId === "string" ? rec.attachmentId : "",
      fileName,
      extension,
      mediaType,
      mimeType,
      sizeBytes: typeof rec.sizeBytes === "number" ? rec.sizeBytes : 0,
      threadTitle: typeof rec.threadTitle === "string" ? rec.threadTitle : "",
      createdAt,
    };
  });
  return { items };
}

export async function importLibraryHistoricalAttachments(
  environmentId: string,
  input: {
    readonly attachmentIds: readonly string[];
    readonly folder?: string;
    readonly nameOverrides?: Readonly<Record<string, string>>;
  },
  signal?: AbortSignal,
): Promise<LibraryImportAttachmentsResponse> {
  const raw = await requestJson<Record<string, unknown>>("/library/import-attachments", {
    method: "POST",
    body: JSON.stringify({
      environmentId,
      attachmentIds: [...input.attachmentIds],
      ...(input.folder ? { folder: input.folder } : {}),
      ...(input.nameOverrides ? { nameOverrides: input.nameOverrides } : {}),
    }),
    ...(signal ? { signal } : {}),
  });
  const imported = Array.isArray(raw.imported) ? raw.imported.map(normalizeLibraryFileEntry) : [];
  const skipped = Array.isArray(raw.skipped)
    ? (raw.skipped as readonly { readonly attachmentId: string; readonly reason: string }[])
    : [];
  return { ok: true, imported, skipped };
}

export type LibraryClipMode = "main" | "full";
export type LibraryClipConflictStrategy = "overwrite" | "save_as_new";

interface LibraryClipConflictData {
  readonly existingPath: string;
  readonly existingTitle: string;
  readonly sameContent: boolean;
}

export interface LibraryClipCaptureResponse {
  readonly captureId: string;
  readonly title: string;
  readonly sourceUrl: string | null;
  readonly capturedUrl: string | null;
  readonly folder: string;
  readonly fileName: string;
  readonly markdown: string;
  readonly charCount: number;
  readonly mode: LibraryClipMode;
  readonly selectionOnly: boolean;
  readonly postsCaptured: number | null;
  readonly conflict: LibraryClipConflictData | null;
  readonly warning: string | null;
}

export interface LibraryClipCommitResponse {
  readonly ok: true;
  readonly entry: LibraryFileEntry;
  readonly skipped: boolean;
  readonly overwritten: boolean;
  readonly indexTriggered: boolean;
}

function normalizeLibraryClipConflict(raw: unknown): LibraryClipConflictData | null {
  if (!isRecord(raw)) return null;
  const existingPath = typeof raw.existingPath === "string" ? raw.existingPath : "";
  if (!existingPath) return null;
  return {
    existingPath,
    existingTitle: typeof raw.existingTitle === "string" ? raw.existingTitle : existingPath,
    sameContent: raw.sameContent === true,
  };
}

export async function captureLibraryClip(
  environmentId: string,
  input: {
    readonly source: "paste" | "bookmarklet";
    readonly url?: string | undefined;
    readonly title?: string | undefined;
    readonly html?: string | undefined;
    readonly text?: string | undefined;
    readonly folder?: string | undefined;
    readonly mode?: LibraryClipMode | undefined;
    readonly selectionOnly?: boolean | undefined;
    readonly postsCaptured?: number | undefined;
  },
  signal?: AbortSignal,
): Promise<LibraryClipCaptureResponse> {
  const raw = await requestJson<Record<string, unknown>>("/library/capture", {
    method: "POST",
    body: JSON.stringify({
      environmentId,
      source: input.source,
      ...(input.url ? { url: input.url } : {}),
      ...(input.title ? { title: input.title } : {}),
      ...(input.html !== undefined ? { html: input.html } : {}),
      ...(input.text !== undefined ? { text: input.text } : {}),
      ...(input.folder ? { folder: input.folder } : {}),
      ...(input.mode ? { mode: input.mode } : {}),
      ...(input.selectionOnly !== undefined ? { selectionOnly: input.selectionOnly } : {}),
      ...(input.postsCaptured !== undefined ? { postsCaptured: input.postsCaptured } : {}),
    }),
    ...(signal ? { signal } : {}),
  });
  const markdown = typeof raw.markdown === "string" ? raw.markdown : "";
  return {
    captureId: typeof raw.captureId === "string" ? raw.captureId : "",
    title: typeof raw.title === "string" ? raw.title : "",
    sourceUrl: typeof raw.sourceUrl === "string" ? raw.sourceUrl : null,
    capturedUrl: typeof raw.capturedUrl === "string" ? raw.capturedUrl : null,
    folder: typeof raw.folder === "string" ? raw.folder : "",
    fileName: typeof raw.fileName === "string" ? raw.fileName : "webpage.md",
    markdown,
    charCount: typeof raw.charCount === "number" ? raw.charCount : markdown.length,
    mode: raw.mode === "full" ? "full" : "main",
    selectionOnly: raw.selectionOnly === true,
    postsCaptured:
      typeof raw.postsCaptured === "number" && Number.isFinite(raw.postsCaptured)
        ? raw.postsCaptured
        : null,
    conflict: normalizeLibraryClipConflict(raw.conflict),
    warning: typeof raw.warning === "string" ? raw.warning : null,
  };
}

export async function commitLibraryClip(
  environmentId: string,
  input: {
    readonly captureId: string;
    readonly folder?: string | undefined;
    readonly title?: string | undefined;
    readonly onConflict?: LibraryClipConflictStrategy | undefined;
  },
  signal?: AbortSignal,
): Promise<LibraryClipCommitResponse> {
  const raw = await requestJson<Record<string, unknown>>("/library/capture/commit", {
    method: "POST",
    body: JSON.stringify({
      environmentId,
      captureId: input.captureId,
      ...(input.folder !== undefined ? { folder: input.folder } : {}),
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.onConflict !== undefined ? { onConflict: input.onConflict } : {}),
    }),
    ...(signal ? { signal } : {}),
  });
  return {
    ok: true,
    entry: normalizeLibraryFileEntry(raw.entry),
    skipped: raw.skipped === true,
    overwritten: raw.overwritten === true,
    indexTriggered: raw.indexTriggered === true,
  };
}

export interface LibraryClipTokenStatusData {
  readonly configured: boolean;
  readonly masked: string | null;
}

function normalizeLibraryClipTokenStatus(raw: Record<string, unknown>): LibraryClipTokenStatusData {
  return {
    configured: raw.configured === true,
    masked: typeof raw.masked === "string" && raw.masked.trim().length > 0 ? raw.masked : null,
  };
}

export async function fetchLibraryClipTokenStatus(
  environmentId: string,
  signal?: AbortSignal,
): Promise<LibraryClipTokenStatusData> {
  const params = new URLSearchParams({ environmentId });
  const raw = await requestJson<Record<string, unknown>>(
    `/library/clip-token?${params.toString()}`,
    {
      method: "GET",
      ...(signal ? { signal } : {}),
    },
  );
  return normalizeLibraryClipTokenStatus(raw);
}

export async function rotateLibraryClipToken(
  environmentId: string,
  signal?: AbortSignal,
): Promise<LibraryClipTokenStatusData> {
  const raw = await requestJson<Record<string, unknown>>("/library/clip-token/rotate", {
    method: "POST",
    body: JSON.stringify({ environmentId }),
    ...(signal ? { signal } : {}),
  });
  return normalizeLibraryClipTokenStatus(raw);
}

export async function revokeLibraryClipToken(
  environmentId: string,
  signal?: AbortSignal,
): Promise<LibraryClipTokenStatusData> {
  const params = new URLSearchParams({ environmentId });
  const raw = await requestJson<Record<string, unknown>>(
    `/library/clip-token?${params.toString()}`,
    {
      method: "DELETE",
      ...(signal ? { signal } : {}),
    },
  );
  return normalizeLibraryClipTokenStatus(raw);
}

export async function fetchLibraryClipperScript(
  environmentId: string,
  signal?: AbortSignal,
): Promise<{
  readonly filename: string;
  readonly script: string;
  readonly masked: string | null;
}> {
  const raw = await requestJson<Record<string, unknown>>("/library/clipper-script", {
    method: "POST",
    body: JSON.stringify({ environmentId }),
    ...(signal ? { signal } : {}),
  });
  return {
    filename:
      typeof raw.filename === "string" && raw.filename.trim().length > 0
        ? raw.filename
        : "t3-library-clipper.user.js",
    script: typeof raw.script === "string" ? raw.script : "",
    masked: typeof raw.masked === "string" && raw.masked.trim().length > 0 ? raw.masked : null,
  };
}

export function libraryClipperUserscriptUrl(
  environmentId: string,
  options: { readonly download?: boolean } = {},
): string {
  const params = new URLSearchParams({ environmentId });
  if (options.download) {
    params.set("download", "1");
  }
  return `${WORKBENCH_BASE}/library/clipper.user.js?${params.toString()}`;
}

export type SlackPersonaKey = "muse" | "dot";

export type SlackConversationType = "im" | "mpim" | "public_channel" | "private_channel";

export interface SlackPersonaBindingData {
  readonly channelId: string | null;
  readonly channelName: string | null;
  readonly channelType: SlackConversationType | null;
  readonly botUserId: string | null;
  readonly botDisplayName: string | null;
  readonly autoMentionInChannel: boolean;
}

export interface SlackStatusData {
  readonly configured: boolean;
  readonly maskedToken: string | null;
  readonly teamId: string | null;
  readonly teamName: string | null;
  readonly userId: string | null;
  readonly userName: string | null;
  readonly personas: {
    readonly muse: SlackPersonaBindingData;
    readonly dot: SlackPersonaBindingData;
  };
  readonly errorCode: string | null;
}

export interface SlackManifestData {
  readonly yaml: string;
  readonly json: string;
  readonly appCreateUrl: string;
}

export interface SlackPersonaSummaryItem {
  readonly key: SlackPersonaKey;
  readonly bound: boolean;
  readonly channelId: string | null;
  readonly channelName: string | null;
  readonly hasUnread: boolean;
  readonly unreadCount: number;
  readonly latestTs: string | null;
  readonly latestText: string | null;
  readonly latestSenderName: string | null;
}

export interface SlackSummaryResponse {
  readonly configured: boolean;
  readonly hasUnread: boolean;
  readonly unreadCount: number;
  readonly muse: SlackPersonaSummaryItem;
  readonly dot: SlackPersonaSummaryItem;
}

export interface SlackConversationData {
  readonly id: string;
  readonly name: string;
  readonly displayName: string;
  readonly type: SlackConversationType;
  readonly isPrivate: boolean;
  readonly isMember: boolean;
  readonly userId: string | null;
  readonly isBot: boolean;
  readonly topic: string | null;
  readonly unreadCount: number;
  readonly lastReadTs: string | null;
  readonly latestTs: string | null;
}

export interface SlackUserData {
  readonly id: string;
  readonly name: string;
  readonly displayName: string;
  readonly realName: string | null;
  readonly isBot: boolean;
  readonly isAppUser: boolean;
  readonly avatarUrl: string | null;
}

export interface SlackConversationsResponse {
  readonly configured: boolean;
  readonly conversations: readonly SlackConversationData[];
  readonly users: readonly SlackUserData[];
  readonly personas?: SlackStatusData["personas"];
}

export interface SlackFileAttachmentData {
  readonly id: string;
  readonly name: string;
  readonly title: string | null;
  readonly mimeType: string;
  readonly fileType: string | null;
  readonly sizeBytes: number;
  readonly isImage: boolean;
  readonly previewText: string | null;
}

export interface SlackMessageData {
  readonly ts: string;
  readonly threadTs: string | null;
  readonly channelId: string;
  readonly userId: string | null;
  readonly botId: string | null;
  readonly senderName: string;
  readonly senderAvatarUrl: string | null;
  readonly isBot: boolean;
  readonly isMine: boolean;
  readonly text: string;
  readonly rawText: string;
  readonly createdAtMs: number;
  readonly replyCount: number;
  readonly replyUsersCount: number;
  readonly latestReplyTs: string | null;
  readonly editedTs: string | null;
  readonly files: readonly SlackFileAttachmentData[];
}

export interface SlackMessagesResponse {
  readonly channelId: string;
  readonly channelName: string | null;
  readonly messages: readonly SlackMessageData[];
  readonly hasMore: boolean;
  readonly nextCursor: string | null;
}

export interface SlackThreadResponse {
  readonly channelId: string;
  readonly threadTs: string;
  readonly parent: SlackMessageData | null;
  readonly messages: readonly SlackMessageData[];
  readonly hasMore: boolean;
  readonly nextCursor: string | null;
}

export interface SlackSendResultData {
  readonly ok: boolean;
  readonly channelId: string;
  readonly ts: string | null;
  readonly threadTs: string | null;
  readonly message: SlackMessageData | null;
}

export interface SlackSaveToLibraryResultData {
  readonly ok: true;
  readonly path: string;
  readonly title: string;
  readonly indexTriggered: boolean;
}

function readNullableString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeSlackConversationType(raw: unknown, isPrivate = false): SlackConversationType {
  if (raw === "im" || raw === "mpim" || raw === "public_channel" || raw === "private_channel") {
    return raw;
  }
  if (raw === "dm") return "im";
  if (raw === "channel") return isPrivate ? "private_channel" : "public_channel";
  if (raw === "group" || raw === "private") return "private_channel";
  return "public_channel";
}

function normalizeSlackPersonaBinding(raw: unknown): SlackPersonaBindingData {
  const rec = isRecord(raw) ? raw : {};
  const channelId = readNullableString(rec.channelId ?? rec.conversationId);
  const rawType = rec.channelType ?? rec.type ?? rec.kind;
  return {
    channelId,
    channelName: readNullableString(rec.channelName ?? rec.displayName ?? rec.name),
    channelType:
      rawType !== undefined && rawType !== null
        ? normalizeSlackConversationType(rawType, rec.isPrivate === true)
        : null,
    botUserId: readNullableString(rec.botUserId ?? rec.mentionUserId ?? rec.userId),
    botDisplayName: readNullableString(rec.botDisplayName ?? rec.botName ?? rec.mentionUserName),
    autoMentionInChannel:
      typeof rec.autoMentionInChannel === "boolean"
        ? rec.autoMentionInChannel
        : typeof rec.autoMention === "boolean"
          ? rec.autoMention
          : true,
  };
}

function normalizeSlackStatus(raw: unknown): SlackStatusData {
  const outer = isRecord(raw) ? raw : {};
  const rec = isRecord(outer.status) ? outer.status : outer;
  const personasRec = isRecord(rec.personas) ? rec.personas : {};
  return {
    configured: rec.configured === true || rec.authenticated === true,
    maskedToken: readNullableString(rec.maskedToken ?? rec.masked),
    teamId: readNullableString(rec.teamId ?? rec.workspaceId),
    teamName: readNullableString(rec.teamName ?? rec.workspaceName ?? rec.team),
    userId: readNullableString(rec.userId ?? rec.authedUserId),
    userName: readNullableString(rec.userName ?? rec.authedUserName ?? rec.user),
    personas: {
      muse: normalizeSlackPersonaBinding(personasRec.muse ?? rec.muse),
      dot: normalizeSlackPersonaBinding(personasRec.dot ?? rec.dot),
    },
    errorCode: readNullableString(rec.errorCode ?? rec.error),
  };
}

function normalizeSlackPersonaSummary(key: SlackPersonaKey, raw: unknown): SlackPersonaSummaryItem {
  const rec = isRecord(raw) ? raw : {};
  const channelId = readNullableString(rec.channelId ?? rec.conversationId);
  const unreadCount =
    typeof rec.unreadCount === "number" && Number.isFinite(rec.unreadCount) && rec.unreadCount > 0
      ? Math.floor(rec.unreadCount)
      : rec.hasUnread === true || rec.unread === true
        ? 1
        : 0;
  const hasUnread = rec.hasUnread === true || rec.unread === true || unreadCount > 0;
  return {
    key,
    bound: typeof rec.bound === "boolean" ? rec.bound : channelId !== null,
    channelId,
    channelName: readNullableString(rec.channelName ?? rec.displayName ?? rec.name),
    hasUnread,
    unreadCount,
    latestTs: readNullableString(rec.latestTs),
    latestText: readNullableString(rec.latestText ?? rec.preview),
    latestSenderName: readNullableString(rec.latestSenderName),
  };
}

function normalizeSlackSummary(raw: unknown): SlackSummaryResponse {
  const rec = isRecord(raw) ? raw : {};
  const personasRec = isRecord(rec.personas) ? rec.personas : {};
  const museRaw = rec.muse ?? personasRec.muse;
  const dotRaw = rec.dot ?? personasRec.dot;
  const muse = normalizeSlackPersonaSummary(
    "muse",
    museRaw !== undefined
      ? museRaw
      : typeof rec.museUnread === "number"
        ? { unreadCount: rec.museUnread, hasUnread: rec.museUnread > 0 }
        : undefined,
  );
  const dot = normalizeSlackPersonaSummary(
    "dot",
    dotRaw !== undefined
      ? dotRaw
      : typeof rec.dotUnread === "number"
        ? { unreadCount: rec.dotUnread, hasUnread: rec.dotUnread > 0 }
        : undefined,
  );
  const fallbackUnreadCount = muse.unreadCount + dot.unreadCount;
  const rawTotalUnread = rec.unreadCount ?? rec.totalUnread;
  const unreadCount =
    typeof rawTotalUnread === "number" && Number.isFinite(rawTotalUnread) && rawTotalUnread >= 0
      ? Math.floor(rawTotalUnread)
      : fallbackUnreadCount;
  const hasUnread =
    typeof rec.hasUnread === "boolean"
      ? rec.hasUnread
      : typeof rec.unread === "boolean"
        ? rec.unread
        : typeof rec.hasNewReply === "boolean"
          ? rec.hasNewReply || unreadCount > 0
          : muse.hasUnread || dot.hasUnread || unreadCount > 0;
  return {
    configured: rec.configured === true || rec.authenticated === true,
    hasUnread,
    unreadCount,
    muse,
    dot,
  };
}

function normalizeSlackConversation(raw: unknown): SlackConversationData {
  const rec = isRecord(raw) ? raw : {};
  const id =
    typeof rec.id === "string" ? rec.id : typeof rec.channelId === "string" ? rec.channelId : "";
  const type = normalizeSlackConversationType(
    rec.type ??
      rec.kind ??
      (rec.isIm === true
        ? "im"
        : rec.isMpim === true
          ? "mpim"
          : rec.isPrivate === true
            ? "private_channel"
            : "public_channel"),
    rec.isPrivate === true,
  );
  const name =
    typeof rec.name === "string" && rec.name.trim().length > 0
      ? rec.name.trim()
      : typeof rec.displayName === "string" && rec.displayName.trim().length > 0
        ? rec.displayName.trim()
        : id;
  const displayName =
    typeof rec.displayName === "string" && rec.displayName.trim().length > 0
      ? rec.displayName.trim()
      : typeof rec.title === "string" && rec.title.trim().length > 0
        ? rec.title.trim()
        : name;
  return {
    id,
    name,
    displayName,
    type,
    isPrivate:
      rec.isPrivate === true || type === "private_channel" || type === "im" || type === "mpim",
    isMember: rec.isMember !== false,
    userId: readNullableString(rec.userId ?? rec.peerUserId),
    isBot: rec.isBot === true || rec.peerIsBot === true,
    topic: readNullableString(rec.topic),
    unreadCount:
      typeof rec.unreadCount === "number" && Number.isFinite(rec.unreadCount) && rec.unreadCount > 0
        ? Math.floor(rec.unreadCount)
        : 0,
    lastReadTs: readNullableString(rec.lastReadTs),
    latestTs: readNullableString(rec.latestTs ?? rec.lastMessageTs),
  };
}

function normalizeSlackUser(raw: unknown): SlackUserData {
  const rec = isRecord(raw) ? raw : {};
  const id = typeof rec.id === "string" ? rec.id : typeof rec.userId === "string" ? rec.userId : "";
  const name = typeof rec.name === "string" ? rec.name : id;
  const displayName = readNullableString(rec.displayName ?? rec.realName ?? rec.name) ?? id;
  return {
    id,
    name,
    displayName,
    realName: readNullableString(rec.realName),
    isBot: rec.isBot === true || rec.is_bot === true,
    isAppUser: rec.isAppUser === true || rec.is_app_user === true,
    avatarUrl: readNullableString(rec.avatarUrl),
  };
}

function normalizeSlackFile(raw: unknown): SlackFileAttachmentData {
  const rec = isRecord(raw) ? raw : {};
  const id = typeof rec.id === "string" ? rec.id : typeof rec.fileId === "string" ? rec.fileId : "";
  const name = readNullableString(rec.name ?? rec.title) ?? (id ? `file-${id}` : "attachment");
  const mimeType = readNullableString(rec.mimeType ?? rec.mimetype) ?? "application/octet-stream";
  const isImage = rec.isImage === true || mimeType.startsWith("image/");
  return {
    id,
    name,
    title: readNullableString(rec.title),
    mimeType,
    fileType: readNullableString(rec.fileType ?? rec.filetype),
    sizeBytes:
      typeof rec.sizeBytes === "number" && Number.isFinite(rec.sizeBytes)
        ? Math.max(0, Math.floor(rec.sizeBytes))
        : typeof rec.size === "number" && Number.isFinite(rec.size)
          ? Math.max(0, Math.floor(rec.size))
          : 0,
    isImage,
    previewText: readNullableString(rec.previewText ?? rec.preview),
  };
}

function parseSlackTsToMs(ts: string): number {
  const parsed = Number.parseFloat(ts);
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  return Math.floor(parsed * 1000);
}

function normalizeSlackMessage(raw: unknown, fallbackChannelId = ""): SlackMessageData {
  const rec = isRecord(raw) ? raw : {};
  const ts = typeof rec.ts === "string" ? rec.ts : "";
  const channelId =
    typeof rec.channelId === "string" && rec.channelId.length > 0
      ? rec.channelId
      : fallbackChannelId;
  const threadTs = readNullableString(rec.threadTs ?? rec.thread_ts);
  const text = typeof rec.text === "string" ? rec.text : "";
  const rawText = typeof rec.rawText === "string" ? rec.rawText : text;
  const createdAtMs =
    typeof rec.createdAtMs === "number" && Number.isFinite(rec.createdAtMs)
      ? rec.createdAtMs
      : typeof rec.createdAt === "number" && Number.isFinite(rec.createdAt)
        ? rec.createdAt
        : parseSlackTsToMs(ts);
  const replyCountRaw = rec.replyCount ?? rec.reply_count;
  const replyCount =
    typeof replyCountRaw === "number" && Number.isFinite(replyCountRaw) && replyCountRaw > 0
      ? Math.floor(replyCountRaw)
      : 0;
  const replyUsersRaw = rec.replyUsersCount ?? rec.reply_users_count;
  const replyUsersCount =
    typeof replyUsersRaw === "number" && Number.isFinite(replyUsersRaw) && replyUsersRaw > 0
      ? Math.floor(replyUsersRaw)
      : 0;
  const files = Array.isArray(rec.files)
    ? rec.files.map(normalizeSlackFile).filter((f) => f.id.length > 0)
    : [];
  const botId = readNullableString(rec.botId ?? rec.bot_id);
  const isBot = rec.isBot === true || rec.bot === true || botId !== null;
  const senderName =
    readNullableString(rec.senderName ?? rec.userName ?? rec.authorName ?? rec.username) ??
    (isBot ? "Bot" : "Slack 用户");
  return {
    ts,
    threadTs,
    channelId,
    userId: readNullableString(rec.userId ?? rec.user),
    botId,
    senderName,
    senderAvatarUrl: readNullableString(rec.senderAvatarUrl ?? rec.avatarUrl),
    isBot,
    isMine: rec.isMine === true || rec.mine === true,
    text,
    rawText,
    createdAtMs,
    replyCount,
    replyUsersCount,
    latestReplyTs: readNullableString(rec.latestReplyTs ?? rec.latest_reply),
    editedTs: readNullableString(rec.editedTs),
    files,
  };
}

export async function fetchSlackStatus(
  environmentId: string,
  signal?: AbortSignal,
): Promise<SlackStatusData> {
  const params = new URLSearchParams({ environmentId });
  const raw = await requestJson<unknown>(`/slack/status?${params.toString()}`, {
    method: "GET",
    ...(signal ? { signal } : {}),
  });
  return normalizeSlackStatus(raw);
}

export async function fetchSlackManifest(
  environmentId: string,
  signal?: AbortSignal,
): Promise<SlackManifestData> {
  const params = new URLSearchParams({ environmentId });
  const raw = await requestJson<Record<string, unknown>>(`/slack/manifest?${params.toString()}`, {
    method: "GET",
    ...(signal ? { signal } : {}),
  });
  const yaml =
    typeof raw.yaml === "string"
      ? raw.yaml
      : typeof raw.manifestYaml === "string"
        ? raw.manifestYaml
        : typeof raw.manifest === "string"
          ? raw.manifest
          : "";
  const json =
    typeof raw.json === "string"
      ? raw.json
      : isRecord(raw.json)
        ? JSON.stringify(raw.json, null, 2)
        : typeof raw.manifestJson === "string"
          ? raw.manifestJson
          : isRecord(raw.manifest)
            ? JSON.stringify(raw.manifest, null, 2)
            : "";
  const appCreateUrl =
    readNullableString(raw.appCreateUrl ?? raw.createUrl) ?? "https://api.slack.com/apps?new_app=1";
  return {
    yaml: yaml || json,
    json,
    appCreateUrl,
  };
}

export async function saveSlackToken(
  environmentId: string,
  userToken: string,
  signal?: AbortSignal,
): Promise<SlackStatusData> {
  const raw = await requestJson<unknown>("/slack/token", {
    method: "POST",
    body: JSON.stringify({ environmentId, userToken }),
    ...(signal ? { signal } : {}),
  });
  return normalizeSlackStatus(raw);
}

export async function deleteSlackToken(
  environmentId: string,
  signal?: AbortSignal,
): Promise<SlackStatusData> {
  const params = new URLSearchParams({ environmentId });
  const raw = await requestJson<unknown>(`/slack/token?${params.toString()}`, {
    method: "DELETE",
    ...(signal ? { signal } : {}),
  });
  return normalizeSlackStatus(raw);
}

export interface SlackPersonaBindingUpdate {
  readonly channelId?: string | null;
  readonly channelName?: string | null;
  readonly channelType?: SlackConversationType | null;
  readonly botUserId?: string | null;
  readonly botDisplayName?: string | null;
  readonly autoMentionInChannel?: boolean;
}

function serializePersonaBindingUpdate(
  update: SlackPersonaBindingUpdate,
): Record<string, unknown> | null {
  if (!update.channelId) {
    return null;
  }
  const kind =
    update.channelType === "im" ? "im" : update.channelType === "mpim" ? "mpim" : "channel";
  return {
    channelId: update.channelId,
    channelName: update.channelName ?? update.channelId,
    kind,
    channelType: update.channelType ?? null,
    botUserId: update.botUserId ?? null,
    botDisplayName: update.botDisplayName ?? null,
    autoMention: update.autoMentionInChannel ?? true,
    autoMentionInChannel: update.autoMentionInChannel ?? true,
  };
}

export async function saveSlackPersonas(
  environmentId: string,
  input: {
    readonly muse?: SlackPersonaBindingUpdate;
    readonly dot?: SlackPersonaBindingUpdate;
  },
  signal?: AbortSignal,
): Promise<SlackStatusData> {
  const raw = await requestJson<unknown>("/slack/personas", {
    method: "POST",
    body: JSON.stringify({
      environmentId,
      ...(input.muse !== undefined ? { muse: serializePersonaBindingUpdate(input.muse) } : {}),
      ...(input.dot !== undefined ? { dot: serializePersonaBindingUpdate(input.dot) } : {}),
    }),
    ...(signal ? { signal } : {}),
  });
  return normalizeSlackStatus(raw);
}

export async function fetchSlackSummary(
  environmentId: string,
  signal?: AbortSignal,
): Promise<SlackSummaryResponse> {
  const params = new URLSearchParams({ environmentId });
  const raw = await requestJson<unknown>(`/slack/summary?${params.toString()}`, {
    method: "GET",
    ...(signal ? { signal } : {}),
  });
  return normalizeSlackSummary(raw);
}

export async function fetchSlackConversations(
  environmentId: string,
  options: {
    readonly refresh?: boolean;
    readonly signal?: AbortSignal;
  } = {},
): Promise<SlackConversationsResponse> {
  const params = new URLSearchParams({
    environmentId,
    refresh: options.refresh ? "1" : "0",
  });
  const raw = await requestJson<Record<string, unknown>>(
    `/slack/conversations?${params.toString()}`,
    {
      method: "GET",
      ...(options.signal ? { signal: options.signal } : {}),
    },
  );
  const convList = Array.isArray(raw.conversations)
    ? raw.conversations
    : Array.isArray(raw.channels)
      ? raw.channels
      : [];
  const userList = Array.isArray(raw.users)
    ? raw.users
    : Array.isArray(raw.members)
      ? raw.members
      : [];
  const conversations = convList
    .map(normalizeSlackConversation)
    .filter((entry) => entry.id.length > 0);
  const users = userList.map(normalizeSlackUser).filter((entry) => entry.id.length > 0);
  const personasRec = isRecord(raw.personas) ? raw.personas : null;
  return {
    configured: raw.configured !== false,
    conversations,
    users,
    ...(personasRec
      ? {
          personas: {
            muse: normalizeSlackPersonaBinding(personasRec.muse),
            dot: normalizeSlackPersonaBinding(personasRec.dot),
          },
        }
      : {}),
  };
}

export async function fetchSlackMessages(
  environmentId: string,
  channelId: string,
  options: {
    readonly limit?: number;
    readonly cursor?: string;
    readonly signal?: AbortSignal;
  } = {},
): Promise<SlackMessagesResponse> {
  const params = new URLSearchParams({
    environmentId,
    channelId,
    ...(options.limit !== undefined ? { limit: String(options.limit) } : {}),
    ...(options.cursor ? { cursor: options.cursor } : {}),
  });
  const raw = await requestJson<Record<string, unknown>>(`/slack/messages?${params.toString()}`, {
    method: "GET",
    ...(options.signal ? { signal: options.signal } : {}),
  });
  const list = Array.isArray(raw.messages) ? raw.messages : [];
  return {
    channelId: typeof raw.channelId === "string" && raw.channelId ? raw.channelId : channelId,
    channelName: readNullableString(raw.channelName),
    messages: list
      .map((item) => normalizeSlackMessage(item, channelId))
      .filter((item) => item.ts.length > 0),
    hasMore: raw.hasMore === true,
    nextCursor: readNullableString(raw.nextCursor),
  };
}

export async function fetchSlackThread(
  environmentId: string,
  channelId: string,
  threadTs: string,
  options: {
    readonly limit?: number;
    readonly signal?: AbortSignal;
  } = {},
): Promise<SlackThreadResponse> {
  const params = new URLSearchParams({
    environmentId,
    channelId,
    threadTs,
    ...(options.limit !== undefined ? { limit: String(options.limit) } : {}),
  });
  const raw = await requestJson<Record<string, unknown>>(`/slack/thread?${params.toString()}`, {
    method: "GET",
    ...(options.signal ? { signal: options.signal } : {}),
  });
  const list = Array.isArray(raw.messages)
    ? raw.messages
    : Array.isArray(raw.replies)
      ? raw.replies
      : [];
  const messages = list
    .map((item) => normalizeSlackMessage(item, channelId))
    .filter((item) => item.ts.length > 0);
  const parent = isRecord(raw.parent)
    ? normalizeSlackMessage(raw.parent, channelId)
    : (messages.find((item) => item.ts === threadTs) ?? messages[0] ?? null);
  return {
    channelId: typeof raw.channelId === "string" && raw.channelId ? raw.channelId : channelId,
    threadTs: typeof raw.threadTs === "string" && raw.threadTs ? raw.threadTs : threadTs,
    parent,
    messages,
    hasMore: raw.hasMore === true,
    nextCursor: readNullableString(raw.nextCursor),
  };
}

export async function sendSlackMessage(
  environmentId: string,
  input: {
    readonly channelId: string;
    readonly text: string;
    readonly threadTs?: string;
    readonly personaKey?: SlackPersonaKey;
  },
  signal?: AbortSignal,
): Promise<SlackSendResultData> {
  const raw = await requestJson<Record<string, unknown>>("/slack/send", {
    method: "POST",
    body: JSON.stringify({
      environmentId,
      channelId: input.channelId,
      text: input.text,
      ...(input.threadTs ? { threadTs: input.threadTs } : {}),
      ...(input.personaKey ? { personaKey: input.personaKey } : {}),
    }),
    ...(signal ? { signal } : {}),
  });
  const message = isRecord(raw.message)
    ? normalizeSlackMessage(raw.message, input.channelId)
    : null;
  return {
    ok: raw.ok !== false,
    channelId: typeof raw.channelId === "string" && raw.channelId ? raw.channelId : input.channelId,
    ts: readNullableString(raw.ts ?? message?.ts),
    threadTs: readNullableString(raw.threadTs ?? message?.threadTs ?? input.threadTs),
    message,
  };
}

export async function markSlackRead(
  environmentId: string,
  input: {
    readonly channelId: string;
    readonly ts: string;
  },
  signal?: AbortSignal,
): Promise<{ readonly ok: boolean }> {
  const raw = await requestJson<Record<string, unknown>>("/slack/mark-read", {
    method: "POST",
    body: JSON.stringify({
      environmentId,
      channelId: input.channelId,
      ts: input.ts,
    }),
    ...(signal ? { signal } : {}),
  });
  return { ok: raw.ok !== false };
}

export function buildSlackFileRawUrl(environmentId: string, fileId: string): string {
  const params = new URLSearchParams({ environmentId, fileId });
  return `${WORKBENCH_BASE}/slack/file-raw?${params.toString()}`;
}

export async function saveSlackToLibrary(
  environmentId: string,
  input: {
    readonly channelId: string;
    readonly threadTs?: string;
    readonly messageTs?: string;
    readonly title?: string;
    readonly folder?: string;
  },
  signal?: AbortSignal,
): Promise<SlackSaveToLibraryResultData> {
  const raw = await requestJson<Record<string, unknown>>("/slack/save-to-library", {
    method: "POST",
    body: JSON.stringify({
      environmentId,
      channelId: input.channelId,
      ...(input.threadTs ? { threadTs: input.threadTs } : {}),
      ...(input.messageTs ? { messageTs: input.messageTs } : {}),
      ...(input.title ? { title: input.title } : {}),
      ...(input.folder ? { folder: input.folder } : {}),
    }),
    ...(signal ? { signal } : {}),
  });
  const entry = isRecord(raw.entry) ? raw.entry : isRecord(raw.file) ? raw.file : null;
  const path =
    readNullableString(raw.path ?? entry?.path) ??
    readNullableString(raw.fileName ?? entry?.name) ??
    "slack-note.md";
  const title = readNullableString(raw.title ?? entry?.name ?? input.title) ?? path;
  return {
    ok: true,
    path,
    title,
    indexTriggered: raw.indexTriggered === true,
  };
}

export type ArchifyBlueprintPairing = "verified" | "weak";

export interface ArchifyProbeItem {
  readonly path: string;
  readonly resolvedPath?: string;
  readonly isArchify: boolean;
  readonly kind?: LibraryArchifyKind;
  readonly title?: string;
  readonly diagramType?: string;
  readonly hasBlueprint?: boolean;
  readonly blueprintPath?: string;
  readonly blueprintPairing?: ArchifyBlueprintPairing;
  readonly hasSourceEvidence?: boolean;
  readonly sizeBytes?: number;
  readonly mtimeMs?: number;
}

export interface ArchifyProbeResponse {
  readonly items: readonly ArchifyProbeItem[];
}

export type ArchifyViewSource = "workspace" | "library";

export interface ArchifyViewResponse {
  readonly html: string;
  readonly kind: LibraryArchifyKind;
  readonly title: string;
  readonly diagramType: string;
  readonly hasSourceEvidence: boolean;
  readonly hasBlueprint: boolean;
  readonly blueprintPath: string | null;
  readonly blueprintPairing: ArchifyBlueprintPairing | null;
  readonly repoRoot: string | null;
  readonly repoMatched: boolean;
  readonly revisionDrift: boolean;
  readonly headSha: string | null;
  readonly evidenceRevision: string | null;
  readonly sizeBytes: number;
  readonly mtimeMs: number;
}

export type ArchifyDiffKind = "branch" | "unstaged" | "commit" | "turn";

export interface ArchifyDiffFileEntry {
  readonly path: string;
  readonly status: string;
  readonly additions: number;
  readonly deletions: number;
}

export interface ArchifyDiffModuleSummaryEntry {
  readonly module: string;
  readonly fileCount: number;
}

export interface ArchifyDiffContextResponse {
  readonly repoPath: string;
  readonly repoName: string;
  readonly kind: ArchifyDiffKind;
  readonly branchName: string | null;
  readonly headSha: string | null;
  readonly baseRef: string | null;
  readonly mergeBaseSha: string | null;
  readonly hasOriginRemote: boolean;
  readonly recommendedSkill: "archify-pr" | "archify-compare";
  readonly totalChangedFiles: number;
  readonly totalAdditions: number;
  readonly totalDeletions: number;
  readonly truncated: boolean;
  readonly files: readonly ArchifyDiffFileEntry[];
  readonly moduleSummary: readonly ArchifyDiffModuleSummaryEntry[];
}

export interface SaveArchifyToLibraryResponse {
  readonly entry: LibraryFileEntry;
  readonly hasBlueprint: boolean;
  readonly blueprintPairing: ArchifyBlueprintPairing | null;
}

export interface LibraryArchifyBlueprintResponse {
  readonly path: string;
  readonly status: LibraryArchifyBlueprintStatus;
  readonly format: "json" | "markdown" | null;
  readonly content: string | null;
  readonly sizeBytes: number;
  readonly mtimeMs: number | null;
}

function normalizeArchifyBlueprintPairing(raw: unknown): ArchifyBlueprintPairing | undefined {
  return raw === "verified" || raw === "weak" ? raw : undefined;
}

function normalizeArchifyProbeItem(raw: unknown): ArchifyProbeItem | null {
  if (!isRecord(raw) || typeof raw.path !== "string") return null;
  const kind: LibraryArchifyKind | undefined =
    raw.kind === "diagram" || raw.kind === "explainer" ? raw.kind : undefined;
  const blueprintPairing = normalizeArchifyBlueprintPairing(raw.blueprintPairing);
  return {
    path: raw.path,
    ...(typeof raw.resolvedPath === "string" ? { resolvedPath: raw.resolvedPath } : {}),
    isArchify: raw.isArchify === true,
    ...(kind !== undefined ? { kind } : {}),
    ...(typeof raw.title === "string" ? { title: raw.title } : {}),
    ...(typeof raw.diagramType === "string" ? { diagramType: raw.diagramType } : {}),
    ...(typeof raw.hasBlueprint === "boolean" ? { hasBlueprint: raw.hasBlueprint } : {}),
    ...(typeof raw.blueprintPath === "string" ? { blueprintPath: raw.blueprintPath } : {}),
    ...(blueprintPairing !== undefined ? { blueprintPairing } : {}),
    ...(typeof raw.hasSourceEvidence === "boolean"
      ? { hasSourceEvidence: raw.hasSourceEvidence }
      : {}),
    ...(typeof raw.sizeBytes === "number" && Number.isFinite(raw.sizeBytes)
      ? { sizeBytes: raw.sizeBytes }
      : {}),
    ...(typeof raw.mtimeMs === "number" && Number.isFinite(raw.mtimeMs)
      ? { mtimeMs: raw.mtimeMs }
      : {}),
  };
}

export async function probeArchifyFiles(
  environmentId: string,
  input: {
    readonly threadId: string;
    readonly paths: readonly string[];
  },
  signal?: AbortSignal,
): Promise<ArchifyProbeResponse> {
  const raw = await requestJson<Record<string, unknown>>("/archify/probe", {
    method: "POST",
    body: JSON.stringify({
      environmentId,
      threadId: input.threadId,
      paths: input.paths,
    }),
    ...(signal ? { signal } : {}),
  });
  const rawItems = Array.isArray(raw.items) ? raw.items : [];
  const items: ArchifyProbeItem[] = [];
  for (const item of rawItems) {
    const normalized = normalizeArchifyProbeItem(item);
    if (normalized) items.push(normalized);
  }
  return { items };
}

export async function fetchArchifyView(
  environmentId: string,
  input: {
    readonly source: ArchifyViewSource;
    readonly path: string;
    readonly threadId?: string;
    readonly bridgeToken: string;
    readonly embed?: boolean;
  },
  signal?: AbortSignal,
): Promise<ArchifyViewResponse> {
  const raw = await requestJson<Record<string, unknown>>("/archify/view", {
    method: "POST",
    body: JSON.stringify({
      environmentId,
      source: input.source,
      path: input.path,
      ...(input.threadId ? { threadId: input.threadId } : {}),
      bridgeToken: input.bridgeToken,
      ...(input.embed !== undefined ? { embed: input.embed } : {}),
    }),
    ...(signal ? { signal } : {}),
  });
  if (typeof raw.html !== "string") {
    throw new WorkbenchApiError(
      "invalid_response",
      "服务返回的 Archify 视图内容无效，请重试。",
      200,
    );
  }
  return {
    html: raw.html,
    kind: raw.kind === "explainer" ? "explainer" : "diagram",
    title: typeof raw.title === "string" ? raw.title : "",
    diagramType: typeof raw.diagramType === "string" ? raw.diagramType : "unknown",
    hasSourceEvidence: raw.hasSourceEvidence === true,
    hasBlueprint: raw.hasBlueprint === true,
    blueprintPath: typeof raw.blueprintPath === "string" ? raw.blueprintPath : null,
    blueprintPairing: normalizeArchifyBlueprintPairing(raw.blueprintPairing) ?? null,
    repoRoot: typeof raw.repoRoot === "string" ? raw.repoRoot : null,
    repoMatched: raw.repoMatched === true,
    revisionDrift: raw.revisionDrift === true,
    headSha: typeof raw.headSha === "string" ? raw.headSha : null,
    evidenceRevision: typeof raw.evidenceRevision === "string" ? raw.evidenceRevision : null,
    sizeBytes:
      typeof raw.sizeBytes === "number" && Number.isFinite(raw.sizeBytes) ? raw.sizeBytes : 0,
    mtimeMs: typeof raw.mtimeMs === "number" && Number.isFinite(raw.mtimeMs) ? raw.mtimeMs : 0,
  };
}

export async function fetchArchifyDiffContext(
  environmentId: string,
  input: {
    readonly threadId: string;
    readonly repoPath: string;
    readonly kind: ArchifyDiffKind;
    readonly baseRef?: string;
    readonly commitSha?: string;
  },
  signal?: AbortSignal,
): Promise<ArchifyDiffContextResponse> {
  const raw = await requestJson<Record<string, unknown>>("/archify/diff-context", {
    method: "POST",
    body: JSON.stringify({
      environmentId,
      threadId: input.threadId,
      repoPath: input.repoPath,
      kind: input.kind,
      ...(input.baseRef ? { baseRef: input.baseRef } : {}),
      ...(input.commitSha ? { commitSha: input.commitSha } : {}),
    }),
    ...(signal ? { signal } : {}),
  });
  const kind: ArchifyDiffKind =
    raw.kind === "branch" || raw.kind === "unstaged" || raw.kind === "commit" || raw.kind === "turn"
      ? raw.kind
      : input.kind;
  const rawFiles = Array.isArray(raw.files) ? raw.files : [];
  const files: ArchifyDiffFileEntry[] = [];
  for (const item of rawFiles) {
    if (!isRecord(item) || typeof item.path !== "string") continue;
    files.push({
      path: item.path,
      status: typeof item.status === "string" ? item.status : "M",
      additions:
        typeof item.additions === "number" && Number.isFinite(item.additions) ? item.additions : 0,
      deletions:
        typeof item.deletions === "number" && Number.isFinite(item.deletions) ? item.deletions : 0,
    });
  }
  const rawModules = Array.isArray(raw.moduleSummary) ? raw.moduleSummary : [];
  const moduleSummary: ArchifyDiffModuleSummaryEntry[] = [];
  for (const item of rawModules) {
    if (!isRecord(item) || typeof item.module !== "string") continue;
    moduleSummary.push({
      module: item.module,
      fileCount:
        typeof item.fileCount === "number" && Number.isFinite(item.fileCount) ? item.fileCount : 0,
    });
  }
  return {
    repoPath: typeof raw.repoPath === "string" ? raw.repoPath : input.repoPath,
    repoName:
      typeof raw.repoName === "string" && raw.repoName ? raw.repoName : baseNameOf(input.repoPath),
    kind,
    branchName: typeof raw.branchName === "string" ? raw.branchName : null,
    headSha: typeof raw.headSha === "string" ? raw.headSha : null,
    baseRef: typeof raw.baseRef === "string" ? raw.baseRef : null,
    mergeBaseSha: typeof raw.mergeBaseSha === "string" ? raw.mergeBaseSha : null,
    hasOriginRemote: raw.hasOriginRemote === true,
    recommendedSkill: raw.recommendedSkill === "archify-pr" ? "archify-pr" : "archify-compare",
    totalChangedFiles:
      typeof raw.totalChangedFiles === "number" && Number.isFinite(raw.totalChangedFiles)
        ? raw.totalChangedFiles
        : files.length,
    totalAdditions:
      typeof raw.totalAdditions === "number" && Number.isFinite(raw.totalAdditions)
        ? raw.totalAdditions
        : 0,
    totalDeletions:
      typeof raw.totalDeletions === "number" && Number.isFinite(raw.totalDeletions)
        ? raw.totalDeletions
        : 0,
    truncated: raw.truncated === true,
    files,
    moduleSummary,
  };
}

export async function saveArchifyToLibrary(
  environmentId: string,
  input: {
    readonly threadId?: string;
    readonly htmlPath?: string;
    readonly htmlContent?: string;
    readonly blueprintPath?: string;
    readonly blueprintContent?: string;
    readonly folder?: string;
    readonly name?: string;
  },
  signal?: AbortSignal,
): Promise<SaveArchifyToLibraryResponse> {
  const raw = await requestJson<Record<string, unknown>>("/library/archify/save", {
    method: "POST",
    body: JSON.stringify({
      environmentId,
      ...(input.threadId ? { threadId: input.threadId } : {}),
      ...(input.htmlPath ? { htmlPath: input.htmlPath } : {}),
      ...(input.htmlContent !== undefined ? { htmlContent: input.htmlContent } : {}),
      ...(input.blueprintPath ? { blueprintPath: input.blueprintPath } : {}),
      ...(input.blueprintContent !== undefined ? { blueprintContent: input.blueprintContent } : {}),
      ...(input.folder ? { folder: input.folder } : {}),
      ...(input.name ? { name: input.name } : {}),
    }),
    ...(signal ? { signal } : {}),
  });
  return {
    entry: normalizeLibraryFileEntry(raw.entry),
    hasBlueprint: raw.hasBlueprint === true,
    blueprintPairing: normalizeArchifyBlueprintPairing(raw.blueprintPairing) ?? null,
  };
}

export async function fetchLibraryArchifyBlueprint(
  environmentId: string,
  path: string,
  signal?: AbortSignal,
): Promise<LibraryArchifyBlueprintResponse> {
  const params = new URLSearchParams({ environmentId, path });
  const raw = await requestJson<Record<string, unknown>>(
    `/library/archify/blueprint?${params.toString()}`,
    {
      method: "GET",
      ...(signal ? { signal } : {}),
    },
  );
  const status: LibraryArchifyBlueprintStatus =
    raw.status === "fresh" || raw.status === "stale" || raw.status === "missing"
      ? raw.status
      : "missing";
  const format: "json" | "markdown" | null =
    raw.format === "json" || raw.format === "markdown" ? raw.format : null;
  return {
    path: typeof raw.path === "string" ? raw.path : path,
    status,
    format,
    content: typeof raw.content === "string" ? raw.content : null,
    sizeBytes:
      typeof raw.sizeBytes === "number" && Number.isFinite(raw.sizeBytes) ? raw.sizeBytes : 0,
    mtimeMs: typeof raw.mtimeMs === "number" && Number.isFinite(raw.mtimeMs) ? raw.mtimeMs : null,
  };
}

export type OpenCliConversationProvider = "chatgpt" | "gemini";

export interface OpenCliConversationItemData {
  readonly id: string;
  readonly title: string;
  readonly url: string;
  readonly updatedAt: string | null;
}

export interface OpenCliConversationsResponseData {
  readonly provider: OpenCliConversationProvider;
  readonly items: readonly OpenCliConversationItemData[];
  readonly total: number;
  readonly cached: boolean;
  readonly fetchedAt: number;
}

export async function fetchOpenCliConversations(
  environmentId: string,
  provider: OpenCliConversationProvider,
  options: {
    readonly query?: string;
    readonly limit?: number;
    readonly refresh?: boolean;
    readonly signal?: AbortSignal;
  } = {},
): Promise<OpenCliConversationsResponseData> {
  const params = new URLSearchParams({ environmentId, provider });
  if (options.query?.trim()) params.set("query", options.query.trim());
  if (typeof options.limit === "number") params.set("limit", String(options.limit));
  if (options.refresh) params.set("refresh", "1");
  const raw = await requestJson<Record<string, unknown>>(
    `/opencli/conversations?${params.toString()}`,
    {
      method: "GET",
      ...(options.signal ? { signal: options.signal } : {}),
    },
  );
  const rawItems = Array.isArray(raw.items) ? raw.items : [];
  const items: OpenCliConversationItemData[] = [];
  for (const entry of rawItems) {
    if (!isRecord(entry) || typeof entry.id !== "string" || !entry.id.trim()) continue;
    const id = entry.id.trim();
    const title =
      typeof entry.title === "string" && entry.title.trim() ? entry.title.trim() : "未命名对话";
    const fallbackUrl =
      provider === "chatgpt"
        ? `https://chatgpt.com/c/${id}`
        : `https://gemini.google.com/app/${id}`;
    const url =
      typeof entry.url === "string" && entry.url.startsWith("https://") ? entry.url : fallbackUrl;
    const updatedAt =
      typeof entry.updatedAt === "string" && entry.updatedAt.trim() ? entry.updatedAt.trim() : null;
    items.push({ id, title, url, updatedAt });
  }
  return {
    provider: raw.provider === "gemini" ? "gemini" : provider,
    items,
    total: typeof raw.total === "number" && Number.isFinite(raw.total) ? raw.total : items.length,
    cached: raw.cached === true,
    fetchedAt:
      typeof raw.fetchedAt === "number" && Number.isFinite(raw.fetchedAt)
        ? raw.fetchedAt
        : Date.now(),
  };
}
