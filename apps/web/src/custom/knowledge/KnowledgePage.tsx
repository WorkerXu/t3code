/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom workbench unified knowledge and rules page */
import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useLocation, useNavigate } from "@tanstack/react-router";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import {
  AlertTriangleIcon,
  ArrowLeftIcon,
  BookOpenIcon,
  ClockIcon,
  DatabaseIcon,
  GaugeIcon,
  LayersIcon,
  PanelLeftIcon,
  RefreshCwIcon,
} from "lucide-react";
import { useEffect, useState } from "react";

import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { SidebarInset } from "../../components/ui/sidebar";
import { Spinner } from "../../components/ui/spinner";
import { stackedThreadToast, toastManager } from "../../components/ui/toast";
import {
  Tooltip,
  TooltipPopup,
  TooltipProvider,
  TooltipTrigger,
} from "../../components/ui/tooltip";
import { cn } from "../../lib/utils";
import { useProject, useProjects, useQuietThreadShell } from "../../state/entities";
import { filesystemEnvironment } from "../../state/filesystem";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { useEnvironmentQuery } from "../../state/query";
import { fetchProjectMemoryStatus } from "../hindsight-project/api";
import type { InstructionFileName } from "../instruction-files/api";
import {
  buildInstructionScopeTargets,
  formatPathForDisplay,
  type InstructionScopeTarget,
} from "../instruction-files/scopeTargets";
import { WorkbenchApiError, fetchMemoryBanks, type HindsightBankInfoData } from "../workbench/api";
import {
  KnowledgeDeleteFolderDialog,
  KnowledgeFolderDialog,
  KnowledgePageDialog,
  flattenFolderOptions,
} from "./KnowledgeNodeDialogs";
import { KnowledgePageViewerPane } from "./KnowledgePageViewerPane";
import { KnowledgeSidebar, type KnowledgeSidebarTab } from "./KnowledgeSidebar";
import { ProjectRuleEditorPane } from "./ProjectRuleEditorPane";
import {
  batchRefreshKnowledgePages,
  fetchKnowledgePages,
  isKnowledgeAbortError,
  isLinkedReadOnlyPathname,
  type KnowledgeFolderNode,
  type KnowledgePageDetail,
  type KnowledgePagesResponse,
  type KnowledgeStatusFilter,
} from "./api";

export interface KnowledgeSearchParams {
  readonly cwd?: string | undefined;
  readonly threadId?: ThreadId | undefined;
  readonly projectId?: ProjectId | undefined;
  readonly returnTo?: string | undefined;
  readonly bankId?: string | undefined;
  readonly pageId?: string | undefined;
}

interface BanksLoadState {
  readonly key: string;
  readonly banks: readonly HindsightBankInfoData[];
  readonly suggestedBankId: string | null;
  readonly projectBoundBankId: string | null;
  readonly error: string | null;
}

interface PagesLoadState {
  readonly key: string;
  readonly bankKey: string;
  readonly data: KnowledgePagesResponse | null;
  readonly error: string | null;
}

type ActiveSelection =
  | { readonly kind: "page"; readonly pageId: string | null }
  | {
      readonly kind: "rule";
      readonly targetId: string;
      readonly file: InstructionFileName;
    };

type PendingAction =
  | { readonly kind: "select_page"; readonly pageId: string }
  | { readonly kind: "select_rule_target"; readonly targetId: string }
  | { readonly kind: "select_rule_file"; readonly file: InstructionFileName }
  | { readonly kind: "switch_bank"; readonly bankId: string }
  | { readonly kind: "switch_sidebar_tab"; readonly tab: KnowledgeSidebarTab };

function isSafeInternalReturnTo(value: string | undefined): value is string {
  return Boolean(value && value.startsWith("/") && !value.startsWith("//"));
}

