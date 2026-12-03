import { spawn } from "node:child_process";
import os from "node:os";
import { StringDecoder } from "node:string_decoder";

export interface ExecCommandInput {
  readonly command: string;
  readonly args: readonly string[];
  readonly stdin?: string;
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
  readonly onStderrChunk?: (chunk: string) => void;
  readonly signal?: AbortSignal;
}

export interface ExecCommandOutput {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly cancelled?: boolean;
}

export type ExecCommandRunner = (input: ExecCommandInput) => Promise<ExecCommandOutput>;

const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

export const runCommand: ExecCommandRunner = (input) =>
  new Promise((resolve, reject) => {
    if (input.signal?.aborted) {
      resolve({
        exitCode: null,
        signal: "SIGTERM",
        stdout: "",
        stderr: "",
        timedOut: false,
        cancelled: true,
      });
      return;
    }

    const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const maxOutputBytes = input.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    // oxlint-disable-next-line t3code/no-global-process-runtime -- standalone Node sidecar outside Effect runtime
    const useProcessGroup = os.platform() !== "win32";
    let child;
    try {
      child = spawn(input.command, [...input.args], {
        cwd: input.cwd,
        env: input.env ?? process.env,
        shell: false,
        detached: useProcessGroup,
        stdio: [input.stdin !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      reject(error);
      return;
    }

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    const stderrDecoder = input.onStderrChunk ? new StringDecoder("utf8") : null;
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    let cancelled = false;
    let settled = false;
    let terminating = false;
    let killTimer: NodeJS.Timeout | undefined;

    const killProcess = (sig: NodeJS.Signals) => {
      if (useProcessGroup && typeof child.pid === "number" && child.pid > 0) {
        try {
          process.kill(-child.pid, sig);
          return;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException | null)?.code;
          if (code === "ESRCH") return;
        }
      }
      try {
        child.kill(sig);
      } catch {
        // Process already exited.
      }
    };

    const terminate = () => {
      if (settled || terminating) return;
      terminating = true;
      killProcess("SIGTERM");
      killTimer = setTimeout(() => {
        if (!settled) killProcess("SIGKILL");
      }, 1_000);
      killTimer.unref();
    };

    const onAbort = () => {
      cancelled = true;
      terminate();
    };

    const cleanup = () => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      input.signal?.removeEventListener("abort", onAbort);
    };

    input.signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, timeoutMs);
    timer.unref();

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdoutBytes >= maxOutputBytes) return;
      const remaining = maxOutputBytes - stdoutBytes;
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      stdoutChunks.push(slice);
      stdoutBytes += slice.length;
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      if (input.onStderrChunk && stderrDecoder) {
        const text = stderrDecoder.write(chunk);
        if (text.length > 0) {
          try {
            input.onStderrChunk(text);
          } catch {
            // Keep process lifecycle resilient to callback failures.
          }
        }
      }
      if (stderrBytes >= maxOutputBytes) return;
      const remaining = maxOutputBytes - stderrBytes;
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      stderrChunks.push(slice);
      stderrBytes += slice.length;
    });

    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    });

    child.once("close", (exitCode, signal) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (input.onStderrChunk && stderrDecoder) {
        const tail = stderrDecoder.end();
        if (tail.length > 0) {
          try {
            input.onStderrChunk(tail);
          } catch {
            // Ignore callback failures on stream close.
          }
        }
      }
      resolve({
        exitCode,
        signal,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        timedOut,
        cancelled,
      });
    });

    if (input.stdin !== undefined && child.stdin) {
      child.stdin.on("error", () => undefined);
      child.stdin.end(input.stdin, "utf8");
    }
  });
