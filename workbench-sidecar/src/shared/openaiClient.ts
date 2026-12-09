import { SidecarError, type SidecarErrorStatus } from "../errors.ts";
import { isRecord } from "../util.ts";
import {
  GEMINI_EMBEDDING_DEFAULT_DIMS,
  type GeminiQuotaScope,
  type ModelTestResult,
} from "./geminiClient.ts";
import type { Logger } from "./logger.ts";
import { assertOpenAIModelName, decodeJson, readBoundedBody, stableErrorCode } from "./sanitize.ts";
import {
  DEFAULT_OPENAI_BASE_URL,
  DEFAULT_OPENAI_MODEL,
  normalizeOpenAIBaseUrl,
} from "./settingsStore.ts";

export const OPENAI_DEFAULT_BASE_URL = DEFAULT_OPENAI_BASE_URL;
export const OPENAI_DEFAULT_MODEL = DEFAULT_OPENAI_MODEL;
export const OPENAI_EMBEDDING_DEFAULT_MODEL = "text-embedding-3-small";

const MAX_ERROR_BODY_BYTES = 64 * 1024;
const MIN_RETRY_AFTER_MS = 1_000;
const MAX_RETRY_AFTER_MS = 25 * 60 * 60_000;

const REASONING_MODEL_PATTERN = /^(?:[^/]+\/)?(?:o[1-9]|gpt-5)/iu;
const DAILY_QUOTA_PATTERN = /per\s+day|daily|\bRPD\b|\bTPD\b/iu;
const MINUTE_QUOTA_PATTERN = /per\s+minute|\bRPM\b|\bTPM\b/iu;

export class OpenAIRequestError extends SidecarError {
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
    this.name = "OpenAIRequestError";
    this.retryAfterMs = options?.retryAfterMs ?? null;
    this.quotaScope = options?.quotaScope ?? null;
  }
}

export interface OpenAIGenerateInput {
  readonly baseUrl: string;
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

export interface OpenAIEmbedInput {
  readonly baseUrl: string;
  readonly model?: string;
  readonly text: string;
  readonly outputDimensionality?: number;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly apiKey?: string;
}

export interface OpenAIBatchEmbedInput {
  readonly baseUrl: string;
  readonly model?: string;
  readonly items: readonly {
    readonly text: string;
    readonly outputDimensionality?: number;
  }[];
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly apiKey?: string;
}

export interface OpenAIClientOptions {
  readonly getApiKey: () => Promise<string | null>;
  readonly fetchImpl?: typeof fetch;
  readonly logger?: Logger;
  readonly timeoutMs?: number;
  readonly now?: () => number;
}

export function convertGeminiSchemaToJsonSchema(
  schema: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const rawType = typeof schema.type === "string" ? schema.type.toLowerCase() : null;
  const nullable = schema.nullable === true;
  if (rawType) {
    out.type = nullable ? [rawType, "null"] : rawType;
  }
  if (typeof schema.description === "string") {
    out.description = schema.description;
  }
  if (Array.isArray(schema.enum)) {
    out.enum = [...schema.enum];
  }
  if (isRecord(schema.properties)) {
    const props: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(schema.properties)) {
      props[key] = isRecord(value) ? convertGeminiSchemaToJsonSchema(value) : value;
    }
    out.properties = props;
  }
  if (Array.isArray(schema.required)) {
    out.required = schema.required.filter((entry): entry is string => typeof entry === "string");
  }
  if (isRecord(schema.items)) {
    out.items = convertGeminiSchemaToJsonSchema(schema.items);
  }
  return out;
}

function isReasoningModel(model: string): boolean {
  return REASONING_MODEL_PATTERN.test(model.trim());
}

function mapFinishReason(rawReason: unknown): string {
  if (typeof rawReason !== "string") return "STOP";
  switch (rawReason.toLowerCase()) {
    case "stop":
    case "tool_calls":
    case "function_call":
      return "STOP";
    case "length":
      return "MAX_TOKENS";
    case "content_filter":
      return "SAFETY";
    default:
      return rawReason.toUpperCase();
  }
}

