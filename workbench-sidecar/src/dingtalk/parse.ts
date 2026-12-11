import { formatDingTalkCardSummary, parseDingTalkCard } from "./cardSummary.ts";
import type {
  DingTalkConversation,
  DingTalkMember,
  DingTalkMessage,
  DingTalkMessageCard,
  DingTalkMessageResource,
  DwsEventRecord,
} from "./types.ts";

const SHANGHAI_OFFSET_MS = 8 * 60 * 60_000;

export function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function count(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function flag(value: unknown): boolean {
  return value === 1 || value === true;
}

export function parseDwsTime(value: unknown): number | null {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return value;
  if (typeof value !== "string" || !value.trim()) return null;
  const raw = value.trim();
  if (/^\d{13}$/u.test(raw)) return Number(raw);
  const iso = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/u.exec(raw);
  if (iso) {
    const [, year, month, day, hour, minute, second] = iso;
    return (
      Date.UTC(
        Number(year),
        Number(month) - 1,
        Number(day),
        Number(hour),
        Number(minute),
        Number(second),
      ) - SHANGHAI_OFFSET_MS
    );
  }
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

const IMAGE_CONTENT_PATTERN = /<imageContent>[\s\S]*?<\/imageContent>/giu;
const MARKDOWN_MEDIA_IMAGE_PATTERN =
  /!\[[^\]\n]*\]\(\s*(?:(?:mediaId|fileId)\s*[=:]\s*[^)\n]+|@l[A-Za-z0-9_-]{8,})\s*\)/giu;
const MEDIA_MARKER_PATTERN =
  /\[(?:图片消息|语音消息|视频消息|表情|链接|卡片消息|合并转发|文件)\]\s*(?:\([^)\n]*\)|fileId:\s*\S+)?/giu;
