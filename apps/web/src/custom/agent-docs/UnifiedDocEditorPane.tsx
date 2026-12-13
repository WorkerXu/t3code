/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom workbench unified agent-docs editor pane */
import {
  AlertCircleIcon,
  EyeIcon,
  FolderGit2Icon,
  LanguagesIcon,
  PencilIcon,
  RefreshCwIcon,
  SaveIcon,
  SearchIcon,
  Trash2Icon,
  TriangleAlertIcon,
} from "lucide-react";
import { useEffect, useState } from "react";

import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Spinner } from "../../components/ui/spinner";
import { stackedThreadToast, toastManager } from "../../components/ui/toast";
import { formatPathForDisplay } from "../instruction-files/scopeTargets";
import { SkillMarkdownView } from "../skill-search/SkillMarkdownView";
import { WorkbenchApiError } from "../workbench/api";
import {
  deleteAgentDocFile,
  fetchAgentDocFile,
  isAgentDocsAbortError,
  translateAgentDoc,
  writeAgentDocFile,
  type AgentDocFileDetail,
  type AgentDocsCheckResult,
  type AgentDocsOverviewResponse,
} from "./api";

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function formatAgentsBudget(bytes: number): string {
  return `${(bytes / 1024).toFixed(1)} / 3.0 KB`;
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

interface UnifiedDocEditorPaneProps {
  readonly environmentId: string;
  readonly repoDir: string | null;
  readonly overviewLoading: boolean;
  readonly overviewError: string | null;
  readonly overview: AgentDocsOverviewResponse | null;
  readonly path: string | null;
  readonly reloadNonce: number;
  readonly discardNonce: number;
  readonly checking: boolean;
  readonly onDirtyChange: (dirty: boolean) => void;
  readonly onRetryOverview: () => void;
  readonly onRunCheck: (write: boolean) => Promise<void>;
  readonly onSaved: (checkResult: AgentDocsCheckResult | null) => void;
  readonly onDeleted: (deletedPath: string, checkResult: AgentDocsCheckResult | null) => void;
}

export function UnifiedDocEditorPane({
  environmentId,
  repoDir,
  overviewLoading,
  overviewError,
  overview,
  path,
  reloadNonce,
  discardNonce,
  checking,
  onDirtyChange,
  onRetryOverview,
  onRunCheck,
  onSaved,
  onDeleted,
}: UnifiedDocEditorPaneProps) {
  const [localReloadNonce, setLocalReloadNonce] = useState(0);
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

  const fileRequestKey =
    overview?.exists && path
      ? `${environmentId}\0${repoDir ?? ""}\0${path}\0${String(reloadNonce)}\0${String(localReloadNonce)}`
      : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads the selected Markdown document from the active agent-docs repository
  useEffect(() => {
    if (!fileRequestKey || !path) return;
    const controller = new AbortController();
    void fetchAgentDocFile(
      {
        environmentId,
        path,
        repoDir,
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
  }, [environmentId, repoDir, path, fileRequestKey]);

  const fileLoading =
    fileRequestKey !== null && (fileState === null || fileState.key !== fileRequestKey);
  const fileError =
    fileRequestKey !== null && fileState?.key === fileRequestKey ? fileState.error : null;
  const activeFile =
    fileRequestKey !== null && fileState?.key === fileRequestKey ? fileState.file : null;

  const draftKey = fileRequestKey ? `${fileRequestKey}\0${String(discardNonce)}` : null;
  const draftContent =
    activeFile === null
      ? ""
      : draftState !== null && draftState.key === draftKey
        ? draftState.value
        : activeFile.content;
  const isDirty =
    activeFile !== null && !activeFile.readOnly && draftContent !== activeFile.content;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- notifies parent page of unsaved draft status for unified cross-section switch protection
  useEffect(() => {
    onDirtyChange(isDirty);
    return () => {
      onDirtyChange(false);
    };
  }, [isDirty, onDirtyChange]);

  const currentTranslateKey = draftKey !== null ? `${draftKey}\0${draftContent}` : "";
  const isTranslationVisible =
    translateState !== null && translateState.key === currentTranslateKey && translateState.show;

  const handleSave = async (force = false) => {
    if (!activeFile || activeFile.readOnly || saving) return;
    setSaving(true);
    setConflictActive(false);
    try {
      const response = await writeAgentDocFile({
        environmentId,
        path: activeFile.path,
        content: draftContent,
        repoDir,
        expectedMtimeMs: activeFile.mtimeMs,
        force,
      });
      setSaving(false);
      if (fileRequestKey) {
        setFileState({ key: fileRequestKey, file: response.file, error: null });
        setDraftState(null);
      }
      onSaved(response.checkResult);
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
        repoDir,
      });
      setDeleting(false);
      setConfirmDelete(false);
      setDraftState(null);
      setTranslateState(null);
      onDeleted(activeFile.path, response.checkResult);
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

  const handleToggleTranslate = async () => {
    if (!activeFile || !draftKey) return;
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
        <Button type="button" size="xs" variant="outline" onClick={onRetryOverview}>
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
        <Button type="button" size="xs" variant="outline" onClick={onRetryOverview}>
          <RefreshCwIcon className="size-3.5" aria-hidden="true" />
          <span>重新检测</span>
        </Button>
      </div>
    );
  }

  if (fileLoading) {
    return (
      <div className="flex flex-1 items-center justify-center gap-2 p-8 text-xs text-muted-foreground">
        <Spinner size="sm" aria-hidden="true" />
        <span>正在加载文档…</span>
      </div>
    );
  }

  if (fileError) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
        <div role="alert" className="flex items-center gap-2 text-xs text-destructive">
          <AlertCircleIcon className="size-4 shrink-0" aria-hidden="true" />
          <span>{fileError}</span>
        </div>
        <Button
          type="button"
          size="xs"
          variant="outline"
          onClick={() => setLocalReloadNonce((n) => n + 1)}
        >
          重试
        </Button>
      </div>
    );
  }

  if (!activeFile) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2 p-8 text-xs text-muted-foreground">
        <SearchIcon className="size-5 opacity-50" aria-hidden="true" />
        <span>从左侧选择文档或项目规则目录</span>
      </div>
    );
  }

  const activeDraftBytes = new TextEncoder().encode(draftContent).byteLength;
  const canDeleteActive = activeFile.path.startsWith("docs/");

  return (
    <div data-agent-docs-doc-pane="true" className="flex min-h-0 flex-1 flex-col overflow-hidden">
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
                setLocalReloadNonce((n) => n + 1);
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
                onClick={() => void onRunCheck(true)}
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
              onClick={() => setTranslateState((prev) => (prev ? { ...prev, show: false } : null))}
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
              if (!draftKey) return;
              setDraftState({
                key: draftKey,
                value: event.currentTarget.value,
              });
            }}
            spellCheck={false}
            className="min-h-0 w-full flex-1 resize-none rounded-lg border border-border bg-card p-3.5 font-mono text-xs leading-relaxed text-foreground outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          />
        </div>
      )}
    </div>
  );
}
