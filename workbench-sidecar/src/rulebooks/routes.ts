import type { IncomingMessage, ServerResponse } from "node:http";

import { SidecarError } from "../errors.ts";
import { isRecord, readJsonBody, readString, sendJson } from "../util.ts";
import { handleInboxRoute } from "./inboxRoutes.ts";
import type { RulebooksService } from "./service.ts";
import type { RulebookPrepareReason } from "./types.ts";

export interface RulebooksRouteHelpers {
  readonly requireSessionScope: (
    scope: "orchestration:read" | "orchestration:operate",
  ) => Promise<string | null>;
  readonly requireLocalEnv: (environmentId: string) => Promise<void>;
  readonly requireJsonContentType: (request: IncomingMessage) => void;
}

const MAX_PACK_BODY_BYTES = 1024 * 1024;
const MAX_TRANSLATE_BODY_BYTES = 256 * 1024;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/u;

const VALID_PREPARE_REASONS: ReadonlySet<string> = new Set<RulebookPrepareReason>([
  "first_turn",
  "fresh_session",
  "compaction",
  "provider_changed",
  "changed",
  "cleared",
]);

function requireEnvironmentQuery(url: URL): string {
  const environmentId = url.searchParams.get("environmentId")?.trim();
  if (!environmentId || CONTROL_CHARS_RE.test(environmentId)) {
    throw new SidecarError("invalid_request", '"environmentId" is required.', 400);
  }
  return environmentId;
}

function requireEnvironmentBody(body: Readonly<Record<string, unknown>>): string {
  const environmentId = readString(body, "environmentId")?.trim();
  if (!environmentId || CONTROL_CHARS_RE.test(environmentId)) {
    throw new SidecarError("invalid_request", '"environmentId" is required.', 400);
  }
  return environmentId;
}

function readOptionalStringField(
  body: Readonly<Record<string, unknown>>,
  key: string,
): string | undefined {
  if (!(key in body) || body[key] === undefined) return undefined;
  if (typeof body[key] !== "string") {
    throw new SidecarError("invalid_request", `"${key}" must be a string.`, 400);
  }
  return body[key];
}

function readOptionalNullableString(
  body: Readonly<Record<string, unknown>>,
  key: string,
): string | null | undefined {
  if (!(key in body) || body[key] === undefined) return undefined;
  const value = body[key];
  if (value === null) return null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  throw new SidecarError("invalid_request", `"${key}" must be a string or null.`, 400);
}

function readOptionalBoolean(
  body: Readonly<Record<string, unknown>>,
  key: string,
): boolean | undefined {
  if (!(key in body) || body[key] === undefined) return undefined;
  if (typeof body[key] !== "boolean") {
    throw new SidecarError("invalid_request", `"${key}" must be a boolean.`, 400);
  }
  return body[key];
}

function readOptionalStringArray(
  body: Readonly<Record<string, unknown>>,
  key: string,
): string[] | undefined {
  if (!(key in body) || body[key] === undefined) return undefined;
  const raw = body[key];
  if (!Array.isArray(raw)) {
    throw new SidecarError("invalid_request", `"${key}" must be an array of strings.`, 400);
  }
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") {
      throw new SidecarError("invalid_request", `"${key}" must be an array of strings.`, 400);
    }
    out.push(item);
  }
  return out;
}

function readRequiredStringArray(body: Readonly<Record<string, unknown>>, key: string): string[] {
  const value = readOptionalStringArray(body, key);
  if (value === undefined) {
    throw new SidecarError("invalid_request", `"${key}" must be an array of strings.`, 400);
  }
  return value;
}

function readOptionalBindingMap(
  body: Readonly<Record<string, unknown>>,
  key: string,
): Readonly<Record<string, readonly string[]>> | undefined {
  if (!(key in body) || body[key] === undefined) return undefined;
  const raw = body[key];
  if (!isRecord(raw)) {
    throw new SidecarError("invalid_request", `"${key}" must be a JSON object.`, 400);
  }
  const out: Record<string, readonly string[]> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!Array.isArray(v) || !v.every((item): item is string => typeof item === "string")) {
      throw new SidecarError("invalid_request", `"${key}.${k}" must be an array of strings.`, 400);
    }
    out[k] = v;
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

