/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom workbench unified knowledge sidebar */
import type { EnvironmentId } from "@t3tools/contracts";
import {
  AlertCircleIcon,
  BookMarkedIcon,
  BookOpenIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ChevronsDownUpIcon,
  ChevronsUpDownIcon,
  FileCode2Icon,
  FilePlus2Icon,
  FileTextIcon,
  FolderGit2Icon,
  FolderIcon,
  FolderOpenIcon,
  FolderPlusIcon,
  FolderRootIcon,
  GlobeIcon,
  MoreHorizontalIcon,
  PencilIcon,
  PlusIcon,
  RefreshCwIcon,
  SearchIcon,
  TargetIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState, type FormEvent } from "react";

import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../../components/ui/menu";
import { Spinner } from "../../components/ui/spinner";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../components/ui/tooltip";
import { cn } from "../../lib/utils";
import type { InstructionScopeTarget } from "../instruction-files/scopeTargets";
import { WorkbenchApiError } from "../workbench/api";
import {
  isKnowledgeAbortError,
  searchKnowledgePages,
  type KnowledgeCustomPageSummary,
  type KnowledgeFolderNode,
  type KnowledgePageSearchHit,
  type KnowledgeStatusFilter,
  type KnowledgeSystemPageSummary,
  type KnowledgeTreeNode,
} from "./api";

export type KnowledgeSidebarTab = "pages" | "rules";

type SidebarSearchMode = "filter" | "semantic";

const COLLAPSED_STORAGE_PREFIX = "t3.knowledge.collapsedFolders.";

function readCollapsedFolders(bankId: string | null): Readonly<Record<string, boolean>> | null {
  if (!bankId) return null;
  try {
    const raw = window.localStorage.getItem(`${COLLAPSED_STORAGE_PREFIX}${bankId}`);
    if (raw === null) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    const map: Record<string, boolean> = {};
    for (const item of parsed) {
      if (typeof item === "string" && item.length > 0) {
        map[item] = true;
      }
    }
    return map;
  } catch {
    return null;
  }
}

