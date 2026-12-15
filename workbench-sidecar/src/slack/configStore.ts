import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { SidecarError } from "../errors.ts";
import type { Logger } from "../shared/logger.ts";
import { maskSecret } from "../shared/sanitize.ts";
import type { SecretStore } from "../shared/secrets.ts";
import { isRecord } from "../util.ts";
import type {
  SlackConversationKind,
  SlackPersonaBinding,
  SlackPersonaKey,
  SlackPersonasConfig,
  SlackSettings,
} from "./types.ts";

export const SLACK_USER_TOKEN_SECRET_NAME = "slack-user-token";
export const SLACK_SETTINGS_FILENAME = "slack-settings.json";

const SLACK_TOKEN_MIN_LENGTH = 20;
const SLACK_TOKEN_MAX_LENGTH = 512;
const MAX_SETTINGS_BYTES = 256 * 1024;
const MAX_TRACKED_CHANNELS = 500;

const SLACK_ID_PATTERN = /^[A-Za-z0-9_-]{2,64}$/u;
const SLACK_TS_PATTERN = /^\d{1,16}(?:\.\d{1,12})?$/u;

export function isValidSlackUserToken(value: string): boolean {
  return (
    value.length >= SLACK_TOKEN_MIN_LENGTH &&
    value.length <= SLACK_TOKEN_MAX_LENGTH &&
    value.startsWith("xoxp-") &&
    !/[\s\u0000-\u001f\u007f]/u.test(value)
  );
}

export function validateSlackUserToken(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new SidecarError(
      "invalid_slack_token",
      "请提供有效的 Slack User Token（以 xoxp- 开头）。",
      400,
    );
  }
  if (/[\s\u0000-\u001f\u007f]/u.test(raw)) {
    throw new SidecarError("invalid_slack_token", "Slack User Token 不能包含空白或控制字符。", 400);
  }
  if (!raw.startsWith("xoxp-")) {
    throw new SidecarError(
      "invalid_slack_token",
      "仅支持以 xoxp- 开头的 Slack User OAuth Token。",
      400,
    );
  }
  if (raw.length < SLACK_TOKEN_MIN_LENGTH || raw.length > SLACK_TOKEN_MAX_LENGTH) {
    throw new SidecarError(
      "invalid_slack_token",
      "Slack User Token 长度需在 20 到 512 个字符之间。",
      400,
    );
  }
  return raw;
}

export function validateSlackId(raw: unknown, fieldName: string): string {
  if (typeof raw !== "string" || !SLACK_ID_PATTERN.test(raw.trim())) {
    throw new SidecarError("invalid_request", `"${fieldName}" 格式无效。`, 400);
  }
  return raw.trim();
}

export function validateSlackTs(raw: unknown, fieldName = "ts"): string {
  if (typeof raw !== "string" || !SLACK_TS_PATTERN.test(raw.trim())) {
    throw new SidecarError("invalid_request", `"${fieldName}" 不是有效的 Slack 时间戳。`, 400);
  }
  return raw.trim();
}

export function compareSlackTs(left: string, right: string): number {
  const [leftSecRaw = "0", leftFracRaw = ""] = left.split(".");
  const [rightSecRaw = "0", rightFracRaw = ""] = right.split(".");
  const leftSec = Number(leftSecRaw);
  const rightSec = Number(rightSecRaw);
  if (Number.isFinite(leftSec) && Number.isFinite(rightSec) && leftSec !== rightSec) {
    return leftSec < rightSec ? -1 : 1;
  }
  const width = Math.max(leftFracRaw.length, rightFracRaw.length, 6);
  const leftFrac = leftFracRaw.padEnd(width, "0");
  const rightFrac = rightFracRaw.padEnd(width, "0");
  if (leftFrac === rightFrac) return 0;
  return leftFrac < rightFrac ? -1 : 1;
}

function sanitizeLabel(raw: unknown, fieldName: string, maxLength: number): string {
  if (typeof raw !== "string") {
    throw new SidecarError("invalid_request", `"${fieldName}" 必须是字符串。`, 400);
  }
  if (/[\u0000-\u001f\u007f]/u.test(raw)) {
    throw new SidecarError("invalid_request", `"${fieldName}" 不能包含控制字符。`, 400);
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > maxLength) {
    throw new SidecarError(
      "invalid_request",
      `"${fieldName}" 不能为空且不能超过 ${String(maxLength)} 个字符。`,
      400,
    );
  }
  return trimmed;
}

function parseOptionalNullableString(
  raw: unknown,
  fieldName: string,
  maxLength: number,
  pattern?: RegExp,
): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") {
    throw new SidecarError("invalid_request", `"${fieldName}" 必须是字符串或 null。`, 400);
  }
  if (/[\u0000-\u001f\u007f]/u.test(raw)) {
    throw new SidecarError("invalid_request", `"${fieldName}" 不能包含控制字符。`, 400);
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > maxLength) {
    throw new SidecarError(
      "invalid_request",
      `"${fieldName}" 不能超过 ${String(maxLength)} 个字符。`,
      400,
    );
  }
  if (pattern && !pattern.test(trimmed)) {
    throw new SidecarError("invalid_request", `"${fieldName}" 格式无效。`, 400);
  }
  return trimmed;
}

