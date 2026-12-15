import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { SidecarError } from "../errors.ts";
import {
  type FirecrawlScrapeResult,
  type FirecrawlService,
  validatePublicWebpageUrl,
} from "../firecrawl/service.ts";
import type { LibraryIndexEngine } from "./hindsightLibraryEngine.ts";
import { LibraryStorage, validateLibraryRelativePath } from "./storage.ts";
import type {
  LibraryCrawlBrowserMode,
  LibraryCrawlJob,
  LibraryCrawlJobStatus,
  LibraryCrawlMode,
  LibraryEntry,
} from "./types.ts";

export const DEFAULT_CRAWL_LIMIT = 50;
export const MIN_CRAWL_LIMIT = 1;
export const MAX_CRAWL_LIMIT = 500;
export const DEFAULT_CRAWL_MAX_DEPTH = 2;
export const MIN_CRAWL_MAX_DEPTH = 1;
export const MAX_CRAWL_MAX_DEPTH = 10;
export const MIN_CRAWL_CONCURRENCY = 1;
export const MAX_CRAWL_CONCURRENCY = 16;
export const MAX_CRAWL_PATH_PATTERNS = 20;
export const MAX_CRAWL_PATH_PATTERN_LENGTH = 256;
const MAX_RAW_PATH_PATTERN_ITEMS = 200;
const MAX_TRACKED_JOBS = 20;
const MAX_STDERR_BYTES = 64 * 1024;
const SINGLE_SCRAPE_TIMEOUT_MS = 45_000;

export function validateCrawlBrowserMode(raw: unknown): LibraryCrawlBrowserMode {
  if (raw === undefined || raw === null) return "auto";
  if (raw === "auto" || raw === "never" || raw === "always") {
    return raw;
  }
  throw new SidecarError(
    "invalid_request",
    '浏览器渲染策略无效，仅支持 "auto"、"never" 或 "always"。',
    400,
  );
}

export function validateCrawlBooleanOption(raw: unknown, label: string): boolean {
  if (raw === undefined) return false;
  if (typeof raw !== "boolean") {
    throw new SidecarError("invalid_request", `${label}参数必须是布尔值。`, 400);
  }
  return raw;
}

export function validateCrawlConcurrency(raw: unknown): number | null {
  if (raw === undefined || raw === null) return null;
  if (
    typeof raw !== "number" ||
    !Number.isInteger(raw) ||
    raw < MIN_CRAWL_CONCURRENCY ||
    raw > MAX_CRAWL_CONCURRENCY
  ) {
    throw new SidecarError(
      "invalid_request",
      `并发数必须是 ${MIN_CRAWL_CONCURRENCY} 到 ${MAX_CRAWL_CONCURRENCY} 之间的整数。`,
      400,
    );
  }
  return raw;
}

export function validateCrawlPathPatterns(raw: unknown, label: string): readonly string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new SidecarError("invalid_request", `${label}必须是字符串数组。`, 400);
  }
  if (raw.length > MAX_RAW_PATH_PATTERN_ITEMS) {
    throw new SidecarError(
      "invalid_request",
      `${label}条目过多，最多支持 ${MAX_CRAWL_PATH_PATTERNS} 条。`,
      400,
    );
  }
  const patterns: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") {
      throw new SidecarError("invalid_request", `${label}的每一项都必须是字符串。`, 400);
    }
    const trimmed = item.trim();
    if (trimmed.length === 0) continue;
    if (trimmed.length > MAX_CRAWL_PATH_PATTERN_LENGTH) {
      throw new SidecarError(
        "invalid_request",
        `${label}单条长度不能超过 ${MAX_CRAWL_PATH_PATTERN_LENGTH} 个字符。`,
        400,
      );
    }
    if (/[\u0000-\u001f\u007f]/u.test(trimmed)) {
      throw new SidecarError("invalid_request", `${label}不能包含控制字符。`, 400);
    }
    if (patterns.length >= MAX_CRAWL_PATH_PATTERNS) {
      throw new SidecarError(
        "invalid_request",
        `${label}最多支持 ${MAX_CRAWL_PATH_PATTERNS} 条。`,
        400,
      );
    }
    try {
      const compiled = new RegExp(trimmed);
      void compiled;
    } catch {
      throw new SidecarError(
        "invalid_request",
        `${label}不是有效的正则表达式：${trimmed.slice(0, 64)}`,
        400,
      );
    }
    patterns.push(trimmed);
  }
  return patterns;
}

export interface CrawlExitResult {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stderr: string;
  readonly errorCode?: string;
}

