/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom workbench sidebar launcher */
import { useLocation, useNavigate } from "@tanstack/react-router";
import {
  BookCheckIcon,
  LayoutGridIcon,
  LibraryBigIcon,
  MessageSquareDotIcon,
  SendIcon,
} from "lucide-react";
import { useEffect, useState, type ComponentType } from "react";

import { Popover, PopoverPopup, PopoverTrigger } from "../../components/ui/popover";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { SidebarMenuButton, SidebarMenuItem } from "../../components/ui/sidebar";
import { cn } from "../../lib/utils";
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

const WORKBENCH_LAUNCHER_LABEL = "工作台";

interface WorkbenchSidebarApp {
  readonly id: "dingtalk" | "library" | "agent-docs";
  readonly path: "/dingtalk" | "/library" | "/agent-docs";
  readonly label: string;
  readonly description: string;
  readonly icon: ComponentType<{ readonly className?: string }>;
}

const WORKBENCH_SIDEBAR_APPS: readonly WorkbenchSidebarApp[] = [
  {
    id: "dingtalk",
    path: "/dingtalk",
    label: "钉钉",
    description: "消息收发与 @我 提醒",
    icon: MessageSquareDotIcon,
  },
  {
    id: "library",
    path: "/library",
    label: "本地资料库",
    description: "文档检索、网页抓取与 @ 引用",
    icon: LibraryBigIcon,
  },
  {
    id: "agent-docs",
    path: "/agent-docs",
    label: "文档与技能",
    description: "统一文档库、规则文件与 Magpie 技能",
    icon: BookCheckIcon,
  },
];

function isPathActive(pathname: string, appPath: WorkbenchSidebarApp["path"]): boolean {
  return pathname === appPath || pathname.startsWith(`${appPath}/`);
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
  const dingtalkSummary = useDingTalkAtMeBadge(environmentId);
  const dingtalkCount = dingtalkSummary.authenticated ? dingtalkSummary.count : 0;
  const dingtalkBadgeText = formatDingTalkBadgeCount(dingtalkCount);
  const dingtalkBadgePhrase = dingtalkCount > 0 ? formatDingTalkBadgePhrase(dingtalkSummary) : "";
  const shortcutHint = formatDingTalkQuickSendShortcut();
  const triggerLabel =
    dingtalkCount > 0
      ? `${WORKBENCH_LAUNCHER_LABEL} · ${formatDingTalkAtMeTooltip(dingtalkSummary)}`
      : WORKBENCH_LAUNCHER_LABEL;
  const isOnWorkbenchApp = WORKBENCH_SIDEBAR_APPS.some((app) => isPathActive(pathname, app.path));
  const isTriggerActive = open || isOnWorkbenchApp;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- binds global Alt+Shift+D shortcut to toggle the DingTalk quick-send dialog
  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.isComposing || event.repeat) return;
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
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
    };
  }, []);

  const handleSelectApp = (path: WorkbenchSidebarApp["path"]) => {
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

  return (
    <SidebarMenuItem className="shrink-0">
      <Popover open={open} onOpenChange={setOpen}>
        <SharedTooltipTrigger
          disabled={open}
          label={triggerLabel}
          render={
            <PopoverTrigger
              render={
                <SidebarMenuButton
                  aria-label={triggerLabel}
                  className="relative overflow-visible"
                  data-workbench-launcher-trigger=""
                  isActive={isTriggerActive}
                  size="icon"
                >
                  <LayoutGridIcon />
                  {dingtalkCount > 0 ? (
                    <span
                      aria-label={dingtalkBadgePhrase}
                      className="pointer-events-none absolute top-0 right-0 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-destructive px-1 text-3xs leading-none font-semibold text-white tabular-nums ring-2 ring-sidebar"
                      data-dingtalk-at-me-badge={String(dingtalkCount)}
                      data-workbench-badge={String(dingtalkCount)}
                    >
                      {dingtalkBadgeText}
                    </span>
                  ) : null}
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
          <div className="flex items-center justify-between gap-2 border-b border-border/60 pb-2">
            <span className="text-xs font-semibold text-foreground">
              {WORKBENCH_LAUNCHER_LABEL}
            </span>
            <span className="text-xs text-muted-foreground tabular-nums">
              {`${WORKBENCH_SIDEBAR_APPS.length} 个应用`}
            </span>
          </div>
          <ul className="mt-1.5 flex max-h-72 flex-col gap-1 overflow-y-auto">
            {WORKBENCH_SIDEBAR_APPS.map((app) => {
              const Icon = app.icon;
              const isCurrent = isPathActive(pathname, app.path);
              const appBadgeCount = app.id === "dingtalk" ? dingtalkCount : 0;
              return (
                <li key={app.id} className="flex items-center gap-1">
                  <button
                    aria-current={isCurrent ? "page" : undefined}
                    className={cn(
                      "flex min-h-10 min-w-0 flex-1 cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 text-left outline-hidden ring-ring transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:ring-2 focus-visible:ring-inset",
                      isCurrent && "bg-accent text-accent-foreground",
                    )}
                    data-workbench-app-id={app.id}
                    onClick={() => handleSelectApp(app.path)}
                    type="button"
                  >
                    <span
                      className={cn(
                        "flex size-8 shrink-0 items-center justify-center rounded-md border border-border/60 bg-muted/60 text-muted-foreground",
                        isCurrent && "border-border bg-background text-foreground",
                      )}
                    >
                      <Icon className="size-4" />
                    </span>
                    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <span className="truncate text-sm leading-tight font-medium text-foreground">
                        {app.label}
                      </span>
                      <span className="truncate text-xs leading-tight text-muted-foreground">
                        {app.description}
                      </span>
                    </span>
                    {appBadgeCount > 0 || isCurrent ? (
                      <span className="flex shrink-0 items-center gap-1.5">
                        {appBadgeCount > 0 ? (
                          <span
                            aria-label={dingtalkBadgePhrase}
                            className="inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-destructive px-1.5 text-2xs leading-none font-semibold text-white tabular-nums"
                            data-workbench-app-badge={String(appBadgeCount)}
                          >
                            {dingtalkBadgeText}
                          </span>
                        ) : null}
                        {isCurrent ? (
                          <span className="rounded-full bg-background/80 px-1.5 py-0.5 text-2xs font-medium text-muted-foreground ring-1 ring-border/60">
                            当前
                          </span>
                        ) : null}
                      </span>
                    ) : null}
                  </button>
                  {app.id === "dingtalk" ? (
                    <SharedTooltipTrigger
                      label={`快捷发钉钉（${shortcutHint}）`}
                      render={
                        <button
                          aria-label={`快捷发钉钉（${shortcutHint}）`}
                          className="inline-flex h-10 shrink-0 cursor-pointer items-center gap-1 rounded-md border border-border/60 bg-background/70 px-2 text-xs font-medium text-muted-foreground outline-hidden ring-ring transition-colors hover:border-primary/40 hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset"
                          data-dingtalk-quick-send-trigger=""
                          onClick={() => {
                            setOpen(false);
                            setQuickSendOpen(true);
                          }}
                          type="button"
                        >
                          <SendIcon className="size-3.5" />
                          <span>快发</span>
                        </button>
                      }
                    />
                  ) : null}
                </li>
              );
            })}
          </ul>
        </PopoverPopup>
      </Popover>
      <DingTalkQuickSendDialog
        environmentId={environmentId}
        onClose={() => setQuickSendOpen(false)}
        onOpenInDingTalk={handleOpenDingTalkConversation}
        open={quickSendOpen}
      />
    </SidebarMenuItem>
  );
}
