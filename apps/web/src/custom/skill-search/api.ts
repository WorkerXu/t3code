// @effect-diagnostics extendsNativeError:off - This fetch wrapper reports through React state, never an Effect failure channel.
import type { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";

const WORKBENCH_BASE = "/api/workbench";
const HEALTH_TTL_MS = 15_000;
const HEALTH_FAILURE_TTL_MS = 5_000;

export interface WorkbenchHealth {
  readonly ok: boolean;
  readonly pid: number;
  readonly uptimeMs: number;
  readonly localEnvironmentId: string | null;
}

export interface WorkbenchMagpieStatus {
  readonly available: boolean;
  readonly disabledReason?: string | undefined;
  readonly libraryDir?: string | undefined;
  readonly agentId?: string | undefined;
  readonly enabledAgents?: ReadonlyArray<string> | undefined;
  readonly routerEnabled?: boolean | undefined;
  readonly sharedMode?: boolean | undefined;
}

export interface WorkbenchTargets {
  readonly isLocal: boolean;
  readonly driver: string;
  readonly agentSkillsDir: string;
  readonly magpie: WorkbenchMagpieStatus;
}

export interface WorkbenchSearchItem {
  readonly id: string;
  readonly source: string;
  readonly skillId: string;
  readonly name: string;
  readonly installs: number;
}

export interface WorkbenchSearchResult {
  readonly query: string;
  readonly items: ReadonlyArray<WorkbenchSearchItem>;
  readonly rawCount?: number | undefined;
  readonly hasMore?: boolean | undefined;
}

export interface WorkbenchFrontmatterEntry {
  readonly key: string;
  readonly value: string;
}

export interface WorkbenchPreview {
  readonly name: string;
  readonly source: string;
  readonly description: string;
  readonly contentPreview: string;
  readonly markdown?: string | undefined;
  readonly frontmatter?: ReadonlyArray<WorkbenchFrontmatterEntry> | undefined;
  readonly files?: ReadonlyArray<string> | undefined;
  readonly repoUrl: string;
  readonly commitSha: string;
  readonly archiveUrl: string;
  readonly skillPath?: string | undefined;
}

export type WorkbenchTargetMode = "agent" | "magpie";
export type WorkbenchResolution = "ask" | "reuse" | "overwrite";

export interface WorkbenchConflict {
  readonly conflict: boolean;
  readonly skillName: string;
  readonly targetPath: string;
  readonly sourceMatches?: boolean | undefined;
  readonly canOverwrite: boolean;
  readonly overwriteBlockedReason?: string | undefined;
  readonly existing?: {
    readonly name: string;
    readonly agents: ReadonlyArray<string>;
    readonly source: string | null;
  };
}

export interface WorkbenchInstallResult {
  readonly status: "installed" | "overwritten" | "reused";
  readonly skillName: string;
  readonly targetPath: string;
  readonly targetMode: WorkbenchTargetMode;
  /** Null when Magpie installed from the repository HEAD instead of our pin. */
  readonly commitSha: string | null;
  readonly manualOnly?: boolean | undefined;
}

export class WorkbenchRequestError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status: number) {
    super(message);
    this.name = "WorkbenchRequestError";
    this.code = code;
    this.status = status;
  }
}

async function readError(response: Response): Promise<WorkbenchRequestError> {
  let code = "workbench_error";
  let message = `本机技能服务返回了 HTTP ${response.status}。`;
  try {
    const body: unknown = await response.json();
    if (typeof body === "object" && body !== null && "error" in body) {
      const error = (body as { error?: unknown }).error;
      if (typeof error === "object" && error !== null) {
        const record = error as { code?: unknown; message?: unknown };
        if (typeof record.code === "string") code = record.code;
        if (typeof record.message === "string") message = record.message;
      }
    }
  } catch {
    // Keep the status-based fallback message.
  }
  if (code === "unauthorized") {
    message = "T3 登录鉴权失败，请刷新页面或重新登录后重试。";
  } else if (code === "forbidden") {
    message = "当前会话缺少操作权限，无法访问本机技能服务。";
  } else if (code === "not_local_environment") {
    message = "此配置仅在运行工作台 Sidecar 的本机环境可用。";
  } else if (code === "magpie_skill_not_found") {
    message =
      "Magpie 未在该仓库中识别到该 Skill，可关闭「安装到 Magpie 资源库」后直接安装到当前智能体。";
  } else if (code === "magpie_http_error") {
    message = `Magpie 安装请求被拒绝（${message}），请重试或关闭「安装到 Magpie 资源库」直接安装。`;
  }
  return new WorkbenchRequestError(code, message, response.status);
}

