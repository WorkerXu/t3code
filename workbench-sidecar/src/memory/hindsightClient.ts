import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { SidecarError } from "../errors.ts";
import { isRecord } from "../util.ts";
import { parseTagGroupsLenient } from "./tagGroups.ts";
import {
  HINDSIGHT_BUDGETS,
  HINDSIGHT_FACT_TYPES,
  HINDSIGHT_PAGE_TRIGGER_MODES,
  HINDSIGHT_TAGS_MATCHES,
  type HindsightBankConfigResponse,
  type HindsightBankInfo,
  type HindsightBudget,
  type HindsightCreateFolderPayload,
  type HindsightCreatePagePayload,
  type HindsightCreatePageResult,
  type HindsightDryRunRefreshResult,
  type HindsightFactType,
  type HindsightMentalModelDetail,
  type HindsightMentalModelSummary,
  type HindsightPageDetailRaw,
  type HindsightPageNode,
  type HindsightPageSearchHit,
  type HindsightPageTrigger,
  type HindsightPageTriggerMode,
  type HindsightReflectDirectiveItem,
  type HindsightReflectMemoryItem,
  type HindsightReflectMentalModelItem,
  type HindsightReflectRequest,
  type HindsightReflectTraceSummary,
  type HindsightRefreshMentalModelResult,
  type HindsightTagItem,
  type HindsightTagsMatch,
  type HindsightTokenUsage,
  type HindsightUpdatePageNodePayload,
} from "./types.ts";

const DEFAULT_API_URL = "http://127.0.0.1:8888";
const DEFAULT_BANK_TEMPLATE = "coding-agent::{gitProject}";
const DEFAULT_FAST_TIMEOUT_MS = 15_000;
const DEFAULT_REFLECT_TIMEOUT_MS = 120_000;
const DEFAULT_KB_SEARCH_TIMEOUT_MS = 60_000;
const DEFAULT_KB_INGEST_TIMEOUT_MS = 120_000;
const DEFAULT_KB_MEDIA_TIMEOUT_MS = 60_000;
const KB_DOCUMENT_PAGE_LIMIT = 500;
const KB_DOCUMENT_MAX_PAGES = 50;

export type HindsightKnowledgeMediaType = "text" | "document" | "image" | "audio" | "video";

export interface HindsightKnowledgeBankInfo {
  readonly bankId: string;
  readonly documentCount: number;
  readonly passageCount: number;
  readonly readyCount: number;
  readonly pendingCount: number;
  readonly failedCount: number;
  readonly documentsByMediaType: Readonly<Record<string, number>>;
  readonly lastDocumentAt: string | null;
}

export interface HindsightKnowledgeDocument {
  readonly documentId: string;
  readonly filename: string;
  readonly contentType: string | null;
  readonly mediaType: string | null;
  readonly sizeBytes: number;
  readonly status: string;
  readonly error: string | null;
  readonly passageCount: number;
  readonly tags: readonly string[];
  readonly documentUrl: string | null;
}

export interface HindsightKnowledgeTextItem {
  readonly documentId: string;
  readonly text: string;
  readonly filename: string;
  readonly tags?: readonly string[];
}

export interface HindsightKnowledgeFileUploadItem {
  readonly documentId: string;
  readonly filename: string;
  readonly contentType: string;
  readonly bytes: Uint8Array;
  readonly tags?: readonly string[];
}

export interface HindsightKnowledgeIngestResult {
  readonly documentIds: readonly string[];
  readonly operationIds: readonly string[];
  readonly unchangedDocumentIds: readonly string[];
}

export interface HindsightKnowledgeOperationStatus {
  readonly operationId: string;
  readonly status: string;
  readonly errorMessage: string | null;
}

export interface HindsightKnowledgeSearchRequest {
  readonly query: string;
  readonly budget?: HindsightBudget;
  readonly maxTokens?: number;
  readonly tags?: readonly string[];
  readonly tagsMatch?: HindsightTagsMatch;
  readonly mediaTypes?: readonly HindsightKnowledgeMediaType[];
  readonly enableReranking?: boolean;
}

export interface HindsightKnowledgeSearchResult {
  readonly index: number;
  readonly mediaType: string;
  readonly text: string;
  readonly page: number | null;
  readonly startMs: number | null;
  readonly endMs: number | null;
  readonly score: number | null;
  readonly passageUrl: string | null;
  readonly documentId: string;
  readonly filename: string | null;
  readonly tags: readonly string[];
  readonly documentUrl: string | null;
}

export interface HindsightKnowledgePassageMedia {
  readonly contentType: string;
  readonly contentLength: number | null;
  readonly bytes: Buffer;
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

function readOptionalInt(value: unknown, min = 0): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const rounded = Math.round(value);
  return rounded >= min ? rounded : null;
}

function isFactType(value: unknown): value is HindsightFactType {
  return typeof value === "string" && (HINDSIGHT_FACT_TYPES as readonly string[]).includes(value);
}

function isBudget(value: unknown): value is HindsightBudget {
  return typeof value === "string" && (HINDSIGHT_BUDGETS as readonly string[]).includes(value);
}

function isTagsMatch(value: unknown): value is HindsightTagsMatch {
  return typeof value === "string" && (HINDSIGHT_TAGS_MATCHES as readonly string[]).includes(value);
}

function isTriggerMode(value: unknown): value is HindsightPageTriggerMode {
  return (
    typeof value === "string" && (HINDSIGHT_PAGE_TRIGGER_MODES as readonly string[]).includes(value)
  );
}

