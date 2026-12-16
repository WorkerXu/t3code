import { createHash } from "node:crypto";

import { SidecarError } from "../errors.ts";
import type { LibraryIndexEngine } from "../library/hindsightLibraryEngine.ts";
import { type LibraryStorage, validateLibraryRelativePath } from "../library/storage.ts";
import type { Logger } from "../shared/logger.ts";
import { maskSecret } from "../shared/sanitize.ts";
import {
  SLACK_MAX_FILE_BYTES,
  type SlackClient,
  type SlackPostMessageResult,
  type SlackRawConversation,
  type SlackRawMessage,
  type SlackUsersDirectory,
  formatSlackMessageText,
} from "./client.ts";
import type { SlackBrowserSender } from "./opencliSender.ts";
import {
  type SlackConfigStore,
  compareSlackTs,
  parsePersonaPatch,
  validateSlackId,
  validateSlackTs,
  validateSlackUserToken,
} from "./configStore.ts";
import type {
  SlackAuthIdentity,
  SlackConversationItem,
  SlackConversationKind,
  SlackConversationsResponse,
  SlackFileAttachment,
  SlackMessageItem,
  SlackMessagesResponse,
  SlackPersonaKey,
  SlackSaveToLibraryResult,
  SlackStatusResponse,
  SlackSummaryResponse,
  SlackThreadResponse,
} from "./types.ts";

const AUTH_CACHE_TTL_MS = 30_000;
const MAX_SEND_MESSAGE_CHARS = 8_000;
const DEFAULT_MESSAGE_LIMIT = 50;
const MAX_MESSAGE_LIMIT = 100;
const SUMMARY_HISTORY_LIMIT = 20;
const PREVIEW_MAX_CHARS = 140;
const DEFAULT_SAVE_FOLDER = "slack";

const IGNORED_UNREAD_SUBTYPES: ReadonlySet<string> = new Set([
  "channel_join",
  "channel_leave",
  "channel_topic",
  "channel_purpose",
  "channel_name",
  "channel_archive",
  "channel_unarchive",
  "group_join",
  "group_leave",
  "message_deleted",
]);

function tokenHash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function slackTsToMs(ts: string): number {
  const numeric = Number.parseFloat(ts);
  if (!Number.isFinite(numeric) || numeric <= 0) return 0;
  return Math.round(numeric * 1000);
}

