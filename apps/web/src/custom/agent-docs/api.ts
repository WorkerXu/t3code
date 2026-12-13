import { WorkbenchApiError, describeWorkbenchError } from "../workbench/api";

const AGENT_DOCS_BASE = "/api/workbench/agent-docs";

export interface AgentDocFrontmatter {
  readonly title: string | null;
  readonly description: string | null;
  readonly triggers: readonly string[];
  readonly scope: string | null;
}

export interface AgentDocFileSummary {
  readonly path: string;
  readonly readOnly: boolean;
  readonly sizeBytes: number;
  readonly mtimeMs: number;
  readonly title: string | null;
  readonly description: string | null;
  readonly triggers: readonly string[];
  readonly scope: string | null;
}

export interface AgentDocsOverviewResponse {
  readonly repoDir: string;
  readonly defaultRepoDir: string;
  readonly exists: boolean;
  readonly isWorktree: boolean;
  readonly branch: string | null;
  readonly dirty: boolean;
  readonly dirtyCount: number;
  readonly remoteUrl: string | null;
  readonly files: readonly AgentDocFileSummary[];
}

export interface AgentDocFileDetail {
  readonly path: string;
  readonly content: string;
  readonly sizeBytes: number;
  readonly mtimeMs: number;
  readonly readOnly: boolean;
  readonly frontmatter: AgentDocFrontmatter;
}

export interface AgentDocsCheckIssue {
  readonly file: string;
  readonly rule: string;
  readonly message: string;
}

export interface AgentDocsCheckResult {
  readonly ok: boolean;
  readonly checkedFiles: number;
  readonly indexUpdated: boolean;
  readonly errors: readonly AgentDocsCheckIssue[];
  readonly warnings: readonly AgentDocsCheckIssue[];
}

interface AgentDocFileWriteResponse {
  readonly file: AgentDocFileDetail;
  readonly checkResult: AgentDocsCheckResult | null;
}

interface AgentDocFileDeleteResponse {
  readonly deleted: true;
  readonly path: string;
  readonly checkResult: AgentDocsCheckResult | null;
}

interface AgentDocsDoctorCheck {
  readonly id: string;
  readonly label: string;
  readonly status: "ok" | "warn" | "error";
  readonly detail: string;
  readonly target?: string;
}

export interface AgentDocsDoctorResult {
  readonly ok: boolean;
  readonly repoDir: string;
  readonly agentsPath: string;
  readonly checks: readonly AgentDocsDoctorCheck[];
}

interface AgentDocsFixSymlinksItem {
  readonly target: string;
  readonly action: "already_ok" | "created" | "updated" | "backed_up_and_linked";
  readonly backupPath?: string;
}

interface AgentDocsFixSymlinksResponse {
  readonly fixed: readonly AgentDocsFixSymlinksItem[];
  readonly doctor: AgentDocsDoctorResult;
}

interface AgentDocsGitDirtyFile {
  readonly status: string;
  readonly path: string;
}

interface AgentDocsGitCommit {
  readonly sha: string;
  readonly shortSha: string;
  readonly subject: string;
  readonly date: string;
  readonly author: string;
}

export interface AgentDocsGitStatusResponse {
  readonly branch: string | null;
  readonly isWorktree: boolean;
  readonly dirtyFiles: readonly AgentDocsGitDirtyFile[];
  readonly diffStat: string;
  readonly diffPreview: string;
  readonly commits: readonly AgentDocsGitCommit[];
}

interface AgentDocsGitCommitResponse {
  readonly committed: boolean;
  readonly sha: string | null;
  readonly shortSha: string | null;
  readonly pushed: boolean;
  readonly checkResult: AgentDocsCheckResult | null;
}

interface AgentDocsTranslateResponse {
  readonly translated: string;
  readonly cached: boolean;
  readonly alreadyChinese: boolean;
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
  readonly sourceUrl: string | null;
  readonly manual: boolean;
  readonly kind: string | null;
  readonly agents: readonly string[];
  readonly path: string | null;
  readonly skillMdPath: string | null;
}

export interface MagpieSkillsOverview {
  readonly available: boolean;
  readonly reason: string | null;
  readonly sharedSkills: boolean;
  readonly skillRouter: boolean;
  readonly knownAgents: readonly string[];
  readonly knownAgentItems: readonly MagpieAgentInfo[];
  readonly groups: readonly string[];
  readonly skills: readonly MagpieSkillItem[];
}

interface SetMagpieSkillAgentsResult {
  readonly name: string;
  readonly agents: readonly string[];
  readonly skill: MagpieSkillItem | null;
  readonly overview: MagpieSkillsOverview;
}