export async function handleRulebooksRoute(
  action: string,
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  service: RulebooksService,
  helpers: RulebooksRouteHelpers,
): Promise<void> {
  if (
    await handleInboxRoute(action, request, response, url, service, {
      ...helpers,
      requireEnvironmentQuery,
      requireEnvironmentBody,
      watchDisconnect,
    })
  )
    return;
  if (action === "overview") {
    if (request.method !== "GET") {
      throw new SidecarError("method_not_allowed", "Use GET for rulebooks overview.", 405);
    }
    await helpers.requireSessionScope("orchestration:read");
    const environmentId = requireEnvironmentQuery(url);
    await helpers.requireLocalEnv(environmentId);
    const data = await service.listOverview();
    sendJson(response, 200, data);
    return;
  }

  if (action === "pack") {
    if (request.method === "GET") {
      await helpers.requireSessionScope("orchestration:read");
      const environmentId = requireEnvironmentQuery(url);
      await helpers.requireLocalEnv(environmentId);
      const id = url.searchParams.get("id")?.trim() ?? "";
      if (!id) {
        throw new SidecarError("invalid_request", '"id" is required.', 400);
      }
      const pack = await service.getPack(id);
      sendJson(response, 200, pack);
      return;
    }

    if (request.method === "PUT") {
      await helpers.requireSessionScope("orchestration:operate");
      helpers.requireJsonContentType(request);
      const body = await readJsonBody(request, MAX_PACK_BODY_BYTES);
      const environmentId = requireEnvironmentBody(body);
      await helpers.requireLocalEnv(environmentId);
      const id = readString(body, "id") ?? "";
      if (!id) {
        throw new SidecarError("invalid_request", '"id" is required.', 400);
      }
      const title = readOptionalStringField(body, "title");
      const description = readOptionalStringField(body, "description");
      const group = readOptionalStringField(body, "group");
      const summaryLines = readOptionalStringArray(body, "summaryLines");
      const packBody = readOptionalStringField(body, "body");
      const boundRepos = readOptionalStringArray(body, "boundRepos");
      const boundProjects = readOptionalStringArray(body, "boundProjects");
      const commitMessage = readOptionalStringField(body, "commitMessage");
      const result = await service.savePack({
        id,
        ...(title !== undefined ? { title } : {}),
        ...(description !== undefined ? { description } : {}),
        ...(group !== undefined ? { group } : {}),
        ...(summaryLines !== undefined ? { summaryLines } : {}),
        ...(packBody !== undefined ? { body: packBody } : {}),
        ...(boundRepos !== undefined ? { boundRepos } : {}),
        ...(boundProjects !== undefined ? { boundProjects } : {}),
        ...(commitMessage !== undefined ? { commitMessage } : {}),
      });
      sendJson(response, 200, result);
      return;
    }

    if (request.method === "DELETE") {
      await helpers.requireSessionScope("orchestration:operate");
      const environmentId = requireEnvironmentQuery(url);
      await helpers.requireLocalEnv(environmentId);
      const id = url.searchParams.get("id")?.trim() ?? "";
      if (!id) {
        throw new SidecarError("invalid_request", '"id" is required.', 400);
      }
      const result = await service.deletePack(id);
      sendJson(response, 200, result);
      return;
    }

    throw new SidecarError(
      "method_not_allowed",
      "Use GET, PUT, or DELETE for rulebooks pack.",
      405,
    );
  }

  if (action === "pack/delete") {
    if (request.method !== "POST") {
      throw new SidecarError("method_not_allowed", "Use POST for rulebooks pack/delete.", 405);
    }
    await helpers.requireSessionScope("orchestration:operate");
    helpers.requireJsonContentType(request);
    const body = await readJsonBody(request);
    const environmentId = requireEnvironmentBody(body);
    await helpers.requireLocalEnv(environmentId);
    const id = readString(body, "id") ?? "";
    if (!id) {
      throw new SidecarError("invalid_request", '"id" is required.', 400);
    }
    const result = await service.deletePack(id);
    sendJson(response, 200, result);
    return;
  }

  if (action === "groups") {
    if (request.method !== "PUT") {
      throw new SidecarError("method_not_allowed", "Use PUT for rulebooks groups.", 405);
    }
    await helpers.requireSessionScope("orchestration:operate");
    helpers.requireJsonContentType(request);
    const body = await readJsonBody(request);
    const environmentId = requireEnvironmentBody(body);
    await helpers.requireLocalEnv(environmentId);
    const result = await service.saveGroups(body.groups);
    sendJson(response, 200, result);
    return;
  }

  if (action === "bindings") {
    if (request.method !== "PUT") {
      throw new SidecarError("method_not_allowed", "Use PUT for rulebooks bindings.", 405);
    }
    await helpers.requireSessionScope("orchestration:operate");
    helpers.requireJsonContentType(request);
    const body = await readJsonBody(request);
    const environmentId = requireEnvironmentBody(body);
    await helpers.requireLocalEnv(environmentId);
    const packId = readString(body, "packId");
    if (packId !== null) {
      const repos = readOptionalStringArray(body, "repos");
      const projects = readOptionalStringArray(body, "projects");
      const result = await service.setPackBindings(packId, {
        ...(repos !== undefined ? { repos } : {}),
        ...(projects !== undefined ? { projects } : {}),
      });
      sendJson(response, 200, result);
      return;
    }
    const repoBindings = readOptionalBindingMap(body, "repoBindings");
    const projectBindings = readOptionalBindingMap(body, "projectBindings");
    const result = await service.updateBindings({
      ...(repoBindings !== undefined ? { repoBindings } : {}),
      ...(projectBindings !== undefined ? { projectBindings } : {}),
    });
    sendJson(response, 200, result);
    return;
  }

  if (action === "history") {
    if (request.method !== "GET") {
      throw new SidecarError("method_not_allowed", "Use GET for rulebooks history.", 405);
    }
    await helpers.requireSessionScope("orchestration:read");
    const environmentId = requireEnvironmentQuery(url);
    await helpers.requireLocalEnv(environmentId);
    const packId = url.searchParams.get("packId")?.trim() || undefined;
    const rawLimit = url.searchParams.get("limit");
    let limit: number | undefined;
    if (rawLimit !== null && rawLimit.trim() !== "") {
      const parsed = Number(rawLimit);
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw new SidecarError("invalid_request", '"limit" must be a positive integer.', 400);
      }
      limit = parsed;
    }
    const commits = await service.listHistory({
      ...(packId !== undefined ? { packId } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
    sendJson(response, 200, { commits });
    return;
  }

  if (action === "commit-diff") {
    if (request.method !== "GET") {
      throw new SidecarError("method_not_allowed", "Use GET for rulebooks commit-diff.", 405);
    }
    await helpers.requireSessionScope("orchestration:read");
    const environmentId = requireEnvironmentQuery(url);
    await helpers.requireLocalEnv(environmentId);
    const sha = url.searchParams.get("sha")?.trim() ?? "";
    if (!sha) {
      throw new SidecarError("invalid_request", '"sha" is required.', 400);
    }
    const diff = await service.getCommitDiff(sha);
    sendJson(response, 200, diff);
    return;
  }

  if (action === "rollback") {
    if (request.method !== "POST") {
      throw new SidecarError("method_not_allowed", "Use POST for rulebooks rollback.", 405);
    }
    await helpers.requireSessionScope("orchestration:operate");
    helpers.requireJsonContentType(request);
    const body = await readJsonBody(request);
    const environmentId = requireEnvironmentBody(body);
    await helpers.requireLocalEnv(environmentId);
    const sha = readString(body, "sha") ?? "";
    if (!sha) {
      throw new SidecarError("invalid_request", '"sha" is required.', 400);
    }
    const packId = readString(body, "packId") ?? undefined;
    const result = await service.rollbackToCommit(sha, packId);
    sendJson(response, 200, result);
    return;
  }

  if (action === "import-hindsight-page") {
    if (request.method !== "POST") {
      throw new SidecarError(
        "method_not_allowed",
        "Use POST for rulebooks import-hindsight-page.",
        405,
      );
    }
    await helpers.requireSessionScope("orchestration:operate");
    helpers.requireJsonContentType(request);
    const body = await readJsonBody(request);
    const environmentId = requireEnvironmentBody(body);
    await helpers.requireLocalEnv(environmentId);
    const bankId = readString(body, "bankId") ?? "";
    const pageId = readString(body, "pageId") ?? "";
    const packId = readString(body, "packId") ?? "";
    if (!bankId || !pageId || !packId) {
      throw new SidecarError(
        "invalid_request",
        '"bankId", "pageId", and "packId" are required.',
        400,
      );
    }
    const group = readOptionalStringField(body, "group");
    const repos = readOptionalStringArray(body, "repos");
    const projects = readOptionalStringArray(body, "projects");
    const disconnect = watchDisconnect(response);
    try {
      const result = await service.importFromHindsightPage({
        bankId,
        pageId,
        packId,
        ...(group !== undefined ? { group } : {}),
        ...(repos !== undefined ? { repos } : {}),
        ...(projects !== undefined ? { projects } : {}),
        signal: disconnect.signal,
      });
      if (!response.writableEnded && !response.destroyed) {
        sendJson(response, 200, result);
      }
    } finally {
      disconnect.cleanup();
    }
    return;
  }

  if (action === "translate") {
    if (request.method !== "POST") {
      throw new SidecarError("method_not_allowed", "Use POST for rulebooks translate.", 405);
    }
    await helpers.requireSessionScope("orchestration:read");
    helpers.requireJsonContentType(request);
    const body = await readJsonBody(request, MAX_TRANSLATE_BODY_BYTES);
    const environmentId = requireEnvironmentBody(body);
    await helpers.requireLocalEnv(environmentId);
    const content = readOptionalStringField(body, "content");
    const packId = readString(body, "packId") ?? undefined;
    const disconnect = watchDisconnect(response);
    try {
      const result = await service.translateContent({
        ...(content !== undefined ? { content } : {}),
        ...(packId !== undefined ? { packId } : {}),
        signal: disconnect.signal,
      });
      if (!response.writableEnded && !response.destroyed) {
        sendJson(response, 200, result);
      }
    } finally {
      disconnect.cleanup();
    }
    return;
  }

  if (action === "thread") {
    if (request.method !== "GET") {
      throw new SidecarError("method_not_allowed", "Use GET for rulebooks thread.", 405);
    }
    await helpers.requireSessionScope("orchestration:read");
    const environmentId = requireEnvironmentQuery(url);
    await helpers.requireLocalEnv(environmentId);
    const threadId = url.searchParams.get("threadId")?.trim() ?? "";
    const projectId = url.searchParams.get("projectId")?.trim() || null;
    const workspaceRoot = url.searchParams.get("workspaceRoot")?.trim() || null;
    const repoNames = url.searchParams.has("repoName")
      ? url.searchParams
          .getAll("repoName")
          .map((item) => item.trim())
          .filter(Boolean)
      : undefined;
    const repoPaths = url.searchParams.has("repoPath")
      ? url.searchParams
          .getAll("repoPath")
          .map((item) => item.trim())
          .filter(Boolean)
      : undefined;
    const latestCompactionId = url.searchParams.get("latestCompactionId")?.trim() || null;
    const providerInstanceId = url.searchParams.get("providerInstanceId")?.trim() || null;
    const result = service.getThreadRulebooks({
      threadId,
      projectId,
      workspaceRoot,
      ...(repoNames !== undefined ? { repoNames } : {}),
      ...(repoPaths !== undefined ? { repoPaths } : {}),
      latestCompactionId,
      providerInstanceId,
    });
    sendJson(response, 200, result);
    return;
  }

  if (action === "thread/resolve") {
    if (request.method !== "POST") {
      throw new SidecarError("method_not_allowed", "Use POST for rulebooks thread/resolve.", 405);
    }
    await helpers.requireSessionScope("orchestration:read");
    helpers.requireJsonContentType(request);
    const body = await readJsonBody(request);
    const environmentId = requireEnvironmentBody(body);
    await helpers.requireLocalEnv(environmentId);
    const threadId = readString(body, "threadId") ?? "";
    const projectId = readOptionalNullableString(body, "projectId");
    const workspaceRoot = readOptionalNullableString(body, "workspaceRoot");
    const repoNames = readOptionalStringArray(body, "repoNames");
    const repoPaths = readOptionalStringArray(body, "repoPaths");
    const latestCompactionId = readOptionalNullableString(body, "latestCompactionId");
    const providerInstanceId = readOptionalNullableString(body, "providerInstanceId");
    const result = service.getThreadRulebooks({
      threadId,
      ...(projectId !== undefined ? { projectId } : {}),
      ...(workspaceRoot !== undefined ? { workspaceRoot } : {}),
      ...(repoNames !== undefined ? { repoNames } : {}),
      ...(repoPaths !== undefined ? { repoPaths } : {}),
      ...(latestCompactionId !== undefined ? { latestCompactionId } : {}),
      ...(providerInstanceId !== undefined ? { providerInstanceId } : {}),
    });
    sendJson(response, 200, result);
    return;
  }

  if (action === "thread/overrides") {
    if (request.method !== "PUT") {
      throw new SidecarError("method_not_allowed", "Use PUT for rulebooks thread/overrides.", 405);
    }
    await helpers.requireSessionScope("orchestration:operate");
    helpers.requireJsonContentType(request);
    const body = await readJsonBody(request);
    const environmentId = requireEnvironmentBody(body);
    await helpers.requireLocalEnv(environmentId);
    const threadId = readString(body, "threadId") ?? "";
    const pinnedPackIds = readRequiredStringArray(body, "pinnedPackIds");
    const suppressedPackIds = readRequiredStringArray(body, "suppressedPackIds");
    const projectId = readOptionalNullableString(body, "projectId");
    const workspaceRoot = readOptionalNullableString(body, "workspaceRoot");
    const repoNames = readOptionalStringArray(body, "repoNames");
    const repoPaths = readOptionalStringArray(body, "repoPaths");
    const latestCompactionId = readOptionalNullableString(body, "latestCompactionId");
    const providerInstanceId = readOptionalNullableString(body, "providerInstanceId");
    const result = await service.setThreadOverrides({
      threadId,
      pinnedPackIds,
      suppressedPackIds,
      ...(projectId !== undefined ? { projectId } : {}),
      ...(workspaceRoot !== undefined ? { workspaceRoot } : {}),
      ...(repoNames !== undefined ? { repoNames } : {}),
      ...(repoPaths !== undefined ? { repoPaths } : {}),
      ...(latestCompactionId !== undefined ? { latestCompactionId } : {}),
      ...(providerInstanceId !== undefined ? { providerInstanceId } : {}),
    });
    sendJson(response, 200, result);
    return;
  }

  if (action === "thread/prepare-send") {
    if (request.method !== "POST") {
      throw new SidecarError(
        "method_not_allowed",
        "Use POST for rulebooks thread/prepare-send.",
        405,
      );
    }
    await helpers.requireSessionScope("orchestration:read");
    helpers.requireJsonContentType(request);
    const body = await readJsonBody(request);
    const environmentId = requireEnvironmentBody(body);
    await helpers.requireLocalEnv(environmentId);
    const threadId = readString(body, "threadId") ?? "";
    const projectId = readOptionalNullableString(body, "projectId");
    const workspaceRoot = readOptionalNullableString(body, "workspaceRoot");
    const repoNames = readOptionalStringArray(body, "repoNames");
    const repoPaths = readOptionalStringArray(body, "repoPaths");
    const latestCompactionId = readOptionalNullableString(body, "latestCompactionId");
    const providerInstanceId = readOptionalNullableString(body, "providerInstanceId");
    const freshSession = readOptionalBoolean(body, "freshSession") ?? false;
    const forceCompaction = readOptionalBoolean(body, "forceCompaction") ?? false;
    const isFirstTurn = readOptionalBoolean(body, "isFirstTurn") ?? false;
    const result = service.prepareSend({
      threadId,
      ...(projectId !== undefined ? { projectId } : {}),
      ...(workspaceRoot !== undefined ? { workspaceRoot } : {}),
      ...(repoNames !== undefined ? { repoNames } : {}),
      ...(repoPaths !== undefined ? { repoPaths } : {}),
      ...(latestCompactionId !== undefined ? { latestCompactionId } : {}),
      ...(providerInstanceId !== undefined ? { providerInstanceId } : {}),
      freshSession,
      forceCompaction,
      isFirstTurn,
    });
    sendJson(response, 200, result);
    return;
  }

  if (action === "thread/mark-injected") {
    if (request.method !== "POST") {
      throw new SidecarError(
        "method_not_allowed",
        "Use POST for rulebooks thread/mark-injected.",
        405,
      );
    }
    await helpers.requireSessionScope("orchestration:operate");
    helpers.requireJsonContentType(request);
    const body = await readJsonBody(request);
    const environmentId = requireEnvironmentBody(body);
    await helpers.requireLocalEnv(environmentId);
    const threadId = readString(body, "threadId") ?? "";
    if (typeof body.signature !== "string") {
      throw new SidecarError("invalid_request", '"signature" must be a string.', 400);
    }
    const compactionId = readOptionalNullableString(body, "compactionId");
    const providerInstanceId = readOptionalNullableString(body, "providerInstanceId");
    const messageId = readOptionalNullableString(body, "messageId");
    const rawReason = readString(body, "reason");
    const reason =
      rawReason !== null && VALID_PREPARE_REASONS.has(rawReason)
        ? (rawReason as RulebookPrepareReason)
        : undefined;
    const result = await service.markInjected({
      threadId,
      signature: body.signature,
      ...(compactionId !== undefined ? { compactionId } : {}),
      ...(providerInstanceId !== undefined ? { providerInstanceId } : {}),
      ...(messageId !== undefined ? { messageId } : {}),
      ...(reason !== undefined ? { reason } : {}),
    });
    sendJson(response, 200, result);
    return;
  }

  if (action === "magpie") {
    if (request.method !== "GET") {
      throw new SidecarError("method_not_allowed", "Use GET for rulebooks magpie.", 405);
    }
    await helpers.requireSessionScope("orchestration:read");
    const environmentId = requireEnvironmentQuery(url);
    await helpers.requireLocalEnv(environmentId);
    const result = await service.listMagpieSkills();
    sendJson(response, 200, result);
    return;
  }

  if (action === "magpie/agents") {
    if (request.method !== "POST") {
      throw new SidecarError("method_not_allowed", "Use POST for rulebooks magpie/agents.", 405);
    }
    await helpers.requireSessionScope("orchestration:operate");
    helpers.requireJsonContentType(request);
    const body = await readJsonBody(request);
    const environmentId = requireEnvironmentBody(body);
    await helpers.requireLocalEnv(environmentId);
    const name = readString(body, "name") ?? "";
    if (!name) {
      throw new SidecarError("invalid_request", '"name" is required.', 400);
    }
    const agents = readRequiredStringArray(body, "agents");
    const result = await service.setMagpieSkillAgents({ name, agents });
    sendJson(response, 200, result);
    return;
  }

  throw new SidecarError("not_found", "Unknown rulebooks endpoint.", 404);
}