const DEFAULT_REQUEST_TIMEOUT_MS = 25_000;
const SEARCH_REQUEST_TIMEOUT_MS = 15_000;
const INSTALL_REQUEST_TIMEOUT_MS = 90_000;

async function requestJson<T>(
  path: string,
  init: RequestInit = {},
  timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
): Promise<T> {
  const timeoutController = new AbortController();
  let timedOut = false;
  const externalSignal = init.signal;
  const onExternalAbort = () => timeoutController.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      timeoutController.abort();
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }
  const timer = globalThis.setTimeout(() => {
    timedOut = true;
    timeoutController.abort();
  }, timeoutMs);

  let response: Response;
  try {
    response = await fetch(`${WORKBENCH_BASE}${path}`, {
      ...init,
      signal: timeoutController.signal,
      credentials: "include",
      headers: {
        accept: "application/json",
        ...(init.body === undefined ? {} : { "content-type": "application/json" }),
        ...(init.headers as Record<string, string> | undefined),
      },
    });
  } catch {
    globalThis.clearTimeout(timer);
    externalSignal?.removeEventListener("abort", onExternalAbort);
    if (timedOut) {
      throw new WorkbenchRequestError("request_timeout", "请求超时，请检查网络后重试。", 0);
    }
    throw new WorkbenchRequestError(
      "workbench_unreachable",
      "本机技能服务不可达，请确认 Sidecar 正在运行。",
      0,
    );
  }
  globalThis.clearTimeout(timer);
  externalSignal?.removeEventListener("abort", onExternalAbort);
  if (!response.ok) throw await readError(response);
  return (await response.json()) as T;
}

let healthCache: { readonly at: number; readonly value: WorkbenchHealth | null } | null = null;
let healthInflight: Promise<WorkbenchHealth | null> | null = null;

export function resetWorkbenchHealthCache(): void {
  healthCache = null;
  healthInflight = null;
}

export function getCachedWorkbenchHealth(now = Date.now()): WorkbenchHealth | null | undefined {
  if (healthCache === null) return undefined;
  const ttl = healthCache.value === null ? HEALTH_FAILURE_TTL_MS : HEALTH_TTL_MS;
  return healthCache.at + ttl > now ? healthCache.value : undefined;
}

export async function fetchWorkbenchHealth(): Promise<WorkbenchHealth | null> {
  const cached = getCachedWorkbenchHealth();
  if (cached !== undefined) return cached;
  if (healthInflight !== null) return healthInflight;
  const pending = (async (): Promise<WorkbenchHealth | null> => {
    try {
      const response = await fetch(`${WORKBENCH_BASE}/health`, {
        credentials: "include",
        headers: { accept: "application/json" },
      });
      if (!response.ok) return null;
      const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
      if (!contentType.includes("json")) return null;
      const body = (await response.json()) as Partial<WorkbenchHealth> | null;
      if (
        body === null ||
        typeof body !== "object" ||
        body.ok !== true ||
        typeof body.pid !== "number"
      ) {
        return null;
      }
      return {
        ok: true,
        pid: body.pid,
        uptimeMs: typeof body.uptimeMs === "number" ? body.uptimeMs : 0,
        localEnvironmentId:
          typeof body.localEnvironmentId === "string" ? body.localEnvironmentId : null,
      };
    } catch {
      return null;
    }
  })();
  healthInflight = pending;
  try {
    const value = await pending;
    healthCache = { at: Date.now(), value };
    return value;
  } finally {
    healthInflight = null;
  }
}

export async function fetchWorkbenchTargets(input: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly signal?: AbortSignal | undefined;
}): Promise<WorkbenchTargets> {
  return requestJson<WorkbenchTargets>("/skills/targets", {
    method: "POST",
    body: JSON.stringify({
      environmentId: input.environmentId,
      instanceId: input.instanceId,
    }),
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  });
}

