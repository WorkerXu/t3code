import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import type { DingTalkConversation } from "./types.ts";

const MAX_RECENT_ITEMS = 40;
const RECENTS_FILE_NAME = "dingtalk-recents.json";

export interface StoredRecentConversation {
  conversationId: string;
  title: string;
  singleChat: boolean;
  lastSentAt: number | null;
  lastMessageAt: number | null;
  muted: boolean;
  pinned: boolean;
  groupType?: string | null;
  memberCount?: number | null;
  peerOpenDingTalkId?: string | null;
}

interface PersistedRecentsPayload {
  readonly version: 1;
  readonly userId: string | null;
  readonly items: readonly StoredRecentConversation[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeStoredItem(value: unknown): StoredRecentConversation | null {
  if (!isRecord(value)) return null;
  const conversationId =
    typeof value.conversationId === "string" ? value.conversationId.trim() : "";
  if (!conversationId) return null;
  const title = typeof value.title === "string" ? value.title.trim() : "";
  const singleChat = value.singleChat === true;
  const lastSentAt =
    typeof value.lastSentAt === "number" &&
    Number.isFinite(value.lastSentAt) &&
    value.lastSentAt > 0
      ? Math.floor(value.lastSentAt)
      : null;
  const lastMessageAt =
    typeof value.lastMessageAt === "number" &&
    Number.isFinite(value.lastMessageAt) &&
    value.lastMessageAt > 0
      ? Math.floor(value.lastMessageAt)
      : lastSentAt;
  const muted = value.muted === true;
  const pinned = value.pinned === true;
  const groupType =
    typeof value.groupType === "string" && value.groupType.trim() ? value.groupType.trim() : null;
  const memberCount =
    typeof value.memberCount === "number" &&
    Number.isFinite(value.memberCount) &&
    value.memberCount >= 0
      ? Math.floor(value.memberCount)
      : null;
  const peerOpenDingTalkId =
    typeof value.peerOpenDingTalkId === "string" && value.peerOpenDingTalkId.trim()
      ? value.peerOpenDingTalkId.trim()
      : null;
  return {
    conversationId,
    title,
    singleChat,
    lastSentAt,
    lastMessageAt,
    muted,
    pinned,
    ...(groupType !== null ? { groupType } : {}),
    ...(memberCount !== null ? { memberCount } : {}),
    ...(peerOpenDingTalkId !== null ? { peerOpenDingTalkId } : {}),
  };
}

function compareRecentItems(
  left: StoredRecentConversation,
  right: StoredRecentConversation,
): number {
  const leftSent = left.lastSentAt ?? 0;
  const rightSent = right.lastSentAt ?? 0;
  if (leftSent !== rightSent) return rightSent - leftSent;
  if (left.pinned !== right.pinned) return left.pinned ? -1 : 1;
  return (right.lastMessageAt ?? 0) - (left.lastMessageAt ?? 0);
}

export class DingTalkRecentsStore {
  readonly #filePath: string | null;
  readonly #items = new Map<string, StoredRecentConversation>();
  #userId: string | null = null;
  #loaded = false;
  #loading: Promise<void> | null = null;
  #writeChain: Promise<void> = Promise.resolve();
  #persistSeq = 0;

  constructor(dataDir?: string | null) {
    this.#filePath = dataDir?.trim() ? path.join(dataDir.trim(), RECENTS_FILE_NAME) : null;
  }

  async ensureLoaded(userId: string | null): Promise<void> {
    if (!this.#loaded) {
      this.#loading ??= this.#loadFromDisk();
      await this.#loading;
    }
    const normalized = userId?.trim() || null;
    if (normalized !== null && this.#userId !== null && this.#userId !== normalized) {
      this.#items.clear();
      this.#userId = normalized;
      this.#schedulePersist();
    } else if (normalized !== null && this.#userId === null) {
      this.#userId = normalized;
    }
  }

  hasItems(): boolean {
    return this.#items.size > 0;
  }

  list(): DingTalkConversation[] {
    return [...this.#items.values()]
      .sort(compareRecentItems)
      .slice(0, MAX_RECENT_ITEMS)
      .map((item) => this.#toConversation(item));
  }

  get(conversationId: string): DingTalkConversation | null {
    const item = this.#items.get(conversationId);
    return item ? this.#toConversation(item) : null;
  }

  peerId(conversationId: string): string | null {
    return this.#items.get(conversationId)?.peerOpenDingTalkId ?? null;
  }

  recordSent(input: {
    readonly conversationId: string;
    readonly title?: string | null;
    readonly singleChat: boolean;
    readonly sentAt: number;
    readonly muted?: boolean | undefined;
    readonly pinned?: boolean | undefined;
    readonly groupType?: string | null | undefined;
    readonly memberCount?: number | null | undefined;
    readonly peerOpenDingTalkId?: string | null | undefined;
  }): boolean {
    const cid = input.conversationId.trim();
    if (!cid) return false;
    const prev = this.#items.get(cid);
    const next: StoredRecentConversation = {
      conversationId: cid,
      title: input.title?.trim() || prev?.title || "",
      singleChat: input.singleChat,
      lastSentAt: Math.max(prev?.lastSentAt ?? 0, input.sentAt),
      lastMessageAt: Math.max(prev?.lastMessageAt ?? 0, input.sentAt),
      muted: input.muted !== undefined ? input.muted : (prev?.muted ?? false),
      pinned: input.pinned !== undefined ? input.pinned : (prev?.pinned ?? false),
      ...(input.groupType !== undefined
        ? input.groupType !== null
          ? { groupType: input.groupType }
          : {}
        : prev?.groupType !== undefined
          ? { groupType: prev.groupType }
          : {}),
      ...(input.memberCount !== undefined
        ? input.memberCount !== null
          ? { memberCount: input.memberCount }
          : {}
        : prev?.memberCount !== undefined
          ? { memberCount: prev.memberCount }
          : {}),
      ...(input.peerOpenDingTalkId?.trim()
        ? { peerOpenDingTalkId: input.peerOpenDingTalkId.trim() }
        : prev?.peerOpenDingTalkId
          ? { peerOpenDingTalkId: prev.peerOpenDingTalkId }
          : {}),
    };
    const changed = JSON.stringify(prev ?? null) !== JSON.stringify(next);
    this.#items.set(cid, next);
    this.#trim();
    if (changed) this.#schedulePersist();
    return changed;
  }

  setPeerId(conversationId: string, peerOpenDingTalkId: string): void {
    const cid = conversationId.trim();
    const peer = peerOpenDingTalkId.trim();
    if (!cid || !peer) return;
    const prev = this.#items.get(cid);
    if (!prev || prev.peerOpenDingTalkId === peer) return;
    this.#items.set(cid, { ...prev, peerOpenDingTalkId: peer });
    this.#schedulePersist();
  }

  setMuted(conversationId: string, muted: boolean): boolean {
    const cid = conversationId.trim();
    const prev = this.#items.get(cid);
    if (!prev || prev.muted === muted) return false;
    this.#items.set(cid, { ...prev, muted });
    this.#schedulePersist();
    return true;
  }

  applyGroupSettings(settings: ReadonlyMap<string, { muted: boolean; pinned: boolean }>): boolean {
    let changed = false;
    for (const [conversationId, setting] of settings) {
      const prev = this.#items.get(conversationId);
      if (!prev) continue;
      if (prev.muted === setting.muted && prev.pinned === setting.pinned) continue;
      this.#items.set(conversationId, {
        ...prev,
        muted: setting.muted,
        pinned: setting.pinned,
      });
      changed = true;
    }
    if (changed) this.#schedulePersist();
    return changed;
  }

  mergeRemote(input: {
    readonly userId: string | null;
    readonly recentSent?: readonly DingTalkConversation[];
    readonly pinned?: readonly DingTalkConversation[];
    readonly groupSettings?: ReadonlyMap<string, { muted: boolean; pinned: boolean }>;
  }): boolean {
    const normalizedUser = input.userId?.trim() || null;
    let changed = false;
    if (normalizedUser !== null && this.#userId !== null && this.#userId !== normalizedUser) {
      this.#items.clear();
      changed = true;
    }
    if (normalizedUser !== null) {
      this.#userId = normalizedUser;
    }

    const beforeSnapshot = JSON.stringify(this.list());

    // If pinned list was freshly fetched, clear stale pinned flag on items no longer pinned
    if (input.pinned !== undefined) {
      const pinnedIds = new Set(input.pinned.map((row) => row.conversationId));
      for (const [cid, existing] of this.#items) {
        if (existing.pinned && !pinnedIds.has(cid)) {
          if (existing.lastSentAt === null) {
            this.#items.delete(cid);
          } else {
            this.#items.set(cid, { ...existing, pinned: false });
          }
        }
      }
      for (const row of input.pinned) {
        const prev = this.#items.get(row.conversationId);
        this.#items.set(row.conversationId, {
          conversationId: row.conversationId,
          title: row.title.trim() || prev?.title || "",
          singleChat: row.singleChat,
          lastSentAt: prev?.lastSentAt ?? null,
          lastMessageAt: Math.max(prev?.lastMessageAt ?? 0, row.lastMessageAt ?? 0) || null,
          muted: row.muted,
          pinned: true,
          ...(row.groupType !== undefined && row.groupType !== null
            ? { groupType: row.groupType }
            : prev?.groupType !== undefined
              ? { groupType: prev.groupType }
              : {}),
          ...(row.memberCount !== undefined && row.memberCount !== null
            ? { memberCount: row.memberCount }
            : prev?.memberCount !== undefined
              ? { memberCount: prev.memberCount }
              : {}),
          ...(prev?.peerOpenDingTalkId ? { peerOpenDingTalkId: prev.peerOpenDingTalkId } : {}),
        });
      }
    }

    if (input.recentSent !== undefined) {
      for (const row of input.recentSent) {
        const prev = this.#items.get(row.conversationId);
        const sentAt = Math.max(prev?.lastSentAt ?? 0, row.lastSentAt ?? row.lastMessageAt ?? 0);
        const lastMessageAt = Math.max(prev?.lastMessageAt ?? 0, row.lastMessageAt ?? 0, sentAt);
        this.#items.set(row.conversationId, {
          conversationId: row.conversationId,
          title: row.title.trim() || prev?.title || "",
          singleChat: row.singleChat,
          lastSentAt: sentAt > 0 ? sentAt : null,
          lastMessageAt: lastMessageAt > 0 ? lastMessageAt : null,
          muted: prev?.muted ?? row.muted,
          pinned: prev?.pinned ?? row.pinned === true,
          ...(row.groupType !== undefined && row.groupType !== null
            ? { groupType: row.groupType }
            : prev?.groupType !== undefined
              ? { groupType: prev.groupType }
              : {}),
          ...(row.memberCount !== undefined && row.memberCount !== null
            ? { memberCount: row.memberCount }
            : prev?.memberCount !== undefined
              ? { memberCount: prev.memberCount }
              : {}),
          ...(prev?.peerOpenDingTalkId ? { peerOpenDingTalkId: prev.peerOpenDingTalkId } : {}),
        });
      }
    }

    if (input.groupSettings) {
      for (const [cid, setting] of input.groupSettings) {
        const prev = this.#items.get(cid);
        if (!prev) continue;
        this.#items.set(cid, {
          ...prev,
          muted: setting.muted,
          pinned: setting.pinned,
        });
      }
    }

    this.#trim();
    const afterSnapshot = JSON.stringify(this.list());
    if (afterSnapshot !== beforeSnapshot) changed = true;
    if (changed) this.#schedulePersist();
    return changed;
  }

  clear(options: { readonly removePersisted?: boolean } = {}): void {
    this.#items.clear();
    this.#userId = null;
    if (options.removePersisted && this.#filePath) {
      this.#persistSeq += 1;
      const filePath = this.#filePath;
      this.#writeChain = this.#writeChain
        .then(async () => {
          await rm(filePath, { force: true }).catch(() => undefined);
        })
        .catch(() => undefined);
    }
  }

  async flush(): Promise<void> {
    await this.#writeChain;
  }

  #toConversation(item: StoredRecentConversation): DingTalkConversation {
    return {
      conversationId: item.conversationId,
      title: item.title,
      singleChat: item.singleChat,
      unreadCount: 0,
      lastMessageAt: item.lastMessageAt,
      lastSentAt: item.lastSentAt,
      muted: item.muted,
      pinned: item.pinned,
      ...(item.groupType !== undefined ? { groupType: item.groupType } : {}),
      ...(item.memberCount !== undefined ? { memberCount: item.memberCount } : {}),
    };
  }

  #trim(): void {
    if (this.#items.size <= MAX_RECENT_ITEMS) return;
    const sorted = [...this.#items.values()].sort(compareRecentItems);
    const keep = new Set(sorted.slice(0, MAX_RECENT_ITEMS).map((item) => item.conversationId));
    for (const cid of this.#items.keys()) {
      if (!keep.has(cid)) this.#items.delete(cid);
    }
  }

  async #loadFromDisk(): Promise<void> {
    this.#loaded = true;
    if (!this.#filePath) return;
    try {
      const raw = await readFile(this.#filePath, "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (!isRecord(parsed) || parsed.version !== 1) return;
      this.#userId =
        typeof parsed.userId === "string" && parsed.userId.trim() ? parsed.userId.trim() : null;
      const rows = Array.isArray(parsed.items) ? parsed.items : [];
      for (const row of rows) {
        const sanitized = sanitizeStoredItem(row);
        if (!sanitized) continue;
        if (!this.#items.has(sanitized.conversationId)) {
          this.#items.set(sanitized.conversationId, sanitized);
        }
      }
      this.#trim();
    } catch {
      // Ignore missing or corrupt cache file.
    }
  }

  #schedulePersist(): void {
    if (!this.#filePath) return;
    const filePath = this.#filePath;
    const seq = ++this.#persistSeq;
    const payload: PersistedRecentsPayload = {
      version: 1,
      userId: this.#userId,
      items: [...this.#items.values()].sort(compareRecentItems).slice(0, MAX_RECENT_ITEMS),
    };
    this.#writeChain = this.#writeChain
      .then(async () => {
        if (seq !== this.#persistSeq) return;
        await mkdir(path.dirname(filePath), { recursive: true });
        const tempPath = `${filePath}.${process.pid}.${seq}.tmp`;
        await writeFile(tempPath, `${JSON.stringify(payload, null, 2)}\n`, {
          encoding: "utf8",
          mode: 0o600,
        });
        await rename(tempPath, filePath);
      })
      .catch(() => undefined);
  }
}
