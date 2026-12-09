import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { SidecarError } from "../errors.ts";
import { isRecord } from "../util.ts";
import { assertModelName, assertOpenAIModelName } from "./sanitize.ts";

export type ModelProvider = "gemini" | "openai";

export const DEFAULT_MODEL_PROVIDER: ModelProvider = "gemini";
export const DEFAULT_GEMINI_MODEL = "gemini-3.5-flash-lite";
export const DEFAULT_GEMINI_TIMEOUT_MS = 20_000;
export const DEFAULT_OPENAI_BASE_URL = "https://api.openai.com/v1";
export const DEFAULT_OPENAI_MODEL = "gpt-4o-mini";
export const DEFAULT_JARVIS_VERSION = "0.26.0";
export const DEFAULT_JARVIS_RELEASE_API_URL =
  "https://jarvis.eshetang.com/jarvis.v1.AppUpgradePublicService/ListPublishedReleases";
export const DEFAULT_JARVIS_DOWNLOAD_BASE_URL =
  "https://jarvis.eshetang.com/api/public/app-upgrade/releases";
export const DEFAULT_DWS_VERSION = "v1.0.68";
export const DEFAULT_DWS_SHA256 =
  "bdcc2eb51d7c5d29f0dd88a527eab2d54bb3c09f042c721c0adfb5dd641f7556";
export const DEFAULT_DWS_DOWNLOAD_URL =
  "https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli/releases/download/{version}/dws-linux-arm64.tar.gz";
export const DEFAULT_DWS_CHECKSUMS_URL =
  "https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli/releases/download/{version}/checksums.txt";
export const DEFAULT_GITLAB_BASE_URL = "https://gitlab.xianghuanji.com";
export const DEFAULT_GITLAB_SSH_HOST = "mac";

export interface WorkbenchSettings {
  readonly modelProvider: ModelProvider;
  readonly geminiModel: string;
  readonly geminiTimeoutMs: number;
  readonly openaiBaseUrl: string;
  readonly openaiModel: string;
  readonly webPublicUrl: string | null;
  readonly jarvisVersion: string;
  readonly jarvisReleaseApiUrl: string;
  readonly jarvisDownloadBaseUrl: string;
  readonly jarvisExecutable: string | null;
  readonly dingtalkDwsVersion: string;
  readonly dingtalkDwsDownloadUrl: string;
  readonly dingtalkDwsSha256: string;
  readonly dingtalkDwsChecksumsUrl: string;
  readonly dingtalkDwsExecutable: string | null;
  readonly dingtalkHome: string | null;
  readonly dingtalkCodexHome: string | null;
  readonly gitlabBaseUrl: string;
  readonly gitlabSshHost: string;
}

const ALLOWED_KEYS: ReadonlySet<string> = new Set([
  "modelProvider",
  "geminiModel",
  "geminiTimeoutMs",
  "openaiBaseUrl",
  "openaiModel",
  "webPublicUrl",
  "jarvisVersion",
  "jarvisReleaseApiUrl",
  "jarvisDownloadBaseUrl",
  "jarvisExecutable",
  "dingtalkDwsVersion",
  "dingtalkDwsDownloadUrl",
  "dingtalkDwsSha256",
  "dingtalkDwsChecksumsUrl",
  "dingtalkDwsExecutable",
  "dingtalkHome",
  "dingtalkCodexHome",
  "gitlabBaseUrl",
  "gitlabSshHost",
]);

const MAX_SETTINGS_BYTES = 64 * 1024;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

function optionalText(value: unknown, label: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") {
    throw new SidecarError("invalid_setting", `${label} must be a string.`, 400);
  }
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
}

function absolutePathOrNull(value: unknown, label: string): string | null {
  const raw = optionalText(value, label);
  if (raw === null) return null;
  if (!path.isAbsolute(raw) || raw.includes("\0")) {
    throw new SidecarError("invalid_setting", `${label} must be an absolute path.`, 400);
  }
  return path.normalize(raw);
}

function parseTimeoutMs(value: unknown, fallback: number): number {
  if (value === undefined || value === null || value === "") return fallback;
  const num = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(num) || !Number.isInteger(num) || num < 1_000 || num > 120_000) {
    throw new SidecarError(
      "invalid_setting",
      "geminiTimeoutMs must be an integer between 1000 and 120000.",
      400,
    );
  }
  return num;
}

function parseWebPublicUrl(value: unknown): string | null {
  const raw = optionalText(value, "webPublicUrl");
  if (raw === null) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new SidecarError("invalid_setting", "webPublicUrl must be a valid HTTP(S) URL.", 400);
  }
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new SidecarError(
      "invalid_setting",
      "webPublicUrl must be an HTTP(S) URL without credentials, query, or fragment.",
      400,
    );
  }
  return url.toString().replace(/\/+$/u, "");
}