export interface CrawlProcessHandle {
  readonly pid?: number;
  readonly exited: Promise<CrawlExitResult>;
  readonly cancel: () => void;
}

export interface CrawlSpawnInput {
  readonly executable: string;
  readonly args: readonly string[];
  readonly outDir: string;
}

export type CrawlSpawner = (input: CrawlSpawnInput) => CrawlProcessHandle;

export interface LibraryCrawlServiceOptions {
  readonly storage: LibraryStorage;
  readonly runner: Pick<LibraryIndexEngine, "triggerIndex">;
  readonly firecrawl: Pick<FirecrawlService, "scrape" | "resolveExecutable">;
  readonly spawnCrawl?: CrawlSpawner;
  readonly now?: () => number;
}

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(raw)));
}

function signalProcessGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    // oxlint-disable-next-line t3code/no-global-process-runtime -- standalone Node sidecar outside Effect runtime
    if (os.platform() !== "win32") {
      process.kill(-pid, signal);
      return;
    }
  } catch {
    // Fall back to signaling the direct child PID.
  }
  try {
    process.kill(pid, signal);
  } catch {
    // Already exited.
  }
}

export function defaultSpawnCrawl(input: CrawlSpawnInput): CrawlProcessHandle {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- standalone Node sidecar outside Effect runtime
  const detached = os.platform() !== "win32";
  const child = spawn(input.executable, [...input.args], {
    shell: false,
    detached,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });

  const stderrChunks: Buffer[] = [];
  let stderrBytes = 0;
  let closed = false;
  let forceKillTimer: NodeJS.Timeout | undefined;

  // Drain stdout so the child process never blocks on a full pipe buffer.
  child.stdout.resume();
  child.stderr.on("data", (chunk: Buffer) => {
    if (stderrBytes >= MAX_STDERR_BYTES) return;
    const remaining = MAX_STDERR_BYTES - stderrBytes;
    const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
    stderrBytes += slice.byteLength;
    stderrChunks.push(slice);
  });

  const exited = new Promise<CrawlExitResult>((resolve) => {
    let settled = false;
    const finish = (result: CrawlExitResult) => {
      if (settled) return;
      settled = true;
      closed = true;
      clearTimeout(forceKillTimer);
      resolve(result);
    };

    child.once("error", (error: NodeJS.ErrnoException) => {
      finish({
        exitCode: null,
        signal: null,
        stderr: error.message,
        ...(error.code ? { errorCode: error.code } : {}),
      });
    });

    child.once("close", (code, signal) => {
      finish({
        exitCode: code,
        signal,
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
      });
    });
  });

  const cancel = () => {
    if (closed) return;
    const pid = child.pid;
    if (pid === undefined) {
      try {
        child.kill("SIGTERM");
      } catch {
        // Already exited.
      }
      return;
    }
    signalProcessGroup(pid, "SIGTERM");
    if (!forceKillTimer) {
      forceKillTimer = setTimeout(() => {
        if (!closed) signalProcessGroup(pid, "SIGKILL");
      }, 750);
      forceKillTimer.unref();
    }
  };

  return {
    ...(child.pid !== undefined ? { pid: child.pid } : {}),
    exited,
    cancel,
  };
}

export function escapeYamlString(value: string): string {
  return JSON.stringify(value.replace(/[\u0000-\u001f\u007f]+/gu, " ").trim());
}

export function safeTitleFileName(title: string, fallbackUrl?: URL | null): string {
  const fallback = fallbackUrl ? `${fallbackUrl.hostname}${fallbackUrl.pathname}` : "";
  const raw = title.trim() || fallback;
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f/\\:*?"<>|]+/gu, " ")
    .replace(/\s+/gu, "-")
    .replace(/-+/gu, "-")
    .replace(/^[-.]+|[-.]+$/gu, "");
  let clipped = "";
  for (const ch of cleaned) {
    if (Buffer.byteLength(clipped + ch, "utf8") > 96) break;
    clipped += ch;
  }
  const stem = clipped.replace(/^[-.]+|[-.]+$/gu, "") || "webpage";
  return stem.toLowerCase().endsWith(".md") ? stem : `${stem}.md`;
}

export function defaultCrawlFolderForUrl(parsedUrl: URL): string {
  const hostSlug = parsedUrl.hostname
    .toLowerCase()
    .replace(/[^a-z0-9-]+/gu, "-")
    .replace(/-+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 64);
  return `web/${hostSlug || "site"}`;
}

