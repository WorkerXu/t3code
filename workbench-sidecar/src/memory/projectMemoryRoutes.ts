import type { IncomingMessage, ServerResponse } from "node:http";

import { SidecarError } from "../errors.ts";
import { isRecord, readJsonBody, readString, sendJson } from "../util.ts";
import { resolveProjectPageDraftPayload, type HindsightPageDraftStore } from "./pageDrafts.ts";
import type { ProjectCustomPageTriggerInput, ProjectMemoryService } from "./projectMemory.ts";
import type {
  HindsightBudget,
  HindsightFactType,
  HindsightPageTriggerMode,
  HindsightTagsMatch,
} from "./types.ts";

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

function readOptionalBoolean(body: Record<string, unknown>, key: string): boolean | undefined {
  if (!(key in body) || body[key] === undefined) return undefined;
  if (typeof body[key] !== "boolean") {
    throw new SidecarError("invalid_request", `"${key}" must be a boolean.`, 400);
  }
  return body[key];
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

function readOptionalTrigger(
  body: Record<string, unknown>,
  key = "trigger",
): ProjectCustomPageTriggerInput | null | undefined {
  if (!(key in body)) return undefined;
  const raw = body[key];
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (!isRecord(raw)) {
    throw new SidecarError("invalid_request", `"${key}" must be an object or null.`, 400);
  }
  const out: Record<string, unknown> = {};

  if ("mode" in raw && raw.mode !== undefined) {
    if (raw.mode !== null && typeof raw.mode !== "string") {
      throw new SidecarError("invalid_request", '"trigger.mode" must be a string or null.', 400);
    }
    out.mode = raw.mode as HindsightPageTriggerMode | null;
  }
  if ("refreshAfterConsolidation" in raw && raw.refreshAfterConsolidation !== undefined) {
    if (
      raw.refreshAfterConsolidation !== null &&
      typeof raw.refreshAfterConsolidation !== "boolean"
    ) {
      throw new SidecarError(
        "invalid_request",
        '"trigger.refreshAfterConsolidation" must be a boolean or null.',
        400,
      );
    }
    out.refreshAfterConsolidation = raw.refreshAfterConsolidation;
  }
  if ("refreshCron" in raw && raw.refreshCron !== undefined) {
    if (raw.refreshCron !== null && typeof raw.refreshCron !== "string") {
      throw new SidecarError(
        "invalid_request",
        '"trigger.refreshCron" must be a string or null.',
        400,
      );
    }
    out.refreshCron = raw.refreshCron;
  }
  if ("fullRefreshCron" in raw && raw.fullRefreshCron !== undefined) {
    if (raw.fullRefreshCron !== null && typeof raw.fullRefreshCron !== "string") {
      throw new SidecarError(
        "invalid_request",
        '"trigger.fullRefreshCron" must be a string or null.',
        400,
      );
    }
    out.fullRefreshCron = raw.fullRefreshCron;
  }
  for (const numKey of [
    "minRefreshIntervalSeconds",
    "recallMaxTokens",
    "recallChunksMaxTokens",
    "reflectSearchObservationsMaxTokens",
  ] as const) {
    if (numKey in raw && raw[numKey] !== undefined) {
      const val = raw[numKey];
      if (val !== null && (typeof val !== "number" || !Number.isInteger(val))) {
        throw new SidecarError(
          "invalid_request",
          `"trigger.${numKey}" must be an integer or null.`,
          400,
        );
      }
      out[numKey] = val;
    }
  }
  if ("factTypes" in raw && raw.factTypes !== undefined) {
    if (raw.factTypes === null) {
      out.factTypes = null;
    } else if (!Array.isArray(raw.factTypes)) {
      throw new SidecarError(
        "invalid_request",
        '"trigger.factTypes" must be an array or null.',
        400,
      );
    } else {
      out.factTypes = raw.factTypes as HindsightFactType[];
    }
  }
  if ("tagsMatch" in raw && raw.tagsMatch !== undefined) {
    if (raw.tagsMatch !== null && typeof raw.tagsMatch !== "string") {
      throw new SidecarError(
        "invalid_request",
        '"trigger.tagsMatch" must be a string or null.',
        400,
      );
    }
    out.tagsMatch = raw.tagsMatch as HindsightTagsMatch | null;
  }
  if ("tagGroups" in raw && raw.tagGroups !== undefined) {
    if (raw.tagGroups !== null && !Array.isArray(raw.tagGroups)) {
      throw new SidecarError(
        "invalid_request",
        '"trigger.tagGroups" must be an array or null.',
        400,
      );
    }
    out.tagGroups = raw.tagGroups;
  }
  for (const boolKey of [
    "excludeMentalModels",
    "includeChunks",
    "reflectSearchObservationsIncludeEntities",
    "keepTrace",
  ] as const) {
    if (boolKey in raw && raw[boolKey] !== undefined) {
      const val = raw[boolKey];
      if (val !== null && typeof val !== "boolean") {
        throw new SidecarError(
          "invalid_request",
          `"trigger.${boolKey}" must be a boolean or null.`,
          400,
        );
      }
      out[boolKey] = val;
    }
  }
  if ("excludeMentalModelIds" in raw && raw.excludeMentalModelIds !== undefined) {
    if (raw.excludeMentalModelIds === null) {
      out.excludeMentalModelIds = null;
    } else if (!Array.isArray(raw.excludeMentalModelIds)) {
      throw new SidecarError(
        "invalid_request",
        '"trigger.excludeMentalModelIds" must be an array of strings or null.',
        400,
      );
    } else {
      out.excludeMentalModelIds = raw.excludeMentalModelIds.filter(
        (item): item is string => typeof item === "string",
      );
    }
  }
  if ("budget" in raw && raw.budget !== undefined) {
    if (raw.budget !== null && typeof raw.budget !== "string") {
      throw new SidecarError("invalid_request", '"trigger.budget" must be a string or null.', 400);
    }
    out.budget = raw.budget as HindsightBudget | null;
  }
  if ("responseSchema" in raw && raw.responseSchema !== undefined) {
    if (raw.responseSchema !== null && !isRecord(raw.responseSchema)) {
      throw new SidecarError(
        "invalid_request",
        '"trigger.responseSchema" must be an object or null.',
        400,
      );
    }
    out.responseSchema = raw.responseSchema;
  }

  return out as ProjectCustomPageTriggerInput;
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
      const globalConsult = readOptionalBoolean(body, "globalConsult");
      const tags = readOptionalStringArray(body, "tags");
      const maxTokens = readOptionalInt(body, "maxTokens");
      const trigger = readOptionalTrigger(body);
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
            ...(globalConsult !== undefined ? { globalConsult } : {}),
            ...(tags !== undefined ? { tags } : {}),
            ...(maxTokens !== undefined ? { maxTokens } : {}),
            ...(trigger !== undefined ? { trigger } : {}),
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
      const globalConsult = readOptionalBoolean(body, "globalConsult");
      const tags = readOptionalStringArray(body, "tags");
      const maxTokens = readOptionalInt(body, "maxTokens");
      const trigger = readOptionalTrigger(body);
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
            ...(globalConsult !== undefined ? { globalConsult } : {}),
            ...(tags !== undefined ? { tags } : {}),
            ...(maxTokens !== undefined ? { maxTokens } : {}),
            ...(trigger !== undefined ? { trigger } : {}),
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
      const consultScenario =
        typeof body.consultScenario === "string" ? body.consultScenario : undefined;
      const globalConsult = readOptionalBoolean(body, "globalConsult");
      const disconnect = watchDisconnect(response);
      try {
        const result = await projectMemory.createCustomFolder(
          {
            ...(bankId !== null ? { bankId } : {}),
            ...(workspaceRoot !== null ? { workspaceRoot } : {}),
            name,
            ...(parentId !== undefined ? { parentId } : {}),
            ...(consultScenario !== undefined ? { consultScenario } : {}),
            ...(globalConsult !== undefined ? { globalConsult } : {}),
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
      const consultScenario =
        typeof body.consultScenario === "string" ? body.consultScenario : undefined;
      const globalConsult = readOptionalBoolean(body, "globalConsult");
      const disconnect = watchDisconnect(response);
      try {
        const result = await projectMemory.updateCustomFolder(
          {
            ...(bankId !== null ? { bankId } : {}),
            ...(workspaceRoot !== null ? { workspaceRoot } : {}),
            folderId,
            ...(name !== undefined ? { name } : {}),
            ...(parentId !== undefined ? { parentId } : {}),
            ...(consultScenario !== undefined ? { consultScenario } : {}),
            ...(globalConsult !== undefined ? { globalConsult } : {}),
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
    const dryRunOnly = body.dryRunOnly === true;
    const trigger = readOptionalTrigger(body);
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
          ...(dryRunOnly ? { dryRunOnly: true } : {}),
          ...(trigger !== undefined ? { trigger } : {}),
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
    if (rawMode !== undefined && rawMode !== null && rawMode !== "full" && rawMode !== "default") {
      throw new SidecarError("invalid_request", '"mode" must be "full", "default", or null.', 400);
    }
    const normalizedMode: "full" | "default" | null | undefined =
      rawMode === "full" || rawMode === "default" || rawMode === null ? rawMode : undefined;
    const disconnect = watchDisconnect(response);
    try {
      const result = await projectMemory.refreshCustomPage(
        {
          ...(bankId !== null ? { bankId } : {}),
          ...(workspaceRoot !== null ? { workspaceRoot } : {}),
          ...(pageId !== undefined ? { pageId } : {}),
          ...(mentalModelId !== undefined ? { mentalModelId } : {}),
          ...(normalizedMode !== undefined ? { mode: normalizedMode } : {}),
        },
        disconnect.signal,
      );
      sendJson(response, 200, result);
    } finally {
      disconnect.cleanup();
    }
    return;
  }

  if (action === "project/default-pinned-pages") {
    if (request.method !== "PUT") {
      throw new SidecarError(
        "method_not_allowed",
        "Use PUT for hindsight project/default-pinned-pages.",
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
    const result = await projectMemory.setProjectDefaultPinnedPages({
      ...(bankId !== null ? { bankId } : {}),
      ...(workspaceRoot !== null ? { workspaceRoot } : {}),
      items: body.items,
    });
    sendJson(response, 200, result);
    return;
  }

  if (action === "thread/pinned-pages") {
    if (request.method === "GET") {
      await helpers.requireSessionScope("orchestration:read");
      const environmentId = url.searchParams.get("environmentId")?.trim();
      if (!environmentId) {
        throw new SidecarError("invalid_request", '"environmentId" is required.', 400);
      }
      await helpers.requireLocalEnv(environmentId);
      const threadId = url.searchParams.get("threadId")?.trim() ?? "";
      const bankId = url.searchParams.get("bankId")?.trim() || null;
      const workspaceRoot = url.searchParams.get("workspaceRoot")?.trim() || null;
      const latestCompactionId = url.searchParams.get("latestCompactionId")?.trim() || null;
      const providerInstanceId = url.searchParams.get("providerInstanceId")?.trim() || null;
      const disconnect = watchDisconnect(response);
      try {
        const result = await projectMemory.getThreadPinnedPages({
          threadId,
          bankId,
          workspaceRoot,
          ...(latestCompactionId ? { latestCompactionId } : {}),
          ...(providerInstanceId ? { providerInstanceId } : {}),
          signal: disconnect.signal,
        });
        sendJson(response, 200, result);
      } finally {
        disconnect.cleanup();
      }
      return;
    }

    if (request.method === "PUT") {
      await helpers.requireSessionScope("orchestration:operate");
      helpers.requireJsonContentType(request);
      const body = await readJsonBody(request);
      const environmentId = readString(body, "environmentId");
      if (!environmentId) {
        throw new SidecarError("invalid_request", '"environmentId" is required.', 400);
      }
      await helpers.requireLocalEnv(environmentId);
      const threadId = readString(body, "threadId") ?? "";
      const bankId = readString(body, "bankId");
      const workspaceRoot = readString(body, "workspaceRoot");
      const latestCompactionId = readOptionalNullableId(body, "latestCompactionId");
      const providerInstanceId = readOptionalNullableId(body, "providerInstanceId");
      const disconnect = watchDisconnect(response);
      try {
        const result = await projectMemory.setThreadPinnedPages({
          threadId,
          ...(bankId !== null ? { bankId } : {}),
          ...(workspaceRoot !== null ? { workspaceRoot } : {}),
          items: body.items,
          ...(latestCompactionId !== undefined ? { latestCompactionId } : {}),
          ...(providerInstanceId !== undefined ? { providerInstanceId } : {}),
          signal: disconnect.signal,
        });
        sendJson(response, 200, result);
      } finally {
        disconnect.cleanup();
      }
      return;
    }

    throw new SidecarError(
      "method_not_allowed",
      "Use GET or PUT for hindsight thread/pinned-pages.",
      405,
    );
  }

  if (action === "thread/pinned-pages/prepare-send") {
    if (request.method !== "POST") {
      throw new SidecarError(
        "method_not_allowed",
        "Use POST for hindsight thread/pinned-pages/prepare-send.",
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
    const threadId = readString(body, "threadId") ?? "";
    const bankId = readString(body, "bankId");
    const workspaceRoot = readString(body, "workspaceRoot");
    const latestCompactionId = readOptionalNullableId(body, "latestCompactionId");
    const providerInstanceId = readOptionalNullableId(body, "providerInstanceId");
    const freshSession = readOptionalBoolean(body, "freshSession") ?? false;
    const forceCompaction = readOptionalBoolean(body, "forceCompaction") ?? false;
    const isFirstTurn = readOptionalBoolean(body, "isFirstTurn") ?? false;
    const excludePageIds = readOptionalStringArray(body, "excludePageIds");
    const autoSearchQuery = readString(body, "autoSearchQuery");
    const autoSearchLimit = readOptionalInt(body, "autoSearchLimit");
    const disconnect = watchDisconnect(response);
    try {
      const result = await projectMemory.prepareThreadPinnedPagesSend({
        threadId,
        ...(bankId !== null ? { bankId } : {}),
        ...(workspaceRoot !== null ? { workspaceRoot } : {}),
        ...(latestCompactionId !== undefined ? { latestCompactionId } : {}),
        ...(providerInstanceId !== undefined ? { providerInstanceId } : {}),
        freshSession,
        forceCompaction,
        isFirstTurn,
        ...(excludePageIds !== undefined ? { excludePageIds } : {}),
        ...(autoSearchQuery !== null ? { autoSearchQuery } : {}),
        ...(autoSearchLimit !== undefined ? { autoSearchLimit } : {}),
        signal: disconnect.signal,
      });
      sendJson(response, 200, result);
    } finally {
      disconnect.cleanup();
    }
    return;
  }

  if (action === "thread/pinned-pages/mark-injected") {
    if (request.method !== "POST") {
      throw new SidecarError(
        "method_not_allowed",
        "Use POST for hindsight thread/pinned-pages/mark-injected.",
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
    const threadId = readString(body, "threadId") ?? "";
    const bankId = readString(body, "bankId") ?? "";
    if (typeof body.signature !== "string") {
      throw new SidecarError("invalid_request", '"signature" must be a string.', 400);
    }
    const compactionId = readOptionalNullableId(body, "compactionId");
    const providerInstanceId = readOptionalNullableId(body, "providerInstanceId");
    const messageId = readOptionalNullableId(body, "messageId");
    const reasonRaw = readString(body, "reason");
    const reason =
      reasonRaw === "first_turn" ||
      reasonRaw === "fresh_session" ||
      reasonRaw === "compaction" ||
      reasonRaw === "provider_changed" ||
      reasonRaw === "changed" ||
      reasonRaw === "cleared" ||
      reasonRaw === "auto_search"
        ? reasonRaw
        : undefined;
    const result = await projectMemory.markThreadPinnedPagesInjected({
      threadId,
      bankId,
      signature: body.signature,
      ...(compactionId !== undefined ? { compactionId } : {}),
      ...(providerInstanceId !== undefined ? { providerInstanceId } : {}),
      ...(messageId !== undefined ? { messageId } : {}),
      ...(reason !== undefined ? { reason } : {}),
    });
    sendJson(response, 200, result);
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
