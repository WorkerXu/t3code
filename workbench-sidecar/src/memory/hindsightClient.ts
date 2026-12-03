import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { SidecarError } from "../errors.ts";
import { isRecord } from "../util.ts";
import type {
  HindsightBankConfigResponse,
  HindsightBankInfo,
  HindsightMentalModelItem,
  HindsightRecallItem,
  HindsightRecallRequest,
  HindsightReflectBasedOnDirective,
  HindsightReflectBasedOnMemory,
  HindsightReflectBasedOnMentalModel,
  HindsightReflectRequest,
  HindsightReflectToolCall,
  HindsightReflectUsage,
} from "./types.ts";

const DEFAULT_API_URL = "http://127.0.0.1:8888";
const DEFAULT_BANK_TEMPLATE = "coding-agent::{gitProject}";
const DEFAULT_FAST_TIMEOUT_MS = 15_000;
const DEFAULT_RECALL_TIMEOUT_MS = 45_000;
const DEFAULT_REFLECT_TIMEOUT_MS = 120_000;
const DEFAULT_RETAIN_TIMEOUT_MS = 60_000;
const DEFAULT_OPERATION_TIMEOUT_MS = 15 * 60_000;
const DEFAULT_OPERATION_POLL_MS = 3_000;
const MAX_RETRY_AFTER_MS = 60_000;
const MAX_POLL_SERVER_ERRORS = 5;
const TERMINAL_OPERATION_STATUSES = new Set(["completed", "failed", "cancelled", "error"]);

export interface HindsightRetainDocumentInput {
  readonly bankId: string;
  readonly content: string;
  readonly context: string;
  readonly documentId: string;
  readonly tags: readonly string[];
  readonly strategy: string;
  readonly observationScopes: string | ReadonlyArray<readonly string[]>;
  readonly timestamp?: string | null;
}

export interface HindsightRetainDocumentResult {
  readonly operationId: string | null;
}

export interface HindsightWaitOperationOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly pollIntervalMs?: number;
}

export interface HindsightWaitOperationResult {
  readonly status: "completed" | "failed" | "cancelled";
  readonly error: string | null;
}

interface RawHindsightPluginConfig {
  readonly apiUrl?: string;
  readonly apiToken?: string;
  readonly apiHeaders?: Readonly<Record<string, string>>;
  readonly bankId?: string;
  readonly dynamicBankId?: boolean;
  readonly bankIdTemplate?: string;
  readonly mapPathToBank?: Readonly<Record<string, string>>;
  readonly resolveWorktrees?: boolean;
}

export interface HindsightClientOptions {
  readonly configPath?: string;
  readonly apiUrl?: string | null;
  readonly apiToken?: string | null;
  readonly homeDir?: string;
  readonly fetchImpl?: typeof fetch;
  readonly recallTimeoutMs?: number;
  readonly reflectTimeoutMs?: number;
}

function readOptionalString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function readStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string" && entry.length > 0);
}

function readNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function parseRetryAfterMs(header: string | null): number {
  if (!header) return 0;
  const trimmed = header.trim();
  if (!trimmed) return 0;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1_000);
  const target = Date.parse(trimmed);
  return Number.isNaN(target) ? 0 : Math.max(0, target - Date.now());
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new SidecarError("cancelled", "请求已取消。", 400));
  }
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new SidecarError("cancelled", "请求已取消。", 400));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function loadRawPluginConfig(configPath: string): RawHindsightPluginConfig {
  let rawText: string;
  try {
    rawText = readFileSync(configPath, "utf8");
  } catch {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return {};
  }
  if (!isRecord(parsed)) return {};
  const apiHeaders: Record<string, string> = {};
  if (isRecord(parsed.apiHeaders)) {
    for (const [k, v] of Object.entries(parsed.apiHeaders)) {
      if (typeof v === "string") apiHeaders[k] = v;
    }
  }
  const mapPathToBank: Record<string, string> = {};
  if (isRecord(parsed.mapPathToBank)) {
    for (const [k, v] of Object.entries(parsed.mapPathToBank)) {
      if (typeof v === "string" && v.trim()) mapPathToBank[k] = v.trim();
    }
  }
  return {
    ...(typeof parsed.apiUrl === "string" && parsed.apiUrl.trim()
      ? { apiUrl: parsed.apiUrl.trim() }
      : {}),
    ...(typeof parsed.apiToken === "string" && parsed.apiToken.trim()
      ? { apiToken: parsed.apiToken.trim() }
      : {}),
    apiHeaders,
    ...(typeof parsed.bankId === "string" && parsed.bankId.trim()
      ? { bankId: parsed.bankId.trim() }
      : {}),
    ...(typeof parsed.dynamicBankId === "boolean" ? { dynamicBankId: parsed.dynamicBankId } : {}),
    ...(typeof parsed.bankIdTemplate === "string" && parsed.bankIdTemplate.trim()
      ? { bankIdTemplate: parsed.bankIdTemplate.trim() }
      : {}),
    mapPathToBank,
    ...(typeof parsed.resolveWorktrees === "boolean"
      ? { resolveWorktrees: parsed.resolveWorktrees }
      : {}),
  };
}

