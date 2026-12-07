import type { IncomingMessage, ServerResponse } from "node:http";

import { SidecarError } from "../errors.ts";
import { isRecord, readJsonBody, readString, sendJson } from "../util.ts";
import type { McpSchemaService } from "./mcpSchemas.ts";
import type { ThreadPinnedSkillsStore } from "./pinnedSkills.ts";
import type { ToolSearchService } from "./search.ts";
import { sanitizeFrontmatterEntries, type LocalSkillDetailService } from "./skillDetails.ts";
import type {
  ThreadPinnedSkillsPrepareReason,
  ToolDescriptionTranslateItem,
  ToolKind,
  ToolSearchCandidate,
} from "./types.ts";

export interface ToolsRouteDeps {
  readonly mcpSchemas: McpSchemaService;
  readonly search: ToolSearchService;
  readonly pinnedSkills: ThreadPinnedSkillsStore;
  readonly skillDetails?: LocalSkillDetailService;
}

export interface ToolsRouteHelpers {
  readonly requireSessionScope: (
    scope: "orchestration:read" | "orchestration:operate",
  ) => Promise<string | null>;
  readonly requireLocalEnv: (environmentId: string) => Promise<void>;
  readonly requireJsonContentType: (request: IncomingMessage) => void;
}

const MAX_SEARCH_CANDIDATES = 256;
const MAX_QUERY_CHARS = 256;

function parseSearchCandidates(raw: unknown): ToolSearchCandidate[] {
  if (!Array.isArray(raw)) {
    throw new SidecarError("invalid_request", '"candidates" must be an array.', 400);
  }
  if (raw.length > MAX_SEARCH_CANDIDATES) {
    throw new SidecarError(
      "invalid_request",
      `At most ${String(MAX_SEARCH_CANDIDATES)} candidates are allowed.`,
      400,
    );
  }
  const out: ToolSearchCandidate[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const id = typeof entry.id === "string" ? entry.id.trim() : "";
    const kind = entry.kind === "mcp" || entry.kind === "skill" ? entry.kind : null;
    const name = typeof entry.name === "string" ? entry.name.trim() : "";
    if (!id || !kind || !name) continue;
    const displayName =
      typeof entry.displayName === "string" && entry.displayName.trim()
        ? entry.displayName.trim().slice(0, 160)
        : undefined;
    const description =
      typeof entry.description === "string" && entry.description.trim()
        ? entry.description.trim().slice(0, 800)
        : undefined;
    const transportType =
      entry.transportType === "stdio" || entry.transportType === "http"
        ? entry.transportType
        : undefined;
    const sourceLabel =
      typeof entry.sourceLabel === "string" && entry.sourceLabel.trim()
        ? entry.sourceLabel.trim().slice(0, 80)
        : undefined;
    out.push({
      id: id.slice(0, 256),
      kind,
      name: name.slice(0, 160),
      ...(displayName ? { displayName } : {}),
      ...(description ? { description } : {}),
      ...(transportType ? { transportType } : {}),
      ...(sourceLabel ? { sourceLabel } : {}),
    });
  }
  return out;
}

function watchDisconnect(response: ServerResponse): {
  readonly signal: AbortSignal;
  readonly cleanup: () => void;
} {
  const controller = new AbortController();
  const onClose = () => {
    if (!response.writableFinished) {
      controller.abort();
    }
  };
  if (response.destroyed || response.writableEnded) {
    controller.abort();
  } else {
    response.once("close", onClose);
  }
  return {
    signal: controller.signal,
    cleanup: () => response.off("close", onClose),
  };
}

