import type { IncomingMessage } from "node:http";

import { SidecarError } from "../errors.ts";
import type { Logger } from "../shared/logger.ts";
import type { DingTalkDwsClient } from "./dws/client.ts";
import type { DingTalkDwsInstaller } from "./dws/install.ts";
import { DingTalkLiveStore } from "./liveStore.ts";
import { parseDingTalkMessageContent, previewOfMessage } from "./parse.ts";
import { DingTalkRecentsStore } from "./recentsStore.ts";
import type {
  DingTalkAtMeSummary,
  DingTalkAuthStatus,
  DingTalkConversation,
  DingTalkDispatchMark,
  DingTalkDwsStatus,
  DingTalkMessage,
  DingTalkMuteResult,
  DwsEventRecord,
} from "./types.ts";
import { DINGTALK_LIVE_MAX_BYTES } from "./types.ts";
import {
  DingTalkUploadStore,
  MAX_FILES_PER_SEND,
  MAX_IMAGES_PER_MESSAGE,
  type DingTalkUploadKind,
  type StagedDingTalkUpload,
  type StagedDingTalkUploadPublic,
} from "./uploads.ts";

const UNREAD_LIMIT = 50;
const UNREAD_WINDOW_MS = 48 * 60 * 60_000;
const AT_ME_WINDOW_DAYS = 2;
const AT_ME_SUMMARY_LIMIT = 10;
const AT_ME_RECONCILE_COOLDOWN_MS = 120_000;
const SEARCH_WINDOW_DAYS = 30;
const SEARCH_CACHE_MS = 60_000;
const SEARCH_CACHE_BYTES = 512 * 1024;
const SEARCH_JOB_LIMIT = 8;
const MAX_SEARCH_CONVERSATIONS = 20;
const SYNCED_READ_LIMIT = 500;
const CLEAR_RED_POINT_DEBOUNCE_MS = 2_000;
const RECENTS_TTL_MS = 60_000;
const RECENTS_LIMIT = 30;

function isRealDingTalkMessageId(messageId: string | null | undefined): messageId is string {
  if (typeof messageId !== "string") return false;
  const trimmed = messageId.trim();
  if (!trimmed || trimmed.length > 512) return false;
  if (/[\u0000-\u001f\u007f]/u.test(trimmed)) return false;
  if (trimmed.startsWith("local-send:")) return false;
  return true;
}

export interface DingTalkMarkReadResult {
  readonly ok: boolean;
  readonly conversationId: string;
  readonly messageId: string | null;
  readonly mode: "mark-read" | "clear-red-point";
  readonly deduplicated: boolean;
  readonly unreadCount: number;
  readonly viewedAt: number;
  readonly errorCode: string | null;
}

export interface DingTalkMarkAllReadResult {
  readonly ok: boolean;
  readonly clearedCount: number;
  readonly errorCode: string | null;
}

export interface DingTalkSendFailedItem {
  readonly kind: "text" | "image" | "file";
  readonly uploadId?: string;
  readonly name?: string;
  readonly errorCode: string;
}

export interface DingTalkSendResult {
  readonly ok: boolean;
  readonly openTaskId: string | null;
  readonly errorCode: string | null;
  readonly textSent: boolean;
  readonly sentImageUploadIds: readonly string[];
  readonly sentFileUploadIds: readonly string[];
  readonly failedItems: readonly DingTalkSendFailedItem[];
}

const FATAL_SEND_ERROR_CODES = new Set([
  "not_installed",
  "not_logged_in",
  "unauthorized",
  "dingtalk_send_not_allowed",
]);

interface MessageState {
  loading: boolean;
  error: string | null;
}

export interface DingTalkSearchResult {
  available: boolean;
  conversations: DingTalkConversation[];
  contacts: { name: string; conversationId: string }[];
  groups: DingTalkConversation[];
  messages: (DingTalkMessage & { conversationTitle?: string })[];
  errorCode: string | null;
  pending: false;
}

interface SearchJob {
  startedAt: number;
  result?: DingTalkSearchResult;
  bytes: number;
}

const COLD_WAIT_MS = 1_500;

async function waitBriefly(promise: Promise<unknown>, timeoutMs: number): Promise<void> {
  if (timeoutMs <= 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      promise.catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function previewOf(row: DingTalkMessage): string {
  return previewOfMessage(row);
}

async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  run: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      results[index] = await run(items[index] as T);
    }
  });
  await Promise.all(workers);
  return results;
}

function atMeSummarySignature(summary: DingTalkAtMeSummary): string {
  return JSON.stringify([
    summary.authenticated,
    summary.count,
    summary.directCount ?? 0,
    summary.atMeCount ?? 0,
    summary.conversations.map((item) => [
      item.conversationId,
      item.title,
      item.unreadCount,
      item.singleChat === true,
    ]),
  ]);
}

export type DingTalkStreamEvent =
  | { readonly type: "message"; readonly conversationId: string; readonly at: number }
  | { readonly type: "conversations"; readonly at: number }
  | { readonly type: "at-me"; readonly at: number; readonly summary: DingTalkAtMeSummary };

