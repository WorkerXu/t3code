/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom workbench knowledge page viewer pane */
import type { EnvironmentId } from "@t3tools/contracts";
import {
  AlertCircleIcon,
  BookOpenIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  FolderIcon,
  RefreshCwIcon,
  SlidersHorizontalIcon,
  Trash2Icon,
} from "lucide-react";
import { useEffect, useState } from "react";

import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../../components/ui/menu";
import { Spinner } from "../../components/ui/spinner";
import { stackedThreadToast, toastManager } from "../../components/ui/toast";
import { SkillMarkdownView } from "../skill-search/SkillMarkdownView";
import { WorkbenchApiError } from "../workbench/api";
import {
  deleteKnowledgePage,
  fetchKnowledgePage,
  isKnowledgeAbortError,
  refreshKnowledgePage,
  type KnowledgePageDetail,
} from "./api";
import { inspectUtcCron } from "./cronUtils";

interface PageLoadState {
  readonly key: string;
  readonly detail: KnowledgePageDetail | null;
  readonly error: string | null;
}

function formatTimestamp(iso: string | null): string {
  if (!iso) return "尚未刷新";
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return iso;
  const date = new Date(parsed);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${String(date.getFullYear())}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function formatCapacity(detail: KnowledgePageDetail): string | null {
  if (detail.documentTokens === null && detail.maxTokens === null) return null;
  const used = detail.documentTokens !== null ? detail.documentTokens.toLocaleString() : "?";
  const limit = detail.maxTokens !== null ? detail.maxTokens.toLocaleString() : "?";
  const pct =
    detail.capacityRatio !== null ? ` (${String(Math.round(detail.capacityRatio * 100))}%)` : "";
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
  const [refreshNoticeState, setRefreshNoticeState] = useState<{
    readonly key: string;
    readonly text: string;
  } | null>(null);

  const pageKey = bankId && pageId ? `${environmentId}\0${bankId}\0${pageId}` : null;
  const requestKey = pageKey
    ? `${pageKey}\0${String(reloadNonce)}\0${String(localReloadNonce)}`
    : null;
  const confirmDelete = pageKey !== null && confirmDeleteKey === pageKey;
  const refreshNotice =
    pageKey !== null && refreshNoticeState?.key === pageKey ? refreshNoticeState.text : null;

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

  const handleRefresh = async (mode: "delta" | "full") => {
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

  const capacityText = formatCapacity(detail);
  const canRefresh = detail.mentalModelId !== null;
  const bodyMarkdown = (detail.body || detail.markdown).trim();
  const fullCronInfo = detail.trigger?.fullRefreshCron
    ? inspectUtcCron(detail.trigger.fullRefreshCron)
    : null;

  return (
    <div data-knowledge-page-viewer="true" className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border/70 px-4 py-2.5">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <h2 className="truncate text-sm font-semibold text-foreground">{detail.name}</h2>
          {detail.folderPath ? (
            <Badge variant="secondary" size="sm">
              <FolderIcon className="size-3" aria-hidden="true" />
              <span>{detail.folderPath}</span>
            </Badge>
          ) : null}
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
          {capacityText ? (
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
              {capacityText}
            </Badge>
          ) : null}
          <span className="text-2xs tabular-nums text-muted-foreground">
            刷新于 {formatTimestamp(detail.lastRefreshedAt)}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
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
                    <span className="text-2xs text-muted-foreground">按全部记忆从头重生成正文</span>
                  </div>
                </MenuItem>
              </MenuPopup>
            </Menu>
          ) : null}

          {!detail.isSystem ? (
            <>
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
            </>
          ) : null}
        </div>
      </div>

      {confirmDelete && !detail.isSystem ? (
        <div
          data-knowledge-delete-confirm-bar="true"
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-destructive/30 bg-destructive/10 px-4 py-2 text-xs text-destructive"
        >
          <span>确认删除「{detail.name}」？此操作不可撤销。</span>
          <div className="flex items-center gap-1.5">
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
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border/60 bg-info/10 px-4 py-1.5 text-xs text-info-foreground"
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

      <div className="shrink-0 border-b border-border/60 bg-muted/15 px-4 py-1.5">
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
            <span>页面参数</span>
          </span>
          <span className="truncate text-2xs">
            {detail.tags.length > 0 ? `${String(detail.tags.length)} 个标签` : "无标签"} ·{" "}
            {describeTriggerSchedule(detail)}
          </span>
        </button>

        {paramsExpanded ? (
          <dl
            data-knowledge-params-panel="true"
            className="mt-2 grid grid-cols-1 gap-x-4 gap-y-2 border-t border-border/50 pt-2 text-xs sm:grid-cols-2"
          >
            <div className="sm:col-span-2">
              <dt className="text-2xs font-medium text-muted-foreground">源查询</dt>
              <dd className="mt-0.5 whitespace-pre-wrap break-words text-foreground">
                {detail.sourceQuery || "未配置"}
              </dd>
            </div>
            {!detail.isSystem ? (
              <div className="sm:col-span-2">
                <dt className="text-2xs font-medium text-muted-foreground">自动查阅场景</dt>
                <dd className="mt-0.5 flex flex-wrap items-center gap-1.5 text-foreground">
                  <span>{detail.consultScenario || "未配置"}</span>
                  {detail.globalConsult ? (
                    <Badge variant="secondary" size="sm">
                      已同步全局提示
                    </Badge>
                  ) : null}
                </dd>
              </div>
            ) : null}
            <div>
              <dt className="text-2xs font-medium text-muted-foreground">刷新计划</dt>
              <dd className="mt-0.5 text-foreground">{describeTriggerSchedule(detail)}</dd>
              {detail.trigger?.fullRefreshCron ? (
                <dd className="mt-0.5 text-2xs text-muted-foreground">
                  全量刷新：
                  {fullCronInfo?.valid
                    ? `${fullCronInfo.description} (${detail.trigger.fullRefreshCron})`
                    : detail.trigger.fullRefreshCron}
                </dd>
              ) : null}
            </div>
            <div>
              <dt className="text-2xs font-medium text-muted-foreground">容量与标签</dt>
              <dd className="mt-0.5 text-foreground">{capacityText ?? "按默认上限"}</dd>
              {detail.tags.length > 0 ? (
                <dd className="mt-1 flex flex-wrap gap-1">
                  {detail.tags.map((tag) => (
                    <Badge key={tag} variant="outline" size="sm">
                      {tag}
                    </Badge>
                  ))}
                </dd>
              ) : null}
            </div>
          </dl>
        ) : null}
      </div>

      <div
        data-knowledge-page-body="true"
        className="min-h-0 flex-1 overflow-y-auto p-5 scrollbar-gutter-both"
      >
        {bodyMarkdown.length > 0 ? (
          <div className="mx-auto max-w-4xl">
            <SkillMarkdownView markdown={bodyMarkdown} />
          </div>
        ) : (
          <div className="flex flex-col items-center justify-center gap-2 py-12 text-center text-xs text-muted-foreground">
            <span>正文尚未生成，等待记忆引擎刷新或点击右上角「刷新正文」。</span>
          </div>
        )}
      </div>
    </div>
  );
}
