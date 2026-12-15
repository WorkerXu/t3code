import type { IncomingMessage, ServerResponse } from "node:http";

import { SidecarError } from "../errors.ts";
import { isRecord, readJsonBody, readString, sendJson } from "../util.ts";
import { buildSlackAppManifest } from "./manifest.ts";
import type { SlackMentionService } from "./mentions.ts";
import type { SlackService } from "./service.ts";
import type { SlackPersonaKey } from "./types.ts";

export interface SlackRouteDeps {
  readonly service: SlackService;
  readonly mentions: SlackMentionService;
}

export interface SlackRouteHelpers {
  readonly requireSessionScope: (
    scope: "orchestration:read" | "orchestration:operate",
  ) => Promise<string | null>;
  readonly requireLocalEnv: (environmentId: string) => Promise<void>;
  readonly requireJsonContentType: (request: IncomingMessage) => void;
}

const UNSAFE_INLINE_MIME_TYPES: ReadonlySet<string> = new Set([
  "text/html",
  "application/xhtml+xml",
  "image/svg+xml",
  "application/javascript",
  "text/javascript",
  "application/ecmascript",
  "text/ecmascript",
  "text/xml",
  "application/xml",
]);

function requireQueryString(url: URL, key: string): string {
  const value = url.searchParams.get(key) ?? "";
  if (value.trim() === "" || value.length > 512 || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new SidecarError("invalid_request", `"${key}" is required.`, 400);
  }
  return value;
}

function optionalQueryString(url: URL, key: string, maxLength = 512): string | undefined {
  const raw = url.searchParams.get(key);
  if (raw === null || raw.trim() === "") return undefined;
  if (raw.length > maxLength || /[\u0000-\u001f\u007f]/u.test(raw)) {
    throw new SidecarError("invalid_request", `"${key}" is invalid.`, 400);
  }
  return raw.trim();
}

function optionalPositiveIntQuery(url: URL, key: string, max: number): number | undefined {
  const raw = url.searchParams.get(key);
  if (raw === null || raw.trim() === "") return undefined;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed <= 0 || parsed > max) {
    throw new SidecarError(
      "invalid_request",
      `"${key}" must be an integer between 1 and ${String(max)}.`,
      400,
    );
  }
  return parsed;
}

function parseBoolQuery(url: URL, key: string): boolean {
  const value = url.searchParams.get(key);
  return value === "1" || value === "true";
}

function requireBodyString(
  source: Readonly<Record<string, unknown>>,
  key: string,
  maxLength = 512,
): string {
  const value = readString(source, key);
  if (value === null || value.length > maxLength) {
    throw new SidecarError("invalid_request", `"${key}" is required.`, 400);
  }
  return value;
}

function optionalBodyString(
  source: Readonly<Record<string, unknown>>,
  key: string,
  maxLength = 512,
): string | undefined {
  const raw = source[key];
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string" || raw.length > maxLength) {
    throw new SidecarError("invalid_request", `"${key}" must be a valid string.`, 400);
  }
  return raw;
}

