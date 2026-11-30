/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom workbench page */
import { useAtomValue } from "@effect/atom-react";
import { ProviderInstanceId, type EnvironmentId, type ProjectId } from "@t3tools/contracts";
import { createModelSelection } from "@t3tools/shared/model";
import { Link } from "@tanstack/react-router";
import {
  BotIcon,
  ExternalLinkIcon,
  RefreshCwIcon,
  SearchIcon,
  SendIcon,
  Settings2Icon,
  XIcon,
} from "lucide-react";
import { useEffect, useState } from "react";

import { useStableCallback } from "../../hooks/useStableCallback";
import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem } from "../../components/WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "../../components/WorkspacePageHeader";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { SidebarInset } from "../../components/ui/sidebar";
import { isElectron } from "../../env";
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

function formatShortTime(ts: number | null): string {
  if (!ts) return "";
  const date = new Date(ts);
  const pad = (v: number) => String(v).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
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

  const localProjects = allProjects.filter((project) => project.environmentId === envId);

  const loadConversations = useStableCallback(async (targetEnvId: string) => {
    const res = await fetchDingTalkConversations(targetEnvId);
    setConversations(res.conversations);
    return res;
  });

  const loadMessages = async (targetEnvId: string, conversationId: string, before?: number) => {
    setMessagesLoading(true);
    try {
      const res = await fetchDingTalkMessages(targetEnvId, conversationId, {
        limit: 40,
        ...(before ? { before } : {}),
      });
      if (before) {
        setMessages((prev) => {
          const seen = new Set(prev.map((m) => m.messageId));
          return [...prev, ...res.messages.filter((m) => !seen.has(m.messageId))];
        });
      } else {
        setMessages(res.messages);
        if (res.conversation) setSelectedConversation(res.conversation);
        const newest = res.messages[0]?.createdAt ?? 0;
        if (newest > 0) {
          void markDingTalkViewed(targetEnvId, conversationId, newest, true).catch(() => undefined);
        }
      }
      setHasMore(res.hasMore);
      setNextCursor(res.nextCursor);
    } catch (error) {
      setNotice({
        tone: "error",
        text: error instanceof WorkbenchApiError ? error.message : "读取消息失败。",
      });
    }
    setMessagesLoading(false);
  };

  const refreshStatus = useStableCallback(
    async (targetEnvId: string, forceAuth: boolean = false) => {
      const next = await fetchDingTalkStatus(targetEnvId, forceAuth);
      setStatus(next);
      if (next.auth.authenticated) {
        await loadConversations(targetEnvId);
      }
      return next;
    },
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads initial DingTalk status from the local sidecar on mount/environment change
  useEffect(() => {
    let active = true;
    const init = async () => {
      setLoading(true);
      setUnavailable(null);
      const resolved = await resolveWorkbenchLocalEnvironment(localEnvironmentId);
      if (!active) return;
      if (!resolved) {
        setEnvId(null);
        setUnavailable("钉钉工作台仅在运行 Sidecar 的本机环境可用。");
        setLoading(false);
        return;
      }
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
    setSelectedId(conv.conversationId);
    setSelectedConversation(conv);
    void loadMessages(envId, conv.conversationId);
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
    const next = {
      id: agent.id,
      enabled: patch.enabled ?? agent.enabled,
      replyScope: patch.replyScope ?? agent.replyScope,
      projectId: patch.projectId !== undefined ? patch.projectId : agent.projectId,
      projectName: patch.projectName !== undefined ? patch.projectName : agent.projectName,
      projectPath: patch.projectPath !== undefined ? patch.projectPath : agent.projectPath,
    };
    try {
      await saveDingTalkAgentSetting(envId, next);
      const refreshed = await fetchDingTalkAgents(envId);
      setAgents(refreshed.agents);
    } catch (error) {
      setNotice({
        tone: "error",
        text: error instanceof WorkbenchApiError ? error.message : "保存智能体配置失败。",
      });
    }
    setSavingAgentId(null);
  };

  const handleOpenDispatch = async (message: DingTalkMessageData) => {
    if (!envId) return;
    setDispatchMessage(message);
    setScoreResult(null);
    setSelectedAgents([]);
    setScoring(true);
    try {
      const res = await scoreDingTalkDispatch(envId, message.conversationId, message.messageId);
      setScoreResult(res);
      if (res.suggestedAgentId) {
        setSelectedAgents([res.suggestedAgentId]);
      }
    } catch (error) {
      setNotice({
        tone: "error",
        text: error instanceof WorkbenchApiError ? error.message : "智能体评分失败。",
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
        void loadMessages(envId, selectedId);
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

  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background text-foreground">
        {/* Header */}
        <WorkspacePageHeader
          electron={isElectron}
          className="justify-between border-b border-border bg-background"
        >
          <div className="flex min-w-0 items-center gap-3">
            <WorkspaceBreadcrumb ariaLabel="钉钉工作台面包屑">
              <WorkspaceBreadcrumbItem current>
                <h1 className="truncate">钉钉工作台</h1>
              </WorkspaceBreadcrumbItem>
            </WorkspaceBreadcrumb>
            {status?.auth.authenticated ? (
              <span className="truncate text-xs text-muted-foreground">
                {status.auth.userName ?? "已登录"}
                {status.auth.corpName ? ` · ${status.auth.corpName}` : ""}
                {status.events.running ? " · 实时事件已连接" : " · 等待事件流"}
              </span>
            ) : null}
          </div>
          {envId ? (
            <div className="flex shrink-0 items-center gap-2 [-webkit-app-region:no-drag]">
              <Button size="sm" variant="outline" onClick={() => void handleOpenAgents()}>
                <Settings2Icon className="mr-1.5 size-3.5" />
                智能体配置
              </Button>
              <Button size="sm" variant="outline" onClick={() => void refreshStatus(envId, true)}>
                <RefreshCwIcon className="mr-1.5 size-3.5" />
                刷新
              </Button>
            </div>
          ) : null}
        </WorkspacePageHeader>

        {notice ? (
          <div
            role="status"
            className={`mx-4 mt-3 flex items-center justify-between rounded-lg border px-3.5 py-2 text-sm ${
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
          <div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">
            正在连接本机钉钉工作台…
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
                      className="inline-flex items-center gap-1 text-sm text-primary underline underline-offset-4 break-all"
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
            {/* Left conversation list */}
            <aside className="flex w-72 shrink-0 flex-col border-r border-border bg-card/40">
              <div className="flex items-center gap-1.5 border-b border-border p-2.5">
                <Input
                  value={searchText}
                  onChange={(event) => {
                    setSearchText(event.target.value);
                    if (!event.target.value.trim()) setSearchResults(null);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") void handleSearchSubmit();
                  }}
                  placeholder="搜索群聊、联系人或消息…"
                  size="sm"
                />
                <Button
                  size="xs"
                  variant="outline"
                  disabled={searching}
                  onClick={() => void handleSearchSubmit()}
                >
                  <SearchIcon className="size-3.5" />
                </Button>
              </div>
              <div className="flex-1 overflow-y-auto">
                {visibleConversations.length === 0 ? (
                  <div className="p-4 text-center text-xs text-muted-foreground">
                    {searchResults ? "没有匹配的会话" : "暂无未读会话，可在上方搜索群聊或联系人"}
                  </div>
                ) : (
                  visibleConversations.map((conv) => {
                    const active = selectedId === conv.conversationId;
                    return (
                      <button
                        key={conv.conversationId}
                        type="button"
                        className={`flex w-full flex-col gap-1 border-b border-border/60 px-3 py-2.5 text-left transition-colors ${
                          active ? "bg-accent text-accent-foreground" : "hover:bg-accent/40"
                        }`}
                        onClick={() => handleSelectConversation(conv)}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="truncate text-sm font-medium">
                            {conv.title || (conv.singleChat ? "私聊" : "未命名群聊")}
                          </span>
                          <span className="shrink-0 text-2xs text-muted-foreground">
                            {formatShortTime(conv.lastMessageAt)}
                          </span>
                        </div>
                        <div className="flex items-center justify-between gap-2">
                          <span className="truncate text-xs text-muted-foreground">
                            {conv.preview ?? (conv.singleChat ? "单聊" : "群聊")}
                          </span>
                          <div className="flex shrink-0 items-center gap-1">
                            {conv.atMe ? (
                              <span className="rounded bg-destructive/15 px-1.5 py-0.5 text-3xs font-medium text-destructive">
                                @我
                              </span>
                            ) : null}
                            {conv.unreadCount > 0 ? (
                              <span className="rounded-full bg-primary/15 px-1.5 py-0.5 text-3xs font-medium text-primary">
                                {conv.unreadCount}
                              </span>
                            ) : null}
                          </div>
                        </div>
                      </button>
                    );
                  })
                )}
              </div>
            </aside>

            {/* Right message stream */}
            <section className="flex min-w-0 flex-1 flex-col">
              {!selectedId ? (
                <div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">
                  从左侧选择一个会话查看消息并手动派发给智能体
                </div>
              ) : (
                <>
                  <div className="flex items-center justify-between border-b border-border px-4 py-2.5">
                    <div className="min-w-0">
                      <div className="truncate text-sm font-semibold">
                        {selectedConversation?.title || "钉钉会话"}
                      </div>
                      <div className="text-xs text-muted-foreground">
                        {selectedConversation?.singleChat ? "单聊" : "群聊"}
                        {selectedConversation?.memberCount
                          ? ` · ${selectedConversation.memberCount} 人`
                          : ""}
                      </div>
                    </div>
                    {hasMore && nextCursor && envId ? (
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={messagesLoading}
                        onClick={() => void loadMessages(envId, selectedId, nextCursor)}
                      >
                        加载更早消息
                      </Button>
                    ) : null}
                  </div>

                  <div className="flex-1 space-y-3 overflow-y-auto p-4">
                    {messagesLoading && messages.length === 0 ? (
                      <div className="text-center text-xs text-muted-foreground">正在加载消息…</div>
                    ) : messages.length === 0 ? (
                      <div className="text-center text-xs text-muted-foreground">暂无消息</div>
                    ) : (
                      messages
                        .slice()
                        .reverse()
                        .map((msg) => (
                          <div
                            key={msg.messageId}
                            className="rounded-lg border border-border bg-card p-3"
                          >
                            <div className="mb-1 flex items-center justify-between gap-2">
                              <div className="flex items-center gap-2 text-xs">
                                <span className="font-medium text-foreground">
                                  {msg.senderName}
                                </span>
                                <span className="text-muted-foreground">
                                  {formatShortTime(msg.createdAt)}
                                </span>
                              </div>
                              <Button
                                size="xs"
                                variant="outline"
                                onClick={() => void handleOpenDispatch(msg)}
                              >
                                <SendIcon className="mr-1 size-3" />
                                派发智能体
                              </Button>
                            </div>
                            {msg.quotedMessage ? (
                              <div className="mb-1.5 rounded border-l-2 border-border bg-muted/40 px-2 py-1 text-xs text-muted-foreground">
                                回复 {msg.quotedMessage.senderName}：{msg.quotedMessage.text}
                              </div>
                            ) : null}
                            {msg.cardTitle ? (
                              <div className="mb-1 text-xs font-medium text-primary">
                                {msg.cardTitle}
                              </div>
                            ) : null}
                            <div className="whitespace-pre-wrap break-words text-sm text-foreground">
                              {msg.text ||
                                (msg.unsupported ? "[非文本消息，请在钉钉客户端查看]" : "")}
                            </div>
                            {msg.dispatchedAgents && msg.dispatchedAgents.length > 0 ? (
                              <div className="mt-2 flex flex-wrap gap-1.5">
                                {msg.dispatchedAgents.map((mark) => (
                                  <Link
                                    key={`${mark.agentId}-${mark.threadId}`}
                                    to="/$environmentId/$threadId"
                                    params={{
                                      environmentId: envId ?? "",
                                      threadId: mark.threadId,
                                    }}
                                    className="inline-flex items-center gap-1 rounded bg-primary/10 px-2 py-0.5 text-xs text-primary hover:underline"
                                  >
                                    <BotIcon className="size-3" />
                                    已派发：{mark.name}
                                  </Link>
                                ))}
                              </div>
                            ) : null}
                          </div>
                        ))
                    )}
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
                    暂无已启用的智能体，请先在右上角「智能体配置」中启用并绑定项目。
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
