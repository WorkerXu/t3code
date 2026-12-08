/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom workbench library crawl dialog */
import { GlobeIcon, XIcon } from "lucide-react";
import { useRef, useState } from "react";
import { createPortal } from "react-dom";

import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Spinner } from "../../components/ui/spinner";
import {
  WorkbenchApiError,
  startLibraryCrawl,
  type LibraryCrawlJobData,
  type LibraryFolderEntry,
} from "../workbench/api";
import {
  normalizeLibraryFolderPath,
  useFocusLibraryDialogInput,
  useLibraryDialogEscape,
} from "./libraryHelpers";

interface LibraryCrawlDialogProps {
  readonly open: boolean;
  readonly environmentId: string;
  readonly folders: readonly LibraryFolderEntry[];
  readonly defaultFolder: string;
  readonly onStarted: (job: LibraryCrawlJobData) => void;
  readonly onClose: () => void;
}

function validatePublicHttpUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (!parsed.hostname) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export function LibraryCrawlDialog({
  open,
  environmentId,
  folders,
  defaultFolder,
  onStarted,
  onClose,
}: LibraryCrawlDialogProps) {
  if (!open) return null;
  return (
    <LibraryCrawlDialogInner
      key={`${environmentId}:${defaultFolder}`}
      environmentId={environmentId}
      folders={folders}
      defaultFolder={defaultFolder}
      onStarted={onStarted}
      onClose={onClose}
    />
  );
}

