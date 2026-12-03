import type { IncomingMessage, ServerResponse } from "node:http";

import { SidecarError } from "../errors.ts";
import { isRecord, readJsonBody, readString, sendJson } from "../util.ts";
import { isValidBudget, isValidFactType, isValidTagsMatch, type MemoryService } from "./service.ts";
import type {
  HindsightFactType,
  HindsightSelectedItemRef,
  HindsightTemporalWindow,
} from "./types.ts";

export interface MemoryRouteHelpers {
  readonly requireSessionScope: (
    scope: "orchestration:read" | "orchestration:operate",
  ) => Promise<string | null>;
  readonly requireLocalEnv: (environmentId: string) => Promise<void>;
  readonly requireJsonContentType: (request: IncomingMessage) => void;
}

function readStringArray(body: Record<string, unknown>, key: string): string[] | undefined {
  const value = body[key];
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) {
    throw new SidecarError("invalid_request", `"${key}" must be an array of strings.`, 400);
  }
  return value
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function readFactTypes(
  body: Record<string, unknown>,
  key: string,
): HindsightFactType[] | undefined {
  const value = body[key];
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) {
    throw new SidecarError("invalid_request", `"${key}" must be an array.`, 400);
  }
  const parsed: HindsightFactType[] = [];
  for (const item of value) {
    if (!isValidFactType(item)) {
      throw new SidecarError("invalid_request", `Unsupported fact type "${String(item)}".`, 400);
    }
    if (!parsed.includes(item)) parsed.push(item);
  }
  return parsed;
}

function readPositiveInt(body: Record<string, unknown>, key: string): number | undefined {
  const value = body[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new SidecarError("invalid_request", `"${key}" must be a positive integer.`, 400);
  }
  return value;
}

function readTemporalWindow(body: Record<string, unknown>): HindsightTemporalWindow | null {
  const value = body.temporalWindow;
  if (value === undefined || value === null) return null;
  if (!isRecord(value)) {
    throw new SidecarError("invalid_request", '"temporalWindow" must be an object.', 400);
  }
  const start = readString(value, "start");
  const end = readString(value, "end");
  if (!start || !end) {
    throw new SidecarError(
      "invalid_request",
      '"temporalWindow" requires both "start" and "end".',
      400,
    );
  }
  return { start, end };
}

function readSelectedItems(body: Record<string, unknown>): HindsightSelectedItemRef[] {
  const raw = body.items;
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new SidecarError("invalid_request", '"items" must be a non-empty array.', 400);
  }
  const items: HindsightSelectedItemRef[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) {
      throw new SidecarError("invalid_request", "Each selected item must be an object.", 400);
    }
    const kind = readString(entry, "kind");
    const bankId = readString(entry, "bankId");
    if (!bankId) {
      throw new SidecarError("invalid_request", 'Each selected item requires "bankId".', 400);
    }
    if (kind === "reflect") {
      const reflectId = readString(entry, "reflectId");
      if (!reflectId) {
        throw new SidecarError("invalid_request", 'Reflect item requires "reflectId".', 400);
      }
      items.push({ kind: "reflect", bankId, reflectId });
      continue;
    }
    if (kind === "memory" || kind === "mental_model" || kind === "directive") {
      const id = readString(entry, "id");
      if (!id) {
        throw new SidecarError("invalid_request", `Selected ${kind} item requires "id".`, 400);
      }
      items.push({ kind, bankId, id });
      continue;
    }
    throw new SidecarError(
      "invalid_request",
      `Unsupported selected item kind "${kind ?? ""}".`,
      400,
    );
  }
  return items;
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

