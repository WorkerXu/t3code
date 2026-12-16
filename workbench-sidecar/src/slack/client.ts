import { createHash } from "node:crypto";

import type { FetchLike } from "../auth.ts";
import { SidecarError } from "../errors.ts";
import type { Logger } from "../shared/logger.ts";
import { decodeJson, readBoundedBody } from "../shared/sanitize.ts";
import { isRecord, readString } from "../util.ts";
import type { SlackAuthIdentity, SlackUserItem } from "./types.ts";

export const DEFAULT_SLACK_API_BASE_URL = "https://slack.com/api";
export const SLACK_USERS_CACHE_TTL_MS = 5 * 60_000;
export const SLACK_MAX_FILE_BYTES = 15 * 1024 * 1024;

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_API_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_USERS_PAGES = 25;
const MAX_CONVERSATIONS_PAGES = 20;
const MAX_FILE_REDIRECTS = 3;

export interface SlackRawFile {
  readonly id: string;
  readonly name: string;
  readonly title: string;
  readonly mimetype: string;
  readonly size: number;
  readonly urlPrivate: string | null;
  readonly urlPrivateDownload: string | null;
}

export interface SlackRawMessage {
  readonly ts: string;
  readonly threadTs: string | null;
  readonly userId: string | null;
  readonly botId: string | null;
  readonly username: string | null;
  readonly botProfileName: string | null;
  readonly subtype: string | null;
  readonly text: string;
  readonly editedTs: string | null;
  readonly replyCount: number;
  readonly latestReplyTs: string | null;
  readonly files: readonly SlackRawFile[];
}

export interface SlackRawConversation {
  readonly id: string;
  readonly name: string;
  readonly isIm: boolean;
  readonly isMpim: boolean;
  readonly isPrivate: boolean;
  readonly isChannel: boolean;
  readonly isGroup: boolean;
  readonly isArchived: boolean;
  readonly peerUserId: string | null;
  readonly unreadCount: number | null;
  readonly lastReadTs: string | null;
  readonly latest: SlackRawMessage | null;
}

export interface SlackUsersDirectory {
  readonly users: readonly SlackUserItem[];
  readonly usersById: ReadonlyMap<string, SlackUserItem>;
  readonly usersByBotId: ReadonlyMap<string, SlackUserItem>;
}

export interface SlackHistoryPage {
  readonly messages: readonly SlackRawMessage[];
  readonly hasMore: boolean;
  readonly nextCursor: string | null;
}

export interface SlackPostMessageResult {
  readonly ts: string;
  readonly channel: string;
  readonly message: SlackRawMessage | null;
}

export interface SlackClientOptions {
  readonly baseUrl?: string;
  readonly fetchImpl?: FetchLike;
  readonly timeoutMs?: number;
  readonly usersCacheTtlMs?: number;
  readonly now?: () => number;
  readonly logger?: Pick<Logger, "debug" | "info" | "warn" | "error">;
}

function tokenFingerprint(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function decodeSlackEntities(text: string): string {
  return text.replace(/&(?:amp|lt|gt);/gu, (entity) => {
    switch (entity) {
      case "&lt;":
        return "<";
      case "&gt;":
        return ">";
      case "&amp;":
        return "&";
      default:
        return entity;
    }
  });
}

export function formatSlackMessageText(
  rawText: string,
  usersById: ReadonlyMap<string, SlackUserItem>,
): string {
  if (!rawText) return "";
  const tokenPattern = /<([^<>]+)>/gu;
  let output = "";
  let lastIndex = 0;

  for (const match of rawText.matchAll(tokenPattern)) {
    const start = match.index ?? 0;
    if (start > lastIndex) {
      output += decodeSlackEntities(rawText.slice(lastIndex, start));
    }
    const inner = match[1] ?? "";
    const pipeIndex = inner.indexOf("|");
    const target = pipeIndex === -1 ? inner : inner.slice(0, pipeIndex);
    const label = pipeIndex === -1 ? null : decodeSlackEntities(inner.slice(pipeIndex + 1));

    if (target.startsWith("@")) {
      const userId = target.slice(1).trim();
      const user = usersById.get(userId);
      const display = user?.displayName || label || userId;
      output += `@${display}`;
    } else if (target.startsWith("#")) {
      const channelId = target.slice(1).trim();
      output += `#${label || channelId}`;
    } else if (target.startsWith("!")) {
      if (target === "!here" || target === "!channel" || target === "!everyone") {
        output += `@${target.slice(1)}`;
      } else if (target.startsWith("!subteam^")) {
        output += label || "@group";
      } else if (target.startsWith("!date^")) {
        output += label || decodeSlackEntities(target);
      } else {
        output += label || `@${target.slice(1)}`;
      }
    } else if (/^https?:\/\//iu.test(target)) {
      const url = decodeSlackEntities(target);
      if (label && label.trim() !== "" && label.trim() !== url) {
        output += `[${label.trim()}](${url})`;
      } else {
        output += url;
      }
    } else if (/^mailto:/iu.test(target)) {
      const address = decodeSlackEntities(target.slice("mailto:".length));
      output += label && label.trim() !== "" ? label.trim() : address;
    } else {
      output += decodeSlackEntities(match[0]);
    }
    lastIndex = start + match[0].length;
  }

  if (lastIndex < rawText.length) {
    output += decodeSlackEntities(rawText.slice(lastIndex));
  }
  return output;
}

export function isAllowedSlackFileHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/\.$/u, "");
  if (!normalized) return false;
  if (normalized === "files.slack.com") return true;
  if (!normalized.endsWith(".slack.com") || normalized.length <= ".slack.com".length) {
    return false;
  }
  const prefix = normalized.slice(0, -".slack.com".length);
  return /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/u.test(prefix);
}