function parseJarvisUrl(
  value: unknown,
  fallback: string,
  label: string,
  disallowSearch: boolean,
): string {
  const raw = optionalText(value, label) ?? fallback;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new SidecarError("invalid_setting", `${label} is not a valid URL.`, 400);
  }
  const isLoopback = LOOPBACK_HOSTS.has(url.hostname.toLowerCase());
  if (
    url.username ||
    url.password ||
    url.hash ||
    (disallowSearch && url.search) ||
    (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback))
  ) {
    throw new SidecarError("invalid_setting", `${label} must use HTTPS (or loopback HTTP).`, 400);
  }
  return url.toString();
}

function parseDwsTemplate(value: unknown, fallback: string, label: string): string {
  const raw = optionalText(value, label) ?? fallback;
  if (!raw.includes("{version}")) {
    throw new SidecarError("invalid_setting", `${label} must contain {version}.`, 400);
  }
  let url: URL;
  try {
    url = new URL(raw.replaceAll("{version}", DEFAULT_DWS_VERSION));
  } catch {
    throw new SidecarError("invalid_setting", `${label} is not a valid URL.`, 400);
  }
  const isLoopback = LOOPBACK_HOSTS.has(url.hostname.toLowerCase());
  if (
    url.username ||
    url.password ||
    (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback))
  ) {
    throw new SidecarError("invalid_setting", `${label} must use HTTPS (or loopback HTTP).`, 400);
  }
  return raw;
}

function parseGitLabBaseUrl(value: unknown): string {
  const raw = optionalText(value, "gitlabBaseUrl") ?? DEFAULT_GITLAB_BASE_URL;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new SidecarError("invalid_setting", "gitlabBaseUrl must be a valid HTTP(S) URL.", 400);
  }
  if (
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new SidecarError(
      "invalid_setting",
      "gitlabBaseUrl must be an HTTP(S) URL without credentials, query, or fragment.",
      400,
    );
  }
  return url.toString().replace(/\/+$/u, "");
}

function parseModelProvider(value: unknown): ModelProvider {
  const raw = optionalText(value, "modelProvider");
  if (raw === null) return DEFAULT_MODEL_PROVIDER;
  if (raw === "gemini" || raw === "openai") return raw;
  throw new SidecarError("invalid_setting", 'modelProvider must be "gemini" or "openai".', 400);
}

export function normalizeOpenAIBaseUrl(value: unknown): string {
  const raw = optionalText(value, "openaiBaseUrl") ?? DEFAULT_OPENAI_BASE_URL;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new SidecarError("invalid_setting", "openaiBaseUrl must be a valid HTTP(S) URL.", 400);
  }
  if (
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new SidecarError(
      "invalid_setting",
      "openaiBaseUrl must be an HTTP(S) URL without credentials, query, or fragment.",
      400,
    );
  }
  let normalized = url.toString().replace(/\/+$/u, "");
  normalized = normalized.replace(/\/chat\/completions$/iu, "");
  if (
    url.hostname.toLowerCase() === "api.openai.com" &&
    (url.pathname === "" || url.pathname === "/")
  ) {
    return `${url.origin}/v1`;
  }
  return normalized;
}

function parseGitLabSshHost(value: unknown): string {
  const raw = optionalText(value, "gitlabSshHost") ?? DEFAULT_GITLAB_SSH_HOST;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u.test(raw)) {
    throw new SidecarError(
      "invalid_setting",
      "gitlabSshHost must be a valid SSH Host alias (letters, digits, dot, underscore, hyphen).",
      400,
    );
  }
  return raw;
}

