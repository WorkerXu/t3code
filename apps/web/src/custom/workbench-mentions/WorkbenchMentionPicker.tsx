/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom workbench mention picker */
import { useNavigate } from "@tanstack/react-router";
import {
  AlertTriangleIcon,
  ArrowLeftIcon,
  BugIcon,
  CheckIcon,
  ClipboardPasteIcon,
  FileIcon,
  FileTextIcon,
  FilmIcon,
  GlobeIcon,
  ImageIcon,
  LibraryBigIcon,
  MessageSquareDotIcon,
  MusicIcon,
  RefreshCwIcon,
  SearchIcon,
  XIcon,
} from "lucide-react";
import { type ClipboardEvent, type RefObject, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Spinner } from "../../components/ui/spinner";
import { useStableCallback } from "../../hooks/useStableCallback";
import {
  WorkbenchApiError,
  cancelJarvisBugSearch,
  captureLibraryClip,
  fetchDingTalkConversations,
  fetchDingTalkMessages,
  fetchJarvisBugSearchStatus,
  fetchJarvisLastProject,
  fetchJarvisProjects,
  fetchLibraryStatus,
  fetchLibraryTree,
  previewJarvisBugs,
  primeDingTalkMentionMessages,
  primeJarvisBugDetail,
  rememberJarvisProject,
  scrapeWorkbenchWebpage,
  searchDingTalk,
  searchLibrary,
  startJarvisBugSearch,
  type DingTalkConversationData,
  type DingTalkMessageData,
  type JarvisBugData,
  type JarvisConditionData,
  type JarvisProjectData,
  type LibraryClipCaptureResponse,
  type LibraryClipMode,
  type LibraryFileEntry,
  type LibraryFolderEntry,
  type LibraryIndexState,
  type LibraryMediaType,
  type LibrarySearchHitData,
  type LibraryStatusData,
  type WebpageScrapeData,
} from "../workbench/api";
import {
  formatLibraryTimeRange,
  inferLibraryMediaType,
  libraryMediaTypeLabel,
} from "../library/libraryHelpers";
import {
  encodeDingTalkConversationItemId,
  encodeDingTalkMessagesItemId,
  encodeJarvisBugItemId,
  encodeLibraryFileMentionItemId,
  encodeLibraryPassageMentionItemId,
  encodeLibrarySnippetMentionItemId,
  encodeWebpageClipMentionItemId,
  encodeWebpageMentionItemId,
} from "./mentionItems";
import { McpToolMentionPicker } from "./McpToolMentionPicker";
import type { WorkbenchMentionChip } from "./workbenchMentionStore";

export interface WorkbenchMentionPickerProps {
  readonly source: "dingtalk" | "jarvis" | "webpage" | "library" | "mcp-tool";
  readonly environmentId: string;
  readonly projectId?: string | null | undefined;
  readonly threadId?: string | null | undefined;
  readonly driver?: string | null | undefined;
  readonly cwd?: string | null | undefined;
  readonly initialQuery?: string | undefined;
  readonly onSelect: (chips: readonly WorkbenchMentionChip[]) => void;
  readonly onClose: () => void;
}

let requestSeq = 0;

function makeRequestId(): string {
  requestSeq += 1;
  return `req-${Date.now()}-${requestSeq}`;
}

function usePickerWindowEscape(onEscape: () => void) {
  const handleEscape = useStableCallback(onEscape);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- captures Escape globally so the portaled picker closes even if focus has not entered the dialog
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
}

function useFocusPickerInput(
  dialogRef: RefObject<HTMLDivElement | null>,
  inputRef: RefObject<HTMLInputElement | HTMLTextAreaElement | null>,
  triggerKey: string,
) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- moves keyboard focus into the portaled picker input on mount and step changes
  useEffect(() => {
    if (!triggerKey) return;
    const focusTarget = (force: boolean) => {
      const target = inputRef.current ?? dialogRef.current;
      if (!target) return;
      if (!force && dialogRef.current?.contains(document.activeElement)) return;
      if (document.activeElement === target) return;
      target.focus({ preventScroll: true });
    };
    focusTarget(true);
    const rafId = window.requestAnimationFrame(() => {
      focusTarget(false);
    });
    return () => {
      window.cancelAnimationFrame(rafId);
    };
  }, [dialogRef, inputRef, triggerKey]);
}

export function WorkbenchMentionPicker({
  source,
  environmentId,
  projectId,
  threadId,
  driver,
  cwd,
  initialQuery,
  onSelect,
  onClose,
}: WorkbenchMentionPickerProps) {
  const content =
    source === "dingtalk" ? (
      <DingTalkMentionPicker
        key={environmentId}
        environmentId={environmentId}
        onSelect={onSelect}
        onClose={onClose}
      />
    ) : source === "webpage" ? (
      <WebpageMentionPicker
        key={`${environmentId}:${initialQuery ?? ""}`}
        environmentId={environmentId}
        initialQuery={initialQuery}
        onSelect={onSelect}
        onClose={onClose}
      />
    ) : source === "library" ? (
      <LibraryMentionPicker
        key={environmentId}
        environmentId={environmentId}
        onSelect={onSelect}
        onClose={onClose}
      />
    ) : source === "mcp-tool" ? (
      <McpToolMentionPicker
        key={`${environmentId}:${projectId ?? ""}:${threadId ?? ""}:${driver ?? ""}:${cwd ?? ""}:${initialQuery ?? ""}`}
        environmentId={environmentId}
        projectId={projectId}
        threadId={threadId}
        driver={driver}
        cwd={cwd}
        initialQuery={initialQuery}
        onSelect={onSelect}
        onClose={onClose}
      />
    ) : (
      <JarvisMentionPicker
        key={environmentId}
        environmentId={environmentId}
        onSelect={onSelect}
        onClose={onClose}
      />
    );
  return typeof document !== "undefined" ? createPortal(content, document.body) : content;
}

