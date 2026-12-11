import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { SidecarError } from "../../errors.ts";
import type { Logger } from "../../shared/logger.ts";
import { ManagedProcess } from "../../shared/subprocess.ts";
import {
  parseAtMeHits,
  parseConversationInfo,
  parseDwsEventLine,
  parseGroupDirectory,
  parseGroupSearch,
  parseGroupUserSettings,
  parseMembers,
  parseMessagesPage,
  parsePersonSearch,
  parseRecentSentConversations,
  parseTopConversations,
  parseUnreadConversations,
  record,
  type DingTalkPerson,
} from "../parse.ts";
import type {
  DingTalkAuthStatus,
  DingTalkConversation,
  DingTalkLoginState,
  DingTalkMember,
  DingTalkMessage,
  DingTalkSettingsView,
  DwsEventRecord,
} from "../types.ts";
import type { DingTalkDwsInstaller } from "./install.ts";
import { DingTalkSendPolicy, type SendPolicyOptions } from "./sendPolicy.ts";

const DEFAULT_TIMEOUT_MS = 6_000;
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const AUTH_TIMEOUT_MS = 3_500;

export interface DwsResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
  value: Record<string, unknown> | null;
  errorCode: string | null;
  errorMessage: string | null;
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return null;
  try {
    const value: unknown = JSON.parse(trimmed);
    return record(value) ? value : null;
  } catch {
    return null;
  }
}

function dwsErrorFromValue(value: Record<string, unknown> | null): {
  code: string | null;
  message: string | null;
} {
  if (!value) return { code: null, message: null };
  if (value.success === false) {
    const error = record(value.error) ? value.error : null;
    return {
      code: typeof error?.code === "string" ? error.code : "operation_failed",
      message: typeof error?.message === "string" ? error.message : null,
    };
  }
  if (
    value.errorCode !== undefined &&
    value.errorCode !== null &&
    value.errorCode !== 0 &&
    value.errorCode !== "0"
  ) {
    return {
      code: typeof value.errorCode === "string" ? value.errorCode : "operation_failed",
      message: typeof value.errorMsg === "string" ? value.errorMsg : null,
    };
  }
  return { code: null, message: null };
}

function processGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
    return;
  } catch {
    // Fall through to the direct child.
  }
  try {
    process.kill(pid, signal);
  } catch {
    // Already gone.
  }
}

function findString(value: unknown, keys: readonly string[], depth = 0): string | null {
  if (depth > 6 || value === null || typeof value !== "object") return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findString(item, keys, depth + 1);
      if (found) return found;
    }
    return null;
  }
  const entry = value as Record<string, unknown>;
  for (const key of keys) {
    const candidate = entry[key];
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
  }
  for (const candidate of Object.values(entry)) {
    const found = findString(candidate, keys, depth + 1);
    if (found) return found;
  }
  return null;
}

function findNumber(value: unknown, keys: readonly string[], depth = 0): number | null {
  if (depth > 6 || value === null || typeof value !== "object") return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findNumber(item, keys, depth + 1);
      if (found !== null) return found;
    }
    return null;
  }
  const entry = value as Record<string, unknown>;
  for (const key of keys) {
    const candidate = entry[key];
    if (typeof candidate === "number" && Number.isFinite(candidate) && candidate > 0) {
      return candidate;
    }
    if (typeof candidate === "string" && /^\d+$/u.test(candidate)) return Number(candidate);
  }
  for (const candidate of Object.values(entry)) {
    const found = findNumber(candidate, keys, depth + 1);
    if (found !== null) return found;
  }
  return null;
}

