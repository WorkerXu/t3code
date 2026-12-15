/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom workbench library attachment import dialog */
import {
  ArrowLeftIcon,
  CheckIcon,
  DownloadIcon,
  ExternalLinkIcon,
  EyeIcon,
  FileIcon,
  FileTextIcon,
  FilmIcon,
  ImageIcon,
  MusicIcon,
  PaperclipIcon,
  RefreshCwIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Spinner } from "../../components/ui/spinner";
import {
  WorkbenchApiError,
  buildLibraryHistoricalAttachmentRawUrl,
  fetchLibraryHistoricalAttachmentText,
  fetchLibraryHistoricalAttachments,
  importLibraryHistoricalAttachments,
  type LibraryFolderEntry,
  type LibraryHistoricalAttachmentData,
  type LibraryImportAttachmentsResponse,
  type LibraryMediaType,
} from "../workbench/api";
import {
  formatLibraryBytes,
  formatLibraryTimestamp,
  inferLibraryMediaType,
  isPdfLibraryFile,
  libraryMediaTypeLabel,
  normalizeLibraryFolderPath,
  useFocusLibraryDialogInput,
  useLibraryDialogEscape,
} from "./libraryHelpers";

type AttachmentMediaFilter = "all" | LibraryMediaType;

const ATTACHMENT_MEDIA_FILTER_OPTIONS: readonly {
  readonly value: AttachmentMediaFilter;
  readonly label: string;
}[] = [
  { value: "all", label: "全部" },
  { value: "image", label: "图片" },
  { value: "document", label: "文档" },
  { value: "text", label: "文本" },
  { value: "audio", label: "音频" },
  { value: "video", label: "视频" },
];

