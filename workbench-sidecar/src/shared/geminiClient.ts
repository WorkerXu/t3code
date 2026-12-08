import { SidecarError, type SidecarErrorStatus } from "../errors.ts";
import { isRecord } from "../util.ts";
import type { Logger } from "./logger.ts";
import { assertModelName, decodeJson, readBoundedBody, stableErrorCode } from "./sanitize.ts";

export const GEMINI_DEFAULT_ORIGIN = "https://generativelanguage.googleapis.com";
export const GEMINI_DECISION_MODEL = "gemini-decision-1";
export const GEMINI_EMBEDDING_DEFAULT_MODEL = "gemini-embedding-001";
export const GEMINI_EMBEDDING_DEFAULT_DIMS = 768;

const MAX_ERROR_BODY_BYTES = 64 * 1024;
const MIN_RETRY_AFTER_MS = 1_000;
const MAX_RETRY_AFTER_MS = 25 * 60 * 60_000;

export type GeminiQuotaScope = "day" | "minute";

export class GeminiRequestError extends SidecarError {
  readonly retryAfterMs: number | null;
  readonly quotaScope: GeminiQuotaScope | null;

  constructor(
    code: string,
    message: string,
    status: SidecarErrorStatus = 502,
    options?: {
      readonly retryAfterMs?: number | null;
      readonly quotaScope?: GeminiQuotaScope | null;
      readonly details?: Readonly<Record<string, unknown>>;
    },
  ) {
    super(code, message, status, options?.details);
    this.name = "GeminiRequestError";
    this.retryAfterMs = options?.retryAfterMs ?? null;
    this.quotaScope = options?.quotaScope ?? null;
  }
}

export interface GeminiErrorMetadata {
  readonly retryAfterMs: number | null;
  readonly quotaScope: GeminiQuotaScope | null;
}

export function readGeminiErrorMetadata(error: unknown): GeminiErrorMetadata {
  if (error instanceof GeminiRequestError) {
    return {
      retryAfterMs: error.retryAfterMs,
      quotaScope: error.quotaScope,
    };
  }
  if (isRecord(error)) {
    const rawRetry = error.retryAfterMs;
    const retryAfterMs =
      typeof rawRetry === "number" && Number.isFinite(rawRetry) && rawRetry > 0 ? rawRetry : null;
    const rawScope = error.quotaScope;
    const quotaScope: GeminiQuotaScope | null =
      rawScope === "day" || rawScope === "minute" ? rawScope : null;
    return { retryAfterMs, quotaScope };
  }
  return { retryAfterMs: null, quotaScope: null };
}

export type GeminiEmbeddingTaskType = "RETRIEVAL_DOCUMENT" | "RETRIEVAL_QUERY";

export interface GeminiEmbedInput {
  readonly model?: string;
  readonly text: string;
  readonly taskType?: GeminiEmbeddingTaskType;
  readonly outputDimensionality?: number;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly apiKey?: string;
}

export interface GeminiBatchEmbedItem {
  readonly text: string;
  readonly taskType?: GeminiEmbeddingTaskType;
  readonly outputDimensionality?: number;
}

export interface GeminiBatchEmbedInput {
  readonly model?: string;
  readonly items: readonly GeminiBatchEmbedItem[];
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly apiKey?: string;
}

export interface ModelTestResult {
  readonly ok: boolean;
  readonly latencyMs: number;
  readonly errorCode: string | null;
  readonly retryAfterMs?: number | null;
  readonly quotaScope?: GeminiQuotaScope | null;
}

export interface GeminiDecisionRequest {
  readonly model?: string;
  readonly input: string;
  readonly questions: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly apiKey?: string;
  readonly signal?: AbortSignal;
}

