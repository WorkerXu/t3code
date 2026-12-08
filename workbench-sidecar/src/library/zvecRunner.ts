import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { SidecarError } from "../errors.ts";
import { isRecord, readString } from "../util.ts";
import { encodeLibraryMentionItemId } from "./mentions.ts";
import { LibraryStorage, validateLibraryRelativePath } from "./storage.ts";
import {
  CURATED_LIBRARY_MODELS,
  CURATED_LIBRARY_MODEL_IDS,
  DEFAULT_LIBRARY_EMBEDDING_MODEL,
  type LibraryEngineStatus,
  type LibraryIndexState,
  type LibraryIndexStatus,
  type LibrarySearchHit,
  type LibrarySearchMode,
  type LibrarySearchResponse,
  type LibraryStatusResponse,
  type ParsedZgStatus,
} from "./types.ts";

const MAX_STDOUT_BYTES = 4 * 1024 * 1024;
const MAX_STDERR_BYTES = 128 * 1024;
const VERSION_TIMEOUT_MS = 10_000;
const STATUS_TIMEOUT_MS = 10_000;
const SEARCH_TIMEOUT_MS = 30_000;
const INDEX_TIMEOUT_MS = 15 * 60_000;
const DEFAULT_SEARCH_LIMIT = 10;
const MAX_SEARCH_LIMIT = 50;
const MAX_QUERY_LENGTH = 1_000;
const LOCAL_MODEL_PATTERN = /^local\/[a-z0-9][a-z0-9._-]{1,63}$/u;

export interface ZgCommandInput {
  readonly binary: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}

export interface ZgCommandOutput {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly timedOut: boolean;
  readonly errorCode?: string;
}

export type ZgCommandExecutor = (input: ZgCommandInput) => Promise<ZgCommandOutput>;

export interface ZvecLibraryRunnerOptions {
  readonly storage: LibraryStorage;
  readonly workbenchDataDir: string;
  readonly homeDir?: string;
  readonly zgBin?: string | null;
  readonly defaultEmbeddingModel?: string;
  readonly getActiveCrawlJobs?: () => number;
  readonly execCommand?: ZgCommandExecutor;
  readonly now?: () => number;
}

