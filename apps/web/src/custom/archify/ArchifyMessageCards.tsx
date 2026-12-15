/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom Archify inline message cards */
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { workspaceRelativeFilePath } from "@t3tools/shared/path";
import {
  BookOpenTextIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  LibraryBigIcon,
  Maximize2Icon,
  NetworkIcon,
  PanelRightOpenIcon,
} from "lucide-react";
import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";

import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { Spinner } from "../../components/ui/spinner";
import { stackedThreadToast, toastManager } from "../../components/ui/toast";
import { composerTargetKey } from "../../composerDraftStore";
import { cn } from "../../lib/utils";
import { useRightPanelStore } from "../../rightPanelStore";
import {
  WorkbenchApiError,
  saveArchifyToLibrary,
  type ArchifyProbeItem,
  type ArchifyViewResponse,
} from "../workbench/api";
import { ArchifyViewer } from "./ArchifyViewer";
import { ArchifyViewerDialog } from "./ArchifyViewerDialog";
import { getCachedArchifyProbe, probeArchifyFileBatch } from "./probeBatcher";

const HTML_FILE_RE = /\.html?$/iu;
const DEFAULT_CARD_HEIGHT = 540;
const MIN_CARD_HEIGHT = 320;
const MAX_CARD_HEIGHT = 900;
const KEYBOARD_RESIZE_STEP = 40;
const LAZY_OBSERVER_ROOT_MARGIN = "200px";

interface FileLinkMetaLike {
  readonly filePath: string;
}

export interface ArchifyMessageCardsProps {
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef;
  readonly cwd?: string | undefined;
  readonly paths: readonly string[];
  readonly workspaceMutationId?: string | null | undefined;
}

function clampCardHeight(height: number): number {
  return Math.min(MAX_CARD_HEIGHT, Math.max(MIN_CARD_HEIGHT, Math.round(height)));
}

function baseFileName(rawPath: string): string {
  const normalized = rawPath.replaceAll("\\", "/");
  return normalized.split("/").at(-1) || rawPath;
}

function findSourceOffset(sourceText: string | undefined, token: string, filePath: string): number {
  if (!sourceText) return Number.POSITIVE_INFINITY;
  const tokenIdx = token ? sourceText.indexOf(token) : -1;
  if (tokenIdx >= 0) return tokenIdx;
  const pathIdx = sourceText.indexOf(filePath);
  if (pathIdx >= 0) return pathIdx;
  const nameIdx = sourceText.indexOf(baseFileName(filePath));
  return nameIdx >= 0 ? nameIdx : Number.POSITIVE_INFINITY;
}

/**
 * Extracts deduplicated local `.html` / `.htm` file paths from `resolveFileLinkSources`
 * maps, preserving reading order in the message.
 */
export function collectArchifyHtmlPaths(
  markdownFileLinkMetaByHref: ReadonlyMap<string, FileLinkMetaLike>,
  inlineCodeFileLinkMetaByText: ReadonlyMap<string, FileLinkMetaLike>,
  sourceText?: string,
): readonly string[] {
  const candidatesByPath = new Map<
    string,
    { readonly path: string; readonly offset: number; readonly order: number }
  >();
  let order = 0;

  const record = (token: string, meta: FileLinkMetaLike) => {
    const filePath = meta.filePath.trim();
    if (!filePath || !HTML_FILE_RE.test(filePath)) return;
    const offset = findSourceOffset(sourceText, token, filePath);
    const existing = candidatesByPath.get(filePath);
    if (!existing) {
      candidatesByPath.set(filePath, { path: filePath, offset, order });
      order += 1;
      return;
    }
    if (offset < existing.offset) {
      candidatesByPath.set(filePath, {
        path: filePath,
        offset,
        order: existing.order,
      });
    }
  };

  for (const [href, meta] of markdownFileLinkMetaByHref.entries()) {
    record(href, meta);
  }
  for (const [span, meta] of inlineCodeFileLinkMetaByText.entries()) {
    record(span, meta);
  }

  if (candidatesByPath.size === 0) return [];
  const entries = [...candidatesByPath.values()];
  if (sourceText) {
    entries.sort((left, right) => left.offset - right.offset || left.order - right.order);
  }
  return entries.map((entry) => entry.path);
}

