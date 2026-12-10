import { execFile } from "node:child_process";

import { SidecarError, upstream } from "./errors.ts";
import type { FetchLike } from "./auth.ts";
import { isRecord, jsonRequestHeaders, readBoundedResponse } from "./util.ts";

const MAGPIE_KEY_PATTERN = /^[A-Za-z0-9._~-]{16,256}$/u;
const SYSTEMCTL_PATH = "/usr/bin/systemctl";
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const LOGIN_REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

export function parseSystemdEnvironment(output: string): string | null {
  for (const line of output.split(/\r?\n/u)) {
    if (!line.startsWith("Environment=")) continue;
    const match = /(?:^|\s|Environment=)"?MAGPIE_WEB_KEY="?([A-Za-z0-9._~-]{16,256})"?/u.exec(line);
    if (match?.[1] !== undefined) return match[1];
  }
  return null;
}

export type CommandRunner = (
  command: string,
  args: readonly string[],
) => Promise<{ readonly stdout: string; readonly code: number }>;

export const defaultCommandRunner: CommandRunner = (command, args) =>
  new Promise((resolve) => {
    execFile(
      command,
      [...args],
      { encoding: "utf8", timeout: 3000, maxBuffer: 256 * 1024, windowsHide: true },
      (error, stdout) => {
        const code =
          error && typeof error === "object" && "code" in error && typeof error.code === "number"
            ? error.code
            : error
              ? 1
              : 0;
        resolve({ stdout: typeof stdout === "string" ? stdout : "", code });
      },
    );
  });

export async function readMagpieWebKey(
  input: {
    readonly processEnv?: NodeJS.ProcessEnv;
    readonly run?: CommandRunner;
  } = {},
): Promise<string> {
  const processEnv = input.processEnv ?? process.env;
  const fromEnv = processEnv.MAGPIE_WEB_KEY?.trim();
  if (fromEnv !== undefined && fromEnv.length > 0) {
    if (!MAGPIE_KEY_PATTERN.test(fromEnv)) {
      throw new SidecarError("magpie_key_unavailable", "MAGPIE_WEB_KEY is not a usable key.", 502);
    }
    return fromEnv;
  }
  const run = input.run ?? defaultCommandRunner;
  const result = await run(SYSTEMCTL_PATH, [
    "--user",
    "show",
    "-p",
    "Environment",
    "magpie.service",
  ]).catch(() => null);
  if (result === null || result.code !== 0) {
    throw new SidecarError(
      "magpie_key_unavailable",
      "Could not read the Magpie web key from the systemd user unit.",
      502,
    );
  }
  const key = parseSystemdEnvironment(result.stdout);
  if (key === null) {
    throw new SidecarError(
      "magpie_key_unavailable",
      "MAGPIE_WEB_KEY is not available in the Magpie user unit.",
      502,
    );
  }
  return key;
}

export class SerialQueue {
  #tail: Promise<unknown> = Promise.resolve();

  run<T>(task: () => Promise<T>): Promise<T> {
    const result = this.#tail.then(task, task);
    this.#tail = result.catch(() => undefined);
    return result;
  }
}

export interface MagpieClientOptions {
  readonly baseUrl: string;
  readonly getWebKey: () => Promise<string>;
  readonly fetchImpl?: FetchLike;
  readonly timeoutMs?: number;
}

interface MagpieCallOptions {
  readonly timeoutMs?: number;
}

export class MagpieClient {
  readonly #baseUrl: string;
  readonly #getWebKey: () => Promise<string>;
  readonly #fetch: FetchLike;
  readonly #timeoutMs: number;
  #cookie: string | null = null;
  #identity: string | null = null;

  constructor(options: MagpieClientOptions) {
    this.#baseUrl = options.baseUrl.replace(/\/+$/u, "");
    this.#getWebKey = options.getWebKey;
    this.#fetch = options.fetchImpl ?? globalThis.fetch;
    this.#timeoutMs = options.timeoutMs ?? 15000;
  }