const MEDIA_ID_PATTERN = /(?:mediaId|fileId)\s*[=:]\s*[^\s,，;；)）\]】]+/giu;
const HTML_TAG_PATTERN = /<\/?[a-zA-Z][^>]*>/gu;
const LEADING_CARD_MARKER = /^\s*(?:\[卡片\]|\[卡片消息\])\s*/u;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function decodeEntities(value: string): string {
  return value
    .replace(/&nbsp;/giu, " ")
    .replace(/&lt;/giu, "<")
    .replace(/&gt;/giu, ">")
    .replace(/&quot;/giu, '"')
    .replace(/&#39;/giu, "'")
    .replace(/&amp;/giu, "&");
}

export function sanitizeDingTalkText(value: string): string {
  return decodeEntities(
    value
      .replace(IMAGE_CONTENT_PATTERN, "\n")
      .replace(MARKDOWN_MEDIA_IMAGE_PATTERN, "")
      .replace(MEDIA_MARKER_PATTERN, "")
      .replace(MEDIA_ID_PATTERN, "")
      .replace(/注意：如需下载使用\s*dws chat message download-media\s*命令下载/gu, "")
      .replace(/图片内容[:：]/gu, "")
      .replace(HTML_TAG_PATTERN, "")
      .replace(/\r\n?/gu, "\n"),
  )
    .replace(LEADING_CARD_MARKER, "")
    .replace(/[ \t]+\n/gu, "\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
}

function looksLikeMarkdown(value: string): boolean {
  return (
    /(^|\n)\s{0,3}(#{1,6}\s|>\s?|[-*]\s|\d+\.\s|---|___)/u.test(value) ||
    /\*\*[^*\n]+\*\*/u.test(value) ||
    /\[[^\]\n]+\]\([^)\n]+\)/u.test(value)
  );
}

function plainTitle(value: string): string {
  return value
    .replace(/^[#>\s]+/u, "")
    .replace(/\*\*(.+?)\*\*/gu, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/gu, "$1")
    .trim()
    .slice(0, 160);
}

export interface ParsedMessageBody {
  text: string;
  cardTitle: string | null;
  format: "text" | "markdown";
}

export interface ParsedDingTalkMessageContent extends ParsedMessageBody {
  card: DingTalkMessageCard | null;
  unsupported: boolean;
}

function cardLabel(card: DingTalkMessageCard): string {
  return (
    card.label?.trim() ||
    (card.kind === "link" ? "链接" : card.kind === "chain" ? "群接龙" : "卡片")
  );
}

export function parseMessageBody(raw: string): ParsedMessageBody {
  const clean = sanitizeDingTalkText(raw);
  if (!clean) return { text: "", cardTitle: null, format: "text" };
  const cardish =
    /<imageContent>/iu.test(raw) || /^\s*(?:\[卡片|【)/u.test(raw) || /^\s*【/u.test(clean);
  if (!looksLikeMarkdown(clean)) {
    return { text: clean, cardTitle: null, format: "text" };
  }
  const lines = clean.split("\n");
  const first = lines[0]?.trim() ?? "";
  const title = cardish && first && !/^[-*>#\d]|\[[^\]]+\]\(/u.test(first) ? plainTitle(first) : "";
  const body = title ? lines.slice(1).join("\n").trimStart() : clean;
  if (title && body) {
    return { text: body, cardTitle: title, format: "markdown" };
  }
  return { text: clean, cardTitle: null, format: "markdown" };
}

export function parseDingTalkMessageContent(
  raw: string,
  resources?: readonly DingTalkMessageResource[],
): ParsedDingTalkMessageContent {
  const hasResources = Boolean(resources && resources.length > 0);
  const parsedCard = parseDingTalkCard(raw);
  if (parsedCard) {
    const label = cardLabel(parsedCard);
    return {
      text: "",
      cardTitle: `[${label}] ${parsedCard.title}`,
      card: parsedCard,
      format: "text",
      unsupported: parsedCard.kind === "unsupported" && !hasResources,
    };
  }

  let cleanedRaw = raw;
  if (resources && resources.length > 0) {
    for (const resource of resources) {
      if (resource.kind !== "image" || !resource.resourceId) continue;
      const escapedId = escapeRegExp(resource.resourceId);
      cleanedRaw = cleanedRaw.replace(
        new RegExp(`!\\[[^\\]\\n]*\\]\\(\\s*(?:mediaId\\s*[=:]\\s*)?${escapedId}\\s*\\)`, "giu"),
        "",
      );
    }
  }

  let body = parseMessageBody(cleanedRaw);
  if (!body.text && LEADING_CARD_MARKER.test(raw) && !hasResources) {
    const unsupportedCard: DingTalkMessageCard = {
      kind: "unsupported",
      label: "卡片",
      title: "在钉钉中查看",
    };
    return {
      text: "",
      cardTitle: "[卡片] 在钉钉中查看",
      card: unsupportedCard,
      format: "text",
      unsupported: true,
    };
  }

  if (resources?.some(({ kind }) => kind === "file")) {
    const names = new Set(resources.flatMap(({ name }) => (name ? [name] : [])));
    if (names.has(body.text.trim())) {
      body = { text: "", cardTitle: null, format: "text" };
    }
  }

  return {
    text: body.text,
    cardTitle: body.cardTitle,
    card: null,
    format: body.format,
    unsupported: body.text.length === 0 && !hasResources,
  };
}

function parseQuoted(value: unknown): DingTalkMessage["quotedMessage"] | undefined {
  if (!record(value)) return undefined;
  const senderName = text(value.sender) || "未知成员";
  const rawBody = text(value.content) || text(value.text);
  const parsedCard = parseDingTalkCard(rawBody);
  let body = "";
  if (parsedCard) {
    body =
      parsedCard.kind === "unsupported"
        ? "[卡片] 在钉钉中查看"
        : formatDingTalkCardSummary({
            label: cardLabel(parsedCard),
            title: parsedCard.title,
            description: parsedCard.description ?? "",
          });
  } else {
    body = sanitizeDingTalkText(rawBody);
    if (!body && LEADING_CARD_MARKER.test(rawBody)) {
      body = "[卡片] 在钉钉中查看";
    }
  }
  const messageId = text(value.openMessageId) || text(value.messageId);
  const createdAt = parseDwsTime(value.createTime);
  if (!body && !messageId) return undefined;
  return {
    senderName,
    text: body,
    ...(messageId ? { messageId } : {}),
    ...(createdAt !== null ? { createdAt } : {}),
  };
}

function parseReactions(row: Record<string, unknown>): DingTalkMessage["reactions"] {
  const parsed: { emoji: string; count: number }[] = [];
  const seen = new Set<string>();
  const reactions = record(row.reactions) ? row.reactions : null;
  const counts = reactions && Array.isArray(reactions.counts) ? reactions.counts : [];
  for (const item of counts) {
    if (!record(item)) continue;
    const emoji = text(item.emoji);
    const amount = Math.floor(count(item.count) ?? 0);
    if (!emoji || amount <= 0 || seen.has(emoji)) continue;
    seen.add(emoji);
    parsed.push({ emoji, count: amount });
  }
  if (parsed.length === 0 && Array.isArray(row.emotionReplyList)) {
    const grouped = new Map<string, number>();
    for (const item of row.emotionReplyList) {
      if (!record(item)) continue;
      const emoji = text(item.emoji);
      if (!emoji) continue;
      const users = Array.isArray(item.replyUsers) ? item.replyUsers.length : 0;
      grouped.set(emoji, (grouped.get(emoji) ?? 0) + Math.max(1, users));
    }
    for (const [emoji, amount] of grouped) parsed.push({ emoji, count: amount });
  }
  return parsed.length > 0 ? parsed : undefined;
}

function parseResources(row: Record<string, unknown>, raw: string): DingTalkMessage["resources"] {
  const refs = (Array.isArray(row.resourceRefs) ? row.resourceRefs : []).filter(record);
  const hasImageMarker = /\[图片消息\]|!\[[^\]\n]*\]\([^)\n]+\)/u.test(raw);
  const hasTypedImage = refs.some((ref) => text(ref.contentType).toLowerCase() === "image");
  const resources: NonNullable<DingTalkMessage["resources"]> = [];
  const seen = new Set<string>();
  for (const ref of refs) {
    const resourceId = text(ref.resourceId);
    const contentType = text(ref.contentType).toLowerCase();
    const type = text(ref.type) || text(ref.resourceIdType);
    const resourceIdType = text(ref.resourceIdType) || type;
    if (!resourceId || !resourceIdType || seen.has(resourceId)) continue;
    const file = contentType === "file" || resourceIdType === "fileId" || type === "fileId";
    const image =
      !file &&
      (contentType === "image" || (type === "mediaId" && hasImageMarker && !hasTypedImage));
    if (!file && !image) continue;
    seen.add(resourceId);
    const name = text(ref.name);
    const sizeBytes = count(ref.sizeBytes) ?? count(ref.size) ?? count(ref.fileSize);
    resources.push({
      kind: file ? "file" : "image",
      ...(name ? { name } : {}),
      ...(sizeBytes !== null ? { sizeBytes } : {}),
      resourceId,
      resourceIdType,
    });
  }
  const inlineImageRe =
    /!\[([^\]\n]*)\]\(\s*(?:mediaId\s*[=:]\s*([^)\s]+)|(@l[A-Za-z0-9_-]{8,}))\s*\)/giu;
  for (const match of raw.matchAll(inlineImageRe)) {
    const alt = (match[1] ?? "").trim();
    const resourceId = (match[2] ?? match[3] ?? "").trim();
    if (!resourceId || seen.has(resourceId)) continue;
    seen.add(resourceId);
    resources.push({
      kind: "image",
      ...(alt && alt !== "图片" ? { name: alt } : {}),
      resourceId,
      resourceIdType: "mediaId",
    });
  }
  return resources.length > 0 ? resources : undefined;
}

type SelfIdentity = string | readonly string[] | null;

function messageFromRow(
  row: Record<string, unknown>,
  selfId: SelfIdentity,
): DingTalkMessage | null {
  const messageId = text(row.messageId) || text(row.openMessageId);
  const conversationId = text(row.conversationId) || text(row.openConversationId);
  if (!messageId || !conversationId) return null;
  const raw = text(row.text) || text(row.content);
  const resources = parseResources(row, raw);
  const content = parseDingTalkMessageContent(raw, resources);
  const senderId = text(row.senderId) || text(row.senderOpenDingTalkId);
  const quotedMessage = parseQuoted(row.quotedMessage);
  const reactions = parseReactions(row);
  return {
    messageId,
    conversationId,
    senderName: text(row.sender) || "未知成员",
    ...(senderId ? { senderId } : {}),
    createdAt: parseDwsTime(row.createTime) ?? parseDwsTime(row.time) ?? 0,
    text: content.text,
    unsupported: content.unsupported,
    mine: (typeof selfId === "string" ? [selfId] : (selfId ?? [])).some((id) =>
      [senderId, text(row.senderUserId), text(row.senderOpenDingTalkId)].includes(id),
    ),
    ...(quotedMessage ? { quotedMessage } : {}),
    ...(reactions ? { reactions } : {}),
    ...(resources ? { resources } : {}),
    ...(row.sendType === "bot" ? { bot: true } : {}),
    ...(content.cardTitle ? { cardTitle: content.cardTitle } : {}),
    ...(content.card ? { card: content.card } : {}),
    ...(content.format === "markdown" ? { format: "markdown" as const } : {}),
  };
}

export function parseMessages(value: unknown, selfId: SelfIdentity): DingTalkMessage[] {
  if (!record(value)) return [];
  const rows = Array.isArray(value.messages) ? value.messages : [];
  const messages = rows
    .filter(record)
    .map((row) => messageFromRow(row, selfId))
    .filter((message): message is DingTalkMessage => message !== null)
    .sort((left, right) => right.createdAt - left.createdAt);
  return [...new Map(messages.map((message) => [message.messageId, message])).values()];
}

export interface MessagesPage {
  messages: DingTalkMessage[];
  hasMore: boolean;
  nextCursor: number | null;
}

export function parseMessagesPage(value: unknown, selfId: SelfIdentity): MessagesPage {
  const messages = parseMessages(value, selfId);
  if (!record(value)) return { messages, hasMore: false, nextCursor: null };
  const nextPage = record(value.nextPage) ? value.nextPage : null;
  return {
    messages,
    hasMore: value.hasMore === true,
    nextCursor: count(nextPage?.nextCursor),
  };
}

export function parseUnreadConversations(value: unknown): DingTalkConversation[] {
  const root = record(value) ? value : null;
  const result = root && record(root.result) ? root.result : null;
  const rows = result && Array.isArray(result.conversations) ? result.conversations : [];
  const conversations: DingTalkConversation[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (!record(row)) continue;
    const conversationId = text(row.openConversationId);
    if (!conversationId || seen.has(conversationId)) continue;
    seen.add(conversationId);
    conversations.push({
      conversationId,
      title: text(row.title),
      singleChat: row.singleChat === true,
      unreadCount: Math.max(0, Math.floor(count(row.unreadPoint) ?? 0)),
      lastMessageAt: parseDwsTime(row.lastMsgCreateAt),
      muted: flag(row.notificationOff),
    });
  }
  return conversations;
}

export function parseGroupSearch(value: unknown): DingTalkConversation[] {
  const root = record(value) ? value : null;
  const result = root && record(root.result) ? root.result : null;
  const rows = result && Array.isArray(result.groups) ? result.groups : [];
  const conversations: DingTalkConversation[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (!record(row)) continue;
    const conversationId = text(row.openConversationId);
    if (!conversationId || seen.has(conversationId)) continue;
    seen.add(conversationId);
    conversations.push({
      conversationId,
      title: text(row.title),
      singleChat: false,
      unreadCount: 0,
      lastMessageAt: parseDwsTime(row.createAt),
      muted: false,
      groupType: text(row.groupType) || null,
      memberCount: count(row.memberCount),
    });
  }
  return conversations;
}

export interface DingTalkPerson {
  name: string;
  userId: string;
  openDingTalkId: string;
}

export function parsePersonSearch(value: unknown): DingTalkPerson[] {
  const root = record(value) ? value : null;
  const rows = root && Array.isArray(root.result) ? root.result : [];
  const people: DingTalkPerson[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (!record(row)) continue;
    const openDingTalkId = text(row.openDingTalkId);
    const name = text(row.name) || text(row.nick);
    if (!openDingTalkId || !name || seen.has(openDingTalkId)) continue;
    seen.add(openDingTalkId);
    people.push({ name, userId: text(row.userId), openDingTalkId });
  }
  return people;
}

export function parseMembers(value: unknown): DingTalkMember[] {
  const root = record(value) ? value : null;
  const rows = root && Array.isArray(root.users) ? root.users : [];
  const members: DingTalkMember[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (!record(row)) continue;
    const openDingTalkId = text(row.openDingtalkId) || text(row.openDingTalkId);
    const name =
      text(row.memberEmpName) || text(row.name) || text(row.memberNick) || text(row.nick);
    if (!openDingTalkId || !name || seen.has(openDingTalkId)) continue;
    seen.add(openDingTalkId);
    members.push({ openDingTalkId, name });
  }
  return members;
}

export function parseGroupDirectory(
  value: unknown,
): Map<string, { title: string; groupType: string | null; memberCount: number | null }> {
  const root = record(value) ? value : null;
  const result = root && record(root.result) ? root.result : null;
  const rows = result && Array.isArray(result.groups) ? result.groups : [];
  const directory = new Map<
    string,
    { title: string; groupType: string | null; memberCount: number | null }
  >();
  for (const row of rows) {
    if (!record(row)) continue;
    const conversationId = text(row.openConversationId);
    if (!conversationId) continue;
    directory.set(conversationId, {
      title: text(row.title),
      groupType: text(row.groupType) || null,
      memberCount: count(row.memberCount),
    });
  }
  return directory;
}

export function parseAtMeHits(
  value: unknown,
): { conversationId: string; createdAt: number | null }[] {
  const root = record(value) ? value : null;
  const rows = root && Array.isArray(root.items) ? root.items : [];
  const hits: { conversationId: string; createdAt: number | null }[] = [];
  for (const row of rows) {
    if (!record(row)) continue;
    const conversationId = text(row.conversationId);
    if (!conversationId) continue;
    hits.push({ conversationId, createdAt: parseDwsTime(row.time) });
  }
  return hits;
}

export function parseConversationInfo(value: unknown): DingTalkConversation | null {
  if (!record(value)) return null;
  const result = record(value.result) ? value.result : null;
  const info = result && record(result.conversationInfo) ? result.conversationInfo : null;
  const conversationId = text(info?.openConversationId);
  if (!info || !conversationId) return null;
  return {
    conversationId,
    title: text(info.title),
    singleChat: info.singleChat === true,
    unreadCount: 0,
    lastMessageAt: null,
    muted: false,
    memberCount: count(info.memberCount),
    groupType: text(info.groupType) || null,
  };
}

export function parseRecentSentConversations(value: unknown): DingTalkConversation[] {
  const root = record(value) ? value : null;
  const result = root && record(root.result) ? root.result : null;
  const groups =
    result && Array.isArray(result.conversationMessagesList) ? result.conversationMessagesList : [];
  const conversations: DingTalkConversation[] = [];
  const seen = new Set<string>();
  for (const group of groups) {
    if (!record(group)) continue;
    const rawMessages = Array.isArray(group.messages) ? group.messages.filter(record) : [];
    const firstMsg = rawMessages[0] ?? null;
    const conversationId =
      text(group.openConversationId) ||
      text(firstMsg?.openConversationId) ||
      text(firstMsg?.conversationId);
    if (!conversationId || seen.has(conversationId)) continue;
    seen.add(conversationId);
    let lastSentAt: number | null = null;
    for (const msg of rawMessages) {
      const createdAt = parseDwsTime(msg.createTime) ?? parseDwsTime(msg.time);
      if (createdAt !== null && (lastSentAt === null || createdAt > lastSentAt)) {
        lastSentAt = createdAt;
      }
    }
    const title = text(group.title) || text(firstMsg?.conversationTitle);
    const singleChat = group.singleChat === true || firstMsg?.singleChat === true;
    conversations.push({
      conversationId,
      title,
      singleChat,
      unreadCount: 0,
      lastMessageAt: lastSentAt,
      lastSentAt,
      muted: false,
    });
  }
  return conversations.sort((left, right) => (right.lastSentAt ?? 0) - (left.lastSentAt ?? 0));
}

export function parseTopConversations(value: unknown): DingTalkConversation[] {
  const root = record(value) ? value : null;
  const rows = root && Array.isArray(root.conversations) ? root.conversations : [];
  const conversations: DingTalkConversation[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (!record(row)) continue;
    const detail = record(row.detail) ? row.detail : null;
    const conversationId = text(row.openConversationId) || text(detail?.openConversationId);
    if (!conversationId || seen.has(conversationId)) continue;
    seen.add(conversationId);
    const title = text(row.conversationName) || text(detail?.title) || text(row.title);
    const singleChat =
      row.singleChat === true ||
      detail?.singleChat === true ||
      text(row.conversationType) === "direct";
    const memberCount = count(detail?.memberCount) ?? count(row.memberCount);
    const groupType = text(detail?.groupType) || text(row.groupType) || null;
    conversations.push({
      conversationId,
      title,
      singleChat,
      unreadCount: Math.max(0, Math.floor(count(row.unreadPoint) ?? 0)),
      lastMessageAt: parseDwsTime(row.lastMsgCreateAt),
      muted: flag(row.notificationOff),
      pinned: true,
      ...(groupType ? { groupType } : {}),
      ...(memberCount !== null ? { memberCount } : {}),
    });
  }
  return conversations;
}

export function parseGroupUserSettings(
  value: unknown,
): Map<string, { muted: boolean; pinned: boolean }> {
  const root = record(value) ? value : null;
  const result = root && record(root.result) ? root.result : null;
  const rows = result && Array.isArray(result.settings) ? result.settings : [];
  const settings = new Map<string, { muted: boolean; pinned: boolean }>();
  for (const row of rows) {
    if (!record(row)) continue;
    if (row.success === false) continue;
    const conversationId = text(row.openConversationId);
    if (!conversationId) continue;
    settings.set(conversationId, {
      muted: flag(row.notificationOff),
      pinned: flag(row.top),
    });
  }
  return settings;
}

export function parseDwsEventLine(line: string): DwsEventRecord | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return null;
  let value: unknown;
  try {
    value = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!record(value)) return null;
  let data: unknown = value.data;
  if (typeof data === "string") {
    try {
      data = JSON.parse(data);
    } catch {
      return null;
    }
  }
  const payload = record(value.payload) ? value.payload : record(data) ? data : value;
  const messageId = text(payload.message_id) || text(payload.messageId);
  const conversationId = text(payload.conversation_id) || text(payload.conversationId);
  if (!messageId || !conversationId) return null;
  const senderId = text(payload.sender_open_dingtalk_id) || text(payload.senderId);
  const eventTime = parseDwsTime(payload.create_time) ?? parseDwsTime(payload.event_time);
  const body = text(payload.content) || text(payload.text);
  const eventType = text(payload.type) || text(value.event_type) || text(value.type);
  if (!eventType.startsWith("user_im_message_receive_")) return null;
  return {
    messageId,
    conversationId,
    senderName: text(payload.sender) || "未知成员",
    ...(senderId ? { senderId } : {}),
    text: body,
    createdAt: eventTime ?? parseDwsTime(payload.timestamp) ?? 0,
    kind: eventType.includes("o2o") ? "direct" : "group",
    ...(text(payload.sender_user_id) ? { senderUserId: text(payload.sender_user_id) } : {}),
    ...(text(payload.conversation_title)
      ? { conversationTitle: text(payload.conversation_title) }
      : {}),
    ...(payload.sendType === "bot" || payload.sender_type === "bot" ? { bot: true } : {}),
    ...(payload.mine === true ? { mine: true } : {}),
    atMe: payload.at_me === true,
    atAll: /@所有人|<@all>/iu.test(body),
  };
}

function plainSnippet(value: string): string {
  return value
    .replace(/^\s*(?:#{1,6}|>|[-*]|\d+\.)\s?/gmu, "")
    .replace(/\*\*([^*\n]+)\*\*/gu, "$1")
    .replace(/\[([^\]\n]+)\]\([^)\n]+\)/gu, "$1")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, 120);
}

export function dingtalkMessageSummary(message: DingTalkMessage): string {
  if (message.resources?.some(({ kind }) => kind === "image")) return "[图片]";
  const file = message.resources?.find(({ kind }) => kind === "file");
  if (file) return file.name ? `[文件] ${file.name}` : "[文件]";
  if (message.card) {
    if (message.card.kind === "unsupported") return "[卡片] 在钉钉中查看";
    return `[${cardLabel(message.card)}] ${message.card.title}`;
  }
  if (message.cardTitle) return message.cardTitle;
  if (message.text.trim()) return plainSnippet(message.text);
  if (message.unsupported) return "[非文本消息]";
  return "";
}

export function previewOfMessage(message: DingTalkMessage): string {
  const summary = dingtalkMessageSummary(message);
  return `${message.mine ? "我" : message.senderName}：${summary}`.slice(0, 120);
}
