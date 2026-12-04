import type { IncomingMessage, ServerResponse } from "node:http";

import { SidecarError } from "../errors.ts";
import { readJsonBody, readString, sendJson } from "../util.ts";
import { resolveProjectPageDraftPayload, type HindsightPageDraftStore } from "./pageDrafts.ts";
import type { ProjectMemoryService } from "./projectMemory.ts";

export interface ProjectMemoryRouteHelpers {
  readonly requireSessionScope: (
    scope: "orchestration:read" | "orchestration:operate",
  ) => Promise<string | null>;
  readonly requireLocalEnv: (environmentId: string) => Promise<void>;
  readonly requireJsonContentType: (request: IncomingMessage) => void;
}

function readOptionalStringArray(body: Record<string, unknown>, key: string): string[] | undefined {
  const value = body[key];
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) {
    throw new SidecarError("invalid_request", `"${key}" must be an array of strings.`, 400);
  }
  return value
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function readOptionalInt(body: Record<string, unknown>, key: string): number | undefined {
  const value = body[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new SidecarError("invalid_request", `"${key}" must be an integer.`, 400);
  }
  return value;
}

function readOptionalNullableId(
  body: Record<string, unknown>,
  key: string,
): string | null | undefined {
  if (!(key in body)) return undefined;
  const value = body[key];
  if (value === null) return null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  throw new SidecarError("invalid_request", `"${key}" must be a string or null.`, 400);
}

function watchDisconnect(response: ServerResponse): {
  readonly signal: AbortSignal;
  readonly cleanup: () => void;
} {
  const controller = new AbortController();
  const onClose = () => {
    if (!response.writableEnded) {
      controller.abort();
    }
  };
  response.on("close", onClose);
  return {
    signal: controller.signal,
    cleanup: () => response.off("close", onClose),
  };
}

function hasJsonContentType(request: IncomingMessage): boolean {
  const header = request.headers["content-type"];
  const value = typeof header === "string" ? header.split(";")[0]?.trim().toLowerCase() : "";
  return value === "application/json";
}

