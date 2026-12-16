/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom OpenCLI conversation mention picker */
import {
  BotIcon,
  ExternalLinkIcon,
  MessagesSquareIcon,
  RefreshCwIcon,
  SearchIcon,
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
  fetchOpenCliConversations,
  type OpenCliConversationItemData,
  type OpenCliConversationProvider,
} from "../workbench/api";
import type { WorkbenchMentionChip } from "./workbenchMentionStore";

const DEFAULT_VISIBLE_LIMIT = 15;
const FETCH_POOL_LIMIT = 50;

function formatUpdatedAt(raw: string | null): string {
  if (!raw) return "";
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) return "";
  const date = new Date(ms);
  const now = new Date();
  const pad = (v: number) => String(v).padStart(2, "0");
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  if (sameDay) {
    return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  }
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function OpenCliConversationPicker({
  environmentId,
  provider,
  onSelect,
  onClose,
}: {
  readonly environmentId: string;
  readonly provider: OpenCliConversationProvider;
  readonly onSelect: (chips: readonly WorkbenchMentionChip[]) => void;
  readonly onClose: () => void;
}) {
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [items, setItems] = useState<readonly OpenCliConversationItemData[]>([]);
  const [filterQuery, setFilterQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const providerLabel = provider === "chatgpt" ? "ChatGPT" : "Gemini";
  const needle = filterQuery.trim().toLocaleLowerCase();
  const filteredItems = (
    needle
      ? items.filter(
          (item) =>
            item.title.toLocaleLowerCase().includes(needle) ||
            item.id.toLocaleLowerCase().includes(needle),
        )
      : items
  ).slice(0, DEFAULT_VISIBLE_LIMIT);
  const clampedActiveIndex =
    filteredItems.length === 0 ? 0 : Math.min(activeIndex, filteredItems.length - 1);

  const handleSelectItem = useStableCallback((item: OpenCliConversationItemData) => {
    onSelect([
      {
        sourceId: provider,
        itemId: `${provider}:${item.id}`,
        label: `${providerLabel} · ${item.title}`,
        sublabel: "由 Agent 按需读取",
        inlineOpenCliConversation: {
          provider,
          conversationId: item.id,
          title: item.title,
          url: item.url,
          updatedAt: item.updatedAt,
        },
      },
    ]);
    onClose();
  });

  const handleEscape = useStableCallback(() => {
    onClose();
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- captures Escape globally so the portaled OpenCLI conversation picker closes cleanly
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

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- focuses the search box when the OpenCLI conversation picker opens
  useEffect(() => {
    const focusTarget = () => {
      const target = inputRef.current ?? dialogRef.current;
      target?.focus({ preventScroll: true });
    };
    focusTarget();
    const rafId = window.requestAnimationFrame(focusTarget);
    return () => {
      window.cancelAnimationFrame(rafId);
    };
  }, []);

  const loadList = async (refresh = false) => {
    if (refresh) {
      setRefreshing(true);
    } else {
      setLoading(true);
    }
    setError(null);
    try {
      const res = await fetchOpenCliConversations(environmentId, provider, {
        limit: FETCH_POOL_LIMIT,
        refresh,
      });
      setItems(res.items);
      setActiveIndex(0);
    } catch (err) {
      setError(
        err instanceof WorkbenchApiError ? err.message : `拉取 ${providerLabel} 对话列表失败。`,
      );
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches recent ChatGPT/Gemini conversations from the local sidecar when the picker mounts
  useEffect(() => {
    let active = true;
    const controller = new AbortController();

    void fetchOpenCliConversations(environmentId, provider, {
      limit: FETCH_POOL_LIMIT,
      refresh: false,
      signal: controller.signal,
    })
      .then((res) => {
        if (!active) return;
        setItems(res.items);
        setActiveIndex(0);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (!active) return;
        setError(
          err instanceof WorkbenchApiError ? err.message : `拉取 ${providerLabel} 对话列表失败。`,
        );
        setLoading(false);
      });

    return () => {
      active = false;
      controller.abort();
    };
  }, [environmentId, provider, providerLabel]);

  return (
    <div
      data-opencli-conversation-picker={provider}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-xs"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={`选择 ${providerLabel} 对话`}
        tabIndex={-1}
        className="flex max-h-[80vh] w-full max-w-lg flex-col overflow-hidden rounded-xl border border-border bg-card shadow-2xl outline-none"
      >
        <div className="flex items-center justify-between gap-2 border-b border-border/70 px-4 py-3">
          <div className="flex min-w-0 items-center gap-2">
            {provider === "chatgpt" ? (
              <MessagesSquareIcon className="size-4 shrink-0 text-primary" />
            ) : (
              <BotIcon className="size-4 shrink-0 text-primary" />
            )}
            <div className="min-w-0">
              <div className="truncate text-sm font-semibold text-foreground">
                引用 {providerLabel} 历史对话
              </div>
              <div className="truncate text-2xs text-muted-foreground">
                默认显示最近 15 条，选中后仅注入读取指令，由 Agent 按需拉取正文
              </div>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <Button
              size="xs"
              variant="ghost"
              aria-label={`刷新 ${providerLabel} 对话列表`}
              data-opencli-picker-refresh=""
              disabled={loading || refreshing}
              onClick={() => void loadList(true)}
            >
              <RefreshCwIcon className={cn("size-3.5", refreshing && "animate-spin")} />
              <span>刷新</span>
            </Button>
            <Button size="icon-xs" variant="ghost" aria-label="关闭" onClick={onClose}>
              <XIcon className="size-4" />
            </Button>
          </div>
        </div>

        <div className="border-b border-border/60 px-4 py-2.5">
          <div className="flex items-center gap-2">
            <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" />
            <div className="min-w-0 flex-1">
              <Input
                ref={inputRef}
                size="sm"
                aria-label={`搜索 ${providerLabel} 对话`}
                data-opencli-picker-search=""
                value={filterQuery}
                onChange={(event) => {
                  setFilterQuery(event.target.value);
                  setActiveIndex(0);
                }}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing) return;
                  if (event.key === "ArrowDown") {
                    event.preventDefault();
                    setActiveIndex((prev) =>
                      filteredItems.length === 0 ? 0 : (prev + 1) % filteredItems.length,
                    );
                  } else if (event.key === "ArrowUp") {
                    event.preventDefault();
                    setActiveIndex((prev) =>
                      filteredItems.length === 0
                        ? 0
                        : (prev - 1 + filteredItems.length) % filteredItems.length,
                    );
                  } else if (event.key === "Enter" && filteredItems[clampedActiveIndex]) {
                    event.preventDefault();
                    handleSelectItem(filteredItems[clampedActiveIndex]!);
                  }
                }}
                placeholder={`搜索 ${providerLabel} 对话标题或 ID…`}
              />
            </div>
          </div>
        </div>

        <div className="flex min-h-48 flex-1 flex-col overflow-y-auto p-2">
          {loading ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-2 py-10 text-xs text-muted-foreground">
              <Spinner className="size-4" />
              <span>正在从日常 Chrome 读取 {providerLabel} 最近对话…</span>
            </div>
          ) : error ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 py-8 text-center">
              <div role="alert" className="text-xs leading-relaxed text-destructive">
                {error}
              </div>
              <Button size="xs" variant="outline" onClick={() => void loadList(true)}>
                <RefreshCwIcon className="size-3.5" />
                <span>重新拉取</span>
              </Button>
            </div>
          ) : filteredItems.length === 0 ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-1.5 py-10 text-center text-xs text-muted-foreground">
              <span>{needle ? "未找到匹配的对话" : `暂无可读的 ${providerLabel} 对话记录`}</span>
              {!needle ? (
                <span className="text-2xs">
                  请确认 Mac 的 Chrome 已登录 {providerLabel} 且至少有一条历史对话
                </span>
              ) : null}
            </div>
          ) : (
            <div
              role="listbox"
              aria-label={`${providerLabel} 对话列表`}
              className="flex flex-col gap-0.5"
            >
              {filteredItems.map((item, idx) => {
                const updatedLabel = formatUpdatedAt(item.updatedAt);
                const isActive = idx === clampedActiveIndex;
                return (
                  <div
                    key={item.id}
                    className={cn(
                      "flex items-center gap-1 rounded-lg transition-colors",
                      isActive ? "bg-accent" : "hover:bg-accent/60",
                    )}
                  >
                    <button
                      type="button"
                      role="option"
                      aria-selected={isActive}
                      data-opencli-conversation-option={item.id}
                      onMouseEnter={() => setActiveIndex(idx)}
                      onClick={() => handleSelectItem(item)}
                      className="flex min-w-0 flex-1 cursor-pointer items-center justify-between gap-2 px-3 py-2 text-left outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-xs font-medium text-foreground">
                          {item.title}
                        </div>
                        <div className="mt-0.5 flex items-center gap-2 text-2xs text-muted-foreground">
                          <span className="truncate font-mono">{item.id}</span>
                          {updatedLabel ? <span className="shrink-0">{updatedLabel}</span> : null}
                        </div>
                      </div>
                    </button>
                    <a
                      href={item.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      aria-label={`在浏览器打开 ${item.title}`}
                      className="mr-1.5 inline-flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-background hover:text-foreground"
                    >
                      <ExternalLinkIcon className="size-3.5" />
                    </a>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <div className="flex items-center justify-between border-t border-border/60 px-4 py-2 text-2xs text-muted-foreground">
          <span>
            {items.length > 0
              ? `显示 ${String(filteredItems.length)} / 共缓存 ${String(items.length)} 条`
              : "支持 ↑↓ 选择、Enter 引用、Esc 关闭"}
          </span>
          <span>点击条目即刻引用</span>
        </div>
      </div>
    </div>
  );
}
