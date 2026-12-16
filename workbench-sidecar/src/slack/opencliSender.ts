import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import type { FetchLike } from "../auth.ts";
import { SidecarError } from "../errors.ts";
import type { Logger } from "../shared/logger.ts";
import { isRecord, readString } from "../util.ts";
import type { SlackPostMessageResult, SlackRawMessage } from "./client.ts";
import { validateSlackId, validateSlackTs } from "./configStore.ts";

const execFileAsync = promisify(execFile);

const SAFE_SSH_HOST_RE = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,127}$/u;
const SAFE_REMOTE_BIN_RE = /^[A-Za-z0-9~./_-]{1,256}$/u;
const DEFAULT_OPENCLI_BIN = "~/.local/bin/opencli";
const DEFAULT_DAEMON_SESSION = "site:slack";
const SLACK_CLIENT_URL = "https://app.slack.com/client";
const DEFAULT_TIMEOUT_MS = 45_000;
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
// Linux sun_path is 108 bytes (macOS 104) and OpenSSH appends a 17-byte random bind suffix.
const MAX_CONTROL_SOCKET_BYTES = 84;

export function resolveControlSocketTarget(
  controlDir: string | null,
  sshHost: string,
): { readonly dir: string; readonly socketPath: string } | null {
  if (!controlDir) return null;
  const hostHash = createHash("sha256").update(sshHost).digest("hex").slice(0, 12);
  const socketName = `s-${hostHash}`;
  const preferredPath = path.join(controlDir, socketName);
  if (Buffer.byteLength(preferredPath, "utf8") <= MAX_CONTROL_SOCKET_BYTES) {
    return { dir: controlDir, socketPath: preferredPath };
  }
  const uid = typeof process.getuid === "function" ? String(process.getuid()) : "u";
  const fallbackDir = path.join(os.tmpdir(), `t3-ssh-${uid}`);
  const fallbackPath = path.join(fallbackDir, socketName);
  if (Buffer.byteLength(fallbackPath, "utf8") <= MAX_CONTROL_SOCKET_BYTES) {
    return { dir: fallbackDir, socketPath: fallbackPath };
  }
  return null;
}

export interface SlackBrowserSendInput {
  readonly channelId: string;
  readonly text: string;
  readonly threadTs?: string;
  readonly teamId?: string;
  readonly signal?: AbortSignal;
}

export interface SlackBrowserSender {
  sendMessage(input: SlackBrowserSendInput): Promise<SlackPostMessageResult>;
}

export type ExecFileLike = (
  file: string,
  args: readonly string[],
  options: {
    readonly timeout?: number;
    readonly maxBuffer?: number;
    readonly signal?: AbortSignal;
  },
) => Promise<{ readonly stdout: string; readonly stderr: string }>;

export interface OpenCliSlackSenderOptions {
  readonly daemonUrl?: string | null;
  readonly daemonSession?: string;
  readonly sshHost?: string | null;
  readonly opencliBin?: string;
  readonly timeoutMs?: number;
  readonly controlDir?: string;
  readonly logger?: Pick<Logger, "debug" | "info" | "warn" | "error">;
  readonly execFileImpl?: ExecFileLike;
  readonly fetchImpl?: FetchLike;
}

function validateSshHost(raw: string): string {
  const trimmed = raw.trim();
  if (!SAFE_SSH_HOST_RE.test(trimmed)) {
    throw new SidecarError(
      "invalid_config",
      "WORKBENCH_SLACK_OPENCLI_SSH_HOST 包含非法字符。",
      500,
    );
  }
  return trimmed;
}

function validateDaemonUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/u, "");
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new SidecarError(
      "invalid_config",
      "WORKBENCH_SLACK_OPENCLI_DAEMON_URL 不是有效的 URL。",
      500,
    );
  }
  const host = parsed.hostname.toLowerCase();
  if (
    parsed.protocol !== "http:" ||
    (host !== "127.0.0.1" && host !== "localhost" && host !== "[::1]")
  ) {
    throw new SidecarError(
      "invalid_config",
      "WORKBENCH_SLACK_OPENCLI_DAEMON_URL 仅允许本机环回 HTTP 地址。",
      500,
    );
  }
  return parsed.origin;
}

