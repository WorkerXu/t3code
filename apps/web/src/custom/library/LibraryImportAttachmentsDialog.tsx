/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom workbench library attachment import dialog */
import { CheckIcon, PaperclipIcon, RefreshCwIcon, XIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Spinner } from "../../components/ui/spinner";
import {
  WorkbenchApiError,
  fetchLibraryHistoricalAttachments,
  importLibraryHistoricalAttachments,
  type LibraryFolderEntry,
  type LibraryHistoricalAttachmentData,
  type LibraryImportAttachmentsResponse,
} from "../workbench/api";
import {
  formatLibraryBytes,
  formatLibraryTimestamp,
  inferLibraryMediaType,
  libraryMediaTypeLabel,
  normalizeLibraryFolderPath,
  useFocusLibraryDialogInput,
  useLibraryDialogEscape,
} from "./libraryHelpers";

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
  const [folderInput, setFolderInput] = useState(defaultFolder);
  const [selectedIds, setSelectedIds] = useState<readonly string[]>([]);

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const filterInputRef = useRef<HTMLInputElement | null>(null);

  useFocusLibraryDialogInput(true, dialogRef, filterInputRef, "import-attachments");
  useLibraryDialogEscape(true, () => {
    if (!importing) onClose();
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
  const visibleItems = items.filter(
    (item) =>
      !needle ||
      item.fileName.toLocaleLowerCase().includes(needle) ||
      item.threadTitle.toLocaleLowerCase().includes(needle),
  );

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
      <div className="flex max-h-full w-full max-w-2xl flex-col rounded-xl border border-border bg-card shadow-xl">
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

        <div className="space-y-2.5 border-b border-border px-4 py-3">
          <div className="flex flex-wrap items-center gap-2">
            <div className="min-w-44 flex-1">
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
          {visibleItems.length > 0 ? (
            <div className="flex items-center justify-between text-xs text-muted-foreground">
              <span>共 {visibleItems.length} 个可导入附件</span>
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
                const mediaType = inferLibraryMediaType({
                  name: item.fileName,
                  extension: item.extension,
                  mimeType: item.mimeType,
                  mediaType: item.mediaType,
                });
                return (
                  <button
                    key={item.attachmentId}
                    type="button"
                    aria-pressed={checked}
                    onClick={() => toggleItem(item.attachmentId)}
                    className={`flex w-full items-start gap-2.5 rounded-lg px-3 py-2 text-left text-xs transition-colors ${
                      checked ? "bg-accent/70 text-foreground" : "hover:bg-accent/40"
                    }`}
                  >
                    <span
                      className={`mt-0.5 flex size-4 shrink-0 items-center justify-center rounded border ${
                        checked
                          ? "border-primary bg-primary text-primary-foreground"
                          : "border-border bg-background"
                      }`}
                    >
                      {checked ? <CheckIcon className="size-3" /> : null}
                    </span>
                    <div className="min-w-0 flex-1">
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
                        <span className="truncate">对话：{item.threadTitle || "未命名对话"}</span>
                        <span>{formatLibraryBytes(item.sizeBytes)}</span>
                        <span>{formatLibraryTimestamp(item.createdAt)}</span>
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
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
