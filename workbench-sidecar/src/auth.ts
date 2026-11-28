import { SidecarError, upstream } from "./errors.ts";
import { isRecord } from "./util.ts";

export type FetchLike = typeof globalThis.fetch;

export interface AuthOptions {
  readonly origin: string;
  readonly fetchImpl?: FetchLike;
  readonly timeoutMs?: number;
  readonly now?: () => number;
  readonly cacheTtlMs?: number;
}

export class LocalEnvironmentResolver {
  readonly #origin: string;
  readonly #fetch: FetchLike;
  readonly #timeoutMs: number;
  readonly #now: () => number;
  readonly #cacheTtlMs: number;
  #cached: { readonly environmentId: string; readonly expiresAt: number } | null = null;
  #inflight: Promise<string> | null = null;

  constructor(options: AuthOptions) {
    this.#origin = options.origin;
    this.#fetch = options.fetchImpl ?? globalThis.fetch;
    this.#timeoutMs = options.timeoutMs ?? 5000;
    this.#now = options.now ?? Date.now;
    this.#cacheTtlMs = options.cacheTtlMs ?? 5000;
  }

  invalidate(): void {
    this.#cached = null;
  }

  async get(): Promise<string> {
    const cached = this.#cached;
    if (cached !== null && cached.expiresAt > this.#now()) return cached.environmentId;
    if (this.#inflight !== null) return this.#inflight;
    const pending = this.#read();
    this.#inflight = pending;
    try {
      const environmentId = await pending;
      this.#cached = { environmentId, expiresAt: this.#now() + this.#cacheTtlMs };
      return environmentId;
    } finally {
      this.#inflight = null;
    }
  }

  async #read(): Promise<string> {
    let response: Response;
    try {
      response = await this.#fetch(new URL("/.well-known/t3/environment", this.#origin), {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
    } catch {
      throw upstream(
        "environment_unavailable",
        "Could not reach the local T3 Code server to read its environment id.",
      );
    }
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => undefined);
      throw upstream(
        "environment_unavailable",
        "The local T3 Code server did not return its environment id.",
      );
    }
    const body: unknown = await response.json().catch(() => null);
    const environmentId = isRecord(body) ? body.environmentId : undefined;
    if (typeof environmentId !== "string" || environmentId.length === 0) {
      throw upstream(
        "environment_unavailable",
        "The local T3 Code server returned an unusable environment id.",
      );
    }
    return environmentId;
  }
}

export class SessionAuthenticator {
  readonly #origin: string;
  readonly #fetch: FetchLike;
  readonly #timeoutMs: number;

  constructor(options: AuthOptions) {
    this.#origin = options.origin;
    this.#fetch = options.fetchImpl ?? globalThis.fetch;
    this.#timeoutMs = options.timeoutMs ?? 5000;
  }

  /**
   * T3 answers unauthenticated requests with HTTP 200 and
   * `{ authenticated: false }`, so only the decoded flag counts.
   */
  async isAuthenticated(
    cookie: string | null,
    options: { readonly origin?: string | null } = {},
  ): Promise<boolean> {
    if (cookie === null) return false;
    let response: Response;
    try {
      response = await this.#fetch(new URL("/api/auth/session", this.#origin), {
        // The browser origin travels with the check so T3's own same-origin
        // guard sees the same request a browser would have made.
        headers: {
          accept: "application/json",
          cookie,
          ...(options.origin == null ? {} : { origin: options.origin }),
        },
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
    } catch {
      throw upstream("session_unavailable", "Could not reach the local T3 Code server.");
    }
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => undefined);
      return false;
    }
    const body: unknown = await response.json().catch(() => null);
    return isRecord(body) && body.authenticated === true;
  }
}

export function isLocalEnvironment(
  environmentId: unknown,
  localEnvironmentId: string,
): environmentId is string {
  return typeof environmentId === "string" && environmentId === localEnvironmentId;
}

export function requireLocalEnvironment(
  environmentId: unknown,
  localEnvironmentId: string,
): string {
  if (!isLocalEnvironment(environmentId, localEnvironmentId)) {
    throw new SidecarError(
      "not_local_environment",
      "This action only runs against the machine hosting the sidecar.",
      400,
    );
  }
  return environmentId;
}