function archifyCardTitle(item: ArchifyProbeItem, loadedView: ArchifyViewResponse | null): string {
  const viewTitle = loadedView?.title.trim();
  if (viewTitle) return viewTitle;
  const probeTitle = item.title?.trim();
  if (probeTitle) return probeTitle;
  return baseFileName(item.resolvedPath ?? item.path);
}

function archifyTypeLabel(item: ArchifyProbeItem, loadedView: ArchifyViewResponse | null): string {
  const kind = loadedView?.kind ?? item.kind;
  if (kind === "explainer") return "说明页";
  const diagramType = (loadedView?.diagramType || item.diagramType || "").trim().toLowerCase();
  switch (diagramType) {
    case "architecture":
      return "架构图";
    case "workflow":
      return "流程图";
    case "sequence":
      return "时序图";
    case "dataflow":
    case "data-flow":
      return "数据流图";
    case "lifecycle":
    case "state":
      return "生命周期图";
    case "erd":
      return "ER 图";
    case "tree":
      return "树状图";
    case "class":
      return "类图";
    case "timeline":
      return "时间线";
    case "waterfall":
      return "瀑布图";
    case "explainer":
      return "说明页";
    default:
      return "架构图";
  }
}

function resolvePanelOpenPath(item: ArchifyProbeItem, cwd: string | undefined): string {
  const effectivePath = item.resolvedPath ?? item.path;
  const rel = workspaceRelativeFilePath(effectivePath, cwd);
  if (rel && rel !== ".") return rel;
  if (item.path !== effectivePath) {
    const fallbackRel = workspaceRelativeFilePath(item.path, cwd);
    if (fallbackRel && fallbackRel !== ".") return fallbackRel;
  }
  return effectivePath;
}

