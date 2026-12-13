/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom workbench unified agent-docs sidebar */
import {
  AlertCircleIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  FileCodeIcon,
  FileTextIcon,
  FolderGit2Icon,
  FolderRootIcon,
  GlobeIcon,
  PlusIcon,
  RefreshCwIcon,
  XIcon,
} from "lucide-react";
import { useState } from "react";

import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Spinner } from "../../components/ui/spinner";
import { cn } from "../../lib/utils";
import {
  formatPathForDisplay,
  type InstructionScopeTarget,
} from "../instruction-files/scopeTargets";
import type { AgentDocFileSummary, AgentDocsOverviewResponse } from "./api";

const AGENTS_BUDGET_BYTES = 3072;

function formatAgentsBudget(bytes: number): string {
  return `${(bytes / 1024).toFixed(1)} / 3.0 KB`;
}

function basenameOf(relPath: string): string {
  const slash = relPath.lastIndexOf("/");
  return slash >= 0 ? relPath.slice(slash + 1) : relPath;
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

interface AgentDocsSidebarProps {
  readonly searchQuery: string;
  readonly onSearchQueryChange: (next: string) => void;
  readonly overviewLoading: boolean;
  readonly overviewError: string | null;
  readonly overview: AgentDocsOverviewResponse | null;
  readonly onRetryOverview: () => void;
  readonly onOpenCreateDoc: () => void;
  readonly selectedDocPath: string | null;
  readonly onSelectDoc: (path: string) => void;
  readonly primaryRuleTargets: readonly InstructionScopeTarget[];
  readonly otherRuleTargets: readonly InstructionScopeTarget[];
  readonly selectedRuleTargetId: string | null;
  readonly onSelectRuleTarget: (targetId: string) => void;
  readonly hasConversationContext: boolean;
}

export function AgentDocsSidebar({
  searchQuery,
  onSearchQueryChange,
  overviewLoading,
  overviewError,
  overview,
  onRetryOverview,
  onOpenCreateDoc,
  selectedDocPath,
  onSelectDoc,
  primaryRuleTargets,
  otherRuleTargets,
  selectedRuleTargetId,
  onSelectRuleTarget,
  hasConversationContext,
}: AgentDocsSidebarProps) {
  const [otherProjectsToggle, setOtherProjectsToggle] = useState<boolean | null>(null);

  const lowerQuery = searchQuery.trim().toLowerCase();
  const files = overview?.files ?? [];
  const agentsFile = files.find((item) => item.path === "AGENTS.md") ?? null;
  const indexFile = files.find((item) => item.path === "INDEX.md") ?? null;

  const showAgentsFile =
    agentsFile !== null &&
    (!lowerQuery ||
      "agents.md".includes(lowerQuery) ||
      "入口".includes(lowerQuery) ||
      (agentsFile.title ?? "").toLowerCase().includes(lowerQuery));
  const showIndexFile =
    indexFile !== null &&
    (!lowerQuery || "index.md".includes(lowerQuery) || "索引".includes(lowerQuery));

  const docFiles = files.filter((item) => {
    if (!item.path.startsWith("docs/")) return false;
    if (!lowerQuery) return true;
    return (
      item.path.toLowerCase().includes(lowerQuery) ||
      (item.title ?? "").toLowerCase().includes(lowerQuery) ||
      (item.description ?? "").toLowerCase().includes(lowerQuery) ||
      (item.scope ?? "").toLowerCase().includes(lowerQuery) ||
      item.triggers.some((trigger) => trigger.toLowerCase().includes(lowerQuery))
    );
  });

  const groupedDocs = new Map<string, AgentDocFileSummary[]>();
  for (const item of docFiles) {
    const scopeKey = item.scope?.trim() || "通用";
    const list = groupedDocs.get(scopeKey) ?? [];
    list.push(item);
    groupedDocs.set(scopeKey, list);
  }
  const sortedScopes = [...groupedDocs.keys()].toSorted((a, b) => {
    if (a === "通用") return 1;
    if (b === "通用") return -1;
    return a.localeCompare(b);
  });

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

  const unifiedMatchCount = (showAgentsFile ? 1 : 0) + (showIndexFile ? 1 : 0) + docFiles.length;
  const rulesMatchCount = filteredPrimaryRules.length + filteredOtherRules.length;
  const noMatchesAtAll = lowerQuery.length > 0 && unifiedMatchCount === 0 && rulesMatchCount === 0;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="shrink-0 border-b border-border/60 p-2.5">
        <div className="flex items-center gap-1.5">
          <div className="min-w-0 flex-1">
            <Input
              size="sm"
              aria-label="搜索文档或规则目录"
              data-agent-docs-search-input="true"
              value={searchQuery}
              onChange={(event) => onSearchQueryChange(event.currentTarget.value)}
              placeholder="搜索文档、路径、项目…"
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
            data-agent-docs-search-empty="true"
            className="px-2 py-8 text-center text-xs text-muted-foreground"
          >
            没有匹配的文档或规则目录
          </div>
        ) : (
          <>
            <section data-agent-docs-group="unified" className="space-y-2">
              <div className="flex items-center justify-between gap-2 px-1.5">
                <span className="text-xs font-semibold text-foreground">统一文档库</span>
                {overview?.exists ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    data-agent-docs-new-btn="true"
                    onClick={onOpenCreateDoc}
                  >
                    <PlusIcon className="size-3.5" aria-hidden="true" />
                    <span>新建</span>
                  </Button>
                ) : null}
              </div>

              {overviewLoading ? (
                <div className="flex items-center gap-2 px-2 py-2 text-xs text-muted-foreground">
                  <Spinner size="xs" aria-hidden="true" />
                  <span>正在读取…</span>
                </div>
              ) : overviewError ? (
                <div className="space-y-1.5 rounded-md border border-destructive/30 bg-destructive/10 p-2 text-xs text-destructive">
                  <div className="flex items-center gap-1.5">
                    <AlertCircleIcon className="size-3.5 shrink-0" aria-hidden="true" />
                    <span className="min-w-0 break-words">{overviewError}</span>
                  </div>
                  <Button type="button" size="xs" variant="outline" onClick={onRetryOverview}>
                    重试
                  </Button>
                </div>
              ) : !overview || !overview.exists ? (
                <div className="space-y-1.5 rounded-md border border-border/70 bg-muted/30 p-2.5 text-xs">
                  <div className="font-medium text-foreground">尚未初始化</div>
                  <div className="truncate font-mono text-2xs text-muted-foreground">
                    {formatPathForDisplay(overview?.defaultRepoDir ?? "~/agent/agent-docs")}
                  </div>
                  <Button type="button" size="xs" variant="outline" onClick={onRetryOverview}>
                    <RefreshCwIcon className="size-3" aria-hidden="true" />
                    <span>重新检测</span>
                  </Button>
                </div>
              ) : unifiedMatchCount === 0 ? (
                <div className="px-2 py-2 text-xs text-muted-foreground">无匹配文档</div>
              ) : (
                <div className="space-y-2.5">
                  {showAgentsFile || showIndexFile ? (
                    <div className="space-y-1">
                      {showAgentsFile && agentsFile ? (
                        <button
                          type="button"
                          data-agent-doc-item="AGENTS.md"
                          onClick={() => onSelectDoc("AGENTS.md")}
                          className={cn(
                            "flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors",
                            selectedDocPath === "AGENTS.md"
                              ? "bg-accent font-medium text-accent-foreground"
                              : "text-foreground hover:bg-muted/60",
                          )}
                        >
                          <span className="flex min-w-0 items-center gap-1.5">
                            <FileCodeIcon
                              className="size-3.5 shrink-0 text-muted-foreground"
                              aria-hidden="true"
                            />
                            <span className="truncate font-mono">AGENTS.md</span>
                          </span>
                          <Badge
                            variant={
                              agentsFile.sizeBytes > AGENTS_BUDGET_BYTES
                                ? "error"
                                : agentsFile.sizeBytes > 2700
                                  ? "warning"
                                  : "secondary"
                            }
                            size="sm"
                          >
                            {formatAgentsBudget(agentsFile.sizeBytes)}
                          </Badge>
                        </button>
                      ) : null}

                      {showIndexFile && indexFile ? (
                        <button
                          type="button"
                          data-agent-doc-item="INDEX.md"
                          onClick={() => onSelectDoc("INDEX.md")}
                          className={cn(
                            "flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors",
                            selectedDocPath === "INDEX.md"
                              ? "bg-accent font-medium text-accent-foreground"
                              : "text-foreground hover:bg-muted/60",
                          )}
                        >
                          <span className="flex min-w-0 items-center gap-1.5">
                            <FileTextIcon
                              className="size-3.5 shrink-0 text-muted-foreground"
                              aria-hidden="true"
                            />
                            <span className="truncate font-mono">INDEX.md</span>
                          </span>
                          <Badge variant="outline" size="sm">
                            只读
                          </Badge>
                        </button>
                      ) : null}
                    </div>
                  ) : null}

                  {sortedScopes.map((scopeKey) => {
                    const items = groupedDocs.get(scopeKey) ?? [];
                    return (
                      <div key={scopeKey} className="space-y-1">
                        <div className="flex items-center justify-between px-2 text-2xs font-medium text-muted-foreground">
                          <span className="truncate">{scopeKey}</span>
                          <span className="tabular-nums">{items.length}</span>
                        </div>
                        {items.map((item) => (
                          <button
                            key={item.path}
                            type="button"
                            data-agent-doc-item={item.path}
                            onClick={() => onSelectDoc(item.path)}
                            className={cn(
                              "flex w-full cursor-pointer flex-col gap-0.5 rounded-md px-2 py-1.5 text-left transition-colors",
                              selectedDocPath === item.path
                                ? "bg-accent text-accent-foreground"
                                : "text-foreground hover:bg-muted/60",
                            )}
                          >
                            <span className="truncate text-xs font-medium">
                              {item.title || basenameOf(item.path)}
                            </span>
                            <span className="truncate font-mono text-2xs text-muted-foreground">
                              {item.path}
                            </span>
                          </button>
                        ))}
                      </div>
                    );
                  })}
                </div>
              )}
            </section>

            <section
              data-agent-docs-group="rules"
              className="space-y-2 border-t border-border/60 pt-3"
            >
              <div className="flex items-center justify-between gap-2 px-1.5">
                <span className="text-xs font-semibold text-foreground">项目规则文件</span>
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