export class DingTalkService {
  readonly #logger: Logger;
  readonly #client: DingTalkDwsClient;
  readonly #installer: DingTalkDwsInstaller;
  readonly #now: () => number;
  readonly #uploads: DingTalkUploadStore;
  readonly #recents: DingTalkRecentsStore;
  readonly #live = new DingTalkLiveStore({
    maxBytes: DINGTALK_LIVE_MAX_BYTES - SEARCH_CACHE_BYTES,
  });
  readonly #active = new Set<string>();
  readonly #listeners = new Set<(event: DingTalkStreamEvent) => void>();
  readonly #messageStates = new Map<string, MessageState>();
  readonly #inflight = new Map<string, Promise<unknown>>();
  readonly #searches = new Map<string, SearchJob>();
  readonly #seenEvents = new Set<string>();
  readonly #syncedReads = new Map<
    string,
    { messageId: string | null; lastMessageAt: number; at: number }
  >();
  readonly #mutedAtSeq = new Map<string, number>();
  readonly #prefetchQueue: string[] = [];
  readonly #prefetchQueued = new Set<string>();
  #prefetchActive = 0;
  #muteSeq = 0;
  #listState: MessageState = { loading: false, error: null };
  #recentsState: MessageState = { loading: false, error: null };
  #recentsAt: number | null = null;
  #lastAuth: DingTalkAuthStatus | null = null;
  #lastReconcileAttemptAt: number | null = null;
  #lastAtMeSignature: string = atMeSummarySignature({
    authenticated: false,
    count: 0,
    conversations: [],
  });
  #eventsStarted = false;
  #disposed = false;

  constructor(options: {
    readonly logger: Logger;
    readonly client: DingTalkDwsClient;
    readonly installer: DingTalkDwsInstaller;
    readonly dataDir?: string | null;
    readonly now?: () => number;
    readonly uploadStore?: DingTalkUploadStore;
  }) {
    this.#logger = options.logger;
    this.#client = options.client;
    this.#installer = options.installer;
    this.#now = options.now ?? Date.now;
    this.#uploads = options.uploadStore ?? new DingTalkUploadStore({ now: this.#now });
    this.#recents = new DingTalkRecentsStore(options.dataDir);
  }

  async stageUpload(input: {
    readonly request: IncomingMessage;
    readonly environmentId: string;
    readonly conversationId: string;
    readonly kind: DingTalkUploadKind;
    readonly rawFileName?: string | null;
    readonly declaredMime?: string | null;
  }): Promise<StagedDingTalkUploadPublic> {
    return await this.#uploads.stageStream(input);
  }

  async removeUpload(input: {
    readonly uploadId: string;
    readonly environmentId: string;
    readonly conversationId: string;
  }): Promise<boolean> {
    return await this.#uploads.remove(input);
  }

  subscribe(listener: (event: DingTalkStreamEvent) => void): () => void {
    this.#listeners.add(listener);
    void this.#startEventsQuietly();
    return () => {
      this.#listeners.delete(listener);
    };
  }

  #emit(event: DingTalkStreamEvent): void {
    for (const listener of this.#listeners) {
      try {
        listener(event);
      } catch {
        // Ignore broken listener.
      }
    }
  }

  atMeSummary(): DingTalkAtMeSummary {
    const authenticated =
      this.#lastAuth !== null
        ? this.#lastAuth.authenticated
        : this.#live.hasList() || this.#eventsStarted;
    if (!authenticated) {
      return { authenticated: false, count: 0, conversations: [] };
    }
    const matches = this.#cachedConversations()
      .filter((row) => row.unreadCount > 0 && (row.singleChat === true || row.atMe === true))
      .sort((left, right) => (right.lastMessageAt ?? 0) - (left.lastMessageAt ?? 0));
    if (matches.length === 0) {
      return { authenticated: true, count: 0, conversations: [] };
    }
    const directCount = matches.filter((row) => row.singleChat === true).length;
    const atMeCount = matches.length - directCount;
    return {
      authenticated: true,
      count: matches.length,
      directCount,
      atMeCount,
      conversations: matches.slice(0, AT_ME_SUMMARY_LIMIT).map((row) => ({
        conversationId: row.conversationId,
        title: row.title.trim() || "钉钉会话",
        unreadCount: row.unreadCount,
        lastMessageAt: row.lastMessageAt,
        singleChat: row.singleChat === true,
      })),
    };
  }

  async refreshAtMeSummary(options?: { readonly force?: boolean }): Promise<DingTalkAtMeSummary> {
    if (this.#disposed) {
      return { authenticated: false, count: 0, conversations: [] };
    }
    let auth = this.#lastAuth;
    if (auth === null) {
      auth = await this.#client.authStatus(false).catch(() => ({
        installed: false,
        authenticated: false,
        userId: null,
        userName: null,
        corpName: null,
        errorCode: "auth_failed",
      }));
      this.#lastAuth = auth;
      this.#emitAtMeIfChanged();
    }
    if (!auth.authenticated) {
      return { authenticated: false, count: 0, conversations: [] };
    }
    void this.#startEventsQuietly();
    const now = this.#now();
    const lastReconcileAt = Math.max(
      this.#live.listAt() ?? -Infinity,
      this.#lastReconcileAttemptAt ?? -Infinity,
    );
    const cooldownElapsed =
      !Number.isFinite(lastReconcileAt) || now - lastReconcileAt >= AT_ME_RECONCILE_COOLDOWN_MS;
    const hasUnread = this.#cachedConversations().some((row) => row.unreadCount > 0);
    const shouldReconcile =
      options?.force === true || (cooldownElapsed && (hasUnread || !this.#live.hasList()));
    if (shouldReconcile) {
      await this.#reconcileConversations();
    }
    return this.atMeSummary();
  }

  #emitAtMeIfChanged(at = this.#now()): void {
    const summary = this.atMeSummary();
    const signature = atMeSummarySignature(summary);
    if (signature === this.#lastAtMeSignature) return;
    this.#lastAtMeSignature = signature;
    this.#emit({ type: "at-me", at, summary });
  }

  #isMineMessage(message: DingTalkMessage): boolean {
    if (message.mine) return true;
    if (message.bot) return false;
    const selfId = this.#lastAuth?.userId?.trim();
    if (selfId && message.senderId && message.senderId === selfId) return true;
    const selfName = this.#lastAuth?.userName?.trim();
    if (selfName && message.senderName.trim() === selfName) return true;
    return false;
  }

  #normalizeMessages(messages: readonly DingTalkMessage[]): DingTalkMessage[] {
    return messages.map((message) => {
      const mine = this.#isMineMessage(message);
      return mine === message.mine ? message : { ...message, mine };
    });
  }

  async status(refreshAuth = false): Promise<{
    dws: DingTalkDwsStatus;
    auth: DingTalkAuthStatus;
    login: ReturnType<DingTalkDwsClient["loginState"]>;
    events: { running: boolean; pid: number | null; restarts: number };
    live: ReturnType<DingTalkLiveStore["stats"]>;
    list: { cachedAt: number | null; loading: boolean; error: string | null };
  }> {
    const [dws, initialAuth] = await Promise.all([
      this.#installer.status(),
      this.#client.authStatus(refreshAuth),
    ]);
    let auth = initialAuth;
    if (dws.installed && auth.errorCode === "not_installed") {
      auth = await this.#client.authStatus(true);
    }
    this.#lastAuth = auth;
    if (auth.installed && !auth.authenticated) {
      this.#live.clear();
      this.#recents.clear({ removePersisted: true });
      this.#recentsAt = null;
      this.#syncedReads.clear();
      this.#lastReconcileAttemptAt = null;
    }
    if (auth.authenticated) void this.#startEventsQuietly();
    this.#emitAtMeIfChanged();
    return {
      dws,
      auth,
      login: this.#client.loginState(),
      events: this.#client.eventsStatus(),
      live: this.#live.stats(),
      list: { cachedAt: this.#live.listAt(), ...this.#listState },
    };
  }

  async warmUp(): Promise<void> {
    if (this.#disposed) return;
    try {
      const current = await this.status(false);
      if (this.#disposed || !current.auth.authenticated) return;
      await Promise.all([this.#reconcileConversations(), this.#reconcileRecents()]);
      if (this.#disposed) return;
      const topIds = this.#cachedConversations()
        .slice(0, 6)
        .map((row) => row.conversationId);
      if (topIds.length > 0) this.prefetch(topIds);
      const directRecents = this.#recents
        .list()
        .filter((row) => row.singleChat && !this.#recents.peerId(row.conversationId))
        .slice(0, 3);
      for (const row of directRecents) {
        if (this.#disposed) break;
        void this.resolveDirectPeerId(row.conversationId).catch(() => undefined);
      }
    } catch {
      // Warm-up is best-effort.
    }
  }

  async startEvents(): Promise<void> {
    if (this.#disposed || this.#eventsStarted) return;
    const auth = await this.#client.authStatus();
    this.#lastAuth = auth;
    this.#emitAtMeIfChanged();
    if (this.#disposed || this.#eventsStarted || !auth.authenticated) return;
    this.#eventsStarted = true;
    const started = await this.#client.startEvents((event) => this.#onEvent(event));
    if (!started) this.#eventsStarted = false;
  }

  async restartEvents(): Promise<void> {
    this.#eventsStarted = false;
    await this.#client.stopEvents();
    await this.startEvents();
  }

  async conversations(options?: { readonly activeConversationId?: string | null }): Promise<{
    available: boolean;
    conversations: DingTalkConversation[];
    cachedAt: number | null;
    refreshing: boolean;
    pending: boolean;
    errorCode: string | null;
  }> {
    void this.#startEventsQuietly();
    if (options && options.activeConversationId !== undefined) {
      this.#active.clear();
      if (options.activeConversationId) {
        this.#active.add(options.activeConversationId);
      }
      this.#emitAtMeIfChanged();
    }
    if (this.#live.hasList()) {
      void this.#reconcileConversations();
      return {
        available: true,
        conversations: this.#cachedConversations(),
        cachedAt: this.#live.listAt(),
        refreshing: true,
        pending: false,
        errorCode: null,
      };
    }
    const reconcile = this.#reconcileConversations();
    await waitBriefly(reconcile, COLD_WAIT_MS);
    if (this.#live.hasList()) {
      return {
        available: true,
        conversations: this.#cachedConversations(),
        cachedAt: this.#live.listAt(),
        refreshing: this.#listState.loading,
        pending: false,
        errorCode: null,
      };
    }
    return {
      available: true,
      conversations: [],
      cachedAt: null,
      refreshing: true,
      pending: this.#listState.loading,
      errorCode: this.#listState.error,
    };
  }

  async recents(options?: { readonly refresh?: boolean }): Promise<{
    available: boolean;
    conversations: DingTalkConversation[];
    cachedAt: number | null;
    refreshing: boolean;
    pending: boolean;
    errorCode: string | null;
  }> {
    void this.#startEventsQuietly();
    let auth = this.#lastAuth;
    if (auth === null) {
      auth = await this.#client.authStatus(false).catch(() => null);
      if (auth) this.#lastAuth = auth;
    }
    if (auth && !auth.authenticated) {
      this.#recents.clear({ removePersisted: true });
      this.#recentsAt = null;
      return {
        available: true,
        conversations: [],
        cachedAt: null,
        refreshing: false,
        pending: false,
        errorCode: auth.errorCode ?? "not_logged_in",
      };
    }
    await this.#recents.ensureLoaded(auth?.userId ?? null);
    const now = this.#now();
    const isStale = this.#recentsAt === null || now - this.#recentsAt >= RECENTS_TTL_MS;
    const forceRefresh = options?.refresh === true;
    const hasCached = this.#recents.hasItems() || this.#recentsAt !== null;

    if (hasCached && !forceRefresh) {
      if (isStale) {
        void this.#reconcileRecents();
      }
      return {
        available: true,
        conversations: this.#mergedRecents(),
        cachedAt: this.#recentsAt,
        refreshing: isStale || this.#recentsState.loading,
        pending: false,
        errorCode: null,
      };
    }

    const reconcile = this.#reconcileRecents();
    await waitBriefly(reconcile, COLD_WAIT_MS);
    if (this.#recents.hasItems() || this.#recentsAt !== null) {
      return {
        available: true,
        conversations: this.#mergedRecents(),
        cachedAt: this.#recentsAt,
        refreshing: this.#recentsState.loading,
        pending: false,
        errorCode: null,
      };
    }
    return {
      available: true,
      conversations: [],
      cachedAt: null,
      refreshing: this.#recentsState.loading,
      pending: this.#recentsState.loading,
      errorCode: this.#recentsState.error,
    };
  }

  async setMuted(input: {
    readonly conversationId: string;
    readonly muted: boolean;
  }): Promise<DingTalkMuteResult> {
    const conversationId = input.conversationId.trim();
    if (!conversationId) {
      throw new SidecarError("invalid_request", '"conversationId" is required.', 400);
    }
    const targetMuted = input.muted === true;
    const dedupeKey = `write:mute:${conversationId}:${targetMuted ? "1" : "0"}`;
    return this.#dedupe(dedupeKey, async () => {
      const result = await this.#client.setConversationMuted(conversationId, targetMuted);
      if (!result.ok) {
        return {
          ok: false,
          conversationId,
          muted:
            this.#live.row(conversationId)?.muted ??
            this.#recents.get(conversationId)?.muted ??
            !targetMuted,
          errorCode: result.errorCode ?? "mute_failed",
        };
      }
      const now = this.#now();
      this.#muteSeq += 1;
      this.#mutedAtSeq.set(conversationId, this.#muteSeq);
      this.#live.setMuted(conversationId, targetMuted, now);
      this.#recents.setMuted(conversationId, targetMuted);
      this.#emit({ type: "conversations", at: now });
      this.#emitAtMeIfChanged(now);
      return {
        ok: true,
        conversationId,
        muted: targetMuted,
        errorCode: null,
      };
    });
  }

  async messages(input: {
    conversationId: string;
    limit?: number | undefined;
    before?: number | undefined;
    includeConversation?: boolean | undefined;
  }): Promise<{
    available: boolean;
    conversation: DingTalkConversation | null;
    messages: DingTalkMessage[];
    hasMore: boolean;
    nextCursor: number | null;
    cachedAt: number | null;
    refreshing: boolean;
    pending: boolean;
    errorCode: string | null;
  }> {
    const conversationId = input.conversationId;
    const limit = Math.max(1, Math.min(input.limit ?? 40, 100));
    void this.#startEventsQuietly();
    if (input.before === undefined) {
      const snapshot = this.#live.messages(conversationId, limit, this.#now());
      if (snapshot) {
        const row = this.#live.row(conversationId);
        const newestStoredAt = snapshot.messages[0]?.createdAt ?? 0;
        const newestCoveredAt =
          newestStoredAt > 0 && newestStoredAt % 1000 === 0 ? newestStoredAt + 999 : newestStoredAt;
        const snapshotStale =
          row?.lastMessageAt !== null &&
          row?.lastMessageAt !== undefined &&
          newestCoveredAt < row.lastMessageAt;
        const reconcile = this.#reconcileMessages(conversationId, 50);
        if (snapshotStale) {
          await waitBriefly(reconcile, COLD_WAIT_MS);
        }
        const current = this.#live.messages(conversationId, limit, this.#now()) ?? snapshot;
        const stillRefreshing = this.#inflight.has(`live:messages:${conversationId}`);
        return {
          available: true,
          conversation: input.includeConversation === false ? null : this.#live.row(conversationId),
          messages: current.messages,
          hasMore: current.hasMore,
          nextCursor: current.nextCursor,
          cachedAt: current.cachedAt,
          refreshing: stillRefreshing,
          pending: false,
          errorCode: null,
        };
      }
      const reconcile = this.#reconcileMessages(conversationId, 50);
      await waitBriefly(reconcile, COLD_WAIT_MS);
      const warmed = this.#live.messages(conversationId, limit, this.#now());
      if (warmed) {
        return {
          available: true,
          conversation: input.includeConversation === false ? null : this.#live.row(conversationId),
          messages: warmed.messages,
          hasMore: warmed.hasMore,
          nextCursor: warmed.nextCursor,
          cachedAt: warmed.cachedAt,
          refreshing: false,
          pending: false,
          errorCode: null,
        };
      }
      const state = this.#messageStates.get(conversationId);
      return {
        available: true,
        conversation: input.includeConversation === false ? null : this.#live.row(conversationId),
        messages: [],
        hasMore: false,
        nextCursor: null,
        cachedAt: null,
        refreshing: true,
        pending: state?.loading !== false,
        errorCode: state?.error ?? null,
      };
    }
    const page = await this.#client.messages({
      conversationId,
      limit,
      before: input.before,
      direction: "older",
    });
    return {
      available: page.errorCode === null,
      conversation:
        input.includeConversation === false
          ? null
          : (this.#live.row(conversationId) ??
            (await this.#client.conversationInfo(conversationId).catch(() => null))),
      messages: this.#normalizeMessages(page.messages),
      hasMore: page.hasMore,
      nextCursor: page.nextCursor,
      cachedAt: page.errorCode === null ? this.#now() : null,
      refreshing: false,
      pending: false,
      errorCode: page.errorCode,
    };
  }

  async message(conversationId: string, messageId: string): Promise<DingTalkMessage | null> {
    const stored = this.#live.message(conversationId, messageId);
    if (stored) return stored;
    const page = await this.#client.messages({ conversationId, limit: 50 }).catch(() => null);
    const found = page?.messages.find((message) => message.messageId === messageId);
    if (found) {
      if (page?.errorCode === null) this.#storeMessages(conversationId, page);
      return found;
    }
    const scrollback = await this.#client
      .messages({ conversationId, limit: 100, pageAll: true, maxItems: 300 })
      .catch(() => null);
    return scrollback?.messages.find((message) => message.messageId === messageId) ?? null;
  }

  async conversation(conversationId: string): Promise<DingTalkConversation | null> {
    const stored = this.#live.row(conversationId);
    if (stored) return stored;
    const recent = this.#recents.get(conversationId);
    if (recent) return recent;
    return await this.#client.conversationInfo(conversationId).catch(() => null);
  }

  async markViewed(
    conversationId: string,
    lastMessageAt: number,
    active: boolean,
  ): Promise<Record<string, never>> {
    const now = this.#now();
    this.#live.markViewed(conversationId, lastMessageAt, now);
    if (active) {
      this.#active.add(conversationId);
      if (this.#active.size > UNREAD_LIMIT) {
        const oldest = this.#active.values().next().value;
        if (oldest !== undefined) this.#active.delete(oldest);
      }
    } else {
      this.#active.delete(conversationId);
    }
    this.#emitAtMeIfChanged(now);
    return {};
  }

  async markRead(input: {
    readonly conversationId: string;
    readonly messageId?: string | null;
    readonly lastMessageAt?: number | null;
    readonly force?: boolean;
  }): Promise<DingTalkMarkReadResult> {
    const conversationId = input.conversationId.trim();
    if (!conversationId) {
      throw new SidecarError("invalid_request", '"conversationId" is required.', 400);
    }
    const validMessageId = isRealDingTalkMessageId(input.messageId) ? input.messageId.trim() : null;
    const mode: "mark-read" | "clear-red-point" = validMessageId ? "mark-read" : "clear-red-point";
    const row = this.#live.row(conversationId);
    const storedMsg = validMessageId ? this.#live.message(conversationId, validMessageId) : null;
    const effectiveLastMessageAt = Math.max(
      typeof input.lastMessageAt === "number" && Number.isFinite(input.lastMessageAt)
        ? Math.max(0, Math.floor(input.lastMessageAt))
        : 0,
      storedMsg?.createdAt ?? 0,
      row?.lastMessageAt ?? 0,
    );
    const now = this.#now();

    if (input.force !== true) {
      const previous = this.#syncedReads.get(conversationId);
      const isSameMessageSynced = validMessageId !== null && previous?.messageId === validMessageId;
      const isRecentClearRedPoint =
        validMessageId === null &&
        previous !== undefined &&
        previous.messageId === null &&
        now - previous.at < CLEAR_RED_POINT_DEBOUNCE_MS &&
        (row?.lastMessageAt ?? 0) <= previous.lastMessageAt &&
        this.#live.effectiveUnreadCount(conversationId) === 0;
      if (isSameMessageSynced || isRecentClearRedPoint) {
        this.#live.markViewed(conversationId, effectiveLastMessageAt, now);
        this.#emitAtMeIfChanged(now);
        return {
          ok: true,
          conversationId,
          messageId: validMessageId,
          mode,
          deduplicated: true,
          unreadCount: this.#live.effectiveUnreadCount(conversationId),
          viewedAt: this.#live.viewedAt(conversationId),
          errorCode: null,
        };
      }
    }

    const dedupeKey = `write:mark-read:${conversationId}:${validMessageId ?? ""}`;
    return this.#dedupe(dedupeKey, async () => {
      const result = validMessageId
        ? await this.#client.markRead(conversationId, validMessageId)
        : await this.#client.clearRedPoint(conversationId);
      const doneAt = this.#now();
      if (!result.ok) {
        return {
          ok: false,
          conversationId,
          messageId: validMessageId,
          mode,
          deduplicated: false,
          unreadCount: this.#live.effectiveUnreadCount(conversationId),
          viewedAt: this.#live.viewedAt(conversationId),
          errorCode: result.errorCode ?? "mark_read_failed",
        };
      }
      const changed = this.#live.markRead(conversationId, effectiveLastMessageAt, doneAt);
      this.#syncedReads.delete(conversationId);
      this.#syncedReads.set(conversationId, {
        messageId: validMessageId,
        lastMessageAt: Math.max(
          effectiveLastMessageAt,
          this.#live.row(conversationId)?.lastMessageAt ?? 0,
        ),
        at: doneAt,
      });
      if (this.#syncedReads.size > SYNCED_READ_LIMIT) {
        const oldest = this.#syncedReads.keys().next().value;
        if (oldest !== undefined) this.#syncedReads.delete(oldest);
      }
      if (changed) {
        this.#emit({ type: "conversations", at: doneAt });
      }
      this.#emitAtMeIfChanged(doneAt);
      return {
        ok: true,
        conversationId,
        messageId: validMessageId,
        mode,
        deduplicated: false,
        unreadCount: this.#live.effectiveUnreadCount(conversationId),
        viewedAt: this.#live.viewedAt(conversationId),
        errorCode: null,
      };
    });
  }

  async markAllRead(): Promise<DingTalkMarkAllReadResult> {
    return this.#dedupe("write:mark-all-read", async () => {
      const result = await this.#client.clearAllRedPoints();
      if (!result.ok) {
        return {
          ok: false,
          clearedCount: 0,
          errorCode: result.errorCode ?? "mark_all_read_failed",
        };
      }
      const now = this.#now();
      const clearedCount = this.#live.markAllViewed(now);
      this.#syncedReads.clear();
      this.#emit({ type: "conversations", at: now });
      this.#emitAtMeIfChanged(now);
      return {
        ok: true,
        clearedCount,
        errorCode: null,
      };
    });
  }

  async search(
    query: string,
  ): Promise<{ pending: true; startedAt: number } | (DingTalkSearchResult & { pending: false })> {
    const trimmed = query.trim();
    if (!trimmed) {
      return {
        available: true,
        conversations: [],
        contacts: [],
        groups: [],
        messages: [],
        errorCode: null,
        pending: false,
      };
    }
    const now = this.#now();
    for (const [key, job] of this.#searches) {
      if (job.result && now - job.startedAt >= SEARCH_CACHE_MS) this.#searches.delete(key);
    }
    const existing = this.#searches.get(trimmed);
    if (existing) {
      this.#searches.delete(trimmed);
      this.#searches.set(trimmed, existing);
      return existing.result ?? { pending: true, startedAt: existing.startedAt };
    }
    const failed = (errorCode: string): DingTalkSearchResult => ({
      available: false,
      conversations: [],
      contacts: [],
      groups: [],
      messages: [],
      errorCode,
      pending: false,
    });
    if (this.#searches.size >= SEARCH_JOB_LIMIT) {
      const oldest = [...this.#searches].find(([, job]) => job.result);
      if (!oldest) return failed("search_busy");
      this.#searches.delete(oldest[0]);
    }
    const job: SearchJob = { startedAt: now, bytes: 0 };
    this.#searches.set(trimmed, job);
    const finish = (result: DingTalkSearchResult): void => {
      if (this.#searches.get(trimmed) !== job) return;
      const bytes = Buffer.byteLength(JSON.stringify(result));
      job.result = bytes <= SEARCH_CACHE_BYTES ? result : failed("search_result_too_large");
      job.bytes =
        bytes <= SEARCH_CACHE_BYTES ? bytes : Buffer.byteLength(JSON.stringify(job.result));
      let total = [...this.#searches.values()].reduce((sum, entry) => sum + entry.bytes, 0);
      for (const [key, entry] of this.#searches) {
        if (total <= SEARCH_CACHE_BYTES) break;
        if (entry === job || !entry.result) continue;
        total -= entry.bytes;
        this.#searches.delete(key);
      }
    };
    void this.#runSearch(trimmed).then(finish, (error: unknown) =>
      finish(failed(error instanceof SidecarError ? error.code : "search_failed")),
    );
    return { pending: true, startedAt: job.startedAt };
  }

  async #runSearch(query: string): Promise<DingTalkSearchResult> {
    const [list, groups, people, messages] = await Promise.all([
      this.conversations().catch(() => null),
      this.#client
        .searchGroups(query)
        .catch(() => ({ conversations: [], errorCode: "cli_failed" })),
      this.#client.searchPeople(query).catch(() => ({ people: [], errorCode: "cli_failed" })),
      this.#client.searchMessages({ query, days: SEARCH_WINDOW_DAYS, limit: 30 }).catch(() => ({
        messages: [],
        errorCode: "cli_failed",
      })),
    ]);
    const needle = query.toLocaleLowerCase();
    const local = (list?.conversations ?? []).filter(
      (row) =>
        row.title.toLocaleLowerCase().includes(needle) ||
        (row.preview ?? "").toLocaleLowerCase().includes(needle),
    );
    const personConversations = await mapLimit(people.people.slice(0, 6), 3, async (person) => {
      const info = await this.#client.conversationInfoForUser(person.openDingTalkId);
      return info
        ? {
            ...info,
            title: info.title || person.name,
            singleChat: true,
            memberCount: info.memberCount ?? 2,
          }
        : null;
    });
    const messageConversationIds = [
      ...new Set(messages.messages.map(({ conversationId }) => conversationId)),
    ];
    const messageConversations = await mapLimit(
      messageConversationIds.slice(0, 8),
      3,
      (conversationId) => this.#client.conversationInfo(conversationId),
    );
    const conversations: DingTalkConversation[] = [];
    const seen = new Set<string>();
    const push = (row: DingTalkConversation | null): void => {
      if (
        !row ||
        seen.has(row.conversationId) ||
        conversations.length >= MAX_SEARCH_CONVERSATIONS
      ) {
        return;
      }
      seen.add(row.conversationId);
      const liveRow = this.#live.row(row.conversationId);
      const recentRow = this.#recents.get(row.conversationId);
      const mergedMuted = liveRow ? liveRow.muted : (recentRow?.muted ?? row.muted);
      const mergedPinned = liveRow?.pinned ?? recentRow?.pinned ?? row.pinned;
      conversations.push({
        ...row,
        muted: mergedMuted,
        ...(mergedPinned !== undefined ? { pinned: mergedPinned } : {}),
      });
    };
    for (const row of local.filter((row) => row.singleChat)) push(row);
    for (const row of personConversations) push(row);
    for (const row of local.filter((row) => !row.singleChat)) push(row);
    for (const row of groups.conversations) push(row);
    for (const row of messageConversations) push(row);
    const titles = new Map(conversations.map((row) => [row.conversationId, row.title]));
    return {
      available:
        local.length > 0 ||
        groups.errorCode === null ||
        people.errorCode === null ||
        messages.errorCode === null,
      conversations,
      contacts: people.people.slice(0, 20).map((person, index) => ({
        name: person.name,
        conversationId: personConversations[index]?.conversationId ?? "",
      })),
      groups: groups.conversations.slice(0, 20),
      messages: messages.messages.slice(0, 50).map((message) => {
        const title = titles.get(message.conversationId);
        return {
          ...message,
          ...(title ? { conversationTitle: title } : {}),
        };
      }),
      errorCode: groups.errorCode ?? people.errorCode ?? messages.errorCode,
      pending: false,
    };
  }

  async members(conversationId: string): Promise<{
    available: boolean;
    members: { openDingTalkId: string; name: string }[];
    errorCode: string | null;
  }> {
    const cached = this.#live.members(conversationId, this.#now());
    if (cached) {
      return { available: true, members: cached.members, errorCode: null };
    }
    const live = await this.#client.members(conversationId);
    if (live.errorCode === null) {
      this.#live.applyMembers(conversationId, live.members, this.#now());
    }
    return {
      available: live.errorCode === null,
      members: live.members,
      errorCode: live.errorCode,
    };
  }

  async resolveDirectPeerId(conversationId: string): Promise<string | null> {
    const cachedPeer = this.#recents.peerId(conversationId);
    if (cachedPeer) return cachedPeer;
    const stored = this.#live.messages(conversationId, 40, this.#now());
    let peerId = stored?.messages.find((message) => !message.mine && message.senderId)?.senderId;
    if (!peerId) {
      const members = await this.members(conversationId).catch(() => null);
      const selfName = this.#lastAuth?.userName?.trim();
      const selfId = this.#lastAuth?.userId?.trim();
      peerId = members?.members.find(
        (member) =>
          member.openDingTalkId &&
          member.openDingTalkId !== selfId &&
          (!selfName || member.name !== selfName),
      )?.openDingTalkId;
    }
    if (peerId) {
      this.#recents.setPeerId(conversationId, peerId);
    }
    return peerId ?? null;
  }

  async sendMessage(input: {
    environmentId?: string;
    conversationId: string;
    text: string;
    mentions?: readonly { openDingTalkId: string; name: string }[];
    atAll?: boolean;
    imageUploadIds?: readonly string[];
    fileUploadIds?: readonly string[];
  }): Promise<DingTalkSendResult> {
    const trimmed = input.text.trim();
    const imageUploadIds = input.imageUploadIds ?? [];
    const fileUploadIds = input.fileUploadIds ?? [];

    if (imageUploadIds.length > MAX_IMAGES_PER_MESSAGE) {
      throw new SidecarError("too_many_images", "单条消息最多发送 3 张图片，请分批发送。", 400);
    }
    if (fileUploadIds.length > MAX_FILES_PER_SEND) {
      throw new SidecarError("too_many_files", "单次最多发送 10 个文件，请分批发送。", 400);
    }
    if (!trimmed && imageUploadIds.length === 0 && fileUploadIds.length === 0) {
      throw new SidecarError("invalid_request", "消息内容不能为空。", 400);
    }
    if (trimmed.length > 4_000) {
      throw new SidecarError("invalid_request", "消息内容不能超过 4000 字。", 400);
    }

    let claimedImages: StagedDingTalkUpload[] = [];
    let claimedFiles: StagedDingTalkUpload[] = [];
    const lockedIds = new Set<string>();

    if (imageUploadIds.length > 0 || fileUploadIds.length > 0) {
      const environmentId = input.environmentId?.trim() ?? "";
      if (!environmentId) {
        throw new SidecarError("invalid_request", '"environmentId" is required.', 400);
      }
      const imageSet = new Set(imageUploadIds);
      if (fileUploadIds.some((id) => imageSet.has(id))) {
        throw new SidecarError("invalid_upload", "附件标识重复或类型冲突。", 400);
      }
      if (imageUploadIds.length > 0) {
        claimedImages = await this.#uploads.claim({
          uploadIds: imageUploadIds,
          environmentId,
          conversationId: input.conversationId,
          kind: "image",
        });
        for (const item of claimedImages) lockedIds.add(item.uploadId);
      }
      if (fileUploadIds.length > 0) {
        try {
          claimedFiles = await this.#uploads.claim({
            uploadIds: fileUploadIds,
            environmentId,
            conversationId: input.conversationId,
            kind: "file",
          });
          for (const item of claimedFiles) lockedIds.add(item.uploadId);
        } catch (error) {
          this.#uploads.release([...lockedIds]);
          throw error;
        }
      }
    }

    try {
      const conversation = await this.conversation(input.conversationId);
      const singleChat = conversation?.singleChat === true;
      let target: { group: string } | { openDingTalkId: string };
      if (singleChat) {
        const peerId = await this.resolveDirectPeerId(input.conversationId);
        if (!peerId) {
          throw new SidecarError(
            "direct_target_not_found",
            "暂未获取到私聊对象的钉钉身份，请先刷新会话后重试。",
            400,
          );
        }
        target = { openDingTalkId: peerId };
      } else {
        target = { group: input.conversationId };
      }

      await this.#client.assertCanSend(target);

      let openTaskId: string | null = null;
      let firstErrorCode: string | null = null;
      let textSent = false;
      const sentImageUploadIds: string[] = [];
      const sentFileUploadIds: string[] = [];
      const failedItems: DingTalkSendFailedItem[] = [];
      let lastOptimisticAt = 0;

      if (trimmed.length > 0 || claimedImages.length > 0) {
        let content = trimmed;
        const atOpenDingTalkIds: string[] = [];
        let atAll = false;
        if (!singleChat && content.length > 0) {
          const seenIds = new Set<string>();
          for (const mention of input.mentions ?? []) {
            const id = mention.openDingTalkId.trim();
            const name = mention.name.trim();
            if (!id || !name || seenIds.has(id)) continue;
            const token = `@${name}`;
            if (!content.includes(token)) continue;
            content = content.split(token).join(`<@${id}>`);
            seenIds.add(id);
            atOpenDingTalkIds.push(id);
          }
          if (input.atAll === true || content.includes("@所有人")) {
            content = content.includes("@所有人")
              ? content.split("@所有人").join("<@all>")
              : `<@all> ${content}`;
            atAll = true;
          }
        }

        const imageLines = claimedImages.map((img) => `![图片](${img.filePath})`).join("\n");
        const finalContent =
          content && imageLines ? `${content}\n\n${imageLines}` : content || imageLines;

        const sent = await this.#client.sendMessage({
          target,
          content: finalContent,
          ...(atOpenDingTalkIds.length > 0 ? { atOpenDingTalkIds } : {}),
          ...(atAll ? { atAll: true } : {}),
          ...(claimedImages.length > 0 ? { timeoutSeconds: 60 } : {}),
        });

        if (!sent.ok) {
          const errorCode = sent.errorCode ?? "send_failed";
          if (trimmed.length > 0) {
            failedItems.push({ kind: "text", errorCode });
          }
          for (const img of claimedImages) {
            failedItems.push({ kind: "image", uploadId: img.uploadId, name: img.name, errorCode });
          }
          for (const file of claimedFiles) {
            failedItems.push({ kind: "file", uploadId: file.uploadId, name: file.name, errorCode });
          }
          return {
            ok: false,
            openTaskId: null,
            errorCode,
            textSent: false,
            sentImageUploadIds: [],
            sentFileUploadIds: [],
            failedItems,
          };
        }

        textSent = trimmed.length > 0;
        openTaskId = sent.openTaskId;

        if (claimedImages.length > 0) {
          const consumedImageIds = claimedImages.map((img) => img.uploadId);
          await this.#uploads.consume(consumedImageIds);
          for (const id of consumedImageIds) {
            lockedIds.delete(id);
            sentImageUploadIds.push(id);
          }
        }

        const now = this.#now();
        lastOptimisticAt = now;
        const optimistic: DingTalkMessage = {
          messageId: sent.openTaskId ? `local-send:${sent.openTaskId}` : `local-send:${now}`,
          conversationId: input.conversationId,
          senderName: this.#lastAuth?.userName?.trim() || "我",
          createdAt: now,
          text: trimmed,
          unsupported: false,
          mine: true,
          ...(claimedImages.length > 0
            ? {
                resources: claimedImages.map((img) => ({
                  kind: "image" as const,
                  name: img.name,
                  sizeBytes: img.sizeBytes,
                  resourceId: `local-image:${img.uploadId}`,
                  resourceIdType: "local",
                })),
              }
            : {}),
        };
        this.#live.applyEvent({
          message: optimistic,
          preview: previewOf(optimistic),
          title: conversation?.title ?? "",
          singleChat,
          atMe: false,
          now,
        });
        this.#live.markViewed(input.conversationId, now, now);
        this.#emit({ type: "message", conversationId: input.conversationId, at: now });
        this.#emitAtMeIfChanged(now);
      }

      for (let index = 0; index < claimedFiles.length; index += 1) {
        const file = claimedFiles[index]!;
        const fileSent = await this.#client.sendFileMessage({
          target,
          filePath: file.filePath,
        });
        if (!fileSent.ok) {
          const errorCode = fileSent.errorCode ?? "send_failed";
          firstErrorCode ??= errorCode;
          this.#uploads.release([file.uploadId]);
          lockedIds.delete(file.uploadId);
          failedItems.push({
            kind: "file",
            uploadId: file.uploadId,
            name: file.name,
            errorCode,
          });
          if (FATAL_SEND_ERROR_CODES.has(errorCode)) {
            for (const remaining of claimedFiles.slice(index + 1)) {
              this.#uploads.release([remaining.uploadId]);
              lockedIds.delete(remaining.uploadId);
              failedItems.push({
                kind: "file",
                uploadId: remaining.uploadId,
                name: remaining.name,
                errorCode,
              });
            }
            break;
          }
          continue;
        }

        await this.#uploads.consume([file.uploadId]);
        lockedIds.delete(file.uploadId);
        sentFileUploadIds.push(file.uploadId);
        openTaskId ??= fileSent.openTaskId;

        const fileNow = Math.max(this.#now(), lastOptimisticAt + 1);
        lastOptimisticAt = fileNow;
        const optimisticFile: DingTalkMessage = {
          messageId: `local-send:file:${file.uploadId}`,
          conversationId: input.conversationId,
          senderName: this.#lastAuth?.userName?.trim() || "我",
          createdAt: fileNow,
          text: "",
          unsupported: false,
          mine: true,
          resources: [
            {
              kind: "file",
              name: file.name,
              sizeBytes: file.sizeBytes,
              resourceId: `local-file:${file.uploadId}`,
              resourceIdType: "local",
            },
          ],
        };
        this.#live.applyEvent({
          message: optimisticFile,
          preview: previewOf(optimisticFile),
          title: conversation?.title ?? "",
          singleChat,
          atMe: false,
          now: fileNow,
        });
        this.#live.markViewed(input.conversationId, fileNow, fileNow);
        this.#emit({ type: "message", conversationId: input.conversationId, at: fileNow });
        this.#emitAtMeIfChanged(fileNow);
      }

      if (textSent || sentImageUploadIds.length > 0 || sentFileUploadIds.length > 0) {
        const sentAt = lastOptimisticAt || this.#now();
        await this.#recents.ensureLoaded(this.#lastAuth?.userId ?? null);
        this.#recents.recordSent({
          conversationId: input.conversationId,
          title: conversation?.title ?? "",
          singleChat,
          sentAt,
          ...(conversation ? { muted: conversation.muted } : {}),
          ...(conversation?.pinned !== undefined ? { pinned: conversation.pinned } : {}),
          ...(conversation?.groupType !== undefined ? { groupType: conversation.groupType } : {}),
          ...(conversation?.memberCount !== undefined
            ? { memberCount: conversation.memberCount }
            : {}),
          ...("openDingTalkId" in target ? { peerOpenDingTalkId: target.openDingTalkId } : {}),
        });
        this.#emit({ type: "conversations", at: sentAt });
        void this.#reconcileMessages(input.conversationId, 50);
      }

      return {
        ok: failedItems.length === 0,
        openTaskId,
        errorCode: failedItems.length === 0 ? null : (firstErrorCode ?? "send_failed"),
        textSent,
        sentImageUploadIds,
        sentFileUploadIds,
        failedItems,
      };
    } finally {
      if (lockedIds.size > 0) {
        this.#uploads.release([...lockedIds]);
      }
    }
  }

  prefetch(conversationIds: readonly string[]): { started: number } {
    let started = 0;
    for (const conversationId of [...new Set(conversationIds)].slice(0, 20)) {
      if (
        !conversationId ||
        this.#prefetchQueued.has(conversationId) ||
        this.#inflight.has(`live:messages:${conversationId}`)
      ) {
        continue;
      }
      this.#prefetchQueued.add(conversationId);
      this.#prefetchQueue.push(conversationId);
      started += 1;
    }
    this.#drainPrefetch();
    return { started };
  }

  #drainPrefetch(): void {
    while (!this.#disposed && this.#prefetchActive < 2 && this.#prefetchQueue.length > 0) {
      const conversationId = this.#prefetchQueue.shift();
      if (!conversationId) break;
      this.#prefetchActive += 1;
      void this.#reconcileMessages(conversationId, 20).finally(() => {
        this.#prefetchActive -= 1;
        this.#prefetchQueued.delete(conversationId);
        this.#drainPrefetch();
      });
    }
  }

  recordDispatch(message: DingTalkMessage, mark: DingTalkDispatchMark): void {
    if (this.#disposed) return;
    this.#live.recordDispatch(message, mark, this.#now());
  }

  restoreDispatchMarks(
    entries: readonly {
      readonly conversationId: string;
      readonly messageId: string;
      readonly marks: readonly DingTalkDispatchMark[];
    }[],
  ): void {
    if (this.#disposed) return;
    this.#live.restoreDispatchMarks(entries);
  }

  async dispose(): Promise<void> {
    this.#disposed = true;
    this.#listeners.clear();
    this.#live.clear();
    this.#recents.clear();
    this.#recentsAt = null;
    this.#searches.clear();
    this.#syncedReads.clear();
    this.#lastReconcileAttemptAt = null;
    await Promise.all([this.#uploads.dispose(), this.#client.stopEvents(), this.#recents.flush()]);
  }

  async #startEventsQuietly(): Promise<void> {
    try {
      await this.startEvents();
    } catch (error) {
      await this.#logger.warn("dingtalk_events_start_failed", {
        error: error instanceof Error ? error.message : "unknown",
      });
    }
  }

  #cachedConversations(): DingTalkConversation[] {
    const cutoff = this.#now() - UNREAD_WINDOW_MS;
    const rows: DingTalkConversation[] = [];
    for (const row of this.#live.rows()) {
      const active = this.#active.has(row.conversationId);
      const lastMessageAt = row.lastMessageAt ?? 0;
      const viewedAt = this.#live.viewedAt(row.conversationId);
      const unreadCount = active ? 0 : this.#live.effectiveUnreadCount(row.conversationId);
      if (lastMessageAt < cutoff) continue;
      if (!active && !(unreadCount > 0 && lastMessageAt > viewedAt)) continue;
      rows.push({
        ...row,
        unreadCount,
        atMe: row.atMe === true && !active && lastMessageAt > viewedAt,
      });
      if (rows.length >= UNREAD_LIMIT) break;
    }
    return rows;
  }

  #reconcileConversations(): Promise<void> {
    return this.#dedupe("live:unread", async () => {
      this.#lastReconcileAttemptAt = this.#now();
      this.#listState = { loading: true, error: null };
      const eventMark = this.#live.eventMark();
      const [unread, atMeResult] = await Promise.all([
        this.#client
          .unreadConversations(UNREAD_LIMIT)
          .catch(() => ({ conversations: [], errorCode: "dws_failed" })),
        this.#client
          .atMeHits(AT_ME_WINDOW_DAYS, UNREAD_LIMIT)
          .catch(() => ({ hits: [], errorCode: "dws_failed" })),
      ]);
      if (unread.errorCode !== null) {
        this.#noteLiveError(unread.errorCode);
        this.#listState = { loading: false, error: unread.errorCode };
        return;
      }
      const atMeAvailable = atMeResult.errorCode === null;
      const atMeHitsByConversation = new Map<string, (number | null)[]>();
      if (atMeAvailable) {
        for (const hit of atMeResult.hits) {
          const list = atMeHitsByConversation.get(hit.conversationId);
          if (list) list.push(hit.createdAt);
          else atMeHitsByConversation.set(hit.conversationId, [hit.createdAt]);
        }
      }
      const enriched = unread.conversations.map((row): DingTalkConversation => {
        if (row.unreadCount <= 0) {
          return { ...row, atMe: false };
        }
        if (!atMeAvailable) {
          return row;
        }
        const viewedAt = this.#live.viewedAt(row.conversationId);
        const hits = atMeHitsByConversation.get(row.conversationId);
        const hasAtMeHit =
          hits?.some((createdAt) =>
            createdAt === null
              ? viewedAt === 0 || (row.lastMessageAt ?? 0) > viewedAt
              : createdAt > viewedAt,
          ) ?? false;
        return hasAtMeHit ? { ...row, atMe: true } : row;
      });
      const now = this.#now();
      const changed = this.#live.applyConversations(enriched, {
        now,
        keep: [...this.#active],
        eventsAfter: eventMark,
      });
      this.#listState = { loading: false, error: null };
      if (changed) {
        this.#emit({ type: "conversations", at: now });
      }
      this.#emitAtMeIfChanged(now);
    }).catch(() => {
      this.#listState = { loading: false, error: "dws_failed" };
    });
  }

  #mergedRecents(): DingTalkConversation[] {
    const activeSet = this.#active;
    return this.#recents
      .list()
      .slice(0, RECENTS_LIMIT)
      .map((item): DingTalkConversation => {
        const liveRow = this.#live.row(item.conversationId);
        if (!liveRow) return item;
        const active = activeSet.has(item.conversationId);
        const unreadCount = active ? 0 : this.#live.effectiveUnreadCount(item.conversationId);
        const viewedAt = this.#live.viewedAt(item.conversationId);
        const lastMessageAt = Math.max(item.lastMessageAt ?? 0, liveRow.lastMessageAt ?? 0) || null;
        return {
          ...item,
          title: liveRow.title.trim() || item.title,
          singleChat: liveRow.singleChat || item.singleChat,
          unreadCount,
          lastMessageAt,
          muted: liveRow.muted,
          pinned: item.pinned === true || liveRow.pinned === true,
          atMe: liveRow.atMe === true && !active && (lastMessageAt ?? 0) > viewedAt,
          ...(liveRow.groupType !== undefined ? { groupType: liveRow.groupType } : {}),
          ...(liveRow.memberCount !== undefined ? { memberCount: liveRow.memberCount } : {}),
          ...(liveRow.preview !== undefined ? { preview: liveRow.preview } : {}),
        };
      });
  }

  #reconcileRecents(): Promise<void> {
    return this.#dedupe("live:recents", async () => {
      this.#recentsState = { loading: true, error: null };
      const muteMark = this.#muteSeq;
      let auth = this.#lastAuth;
      if (auth === null) {
        auth = await this.#client.authStatus(false).catch(() => null);
        if (auth) this.#lastAuth = auth;
      }
      if (!auth?.authenticated || !auth.userId) {
        this.#recentsState = { loading: false, error: auth?.errorCode ?? "not_logged_in" };
        return;
      }
      await this.#recents.ensureLoaded(auth.userId);
      const [sentResult, topResult] = await Promise.all([
        typeof this.#client.recentSentConversations === "function"
          ? this.#client
              .recentSentConversations(auth.userId, 50)
              .catch(() => ({ conversations: [], errorCode: "dws_failed" }))
          : Promise.resolve({ conversations: [], errorCode: "not_supported" }),
        typeof this.#client.topConversations === "function"
          ? this.#client
              .topConversations()
              .catch(() => ({ conversations: [], errorCode: "dws_failed" }))
          : Promise.resolve({ conversations: [], errorCode: "not_supported" }),
      ]);
      const sentOk = sentResult.errorCode === null;
      const topOk = topResult.errorCode === null;
      if (!sentOk && !topOk) {
        this.#noteLiveError(sentResult.errorCode ?? topResult.errorCode);
        this.#recentsState = {
          loading: false,
          error: sentResult.errorCode ?? topResult.errorCode ?? "dws_failed",
        };
        return;
      }

      const groupIdsToCheck: string[] = [];
      const topById = new Map(
        (topOk ? topResult.conversations : []).map((row) => [row.conversationId, row]),
      );
      if (sentOk) {
        for (const row of sentResult.conversations) {
          if (row.singleChat) continue;
          if (topById.has(row.conversationId)) continue;
          groupIdsToCheck.push(row.conversationId);
        }
      }
      const settingsResult =
        groupIdsToCheck.length > 0 && typeof this.#client.groupUserSettings === "function"
          ? await this.#client.groupUserSettings(groupIdsToCheck).catch(() => ({
              settings: new Map<string, { muted: boolean; pinned: boolean }>(),
              errorCode: "dws_failed",
            }))
          : {
              settings: new Map<string, { muted: boolean; pinned: boolean }>(),
              errorCode: null,
            };

      const filteredSettings = new Map<string, { muted: boolean; pinned: boolean }>();
      for (const [cid, setting] of settingsResult.settings) {
        const localMuteSeq = this.#mutedAtSeq.get(cid) ?? 0;
        if (localMuteSeq > muteMark) continue;
        filteredSettings.set(cid, setting);
      }
      const filteredPinned = topOk
        ? topResult.conversations.map((row) => {
            const localMuteSeq = this.#mutedAtSeq.get(row.conversationId) ?? 0;
            if (localMuteSeq > muteMark) {
              const currentMuted =
                this.#live.row(row.conversationId)?.muted ??
                this.#recents.get(row.conversationId)?.muted ??
                row.muted;
              return { ...row, muted: currentMuted };
            }
            return row;
          })
        : undefined;

      const changed = this.#recents.mergeRemote({
        userId: auth.userId,
        ...(sentOk ? { recentSent: sentResult.conversations } : {}),
        ...(filteredPinned !== undefined ? { pinned: filteredPinned } : {}),
        ...(filteredSettings.size > 0 ? { groupSettings: filteredSettings } : {}),
      });
      const now = this.#now();
      this.#recentsAt = now;
      this.#recentsState = { loading: false, error: null };
      if (changed) {
        this.#emit({ type: "conversations", at: now });
      }
    }).catch(() => {
      this.#recentsState = { loading: false, error: "dws_failed" };
    });
  }

  #reconcileMessages(conversationId: string, limit: number): Promise<void> {
    return this.#dedupe(`live:messages:${conversationId}`, async () => {
      this.#messageStates.delete(conversationId);
      if (this.#messageStates.size >= UNREAD_LIMIT * 4) {
        const oldest = this.#messageStates.keys().next().value;
        if (oldest !== undefined) this.#messageStates.delete(oldest);
      }
      this.#messageStates.set(conversationId, { loading: true, error: null });
      const muteMark = this.#muteSeq;
      const existing = this.#live.row(conversationId);
      const recentMeta = this.#recents.get(conversationId);
      const isKnownSingle = existing?.singleChat === true || recentMeta?.singleChat === true;
      const needGroupSettings = !isKnownSingle && existing === null;
      const [page, info, groupSettings] = await Promise.all([
        this.#client.messages({ conversationId, limit }).catch(() => null),
        existing && existing.memberCount !== undefined && existing.groupType !== undefined
          ? Promise.resolve(null)
          : this.#client.conversationInfo(conversationId).catch(() => null),
        needGroupSettings && typeof this.#client.groupUserSettings === "function"
          ? this.#client.groupUserSettings([conversationId]).catch(() => ({
              settings: new Map<string, { muted: boolean; pinned: boolean }>(),
              errorCode: "dws_failed",
            }))
          : Promise.resolve(null),
      ]);
      if (!page || page.errorCode !== null) {
        const errorCode = page?.errorCode ?? "dws_failed";
        this.#noteLiveError(errorCode);
        this.#messageStates.set(conversationId, { loading: false, error: errorCode });
        return;
      }
      this.#storeMessages(conversationId, page);
      const groupSetting = groupSettings?.settings.get(conversationId);
      const localMuteSeq = this.#mutedAtSeq.get(conversationId) ?? 0;
      const resolvedMuted =
        localMuteSeq > muteMark
          ? undefined
          : groupSetting !== undefined
            ? groupSetting.muted
            : existing === null && recentMeta !== null
              ? recentMeta.muted
              : undefined;
      if (info) {
        this.#live.applyDetails(
          [
            {
              ...info,
              ...(resolvedMuted !== undefined ? { muted: resolvedMuted } : {}),
              ...(groupSetting !== undefined ? { pinned: groupSetting.pinned } : {}),
            },
          ],
          { includeMuted: resolvedMuted !== undefined },
        );
      } else if (resolvedMuted !== undefined) {
        const currentRow = this.#live.row(conversationId);
        if (currentRow) {
          this.#live.applyDetails(
            [
              {
                ...currentRow,
                muted: resolvedMuted,
                ...(groupSetting !== undefined ? { pinned: groupSetting.pinned } : {}),
              },
            ],
            { includeMuted: true },
          );
        }
      }
      if (groupSetting && localMuteSeq <= muteMark) {
        this.#recents.applyGroupSettings(new Map([[conversationId, groupSetting]]));
      }
      const singleNow =
        info?.singleChat === true ||
        existing?.singleChat === true ||
        recentMeta?.singleChat === true;
      if (singleNow) {
        const normalized = this.#normalizeMessages(page.messages);
        const peerId = normalized.find((msg) => !msg.mine && msg.senderId)?.senderId;
        if (peerId) this.#recents.setPeerId(conversationId, peerId);
      }
      this.#messageStates.set(conversationId, { loading: false, error: null });
    }).catch(() => {
      this.#messageStates.set(conversationId, { loading: false, error: "dws_failed" });
    });
  }

  #storeMessages(
    conversationId: string,
    page: Awaited<ReturnType<DingTalkDwsClient["messages"]>>,
  ): boolean {
    const newest = page.messages[0];
    return this.#live.applyMessages({
      conversationId,
      messages: this.#normalizeMessages(page.messages),
      hasMore: page.hasMore,
      nextCursor: page.nextCursor,
      preview: newest ? previewOf(newest) : null,
      now: this.#now(),
    });
  }

  #noteLiveError(errorCode: string | null): void {
    if (!errorCode) return;
    if (/not[_ -]?logged|unauthenticated|unauthorized|login[_ -]?required|auth/iu.test(errorCode)) {
      this.#live.clear();
      this.#recents.clear({ removePersisted: true });
      this.#recentsAt = null;
      this.#syncedReads.clear();
      this.#lastReconcileAttemptAt = null;
      if (this.#lastAuth?.authenticated) {
        this.#lastAuth = { ...this.#lastAuth, authenticated: false, errorCode };
      }
      this.#emitAtMeIfChanged();
    }
  }

  #onEvent(record: DwsEventRecord): void {
    if (this.#disposed) return;
    const key = JSON.stringify([record.conversationId, record.messageId]);
    if (this.#seenEvents.has(key)) return;
    this.#seenEvents.add(key);
    if (this.#seenEvents.size > 4_000) {
      const oldest = this.#seenEvents.values().next().value;
      if (oldest !== undefined) this.#seenEvents.delete(oldest);
    }
    const selfName = this.#lastAuth?.userName?.trim();
    const atMe =
      record.atMe ||
      (record.kind === "group" &&
        Boolean(selfName) &&
        new RegExp(
          `@${selfName?.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}(?=[\\s（(：:,，。！？!?]|$)`,
          "u",
        ).test(record.text));
    const content = parseDingTalkMessageContent(record.text);
    const isMine =
      record.mine === true ||
      (!record.bot &&
        ((Boolean(this.#lastAuth?.userId) &&
          (record.senderId === this.#lastAuth?.userId ||
            record.senderUserId === this.#lastAuth?.userId)) ||
          (Boolean(selfName) && record.senderName.trim() === selfName)));
    const message: DingTalkMessage = {
      messageId: record.messageId,
      conversationId: record.conversationId,
      senderName: record.senderName || "未知成员",
      ...(record.senderId ? { senderId: record.senderId } : {}),
      createdAt: record.createdAt > 0 ? record.createdAt : this.#now(),
      text: content.text,
      unsupported: content.unsupported,
      mine: isMine,
      ...(record.bot ? { bot: true } : {}),
      ...(content.cardTitle ? { cardTitle: content.cardTitle } : {}),
      ...(content.card ? { card: content.card } : {}),
      ...(content.format === "markdown" ? { format: "markdown" as const } : {}),
    };
    const now = this.#now();
    this.#live.applyEvent({
      message,
      preview: previewOf(message),
      title: record.conversationTitle ?? (record.kind === "direct" ? record.senderName : ""),
      singleChat: record.kind === "direct",
      atMe,
      now,
    });
    this.#emit({ type: "message", conversationId: record.conversationId, at: now });
    this.#emitAtMeIfChanged(now);
  }

  #dedupe<T>(key: string, run: () => Promise<T>): Promise<T> {
    const active = this.#inflight.get(key) as Promise<T> | undefined;
    if (active) return active;
    const promise = run().finally(() => {
      if (this.#inflight.get(key) === promise) this.#inflight.delete(key);
    });
    this.#inflight.set(key, promise);
    return promise;
  }
}
