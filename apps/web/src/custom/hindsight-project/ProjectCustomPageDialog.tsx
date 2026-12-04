/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom project knowledge page view and editor dialogs */
import {
  AlertCircleIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  DownloadIcon,
  EyeIcon,
  PencilIcon,
  RefreshCwIcon,
  SquareIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Spinner } from "../../components/ui/spinner";
import { Textarea } from "../../components/ui/textarea";
import { SkillMarkdownView } from "../skill-search/SkillMarkdownView";
import {
  createProjectCustomFolder,
  createProjectCustomPage,
  deleteProjectCustomPage,
  fetchProjectCustomPage,
  previewProjectCustomPage,
  refreshProjectCustomPage,
  updateProjectCustomPage,
  type ProjectCustomPageDetailData,
  type ProjectCustomPagePreviewResponseData,
} from "./api";

export interface FolderOption {
  readonly id: string;
  readonly label: string;
}

export function downloadMarkdownFile(filename: string, content: string): void {
  const safeName = filename.replace(/[/\\:*?"<>|]/gu, "_").trim() || "page";
  const blob = new Blob([content], { type: "text/markdown;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = safeName.endsWith(".md") ? safeName : `${safeName}.md`;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function formatShortTimestamp(iso: string | null | undefined): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function parseCommaTags(raw: string): string[] {
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

interface ProjectCustomPageViewDialogProps {
  readonly environmentId: string;
  readonly bankId: string;
  readonly workspaceRoot: string;
  readonly pageId: string;
  readonly initialName: string;
  readonly canOperate: boolean;
  readonly folderOptions: readonly FolderOption[];
  readonly onClose: () => void;
  readonly onMutated: () => void;
}

export function ProjectCustomPageViewDialog({
  environmentId,
  bankId,
  workspaceRoot,
  pageId,
  initialName,
  canOperate,
  folderOptions,
  onClose,
  onMutated,
}: ProjectCustomPageViewDialogProps) {
  const [reloadNonce, setReloadNonce] = useState(0);
  const requestKey = `${environmentId}\0${bankId}\0${workspaceRoot}\0${pageId}\0${String(reloadNonce)}`;
  const [loadState, setLoadState] = useState<{
    readonly key: string;
    readonly detail: ProjectCustomPageDetailData | null;
    readonly error: string | null;
  } | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [metaOpen, setMetaOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshNotice, setRefreshNotice] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [editMode, setEditMode] = useState<"none" | "default" | "advanced">("none");

  const loading = loadState === null || loadState.key !== requestKey;
  const detail = loadState?.key === requestKey ? loadState.detail : null;
  const error = actionError ?? (loadState?.key === requestKey ? loadState.error : null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads full custom page markdown and metadata from sidecar when dialog opens or reloads
  useEffect(() => {
    const controller = new AbortController();
    void fetchProjectCustomPage({
      environmentId,
      bankId,
      workspaceRoot,
      pageId,
      signal: controller.signal,
    })
      .then((loaded) => {
        if (controller.signal.aborted) return;
        setLoadState({
          key: requestKey,
          detail: loaded,
          error: null,
        });
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        if (err instanceof DOMException && err.name === "AbortError") return;
        setLoadState({
          key: requestKey,
          detail: null,
          error: err instanceof Error ? err.message : "读取页面详情失败。",
        });
      });
    return () => {
      controller.abort();
    };
  }, [environmentId, bankId, workspaceRoot, pageId, requestKey]);

  if (editMode !== "none" && detail) {
    return (
      <ProjectCustomPageFormDialog
        mode="edit"
        environmentId={environmentId}
        bankId={bankId}
        workspaceRoot={workspaceRoot}
        folderOptions={folderOptions}
        initial={{
          pageId: detail.id,
          mentalModelId: detail.mentalModelId,
          name: detail.name,
          parentId: detail.parentId,
          sourceQuery: detail.sourceQuery,
          consultScenario: detail.consultScenario,
          tags: detail.tags,
          ...(detail.maxTokens !== null ? { maxTokens: detail.maxTokens } : {}),
        }}
        initialAdvancedOpen={editMode === "advanced"}
        onClose={() => setEditMode("none")}
        onSaved={() => {
          setEditMode("none");
          setActionError(null);
          setReloadNonce((n) => n + 1);
          onMutated();
        }}
      />
    );
  }

  const handleRefresh = async () => {
    if (!canOperate || refreshing || !detail) return;
    setRefreshing(true);
    setActionError(null);
    setRefreshNotice(null);
    try {
      await refreshProjectCustomPage({
        environmentId,
        bankId,
        workspaceRoot,
        pageId: detail.id,
        ...(detail.mentalModelId ? { mentalModelId: detail.mentalModelId } : {}),
        mode: "full",
      });
      setRefreshNotice("已提交重新生成，稍后可刷新查看最新正文");
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "提交重新生成失败。");
    }
    setRefreshing(false);
  };

  const handleDelete = async () => {
    if (!canOperate || deleting || !detail) return;
    setDeleting(true);
    setActionError(null);
    try {
      await deleteProjectCustomPage({
        environmentId,
        bankId,
        workspaceRoot,
        pageId: detail.id,
        name: detail.name,
      });
      onMutated();
      onClose();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "删除页面失败。");
      setDeleting(false);
    }
  };

  const title = detail?.name ?? initialName;
  const updatedText = detail?.lastRefreshedAt
    ? `更新于 ${formatShortTimestamp(detail.lastRefreshedAt)}`
    : "尚未生成";

  return createPortal(
    <div
      data-custom-page-dialog="view"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          onClose();
        }
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className="flex h-[min(86dvh,780px)] w-full max-w-3xl animate-step-in flex-col overflow-hidden rounded-xl border border-border bg-card text-card-foreground shadow-xl"
      >
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-2.5">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <h2 className="truncate text-sm font-semibold text-foreground">{title}</h2>
            {detail?.folderPath ? (
              <span className="shrink-0 rounded bg-secondary px-1.5 py-0.5 text-3xs text-muted-foreground">
                {detail.folderPath}
              </span>
            ) : null}
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {detail ? (
              <>
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  onClick={() => downloadMarkdownFile(detail.name, detail.markdown || detail.body)}
                >
                  <DownloadIcon className="size-3.5" />
                  下载
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  disabled={!canOperate || refreshing}
                  onClick={() => void handleRefresh()}
                >
                  {refreshing ? (
                    <Spinner className="size-3.5" />
                  ) : (
                    <RefreshCwIcon className="size-3.5" />
                  )}
                  重新生成
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  disabled={!canOperate}
                  onClick={() => setEditMode("default")}
                >
                  <PencilIcon className="size-3.5" />
                  编辑
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  disabled={!canOperate || deleting}
                  onClick={() => setConfirmDelete(true)}
                >
                  <Trash2Icon className="size-3.5 text-destructive" />
                  删除
                </Button>
              </>
            ) : null}
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              onClick={onClose}
              aria-label="关闭"
            >
              <XIcon className="size-4" />
            </Button>
          </div>
        </div>

        {confirmDelete && detail ? (
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-destructive/30 bg-destructive/10 px-4 py-2 text-xs">
            <span className="text-destructive">确认删除「{detail.name}」？此操作不可撤销。</span>
            <div className="flex shrink-0 items-center gap-1.5">
              <Button
                type="button"
                size="xs"
                variant="ghost"
                disabled={deleting}
                onClick={() => setConfirmDelete(false)}
              >
                取消
              </Button>
              <Button
                type="button"
                size="xs"
                variant="destructive"
                disabled={deleting}
                onClick={() => void handleDelete()}
              >
                {deleting ? <Spinner className="size-3" /> : null}
                确认删除
              </Button>
            </div>
          </div>
        ) : null}

        {refreshNotice ? (
          <div
            role="status"
            className="flex shrink-0 items-center justify-between gap-2 border-b border-border/60 bg-secondary/40 px-4 py-1.5 text-2xs text-muted-foreground"
          >
            <span>{refreshNotice}</span>
            <button
              type="button"
              onClick={() => setReloadNonce((n) => n + 1)}
              className="font-medium text-primary hover:underline"
            >
              刷新
            </button>
          </div>
        ) : null}

        {error ? (
          <div
            role="alert"
            className="mx-4 mt-3 flex items-center justify-between gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
          >
            <div className="flex min-w-0 items-center gap-2">
              <AlertCircleIcon className="size-3.5 shrink-0" />
              <span className="truncate">{error}</span>
            </div>
            <button
              type="button"
              onClick={() => setReloadNonce((n) => n + 1)}
              className="shrink-0 font-medium hover:underline"
            >
              重试
            </button>
          </div>
        ) : null}

        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3.5">
          {loading ? (
            <div className="flex items-center justify-center py-16">
              <Spinner className="size-5" />
            </div>
          ) : detail ? (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-2 text-2xs text-muted-foreground">
                <span className="tabular-nums">{updatedText}</span>
                {detail.isStale ? (
                  <span className="rounded bg-warning/15 px-1.5 py-0.5 font-medium text-warning-foreground">
                    已过期
                  </span>
                ) : (
                  <span className="rounded bg-secondary px-1.5 py-0.5 text-muted-foreground">
                    最新
                  </span>
                )}
                {detail.lastRefreshFailedAt ? (
                  <span className="rounded bg-destructive/15 px-1.5 py-0.5 text-destructive">
                    上次刷新失败
                  </span>
                ) : null}
                {detail.refreshCron ? (
                  <span className="font-mono tabular-nums">周期 {detail.refreshCron}</span>
                ) : null}
                {typeof detail.documentTokens === "number" &&
                typeof detail.maxTokens === "number" &&
                detail.maxTokens > 0 ? (
                  <span data-page-token-usage="true" className="font-mono tabular-nums">
                    {detail.documentTokens.toLocaleString("en-US")} /{" "}
                    {detail.maxTokens.toLocaleString("en-US")} tokens
                  </span>
                ) : null}
              </div>

              {detail.capacityLevel === "warning" || detail.capacityLevel === "critical" ? (
                <div
                  role="status"
                  data-page-capacity-alert={detail.capacityLevel}
                  className={
                    detail.capacityLevel === "critical"
                      ? "flex items-center justify-between gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-1.5 text-2xs text-destructive"
                      : "flex items-center justify-between gap-2 rounded-md border border-warning/40 bg-warning/15 px-3 py-1.5 text-2xs text-warning-foreground"
                  }
                >
                  <span className="min-w-0 truncate">
                    {detail.deltaOperationsSkippedCount && detail.deltaOperationsSkippedCount > 0
                      ? `接近容量上限（已跳过 ${String(detail.deltaOperationsSkippedCount)} 条增量更新），建议调高最大令牌数或拆分页面`
                      : "接近容量上限，建议调高最大令牌数或拆分页面"}
                  </span>
                  {canOperate ? (
                    <button
                      type="button"
                      onClick={() => setEditMode("advanced")}
                      className="shrink-0 font-medium underline-offset-2 hover:underline"
                    >
                      编辑
                    </button>
                  ) : null}
                </div>
              ) : null}

              <div className="rounded-lg border border-border/60 bg-secondary/20 px-3 py-2">
                <button
                  type="button"
                  aria-expanded={metaOpen}
                  onClick={() => setMetaOpen((prev) => !prev)}
                  className="inline-flex items-center gap-1 text-2xs font-medium text-muted-foreground hover:text-foreground"
                >
                  {metaOpen ? (
                    <ChevronUpIcon className="size-3.5" />
                  ) : (
                    <ChevronDownIcon className="size-3.5" />
                  )}
                  源查询与查阅场景
                </button>
                {metaOpen ? (
                  <div className="mt-2 space-y-2 border-t border-border/50 pt-2 text-xs">
                    <div>
                      <div className="mb-0.5 text-3xs text-muted-foreground">源查询</div>
                      <p className="whitespace-pre-wrap break-words text-foreground/90">
                        {detail.sourceQuery || "未配置"}
                      </p>
                    </div>
                    {detail.consultScenario ? (
                      <div>
                        <div className="mb-0.5 text-3xs text-muted-foreground">自动查阅场景</div>
                        <p className="text-foreground/90">{detail.consultScenario}</p>
                      </div>
                    ) : null}
                    {detail.tags.length > 0 ? (
                      <div className="flex flex-wrap items-center gap-1">
                        {detail.tags.map((tag) => (
                          <span
                            key={tag}
                            className="rounded bg-secondary px-1.5 py-0.5 text-3xs text-muted-foreground"
                          >
                            #{tag}
                          </span>
                        ))}
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </div>

              {detail.body.trim().length > 0 ? (
                <div className="pt-1">
                  <SkillMarkdownView markdown={detail.body} />
                </div>
              ) : (
                <div className="flex flex-col items-center justify-center gap-2 py-12 text-xs text-muted-foreground">
                  <span>尚未生成正文</span>
                  {canOperate ? (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={refreshing}
                      onClick={() => void handleRefresh()}
                    >
                      {refreshing ? <Spinner className="size-3" /> : null}
                      重新生成
                    </Button>
                  ) : null}
                </div>
              )}
            </div>
          ) : null}
        </div>
      </div>
    </div>,
    document.body,
  );
}

const CREATE_NEW_FOLDER_SENTINEL = "__create_folder__";

interface ProjectCustomPageFormDialogProps {
  readonly mode: "create" | "edit";
  readonly environmentId: string;
  readonly bankId: string;
  readonly workspaceRoot: string;
  readonly folderOptions: readonly FolderOption[];
  readonly initial?: {
    readonly pageId?: string;
    readonly mentalModelId?: string | null;
    readonly name?: string;
    readonly parentId?: string | null;
    readonly sourceQuery?: string;
    readonly consultScenario?: string;
    readonly tags?: readonly string[];
    readonly maxTokens?: number;
  };
  readonly initialAdvancedOpen?: boolean;
  readonly initialPreviewResult?: ProjectCustomPagePreviewResponseData | null;
  readonly initialNewFolderName?: string | null;
  readonly onClose: () => void;
  readonly onSaved?: (result?: {
    readonly pageId?: string;
    readonly name?: string;
  }) => void | Promise<void>;
}

function UnifiedDiffView({ diff }: { readonly diff: string }) {
  const lines = diff.split("\n");
  return (
    <div
      data-custom-page-preview-diff="true"
      className="max-h-60 overflow-auto rounded-md border border-border/60 bg-background font-mono text-2xs leading-relaxed"
    >
      {lines.map((line, index) => {
        const key = `${String(index)}:${line.slice(0, 24)}`;
        if (line.startsWith("@@")) {
          return (
            <div
              key={key}
              className="select-none bg-secondary/60 px-2.5 py-0.5 text-muted-foreground"
            >
              {line}
            </div>
          );
        }
        if (line.startsWith("+")) {
          return (
            <div
              key={key}
              className="whitespace-pre-wrap break-words bg-diff-addition/15 px-2.5 py-0.5 text-diff-addition-foreground"
            >
              {line}
            </div>
          );
        }
        if (line.startsWith("-")) {
          return (
            <div
              key={key}
              className="whitespace-pre-wrap break-words bg-diff-deletion/15 px-2.5 py-0.5 text-diff-deletion-foreground"
            >
              {line}
            </div>
          );
        }
        return (
          <div
            key={key}
            className="whitespace-pre-wrap break-words px-2.5 py-0.5 text-foreground/80"
          >
            {line}
          </div>
        );
      })}
    </div>
  );
}

export function ProjectCustomPageFormDialog({
  mode,
  environmentId,
  bankId,
  workspaceRoot,
  folderOptions,
  initial,
  initialAdvancedOpen = false,
  initialPreviewResult = null,
  initialNewFolderName = null,
  onClose,
  onSaved,
}: ProjectCustomPageFormDialogProps) {
  const trimmedNewFolderName =
    !initial?.parentId && initialNewFolderName?.trim() ? initialNewFolderName.trim() : null;
  const [name, setName] = useState(initial?.name ?? "");
  const [parentId, setParentId] = useState(
    initial?.parentId ?? (trimmedNewFolderName ? CREATE_NEW_FOLDER_SENTINEL : ""),
  );
  const [sourceQuery, setSourceQuery] = useState(initial?.sourceQuery ?? "");
  const [consultScenario, setConsultScenario] = useState(initial?.consultScenario ?? "");
  const [tagsText, setTagsText] = useState((initial?.tags ?? []).join(", "));
  const [maxTokensText, setMaxTokensText] = useState(String(initial?.maxTokens ?? 4096));
  const [advancedOpen, setAdvancedOpen] = useState(initialAdvancedOpen);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [previewing, setPreviewing] = useState(false);
  const [previewElapsedSec, setPreviewElapsedSec] = useState(0);
  const [previewResult, setPreviewResult] = useState<ProjectCustomPagePreviewResponseData | null>(
    initialPreviewResult,
  );
  const [previewError, setPreviewError] = useState<string | null>(null);
  const previewAbortRef = useRef<AbortController | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- updates live elapsed timer while preview request is running
  useEffect(() => {
    if (!previewing) return;
    const startedAt = Date.now();
    const timer = window.setInterval(() => {
      setPreviewElapsedSec(Math.max(1, Math.floor((Date.now() - startedAt) / 1000)));
    }, 500);
    return () => {
      window.clearInterval(timer);
    };
  }, [previewing]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- aborts any in-flight preview request when the dialog unmounts
  useEffect(
    () => () => {
      previewAbortRef.current?.abort();
      previewAbortRef.current = null;
    },
    [],
  );

  const handleStopPreview = () => {
    previewAbortRef.current?.abort();
    previewAbortRef.current = null;
    setPreviewing(false);
  };

  const handleClose = () => {
    if (saving) return;
    handleStopPreview();
    onClose();
  };

  const handlePreview = async () => {
    if (saving || previewing) return;
    const trimmedQuery = sourceQuery.trim();
    if (!trimmedQuery) {
      setPreviewError("请输入源查询后再预览");
      return;
    }
    const parsedMaxTokens = Number.parseInt(maxTokensText.trim(), 10);
    if (!Number.isInteger(parsedMaxTokens) || parsedMaxTokens < 256 || parsedMaxTokens > 8192) {
      setPreviewError("最大令牌数需在 256 到 8192 之间");
      return;
    }

    previewAbortRef.current?.abort();
    const controller = new AbortController();
    previewAbortRef.current = controller;
    setPreviewing(true);
    setPreviewElapsedSec(0);
    setPreviewError(null);
    setError(null);
    try {
      const result = await previewProjectCustomPage({
        environmentId,
        bankId,
        workspaceRoot,
        ...(mode === "edit" && initial?.pageId ? { pageId: initial.pageId } : {}),
        ...(mode === "edit" && initial?.mentalModelId
          ? { mentalModelId: initial.mentalModelId }
          : {}),
        name: name.trim(),
        sourceQuery: trimmedQuery,
        tags: parseCommaTags(tagsText),
        maxTokens: parsedMaxTokens,
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      setPreviewResult(result);
      setPreviewing(false);
    } catch (err) {
      if (controller.signal.aborted) return;
      if (err instanceof DOMException && err.name === "AbortError") return;
      setPreviewError(err instanceof Error ? err.message : "预览失败。");
      setPreviewing(false);
    }
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (saving) return;
    const trimmedName = name.trim();
    const trimmedQuery = sourceQuery.trim();
    if (!trimmedName) {
      setError("请输入页面名称");
      return;
    }
    if (!trimmedQuery) {
      setError("请输入源查询");
      return;
    }
    const parsedMaxTokens = Number.parseInt(maxTokensText.trim(), 10);
    if (!Number.isInteger(parsedMaxTokens) || parsedMaxTokens < 256 || parsedMaxTokens > 8192) {
      setError("最大令牌数需在 256 到 8192 之间");
      return;
    }

    setSaving(true);
    setError(null);
    const tags = parseCommaTags(tagsText);

    try {
      let normalizedParentId: string | null;
      if (parentId === CREATE_NEW_FOLDER_SENTINEL && trimmedNewFolderName) {
        const createdFolder = await createProjectCustomFolder({
          environmentId,
          bankId,
          workspaceRoot,
          name: trimmedNewFolderName,
          parentId: null,
        });
        normalizedParentId = createdFolder.folder.id;
      } else {
        normalizedParentId = parentId.trim().length > 0 ? parentId.trim() : null;
      }

      let savedPageId: string | undefined = initial?.pageId;
      let savedName: string | undefined = trimmedName;
      if (mode === "create") {
        const created = await createProjectCustomPage({
          environmentId,
          bankId,
          workspaceRoot,
          name: trimmedName,
          sourceQuery: trimmedQuery,
          parentId: normalizedParentId,
          consultScenario: consultScenario.trim(),
          tags,
          maxTokens: parsedMaxTokens,
        });
        savedPageId = created.page.id;
        savedName = created.page.name;
      } else if (initial?.pageId) {
        const updated = await updateProjectCustomPage({
          environmentId,
          bankId,
          workspaceRoot,
          pageId: initial.pageId,
          ...(initial.name ? { previousName: initial.name } : {}),
          name: trimmedName,
          parentId: normalizedParentId,
          sourceQuery: trimmedQuery,
          consultScenario: consultScenario.trim(),
          tags,
          maxTokens: parsedMaxTokens,
        });
        savedPageId = updated.page.id;
        savedName = updated.page.name;
      }
      await onSaved?.({
        ...(savedPageId ? { pageId: savedPageId } : {}),
        ...(savedName ? { name: savedName } : {}),
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "保存页面失败。");
      setSaving(false);
    }
  };

  const previewCapacityPercent =
    previewResult &&
    typeof previewResult.capacityRatio === "number" &&
    Number.isFinite(previewResult.capacityRatio)
      ? Math.round(previewResult.capacityRatio * 100)
      : null;

  return createPortal(
    <div
      data-custom-page-dialog={mode}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !saving) handleClose();
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !saving) {
          event.preventDefault();
          handleClose();
        }
      }}
    >
      <form
        role="dialog"
        aria-modal="true"
        aria-label={mode === "create" ? "新建自定义知识页" : "编辑自定义知识页"}
        onSubmit={(event) => void handleSubmit(event)}
        className="flex max-h-[min(88dvh,780px)] w-full max-w-2xl animate-step-in flex-col overflow-hidden rounded-xl border border-border bg-card text-card-foreground shadow-xl"
      >
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-4 py-2.5">
          <h2 className="text-sm font-semibold">{mode === "create" ? "新建页面" : "编辑页面"}</h2>
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            disabled={saving}
            onClick={handleClose}
            aria-label="关闭"
          >
            <XIcon className="size-4" />
          </Button>
        </div>

        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-3.5 text-xs">
          <div className="space-y-1">
            <label htmlFor="custom-page-name" className="block font-medium text-foreground">
              页面名称
            </label>
            <Input
              id="custom-page-name"
              autoFocus
              size="sm"
              value={name}
              disabled={saving}
              onChange={(event) => setName(event.currentTarget.value)}
              placeholder="如：接口与发布规范"
            />
          </div>

          <div className="space-y-1">
            <label htmlFor="custom-page-folder" className="block font-medium text-foreground">
              所属目录
            </label>
            <select
              id="custom-page-folder"
              aria-label="所属目录"
              value={parentId}
              disabled={saving}
              onChange={(event) => setParentId(event.currentTarget.value)}
              className="h-8 w-full rounded-md border border-border bg-background px-2.5 text-xs text-foreground outline-none focus:border-primary"
            >
              <option value="">根目录</option>
              {trimmedNewFolderName ? (
                <option value={CREATE_NEW_FOLDER_SENTINEL}>
                  新建文件夹：{trimmedNewFolderName}
                </option>
              ) : null}
              {folderOptions.map((opt) => (
                <option key={opt.id} value={opt.id}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>

          <div className="space-y-1">
            <label htmlFor="custom-page-query" className="block font-medium text-foreground">
              源查询
            </label>
            <Textarea
              id="custom-page-query"
              rows={4}
              value={sourceQuery}
              disabled={saving}
              onChange={(event) => setSourceQuery(event.currentTarget.value)}
              placeholder="描述需要自动整理的内容范围与要点…"
            />
          </div>

          <div className="space-y-1">
            <label htmlFor="custom-page-scenario" className="block font-medium text-foreground">
              自动查阅场景（选填）
            </label>
            <Input
              id="custom-page-scenario"
              size="sm"
              value={consultScenario}
              disabled={saving}
              onChange={(event) => setConsultScenario(event.currentTarget.value)}
              placeholder="如：涉及前端页面、弹窗或样式改动"
            />
          </div>

          <div className="border-t border-border/60 pt-2">
            <button
              type="button"
              aria-expanded={advancedOpen}
              onClick={() => setAdvancedOpen((prev) => !prev)}
              className="inline-flex items-center gap-1 text-2xs text-muted-foreground hover:text-foreground"
            >
              {advancedOpen ? (
                <ChevronUpIcon className="size-3.5" />
              ) : (
                <ChevronDownIcon className="size-3.5" />
              )}
              高级
            </button>
            {advancedOpen ? (
              <div className="mt-2 grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <label
                    htmlFor="custom-page-tags"
                    className="block text-2xs text-muted-foreground"
                  >
                    标签
                  </label>
                  <Input
                    id="custom-page-tags"
                    size="sm"
                    value={tagsText}
                    disabled={saving}
                    onChange={(event) => setTagsText(event.currentTarget.value)}
                    placeholder="逗号分隔"
                  />
                </div>
                <div className="space-y-1">
                  <label
                    htmlFor="custom-page-max-tokens"
                    className="block text-2xs text-muted-foreground"
                  >
                    最大令牌数
                  </label>
                  <Input
                    id="custom-page-max-tokens"
                    size="sm"
                    type="number"
                    min={256}
                    max={8192}
                    value={maxTokensText}
                    disabled={saving}
                    onChange={(event) => setMaxTokensText(event.currentTarget.value)}
                  />
                </div>
              </div>
            ) : null}
          </div>

          {previewError ? (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
            >
              <AlertCircleIcon className="mt-0.5 size-3.5 shrink-0" />
              <span className="min-w-0 flex-1 break-words">{previewError}</span>
            </div>
          ) : null}

          {previewResult ? (
            <div
              data-custom-page-preview={previewResult.mode}
              className="space-y-2 rounded-lg border border-border/70 bg-secondary/20 p-3"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div
                  data-preview-health-badges="true"
                  className="flex flex-wrap items-center gap-1.5"
                >
                  <span className="text-xs font-medium text-foreground">
                    {previewResult.mode === "edit-diff" ? "改动预览" : "首版预览"}
                  </span>
                  {previewResult.basedOnCount !== null ? (
                    <span
                      data-preview-badge="based-on"
                      className={
                        previewResult.basedOnCount <= 2
                          ? "rounded bg-warning/15 px-1.5 py-0.5 text-3xs font-medium tabular-nums text-warning-foreground"
                          : "rounded bg-secondary px-1.5 py-0.5 text-3xs tabular-nums text-muted-foreground"
                      }
                    >
                      支撑 {previewResult.basedOnCount} 条记忆
                    </span>
                  ) : null}
                  {previewCapacityPercent !== null ? (
                    <span
                      data-preview-badge="capacity"
                      className={
                        previewResult.capacityLevel === "critical"
                          ? "rounded bg-destructive/15 px-1.5 py-0.5 text-3xs font-medium tabular-nums text-destructive"
                          : previewResult.capacityLevel === "warning"
                            ? "rounded bg-warning/15 px-1.5 py-0.5 text-3xs font-medium tabular-nums text-warning-foreground"
                            : "rounded bg-secondary px-1.5 py-0.5 text-3xs tabular-nums text-muted-foreground"
                      }
                    >
                      {previewResult.mode === "edit-diff" ? "候选容量" : "首版容量"}{" "}
                      {previewCapacityPercent}%
                    </span>
                  ) : null}
                  {previewResult.mode === "create-preview" ? (
                    previewResult.overlappingPages.length > 0 ? (
                      <span
                        data-preview-badge="overlap"
                        className="rounded bg-warning/15 px-1.5 py-0.5 text-3xs font-medium text-warning-foreground"
                      >
                        与「{previewResult.overlappingPages.map((p) => p.name).join("」「")}」重叠
                      </span>
                    ) : (
                      <span
                        data-preview-badge="overlap"
                        className="rounded bg-secondary px-1.5 py-0.5 text-3xs text-muted-foreground"
                      >
                        无主题重叠
                      </span>
                    )
                  ) : null}
                </div>
                <button
                  type="button"
                  aria-label="收起预览"
                  onClick={() => setPreviewResult(null)}
                  className="text-muted-foreground hover:text-foreground"
                >
                  <XIcon className="size-3.5" />
                </button>
              </div>

              {previewResult.mode === "edit-diff" && previewResult.warnings.length > 0 ? (
                <div className="space-y-1">
                  {previewResult.warnings.map((warning) => (
                    <div
                      key={warning}
                      className="rounded bg-warning/15 px-2 py-1 text-2xs text-warning-foreground"
                    >
                      {warning}
                    </div>
                  ))}
                </div>
              ) : null}

              {previewResult.mode === "edit-diff" ? (
                previewResult.diff.trim().length > 0 ? (
                  <UnifiedDiffView diff={previewResult.diff} />
                ) : (
                  <div className="rounded-md border border-border/50 bg-background px-3 py-2 text-2xs text-muted-foreground">
                    正文无变化
                  </div>
                )
              ) : previewResult.candidateContent.trim().length > 0 ? (
                <div
                  data-custom-page-preview-markdown="true"
                  className="max-h-64 overflow-y-auto rounded-md border border-border/60 bg-background px-3 py-2.5"
                >
                  <SkillMarkdownView markdown={previewResult.candidateContent} />
                </div>
              ) : (
                <div className="rounded-md border border-border/50 bg-background px-3 py-2 text-2xs text-muted-foreground">
                  未生成正文内容
                </div>
              )}
            </div>
          ) : null}

          {error ? (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
            >
              <AlertCircleIcon className="mt-0.5 size-3.5 shrink-0" />
              <span className="min-w-0 flex-1 break-words">{error}</span>
            </div>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center justify-between gap-2 border-t border-border px-4 py-2.5">
          <div className="flex items-center gap-1.5">
            {previewing ? (
              <>
                <span className="inline-flex items-center gap-1.5 text-2xs tabular-nums text-muted-foreground">
                  <Spinner className="size-3" />
                  预览中 {previewElapsedSec}s
                </span>
                <Button type="button" size="xs" variant="outline" onClick={handleStopPreview}>
                  <SquareIcon className="size-3" />
                  停止
                </Button>
              </>
            ) : (
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={saving || sourceQuery.trim().length === 0}
                onClick={() => void handlePreview()}
              >
                <EyeIcon className="size-3.5" />
                预览
              </Button>
            )}
          </div>
          <div className="flex items-center gap-2">
            <Button type="button" size="xs" variant="ghost" disabled={saving} onClick={handleClose}>
              取消
            </Button>
            <Button type="submit" size="xs" disabled={saving}>
              {saving ? <Spinner className="size-3" /> : null}
              {mode === "create" ? "创建" : "保存"}
            </Button>
          </div>
        </div>
      </form>
    </div>,
    document.body,
  );
}