export interface GeminiGenerateInput {
  readonly model: string;
  readonly prompt: string;
  readonly systemInstruction?: string;
  readonly responseSchema?: Readonly<Record<string, unknown>>;
  readonly temperature?: number;
  readonly maxOutputTokens?: number;
  readonly stopSequences?: readonly string[];
  readonly thinkingLevel?: "minimal" | "low";
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly apiKey?: string;
}

export interface GeminiClientOptions {
  readonly getApiKey: () => Promise<string | null>;
  readonly getTestOrigin?: () => Promise<string | null>;
  readonly fetchImpl?: typeof fetch;
  readonly logger?: Logger;
  readonly timeoutMs?: number;
  readonly now?: () => number;
}

export class GeminiClient {
  readonly #options: GeminiClientOptions;
  readonly #now: () => number;

  constructor(options: GeminiClientOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
  }

  async test(timeoutMs?: number, model?: string, apiKey?: string): Promise<ModelTestResult> {
    const started = this.#now();
    try {
      const key = await this.#requireKey(apiKey);
      const targetModel = assertModelName(model, "gemini-2.5-flash-lite");
      await this.generateContent({
        model: targetModel,
        prompt: "Reply OK.",
        temperature: 0,
        maxOutputTokens: 8,
        timeoutMs: timeoutMs ?? this.#options.timeoutMs ?? 20_000,
        apiKey: key,
      });
      return {
        ok: true,
        latencyMs: Math.max(0, this.#now() - started),
        errorCode: null,
        retryAfterMs: null,
        quotaScope: null,
      };
    } catch (error) {
      const code = mapGeminiError(error);
      const { retryAfterMs, quotaScope } = readGeminiErrorMetadata(error);
      const latencyMs = Math.max(0, this.#now() - started);
      await this.#options.logger?.warn("gemini_test_failed", {
        errorCode: code,
        durationMs: latencyMs,
        retryAfterMs,
        quotaScope,
      });
      return {
        ok: false,
        latencyMs,
        errorCode: code,
        retryAfterMs,
        quotaScope,
      };
    }
  }

