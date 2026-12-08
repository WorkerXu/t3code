import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import { SidecarError } from "../errors.ts";
import type { Logger } from "../shared/logger.ts";
import { decodeJson, readBoundedBody, stableErrorCode } from "../shared/sanitize.ts";
import { isRecord } from "../util.ts";

export const SILICONFLOW_DEFAULT_BASE_URL = "https://api.siliconflow.cn/v1";
export const SILICONFLOW_DEFAULT_EMBEDDING_MODEL = "BAAI/bge-m3";
export const SILICONFLOW_DEFAULT_EMBEDDING_DIMS = 1024;
export const SILICONFLOW_DEFAULT_RERANK_MODEL = "BAAI/bge-reranker-v2-m3";
export const SILICONFLOW_MAX_EMBED_BATCH = 32;

export interface SiliconFlowResolvedConfig {
  readonly apiKey: string;
  readonly baseUrl: string;
  readonly embeddingModel: string;
  readonly embeddingDims: number;
  readonly rerankModel: string;
}

export interface SiliconFlowToolClientOptions {
  readonly hindsightEnvPath?: string | null;
  readonly homeDir?: string;
  readonly apiKey?: string | null;
  readonly baseUrl?: string | null;
  readonly embeddingModel?: string | null;
  readonly embeddingDims?: number;
  readonly rerankModel?: string | null;
  readonly fetchImpl?: typeof fetch;
  readonly logger?: Logger;
  readonly timeoutMs?: number;
}

export interface SiliconFlowRerankHit {
  readonly index: number;
  readonly score: number;
}

function isSafeBaseUrl(raw: string): string | null {
  const trimmed = raw.trim().replace(/\/+$/u, "");
  if (!trimmed) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol === "https:") {
    return url.toString().replace(/\/+$/u, "");
  }
  if (url.protocol === "http:") {
    const host = url.hostname.toLowerCase();
    if (host === "127.0.0.1" || host === "localhost" || host === "[::1]") {
      return url.toString().replace(/\/+$/u, "");
    }
  }
  return null;
}

function assertSiliconFlowModel(value: string | null | undefined, fallback: string): string {
  const raw = value?.trim() || fallback;
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/u.test(raw)) {
    throw new SidecarError("invalid_model", "The SiliconFlow model name is invalid.", 400);
  }
  return raw;
}

export function parseEnvFile(content: string): Readonly<Record<string, string>> {
  const result: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const stripped = line.startsWith("export ") ? line.slice("export ".length).trim() : line;
    const eqIndex = stripped.indexOf("=");
    if (eqIndex <= 0) continue;
    const key = stripped.slice(0, eqIndex).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(key)) continue;
    let value = stripped.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    result[key] = value;
  }
  return result;
}

function normalizeVector(rawValues: unknown, expectedDims?: number): readonly number[] {
  if (!Array.isArray(rawValues) || rawValues.length === 0) {
    throw new SidecarError("provider_failed", "SiliconFlow returned an empty embedding.", 502);
  }
  if (expectedDims !== undefined && rawValues.length !== expectedDims) {
    throw new SidecarError(
      "provider_failed",
      "SiliconFlow returned an embedding with unexpected dimensions.",
      502,
    );
  }
  const len = rawValues.length;
  const values = new Array<number>(len);
  let sumSq = 0;
  for (let i = 0; i < len; i += 1) {
    const num = rawValues[i];
    if (typeof num !== "number" || !Number.isFinite(num)) {
      throw new SidecarError(
        "provider_failed",
        "SiliconFlow returned non-finite embedding values.",
        502,
      );
    }
    values[i] = num;
    sumSq += num * num;
  }
  const norm = Math.sqrt(sumSq);
  if (!Number.isFinite(norm) || norm <= 1e-12) {
    throw new SidecarError("provider_failed", "SiliconFlow returned a zero-norm embedding.", 502);
  }
  for (let i = 0; i < len; i += 1) {
    values[i] = values[i]! / norm;
  }
  return values;
}

