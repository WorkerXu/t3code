/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom workbench local resource library page */
import { useAtomValue } from "@effect/atom-react";
import {
  CheckIcon,
  Code2Icon,
  CopyIcon,
  DownloadIcon,
  ExternalLinkIcon,
  EyeIcon,
  FileIcon,
  FileJsonIcon,
  FileTextIcon,
  FilmIcon,
  FolderIcon,
  FolderOpenIcon,
  FolderPlusIcon,
  GlobeIcon,
  ImageIcon,
  LibraryBigIcon,
  MusicIcon,
  NetworkIcon,
  PanelLeftIcon,
  PaperclipIcon,
  PencilIcon,
  RefreshCwIcon,
  ScissorsIcon,
  SearchIcon,
  Trash2Icon,
  UploadIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState, type DragEvent } from "react";
import { createPortal } from "react-dom";

import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { SidebarInset } from "../../components/ui/sidebar";
import { Spinner } from "../../components/ui/spinner";
import { stackedThreadToast, toastManager } from "../../components/ui/toast";
import { useStableCallback } from "../../hooks/useStableCallback";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import {
  WorkbenchApiError,
  buildLibraryPassageMediaUrl,
  buildLibraryRawUrl,
  cancelLibraryCrawlJob,
  createLibraryFolder,
  deleteLibraryFile,
  deleteLibraryFolder,
  fetchLibraryArchifyBlueprint,
  fetchLibraryCrawlJobs,
  fetchLibraryFile,
  fetchLibraryStatus,
  fetchLibraryTree,
  reindexLibrary,
  renameLibraryFile,
  resolveWorkbenchLocalEnvironment,
  searchLibrary,
  uploadLibraryFile,
  type LibraryArchifyBlueprintResponse,
  type LibraryArchifyMetadata,
  type LibraryClipCommitResponse,
  type LibraryCrawlJobData,
  type LibraryFileContentResponse,
  type LibraryFileEntry,
  type LibraryFolderEntry,
  type LibraryImportAttachmentsResponse,
  type LibraryMediaType,
  type LibrarySearchBudget,
  type LibrarySearchHitData,
  type LibrarySearchResponse,
  type LibraryStatusData,
  type LibraryTreeResponse,
} from "../workbench/api";
import { ArchifyViewer } from "../archify/ArchifyViewer";
import { LibraryClipDialog } from "./LibraryClipDialog";
import { LibraryCrawlDialog } from "./LibraryCrawlDialog";
import { LibraryImportAttachmentsDialog } from "./LibraryImportAttachmentsDialog";
import { LibraryZoomableImage } from "./LibraryZoomableImage";
import {
  LIBRARY_CLIP_ACK_MESSAGE,
  LIBRARY_CLIP_PAYLOAD_MESSAGE,
  LIBRARY_CLIP_READY_MESSAGE,
  parseLibraryBookmarkletPayload,
  type LibraryBookmarkletPayload,
} from "./clipBookmarklet";
import {
  LIBRARY_UPLOAD_ACCEPT,
  formatLibraryBytes,
  formatLibraryTimeRange,
  formatLibraryTimestamp,
  inferLibraryMediaType,
  isPdfLibraryFile,
  isSupportedLibraryUploadFile,
  libraryMediaTypeLabel,
  normalizeLibraryFolderPath,
  useFocusLibraryDialogInput,
  useLibraryDialogEscape,
} from "./libraryHelpers";

const POLL_INTERVAL_MS = 1_500;
const FOLDER_INDENT_CLASSES = ["pl-2.5", "pl-5", "pl-7", "pl-9", "pl-11"] as const;
const MEDIA_FILTER_OPTIONS: readonly {
  readonly value: LibraryMediaType | "all";
  readonly label: string;
}[] = [
  { value: "all", label: "全部" },
  { value: "text", label: "文本" },
  { value: "document", label: "文档" },
  { value: "image", label: "图片" },
  { value: "audio", label: "音频" },
  { value: "video", label: "视频" },
];
const SEARCH_BUDGET_OPTIONS: readonly {
  readonly value: LibrarySearchBudget;
  readonly label: string;
}[] = [
  { value: "low", label: "低" },
  { value: "mid", label: "中" },
  { value: "high", label: "高" },
];

function LibraryMediaIcon({
  mediaType,
  className,
}: {
  readonly mediaType: LibraryMediaType;
  readonly className: string;
}) {
  switch (mediaType) {
    case "document":
      return <FileIcon className={className} aria-hidden="true" />;
    case "image":
      return <ImageIcon className={className} aria-hidden="true" />;
    case "audio":
      return <MusicIcon className={className} aria-hidden="true" />;
    case "video":
      return <FilmIcon className={className} aria-hidden="true" />;
    case "text":
      return <FileTextIcon className={className} aria-hidden="true" />;
  }
}

function PassageThumbnail({ src, alt }: { readonly src: string; readonly alt: string }) {
  const [failed, setFailed] = useState(false);
  if (failed) return null;
  return (
    <img
      src={src}
      alt={alt}
      loading="lazy"
      onError={() => setFailed(true)}
      className="h-20 w-28 shrink-0 rounded-md border border-border bg-muted/40 object-cover"
    />
  );
}

function MediaSeekPlayer({
  kind,
  src,
  startMs,
}: {
  readonly kind: "audio" | "video";
  readonly src: string;
  readonly startMs?: number | null | undefined;
}) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- seeks HTML audio/video player to the matched search hit startMs once metadata loads
  useEffect(() => {
    const el = kind === "audio" ? audioRef.current : videoRef.current;
    if (!el || typeof startMs !== "number" || !Number.isFinite(startMs) || startMs <= 0) return;
    const targetSeconds = startMs / 1000;
    const applySeek = () => {
      try {
        el.currentTime = targetSeconds;
      } catch {
        // Ignore seek failures before media metadata is seekable.
      }
    };
    if (el.readyState >= 1) {
      applySeek();
      return;
    }
    el.addEventListener("loadedmetadata", applySeek, { once: true });
    return () => {
      el.removeEventListener("loadedmetadata", applySeek);
    };
  }, [kind, startMs]);

  if (kind === "audio") {
    return (
      <div className="flex h-full w-full flex-1 flex-col items-center justify-center gap-3 py-8">
        <MusicIcon className="size-10 text-primary/75" aria-hidden="true" />
        <audio ref={audioRef} controls src={src} className="w-full max-w-xl" />
      </div>
    );
  }
  return (
    <div className="flex h-full min-h-0 w-full flex-1 items-center justify-center">
      <video
        ref={videoRef}
        controls
        src={src}
        className="max-h-full max-w-full rounded-lg border border-border bg-black"
      />
    </div>
  );
}

function clearClipQueryParams(): void {
  if (typeof window === "undefined") return;
  const url = new URL(window.location.href);
  if (
    !url.searchParams.has("clip") &&
    !url.searchParams.has("clipNonce") &&
    !url.searchParams.has("clipPopup")
  ) {
    return;
  }
  url.searchParams.delete("clip");
  url.searchParams.delete("clipNonce");
  url.searchParams.delete("clipPopup");
  const next = `${url.pathname}${url.search}${url.hash}`;
  window.history.replaceState(window.history.state, "", next);
}

function readInitialClipLaunchState(): {
  readonly open: boolean;
  readonly status: "idle" | "waiting";
  readonly nonce: string;
  readonly fromBookmarklet: boolean;
} {
  if (typeof window === "undefined") {
    return { open: false, status: "idle", nonce: "", fromBookmarklet: false };
  }
  const params = new URLSearchParams(window.location.search);
  if (params.get("clip") !== "1") {
    return { open: false, status: "idle", nonce: "", fromBookmarklet: false };
  }
  const fromBookmarklet = params.get("clipPopup") === "1";
  const nonce = params.get("clipNonce")?.trim() ?? "";
  const opener = window.opener as Window | null;
  if (!nonce || !opener || opener === window) {
    return { open: true, status: "idle", nonce: "", fromBookmarklet };
  }
  return { open: true, status: "waiting", nonce, fromBookmarklet };
}

function folderIndentClass(folderPath: string): string {
  const depth = Math.max(0, folderPath.split("/").length - 1);
  return (
    FOLDER_INDENT_CLASSES[Math.min(depth, FOLDER_INDENT_CLASSES.length - 1)] ??
    FOLDER_INDENT_CLASSES[0]
  );
}

function crawlStateBadge(state: LibraryCrawlJobData["state"]): {
  readonly label: string;
  readonly variant: "info" | "success" | "error" | "secondary";
} {
  switch (state) {
    case "running":
      return { label: "抓取中", variant: "info" };
    case "indexing":
      return { label: "索引中", variant: "info" };
    case "done":
      return { label: "已完成", variant: "success" };
    case "error":
      return { label: "失败", variant: "error" };
    case "cancelled":
      return { label: "已取消", variant: "secondary" };
  }
}

function formatCrawlJobOptionTags(job: LibraryCrawlJobData): readonly string[] {
  if (job.mode !== "crawl") return [];
  const tags: string[] = [];
  if (job.browser === "never") tags.push("禁用 Chrome");
  if (job.browser === "always") tags.push("强制渲染");
  if (job.entireDomain) tags.push("全域名");
  if (job.concurrency !== null) tags.push(`并发 ${job.concurrency}`);
  if (job.includePaths.length > 0) tags.push(`包含 ${job.includePaths.length} 条`);
  if (job.excludePaths.length > 0) tags.push(`排除 ${job.excludePaths.length} 条`);
  if (job.ignoreRobots) tags.push("忽略 robots");
  return tags;
}

function renderIndexStatusPill(status: LibraryStatusData | null) {
  if (!status) return null;
  if (!status.available || status.index.state === "unavailable") {
    return (
      <Badge variant="error" size="default" data-library-index-state="unavailable">
        知识库不可用
      </Badge>
    );
  }
  switch (status.index.state) {
    case "indexing":
      return (
        <Badge variant="info" size="default" data-library-index-state="indexing">
          <Spinner size="xs" aria-hidden="true" />
          {status.index.pendingFiles > 0
            ? `索引中 · 待处理 ${status.index.pendingFiles}`
            : "索引中…"}
        </Badge>
      );
    case "ready":
      return (
        <Badge variant="success" size="default" data-library-index-state="ready">
          已索引 {status.index.indexedFiles}/{status.index.totalFiles} 篇
        </Badge>
      );
    case "stale":
      return (
        <Badge variant="warning" size="default" data-library-index-state="stale">
          待更新 {status.index.indexedFiles}/{status.index.totalFiles} 篇
        </Badge>
      );
    case "error":
      return (
        <Badge variant="error" size="default" data-library-index-state="error">
          {status.index.failedFiles > 0 ? `索引异常 (${status.index.failedFiles})` : "索引异常"}
        </Badge>
      );
    case "empty":
      return (
        <Badge variant="secondary" size="default" data-library-index-state="empty">
          未建索引
        </Badge>
      );
  }
}

type ArchifyPreviewTab = "interactive" | "blueprint" | "source";

const ARCHIFY_HTML_FILENAME_RE = /\.archify\.html?$/iu;

