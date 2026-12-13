/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom workbench agent-docs management page */
import { useAtomValue } from "@effect/atom-react";
import { useLocation, useNavigate } from "@tanstack/react-router";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { ArrowLeftIcon, BlocksIcon, BookOpenIcon, ScrollTextIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { Button } from "../../components/ui/button";
import { SidebarInset } from "../../components/ui/sidebar";
import { cn } from "../../lib/utils";
import { filesystemEnvironment } from "../../state/filesystem";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { useEnvironmentQuery } from "../../state/query";
import { fetchAgentDocsOverview, isAgentDocsAbortError, isLinkedReadOnlyPathname } from "./api";
import { MagpieSkillsView } from "./MagpieSkillsView";
import { ProjectRulesTab } from "./ProjectRulesTab";
import { UnifiedDocsTab } from "./UnifiedDocsTab";

export type AgentDocsTabId = "docs" | "rules" | "magpie";

export interface AgentDocsSearchParams {
  readonly tab?: AgentDocsTabId | undefined;
  readonly cwd?: string | undefined;
  readonly threadId?: ThreadId | undefined;
  readonly projectId?: ProjectId | undefined;
  readonly returnTo?: string | undefined;
}

function isSafeInternalReturnTo(value: string | undefined): value is string {
  return Boolean(value && value.startsWith("/") && !value.startsWith("//"));
}

function buildWorktreeAgentDocsCandidate(
  cwd: string | null,
  taskFolderRepos:
    | ReadonlyArray<{ readonly name: string; readonly worktreePath: string }>
    | undefined,
): string | null {
  const matchedRepo = taskFolderRepos?.find((repo) => repo.name === "agent-docs");
  if (matchedRepo?.worktreePath) {
    return matchedRepo.worktreePath.replace(/\/+$/u, "");
  }
  if (!cwd) return null;
  const trimmed = cwd.replace(/\/+$/u, "");
  if (!trimmed) return null;
  if (trimmed.endsWith("/agent-docs")) return trimmed;
  return `${trimmed}/agent-docs`;
}

export function AgentDocsPage({ search }: { readonly search?: AgentDocsSearchParams }) {
  const local = useAtomValue(localEnvironmentIdAtom);
  const linked = useLocation({ select: (location) => isLinkedReadOnlyPathname(location.pathname) });
  const localEnvironmentId = linked ? null : local;

  return (
    <AgentDocsPageInner
      key={localEnvironmentId ?? "non-local"}
      localEnvironmentId={localEnvironmentId}
      {...(search ? { search } : {})}
    />
  );
}

function AgentDocsPageInner({
  localEnvironmentId,
  search,
}: {
  readonly localEnvironmentId: EnvironmentId | null;
  readonly search?: AgentDocsSearchParams;
}) {
  const navigate = useNavigate();
  const [activeTab, setActiveTab] = useState<AgentDocsTabId>(search?.tab ?? "docs");
  const [pendingTab, setPendingTab] = useState<AgentDocsTabId | null>(null);
  const dirtyRef = useRef(false);

  const cwd = search?.cwd?.trim() || null;
  const threadId = search?.threadId ?? null;
  const projectId = search?.projectId ?? null;
  const returnTo = isSafeInternalReturnTo(search?.returnTo) ? search.returnTo : null;

  const taskFolderQuery = useEnvironmentQuery(
    localEnvironmentId && cwd
      ? filesystemEnvironment.taskFolder({
          environmentId: localEnvironmentId,
          input: { worktreePath: cwd },
        })
      : null,
  );
  const candidateWorktreeDir = buildWorktreeAgentDocsCandidate(
    cwd,
    taskFolderQuery.data?.taskFolder?.repositories,
  );
  const [verifiedWorktreeDir, setVerifiedWorktreeDir] = useState<{
    readonly key: string;
    readonly dir: string | null;
  } | null>(null);

  const probeKey =
    localEnvironmentId && candidateWorktreeDir
      ? `${localEnvironmentId}\0${candidateWorktreeDir}`
      : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- probes whether the conversation worktree carries a companion agent-docs worktree checkout
  useEffect(() => {
    if (!probeKey || !localEnvironmentId || !candidateWorktreeDir) return;
    const controller = new AbortController();
    void fetchAgentDocsOverview(localEnvironmentId, candidateWorktreeDir, controller.signal)
      .then((overview) => {
        if (controller.signal.aborted) return;
        setVerifiedWorktreeDir({
          key: probeKey,
          dir: overview.exists && overview.isWorktree ? overview.repoDir : null,
        });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted || isAgentDocsAbortError(error)) return;
        setVerifiedWorktreeDir({ key: probeKey, dir: null });
      });
    return () => {
      controller.abort();
    };
  }, [localEnvironmentId, candidateWorktreeDir, probeKey]);

  const worktreeAgentDocsDir =
    probeKey !== null && verifiedWorktreeDir?.key === probeKey ? verifiedWorktreeDir.dir : null;

  if (localEnvironmentId === null) {
    return (
      <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
        <div
          data-agent-docs-non-local="true"
          className="flex flex-1 flex-col items-center justify-center gap-2 bg-background p-6 text-center text-foreground"
        >
          <BookOpenIcon className="size-7 text-muted-foreground/60" aria-hidden="true" />
          <h1 className="text-sm font-semibold">文档与技能</h1>
          <p className="text-xs text-muted-foreground">文档与技能管理仅支持在本机工作台环境使用</p>
        </div>
      </SidebarInset>
    );
  }

  const handleDirtyChange = (dirty: boolean) => {
    dirtyRef.current = dirty;
  };

  const requestTabChange = (nextTab: AgentDocsTabId) => {
    if (nextTab === activeTab) return;
    if (dirtyRef.current) {
      setPendingTab(nextTab);
      return;
    }
    setActiveTab(nextTab);
  };

  const confirmTabChange = (nextTab: AgentDocsTabId) => {
    dirtyRef.current = false;
    setPendingTab(null);
    setActiveTab(nextTab);
  };

  const tabs: ReadonlyArray<{
    readonly id: AgentDocsTabId;
    readonly label: string;
    readonly icon: typeof BookOpenIcon;
  }> = [
    { id: "docs", label: "统一文档库", icon: BookOpenIcon },
    { id: "rules", label: "项目规则文件", icon: ScrollTextIcon },
    { id: "magpie", label: "第三方技能", icon: BlocksIcon },
  ];

  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <div
        data-agent-docs-page="true"
        className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-background text-foreground"
      >
        <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-border/80 px-4 py-2.5">
          <div className="flex min-w-0 items-center gap-2.5">
            {returnTo ? (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                data-agent-docs-return-btn="true"
                onClick={() => void navigate({ href: returnTo })}
              >
                <ArrowLeftIcon className="size-3.5" aria-hidden="true" />
                <span>返回对话</span>
              </Button>
            ) : null}
            <h1 className="truncate text-sm font-semibold text-foreground">文档与技能</h1>
          </div>

          <nav
            aria-label="文档与技能分区"
            className="flex items-center gap-1 rounded-lg bg-muted/60 p-0.5"
          >
            {tabs.map((tab) => {
              const Icon = tab.icon;
              const selected = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  data-agent-docs-tab={tab.id}
                  onClick={() => requestTabChange(tab.id)}
                  className={cn(
                    "inline-flex cursor-pointer items-center gap-1.5 rounded-md px-2.5 py-1 text-xs transition-colors",
                    selected
                      ? "bg-background font-medium text-foreground shadow-xs"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  <Icon className="size-3.5" aria-hidden="true" />
                  <span>{tab.label}</span>
                </button>
              );
            })}
          </nav>
        </header>

        {pendingTab ? (
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-warning/40 bg-warning/10 px-4 py-2 text-xs text-warning-foreground">
            <span>当前页签有未保存修改，切换将丢弃草稿。</span>
            <div className="flex items-center gap-1.5">
              <Button type="button" size="xs" variant="outline" onClick={() => setPendingTab(null)}>
                继续编辑
              </Button>
              <Button
                type="button"
                size="xs"
                variant="destructive"
                onClick={() => confirmTabChange(pendingTab)}
              >
                放弃修改并切换
              </Button>
            </div>
          </div>
        ) : null}

        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          {activeTab === "docs" ? (
            <UnifiedDocsTab
              key={worktreeAgentDocsDir ?? "default-repo"}
              environmentId={localEnvironmentId}
              worktreeAgentDocsDir={worktreeAgentDocsDir}
              onDirtyChange={handleDirtyChange}
            />
          ) : activeTab === "rules" ? (
            <ProjectRulesTab
              environmentId={localEnvironmentId}
              cwd={cwd}
              threadId={threadId}
              projectId={projectId}
              onDirtyChange={handleDirtyChange}
            />
          ) : (
            <MagpieSkillsView environmentId={localEnvironmentId} />
          )}
        </div>
      </div>
    </SidebarInset>
  );
}