  async decisions(request: GeminiDecisionRequest, timeoutMs?: number): Promise<unknown> {
    const key = await this.#requireKey(request.apiKey);
    if (!request.input || typeof request.input !== "string" || request.input.length > 256 * 1024) {
      throw new SidecarError("invalid_params", "The Gemini input is invalid.", 400);
    }
    if (!isRecord(request.questions) || Object.keys(request.questions).length > 128) {
      throw new SidecarError("invalid_params", "The Gemini questions are invalid.", 400);
    }
    const model = assertModelName(request.model, GEMINI_DECISION_MODEL);
    return this.#post(
      "/v1beta/decisions",
      { model, input: request.input, questions: request.questions },
      key,
      timeoutMs ?? this.#options.timeoutMs ?? 20_000,
      request.signal,
    );
  }

  async generateContent(input: GeminiGenerateInput): Promise<unknown> {
    const key = await this.#requireKey(input.apiKey);
    const model = assertModelName(input.model, input.model);
    if (!input.prompt || input.prompt.length > 256 * 1024) {
      throw new SidecarError("invalid_params", "The Gemini prompt is invalid.", 400);
    }
    const body: Record<string, unknown> = {
      contents: [{ role: "user", parts: [{ text: input.prompt }] }],
      generationConfig: {
        ...(input.responseSchema
          ? {
              responseMimeType: "application/json",
              responseSchema: input.responseSchema,
            }
          : {}),
        ...(input.temperature === undefined ? {} : { temperature: input.temperature }),
        ...(input.maxOutputTokens === undefined ? {} : { maxOutputTokens: input.maxOutputTokens }),
        ...(input.stopSequences && input.stopSequences.length > 0
          ? { stopSequences: input.stopSequences }
          : {}),
        ...(input.thinkingLevel === undefined
          ? {}
          : { thinkingConfig: { thinkingLevel: input.thinkingLevel } }),
      },
    };
    if (input.systemInstruction) {
      body.systemInstruction = { parts: [{ text: input.systemInstruction }] };
    }
    return this.#post(
      `/v1beta/models/${encodeURIComponent(model)}:generateContent`,
      body,
      key,
      input.timeoutMs ?? this.#options.timeoutMs ?? 20_000,
      input.signal,
    );
  }

  async embedContent(input: GeminiEmbedInput): Promise<readonly number[]> {
    const key = await this.#requireKey(input.apiKey);
    const model = assertModelName(input.model, GEMINI_EMBEDDING_DEFAULT_MODEL);
    const text = input.text.trim();
    if (!text || text.length > 32 * 1024) {
      throw new SidecarError("invalid_params", "The Gemini embedding input is invalid.", 400);
    }
    const outputDimensionality = input.outputDimensionality ?? GEMINI_EMBEDDING_DEFAULT_DIMS;
    const body: Record<string, unknown> = {
      model: `models/${model}`,
      content: { parts: [{ text }] },
      outputDimensionality,
      ...(input.taskType ? { taskType: input.taskType } : {}),
    };
    const raw = await this.#post(
      `/v1beta/models/${encodeURIComponent(model)}:embedContent`,
      body,
      key,
      input.timeoutMs ?? this.#options.timeoutMs ?? 15_000,
      input.signal,
    );
    return extractNormalizedEmbedding(raw, outputDimensionality);
  }

  async batchEmbedContents(input: GeminiBatchEmbedInput): Promise<readonly (readonly number[])[]> {
    const key = await this.#requireKey(input.apiKey);
    const model = assertModelName(input.model, GEMINI_EMBEDDING_DEFAULT_MODEL);
    if (!Array.isArray(input.items) || input.items.length === 0 || input.items.length > 64) {
      throw new SidecarError(
        "invalid_params",
        "The Gemini batch embedding items are invalid.",
        400,
      );
    }
    const requests = input.items.map((item) => {
      const text = item.text.trim();
      if (!text || text.length > 32 * 1024) {
        throw new SidecarError("invalid_params", "A Gemini embedding item is invalid.", 400);
      }
      const outputDimensionality = item.outputDimensionality ?? GEMINI_EMBEDDING_DEFAULT_DIMS;
      return {
        model: `models/${model}`,
        content: { parts: [{ text }] },
        outputDimensionality,
        ...(item.taskType ? { taskType: item.taskType } : {}),
      };
    });
    const raw = await this.#post(
      `/v1beta/models/${encodeURIComponent(model)}:batchEmbedContents`,
      { requests },
      key,
      input.timeoutMs ?? this.#options.timeoutMs ?? 20_000,
      input.signal,
      2 * 1024 * 1024,
    );
    return extractNormalizedBatchEmbeddings(
      raw,
      requests.map((req) => req.outputDimensionality),
    );
  }

  async #requireKey(override?: string): Promise<string> {
    const key = override ?? (await this.#options.getApiKey());
    if (!key) throw new SidecarError("missing_key", "Save a Gemini API key first.", 400);
    this.#options.logger?.registerSecret(key);
    return key;
  }

  async #post(
    route: string,
    body: unknown,
    key: string,
    timeoutMs: number,
    signal?: AbortSignal,
    maxResponseBytes = 1024 * 1024,
  ): Promise<unknown> {
    const origin = (await this.#options.getTestOrigin?.()) ?? GEMINI_DEFAULT_ORIGIN;
    const fetchImpl = this.#options.fetchImpl ?? fetch;
    const started = this.#now();
    const deadline = AbortSignal.timeout(timeoutMs);
    const requestSignal = signal ? AbortSignal.any([deadline, signal]) : deadline;
    let response: Response;
    try {
      response = await fetchImpl(new URL(route, `${origin}/`), {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/json",
          "x-goog-api-key": key,
        },
        body: JSON.stringify(body),
        redirect: "manual",
        signal: requestSignal,
      });
    } catch (error) {
      throw new SidecarError(stableErrorCode(error), "The Gemini request failed.", 502);
    }
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => undefined);
      throw new SidecarError("redirect_rejected", "Gemini returned an unsafe redirect.", 502);
    }
    if (!response.ok) {
      if (response.status === 429 || response.status === 402 || response.status === 503) {
        const errorPayload = await readErrorPayload(response);
        const parsed = parseGeminiErrorDetails(
          errorPayload,
          response.headers.get("retry-after"),
          this.#now(),
        );
        if (response.status === 402) {
          throw new GeminiRequestError("quota_exhausted", "Gemini quota is exhausted.", 502, {
            retryAfterMs: parsed.retryAfterMs,
            quotaScope: parsed.quotaScope === "day" ? "day" : null,
          });
        }
        if (response.status === 429) {
          if (parsed.isQuotaExhausted) {
            throw new GeminiRequestError("quota_exhausted", "Gemini quota is exhausted.", 502, {
              retryAfterMs: parsed.retryAfterMs,
              quotaScope: parsed.quotaScope,
            });
          }
          throw new GeminiRequestError("rate_limited", "Gemini rate limit reached.", 502, {
            retryAfterMs: parsed.retryAfterMs,
            quotaScope: parsed.quotaScope,
          });
        }
        throw new GeminiRequestError("provider_failed", "Gemini returned HTTP 503.", 502, {
          retryAfterMs: parsed.retryAfterMs,
          quotaScope: null,
        });
      }
      await response.body?.cancel().catch(() => undefined);
      if (response.status === 400) {
        throw new SidecarError("invalid_params", "Gemini rejected the request parameters.", 400);
      }
      if (response.status === 401 || response.status === 403) {
        throw new SidecarError("unauthorized", "Gemini rejected the API key.", 502);
      }
      throw new SidecarError(
        "provider_failed",
        `Gemini returned HTTP ${String(response.status)}.`,
        502,
      );
    }
    const bytes = await readBoundedBody(response, maxResponseBytes).catch((error: unknown) => {
      if (!signal || !requestSignal.aborted) throw error;
      throw new SidecarError(
        stableErrorCode(requestSignal.reason),
        "The Gemini request failed.",
        502,
      );
    });
    const value = decodeJson(bytes);
    await this.#options.logger?.info("gemini_request", {
      route: route.replace(/\/models\/[^/:]+/u, "/models/[model]"),
      status: response.status,
      durationMs: Math.max(0, this.#now() - started),
    });
    return value;
  }
}

