/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom workbench DingTalk quick-send modal */
import { BellOffIcon, ExternalLinkIcon, PinIcon, SearchIcon, SendIcon, XIcon } from "lucide-react";
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";

import { Button } from "../../components/ui/button";
import { Spinner } from "../../components/ui/spinner";
import { stackedThreadToast, toastManager } from "../../components/ui/toast";
import {
  WorkbenchApiError,
  fetchDingTalkConversations,
  fetchDingTalkRecents,
  fetchDingTalkStatus,
  resolveWorkbenchLocalEnvironment,
  searchDingTalk,
  sendDingTalkMessage,
  type DingTalkConversationData,
} from "../workbench/api";
import { filterLocalConversations, mergeQuickSendTargets } from "./conversationGroups";

const AVATAR_PALETTES = [
  "bg-primary/15 text-primary",
  "bg-info/15 text-info",
  "bg-success/15 text-success",
  "bg-warning/15 text-warning",
  "bg-accent text-accent-foreground",
  "bg-destructive/15 text-destructive",
] as const;

const CJK_NAME_PATTERN = /^[\u3400-\u9fff]{2,4}$/u;

function hashText(value: string): number {
  let hash = 0;
  for (let i = 0; i < value.length; i += 1) {
    hash = (hash * 31 + value.charCodeAt(i)) | 0;
  }
  return Math.abs(hash);
}

function avatarColorClass(seed: string): string {
  return AVATAR_PALETTES[hashText(seed || "dt") % AVATAR_PALETTES.length] ?? AVATAR_PALETTES[0];
}

function avatarLabel(title: string, isPerson = false): string {
  const cleaned = title
    .replace(/[（(][^()（）]*[）)]$/u, "")
    .replace(/^[【[\s]+/u, "")
    .replace(/[】\]\s]+$/u, "")
    .trim();
  if (!cleaned) return "钉";
  const chars = Array.from(cleaned);
  if (isPerson && CJK_NAME_PATTERN.test(cleaned)) {
    return chars.slice(-2).join("");
  }
  return chars.slice(0, 2).join("");
}

