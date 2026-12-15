/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom workbench sidebar launcher */
import { useLocation, useNavigate } from "@tanstack/react-router";
import {
  BookCheckIcon,
  ChartNoAxesColumnIcon,
  HashIcon,
  LayoutGridIcon,
  LibraryBigIcon,
  MessageSquareDotIcon,
  SendIcon,
} from "lucide-react";
import { useEffect, useState, type ComponentType, type ReactNode } from "react";

import { IssueGlyph } from "../../components/issue/issuePresentation";
import { readIssueListPreferences } from "../../components/issue/issueListPreferences";
import { PullRequestGlyph } from "../../components/pullRequest/pullRequestIcons";
import { readPullRequestListPreferences } from "../../components/pullRequest/pullRequestListPreferences";
import { Popover, PopoverPopup, PopoverTrigger } from "../../components/ui/popover";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { SidebarMenuButton, SidebarMenuItem } from "../../components/ui/sidebar";
import { useHiddenNavigationEntries } from "../../hooks/useHiddenNavigationEntries";
import { cn } from "../../lib/utils";
import { useIssuesSupported, usePullRequestsSupported } from "../../state/environments";
import {
  DingTalkQuickSendDialog,
  formatDingTalkQuickSendShortcut,
} from "../dingtalk/DingTalkQuickSendDialog";
import {
  formatDingTalkAtMeTooltip,
  formatDingTalkBadgeCount,
  formatDingTalkBadgePhrase,
} from "../dingtalk/dingtalkAtMeBadge";
import { useDingTalkAtMeBadge } from "../dingtalk/useDingTalkAtMeBadge";
import { formatSlackCompanionShortcut, useSlackCompanionStore } from "../slack/slackCompanionStore";
import { formatSlackSummaryTooltip, useSlackSummaryPolling } from "../slack/useSlackSummary";

const WORKBENCH_LAUNCHER_LABEL = "工作台";

interface WorkbenchSidebarApp {
  readonly id: "library" | "knowledge";
  readonly path: "/library" | "/knowledge";
  readonly label: string;
  readonly description: string;
  readonly icon: ComponentType<{ readonly className?: string }>;
}

const WORKBENCH_POPOVER_APPS: readonly WorkbenchSidebarApp[] = [
  {
    id: "library",
    path: "/library",
    label: "本地资料库",
    description: "文档检索、网页抓取与 @ 引用",
    icon: LibraryBigIcon,
  },
  {
    id: "knowledge",
    path: "/knowledge",
    label: "知识库",
    description: "Hindsight 知识页与项目规则文件",
    icon: BookCheckIcon,
  },
];

interface WorkbenchDevEntry {
  readonly id: "pull-requests" | "issues" | "usage";
  readonly path: "/pull-requests" | "/issues" | "/usage";
  readonly label: string;
  readonly description: string;
  readonly icon: ReactNode;
  readonly onClick: () => void;
}

function isPathActive(pathname: string, targetPath: string): boolean {
  return pathname === targetPath || pathname.startsWith(`${targetPath}/`);
}

