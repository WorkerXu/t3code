import { randomUUID } from "node:crypto";

import { SidecarError } from "../errors.ts";
import { isRecord } from "../util.ts";
import {
  GEMINI_EMBEDDING_DEFAULT_MODEL,
  GeminiClient,
  GeminiRequestError,
  readGeminiErrorMetadata,
  type GeminiBatchEmbedInput,
  type GeminiDecisionRequest,
  type GeminiEmbedInput,
  type GeminiGenerateInput,
  type GeminiQuotaScope,
  type ModelTestResult,
} from "./geminiClient.ts";
import type { Logger } from "./logger.ts";
import { OpenAIClient, OpenAIRequestError } from "./openaiClient.ts";
import { assertSecret, maskSecret, stableErrorCode } from "./sanitize.ts";
import type { SecretStatus, SecretStore } from "./secrets.ts";
import type { ModelProvider, WorkbenchSettings } from "./settingsStore.ts";

const LEGACY_GEMINI_SECRET_NAME = "gemini.api-key";
const GEMINI_KEYS_SECRET_NAME = "gemini.api-keys";
const OPENAI_KEYS_SECRET_NAME = "openai.api-keys";
const LEGACY_DEFAULT_KEY_ID = "legacy-default";
const MAX_PROVIDER_KEYS = 20;
const MAX_LABEL_LENGTH = 32;

const COOLDOWN_MS_BY_CODE: Readonly<Record<string, number>> = {
  rate_limited: 60_000,
  quota_exhausted: 5 * 60_000,
  unauthorized: 5 * 60_000,
  provider_failed: 15_000,
};

const FAILOVER_CODES: ReadonlySet<string> = new Set([
  "rate_limited",
  "quota_exhausted",
  "unauthorized",
  "provider_failed",
  "network",
]);

interface StoredApiKey {
  readonly id: string;
  readonly label: string;
  readonly key: string;
  readonly createdAt: string;
}

interface StoredApiKeyPool {
  readonly version: 1;
  readonly keys: readonly StoredApiKey[];
}

export type GeminiCooldownSource = "server" | "fallback";

export interface GeminiKeyLastTest {
  readonly ok: boolean;
  readonly latencyMs: number;
  readonly errorCode: string | null;
  readonly testedAt: string;
  readonly retryAfterMs?: number | null;
  readonly quotaScope?: GeminiQuotaScope | null;
}

interface KeyRuntimeState {
  cooldownUntil: number | null;
  cooldownSource: GeminiCooldownSource | null;
  quotaScope: GeminiQuotaScope | null;
  lastErrorCode: string | null;
  lastStatus: "ok" | "error" | null;
  lastTest: GeminiKeyLastTest | null;
}

export interface GeminiKeySummary {
  readonly id: string;
  readonly label: string;
  readonly masked: string;
  readonly isPrimary: boolean;
  readonly cooldownUntil: number | null;
  readonly cooldownSource?: GeminiCooldownSource | null;
  readonly quotaScope?: GeminiQuotaScope | null;
  readonly lastErrorCode: string | null;
  readonly lastTest: GeminiKeyLastTest | null;
}

export interface OpenAIProviderStatus extends SecretStatus {
  readonly baseUrl: string;
  readonly modelName: string;
  readonly keys: readonly GeminiKeySummary[];
}

export interface ModelServiceConfigPatch {
  readonly provider?: ModelProvider;
  readonly geminiModel?: string;
  readonly openaiBaseUrl?: string;
  readonly openaiModel?: string;
}

type CandidateSelection =
  | {
      readonly kind: "candidates";
      readonly candidates: readonly StoredApiKey[];
    }
  | {
      readonly kind: "short_circuit";
      readonly error: GeminiRequestError | OpenAIRequestError;
    };

function normalizePositiveMs(value: number | null | undefined): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  return value;
}

function resolveCooldown(
  code: string | null,
  retryAfterMs: number | null,
): { readonly cooldownMs: number; readonly cooldownSource: GeminiCooldownSource | null } {
  const serverMs = normalizePositiveMs(retryAfterMs);
  if (serverMs !== null) {
    return { cooldownMs: serverMs, cooldownSource: "server" };
  }
  if (code !== null) {
    const fallbackMs = COOLDOWN_MS_BY_CODE[code] ?? 0;
    if (fallbackMs > 0) {
      return { cooldownMs: fallbackMs, cooldownSource: "fallback" };
    }
  }
  return { cooldownMs: 0, cooldownSource: null };
}

export function normalizeModelProvider(rawProvider: unknown): ModelProvider {
  if (rawProvider === undefined || rawProvider === null || rawProvider === "") return "gemini";
  if (rawProvider === "gemini" || rawProvider === "openai") return rawProvider;
  throw new SidecarError("invalid_setting", 'provider must be "gemini" or "openai".', 400);
}