export function extractGeminiRawText(response: unknown): string | null {
  if (!isRecord(response) || !Array.isArray(response.candidates)) return null;
  const first = response.candidates[0];
  if (!isRecord(first) || !isRecord(first.content) || !Array.isArray(first.content.parts)) {
    return null;
  }
  const chunks: string[] = [];
  for (const part of first.content.parts) {
    if (isRecord(part) && typeof part.text === "string") {
      chunks.push(part.text);
    }
  }
  const combined = chunks.join("");
  return combined.length > 0 ? combined : null;
}

export function extractGeminiText(response: unknown): string | null {
  const raw = extractGeminiRawText(response);
  if (raw === null) return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeValidatedVector(
  rawValues: unknown,
  expectedDimension: number,
): readonly number[] {
  if (!Array.isArray(rawValues) || rawValues.length !== expectedDimension) {
    throw new SidecarError(
      "provider_failed",
      "Gemini returned an embedding with unexpected dimensions.",
      502,
    );
  }
  let sumSq = 0;
  const values = new Array<number>(expectedDimension);
  for (let i = 0; i < expectedDimension; i += 1) {
    const num = rawValues[i];
    if (typeof num !== "number" || !Number.isFinite(num)) {
      throw new SidecarError(
        "provider_failed",
        "Gemini returned non-finite embedding values.",
        502,
      );
    }
    values[i] = num;
    sumSq += num * num;
  }
  const norm = Math.sqrt(sumSq);
  if (!Number.isFinite(norm) || norm <= 1e-12) {
    throw new SidecarError("provider_failed", "Gemini returned a zero-norm embedding.", 502);
  }
  for (let i = 0; i < expectedDimension; i += 1) {
    values[i] = values[i]! / norm;
  }
  return values;
}

export function extractNormalizedEmbedding(
  response: unknown,
  expectedDimension = GEMINI_EMBEDDING_DEFAULT_DIMS,
): readonly number[] {
  if (!isRecord(response) || !isRecord(response.embedding)) {
    throw new SidecarError("provider_failed", "Gemini embedding response is malformed.", 502);
  }
  return normalizeValidatedVector(response.embedding.values, expectedDimension);
}

export function extractNormalizedBatchEmbeddings(
  response: unknown,
  expectedDimensions: readonly number[],
): readonly (readonly number[])[] {
  if (
    !isRecord(response) ||
    !Array.isArray(response.embeddings) ||
    response.embeddings.length !== expectedDimensions.length
  ) {
    throw new SidecarError(
      "provider_failed",
      "Gemini batch embedding response count did not match request.",
      502,
    );
  }
  return response.embeddings.map((entry, index) => {
    if (!isRecord(entry)) {
      throw new SidecarError("provider_failed", "Gemini batch embedding entry is malformed.", 502);
    }
    return normalizeValidatedVector(entry.values, expectedDimensions[index]!);
  });
}

function mapGeminiError(error: unknown): string {
  if (error instanceof SidecarError) {
    return error.code;
  }
  return "network";
}

const DAILY_QUOTA_PATTERN = /PerDay|per\s+day|daily/iu;
const MINUTE_QUOTA_PATTERN = /PerMinute|per\s+minute/iu;
const ZERO_LIMIT_PATTERN = /\blimit:\s*0\b/iu;

interface ParsedGeminiErrorDetails {
  readonly retryAfterMs: number | null;
  readonly quotaScope: GeminiQuotaScope | null;
  readonly isQuotaExhausted: boolean;
}

async function readErrorPayload(response: Response): Promise<unknown> {
  const bytes = await readBoundedBody(response, MAX_ERROR_BODY_BYTES).catch(() => null);
  if (!bytes || bytes.byteLength === 0) return null;
  try {
    return decodeJson(bytes);
  } catch {
    return null;
  }
}

function clampRetryAfterMs(rawMs: number): number | null {
  if (!Number.isFinite(rawMs) || rawMs <= 0) return null;
  const roundedUpMs = Math.ceil(rawMs / 1_000) * 1_000;
  return Math.min(MAX_RETRY_AFTER_MS, Math.max(MIN_RETRY_AFTER_MS, roundedUpMs));
}

function parseDurationStringMs(raw: string): number | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 64) return null;
  const msOnly = /^(\d+(?:\.\d+)?)ms$/iu.exec(trimmed);
  if (msOnly?.[1]) {
    return clampRetryAfterMs(Number(msOnly[1]));
  }
  const match = /^(?:(\d+(?:\.\d+)?)h)?(?:(\d+(?:\.\d+)?)m)?(?:(\d+(?:\.\d+)?)s)?$/iu.exec(trimmed);
  if (!match || (match[1] === undefined && match[2] === undefined && match[3] === undefined)) {
    return null;
  }
  const hours = match[1] ? Number(match[1]) : 0;
  const minutes = match[2] ? Number(match[2]) : 0;
  const seconds = match[3] ? Number(match[3]) : 0;
  return clampRetryAfterMs((hours * 3_600 + minutes * 60 + seconds) * 1_000);
}

