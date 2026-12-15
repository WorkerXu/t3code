import { SidecarError } from "../errors.ts";
import {
  MENTION_MAX_ITEM_CHARS,
  encodeMentionItem,
  truncateMentionText,
  type MentionInput,
} from "../shared/mentions.ts";
import { isRecord } from "../util.ts";
import { validateSlackId, validateSlackTs } from "./configStore.ts";
import { type SlackReadOnlyReader, formatSlackTimestampUtc8 } from "./service.ts";
import type { ExpandedSlackMentionBlock, SlackMentionPayload, SlackMessageItem } from "./types.ts";

export const SLACK_MENTION_PREFIX = "sl";
export const SLACK_MENTION_MAX_ITEM_ID_LENGTH = 1_024;
export const SLACK_MENTION_DEFAULT_CHANNEL_LIMIT = 20;
export const SLACK_MENTION_MAX_CHANNEL_LIMIT = 50;
export const SLACK_MENTION_MAX_THREAD_MESSAGES = 50;

function sanitizeOptionalHeaderText(raw: unknown, maxLength: number): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, maxLength);
  return cleaned.length > 0 ? cleaned : undefined;
}

export function encodeSlackMentionItemId(payload: SlackMentionPayload): string {
  if (payload.kind === "thread") {
    return encodeMentionItem(SLACK_MENTION_PREFIX, {
      kind: "thread",
      channelId: payload.channelId,
      threadTs: payload.threadTs,
      ...(payload.channelName ? { channelName: payload.channelName } : {}),
      ...(payload.title ? { title: payload.title } : {}),
    });
  }
  if (payload.kind === "message") {
    return encodeMentionItem(SLACK_MENTION_PREFIX, {
      kind: "message",
      channelId: payload.channelId,
      messageTs: payload.messageTs,
      ...(payload.threadTs ? { threadTs: payload.threadTs } : {}),
      ...(payload.channelName ? { channelName: payload.channelName } : {}),
      ...(payload.title ? { title: payload.title } : {}),
    });
  }
  return encodeMentionItem(SLACK_MENTION_PREFIX, {
    kind: "channel",
    channelId: payload.channelId,
    ...(payload.channelName ? { channelName: payload.channelName } : {}),
    ...(typeof payload.limit === "number" ? { limit: payload.limit } : {}),
    ...(payload.title ? { title: payload.title } : {}),
  });
}

export function decodeSlackMentionItemId(itemId: string): SlackMentionPayload {
  if (
    typeof itemId !== "string" ||
    itemId.length === 0 ||
    itemId.length > SLACK_MENTION_MAX_ITEM_ID_LENGTH ||
    !itemId.startsWith(`${SLACK_MENTION_PREFIX}:`)
  ) {
    throw new SidecarError("invalid_mention_item", "无效的 Slack 引用标识。", 400);
  }
  const encoded = itemId.slice(SLACK_MENTION_PREFIX.length + 1);
  if (!/^[A-Za-z0-9_-]+$/u.test(encoded)) {
    throw new SidecarError("invalid_mention_item", "Slack 引用编码格式无效。", 400);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
  } catch {
    throw new SidecarError("invalid_mention_item", "Slack 引用内容解析失败。", 400);
  }
  if (!isRecord(parsed)) {
    throw new SidecarError("invalid_mention_item", "Slack 引用数据结构无效。", 400);
  }

  const kind = parsed.kind;
  let channelId: string;
  try {
    channelId = validateSlackId(parsed.channelId, "channelId");
  } catch {
    throw new SidecarError("invalid_mention_item", "Slack 引用缺少有效的频道标识。", 400);
  }
  const channelName = sanitizeOptionalHeaderText(parsed.channelName, 120);
  const title = sanitizeOptionalHeaderText(parsed.title, 160);

  if (kind === "thread") {
    let threadTs: string;
    try {
      threadTs = validateSlackTs(parsed.threadTs ?? parsed.ts, "threadTs");
    } catch {
      throw new SidecarError("invalid_mention_item", "Slack 线程引用缺少有效的时间戳。", 400);
    }
    return {
      kind: "thread",
      channelId,
      threadTs,
      ...(channelName ? { channelName } : {}),
      ...(title ? { title } : {}),
    };
  }

  if (kind === "message") {
    let messageTs: string;
    try {
      messageTs = validateSlackTs(parsed.messageTs ?? parsed.ts, "messageTs");
    } catch {
      throw new SidecarError("invalid_mention_item", "Slack 消息引用缺少有效的时间戳。", 400);
    }
    let threadTs: string | undefined;
    if (parsed.threadTs !== undefined && parsed.threadTs !== null) {
      try {
        threadTs = validateSlackTs(parsed.threadTs, "threadTs");
      } catch {
        throw new SidecarError("invalid_mention_item", "Slack 消息引用的线程时间戳无效。", 400);
      }
    }
    return {
      kind: "message",
      channelId,
      messageTs,
      ...(threadTs ? { threadTs } : {}),
      ...(channelName ? { channelName } : {}),
      ...(title ? { title } : {}),
    };
  }

  if (kind === "channel") {
    let limit: number | undefined;
    if (parsed.limit !== undefined && parsed.limit !== null) {
      if (
        typeof parsed.limit !== "number" ||
        !Number.isInteger(parsed.limit) ||
        parsed.limit < 1 ||
        parsed.limit > SLACK_MENTION_MAX_CHANNEL_LIMIT
      ) {
        throw new SidecarError("invalid_mention_item", "Slack 频道引用的消息条数限制无效。", 400);
      }
      limit = parsed.limit;
    }
    return {
      kind: "channel",
      channelId,
      ...(channelName ? { channelName } : {}),
      ...(limit !== undefined ? { limit } : {}),
      ...(title ? { title } : {}),
    };
  }

  throw new SidecarError("invalid_mention_item", "不支持的 Slack 引用类型。", 400);
}