function formatShortTime(ts: number | null): string {
  if (!ts) return "";
  const date = new Date(ts);
  const now = new Date();
  const pad = (v: number) => String(v).padStart(2, "0");
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  if (sameDay) {
    return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  }
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function formatDingTalkQuickSendShortcut(): string {
  const isMac =
    typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/i.test(navigator.platform ?? "");
  return isMac ? "⌥⇧D" : "Alt+Shift+D";
}

interface QuickSendCache {
  readonly envId: string;
  readonly recents: readonly DingTalkConversationData[];
  readonly unread: readonly DingTalkConversationData[];
  readonly selectedId: string | null;
}

function DingTalkQuickSendDialogContent({
  environmentId,
  initialCache,
  draftsByConv,
  onUpdateDraft,
  onUpdateCache,
  onClose,
  onOpenInDingTalk,
}: {
  readonly environmentId: string;
  readonly initialCache: QuickSendCache | null;
  readonly draftsByConv: Readonly<Record<string, string>>;
  readonly onUpdateDraft: (conversationId: string, value: string | null) => void;
  readonly onUpdateCache: (next: QuickSendCache) => void;
  readonly onClose: () => void;
  readonly onOpenInDingTalk: (conversationId?: string) => void;
}) {
  const cacheMatchesEnv = initialCache !== null && initialCache.envId === environmentId;
  const initialRecents = cacheMatchesEnv ? initialCache.recents : [];
  const initialUnread = cacheMatchesEnv ? initialCache.unread : [];
  const initialHasTargets = initialRecents.length > 0 || initialUnread.length > 0;

  const [resolvedEnvId, setResolvedEnvId] = useState<string | null>(null);
  const [loading, setLoading] = useState(!initialHasTargets);
  const [unavailable, setUnavailable] = useState<string | null>(null);
  const [unauthenticated, setUnauthenticated] = useState(false);
  const [recents, setRecents] = useState<readonly DingTalkConversationData[]>(initialRecents);
  const [unread, setUnread] = useState<readonly DingTalkConversationData[]>(initialUnread);
  const [searchText, setSearchText] = useState("");
  const [remoteSearching, setRemoteSearching] = useState(false);
  const [remoteResults, setRemoteResults] = useState<readonly DingTalkConversationData[] | null>(
    null,
  );
  const [selectedId, setSelectedId] = useState<string | null>(
    cacheMatchesEnv ? initialCache.selectedId : null,
  );
  const [sending, setSending] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const messageInputRef = useRef<HTMLTextAreaElement | null>(null);
  const searchEpochRef = useRef(0);
  const mountedEnvRef = useRef(environmentId);
  const selectedIdRef = useRef(selectedId);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads cached recents and unread targets when modal mounts and cancels on unmount
  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    const focusTimer = window.setTimeout(() => {
      searchInputRef.current?.focus();
    }, 0);

    const load = async () => {
      const localEnv = await resolveWorkbenchLocalEnvironment(environmentId);
      if (!active || controller.signal.aborted) return;
      if (!localEnv) {
        setResolvedEnvId(null);
        setUnavailable("快捷发钉钉仅在运行 Sidecar 的本机环境可用。");
        setLoading(false);
        return;
      }
      setResolvedEnvId(localEnv);
      try {
        const [statusRes, recentsRes, convsRes] = await Promise.all([
          fetchDingTalkStatus(localEnv, false, controller.signal),
          fetchDingTalkRecents(localEnv, { signal: controller.signal }).catch(() => null),
          fetchDingTalkConversations(localEnv, { signal: controller.signal }).catch(() => null),
        ]);
        if (!active || controller.signal.aborted) return;
        if (!statusRes.dws.installed || !statusRes.auth.authenticated) {
          setUnauthenticated(true);
          setLoading(false);
          return;
        }
        const nextRecents = recentsRes?.conversations ?? [];
        const nextUnread = convsRes?.conversations ?? [];
        setRecents(nextRecents);
        setUnread(nextUnread);
        const merged = mergeQuickSendTargets(nextRecents, nextUnread);
        const currentSelected = selectedIdRef.current;
        const nextSelected =
          currentSelected && merged.some((item) => item.conversationId === currentSelected)
            ? currentSelected
            : (merged[0]?.conversationId ?? null);
        selectedIdRef.current = nextSelected;
        setSelectedId(nextSelected);
        onUpdateCache({
          envId: environmentId,
          recents: nextRecents,
          unread: nextUnread,
          selectedId: nextSelected,
        });
      } catch (error) {
        if (!active || controller.signal.aborted) return;
        setErrorText(
          error instanceof WorkbenchApiError ? error.message : "加载最近会话失败，请稍后重试。",
        );
      }
      if (active) setLoading(false);
    };
    void load();

    return () => {
      active = false;
      window.clearTimeout(focusTimer);
      controller.abort();
      searchEpochRef.current += 1;
    };
  }, [environmentId, onUpdateCache]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes modal if active environment changes while mounted
  useEffect(() => {
    if (mountedEnvRef.current !== environmentId) {
      mountedEnvRef.current = environmentId;
      onClose();
    }
  }, [environmentId, onClose]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- captures Escape to close only the quick-send dialog
  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [onClose]);

  if (typeof document === "undefined") return null;

  const baseTargets = mergeQuickSendTargets(recents, unread);
  const trimmedQuery = searchText.trim();
  const visibleTargets =
    remoteResults !== null
      ? remoteResults
      : trimmedQuery
        ? filterLocalConversations(trimmedQuery, baseTargets, [])
        : baseTargets;

  const selectedTarget =
    visibleTargets.find((item) => item.conversationId === selectedId) ??
    baseTargets.find((item) => item.conversationId === selectedId) ??
    visibleTargets[0] ??
    null;
  const activeTargetId = selectedTarget?.conversationId ?? null;
  const activeDraft = activeTargetId ? (draftsByConv[activeTargetId] ?? "") : "";
  const shortcutLabel = formatDingTalkQuickSendShortcut();

  const handleRemoteSearch = async () => {
    if (!resolvedEnvId) return;
    const query = searchText.trim();
    if (!query) return;
    searchEpochRef.current += 1;
    const epoch = searchEpochRef.current;
    setRemoteSearching(true);
    setErrorText(null);
    try {
      for (let attempt = 0; attempt < 25; attempt += 1) {
        if (searchEpochRef.current !== epoch) return;
        const res = await searchDingTalk(resolvedEnvId, query);
        if (searchEpochRef.current !== epoch) return;
        if (!res.pending) {
          setRemoteResults(res.conversations);
          if (res.conversations.length > 0) {
            setSelectedId(res.conversations[0]!.conversationId);
          }
          setRemoteSearching(false);
          return;
        }
        await new Promise((resolve) => window.setTimeout(resolve, 350));
      }
      if (searchEpochRef.current === epoch) {
        setErrorText("搜索超时，请重试。");
      }
    } catch (error) {
      if (searchEpochRef.current === epoch) {
        setErrorText(error instanceof WorkbenchApiError ? error.message : "搜索失败，请重试。");
      }
    }
    if (searchEpochRef.current === epoch) setRemoteSearching(false);
  };

  const handleSelectTarget = (target: DingTalkConversationData) => {
    selectedIdRef.current = target.conversationId;
    setSelectedId(target.conversationId);
    setErrorText(null);
    onUpdateCache({
      envId: environmentId,
      recents,
      unread,
      selectedId: target.conversationId,
    });
    window.setTimeout(() => {
      messageInputRef.current?.focus();
    }, 0);
  };

  const handleSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "ArrowDown" && visibleTargets.length > 0) {
      event.preventDefault();
      const idx = visibleTargets.findIndex((item) => item.conversationId === activeTargetId);
      const next = visibleTargets[(idx + 1 + visibleTargets.length) % visibleTargets.length];
      if (next) setSelectedId(next.conversationId);
      return;
    }
    if (event.key === "ArrowUp" && visibleTargets.length > 0) {
      event.preventDefault();
      const idx = visibleTargets.findIndex((item) => item.conversationId === activeTargetId);
      const prev = visibleTargets[(idx - 1 + visibleTargets.length) % visibleTargets.length];
      if (prev) setSelectedId(prev.conversationId);
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      if (visibleTargets.length > 0 && selectedTarget) {
        setSelectedId(selectedTarget.conversationId);
        messageInputRef.current?.focus();
      } else if (trimmedQuery) {
        void handleRemoteSearch();
      }
    }
  };

  const handleSend = async () => {
    if (!resolvedEnvId || !selectedTarget || sending) return;
    const text = activeDraft.trim();
    if (!text) return;
    setSending(true);
    setErrorText(null);
    try {
      const result = await sendDingTalkMessage(resolvedEnvId, {
        conversationId: selectedTarget.conversationId,
        text,
      });
      if (!result.ok) {
        setErrorText("发送失败，请稍后重试。");
        setSending(false);
        return;
      }
      const targetTitle =
        selectedTarget.title || (selectedTarget.singleChat ? "私聊" : "未命名群聊");
      onUpdateDraft(selectedTarget.conversationId, null);
      const now = Date.now();
      const bumped: DingTalkConversationData = {
        ...selectedTarget,
        lastSentAt: now,
        lastMessageAt: Math.max(selectedTarget.lastMessageAt ?? 0, now),
      };
      const nextRecents = [
        bumped,
        ...recents.filter((item) => item.conversationId !== selectedTarget.conversationId),
      ];
      setRecents(nextRecents);
      onUpdateCache({
        envId: environmentId,
        recents: nextRecents,
        unread,
        selectedId: selectedTarget.conversationId,
      });
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: `已发送给 ${targetTitle}`,
          timeout: 3_000,
        }),
      );
      setSending(false);
      onClose();
    } catch (error) {
      setErrorText(
        error instanceof WorkbenchApiError ? error.message : "发送钉钉消息失败，请稍后重试。",
      );
      setSending(false);
    }
  };

  const handleMessageKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void handleSend();
    }
  };

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-background/70 p-4 pt-16 backdrop-blur-xs"
      data-dingtalk-quick-send-backdrop=""
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        aria-label="快捷发钉钉"
        aria-modal="true"
        className="flex w-full max-w-lg flex-col overflow-hidden rounded-xl border border-border bg-card text-foreground shadow-lg"
        data-dingtalk-quick-send-dialog=""
        role="dialog"
      >
        <div className="flex items-center justify-between gap-2 border-b border-border/70 px-4 py-3">
          <div className="flex items-center gap-2">
            <SendIcon className="size-4 text-primary" />
            <h2 className="text-sm font-semibold">快捷发钉钉</h2>
            <span className="rounded bg-muted px-1.5 py-0.5 text-2xs text-muted-foreground">
              {shortcutLabel}
            </span>
          </div>
          <Button aria-label="关闭快捷发钉钉" size="icon-xs" variant="ghost" onClick={onClose}>
            <XIcon className="size-3.5" />
          </Button>
        </div>

        {unavailable ? (
          <div className="px-4 py-8 text-center text-sm text-muted-foreground">{unavailable}</div>
        ) : unauthenticated ? (
          <div className="flex flex-col items-center gap-3 px-4 py-8 text-center">
            <p className="text-sm text-muted-foreground">钉钉尚未登录，请先前往钉钉页完成登录。</p>
            <Button
              size="sm"
              onClick={() => {
                onClose();
                onOpenInDingTalk();
              }}
            >
              前往钉钉页
            </Button>
          </div>
        ) : (
          <>
            <div className="flex items-center gap-2 border-b border-border/60 px-4 py-2.5">
              <div className="flex min-w-0 flex-1 items-center gap-1.5 rounded-lg border border-input bg-background px-2.5">
                {remoteSearching ? (
                  <Spinner size="xs" aria-hidden="true" className="shrink-0" />
                ) : (
                  <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" />
                )}
                <input
                  ref={searchInputRef}
                  type="text"
                  className="w-full min-w-0 bg-transparent py-1.5 text-xs text-foreground outline-none placeholder:text-muted-foreground"
                  placeholder="筛选最近发过的群或联系人，回车确认或搜索全部"
                  value={searchText}
                  onChange={(event) => {
                    const next = event.target.value;
                    setSearchText(next);
                    searchEpochRef.current += 1;
                    setRemoteSearching(false);
                    setRemoteResults(null);
                  }}
                  onKeyDown={handleSearchKeyDown}
                />
                {searchText ? (
                  <button
                    type="button"
                    aria-label="清空筛选"
                    className="shrink-0 text-muted-foreground hover:text-foreground"
                    onClick={() => {
                      searchEpochRef.current += 1;
                      setSearchText("");
                      setRemoteSearching(false);
                      setRemoteResults(null);
                      searchInputRef.current?.focus();
                    }}
                  >
                    <XIcon className="size-3.5" />
                  </button>
                ) : null}
              </div>
              {trimmedQuery ? (
                <Button
                  size="xs"
                  variant="outline"
                  disabled={remoteSearching}
                  onClick={() => void handleRemoteSearch()}
                >
                  搜索全部
                </Button>
              ) : null}
            </div>

            <div className="max-h-56 overflow-y-auto px-2 py-2" data-dingtalk-quick-send-list="">
              {loading && visibleTargets.length === 0 ? (
                <div className="flex items-center justify-center gap-2 py-6 text-xs text-muted-foreground">
                  <Spinner size="xs" aria-hidden="true" />
                  <span>正在加载最近联系…</span>
                </div>
              ) : visibleTargets.length === 0 ? (
                <div className="flex flex-col items-center gap-2 py-6 text-center text-xs text-muted-foreground">
                  <span>
                    {remoteResults !== null
                      ? "没有匹配的群聊或联系人"
                      : trimmedQuery
                        ? "最近联系中无匹配，点击搜索全部查找钉钉会话"
                        : "暂无最近联系，可直接输入姓名或群名搜索"}
                  </span>
                </div>
              ) : (
                <div className="space-y-0.5">
                  {visibleTargets.map((item) => {
                    const active = item.conversationId === activeTargetId;
                    const title = item.title || (item.singleChat ? "私聊" : "未命名群聊");
                    return (
                      <button
                        key={item.conversationId}
                        type="button"
                        data-quick-send-target={item.conversationId}
                        aria-pressed={active}
                        className={`flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors ${
                          active ? "bg-primary/12 text-foreground" : "hover:bg-accent/60"
                        }`}
                        onClick={() => handleSelectTarget(item)}
                      >
                        <div
                          className={`flex size-8 shrink-0 items-center justify-center rounded-lg text-xs font-semibold ${avatarColorClass(
                            item.conversationId,
                          )}`}
                        >
                          {avatarLabel(title, item.singleChat)}
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <span className="truncate text-sm font-medium text-foreground">
                              {title}
                            </span>
                            {item.pinned ? (
                              <PinIcon
                                aria-label="已置顶"
                                className="size-3 shrink-0 text-primary"
                              />
                            ) : null}
                            {item.muted ? (
                              <BellOffIcon
                                aria-label="已免打扰"
                                className="size-3 shrink-0 text-muted-foreground"
                              />
                            ) : null}
                            <span className="shrink-0 rounded bg-muted px-1 py-0 text-2xs text-muted-foreground">
                              {item.singleChat ? "单聊" : "群聊"}
                            </span>
                          </div>
                        </div>
                        <div className="flex shrink-0 items-center gap-2">
                          {item.unreadCount > 0 ? (
                            <span
                              className={`inline-flex min-w-4.5 items-center justify-center rounded-full px-1 text-3xs font-semibold leading-4 ${
                                item.muted
                                  ? "bg-muted-foreground/80 text-background"
                                  : "bg-destructive text-primary-foreground"
                              }`}
                            >
                              {item.unreadCount > 99 ? "99+" : item.unreadCount}
                            </span>
                          ) : null}
                          <span className="text-xs text-muted-foreground tabular-nums">
                            {formatShortTime(item.lastSentAt ?? item.lastMessageAt)}
                          </span>
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            {errorText ? (
              <div
                className="border-t border-destructive/30 bg-destructive/10 px-4 py-2 text-xs text-destructive"
                role="alert"
              >
                {errorText}
              </div>
            ) : null}

            <div className="border-t border-border/70 bg-muted/20 p-3">
              {selectedTarget ? (
                <div className="flex flex-col gap-2">
                  <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                    <span className="truncate">
                      发送给{" "}
                      <span className="font-medium text-foreground">
                        {selectedTarget.title ||
                          (selectedTarget.singleChat ? "私聊" : "未命名群聊")}
                      </span>
                    </span>
                    <span className="shrink-0 text-2xs">Enter 发送 · Shift+Enter 换行</span>
                  </div>
                  <textarea
                    ref={messageInputRef}
                    rows={3}
                    disabled={sending}
                    className="w-full resize-none rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground outline-none placeholder:text-muted-foreground focus:border-primary/60"
                    placeholder="输入钉钉消息…"
                    value={activeDraft}
                    onChange={(event) => {
                      onUpdateDraft(selectedTarget.conversationId, event.target.value);
                    }}
                    onKeyDown={handleMessageKeyDown}
                  />
                  <div className="flex items-center justify-between gap-2">
                    <Button
                      size="xs"
                      variant="ghost-muted"
                      disabled={sending}
                      onClick={() => {
                        onClose();
                        onOpenInDingTalk(activeTargetId ?? undefined);
                      }}
                    >
                      <ExternalLinkIcon className="mr-1 size-3.5" />
                      去钉钉查看
                    </Button>
                    <div className="flex items-center gap-2">
                      <Button size="xs" variant="ghost" disabled={sending} onClick={onClose}>
                        取消
                      </Button>
                      <Button
                        size="xs"
                        disabled={sending || !activeDraft.trim()}
                        onClick={() => void handleSend()}
                      >
                        {sending ? (
                          <Spinner size="xs" aria-hidden="true" className="mr-1" />
                        ) : (
                          <SendIcon className="mr-1 size-3.5" />
                        )}
                        {sending ? "发送中…" : "发送"}
                      </Button>
                    </div>
                  </div>
                </div>
              ) : (
                <div className="py-2 text-center text-xs text-muted-foreground">
                  请先选择要发送的群聊或联系人
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </div>,
    document.body,
  );
}

export function DingTalkQuickSendDialog({
  open,
  environmentId,
  onClose,
  onOpenInDingTalk,
}: {
  readonly open: boolean;
  readonly environmentId: string;
  readonly onClose: () => void;
  readonly onOpenInDingTalk: (conversationId?: string) => void;
}) {
  const [cache, setCache] = useState<QuickSendCache | null>(null);
  const [draftsByConv, setDraftsByConv] = useState<Readonly<Record<string, string>>>({});

  const handleUpdateDraft = (conversationId: string, value: string | null) => {
    setDraftsByConv((prev) => {
      if (value === null) {
        if (!(conversationId in prev)) return prev;
        const next = { ...prev };
        delete next[conversationId];
        return next;
      }
      return { ...prev, [conversationId]: value };
    });
  };

  if (!open) return null;

  return (
    <DingTalkQuickSendDialogContent
      draftsByConv={draftsByConv}
      environmentId={environmentId}
      initialCache={cache}
      onClose={onClose}
      onOpenInDingTalk={onOpenInDingTalk}
      onUpdateCache={setCache}
      onUpdateDraft={handleUpdateDraft}
    />
  );
}