export async function searchWorkbenchSkills(input: {
  readonly query: string;
  readonly limit?: number | undefined;
  readonly signal?: AbortSignal | undefined;
}): Promise<WorkbenchSearchResult> {
  const params = new URLSearchParams({ q: input.query });
  if (input.limit !== undefined) params.set("limit", String(input.limit));
  return requestJson<WorkbenchSearchResult>(
    `/skills/search?${params.toString()}`,
    {
      method: "GET",
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    },
    SEARCH_REQUEST_TIMEOUT_MS,
  );
}

export async function previewWorkbenchSkill(input: {
  readonly source: string;
  readonly skillId: string;
  readonly signal?: AbortSignal | undefined;
}): Promise<WorkbenchPreview> {
  return requestJson<WorkbenchPreview>("/skills/preview", {
    method: "POST",
    body: JSON.stringify({ source: input.source, skillId: input.skillId }),
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  });
}

export async function readWorkbenchSkillFile(input: {
  readonly source: string;
  readonly commitSha: string;
  readonly skillPath: string;
  readonly filePath: string;
  readonly signal?: AbortSignal | undefined;
}): Promise<{ readonly filePath: string; readonly content: string }> {
  return requestJson<{ readonly filePath: string; readonly content: string }>("/skills/file", {
    method: "POST",
    body: JSON.stringify({
      source: input.source,
      commitSha: input.commitSha,
      skillPath: input.skillPath,
      filePath: input.filePath,
    }),
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  });
}

export async function translateWorkbenchSkillFile(input: {
  readonly environmentId: EnvironmentId;
  readonly source: string;
  readonly commitSha: string;
  readonly skillPath: string;
  readonly filePath: string;
  readonly content: string;
  readonly frontmatter?: ReadonlyArray<WorkbenchFrontmatterEntry> | undefined;
  readonly description?: string | undefined;
  readonly signal?: AbortSignal | undefined;
}): Promise<{
  readonly translated: string;
  readonly translatedFrontmatter?: Readonly<Record<string, string>>;
  readonly cached: boolean;
}> {
  return requestJson<{
    readonly translated: string;
    readonly translatedFrontmatter?: Readonly<Record<string, string>>;
    readonly cached: boolean;
  }>(
    "/skills/translate",
    {
      method: "POST",
      body: JSON.stringify({
        environmentId: input.environmentId,
        source: input.source,
        commitSha: input.commitSha,
        skillPath: input.skillPath,
        filePath: input.filePath,
        content: input.content,
        ...(input.frontmatter && input.frontmatter.length > 0
          ? { frontmatter: input.frontmatter }
          : {}),
        ...(input.description ? { description: input.description } : {}),
      }),
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    },
    50_000,
  );
}

export async function checkWorkbenchConflict(input: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly targetMode: WorkbenchTargetMode;
  readonly source: string;
  readonly skillId: string;
  readonly commitSha?: string | undefined;
  readonly signal?: AbortSignal | undefined;
}): Promise<WorkbenchConflict> {
  return requestJson<WorkbenchConflict>("/skills/check-conflict", {
    method: "POST",
    body: JSON.stringify({
      environmentId: input.environmentId,
      instanceId: input.instanceId,
      targetMode: input.targetMode,
      source: input.source,
      skillId: input.skillId,
      ...(input.commitSha === undefined ? {} : { commitSha: input.commitSha }),
    }),
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  });
}

export async function installWorkbenchSkill(input: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly targetMode: WorkbenchTargetMode;
  readonly source: string;
  readonly skillId: string;
  readonly commitSha: string;
  readonly resolution: WorkbenchResolution;
  readonly manualOnly?: boolean | undefined;
}): Promise<WorkbenchInstallResult> {
  return requestJson<WorkbenchInstallResult>(
    "/skills/install",
    {
      method: "POST",
      body: JSON.stringify({
        environmentId: input.environmentId,
        instanceId: input.instanceId,
        targetMode: input.targetMode,
        source: input.source,
        skillId: input.skillId,
        commitSha: input.commitSha,
        resolution: input.resolution,
        ...(input.manualOnly === undefined ? {} : { manualOnly: input.manualOnly }),
      }),
    },
    INSTALL_REQUEST_TIMEOUT_MS,
  );
}