function safeSlackAttachmentSlug(input: string): string {
  const cleaned = input
    .toLowerCase()
    .replace(/[^a-z0-9._\u4e00-\u9fff-]+/gu, "-")
    .replace(/-+/gu, "-")
    .replace(/^[-.]+|[-.]+$/gu, "")
    .slice(0, 64);
  return cleaned || "context";
}

function renderMessageMarkdown(msg: SlackMessageItem): string {
  const botTag = msg.isBot ? " [Bot]" : "";
  const header = `### ${msg.senderName}${botTag} · ${formatSlackTimestampUtc8(msg.createdAt)}`;
  const body = msg.text.trim() || (msg.files.length > 0 ? "（仅包含附件）" : "（空消息）");
  if (msg.files.length === 0) {
    return `${header}\n\n${body}`;
  }
  const filesList = msg.files.map((file) => `- ${file.name} (${file.mimeType})`).join("\n");
  return `${header}\n\n${body}\n\n附件：\n${filesList}`;
}

function formatMentionMarkdown(input: {
  readonly heading: string;
  readonly channelId: string;
  readonly channelName: string;
  readonly extraMeta: readonly string[];
  readonly messages: readonly SlackMessageItem[];
}): string {
  const headerLines = [
    `# ${input.heading}`,
    `- 频道：${input.channelName} (${input.channelId})`,
    ...input.extraMeta,
    `- 消息数：${String(input.messages.length)}`,
  ];
  const body =
    input.messages.length > 0
      ? input.messages.map((msg) => renderMessageMarkdown(msg)).join("\n\n")
      : "（暂无消息记录）";
  const fullText = `${headerLines.join("\n")}\n\n${body}`;
  return truncateMentionText(fullText, MENTION_MAX_ITEM_CHARS, "\n…（Slack 上下文已截断）");
}

export class SlackMentionService {
  /** Narrow read-only reader so mention expansion can never perform write operations. */
  readonly #reader: SlackReadOnlyReader;

  constructor(options: { readonly reader: SlackReadOnlyReader }) {
    this.#reader = options.reader;
  }

  async expandMentions(
    mentions: readonly MentionInput[],
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<readonly ExpandedSlackMentionBlock[]> {
    const blocks: ExpandedSlackMentionBlock[] = [];
    for (const mention of mentions) {
      if (options.signal?.aborted) {
        throw new SidecarError("cancelled", "Slack 引用展开已取消。", 400);
      }
      const payload = decodeSlackMentionItemId(mention.itemId);

      if (payload.kind === "thread") {
        const thread = await this.#reader.readThreadForMention(
          payload.channelId,
          payload.threadTs,
          {
            maxMessages: SLACK_MENTION_MAX_THREAD_MESSAGES,
            ...(payload.channelName ? { channelName: payload.channelName } : {}),
            signal: options.signal,
          },
        );
        const title = payload.title || mention.label || `Slack 线程 · ${thread.channelName}`;
        const text = formatMentionMarkdown({
          heading: title,
          channelId: thread.channelId,
          channelName: thread.channelName,
          extraMeta: [`- 类型：只读线程引用`, `- 线程时间戳：${thread.threadTs}`],
          messages: thread.messages,
        });
        blocks.push({
          sourceId: "slack",
          delivery: "attachment",
          filename: `slack-${safeSlackAttachmentSlug(`${thread.channelName}-thread-${thread.threadTs}`)}.md`,
          title,
          text,
        });
        continue;
      }

      if (payload.kind === "message") {
        const single = await this.#reader.readMessageForMention(
          payload.channelId,
          payload.messageTs,
          {
            ...(payload.threadTs ? { threadTs: payload.threadTs } : {}),
            ...(payload.channelName ? { channelName: payload.channelName } : {}),
            signal: options.signal,
          },
        );
        const title = payload.title || mention.label || `Slack 消息 · ${single.channelName}`;
        const text = formatMentionMarkdown({
          heading: title,
          channelId: single.channelId,
          channelName: single.channelName,
          extraMeta: [
            `- 类型：只读消息引用`,
            `- 消息时间戳：${single.message.ts}`,
            ...(single.message.threadTs ? [`- 所属线程：${single.message.threadTs}`] : []),
          ],
          messages: [single.message],
        });
        blocks.push({
          sourceId: "slack",
          delivery: "attachment",
          filename: `slack-${safeSlackAttachmentSlug(`${single.channelName}-msg-${single.message.ts}`)}.md`,
          title,
          text,
        });
        continue;
      }

      const limit = payload.limit ?? SLACK_MENTION_DEFAULT_CHANNEL_LIMIT;
      const channel = await this.#reader.readChannelForMention(payload.channelId, {
        limit,
        ...(payload.channelName ? { channelName: payload.channelName } : {}),
        signal: options.signal,
      });
      const title = payload.title || mention.label || `Slack 频道 · ${channel.channelName}`;
      const text = formatMentionMarkdown({
        heading: title,
        channelId: channel.channelId,
        channelName: channel.channelName,
        extraMeta: [`- 类型：只读频道近期记录（最近 ${String(limit)} 条）`],
        messages: channel.messages,
      });
      blocks.push({
        sourceId: "slack",
        delivery: "attachment",
        filename: `slack-${safeSlackAttachmentSlug(`${channel.channelName}-channel`)}.md`,
        title,
        text,
      });
    }
    return blocks;
  }
}