function stripAnsi(text: string): string {
  return text.replace(/\u001b\[[0-9;]*m/gu, "");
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

async function isExecutableFile(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function defaultExecZgCommand(input: ZgCommandInput): Promise<ZgCommandOutput> {
  return new Promise<ZgCommandOutput>((resolve, reject) => {
    if (input.signal?.aborted) {
      reject(new SidecarError("cancelled", "资料库操作已取消。", 400));
      return;
    }

    // oxlint-disable-next-line t3code/no-global-process-runtime -- standalone Node sidecar outside Effect runtime
    const detached = os.platform() !== "win32";
    const child = spawn(input.binary, [...input.args], {
      cwd: input.cwd,
      env: input.env,
      shell: false,
      detached,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let timedOut = false;
    let forceKillTimer: NodeJS.Timeout | undefined;

    const killChild = () => {
      const pid = child.pid;
      if (pid === undefined) {
        try {
          child.kill("SIGTERM");
        } catch {
          // Ignore already-exited child.
        }
        return;
      }
      signalProcessGroup(pid, "SIGTERM");
      if (!forceKillTimer) {
        forceKillTimer = setTimeout(() => {
          signalProcessGroup(pid, "SIGKILL");
        }, 750);
        forceKillTimer.unref();
      }
    };

    const cleanup = () => {
      clearTimeout(timeoutTimer);
      clearTimeout(forceKillTimer);
      input.signal?.removeEventListener("abort", onAbort);
    };

    const finish = (output: ZgCommandOutput) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(output);
    };

    const finishError = (error: SidecarError) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };

    const onAbort = () => {
      killChild();
      finishError(new SidecarError("cancelled", "资料库操作已取消。", 400));
    };

    input.signal?.addEventListener("abort", onAbort, { once: true });

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      killChild();
    }, input.timeoutMs);
    timeoutTimer.unref();

    child.stdout.on("data", (chunk: Buffer) => {
      if (settled || stdoutBytes >= MAX_STDOUT_BYTES) return;
      const remaining = MAX_STDOUT_BYTES - stdoutBytes;
      const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
      stdoutBytes += slice.byteLength;
      stdoutChunks.push(slice);
    });

    child.stderr.on("data", (chunk: Buffer) => {
      if (settled || stderrBytes >= MAX_STDERR_BYTES) return;
      const remaining = MAX_STDERR_BYTES - stderrBytes;
      const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
      stderrBytes += slice.byteLength;
      stderrChunks.push(slice);
    });

    child.once("error", (error: NodeJS.ErrnoException) => {
      finish({
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: error.message,
        exitCode: null,
        signal: null,
        timedOut: false,
        ...(error.code ? { errorCode: error.code } : {}),
      });
    });

    child.once("close", (code, signal) => {
      finish({
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        exitCode: code,
        signal,
        timedOut,
      });
    });
  });
}

export function parseZgStatusOutput(stdout: string): ParsedZgStatus {
  const cleaned = stripAnsi(stdout);
  const lines = cleaned.split(/\r?\n/u);

  let section: "coverage" | "embedding" | "fts" | "storage" | null = null;
  let coverageDetail: string | null = null;
  let coveragePercent = 0;
  let indexedFiles = 0;
  let totalFiles = 0;
  let coverageNotConfigured = false;
  let embeddingModel: string | null = null;
  let dims: number | null = null;
  let metric: string | null = null;
  let fts: string | null = null;
  let storage: string | null = null;

  for (const rawLine of lines) {
    if (rawLine.trim().length === 0) {
      section = null;
      continue;
    }

    const headerMatch = /^\s{0,4}(Coverage|Embedding|FTS|Storage)\s+(.*)$/iu.exec(rawLine);
    if (headerMatch) {
      const label = headerMatch[1]!.toLowerCase();
      const value = headerMatch[2]!.trim();
      if (label === "coverage") {
        section = "coverage";
        coverageDetail = value || null;
        if (/unavailable|not configured/iu.test(value)) {
          coverageNotConfigured = true;
        }
        const pctMatch = /(\d+(?:\.\d+)?)%/u.exec(value);
        if (pctMatch) {
          coveragePercent = Math.max(0, Math.min(100, Math.round(Number(pctMatch[1]))));
        }
        const countMatch = /(\d+)\s*\/\s*(\d+)\s+files?/iu.exec(value);
        if (countMatch) {
          indexedFiles = Number(countMatch[1]);
          totalFiles = Number(countMatch[2]);
        }
      } else if (label === "embedding") {
        section = "embedding";
        embeddingModel = /^not configured$/iu.test(value) || value === "" ? null : value;
      } else if (label === "fts") {
        section = "fts";
        fts = /^not configured$/iu.test(value) || value === "" ? null : value;
      } else if (label === "storage") {
        section = "storage";
        storage = value || null;
      }
      continue;
    }

    if (section === "embedding") {
      const dimMatch = /(\d+)\s+dimensions?(?:\s*[·•|-]\s*(\S+))?/iu.exec(rawLine.trim());
      if (dimMatch) {
        dims = Number(dimMatch[1]);
        metric = dimMatch[2] ?? null;
      }
    }
  }

  return {
    configured: !coverageNotConfigured && embeddingModel !== null,
    coveragePercent,
    indexedFiles,
    totalFiles,
    coverageDetail,
    embeddingModel,
    dims,
    metric,
    fts,
    storage,
  };
}

interface MutableHit {
  readonly rank: number;
  readonly path: string;
  readonly entityType: string;
  readonly label: string;
  readonly score: number;
  startLine: number;
  endLine: number;
  status: string | null;
  kind: string | null;
  heading: string | null;
  headingLevel: number | null;
  scope: string | null;
  readonly sourceLines: string[];
  readonly order: number;
}

export function parseZgDetailOutput(stdout: string): LibrarySearchHit[] {
  const cleaned = stripAnsi(stdout);
  const trimmed = cleaned.trim();
  if (trimmed === "" || trimmed === "No matches." || /^No matches\.$/mu.test(trimmed)) {
    return [];
  }

  const lines = cleaned.split(/\r?\n/u);
  const parsedHits: MutableHit[] = [];
  let currentFile: string | null = null;
  let currentHit: MutableHit | null = null;
  let inSource = false;
  let order = 0;

  const flushHit = () => {
    if (currentHit) {
      parsedHits.push(currentHit);
      currentHit = null;
    }
    inSource = false;
  };

  for (const line of lines) {
    const fileMatch = /^File:\s+(.+?)\s*$/u.exec(line);
    if (fileMatch) {
      flushHit();
      currentFile = fileMatch[1]!.trim().replace(/\\/gu, "/").replace(/^\.\//u, "");
      continue;
    }

    if (currentFile !== null) {
      const hitHeaderMatch = /^\s{1,4}#(\d+)\s+(\S+)(?:\s+(.*?))?\s+score=([0-9.eE+-]+)\s*$/u.exec(
        line,
      );
      if (hitHeaderMatch) {
        flushHit();
        currentHit = {
          rank: Number(hitHeaderMatch[1]),
          path: currentFile,
          entityType: hitHeaderMatch[2]!,
          label: (hitHeaderMatch[3] ?? "").trim(),
          score: Number(hitHeaderMatch[4]),
          startLine: 1,
          endLine: 1,
          status: null,
          kind: null,
          heading: null,
          headingLevel: null,
          scope: null,
          sourceLines: [],
          order: order++,
        };
        continue;
      }
    }

    if (inSource && currentHit) {
      if (line.trim() === "") {
        inSource = false;
        continue;
      }
      const gutterMatch = /^\s+\d+\t(.*)$/u.exec(line);
      if (gutterMatch) {
        currentHit.sourceLines.push(gutterMatch[1]!);
        continue;
      }
      const continuationMatch = /^\s{4,}(.*)$/u.exec(line);
      if (continuationMatch) {
        currentHit.sourceLines.push(continuationMatch[1]!);
        continue;
      }
      inSource = false;
    }

    if (!currentHit) continue;

    const rangeMatch = /^\s+Range:\s*(\d+)(?:\s*-\s*(\d+))?(?:\s+Status:\s*(\S+))?\s*$/u.exec(line);
    if (rangeMatch) {
      const start = Number(rangeMatch[1]);
      const end = rangeMatch[2] ? Number(rangeMatch[2]) : start;
      currentHit.startLine = Math.max(1, start);
      currentHit.endLine = Math.max(currentHit.startLine, end);
      currentHit.status = rangeMatch[3] ?? null;
      continue;
    }

    const kindMatch = /^\s+Kind:\s*(.+?)\s*$/u.exec(line);
    if (kindMatch) {
      currentHit.kind = kindMatch[1]!.trim();
      continue;
    }

    const headingLevelMatch = /^\s+Heading level:\s*(\d+)\s*$/iu.exec(line);
    if (headingLevelMatch) {
      currentHit.headingLevel = Number(headingLevelMatch[1]);
      continue;
    }

    const headingMatch = /^\s+Heading:\s*(.+?)\s*$/u.exec(line);
    if (headingMatch) {
      currentHit.heading = headingMatch[1]!.trim();
      continue;
    }

    const scopeMatch = /^\s+Scope:\s*(.+?)\s*$/u.exec(line);
    if (scopeMatch) {
      currentHit.scope = scopeMatch[1]!.trim();
      continue;
    }

    if (/^\s+Source:\s*$/u.test(line)) {
      inSource = true;
    }
  }

  flushHit();

  parsedHits.sort((a, b) => (a.rank !== b.rank ? a.rank - b.rank : a.order - b.order));

  return parsedHits.map((hit) => {
    const heading = hit.heading;
    let mentionItemId = "";
    try {
      const safePath = validateLibraryRelativePath(hit.path, { allowEmpty: false });
      mentionItemId = encodeLibraryMentionItemId({
        kind: "snippet",
        path: safePath,
        startLine: hit.startLine,
        endLine: hit.endLine,
        ...(heading ? { heading } : {}),
      });
    } catch {
      mentionItemId = "";
    }
    return {
      rank: hit.rank,
      path: hit.path,
      entityType: hit.entityType,
      label: hit.label,
      score: Number.isFinite(hit.score) ? hit.score : 0,
      startLine: hit.startLine,
      endLine: hit.endLine,
      status: hit.status,
      kind: hit.kind,
      heading,
      headingLevel: hit.headingLevel,
      scope: hit.scope,
      snippet: hit.sourceLines.join("\n"),
      mentionItemId,
    };
  });
}

interface PendingIndexRequest {
  rebuild: boolean;
  embeddingModel?: string;
  readonly promise: Promise<void>;
  readonly resolve: () => void;
  readonly reject: (error: unknown) => void;
}

function summarizeCliError(output: ZgCommandOutput, fallback: string): string {
  const combined = stripAnsi(`${output.stderr}\n${output.stdout}`).trim();
  const firstLine = combined
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) return fallback;
  return firstLine.slice(0, 240);
}

