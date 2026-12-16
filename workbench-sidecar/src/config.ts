import os from "node:os";
import path from "node:path";

import { SidecarError } from "./errors.ts";

export interface SidecarConfig {
  readonly host: string;
  readonly port: number;
  readonly t3ServerOrigin: string;
  readonly t3StateDir: string;
  readonly t3DatabasePath: string;
  readonly workbenchDataDir: string;
  readonly homeDir: string;
  readonly magpieBaseUrl: string;
  readonly magpieWebKey: string | null;
  /**
   * Magpie's config folder. `library.json` is a sibling of the skill library
   * folder here, not a file inside it.
   */
  readonly magpieConfigDir: string;
  readonly magpieLibraryDir: string;
  /** Extra browser origins the sidecar accepts, on top of the T3 server origin. */
  readonly allowedOrigins: readonly string[];
  /**
   * Whether `X-Forwarded-Proto` may decide the browser-facing scheme. Only a
   * deployment behind an explicit TLS proxy should trust a client header here.
   */
  readonly trustedProxyProto: boolean;
  readonly githubToken: string | null;
  readonly geminiTestOrigin: string | null;
  readonly hindsightConfigPath?: string;
  readonly hindsightEnvPath?: string;
  readonly hindsightApiUrl?: string | null;
  readonly hindsightApiToken?: string | null;
  readonly siliconflowApiKey?: string | null;
  readonly siliconflowBaseUrl?: string | null;
  readonly siliconflowEmbeddingModel?: string | null;
  readonly siliconflowRerankModel?: string | null;
  readonly libraryDir?: string;
  readonly libraryKnowledgeBankId?: string;
  readonly slackOpenCliDaemonUrl?: string | null;
  readonly slackOpenCliSshHost?: string | null;
  readonly slackOpenCliBin?: string;
  readonly slackOpenCliTimeoutMs?: number;
  readonly fetchTimeoutMs: number;
}

function readOrigin(raw: string | undefined, fallback: string): string {
  const value = (raw ?? fallback).trim().replace(/\/+$/u, "");
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new SidecarError("invalid_config", "T3_SERVER_ORIGIN must be an absolute URL.", 500);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new SidecarError("invalid_config", "T3_SERVER_ORIGIN must use http or https.", 500);
  }
  return url.toString().replace(/\/+$/u, "");
}

function readPort(raw: string | undefined, fallback: number): number {
  const value = raw === undefined || raw.trim() === "" ? String(fallback) : raw.trim();
  if (!/^\d{1,5}$/u.test(value)) {
    throw new SidecarError("invalid_config", "PORT must be a TCP port number.", 500);
  }
  const port = Number(value);
  if (port < 1 || port > 65535) {
    throw new SidecarError("invalid_config", "PORT must be between 1 and 65535.", 500);
  }
  return port;
}

function readGeminiTestOrigin(env: NodeJS.ProcessEnv): string | null {
  if (env.WORKBENCH_TEST_ENDPOINTS !== "1") return null;
  const raw = env.WORKBENCH_GEMINI_TEST_ORIGIN?.trim();
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new SidecarError("invalid_config", "WORKBENCH_GEMINI_TEST_ORIGIN must be a URL.", 500);
  }
  const host = url.hostname.toLowerCase();
  if (
    url.protocol !== "http:" ||
    (host !== "127.0.0.1" && host !== "localhost" && host !== "[::1]")
  ) {
    throw new SidecarError(
      "invalid_config",
      "WORKBENCH_GEMINI_TEST_ORIGIN must be a loopback HTTP origin.",
      500,
    );
  }
  return url.origin;
}

function readLoopbackHttpUrl(raw: string | undefined, envName: string): string | null {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed || /^(?:off|none|false|0)$/iu.test(trimmed)) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new SidecarError("invalid_config", `${envName} must be a valid HTTP URL.`, 500);
  }
  const host = url.hostname.toLowerCase();
  if (
    url.protocol !== "http:" ||
    (host !== "127.0.0.1" && host !== "localhost" && host !== "[::1]")
  ) {
    throw new SidecarError("invalid_config", `${envName} must be a loopback HTTP URL.`, 500);
  }
  return url.origin;
}

export const DEFAULT_LIBRARY_KNOWLEDGE_BANK_ID = "workbench-library";

function readLibraryKnowledgeBankId(raw: string | undefined): string {
  const value = (raw ?? DEFAULT_LIBRARY_KNOWLEDGE_BANK_ID).trim();
  if (value.length === 0) return DEFAULT_LIBRARY_KNOWLEDGE_BANK_ID;
  if (value.startsWith("_") || value.length > 128 || /[\u0000-\u001f\u007f/\\\s]/u.test(value)) {
    throw new SidecarError(
      "invalid_config",
      "WORKBENCH_LIBRARY_KB_ID must not start with '_' or contain whitespace or path separators.",
      500,
    );
  }
  return value;
}

