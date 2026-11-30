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

interface SessionAccess {
  readonly authenticated: boolean;
  /** Null means this older server reported no permission lists at all. */
  readonly permissions: ReadonlySet<string> | null;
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

export interface SessionCheckOptions {
  readonly origin?: string | null;
  readonly forwardedHost?: string | null;
  readonly forwardedProto?: string | null;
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

  async readSessionAccess(
    cookie: string | null,
    options: SessionCheckOptions = {},
  ): Promise<SessionAccess | null> {
    if (cookie === null) return null;
    let response: Response;
    try {
      response = await this.#fetch(new URL("/api/auth/session", this.#origin), {
        // The browser origin and forwarded host/proto travel with the check so
        // T3's own same-origin guard sees the same request behind reverse proxies.
        headers: {
          accept: "application/json",
          cookie,
          ...(options.origin == null ? {} : { origin: options.origin }),
          ...(options.forwardedHost == null ? {} : { "x-forwarded-host": options.forwardedHost }),
          ...(options.forwardedProto == null
            ? {}
            : { "x-forwarded-proto": options.forwardedProto }),
        },
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
    } catch {
      throw upstream("session_unavailable", "Could not reach the local T3 Code server.");
    }
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => undefined);
      return { authenticated: false, permissions: null };
    }
    const body: unknown = await response.json().catch(() => null);
    if (!isRecord(body)) return { authenticated: false, permissions: null };
    const rawPermissions = Object.hasOwn(body, "permissions") ? body.permissions : body.scopes;
    return {
      authenticated: body.authenticated === true,
      permissions:
        rawPermissions === undefined
          ? null
          : new Set(
              Array.isArray(rawPermissions)
                ? rawPermissions.filter((entry): entry is string => typeof entry === "string")
                : [],
            ),
    };
  }

  /**
   * T3 answers unauthenticated requests with HTTP 200 and
   * `{ authenticated: false }`, so only the decoded flag counts.
   */
  async isAuthenticated(
    cookie: string | null,
    options: SessionCheckOptions = {},
  ): Promise<boolean> {
    return (await this.readSessionAccess(cookie, options))?.authenticated === true;
  }

  async hasPermission(
    cookie: string | null,
    permission: string,
    options: SessionCheckOptions = {},
  ): Promise<boolean> {
    const session = await this.readSessionAccess(cookie, options);
    if (session === null || !session.authenticated) return false;
    // Older servers did not expose scopes in the session response. Their
    // authenticated browser sessions predate the read/write scope split.
    return session.permissions === null || session.permissions.has(permission);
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