function DingTalkMentionPicker({
  environmentId,
  onSelect,
  onClose,
}: {
  readonly environmentId: string;
  readonly onSelect: (chips: readonly WorkbenchMentionChip[]) => void;
  readonly onClose: () => void;
}) {
  const [step, setStep] = useState<"conversations" | "messages">("conversations");
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [conversations, setConversations] = useState<readonly DingTalkConversationData[]>([]);
  const [activeIndex, setActiveIndex] = useState(0);

  const [selectedConv, setSelectedConv] = useState<DingTalkConversationData | null>(null);
  const [messages, setMessages] = useState<readonly DingTalkMessageData[]>([]);
  const [pickedMessageIds, setPickedMessageIds] = useState<readonly string[]>([]);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  useFocusPickerInput(dialogRef, searchInputRef, step);
  usePickerWindowEscape(() => {
    if (step === "messages") {
      setStep("conversations");
      setSelectedConv(null);
      setActiveIndex(0);
    } else {
      onClose();
    }
  });

  const loadInitialConversations = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetchDingTalkConversations(environmentId);
      setConversations(res.conversations);
      setActiveIndex(0);
    } catch (err) {
      setError(err instanceof WorkbenchApiError ? err.message : "读取钉钉会话失败。");
    }
    setLoading(false);
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads initial DingTalk conversations from the local sidecar when the picker opens
  useEffect(() => {
    let active = true;
    void fetchDingTalkConversations(environmentId)
      .then((res) => {
        if (!active) return;
        setConversations(res.conversations);
        setActiveIndex(0);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (!active) return;
        setError(err instanceof WorkbenchApiError ? err.message : "读取钉钉会话失败。");
        setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [environmentId]);

  const handleSearch = async () => {
    const q = query.trim();
    if (!q) {
      await loadInitialConversations();
      return;
    }
    setLoading(true);
    setError(null);
    try {
      for (let attempt = 0; attempt < 20; attempt += 1) {
        const res = await searchDingTalk(environmentId, q);
        if (!res.pending) {
          setConversations(res.conversations);
          setActiveIndex(0);
          setLoading(false);
          return;
        }
        await new Promise((resolve) => window.setTimeout(resolve, 350));
      }
      setError("搜索超时，请重试。");
    } catch (err) {
      setError(err instanceof WorkbenchApiError ? err.message : "搜索钉钉会话失败。");
    }
    setLoading(false);
  };

  const openConversationMessages = async (conv: DingTalkConversationData) => {
    setSelectedConv(conv);
    setStep("messages");
    setMessages([]);
    setPickedMessageIds([]);
    setActiveIndex(0);
    setLoading(true);
    setError(null);
    try {
      const res = await fetchDingTalkMessages(environmentId, conv.conversationId, { limit: 40 });
      setMessages(res.messages);
    } catch (err) {
      setError(err instanceof WorkbenchApiError ? err.message : "读取钉钉消息失败。");
    }
    setLoading(false);
  };

  const insertConversation = (conv: DingTalkConversationData) => {
    onSelect([
      {
        sourceId: "dingtalk",
        itemId: encodeDingTalkConversationItemId(conv.conversationId),
        label: `钉钉：${conv.title || (conv.singleChat ? "私聊" : "会话")}`,
      },
    ]);
    onClose();
  };

  const toggleMessage = (messageId: string) => {
    setPickedMessageIds((prev) =>
      prev.includes(messageId) ? prev.filter((id) => id !== messageId) : [...prev, messageId],
    );
  };

  const insertPickedMessages = () => {
    if (!selectedConv || pickedMessageIds.length === 0) return;
    void primeDingTalkMentionMessages(environmentId, {
      conversationId: selectedConv.conversationId,
      messageIds: pickedMessageIds,
      conversation: selectedConv,
      messages,
    }).catch(() => undefined);
    onSelect([
      {
        sourceId: "dingtalk",
        itemId: encodeDingTalkMessagesItemId(selectedConv.conversationId, pickedMessageIds),
        label: `钉钉：${selectedConv.title || "会话"}（${pickedMessageIds.length} 条消息）`,
      },
    ]);
    onClose();
  };

  const handleKeyDown = (event: React.KeyboardEvent) => {
    const listLen = step === "conversations" ? conversations.length : messages.length;
    if (listLen === 0) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActiveIndex((prev) => (prev + 1) % listLen);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveIndex((prev) => (prev - 1 + listLen) % listLen);
    } else if (event.key === " " && step === "messages") {
      event.preventDefault();
      const target = messages[activeIndex];
      if (target) toggleMessage(target.messageId);
    } else if (event.key === "Enter" && event.target instanceof HTMLInputElement === false) {
      event.preventDefault();
      if (step === "conversations") {
        const conv = conversations[activeIndex];
        if (conv) void openConversationMessages(conv);
      } else if (pickedMessageIds.length > 0) {
        insertPickedMessages();
      } else {
        const target = messages[activeIndex];
        if (target && selectedConv) {
          void primeDingTalkMentionMessages(environmentId, {
            conversationId: selectedConv.conversationId,
            messageIds: [target.messageId],
            conversation: selectedConv,
            messages,
          }).catch(() => undefined);
          onSelect([
            {
              sourceId: "dingtalk",
              itemId: encodeDingTalkMessagesItemId(selectedConv.conversationId, [target.messageId]),
              label: `钉钉：${selectedConv.title || "会话"}（1 条消息）`,
            },
          ]);
          onClose();
        }
      }
    }
  };

  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-label="选择钉钉会话或消息"
      tabIndex={-1}
      onKeyDown={handleKeyDown}
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-background/70 p-4 backdrop-blur-xs"
    >
      <div className="flex max-h-[75vh] w-full max-w-xl flex-col rounded-xl border border-border bg-card shadow-xl">
        <div className="flex items-center justify-between border-b border-border px-4 py-2.5">
          <div className="flex items-center gap-2">
            {step === "messages" ? (
              <Button
                size="xs"
                variant="ghost"
                onClick={() => {
                  setStep("conversations");
                  setSelectedConv(null);
                  setActiveIndex(0);
                }}
              >
                <ArrowLeftIcon className="size-3.5" />
              </Button>
            ) : (
              <MessageSquareDotIcon className="size-4 text-primary" />
            )}
            <span className="text-sm font-semibold">
              {step === "conversations"
                ? "引用钉钉会话或消息"
                : `选择消息 · ${selectedConv?.title || "钉钉会话"}`}
            </span>
          </div>
          <Button size="xs" variant="ghost" onClick={onClose}>
            <XIcon className="size-4" />
          </Button>
        </div>

        {step === "conversations" ? (
          <>
            <div className="flex items-center gap-1.5 border-b border-border px-4 py-2">
              <Input
                ref={searchInputRef}
                autoFocus
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    void handleSearch();
                  }
                }}
                placeholder="输入群名或联系人回车搜索…"
                size="sm"
              />
              <Button size="xs" variant="outline" onClick={() => void handleSearch()}>
                <SearchIcon className="size-3.5" />
              </Button>
            </div>
            <div className="flex-1 overflow-y-auto p-2">
              {loading ? (
                <div className="p-4 text-center text-xs text-muted-foreground">
                  正在加载钉钉会话…
                </div>
              ) : error ? (
                <div className="flex flex-col items-center gap-2 p-4 text-xs text-destructive">
                  <span>{error}</span>
                  <Button
                    size="xs"
                    variant="outline"
                    onClick={() => void loadInitialConversations()}
                  >
                    重试
                  </Button>
                </div>
              ) : conversations.length === 0 ? (
                <div className="p-4 text-center text-xs text-muted-foreground">
                  暂无会话，请在上方输入关键字搜索
                </div>
              ) : (
                conversations.map((conv, index) => (
                  <div
                    key={conv.conversationId}
                    className={`flex items-center justify-between gap-2 rounded-lg px-3 py-2 text-xs ${
                      index === activeIndex
                        ? "bg-accent text-accent-foreground"
                        : "hover:bg-accent/50"
                    }`}
                  >
                    <button
                      type="button"
                      className="min-w-0 flex-1 text-left"
                      onClick={() => void openConversationMessages(conv)}
                    >
                      <div className="truncate font-medium">
                        {conv.title || (conv.singleChat ? "私聊" : "未命名群聊")}
                      </div>
                      <div className="truncate text-muted-foreground">
                        {conv.preview ?? (conv.singleChat ? "单聊" : "群聊")}
                      </div>
                    </button>
                    <Button size="xs" variant="outline" onClick={() => insertConversation(conv)}>
                      引用整段会话
                    </Button>
                  </div>
                ))
              )}
            </div>
          </>
        ) : (
          <>
            <div className="flex-1 overflow-y-auto p-2">
              {loading ? (
                <div className="p-4 text-center text-xs text-muted-foreground">正在加载消息…</div>
              ) : error ? (
                <div className="p-4 text-center text-xs text-destructive">{error}</div>
              ) : messages.length === 0 ? (
                <div className="p-4 text-center text-xs text-muted-foreground">该会话暂无消息</div>
              ) : (
                messages.map((msg, index) => {
                  const checked = pickedMessageIds.includes(msg.messageId);
                  return (
                    <button
                      key={msg.messageId}
                      type="button"
                      className={`flex w-full items-start gap-2 rounded-lg px-3 py-2 text-left text-xs ${
                        index === activeIndex
                          ? "bg-accent text-accent-foreground"
                          : "hover:bg-accent/50"
                      }`}
                      onClick={() => toggleMessage(msg.messageId)}
                    >
                      <span
                        className={`mt-0.5 flex size-4 shrink-0 items-center justify-center rounded border ${
                          checked
                            ? "border-primary bg-primary text-primary-foreground"
                            : "border-border bg-background"
                        }`}
                      >
                        {checked ? <CheckIcon className="size-3" /> : null}
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="font-medium">{msg.senderName}</div>
                        <div className="line-clamp-2 text-muted-foreground">
                          {msg.text || "[非文本消息]"}
                        </div>
                      </div>
                    </button>
                  );
                })
              )}
            </div>
            <div className="flex items-center justify-between border-t border-border px-4 py-2.5 text-xs">
              <span className="text-muted-foreground">
                已选 {pickedMessageIds.length} 条（Space 多选，Esc 返回）
              </span>
              <Button
                size="xs"
                disabled={pickedMessageIds.length === 0}
                onClick={insertPickedMessages}
              >
                插入引用
              </Button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

interface JarvisPickerCacheEntry {
  readonly projects: readonly JarvisProjectData[];
  readonly userId: number | null;
  readonly lastProject: JarvisProjectData | null;
}

const jarvisPickerCache = new Map<string, JarvisPickerCacheEntry>();

function JarvisMentionPicker({
  environmentId,
  onSelect,
  onClose,
}: {
  readonly environmentId: string;
  readonly onSelect: (chips: readonly WorkbenchMentionChip[]) => void;
  readonly onClose: () => void;
}) {
  const navigate = useNavigate();
  const initialCache = jarvisPickerCache.get(environmentId) ?? null;
  const [step, setStep] = useState<"projects" | "bugs">("projects");
  const [loading, setLoading] = useState(initialCache === null);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [needsSetup, setNeedsSetup] = useState(false);
  const [userId, setUserId] = useState<number | null>(initialCache?.userId ?? null);
  const [projects, setProjects] = useState<readonly JarvisProjectData[]>(
    initialCache?.projects ?? [],
  );
  const [projectFilter, setProjectFilter] = useState("");
  const [lastProject, setLastProject] = useState<JarvisProjectData | null>(
    initialCache?.lastProject ?? null,
  );
  const [activeIndex, setActiveIndex] = useState(0);

  const [selectedProject, setSelectedProject] = useState<JarvisProjectData | null>(null);
  const [bugQuery, setBugQuery] = useState("");
  const [conditions, setConditions] = useState<readonly JarvisConditionData[]>([]);
  const [omittedKeys, setOmittedKeys] = useState<readonly string[]>([]);
  const [bugs, setBugs] = useState<readonly JarvisBugData[]>([]);
  const [pickedBugIds, setPickedBugIds] = useState<readonly number[]>([]);
  const [searchingBugs, setSearchingBugs] = useState(false);

  const activeRequestIdRef = useRef<string | null>(null);
  const mountedRef = useRef(true);
  const projectLoadSeqRef = useRef(0);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const projectFilterInputRef = useRef<HTMLInputElement | null>(null);
  const bugQueryInputRef = useRef<HTMLInputElement | null>(null);

  const cancelActiveSearch = () => {
    const reqId = activeRequestIdRef.current;
    if (!reqId) return;
    activeRequestIdRef.current = null;
    void cancelJarvisBugSearch(environmentId, reqId).catch(() => undefined);
  };

  useFocusPickerInput(
    dialogRef,
    step === "projects" ? projectFilterInputRef : bugQueryInputRef,
    `${step}:${String(needsSetup)}`,
  );
  usePickerWindowEscape(() => {
    cancelActiveSearch();
    if (step === "bugs") {
      setStep("projects");
      setSelectedProject(null);
      setActiveIndex(0);
    } else {
      onClose();
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels any in-flight sidecar Jarvis search when the picker unmounts
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      const reqId = activeRequestIdRef.current;
      if (!reqId) return;
      activeRequestIdRef.current = null;
      void cancelJarvisBugSearch(environmentId, reqId).catch(() => undefined);
    };
  }, [environmentId]);

  const fetchLastProjectInBackground = (targetUserId: number, loadSeq: number) => {
    void fetchJarvisLastProject(environmentId, targetUserId)
      .then((remembered) => {
        if (!mountedRef.current || projectLoadSeqRef.current !== loadSeq) return;
        setLastProject(remembered.project);
        const existing = jarvisPickerCache.get(environmentId);
        if (existing && existing.userId === targetUserId) {
          jarvisPickerCache.set(environmentId, {
            ...existing,
            lastProject: remembered.project,
          });
        }
      })
      .catch(() => undefined);
  };

  const loadProjects = async (options?: { readonly refresh?: boolean }) => {
    const refresh = options?.refresh === true;
    const loadSeq = ++projectLoadSeqRef.current;
    const cached = jarvisPickerCache.get(environmentId) ?? null;
    if (refresh) {
      setRefreshing(true);
      setError(null);
      setNeedsSetup(false);
    } else if (cached === null) {
      setLoading(true);
      setError(null);
      setNeedsSetup(false);
    }

    let fetchedLastForUserId: number | null = null;
    if (cached?.userId) {
      fetchedLastForUserId = cached.userId;
      fetchLastProjectInBackground(cached.userId, loadSeq);
    }

    try {
      const list = await fetchJarvisProjects(environmentId, { refresh });
      if (!mountedRef.current || projectLoadSeqRef.current !== loadSeq) return;
      if (!list.available) {
        if (list.errorCode === "not_installed" || list.errorCode === "not_logged_in") {
          jarvisPickerCache.delete(environmentId);
          setProjects([]);
          setUserId(null);
          setLastProject(null);
          setNeedsSetup(true);
        } else if (cached === null || refresh) {
          setError(`读取 Jarvis 项目失败（${list.errorCode ?? "cli_failed"}）。`);
        }
        setLoading(false);
        setRefreshing(false);
        return;
      }

      const prevCached = jarvisPickerCache.get(environmentId);
      const preservedLastProject =
        prevCached && prevCached.userId === list.userId ? prevCached.lastProject : null;
      jarvisPickerCache.set(environmentId, {
        projects: list.projects,
        userId: list.userId,
        lastProject: preservedLastProject,
      });
      setNeedsSetup(false);
      setError(null);
      setUserId(list.userId);
      setProjects(list.projects);
      setLastProject(preservedLastProject);
      setLoading(false);
      setRefreshing(false);

      if (list.userId && list.userId !== fetchedLastForUserId) {
        fetchLastProjectInBackground(list.userId, loadSeq);
      }
    } catch (err) {
      if (!mountedRef.current || projectLoadSeqRef.current !== loadSeq) return;
      if (cached === null || refresh) {
        setError(err instanceof WorkbenchApiError ? err.message : "读取 Jarvis 状态失败。");
      }
      setLoading(false);
      setRefreshing(false);
    }
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads initial Jarvis project list from the local sidecar (with instant cache render and background refresh)
  useEffect(() => {
    let active = true;
    const loadSeq = ++projectLoadSeqRef.current;
    const cached = jarvisPickerCache.get(environmentId) ?? null;

    const requestLastProject = (targetUserId: number) => {
      void fetchJarvisLastProject(environmentId, targetUserId)
        .then((remembered) => {
          if (!active || projectLoadSeqRef.current !== loadSeq) return;
          setLastProject(remembered.project);
          const existing = jarvisPickerCache.get(environmentId);
          if (existing && existing.userId === targetUserId) {
            jarvisPickerCache.set(environmentId, {
              ...existing,
              lastProject: remembered.project,
            });
          }
        })
        .catch(() => undefined);
    };

    let fetchedLastForUserId: number | null = null;
    if (cached?.userId) {
      fetchedLastForUserId = cached.userId;
      requestLastProject(cached.userId);
    }

    const init = async () => {
      try {
        const list = await fetchJarvisProjects(environmentId);
        if (!active || projectLoadSeqRef.current !== loadSeq) return;
        if (!list.available) {
          if (list.errorCode === "not_installed" || list.errorCode === "not_logged_in") {
            jarvisPickerCache.delete(environmentId);
            setProjects([]);
            setUserId(null);
            setLastProject(null);
            setNeedsSetup(true);
          } else if (cached === null) {
            setError(`读取 Jarvis 项目失败（${list.errorCode ?? "cli_failed"}）。`);
          }
          setLoading(false);
          return;
        }
        const prevCached = jarvisPickerCache.get(environmentId);
        const preservedLastProject =
          prevCached && prevCached.userId === list.userId ? prevCached.lastProject : null;
        jarvisPickerCache.set(environmentId, {
          projects: list.projects,
          userId: list.userId,
          lastProject: preservedLastProject,
        });
        setNeedsSetup(false);
        setError(null);
        setUserId(list.userId);
        setProjects(list.projects);
        setLastProject(preservedLastProject);
        setLoading(false);

        if (list.userId && list.userId !== fetchedLastForUserId) {
          requestLastProject(list.userId);
        }
      } catch (err) {
        if (!active || projectLoadSeqRef.current !== loadSeq) return;
        if (cached === null) {
          setError(err instanceof WorkbenchApiError ? err.message : "读取 Jarvis 状态失败。");
        }
        setLoading(false);
      }
    };
    void init();
    return () => {
      active = false;
    };
  }, [environmentId]);

  const enterProject = async (project: JarvisProjectData) => {
    setSelectedProject(project);
    setLastProject(project);
    setStep("bugs");
    setBugQuery("");
    setConditions([]);
    setOmittedKeys([]);
    setPickedBugIds([]);
    setActiveIndex(0);
    setSearchingBugs(true);
    setError(null);
    if (userId) {
      const existing = jarvisPickerCache.get(environmentId);
      if (existing) {
        jarvisPickerCache.set(environmentId, { ...existing, lastProject: project });
      }
      void rememberJarvisProject(environmentId, userId, project).catch(() => undefined);
    }
    try {
      const preview = await previewJarvisBugs(environmentId, project.id, "");
      if (preview.available) {
        setBugs(preview.bugs);
      } else {
        setError(`读取 Bug 列表失败（${preview.errorCode ?? "cli_failed"}）。`);
      }
    } catch (err) {
      setError(err instanceof WorkbenchApiError ? err.message : "读取 Bug 列表失败。");
    }
    setSearchingBugs(false);
  };

  const runConditionSearch = async (
    project: JarvisProjectData,
    queryText: string,
    omit: readonly string[],
  ) => {
    cancelActiveSearch();
    const trimmed = queryText.trim();
    if (!trimmed) return;
    const reqId = makeRequestId();
    activeRequestIdRef.current = reqId;
    setSearchingBugs(true);
    setError(null);
    try {
      await startJarvisBugSearch(environmentId, {
        projectId: project.id,
        query: trimmed,
        requestId: reqId,
        ...(omit.length > 0 ? { omit } : {}),
      });
      for (;;) {
        if (activeRequestIdRef.current !== reqId) return;
        const job = await fetchJarvisBugSearchStatus(environmentId, reqId);
        if (activeRequestIdRef.current !== reqId) return;
        if (job.state === "done" && job.result) {
          activeRequestIdRef.current = null;
          if (!job.result.available) {
            setError(`条件检索失败（${job.result.errorCode ?? "search_failed"}）。`);
            setBugs([]);
            setConditions([]);
          } else {
            setBugs(job.result.bugs);
            setConditions(job.result.conditions);
          }
          setSearchingBugs(false);
          return;
        }
        if (job.state === "unknown") {
          activeRequestIdRef.current = null;
          setSearchingBugs(false);
          return;
        }
        await new Promise((resolve) => window.setTimeout(resolve, 400));
      }
    } catch (err) {
      if (activeRequestIdRef.current === reqId) {
        activeRequestIdRef.current = null;
        setError(err instanceof WorkbenchApiError ? err.message : "条件检索失败。");
        setSearchingBugs(false);
      }
    }
  };

  const toggleBug = (bugId: number) => {
    setPickedBugIds((prev) =>
      prev.includes(bugId) ? prev.filter((id) => id !== bugId) : [...prev, bugId],
    );
  };

  const insertPickedBugs = () => {
    if (!selectedProject || pickedBugIds.length === 0) return;
    const picked = bugs.filter((b) => pickedBugIds.includes(b.id));
    for (const bug of picked) {
      void primeJarvisBugDetail(environmentId, bug.projectId, bug.id).catch(() => undefined);
    }
    onSelect(
      picked.map((bug) => ({
        sourceId: "jarvis" as const,
        itemId: encodeJarvisBugItemId(bug.projectId, bug.id),
        label: `Jarvis #${bug.id} ${bug.title}`.slice(0, 80),
      })),
    );
    onClose();
  };

  const filteredProjects = projects.filter(
    (p) =>
      !projectFilter.trim() ||
      p.name.toLocaleLowerCase().includes(projectFilter.trim().toLocaleLowerCase()),
  );

  const handleKeyDown = (event: React.KeyboardEvent) => {
    const listLen = step === "projects" ? filteredProjects.length : bugs.length;
    if (listLen === 0) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActiveIndex((prev) => (prev + 1) % listLen);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveIndex((prev) => (prev - 1 + listLen) % listLen);
    } else if (
      event.key === " " &&
      step === "bugs" &&
      !(event.target instanceof HTMLInputElement)
    ) {
      event.preventDefault();
      const target = bugs[activeIndex];
      if (target) toggleBug(target.id);
    }
  };

  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-label="选择 Jarvis Bug"
      tabIndex={-1}
      onKeyDown={handleKeyDown}
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          cancelActiveSearch();
          onClose();
        }
      }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-background/70 p-4 backdrop-blur-xs"
    >
      <div className="flex max-h-[75vh] w-full max-w-xl flex-col rounded-xl border border-border bg-card shadow-xl">
        <div className="flex items-center justify-between border-b border-border px-4 py-2.5">
          <div className="flex items-center gap-2">
            {step === "bugs" ? (
              <Button
                size="xs"
                variant="ghost"
                onClick={() => {
                  cancelActiveSearch();
                  setStep("projects");
                  setSelectedProject(null);
                }}
              >
                <ArrowLeftIcon className="size-3.5" />
              </Button>
            ) : (
              <BugIcon className="size-4 text-primary" />
            )}
            <span className="text-sm font-semibold">
              {step === "projects"
                ? "引用 Jarvis Bug · 选择项目"
                : `检索 Bug · ${selectedProject?.name ?? ""}`}
            </span>
          </div>
          <Button
            size="xs"
            variant="ghost"
            onClick={() => {
              cancelActiveSearch();
              onClose();
            }}
          >
            <XIcon className="size-4" />
          </Button>
        </div>

        {needsSetup ? (
          <div className="flex flex-col items-center gap-3 p-6 text-center text-sm">
            <p className="text-muted-foreground">
              本机尚未安装或未登录 Jarvis CLI，请先前往设置页完成安装与登录。
            </p>
            <Button
              size="sm"
              onClick={() => {
                onClose();
                void navigate({ to: "/settings/jarvis" });
              }}
            >
              前往 Jarvis 设置
            </Button>
          </div>
        ) : step === "projects" ? (
          <>
            <div className="flex items-center gap-1.5 border-b border-border px-4 py-2">
              <Input
                ref={projectFilterInputRef}
                autoFocus
                value={projectFilter}
                onChange={(event) => {
                  setProjectFilter(event.target.value);
                  setActiveIndex(0);
                }}
                placeholder="筛选项目名称…"
                size="sm"
              />
              {lastProject ? (
                <Button size="xs" variant="outline" onClick={() => void enterProject(lastProject)}>
                  上次：{lastProject.name}
                </Button>
              ) : null}
              <Button
                size="xs"
                variant="outline"
                aria-label="刷新项目列表"
                disabled={loading || refreshing}
                onClick={() => void loadProjects({ refresh: true })}
              >
                {refreshing ? (
                  <Spinner className="size-3.5" />
                ) : (
                  <RefreshCwIcon className="size-3.5" />
                )}
              </Button>
            </div>
            <div className="flex-1 overflow-y-auto p-2">
              {loading ? (
                <div className="p-4 text-center text-xs text-muted-foreground">
                  正在加载项目列表…
                </div>
              ) : error ? (
                <div className="flex flex-col items-center gap-2 p-4 text-xs text-destructive">
                  <span>{error}</span>
                  <Button
                    size="xs"
                    variant="outline"
                    onClick={() => void loadProjects({ refresh: true })}
                  >
                    重试
                  </Button>
                </div>
              ) : filteredProjects.length === 0 ? (
                <div className="p-4 text-center text-xs text-muted-foreground">没有匹配的项目</div>
              ) : (
                filteredProjects.map((project, index) => (
                  <button
                    key={project.id}
                    type="button"
                    className={`flex w-full items-center justify-between rounded-lg px-3 py-2 text-left text-xs ${
                      index === activeIndex
                        ? "bg-accent text-accent-foreground"
                        : "hover:bg-accent/50"
                    }`}
                    onClick={() => void enterProject(project)}
                  >
                    <span className="truncate font-medium">{project.name}</span>
                    <span className="text-muted-foreground">#{project.id}</span>
                  </button>
                ))
              )}
            </div>
          </>
        ) : (
          <>
            <div className="flex flex-col gap-2 border-b border-border px-4 py-2">
              <div className="flex items-center gap-1.5">
                <Input
                  ref={bugQueryInputRef}
                  autoFocus
                  value={bugQuery}
                  onChange={(event) => {
                    cancelActiveSearch();
                    setBugQuery(event.target.value);
                    setOmittedKeys([]);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && selectedProject) {
                      event.preventDefault();
                      void runConditionSearch(selectedProject, bugQuery, []);
                    }
                  }}
                  placeholder="输入自然语言条件回车检索（如：我还没处理的发货超时 bug）…"
                  size="sm"
                />
                <Button
                  size="xs"
                  variant="outline"
                  disabled={!bugQuery.trim() || !selectedProject}
                  onClick={() => {
                    if (selectedProject) void runConditionSearch(selectedProject, bugQuery, []);
                  }}
                >
                  <SearchIcon className="size-3.5" />
                </Button>
              </div>
              {conditions.length > 0 ? (
                <div className="flex flex-wrap gap-1">
                  {conditions.map((cond) => (
                    <span
                      key={cond.key}
                      className="inline-flex items-center gap-1 rounded bg-secondary px-1.5 py-0.5 text-2xs text-foreground"
                    >
                      {cond.label}
                      <button
                        type="button"
                        aria-label={`移除条件 ${cond.label}`}
                        onClick={() => {
                          if (!selectedProject) return;
                          const nextOmit = [...omittedKeys, cond.key];
                          setOmittedKeys(nextOmit);
                          void runConditionSearch(selectedProject, bugQuery, nextOmit);
                        }}
                      >
                        <XIcon className="size-3 text-muted-foreground hover:text-foreground" />
                      </button>
                    </span>
                  ))}
                </div>
              ) : null}
            </div>
            <div className="flex-1 overflow-y-auto p-2">
              {searchingBugs ? (
                <div className="p-4 text-center text-xs text-muted-foreground">
                  正在解析条件并检索 Bug…
                </div>
              ) : error ? (
                <div className="p-4 text-center text-xs text-destructive">{error}</div>
              ) : bugs.length === 0 ? (
                <div className="p-4 text-center text-xs text-muted-foreground">
                  没有符合条件的 Bug
                </div>
              ) : (
                bugs.map((bug, index) => {
                  const checked = pickedBugIds.includes(bug.id);
                  return (
                    <button
                      key={bug.id}
                      type="button"
                      className={`flex w-full items-start gap-2 rounded-lg px-3 py-2 text-left text-xs ${
                        index === activeIndex
                          ? "bg-accent text-accent-foreground"
                          : "hover:bg-accent/50"
                      }`}
                      onClick={() => toggleBug(bug.id)}
                    >
                      <span
                        className={`mt-0.5 flex size-4 shrink-0 items-center justify-center rounded border ${
                          checked
                            ? "border-primary bg-primary text-primary-foreground"
                            : "border-border bg-background"
                        }`}
                      >
                        {checked ? <CheckIcon className="size-3" /> : null}
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="truncate font-medium">
                          #{bug.id} {bug.title}
                        </div>
                        <div className="text-2xs text-muted-foreground">
                          更新：{bug.updatedAt ?? bug.createdAt ?? "-"}
                        </div>
                      </div>
                    </button>
                  );
                })
              )}
            </div>
            <div className="flex items-center justify-between border-t border-border px-4 py-2.5 text-xs">
              <span className="text-muted-foreground">
                已选 {pickedBugIds.length} 个 Bug（Esc 返回项目列表）
              </span>
              <Button size="xs" disabled={pickedBugIds.length === 0} onClick={insertPickedBugs}>
                插入引用
              </Button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

function normalizeClientWebpageUrl(
  rawUrl: string,
): { readonly url: string; readonly host: string } | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (!parsed.hostname) return null;
    return { url: parsed.toString(), host: parsed.host };
  } catch {
    return null;
  }
}