function loginCodeFromText(text: string): {
  userCode: string | null;
  verificationUri: string | null;
} {
  const uri = /https?:\/\/[^\s"'<>]+/u.exec(text)?.[0] ?? null;
  const code =
    /\b[A-Z0-9]{4,8}[-–][A-Z0-9]{4,8}\b/u.exec(text)?.[0] ??
    /\b[A-Z0-9]{6,12}\b/u.exec(text)?.[0] ??
    null;
  return { userCode: code, verificationUri: uri };
}

export class DingTalkDwsClient {
  readonly #sendPolicy: DingTalkSendPolicy;
  readonly #options: {
    readonly dataDir: string;
    readonly logger: Logger;
    readonly getSettings: () => Promise<DingTalkSettingsView>;
    readonly installer: DingTalkDwsInstaller;
  };
  #auth: Promise<DingTalkAuthStatus> | null = null;
  #loginProcess: ChildProcess | null = null;
  #loginState: DingTalkLoginState = {
    state: "idle",
    userCode: null,
    verificationUri: null,
    expiresAt: null,
    errorCode: null,
  };
  #loginText = "";
  #loginTimer: ReturnType<typeof setTimeout> | null = null;
  #events: ManagedProcess | null = null;
  #eventsExecutable: string | null = null;
  #onRecord: ((record: DwsEventRecord) => void) | null = null;
  #startingEvents: Promise<boolean> | null = null;
  #eventGeneration = 0;
  #disposed = false;

  constructor(options: {
    readonly dataDir: string;
    readonly logger: Logger;
    readonly getSettings: () => Promise<DingTalkSettingsView>;
    readonly installer: DingTalkDwsInstaller;
    readonly sendPolicy?: SendPolicyOptions;
  }) {
    this.#options = options;
    this.#sendPolicy = new DingTalkSendPolicy(options.sendPolicy);
  }

  async environment(): Promise<NodeJS.ProcessEnv> {
    const settings = await this.#options.getSettings();
    return {
      HOME: settings.home,
      PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      LANG: "C.UTF-8",
      LC_ALL: "C.UTF-8",
      TERM: "dumb",
      DWS_LANG: "zh",
      DWS_AUDIT: "off",
      NO_COLOR: "1",
    };
  }

  async executable(): Promise<string | null> {
    return this.#options.installer.resolveExecutable();
  }

  async runJson(
    args: readonly string[],
    timeoutMs = DEFAULT_TIMEOUT_MS,
    cwd?: string,
  ): Promise<DwsResult> {
    const commandArgs = await this.#sendPolicy.prepare(args);
    const executable = await this.executable();
    if (!executable) {
      return {
        exitCode: null,
        stdout: "",
        stderr: "",
        timedOut: false,
        truncated: false,
        value: null,
        errorCode: "not_installed",
        errorMessage: "dws is not installed",
      };
    }
    const environment = await this.environment();
    const result = await new Promise<{
      exitCode: number | null;
      stdout: string;
      stderr: string;
      timedOut: boolean;
      truncated: boolean;
    }>((resolve) => {
      let stdout = "";
      let stderr = "";
      let truncated = false;
      let settled = false;
      let timedOut = false;
      const settle = (exitCode: number | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ exitCode, stdout, stderr, timedOut, truncated });
      };
      let child: ChildProcess;
      try {
        child = spawn(executable, [...commandArgs, "--format", "json"], {
          stdio: ["ignore", "pipe", "pipe"],
          env: environment,
          ...(cwd ? { cwd } : {}),
          detached: true,
          windowsHide: true,
        });
      } catch {
        resolve({
          exitCode: null,
          stdout: "",
          stderr: "",
          timedOut: false,
          truncated: false,
        });
        return;
      }
      const timer = setTimeout(() => {
        timedOut = true;
        if (child.pid) processGroup(child.pid, "SIGTERM");
        settle(null);
      }, timeoutMs);
      child.stdout?.on("data", (chunk: Buffer) => {
        if (stdout.length >= MAX_OUTPUT_BYTES) {
          truncated = true;
          return;
        }
        stdout += chunk.toString("utf8").slice(0, MAX_OUTPUT_BYTES - stdout.length);
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        if (stderr.length < 64 * 1024) stderr += chunk.toString("utf8");
      });
      child.once("error", () => settle(null));
      child.once("close", (code) => settle(code));
    });
    const value = parseJsonObject(result.stdout);
    const failure = dwsErrorFromValue(value);
    if (
      args.slice(0, 3).join(" ") === "chat message send-a2ui-card" &&
      result.exitCode === 0 &&
      failure.code === null
    ) {
      const bizId = findString(value, ["bizId", "biz_id", "bizid"]);
      if (bizId) this.#sendPolicy.recordCard(commandArgs, bizId);
    }
    return {
      ...result,
      value,
      errorCode: result.timedOut
        ? "timeout"
        : result.exitCode === null
          ? "cli_failed"
          : (failure.code ?? (result.exitCode === 0 ? null : "cli_failed")),
      errorMessage: failure.message,
    };
  }

  async authStatus(refresh = false): Promise<DingTalkAuthStatus> {
    if (refresh) this.#auth = null;
    this.#auth ??= this.#readAuth();
    return await this.#auth;
  }

  invalidateAuth(): void {
    this.#auth = null;
  }

  async #readAuth(): Promise<DingTalkAuthStatus> {
    const executable = await this.executable();
    if (!executable) {
      return {
        installed: false,
        authenticated: false,
        userId: null,
        userName: null,
        corpName: null,
        errorCode: "not_installed",
      };
    }
    const result = await this.runJson(["auth", "status", "--readonly"], AUTH_TIMEOUT_MS);
    const data = result.value;
    if (!data || result.errorCode !== null) {
      return {
        installed: true,
        authenticated: false,
        userId: null,
        userName: null,
        corpName: null,
        errorCode: result.errorCode ?? "auth_failed",
      };
    }
    const authenticated = data.authenticated === true;
    return {
      installed: true,
      authenticated,
      userId: typeof data.user_id === "string" ? data.user_id : null,
      userName: typeof data.user_name === "string" ? data.user_name : null,
      corpName: typeof data.corp_name === "string" ? data.corp_name : null,
      errorCode: authenticated ? null : (result.errorCode ?? "not_logged_in"),
    };
  }

  loginState(): DingTalkLoginState {
    return { ...this.#loginState };
  }

  async startLogin(): Promise<DingTalkLoginState> {
    if (this.#loginState.state === "pending") return this.loginState();
    const executable = await this.executable();
    if (!executable) {
      throw new SidecarError("dws_not_installed", "请先安装 dws CLI 再发起登录。", 400);
    }
    this.cancelLogin();
    this.#loginText = "";
    this.#loginState = {
      state: "pending",
      userCode: null,
      verificationUri: null,
      expiresAt: null,
      errorCode: null,
    };
    const environment = await this.environment();
    const child = spawn(
      executable,
      ["auth", "login", "--device", "--no-browser", "--format", "json"],
      {
        stdio: ["ignore", "pipe", "pipe"],
        env: environment,
        detached: true,
        windowsHide: true,
      },
    );
    this.#loginProcess = child;
    let settled = false;
    const finishCode = (): boolean => {
      if (settled) return false;
      const parsed = parseJsonObject(this.#loginText);
      const userCode =
        findString(parsed, ["user_code", "userCode", "code"]) ??
        loginCodeFromText(this.#loginText).userCode;
      const verificationUri =
        findString(parsed, [
          "verification_uri_complete",
          "verification_uri",
          "verification_url",
          "verificationUrl",
          "url",
        ]) ?? loginCodeFromText(this.#loginText).verificationUri;
      if (!userCode && !verificationUri) return false;
      const expiresIn = findNumber(parsed, ["expires_in", "expiresIn"]);
      this.#loginState = {
        state: "pending",
        userCode,
        verificationUri,
        expiresAt: expiresIn ? Date.now() + expiresIn * 1_000 : null,
        errorCode: null,
      };
      settled = true;
      if (this.#loginTimer) clearTimeout(this.#loginTimer);
      this.#loginTimer = null;
      return true;
    };
    child.stdout?.on("data", (chunk: Buffer) => {
      this.#loginText = (this.#loginText + chunk.toString("utf8")).slice(-64 * 1024);
      finishCode();
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      this.#loginText = (this.#loginText + chunk.toString("utf8")).slice(-64 * 1024);
      finishCode();
    });
    child.once("error", () => {
      this.#loginProcess = null;
      if (!settled) {
        settled = true;
        this.#loginState = {
          ...this.#loginState,
          state: "failed",
          errorCode: "login_failed",
        };
      }
    });
    child.once("close", (code) => {
      if (this.#loginProcess === child) this.#loginProcess = null;
      if (!this.#loginState.userCode && !this.#loginState.verificationUri) {
        this.#loginState = {
          ...this.#loginState,
          state: "failed",
          errorCode: code === 0 ? "login_incomplete" : "login_failed",
        };
        return;
      }
      this.invalidateAuth();
      void this.authStatus(true).then((auth) => {
        this.#loginState = {
          ...this.#loginState,
          state: auth.authenticated ? "authenticated" : "failed",
          errorCode: auth.authenticated ? null : (auth.errorCode ?? "login_failed"),
        };
      });
    });
    await new Promise<void>((resolve) => {
      if (settled) {
        resolve();
        return;
      }
      this.#loginTimer = setTimeout(() => {
        this.#loginTimer = null;
        if (!settled) {
          settled = true;
          this.cancelLogin();
          this.#loginState = {
            state: "failed",
            userCode: null,
            verificationUri: null,
            expiresAt: null,
            errorCode: "login_timeout",
          };
        }
        resolve();
      }, 6_000);
      this.#loginTimer.unref?.();
      const poll = setInterval(() => {
        if (settled) {
          clearInterval(poll);
          resolve();
        }
      }, 25);
      poll.unref?.();
    });
    return this.loginState();
  }

  cancelLogin(): void {
    if (this.#loginTimer) clearTimeout(this.#loginTimer);
    this.#loginTimer = null;
    const child = this.#loginProcess;
    this.#loginProcess = null;
    if (child?.pid) processGroup(child.pid, "SIGTERM");
    if (this.#loginState.state === "pending") {
      this.#loginState = {
        state: "idle",
        userCode: null,
        verificationUri: null,
        expiresAt: null,
        errorCode: null,
      };
    }
  }

  async unreadConversations(count: number): Promise<{
    conversations: DingTalkConversation[];
    errorCode: string | null;
  }> {
    const result = await this.runJson([
      "chat",
      "message",
      "list-unread-conversations",
      "--count",
      String(Math.max(1, Math.min(count, 200))),
    ]);
    return { conversations: parseUnreadConversations(result.value), errorCode: result.errorCode };
  }

  async searchGroups(query: string): Promise<{
    conversations: DingTalkConversation[];
    errorCode: string | null;
  }> {
    const result = await this.runJson(["chat", "search", "--query", query, "--limit", "20"], 8_000);
    return { conversations: parseGroupSearch(result.value), errorCode: result.errorCode };
  }

  async searchPeople(query: string): Promise<{
    people: DingTalkPerson[];
    errorCode: string | null;
  }> {
    const result = await this.runJson(["contact", "user", "search", "--query", query], 8_000);
    return { people: parsePersonSearch(result.value), errorCode: result.errorCode };
  }

  async groupDirectory(): Promise<{
    directory: Map<
      string,
      { title: string; groupType: string | null; memberCount: number | null }
    > | null;
    errorCode: string | null;
  }> {
    const result = await this.runJson(["chat", "group", "list-all", "--limit", "200"], 8_000);
    return {
      directory: result.errorCode === null ? parseGroupDirectory(result.value) : null,
      errorCode: result.errorCode,
    };
  }

  async atMeHits(
    days: number,
    limit: number,
  ): Promise<{
    hits: { conversationId: string; createdAt: number | null }[];
    errorCode: string | null;
  }> {
    const result = await this.runJson(
      ["chat", "+at-me", "--days", String(days), "--limit", String(Math.max(1, limit))],
      8_000,
    );
    return { hits: parseAtMeHits(result.value), errorCode: result.errorCode };
  }

  async conversationInfo(conversationId: string): Promise<DingTalkConversation | null> {
    const result = await this.runJson(
      ["chat", "+conversation-info", "--group", conversationId],
      6_000,
    );
    return result.errorCode === null ? parseConversationInfo(result.value) : null;
  }

  async conversationInfoForUser(openDingTalkId: string): Promise<DingTalkConversation | null> {
    const result = await this.runJson(
      ["chat", "+conversation-info", "--open-dingtalk-id", openDingTalkId],
      6_000,
    );
    return result.errorCode === null ? parseConversationInfo(result.value) : null;
  }

  async messages(input: {
    conversationId: string;
    before?: number;
    limit: number;
    direction?: "older" | "newer";
    pageAll?: boolean;
    maxItems?: number;
  }): Promise<{
    messages: DingTalkMessage[];
    hasMore: boolean;
    nextCursor: number | null;
    errorCode: string | null;
  }> {
    const args = [
      "chat",
      "message",
      "list",
      "--group",
      input.conversationId,
      "--limit",
      String(input.limit),
    ];
    if (input.before !== undefined) {
      args.push("--time", formatDwsTime(input.before), "--direction", input.direction ?? "older");
    }
    if (input.pageAll) {
      args.push("--page-all", "--page-limit", "10", "--max-items", String(input.maxItems ?? 300));
    }
    const result = await this.runJson(args, 7_000);
    return {
      ...parseMessagesPage(result.value, null),
      errorCode: result.errorCode,
    };
  }

  async searchMessages(input: {
    query?: string;
    days?: number;
    limit: number;
  }): Promise<{ messages: DingTalkMessage[]; errorCode: string | null }> {
    const args = ["chat", "+search-msg"];
    if (input.query) args.push("--query", input.query);
    if (input.days !== undefined) args.push("--days", String(input.days));
    args.push("--limit", String(Math.max(1, Math.min(input.limit, 100))), "--order", "desc");
    const result = await this.runJson(args, 8_000);
    return {
      messages: result.value ? parseMessagesPage(result.value, null).messages : [],
      errorCode: result.errorCode,
    };
  }

  async members(conversationId: string): Promise<{
    members: DingTalkMember[];
    errorCode: string | null;
  }> {
    const result = await this.runJson(
      [
        "chat",
        "+chat-members-list",
        "--conversation-id",
        conversationId,
        "--member-types",
        "user",
        "--page-limit",
        "20",
      ],
      8_000,
    );
    return { members: parseMembers(result.value), errorCode: result.errorCode };
  }

  async downloadMedia(input: {
    readonly conversationId: string;
    readonly messageId: string;
    readonly resourceId: string;
    readonly resourceIdType: string;
    readonly fileName?: string | undefined;
    readonly maxBytes?: number | undefined;
  }): Promise<{
    readonly bytes: Buffer;
    readonly fileName: string;
    readonly errorCode: string | null;
  }> {
    const maxBytes = input.maxBytes ?? 12 * 1024 * 1024;
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "t3-dt-media-"));
    try {
      const isDriveFile = input.resourceIdType === "fileId";
      const safeName = (input.fileName ?? "")
        .replace(/[/\\\u0000-\u001f\u007f]/gu, "_")
        .trim()
        .slice(0, 120);
      const targetName = safeName || (isDriveFile ? "attachment.bin" : "media.bin");
      const outputPath = path.join(tempDir, targetName);
      const args = isDriveFile
        ? ["drive", "+download", "--node", input.resourceId, "--output", targetName]
        : [
            "chat",
            "message",
            "download-media",
            "--type",
            input.resourceIdType || "mediaId",
            "--resource-id",
            input.resourceId,
            "--message-id",
            input.messageId,
            "--open-conversation-id",
            input.conversationId,
            "--output",
            outputPath,
          ];
      const result = await this.runJson(args, 20_000, isDriveFile ? tempDir : undefined);
      if (result.errorCode !== null) {
        return { bytes: Buffer.alloc(0), fileName: targetName, errorCode: result.errorCode };
      }
      const entries = await fs.readdir(tempDir);
      const actualName = entries.includes(targetName) ? targetName : entries[0];
      if (!actualName) {
        return { bytes: Buffer.alloc(0), fileName: targetName, errorCode: "media_not_found" };
      }
      const actualPath = path.join(tempDir, actualName);
      const info = await fs.lstat(actualPath);
      if (!info.isFile() || info.size <= 0 || info.size > maxBytes) {
        return { bytes: Buffer.alloc(0), fileName: actualName, errorCode: "media_too_large" };
      }
      const bytes = await fs.readFile(actualPath);
      return { bytes, fileName: safeName || actualName, errorCode: null };
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  async sendMessage(input: {
    target: { group: string } | { openDingTalkId: string };
    content: string;
    atOpenDingTalkIds?: readonly string[];
    atAll?: boolean;
    timeoutSeconds?: number;
  }): Promise<{ ok: boolean; openTaskId: string | null; errorCode: string | null }> {
    const args = ["chat", "message", "send", "--ai-tag=false"];
    if ("group" in input.target) {
      args.push("--conversation-id", input.target.group);
      if (input.atOpenDingTalkIds?.length) {
        args.push("--at-open-dingtalk-ids", input.atOpenDingTalkIds.join(","));
      }
      if (input.atAll === true) args.push("--at-all");
    } else {
      args.push("--open-dingtalk-id", input.target.openDingTalkId);
    }
    args.push("--content", input.content);
    let runTimeoutMs = 15_000;
    if (
      typeof input.timeoutSeconds === "number" &&
      Number.isFinite(input.timeoutSeconds) &&
      input.timeoutSeconds > 0
    ) {
      const secs = Math.floor(input.timeoutSeconds);
      args.push("--timeout", String(secs));
      runTimeoutMs = Math.max(15_000, (secs + 5) * 1_000);
    }
    args.push("--yes");
    const result = await this.runJson(args, runTimeoutMs);
    return {
      ok: result.errorCode === null && result.exitCode === 0,
      openTaskId: findString(result.value, ["openTaskId", "open_task_id", "taskId"]),
      errorCode: result.errorCode,
    };
  }

  async sendFileMessage(input: {
    target: { group: string } | { openDingTalkId: string };
    filePath: string;
  }): Promise<{ ok: boolean; openTaskId: string | null; errorCode: string | null }> {
    const args = ["chat", "message", "send", "--ai-tag=false"];
    if ("group" in input.target) {
      args.push("--conversation-id", input.target.group);
    } else {
      args.push("--open-dingtalk-id", input.target.openDingTalkId);
    }
    args.push("--msg-type", "file", "--file", input.filePath, "--timeout", "300", "--yes");
    const result = await this.runJson(args, 310_000);
    return {
      ok: result.errorCode === null && result.exitCode === 0,
      openTaskId: findString(result.value, ["openTaskId", "open_task_id", "taskId"]),
      errorCode: result.errorCode,
    };
  }

  async sendA2uiCard(input: {
    target: { group: string } | { openDingTalkId: string };
    content: string;
    summary: string;
    atOpenDingTalkIds?: readonly string[];
    atAll?: boolean;
  }): Promise<{ ok: boolean; bizId: string | null; errorCode: string | null }> {
    const args = ["chat", "message", "send-a2ui-card"];
    if ("group" in input.target) args.push("--conversation-id", input.target.group);
    else args.push("--open-dingtalk-id", input.target.openDingTalkId);
    if (input.atOpenDingTalkIds?.length) {
      args.push("--at-open-dingtalk-ids", input.atOpenDingTalkIds.join(","));
    }
    if (input.atAll === true) args.push("--at-all");
    args.push("--summary", input.summary, "--content", input.content, "--yes");
    const result = await this.runJson(args, 8_000);
    return {
      ok: result.errorCode === null && result.exitCode === 0,
      bizId: findString(result.value, ["bizId", "biz_id", "bizid"]),
      errorCode: result.errorCode,
    };
  }

  async updateA2uiCard(input: {
    bizId: string;
    content: string;
    flowStatus: "INPUTTING" | "FINISH";
    annotations?: string;
  }): Promise<{ ok: boolean; errorCode: string | null }> {
    const args = [
      "chat",
      "message",
      "update-a2ui-card",
      "--biz-id",
      input.bizId,
      "--content",
      input.content,
      "--flow-status",
      input.flowStatus,
    ];
    if (input.flowStatus === "FINISH" && input.annotations) {
      args.push("--a2ui-annotations", input.annotations);
    }
    args.push("--yes");
    const result = await this.runJson(args, 8_000);
    return { ok: result.errorCode === null && result.exitCode === 0, errorCode: result.errorCode };
  }

  async markRead(
    conversationId: string,
    messageId: string,
  ): Promise<{ ok: boolean; errorCode: string | null }> {
    const cid = conversationId.trim();
    const mid = messageId.trim();
    if (!cid || !mid) {
      return { ok: false, errorCode: "invalid_request" };
    }
    const result = await this.runJson(
      ["chat", "mark-read", "--conversation-id", cid, "--message-id", mid],
      8_000,
    );
    return { ok: result.errorCode === null && result.exitCode === 0, errorCode: result.errorCode };
  }

  async clearRedPoint(conversationId: string): Promise<{ ok: boolean; errorCode: string | null }> {
    const cid = conversationId.trim();
    if (!cid) {
      return { ok: false, errorCode: "invalid_request" };
    }
    const result = await this.runJson(["chat", "clear-red-point", "--conversation-id", cid], 8_000);
    return { ok: result.errorCode === null && result.exitCode === 0, errorCode: result.errorCode };
  }

  async clearAllRedPoints(): Promise<{ ok: boolean; errorCode: string | null }> {
    const result = await this.runJson(["chat", "clear-all-red-point"], 10_000);
    return { ok: result.errorCode === null && result.exitCode === 0, errorCode: result.errorCode };
  }

  async setConversationMuted(
    conversationId: string,
    muted: boolean,
  ): Promise<{ ok: boolean; errorCode: string | null }> {
    const cid = conversationId.trim();
    if (!cid) {
      return { ok: false, errorCode: "invalid_request" };
    }
    const args = ["chat", "mute", "--conversation-id", cid];
    if (!muted) args.push("--off");
    const result = await this.runJson(args, 8_000);
    return { ok: result.errorCode === null && result.exitCode === 0, errorCode: result.errorCode };
  }

  async recentSentConversations(
    userId: string,
    limit = 50,
  ): Promise<{ conversations: DingTalkConversation[]; errorCode: string | null }> {
    const uid = userId.trim();
    if (!uid) {
      return { conversations: [], errorCode: "invalid_request" };
    }
    const result = await this.runJson(
      [
        "chat",
        "message",
        "list-by-sender",
        "--sender-user-id",
        uid,
        "--limit",
        String(Math.max(1, Math.min(limit, 100))),
      ],
      8_000,
    );
    return {
      conversations: result.errorCode === null ? parseRecentSentConversations(result.value) : [],
      errorCode: result.errorCode,
    };
  }

  async topConversations(): Promise<{
    conversations: DingTalkConversation[];
    errorCode: string | null;
  }> {
    const result = await this.runJson(["chat", "+conversation-list-top"], 8_000);
    return {
      conversations: result.errorCode === null ? parseTopConversations(result.value) : [],
      errorCode: result.errorCode,
    };
  }

  async groupUserSettings(conversationIds: readonly string[]): Promise<{
    settings: Map<string, { muted: boolean; pinned: boolean }>;
    errorCode: string | null;
  }> {
    const unique = [...new Set(conversationIds.map((id) => id.trim()).filter(Boolean))].slice(
      0,
      100,
    );
    if (unique.length === 0) {
      return { settings: new Map(), errorCode: null };
    }
    const result = await this.runJson(
      ["chat", "group", "user-settings", "query", "--groups", unique.join(",")],
      8_000,
    );
    return {
      settings: result.errorCode === null ? parseGroupUserSettings(result.value) : new Map(),
      errorCode: result.errorCode,
    };
  }

  async assertCanSend(target: { group: string } | { openDingTalkId: string }): Promise<void> {
    await this.#sendPolicy.assertTarget(target);
  }

  async testSendMode(): Promise<boolean> {
    return this.#sendPolicy.restricted();
  }

  async startEvents(onRecord: (record: DwsEventRecord) => void): Promise<boolean> {
    if (this.#disposed) return false;
    this.#onRecord = onRecord;
    if (this.#startingEvents) return await this.#startingEvents;
    const generation = this.#eventGeneration;
    const task = this.#startEvents(generation);
    this.#startingEvents = task;
    try {
      return await task;
    } finally {
      if (this.#startingEvents === task) this.#startingEvents = null;
    }
  }

  async #startEvents(generation: number): Promise<boolean> {
    const executable = await this.executable();
    if (!executable || this.#disposed || generation !== this.#eventGeneration) return false;
    if (this.#events && this.#eventsExecutable === executable) {
      this.#events.start();
      return true;
    }
    const previous = this.#events;
    this.#events = null;
    this.#eventsExecutable = null;
    await previous?.stop();
    const environment = await this.environment();
    if (this.#disposed || generation !== this.#eventGeneration) return false;
    this.#eventsExecutable = executable;
    this.#events = new ManagedProcess({
      dataDir: this.#options.dataDir,
      name: "dingtalk-dws-events",
      command: executable,
      args: [
        "event",
        "consume",
        "user_im_message_receive_o2o_all",
        "user_im_message_receive_group_all",
        "--flatten",
        "-f",
        "ndjson",
      ],
      env: environment,
      initialDelayMs: 5_000,
      maxDelayMs: 60_000,
      stableMs: 60_000,
      logStdout: false,
      logStderr: false,
      onStdoutLine: (line) => {
        const event = parseDwsEventLine(line);
        if (event) this.#onRecord?.(event);
      },
    });
    this.#events.start();
    return true;
  }

  async stopEvents(): Promise<void> {
    this.#eventGeneration += 1;
    const events = this.#events;
    this.#events = null;
    this.#eventsExecutable = null;
    await Promise.all([
      events?.stop().catch(() => undefined),
      this.#startingEvents?.catch(() => undefined),
    ]);
  }

  eventsStatus(): { running: boolean; pid: number | null; restarts: number } {
    if (!this.#events) return { running: false, pid: null, restarts: 0 };
    const status = this.#events.status();
    return { running: status.running, pid: status.pid, restarts: status.restarts };
  }

  async dispose(): Promise<void> {
    this.#disposed = true;
    this.cancelLogin();
    await this.stopEvents();
  }
}

export function formatDwsTime(ms: number): string {
  const shanghai = new Date(ms + 8 * 60 * 60_000);
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${shanghai.getUTCFullYear()}-${pad(shanghai.getUTCMonth() + 1)}-${pad(
    shanghai.getUTCDate(),
  )} ${pad(shanghai.getUTCHours())}:${pad(shanghai.getUTCMinutes())}:${pad(
    shanghai.getUTCSeconds(),
  )}`;
}
