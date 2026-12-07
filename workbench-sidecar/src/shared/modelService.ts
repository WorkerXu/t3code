import { randomUUID } from "node:crypto";

import { SidecarError } from "../errors.ts";
import { isRecord } from "../util.ts";
import {
  GEMINI_EMBEDDING_DEFAULT_MODEL,
  GeminiClient,
  type GeminiBatchEmbedInput,
  type GeminiDecisionRequest,
  type GeminiEmbedInput,
  type GeminiGenerateInput,
  type ModelTestResult,
} from "./geminiClient.ts";
import type { Logger } from "./logger.ts";
import { assertSecret, maskSecret, stableErrorCode } from "./sanitize.ts";
import type { SecretStatus, SecretStore } from "./secrets.ts";
import type { WorkbenchSettings } from "./settingsStore.ts";

const LEGACY_GEMINI_SECRET_NAME = "gemini.api-key";
const GEMINI_KEYS_SECRET_NAME = "gemini.api-keys";
const LEGACY_DEFAULT_KEY_ID = "legacy-default";
const MAX_GEMINI_KEYS = 20;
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

interface StoredGeminiKey {
  readonly id: string;
  readonly label: string;
  readonly key: string;
  readonly createdAt: string;
}

interface StoredGeminiKeyPool {
  readonly version: 1;
  readonly keys: readonly StoredGeminiKey[];
}

export interface GeminiKeyLastTest {
  readonly ok: boolean;
  readonly latencyMs: number;
  readonly errorCode: string | null;
  readonly testedAt: string;
}

interface KeyRuntimeState {
  cooldownUntil: number | null;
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
  readonly lastErrorCode: string | null;
  readonly lastTest: GeminiKeyLastTest | null;
}

export interface ModelServiceStatus {
  readonly provider: "gemini";
  readonly modelName: string;
  readonly timeoutMs: number;
  readonly gemini: SecretStatus;
  readonly keys: readonly GeminiKeySummary[];
}

export interface GeminiKeyTestResponse {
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
  readonly #secrets: SecretStore;
  readonly #logger: Logger;
  readonly #getSettings: () => Promise<WorkbenchSettings>;
  readonly #now: () => number;
  readonly #random: () => number;
  readonly #runtimeState = new Map<string, KeyRuntimeState>();
  #writeChain: Promise<void> = Promise.resolve();
  #testJob: ModelTestJob = { state: "idle" };
  #testPromise: Promise<ModelTestJob> | null = null;

