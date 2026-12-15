/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom Slack mention picker */
import {
  ArrowLeftIcon,
  BotIcon,
  CheckIcon,
  HashIcon,
  LockIcon,
  MessageSquareTextIcon,
  RefreshCwIcon,
  UserIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Spinner } from "../../components/ui/spinner";
import { useStableCallback } from "../../hooks/useStableCallback";
import { cn } from "../../lib/utils";
import {
  WorkbenchApiError,
  fetchSlackConversations,
  fetchSlackMessages,
  fetchSlackStatus,
  type SlackConversationData,
  type SlackMessageData,
  type SlackPersonaKey,
  type SlackStatusData,
} from "../workbench/api";
import {
  encodeSlackChannelMentionItemId,
  encodeSlackMessageMentionItemId,
  encodeSlackThreadMentionItemId,
} from "../workbench-mentions/mentionItems";
import type { WorkbenchMentionChip } from "../workbench-mentions/workbenchMentionStore";
import { useSlackCompanionStore } from "./slackCompanionStore";
import {
  formatSlackConversationTitle,
  formatSlackPlainPreview,
  formatSlackTimestamp,
} from "./slackFormat";

function renderSlackConvIcon(conv: SlackConversationData) {
  if (conv.type === "im" || conv.type === "mpim") {
    return conv.isBot ? (
      <BotIcon className="size-3.5 shrink-0 text-primary" />
    ) : (
      <UserIcon className="size-3.5 shrink-0 text-muted-foreground" />
    );
  }
  if (conv.type === "private_channel") {
    return <LockIcon className="size-3.5 shrink-0 text-muted-foreground" />;
  }
  return <HashIcon className="size-3.5 shrink-0 text-muted-foreground" />;
}