export function validateSlackPrivateFileUrl(rawUrl: string): URL {
  if (typeof rawUrl !== "string" || rawUrl.trim() === "" || /[\u0000-\u001f\u007f]/u.test(rawUrl)) {
    throw new SidecarError("invalid_slack_file_url", "Slack 附件下载地址无效。", 400);
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new SidecarError("invalid_slack_file_url", "Slack 附件下载地址无法解析。", 400);
  }
  if (parsed.protocol !== "https:") {
    throw new SidecarError("invalid_slack_file_url", "Slack 附件下载仅允许 HTTPS 地址。", 403);
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new SidecarError("invalid_slack_file_url", "Slack 附件下载地址不能包含凭据。", 403);
  }
  if (parsed.port !== "" && parsed.port !== "443") {
    throw new SidecarError("invalid_slack_file_url", "Slack 附件下载地址端口不受支持。", 403);
  }
  if (!isAllowedSlackFileHostname(parsed.hostname)) {
    throw new SidecarError(
      "invalid_slack_file_url",
      "出于安全限制，仅允许从 files.slack.com 或 *.slack.com 下载附件。",
      403,
    );
  }
  return parsed;
}

function parseRetryAfterSeconds(header: string | null): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (/^\d+$/u.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) && seconds >= 0 ? seconds : null;
  }
  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    return Math.max(1, Math.ceil((parsedDate - Date.now()) / 1000));
  }
  return null;
}

function translateSlackApiError(
  errorCode: string,
  payload: Readonly<Record<string, unknown>>,
  retryAfterSeconds: number | null,
): SidecarError {
  switch (errorCode) {
    case "invalid_auth":
    case "not_authed":
    case "token_revoked":
    case "token_expired":
    case "account_inactive":
    case "ekm_access_denied":
      return new SidecarError(
        "slack_auth_failed",
        "Slack Token 无效或已失效，请重新配置有效的 User OAuth Token（xoxp-）。",
        401,
        { upstreamCode: errorCode },
      );
    case "missing_scope": {
      const needed = readString(payload, "needed");
      const message = needed
        ? `Slack Token 缺少所需权限（${needed}），请更新 App User Token Scopes 并重新安装获取新 Token。`
        : "Slack Token 缺少所需权限，请检查 App User Token Scopes 配置。";
      return new SidecarError("slack_missing_scope", message, 403, {
        upstreamCode: errorCode,
        ...(needed ? { neededScope: needed } : {}),
      });
    }
    case "ratelimited": {
      const message =
        retryAfterSeconds !== null
          ? `Slack API 触发限流，请等待 ${String(retryAfterSeconds)} 秒后重试。`
          : "Slack API 触发限流，请稍后重试。";
      return new SidecarError("slack_rate_limited", message, 429, {
        upstreamCode: errorCode,
        ...(retryAfterSeconds !== null ? { retryAfterSeconds } : {}),
      });
    }
    case "channel_not_found":
      return new SidecarError("slack_channel_not_found", "未找到指定的 Slack 频道或会话。", 404, {
        upstreamCode: errorCode,
      });
    case "not_in_channel":
      return new SidecarError(
        "slack_not_in_channel",
        "当前账号未加入该 Slack 频道，无法读取或发送消息。",
        403,
        { upstreamCode: errorCode },
      );
    case "is_archived":
      return new SidecarError(
        "slack_channel_archived",
        "该 Slack 频道已归档，无法发送消息。",
        400,
        {
          upstreamCode: errorCode,
        },
      );
    case "thread_not_found":
      return new SidecarError("slack_thread_not_found", "未找到指定的 Slack 线程。", 404, {
        upstreamCode: errorCode,
      });
    case "file_not_found":
    case "file_deleted":
      return new SidecarError(
        "slack_file_not_found",
        "未找到指定的 Slack 附件或文件已删除。",
        404,
        {
          upstreamCode: errorCode,
        },
      );
    case "msg_too_long":
      return new SidecarError(
        "slack_message_too_long",
        "消息内容超出 Slack 单条消息长度上限。",
        400,
        {
          upstreamCode: errorCode,
        },
      );
    case "cant_post_message":
    case "restricted_action":
      return new SidecarError("slack_forbidden", "当前账号无权限在该频道执行此操作。", 403, {
        upstreamCode: errorCode,
      });
    case "invalid_arguments":
    case "invalid_cursor":
    case "invalid_ts_latest":
    case "invalid_ts_oldest":
      return new SidecarError("invalid_request", `Slack 请求参数无效（${errorCode}）。`, 400, {
        upstreamCode: errorCode,
      });
    default:
      return new SidecarError("slack_api_error", `Slack API 调用失败（${errorCode}）。`, 502, {
        upstreamCode: errorCode,
      });
  }
}