export class AgentDocsCommitCheckError extends WorkbenchApiError {
  readonly checkResult: AgentDocsCheckResult | null;
  readonly errors: readonly AgentDocsCheckIssue[];

  constructor(
    message: string,
    errors: readonly AgentDocsCheckIssue[],
    checkResult: AgentDocsCheckResult | null,
  ) {
    super("check_failed", message, 400);
    this.name = "AgentDocsCommitCheckError";
    this.errors = errors;
    this.checkResult = checkResult;
  }
}

export function isAgentDocsAbortError(error: unknown): boolean {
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
  if (status === 401 || status === 403) return "无权限访问统一文档库接口，请刷新登录状态。";
  if (status === 404) return "目标文档或仓库不存在。";
  if (status === 409) return "文档状态已变化或已存在，请刷新后重试。";
  if (status === 413) return "文档超过 512 KB 上限，无法保存。";
  if (status >= 500) return `本地工作台服务暂不可用（HTTP ${String(status)}）。`;
  return `请求失败（HTTP ${String(status)}）。`;
}

async function parseErrorResponse(response: Response): Promise<WorkbenchApiError> {
  let code = "workbench_error";
  let message: string | undefined;
  let parsedBody: Record<string, unknown> | null = null;
  try {
    const body: unknown = await response.json();
    if (typeof body === "object" && body !== null && !Array.isArray(body)) {
      parsedBody = body as Record<string, unknown>;
      const record = parsedBody as { code?: unknown; error?: unknown; message?: unknown };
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

  if (code === "check_failed" && parsedBody) {
    const rawErrors = Array.isArray(parsedBody.errors)
      ? (parsedBody.errors as AgentDocsCheckIssue[])
      : [];
    const rawCheck =
      typeof parsedBody.checkResult === "object" && parsedBody.checkResult !== null
        ? (parsedBody.checkResult as AgentDocsCheckResult)
        : null;
    return new AgentDocsCommitCheckError(
      message ?? "硬校验未通过，已拒绝提交。",
      rawErrors,
      rawCheck,
    );
  }

  return new WorkbenchApiError(code, describeWorkbenchError(code, message), response.status);
}

async function requestAgentDocsJson<T>(path: string, init: RequestInit = {}): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${AGENT_DOCS_BASE}${path}`, {
      ...init,
      credentials: "include",
      headers: {
        accept: "application/json",
        ...(init.body === undefined ? {} : { "content-type": "application/json" }),
        ...(init.headers as Record<string, string> | undefined),
      },
    });
  } catch (error) {
    if (isAgentDocsAbortError(error)) {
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

export async function fetchAgentDocsOverview(
  environmentId: string,
  repoDir?: string | null,
  signal?: AbortSignal,
): Promise<AgentDocsOverviewResponse> {
  const params = new URLSearchParams({ environmentId });
  if (repoDir) params.set("repoDir", repoDir);
  return requestAgentDocsJson<AgentDocsOverviewResponse>(`/overview?${params.toString()}`, {
    method: "GET",
    ...(signal ? { signal } : {}),
  });
}

export async function fetchAgentDocFile(
  input: {
    readonly environmentId: string;
    readonly path: string;
    readonly repoDir?: string | null;
  },
  signal?: AbortSignal,
): Promise<AgentDocFileDetail> {
  const params = new URLSearchParams({
    environmentId: input.environmentId,
    path: input.path,
  });
  if (input.repoDir) params.set("repoDir", input.repoDir);
  return requestAgentDocsJson<AgentDocFileDetail>(`/file?${params.toString()}`, {
    method: "GET",
    ...(signal ? { signal } : {}),
  });
}

export async function writeAgentDocFile(input: {
  readonly environmentId: string;
  readonly path: string;
  readonly content: string;
  readonly repoDir?: string | null;
  readonly expectedMtimeMs?: number | null;
  readonly force?: boolean;
}): Promise<AgentDocFileWriteResponse> {
  return requestAgentDocsJson<AgentDocFileWriteResponse>("/file", {
    method: "PUT",
    body: JSON.stringify({
      environmentId: input.environmentId,
      path: input.path,
      content: input.content,
      ...(input.repoDir ? { repoDir: input.repoDir } : {}),
      ...(input.expectedMtimeMs !== undefined ? { expectedMtimeMs: input.expectedMtimeMs } : {}),
      ...(input.force === true ? { force: true } : {}),
    }),
  });
}

export async function createAgentDocFile(input: {
  readonly environmentId: string;
  readonly path: string;
  readonly title?: string;
  readonly description?: string;
  readonly scope?: string;
  readonly triggers?: readonly string[];
  readonly content?: string;
  readonly repoDir?: string | null;
}): Promise<AgentDocFileWriteResponse> {
  return requestAgentDocsJson<AgentDocFileWriteResponse>("/file", {
    method: "POST",
    body: JSON.stringify({
      environmentId: input.environmentId,
      path: input.path,
      ...(input.title ? { title: input.title } : {}),
      ...(input.description ? { description: input.description } : {}),
      ...(input.scope ? { scope: input.scope } : {}),
      ...(input.triggers && input.triggers.length > 0 ? { triggers: input.triggers } : {}),
      ...(input.content !== undefined ? { content: input.content } : {}),
      ...(input.repoDir ? { repoDir: input.repoDir } : {}),
    }),
  });
}

export async function deleteAgentDocFile(input: {
  readonly environmentId: string;
  readonly path: string;
  readonly repoDir?: string | null;
}): Promise<AgentDocFileDeleteResponse> {
  return requestAgentDocsJson<AgentDocFileDeleteResponse>("/file", {
    method: "DELETE",
    body: JSON.stringify({
      environmentId: input.environmentId,
      path: input.path,
      ...(input.repoDir ? { repoDir: input.repoDir } : {}),
    }),
  });
}

export async function runAgentDocsCheck(input: {
  readonly environmentId: string;
  readonly repoDir?: string | null;
  readonly write?: boolean;
}): Promise<AgentDocsCheckResult> {
  return requestAgentDocsJson<AgentDocsCheckResult>("/check", {
    method: "POST",
    body: JSON.stringify({
      environmentId: input.environmentId,
      ...(input.repoDir ? { repoDir: input.repoDir } : {}),
      write: input.write === true,
    }),
  });
}

export async function fetchAgentDocsDoctor(
  environmentId: string,
  signal?: AbortSignal,
): Promise<AgentDocsDoctorResult> {
  const params = new URLSearchParams({ environmentId });
  return requestAgentDocsJson<AgentDocsDoctorResult>(`/doctor?${params.toString()}`, {
    method: "GET",
    ...(signal ? { signal } : {}),
  });
}

export async function fixAgentDocsSymlinks(
  environmentId: string,
): Promise<AgentDocsFixSymlinksResponse> {
  return requestAgentDocsJson<AgentDocsFixSymlinksResponse>("/fix-symlinks", {
    method: "POST",
    body: JSON.stringify({ environmentId }),
  });
}

export async function fetchAgentDocsGitStatus(
  environmentId: string,
  repoDir?: string | null,
  signal?: AbortSignal,
): Promise<AgentDocsGitStatusResponse> {
  const params = new URLSearchParams({ environmentId });
  if (repoDir) params.set("repoDir", repoDir);
  return requestAgentDocsJson<AgentDocsGitStatusResponse>(`/git-status?${params.toString()}`, {
    method: "GET",
    ...(signal ? { signal } : {}),
  });
}

export async function commitAgentDocsGit(input: {
  readonly environmentId: string;
  readonly repoDir?: string | null;
  readonly message: string;
  readonly push?: boolean;
}): Promise<AgentDocsGitCommitResponse> {
  return requestAgentDocsJson<AgentDocsGitCommitResponse>("/git-commit", {
    method: "POST",
    body: JSON.stringify({
      environmentId: input.environmentId,
      ...(input.repoDir ? { repoDir: input.repoDir } : {}),
      message: input.message,
      push: input.push === true,
    }),
  });
}

export async function translateAgentDoc(
  input: {
    readonly environmentId: string;
    readonly content: string;
  },
  signal?: AbortSignal,
): Promise<AgentDocsTranslateResponse> {
  return requestAgentDocsJson<AgentDocsTranslateResponse>("/translate", {
    method: "POST",
    body: JSON.stringify({
      environmentId: input.environmentId,
      content: input.content,
    }),
    ...(signal ? { signal } : {}),
  });
}

export async function fetchMagpieSkillsOverview(
  environmentId: string,
  signal?: AbortSignal,
): Promise<MagpieSkillsOverview> {
  const params = new URLSearchParams({ environmentId });
  return requestAgentDocsJson<MagpieSkillsOverview>(`/magpie/overview?${params.toString()}`, {
    method: "GET",
    ...(signal ? { signal } : {}),
  });
}

export async function setMagpieSkillAgents(input: {
  readonly environmentId: string;
  readonly name: string;
  readonly agents: readonly string[];
}): Promise<SetMagpieSkillAgentsResult> {
  return requestAgentDocsJson<SetMagpieSkillAgentsResult>("/magpie/skill-agents", {
    method: "PUT",
    body: JSON.stringify({
      environmentId: input.environmentId,
      name: input.name,
      agents: input.agents,
    }),
  });
}
