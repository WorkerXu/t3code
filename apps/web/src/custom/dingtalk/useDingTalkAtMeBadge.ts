import { useSyncExternalStore } from "react";

import {
  dingtalkStreamUrl,
  fetchDingTalkAtMeSummary,
  resolveWorkbenchLocalEnvironment,
  type DingTalkAtMeSummaryData,
  type DingTalkConversationData,
} from "../workbench/api";

const RECONNECT_DELAYS_MS = [5_000, 15_000, 30_000, 60_000] as const;
const RECONCILE_COOLDOWN_MS = 120_000;
const AT_ME_HINT_LIMIT = 10;

const EMPTY_SUMMARY: DingTalkAtMeSummaryData = {
  authenticated: false,
  count: 0,
  conversations: [],
};

function summarySignature(summary: DingTalkAtMeSummaryData): string {
  return JSON.stringify([
    summary.authenticated,
    summary.count,
    summary.directCount ?? 0,
    summary.atMeCount ?? 0,
    summary.conversations.map((item) => [
      item.conversationId,
      item.title,
      item.unreadCount,
      item.lastMessageAt,
      item.singleChat === true,
    ]),
  ]);
}

const EMPTY_SIGNATURE = summarySignature(EMPTY_SUMMARY);

function parseAtMeSummary(value: unknown): DingTalkAtMeSummaryData | null {
  if (typeof value !== "object" || value === null) return null;
  const rec = value as Record<string, unknown>;
  if (typeof rec.authenticated !== "boolean") return null;
  if (typeof rec.count !== "number" || !Number.isFinite(rec.count) || rec.count < 0) return null;
  if (!Array.isArray(rec.conversations)) return null;
  const conversations: DingTalkAtMeSummaryData["conversations"][number][] = [];
  for (const item of rec.conversations) {
    if (typeof item !== "object" || item === null) continue;
    const row = item as Record<string, unknown>;
    if (typeof row.conversationId !== "string" || typeof row.title !== "string") continue;
    const unreadCount =
      typeof row.unreadCount === "number" && Number.isFinite(row.unreadCount)
        ? Math.max(0, Math.floor(row.unreadCount))
        : 0;
    const lastMessageAt =
      typeof row.lastMessageAt === "number" && Number.isFinite(row.lastMessageAt)
        ? row.lastMessageAt
        : null;
    conversations.push({
      conversationId: row.conversationId,
      title: row.title,
      unreadCount,
      lastMessageAt,
      ...(typeof row.singleChat === "boolean" ? { singleChat: row.singleChat } : {}),
    });
    if (conversations.length >= AT_ME_HINT_LIMIT) break;
  }
  const directCount =
    typeof rec.directCount === "number" && Number.isFinite(rec.directCount) && rec.directCount >= 0
      ? Math.floor(rec.directCount)
      : undefined;
  const atMeCount =
    typeof rec.atMeCount === "number" && Number.isFinite(rec.atMeCount) && rec.atMeCount >= 0
      ? Math.floor(rec.atMeCount)
      : undefined;
  return {
    authenticated: rec.authenticated,
    count: Math.floor(rec.count),
    ...(directCount !== undefined ? { directCount } : {}),
    ...(atMeCount !== undefined ? { atMeCount } : {}),
    conversations,
  };
}

interface AtMeChannel {
  readonly environmentId: string;
  readonly listeners: Set<() => void>;
  snapshot: DingTalkAtMeSummaryData;
  signature: string;
  liveEventRevision: number;
  active: boolean;
  isLocalEnv: boolean;
  localCheckInflight: Promise<boolean> | null;
  source: EventSource | null;
  sourceCleanup: (() => void) | null;
  retryTimer: ReturnType<typeof setTimeout> | null;
  retryAttempt: number;
  pausedUnauthenticated: boolean;
  lastReconcileAt: number;
  fetchController: AbortController | null;
  visibilityHandler: (() => void) | null;
  onlineHandler: (() => void) | null;
}

const channels = new Map<string, AtMeChannel>();
const subscribeCache = new Map<string, (listener: () => void) => () => void>();

function noopSubscribe(): () => void {
  return () => undefined;
}

function getOrCreateChannel(environmentId: string): AtMeChannel {
  let channel = channels.get(environmentId);
  if (!channel) {
    channel = {
      environmentId,
      listeners: new Set(),
      snapshot: EMPTY_SUMMARY,
      signature: EMPTY_SIGNATURE,
      liveEventRevision: 0,
      active: false,
      isLocalEnv: false,
      localCheckInflight: null,
      source: null,
      sourceCleanup: null,
      retryTimer: null,
      retryAttempt: 0,
      pausedUnauthenticated: false,
      lastReconcileAt: 0,
      fetchController: null,
      visibilityHandler: null,
      onlineHandler: null,
    };
    channels.set(environmentId, channel);
  }
  return channel;
}

function isDocumentHidden(): boolean {
  return typeof document !== "undefined" && document.visibilityState === "hidden";
}