function parseRawFile(entry: unknown): SlackRawFile | null {
  if (!isRecord(entry)) return null;
  const id = readString(entry, "id");
  if (!id) return null;
  const name = readString(entry, "name") ?? readString(entry, "title") ?? id;
  const title = readString(entry, "title") ?? name;
  const mimetype = readString(entry, "mimetype") ?? "application/octet-stream";
  const rawSize = entry.size;
  const size =
    typeof rawSize === "number" && Number.isFinite(rawSize) && rawSize >= 0 ? rawSize : 0;
  const urlPrivate = readString(entry, "url_private");
  const urlPrivateDownload = readString(entry, "url_private_download");
  return {
    id,
    name,
    title,
    mimetype,
    size,
    urlPrivate,
    urlPrivateDownload,
  };
}

function decodeSlackEmojiUnicode(unicode: string): string | null {
  const parts = unicode.trim().split("-");
  if (parts.length === 0) return null;
  const codePoints: number[] = [];
  for (const part of parts) {
    if (!/^[0-9a-fA-F]{2,6}$/u.test(part)) return null;
    const cp = Number.parseInt(part, 16);
    if (!Number.isFinite(cp) || cp < 0 || cp > 0x10ffff) return null;
    codePoints.push(cp);
  }
  try {
    return String.fromCodePoint(...codePoints);
  } catch {
    return null;
  }
}

function applyRichTextStyleToLine(
  rawLine: string,
  styleObj: Readonly<Record<string, unknown>>,
): string {
  if (!rawLine) return rawLine;
  const leadingMatch = /^(\s*)/u.exec(rawLine);
  const trailingMatch = /(\s*)$/u.exec(rawLine);
  const leading = leadingMatch?.[1] ?? "";
  const trailing = trailingMatch?.[1] ?? "";
  const core = rawLine.slice(leading.length, rawLine.length - trailing.length);
  if (!core) return rawLine;

  let styled = core;
  if (styleObj.code === true) {
    styled = `\`${styled}\``;
  } else {
    if (styleObj.strike === true) styled = `~~${styled}~~`;
    if (styleObj.italic === true) styled = `_${styled}_`;
    if (styleObj.bold === true) styled = `**${styled}**`;
  }
  return `${leading}${styled}${trailing}`;
}

function applyRichTextStyle(rawText: string, styleObj: unknown): string {
  if (!rawText || !isRecord(styleObj)) return rawText;
  if (
    styleObj.code !== true &&
    styleObj.strike !== true &&
    styleObj.italic !== true &&
    styleObj.bold !== true
  ) {
    return rawText;
  }
  if (!rawText.includes("\n")) {
    return applyRichTextStyleToLine(rawText, styleObj);
  }
  return rawText
    .split("\n")
    .map((line) => applyRichTextStyleToLine(line, styleObj))
    .join("\n");
}

function renderRichTextInlineElements(elements: unknown, preservePlain = false): string {
  if (!Array.isArray(elements)) return "";
  let out = "";
  for (const el of elements) {
    if (!isRecord(el)) continue;
    const type = readString(el, "type");
    if (type === "text") {
      const text = typeof el.text === "string" ? el.text : "";
      out += preservePlain ? text : applyRichTextStyle(text, el.style);
    } else if (type === "link") {
      const url = readString(el, "url") ?? "";
      const label = typeof el.text === "string" ? el.text.trim() : "";
      if (!url) {
        out += label;
      } else if (preservePlain) {
        out += label || url;
      } else {
        const rendered = label && label !== url ? `[${label}](${url})` : url;
        out += applyRichTextStyle(rendered, el.style);
      }
    } else if (type === "user") {
      const userId = readString(el, "user_id");
      if (userId) out += `<@${userId}>`;
    } else if (type === "channel") {
      const channelId = readString(el, "channel_id");
      if (channelId) out += `<#${channelId}>`;
    } else if (type === "usergroup") {
      const groupId = readString(el, "usergroup_id");
      if (groupId) out += `<!subteam^${groupId}>`;
    } else if (type === "broadcast") {
      const range = readString(el, "range");
      if (range) out += `<!${range}>`;
    } else if (type === "emoji") {
      const unicode = readString(el, "unicode");
      const decoded = unicode ? decodeSlackEmojiUnicode(unicode) : null;
      const name = readString(el, "name");
      out += decoded ?? (name ? `:${name}:` : "");
    } else if (type === "date") {
      const fallback = readString(el, "fallback");
      if (fallback) out += fallback;
    }
  }
  return out;
}

