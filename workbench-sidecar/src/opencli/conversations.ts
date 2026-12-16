import { execFile } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { promisify } from "node:util";

import type { FetchLike } from "../auth.ts";
import { SidecarError } from "../errors.ts";
import type { Logger } from "../shared/logger.ts";
import {
  extractFirstJsonObject,
  resolveControlSocketTarget,
  type ExecFileLike,
} from "../slack/opencliSender.ts";
import { isRecord, readString } from "../util.ts";

const execFileAsync = promisify(execFile);

const DEFAULT_CACHE_TTL_MS = 60_000;
const DEFAULT_TIMEOUT_MS = 45_000;
const DEFAULT_LIMIT = 15;
const MAX_LIMIT = 50;
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const DEFAULT_OPENCLI_BIN = "~/.local/bin/opencli";
const SAFE_SSH_HOST_RE = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,127}$/u;
const SAFE_REMOTE_BIN_RE = /^[A-Za-z0-9~./_-]{1,256}$/u;

export type OpenCliConversationProvider = "chatgpt" | "gemini";

export interface OpenCliConversationItem {
  readonly id: string;
  readonly title: string;
  readonly url: string;
  readonly updatedAt: string | null;
}

export interface OpenCliConversationsResult {
  readonly provider: OpenCliConversationProvider;
  readonly items: readonly OpenCliConversationItem[];
  readonly total: number;
  readonly cached: boolean;
  readonly fetchedAt: number;
}

export interface OpenCliConversationServiceOptions {
  readonly daemonUrl?: string | null;
  readonly sshHost?: string | null;
  readonly opencliBin?: string;
  readonly controlDir?: string;
  readonly cacheTtlMs?: number;
  readonly timeoutMs?: number;
  readonly logger?: Pick<Logger, "debug" | "info" | "warn" | "error">;
  readonly fetchImpl?: FetchLike;
  readonly execFileImpl?: ExecFileLike;
  readonly now?: () => number;
}

interface DaemonCommandResponse {
  readonly ok?: boolean;
  readonly data?: unknown;
  readonly page?: string;
  readonly error?: string;
  readonly errorCode?: string;
}

interface ProviderConfig {
  readonly session: string;
  readonly origin: string;
  readonly entryUrl: string;
  readonly displayName: string;
}

const PROVIDER_CONFIG: Readonly<Record<OpenCliConversationProvider, ProviderConfig>> = {
  chatgpt: {
    session: "site:chatgpt",
    origin: "https://chatgpt.com",
    entryUrl: "https://chatgpt.com/",
    displayName: "ChatGPT",
  },
  gemini: {
    session: "site:gemini",
    origin: "https://gemini.google.com",
    entryUrl: "https://gemini.google.com/app",
    displayName: "Gemini",
  },
};

function validateDaemonUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/u, "");
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new SidecarError("invalid_config", "OpenCLI daemon URL 不是有效的 URL。", 500);
  }
  const host = parsed.hostname.toLowerCase();
  if (
    parsed.protocol !== "http:" ||
    (host !== "127.0.0.1" && host !== "localhost" && host !== "[::1]")
  ) {
    throw new SidecarError("invalid_config", "OpenCLI daemon URL 仅允许本机环回 HTTP 地址。", 500);
  }
  return parsed.origin;
}

function validateSshHost(raw: string): string {
  const trimmed = raw.trim();
  if (!SAFE_SSH_HOST_RE.test(trimmed)) {
    throw new SidecarError("invalid_config", "OpenCLI SSH host 包含非法字符。", 500);
  }
  return trimmed;
}

function validateRemoteBin(raw: string): string {
  const trimmed = raw.trim();
  if (!SAFE_REMOTE_BIN_RE.test(trimmed) || trimmed.startsWith("-")) {
    throw new SidecarError("invalid_config", "OpenCLI remote bin 包含非法字符。", 500);
  }
  return trimmed;
}

function isStaleOrWrongOriginError(message: string): boolean {
  const lower = message.toLowerCase();
  return (
    lower.includes("stale page identity") ||
    /^page not found:\s*\S+/iu.test(message.trim()) ||
    lower.includes("wrong_origin") ||
    lower.includes("securityerror") ||
    lower.includes("access is denied for this document")
  );
}

