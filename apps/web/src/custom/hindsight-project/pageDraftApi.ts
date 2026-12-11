import {
  WorkbenchApiError,
  describeWorkbenchError,
  type HindsightPageTriggerData,
} from "../workbench/api";
import type { ProjectCustomPagePreviewResponseData } from "./api";
import type { FolderOption } from "./ProjectCustomPageDialog";

const HINDSIGHT_BASE = "/api/workbench/hindsight";

interface HindsightPageDraftData {
  readonly id: string;
  readonly mode: "create" | "edit";
  readonly bankId: string | null;
  readonly workspaceRoot: string | null;
  readonly pageId: string | null;
  readonly mentalModelId: string | null;
  readonly name: string;
  readonly parentId: string | null;
  readonly newFolderName: string | null;
  readonly sourceQuery: string;
  readonly consultScenario: string;
  readonly globalConsult?: boolean | null;
  readonly tags: readonly string[];
  readonly maxTokens: number | null;
  readonly trigger: HindsightPageTriggerData | null;
  readonly preview: ProjectCustomPagePreviewResponseData | null;
  readonly createdAt: string | null;
  readonly appliedAt: string | null;
  readonly appliedPageId: string | null;
  readonly summary: string | null;
}

interface ProjectPageDraftCurrentPageData {
  readonly id: string;
  readonly mentalModelId: string | null;
  readonly name: string;
  readonly parentId: string | null;
  readonly folderPath: string;
  readonly sourceQuery: string;
  readonly consultScenario: string;
  readonly globalConsult?: boolean;
  readonly tags: readonly string[];
  readonly maxTokens: number | null;
  readonly trigger?: HindsightPageTriggerData | null;
  readonly lastRefreshedAt: string | null;
}

export interface ProjectPageDraftResponseData {
  readonly draft: HindsightPageDraftData;
  readonly bankId: string | null;
  readonly workspaceRoot: string | null;
  readonly folderOptions: readonly FolderOption[];
  readonly currentPage: ProjectPageDraftCurrentPageData | null;
  readonly currentPageWarning?: string;
}

const appliedDraftIds = new Set<string>();
const appliedDraftListeners = new Set<() => void>();

export function isDraftApplied(draftId: string): boolean {
  return appliedDraftIds.has(draftId);
}

export function subscribeDraftApplied(listener: () => void): () => void {
  appliedDraftListeners.add(listener);
  return () => {
    appliedDraftListeners.delete(listener);
  };
}

export function recordDraftApplied(draftId: string): void {
  if (appliedDraftIds.has(draftId)) return;
  appliedDraftIds.add(draftId);
  for (const listener of appliedDraftListeners) {
    listener();
  }
}

async function requestDraftJson<T>(path: string, init: RequestInit = {}): Promise<T> {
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
    if (error instanceof DOMException && error.name === "AbortError") throw error;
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
        message = `服务暂时不可用（HTTP ${String(response.status)}），请确认工作台 Sidecar 正常运行。`;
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

export async function fetchProjectPageDraft(input: {
  readonly environmentId: string;
  readonly draftId: string;
  readonly workspaceRoot?: string | null;
  readonly signal?: AbortSignal;
}): Promise<ProjectPageDraftResponseData> {
  const params = new URLSearchParams({
    environmentId: input.environmentId,
    draftId: input.draftId,
  });
  if (input.workspaceRoot?.trim()) {
    params.set("workspaceRoot", input.workspaceRoot.trim());
  }
  return requestDraftJson<ProjectPageDraftResponseData>(
    `/project/page-draft?${params.toString()}`,
    {
      method: "GET",
      ...(input.signal ? { signal: input.signal } : {}),
    },
  );
}

export async function markProjectPageDraftApplied(input: {
  readonly environmentId: string;
  readonly draftId: string;
  readonly pageId?: string | null;
  readonly name?: string | null;
}): Promise<{ readonly draft: HindsightPageDraftData }> {
  const result = await requestDraftJson<{ readonly draft: HindsightPageDraftData }>(
    "/project/page-draft/apply",
    {
      method: "POST",
      body: JSON.stringify({
        environmentId: input.environmentId,
        draftId: input.draftId,
        ...(input.pageId ? { pageId: input.pageId } : {}),
        ...(input.name ? { name: input.name } : {}),
      }),
    },
  );
  recordDraftApplied(input.draftId);
  return result;
}