export function formatSlackTimestampUtc8(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "未知时间";
  const date = new Date(ms + 8 * 60 * 60_000);
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${String(date.getUTCFullYear())}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}`;
}

function truncatePreview(text: string): string | null {
  const collapsed = text.replace(/\s+/gu, " ").trim();
  if (!collapsed) return null;
  if (collapsed.length <= PREVIEW_MAX_CHARS) return collapsed;
  return `${collapsed.slice(0, PREVIEW_MAX_CHARS - 1).trimEnd()}…`;
}

function clampLimit(limit: number | undefined, fallback: number, max: number): number {
  if (limit === undefined || !Number.isFinite(limit)) return fallback;
  return Math.min(max, Math.max(1, Math.floor(limit)));
}

function buildFileRawUrl(environmentId: string | undefined, fileId: string): string | null {
  if (!environmentId || !fileId) return null;
  return `/api/workbench/slack/file-raw?environmentId=${encodeURIComponent(environmentId)}&fileId=${encodeURIComponent(fileId)}`;
}

function normalizeMessage(
  raw: SlackRawMessage,
  users: SlackUsersDirectory,
  selfUserId: string | null,
  environmentId?: string,
): SlackMessageItem {
  const user = raw.userId
    ? users.usersById.get(raw.userId)
    : raw.botId
      ? users.usersByBotId.get(raw.botId)
      : undefined;
  const senderName =
    user?.displayName ||
    raw.botProfileName ||
    raw.username ||
    raw.userId ||
    raw.botId ||
    "未知用户";
  const isBot = Boolean(raw.botId || raw.subtype === "bot_message" || user?.isBot);
  const mine = Boolean(
    selfUserId !== null &&
    raw.userId === selfUserId &&
    raw.botId === null &&
    raw.subtype !== "bot_message",
  );
  const text = formatSlackMessageText(raw.text, users.usersById);
  const files: SlackFileAttachment[] = raw.files.map((file) => ({
    id: file.id,
    name: file.name,
    mimeType: file.mimetype,
    sizeBytes: file.size,
    isImage: file.mimetype.toLowerCase().startsWith("image/"),
    previewUrl: buildFileRawUrl(environmentId, file.id),
  }));

  return {
    ts: raw.ts,
    threadTs: raw.threadTs,
    userId: raw.userId,
    botId: raw.botId,
    senderName,
    isBot,
    mine,
    text,
    rawText: raw.text,
    createdAt: slackTsToMs(raw.ts),
    editedAt: raw.editedTs ? slackTsToMs(raw.editedTs) : null,
    replyCount: raw.replyCount,
    latestReplyTs: raw.latestReplyTs,
    files,
  };
}

function countUnreadInHistory(
  messages: readonly SlackRawMessage[],
  lastReadTs: string | null,
  selfUserId: string | null,
): number {
  let unread = 0;
  for (const msg of messages) {
    if (msg.subtype && IGNORED_UNREAD_SUBTYPES.has(msg.subtype)) continue;
    const isMine =
      selfUserId !== null &&
      msg.userId === selfUserId &&
      msg.botId === null &&
      msg.subtype !== "bot_message";
    if (lastReadTs !== null) {
      if (compareSlackTs(msg.ts, lastReadTs) > 0) {
        if (!isMine) unread += 1;
      } else if (msg.latestReplyTs && compareSlackTs(msg.latestReplyTs, lastReadTs) > 0) {
        unread += 1;
      }
    } else if (!isMine) {
      unread += 1;
    }
  }
  return unread;
}

function resolveConversationKind(raw: SlackRawConversation): SlackConversationKind {
  if (raw.isIm) return "im";
  if (raw.isMpim) return "mpim";
  return "channel";
}

function sanitizeMarkdownTitle(raw: string): string {
  return raw
    .replace(/[\u0000-\u001f\u007f]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, 160);
}

function safeMarkdownFileName(title: string): string {
  const cleaned = title
    .replace(/[\\/:*?"<>|]+/gu, "-")
    .replace(/[\u0000-\u001f\u007f]+/gu, "")
    .replace(/\s+/gu, " ")
    .replace(/^\.+/u, "")
    .trim()
    .slice(0, 96);
  const stem = cleaned || "slack-thread";
  return stem.toLowerCase().endsWith(".md") ? stem : `${stem}.md`;
}

function formatMessagesToMarkdown(input: {
  readonly title: string;
  readonly channelId: string;
  readonly channelName: string;
  readonly kindLabel: string;
  readonly threadTs?: string;
  readonly messageTs?: string;
  readonly savedAtMs: number;
  readonly messages: readonly SlackMessageItem[];
}): string {
  const lines: string[] = [
    `# ${input.title}`,
    "",
    `- 来源：Slack (${input.kindLabel})`,
    `- 频道：${input.channelName} (${input.channelId})`,
    ...(input.threadTs ? [`- 线程时间戳：${input.threadTs}`] : []),
    ...(input.messageTs ? [`- 消息时间戳：${input.messageTs}`] : []),
    `- 消息数：${String(input.messages.length)}`,
    `- 保存时间：${formatSlackTimestampUtc8(input.savedAtMs)}`,
    "",
    "---",
    "",
  ];

  for (const msg of input.messages) {
    const roleTag = msg.isBot ? " [Bot]" : "";
    lines.push(`### ${msg.senderName}${roleTag} · ${formatSlackTimestampUtc8(msg.createdAt)}`);
    lines.push("");
    const body = msg.text.trim();
    if (body) {
      lines.push(body);
    } else if (msg.files.length > 0) {
      lines.push("（仅包含附件）");
    } else {
      lines.push("（空消息）");
    }
    if (msg.files.length > 0) {
      lines.push("");
      lines.push("附件：");
      for (const file of msg.files) {
        lines.push(`- ${file.name} (${file.mimeType})`);
      }
    }
    lines.push("");
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

export interface SlackReadOnlyReader {
  readThreadForMention(
    channelId: string,
    threadTs: string,
    options?: {
      readonly maxMessages?: number;
      readonly channelName?: string;
      readonly signal?: AbortSignal;
    },
  ): Promise<{
    readonly channelId: string;
    readonly channelName: string;
    readonly threadTs: string;
    readonly messages: readonly SlackMessageItem[];
  }>;

  readMessageForMention(
    channelId: string,
    messageTs: string,
    options?: {
      readonly threadTs?: string;
      readonly channelName?: string;
      readonly signal?: AbortSignal;
    },
  ): Promise<{
    readonly channelId: string;
    readonly channelName: string;
    readonly message: SlackMessageItem;
  }>;

  readChannelForMention(
    channelId: string,
    options?: {
      readonly limit?: number;
      readonly channelName?: string;
      readonly signal?: AbortSignal;
    },
  ): Promise<{
    readonly channelId: string;
    readonly channelName: string;
    readonly messages: readonly SlackMessageItem[];
  }>;
}

export interface SlackServiceOptions {
  readonly configStore: SlackConfigStore;
  readonly client: SlackClient;
  readonly browserSender?: SlackBrowserSender;
  readonly libraryStorage?: LibraryStorage;
  readonly libraryEngine?: Pick<LibraryIndexEngine, "triggerIndex">;
  readonly logger?: Pick<Logger, "debug" | "info" | "warn" | "error" | "registerSecret">;
  readonly now?: () => number;
  readonly authCacheTtlMs?: number;
}

interface AuthCacheEntry {
  readonly tokenHash: string;
  readonly checkedAt: number;
  readonly ok: boolean;
  readonly identity: SlackAuthIdentity | null;
  readonly error: string | null;
}

export class SlackService implements SlackReadOnlyReader {
  readonly #configStore: SlackConfigStore;
  readonly #client: SlackClient;
  readonly #browserSender: SlackBrowserSender | undefined;
  readonly #libraryStorage: LibraryStorage | undefined;
  readonly #libraryEngine: Pick<LibraryIndexEngine, "triggerIndex"> | undefined;
  readonly #logger:
    | Pick<Logger, "debug" | "info" | "warn" | "error" | "registerSecret">
    | undefined;
  readonly #now: () => number;
  readonly #authCacheTtlMs: number;

  #authCache: AuthCacheEntry | null = null;
  readonly #channelNameCache = new Map<string, string>();

  constructor(options: SlackServiceOptions) {
    this.#configStore = options.configStore;
    this.#client = options.client;
    this.#browserSender = options.browserSender;
    this.#libraryStorage = options.libraryStorage;
    this.#libraryEngine = options.libraryEngine;
    this.#logger = options.logger;
    this.#now = options.now ?? Date.now;
    this.#authCacheTtlMs = options.authCacheTtlMs ?? AUTH_CACHE_TTL_MS;
  }

  async getStatus(
    options: { readonly refresh?: boolean; readonly signal?: AbortSignal } = {},
  ): Promise<SlackStatusResponse> {
    const [token, settings] = await Promise.all([
      this.#configStore.readToken(),
      this.#configStore.readSettings(),
    ]);
    if (!token) {
      return {
        configured: false,
        maskedToken: null,
        connected: false,
        teamId: null,
        teamName: null,
        userId: null,
        userName: null,
        error: null,
        personas: settings.personas,
      };
    }

    const maskedToken = maskSecret(token);
    const hash = tokenHash(token);
    if (
      !options.refresh &&
      this.#authCache !== null &&
      this.#authCache.tokenHash === hash &&
      this.#now() - this.#authCache.checkedAt < this.#authCacheTtlMs
    ) {
      const cached = this.#authCache;
      return {
        configured: true,
        maskedToken,
        connected: cached.ok,
        teamId: cached.identity?.teamId ?? null,
        teamName: cached.identity?.teamName ?? null,
        userId: cached.identity?.userId ?? null,
        userName: cached.identity?.userName ?? null,
        error: cached.error,
        personas: settings.personas,
      };
    }

    try {
      const identity = await this.#client.authTest(token, options.signal);
      this.#authCache = {
        tokenHash: hash,
        checkedAt: this.#now(),
        ok: true,
        identity,
        error: null,
      };
      return {
        configured: true,
        maskedToken,
        connected: true,
        teamId: identity.teamId,
        teamName: identity.teamName,
        userId: identity.userId,
        userName: identity.userName,
        error: null,
        personas: settings.personas,
      };
    } catch (error) {
      const message =
        error instanceof SidecarError
          ? error.message
          : "无法验证 Slack 连接，请检查 Token 与网络。";
      this.#authCache = {
        tokenHash: hash,
        checkedAt: this.#now(),
        ok: false,
        identity: null,
        error: message,
      };
      void this.#logger?.warn("slack.auth_test_failed", { message });
      return {
        configured: true,
        maskedToken,
        connected: false,
        teamId: null,
        teamName: null,
        userId: null,
        userName: null,
        error: message,
        personas: settings.personas,
      };
    }
  }

  async saveToken(rawToken: unknown, signal?: AbortSignal): Promise<SlackStatusResponse> {
    const token = validateSlackUserToken(rawToken);
    this.#logger?.registerSecret(token);

    let identity: SlackAuthIdentity;
    try {
      identity = await this.#client.authTest(token, signal);
    } catch (error) {
      const message =
        error instanceof SidecarError
          ? error.message
          : "Slack Token 验真失败，请检查 Token 是否有效。";
      throw new SidecarError("slack_token_verification_failed", message, 400);
    }

    await this.#configStore.saveToken(token);
    this.#client.invalidateUsersCache();
    this.#channelNameCache.clear();
    this.#authCache = {
      tokenHash: tokenHash(token),
      checkedAt: this.#now(),
      ok: true,
      identity,
      error: null,
    };
    return this.getStatus();
  }

  async clearToken(): Promise<SlackStatusResponse> {
    await this.#configStore.clearToken();
    this.#authCache = null;
    this.#client.invalidateUsersCache();
    this.#channelNameCache.clear();
    return this.getStatus();
  }

  async updatePersonas(rawPatch: unknown): Promise<SlackStatusResponse> {
    const patch = parsePersonaPatch(rawPatch);
    await this.#configStore.updatePersonas(patch);
    return this.getStatus();
  }

  async listConversations(
    options: { readonly refresh?: boolean; readonly signal?: AbortSignal } = {},
  ): Promise<SlackConversationsResponse> {
    const token = await this.#requireConfiguredToken();
    const [usersDir, rawConversations, settings, identity] = await Promise.all([
      this.#client.listUsers(token, { refresh: options.refresh, signal: options.signal }),
      this.#client.listConversations(token, { signal: options.signal }),
      this.#configStore.readSettings(),
      this.#resolveIdentitySoft(token, options.signal),
    ]);

    const selfUserId = identity?.userId ?? null;
    const personaChannelIds = new Set<string>();
    if (settings.personas.muse) personaChannelIds.add(settings.personas.muse.channelId);
    if (settings.personas.dot) personaChannelIds.add(settings.personas.dot.channelId);

    const boundHistories = new Map<string, readonly SlackRawMessage[]>();
    const channelsNeedingHistory = rawConversations.filter(
      (conv) =>
        personaChannelIds.has(conv.id) && (conv.latest === null || conv.unreadCount === null),
    );
    await Promise.all(
      channelsNeedingHistory.map(async (conv) => {
        try {
          const page = await this.#client.getConversationHistory(token, conv.id, {
            limit: SUMMARY_HISTORY_LIMIT,
            signal: options.signal,
          });
          boundHistories.set(conv.id, page.messages);
        } catch (error) {
          void this.#logger?.warn("slack.conversation_history_enrich_failed", {
            channelId: conv.id,
            error,
          });
        }
      }),
    );

    const conversations: SlackConversationItem[] = rawConversations.map((raw) => {
      const kind = resolveConversationKind(raw);
      const peer = raw.peerUserId ? usersDir.usersById.get(raw.peerUserId) : undefined;
      const name =
        kind === "im"
          ? peer?.displayName || peer?.realName || raw.name || raw.peerUserId || raw.id
          : raw.name;
      const peerUserId = kind === "im" ? raw.peerUserId : null;
      const peerIsBot = kind === "im" ? (peer?.isBot ?? false) : false;
      const isPrivate = kind === "im" || kind === "mpim" || raw.isPrivate || raw.isGroup;

      this.#channelNameCache.set(raw.id, name);

      const personaKey: SlackPersonaKey | null =
        settings.personas.muse?.channelId === raw.id
          ? "muse"
          : settings.personas.dot?.channelId === raw.id
            ? "dot"
            : null;

      const localLastRead = settings.lastReadTsByChannel[raw.id] ?? null;
      const fetchedHistory = boundHistories.get(raw.id);

      let latestMsg: SlackRawMessage | null = raw.latest;
      if (!latestMsg && fetchedHistory && fetchedHistory.length > 0) {
        const sorted = [...fetchedHistory].sort((a, b) => compareSlackTs(b.ts, a.ts));
        latestMsg = sorted[0] ?? null;
      }

      const lastMessageTs = latestMsg?.ts ?? null;
      const lastMessagePreview = latestMsg
        ? truncatePreview(formatSlackMessageText(latestMsg.text, usersDir.usersById))
        : null;

      let unreadCount = 0;
      if (fetchedHistory) {
        unreadCount = countUnreadInHistory(fetchedHistory, localLastRead, selfUserId);
      } else if (lastMessageTs !== null && localLastRead !== null) {
        if (compareSlackTs(lastMessageTs, localLastRead) <= 0) {
          unreadCount = 0;
        } else if (raw.unreadCount !== null) {
          unreadCount = raw.unreadCount;
        } else {
          const latestIsMine =
            selfUserId !== null &&
            latestMsg?.userId === selfUserId &&
            latestMsg.botId === null &&
            latestMsg.subtype !== "bot_message";
          unreadCount = latestIsMine ? 0 : 1;
        }
      } else if (raw.unreadCount !== null) {
        unreadCount = raw.unreadCount;
      }

      return {
        id: raw.id,
        name,
        kind,
        isPrivate,
        peerUserId,
        peerIsBot,
        unreadCount,
        lastMessageTs,
        lastMessagePreview,
        personaKey,
      };
    });

    conversations.sort((left, right) => {
      const rank = (key: SlackPersonaKey | null) => (key === "muse" ? 0 : key === "dot" ? 1 : 2);
      const rankDiff = rank(left.personaKey) - rank(right.personaKey);
      if (rankDiff !== 0) return rankDiff;
      if (left.lastMessageTs && right.lastMessageTs) {
        const tsDiff = compareSlackTs(right.lastMessageTs, left.lastMessageTs);
        if (tsDiff !== 0) return tsDiff;
      } else if (left.lastMessageTs || right.lastMessageTs) {
        return left.lastMessageTs ? -1 : 1;
      }
      return left.name.localeCompare(right.name, "zh-CN");
    });

    return {
      conversations,
      users: usersDir.users,
      selfUserId,
    };
  }

  async getSummary(signal?: AbortSignal): Promise<SlackSummaryResponse> {
    const checkedAt = this.#now();
    const [token, settings] = await Promise.all([
      this.#configStore.readToken(),
      this.#configStore.readSettings(),
    ]);
    if (!token) {
      return {
        configured: false,
        totalUnread: 0,
        museUnread: 0,
        dotUnread: 0,
        hasNewReply: false,
        checkedAt,
      };
    }

    const museBinding = settings.personas.muse;
    const dotBinding = settings.personas.dot;
    if (!museBinding && !dotBinding) {
      return {
        configured: true,
        totalUnread: 0,
        museUnread: 0,
        dotUnread: 0,
        hasNewReply: false,
        checkedAt,
      };
    }

    const identity = await this.#resolveIdentitySoft(token, signal);
    const selfUserId = identity?.userId ?? null;

    const uniqueChannels = new Set<string>();
    if (museBinding) uniqueChannels.add(museBinding.channelId);
    if (dotBinding) uniqueChannels.add(dotBinding.channelId);

    const unreadByChannel = new Map<string, number>();
    await Promise.all(
      [...uniqueChannels].map(async (channelId) => {
        try {
          const page = await this.#client.getConversationHistory(token, channelId, {
            limit: SUMMARY_HISTORY_LIMIT,
            signal,
          });
          const lastReadTs = settings.lastReadTsByChannel[channelId] ?? null;
          unreadByChannel.set(
            channelId,
            countUnreadInHistory(page.messages, lastReadTs, selfUserId),
          );
        } catch (error) {
          void this.#logger?.warn("slack.summary_channel_failed", { channelId, error });
          unreadByChannel.set(channelId, 0);
        }
      }),
    );

    const museUnread = museBinding ? (unreadByChannel.get(museBinding.channelId) ?? 0) : 0;
    const dotUnread = dotBinding ? (unreadByChannel.get(dotBinding.channelId) ?? 0) : 0;
    const totalUnread =
      museBinding && dotBinding && museBinding.channelId === dotBinding.channelId
        ? museUnread
        : museUnread + dotUnread;

    return {
      configured: true,
      totalUnread,
      museUnread,
      dotUnread,
      hasNewReply: totalUnread > 0,
      checkedAt,
    };
  }

  async listMessages(
    rawChannelId: string,
    options: {
      readonly limit?: number;
      readonly cursor?: string;
      readonly environmentId?: string;
      readonly signal?: AbortSignal;
    } = {},
  ): Promise<SlackMessagesResponse> {
    const channelId = validateSlackId(rawChannelId, "channelId");
    const limit = clampLimit(options.limit, DEFAULT_MESSAGE_LIMIT, MAX_MESSAGE_LIMIT);
    const token = await this.#requireConfiguredToken();

    const [page, usersDir, identity] = await Promise.all([
      this.#client.getConversationHistory(token, channelId, {
        limit,
        ...(options.cursor ? { cursor: options.cursor } : {}),
        signal: options.signal,
      }),
      this.#client.listUsers(token, { signal: options.signal }),
      this.#resolveIdentitySoft(token, options.signal),
    ]);

    const selfUserId = identity?.userId ?? null;
    const messages = page.messages
      .map((raw) => normalizeMessage(raw, usersDir, selfUserId, options.environmentId))
      .sort((left, right) => compareSlackTs(left.ts, right.ts));

    return {
      channelId,
      messages,
      hasMore: page.hasMore,
      nextCursor: page.nextCursor,
    };
  }

  async listThreadReplies(
    rawChannelId: string,
    rawThreadTs: string,
    options: {
      readonly limit?: number;
      readonly cursor?: string;
      readonly environmentId?: string;
      readonly signal?: AbortSignal;
    } = {},
  ): Promise<SlackThreadResponse> {
    const channelId = validateSlackId(rawChannelId, "channelId");
    const threadTs = validateSlackTs(rawThreadTs, "threadTs");
    const limit = clampLimit(options.limit, DEFAULT_MESSAGE_LIMIT, MAX_MESSAGE_LIMIT);
    const token = await this.#requireConfiguredToken();

    const [page, usersDir, identity] = await Promise.all([
      this.#client.getConversationReplies(token, channelId, threadTs, {
        limit,
        ...(options.cursor ? { cursor: options.cursor } : {}),
        signal: options.signal,
      }),
      this.#client.listUsers(token, { signal: options.signal }),
      this.#resolveIdentitySoft(token, options.signal),
    ]);

    const selfUserId = identity?.userId ?? null;
    const messages = page.messages
      .map((raw) => normalizeMessage(raw, usersDir, selfUserId, options.environmentId))
      .sort((left, right) => compareSlackTs(left.ts, right.ts));

    return {
      channelId,
      threadTs,
      messages,
      hasMore: page.hasMore,
      nextCursor: page.nextCursor,
    };
  }

  async sendMessage(input: {
    readonly channelId: string;
    readonly text: string;
    readonly threadTs?: string;
    readonly personaKey?: SlackPersonaKey;
    readonly environmentId?: string;
    readonly signal?: AbortSignal;
  }): Promise<SlackMessageItem> {
    const channelId = validateSlackId(input.channelId, "channelId");
    const threadTs = input.threadTs ? validateSlackTs(input.threadTs, "threadTs") : undefined;
    if (
      input.personaKey !== undefined &&
      input.personaKey !== "muse" &&
      input.personaKey !== "dot"
    ) {
      throw new SidecarError("invalid_request", '"personaKey" 必须是 "muse" 或 "dot"。', 400);
    }
    if (typeof input.text !== "string") {
      throw new SidecarError("invalid_request", '"text" 必须是字符串。', 400);
    }
    const trimmedText = input.text.trim();
    if (trimmedText.length === 0) {
      throw new SidecarError("invalid_request", "消息内容不能为空。", 400);
    }
    if (input.text.length > MAX_SEND_MESSAGE_CHARS) {
      throw new SidecarError(
        "invalid_request",
        `消息内容不能超过 ${String(MAX_SEND_MESSAGE_CHARS)} 个字符。`,
        400,
      );
    }

    const settings = await this.#configStore.readSettings();

    let finalText = trimmedText;
    if (input.personaKey) {
      const binding = settings.personas[input.personaKey];
      if (
        binding &&
        binding.channelId === channelId &&
        binding.kind === "channel" &&
        binding.autoMention &&
        binding.botUserId
      ) {
        const mentionToken = `<@${binding.botUserId}>`;
        if (!finalText.includes(mentionToken)) {
          finalText = `${mentionToken} ${finalText}`;
        }
      }
    }

    const emptyUsersDir: SlackUsersDirectory = {
      users: [],
      usersById: new Map(),
      usersByBotId: new Map(),
    };

    let posted: SlackPostMessageResult;
    let usersDir: SlackUsersDirectory;
    let identity: SlackAuthIdentity | null;

    if (this.#browserSender) {
      const token = await this.#configStore.readToken();
      const cachedTeamId = this.#authCache?.identity?.teamId ?? undefined;
      [posted, usersDir, identity] = await Promise.all([
        this.#browserSender.sendMessage({
          channelId,
          text: finalText,
          ...(threadTs ? { threadTs } : {}),
          ...(cachedTeamId ? { teamId: cachedTeamId } : {}),
          ...(input.signal ? { signal: input.signal } : {}),
        }),
        token
          ? this.#client
              .listUsers(token, { signal: input.signal })
              .catch((): SlackUsersDirectory => emptyUsersDir)
          : Promise.resolve(emptyUsersDir),
        token ? this.#resolveIdentitySoft(token, input.signal) : Promise.resolve(null),
      ]);
    } else {
      const token = await this.#requireConfiguredToken();
      [posted, usersDir, identity] = await Promise.all([
        this.#client.postMessage(token, {
          channelId,
          text: finalText,
          ...(threadTs ? { threadTs } : {}),
          signal: input.signal,
        }),
        this.#client
          .listUsers(token, { signal: input.signal })
          .catch((): SlackUsersDirectory => emptyUsersDir),
        this.#resolveIdentitySoft(token, input.signal),
      ]);
    }

    await this.#configStore.setLastReadTs(channelId, posted.ts);

    const selfUserId = identity?.userId ?? null;
    if (posted.message) {
      const normalized = normalizeMessage(
        {
          ...posted.message,
          ts: posted.message.ts || posted.ts,
          threadTs: posted.message.threadTs ?? threadTs ?? null,
          userId: posted.message.userId ?? selfUserId,
          text: posted.message.text || finalText,
        },
        usersDir,
        selfUserId,
        input.environmentId,
      );
      return {
        ...normalized,
        mine: true,
      };
    }

    const selfUser = selfUserId ? usersDir.usersById.get(selfUserId) : undefined;
    return {
      ts: posted.ts,
      threadTs: threadTs ?? null,
      userId: selfUserId,
      botId: null,
      senderName: selfUser?.displayName || identity?.userName || selfUserId || "我",
      isBot: false,
      mine: true,
      text: formatSlackMessageText(finalText, usersDir.usersById),
      rawText: finalText,
      createdAt: slackTsToMs(posted.ts),
      editedAt: null,
      replyCount: 0,
      latestReplyTs: null,
      files: [],
    };
  }

  async markRead(
    rawChannelId: string,
    rawTs: string,
    signal?: AbortSignal,
  ): Promise<{ readonly ok: true; readonly channelId: string; readonly ts: string }> {
    const channelId = validateSlackId(rawChannelId, "channelId");
    const ts = validateSlackTs(rawTs, "ts");

    await this.#configStore.setLastReadTs(channelId, ts);

    const token = await this.#configStore.readToken();
    if (token) {
      try {
        await this.#client.markConversation(token, channelId, ts, signal);
      } catch (error) {
        void this.#logger?.debug("slack.mark_remote_ignored", {
          channelId,
          error,
        });
      }
    }

    return { ok: true, channelId, ts };
  }

  async fetchPrivateFile(
    rawFileId: string,
    signal?: AbortSignal,
  ): Promise<{
    readonly bytes: Buffer;
    readonly mimeType: string;
    readonly fileName: string;
    readonly sizeBytes: number;
  }> {
    const fileId = validateSlackId(rawFileId, "fileId");
    const token = await this.#requireConfiguredToken();
    const fileInfo = await this.#client.getFileInfo(token, fileId, signal);

    if (fileInfo.size > SLACK_MAX_FILE_BYTES) {
      throw new SidecarError("file_too_large", "Slack 附件大小超过 15 MiB 上限。", 413);
    }

    const downloadUrl = fileInfo.urlPrivate ?? fileInfo.urlPrivateDownload;
    if (!downloadUrl) {
      throw new SidecarError("slack_file_not_found", "该 Slack 附件没有可用的私密下载地址。", 404);
    }

    const downloaded = await this.#client.downloadPrivateFile(token, downloadUrl, {
      signal,
      maxBytes: SLACK_MAX_FILE_BYTES,
    });

    const rawMime = fileInfo.mimetype || downloaded.contentType || "application/octet-stream";
    const mimeType = rawMime.split(";")[0]?.trim() || "application/octet-stream";

    return {
      bytes: downloaded.bytes,
      mimeType,
      fileName: fileInfo.name,
      sizeBytes: downloaded.bytes.byteLength,
    };
  }

  async saveToLibrary(input: {
    readonly channelId: string;
    readonly threadTs?: string;
    readonly messageTs?: string;
    readonly title?: string;
    readonly folder?: string;
    readonly signal?: AbortSignal;
  }): Promise<SlackSaveToLibraryResult> {
    if (!this.#libraryStorage) {
      throw new SidecarError("service_unavailable", "本地资料库未启用，无法保存 Slack 记录。", 503);
    }
    const channelId = validateSlackId(input.channelId, "channelId");
    const threadTs = input.threadTs ? validateSlackTs(input.threadTs, "threadTs") : undefined;
    const messageTs = input.messageTs ? validateSlackTs(input.messageTs, "messageTs") : undefined;
    if (!threadTs && !messageTs) {
      throw new SidecarError("invalid_request", '请提供 "threadTs" 或 "messageTs"。', 400);
    }

    const targetFolder =
      input.folder !== undefined
        ? validateLibraryRelativePath(input.folder, { allowEmpty: true })
        : DEFAULT_SAVE_FOLDER;

    let channelName: string;
    let messages: readonly SlackMessageItem[];
    let kindLabel: string;

    if (threadTs) {
      const thread = await this.readThreadForMention(channelId, threadTs, {
        maxMessages: 200,
        signal: input.signal,
      });
      channelName = thread.channelName;
      messages = thread.messages;
      kindLabel = "线程对话";
    } else {
      const single = await this.readMessageForMention(channelId, messageTs!, {
        signal: input.signal,
      });
      channelName = single.channelName;
      messages = [single.message];
      kindLabel = "单条消息";
    }

    if (messages.length === 0) {
      throw new SidecarError("not_found", "未找到可保存的 Slack 消息内容。", 404);
    }

    const providedTitle = typeof input.title === "string" ? sanitizeMarkdownTitle(input.title) : "";
    const firstMsg = messages[0]!;
    const snippet = firstMsg.text.replace(/\s+/gu, " ").trim().slice(0, 32);
    const defaultTitle = sanitizeMarkdownTitle(
      snippet ? `Slack · ${channelName} · ${snippet}` : `Slack · ${channelName}`,
    );
    const finalTitle = providedTitle || defaultTitle || `Slack · ${channelId}`;

    const markdown = formatMessagesToMarkdown({
      title: finalTitle,
      channelId,
      channelName,
      kindLabel,
      ...(threadTs ? { threadTs } : {}),
      ...(messageTs ? { messageTs } : {}),
      savedAtMs: this.#now(),
      messages,
    });

    const fileName = safeMarkdownFileName(finalTitle);
    const saved = await this.#libraryStorage.saveTextFile({
      fileName,
      content: markdown,
      folder: targetFolder,
      overwrite: false,
    });

    void this.#libraryEngine?.triggerIndex().catch(() => undefined);

    return {
      ok: true,
      path: saved.file.path,
      title: finalTitle,
    };
  }

  async readThreadForMention(
    rawChannelId: string,
    rawThreadTs: string,
    options: {
      readonly maxMessages?: number;
      readonly channelName?: string;
      readonly signal?: AbortSignal;
    } = {},
  ): Promise<{
    readonly channelId: string;
    readonly channelName: string;
    readonly threadTs: string;
    readonly messages: readonly SlackMessageItem[];
  }> {
    const channelId = validateSlackId(rawChannelId, "channelId");
    const threadTs = validateSlackTs(rawThreadTs, "threadTs");
    const maxMessages = clampLimit(options.maxMessages, 50, 200);
    const token = await this.#requireConfiguredToken();

    const [usersDir, identity, channelName] = await Promise.all([
      this.#client.listUsers(token, { signal: options.signal }),
      this.#resolveIdentitySoft(token, options.signal),
      this.#resolveChannelName(token, channelId, options.channelName, options.signal),
    ]);

    const collected: SlackRawMessage[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;

    for (let pageIndex = 0; pageIndex < 5 && collected.length < maxMessages; pageIndex += 1) {
      const remaining = maxMessages - collected.length;
      const page = await this.#client.getConversationReplies(token, channelId, threadTs, {
        limit: Math.min(remaining, MAX_MESSAGE_LIMIT),
        ...(cursor ? { cursor } : {}),
        signal: options.signal,
      });
      for (const msg of page.messages) {
        if (seen.has(msg.ts)) continue;
        seen.add(msg.ts);
        collected.push(msg);
        if (collected.length >= maxMessages) break;
      }
      if (!page.hasMore || !page.nextCursor) break;
      cursor = page.nextCursor;
    }

    const selfUserId = identity?.userId ?? null;
    const messages = collected
      .map((raw) => normalizeMessage(raw, usersDir, selfUserId))
      .sort((left, right) => compareSlackTs(left.ts, right.ts));

    return {
      channelId,
      channelName,
      threadTs,
      messages,
    };
  }

  async readMessageForMention(
    rawChannelId: string,
    rawMessageTs: string,
    options: {
      readonly threadTs?: string;
      readonly channelName?: string;
      readonly signal?: AbortSignal;
    } = {},
  ): Promise<{
    readonly channelId: string;
    readonly channelName: string;
    readonly message: SlackMessageItem;
  }> {
    const channelId = validateSlackId(rawChannelId, "channelId");
    const messageTs = validateSlackTs(rawMessageTs, "messageTs");
    const threadTs = options.threadTs ? validateSlackTs(options.threadTs, "threadTs") : undefined;
    const token = await this.#requireConfiguredToken();

    const [usersDir, identity, channelName] = await Promise.all([
      this.#client.listUsers(token, { signal: options.signal }),
      this.#resolveIdentitySoft(token, options.signal),
      this.#resolveChannelName(token, channelId, options.channelName, options.signal),
    ]);

    let target: SlackRawMessage | undefined;
    if (threadTs) {
      const replies = await this.#client.getConversationReplies(token, channelId, threadTs, {
        limit: MAX_MESSAGE_LIMIT,
        signal: options.signal,
      });
      target = replies.messages.find((msg) => msg.ts === messageTs);
    }
    if (!target) {
      const history = await this.#client.getConversationHistory(token, channelId, {
        latest: messageTs,
        oldest: messageTs,
        inclusive: true,
        limit: 10,
        signal: options.signal,
      });
      target = history.messages.find((msg) => msg.ts === messageTs);
    }
    if (!target) {
      throw new SidecarError("slack_message_not_found", "未找到指定的 Slack 消息。", 404);
    }

    const selfUserId = identity?.userId ?? null;
    return {
      channelId,
      channelName,
      message: normalizeMessage(target, usersDir, selfUserId),
    };
  }

  async readChannelForMention(
    rawChannelId: string,
    options: {
      readonly limit?: number;
      readonly channelName?: string;
      readonly signal?: AbortSignal;
    } = {},
  ): Promise<{
    readonly channelId: string;
    readonly channelName: string;
    readonly messages: readonly SlackMessageItem[];
  }> {
    const channelId = validateSlackId(rawChannelId, "channelId");
    const limit = clampLimit(options.limit, 20, 50);
    const token = await this.#requireConfiguredToken();

    const [page, usersDir, identity, channelName] = await Promise.all([
      this.#client.getConversationHistory(token, channelId, {
        limit,
        signal: options.signal,
      }),
      this.#client.listUsers(token, { signal: options.signal }),
      this.#resolveIdentitySoft(token, options.signal),
      this.#resolveChannelName(token, channelId, options.channelName, options.signal),
    ]);

    const selfUserId = identity?.userId ?? null;
    const messages = page.messages
      .map((raw) => normalizeMessage(raw, usersDir, selfUserId))
      .sort((left, right) => compareSlackTs(left.ts, right.ts));

    return {
      channelId,
      channelName,
      messages,
    };
  }

  async #requireConfiguredToken(): Promise<string> {
    const token = await this.#configStore.readToken();
    if (!token) {
      throw new SidecarError(
        "slack_not_configured",
        "尚未配置 Slack User OAuth Token，请先完成连接配置。",
        400,
      );
    }
    return token;
  }

  async #resolveIdentitySoft(
    token: string,
    signal?: AbortSignal,
  ): Promise<SlackAuthIdentity | null> {
    const hash = tokenHash(token);
    if (
      this.#authCache !== null &&
      this.#authCache.tokenHash === hash &&
      this.#now() - this.#authCache.checkedAt < this.#authCacheTtlMs
    ) {
      return this.#authCache.identity;
    }
    try {
      const identity = await this.#client.authTest(token, signal);
      this.#authCache = {
        tokenHash: hash,
        checkedAt: this.#now(),
        ok: true,
        identity,
        error: null,
      };
      return identity;
    } catch {
      return null;
    }
  }

  async #resolveChannelName(
    token: string,
    channelId: string,
    hint: string | undefined,
    signal?: AbortSignal,
  ): Promise<string> {
    if (hint && hint.trim().length > 0) {
      return hint.trim();
    }
    const cached = this.#channelNameCache.get(channelId);
    if (cached) return cached;

    const settings = await this.#configStore.readSettings();
    if (settings.personas.muse?.channelId === channelId) {
      return settings.personas.muse.channelName;
    }
    if (settings.personas.dot?.channelId === channelId) {
      return settings.personas.dot.channelName;
    }

    try {
      const info = await this.#client.getConversationInfo(token, channelId, signal);
      if (info) {
        if (info.isIm && info.peerUserId) {
          const usersDir = await this.#client.listUsers(token, { signal }).catch(() => null);
          const peer = usersDir?.usersById.get(info.peerUserId);
          const resolved = peer?.displayName || peer?.realName || info.name || channelId;
          this.#channelNameCache.set(channelId, resolved);
          return resolved;
        }
        this.#channelNameCache.set(channelId, info.name);
        return info.name;
      }
    } catch {
      // Fall back to channelId when conversations.info is unavailable.
    }
    return channelId;
  }
}