function isDaemonTransportUnreachable(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const msg = error.message.toLowerCase();
  const cause = (error as { cause?: { code?: string; message?: string } }).cause;
  const causeCode = String(cause?.code ?? "").toLowerCase();
  const causeMsg = String(cause?.message ?? "").toLowerCase();
  return (
    msg.includes("fetch failed") ||
    msg.includes("econnrefused") ||
    msg.includes("econnreset") ||
    msg.includes("epipe") ||
    msg.includes("socket hang up") ||
    causeCode === "econnrefused" ||
    causeCode === "econnreset" ||
    causeMsg.includes("econnrefused")
  );
}

function translateOpenCliListError(
  provider: OpenCliConversationProvider,
  targetLabel: string,
  detail: string,
  errorCode?: string | null,
): SidecarError {
  const displayName = PROVIDER_CONFIG[provider].displayName;
  const entryUrl = PROVIDER_CONFIG[provider].entryUrl;
  const combined = `${errorCode ?? ""} ${detail}`.toLowerCase();

  if (
    combined.includes("connection refused") ||
    combined.includes("econnrefused") ||
    combined.includes("connection closed") ||
    combined.includes("connection reset") ||
    combined.includes("no route to host") ||
    combined.includes("could not resolve hostname") ||
    combined.includes("permission denied (publickey")
  ) {
    return new SidecarError(
      "opencli_browser_unreachable",
      `无法连接 ${targetLabel} 的 OpenCLI 浏览器通道，请确认 Mac 在线且 SSH 隧道正常。`,
      503,
    );
  }
  if (
    combined.includes("browser bridge extension not connected") ||
    combined.includes("extension not connected") ||
    combined.includes("extension_disconnected") ||
    combined.includes("profile_disconnected") ||
    combined.includes("daemon")
  ) {
    return new SidecarError(
      "opencli_browser_bridge_offline",
      `${targetLabel} 上的 Chrome OpenCLI 扩展未连接，请确认 Chrome 已打开且扩展处于连接状态。`,
      503,
    );
  }
  if (
    combined.includes("auth_required") ||
    combined.includes("authrequired") ||
    combined.includes("unauthorized") ||
    combined.includes("login") ||
    combined.includes("not_logged_in")
  ) {
    return new SidecarError(
      "opencli_auth_required",
      `${targetLabel} 的 Chrome 中 ${displayName} 未登录或登录已过期，请先在 Chrome 打开 ${entryUrl} 登录后点刷新。`,
      503,
    );
  }
  if (combined.includes("timed out") || combined.includes("timeout")) {
    return new SidecarError(
      "opencli_browser_timeout",
      `拉取 ${displayName} 对话列表超时，请稍后重试。`,
      504,
    );
  }
  return new SidecarError(
    "opencli_list_failed",
    `拉取 ${displayName} 对话列表失败：${detail || "未知错误"}`,
    503,
  );
}

function buildChatGptListEvalCode(): string {
  return `(async () => {
    if (location.origin !== "https://chatgpt.com") {
      return { ok: false, preCheck: true, errorCode: "wrong_origin", error: "Current tab is not on chatgpt.com" };
    }
    if (location.pathname.startsWith("/auth/")) {
      return { ok: false, preCheck: false, errorCode: "auth_required", error: "ChatGPT is on login page" };
    }
    const sessRes = await fetch("/api/auth/session", { credentials: "include" });
    const sess = await sessRes.json().catch(() => null);
    const token = sess && typeof sess.accessToken === "string" ? sess.accessToken : "";
    if (!token) {
      return { ok: false, preCheck: false, errorCode: "auth_required", error: "No active ChatGPT session token" };
    }
    const listRes = await fetch("/backend-api/conversations?offset=0&limit=50&order=updated", {
      credentials: "include",
      headers: { authorization: "Bearer " + token },
    });
    if (listRes.status === 401 || listRes.status === 403) {
      return { ok: false, preCheck: false, errorCode: "auth_required", error: "ChatGPT session unauthorized (" + listRes.status + ")" };
    }
    if (!listRes.ok) {
      return { ok: false, preCheck: false, errorCode: "http_error", error: "ChatGPT conversations API returned HTTP " + listRes.status };
    }
    const payload = await listRes.json().catch(() => null);
    const rawItems = Array.isArray(payload?.items) ? payload.items : [];
    const items = [];
    for (const it of rawItems) {
      if (!it || typeof it !== "object" || typeof it.id !== "string" || !it.id.trim()) continue;
      const id = it.id.trim();
      const title = typeof it.title === "string" && it.title.trim() ? it.title.trim() : "未命名对话";
      const updatedAt =
        typeof it.update_time === "string" && it.update_time.trim()
          ? it.update_time.trim()
          : typeof it.create_time === "string" && it.create_time.trim()
            ? it.create_time.trim()
            : null;
      items.push({ id, title, url: "https://chatgpt.com/c/" + id, updatedAt });
    }
    return { ok: true, items };
  })()`;
}