function formatScrapeEngineLabel(engine: string | null): string | null {
  if (engine === "local-browser") return "浏览器渲染";
  if (engine === "local-fetch") return "本地解析";
  return engine;
}

interface WebpageClipDraft {
  readonly html?: string | undefined;
  readonly text?: string | undefined;
  readonly url?: string | undefined;
}

function WebpageMentionPicker({
  environmentId,
  initialQuery,
  onSelect,
  onClose,
}: {
  readonly environmentId: string;
  readonly initialQuery?: string | undefined;
  readonly onSelect: (chips: readonly WorkbenchMentionChip[]) => void;
  readonly onClose: () => void;
}) {
  const [activeTab, setActiveTab] = useState<"url" | "clip">("url");
  const [urlInput, setUrlInput] = useState(initialQuery ?? "");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<WebpageScrapeData | null>(null);

  const [clipPasteText, setClipPasteText] = useState("");
  const [clipUrlInput, setClipUrlInput] = useState("");
  const [clipTitleInput, setClipTitleInput] = useState("");
  const [clipMode, setClipMode] = useState<LibraryClipMode>("main");
  const [clipDraft, setClipDraft] = useState<WebpageClipDraft | null>(null);
  const [clipLoading, setClipLoading] = useState(false);
  const [clipError, setClipError] = useState<string | null>(null);
  const [clipResult, setClipResult] = useState<LibraryClipCaptureResponse | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const clipAbortRef = useRef<AbortController | null>(null);
  const clipSeqRef = useRef(0);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const urlInputRef = useRef<HTMLInputElement | null>(null);
  const clipPasteRef = useRef<HTMLTextAreaElement | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- aborts any in-flight webpage scrape or clip request when the picker unmounts
  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      clipAbortRef.current?.abort();
    };
  }, []);

  const handleClose = () => {
    abortRef.current?.abort();
    abortRef.current = null;
    clipAbortRef.current?.abort();
    clipAbortRef.current = null;
    onClose();
  };

  useFocusPickerInput(
    dialogRef,
    activeTab === "url" ? urlInputRef : clipPasteRef,
    activeTab === "url" ? "webpage-url" : "webpage-clip",
  );
  usePickerWindowEscape(handleClose);

  const handleScrape = async (refresh = false) => {
    const normalized = normalizeClientWebpageUrl(urlInput);
    if (!normalized) {
      setError("请输入有效的 http 或 https 公开网页链接。");
      return;
    }
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    setError(null);
    try {
      const res = await scrapeWorkbenchWebpage(environmentId, normalized.url, {
        refresh,
        signal: controller.signal,
      });
      if (abortRef.current !== controller) return;
      setPreview(res.webpage);
      setLoading(false);
    } catch (err) {
      if (abortRef.current !== controller) return;
      setError(err instanceof WorkbenchApiError ? err.message : "抓取网页失败，请稍后重试。");
      setLoading(false);
    }
  };

  const handleAddPreviewed = () => {
    if (!preview) return;
    const rawTitle = preview.title.trim() || preview.host;
    const label = rawTitle.length > 40 ? `${rawTitle.slice(0, 40)}…` : rawTitle;
    onSelect([
      {
        sourceId: "webpage",
        itemId: encodeWebpageMentionItemId(preview.url),
        label,
        sublabel: preview.host,
      },
    ]);
    handleClose();
  };

  const handleAddDirectly = () => {
    const normalized = normalizeClientWebpageUrl(urlInput);
    if (!normalized) {
      setError("请输入有效的 http 或 https 公开网页链接。");
      return;
    }
    onSelect([
      {
        sourceId: "webpage",
        itemId: encodeWebpageMentionItemId(normalized.url),
        label: normalized.host,
        sublabel: normalized.url,
      },
    ]);
    handleClose();
  };

  const runClipCapture = useStableCallback(
    async (draft: WebpageClipDraft, targetMode: LibraryClipMode, overrideUrl?: string) => {
      clipAbortRef.current?.abort();
      const controller = new AbortController();
      clipAbortRef.current = controller;
      const seq = clipSeqRef.current + 1;
      clipSeqRef.current = seq;

      setClipLoading(true);
      setClipError(null);

      const effectiveUrl = (overrideUrl !== undefined ? overrideUrl : (draft.url ?? "")).trim();
      try {
        const result = await captureLibraryClip(
          environmentId,
          {
            source: "paste",
            ...(effectiveUrl ? { url: effectiveUrl } : {}),
            ...(draft.html !== undefined ? { html: draft.html } : {}),
            ...(draft.text !== undefined ? { text: draft.text } : {}),
            mode: targetMode,
          },
          controller.signal,
        );
        if (clipSeqRef.current !== seq || controller.signal.aborted) return;
        setClipResult(result);
        setClipTitleInput(result.title);
        if (result.capturedUrl && !effectiveUrl) {
          setClipUrlInput(result.capturedUrl);
        }
        setClipLoading(false);
      } catch (err) {
        if (clipSeqRef.current !== seq || controller.signal.aborted) return;
        setClipResult(null);
        setClipError(
          err instanceof WorkbenchApiError ? err.message : "转换剪藏预览失败，请检查内容后重试。",
        );
        setClipLoading(false);
      }
    },
  );

  const handleClipPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const html = event.clipboardData?.getData("text/html") ?? "";
    const text = event.clipboardData?.getData("text/plain") ?? "";
    if (!html && !text) return;
    event.preventDefault();
    const draft: WebpageClipDraft = {
      ...(html ? { html } : {}),
      ...(text ? { text } : {}),
      ...(clipUrlInput.trim() ? { url: clipUrlInput.trim() } : {}),
    };
    setClipDraft(draft);
    setClipPasteText("");
    void runClipCapture(draft, clipMode, clipUrlInput);
  };

  const handleConvertClipManualText = () => {
    const trimmed = clipPasteText.trim();
    if (!trimmed) return;
    const draft: WebpageClipDraft = {
      text: trimmed,
      ...(clipUrlInput.trim() ? { url: clipUrlInput.trim() } : {}),
    };
    setClipDraft(draft);
    void runClipCapture(draft, clipMode, clipUrlInput);
  };

  const handleClipModeChange = (nextMode: LibraryClipMode) => {
    if (nextMode === clipMode) return;
    setClipMode(nextMode);
    if (clipDraft) {
      void runClipCapture(clipDraft, nextMode, clipUrlInput);
    }
  };

  const handleClipReconvert = () => {
    if (!clipDraft) return;
    void runClipCapture(clipDraft, clipMode, clipUrlInput);
  };

  const handleAddClipped = () => {
    if (!clipResult) return;
    const finalTitle = clipTitleInput.trim() || clipResult.title || "网页剪藏";
    const label = finalTitle.length > 40 ? `${finalTitle.slice(0, 40)}…` : finalTitle;
    const sourceUrl = clipResult.sourceUrl ?? clipResult.capturedUrl;
    const host = sourceUrl ? normalizeClientWebpageUrl(sourceUrl)?.host : undefined;
    onSelect([
      {
        sourceId: "webpage",
        itemId: encodeWebpageClipMentionItemId(clipResult.captureId),
        label,
        sublabel: host ?? "剪藏网页",
        inlineWebpageClip: {
          filename: clipResult.fileName,
          title: finalTitle,
          ...(host ? { host } : {}),
          ...(sourceUrl ? { sourceUrl } : {}),
          markdown: clipResult.markdown,
        },
      },
    ]);
    handleClose();
  };

  const engineLabel = preview ? formatScrapeEngineLabel(preview.engine) : null;
  const clipSourceHost = clipResult
    ? (normalizeClientWebpageUrl(clipResult.sourceUrl ?? clipResult.capturedUrl ?? "")?.host ??
      null)
    : null;

  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-label="抓取网页内容"
      tabIndex={-1}
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          handleClose();
        }
      }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-background/70 p-4 backdrop-blur-xs"
    >
      <div className="flex max-h-[82vh] w-full max-w-xl flex-col rounded-xl border border-border bg-card shadow-xl">
        <div className="shrink-0 border-b border-border px-4 py-2.5">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <GlobeIcon className="size-4 text-primary" aria-hidden="true" />
              <span className="text-sm font-semibold">抓取网页内容</span>
            </div>
            <Button size="xs" variant="ghost" aria-label="关闭" onClick={handleClose}>
              <XIcon className="size-4" />
            </Button>
          </div>

          <div
            role="tablist"
            aria-label="网页获取方式"
            className="mt-2 grid grid-cols-2 gap-1 rounded-lg border border-border bg-muted/40 p-0.5"
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "url"}
              onClick={() => {
                setActiveTab("url");
                setError(null);
              }}
              className={`flex items-center justify-center gap-1.5 rounded-md px-2.5 py-1 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40 ${
                activeTab === "url"
                  ? "bg-background font-medium text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              <GlobeIcon className="size-3.5" aria-hidden="true" />
              <span>网址抓取</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "clip"}
              onClick={() => {
                setActiveTab("clip");
                setClipError(null);
              }}
              className={`flex items-center justify-center gap-1.5 rounded-md px-2.5 py-1 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40 ${
                activeTab === "clip"
                  ? "bg-background font-medium text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              <ClipboardPasteIcon className="size-3.5" aria-hidden="true" />
              <span>粘贴剪藏</span>
            </button>
          </div>
        </div>

        {activeTab === "url" ? (
          <>
            <div
              className={`flex items-center gap-1.5 px-4 py-3 ${
                error || loading || preview ? "border-b border-border" : ""
              }`}
            >
              <Input
                ref={urlInputRef}
                autoFocus
                value={urlInput}
                onChange={(event) => {
                  setUrlInput(event.target.value);
                  setError(null);
                  setPreview(null);
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    void handleScrape(false);
                  }
                }}
                placeholder="https://example.com/article"
                size="sm"
              />
              <Button
                size="xs"
                variant="outline"
                disabled={loading || urlInput.trim().length === 0}
                onClick={() => void handleScrape(false)}
              >
                抓取预览
              </Button>
              {preview ? (
                <Button
                  size="xs"
                  variant="ghost"
                  aria-label="重新抓取"
                  disabled={loading}
                  onClick={() => void handleScrape(true)}
                >
                  <RefreshCwIcon className="size-3.5" />
                </Button>
              ) : null}
            </div>

            {error || loading || preview ? (
              <div className="min-h-0 flex-1 space-y-2.5 overflow-y-auto p-4">
                {error ? (
                  <div
                    role="alert"
                    className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
                  >
                    {error}
                  </div>
                ) : null}

                {loading ? (
                  <div className="flex items-center gap-2 py-6 text-xs text-muted-foreground">
                    <Spinner size="xs" aria-hidden="true" />
                    <span>正在抓取网页正文…</span>
                  </div>
                ) : preview ? (
                  <div className="space-y-2">
                    <div className="space-y-1">
                      <div className="break-words text-sm font-semibold text-foreground">
                        {preview.title}
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                        <span className="truncate">{preview.host}</span>
                        {engineLabel ? (
                          <span className="rounded bg-muted px-1.5 py-0.5 text-2xs text-foreground">
                            {engineLabel}
                          </span>
                        ) : null}
                        <span>{preview.markdown.length.toLocaleString()} 字</span>
                        {preview.cached ? (
                          <span className="rounded bg-muted px-1.5 py-0.5 text-2xs">缓存</span>
                        ) : null}
                        {preview.truncated ? (
                          <span className="rounded bg-warning/15 px-1.5 py-0.5 text-2xs text-warning">
                            已截断
                          </span>
                        ) : null}
                      </div>
                    </div>
                    <div className="max-h-72 overflow-y-auto rounded-lg border border-border bg-background p-3">
                      <pre className="whitespace-pre-wrap break-words font-sans text-xs leading-relaxed text-foreground">
                        {preview.markdown}
                      </pre>
                    </div>
                  </div>
                ) : null}
              </div>
            ) : null}

            <div className="flex shrink-0 items-center justify-end gap-2 border-t border-border px-4 py-2.5 text-xs">
              <Button size="xs" variant="ghost" onClick={handleClose}>
                取消
              </Button>
              {preview ? (
                <Button size="xs" disabled={loading} onClick={handleAddPreviewed}>
                  加入本轮引用
                </Button>
              ) : (
                <Button
                  size="xs"
                  variant="outline"
                  disabled={loading || urlInput.trim().length === 0}
                  onClick={handleAddDirectly}
                >
                  直接加入
                </Button>
              )}
            </div>
          </>
        ) : (
          <>
            <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4">
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <label
                    htmlFor="webpage-mention-clip-paste"
                    className="text-xs font-medium text-foreground"
                  >
                    粘贴已登录网页正文
                  </label>
                  {clipDraft ? (
                    <span className="text-2xs text-muted-foreground">
                      已捕获内容，可再次粘贴替换
                    </span>
                  ) : null}
                </div>
                <textarea
                  id="webpage-mention-clip-paste"
                  ref={clipPasteRef}
                  rows={clipResult ? 2 : 4}
                  value={clipPasteText}
                  onPaste={handleClipPaste}
                  onChange={(event) => {
                    setClipPasteText(event.target.value);
                    setClipError(null);
                  }}
                  placeholder={
                    clipResult
                      ? "在此再次按 Ctrl/Cmd+V 粘贴即可替换当前剪藏内容"
                      : "在浏览器复制需登录网页正文后在此粘贴（自动转成干净 Markdown 作为本轮附件）"
                  }
                  className="w-full resize-y rounded-lg border border-dashed border-input bg-muted/20 px-3 py-2 text-xs text-foreground outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:bg-background focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/30"
                />
                {clipPasteText.trim().length > 0 ? (
                  <div className="flex justify-end">
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={clipLoading}
                      onClick={handleConvertClipManualText}
                    >
                      转为 Markdown 预览
                    </Button>
                  </div>
                ) : null}
              </div>

              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <div className="space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <label
                      htmlFor="webpage-mention-clip-url"
                      className="text-xs font-medium text-foreground"
                    >
                      来源网址（可选）
                    </label>
                    {clipDraft ? (
                      <button
                        type="button"
                        disabled={clipLoading}
                        onClick={handleClipReconvert}
                        className="inline-flex items-center gap-1 rounded px-1 py-0.5 text-2xs text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40 disabled:opacity-50"
                      >
                        <RefreshCwIcon className="size-3" aria-hidden="true" />
                        重新解析
                      </button>
                    ) : null}
                  </div>
                  <Input
                    id="webpage-mention-clip-url"
                    value={clipUrlInput}
                    onChange={(event) => {
                      setClipUrlInput(event.target.value);
                      setClipError(null);
                    }}
                    placeholder="https://example.com/topic"
                    size="sm"
                  />
                </div>

                <div className="space-y-1">
                  <label
                    htmlFor="webpage-mention-clip-title"
                    className="text-xs font-medium text-foreground"
                  >
                    附件标题
                  </label>
                  <Input
                    id="webpage-mention-clip-title"
                    value={clipTitleInput}
                    onChange={(event) => setClipTitleInput(event.target.value)}
                    placeholder="粘贴后自动提取，可修改"
                    size="sm"
                  />
                </div>
              </div>

              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-foreground">提取模式</span>
                <div
                  role="group"
                  aria-label="提取模式"
                  className="grid grid-cols-2 gap-1 rounded-lg border border-border bg-muted/40 p-0.5"
                >
                  <button
                    type="button"
                    aria-pressed={clipMode === "main"}
                    disabled={clipLoading}
                    onClick={() => handleClipModeChange("main")}
                    className={`rounded-md px-2.5 py-1 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40 ${
                      clipMode === "main"
                        ? "bg-background font-medium text-foreground shadow-xs"
                        : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    正文提取
                  </button>
                  <button
                    type="button"
                    aria-pressed={clipMode === "full"}
                    disabled={clipLoading}
                    onClick={() => handleClipModeChange("full")}
                    className={`rounded-md px-2.5 py-1 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40 ${
                      clipMode === "full"
                        ? "bg-background font-medium text-foreground shadow-xs"
                        : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    保留全页
                  </button>
                </div>
              </div>

              {clipError ? (
                <div
                  role="alert"
                  className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
                >
                  {clipError}
                </div>
              ) : null}

              {clipResult?.warning ? (
                <div
                  role="status"
                  className="flex items-start gap-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-foreground"
                >
                  <AlertTriangleIcon
                    className="mt-0.5 size-3.5 shrink-0 text-warning-foreground"
                    aria-hidden="true"
                  />
                  <span>{clipResult.warning}</span>
                </div>
              ) : null}

              {clipLoading ? (
                <div className="flex items-center gap-2 py-4 text-xs text-muted-foreground">
                  <Spinner size="xs" aria-hidden="true" />
                  <span>正在转换 Markdown 预览…</span>
                </div>
              ) : clipResult ? (
                <div className="space-y-1.5">
                  <div className="flex flex-wrap items-center justify-between gap-1.5 text-xs text-muted-foreground">
                    <span className="font-medium text-foreground">Markdown 预览</span>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {clipSourceHost ? <span>{clipSourceHost}</span> : null}
                      <span>{clipResult.charCount.toLocaleString()} 字</span>
                      <span className="rounded bg-muted px-1.5 py-0.5 text-2xs text-foreground">
                        {clipResult.fileName}
                      </span>
                    </div>
                  </div>
                  <div className="max-h-64 overflow-y-auto rounded-lg border border-border bg-background p-3">
                    <pre
                      data-webpage-clip-preview="true"
                      className="whitespace-pre-wrap break-words font-sans text-xs leading-relaxed text-foreground"
                    >
                      {clipResult.markdown}
                    </pre>
                  </div>
                </div>
              ) : null}
            </div>

            <div className="flex shrink-0 items-center justify-between gap-2 border-t border-border px-4 py-2.5 text-xs">
              <span className="text-muted-foreground">仅随本轮消息发送，不自动存入资料库</span>
              <div className="flex items-center gap-2">
                <Button size="xs" variant="ghost" onClick={handleClose}>
                  取消
                </Button>
                <Button size="xs" disabled={clipLoading || !clipResult} onClick={handleAddClipped}>
                  加入本轮引用
                </Button>
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

const LIBRARY_INDEX_POLL_INTERVAL_MS = 2_000;

function LibraryMentionPicker({
  environmentId,
  onSelect,
  onClose,
}: {
  readonly environmentId: string;
  readonly onSelect: (chips: readonly WorkbenchMentionChip[]) => void;
  readonly onClose: () => void;
}) {
  const navigate = useNavigate();
  const [activeTab, setActiveTab] = useState<"search" | "browse">("search");
  const [loadingInit, setLoadingInit] = useState(true);
  const [initError, setInitError] = useState<string | null>(null);
  const [status, setStatus] = useState<LibraryStatusData | null>(null);
  const [folders, setFolders] = useState<readonly LibraryFolderEntry[]>([]);
  const [files, setFiles] = useState<readonly LibraryFileEntry[]>([]);

  const [folderFilter, setFolderFilter] = useState("");
  const [mediaTypeFilter, setMediaTypeFilter] = useState<LibraryMediaType | "">("");
  const [searchQuery, setSearchQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [searchNotice, setSearchNotice] = useState<string | null>(null);
  const [searchNoticeIndexState, setSearchNoticeIndexState] = useState<LibraryIndexState | null>(
    null,
  );
  const [checkingStatus, setCheckingStatus] = useState(false);
  const [indexReadyToRetry, setIndexReadyToRetry] = useState(false);
  const [hasSearched, setHasSearched] = useState(false);
  const [hits, setHits] = useState<readonly LibrarySearchHitData[]>([]);

  const [browseFilter, setBrowseFilter] = useState("");
  const [pickedChips, setPickedChips] = useState<readonly WorkbenchMentionChip[]>([]);

  const mountedRef = useRef(true);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const browseFilterInputRef = useRef<HTMLInputElement | null>(null);
  const searchAbortRef = useRef<AbortController | null>(null);
  const searchNoticeIndexStateRef = useRef<LibraryIndexState | null>(null);
  const blockedQueryRef = useRef("");

  const handleClose = () => {
    searchAbortRef.current?.abort();
    searchAbortRef.current = null;
    onClose();
  };

  useFocusPickerInput(
    dialogRef,
    activeTab === "search" ? searchInputRef : browseFilterInputRef,
    activeTab,
  );
  usePickerWindowEscape(handleClose);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads initial local library status and file tree on mount
  useEffect(() => {
    mountedRef.current = true;
    const controller = new AbortController();
    let active = true;
    const load = async () => {
      try {
        const [nextStatus, nextTree] = await Promise.all([
          fetchLibraryStatus(environmentId, controller.signal),
          fetchLibraryTree(environmentId, { signal: controller.signal }),
        ]);
        if (!active || controller.signal.aborted) return;
        setStatus(nextStatus);
        setFolders([...nextTree.folders].toSorted((a, b) => a.path.localeCompare(b.path)));
        setFiles(nextTree.files);
        setLoadingInit(false);
      } catch (err) {
        if (!active || controller.signal.aborted) return;
        setInitError(err instanceof WorkbenchApiError ? err.message : "读取本地资料库失败。");
        setLoadingInit(false);
      }
    };
    void load();
    return () => {
      active = false;
      mountedRef.current = false;
      controller.abort();
      searchAbortRef.current?.abort();
    };
  }, [environmentId]);

  const isIndexBuilding =
    !loadingInit && (status?.index.state === "indexing" || searchNoticeIndexState === "indexing");

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls lightweight library status every 2s while indexing is active so the picker clears its blocking notice automatically
  useEffect(() => {
    if (!isIndexBuilding) return;
    let active = true;
    let inFlight = false;
    const pollStatus = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        const nextStatus = await fetchLibraryStatus(environmentId);
        if (!active) return;
        setStatus(nextStatus);
        if (nextStatus.index.state !== "indexing") {
          if (searchNoticeIndexStateRef.current === "indexing") {
            searchNoticeIndexStateRef.current = null;
            setSearchNotice(null);
            setSearchNoticeIndexState(null);
          }
          if (blockedQueryRef.current.length > 0) {
            setIndexReadyToRetry(true);
          }
        }
      } catch {
        // Keep current state on transient poll failure.
      } finally {
        inFlight = false;
      }
    };
    const timer = window.setInterval(() => {
      void pollStatus();
    }, LIBRARY_INDEX_POLL_INTERVAL_MS);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [environmentId, isIndexBuilding]);

  const toggleChip = (chip: WorkbenchMentionChip) => {
    setPickedChips((prev) =>
      prev.some((entry) => entry.itemId === chip.itemId)
        ? prev.filter((entry) => entry.itemId !== chip.itemId)
        : [...prev, chip],
    );
  };

  const hasChip = (itemId: string): boolean => pickedChips.some((entry) => entry.itemId === itemId);

  const handleSearch = async (mediaTypeOverride?: LibraryMediaType | "") => {
    const trimmed = searchQuery.trim();
    if (!trimmed) return;
    const activeMediaType = mediaTypeOverride !== undefined ? mediaTypeOverride : mediaTypeFilter;
    searchAbortRef.current?.abort();
    const controller = new AbortController();
    searchAbortRef.current = controller;
    setSearching(true);
    setSearchError(null);
    setSearchNotice(null);
    setSearchNoticeIndexState(null);
    searchNoticeIndexStateRef.current = null;
    setIndexReadyToRetry(false);
    blockedQueryRef.current = "";
    try {
      const res = await searchLibrary(
        environmentId,
        {
          query: trimmed,
          limit: 12,
          ...(folderFilter ? { folder: folderFilter } : {}),
          ...(activeMediaType ? { mediaTypes: [activeMediaType] } : {}),
        },
        controller.signal,
      );
      if (searchAbortRef.current !== controller) return;
      setHits(res.hits);
      if (res.notice) {
        const nextNoticeState = res.indexState ?? null;
        setSearchNotice(res.notice);
        setSearchNoticeIndexState(nextNoticeState);
        searchNoticeIndexStateRef.current = nextNoticeState;
        setHasSearched(false);
        if (nextNoticeState === "indexing") {
          blockedQueryRef.current = trimmed;
          setStatus((prev) =>
            prev && prev.index.state !== "indexing"
              ? { ...prev, index: { ...prev.index, state: "indexing" } }
              : prev,
          );
        }
      } else {
        setHasSearched(true);
        if (status?.index.state === "indexing") {
          setStatus((prev) =>
            prev && prev.index.state === "indexing"
              ? { ...prev, index: { ...prev.index, state: "ready" } }
              : prev,
          );
          void fetchLibraryStatus(environmentId)
            .then((nextStatus) => {
              if (!mountedRef.current || searchAbortRef.current !== controller) return;
              setStatus(nextStatus);
            })
            .catch(() => undefined);
        }
      }
      setSearching(false);
    } catch (err) {
      if (searchAbortRef.current !== controller) return;
      setHasSearched(true);
      setSearchError(err instanceof WorkbenchApiError ? err.message : "语义检索失败，请重试。");
      setSearching(false);
    }
  };

  const handleRecheckOrRetry = async () => {
    if (searchQuery.trim().length > 0) {
      await handleSearch();
      return;
    }
    if (checkingStatus) return;
    setCheckingStatus(true);
    try {
      const nextStatus = await fetchLibraryStatus(environmentId);
      if (!mountedRef.current) return;
      setStatus(nextStatus);
      if (
        nextStatus.index.state !== "indexing" &&
        searchNoticeIndexStateRef.current === "indexing"
      ) {
        searchNoticeIndexStateRef.current = null;
        setSearchNotice(null);
        setSearchNoticeIndexState(null);
      }
    } catch {
      // Keep current notice on transient status failure.
    }
    if (mountedRef.current) {
      setCheckingStatus(false);
    }
  };

  const handleInsert = () => {
    if (pickedChips.length === 0) return;
    onSelect(pickedChips);
    handleClose();
  };

  const goToLibraryPage = () => {
    handleClose();
    void navigate({ to: "/library" });
  };

  const renderMediaIcon = (mediaType: LibraryMediaType, className: string) => {
    switch (mediaType) {
      case "document":
        return <FileIcon className={className} aria-hidden="true" />;
      case "image":
        return <ImageIcon className={className} aria-hidden="true" />;
      case "audio":
        return <MusicIcon className={className} aria-hidden="true" />;
      case "video":
        return <FilmIcon className={className} aria-hidden="true" />;
      case "text":
        return <FileTextIcon className={className} aria-hidden="true" />;
    }
  };

  const browseNeedle = browseFilter.trim().toLocaleLowerCase();
  const visibleBrowseFiles = files.filter((file) => {
    if (
      folderFilter &&
      file.folder !== folderFilter &&
      !file.folder.startsWith(`${folderFilter}/`)
    ) {
      return false;
    }
    const fileMediaType = inferLibraryMediaType(file);
    if (mediaTypeFilter && fileMediaType !== mediaTypeFilter) {
      return false;
    }
    if (!browseNeedle) return true;
    return (
      file.name.toLocaleLowerCase().includes(browseNeedle) ||
      file.path.toLocaleLowerCase().includes(browseNeedle)
    );
  });

  const isEmptyLibrary = !loadingInit && !initError && files.length === 0;
  const isSearchEngineUnavailable = !loadingInit && status !== null && !status.available;

  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-label="引用本地资料库"
      tabIndex={-1}
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          handleClose();
        }
      }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-background/70 p-4 backdrop-blur-xs"
    >
      <div className="flex max-h-full w-full max-w-2xl flex-col rounded-xl border border-border bg-card shadow-xl">
        <div className="flex items-center justify-between border-b border-border px-4 py-2.5">
          <div className="flex items-center gap-2">
            <LibraryBigIcon className="size-4 text-primary" aria-hidden="true" />
            <span className="text-sm font-semibold text-foreground">引用本地资料库</span>
          </div>
          <div className="flex items-center gap-1.5">
            <Button size="xs" variant="ghost" onClick={goToLibraryPage}>
              打开资料库
            </Button>
            <Button size="icon-xs" variant="ghost" aria-label="关闭" onClick={handleClose}>
              <XIcon className="size-4" />
            </Button>
          </div>
        </div>

        <div className="flex items-center gap-1 border-b border-border px-4 py-1.5">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "search"}
            onClick={() => setActiveTab("search")}
            className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
              activeTab === "search"
                ? "bg-accent text-accent-foreground"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            语义搜片段
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "browse"}
            onClick={() => setActiveTab("browse")}
            className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
              activeTab === "browse"
                ? "bg-accent text-accent-foreground"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            浏览文件
          </button>
        </div>

        {loadingInit ? (
          <div className="flex items-center justify-center gap-2 py-12 text-xs text-muted-foreground">
            <Spinner size="xs" aria-hidden="true" />
            <span>正在加载本地资料库…</span>
          </div>
        ) : initError ? (
          <div className="flex flex-col items-center gap-3 p-6 text-center text-xs">
            <p className="text-destructive">{initError}</p>
            <Button size="xs" variant="outline" onClick={goToLibraryPage}>
              前往资料库上传或抓取
            </Button>
          </div>
        ) : isEmptyLibrary ? (
          <div className="flex flex-col items-center gap-3 p-8 text-center text-xs">
            <LibraryBigIcon className="size-7 text-muted-foreground/70" aria-hidden="true" />
            <p className="text-muted-foreground">
              本地资料库还没有文档，先上传本地文档或抓取网页入库。
            </p>
            <Button size="sm" onClick={goToLibraryPage}>
              前往资料库上传或抓取
            </Button>
          </div>
        ) : activeTab === "search" ? (
          <>
            <div className="space-y-2 border-b border-border px-4 py-2.5">
              <div className="flex flex-wrap items-center gap-1.5">
                <div className="min-w-44 flex-1">
                  <Input
                    ref={searchInputRef}
                    autoFocus
                    value={searchQuery}
                    onChange={(event) => {
                      setSearchQuery(event.target.value);
                      setSearchError(null);
                      setIndexReadyToRetry(false);
                    }}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") {
                        event.preventDefault();
                        void handleSearch();
                      }
                    }}
                    placeholder="输入问题或关键词回车检索…"
                    size="sm"
                  />
                </div>
                {folders.length > 0 ? (
                  <select
                    aria-label="筛选合集"
                    value={folderFilter}
                    onChange={(event) => setFolderFilter(event.target.value)}
                    className="h-7 rounded-md border border-input bg-background px-2 text-xs text-foreground outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/30"
                  >
                    <option value="">全部合集</option>
                    {folders.map((folder) => (
                      <option key={folder.path} value={folder.path}>
                        {folder.path}
                      </option>
                    ))}
                  </select>
                ) : null}
                <Button
                  size="xs"
                  variant="outline"
                  disabled={searching || !searchQuery.trim() || isSearchEngineUnavailable}
                  onClick={() => void handleSearch()}
                >
                  {searching ? (
                    <Spinner size="xs" aria-hidden="true" />
                  ) : (
                    <SearchIcon className="size-3.5" />
                  )}
                  检索
                </Button>
              </div>
              <div
                role="group"
                aria-label="按媒体类型筛选"
                className="flex flex-wrap items-center gap-1"
              >
                {(
                  [
                    { value: "", label: "全部" },
                    { value: "text", label: "文本" },
                    { value: "document", label: "文档" },
                    { value: "image", label: "图片" },
                    { value: "audio", label: "音频" },
                    { value: "video", label: "视频" },
                  ] as const
                ).map((option) => (
                  <button
                    key={option.value || "all"}
                    type="button"
                    aria-pressed={mediaTypeFilter === option.value}
                    onClick={() => {
                      setMediaTypeFilter(option.value);
                      if (hasSearched && searchQuery.trim()) {
                        void handleSearch(option.value);
                      }
                    }}
                    className={`rounded-full border px-2 py-0.5 text-2xs transition-colors ${
                      mediaTypeFilter === option.value
                        ? "border-primary/60 bg-primary/15 font-medium text-primary"
                        : "border-border bg-background text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="min-h-48 flex-1 overflow-y-auto p-2">
              {isSearchEngineUnavailable ? (
                <div className="flex flex-col items-center gap-2.5 py-8 text-center text-xs">
                  <p className="text-muted-foreground">
                    {status?.errorMessage ?? "语义检索引擎暂不可用，可切换到浏览文件直接选取文档。"}
                  </p>
                  <div className="flex items-center gap-2">
                    <Button size="xs" variant="outline" onClick={() => setActiveTab("browse")}>
                      切换到浏览文件
                    </Button>
                    <Button size="xs" variant="ghost" onClick={goToLibraryPage}>
                      前往资料库上传或抓取
                    </Button>
                  </div>
                </div>
              ) : searching ? (
                <div className="flex items-center justify-center gap-2 py-10 text-xs text-muted-foreground">
                  <Spinner size="xs" aria-hidden="true" />
                  <span>正在语义检索资料片段…</span>
                </div>
              ) : searchError ? (
                <div role="alert" className="p-4 text-center text-xs text-destructive">
                  {searchError}
                </div>
              ) : isIndexBuilding || searchNotice !== null ? (
                <div
                  role="status"
                  className="mx-1 my-2 flex flex-col items-center gap-3 rounded-xl border border-info/35 bg-info/10 px-4 py-6 text-center text-xs text-foreground"
                >
                  <div className="flex items-center justify-center gap-2">
                    {isIndexBuilding ? (
                      <Spinner size="xs" aria-hidden="true" className="shrink-0" />
                    ) : null}
                    <span>
                      {searchNotice ??
                        "资料库正在后台构建索引，暂不可执行语义检索，请稍候片刻；你也可以先切换到「浏览文件」直接引用整篇文档。"}
                    </span>
                  </div>
                  {searchNotice ? (
                    <p className="text-muted-foreground">
                      也可以先切换到「浏览文件」直接引用整篇文档。
                    </p>
                  ) : null}
                  <div className="flex flex-wrap items-center justify-center gap-2">
                    <Button size="xs" variant="outline" onClick={() => setActiveTab("browse")}>
                      切换到浏览文件
                    </Button>
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={checkingStatus || searching}
                      onClick={() => void handleRecheckOrRetry()}
                    >
                      {checkingStatus ? <Spinner size="xs" aria-hidden="true" /> : null}
                      {searchQuery.trim() ? "重试检索" : "重新检查"}
                    </Button>
                  </div>
                </div>
              ) : indexReadyToRetry && searchQuery.trim().length > 0 ? (
                <div
                  role="status"
                  className="mx-1 my-2 flex flex-col items-center gap-3 rounded-xl border border-info/35 bg-info/10 px-4 py-6 text-center text-xs text-foreground"
                >
                  <div className="flex items-center justify-center gap-2">
                    <CheckIcon className="size-3.5 shrink-0 text-success" aria-hidden="true" />
                    <span>索引已构建完成，可立即重试检索。</span>
                  </div>
                  <div className="flex flex-wrap items-center justify-center gap-2">
                    <Button size="xs" variant="outline" onClick={() => void handleSearch()}>
                      重试检索
                    </Button>
                    <Button size="xs" variant="ghost" onClick={() => setActiveTab("browse")}>
                      切换到浏览文件
                    </Button>
                  </div>
                </div>
              ) : !hasSearched ? (
                <div className="py-10 text-center text-xs text-muted-foreground">
                  输入问题后按回车检索相关片段，或切换到「浏览文件」直接勾选整篇文档。
                </div>
              ) : hits.length === 0 ? (
                <div className="py-10 text-center text-xs text-muted-foreground">
                  未找到匹配片段，可尝试调整关键词或切换合集范围。
                </div>
              ) : (
                <div className="space-y-1.5">
                  {hits.map((hit) => {
                    const hitMediaType = inferLibraryMediaType({
                      name: hit.fileName,
                      mimeType: hit.mimeType,
                      mediaType: hit.mediaType,
                    });
                    const timeRange = formatLibraryTimeRange(hit.startMs, hit.endMs);
                    const locatorBadge =
                      hit.page !== null
                        ? `第 ${hit.page} 页`
                        : timeRange
                          ? timeRange
                          : hitMediaType === "text"
                            ? `L${hit.startLine}-L${hit.endLine}`
                            : libraryMediaTypeLabel(hitMediaType);
                    const snippetItemId =
                      hit.mentionItemId ??
                      (hitMediaType === "text"
                        ? encodeLibrarySnippetMentionItemId({
                            path: hit.path,
                            startLine: hit.startLine,
                            endLine: hit.endLine,
                            heading: hit.heading,
                          })
                        : encodeLibraryPassageMentionItemId({
                            path: hit.path,
                            mediaType: hitMediaType,
                            ...(hit.documentId ? { documentId: hit.documentId } : {}),
                            passageIndex: hit.passageIndex,
                            page: hit.page,
                            startMs: hit.startMs,
                            endMs: hit.endMs,
                            snippet: hit.snippet,
                          }));
                    const fileItemId = encodeLibraryFileMentionItemId(hit.path);
                    const snippetChecked = hasChip(snippetItemId);
                    const fileChecked = hasChip(fileItemId);
                    const snippetChip: WorkbenchMentionChip = {
                      sourceId: "library",
                      itemId: snippetItemId,
                      label: `${hit.fileName} ${locatorBadge}`,
                      sublabel: hit.heading ?? (hit.folder || hit.path),
                    };
                    const fileChip: WorkbenchMentionChip = {
                      sourceId: "library",
                      itemId: fileItemId,
                      label: hit.fileName,
                      sublabel: hit.path,
                    };
                    return (
                      <div
                        key={hit.id}
                        className={`rounded-lg border px-3 py-2 text-xs transition-colors ${
                          snippetChecked || fileChecked
                            ? "border-primary/50 bg-accent/60"
                            : "border-border bg-background hover:bg-accent/40"
                        }`}
                      >
                        <div className="flex items-start gap-2">
                          <button
                            type="button"
                            aria-pressed={snippetChecked}
                            aria-label={`选择片段 ${hit.fileName} ${locatorBadge}`}
                            onClick={() => toggleChip(snippetChip)}
                            className="flex min-w-0 flex-1 items-start gap-2 text-left"
                          >
                            <span
                              className={`mt-0.5 flex size-4 shrink-0 items-center justify-center rounded border ${
                                snippetChecked
                                  ? "border-primary bg-primary text-primary-foreground"
                                  : "border-border bg-card"
                              }`}
                            >
                              {snippetChecked ? <CheckIcon className="size-3" /> : null}
                            </span>
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-1.5">
                                {renderMediaIcon(hitMediaType, "size-3.5 shrink-0 text-primary")}
                                <span className="truncate font-medium text-foreground">
                                  {hit.fileName}
                                </span>
                                {hitMediaType !== "text" ? (
                                  <span className="rounded bg-secondary px-1.5 py-0.5 text-2xs text-secondary-foreground">
                                    {libraryMediaTypeLabel(hitMediaType)}
                                  </span>
                                ) : null}
                                <span className="rounded bg-info/15 px-1.5 py-0.5 text-2xs text-info-foreground">
                                  {locatorBadge}
                                </span>
                                {hit.heading || hit.scope ? (
                                  <span className="truncate rounded bg-muted px-1.5 py-0.5 text-2xs text-muted-foreground">
                                    {hit.heading ?? hit.scope}
                                  </span>
                                ) : null}
                                {hit.folder ? (
                                  <span className="truncate text-2xs text-muted-foreground">
                                    {hit.folder}
                                  </span>
                                ) : null}
                              </div>
                              {hit.snippet ? (
                                <div className="mt-1 line-clamp-3 whitespace-pre-wrap break-words font-mono text-2xs text-muted-foreground">
                                  {hit.snippet}
                                </div>
                              ) : null}
                            </div>
                          </button>
                          <Button
                            size="xs"
                            variant={fileChecked ? "secondary" : "outline"}
                            onClick={() => toggleChip(fileChip)}
                          >
                            {fileChecked ? "已选整篇" : "选整篇"}
                          </Button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </>
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-1.5 border-b border-border px-4 py-2.5">
              <div className="min-w-44 flex-1">
                <Input
                  ref={browseFilterInputRef}
                  autoFocus
                  value={browseFilter}
                  onChange={(event) => setBrowseFilter(event.target.value)}
                  placeholder="按文件名或路径筛选…"
                  size="sm"
                />
              </div>
              {folders.length > 0 ? (
                <select
                  aria-label="筛选合集"
                  value={folderFilter}
                  onChange={(event) => setFolderFilter(event.target.value)}
                  className="h-7 rounded-md border border-input bg-background px-2 text-xs text-foreground outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/30"
                >
                  <option value="">全部合集</option>
                  {folders.map((folder) => (
                    <option key={folder.path} value={folder.path}>
                      {folder.path}
                    </option>
                  ))}
                </select>
              ) : null}
            </div>
            <div className="min-h-48 flex-1 overflow-y-auto p-2">
              {visibleBrowseFiles.length === 0 ? (
                <div className="py-10 text-center text-xs text-muted-foreground">
                  当前筛选范围内没有文档
                </div>
              ) : (
                <div className="space-y-1">
                  {visibleBrowseFiles.map((file) => {
                    const itemId = encodeLibraryFileMentionItemId(file.path);
                    const checked = hasChip(itemId);
                    const fileMediaType = inferLibraryMediaType(file);
                    const chip: WorkbenchMentionChip = {
                      sourceId: "library",
                      itemId,
                      label: file.name,
                      sublabel: file.path,
                    };
                    return (
                      <button
                        key={file.path}
                        type="button"
                        aria-pressed={checked}
                        onClick={() => toggleChip(chip)}
                        className={`flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-xs transition-colors ${
                          checked ? "bg-accent text-accent-foreground" : "hover:bg-accent/50"
                        }`}
                      >
                        <span
                          className={`flex size-4 shrink-0 items-center justify-center rounded border ${
                            checked
                              ? "border-primary bg-primary text-primary-foreground"
                              : "border-border bg-background"
                          }`}
                        >
                          {checked ? <CheckIcon className="size-3" /> : null}
                        </span>
                        {renderMediaIcon(fileMediaType, "size-3.5 shrink-0 text-primary")}
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <span className="truncate font-medium text-foreground">
                              {file.name}
                            </span>
                            {fileMediaType !== "text" ? (
                              <span className="shrink-0 rounded bg-secondary px-1.5 py-0.5 text-2xs text-secondary-foreground">
                                {libraryMediaTypeLabel(fileMediaType)}
                              </span>
                            ) : null}
                          </div>
                          {file.folder ? (
                            <div className="truncate text-2xs text-muted-foreground">
                              {file.folder}
                            </div>
                          ) : null}
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </>
        )}

        <div className="flex items-center justify-between border-t border-border px-4 py-2.5 text-xs">
          <span className="text-muted-foreground">已选 {pickedChips.length} 项</span>
          <div className="flex items-center gap-2">
            <Button size="xs" variant="ghost" onClick={handleClose}>
              取消
            </Button>
            <Button size="xs" disabled={pickedChips.length === 0} onClick={handleInsert}>
              插入引用
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