export class ZvecLibraryRunner {
  readonly #storage: LibraryStorage;
  readonly #workbenchDataDir: string;
  readonly #homeDir: string | null;
  readonly #zgBinOption: string | null;
  readonly #defaultEmbeddingModel: string;
  readonly #getActiveCrawlJobs: () => number;
  readonly #execCommand: ZgCommandExecutor;
  readonly #now: () => number;

  #configLoadPromise: Promise<string> | null = null;
  #configuredModel: string;
  #runningIndex: Promise<void> | null = null;
  #pendingIndex: PendingIndexRequest | null = null;
  #lastIndexedAt: number | null = null;
  #lastError: string | null = null;
  #lastEngineStatus: LibraryEngineStatus | null = null;
  #lastParsedStatus: ParsedZgStatus | null = null;
  #activeControllers = new Set<AbortController>();
  #disposed = false;

  constructor(options: ZvecLibraryRunnerOptions) {
    this.#storage = options.storage;
    this.#workbenchDataDir = path.resolve(options.workbenchDataDir);
    this.#homeDir = options.homeDir ? path.resolve(options.homeDir) : null;
    this.#zgBinOption = options.zgBin?.trim() || null;
    const candidateDefault = options.defaultEmbeddingModel?.trim() || "";
    this.#defaultEmbeddingModel =
      candidateDefault && LOCAL_MODEL_PATTERN.test(candidateDefault)
        ? candidateDefault
        : DEFAULT_LIBRARY_EMBEDDING_MODEL;
    this.#configuredModel = this.#defaultEmbeddingModel;
    this.#getActiveCrawlJobs = options.getActiveCrawlJobs ?? (() => 0);
    this.#execCommand = options.execCommand ?? defaultExecZgCommand;
    this.#now = options.now ?? Date.now;
  }