  async call(pathname: string, body: unknown, options?: MagpieCallOptions): Promise<unknown> {
    const timeoutMs = options?.timeoutMs ?? this.#timeoutMs;
    const result = await this.#withSession((cookie) =>
      this.#request("POST", pathname, body, cookie, timeoutMs),
    );
    // A 200 with no JSON body is not proof that Magpie stored the change.
    if (result === null) {
      throw new SidecarError(
        "magpie_invalid_response",
        "Magpie returned an empty response for a write request.",
        502,
      );
    }
    return result;
  }

  /** Read-only Magpie endpoints, used to verify the authoritative library state. */
  async get(pathname: string): Promise<unknown> {
    return this.#withSession((cookie) =>
      this.#request("GET", pathname, undefined, cookie, this.#timeoutMs),
    );
  }

  async #withSession(send: (cookie: string | null) => Promise<Response>): Promise<unknown> {
    const key = await this.#getWebKey();
    const identity = `${this.#baseUrl}\0${key}`;
    if (this.#identity !== identity) {
      this.#cookie = null;
      this.#identity = identity;
    }
    await this.#login(key);
    const first = await send(this.#cookie);
    if (first.status !== 401) return this.#consume(first);
    await first.body?.cancel().catch(() => undefined);
    this.#cookie = null;
    await this.#login(key);
    return this.#consume(await send(this.#cookie));
  }

  async #login(key: string): Promise<void> {
    if (this.#cookie !== null) return;
    const url = new URL("/", this.#baseUrl);
    url.searchParams.set("k", key);
    let response: Response;
    try {
      response = await this.#fetch(url, {
        headers: { accept: "text/html,application/xhtml+xml" },
        // Magpie answers with `303 See Other`; following it would consume the
        // Set-Cookie on the first response and log in with nothing.
        redirect: "manual",
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
    } catch {
      throw upstream("magpie_unreachable", "Could not reach Magpie.");
    }
    const cookies = readSetCookies(response);
    await response.body?.cancel().catch(() => undefined);
    if (response.status === 401 || response.status === 403) {
      throw new SidecarError("magpie_auth_failed", "Magpie rejected the web key.", 502);
    }
    if (LOGIN_REDIRECT_STATUSES.has(response.status)) {
      // A redirect is the normal success path: the cookie already arrived above.
    } else if (response.status >= 400) {
      throw new SidecarError(
        "magpie_login_failed",
        "Magpie did not accept the login request.",
        502,
      );
    }
    if (cookies.length === 0) {
      throw new SidecarError("magpie_login_failed", "Magpie did not return a session cookie.", 502);
    }
    this.#cookie = cookies.join("; ");
  }

  async #request(
    method: "GET" | "POST",
    pathname: string,
    body: unknown,
    cookie: string | null,
    timeoutMs: number,
  ): Promise<Response> {
    const headers: Record<string, string> = {
      ...jsonRequestHeaders(),
      ...(cookie === null ? {} : { cookie }),
    };
    let response: Response;
    try {
      response = await this.#fetch(new URL(pathname, `${this.#baseUrl}/`), {
        method,
        headers,
        ...(method === "POST" ? { body: JSON.stringify(body ?? {}) } : {}),
        // API calls never redirect; an unexpected one is a misconfiguration we
        // must not treat as a successful write.
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw upstream("magpie_unreachable", "Could not reach Magpie.");
    }
    if (LOGIN_REDIRECT_STATUSES.has(response.status)) {
      await response.body?.cancel().catch(() => undefined);
      throw new SidecarError(
        "magpie_redirect_refused",
        "Magpie redirected an API request; refusing to follow it.",
        502,
      );
    }
    return response;
  }

  async #consume(response: Response): Promise<unknown> {
    // A streamed body without Content-Length is capped while it is read, so a
    // hostile or broken Magpie cannot make the sidecar buffer it all.
    const raw = await readBoundedResponse(
      response,
      MAX_RESPONSE_BYTES,
      "magpie_response_too_large",
    ).catch((error: unknown) => {
      if (error instanceof SidecarError) throw error;
      throw new SidecarError("magpie_response_too_large", "Magpie's response is too large.", 502);
    });
    const text = raw.toString("utf8");
    let parsed: unknown = null;
    let parsedOk = true;
    if (text.length > 0) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
        parsedOk = false;
      }
    }
    if (!response.ok) {
      throw new SidecarError(
        "magpie_http_error",
        `Magpie rejected the request (HTTP ${response.status}).`,
        502,
        // Only fixed, known-safe fields leave the sidecar. Echoing upstream
        // JSON would relay messages and paths the browser must not see.
        {
          httpStatus: response.status,
          ...(isRecord(parsed) &&
          typeof parsed.code === "string" &&
          /^[A-Za-z0-9._-]{1,64}$/u.test(parsed.code)
            ? { upstreamCode: parsed.code }
            : {}),
        },
      );
    }
    if (!parsedOk) {
      throw new SidecarError(
        "magpie_invalid_response",
        "Magpie returned a body that is not JSON.",
        502,
      );
    }
    return parsed;
  }
}

function readSetCookies(response: Response): string[] {
  const getSetCookie = (response.headers as { getSetCookie?: () => string[] }).getSetCookie;
  const raw =
    typeof getSetCookie === "function"
      ? getSetCookie.call(response.headers)
      : (() => {
          const joined = response.headers.get("set-cookie");
          return joined === null ? [] : joined.split(/,(?=[^;=]+=)/u);
        })();
  const cookies: string[] = [];
  for (const entry of raw) {
    const pair = entry.split(";")[0]?.trim() ?? "";
    if (pair.length === 0) continue;
    cookies.push(pair);
  }
  return cookies;
}