function providerDisplayName(provider: ModelProvider): string {
  return provider === "openai" ? "OpenAI" : "Gemini";
}

export interface ModelServiceStatus {
  readonly provider: ModelProvider;
  readonly modelName: string;
  readonly timeoutMs: number;
  readonly configured: boolean;
  readonly gemini: SecretStatus;
  readonly openai: OpenAIProviderStatus;
  readonly keys: readonly GeminiKeySummary[];
}

export interface GeminiKeyTestResponse {
  readonly provider: ModelProvider;
  readonly keyId: string;
  readonly result: ModelTestResult;
  readonly status: ModelServiceStatus;
}

export interface ModelTestJob {
  readonly state: "idle" | "running" | "done";
  readonly result?: ModelTestResult;
}

function normalizeLabel(rawLabel: unknown): string {
  if (rawLabel === undefined || rawLabel === null) return "";
  if (typeof rawLabel !== "string") {
    throw new SidecarError("invalid_label", "The key label must be a string.", 400);
  }
  const trimmed = rawLabel.trim();
  if (trimmed.length > MAX_LABEL_LENGTH || /[\u0000-\u001f\u007f]/u.test(trimmed)) {
    throw new SidecarError(
      "invalid_label",
      `The key label must be at most ${String(MAX_LABEL_LENGTH)} characters.`,
      400,
    );
  }
  return trimmed;
}

