import { SidecarError } from "../errors.ts";
import {
  GeminiClient,
  type GeminiDecisionRequest,
  type GeminiGenerateInput,
  type ModelTestResult,
} from "./geminiClient.ts";
import type { Logger } from "./logger.ts";
import { assertSecret } from "./sanitize.ts";
import type { SecretStatus, SecretStore } from "./secrets.ts";
import type { WorkbenchSettings } from "./settingsStore.ts";

const GEMINI_SECRET_NAME = "gemini.api-key";

export interface ModelServiceStatus {
  readonly provider: "gemini";
  readonly modelName: string;
  readonly timeoutMs: number;
  readonly gemini: SecretStatus;
}

export interface ModelTestJob {
  readonly state: "idle" | "running" | "done";
  readonly result?: ModelTestResult;
}

export class ModelService {
  readonly #gemini: GeminiClient;
  readonly #secrets: SecretStore;
  readonly #logger: Logger;
  readonly #getSettings: () => Promise<WorkbenchSettings>;
  readonly #now: () => number;
  #testJob: ModelTestJob = { state: "idle" };
  #testPromise: Promise<ModelTestJob> | null = null;

  constructor(options: {
    readonly secrets: SecretStore;
    readonly logger: Logger;
    readonly getSettings: () => Promise<WorkbenchSettings>;
    readonly getTestOrigin?: () => Promise<string | null>;
    readonly gemini?: GeminiClient;
    readonly now?: () => number;
  }) {
    this.#secrets = options.secrets;
    this.#logger = options.logger;
    this.#getSettings = options.getSettings;
    this.#now = options.now ?? Date.now;
    this.#gemini =
      options.gemini ??
      new GeminiClient({
        getApiKey: () => options.secrets.read(GEMINI_SECRET_NAME),
        ...(options.getTestOrigin ? { getTestOrigin: options.getTestOrigin } : {}),
        logger: options.logger,
      });
  }

  async status(): Promise<ModelServiceStatus> {
    const [settings, gemini] = await Promise.all([
      this.#getSettings(),
      this.#secrets.status(GEMINI_SECRET_NAME),
    ]);
    return {
      provider: "gemini",
      modelName: settings.geminiModel,
      timeoutMs: settings.geminiTimeoutMs,
      gemini,
    };
  }

  async setKey(rawKey: unknown): Promise<ModelServiceStatus> {
    const key = assertSecret(rawKey, { min: 8, max: 512, label: "Gemini API key" });
    await this.#secrets.set(GEMINI_SECRET_NAME, key);
    this.#logger.registerSecret(key);
    return this.status();
  }

  async clearKey(): Promise<ModelServiceStatus> {
    const previous = await this.#secrets.read(GEMINI_SECRET_NAME).catch(() => null);
    await this.#secrets.clear(GEMINI_SECRET_NAME);
    if (previous) this.#logger.forgetSecret(previous);
    return this.status();
  }

  async test(): Promise<ModelTestResult> {
    const settings = await this.#getSettings();
    const started = this.#now();
    const result = await this.#gemini.test(settings.geminiTimeoutMs, settings.geminiModel);
    if (result.latencyMs > 0) {
      return { ...result, latencyMs: Math.max(0, this.#now() - started) };
    }
    return result;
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
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        this.#gemini.decisions(request, effectiveTimeout),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new SidecarError("timeout", "The Gemini decision timed out.", 504)),
            effectiveTimeout,
          );
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async generateContent(input: Omit<GeminiGenerateInput, "model">): Promise<unknown> {
    const settings = await this.#getSettings();
    return this.#gemini.generateContent({
      ...input,
      model: settings.geminiModel,
      timeoutMs: input.timeoutMs ?? settings.geminiTimeoutMs,
    });
  }
}
