import type { IncomingMessage, ServerResponse } from "node:http";

import { SidecarError } from "../errors.ts";
import { isRecord, readJsonBody, readString, sendJson } from "../util.ts";
import { isValidBudget, isValidFactType, isValidTagsMatch, type MemoryService } from "./service.ts";
import type { HindsightFactType } from "./types.ts";

export interface MemoryRouteHelpers {
  readonly requireSessionScope: (
    scope: "orchestration:read" | "orchestration:operate",
  ) => Promise<string | null>;
  readonly requireLocalEnv: (environmentId: string) => Promise<void>;
  readonly requireJsonContentType: (request: IncomingMessage) => void;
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

function readOptionalStringArray(body: Record<string, unknown>, key: string): string[] | undefined {
  const value = body[key];
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) {
    throw new SidecarError("invalid_request", `"${key}" must be an array of strings.`, 400);
  }
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") {
      throw new SidecarError("invalid_request", `"${key}" must contain only strings.`, 400);
    }
    const trimmed = item.trim();
    if (trimmed && !out.includes(trimmed)) out.push(trimmed);
  }
  return out;
}

function readOptionalInt(body: Record<string, unknown>, key: string): number | undefined {
  const value = body[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new SidecarError("invalid_request", `"${key}" must be an integer.`, 400);
  }
  return value;
}

function readOptionalBoolean(body: Record<string, unknown>, key: string): boolean | undefined {
  const value = body[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "boolean") {
    throw new SidecarError("invalid_request", `"${key}" must be a boolean.`, 400);
  }
  return value;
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
  if (
    action === "banks" ||
    action === "bank-config" ||
    action === "bank-options" ||
    action === "pages" ||
    action === "page"
  ) {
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
      if (action === "bank-config") {
        const bankId = url.searchParams.get("bankId")?.trim();
        if (!bankId) {
          throw new SidecarError("invalid_request", '"bankId" is required.', 400);
        }
        const result = await memoryService.getBankConfig(bankId, disconnect.signal);
        sendJson(response, 200, result);
        return;
      }
      if (action === "bank-options") {
        const bankId = url.searchParams.get("bankId")?.trim();
        if (!bankId) {
          throw new SidecarError("invalid_request", '"bankId" is required.', 400);
        }
        const result = await memoryService.getBankOptions(bankId, disconnect.signal);
        sendJson(response, 200, result);
        return;
      }
      if (action === "pages") {
        const bankId = url.searchParams.get("bankId")?.trim() || null;
        const projectCwd = url.searchParams.get("projectCwd")?.trim() || null;
        const q = url.searchParams.get("q") ?? "";
        const rawCustomOnly = url.searchParams.get("customOnly");
        if (rawCustomOnly !== null && rawCustomOnly !== "true" && rawCustomOnly !== "false") {
          throw new SidecarError("invalid_request", '"customOnly" must be "true" or "false".', 400);
        }
        const result = await memoryService.searchOrListPages({
          bankId,
          projectCwd,
          q,
          customOnly: rawCustomOnly === "true",
          signal: disconnect.signal,
        });
        sendJson(response, 200, result);
        return;
      }
      const bankId = url.searchParams.get("bankId")?.trim() ?? "";
      const pageId = url.searchParams.get("pageId")?.trim() ?? "";
      const result = await memoryService.getMemoryPage({
        bankId,
        pageId,
        signal: disconnect.signal,
      });
      sendJson(response, 200, result);
      return;
    } finally {
      disconnect.cleanup();
    }
  }

  if (action !== "reflect") {
    throw new SidecarError("not_found", "Unknown memory route.", 404);
  }

  if (request.method !== "POST") {
    throw new SidecarError("method_not_allowed", "Use POST for memory reflect.", 405);
  }
  await helpers.requireSessionScope("orchestration:read");
  helpers.requireJsonContentType(request);
  const body = await readJsonBody(request);
  const environmentId = readString(body, "environmentId");
  if (!environmentId) {
    throw new SidecarError("invalid_request", '"environmentId" is required.', 400);
  }
  await helpers.requireLocalEnv(environmentId);

  const bankId = readString(body, "bankId") ?? "";
  const query = readString(body, "query") ?? "";
  const rawBudget = body.budget;
  if (rawBudget !== undefined && !isValidBudget(rawBudget)) {
    throw new SidecarError("invalid_request", 'Invalid "budget".', 400);
  }
  const factTypes = readFactTypes(body, "factTypes");
  const maxTokens = readOptionalInt(body, "maxTokens");
  const includeFacts = readOptionalBoolean(body, "includeFacts");
  const includeToolCalls = readOptionalBoolean(body, "includeToolCalls");
  const tags = readOptionalStringArray(body, "tags");
  const rawTagsMatch = body.tagsMatch;
  if (rawTagsMatch !== undefined && rawTagsMatch !== null && !isValidTagsMatch(rawTagsMatch)) {
    throw new SidecarError("invalid_request", 'Invalid "tagsMatch".', 400);
  }
  const excludeMentalModels = readOptionalBoolean(body, "excludeMentalModels");
  const excludeMentalModelIds = readOptionalStringArray(body, "excludeMentalModelIds");
  const rawResponseSchema = body.responseSchema;
  let responseSchema: Readonly<Record<string, unknown>> | null | undefined;
  if (rawResponseSchema !== undefined) {
    if (rawResponseSchema === null) {
      responseSchema = null;
    } else if (isRecord(rawResponseSchema)) {
      responseSchema = rawResponseSchema;
    } else {
      throw new SidecarError(
        "invalid_request",
        '"responseSchema" must be a plain JSON object or null.',
        400,
      );
    }
  }

  const disconnect = watchDisconnect(response);
  try {
    const result = await memoryService.reflect(
      {
        bankId,
        query,
        ...(rawBudget !== undefined ? { budget: rawBudget } : {}),
        ...(factTypes !== undefined ? { factTypes } : {}),
        ...(maxTokens !== undefined ? { maxTokens } : {}),
        ...(includeFacts !== undefined ? { includeFacts } : {}),
        ...(includeToolCalls !== undefined ? { includeToolCalls } : {}),
        ...(tags !== undefined ? { tags } : {}),
        ...(rawTagsMatch !== undefined && rawTagsMatch !== null ? { tagsMatch: rawTagsMatch } : {}),
        ...(excludeMentalModels !== undefined ? { excludeMentalModels } : {}),
        ...(excludeMentalModelIds !== undefined ? { excludeMentalModelIds } : {}),
        ...(responseSchema !== undefined ? { responseSchema } : {}),
      },
      disconnect.signal,
    );
    sendJson(response, 200, result);
  } finally {
    disconnect.cleanup();
  }
}