function formatArchifyBlueprintContent(blueprint: LibraryArchifyBlueprintResponse): string {
  const raw = blueprint.content ?? "";
  if (!raw) return "";
  if (blueprint.format === "json") {
    try {
      return JSON.stringify(JSON.parse(raw), null, 2);
    } catch {
      return raw;
    }
  }
  return raw;
}

function downloadTextBlob(content: string, filename: string, mimeType: string): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

interface PreviewModalState {
  readonly path: string;
  readonly mediaType?: LibraryMediaType | undefined;
  readonly archify?: LibraryArchifyMetadata | undefined;
  readonly lineRange?: { readonly startLine: number; readonly endLine: number } | undefined;
  readonly page?: number | null | undefined;
  readonly startMs?: number | null | undefined;
  readonly endMs?: number | null | undefined;
  readonly heading?: string | null | undefined;
  readonly loading: boolean;
  readonly error: string | null;
  readonly data: LibraryFileContentResponse | null;
}

function LibraryFilePreviewModal({
  envId,
  preview,
  onRetry,
  onClose,
}: {
  readonly envId: string | null;
  readonly preview: PreviewModalState | null;
  readonly onRetry: () => void;
  readonly onClose: () => void;
}) {
  const [copiedPath, setCopiedPath] = useState<string | null>(null);
  const [copiedBlueprintPath, setCopiedBlueprintPath] = useState<string | null>(null);
  const [imageLightboxOpen, setImageLightboxOpen] = useState(false);
  const [archifyTabState, setArchifyTabState] = useState<{
    readonly path: string;
    readonly tab: ArchifyPreviewTab;
  } | null>(null);
  const [blueprintState, setBlueprintState] = useState<{
    readonly key: string;
    readonly error: string | null;
    readonly data: LibraryArchifyBlueprintResponse | null;
  } | null>(null);
  const [blueprintRetryNonce, setBlueprintRetryNonce] = useState(0);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const open = preview !== null;
  const resolvedDisplayName = preview
    ? (preview.data?.file.name ?? preview.path.split("/").at(-1) ?? preview.path)
    : "";
  const resolvedPath = preview ? (preview.data?.file.path ?? preview.path) : "";
  const blueprintRequestKey = `${resolvedPath}\0${String(blueprintRetryNonce)}`;
  const archifyMeta = preview ? (preview.data?.file.archify ?? preview.archify) : undefined;
  const isArchifyAsset = Boolean(
    preview && (archifyMeta?.isArchify || ARCHIFY_HTML_FILENAME_RE.test(resolvedPath)),
  );
  const activeArchifyTab: ArchifyPreviewTab =
    preview && archifyTabState?.path === preview.path ? archifyTabState.tab : "interactive";
  const resolvedMediaType = preview
    ? (preview.data?.mediaType ??
      preview.mediaType ??
      inferLibraryMediaType({
        name: resolvedDisplayName,
        extension: preview.data?.file.extension,
        mimeType: preview.data?.mimeType,
      }))
    : null;
  const isImageLightboxActive =
    open && !isArchifyAsset && resolvedMediaType === "image" && imageLightboxOpen;

  const handleClose = () => {
    setImageLightboxOpen(false);
    onClose();
  };

  useFocusLibraryDialogInput(open, dialogRef, closeButtonRef, preview?.path ?? "");
  useLibraryDialogEscape(open && !isImageLightboxActive, handleClose);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads paired Archify blueprint lazily when the user opens the JSON blueprint preview tab
  useEffect(() => {
    if (!open || !isArchifyAsset || activeArchifyTab !== "blueprint" || !envId || !resolvedPath) {
      return;
    }
    const controller = new AbortController();

    void fetchLibraryArchifyBlueprint(envId, resolvedPath, controller.signal)
      .then((data) => {
        if (controller.signal.aborted) return;
        setBlueprintState({ key: blueprintRequestKey, error: null, data });
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        setBlueprintState({
          key: blueprintRequestKey,
          error: err instanceof WorkbenchApiError ? err.message : "读取 Archify 配对蓝图失败。",
          data: null,
        });
      });

    return () => {
      controller.abort();
    };
  }, [activeArchifyTab, blueprintRequestKey, envId, isArchifyAsset, open, resolvedPath]);

  if (!preview || !resolvedMediaType) return null;

  const copied = copiedPath === preview.path;
  const copiedBlueprint = copiedBlueprintPath === resolvedPath;
  const activePreviewPath = preview.path;
  const displayName = resolvedDisplayName;
  const mediaType = resolvedMediaType;
  const isTextPreview =
    !isArchifyAsset && (preview.data ? preview.data.previewableAsText : mediaType === "text");
  const isPdf =
    !isArchifyAsset &&
    mediaType === "document" &&
    isPdfLibraryFile({
      name: displayName,
      extension: preview.data?.file.extension,
      mimeType: preview.data?.mimeType,
    });
  const rawUrl = envId ? buildLibraryRawUrl(envId, resolvedPath) : null;
  const downloadUrl = envId ? buildLibraryRawUrl(envId, resolvedPath, { download: true }) : null;
  const timeRange = formatLibraryTimeRange(preview.startMs, preview.endMs);
  const currentBlueprint = blueprintState?.key === blueprintRequestKey ? blueprintState : null;
  const blueprintLoading = currentBlueprint === null;
  const formattedBlueprintText = currentBlueprint?.data
    ? formatArchifyBlueprintContent(currentBlueprint.data)
    : "";

  const handleCopyText = async (text: string, mode: "source" | "blueprint") => {
    if (!text) return;
    if (!navigator.clipboard?.writeText) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "复制失败",
          description: "当前浏览器环境不支持剪贴板写入。",
        }),
      );
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
      if (mode === "blueprint") {
        setCopiedBlueprintPath(resolvedPath);
        window.setTimeout(() => {
          setCopiedBlueprintPath((prev) => (prev === resolvedPath ? null : prev));
        }, 1_800);
      } else {
        setCopiedPath(activePreviewPath);
        window.setTimeout(() => {
          setCopiedPath((prev) => (prev === activePreviewPath ? null : prev));
        }, 1_800);
      }
    } catch {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "复制失败",
          description: "写入剪贴板被拒绝，请手动选中复制。",
        }),
      );
    }
  };

  const handleDownloadBlueprint = () => {
    const blueprint = currentBlueprint?.data;
    if (!blueprint || !formattedBlueprintText) return;
    const stem =
      displayName.replace(/\.archify\.html?$/iu, "").replace(/\.html?$/iu, "") ||
      "archify-blueprint";
    const isMarkdown = blueprint.format === "markdown";
    downloadTextBlob(
      formattedBlueprintText,
      `${stem}.${isMarkdown ? "md" : "json"}`,
      isMarkdown ? "text/markdown;charset=utf-8" : "application/json;charset=utf-8",
    );
  };

  const content = (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-label="预览资料文档"
      tabIndex={-1}
      onClick={(event) => {
        if (event.target === event.currentTarget && !isImageLightboxActive) {
          handleClose();
        }
      }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-background/80 p-2 backdrop-blur-xs sm:p-4"
    >
      <div className="flex h-[88vh] max-h-full w-[min(94vw,1280px)] max-w-none flex-col overflow-hidden rounded-xl border border-border bg-card shadow-xl">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
          <div className="flex min-w-0 items-center gap-2">
            {isArchifyAsset ? (
              <NetworkIcon className="size-4 shrink-0 text-primary" aria-hidden="true" />
            ) : (
              <LibraryMediaIcon mediaType={mediaType} className="size-4 shrink-0 text-primary" />
            )}
            <h2 className="min-w-0 truncate text-sm font-semibold text-foreground">
              {displayName}
            </h2>
            {isArchifyAsset ? (
              <>
                <Badge variant="info" size="sm">
                  {archifyMeta?.kind === "explainer" ? "Archify 说明页" : "Archify 架构图"}
                </Badge>
                {archifyMeta?.hasBlueprint ? (
                  <Badge variant="secondary" size="sm">
                    含蓝图
                  </Badge>
                ) : null}
              </>
            ) : mediaType !== "text" ? (
              <Badge variant="secondary" size="sm">
                {libraryMediaTypeLabel(mediaType)}
              </Badge>
            ) : null}
            {preview.lineRange && isTextPreview ? (
              <Badge variant="info" size="sm">
                L{preview.lineRange.startLine}-L{preview.lineRange.endLine}
              </Badge>
            ) : null}
            {typeof preview.page === "number" ? (
              <Badge variant="info" size="sm">
                第 {preview.page} 页
              </Badge>
            ) : null}
            {timeRange ? (
              <Badge variant="info" size="sm">
                {timeRange}
              </Badge>
            ) : null}
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            {isArchifyAsset ? (
              <div
                role="tablist"
                aria-label="Archify 视图模式"
                className="inline-flex items-center rounded-md border border-border bg-muted/40 p-0.5"
              >
                {(
                  [
                    { id: "interactive", label: "交互视图", icon: EyeIcon },
                    { id: "blueprint", label: "JSON 蓝图", icon: FileJsonIcon },
                    { id: "source", label: "HTML 源码", icon: Code2Icon },
                  ] as const
                ).map((tab) => {
                  const Icon = tab.icon;
                  const selected = activeArchifyTab === tab.id;
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      role="tab"
                      aria-selected={selected}
                      onClick={() => setArchifyTabState({ path: activePreviewPath, tab: tab.id })}
                      className={`inline-flex items-center gap-1 rounded px-2 py-1 text-xs transition-colors ${
                        selected
                          ? "bg-background font-medium text-foreground shadow-2xs"
                          : "text-muted-foreground hover:text-foreground"
                      }`}
                    >
                      <Icon className="size-3.5" aria-hidden="true" />
                      {tab.label}
                    </button>
                  );
                })}
              </div>
            ) : null}

            {isArchifyAsset && activeArchifyTab === "blueprint" && formattedBlueprintText ? (
              <>
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => void handleCopyText(formattedBlueprintText, "blueprint")}
                >
                  {copiedBlueprint ? (
                    <>
                      <CheckIcon className="size-3.5 text-success" />
                      已复制蓝图
                    </>
                  ) : (
                    <>
                      <CopyIcon className="size-3.5" />
                      复制蓝图
                    </>
                  )}
                </Button>
                <Button size="xs" variant="outline" onClick={handleDownloadBlueprint}>
                  <DownloadIcon className="size-3.5" />
                  {currentBlueprint?.data?.format === "markdown" ? "下载 .md" : "下载 .json"}
                </Button>
              </>
            ) : null}

            {isTextPreview || (isArchifyAsset && activeArchifyTab === "source") ? (
              <Button
                size="xs"
                variant="outline"
                disabled={!preview.data?.content}
                onClick={() => void handleCopyText(preview.data?.content ?? "", "source")}
              >
                {copied ? (
                  <>
                    <CheckIcon className="size-3.5 text-success" />
                    已复制
                  </>
                ) : (
                  <>
                    <CopyIcon className="size-3.5" />
                    复制内容
                  </>
                )}
              </Button>
            ) : null}

            {!isArchifyAsset &&
            !isTextPreview &&
            rawUrl &&
            (mediaType === "image" || isPdf || mediaType === "video") ? (
              <a
                href={
                  isPdf && typeof preview.page === "number"
                    ? `${rawUrl}#page=${preview.page}`
                    : rawUrl
                }
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex h-7 items-center gap-1 rounded-md border border-input bg-background px-2 text-xs font-medium text-foreground transition-colors hover:bg-accent"
              >
                <ExternalLinkIcon className="size-3.5" aria-hidden="true" />
                新标签打开
              </a>
            ) : null}

            {(isArchifyAsset || !isTextPreview) && downloadUrl ? (
              <a
                href={downloadUrl}
                download={displayName}
                className="inline-flex h-7 items-center gap-1 rounded-md border border-input bg-background px-2 text-xs font-medium text-foreground transition-colors hover:bg-accent"
              >
                <DownloadIcon className="size-3.5" aria-hidden="true" />
                {isArchifyAsset ? "下载 HTML" : "下载"}
              </a>
            ) : null}

            <Button
              ref={closeButtonRef}
              size="icon-xs"
              variant="ghost"
              aria-label="关闭文档预览"
              onClick={handleClose}
            >
              <XIcon className="size-4" />
            </Button>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 border-b border-border/70 bg-muted/30 px-4 py-1.5 text-xs text-muted-foreground">
          <span className="truncate font-mono">{resolvedPath}</span>
          {preview.data ? (
            <>
              <span>·</span>
              <span>{formatLibraryBytes(preview.data.file.sizeBytes)}</span>
              {isTextPreview || (isArchifyAsset && activeArchifyTab === "source") ? (
                <>
                  <span>·</span>
                  <span>{preview.data.totalChars.toLocaleString()} 字</span>
                </>
              ) : (
                <>
                  <span>·</span>
                  <span>{preview.data.mimeType}</span>
                </>
              )}
            </>
          ) : null}
          {preview.heading ? (
            <Badge variant="secondary" size="sm">
              {preview.heading}
            </Badge>
          ) : null}
          {preview.data?.truncated && (!isArchifyAsset || activeArchifyTab === "source") ? (
            <Badge variant="warning" size="sm">
              已截断显示
            </Badge>
          ) : null}
        </div>

        <div className="flex min-h-0 flex-1 flex-col overflow-hidden p-4">
          {isArchifyAsset ? (
            activeArchifyTab === "interactive" ? (
              envId ? (
                <ArchifyViewer
                  environmentId={envId}
                  source="library"
                  path={resolvedPath}
                  embed={false}
                  className="min-h-0 flex-1 rounded-lg border border-border"
                />
              ) : (
                <div className="flex h-full flex-1 items-center justify-center text-xs text-muted-foreground">
                  当前环境不可用，无法加载交互视图。
                </div>
              )
            ) : activeArchifyTab === "blueprint" ? (
              blueprintLoading ? (
                <div className="flex h-full flex-1 items-center justify-center gap-2 py-12 text-xs text-muted-foreground">
                  <Spinner size="xs" aria-hidden="true" />
                  <span>正在读取配对蓝图…</span>
                </div>
              ) : currentBlueprint.error ? (
                <div
                  role="alert"
                  className="flex h-full flex-1 flex-col items-center justify-center gap-2 py-8 text-center text-xs text-destructive"
                >
                  <span>{currentBlueprint.error}</span>
                  <Button
                    size="xs"
                    variant="outline"
                    onClick={() => setBlueprintRetryNonce((n) => n + 1)}
                  >
                    重试
                  </Button>
                </div>
              ) : currentBlueprint.data?.status === "missing" || !formattedBlueprintText ? (
                <div className="flex h-full flex-1 flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-border bg-muted/20 px-6 py-12 text-center text-xs text-muted-foreground">
                  <FileJsonIcon className="size-8 text-muted-foreground/70" aria-hidden="true" />
                  <span>该 Archify 文件暂无配对蓝图。</span>
                </div>
              ) : (
                <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-hidden">
                  {currentBlueprint.data?.status === "stale" ? (
                    <div
                      role="status"
                      className="flex items-center gap-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-1.5 text-xs text-warning-foreground"
                    >
                      <Badge variant="warning" size="sm">
                        蓝图已过期
                      </Badge>
                      <span>HTML 文件更新时间晚于配对蓝图，蓝图内容可能与当前图示存在差异。</span>
                    </div>
                  ) : null}
                  <pre className="h-full min-h-0 flex-1 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-border/70 bg-muted/15 p-4 font-mono text-xs leading-relaxed text-foreground">
                    {formattedBlueprintText}
                  </pre>
                </div>
              )
            ) : preview.loading ? (
              <div className="flex h-full flex-1 items-center justify-center gap-2 py-12 text-xs text-muted-foreground">
                <Spinner size="xs" aria-hidden="true" />
                <span>正在读取 HTML 源码…</span>
              </div>
            ) : preview.error ? (
              <div
                role="alert"
                className="flex h-full flex-1 flex-col items-center justify-center gap-2 py-8 text-center text-xs text-destructive"
              >
                <span>{preview.error}</span>
                <Button size="xs" variant="outline" onClick={onRetry}>
                  重试
                </Button>
              </div>
            ) : (
              <pre className="h-full min-h-0 flex-1 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-border/70 bg-muted/15 p-4 font-mono text-xs leading-relaxed text-foreground">
                {preview.data?.content || "（空文件）"}
              </pre>
            )
          ) : preview.loading ? (
            <div className="flex h-full flex-1 items-center justify-center gap-2 py-12 text-xs text-muted-foreground">
              <Spinner size="xs" aria-hidden="true" />
              <span>正在读取资料内容…</span>
            </div>
          ) : preview.error ? (
            <div
              role="alert"
              className="flex h-full flex-1 flex-col items-center justify-center gap-2 py-8 text-center text-xs text-destructive"
            >
              <span>{preview.error}</span>
              <Button size="xs" variant="outline" onClick={onRetry}>
                重试
              </Button>
            </div>
          ) : isTextPreview ? (
            <pre className="h-full min-h-0 flex-1 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-border/70 bg-muted/15 p-4 font-mono text-xs leading-relaxed text-foreground">
              {preview.data?.content || "（空文件）"}
            </pre>
          ) : mediaType === "image" && rawUrl ? (
            <LibraryZoomableImage
              src={rawUrl}
              alt={displayName}
              onLightboxOpenChange={setImageLightboxOpen}
            />
          ) : isPdf && rawUrl ? (
            // oxlint-disable-next-line react/iframe-missing-sandbox -- Chromium's PDF plugin requires an unsandboxed frame; src is a local library raw-file endpoint.
            <iframe
              src={typeof preview.page === "number" ? `${rawUrl}#page=${preview.page}` : rawUrl}
              title={displayName}
              className="h-full min-h-[66vh] w-full flex-1 rounded-lg border border-border bg-background"
            />
          ) : mediaType === "audio" && rawUrl ? (
            <MediaSeekPlayer key={rawUrl} kind="audio" src={rawUrl} startMs={preview.startMs} />
          ) : mediaType === "video" && rawUrl ? (
            <MediaSeekPlayer key={rawUrl} kind="video" src={rawUrl} startMs={preview.startMs} />
          ) : (
            <div className="flex h-full flex-1 flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-border bg-muted/20 px-6 py-12 text-center">
              <FileIcon className="size-10 text-primary/75" aria-hidden="true" />
              <div className="space-y-1">
                <div className="text-sm font-medium text-foreground">{displayName}</div>
                <div className="text-xs text-muted-foreground">
                  {preview.data
                    ? `${preview.data.file.extension || "文档"} · ${formatLibraryBytes(preview.data.file.sizeBytes)}`
                    : "Office 文档暂不支持内联渲染，请下载查看"}
                </div>
              </div>
              {downloadUrl ? (
                <a
                  href={downloadUrl}
                  download={displayName}
                  className="inline-flex h-8 items-center gap-1.5 rounded-md bg-primary px-3 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90"
                >
                  <DownloadIcon className="size-3.5" aria-hidden="true" />
                  下载原文件
                </a>
              ) : null}
            </div>
          )}
        </div>
      </div>
    </div>
  );

  return typeof document !== "undefined" ? createPortal(content, document.body) : content;
}