function applySummary(
  channel: AtMeChannel,
  summary: DingTalkAtMeSummaryData,
  options: { readonly bumpLiveRevision?: boolean } = {},
): void {
  if (options.bumpLiveRevision) {
    channel.liveEventRevision += 1;
  }
  const nextSig = summarySignature(summary);
  if (nextSig === channel.signature) return;
  channel.signature = nextSig;
  channel.snapshot = summary;
  for (const listener of channel.listeners) {
    listener();
  }
}

function clearRetryTimer(channel: AtMeChannel): void {
  if (channel.retryTimer !== null) {
    globalThis.clearTimeout(channel.retryTimer);
    channel.retryTimer = null;
  }
}

function abortFetch(channel: AtMeChannel): void {
  if (channel.fetchController !== null) {
    channel.fetchController.abort();
    channel.fetchController = null;
  }
}

function closeEventSource(channel: AtMeChannel): void {
  clearRetryTimer(channel);
  if (channel.sourceCleanup !== null) {
    channel.sourceCleanup();
    channel.sourceCleanup = null;
  }
  if (channel.source !== null) {
    channel.source.close();
    channel.source = null;
  }
}

async function fetchSummary(channel: AtMeChannel, reconcile: boolean): Promise<void> {
  if (!channel.active || !channel.isLocalEnv) return;
  abortFetch(channel);
  const controller = new AbortController();
  channel.fetchController = controller;
  const startRevision = channel.liveEventRevision;
  try {
    const summary = await fetchDingTalkAtMeSummary({
      environmentId: channel.environmentId,
      reconcile,
      signal: controller.signal,
    });
    if (channel.fetchController !== controller || !channel.active) return;
    if (channel.liveEventRevision !== startRevision) return;
    channel.pausedUnauthenticated = !summary.authenticated;
    applySummary(channel, summary);
  } catch {
    // Ignore transient fetch/abort failures; SSE reconnect handles recovery.
  } finally {
    if (channel.fetchController === controller) {
      channel.fetchController = null;
    }
  }
}

function scheduleReconnect(channel: AtMeChannel): void {
  if (!channel.active || !channel.isLocalEnv || isDocumentHidden()) return;
  if (channel.pausedUnauthenticated) return;
  if (channel.retryTimer !== null || channel.source !== null) return;
  const delay = RECONNECT_DELAYS_MS[Math.min(channel.retryAttempt, RECONNECT_DELAYS_MS.length - 1)];
  channel.retryAttempt += 1;
  channel.retryTimer = globalThis.setTimeout(() => {
    channel.retryTimer = null;
    connectEventSource(channel);
  }, delay);
}

function connectEventSource(channel: AtMeChannel): void {
  if (!channel.active || !channel.isLocalEnv || isDocumentHidden()) return;
  if (channel.source !== null) return;
  clearRetryTimer(channel);

  if (typeof EventSource === "undefined") {
    void fetchSummary(channel, false);
    return;
  }

  const source = new EventSource(dingtalkStreamUrl(channel.environmentId));
  channel.source = source;

  const onReady = (event: Event) => {
    if (channel.source !== source) return;
    channel.retryAttempt = 0;
    const raw = (event as MessageEvent<string>).data;
    try {
      const parsed = JSON.parse(raw) as { atMe?: unknown } | null;
      const summary = parseAtMeSummary(parsed?.atMe);
      if (summary) {
        channel.pausedUnauthenticated = !summary.authenticated;
        applySummary(channel, summary);
        return;
      }
    } catch {
      // Fall through to lightweight summary fetch for older sidecar builds.
    }
    void fetchSummary(channel, false);
  };

  const onAtMe = (event: Event) => {
    if (channel.source !== source) return;
    channel.retryAttempt = 0;
    const raw = (event as MessageEvent<string>).data;
    try {
      const summary = parseAtMeSummary(JSON.parse(raw));
      if (!summary) return;
      channel.pausedUnauthenticated = !summary.authenticated;
      applySummary(channel, summary, { bumpLiveRevision: true });
    } catch {
      // Ignore malformed SSE payload.
    }
  };

  const onError = () => {
    if (channel.source !== source) return;
    closeEventSource(channel);
    scheduleReconnect(channel);
  };

  source.addEventListener("ready", onReady);
  source.addEventListener("at-me", onAtMe);
  source.addEventListener("error", onError);
  channel.sourceCleanup = () => {
    source.removeEventListener("ready", onReady);
    source.removeEventListener("at-me", onAtMe);
    source.removeEventListener("error", onError);
  };
}

function ensureLocalAndConnect(channel: AtMeChannel): void {
  if (!channel.active) return;
  if (channel.isLocalEnv) {
    connectEventSource(channel);
    return;
  }
  if (channel.localCheckInflight !== null) return;
  const check = resolveWorkbenchLocalEnvironment(channel.environmentId)
    .then((resolved) => {
      const isLocal = resolved === channel.environmentId;
      channel.isLocalEnv = isLocal;
      if (isLocal && channel.active && !isDocumentHidden()) {
        connectEventSource(channel);
      }
      return isLocal;
    })
    .catch(() => false)
    .finally(() => {
      if (channel.localCheckInflight === check) {
        channel.localCheckInflight = null;
      }
    });
  channel.localCheckInflight = check;
}