function validateRemoteBin(raw: string): string {
  const trimmed = raw.trim();
  if (!SAFE_REMOTE_BIN_RE.test(trimmed) || trimmed.startsWith("-")) {
    throw new SidecarError("invalid_config", "WORKBENCH_SLACK_OPENCLI_BIN 包含非法字符。", 500);
  }
  return trimmed;
}

export function extractFirstJsonObject(rawOutput: string): Record<string, unknown> | null {
  const trimmed = rawOutput.trim();
  if (!trimmed) return null;

  try {
    const direct = JSON.parse(trimmed) as unknown;
    if (isRecord(direct)) return direct;
  } catch {
    // OpenCLI may print an update banner on trailing lines; parse line-by-line or slice JSON block.
  }

  for (const line of trimmed.split(/\r?\n/u)) {
    const candidate = line.trim();
    if (!candidate.startsWith("{") || !candidate.endsWith("}")) continue;
    try {
      const parsed = JSON.parse(candidate) as unknown;
      if (isRecord(parsed)) return parsed;
    } catch {
      continue;
    }
  }

  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    try {
      const parsed = JSON.parse(trimmed.slice(firstBrace, lastBrace + 1)) as unknown;
      if (isRecord(parsed)) return parsed;
    } catch {
      return null;
    }
  }
  return null;
}

function translateOpenCliFailure(
  targetLabel: string,
  detail: string,
  errorCode?: string | null,
): SidecarError {
  const combined = `${errorCode ?? ""} ${detail}`.toLowerCase();
  if (
    combined.includes("connection refused") ||
    combined.includes("econnrefused") ||
    combined.includes("could not resolve hostname") ||
    combined.includes("connection closed") ||
    combined.includes("connection reset") ||
    combined.includes("no route to host") ||
    combined.includes("permission denied (publickey") ||
    combined.includes("operation timed out")
  ) {
    return new SidecarError(
      "slack_browser_unreachable",
      `无法连接 ${targetLabel}，请确认 Mac 在线且 SSH 隧道正常。`,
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
      "slack_browser_bridge_offline",
      `${targetLabel} 上的 Chrome OpenCLI 扩展未连接，请确认 Chrome 已打开且 OpenCLI 扩展处于连接状态。`,
      503,
    );
  }
  if (
    combined.includes("authrequirederror") ||
    combined.includes("auth_required") ||
    combined.includes("not_authed") ||
    combined.includes("invalid_auth") ||
    combined.includes("token_revoked") ||
    combined.includes("登录 slack")
  ) {
    return new SidecarError(
      "slack_browser_auth_required",
      `${targetLabel} 的 Chrome 浏览器中 Slack 未登录或会话已失效，请在 Chrome 打开 https://app.slack.com 登录后重试。`,
      503,
    );
  }
  if (combined.includes("not_in_channel") || combined.includes("channel_not_found")) {
    return new SidecarError(
      "slack_channel_access_denied",
      "当前 Slack 账号无法在该频道发送消息（未加入频道或频道不存在）。",
      403,
    );
  }
  if (combined.includes("timed out") || combined.includes("timeout")) {
    return new SidecarError(
      "slack_browser_timeout",
      `通过 ${targetLabel} 的真实浏览器发送 Slack 消息超时，请稍后重试。`,
      504,
    );
  }
  return new SidecarError(
    "slack_browser_send_failed",
    `通过 ${targetLabel} 真实浏览器发送 Slack 消息失败：${detail || "未知错误"}`,
    503,
  );
}

