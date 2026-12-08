import type { IncomingMessage, ServerResponse } from "node:http";

import { SidecarError } from "../errors.ts";
import { isRecord, readJsonBody, readString, sendJson } from "../util.ts";
import { isValidBudget, isValidFactType, isValidTagsMatch, type MemoryService } from "./service.ts";
import type {
  HindsightFactType,
  HindsightReflectChangedFile,
  HindsightReflectTurnContext,
} from "./types.ts";

const TURN_CONTEXT_MAX_LABEL_LEN = 200;
const TURN_CONTEXT_MAX_USER_PROMPT_LEN = 12_000;
const TURN_CONTEXT_MAX_FOLLOW_UPS_COUNT = 20;
const TURN_CONTEXT_MAX_FOLLOW_UP_LEN = 4_000;
const TURN_CONTEXT_MAX_ASSISTANT_ANSWER_LEN = 24_000;
const TURN_CONTEXT_MAX_CHANGED_FILES_COUNT = 50;
const TURN_CONTEXT_MAX_FILE_PATH_LEN = 512;
const TURN_CONTEXT_MAX_FILE_KIND_LEN = 64;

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

function readOptionalBoundedString(
  source: Readonly<Record<string, unknown>>,
  key: string,
  maxLength: number,
): string | undefined {
  const value = source[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    throw new SidecarError("invalid_request", `"turnContext.${key}" must be a string.`, 400);
  }
  if (value.length > maxLength) {
    throw new SidecarError(
      "invalid_request",
      `"turnContext.${key}" exceeds maximum length (${String(maxLength)}).`,
      400,
    );
  }
  return value;
}

function readOptionalNonNegativeInt(
  source: Readonly<Record<string, unknown>>,
  key: string,
): number | undefined {
  const value = source[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new SidecarError("invalid_request", `"${key}" must be a non-negative integer.`, 400);
  }
  return value;
}

function readOptionalTurnContext(
  body: Record<string, unknown>,
): HindsightReflectTurnContext | undefined {
  const raw = body.turnContext;
  if (raw === undefined || raw === null) return undefined;
  if (!isRecord(raw)) {
    throw new SidecarError("invalid_request", '"turnContext" must be a JSON object.', 400);
  }

  const contextLabel = readOptionalBoundedString(raw, "contextLabel", TURN_CONTEXT_MAX_LABEL_LEN);
  const userPrompt = readOptionalBoundedString(raw, "userPrompt", TURN_CONTEXT_MAX_USER_PROMPT_LEN);
  const assistantAnswer = readOptionalBoundedString(
    raw,
    "assistantAnswer",
    TURN_CONTEXT_MAX_ASSISTANT_ANSWER_LEN,
  );

  let userFollowUps: string[] | undefined;
  if (raw.userFollowUps !== undefined && raw.userFollowUps !== null) {
    if (!Array.isArray(raw.userFollowUps)) {
      throw new SidecarError(
        "invalid_request",
        '"turnContext.userFollowUps" must be an array of strings.',
        400,
      );
    }
    if (raw.userFollowUps.length > TURN_CONTEXT_MAX_FOLLOW_UPS_COUNT) {
      throw new SidecarError(
        "invalid_request",
        `"turnContext.userFollowUps" cannot exceed ${String(TURN_CONTEXT_MAX_FOLLOW_UPS_COUNT)} entries.`,
        400,
      );
    }
    userFollowUps = [];
    for (const entry of raw.userFollowUps) {
      if (typeof entry !== "string") {
        throw new SidecarError(
          "invalid_request",
          '"turnContext.userFollowUps" must contain only strings.',
          400,
        );
      }
      if (entry.length > TURN_CONTEXT_MAX_FOLLOW_UP_LEN) {
        throw new SidecarError(
          "invalid_request",
          `"turnContext.userFollowUps" item exceeds maximum length (${String(TURN_CONTEXT_MAX_FOLLOW_UP_LEN)}).`,
          400,
        );
      }
      userFollowUps.push(entry);
    }
  }

  let changedFiles: HindsightReflectChangedFile[] | undefined;
  if (raw.changedFiles !== undefined && raw.changedFiles !== null) {
    if (!Array.isArray(raw.changedFiles)) {
      throw new SidecarError(
        "invalid_request",
        '"turnContext.changedFiles" must be an array.',
        400,
      );
    }
    if (raw.changedFiles.length > TURN_CONTEXT_MAX_CHANGED_FILES_COUNT) {
      throw new SidecarError(
        "invalid_request",
        `"turnContext.changedFiles" cannot exceed ${String(TURN_CONTEXT_MAX_CHANGED_FILES_COUNT)} entries.`,
        400,
      );
    }
    changedFiles = [];
    for (const entry of raw.changedFiles) {
      if (!isRecord(entry)) {
        throw new SidecarError(
          "invalid_request",
          '"turnContext.changedFiles" items must be objects.',
          400,
        );
      }
      const rawPath = entry.path;
      if (
        typeof rawPath !== "string" ||
        rawPath.trim().length === 0 ||
        rawPath.length > TURN_CONTEXT_MAX_FILE_PATH_LEN
      ) {
        throw new SidecarError(
          "invalid_request",
          `"turnContext.changedFiles[].path" must be a non-empty string up to ${String(TURN_CONTEXT_MAX_FILE_PATH_LEN)} chars.`,
          400,
        );
      }
      const rawKind = entry.kind;
      if (
        rawKind !== undefined &&
        rawKind !== null &&
        (typeof rawKind !== "string" || rawKind.length > TURN_CONTEXT_MAX_FILE_KIND_LEN)
      ) {
        throw new SidecarError(
          "invalid_request",
          `"turnContext.changedFiles[].kind" must be a string up to ${String(TURN_CONTEXT_MAX_FILE_KIND_LEN)} chars.`,
          400,
        );
      }
      const additions = readOptionalNonNegativeInt(entry, "additions");
      const deletions = readOptionalNonNegativeInt(entry, "deletions");
      changedFiles.push({
        path: rawPath.trim(),
        ...(typeof rawKind === "string" && rawKind.trim() ? { kind: rawKind.trim() } : {}),
        ...(additions !== undefined ? { additions } : {}),
        ...(deletions !== undefined ? { deletions } : {}),
      });
    }
  }

  const interrupted = readOptionalBoolean(raw as Record<string, unknown>, "interrupted");
  const incomplete = readOptionalBoolean(raw as Record<string, unknown>, "incomplete");

  return {
    ...(contextLabel !== undefined ? { contextLabel } : {}),
    ...(userPrompt !== undefined ? { userPrompt } : {}),
    ...(userFollowUps !== undefined ? { userFollowUps } : {}),
    ...(assistantAnswer !== undefined ? { assistantAnswer } : {}),
    ...(changedFiles !== undefined ? { changedFiles } : {}),
    ...(interrupted !== undefined ? { interrupted } : {}),
    ...(incomplete !== undefined ? { incomplete } : {}),
  };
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
  const turnContext = readOptionalTurnContext(body);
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
        ...(turnContext !== undefined ? { turnContext } : {}),
      },
      disconnect.signal,
    );
    sendJson(response, 200, result);
  } finally {
    disconnect.cleanup();
  }
}