export function readConfig(env: NodeJS.ProcessEnv = process.env): SidecarConfig {
  const homeDir = (env.HOME?.trim() || os.homedir()).replace(/\/+$/u, "");
  const t3StateDir = (env.T3_STATE_DIR?.trim() || path.join(homeDir, ".t3", "userdata")).replace(
    /\/+$/u,
    "",
  );
  const workbenchDataDir = (
    env.WORKBENCH_DATA_DIR?.trim() || path.join(homeDir, ".config", "t3code-workbench")
  ).replace(/\/+$/u, "");
  const magpieConfigDir = (
    env.MAGPIE_CONFIG_DIR?.trim() || path.join(homeDir, ".config", "magpie")
  ).replace(/\/+$/u, "");
  const magpieLibraryDir = (
    env.MAGPIE_LIBRARY_DIR?.trim() || path.join(magpieConfigDir, "library")
  ).replace(/\/+$/u, "");
  const timeout = Number(env.SIDECAR_FETCH_TIMEOUT_MS ?? "15000");
  const allowedOrigins = (env.WORKBENCH_ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .map((entry) => readOrigin(entry, entry));
  const trustedProxyProto = /^(?:1|true)$/iu.test(env.WORKBENCH_TRUSTED_PROXY_PROTO?.trim() ?? "");

  const hindsightConfigPath = (
    env.HINDSIGHT_CONFIG?.trim() || path.join(homeDir, ".hindsight", "coding-agent.json")
  ).replace(/\/+$/u, "");
  const hindsightEnvPath = (
    env.HINDSIGHT_ENV_PATH?.trim() || path.join(homeDir, ".config", "hindsight", "hindsight.env")
  ).replace(/\/+$/u, "");
  const hindsightApiUrl = env.HINDSIGHT_API_URL?.trim()
    ? readOrigin(env.HINDSIGHT_API_URL, env.HINDSIGHT_API_URL)
    : null;
  const hindsightApiToken = env.HINDSIGHT_API_TOKEN?.trim() || null;
  const siliconflowApiKey = env.SILICONFLOW_API_KEY?.trim() || null;
  const siliconflowBaseUrl = env.SILICONFLOW_BASE_URL?.trim()
    ? readOrigin(env.SILICONFLOW_BASE_URL, env.SILICONFLOW_BASE_URL)
    : null;
  const siliconflowEmbeddingModel = env.SILICONFLOW_EMBEDDING_MODEL?.trim() || null;
  const siliconflowRerankModel = env.SILICONFLOW_RERANK_MODEL?.trim() || null;
  const libraryDir = (
    env.WORKBENCH_LIBRARY_DIR?.trim() || path.join(workbenchDataDir, "library")
  ).replace(/\/+$/u, "");
  const libraryKnowledgeBankId = readLibraryKnowledgeBankId(env.WORKBENCH_LIBRARY_KB_ID);
  const slackOpenCliDaemonUrl = readLoopbackHttpUrl(
    env.WORKBENCH_SLACK_OPENCLI_DAEMON_URL,
    "WORKBENCH_SLACK_OPENCLI_DAEMON_URL",
  );
  const rawSlackOpenCliHost = env.WORKBENCH_SLACK_OPENCLI_SSH_HOST?.trim() ?? "";
  const slackOpenCliSshHost =
    rawSlackOpenCliHost && !/^(?:off|none|false|0)$/iu.test(rawSlackOpenCliHost)
      ? rawSlackOpenCliHost
      : null;
  const slackOpenCliBin = env.WORKBENCH_SLACK_OPENCLI_BIN?.trim() || "~/.local/bin/opencli";
  const rawSlackOpenCliTimeout = Number(env.WORKBENCH_SLACK_OPENCLI_TIMEOUT_MS ?? "45000");
  const slackOpenCliTimeoutMs =
    Number.isFinite(rawSlackOpenCliTimeout) && rawSlackOpenCliTimeout >= 5_000
      ? rawSlackOpenCliTimeout
      : 45_000;

  return {
    host: env.HOST?.trim() || "127.0.0.1",
    port: readPort(env.PORT, 3880),
    t3ServerOrigin: readOrigin(env.T3_SERVER_ORIGIN, "http://127.0.0.1:5733"),
    t3StateDir,
    t3DatabasePath: path.join(t3StateDir, "statev2.sqlite"),
    workbenchDataDir,
    homeDir,
    magpieBaseUrl: readOrigin(env.MAGPIE_URL, "http://127.0.0.1:3430"),
    magpieWebKey: env.MAGPIE_WEB_KEY?.trim() || null,
    magpieConfigDir,
    magpieLibraryDir,
    allowedOrigins,
    trustedProxyProto,
    githubToken: env.GITHUB_TOKEN?.trim() || null,
    geminiTestOrigin: readGeminiTestOrigin(env),
    hindsightConfigPath,
    hindsightEnvPath,
    hindsightApiUrl,
    hindsightApiToken,
    siliconflowApiKey,
    siliconflowBaseUrl,
    siliconflowEmbeddingModel,
    siliconflowRerankModel,
    libraryDir,
    libraryKnowledgeBankId,
    slackOpenCliDaemonUrl,
    slackOpenCliSshHost,
    slackOpenCliBin,
    slackOpenCliTimeoutMs,
    fetchTimeoutMs: Number.isFinite(timeout) && timeout > 0 ? timeout : 15000,
  };
}