function writeCollapsedFolders(
  bankId: string | null,
  map: Readonly<Record<string, boolean>>,
): void {
  if (!bankId) return;
  try {
    const ids = Object.entries(map)
      .filter(([, collapsed]) => collapsed)
      .map(([id]) => id);
    if (ids.length === 0) {
      window.localStorage.removeItem(`${COLLAPSED_STORAGE_PREFIX}${bankId}`);
    } else {
      window.localStorage.setItem(`${COLLAPSED_STORAGE_PREFIX}${bankId}`, JSON.stringify(ids));
    }
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

function collectAllFolderIds(nodes: readonly KnowledgeTreeNode[], out: string[] = []): string[] {
  for (const node of nodes) {
    if (node.kind === "folder") {
      out.push(node.id);
      collectAllFolderIds(node.children, out);
    }
  }
  return out;
}

function findFolderAncestorIds(
  nodes: readonly KnowledgeTreeNode[],
  targetFolderId: string,
  ancestors: readonly string[] = [],
): ReadonlySet<string> | null {
  for (const node of nodes) {
    if (node.kind !== "folder") continue;
    const nextPath = [...ancestors, node.id];
    if (node.id === targetFolderId) {
      return new Set(nextPath);
    }
    const found = findFolderAncestorIds(node.children, targetFolderId, nextPath);
    if (found !== null) return found;
  }
  return null;
}

function findPageAncestorFolderIds(
  nodes: readonly KnowledgeTreeNode[],
  pageId: string | null,
  ancestors: readonly string[] = [],
): ReadonlySet<string> | null {
  if (!pageId) return null;
  for (const node of nodes) {
    if (node.kind === "page") {
      if (node.id === pageId) {
        return new Set(ancestors);
      }
      continue;
    }
    const found = findPageAncestorFolderIds(node.children, pageId, [...ancestors, node.id]);
    if (found !== null) return found;
  }
  return null;
}

function buildAccordionCollapsedMap(
  allFolderIds: readonly string[],
  keepOpenIds: ReadonlySet<string>,
): Readonly<Record<string, boolean>> {
  const next: Record<string, boolean> = {};
  for (const id of allFolderIds) {
    if (!keepOpenIds.has(id)) {
      next[id] = true;
    }
  }
  return next;
}

function countFolderPages(folder: KnowledgeFolderNode): number {
  let count = 0;
  for (const child of folder.children) {
    if (child.kind === "page") count += 1;
    else count += countFolderPages(child);
  }
  return count;
}

function matchesStatusFilterCustom(
  page: KnowledgeCustomPageSummary,
  statusFilter: KnowledgeStatusFilter,
): boolean {
  if (statusFilter === "all") return true;
  if (statusFilter === "stale") return page.isStale;
  if (statusFilter === "capacity") {
    return page.capacityLevel === "warning" || page.capacityLevel === "critical";
  }
  return page.lastRefreshFailedAt !== null;
}

function matchesStatusFilterSystem(
  page: KnowledgeSystemPageSummary,
  statusFilter: KnowledgeStatusFilter,
): boolean {
  if (statusFilter === "all") return true;
  if (statusFilter === "stale") return page.isStale;
  if (statusFilter === "failed") return page.lastRefreshFailedAt !== null;
  return false;
}

function matchesCustomPage(
  page: KnowledgeCustomPageSummary,
  lowerQuery: string,
  statusFilter: KnowledgeStatusFilter,
): boolean {
  if (!matchesStatusFilterCustom(page, statusFilter)) return false;
  if (!lowerQuery) return true;
  return (
    page.name.toLowerCase().includes(lowerQuery) ||
    page.folderPath.toLowerCase().includes(lowerQuery) ||
    page.sourceQuery.toLowerCase().includes(lowerQuery) ||
    page.consultScenario.toLowerCase().includes(lowerQuery) ||
    page.tags.some((tag) => tag.toLowerCase().includes(lowerQuery))
  );
}

function matchesSystemPage(
  page: KnowledgeSystemPageSummary,
  lowerQuery: string,
  statusFilter: KnowledgeStatusFilter,
): boolean {
  if (!matchesStatusFilterSystem(page, statusFilter)) return false;
  if (!lowerQuery) return true;
  return (
    page.name.toLowerCase().includes(lowerQuery) ||
    page.folderPath.toLowerCase().includes(lowerQuery) ||
    (page.description ?? "").toLowerCase().includes(lowerQuery) ||
    page.tags.some((tag) => tag.toLowerCase().includes(lowerQuery))
  );
}

function filterTreeNodes(
  nodes: readonly KnowledgeTreeNode[],
  lowerQuery: string,
  statusFilter: KnowledgeStatusFilter,
): readonly KnowledgeTreeNode[] {
  if (!lowerQuery && statusFilter === "all") return nodes;
  const result: KnowledgeTreeNode[] = [];
  for (const node of nodes) {
    if (node.kind === "page") {
      if (matchesCustomPage(node, lowerQuery, statusFilter)) {
        result.push(node);
      }
      continue;
    }
    const folderMatched =
      statusFilter === "all" &&
      lowerQuery.length > 0 &&
      (node.name.toLowerCase().includes(lowerQuery) ||
        node.folderPath.toLowerCase().includes(lowerQuery) ||
        node.consultScenario.toLowerCase().includes(lowerQuery));
    const matchedChildren = filterTreeNodes(node.children, lowerQuery, statusFilter);
    if (folderMatched || matchedChildren.length > 0) {
      result.push({
        ...node,
        children: folderMatched && matchedChildren.length === 0 ? node.children : matchedChildren,
      });
    }
  }
  return result;
}

function countTreeNodes(nodes: readonly KnowledgeTreeNode[]): number {
  let count = 0;
  for (const node of nodes) {
    if (node.kind === "page") {
      count += 1;
    } else {
      count += 1 + countTreeNodes(node.children);
    }
  }
  return count;
}

function matchesRuleTarget(target: InstructionScopeTarget, lowerQuery: string): boolean {
  if (!lowerQuery) return true;
  return (
    target.label.toLowerCase().includes(lowerQuery) ||
    target.pathHint.toLowerCase().includes(lowerQuery) ||
    (target.dir ?? "").toLowerCase().includes(lowerQuery) ||
    (target.badge ?? "").toLowerCase().includes(lowerQuery)
  );
}

function formatRelevanceScore(score: number): string {
  if (!Number.isFinite(score)) return "-";
  if (score >= 0 && score <= 1) {
    return `${String(Math.round(score * 100))}%`;
  }
  return score.toFixed(2);
}

function RuleTargetRow({
  target,
  selected,
  onSelect,
}: {
  readonly target: InstructionScopeTarget;
  readonly selected: boolean;
  readonly onSelect: (targetId: string) => void;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        delay={300}
        render={
          <button
            type="button"
            data-project-rules-target={target.id}
            onClick={() => onSelect(target.id)}
            className={cn(
              "flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left transition-colors",
              selected ? "bg-accent text-accent-foreground" : "text-foreground hover:bg-muted/60",
            )}
          >
            <span className="flex min-w-0 items-center gap-1.5 text-xs font-medium">
              {target.scope === "global" ? (
                <GlobeIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
              ) : target.group === "subrepo" ? (
                <FolderGit2Icon
                  className="size-3.5 shrink-0 text-muted-foreground"
                  aria-hidden="true"
                />
              ) : (
                <FolderRootIcon
                  className="size-3.5 shrink-0 text-muted-foreground"
                  aria-hidden="true"
                />
              )}
              <span className="truncate">{target.label}</span>
            </span>
            {target.badge ? (
              <Badge variant="secondary" size="sm" className="shrink-0">
                {target.badge}
              </Badge>
            ) : null}
          </button>
        }
      />
      <TooltipPopup side="right">
        <span className="font-mono text-2xs">{target.pathHint}</span>
      </TooltipPopup>
    </Tooltip>
  );
}

function KnowledgeTreeBranch({
  nodes,
  selectedPageId,
  collapsedFolders,
  forceExpand,
  refreshingFolderId,
  onToggleFolder,
  onSelectPage,
  onOpenCreatePageInFolder,
  onOpenCreateSubfolder,
  onRefreshFolder,
  onEditFolder,
  onDeleteFolder,
}: {
  readonly nodes: readonly KnowledgeTreeNode[];
  readonly selectedPageId: string | null;
  readonly collapsedFolders: Readonly<Record<string, boolean>>;
  readonly forceExpand: boolean;
  readonly refreshingFolderId: string | null;
  readonly onToggleFolder: (folderId: string) => void;
  readonly onSelectPage: (pageId: string) => void;
  readonly onOpenCreatePageInFolder: (folderId: string) => void;
  readonly onOpenCreateSubfolder: (folderId: string) => void;
  readonly onRefreshFolder: (folder: KnowledgeFolderNode, mode: "delta" | "full") => void;
  readonly onEditFolder: (folder: KnowledgeFolderNode) => void;
  readonly onDeleteFolder: (folder: KnowledgeFolderNode) => void;
}) {
  return (
    <div className="space-y-0.5">
      {nodes.map((node) => {
        if (node.kind === "folder") {
          const isCollapsed = !forceExpand && Boolean(collapsedFolders[node.id]);
          const pageCount = countFolderPages(node);
          const isRefreshingFolder = refreshingFolderId === node.id;

          return (
            <div key={node.id} data-knowledge-folder={node.id} className="space-y-0.5">
              <div className="group flex items-center gap-1 rounded-md px-1.5 py-1 transition-colors hover:bg-muted/60">
                <button
                  type="button"
                  data-knowledge-folder-toggle={node.id}
                  aria-expanded={!isCollapsed}
                  onClick={() => onToggleFolder(node.id)}
                  className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left text-xs font-medium text-foreground"
                >
                  {isCollapsed ? (
                    <ChevronRightIcon
                      className="size-3 shrink-0 text-muted-foreground"
                      aria-hidden="true"
                    />
                  ) : (
                    <ChevronDownIcon
                      className="size-3 shrink-0 text-muted-foreground"
                      aria-hidden="true"
                    />
                  )}
                  {isRefreshingFolder ? (
                    <Spinner size="xs" aria-hidden="true" className="shrink-0" />
                  ) : isCollapsed ? (
                    <FolderIcon
                      className="size-3.5 shrink-0 text-muted-foreground"
                      aria-hidden="true"
                    />
                  ) : (
                    <FolderOpenIcon
                      className="size-3.5 shrink-0 text-muted-foreground"
                      aria-hidden="true"
                    />
                  )}
                  <span className="truncate">{node.name}</span>
                  <span
                    data-knowledge-folder-count={node.id}
                    className="ml-auto shrink-0 rounded bg-muted/70 px-1 py-0.5 text-3xs font-normal tabular-nums text-muted-foreground"
                  >
                    {pageCount}
                  </span>
                </button>

                <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100">
                  <button
                    type="button"
                    aria-label={`在目录 ${node.name} 下新建页面`}
                    data-knowledge-folder-new-page={node.id}
                    onClick={() => onOpenCreatePageInFolder(node.id)}
                    className="inline-flex size-5 cursor-pointer items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
                  >
                    <PlusIcon className="size-3" />
                  </button>

                  <Menu>
                    <MenuTrigger
                      render={
                        <button
                          type="button"
                          aria-label={`目录 ${node.name} 更多操作`}
                          data-knowledge-folder-menu={node.id}
                          className="inline-flex size-5 cursor-pointer items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
                        >
                          <MoreHorizontalIcon className="size-3.5" />
                        </button>
                      }
                    />
                    <MenuPopup align="end">
                      <MenuItem
                        data-knowledge-folder-menu-new-page={node.id}
                        onClick={() => onOpenCreatePageInFolder(node.id)}
                      >
                        <FilePlus2Icon className="size-3.5" aria-hidden="true" />
                        <span>在此新建页面</span>
                      </MenuItem>
                      <MenuItem
                        data-knowledge-folder-new-subfolder={node.id}
                        onClick={() => onOpenCreateSubfolder(node.id)}
                      >
                        <FolderPlusIcon className="size-3.5" aria-hidden="true" />
                        <span>新建子文件夹</span>
                      </MenuItem>
                      <MenuSeparator />
                      <MenuItem
                        data-knowledge-folder-refresh-delta={node.id}
                        disabled={refreshingFolderId !== null || pageCount === 0}
                        onClick={() => onRefreshFolder(node, "delta")}
                      >
                        <RefreshCwIcon className="size-3.5" aria-hidden="true" />
                        <span>增量刷新本目录</span>
                      </MenuItem>
                      <MenuItem
                        data-knowledge-folder-refresh-full={node.id}
                        disabled={refreshingFolderId !== null || pageCount === 0}
                        onClick={() => onRefreshFolder(node, "full")}
                      >
                        <RefreshCwIcon className="size-3.5" aria-hidden="true" />
                        <span>全量刷新本目录</span>
                      </MenuItem>
                      <MenuSeparator />
                      <MenuItem
                        data-knowledge-edit-folder={node.id}
                        onClick={() => onEditFolder(node)}
                      >
                        <PencilIcon className="size-3.5" aria-hidden="true" />
                        <span>编辑目录</span>
                      </MenuItem>
                      <MenuItem
                        variant="destructive"
                        data-knowledge-delete-folder={node.id}
                        onClick={() => onDeleteFolder(node)}
                      >
                        <Trash2Icon className="size-3.5" aria-hidden="true" />
                        <span>删除目录</span>
                      </MenuItem>
                    </MenuPopup>
                  </Menu>
                </div>
              </div>
              {!isCollapsed && node.children.length > 0 ? (
                <div className="ml-3 border-l border-border/50 pl-1.5">
                  <KnowledgeTreeBranch
                    nodes={node.children}
                    selectedPageId={selectedPageId}
                    collapsedFolders={collapsedFolders}
                    forceExpand={forceExpand}
                    refreshingFolderId={refreshingFolderId}
                    onToggleFolder={onToggleFolder}
                    onSelectPage={onSelectPage}
                    onOpenCreatePageInFolder={onOpenCreatePageInFolder}
                    onOpenCreateSubfolder={onOpenCreateSubfolder}
                    onRefreshFolder={onRefreshFolder}
                    onEditFolder={onEditFolder}
                    onDeleteFolder={onDeleteFolder}
                  />
                </div>
              ) : null}
            </div>
          );
        }

        const isSelected = selectedPageId === node.id;
        const statusDotClass =
          node.lastRefreshFailedAt !== null
            ? "bg-destructive"
            : node.isStale
              ? "bg-warning"
              : "bg-success/75";
        const statusDotTitle =
          node.lastRefreshFailedAt !== null
            ? "上次刷新失败"
            : node.isStale
              ? "已有新记忆待刷新"
              : "状态正常";
        const showCapacityBar =
          (node.capacityLevel === "warning" || node.capacityLevel === "critical") &&
          node.capacityRatio !== null;
        const capacityPercent =
          node.capacityRatio !== null
            ? Math.max(4, Math.min(100, Math.round(node.capacityRatio * 100)))
            : 0;

        return (
          <button
            key={node.id}
            type="button"
            data-knowledge-page-item={node.id}
            onClick={() => onSelectPage(node.id)}
            className={cn(
              "flex w-full cursor-pointer flex-col gap-1 rounded-md px-2 py-1.5 text-left text-xs transition-colors",
              isSelected
                ? "bg-accent font-medium text-accent-foreground"
                : "text-foreground hover:bg-muted/60",
            )}
          >
            <div className="flex w-full items-center justify-between gap-2">
              <span className="flex min-w-0 items-center gap-1.5">
                <FileTextIcon
                  className="size-3.5 shrink-0 text-muted-foreground"
                  aria-hidden="true"
                />
                <span className="truncate">{node.name}</span>
              </span>
              <span
                aria-label={statusDotTitle}
                data-knowledge-page-dot={node.id}
                className={cn("size-2 shrink-0 rounded-full", statusDotClass)}
              />
            </div>
            {showCapacityBar ? (
              <div
                data-knowledge-page-capacity-bar={node.id}
                className="flex w-full items-center gap-1.5 pl-5"
              >
                <div className="h-1 flex-1 overflow-hidden rounded-full bg-muted">
                  <div
                    className={cn(
                      "h-full rounded-full transition-all",
                      node.capacityLevel === "critical" ? "bg-destructive" : "bg-warning",
                    )}
                    style={{ width: `${String(capacityPercent)}%` }}
                  />
                </div>
                <span className="text-3xs tabular-nums text-muted-foreground">
                  {String(capacityPercent)}%
                </span>
              </div>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}

interface KnowledgeSidebarProps {
  readonly environmentId: EnvironmentId;
  readonly activeTab: KnowledgeSidebarTab;
  readonly onSelectTab: (tab: KnowledgeSidebarTab) => void;
  readonly totalPageCount: number;
  readonly searchQuery: string;
  readonly onSearchQueryChange: (next: string) => void;
  readonly statusFilter: KnowledgeStatusFilter;
  readonly onClearStatusFilter: () => void;
  readonly activeBankId: string | null;
  readonly banksError: string | null;
  readonly pagesLoading: boolean;
  readonly pagesError: string | null;
  readonly tree: readonly KnowledgeTreeNode[];
  readonly systemPages: readonly KnowledgeSystemPageSummary[];
  readonly refreshingFolderId: string | null;
  readonly onRetryPages: () => void;
  readonly onOpenCreateFolder: (parentId?: string | null) => void;
  readonly onOpenCreatePage: (parentId?: string | null) => void;
  readonly onRefreshFolder: (folder: KnowledgeFolderNode, mode: "delta" | "full") => void;
  readonly onEditFolder: (folder: KnowledgeFolderNode) => void;
  readonly onDeleteFolder: (folder: KnowledgeFolderNode) => void;
  readonly selectedPageId: string | null;
  readonly onSelectPage: (pageId: string) => void;
  readonly primaryRuleTargets: readonly InstructionScopeTarget[];
  readonly otherRuleTargets: readonly InstructionScopeTarget[];
  readonly selectedRuleTargetId: string | null;
  readonly onSelectRuleTarget: (targetId: string) => void;
  readonly hasConversationContext: boolean;
}

export function KnowledgeSidebar({
  environmentId,
  activeTab,
  onSelectTab,
  totalPageCount,
  searchQuery,
  onSearchQueryChange,
  statusFilter,
  onClearStatusFilter,
  activeBankId,
  banksError,
  pagesLoading,
  pagesError,
  tree,
  systemPages,
  refreshingFolderId,
  onRetryPages,
  onOpenCreateFolder,
  onOpenCreatePage,
  onRefreshFolder,
  onEditFolder,
  onDeleteFolder,
  selectedPageId,
  onSelectPage,
  primaryRuleTargets,
  otherRuleTargets,
  selectedRuleTargetId,
  onSelectRuleTarget,
  hasConversationContext,
}: KnowledgeSidebarProps) {
  const [searchMode, setSearchMode] = useState<SidebarSearchMode>("filter");
  const [ruleSearchQuery, setRuleSearchQuery] = useState("");
  const [semanticQuery, setSemanticQuery] = useState("");
  const [semanticState, setSemanticState] = useState<{
    readonly bankId: string | null;
    readonly loading: boolean;
    readonly query: string;
    readonly hits: readonly KnowledgePageSearchHit[] | null;
    readonly error: string | null;
  }>({
    bankId: activeBankId,
    loading: false,
    query: "",
    hits: null,
    error: null,
  });
  const semanticAbortRef = useRef<{
    readonly bankId: string | null;
    readonly controller: AbortController;
  } | null>(null);

  const [collapsedState, setCollapsedState] = useState<{
    readonly bankId: string | null;
    readonly map: Readonly<Record<string, boolean>> | null;
  }>(() => ({
    bankId: activeBankId,
    map: readCollapsedFolders(activeBankId),
  }));
  const [otherProjectsToggle, setOtherProjectsToggle] = useState<boolean | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- aborts any in-flight semantic hit test when switching banks or unmounting
  useEffect(() => {
    const currentBankId = activeBankId;
    return () => {
      if (semanticAbortRef.current && semanticAbortRef.current.bankId === currentBankId) {
        semanticAbortRef.current.controller.abort();
        semanticAbortRef.current = null;
      }
    };
  }, [activeBankId]);

  const storedCollapsedFolders =
    collapsedState.bankId === activeBankId
      ? collapsedState.map
      : readCollapsedFolders(activeBankId);

  const allFolderIds = collectAllFolderIds(tree);
  const rootFolders = tree.filter((node): node is KnowledgeFolderNode => node.kind === "folder");
  const collapsedFolders: Readonly<Record<string, boolean>> =
    storedCollapsedFolders !== null
      ? storedCollapsedFolders
      : rootFolders.length >= 2
        ? buildAccordionCollapsedMap(
            allFolderIds,
            findPageAncestorFolderIds(tree, selectedPageId) ?? new Set([rootFolders[0]!.id]),
          )
        : {};

  const knowledgeError = pagesError ?? banksError;
  const canSemanticSearch = Boolean(activeBankId && !knowledgeError);
  const effectiveSearchMode: SidebarSearchMode = canSemanticSearch ? searchMode : "filter";

  const activeSemanticState =
    semanticState.bankId === activeBankId
      ? semanticState
      : { bankId: activeBankId, loading: false, query: "", hits: null, error: null };

  const lowerQuery = effectiveSearchMode === "filter" ? searchQuery.trim().toLowerCase() : "";
  const lowerRuleQuery = ruleSearchQuery.trim().toLowerCase();
  const filteredTree = filterTreeNodes(tree, lowerQuery, statusFilter);
  const filteredSystemPages = systemPages.filter((item) =>
    matchesSystemPage(item, lowerQuery, statusFilter),
  );
  const filteredPrimaryRules = primaryRuleTargets.filter((target) =>
    matchesRuleTarget(target, lowerRuleQuery),
  );
  const filteredOtherRules = otherRuleTargets.filter((target) =>
    matchesRuleTarget(target, lowerRuleQuery),
  );

  const hasFolders = allFolderIds.length > 0;
  const anyCollapsed = allFolderIds.some((id) => Boolean(collapsedFolders[id]));

  const hasSelectedOtherRule =
    selectedRuleTargetId !== null &&
    otherRuleTargets.some((target) => target.id === selectedRuleTargetId);
  const defaultOtherExpanded = !hasConversationContext && otherRuleTargets.length <= 2;
  const otherExpanded =
    lowerRuleQuery.length > 0 ||
    hasSelectedOtherRule ||
    (otherProjectsToggle ?? defaultOtherExpanded);

  const pagesMatchCount = countTreeNodes(filteredTree) + filteredSystemPages.length;
  const totalRulesCount = primaryRuleTargets.length + otherRuleTargets.length;
  const rulesMatchCount = filteredPrimaryRules.length + filteredOtherRules.length;

  const updateCollapsedMap = (nextMap: Readonly<Record<string, boolean>>) => {
    writeCollapsedFolders(activeBankId, nextMap);
    setCollapsedState({ bankId: activeBankId, map: nextMap });
  };

  const toggleFolder = (folderId: string) => {
    if (collapsedFolders[folderId]) {
      const keepOpen = findFolderAncestorIds(tree, folderId) ?? new Set([folderId]);
      updateCollapsedMap(buildAccordionCollapsedMap(allFolderIds, keepOpen));
      return;
    }
    updateCollapsedMap({
      ...collapsedFolders,
      [folderId]: true,
    });
  };

  const revealPageFolder = (pageId: string) => {
    const ancestors = findPageAncestorFolderIds(tree, pageId);
    if (!ancestors || ancestors.size === 0) return;
    const anyAncestorCollapsed = [...ancestors].some((id) => Boolean(collapsedFolders[id]));
    if (!anyAncestorCollapsed) return;
    updateCollapsedMap(buildAccordionCollapsedMap(allFolderIds, ancestors));
  };

  const handleExpandAll = () => {
    updateCollapsedMap({});
  };

  const handleCollapseAll = () => {
    const next: Record<string, boolean> = {};
    for (const id of allFolderIds) {
      next[id] = true;
    }
    updateCollapsedMap(next);
  };

  const handleSemanticSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!activeBankId) return;
    const trimmed = semanticQuery.trim();
    if (!trimmed) {
      semanticAbortRef.current?.controller.abort();
      semanticAbortRef.current = null;
      setSemanticState({
        bankId: activeBankId,
        loading: false,
        query: "",
        hits: null,
        error: null,
      });
      return;
    }
    semanticAbortRef.current?.controller.abort();
    const controller = new AbortController();
    semanticAbortRef.current = { bankId: activeBankId, controller };
    setSemanticState({
      bankId: activeBankId,
      loading: true,
      query: trimmed,
      hits: null,
      error: null,
    });
    try {
      const response = await searchKnowledgePages({
        environmentId,
        bankId: activeBankId,
        q: trimmed,
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      setSemanticState({
        bankId: activeBankId,
        loading: false,
        query: trimmed,
        hits: response.hits,
        error: null,
      });
    } catch (error: unknown) {
      if (controller.signal.aborted || isKnowledgeAbortError(error)) return;
      setSemanticState({
        bankId: activeBankId,
        loading: false,
        query: trimmed,
        hits: null,
        error:
          error instanceof WorkbenchApiError ? error.message : "语义命中测试失败，请稍后重试。",
      });
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div
        role="tablist"
        aria-label="知识库导航分类"
        className="grid shrink-0 grid-cols-2 gap-1 border-b border-border/60 bg-muted/20 p-2"
      >
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "pages"}
          data-knowledge-sidebar-tab="pages"
          onClick={() => onSelectTab("pages")}
          className={cn(
            "flex cursor-pointer items-center justify-center gap-1.5 rounded-md px-2 py-1.5 text-xs font-medium transition-colors",
            activeTab === "pages"
              ? "bg-background text-foreground shadow-xs"
              : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
          )}
        >
          <BookOpenIcon className="size-3.5 shrink-0" aria-hidden="true" />
          <span>知识页</span>
          {totalPageCount > 0 ? (
            <span className="text-3xs tabular-nums text-muted-foreground">{totalPageCount}</span>
          ) : null}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "rules"}
          data-knowledge-sidebar-tab="rules"
          onClick={() => onSelectTab("rules")}
          className={cn(
            "flex cursor-pointer items-center justify-center gap-1.5 rounded-md px-2 py-1.5 text-xs font-medium transition-colors",
            activeTab === "rules"
              ? "bg-background text-foreground shadow-xs"
              : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
          )}
        >
          <FileCode2Icon className="size-3.5 shrink-0" aria-hidden="true" />
          <span>规则文件</span>
          <span className="text-3xs tabular-nums text-muted-foreground">{totalRulesCount}</span>
        </button>
      </div>

      {activeTab === "pages" ? (
        <>
          <div className="shrink-0 space-y-2 border-b border-border/60 p-2.5">
            <div className="grid grid-cols-2 gap-1 rounded-md bg-muted/60 p-0.5">
              <button
                type="button"
                data-knowledge-search-mode="filter"
                aria-pressed={effectiveSearchMode === "filter"}
                onClick={() => setSearchMode("filter")}
                className={cn(
                  "flex cursor-pointer items-center justify-center gap-1 rounded px-2 py-1 text-2xs font-medium transition-colors",
                  effectiveSearchMode === "filter"
                    ? "bg-background text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                <SearchIcon className="size-3" aria-hidden="true" />
                <span>过滤目录</span>
              </button>
              <button
                type="button"
                data-knowledge-search-mode="semantic"
                aria-pressed={effectiveSearchMode === "semantic"}
                disabled={!canSemanticSearch}
                onClick={() => setSearchMode("semantic")}
                className={cn(
                  "flex cursor-pointer items-center justify-center gap-1 rounded px-2 py-1 text-2xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50",
                  effectiveSearchMode === "semantic"
                    ? "bg-background text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                <TargetIcon className="size-3" aria-hidden="true" />
                <span>测试命中</span>
              </button>
            </div>

            {effectiveSearchMode === "filter" ? (
              <div className="flex items-center gap-1.5">
                <div className="min-w-0 flex-1">
                  <Input
                    size="sm"
                    aria-label="搜索知识页"
                    data-knowledge-search-input="true"
                    value={searchQuery}
                    onChange={(event) => onSearchQueryChange(event.currentTarget.value)}
                    placeholder="按标题、目录、标签过滤…"
                  />
                </div>
                {searchQuery ? (
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost"
                    aria-label="清空搜索"
                    onClick={() => onSearchQueryChange("")}
                  >
                    <XIcon className="size-3.5" />
                  </Button>
                ) : null}
              </div>
            ) : (
              <form
                onSubmit={(event) => void handleSemanticSubmit(event)}
                className="flex items-center gap-1.5"
              >
                <div className="min-w-0 flex-1">
                  <Input
                    size="sm"
                    aria-label="测试命中查询"
                    data-knowledge-semantic-input="true"
                    value={semanticQuery}
                    onChange={(event) => {
                      const next = event.currentTarget.value;
                      setSemanticQuery(next);
                      if (!next.trim()) {
                        semanticAbortRef.current?.controller.abort();
                        semanticAbortRef.current = null;
                        setSemanticState({
                          bankId: activeBankId,
                          loading: false,
                          query: "",
                          hits: null,
                          error: null,
                        });
                      }
                    }}
                    placeholder="输入任务描述，模拟 Agent 命中…"
                  />
                </div>
                {semanticQuery ? (
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost"
                    aria-label="清空测试命中"
                    onClick={() => {
                      semanticAbortRef.current?.controller.abort();
                      semanticAbortRef.current = null;
                      setSemanticQuery("");
                      setSemanticState({
                        bankId: activeBankId,
                        loading: false,
                        query: "",
                        hits: null,
                        error: null,
                      });
                    }}
                  >
                    <XIcon className="size-3.5" />
                  </Button>
                ) : null}
                <Button
                  type="submit"
                  size="xs"
                  variant="secondary"
                  disabled={activeSemanticState.loading || !semanticQuery.trim()}
                  data-knowledge-semantic-submit="true"
                  className="shrink-0"
                >
                  {activeSemanticState.loading ? <Spinner size="xs" aria-hidden="true" /> : "测试"}
                </Button>
              </form>
            )}
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto p-2.5 scrollbar-gutter-both">
            {effectiveSearchMode === "semantic" ? (
              <section data-knowledge-semantic-results="true" className="space-y-2">
                <div className="flex items-center justify-between px-1.5">
                  <span className="text-xs font-semibold text-foreground">语义命中测试</span>
                  {activeSemanticState.hits ? (
                    <span className="text-2xs tabular-nums text-muted-foreground">
                      {activeSemanticState.hits.length} 条命中
                    </span>
                  ) : null}
                </div>

                {activeSemanticState.loading ? (
                  <div className="flex items-center gap-2 px-2 py-4 text-xs text-muted-foreground">
                    <Spinner size="xs" aria-hidden="true" />
                    <span>正在检索相关知识页…</span>
                  </div>
                ) : activeSemanticState.error ? (
                  <div
                    role="alert"
                    className="flex items-start gap-1.5 rounded-md border border-destructive/30 bg-destructive/10 p-2 text-xs text-destructive"
                  >
                    <AlertCircleIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                    <span>{activeSemanticState.error}</span>
                  </div>
                ) : activeSemanticState.hits === null ? (
                  <div className="rounded-md border border-border/60 bg-muted/20 p-3 text-xs leading-relaxed text-muted-foreground">
                    输入真实开发任务描述并点击「测试」，查看 Agent 实际会召回哪些知识页及排名得分。
                  </div>
                ) : activeSemanticState.hits.length === 0 ? (
                  <div className="rounded-md border border-border/60 bg-muted/20 p-3 text-center text-xs text-muted-foreground">
                    未命中相关知识页，可尝试调整描述或补充源查询。
                  </div>
                ) : (
                  <div className="space-y-1.5">
                    {activeSemanticState.hits.map((hit) => {
                      const isSelected = selectedPageId === hit.pageId;
                      return (
                        <button
                          key={hit.pageId}
                          type="button"
                          data-knowledge-semantic-hit={hit.pageId}
                          onClick={() => {
                            revealPageFolder(hit.pageId);
                            onSelectPage(hit.pageId);
                          }}
                          className={cn(
                            "flex w-full cursor-pointer flex-col gap-1 rounded-lg border p-2 text-left transition-colors",
                            isSelected
                              ? "border-primary/40 bg-accent text-accent-foreground"
                              : "border-border/60 bg-card/60 text-foreground hover:border-border hover:bg-muted/50",
                          )}
                        >
                          <div className="flex items-center justify-between gap-1.5">
                            <span className="flex min-w-0 items-center gap-1.5">
                              <span className="inline-flex shrink-0 items-center rounded bg-primary/10 px-1.5 py-0.5 font-mono text-3xs font-semibold tabular-nums text-primary">
                                #{hit.rank}
                              </span>
                              <span className="truncate text-xs font-medium">{hit.name}</span>
                            </span>
                            <Badge variant="secondary" size="sm">
                              <span className="tabular-nums">
                                {formatRelevanceScore(hit.score)}
                              </span>
                            </Badge>
                          </div>
                          <div className="flex items-center gap-1.5 text-3xs text-muted-foreground">
                            {hit.folderPath ? (
                              <span className="truncate">{hit.folderPath}</span>
                            ) : (
                              <span>根目录</span>
                            )}
                            {hit.isSystem ? (
                              <Badge variant="outline" size="sm">
                                {hit.systemKind === "initiative" ? "倡议" : "内置"}
                              </Badge>
                            ) : null}
                          </div>
                          {hit.snippet ? (
                            <p className="line-clamp-2 text-2xs leading-relaxed text-muted-foreground">
                              {hit.snippet}
                            </p>
                          ) : null}
                        </button>
                      );
                    })}
                  </div>
                )}
              </section>
            ) : (
              <section data-knowledge-group="pages" className="space-y-2">
                <div className="flex items-center justify-between gap-1 px-1.5">
                  <span className="text-xs font-semibold text-foreground">知识页</span>
                  {activeBankId && !knowledgeError ? (
                    <div className="flex shrink-0 items-center gap-0.5">
                      {hasFolders ? (
                        <Tooltip>
                          <TooltipTrigger
                            render={
                              <Button
                                type="button"
                                size="icon-xs"
                                variant="ghost"
                                aria-label={anyCollapsed ? "全部展开目录" : "全部收起目录"}
                                data-knowledge-expand-all-btn={anyCollapsed ? "true" : undefined}
                                data-knowledge-collapse-all-btn={!anyCollapsed ? "true" : undefined}
                                onClick={anyCollapsed ? handleExpandAll : handleCollapseAll}
                              >
                                {anyCollapsed ? (
                                  <ChevronsUpDownIcon className="size-3.5" aria-hidden="true" />
                                ) : (
                                  <ChevronsDownUpIcon className="size-3.5" aria-hidden="true" />
                                )}
                              </Button>
                            }
                          />
                          <TooltipPopup side="bottom">
                            {anyCollapsed ? "全部展开目录" : "全部收起目录"}
                          </TooltipPopup>
                        </Tooltip>
                      ) : null}
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        data-knowledge-new-folder-btn="true"
                        onClick={() => onOpenCreateFolder(null)}
                      >
                        <FolderPlusIcon className="size-3.5" aria-hidden="true" />
                        <span>目录</span>
                      </Button>
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        data-knowledge-new-page-btn="true"
                        onClick={() => onOpenCreatePage(null)}
                      >
                        <PlusIcon className="size-3.5" aria-hidden="true" />
                        <span>知识页</span>
                      </Button>
                    </div>
                  ) : null}
                </div>

                {pagesLoading ? (
                  <div className="flex items-center gap-2 px-2 py-2 text-xs text-muted-foreground">
                    <Spinner size="xs" aria-hidden="true" />
                    <span>正在读取…</span>
                  </div>
                ) : knowledgeError ? (
                  <div
                    data-knowledge-pages-error="true"
                    className="space-y-1.5 rounded-md border border-destructive/30 bg-destructive/10 p-2 text-xs text-destructive"
                  >
                    <div className="flex items-center gap-1.5">
                      <AlertCircleIcon className="size-3.5 shrink-0" aria-hidden="true" />
                      <span className="min-w-0 break-words">{knowledgeError}</span>
                    </div>
                    <Button type="button" size="xs" variant="outline" onClick={onRetryPages}>
                      重试
                    </Button>
                  </div>
                ) : !activeBankId ? (
                  <div
                    data-knowledge-unbound-notice="true"
                    className="rounded-md border border-border/70 bg-muted/30 p-2.5 text-xs text-muted-foreground"
                  >
                    当前未选择记忆库，可在顶部切换已有记忆库或先在项目设置中绑定。
                  </div>
                ) : pagesMatchCount === 0 ? (
                  <div className="space-y-1.5 px-2 py-2 text-xs text-muted-foreground">
                    <div>
                      {statusFilter !== "all"
                        ? "当前状态筛选下无匹配知识页"
                        : lowerQuery
                          ? "无匹配知识页"
                          : "暂无知识页"}
                    </div>
                    {statusFilter !== "all" ? (
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        onClick={onClearStatusFilter}
                      >
                        查看全部页面
                      </Button>
                    ) : null}
                  </div>
                ) : (
                  <div className="space-y-3">
                    {filteredTree.length > 0 ? (
                      <KnowledgeTreeBranch
                        nodes={filteredTree}
                        selectedPageId={selectedPageId}
                        collapsedFolders={collapsedFolders}
                        forceExpand={lowerQuery.length > 0 || statusFilter !== "all"}
                        refreshingFolderId={refreshingFolderId}
                        onToggleFolder={toggleFolder}
                        onSelectPage={onSelectPage}
                        onOpenCreatePageInFolder={(folderId) => onOpenCreatePage(folderId)}
                        onOpenCreateSubfolder={(folderId) => onOpenCreateFolder(folderId)}
                        onRefreshFolder={onRefreshFolder}
                        onEditFolder={onEditFolder}
                        onDeleteFolder={onDeleteFolder}
                      />
                    ) : null}

                    {filteredSystemPages.length > 0 ? (
                      <div data-knowledge-system-pages="true" className="space-y-1">
                        <div className="flex items-center justify-between px-2 text-2xs font-medium text-muted-foreground">
                          <span>内置与倡议页</span>
                          <span className="tabular-nums">{filteredSystemPages.length}</span>
                        </div>
                        <div className="space-y-0.5">
                          {filteredSystemPages.map((item) => {
                            const isSelected = selectedPageId === item.id;
                            const sysDotClass =
                              item.lastRefreshFailedAt !== null
                                ? "bg-destructive"
                                : item.isStale
                                  ? "bg-warning"
                                  : null;
                            return (
                              <button
                                key={item.id}
                                type="button"
                                data-knowledge-page-item={item.id}
                                data-knowledge-system-item="true"
                                onClick={() => onSelectPage(item.id)}
                                className={cn(
                                  "flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors",
                                  isSelected
                                    ? "bg-accent font-medium text-accent-foreground"
                                    : "text-foreground hover:bg-muted/60",
                                )}
                              >
                                <span className="flex min-w-0 items-center gap-1.5">
                                  <BookMarkedIcon
                                    className="size-3.5 shrink-0 text-muted-foreground"
                                    aria-hidden="true"
                                  />
                                  <span className="truncate">{item.name}</span>
                                </span>
                                <span className="flex shrink-0 items-center gap-1.5">
                                  {sysDotClass ? (
                                    <span
                                      aria-label={
                                        item.lastRefreshFailedAt !== null
                                          ? "上次刷新失败"
                                          : "已有新记忆待刷新"
                                      }
                                      className={cn("size-2 rounded-full", sysDotClass)}
                                    />
                                  ) : null}
                                  <Badge variant="outline" size="sm">
                                    {item.kind === "initiative" ? "倡议" : "内置"}
                                  </Badge>
                                </span>
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    ) : null}
                  </div>
                )}
              </section>
            )}
          </div>
        </>
      ) : (
        <>
          <div className="shrink-0 border-b border-border/60 p-2.5">
            <div className="flex items-center gap-1.5">
              <div className="min-w-0 flex-1">
                <Input
                  size="sm"
                  aria-label="搜索规则文件"
                  data-knowledge-rules-search-input="true"
                  value={ruleSearchQuery}
                  onChange={(event) => setRuleSearchQuery(event.currentTarget.value)}
                  placeholder="按项目名或路径过滤…"
                />
              </div>
              {ruleSearchQuery ? (
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  aria-label="清空规则搜索"
                  onClick={() => setRuleSearchQuery("")}
                >
                  <XIcon className="size-3.5" />
                </Button>
              ) : null}
            </div>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto p-2.5 scrollbar-gutter-both">
            <section data-knowledge-group="rules" className="space-y-1.5">
              {rulesMatchCount === 0 ? (
                <div className="px-2 py-6 text-center text-xs text-muted-foreground">
                  无匹配项目目录
                </div>
              ) : (
                <div className="space-y-0.5">
                  {filteredPrimaryRules.map((target) => (
                    <RuleTargetRow
                      key={target.id}
                      target={target}
                      selected={selectedRuleTargetId === target.id}
                      onSelect={onSelectRuleTarget}
                    />
                  ))}

                  {filteredOtherRules.length > 0 ? (
                    <div className="pt-1.5">
                      <button
                        type="button"
                        data-project-rules-other-toggle="true"
                        aria-expanded={otherExpanded}
                        onClick={() => setOtherProjectsToggle(!otherExpanded)}
                        className="flex w-full cursor-pointer items-center justify-between gap-1.5 rounded-md px-2 py-1 text-2xs font-medium text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
                      >
                        <span className="flex items-center gap-1">
                          {otherExpanded ? (
                            <ChevronDownIcon className="size-3" aria-hidden="true" />
                          ) : (
                            <ChevronRightIcon className="size-3" aria-hidden="true" />
                          )}
                          <span>其他项目</span>
                        </span>
                        <span className="tabular-nums">{filteredOtherRules.length}</span>
                      </button>

                      {otherExpanded ? (
                        <div className="mt-0.5 space-y-0.5">
                          {filteredOtherRules.map((target) => (
                            <RuleTargetRow
                              key={target.id}
                              target={target}
                              selected={selectedRuleTargetId === target.id}
                              onSelect={onSelectRuleTarget}
                            />
                          ))}
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              )}
            </section>
          </div>
        </>
      )}
    </div>
  );
}