function LibraryCrawlDialogInner({
  environmentId,
  folders,
  defaultFolder,
  onStarted,
  onClose,
}: Omit<LibraryCrawlDialogProps, "open">) {
  const [mode, setMode] = useState<"scrape" | "crawl">("scrape");
  const [urlInput, setUrlInput] = useState("");
  const [folderInput, setFolderInput] = useState(defaultFolder);
  const [limitInput, setLimitInput] = useState("50");
  const [maxDepthInput, setMaxDepthInput] = useState("2");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const urlInputRef = useRef<HTMLInputElement | null>(null);

  useFocusLibraryDialogInput(true, dialogRef, urlInputRef, "crawl");
  useLibraryDialogEscape(true, () => {
    if (!submitting) onClose();
  });

  const handleSubmit = async () => {
    const validUrl = validatePublicHttpUrl(urlInput);
    if (!validUrl) {
      setError("请输入有效的 http 或 https 公开网页链接。");
      return;
    }

    const parsedLimit = Number.parseInt(limitInput.trim(), 10);
    const parsedDepth = Number.parseInt(maxDepthInput.trim(), 10);
    if (mode === "crawl") {
      if (!Number.isFinite(parsedLimit) || parsedLimit < 1 || parsedLimit > 200) {
        setError("页面上限需在 1 到 200 之间。");
        return;
      }
      if (!Number.isFinite(parsedDepth) || parsedDepth < 1 || parsedDepth > 5) {
        setError("抓取深度需在 1 到 5 之间。");
        return;
      }
    }

    setSubmitting(true);
    setError(null);
    const folder = normalizeLibraryFolderPath(folderInput);
    try {
      const result = await startLibraryCrawl(environmentId, {
        url: validUrl,
        mode,
        ...(folder ? { folder } : {}),
        ...(mode === "crawl" ? { limit: parsedLimit, maxDepth: parsedDepth } : {}),
      });
      onStarted(result.job);
      onClose();
    } catch (err) {
      setError(err instanceof WorkbenchApiError ? err.message : "启动网页抓取失败，请稍后重试。");
      setSubmitting(false);
    }
  };

  const content = (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-label="抓取网页或整站入库"
      tabIndex={-1}
      onClick={(event) => {
        if (event.target === event.currentTarget && !submitting) {
          onClose();
        }
      }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-background/75 p-4 backdrop-blur-xs"
    >
      <div className="flex max-h-full w-full max-w-lg flex-col rounded-xl border border-border bg-card shadow-xl">
        <div className="flex items-center justify-between border-b border-border px-4 py-3">
          <div className="flex items-center gap-2">
            <GlobeIcon className="size-4 text-primary" aria-hidden="true" />
            <h2 className="text-sm font-semibold text-foreground">抓取网页入库</h2>
          </div>
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label="关闭抓取弹窗"
            disabled={submitting}
            onClick={onClose}
          >
            <XIcon className="size-4" />
          </Button>
        </div>

        <form
          className="flex-1 space-y-3.5 overflow-y-auto p-4"
          onSubmit={(event) => {
            event.preventDefault();
            void handleSubmit();
          }}
        >
          <div className="space-y-1.5">
            <span className="text-xs font-medium text-foreground">抓取方式</span>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                aria-pressed={mode === "scrape"}
                onClick={() => {
                  setMode("scrape");
                  setError(null);
                }}
                className={`rounded-lg border px-3 py-2 text-left text-xs transition-colors ${
                  mode === "scrape"
                    ? "border-primary bg-primary/10 text-foreground"
                    : "border-border bg-background text-muted-foreground hover:bg-accent/50 hover:text-foreground"
                }`}
              >
                <div className="font-medium text-foreground">单页抓取</div>
                <div className="mt-0.5 text-muted-foreground">提取当前页面正文</div>
              </button>
              <button
                type="button"
                aria-pressed={mode === "crawl"}
                onClick={() => {
                  setMode("crawl");
                  setError(null);
                }}
                className={`rounded-lg border px-3 py-2 text-left text-xs transition-colors ${
                  mode === "crawl"
                    ? "border-primary bg-primary/10 text-foreground"
                    : "border-border bg-background text-muted-foreground hover:bg-accent/50 hover:text-foreground"
                }`}
              >
                <div className="font-medium text-foreground">整站抓取</div>
                <div className="mt-0.5 text-muted-foreground">按深度批量抓取文档站</div>
              </button>
            </div>
          </div>

          <div className="space-y-1.5">
            <label htmlFor="library-crawl-url" className="text-xs font-medium text-foreground">
              网页链接
            </label>
            <Input
              id="library-crawl-url"
              ref={urlInputRef}
              autoFocus
              value={urlInput}
              onChange={(event) => {
                setUrlInput(event.target.value);
                setError(null);
              }}
              placeholder="https://docs.example.com/"
              size="sm"
            />
          </div>

          <div className="space-y-1.5">
            <label htmlFor="library-crawl-folder" className="text-xs font-medium text-foreground">
              目标合集（可选）
            </label>
            <Input
              id="library-crawl-folder"
              value={folderInput}
              onChange={(event) => setFolderInput(event.target.value)}
              placeholder="留空按站点归类，如 web/docs"
              size="sm"
            />
            {folders.length > 0 ? (
              <div className="flex flex-wrap gap-1 pt-0.5">
                {folders.slice(0, 8).map((folder) => (
                  <button
                    key={folder.path}
                    type="button"
                    onClick={() => setFolderInput(folder.path)}
                    className={`rounded border px-1.5 py-0.5 text-2xs transition-colors ${
                      normalizeLibraryFolderPath(folderInput) === folder.path
                        ? "border-primary bg-primary/10 text-primary"
                        : "border-border bg-muted/50 text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    {folder.path}
                  </button>
                ))}
              </div>
            ) : null}
          </div>

          {mode === "crawl" ? (
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <label
                  htmlFor="library-crawl-limit"
                  className="text-xs font-medium text-foreground"
                >
                  页面上限
                </label>
                <Input
                  id="library-crawl-limit"
                  type="number"
                  min={1}
                  max={200}
                  value={limitInput}
                  onChange={(event) => {
                    setLimitInput(event.target.value);
                    setError(null);
                  }}
                  size="sm"
                />
              </div>
              <div className="space-y-1.5">
                <label
                  htmlFor="library-crawl-depth"
                  className="text-xs font-medium text-foreground"
                >
                  抓取深度
                </label>
                <Input
                  id="library-crawl-depth"
                  type="number"
                  min={1}
                  max={5}
                  value={maxDepthInput}
                  onChange={(event) => {
                    setMaxDepthInput(event.target.value);
                    setError(null);
                  }}
                  size="sm"
                />
              </div>
            </div>
          ) : null}

          {error ? (
            <div
              role="alert"
              className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
            >
              {error}
            </div>
          ) : null}

          <div className="flex items-center justify-end gap-2 border-t border-border pt-3">
            <Button size="xs" variant="ghost" disabled={submitting} onClick={onClose}>
              取消
            </Button>
            <Button size="xs" type="submit" disabled={submitting || !urlInput.trim()}>
              {submitting ? (
                <>
                  <Spinner size="xs" aria-hidden="true" />
                  启动中…
                </>
              ) : mode === "crawl" ? (
                "开始整站抓取"
              ) : (
                "开始抓取"
              )}
            </Button>
          </div>
        </form>
      </div>
    </div>
  );

  return typeof document !== "undefined" ? createPortal(content, document.body) : content;
}
