/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom workbench library crawl dialog */
import { ChevronDownIcon, ChevronUpIcon, GlobeIcon, XIcon } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Spinner } from "../../components/ui/spinner";
import {
  WorkbenchApiError,
  fetchLibraryTree,
  startLibraryCrawl,
  type LibraryCrawlBrowserMode,
  type LibraryCrawlJobData,
  type LibraryFolderEntry,
} from "../workbench/api";
import {
  normalizeLibraryFolderPath,
  useFocusLibraryDialogInput,
  useLibraryDialogEscape,
} from "./libraryHelpers";

const MIN_CRAWL_LIMIT = 1;
const MAX_CRAWL_LIMIT = 500;
const MIN_CRAWL_MAX_DEPTH = 1;
const MAX_CRAWL_MAX_DEPTH = 10;
const MIN_CRAWL_CONCURRENCY = 1;
const MAX_CRAWL_CONCURRENCY = 16;
const MAX_CRAWL_PATH_PATTERNS = 20;
const MAX_CRAWL_PATH_PATTERN_LENGTH = 256;

const BROWSER_OPTIONS: readonly {
  readonly value: LibraryCrawlBrowserMode;
  readonly label: string;
}[] = [
  { value: "auto", label: "自动" },
  { value: "never", label: "禁用 Chrome" },
  { value: "always", label: "强制渲染" },
];

