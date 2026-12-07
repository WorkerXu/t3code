import { WorkbenchApiError, describeWorkbenchError } from "../workbench/api";

const FS_PICKER_BASE = "/api/workbench/fs-picker";

export type FsPickerMode = "directory" | "file" | "both";
export type FsPickerSortField = "name" | "mtime" | "size";
export type FsPickerSortOrder = "asc" | "desc";
type FsEntryKind = "directory" | "file" | "symlink";
type FsEntryTargetKind = "directory" | "file" | "unknown";

export interface FsPickerRootData {
  readonly id: "project" | "home" | "desktop" | "downloads" | "documents";
  readonly label: string;
  readonly path: string;
}

export interface FsPickerRootsData {
  readonly roots: readonly FsPickerRootData[];
  readonly homeDir: string;
  readonly sep: string;
}

export interface FsPickerEntryData {
  readonly name: string;
  readonly path: string;
  readonly kind: FsEntryKind;
  readonly targetKind: FsEntryTargetKind;
  readonly isHidden: boolean;
  readonly size: number;
  readonly mtimeMs: number;
  readonly extension: string;
  readonly isGitRepo: boolean;
}

export interface FsPickerListData {
  readonly dir: string;
  readonly parentDir: string | null;
  readonly entries: readonly FsPickerEntryData[];
  readonly totalCount: number;
  readonly truncated: boolean;
}

export interface FsPickerPreviewData {
  readonly path: string;
  readonly name: string;
  readonly kind: FsEntryKind;
  readonly targetKind: FsEntryTargetKind;
  readonly size: number;
  readonly mtimeMs: number;
  readonly isGitRepo: boolean;
  readonly gitBranch: string | null;
  readonly childCount: number | null;
  readonly childCountMore: boolean;
  readonly previewKind: "text" | "readme" | "binary" | "directory" | "unreadable";
  readonly previewText: string | null;
  readonly truncated: boolean;
}

export interface FsPickerSearchItemData {
  readonly path: string;
  readonly relativePath: string;
  readonly name: string;
  readonly kind: FsEntryKind;
  readonly targetKind: FsEntryTargetKind;
  readonly isGitRepo: boolean;
  readonly size: number;
  readonly mtimeMs: number;
  readonly score: number;
  readonly snippet?: string | null;
  readonly reason?: string | null;
}

export interface FsPickerSearchData {
  readonly items: readonly FsPickerSearchItemData[];
  readonly truncated: boolean;
  readonly durationMs: number;
  readonly semantic: boolean;
  readonly degraded: boolean;
  readonly degradedReason?: string | null;
}

async function requestFsPickerJson<T>(path: string, init: RequestInit = {}): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${FS_PICKER_BASE}${path}`, {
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
    throw new WorkbenchApiError("workbench_unreachable", "无法连接本机文件服务", 0);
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
        message = "文件服务暂时不可用";
      }
    }
    throw new WorkbenchApiError(code, message ?? describeWorkbenchError(code), response.status);
  }

  const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
  if (!contentType.includes("json")) {
    throw new WorkbenchApiError(
      "workbench_unreachable",
      "当前连接未接入本机工作台服务，无法使用文件选择器。",
      response.status,
    );
  }

  try {
    return (await response.json()) as T;
  } catch {
    throw new WorkbenchApiError("invalid_response", "返回数据格式无效", response.status);
  }
}

export async function fetchFsPickerRoots(input: {
  readonly environmentId: string;
  readonly projectCwd?: string | null;
  readonly signal?: AbortSignal;
}): Promise<FsPickerRootsData> {
  const params = new URLSearchParams({ environmentId: input.environmentId });
  if (input.projectCwd && input.projectCwd.trim().length > 0) {
    params.set("projectCwd", input.projectCwd.trim());
  }
  return requestFsPickerJson<FsPickerRootsData>(`/roots?${params.toString()}`, {
    method: "GET",
    ...(input.signal ? { signal: input.signal } : {}),
  });
}

export async function fetchFsPickerList(input: {
  readonly environmentId: string;
  readonly dir?: string;
  readonly showHidden?: boolean;
  readonly sort?: FsPickerSortField;
  readonly order?: FsPickerSortOrder;
  readonly signal?: AbortSignal;
}): Promise<FsPickerListData> {
  const params = new URLSearchParams({ environmentId: input.environmentId });
  if (input.dir && input.dir.trim().length > 0) params.set("dir", input.dir);
  params.set("showHidden", input.showHidden ? "1" : "0");
  params.set("sort", input.sort ?? "name");
  params.set("order", input.order ?? "asc");
  return requestFsPickerJson<FsPickerListData>(`/list?${params.toString()}`, {
    method: "GET",
    ...(input.signal ? { signal: input.signal } : {}),
  });
}

export async function fetchFsPickerPreview(input: {
  readonly environmentId: string;
  readonly path: string;
  readonly signal?: AbortSignal;
}): Promise<FsPickerPreviewData> {
  const params = new URLSearchParams({
    environmentId: input.environmentId,
    path: input.path,
  });
  return requestFsPickerJson<FsPickerPreviewData>(`/preview?${params.toString()}`, {
    method: "GET",
    ...(input.signal ? { signal: input.signal } : {}),
  });
}

export async function searchFsPicker(input: {
  readonly environmentId: string;
  readonly rootDir: string;
  readonly query: string;
  readonly mode: FsPickerMode;
  readonly semantic?: boolean;
  readonly includeHidden?: boolean;
  readonly limit?: number;
  readonly signal?: AbortSignal;
}): Promise<FsPickerSearchData> {
  return requestFsPickerJson<FsPickerSearchData>("/search", {
    method: "POST",
    body: JSON.stringify({
      environmentId: input.environmentId,
      rootDir: input.rootDir,
      query: input.query,
      mode: input.mode,
      semantic: input.semantic === true,
      includeHidden: input.includeHidden === true,
      ...(input.limit !== undefined ? { limit: input.limit } : {}),
    }),
    ...(input.signal ? { signal: input.signal } : {}),
  });
}

export interface FsPickerDeleteDirData {
  readonly deletedPath: string;
  readonly parentDir: string;
}

export async function createFsPickerDirectory(input: {
  readonly environmentId: string;
  readonly parentDir: string;
  readonly name: string;
  readonly signal?: AbortSignal;
}): Promise<{ readonly entry: FsPickerEntryData }> {
  return requestFsPickerJson<{ readonly entry: FsPickerEntryData }>("/mkdir", {
    method: "POST",
    body: JSON.stringify({
      environmentId: input.environmentId,
      parentDir: input.parentDir,
      name: input.name,
    }),
    ...(input.signal ? { signal: input.signal } : {}),
  });
}

export async function deleteFsPickerDirectory(input: {
  readonly environmentId: string;
  readonly path: string;
  readonly projectCwd?: string | null;
  readonly signal?: AbortSignal;
}): Promise<FsPickerDeleteDirData> {
  return requestFsPickerJson<FsPickerDeleteDirData>("/rmdir", {
    method: "POST",
    body: JSON.stringify({
      environmentId: input.environmentId,
      path: input.path,
      confirm: true,
      ...(input.projectCwd && input.projectCwd.trim().length > 0
        ? { projectCwd: input.projectCwd.trim() }
        : {}),
    }),
    ...(input.signal ? { signal: input.signal } : {}),
  });
}