function parseConversationKind(raw: unknown): SlackConversationKind {
  if (raw === "im" || raw === "mpim" || raw === "channel") {
    return raw;
  }
  if (raw === "dm") return "im";
  if (raw === "public_channel" || raw === "private_channel") return "channel";
  throw new SidecarError("invalid_request", '"kind" 必须是 "im"、"mpim" 或 "channel"。', 400);
}

export function validatePersonaBinding(raw: unknown): SlackPersonaBinding | null {
  if (raw === null) return null;
  if (!isRecord(raw)) {
    throw new SidecarError("invalid_request", "角色绑定配置必须是对象或 null。", 400);
  }
  if (raw.channelId === null || raw.channelId === "") {
    return null;
  }
  const channelId = validateSlackId(raw.channelId, "channelId");
  const channelName =
    raw.channelName === undefined || raw.channelName === null || raw.channelName === ""
      ? channelId
      : sanitizeLabel(raw.channelName, "channelName", 200);
  const kind = parseConversationKind(raw.kind ?? raw.channelType ?? raw.type);
  const botUserId = parseOptionalNullableString(raw.botUserId, "botUserId", 64, SLACK_ID_PATTERN);
  const botDisplayName = parseOptionalNullableString(raw.botDisplayName, "botDisplayName", 120);
  let autoMention = false;
  const rawAutoMention = raw.autoMention !== undefined ? raw.autoMention : raw.autoMentionInChannel;
  if (rawAutoMention !== undefined) {
    if (typeof rawAutoMention !== "boolean") {
      throw new SidecarError("invalid_request", '"autoMention" 必须是布尔值。', 400);
    }
    autoMention = rawAutoMention;
  }
  return {
    channelId,
    channelName,
    kind,
    botUserId,
    botDisplayName,
    autoMention,
  };
}

export function parsePersonaPatch(
  raw: unknown,
): Readonly<Partial<Record<SlackPersonaKey, SlackPersonaBinding | null>>> {
  if (!isRecord(raw)) {
    throw new SidecarError("invalid_request", "personas 配置必须是 JSON 对象。", 400);
  }
  const patch: Partial<Record<SlackPersonaKey, SlackPersonaBinding | null>> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key !== "muse" && key !== "dot") {
      throw new SidecarError("invalid_request", `不支持的 Slack 角色键 "${key}"。`, 400);
    }
    if (value !== undefined) {
      patch[key] = validatePersonaBinding(value);
    }
  }
  return patch;
}

function tryParseStoredBinding(raw: unknown): SlackPersonaBinding | null {
  if (raw === null || raw === undefined) return null;
  try {
    return validatePersonaBinding(raw);
  } catch {
    return null;
  }
}

function parseStoredSettings(raw: unknown): SlackSettings {
  if (!isRecord(raw)) {
    return {
      personas: { muse: null, dot: null },
      lastReadTsByChannel: {},
    };
  }
  const rawPersonas = isRecord(raw.personas) ? raw.personas : {};
  const personas: SlackPersonasConfig = {
    muse: tryParseStoredBinding(rawPersonas.muse),
    dot: tryParseStoredBinding(rawPersonas.dot),
  };
  const lastReadTsByChannel: Record<string, string> = {};
  if (isRecord(raw.lastReadTsByChannel)) {
    let count = 0;
    for (const [channelId, ts] of Object.entries(raw.lastReadTsByChannel)) {
      if (count >= MAX_TRACKED_CHANNELS) break;
      if (SLACK_ID_PATTERN.test(channelId) && typeof ts === "string" && SLACK_TS_PATTERN.test(ts)) {
        lastReadTsByChannel[channelId] = ts;
        count += 1;
      }
    }
  }
  return { personas, lastReadTsByChannel };
}