export function extractNormalizedSiliconFlowEmbeddings(
  response: unknown,
  expectedCount: number,
  expectedDims?: number,
): readonly (readonly number[])[] {
  if (
    !isRecord(response) ||
    !Array.isArray(response.data) ||
    response.data.length !== expectedCount
  ) {
    throw new SidecarError(
      "provider_failed",
      "SiliconFlow embedding response count did not match request.",
      502,
    );
  }
  const byIndex = new Array<readonly number[] | undefined>(expectedCount);
  for (let fallbackIndex = 0; fallbackIndex < response.data.length; fallbackIndex += 1) {
    const entry: unknown = response.data[fallbackIndex];
    if (!isRecord(entry)) {
      throw new SidecarError("provider_failed", "SiliconFlow embedding entry is malformed.", 502);
    }
    const idx =
      typeof entry.index === "number" && Number.isInteger(entry.index)
        ? entry.index
        : fallbackIndex;
    if (idx < 0 || idx >= expectedCount || byIndex[idx] !== undefined) {
      throw new SidecarError("provider_failed", "SiliconFlow embedding index is invalid.", 502);
    }
    byIndex[idx] = normalizeVector(entry.embedding, expectedDims);
  }
  return byIndex.map((vec) => {
    if (!vec) {
      throw new SidecarError("provider_failed", "SiliconFlow embedding entry is missing.", 502);
    }
    return vec;
  });
}

export function extractSiliconFlowRerankHits(
  response: unknown,
  documentCount: number,
): readonly SiliconFlowRerankHit[] {
  if (!isRecord(response) || !Array.isArray(response.results)) {
    throw new SidecarError("provider_failed", "SiliconFlow rerank response is malformed.", 502);
  }
  const bestByIndex = new Map<number, number>();
  for (const entry of response.results) {
    if (!isRecord(entry)) continue;
    const idx = entry.index;
    const rawScore = entry.relevance_score;
    if (
      typeof idx !== "number" ||
      !Number.isInteger(idx) ||
      idx < 0 ||
      idx >= documentCount ||
      typeof rawScore !== "number" ||
      !Number.isFinite(rawScore)
    ) {
      continue;
    }
    const clamped = Math.max(0, Math.min(1, rawScore));
    const prev = bestByIndex.get(idx);
    if (prev === undefined || clamped > prev) {
      bestByIndex.set(idx, clamped);
    }
  }
  return [...bestByIndex.entries()]
    .map(([index, score]) => ({ index, score }))
    .sort((a, b) => b.score - a.score || a.index - b.index);
}

/**
 * Read-only SiliconFlow client for Workbench tool search (`BAAI/bge-m3` embeddings and
 * `BAAI/bge-reranker-v2-m3` cross-encoder reranking). Reuses Hindsight's local
 * `hindsight.env` SiliconFlow configuration unless explicit env overrides are supplied.
 */
export class SiliconFlowToolClient {
  readonly #envPath: string | null;
  readonly #overrideApiKey: string | null;
  readonly #overrideBaseUrl: string | null;
  readonly #overrideEmbeddingModel: string | null;
  readonly #overrideEmbeddingDims: number;
  readonly #overrideRerankModel: string | null;
  readonly #fetchImpl: typeof fetch;
  readonly #logger: Logger | undefined;
  readonly #timeoutMs: number;

  #cachedEnvMtimeMs = -1;
  #cachedEnvValues: Readonly<Record<string, string>> = {};

  constructor(options: SiliconFlowToolClientOptions = {}) {
    this.#envPath =
      options.hindsightEnvPath === null
        ? null
        : options.hindsightEnvPath?.trim() ||
          (options.homeDir
            ? path.join(options.homeDir, ".config", "hindsight", "hindsight.env")
            : null);
    this.#overrideApiKey = options.apiKey?.trim() || null;
    this.#overrideBaseUrl = options.baseUrl?.trim() || null;
    this.#overrideEmbeddingModel = options.embeddingModel?.trim() || null;
    this.#overrideEmbeddingDims = options.embeddingDims ?? SILICONFLOW_DEFAULT_EMBEDDING_DIMS;
    this.#overrideRerankModel = options.rerankModel?.trim() || null;
    this.#fetchImpl = options.fetchImpl ?? fetch;
    this.#logger = options.logger;
    this.#timeoutMs = options.timeoutMs ?? 8_000;

    if (this.#overrideApiKey) {
      this.#logger?.registerSecret(this.#overrideApiKey);
    }
  }

