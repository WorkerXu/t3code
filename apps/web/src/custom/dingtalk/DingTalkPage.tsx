/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom workbench page */
import { useAtomValue } from "@effect/atom-react";
import { ProviderInstanceId, type EnvironmentId, type ProjectId } from "@t3tools/contracts";
import { createModelSelection } from "@t3tools/shared/model";
import { Link } from "@tanstack/react-router";
import {
  BotIcon,
  ExternalLinkIcon,
  MessageSquareIcon,
  RefreshCwIcon,
  SearchIcon,
  SendIcon,
  Settings2Icon,
  UsersIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { useStableCallback } from "../../hooks/useStableCallback";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { SidebarInset } from "../../components/ui/sidebar";
import { Spinner } from "../../components/ui/spinner";
import { newMessageId, newThreadId } from "../../lib/utils";
import { useProjects } from "../../state/entities";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import {
  WorkbenchApiError,
  cancelDingTalkLogin,
  fetchDingTalkAgents,
  fetchDingTalkConversations,
  fetchDingTalkMessages,
  fetchDingTalkStatus,
  markDingTalkViewed,
  prepareDingTalkDispatch,
  resolveWorkbenchLocalEnvironment,
  saveDingTalkAgentSetting,
  scoreDingTalkDispatch,
  searchDingTalk,
  startDingTalkDwsInstall,
  startDingTalkLogin,
  trackDingTalkDispatch,
  type DingTalkAgentData,
  type DingTalkConversationData,
  type DingTalkMessageData,
  type DingTalkScoreResultData,
  type DingTalkStatusData,
} from "../workbench/api";

const PENDING_POLL_MS = 650;
const PENDING_POLL_MAX_ATTEMPTS = 30;
const BACKGROUND_REFRESH_MS = 10_000;

const AVATAR_PALETTES = [
  "bg-primary/15 text-primary",
  "bg-info/15 text-info",
  "bg-success/15 text-success",
  "bg-warning/15 text-warning",
  "bg-accent text-accent-foreground",
  "bg-destructive/15 text-destructive",
] as const;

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

function avatarLabel(title: string): string {
  const cleaned = title
    .replace(/^[【[\s]+/u, "")
    .replace(/[】\]\s]+$/u, "")
    .trim();
  if (!cleaned) return "钉";
  const chars = Array.from(cleaned);
  return chars.slice(0, 2).join("");
}

function formatConversationTime(ts: number | null): string {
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

function formatMessageTime(ts: number | null): string {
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
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function groupBadgeLabel(conv: DingTalkConversationData): string | null {
  if (conv.singleChat) return null;
  if (!conv.groupType) return null;
  const raw = conv.groupType.trim();
  if (!raw) return null;
  if (/internal|inner|内部/iu.test(raw)) return "内部群";
  if (/dept|department|部门/iu.test(raw)) return "部门群";
  if (/all|全员/iu.test(raw)) return "全员群";
  if (/external|外部/iu.test(raw)) return "外部群";
  return raw.slice(0, 6);
}

function renderMessageText(text: string): ReactNode {
  const parts = text.split(/(@[^\s@，。！？,.:;；：()（）]{1,24})/gu);
  let offset = 0;
  return parts.map((part) => {
    const start = offset;
    offset += part.length;
    if (part.startsWith("@") && part.length > 1) {
      return (
        <span key={`m-${start}`} className="font-medium text-primary">
          {part}
        </span>
      );
    }
    return part;
  });
}

export function DingTalkPage() {
  const localEnvironmentId = useAtomValue(localEnvironmentIdAtom);
  const allProjects = useProjects();
  const startThreadTurn = useOrchestrationCommand(threadEnvironment.startTurn, {
    reportFailure: false,
  });

  const [envId, setEnvId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [unavailable, setUnavailable] = useState<string | null>(null);
  const [status, setStatus] = useState<DingTalkStatusData | null>(null);
  const [notice, setNotice] = useState<{ tone: "info" | "success" | "error"; text: string } | null>(
    null,
  );

  // Conversations & messages
  const [conversations, setConversations] = useState<readonly DingTalkConversationData[]>([]);
  const [conversationsPending, setConversationsPending] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedConversation, setSelectedConversation] = useState<DingTalkConversationData | null>(
    null,
  );
  const [messages, setMessages] = useState<readonly DingTalkMessageData[]>([]);
  const [messagesLoading, setMessagesLoading] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [nextCursor, setNextCursor] = useState<number | null>(null);

  // Search
  const [searchText, setSearchText] = useState("");
  const [searching, setSearching] = useState(false);
  const [searchResults, setSearchResults] = useState<readonly DingTalkConversationData[] | null>(
    null,
  );

  // Agents modal
  const [agentsOpen, setAgentsOpen] = useState(false);
  const [agents, setAgents] = useState<readonly DingTalkAgentData[]>([]);
  const [agentsLoading, setAgentsLoading] = useState(false);
  const [savingAgentId, setSavingAgentId] = useState<string | null>(null);

  // Dispatch modal
  const [dispatchMessage, setDispatchMessage] = useState<DingTalkMessageData | null>(null);
  const [scoreResult, setScoreResult] = useState<DingTalkScoreResultData | null>(null);
  const [scoring, setScoring] = useState(false);
  const [selectedAgents, setSelectedAgents] = useState<readonly string[]>([]);
  const [dispatching, setDispatching] = useState(false);

  const envIdRef = useRef<string | null>(null);
  const activeConvRef = useRef<{ conversationId: string; lastMessageAt: number } | null>(null);
  const conversationEpochRef = useRef(0);
  const convPollTimerRef = useRef<number | null>(null);
  const msgPollTimerRef = useRef<number | null>(null);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);

  const localProjects = allProjects.filter((project) => project.environmentId === envId);

  const loadConversations = useStableCallback(async (targetEnvId: string): Promise<void> => {
    const runAttempt = async (attempt: number): Promise<void> => {
      if (convPollTimerRef.current !== null) {
        window.clearTimeout(convPollTimerRef.current);
        convPollTimerRef.current = null;
      }
      const res = await fetchDingTalkConversations(targetEnvId);
      if (envIdRef.current !== targetEnvId) return;
      setConversationsPending(res.pending);
      if (res.conversations.length > 0 || !res.pending) {
        const activeId = activeConvRef.current?.conversationId ?? null;
        setConversations(
          res.conversations.map((item) =>
            item.conversationId === activeId ? { ...item, unreadCount: 0, atMe: false } : item,
          ),
        );
      }
      if (res.pending && attempt < PENDING_POLL_MAX_ATTEMPTS) {
        convPollTimerRef.current = window.setTimeout(() => {
          void runAttempt(attempt + 1).catch(() => undefined);
        }, PENDING_POLL_MS);
      }
    };
    await runAttempt(0);
  });

  const loadMessages = useStableCallback(
    async (
      targetEnvId: string,
      conversationId: string,
      options: {
        readonly before?: number;
        readonly epoch: number;
      },
    ): Promise<void> => {
      const runAttempt = async (attempt: number): Promise<void> => {
        if (options.before === undefined) {
          if (msgPollTimerRef.current !== null) {
            window.clearTimeout(msgPollTimerRef.current);
            msgPollTimerRef.current = null;
          }
          if (attempt === 0) setMessagesLoading(true);
        } else {
          setMessagesLoading(true);
        }
        try {
          const res = await fetchDingTalkMessages(targetEnvId, conversationId, {
            limit: 40,
            ...(options.before ? { before: options.before } : {}),
          });
          if (conversationEpochRef.current !== options.epoch) return;
          if (options.before) {
            setMessages((prev) => {
              const seen = new Set(prev.map((m) => m.messageId));
              return [...prev, ...res.messages.filter((m) => !seen.has(m.messageId))];
            });
            setHasMore(res.hasMore);
            setNextCursor(res.nextCursor);
            setMessagesLoading(false);
            return;
          }
          if (res.conversation) setSelectedConversation(res.conversation);
          if (res.messages.length > 0 || !res.pending) {
            setMessages(res.messages);
            setHasMore(res.hasMore);
            setNextCursor(res.nextCursor);
            setMessagesLoading(false);
            const newest = res.messages[0]?.createdAt ?? 0;
            if (newest > 0) {
              if (activeConvRef.current?.conversationId === conversationId) {
                activeConvRef.current = {
                  conversationId,
                  lastMessageAt: Math.max(activeConvRef.current.lastMessageAt, newest),
                };
              }
              void markDingTalkViewed(targetEnvId, conversationId, newest, true).catch(
                () => undefined,
              );
            }
            window.requestAnimationFrame(() => {
              messagesEndRef.current?.scrollIntoView({ behavior: "auto" });
            });
          }
          if (res.pending && attempt < PENDING_POLL_MAX_ATTEMPTS) {
            msgPollTimerRef.current = window.setTimeout(() => {
              void runAttempt(attempt + 1);
            }, PENDING_POLL_MS);
            return;
          }
          setMessagesLoading(false);
        } catch (error) {
          if (conversationEpochRef.current !== options.epoch) return;
          setNotice({
            tone: "error",
            text: error instanceof WorkbenchApiError ? error.message : "读取消息失败。",
          });
          setMessagesLoading(false);
        }
      };
      await runAttempt(0);
    },
  );

  const refreshStatus = useStableCallback(
    async (targetEnvId: string, forceAuth: boolean = false) => {
      const next = await fetchDingTalkStatus(targetEnvId, forceAuth);
      if (envIdRef.current !== targetEnvId) return next;
      setStatus(next);
      if (next.auth.authenticated) {
        await loadConversations(targetEnvId);
      }
      return next;
    },
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads initial DingTalk status and cleans up viewed state on unmount
  useEffect(() => {
    let active = true;
    const init = async () => {
      setLoading(true);
      setUnavailable(null);
      const resolved = await resolveWorkbenchLocalEnvironment(localEnvironmentId);
      if (!active) return;
      if (!resolved) {
        envIdRef.current = null;
        setEnvId(null);
        setUnavailable("钉钉工作台仅在运行 Sidecar 的本机环境可用。");
        setLoading(false);
        return;
      }
      envIdRef.current = resolved;
      setEnvId(resolved);
      try {
        await refreshStatus(resolved);
      } catch (error) {
        if (!active) return;
        setUnavailable(error instanceof WorkbenchApiError ? error.message : "读取钉钉状态失败。");
      }
      if (active) setLoading(false);
    };
    void init();
    return () => {
      active = false;
      if (convPollTimerRef.current !== null) {
        window.clearTimeout(convPollTimerRef.current);
        convPollTimerRef.current = null;
      }
      if (msgPollTimerRef.current !== null) {
        window.clearTimeout(msgPollTimerRef.current);
        msgPollTimerRef.current = null;
      }
      const leavingEnv = envIdRef.current;
      const leavingConv = activeConvRef.current;
      if (leavingEnv && leavingConv) {
        void markDingTalkViewed(
          leavingEnv,
          leavingConv.conversationId,
          leavingConv.lastMessageAt,
          false,
        ).catch(() => undefined);
      }
      activeConvRef.current = null;
    };
  }, [localEnvironmentId, refreshStatus]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls the sidecar status timer while dws install or device login is in progress
  useEffect(() => {
    if (!envId) return;
    if (!status?.dws.installing && status?.login.state !== "pending") return;
    let active = true;
    const timer = window.setInterval(() => {
      void (async () => {
        try {
          const next = await fetchDingTalkStatus(envId, status.login.state === "pending");
          if (!active) return;
          setStatus(next);
          if (next.auth.authenticated) {
            await loadConversations(envId);
          }
        } catch {
          // Keep polling on transient error.
        }
      })();
    }, 1_500);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [envId, status?.dws.installing, status?.login.state, loadConversations]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- periodically syncs unread conversations while the DingTalk page is open
  useEffect(() => {
    if (!envId || !status?.auth.authenticated) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === "hidden") return;
      void loadConversations(envId).catch(() => undefined);
    }, BACKGROUND_REFRESH_MS);
    return () => {
      window.clearInterval(timer);
    };
  }, [envId, status?.auth.authenticated, loadConversations]);

  const handleInstallDws = async () => {
    if (!envId) return;
    setNotice(null);
    try {
      await startDingTalkDwsInstall(envId);
      await refreshStatus(envId);
      setNotice({ tone: "info", text: "已开始下载并校验 dws CLI…" });
    } catch (error) {
      setNotice({
        tone: "error",
        text: error instanceof WorkbenchApiError ? error.message : "启动 dws 安装失败。",
      });
    }
  };

  const handleStartLogin = async () => {
    if (!envId) return;
    setNotice(null);
    try {
      await startDingTalkLogin(envId);
      await refreshStatus(envId);
    } catch (error) {
      setNotice({
        tone: "error",
        text: error instanceof WorkbenchApiError ? error.message : "发起钉钉登录失败。",
      });
    }
  };

  const handleCancelLogin = async () => {
    if (!envId) return;
    try {
      await cancelDingTalkLogin(envId);
      await refreshStatus(envId);
    } catch {
      // Ignore cancel error.
    }
  };

  const handleSelectConversation = (conv: DingTalkConversationData) => {
    if (!envId) return;
    const previous = activeConvRef.current;
    if (previous && previous.conversationId !== conv.conversationId) {
      void markDingTalkViewed(envId, previous.conversationId, previous.lastMessageAt, false).catch(
        () => undefined,
      );
      setConversations((prev) =>
        prev.filter((item) => item.conversationId !== previous.conversationId),
      );
    }

    conversationEpochRef.current += 1;
    const epoch = conversationEpochRef.current;
    if (msgPollTimerRef.current !== null) {
      window.clearTimeout(msgPollTimerRef.current);
      msgPollTimerRef.current = null;
    }
    activeConvRef.current = {
      conversationId: conv.conversationId,
      lastMessageAt: conv.lastMessageAt ?? 0,
    };
    setSelectedId(conv.conversationId);
    setSelectedConversation({ ...conv, unreadCount: 0, atMe: false });
    setMessages([]);
    setHasMore(false);
    setNextCursor(null);
    setConversations((prev) =>
      prev.map((item) =>
        item.conversationId === conv.conversationId
          ? { ...item, unreadCount: 0, atMe: false }
          : item,
      ),
    );
    void markDingTalkViewed(envId, conv.conversationId, conv.lastMessageAt ?? 0, true).catch(
      () => undefined,
    );
    void loadMessages(envId, conv.conversationId, { epoch });
  };

  const handleSearchSubmit = async () => {
    if (!envId) return;
    const q = searchText.trim();
    if (!q) {
      setSearchResults(null);
      return;
    }
    setSearching(true);
    setNotice(null);
    try {
      for (let attempt = 0; attempt < 20; attempt += 1) {
        const res = await searchDingTalk(envId, q);
        if (!res.pending) {
          setSearchResults(res.conversations);
          setSearching(false);
          return;
        }
        await new Promise((resolve) => window.setTimeout(resolve, 400));
      }
      setNotice({ tone: "error", text: "搜索超时，请重试。" });
    } catch (error) {
      setNotice({
        tone: "error",
        text: error instanceof WorkbenchApiError ? error.message : "搜索失败。",
      });
    }
    setSearching(false);
  };

  const handleOpenAgents = async () => {
    if (!envId) return;
    setAgentsOpen(true);
    setAgentsLoading(true);
    try {
      const res = await fetchDingTalkAgents(envId, true);
      setAgents(res.agents);
    } catch (error) {
      setNotice({
        tone: "error",
        text: error instanceof WorkbenchApiError ? error.message : "读取智能体列表失败。",
      });
    }
    setAgentsLoading(false);
  };

  const handleSaveAgent = async (
    agent: DingTalkAgentData,
    patch: Partial<{
      enabled: boolean;
      replyScope: "group" | "direct";
      projectId: string | null;
      projectName: string | null;
      projectPath: string | null;
    }>,
  ) => {
    if (!envId) return;
    setSavingAgentId(agent.id);
    try {
      await saveDingTalkAgentSetting(envId, {
        id: agent.id,
        enabled: patch.enabled ?? agent.enabled,
        replyScope: patch.replyScope ?? agent.replyScope,
        projectId: patch.projectId !== undefined ? patch.projectId : agent.projectId,
        projectName: patch.projectName !== undefined ? patch.projectName : agent.projectName,
        projectPath: patch.projectPath !== undefined ? patch.projectPath : agent.projectPath,
      });
      const res = await fetchDingTalkAgents(envId, false);
      setAgents(res.agents);
    } catch (error) {
      setNotice({
        tone: "error",
        text: error instanceof WorkbenchApiError ? error.message : "保存智能体配置失败。",
      });
    }
    setSavingAgentId(null);
  };

  const handleOpenDispatch = async (msg: DingTalkMessageData) => {
    if (!envId) return;
    setDispatchMessage(msg);
    setScoreResult(null);
    setSelectedAgents([]);
    setScoring(true);
    try {
      const res = await scoreDingTalkDispatch(envId, msg.conversationId, msg.messageId);
      setScoreResult(res);
      if (res.suggestedAgentId) {
        setSelectedAgents([res.suggestedAgentId]);
      }
    } catch (error) {
      setNotice({
        tone: "error",
        text: error instanceof WorkbenchApiError ? error.message : "评分失败，请手动勾选智能体。",
      });
    }
    setScoring(false);
  };

  const toggleAgentSelection = (agentId: string) => {
    setSelectedAgents((prev) =>
      prev.includes(agentId) ? prev.filter((id) => id !== agentId) : [...prev, agentId],
    );
  };

  const handleConfirmDispatch = async () => {
    if (!envId || !dispatchMessage || selectedAgents.length === 0) return;
    setDispatching(true);
    setNotice(null);
    try {
      const prepared = await prepareDingTalkDispatch(
        envId,
        dispatchMessage.conversationId,
        dispatchMessage.messageId,
        selectedAgents,
      );
      const startedNames: string[] = [];
      const errors: string[] = [];
      for (const item of prepared.items) {
        if (!item.ok || !item.projectId || !item.prompt || !item.title) {
          errors.push(`${item.name}：${item.error ?? "配置不完整"}`);
          continue;
        }
        const threadId = newThreadId();
        const messageId = newMessageId();
        const createdAt = new Date().toISOString();
        const modelSelection = createModelSelection(
          ProviderInstanceId.make("codex"),
          item.model || "gpt-5.4",
          item.reasoningEffort
            ? [{ id: "reasoningEffort", value: item.reasoningEffort }]
            : undefined,
        );
        const turnResult = await startThreadTurn({
          environmentId: envId as EnvironmentId,
          input: {
            threadId,
            message: {
              messageId,
              role: "user",
              text: item.prompt,
              attachments: [],
            },
            modelSelection,
            titleSeed: item.title,
            runtimeMode: "full-access",
            interactionMode: "default",
            bootstrap: {
              createThread: {
                projectId: item.projectId as ProjectId,
                title: item.title,
                modelSelection,
                runtimeMode: "full-access",
                interactionMode: "default",
                branch: null,
                worktreePath: null,
                createdAt,
              },
            },
            createdAt,
          },
        });
        if (turnResult._tag === "Failure") {
          errors.push(`${item.name}：创建 T3 会话失败`);
          continue;
        }
        const track = await trackDingTalkDispatch(envId, {
          conversationId: dispatchMessage.conversationId,
          messageId: dispatchMessage.messageId,
          agentId: item.agentId,
          threadId,
        });
        startedNames.push(item.name);
        if (!track.cardSent && track.error) {
          errors.push(`${item.name}：${track.error}`);
        }
      }
      setDispatchMessage(null);
      if (selectedId) {
        void loadMessages(envId, selectedId, { epoch: conversationEpochRef.current });
      }
      if (errors.length > 0 && startedNames.length === 0) {
        setNotice({ tone: "error", text: errors.join("；") });
      } else if (errors.length > 0) {
        setNotice({
          tone: "info",
          text: `已派发：${startedNames.join("、")}；部分提示：${errors.join("；")}`,
        });
      } else {
        setNotice({
          tone: "success",
          text: `已成功派发给 ${startedNames.join("、")}，进度将自动同步至钉钉卡片。`,
        });
      }
    } catch (error) {
      setNotice({
        tone: "error",
        text: error instanceof WorkbenchApiError ? error.message : "派发失败。",
      });
    }
    setDispatching(false);
  };

  const visibleConversations = searchResults ?? conversations;
  const activeBadge = selectedConversation ? groupBadgeLabel(selectedConversation) : null;

  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background text-foreground">
        {notice ? (
          <div
            role="status"
            className={`mx-4 mt-2.5 flex shrink-0 items-center justify-between rounded-lg border px-3.5 py-2 text-xs ${
              notice.tone === "success"
                ? "border-success/40 bg-success/10 text-success"
                : notice.tone === "error"
                  ? "border-destructive/40 bg-destructive/10 text-destructive"
                  : "border-border bg-card text-foreground"
            }`}
          >
            <span>{notice.text}</span>
            <button
              type="button"
              aria-label="关闭提示"
              className="ml-2 text-muted-foreground hover:text-foreground"
              onClick={() => setNotice(null)}
            >
              <XIcon className="size-3.5" />
            </button>
          </div>
        ) : null}

        {loading ? (
          <div className="flex flex-1 items-center justify-center gap-2 text-sm text-muted-foreground">
            <Spinner size="sm" aria-hidden="true" />
            <span>正在连接本机钉钉工作台…</span>
          </div>
        ) : unavailable ? (
          <div className="flex flex-1 items-center justify-center p-6 text-sm text-muted-foreground">
            {unavailable}
          </div>
        ) : !status?.dws.installed ? (
          <div className="flex flex-1 items-center justify-center p-6">
            <div className="flex w-full max-w-md flex-col gap-3 rounded-xl border border-border bg-card p-6 shadow-xs">
              <h2 className="text-base font-semibold">安装钉钉 dws CLI</h2>
              <p className="text-sm text-muted-foreground">
                钉钉工作台需要本机 dws CLI（{status?.dws.expectedVersion ?? "v1.0.68"}
                ），下载后将自动校验 SHA-256。
              </p>
              {status?.dws.installError ? (
                <p className="text-xs text-destructive">上次安装失败：{status.dws.installError}</p>
              ) : null}
              <Button disabled={status?.dws.installing} onClick={() => void handleInstallDws()}>
                {status?.dws.installing
                  ? status.dws.totalBytes
                    ? `下载中 ${formatBytes(status.dws.downloadedBytes)} / ${formatBytes(status.dws.totalBytes)}`
                    : "正在下载 dws…"
                  : "安装 dws CLI"}
              </Button>
            </div>
          </div>
        ) : !status.auth.authenticated ? (
          <div className="flex flex-1 items-center justify-center p-6">
            <div className="flex w-full max-w-md flex-col gap-3 rounded-xl border border-border bg-card p-6 shadow-xs">
              <h2 className="text-base font-semibold">登录钉钉账号</h2>
              <p className="text-sm text-muted-foreground">
                通过设备码完成本机 dws 登录，登录态仅保存在本机，工作台不会持久化消息正文。
              </p>
              {status.login.state === "pending" ? (
                <div className="flex flex-col gap-2 rounded-lg border border-border bg-background p-3">
                  {status.login.userCode ? (
                    <div className="text-sm">
                      设备码：
                      <span className="font-mono font-semibold">{status.login.userCode}</span>
                    </div>
                  ) : null}
                  {status.login.verificationUri ? (
                    <a
                      href={status.login.verificationUri}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-1 break-all text-sm text-primary underline underline-offset-4"
                    >
                      打开钉钉授权页
                      <ExternalLinkIcon className="size-3.5 shrink-0" />
                    </a>
                  ) : null}
                  <div className="flex justify-end">
                    <Button size="xs" variant="ghost" onClick={() => void handleCancelLogin()}>
                      取消登录
                    </Button>
                  </div>
                </div>
              ) : (
                <Button onClick={() => void handleStartLogin()}>发起钉钉登录</Button>
              )}
            </div>
          </div>
        ) : (
          <div className="flex min-h-0 flex-1">
            {/* Left column: native DingTalk conversation list */}
            <aside className="flex w-76 shrink-0 flex-col border-r border-border/80 bg-card/40">
              <div className="flex h-13 shrink-0 items-center gap-1.5 border-b border-border/70 px-3">
                <div className="flex min-w-0 flex-1 items-center gap-1.5 rounded-lg border border-input bg-background px-2">
                  <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" />
                  <Input
                    unstyled
                    value={searchText}
                    onChange={(event) => {
                      setSearchText(event.target.value);
                      if (!event.target.value.trim()) setSearchResults(null);
                    }}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") void handleSearchSubmit();
                    }}
                    placeholder="搜索群聊、联系人或消息"
                    size="sm"
                  />
                  {searchText ? (
                    <button
                      type="button"
                      aria-label="清空搜索"
                      className="shrink-0 text-muted-foreground hover:text-foreground"
                      onClick={() => {
                        setSearchText("");
                        setSearchResults(null);
                      }}
                    >
                      <XIcon className="size-3.5" />
                    </button>
                  ) : null}
                </div>
                <Button
                  size="icon-xs"
                  variant="ghost"
                  title="刷新会话"
                  disabled={searching}
                  onClick={() => {
                    if (searchText.trim()) {
                      void handleSearchSubmit();
                    } else if (envId) {
                      void refreshStatus(envId, true);
                    }
                  }}
                >
                  <RefreshCwIcon className="size-3.5" />
                </Button>
                <Button
                  size="icon-xs"
                  variant="ghost"
                  title="智能体配置"
                  onClick={() => void handleOpenAgents()}
                >
                  <Settings2Icon className="size-3.5" />
                </Button>
              </div>

              <div className="flex items-center justify-between px-3 py-1.5 text-xs text-muted-foreground">
                <span className="font-medium text-foreground/80">
                  {searchResults ? `搜索结果（${visibleConversations.length}）` : "未读消息"}
                </span>
                {conversationsPending ? (
                  <span className="inline-flex items-center gap-1">
                    <Spinner size="xs" aria-hidden="true" />
                    同步中
                  </span>
                ) : null}
              </div>

              <div className="flex-1 space-y-0.5 overflow-y-auto px-2 pb-2">
                {visibleConversations.length === 0 ? (
                  <div className="px-3 py-8 text-center text-xs text-muted-foreground">
                    {conversationsPending
                      ? "正在同步钉钉未读会话…"
                      : searchResults
                        ? "没有匹配的会话"
                        : "暂无未读会话，可在上方搜索群聊或联系人"}
                  </div>
                ) : (
                  visibleConversations.map((conv) => {
                    const active = selectedId === conv.conversationId;
                    const title = conv.title || (conv.singleChat ? "私聊" : "未命名群聊");
                    const badge = groupBadgeLabel(conv);
                    return (
                      <button
                        key={conv.conversationId}
                        type="button"
                        className={`flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors ${
                          active ? "bg-primary/12 text-foreground" : "hover:bg-accent/60"
                        }`}
                        onClick={() => handleSelectConversation(conv)}
                      >
                        <div
                          className={`flex size-9 shrink-0 items-center justify-center rounded-lg text-xs font-semibold ${avatarColorClass(
                            conv.conversationId,
                          )}`}
                        >
                          {avatarLabel(title)}
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center justify-between gap-1.5">
                            <div className="flex min-w-0 items-center gap-1">
                              <span className="truncate text-sm font-medium text-foreground">
                                {title}
                              </span>
                              {badge ? (
                                <span className="shrink-0 rounded border border-primary/35 bg-primary/8 px-1 py-0 text-xs leading-4 text-primary">
                                  {badge}
                                </span>
                              ) : null}
                            </div>
                            <span className="shrink-0 text-xs text-muted-foreground">
                              {formatConversationTime(conv.lastMessageAt)}
                            </span>
                          </div>
                          <div className="mt-0.5 flex items-center justify-between gap-2">
                            <span className="truncate text-xs text-muted-foreground">
                              {conv.atMe ? (
                                <span className="mr-1 font-medium text-warning">[@我]</span>
                              ) : conv.unreadCount > 0 && conv.muted ? (
                                <span className="mr-1">[{conv.unreadCount}条]</span>
                              ) : null}
                              {conv.preview ?? (conv.singleChat ? "单聊" : "群聊")}
                            </span>
                            {conv.unreadCount > 0 ? (
                              <span
                                className={`shrink-0 rounded-full px-1.5 py-0 text-xs font-medium leading-4 ${
                                  conv.muted
                                    ? "bg-muted text-muted-foreground"
                                    : "bg-destructive text-destructive-foreground"
                                }`}
                              >
                                {conv.unreadCount > 99 ? "99+" : conv.unreadCount}
                              </span>
                            ) : null}
                          </div>
                        </div>
                      </button>
                    );
                  })
                )}
              </div>

              <div className="flex shrink-0 items-center justify-between gap-2 border-t border-border/70 px-3 py-2 text-xs text-muted-foreground">
                <span className="truncate">
                  {status.auth.userName ?? "已登录"}
                  {status.auth.corpName ? ` · ${status.auth.corpName}` : ""}
                </span>
                <span className="inline-flex shrink-0 items-center gap-1.5">
                  <span
                    className={`size-1.5 rounded-full ${
                      status.events.running ? "bg-success" : "bg-warning"
                    }`}
                  />
                  {status.events.running ? "实时" : "等待"}
                </span>
              </div>
            </aside>

            {/* Right column: native DingTalk chat stream */}
            <section className="flex min-w-0 flex-1 flex-col bg-background">
              {!selectedId ? (
                <div className="flex flex-1 flex-col items-center justify-center gap-2 text-sm text-muted-foreground">
                  <MessageSquareIcon className="size-8 opacity-30" />
                  <span>从左侧选择一个会话查看消息，悬停消息可派发给智能体</span>
                </div>
              ) : (
                <>
                  <header className="flex h-13 shrink-0 items-center justify-between gap-3 border-b border-border/70 bg-background px-4">
                    <div className="flex min-w-0 items-center gap-2.5">
                      <div
                        className={`flex size-8 shrink-0 items-center justify-center rounded-lg text-xs font-semibold ${avatarColorClass(
                          selectedId,
                        )}`}
                      >
                        {avatarLabel(selectedConversation?.title || "钉钉")}
                      </div>
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5">
                          <h1 className="truncate text-sm font-semibold text-foreground">
                            {selectedConversation?.title || "钉钉会话"}
                          </h1>
                          {selectedConversation?.memberCount ? (
                            <span className="inline-flex shrink-0 items-center gap-0.5 text-xs text-muted-foreground">
                              <UsersIcon className="size-3" />
                              {selectedConversation.memberCount}
                            </span>
                          ) : null}
                          {activeBadge ? (
                            <span className="shrink-0 rounded border border-primary/35 bg-primary/8 px-1.5 py-0 text-xs leading-4 text-primary">
                              {activeBadge}
                            </span>
                          ) : null}
                        </div>
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      {hasMore && nextCursor && envId ? (
                        <Button
                          size="xs"
                          variant="outline"
                          disabled={messagesLoading}
                          onClick={() =>
                            void loadMessages(envId, selectedId, {
                              before: nextCursor,
                              epoch: conversationEpochRef.current,
                            })
                          }
                        >
                          加载更早消息
                        </Button>
                      ) : null}
                      <Button size="xs" variant="ghost" onClick={() => void handleOpenAgents()}>
                        <Settings2Icon className="mr-1 size-3.5" />
                        智能体配置
                      </Button>
                    </div>
                  </header>

                  <div className="flex-1 space-y-4 overflow-y-auto bg-muted/20 px-5 py-4 dark:bg-background">
                    {messagesLoading && messages.length === 0 ? (
                      <div className="flex items-center justify-center gap-2 py-12 text-xs text-muted-foreground">
                        <Spinner size="sm" aria-hidden="true" />
                        <span>正在加载消息…</span>
                      </div>
                    ) : messages.length === 0 ? (
                      <div className="py-12 text-center text-xs text-muted-foreground">
                        暂无消息
                      </div>
                    ) : (
                      messages
                        .slice()
                        .reverse()
                        .map((msg) => (
                          <div
                            key={msg.messageId}
                            className={`group flex items-start gap-2.5 ${
                              msg.mine ? "flex-row-reverse" : ""
                            }`}
                          >
                            <div
                              className={`mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg text-xs font-semibold ${avatarColorClass(
                                msg.senderId ?? msg.senderName,
                              )}`}
                            >
                              {avatarLabel(msg.senderName)}
                            </div>
                            <div
                              className={`flex min-w-0 max-w-[76%] flex-col ${
                                msg.mine ? "items-end" : "items-start"
                              }`}
                            >
                              <div
                                className={`mb-1 flex items-center gap-2 text-xs text-muted-foreground ${
                                  msg.mine ? "flex-row-reverse" : ""
                                }`}
                              >
                                <span className="font-medium text-foreground/80">
                                  {msg.senderName}
                                </span>
                                <span>{formatMessageTime(msg.createdAt)}</span>
                              </div>
                              <div
                                className={`flex items-end gap-2 ${
                                  msg.mine ? "flex-row-reverse" : ""
                                }`}
                              >
                                <div
                                  className={`rounded-2xl px-3.5 py-2.5 text-sm leading-6 ${
                                    msg.mine
                                      ? "rounded-tr-sm border border-primary/25 bg-primary/12 text-foreground"
                                      : "rounded-tl-sm border border-border/60 bg-card text-foreground shadow-2xs"
                                  }`}
                                >
                                  {msg.quotedMessage ? (
                                    <div className="mb-2 rounded-lg border-l-2 border-primary/50 bg-muted/60 px-2.5 py-1.5 text-xs text-muted-foreground">
                                      <div className="font-medium text-foreground/80">
                                        {msg.quotedMessage.senderName}：
                                      </div>
                                      <div className="mt-0.5 line-clamp-2 whitespace-pre-wrap break-words">
                                        {msg.quotedMessage.text}
                                      </div>
                                    </div>
                                  ) : null}
                                  {msg.cardTitle ? (
                                    <div className="mb-1 text-xs font-semibold text-primary">
                                      {msg.cardTitle}
                                    </div>
                                  ) : null}
                                  <div className="whitespace-pre-wrap break-words">
                                    {msg.text
                                      ? renderMessageText(msg.text)
                                      : msg.unsupported
                                        ? "[非文本消息，请在钉钉客户端查看]"
                                        : ""}
                                  </div>
                                </div>
                                <div className="shrink-0 opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100">
                                  <Button
                                    size="xs"
                                    variant="outline"
                                    onClick={() => void handleOpenDispatch(msg)}
                                  >
                                    <SendIcon className="mr-1 size-3" />
                                    派发智能体
                                  </Button>
                                </div>
                              </div>

                              {(msg.reactions && msg.reactions.length > 0) ||
                              (msg.dispatchedAgents && msg.dispatchedAgents.length > 0) ? (
                                <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                                  {msg.reactions?.map((reaction) => (
                                    <span
                                      key={reaction.emoji}
                                      className="inline-flex items-center gap-1 rounded-full border border-border/70 bg-card px-2 py-0.5 text-xs text-muted-foreground"
                                    >
                                      <span>{reaction.emoji}</span>
                                      <span>{reaction.count}</span>
                                    </span>
                                  ))}
                                  {msg.dispatchedAgents?.map((mark) => (
                                    <Link
                                      key={`${mark.agentId}-${mark.threadId}`}
                                      to="/$environmentId/$threadId"
                                      params={{
                                        environmentId: envId ?? "",
                                        threadId: mark.threadId,
                                      }}
                                      className="inline-flex items-center gap-1 rounded-full border border-primary/30 bg-primary/10 px-2.5 py-0.5 text-xs text-primary hover:underline"
                                    >
                                      <BotIcon className="size-3" />
                                      已派发：{mark.name}
                                    </Link>
                                  ))}
                                </div>
                              ) : null}
                            </div>
                          </div>
                        ))
                    )}
                    <div ref={messagesEndRef} />
                  </div>
                </>
              )}
            </section>
          </div>
        )}

        {/* Agent settings modal */}
        {agentsOpen ? (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-background/80 p-4 backdrop-blur-xs">
            <div className="flex max-h-[80vh] w-full max-w-2xl flex-col rounded-xl border border-border bg-card shadow-lg">
              <div className="flex items-center justify-between border-b border-border px-4 py-3">
                <h2 className="text-sm font-semibold">钉钉派发智能体配置</h2>
                <Button size="xs" variant="ghost" onClick={() => setAgentsOpen(false)}>
                  <XIcon className="size-4" />
                </Button>
              </div>
              <div className="flex-1 space-y-3 overflow-y-auto p-4">
                {agentsLoading ? (
                  <div className="text-sm text-muted-foreground">正在读取子代理列表…</div>
                ) : agents.length === 0 ? (
                  <div className="text-sm text-muted-foreground">
                    未发现可用的 Codex 子代理（请检查 Magpie 资料库或本地 Codex agents 目录）。
                  </div>
                ) : (
                  agents.map((agent) => (
                    <div
                      key={agent.id}
                      className="flex flex-col gap-2 rounded-lg border border-border bg-background p-3"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div>
                          <div className="text-sm font-medium">{agent.name}</div>
                          <div className="text-xs text-muted-foreground">{agent.description}</div>
                        </div>
                        <label className="flex items-center gap-1.5 text-xs">
                          <input
                            type="checkbox"
                            checked={agent.enabled}
                            disabled={savingAgentId === agent.id}
                            onChange={(event) =>
                              void handleSaveAgent(agent, { enabled: event.target.checked })
                            }
                          />
                          启用派发
                        </label>
                      </div>
                      <div className="flex flex-wrap items-center gap-3 text-xs">
                        <label className="flex items-center gap-1.5">
                          <span className="text-muted-foreground">工作项目：</span>
                          <select
                            className="rounded border border-border bg-card px-2 py-1 text-xs"
                            value={agent.projectId ?? ""}
                            disabled={savingAgentId === agent.id}
                            onChange={(event) => {
                              const proj = localProjects.find((p) => p.id === event.target.value);
                              void handleSaveAgent(agent, {
                                projectId: proj?.id ?? null,
                                projectName: proj?.title ?? null,
                                projectPath: proj?.workspaceRoot ?? null,
                              });
                            }}
                          >
                            <option value="">请选择项目</option>
                            {localProjects.map((project) => (
                              <option key={project.id} value={project.id}>
                                {project.title}
                              </option>
                            ))}
                          </select>
                        </label>
                        <label className="flex items-center gap-1.5">
                          <span className="text-muted-foreground">回复范围：</span>
                          <select
                            className="rounded border border-border bg-card px-2 py-1 text-xs"
                            value={agent.replyScope}
                            disabled={savingAgentId === agent.id}
                            onChange={(event) =>
                              void handleSaveAgent(agent, {
                                replyScope: event.target.value === "direct" ? "direct" : "group",
                              })
                            }
                          >
                            <option value="group">原群回复</option>
                            <option value="direct">私聊发送人</option>
                          </select>
                        </label>
                      </div>
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>
        ) : null}

        {/* Manual dispatch modal */}
        {dispatchMessage ? (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-background/80 p-4 backdrop-blur-xs">
            <div className="flex max-h-[80vh] w-full max-w-lg flex-col rounded-xl border border-border bg-card shadow-lg">
              <div className="flex items-center justify-between border-b border-border px-4 py-3">
                <h2 className="text-sm font-semibold">手动派发给智能体</h2>
                <Button size="xs" variant="ghost" onClick={() => setDispatchMessage(null)}>
                  <XIcon className="size-4" />
                </Button>
              </div>
              <div className="flex-1 space-y-3 overflow-y-auto p-4">
                <div className="rounded-lg border border-warning/40 bg-warning/10 p-2.5 text-xs text-warning">
                  安全提示：派发会为所选智能体创建全权限 Codex
                  会话（可读写对应项目并执行命令）。外部钉钉消息可能包含提示注入，请先确认消息可信再派发。
                </div>
                <div className="rounded-lg border border-border bg-background p-2.5 text-xs text-muted-foreground">
                  <div className="font-medium text-foreground">{dispatchMessage.senderName}</div>
                  <div className="mt-1 line-clamp-3">{dispatchMessage.text}</div>
                </div>
                {scoring ? (
                  <div className="text-xs text-muted-foreground">
                    正在使用 Gemini 评估匹配智能体…
                  </div>
                ) : !scoreResult || scoreResult.candidates.length === 0 ? (
                  <div className="text-xs text-muted-foreground">
                    暂无已启用的智能体，请先在「智能体配置」中启用并绑定项目。
                  </div>
                ) : (
                  <div className="space-y-2">
                    {scoreResult.candidates.map((candidate) => (
                      <label
                        key={candidate.agentId}
                        className="flex items-start gap-2.5 rounded-lg border border-border bg-background p-2.5 text-xs"
                      >
                        <input
                          type="checkbox"
                          className="mt-0.5"
                          disabled={!candidate.ready}
                          checked={selectedAgents.includes(candidate.agentId)}
                          onChange={() => toggleAgentSelection(candidate.agentId)}
                        />
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-medium text-foreground">{candidate.name}</span>
                            {candidate.score !== null ? (
                              <span className="text-muted-foreground">
                                匹配度 {Math.round(candidate.score * 100)}%
                              </span>
                            ) : null}
                          </div>
                          <div className="text-muted-foreground">{candidate.description}</div>
                          {!candidate.ready ? (
                            <div className="text-destructive">未绑定工作项目，无法派发</div>
                          ) : null}
                        </div>
                      </label>
                    ))}
                  </div>
                )}
              </div>
              <div className="flex justify-end gap-2 border-t border-border px-4 py-3">
                <Button size="sm" variant="outline" onClick={() => setDispatchMessage(null)}>
                  取消
                </Button>
                <Button
                  size="sm"
                  disabled={dispatching || selectedAgents.length === 0}
                  onClick={() => void handleConfirmDispatch()}
                >
                  {dispatching ? "正在派发…" : "确认派发"}
                </Button>
              </div>
            </div>
          </div>
        ) : null}
      </div>
    </SidebarInset>
  );
}