  constructor(options: {
    readonly secrets: SecretStore;
    readonly logger: Logger;
    readonly getSettings: () => Promise<WorkbenchSettings>;
    readonly getTestOrigin?: () => Promise<string | null>;
    readonly gemini?: GeminiClient;
    readonly now?: () => number;
    readonly random?: () => number;
  }) {
    this.#secrets = options.secrets;
    this.#logger = options.logger;
    this.#getSettings = options.getSettings;
    this.#now = options.now ?? Date.now;
    this.#random = options.random ?? Math.random;
    this.#gemini =
      options.gemini ??
      new GeminiClient({
        getApiKey: async () => (await this.#loadKeys())[0]?.key ?? null,
        ...(options.getTestOrigin ? { getTestOrigin: options.getTestOrigin } : {}),
        logger: options.logger,
      });
  }

  async status(): Promise<ModelServiceStatus> {
    const [settings, storedKeys] = await Promise.all([this.#getSettings(), this.#loadKeys()]);
    const now = this.#now();
    const keys: GeminiKeySummary[] = storedKeys.map((entry, index) => {
      const state = this.#runtimeState.get(entry.id);
      const cooldownUntil =
        state && state.cooldownUntil !== null && state.cooldownUntil > now
          ? state.cooldownUntil
          : null;
      return {
        id: entry.id,
        label: entry.label,
        masked: maskSecret(entry.key) ?? "••••",
        isPrimary: index === 0,
        cooldownUntil,
        lastErrorCode: state?.lastErrorCode ?? null,
        lastTest: state?.lastTest ?? null,
      };
    });
    return {
      provider: "gemini",
      modelName: settings.geminiModel,
      timeoutMs: settings.geminiTimeoutMs,
      gemini: {
        configured: keys.length > 0,
        masked: keys[0]?.masked ?? null,
      },
      keys,
    };
  }

  async addKey(rawKey: unknown, rawLabel?: unknown): Promise<ModelServiceStatus> {
    const key = assertSecret(rawKey, { min: 8, max: 512, label: "Gemini API key" });
    const label = normalizeLabel(rawLabel);
    await this.#withWriteLock(async () => {
      const existing = await this.#loadKeys();
      if (existing.some((entry) => entry.key === key)) {
        throw new SidecarError("duplicate_key", "This Gemini API key is already configured.", 409);
      }
      if (existing.length >= MAX_GEMINI_KEYS) {
        throw new SidecarError(
          "too_many_keys",
          `At most ${String(MAX_GEMINI_KEYS)} Gemini API keys can be configured.`,
          400,
        );
      }
      const next: StoredGeminiKey[] = [
        ...existing,
        {
          id: randomUUID(),
          label,
          key,
          createdAt: new Date(this.#now()).toISOString(),
        },
      ];
      await this.#saveKeys(next);
    });
    return this.status();
  }

  async deleteKey(id: string): Promise<ModelServiceStatus> {
    await this.#withWriteLock(async () => {
      const existing = await this.#loadKeys();
      const target = existing.find((entry) => entry.id === id);
      if (!target) {
        throw new SidecarError("key_not_found", "Gemini API key not found.", 404);
      }
      const next = existing.filter((entry) => entry.id !== id);
      await this.#saveKeys(next);
      this.#runtimeState.delete(id);
      this.#logger.forgetSecret(target.key);
    });
    return this.status();
  }