  #readEnvFileCached(): Readonly<Record<string, string>> {
    if (!this.#envPath) return {};
    try {
      if (!existsSync(this.#envPath)) {
        this.#cachedEnvMtimeMs = -1;
        this.#cachedEnvValues = {};
        return {};
      }
      const stat = statSync(this.#envPath);
      if (!stat.isFile()) return {};
      if (stat.mtimeMs === this.#cachedEnvMtimeMs) {
        return this.#cachedEnvValues;
      }
      const parsed = parseEnvFile(readFileSync(this.#envPath, "utf8"));
      this.#cachedEnvMtimeMs = stat.mtimeMs;
      this.#cachedEnvValues = parsed;
      return parsed;
    } catch {
      return {};
    }
  }

  resolveConfig(): SiliconFlowResolvedConfig | null {
    const envValues = this.#readEnvFileCached();
    const apiKey =
      this.#overrideApiKey ||
      envValues.SILICONFLOW_API_KEY?.trim() ||
      envValues.HINDSIGHT_API_RERANKER_SILICONFLOW_API_KEY?.trim() ||
      "";
    if (!apiKey) return null;

    const rawBaseUrl =
      this.#overrideBaseUrl ||
      envValues.SILICONFLOW_BASE_URL?.trim() ||
      envValues.HINDSIGHT_API_RERANKER_SILICONFLOW_BASE_URL?.trim() ||
      SILICONFLOW_DEFAULT_BASE_URL;
    const baseUrl = isSafeBaseUrl(rawBaseUrl);
    if (!baseUrl) return null;

    this.#logger?.registerSecret(apiKey);
    const embeddingModel = assertSiliconFlowModel(
      this.#overrideEmbeddingModel || envValues.SILICONFLOW_EMBEDDING_MODEL,
      SILICONFLOW_DEFAULT_EMBEDDING_MODEL,
    );
    const rerankModel = assertSiliconFlowModel(
      this.#overrideRerankModel ||
        envValues.SILICONFLOW_RERANK_MODEL ||
        envValues.HINDSIGHT_API_RERANKER_SILICONFLOW_MODEL,
      SILICONFLOW_DEFAULT_RERANK_MODEL,
    );
    return {
      apiKey,
      baseUrl,
      embeddingModel,
      embeddingDims: this.#overrideEmbeddingDims,
      rerankModel,
    };
  }

  isConfigured(): boolean {
    return this.resolveConfig() !== null;
  }

  getEmbeddingSpec(): { readonly model: string; readonly dims: number } {
    const resolved = this.resolveConfig();
    return {
      model:
        resolved?.embeddingModel ??
        this.#overrideEmbeddingModel ??
        SILICONFLOW_DEFAULT_EMBEDDING_MODEL,
      dims: resolved?.embeddingDims ?? this.#overrideEmbeddingDims,
    };
  }

  getRerankModel(): string {
    const resolved = this.resolveConfig();
    return resolved?.rerankModel ?? this.#overrideRerankModel ?? SILICONFLOW_DEFAULT_RERANK_MODEL;
  }

  async embedContent(input: {
    readonly text: string;
    readonly model?: string;
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
  }): Promise<readonly number[]> {
    const trimmed = input.text.trim();
    if (!trimmed || trimmed.length > 32 * 1024) {
      throw new SidecarError("invalid_params", "The SiliconFlow embedding input is invalid.", 400);
    }
    const vectors = await this.batchEmbedContents({
      items: [{ text: trimmed }],
      ...(input.model ? { model: input.model } : {}),
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
    });
    return vectors[0]!;
  }

  async batchEmbedContents(input: {
    readonly items: readonly { readonly text: string }[];
    readonly model?: string;
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
  }): Promise<readonly (readonly number[])[]> {
    const config = this.resolveConfig();
    if (!config) {
      throw new SidecarError("missing_key", "SiliconFlow API key is not configured.", 400);
    }
    if (
      !Array.isArray(input.items) ||
      input.items.length === 0 ||
      input.items.length > SILICONFLOW_MAX_EMBED_BATCH
    ) {
      throw new SidecarError(
        "invalid_params",
        "The SiliconFlow batch embedding items are invalid.",
        400,
      );
    }
    const texts = input.items.map((item) => {
      const text = item.text.trim();
      if (!text || text.length > 32 * 1024) {
        throw new SidecarError("invalid_params", "A SiliconFlow embedding item is invalid.", 400);
      }
      return text;
    });
    const model = assertSiliconFlowModel(input.model, config.embeddingModel);
    const raw = await this.#post(
      config,
      "/embeddings",
      {
        model,
        input: texts,
        encoding_format: "float",
      },
      input.timeoutMs ?? this.#timeoutMs,
      input.signal,
      4 * 1024 * 1024,
    );
    return extractNormalizedSiliconFlowEmbeddings(raw, texts.length, config.embeddingDims);
  }

  async rerank(input: {
    readonly query: string;
    readonly documents: readonly string[];
    readonly model?: string;
    readonly topN?: number;
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
  }): Promise<readonly SiliconFlowRerankHit[]> {
    const config = this.resolveConfig();
    if (!config) {
      throw new SidecarError("missing_key", "SiliconFlow API key is not configured.", 400);
    }
    const query = input.query.trim();
    if (!query || input.documents.length === 0) {
      return [];
    }
    const model = assertSiliconFlowModel(input.model, config.rerankModel);
    const body: Record<string, unknown> = {
      model,
      query,
      documents: input.documents,
      return_documents: false,
    };
    if (input.topN !== undefined && input.topN > 0) {
      body.top_n = Math.min(input.topN, input.documents.length);
    }
    const raw = await this.#post(
      config,
      "/rerank",
      body,
      input.timeoutMs ?? 4_500,
      input.signal,
      512 * 1024,
    );
    return extractSiliconFlowRerankHits(raw, input.documents.length);
  }

  async #post(
    config: SiliconFlowResolvedConfig,
    endpoint: string,
    body: unknown,
    timeoutMs: number,
    signal?: AbortSignal,
    maxResponseBytes = 1024 * 1024,
  ): Promise<unknown> {
    const started = Date.now();
    const deadline = AbortSignal.timeout(timeoutMs);
    const requestSignal = signal ? AbortSignal.any([deadline, signal]) : deadline;
    const url = `${config.baseUrl}${endpoint}`;
    let response: Response;
    try {
      response = await this.#fetchImpl(url, {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/json",
          authorization: `Bearer ${config.apiKey}`,
        },
        body: JSON.stringify(body),
        redirect: "manual",
        signal: requestSignal,
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new SidecarError(stableErrorCode(error), "The SiliconFlow request failed.", 502);
    }

    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => undefined);
      throw new SidecarError("redirect_rejected", "SiliconFlow returned an unsafe redirect.", 502);
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      if (response.status === 400) {
        throw new SidecarError(
          "invalid_params",
          "SiliconFlow rejected the request parameters.",
          400,
        );
      }
      if (response.status === 401 || response.status === 403) {
        throw new SidecarError("unauthorized", "SiliconFlow rejected the API key.", 502);
      }
      if (response.status === 402) {
        throw new SidecarError("quota_exhausted", "SiliconFlow quota is exhausted.", 502);
      }
      if (response.status === 429) {
        throw new SidecarError("rate_limited", "SiliconFlow rate limit reached.", 502);
      }
      throw new SidecarError(
        "provider_failed",
        `SiliconFlow returned HTTP ${String(response.status)}.`,
        502,
      );
    }

    const bytes = await readBoundedBody(response, maxResponseBytes).catch((error: unknown) => {
      if (!signal || !requestSignal.aborted) throw error;
      throw new SidecarError(
        stableErrorCode(requestSignal.reason),
        "The SiliconFlow request failed.",
        502,
      );
    });
    const value = decodeJson(bytes);
    await this.#logger?.info("siliconflow_request", {
      endpoint,
      status: response.status,
      durationMs: Date.now() - started,
    });
    return value;
  }
}
