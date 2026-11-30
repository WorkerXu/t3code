import { spawn, type ChildProcessByStdio } from "node:child_process";
import os from "node:os";
import path from "node:path";
import type { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";

import { Logger } from "./logger.ts";

type PipedChild = ChildProcessByStdio<null, Readable, Readable>;

export interface ManagedProcessOptions {
  readonly dataDir: string;
  readonly name: string;
  readonly command: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly initialDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly stableMs?: number;
  readonly stopGraceMs?: number;
  readonly maxLogLineBytes?: number;
  readonly onUnexpectedExit?: (status: {
    readonly code: number | null;
    readonly signal: NodeJS.Signals | null;
  }) => void;
  readonly onStdoutLine?: (line: string) => void;
  readonly onStderrLine?: (line: string) => void;
  readonly logStdout?: boolean;
  readonly logStderr?: boolean;
}

export interface ManagedProcessStatus {
  readonly name: string;
  readonly pid: number | null;
  readonly running: boolean;
  readonly restarts: number;
  readonly stopping: boolean;
  readonly lastExit: {
    readonly code: number | null;
    readonly signal: NodeJS.Signals | null;
  } | null;
}

export class ManagedProcess {
  static spawnOnce(options: {
    readonly command: string;
    readonly args: readonly string[];
    readonly env: NodeJS.ProcessEnv;
    readonly spawnImpl?: typeof spawn;
  }): { readonly child: PipedChild; readonly stop: () => void } {
    const child = (options.spawnImpl ?? spawn)(options.command, [...options.args], {
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let closed = false;
    let force: NodeJS.Timeout | undefined;
    child.once("close", () => {
      closed = true;
      clearTimeout(force);
    });
    return {
      child,
      stop() {
        if (closed || force) return;
        child.kill("SIGTERM");
        force = setTimeout(() => child.kill("SIGKILL"), 750);
        force.unref();
      },
    };
  }

  readonly #options: ManagedProcessOptions & {
    readonly initialDelayMs: number;
    readonly maxDelayMs: number;
    readonly stableMs: number;
    readonly stopGraceMs: number;
    readonly maxLogLineBytes: number;
  };
  readonly #logger: Logger;
  #child: PipedChild | null = null;
  #pid: number | null = null;
  #stopping = false;
  #restartTimer: NodeJS.Timeout | null = null;
  #restarts = 0;
  #lastStart = 0;
  #lastExit: { readonly code: number | null; readonly signal: NodeJS.Signals | null } | null = null;
  #closed: Promise<void> = Promise.resolve();

  constructor(options: ManagedProcessOptions) {
    this.#options = {
      ...options,
      initialDelayMs: options.initialDelayMs ?? 1_000,
      maxDelayMs: options.maxDelayMs ?? 30_000,
      stableMs: options.stableMs ?? 60_000,
      stopGraceMs: options.stopGraceMs ?? 5_000,
      maxLogLineBytes: options.maxLogLineBytes ?? 8 * 1024,
    };
    const safeName = options.name.replace(/[^a-z0-9_-]+/giu, "-").slice(0, 40) || "process";
    this.#logger = new Logger(options.dataDir, { fileName: `process-${safeName}.log` });
  }

  get pid(): number | null {
    return this.#pid;
  }

  status(): ManagedProcessStatus {
    return {
      name: this.#options.name,
      pid: this.#pid,
      running: this.#child !== null,
      restarts: this.#restarts,
      stopping: this.#stopping,
      lastExit: this.#lastExit,
    };
  }

  start(): void {
    if (this.#stopping || this.#child) return;
    this.#spawn();
  }

  async stop(): Promise<void> {
    this.#stopping = true;
    if (this.#restartTimer) {
      clearTimeout(this.#restartTimer);
      this.#restartTimer = null;
    }
    const child = this.#child;
    if (child) {
      const pid = child.pid;
      const exited = new Promise<void>((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) resolve();
        else child.once("exit", () => resolve());
      });
      if (pid !== undefined) signalProcessGroup(pid, "SIGTERM");
      await Promise.race([exited, wait(this.#options.stopGraceMs)]);
      if (this.#child) {
        if (pid !== undefined) signalProcessGroup(pid, "SIGKILL");
        await Promise.race([exited, wait(1_000)]);
      }
      this.#child = null;
      this.#pid = null;
    }
    await this.#closed.catch(() => undefined);
    await this.#logger.info("process_stopped", { name: this.#options.name });
    await this.#logger.close();
  }

  #spawn(): void {
    let child: PipedChild;
    try {
      child = spawn(this.#options.command, [...(this.#options.args ?? [])], {
        cwd: this.#options.cwd,
        env: this.#options.env,
        // oxlint-disable-next-line t3code/no-global-process-runtime -- standalone Node sidecar outside Effect runtime
        detached: os.platform() !== "win32",
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      void this.#logger.error("process_spawn_failed", {
        name: this.#options.name,
        command: path.basename(this.#options.command),
        error,
      });
      this.#scheduleRestart();
      return;
    }
    this.#child = child;
    this.#pid = child.pid ?? null;
    this.#lastStart = Date.now();
    this.#closed = new Promise((resolve) => child.once("close", () => resolve()));
    void this.#logger.info("process_started", {
      name: this.#options.name,
      command: path.basename(this.#options.command),
      pid: this.#pid,
    });
    child.once("error", (error) => {
      if (this.#child !== child) return;
      void this.#logger.error("process_error", {
        name: this.#options.name,
        pid: this.#pid,
        error,
      });
      this.#child = null;
      this.#pid = null;
      if (!this.#stopping) this.#scheduleRestart();
    });
    child.once("exit", (code, signal) => {
      if (this.#child !== child) return;
      this.#child = null;
      this.#pid = null;
      this.#lastExit = { code, signal };
      void this.#logger.warn("process_exited", {
        name: this.#options.name,
        code,
        signal,
        unexpected: !this.#stopping,
      });
      if (this.#stopping) return;
      this.#options.onUnexpectedExit?.({ code, signal });
      if (Date.now() - this.#lastStart >= this.#options.stableMs) {
        this.#restarts = 0;
      }
      this.#scheduleRestart();
    });
    this.#pipeLines(
      child.stdout,
      "stdout",
      this.#options.logStdout !== false,
      this.#options.onStdoutLine,
    );
    this.#pipeLines(
      child.stderr,
      "stderr",
      this.#options.logStderr !== false,
      this.#options.onStderrLine,
    );
  }

  #scheduleRestart(): void {
    if (this.#stopping || this.#restartTimer) return;
    const delayMs = Math.min(
      this.#options.maxDelayMs,
      this.#options.initialDelayMs * 2 ** Math.min(this.#restarts, 10),
    );
    this.#restarts += 1;
    this.#restartTimer = setTimeout(() => {
      this.#restartTimer = null;
      if (!this.#stopping) this.#spawn();
    }, delayMs);
    this.#restartTimer.unref();
  }

  #pipeLines(
    stream: Readable,
    channel: "stdout" | "stderr",
    shouldLog: boolean,
    observer?: (line: string) => void,
  ): void {
    const decoder = new StringDecoder("utf8");
    const limit = this.#options.maxLogLineBytes;
    let buffer = "";
    const emit = (rawLine: string) => {
      const line = rawLine.length > limit ? rawLine.slice(0, limit) : rawLine;
      if (!line) return;
      if (shouldLog) {
        void this.#logger.debug(`process_${channel}`, { name: this.#options.name, line });
      }
      observer?.(line);
    };
    stream.on("data", (chunk: Buffer) => {
      buffer += decoder.write(chunk);
      for (;;) {
        const index = buffer.indexOf("\n");
        if (index === -1) break;
        emit(buffer.slice(0, index).replace(/\r$/u, ""));
        buffer = buffer.slice(index + 1);
      }
      if (buffer.length > limit * 2) {
        emit(buffer.slice(0, limit));
        buffer = "";
      }
    });
    stream.on("end", () => {
      const rest = (buffer + decoder.end()).replace(/\r$/u, "");
      if (rest) emit(rest);
    });
  }
}

function signalProcessGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    // oxlint-disable-next-line t3code/no-global-process-runtime -- standalone Node sidecar outside Effect runtime
    if (os.platform() !== "win32") {
      process.kill(-pid, signal);
      return;
    }
  } catch {
    // Fall back to signaling the direct child PID.
  }
  try {
    process.kill(pid, signal);
  } catch {
    // Already exited.
  }
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
  });
}