function parsePageTrigger(raw: unknown): HindsightPageTrigger | null {
  if (!isRecord(raw)) return null;
  return {
    mode: isTriggerMode(raw.mode) ? raw.mode : null,
    refreshAfterConsolidation:
      typeof raw.refresh_after_consolidation === "boolean" ? raw.refresh_after_consolidation : null,
    refreshCron: readOptionalString(raw.refresh_cron),
    fullRefreshCron: readOptionalString(raw.full_refresh_cron),
    minRefreshIntervalSeconds: readOptionalInt(raw.min_refresh_interval_seconds, 0),
    factTypes: Array.isArray(raw.fact_types) ? raw.fact_types.filter(isFactType) : null,
    excludeMentalModels:
      typeof raw.exclude_mental_models === "boolean" ? raw.exclude_mental_models : null,
    excludeMentalModelIds: Array.isArray(raw.exclude_mental_model_ids)
      ? readStringArray(raw.exclude_mental_model_ids)
      : null,
    tagsMatch: isTagsMatch(raw.tags_match) ? raw.tags_match : null,
    tagGroups: parseTagGroupsLenient(raw.tag_groups),
    includeChunks: typeof raw.include_chunks === "boolean" ? raw.include_chunks : null,
    recallMaxTokens: readOptionalInt(raw.recall_max_tokens, 1),
    recallChunksMaxTokens: readOptionalInt(raw.recall_chunks_max_tokens, 1),
    reflectSearchObservationsMaxTokens: readOptionalInt(
      raw.reflect_search_observations_max_tokens,
      1,
    ),
    reflectSearchObservationsIncludeEntities:
      typeof raw.reflect_search_observations_include_entities === "boolean"
        ? raw.reflect_search_observations_include_entities
        : null,
    budget: isBudget(raw.budget) ? raw.budget : null,
    responseSchema: isRecord(raw.response_schema) ? raw.response_schema : null,
    keepTrace: typeof raw.keep_trace === "boolean" ? raw.keep_trace : null,
  };
}

function parsePageNode(raw: unknown): HindsightPageNode | null {
  if (!isRecord(raw)) return null;
  const id = readOptionalString(raw.id);
  const name = readOptionalString(raw.name);
  const kind = raw.kind === "folder" || raw.kind === "page" ? raw.kind : null;
  if (!id || !name || !kind) return null;
  const children: HindsightPageNode[] = [];
  if (Array.isArray(raw.children)) {
    for (const child of raw.children) {
      const parsedChild = parsePageNode(child);
      if (parsedChild) children.push(parsedChild);
    }
  }
  return {
    id,
    kind,
    name,
    parentId: readOptionalString(raw.parent_id),
    mentalModelId: readOptionalString(raw.mental_model_id),
    managed: raw.managed === true,
    description: typeof raw.description === "string" ? raw.description : null,
    tags: readStringArray(raw.tags),
    timestamp: readOptionalString(raw.timestamp),
    isStale: raw.is_stale === true,
    lastRefreshFailedAt: readOptionalString(raw.last_refresh_failed_at),
    trigger: parsePageTrigger(raw.trigger),
    children,
  };
}