function parseRetryDelayValue(raw: unknown): number | null {
  if (typeof raw === "string") {
    return parseDurationStringMs(raw);
  }
  if (isRecord(raw)) {
    const seconds =
      typeof raw.seconds === "number"
        ? raw.seconds
        : typeof raw.seconds === "string" && /^\d+$/u.test(raw.seconds.trim())
          ? Number(raw.seconds.trim())
          : 0;
    const nanos = typeof raw.nanos === "number" && Number.isFinite(raw.nanos) ? raw.nanos : 0;
    return clampRetryAfterMs(seconds * 1_000 + nanos / 1_000_000);
  }
  return null;
}

function parseRetryDelayFromMessage(message: string): number | null {
  const match = /Please retry in\s+((?:\d+h)?(?:\d+m)?\d+(?:\.\d+)?(?:ms|s))(?![a-z])/iu.exec(
    message,
  );
  if (!match?.[1]) return null;
  return parseDurationStringMs(match[1]);
}

function parseRetryAfterHeader(header: string | null, nowMs: number): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (trimmed.length === 0) return null;
  if (/^\d+(?:\.\d+)?$/u.test(trimmed)) {
    return clampRetryAfterMs(Number(trimmed) * 1_000);
  }
  const parsedDate = Date.parse(trimmed);
  if (!Number.isFinite(parsedDate)) return null;
  return clampRetryAfterMs(parsedDate - nowMs);
}

