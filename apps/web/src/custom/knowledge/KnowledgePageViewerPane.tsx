/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom workbench knowledge page viewer pane */
import type { EnvironmentId } from "@t3tools/contracts";
import {
  AlertCircleIcon,
  BookOpenIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CopyIcon,
  DownloadIcon,
  FileCode2Icon,
  FileDownIcon,
  FlaskConicalIcon,
  FolderIcon,
  ListTreeIcon,
  PrinterIcon,
  RefreshCwIcon,
  SlidersHorizontalIcon,
  SquareIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../../components/ui/menu";
import { Spinner } from "../../components/ui/spinner";
import { stackedThreadToast, toastManager } from "../../components/ui/toast";
import { cn } from "../../lib/utils";
import { SkillMarkdownView } from "../skill-search/SkillMarkdownView";
import { WorkbenchApiError } from "../workbench/api";
import {
  deleteKnowledgePage,
  fetchKnowledgePage,
  isKnowledgeAbortError,
  previewKnowledgePage,
  refreshKnowledgePage,
  type KnowledgePageDetail,
  type KnowledgePagePreviewResponse,
} from "./api";
import { inspectUtcCron } from "./cronUtils";
import { downloadMarkdownFile, exportPageAsPdf } from "./pagePrintExport";

interface PageLoadState {
  readonly key: string;
  readonly detail: KnowledgePageDetail | null;
  readonly error: string | null;
}

interface DryRunState {
  readonly key: string;
  readonly running: boolean;
  readonly startedAt: number;
  readonly elapsedSec: number;
  readonly result: KnowledgePagePreviewResponse | null;
  readonly error: string | null;
  readonly viewMode: "diff" | "preview";
}

interface TocHeadingItem {
  readonly id: string;
  readonly level: 2 | 3;
  readonly text: string;
  readonly domIndex: number;
}

function stripInlineMarkdown(raw: string): string {
  return raw
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/gu, "$1")
    .replace(/`([^`\n]+)`/gu, "$1")
    .replace(/\*\*([^*\n]+)\*\*/gu, "$1")
    .replace(/__([^_\n]+)__/gu, "$1")
    .replace(/\*([^*\n]+)\*/gu, "$1")
    .trim();
}

function extractMarkdownToc(markdown: string): readonly TocHeadingItem[] {
  const lines = markdown.replace(/\r\n?/gu, "\n").split("\n");
  const items: TocHeadingItem[] = [];
  let inCodeFence = false;
  let headingDomIndex = 0;

  for (const line of lines) {
    if (/^```/u.test(line.trim())) {
      inCodeFence = !inCodeFence;
      continue;
    }
    if (inCodeFence) continue;
    const match = /^(#{1,4})\s+(.+)$/u.exec(line);
    if (!match?.[1] || !match[2]) continue;
    const level = Math.min(4, match[1].length);
    if (level >= 2) {
      if (level === 2 || level === 3) {
        const cleanText = stripInlineMarkdown(match[2].trim());
        if (cleanText.length > 0) {
          items.push({
            id: `toc-${String(headingDomIndex)}`,
            level,
            text: cleanText,
            domIndex: headingDomIndex,
          });
        }
      }
      headingDomIndex += 1;
    }
  }
  return items;
}

