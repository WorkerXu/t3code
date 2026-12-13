/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom workbench unified agent-docs tab */
import {
  AlertCircleIcon,
  CheckCircle2Icon,
  EyeIcon,
  FileCodeIcon,
  FileTextIcon,
  FolderGit2Icon,
  GitBranchIcon,
  LanguagesIcon,
  PanelLeftIcon,
  PencilIcon,
  PlusIcon,
  RefreshCwIcon,
  SaveIcon,
  SearchIcon,
  ShieldCheckIcon,
  StethoscopeIcon,
  Trash2Icon,
  TriangleAlertIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useState } from "react";

import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Spinner } from "../../components/ui/spinner";
import { stackedThreadToast, toastManager } from "../../components/ui/toast";
import { cn } from "../../lib/utils";
import { formatPathForDisplay } from "../instruction-files/scopeTargets";
import { SkillMarkdownView } from "../skill-search/SkillMarkdownView";
import { WorkbenchApiError } from "../workbench/api";
import { CreateDocDialog, DoctorDialog, GitStatusDialog } from "./AgentDocsDialogs";
import {
  deleteAgentDocFile,
  fetchAgentDocFile,
  fetchAgentDocsOverview,
  isAgentDocsAbortError,
  runAgentDocsCheck,
  translateAgentDoc,
  writeAgentDocFile,
  type AgentDocFileDetail,
  type AgentDocFileSummary,
  type AgentDocsCheckResult,
  type AgentDocsOverviewResponse,
} from "./api";

const AGENTS_BUDGET_BYTES = 3072;

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function formatAgentsBudget(bytes: number): string {
  return `${(bytes / 1024).toFixed(1)} / 3.0 KB`;
}

function basenameOf(relPath: string): string {
  const slash = relPath.lastIndexOf("/");
  return slash >= 0 ? relPath.slice(slash + 1) : relPath;
}

interface OverviewLoadState {
  readonly key: string;
  readonly repoKey: string;
  readonly overview: AgentDocsOverviewResponse | null;
  readonly error: string | null;
}

interface FileLoadState {
  readonly key: string;
  readonly file: AgentDocFileDetail | null;
  readonly error: string | null;
}

interface TranslateState {
  readonly key: string;
  readonly show: boolean;
  readonly loading: boolean;
  readonly translated: string | null;
  readonly error: string | null;
}

type PendingAction =
  | { readonly kind: "select_file"; readonly path: string }
  | { readonly kind: "switch_repo"; readonly useWorktree: boolean };