export function parseWorkbenchSettings(raw: Readonly<Record<string, unknown>>): WorkbenchSettings {
  const jarvisVersion = optionalText(raw.jarvisVersion, "jarvisVersion") ?? DEFAULT_JARVIS_VERSION;
  if (!/^[0-9]+(?:\.[0-9]+){1,3}(?:[-+][0-9A-Za-z.-]+)?$/u.test(jarvisVersion)) {
    throw new SidecarError("invalid_setting", "jarvisVersion is invalid.", 400);
  }

  const dingtalkDwsVersion =
    optionalText(raw.dingtalkDwsVersion, "dingtalkDwsVersion") ?? DEFAULT_DWS_VERSION;
  if (!/^v?\d{1,3}\.\d{1,3}\.\d{1,3}(?:[-+][A-Za-z0-9.-]{1,40})?$/u.test(dingtalkDwsVersion)) {
    throw new SidecarError("invalid_setting", "dingtalkDwsVersion is invalid.", 400);
  }

  const configuredSha = optionalText(raw.dingtalkDwsSha256, "dingtalkDwsSha256");
  const dingtalkDwsSha256 =
    dingtalkDwsVersion === DEFAULT_DWS_VERSION
      ? (configuredSha ?? DEFAULT_DWS_SHA256)
      : configuredSha?.toLowerCase() === DEFAULT_DWS_SHA256
        ? ""
        : (configuredSha ?? "");
  if (dingtalkDwsSha256 && !/^[a-f0-9]{64}$/iu.test(dingtalkDwsSha256)) {
    throw new SidecarError(
      "invalid_setting",
      "dingtalkDwsSha256 must be a 64-char hex SHA-256.",
      400,
    );
  }

  return {
    modelProvider: parseModelProvider(raw.modelProvider),
    geminiModel: assertModelName(raw.geminiModel, DEFAULT_GEMINI_MODEL),
    geminiTimeoutMs: parseTimeoutMs(raw.geminiTimeoutMs, DEFAULT_GEMINI_TIMEOUT_MS),
    openaiBaseUrl: normalizeOpenAIBaseUrl(raw.openaiBaseUrl),
    openaiModel: assertOpenAIModelName(raw.openaiModel, DEFAULT_OPENAI_MODEL),
    webPublicUrl: parseWebPublicUrl(raw.webPublicUrl),
    jarvisVersion,
    jarvisReleaseApiUrl: parseJarvisUrl(
      raw.jarvisReleaseApiUrl,
      DEFAULT_JARVIS_RELEASE_API_URL,
      "jarvisReleaseApiUrl",
      false,
    ),
    jarvisDownloadBaseUrl: parseJarvisUrl(
      raw.jarvisDownloadBaseUrl,
      DEFAULT_JARVIS_DOWNLOAD_BASE_URL,
      "jarvisDownloadBaseUrl",
      true,
    ),
    jarvisExecutable: absolutePathOrNull(raw.jarvisExecutable, "jarvisExecutable"),
    dingtalkDwsVersion,
    dingtalkDwsDownloadUrl: parseDwsTemplate(
      raw.dingtalkDwsDownloadUrl,
      DEFAULT_DWS_DOWNLOAD_URL,
      "dingtalkDwsDownloadUrl",
    ),
    dingtalkDwsSha256,
    dingtalkDwsChecksumsUrl: parseDwsTemplate(
      raw.dingtalkDwsChecksumsUrl,
      DEFAULT_DWS_CHECKSUMS_URL,
      "dingtalkDwsChecksumsUrl",
    ),
    dingtalkDwsExecutable: absolutePathOrNull(raw.dingtalkDwsExecutable, "dingtalkDwsExecutable"),
    dingtalkHome: absolutePathOrNull(raw.dingtalkHome, "dingtalkHome"),
    dingtalkCodexHome: absolutePathOrNull(raw.dingtalkCodexHome, "dingtalkCodexHome"),
    gitlabBaseUrl: parseGitLabBaseUrl(raw.gitlabBaseUrl),
    gitlabSshHost: parseGitLabSshHost(raw.gitlabSshHost),
  };
}

export class WorkbenchSettingsStore {
  readonly #dir: string;
  readonly #file: string;
  #queue: Promise<void> = Promise.resolve();

  constructor(dataDir: string) {
    this.#dir = dataDir;
    this.#file = path.join(dataDir, "settings.json");
  }

  async read(): Promise<WorkbenchSettings> {
    const raw = await this.#readRaw();
    return parseWorkbenchSettings(raw);
  }

  async update(patch: Readonly<Record<string, unknown>>): Promise<WorkbenchSettings> {
    for (const key of Object.keys(patch)) {
      if (!ALLOWED_KEYS.has(key)) {
        throw new SidecarError("invalid_setting", `Unknown setting "${key}".`, 400);
      }
    }
    let updated!: WorkbenchSettings;
    const next = this.#queue.then(async () => {
      const current = await this.#readRaw();
      const merged: Record<string, unknown> = { ...current };
      for (const [key, value] of Object.entries(patch)) {
        if (value === null || value === "") delete merged[key];
        else merged[key] = value;
      }
      updated = parseWorkbenchSettings(merged);
      await this.#writeRaw(merged);
    });
    this.#queue = next.catch(() => undefined);
    await next;
    return updated;
  }

  async #readRaw(): Promise<Record<string, unknown>> {
    let info;
    try {
      info = await lstat(this.#file);
    } catch (error) {
      if (isMissing(error)) return {};
      throw new SidecarError("settings_read_failed", "Could not read workbench settings.", 500);
    }
    if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_SETTINGS_BYTES) {
      throw new SidecarError("settings_read_failed", "Workbench settings file is invalid.", 500);
    }
    try {
      const parsed: unknown = JSON.parse(await readFile(this.#file, "utf8"));
      return isRecord(parsed) ? { ...parsed } : {};
    } catch {
      throw new SidecarError("settings_read_failed", "Workbench settings JSON is malformed.", 500);
    }
  }

  async #writeRaw(raw: Record<string, unknown>): Promise<void> {
    await mkdir(this.#dir, { recursive: true, mode: 0o700 });
    await chmod(this.#dir, 0o700).catch(() => undefined);
    const temporary = path.join(this.#dir, `.settings.${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, `${JSON.stringify(raw, null, 2)}\n`, {
        mode: 0o600,
        flag: "wx",
      });
      const handle = await open(temporary, "r+");
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temporary, this.#file);
      await chmod(this.#file, 0o600);
    } finally {
      await rm(temporary, { force: true }).catch(() => undefined);
    }
  }
}

function isMissing(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}