function isMissing(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

export interface SlackConfigStoreOptions {
  readonly dataDir: string;
  readonly secrets: SecretStore;
  readonly logger?: Pick<Logger, "registerSecret" | "forgetSecret">;
}

export class SlackConfigStore {
  readonly #dir: string;
  readonly #settingsFile: string;
  readonly #secrets: SecretStore;
  readonly #logger: Pick<Logger, "registerSecret" | "forgetSecret"> | undefined;
  #loadedToken = false;
  #cachedToken: string | null = null;
  #writeQueue: Promise<void> = Promise.resolve();

  constructor(options: SlackConfigStoreOptions) {
    this.#dir = options.dataDir;
    this.#settingsFile = path.join(options.dataDir, SLACK_SETTINGS_FILENAME);
    this.#secrets = options.secrets;
    this.#logger = options.logger;
  }

  get settingsPath(): string {
    return this.#settingsFile;
  }

  async readToken(): Promise<string | null> {
    if (!this.#loadedToken) {
      const stored = await this.#secrets.read(SLACK_USER_TOKEN_SECRET_NAME).catch(() => null);
      this.#cachedToken = stored !== null && isValidSlackUserToken(stored) ? stored : null;
      this.#loadedToken = true;
    }
    if (this.#cachedToken !== null) {
      this.#logger?.registerSecret(this.#cachedToken);
    }
    return this.#cachedToken;
  }

  async getMaskedToken(): Promise<string | null> {
    return maskSecret(await this.readToken());
  }

  async saveToken(
    token: string,
  ): Promise<{ readonly configured: true; readonly masked: string | null }> {
    const validated = validateSlackUserToken(token);
    this.#logger?.registerSecret(validated);
    await this.#secrets.set(SLACK_USER_TOKEN_SECRET_NAME, validated);
    this.#cachedToken = validated;
    this.#loadedToken = true;
    return {
      configured: true,
      masked: maskSecret(validated),
    };
  }

  async clearToken(): Promise<void> {
    await this.#secrets.clear(SLACK_USER_TOKEN_SECRET_NAME);
    this.#cachedToken = null;
    this.#loadedToken = true;
  }

  async readSettings(): Promise<SlackSettings> {
    return this.#readSettingsRaw();
  }

  async updatePersonas(
    patch: Readonly<Partial<Record<SlackPersonaKey, SlackPersonaBinding | null>>>,
  ): Promise<SlackSettings> {
    return this.#enqueueWrite(async (current) => ({
      personas: {
        muse: patch.muse !== undefined ? patch.muse : current.personas.muse,
        dot: patch.dot !== undefined ? patch.dot : current.personas.dot,
      },
      lastReadTsByChannel: { ...current.lastReadTsByChannel },
    }));
  }

  async setLastReadTs(channelId: string, ts: string): Promise<SlackSettings> {
    const validChannelId = validateSlackId(channelId, "channelId");
    const validTs = validateSlackTs(ts, "ts");
    return this.#enqueueWrite(async (current) => {
      const existing = current.lastReadTsByChannel[validChannelId];
      if (existing && compareSlackTs(validTs, existing) <= 0) {
        return current;
      }
      const nextMap: Record<string, string> = { ...current.lastReadTsByChannel };
      nextMap[validChannelId] = validTs;
      const keys = Object.keys(nextMap);
      if (keys.length > MAX_TRACKED_CHANNELS) {
        const pinned = new Set<string>();
        if (current.personas.muse) pinned.add(current.personas.muse.channelId);
        if (current.personas.dot) pinned.add(current.personas.dot.channelId);
        pinned.add(validChannelId);
        const removable = keys
          .filter((key) => !pinned.has(key))
          .sort((a, b) => compareSlackTs(nextMap[a]!, nextMap[b]!));
        while (Object.keys(nextMap).length > MAX_TRACKED_CHANNELS && removable.length > 0) {
          const oldestKey = removable.shift();
          if (oldestKey) delete nextMap[oldestKey];
        }
      }
      return {
        personas: current.personas,
        lastReadTsByChannel: nextMap,
      };
    });
  }

  async #enqueueWrite(
    updater: (current: SlackSettings) => Promise<SlackSettings>,
  ): Promise<SlackSettings> {
    let result!: SlackSettings;
    const next = this.#writeQueue.then(async () => {
      const current = await this.#readSettingsRaw();
      const updated = await updater(current);
      await this.#writeSettingsRaw(updated);
      result = updated;
    });
    this.#writeQueue = next.catch(() => undefined);
    await next;
    return result;
  }

  async #readSettingsRaw(): Promise<SlackSettings> {
    let info;
    try {
      info = await lstat(this.#settingsFile);
    } catch (error) {
      if (isMissing(error)) {
        return {
          personas: { muse: null, dot: null },
          lastReadTsByChannel: {},
        };
      }
      throw new SidecarError("slack_settings_read_failed", "无法读取 Slack 配置文件。", 500);
    }
    if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_SETTINGS_BYTES) {
      throw new SidecarError("slack_settings_read_failed", "Slack 配置文件异常。", 500);
    }
    try {
      const parsed: unknown = JSON.parse(await readFile(this.#settingsFile, "utf8"));
      return parseStoredSettings(parsed);
    } catch {
      throw new SidecarError("slack_settings_read_failed", "Slack 配置文件 JSON 格式损坏。", 500);
    }
  }

  async #writeSettingsRaw(settings: SlackSettings): Promise<void> {
    await mkdir(this.#dir, { recursive: true, mode: 0o700 });
    await chmod(this.#dir, 0o700).catch(() => undefined);
    const temporary = path.join(this.#dir, `.slack-settings.${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, `${JSON.stringify(settings, null, 2)}\n`, {
        mode: 0o600,
        flag: "wx",
      });
      const handle = await open(temporary, "r+");
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temporary, this.#settingsFile);
      await chmod(this.#settingsFile, 0o600);
    } finally {
      await rm(temporary, { force: true }).catch(() => undefined);
    }
  }
}
