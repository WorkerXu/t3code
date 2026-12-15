import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";

import { SidecarError } from "../errors.ts";
import { isRecord, readJsonBody, readString, sendJson } from "../util.ts";
import type { AntigravitySkillsSyncService } from "./antigravitySkillsSync.ts";
import type { McpSchemaService } from "./mcpSchemas.ts";
import type { ToolSearchService } from "./search.ts";
import { sanitizeFrontmatterEntries, type LocalSkillDetailService } from "./skillDetails.ts";
import type { ToolDescriptionTranslateItem, ToolKind, ToolSearchCandidate } from "./types.ts";

export interface ToolsRouteDeps {
  readonly mcpSchemas: McpSchemaService;
  readonly search: ToolSearchService;
  readonly skillDetails?: LocalSkillDetailService;
  readonly antigravitySkillsSync?: AntigravitySkillsSyncService;
}

export interface ToolsRouteHelpers {
  readonly requireSessionScope: (
    scope: "orchestration:read" | "orchestration:operate",
  ) => Promise<string | null>;
  readonly requireLocalEnv: (environmentId: string) => Promise<void>;
  readonly requireJsonContentType: (request: IncomingMessage) => void;
}

const MAX_SEARCH_CANDIDATES = 256;
const MAX_SKILL_POLICY_PATHS = 256;
const MAX_DISABLED_SKILLS = 512;
const MAX_QUERY_CHARS = 256;
const SKILL_TRANSLATE_MAX_BODY_BYTES = 512 * 1024;
const TRANSLATE_DESCRIPTIONS_MAX_BODY_BYTES = 256 * 1024;

function parseOptionalDriver(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.length > 64 || !/^[a-zA-Z0-9._-]+$/u.test(trimmed)) {
    throw new SidecarError("invalid_request", '"driver" is invalid.', 400);
  }
  return trimmed;
}

