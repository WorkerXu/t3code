/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom workbench unified knowledge sidebar */
import {
  AlertCircleIcon,
  BookMarkedIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  FileTextIcon,
  FolderGit2Icon,
  FolderIcon,
  FolderOpenIcon,
  FolderPlusIcon,
  FolderRootIcon,
  GlobeIcon,
  PencilIcon,
  PlusIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { useState } from "react";

import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Spinner } from "../../components/ui/spinner";
import { cn } from "../../lib/utils";
import type { InstructionScopeTarget } from "../instruction-files/scopeTargets";
import type {
  KnowledgeCustomPageSummary,
  KnowledgeFolderNode,
  KnowledgeSystemPageSummary,
  KnowledgeTreeNode,
} from "./api";

function matchesCustomPage(
  page: KnowledgeCustomPageSummary,
  lowerQuery: string,
  remoteHitIds: ReadonlySet<string>,
): boolean {
  if (!lowerQuery) return true;
  if (remoteHitIds.has(page.id)) return true;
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
  remoteHitIds: ReadonlySet<string>,
): boolean {
  if (!lowerQuery) return true;
  if (remoteHitIds.has(page.id)) return true;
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
  remoteHitIds: ReadonlySet<string>,
): readonly KnowledgeTreeNode[] {
  if (!lowerQuery) return nodes;
  const result: KnowledgeTreeNode[] = [];
  for (const node of nodes) {
    if (node.kind === "page") {
      if (matchesCustomPage(node, lowerQuery, remoteHitIds)) {
        result.push(node);
      }
      continue;
    }
    const folderMatched =
      node.name.toLowerCase().includes(lowerQuery) ||
      node.folderPath.toLowerCase().includes(lowerQuery) ||
      node.consultScenario.toLowerCase().includes(lowerQuery);
    const matchedChildren = filterTreeNodes(node.children, lowerQuery, remoteHitIds);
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

function subtreeContainsPage(node: KnowledgeFolderNode, pageId: string | null): boolean {
  if (!pageId) return false;
  for (const child of node.children) {
    if (child.kind === "page" && child.id === pageId) return true;
    if (child.kind === "folder" && subtreeContainsPage(child, pageId)) return true;
  }
  return false;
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
    <button
      type="button"
      data-project-rules-target={target.id}
      onClick={() => onSelect(target.id)}
      className={cn(
        "flex w-full cursor-pointer flex-col gap-0.5 rounded-md px-2 py-1.5 text-left transition-colors",
        selected ? "bg-accent text-accent-foreground" : "text-foreground hover:bg-muted/60",
      )}
    >
      <div className="flex items-center justify-between gap-2">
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
          <Badge variant="secondary" size="sm">
            {target.badge}
          </Badge>
        ) : null}
      </div>
      <span className="truncate font-mono text-2xs text-muted-foreground">{target.pathHint}</span>
    </button>
  );
}