function buildGeminiListEvalCode(): string {
  return `(async () => {
    if (location.hostname.includes("accounts.google.com")) {
      return { ok: false, preCheck: false, errorCode: "auth_required", error: "Gemini redirected to Google sign-in" };
    }
    if (location.origin !== "https://gemini.google.com") {
      return { ok: false, preCheck: true, errorCode: "wrong_origin", error: "Current tab is not on gemini.google.com" };
    }
    const collect = () => {
      const byId = new Map();
      const scoped = document.querySelectorAll('conversations-list a[href*="/app/"], conversations-list [data-test-id="conversation"]');
      const nodes = scoped.length > 0 ? scoped : document.querySelectorAll('a[href*="/app/"], [data-test-id="conversation"]');
      for (const el of nodes) {
        const anchor = el.tagName === "A" ? el : el.closest("a") || el.querySelector("a");
        const href = anchor ? (anchor.getAttribute("href") || "") : "";
        const match = /\\/app\\/([A-Za-z0-9_-]+)/u.exec(href);
        const id = match ? match[1] : "";
        if (!id) continue;
        const text = (el.textContent || "").replace(/\\s+/gu, " ").trim();
        const prev = byId.get(id);
        if (!prev) {
          byId.set(id, {
            id,
            title: text || "未命名对话",
            url: "https://gemini.google.com/app/" + id,
            updatedAt: null,
          });
        } else if (prev.title === "未命名对话" && text) {
          prev.title = text;
        }
      }
      return Array.from(byId.values());
    };
    const deadline = Date.now() + 8000;
    let items = collect();
    let toggledMenu = false;
    while (items.length === 0 && Date.now() < deadline) {
      if (!toggledMenu && Date.now() > deadline - 5500) {
        const menuBtn = document.querySelector(
          'button[data-test-id="side-nav-menu-button"], button[aria-label*="menu" i], button[aria-label*="菜单"]'
        );
        if (menuBtn && typeof menuBtn.click === "function") {
          menuBtn.click();
          toggledMenu = true;
        }
      }
      await new Promise((r) => setTimeout(r, 400));
      items = collect();
    }
    if (items.length === 0) {
      const signInBtn = document.querySelector('a[href*="accounts.google.com"]');
      if (signInBtn) {
        return { ok: false, preCheck: false, errorCode: "auth_required", error: "Gemini is not signed in" };
      }
    }
    return { ok: true, items };
  })()`;
}

function normalizeRawItems(
  provider: OpenCliConversationProvider,
  rawItems: unknown,
): OpenCliConversationItem[] {
  if (!Array.isArray(rawItems)) return [];
  const items: OpenCliConversationItem[] = [];
  const seen = new Set<string>();
  for (const entry of rawItems) {
    if (!isRecord(entry)) continue;
    const rawId = readString(entry, "id") ?? readString(entry, "Id") ?? "";
    const id = rawId.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const title =
      (readString(entry, "title") ?? readString(entry, "Title") ?? "").trim() || "未命名对话";
    const defaultUrl =
      provider === "chatgpt"
        ? `https://chatgpt.com/c/${id}`
        : `https://gemini.google.com/app/${id}`;
    const rawUrl = (readString(entry, "url") ?? readString(entry, "Url") ?? "").trim();
    const url = rawUrl.startsWith("https://") ? rawUrl : defaultUrl;
    const updatedAt = readString(entry, "updatedAt") ?? readString(entry, "update_time") ?? null;
    items.push({ id, title, url, updatedAt });
  }
  return items;
}