function parseOptionalCwd(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (
    trimmed.length > 1024 ||
    /[\u0000-\u001f\u007f]/u.test(trimmed) ||
    !path.isAbsolute(trimmed)
  ) {
    throw new SidecarError("invalid_request", '"cwd" must be an absolute path.', 400);
  }
  return trimmed;
}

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
    const shortDescription =
      typeof entry.shortDescription === "string" && entry.shortDescription.trim()
        ? entry.shortDescription.trim().slice(0, 320)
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
      ...(shortDescription ? { shortDescription } : {}),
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
    const driver = parseOptionalDriver(url.searchParams.get("driver"));
    const cwd = parseOptionalCwd(url.searchParams.get("cwd"));
    const autoProbe = url.searchParams.get("autoProbe") !== "0";
    const data = deps.mcpSchemas.getMetadata({ projectId, driver, cwd, autoProbe });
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
    const driver = parseOptionalDriver(readString(body, "driver"));
    const cwd = parseOptionalCwd(readString(body, "cwd"));
    const serverNames = Array.isArray(body.serverNames)
      ? body.serverNames.filter((item): item is string => typeof item === "string")
      : undefined;
    const disconnect = watchDisconnect(response);
    try {
      const data = await deps.mcpSchemas.syncServers({
        projectId,
        driver,
        cwd,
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
    const driver = parseOptionalDriver(readString(body, "driver"));
    const cwd = parseOptionalCwd(readString(body, "cwd"));
    const kindFilter: "all" | ToolKind =
      body.kindFilter === "mcp" || body.kindFilter === "skill" ? body.kindFilter : "all";
    const candidates = parseSearchCandidates(body.candidates);
    const disconnect = watchDisconnect(response);
    try {
      const data = await deps.search.search({
        query,
        projectId,
        driver,
        cwd,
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

  if (action === "skill-policies") {
    if (request.method !== "POST") {
      throw new SidecarError("method_not_allowed", "Use POST for skill policies.", 405);
    }
    await helpers.requireSessionScope("orchestration:read");
    helpers.requireJsonContentType(request);
    if (!deps.skillDetails) {
      throw new SidecarError("unavailable", "Skill detail service is not configured.", 503);
    }
    const body = await readJsonBody(request);
    const environmentId = readString(body, "environmentId") ?? "";
    if (!environmentId) {
      throw new SidecarError("invalid_request", '"environmentId" is required.', 400);
    }
    await helpers.requireLocalEnv(environmentId);
    if (!Array.isArray(body.skillPaths)) {
      throw new SidecarError("invalid_request", '"skillPaths" must be an array.', 400);
    }
    if (body.skillPaths.length > MAX_SKILL_POLICY_PATHS) {
      throw new SidecarError(
        "invalid_request",
        `At most ${String(MAX_SKILL_POLICY_PATHS)} skillPaths are allowed.`,
        400,
      );
    }
    const skillPaths = body.skillPaths.filter((item): item is string => typeof item === "string");
    const data = deps.skillDetails.readPolicies({ skillPaths });
    sendJson(response, 200, { ok: true, data });
    return;
  }

  if (action === "antigravity-builtin-skills") {
    if (request.method !== "GET") {
      throw new SidecarError("method_not_allowed", "Use GET for Antigravity built-in skills.", 405);
    }
    await helpers.requireSessionScope("orchestration:read");
    if (!deps.skillDetails) {
      throw new SidecarError("unavailable", "Skill detail service is not configured.", 503);
    }
    const environmentId = url.searchParams.get("environmentId")?.trim() ?? "";
    if (!environmentId) {
      throw new SidecarError("invalid_request", '"environmentId" is required.', 400);
    }
    await helpers.requireLocalEnv(environmentId);
    const data = deps.skillDetails.listAntigravityBuiltInSkills();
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
    const body = await readJsonBody(request, SKILL_TRANSLATE_MAX_BODY_BYTES);
    const environmentId = readString(body, "environmentId") ?? "";
    if (!environmentId) {
      throw new SidecarError("invalid_request", '"environmentId" is required.', 400);
    }
    await helpers.requireLocalEnv(environmentId);
    const skillPath = readString(body, "skillPath") ?? undefined;
    const contentHash = readString(body, "contentHash") ?? undefined;
    const markdown = typeof body.markdown === "string" ? body.markdown : "";
    const description = readString(body, "description") ?? undefined;
    const frontmatter = sanitizeFrontmatterEntries(body.frontmatter);
    const disconnect = watchDisconnect(response);
    try {
      const data = await deps.skillDetails.translateDetail({
        ...(skillPath ? { skillPath } : {}),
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
    const body = await readJsonBody(request, TRANSLATE_DESCRIPTIONS_MAX_BODY_BYTES);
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

  if (action === "antigravity-skills-sync") {
    if (request.method !== "POST") {
      throw new SidecarError("method_not_allowed", "Use POST for Antigravity skills sync.", 405);
    }
    await helpers.requireSessionScope("orchestration:operate");
    helpers.requireJsonContentType(request);
    if (!deps.antigravitySkillsSync) {
      throw new SidecarError(
        "unavailable",
        "Antigravity skills sync service is not configured.",
        503,
      );
    }
    const body = await readJsonBody(request);
    const environmentId = readString(body, "environmentId") ?? "";
    const projectId = readString(body, "projectId") ?? "";
    const threadId = readString(body, "threadId");
    if (!environmentId || !projectId) {
      throw new SidecarError(
        "invalid_request",
        '"environmentId" and "projectId" are required.',
        400,
      );
    }
    await helpers.requireLocalEnv(environmentId);
    let disabledSkills: readonly string[] | undefined;
    if (body.disabledSkills !== undefined) {
      if (!Array.isArray(body.disabledSkills)) {
        throw new SidecarError("invalid_request", '"disabledSkills" must be an array.', 400);
      }
      if (body.disabledSkills.length > MAX_DISABLED_SKILLS) {
        throw new SidecarError(
          "invalid_request",
          `At most ${String(MAX_DISABLED_SKILLS)} disabledSkills are allowed.`,
          400,
        );
      }
      disabledSkills = body.disabledSkills.filter(
        (item): item is string => typeof item === "string",
      );
    }
    const data = threadId
      ? await deps.antigravitySkillsSync.syncThreadWorktree({
          projectId,
          threadId,
          ...(disabledSkills !== undefined ? { disabledSkills } : {}),
        })
      : await deps.antigravitySkillsSync.syncProject({
          projectId,
          ...(disabledSkills !== undefined ? { disabledSkills } : {}),
        });
    sendJson(response, 200, { ok: true, data });
    return;
  }

  throw new SidecarError("not_found", "Unknown tools endpoint.", 404);
}
