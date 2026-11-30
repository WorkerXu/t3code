import { appendFile, chmod, mkdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";

import { sanitizeForLog } from "./sanitize.ts";

type LogLevel = "debug" | "info" | "warn" | "error";

export interface LoggerOptions {
  readonly maxBytes?: number;
  readonly maxFiles?: number;
  readonly fileName?: string;
}

export class Logger {
  readonly #directory: string;
  readonly #file: string;
  readonly #maxBytes: number;
  readonly #maxFiles: number;
  readonly #secrets = new Set<string>();
  #queue: Promise<void> = Promise.resolve();
  #closed = false;

  constructor(dataDir: string, options: LoggerOptions = {}) {
    this.#directory = path.join(dataDir, "logs");
    this.#file = path.join(this.#directory, options.fileName ?? "workbench.log");
    this.#maxBytes = options.maxBytes ?? 1024 * 1024;
    this.#maxFiles = options.maxFiles ?? 3;
  }

  registerSecret(value: string | null | undefined): void {
    if (value && value.length >= 4) this.#secrets.add(value);
  }

  forgetSecret(value: string | null | undefined): void {
    if (value) this.#secrets.delete(value);
  }

  debug(event: string, fields: Record<string, unknown> = {}): Promise<void> {
    return this.log("debug", event, fields);
  }

  info(event: string, fields: Record<string, unknown> = {}): Promise<void> {
    return this.log("info", event, fields);
  }

  warn(event: string, fields: Record<string, unknown> = {}): Promise<void> {
    return this.log("warn", event, fields);
  }

  error(event: string, fields: Record<string, unknown> = {}): Promise<void> {
    return this.log("error", event, fields);
  }

  log(level: LogLevel, event: string, fields: Record<string, unknown> = {}): Promise<void> {
    if (this.#closed) return Promise.resolve();
    const sanitizedFields = sanitizeForLog(fields, { secrets: this.#secrets });
    const entry = {
      time: new Date().toISOString(),
      level,
      event: sanitizeForLog(event, { secrets: this.#secrets, maxString: 200 }),
      ...(typeof sanitizedFields === "object" && sanitizedFields !== null
        ? (sanitizedFields as Record<string, unknown>)
        : {}),
    };
    const line = `${JSON.stringify(entry).slice(0, 16_384)}\n`;
    this.#queue = this.#queue.then(() => this.#append(line)).catch(() => undefined);
    return this.#queue;
  }

  async close(): Promise<void> {
    this.#closed = true;
    await this.#queue;
  }

  async #append(line: string): Promise<void> {
    await mkdir(this.#directory, { recursive: true, mode: 0o700 });
    await chmod(this.#directory, 0o700).catch(() => undefined);
    const current = await stat(this.#file).catch(() => undefined);
    if (current && current.size + Buffer.byteLength(line) > this.#maxBytes) {
      await this.#rotate();
    }
    await appendFile(this.#file, line, { mode: 0o600 });
    await chmod(this.#file, 0o600).catch(() => undefined);
  }

  async #rotate(): Promise<void> {
    if (this.#maxFiles <= 0) {
      await rm(this.#file, { force: true });
      return;
    }
    await rm(`${this.#file}.${String(this.#maxFiles)}`, { force: true }).catch(() => undefined);
    for (let index = this.#maxFiles - 1; index >= 1; index -= 1) {
      await rename(`${this.#file}.${String(index)}`, `${this.#file}.${String(index + 1)}`).catch(
        () => undefined,
      );
    }
    await rename(this.#file, `${this.#file}.1`).catch(() => undefined);
  }
}
