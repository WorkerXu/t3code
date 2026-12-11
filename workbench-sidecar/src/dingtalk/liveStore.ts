import type {
  DingTalkConversation,
  DingTalkDispatchMark,
  DingTalkLiveMessagePage,
  DingTalkMember,
  DingTalkMessage,
} from "./types.ts";
import {
  DINGTALK_LIVE_CONVERSATION_LIMIT,
  DINGTALK_LIVE_MAX_BYTES,
  DINGTALK_LIVE_MESSAGE_LIMIT,
  DINGTALK_MAX_CONVERSATIONS,
} from "./types.ts";

interface Entry {
  row: DingTalkConversation;
  messages: DingTalkMessage[];
  members: DingTalkMember[] | null;
  messagesAt: number | null;
  membersAt: number | null;
  hasMore: boolean;
  nextCursor: number | null;
  touchedAt: number;
  viewedAt: number;
  viewedUnreadBase: number;
  eventSeq: number;
  muteSeq: number;
  bytes: number;
}

function coverTimestamp(timestamp: number): number {
  if (timestamp <= 0) return 0;
  return timestamp % 1000 === 0 ? timestamp + 999 : timestamp;
}

function cloneMessage(message: DingTalkMessage): DingTalkMessage {
  return {
    ...message,
    ...(message.quotedMessage ? { quotedMessage: { ...message.quotedMessage } } : {}),
    ...(message.reactions ? { reactions: message.reactions.map((row) => ({ ...row })) } : {}),
    ...(message.resources ? { resources: message.resources.map((row) => ({ ...row })) } : {}),
    ...(message.dispatchedAgents
      ? { dispatchedAgents: message.dispatchedAgents.map((row) => ({ ...row })) }
      : {}),
    ...(message.card ? { card: { ...message.card } } : {}),
  };
}

function normalizedRow(row: DingTalkConversation): DingTalkConversation {
  return {
    conversationId: row.conversationId,
    title: row.title,
    singleChat: row.singleChat,
    unreadCount: Math.max(0, Math.floor(row.unreadCount)),
    lastMessageAt: row.lastMessageAt,
    muted: row.muted,
    ...(row.pinned !== undefined ? { pinned: row.pinned } : {}),
    ...(row.lastSentAt !== undefined ? { lastSentAt: row.lastSentAt } : {}),
    ...(row.preview !== undefined ? { preview: row.preview } : {}),
    ...(row.groupType !== undefined ? { groupType: row.groupType } : {}),
    ...(row.memberCount !== undefined ? { memberCount: row.memberCount } : {}),
    ...(row.atMe !== undefined ? { atMe: row.atMe } : {}),
  };
}

function mergeRow(
  previous: DingTalkConversation,
  incoming: DingTalkConversation,
): DingTalkConversation {
  const merged = normalizedRow({ ...previous, ...incoming });
  merged.lastMessageAt = Math.max(previous.lastMessageAt ?? 0, incoming.lastMessageAt ?? 0) || null;
  if (previous.lastSentAt !== undefined || incoming.lastSentAt !== undefined) {
    merged.lastSentAt = Math.max(previous.lastSentAt ?? 0, incoming.lastSentAt ?? 0) || null;
  }
  if (incoming.pinned === undefined && previous.pinned !== undefined) {
    merged.pinned = previous.pinned;
  }
  const incomingIsNewer = (incoming.lastMessageAt ?? 0) >= (previous.lastMessageAt ?? 0);
  const incomingPreview = incoming.preview?.trim() ? incoming.preview : undefined;
  if (incomingPreview === undefined || (previous.preview !== undefined && !incomingIsNewer)) {
    if (previous.preview !== undefined) merged.preview = previous.preview;
    else delete merged.preview;
  }
  if (incoming.groupType === undefined && previous.groupType !== undefined) {
    merged.groupType = previous.groupType;
  }
  if (incoming.memberCount === undefined && previous.memberCount !== undefined) {
    merged.memberCount = previous.memberCount;
  }
  if (incoming.atMe === undefined && previous.atMe !== undefined) {
    merged.atMe = previous.atMe;
  }
  return merged;
}

export interface DingTalkLiveStats {
  storeBytes: number;
  peakStoreBytes: number;
  conversations: number;
  messageConversations: number;
  messages: number;
  members: number;
}

