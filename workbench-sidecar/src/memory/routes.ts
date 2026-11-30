import type { IncomingMessage, ServerResponse } from "node:http";

import { SidecarError } from "../errors.ts";
import { isRecord, readJsonBody, readString, sendJson } from "../util.ts";
import type { MemoryService } from "./service.ts";
import { MAGPIE_MEMORY_KINDS, type MagpieMemoryKind, type MemoryDraftTurn } from "./types.ts";

export interface MemoryRouteHelpers {
  readonly requireSessionScope: (
    scope: "orchestration:read" | "orchestration:operate",
  ) => Promise<string | null>;
  readonly requireLocalEnv: (environmentId: string) => Promise<void>;
  readonly requireJsonContentType: (request: IncomingMessage) => void;
}

function readStringArray(body: Record<string, unknown>, key: string): string[] {
  const value = body[key];
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

function parseDraftTurns(value: unknown): MemoryDraftTurn[] {
  if (!Array.isArray(value)) return [];
  const turns: MemoryDraftTurn[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) continue;
    const role = entry.role === "user" || entry.role === "assistant" ? entry.role : null;
    const text = typeof entry.text === "string" ? entry.text.trim() : "";
    if (!role || !text) continue;
    turns.push({ role, text });
  }
  return turns;
}

export async function handleMemoryRoute(
  action: string,
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  memoryService: MemoryService,
  helpers: MemoryRouteHelpers,
): Promise<void> {
  if (action === "list") {
    if (request.method !== "GET") {
      throw new SidecarError("method_not_allowed", "Use GET for memory list.", 405);
    }
    await helpers.requireSessionScope("orchestration:read");
    const environmentId = url.searchParams.get("environmentId")?.trim();
    if (!environmentId) {
      throw new SidecarError("invalid_request", '"environmentId" is required.', 400);
    }
    await helpers.requireLocalEnv(environmentId);
    const projectCwd = url.searchParams.get("projectCwd")?.trim() || null;
    const includeAllStatuses = url.searchParams.get("all") === "1";
    const refresh = url.searchParams.get("refresh") === "1";
    const result = await memoryService.list({ projectCwd, includeAllStatuses, refresh });
    sendJson(response, 200, result);
    return;
  }

  if (request.method !== "POST") {
    throw new SidecarError("method_not_allowed", `Use POST for memory ${action}.`, 405);
  }
  const requiredScope = action === "save" ? "orchestration:operate" : "orchestration:read";
  await helpers.requireSessionScope(requiredScope);
  helpers.requireJsonContentType(request);
  const body = await readJsonBody(request);
  const environmentId = readString(body, "environmentId");
  if (!environmentId) {
    throw new SidecarError("invalid_request", '"environmentId" is required.', 400);
  }
  await helpers.requireLocalEnv(environmentId);

  switch (action) {
    case "recall": {
      const query = readString(body, "query") ?? "";
      const projectCwd = readString(body, "projectCwd") ?? null;
      const limit =
        typeof body.limit === "number" && Number.isInteger(body.limit) ? body.limit : undefined;
      const result = await memoryService.recall({ query, projectCwd, limit });
      sendJson(response, 200, result);
      return;
    }
    case "optimize": {
      const prompt = readString(body, "prompt") ?? "";
      const memoryIds = readStringArray(body, "memoryIds");
      const projectCwd = readString(body, "projectCwd") ?? null;
      const result = await memoryService.optimizePrompt({ prompt, memoryIds, projectCwd });
      sendJson(response, 200, result);
      return;
    }
    case "draft": {
      const targetText = readString(body, "targetText") ?? "";
      const turns = parseDraftTurns(body.turns);
      const mode = readString(body, "mode") === "single" ? "single" : "conversation";
      const projectCwd = readString(body, "projectCwd") ?? null;
      const result = await memoryService.draftFromConversation({
        turns,
        targetText,
        mode,
        projectCwd,
      });
      sendJson(response, 200, result);
      return;
    }
    case "save": {
      const id = readString(body, "id") ?? null;
      const text = readString(body, "text") ?? "";
      const rawKind = readString(body, "kind") ?? "";
      if (!(MAGPIE_MEMORY_KINDS as readonly string[]).includes(rawKind)) {
        throw new SidecarError("invalid_request", "Invalid memory kind.", 400);
      }
      const scope = readString(body, "scope") ?? "global";
      const why = readString(body, "why") ?? "";
      const tags = readStringArray(body, "tags");
      const result = await memoryService.saveMemory({
        id,
        text,
        kind: rawKind as MagpieMemoryKind,
        scope,
        why,
        tags,
      });
      sendJson(response, 200, result);
      return;
    }
    default:
      throw new SidecarError("not_found", "Unknown memory route.", 404);
  }
}