function inferMentalModelName(raw: Readonly<Record<string, unknown>>, fallbackId: string): string {
  const explicit = readOptionalString(raw.name);
  if (explicit) return explicit;
  const context = readOptionalString(raw.context);
  if (context) return context;
  if (typeof raw.text === "string") {
    const headingMatch = /^\s*#\s+(.+?)\s*$/mu.exec(raw.text);
    if (headingMatch?.[1]?.trim()) return headingMatch[1].trim();
  }
  return fallbackId;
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
  readonly #reflectTimeoutMs: number;

  constructor(options: HindsightClientOptions = {}) {
    this.#homeDir = options.homeDir ?? os.homedir();
    this.#configPath =
      options.configPath ?? path.join(this.#homeDir, ".hindsight", "coding-agent.json");
    this.#overrideApiUrl = options.apiUrl?.trim() ? options.apiUrl.trim() : null;
    this.#overrideApiToken = options.apiToken?.trim() ? options.apiToken.trim() : null;
    this.#fetchImpl = options.fetchImpl ?? fetch;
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
    const expandedCwd = expandHomeDir(projectCwd.trim(), this.#homeDir);
    const gitRoot = resolveWorktrees ? resolveGitProjectRoot(expandedCwd) : null;
    const lookupDirs = [path.normalize(expandedCwd)];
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
    const gitProject = gitRoot ? path.basename(gitRoot) : path.basename(expandedCwd) || "unknown";
    const candidate = template
      .replace(/\{gitProject\}/gu, gitProject)
      .replace(/\{project\}/gu, path.basename(expandedCwd) || "unknown")
      .replace(/\{harness\}/gu, "coding");
    return bankIds.has(candidate) ? candidate : null;
  }

  async #sendRequest(
    method: "GET" | "POST" | "PATCH" | "DELETE",
    subPath: string,
    options: {
      readonly body?: string | FormData;
      readonly contentType?: string;
      readonly accept?: string;
      readonly timeoutMs?: number;
      readonly signal?: AbortSignal;
    } = {},
  ): Promise<Response> {
    const timeoutMs = options.timeoutMs ?? DEFAULT_FAST_TIMEOUT_MS;
    const deadlineSignal = AbortSignal.timeout(timeoutMs);
    const signal = options.signal
      ? AbortSignal.any([options.signal, deadlineSignal])
      : deadlineSignal;

    const sendOnce = async () => {
      const conn = this.#resolveConnection();
      const headers: Record<string, string> = {
        accept: options.accept ?? "application/json",
        ...conn.apiHeaders,
      };
      if (options.contentType !== undefined) {
        for (const key of Object.keys(headers)) {
          if (key.toLowerCase() === "content-type") delete headers[key];
        }
        headers["content-type"] = options.contentType;
      } else if (options.body instanceof FormData) {
        for (const key of Object.keys(headers)) {
          if (key.toLowerCase() === "content-type") delete headers[key];
        }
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
        ...(options.body !== undefined ? { body: options.body } : {}),
        signal,
      });
    };

    try {
      const firstToken = this.#resolveConnection().apiToken;
      let response = await sendOnce();
      if (response.status === 401) {
        const refreshedToken = this.#resolveConnection().apiToken;
        if (refreshedToken && refreshedToken !== firstToken) {
          response = await sendOnce();
        }
      }
      return response;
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
  }

  async #throwHttpError(response: Response): Promise<never> {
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
        detail ? `Hindsight 资源不存在：${detail}` : "Hindsight 记忆库或资源不存在。",
        404,
      );
    }
    if (response.status === 409) {
      throw new SidecarError(
        "hindsight_conflict",
        detail ? `Hindsight 资源冲突：${detail}` : "同名知识页已存在。",
        409,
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

  async #requestJson<T>(
    method: "GET" | "POST" | "PATCH" | "DELETE",
    subPath: string,
    options: {
      readonly body?: unknown;
      readonly timeoutMs?: number;
      readonly signal?: AbortSignal;
      readonly allow404?: boolean;
      readonly allowEmpty?: boolean;
    } = {},
  ): Promise<T | null> {
    const response = await this.#sendRequest(method, subPath, {
      ...(options.body !== undefined
        ? { body: JSON.stringify(options.body), contentType: "application/json" }
        : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });

    if (response.status === 404 && options.allow404) {
      return null;
    }

    if (!response.ok) {
      await this.#throwHttpError(response);
    }

    if (response.status === 204) {
      return null;
    }
    const text = (await response.text()).trim();
    if (!text) {
      if (options.allowEmpty) return null;
      throw new SidecarError("hindsight_bad_response", "Hindsight 返回了空响应。", 502);
    }
    try {
      return JSON.parse(text) as T;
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

  async getBankEntityLabels(
    bankId: string,
    signal?: AbortSignal,
  ): Promise<readonly Readonly<Record<string, unknown>>[]> {
    const raw = await this.#requestJson<unknown>(
      "GET",
      `/v1/default/banks/${encodeURIComponent(bankId)}/config`,
      { signal },
    );
    if (!isRecord(raw) || !isRecord(raw.config)) {
      throw new SidecarError("hindsight_bad_response", "Hindsight 返回的记忆库配置格式无效。", 502);
    }
    const rawLabels = raw.config.entity_labels;
    if (rawLabels === undefined || rawLabels === null) {
      return [];
    }
    if (!Array.isArray(rawLabels)) {
      throw new SidecarError(
        "hindsight_bad_response",
        "Hindsight 返回的 entity_labels 格式无效。",
        502,
      );
    }
    return rawLabels.filter((entry): entry is Record<string, unknown> => isRecord(entry));
  }

  async updateBankEntityLabels(
    bankId: string,
    entityLabels: readonly Readonly<Record<string, unknown>>[],
    signal?: AbortSignal,
  ): Promise<void> {
    await this.#requestJson<unknown>(
      "PATCH",
      `/v1/default/banks/${encodeURIComponent(bankId)}/config`,
      {
        body: {
          updates: {
            entity_labels: [...entityLabels],
          },
        },
        signal,
        allowEmpty: true,
      },
    );
  }

  async listTags(
    bankId: string,
    options: {
      readonly source?: "memories" | "mental_models";
      readonly q?: string;
      readonly limit?: number;
    } = {},
    signal?: AbortSignal,
  ): Promise<readonly HindsightTagItem[]> {
    const params = new URLSearchParams();
    if (options.source) params.set("source", options.source);
    if (options.q?.trim()) params.set("q", options.q.trim());
    if (typeof options.limit === "number" && Number.isFinite(options.limit) && options.limit > 0) {
      params.set("limit", String(Math.min(1000, Math.round(options.limit))));
    }
    const qs = params.toString();
    const raw = await this.#requestJson<unknown>(
      "GET",
      `/v1/default/banks/${encodeURIComponent(bankId)}/tags${qs ? `?${qs}` : ""}`,
      { signal, allow404: true },
    );
    const rawList = Array.isArray(raw)
      ? raw
      : isRecord(raw) && Array.isArray(raw.items)
        ? raw.items
        : isRecord(raw) && Array.isArray(raw.tags)
          ? raw.tags
          : [];
    const items: HindsightTagItem[] = [];
    for (const entry of rawList) {
      if (!isRecord(entry)) continue;
      const tag = readOptionalString(entry.tag);
      if (!tag) continue;
      items.push({
        tag,
        count: Math.max(0, Math.round(readNumber(entry.count, 0))),
      });
    }
    return items;
  }

  async listMentalModels(
    bankId: string,
    signal?: AbortSignal,
  ): Promise<readonly HindsightMentalModelSummary[]> {
    const raw = await this.#requestJson<unknown>(
      "GET",
      `/v1/default/banks/${encodeURIComponent(bankId)}/mental-models`,
      { signal, allow404: true },
    );
    const rawList = Array.isArray(raw)
      ? raw
      : isRecord(raw) && Array.isArray(raw.items)
        ? raw.items
        : isRecord(raw) && Array.isArray(raw.mental_models)
          ? raw.mental_models
          : [];
    const models: HindsightMentalModelSummary[] = [];
    for (const entry of rawList) {
      if (!isRecord(entry)) continue;
      const id = readOptionalString(entry.id);
      if (!id) continue;
      models.push({
        id,
        name: readOptionalString(entry.name) ?? id,
        isPage: entry.is_page === true,
        tags: readStringArray(entry.tags),
        maxTokens:
          typeof entry.max_tokens === "number" && Number.isInteger(entry.max_tokens)
            ? entry.max_tokens
            : null,
        lastRefreshedAt: readOptionalString(entry.last_refreshed_at),
      });
    }
    return models;
  }

  async reflect(
    input: HindsightReflectRequest,
    signal?: AbortSignal,
  ): Promise<{
    readonly text: string;
    readonly basedOn: {
      readonly memories: readonly HindsightReflectMemoryItem[];
      readonly mentalModels: readonly HindsightReflectMentalModelItem[];
      readonly directives: readonly HindsightReflectDirectiveItem[];
    };
    readonly usage: HindsightTokenUsage | null;
    readonly trace: HindsightReflectTraceSummary | null;
    readonly structuredOutput: unknown | null;
  }> {
    const body: Record<string, unknown> = {
      query: input.query,
      budget: input.budget ?? "mid",
    };
    const include: Record<string, unknown> = {};
    if (input.includeFacts !== false) {
      include.facts = {};
    }
    if (input.includeToolCalls !== false) {
      include.tool_calls = {};
    }
    if (Object.keys(include).length > 0) {
      body.include = include;
    }
    if (input.factTypes && input.factTypes.length > 0) {
      body.fact_types = [...input.factTypes];
    }
    if (typeof input.maxTokens === "number" && Number.isInteger(input.maxTokens)) {
      body.max_tokens = input.maxTokens;
    }
    if (input.tagGroups && input.tagGroups.length > 0) {
      body.tag_groups = [...input.tagGroups];
    } else if (input.tags && input.tags.length > 0) {
      body.tags = [...input.tags];
      body.tags_match = input.tagsMatch ?? "all";
    }
    if (input.excludeMentalModels === true) {
      body.exclude_mental_models = true;
    }
    if (input.excludeMentalModelIds && input.excludeMentalModelIds.length > 0) {
      body.exclude_mental_model_ids = [...input.excludeMentalModelIds];
    }
    if (
      typeof input.reflectSearchObservationsMaxTokens === "number" &&
      Number.isInteger(input.reflectSearchObservationsMaxTokens) &&
      input.reflectSearchObservationsMaxTokens >= 1
    ) {
      body.reflect_search_observations_max_tokens = input.reflectSearchObservationsMaxTokens;
    }
    if (typeof input.reflectSearchObservationsIncludeEntities === "boolean") {
      body.reflect_search_observations_include_entities =
        input.reflectSearchObservationsIncludeEntities;
    }
    if (input.responseSchema && isRecord(input.responseSchema)) {
      body.response_schema = input.responseSchema;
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
    if (!isRecord(raw) || typeof raw.text !== "string") {
      throw new SidecarError("hindsight_bad_response", "Hindsight 反思返回格式无效。", 502);
    }

    const memories: HindsightReflectMemoryItem[] = [];
    const mentalModels: HindsightReflectMentalModelItem[] = [];
    const directives: HindsightReflectDirectiveItem[] = [];

    if (isRecord(raw.based_on)) {
      if (Array.isArray(raw.based_on.memories)) {
        raw.based_on.memories.forEach((entry, index) => {
          if (!isRecord(entry) || typeof entry.text !== "string") return;
          const id = readOptionalString(entry.id) ?? `fact-${String(index + 1)}`;
          memories.push({
            id,
            bankId: input.bankId,
            type: readOptionalString(entry.type) ?? "world",
            text: entry.text,
            context: readOptionalString(entry.context),
            tags: readStringArray(entry.tags),
            occurredStart: readOptionalString(entry.occurred_start),
            occurredEnd: readOptionalString(entry.occurred_end),
            mentionedAt: readOptionalString(entry.mentioned_at),
            documentId: readOptionalString(entry.document_id),
            chunkId: readOptionalString(entry.chunk_id),
          });
        });
      }

      const rawModels = Array.isArray(raw.based_on.mental_models)
        ? raw.based_on.mental_models
        : Array.isArray(raw.based_on["mental-models"])
          ? raw.based_on["mental-models"]
          : [];
      for (const entry of rawModels) {
        if (!isRecord(entry)) continue;
        const id = readOptionalString(entry.id);
        const text =
          typeof entry.text === "string"
            ? entry.text
            : typeof entry.content === "string"
              ? entry.content
              : "";
        if (!id || !text.trim()) continue;
        mentalModels.push({
          id,
          bankId: input.bankId,
          name: inferMentalModelName(entry, id),
          text,
          context: readOptionalString(entry.context),
        });
      }

      if (Array.isArray(raw.based_on.directives)) {
        for (const entry of raw.based_on.directives) {
          if (!isRecord(entry)) continue;
          const id = readOptionalString(entry.id);
          const name = readOptionalString(entry.name);
          const content = typeof entry.content === "string" ? entry.content : "";
          if (!id || !name) continue;
          directives.push({ id, name, content });
        }
      }
    }

    let usage: HindsightTokenUsage | null = null;
    if (isRecord(raw.usage)) {
      const inputTokens = readNumber(raw.usage.input_tokens, 0);
      const outputTokens = readNumber(raw.usage.output_tokens, 0);
      const totalTokens = readNumber(raw.usage.total_tokens, inputTokens + outputTokens);
      usage = {
        inputTokens,
        outputTokens,
        totalTokens,
        cachedTokens: readNumber(raw.usage.cached_tokens, 0),
        thoughtsTokens: readNumber(raw.usage.thoughts_tokens, 0),
      };
    }

    let trace: HindsightReflectTraceSummary | null = null;
    if (isRecord(raw.trace)) {
      const toolCalls = Array.isArray(raw.trace.tool_calls) ? raw.trace.tool_calls : [];
      const llmCalls = Array.isArray(raw.trace.llm_calls) ? raw.trace.llm_calls : [];
      let toolCallsDurationMs = 0;
      for (const call of toolCalls) {
        if (isRecord(call)) toolCallsDurationMs += readNumber(call.duration_ms, 0);
      }
      let llmCallsDurationMs = 0;
      for (const call of llmCalls) {
        if (isRecord(call)) llmCallsDurationMs += readNumber(call.duration_ms, 0);
      }
      trace = {
        toolCallsCount: toolCalls.length,
        toolCallsDurationMs,
        llmCallsCount: llmCalls.length,
        llmCallsDurationMs,
      };
    }

    const structuredOutput = raw.structured_output !== undefined ? raw.structured_output : null;

    return {
      text: raw.text,
      basedOn: { memories, mentalModels, directives },
      usage,
      trace,
      structuredOutput,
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

  async getPageTree(bankId: string, signal?: AbortSignal): Promise<readonly HindsightPageNode[]> {
    const raw = await this.#requestJson<unknown>(
      "GET",
      `/v1/default/banks/${encodeURIComponent(bankId)}/pages/tree`,
      { signal, allow404: true },
    );
    if (!isRecord(raw) || !Array.isArray(raw.roots)) return [];
    const nodes: HindsightPageNode[] = [];
    for (const root of raw.roots) {
      const parsed = parsePageNode(root);
      if (parsed) nodes.push(parsed);
    }
    return nodes;
  }

  async getPage(
    bankId: string,
    pageId: string,
    signal?: AbortSignal,
  ): Promise<HindsightPageDetailRaw | null> {
    const raw = await this.#requestJson<unknown>(
      "GET",
      `/v1/default/banks/${encodeURIComponent(bankId)}/pages/${encodeURIComponent(pageId)}`,
      { signal, allow404: true },
    );
    if (!isRecord(raw)) return null;
    const id = readOptionalString(raw.id) ?? pageId;
    const name = readOptionalString(raw.name);
    if (!name) return null;
    return {
      id,
      name,
      type: readOptionalString(raw.type) ?? "page",
      description: typeof raw.description === "string" ? raw.description : null,
      tags: readStringArray(raw.tags),
      timestamp: readOptionalString(raw.timestamp),
      body: typeof raw.body === "string" ? raw.body : "",
      markdown: typeof raw.markdown === "string" ? raw.markdown : "",
    };
  }

  async getMentalModel(
    bankId: string,
    mentalModelId: string,
    signal?: AbortSignal,
  ): Promise<HindsightMentalModelDetail | null> {
    const raw = await this.#requestJson<unknown>(
      "GET",
      `/v1/default/banks/${encodeURIComponent(bankId)}/mental-models/${encodeURIComponent(mentalModelId)}`,
      { signal, allow404: true },
    );
    if (!isRecord(raw)) return null;
    const id = readOptionalString(raw.id) ?? mentalModelId;
    const name = readOptionalString(raw.name) ?? id;
    const reflectResponse = isRecord(raw.reflect_response) ? raw.reflect_response : null;
    const documentTokens =
      reflectResponse &&
      typeof reflectResponse.document_tokens === "number" &&
      Number.isFinite(reflectResponse.document_tokens) &&
      reflectResponse.document_tokens >= 0
        ? Math.round(reflectResponse.document_tokens)
        : null;
    const documentBudget =
      reflectResponse &&
      typeof reflectResponse.document_budget === "number" &&
      Number.isFinite(reflectResponse.document_budget) &&
      reflectResponse.document_budget > 0
        ? Math.round(reflectResponse.document_budget)
        : null;
    const deltaOperationsSkippedCount =
      reflectResponse && Array.isArray(reflectResponse.delta_operations_skipped)
        ? reflectResponse.delta_operations_skipped.length
        : 0;
    return {
      id,
      bankId: readOptionalString(raw.bank_id) ?? bankId,
      name,
      sourceQuery: typeof raw.source_query === "string" ? raw.source_query : null,
      content: typeof raw.content === "string" ? raw.content : "",
      tags: readStringArray(raw.tags),
      maxTokens:
        typeof raw.max_tokens === "number" && Number.isInteger(raw.max_tokens)
          ? raw.max_tokens
          : null,
      documentTokens,
      documentBudget,
      deltaOperationsSkippedCount,
      trigger: parsePageTrigger(raw.trigger),
      lastRefreshedAt: readOptionalString(raw.last_refreshed_at),
      lastMemorySeenAt: readOptionalString(raw.last_memory_seen_at),
      lastRefreshFailedAt: readOptionalString(raw.last_refresh_failed_at),
      lastFullRefreshedAt: readOptionalString(raw.last_full_refreshed_at),
      createdAt: readOptionalString(raw.created_at),
      isStale: raw.is_stale === true,
    };
  }

  async createFolder(
    bankId: string,
    payload: { readonly name: string; readonly parentId?: string | null },
    signal?: AbortSignal,
  ): Promise<HindsightPageNode> {
    const body: HindsightCreateFolderPayload = {
      name: payload.name,
      ...(payload.parentId !== undefined ? { parent_id: payload.parentId } : {}),
    };
    const raw = await this.#requestJson<unknown>(
      "POST",
      `/v1/default/banks/${encodeURIComponent(bankId)}/pages/folders`,
      { body, signal },
    );
    const parsed = parsePageNode(raw);
    if (!parsed) {
      throw new SidecarError("hindsight_bad_response", "Hindsight 新建文件夹返回格式无效。", 502);
    }
    return parsed;
  }

  async createPage(
    bankId: string,
    payload: HindsightCreatePagePayload,
    signal?: AbortSignal,
  ): Promise<HindsightCreatePageResult> {
    const raw = await this.#requestJson<unknown>(
      "POST",
      `/v1/default/banks/${encodeURIComponent(bankId)}/pages`,
      { body: payload, signal },
    );
    if (!isRecord(raw)) {
      throw new SidecarError("hindsight_bad_response", "Hindsight 新建页面返回格式无效。", 502);
    }
    const pageId = readOptionalString(raw.page_id);
    const mentalModelId = readOptionalString(raw.mental_model_id);
    if (!pageId || !mentalModelId) {
      throw new SidecarError("hindsight_bad_response", "Hindsight 新建页面缺少页面 ID。", 502);
    }
    return {
      pageId,
      mentalModelId,
      operationId: readOptionalString(raw.operation_id),
    };
  }

  async updatePageNode(
    bankId: string,
    nodeId: string,
    payload: HindsightUpdatePageNodePayload,
    signal?: AbortSignal,
  ): Promise<HindsightPageNode> {
    const raw = await this.#requestJson<unknown>(
      "PATCH",
      `/v1/default/banks/${encodeURIComponent(bankId)}/pages/nodes/${encodeURIComponent(nodeId)}`,
      { body: payload, signal },
    );
    const parsed = parsePageNode(raw);
    if (!parsed) {
      throw new SidecarError("hindsight_bad_response", "Hindsight 更新页面返回格式无效。", 502);
    }
    return parsed;
  }

  async deletePageNode(bankId: string, nodeId: string, signal?: AbortSignal): Promise<void> {
    await this.#requestJson<unknown>(
      "DELETE",
      `/v1/default/banks/${encodeURIComponent(bankId)}/pages/nodes/${encodeURIComponent(nodeId)}`,
      { signal, allowEmpty: true },
    );
  }

  async refreshMentalModel(
    bankId: string,
    mentalModelId: string,
    mode?: "full" | null,
    signal?: AbortSignal,
  ): Promise<HindsightRefreshMentalModelResult> {
    const raw = await this.#requestJson<unknown>(
      "POST",
      `/v1/default/banks/${encodeURIComponent(bankId)}/mental-models/${encodeURIComponent(mentalModelId)}/refresh`,
      {
        body: mode ? { mode } : {},
        signal,
      },
    );
    if (!isRecord(raw)) {
      throw new SidecarError("hindsight_bad_response", "Hindsight 刷新页面返回格式无效。", 502);
    }
    return {
      operationId: readOptionalString(raw.operation_id) ?? "",
      status: readOptionalString(raw.status) ?? "queued",
    };
  }

  async searchPages(
    bankId: string,
    query: string,
    limit = 10,
    signal?: AbortSignal,
  ): Promise<readonly HindsightPageSearchHit[]> {
    const trimmed = query.trim();
    if (!trimmed) return [];
    const safeLimit = Math.max(1, Math.min(50, Math.round(limit)));
    const params = new URLSearchParams({
      q: trimmed,
      limit: String(safeLimit),
    });
    const raw = await this.#requestJson<unknown>(
      "GET",
      `/v1/default/banks/${encodeURIComponent(bankId)}/pages/search?${params.toString()}`,
      { signal, allow404: true },
    );
    if (!isRecord(raw) || !Array.isArray(raw.results)) return [];
    const hits: HindsightPageSearchHit[] = [];
    for (const entry of raw.results) {
      if (!isRecord(entry)) continue;
      const id = readOptionalString(entry.id);
      const name = readOptionalString(entry.name);
      if (!id || !name) continue;
      hits.push({
        id,
        name,
        mentalModelId: readOptionalString(entry.mental_model_id),
        sourceQuery: typeof entry.source_query === "string" ? entry.source_query : null,
        snippet: typeof entry.snippet === "string" ? entry.snippet : "",
        score: readNumber(entry.score, 0),
        updatedAt: readOptionalString(entry.updated_at),
      });
    }
    return hits;
  }

  async dryRunRefreshMentalModel(
    bankId: string,
    mentalModelId: string,
    signal?: AbortSignal,
  ): Promise<HindsightDryRunRefreshResult> {
    const raw = await this.#requestJson<unknown>(
      "POST",
      `/v1/default/banks/${encodeURIComponent(bankId)}/mental-models/${encodeURIComponent(mentalModelId)}/dry-run-refresh`,
      {
        timeoutMs: this.#reflectTimeoutMs,
        signal,
      },
    );
    if (!isRecord(raw)) {
      throw new SidecarError("hindsight_bad_response", "Hindsight 预演刷新返回格式无效。", 502);
    }
    let basedOnCount: number | null = null;
    if (isRecord(raw.based_on)) {
      let sum = 0;
      for (const value of Object.values(raw.based_on)) {
        if (Array.isArray(value)) sum += value.length;
      }
      basedOnCount = sum;
    } else if (isRecord(raw.facts) && isRecord(raw.facts.used)) {
      let sum = 0;
      for (const value of Object.values(raw.facts.used)) {
        sum += readNumber(value, 0);
      }
      basedOnCount = sum;
    }
    const documentTokens =
      typeof raw.document_tokens === "number" &&
      Number.isFinite(raw.document_tokens) &&
      raw.document_tokens >= 0
        ? Math.round(raw.document_tokens)
        : null;
    return {
      mentalModelId: readOptionalString(raw.mental_model_id) ?? mentalModelId,
      name: readOptionalString(raw.name) ?? mentalModelId,
      outcome: readOptionalString(raw.outcome) ?? "content_written",
      wouldPersist: raw.would_persist === true,
      currentContent: typeof raw.current_content === "string" ? raw.current_content : "",
      candidateContent: typeof raw.candidate_content === "string" ? raw.candidate_content : "",
      previewContent: typeof raw.preview_content === "string" ? raw.preview_content : "",
      diff: typeof raw.diff === "string" ? raw.diff : "",
      basedOnCount,
      documentTokens,
      warnings: readStringArray(raw.warnings),
    };
  }

  async ensureKnowledgeBank(
    bankId: string,
    signal?: AbortSignal,
  ): Promise<{ readonly bankId: string; readonly created: boolean }> {
    const trimmed = bankId.trim();
    if (!trimmed || trimmed.startsWith("_")) {
      throw new SidecarError("invalid_request", "知识库 ID 不能为空且不能以下划线开头。", 400);
    }
    const response = await this.#sendRequest("POST", "/v1/default/knowledge-banks", {
      body: JSON.stringify({ bank_id: trimmed }),
      contentType: "application/json",
      ...(signal ? { signal } : {}),
    });
    if (response.status === 409) {
      await response.text().catch(() => undefined);
      return { bankId: trimmed, created: false };
    }
    if (!response.ok) {
      await this.#throwHttpError(response);
    }
    await response.text().catch(() => undefined);
    return { bankId: trimmed, created: true };
  }

  async getKnowledgeBank(
    bankId: string,
    signal?: AbortSignal,
  ): Promise<HindsightKnowledgeBankInfo | null> {
    const raw = await this.#requestJson<unknown>(
      "GET",
      `/v1/default/knowledge-banks/${encodeURIComponent(bankId)}`,
      { signal, allow404: true },
    );
    if (!isRecord(raw)) return null;
    const documentsByMediaType: Record<string, number> = {};
    if (isRecord(raw.documents_by_media_type)) {
      for (const [key, value] of Object.entries(raw.documents_by_media_type)) {
        if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
          documentsByMediaType[key] = Math.round(value);
        }
      }
    }
    return {
      bankId: readOptionalString(raw.bank_id) ?? bankId,
      documentCount: Math.max(0, Math.round(readNumber(raw.document_count, 0))),
      passageCount: Math.max(0, Math.round(readNumber(raw.passage_count, 0))),
      readyCount: Math.max(0, Math.round(readNumber(raw.ready_count, 0))),
      pendingCount: Math.max(0, Math.round(readNumber(raw.pending_count, 0))),
      failedCount: Math.max(0, Math.round(readNumber(raw.failed_count, 0))),
      documentsByMediaType,
      lastDocumentAt: readOptionalString(raw.last_document_at),
    };
  }

  async listKnowledgeDocuments(
    bankId: string,
    signal?: AbortSignal,
  ): Promise<readonly HindsightKnowledgeDocument[]> {
    const documents: HindsightKnowledgeDocument[] = [];
    const seenIds = new Set<string>();
    let offset = 0;

    for (let page = 0; page < KB_DOCUMENT_MAX_PAGES; page += 1) {
      const qs = new URLSearchParams({
        limit: String(KB_DOCUMENT_PAGE_LIMIT),
        offset: String(offset),
      }).toString();
      const raw = await this.#requestJson<unknown>(
        "GET",
        `/v1/default/knowledge-banks/${encodeURIComponent(bankId)}/documents?${qs}`,
        { signal, allow404: true },
      );
      if (raw === null) break;
      const rawList = Array.isArray(raw)
        ? raw
        : isRecord(raw) && Array.isArray(raw.items)
          ? raw.items
          : isRecord(raw) && Array.isArray(raw.documents)
            ? raw.documents
            : [];
      let addedInPage = 0;
      for (const entry of rawList) {
        if (!isRecord(entry)) continue;
        const documentId = readOptionalString(entry.document_id);
        if (!documentId || seenIds.has(documentId)) continue;
        seenIds.add(documentId);
        addedInPage += 1;
        documents.push({
          documentId,
          filename: readOptionalString(entry.filename) ?? "",
          contentType: readOptionalString(entry.content_type),
          mediaType: readOptionalString(entry.media_type),
          sizeBytes: Math.max(0, Math.round(readNumber(entry.size_bytes, 0))),
          status: readOptionalString(entry.status) ?? "ready",
          error: readOptionalString(entry.error),
          passageCount: Math.max(0, Math.round(readNumber(entry.passage_count, 0))),
          tags: readStringArray(entry.tags),
          documentUrl: readOptionalString(entry.document_url),
        });
      }
      const total =
        isRecord(raw) && typeof raw.total === "number" && Number.isFinite(raw.total)
          ? Math.round(raw.total)
          : null;
      if (
        addedInPage === 0 ||
        rawList.length < KB_DOCUMENT_PAGE_LIMIT ||
        (total !== null && documents.length >= total)
      ) {
        break;
      }
      offset += rawList.length;
    }

    return documents;
  }

  async deleteKnowledgeDocument(
    bankId: string,
    documentId: string,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.#requestJson<unknown>(
      "DELETE",
      `/v1/default/knowledge-banks/${encodeURIComponent(bankId)}/documents/${encodeURIComponent(documentId)}`,
      { signal, allow404: true, allowEmpty: true },
    );
  }

  async ingestKnowledgeText(
    bankId: string,
    items: readonly HindsightKnowledgeTextItem[],
    options: { readonly async?: boolean; readonly signal?: AbortSignal } = {},
  ): Promise<HindsightKnowledgeIngestResult> {
    if (items.length === 0) {
      return { documentIds: [], operationIds: [], unchangedDocumentIds: [] };
    }
    const raw = await this.#requestJson<unknown>(
      "POST",
      `/v1/default/knowledge-banks/${encodeURIComponent(bankId)}/ingest`,
      {
        body: {
          items: items.map((item) => ({
            document_id: item.documentId,
            text: item.text,
            filename: item.filename,
            ...(item.tags && item.tags.length > 0 ? { tags: [...item.tags] } : {}),
          })),
          async: options.async === true,
        },
        timeoutMs: DEFAULT_KB_INGEST_TIMEOUT_MS,
        ...(options.signal ? { signal: options.signal } : {}),
      },
    );
    if (!isRecord(raw)) {
      throw new SidecarError("hindsight_bad_response", "Hindsight 文本入库返回格式无效。", 502);
    }
    return {
      documentIds: readStringArray(raw.document_ids),
      operationIds: readStringArray(raw.operation_ids),
      unchangedDocumentIds: readStringArray(raw.unchanged_document_ids),
    };
  }

  async ingestKnowledgeFiles(
    bankId: string,
    files: readonly HindsightKnowledgeFileUploadItem[],
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<HindsightKnowledgeIngestResult> {
    if (files.length === 0) {
      return { documentIds: [], operationIds: [], unchangedDocumentIds: [] };
    }
    const formData = new FormData();
    const requestFiles: Array<{ readonly document_id: string; readonly tags: readonly string[] }> =
      [];
    for (const file of files) {
      formData.append(
        "files",
        new Blob([new Uint8Array(file.bytes)], { type: file.contentType }),
        file.filename,
      );
      requestFiles.push({
        document_id: file.documentId,
        tags: file.tags ? [...file.tags] : [],
      });
    }
    formData.append("request", JSON.stringify({ files: requestFiles }));

    const response = await this.#sendRequest(
      "POST",
      `/v1/default/knowledge-banks/${encodeURIComponent(bankId)}/files/ingest`,
      {
        body: formData,
        timeoutMs: DEFAULT_KB_INGEST_TIMEOUT_MS,
        ...(options.signal ? { signal: options.signal } : {}),
      },
    );
    if (!response.ok) {
      await this.#throwHttpError(response);
    }
    const text = (await response.text()).trim();
    if (!text) {
      throw new SidecarError("hindsight_bad_response", "Hindsight 文件入库返回了空响应。", 502);
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      throw new SidecarError(
        "hindsight_bad_response",
        "Hindsight 文件入库返回了无法解析的 JSON。",
        502,
      );
    }
    if (!isRecord(raw)) {
      throw new SidecarError("hindsight_bad_response", "Hindsight 文件入库返回格式无效。", 502);
    }
    return {
      documentIds: readStringArray(raw.document_ids),
      operationIds: readStringArray(raw.operation_ids),
      unchangedDocumentIds: readStringArray(raw.unchanged_document_ids),
    };
  }

  async getKnowledgeOperation(
    bankId: string,
    operationId: string,
    signal?: AbortSignal,
  ): Promise<HindsightKnowledgeOperationStatus | null> {
    const raw = await this.#requestJson<unknown>(
      "GET",
      `/v1/default/knowledge-banks/${encodeURIComponent(bankId)}/operations/${encodeURIComponent(operationId)}`,
      { signal, allow404: true },
    );
    if (!isRecord(raw)) return null;
    return {
      operationId: readOptionalString(raw.operation_id) ?? operationId,
      status: readOptionalString(raw.status) ?? "pending",
      errorMessage: readOptionalString(raw.error_message) ?? readOptionalString(raw.error),
    };
  }

  async searchKnowledgeBank(
    bankId: string,
    input: HindsightKnowledgeSearchRequest,
    signal?: AbortSignal,
  ): Promise<readonly HindsightKnowledgeSearchResult[]> {
    const body: Record<string, unknown> = {
      query: input.query,
      budget: input.budget ?? "mid",
      max_tokens: input.maxTokens ?? 4096,
      enable_reranking: input.enableReranking ?? true,
    };
    if (input.tags && input.tags.length > 0) {
      body.tags = [...input.tags];
      body.tags_match = input.tagsMatch ?? "all_strict";
    }
    if (input.mediaTypes && input.mediaTypes.length > 0) {
      body.media_types = [...input.mediaTypes];
    }
    const raw = await this.#requestJson<unknown>(
      "POST",
      `/v1/default/knowledge-banks/${encodeURIComponent(bankId)}/search`,
      {
        body,
        timeoutMs: DEFAULT_KB_SEARCH_TIMEOUT_MS,
        ...(signal ? { signal } : {}),
      },
    );
    if (!isRecord(raw) || !Array.isArray(raw.results)) return [];
    const results: HindsightKnowledgeSearchResult[] = [];
    for (const entry of raw.results) {
      if (!isRecord(entry)) continue;
      const documentId = readOptionalString(entry.document_id);
      if (!documentId) continue;
      results.push({
        index: Math.max(0, Math.round(readNumber(entry.index, 0))),
        mediaType: readOptionalString(entry.media_type) ?? "text",
        text: typeof entry.text === "string" ? entry.text : "",
        page: readOptionalInt(entry.page, 1),
        startMs: readOptionalInt(entry.start_ms, 0),
        endMs: readOptionalInt(entry.end_ms, 0),
        score: typeof entry.score === "number" && Number.isFinite(entry.score) ? entry.score : null,
        passageUrl: readOptionalString(entry.passage_url),
        documentId,
        filename: readOptionalString(entry.filename),
        tags: readStringArray(entry.tags),
        documentUrl: readOptionalString(entry.document_url),
      });
    }
    return results;
  }

  async fetchKnowledgePassageMedia(
    bankId: string,
    documentId: string,
    passageIndex: number,
    signal?: AbortSignal,
  ): Promise<HindsightKnowledgePassageMedia> {
    const response = await this.#sendRequest(
      "GET",
      `/v1/default/knowledge-banks/${encodeURIComponent(bankId)}/documents/${encodeURIComponent(documentId)}/passages/${String(passageIndex)}/media`,
      {
        accept: "*/*",
        timeoutMs: DEFAULT_KB_MEDIA_TIMEOUT_MS,
        ...(signal ? { signal } : {}),
      },
    );
    if (!response.ok) {
      await this.#throwHttpError(response);
    }
    const contentType = response.headers.get("content-type")?.trim() || "application/octet-stream";
    const rawLength = response.headers.get("content-length")?.trim();
    const parsedLength = rawLength && /^\d+$/u.test(rawLength) ? Number(rawLength) : null;
    const bytes = Buffer.from(await response.arrayBuffer());
    return {
      contentType,
      contentLength: parsedLength ?? bytes.byteLength,
      bytes,
    };
  }
}