interface LibraryCrawlDialogProps {
  readonly open: boolean;
  readonly environmentId: string;
  readonly folders?: readonly LibraryFolderEntry[] | undefined;
  readonly defaultFolder: string;
  readonly initialUrl?: string | undefined;
  readonly initialMode?: "scrape" | "crawl" | undefined;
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

function parseStrictPositiveInt(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/u.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function parsePatternLines(raw: string): readonly string[] {
  return raw
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function validatePatternLines(lines: readonly string[], label: string): string | null {
  if (lines.length > MAX_CRAWL_PATH_PATTERNS) {
    return `${label}最多支持 ${MAX_CRAWL_PATH_PATTERNS} 条。`;
  }
  for (const line of lines) {
    if (line.length > MAX_CRAWL_PATH_PATTERN_LENGTH) {
      return `${label}单条长度不能超过 ${MAX_CRAWL_PATH_PATTERN_LENGTH} 个字符。`;
    }
    try {
      const compiled = new RegExp(line);
      void compiled;
    } catch {
      return `${label}不是有效的正则表达式：${line.slice(0, 64)}`;
    }
  }
  return null;
}

export function LibraryCrawlDialog({
  open,
  environmentId,
  folders,
  defaultFolder,
  initialUrl = "",
  initialMode = "scrape",
  onStarted,
  onClose,
}: LibraryCrawlDialogProps) {
  if (!open) return null;
  return (
    <LibraryCrawlDialogInner
      key={`${environmentId}:${defaultFolder}:${initialMode}:${initialUrl}`}
      environmentId={environmentId}
      folders={folders}
      defaultFolder={defaultFolder}
      initialUrl={initialUrl}
      initialMode={initialMode}
      onStarted={onStarted}
      onClose={onClose}
    />
  );
}

function LibraryCrawlDialogInner({
  environmentId,
  folders,
  defaultFolder,
  initialUrl,
  initialMode,
  onStarted,
  onClose,
}: Omit<LibraryCrawlDialogProps, "open" | "initialUrl" | "initialMode"> & {
  readonly initialUrl: string;
  readonly initialMode: "scrape" | "crawl";
}) {
  const [mode, setMode] = useState<"scrape" | "crawl">(initialMode);
  const [urlInput, setUrlInput] = useState(initialUrl);
  const [folderInput, setFolderInput] = useState(defaultFolder);
  const [fetchedFolders, setFetchedFolders] = useState<readonly LibraryFolderEntry[]>([]);
  const [limitInput, setLimitInput] = useState("50");
  const [maxDepthInput, setMaxDepthInput] = useState("2");
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [browser, setBrowser] = useState<LibraryCrawlBrowserMode>("auto");
  const [concurrencyInput, setConcurrencyInput] = useState("");
  const [includePathsInput, setIncludePathsInput] = useState("");
  const [excludePathsInput, setExcludePathsInput] = useState("");
  const [entireDomain, setEntireDomain] = useState(false);
  const [ignoreRobots, setIgnoreRobots] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const folderOptionsId = useId();
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const urlInputRef = useRef<HTMLInputElement | null>(null);

  useFocusLibraryDialogInput(true, dialogRef, urlInputRef, "crawl");
  useLibraryDialogEscape(true, () => {
    if (!submitting) onClose();
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads existing library collection folders from sidecar when dialog opens without caller-supplied folders
  useEffect(() => {
    if (folders !== undefined) return;
    const controller = new AbortController();
    void fetchLibraryTree(environmentId, { signal: controller.signal })
      .then((tree) => {
        if (controller.signal.aborted) return;
        const sorted = [...tree.folders].sort((a, b) => a.path.localeCompare(b.path));
        setFetchedFolders(sorted);
      })
      .catch(() => {
        // Graceful fallback: users can still enter any collection folder manually.
      });
    return () => {
      controller.abort();
    };
  }, [environmentId, folders]);

  const availableFolders = folders ?? fetchedFolders;

  const includePaths = parsePatternLines(includePathsInput);
  const excludePaths = parsePatternLines(excludePathsInput);
  const configuredAdvancedCount =
    (browser !== "auto" ? 1 : 0) +
    (concurrencyInput.trim() !== "" ? 1 : 0) +
    (includePaths.length > 0 ? 1 : 0) +
    (excludePaths.length > 0 ? 1 : 0) +
    (entireDomain ? 1 : 0) +
    (ignoreRobots ? 1 : 0);

  const handleSubmit = async () => {
    const validUrl = validatePublicHttpUrl(urlInput);
    if (!validUrl) {
      setError("请输入有效的 http 或 https 公开网页链接。");
      return;
    }

    let parsedLimit: number | undefined;
    let parsedDepth: number | undefined;
    let parsedConcurrency: number | undefined;

    if (mode === "crawl") {
      const candidateLimit = parseStrictPositiveInt(limitInput);
      if (
        candidateLimit === null ||
        candidateLimit < MIN_CRAWL_LIMIT ||
        candidateLimit > MAX_CRAWL_LIMIT
      ) {
        setError(`页面上限需在 ${MIN_CRAWL_LIMIT} 到 ${MAX_CRAWL_LIMIT} 之间。`);
        return;
      }
      const candidateDepth = parseStrictPositiveInt(maxDepthInput);
      if (
        candidateDepth === null ||
        candidateDepth < MIN_CRAWL_MAX_DEPTH ||
        candidateDepth > MAX_CRAWL_MAX_DEPTH
      ) {
        setError(`抓取深度需在 ${MIN_CRAWL_MAX_DEPTH} 到 ${MAX_CRAWL_MAX_DEPTH} 之间。`);
        return;
      }
      if (concurrencyInput.trim() !== "") {
        const candidateConcurrency = parseStrictPositiveInt(concurrencyInput);
        if (
          candidateConcurrency === null ||
          candidateConcurrency < MIN_CRAWL_CONCURRENCY ||
          candidateConcurrency > MAX_CRAWL_CONCURRENCY
        ) {
          setError(`并发数需为 ${MIN_CRAWL_CONCURRENCY} 到 ${MAX_CRAWL_CONCURRENCY} 之间的整数。`);
          return;
        }
        parsedConcurrency = candidateConcurrency;
      }
      const includeError = validatePatternLines(includePaths, "包含路径规则");
      if (includeError) {
        setError(includeError);
        return;
      }
      const excludeError = validatePatternLines(excludePaths, "排除路径规则");
      if (excludeError) {
        setError(excludeError);
        return;
      }
      parsedLimit = candidateLimit;
      parsedDepth = candidateDepth;
    }

    setSubmitting(true);
    setError(null);
    const folder = normalizeLibraryFolderPath(folderInput);
    try {
      const result = await startLibraryCrawl(environmentId, {
        url: validUrl,
        mode,
        ...(folder ? { folder } : {}),
        ...(mode === "crawl"
          ? {
              ...(parsedLimit !== undefined ? { limit: parsedLimit } : {}),
              ...(parsedDepth !== undefined ? { maxDepth: parsedDepth } : {}),
              ...(browser !== "auto" ? { browser } : {}),
              ...(entireDomain ? { entireDomain: true } : {}),
              ...(includePaths.length > 0 ? { includePaths } : {}),
              ...(excludePaths.length > 0 ? { excludePaths } : {}),
              ...(parsedConcurrency !== undefined ? { concurrency: parsedConcurrency } : {}),
              ...(ignoreRobots ? { ignoreRobots: true } : {}),
            }
          : {}),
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
      <div className="flex max-h-full w-full max-w-lg flex-col overflow-hidden rounded-xl border border-border bg-card shadow-xl">
        <div className="flex shrink-0 items-center justify-between border-b border-border px-4 py-3">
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
          noValidate
          className="flex min-h-0 flex-1 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            void handleSubmit();
          }}
        >
          <div className="min-h-0 flex-1 space-y-3.5 overflow-y-auto p-4">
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
                  className={`rounded-lg border px-3 py-2 text-left text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40 ${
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
                  className={`rounded-lg border px-3 py-2 text-left text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40 ${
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
                list={availableFolders.length > 0 ? folderOptionsId : undefined}
                value={folderInput}
                onChange={(event) => setFolderInput(event.target.value)}
                placeholder="留空按站点归类，如 web/docs"
                size="sm"
              />
              {availableFolders.length > 0 ? (
                <>
                  <datalist id={folderOptionsId}>
                    {availableFolders.map((folder) => (
                      <option key={folder.path} value={folder.path} />
                    ))}
                  </datalist>
                  <div className="flex flex-wrap gap-1 pt-0.5">
                    {availableFolders.slice(0, 8).map((folder) => (
                      <button
                        key={folder.path}
                        type="button"
                        onClick={() => setFolderInput(folder.path)}
                        className={`rounded border px-1.5 py-0.5 text-2xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40 ${
                          normalizeLibraryFolderPath(folderInput) === folder.path
                            ? "border-primary bg-primary/10 text-primary"
                            : "border-border bg-muted/50 text-muted-foreground hover:text-foreground"
                        }`}
                      >
                        {folder.path}
                      </button>
                    ))}
                  </div>
                </>
              ) : null}
            </div>

            {mode === "crawl" ? (
              <>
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
                      min={MIN_CRAWL_LIMIT}
                      max={MAX_CRAWL_LIMIT}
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
                      min={MIN_CRAWL_MAX_DEPTH}
                      max={MAX_CRAWL_MAX_DEPTH}
                      value={maxDepthInput}
                      onChange={(event) => {
                        setMaxDepthInput(event.target.value);
                        setError(null);
                      }}
                      size="sm"
                    />
                  </div>
                </div>

                <div className="rounded-lg border border-border bg-muted/20">
                  <button
                    type="button"
                    aria-expanded={advancedOpen}
                    aria-controls="library-crawl-advanced-panel"
                    onClick={() => setAdvancedOpen((prev) => !prev)}
                    className="flex w-full items-center justify-between gap-2 rounded-lg px-3 py-2 text-left text-xs font-medium text-foreground transition-colors hover:bg-accent/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
                  >
                    <span className="flex items-center gap-1.5">
                      {advancedOpen ? (
                        <ChevronUpIcon
                          className="size-3.5 text-muted-foreground"
                          aria-hidden="true"
                        />
                      ) : (
                        <ChevronDownIcon
                          className="size-3.5 text-muted-foreground"
                          aria-hidden="true"
                        />
                      )}
                      <span>高级选项</span>
                    </span>
                    {configuredAdvancedCount > 0 ? (
                      <span className="rounded bg-primary/10 px-1.5 py-0.5 text-2xs font-medium text-primary">
                        已配置 {configuredAdvancedCount} 项
                      </span>
                    ) : null}
                  </button>

                  {advancedOpen ? (
                    <div
                      id="library-crawl-advanced-panel"
                      className="space-y-3 border-t border-border px-3 py-3"
                    >
                      <div className="space-y-1.5">
                        <span className="text-xs font-medium text-foreground">浏览器渲染策略</span>
                        <div
                          role="group"
                          aria-label="浏览器渲染策略"
                          className="grid grid-cols-3 gap-1 rounded-lg border border-border bg-muted/40 p-0.5"
                        >
                          {BROWSER_OPTIONS.map((option) => (
                            <button
                              key={option.value}
                              type="button"
                              aria-pressed={browser === option.value}
                              disabled={submitting}
                              onClick={() => {
                                setBrowser(option.value);
                                setError(null);
                              }}
                              className={`rounded-md px-2 py-1 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40 ${
                                browser === option.value
                                  ? "bg-background font-medium text-foreground shadow-xs"
                                  : "text-muted-foreground hover:text-foreground"
                              }`}
                            >
                              {option.label}
                            </button>
                          ))}
                        </div>
                        <p className="text-2xs text-muted-foreground">
                          静态文档站禁用更快省内存，SPA 站点可强制渲染
                        </p>
                      </div>

                      <div className="space-y-1.5">
                        <label
                          htmlFor="library-crawl-concurrency"
                          className="text-xs font-medium text-foreground"
                        >
                          并发数
                        </label>
                        <Input
                          id="library-crawl-concurrency"
                          type="number"
                          min={MIN_CRAWL_CONCURRENCY}
                          max={MAX_CRAWL_CONCURRENCY}
                          value={concurrencyInput}
                          disabled={submitting}
                          onChange={(event) => {
                            setConcurrencyInput(event.target.value);
                            setError(null);
                          }}
                          placeholder="留空默认（1-16）"
                          size="sm"
                        />
                      </div>

                      <div className="space-y-1.5">
                        <label
                          htmlFor="library-crawl-include-paths"
                          className="text-xs font-medium text-foreground"
                        >
                          包含路径正则
                        </label>
                        <textarea
                          id="library-crawl-include-paths"
                          rows={3}
                          value={includePathsInput}
                          disabled={submitting}
                          onChange={(event) => {
                            setIncludePathsInput(event.target.value);
                            setError(null);
                          }}
                          placeholder={"^/docs/\n^/zh/"}
                          className="w-full resize-y rounded-lg border border-input bg-background px-2.5 py-1.5 font-mono text-xs text-foreground outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/30 disabled:opacity-60"
                        />
                        <p className="text-2xs text-muted-foreground">
                          每行一条正则，最多 {MAX_CRAWL_PATH_PATTERNS} 条
                        </p>
                      </div>

                      <div className="space-y-1.5">
                        <label
                          htmlFor="library-crawl-exclude-paths"
                          className="text-xs font-medium text-foreground"
                        >
                          排除路径正则
                        </label>
                        <textarea
                          id="library-crawl-exclude-paths"
                          rows={3}
                          value={excludePathsInput}
                          disabled={submitting}
                          onChange={(event) => {
                            setExcludePathsInput(event.target.value);
                            setError(null);
                          }}
                          placeholder={"^/blog/\n^/changelog/"}
                          className="w-full resize-y rounded-lg border border-input bg-background px-2.5 py-1.5 font-mono text-xs text-foreground outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/30 disabled:opacity-60"
                        />
                        <p className="text-2xs text-muted-foreground">
                          每行一条正则，最多 {MAX_CRAWL_PATH_PATTERNS} 条
                        </p>
                      </div>

                      <div className="space-y-2">
                        <label className="flex cursor-pointer items-start gap-2 rounded-lg border border-border bg-background px-2.5 py-2 text-xs transition-colors hover:bg-accent/30">
                          <input
                            id="library-crawl-entire-domain"
                            type="checkbox"
                            checked={entireDomain}
                            disabled={submitting}
                            onChange={(event) => {
                              setEntireDomain(event.target.checked);
                              setError(null);
                            }}
                            className="mt-0.5 size-3.5 shrink-0 rounded accent-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
                          />
                          <span className="min-w-0 flex-1">
                            <span className="block font-medium text-foreground">跟随整个域名</span>
                            <span className="mt-0.5 block text-2xs text-muted-foreground">
                              允许跳出起始路径前缀，抓取同域名其他目录
                            </span>
                          </span>
                        </label>

                        <label className="flex cursor-pointer items-start gap-2 rounded-lg border border-border bg-background px-2.5 py-2 text-xs transition-colors hover:bg-accent/30">
                          <input
                            id="library-crawl-ignore-robots"
                            type="checkbox"
                            checked={ignoreRobots}
                            disabled={submitting}
                            onChange={(event) => {
                              setIgnoreRobots(event.target.checked);
                              setError(null);
                            }}
                            className="mt-0.5 size-3.5 shrink-0 rounded accent-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
                          />
                          <span className="min-w-0 flex-1">
                            <span className="block font-medium text-foreground">
                              忽略 robots.txt
                            </span>
                            <span className="mt-0.5 block text-2xs text-muted-foreground">
                              跳过目标站点的 robots.txt 抓取限制
                            </span>
                          </span>
                        </label>
                      </div>
                    </div>
                  ) : null}
                </div>
              </>
            ) : null}
          </div>

          <div className="shrink-0 space-y-2 border-t border-border bg-card px-4 py-3">
            {error ? (
              <div
                role="alert"
                className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
              >
                {error}
              </div>
            ) : null}

            <div className="flex items-center justify-end gap-2">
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
          </div>
        </form>
      </div>
    </div>
  );

  return typeof document !== "undefined" ? createPortal(content, document.body) : content;
}