export async function handleProjectMemoryRoute(
  action: string,
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  projectMemory: ProjectMemoryService,
  helpers: ProjectMemoryRouteHelpers,
  pageDrafts?: HindsightPageDraftStore,
): Promise<void> {
  if (action === "project") {
    if (request.method !== "GET") {
      throw new SidecarError("method_not_allowed", "Use GET for hindsight project status.", 405);
    }
    await helpers.requireSessionScope("orchestration:read");
    const environmentId = url.searchParams.get("environmentId")?.trim();
    if (!environmentId) {
      throw new SidecarError("invalid_request", '"environmentId" is required.', 400);
    }
    await helpers.requireLocalEnv(environmentId);
    const workspaceRoot = url.searchParams.get("workspaceRoot")?.trim();
    if (!workspaceRoot) {
      throw new SidecarError("invalid_request", '"workspaceRoot" is required.', 400);
    }
    const repoPaths = url.searchParams
      .getAll("repoPath")
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
    const status = await projectMemory.getProjectStatus({
      workspaceRoot,
      repoPaths,
    });
    sendJson(response, 200, status);
    return;
  }

  if (action === "project/page-draft") {
    if (request.method !== "GET") {
      throw new SidecarError(
        "method_not_allowed",
        "Use GET for hindsight project/page-draft.",
        405,
      );
    }
    if (!pageDrafts) {
      throw new SidecarError(
        "service_unavailable",
        "Hindsight page drafts are not configured.",
        503,
      );
    }
    await helpers.requireSessionScope("orchestration:read");
    const environmentId = url.searchParams.get("environmentId")?.trim();
    if (!environmentId) {
      throw new SidecarError("invalid_request", '"environmentId" is required.', 400);
    }
    await helpers.requireLocalEnv(environmentId);
    const draftId = url.searchParams.get("draftId")?.trim() ?? "";
    if (!draftId) {
      throw new SidecarError("invalid_request", '"draftId" is required.', 400);
    }
    const workspaceRoot = url.searchParams.get("workspaceRoot")?.trim() || null;
    const disconnect = watchDisconnect(response);
    try {
      const payload = await resolveProjectPageDraftPayload({
        draftId,
        workspaceRoot,
        pageDrafts,
        projectMemory,
        signal: disconnect.signal,
      });
      sendJson(response, 200, payload);
    } finally {
      disconnect.cleanup();
    }
    return;
  }

  if (action === "project/page-draft/apply") {
    if (request.method !== "POST") {
      throw new SidecarError(
        "method_not_allowed",
        "Use POST for hindsight project/page-draft/apply.",
        405,
      );
    }
    if (!pageDrafts) {
      throw new SidecarError(
        "service_unavailable",
        "Hindsight page drafts are not configured.",
        503,
      );
    }
    await helpers.requireSessionScope("orchestration:operate");
    helpers.requireJsonContentType(request);
    const body = await readJsonBody(request);
    const environmentId = readString(body, "environmentId");
    if (!environmentId) {
      throw new SidecarError("invalid_request", '"environmentId" is required.', 400);
    }
    await helpers.requireLocalEnv(environmentId);
    const draftId = readString(body, "draftId") ?? "";
    if (!draftId) {
      throw new SidecarError("invalid_request", '"draftId" is required.', 400);
    }
    const pageId = readString(body, "pageId");
    const name = readString(body, "name");
    const draft = await pageDrafts.markApplied(draftId, {
      ...(pageId !== null ? { pageId } : {}),
      ...(name !== null ? { name } : {}),
    });
    sendJson(response, 200, { draft });
    return;
  }

  if (action === "project/page") {
    if (request.method !== "GET") {
      throw new SidecarError("method_not_allowed", "Use GET for hindsight project page.", 405);
    }
    await helpers.requireSessionScope("orchestration:read");
    const environmentId = url.searchParams.get("environmentId")?.trim();
    if (!environmentId) {
      throw new SidecarError("invalid_request", '"environmentId" is required.', 400);
    }
    await helpers.requireLocalEnv(environmentId);
    const bankId = url.searchParams.get("bankId")?.trim() || null;
    const workspaceRoot = url.searchParams.get("workspaceRoot")?.trim() || null;
    const pageId = url.searchParams.get("pageId")?.trim() || "";
    const disconnect = watchDisconnect(response);
    try {
      const detail = await projectMemory.getCustomPage({
        bankId,
        workspaceRoot,
        pageId,
        signal: disconnect.signal,
      });
      sendJson(response, 200, detail);
    } finally {
      disconnect.cleanup();
    }
    return;
  }

  if (action === "project/pages") {
    if (request.method === "GET") {
      await helpers.requireSessionScope("orchestration:read");
      const environmentId = url.searchParams.get("environmentId")?.trim();
      if (!environmentId) {
        throw new SidecarError("invalid_request", '"environmentId" is required.', 400);
      }
      await helpers.requireLocalEnv(environmentId);
      const bankId = url.searchParams.get("bankId")?.trim() || null;
      const workspaceRoot = url.searchParams.get("workspaceRoot")?.trim() || null;
      const disconnect = watchDisconnect(response);
      try {
        const result = await projectMemory.listCustomPages({
          bankId,
          workspaceRoot,
          signal: disconnect.signal,
        });
        sendJson(response, 200, result);
      } finally {
        disconnect.cleanup();
      }
      return;
    }

    if (request.method === "POST") {
      await helpers.requireSessionScope("orchestration:operate");
      helpers.requireJsonContentType(request);
      const body = await readJsonBody(request);
      const environmentId = readString(body, "environmentId");
      if (!environmentId) {
        throw new SidecarError("invalid_request", '"environmentId" is required.', 400);
      }
      await helpers.requireLocalEnv(environmentId);
      const bankId = readString(body, "bankId");
      const workspaceRoot = readString(body, "workspaceRoot");
      const name = readString(body, "name") ?? "";
      const sourceQuery = readString(body, "sourceQuery") ?? "";
      const parentId = readOptionalNullableId(body, "parentId");
      const consultScenario =
        typeof body.consultScenario === "string" ? body.consultScenario : undefined;
      const tags = readOptionalStringArray(body, "tags");
      const maxTokens = readOptionalInt(body, "maxTokens");
      const disconnect = watchDisconnect(response);
      try {
        const result = await projectMemory.createCustomPage(
          {
            ...(bankId !== null ? { bankId } : {}),
            ...(workspaceRoot !== null ? { workspaceRoot } : {}),
            name,
            sourceQuery,
            ...(parentId !== undefined ? { parentId } : {}),
            ...(consultScenario !== undefined ? { consultScenario } : {}),
            ...(tags !== undefined ? { tags } : {}),
            ...(maxTokens !== undefined ? { maxTokens } : {}),
          },
          disconnect.signal,
        );
        sendJson(response, 200, result);
      } finally {
        disconnect.cleanup();
      }
      return;
    }

    if (request.method === "PATCH") {
      await helpers.requireSessionScope("orchestration:operate");
      helpers.requireJsonContentType(request);
      const body = await readJsonBody(request);
      const environmentId = readString(body, "environmentId");
      if (!environmentId) {
        throw new SidecarError("invalid_request", '"environmentId" is required.', 400);
      }
      await helpers.requireLocalEnv(environmentId);
      const bankId = readString(body, "bankId");
      const workspaceRoot = readString(body, "workspaceRoot");
      const pageId = readString(body, "pageId") ?? "";
      const previousName = readString(body, "previousName") ?? undefined;
      const name = typeof body.name === "string" ? body.name : undefined;
      const parentId = readOptionalNullableId(body, "parentId");
      const sourceQuery = typeof body.sourceQuery === "string" ? body.sourceQuery : undefined;
      const consultScenario =
        typeof body.consultScenario === "string" ? body.consultScenario : undefined;
      const tags = readOptionalStringArray(body, "tags");
      const maxTokens = readOptionalInt(body, "maxTokens");
      const disconnect = watchDisconnect(response);
      try {
        const result = await projectMemory.updateCustomPage(
          {
            ...(bankId !== null ? { bankId } : {}),
            ...(workspaceRoot !== null ? { workspaceRoot } : {}),
            pageId,
            ...(previousName !== undefined ? { previousName } : {}),
            ...(name !== undefined ? { name } : {}),
            ...(parentId !== undefined ? { parentId } : {}),
            ...(sourceQuery !== undefined ? { sourceQuery } : {}),
            ...(consultScenario !== undefined ? { consultScenario } : {}),
            ...(tags !== undefined ? { tags } : {}),
            ...(maxTokens !== undefined ? { maxTokens } : {}),
          },
          disconnect.signal,
        );
        sendJson(response, 200, result);
      } finally {
        disconnect.cleanup();
      }
      return;
    }

    if (request.method === "DELETE") {
      await helpers.requireSessionScope("orchestration:operate");
      let environmentId: string | null = null;
      let bankId: string | null = null;
      let workspaceRoot: string | null = null;
      let pageId = "";
      let name: string | undefined;

      if (hasJsonContentType(request)) {
        const body = await readJsonBody(request);
        environmentId = readString(body, "environmentId");
        bankId = readString(body, "bankId");
        workspaceRoot = readString(body, "workspaceRoot");
        pageId = readString(body, "pageId") ?? "";
        name = readString(body, "name") ?? undefined;
      } else {
        environmentId = url.searchParams.get("environmentId")?.trim() || null;
        bankId = url.searchParams.get("bankId")?.trim() || null;
        workspaceRoot = url.searchParams.get("workspaceRoot")?.trim() || null;
        pageId = url.searchParams.get("pageId")?.trim() || "";
        name = url.searchParams.get("name")?.trim() || undefined;
      }
      if (!environmentId) {
        throw new SidecarError("invalid_request", '"environmentId" is required.', 400);
      }
      await helpers.requireLocalEnv(environmentId);
      const disconnect = watchDisconnect(response);
      try {
        const result = await projectMemory.deleteCustomPage(
          {
            ...(bankId !== null ? { bankId } : {}),
            ...(workspaceRoot !== null ? { workspaceRoot } : {}),
            pageId,
            ...(name !== undefined ? { name } : {}),
          },
          disconnect.signal,
        );
        sendJson(response, 200, result);
      } finally {
        disconnect.cleanup();
      }
      return;
    }

    throw new SidecarError(
      "method_not_allowed",
      "Use GET, POST, PATCH, or DELETE for hindsight project/pages.",
      405,
    );
  }

  if (action === "project/folders") {
    if (request.method === "POST") {
      await helpers.requireSessionScope("orchestration:operate");
      helpers.requireJsonContentType(request);
      const body = await readJsonBody(request);
      const environmentId = readString(body, "environmentId");
      if (!environmentId) {
        throw new SidecarError("invalid_request", '"environmentId" is required.', 400);
      }
      await helpers.requireLocalEnv(environmentId);
      const bankId = readString(body, "bankId");
      const workspaceRoot = readString(body, "workspaceRoot");
      const name = readString(body, "name") ?? "";
      const parentId = readOptionalNullableId(body, "parentId");
      const disconnect = watchDisconnect(response);
      try {
        const result = await projectMemory.createCustomFolder(
          {
            ...(bankId !== null ? { bankId } : {}),
            ...(workspaceRoot !== null ? { workspaceRoot } : {}),
            name,
            ...(parentId !== undefined ? { parentId } : {}),
          },
          disconnect.signal,
        );
        sendJson(response, 200, result);
      } finally {
        disconnect.cleanup();
      }
      return;
    }

    if (request.method === "PATCH") {
      await helpers.requireSessionScope("orchestration:operate");
      helpers.requireJsonContentType(request);
      const body = await readJsonBody(request);
      const environmentId = readString(body, "environmentId");
      if (!environmentId) {
        throw new SidecarError("invalid_request", '"environmentId" is required.', 400);
      }
      await helpers.requireLocalEnv(environmentId);
      const bankId = readString(body, "bankId");
      const workspaceRoot = readString(body, "workspaceRoot");
      const folderId = readString(body, "folderId") ?? "";
      const name = typeof body.name === "string" ? body.name : undefined;
      const parentId = readOptionalNullableId(body, "parentId");
      const disconnect = watchDisconnect(response);
      try {
        const result = await projectMemory.updateCustomFolder(
          {
            ...(bankId !== null ? { bankId } : {}),
            ...(workspaceRoot !== null ? { workspaceRoot } : {}),
            folderId,
            ...(name !== undefined ? { name } : {}),
            ...(parentId !== undefined ? { parentId } : {}),
          },
          disconnect.signal,
        );
        sendJson(response, 200, result);
      } finally {
        disconnect.cleanup();
      }
      return;
    }

    if (request.method === "DELETE") {
      await helpers.requireSessionScope("orchestration:operate");
      let environmentId: string | null = null;
      let bankId: string | null = null;
      let workspaceRoot: string | null = null;
      let folderId = "";

      if (hasJsonContentType(request)) {
        const body = await readJsonBody(request);
        environmentId = readString(body, "environmentId");
        bankId = readString(body, "bankId");
        workspaceRoot = readString(body, "workspaceRoot");
        folderId = readString(body, "folderId") ?? "";
      } else {
        environmentId = url.searchParams.get("environmentId")?.trim() || null;
        bankId = url.searchParams.get("bankId")?.trim() || null;
        workspaceRoot = url.searchParams.get("workspaceRoot")?.trim() || null;
        folderId = url.searchParams.get("folderId")?.trim() || "";
      }
      if (!environmentId) {
        throw new SidecarError("invalid_request", '"environmentId" is required.', 400);
      }
      await helpers.requireLocalEnv(environmentId);
      const disconnect = watchDisconnect(response);
      try {
        const result = await projectMemory.deleteCustomFolder(
          {
            ...(bankId !== null ? { bankId } : {}),
            ...(workspaceRoot !== null ? { workspaceRoot } : {}),
            folderId,
          },
          disconnect.signal,
        );
        sendJson(response, 200, result);
      } finally {
        disconnect.cleanup();
      }
      return;
    }

    throw new SidecarError(
      "method_not_allowed",
      "Use POST, PATCH, or DELETE for hindsight project/folders.",
      405,
    );
  }

  if (action === "project/pages/search") {
    if (request.method !== "GET") {
      throw new SidecarError(
        "method_not_allowed",
        "Use GET for hindsight project/pages/search.",
        405,
      );
    }
    await helpers.requireSessionScope("orchestration:read");
    const environmentId = url.searchParams.get("environmentId")?.trim();
    if (!environmentId) {
      throw new SidecarError("invalid_request", '"environmentId" is required.', 400);
    }
    await helpers.requireLocalEnv(environmentId);
    const bankId = url.searchParams.get("bankId")?.trim() || null;
    const workspaceRoot = url.searchParams.get("workspaceRoot")?.trim() || null;
    const q = url.searchParams.get("q") ?? "";
    const disconnect = watchDisconnect(response);
    try {
      const result = await projectMemory.searchCustomPages({
        bankId,
        workspaceRoot,
        q,
        signal: disconnect.signal,
      });
      sendJson(response, 200, result);
    } finally {
      disconnect.cleanup();
    }
    return;
  }

  if (action === "project/pages/preview") {
    if (request.method !== "POST") {
      throw new SidecarError(
        "method_not_allowed",
        "Use POST for hindsight project/pages/preview.",
        405,
      );
    }
    await helpers.requireSessionScope("orchestration:read");
    helpers.requireJsonContentType(request);
    const body = await readJsonBody(request);
    const environmentId = readString(body, "environmentId");
    if (!environmentId) {
      throw new SidecarError("invalid_request", '"environmentId" is required.', 400);
    }
    await helpers.requireLocalEnv(environmentId);
    const bankId = readString(body, "bankId");
    const workspaceRoot = readString(body, "workspaceRoot");
    const pageId = readString(body, "pageId");
    const mentalModelId = readString(body, "mentalModelId");
    const name = readString(body, "name") ?? "";
    const sourceQuery = readString(body, "sourceQuery") ?? "";
    const tags = readOptionalStringArray(body, "tags");
    const maxTokens = readOptionalInt(body, "maxTokens");
    const disconnect = watchDisconnect(response);
    try {
      const result = await projectMemory.previewCustomPage(
        {
          ...(bankId !== null ? { bankId } : {}),
          ...(workspaceRoot !== null ? { workspaceRoot } : {}),
          ...(pageId !== null ? { pageId } : {}),
          ...(mentalModelId !== null ? { mentalModelId } : {}),
          name,
          sourceQuery,
          ...(tags !== undefined ? { tags } : {}),
          ...(maxTokens !== undefined ? { maxTokens } : {}),
        },
        disconnect.signal,
      );
      sendJson(response, 200, result);
    } finally {
      disconnect.cleanup();
    }
    return;
  }

  if (action === "project/pages/refresh") {
    if (request.method !== "POST") {
      throw new SidecarError(
        "method_not_allowed",
        "Use POST for hindsight project/pages/refresh.",
        405,
      );
    }
    await helpers.requireSessionScope("orchestration:operate");
    helpers.requireJsonContentType(request);
    const body = await readJsonBody(request);
    const environmentId = readString(body, "environmentId");
    if (!environmentId) {
      throw new SidecarError("invalid_request", '"environmentId" is required.', 400);
    }
    await helpers.requireLocalEnv(environmentId);
    const bankId = readString(body, "bankId");
    const workspaceRoot = readString(body, "workspaceRoot");
    const pageId = readString(body, "pageId") ?? undefined;
    const mentalModelId = readString(body, "mentalModelId") ?? undefined;
    const rawMode = body.mode;
    if (rawMode !== undefined && rawMode !== null && rawMode !== "full") {
      throw new SidecarError("invalid_request", '"mode" must be "full" or null.', 400);
    }
    const disconnect = watchDisconnect(response);
    try {
      const result = await projectMemory.refreshCustomPage(
        {
          ...(bankId !== null ? { bankId } : {}),
          ...(workspaceRoot !== null ? { workspaceRoot } : {}),
          ...(pageId !== undefined ? { pageId } : {}),
          ...(mentalModelId !== undefined ? { mentalModelId } : {}),
          ...(rawMode !== undefined ? { mode: rawMode } : {}),
        },
        disconnect.signal,
      );
      sendJson(response, 200, result);
    } finally {
      disconnect.cleanup();
    }
    return;
  }

  if (request.method !== "POST") {
    throw new SidecarError("method_not_allowed", `Use POST for hindsight ${action}.`, 405);
  }
  await helpers.requireSessionScope("orchestration:operate");
  helpers.requireJsonContentType(request);
  const body = await readJsonBody(request);
  const environmentId = readString(body, "environmentId");
  if (!environmentId) {
    throw new SidecarError("invalid_request", '"environmentId" is required.', 400);
  }
  await helpers.requireLocalEnv(environmentId);
  const workspaceRoot = readString(body, "workspaceRoot");
  if (!workspaceRoot) {
    throw new SidecarError("invalid_request", '"workspaceRoot" is required.', 400);
  }

  switch (action) {
    case "project/bind": {
      const bankId = readString(body, "bankId");
      const ensureMode = body.ensureMode === true;
      const repoPaths = readOptionalStringArray(body, "repoPaths");
      const result = await projectMemory.bindProject({
        workspaceRoot,
        ...(bankId !== null ? { bankId } : {}),
        ensureMode,
        ...(repoPaths !== undefined ? { repoPaths } : {}),
      });
      sendJson(response, 200, result);
      return;
    }
    case "project/unbind": {
      const repoPaths = readOptionalStringArray(body, "repoPaths");
      const result = await projectMemory.unbindProject({
        workspaceRoot,
        ...(repoPaths !== undefined ? { repoPaths } : {}),
      });
      sendJson(response, 200, result);
      return;
    }
    default:
      throw new SidecarError("not_found", "Unknown hindsight route.", 404);
  }
}