export function UnifiedDocsTab({
  environmentId,
  worktreeAgentDocsDir,
  onDirtyChange,
}: {
  readonly environmentId: string;
  readonly worktreeAgentDocsDir: string | null;
  readonly onDirtyChange: (dirty: boolean) => void;
}) {
  const [useWorktree, setUseWorktree] = useState(Boolean(worktreeAgentDocsDir));
  const [reloadNonce, setReloadNonce] = useState(0);
  const [overviewState, setOverviewState] = useState<OverviewLoadState | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [fileReloadNonce, setFileReloadNonce] = useState(0);
  const [fileState, setFileState] = useState<FileLoadState | null>(null);

  const [draftState, setDraftState] = useState<{
    readonly key: string;
    readonly value: string;
  } | null>(null);
  const [viewMode, setViewMode] = useState<"preview" | "edit">("edit");
  const [translateState, setTranslateState] = useState<TranslateState | null>(null);

  const [saving, setSaving] = useState(false);
  const [conflictActive, setConflictActive] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [checking, setChecking] = useState(false);
  const [checkResult, setCheckResult] = useState<AgentDocsCheckResult | null>(null);

  const [narrowSidebarOpen, setNarrowSidebarOpen] = useState(false);
  const [createDialogOpen, setCreateDialogOpen] = useState(false);
  const [doctorDialogOpen, setDoctorDialogOpen] = useState(false);
  const [gitDialogOpen, setGitDialogOpen] = useState(false);
  const [pendingAction, setPendingAction] = useState<PendingAction | null>(null);

  const activeRepoDir = useWorktree && worktreeAgentDocsDir ? worktreeAgentDocsDir : null;
  const repoKey = `${environmentId}\0${activeRepoDir ?? ""}`;
  const overviewKey = `${repoKey}\0${String(reloadNonce)}`;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches unified agent-docs repository overview when active repo or refresh changes
  useEffect(() => {
    const controller = new AbortController();
    void fetchAgentDocsOverview(environmentId, activeRepoDir, controller.signal)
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
  }, [environmentId, activeRepoDir, overviewKey, repoKey]);

  const sameRepoState = overviewState?.repoKey === repoKey ? overviewState : null;
  const overviewError = overviewState?.key === overviewKey ? overviewState.error : null;
  const overview = sameRepoState?.overview ?? null;
  const overviewLoading = sameRepoState === null || (overview === null && overviewError === null);
  const files = overview?.files ?? [];

  const effectivePath =
    selectedPath !== null && files.some((item) => item.path === selectedPath)
      ? selectedPath
      : (files[0]?.path ?? null);

  const fileRequestKey =
    overview?.exists && effectivePath
      ? `${environmentId}\0${activeRepoDir ?? ""}\0${effectivePath}\0${String(fileReloadNonce)}`
      : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads the selected Markdown document from the active agent-docs repository
  useEffect(() => {
    if (!fileRequestKey || !effectivePath) return;
    const controller = new AbortController();
    void fetchAgentDocFile(
      {
        environmentId,
        path: effectivePath,
        repoDir: activeRepoDir,
      },
      controller.signal,
    )
      .then((file) => {
        if (controller.signal.aborted) return;
        setFileState({ key: fileRequestKey, file, error: null });
        setConflictActive(false);
        setConfirmDelete(false);
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted || isAgentDocsAbortError(error)) return;
        setFileState({
          key: fileRequestKey,
          file: null,
          error: error instanceof WorkbenchApiError ? error.message : "读取文档内容失败。",
        });
      });
    return () => {
      controller.abort();
    };
  }, [environmentId, activeRepoDir, effectivePath, fileRequestKey]);

  const fileLoading =
    fileRequestKey !== null && (fileState === null || fileState.key !== fileRequestKey);
  const fileError =
    fileRequestKey !== null && fileState?.key === fileRequestKey ? fileState.error : null;
  const activeFile =
    fileRequestKey !== null && fileState?.key === fileRequestKey ? fileState.file : null;

  const draftContent =
    activeFile === null
      ? ""
      : draftState !== null && draftState.key === fileRequestKey
        ? draftState.value
        : activeFile.content;
  const isDirty =
    activeFile !== null && !activeFile.readOnly && draftContent !== activeFile.content;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- notifies parent page of unsaved draft status so tab switches can guard against accidental loss
  useEffect(() => {
    onDirtyChange(isDirty);
    return () => {
      onDirtyChange(false);
    };
  }, [isDirty, onDirtyChange]);

  const currentTranslateKey =
    fileRequestKey !== null ? `${fileRequestKey}\0${String(draftContent.length)}` : "";
  const isTranslationVisible =
    translateState !== null && translateState.key === currentTranslateKey && translateState.show;

  const executeAction = (action: PendingAction) => {
    setPendingAction(null);
    setDraftState(null);
    setTranslateState(null);
    setConflictActive(false);
    setConfirmDelete(false);
    if (action.kind === "select_file") {
      setSelectedPath(action.path);
      setNarrowSidebarOpen(false);
      return;
    }
    setUseWorktree(action.useWorktree);
    setCheckResult(null);
  };

  const requestAction = (action: PendingAction) => {
    if (isDirty) {
      setPendingAction(action);
      return;
    }
    executeAction(action);
  };

  const handleSave = async (force = false) => {
    if (!activeFile || activeFile.readOnly || saving) return;
    setSaving(true);
    setConflictActive(false);
    try {
      const response = await writeAgentDocFile({
        environmentId,
        path: activeFile.path,
        content: draftContent,
        repoDir: activeRepoDir,
        expectedMtimeMs: activeFile.mtimeMs,
        force,
      });
      setSaving(false);
      if (fileRequestKey) {
        setFileState({ key: fileRequestKey, file: response.file, error: null });
        setDraftState(null);
      }
      if (response.checkResult) {
        setCheckResult(response.checkResult);
      }
      setReloadNonce((n) => n + 1);
      toastManager.add(
        stackedThreadToast({
          type: response.checkResult && !response.checkResult.ok ? "warning" : "success",
          title: "文档已保存",
          description:
            response.checkResult && !response.checkResult.ok
              ? `硬校验发现 ${String(response.checkResult.errors.length)} 项错误`
              : response.checkResult?.indexUpdated
                ? "INDEX.md 已自动更新"
                : undefined,
        }),
      );
    } catch (error: unknown) {
      setSaving(false);
      if (error instanceof WorkbenchApiError && error.status === 409) {
        setConflictActive(true);
        return;
      }
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "保存失败",
          description: error instanceof Error ? error.message : "请稍后重试。",
        }),
      );
    }
  };

  const handleDelete = async () => {
    if (!activeFile || deleting || !activeFile.path.startsWith("docs/")) return;
    setDeleting(true);
    try {
      const response = await deleteAgentDocFile({
        environmentId,
        path: activeFile.path,
        repoDir: activeRepoDir,
      });
      setDeleting(false);
      setConfirmDelete(false);
      setDraftState(null);
      setTranslateState(null);
      if (response.checkResult) {
        setCheckResult(response.checkResult);
      }
      setSelectedPath(null);
      setReloadNonce((n) => n + 1);
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: "文档已删除",
          description: activeFile.path,
        }),
      );
    } catch (error: unknown) {
      setDeleting(false);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "删除失败",
          description: error instanceof Error ? error.message : "请稍后重试。",
        }),
      );
    }
  };

  const handleRunCheck = async (write = true) => {
    if (checking) return;
    setChecking(true);
    try {
      const result = await runAgentDocsCheck({
        environmentId,
        repoDir: activeRepoDir,
        write,
      });
      setChecking(false);
      setCheckResult(result);
      if (result.indexUpdated) {
        setReloadNonce((n) => n + 1);
        if (effectivePath === "INDEX.md") {
          setFileReloadNonce((n) => n + 1);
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

  const handleToggleTranslate = async () => {
    if (!activeFile || !fileRequestKey) return;
    if (isTranslationVisible) {
      setTranslateState((prev) => (prev ? { ...prev, show: false } : null));
      return;
    }
    if (
      translateState &&
      translateState.key === currentTranslateKey &&
      translateState.translated !== null
    ) {
      setTranslateState({ ...translateState, show: true });
      return;
    }
    const contentToTranslate = draftContent;
    if (!contentToTranslate.trim()) return;
    setTranslateState({
      key: currentTranslateKey,
      show: true,
      loading: true,
      translated: null,
      error: null,
    });
    try {
      const res = await translateAgentDoc({
        environmentId,
        content: contentToTranslate,
      });
      setTranslateState((prev) =>
        prev && prev.key === currentTranslateKey
          ? {
              key: currentTranslateKey,
              show: true,
              loading: false,
              translated: res.translated,
              error: null,
            }
          : prev,
      );
    } catch (error: unknown) {
      if (isAgentDocsAbortError(error)) return;
      setTranslateState((prev) =>
        prev && prev.key === currentTranslateKey
          ? {
              key: currentTranslateKey,
              show: true,
              loading: false,
              translated: null,
              error: error instanceof Error ? error.message : "翻译失败。",
            }
          : prev,
      );
    }
  };

  if (overviewLoading) {
    return (
      <div className="flex flex-1 items-center justify-center gap-2 p-8 text-xs text-muted-foreground">
        <Spinner size="sm" aria-hidden="true" />
        <span>正在读取统一文档库…</span>
      </div>
    );
  }

  if (overviewError) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
        <div role="alert" className="flex items-center gap-2 text-xs text-destructive">
          <AlertCircleIcon className="size-4 shrink-0" aria-hidden="true" />
          <span>{overviewError}</span>
        </div>
        <Button
          type="button"
          size="xs"
          variant="outline"
          onClick={() => setReloadNonce((n) => n + 1)}
        >
          重试
        </Button>
      </div>
    );
  }

  if (!overview || !overview.exists) {
    return (
      <div
        data-agent-docs-uninitialized="true"
        className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center"
      >
        <FolderGit2Icon className="size-7 text-muted-foreground/60" aria-hidden="true" />
        <div className="space-y-1">
          <p className="text-sm font-medium text-foreground">统一文档库尚未初始化</p>
          <p className="font-mono text-xs text-muted-foreground">
            {formatPathForDisplay(overview?.defaultRepoDir ?? "~/agent/agent-docs")}
          </p>
        </div>
        <Button
          type="button"
          size="xs"
          variant="outline"
          onClick={() => setReloadNonce((n) => n + 1)}
        >
          <RefreshCwIcon className="size-3.5" aria-hidden="true" />
          <span>重新检测</span>
        </Button>
      </div>
    );
  }

  const agentsFile = files.find((item) => item.path === "AGENTS.md") ?? null;
  const indexFile = files.find((item) => item.path === "INDEX.md") ?? null;
  const lowerQuery = searchQuery.trim().toLowerCase();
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

  const activeDraftBytes = activeFile ? new TextEncoder().encode(draftContent).byteLength : 0;
  const canDeleteActive = activeFile !== null && activeFile.path.startsWith("docs/");

  const sidebarContent = (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="space-y-2 border-b border-border/60 p-3">
        {worktreeAgentDocsDir ? (
          <div
            data-agent-docs-repo-switcher="true"
            className="flex items-center gap-1 rounded-md bg-muted/60 p-0.5 text-xs"
          >
            <button
              type="button"
              onClick={() => requestAction({ kind: "switch_repo", useWorktree: true })}
              className={cn(
                "flex-1 cursor-pointer truncate rounded px-2 py-1 text-center transition-colors",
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
                "flex-1 cursor-pointer truncate rounded px-2 py-1 text-center transition-colors",
                !useWorktree
                  ? "bg-background font-medium text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              主文档库
            </button>
          </div>
        ) : null}

        <div className="flex items-center gap-1.5">
          <div className="relative min-w-0 flex-1">
            <Input
              size="sm"
              aria-label="搜索文档"
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.currentTarget.value)}
              placeholder="搜索标题、路径、触发词…"
            />
          </div>
          {searchQuery ? (
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              aria-label="清空搜索"
              onClick={() => setSearchQuery("")}
            >
              <XIcon className="size-3.5" />
            </Button>
          ) : null}
        </div>

        <Button
          type="button"
          size="xs"
          variant="outline"
          className="w-full justify-center"
          data-agent-docs-new-btn="true"
          onClick={() => setCreateDialogOpen(true)}
        >
          <PlusIcon className="size-3.5" aria-hidden="true" />
          <span>新建文档</span>
        </Button>
      </div>

      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-2.5 scrollbar-gutter-both">
        <div className="space-y-1">
          <div className="px-2 text-2xs font-medium text-muted-foreground">入口与索引</div>
          {agentsFile ? (
            <button
              type="button"
              data-agent-doc-item="AGENTS.md"
              onClick={() => requestAction({ kind: "select_file", path: "AGENTS.md" })}
              className={cn(
                "flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors",
                effectivePath === "AGENTS.md"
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

          {indexFile ? (
            <button
              type="button"
              data-agent-doc-item="INDEX.md"
              onClick={() => requestAction({ kind: "select_file", path: "INDEX.md" })}
              className={cn(
                "flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors",
                effectivePath === "INDEX.md"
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

        <div className="space-y-2.5">
          {sortedScopes.length === 0 ? (
            <div className="px-2 py-4 text-center text-xs text-muted-foreground">
              {lowerQuery ? "没有匹配的文档" : "docs/ 目录下暂无文档"}
            </div>
          ) : (
            sortedScopes.map((scopeKey) => {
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
                      onClick={() => requestAction({ kind: "select_file", path: item.path })}
                      className={cn(
                        "flex w-full cursor-pointer flex-col gap-0.5 rounded-md px-2 py-1.5 text-left transition-colors",
                        effectivePath === item.path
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
            })
          )}
        </div>
      </div>
    </div>
  );

  return (
    <div
      data-agent-docs-unified-tab="true"
      className="flex min-h-0 flex-1 flex-col overflow-hidden"
    >
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border/70 bg-muted/20 px-4 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            className="md:hidden"
            aria-label="切换文档列表"
            onClick={() => setNarrowSidebarOpen((prev) => !prev)}
          >
            <PanelLeftIcon className="size-4" />
          </Button>
          <span className="truncate font-mono text-xs text-muted-foreground">
            {formatPathForDisplay(overview.repoDir)}
          </span>
          {overview.branch ? (
            <Badge variant="secondary" size="sm" data-agent-docs-branch={overview.branch}>
              <GitBranchIcon className="size-3" aria-hidden="true" />
              <span>{overview.branch}</span>
            </Badge>
          ) : null}
          {overview.dirty ? (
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
            disabled={checking}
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
            data-agent-docs-git-btn="true"
            onClick={() => setGitDialogOpen(true)}
          >
            <GitBranchIcon className="size-3.5" aria-hidden="true" />
            <span>Git 状态与历史</span>
          </Button>
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label="刷新文档库"
            onClick={() => {
              setReloadNonce((n) => n + 1);
              setFileReloadNonce((n) => n + 1);
            }}
          >
            <RefreshCwIcon className="size-3.5" />
          </Button>
        </div>
      </div>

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
                      onClick={() => requestAction({ kind: "select_file", path: issue.file })}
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
                      onClick={() => requestAction({ kind: "select_file", path: issue.file })}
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
          {sidebarContent}
        </aside>

        {narrowSidebarOpen ? (
          <div className="absolute inset-0 z-20 flex bg-background/80 backdrop-blur-xs md:hidden">
            <aside className="flex w-72 max-w-full flex-col border-r border-border bg-background shadow-lg">
              {sidebarContent}
            </aside>
            <button
              type="button"
              aria-label="关闭文档列表"
              className="flex-1"
              onClick={() => setNarrowSidebarOpen(false)}
            />
          </div>
        ) : null}

        <main className="flex min-w-0 flex-1 flex-col overflow-hidden bg-background">
          {pendingAction ? (
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-warning/40 bg-warning/10 px-4 py-2 text-xs text-warning-foreground">
              <span>当前文档有未保存修改，切换将丢弃草稿。</span>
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

          {conflictActive ? (
            <div
              role="alert"
              data-agent-docs-conflict-bar="true"
              className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-destructive/40 bg-destructive/10 px-4 py-2 text-xs text-destructive"
            >
              <span className="flex items-center gap-1.5">
                <TriangleAlertIcon className="size-3.5 shrink-0" aria-hidden="true" />
                <span>磁盘上的文件已被其他进程修改。</span>
              </span>
              <div className="flex items-center gap-1.5">
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={() => {
                    setConflictActive(false);
                    setDraftState(null);
                    setFileReloadNonce((n) => n + 1);
                  }}
                >
                  重新加载
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="destructive"
                  onClick={() => void handleSave(true)}
                >
                  强制覆盖
                </Button>
              </div>
            </div>
          ) : null}

          {fileLoading ? (
            <div className="flex flex-1 items-center justify-center gap-2 p-8 text-xs text-muted-foreground">
              <Spinner size="sm" aria-hidden="true" />
              <span>正在加载文档…</span>
            </div>
          ) : fileError ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
              <div role="alert" className="flex items-center gap-2 text-xs text-destructive">
                <AlertCircleIcon className="size-4 shrink-0" aria-hidden="true" />
                <span>{fileError}</span>
              </div>
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() => setFileReloadNonce((n) => n + 1)}
              >
                重试
              </Button>
            </div>
          ) : !activeFile ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-2 p-8 text-xs text-muted-foreground">
              <SearchIcon className="size-5 opacity-50" aria-hidden="true" />
              <span>从左侧选择一个文档查看或编辑</span>
            </div>
          ) : (
            <>
              <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border/70 px-4 py-2.5">
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <span className="truncate font-mono text-xs font-semibold text-foreground">
                    {activeFile.path}
                  </span>
                  {activeFile.frontmatter.scope ? (
                    <Badge variant="secondary" size="sm">
                      {activeFile.frontmatter.scope}
                    </Badge>
                  ) : null}
                  {activeFile.frontmatter.triggers.slice(0, 4).map((trigger) => (
                    <Badge key={trigger} variant="outline" size="sm">
                      {trigger}
                    </Badge>
                  ))}
                  <span className="text-2xs tabular-nums text-muted-foreground">
                    {activeFile.path === "AGENTS.md"
                      ? formatAgentsBudget(activeDraftBytes)
                      : formatByteSize(activeDraftBytes)}
                  </span>
                  {isDirty ? (
                    <Badge variant="warning" size="sm" data-agent-docs-unsaved-badge="true">
                      未保存
                    </Badge>
                  ) : null}
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  {activeFile.readOnly ? (
                    <>
                      <Badge variant="outline" size="sm">
                        只读索引
                      </Badge>
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        disabled={checking}
                        data-agent-docs-regen-index-btn="true"
                        onClick={() => void handleRunCheck(true)}
                      >
                        <RefreshCwIcon className="size-3.5" aria-hidden="true" />
                        <span>重新生成索引</span>
                      </Button>
                    </>
                  ) : (
                    <>
                      <Button
                        type="button"
                        size="xs"
                        variant={isTranslationVisible ? "secondary" : "outline"}
                        data-agent-docs-translate-btn="true"
                        aria-pressed={isTranslationVisible}
                        onClick={() => void handleToggleTranslate()}
                      >
                        <LanguagesIcon className="size-3.5" aria-hidden="true" />
                        <span>{isTranslationVisible ? "查看原文" : "中文翻译"}</span>
                      </Button>

                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        data-agent-docs-mode-btn="true"
                        onClick={() => {
                          if (isTranslationVisible) {
                            setTranslateState((prev) => (prev ? { ...prev, show: false } : null));
                          }
                          setViewMode((mode) => (mode === "edit" ? "preview" : "edit"));
                        }}
                      >
                        {viewMode === "edit" && !isTranslationVisible ? (
                          <>
                            <EyeIcon className="size-3.5" aria-hidden="true" />
                            <span>预览</span>
                          </>
                        ) : (
                          <>
                            <PencilIcon className="size-3.5" aria-hidden="true" />
                            <span>编辑</span>
                          </>
                        )}
                      </Button>

                      <Button
                        type="button"
                        size="xs"
                        disabled={!isDirty || saving}
                        data-agent-docs-save-btn="true"
                        onClick={() => void handleSave(false)}
                      >
                        {saving ? (
                          <Spinner size="xs" aria-hidden="true" />
                        ) : (
                          <SaveIcon className="size-3.5" aria-hidden="true" />
                        )}
                        <span>保存</span>
                      </Button>

                      {canDeleteActive ? (
                        confirmDelete ? (
                          <div className="flex items-center gap-1">
                            <Button
                              type="button"
                              size="xs"
                              variant="destructive"
                              disabled={deleting}
                              data-agent-docs-delete-confirm-btn="true"
                              onClick={() => void handleDelete()}
                            >
                              {deleting ? <Spinner size="xs" aria-hidden="true" /> : null}
                              <span>确认删除</span>
                            </Button>
                            <Button
                              type="button"
                              size="xs"
                              variant="ghost"
                              disabled={deleting}
                              onClick={() => setConfirmDelete(false)}
                            >
                              取消
                            </Button>
                          </div>
                        ) : (
                          <Button
                            type="button"
                            size="xs"
                            variant="ghost"
                            data-agent-docs-delete-btn="true"
                            onClick={() => setConfirmDelete(true)}
                          >
                            <Trash2Icon className="size-3.5" aria-hidden="true" />
                            <span>删除</span>
                          </Button>
                        )
                      ) : null}
                    </>
                  )}
                </div>
              </div>

              {isTranslationVisible ? (
                <div
                  data-agent-docs-translated-view="true"
                  className="flex min-h-0 flex-1 flex-col overflow-hidden"
                >
                  <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/60 bg-info/10 px-4 py-1.5 text-xs text-info-foreground">
                    <span>中文翻译只读视图（未保存草稿已保留）</span>
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      onClick={() =>
                        setTranslateState((prev) => (prev ? { ...prev, show: false } : null))
                      }
                    >
                      返回原文
                    </Button>
                  </div>
                  <div className="min-h-0 flex-1 overflow-y-auto p-5 scrollbar-gutter-both">
                    {translateState?.loading ? (
                      <div className="flex items-center gap-2 text-xs text-muted-foreground">
                        <Spinner size="sm" aria-hidden="true" />
                        <span>正在翻译文档…</span>
                      </div>
                    ) : translateState?.error ? (
                      <div role="alert" className="text-xs text-destructive">
                        {translateState.error}
                      </div>
                    ) : (
                      <div className="mx-auto max-w-4xl">
                        <SkillMarkdownView markdown={translateState?.translated ?? ""} />
                      </div>
                    )}
                  </div>
                </div>
              ) : activeFile.readOnly || viewMode === "preview" ? (
                <div
                  data-agent-docs-preview-view="true"
                  className="min-h-0 flex-1 overflow-y-auto p-5 scrollbar-gutter-both"
                >
                  <div className="mx-auto max-w-4xl">
                    <SkillMarkdownView markdown={draftContent} />
                  </div>
                </div>
              ) : (
                <div className="flex min-h-0 flex-1 flex-col p-4">
                  <textarea
                    aria-label="文档 Markdown 内容"
                    data-agent-docs-editor="true"
                    value={draftContent}
                    onChange={(event) => {
                      if (!fileRequestKey) return;
                      setDraftState({
                        key: fileRequestKey,
                        value: event.currentTarget.value,
                      });
                    }}
                    spellCheck={false}
                    className="min-h-0 w-full flex-1 resize-none rounded-lg border border-border bg-card p-3.5 font-mono text-xs leading-relaxed text-foreground outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  />
                </div>
              )}
            </>
          )}
        </main>
      </div>

      {createDialogOpen ? (
        <CreateDocDialog
          open
          environmentId={environmentId}
          repoDir={activeRepoDir}
          onCreated={(createdPath, createdCheck) => {
            if (createdCheck) setCheckResult(createdCheck);
            setSelectedPath(createdPath);
            setViewMode("edit");
            setReloadNonce((n) => n + 1);
            setFileReloadNonce((n) => n + 1);
          }}
          onClose={() => setCreateDialogOpen(false)}
        />
      ) : null}

      <DoctorDialog
        open={doctorDialogOpen}
        environmentId={environmentId}
        onClose={() => setDoctorDialogOpen(false)}
      />

      <GitStatusDialog
        open={gitDialogOpen}
        environmentId={environmentId}
        repoDir={activeRepoDir}
        onCommitted={() => {
          setReloadNonce((n) => n + 1);
          setFileReloadNonce((n) => n + 1);
        }}
        onClose={() => setGitDialogOpen(false)}
      />
    </div>
  );
}