function ArchifyMessageCard({
  environmentId,
  threadRef,
  draftKey,
  cwd,
  item,
  defaultExpanded,
  revisionKey,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef;
  readonly draftKey: string;
  readonly cwd?: string | undefined;
  readonly item: ArchifyProbeItem;
  readonly defaultExpanded: boolean;
  readonly revisionKey?: string | undefined;
}) {
  const effectivePath = item.resolvedPath ?? item.path;
  const cardKey = `${environmentId}\0${threadRef.threadId}\0${effectivePath}`;

  const [expandedOverride, setExpandedOverride] = useState<{
    readonly key: string;
    readonly expanded: boolean;
  } | null>(null);
  const expanded = expandedOverride?.key === cardKey ? expandedOverride.expanded : defaultExpanded;

  const [hasEnteredViewport, setHasEnteredViewport] = useState(
    () => typeof IntersectionObserver === "undefined",
  );
  const [height, setHeight] = useState(DEFAULT_CARD_HEIGHT);
  const [isResizing, setIsResizing] = useState(false);
  const [fullscreenOpen, setFullscreenOpen] = useState(false);
  const [loadedViewEntry, setLoadedViewEntry] = useState<{
    readonly key: string;
    readonly view: ArchifyViewResponse;
  } | null>(null);
  const [saveEntry, setSaveEntry] = useState<{
    readonly key: string;
    readonly status: "saving" | "saved";
  } | null>(null);

  const viewportRef = useRef<HTMLDivElement | null>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- defers Archify iframe mounting until the expanded card nears the viewport
  useEffect(() => {
    if (!expanded || hasEnteredViewport) return;
    if (typeof IntersectionObserver === "undefined") return;
    const element = viewportRef.current;
    if (!element) return;

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting || entry.intersectionRatio > 0)) {
          setHasEnteredViewport(true);
          observer.disconnect();
        }
      },
      { rootMargin: LAZY_OBSERVER_ROOT_MARGIN },
    );
    observer.observe(element);
    return () => {
      observer.disconnect();
    };
  }, [expanded, hasEnteredViewport]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- ensures global pointer listeners are cleaned up if the card unmounts mid-drag
  useEffect(
    () => () => {
      dragCleanupRef.current?.();
      dragCleanupRef.current = null;
    },
    [],
  );

  const loadedView = loadedViewEntry?.key === cardKey ? loadedViewEntry.view : null;
  const saveStatus = saveEntry?.key === cardKey ? saveEntry.status : "idle";
  const displayTitle = archifyCardTitle(item, loadedView);
  const kind = loadedView?.kind ?? item.kind ?? "diagram";
  const typeLabel = archifyTypeLabel(item, loadedView);
  const hasBlueprint = loadedView ? loadedView.hasBlueprint : item.hasBlueprint === true;
  const blueprintPairing = loadedView
    ? loadedView.blueprintPairing
    : (item.blueprintPairing ?? null);
  const blueprintPath = loadedView?.blueprintPath ?? item.blueprintPath;
  const panelRelativePath = resolvePanelOpenPath(item, cwd);
  const saveName = loadedView?.title.trim() || item.title?.trim() || undefined;

  const toggleExpanded = () => {
    setExpandedOverride({ key: cardKey, expanded: !expanded });
  };

  const handleOpenInRightPanel = () => {
    useRightPanelStore.getState().openFile(threadRef, panelRelativePath);
  };

  const handleSaveToLibrary = async () => {
    if (saveStatus === "saving") return;
    setSaveEntry({ key: cardKey, status: "saving" });
    try {
      const result = await saveArchifyToLibrary(environmentId, {
        threadId: threadRef.threadId,
        htmlPath: effectivePath,
        ...(blueprintPath ? { blueprintPath } : {}),
        ...(saveName ? { name: saveName } : {}),
      });
      setSaveEntry({ key: cardKey, status: "saved" });
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: result.hasBlueprint ? "已存入本地资料库（含 JSON 蓝图）" : "已存入本地资料库",
          description: result.entry.path,
          timeout: 3_500,
        }),
      );
    } catch (error) {
      setSaveEntry((prev) => (prev?.key === cardKey ? null : prev));
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "存入本地资料库失败",
          description: error instanceof WorkbenchApiError ? error.message : "请稍后重试。",
          timeout: 4_500,
        }),
      );
    }
  };

  const handleResizePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    dragCleanupRef.current?.();

    const startY = event.clientY;
    const startHeight = height;
    const handle = event.currentTarget;
    const pointerId = event.pointerId;
    try {
      handle.setPointerCapture(pointerId);
    } catch {
      // Ignore synthetic events where pointer capture is unavailable.
    }
    setIsResizing(true);

    const onMove = (moveEvent: PointerEvent) => {
      setHeight(clampCardHeight(startHeight + (moveEvent.clientY - startY)));
    };
    const cleanup = () => {
      setIsResizing(false);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", cleanup);
      window.removeEventListener("pointercancel", cleanup);
      try {
        if (handle.hasPointerCapture(pointerId)) {
          handle.releasePointerCapture(pointerId);
        }
      } catch {
        // Ignore release errors when handle is detached.
      }
      if (dragCleanupRef.current === cleanup) {
        dragCleanupRef.current = null;
      }
    };

    dragCleanupRef.current = cleanup;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", cleanup);
    window.addEventListener("pointercancel", cleanup);
  };

  const handleResizeKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setHeight((current) => clampCardHeight(current + KEYBOARD_RESIZE_STEP));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setHeight((current) => clampCardHeight(current - KEYBOARD_RESIZE_STEP));
    } else if (event.key === "Home") {
      event.preventDefault();
      setHeight(MIN_CARD_HEIGHT);
    } else if (event.key === "End") {
      event.preventDefault();
      setHeight(MAX_CARD_HEIGHT);
    }
  };

  return (
    <section
      data-archify-message-card="true"
      data-archify-card-path={effectivePath}
      data-archify-card-expanded={expanded ? "true" : "false"}
      aria-label={`Archify 交互卡片：${displayTitle}`}
      className="overflow-hidden rounded-xl border border-border/80 bg-card/70 shadow-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 bg-muted/25 px-3 py-2">
        <button
          type="button"
          onClick={toggleExpanded}
          className="flex min-w-0 flex-1 items-center gap-2 rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          {kind === "explainer" ? (
            <BookOpenTextIcon className="size-4 shrink-0 text-primary" aria-hidden="true" />
          ) : (
            <NetworkIcon className="size-4 shrink-0 text-primary" aria-hidden="true" />
          )}
          <span className="min-w-0 truncate text-xs font-semibold text-foreground">
            {displayTitle}
          </span>
          <Badge variant="secondary" size="sm">
            {typeLabel}
          </Badge>
          {hasBlueprint ? (
            blueprintPairing === "weak" ? (
              <Badge variant="warning" size="sm">
                弱配对蓝图
              </Badge>
            ) : (
              <Badge variant="info" size="sm">
                含蓝图
              </Badge>
            )
          ) : null}
          {loadedView?.revisionDrift ? (
            <Badge variant="warning" size="sm">
              版本有差异
            </Badge>
          ) : null}
        </button>

        <div className="flex shrink-0 flex-wrap items-center gap-1">
          <SharedTooltipTrigger
            label="全屏查看并启用 PNG / SVG / WebM 导出工具栏"
            render={
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={() => setFullscreenOpen(true)}
              >
                <Maximize2Icon className="size-3.5" aria-hidden="true" />
                <span>全屏查看</span>
              </Button>
            }
          />
          <SharedTooltipTrigger
            label="在右侧面板打开此 HTML 文件"
            render={
              <Button type="button" size="xs" variant="ghost" onClick={handleOpenInRightPanel}>
                <PanelRightOpenIcon className="size-3.5" aria-hidden="true" />
                <span>右侧打开</span>
              </Button>
            }
          />
          <SharedTooltipTrigger
            label="连同配对蓝图一并存入本地资料库「架构图」合集"
            render={
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={saveStatus === "saving"}
                onClick={() => void handleSaveToLibrary()}
              >
                {saveStatus === "saving" ? (
                  <Spinner size="xs" aria-hidden="true" />
                ) : saveStatus === "saved" ? (
                  <CheckIcon className="size-3.5 text-success" aria-hidden="true" />
                ) : (
                  <LibraryBigIcon className="size-3.5" aria-hidden="true" />
                )}
                <span>
                  {saveStatus === "saving"
                    ? "存入中…"
                    : saveStatus === "saved"
                      ? "已存入"
                      : "存入资料库"}
                </span>
              </Button>
            }
          />
          <Button
            type="button"
            size="xs"
            variant="ghost"
            aria-expanded={expanded}
            onClick={toggleExpanded}
          >
            {expanded ? (
              <>
                <ChevronUpIcon className="size-3.5" aria-hidden="true" />
                <span>折叠</span>
              </>
            ) : (
              <>
                <ChevronDownIcon className="size-3.5" aria-hidden="true" />
                <span>展开</span>
              </>
            )}
          </Button>
        </div>
      </div>

      {expanded ? (
        <>
          <div
            ref={viewportRef}
            data-archify-card-body="true"
            style={{ height: `${height}px` }}
            className="relative flex w-full flex-col overflow-hidden bg-background"
          >
            {hasEnteredViewport ? (
              <ArchifyViewer
                environmentId={environmentId}
                source="workspace"
                path={effectivePath}
                threadRef={threadRef}
                draftKey={draftKey}
                {...(cwd ? { threadCwd: cwd } : {})}
                embed={true}
                {...(revisionKey ? { revisionKey } : {})}
                onViewLoaded={(view) => setLoadedViewEntry({ key: cardKey, view })}
                {...(isResizing ? { className: "pointer-events-none" } : {})}
              />
            ) : (
              <div
                data-archify-card-lazy-placeholder="true"
                className="flex h-full w-full items-center justify-center gap-2 bg-muted/15 text-xs text-muted-foreground"
              >
                <Spinner size="xs" aria-hidden="true" />
                <span>滚动至此处后加载交互视图…</span>
              </div>
            )}
          </div>

          <SharedTooltipTrigger
            label="上下拖动调节高度（双击恢复默认）"
            render={
              <div
                role="separator"
                aria-orientation="horizontal"
                aria-label="拖动调节架构图高度"
                aria-valuemin={MIN_CARD_HEIGHT}
                aria-valuemax={MAX_CARD_HEIGHT}
                aria-valuenow={height}
                tabIndex={0}
                data-archify-card-resize-handle="true"
                onPointerDown={handleResizePointerDown}
                onKeyDown={handleResizeKeyDown}
                onDoubleClick={() => setHeight(DEFAULT_CARD_HEIGHT)}
                className={cn(
                  "flex h-2.5 w-full cursor-row-resize select-none items-center justify-center border-t border-border/60 bg-muted/20 transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                  isResizing && "bg-muted/60",
                )}
              >
                <span className="h-1 w-10 rounded-full bg-border" aria-hidden="true" />
              </div>
            }
          />
        </>
      ) : null}

      {fullscreenOpen ? (
        <ArchifyViewerDialog
          open
          onClose={() => setFullscreenOpen(false)}
          environmentId={environmentId}
          source="workspace"
          path={effectivePath}
          title={displayTitle}
          threadRef={threadRef}
          draftKey={draftKey}
          {...(cwd ? { threadCwd: cwd } : {})}
          {...(revisionKey ? { revisionKey } : {})}
        />
      ) : null}
    </section>
  );
}