function extractOpenAIChoiceText(raw: unknown): {
  readonly text: string;
  readonly finishReason: string;
} {
  if (!isRecord(raw) || !Array.isArray(raw.choices) || raw.choices.length === 0) {
    throw new SidecarError(
      "provider_failed",
      "OpenAI returned an invalid completion response.",
      502,
    );
  }
  const first = raw.choices[0];
  if (!isRecord(first)) {
    throw new SidecarError("provider_failed", "OpenAI returned an invalid completion choice.", 502);
  }
  const finishReason = mapFinishReason(first.finish_reason);
  const message = isRecord(first.message) ? first.message : null;
  const content = message?.content;
  if (typeof content === "string") {
    return { text: content, finishReason };
  }
  if (Array.isArray(content)) {
    const chunks: string[] = [];
    for (const part of content) {
      if (isRecord(part) && typeof part.text === "string") {
        chunks.push(part.text);
      }
    }
    return { text: chunks.join(""), finishReason };
  }
  return { text: "", finishReason };
}

function normalizeOpenAICompletionToCanonical(raw: unknown): Record<string, unknown> {
  const { text, finishReason } = extractOpenAIChoiceText(raw);
  return {
    candidates: [
      {
        finishReason,
        content: {
          parts: text.length > 0 ? [{ text }] : [],
        },
      },
    ],
  };
}

function normalizeValidatedVector(
  rawValues: unknown,
  expectedDimension: number,
): readonly number[] {
  if (!Array.isArray(rawValues) || rawValues.length !== expectedDimension) {
    throw new SidecarError(
      "provider_failed",
      "OpenAI returned an embedding with unexpected dimensions.",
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
        "OpenAI returned non-finite embedding values.",
        502,
      );
    }
    values[i] = num;
    sumSq += num * num;
  }
  const norm = Math.sqrt(sumSq);
  if (!Number.isFinite(norm) || norm <= 1e-12) {
    throw new SidecarError("provider_failed", "OpenAI returned a zero-norm embedding.", 502);
  }
  for (let i = 0; i < expectedDimension; i += 1) {
    values[i] = values[i]! / norm;
  }
  return values;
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
  const match =
    /^(?:(\d+(?:\.\d+)?)h)?(?:(\d+(?:\.\d+)?)m(?!s))?(?:(\d+(?:\.\d+)?)s)?(?:(\d+(?:\.\d+)?)ms)?$/iu.exec(
      trimmed,
    );
  if (
    !match ||
    (match[1] === undefined &&
      match[2] === undefined &&
      match[3] === undefined &&
      match[4] === undefined)
  ) {
    return null;
  }
  const hours = match[1] ? Number(match[1]) : 0;
  const minutes = match[2] ? Number(match[2]) : 0;
  const seconds = match[3] ? Number(match[3]) : 0;
  const millis = match[4] ? Number(match[4]) : 0;
  return clampRetryAfterMs((hours * 3_600 + minutes * 60 + seconds) * 1_000 + millis);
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