function formatScrapedMarkdown(result: FirecrawlScrapeResult, fetchedAtIso: string): string {
  const frontmatter = [
    "---",
    `title: ${escapeYamlString(result.title)}`,
    `source_url: ${escapeYamlString(result.finalUrl)}`,
    `fetched_at: ${escapeYamlString(fetchedAtIso)}`,
    ...(result.description ? [`description: ${escapeYamlString(result.description)}`] : []),
    "---",
    "",
  ];
  const body = result.markdown.trim();
  const hasTopHeading = /^#\s+/u.test(body);
  if (!hasTopHeading) {
    frontmatter.push(`# ${result.title}`, "");
  }
  frontmatter.push(body, "");
  return frontmatter.join("\n");
}

async function listMarkdownRelativePaths(
  absDir: string,
  libraryRelPrefix: string,
): Promise<string[]> {
  const results: string[] = [];
  const walk = async (dir: string, relPrefix: string): Promise<void> => {
    const dirents = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const dirent of dirents) {
      if (dirent.name.startsWith(".") || dirent.isSymbolicLink()) continue;
      const childAbs = path.join(dir, dirent.name);
      const childRel = relPrefix ? `${relPrefix}/${dirent.name}` : dirent.name;
      if (dirent.isDirectory()) {
        await walk(childAbs, childRel);
      } else if (dirent.isFile() && dirent.name.toLowerCase().endsWith(".md")) {
        results.push(childRel);
      }
    }
  };
  await walk(absDir, libraryRelPrefix);
  results.sort((a, b) => a.localeCompare(b, "zh-CN"));
  return results;
}

interface InternalCrawlJob {
  readonly jobId: string;
  readonly mode: LibraryCrawlMode;
  readonly url: string;
  readonly folder: string;
  readonly outDir: string;
  readonly limit: number;
  readonly maxDepth: number;
  readonly browser: LibraryCrawlBrowserMode;
  readonly entireDomain: boolean;
  readonly includePaths: readonly string[];
  readonly excludePaths: readonly string[];
  readonly concurrency: number | null;
  readonly ignoreRobots: boolean;
  readonly startedAt: number;
  readonly preExistingFiles: ReadonlySet<string>;
  status: LibraryCrawlJobStatus;
  savedCount: number;
  savedFiles: readonly string[];
  finishedAt: number | null;
  error: string | null;
  cancelRequested: boolean;
  handle: CrawlProcessHandle | null;
}

function toPublicJob(job: InternalCrawlJob): LibraryCrawlJob {
  return {
    jobId: job.jobId,
    mode: job.mode,
    url: job.url,
    folder: job.folder,
    status: job.status,
    limit: job.limit,
    maxDepth: job.maxDepth,
    browser: job.browser,
    entireDomain: job.entireDomain,
    includePaths: job.includePaths,
    excludePaths: job.excludePaths,
    concurrency: job.concurrency,
    ignoreRobots: job.ignoreRobots,
    savedCount: job.savedCount,
    savedFiles: job.savedFiles,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    error: job.error,
  };
}

export class LibraryCrawlService {
  readonly #storage: LibraryStorage;
  readonly #runner: Pick<LibraryIndexEngine, "triggerIndex">;
  readonly #firecrawl: Pick<FirecrawlService, "scrape" | "resolveExecutable">;
  readonly #spawnCrawl: CrawlSpawner;
  readonly #now: () => number;
  readonly #jobs = new Map<string, InternalCrawlJob>();
  #disposed = false;

  constructor(options: LibraryCrawlServiceOptions) {
    this.#storage = options.storage;
    this.#runner = options.runner;
    this.#firecrawl = options.firecrawl;
    this.#spawnCrawl = options.spawnCrawl ?? defaultSpawnCrawl;
    this.#now = options.now ?? Date.now;
  }

  activeJobCount(): number {
    let count = 0;
    for (const job of this.#jobs.values()) {
      if (job.status === "running") count += 1;
    }
    return count;
  }