export function SlackMentionPicker({
  environmentId,
  onSelect,
  onClose,
}: {
  readonly environmentId: string;
  readonly onSelect: (chips: readonly WorkbenchMentionChip[]) => void;
  readonly onClose: () => void;
}) {
  const [step, setStep] = useState<"conversations" | "messages">("conversations");
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<SlackStatusData | null>(null);
  const [conversations, setConversations] = useState<readonly SlackConversationData[]>([]);
  const [filterQuery, setFilterQuery] = useState("");

  const [selectedConv, setSelectedConv] = useState<SlackConversationData | null>(null);
  const [messages, setMessages] = useState<readonly SlackMessageData[]>([]);
  const [loadingMessages, setLoadingMessages] = useState(false);
  const [messagesError, setMessagesError] = useState<string | null>(null);
  const [pickedChips, setPickedChips] = useState<readonly WorkbenchMentionChip[]>([]);

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const filterInputRef = useRef<HTMLInputElement | null>(null);

  const handleEscape = useStableCallback(() => {
    if (step === "messages") {
      setStep("conversations");
      setSelectedConv(null);
      setPickedChips([]);
      setMessagesError(null);
    } else {
      onClose();
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- captures Escape globally so the portaled Slack mention picker closes or steps back cleanly
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      handleEscape();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [handleEscape]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- focuses the search input when the picker opens or returns to conversation list
  useEffect(() => {
    if (step !== "conversations" || !status?.configured) return;
    const focusTarget = () => {
      const target = filterInputRef.current ?? dialogRef.current;
      target?.focus({ preventScroll: true });
    };
    focusTarget();
    const rafId = window.requestAnimationFrame(focusTarget);
    return () => {
      window.cancelAnimationFrame(rafId);
    };
  }, [step, status?.configured]);

  const loadCatalog = async (refresh = false) => {
    if (refresh) {
      setRefreshing(true);
    } else {
      setLoading(true);
    }
    setError(null);
    try {
      const nextStatus = await fetchSlackStatus(environmentId);
      setStatus(nextStatus);
      if (nextStatus.configured) {
        const convRes = await fetchSlackConversations(environmentId, { refresh });
        setConversations(convRes.conversations);
      } else {
        setConversations([]);
      }
    } catch (err) {
      setError(err instanceof WorkbenchApiError ? err.message : "读取 Slack 会话列表失败。");
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads Slack connection status and conversation list when the picker mounts
  useEffect(() => {
    let active = true;
    const controller = new AbortController();

    void fetchSlackStatus(environmentId, controller.signal)
      .then(async (nextStatus) => {
        if (!active) return;
        setStatus(nextStatus);
        if (!nextStatus.configured) {
          setConversations([]);
          setLoading(false);
          return;
        }
        const convRes = await fetchSlackConversations(environmentId, {
          refresh: false,
          signal: controller.signal,
        });
        if (!active) return;
        setConversations(convRes.conversations);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (!active) return;
        setError(err instanceof WorkbenchApiError ? err.message : "读取 Slack 会话列表失败。");
        setLoading(false);
      });

    return () => {
      active = false;
      controller.abort();
    };
  }, [environmentId]);

  const openConversation = async (conv: SlackConversationData) => {
    setSelectedConv(conv);
    setStep("messages");
    setMessages([]);
    setPickedChips([]);
    setLoadingMessages(true);
    setMessagesError(null);
    try {
      const res = await fetchSlackMessages(environmentId, conv.id, { limit: 40 });
      setMessages(res.messages);
    } catch (err) {
      setMessagesError(err instanceof WorkbenchApiError ? err.message : "读取 Slack 消息失败。");
    } finally {
      setLoadingMessages(false);
    }
  };

  const insertWholeChannel = (conv: SlackConversationData) => {
    const title = formatSlackConversationTitle(conv);
    onSelect([
      {
        sourceId: "slack",
        itemId: encodeSlackChannelMentionItemId({
          channelId: conv.id,
          title,
          limit: 30,
        }),
        label: `Slack 频道：${title}`,
        sublabel: "近期消息只读上下文",
      },
    ]);
    onClose();
  };

  const toggleChip = (chip: WorkbenchMentionChip) => {
    setPickedChips((prev) =>
      prev.some((item) => item.itemId === chip.itemId)
        ? prev.filter((item) => item.itemId !== chip.itemId)
        : [...prev, chip],
    );
  };

  const hasChip = (itemId: string) => pickedChips.some((item) => item.itemId === itemId);

  const handleInsertPicked = () => {
    if (pickedChips.length === 0) return;
    onSelect(pickedChips);
    onClose();
  };

  const personaTagsForChannel = (channelId: string): readonly SlackPersonaKey[] => {
    const tags: SlackPersonaKey[] = [];
    if (status?.personas.muse.channelId === channelId) tags.push("muse");
    if (status?.personas.dot.channelId === channelId) tags.push("dot");
    return tags;
  };

  const needle = filterQuery.trim().toLocaleLowerCase();
  const orderedConversations = conversations
    .filter((conv) => {
      if (!needle) return true;
      const tags = personaTagsForChannel(conv.id);
      return (
        conv.displayName.toLocaleLowerCase().includes(needle) ||
        conv.name.toLocaleLowerCase().includes(needle) ||
        tags.some((tag) => tag.includes(needle))
      );
    })
    .toSorted((left, right) => {
      const leftPriority =
        (status?.personas.muse.channelId === left.id ? 2 : 0) +
        (status?.personas.dot.channelId === left.id ? 1 : 0);
      const rightPriority =
        (status?.personas.muse.channelId === right.id ? 2 : 0) +
        (status?.personas.dot.channelId === right.id ? 1 : 0);
      return rightPriority - leftPriority;
    });

  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-label="引用 Slack 线程或频道"
      tabIndex={-1}
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-background/70 p-4 backdrop-blur-xs"
    >
      <div className="flex max-h-[78vh] w-full max-w-xl flex-col rounded-xl border border-border bg-card shadow-xl">
        <div className="flex items-center justify-between border-b border-border px-4 py-2.5">
          <div className="flex min-w-0 items-center gap-2">
            {step === "messages" ? (
              <Button
                size="xs"
                variant="ghost"
                aria-label="返回 Slack 频道列表"
                onClick={() => {
                  setStep("conversations");
                  setSelectedConv(null);
                  setPickedChips([]);
                  setMessagesError(null);
                }}
              >
                <ArrowLeftIcon className="size-3.5" />
              </Button>
            ) : (
              <HashIcon className="size-4 shrink-0 text-primary" />
            )}
            <span className="truncate text-sm font-semibold text-foreground">
              {step === "conversations"
                ? "引用 Slack 线程或频道（只读）"
                : `选取消息或 Thread · ${selectedConv ? formatSlackConversationTitle(selectedConv) : ""}`}
            </span>
          </div>
          <Button size="xs" variant="ghost" aria-label="关闭 Slack 引用弹窗" onClick={onClose}>
            <XIcon className="size-4" />
          </Button>
        </div>

        {loading ? (
          <div className="flex items-center justify-center gap-2 p-8 text-xs text-muted-foreground">
            <Spinner className="size-4" />
            <span>正在加载 Slack 会话…</span>
          </div>
        ) : error ? (
          <div className="flex flex-col items-center gap-2 p-6 text-xs text-destructive">
            <span>{error}</span>
            <Button size="xs" variant="outline" onClick={() => void loadCatalog(false)}>
              重试
            </Button>
          </div>
        ) : !status?.configured ? (
          <div className="flex flex-col items-center gap-3 p-6 text-center text-xs">
            <div className="font-medium text-foreground">尚未配置 Slack 伴随聊</div>
            <p className="max-w-sm text-muted-foreground">
              请先在 Slack 伴随舱粘贴 User OAuth Token（xoxp-）并绑定 Muse / Dot，之后即可在 T3
              对话中只读引用任意频道与 Thread。
            </p>
            <Button
              size="xs"
              onClick={() => {
                onClose();
                useSlackCompanionStore.getState().openSettings();
              }}
            >
              打开 Slack 伴随舱去配置
            </Button>
          </div>
        ) : step === "conversations" ? (
          <>
            <div className="flex items-center gap-1.5 border-b border-border px-4 py-2">
              <div className="min-w-0 flex-1">
                <Input
                  ref={filterInputRef}
                  autoFocus
                  size="sm"
                  value={filterQuery}
                  onChange={(event) => setFilterQuery(event.target.value)}
                  placeholder="筛选 Muse / Dot、频道或私聊…"
                />
              </div>
              <Button
                size="xs"
                variant="outline"
                aria-label="刷新 Slack 会话列表"
                disabled={refreshing}
                onClick={() => void loadCatalog(true)}
              >
                <RefreshCwIcon className={cn("size-3.5", refreshing && "animate-spin")} />
              </Button>
            </div>
            <div className="flex-1 overflow-y-auto p-2">
              {orderedConversations.length === 0 ? (
                <div className="py-8 text-center text-xs text-muted-foreground">
                  未找到匹配的 Slack 会话
                </div>
              ) : (
                <div className="flex flex-col gap-1">
                  {orderedConversations.map((conv) => {
                    const personaTags = personaTagsForChannel(conv.id);
                    return (
                      <div
                        key={conv.id}
                        data-slack-picker-conv={conv.id}
                        className="flex items-center justify-between gap-2 rounded-lg border border-transparent px-3 py-2 text-xs transition-colors hover:border-border/60 hover:bg-accent/50"
                      >
                        <button
                          type="button"
                          onClick={() => void openConversation(conv)}
                          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left"
                        >
                          {renderSlackConvIcon(conv)}
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="truncate font-medium text-foreground">
                                {formatSlackConversationTitle(conv)}
                              </span>
                              {personaTags.map((tag) => (
                                <span
                                  key={tag}
                                  data-slack-pinned-badge={tag}
                                  className="inline-flex items-center gap-0.5 rounded-full bg-primary/15 px-1.5 py-0.5 text-3xs font-semibold text-primary"
                                >
                                  <BotIcon className="size-2.5" />
                                  <span>{tag === "muse" ? "Muse" : "Dot"}</span>
                                </span>
                              ))}
                            </div>
                            <div className="truncate text-2xs text-muted-foreground">
                              {conv.topic ??
                                (conv.type === "im"
                                  ? "私聊会话 · 点击浏览消息"
                                  : "频道 · 点击挑选具体消息或 Thread")}
                            </div>
                          </div>
                        </button>
                        <Button
                          size="xs"
                          variant="outline"
                          data-slack-pick-channel={conv.id}
                          onClick={() => insertWholeChannel(conv)}
                        >
                          引用近期频道
                        </Button>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </>
        ) : (
          <>
            <div className="flex items-center justify-between gap-2 border-b border-border/60 bg-muted/25 px-4 py-1.5 text-2xs text-muted-foreground">
              <span>点选单条消息，或直接点「选整串线程」引用完整 Thread</span>
              {selectedConv ? (
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => insertWholeChannel(selectedConv)}
                >
                  引用近期频道
                </Button>
              ) : null}
            </div>
            <div className="flex-1 overflow-y-auto p-2">
              {loadingMessages ? (
                <div className="flex items-center justify-center gap-2 py-8 text-xs text-muted-foreground">
                  <Spinner className="size-4" />
                  <span>正在加载消息…</span>
                </div>
              ) : messagesError ? (
                <div className="py-6 text-center text-xs text-destructive">{messagesError}</div>
              ) : messages.length === 0 ? (
                <div className="py-8 text-center text-xs text-muted-foreground">该会话暂无消息</div>
              ) : (
                <div className="flex flex-col gap-1">
                  {messages.map((msg) => {
                    const convTitle = selectedConv
                      ? formatSlackConversationTitle(selectedConv)
                      : msg.channelId;
                    const preview = formatSlackPlainPreview(msg.text, 40);
                    const messageItemId = encodeSlackMessageMentionItemId({
                      channelId: msg.channelId,
                      messageTs: msg.ts,
                      title: `${convTitle} · ${msg.senderName}`,
                    });
                    const messageChip: WorkbenchMentionChip = {
                      sourceId: "slack",
                      itemId: messageItemId,
                      label: `Slack：${convTitle}（${msg.senderName}）`,
                      ...(preview ? { sublabel: preview } : {}),
                    };
                    const threadItemId = encodeSlackThreadMentionItemId({
                      channelId: msg.channelId,
                      threadTs: msg.ts,
                      title: `${convTitle} Thread`,
                    });
                    const threadChip: WorkbenchMentionChip = {
                      sourceId: "slack",
                      itemId: threadItemId,
                      label: `Slack 线程：${convTitle}（${msg.replyCount} 条回复）`,
                      ...(preview ? { sublabel: preview } : {}),
                    };
                    const messageChecked = hasChip(messageItemId);
                    const threadChecked = hasChip(threadItemId);

                    return (
                      <div
                        key={msg.ts}
                        className={cn(
                          "flex items-start gap-2 rounded-lg border px-3 py-2 text-xs transition-colors",
                          messageChecked || threadChecked
                            ? "border-primary/50 bg-accent/60"
                            : "border-border/60 bg-background/70 hover:bg-accent/40",
                        )}
                      >
                        <button
                          type="button"
                          aria-pressed={messageChecked}
                          data-slack-pick-message={msg.ts}
                          onClick={() => toggleChip(messageChip)}
                          className="flex min-w-0 flex-1 cursor-pointer items-start gap-2 text-left"
                        >
                          <span
                            className={cn(
                              "mt-0.5 flex size-4 shrink-0 items-center justify-center rounded border",
                              messageChecked
                                ? "border-primary bg-primary text-primary-foreground"
                                : "border-border bg-card",
                            )}
                          >
                            {messageChecked ? <CheckIcon className="size-3" /> : null}
                          </span>
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5">
                              <span className="truncate font-medium text-foreground">
                                {msg.senderName}
                              </span>
                              <span className="shrink-0 text-2xs text-muted-foreground tabular-nums">
                                {formatSlackTimestamp(msg.createdAtMs)}
                              </span>
                            </div>
                            <div className="mt-0.5 line-clamp-2 text-muted-foreground">
                              {formatSlackPlainPreview(msg.text, 120) || "[非文本消息]"}
                            </div>
                          </div>
                        </button>
                        {msg.replyCount > 0 ? (
                          <Button
                            size="xs"
                            variant={threadChecked ? "secondary" : "outline"}
                            data-slack-pick-thread={msg.ts}
                            onClick={() => toggleChip(threadChip)}
                          >
                            <MessageSquareTextIcon className="size-3" />
                            <span>
                              {threadChecked
                                ? `已选线程（${msg.replyCount}）`
                                : `选整串线程（${msg.replyCount}）`}
                            </span>
                          </Button>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
            <div className="flex items-center justify-between border-t border-border px-4 py-2.5 text-xs">
              <span className="text-muted-foreground">已选 {pickedChips.length} 项</span>
              <div className="flex items-center gap-2">
                <Button size="xs" variant="ghost" onClick={onClose}>
                  取消
                </Button>
                <Button size="xs" disabled={pickedChips.length === 0} onClick={handleInsertPicked}>
                  插入引用
                </Button>
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
