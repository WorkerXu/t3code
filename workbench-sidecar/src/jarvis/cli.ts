import type { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";

import { ManagedProcess } from "../shared/subprocess.ts";
import { isRecord } from "../util.ts";
import type { JarvisProject } from "./types.ts";

const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const PROJECT_PAGE_SIZE = 100;

export interface JarvisCommandResult {
  readonly ok: boolean;
  readonly data: unknown;
  readonly errorCode: string | null;
  readonly errorMessage: string | null;
}

export interface JarvisCommandOptions {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface JarvisVersionInfo {
  readonly version: string | null;
  readonly platform: string | null;
  readonly errorCode: string | null;
}

export interface JarvisAuthUser {
  readonly id: number;
  readonly name: string;
}

export interface JarvisAuthInfo {
  readonly user: JarvisAuthUser | null;
  readonly errorCode: string | null;
}

export interface JarvisBugListOptions {
  readonly createdByMe?: boolean;
  readonly statuses?: readonly number[];
  readonly priorities?: readonly number[];
  readonly title?: string;
  readonly page?: number;
  readonly pageSize?: number;
}

export interface JarvisBugPage {
  readonly list: Record<string, unknown>[];
  readonly total: number;
  readonly errorCode: string | null;
}

export interface JarvisCliOptions {
  readonly executable?: string;
  readonly resolveExecutable?: () => Promise<string | null>;
  readonly env?: NodeJS.ProcessEnv;
  readonly spawnImpl?: typeof spawn;
}

export function jarvisBinaryPath(dataDir: string): string {
  return path.join(dataDir, "bin", "jarvis");
}

export function jarvisEnvironment(
  _dataDir: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const home = baseEnv.HOME?.trim() || os.homedir();
  return {
    ...baseEnv,
    HOME: home,
    PATH: baseEnv.PATH?.trim() || "/usr/local/bin:/usr/bin:/bin",
  };
}

function classifyJarvisError(result: JarvisCommandResult): string {
  if (
    result.errorCode === "not_installed" ||
    result.errorCode === "timeout" ||
    result.errorCode === "cancelled"
  ) {
    return result.errorCode;
  }
  const combined = `${result.errorCode ?? ""} ${result.errorMessage ?? ""}`.toLowerCase();
  if (
    /尚未登录|未登录|unauthenticated|unauthorized|invalid_credentials|not logged|login required|请先运行\s*jarvis\s*login|token|401/iu.test(
      combined,
    )
  ) {
    return "not_logged_in";
  }
  if (
    /network|econn|enotfound|dial tcp|i\/o timeout|timed out|tls|handshake|proxy|eof|无法连接|网络|连接超时/iu.test(
      combined,
    )
  ) {
    return "network";
  }
  return result.errorCode ?? "cli_failed";
}

function parseJarvisOutput(stdout: string, stderr: string): JarvisCommandResult {
  const records: Record<string, unknown>[] = [];
  for (const line of `${stdout}\n${stderr}`.split(/\r?\n/u)) {
    const trimmedLine = line.trim();
    if (!trimmedLine.startsWith("{") || !trimmedLine.endsWith("}")) continue;
    try {
      const value: unknown = JSON.parse(trimmedLine);
      if (isRecord(value)) records.push(value);
    } catch {
      // Partial or non-JSON log line.
    }
  }
  let terminal: Record<string, unknown> | null = null;
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const candidate = records[index];
    if (candidate && typeof candidate.ok === "boolean") {
      terminal = candidate;
      break;
    }
  }
  if (terminal) {
    if (terminal.ok === true) {
      return {
        ok: true,
        data: terminal.data ?? null,
        errorCode: null,
        errorMessage: null,
      };
    }
    const err = isRecord(terminal.error) ? terminal.error : null;
    return {
      ok: false,
      data: null,
      errorCode: typeof err?.code === "string" && err.code.trim() ? err.code.trim() : "cli_failed",
      errorMessage:
        typeof err?.message === "string" && err.message.trim()
          ? err.message.trim().slice(0, 500)
          : "jarvis CLI returned an error",
    };
  }
  const trimmed = stdout.trim();
  if (!trimmed) {
    const errText = stderr.trim();
    return {
      ok: false,
      data: null,
      errorCode: "cli_failed",
      errorMessage: errText ? errText.slice(0, 500) : "jarvis CLI produced no output",
    };
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return {
      ok: true,
      data: parsed,
      errorCode: null,
      errorMessage: null,
    };
  } catch {
    return {
      ok: false,
      data: null,
      errorCode: "invalid_response",
      errorMessage: "jarvis CLI returned invalid JSON",
    };
  }
}

function objectData(result: JarvisCommandResult): Record<string, unknown> | null {
  return result.ok && isRecord(result.data) ? result.data : null;
}

function positiveInt(value: unknown): number | null {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return value;
  if (typeof value === "string" && /^[1-9][0-9]*$/u.test(value)) {
    const num = Number(value);
    return Number.isSafeInteger(num) ? num : null;
  }
  return null;
}

export class JarvisCli {
  readonly defaultExecutable: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly #options: JarvisCliOptions;

  constructor(dataDir: string, options: JarvisCliOptions = {}) {
    this.#options = options;
    this.defaultExecutable = options.executable ?? jarvisBinaryPath(dataDir);
    this.environment = jarvisEnvironment(dataDir, options.env);
  }

  get executable(): string {
    return this.defaultExecutable;
  }

  async resolveExecutable(): Promise<string> {
    if (this.#options.resolveExecutable) {
      const override = await this.#options.resolveExecutable().catch(() => null);
      if (override) return override;
    }
    return this.defaultExecutable;
  }

  async version(signal?: AbortSignal): Promise<JarvisVersionInfo> {
    const result = await this.run(["version", "--json"], {
      timeoutMs: 4_000,
      ...(signal ? { signal } : {}),
    });
    const data = objectData(result);
    if (!result.ok || !data) {
      return {
        version: null,
        platform: null,
        errorCode: classifyJarvisError(result),
      };
    }
    const version =
      typeof data.version === "string" && data.version.trim() ? data.version.trim() : null;
    const platform =
      typeof data.platform === "string" && data.platform.trim()
        ? data.platform.trim()
        : typeof data.os === "string" && typeof data.arch === "string"
          ? `${data.os}-${data.arch}`
          : null;
    return { version, platform, errorCode: null };
  }

  async auth(signal?: AbortSignal): Promise<JarvisAuthInfo> {
    const result = await this.run(["auth", "status", "--json"], {
      timeoutMs: 5_000,
      ...(signal ? { signal } : {}),
    });
    const data = objectData(result);
    if (!result.ok || !data) {
      return {
        user: null,
        errorCode: classifyJarvisError(result),
      };
    }
    if (data.authenticated === false || data.loggedIn === false) {
      return { user: null, errorCode: "not_logged_in" };
    }
    const userSource = isRecord(data.user) ? data.user : data;
    const id = positiveInt(userSource.user_id ?? userSource.id ?? userSource.userId);
    const name =
      typeof userSource.name === "string" && userSource.name.trim()
        ? userSource.name.trim()
        : typeof userSource.userName === "string" && userSource.userName.trim()
          ? userSource.userName.trim()
          : typeof userSource.nickname === "string" && userSource.nickname.trim()
            ? userSource.nickname.trim()
            : null;
    if (id === null || name === null) {
      return { user: null, errorCode: "not_logged_in" };
    }
    return { user: { id, name }, errorCode: null };
  }

  async projectList(
    query?: string,
    signal?: AbortSignal,
  ): Promise<{ projects: JarvisProject[]; complete: boolean; errorCode: string | null }> {
    const seen = new Set<number>();
    const projects: JarvisProject[] = [];
    const trimmed = query?.trim() ?? "";
    const args = trimmed
      ? [
          "project",
          "list",
          "--scope",
          "visible",
          "--name",
          trimmed,
          "--page-size",
          String(PROJECT_PAGE_SIZE),
          "--json",
        ]
      : ["project", "list", "--json"];
    const result = await this.run(args, {
      timeoutMs: 15_000,
      ...(signal ? { signal } : {}),
    });
    const data = objectData(result);
    if (!result.ok || !data) {
      return {
        projects,
        complete: false,
        errorCode: classifyJarvisError(result),
      };
    }
    const list = Array.isArray(data.list)
      ? data.list
      : Array.isArray(data.projects)
        ? data.projects
        : [];
    for (const row of list) {
      if (!isRecord(row)) continue;
      const id = positiveInt(row.id ?? row.projectId);
      const name =
        typeof row.name === "string" && row.name.trim()
          ? row.name.trim()
          : typeof row.projectName === "string" && row.projectName.trim()
            ? row.projectName.trim()
            : null;
      if (id === null || name === null || seen.has(id)) continue;
      seen.add(id);
      projects.push({ id, name });
    }
    const total = typeof data.total === "number" && Number.isFinite(data.total) ? data.total : null;
    const complete = data.complete !== false && (total === null || total <= projects.length);
    return { projects, complete, errorCode: null };
  }

  async bugList(
    projectId: number,
    options: JarvisBugListOptions = {},
    signal?: AbortSignal,
  ): Promise<JarvisBugPage> {
    const args = ["bug", "list", "--project-id", String(projectId), "--json"];
    if (options.createdByMe) args.push("--created-by-me");
    if (options.statuses && options.statuses.length > 0) {
      args.push("--status", options.statuses.join(","));
    }
    if (options.priorities && options.priorities.length > 0) {
      args.push("--priority", options.priorities.join(","));
    }
    if (options.title?.trim()) {
      args.push("--title", options.title.trim());
    }
    if (options.page !== undefined) args.push("--page", String(options.page));
    if (options.pageSize !== undefined) args.push("--page-size", String(options.pageSize));
    const result = await this.run(args, {
      timeoutMs: 8_000,
      ...(signal ? { signal } : {}),
    });
    const data = objectData(result);
    if (!result.ok || !data) {
      return {
        list: [],
        total: 0,
        errorCode: classifyJarvisError(result),
      };
    }
    const list = Array.isArray(data.list) ? data.list.filter(isRecord) : [];
    const total =
      typeof data.total === "number" && Number.isSafeInteger(data.total) && data.total >= 0
        ? data.total
        : list.length;
    return { list, total, errorCode: null };
  }

  async bugDetail(
    projectId: number,
    bugId: number,
    signal?: AbortSignal,
  ): Promise<{ data: Record<string, unknown> | null; errorCode: string | null }> {
    const result = await this.run(
      ["bug", "detail", "--project-id", String(projectId), "--bug-id", String(bugId), "--json"],
      { timeoutMs: 4_000, ...(signal ? { signal } : {}) },
    );
    const data = objectData(result);
    return {
      data,
      errorCode: result.ok
        ? data === null
          ? "invalid_response"
          : null
        : classifyJarvisError(result),
    };
  }

  async run(
    args: readonly string[],
    options: JarvisCommandOptions = {},
  ): Promise<JarvisCommandResult> {
    const cancelled: JarvisCommandResult = {
      ok: false,
      data: null,
      errorCode: "cancelled",
      errorMessage: "jarvis CLI request was cancelled",
    };
    if (options.signal?.aborted) return cancelled;
    const executable = await this.resolveExecutable();
    if (options.signal?.aborted) return cancelled;

    return await new Promise<JarvisCommandResult>((resolve) => {
      let stdout = "";
      let stderr = "";
      let settled = false;
      const settle = (result: JarvisCommandResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
        resolve(result);
      };
      const onAbort = () => {
        proc.stop();
        settle(cancelled);
      };
      let proc: ReturnType<typeof ManagedProcess.spawnOnce>;
      try {
        proc = ManagedProcess.spawnOnce({
          command: executable,
          args,
          env: this.environment,
          ...(this.#options.spawnImpl ? { spawnImpl: this.#options.spawnImpl } : {}),
        });
      } catch {
        resolve({
          ok: false,
          data: null,
          errorCode: "not_installed",
          errorMessage: "jarvis CLI could not start",
        });
        return;
      }
      const { child } = proc;
      const timer = setTimeout(() => {
        proc.stop();
        settle({
          ok: false,
          data: null,
          errorCode: "timeout",
          errorMessage: "jarvis CLI timed out",
        });
      }, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
      options.signal?.addEventListener("abort", onAbort, { once: true });
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        if (stdout.length >= MAX_OUTPUT_BYTES) return;
        stdout = (stdout + chunk).slice(0, MAX_OUTPUT_BYTES);
      });
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
        if (stderr.length >= MAX_OUTPUT_BYTES) return;
        stderr = (stderr + chunk).slice(0, MAX_OUTPUT_BYTES);
      });
      child.once("error", () => {
        settle({
          ok: false,
          data: null,
          errorCode: "not_installed",
          errorMessage: "jarvis CLI could not start",
        });
      });
      child.once("close", () => {
        settle(parseJarvisOutput(stdout, stderr));
      });
      if (options.signal?.aborted) onAbort();
    });
  }
}