  get configFilePath(): string {
    return path.join(this.#workbenchDataDir, "library-config.json");
  }

  get zvecHomeDir(): string {
    return path.join(this.#workbenchDataDir, "zvec-grep-home");
  }

  get zvecModelCacheDir(): string {
    return path.join(this.#workbenchDataDir, "zvec-grep-cache");
  }

  isIndexing(): boolean {
    return this.#runningIndex !== null;
  }

  async waitForIdle(): Promise<void> {
    while (this.#runningIndex !== null) {
      await this.#runningIndex.catch(() => undefined);
    }
  }

  async resolveBinary(): Promise<string> {
    if (this.#zgBinOption) return this.#zgBinOption;
    const candidates = [
      path.join(this.#workbenchDataDir, "bin", "zg"),
      ...(this.#homeDir
        ? [path.join(this.#homeDir, ".config", "t3code-workbench", "bin", "zg")]
        : []),
    ];
    for (const candidate of candidates) {
      if (await isExecutableFile(candidate)) return candidate;
    }
    return "zg";
  }

  #buildEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.ZVEC_GREP_API_KEY;
    delete env.ZVEC_GREP_ENDPOINT;
    delete env.ZVEC_GREP_SERVER_URL;
    delete env.ZVEC_GREP_EMBEDDING;
    delete env.ZVEC_GREP_MODE;
    env.ZVEC_GREP_HOME = this.zvecHomeDir;
    env.ZVEC_GREP_MODEL_CACHE = this.zvecModelCacheDir;
    return env;
  }

  async #runZg(input: {
    readonly args: readonly string[];
    readonly cwd: string;
    readonly timeoutMs: number;
    readonly signal?: AbortSignal;
  }): Promise<ZgCommandOutput> {
    const binary = await this.resolveBinary();
    const controller = new AbortController();
    this.#activeControllers.add(controller);
    const onExternalAbort = () => controller.abort();
    input.signal?.addEventListener("abort", onExternalAbort, { once: true });
    try {
      return await this.#execCommand({
        binary,
        args: input.args,
        cwd: input.cwd,
        env: this.#buildEnv(),
        timeoutMs: input.timeoutMs,
        signal: controller.signal,
      });
    } finally {
      input.signal?.removeEventListener("abort", onExternalAbort);
      this.#activeControllers.delete(controller);
    }
  }

  async getConfiguredEmbeddingModel(): Promise<string> {
    if (this.#configLoadPromise !== null) return this.#configLoadPromise;
    this.#configLoadPromise = (async () => {
      try {
        const raw = await fs.readFile(this.configFilePath, "utf8");
        const parsed: unknown = JSON.parse(raw);
        if (isRecord(parsed)) {
          const stored = readString(parsed, "embeddingModel");
          if (
            stored &&
            (CURATED_LIBRARY_MODEL_IDS.has(stored) || LOCAL_MODEL_PATTERN.test(stored))
          ) {
            this.#configuredModel = stored;
          }
        }
      } catch {
        // Missing or invalid config falls back to default model.
      }
      return this.#configuredModel;
    })();
    return this.#configLoadPromise;
  }

  async #persistEmbeddingModel(modelId: string): Promise<void> {
    await fs.mkdir(this.#workbenchDataDir, { recursive: true, mode: 0o700 });
    const tmpPath = path.join(this.#workbenchDataDir, `.library-config-${randomUUID()}.tmp`);
    const payload = `${JSON.stringify({ embeddingModel: modelId }, null, 2)}\n`;
    await fs.writeFile(tmpPath, payload, { mode: 0o600 });
    await fs.rename(tmpPath, this.configFilePath);
    this.#configuredModel = modelId;
    this.#configLoadPromise = Promise.resolve(modelId);
  }

  async #probeEngine(rootDir: string): Promise<LibraryEngineStatus> {
    const binary = await this.resolveBinary();
    const output = await this.#runZg({
      args: ["--version"],
      cwd: rootDir,
      timeoutMs: VERSION_TIMEOUT_MS,
    }).catch(() => null);