function renderRichTextBlock(block: Readonly<Record<string, unknown>>): string {
  if (!Array.isArray(block.elements)) return "";
  const chunks: Array<{ readonly type: string; readonly text: string }> = [];
  for (const elem of block.elements) {
    if (!isRecord(elem)) continue;
    const type = readString(elem, "type");
    if (type === "rich_text_section") {
      const rendered = renderRichTextInlineElements(elem.elements).replace(/^\n+|\n+$/gu, "");
      if (rendered.trim().length > 0) chunks.push({ type, text: rendered });
    } else if (type === "rich_text_list") {
      const style = readString(elem, "style") === "ordered" ? "ordered" : "bullet";
      const rawIndent =
        typeof elem.indent === "number" && Number.isFinite(elem.indent) ? elem.indent : 0;
      const indent = "  ".repeat(Math.max(0, Math.min(4, Math.floor(rawIndent))));
      const rawOffset =
        typeof elem.offset === "number" && Number.isFinite(elem.offset) ? elem.offset : 0;
      const offset = Math.max(0, Math.floor(rawOffset));
      const items = Array.isArray(elem.elements) ? elem.elements : [];
      const listLines: string[] = [];
      let itemIndex = 0;
      for (const item of items) {
        if (!isRecord(item)) continue;
        const line = renderRichTextInlineElements(item.elements).replace(/\n+$/gu, "").trim();
        if (!line) continue;
        itemIndex += 1;
        const marker = style === "ordered" ? `${String(offset + itemIndex)}. ` : "- ";
        listLines.push(`${indent}${marker}${line}`);
      }
      if (listLines.length > 0) chunks.push({ type, text: listLines.join("\n") });
    } else if (type === "rich_text_preformatted") {
      const codeText = renderRichTextInlineElements(elem.elements, true).replace(/^\n+|\n+$/gu, "");
      if (codeText.length > 0) {
        chunks.push({ type, text: `\`\`\`\n${codeText}\n\`\`\`` });
      }
    } else if (type === "rich_text_quote") {
      const quoteText = renderRichTextInlineElements(elem.elements).replace(/^\n+|\n+$/gu, "");
      if (quoteText.trim().length > 0) {
        chunks.push({
          type,
          text: quoteText
            .split("\n")
            .map((line) => `> ${line}`)
            .join("\n"),
        });
      }
    }
  }
  let combined = "";
  for (let i = 0; i < chunks.length; i += 1) {
    const chunk = chunks[i]!;
    if (i > 0) {
      const prev = chunks[i - 1]!;
      const separator =
        prev.type === "rich_text_list" && chunk.type === "rich_text_list" ? "\n" : "\n\n";
      combined += separator;
    }
    combined += chunk.text;
  }
  return combined;
}

function readBlockTextObject(value: unknown): string {
  if (!isRecord(value)) return "";
  return typeof value.text === "string" ? value.text : "";
}

export function extractTextFromSlackBlocks(blocks: unknown): string {
  if (!Array.isArray(blocks) || blocks.length === 0) return "";
  const parts: string[] = [];
  for (const block of blocks) {
    if (!isRecord(block)) continue;
    const type = readString(block, "type");
    if (type === "rich_text") {
      const rendered = renderRichTextBlock(block);
      if (rendered) parts.push(rendered);
    } else if (type === "section") {
      const sectionParts: string[] = [];
      const mainText = readBlockTextObject(block.text).trim();
      if (mainText) sectionParts.push(mainText);
      if (Array.isArray(block.fields)) {
        for (const field of block.fields) {
          const fieldText = readBlockTextObject(field).trim();
          if (fieldText) sectionParts.push(fieldText);
        }
      }
      if (sectionParts.length > 0) parts.push(sectionParts.join("\n"));
    } else if (type === "header") {
      const headerText = readBlockTextObject(block.text).trim();
      if (headerText) parts.push(`### ${headerText}`);
    } else if (type === "markdown") {
      const body =
        (typeof block.body === "string" ? block.body : null) ??
        (typeof block.text === "string" ? block.text : "") ??
        "";
      if (body.trim()) parts.push(body.trim());
    } else if (type === "context") {
      const ctxParts: string[] = [];
      if (Array.isArray(block.elements)) {
        for (const elem of block.elements) {
          const t = readBlockTextObject(elem).trim();
          if (t) ctxParts.push(t);
        }
      }
      if (ctxParts.length > 0) parts.push(ctxParts.join(" · "));
    } else if (type === "divider") {
      parts.push("---");
    }
  }
  return parts.join("\n\n").trim();
}

function extractTextFromSlackAttachments(attachments: unknown): string {
  if (!Array.isArray(attachments) || attachments.length === 0) return "";
  const parts: string[] = [];
  for (const attachment of attachments) {
    if (!isRecord(attachment)) continue;
    const text =
      (typeof attachment.text === "string" && attachment.text.trim()
        ? attachment.text.trim()
        : "") ||
      (typeof attachment.fallback === "string" && attachment.fallback.trim()
        ? attachment.fallback.trim()
        : "");
    if (text) parts.push(text);
  }
  return parts.join("\n\n");
}

