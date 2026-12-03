import type { spawn } from "node:child_process";

import { SidecarError } from "../errors.ts";
import { ManagedProcess } from "../shared/subprocess.ts";
import type { JarvisLoginSession } from "./types.ts";

const START_TIMEOUT_MS = 10_000;
const LOGIN_TIMEOUT = "5m";
const LOGIN_TTL_MS = 5 * 60_000;
const CALLBACK_TIMEOUT_MS = 10_000;

export interface JarvisLoginManagerOptions {
  readonly resolveExecutable: () => Promise<string>;
  readonly environment: NodeJS.ProcessEnv;
  readonly fetchImpl?: typeof fetch;
  readonly spawnImpl?: typeof spawn;
  readonly now?: () => number;
}

interface ActiveLogin {
  readonly process: ReturnType<typeof ManagedProcess.spawnOnce>;
  readonly session: JarvisLoginSession;
  readonly timer: ReturnType<typeof setTimeout>;
}

export function extractAuthUrl(output: string): { authUrl: string; callbackPort: number } | null {
  let firstUrl: URL | null = null;
  for (const match of output.matchAll(/https?:\/\/[^\s"'<>]+/giu)) {
    let url: URL;
    try {
      url = new URL(match[0]);
    } catch {
      continue;
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") continue;
    firstUrl ??= url;
    const redirect =
      url.searchParams.get("callback_url") ??
      url.searchParams.get("redirect_url") ??
      url.searchParams.get("redirect_uri") ??
      url.searchParams.get("callback") ??
      url.searchParams.get("redirect") ??
      "";
    if (!redirect) continue;
    try {
      const parsedRedirect = new URL(redirect);
      const port = Number(parsedRedirect.port);
      if (Number.isInteger(port) && port > 0 && port <= 65535) {
        return { authUrl: url.toString(), callbackPort: port };
      }
    } catch {
      // Try next URL in output.
    }
  }
  if (!firstUrl) return null;
  const portMatch = /(?:127\.0\.0\.1|localhost):(\d{2,5})/iu.exec(output);
  if (portMatch?.[1]) {
    const port = Number(portMatch[1]);
    if (Number.isInteger(port) && port > 0 && port <= 65535) {
      return { authUrl: firstUrl.toString(), callbackPort: port };
    }
  }
  return null;
}

export function validateLoopbackCallbackUrl(rawUrl: string, expectedPort: number): URL {
  let url: URL;
  try {
    url = new URL(rawUrl.trim());
  } catch {
    throw new SidecarError("invalid_callback_url", "回调链接格式无效，请粘贴完整地址。", 400);
  }
  if (
    url.protocol !== "http:" ||
    (url.hostname !== "127.0.0.1" && url.hostname !== "localhost") ||
    Number(url.port) !== expectedPort ||
    url.username ||
    url.password ||
    url.hash
  ) {
    throw new SidecarError(
      "invalid_callback_url",
      `回调链接必须是当前登录会话的本机回环地址（端口 ${expectedPort}）。`,
      400,
    );
  }
  return new URL(`http://127.0.0.1:${expectedPort}${url.pathname}${url.search}`);
}

export class JarvisLoginManager {
  #active: ActiveLogin | null = null;
  readonly #now: () => number;
  readonly #options: JarvisLoginManagerOptions;

  constructor(options: JarvisLoginManagerOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
  }

  session(): JarvisLoginSession | null {
    return this.#active?.session ?? null;
  }

  async start(): Promise<JarvisLoginSession> {
    this.cancel();
    const executable = await this.#options.resolveExecutable();
    return await new Promise<JarvisLoginSession>((resolve, reject) => {
      let proc: ReturnType<typeof ManagedProcess.spawnOnce>;
      try {
        proc = ManagedProcess.spawnOnce({
          command: executable,
          args: ["login", "--no-browser", "--timeout", LOGIN_TIMEOUT],
          env: this.#options.environment,
          ...(this.#options.spawnImpl ? { spawnImpl: this.#options.spawnImpl } : {}),
        });
      } catch {
        reject(new SidecarError("not_installed", "未找到 jarvis CLI，请先安装。", 400));
        return;
      }

      let combined = "";
      let settled = false;
      const startTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        proc.stop();
        reject(new SidecarError("login_start_timeout", "启动 Jarvis 登录超时，请重试。", 504));
      }, START_TIMEOUT_MS);

      const onData = (chunk: string) => {
        if (settled) return;
        combined = (combined + chunk).slice(0, 32 * 1024);
        const parsed = extractAuthUrl(combined);
        if (!parsed) return;
        settled = true;
        clearTimeout(startTimer);
        const expiresAt = new Date(this.#now() + LOGIN_TTL_MS).toISOString();
        const session: JarvisLoginSession = {
          state: "running",
          authUrl: parsed.authUrl,
          callbackPort: parsed.callbackPort,
          expiresAt,
        };
        const ttlTimer = setTimeout(() => {
          this.cancel();
        }, LOGIN_TTL_MS);
        this.#active = { process: proc, session, timer: ttlTimer };
        proc.child.once("close", () => {
          if (this.#active?.process === proc) {
            clearTimeout(this.#active.timer);
            this.#active = null;
          }
        });
        resolve(session);
      };

      proc.child.stdout.setEncoding("utf8").on("data", onData);
      proc.child.stderr.setEncoding("utf8").on("data", onData);
      proc.child.once("error", () => {
        if (settled) return;
        settled = true;
        clearTimeout(startTimer);
        reject(new SidecarError("not_installed", "未找到 jarvis CLI，请先安装。", 400));
      });
      proc.child.once("close", () => {
        if (settled) return;
        settled = true;
        clearTimeout(startTimer);
        reject(new SidecarError("login_start_failed", "Jarvis 登录进程提前退出，请重试。", 502));
      });
    });
  }

  async complete(callbackUrl: string): Promise<void> {
    const active = this.#active;
    if (!active) {
      throw new SidecarError(
        "login_not_active",
        "当前没有进行中的 Jarvis 登录会话，请重新发起。",
        400,
      );
    }
    const target = validateLoopbackCallbackUrl(callbackUrl, active.session.callbackPort);
    const fetchImpl = this.#options.fetchImpl ?? fetch;
    const response = await fetchImpl(target, {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(CALLBACK_TIMEOUT_MS),
    }).catch(() => {
      throw new SidecarError("callback_failed", "无法把回调地址送达本机 jarvis 登录端口。", 502);
    });
    if (!response.ok && response.status >= 400) {
      throw new SidecarError(
        "callback_rejected",
        `本机 jarvis 登录端口拒绝了回调（HTTP ${response.status}）。`,
        400,
      );
    }
    await new Promise<void>((resolve) => {
      if (active.process.child.exitCode !== null) {
        resolve();
        return;
      }
      const timer = setTimeout(resolve, 3_000);
      active.process.child.once("close", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  cancel(): void {
    const active = this.#active;
    if (!active) return;
    this.#active = null;
    clearTimeout(active.timer);
    active.process.stop();
  }
}