    if (!output) {
      return {
        available: false,
        binary,
        version: null,
        error: "无法探测 zvec-grep (zg) 状态。",
      };
    }

    if (output.errorCode === "ENOENT") {
      return {
        available: false,
        binary,
        version: null,
        error: "本机未安装 zvec-grep (zg)。",
      };
    }

    if (output.timedOut || output.exitCode !== 0) {
      return {
        available: false,
        binary,
        version: null,
        error: summarizeCliError(output, "zvec-grep (zg) 执行失败。"),
      };
    }

    const versionLine = stripAnsi(output.stdout).trim().split(/\r?\n/u)[0]?.trim() || null;
    return {
      available: true,
      binary,
      version: versionLine,
    };
  }

  async getStatus(): Promise<LibraryStatusResponse> {
    const summary = await this.#storage.getSummary();
    const configuredModel = await this.getConfiguredEmbeddingModel();

    if (this.#runningIndex !== null) {
      const binary = await this.resolveBinary();
      const engine: LibraryEngineStatus =
        this.#lastEngineStatus?.available === true && this.#lastEngineStatus.binary === binary
          ? this.#lastEngineStatus
          : {
              available: true,
              binary,
              version: this.#lastEngineStatus?.version ?? null,
            };
      const cachedStatus = summary.fileCount === 0 ? null : this.#lastParsedStatus;
      const activeEmbeddingModel = cachedStatus?.embeddingModel ?? null;
      const indexedFiles =
        summary.fileCount === 0 ? 0 : Math.min(summary.fileCount, cachedStatus?.indexedFiles ?? 0);
      const totalFiles = summary.fileCount;
      const coveragePercent =
        totalFiles === 0 || !cachedStatus?.configured
          ? 0
          : Math.min(100, Math.round((indexedFiles / totalFiles) * 100));

      return {
        engine,
        index: {
          state: "indexing",
          indexing: true,
          queued: this.#pendingIndex !== null,
          indexedFiles,
          totalFiles,
          coveragePercent,
          embeddingModel: configuredModel,
          activeEmbeddingModel,
          dims: cachedStatus?.dims ?? null,
          fts: cachedStatus?.fts ?? null,
          storage: cachedStatus?.storage ?? ".zvec-grep/index",
          lastIndexedAt: this.#lastIndexedAt,
          lastError: this.#lastError,
        },
        storage: summary,
        models: CURATED_LIBRARY_MODELS,
        activeCrawlJobs: this.#getActiveCrawlJobs(),
      };
    }

    const engine = await this.#probeEngine(summary.rootDir);
    this.#lastEngineStatus = engine;

    let parsedStatus: ParsedZgStatus | null = null;
    if (summary.fileCount === 0) {
      this.#lastParsedStatus = null;
    } else if (engine.available && this.#runningIndex === null) {
      const statusOutput = await this.#runZg({
        args: ["--status", "--mode", "direct", "--color", "never"],
        cwd: summary.rootDir,
        timeoutMs: STATUS_TIMEOUT_MS,
      }).catch(() => null);
      if (statusOutput && !statusOutput.timedOut && statusOutput.exitCode === 0) {
        parsedStatus = parseZgStatusOutput(statusOutput.stdout);
        this.#lastParsedStatus = parsedStatus;
      }
    } else if (this.#runningIndex !== null) {
      parsedStatus = this.#lastParsedStatus;
    }

    const indexing = this.#runningIndex !== null;
    const queued = this.#pendingIndex !== null;
    const activeEmbeddingModel = parsedStatus?.embeddingModel ?? null;
    const indexedFiles =
      summary.fileCount === 0
        ? 0
        : indexing
          ? Math.min(summary.fileCount, parsedStatus?.indexedFiles ?? 0)
          : (parsedStatus?.indexedFiles ?? 0);
    const totalFiles =
      summary.fileCount === 0
        ? 0
        : indexing
          ? summary.fileCount
          : Math.max(summary.fileCount, parsedStatus?.totalFiles ?? 0);
    const coveragePercent =
      summary.fileCount === 0
        ? 0
        : parsedStatus?.configured
          ? indexing
            ? Math.min(100, Math.round((indexedFiles / totalFiles) * 100))
            : parsedStatus.coveragePercent
          : 0;

    let state: LibraryIndexState;
    if (!engine.available) {
      state = "unavailable";
    } else if (indexing) {
      state = "indexing";
    } else if (summary.fileCount === 0) {
      state = "empty";
    } else if (this.#lastError !== null) {
      state = "error";
    } else if (!parsedStatus || !parsedStatus.configured) {
      state = "not_indexed";
    } else if (
      (activeEmbeddingModel !== null && activeEmbeddingModel !== configuredModel) ||
      indexedFiles < summary.fileCount ||
      coveragePercent < 100
    ) {
      state = "stale";
    } else {
      state = "ready";
    }

    const index: LibraryIndexStatus = {
      state,
      indexing,
      queued,
      indexedFiles,
      totalFiles,
      coveragePercent,
      embeddingModel: configuredModel,
      activeEmbeddingModel,
      dims: parsedStatus?.dims ?? null,
      fts: parsedStatus?.fts ?? null,
      storage: parsedStatus?.storage ?? ".zvec-grep/index",
      lastIndexedAt: this.#lastIndexedAt,
      lastError: this.#lastError,
    };

    return {
      engine,
      index,
      storage: summary,
      models: CURATED_LIBRARY_MODELS,
      activeCrawlJobs: this.#getActiveCrawlJobs(),
    };
  }

  async triggerIndex(
    options: {
      readonly rebuild?: boolean;
      readonly embeddingModel?: string;
      readonly wait?: boolean;
    } = {},
  ): Promise<{ readonly started: boolean; readonly waited: boolean }> {
    if (this.#disposed) {
      throw new SidecarError("service_unavailable", "本地资料库服务正在关闭。", 503);
    }

    let rebuild = options.rebuild === true;
    let explicitModel: string | undefined;

    if (options.embeddingModel !== undefined) {
      const requestedModel = options.embeddingModel.trim();
      if (!CURATED_LIBRARY_MODEL_IDS.has(requestedModel)) {
        throw new SidecarError(
          "invalid_embedding_model",
          "仅支持内置本地 Embedding 模型，不支持远程模型或未知模型。",
          400,
        );
      }
      const currentModel = await this.getConfiguredEmbeddingModel();
      if (requestedModel !== currentModel) {
        await this.#persistEmbeddingModel(requestedModel);
        rebuild = true;
      }
      explicitModel = requestedModel;
    }

    let runPromise: Promise<void>;
    if (this.#runningIndex === null) {
      runPromise = this.#startIndexLoop({
        rebuild,
        ...(explicitModel !== undefined ? { embeddingModel: explicitModel } : {}),
      });
    } else {
      if (!this.#pendingIndex) {
        let resolvePending!: () => void;
        let rejectPending!: (error: unknown) => void;
        const promise = new Promise<void>((resolve, reject) => {
          resolvePending = resolve;
          rejectPending = reject;
        });
        promise.catch(() => undefined);
        this.#pendingIndex = {
          rebuild,
          ...(explicitModel !== undefined ? { embeddingModel: explicitModel } : {}),
          promise,
          resolve: resolvePending,
          reject: rejectPending,
        };
      } else {
        this.#pendingIndex.rebuild = this.#pendingIndex.rebuild || rebuild;
        if (explicitModel !== undefined) {
          this.#pendingIndex.embeddingModel = explicitModel;
        }
      }
      runPromise = this.#pendingIndex.promise;
    }

    if (options.wait === true) {
      await runPromise;
      return { started: true, waited: true };
    }
    return { started: true, waited: false };
  }

  #startIndexLoop(initial: {
    readonly rebuild: boolean;
    readonly embeddingModel?: string;
  }): Promise<void> {
    const firstRun = this.#executeIndexOnce(initial);
    const loop = firstRun.finally(async () => {
      while (!this.#disposed && this.#pendingIndex !== null) {
        const next = this.#pendingIndex;
        this.#pendingIndex = null;
        try {
          await this.#executeIndexOnce({
            rebuild: next.rebuild,
            ...(next.embeddingModel !== undefined ? { embeddingModel: next.embeddingModel } : {}),
          });
          next.resolve();
        } catch (error) {
          next.reject(error);
        }
      }
      this.#runningIndex = null;
    });
    loop.catch(() => undefined);
    this.#runningIndex = loop;
    return firstRun;
  }

  async #executeIndexOnce(input: {
    readonly rebuild: boolean;
    readonly embeddingModel?: string;
  }): Promise<void> {
    if (this.#disposed) return;
    const embeddingModel = input.embeddingModel ?? (await this.getConfiguredEmbeddingModel());
    if (this.#disposed) return;
    const rootDir = await this.#storage.ensureRoot();
    if (this.#disposed) return;
    const fileCount = await this.#storage.countIndexableFiles();
    if (this.#disposed) return;
    if (fileCount === 0) {
      await fs
        .rm(path.join(rootDir, ".zvec-grep"), { recursive: true, force: true })
        .catch(() => undefined);
      this.#lastParsedStatus = null;
      this.#lastError = null;
      this.#lastIndexedAt = this.#now();
      return;
    }

    await fs.mkdir(this.zvecHomeDir, { recursive: true, mode: 0o700 });
    await fs.mkdir(this.zvecModelCacheDir, { recursive: true, mode: 0o700 });
    if (this.#disposed) return;

    const runIndex = async (forceRebuild: boolean): Promise<ZgCommandOutput> => {
      const args = [
        "--index",
        "--embedding",
        embeddingModel,
        ...(forceRebuild ? ["--rebuild"] : []),
        "--mode",
        "direct",
        "--color",
        "never",
      ];
      return this.#runZg({
        args,
        cwd: rootDir,
        timeoutMs: INDEX_TIMEOUT_MS,
      });
    };

    let output = await runIndex(input.rebuild);
    if (
      !input.rebuild &&
      output.exitCode !== 0 &&
      !output.timedOut &&
      output.errorCode !== "ENOENT" &&
      /--rebuild|model.*(change|mismatch|different)/iu.test(`${output.stderr}\n${output.stdout}`)
    ) {
      output = await runIndex(true);
    }

    if (output.errorCode === "ENOENT") {
      this.#lastError = "本机未安装 zvec-grep (zg)。";
      throw new SidecarError(
        "zg_not_installed",
        "本机未安装 zvec-grep (zg)，请先安装后再建索引。",
        503,
      );
    }
    if (output.timedOut) {
      this.#lastError = "资料库建索引超时，请稍后重试。";
      throw new SidecarError("index_timeout", "资料库建索引超时，请稍后重试。", 504);
    }
    if (output.exitCode !== 0) {
      const message = summarizeCliError(output, "资料库建索引失败。");
      this.#lastError = message;
      throw new SidecarError("index_failed", `资料库建索引失败：${message}`, 502);
    }

    this.#lastError = null;
    this.#lastIndexedAt = this.#now();
  }

  async search(input: {
    readonly query: string;
    readonly folder?: string;
    readonly limit?: number;
    readonly mode?: LibrarySearchMode;
    readonly signal?: AbortSignal;
  }): Promise<LibrarySearchResponse> {
    const query = typeof input.query === "string" ? input.query.trim() : "";
    if (
      query.length === 0 ||
      query.length > MAX_QUERY_LENGTH ||
      /[\u0000-\u001f\u007f]/u.test(query)
    ) {
      throw new SidecarError("invalid_request", "请输入有效的检索关键词。", 400);
    }
    const mode: LibrarySearchMode =
      input.mode === "vector" || input.mode === "fts" ? input.mode : "hybrid";
    const limit =
      typeof input.limit === "number" && Number.isFinite(input.limit)
        ? Math.min(MAX_SEARCH_LIMIT, Math.max(1, Math.floor(input.limit)))
        : DEFAULT_SEARCH_LIMIT;
    const folder = validateLibraryRelativePath(input.folder ?? "", { allowEmpty: true });

    const startedAt = this.#now();
    const embeddingModel = await this.getConfiguredEmbeddingModel();
    const rootDir = await this.#storage.ensureRoot();
    const fileCount = await this.#storage.countIndexableFiles();
    if (fileCount === 0) {
      return {
        query,
        mode,
        folder,
        embeddingModel,
        hits: [],
        totalHits: 0,
        durationMs: Math.max(0, this.#now() - startedAt),
        indexState: "empty",
      };
    }

    if (this.isIndexing()) {
      return {
        query,
        mode,
        folder,
        embeddingModel,
        hits: [],
        totalHits: 0,
        durationMs: Math.max(0, this.#now() - startedAt),
        indexState: "indexing",
        notice: "资料库正在后台构建索引，暂不可执行检索，请等待索引完成后重试。",
      };
    }

    const modeFlag = mode === "vector" ? "--vector" : mode === "fts" ? "--fts" : "--hybrid";
    const args = [
      modeFlag,
      query,
      "--preview",
      "detail",
      "--limit",
      String(limit),
      "--mode",
      "direct",
      "--color",
      "never",
      ...(folder ? ["-g", `${folder}/**`] : []),
    ];

    const output = await this.#runZg({
      args,
      cwd: rootDir,
      timeoutMs: SEARCH_TIMEOUT_MS,
      ...(input.signal ? { signal: input.signal } : {}),
    });

    if (output.errorCode === "ENOENT") {
      throw new SidecarError(
        "zg_not_installed",
        "本机未安装 zvec-grep (zg)，请先安装后再检索。",
        503,
      );
    }
    if (output.timedOut) {
      throw new SidecarError("search_timeout", "资料库检索超时，请稍后重试。", 504);
    }

    const combined = stripAnsi(`${output.stderr}\n${output.stdout}`);
    if (output.exitCode !== 0) {
      if (/ZG\.ENGINE\.NOT_FOUND|No index found/iu.test(combined)) {
        void this.triggerIndex().catch(() => undefined);
        return {
          query,
          mode,
          folder,
          embeddingModel,
          hits: [],
          totalHits: 0,
          durationMs: Math.max(0, this.#now() - startedAt),
          indexState: this.isIndexing() ? "indexing" : "not_indexed",
          notice: "索引尚未就绪，已自动触发后台建索引，请稍后重试。",
        };
      }
      if (/^No matches\.$/mu.test(stripAnsi(output.stdout).trim())) {
        return {
          query,
          mode,
          folder,
          embeddingModel,
          hits: [],
          totalHits: 0,
          durationMs: Math.max(0, this.#now() - startedAt),
        };
      }
      throw new SidecarError(
        "library_search_failed",
        `资料库检索失败：${summarizeCliError(output, "请稍后重试")}`,
        502,
      );
    }

    const hits = parseZgDetailOutput(output.stdout);
    return {
      query,
      mode,
      folder,
      embeddingModel,
      hits,
      totalHits: hits.length,
      durationMs: Math.max(0, this.#now() - startedAt),
    };
  }

  dispose(): void {
    this.#disposed = true;
    for (const controller of this.#activeControllers) {
      controller.abort();
    }
    this.#activeControllers.clear();
    if (this.#pendingIndex) {
      const pending = this.#pendingIndex;
      this.#pendingIndex = null;
      pending.reject(new SidecarError("service_unavailable", "本地资料库服务正在关闭。", 503));
    }
  }
}
