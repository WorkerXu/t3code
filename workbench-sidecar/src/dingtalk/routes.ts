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
import { MAX_FILES_PER_SEND, MAX_IMAGES_PER_MESSAGE } from "./uploads.ts";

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

interface CachedMedia {
  readonly bytes: Buffer;
  readonly mimeType: string;
  readonly fileName: string;
}

const mediaCache = new Map<string, CachedMedia>();
const MAX_MEDIA_CACHE_ITEMS = 32;
const MAX_MEDIA_CACHE_BYTES = 24 * 1024 * 1024;

function mediaCacheTotalBytes(): number {
  let total = 0;
  for (const entry of mediaCache.values()) total += entry.bytes.length;
  return total;
}

function sniffMediaMimeType(bytes: Buffer, fileName: string): string {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (bytes.length >= 6 && bytes.subarray(0, 4).toString("ascii") === "GIF8") {
    return "image/gif";
  }
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
    bytes.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  if (bytes.length >= 4 && bytes.subarray(0, 4).toString("ascii") === "%PDF") {
    return "application/pdf";
  }
  const lower = fileName.toLowerCase();
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".gif")) return "image/gif";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".pdf")) return "application/pdf";
  if (lower.endsWith(".txt") || lower.endsWith(".log") || lower.endsWith(".md")) {
    return "text/plain; charset=utf-8";
  }
  return "application/octet-stream";
}

function optionalPositiveInt(raw: string | null, fallback: number, max: number): number {
  if (raw === null || raw.trim() === "") return fallback;
  const num = Number(raw);
  if (!Number.isSafeInteger(num) || num <= 0 || num > max) {
    throw new SidecarError("invalid_request", "Numeric query parameter is invalid.", 400);
  }
  return num;
}

function parseUploadIdList(
  value: unknown,
  key: "imageUploadIds" | "fileUploadIds",
  maxCount: number,
): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new SidecarError("invalid_request", `"${key}" must be an array of strings.`, 400);
  }
  if (value.length > maxCount) {
    throw new SidecarError(
      key === "imageUploadIds" ? "too_many_images" : "too_many_files",
      key === "imageUploadIds"
        ? "单条消息最多发送 3 张图片，请分批发送。"
        : "单次最多发送 10 个文件，请分批发送。",
      400,
    );
  }
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const item of value) {
    if (
      typeof item !== "string" ||
      item.trim() === "" ||
      item.length > 128 ||
      /[\u0000-\u001f\u007f]/u.test(item)
    ) {
      throw new SidecarError("invalid_request", `"${key}" contains an invalid uploadId.`, 400);
    }
    const trimmed = item.trim();
    if (seen.has(trimmed)) {
      throw new SidecarError("invalid_upload", "附件标识重复。", 400);
    }
    seen.add(trimmed);
    ids.push(trimmed);
  }
  return ids;
}