  async start(input: {
    readonly url: string;
    readonly mode: LibraryCrawlMode;
    readonly folder?: string;
    readonly limit?: number;
    readonly maxDepth?: number;
    readonly browser?: LibraryCrawlBrowserMode;
    readonly entireDomain?: boolean;
    readonly includePaths?: readonly string[];
    readonly excludePaths?: readonly string[];
    readonly concurrency?: number;
    readonly ignoreRobots?: boolean;
    readonly signal?: AbortSignal;
  }): Promise<{ readonly job: LibraryCrawlJob; readonly file?: LibraryEntry }> {
    if (this.#disposed) {
      throw new SidecarError("service_unavailable", "本地资料库抓取服务正在关闭。", 503);
    }
    if (input.mode !== "scrape" && input.mode !== "crawl") {
      throw new SidecarError("invalid_request", '"mode" must be "scrape" or "crawl".', 400);
    }

    // Strict SSRF check before any folder creation or process spawn.
    const parsedUrl = validatePublicWebpageUrl(input.url);
    const normalizedUrl = parsedUrl.toString();

    if (input.mode === "scrape") {
      return this.#runSingleScrape({
        parsedUrl,
        normalizedUrl,
        folder: validateLibraryRelativePath(input.folder ?? "", { allowEmpty: true }),
        ...(input.signal ? { signal: input.signal } : {}),
      });
    }

    const browser = validateCrawlBrowserMode(input.browser);
    const entireDomain = validateCrawlBooleanOption(input.entireDomain, "「跟随整个域名」");
    const includePaths = validateCrawlPathPatterns(input.includePaths, "包含路径规则");
    const excludePaths = validateCrawlPathPatterns(input.excludePaths, "排除路径规则");
    const concurrency = validateCrawlConcurrency(input.concurrency);
    const ignoreRobots = validateCrawlBooleanOption(input.ignoreRobots, "「忽略 robots.txt」");

    const limit = clampInt(input.limit, DEFAULT_CRAWL_LIMIT, MIN_CRAWL_LIMIT, MAX_CRAWL_LIMIT);
    const maxDepth = clampInt(
      input.maxDepth,
      DEFAULT_CRAWL_MAX_DEPTH,
      MIN_CRAWL_MAX_DEPTH,
      MAX_CRAWL_MAX_DEPTH,
    );
    const requestedFolder = validateLibraryRelativePath(input.folder ?? "", { allowEmpty: true });
    const targetFolderRel = requestedFolder || defaultCrawlFolderForUrl(parsedUrl);
    const ensured = await this.#storage.ensureFolder(targetFolderRel);
    const existingFiles = new Set(
      await listMarkdownRelativePaths(ensured.absPath, ensured.relPath),
    );

    const executable = await this.#firecrawl.resolveExecutable();
    const args: string[] = [
      "crawl",
      normalizedUrl,
      "--public-only",
      "--limit",
      String(limit),
      "--max-depth",
      String(maxDepth),
      "-o",
      ensured.absPath,
    ];
    if (browser !== "auto") {
      args.push(`--browser=${browser}`);
    }
    if (entireDomain) {
      args.push("--entire-domain");
    }
    for (const pattern of includePaths) {
      args.push(`--include=${pattern}`);
    }
    for (const pattern of excludePaths) {
      args.push(`--exclude=${pattern}`);
    }
    if (concurrency !== null) {
      args.push(`--concurrency=${concurrency}`);
    }
    if (ignoreRobots) {
      args.push("--ignore-robots");
    }

    const jobId = randomUUID();
    const internal: InternalCrawlJob = {
      jobId,
      mode: "crawl",
      url: normalizedUrl,
      folder: ensured.relPath,
      outDir: ensured.absPath,
      limit,
      maxDepth,
      browser,
      entireDomain,
      includePaths,
      excludePaths,
      concurrency,
      ignoreRobots,
      startedAt: this.#now(),
      preExistingFiles: existingFiles,
      status: "running",
      savedCount: 0,
      savedFiles: [],
      finishedAt: null,
      error: null,
      cancelRequested: false,
      handle: null,
    };

    const handle = this.#spawnCrawl({
      executable,
      args,
      outDir: ensured.absPath,
    });
    internal.handle = handle;

    this.#jobs.set(jobId, internal);
    this.#pruneJobs();

    void handle.exited.then(async (result) => {
      internal.handle = null;
      await this.#refreshCrawlProgress(internal);
      internal.finishedAt = this.#now();

      if (internal.cancelRequested || internal.status === "cancelled") {
        internal.status = "cancelled";
      } else if (result.errorCode === "ENOENT") {
        internal.status = "failed";
        internal.error = "本机未安装 firecrawl-local，请先安装后再抓取整站。";
      } else if (result.exitCode === 0) {
        internal.status = "completed";
      } else {
        internal.status = "failed";
        const firstErr = result.stderr
          .split(/\r?\n/u)
          .map((line) => line.trim())
          .find((line) => line.length > 0);
        internal.error = firstErr ? firstErr.slice(0, 240) : "整站抓取失败，请检查链接后重试。";
      }

      if (!this.#disposed && (internal.status === "completed" || internal.savedCount > 0)) {
        void this.#runner.triggerIndex().catch(() => undefined);
      }
    });

    return { job: toPublicJob(internal) };
  }

  async #runSingleScrape(input: {
    readonly parsedUrl: URL;
    readonly normalizedUrl: string;
    readonly folder: string;
    readonly signal?: AbortSignal;
  }): Promise<{ readonly job: LibraryCrawlJob; readonly file: LibraryEntry }> {
    const jobId = randomUUID();
    const startedAt = this.#now();
    const ensured = await this.#storage.ensureFolder(input.folder);
    const internal: InternalCrawlJob = {
      jobId,
      mode: "scrape",
      url: input.normalizedUrl,
      folder: ensured.relPath,
      outDir: ensured.absPath,
      limit: 1,
      maxDepth: 0,
      browser: "auto",
      entireDomain: false,
      includePaths: [],
      excludePaths: [],
      concurrency: null,
      ignoreRobots: false,
      startedAt,
      preExistingFiles: new Set(),
      status: "running",
      savedCount: 0,
      savedFiles: [],
      finishedAt: null,
      error: null,
      cancelRequested: false,
      handle: null,
    };
    this.#jobs.set(jobId, internal);
    this.#pruneJobs();

    try {
      const scraped = await this.#firecrawl.scrape(input.normalizedUrl, {
        timeoutMs: SINGLE_SCRAPE_TIMEOUT_MS,
        ...(input.signal ? { signal: input.signal } : {}),
      });
      const fileName = safeTitleFileName(scraped.title, input.parsedUrl);
      const markdown = formatScrapedMarkdown(scraped, new Date(this.#now()).toISOString());
      const saved = await this.#storage.saveTextFile({
        fileName,
        content: markdown,
        folder: ensured.relPath,
        overwrite: false,
      });

      internal.status = "completed";
      internal.savedCount = 1;
      internal.savedFiles = [saved.file.path];
      internal.finishedAt = this.#now();

      if (!this.#disposed) {
        void this.#runner.triggerIndex().catch(() => undefined);
      }
      return { job: toPublicJob(internal), file: saved.file };
    } catch (error) {
      internal.status = "failed";
      internal.finishedAt = this.#now();
      internal.error = error instanceof Error ? error.message.slice(0, 240) : "单页抓取失败。";
      throw error;
    }
  }

  async listJobs(): Promise<readonly LibraryCrawlJob[]> {
    const running = [...this.#jobs.values()].filter(
      (job) => job.status === "running" && job.mode === "crawl",
    );
    await Promise.all(running.map((job) => this.#refreshCrawlProgress(job)));
    return [...this.#jobs.values()].sort((a, b) => b.startedAt - a.startedAt).map(toPublicJob);
  }

  async cancelJob(jobId: string): Promise<{
    readonly cancelled: boolean;
    readonly dismissed: boolean;
    readonly job: LibraryCrawlJob;
  }> {
    const trimmed = jobId.trim();
    const internal = this.#jobs.get(trimmed);
    if (!internal) {
      throw new SidecarError("not_found", "未找到对应的抓取任务。", 404);
    }
    if (internal.status === "running") {
      internal.cancelRequested = true;
      internal.status = "cancelled";
      internal.finishedAt = this.#now();
      internal.handle?.cancel();
      await this.#refreshCrawlProgress(internal);
      return { cancelled: true, dismissed: false, job: toPublicJob(internal) };
    }
    this.#jobs.delete(trimmed);
    return { cancelled: false, dismissed: true, job: toPublicJob(internal) };
  }

  dispose(): void {
    this.#disposed = true;
    for (const job of this.#jobs.values()) {
      if (job.status === "running") {
        job.cancelRequested = true;
        job.status = "cancelled";
        job.finishedAt = this.#now();
        job.handle?.cancel();
      }
    }
  }

  async #refreshCrawlProgress(job: InternalCrawlJob): Promise<void> {
    if (job.mode !== "crawl") return;
    const allMd = await listMarkdownRelativePaths(job.outDir, job.folder);
    const created = allMd.filter((rel) => !job.preExistingFiles.has(rel));
    job.savedFiles = created;
    job.savedCount = created.length;
  }

  #pruneJobs(): void {
    if (this.#jobs.size <= MAX_TRACKED_JOBS) return;
    const sorted = [...this.#jobs.values()].sort((a, b) => a.startedAt - b.startedAt);
    for (const candidate of sorted) {
      if (this.#jobs.size <= MAX_TRACKED_JOBS) break;
      if (candidate.status === "running") continue;
      this.#jobs.delete(candidate.jobId);
    }
  }
}
