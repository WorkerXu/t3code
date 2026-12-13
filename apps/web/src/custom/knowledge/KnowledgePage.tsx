/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom workbench unified knowledge and rules page */
import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useLocation, useNavigate } from "@tanstack/react-router";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import {
  ArrowLeftIcon,
  BookOpenIcon,
  DatabaseIcon,
  PanelLeftIcon,
  RefreshCwIcon,
} from "lucide-react";
import { useEffect, useState } from "react";

import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { SidebarInset } from "../../components/ui/sidebar";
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
import { KnowledgeSidebar } from "./KnowledgeSidebar";
import { ProjectRuleEditorPane } from "./ProjectRuleEditorPane";
import {
  fetchKnowledgePages,
  isKnowledgeAbortError,
  isLinkedReadOnlyPathname,
  searchKnowledgePages,
  type KnowledgeFolderNode,
  type KnowledgePageDetail,
  type KnowledgePagesResponse,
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
  | { readonly kind: "switch_bank"; readonly bankId: string };

function isSafeInternalReturnTo(value: string | undefined): value is string {
  return Boolean(value && value.startsWith("/") && !value.startsWith("//"));
}

export function KnowledgePage({ search }: { readonly search?: KnowledgeSearchParams }) {
  const local = useAtomValue(localEnvironmentIdAtom);
  const linked = useLocation({ select: (location) => isLinkedReadOnlyPathname(location.pathname) });
  const localEnvironmentId = linked ? null : local;

  return (
    <KnowledgePageInner
      key={localEnvironmentId ?? "non-local"}
      localEnvironmentId={localEnvironmentId}
      {...(search ? { search } : {})}
    />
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
  const [remoteSearchHits, setRemoteSearchHits] = useState<{
    readonly key: string;
    readonly ids: ReadonlySet<string>;
  } | null>(null);

  const [selection, setSelection] = useState<ActiveSelection | null>(
    initialPageId ? { kind: "page", pageId: initialPageId } : null,
  );
  const [activeDirty, setActiveDirty] = useState(false);
  const [pendingAction, setPendingAction] = useState<PendingAction | null>(null);

  const [narrowSidebarOpen, setNarrowSidebarOpen] = useState(false);
  const [folderDialog, setFolderDialog] = useState<
    | { readonly mode: "create" }
    | { readonly mode: "edit"; readonly folder: KnowledgeFolderNode }
    | null
  >(null);
  const [deletingFolder, setDeletingFolder] = useState<KnowledgeFolderNode | null>(null);
  const [pageDialog, setPageDialog] = useState<
    | { readonly mode: "create" }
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

  const trimmedSearch = searchQuery.trim();
  const remoteSearchKey =
    localEnvironmentId && activeBankId && trimmedSearch.length >= 2
      ? `${localEnvironmentId}\0${activeBankId}\0${trimmedSearch}`
      : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- queries Hindsight in-page search so sidebar search also matches page bodies
  useEffect(() => {
    if (!localEnvironmentId || !activeBankId || !remoteSearchKey) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void searchKnowledgePages({
        environmentId: localEnvironmentId,
        bankId: activeBankId,
        q: trimmedSearch,
        signal: controller.signal,
      })
        .then((res) => {
          if (controller.signal.aborted) return;
          setRemoteSearchHits({
            key: remoteSearchKey,
            ids: new Set(res.hits.map((hit) => hit.pageId)),
          });
        })
        .catch(() => {
          // Sidebar local filtering remains active even if semantic search fails.
        });
    }, 200);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [localEnvironmentId, activeBankId, remoteSearchKey, trimmedSearch]);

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
    return action.bankId === activeBankId;
  };

  const executeAction = (action: PendingAction) => {
    setPendingAction(null);
    setActiveDirty(false);
    setDiscardNonce((n) => n + 1);
    if (action.kind === "select_page") {
      setSelection({ kind: "page", pageId: action.pageId });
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
    setSelectedBankOverride(action.bankId);
    setSelection(null);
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

  const remoteHitIds: ReadonlySet<string> =
    remoteSearchKey !== null && remoteSearchHits?.key === remoteSearchKey
      ? remoteSearchHits.ids
      : new Set<string>();

  const folderOptions = flattenFolderOptions(tree);
  const editFolderOptions =
    folderDialog?.mode === "edit"
      ? flattenFolderOptions(tree, folderDialog.folder.id)
      : folderOptions;

  const sidebarNode = (
    <KnowledgeSidebar
      searchQuery={searchQuery}
      onSearchQueryChange={setSearchQuery}
      remoteHitIds={remoteHitIds}
      activeBankId={activeBankId}
      banksError={banksError}
      pagesLoading={pagesLoading}
      pagesError={pagesError}
      tree={tree}
      systemPages={systemPages}
      onRetryPages={() => setReloadNonce((n) => n + 1)}
      onOpenCreateFolder={() => setFolderDialog({ mode: "create" })}
      onOpenCreatePage={() => setPageDialog({ mode: "create" })}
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

          <div className="flex items-center gap-1.5">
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
          </div>
        </header>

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
            open
            mode={folderDialog.mode}
            environmentId={localEnvironmentId}
            bankId={activeBankId}
            folderOptions={editFolderOptions}
            initialFolder={folderDialog.mode === "edit" ? folderDialog.folder : null}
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
              setSelection(null);
              setReloadNonce((n) => n + 1);
            }}
            onClose={() => setDeletingFolder(null)}
          />
        ) : null}

        {pageDialog && activeBankId ? (
          <KnowledgePageDialog
            open
            mode={pageDialog.mode}
            environmentId={localEnvironmentId}
            bankId={activeBankId}
            folderOptions={folderOptions}
            initialPage={pageDialog.mode === "edit" ? pageDialog.page : null}
            onSaved={(savedPage) => {
              setActiveDirty(false);
              setDiscardNonce((n) => n + 1);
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