function AttachmentMediaIcon({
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

function AttachmentThumbnail({ src, alt }: { readonly src: string; readonly alt: string }) {
  const [failed, setFailed] = useState(false);
  return (
    <span className="relative flex size-10 shrink-0 items-center justify-center overflow-hidden rounded-md border border-border bg-muted/40">
      {failed ? <ImageIcon className="size-4 text-muted-foreground" aria-hidden="true" /> : null}
      <img
        src={src}
        alt={alt}
        loading="lazy"
        onError={() => setFailed(true)}
        className={
          failed
            ? "pointer-events-none absolute size-full opacity-0"
            : "size-10 rounded-md object-cover"
        }
      />
    </span>
  );
}

function HistoricalAttachmentImagePreview({
  src,
  alt,
}: {
  readonly src: string;
  readonly alt: string;
}) {
  const [failed, setFailed] = useState(false);
  return (
    <div className="flex h-full flex-col items-center justify-center gap-2 py-2">
      <img
        src={src}
        alt={alt}
        onError={() => setFailed(true)}
        className="max-h-[54vh] max-w-full rounded-lg border border-border bg-muted/20 object-contain"
      />
      {failed ? (
        <p className="text-xs text-muted-foreground">
          图片未能内联加载，可点击右上角「新标签打开」查看。
        </p>
      ) : null}
    </div>
  );
}

type TextPreviewState =
  | { readonly status: "loading" }
  | { readonly status: "loaded"; readonly content: string; readonly truncated: boolean }
  | { readonly status: "error"; readonly message: string };

function HistoricalAttachmentTextPreview({
  environmentId,
  attachmentId,
}: {
  readonly environmentId: string;
  readonly attachmentId: string;
}) {
  const [attempt, setAttempt] = useState(0);
  return (
    <HistoricalAttachmentTextPreviewLoader
      key={attempt}
      environmentId={environmentId}
      attachmentId={attachmentId}
      onRetry={() => setAttempt((prev) => prev + 1)}
    />
  );
}

function HistoricalAttachmentTextPreviewLoader({
  environmentId,
  attachmentId,
  onRetry,
}: {
  readonly environmentId: string;
  readonly attachmentId: string;
  readonly onRetry: () => void;
}) {
  const [state, setState] = useState<TextPreviewState>({ status: "loading" });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads UTF-8 text preview when inspecting a historical text attachment
  useEffect(() => {
    const controller = new AbortController();
    void fetchLibraryHistoricalAttachmentText(environmentId, attachmentId, controller.signal)
      .then((res) => {
        if (controller.signal.aborted) return;
        setState({ status: "loaded", content: res.content, truncated: res.truncated });
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        setState({
          status: "error",
          message: err instanceof WorkbenchApiError ? err.message : "读取文本内容失败。",
        });
      });
    return () => {
      controller.abort();
    };
  }, [attachmentId, environmentId]);

  if (state.status === "loading") {
    return (
      <div className="flex items-center justify-center gap-2 py-12 text-xs text-muted-foreground">
        <Spinner size="xs" aria-hidden="true" />
        <span>正在读取文本内容…</span>
      </div>
    );
  }

  if (state.status === "error") {
    return (
      <div
        role="alert"
        className="flex flex-col items-center gap-2 py-10 text-center text-xs text-destructive"
      >
        <span>{state.message}</span>
        <Button size="xs" variant="outline" onClick={onRetry}>
          重试
        </Button>
      </div>
    );
  }

  return (
    <div className="space-y-2">
      {state.truncated ? (
        <div className="flex items-center gap-2 rounded-md border border-border bg-muted/40 px-2.5 py-1.5 text-2xs text-muted-foreground">
          <Badge variant="warning" size="sm">
            已截断
          </Badge>
          <span>内容较长，仅预览前 64 KB，导入后将保留完整原文件。</span>
        </div>
      ) : null}
      <pre className="whitespace-pre-wrap break-words rounded-lg border border-border bg-muted/20 p-3 font-mono text-xs leading-relaxed text-foreground">
        {state.content || "（空文件）"}
      </pre>
    </div>
  );
}

interface LibraryImportAttachmentsDialogProps {
  readonly open: boolean;
  readonly environmentId: string;
  readonly folders: readonly LibraryFolderEntry[];
  readonly defaultFolder: string;
  readonly onImported: (result: LibraryImportAttachmentsResponse) => void;
  readonly onClose: () => void;
}

export function LibraryImportAttachmentsDialog({
  open,
  environmentId,
  folders,
  defaultFolder,
  onImported,
  onClose,
}: LibraryImportAttachmentsDialogProps) {
  if (!open) return null;
  return (
    <LibraryImportAttachmentsDialogInner
      key={`${environmentId}:${defaultFolder}`}
      environmentId={environmentId}
      folders={folders}
      defaultFolder={defaultFolder}
      onImported={onImported}
      onClose={onClose}
    />
  );
}

function LibraryImportAttachmentsDialogInner({
  environmentId,
  folders,
  defaultFolder,
  onImported,
  onClose,
}: Omit<LibraryImportAttachmentsDialogProps, "open">) {
  const [loading, setLoading] = useState(true);
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [items, setItems] = useState<readonly LibraryHistoricalAttachmentData[]>([]);
  const [filterText, setFilterText] = useState("");
  const [mediaFilter, setMediaFilter] = useState<AttachmentMediaFilter>("all");
  const [folderInput, setFolderInput] = useState(defaultFolder);
  const [selectedIds, setSelectedIds] = useState<readonly string[]>([]);
  const [previewAttachmentId, setPreviewAttachmentId] = useState<string | null>(null);

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const filterInputRef = useRef<HTMLInputElement | null>(null);

  const previewItem = previewAttachmentId
    ? (items.find((item) => item.attachmentId === previewAttachmentId) ?? null)
    : null;

  useFocusLibraryDialogInput(true, dialogRef, filterInputRef, "import-attachments");
  useLibraryDialogEscape(true, () => {
    if (importing) return;
    if (previewItem) {
      setPreviewAttachmentId(null);
      return;
    }
    onClose();
  });

  const loadAttachments = async (signal?: AbortSignal) => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetchLibraryHistoricalAttachments(environmentId, signal);
      if (signal?.aborted) return;
      setItems(res.items);
      setLoading(false);
    } catch (err) {
      if (signal?.aborted) return;
      setError(err instanceof WorkbenchApiError ? err.message : "读取历史附件列表失败。");
      setLoading(false);
    }
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads historical multimodal attachments when the import dialog opens
  useEffect(() => {
    const controller = new AbortController();
    void fetchLibraryHistoricalAttachments(environmentId, controller.signal)
      .then((res) => {
        if (controller.signal.aborted) return;
        setItems(res.items);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        setError(err instanceof WorkbenchApiError ? err.message : "读取历史附件列表失败。");
        setLoading(false);
      });
    return () => {
      controller.abort();
    };
  }, [environmentId]);

  const needle = filterText.trim().toLocaleLowerCase();
  const visibleItems = items.filter((item) => {
    const mediaType = inferLibraryMediaType({
      name: item.fileName,
      extension: item.extension,
      mimeType: item.mimeType,
      mediaType: item.mediaType,
    });
    if (mediaFilter !== "all" && mediaType !== mediaFilter) {
      return false;
    }
    if (!needle) return true;
    return (
      item.fileName.toLocaleLowerCase().includes(needle) ||
      item.threadTitle.toLocaleLowerCase().includes(needle)
    );
  });

  const allVisibleSelected =
    visibleItems.length > 0 &&
    visibleItems.every((item) => selectedIds.includes(item.attachmentId));

  const toggleItem = (attachmentId: string) => {
    setSelectedIds((prev) =>
      prev.includes(attachmentId)
        ? prev.filter((id) => id !== attachmentId)
        : [...prev, attachmentId],
    );
  };

  const toggleAllVisible = () => {
    if (allVisibleSelected) {
      const visibleSet = new Set(visibleItems.map((item) => item.attachmentId));
      setSelectedIds((prev) => prev.filter((id) => !visibleSet.has(id)));
      return;
    }
    const next = new Set(selectedIds);
    for (const item of visibleItems) {
      next.add(item.attachmentId);
    }
    setSelectedIds([...next]);
  };

  const handleImport = async () => {
    if (selectedIds.length === 0) return;
    setImporting(true);
    setError(null);
    const folder = normalizeLibraryFolderPath(folderInput);
    try {
      const result = await importLibraryHistoricalAttachments(environmentId, {
        attachmentIds: selectedIds,
        ...(folder ? { folder } : {}),
      });
      onImported(result);
      onClose();
    } catch (err) {
      setError(err instanceof WorkbenchApiError ? err.message : "导入历史附件失败，请重试。");
      setImporting(false);
    }
  };

  const previewMediaType = previewItem
    ? inferLibraryMediaType({
        name: previewItem.fileName,
        extension: previewItem.extension,
        mimeType: previewItem.mimeType,
        mediaType: previewItem.mediaType,
      })
    : null;
  const previewIsPdf =
    previewItem !== null &&
    previewMediaType === "document" &&
    isPdfLibraryFile({
      name: previewItem.fileName,
      extension: previewItem.extension,
      mimeType: previewItem.mimeType,
    });
  const previewRawUrl = previewItem
    ? buildLibraryHistoricalAttachmentRawUrl(environmentId, previewItem.attachmentId)
    : null;
  const previewDownloadUrl = previewItem
    ? buildLibraryHistoricalAttachmentRawUrl(environmentId, previewItem.attachmentId, {
        download: true,
      })
    : null;
  const previewChecked = previewItem !== null && selectedIds.includes(previewItem.attachmentId);

  const content = (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-label="导入历史对话附件"
      tabIndex={-1}
      onClick={(event) => {
        if (event.target === event.currentTarget && !importing) {
          onClose();
        }
      }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-background/75 p-4 backdrop-blur-xs"
    >
      <div
        className={
          previewItem
            ? "flex h-[84vh] max-h-full w-full max-w-5xl flex-col rounded-xl border border-border bg-card shadow-xl"
            : "flex max-h-[84vh] w-full max-w-2xl flex-col rounded-xl border border-border bg-card shadow-xl"
        }
      >
        <div className="flex items-center justify-between border-b border-border px-4 py-3">
          <div className="flex items-center gap-2">
            <PaperclipIcon className="size-4 text-primary" aria-hidden="true" />
            <h2 className="text-sm font-semibold text-foreground">导入历史对话附件</h2>
          </div>
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label="关闭导入弹窗"
            disabled={importing}
            onClick={onClose}
          >
            <XIcon className="size-4" />
          </Button>
        </div>

        <div className="flex min-h-0 flex-1 overflow-hidden">
          <div
            className={
              previewItem
                ? "hidden min-w-0 flex-col overflow-hidden md:flex md:w-[22rem] md:shrink-0 md:border-r md:border-border lg:w-96"
                : "flex min-w-0 flex-1 flex-col overflow-hidden"
            }
          >
            <div className="space-y-2.5 border-b border-border px-4 py-3">
              <div className="flex flex-wrap items-center gap-2">
                <div className="min-w-40 flex-1">
                  <Input
                    ref={filterInputRef}
                    autoFocus
                    value={filterText}
                    onChange={(event) => setFilterText(event.target.value)}
                    placeholder="筛选文件名或来源对话…"
                    size="sm"
                  />
                </div>
                <div className="flex items-center gap-1.5">
                  <label
                    htmlFor="library-import-folder"
                    className="shrink-0 text-xs text-muted-foreground"
                  >
                    目标合集
                  </label>
                  <select
                    id="library-import-folder"
                    aria-label="导入目标合集"
                    value={folderInput}
                    onChange={(event) => setFolderInput(event.target.value)}
                    className="h-7 rounded-md border border-input bg-background px-2 text-xs text-foreground outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/30"
                  >
                    <option value="">根目录</option>
                    {folders.map((folder) => (
                      <option key={folder.path} value={folder.path}>
                        {folder.path}
                      </option>
                    ))}
                  </select>
                </div>
                <Button
                  size="icon-xs"
                  variant="outline"
                  aria-label="刷新附件列表"
                  disabled={loading || importing}
                  onClick={() => void loadAttachments()}
                >
                  <RefreshCwIcon className="size-3.5" />
                </Button>
              </div>

              <div
                role="group"
                aria-label="按媒体类型筛选附件"
                className="flex flex-wrap items-center gap-1.5"
              >
                {ATTACHMENT_MEDIA_FILTER_OPTIONS.map((option) => {
                  const active = mediaFilter === option.value;
                  return (
                    <button
                      key={option.value}
                      type="button"
                      aria-pressed={active}
                      onClick={() => setMediaFilter(option.value)}
                      className={
                        active
                          ? "rounded-full border border-primary/60 bg-primary/15 px-2.5 py-0.5 text-2xs font-medium text-primary transition-colors"
                          : "rounded-full border border-border bg-background px-2.5 py-0.5 text-2xs text-muted-foreground transition-colors hover:text-foreground"
                      }
                    >
                      {option.label}
                    </button>
                  );
                })}
              </div>

              {visibleItems.length > 0 ? (
                <div className="flex items-center justify-between text-xs text-muted-foreground">
                  <span>
                    {visibleItems.length === items.length
                      ? `共 ${items.length} 个可导入附件`
                      : `显示 ${visibleItems.length} / ${items.length} 个附件`}
                  </span>
                  <button
                    type="button"
                    onClick={toggleAllVisible}
                    className="font-medium text-primary hover:underline"
                  >
                    {allVisibleSelected ? "取消全选" : "全选当前"}
                  </button>
                </div>
              ) : null}
            </div>

            <div className="min-h-40 flex-1 overflow-y-auto p-2">
              {loading ? (
                <div className="flex items-center justify-center gap-2 py-10 text-xs text-muted-foreground">
                  <Spinner size="xs" aria-hidden="true" />
                  <span>正在扫描历史附件…</span>
                </div>
              ) : error ? (
                <div className="flex flex-col items-center gap-2 py-8 text-center text-xs text-destructive">
                  <span>{error}</span>
                  <Button size="xs" variant="outline" onClick={() => void loadAttachments()}>
                    重试
                  </Button>
                </div>
              ) : visibleItems.length === 0 ? (
                <div className="py-10 text-center text-xs text-muted-foreground">
                  {items.length === 0 ? "暂无可导入的历史附件" : "没有匹配的历史附件"}
                </div>
              ) : (
                <div className="space-y-1">
                  {visibleItems.map((item) => {
                    const checked = selectedIds.includes(item.attachmentId);
                    const isPreviewing = previewItem?.attachmentId === item.attachmentId;
                    const mediaType = inferLibraryMediaType({
                      name: item.fileName,
                      extension: item.extension,
                      mimeType: item.mimeType,
                      mediaType: item.mediaType,
                    });
                    const thumbUrl =
                      mediaType === "image"
                        ? buildLibraryHistoricalAttachmentRawUrl(environmentId, item.attachmentId)
                        : null;
                    return (
                      <div
                        key={item.attachmentId}
                        data-attachment-id={item.attachmentId}
                        className={
                          isPreviewing
                            ? "flex items-center gap-2 rounded-lg bg-primary/10 px-2.5 py-2 text-xs ring-1 ring-primary/40 transition-colors"
                            : checked
                              ? "flex items-center gap-2 rounded-lg bg-accent/70 px-2.5 py-2 text-xs text-foreground transition-colors"
                              : "flex items-center gap-2 rounded-lg px-2.5 py-2 text-xs transition-colors hover:bg-accent/40"
                        }
                      >
                        <button
                          type="button"
                          role="checkbox"
                          aria-checked={checked}
                          aria-label={
                            checked ? `取消选择 ${item.fileName}` : `选择 ${item.fileName}`
                          }
                          onClick={() => toggleItem(item.attachmentId)}
                          className={
                            checked
                              ? "flex size-4 shrink-0 items-center justify-center rounded border border-primary bg-primary text-primary-foreground focus-visible:outline-2 focus-visible:outline-ring"
                              : "flex size-4 shrink-0 items-center justify-center rounded border border-border bg-background focus-visible:outline-2 focus-visible:outline-ring"
                          }
                        >
                          {checked ? <CheckIcon className="size-3" /> : null}
                        </button>

                        {thumbUrl ? (
                          <button
                            type="button"
                            aria-label={`预览缩略图 ${item.fileName}`}
                            onClick={() => setPreviewAttachmentId(item.attachmentId)}
                            className="shrink-0 rounded-md focus-visible:outline-2 focus-visible:outline-ring"
                          >
                            <AttachmentThumbnail
                              key={thumbUrl}
                              src={thumbUrl}
                              alt={item.fileName}
                            />
                          </button>
                        ) : (
                          <span className="flex size-10 shrink-0 items-center justify-center rounded-md border border-border bg-muted/40 text-muted-foreground">
                            <AttachmentMediaIcon mediaType={mediaType} className="size-4" />
                          </span>
                        )}

                        <button
                          type="button"
                          aria-pressed={checked}
                          onClick={() => toggleItem(item.attachmentId)}
                          className="min-w-0 flex-1 text-left focus-visible:outline-2 focus-visible:outline-ring"
                        >
                          <div className="flex items-center gap-1.5">
                            <span className="truncate font-medium text-foreground">
                              {item.fileName}
                            </span>
                            {mediaType !== "text" ? (
                              <Badge variant="info" size="sm">
                                {libraryMediaTypeLabel(mediaType)}
                              </Badge>
                            ) : null}
                            {item.extension ? (
                              <Badge variant="secondary" size="sm">
                                {item.extension}
                              </Badge>
                            ) : null}
                          </div>
                          <div className="mt-0.5 flex flex-wrap items-center gap-2 text-2xs text-muted-foreground">
                            <span className="truncate">
                              对话：{item.threadTitle || "未命名对话"}
                            </span>
                            <span>{formatLibraryBytes(item.sizeBytes)}</span>
                            <span>{formatLibraryTimestamp(item.createdAt)}</span>
                          </div>
                        </button>

                        <Button
                          size="icon-xs"
                          variant={isPreviewing ? "secondary" : "ghost-muted"}
                          aria-label={`预览 ${item.fileName}`}
                          aria-pressed={isPreviewing}
                          onClick={() => setPreviewAttachmentId(item.attachmentId)}
                        >
                          <EyeIcon className="size-3.5" />
                        </Button>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>

          {previewItem && previewMediaType && previewRawUrl && previewDownloadUrl ? (
            <section
              aria-label="附件内容预览"
              className="flex min-w-0 flex-1 flex-col overflow-hidden bg-muted/10"
            >
              <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-2.5">
                <div className="flex min-w-0 items-center gap-1.5">
                  <span className="md:hidden">
                    <Button size="xs" variant="ghost" onClick={() => setPreviewAttachmentId(null)}>
                      <ArrowLeftIcon className="size-3.5" />
                      返回列表
                    </Button>
                  </span>
                  <AttachmentMediaIcon
                    mediaType={previewMediaType}
                    className="size-4 shrink-0 text-primary"
                  />
                  <h3 className="min-w-0 truncate text-xs font-semibold text-foreground">
                    {previewItem.fileName}
                  </h3>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <Button
                    size="xs"
                    variant={previewChecked ? "outline" : "default"}
                    disabled={importing}
                    onClick={() => toggleItem(previewItem.attachmentId)}
                  >
                    {previewChecked ? (
                      <>
                        <CheckIcon className="size-3.5 text-primary" />
                        取消勾选
                      </>
                    ) : (
                      "勾选导入"
                    )}
                  </Button>
                  {previewMediaType === "image" ||
                  previewIsPdf ||
                  previewMediaType === "video" ||
                  previewMediaType === "audio" ? (
                    <a
                      href={previewRawUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex h-6 items-center gap-1 rounded-md border border-input bg-background px-2 text-xs font-medium text-foreground transition-colors hover:bg-accent"
                    >
                      <ExternalLinkIcon className="size-3" aria-hidden="true" />
                      新标签打开
                    </a>
                  ) : null}
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    aria-label="关闭预览"
                    onClick={() => setPreviewAttachmentId(null)}
                  >
                    <XIcon className="size-3.5" />
                  </Button>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2 border-b border-border/70 bg-muted/30 px-4 py-1.5 text-2xs text-muted-foreground">
                <Badge variant="secondary" size="sm">
                  {libraryMediaTypeLabel(previewMediaType)}
                </Badge>
                {previewItem.extension ? (
                  <Badge variant="outline" size="sm">
                    {previewItem.extension}
                  </Badge>
                ) : null}
                <span>{formatLibraryBytes(previewItem.sizeBytes)}</span>
                <span>·</span>
                <span>{formatLibraryTimestamp(previewItem.createdAt)}</span>
                <span>·</span>
                <span className="truncate">对话：{previewItem.threadTitle || "未命名对话"}</span>
              </div>

              <div className="min-h-0 flex-1 overflow-y-auto p-4">
                {previewMediaType === "image" ? (
                  <HistoricalAttachmentImagePreview
                    key={previewRawUrl}
                    src={previewRawUrl}
                    alt={previewItem.fileName}
                  />
                ) : previewIsPdf ? (
                  // oxlint-disable-next-line react/iframe-missing-sandbox -- Chromium's PDF plugin requires an unsandboxed frame; src is a local library historical attachment endpoint.
                  <iframe
                    src={previewRawUrl}
                    title={previewItem.fileName}
                    className="h-[56vh] w-full rounded-lg border border-border bg-background"
                  />
                ) : previewMediaType === "document" ? (
                  <div className="flex flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-border bg-muted/20 px-6 py-12 text-center">
                    <FileIcon className="size-10 text-primary/75" aria-hidden="true" />
                    <div className="space-y-1">
                      <div className="text-sm font-medium text-foreground">
                        {previewItem.fileName}
                      </div>
                      <div className="text-xs text-muted-foreground">
                        {`${previewItem.extension || "文档"} · ${formatLibraryBytes(previewItem.sizeBytes)}`}
                      </div>
                      <div className="text-xs text-muted-foreground">
                        该文档格式暂不支持内联预览，可下载查看原文件
                      </div>
                    </div>
                    <a
                      href={previewDownloadUrl}
                      download={previewItem.fileName}
                      className="inline-flex h-8 items-center gap-1.5 rounded-md bg-primary px-3 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90"
                    >
                      <DownloadIcon className="size-3.5" aria-hidden="true" />
                      下载原文件
                    </a>
                  </div>
                ) : previewMediaType === "audio" ? (
                  <div className="flex flex-col items-center justify-center gap-3 py-10">
                    <MusicIcon className="size-10 text-primary/75" aria-hidden="true" />
                    <audio controls src={previewRawUrl} className="w-full max-w-md" />
                  </div>
                ) : previewMediaType === "video" ? (
                  <div className="flex items-center justify-center">
                    <video
                      controls
                      src={previewRawUrl}
                      className="max-h-[56vh] w-full rounded-lg border border-border bg-muted/30"
                    />
                  </div>
                ) : (
                  <HistoricalAttachmentTextPreview
                    key={`${environmentId}:${previewItem.attachmentId}`}
                    environmentId={environmentId}
                    attachmentId={previewItem.attachmentId}
                  />
                )}
              </div>
            </section>
          ) : null}
        </div>

        <div className="flex items-center justify-between border-t border-border px-4 py-2.5 text-xs">
          <span className="text-muted-foreground">已选 {selectedIds.length} 个附件</span>
          <div className="flex items-center gap-2">
            <Button size="xs" variant="ghost" disabled={importing} onClick={onClose}>
              取消
            </Button>
            <Button
              size="xs"
              disabled={importing || selectedIds.length === 0}
              onClick={() => void handleImport()}
            >
              {importing ? (
                <>
                  <Spinner size="xs" aria-hidden="true" />
                  导入中…
                </>
              ) : (
                "导入到资料库"
              )}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );

  return typeof document !== "undefined" ? createPortal(content, document.body) : content;
}