function parseRetryDelayFromMessage(message: string): number | null {
  const match =
    /(?:Please try again in|Please retry in|retry after)\s+((?:\d+h)?(?:\d+m(?!s))?(?:\d+(?:\.\d+)?s)?(?:\d+(?:\.\d+)?ms)?)/iu.exec(
      message,
    );
  if (!match?.[1]) return null;
  return parseDurationStringMs(match[1]);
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

interface ParsedOpenAIErrorDetails {
  readonly retryAfterMs: number | null;
  readonly quotaScope: GeminiQuotaScope | null;
  readonly isQuotaExhausted: boolean;
}

function parseOpenAIErrorDetails(
  payload: unknown,
  headers: Headers,
  nowMs: number,
): ParsedOpenAIErrorDetails {
  const errorBody = isRecord(payload) && isRecord(payload.error) ? payload.error : null;
  const errorCode = errorBody && typeof errorBody.code === "string" ? errorBody.code : "";
  const errorType = errorBody && typeof errorBody.type === "string" ? errorBody.type : "";
  const message = errorBody && typeof errorBody.message === "string" ? errorBody.message : "";

  const isInsufficientQuota =
    errorCode === "insufficient_quota" ||
    errorType === "insufficient_quota" ||
    /insufficient_quota|exceeded your current quota|billing/iu.test(message);

  const hasDaily = DAILY_QUOTA_PATTERN.test(message);
  const hasMinute = MINUTE_QUOTA_PATTERN.test(message);

  let retryAfterMs = parseRetryAfterHeader(headers.get("retry-after"), nowMs);
  if (retryAfterMs === null) {
    const resetReq = headers.get("x-ratelimit-reset-requests");
    const resetTok = headers.get("x-ratelimit-reset-tokens");
    const reqMs = resetReq ? parseDurationStringMs(resetReq) : null;
    const tokMs = resetTok ? parseDurationStringMs(resetTok) : null;
    if (reqMs !== null && tokMs !== null) {
      retryAfterMs = Math.max(reqMs, tokMs);
    } else {
      retryAfterMs = reqMs ?? tokMs;
    }
  }
  if (retryAfterMs === null && message.length > 0) {
    retryAfterMs = parseRetryDelayFromMessage(message);
  }

  const isQuotaExhausted = isInsufficientQuota || hasDaily;
  const quotaScope: GeminiQuotaScope | null = hasDaily
    ? "day"
    : !isInsufficientQuota && hasMinute
      ? "minute"
      : null;

  return { retryAfterMs, quotaScope, isQuotaExhausted };
}

function mapOpenAIError(error: unknown): string {
  if (error instanceof SidecarError) {
    return error.code;
  }
  return "network";
}

function resolveOpenAIEmbeddingModel(rawModel?: string): string {
  const trimmed = rawModel?.trim() ?? "";
  if (!trimmed || /^gemini-/iu.test(trimmed)) {
    return OPENAI_EMBEDDING_DEFAULT_MODEL;
  }
  return assertOpenAIModelName(trimmed, OPENAI_EMBEDDING_DEFAULT_MODEL);
}

export class OpenAIClient {
  readonly #options: OpenAIClientOptions;
  readonly #now: () => number;

  constructor(options: OpenAIClientOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
  }

  async test(
    timeoutMs?: number,
    model?: string,
    baseUrl?: string,
    apiKey?: string,
  ): Promise<ModelTestResult> {
    const started = this.#now();
    try {
      const key = await this.#requireKey(apiKey);
      const targetModel = assertOpenAIModelName(model, OPENAI_DEFAULT_MODEL);
      const targetBaseUrl = normalizeOpenAIBaseUrl(baseUrl ?? OPENAI_DEFAULT_BASE_URL);
      await this.generateContent({
        baseUrl: targetBaseUrl,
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
      const code = mapOpenAIError(error);
      const retryAfterMs = error instanceof OpenAIRequestError ? error.retryAfterMs : null;
      const quotaScope = error instanceof OpenAIRequestError ? error.quotaScope : null;
      const latencyMs = Math.max(0, this.#now() - started);
      await this.#options.logger?.warn("openai_test_failed", {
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

  async generateContent(input: OpenAIGenerateInput): Promise<unknown> {
    const key = await this.#requireKey(input.apiKey);
    const baseUrl = normalizeOpenAIBaseUrl(input.baseUrl);
    const model = assertOpenAIModelName(input.model, OPENAI_DEFAULT_MODEL);
    if (!input.prompt || input.prompt.length > 256 * 1024) {
      throw new SidecarError("invalid_params", "The OpenAI prompt is invalid.", 400);
    }

    const messages: Array<{ readonly role: "system" | "user"; readonly content: string }> = [];
    let systemContent = input.systemInstruction?.trim() ?? "";
    if (input.responseSchema) {
      const jsonSchema = convertGeminiSchemaToJsonSchema(input.responseSchema);
      const schemaInstruction = `Return ONLY a valid JSON object matching this JSON Schema:\n${JSON.stringify(jsonSchema)}`;
      systemContent = systemContent
        ? `${systemContent}\n\n${schemaInstruction}`
        : schemaInstruction;
    }
    if (systemContent) {
      messages.push({ role: "system", content: systemContent });
    }
    messages.push({ role: "user", content: input.prompt });

    const reasoning = isReasoningModel(model);
    const body: Record<string, unknown> = {
      model,
      messages,
      ...(input.responseSchema ? { response_format: { type: "json_object" } } : {}),
    };

    if (reasoning) {
      if (input.maxOutputTokens !== undefined) {
        body.max_completion_tokens = Math.max(input.maxOutputTokens, 256);
      }
    } else {
      if (input.temperature !== undefined) {
        body.temperature = input.temperature;
      }
      if (input.maxOutputTokens !== undefined) {
        body.max_tokens = input.maxOutputTokens;
      }
      if (input.stopSequences && input.stopSequences.length > 0) {
        body.stop = input.stopSequences.slice(0, 4);
      }
    }

    const raw = await this.#post(
      `${baseUrl}/chat/completions`,
      "/chat/completions",
      body,
      key,
      input.timeoutMs ?? this.#options.timeoutMs ?? 20_000,
      input.signal,
    );
    return normalizeOpenAICompletionToCanonical(raw);
  }

  async embedContent(input: OpenAIEmbedInput): Promise<readonly number[]> {
    const vectors = await this.batchEmbedContents({
      baseUrl: input.baseUrl,
      ...(input.model ? { model: input.model } : {}),
      items: [
        {
          text: input.text,
          ...(input.outputDimensionality === undefined
            ? {}
            : { outputDimensionality: input.outputDimensionality }),
        },
      ],
      ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
      ...(input.signal ? { signal: input.signal } : {}),
      ...(input.apiKey ? { apiKey: input.apiKey } : {}),
    });
    return vectors[0]!;
  }

  async batchEmbedContents(input: OpenAIBatchEmbedInput): Promise<readonly (readonly number[])[]> {
    const key = await this.#requireKey(input.apiKey);
    const baseUrl = normalizeOpenAIBaseUrl(input.baseUrl);
    const model = resolveOpenAIEmbeddingModel(input.model);
    if (!Array.isArray(input.items) || input.items.length === 0 || input.items.length > 64) {
      throw new SidecarError(
        "invalid_params",
        "The OpenAI batch embedding items are invalid.",
        400,
      );
    }
    const texts: string[] = [];
    const expectedDims = input.items[0]?.outputDimensionality ?? GEMINI_EMBEDDING_DEFAULT_DIMS;
    for (const item of input.items) {
      const text = item.text.trim();
      if (!text || text.length > 32 * 1024) {
        throw new SidecarError("invalid_params", "An OpenAI embedding item is invalid.", 400);
      }
      texts.push(text);
    }
    const raw = await this.#post(
      `${baseUrl}/embeddings`,
      "/embeddings",
      {
        model,
        input: texts,
        dimensions: expectedDims,
      },
      key,
      input.timeoutMs ?? this.#options.timeoutMs ?? 20_000,
      input.signal,
      2 * 1024 * 1024,
    );
    if (!isRecord(raw) || !Array.isArray(raw.data) || raw.data.length !== texts.length) {
      throw new SidecarError("provider_failed", "OpenAI embedding response is malformed.", 502);
    }
    const ordered = [...raw.data].sort((left, right) => {
      const li = isRecord(left) && typeof left.index === "number" ? left.index : 0;
      const ri = isRecord(right) && typeof right.index === "number" ? right.index : 0;
      return li - ri;
    });
    return ordered.map((entry, idx) => {
      if (!isRecord(entry)) {
        throw new SidecarError("provider_failed", "OpenAI embedding entry is malformed.", 502);
      }
      const dims = input.items[idx]?.outputDimensionality ?? expectedDims;
      return normalizeValidatedVector(entry.embedding, dims);
    });
  }

  async #requireKey(override?: string): Promise<string> {
    const key = override ?? (await this.#options.getApiKey());
    if (!key) throw new SidecarError("missing_key", "Save an OpenAI API key first.", 400);
    this.#options.logger?.registerSecret(key);
    return key;
  }

  async #post(
    endpointUrl: string,
    logRoute: string,
    body: unknown,
    key: string,
    timeoutMs: number,
    signal?: AbortSignal,
    maxResponseBytes = 1024 * 1024,
  ): Promise<unknown> {
    const fetchImpl = this.#options.fetchImpl ?? fetch;
    const started = this.#now();
    const deadline = AbortSignal.timeout(timeoutMs);
    const requestSignal = signal ? AbortSignal.any([deadline, signal]) : deadline;
    let response: Response;
    try {
      response = await fetchImpl(endpointUrl, {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/json",
          authorization: `Bearer ${key}`,
        },
        body: JSON.stringify(body),
        redirect: "manual",
        signal: requestSignal,
      });
    } catch (error) {
      throw new SidecarError(stableErrorCode(error), "The OpenAI request failed.", 502);
    }
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => undefined);
      throw new SidecarError(
        "redirect_rejected",
        "OpenAI endpoint returned an unsafe redirect.",
        502,
      );
    }
    if (!response.ok) {
      if (response.status === 429 || response.status === 402 || response.status === 503) {
        const errorPayload = await readErrorPayload(response);
        const parsed = parseOpenAIErrorDetails(errorPayload, response.headers, this.#now());
        if (response.status === 402) {
          throw new OpenAIRequestError("quota_exhausted", "OpenAI quota is exhausted.", 502, {
            retryAfterMs: parsed.retryAfterMs,
            quotaScope: parsed.quotaScope === "day" ? "day" : null,
          });
        }
        if (response.status === 429) {
          if (parsed.isQuotaExhausted) {
            throw new OpenAIRequestError("quota_exhausted", "OpenAI quota is exhausted.", 502, {
              retryAfterMs: parsed.retryAfterMs,
              quotaScope: parsed.quotaScope,
            });
          }
          throw new OpenAIRequestError("rate_limited", "OpenAI rate limit reached.", 502, {
            retryAfterMs: parsed.retryAfterMs,
            quotaScope: parsed.quotaScope,
          });
        }
        throw new OpenAIRequestError("provider_failed", "OpenAI returned HTTP 503.", 502, {
          retryAfterMs: parsed.retryAfterMs,
          quotaScope: null,
        });
      }
      await response.body?.cancel().catch(() => undefined);
      if (response.status === 400) {
        throw new SidecarError("invalid_params", "OpenAI rejected the request parameters.", 400);
      }
      if (response.status === 401 || response.status === 403) {
        throw new SidecarError("unauthorized", "OpenAI rejected the API key.", 502);
      }
      throw new SidecarError(
        "provider_failed",
        `OpenAI returned HTTP ${String(response.status)}.`,
        502,
      );
    }
    const bytes = await readBoundedBody(response, maxResponseBytes).catch((error: unknown) => {
      if (!signal || !requestSignal.aborted) throw error;
      throw new SidecarError(
        stableErrorCode(requestSignal.reason),
        "The OpenAI request failed.",
        502,
      );
    });
    const value = decodeJson(bytes);
    await this.#options.logger?.info("openai_request", {
      route: logRoute,
      status: response.status,
      durationMs: Math.max(0, this.#now() - started),
    });
    return value;
  }
}