function encodeContentDispositionFileName(name: string): string {
  const safeName = name.replace(/[\u0000-\u001f\u007f/\\]+/gu, "_").trim() || "slack-file";
  const asciiFallback = safeName.replace(/[^\x20-\x7e]/gu, "_").replace(/["\\]/gu, "_");
  return `filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(safeName)}`;
}

function createResponseAbortController(response: ServerResponse): {
  readonly controller: AbortController;
  readonly cleanup: () => void;
} {
  const controller = new AbortController();
  const onClose = () => {
    if (!response.writableFinished) controller.abort();
  };
  if (response.destroyed || response.writableEnded) {
    controller.abort();
  } else {
    response.once("close", onClose);
  }
  return {
    controller,
    cleanup: () => {
      response.off("close", onClose);
    },
  };
}

export async function handleSlackRoute(
  action: string,
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  deps: SlackRouteDeps,
  helpers: SlackRouteHelpers,
): Promise<void> {
  if (action === "status") {
    if (request.method !== "GET") {
      throw new SidecarError("method_not_allowed", "Use GET for Slack status.", 405);
    }
    const { controller, cleanup } = createResponseAbortController(response);
    try {
      await helpers.requireSessionScope("orchestration:read");
      await helpers.requireLocalEnv(requireQueryString(url, "environmentId"));
      const refresh = parseBoolQuery(url, "refresh");
      if (controller.signal.aborted) return;
      const status = await deps.service.getStatus({ refresh, signal: controller.signal });
      if (!response.writableEnded && !response.destroyed) {
        sendJson(response, 200, status);
      }
    } finally {
      cleanup();
    }
    return;
  }

  if (action === "manifest") {
    if (request.method !== "GET") {
      throw new SidecarError("method_not_allowed", "Use GET for Slack manifest.", 405);
    }
    await helpers.requireSessionScope("orchestration:read");
    await helpers.requireLocalEnv(requireQueryString(url, "environmentId"));
    sendJson(response, 200, buildSlackAppManifest());
    return;
  }

  if (action === "token") {
    if (request.method === "POST") {
      const { controller, cleanup } = createResponseAbortController(response);
      try {
        await helpers.requireSessionScope("orchestration:operate");
        helpers.requireJsonContentType(request);
        const body = await readJsonBody(request);
        await helpers.requireLocalEnv(requireBodyString(body, "environmentId", 512));
        const rawToken = body.userToken !== undefined ? body.userToken : body.token;
        if (controller.signal.aborted) return;
        const status = await deps.service.saveToken(rawToken, controller.signal);
        if (!response.writableEnded && !response.destroyed) {
          sendJson(response, 200, status);
        }
      } finally {
        cleanup();
      }
      return;
    }
    if (request.method === "DELETE") {
      await helpers.requireSessionScope("orchestration:operate");
      await helpers.requireLocalEnv(requireQueryString(url, "environmentId"));
      sendJson(response, 200, await deps.service.clearToken());
      return;
    }
    throw new SidecarError("method_not_allowed", "Use POST or DELETE for Slack token.", 405);
  }

  if (action === "personas") {
    if (request.method !== "POST") {
      throw new SidecarError("method_not_allowed", "Use POST for Slack personas.", 405);
    }
    await helpers.requireSessionScope("orchestration:operate");
    helpers.requireJsonContentType(request);
    const body = await readJsonBody(request);
    await helpers.requireLocalEnv(requireBodyString(body, "environmentId", 512));
    let patch: unknown;
    if (body.personas !== undefined) {
      patch = body.personas;
    } else {
      const topLevel: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(body)) {
        if (key === "environmentId") continue;
        topLevel[key] = value;
      }
      if (!isRecord(topLevel) || Object.keys(topLevel).length === 0) {
        throw new SidecarError("invalid_request", '请提供 "personas" 配置对象。', 400);
      }
      patch = topLevel;
    }
    sendJson(response, 200, await deps.service.updatePersonas(patch));
    return;
  }

  if (action === "summary") {
    if (request.method !== "GET") {
      throw new SidecarError("method_not_allowed", "Use GET for Slack summary.", 405);
    }
    const { controller, cleanup } = createResponseAbortController(response);
    try {
      await helpers.requireSessionScope("orchestration:read");
      await helpers.requireLocalEnv(requireQueryString(url, "environmentId"));
      if (controller.signal.aborted) return;
      const summary = await deps.service.getSummary(controller.signal);
      if (!response.writableEnded && !response.destroyed) {
        sendJson(response, 200, summary);
      }
    } finally {
      cleanup();
    }
    return;
  }

  if (action === "conversations") {
    if (request.method !== "GET") {
      throw new SidecarError("method_not_allowed", "Use GET for Slack conversations.", 405);
    }
    const { controller, cleanup } = createResponseAbortController(response);
    try {
      await helpers.requireSessionScope("orchestration:read");
      await helpers.requireLocalEnv(requireQueryString(url, "environmentId"));
      const refresh = parseBoolQuery(url, "refresh");
      if (controller.signal.aborted) return;
      const result = await deps.service.listConversations({ refresh, signal: controller.signal });
      if (!response.writableEnded && !response.destroyed) {
        sendJson(response, 200, result);
      }
    } finally {
      cleanup();
    }
    return;
  }

  if (action === "messages") {
    if (request.method !== "GET") {
      throw new SidecarError("method_not_allowed", "Use GET for Slack messages.", 405);
    }
    const { controller, cleanup } = createResponseAbortController(response);
    try {
      await helpers.requireSessionScope("orchestration:read");
      const environmentId = requireQueryString(url, "environmentId");
      await helpers.requireLocalEnv(environmentId);
      const channelId = requireQueryString(url, "channelId");
      const limit = optionalPositiveIntQuery(url, "limit", 100);
      const cursor = optionalQueryString(url, "cursor", 512);
      if (controller.signal.aborted) return;
      const result = await deps.service.listMessages(channelId, {
        ...(limit !== undefined ? { limit } : {}),
        ...(cursor !== undefined ? { cursor } : {}),
        environmentId,
        signal: controller.signal,
      });
      if (!response.writableEnded && !response.destroyed) {
        sendJson(response, 200, result);
      }
    } finally {
      cleanup();
    }
    return;
  }

  if (action === "thread") {
    if (request.method !== "GET") {
      throw new SidecarError("method_not_allowed", "Use GET for Slack thread.", 405);
    }
    const { controller, cleanup } = createResponseAbortController(response);
    try {
      await helpers.requireSessionScope("orchestration:read");
      const environmentId = requireQueryString(url, "environmentId");
      await helpers.requireLocalEnv(environmentId);
      const channelId = requireQueryString(url, "channelId");
      const threadTs = requireQueryString(url, "threadTs");
      const limit = optionalPositiveIntQuery(url, "limit", 100);
      const cursor = optionalQueryString(url, "cursor", 512);
      if (controller.signal.aborted) return;
      const result = await deps.service.listThreadReplies(channelId, threadTs, {
        ...(limit !== undefined ? { limit } : {}),
        ...(cursor !== undefined ? { cursor } : {}),
        environmentId,
        signal: controller.signal,
      });
      if (!response.writableEnded && !response.destroyed) {
        sendJson(response, 200, result);
      }
    } finally {
      cleanup();
    }
    return;
  }

  if (action === "send") {
    if (request.method !== "POST") {
      throw new SidecarError("method_not_allowed", "Use POST for Slack send.", 405);
    }
    const { controller, cleanup } = createResponseAbortController(response);
    try {
      await helpers.requireSessionScope("orchestration:operate");
      helpers.requireJsonContentType(request);
      const body = await readJsonBody(request);
      const environmentId = requireBodyString(body, "environmentId", 512);
      await helpers.requireLocalEnv(environmentId);
      const channelId = requireBodyString(body, "channelId", 128);
      if (typeof body.text !== "string") {
        throw new SidecarError("invalid_request", '"text" is required.', 400);
      }
      const threadTs = optionalBodyString(body, "threadTs", 64);
      const rawPersonaKey = optionalBodyString(body, "personaKey", 32);
      let personaKey: SlackPersonaKey | undefined;
      if (rawPersonaKey !== undefined) {
        if (rawPersonaKey !== "muse" && rawPersonaKey !== "dot") {
          throw new SidecarError("invalid_request", '"personaKey" must be "muse" or "dot".', 400);
        }
        personaKey = rawPersonaKey;
      }
      if (controller.signal.aborted) return;
      const message = await deps.service.sendMessage({
        channelId,
        text: body.text,
        ...(threadTs !== undefined ? { threadTs } : {}),
        ...(personaKey !== undefined ? { personaKey } : {}),
        environmentId,
        signal: controller.signal,
      });
      if (!response.writableEnded && !response.destroyed) {
        sendJson(response, 200, { ok: true, message });
      }
    } finally {
      cleanup();
    }
    return;
  }

  if (action === "mark-read") {
    if (request.method !== "POST") {
      throw new SidecarError("method_not_allowed", "Use POST for Slack mark-read.", 405);
    }
    const { controller, cleanup } = createResponseAbortController(response);
    try {
      await helpers.requireSessionScope("orchestration:operate");
      helpers.requireJsonContentType(request);
      const body = await readJsonBody(request);
      await helpers.requireLocalEnv(requireBodyString(body, "environmentId", 512));
      const channelId = requireBodyString(body, "channelId", 128);
      const ts = requireBodyString(body, "ts", 64);
      if (controller.signal.aborted) return;
      const result = await deps.service.markRead(channelId, ts, controller.signal);
      if (!response.writableEnded && !response.destroyed) {
        sendJson(response, 200, result);
      }
    } finally {
      cleanup();
    }
    return;
  }

  if (action === "file-raw") {
    if (request.method !== "GET") {
      throw new SidecarError("method_not_allowed", "Use GET for Slack file-raw.", 405);
    }
    const { controller, cleanup } = createResponseAbortController(response);
    try {
      await helpers.requireSessionScope("orchestration:read");
      await helpers.requireLocalEnv(requireQueryString(url, "environmentId"));
      const fileId = requireQueryString(url, "fileId");
      const download = parseBoolQuery(url, "download");
      if (controller.signal.aborted) return;
      const file = await deps.service.fetchPrivateFile(fileId, controller.signal);
      if (!response.writableEnded && !response.destroyed) {
        const lowerMime = file.mimeType.toLowerCase();
        const unsafeInline = UNSAFE_INLINE_MIME_TYPES.has(lowerMime);
        const contentType = unsafeInline ? "application/octet-stream" : file.mimeType;
        const disposition = download || unsafeInline ? "attachment" : "inline";
        response.statusCode = 200;
        response.setHeader("content-type", contentType);
        response.setHeader("content-length", String(file.bytes.byteLength));
        response.setHeader("x-content-type-options", "nosniff");
        response.setHeader("cache-control", "private, max-age=300");
        response.setHeader(
          "content-disposition",
          `${disposition}; ${encodeContentDispositionFileName(file.fileName)}`,
        );
        response.end(file.bytes);
      }
    } catch (error) {
      if (controller.signal.aborted && (response.destroyed || response.writableEnded)) {
        return;
      }
      throw error;
    } finally {
      cleanup();
    }
    return;
  }

  if (action === "save-to-library") {
    if (request.method !== "POST") {
      throw new SidecarError("method_not_allowed", "Use POST for Slack save-to-library.", 405);
    }
    const { controller, cleanup } = createResponseAbortController(response);
    try {
      await helpers.requireSessionScope("orchestration:operate");
      helpers.requireJsonContentType(request);
      const body = await readJsonBody(request);
      await helpers.requireLocalEnv(requireBodyString(body, "environmentId", 512));
      const channelId = requireBodyString(body, "channelId", 128);
      const threadTs = optionalBodyString(body, "threadTs", 64);
      const messageTs = optionalBodyString(body, "messageTs", 64);
      const title = optionalBodyString(body, "title", 200);
      const folder = optionalBodyString(body, "folder", 512);
      if (controller.signal.aborted) return;
      const saved = await deps.service.saveToLibrary({
        channelId,
        ...(threadTs !== undefined ? { threadTs } : {}),
        ...(messageTs !== undefined ? { messageTs } : {}),
        ...(title !== undefined ? { title } : {}),
        ...(folder !== undefined ? { folder } : {}),
        signal: controller.signal,
      });
      if (!response.writableEnded && !response.destroyed) {
        sendJson(response, 200, saved);
      }
    } finally {
      cleanup();
    }
    return;
  }

  throw new SidecarError("not_found", "Unknown Slack route.", 404);
}