export async function handleToolsRoute(
  action: string,
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  deps: ToolsRouteDeps,
  helpers: ToolsRouteHelpers,
): Promise<void> {
  if (action === "metadata") {
    if (request.method !== "GET") {
      throw new SidecarError("method_not_allowed", "Use GET for tools metadata.", 405);
    }
    await helpers.requireSessionScope("orchestration:read");
    const environmentId = url.searchParams.get("environmentId")?.trim() ?? "";
    if (!environmentId) {
      throw new SidecarError("invalid_request", '"environmentId" is required.', 400);
    }
    await helpers.requireLocalEnv(environmentId);
    const projectId = url.searchParams.get("projectId")?.trim() || null;
    const autoProbe = url.searchParams.get("autoProbe") !== "0";
    const data = deps.mcpSchemas.getMetadata({ projectId, autoProbe });
    sendJson(response, 200, { ok: true, data });
    return;
  }

  if (action === "mcp-sync") {
    if (request.method !== "POST") {
      throw new SidecarError("method_not_allowed", "Use POST for MCP sync.", 405);
    }
    await helpers.requireSessionScope("orchestration:operate");
    helpers.requireJsonContentType(request);
    const body = await readJsonBody(request);
    const environmentId = readString(body, "environmentId");
    if (!environmentId) {
      throw new SidecarError("invalid_request", '"environmentId" is required.', 400);
    }
    await helpers.requireLocalEnv(environmentId);
    const projectId = readString(body, "projectId");
    const serverNames = Array.isArray(body.serverNames)
      ? body.serverNames.filter((item): item is string => typeof item === "string")
      : undefined;
    const disconnect = watchDisconnect(response);
    try {
      const data = await deps.mcpSchemas.syncServers({
        projectId,
        ...(serverNames ? { serverNames } : {}),
        signal: disconnect.signal,
      });
      if (!response.writableEnded && !response.destroyed) {
        sendJson(response, 200, { ok: true, data });
      }
    } finally {
      disconnect.cleanup();
    }
    return;
  }

  if (action === "mcp-note") {
    if (request.method !== "PUT") {
      throw new SidecarError("method_not_allowed", "Use PUT for MCP note.", 405);
    }
    await helpers.requireSessionScope("orchestration:operate");
    helpers.requireJsonContentType(request);
    const body = await readJsonBody(request);
    const environmentId = readString(body, "environmentId");
    if (!environmentId) {
      throw new SidecarError("invalid_request", '"environmentId" is required.', 400);
    }
    await helpers.requireLocalEnv(environmentId);
    const name = readString(body, "name");
    if (!name) {
      throw new SidecarError("invalid_request", '"name" is required.', 400);
    }
    const note = typeof body.note === "string" ? body.note : "";
    const data = deps.mcpSchemas.setNote(name, note);
    sendJson(response, 200, { ok: true, data });
    return;
  }

  if (action === "search") {
    if (request.method !== "POST") {
      throw new SidecarError("method_not_allowed", "Use POST for tool search.", 405);
    }
    await helpers.requireSessionScope("orchestration:read");
    helpers.requireJsonContentType(request);
    const body = await readJsonBody(request);
    const environmentId = readString(body, "environmentId");
    if (!environmentId) {
      throw new SidecarError("invalid_request", '"environmentId" is required.', 400);
    }
    await helpers.requireLocalEnv(environmentId);
    const query = typeof body.query === "string" ? body.query.slice(0, MAX_QUERY_CHARS) : "";
    const projectId = readString(body, "projectId");
    const kindFilter: "all" | ToolKind =
      body.kindFilter === "mcp" || body.kindFilter === "skill" ? body.kindFilter : "all";
    const candidates = parseSearchCandidates(body.candidates);
    const disconnect = watchDisconnect(response);
    try {
      const data = await deps.search.search({
        query,
        projectId,
        kindFilter,
        candidates,
        signal: disconnect.signal,
      });
      if (!response.writableEnded && !response.destroyed) {
        sendJson(response, 200, { ok: true, data });
      }
    } finally {
      disconnect.cleanup();
    }
    return;
  }

  if (action === "pinned-skills") {
    if (request.method === "GET") {
      await helpers.requireSessionScope("orchestration:read");
      const environmentId = url.searchParams.get("environmentId")?.trim() ?? "";
      const threadId = url.searchParams.get("threadId")?.trim() ?? "";
      const providerInstanceId = url.searchParams.get("providerInstanceId")?.trim() ?? "";
      if (!environmentId || !threadId || !providerInstanceId) {
        throw new SidecarError(
          "invalid_request",
          '"environmentId", "threadId", and "providerInstanceId" are required.',
          400,
        );
      }
      await helpers.requireLocalEnv(environmentId);
      const latestCompactionId = url.searchParams.get("latestCompactionId")?.trim() || null;
      const data = deps.pinnedSkills.get({
        environmentId,
        threadId,
        providerInstanceId,
        latestCompactionId,
      });
      sendJson(response, 200, { ok: true, data });
      return;
    }

    if (request.method === "PUT") {
      await helpers.requireSessionScope("orchestration:operate");
      helpers.requireJsonContentType(request);
      const body = await readJsonBody(request);
      const environmentId = readString(body, "environmentId") ?? "";
      const threadId = readString(body, "threadId") ?? "";
      const providerInstanceId = readString(body, "providerInstanceId") ?? "";
      if (!environmentId || !threadId || !providerInstanceId) {
        throw new SidecarError(
          "invalid_request",
          '"environmentId", "threadId", and "providerInstanceId" are required.',
          400,
        );
      }
      await helpers.requireLocalEnv(environmentId);
      const expectedRevision =
        typeof body.expectedRevision === "number" && Number.isInteger(body.expectedRevision)
          ? body.expectedRevision
          : undefined;
      const latestCompactionId = readString(body, "latestCompactionId");
      const data = deps.pinnedSkills.update({
        environmentId,
        threadId,
        providerInstanceId,
        items: body.items,
        ...(expectedRevision !== undefined ? { expectedRevision } : {}),
        latestCompactionId,
      });
      sendJson(response, 200, { ok: true, data });
      return;
    }

    throw new SidecarError("method_not_allowed", "Use GET or PUT for pinned skills.", 405);
  }

  if (action === "pinned-skills/prepare") {
    if (request.method !== "POST") {
      throw new SidecarError("method_not_allowed", "Use POST for pinned skills prepare.", 405);
    }
    await helpers.requireSessionScope("orchestration:operate");
    helpers.requireJsonContentType(request);
    const body = await readJsonBody(request);
    const environmentId = readString(body, "environmentId") ?? "";
    const threadId = readString(body, "threadId") ?? "";
    const providerInstanceId = readString(body, "providerInstanceId") ?? "";
    if (!environmentId || !threadId || !providerInstanceId) {
      throw new SidecarError(
        "invalid_request",
        '"environmentId", "threadId", and "providerInstanceId" are required.',
        400,
      );
    }
    await helpers.requireLocalEnv(environmentId);
    const data = deps.pinnedSkills.prepareForSend({
      environmentId,
      threadId,
      providerInstanceId,
      latestCompactionId: readString(body, "latestCompactionId"),
      freshSession: body.freshSession === true,
      forceCompaction: body.forceCompaction === true,
      isFirstTurn: body.isFirstTurn === true,
    });
    sendJson(response, 200, { ok: true, data });
    return;
  }

  if (action === "pinned-skills/mark-injected") {
    if (request.method !== "POST") {
      throw new SidecarError(
        "method_not_allowed",
        "Use POST for pinned skills mark-injected.",
        405,
      );
    }
    await helpers.requireSessionScope("orchestration:operate");
    helpers.requireJsonContentType(request);
    const body = await readJsonBody(request);
    const environmentId = readString(body, "environmentId") ?? "";
    const threadId = readString(body, "threadId") ?? "";
    const providerInstanceId = readString(body, "providerInstanceId") ?? "";
    const signature = typeof body.signature === "string" ? body.signature : "";
    if (!environmentId || !threadId || !providerInstanceId) {
      throw new SidecarError(
        "invalid_request",
        '"environmentId", "threadId", and "providerInstanceId" are required.',
        400,
      );
    }
    await helpers.requireLocalEnv(environmentId);
    const rawReason = readString(body, "reason") as ThreadPinnedSkillsPrepareReason | null;
    const data = deps.pinnedSkills.markInjected({
      environmentId,
      threadId,
      providerInstanceId,
      signature,
      compactionId: readString(body, "compactionId"),
      messageId: readString(body, "messageId"),
      ...(rawReason ? { reason: rawReason } : {}),
      cleared: body.cleared === true,
    });
    sendJson(response, 200, { ok: true, data });
    return;
  }

  if (action === "skill-detail") {
    if (request.method !== "POST") {
      throw new SidecarError("method_not_allowed", "Use POST for skill detail.", 405);
    }
    await helpers.requireSessionScope("orchestration:read");
    helpers.requireJsonContentType(request);
    if (!deps.skillDetails) {
      throw new SidecarError("unavailable", "Skill detail service is not configured.", 503);
    }
    const body = await readJsonBody(request);
    const environmentId = readString(body, "environmentId") ?? "";
    const skillPath = readString(body, "skillPath") ?? "";
    if (!environmentId || !skillPath) {
      throw new SidecarError(
        "invalid_request",
        '"environmentId" and "skillPath" are required.',
        400,
      );
    }
    await helpers.requireLocalEnv(environmentId);
    const fallbackName = readString(body, "fallbackName") ?? undefined;
    const fallbackDescription = readString(body, "fallbackDescription") ?? undefined;
    const data = deps.skillDetails.readDetail({
      skillPath,
      ...(fallbackName ? { fallbackName } : {}),
      ...(fallbackDescription ? { fallbackDescription } : {}),
    });
    sendJson(response, 200, { ok: true, data });
    return;
  }

  if (action === "skill-translate") {
    if (request.method !== "POST") {
      throw new SidecarError("method_not_allowed", "Use POST for skill translate.", 405);
    }
    await helpers.requireSessionScope("orchestration:read");
    helpers.requireJsonContentType(request);
    if (!deps.skillDetails) {
      throw new SidecarError("unavailable", "Skill translation service is not configured.", 503);
    }
    const body = await readJsonBody(request);
    const environmentId = readString(body, "environmentId") ?? "";
    if (!environmentId) {
      throw new SidecarError("invalid_request", '"environmentId" is required.', 400);
    }
    await helpers.requireLocalEnv(environmentId);
    const contentHash = readString(body, "contentHash") ?? undefined;
    const markdown = typeof body.markdown === "string" ? body.markdown : "";
    const description = readString(body, "description") ?? undefined;
    const frontmatter = sanitizeFrontmatterEntries(body.frontmatter);
    const disconnect = watchDisconnect(response);
    try {
      const data = await deps.skillDetails.translateDetail({
        ...(contentHash ? { contentHash } : {}),
        markdown,
        frontmatter,
        ...(description ? { description } : {}),
        signal: disconnect.signal,
      });
      if (!response.writableEnded && !response.destroyed) {
        sendJson(response, 200, { ok: true, data });
      }
    } finally {
      disconnect.cleanup();
    }
    return;
  }

  if (action === "translate-descriptions") {
    if (request.method !== "POST") {
      throw new SidecarError("method_not_allowed", "Use POST for translate descriptions.", 405);
    }
    await helpers.requireSessionScope("orchestration:read");
    helpers.requireJsonContentType(request);
    if (!deps.skillDetails) {
      throw new SidecarError("unavailable", "Skill translation service is not configured.", 503);
    }
    const body = await readJsonBody(request);
    const environmentId = readString(body, "environmentId") ?? "";
    if (!environmentId) {
      throw new SidecarError("invalid_request", '"environmentId" is required.', 400);
    }
    await helpers.requireLocalEnv(environmentId);
    if (!Array.isArray(body.items)) {
      throw new SidecarError("invalid_request", '"items" must be an array.', 400);
    }
    const items: ToolDescriptionTranslateItem[] = [];
    for (const rawItem of body.items) {
      if (!isRecord(rawItem)) continue;
      const id = typeof rawItem.id === "string" ? rawItem.id.trim() : "";
      const text = typeof rawItem.text === "string" ? rawItem.text : "";
      if (!id || !text.trim()) continue;
      items.push({ id: id.slice(0, 256), text });
    }
    const disconnect = watchDisconnect(response);
    try {
      const data = await deps.skillDetails.translateDescriptions({
        items,
        signal: disconnect.signal,
      });
      if (!response.writableEnded && !response.destroyed) {
        sendJson(response, 200, { ok: true, data });
      }
    } finally {
      disconnect.cleanup();
    }
    return;
  }

  throw new SidecarError("not_found", "Unknown tools endpoint.", 404);
}