export class DingTalkLiveStore {
  readonly #entries = new Map<string, Entry>();
  readonly #marks = new Map<string, DingTalkDispatchMark[]>();
  readonly #maxBytes: number;
  #bytes = 0;
  #peakBytes = 0;
  #listAt: number | null = null;
  #eventSeq = 0;

  constructor(options: { readonly maxBytes?: number } = {}) {
    this.#maxBytes = options.maxBytes ?? DINGTALK_LIVE_MAX_BYTES;
  }

  eventMark(): number {
    return this.#eventSeq;
  }

  hasList(): boolean {
    return this.#listAt !== null;
  }

  listAt(): number | null {
    return this.#listAt;
  }

  rows(): DingTalkConversation[] {
    return [...this.#entries.values()]
      .map((entry) => ({ ...entry.row }))
      .sort((left, right) => (right.lastMessageAt ?? 0) - (left.lastMessageAt ?? 0));
  }

  row(conversationId: string): DingTalkConversation | null {
    const entry = this.#entries.get(conversationId);
    return entry ? { ...entry.row } : null;
  }

  viewedAt(conversationId: string): number {
    return this.#entries.get(conversationId)?.viewedAt ?? 0;
  }

  effectiveUnreadCount(conversationId: string): number {
    const entry = this.#entries.get(conversationId);
    if (!entry || entry.row.unreadCount <= 0) return 0;
    const lastMessageAt = entry.row.lastMessageAt ?? 0;
    if (entry.viewedAt > 0 && lastMessageAt <= entry.viewedAt) return 0;
    if (entry.viewedAt > 0) {
      return Math.max(1, entry.row.unreadCount - entry.viewedUnreadBase);
    }
    return entry.row.unreadCount;
  }

  markViewed(conversationId: string, lastMessageAt: number, now: number): void {
    const entry = this.#ensure(conversationId);
    const newestMessageAt = entry.messages[0]?.createdAt ?? 0;
    const targetViewedAt = Math.max(
      entry.viewedAt,
      coverTimestamp(lastMessageAt),
      entry.row.lastMessageAt ?? 0,
      coverTimestamp(newestMessageAt),
    );
    const nextBase = entry.row.unreadCount;
    const clearAtMe = entry.row.atMe === true;
    if (targetViewedAt <= entry.viewedAt && entry.viewedUnreadBase === nextBase && !clearAtMe) {
      return;
    }
    const before = this.#snapshot(entry);
    entry.viewedAt = targetViewedAt;
    entry.viewedUnreadBase = nextBase;
    if (clearAtMe) {
      this.#setRow(entry, { ...entry.row, atMe: false });
    }
    entry.touchedAt = now;
    this.#commit(entry, before);
  }

  markRead(conversationId: string, lastMessageAt: number, now: number): boolean {
    const entry = this.#ensure(conversationId);
    const hadUnread =
      this.effectiveUnreadCount(conversationId) > 0 ||
      entry.row.unreadCount > 0 ||
      entry.row.atMe === true;
    const newestMessageAt = entry.messages[0]?.createdAt ?? 0;
    const targetViewedAt = Math.max(
      entry.viewedAt,
      coverTimestamp(lastMessageAt),
      entry.row.lastMessageAt ?? 0,
      coverTimestamp(newestMessageAt),
    );
    const before = this.#snapshot(entry);
    entry.viewedAt = targetViewedAt;
    entry.viewedUnreadBase = 0;
    if (entry.row.unreadCount !== 0 || entry.row.atMe === true) {
      this.#setRow(entry, { ...entry.row, unreadCount: 0, atMe: false });
    }
    entry.touchedAt = now;
    this.#commit(entry, before);
    return hadUnread;
  }

  markAllViewed(now: number): number {
    let cleared = 0;
    for (const entry of this.#entries.values()) {
      const hadUnread =
        this.effectiveUnreadCount(entry.row.conversationId) > 0 ||
        entry.row.unreadCount > 0 ||
        entry.row.atMe === true;
      const newestMessageAt = entry.messages[0]?.createdAt ?? 0;
      const targetViewedAt = Math.max(
        entry.viewedAt,
        coverTimestamp(entry.row.lastMessageAt ?? 0),
        coverTimestamp(newestMessageAt),
      );
      const before = this.#snapshot(entry);
      entry.viewedAt = targetViewedAt;
      entry.viewedUnreadBase = 0;
      if (entry.row.unreadCount !== 0 || entry.row.atMe === true) {
        this.#setRow(entry, { ...entry.row, unreadCount: 0, atMe: false });
      }
      entry.touchedAt = now;
      this.#commit(entry, before);
      if (hadUnread) cleared += 1;
    }
    return cleared;
  }

  applyConversations(
    rows: readonly DingTalkConversation[],
    options: { now: number; keep?: readonly string[]; eventsAfter?: number },
  ): boolean {
    const keep = new Set(options.keep ?? []);
    const incoming = new Map(rows.map((row) => [row.conversationId, row]));
    let changed = false;
    for (const [conversationId, entry] of this.#entries) {
      if (incoming.has(conversationId)) continue;
      if (options.eventsAfter !== undefined && entry.eventSeq > options.eventsAfter) continue;
      if (
        !keep.has(conversationId) &&
        entry.messages.length === 0 &&
        entry.members === null &&
        entry.viewedAt === 0
      ) {
        this.#remove(entry);
        changed = true;
        continue;
      }
      if (entry.row.unreadCount !== 0 || entry.row.atMe === true || entry.viewedUnreadBase !== 0) {
        const before = this.#snapshot(entry);
        entry.viewedUnreadBase = 0;
        this.#setRow(entry, { ...entry.row, unreadCount: 0, atMe: false });
        if (this.#commit(entry, before)) changed = true;
      }
    }
    for (const row of rows) {
      const entry = this.#ensure(row.conversationId);
      const protectedByEvent =
        options.eventsAfter !== undefined && entry.eventSeq > options.eventsAfter;
      const protectedByMute =
        options.eventsAfter !== undefined && entry.muteSeq > options.eventsAfter;
      const merged = mergeRow(entry.row, row);
      if (protectedByEvent) {
        if (entry.row.atMe === true) merged.atMe = true;
        if (entry.row.singleChat === true) merged.singleChat = true;
        if (entry.row.unreadCount > merged.unreadCount) {
          merged.unreadCount = entry.row.unreadCount;
        }
      }
      if (protectedByMute) {
        merged.muted = entry.row.muted;
      }
      const nextBase = Math.min(entry.viewedUnreadBase, merged.unreadCount);
      if (
        JSON.stringify(merged) !== JSON.stringify(entry.row) ||
        nextBase !== entry.viewedUnreadBase
      ) {
        const before = this.#snapshot(entry);
        entry.viewedUnreadBase = nextBase;
        this.#setRow(entry, merged);
        if (this.#commit(entry, before)) changed = true;
      }
    }
    this.#listAt = options.now;
    this.#trim();
    return changed;
  }

  setMuted(conversationId: string, muted: boolean, now: number): boolean {
    const entry = this.#entries.get(conversationId);
    if (!entry) return false;
    entry.muteSeq = ++this.#eventSeq;
    if (entry.row.muted === muted) return false;
    const before = this.#snapshot(entry);
    this.#setRow(entry, { ...entry.row, muted });
    entry.touchedAt = now;
    return this.#commit(entry, before);
  }

  applyDetails(
    rows: readonly DingTalkConversation[],
    options: { readonly includeMuted?: boolean } = {},
  ): boolean {
    let changed = false;
    for (const row of rows) {
      const entry = this.#entries.get(row.conversationId);
      if (!entry) continue;
      const merged = mergeRow(entry.row, {
        ...row,
        muted: options.includeMuted ? row.muted : entry.row.muted,
      });
      if (JSON.stringify(merged) === JSON.stringify(entry.row)) continue;
      this.#setRow(entry, merged);
      changed = true;
    }
    this.#trim();
    return changed;
  }

  applyMessages(input: {
    conversationId: string;
    messages: readonly DingTalkMessage[];
    hasMore: boolean;
    nextCursor: number | null;
    preview: string | null;
    now: number;
  }): boolean {
    const entry = this.#ensure(input.conversationId);
    const before = this.#snapshot(entry);
    const byId = new Map(entry.messages.map((message) => [message.messageId, message]));
    const liveIds = new Set(input.messages.map(({ messageId }) => messageId));
    const newestAt = input.messages[0]?.createdAt ?? 0;
    const newestCoveredAt = coverTimestamp(newestAt);
    const oldestAt = input.messages.at(-1)?.createdAt ?? 0;
    for (const [messageId, message] of byId) {
      if (liveIds.has(messageId)) continue;
      if (messageId.startsWith("local-send:")) {
        const optImages = (message.resources ?? []).filter((r) => r.kind === "image");
        const optFiles = (message.resources ?? []).filter((r) => r.kind === "file");
        const matchedReal = input.messages.some((incoming) => {
          if (Math.abs(incoming.createdAt - message.createdAt) > 120_000) return false;
          if (optFiles.length > 0) {
            const incomingFiles = (incoming.resources ?? []).filter((r) => r.kind === "file");
            if (incomingFiles.length === 0) return false;
            return optFiles.some((file) =>
              incomingFiles.some((inc) => !file.name || !inc.name || inc.name === file.name),
            );
          }
          if (optImages.length > 0) {
            const incomingImages = (incoming.resources ?? []).filter((r) => r.kind === "image");
            return incomingImages.length > 0 && incoming.text.trim() === message.text.trim();
          }
          return incoming.text.trim() === message.text.trim();
        });
        if (
          matchedReal ||
          (message.createdAt <= newestCoveredAt && message.createdAt >= oldestAt)
        ) {
          byId.delete(messageId);
          continue;
        }
      }
      if (message.createdAt <= newestCoveredAt && message.createdAt >= oldestAt) {
        byId.delete(messageId);
      }
    }
    for (const message of input.messages) {
      const previous = byId.get(message.messageId);
      const persistedMarks = this.#marks.get(`${input.conversationId}\u0000${message.messageId}`);
      const mergedMarks = previous?.dispatchedAgents ?? persistedMarks;
      byId.set(
        message.messageId,
        cloneMessage({
          ...message,
          ...(mergedMarks && mergedMarks.length > 0 ? { dispatchedAgents: [...mergedMarks] } : {}),
        }),
      );
    }
    entry.messages = [...byId.values()]
      .sort((left, right) => right.createdAt - left.createdAt)
      .slice(0, DINGTALK_LIVE_MESSAGE_LIMIT);
    entry.messagesAt = input.now;
    entry.hasMore = input.hasMore;
    entry.nextCursor = input.nextCursor;
    entry.touchedAt = input.now;
    const newest = entry.messages[0];
    if (newest && newest.createdAt >= (entry.row.lastMessageAt ?? 0)) {
      this.#setRow(entry, {
        ...entry.row,
        lastMessageAt: newest.createdAt,
        ...(input.preview !== null ? { preview: input.preview } : {}),
      });
    }
    return this.#commit(entry, before);
  }

  restoreDispatchMarks(
    entries: readonly {
      readonly conversationId: string;
      readonly messageId: string;
      readonly marks: readonly DingTalkDispatchMark[];
    }[],
  ): void {
    for (const item of entries) {
      if (!item.conversationId || !item.messageId || item.marks.length === 0) continue;
      const key = `${item.conversationId}\u0000${item.messageId}`;
      this.#marks.set(
        key,
        item.marks.map((mark) => ({ ...mark })),
      );
      const entry = this.#entries.get(item.conversationId);
      if (entry) {
        const idx = entry.messages.findIndex((row) => row.messageId === item.messageId);
        if (idx >= 0) {
          const current = entry.messages[idx]!;
          entry.messages[idx] = {
            ...current,
            dispatchedAgents: item.marks.map((mark) => ({ ...mark })),
          };
        }
      }
    }
  }