export function KnowledgePage({ search }: { readonly search?: KnowledgeSearchParams }) {
  const local = useAtomValue(localEnvironmentIdAtom);
  const linked = useLocation({ select: (location) => isLinkedReadOnlyPathname(location.pathname) });
  const localEnvironmentId = linked ? null : local;

  return (
    <TooltipProvider>
      <KnowledgePageInner
        key={localEnvironmentId ?? "non-local"}
        localEnvironmentId={localEnvironmentId}
        {...(search ? { search } : {})}
      />
    </TooltipProvider>
  );
}

function KnowledgePageInner({
  localEnvironmentId,
  search,
}: {
  readonly localEnvironmentId: EnvironmentId | null;
  readonly search?: KnowledgeSearchParams;
}) {
  const navigate = useNavigate();

  const cwd = search?.cwd?.trim() || null;
  const threadId = search?.threadId ?? null;
  const projectId = search?.projectId ?? null;
  const returnTo = isSafeInternalReturnTo(search?.returnTo) ? search.returnTo : null;
  const initialBankId = search?.bankId?.trim() || null;
  const initialPageId = search?.pageId?.trim() || null;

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

  const [reloadNonce, setReloadNonce] = useState(0);
  const [pageDetailReloadNonce, setPageDetailReloadNonce] = useState(0);
  const [ruleReloadNonce, setRuleReloadNonce] = useState(0);
  const [discardNonce, setDiscardNonce] = useState(0);

  const [selectedBankOverride, setSelectedBankOverride] = useState<string | null>(initialBankId);
  const [banksState, setBanksState] = useState<BanksLoadState | null>(null);
  const [pagesState, setPagesState] = useState<PagesLoadState | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<KnowledgeStatusFilter>("all");
  const [batchRefreshingScope, setBatchRefreshingScope] = useState<string | null>(null);

  const [selection, setSelection] = useState<ActiveSelection | null>(
    initialPageId ? { kind: "page", pageId: initialPageId } : null,
  );
  const [lastPageId, setLastPageId] = useState<string | null>(initialPageId);
  const [lastRuleSelection, setLastRuleSelection] = useState<{
    readonly targetId: string | null;
    readonly file: InstructionFileName;
  }>({ targetId: null, file: "AGENTS.md" });
  const [activeDirty, setActiveDirty] = useState(false);
  const [pendingAction, setPendingAction] = useState<PendingAction | null>(null);

  const [narrowSidebarOpen, setNarrowSidebarOpen] = useState(false);
  const [folderDialog, setFolderDialog] = useState<
    | { readonly mode: "create"; readonly defaultParentId?: string | null }
    | { readonly mode: "edit"; readonly folder: KnowledgeFolderNode }
    | null
  >(null);
  const [deletingFolder, setDeletingFolder] = useState<KnowledgeFolderNode | null>(null);
  const [pageDialog, setPageDialog] = useState<
    | { readonly mode: "create"; readonly defaultParentId?: string | null }
    | { readonly mode: "edit"; readonly page: KnowledgePageDetail }
    | null
  >(null);

  const banksKey = localEnvironmentId
    ? `${localEnvironmentId}\0${currentRoot ?? ""}\0${String(reloadNonce)}`
    : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches available local Hindsight banks and resolves project-bound bank for the active workspace
  useEffect(() => {
    if (!localEnvironmentId || !banksKey) return;
    const controller = new AbortController();
    const statusPromise = currentRoot
      ? fetchProjectMemoryStatus({
          environmentId: localEnvironmentId,
          workspaceRoot: currentRoot,
          signal: controller.signal,
        }).catch(() => null)
      : Promise.resolve(null);

    void Promise.all([
      fetchMemoryBanks(localEnvironmentId, { projectCwd: currentRoot }, controller.signal),
      statusPromise,
    ])
      .then(([banksResp, projectStatus]) => {
        if (controller.signal.aborted) return;
        setBanksState({
          key: banksKey,
          banks: banksResp.banks,
          suggestedBankId: banksResp.suggestedBankId,
          projectBoundBankId: projectStatus?.bound ? projectStatus.bankId : null,
          error: null,
        });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted || isKnowledgeAbortError(error)) return;
        setBanksState({
          key: banksKey,
          banks: [],
          suggestedBankId: null,
          projectBoundBankId: null,
          error:
            error instanceof WorkbenchApiError
              ? error.message
              : "无法连接 Hindsight 服务，请确认服务已启动。",
        });
      });

    return () => {
      controller.abort();
    };
  }, [localEnvironmentId, currentRoot, banksKey]);

  const loadedBanks = banksState?.banks ?? [];
  const projectBoundBankId = banksState?.projectBoundBankId ?? null;
  const banksError = banksState?.key === banksKey ? banksState.error : null;
  const banksLoading = banksKey !== null && banksState === null;

  const activeBankId =
    selectedBankOverride ??
    projectBoundBankId ??
    banksState?.suggestedBankId ??
    loadedBanks[0]?.bankId ??
    null;

  const bankKey =
    localEnvironmentId && activeBankId ? `${localEnvironmentId}\0${activeBankId}` : null;
  const pagesKey = bankKey ? `${bankKey}\0${String(reloadNonce)}` : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads custom tree, custom pages, and built-in/initiative system pages for the active Hindsight bank
  useEffect(() => {
    if (!localEnvironmentId || !activeBankId || !bankKey || !pagesKey) return;
    const controller = new AbortController();
    void fetchKnowledgePages({
      environmentId: localEnvironmentId,
      bankId: activeBankId,
      signal: controller.signal,
    })
      .then((data) => {
        if (controller.signal.aborted) return;
        setPagesState({ key: pagesKey, bankKey, data, error: null });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted || isKnowledgeAbortError(error)) return;
        setPagesState({
          key: pagesKey,
          bankKey,
          data: null,
          error: error instanceof WorkbenchApiError ? error.message : "读取知识页失败。",
        });
      });

    return () => {
      controller.abort();
    };
  }, [localEnvironmentId, activeBankId, bankKey, pagesKey]);

  if (localEnvironmentId === null) {
    return (
      <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
        <div
          data-knowledge-non-local="true"
          className="flex flex-1 flex-col items-center justify-center gap-2 bg-background p-6 text-center text-foreground"
        >
          <BookOpenIcon className="size-7 text-muted-foreground/60" aria-hidden="true" />
          <h1 className="text-sm font-semibold">知识库</h1>
          <p className="text-xs text-muted-foreground">知识库仅支持在本机工作台环境使用</p>
        </div>
      </SidebarInset>
    );
  }

  const sameBankPagesState = pagesState?.bankKey === bankKey ? pagesState : null;
  const pagesError = pagesState?.key === pagesKey ? pagesState.error : null;
  const pagesData = sameBankPagesState?.data ?? null;
  const pagesLoading =
    banksLoading ||
    (activeBankId !== null &&
      (sameBankPagesState === null || (pagesData === null && pagesError === null)));

  const tree = pagesData?.tree ?? [];
  const customPages = pagesData?.pages ?? [];
  const systemPages = pagesData?.systemPages ?? [];
  const allPageIds = new Set<string>([
    ...customPages.map((p) => p.id),
    ...systemPages.map((p) => p.id),
  ]);
  const firstPageId = customPages[0]?.id ?? systemPages[0]?.id ?? null;

  const totalPageCount = customPages.length + systemPages.length;
  const stalePageCount =
    customPages.filter((page) => page.isStale).length +
    systemPages.filter((page) => page.isStale).length;
  const capacityWarningCount = customPages.filter(
    (page) => page.capacityLevel === "warning" || page.capacityLevel === "critical",
  ).length;
  const failedPageCount =
    customPages.filter((page) => page.lastRefreshFailedAt !== null).length +
    systemPages.filter((page) => page.lastRefreshFailedAt !== null).length;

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
          kind: "page",
          pageId:
            selection?.kind === "page" &&
            selection.pageId !== null &&
            (pagesLoading || allPageIds.has(selection.pageId))
              ? selection.pageId
              : firstPageId,
        };

  const selectedPageId = effectiveSelection.kind === "page" ? effectiveSelection.pageId : null;
  const activeRuleTarget =
    effectiveSelection.kind === "rule"
      ? (allRuleTargets.find((target) => target.id === effectiveSelection.targetId) ??
        allRuleTargets[0] ??
        null)
      : null;

  const activeSidebarTab: KnowledgeSidebarTab =
    effectiveSelection.kind === "rule" ? "rules" : "pages";

  const isNoOpAction = (action: PendingAction): boolean => {
    if (action.kind === "select_page") {
      return effectiveSelection.kind === "page" && effectiveSelection.pageId === action.pageId;
    }
    if (action.kind === "select_rule_target") {
      return effectiveSelection.kind === "rule" && effectiveSelection.targetId === action.targetId;
    }
    if (action.kind === "select_rule_file") {
      return effectiveSelection.kind === "rule" && effectiveSelection.file === action.file;
    }
    if (action.kind === "switch_sidebar_tab") {
      return activeSidebarTab === action.tab;
    }
    return action.bankId === activeBankId;
  };

  const executeAction = (action: PendingAction) => {
    setPendingAction(null);
    setActiveDirty(false);
    setDiscardNonce((n) => n + 1);
    if (action.kind === "select_page") {
      setLastPageId(action.pageId);
      setSelection({ kind: "page", pageId: action.pageId });
      setNarrowSidebarOpen(false);
      return;
    }
    if (action.kind === "select_rule_target") {
      const nextFile =
        effectiveSelection.kind === "rule" ? effectiveSelection.file : lastRuleSelection.file;
      setLastRuleSelection({ targetId: action.targetId, file: nextFile });
      setSelection({ kind: "rule", targetId: action.targetId, file: nextFile });
      setNarrowSidebarOpen(false);
      return;
    }
    if (action.kind === "select_rule_file") {
      const targetId =
        effectiveSelection.kind === "rule"
          ? effectiveSelection.targetId
          : (allRuleTargets[0]?.id ?? "global");
      setLastRuleSelection({ targetId, file: action.file });
      setSelection({ kind: "rule", targetId, file: action.file });
      return;
    }
    if (action.kind === "switch_sidebar_tab") {
      if (action.tab === "rules") {
        const rememberedTargetId =
          lastRuleSelection.targetId &&
          allRuleTargets.some((target) => target.id === lastRuleSelection.targetId)
            ? lastRuleSelection.targetId
            : (allRuleTargets[0]?.id ?? "global");
        setLastRuleSelection({ targetId: rememberedTargetId, file: lastRuleSelection.file });
        setSelection({
          kind: "rule",
          targetId: rememberedTargetId,
          file: lastRuleSelection.file,
        });
      } else {
        const rememberedPageId =
          lastPageId !== null && (pagesLoading || allPageIds.has(lastPageId))
            ? lastPageId
            : firstPageId;
        setSelection({ kind: "page", pageId: rememberedPageId });
      }
      return;
    }
    setSelectedBankOverride(action.bankId);
    setStatusFilter("all");
    setLastPageId(null);
    setSelection(null);
  };

  const requestAction = (action: PendingAction) => {
    if (isNoOpAction(action)) {
      if (action.kind !== "switch_sidebar_tab") {
        setNarrowSidebarOpen(false);
      }
      return;
    }
    if (activeDirty) {
      setPendingAction(action);
      setNarrowSidebarOpen(false);
      return;
    }
    executeAction(action);
  };

  const handleToggleStatusFilter = (next: KnowledgeStatusFilter) => {
    setStatusFilter((prev) => (next === "all" || prev === next ? "all" : next));
  };

  const handleRefreshStalePages = async () => {
    if (!activeBankId || batchRefreshingScope !== null || stalePageCount === 0) return;
    setBatchRefreshingScope("stale");
    try {
      const result = await batchRefreshKnowledgePages({
        environmentId: localEnvironmentId,
        bankId: activeBankId,
        mode: "delta",
        staleOnly: true,
      });
      setBatchRefreshingScope(null);
      if (result.total === 0) {
        toastManager.add(
          stackedThreadToast({
            type: "info",
            title: "没有可刷新的待刷新页",
          }),
        );
      } else if (result.failed > 0) {
        toastManager.add(
          stackedThreadToast({
            type: "warning",
            title: `已提交 ${String(result.succeeded)}/${String(result.total)} 个待刷新页`,
            description: `${String(result.failed)} 页触发失败，请稍后重试。`,
          }),
        );
      } else {
        toastManager.add(
          stackedThreadToast({
            type: "success",
            title: `已提交刷新 ${String(result.succeeded)} 个待刷新页`,
          }),
        );
      }
      setReloadNonce((n) => n + 1);
      setPageDetailReloadNonce((n) => n + 1);
    } catch (error: unknown) {
      setBatchRefreshingScope(null);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "批量刷新待刷新页失败",
          description: error instanceof Error ? error.message : "请稍后重试。",
        }),
      );
    }
  };

  const handleRefreshFolder = async (folder: KnowledgeFolderNode, mode: "delta" | "full") => {
    if (!activeBankId || batchRefreshingScope !== null) return;
    setBatchRefreshingScope(`folder:${folder.id}`);
    try {
      const result = await batchRefreshKnowledgePages({
        environmentId: localEnvironmentId,
        bankId: activeBankId,
        folderId: folder.id,
        mode,
      });
      setBatchRefreshingScope(null);
      const modeLabel = mode === "full" ? "全量" : "增量";
      if (result.total === 0) {
        toastManager.add(
          stackedThreadToast({
            type: "info",
            title: `目录「${folder.name}」下暂无可刷新知识页`,
          }),
        );
      } else if (result.failed > 0) {
        toastManager.add(
          stackedThreadToast({
            type: "warning",
            title: `目录「${folder.name}」${modeLabel}刷新：${String(result.succeeded)}/${String(result.total)} 成功`,
            description: `${String(result.failed)} 页触发失败。`,
          }),
        );
      } else {
        toastManager.add(
          stackedThreadToast({
            type: "success",
            title: `已提交目录「${folder.name}」${modeLabel}刷新（${String(result.succeeded)} 页）`,
          }),
        );
      }
      setReloadNonce((n) => n + 1);
      setPageDetailReloadNonce((n) => n + 1);
    } catch (error: unknown) {
      setBatchRefreshingScope(null);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: `刷新目录「${folder.name}」失败`,
          description: error instanceof Error ? error.message : "请稍后重试。",
        }),
      );
    }
  };

  const bankChoices: readonly string[] = (() => {
    const ids: string[] = [];
    const seen = new Set<string>();
    for (const candidate of [
      activeBankId,
      projectBoundBankId,
      banksState?.suggestedBankId ?? null,
      ...loadedBanks.map((bank) => bank.bankId),
    ]) {
      if (!candidate || seen.has(candidate)) continue;
      seen.add(candidate);
      ids.push(candidate);
    }
    return ids;
  })();

  const folderOptions = flattenFolderOptions(tree);
  const editFolderOptions =
    folderDialog?.mode === "edit"
      ? flattenFolderOptions(tree, folderDialog.folder.id)
      : folderOptions;

  const refreshingFolderId = batchRefreshingScope?.startsWith("folder:")
    ? batchRefreshingScope.slice("folder:".length)
    : null;

  const sidebarNode = (
    <KnowledgeSidebar
      environmentId={localEnvironmentId}
      activeTab={activeSidebarTab}
      onSelectTab={(tab) => requestAction({ kind: "switch_sidebar_tab", tab })}
      totalPageCount={totalPageCount}
      searchQuery={searchQuery}
      onSearchQueryChange={setSearchQuery}
      statusFilter={statusFilter}
      onClearStatusFilter={() => setStatusFilter("all")}
      activeBankId={activeBankId}
      banksError={banksError}
      pagesLoading={pagesLoading}
      pagesError={pagesError}
      tree={tree}
      systemPages={systemPages}
      refreshingFolderId={refreshingFolderId}
      onRetryPages={() => setReloadNonce((n) => n + 1)}
      onOpenCreateFolder={(parentId = null) =>
        setFolderDialog({ mode: "create", defaultParentId: parentId })
      }
      onOpenCreatePage={(parentId = null) =>
        setPageDialog({ mode: "create", defaultParentId: parentId })
      }
      onRefreshFolder={(folder, mode) => void handleRefreshFolder(folder, mode)}
      onEditFolder={(folder) => setFolderDialog({ mode: "edit", folder })}
      onDeleteFolder={(folder) => setDeletingFolder(folder)}
      selectedPageId={selectedPageId}
      onSelectPage={(pageId) => requestAction({ kind: "select_page", pageId })}
      primaryRuleTargets={primaryRuleTargets}
      otherRuleTargets={otherRuleTargets}
      selectedRuleTargetId={activeRuleTarget?.id ?? null}
      onSelectRuleTarget={(targetId) => requestAction({ kind: "select_rule_target", targetId })}
      hasConversationContext={currentRoot !== null}
    />
  );

  const showHealthBar = Boolean(
    activeSidebarTab === "pages" &&
    activeBankId &&
    !banksError &&
    !pagesError &&
    pagesData !== null,
  );

  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <div
        data-knowledge-page="true"
        className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-background text-foreground"
      >
        <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border/80 px-4 py-2.5">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              className="md:hidden"
              aria-label="展开知识库导航"
              data-knowledge-drawer-btn="true"
              onClick={() => setNarrowSidebarOpen((prev) => !prev)}
            >
              <PanelLeftIcon className="size-4" />
            </Button>

            {returnTo ? (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                data-knowledge-return-btn="true"
                onClick={() => void navigate({ href: returnTo })}
              >
                <ArrowLeftIcon className="size-3.5" aria-hidden="true" />
                <span>返回对话</span>
              </Button>
            ) : null}

            <h1 className="truncate text-sm font-semibold text-foreground">知识库</h1>

            {banksError ? (
              <Badge variant="error" size="sm" data-knowledge-bank-status="disconnected">
                Hindsight 未连接
              </Badge>
            ) : bankChoices.length > 0 ? (
              <div className="flex items-center gap-1.5">
                <DatabaseIcon
                  className="size-3.5 shrink-0 text-muted-foreground"
                  aria-hidden="true"
                />
                <select
                  aria-label="选择记忆库"
                  data-knowledge-bank-select="true"
                  value={activeBankId ?? ""}
                  onChange={(event) => {
                    const nextBank = event.currentTarget.value.trim();
                    if (nextBank) requestAction({ kind: "switch_bank", bankId: nextBank });
                  }}
                  className="h-7 max-w-60 rounded-md border border-border/80 bg-muted/40 px-2 font-mono text-xs text-foreground outline-hidden focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/25"
                >
                  {bankChoices.map((id) => (
                    <option key={id} value={id}>
                      {id === projectBoundBankId ? `${id} (项目)` : id}
                    </option>
                  ))}
                </select>
              </div>
            ) : !banksLoading ? (
              <Badge variant="outline" size="sm" data-knowledge-bank-status="empty">
                未绑定记忆库
              </Badge>
            ) : null}
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost"
                    aria-label="刷新"
                    data-knowledge-refresh-btn="true"
                    onClick={() => {
                      setReloadNonce((n) => n + 1);
                      setPageDetailReloadNonce((n) => n + 1);
                      setRuleReloadNonce((n) => n + 1);
                    }}
                  >
                    <RefreshCwIcon className="size-3.5" />
                  </Button>
                }
              />
              <TooltipPopup side="bottom">重新加载知识库与规则文件</TooltipPopup>
            </Tooltip>
          </div>
        </header>

        {showHealthBar ? (
          <div
            data-knowledge-health-bar="true"
            className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border/60 bg-muted/20 px-4 py-1.5"
          >
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                data-knowledge-health-filter="all"
                aria-pressed={statusFilter === "all"}
                onClick={() => handleToggleStatusFilter("all")}
                className={cn(
                  "inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-2xs font-medium transition-colors",
                  statusFilter === "all"
                    ? "border-primary/40 bg-primary/10 text-foreground"
                    : "border-border/70 bg-background/70 text-muted-foreground hover:bg-muted/60 hover:text-foreground",
                )}
              >
                <LayersIcon className="size-3" aria-hidden="true" />
                <span>总页数</span>
                <span className="tabular-nums font-semibold">{totalPageCount}</span>
              </button>

              <button
                type="button"
                data-knowledge-health-filter="stale"
                aria-pressed={statusFilter === "stale"}
                onClick={() => handleToggleStatusFilter("stale")}
                className={cn(
                  "inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-2xs font-medium transition-colors",
                  statusFilter === "stale"
                    ? "border-warning/60 bg-warning/15 text-warning-foreground"
                    : stalePageCount > 0
                      ? "border-warning/30 bg-warning/5 text-warning-foreground hover:bg-warning/15"
                      : "border-border/70 bg-background/70 text-muted-foreground hover:bg-muted/60 hover:text-foreground",
                )}
              >
                <ClockIcon className="size-3" aria-hidden="true" />
                <span>待刷新</span>
                <span className="tabular-nums font-semibold">{stalePageCount}</span>
              </button>

              <button
                type="button"
                data-knowledge-health-filter="capacity"
                aria-pressed={statusFilter === "capacity"}
                onClick={() => handleToggleStatusFilter("capacity")}
                className={cn(
                  "inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-2xs font-medium transition-colors",
                  statusFilter === "capacity"
                    ? "border-warning/60 bg-warning/15 text-warning-foreground"
                    : capacityWarningCount > 0
                      ? "border-warning/30 bg-warning/5 text-warning-foreground hover:bg-warning/15"
                      : "border-border/70 bg-background/70 text-muted-foreground hover:bg-muted/60 hover:text-foreground",
                )}
              >
                <GaugeIcon className="size-3" aria-hidden="true" />
                <span>容量预警</span>
                <span className="tabular-nums font-semibold">{capacityWarningCount}</span>
              </button>

              <button
                type="button"
                data-knowledge-health-filter="failed"
                aria-pressed={statusFilter === "failed"}
                onClick={() => handleToggleStatusFilter("failed")}
                className={cn(
                  "inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-2xs font-medium transition-colors",
                  statusFilter === "failed"
                    ? "border-destructive/60 bg-destructive/15 text-destructive"
                    : failedPageCount > 0
                      ? "border-destructive/30 bg-destructive/5 text-destructive hover:bg-destructive/15"
                      : "border-border/70 bg-background/70 text-muted-foreground hover:bg-muted/60 hover:text-foreground",
                )}
              >
                <AlertTriangleIcon className="size-3" aria-hidden="true" />
                <span>上次失败</span>
                <span className="tabular-nums font-semibold">{failedPageCount}</span>
              </button>
            </div>

            {stalePageCount > 0 ? (
              <div className="flex shrink-0 items-center">
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={batchRefreshingScope !== null}
                  data-knowledge-refresh-stale-btn="true"
                  onClick={() => void handleRefreshStalePages()}
                >
                  {batchRefreshingScope === "stale" ? (
                    <Spinner size="xs" aria-hidden="true" />
                  ) : (
                    <RefreshCwIcon className="size-3" aria-hidden="true" />
                  )}
                  <span>刷新待刷新页 ({stalePageCount})</span>
                </Button>
              </div>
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
                aria-label="关闭知识库导航"
                className="flex-1"
                onClick={() => setNarrowSidebarOpen(false)}
              />
            </div>
          ) : null}

          <main className="flex min-w-0 flex-1 flex-col overflow-hidden bg-background">
            {pendingAction ? (
              <div
                data-knowledge-unsaved-guard="true"
                className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-warning/40 bg-warning/10 px-4 py-2 text-xs text-warning-foreground"
              >
                <span>当前内容有未保存修改，切换将丢弃草稿。</span>
                <div className="flex shrink-0 items-center gap-1.5">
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
              <KnowledgePageViewerPane
                environmentId={localEnvironmentId}
                bankId={activeBankId}
                pageId={selectedPageId}
                reloadNonce={pageDetailReloadNonce}
                pagesLoading={pagesLoading}
                pagesError={pagesError ?? banksError}
                onRetryPages={() => setReloadNonce((n) => n + 1)}
                onOpenEditPage={(detail) => setPageDialog({ mode: "edit", page: detail })}
                onPageDeleted={() => {
                  setLastPageId(null);
                  setSelection(null);
                  setReloadNonce((n) => n + 1);
                }}
                onPageRefreshed={() => setReloadNonce((n) => n + 1)}
              />
            )}
          </main>
        </div>

        {folderDialog && activeBankId ? (
          <KnowledgeFolderDialog
            key={
              folderDialog.mode === "edit"
                ? `edit-folder:${folderDialog.folder.id}`
                : `create-folder:${folderDialog.defaultParentId ?? ""}`
            }
            open
            mode={folderDialog.mode}
            environmentId={localEnvironmentId}
            bankId={activeBankId}
            folderOptions={editFolderOptions}
            initialFolder={folderDialog.mode === "edit" ? folderDialog.folder : null}
            defaultParentId={
              folderDialog.mode === "create" ? (folderDialog.defaultParentId ?? null) : null
            }
            onSaved={() => setReloadNonce((n) => n + 1)}
            onClose={() => setFolderDialog(null)}
          />
        ) : null}

        {deletingFolder && activeBankId ? (
          <KnowledgeDeleteFolderDialog
            open
            environmentId={localEnvironmentId}
            bankId={activeBankId}
            folder={deletingFolder}
            onDeleted={() => {
              setLastPageId(null);
              setSelection(null);
              setReloadNonce((n) => n + 1);
            }}
            onClose={() => setDeletingFolder(null)}
          />
        ) : null}

        {pageDialog && activeBankId ? (
          <KnowledgePageDialog
            key={
              pageDialog.mode === "edit"
                ? `edit-page:${pageDialog.page.id}`
                : `create-page:${pageDialog.defaultParentId ?? ""}`
            }
            open
            mode={pageDialog.mode}
            environmentId={localEnvironmentId}
            bankId={activeBankId}
            folderOptions={folderOptions}
            initialPage={pageDialog.mode === "edit" ? pageDialog.page : null}
            defaultParentId={
              pageDialog.mode === "create" ? (pageDialog.defaultParentId ?? null) : null
            }
            onSaved={(savedPage) => {
              setActiveDirty(false);
              setDiscardNonce((n) => n + 1);
              setLastPageId(savedPage.id);
              setSelection({ kind: "page", pageId: savedPage.id });
              setReloadNonce((n) => n + 1);
              setPageDetailReloadNonce((n) => n + 1);
            }}
            onClose={() => setPageDialog(null)}
          />
        ) : null}
      </div>
    </SidebarInset>
  );
}