function parseRawMessage(entry: unknown): SlackRawMessage | null {
  if (!isRecord(entry)) return null;
  const ts = readString(entry, "ts");
  if (!ts) return null;
  const threadTs = readString(entry, "thread_ts");
  const userId = readString(entry, "user");
  const botId = readString(entry, "bot_id");
  const username = readString(entry, "username");
  const botProfile = isRecord(entry.bot_profile) ? entry.bot_profile : null;
  const botProfileName = botProfile ? readString(botProfile, "name") : null;
  const subtype = readString(entry, "subtype");
  const blockText = extractTextFromSlackBlocks(entry.blocks);
  const rawEntryText = typeof entry.text === "string" ? entry.text : "";
  const text = blockText || rawEntryText || extractTextFromSlackAttachments(entry.attachments);
  const edited = isRecord(entry.edited) ? entry.edited : null;
  const editedTs = edited ? readString(edited, "ts") : null;
  const rawReplyCount = entry.reply_count;
  const replyCount =
    typeof rawReplyCount === "number" && Number.isFinite(rawReplyCount) && rawReplyCount >= 0
      ? Math.floor(rawReplyCount)
      : 0;
  const latestReplyTs = readString(entry, "latest_reply");
  const files: SlackRawFile[] = [];
  if (Array.isArray(entry.files)) {
    for (const rawFile of entry.files) {
      const parsed = parseRawFile(rawFile);
      if (parsed) files.push(parsed);
    }
  }
  return {
    ts,
    threadTs,
    userId,
    botId,
    username,
    botProfileName,
    subtype,
    text,
    editedTs,
    replyCount,
    latestReplyTs,
    files,
  };
}

function parseRawConversation(entry: unknown): SlackRawConversation | null {
  if (!isRecord(entry)) return null;
  const id = readString(entry, "id");
  if (!id) return null;
  const isIm = entry.is_im === true;
  const isMpim = entry.is_mpim === true;
  const isPrivate = entry.is_private === true;
  const isChannel = entry.is_channel === true;
  const isGroup = entry.is_group === true;
  const isArchived = entry.is_archived === true;
  const peerUserId = readString(entry, "user");
  const name = readString(entry, "name_normalized") ?? readString(entry, "name") ?? id;
  const rawUnreadDisplay = entry.unread_count_display;
  const rawUnread = entry.unread_count;
  const unreadCount =
    typeof rawUnreadDisplay === "number" && Number.isFinite(rawUnreadDisplay)
      ? Math.max(0, Math.floor(rawUnreadDisplay))
      : typeof rawUnread === "number" && Number.isFinite(rawUnread)
        ? Math.max(0, Math.floor(rawUnread))
        : null;
  const lastReadTs = readString(entry, "last_read");
  const latest = parseRawMessage(entry.latest);
  return {
    id,
    name,
    isIm,
    isMpim,
    isPrivate,
    isChannel,
    isGroup,
    isArchived,
    peerUserId,
    unreadCount,
    lastReadTs,
    latest,
  };
}

function nextCursorFromPayload(payload: Readonly<Record<string, unknown>>): string | null {
  const metadata = isRecord(payload.response_metadata) ? payload.response_metadata : null;
  const cursor = metadata ? readString(metadata, "next_cursor") : null;
  return cursor && cursor.trim().length > 0 ? cursor.trim() : null;
}

function buildCombinedSignal(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
}

export class SlackClient {
  readonly #baseUrl: string;
  readonly #fetch: FetchLike;
  readonly #timeoutMs: number;
  readonly #usersCacheTtlMs: number;
  readonly #now: () => number;
  readonly #logger: Pick<Logger, "debug" | "info" | "warn" | "error"> | undefined;