function expandHomeDir(dir: string, homeDir: string): string {
  const expanded = dir === "~" || dir.startsWith("~/") ? path.join(homeDir, dir.slice(1)) : dir;
  return path.normalize(expanded).replace(new RegExp(`\\${path.sep}+$`), "");
}

function isWithinDir(target: string, base: string): boolean {
  return target === base || target.startsWith(base + path.sep);
}

function nearestExistingDirectory(directory: string): string {
  let current = directory;
  while (current) {
    if (existsSync(current)) return current;
    const parent = path.dirname(current);
    if (parent === current) return "";
    current = parent;
  }
  return "";
}

function resolveGitProjectRoot(directory: string): string | null {
  const start = nearestExistingDirectory(directory);
  if (!start) return null;
  let current = path.resolve(start);
  for (;;) {
    const dotGit = path.join(current, ".git");
    try {
      const stat = lstatSync(dotGit);
      let gitDir: string | null = null;
      if (stat.isDirectory()) {
        gitDir = dotGit;
      } else if (stat.isFile()) {
        const text = readFileSync(dotGit, "utf8");
        const match = /^\s*gitdir:\s*(.+?)\s*$/mu.exec(text);
        if (match?.[1]) {
          gitDir = path.isAbsolute(match[1]) ? match[1] : path.resolve(current, match[1]);
        }
      }
      if (gitDir) {
        let commonDir = gitDir;
        const commonFile = path.join(gitDir, "commondir");
        try {
          const pointer = readFileSync(commonFile, "utf8").trim();
          if (pointer) {
            commonDir = path.isAbsolute(pointer) ? pointer : path.resolve(gitDir, pointer);
          }
        } catch {
          // Regular repo without commondir pointer.
        }
        try {
          commonDir = realpathSync(commonDir);
        } catch {
          // Keep unresolved path if realpath fails.
        }
        return path.basename(commonDir) === ".git" ? path.dirname(commonDir) : commonDir;
      }
    } catch {
      // No .git at this level; walk up.
    }
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function lookupMappedBank(
  mapPathToBank: Readonly<Record<string, string>> | undefined,
  directories: readonly string[],
  homeDir: string,
): string | null {
  if (!mapPathToBank) return null;
  for (const directory of directories) {
    const normalized = path.normalize(directory);
    let best: { len: number; value: string } | null = null;
    for (const [configured, bank] of Object.entries(mapPathToBank)) {
      const base = expandHomeDir(configured, homeDir);
      if (isWithinDir(normalized, base) && (!best || base.length > best.len)) {
        best = { len: base.length, value: bank };
      }
    }
    if (best) return best.value;
  }
  return null;
}

export class HindsightClient {
  readonly #configPath: string;
  readonly #overrideApiUrl: string | null;
  readonly #overrideApiToken: string | null;
  readonly #homeDir: string;
  readonly #fetchImpl: typeof fetch;
  readonly #recallTimeoutMs: number;
  readonly #reflectTimeoutMs: number;

  constructor(options: HindsightClientOptions = {}) {
    this.#homeDir = options.homeDir ?? os.homedir();
    this.#configPath =
      options.configPath ?? path.join(this.#homeDir, ".hindsight", "coding-agent.json");
    this.#overrideApiUrl = options.apiUrl?.trim() ? options.apiUrl.trim() : null;
    this.#overrideApiToken = options.apiToken?.trim() ? options.apiToken.trim() : null;
    this.#fetchImpl = options.fetchImpl ?? fetch;
    this.#recallTimeoutMs = options.recallTimeoutMs ?? DEFAULT_RECALL_TIMEOUT_MS;
    this.#reflectTimeoutMs = options.reflectTimeoutMs ?? DEFAULT_REFLECT_TIMEOUT_MS;
  }

  #resolveConnection(): {
    readonly apiUrl: string;
    readonly apiToken: string | null;
    readonly apiHeaders: Readonly<Record<string, string>>;
    readonly raw: RawHindsightPluginConfig;
  } {
    const raw = loadRawPluginConfig(this.#configPath);
    const apiUrl = (this.#overrideApiUrl ?? raw.apiUrl ?? DEFAULT_API_URL).replace(/\/+$/u, "");
    const apiToken = this.#overrideApiToken ?? raw.apiToken ?? null;
    return {
      apiUrl,
      apiToken,
      apiHeaders: raw.apiHeaders ?? {},
      raw,
    };
  }

  /**
   * Resolves the Hindsight bank ID configured for a given working directory,
   * using `mapPathToBank`, fixed `bankId`, or `bankIdTemplate` from
   * `coding-agent.json`. Returns null when `projectCwd` is empty or Hindsight
   * is not configured.
   */
  resolveBankForCwd(projectCwd: string | null | undefined): string | null {
    const trimmed = projectCwd?.trim();
    if (!trimmed) return null;
    const { raw } = this.#resolveConnection();
    const resolveWorktrees = raw.resolveWorktrees ?? true;
    const expandedCwd = expandHomeDir(trimmed, this.#homeDir);
    const gitRoot = resolveWorktrees ? resolveGitProjectRoot(expandedCwd) : null;
    const lookupDirs = [path.normalize(expandedCwd)];
    if (gitRoot && path.normalize(gitRoot) !== lookupDirs[0]) {
      lookupDirs.push(path.normalize(gitRoot));
    }

    const mapped = lookupMappedBank(raw.mapPathToBank, lookupDirs, this.#homeDir);
    if (mapped) return mapped;

    const dynamic = raw.dynamicBankId ?? !raw.bankId;
    if (!dynamic) {
      return raw.bankId ?? "coding";
    }

    const hasExplicitConfig =
      this.#overrideApiUrl !== null ||
      raw.apiUrl !== undefined ||
      raw.bankId !== undefined ||
      raw.dynamicBankId !== undefined ||
      raw.bankIdTemplate !== undefined ||
      Object.keys(raw.mapPathToBank ?? {}).length > 0;
    if (!hasExplicitConfig) {
      return null;
    }

    const template = raw.bankIdTemplate ?? DEFAULT_BANK_TEMPLATE;
    const gitProject = gitRoot ? path.basename(gitRoot) : path.basename(expandedCwd) || "unknown";
    const candidate = template
      .replace(/\{gitProject\}/gu, gitProject)
      .replace(/\{project\}/gu, path.basename(expandedCwd) || "unknown")
      .replace(/\{harness\}/gu, "coding")
      .trim();
    return candidate.length > 0 ? candidate : null;
  }

  /**
   * Optional convenience hint: if `projectCwd` resolves to a bank ID that already
   * exists in `banks`, returns that ID; otherwise returns null (never errors or
   * forces project matching).
   */
  suggestExistingBankId(
    projectCwd: string | null | undefined,
    banks: readonly HindsightBankInfo[],
  ): string | null {
    if (!projectCwd?.trim() || banks.length === 0) return null;
    const bankIds = new Set(banks.map((b) => b.bankId));
    const { raw } = this.#resolveConnection();
    const resolveWorktrees = raw.resolveWorktrees ?? true;
    const gitRoot = resolveWorktrees ? resolveGitProjectRoot(projectCwd) : null;
    const lookupDirs = [path.normalize(projectCwd)];
    if (gitRoot && path.normalize(gitRoot) !== lookupDirs[0]) {
      lookupDirs.push(path.normalize(gitRoot));
    }

    const mapped = lookupMappedBank(raw.mapPathToBank, lookupDirs, this.#homeDir);
    if (mapped && bankIds.has(mapped)) return mapped;

    const dynamic = raw.dynamicBankId ?? !raw.bankId;
    if (!dynamic) {
      const fixed = raw.bankId ?? "coding";
      return bankIds.has(fixed) ? fixed : null;
    }

    const template = raw.bankIdTemplate ?? DEFAULT_BANK_TEMPLATE;
    const gitProject = gitRoot ? path.basename(gitRoot) : path.basename(projectCwd) || "unknown";
    const candidate = template
      .replace(/\{gitProject\}/gu, gitProject)
      .replace(/\{project\}/gu, path.basename(projectCwd) || "unknown")
      .replace(/\{harness\}/gu, "coding");
    return bankIds.has(candidate) ? candidate : null;
  }

  async #requestJson<T>(
    method: "GET" | "POST",
    subPath: string,
    options: {
      readonly body?: unknown;
      readonly timeoutMs?: number;
      readonly signal?: AbortSignal;
      readonly allow404?: boolean;
    } = {},
  ): Promise<T | null> {
    const timeoutMs = options.timeoutMs ?? DEFAULT_FAST_TIMEOUT_MS;
    const deadlineSignal = AbortSignal.timeout(timeoutMs);
    const signal = options.signal
      ? AbortSignal.any([options.signal, deadlineSignal])
      : deadlineSignal;

    const sendOnce = async () => {
      const conn = this.#resolveConnection();
      const headers: Record<string, string> = {
        accept: "application/json",
        ...conn.apiHeaders,
      };
      if (options.body !== undefined) {
        headers["content-type"] = "application/json";
      }
      if (conn.apiToken) {
        for (const key of Object.keys(headers)) {
          if (key.toLowerCase() === "authorization") delete headers[key];
        }
        headers.authorization = `Bearer ${conn.apiToken}`;
      }
      return this.#fetchImpl(`${conn.apiUrl}${subPath}`, {
        method,
        headers,
        ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
        signal,
      });
    };

    let response: Response;
    try {
      const firstToken = this.#resolveConnection().apiToken;
      response = await sendOnce();
      if (response.status === 401) {
        const refreshedToken = this.#resolveConnection().apiToken;
        if (refreshedToken && refreshedToken !== firstToken) {
          response = await sendOnce();
        }
      }
    } catch (error) {
      if (options.signal?.aborted) {
        throw new SidecarError("cancelled", "请求已取消。", 400);
      }
      if (deadlineSignal.aborted) {
        throw new SidecarError(
          "hindsight_timeout",
          `Hindsight 请求超时（${Math.round(timeoutMs / 1000)} 秒）。`,
          504,
        );
      }
      const message = error instanceof Error ? error.message : String(error);
      throw new SidecarError("hindsight_unreachable", `无法连接 Hindsight 服务：${message}`, 502);
    }

    if (response.status === 404 && options.allow404) {
      return null;
    }

    if (!response.ok) {
      let detail = "";
      try {
        const text = (await response.text()).trim();
        if (text) {
          try {
            const parsed: unknown = JSON.parse(text);
            if (isRecord(parsed) && typeof parsed.detail === "string") {
              detail = parsed.detail;
            } else if (isRecord(parsed) && typeof parsed.message === "string") {
              detail = parsed.message;
            } else {
              detail = text.slice(0, 300);
            }
          } catch {
            detail = text.slice(0, 300);
          }
        }
      } catch {
        // Ignore body read error.
      }
      if (response.status === 401 || response.status === 403) {
        throw new SidecarError(
          "hindsight_auth_error",
          "Hindsight 鉴权失败，请检查 ~/.hindsight/coding-agent.json 中的 apiToken。",
          502,
        );
      }
      if (response.status === 404) {
        throw new SidecarError(
          "hindsight_not_found",
          detail ? `Hindsight 资源不存在：${detail}` : "Hindsight 记忆库或记忆条目不存在。",
          404,
        );
      }
      if (response.status === 422 || response.status === 400) {
        throw new SidecarError(
          "hindsight_invalid_request",
          detail ? `Hindsight 参数无效：${detail}` : "Hindsight 请求参数无效。",
          400,
        );
      }
      throw new SidecarError(
        "hindsight_error",
        detail
          ? `Hindsight 服务返回错误（HTTP ${response.status}）：${detail}`
          : `Hindsight 服务返回错误（HTTP ${response.status}）。`,
        502,
      );
    }

    try {
      return (await response.json()) as T;
    } catch {
      throw new SidecarError("hindsight_bad_response", "Hindsight 返回了无法解析的 JSON。", 502);
    }
  }

  async listBanks(signal?: AbortSignal): Promise<readonly HindsightBankInfo[]> {
    const raw = await this.#requestJson<unknown>("GET", "/v1/default/banks?limit=100&offset=0", {
      signal,
    });
    if (!isRecord(raw) || !Array.isArray(raw.banks)) return [];
    const banks: HindsightBankInfo[] = [];
    for (const entry of raw.banks) {
      if (!isRecord(entry) || typeof entry.bank_id !== "string" || !entry.bank_id.trim()) {
        continue;
      }
      banks.push({
        bankId: entry.bank_id.trim(),
        name: readOptionalString(entry.name),
        factCount: readNumber(entry.fact_count, 0),
        lastWriteAt: readOptionalString(entry.last_write_at),
        updatedAt: readOptionalString(entry.updated_at),
      });
    }
    return banks;
  }

  async getBankConfig(bankId: string, signal?: AbortSignal): Promise<HindsightBankConfigResponse> {
    const raw = await this.#requestJson<unknown>(
      "GET",
      `/v1/default/banks/${encodeURIComponent(bankId)}/config`,
      { signal, allow404: true },
    );
    const cfg = isRecord(raw) && isRecord(raw.config) ? raw.config : {};
    return {
      bankId,
      recallPreferObservations: Boolean(cfg.recall_prefer_observations),
    };
  }

  async recall(
    input: HindsightRecallRequest,
    signal?: AbortSignal,
  ): Promise<{
    readonly results: readonly HindsightRecallItem[];
    readonly entitiesCount: number;
    readonly chunksCount: number;
  }> {
    const includeEntities = input.includeEntities !== false;
    const includeChunks = input.includeChunks === true;
    const body: Record<string, unknown> = {
      query: input.query,
      budget: input.budget ?? "mid",
      max_tokens: input.maxTokens ?? 4096,
      include: {
        entities: includeEntities ? { max_tokens: 500 } : null,
        chunks: includeChunks ? { max_tokens: 8192 } : null,
      },
    };
    if (input.types && input.types.length > 0) {
      body.types = [...input.types];
    }
    if (typeof input.preferObservations === "boolean") {
      body.prefer_observations = input.preferObservations;
    }
    if (input.queryTimestamp) {
      body.query_timestamp = input.queryTimestamp;
    }
    if (input.temporalWindow) {
      body.temporal_window = {
        start: input.temporalWindow.start,
        end: input.temporalWindow.end,
      };
    }
    if (input.tags && input.tags.length > 0) {
      body.tags = [...input.tags];
      body.tags_match = input.tagsMatch ?? "any";
    }

    const raw = await this.#requestJson<unknown>(
      "POST",
      `/v1/default/banks/${encodeURIComponent(input.bankId)}/memories/recall`,
      {
        body,
        timeoutMs: this.#recallTimeoutMs,
        signal,
      },
    );

    const chunksMap = new Map<string, string>();
    if (isRecord(raw) && isRecord(raw.chunks)) {
      for (const [chunkKey, chunkVal] of Object.entries(raw.chunks)) {
        if (isRecord(chunkVal) && typeof chunkVal.text === "string") {
          chunksMap.set(chunkKey, chunkVal.text);
        }
      }
    }

    const entitiesCount =
      isRecord(raw) && isRecord(raw.entities) ? Object.keys(raw.entities).length : 0;

    const results: HindsightRecallItem[] = [];
    if (isRecord(raw) && Array.isArray(raw.results)) {
      for (const item of raw.results) {
        if (!isRecord(item) || typeof item.id !== "string" || typeof item.text !== "string") {
          continue;
        }
        const chunkId = readOptionalString(item.chunk_id);
        results.push({
          id: item.id,
          bankId: input.bankId,
          type: readOptionalString(item.type) ?? "world",
          text: item.text,
          context: readOptionalString(item.context),
          entities: readStringArray(item.entities),
          tags: readStringArray(item.tags),
          occurredStart: readOptionalString(item.occurred_start),
          occurredEnd: readOptionalString(item.occurred_end),
          mentionedAt: readOptionalString(item.mentioned_at),
          documentId: readOptionalString(item.document_id),
          chunkId,
          chunkText: chunkId ? (chunksMap.get(chunkId) ?? null) : null,
        });
      }
    }

    return {
      results,
      entitiesCount,
      chunksCount: chunksMap.size,
    };
  }

  async reflect(
    input: HindsightReflectRequest & { readonly effectiveQuery: string },
    signal?: AbortSignal,
  ): Promise<{
    readonly text: string;
    readonly basedOn: {
      readonly memories: readonly HindsightReflectBasedOnMemory[];
      readonly mentalModels: readonly HindsightReflectBasedOnMentalModel[];
      readonly directives: readonly HindsightReflectBasedOnDirective[];
    };
    readonly toolCalls: readonly HindsightReflectToolCall[];
    readonly usage: HindsightReflectUsage | null;
  }> {
    const includeFacts = input.includeFacts !== false;
    const includeToolCalls = input.includeToolCalls !== false;
    const body: Record<string, unknown> = {
      query: input.effectiveQuery,
      budget: input.budget ?? "low",
      max_tokens: input.maxTokens ?? 4096,
      include: {
        facts: includeFacts ? {} : null,
        tool_calls: includeToolCalls ? {} : null,
      },
    };
    if (input.factTypes && input.factTypes.length > 0) {
      body.fact_types = [...input.factTypes];
    }
    if (input.tags && input.tags.length > 0) {
      body.tags = [...input.tags];
      body.tags_match = input.tagsMatch ?? "any";
    }
    if (input.excludeMentalModels) {
      body.exclude_mental_models = true;
    }
    if (input.excludeMentalModelIds && input.excludeMentalModelIds.length > 0) {
      body.exclude_mental_model_ids = [...input.excludeMentalModelIds];
    }

    const raw = await this.#requestJson<unknown>(
      "POST",
      `/v1/default/banks/${encodeURIComponent(input.bankId)}/reflect`,
      {
        body,
        timeoutMs: this.#reflectTimeoutMs,
        signal,
      },
    );

    const text = isRecord(raw) && typeof raw.text === "string" ? raw.text.trim() : "";

    const memories: HindsightReflectBasedOnMemory[] = [];
    const mentalModels: HindsightReflectBasedOnMentalModel[] = [];
    const directives: HindsightReflectBasedOnDirective[] = [];

    if (isRecord(raw) && isRecord(raw.based_on)) {
      if (Array.isArray(raw.based_on.memories)) {
        for (const item of raw.based_on.memories) {
          if (!isRecord(item) || typeof item.text !== "string") continue;
          const id = readOptionalString(item.id);
          if (!id) continue;
          memories.push({
            id,
            bankId: input.bankId,
            type: readOptionalString(item.type) ?? "world",
            text: item.text,
            context: readOptionalString(item.context),
            tags: readStringArray(item.tags),
            occurredStart: readOptionalString(item.occurred_start),
            occurredEnd: readOptionalString(item.occurred_end),
            mentionedAt: readOptionalString(item.mentioned_at),
          });
        }
      }
      if (Array.isArray(raw.based_on.mental_models)) {
        for (const item of raw.based_on.mental_models) {
          if (!isRecord(item) || typeof item.id !== "string" || typeof item.text !== "string") {
            continue;
          }
          mentalModels.push({
            id: item.id,
            bankId: input.bankId,
            text: item.text,
            context: readOptionalString(item.context),
          });
        }
      }
      if (Array.isArray(raw.based_on.directives)) {
        for (const item of raw.based_on.directives) {
          if (
            !isRecord(item) ||
            typeof item.id !== "string" ||
            typeof item.name !== "string" ||
            typeof item.content !== "string"
          ) {
            continue;
          }
          directives.push({
            id: item.id,
            bankId: input.bankId,
            name: item.name,
            content: item.content,
          });
        }
      }
    }

    const toolCalls: HindsightReflectToolCall[] = [];
    if (isRecord(raw) && isRecord(raw.trace) && Array.isArray(raw.trace.tool_calls)) {
      for (const tc of raw.trace.tool_calls) {
        if (!isRecord(tc) || typeof tc.tool !== "string") continue;
        toolCalls.push({
          tool: tc.tool,
          input: tc.input ?? {},
          ...(tc.output !== undefined && tc.output !== null ? { output: tc.output } : {}),
          durationMs: readNumber(tc.duration_ms, 0),
          iteration: readNumber(tc.iteration, 0),
        });
      }
    }

    let usage: HindsightReflectUsage | null = null;
    if (isRecord(raw) && isRecord(raw.usage)) {
      usage = {
        inputTokens: readNumber(raw.usage.input_tokens, 0),
        outputTokens: readNumber(raw.usage.output_tokens, 0),
        totalTokens: readNumber(raw.usage.total_tokens, 0),
      };
    }

    return {
      text,
      basedOn: { memories, mentalModels, directives },
      toolCalls,
      usage,
    };
  }

  async getMemory(
    bankId: string,
    memoryId: string,
    signal?: AbortSignal,
  ): Promise<{
    readonly id: string;
    readonly type: string;
    readonly text: string;
    readonly context: string | null;
  } | null> {
    const raw = await this.#requestJson<unknown>(
      "GET",
      `/v1/default/banks/${encodeURIComponent(bankId)}/memories/${encodeURIComponent(memoryId)}`,
      { signal, allow404: true },
    );
    if (!isRecord(raw) || typeof raw.text !== "string") return null;
    return {
      id: typeof raw.id === "string" ? raw.id : memoryId,
      type: readOptionalString(raw.type) ?? readOptionalString(raw.fact_type) ?? "world",
      text: raw.text,
      context: readOptionalString(raw.context),
    };
  }

  async listMentalModels(
    bankId: string,
    signal?: AbortSignal,
  ): Promise<readonly HindsightMentalModelItem[]> {
    const trimmedBankId = bankId.trim();
    if (!trimmedBankId) return [];
    const raw = await this.#requestJson<unknown>(
      "GET",
      `/v1/default/banks/${encodeURIComponent(trimmedBankId)}/mental-models`,
      { signal, allow404: true, timeoutMs: 8_000 },
    );
    if (raw === null) return [];
    const entries = Array.isArray(raw)
      ? raw
      : isRecord(raw) && Array.isArray(raw.items)
        ? raw.items
        : isRecord(raw) && Array.isArray(raw.mental_models)
          ? raw.mental_models
          : [];
    const items: HindsightMentalModelItem[] = [];
    for (const entry of entries) {
      if (!isRecord(entry)) continue;
      const id = readOptionalString(entry.id);
      const content =
        typeof entry.content === "string"
          ? entry.content.trim()
          : typeof entry.text === "string"
            ? entry.text.trim()
            : "";
      if (!id || content.length === 0) continue;
      items.push({
        id,
        name: readOptionalString(entry.name) ?? id,
        content,
        lastRefreshedAt:
          readOptionalString(entry.last_refreshed_at) ??
          readOptionalString(entry.lastRefreshedAt) ??
          readOptionalString(entry.updated_at),
      });
    }
    return items;
  }

  async getMentalModel(
    bankId: string,
    modelId: string,
    signal?: AbortSignal,
  ): Promise<{ readonly id: string; readonly name: string; readonly content: string } | null> {
    const raw = await this.#requestJson<unknown>(
      "GET",
      `/v1/default/banks/${encodeURIComponent(bankId)}/mental-models/${encodeURIComponent(modelId)}?detail=content`,
      { signal, allow404: true },
    );
    if (!isRecord(raw)) return null;
    const content =
      typeof raw.content === "string"
        ? raw.content
        : typeof raw.text === "string"
          ? raw.text
          : null;
    if (!content) return null;
    return {
      id: typeof raw.id === "string" ? raw.id : modelId,
      name: readOptionalString(raw.name) ?? modelId,
      content,
    };
  }

  async getDirective(
    bankId: string,
    directiveId: string,
    signal?: AbortSignal,
  ): Promise<{ readonly id: string; readonly name: string; readonly content: string } | null> {
    const raw = await this.#requestJson<unknown>(
      "GET",
      `/v1/default/banks/${encodeURIComponent(bankId)}/directives/${encodeURIComponent(directiveId)}`,
      { signal, allow404: true },
    );
    if (!isRecord(raw) || typeof raw.content !== "string") return null;
    return {
      id: typeof raw.id === "string" ? raw.id : directiveId,
      name: readOptionalString(raw.name) ?? directiveId,
      content: raw.content,
    };
  }

  async getDocumentTags(
    bankId: string,
    documentId: string,
    signal?: AbortSignal,
  ): Promise<readonly string[] | null> {
    const limit = 100;
    for (let offset = 0; offset < 2000; offset += limit) {
      const raw = await this.#requestJson<unknown>(
        "GET",
        `/v1/default/banks/${encodeURIComponent(bankId)}/documents?q=${encodeURIComponent(documentId)}&limit=${String(limit)}&offset=${String(offset)}`,
        { signal, allow404: true },
      );
      if (!isRecord(raw) || !Array.isArray(raw.items)) return null;
      for (const item of raw.items) {
        if (!isRecord(item) || item.id !== documentId) continue;
        return readStringArray(item.tags);
      }
      const total = readNumber(raw.total, 0);
      if (raw.items.length < limit || offset + limit >= total) {
        return null;
      }
    }
    return null;
  }

  async hasGitlogStrategy(bankId: string, signal?: AbortSignal): Promise<boolean> {
    const raw = await this.#requestJson<unknown>(
      "GET",
      `/v1/default/banks/${encodeURIComponent(bankId)}/config`,
      { signal, allow404: true },
    );
    if (!isRecord(raw)) return false;
    const configStrategies =
      isRecord(raw.config) && isRecord(raw.config.retain_strategies)
        ? raw.config.retain_strategies
        : null;
    const overrideStrategies =
      isRecord(raw.overrides) && isRecord(raw.overrides.retain_strategies)
        ? raw.overrides.retain_strategies
        : null;
    return Boolean(configStrategies?.gitlog || overrideStrategies?.gitlog);
  }

  async retainDocument(
    input: HindsightRetainDocumentInput,
    signal?: AbortSignal,
  ): Promise<HindsightRetainDocumentResult> {
    const item: Record<string, unknown> = {
      content: input.content,
      context: input.context,
      document_id: input.documentId,
      tags: [...input.tags],
      strategy: input.strategy,
      observation_scopes: input.observationScopes,
    };
    if (input.timestamp) {
      item.timestamp = input.timestamp;
    }
    const raw = await this.#requestJson<unknown>(
      "POST",
      `/v1/default/banks/${encodeURIComponent(input.bankId)}/memories`,
      {
        body: {
          items: [item],
          async: true,
        },
        timeoutMs: DEFAULT_RETAIN_TIMEOUT_MS,
        signal,
      },
    );
    const operationId = isRecord(raw) ? readOptionalString(raw.operation_id) : null;
    return { operationId };
  }

  async waitForOperation(
    bankId: string,
    operationId: string,
    options: HindsightWaitOperationOptions = {},
  ): Promise<HindsightWaitOperationResult> {
    const timeoutMs = options.timeoutMs ?? DEFAULT_OPERATION_TIMEOUT_MS;
    const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_OPERATION_POLL_MS;
    const deadline = Date.now() + timeoutMs;
    const subPath = `/v1/default/banks/${encodeURIComponent(bankId)}/operations/${encodeURIComponent(operationId)}`;
    let serverErrors = 0;

    for (;;) {
      if (options.signal?.aborted) {
        throw new SidecarError("cancelled", "请求已取消。", 400);
      }
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        throw new SidecarError("hindsight_timeout", "等待 Hindsight 记忆提取超时。", 504);
      }

      const requestTimeoutMs = Math.min(DEFAULT_FAST_TIMEOUT_MS, remainingMs);
      const deadlineSignal = AbortSignal.timeout(requestTimeoutMs);
      const signal = options.signal
        ? AbortSignal.any([options.signal, deadlineSignal])
        : deadlineSignal;

      const sendOnce = async () => {
        const conn = this.#resolveConnection();
        const headers: Record<string, string> = {
          accept: "application/json",
          ...conn.apiHeaders,
        };
        if (conn.apiToken) {
          for (const key of Object.keys(headers)) {
            if (key.toLowerCase() === "authorization") delete headers[key];
          }
          headers.authorization = `Bearer ${conn.apiToken}`;
        }
        return this.#fetchImpl(`${conn.apiUrl}${subPath}`, {
          method: "GET",
          headers,
          signal,
        });
      };

      let response: Response;
      try {
        const firstToken = this.#resolveConnection().apiToken;
        response = await sendOnce();
        if (response.status === 401) {
          const refreshedToken = this.#resolveConnection().apiToken;
          if (refreshedToken && refreshedToken !== firstToken) {
            response = await sendOnce();
          }
        }
      } catch (error) {
        if (options.signal?.aborted) {
          throw new SidecarError("cancelled", "请求已取消。", 400);
        }
        if (deadlineSignal.aborted) {
          if (Date.now() >= deadline) {
            throw new SidecarError("hindsight_timeout", "等待 Hindsight 记忆提取超时。", 504);
          }
          serverErrors += 1;
          if (serverErrors >= MAX_POLL_SERVER_ERRORS) {
            throw new SidecarError("hindsight_timeout", "等待 Hindsight 记忆提取超时。", 504);
          }
          await abortableSleep(
            Math.min(pollIntervalMs, Math.max(0, deadline - Date.now())),
            options.signal,
          );
          continue;
        }
        const message = error instanceof Error ? error.message : String(error);
        throw new SidecarError("hindsight_unreachable", `无法连接 Hindsight 服务：${message}`, 502);
      }

      if (response.status === 429) {
        const retryAfter = parseRetryAfterMs(response.headers.get("retry-after"));
        const backoffMs = Math.min(MAX_RETRY_AFTER_MS, Math.max(retryAfter, pollIntervalMs * 2));
        const waitMs = Math.min(backoffMs, Math.max(0, deadline - Date.now()));
        if (waitMs <= 0) {
          throw new SidecarError("hindsight_timeout", "等待 Hindsight 记忆提取超时。", 504);
        }
        await abortableSleep(waitMs, options.signal);
        continue;
      }

      if (response.status >= 500) {
        serverErrors += 1;
        if (serverErrors >= MAX_POLL_SERVER_ERRORS) {
          throw new SidecarError(
            "hindsight_error",
            `Hindsight 服务返回错误（HTTP ${String(response.status)}）。`,
            502,
          );
        }
        await abortableSleep(
          Math.min(pollIntervalMs, Math.max(0, deadline - Date.now())),
          options.signal,
        );
        continue;
      }

      if (response.status === 401 || response.status === 403) {
        throw new SidecarError(
          "hindsight_auth_error",
          "Hindsight 鉴权失败，请检查 ~/.hindsight/coding-agent.json 中的 apiToken。",
          502,
        );
      }

      if (response.status === 404) {
        throw new SidecarError("hindsight_not_found", "Hindsight 提取任务不存在。", 404);
      }

      if (!response.ok) {
        throw new SidecarError(
          "hindsight_error",
          `Hindsight 服务返回错误（HTTP ${String(response.status)}）。`,
          502,
        );
      }

      serverErrors = 0;
      let parsed: unknown;
      try {
        parsed = await response.json();
      } catch {
        throw new SidecarError("hindsight_bad_response", "Hindsight 返回了无法解析的 JSON。", 502);
      }
      const rawStatus =
        isRecord(parsed) && typeof parsed.status === "string"
          ? parsed.status.trim().toLowerCase()
          : "";
      if (TERMINAL_OPERATION_STATUSES.has(rawStatus)) {
        const detail = isRecord(parsed)
          ? (readOptionalString(parsed.error) ??
            readOptionalString(parsed.message) ??
            readOptionalString(parsed.detail))
          : null;
        if (rawStatus === "completed") {
          return { status: "completed", error: null };
        }
        return {
          status: rawStatus === "cancelled" ? "cancelled" : "failed",
          error: detail,
        };
      }

      const waitMs = Math.min(pollIntervalMs, Math.max(0, deadline - Date.now()));
      if (waitMs <= 0) {
        throw new SidecarError("hindsight_timeout", "等待 Hindsight 记忆提取超时。", 504);
      }
      await abortableSleep(waitMs, options.signal);
    }
  }
}