function activateChannel(channel: AtMeChannel): void {
  if (channel.active) return;
  channel.active = true;

  if (typeof document !== "undefined") {
    const onVisibilityChange = () => {
      if (!channel.active) return;
      if (document.visibilityState === "hidden") {
        closeEventSource(channel);
        abortFetch(channel);
        return;
      }
      channel.pausedUnauthenticated = false;
      channel.retryAttempt = 0;
      if (!channel.isLocalEnv) {
        ensureLocalAndConnect(channel);
        return;
      }
      connectEventSource(channel);
      const now = Date.now();
      if (
        channel.snapshot.authenticated &&
        channel.snapshot.count > 0 &&
        now - channel.lastReconcileAt >= RECONCILE_COOLDOWN_MS
      ) {
        channel.lastReconcileAt = now;
        void fetchSummary(channel, true);
      }
    };
    channel.visibilityHandler = onVisibilityChange;
    document.addEventListener("visibilitychange", onVisibilityChange);
  }

  if (typeof window !== "undefined") {
    const onOnline = () => {
      if (!channel.active || isDocumentHidden()) return;
      channel.pausedUnauthenticated = false;
      channel.retryAttempt = 0;
      ensureLocalAndConnect(channel);
    };
    channel.onlineHandler = onOnline;
    window.addEventListener("online", onOnline);
  }

  ensureLocalAndConnect(channel);
}

function deactivateChannel(channel: AtMeChannel): void {
  if (!channel.active) return;
  channel.active = false;
  closeEventSource(channel);
  abortFetch(channel);
  if (channel.visibilityHandler !== null && typeof document !== "undefined") {
    document.removeEventListener("visibilitychange", channel.visibilityHandler);
    channel.visibilityHandler = null;
  }
  if (channel.onlineHandler !== null && typeof window !== "undefined") {
    window.removeEventListener("online", channel.onlineHandler);
    channel.onlineHandler = null;
  }
}

function disposeAllChannels(): void {
  for (const channel of channels.values()) {
    deactivateChannel(channel);
    channel.listeners.clear();
  }
  channels.clear();
  subscribeCache.clear();
}

function subscribeEnvironment(environmentId: string, listener: () => void): () => void {
  const channel = getOrCreateChannel(environmentId);
  channel.listeners.add(listener);
  if (channel.listeners.size === 1) {
    activateChannel(channel);
  }
  return () => {
    channel.listeners.delete(listener);
    if (channel.listeners.size === 0) {
      deactivateChannel(channel);
    }
  };
}

function getSubscribeForEnv(environmentId: string): (listener: () => void) => () => void {
  let subscribe = subscribeCache.get(environmentId);
  if (!subscribe) {
    subscribe = (listener: () => void) => subscribeEnvironment(environmentId, listener);
    subscribeCache.set(environmentId, subscribe);
  }
  return subscribe;
}

function getSnapshotForEnv(environmentId: string | null): DingTalkAtMeSummaryData {
  if (!environmentId) return EMPTY_SUMMARY;
  return channels.get(environmentId)?.snapshot ?? EMPTY_SUMMARY;
}

export function syncDingTalkAtMeFromConversations(
  conversations: readonly DingTalkConversationData[],
  environmentId?: string | null,
): void {
  const matches = conversations
    .filter((row) => row.unreadCount > 0 && (row.singleChat === true || row.atMe === true))
    .toSorted((left, right) => (right.lastMessageAt ?? 0) - (left.lastMessageAt ?? 0));
  const directCount = matches.filter((row) => row.singleChat === true).length;
  const atMeCount = matches.length - directCount;
  const summary: DingTalkAtMeSummaryData =
    matches.length === 0
      ? { authenticated: true, count: 0, conversations: [] }
      : {
          authenticated: true,
          count: matches.length,
          directCount,
          atMeCount,
          conversations: matches.slice(0, AT_ME_HINT_LIMIT).map((row) => ({
            conversationId: row.conversationId,
            title: row.title.trim(),
            unreadCount: row.unreadCount,
            lastMessageAt: row.lastMessageAt,
            singleChat: row.singleChat === true,
          })),
        };

  const targets = environmentId ? [getOrCreateChannel(environmentId)] : [...channels.values()];
  for (const channel of targets) {
    const wasPaused = channel.pausedUnauthenticated;
    channel.pausedUnauthenticated = false;
    applySummary(channel, summary, { bumpLiveRevision: true });
    if (wasPaused && channel.active && !isDocumentHidden()) {
      channel.retryAttempt = 0;
      ensureLocalAndConnect(channel);
    }
  }
}

export function resetDingTalkAtMeBadgeStoreForTests(): void {
  disposeAllChannels();
}

export function useDingTalkAtMeBadge(environmentId: string | null): DingTalkAtMeSummaryData {
  const subscribe = environmentId ? getSubscribeForEnv(environmentId) : noopSubscribe;
  const getSnapshot = () => getSnapshotForEnv(environmentId);
  return useSyncExternalStore(subscribe, getSnapshot, () => EMPTY_SUMMARY);
}

if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    disposeAllChannels();
  });
}
