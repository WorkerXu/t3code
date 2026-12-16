import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { SidecarError } from "../errors.ts";
import type { Logger } from "../shared/logger.ts";
import { isRecord, readString } from "../util.ts";
import type { SlackPostMessageResult, SlackRawMessage } from "./client.ts";
import { validateSlackId, validateSlackTs } from "./configStore.ts";

const execFileAsync = promisify(execFile);

const SAFE_SSH_HOST_RE = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,127}$/u;
const SAFE_REMOTE_BIN_RE = /^[A-Za-z0-9~./_-]{1,256}$/u;
const DEFAULT_OPENCLI_BIN = "~/.local/bin/opencli";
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
  readonly sshHost: string;
  readonly opencliBin?: string;
  readonly timeoutMs?: number;
  readonly controlDir?: string;
  readonly logger?: Pick<Logger, "debug" | "info" | "warn" | "error">;
  readonly execFileImpl?: ExecFileLike;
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
  sshHost: string,
  detail: string,
  errorCode?: string | null,
): SidecarError {
  const combined = `${errorCode ?? ""} ${detail}`.toLowerCase();
  if (
    combined.includes("connection refused") ||
    combined.includes("could not resolve hostname") ||
    combined.includes("connection closed") ||
    combined.includes("connection reset") ||
    combined.includes("no route to host") ||
    combined.includes("permission denied (publickey") ||
    combined.includes("operation timed out")
  ) {
    return new SidecarError(
      "slack_browser_unreachable",
      `无法通过 SSH 连接 ${sshHost}，请确认 Mac 在线且 SSH 隧道正常。`,
      503,
    );
  }
  if (
    combined.includes("browser bridge extension not connected") ||
    combined.includes("extension not connected") ||
    combined.includes("daemon")
  ) {
    return new SidecarError(
      "slack_browser_bridge_offline",
      `${sshHost} 上的 Chrome OpenCLI 扩展未连接，请确认 Chrome 已打开且 OpenCLI 扩展处于连接状态。`,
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
      `${sshHost} 的 Chrome 浏览器中 Slack 未登录或会话已失效，请在 Chrome 打开 https://app.slack.com 登录后重试。`,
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
      `通过 ${sshHost} 的真实浏览器发送 Slack 消息超时，请稍后重试。`,
      504,
    );
  }
  return new SidecarError(
    "slack_browser_send_failed",
    `通过 ${sshHost} 真实浏览器发送 Slack 消息失败：${detail || "未知错误"}`,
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

export class OpenCliSlackSender implements SlackBrowserSender {
  readonly #sshHost: string;
  readonly #opencliBin: string;
  readonly #timeoutMs: number;
  readonly #controlDir: string | null;
  readonly #logger: Pick<Logger, "debug" | "info" | "warn" | "error"> | undefined;
  readonly #execFile: ExecFileLike;

  constructor(options: OpenCliSlackSenderOptions) {
    this.#sshHost = validateSshHost(options.sshHost);
    this.#opencliBin = validateRemoteBin(options.opencliBin ?? DEFAULT_OPENCLI_BIN);
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#controlDir = options.controlDir?.trim() ? options.controlDir.trim() : null;
    this.#logger = options.logger;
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
    return this.#sshHost;
  }

  async sendMessage(input: SlackBrowserSendInput): Promise<SlackPostMessageResult> {
    const channelId = validateSlackId(input.channelId, "channelId");
    const threadTs = input.threadTs ? validateSlackTs(input.threadTs, "threadTs") : undefined;
    const teamId = input.teamId ? validateSlackId(input.teamId, "teamId") : undefined;
    const textBase64 = Buffer.from(input.text, "utf8").toString("base64");

    const sshArgs: string[] = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=15"];
    const controlTarget = resolveControlSocketTarget(this.#controlDir, this.#sshHost);
    if (controlTarget) {
      await mkdir(controlTarget.dir, { recursive: true, mode: 0o700 }).catch(() => undefined);
      sshArgs.push(
        "-o",
        "ControlMaster=auto",
        "-o",
        `ControlPath=${controlTarget.socketPath}`,
        "-o",
        "ControlPersist=120",
      );
    }

    const remoteParts = [
      this.#opencliBin,
      "slack",
      "send",
      "--channel",
      channelId,
      "--text-base64",
      textBase64,
      ...(threadTs ? ["--thread-ts", threadTs] : []),
      ...(teamId ? ["--team", teamId] : []),
      "-f",
      "json",
    ];
    sshArgs.push("--", this.#sshHost, remoteParts.join(" "));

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
        sshHost: this.#sshHost,
        channelId,
        code: errCode ?? err.code ?? null,
        killed: err.killed ?? false,
      });

      if (err.killed && !errMsg.toLowerCase().includes("extension")) {
        throw new SidecarError(
          "slack_browser_timeout",
          `通过 ${this.#sshHost} 的真实浏览器发送 Slack 消息超时，请稍后重试。`,
          504,
        );
      }
      throw translateOpenCliFailure(this.#sshHost, errMsg, errCode);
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
      throw translateOpenCliFailure(this.#sshHost, errMsg, errCode);
    }
    const data = isRecord(parsed.data) ? parsed.data : parsed;
    return parseOpenCliMessage(data, channelId, input.text, threadTs);
  }
}