  recordDispatch(message: DingTalkMessage, mark: DingTalkDispatchMark, now: number): void {
    const key = `${message.conversationId}\u0000${message.messageId}`;
    const entry = this.#ensure(message.conversationId);
    const before = this.#snapshot(entry);
    const existing = entry.messages.find((row) => row.messageId === message.messageId);
    const baseMarks = existing?.dispatchedAgents ?? this.#marks.get(key) ?? [];
    const marks = [...baseMarks].filter((row) => row.agentId !== mark.agentId);
    marks.push(mark);
    this.#marks.set(
      key,
      marks.map((row) => ({ ...row })),
    );
    if (this.#marks.size > 500) {
      const oldest = this.#marks.keys().next().value;
      if (oldest !== undefined) this.#marks.delete(oldest);
    }
    const updated = cloneMessage({ ...(existing ?? message), dispatchedAgents: marks });
    entry.messages = [
      updated,
      ...entry.messages.filter((row) => row.messageId !== message.messageId),
    ]
      .sort((left, right) => right.createdAt - left.createdAt)
      .slice(0, DINGTALK_LIVE_MESSAGE_LIMIT);
    entry.messagesAt ??= now;
    entry.touchedAt = now;
    this.#commit(entry, before);
  }

  applyEvent(input: {
    message: DingTalkMessage;
    preview: string;
    title: string;
    singleChat: boolean;
    atMe: boolean;
    now: number;
  }): boolean {
    const { message } = input;
    const existing = this.#entries.get(message.conversationId);
    if (!existing && !input.title.trim() && !input.singleChat && !(input.atMe && !message.mine)) {
      return false;
    }
    const entry = this.#ensure(message.conversationId);
    entry.eventSeq = ++this.#eventSeq;
    const before = this.#snapshot(entry);
    const row: DingTalkConversation = { ...entry.row };
    if (!row.title && input.title) row.title = input.title;
    row.singleChat = input.singleChat;
    if (!message.mine) row.unreadCount += 1;
    if (message.createdAt >= (row.lastMessageAt ?? 0)) {
      row.lastMessageAt = message.createdAt;
      row.preview = input.preview;
      if (input.atMe && !message.mine) row.atMe = true;
    }
    this.#setRow(entry, row);
    if (entry.messagesAt !== null) {
      const previous = entry.messages.find((row) => row.messageId === message.messageId);
      entry.messages = [
        cloneMessage({
          ...message,
          ...(previous?.dispatchedAgents ? { dispatchedAgents: previous.dispatchedAgents } : {}),
        }),
        ...entry.messages,
      ]
        .filter(
          (candidate, index, all) =>
            all.findIndex((other) => other.messageId === candidate.messageId) === index,
        )
        .sort((left, right) => right.createdAt - left.createdAt)
        .slice(0, DINGTALK_LIVE_MESSAGE_LIMIT);
    }
    entry.touchedAt = input.now;
    return this.#commit(entry, before);
  }

  applyMembers(conversationId: string, members: readonly DingTalkMember[], now: number): boolean {
    const entry = this.#ensure(conversationId);
    const before = this.#snapshot(entry);
    entry.members = members.map((member) => ({ ...member }));
    entry.membersAt = now;
    entry.touchedAt = now;
    return this.#commit(entry, before);
  }

  messages(conversationId: string, limit: number, now: number): DingTalkLiveMessagePage | null {
    const entry = this.#entries.get(conversationId);
    if (!entry || entry.messages.length === 0 || entry.messagesAt === null) return null;
    entry.touchedAt = now;
    return this.#page(entry, limit);
  }

  message(conversationId: string, messageId: string): DingTalkMessage | null {
    const entry = this.#entries.get(conversationId);
    const found = entry?.messages.find((message) => message.messageId === messageId);
    return found ? cloneMessage(found) : null;
  }

  members(
    conversationId: string,
    now: number,
  ): { members: DingTalkMember[]; cachedAt: number } | null {
    const entry = this.#entries.get(conversationId);
    if (!entry || entry.members === null || entry.membersAt === null) return null;
    entry.touchedAt = now;
    return {
      members: entry.members.map((member) => ({ ...member })),
      cachedAt: entry.membersAt,
    };
  }

  clear(): void {
    this.#entries.clear();
    this.#bytes = 0;
    this.#peakBytes = 0;
    this.#listAt = null;
  }

  stats(): DingTalkLiveStats {
    let messageConversations = 0;
    let messages = 0;
    let members = 0;
    for (const entry of this.#entries.values()) {
      if (entry.messages.length > 0) messageConversations += 1;
      messages += entry.messages.length;
      members += entry.members?.length ?? 0;
    }
    return {
      storeBytes: this.#bytes,
      peakStoreBytes: this.#peakBytes,
      conversations: this.#entries.size,
      messageConversations,
      messages,
      members,
    };
  }

  #page(entry: Entry, limit: number): DingTalkLiveMessagePage {
    const page = entry.messages.slice(0, limit);
    const hasStoredMore = entry.messages.length > limit;
    const hasMore = hasStoredMore || entry.hasMore;
    const nextCursor = hasStoredMore
      ? (page.at(-1)?.createdAt ?? entry.nextCursor)
      : entry.nextCursor;
    return {
      messages: page.map((message) => cloneMessage(message)),
      hasMore,
      nextCursor: hasMore ? nextCursor : null,
      cachedAt: entry.messagesAt ?? 0,
    };
  }

  #ensure(conversationId: string): Entry {
    const existing = this.#entries.get(conversationId);
    if (existing) return existing;
    const entry: Entry = {
      row: {
        conversationId,
        title: "",
        singleChat: false,
        unreadCount: 0,
        lastMessageAt: null,
        muted: false,
      },
      messages: [],
      members: null,
      messagesAt: null,
      membersAt: null,
      hasMore: false,
      nextCursor: null,
      touchedAt: 0,
      viewedAt: 0,
      viewedUnreadBase: 0,
      eventSeq: 0,
      muteSeq: 0,
      bytes: 0,
    };
    entry.bytes = this.#bytesOf(entry);
    this.#entries.set(conversationId, entry);
    this.#bytes += entry.bytes;
    this.#peakBytes = Math.max(this.#peakBytes, this.#bytes);
    return entry;
  }

  #remove(entry: Entry): void {
    if (!this.#entries.delete(entry.row.conversationId)) return;
    this.#bytes -= entry.bytes;
  }

  #setRow(entry: Entry, row: DingTalkConversation): void {
    entry.row = row;
    const after = this.#bytesOf(entry);
    this.#bytes += after - entry.bytes;
    entry.bytes = after;
  }

  #snapshot(entry: Entry): string {
    return JSON.stringify([
      entry.row,
      entry.messages,
      entry.members,
      entry.hasMore,
      entry.nextCursor,
      entry.viewedAt,
      entry.viewedUnreadBase,
    ]);
  }

  #bytesOf(entry: Entry, serialized?: string): number {
    return Buffer.byteLength(serialized ?? this.#snapshot(entry), "utf8");
  }

  #commit(entry: Entry, before: string): boolean {
    const after = this.#snapshot(entry);
    if (after === before) return false;
    const bytes = Buffer.byteLength(after, "utf8");
    this.#bytes += bytes - entry.bytes;
    entry.bytes = bytes;
    this.#trim();
    this.#peakBytes = Math.max(this.#peakBytes, this.#bytes);
    return true;
  }

  #trim(): void {
    for (;;) {
      const withPayload = [...this.#entries.values()].filter(
        (entry) => entry.messages.length > 0 || entry.members !== null,
      );
      if (withPayload.length <= DINGTALK_LIVE_CONVERSATION_LIMIT && this.#bytes <= this.#maxBytes) {
        break;
      }
      withPayload.sort((left, right) => left.touchedAt - right.touchedAt);
      const overCount = withPayload.length > DINGTALK_LIVE_CONVERSATION_LIMIT;
      const victim = withPayload[0];
      if (!victim) break;
      if (!overCount && this.#bytes <= this.#maxBytes) break;
      this.#dropPayload(victim);
    }
    while (this.#bytes > this.#maxBytes || this.#entries.size > DINGTALK_MAX_CONVERSATIONS) {
      const candidates = [...this.#entries.values()]
        .filter((entry) => entry.messages.length === 0 && entry.members === null)
        .sort((left, right) => left.touchedAt - right.touchedAt);
      const victim = candidates[0];
      if (!victim) break;
      this.#remove(victim);
    }
  }

  #dropPayload(entry: Entry): void {
    const before = this.#bytesOf(entry);
    entry.messages = [];
    entry.members = null;
    entry.messagesAt = null;
    entry.membersAt = null;
    entry.hasMore = false;
    entry.nextCursor = null;
    const after = this.#bytesOf(entry);
    entry.bytes = after;
    this.#bytes += after - before;
  }
}