function formatTimestamp(iso: string | null): string {
  if (!iso) return "尚未刷新";
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return iso;
  const date = new Date(parsed);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${String(date.getFullYear())}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function formatCapacity(
  documentTokens: number | null,
  maxTokens: number | null,
  capacityRatio: number | null,
): string | null {
  if (documentTokens === null && maxTokens === null) return null;
  const used = documentTokens !== null ? documentTokens.toLocaleString() : "?";
  const limit = maxTokens !== null ? maxTokens.toLocaleString() : "?";
  const pct = capacityRatio !== null ? ` (${String(Math.round(capacityRatio * 100))}%)` : "";
  return `${used} / ${limit} tok${pct}`;
}

function describeTriggerSchedule(detail: KnowledgePageDetail): string {
  const trigger = detail.trigger;
  if (!trigger) return "按系统默认计划";
  if (trigger.refreshAfterConsolidation) return "记忆整合后自动刷新";
  if (trigger.refreshCron) {
    const info = inspectUtcCron(trigger.refreshCron);
    return info.valid ? `${info.description} (${trigger.refreshCron})` : trigger.refreshCron;
  }
  return "仅手动刷新";
}

function describeBudget(budget: string | null | undefined): string {
  if (budget === "low") return "低 (low)";
  if (budget === "mid") return "中 (mid)";
  if (budget === "high") return "高 (high)";
  return "默认";
}

function UnifiedDiffView({ diff }: { readonly diff: string }) {
  const lines = diff.split("\n");
  return (
    <div
      data-custom-page-preview-diff="true"
      className="max-h-80 overflow-auto rounded-md border border-border/60 bg-background font-mono text-xs leading-6"
    >
      {lines.map((line, index) => {
        const key = `${String(index)}:${line.slice(0, 24)}`;
        if (line.startsWith("@@")) {
          return (
            <div
              key={key}
              className="select-none bg-secondary/60 px-3 py-0.5 text-muted-foreground"
            >
              {line}
            </div>
          );
        }
        if (line.startsWith("+")) {
          return (
            <div
              key={key}
              className="whitespace-pre-wrap break-words bg-diff-addition/15 px-3 py-0.5 text-diff-addition-foreground"
            >
              {line}
            </div>
          );
        }
        if (line.startsWith("-")) {
          return (
            <div
              key={key}
              className="whitespace-pre-wrap break-words bg-diff-deletion/15 px-3 py-0.5 text-diff-deletion-foreground"
            >
              {line}
            </div>
          );
        }
        return (
          <div key={key} className="whitespace-pre-wrap break-words px-3 py-0.5 text-foreground/85">
            {line}
          </div>
        );
      })}
    </div>
  );
}

interface KnowledgePageViewerPaneProps {
  readonly environmentId: EnvironmentId;
  readonly bankId: string | null;
  readonly pageId: string | null;
  readonly reloadNonce: number;
  readonly pagesLoading: boolean;
  readonly pagesError: string | null;
  readonly onRetryPages: () => void;
  readonly onOpenEditPage: (detail: KnowledgePageDetail) => void;
  readonly onPageDeleted: (pageId: string) => void;
  readonly onPageRefreshed: () => void;
}

export function KnowledgePageViewerPane({
  environmentId,
  bankId,
  pageId,
  reloadNonce,
  pagesLoading,
  pagesError,
  onRetryPages,
  onOpenEditPage,
  onPageDeleted,
  onPageRefreshed,
}: KnowledgePageViewerPaneProps) {
  const [localReloadNonce, setLocalReloadNonce] = useState(0);
  const [loadState, setLoadState] = useState<PageLoadState | null>(null);
  const [paramsExpanded, setParamsExpanded] = useState(false);
  const [confirmDeleteKey, setConfirmDeleteKey] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [refreshNoticeState, setRefreshNoticeState] = useState<{
    readonly key: string;
    readonly text: string;
  } | null>(null);
  const [dryRunState, setDryRunState] = useState<DryRunState | null>(null);
  const [activeTocIndexState, setActiveTocIndexState] = useState<{
    readonly key: string;
    readonly index: number;
  } | null>(null);

  const dryRunAbortRef = useRef<{
    readonly key: string;
    readonly controller: AbortController;
  } | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const articleBodyRef = useRef<HTMLDivElement | null>(null);

  const pageKey = bankId && pageId ? `${environmentId}\0${bankId}\0${pageId}` : null;
  const requestKey = pageKey
    ? `${pageKey}\0${String(reloadNonce)}\0${String(localReloadNonce)}`
    : null;
  const confirmDelete = pageKey !== null && confirmDeleteKey === pageKey;
  const copied = pageKey !== null && copiedKey === pageKey;
  const refreshNotice =
    pageKey !== null && refreshNoticeState?.key === pageKey ? refreshNoticeState.text : null;
  const activeDryRun = pageKey !== null && dryRunState?.key === pageKey ? dryRunState : null;
  const dryRunning = activeDryRun?.running === true;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads selected Hindsight knowledge page detail when selection or refresh changes
  useEffect(() => {
    if (!requestKey || !bankId || !pageId) return;
    const controller = new AbortController();
    void fetchKnowledgePage({
      environmentId,
      bankId,
      pageId,
      signal: controller.signal,
    })
      .then((detail) => {
        if (controller.signal.aborted) return;
        setLoadState({ key: requestKey, detail, error: null });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted || isKnowledgeAbortError(error)) return;
        setLoadState({
          key: requestKey,
          detail: null,
          error: error instanceof WorkbenchApiError ? error.message : "读取知识页详情失败。",
        });
      });
    return () => {
      controller.abort();
    };
  }, [environmentId, bankId, pageId, requestKey]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- aborts any in-flight dry-run preview request and copy timer when switching pages or unmounting
  useEffect(() => {
    const currentKey = pageKey;
    return () => {
      if (dryRunAbortRef.current && dryRunAbortRef.current.key === currentKey) {
        dryRunAbortRef.current.controller.abort();
        dryRunAbortRef.current = null;
      }
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, [pageKey]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- updates live elapsed timer while dry-run preview request is in flight
  useEffect(() => {
    if (!dryRunning || !pageKey) return;
    const timer = window.setInterval(() => {
      setDryRunState((prev) => {
        if (!prev || prev.key !== pageKey || !prev.running) return prev;
        const elapsedSec = Math.max(1, Math.floor((Date.now() - prev.startedAt) / 1000));
        return elapsedSec === prev.elapsedSec ? prev : { ...prev, elapsedSec };
      });
    }, 500);
    return () => {
      window.clearInterval(timer);
    };
  }, [dryRunning, pageKey]);

  if (pagesLoading && !pageId) {
    return (
      <div className="flex flex-1 items-center justify-center gap-2 p-8 text-xs text-muted-foreground">
        <Spinner size="sm" aria-hidden="true" />
        <span>正在读取知识库…</span>
      </div>
    );
  }

  if (pagesError && !pageId) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
        <div role="alert" className="flex items-center gap-2 text-xs text-destructive">
          <AlertCircleIcon className="size-4 shrink-0" aria-hidden="true" />
          <span>{pagesError}</span>
        </div>
        <Button type="button" size="xs" variant="outline" onClick={onRetryPages}>
          重试
        </Button>
      </div>
    );
  }

  if (!bankId) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2 p-8 text-center">
        <BookOpenIcon className="size-7 text-muted-foreground/60" aria-hidden="true" />
        <p className="text-sm font-medium text-foreground">未选择记忆库</p>
        <p className="text-xs text-muted-foreground">
          可在顶部选择本机 Hindsight 记忆库，或在左栏直接编辑项目规则文件。
        </p>
      </div>
    );
  }

  if (!pageId) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2 p-8 text-center">
        <BookOpenIcon className="size-7 text-muted-foreground/60" aria-hidden="true" />
        <p className="text-sm font-medium text-foreground">当前记忆库暂无知识页</p>
        <p className="text-xs text-muted-foreground">点击左栏「+ 知识页」创建自定义知识页。</p>
      </div>
    );
  }

  const loading = loadState === null || loadState.key !== requestKey;
  const loadError = loadState?.key === requestKey ? loadState.error : null;
  const detail = loadState?.key === requestKey ? loadState.detail : null;

  const handleRefresh = async (mode: "delta" | "full", clearDryRun = false) => {
    if (!detail || !pageKey || refreshing) return;
    setRefreshing(true);
    setRefreshNoticeState(null);
    try {
      await refreshKnowledgePage({
        environmentId,
        bankId,
        pageId: detail.id,
        ...(detail.mentalModelId ? { mentalModelId: detail.mentalModelId } : {}),
        mode,
      });
      setRefreshing(false);
      if (clearDryRun) {
        setDryRunState(null);
      }
      const label =
        mode === "full"
          ? "已提交全量刷新，记忆引擎正在重生成正文。"
          : "已提交增量刷新，记忆引擎正在更新正文。";
      setRefreshNoticeState({ key: pageKey, text: label });
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: mode === "full" ? "已提交全量刷新" : "已提交增量刷新",
        }),
      );
      setLocalReloadNonce((n) => n + 1);
      onPageRefreshed();
    } catch (error: unknown) {
      setRefreshing(false);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "提交刷新失败",
          description: error instanceof Error ? error.message : "请稍后重试。",
        }),
      );
    }
  };

  const handleDryRun = async () => {
    if (!detail || !pageKey || dryRunning) return;
    dryRunAbortRef.current?.controller.abort();
    const controller = new AbortController();
    dryRunAbortRef.current = { key: pageKey, controller };
    const startedAt = Date.now();
    setDryRunState({
      key: pageKey,
      running: true,
      startedAt,
      elapsedSec: 0,
      result: null,
      error: null,
      viewMode: "diff",
    });

    try {
      const result = await previewKnowledgePage({
        environmentId,
        bankId,
        pageId: detail.id,
        ...(detail.mentalModelId ? { mentalModelId: detail.mentalModelId } : {}),
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      dryRunAbortRef.current = null;
      setDryRunState({
        key: pageKey,
        running: false,
        startedAt,
        elapsedSec: Math.max(1, Math.floor((Date.now() - startedAt) / 1000)),
        result,
        error: null,
        viewMode: result.diff.trim().length > 0 ? "diff" : "preview",
      });
    } catch (error: unknown) {
      if (controller.signal.aborted || isKnowledgeAbortError(error)) return;
      dryRunAbortRef.current = null;
      setDryRunState({
        key: pageKey,
        running: false,
        startedAt,
        elapsedSec: Math.max(1, Math.floor((Date.now() - startedAt) / 1000)),
        result: null,
        error: error instanceof WorkbenchApiError ? error.message : "试刷预览失败，请稍后重试。",
        viewMode: "diff",
      });
    }
  };

  const handleStopDryRun = () => {
    dryRunAbortRef.current?.controller.abort();
    dryRunAbortRef.current = null;
    setDryRunState(null);
  };

  const handleCopyMarkdown = async (markdown: string) => {
    if (!pageKey || !markdown) return;
    try {
      await navigator.clipboard.writeText(markdown);
      setCopiedKey(pageKey);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedKey((prev) => (prev === pageKey ? null : prev));
        copyTimerRef.current = null;
      }, 2000);
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: "已复制 Markdown 正文",
        }),
      );
    } catch {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "复制失败，请检查剪贴板权限",
        }),
      );
    }
  };

  const handleDelete = async () => {
    if (!detail || detail.isSystem || deleting) return;
    setDeleting(true);
    try {
      await deleteKnowledgePage({
        environmentId,
        bankId,
        pageId: detail.id,
        name: detail.name,
      });
      setDeleting(false);
      setConfirmDeleteKey(null);
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: `已删除「${detail.name}」`,
        }),
      );
      onPageDeleted(detail.id);
    } catch (error: unknown) {
      setDeleting(false);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "删除知识页失败",
          description: error instanceof Error ? error.message : "请稍后重试。",
        }),
      );
    }
  };

  if (loading) {
    return (
      <div className="flex flex-1 items-center justify-center gap-2 p-8 text-xs text-muted-foreground">
        <Spinner size="sm" aria-hidden="true" />
        <span>正在读取知识页…</span>
      </div>
    );
  }

  if (loadError || !detail) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
        <div role="alert" className="flex items-center gap-2 text-xs text-destructive">
          <AlertCircleIcon className="size-4 shrink-0" aria-hidden="true" />
          <span>{loadError ?? "知识页不存在。"}</span>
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

  const capacityText = formatCapacity(
    detail.documentTokens,
    detail.maxTokens,
    detail.capacityRatio,
  );
  const capacityPercent =
    detail.capacityRatio !== null
      ? Math.max(2, Math.min(100, Math.round(detail.capacityRatio * 100)))
      : 0;
  const canRefresh = detail.mentalModelId !== null;
  const bodyMarkdown = (detail.body || detail.markdown).trim();
  const fullCronInfo = detail.trigger?.fullRefreshCron
    ? inspectUtcCron(detail.trigger.fullRefreshCron)
    : null;
  const breadcrumbs = detail.folderPath
    ? detail.folderPath.split("/").filter((part) => part.length > 0)
    : [];
  const tocItems = extractMarkdownToc(bodyMarkdown);
  const showToc = tocItems.length >= 2;
  const activeTocIndex =
    pageKey !== null && activeTocIndexState?.key === pageKey
      ? activeTocIndexState.index
      : (tocItems[0]?.domIndex ?? 0);

  const handleTocClick = (domIndex: number) => {
    const headings = articleBodyRef.current?.querySelectorAll("h2, h3");
    const target = headings?.[domIndex];
    if (target instanceof HTMLElement) {
      target.scrollIntoView({ behavior: "smooth", block: "start" });
    }
    if (pageKey) {
      setActiveTocIndexState({ key: pageKey, index: domIndex });
    }
  };

  const handleBodyScroll = () => {
    if (!showToc || !pageKey) return;
    const container = scrollContainerRef.current;
    const headings = articleBodyRef.current?.querySelectorAll("h2, h3");
    if (!container || !headings || headings.length === 0) return;
    const topThreshold = container.getBoundingClientRect().top + 96;
    let current = tocItems[0]?.domIndex ?? 0;
    for (const item of tocItems) {
      const el = headings[item.domIndex];
      if (el && el.getBoundingClientRect().top <= topThreshold) {
        current = item.domIndex;
      }
    }
    setActiveTocIndexState((prev) =>
      prev?.key === pageKey && prev.index === current ? prev : { key: pageKey, index: current },
    );
  };

  const dryRunResult = activeDryRun?.result ?? null;
  const dryRunCapacityText = dryRunResult
    ? formatCapacity(
        dryRunResult.documentTokens,
        dryRunResult.maxTokens,
        dryRunResult.capacityRatio,
      )
    : null;

  return (
    <div data-knowledge-page-viewer="true" className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="shrink-0 border-b border-border/70 bg-card/30 px-5 py-3.5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1 space-y-2">
            <div className="flex flex-wrap items-center gap-1 text-2xs text-muted-foreground">
              <FolderIcon className="size-3 shrink-0" aria-hidden="true" />
              {breadcrumbs.length > 0 ? (
                breadcrumbs.map((segment, index) => (
                  <span key={`${String(index)}:${segment}`} className="flex items-center gap-1">
                    {index > 0 ? (
                      <ChevronRightIcon className="size-3 opacity-60" aria-hidden="true" />
                    ) : null}
                    <span>{segment}</span>
                  </span>
                ))
              ) : (
                <span>根目录</span>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <h2 className="truncate text-lg font-semibold tracking-tight text-foreground">
                {detail.name}
              </h2>
              <Badge variant={detail.isSystem ? "outline" : "info"} size="sm">
                {detail.isSystem
                  ? detail.systemKind === "initiative"
                    ? "倡议只读"
                    : "内置只读"
                  : "自定义"}
              </Badge>
              {detail.isStale ? (
                <Badge variant="warning" size="sm">
                  待刷新
                </Badge>
              ) : null}
              {detail.lastRefreshFailedAt ? (
                <Badge variant="error" size="sm">
                  上次刷新失败
                </Badge>
              ) : null}
            </div>

            <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-2xs text-muted-foreground">
              <span className="tabular-nums">刷新于 {formatTimestamp(detail.lastRefreshedAt)}</span>

              {capacityText ? (
                <div data-knowledge-capacity-bar="true" className="flex items-center gap-2">
                  <div className="h-1.5 w-24 overflow-hidden rounded-full bg-muted">
                    <div
                      className={cn(
                        "h-full rounded-full transition-all",
                        detail.capacityLevel === "critical"
                          ? "bg-destructive"
                          : detail.capacityLevel === "warning"
                            ? "bg-warning"
                            : "bg-primary/70",
                      )}
                      style={{ width: `${String(capacityPercent)}%` }}
                    />
                  </div>
                  <Badge
                    variant={
                      detail.capacityLevel === "critical"
                        ? "error"
                        : detail.capacityLevel === "warning"
                          ? "warning"
                          : "secondary"
                    }
                    size="sm"
                    data-knowledge-capacity-badge="true"
                  >
                    <span className="tabular-nums">{capacityText}</span>
                  </Badge>
                </div>
              ) : null}

              {detail.tags.length > 0 ? (
                <div className="flex flex-wrap items-center gap-1">
                  {detail.tags.map((tag) => (
                    <Badge key={tag} variant="outline" size="sm">
                      {tag}
                    </Badge>
                  ))}
                </div>
              ) : null}
            </div>
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            {canRefresh ? (
              dryRunning ? (
                <div className="flex items-center gap-1">
                  <Button
                    type="button"
                    size="xs"
                    variant="secondary"
                    disabled
                    data-knowledge-dry-run-btn="true"
                  >
                    <Spinner size="xs" aria-hidden="true" />
                    <span className="tabular-nums">
                      试刷中
                      {activeDryRun && activeDryRun.elapsedSec > 0
                        ? ` ${String(activeDryRun.elapsedSec)}s`
                        : "…"}
                    </span>
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    data-knowledge-dry-run-stop-btn="true"
                    onClick={handleStopDryRun}
                  >
                    <SquareIcon className="size-3" aria-hidden="true" />
                    <span>停止</span>
                  </Button>
                </div>
              ) : (
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={refreshing}
                  data-knowledge-dry-run-btn="true"
                  onClick={() => void handleDryRun()}
                >
                  <FlaskConicalIcon className="size-3.5" aria-hidden="true" />
                  <span>试刷预览</span>
                </Button>
              )
            ) : null}

            {canRefresh ? (
              <Menu>
                <MenuTrigger
                  render={
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={refreshing}
                      data-knowledge-refresh-menu-btn="true"
                    >
                      {refreshing ? (
                        <Spinner size="xs" aria-hidden="true" />
                      ) : (
                        <RefreshCwIcon className="size-3.5" aria-hidden="true" />
                      )}
                      <span>刷新正文</span>
                    </Button>
                  }
                />
                <MenuPopup align="end">
                  <MenuItem
                    data-knowledge-refresh-delta="true"
                    disabled={refreshing}
                    onClick={() => void handleRefresh("delta")}
                  >
                    <div className="flex flex-col">
                      <span className="text-xs font-medium">增量刷新</span>
                      <span className="text-2xs text-muted-foreground">按最新记忆增量更新正文</span>
                    </div>
                  </MenuItem>
                  <MenuItem
                    data-knowledge-refresh-full="true"
                    disabled={refreshing}
                    onClick={() => void handleRefresh("full")}
                  >
                    <div className="flex flex-col">
                      <span className="text-xs font-medium">全量刷新</span>
                      <span className="text-2xs text-muted-foreground">
                        按全部记忆从头重生成正文
                      </span>
                    </div>
                  </MenuItem>
                </MenuPopup>
              </Menu>
            ) : null}

            {!detail.isSystem ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                data-knowledge-edit-page-btn="true"
                onClick={() => onOpenEditPage(detail)}
              >
                <SlidersHorizontalIcon className="size-3.5" aria-hidden="true" />
                <span>配置参数</span>
              </Button>
            ) : null}

            <Menu>
              <MenuTrigger
                render={
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={bodyMarkdown.length === 0}
                    data-knowledge-export-menu-btn="true"
                  >
                    {copied ? (
                      <CheckIcon className="size-3.5 text-success-foreground" aria-hidden="true" />
                    ) : (
                      <DownloadIcon className="size-3.5" aria-hidden="true" />
                    )}
                    <span>{copied ? "已复制" : "导出"}</span>
                  </Button>
                }
              />
              <MenuPopup align="end">
                <MenuItem
                  data-knowledge-copy-md="true"
                  onClick={() => void handleCopyMarkdown(bodyMarkdown)}
                >
                  <CopyIcon className="size-3.5" aria-hidden="true" />
                  <span>复制 Markdown</span>
                </MenuItem>
                <MenuItem
                  data-knowledge-download-md="true"
                  onClick={() => downloadMarkdownFile(detail.name, bodyMarkdown)}
                >
                  <FileDownIcon className="size-3.5" aria-hidden="true" />
                  <span>下载 Markdown (.md)</span>
                </MenuItem>
                <MenuSeparator />
                <MenuItem
                  data-knowledge-export-pdf="true"
                  onClick={() =>
                    exportPageAsPdf({
                      title: detail.name,
                      updatedAt: formatTimestamp(detail.lastRefreshedAt),
                      markdown: bodyMarkdown,
                    })
                  }
                >
                  <PrinterIcon className="size-3.5" aria-hidden="true" />
                  <span>导出 PDF</span>
                </MenuItem>
              </MenuPopup>
            </Menu>

            {!detail.isSystem ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={deleting}
                data-knowledge-delete-page-btn="true"
                onClick={() => setConfirmDeleteKey(pageKey)}
              >
                <Trash2Icon className="size-3.5" aria-hidden="true" />
                <span>删除</span>
              </Button>
            ) : null}
          </div>
        </div>
      </div>

      {confirmDelete && !detail.isSystem ? (
        <div
          data-knowledge-delete-confirm-bar="true"
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-destructive/30 bg-destructive/10 px-5 py-2 text-xs text-destructive"
        >
          <span>确认删除「{detail.name}」？此操作不可撤销。</span>
          <div className="flex shrink-0 items-center gap-1.5">
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={deleting}
              onClick={() => setConfirmDeleteKey(null)}
            >
              取消
            </Button>
            <Button
              type="button"
              size="xs"
              variant="destructive"
              disabled={deleting}
              data-knowledge-delete-confirm-btn="true"
              onClick={() => void handleDelete()}
            >
              {deleting ? <Spinner size="xs" aria-hidden="true" /> : null}
              <span>确认删除</span>
            </Button>
          </div>
        </div>
      ) : null}

      {refreshNotice ? (
        <div
          role="status"
          data-knowledge-refresh-notice="true"
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border/60 bg-info/10 px-5 py-1.5 text-xs text-info-foreground"
        >
          <span>{refreshNotice}</span>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            onClick={() => setLocalReloadNonce((n) => n + 1)}
          >
            重新读取
          </Button>
        </div>
      ) : null}

      <div className="shrink-0 border-b border-border/60 bg-muted/15 px-5 py-2">
        <button
          type="button"
          data-knowledge-params-toggle="true"
          aria-expanded={paramsExpanded}
          onClick={() => setParamsExpanded((prev) => !prev)}
          className="flex w-full cursor-pointer items-center justify-between gap-2 text-xs text-muted-foreground hover:text-foreground"
        >
          <span className="flex items-center gap-1.5 font-medium">
            {paramsExpanded ? (
              <ChevronDownIcon className="size-3.5" aria-hidden="true" />
            ) : (
              <ChevronRightIcon className="size-3.5" aria-hidden="true" />
            )}
            <span>页面元信息与刷新配置</span>
          </span>
          <span className="truncate text-2xs">
            {detail.tags.length > 0 ? `${String(detail.tags.length)} 个标签` : "无标签"} ·{" "}
            {describeTriggerSchedule(detail)}
          </span>
        </button>

        {paramsExpanded ? (
          <div
            data-knowledge-params-panel="true"
            className="mt-2.5 grid grid-cols-1 gap-2.5 border-t border-border/50 pt-2.5 text-xs sm:grid-cols-2 lg:grid-cols-3"
          >
            <div className="rounded-lg border border-border/60 bg-card/80 p-3 sm:col-span-2 lg:col-span-3">
              <div className="text-2xs font-medium text-muted-foreground">源查询</div>
              <p className="mt-1 whitespace-pre-wrap break-words leading-relaxed text-foreground">
                {detail.sourceQuery || "未配置"}
              </p>
            </div>

            {!detail.isSystem ? (
              <div className="rounded-lg border border-border/60 bg-card/80 p-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-2xs font-medium text-muted-foreground">自动查阅场景</span>
                  {detail.globalConsult ? (
                    <Badge variant="secondary" size="sm">
                      已同步全局提示
                    </Badge>
                  ) : null}
                </div>
                <p className="mt-1 break-words text-foreground">
                  {detail.consultScenario || "未配置"}
                </p>
              </div>
            ) : null}

            <div className="rounded-lg border border-border/60 bg-card/80 p-3">
              <div className="text-2xs font-medium text-muted-foreground">刷新计划</div>
              <p className="mt-1 text-foreground">{describeTriggerSchedule(detail)}</p>
              <p className="mt-1 text-2xs text-muted-foreground">
                定期全量：
                {detail.trigger?.fullRefreshCron
                  ? fullCronInfo?.valid
                    ? `${fullCronInfo.description} (${detail.trigger.fullRefreshCron})`
                    : detail.trigger.fullRefreshCron
                  : "未启用"}
              </p>
              <p className="mt-0.5 text-2xs text-muted-foreground">
                模式：{detail.trigger?.mode === "full" ? "全量重写 (full)" : "增量更新 (delta)"} ·
                预算：{describeBudget(detail.trigger?.budget)}
              </p>
            </div>

            <div className="rounded-lg border border-border/60 bg-card/80 p-3">
              <div className="text-2xs font-medium text-muted-foreground">标签、过滤与 Schema</div>
              <div className="mt-1 flex flex-wrap items-center gap-1">
                {detail.tags.length > 0 ? (
                  detail.tags.map((tag) => (
                    <Badge key={tag} variant="outline" size="sm">
                      {tag}
                    </Badge>
                  ))
                ) : (
                  <span className="text-muted-foreground">未限定标签</span>
                )}
              </div>
              <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-2xs text-muted-foreground">
                <span>匹配：{detail.trigger?.tagsMatch ?? "all"}</span>
                {detail.trigger?.tagGroups && detail.trigger.tagGroups.length > 0 ? (
                  <Badge variant="info" size="sm">
                    tagGroups ({String(detail.trigger.tagGroups.length)})
                  </Badge>
                ) : null}
                {detail.trigger?.responseSchema ? (
                  <Badge variant="info" size="sm">
                    <FileCode2Icon className="size-3" aria-hidden="true" />
                    <span>responseSchema</span>
                  </Badge>
                ) : null}
              </div>
            </div>
          </div>
        ) : null}
      </div>

      <div
        ref={scrollContainerRef}
        onScroll={handleBodyScroll}
        data-knowledge-page-body="true"
        className="min-h-0 flex-1 overflow-y-auto scrollbar-gutter-both"
      >
        <div
          className={cn(
            "mx-auto flex w-full items-start gap-8 px-6 py-6",
            showToc ? "max-w-6xl" : "max-w-4xl",
          )}
        >
          <div className={cn("min-w-0 flex-1 space-y-5", showToc ? "max-w-3xl" : "w-full")}>
            {activeDryRun ? (
              <section
                data-knowledge-dry-run-panel="true"
                className="space-y-3 rounded-xl border border-primary/25 bg-card p-4 shadow-xs"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <FlaskConicalIcon className="size-4 text-primary" aria-hidden="true" />
                    <span className="text-xs font-semibold text-foreground">
                      试刷预览（不会修改线上正文）
                    </span>
                    {dryRunResult?.basedOnCount !== null &&
                    dryRunResult?.basedOnCount !== undefined ? (
                      <Badge variant="secondary" size="sm" data-knowledge-dry-run-based-on="true">
                        命中 {String(dryRunResult.basedOnCount)} 条记忆
                      </Badge>
                    ) : null}
                    {dryRunCapacityText && dryRunResult ? (
                      <Badge
                        variant={
                          dryRunResult.capacityLevel === "critical"
                            ? "error"
                            : dryRunResult.capacityLevel === "warning"
                              ? "warning"
                              : "secondary"
                        }
                        size="sm"
                      >
                        <span className="tabular-nums">预估 {dryRunCapacityText}</span>
                      </Badge>
                    ) : null}
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    {dryRunResult && !dryRunning ? (
                      <Button
                        type="button"
                        size="xs"
                        variant="default"
                        disabled={refreshing}
                        data-knowledge-dry-run-apply-btn="true"
                        onClick={() => void handleRefresh("delta", true)}
                      >
                        {refreshing ? (
                          <Spinner size="xs" aria-hidden="true" />
                        ) : (
                          <RefreshCwIcon className="size-3.5" aria-hidden="true" />
                        )}
                        <span>应用并正式刷新</span>
                      </Button>
                    ) : null}
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost"
                      aria-label="关闭试刷预览"
                      onClick={handleStopDryRun}
                    >
                      <XIcon className="size-3.5" />
                    </Button>
                  </div>
                </div>

                {dryRunning ? (
                  <div className="flex items-center gap-2 rounded-md border border-border/60 bg-muted/30 px-3 py-4 text-xs text-muted-foreground">
                    <Spinner size="xs" aria-hidden="true" />
                    <span className="tabular-nums">
                      正在调用 Hindsight 执行预演刷新
                      {activeDryRun.elapsedSec > 0
                        ? `（已耗时 ${String(activeDryRun.elapsedSec)} 秒）`
                        : "…"}
                    </span>
                  </div>
                ) : activeDryRun.error ? (
                  <div
                    role="alert"
                    className="flex items-start gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
                  >
                    <AlertCircleIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                    <span>{activeDryRun.error}</span>
                  </div>
                ) : dryRunResult ? (
                  <div className="space-y-3">
                    {dryRunResult.warnings.length > 0 ? (
                      <div className="space-y-1">
                        {dryRunResult.warnings.map((warning) => (
                          <div
                            key={warning}
                            className="rounded-md border border-warning/30 bg-warning/15 px-3 py-1.5 text-xs text-warning-foreground"
                          >
                            {warning}
                          </div>
                        ))}
                      </div>
                    ) : null}

                    <div className="flex items-center gap-1 border-b border-border/60 pb-2">
                      <button
                        type="button"
                        data-knowledge-dry-run-tab="diff"
                        aria-pressed={activeDryRun.viewMode === "diff"}
                        onClick={() =>
                          setDryRunState((prev) => (prev ? { ...prev, viewMode: "diff" } : prev))
                        }
                        className={cn(
                          "cursor-pointer rounded-md px-2.5 py-1 text-xs font-medium transition-colors",
                          activeDryRun.viewMode === "diff"
                            ? "bg-accent text-accent-foreground"
                            : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
                        )}
                      >
                        Diff 对比
                      </button>
                      <button
                        type="button"
                        data-knowledge-dry-run-tab="preview"
                        aria-pressed={activeDryRun.viewMode === "preview"}
                        onClick={() =>
                          setDryRunState((prev) => (prev ? { ...prev, viewMode: "preview" } : prev))
                        }
                        className={cn(
                          "cursor-pointer rounded-md px-2.5 py-1 text-xs font-medium transition-colors",
                          activeDryRun.viewMode === "preview"
                            ? "bg-accent text-accent-foreground"
                            : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
                        )}
                      >
                        新正文全文预览
                      </button>
                    </div>

                    {activeDryRun.viewMode === "diff" ? (
                      dryRunResult.diff.trim().length > 0 ? (
                        <UnifiedDiffView diff={dryRunResult.diff} />
                      ) : (
                        <div className="rounded-md border border-border/60 bg-muted/20 px-3 py-3 text-xs text-muted-foreground">
                          正文无变化
                        </div>
                      )
                    ) : (
                      <div
                        data-knowledge-dry-run-preview-body="true"
                        className="max-h-96 overflow-y-auto rounded-md border border-border/60 bg-background p-4"
                      >
                        {dryRunResult.candidateContent.trim().length > 0 ? (
                          <SkillMarkdownView markdown={dryRunResult.candidateContent} />
                        ) : (
                          <span className="text-xs text-muted-foreground">预演未生成正文内容</span>
                        )}
                      </div>
                    )}
                  </div>
                ) : null}
              </section>
            ) : null}

            {bodyMarkdown.length > 0 ? (
              <article ref={articleBodyRef} className="min-w-0">
                <SkillMarkdownView markdown={bodyMarkdown} />
              </article>
            ) : (
              <div className="flex flex-col items-center justify-center gap-2 py-12 text-center text-xs text-muted-foreground">
                <span>正文尚未生成，等待记忆引擎刷新或点击右上角「刷新正文」。</span>
              </div>
            )}
          </div>

          {showToc ? (
            <aside
              data-knowledge-toc="true"
              aria-label="文章目录"
              className="sticky top-6 hidden w-56 shrink-0 xl:block"
            >
              <div className="space-y-2 border-l border-border/70 pl-3">
                <div className="flex items-center gap-1.5 text-2xs font-semibold text-muted-foreground">
                  <ListTreeIcon className="size-3.5" aria-hidden="true" />
                  <span>目录大纲</span>
                </div>
                <nav className="space-y-1">
                  {tocItems.map((item) => {
                    const isActive = activeTocIndex === item.domIndex;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        data-knowledge-toc-item={item.id}
                        aria-current={isActive ? "location" : undefined}
                        onClick={() => handleTocClick(item.domIndex)}
                        className={cn(
                          "block w-full cursor-pointer truncate rounded px-1.5 py-0.5 text-left text-xs transition-colors",
                          item.level === 3 ? "pl-4 text-2xs" : "",
                          isActive
                            ? "bg-accent/80 font-medium text-accent-foreground"
                            : "text-muted-foreground hover:bg-muted/50 hover:text-foreground",
                        )}
                      >
                        {item.text}
                      </button>
                    );
                  })}
                </nav>
              </div>
            </aside>
          ) : null}
        </div>
      </div>
    </div>
  );
}
