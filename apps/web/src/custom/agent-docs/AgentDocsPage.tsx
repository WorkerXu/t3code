/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom workbench unified agent-docs and project rules page */
import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useLocation, useNavigate } from "@tanstack/react-router";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import {
  AlertCircleIcon,
  ArrowLeftIcon,
  BookOpenIcon,
  CheckCircle2Icon,
  GitBranchIcon,
  PanelLeftIcon,
  RefreshCwIcon,
  ShieldCheckIcon,
  StethoscopeIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useState } from "react";

import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { SidebarInset } from "../../components/ui/sidebar";
import { Spinner } from "../../components/ui/spinner";
import { stackedThreadToast, toastManager } from "../../components/ui/toast";
import { cn } from "../../lib/utils";
import { useProject, useProjects, useQuietThreadShell } from "../../state/entities";
import { filesystemEnvironment } from "../../state/filesystem";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { useEnvironmentQuery } from "../../state/query";
import type { InstructionFileName } from "../instruction-files/api";
import {
  buildInstructionScopeTargets,
  formatPathForDisplay,
  type InstructionScopeTarget,
} from "../instruction-files/scopeTargets";
import { WorkbenchApiError } from "../workbench/api";
import { CreateDocDialog, DoctorDialog, GitStatusDialog } from "./AgentDocsDialogs";
import { AgentDocsSidebar } from "./AgentDocsSidebar";
import { ProjectRuleEditorPane } from "./ProjectRuleEditorPane";
import { UnifiedDocEditorPane } from "./UnifiedDocEditorPane";
import {
  fetchAgentDocsOverview,
  isAgentDocsAbortError,
  isLinkedReadOnlyPathname,
  runAgentDocsCheck,
  type AgentDocsCheckResult,
  type AgentDocsOverviewResponse,
} from "./api";

export interface AgentDocsSearchParams {
  readonly cwd?: string | undefined;
  readonly threadId?: ThreadId | undefined;
  readonly projectId?: ProjectId | undefined;
  readonly returnTo?: string | undefined;
}

interface OverviewLoadState {
  readonly key: string;
  readonly repoKey: string;
  readonly overview: AgentDocsOverviewResponse | null;
  readonly error: string | null;
}

type ActiveSelection =
  | { readonly kind: "doc"; readonly path: string | null }
  | {
      readonly kind: "rule";
      readonly targetId: string;
      readonly file: InstructionFileName;
    };