export class ModelService {
  readonly #gemini: GeminiClient;
  readonly #openai: OpenAIClient;
  readonly #secrets: SecretStore;
  readonly #logger: Logger;
  readonly #getSettings: () => Promise<WorkbenchSettings>;
  readonly #updateSettings?: (
    patch: Readonly<Record<string, unknown>>,
  ) => Promise<WorkbenchSettings>;
  readonly #now: () => number;
  readonly #random: () => number;
  readonly #runtimeState: Record<ModelProvider, Map<string, KeyRuntimeState>> = {
    gemini: new Map<string, KeyRuntimeState>(),
    openai: new Map<string, KeyRuntimeState>(),
  };
  #writeChain: Promise<void> = Promise.resolve();
  #testJob: ModelTestJob = { state: "idle" };
  #testPromise: Promise<ModelTestJob> | null = null;

  constructor(options: {
    readonly secrets: SecretStore;
    readonly logger: Logger;
    readonly getSettings: () => Promise<WorkbenchSettings>;
    readonly updateSettings?: (
      patch: Readonly<Record<string, unknown>>,
    ) => Promise<WorkbenchSettings>;
    readonly getTestOrigin?: () => Promise<string | null>;
    readonly gemini?: GeminiClient;
    readonly openai?: OpenAIClient;
    readonly now?: () => number;
    readonly random?: () => number;
  }) {
    this.#secrets = options.secrets;
    this.#logger = options.logger;
    this.#getSettings = options.getSettings;
    this.#updateSettings = options.updateSettings;
    this.#now = options.now ?? Date.now;
    this.#random = options.random ?? Math.random;
    this.#gemini =
      options.gemini ??
      new GeminiClient({
        getApiKey: async () => (await this.#loadKeys("gemini"))[0]?.key ?? null,
        ...(options.getTestOrigin ? { getTestOrigin: options.getTestOrigin } : {}),
        logger: options.logger,
        now: this.#now,
      });
    this.#openai =
      options.openai ??
      new OpenAIClient({
        getApiKey: async () => (await this.#loadKeys("openai"))[0]?.key ?? null,
        logger: options.logger,
        now: this.#now,
      });
  }

  async status(): Promise<ModelServiceStatus> {
    const [settings, geminiStored, openaiStored] = await Promise.all([
      this.#getSettings(),
      this.#loadKeys("gemini"),
      this.#loadKeys("openai"),
    ]);
    const now = this.#now();
    const geminiKeys = this.#summarizeKeys("gemini", geminiStored, now);
    const openaiKeys = this.#summarizeKeys("openai", openaiStored, now);
    const activeProvider = settings.modelProvider;
    const activeConfigured =
      activeProvider === "openai" ? openaiKeys.length > 0 : geminiKeys.length > 0;
    return {
      provider: activeProvider,
      modelName: activeProvider === "openai" ? settings.openaiModel : settings.geminiModel,
      timeoutMs: settings.geminiTimeoutMs,
      configured: activeConfigured,
      gemini: {
        configured: geminiKeys.length > 0,
        masked: geminiKeys[0]?.masked ?? null,
      },
      openai: {
        configured: openaiKeys.length > 0,
        masked: openaiKeys[0]?.masked ?? null,
        baseUrl: settings.openaiBaseUrl,
        modelName: settings.openaiModel,
        keys: openaiKeys,
      },
      keys: geminiKeys,
    };
  }

  async updateConfig(patch: ModelServiceConfigPatch): Promise<ModelServiceStatus> {
    if (!this.#updateSettings) {
      throw new SidecarError("service_unavailable", "Settings updates are not configured.", 503);
    }
    const settingsPatch: Record<string, unknown> = {};
    if (patch.provider !== undefined) {
      settingsPatch.modelProvider = normalizeModelProvider(patch.provider);
    }
    if (patch.geminiModel !== undefined) {
      settingsPatch.geminiModel = patch.geminiModel;
    }
    if (patch.openaiBaseUrl !== undefined) {
      settingsPatch.openaiBaseUrl = patch.openaiBaseUrl;
    }
    if (patch.openaiModel !== undefined) {
      settingsPatch.openaiModel = patch.openaiModel;
    }
    if (Object.keys(settingsPatch).length === 0) {
      return this.status();
    }
    const previous = await this.#getSettings();
    const updated = await this.#updateSettings(settingsPatch);
    if (
      updated.openaiBaseUrl !== previous.openaiBaseUrl ||
      updated.openaiModel !== previous.openaiModel
    ) {
      this.#clearProviderCooldowns("openai");
    }
    if (updated.geminiModel !== previous.geminiModel) {
      this.#clearProviderCooldowns("gemini");
    }
    return this.status();
  }

  async addKey(
    rawKey: unknown,
    rawLabel?: unknown,
    rawProvider: ModelProvider = "gemini",
  ): Promise<ModelServiceStatus> {
    const provider = normalizeModelProvider(rawProvider);
    const providerLabel = providerDisplayName(provider);
    const key = assertSecret(rawKey, { min: 8, max: 512, label: `${providerLabel} API key` });
    const label = normalizeLabel(rawLabel);
    await this.#withWriteLock(async () => {
      const existing = await this.#loadKeys(provider);
      if (existing.some((entry) => entry.key === key)) {
        throw new SidecarError(
          "duplicate_key",
          `This ${providerLabel} API key is already configured.`,
          409,
        );
      }
      if (existing.length >= MAX_PROVIDER_KEYS) {
        throw new SidecarError(
          "too_many_keys",
          `At most ${String(MAX_PROVIDER_KEYS)} ${providerLabel} API keys can be configured.`,
          400,
        );
      }
      const next: StoredApiKey[] = [
        ...existing,
        {
          id: randomUUID(),
          label,
          key,
          createdAt: new Date(this.#now()).toISOString(),
        },
      ];
      await this.#saveKeys(provider, next);
    });
    return this.status();
  }

  async deleteKey(id: string, rawProvider: ModelProvider = "gemini"): Promise<ModelServiceStatus> {
    const provider = normalizeModelProvider(rawProvider);
    const providerLabel = providerDisplayName(provider);
    await this.#withWriteLock(async () => {
      const existing = await this.#loadKeys(provider);
      const target = existing.find((entry) => entry.id === id);
      if (!target) {
        throw new SidecarError("key_not_found", `${providerLabel} API key not found.`, 404);
      }
      const next = existing.filter((entry) => entry.id !== id);
      await this.#saveKeys(provider, next);
      this.#runtimeState[provider].delete(id);
      this.#logger.forgetSecret(target.key);
    });
    return this.status();
  }

  async promoteKey(id: string, rawProvider: ModelProvider = "gemini"): Promise<ModelServiceStatus> {
    const provider = normalizeModelProvider(rawProvider);
    const providerLabel = providerDisplayName(provider);
    await this.#withWriteLock(async () => {
      const existing = await this.#loadKeys(provider);
      const index = existing.findIndex((entry) => entry.id === id);
      if (index === -1) {
        throw new SidecarError("key_not_found", `${providerLabel} API key not found.`, 404);
      }
      const promoted = existing[index]!;
      const next: StoredApiKey[] =
        index === 0
          ? [...existing]
          : [promoted, ...existing.slice(0, index), ...existing.slice(index + 1)];
      await this.#saveKeys(provider, next);
    });
    return this.status();
  }

  async setKey(
    rawKey: unknown,
    rawProvider: ModelProvider = "gemini",
  ): Promise<ModelServiceStatus> {
    const provider = normalizeModelProvider(rawProvider);
    const providerLabel = providerDisplayName(provider);
    const key = assertSecret(rawKey, { min: 8, max: 512, label: `${providerLabel} API key` });
    await this.#withWriteLock(async () => {
      const previous = await this.#loadKeys(provider);
      const next: StoredApiKey[] = [
        {
          id: randomUUID(),
          label: "",
          key,
          createdAt: new Date(this.#now()).toISOString(),
        },
      ];
      await this.#saveKeys(provider, next);
      this.#runtimeState[provider].clear();
      for (const old of previous) {
        if (old.key !== key) this.#logger.forgetSecret(old.key);
      }
    });
    return this.status();
  }

  async clearKey(rawProvider: ModelProvider = "gemini"): Promise<ModelServiceStatus> {
    const provider = normalizeModelProvider(rawProvider);
    await this.#withWriteLock(async () => {
      const previous = await this.#loadKeys(provider);
      await this.#saveKeys(provider, []);
      this.#runtimeState[provider].clear();
      for (const old of previous) {
        this.#logger.forgetSecret(old.key);
      }
    });
    return this.status();
  }

  async testKey(id: string, rawProvider: ModelProvider = "gemini"): Promise<GeminiKeyTestResponse> {
    const provider = normalizeModelProvider(rawProvider);
    const providerLabel = providerDisplayName(provider);
    const [settings, keys] = await Promise.all([this.#getSettings(), this.#loadKeys(provider)]);
    const target = keys.find((entry) => entry.id === id);
    if (!target) {
      throw new SidecarError("key_not_found", `${providerLabel} API key not found.`, 404);
    }
    const started = this.#now();
    const rawResult =
      provider === "openai"
        ? await this.#openai.test(
            settings.geminiTimeoutMs,
            settings.openaiModel,
            settings.openaiBaseUrl,
            target.key,
          )
        : await this.#gemini.test(settings.geminiTimeoutMs, settings.geminiModel, target.key);
    const result: ModelTestResult =
      rawResult.latencyMs > 0
        ? { ...rawResult, latencyMs: Math.max(0, this.#now() - started) }
        : rawResult;
    this.#recordTestOutcome(provider, target.id, result);
    return {
      provider,
      keyId: target.id,
      result,
      status: await this.status(),
    };
  }

  async test(): Promise<ModelTestResult> {
    const settings = await this.#getSettings();
    const provider = settings.modelProvider;
    const keys = await this.#loadKeys(provider);
    const primary = keys[0];
    const started = this.#now();
    const result =
      provider === "openai"
        ? await this.#openai.test(
            settings.geminiTimeoutMs,
            settings.openaiModel,
            settings.openaiBaseUrl,
            primary?.key,
          )
        : await this.#gemini.test(settings.geminiTimeoutMs, settings.geminiModel, primary?.key);
    const normalized: ModelTestResult =
      result.latencyMs > 0 ? { ...result, latencyMs: Math.max(0, this.#now() - started) } : result;
    if (primary) {
      this.#recordTestOutcome(provider, primary.id, normalized);
    }
    return normalized;
  }

  #summarizeKeys(
    provider: ModelProvider,
    storedKeys: readonly StoredApiKey[],
    now: number,
  ): GeminiKeySummary[] {
    const stateMap = this.#runtimeState[provider];
    return storedKeys.map((entry, index) => {
      const state = stateMap.get(entry.id);
      const isCooling =
        state !== undefined && state.cooldownUntil !== null && state.cooldownUntil > now;
      return {
        id: entry.id,
        label: entry.label,
        masked: maskSecret(entry.key) ?? "••••",
        isPrimary: index === 0,
        cooldownUntil: isCooling ? state.cooldownUntil : null,
        cooldownSource: isCooling ? state.cooldownSource : null,
        quotaScope: isCooling ? state.quotaScope : null,
        lastErrorCode: state?.lastErrorCode ?? null,
        lastTest: state?.lastTest ?? null,
      };
    });
  }

  #clearProviderCooldowns(provider: ModelProvider): void {
    const stateMap = this.#runtimeState[provider];
    for (const [id, state] of stateMap.entries()) {
      stateMap.set(id, {
        ...state,
        cooldownUntil: null,
        cooldownSource: null,
        quotaScope: null,
      });
    }
  }

  #recordTestOutcome(provider: ModelProvider, keyId: string, result: ModelTestResult): void {
    const now = this.#now();
    const testedAt = new Date(now).toISOString();
    const stateMap = this.#runtimeState[provider];
    const existing = stateMap.get(keyId);
    const retryAfterMs = normalizePositiveMs(result.retryAfterMs);
    const quotaScope = result.quotaScope ?? null;

    if (result.ok) {
      stateMap.set(keyId, {
        cooldownUntil: null,
        cooldownSource: null,
        quotaScope: null,
        lastErrorCode: null,
        lastStatus: "ok",
        lastTest: {
          ok: true,
          latencyMs: result.latencyMs,
          errorCode: null,
          testedAt,
          retryAfterMs: null,
          quotaScope: null,
        },
      });
      return;
    }

    const shouldUpdateCooldown =
      result.errorCode === "rate_limited" ||
      result.errorCode === "quota_exhausted" ||
      (result.errorCode !== null && FAILOVER_CODES.has(result.errorCode) && retryAfterMs !== null);

    let cooldownUntil: number | null;
    let cooldownSource: GeminiCooldownSource | null;
    let nextQuotaScope: GeminiQuotaScope | null;

    if (shouldUpdateCooldown) {
      const resolved = resolveCooldown(result.errorCode, retryAfterMs);
      cooldownUntil = resolved.cooldownMs > 0 ? now + resolved.cooldownMs : null;
      cooldownSource = resolved.cooldownMs > 0 ? resolved.cooldownSource : null;
      nextQuotaScope = quotaScope;
    } else {
      const hasActiveExisting =
        existing !== undefined && existing.cooldownUntil !== null && existing.cooldownUntil > now;
      cooldownUntil = hasActiveExisting ? existing.cooldownUntil : null;
      cooldownSource = hasActiveExisting ? existing.cooldownSource : null;
      nextQuotaScope = hasActiveExisting ? existing.quotaScope : null;
    }

    stateMap.set(keyId, {
      cooldownUntil,
      cooldownSource,
      quotaScope: nextQuotaScope,
      lastErrorCode: result.errorCode,
      lastStatus: "error",
      lastTest: {
        ok: false,
        latencyMs: result.latencyMs,
        errorCode: result.errorCode,
        testedAt,
        retryAfterMs,
        quotaScope,
      },
    });
  }

  testStart(): ModelTestJob {
    if (this.#testJob.state === "running") return { state: "running" };
    this.#testJob = { state: "running" };
    this.#testPromise = this.test()
      .then((result) => {
        this.#testJob = { state: "done", result };
        return this.#testJob;
      })
      .catch(() => {
        this.#testJob = {
          state: "done",
          result: { ok: false, latencyMs: 0, errorCode: "provider_failed" },
        };
        return this.#testJob;
      });
    return { state: "running" };
  }

  testStatus(): ModelTestJob {
    return { ...this.#testJob };
  }

  async waitForTest(): Promise<ModelTestJob> {
    return this.#testPromise ? await this.#testPromise : this.testStatus();
  }

  async decisions(request: GeminiDecisionRequest, timeoutMs?: number): Promise<unknown> {
    const settings = await this.#getSettings();
    if (settings.modelProvider === "openai") {
      throw new SidecarError(
        "unsupported_provider",
        "The decisions endpoint is only available when Gemini is selected.",
        400,
      );
    }
    const effectiveTimeout = timeoutMs ?? Math.max(settings.geminiTimeoutMs, 30_000);
    const deadlineController = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const run = this.#executeWithFailover({
        provider: "gemini",
        totalTimeoutMs: effectiveTimeout,
        ...(request.signal ? { signal: request.signal } : {}),
        deadlineSignal: deadlineController.signal,
        invoke: (apiKey, attemptTimeoutMs, attemptSignal) =>
          this.#gemini.decisions(
            { ...request, apiKey, ...(attemptSignal ? { signal: attemptSignal } : {}) },
            attemptTimeoutMs,
          ),
      });
      return await Promise.race([
        run,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            deadlineController.abort();
            reject(new SidecarError("timeout", "The Gemini decision timed out.", 504));
          }, effectiveTimeout);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async generateContent(input: Omit<GeminiGenerateInput, "model">): Promise<unknown> {
    const settings = await this.#getSettings();
    const totalTimeoutMs = input.timeoutMs ?? settings.geminiTimeoutMs;
    if (settings.modelProvider === "openai") {
      return this.#executeWithFailover({
        provider: "openai",
        totalTimeoutMs,
        ...(input.signal ? { signal: input.signal } : {}),
        invoke: (apiKey, attemptTimeoutMs, attemptSignal) =>
          this.#openai.generateContent({
            ...input,
            baseUrl: settings.openaiBaseUrl,
            model: settings.openaiModel,
            timeoutMs: attemptTimeoutMs,
            apiKey,
            ...(attemptSignal ? { signal: attemptSignal } : {}),
          }),
      });
    }
    return this.#executeWithFailover({
      provider: "gemini",
      totalTimeoutMs,
      ...(input.signal ? { signal: input.signal } : {}),
      invoke: (apiKey, attemptTimeoutMs) =>
        this.#gemini.generateContent({
          ...input,
          model: settings.geminiModel,
          timeoutMs: attemptTimeoutMs,
          apiKey,
        }),
    });
  }

  async embedContent(input: Omit<GeminiEmbedInput, "apiKey">): Promise<readonly number[]> {
    const settings = await this.#getSettings();
    const totalTimeoutMs = input.timeoutMs ?? Math.min(settings.geminiTimeoutMs, 10_000);
    if (settings.modelProvider === "openai") {
      return (await this.#executeWithFailover({
        provider: "openai",
        totalTimeoutMs,
        ...(input.signal ? { signal: input.signal } : {}),
        invoke: (apiKey, attemptTimeoutMs, attemptSignal) =>
          this.#openai.embedContent({
            baseUrl: settings.openaiBaseUrl,
            ...(input.model ? { model: input.model } : {}),
            text: input.text,
            ...(input.outputDimensionality === undefined
              ? {}
              : { outputDimensionality: input.outputDimensionality }),
            timeoutMs: attemptTimeoutMs,
            apiKey,
            ...(attemptSignal ? { signal: attemptSignal } : {}),
          }),
      })) as readonly number[];
    }
    return (await this.#executeWithFailover({
      provider: "gemini",
      totalTimeoutMs,
      ...(input.signal ? { signal: input.signal } : {}),
      invoke: (apiKey, attemptTimeoutMs, attemptSignal) =>
        this.#gemini.embedContent({
          ...input,
          model: input.model ?? GEMINI_EMBEDDING_DEFAULT_MODEL,
          timeoutMs: attemptTimeoutMs,
          apiKey,
          ...(attemptSignal ? { signal: attemptSignal } : {}),
        }),
    })) as readonly number[];
  }

  async batchEmbedContents(
    input: Omit<GeminiBatchEmbedInput, "apiKey">,
  ): Promise<readonly (readonly number[])[]> {
    const settings = await this.#getSettings();
    const totalTimeoutMs = input.timeoutMs ?? Math.min(settings.geminiTimeoutMs, 15_000);
    if (settings.modelProvider === "openai") {
      return (await this.#executeWithFailover({
        provider: "openai",
        totalTimeoutMs,
        ...(input.signal ? { signal: input.signal } : {}),
        invoke: (apiKey, attemptTimeoutMs, attemptSignal) =>
          this.#openai.batchEmbedContents({
            baseUrl: settings.openaiBaseUrl,
            ...(input.model ? { model: input.model } : {}),
            items: input.items.map((item) => ({
              text: item.text,
              ...(item.outputDimensionality === undefined
                ? {}
                : { outputDimensionality: item.outputDimensionality }),
            })),
            timeoutMs: attemptTimeoutMs,
            apiKey,
            ...(attemptSignal ? { signal: attemptSignal } : {}),
          }),
      })) as readonly (readonly number[])[];
    }
    return (await this.#executeWithFailover({
      provider: "gemini",
      totalTimeoutMs,
      ...(input.signal ? { signal: input.signal } : {}),
      invoke: (apiKey, attemptTimeoutMs, attemptSignal) =>
        this.#gemini.batchEmbedContents({
          ...input,
          model: input.model ?? GEMINI_EMBEDDING_DEFAULT_MODEL,
          timeoutMs: attemptTimeoutMs,
          apiKey,
          ...(attemptSignal ? { signal: attemptSignal } : {}),
        }),
    })) as readonly (readonly number[])[];
  }

  async warmUp(): Promise<void> {
    try {
      const settings = await this.#getSettings();
      const keys = await this.#loadKeys(settings.modelProvider);
      if (keys.length === 0) return;
      await this.generateContent({
        prompt: "ok",
        maxOutputTokens: 1,
        temperature: 0,
        timeoutMs: 3_000,
        thinkingLevel: "minimal",
      });
    } catch {
      // Best-effort connection warm-up on startup; never surface errors.
    }
  }

  async #executeWithFailover(options: {
    readonly provider: ModelProvider;
    readonly totalTimeoutMs: number;
    readonly signal?: AbortSignal;
    readonly deadlineSignal?: AbortSignal;
    readonly invoke: (
      apiKey: string,
      attemptTimeoutMs: number,
      attemptSignal?: AbortSignal,
    ) => Promise<unknown>;
  }): Promise<unknown> {
    const providerLabel = providerDisplayName(options.provider);
    if (options.signal?.aborted) {
      throw new SidecarError("timeout", `The ${providerLabel} request was aborted.`, 502);
    }
    const keys = await this.#loadKeys(options.provider);
    if (keys.length === 0) {
      throw new SidecarError(
        "missing_key",
        options.provider === "openai"
          ? "Save an OpenAI API key first."
          : "Save a Gemini API key first.",
        400,
      );
    }
    const selection = this.#selectCandidates(options.provider, keys);
    if (selection.kind === "short_circuit") {
      throw selection.error;
    }
    const candidates = selection.candidates;
    const deadlineAt = this.#now() + options.totalTimeoutMs;
    const combinedSignal =
      options.signal && options.deadlineSignal
        ? AbortSignal.any([options.signal, options.deadlineSignal])
        : (options.signal ?? options.deadlineSignal);
    const stateMap = this.#runtimeState[options.provider];
    let lastError: SidecarError | null = null;

    for (let index = 0; index < candidates.length; index += 1) {
      const candidate = candidates[index]!;
      if (options.signal?.aborted || options.deadlineSignal?.aborted) {
        throw (
          lastError ?? new SidecarError("timeout", `The ${providerLabel} request timed out.`, 502)
        );
      }
      const remainingMs = deadlineAt - this.#now();
      if (index > 0 && remainingMs <= 0) {
        break;
      }
      const attemptTimeoutMs = Math.max(50, remainingMs);

      try {
        const result = await options.invoke(candidate.key, attemptTimeoutMs, combinedSignal);
        const existing = stateMap.get(candidate.id);
        stateMap.set(candidate.id, {
          cooldownUntil: null,
          cooldownSource: null,
          quotaScope: null,
          lastErrorCode: null,
          lastStatus: "ok",
          lastTest: existing?.lastTest ?? null,
        });
        return result;
      } catch (error) {
        const code = error instanceof SidecarError ? error.code : stableErrorCode(error);
        const sidecarError =
          error instanceof SidecarError
            ? error
            : new SidecarError(code, `The ${providerLabel} request failed.`, 502);

        if (options.signal?.aborted || options.deadlineSignal?.aborted) {
          throw sidecarError;
        }
        if (code === "invalid_params" || !FAILOVER_CODES.has(code)) {
          throw sidecarError;
        }

        const { retryAfterMs, quotaScope } = readGeminiErrorMetadata(error);
        const { cooldownMs, cooldownSource } = resolveCooldown(code, retryAfterMs);
        const now = this.#now();
        const existing = stateMap.get(candidate.id);
        const hasActiveExisting =
          existing !== undefined && existing.cooldownUntil !== null && existing.cooldownUntil > now;
        stateMap.set(candidate.id, {
          cooldownUntil:
            cooldownMs > 0 ? now + cooldownMs : hasActiveExisting ? existing.cooldownUntil : null,
          cooldownSource:
            cooldownMs > 0 ? cooldownSource : hasActiveExisting ? existing.cooldownSource : null,
          quotaScope: cooldownMs > 0 ? quotaScope : hasActiveExisting ? existing.quotaScope : null,
          lastErrorCode: code,
          lastStatus: "error",
          lastTest: existing?.lastTest ?? null,
        });
        await this.#logger.warn(
          options.provider === "openai" ? "openai_key_failover" : "gemini_key_failover",
          {
            provider: options.provider,
            keyId: candidate.id,
            errorCode: code,
            cooldownMs,
            cooldownSource,
            retryAfterMs,
            quotaScope,
          },
        );
        lastError = sidecarError;
      }
    }

    throw (
      lastError ?? new SidecarError("provider_failed", `All ${providerLabel} API keys failed.`, 502)
    );
  }

  #selectCandidates(provider: ModelProvider, keys: readonly StoredApiKey[]): CandidateSelection {
    const now = this.#now();
    const stateMap = this.#runtimeState[provider];
    const available: StoredApiKey[] = [];
    const retryableCooling: Array<{
      readonly entry: StoredApiKey;
      readonly cooldownUntil: number;
      readonly index: number;
    }> = [];
    const blockedCooling: Array<{
      readonly entry: StoredApiKey;
      readonly cooldownUntil: number;
      readonly lastErrorCode: string | null;
      readonly quotaScope: GeminiQuotaScope | null;
      readonly index: number;
    }> = [];

    for (let index = 0; index < keys.length; index += 1) {
      const entry = keys[index]!;
      const state = stateMap.get(entry.id);
      const cooldownUntil = state?.cooldownUntil ?? null;
      if (cooldownUntil !== null && cooldownUntil > now) {
        if (state?.cooldownSource === "server" || state?.lastErrorCode === "quota_exhausted") {
          blockedCooling.push({
            entry,
            cooldownUntil,
            lastErrorCode: state?.lastErrorCode ?? null,
            quotaScope: state?.quotaScope ?? null,
            index,
          });
        } else {
          retryableCooling.push({ entry, cooldownUntil, index });
        }
      } else {
        available.push(entry);
      }
    }

    if (available.length > 0) {
      for (let i = available.length - 1; i > 0; i -= 1) {
        const raw = this.#random();
        const clamped = Number.isFinite(raw) ? Math.max(0, raw) : 0;
        const j = Math.min(i, Math.floor(clamped * (i + 1)));
        const current = available[i]!;
        available[i] = available[j]!;
        available[j] = current;
      }
      return { kind: "candidates", candidates: available };
    }

    if (retryableCooling.length > 0) {
      retryableCooling.sort((a, b) => a.cooldownUntil - b.cooldownUntil || a.index - b.index);
      return { kind: "candidates", candidates: retryableCooling.map((item) => item.entry) };
    }

    blockedCooling.sort((a, b) => a.cooldownUntil - b.cooldownUntil || a.index - b.index);
    const earliestCooldownUntil = blockedCooling[0]!.cooldownUntil;
    const retryAfterMs = Math.max(1_000, earliestCooldownUntil - now);
    const allQuotaExhausted = blockedCooling.every(
      (item) => item.lastErrorCode === "quota_exhausted",
    );
    const allDayScope = blockedCooling.every((item) => item.quotaScope === "day");
    const allMinuteScope = blockedCooling.every((item) => item.quotaScope === "minute");
    const code = allQuotaExhausted ? "quota_exhausted" : "rate_limited";
    const quotaScope: GeminiQuotaScope | null = allDayScope
      ? "day"
      : allMinuteScope
        ? "minute"
        : null;
    const providerLabel = providerDisplayName(provider);
    const message =
      code === "quota_exhausted"
        ? `All ${providerLabel} API keys have exhausted their quota.`
        : `All ${providerLabel} API keys are cooling down after rate limiting.`;
    const ErrorClass = provider === "openai" ? OpenAIRequestError : GeminiRequestError;
    return {
      kind: "short_circuit",
      error: new ErrorClass(code, message, 502, {
        retryAfterMs,
        quotaScope,
      }),
    };
  }

  async #loadKeys(provider: ModelProvider): Promise<readonly StoredApiKey[]> {
    const secretName = provider === "openai" ? OPENAI_KEYS_SECRET_NAME : GEMINI_KEYS_SECRET_NAME;
    const providerLabel = providerDisplayName(provider);
    const rawPool = await this.#secrets.readJson<unknown>(secretName);
    if (rawPool !== null) {
      if (!isRecord(rawPool) || rawPool.version !== 1 || !Array.isArray(rawPool.keys)) {
        throw new SidecarError(
          "secret_read_failed",
          `Saved ${providerLabel} key pool is invalid.`,
          500,
        );
      }
      const parsed: StoredApiKey[] = [];
      for (const item of rawPool.keys.slice(0, MAX_PROVIDER_KEYS)) {
        if (!isRecord(item) || typeof item.id !== "string" || item.id.trim().length === 0) {
          continue;
        }
        if (typeof item.key !== "string") continue;
        const key = assertSecret(item.key, {
          min: 8,
          max: 512,
          label: `${providerLabel} API key`,
        });
        const label =
          typeof item.label === "string" ? item.label.trim().slice(0, MAX_LABEL_LENGTH) : "";
        const createdAt = typeof item.createdAt === "string" ? item.createdAt : "";
        this.#logger.registerSecret(key);
        parsed.push({ id: item.id, label, key, createdAt });
      }
      return parsed;
    }

    if (provider === "openai") return [];

    const legacy = await this.#secrets.read(LEGACY_GEMINI_SECRET_NAME).catch(() => null);
    if (!legacy) return [];
    const key = assertSecret(legacy, { min: 8, max: 512, label: "Gemini API key" });
    this.#logger.registerSecret(key);
    return [{ id: LEGACY_DEFAULT_KEY_ID, label: "", key, createdAt: "" }];
  }

  async #saveKeys(provider: ModelProvider, keys: readonly StoredApiKey[]): Promise<void> {
    const secretName = provider === "openai" ? OPENAI_KEYS_SECRET_NAME : GEMINI_KEYS_SECRET_NAME;
    const payload: StoredApiKeyPool = { version: 1, keys };
    await this.#secrets.writeJson(secretName, payload);
    if (provider === "gemini") {
      await this.#secrets.clear(LEGACY_GEMINI_SECRET_NAME);
    }
    const activeIds = new Set<string>();
    for (const entry of keys) {
      this.#logger.registerSecret(entry.key);
      activeIds.add(entry.id);
    }
    const stateMap = this.#runtimeState[provider];
    for (const id of stateMap.keys()) {
      if (!activeIds.has(id)) stateMap.delete(id);
    }
  }

  async #withWriteLock<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.#writeChain;
    let release!: () => void;
    this.#writeChain = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }
}
