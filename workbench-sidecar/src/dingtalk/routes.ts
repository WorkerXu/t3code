import type { IncomingMessage, ServerResponse } from "node:http";

import { SidecarError } from "../errors.ts";
import { isRecord, readJsonBody, readString, sendJson } from "../util.ts";
import type { DingTalkAgentCatalog, DingTalkAgentSettingsStore } from "./agents.ts";
import type { DingTalkDispatcher } from "./dispatch.ts";
import type { DingTalkDwsClient } from "./dws/client.ts";
import type { DingTalkDwsInstaller } from "./dws/install.ts";
import type { DingTalkMentionService } from "./mentions.ts";
import type { DingTalkService } from "./service.ts";
import type { DingTalkConversation, DingTalkMessage } from "./types.ts";

export interface DingTalkRouteDeps {
  readonly installer: DingTalkDwsInstaller;
  readonly client: DingTalkDwsClient;
  readonly service: DingTalkService;
  readonly agentSettings: DingTalkAgentSettingsStore;
  readonly agentCatalog: DingTalkAgentCatalog;
  readonly dispatcher: DingTalkDispatcher;
  readonly mentions: DingTalkMentionService;
}

export interface DingTalkRouteHelpers {
  readonly requireSessionScope: (
    scope: "orchestration:read" | "orchestration:operate",
  ) => Promise<string | null>;
  readonly requireLocalEnv: (environmentId: string) => Promise<void>;
  readonly requireJsonContentType: (request: IncomingMessage) => void;
}

function requireQueryString(url: URL, key: string): string {
  const value = url.searchParams.get(key) ?? "";
  if (value.trim() === "" || value.length > 512 || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new SidecarError("invalid_request", `"${key}" is required.`, 400);
  }
  return value;
}

function requireBodyString(
  source: Readonly<Record<string, unknown>>,
  key: string,
  maxLength = 4_096,
): string {
  const value = readString(source, key);
  if (value === null || value.length > maxLength) {
    throw new SidecarError("invalid_request", `"${key}" is required.`, 400);
  }
  return value;
}

function optionalPositiveInt(raw: string | null, fallback: number, max: number): number {
  if (raw === null || raw.trim() === "") return fallback;
  const num = Number(raw);
  if (!Number.isSafeInteger(num) || num <= 0 || num > max) {
    throw new SidecarError("invalid_request", "Numeric query parameter is invalid.", 400);
  }
  return num;
}