export function ArchifyMessageCards({
  environmentId,
  threadRef,
  cwd,
  paths,
  workspaceMutationId,
}: ArchifyMessageCardsProps) {
  const normalizedPaths = [
    ...new Set(
      paths.map((item) => item.trim()).filter((item) => item.length > 0 && HTML_FILE_RE.test(item)),
    ),
  ];
  const pathsKey = normalizedPaths.join("\0");
  const probeScopeKey = `${environmentId}\0${threadRef.threadId}\0${pathsKey}`;

  const [probeState, setProbeState] = useState<{
    readonly scopeKey: string;
    readonly items: readonly ArchifyProbeItem[];
  } | null>(null);
  const prevMutationRef = useRef<{
    readonly scopeKey: string;
    readonly workspaceMutationId: string | null;
  } | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- batches local HTML link probes via Sidecar probeBatcher after streaming ends
  useEffect(() => {
    const pathsToProbe = pathsKey ? pathsKey.split("\0") : [];
    if (pathsToProbe.length === 0) return;

    const currentMutation = workspaceMutationId ?? null;
    const prevMutation = prevMutationRef.current;
    const forceRefresh =
      prevMutation !== null &&
      prevMutation.scopeKey === probeScopeKey &&
      prevMutation.workspaceMutationId !== currentMutation;
    prevMutationRef.current = {
      scopeKey: probeScopeKey,
      workspaceMutationId: currentMutation,
    };

    let active = true;
    void probeArchifyFileBatch({
      environmentId,
      threadId: threadRef.threadId,
      paths: pathsToProbe,
      forceRefresh,
    })
      .then((resultMap) => {
        if (!active) return;
        const matched: ArchifyProbeItem[] = [];
        const seenResolved = new Set<string>();
        for (const reqPath of pathsToProbe) {
          const item = resultMap.get(reqPath);
          if (!item?.isArchify) continue;
          const dedupeKey = item.resolvedPath ?? item.path;
          if (seenResolved.has(dedupeKey)) continue;
          seenResolved.add(dedupeKey);
          matched.push(item);
        }
        setProbeState({ scopeKey: probeScopeKey, items: matched });
      })
      .catch(() => {
        if (!active) return;
        setProbeState({ scopeKey: probeScopeKey, items: [] });
      });

    return () => {
      active = false;
    };
  }, [environmentId, pathsKey, probeScopeKey, threadRef.threadId, workspaceMutationId]);

  const cachedItems = (() => {
    if (normalizedPaths.length === 0) return [];
    const matched: ArchifyProbeItem[] = [];
    const seenResolved = new Set<string>();
    for (const reqPath of normalizedPaths) {
      const cached = getCachedArchifyProbe(environmentId, threadRef.threadId, reqPath);
      if (cached === undefined) return null;
      if (!cached.isArchify) continue;
      const dedupeKey = cached.resolvedPath ?? cached.path;
      if (seenResolved.has(dedupeKey)) continue;
      seenResolved.add(dedupeKey);
      matched.push(cached);
    }
    return matched;
  })();

  const matchedItems =
    probeState?.scopeKey === probeScopeKey ? probeState.items : (cachedItems ?? []);

  if (matchedItems.length === 0) {
    return null;
  }

  const draftKey = composerTargetKey(threadRef);
  const revisionKey = workspaceMutationId ?? undefined;

  return (
    <div
      data-archify-message-cards="true"
      data-thread-find-ignore="true"
      className="mt-2.5 flex w-full min-w-0 flex-col gap-2.5"
    >
      {matchedItems.map((item, index) => (
        <ArchifyMessageCard
          key={item.resolvedPath ?? item.path}
          environmentId={environmentId}
          threadRef={threadRef}
          draftKey={draftKey}
          cwd={cwd}
          item={item}
          defaultExpanded={index === 0}
          revisionKey={revisionKey}
        />
      ))}
    </div>
  );
}