export function LibraryPage() {
  const localEnvironmentId = useAtomValue(localEnvironmentIdAtom);
  return (
    <LibraryPageInner
      key={localEnvironmentId ?? "no-local-env"}
      localEnvironmentId={localEnvironmentId}
    />
  );
}

function LibraryPageInner({ localEnvironmentId }: { readonly localEnvironmentId: string | null }) {
  const [envId, setEnvId] = useState<string | null>(null);
  const [loading, setLoading] = useState(localEnvironmentId !== null);
  const [unavailable, setUnavailable] = useState<string | null>(
    localEnvironmentId === null ? "本地资料库仅在运行 Sidecar 的本机环境可用。" : null,
  );
  const [loadError, setLoadError] = useState<string | null>(null);

  const [status, setStatus] = useState<LibraryStatusData | null>(null);
  const [tree, setTree] = useState<LibraryTreeResponse>({
    folders: [],
    files: [],
    totalFiles: 0,
    totalSizeBytes: 0,
  });
  const [crawlJobs, setCrawlJobs] = useState<readonly LibraryCrawlJobData[]>([]);
  const [dismissedCrawlJobIds, setDismissedCrawlJobIds] = useState<readonly string[]>([]);

  const [selectedFolder, setSelectedFolder] = useState("");
  const [narrowSidebarOpen, setNarrowSidebarOpen] = useState(false);

  // Collection create & delete confirm
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [newFolderName, setNewFolderName] = useState("");
  const [folderBusy, setFolderBusy] = useState(false);
  const [confirmDeleteFolderPath, setConfirmDeleteFolderPath] = useState<string | null>(null);

  // File upload & drag-drop
  const [uploading, setUploading] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const dragDepthRef = useRef(0);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Inline rename & delete confirm for files
  const [renamingFilePath, setRenamingFilePath] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [fileActionBusyPath, setFileActionBusyPath] = useState<string | null>(null);
  const [confirmDeleteFilePath, setConfirmDeleteFilePath] = useState<string | null>(null);

  // Multimodal semantic search
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedMediaTypes, setSelectedMediaTypes] = useState<readonly LibraryMediaType[]>([]);
  const [searchBudget, setSearchBudget] = useState<LibrarySearchBudget>("mid");
  const [scopeToCurrentFolder, setScopeToCurrentFolder] = useState(true);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [searchResult, setSearchResult] = useState<LibrarySearchResponse | null>(null);
  const searchAbortRef = useRef<AbortController | null>(null);

  // Reindex
  const [reindexing, setReindexing] = useState(false);

  // Modals
  const [initialClipLaunch] = useState(readInitialClipLaunchState);
  const [crawlDialogOpen, setCrawlDialogOpen] = useState(false);
  const [clipDialogOpen, setClipDialogOpen] = useState(() => initialClipLaunch.open);
  const [clipOpenedFromBookmarklet, setClipOpenedFromBookmarklet] = useState(
    () => initialClipLaunch.fromBookmarklet,
  );
  const [incomingClipStatus, setIncomingClipStatus] = useState<"idle" | "waiting" | "timeout">(
    () => initialClipLaunch.status,
  );
  const [incomingClipPayload, setIncomingClipPayload] = useState<LibraryBookmarkletPayload | null>(
    null,
  );
  const [incomingClipVersion, setIncomingClipVersion] = useState(0);
  const [importDialogOpen, setImportDialogOpen] = useState(false);
  const [previewModal, setPreviewModal] = useState<PreviewModalState | null>(null);
  const previewAbortRef = useRef<AbortController | null>(null);

  const prevIndexStateRef = useRef<LibraryStatusData["index"]["state"] | null>(null);
  const activeCrawlJobStatesRef = useRef<ReadonlyMap<string, LibraryCrawlJobData["state"]>>(
    new Map(),
  );

  const refreshLibraryData = useStableCallback(
    async (targetEnvId: string, signal?: AbortSignal) => {
      const [nextStatus, nextTree, nextJobs] = await Promise.all([
        fetchLibraryStatus(targetEnvId, signal),
        fetchLibraryTree(targetEnvId, signal ? { signal } : {}),
        fetchLibraryCrawlJobs(targetEnvId, signal).catch(() => ({ jobs: [] as const })),
      ]);
      if (signal?.aborted) return;
      setStatus(nextStatus);
      prevIndexStateRef.current = nextStatus.index.state;
      setTree(nextTree);
      setCrawlJobs(nextJobs.jobs);
      activeCrawlJobStatesRef.current = new Map(
        nextJobs.jobs.map((job) => [job.jobId, job.state] as const),
      );
    },
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- resolves local sidecar environment and loads initial library state
  useEffect(() => {
    if (!localEnvironmentId) return;
    const controller = new AbortController();
    let active = true;

    const boot = async () => {
      const resolved = await resolveWorkbenchLocalEnvironment(localEnvironmentId);
      if (!active) return;
      if (!resolved) {
        setEnvId(null);
        setUnavailable("无法连接本机工作台 Sidecar，本地资料库仅在本机环境可用。");
        setLoading(false);
        return;
      }
      setEnvId(resolved);
      try {
        await refreshLibraryData(resolved, controller.signal);
        if (!active) return;
        setLoading(false);
      } catch (err) {
        if (!active || controller.signal.aborted) return;
        setLoadError(err instanceof WorkbenchApiError ? err.message : "加载本地资料库失败。");
        setLoading(false);
      }
    };

    void boot();
    return () => {
      active = false;
      controller.abort();
    };
  }, [localEnvironmentId, refreshLibraryData]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- aborts any in-flight search or preview request on unmount
  useEffect(() => {
    return () => {
      searchAbortRef.current?.abort();
      previewAbortRef.current?.abort();
    };
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- handles ?clip=1&clipNonce=... bookmarklet postMessage handshake with window.opener
  useEffect(() => {
    if (!initialClipLaunch.open) return;
    const nonce = initialClipLaunch.nonce;
    const opener = typeof window !== "undefined" ? (window.opener as Window | null) : null;
    if (!nonce || !opener || opener === window) {
      clearClipQueryParams();
      return;
    }

    let settled = false;

    const onMessage = (event: MessageEvent) => {
      if (settled) return;
      if (event.source !== opener) return;
      const data: unknown = event.data;
      if (typeof data !== "object" || data === null || Array.isArray(data)) return;
      const rec = data as Record<string, unknown>;
      if (rec.type !== LIBRARY_CLIP_PAYLOAD_MESSAGE || rec.nonce !== nonce) return;
      const payload = parseLibraryBookmarkletPayload(rec.payload);
      if (!payload) return;

      settled = true;
      window.clearTimeout(timer);
      window.removeEventListener("message", onMessage);
      clearClipQueryParams();
      setIncomingClipStatus("idle");
      setIncomingClipPayload(payload);
      setIncomingClipVersion((prev) => prev + 1);
      if (event.origin && event.origin !== "null") {
        try {
          opener.postMessage({ type: LIBRARY_CLIP_ACK_MESSAGE, nonce }, event.origin);
        } catch {
          // Ignore closed opener window.
        }
      }
    };

    window.addEventListener("message", onMessage);
    let timer = window.setTimeout(() => {
      if (settled) return;
      settled = true;
      window.removeEventListener("message", onMessage);
      clearClipQueryParams();
      setIncomingClipStatus("timeout");
    }, 3_000);

    try {
      opener.postMessage({ type: LIBRARY_CLIP_READY_MESSAGE, nonce }, "*");
    } catch {
      window.clearTimeout(timer);
      window.removeEventListener("message", onMessage);
      clearClipQueryParams();
      timer = window.setTimeout(() => {
        setIncomingClipStatus("timeout");
      }, 0);
    }

    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("message", onMessage);
    };
  }, [initialClipLaunch]);

  const hasActiveCrawlJob = crawlJobs.some(
    (job) => job.state === "running" || job.state === "indexing",
  );
  const shouldPoll = envId !== null && (status?.index.state === "indexing" || hasActiveCrawlJob);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls crawl jobs and index status while indexing or crawling is in progress
  useEffect(() => {
    if (!shouldPoll || !envId) return;
    let active = true;
    let inFlight = false;
    const poll = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        const [nextStatus, nextJobs] = await Promise.all([
          fetchLibraryStatus(envId),
          fetchLibraryCrawlJobs(envId),
        ]);
        if (!active) return;
        const prevStates = activeCrawlJobStatesRef.current;
        let completedCount = 0;
        let completedSavedFiles = 0;
        for (const job of nextJobs.jobs) {
          const prev = prevStates.get(job.jobId);
          if ((prev === "running" || prev === "indexing") && job.state === "done") {
            completedCount += 1;
            completedSavedFiles += job.savedFiles;
          }
        }
        const indexJustFinished =
          prevIndexStateRef.current === "indexing" && nextStatus.index.state === "ready";
        const nextTree =
          completedCount > 0 || indexJustFinished
            ? await fetchLibraryTree(envId).catch(() => null)
            : null;
        if (!active) return;
        activeCrawlJobStatesRef.current = new Map(
          nextJobs.jobs.map((job) => [job.jobId, job.state] as const),
        );
        prevIndexStateRef.current = nextStatus.index.state;
        setStatus(nextStatus);
        setCrawlJobs(nextJobs.jobs);
        if (nextTree) {
          setTree(nextTree);
        }
        if (completedCount > 0) {
          toastManager.add(
            stackedThreadToast({
              type: "success",
              title: "网页抓取已完成",
              description: `已入库 ${completedSavedFiles} 篇文档。`,
            }),
          );
        }
      } catch {
        // Keep current UI state on transient poll failure.
      } finally {
        inFlight = false;
      }
    };
    const timer = window.setInterval(() => {
      void poll();
    }, POLL_INTERVAL_MS);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [envId, shouldPoll]);

  const handleRetryBoot = async () => {
    if (!envId) return;
    setLoading(true);
    setLoadError(null);
    try {
      await refreshLibraryData(envId);
      setLoading(false);
    } catch (err) {
      setLoadError(err instanceof WorkbenchApiError ? err.message : "加载本地资料库失败。");
      setLoading(false);
    }
  };

  const handleCreateFolder = async () => {
    if (!envId || folderBusy) return;
    const raw = newFolderName.trim();
    if (!raw) return;
    const targetPath =
      selectedFolder && !raw.startsWith("/") && !raw.includes("/")
        ? normalizeLibraryFolderPath(`${selectedFolder}/${raw}`)
        : normalizeLibraryFolderPath(raw);
    if (!targetPath) return;

    setFolderBusy(true);
    try {
      const res = await createLibraryFolder(envId, targetPath);
      await refreshLibraryData(envId);
      setSelectedFolder(res.folder.path);
      setNewFolderName("");
      setCreatingFolder(false);
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: "合集已创建",
          description: res.folder.path,
        }),
      );
    } catch (err) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "创建合集失败",
          description: err instanceof WorkbenchApiError ? err.message : "请检查合集名称后重试。",
        }),
      );
    }
    setFolderBusy(false);
  };

  const handleDeleteFolder = async (folderPath: string) => {
    if (!envId || folderBusy) return;
    setFolderBusy(true);
    try {
      await deleteLibraryFolder(envId, folderPath);
      if (selectedFolder === folderPath || selectedFolder.startsWith(`${folderPath}/`)) {
        setSelectedFolder("");
      }
      setConfirmDeleteFolderPath(null);
      await refreshLibraryData(envId);
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: "合集已删除",
          description: folderPath,
        }),
      );
    } catch (err) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "删除合集失败",
          description: err instanceof WorkbenchApiError ? err.message : "请稍后重试。",
        }),
      );
    }
    setFolderBusy(false);
  };

  const handleUploadFiles = async (rawFiles: readonly File[]) => {
    if (!envId || rawFiles.length === 0) return;
    const supported: File[] = [];
    const unsupportedNames: string[] = [];

    for (const file of rawFiles) {
      if (isSupportedLibraryUploadFile(file)) {
        supported.push(file);
      } else {
        unsupportedNames.push(file.name);
      }
    }

    if (unsupportedNames.length > 0) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "不支持的文件格式",
          description: `已跳过不支持的文件（${unsupportedNames.slice(0, 3).join("、")}${unsupportedNames.length > 3 ? " 等" : ""}），支持文本/代码、PDF/Office、图片与音视频。`,
        }),
      );
    }

    if (supported.length === 0) return;

    setUploading(true);
    let uploadedCount = 0;
    const failedMessages: string[] = [];

    for (const file of supported) {
      try {
        await uploadLibraryFile(envId, {
          file,
          fileName: file.name,
          ...(selectedFolder ? { folder: selectedFolder } : {}),
        });
        uploadedCount += 1;
      } catch (err) {
        const msg = err instanceof WorkbenchApiError ? err.message : "上传失败";
        failedMessages.push(`${file.name}：${msg}`);
      }
    }

    try {
      await refreshLibraryData(envId);
    } catch {
      // Keep existing tree on refresh failure.
    }

    if (uploadedCount > 0) {
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: uploadedCount === 1 ? "文档已上传" : `已上传 ${uploadedCount} 篇文档`,
          description: selectedFolder ? `已保存至「${selectedFolder}」` : "已保存至资料库根目录",
        }),
      );
    }
    if (failedMessages.length > 0) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "部分文档上传失败",
          description: failedMessages.slice(0, 2).join("；"),
        }),
      );
    }
    setUploading(false);
  };

  const handleDragEnter = (event: DragEvent<HTMLDivElement>) => {
    if (!event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    dragDepthRef.current += 1;
    setDragActive(true);
  };

  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
  };

  const handleDragLeave = (event: DragEvent<HTMLDivElement>) => {
    if (!event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setDragActive(false);
    }
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    dragDepthRef.current = 0;
    setDragActive(false);
    const droppedFiles = Array.from(event.dataTransfer.files);
    if (droppedFiles.length > 0) {
      void handleUploadFiles(droppedFiles);
    }
  };

  const executeSearch = async (
    queryText: string,
    mediaTypesOverride?: readonly LibraryMediaType[],
    folderOverride?: string,
    budgetOverride?: LibrarySearchBudget,
  ) => {
    if (!envId) return;
    const trimmed = queryText.trim();
    if (!trimmed) {
      searchAbortRef.current?.abort();
      setSearching(false);
      setSearchError(null);
      setSearchResult(null);
      return;
    }

    const activeMediaTypes = mediaTypesOverride ?? selectedMediaTypes;
    const activeBudget = budgetOverride ?? searchBudget;
    const activeFolder =
      folderOverride !== undefined
        ? folderOverride
        : scopeToCurrentFolder && selectedFolder
          ? selectedFolder
          : "";

    searchAbortRef.current?.abort();
    const controller = new AbortController();
    searchAbortRef.current = controller;
    setSearching(true);
    setSearchError(null);

    try {
      const res = await searchLibrary(
        envId,
        {
          query: trimmed,
          limit: 20,
          budget: activeBudget,
          ...(activeFolder ? { folder: activeFolder } : {}),
          ...(activeMediaTypes.length > 0 ? { mediaTypes: activeMediaTypes } : {}),
        },
        controller.signal,
      );
      if (searchAbortRef.current !== controller) return;
      setSearchResult(res);
      if (res.indexState === "indexing") {
        setStatus((prev) =>
          prev && prev.index.state !== "indexing"
            ? { ...prev, index: { ...prev.index, state: "indexing" } }
            : prev,
        );
        prevIndexStateRef.current = "indexing";
      } else if (!res.notice && status?.index.state === "indexing") {
        void fetchLibraryStatus(envId)
          .then((nextStatus) => {
            if (searchAbortRef.current !== controller) return;
            prevIndexStateRef.current = nextStatus.index.state;
            setStatus(nextStatus);
          })
          .catch(() => undefined);
      }
      setSearching(false);
    } catch (err) {
      if (searchAbortRef.current !== controller) return;
      setSearchError(err instanceof WorkbenchApiError ? err.message : "检索失败，请稍后重试。");
      setSearching(false);
    }
  };

  const handleClearSearch = () => {
    searchAbortRef.current?.abort();
    setSearchQuery("");
    setSearching(false);
    setSearchError(null);
    setSearchResult(null);
  };

  const handleToggleMediaTypeFilter = (target: LibraryMediaType | "all") => {
    const nextTypes: readonly LibraryMediaType[] =
      target === "all"
        ? []
        : selectedMediaTypes.includes(target)
          ? selectedMediaTypes.filter((item) => item !== target)
          : [...selectedMediaTypes, target];
    setSelectedMediaTypes(nextTypes);
    if (searchQuery.trim() && searchResult !== null) {
      void executeSearch(searchQuery, nextTypes);
    }
  };

  const handleSelectSearchBudget = (nextBudget: LibrarySearchBudget) => {
    if (nextBudget === searchBudget) return;
    setSearchBudget(nextBudget);
    if (searchQuery.trim() && searchResult !== null) {
      void executeSearch(searchQuery, selectedMediaTypes, undefined, nextBudget);
    }
  };

  const handleReindex = async () => {
    if (!envId || reindexing) return;
    setReindexing(true);
    try {
      const res = await reindexLibrary(envId, {
        rebuild: true,
      });
      setStatus((prev) => (prev ? { ...prev, index: res.index } : prev));
      toastManager.add(
        stackedThreadToast({
          type: res.index.state === "ready" ? "success" : "info",
          title: "已开始重建索引",
          description:
            res.index.state === "ready"
              ? `已完成 ${res.index.indexedFiles}/${res.index.totalFiles} 篇资料索引。`
              : "正在后台同步并重建 Hindsight 知识库索引。",
        }),
      );
    } catch (err) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "重建索引失败",
          description: err instanceof WorkbenchApiError ? err.message : "请稍后重试。",
        }),
      );
    }
    setReindexing(false);
  };

  const openFilePreview = async (
    path: string,
    options?: {
      readonly mediaType?: LibraryMediaType;
      readonly archify?: LibraryArchifyMetadata;
      readonly lineRange?: { readonly startLine: number; readonly endLine: number };
      readonly page?: number | null;
      readonly startMs?: number | null;
      readonly endMs?: number | null;
      readonly heading?: string | null;
    },
  ) => {
    if (!envId) return;
    previewAbortRef.current?.abort();
    const controller = new AbortController();
    previewAbortRef.current = controller;

    const matchedArchify =
      options?.archify ?? tree.files.find((entry) => entry.path === path)?.archify;

    setPreviewModal({
      path,
      mediaType: options?.mediaType,
      archify: matchedArchify,
      lineRange: options?.lineRange,
      page: options?.page,
      startMs: options?.startMs,
      endMs: options?.endMs,
      heading: options?.heading,
      loading: true,
      error: null,
      data: null,
    });

    try {
      const data = await fetchLibraryFile(envId, path, { signal: controller.signal });
      if (previewAbortRef.current !== controller) return;
      setPreviewModal((prev) => (prev ? { ...prev, loading: false, error: null, data } : null));
    } catch (err) {
      if (previewAbortRef.current !== controller) return;
      setPreviewModal((prev) =>
        prev
          ? {
              ...prev,
              loading: false,
              error: err instanceof WorkbenchApiError ? err.message : "读取资料失败。",
            }
          : null,
      );
    }
  };

  const closeFilePreview = () => {
    previewAbortRef.current?.abort();
    previewAbortRef.current = null;
    setPreviewModal(null);
  };

  const handleRenameSubmit = async (originalPath: string) => {
    if (!envId) return;
    const nextPath = normalizeLibraryFolderPath(renameValue);
    if (!nextPath || nextPath === originalPath) {
      setRenamingFilePath(null);
      return;
    }
    setFileActionBusyPath(originalPath);
    try {
      await renameLibraryFile(envId, originalPath, nextPath);
      setRenamingFilePath(null);
      await refreshLibraryData(envId);
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: "文档已重命名",
          description: nextPath,
        }),
      );
    } catch (err) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "重命名失败",
          description: err instanceof WorkbenchApiError ? err.message : "请检查路径后重试。",
        }),
      );
    }
    setFileActionBusyPath(null);
  };

  const handleDeleteFile = async (path: string) => {
    if (!envId) return;
    setFileActionBusyPath(path);
    try {
      await deleteLibraryFile(envId, path);
      setConfirmDeleteFilePath(null);
      await refreshLibraryData(envId);
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: "文档已删除",
          description: path,
        }),
      );
    } catch (err) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "删除文档失败",
          description: err instanceof WorkbenchApiError ? err.message : "请稍后重试。",
        }),
      );
    }
    setFileActionBusyPath(null);
  };

  const handleCancelCrawl = async (jobId: string) => {
    if (!envId) return;
    try {
      const res = await cancelLibraryCrawlJob(envId, jobId);
      setCrawlJobs((prev) => prev.map((job) => (job.jobId === jobId ? res.job : job)));
      const nextStates = new Map(activeCrawlJobStatesRef.current);
      nextStates.set(jobId, res.job.state);
      activeCrawlJobStatesRef.current = nextStates;
      toastManager.add(
        stackedThreadToast({
          type: "info",
          title: "已取消抓取任务",
          description: res.job.url,
        }),
      );
    } catch (err) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "取消任务失败",
          description: err instanceof WorkbenchApiError ? err.message : "请稍后重试。",
        }),
      );
    }
  };

  const handleDismissCrawl = (jobId: string) => {
    setDismissedCrawlJobIds((prev) => (prev.includes(jobId) ? prev : [...prev, jobId]));
    setCrawlJobs((prev) => prev.filter((job) => job.jobId !== jobId));
    const nextStates = new Map(activeCrawlJobStatesRef.current);
    nextStates.delete(jobId);
    activeCrawlJobStatesRef.current = nextStates;
    if (envId) {
      void cancelLibraryCrawlJob(envId, jobId).catch(() => undefined);
    }
  };

  const handleCrawlStarted = (job: LibraryCrawlJobData) => {
    if (job.mode === "scrape" && job.state === "done") {
      setDismissedCrawlJobIds((prev) => (prev.includes(job.jobId) ? prev : [...prev, job.jobId]));
      if (envId) {
        void cancelLibraryCrawlJob(envId, job.jobId)
          .catch(() => undefined)
          .finally(() => {
            void refreshLibraryData(envId).catch(() => undefined);
          });
      }
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: "网页已抓取入库",
          description: job.url,
        }),
      );
      return;
    }
    setDismissedCrawlJobIds((prev) => prev.filter((id) => id !== job.jobId));
    setCrawlJobs((prev) => [job, ...prev.filter((item) => item.jobId !== job.jobId)]);
    const nextStates = new Map(activeCrawlJobStatesRef.current);
    nextStates.set(job.jobId, job.state);
    activeCrawlJobStatesRef.current = nextStates;
    if (job.state === "done") {
      if (envId) {
        void refreshLibraryData(envId).catch(() => undefined);
      }
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: "网页已抓取入库",
          description: job.url,
        }),
      );
      return;
    }
    toastManager.add(
      stackedThreadToast({
        type: "info",
        title: job.mode === "crawl" ? "已启动整站抓取" : "已启动网页抓取",
        description: job.url,
      }),
    );
  };

  const handleAttachmentsImported = (result: LibraryImportAttachmentsResponse) => {
    if (envId) {
      void refreshLibraryData(envId).catch(() => undefined);
    }
    const skippedSuffix = result.skipped.length > 0 ? `，跳过 ${result.skipped.length} 个` : "";
    toastManager.add(
      stackedThreadToast({
        type: result.imported.length > 0 ? "success" : "warning",
        title: `已导入 ${result.imported.length} 个附件${skippedSuffix}`,
      }),
    );
  };

  const handleClipCommitted = (
    result: LibraryClipCommitResponse,
    options?: { readonly autoClose?: boolean },
  ) => {
    if (envId) {
      void refreshLibraryData(envId).catch(() => undefined);
    }
    if (result.skipped) {
      toastManager.add(
        stackedThreadToast({
          type: "info",
          title: "资料库已有相同内容",
          description: result.entry.path,
        }),
      );
    } else {
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: result.overwritten ? "剪藏文档已覆盖更新" : "网页剪藏已存入资料库",
          description: `${result.entry.path}${result.indexTriggered ? "（后台更新索引中）" : ""}`,
        }),
      );
    }
    if (options?.autoClose && typeof window !== "undefined") {
      try {
        window.close();
      } catch {
        // Ignore browsers that block programmatic window.close().
      }
    }
  };

  const handleCloseClipDialog = () => {
    setClipDialogOpen(false);
    setClipOpenedFromBookmarklet(false);
    setIncomingClipStatus("idle");
    setIncomingClipPayload(null);
  };

  const openManualClipDialog = () => {
    setClipOpenedFromBookmarklet(false);
    setClipDialogOpen(true);
  };

  const sortedFolders = [...tree.folders].toSorted((left, right) =>
    left.path.localeCompare(right.path),
  );
  const visibleFiles: readonly LibraryFileEntry[] = selectedFolder
    ? tree.files.filter(
        (file) => file.folder === selectedFolder || file.folder.startsWith(`${selectedFolder}/`),
      )
    : tree.files;
  const visibleFilesSize = visibleFiles.reduce((sum, file) => sum + file.sizeBytes, 0);
  const visibleCrawlJobs = crawlJobs.filter((job) => !dismissedCrawlJobIds.includes(job.jobId));
  const isSearchView = searchResult !== null || searching || searchError !== null;
  const searchNoticeText = searchResult?.notice ?? null;
  const isSearchIndexingNotice =
    searchNoticeText !== null &&
    (searchResult?.indexState === "indexing" || status?.index.state === "indexing");
  const isSearchIndexNowReady =
    searchNoticeText !== null &&
    searchResult?.indexState === "indexing" &&
    status?.index.state === "ready";

  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background text-foreground">
        {loading ? (
          <div className="flex flex-1 items-center justify-center gap-2 text-sm text-muted-foreground">
            <Spinner size="sm" aria-hidden="true" />
            <span>正在加载本地资料库…</span>
          </div>
        ) : unavailable ? (
          <div className="flex flex-1 items-center justify-center p-6 text-sm text-muted-foreground">
            {unavailable}
          </div>
        ) : loadError ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-sm">
            <p className="text-destructive">{loadError}</p>
            <Button size="sm" variant="outline" onClick={() => void handleRetryBoot()}>
              重试
            </Button>
          </div>
        ) : (
          <>
            {/* Top Header */}
            <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-card/40 px-4 py-2.5">
              <div className="flex min-w-0 items-center gap-2">
                <Button
                  size="icon-xs"
                  variant="ghost"
                  aria-label="切换合集侧栏"
                  className="md:hidden"
                  onClick={() => setNarrowSidebarOpen((prev) => !prev)}
                >
                  <PanelLeftIcon className="size-4" />
                </Button>
                <LibraryBigIcon className="size-4 shrink-0 text-primary" aria-hidden="true" />
                <h1 className="truncate text-sm font-semibold text-foreground">本地资料库</h1>
                {renderIndexStatusPill(status)}
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                <Button
                  size="xs"
                  variant="outline"
                  disabled={reindexing || !status?.available || status.index.state === "indexing"}
                  onClick={() => void handleReindex()}
                >
                  {reindexing || status?.index.state === "indexing" ? (
                    <Spinner size="xs" aria-hidden="true" />
                  ) : (
                    <RefreshCwIcon className="size-3.5" />
                  )}
                  重建索引
                </Button>

                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  accept={LIBRARY_UPLOAD_ACCEPT}
                  className="hidden"
                  data-library-upload-input="true"
                  onChange={(event) => {
                    const files = event.target.files ? Array.from(event.target.files) : [];
                    event.target.value = "";
                    if (files.length > 0) {
                      void handleUploadFiles(files);
                    }
                  }}
                />
                <Button
                  size="xs"
                  disabled={uploading}
                  onClick={() => fileInputRef.current?.click()}
                >
                  {uploading ? (
                    <Spinner size="xs" aria-hidden="true" />
                  ) : (
                    <UploadIcon className="size-3.5" />
                  )}
                  上传文档
                </Button>

                <Button size="xs" variant="outline" onClick={() => setCrawlDialogOpen(true)}>
                  <GlobeIcon className="size-3.5" />
                  抓取入库
                </Button>

                <Button size="xs" variant="outline" onClick={openManualClipDialog}>
                  <ScissorsIcon className="size-3.5" />
                  剪藏网页
                </Button>

                <Button size="xs" variant="outline" onClick={() => setImportDialogOpen(true)}>
                  <PaperclipIcon className="size-3.5" />
                  历史附件
                </Button>
              </div>
            </header>

            {/* Body: Collection sidebar + main workspace */}
            <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
              {/* Left Collection Tree */}
              <aside
                className={`${
                  narrowSidebarOpen ? "flex" : "hidden md:flex"
                } w-52 shrink-0 flex-col border-r border-border/80 bg-card/30 lg:w-60`}
              >
                <div className="flex items-center justify-between border-b border-border/70 px-3 py-2">
                  <span className="text-xs font-medium text-muted-foreground">资料合集</span>
                  <Button
                    size="xs"
                    variant="ghost"
                    onClick={() => {
                      setCreatingFolder((prev) => !prev);
                      setNewFolderName("");
                    }}
                  >
                    <FolderPlusIcon className="size-3.5" />
                    新建合集
                  </Button>
                </div>

                {creatingFolder ? (
                  <form
                    className="space-y-1.5 border-b border-border/70 bg-muted/25 p-2.5"
                    onSubmit={(event) => {
                      event.preventDefault();
                      void handleCreateFolder();
                    }}
                  >
                    {selectedFolder ? (
                      <div className="truncate text-2xs text-muted-foreground">
                        位置：{selectedFolder}/
                      </div>
                    ) : null}
                    <Input
                      autoFocus
                      value={newFolderName}
                      onChange={(event) => setNewFolderName(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === "Escape") {
                          event.preventDefault();
                          setCreatingFolder(false);
                          setNewFolderName("");
                        }
                      }}
                      placeholder="合集名称，如 api-docs"
                      size="compact"
                    />
                    <div className="flex items-center justify-end gap-1">
                      <Button
                        size="xs"
                        variant="ghost"
                        disabled={folderBusy}
                        onClick={() => {
                          setCreatingFolder(false);
                          setNewFolderName("");
                        }}
                      >
                        取消
                      </Button>
                      <Button
                        size="xs"
                        type="submit"
                        disabled={folderBusy || !newFolderName.trim()}
                      >
                        创建
                      </Button>
                    </div>
                  </form>
                ) : null}

                <nav aria-label="资料合集列表" className="flex-1 space-y-0.5 overflow-y-auto p-2">
                  <button
                    type="button"
                    aria-current={selectedFolder === "" ? "page" : undefined}
                    onClick={() => {
                      setSelectedFolder("");
                      setConfirmDeleteFolderPath(null);
                      setNarrowSidebarOpen(false);
                    }}
                    className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors ${
                      selectedFolder === ""
                        ? "bg-accent font-medium text-accent-foreground"
                        : "text-foreground/85 hover:bg-accent/50"
                    }`}
                  >
                    <span className="flex min-w-0 items-center gap-1.5">
                      <LibraryBigIcon className="size-3.5 shrink-0 text-primary" />
                      <span className="truncate">全部资料</span>
                    </span>
                    <span className="shrink-0 text-2xs tabular-nums text-muted-foreground">
                      {tree.totalFiles}
                    </span>
                  </button>

                  {sortedFolders.map((folder: LibraryFolderEntry) => {
                    const active = selectedFolder === folder.path;
                    const confirmingDelete = confirmDeleteFolderPath === folder.path;
                    return (
                      <div
                        key={folder.path}
                        className={`group flex items-center gap-1 rounded-lg pr-1.5 transition-colors ${folderIndentClass(
                          folder.path,
                        )} ${
                          active
                            ? "bg-accent text-accent-foreground"
                            : "text-foreground/85 hover:bg-accent/50"
                        }`}
                      >
                        <button
                          type="button"
                          aria-current={active ? "page" : undefined}
                          onClick={() => {
                            setSelectedFolder(folder.path);
                            setConfirmDeleteFolderPath(null);
                            setNarrowSidebarOpen(false);
                          }}
                          className="flex min-w-0 flex-1 items-center gap-1.5 py-1.5 text-left text-xs"
                        >
                          {active ? (
                            <FolderOpenIcon className="size-3.5 shrink-0 text-primary" />
                          ) : (
                            <FolderIcon className="size-3.5 shrink-0 text-muted-foreground" />
                          )}
                          <span className="truncate font-medium">{folder.name}</span>
                        </button>

                        {confirmingDelete ? (
                          <div className="flex shrink-0 items-center gap-1">
                            <Button
                              size="micro"
                              variant="destructive"
                              disabled={folderBusy}
                              onClick={() => void handleDeleteFolder(folder.path)}
                            >
                              确认
                            </Button>
                            <Button
                              size="micro"
                              variant="ghost"
                              disabled={folderBusy}
                              onClick={() => setConfirmDeleteFolderPath(null)}
                            >
                              取消
                            </Button>
                          </div>
                        ) : (
                          <div className="flex shrink-0 items-center gap-1">
                            <span className="text-2xs tabular-nums text-muted-foreground">
                              {folder.fileCount}
                            </span>
                            <button
                              type="button"
                              aria-label={`删除合集 ${folder.path}`}
                              onClick={() => setConfirmDeleteFolderPath(folder.path)}
                              className="rounded p-0.5 text-muted-foreground opacity-0 transition-opacity hover:bg-background/80 hover:text-destructive focus-visible:opacity-100 group-hover:opacity-100"
                            >
                              <Trash2Icon className="size-3" />
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </nav>

                {status ? (
                  <div className="border-t border-border/70 px-3 py-2 text-2xs text-muted-foreground">
                    <div className="truncate">
                      共 {tree.totalFiles} 篇 · {formatLibraryBytes(tree.totalSizeBytes)}
                    </div>
                  </div>
                ) : null}
              </aside>

              {/* Main Area */}
              <main
                className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
                onDragEnter={handleDragEnter}
                onDragOver={handleDragOver}
                onDragLeave={handleDragLeave}
                onDrop={handleDrop}
              >
                {/* Drag-and-drop overlay */}
                {dragActive ? (
                  <div className="pointer-events-none absolute inset-3 z-30 flex flex-col items-center justify-center gap-2 rounded-xl border-2 border-dashed border-primary bg-primary/10 text-center backdrop-blur-xs">
                    <UploadIcon className="size-6 text-primary" />
                    <div className="text-sm font-medium text-foreground">
                      松开上传到「{selectedFolder || "根目录"}」
                    </div>
                    <div className="text-xs text-muted-foreground">
                      支持文本、Markdown、代码、PDF/Office、图片与音视频
                    </div>
                  </div>
                ) : null}

                {/* Multimodal Search Bar */}
                <div className="shrink-0 space-y-2 border-b border-border/80 bg-card/20 px-4 py-3">
                  <form
                    className="flex flex-wrap items-center gap-2"
                    onSubmit={(event) => {
                      event.preventDefault();
                      void executeSearch(searchQuery);
                    }}
                  >
                    <div className="flex min-w-52 flex-1 items-center gap-1.5 rounded-lg border border-input bg-background px-2.5 focus-within:border-ring focus-within:ring-2 focus-within:ring-inset focus-within:ring-ring/25">
                      {searching ? (
                        <Spinner size="xs" aria-hidden="true" className="shrink-0" />
                      ) : (
                        <SearchIcon
                          className="size-3.5 shrink-0 text-muted-foreground"
                          aria-hidden="true"
                        />
                      )}
                      <input
                        type="text"
                        aria-label="语义检索本地资料库"
                        value={searchQuery}
                        onChange={(event) => {
                          const nextVal = event.target.value;
                          setSearchQuery(nextVal);
                          if (!nextVal.trim() && searchResult !== null) {
                            handleClearSearch();
                          }
                        }}
                        placeholder="输入问题检索文本、PDF、图片与音视频…"
                        className="h-8 w-full min-w-0 bg-transparent text-xs text-foreground outline-none placeholder:text-muted-foreground"
                      />
                      {searchQuery || searchResult ? (
                        <button
                          type="button"
                          aria-label="清空检索"
                          onClick={handleClearSearch}
                          className="shrink-0 rounded p-0.5 text-muted-foreground hover:text-foreground"
                        >
                          <XIcon className="size-3.5" />
                        </button>
                      ) : null}
                    </div>

                    {selectedFolder ? (
                      <Button
                        size="xs"
                        variant={scopeToCurrentFolder ? "secondary" : "outline"}
                        onClick={() => {
                          const nextScoped = !scopeToCurrentFolder;
                          setScopeToCurrentFolder(nextScoped);
                          if (searchQuery.trim() && searchResult !== null) {
                            void executeSearch(
                              searchQuery,
                              selectedMediaTypes,
                              nextScoped ? selectedFolder : "",
                            );
                          }
                        }}
                      >
                        {scopeToCurrentFolder ? `仅 ${selectedFolder}` : "全部范围"}
                      </Button>
                    ) : null}

                    <Button
                      size="xs"
                      type="submit"
                      disabled={searching || !searchQuery.trim() || !status?.available}
                    >
                      检索
                    </Button>
                  </form>

                  {/* Compact Media Type Filter Capsules + Search Budget Toggle */}
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div
                      role="group"
                      aria-label="按媒体类型筛选"
                      className="flex flex-wrap items-center gap-1.5"
                    >
                      {MEDIA_FILTER_OPTIONS.map((option) => {
                        const active =
                          option.value === "all"
                            ? selectedMediaTypes.length === 0
                            : selectedMediaTypes.includes(option.value);
                        return (
                          <button
                            key={option.value}
                            type="button"
                            aria-pressed={active}
                            onClick={() => handleToggleMediaTypeFilter(option.value)}
                            className={`rounded-full border px-2.5 py-0.5 text-2xs transition-colors ${
                              active
                                ? "border-primary/60 bg-primary/15 font-medium text-primary"
                                : "border-border bg-background text-muted-foreground hover:text-foreground"
                            }`}
                          >
                            {option.label}
                          </button>
                        );
                      })}
                    </div>

                    <div className="flex items-center gap-1.5">
                      <span className="text-2xs text-muted-foreground">预算</span>
                      <div
                        role="group"
                        aria-label="搜索预算"
                        className="inline-flex items-center rounded-md border border-border bg-muted/30 p-0.5"
                      >
                        {SEARCH_BUDGET_OPTIONS.map((option) => {
                          const active = searchBudget === option.value;
                          return (
                            <button
                              key={option.value}
                              type="button"
                              aria-pressed={active}
                              onClick={() => handleSelectSearchBudget(option.value)}
                              className={`rounded px-2 py-0.5 text-2xs transition-colors ${
                                active
                                  ? "bg-background font-medium text-foreground shadow-2xs"
                                  : "text-muted-foreground hover:text-foreground"
                              }`}
                            >
                              {option.label}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  </div>

                  {/* Engine unavailable or index error banner */}
                  {status && !status.available ? (
                    <div
                      role="alert"
                      className="flex items-center justify-between gap-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-1.5 text-xs text-warning-foreground"
                    >
                      <span>
                        {status.errorMessage ??
                          "Hindsight 知识库暂不可用，仍可继续上传、抓取和浏览资料文件。"}
                      </span>
                    </div>
                  ) : status?.index.state === "error" && status.index.lastError ? (
                    <div
                      role="alert"
                      className="flex items-center justify-between gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-1.5 text-xs text-destructive"
                    >
                      <span className="truncate">索引异常：{status.index.lastError}</span>
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={reindexing}
                        onClick={() => void handleReindex()}
                      >
                        重试索引
                      </Button>
                    </div>
                  ) : status?.index.state === "indexing" && !searchNoticeText ? (
                    <div
                      role="status"
                      className="flex items-center gap-2 rounded-lg border border-info/35 bg-info/10 px-3 py-1.5 text-xs text-foreground"
                    >
                      <Spinner size="xs" aria-hidden="true" className="shrink-0" />
                      <span>正在后台构建索引，构建完成后即可检索</span>
                    </div>
                  ) : null}

                  {/* Active / Recent Crawl Jobs Banner */}
                  {visibleCrawlJobs.length > 0 ? (
                    <div className="space-y-1.5" data-library-crawl-banner="true">
                      {visibleCrawlJobs.map((job) => {
                        const badge = crawlStateBadge(job.state);
                        const active = job.state === "running" || job.state === "indexing";
                        const optionTags = formatCrawlJobOptionTags(job);
                        return (
                          <div
                            key={job.jobId}
                            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-card px-3 py-2 text-xs"
                          >
                            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                              <Badge variant={badge.variant} size="sm">
                                {active ? <Spinner size="xs" aria-hidden="true" /> : null}
                                {badge.label}
                              </Badge>
                              <span className="rounded bg-muted px-1.5 py-0.5 text-2xs text-muted-foreground">
                                {job.mode === "crawl" ? "整站" : "单页"}
                              </span>
                              <span className="min-w-0 truncate font-medium text-foreground">
                                {job.url}
                              </span>
                              <span className="text-muted-foreground">
                                已保存 {job.savedFiles} 篇
                              </span>
                              {job.folder ? (
                                <span className="text-muted-foreground">合集：{job.folder}</span>
                              ) : null}
                              {optionTags.map((tag) => (
                                <span
                                  key={tag}
                                  className="rounded bg-muted/70 px-1.5 py-0.5 text-2xs text-muted-foreground"
                                >
                                  {tag}
                                </span>
                              ))}
                              {job.error ? (
                                <span className="text-destructive">{job.error}</span>
                              ) : null}
                            </div>
                            <div className="flex shrink-0 items-center gap-1">
                              {active ? (
                                <Button
                                  size="xs"
                                  variant="outline"
                                  onClick={() => void handleCancelCrawl(job.jobId)}
                                >
                                  取消抓取
                                </Button>
                              ) : (
                                <Button
                                  size="icon-xs"
                                  variant="ghost"
                                  aria-label={`关闭抓取记录 ${job.url}`}
                                  onClick={() => handleDismissCrawl(job.jobId)}
                                >
                                  <XIcon className="size-3.5" />
                                </Button>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  ) : null}
                </div>

                {/* Main Scrollable Content: Search Hits OR File List */}
                <div className="min-h-0 flex-1 overflow-y-auto p-4">
                  {isSearchView ? (
                    <div className="space-y-3">
                      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                        <span>
                          {searching
                            ? "正在检索相关片段…"
                            : searchNoticeText
                              ? isSearchIndexNowReady
                                ? "索引已就绪，可重新检索"
                                : isSearchIndexingNotice
                                  ? "索引构建中，暂未执行检索"
                                  : "索引准备中"
                              : searchResult
                                ? `找到 ${searchResult.hits.length} 条结果 · ${searchResult.durationMs}ms`
                                : "检索出错"}
                        </span>
                        <Button size="xs" variant="ghost" onClick={handleClearSearch}>
                          返回文件列表
                        </Button>
                      </div>

                      {searchError ? (
                        <div
                          role="alert"
                          className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
                        >
                          {searchError}
                        </div>
                      ) : searching ? (
                        <div className="flex items-center justify-center gap-2 py-12 text-xs text-muted-foreground">
                          <Spinner size="xs" aria-hidden="true" />
                          <span>正在检索 Hindsight 知识库…</span>
                        </div>
                      ) : searchNoticeText ? (
                        <div
                          role="status"
                          className="flex flex-col items-center gap-3 rounded-xl border border-info/35 bg-info/10 px-4 py-8 text-center text-xs text-foreground"
                        >
                          <div className="flex items-center justify-center gap-2">
                            {isSearchIndexNowReady ? (
                              <CheckIcon
                                className="size-3.5 shrink-0 text-success"
                                aria-hidden="true"
                              />
                            ) : isSearchIndexingNotice ? (
                              <Spinner size="xs" aria-hidden="true" className="shrink-0" />
                            ) : null}
                            <span>
                              {isSearchIndexNowReady
                                ? "索引已构建完成，可立即重新检索。"
                                : searchNoticeText}
                            </span>
                          </div>
                          <Button
                            size="xs"
                            variant="outline"
                            disabled={searching}
                            onClick={() => void executeSearch(searchQuery)}
                          >
                            重新检索
                          </Button>
                        </div>
                      ) : searchResult && searchResult.hits.length === 0 ? (
                        <div className="rounded-xl border border-border bg-card/50 py-10 text-center text-xs text-muted-foreground">
                          未找到匹配片段，可调整媒体筛选或尝试其他关键词。
                        </div>
                      ) : searchResult ? (
                        <div className="space-y-2.5">
                          {searchResult.hits.map((hit: LibrarySearchHitData) => {
                            const hitMediaType = inferLibraryMediaType({
                              name: hit.fileName,
                              mimeType: hit.mimeType,
                              mediaType: hit.mediaType,
                            });
                            const timeRange = formatLibraryTimeRange(hit.startMs, hit.endMs);
                            const previewOptions = {
                              mediaType: hitMediaType,
                              ...(hitMediaType === "text"
                                ? {
                                    lineRange: {
                                      startLine: hit.startLine,
                                      endLine: hit.endLine,
                                    },
                                  }
                                : {}),
                              page: hit.page,
                              startMs: hit.startMs,
                              endMs: hit.endMs,
                              heading: hit.heading ?? hit.scope,
                            };
                            const thumbnailUrl =
                              envId &&
                              hit.hasPassageMedia &&
                              hit.documentId &&
                              (hitMediaType === "image" || hitMediaType === "document")
                                ? buildLibraryPassageMediaUrl(
                                    envId,
                                    hit.documentId,
                                    hit.passageIndex,
                                  )
                                : null;
                            return (
                              <div
                                key={hit.id}
                                className="rounded-xl border border-border bg-card p-3 transition-colors hover:border-ring/60"
                              >
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                  <button
                                    type="button"
                                    onClick={() => void openFilePreview(hit.path, previewOptions)}
                                    className="flex min-w-0 flex-wrap items-center gap-1.5 text-left text-xs font-semibold text-foreground hover:text-primary"
                                  >
                                    <LibraryMediaIcon
                                      mediaType={hitMediaType}
                                      className="size-3.5 shrink-0 text-primary"
                                    />
                                    <span className="truncate">{hit.fileName}</span>
                                    <Badge variant="secondary" size="sm">
                                      {libraryMediaTypeLabel(hitMediaType)}
                                    </Badge>
                                    {hit.folder ? (
                                      <Badge variant="outline" size="sm">
                                        {hit.folder}
                                      </Badge>
                                    ) : null}
                                    {hit.heading || hit.scope ? (
                                      <Badge variant="outline" size="sm">
                                        {hit.heading ?? hit.scope}
                                      </Badge>
                                    ) : null}
                                  </button>
                                  <div className="flex shrink-0 items-center gap-1.5">
                                    {typeof hit.page === "number" ? (
                                      <Badge variant="info" size="sm">
                                        第 {hit.page} 页
                                      </Badge>
                                    ) : timeRange ? (
                                      <Badge variant="info" size="sm">
                                        {timeRange}
                                      </Badge>
                                    ) : hitMediaType === "text" ? (
                                      <Badge variant="info" size="sm">
                                        L{hit.startLine}-L{hit.endLine}
                                      </Badge>
                                    ) : null}
                                    {hit.score !== null && hit.score > 0 ? (
                                      <Badge variant="secondary" size="sm">
                                        {hit.score.toFixed(2)}
                                      </Badge>
                                    ) : null}
                                    <Button
                                      size="xs"
                                      variant="ghost"
                                      onClick={() => void openFilePreview(hit.path, previewOptions)}
                                    >
                                      {hitMediaType === "text" ? "预览全文" : "打开预览"}
                                    </Button>
                                  </div>
                                </div>
                                {thumbnailUrl || hit.snippet ? (
                                  <div className="mt-2 flex items-start gap-3">
                                    {thumbnailUrl ? (
                                      <PassageThumbnail src={thumbnailUrl} alt={hit.fileName} />
                                    ) : null}
                                    {hit.snippet ? (
                                      <pre className="min-w-0 flex-1 whitespace-pre-wrap break-words rounded-lg bg-muted/40 px-3 py-2 font-mono text-xs leading-relaxed text-foreground/90">
                                        {hit.snippet}
                                      </pre>
                                    ) : null}
                                  </div>
                                ) : null}
                              </div>
                            );
                          })}
                        </div>
                      ) : null}
                    </div>
                  ) : visibleFiles.length === 0 ? (
                    <div className="flex h-full min-h-64 flex-col items-center justify-center rounded-xl border border-dashed border-border bg-card/30 px-6 py-10 text-center">
                      <LibraryBigIcon
                        className="mb-3 size-8 text-muted-foreground/70"
                        aria-hidden="true"
                      />
                      <h2 className="text-sm font-semibold text-foreground">
                        {selectedFolder ? `「${selectedFolder}」暂无文档` : "本地资料库暂无文档"}
                      </h2>
                      <p className="mt-1 max-w-sm text-xs text-muted-foreground">
                        上传本地文本、PDF/Office、图片或音视频，或抓取网页入库，在对话中用 @
                        本地资料库 引用。
                      </p>
                      <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
                        <Button size="sm" onClick={() => fileInputRef.current?.click()}>
                          <UploadIcon className="size-3.5" />
                          上传文档
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => setCrawlDialogOpen(true)}
                        >
                          <GlobeIcon className="size-3.5" />
                          抓取网页或整站
                        </Button>
                        <Button size="sm" variant="outline" onClick={openManualClipDialog}>
                          <ScissorsIcon className="size-3.5" />
                          剪藏网页
                        </Button>
                        <Button size="sm" variant="ghost" onClick={() => setImportDialogOpen(true)}>
                          <PaperclipIcon className="size-3.5" />
                          导入历史附件
                        </Button>
                      </div>
                    </div>
                  ) : (
                    <div className="space-y-2.5">
                      <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                        <span className="font-medium text-foreground">
                          {selectedFolder || "全部资料"}
                        </span>
                        <span>
                          {visibleFiles.length} 篇文档 · {formatLibraryBytes(visibleFilesSize)}
                        </span>
                      </div>

                      <div className="overflow-hidden rounded-xl border border-border bg-card">
                        <div className="divide-y divide-border/70">
                          {visibleFiles.map((file) => {
                            const isRenaming = renamingFilePath === file.path;
                            const isConfirmingDelete = confirmDeleteFilePath === file.path;
                            const rowBusy = fileActionBusyPath === file.path;
                            return (
                              <div
                                key={file.path}
                                className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 text-xs transition-colors hover:bg-accent/35"
                              >
                                {isRenaming ? (
                                  <form
                                    className="flex min-w-0 flex-1 items-center gap-2"
                                    onSubmit={(event) => {
                                      event.preventDefault();
                                      void handleRenameSubmit(file.path);
                                    }}
                                  >
                                    <Input
                                      autoFocus
                                      aria-label={`重命名 ${file.name}`}
                                      value={renameValue}
                                      onChange={(event) => setRenameValue(event.target.value)}
                                      onKeyDown={(event) => {
                                        if (event.key === "Escape") {
                                          event.preventDefault();
                                          setRenamingFilePath(null);
                                        }
                                      }}
                                      size="compact"
                                    />
                                    <Button
                                      size="xs"
                                      type="submit"
                                      disabled={rowBusy || !renameValue.trim()}
                                    >
                                      保存
                                    </Button>
                                    <Button
                                      size="xs"
                                      variant="ghost"
                                      disabled={rowBusy}
                                      onClick={() => setRenamingFilePath(null)}
                                    >
                                      取消
                                    </Button>
                                  </form>
                                ) : (
                                  <>
                                    <button
                                      type="button"
                                      onClick={() =>
                                        void openFilePreview(file.path, {
                                          mediaType: inferLibraryMediaType(file),
                                          ...(file.archify ? { archify: file.archify } : {}),
                                        })
                                      }
                                      className="flex min-w-0 flex-1 items-center gap-2 text-left"
                                    >
                                      {file.archify?.isArchify ? (
                                        <NetworkIcon
                                          className="size-4 shrink-0 text-primary/85"
                                          aria-hidden="true"
                                        />
                                      ) : (
                                        <LibraryMediaIcon
                                          mediaType={inferLibraryMediaType(file)}
                                          className="size-4 shrink-0 text-primary/85"
                                        />
                                      )}
                                      <span className="truncate font-medium text-foreground hover:text-primary">
                                        {file.name}
                                      </span>
                                      {file.archify?.isArchify ? (
                                        <>
                                          <Badge variant="info" size="sm">
                                            {file.archify.kind === "explainer"
                                              ? "Archify 说明页"
                                              : "Archify 架构图"}
                                          </Badge>
                                          {file.archify.hasBlueprint ? (
                                            <Badge variant="secondary" size="sm">
                                              含蓝图
                                            </Badge>
                                          ) : null}
                                        </>
                                      ) : inferLibraryMediaType(file) !== "text" ? (
                                        <Badge variant="outline" size="sm">
                                          {libraryMediaTypeLabel(inferLibraryMediaType(file))}
                                        </Badge>
                                      ) : null}
                                      {!selectedFolder && file.folder ? (
                                        <Badge variant="secondary" size="sm">
                                          {file.folder}
                                        </Badge>
                                      ) : null}
                                    </button>

                                    <div className="flex shrink-0 items-center gap-3 text-muted-foreground">
                                      <span className="hidden tabular-nums sm:inline">
                                        {formatLibraryBytes(file.sizeBytes)}
                                      </span>
                                      <span className="hidden tabular-nums lg:inline">
                                        {formatLibraryTimestamp(file.updatedAt)}
                                      </span>

                                      {isConfirmingDelete ? (
                                        <div className="flex items-center gap-1">
                                          <Button
                                            size="xs"
                                            variant="destructive"
                                            disabled={rowBusy}
                                            onClick={() => void handleDeleteFile(file.path)}
                                          >
                                            确认删除
                                          </Button>
                                          <Button
                                            size="xs"
                                            variant="ghost"
                                            disabled={rowBusy}
                                            onClick={() => setConfirmDeleteFilePath(null)}
                                          >
                                            取消
                                          </Button>
                                        </div>
                                      ) : (
                                        <div className="flex items-center gap-0.5">
                                          <Button
                                            size="icon-xs"
                                            variant="ghost"
                                            aria-label={`预览 ${file.name}`}
                                            onClick={() =>
                                              void openFilePreview(file.path, {
                                                mediaType: inferLibraryMediaType(file),
                                                ...(file.archify ? { archify: file.archify } : {}),
                                              })
                                            }
                                          >
                                            <EyeIcon className="size-3.5" />
                                          </Button>
                                          <Button
                                            size="icon-xs"
                                            variant="ghost"
                                            aria-label={`重命名 ${file.name}`}
                                            onClick={() => {
                                              setConfirmDeleteFilePath(null);
                                              setRenamingFilePath(file.path);
                                              setRenameValue(file.path);
                                            }}
                                          >
                                            <PencilIcon className="size-3.5" />
                                          </Button>
                                          <Button
                                            size="icon-xs"
                                            variant="ghost-destructive"
                                            aria-label={`删除 ${file.name}`}
                                            onClick={() => {
                                              setRenamingFilePath(null);
                                              setConfirmDeleteFilePath(file.path);
                                            }}
                                          >
                                            <Trash2Icon className="size-3.5" />
                                          </Button>
                                        </div>
                                      )}
                                    </div>
                                  </>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              </main>
            </div>
          </>
        )}
      </div>

      {/* Portaled Modals */}
      {envId ? (
        <>
          <LibraryCrawlDialog
            open={crawlDialogOpen}
            environmentId={envId}
            folders={sortedFolders}
            defaultFolder={selectedFolder}
            onStarted={handleCrawlStarted}
            onClose={() => setCrawlDialogOpen(false)}
          />
          <LibraryClipDialog
            open={clipDialogOpen}
            environmentId={envId}
            folders={sortedFolders}
            defaultFolder={selectedFolder}
            openedFromBookmarklet={clipOpenedFromBookmarklet}
            incomingStatus={incomingClipStatus}
            incomingPayload={incomingClipPayload}
            incomingVersion={incomingClipVersion}
            onCommitted={handleClipCommitted}
            onClose={handleCloseClipDialog}
          />
          <LibraryImportAttachmentsDialog
            open={importDialogOpen}
            environmentId={envId}
            folders={sortedFolders}
            defaultFolder={selectedFolder}
            onImported={handleAttachmentsImported}
            onClose={() => setImportDialogOpen(false)}
          />
        </>
      ) : null}

      <LibraryFilePreviewModal
        envId={envId}
        preview={previewModal}
        onRetry={() => {
          if (previewModal) {
            void openFilePreview(previewModal.path, {
              ...(previewModal.mediaType ? { mediaType: previewModal.mediaType } : {}),
              ...(previewModal.archify ? { archify: previewModal.archify } : {}),
              ...(previewModal.lineRange ? { lineRange: previewModal.lineRange } : {}),
              ...(previewModal.page !== undefined ? { page: previewModal.page } : {}),
              ...(previewModal.startMs !== undefined ? { startMs: previewModal.startMs } : {}),
              ...(previewModal.endMs !== undefined ? { endMs: previewModal.endMs } : {}),
              ...(previewModal.heading !== undefined ? { heading: previewModal.heading } : {}),
            });
          }
        }}
        onClose={closeFilePreview}
      />
    </SidebarInset>
  );
}