export async function handleDingTalkRoute(
  action: string,
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  deps: DingTalkRouteDeps,
  helpers: DingTalkRouteHelpers,
): Promise<void> {
  switch (action) {
    case "status": {
      if (request.method !== "GET") {
        throw new SidecarError("method_not_allowed", "Use GET for dingtalk status.", 405);
      }
      await helpers.requireSessionScope("orchestration:read");
      await helpers.requireLocalEnv(requireQueryString(url, "environmentId"));
      const refresh = url.searchParams.get("refresh") === "1";
      sendJson(response, 200, await deps.service.status(refresh));
      return;
    }
    case "dws/install": {
      if (request.method !== "POST") {
        throw new SidecarError("method_not_allowed", "Use POST for dingtalk dws/install.", 405);
      }
      await helpers.requireSessionScope("orchestration:operate");
      helpers.requireJsonContentType(request);
      const body = await readJsonBody(request);
      await helpers.requireLocalEnv(requireBodyString(body, "environmentId", 512));
      const version = readString(body, "version") ?? undefined;
      sendJson(response, 200, await deps.installer.start(version));
      return;
    }
    case "login/start": {
      if (request.method !== "POST") {
        throw new SidecarError("method_not_allowed", "Use POST for dingtalk login/start.", 405);
      }
      await helpers.requireSessionScope("orchestration:operate");
      helpers.requireJsonContentType(request);
      const body = await readJsonBody(request);
      await helpers.requireLocalEnv(requireBodyString(body, "environmentId", 512));
      sendJson(response, 200, await deps.client.startLogin());
      return;
    }
    case "login/cancel": {
      if (request.method !== "POST") {
        throw new SidecarError("method_not_allowed", "Use POST for dingtalk login/cancel.", 405);
      }
      await helpers.requireSessionScope("orchestration:operate");
      helpers.requireJsonContentType(request);
      const body = await readJsonBody(request);
      await helpers.requireLocalEnv(requireBodyString(body, "environmentId", 512));
      deps.client.cancelLogin();
      sendJson(response, 200, { cancelled: true });
      return;
    }
    case "conversations": {
      if (request.method !== "GET") {
        throw new SidecarError("method_not_allowed", "Use GET for dingtalk conversations.", 405);
      }
      await helpers.requireSessionScope("orchestration:read");
      await helpers.requireLocalEnv(requireQueryString(url, "environmentId"));
      sendJson(response, 200, await deps.service.conversations());
      return;
    }
    case "messages": {
      if (request.method !== "GET") {
        throw new SidecarError("method_not_allowed", "Use GET for dingtalk messages.", 405);
      }
      await helpers.requireSessionScope("orchestration:read");
      await helpers.requireLocalEnv(requireQueryString(url, "environmentId"));
      const conversationId = requireQueryString(url, "conversationId");
      const limit = optionalPositiveInt(url.searchParams.get("limit"), 40, 100);
      const rawBefore = url.searchParams.get("before");
      const before =
        rawBefore !== null && rawBefore.trim() !== ""
          ? optionalPositiveInt(rawBefore, 0, Number.MAX_SAFE_INTEGER)
          : undefined;
      sendJson(
        response,
        200,
        await deps.service.messages({
          conversationId,
          limit,
          ...(before !== undefined ? { before } : {}),
        }),
      );
      return;
    }
    case "members": {
      if (request.method !== "GET") {
        throw new SidecarError("method_not_allowed", "Use GET for dingtalk members.", 405);
      }
      await helpers.requireSessionScope("orchestration:read");
      await helpers.requireLocalEnv(requireQueryString(url, "environmentId"));
      const conversationId = requireQueryString(url, "conversationId");
      sendJson(response, 200, await deps.service.members(conversationId));
      return;
    }
    case "search": {
      if (request.method !== "GET") {
        throw new SidecarError("method_not_allowed", "Use GET for dingtalk search.", 405);
      }
      await helpers.requireSessionScope("orchestration:read");
      await helpers.requireLocalEnv(requireQueryString(url, "environmentId"));
      const query = url.searchParams.get("q") ?? "";
      if (query.length > 200) {
        throw new SidecarError("invalid_request", '"q" is too long.', 400);
      }
      sendJson(response, 200, await deps.service.search(query));
      return;
    }
    case "mark-viewed": {
      if (request.method !== "POST") {
        throw new SidecarError("method_not_allowed", "Use POST for dingtalk mark-viewed.", 405);
      }
      await helpers.requireSessionScope("orchestration:read");
      helpers.requireJsonContentType(request);
      const body = await readJsonBody(request);
      await helpers.requireLocalEnv(requireBodyString(body, "environmentId", 512));
      const conversationId = requireBodyString(body, "conversationId", 512);
      const lastMessageAt =
        typeof body.lastMessageAt === "number" && Number.isFinite(body.lastMessageAt)
          ? Math.max(0, Math.floor(body.lastMessageAt))
          : 0;
      const active = body.active !== false;
      sendJson(response, 200, await deps.service.markViewed(conversationId, lastMessageAt, active));
      return;
    }
    case "prefetch": {
      if (request.method !== "POST") {
        throw new SidecarError("method_not_allowed", "Use POST for dingtalk prefetch.", 405);
      }
      await helpers.requireSessionScope("orchestration:read");
      helpers.requireJsonContentType(request);
      const body = await readJsonBody(request);
      await helpers.requireLocalEnv(requireBodyString(body, "environmentId", 512));
      const ids = Array.isArray(body.conversationIds)
        ? body.conversationIds.filter((v): v is string => typeof v === "string").slice(0, 20)
        : [];
      sendJson(response, 200, deps.service.prefetch(ids));
      return;
    }
    case "mention-prime": {
      if (request.method !== "POST") {
        throw new SidecarError("method_not_allowed", "Use POST for dingtalk mention-prime.", 405);
      }
      await helpers.requireSessionScope("orchestration:read");
      helpers.requireJsonContentType(request);
      const body = await readJsonBody(request);
      await helpers.requireLocalEnv(requireBodyString(body, "environmentId", 512));
      const conversationId = requireBodyString(body, "conversationId", 512);
      const messageIds = Array.isArray(body.messageIds)
        ? body.messageIds.filter((v): v is string => typeof v === "string").slice(0, 100)
        : [];
      const conversation = isRecord(body.conversation)
        ? (body.conversation as unknown as DingTalkConversation)
        : null;
      const messages = Array.isArray(body.messages)
        ? (body.messages.filter(isRecord) as unknown as DingTalkMessage[])
        : [];
      sendJson(
        response,
        200,
        deps.mentions.primeMessages(conversationId, messageIds, conversation, messages),
      );
      return;
    }
    case "agents": {
      if (request.method !== "GET") {
        throw new SidecarError("method_not_allowed", "Use GET for dingtalk agents.", 405);
      }
      await helpers.requireSessionScope("orchestration:read");
      await helpers.requireLocalEnv(requireQueryString(url, "environmentId"));
      if (url.searchParams.get("refresh") === "1") deps.agentCatalog.invalidate();
      sendJson(response, 200, await deps.agentCatalog.listWithSettings(deps.agentSettings));
      return;
    }
    case "agents/save": {
      if (request.method !== "POST") {
        throw new SidecarError("method_not_allowed", "Use POST for dingtalk agents/save.", 405);
      }
      await helpers.requireSessionScope("orchestration:operate");
      helpers.requireJsonContentType(request);
      const body = await readJsonBody(request);
      await helpers.requireLocalEnv(requireBodyString(body, "environmentId", 512));
      const id = requireBodyString(body, "id", 200);
      const replyScope = body.replyScope === "direct" ? "direct" : "group";
      const saved = await deps.agentSettings.save(id, {
        enabled: body.enabled === true,
        replyScope,
        projectId: readString(body, "projectId"),
        projectName: readString(body, "projectName"),
        projectPath: readString(body, "projectPath"),
      });
      sendJson(response, 200, { saved });
      return;
    }
    case "dispatch/score": {
      if (request.method !== "POST") {
        throw new SidecarError("method_not_allowed", "Use POST for dingtalk dispatch/score.", 405);
      }
      await helpers.requireSessionScope("orchestration:read");
      helpers.requireJsonContentType(request);
      const body = await readJsonBody(request);
      await helpers.requireLocalEnv(requireBodyString(body, "environmentId", 512));
      const conversationId = requireBodyString(body, "conversationId", 512);
      const messageId = requireBodyString(body, "messageId", 512);
      sendJson(response, 200, await deps.dispatcher.score(conversationId, messageId));
      return;
    }
    case "dispatch/prepare": {
      if (request.method !== "POST") {
        throw new SidecarError(
          "method_not_allowed",
          "Use POST for dingtalk dispatch/prepare.",
          405,
        );
      }
      await helpers.requireSessionScope("orchestration:operate");
      helpers.requireJsonContentType(request);
      const body = await readJsonBody(request);
      await helpers.requireLocalEnv(requireBodyString(body, "environmentId", 512));
      const conversationId = requireBodyString(body, "conversationId", 512);
      const messageId = requireBodyString(body, "messageId", 512);
      const agentIds = Array.isArray(body.agentIds)
        ? body.agentIds.filter((v): v is string => typeof v === "string")
        : [];
      if (agentIds.length === 0) {
        throw new SidecarError("invalid_request", '"agentIds" must be a non-empty array.', 400);
      }
      sendJson(response, 200, await deps.dispatcher.prepare(conversationId, messageId, agentIds));
      return;
    }
    case "dispatch/track": {
      if (request.method !== "POST") {
        throw new SidecarError("method_not_allowed", "Use POST for dingtalk dispatch/track.", 405);
      }
      await helpers.requireSessionScope("orchestration:operate");
      helpers.requireJsonContentType(request);
      const body = await readJsonBody(request);
      const environmentId = requireBodyString(body, "environmentId", 512);
      await helpers.requireLocalEnv(environmentId);
      const conversationId = requireBodyString(body, "conversationId", 512);
      const messageId = requireBodyString(body, "messageId", 512);
      const agentId = requireBodyString(body, "agentId", 200);
      const threadId = requireBodyString(body, "threadId", 512);
      const runId = readString(body, "runId");
      sendJson(
        response,
        200,
        await deps.dispatcher.track({
          conversationId,
          messageId,
          agentId,
          threadId,
          runId,
          environmentId,
        }),
      );
      return;
    }
    default:
      throw new SidecarError("not_found", "Unknown dingtalk route.", 404);
  }
}