export async function handleMemoryRoute(
  action: string,
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  memoryService: MemoryService,
  helpers: MemoryRouteHelpers,
): Promise<void> {
  if (action === "banks" || action === "bank-config") {
    if (request.method !== "GET") {
      throw new SidecarError("method_not_allowed", `Use GET for memory ${action}.`, 405);
    }
    await helpers.requireSessionScope("orchestration:read");
    const environmentId = url.searchParams.get("environmentId")?.trim();
    if (!environmentId) {
      throw new SidecarError("invalid_request", '"environmentId" is required.', 400);
    }
    await helpers.requireLocalEnv(environmentId);

    const disconnect = watchDisconnect(response);
    try {
      if (action === "banks") {
        const projectCwd = url.searchParams.get("projectCwd")?.trim() || null;
        const result = await memoryService.listBanks({
          projectCwd,
          signal: disconnect.signal,
        });
        sendJson(response, 200, result);
        return;
      }
      const bankId = url.searchParams.get("bankId")?.trim();
      if (!bankId) {
        throw new SidecarError("invalid_request", '"bankId" is required.', 400);
      }
      const result = await memoryService.getBankConfig(bankId, disconnect.signal);
      sendJson(response, 200, result);
      return;
    } finally {
      disconnect.cleanup();
    }
  }

  if (request.method !== "POST") {
    throw new SidecarError("method_not_allowed", `Use POST for memory ${action}.`, 405);
  }
  await helpers.requireSessionScope("orchestration:read");
  helpers.requireJsonContentType(request);
  const body = await readJsonBody(request);
  const environmentId = readString(body, "environmentId");
  if (!environmentId) {
    throw new SidecarError("invalid_request", '"environmentId" is required.', 400);
  }
  await helpers.requireLocalEnv(environmentId);

  const disconnect = watchDisconnect(response);
  try {
    switch (action) {
      case "recall": {
        const bankId = readString(body, "bankId") ?? "";
        const query = readString(body, "query") ?? "";
        const types = readFactTypes(body, "types");
        const rawBudget = body.budget;
        if (rawBudget !== undefined && !isValidBudget(rawBudget)) {
          throw new SidecarError("invalid_request", 'Invalid "budget".', 400);
        }
        const maxTokens = readPositiveInt(body, "maxTokens");
        const queryTimestamp = readString(body, "queryTimestamp") ?? null;
        const includeChunks = typeof body.includeChunks === "boolean" ? body.includeChunks : false;
        const includeEntities =
          typeof body.includeEntities === "boolean" ? body.includeEntities : true;
        const preferObservations =
          typeof body.preferObservations === "boolean" ? body.preferObservations : null;
        const tags = readStringArray(body, "tags");
        const rawTagsMatch = body.tagsMatch;
        if (rawTagsMatch !== undefined && !isValidTagsMatch(rawTagsMatch)) {
          throw new SidecarError("invalid_request", 'Invalid "tagsMatch".', 400);
        }
        const temporalWindow = readTemporalWindow(body);
        const result = await memoryService.recall(
          {
            bankId,
            query,
            ...(types !== undefined ? { types } : {}),
            ...(rawBudget !== undefined ? { budget: rawBudget } : {}),
            ...(maxTokens !== undefined ? { maxTokens } : {}),
            queryTimestamp,
            includeChunks,
            includeEntities,
            preferObservations,
            ...(tags !== undefined ? { tags } : {}),
            ...(rawTagsMatch !== undefined ? { tagsMatch: rawTagsMatch } : {}),
            temporalWindow,
          },
          disconnect.signal,
        );
        sendJson(response, 200, result);
        return;
      }
      case "reflect": {
        const bankId = readString(body, "bankId") ?? "";
        const query = readString(body, "query") ?? "";
        const usePluginPrompt =
          typeof body.usePluginPrompt === "boolean" ? body.usePluginPrompt : true;
        const rawBudget = body.budget;
        if (rawBudget !== undefined && !isValidBudget(rawBudget)) {
          throw new SidecarError("invalid_request", 'Invalid "budget".', 400);
        }
        const maxTokens = readPositiveInt(body, "maxTokens");
        const factTypes = readFactTypes(body, "factTypes");
        const includeFacts = typeof body.includeFacts === "boolean" ? body.includeFacts : true;
        const includeToolCalls =
          typeof body.includeToolCalls === "boolean" ? body.includeToolCalls : true;
        const tags = readStringArray(body, "tags");
        const rawTagsMatch = body.tagsMatch;
        if (rawTagsMatch !== undefined && !isValidTagsMatch(rawTagsMatch)) {
          throw new SidecarError("invalid_request", 'Invalid "tagsMatch".', 400);
        }
        const excludeMentalModels =
          typeof body.excludeMentalModels === "boolean" ? body.excludeMentalModels : false;
        const excludeMentalModelIds = readStringArray(body, "excludeMentalModelIds");
        const result = await memoryService.reflect(
          {
            bankId,
            query,
            usePluginPrompt,
            ...(rawBudget !== undefined ? { budget: rawBudget } : {}),
            ...(maxTokens !== undefined ? { maxTokens } : {}),
            ...(factTypes !== undefined ? { factTypes } : {}),
            includeFacts,
            includeToolCalls,
            ...(tags !== undefined ? { tags } : {}),
            ...(rawTagsMatch !== undefined ? { tagsMatch: rawTagsMatch } : {}),
            excludeMentalModels,
            ...(excludeMentalModelIds !== undefined ? { excludeMentalModelIds } : {}),
          },
          disconnect.signal,
        );
        sendJson(response, 200, result);
        return;
      }
      case "optimize": {
        const prompt = readString(body, "prompt") ?? "";
        const items = readSelectedItems(body);
        const result = await memoryService.optimizePrompt({ prompt, items }, disconnect.signal);
        sendJson(response, 200, result);
        return;
      }
      default:
        throw new SidecarError("not_found", "Unknown memory route.", 404);
    }
  } finally {
    disconnect.cleanup();
  }
}
