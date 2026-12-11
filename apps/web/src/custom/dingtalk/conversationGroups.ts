import type { DingTalkConversationData } from "../workbench/api";

function isCollapsibleMutedGroup(conv: DingTalkConversationData): boolean {
  return !conv.singleChat && conv.muted === true && conv.atMe !== true;
}

export function splitUnreadConversations(conversations: readonly DingTalkConversationData[]): {
  readonly primary: readonly DingTalkConversationData[];
  readonly mutedGroups: readonly DingTalkConversationData[];
  readonly mutedUnreadTotal: number;
} {
  const primary: DingTalkConversationData[] = [];
  const mutedGroups: DingTalkConversationData[] = [];
  let mutedUnreadTotal = 0;
  for (const conv of conversations) {
    if (isCollapsibleMutedGroup(conv)) {
      mutedGroups.push(conv);
      mutedUnreadTotal += Math.max(0, conv.unreadCount);
    } else {
      primary.push(conv);
    }
  }
  return { primary, mutedGroups, mutedUnreadTotal };
}

export function selectDisplayRecents(
  recents: readonly DingTalkConversationData[],
  primaryUnread: readonly DingTalkConversationData[],
): readonly DingTalkConversationData[] {
  const primaryIds = new Set(primaryUnread.map((item) => item.conversationId));
  return recents.filter((item) => !primaryIds.has(item.conversationId));
}

export function mergeQuickSendTargets(
  recents: readonly DingTalkConversationData[],
  unread: readonly DingTalkConversationData[],
): readonly DingTalkConversationData[] {
  const unreadById = new Map(unread.map((item) => [item.conversationId, item]));
  const merged: DingTalkConversationData[] = [];
  const seen = new Set<string>();

  for (const item of recents) {
    if (!item.conversationId || seen.has(item.conversationId)) continue;
    seen.add(item.conversationId);
    const live = unreadById.get(item.conversationId);
    merged.push(
      live
        ? {
            ...item,
            title: live.title.trim() || item.title,
            unreadCount: live.unreadCount,
            muted: live.muted,
            ...(live.atMe !== undefined ? { atMe: live.atMe } : {}),
            lastMessageAt: Math.max(item.lastMessageAt ?? 0, live.lastMessageAt ?? 0) || null,
          }
        : item,
    );
  }

  const nonMutedUnread = unread.filter((item) => !isCollapsibleMutedGroup(item));
  const mutedUnread = unread.filter((item) => isCollapsibleMutedGroup(item));
  for (const item of [...nonMutedUnread, ...mutedUnread]) {
    if (!item.conversationId || seen.has(item.conversationId)) continue;
    seen.add(item.conversationId);
    merged.push(item);
  }

  return merged;
}

export function filterLocalConversations(
  query: string,
  primary: readonly DingTalkConversationData[],
  secondary: readonly DingTalkConversationData[],
): readonly DingTalkConversationData[] {
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return [];
  const matches: DingTalkConversationData[] = [];
  const seen = new Set<string>();
  const secondaryById = new Map(secondary.map((item) => [item.conversationId, item]));

  for (const item of primary) {
    if (!item.conversationId || seen.has(item.conversationId)) continue;
    const alt = secondaryById.get(item.conversationId);
    const combined: DingTalkConversationData = alt
      ? {
          ...alt,
          ...item,
          title: item.title.trim() || alt.title,
          ...(alt.pinned !== undefined && item.pinned === undefined ? { pinned: alt.pinned } : {}),
          ...(alt.lastSentAt !== undefined && item.lastSentAt === undefined
            ? { lastSentAt: alt.lastSentAt }
            : {}),
        }
      : item;
    if (
      combined.title.toLocaleLowerCase().includes(needle) ||
      (combined.preview ?? "").toLocaleLowerCase().includes(needle)
    ) {
      seen.add(combined.conversationId);
      matches.push(combined);
    }
  }

  for (const item of secondary) {
    if (!item.conversationId || seen.has(item.conversationId)) continue;
    if (
      item.title.toLocaleLowerCase().includes(needle) ||
      (item.preview ?? "").toLocaleLowerCase().includes(needle)
    ) {
      seen.add(item.conversationId);
      matches.push(item);
    }
  }

  return matches;
}