function requireOctetStreamContentType(request: IncomingMessage): void {
  const header = request.headers["content-type"];
  const mediaType =
    typeof header === "string" ? (header.split(";")[0]?.trim().toLowerCase() ?? "") : "";
  if (mediaType !== "application/octet-stream") {
    throw new SidecarError(
      "unsupported_media_type",
      "Attachment uploads must use content-type: application/octet-stream.",
      415,
    );
  }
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
    case "stream": {
      if (request.method !== "GET") {
        throw new SidecarError("method_not_allowed", "Use GET for dingtalk stream.", 405);
      }
      await helpers.requireSessionScope("orchestration:read");
      await helpers.requireLocalEnv(requireQueryString(url, "environmentId"));
      response.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
        "x-accel-buffering": "no",
      });
      response.write(
        `event: ready\ndata: ${JSON.stringify({ atMe: deps.service.atMeSummary() })}\n\n`,
      );
      const unsubscribe = deps.service.subscribe((event) => {
        if (response.writableEnded) return;
        if (event.type === "at-me") {
          response.write(`event: at-me\ndata: ${JSON.stringify(event.summary)}\n\n`);
          return;
        }
        response.write(`event: update\ndata: ${JSON.stringify(event)}\n\n`);
      });
      const heartbeat = setInterval(() => {
        if (response.writableEnded) return;
        response.write(": keepalive\n\n");
      }, 25_000);
      heartbeat.unref?.();
      const cleanup = () => {
        clearInterval(heartbeat);
        unsubscribe();
      };
      request.on("close", cleanup);
      response.on("close", cleanup);
      return;
    }
    case "at-me-summary": {
      if (request.method !== "GET") {
        throw new SidecarError("method_not_allowed", "Use GET for dingtalk at-me-summary.", 405);
      }
      await helpers.requireSessionScope("orchestration:read");
      await helpers.requireLocalEnv(requireQueryString(url, "environmentId"));
      const reconcile = url.searchParams.get("reconcile") === "1";
      const summary = reconcile
        ? await deps.service.refreshAtMeSummary()
        : deps.service.atMeSummary();
      sendJson(response, 200, summary);
      return;
    }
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
      const hasActiveParam = url.searchParams.has("activeConversationId");
      const activeConversationId = hasActiveParam
        ? url.searchParams.get("activeConversationId")?.trim() || null
        : undefined;
      sendJson(
        response,
        200,
        await deps.service.conversations(
          activeConversationId !== undefined ? { activeConversationId } : undefined,
        ),
      );
      return;
    }
    case "recents": {
      if (request.method !== "GET") {
        throw new SidecarError("method_not_allowed", "Use GET for dingtalk recents.", 405);
      }
      await helpers.requireSessionScope("orchestration:read");
      await helpers.requireLocalEnv(requireQueryString(url, "environmentId"));
      const refresh = url.searchParams.get("refresh") === "1";
      sendJson(response, 200, await deps.service.recents({ refresh }));
      return;
    }
    case "mute": {
      if (request.method !== "POST") {
        throw new SidecarError("method_not_allowed", "Use POST for dingtalk mute.", 405);
      }
      await helpers.requireSessionScope("orchestration:operate");
      helpers.requireJsonContentType(request);
      const body = await readJsonBody(request);
      await helpers.requireLocalEnv(requireBodyString(body, "environmentId", 512));
      const conversationId = requireBodyString(body, "conversationId", 512).trim();
      if (!conversationId || /[\u0000-\u001f\u007f]/u.test(conversationId)) {
        throw new SidecarError("invalid_request", '"conversationId" is invalid.', 400);
      }
      if (typeof body.muted !== "boolean") {
        throw new SidecarError("invalid_request", '"muted" must be a boolean.', 400);
      }
      const result = await deps.service.setMuted({
        conversationId,
        muted: body.muted,
      });
      if (!result.ok) {
        throw new SidecarError(
          result.errorCode ?? "mute_failed",
          body.muted ? "开启钉钉免打扰失败，请稍后重试。" : "关闭钉钉免打扰失败，请稍后重试。",
          502,
        );
      }
      sendJson(response, 200, result);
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
    case "media": {
      if (request.method !== "GET") {
        throw new SidecarError("method_not_allowed", "Use GET for dingtalk media.", 405);
      }
      await helpers.requireSessionScope("orchestration:read");
      await helpers.requireLocalEnv(requireQueryString(url, "environmentId"));
      const conversationId = requireQueryString(url, "conversationId");
      const messageId = requireQueryString(url, "messageId");
      const resourceId = requireQueryString(url, "resourceId");
      const resourceIdType = url.searchParams.get("resourceIdType")?.trim() || "mediaId";
      if (resourceIdType === "local") {
        throw new SidecarError("media_not_found", "本地待同步附件暂不支持下载。", 404);
      }
      const fileName = url.searchParams.get("name")?.trim() || undefined;
      const download = url.searchParams.get("download") === "1";
      const cacheKey = `${conversationId}\u0000${messageId}\u0000${resourceIdType}\u0000${resourceId}`;
      let entry = mediaCache.get(cacheKey);
      if (entry) {
        mediaCache.delete(cacheKey);
        mediaCache.set(cacheKey, entry);
      } else {
        const downloaded = await deps.client.downloadMedia({
          conversationId,
          messageId,
          resourceId,
          resourceIdType,
          fileName,
        });
        if (downloaded.errorCode !== null || downloaded.bytes.length === 0) {
          throw new SidecarError(
            downloaded.errorCode ?? "media_download_failed",
            "Could not download DingTalk media resource.",
            502,
          );
        }
        entry = {
          bytes: downloaded.bytes,
          mimeType: sniffMediaMimeType(downloaded.bytes, downloaded.fileName),
          fileName: downloaded.fileName,
        };
        if (entry.bytes.length <= MAX_MEDIA_CACHE_BYTES) {
          mediaCache.set(cacheKey, entry);
          while (
            mediaCache.size > MAX_MEDIA_CACHE_ITEMS ||
            mediaCacheTotalBytes() > MAX_MEDIA_CACHE_BYTES
          ) {
            const oldest = mediaCache.keys().next().value;
            if (oldest === undefined || oldest === cacheKey) break;
            mediaCache.delete(oldest);
          }
        }
      }
      const safeFilename = entry.fileName.replace(/["\\\r\n]/gu, "_");
      const headers: Record<string, string | number> = {
        "content-type": entry.mimeType,
        "content-length": entry.bytes.length,
        "x-content-type-options": "nosniff",
        "cache-control": "private, max-age=300",
      };
      if (download || !entry.mimeType.startsWith("image/")) {
        headers["content-disposition"] =
          `attachment; filename="${safeFilename.replace(/[^\x20-\x7e]/gu, "_")}"; filename*=UTF-8''${encodeURIComponent(safeFilename)}`;
      }
      response.writeHead(200, headers);
      response.end(entry.bytes);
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
    case "upload": {
      if (request.method === "POST") {
        await helpers.requireSessionScope("orchestration:operate");
        requireOctetStreamContentType(request);
        const environmentId = requireQueryString(url, "environmentId");
        await helpers.requireLocalEnv(environmentId);
        const conversationId = requireQueryString(url, "conversationId");
        const kind = requireQueryString(url, "kind");
        if (kind !== "image" && kind !== "file") {
          throw new SidecarError("invalid_request", '"kind" must be "image" or "file".', 400);
        }
        const rawFileName =
          typeof request.headers["x-workbench-filename"] === "string"
            ? request.headers["x-workbench-filename"]
            : null;
        const declaredMime =
          typeof request.headers["x-workbench-mime"] === "string"
            ? request.headers["x-workbench-mime"]
            : null;
        const staged = await deps.service.stageUpload({
          request,
          environmentId,
          conversationId,
          kind,
          rawFileName,
          declaredMime,
        });
        sendJson(response, 200, staged);
        return;
      }
      if (request.method === "DELETE") {
        await helpers.requireSessionScope("orchestration:operate");
        const environmentId = requireQueryString(url, "environmentId");
        await helpers.requireLocalEnv(environmentId);
        const conversationId = requireQueryString(url, "conversationId");
        const uploadId = requireQueryString(url, "uploadId");
        const deleted = await deps.service.removeUpload({
          environmentId,
          conversationId,
          uploadId,
        });
        sendJson(response, 200, { ok: true, deleted });
        return;
      }
      throw new SidecarError("method_not_allowed", "Use POST or DELETE for dingtalk upload.", 405);
    }
    case "send": {
      if (request.method !== "POST") {
        throw new SidecarError("method_not_allowed", "Use POST for dingtalk send.", 405);
      }
      await helpers.requireSessionScope("orchestration:operate");
      helpers.requireJsonContentType(request);
      const body = await readJsonBody(request);
      const environmentId = requireBodyString(body, "environmentId", 512);
      await helpers.requireLocalEnv(environmentId);
      const conversationId = requireBodyString(body, "conversationId", 512);
      const rawText = body.text === undefined || body.text === null ? "" : body.text;
      if (typeof rawText !== "string") {
        throw new SidecarError("invalid_request", '"text" must be a string.', 400);
      }
      if (rawText.length > 4_000) {
        throw new SidecarError("invalid_request", "消息内容不能超过 4000 字。", 400);
      }
      const imageUploadIds = parseUploadIdList(
        body.imageUploadIds,
        "imageUploadIds",
        MAX_IMAGES_PER_MESSAGE,
      );
      const fileUploadIds = parseUploadIdList(
        body.fileUploadIds,
        "fileUploadIds",
        MAX_FILES_PER_SEND,
      );
      if (!rawText.trim() && imageUploadIds.length === 0 && fileUploadIds.length === 0) {
        throw new SidecarError("invalid_request", "消息内容不能为空。", 400);
      }
      const mentions = Array.isArray(body.mentions)
        ? body.mentions
            .filter(isRecord)
            .map((item) => ({
              openDingTalkId: readString(item, "openDingTalkId") ?? "",
              name: readString(item, "name") ?? "",
            }))
            .filter((item) => item.openDingTalkId.length > 0 && item.name.length > 0)
            .slice(0, 20)
        : [];
      const atAll = body.atAll === true;
      const result = await deps.service.sendMessage({
        environmentId,
        conversationId,
        text: rawText,
        mentions,
        atAll,
        imageUploadIds,
        fileUploadIds,
      });
      const hasPartialSuccess =
        result.textSent ||
        result.sentImageUploadIds.length > 0 ||
        result.sentFileUploadIds.length > 0;
      if (!result.ok && !hasPartialSuccess) {
        throw new SidecarError(
          result.errorCode ?? "send_failed",
          "发送钉钉消息失败，请稍后重试。",
          502,
        );
      }
      sendJson(response, 200, result);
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
    case "mark-read": {
      if (request.method !== "POST") {
        throw new SidecarError("method_not_allowed", "Use POST for dingtalk mark-read.", 405);
      }
      await helpers.requireSessionScope("orchestration:operate");
      helpers.requireJsonContentType(request);
      const body = await readJsonBody(request);
      await helpers.requireLocalEnv(requireBodyString(body, "environmentId", 512));
      const conversationId = requireBodyString(body, "conversationId", 512).trim();
      if (!conversationId || /[\u0000-\u001f\u007f]/u.test(conversationId)) {
        throw new SidecarError("invalid_request", '"conversationId" is invalid.', 400);
      }
      if (
        body.messageId !== undefined &&
        body.messageId !== null &&
        typeof body.messageId !== "string"
      ) {
        throw new SidecarError("invalid_request", '"messageId" must be a string.', 400);
      }
      const rawMessageId = typeof body.messageId === "string" ? body.messageId.trim() : "";
      if (rawMessageId.length > 512 || /[\u0000-\u001f\u007f]/u.test(rawMessageId)) {
        throw new SidecarError("invalid_request", '"messageId" is invalid.', 400);
      }
      if (
        body.lastMessageAt !== undefined &&
        body.lastMessageAt !== null &&
        (typeof body.lastMessageAt !== "number" ||
          !Number.isFinite(body.lastMessageAt) ||
          body.lastMessageAt < 0)
      ) {
        throw new SidecarError(
          "invalid_request",
          '"lastMessageAt" must be a non-negative number.',
          400,
        );
      }
      const lastMessageAt =
        typeof body.lastMessageAt === "number" ? Math.floor(body.lastMessageAt) : undefined;
      const force = body.force === true;
      const result = await deps.service.markRead({
        conversationId,
        ...(rawMessageId ? { messageId: rawMessageId } : {}),
        ...(lastMessageAt !== undefined ? { lastMessageAt } : {}),
        ...(force ? { force: true } : {}),
      });
      if (!result.ok) {
        throw new SidecarError(
          result.errorCode ?? "mark_read_failed",
          "同步钉钉已读状态失败，请稍后重试。",
          502,
        );
      }
      sendJson(response, 200, result);
      return;
    }
    case "mark-all-read": {
      if (request.method !== "POST") {
        throw new SidecarError("method_not_allowed", "Use POST for dingtalk mark-all-read.", 405);
      }
      await helpers.requireSessionScope("orchestration:operate");
      helpers.requireJsonContentType(request);
      const body = await readJsonBody(request);
      await helpers.requireLocalEnv(requireBodyString(body, "environmentId", 512));
      const result = await deps.service.markAllRead();
      if (!result.ok) {
        throw new SidecarError(
          result.errorCode ?? "mark_all_read_failed",
          "同步钉钉全部已读失败，请稍后重试。",
          502,
        );
      }
      sendJson(response, 200, result);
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
      const environmentId = requireBodyString(body, "environmentId", 512);
      await helpers.requireLocalEnv(environmentId);
      const conversationId = requireBodyString(body, "conversationId", 512);
      const messageId = requireBodyString(body, "messageId", 512);
      const agentIds = Array.isArray(body.agentIds)
        ? body.agentIds.filter((v): v is string => typeof v === "string")
        : [];
      const rawExtra = readString(body, "extraInstructions");
      const rawDirect = isRecord(body.directDispatch) ? body.directDispatch : null;
      if (rawDirect && agentIds.length > 0) {
        throw new SidecarError(
          "invalid_request",
          'Cannot specify both "agentIds" and "directDispatch".',
          400,
        );
      }
      if (!rawDirect && agentIds.length === 0) {
        throw new SidecarError(
          "invalid_request",
          'Either "agentIds" or "directDispatch" is required.',
          400,
        );
      }
      const directDispatch = rawDirect
        ? {
            projectId: requireBodyString(rawDirect, "projectId", 512),
            projectName: readString(rawDirect, "projectName"),
            instructions: readString(rawDirect, "instructions"),
            replyScope:
              rawDirect.replyScope === "direct" ? ("direct" as const) : ("group" as const),
          }
        : null;
      if (body.includeLinkContent !== undefined && typeof body.includeLinkContent !== "boolean") {
        throw new SidecarError("invalid_request", '"includeLinkContent" must be a boolean.', 400);
      }
      const includeLinkContent = body.includeLinkContent === true;
      sendJson(
        response,
        200,
        await deps.dispatcher.prepare(conversationId, messageId, agentIds, {
          environmentId,
          extraInstructions: rawExtra,
          directDispatch,
          includeLinkContent,
        }),
      );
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
      const replyScope =
        body.replyScope === "direct"
          ? ("direct" as const)
          : body.replyScope === "group"
            ? ("group" as const)
            : undefined;
      const projectName = readString(body, "projectName");
      const agentName = readString(body, "agentName");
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
          ...(replyScope ? { replyScope } : {}),
          ...(projectName !== null ? { projectName } : {}),
          ...(agentName !== null ? { agentName } : {}),
        }),
      );
      return;
    }
    default:
      throw new SidecarError("not_found", "Unknown dingtalk route.", 404);
  }
}