type PendingAction =
  | { readonly kind: "select_doc"; readonly path: string }
  | { readonly kind: "select_rule_target"; readonly targetId: string }
  | { readonly kind: "select_rule_file"; readonly file: InstructionFileName }
  | { readonly kind: "switch_repo"; readonly useWorktree: boolean };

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

  const cwd = search?.cwd?.trim() || null;
  const threadId = search?.threadId ?? null;
  const projectId = search?.projectId ?? null;
  const returnTo = isSafeInternalReturnTo(search?.returnTo) ? search.returnTo : null;

  const thread = useQuietThreadShell(
    localEnvironmentId && threadId ? scopeThreadRef(localEnvironmentId, threadId) : null,
  );
  const resolvedProjectId = projectId ?? thread?.projectId ?? null;
  const project = useProject(
    localEnvironmentId && resolvedProjectId
      ? scopeProjectRef(localEnvironmentId, resolvedProjectId)
      : null,
  );
  const allProjects = useProjects();
  const currentRoot = cwd ?? thread?.worktreePath ?? project?.workspaceRoot ?? null;

  const taskFolderQuery = useEnvironmentQuery(
    localEnvironmentId && currentRoot
      ? filesystemEnvironment.taskFolder({
          environmentId: localEnvironmentId,
          input: { worktreePath: currentRoot },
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

  const [repoChoice, setRepoChoice] = useState<"auto" | "worktree" | "main">("auto");
  const useWorktree =
    worktreeAgentDocsDir !== null && (repoChoice === "auto" || repoChoice === "worktree");
  const activeRepoDir = useWorktree ? worktreeAgentDocsDir : null;

  const [overviewReloadNonce, setOverviewReloadNonce] = useState(0);
  const [docReloadNonce, setDocReloadNonce] = useState(0);
  const [ruleReloadNonce, setRuleReloadNonce] = useState(0);
  const [discardNonce, setDiscardNonce] = useState(0);

  const [overviewState, setOverviewState] = useState<OverviewLoadState | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [selection, setSelection] = useState<ActiveSelection | null>(null);
  const [activeDirty, setActiveDirty] = useState(false);
  const [pendingAction, setPendingAction] = useState<PendingAction | null>(null);

  const [checking, setChecking] = useState(false);
  const [checkResult, setCheckResult] = useState<AgentDocsCheckResult | null>(null);

  const [narrowSidebarOpen, setNarrowSidebarOpen] = useState(false);
  const [createDialogOpen, setCreateDialogOpen] = useState(false);
  const [doctorDialogOpen, setDoctorDialogOpen] = useState(false);
  const [gitDialogOpen, setGitDialogOpen] = useState(false);

  const repoKey = localEnvironmentId ? `${localEnvironmentId}\0${activeRepoDir ?? ""}` : null;
  const overviewKey = repoKey ? `${repoKey}\0${String(overviewReloadNonce)}` : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches unified agent-docs repository overview when active repo or refresh changes
  useEffect(() => {
    if (!localEnvironmentId || !repoKey || !overviewKey) return;
    const controller = new AbortController();
    void fetchAgentDocsOverview(localEnvironmentId, activeRepoDir, controller.signal)
      .then((overview) => {
        if (controller.signal.aborted) return;
        setOverviewState({ key: overviewKey, repoKey, overview, error: null });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted || isAgentDocsAbortError(error)) return;
        setOverviewState({
          key: overviewKey,
          repoKey,
          overview: null,
          error: error instanceof WorkbenchApiError ? error.message : "读取统一文档库失败。",
        });
      });
    return () => {
      controller.abort();
    };
  }, [localEnvironmentId, activeRepoDir, overviewKey, repoKey]);

  if (localEnvironmentId === null) {
    return (
      <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
        <div
          data-agent-docs-non-local="true"
          className="flex flex-1 flex-col items-center justify-center gap-2 bg-background p-6 text-center text-foreground"
        >
          <BookOpenIcon className="size-7 text-muted-foreground/60" aria-hidden="true" />
          <h1 className="text-sm font-semibold">文档库</h1>
          <p className="text-xs text-muted-foreground">文档库仅支持在本机工作台环境使用</p>
        </div>
      </SidebarInset>
    );
  }

  const sameRepoState = overviewState?.repoKey === repoKey ? overviewState : null;
  const overviewError = overviewState?.key === overviewKey ? overviewState.error : null;
  const overview = sameRepoState?.overview ?? null;
  const overviewLoading = sameRepoState === null || (overview === null && overviewError === null);
  const files = overview?.files ?? [];

  const primaryRuleTargets = buildInstructionScopeTargets({
    currentRoot,
    projectRoot: project?.workspaceRoot ?? null,
    isWorktree: Boolean(thread?.worktreePath),
    taskFolder: taskFolderQuery.data?.taskFolder ?? null,
    trackedFolders: project?.trackedFolders ?? [],
  });

  const seenDirs = new Set<string>(
    primaryRuleTargets.map((target) => target.dir).filter((dir): dir is string => dir !== null),
  );
  const otherRuleTargets: InstructionScopeTarget[] = [];
  for (const item of allProjects) {
    if (item.environmentId !== localEnvironmentId) continue;
    const normalizedRoot = item.workspaceRoot.replace(/\/+$/u, "");
    if (!normalizedRoot || seenDirs.has(normalizedRoot)) continue;
    seenDirs.add(normalizedRoot);
    otherRuleTargets.push({
      id: `dir:${normalizedRoot}`,
      group: "other",
      scope: "directory",
      dir: normalizedRoot,
      label: item.title || normalizedRoot,
      badge: null,
      pathHint: formatPathForDisplay(normalizedRoot),
    });
  }
  const allRuleTargets: readonly InstructionScopeTarget[] = [
    ...primaryRuleTargets,
    ...otherRuleTargets,
  ];

  const effectiveSelection: ActiveSelection =
    selection?.kind === "rule"
      ? {
          kind: "rule",
          targetId:
            allRuleTargets.find((target) => target.id === selection.targetId)?.id ??
            allRuleTargets[0]?.id ??
            "global",
          file: selection.file,
        }
      : {
          kind: "doc",
          path:
            selection?.kind === "doc" &&
            selection.path !== null &&
            files.some((item) => item.path === selection.path)
              ? selection.path
              : (files[0]?.path ?? null),
        };

  const selectedDocPath = effectiveSelection.kind === "doc" ? effectiveSelection.path : null;
  const activeRuleTarget =
    effectiveSelection.kind === "rule"
      ? (allRuleTargets.find((target) => target.id === effectiveSelection.targetId) ??
        allRuleTargets[0] ??
        null)
      : null;

  const isNoOpAction = (action: PendingAction): boolean => {
    if (action.kind === "select_doc") {
      return effectiveSelection.kind === "doc" && effectiveSelection.path === action.path;
    }
    if (action.kind === "select_rule_target") {
      return effectiveSelection.kind === "rule" && effectiveSelection.targetId === action.targetId;
    }
    if (action.kind === "select_rule_file") {
      return effectiveSelection.kind === "rule" && effectiveSelection.file === action.file;
    }
    return action.useWorktree === useWorktree;
  };

  const executeAction = (action: PendingAction) => {
    setPendingAction(null);
    setActiveDirty(false);
    setDiscardNonce((n) => n + 1);
    if (action.kind === "select_doc") {
      setSelection({ kind: "doc", path: action.path });
      setNarrowSidebarOpen(false);
      return;
    }
    if (action.kind === "select_rule_target") {
      const nextFile = effectiveSelection.kind === "rule" ? effectiveSelection.file : "AGENTS.md";
      setSelection({ kind: "rule", targetId: action.targetId, file: nextFile });
      setNarrowSidebarOpen(false);
      return;
    }
    if (action.kind === "select_rule_file") {
      const targetId =
        effectiveSelection.kind === "rule"
          ? effectiveSelection.targetId
          : (allRuleTargets[0]?.id ?? "global");
      setSelection({ kind: "rule", targetId, file: action.file });
      return;
    }
    setRepoChoice(action.useWorktree ? "worktree" : "main");
    setCheckResult(null);
  };

  const requestAction = (action: PendingAction) => {
    if (isNoOpAction(action)) {
      setNarrowSidebarOpen(false);
      return;
    }
    if (activeDirty) {
      setPendingAction(action);
      return;
    }
    executeAction(action);
  };

  const handleRunCheck = async (write = true) => {
    if (checking || !overview?.exists) return;
    setChecking(true);
    try {
      const result = await runAgentDocsCheck({
        environmentId: localEnvironmentId,
        repoDir: activeRepoDir,
        write,
      });
      setChecking(false);
      setCheckResult(result);
      if (result.indexUpdated) {
        setOverviewReloadNonce((n) => n + 1);
        if (selectedDocPath === "INDEX.md") {
          setDocReloadNonce((n) => n + 1);
        }
      }
      toastManager.add(
        stackedThreadToast({
          type: result.ok ? "success" : "warning",
          title: result.ok ? "硬校验通过" : "硬校验未通过",
          description: result.ok
            ? `已检查 ${String(result.checkedFiles)} 个文件${result.indexUpdated ? "，索引已刷新" : ""}`
            : `共 ${String(result.errors.length)} 项错误，${String(result.warnings.length)} 项警告`,
        }),
      );
    } catch (error: unknown) {
      setChecking(false);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "硬校验执行失败",
          description: error instanceof Error ? error.message : "请稍后重试。",
        }),
      );
    }
  };

  const sidebarNode = (
    <AgentDocsSidebar
      searchQuery={searchQuery}
      onSearchQueryChange={setSearchQuery}
      overviewLoading={overviewLoading}
      overviewError={overviewError}
      overview={overview}
      onRetryOverview={() => setOverviewReloadNonce((n) => n + 1)}
      onOpenCreateDoc={() => setCreateDialogOpen(true)}
      selectedDocPath={selectedDocPath}
      onSelectDoc={(docPath) => requestAction({ kind: "select_doc", path: docPath })}
      primaryRuleTargets={primaryRuleTargets}
      otherRuleTargets={otherRuleTargets}
      selectedRuleTargetId={activeRuleTarget?.id ?? null}
      onSelectRuleTarget={(targetId) => requestAction({ kind: "select_rule_target", targetId })}
      hasConversationContext={currentRoot !== null}
    />
  );

  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <div
        data-agent-docs-page="true"
        className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-background text-foreground"
      >
        <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border/80 px-4 py-2.5">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              className="md:hidden"
              aria-label="展开文档导航"
              data-agent-docs-drawer-btn="true"
              onClick={() => setNarrowSidebarOpen((prev) => !prev)}
            >
              <PanelLeftIcon className="size-4" />
            </Button>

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

            <h1 className="truncate text-sm font-semibold text-foreground">文档库</h1>

            {worktreeAgentDocsDir ? (
              <div
                data-agent-docs-repo-switcher="true"
                className="flex items-center gap-0.5 rounded-md bg-muted/60 p-0.5 text-xs"
              >
                <button
                  type="button"
                  onClick={() => requestAction({ kind: "switch_repo", useWorktree: true })}
                  className={cn(
                    "cursor-pointer rounded px-2 py-0.5 transition-colors",
                    useWorktree
                      ? "bg-background font-medium text-foreground shadow-xs"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  当前工作树
                </button>
                <button
                  type="button"
                  onClick={() => requestAction({ kind: "switch_repo", useWorktree: false })}
                  className={cn(
                    "cursor-pointer rounded px-2 py-0.5 transition-colors",
                    !useWorktree
                      ? "bg-background font-medium text-foreground shadow-xs"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  主文档库
                </button>
              </div>
            ) : null}

            {overview?.exists && overview.branch ? (
              <Badge variant="secondary" size="sm" data-agent-docs-branch={overview.branch}>
                <GitBranchIcon className="size-3" aria-hidden="true" />
                <span>{overview.branch}</span>
              </Badge>
            ) : null}

            {overview?.exists && overview.dirty ? (
              <Badge variant="warning" size="sm" data-agent-docs-dirty-badge="true">
                {overview.dirtyCount} 处变更
              </Badge>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={!overview?.exists || checking}
              data-agent-docs-check-btn="true"
              onClick={() => void handleRunCheck(true)}
            >
              {checking ? (
                <Spinner size="xs" aria-hidden="true" />
              ) : (
                <ShieldCheckIcon className="size-3.5" aria-hidden="true" />
              )}
              <span>硬校验</span>
            </Button>

            <Button
              type="button"
              size="xs"
              variant="outline"
              data-agent-docs-doctor-btn="true"
              onClick={() => setDoctorDialogOpen(true)}
            >
              <StethoscopeIcon className="size-3.5" aria-hidden="true" />
              <span>三端体检</span>
            </Button>

            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={!overview?.exists}
              data-agent-docs-git-btn="true"
              onClick={() => setGitDialogOpen(true)}
            >
              <GitBranchIcon className="size-3.5" aria-hidden="true" />
              <span>Git 历史</span>
            </Button>

            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              aria-label="刷新"
              data-agent-docs-refresh-btn="true"
              onClick={() => {
                setOverviewReloadNonce((n) => n + 1);
                setDocReloadNonce((n) => n + 1);
                setRuleReloadNonce((n) => n + 1);
              }}
            >
              <RefreshCwIcon className="size-3.5" />
            </Button>
          </div>
        </header>

        {checkResult ? (
          <div
            data-agent-docs-check-banner="true"
            className={cn(
              "shrink-0 border-b px-4 py-2 text-xs",
              checkResult.ok
                ? "border-border/60 bg-success/10 text-success-foreground"
                : "border-destructive/30 bg-destructive/10 text-destructive",
            )}
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 font-medium">
                {checkResult.ok ? (
                  <CheckCircle2Icon className="size-3.5 shrink-0" aria-hidden="true" />
                ) : (
                  <AlertCircleIcon className="size-3.5 shrink-0" aria-hidden="true" />
                )}
                <span>
                  {checkResult.ok
                    ? `硬校验通过（检查 ${String(checkResult.checkedFiles)} 个文件${checkResult.indexUpdated ? "，INDEX.md 已更新" : ""}）`
                    : `硬校验发现 ${String(checkResult.errors.length)} 项错误、${String(checkResult.warnings.length)} 项警告`}
                </span>
              </div>
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-label="关闭校验提示"
                onClick={() => setCheckResult(null)}
              >
                <XIcon className="size-3.5" />
              </Button>
            </div>
            {checkResult.errors.length > 0 || checkResult.warnings.length > 0 ? (
              <ul className="mt-1.5 space-y-1">
                {checkResult.errors.map((issue, idx) => (
                  <li
                    key={`err:${issue.file}:${issue.rule}:${String(idx)}`}
                    className="flex items-center gap-2"
                  >
                    <Badge variant="error" size="sm">
                      错误
                    </Badge>
                    {issue.file && files.some((f) => f.path === issue.file) ? (
                      <button
                        type="button"
                        onClick={() => requestAction({ kind: "select_doc", path: issue.file })}
                        className="cursor-pointer font-mono underline hover:opacity-80"
                      >
                        {issue.file}
                      </button>
                    ) : issue.file ? (
                      <span className="font-mono">{issue.file}</span>
                    ) : null}
                    <span>{issue.message}</span>
                  </li>
                ))}
                {checkResult.warnings.map((issue, idx) => (
                  <li
                    key={`warn:${issue.file}:${issue.rule}:${String(idx)}`}
                    className="flex items-center gap-2 text-warning-foreground"
                  >
                    <Badge variant="warning" size="sm">
                      警告
                    </Badge>
                    {issue.file && files.some((f) => f.path === issue.file) ? (
                      <button
                        type="button"
                        onClick={() => requestAction({ kind: "select_doc", path: issue.file })}
                        className="cursor-pointer font-mono underline hover:opacity-80"
                      >
                        {issue.file}
                      </button>
                    ) : issue.file ? (
                      <span className="font-mono">{issue.file}</span>
                    ) : null}
                    <span>{issue.message}</span>
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        ) : null}

        <div className="relative flex min-h-0 flex-1 overflow-hidden">
          <aside className="hidden w-72 shrink-0 flex-col border-r border-border/70 bg-muted/10 md:flex">
            {sidebarNode}
          </aside>

          {narrowSidebarOpen ? (
            <div className="absolute inset-0 z-20 flex bg-background/80 backdrop-blur-xs md:hidden">
              <aside className="flex w-72 max-w-full flex-col border-r border-border bg-background shadow-lg">
                {sidebarNode}
              </aside>
              <button
                type="button"
                aria-label="关闭文档导航"
                className="flex-1"
                onClick={() => setNarrowSidebarOpen(false)}
              />
            </div>
          ) : null}

          <main className="flex min-w-0 flex-1 flex-col overflow-hidden bg-background">
            {pendingAction ? (
              <div
                data-agent-docs-unsaved-guard="true"
                className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-warning/40 bg-warning/10 px-4 py-2 text-xs text-warning-foreground"
              >
                <span>当前内容有未保存修改，切换将丢弃草稿。</span>
                <div className="flex items-center gap-1.5">
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    onClick={() => setPendingAction(null)}
                  >
                    继续编辑
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant="destructive"
                    onClick={() => executeAction(pendingAction)}
                  >
                    放弃修改并切换
                  </Button>
                </div>
              </div>
            ) : null}

            {effectiveSelection.kind === "rule" && activeRuleTarget ? (
              <ProjectRuleEditorPane
                environmentId={localEnvironmentId}
                target={activeRuleTarget}
                selectedFileName={effectiveSelection.file}
                reloadNonce={ruleReloadNonce}
                discardNonce={discardNonce}
                onRequestSelectFile={(file) => requestAction({ kind: "select_rule_file", file })}
                onDirtyChange={setActiveDirty}
              />
            ) : (
              <UnifiedDocEditorPane
                environmentId={localEnvironmentId}
                repoDir={activeRepoDir}
                overviewLoading={overviewLoading}
                overviewError={overviewError}
                overview={overview}
                path={selectedDocPath}
                reloadNonce={docReloadNonce}
                discardNonce={discardNonce}
                checking={checking}
                onDirtyChange={setActiveDirty}
                onRetryOverview={() => setOverviewReloadNonce((n) => n + 1)}
                onRunCheck={handleRunCheck}
                onSaved={(savedCheck) => {
                  if (savedCheck) setCheckResult(savedCheck);
                  setOverviewReloadNonce((n) => n + 1);
                }}
                onDeleted={(_deletedPath, deletedCheck) => {
                  if (deletedCheck) setCheckResult(deletedCheck);
                  setSelection(null);
                  setOverviewReloadNonce((n) => n + 1);
                }}
              />
            )}
          </main>
        </div>

        {createDialogOpen ? (
          <CreateDocDialog
            open
            environmentId={localEnvironmentId}
            repoDir={activeRepoDir}
            onCreated={(createdPath, createdCheck) => {
              if (createdCheck) setCheckResult(createdCheck);
              setActiveDirty(false);
              setDiscardNonce((n) => n + 1);
              setSelection({ kind: "doc", path: createdPath });
              setOverviewReloadNonce((n) => n + 1);
              setDocReloadNonce((n) => n + 1);
            }}
            onClose={() => setCreateDialogOpen(false)}
          />
        ) : null}

        <DoctorDialog
          open={doctorDialogOpen}
          environmentId={localEnvironmentId}
          onClose={() => setDoctorDialogOpen(false)}
        />

        <GitStatusDialog
          open={gitDialogOpen}
          environmentId={localEnvironmentId}
          repoDir={activeRepoDir}
          onCommitted={() => {
            setOverviewReloadNonce((n) => n + 1);
            setDocReloadNonce((n) => n + 1);
          }}
          onClose={() => setGitDialogOpen(false)}
        />
      </div>
    </SidebarInset>
  );
}