export function SidebarWorkbenchLauncher({
  environmentId,
  onNavigate,
}: {
  readonly environmentId: string;
  readonly onNavigate?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [quickSendOpen, setQuickSendOpen] = useState(false);
  const navigate = useNavigate();
  const pathname = useLocation({
    select: (location) => location.pathname,
  });
  const pullRequestsSupported = usePullRequestsSupported();
  const issuesSupported = useIssuesSupported();
  const [hiddenEntries] = useHiddenNavigationEntries();

  const dingtalkSummary = useDingTalkAtMeBadge(environmentId);
  const dingtalkCount = dingtalkSummary.authenticated ? dingtalkSummary.count : 0;
  const dingtalkBadgeText = formatDingTalkBadgeCount(dingtalkCount);
  const dingtalkBadgePhrase = dingtalkCount > 0 ? formatDingTalkBadgePhrase(dingtalkSummary) : "";
  const dingtalkLabel = formatDingTalkAtMeTooltip(dingtalkSummary);
  const shortcutHint = formatDingTalkQuickSendShortcut();
  const isOnDingTalk = isPathActive(pathname, "/dingtalk");

  const slackOpen = useSlackCompanionStore((state) => state.open);
  const slackSummary = useSlackSummaryPolling(environmentId, { paused: slackOpen });
  const slackHasUnread = Boolean(!slackOpen && slackSummary?.configured && slackSummary.hasUnread);
  const slackShortcutHint = formatSlackCompanionShortcut();
  const slackLabel = formatSlackSummaryTooltip(slackSummary, slackShortcutHint);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- binds global Alt+Shift+D for DingTalk quick-send and fallback Alt+Shift+S for Slack companion toggle
  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.isComposing || event.repeat || event.defaultPrevented) return;
      if (
        event.altKey &&
        event.shiftKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        event.code === "KeyD"
      ) {
        event.preventDefault();
        setOpen(false);
        setQuickSendOpen((prev) => !prev);
        return;
      }
      if (
        event.altKey &&
        event.shiftKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        event.code === "KeyS"
      ) {
        event.preventDefault();
        useSlackCompanionStore.getState().toggleOpen();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
    };
  }, []);

  const handleOpenDingTalk = () => {
    setOpen(false);
    onNavigate?.();
    void navigate({ to: "/dingtalk" });
  };

  const handleToggleSlackCompanion = () => {
    setOpen(false);
    useSlackCompanionStore.getState().toggleOpen();
  };

  const handleSelectWorkbenchApp = (path: WorkbenchSidebarApp["path"]) => {
    setOpen(false);
    onNavigate?.();
    void navigate({ to: path });
  };

  const handleOpenDingTalkConversation = (conversationId?: string) => {
    setQuickSendOpen(false);
    setOpen(false);
    onNavigate?.();
    void navigate({
      to: "/dingtalk",
      search: conversationId ? { conversationId } : {},
    });
  };

  const devEntries: WorkbenchDevEntry[] = [];
  if (pullRequestsSupported && !hiddenEntries.includes("pullRequests")) {
    devEntries.push({
      id: "pull-requests",
      path: "/pull-requests",
      label: "Pull Requests",
      description: "代码评审与合并请求",
      icon: <PullRequestGlyph.pullRequest className="size-4" />,
      onClick: () => {
        setOpen(false);
        onNavigate?.();
        void navigate({
          to: "/pull-requests",
          search: readPullRequestListPreferences(),
        });
      },
    });
  }
  if (issuesSupported && !hiddenEntries.includes("issues")) {
    devEntries.push({
      id: "issues",
      path: "/issues",
      label: "Issues",
      description: "需求与问题追踪列表",
      icon: <IssueGlyph.issue className="size-4" />,
      onClick: () => {
        setOpen(false);
        onNavigate?.();
        void navigate({
          to: "/issues",
          search: readIssueListPreferences(),
        });
      },
    });
  }
  if (!hiddenEntries.includes("usage")) {
    devEntries.push({
      id: "usage",
      path: "/usage",
      label: "用量统计",
      description: "模型 Token 消耗与配额概览",
      icon: <ChartNoAxesColumnIcon className="size-4" />,
      onClick: () => {
        setOpen(false);
        onNavigate?.();
        void navigate({ to: "/usage" });
      },
    });
  }

  const isOnPopoverPage =
    WORKBENCH_POPOVER_APPS.some((app) => isPathActive(pathname, app.path)) ||
    devEntries.some((entry) => isPathActive(pathname, entry.path));
  const isTriggerActive = open || isOnPopoverPage;

  return (
    <>
      <SidebarMenuItem className="shrink-0">
        <SharedTooltipTrigger
          label={dingtalkLabel}
          render={
            <SidebarMenuButton
              aria-label={dingtalkLabel}
              className="relative overflow-visible"
              data-dingtalk-footer-trigger=""
              isActive={isOnDingTalk}
              onClick={handleOpenDingTalk}
              size="icon"
            >
              <MessageSquareDotIcon />
              {dingtalkCount > 0 ? (
                <span
                  aria-label={dingtalkBadgePhrase}
                  className="pointer-events-none absolute top-0 right-0 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-destructive px-1 text-3xs leading-none font-semibold text-primary-foreground tabular-nums ring-2 ring-sidebar"
                  data-dingtalk-at-me-badge={String(dingtalkCount)}
                >
                  {dingtalkBadgeText}
                </span>
              ) : null}
            </SidebarMenuButton>
          }
        />
      </SidebarMenuItem>

      <SidebarMenuItem className="shrink-0">
        <SharedTooltipTrigger
          label={slackLabel}
          render={
            <SidebarMenuButton
              aria-label={slackLabel}
              aria-pressed={slackOpen}
              className="relative overflow-visible"
              data-slack-companion-trigger=""
              isActive={slackOpen}
              onClick={handleToggleSlackCompanion}
              size="icon"
            >
              <HashIcon />
              {slackHasUnread ? (
                <span
                  aria-label="Slack 有新未读回复"
                  className="pointer-events-none absolute top-1 right-1 inline-flex size-2.5 items-center justify-center"
                  data-slack-unread-dot=""
                >
                  <span className="absolute inline-flex size-full animate-ping rounded-full bg-destructive/75" />
                  <span className="relative inline-flex size-2 rounded-full bg-destructive ring-2 ring-sidebar" />
                </span>
              ) : null}
            </SidebarMenuButton>
          }
        />
      </SidebarMenuItem>

      <SidebarMenuItem className="shrink-0">
        <Popover open={open} onOpenChange={setOpen}>
          <SharedTooltipTrigger
            disabled={open}
            label={WORKBENCH_LAUNCHER_LABEL}
            render={
              <PopoverTrigger
                render={
                  <SidebarMenuButton
                    aria-label={WORKBENCH_LAUNCHER_LABEL}
                    className="relative overflow-visible"
                    data-workbench-launcher-trigger=""
                    isActive={isTriggerActive}
                    size="icon"
                  >
                    <LayoutGridIcon />
                  </SidebarMenuButton>
                }
              />
            }
          />
          <PopoverPopup
            align="start"
            aria-label={WORKBENCH_LAUNCHER_LABEL}
            data-workbench-launcher-popover=""
            padding="compact"
            side="top"
            sideOffset={8}
            touchBackdrop
            width="sm"
          >
            <div className="flex max-h-96 flex-col gap-2.5 overflow-y-auto">
              <div data-workbench-group="workbench">
                <div className="mb-1 flex items-center justify-between px-1.5">
                  <span className="text-2xs font-semibold tracking-wide text-muted-foreground">
                    工作台
                  </span>
                </div>
                <ul className="flex flex-col gap-0.5">
                  {WORKBENCH_POPOVER_APPS.map((app) => {
                    const Icon = app.icon;
                    const isCurrent = isPathActive(pathname, app.path);
                    return (
                      <li key={app.id}>
                        <button
                          aria-current={isCurrent ? "page" : undefined}
                          className={cn(
                            "flex min-h-9 w-full cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 text-left outline-hidden ring-ring transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:ring-2 focus-visible:ring-inset",
                            isCurrent && "bg-accent text-accent-foreground",
                          )}
                          data-workbench-app-id={app.id}
                          onClick={() => handleSelectWorkbenchApp(app.path)}
                          type="button"
                        >
                          <span
                            className={cn(
                              "flex size-7 shrink-0 items-center justify-center rounded-md border border-border/60 bg-muted/60 text-muted-foreground",
                              isCurrent && "border-border bg-background text-foreground",
                            )}
                          >
                            <Icon className="size-4" />
                          </span>
                          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                            <span className="truncate text-xs leading-tight font-medium text-foreground">
                              {app.label}
                            </span>
                            <span className="truncate text-2xs leading-tight text-muted-foreground">
                              {app.description}
                            </span>
                          </span>
                          {isCurrent ? (
                            <span className="shrink-0 rounded-full bg-background/80 px-1.5 py-0.5 text-3xs font-medium text-muted-foreground ring-1 ring-border/60">
                              当前
                            </span>
                          ) : null}
                        </button>
                      </li>
                    );
                  })}
                  <li>
                    <button
                      aria-label={`快捷发钉钉（${shortcutHint}）`}
                      className="flex min-h-9 w-full cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 text-left outline-hidden ring-ring transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:ring-2 focus-visible:ring-inset"
                      data-dingtalk-quick-send-trigger=""
                      onClick={() => {
                        setOpen(false);
                        setQuickSendOpen(true);
                      }}
                      type="button"
                    >
                      <span className="flex size-7 shrink-0 items-center justify-center rounded-md border border-border/60 bg-muted/60 text-muted-foreground">
                        <SendIcon className="size-3.5" />
                      </span>
                      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                        <span className="truncate text-xs leading-tight font-medium text-foreground">
                          快捷发钉钉
                        </span>
                        <span className="truncate text-2xs leading-tight text-muted-foreground">
                          不切页面快速发送消息
                        </span>
                      </span>
                      <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-3xs text-muted-foreground">
                        {shortcutHint}
                      </span>
                    </button>
                  </li>
                </ul>
              </div>

              {devEntries.length > 0 ? (
                <div data-workbench-group="dev" className="border-t border-border/60 pt-2">
                  <div className="mb-1 flex items-center justify-between px-1.5">
                    <span className="text-2xs font-semibold tracking-wide text-muted-foreground">
                      研发
                    </span>
                  </div>
                  <ul className="flex flex-col gap-0.5">
                    {devEntries.map((entry) => {
                      const isCurrent = isPathActive(pathname, entry.path);
                      return (
                        <li key={entry.id}>
                          <button
                            aria-current={isCurrent ? "page" : undefined}
                            className={cn(
                              "flex min-h-9 w-full cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 text-left outline-hidden ring-ring transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:ring-2 focus-visible:ring-inset",
                              isCurrent && "bg-accent text-accent-foreground",
                            )}
                            data-workbench-dev-id={entry.id}
                            onClick={entry.onClick}
                            type="button"
                          >
                            <span
                              className={cn(
                                "flex size-7 shrink-0 items-center justify-center rounded-md border border-border/60 bg-muted/60 text-muted-foreground",
                                isCurrent && "border-border bg-background text-foreground",
                              )}
                            >
                              {entry.icon}
                            </span>
                            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                              <span className="truncate text-xs leading-tight font-medium text-foreground">
                                {entry.label}
                              </span>
                              <span className="truncate text-2xs leading-tight text-muted-foreground">
                                {entry.description}
                              </span>
                            </span>
                            {isCurrent ? (
                              <span className="shrink-0 rounded-full bg-background/80 px-1.5 py-0.5 text-3xs font-medium text-muted-foreground ring-1 ring-border/60">
                                当前
                              </span>
                            ) : null}
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              ) : null}
            </div>
          </PopoverPopup>
        </Popover>
        <DingTalkQuickSendDialog
          environmentId={environmentId}
          onClose={() => setQuickSendOpen(false)}
          onOpenInDingTalk={handleOpenDingTalkConversation}
          open={quickSendOpen}
        />
      </SidebarMenuItem>
    </>
  );
}