export class OpenCliConversationService {
  readonly #daemonUrl: string | null;
  readonly #sshHost: string | null;
  readonly #opencliBin: string;
  readonly #controlDir: string | null;
  readonly #cacheTtlMs: number;
  readonly #timeoutMs: number;
  readonly #logger: Pick<Logger, "debug" | "info" | "warn" | "error"> | undefined;
  readonly #fetch: FetchLike;
  readonly #execFile: ExecFileLike;
  readonly #now: () => number;

  readonly #cache = new Map<
    OpenCliConversationProvider,
    { readonly fetchedAt: number; readonly items: readonly OpenCliConversationItem[] }
  >();
  readonly #inflight = new Map<
    OpenCliConversationProvider,
    Promise<readonly OpenCliConversationItem[]>
  >();
  readonly #cachedPageIds = new Map<OpenCliConversationProvider, string>();
  #cmdSeq = 0;

  constructor(options: OpenCliConversationServiceOptions) {
    this.#daemonUrl = options.daemonUrl?.trim() ? validateDaemonUrl(options.daemonUrl) : null;
    this.#sshHost = options.sshHost?.trim() ? validateSshHost(options.sshHost) : null;
    this.#opencliBin = validateRemoteBin(options.opencliBin ?? DEFAULT_OPENCLI_BIN);
    this.#controlDir = options.controlDir?.trim() ? options.controlDir.trim() : null;
    this.#cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#logger = options.logger;
    this.#fetch = options.fetchImpl ?? globalThis.fetch;
    this.#now = options.now ?? Date.now;
    this.#execFile =
      options.execFileImpl ??
      ((file, args, opts) =>
        execFileAsync(file, [...args], {
          timeout: opts.timeout,
          maxBuffer: opts.maxBuffer,
          signal: opts.signal,
          encoding: "utf8",
        }));
  }

  get configured(): boolean {
    return this.#daemonUrl !== null || this.#sshHost !== null;
  }

  get targetLabel(): string {
    return this.#sshHost ?? this.#daemonUrl ?? "opencli";
  }

