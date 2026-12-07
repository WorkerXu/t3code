import { SidecarError } from "../errors.ts";
import { isRecord } from "../util.ts";
import type { Logger } from "./logger.ts";
import { assertModelName, decodeJson, readBoundedBody, stableErrorCode } from "./sanitize.ts";

export const GEMINI_DEFAULT_ORIGIN = "https://generativelanguage.googleapis.com";
export const GEMINI_DECISION_MODEL = "gemini-decision-1";
export const GEMINI_EMBEDDING_DEFAULT_MODEL = "gemini-embedding-001";
export const GEMINI_EMBEDDING_DEFAULT_DIMS = 768;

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
}

export class GeminiClient {
  readonly #options: GeminiClientOptions;

  constructor(options: GeminiClientOptions) {
    this.#options = options;
  }

  async test(timeoutMs?: number, model?: string, apiKey?: string): Promise<ModelTestResult> {
    const started = Date.now();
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
      return { ok: true, latencyMs: Date.now() - started, errorCode: null };
    } catch (error) {
      const code = mapGeminiError(error);
      await this.#options.logger?.warn("gemini_test_failed", {
        errorCode: code,
        durationMs: Date.now() - started,
      });
      return { ok: false, latencyMs: Date.now() - started, errorCode: code };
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
    const started = Date.now();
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
      await response.body?.cancel().catch(() => undefined);
      if (response.status === 400) {
        throw new SidecarError("invalid_params", "Gemini rejected the request parameters.", 400);
      }
      if (response.status === 401 || response.status === 403) {
        throw new SidecarError("unauthorized", "Gemini rejected the API key.", 502);
      }
      if (response.status === 402) {
        throw new SidecarError("quota_exhausted", "Gemini quota is exhausted.", 502);
      }
      if (response.status === 429) {
        throw new SidecarError("rate_limited", "Gemini rate limit reached.", 502);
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
      durationMs: Date.now() - started,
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