function parseGeminiErrorDetails(
  payload: unknown,
  retryAfterHeader: string | null,
  nowMs: number,
): ParsedGeminiErrorDetails {
  const errorBody = isRecord(payload) && isRecord(payload.error) ? payload.error : null;
  const message = errorBody && typeof errorBody.message === "string" ? errorBody.message : "";
  const details = errorBody && Array.isArray(errorBody.details) ? errorBody.details : [];

  let retryAfterMs: number | null = null;
  let hasDaily = false;
  let hasZeroQuota = false;
  let hasMinute = false;

  for (const detail of details) {
    if (!isRecord(detail) || typeof detail["@type"] !== "string") continue;
    const detailType = detail["@type"];
    if (detailType.endsWith("/google.rpc.RetryInfo") && retryAfterMs === null) {
      retryAfterMs = parseRetryDelayValue(detail.retryDelay);
      continue;
    }
    if (detailType.endsWith("/google.rpc.QuotaFailure") && Array.isArray(detail.violations)) {
      for (const violation of detail.violations) {
        if (!isRecord(violation)) continue;
        const fields = [violation.quotaId, violation.quotaMetric, violation.description];
        for (const field of fields) {
          if (typeof field !== "string") continue;
          if (DAILY_QUOTA_PATTERN.test(field)) hasDaily = true;
          if (MINUTE_QUOTA_PATTERN.test(field)) hasMinute = true;
        }
        if (
          violation.quotaValue === 0 ||
          (typeof violation.quotaValue === "string" && violation.quotaValue.trim() === "0") ||
          (typeof violation.description === "string" &&
            ZERO_LIMIT_PATTERN.test(violation.description))
        ) {
          hasZeroQuota = true;
        }
      }
    }
  }

  if (message.length > 0) {
    if (DAILY_QUOTA_PATTERN.test(message)) hasDaily = true;
    if (MINUTE_QUOTA_PATTERN.test(message)) hasMinute = true;
    if (ZERO_LIMIT_PATTERN.test(message)) hasZeroQuota = true;
    if (retryAfterMs === null) {
      retryAfterMs = parseRetryDelayFromMessage(message);
    }
  }

  if (retryAfterMs === null) {
    retryAfterMs = parseRetryAfterHeader(retryAfterHeader, nowMs);
  }

  const isQuotaExhausted = hasDaily || hasZeroQuota;
  const quotaScope: GeminiQuotaScope | null = hasDaily
    ? "day"
    : !hasZeroQuota && hasMinute
      ? "minute"
      : null;

  return { retryAfterMs, quotaScope, isQuotaExhausted };
}