function parseOpenCliMessage(
  data: Record<string, unknown>,
  fallbackChannel: string,
  fallbackText: string,
  fallbackThreadTs?: string,
): SlackPostMessageResult {
  const rawMessage = isRecord(data.message) ? data.message : null;
  const ts = readString(data, "ts") ?? (rawMessage ? readString(rawMessage, "ts") : null) ?? "";
  if (!ts) {
    throw new SidecarError("invalid_response", "OpenCLI Slack 发送结果缺少返回时间戳。", 503);
  }
  const channel = readString(data, "channel") ?? fallbackChannel;
  const userId =
    (rawMessage ? readString(rawMessage, "user") : null) ?? readString(data, "userId") ?? null;
  const threadTs =
    (rawMessage ? readString(rawMessage, "thread_ts") : null) ??
    readString(data, "threadTs") ??
    fallbackThreadTs ??
    null;
  const text =
    (rawMessage ? readString(rawMessage, "text") : null) ??
    readString(data, "text") ??
    fallbackText;
  const botId = rawMessage ? readString(rawMessage, "bot_id") : null;

  const normalizedRaw: SlackRawMessage = {
    ts,
    threadTs,
    userId,
    botId,
    username: null,
    botProfileName: null,
    subtype: null,
    text,
    editedTs: null,
    replyCount: 0,
    latestReplyTs: null,
    files: [],
  };

  return {
    ts,
    channel,
    message: normalizedRaw,
  };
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

function buildBrowserPostMessageEvalCode(payload: {
  readonly channelId: string;
  readonly text: string;
  readonly threadTs?: string;
  readonly teamId?: string;
}): string {
  const serialized = JSON.stringify(payload);
  return `(async () => {
    const input = ${serialized};
    if (location.origin !== "https://app.slack.com") {
      return { ok: false, preSend: true, errorCode: "wrong_origin", error: "Current tab is not on app.slack.com" };
    }
    let cfg = null;
    try {
      cfg = JSON.parse(localStorage.getItem("localConfig_v2") || "null");
    } catch {
      cfg = null;
    }
    const teams = cfg && typeof cfg.teams === "object" && cfg.teams ? cfg.teams : {};
    const teamIds = Object.keys(teams);
    const preferred = input.teamId && teams[input.teamId] ? input.teamId : teamIds[0];
    const team = preferred ? teams[preferred] : null;
    const token = team && typeof team.token === "string" ? team.token : "";
    if (!preferred || !token) {
      return { ok: false, preSend: true, errorCode: "auth_required", error: "Chrome 中未检测到已登录的 Slack 会话" };
    }
    const elements = [];
    const tokenRe = /<(@[A-Z0-9]+|#[A-Z0-9]+|!(?:here|channel|everyone))(?:\\|[^>]*)?>/gu;
    let last = 0;
    for (const m of input.text.matchAll(tokenRe)) {
      const idx = m.index ?? 0;
      if (idx > last) {
        elements.push({ type: "text", text: input.text.slice(last, idx) });
      }
      const raw = m[1] || "";
      if (raw.startsWith("@")) {
        elements.push({ type: "user", user_id: raw.slice(1) });
      } else if (raw.startsWith("#")) {
        elements.push({ type: "channel", channel_id: raw.slice(1) });
      } else if (raw.startsWith("!")) {
        elements.push({ type: "broadcast", range: raw.slice(1) });
      }
      last = idx + m[0].length;
    }
    if (last < input.text.length) {
      elements.push({ type: "text", text: input.text.slice(last) });
    }
    const blocks = [{ type: "rich_text", elements: [{ type: "rich_text_section", elements: elements.length ? elements : [{ type: "text", text: input.text }] }] }];
    const form = new URLSearchParams();
    form.set("token", token);
    form.set("channel", input.channelId);
    form.set("text", input.text);
    form.set("blocks", JSON.stringify(blocks));
    form.set("client_msg_id", (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") ? crypto.randomUUID() : ("t3-" + Date.now() + "-" + Math.random().toString(16).slice(2)));
    if (input.threadTs) {
      form.set("thread_ts", input.threadTs);
    }
    const url = "https://app.slack.com/api/chat.postMessage?_x_mode=online&_x_app_name=client&slack_route=" + encodeURIComponent(preferred);
    const res = await fetch(url, {
      method: "POST",
      credentials: "include",
      headers: { "content-type": "application/x-www-form-urlencoded; charset=utf-8" },
      body: form.toString(),
    });
    const data = await res.json();
    if (!data || data.ok !== true) {
      return { ok: false, preSend: false, errorCode: data?.error || "slack_api_error", error: data?.error || ("HTTP " + res.status) };
    }
    const msg = data.message && typeof data.message === "object" ? data.message : null;
    return {
      ok: true,
      channel: data.channel || input.channelId,
      ts: data.ts || msg?.ts || "",
      threadTs: msg?.thread_ts || input.threadTs || null,
      userId: msg?.user || null,
      text: msg?.text || input.text,
      message: msg ? { ts: msg.ts || data.ts || "", thread_ts: msg.thread_ts || input.threadTs || null, user: msg.user || null, text: msg.text || input.text, bot_id: msg.bot_id ?? null } : null,
    };
  })()`;
}

interface DaemonCommandResponse {
  readonly ok?: boolean;
  readonly data?: unknown;
  readonly page?: string;
  readonly error?: string;
  readonly errorCode?: string;
}

export class OpenCliSlackSender implements SlackBrowserSender {
  readonly #daemonUrl: string | null;
  readonly #daemonSession: string;
  readonly #sshHost: string | null;
  readonly #opencliBin: string;
  readonly #timeoutMs: number;
  readonly #controlDir: string | null;
  readonly #logger: Pick<Logger, "debug" | "info" | "warn" | "error"> | undefined;
  readonly #execFile: ExecFileLike;
  readonly #fetch: FetchLike;

  #cachedDaemonPageId: string | null = null;
  #cmdSeq = 0;

  constructor(options: OpenCliSlackSenderOptions) {
    this.#daemonUrl = options.daemonUrl?.trim() ? validateDaemonUrl(options.daemonUrl) : null;
    this.#daemonSession = options.daemonSession?.trim() || DEFAULT_DAEMON_SESSION;
    this.#sshHost = options.sshHost?.trim() ? validateSshHost(options.sshHost) : null;
    if (!this.#daemonUrl && !this.#sshHost) {
      throw new SidecarError(
        "invalid_config",
        "至少需要配置 WORKBENCH_SLACK_OPENCLI_DAEMON_URL 或 WORKBENCH_SLACK_OPENCLI_SSH_HOST。",
        500,
      );
    }
    this.#opencliBin = validateRemoteBin(options.opencliBin ?? DEFAULT_OPENCLI_BIN);
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#controlDir = options.controlDir?.trim() ? options.controlDir.trim() : null;
    this.#logger = options.logger;
    this.#fetch = options.fetchImpl ?? globalThis.fetch;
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

  get sshHost(): string {
    return this.#sshHost ?? this.#daemonUrl ?? "opencli";
  }

  async sendMessage(input: SlackBrowserSendInput): Promise<SlackPostMessageResult> {
    const channelId = validateSlackId(input.channelId, "channelId");
    const threadTs = input.threadTs ? validateSlackTs(input.threadTs, "threadTs") : undefined;
    const teamId = input.teamId ? validateSlackId(input.teamId, "teamId") : undefined;

    if (this.#daemonUrl) {
      try {
        return await this.#sendViaDaemon({
          channelId,
          text: input.text,
          ...(threadTs ? { threadTs } : {}),
          ...(teamId ? { teamId } : {}),
          ...(input.signal ? { signal: input.signal } : {}),
        });
      } catch (error) {
        if (
          this.#sshHost &&
          error instanceof SidecarError &&
          error.code === "slack_browser_unreachable"
        ) {
          void this.#logger?.warn("slack.opencli_daemon_fallback_ssh", {
            daemonUrl: this.#daemonUrl,
            sshHost: this.#sshHost,
          });
          return await this.#sendViaSsh({
            channelId,
            text: input.text,
            ...(threadTs ? { threadTs } : {}),
            ...(teamId ? { teamId } : {}),
            ...(input.signal ? { signal: input.signal } : {}),
          });
        }
        throw error;
      }
    }

    return await this.#sendViaSsh({
      channelId,
      text: input.text,
      ...(threadTs ? { threadTs } : {}),
      ...(teamId ? { teamId } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
    });
  }

  async #postDaemonCommand(
    action: string,
    params: Readonly<Record<string, unknown>>,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<DaemonCommandResponse> {
    const daemonUrl = this.#daemonUrl!;
    const timeoutSeconds = Math.max(5, Math.ceil(timeoutMs / 1000));
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    const id = `t3_slack_${process.pid}_${Date.now()}_${++this.#cmdSeq}`;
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
          session: this.#daemonSession,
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
        throw new SidecarError("request_aborted", "发送 Slack 消息已取消。", 504);
      }
      if (isDaemonTransportUnreachable(error)) {
        throw new SidecarError(
          "slack_browser_unreachable",
          `无法连接 ${this.sshHost} 的 OpenCLI 守护进程隧道。`,
          503,
        );
      }
      const message = error instanceof Error ? error.message : String(error);
      throw translateOpenCliFailure(this.sshHost, message);
    }

    let parsed: DaemonCommandResponse;
    try {
      parsed = (await response.json()) as DaemonCommandResponse;
    } catch {
      throw new SidecarError(
        "invalid_response",
        `OpenCLI 守护进程返回了无效响应（HTTP ${response.status}）。`,
        503,
      );
    }
    return parsed;
  }

  async #ensureDaemonSlackPage(signal?: AbortSignal): Promise<string | null> {
    const listRes = await this.#postDaemonCommand("tabs", { op: "list" }, 10_000, signal);
    if (listRes.ok && Array.isArray(listRes.data)) {
      for (const entry of listRes.data) {
        if (!isRecord(entry)) continue;
        const url = readString(entry, "url") ?? "";
        const page = readString(entry, "page") ?? readString(entry, "id");
        if (url.startsWith("https://app.slack.com") && page) {
          this.#cachedDaemonPageId = page;
          return page;
        }
      }
    }
    const navRes = await this.#postDaemonCommand(
      "navigate",
      { url: SLACK_CLIENT_URL },
      Math.max(this.#timeoutMs, 30_000),
      signal,
    );
    if (!navRes.ok) {
      throw translateOpenCliFailure(
        this.sshHost,
        navRes.error || "无法在 Chrome 打开 Slack 页面",
        navRes.errorCode,
      );
    }
    const page = typeof navRes.page === "string" && navRes.page.trim() ? navRes.page.trim() : null;
    this.#cachedDaemonPageId = page;
    return page;
  }

  async #sendViaDaemon(input: {
    readonly channelId: string;
    readonly text: string;
    readonly threadTs?: string;
    readonly teamId?: string;
    readonly signal?: AbortSignal;
  }): Promise<SlackPostMessageResult> {
    const code = buildBrowserPostMessageEvalCode({
      channelId: input.channelId,
      text: input.text,
      ...(input.threadTs ? { threadTs: input.threadTs } : {}),
      ...(input.teamId ? { teamId: input.teamId } : {}),
    });

    if (!this.#cachedDaemonPageId) {
      await this.#ensureDaemonSlackPage(input.signal);
    }

    const executeOnce = () =>
      this.#postDaemonCommand(
        "exec",
        {
          code,
          ...(this.#cachedDaemonPageId ? { page: this.#cachedDaemonPageId } : {}),
        },
        this.#timeoutMs,
        input.signal,
      );

    let result = await executeOnce();
    let payload = isRecord(result.data) ? result.data : null;
    const needsRecovery =
      (!result.ok && isStaleOrWrongOriginError(result.error ?? "")) ||
      (result.ok &&
        payload !== null &&
        payload.ok === false &&
        payload.preSend === true &&
        payload.errorCode === "wrong_origin");

    if (needsRecovery) {
      this.#cachedDaemonPageId = null;
      await this.#ensureDaemonSlackPage(input.signal);
      result = await executeOnce();
      payload = isRecord(result.data) ? result.data : null;
    }

    if (typeof result.page === "string" && result.page.trim()) {
      this.#cachedDaemonPageId = result.page.trim();
    }

    if (!result.ok) {
      throw translateOpenCliFailure(
        this.sshHost,
        result.error || "OpenCLI 守护进程执行失败",
        result.errorCode,
      );
    }

    if (!payload) {
      throw new SidecarError("invalid_response", "OpenCLI 守护进程未返回 Slack 发送结果。", 503);
    }

    if (payload.ok !== true) {
      const errCode = readString(payload, "errorCode");
      const errMsg = readString(payload, "error") ?? errCode ?? "Slack 发送失败";
      throw translateOpenCliFailure(this.sshHost, errMsg, errCode);
    }

    return parseOpenCliMessage(payload, input.channelId, input.text, input.threadTs);
  }

  async #sendViaSsh(input: {
    readonly channelId: string;
    readonly text: string;
    readonly threadTs?: string;
    readonly teamId?: string;
    readonly signal?: AbortSignal;
  }): Promise<SlackPostMessageResult> {
    const sshHost = this.#sshHost!;
    const textBase64 = Buffer.from(input.text, "utf8").toString("base64");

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

    const remoteParts = [
      this.#opencliBin,
      "slack",
      "send",
      "--channel",
      input.channelId,
      "--text-base64",
      textBase64,
      ...(input.threadTs ? ["--thread-ts", input.threadTs] : []),
      ...(input.teamId ? ["--team", input.teamId] : []),
      "-f",
      "json",
    ];
    sshArgs.push("--", sshHost, remoteParts.join(" "));

    let stdout = "";
    let stderr = "";
    try {
      const execResult = await this.#execFile("ssh", sshArgs, {
        timeout: this.#timeoutMs,
        maxBuffer: MAX_OUTPUT_BYTES,
        ...(input.signal ? { signal: input.signal } : {}),
      });
      stdout = execResult.stdout ?? "";
      stderr = execResult.stderr ?? "";
    } catch (error) {
      const err = error as {
        readonly killed?: boolean;
        readonly code?: string | number;
        readonly name?: string;
        readonly message?: string;
        readonly stdout?: string;
        readonly stderr?: string;
      };
      if (err.name === "AbortError" || input.signal?.aborted) {
        throw new SidecarError("request_aborted", "发送 Slack 消息已取消。", 504);
      }
      const errStdout = typeof err.stdout === "string" ? err.stdout : "";
      const errStderr = typeof err.stderr === "string" ? err.stderr : "";
      const parsedErr = extractFirstJsonObject(errStdout) ?? extractFirstJsonObject(errStderr);
      const errObj = parsedErr && isRecord(parsedErr.error) ? parsedErr.error : null;
      const errMsg =
        (errObj ? readString(errObj, "message") : null) ??
        (errStderr.trim() || errStdout.trim() || err.message || "SSH command failed");
      const errCode = errObj ? readString(errObj, "code") : null;

      void this.#logger?.warn("slack.opencli_send_failed", {
        sshHost,
        channelId: input.channelId,
        code: errCode ?? err.code ?? null,
        killed: err.killed ?? false,
      });

      if (err.killed && !errMsg.toLowerCase().includes("extension")) {
        throw new SidecarError(
          "slack_browser_timeout",
          `通过 ${sshHost} 的真实浏览器发送 Slack 消息超时，请稍后重试。`,
          504,
        );
      }
      throw translateOpenCliFailure(sshHost, errMsg, errCode);
    }

    const parsed = extractFirstJsonObject(stdout);
    if (!parsed) {
      throw new SidecarError(
        "invalid_response",
        `OpenCLI 返回了无法解析的响应：${(stdout || stderr).trim().slice(0, 200)}`,
        503,
      );
    }
    if (parsed.ok !== true) {
      const errObj = isRecord(parsed.error) ? parsed.error : null;
      const errMsg =
        (errObj ? readString(errObj, "message") : null) ??
        readString(parsed, "error") ??
        "OpenCLI command failed";
      const errCode = errObj ? readString(errObj, "code") : null;
      throw translateOpenCliFailure(sshHost, errMsg, errCode);
    }
    const data = isRecord(parsed.data) ? parsed.data : parsed;
    return parseOpenCliMessage(data, input.channelId, input.text, input.threadTs);
  }
}