function KnowledgeTreeBranch({
  nodes,
  selectedPageId,
  collapsedFolders,
  forceExpand,
  onToggleFolder,
  onSelectPage,
  onEditFolder,
  onDeleteFolder,
}: {
  readonly nodes: readonly KnowledgeTreeNode[];
  readonly selectedPageId: string | null;
  readonly collapsedFolders: Readonly<Record<string, boolean>>;
  readonly forceExpand: boolean;
  readonly onToggleFolder: (folderId: string) => void;
  readonly onSelectPage: (pageId: string) => void;
  readonly onEditFolder: (folder: KnowledgeFolderNode) => void;
  readonly onDeleteFolder: (folder: KnowledgeFolderNode) => void;
}) {
  return (
    <div className="space-y-0.5">
      {nodes.map((node) => {
        if (node.kind === "folder") {
          const containsSelected = subtreeContainsPage(node, selectedPageId);
          const isCollapsed =
            !forceExpand && !containsSelected && Boolean(collapsedFolders[node.id]);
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
                  {isCollapsed ? (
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
                </button>
                <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100">
                  <button
                    type="button"
                    aria-label={`编辑目录 ${node.name}`}
                    data-knowledge-edit-folder={node.id}
                    onClick={() => onEditFolder(node)}
                    className="inline-flex size-5 cursor-pointer items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
                  >
                    <PencilIcon className="size-3" />
                  </button>
                  <button
                    type="button"
                    aria-label={`删除目录 ${node.name}`}
                    data-knowledge-delete-folder={node.id}
                    onClick={() => onDeleteFolder(node)}
                    className="inline-flex size-5 cursor-pointer items-center justify-center rounded text-muted-foreground hover:bg-destructive/15 hover:text-destructive"
                  >
                    <Trash2Icon className="size-3" />
                  </button>
                </div>
              </div>
              {!isCollapsed && node.children.length > 0 ? (
                <div className="ml-3 border-l border-border/50 pl-1.5">
                  <KnowledgeTreeBranch
                    nodes={node.children}
                    selectedPageId={selectedPageId}
                    collapsedFolders={collapsedFolders}
                    forceExpand={forceExpand}
                    onToggleFolder={onToggleFolder}
                    onSelectPage={onSelectPage}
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
          node.lastRefreshFailedAt !== null || node.capacityLevel === "critical"
            ? "bg-destructive"
            : node.isStale || node.capacityLevel === "warning"
              ? "bg-warning"
              : null;
        const statusDotTitle =
          node.lastRefreshFailedAt !== null
            ? "上次刷新失败"
            : node.capacityLevel === "critical"
              ? "容量接近上限"
              : node.capacityLevel === "warning"
                ? "容量偏高"
                : node.isStale
                  ? "已有新记忆待刷新"
                  : undefined;

        return (
          <button
            key={node.id}
            type="button"
            data-knowledge-page-item={node.id}
            onClick={() => onSelectPage(node.id)}
            className={cn(
              "flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors",
              isSelected
                ? "bg-accent font-medium text-accent-foreground"
                : "text-foreground hover:bg-muted/60",
            )}
          >
            <span className="flex min-w-0 items-center gap-1.5">
              <FileTextIcon
                className="size-3.5 shrink-0 text-muted-foreground"
                aria-hidden="true"
              />
              <span className="truncate">{node.name}</span>
            </span>
            {statusDotClass ? (
              <span
                aria-label={statusDotTitle}
                data-knowledge-page-dot={node.id}
                className={cn("size-2 shrink-0 rounded-full", statusDotClass)}
              />
            ) : null}
          </button>
        );
      })}
    </div>
  );
}

interface KnowledgeSidebarProps {
  readonly searchQuery: string;
  readonly onSearchQueryChange: (next: string) => void;
  readonly remoteHitIds: ReadonlySet<string>;
  readonly activeBankId: string | null;
  readonly banksError: string | null;
  readonly pagesLoading: boolean;
  readonly pagesError: string | null;
  readonly tree: readonly KnowledgeTreeNode[];
  readonly systemPages: readonly KnowledgeSystemPageSummary[];
  readonly onRetryPages: () => void;
  readonly onOpenCreateFolder: () => void;
  readonly onOpenCreatePage: () => void;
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
  searchQuery,
  onSearchQueryChange,
  remoteHitIds,
  activeBankId,
  banksError,
  pagesLoading,
  pagesError,
  tree,
  systemPages,
  onRetryPages,
  onOpenCreateFolder,
  onOpenCreatePage,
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
  const [collapsedFolders, setCollapsedFolders] = useState<Readonly<Record<string, boolean>>>({});
  const [otherProjectsToggle, setOtherProjectsToggle] = useState<boolean | null>(null);

  const lowerQuery = searchQuery.trim().toLowerCase();
  const filteredTree = filterTreeNodes(tree, lowerQuery, remoteHitIds);
  const filteredSystemPages = systemPages.filter((item) =>
    matchesSystemPage(item, lowerQuery, remoteHitIds),
  );
  const filteredPrimaryRules = primaryRuleTargets.filter((target) =>
    matchesRuleTarget(target, lowerQuery),
  );
  const filteredOtherRules = otherRuleTargets.filter((target) =>
    matchesRuleTarget(target, lowerQuery),
  );

  const hasSelectedOtherRule =
    selectedRuleTargetId !== null &&
    otherRuleTargets.some((target) => target.id === selectedRuleTargetId);
  const defaultOtherExpanded = !hasConversationContext && otherRuleTargets.length <= 2;
  const otherExpanded =
    lowerQuery.length > 0 || hasSelectedOtherRule || (otherProjectsToggle ?? defaultOtherExpanded);

  const pagesMatchCount = countTreeNodes(filteredTree) + filteredSystemPages.length;
  const rulesMatchCount = filteredPrimaryRules.length + filteredOtherRules.length;
  const noMatchesAtAll =
    lowerQuery.length > 0 &&
    pagesMatchCount === 0 &&
    rulesMatchCount === 0 &&
    activeBankId !== null;

  const knowledgeError = pagesError ?? banksError;

  const toggleFolder = (folderId: string) => {
    setCollapsedFolders((prev) => ({
      ...prev,
      [folderId]: !prev[folderId],
    }));
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="shrink-0 border-b border-border/60 p-2.5">
        <div className="flex items-center gap-1.5">
          <div className="min-w-0 flex-1">
            <Input
              size="sm"
              aria-label="搜索知识页或规则文件"
              data-knowledge-search-input="true"
              value={searchQuery}
              onChange={(event) => onSearchQueryChange(event.currentTarget.value)}
              placeholder="搜索知识页、目录、项目…"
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
      </div>

      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-2.5 scrollbar-gutter-both">
        {noMatchesAtAll ? (
          <div
            data-knowledge-search-empty="true"
            className="px-2 py-8 text-center text-xs text-muted-foreground"
          >
            没有匹配的知识页或规则文件
          </div>
        ) : (
          <>
            <section data-knowledge-group="pages" className="space-y-2">
              <div className="flex items-center justify-between gap-1 px-1.5">
                <span className="text-xs font-semibold text-foreground">知识页</span>
                {activeBankId && !knowledgeError ? (
                  <div className="flex items-center gap-0.5">
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      data-knowledge-new-folder-btn="true"
                      onClick={onOpenCreateFolder}
                    >
                      <FolderPlusIcon className="size-3.5" aria-hidden="true" />
                      <span>目录</span>
                    </Button>
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      data-knowledge-new-page-btn="true"
                      onClick={onOpenCreatePage}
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
                <div className="px-2 py-2 text-xs text-muted-foreground">
                  {lowerQuery ? "无匹配知识页" : "暂无知识页"}
                </div>
              ) : (
                <div className="space-y-3">
                  {filteredTree.length > 0 ? (
                    <KnowledgeTreeBranch
                      nodes={filteredTree}
                      selectedPageId={selectedPageId}
                      collapsedFolders={collapsedFolders}
                      forceExpand={lowerQuery.length > 0}
                      onToggleFolder={toggleFolder}
                      onSelectPage={onSelectPage}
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
                              <Badge variant="outline" size="sm">
                                {item.kind === "initiative" ? "倡议" : "内置"}
                              </Badge>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  ) : null}
                </div>
              )}
            </section>

            <section
              data-knowledge-group="rules"
              className="space-y-2 border-t border-border/60 pt-3"
            >
              <div className="flex items-center justify-between gap-2 px-1.5">
                <span className="text-xs font-semibold text-foreground">规则文件</span>
                <span className="text-2xs tabular-nums text-muted-foreground">
                  {rulesMatchCount}
                </span>
              </div>

              {rulesMatchCount === 0 ? (
                <div className="px-2 py-2 text-xs text-muted-foreground">无匹配项目目录</div>
              ) : (
                <div className="space-y-1">
                  {filteredPrimaryRules.map((target) => (
                    <RuleTargetRow
                      key={target.id}
                      target={target}
                      selected={selectedRuleTargetId === target.id}
                      onSelect={onSelectRuleTarget}
                    />
                  ))}

                  {filteredOtherRules.length > 0 ? (
                    <div className="pt-1">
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
                        <div className="mt-1 space-y-1">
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
          </>
        )}
      </div>
    </div>
  );
}