  #usersCache: {
    readonly tokenHash: string;
    readonly fetchedAt: number;
    readonly directory: SlackUsersDirectory;
  } | null = null;

  constructor(options: SlackClientOptions = {}) {
    this.#baseUrl = (options.baseUrl ?? DEFAULT_SLACK_API_BASE_URL).replace(/\/+$/u, "");
    this.#fetch = options.fetchImpl ?? globalThis.fetch;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#usersCacheTtlMs = options.usersCacheTtlMs ?? SLACK_USERS_CACHE_TTL_MS;
    this.#now = options.now ?? Date.now;
    this.#logger = options.logger;
  }

  invalidateUsersCache(): void {
    this.#usersCache = null;
  }

  async authTest(token: string, signal?: AbortSignal): Promise<SlackAuthIdentity> {
    const payload = await this.#callApi("auth.test", token, {
      method: "POST",
      signal,
    });
    const teamId = readString(payload, "team_id");
    const userId = readString(payload, "user_id");
    if (!teamId || !userId) {
      throw new SidecarError("invalid_response", "Slack auth.test 返回的身份信息不完整。", 502);
    }
    return {
      teamId,
      teamName: readString(payload, "team") ?? teamId,
      userId,
      userName: readString(payload, "user") ?? userId,
    };
  }

  async listUsers(
    token: string,
    options: { readonly refresh?: boolean; readonly signal?: AbortSignal } = {},
  ): Promise<SlackUsersDirectory> {
    const hash = tokenFingerprint(token);
    if (
      !options.refresh &&
      this.#usersCache !== null &&
      this.#usersCache.tokenHash === hash &&
      this.#now() - this.#usersCache.fetchedAt < this.#usersCacheTtlMs
    ) {
      return this.#usersCache.directory;
    }

    const users: SlackUserItem[] = [];
    const usersById = new Map<string, SlackUserItem>();
    const usersByBotId = new Map<string, SlackUserItem>();
    let cursor: string | null = null;

    for (let page = 0; page < MAX_USERS_PAGES; page += 1) {
      const payload = await this.#callApi("users.list", token, {
        method: "GET",
        query: {
          limit: "200",
          ...(cursor ? { cursor } : {}),
        },
        signal: options.signal,
      });
      const members = Array.isArray(payload.members) ? payload.members : [];
      for (const member of members) {
        if (!isRecord(member)) continue;
        const id = readString(member, "id");
        if (!id || usersById.has(id)) continue;
        const profile = isRecord(member.profile) ? member.profile : null;
        const displayName =
          (profile ? readString(profile, "display_name_normalized") : null) ??
          (profile ? readString(profile, "display_name") : null) ??
          (profile ? readString(profile, "real_name_normalized") : null) ??
          (profile ? readString(profile, "real_name") : null) ??
          readString(member, "real_name") ??
          readString(member, "name") ??
          id;
        const realName =
          (profile ? readString(profile, "real_name_normalized") : null) ??
          (profile ? readString(profile, "real_name") : null) ??
          readString(member, "real_name") ??
          readString(member, "name") ??
          displayName;
        const isBot = member.is_bot === true || member.is_app_user === true || id === "USLACKBOT";
        const item: SlackUserItem = {
          id,
          displayName,
          realName,
          isBot,
        };
        users.push(item);
        usersById.set(id, item);
        const botId = profile ? readString(profile, "bot_id") : null;
        if (botId && !usersByBotId.has(botId)) {
          usersByBotId.set(botId, item);
        }
      }
      cursor = nextCursorFromPayload(payload);
      if (!cursor) break;
    }

    const directory: SlackUsersDirectory = { users, usersById, usersByBotId };
    this.#usersCache = {
      tokenHash: hash,
      fetchedAt: this.#now(),
      directory,
    };
    return directory;
  }

  async listConversations(
    token: string,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<readonly SlackRawConversation[]> {
    const items: SlackRawConversation[] = [];
    const seen = new Set<string>();
    let cursor: string | null = null;

    for (let page = 0; page < MAX_CONVERSATIONS_PAGES; page += 1) {
      const payload = await this.#callApi("conversations.list", token, {
        method: "GET",
        query: {
          types: "im,mpim,public_channel,private_channel",
          exclude_archived: "true",
          limit: "200",
          ...(cursor ? { cursor } : {}),
        },
        signal: options.signal,
      });
      const channels = Array.isArray(payload.channels) ? payload.channels : [];
      for (const entry of channels) {
        const parsed = parseRawConversation(entry);
        if (!parsed || parsed.isArchived || seen.has(parsed.id)) continue;
        seen.add(parsed.id);
        items.push(parsed);
      }
      cursor = nextCursorFromPayload(payload);
      if (!cursor) break;
    }

    return items;
  }

  async getConversationInfo(
    token: string,
    channelId: string,
    signal?: AbortSignal,
  ): Promise<SlackRawConversation | null> {
    const payload = await this.#callApi("conversations.info", token, {
      method: "GET",
      query: { channel: channelId },
      signal,
    });
    return parseRawConversation(payload.channel);
  }

  async getConversationHistory(
    token: string,
    channelId: string,
    options: {
      readonly limit?: number;
      readonly cursor?: string;
      readonly oldest?: string;
      readonly latest?: string;
      readonly inclusive?: boolean;
      readonly signal?: AbortSignal;
    } = {},
  ): Promise<SlackHistoryPage> {
    const query: Record<string, string> = {
      channel: channelId,
      limit: String(options.limit ?? 50),
      ...(options.cursor ? { cursor: options.cursor } : {}),
      ...(options.oldest ? { oldest: options.oldest } : {}),
      ...(options.latest ? { latest: options.latest } : {}),
      ...(options.inclusive !== undefined
        ? { inclusive: options.inclusive ? "true" : "false" }
        : {}),
    };
    const payload = await this.#callApi("conversations.history", token, {
      method: "GET",
      query,
      signal: options.signal,
    });
    const rawMessages = Array.isArray(payload.messages) ? payload.messages : [];
    const messages: SlackRawMessage[] = [];
    for (const entry of rawMessages) {
      const parsed = parseRawMessage(entry);
      if (parsed) messages.push(parsed);
    }
    const nextCursor = nextCursorFromPayload(payload);
    return {
      messages,
      hasMore: payload.has_more === true || nextCursor !== null,
      nextCursor,
    };
  }

  async getConversationReplies(
    token: string,
    channelId: string,
    threadTs: string,
    options: {
      readonly limit?: number;
      readonly cursor?: string;
      readonly oldest?: string;
      readonly latest?: string;
      readonly inclusive?: boolean;
      readonly signal?: AbortSignal;
    } = {},
  ): Promise<SlackHistoryPage> {
    const query: Record<string, string> = {
      channel: channelId,
      ts: threadTs,
      limit: String(options.limit ?? 50),
      ...(options.cursor ? { cursor: options.cursor } : {}),
      ...(options.oldest ? { oldest: options.oldest } : {}),
      ...(options.latest ? { latest: options.latest } : {}),
      ...(options.inclusive !== undefined
        ? { inclusive: options.inclusive ? "true" : "false" }
        : {}),
    };
    const payload = await this.#callApi("conversations.replies", token, {
      method: "GET",
      query,
      signal: options.signal,
    });
    const rawMessages = Array.isArray(payload.messages) ? payload.messages : [];
    const messages: SlackRawMessage[] = [];
    for (const entry of rawMessages) {
      const parsed = parseRawMessage(entry);
      if (parsed) messages.push(parsed);
    }
    const nextCursor = nextCursorFromPayload(payload);
    return {
      messages,
      hasMore: payload.has_more === true || nextCursor !== null,
      nextCursor,
    };
  }

  async postMessage(
    token: string,
    input: {
      readonly channelId: string;
      readonly text: string;
      readonly threadTs?: string;
      readonly signal?: AbortSignal;
    },
  ): Promise<SlackPostMessageResult> {
    const payload = await this.#callApi("chat.postMessage", token, {
      method: "POST",
      body: {
        channel: input.channelId,
        text: input.text,
        ...(input.threadTs ? { thread_ts: input.threadTs } : {}),
      },
      signal: input.signal,
    });
    const ts = readString(payload, "ts");
    const channel = readString(payload, "channel") ?? input.channelId;
    const message = parseRawMessage(payload.message);
    if (!ts) {
      throw new SidecarError("invalid_response", "Slack chat.postMessage 缺少返回时间戳。", 502);
    }
    return { ts, channel, message };
  }

  async markConversation(
    token: string,
    channelId: string,
    ts: string,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.#callApi("conversations.mark", token, {
      method: "POST",
      body: { channel: channelId, ts },
      signal,
    });
  }

  async getFileInfo(token: string, fileId: string, signal?: AbortSignal): Promise<SlackRawFile> {
    const payload = await this.#callApi("files.info", token, {
      method: "GET",
      query: { file: fileId },
      signal,
    });
    const parsed = parseRawFile(payload.file);
    if (!parsed) {
      throw new SidecarError("slack_file_not_found", "未找到指定的 Slack 附件信息。", 404);
    }
    return parsed;
  }

  async downloadPrivateFile(
    token: string,
    rawUrl: string,
    options: { readonly signal?: AbortSignal; readonly maxBytes?: number } = {},
  ): Promise<{ readonly bytes: Buffer; readonly contentType: string | null }> {
    const maxBytes = options.maxBytes ?? SLACK_MAX_FILE_BYTES;
    let currentUrl = validateSlackPrivateFileUrl(rawUrl);

    for (let hop = 0; hop <= MAX_FILE_REDIRECTS; hop += 1) {
      let response: Response;
      try {
        response = await this.#fetch(currentUrl.toString(), {
          method: "GET",
          headers: {
            authorization: `Bearer ${token}`,
          },
          redirect: "manual",
          signal: buildCombinedSignal(Math.max(this.#timeoutMs, 30_000), options.signal),
        });
      } catch (error) {
        if (options.signal?.aborted) {
          throw new SidecarError("cancelled", "Slack 附件下载已取消。", 400);
        }
        if (
          error instanceof DOMException &&
          (error.name === "TimeoutError" || error.name === "AbortError")
        ) {
          throw new SidecarError("slack_timeout", "下载 Slack 附件超时，请稍后重试。", 504);
        }
        throw new SidecarError("slack_network_error", "无法连接 Slack 下载附件，请检查网络。", 502);
      }

      if (
        response.status === 301 ||
        response.status === 302 ||
        response.status === 303 ||
        response.status === 307 ||
        response.status === 308
      ) {
        const location = response.headers.get("location");
        await response.body?.cancel().catch(() => undefined);
        if (!location || hop === MAX_FILE_REDIRECTS) {
          throw new SidecarError("invalid_slack_file_url", "Slack 附件下载重定向异常。", 502);
        }
        let resolvedNext: string;
        try {
          resolvedNext = new URL(location, currentUrl).toString();
        } catch {
          throw new SidecarError("invalid_slack_file_url", "Slack 附件重定向地址无效。", 403);
        }
        currentUrl = validateSlackPrivateFileUrl(resolvedNext);
        continue;
      }

      if (response.status === 401) {
        await response.body?.cancel().catch(() => undefined);
        throw new SidecarError("slack_auth_failed", "Slack Token 无权下载该附件。", 401);
      }
      if (response.status === 403) {
        await response.body?.cancel().catch(() => undefined);
        throw new SidecarError("slack_forbidden", "无权限下载该 Slack 附件。", 403);
      }
      if (response.status === 404) {
        await response.body?.cancel().catch(() => undefined);
        throw new SidecarError("slack_file_not_found", "Slack 附件不存在或已删除。", 404);
      }
      if (response.status === 429) {
        const retryAfter = parseRetryAfterSeconds(response.headers.get("retry-after"));
        await response.body?.cancel().catch(() => undefined);
        throw translateSlackApiError("ratelimited", {}, retryAfter);
      }
      if (response.status < 200 || response.status >= 300) {
        await response.body?.cancel().catch(() => undefined);
        throw new SidecarError(
          "slack_file_download_failed",
          `下载 Slack 附件失败（HTTP ${String(response.status)}）。`,
          502,
          { httpStatus: response.status },
        );
      }

      const contentLengthHeader = response.headers.get("content-length");
      if (contentLengthHeader && /^\d+$/u.test(contentLengthHeader.trim())) {
        if (Number(contentLengthHeader.trim()) > maxBytes) {
          await response.body?.cancel().catch(() => undefined);
          throw new SidecarError("file_too_large", "Slack 附件大小超过 15 MiB 上限。", 413);
        }
      }

      let bodyBytes: Uint8Array;
      try {
        bodyBytes = await readBoundedBody(response, maxBytes);
      } catch (error) {
        if (error instanceof SidecarError && error.code === "response_too_large") {
          throw new SidecarError("file_too_large", "Slack 附件大小超过 15 MiB 上限。", 413);
        }
        throw error;
      }

      return {
        bytes: Buffer.from(bodyBytes),
        contentType: response.headers.get("content-type"),
      };
    }

    throw new SidecarError("invalid_slack_file_url", "Slack 附件下载重定向次数过多。", 502);
  }

  async #callApi(
    methodName: string,
    token: string,
    options: {
      readonly method: "GET" | "POST";
      readonly query?: Readonly<Record<string, string>>;
      readonly body?: Readonly<Record<string, unknown>>;
      readonly signal?: AbortSignal;
    },
  ): Promise<Readonly<Record<string, unknown>>> {
    const endpoint = new URL(`${this.#baseUrl}/${methodName}`);
    if (options.query) {
      for (const [key, value] of Object.entries(options.query)) {
        endpoint.searchParams.set(key, value);
      }
    }

    const headers: Record<string, string> = {
      authorization: `Bearer ${token}`,
      accept: "application/json",
    };
    let requestBody: string | undefined;
    if (options.method === "POST") {
      headers["content-type"] = "application/json; charset=utf-8";
      requestBody = JSON.stringify(options.body ?? {});
    }

    let response: Response;
    try {
      response = await this.#fetch(endpoint.toString(), {
        method: options.method,
        headers,
        ...(requestBody !== undefined ? { body: requestBody } : {}),
        signal: buildCombinedSignal(this.#timeoutMs, options.signal),
      });
    } catch (error) {
      if (options.signal?.aborted) {
        throw new SidecarError("cancelled", "Slack 请求已取消。", 400);
      }
      if (
        error instanceof DOMException &&
        (error.name === "TimeoutError" || error.name === "AbortError")
      ) {
        throw new SidecarError("slack_timeout", `调用 Slack ${methodName} 超时，请稍后重试。`, 504);
      }
      void this.#logger?.warn("slack.network_error", { method: methodName, error });
      throw new SidecarError("slack_network_error", "无法连接 Slack API，请检查本机网络。", 502);
    }

    const retryAfter = parseRetryAfterSeconds(response.headers.get("retry-after"));
    if (response.status === 429) {
      await response.body?.cancel().catch(() => undefined);
      throw translateSlackApiError("ratelimited", {}, retryAfter);
    }

    const bytes = await readBoundedBody(response, MAX_API_RESPONSE_BYTES);
    if (response.status < 200 || response.status >= 300) {
      let maybePayload: unknown = null;
      try {
        maybePayload = decodeJson(bytes);
      } catch {
        maybePayload = null;
      }
      if (isRecord(maybePayload) && typeof maybePayload.error === "string") {
        throw translateSlackApiError(maybePayload.error, maybePayload, retryAfter);
      }
      throw new SidecarError(
        "slack_http_error",
        `Slack API 返回 HTTP ${String(response.status)}。`,
        response.status === 401 ? 401 : response.status === 403 ? 403 : 502,
        { httpStatus: response.status },
      );
    }

    const parsed = decodeJson(bytes);
    if (!isRecord(parsed)) {
      throw new SidecarError("invalid_response", "Slack API 返回了非法的 JSON 数据。", 502);
    }
    if (parsed.ok !== true) {
      const errorCode = readString(parsed, "error") ?? "unknown_error";
      throw translateSlackApiError(errorCode, parsed, retryAfter);
    }
    return parsed;
  }
}
