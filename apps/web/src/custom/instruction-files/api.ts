import { WorkbenchApiError, describeWorkbenchError } from "../workbench/api";

const INSTRUCTION_FILES_BASE = "/api/workbench/instruction-files";

export const INSTRUCTION_FILE_NAMES = ["AGENTS.md", "CLAUDE.md", "GEMINI.md"] as const;

export type InstructionFileName = (typeof INSTRUCTION_FILE_NAMES)[number];

export type InstructionFilesScope = "directory" | "global";

export type InstructionFileKind = "missing" | "file" | "symlink" | "broken_symlink" | "other";

export interface InstructionFileEntryData {
  readonly name: InstructionFileName;
  readonly path: string;
  readonly exists: boolean;
  readonly kind: InstructionFileKind;
  readonly symlinkTarget: string | null;
  readonly resolvedPath: string | null;
  readonly symlinksToAgents: boolean;
  readonly includesAgentsDirective: boolean;
  readonly content: string;
  readonly sizeBytes: number;
  readonly mtimeMs: number | null;
  readonly targetMtimeMs: number | null;
  readonly tooLarge: boolean;
  readonly error: string | null;
}

export interface InstructionFilesInspectData {
  readonly scope: InstructionFilesScope;
  readonly dir: string | null;
  readonly resolvedDir: string | null;
  readonly files: readonly InstructionFileEntryData[];
}

export interface InstructionScannedFileData {
  readonly relativeDir: string;
  readonly dir: string;
  readonly name: InstructionFileName;
  readonly path: string;
  readonly kind: "file" | "symlink";
  readonly symlinkTarget: string | null;
  readonly symlinksToAgents: boolean;
  readonly includesAgentsDirective: boolean;
  readonly content: string;
  readonly sizeBytes: number;
  readonly mtimeMs: number | null;
}

export interface InstructionFilesScanData {
  readonly dir: string;
  readonly dirExists: boolean;
  readonly files: readonly InstructionScannedFileData[];
}

export interface InstructionMarkdownCandidateData {
  readonly insertText: string;
  readonly name: string;
  readonly relativeDir: string;
  readonly path: string;
  readonly isInstructionFile: boolean;
}

export interface InstructionMarkdownListData {
  readonly scope: InstructionFilesScope;
  readonly dir: string | null;
  readonly files: readonly InstructionMarkdownCandidateData[];
}

export interface InstructionFileTranslateData {
  readonly translated: string;
  readonly cached: boolean;
  readonly alreadyChinese: boolean;
}

function readNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function fallbackHttpStatusMessage(status: number): string {
  if (status === 401 || status === 403) return "无权限访问本地规则文件接口，请刷新登录状态。";
  if (status === 404) return "目标目录或接口不存在。";
  if (status === 409) return "规则文件状态发生变化，请刷新后重试。";
  if (status === 413) return "文件内容超过 512 KB 上限，无法保存。";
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

async function requestInstructionFilesJson<T>(path: string, init: RequestInit = {}): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${INSTRUCTION_FILES_BASE}${path}`, {
      ...init,
      credentials: "include",
      headers: {
        accept: "application/json",
        ...(init.body === undefined ? {} : { "content-type": "application/json" }),
        ...(init.headers as Record<string, string> | undefined),
      },
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      throw error;
    }
    if (error instanceof Error && error.name === "AbortError") {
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

export function isAbortError(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === "AbortError") ||
    (error instanceof Error && error.name === "AbortError")
  );
}

export async function inspectInstructionFiles(
  input: {
    readonly environmentId: string;
    readonly scope: InstructionFilesScope;
    readonly dir?: string | null;
  },
  signal?: AbortSignal,
): Promise<InstructionFilesInspectData> {
  const params = new URLSearchParams({
    environmentId: input.environmentId,
    scope: input.scope,
  });
  if (input.scope === "directory" && input.dir) {
    params.set("dir", input.dir);
  }
  return await requestInstructionFilesJson<InstructionFilesInspectData>(
    `/inspect?${params.toString()}`,
    { method: "GET", ...(signal ? { signal } : {}) },
  );
}

export async function scanInstructionFiles(
  input: {
    readonly environmentId: string;
    readonly dir: string;
  },
  signal?: AbortSignal,
): Promise<InstructionFilesScanData> {
  const params = new URLSearchParams({
    environmentId: input.environmentId,
    dir: input.dir,
  });
  return await requestInstructionFilesJson<InstructionFilesScanData>(`/scan?${params.toString()}`, {
    method: "GET",
    ...(signal ? { signal } : {}),
  });
}

export async function listInstructionMarkdownFiles(
  input: {
    readonly environmentId: string;
    readonly scope: InstructionFilesScope;
    readonly dir?: string | null;
  },
  signal?: AbortSignal,
): Promise<InstructionMarkdownListData> {
  const params = new URLSearchParams({
    environmentId: input.environmentId,
    scope: input.scope,
  });
  if (input.scope === "directory" && input.dir) {
    params.set("dir", input.dir);
  }
  return await requestInstructionFilesJson<InstructionMarkdownListData>(
    `/markdown-files?${params.toString()}`,
    { method: "GET", ...(signal ? { signal } : {}) },
  );
}

export async function writeInstructionFile(input: {
  readonly environmentId: string;
  readonly scope: InstructionFilesScope;
  readonly dir?: string | null;
  readonly file: InstructionFileName;
  readonly content: string;
  readonly expectedMtimeMs?: number | null;
  readonly force?: boolean;
}): Promise<InstructionFilesInspectData> {
  return await requestInstructionFilesJson<InstructionFilesInspectData>("/write", {
    method: "PUT",
    body: JSON.stringify({
      environmentId: input.environmentId,
      scope: input.scope,
      ...(input.scope === "directory" && input.dir ? { dir: input.dir } : {}),
      file: input.file,
      content: input.content,
      ...(input.expectedMtimeMs !== undefined ? { expectedMtimeMs: input.expectedMtimeMs } : {}),
      ...(input.force === true ? { force: true } : {}),
    }),
  });
}

export async function unlinkInstructionFileSymlink(input: {
  readonly environmentId: string;
  readonly scope: InstructionFilesScope;
  readonly dir?: string | null;
  readonly file: InstructionFileName;
  readonly copyContent?: boolean;
}): Promise<InstructionFilesInspectData> {
  return await requestInstructionFilesJson<InstructionFilesInspectData>("/unlink", {
    method: "POST",
    body: JSON.stringify({
      environmentId: input.environmentId,
      scope: input.scope,
      ...(input.scope === "directory" && input.dir ? { dir: input.dir } : {}),
      file: input.file,
      copyContent: input.copyContent !== false,
    }),
  });
}

export async function translateInstructionFile(
  input: {
    readonly environmentId: string;
    readonly content: string;
  },
  signal?: AbortSignal,
): Promise<InstructionFileTranslateData> {
  return await requestInstructionFilesJson<InstructionFileTranslateData>("/translate", {
    method: "POST",
    body: JSON.stringify({
      environmentId: input.environmentId,
      content: input.content,
    }),
    ...(signal ? { signal } : {}),
  });
}