  async promoteKey(id: string): Promise<ModelServiceStatus> {
    await this.#withWriteLock(async () => {
      const existing = await this.#loadKeys();
      const index = existing.findIndex((entry) => entry.id === id);
      if (index === -1) {
        throw new SidecarError("key_not_found", "Gemini API key not found.", 404);
      }
      const promoted = existing[index]!;
      const next: StoredGeminiKey[] =
        index === 0
          ? [...existing]
          : [promoted, ...existing.slice(0, index), ...existing.slice(index + 1)];
      await this.#saveKeys(next);
    });
    return this.status();
  }

  async setKey(rawKey: unknown): Promise<ModelServiceStatus> {
    const key = assertSecret(rawKey, { min: 8, max: 512, label: "Gemini API key" });
    await this.#withWriteLock(async () => {
      const previous = await this.#loadKeys();
      const next: StoredGeminiKey[] = [
        {
          id: randomUUID(),
          label: "",
          key,
          createdAt: new Date(this.#now()).toISOString(),
        },
      ];
      await this.#saveKeys(next);
      this.#runtimeState.clear();
      for (const old of previous) {
        if (old.key !== key) this.#logger.forgetSecret(old.key);
      }
    });
    return this.status();
  }

  async clearKey(): Promise<ModelServiceStatus> {
    await this.#withWriteLock(async () => {
      const previous = await this.#loadKeys();
      await this.#saveKeys([]);
      this.#runtimeState.clear();
      for (const old of previous) {
        this.#logger.forgetSecret(old.key);
      }
    });
    return this.status();
  }

  async testKey(id: string): Promise<GeminiKeyTestResponse> {
    const [settings, keys] = await Promise.all([this.#getSettings(), this.#loadKeys()]);
    const target = keys.find((entry) => entry.id === id);
    if (!target) {
      throw new SidecarError("key_not_found", "Gemini API key not found.", 404);
    }
    const started = this.#now();
    const rawResult = await this.#gemini.test(
      settings.geminiTimeoutMs,
      settings.geminiModel,
      target.key,
    );
    const result: ModelTestResult =
      rawResult.latencyMs > 0
        ? { ...rawResult, latencyMs: Math.max(0, this.#now() - started) }
        : rawResult;
    const testedAt = new Date(this.#now()).toISOString();
    const existing = this.#runtimeState.get(target.id);
    if (result.ok) {
      this.#runtimeState.set(target.id, {
        cooldownUntil: null,
        lastErrorCode: null,
        lastStatus: "ok",
        lastTest: {
          ok: true,
          latencyMs: result.latencyMs,
          errorCode: null,
          testedAt,
        },
      });
    } else {
      this.#runtimeState.set(target.id, {
        cooldownUntil: existing?.cooldownUntil ?? null,
        lastErrorCode: result.errorCode,
        lastStatus: "error",
        lastTest: {
          ok: false,
          latencyMs: result.latencyMs,
          errorCode: result.errorCode,
          testedAt,
        },
      });
    }
    return {
      keyId: target.id,
      result,
      status: await this.status(),
    };
  }

  async test(): Promise<ModelTestResult> {
    const [settings, keys] = await Promise.all([this.#getSettings(), this.#loadKeys()]);
    const primary = keys[0];
    const started = this.#now();
    const result = await this.#gemini.test(
      settings.geminiTimeoutMs,
      settings.geminiModel,
      primary?.key,
    );
    const normalized: ModelTestResult =
      result.latencyMs > 0 ? { ...result, latencyMs: Math.max(0, this.#now() - started) } : result;
    if (primary) {
      const testedAt = new Date(this.#now()).toISOString();
      const existing = this.#runtimeState.get(primary.id);
      this.#runtimeState.set(primary.id, {
        cooldownUntil: normalized.ok ? null : (existing?.cooldownUntil ?? null),
        lastErrorCode: normalized.ok ? null : normalized.errorCode,
        lastStatus: normalized.ok ? "ok" : "error",
        lastTest: {
          ok: normalized.ok,
          latencyMs: normalized.latencyMs,
          errorCode: normalized.errorCode,
          testedAt,
        },
      });
    }
    return normalized;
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
    const effectiveTimeout = timeoutMs ?? Math.max(settings.geminiTimeoutMs, 30_000);
    const deadlineController = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const run = this.#executeWithFailover({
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
    return this.#executeWithFailover({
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
    return (await this.#executeWithFailover({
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
    return (await this.#executeWithFailover({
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
      const keys = await this.#loadKeys();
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
    readonly totalTimeoutMs: number;
    readonly signal?: AbortSignal;
    readonly deadlineSignal?: AbortSignal;
    readonly invoke: (
      apiKey: string,
      attemptTimeoutMs: number,
      attemptSignal?: AbortSignal,
    ) => Promise<unknown>;
  }): Promise<unknown> {
    if (options.signal?.aborted) {
      throw new SidecarError("timeout", "The Gemini request was aborted.", 502);
    }
    const keys = await this.#loadKeys();
    if (keys.length === 0) {
      throw new SidecarError("missing_key", "Save a Gemini API key first.", 400);
    }
    const candidates = this.#orderedCandidates(keys);
    const deadlineAt = this.#now() + options.totalTimeoutMs;
    const combinedSignal =
      options.signal && options.deadlineSignal
        ? AbortSignal.any([options.signal, options.deadlineSignal])
        : (options.signal ?? options.deadlineSignal);
    let lastError: SidecarError | null = null;

    for (let index = 0; index < candidates.length; index += 1) {
      const candidate = candidates[index]!;
      if (options.signal?.aborted || options.deadlineSignal?.aborted) {
        throw lastError ?? new SidecarError("timeout", "The Gemini request timed out.", 502);
      }
      const remainingMs = deadlineAt - this.#now();
      if (index > 0 && remainingMs <= 0) {
        break;
      }
      const attemptTimeoutMs = Math.max(50, remainingMs);

      try {
        const result = await options.invoke(candidate.key, attemptTimeoutMs, combinedSignal);
        const existing = this.#runtimeState.get(candidate.id);
        this.#runtimeState.set(candidate.id, {
          cooldownUntil: null,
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
            : new SidecarError(code, "The Gemini request failed.", 502);

        if (options.signal?.aborted || options.deadlineSignal?.aborted) {
          throw sidecarError;
        }
        if (code === "invalid_params" || !FAILOVER_CODES.has(code)) {
          throw sidecarError;
        }

        const cooldownMs = COOLDOWN_MS_BY_CODE[code] ?? 0;
        const existing = this.#runtimeState.get(candidate.id);
        this.#runtimeState.set(candidate.id, {
          cooldownUntil:
            cooldownMs > 0 ? this.#now() + cooldownMs : (existing?.cooldownUntil ?? null),
          lastErrorCode: code,
          lastStatus: "error",
          lastTest: existing?.lastTest ?? null,
        });
        await this.#logger.warn("gemini_key_failover", {
          keyId: candidate.id,
          errorCode: code,
          cooldownMs,
        });
        lastError = sidecarError;
      }
    }

    throw lastError ?? new SidecarError("provider_failed", "All Gemini API keys failed.", 502);
  }

  #orderedCandidates(keys: readonly StoredGeminiKey[]): readonly StoredGeminiKey[] {
    const now = this.#now();
    const available: StoredGeminiKey[] = [];
    const cooling: Array<{
      readonly entry: StoredGeminiKey;
      readonly cooldownUntil: number;
      readonly index: number;
    }> = [];

    for (let index = 0; index < keys.length; index += 1) {
      const entry = keys[index]!;
      const cooldownUntil = this.#runtimeState.get(entry.id)?.cooldownUntil ?? null;
      if (cooldownUntil !== null && cooldownUntil > now) {
        cooling.push({ entry, cooldownUntil, index });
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
      return available;
    }
    cooling.sort((a, b) => a.cooldownUntil - b.cooldownUntil || a.index - b.index);
    return cooling.map((item) => item.entry);
  }

  async #loadKeys(): Promise<readonly StoredGeminiKey[]> {
    const rawPool = await this.#secrets.readJson<unknown>(GEMINI_KEYS_SECRET_NAME);
    if (rawPool !== null) {
      if (!isRecord(rawPool) || rawPool.version !== 1 || !Array.isArray(rawPool.keys)) {
        throw new SidecarError("secret_read_failed", "Saved Gemini key pool is invalid.", 500);
      }
      const parsed: StoredGeminiKey[] = [];
      for (const item of rawPool.keys.slice(0, MAX_GEMINI_KEYS)) {
        if (!isRecord(item) || typeof item.id !== "string" || item.id.trim().length === 0) {
          continue;
        }
        if (typeof item.key !== "string") continue;
        const key = assertSecret(item.key, { min: 8, max: 512, label: "Gemini API key" });
        const label =
          typeof item.label === "string" ? item.label.trim().slice(0, MAX_LABEL_LENGTH) : "";
        const createdAt = typeof item.createdAt === "string" ? item.createdAt : "";
        this.#logger.registerSecret(key);
        parsed.push({ id: item.id, label, key, createdAt });
      }
      return parsed;
    }

    const legacy = await this.#secrets.read(LEGACY_GEMINI_SECRET_NAME).catch(() => null);
    if (!legacy) return [];
    const key = assertSecret(legacy, { min: 8, max: 512, label: "Gemini API key" });
    this.#logger.registerSecret(key);
    return [{ id: LEGACY_DEFAULT_KEY_ID, label: "", key, createdAt: "" }];
  }

  async #saveKeys(keys: readonly StoredGeminiKey[]): Promise<void> {
    const payload: StoredGeminiKeyPool = { version: 1, keys };
    await this.#secrets.writeJson(GEMINI_KEYS_SECRET_NAME, payload);
    await this.#secrets.clear(LEGACY_GEMINI_SECRET_NAME);
    const activeIds = new Set<string>();
    for (const entry of keys) {
      this.#logger.registerSecret(entry.key);
      activeIds.add(entry.id);
    }
    for (const id of this.#runtimeState.keys()) {
      if (!activeIds.has(id)) this.#runtimeState.delete(id);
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