  async listConversations(input: {
    readonly provider: OpenCliConversationProvider;
    readonly query?: string;
    readonly limit?: number;
    readonly refresh?: boolean;
    readonly signal?: AbortSignal;
  }): Promise<OpenCliConversationsResult> {
    if (!this.configured) {
      throw new SidecarError(
        "opencli_not_configured",
        "未配置 OpenCLI 远程浏览器通道，无法拉取对话列表。",
        503,
      );
    }

    const limit = Math.max(1, Math.min(MAX_LIMIT, Math.floor(input.limit ?? DEFAULT_LIMIT)));
    const needle = (input.query ?? "").trim().toLocaleLowerCase();
    const nowMs = this.#now();

    const cachedEntry = this.#cache.get(input.provider);
    let allItems: readonly OpenCliConversationItem[];
    let cached = false;
    let fetchedAt = nowMs;

    if (!input.refresh && cachedEntry && nowMs - cachedEntry.fetchedAt < this.#cacheTtlMs) {
      allItems = cachedEntry.items;
      cached = true;
      fetchedAt = cachedEntry.fetchedAt;
    } else {
      let pending = !input.refresh ? this.#inflight.get(input.provider) : undefined;
      if (!pending) {
        const loader = this.#fetchProviderItems(input.provider, input.signal).then((items) => {
          const ts = this.#now();
          this.#cache.set(input.provider, { fetchedAt: ts, items });
          return items;
        });
        pending = loader;
        this.#inflight.set(input.provider, loader);
        const clearInflight = () => {
          if (this.#inflight.get(input.provider) === loader) {
            this.#inflight.delete(input.provider);
          }
        };
        loader.then(clearInflight, clearInflight);
      }
      allItems = await pending;
      fetchedAt = this.#cache.get(input.provider)?.fetchedAt ?? this.#now();
    }

    const filtered = needle
      ? allItems.filter(
          (item) =>
            item.title.toLocaleLowerCase().includes(needle) ||
            item.id.toLocaleLowerCase().includes(needle),
        )
      : allItems;

    return {
      provider: input.provider,
      items: filtered.slice(0, limit),
      total: filtered.length,
      cached,
      fetchedAt,
    };
  }

  async #fetchProviderItems(
    provider: OpenCliConversationProvider,
    signal?: AbortSignal,
  ): Promise<readonly OpenCliConversationItem[]> {
    if (this.#daemonUrl) {
      try {
        return await this.#fetchViaDaemon(provider, signal);
      } catch (error) {
        if (
          this.#sshHost &&
          error instanceof SidecarError &&
          error.code === "opencli_browser_unreachable"
        ) {
          void this.#logger?.warn("opencli.conversations_daemon_fallback_ssh", {
            provider,
            daemonUrl: this.#daemonUrl,
            sshHost: this.#sshHost,
          });
          return await this.#fetchViaSsh(provider, signal);
        }
        throw error;
      }
    }
    return await this.#fetchViaSsh(provider, signal);
  }

  async #postDaemonCommand(
    provider: OpenCliConversationProvider,
    action: string,
    params: Readonly<Record<string, unknown>>,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<DaemonCommandResponse> {
    const daemonUrl = this.#daemonUrl!;
    const timeoutSeconds = Math.max(5, Math.ceil(timeoutMs / 1000));
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    const id = `t3_opencli_${provider}_${process.pid}_${Date.now()}_${++this.#cmdSeq}`;

    let response: Response;
    try {
      response = await this.#fetch(`${daemonUrl}/command`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-OpenCLI": "1",
        },
        body: JSON.stringify({
          id,
          action,
          session: PROVIDER_CONFIG[provider].session,
          surface: "adapter",
          siteSession: "persistent",
          windowMode: "background",
          timeout: timeoutSeconds,
          deadlineAt: Date.now() + timeoutMs,
          ...params,
        }),
        signal: combinedSignal,
      });
    } catch (error) {
      if (signal?.aborted) {
        throw new SidecarError("request_aborted", "读取对话列表已取消。", 504);
      }
      if (isDaemonTransportUnreachable(error)) {
        throw new SidecarError(
          "opencli_browser_unreachable",
          `无法连接 ${this.targetLabel} 的 OpenCLI 守护进程隧道。`,
          503,
        );
      }
      const message = error instanceof Error ? error.message : String(error);
      throw translateOpenCliListError(provider, this.targetLabel, message);
    }

    try {
      return (await response.json()) as DaemonCommandResponse;
    } catch {
      throw new SidecarError(
        "invalid_response",
        `OpenCLI 守护进程返回了无效响应（HTTP ${response.status}）。`,
        503,
      );
    }
  }

  async #ensureProviderPage(
    provider: OpenCliConversationProvider,
    signal?: AbortSignal,
  ): Promise<string | null> {
    const cfg = PROVIDER_CONFIG[provider];
    const listRes = await this.#postDaemonCommand(provider, "tabs", { op: "list" }, 10_000, signal);
    if (listRes.ok && Array.isArray(listRes.data)) {
      for (const entry of listRes.data) {
        if (!isRecord(entry)) continue;
        const url = readString(entry, "url") ?? "";
        const page = readString(entry, "page") ?? readString(entry, "id");
        if (url.startsWith(cfg.origin) && page) {
          this.#cachedPageIds.set(provider, page);
          return page;
        }
      }
    }
    const navRes = await this.#postDaemonCommand(
      provider,
      "navigate",
      { url: cfg.entryUrl },
      Math.max(this.#timeoutMs, 30_000),
      signal,
    );
    if (!navRes.ok) {
      throw translateOpenCliListError(
        provider,
        this.targetLabel,
        navRes.error || `无法在 Chrome 打开 ${cfg.displayName} 页面`,
        navRes.errorCode,
      );
    }
    const page = typeof navRes.page === "string" && navRes.page.trim() ? navRes.page.trim() : null;
    if (page) {
      this.#cachedPageIds.set(provider, page);
    }
    return page;
  }

  async #fetchViaDaemon(
    provider: OpenCliConversationProvider,
    signal?: AbortSignal,
  ): Promise<readonly OpenCliConversationItem[]> {
    const code = provider === "chatgpt" ? buildChatGptListEvalCode() : buildGeminiListEvalCode();
    if (!this.#cachedPageIds.has(provider)) {
      await this.#ensureProviderPage(provider, signal);
    }

    const executeOnce = () => {
      const page = this.#cachedPageIds.get(provider);
      return this.#postDaemonCommand(
        provider,
        "exec",
        {
          code,
          ...(page ? { page } : {}),
        },
        this.#timeoutMs,
        signal,
      );
    };

    let result = await executeOnce();
    let payload = isRecord(result.data) ? result.data : null;
    const needsRecovery =
      (!result.ok && isStaleOrWrongOriginError(result.error ?? "")) ||
      (result.ok &&
        payload !== null &&
        payload.ok === false &&
        payload.preCheck === true &&
        payload.errorCode === "wrong_origin");

    if (needsRecovery) {
      this.#cachedPageIds.delete(provider);
      await this.#ensureProviderPage(provider, signal);
      result = await executeOnce();
      payload = isRecord(result.data) ? result.data : null;
    }

    if (typeof result.page === "string" && result.page.trim()) {
      this.#cachedPageIds.set(provider, result.page.trim());
    }

    if (!result.ok) {
      throw translateOpenCliListError(
        provider,
        this.targetLabel,
        result.error || "OpenCLI 守护进程执行失败",
        result.errorCode,
      );
    }
    if (!payload) {
      throw new SidecarError("invalid_response", "OpenCLI 守护进程未返回有效对话列表。", 503);
    }
    if (payload.ok !== true) {
      const errCode = readString(payload, "errorCode");
      const errMsg = readString(payload, "error") ?? errCode ?? "读取对话列表失败";
      throw translateOpenCliListError(provider, this.targetLabel, errMsg, errCode);
    }

    return normalizeRawItems(provider, payload.items);
  }

  async #fetchViaSsh(
    provider: OpenCliConversationProvider,
    signal?: AbortSignal,
  ): Promise<readonly OpenCliConversationItem[]> {
    const sshHost = this.#sshHost!;
    const sshArgs: string[] = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=15"];
    const controlTarget = resolveControlSocketTarget(this.#controlDir, sshHost);
    if (controlTarget) {
      await mkdir(controlTarget.dir, { recursive: true, mode: 0o700 }).catch(() => undefined);
      sshArgs.push(
        "-o",
        "ControlMaster=auto",
        "-o",
        `ControlPath=${controlTarget.socketPath}`,
        "-o",
        "ControlPersist=1800",
      );
    }

    const remoteCmd = `${this.#opencliBin} ${provider} history --limit 30 --site-session persistent --keep-tab true -f json`;
    sshArgs.push("--", sshHost, remoteCmd);

    let stdout = "";
    try {
      const res = await this.#execFile("ssh", sshArgs, {
        timeout: this.#timeoutMs,
        maxBuffer: MAX_OUTPUT_BYTES,
        ...(signal ? { signal } : {}),
      });
      stdout = res.stdout ?? "";
    } catch (error) {
      const err = error as {
        readonly name?: string;
        readonly killed?: boolean;
        readonly message?: string;
        readonly stdout?: string;
        readonly stderr?: string;
      };
      if (err.name === "AbortError" || signal?.aborted) {
        throw new SidecarError("request_aborted", "读取对话列表已取消。", 504);
      }
      const errStdout = typeof err.stdout === "string" ? err.stdout : "";
      const errStderr = typeof err.stderr === "string" ? err.stderr : "";
      const parsedErr = extractFirstJsonObject(errStdout) ?? extractFirstJsonObject(errStderr);
      const errObj = parsedErr && isRecord(parsedErr.error) ? parsedErr.error : null;
      const errCode = errObj ? readString(errObj, "code") : null;
      if (errCode === "EMPTY_RESULT") {
        return [];
      }
      const errMsg =
        (errObj ? readString(errObj, "message") : null) ??
        (errStderr.trim() || errStdout.trim() || err.message || "SSH command failed");
      if (err.killed && !errMsg.toLowerCase().includes("extension")) {
        throw translateOpenCliListError(provider, sshHost, "timeout");
      }
      throw translateOpenCliListError(provider, sshHost, errMsg, errCode);
    }

    const parsed = extractFirstJsonObject(stdout);
    if (!parsed) {
      throw new SidecarError("invalid_response", "OpenCLI 返回了无法解析的对话列表。", 503);
    }
    if (parsed.ok !== true) {
      const errObj = isRecord(parsed.error) ? parsed.error : null;
      const errCode = errObj ? readString(errObj, "code") : null;
      if (errCode === "EMPTY_RESULT") {
        return [];
      }
      const errMsg =
        (errObj ? readString(errObj, "message") : null) ??
        readString(parsed, "error") ??
        "OpenCLI command failed";
      throw translateOpenCliListError(provider, sshHost, errMsg, errCode);
    }
    return normalizeRawItems(provider, parsed.data);
  }
}
