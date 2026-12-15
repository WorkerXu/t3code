import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import { SidecarError } from "../errors.ts";
import type { Logger } from "../shared/logger.ts";
import { isRecord } from "../util.ts";
import type {
  McpMetadataSource,
  McpServerMetadata,
  McpToolDefinition,
  NativeMcpDriver,
  NativeMcpServerEntry,
  ToolsMetadataResponse,
} from "./types.ts";

const CACHE_FILENAME = "mcp-tool-defs-cache.json";
const NOTES_FILENAME = "mcp-notes.json";
const RESERVED_SERVER_NAMES: ReadonlySet<string> = new Set(["t3-code", "t3-code-direct"]);
const MAX_NATIVE_CONFIG_BYTES = 512 * 1024;
const NATIVE_SOURCE_LABELS: Readonly<Record<NativeMcpDriver, string>> = {
  antigravity: "Antigravity 原生",
  codex: "Codex 原生",
  claudeAgent: "Claude 原生",
};
const MAX_SCHEMA_FILE_BYTES = 128 * 1024;
const MAX_INSTRUCTIONS_BYTES = 32 * 1024;
const MAX_TOOLS_PER_SERVER = 128;
const MAX_TOOL_DESC_CHARS = 800;
const MAX_NOTE_CHARS = 200;
const HTTP_PROBE_TIMEOUT_MS = 10_000;
const STDIO_PROBE_TIMEOUT_MS = 12_000;
const FAILURE_COOLDOWN_MS = 10 * 60_000;
const MAX_CONCURRENT_AUTO_PROBES = 2;
const MAX_HTTP_RESPONSE_BYTES = 1024 * 1024;
const MAX_STDIO_BUFFER_BYTES = 2 * 1024 * 1024;
const MCP_PROTOCOL_VERSIONS = ["2025-03-26", "2024-11-05"] as const;

interface ParsedTransportStdio {
  readonly type: "stdio";
  readonly command: string;
  readonly args: readonly string[];
  readonly env: readonly {
    readonly name: string;
    readonly value: string;
    readonly redacted: boolean;
  }[];
  readonly hasRedactedSecrets: boolean;
}

interface ParsedTransportHttp {
  readonly type: "http";
  readonly url: string;
  readonly headers: readonly {
    readonly name: string;
    readonly value: string;
    readonly redacted: boolean;
  }[];
  readonly hasOAuth: boolean;
  readonly hasRedactedSecrets: boolean;
}

type ParsedTransport = ParsedTransportStdio | ParsedTransportHttp;

export interface ConfiguredMcpServer {
  readonly name: string;
  readonly transport: ParsedTransport;
  readonly configHash: string;
}

interface CachedProbedServerEntry {
  readonly configHash: string;
  readonly tools: readonly McpToolDefinition[];
  readonly instructions: string | null;
  readonly updatedAt: string;
}

interface ProbedCacheFileData {
  readonly version: 1;
  readonly servers: Readonly<Record<string, CachedProbedServerEntry>>;
}

interface NotesFileData {
  readonly version: 1;
  readonly notes: Readonly<Record<string, string>>;
}

interface ProbeFailureState {
  readonly failedAt: number;
  readonly message: string;
}

export type McpProbeRunner = (
  server: ConfiguredMcpServer,
  signal?: AbortSignal,
) => Promise<{
  readonly tools: readonly McpToolDefinition[];
  readonly instructions: string | null;
}>;

export interface McpSchemaServiceOptions {
  readonly homeDir?: string;
  readonly t3StateDir: string;
  readonly workbenchDataDir: string;
  readonly logger?: Logger;
  readonly fetchImpl?: typeof fetch;
  readonly probeRunner?: McpProbeRunner;
  readonly now?: () => number;
}

function hasControlChars(value: string): boolean {
  return /[\u0000-\u001f\u007f]/u.test(value);
}

function sanitizeSingleLine(raw: string, maxLen: number): string {
  return raw
    .replace(/[\u0000-\u001f\u007f]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, maxLen);
}

function sanitizeDescription(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, " ")
    .replace(/[ \t]+/gu, " ")
    .replace(/\n{3,}/gu, "\n\n")
    .trim()
    .slice(0, MAX_TOOL_DESC_CHARS);
}

function writePrivateJsonAtomic(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tempPath = `${filePath}.${randomBytes(6).toString("hex")}.tmp`;
  const payload = `${JSON.stringify(data, null, 2)}\n`;
  try {
    writeFileSync(tempPath, payload, { encoding: "utf8", mode: 0o600 });
    try {
      chmodSync(tempPath, 0o600);
    } catch {
      // Ignore chmod failures on filesystems that don't support POSIX modes.
    }
    renameSync(tempPath, filePath);
  } catch (error) {
    try {
      unlinkSync(tempPath);
    } catch {
      // Best-effort temp cleanup.
    }
    throw error;
  }
}

function parseVariableList(raw: unknown): {
  readonly items: readonly {
    readonly name: string;
    readonly value: string;
    readonly redacted: boolean;
  }[];
  readonly hasRedactedSecrets: boolean;
} {
  if (!Array.isArray(raw)) return { items: [], hasRedactedSecrets: false };
  const items: { readonly name: string; readonly value: string; readonly redacted: boolean }[] = [];
  let hasRedactedSecrets = false;
  for (const entry of raw) {
    if (!isRecord(entry) || typeof entry.name !== "string" || !entry.name.trim()) continue;
    const value = typeof entry.value === "string" ? entry.value : "";
    const redacted = entry.valueRedacted === true && value.length === 0;
    if (redacted) hasRedactedSecrets = true;
    items.push({ name: entry.name.trim(), value, redacted });
  }
  return { items, hasRedactedSecrets };
}

function parseTransport(raw: unknown): ParsedTransport | null {
  if (!isRecord(raw)) return null;
  if (raw.type === "stdio") {
    const command = typeof raw.command === "string" ? raw.command.trim() : "";
    if (!command) return null;
    const args = Array.isArray(raw.args)
      ? raw.args.filter((item): item is string => typeof item === "string")
      : [];
    const parsedEnv = parseVariableList(raw.env);
    return {
      type: "stdio",
      command,
      args,
      env: parsedEnv.items,
      hasRedactedSecrets: parsedEnv.hasRedactedSecrets,
    };
  }
  if (raw.type === "http") {
    const url = typeof raw.url === "string" ? raw.url.trim() : "";
    if (!url) return null;
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    } catch {
      return null;
    }
    const parsedHeaders = parseVariableList(raw.headers);
    return {
      type: "http",
      url,
      headers: parsedHeaders.items,
      hasOAuth: isRecord(raw.oauth),
      hasRedactedSecrets: parsedHeaders.hasRedactedSecrets,
    };
  }
  return null;
}

function hashTransport(name: string, transport: ParsedTransport): string {
  const material =
    transport.type === "stdio"
      ? {
          name,
          type: "stdio",
          command: transport.command,
          args: transport.args,
          envNames: transport.env.map((e) => `${e.name}:${e.redacted ? "R" : e.value.length}`),
        }
      : {
          name,
          type: "http",
          url: transport.url,
          headerNames: transport.headers.map(
            (h) => `${h.name}:${h.redacted ? "R" : h.value.length}`,
          ),
          hasOAuth: transport.hasOAuth,
        };
  return createHash("sha256").update(JSON.stringify(material)).digest("hex").slice(0, 24);
}

export function readConfiguredMcpServers(
  t3StateDir: string,
  projectId?: string | null,
): Map<string, ConfiguredMcpServer> {
  const settingsPath = path.join(t3StateDir, "settings.json");
  const result = new Map<string, ConfiguredMcpServer>();
  if (!existsSync(settingsPath)) return result;

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(settingsPath, "utf8"));
  } catch {
    return result;
  }
  if (!isRecord(parsed)) return result;

  const register = (name: string, rawTransport: unknown) => {
    const trimmed = name.trim();
    if (!trimmed || RESERVED_SERVER_NAMES.has(trimmed)) return;
    const transport = parseTransport(rawTransport);
    if (!transport) return;
    result.set(trimmed, {
      name: trimmed,
      transport,
      configHash: hashTransport(trimmed, transport),
    });
  };

  if (isRecord(parsed.mcpServers)) {
    for (const [name, entry] of Object.entries(parsed.mcpServers)) {
      if (isRecord(entry)) {
        register(name, entry.transport);
      }
    }
  }

  const trimmedProjectId = projectId?.trim();
  if (trimmedProjectId && isRecord(parsed.projectSettingsOverrides)) {
    const projectEntry = parsed.projectSettingsOverrides[trimmedProjectId];
    if (isRecord(projectEntry) && isRecord(projectEntry.mcpServers)) {
      for (const [name, entry] of Object.entries(projectEntry.mcpServers)) {
        if (isRecord(entry) && entry.transport !== undefined) {
          register(name, entry.transport);
        }
      }
    }
  }

  return result;
}

export interface ReadNativeProviderMcpServersOptions {
  readonly homeDir?: string;
  readonly t3StateDir: string;
  readonly driver: string | null | undefined;
  readonly cwd?: string | null;
  readonly managedServerNames?: ReadonlySet<string>;
}

interface DiscoveredNativeMcpResult {
  readonly entries: readonly NativeMcpServerEntry[];
  readonly servers: Map<string, ConfiguredMcpServer>;
}

export function normalizeNativeMcpDriver(raw: unknown): NativeMcpDriver | null {
  if (raw === "antigravity" || raw === "codex" || raw === "claudeAgent") return raw;
  return null;
}

function isValidMcpServerName(name: string): boolean {
  const trimmed = name.trim();
  if (!trimmed || trimmed.length > 128) return false;
  if (hasControlChars(trimmed)) return false;
  if (trimmed.includes("/") || trimmed.includes("\\") || trimmed.includes("..")) return false;
  if (RESERVED_SERVER_NAMES.has(trimmed)) return false;
  return true;
}

function sanitizeUrlSummary(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "HTTP MCP";
    const pathname = parsed.pathname === "/" ? "" : parsed.pathname;
    return `${parsed.protocol}//${parsed.host}${pathname}`;
  } catch {
    return "HTTP MCP";
  }
}

function redactUrlsInMessage(message: string): string {
  return message.replace(/https?:\/\/[^\s'"]+/giu, (match) => sanitizeUrlSummary(match));
}

function summarizeNativeTransport(transport: ParsedTransport): string {
  if (transport.type === "stdio") {
    return sanitizeSingleLine(transport.command, 160);
  }
  return sanitizeUrlSummary(transport.url);
}

function readBoundedFileUtf8(filePath: string, maxBytes = MAX_NATIVE_CONFIG_BYTES): string | null {
  try {
    const stat = statSync(filePath);
    if (!stat.isFile() || stat.size <= 0 || stat.size > maxBytes) return null;
    return readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

function readBoundedJsonRecord(filePath: string): Readonly<Record<string, unknown>> | null {
  const raw = readBoundedFileUtf8(filePath);
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function hasTemplateSecretPlaceholder(value: string): boolean {
  return /\$\{[^}]+\}/u.test(value);
}

function parseNativeVariableMapOrList(raw: unknown): {
  readonly items: readonly {
    readonly name: string;
    readonly value: string;
    readonly redacted: boolean;
  }[];
  readonly hasRedactedSecrets: boolean;
} {
  if (Array.isArray(raw)) {
    return parseVariableList(raw);
  }
  if (!isRecord(raw)) {
    return { items: [], hasRedactedSecrets: false };
  }
  const items: { readonly name: string; readonly value: string; readonly redacted: boolean }[] = [];
  let hasRedactedSecrets = false;
  for (const [rawKey, rawVal] of Object.entries(raw)) {
    const name = rawKey.trim();
    if (!name) continue;
    const value = typeof rawVal === "string" ? rawVal : "";
    const redacted = typeof rawVal !== "string" || hasTemplateSecretPlaceholder(value);
    if (redacted) hasRedactedSecrets = true;
    items.push({ name, value: redacted ? "" : value, redacted });
  }
  return { items, hasRedactedSecrets };
}

function parseNativeJsonTransport(
  entry: Readonly<Record<string, unknown>>,
): ParsedTransport | null {
  const typeHint = typeof entry.type === "string" ? entry.type.trim().toLowerCase() : "";
  const command = typeof entry.command === "string" ? entry.command.trim() : "";
  const rawUrl =
    typeof entry.serverUrl === "string" && entry.serverUrl.trim()
      ? entry.serverUrl.trim()
      : typeof entry.url === "string" && entry.url.trim()
        ? entry.url.trim()
        : "";

  const wantsHttp = typeHint === "http" || typeHint === "sse" || typeHint === "streamable-http";
  if (command && !wantsHttp) {
    const args = Array.isArray(entry.args)
      ? entry.args.filter((item): item is string => typeof item === "string")
      : [];
    const parsedEnv = parseNativeVariableMapOrList(entry.env);
    const hasEnvPlaceholderInArgs = args.some((arg) => hasTemplateSecretPlaceholder(arg));
    return {
      type: "stdio",
      command,
      args,
      env: parsedEnv.items,
      hasRedactedSecrets: parsedEnv.hasRedactedSecrets || hasEnvPlaceholderInArgs,
    };
  }

  if (rawUrl) {
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    } catch {
      return null;
    }
    const parsedHeaders = parseNativeVariableMapOrList(entry.headers);
    const hasOAuth =
      isRecord(entry.oauth) ||
      entry.oauth === true ||
      (typeof entry.authType === "string" && entry.authType.trim().toLowerCase() === "oauth");
    return {
      type: "http",
      url: rawUrl,
      headers: parsedHeaders.items,
      hasOAuth,
      hasRedactedSecrets: parsedHeaders.hasRedactedSecrets || hasTemplateSecretPlaceholder(rawUrl),
    };
  }

  return null;
}

function applyNativeJsonServers(
  target: Map<string, ConfiguredMcpServer>,
  rawMcpServers: unknown,
  disabledNames?: ReadonlySet<string>,
): void {
  if (!isRecord(rawMcpServers)) return;
  for (const [rawName, entry] of Object.entries(rawMcpServers)) {
    const name = rawName.trim();
    if (!isValidMcpServerName(name)) continue;
    if (disabledNames?.has(name)) {
      target.delete(name);
      continue;
    }
    if (!isRecord(entry)) continue;
    if (entry.disabled === true || entry.enabled === false) {
      target.delete(name);
      continue;
    }
    const transport = parseNativeJsonTransport(entry);
    if (!transport) continue;
    target.set(name, {
      name,
      transport,
      configHash: hashTransport(name, transport),
    });
  }
}

function stripTomlComment(line: string): string {
  let inDouble = false;
  let inSingle = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (inDouble) {
      if (ch === "\\") {
        i += 1;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === "#") {
      return line.slice(0, i);
    }
  }
  return line;
}

function decodeTomlBasicString(inner: string): string {
  let out = "";
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]!;
    if (ch !== "\\" || i + 1 >= inner.length) {
      out += ch;
      continue;
    }
    i += 1;
    const esc = inner[i]!;
    switch (esc) {
      case '"':
        out += '"';
        break;
      case "\\":
        out += "\\";
        break;
      case "n":
        out += "\n";
        break;
      case "r":
        out += "\r";
        break;
      case "t":
        out += "\t";
        break;
      case "b":
        out += "\b";
        break;
      case "f":
        out += "\f";
        break;
      case "u": {
        const hex = inner.slice(i + 1, i + 5);
        if (/^[0-9a-fA-F]{4}$/u.test(hex)) {
          out += String.fromCodePoint(Number.parseInt(hex, 16));
          i += 4;
        }
        break;
      }
      case "U": {
        const hex = inner.slice(i + 1, i + 9);
        if (/^[0-9a-fA-F]{8}$/u.test(hex)) {
          const cp = Number.parseInt(hex, 16);
          if (cp <= 0x10ffff) out += String.fromCodePoint(cp);
          i += 8;
        }
        break;
      }
      default:
        out += esc;
        break;
    }
  }
  return out;
}

function parseTomlString(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length < 2) return null;
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return decodeTomlBasicString(trimmed.slice(1, -1));
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1);
  }
  return null;
}

function parseTomlKeyPath(raw: string): string[] | null {
  const segments: string[] = [];
  let i = 0;
  const len = raw.length;
  while (i < len) {
    while (i < len && /\s/u.test(raw[i]!)) i += 1;
    if (i >= len) break;
    const ch = raw[i]!;
    if (ch === '"' || ch === "'") {
      const quote = ch;
      let end = i + 1;
      let closed = false;
      while (end < len) {
        const cur = raw[end]!;
        if (quote === '"' && cur === "\\") {
          end += 2;
          continue;
        }
        if (cur === quote) {
          closed = true;
          break;
        }
        end += 1;
      }
      if (!closed) return null;
      const parsed = parseTomlString(raw.slice(i, end + 1));
      if (parsed === null) return null;
      segments.push(parsed);
      i = end + 1;
    } else {
      const start = i;
      while (i < len && /[A-Za-z0-9_-]/u.test(raw[i]!)) i += 1;
      if (i === start) return null;
      segments.push(raw.slice(start, i));
    }
    while (i < len && /\s/u.test(raw[i]!)) i += 1;
    if (i < len) {
      if (raw[i] !== ".") return null;
      i += 1;
    }
  }
  return segments.length > 0 ? segments : null;
}

function findEqualsOutsideQuotes(line: string): number {
  let inDouble = false;
  let inSingle = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (inDouble) {
      if (ch === "\\") i += 1;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') inDouble = true;
    else if (ch === "'") inSingle = true;
    else if (ch === "=") return i;
  }
  return -1;
}

function bracketBalanceDelta(text: string): number {
  let inDouble = false;
  let inSingle = false;
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inDouble) {
      if (ch === "\\") i += 1;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') inDouble = true;
    else if (ch === "'") inSingle = true;
    else if (ch === "[" || ch === "{") depth += 1;
    else if (ch === "]" || ch === "}") depth -= 1;
  }
  return depth;
}

function splitTopLevelCommas(text: string): string[] {
  const parts: string[] = [];
  let inDouble = false;
  let inSingle = false;
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inDouble) {
      if (ch === "\\") i += 1;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') inDouble = true;
    else if (ch === "'") inSingle = true;
    else if (ch === "[" || ch === "{") depth += 1;
    else if (ch === "]" || ch === "}") depth = Math.max(0, depth - 1);
    else if (ch === "," && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

function parseTomlStringArray(raw: string): string[] | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return null;
  const inner = trimmed.slice(1, -1).trim();
  if (!inner) return [];
  const items: string[] = [];
  for (const part of splitTopLevelCommas(inner)) {
    const item = part.trim();
    if (!item) continue;
    const str = parseTomlString(item);
    if (str !== null) items.push(str);
  }
  return items;
}

function parseTomlInlineStringMap(raw: string): Record<string, string> | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return null;
  const inner = trimmed.slice(1, -1).trim();
  const out: Record<string, string> = {};
  if (!inner) return out;
  for (const part of splitTopLevelCommas(inner)) {
    const entry = part.trim();
    if (!entry) continue;
    const eq = findEqualsOutsideQuotes(entry);
    if (eq <= 0) continue;
    const keyPath = parseTomlKeyPath(entry.slice(0, eq).trim());
    const val = parseTomlString(entry.slice(eq + 1).trim());
    if (keyPath && keyPath.length === 1 && val !== null) {
      out[keyPath[0]!] = val;
    }
  }
  return out;
}

interface CodexTomlServerDraft {
  command?: string;
  args: string[];
  url?: string;
  enabled?: boolean;
  disabled?: boolean;
  hasOAuth: boolean;
  hasRedactedSecrets: boolean;
  env: Record<string, string>;
  headers: Record<string, string>;
}

function parseCodexConfigTomlServers(tomlText: string): Map<string, ConfiguredMcpServer> {
  const drafts = new Map<string, CodexTomlServerDraft>();
  const ensureDraft = (name: string): CodexTomlServerDraft => {
    let draft = drafts.get(name);
    if (!draft) {
      draft = {
        args: [],
        hasOAuth: false,
        hasRedactedSecrets: false,
        env: {},
        headers: {},
      };
      drafts.set(name, draft);
    }
    return draft;
  };

  const lines = tomlText.replace(/\r\n?/gu, "\n").split("\n");
  let current: { readonly serverName: string; readonly subTable: string | null } | null = null;

  for (let i = 0; i < lines.length; i += 1) {
    const cleaned = stripTomlComment(lines[i]!).trim();
    if (!cleaned) continue;

    if (cleaned.startsWith("[")) {
      if (cleaned.startsWith("[[") || !cleaned.endsWith("]")) {
        current = null;
        continue;
      }
      const headerInner = cleaned.slice(1, -1).trim();
      const segments = parseTomlKeyPath(headerInner);
      if (segments && segments[0] === "mcp_servers" && segments.length >= 2) {
        const serverName = segments[1]!.trim();
        if (isValidMcpServerName(serverName)) {
          const subTable = segments.length === 2 ? null : segments.slice(2).join(".");
          current = { serverName, subTable };
          const draft = ensureDraft(serverName);
          if (subTable === "env_http_headers") {
            draft.hasRedactedSecrets = true;
          } else if (subTable === "oauth") {
            draft.hasOAuth = true;
          }
          continue;
        }
      }
      current = null;
      continue;
    }

    if (!current) continue;
    const eq = findEqualsOutsideQuotes(cleaned);
    if (eq <= 0) continue;
    const keyPath = parseTomlKeyPath(cleaned.slice(0, eq).trim());
    if (!keyPath || keyPath.length === 0) continue;

    let rawValue = cleaned.slice(eq + 1).trim();
    let balance = bracketBalanceDelta(rawValue);
    while (balance > 0 && i + 1 < lines.length) {
      i += 1;
      const nextPart = stripTomlComment(lines[i]!).trim();
      if (!nextPart) continue;
      rawValue = `${rawValue} ${nextPart}`;
      balance = bracketBalanceDelta(rawValue);
    }

    const draft = ensureDraft(current.serverName);
    const fullKey = current.subTable
      ? `${current.subTable}.${keyPath.join(".")}`
      : keyPath.join(".");

    if (current.subTable === "env" && keyPath.length === 1) {
      const val = parseTomlString(rawValue);
      if (val !== null) draft.env[keyPath[0]!] = val;
      continue;
    }
    if (
      (current.subTable === "http_headers" || current.subTable === "headers") &&
      keyPath.length === 1
    ) {
      const val = parseTomlString(rawValue);
      if (val !== null) draft.headers[keyPath[0]!] = val;
      continue;
    }
    if (current.subTable === "env_http_headers") {
      draft.hasRedactedSecrets = true;
      continue;
    }

    if (fullKey === "command") {
      const val = parseTomlString(rawValue);
      if (val !== null) draft.command = val.trim();
    } else if (fullKey === "args") {
      const arr = parseTomlStringArray(rawValue);
      if (arr !== null) draft.args = arr;
    } else if (fullKey === "url" || fullKey === "server_url" || fullKey === "serverUrl") {
      const val = parseTomlString(rawValue);
      if (val !== null) draft.url = val.trim();
    } else if (fullKey === "enabled") {
      if (rawValue === "true") draft.enabled = true;
      else if (rawValue === "false") draft.enabled = false;
    } else if (fullKey === "disabled") {
      if (rawValue === "true") draft.disabled = true;
      else if (rawValue === "false") draft.disabled = false;
    } else if (fullKey === "bearer_token_env_var") {
      const val = parseTomlString(rawValue);
      if (val && val.trim().length > 0) draft.hasRedactedSecrets = true;
    } else if (fullKey === "env_vars" || fullKey === "env_http_headers") {
      draft.hasRedactedSecrets = true;
    } else if (fullKey === "env") {
      const map = parseTomlInlineStringMap(rawValue);
      if (map) Object.assign(draft.env, map);
    } else if (fullKey.startsWith("env.") && keyPath.length === 2) {
      const val = parseTomlString(rawValue);
      if (val !== null) draft.env[keyPath[1]!] = val;
    } else if (fullKey === "http_headers" || fullKey === "headers") {
      const map = parseTomlInlineStringMap(rawValue);
      if (map) Object.assign(draft.headers, map);
    } else if (
      (fullKey.startsWith("http_headers.") || fullKey.startsWith("headers.")) &&
      keyPath.length === 2
    ) {
      const val = parseTomlString(rawValue);
      if (val !== null) draft.headers[keyPath[1]!] = val;
    } else if (fullKey === "oauth" || fullKey.startsWith("oauth.")) {
      draft.hasOAuth = true;
    }
  }

  const out = new Map<string, ConfiguredMcpServer>();
  for (const [name, draft] of drafts.entries()) {
    if (!isValidMcpServerName(name)) continue;
    if (draft.enabled === false || draft.disabled === true) continue;

    let transport: ParsedTransport | null = null;
    if (draft.command) {
      const parsedEnv = parseNativeVariableMapOrList(draft.env);
      transport = {
        type: "stdio",
        command: draft.command,
        args: draft.args,
        env: parsedEnv.items,
        hasRedactedSecrets: draft.hasRedactedSecrets || parsedEnv.hasRedactedSecrets,
      };
    } else if (draft.url) {
      try {
        const parsedUrl = new URL(draft.url);
        if (parsedUrl.protocol === "http:" || parsedUrl.protocol === "https:") {
          const parsedHeaders = parseNativeVariableMapOrList(draft.headers);
          transport = {
            type: "http",
            url: draft.url,
            headers: parsedHeaders.items,
            hasOAuth: draft.hasOAuth,
            hasRedactedSecrets:
              draft.hasRedactedSecrets ||
              parsedHeaders.hasRedactedSecrets ||
              hasTemplateSecretPlaceholder(draft.url),
          };
        }
      } catch {
        transport = null;
      }
    }

    if (!transport) continue;
    out.set(name, {
      name,
      transport,
      configHash: hashTransport(name, transport),
    });
  }
  return out;
}

function discoverAntigravityNativeServers(
  homeDir: string,
  t3StateDir: string,
): Map<string, ConfiguredMcpServer> {
  const servers = new Map<string, ConfiguredMcpServer>();

  // Fallback ~/.gemini/config/mcp_config.json (lower precedence than T3 Antigravity profiles).
  const geminiConfig = readBoundedJsonRecord(
    path.join(homeDir, ".gemini", "config", "mcp_config.json"),
  );
  if (geminiConfig) {
    applyNativeJsonServers(servers, geminiConfig.mcpServers);
  }

  // Profile configs under ${t3StateDir}/providers/antigravity/*/config/mcp_config.json.
  const agyRoot = path.join(t3StateDir, "providers", "antigravity");
  let profileDirs: string[] = [];
  try {
    profileDirs = readdirSync(agyRoot).sort((left, right) => left.localeCompare(right));
  } catch {
    profileDirs = [];
  }

  const profileConfigs: Array<{ readonly filePath: string; readonly mtimeMs: number }> = [];
  for (const profile of profileDirs) {
    if (!profile || profile.startsWith(".")) continue;
    const profileDir = path.join(agyRoot, profile);
    try {
      const pStat = lstatSync(profileDir);
      if (!pStat.isDirectory() || pStat.isSymbolicLink()) continue;
      const cfgPath = path.join(profileDir, "config", "mcp_config.json");
      const fStat = statSync(cfgPath);
      if (!fStat.isFile() || fStat.size <= 0 || fStat.size > MAX_NATIVE_CONFIG_BYTES) continue;
      profileConfigs.push({ filePath: cfgPath, mtimeMs: fStat.mtimeMs });
    } catch {
      continue;
    }
  }
  profileConfigs.sort((a, b) => a.mtimeMs - b.mtimeMs || a.filePath.localeCompare(b.filePath));
  for (const item of profileConfigs) {
    const parsed = readBoundedJsonRecord(item.filePath);
    if (parsed) {
      applyNativeJsonServers(servers, parsed.mcpServers);
    }
  }

  return servers;
}

function discoverCodexNativeServers(homeDir: string): Map<string, ConfiguredMcpServer> {
  const raw = readBoundedFileUtf8(path.join(homeDir, ".codex", "config.toml"));
  if (raw === null) return new Map();
  return parseCodexConfigTomlServers(raw);
}

function findClaudeProjectEntry(
  projects: Readonly<Record<string, unknown>>,
  cwd: string,
): Readonly<Record<string, unknown>> | null {
  const normalizedCwd = path.resolve(cwd);
  const candidates = [
    cwd,
    normalizedCwd,
    cwd.replace(/\/+$/u, ""),
    normalizedCwd.replace(/\/+$/u, ""),
  ];
  for (const key of candidates) {
    if (!key) continue;
    const value = projects[key];
    if (isRecord(value)) return value;
  }
  return null;
}

function discoverClaudeNativeServers(
  homeDir: string,
  cwd: string | null | undefined,
): Map<string, ConfiguredMcpServer> {
  const servers = new Map<string, ConfiguredMcpServer>();
  const trimmedCwd = cwd?.trim() ?? "";
  const validCwd =
    trimmedCwd.length > 0 && !hasControlChars(trimmedCwd) && path.isAbsolute(trimmedCwd)
      ? trimmedCwd
      : null;

  let disabledMcpjsonServers: ReadonlySet<string> | undefined;
  const claudeJson = readBoundedJsonRecord(path.join(homeDir, ".claude.json"));
  if (claudeJson) {
    applyNativeJsonServers(servers, claudeJson.mcpServers);
    if (validCwd && isRecord(claudeJson.projects)) {
      const projectEntry = findClaudeProjectEntry(claudeJson.projects, validCwd);
      if (projectEntry) {
        applyNativeJsonServers(servers, projectEntry.mcpServers);
        if (Array.isArray(projectEntry.disabledMcpjsonServers)) {
          disabledMcpjsonServers = new Set(
            projectEntry.disabledMcpjsonServers.filter(
              (item): item is string => typeof item === "string" && item.trim().length > 0,
            ),
          );
        }
      }
    }
  }

  if (validCwd) {
    const projectMcpJson = readBoundedJsonRecord(path.join(validCwd, ".mcp.json"));
    if (projectMcpJson) {
      applyNativeJsonServers(servers, projectMcpJson.mcpServers, disabledMcpjsonServers);
    }
  }

  return servers;
}

function discoverNativeProviderMcpServers(
  options: ReadNativeProviderMcpServersOptions,
): DiscoveredNativeMcpResult {
  const driver = normalizeNativeMcpDriver(options.driver);
  if (!driver) {
    return { entries: [], servers: new Map() };
  }
  const homeDir = options.homeDir ?? os.homedir();
  const managedSet =
    options.managedServerNames ?? new Set(readConfiguredMcpServers(options.t3StateDir).keys());

  const servers =
    driver === "antigravity"
      ? discoverAntigravityNativeServers(homeDir, options.t3StateDir)
      : driver === "codex"
        ? discoverCodexNativeServers(homeDir)
        : discoverClaudeNativeServers(homeDir, options.cwd);

  const sourceLabel = NATIVE_SOURCE_LABELS[driver];
  const entries: NativeMcpServerEntry[] = [...servers.values()]
    .map((server): NativeMcpServerEntry => ({
      name: server.name,
      transportType: server.transport.type,
      summary: summarizeNativeTransport(server.transport),
      sourceLabel,
      managedByT3: managedSet.has(server.name),
    }))
    .sort((left, right) => left.name.localeCompare(right.name));

  return { entries, servers };
}

/**
 * Read-only discovery of MCP servers configured natively by the active provider
 * (Antigravity, Codex, or Claude). Never returns env/headers secrets or raw query credentials.
 */
export function readNativeProviderMcpServers(
  options: ReadNativeProviderMcpServersOptions,
): readonly NativeMcpServerEntry[] {
  return discoverNativeProviderMcpServers(options).entries;
}

interface PassiveSchemaEntry {
  readonly tools: readonly McpToolDefinition[];
  readonly instructions: string | null;
  readonly updatedAt: string | null;
  readonly newestMtimeMs: number;
}

export function readAntigravityMcpSchemas(
  t3StateDir: string,
  allowedNames: ReadonlySet<string>,
): Map<string, PassiveSchemaEntry> {
  const out = new Map<string, PassiveSchemaEntry>();
  if (allowedNames.size === 0) return out;
  const agyRoot = path.join(t3StateDir, "providers", "antigravity");
  if (!existsSync(agyRoot)) return out;

  let profileDirs: string[];
  try {
    profileDirs = readdirSync(agyRoot);
  } catch {
    return out;
  }

  for (const profile of profileDirs) {
    const mcpDir = path.join(agyRoot, profile, "antigravity-acp", "mcp");
    if (!existsSync(mcpDir)) continue;
    for (const serverName of allowedNames) {
      if (RESERVED_SERVER_NAMES.has(serverName)) continue;
      if (serverName.includes("/") || serverName.includes("\\") || serverName.includes("..")) {
        continue;
      }
      const serverDir = path.join(mcpDir, serverName);
      let dirStat;
      try {
        dirStat = lstatSync(serverDir);
      } catch {
        continue;
      }
      if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) continue;

      let entries: string[];
      try {
        entries = readdirSync(serverDir);
      } catch {
        continue;
      }

      const tools: McpToolDefinition[] = [];
      let instructions: string | null = null;
      let newestMtimeMs = 0;

      for (const filename of entries.sort()) {
        const filePath = path.join(serverDir, filename);
        let stat;
        try {
          stat = lstatSync(filePath);
        } catch {
          continue;
        }
        if (!stat.isFile() || stat.isSymbolicLink()) continue;
        if (stat.mtimeMs > newestMtimeMs) newestMtimeMs = stat.mtimeMs;

        if (filename === "instructions.md") {
          if (stat.size > 0 && stat.size <= MAX_INSTRUCTIONS_BYTES) {
            try {
              const text = readFileSync(filePath, "utf8").trim();
              if (text) instructions = text.slice(0, 1200);
            } catch {
              // Ignore unreadable instructions.
            }
          }
          continue;
        }

        if (!filename.endsWith(".json")) continue;
        if (stat.size <= 0 || stat.size > MAX_SCHEMA_FILE_BYTES) continue;
        if (tools.length >= MAX_TOOLS_PER_SERVER) continue;

        try {
          const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
          if (!isRecord(parsed)) continue;
          const name = typeof parsed.name === "string" ? parsed.name.trim() : "";
          if (!name) continue;
          tools.push({
            name: name.slice(0, 160),
            description: sanitizeDescription(parsed.description),
          });
        } catch {
          // Ignore malformed schema JSON files.
        }
      }

      if (tools.length === 0 && !instructions) continue;
      const existing = out.get(serverName);
      if (!existing || newestMtimeMs > existing.newestMtimeMs) {
        out.set(serverName, {
          tools,
          instructions,
          updatedAt: newestMtimeMs > 0 ? new Date(newestMtimeMs).toISOString() : null,
          newestMtimeMs,
        });
      }
    }
  }

  return out;
}

function parseToolsFromRpcResult(result: unknown): {
  readonly tools: McpToolDefinition[];
  readonly nextCursor: string | null;
} {
  if (!isRecord(result) || !Array.isArray(result.tools)) {
    return { tools: [], nextCursor: null };
  }
  const tools: McpToolDefinition[] = [];
  for (const item of result.tools) {
    if (!isRecord(item) || typeof item.name !== "string" || !item.name.trim()) continue;
    tools.push({
      name: item.name.trim().slice(0, 160),
      description: sanitizeDescription(item.description),
    });
    if (tools.length >= MAX_TOOLS_PER_SERVER) break;
  }
  const nextCursor =
    typeof result.nextCursor === "string" && result.nextCursor.trim().length > 0
      ? result.nextCursor.trim()
      : null;
  return { tools, nextCursor };
}

function parseJsonRpcPayload(contentType: string, rawText: string, expectedId: number): unknown {
  const trimmed = rawText.trim();
  if (!trimmed) return null;
  if (
    contentType.includes("text/event-stream") ||
    trimmed.startsWith("event:") ||
    trimmed.startsWith("data:")
  ) {
    let fallback: unknown = null;
    for (const line of trimmed.split(/\r?\n/u)) {
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === "[DONE]") continue;
      try {
        const parsed: unknown = JSON.parse(payload);
        if (isRecord(parsed) && parsed.id === expectedId) return parsed;
        if (fallback === null) fallback = parsed;
      } catch {
        // Ignore non-JSON SSE chunks.
      }
    }
    return fallback;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      return parsed.find((item) => isRecord(item) && item.id === expectedId) ?? parsed[0] ?? null;
    }
    return parsed;
  } catch {
    return null;
  }
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error("MCP response exceeded maximum size.");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function probeHttpMcp(
  server: ConfiguredMcpServer & { readonly transport: ParsedTransportHttp },
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<{ readonly tools: readonly McpToolDefinition[]; readonly instructions: string | null }> {
  const deadline = AbortSignal.timeout(HTTP_PROBE_TIMEOUT_MS);
  const combinedSignal = signal ? AbortSignal.any([deadline, signal]) : deadline;

  const baseHeaders: Record<string, string> = {
    accept: "application/json, text/event-stream",
    "content-type": "application/json",
  };
  for (const h of server.transport.headers) {
    if (h.redacted || !h.value) continue;
    baseHeaders[h.name] = h.value;
  }

  let sessionId: string | null = null;
  let instructions: string | null = null;

  const postRpc = async (payload: Record<string, unknown>, id: number | null) => {
    const headers: Record<string, string> = {
      ...baseHeaders,
      ...(sessionId ? { "mcp-session-id": sessionId } : {}),
    };
    const response = await fetchImpl(server.transport.url, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      redirect: "manual",
      signal: combinedSignal,
    });
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`HTTP redirect refused (${String(response.status)})`);
    }
    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error("需要登录或鉴权，暂无法直接探测");
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`HTTP ${String(response.status)}`);
    }
    const nextSession = response.headers.get("mcp-session-id");
    if (nextSession && nextSession.trim()) sessionId = nextSession.trim();
    if (id === null) {
      await response.body?.cancel().catch(() => undefined);
      return null;
    }
    const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
    const text = await readBoundedText(response, MAX_HTTP_RESPONSE_BYTES);
    const parsed = parseJsonRpcPayload(contentType, text, id);
    if (!isRecord(parsed)) throw new Error("无效的 MCP 响应");
    if (isRecord(parsed.error)) {
      const msg = typeof parsed.error.message === "string" ? parsed.error.message : "MCP error";
      throw new Error(msg.slice(0, 120));
    }
    return parsed.result;
  };

  let initialized = false;
  let lastInitError: Error | null = null;
  for (const protocolVersion of MCP_PROTOCOL_VERSIONS) {
    try {
      const initResult = await postRpc(
        {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion,
            capabilities: {},
            clientInfo: { name: "t3-workbench-probe", version: "1.0.0" },
          },
        },
        1,
      );
      if (isRecord(initResult) && typeof initResult.instructions === "string") {
        const trimmed = initResult.instructions.trim();
        if (trimmed) instructions = trimmed.slice(0, 1200);
      }
      initialized = true;
      break;
    } catch (error) {
      lastInitError = error instanceof Error ? error : new Error(String(error));
    }
  }
  if (!initialized) {
    throw lastInitError ?? new Error("MCP 初始化失败");
  }

  await postRpc({ jsonrpc: "2.0", method: "notifications/initialized" }, null).catch(
    () => undefined,
  );

  const allTools: McpToolDefinition[] = [];
  const seenNames = new Set<string>();
  let cursor: string | null = null;
  for (let page = 0; page < 4; page += 1) {
    const reqId = 2 + page;
    const res = await postRpc(
      {
        jsonrpc: "2.0",
        id: reqId,
        method: "tools/list",
        params: cursor ? { cursor } : {},
      },
      reqId,
    );
    const parsed = parseToolsFromRpcResult(res);
    for (const tool of parsed.tools) {
      if (seenNames.has(tool.name)) continue;
      seenNames.add(tool.name);
      allTools.push(tool);
      if (allTools.length >= MAX_TOOLS_PER_SERVER) break;
    }
    if (!parsed.nextCursor || allTools.length >= MAX_TOOLS_PER_SERVER) break;
    cursor = parsed.nextCursor;
  }

  return { tools: allTools, instructions };
}

function killProcessGroup(pid: number | undefined): void {
  if (!pid || pid <= 0) return;
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      return;
    }
  }
  const timer = setTimeout(() => {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Already exited.
      }
    }
  }, 400);
  timer.unref();
}

async function probeStdioMcp(
  server: ConfiguredMcpServer & { readonly transport: ParsedTransportStdio },
  signal?: AbortSignal,
): Promise<{ readonly tools: readonly McpToolDefinition[]; readonly instructions: string | null }> {
  if (signal?.aborted) {
    throw new Error("探测已取消");
  }

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    CI: "1",
    NPM_CONFIG_YES: "true",
  };
  for (const variable of server.transport.env) {
    if (variable.redacted) continue;
    env[variable.name] = variable.value;
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let buffer = "";
    let instructions: string | null = null;
    const allTools: McpToolDefinition[] = [];
    const seenNames = new Set<string>();
    let stage: "init" | "list" = "init";
    let listReqId = 2;
    let pageCount = 0;

    const child = spawn(server.transport.command, [...server.transport.args], {
      detached: true,
      stdio: ["pipe", "pipe", "ignore"],
      env,
      windowsHide: true,
    });

    const cleanup = () => {
      clearTimeout(timeoutTimer);
      signal?.removeEventListener("abort", onAbort);
      try {
        child.stdin?.end();
      } catch {
        // Ignore stdin close error.
      }
      killProcessGroup(child.pid);
    };

    const finishOk = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ tools: allTools, instructions });
    };

    const finishErr = (message: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(message));
    };

    const onAbort = () => finishErr("探测已取消");
    signal?.addEventListener("abort", onAbort, { once: true });

    const timeoutTimer = setTimeout(() => {
      finishErr("stdio 探测超时");
    }, STDIO_PROBE_TIMEOUT_MS);
    timeoutTimer.unref();

    const sendLine = (msg: Record<string, unknown>) => {
      if (settled || !child.stdin || child.stdin.destroyed) return;
      try {
        child.stdin.write(`${JSON.stringify(msg)}\n`);
      } catch {
        finishErr("写入 stdio 失败");
      }
    };

    child.on("error", (err) => {
      finishErr(err.message || "启动进程失败");
    });

    child.on("exit", (code) => {
      if (!settled) {
        finishErr(`进程提前退出（code ${String(code ?? "null")}）`);
      }
    });

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      if (settled) return;
      buffer += chunk;
      if (Buffer.byteLength(buffer, "utf8") > MAX_STDIO_BUFFER_BYTES) {
        finishErr("stdio 响应过大");
        return;
      }

      let newlineIdx = buffer.indexOf("\n");
      while (newlineIdx !== -1) {
        const line = buffer.slice(0, newlineIdx).trim();
        buffer = buffer.slice(newlineIdx + 1);
        newlineIdx = buffer.indexOf("\n");
        if (!line || !line.startsWith("{")) continue;

        let msg: unknown;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (!isRecord(msg)) continue;

        if (stage === "init" && msg.id === 1) {
          if (isRecord(msg.error)) {
            const errMsg = typeof msg.error.message === "string" ? msg.error.message : "初始化失败";
            finishErr(errMsg.slice(0, 120));
            return;
          }
          if (isRecord(msg.result) && typeof msg.result.instructions === "string") {
            const trimmed = msg.result.instructions.trim();
            if (trimmed) instructions = trimmed.slice(0, 1200);
          }
          stage = "list";
          sendLine({ jsonrpc: "2.0", method: "notifications/initialized" });
          sendLine({ jsonrpc: "2.0", id: listReqId, method: "tools/list", params: {} });
          continue;
        }

        if (stage === "list" && msg.id === listReqId) {
          if (isRecord(msg.error)) {
            const errMsg =
              typeof msg.error.message === "string" ? msg.error.message : "tools/list 失败";
            finishErr(errMsg.slice(0, 120));
            return;
          }
          const parsed = parseToolsFromRpcResult(msg.result);
          for (const tool of parsed.tools) {
            if (seenNames.has(tool.name)) continue;
            seenNames.add(tool.name);
            allTools.push(tool);
            if (allTools.length >= MAX_TOOLS_PER_SERVER) break;
          }
          pageCount += 1;
          if (parsed.nextCursor && pageCount < 4 && allTools.length < MAX_TOOLS_PER_SERVER) {
            listReqId += 1;
            sendLine({
              jsonrpc: "2.0",
              id: listReqId,
              method: "tools/list",
              params: { cursor: parsed.nextCursor },
            });
          } else {
            finishOk();
            return;
          }
        }
      }
    });

    sendLine({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: MCP_PROTOCOL_VERSIONS[0],
        capabilities: {},
        clientInfo: { name: "t3-workbench-probe", version: "1.0.0" },
      },
    });
  });
}

export class McpSchemaService {
  readonly #homeDir: string;
  readonly #t3StateDir: string;
  readonly #cachePath: string;
  readonly #notesPath: string;
  readonly #logger: Logger | undefined;
  readonly #fetchImpl: typeof fetch;
  readonly #probeRunner: McpProbeRunner;
  readonly #now: () => number;

  #probedCache: Record<string, CachedProbedServerEntry> = {};
  #notes: Record<string, string> = {};
  #loaded = false;
  readonly #inFlight = new Map<string, Promise<void>>();
  readonly #failures = new Map<string, ProbeFailureState>();
  #activeAutoProbes = 0;

  constructor(options: McpSchemaServiceOptions) {
    this.#homeDir = options.homeDir ?? os.homedir();
    this.#t3StateDir = options.t3StateDir;
    this.#cachePath = path.join(options.workbenchDataDir, CACHE_FILENAME);
    this.#notesPath = path.join(options.workbenchDataDir, NOTES_FILENAME);
    this.#logger = options.logger;
    this.#fetchImpl = options.fetchImpl ?? fetch;
    this.#now = options.now ?? Date.now;
    this.#probeRunner =
      options.probeRunner ??
      ((server, signal) => {
        if (server.transport.type === "http") {
          return probeHttpMcp(
            server as ConfiguredMcpServer & { readonly transport: ParsedTransportHttp },
            this.#fetchImpl,
            signal,
          );
        }
        return probeStdioMcp(
          server as ConfiguredMcpServer & { readonly transport: ParsedTransportStdio },
          signal,
        );
      });
  }

  #ensureLoaded(): void {
    if (this.#loaded) return;
    this.#loaded = true;
    this.#probedCache = this.#readProbedCache();
    this.#notes = this.#readNotes();
  }

  #readProbedCache(): Record<string, CachedProbedServerEntry> {
    if (!existsSync(this.#cachePath)) return {};
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.#cachePath, "utf8"));
      if (!isRecord(parsed) || parsed.version !== 1 || !isRecord(parsed.servers)) return {};
      const out: Record<string, CachedProbedServerEntry> = {};
      for (const [name, entry] of Object.entries(parsed.servers)) {
        if (
          !isRecord(entry) ||
          typeof entry.configHash !== "string" ||
          !Array.isArray(entry.tools)
        ) {
          continue;
        }
        const tools: McpToolDefinition[] = [];
        for (const t of entry.tools) {
          if (!isRecord(t) || typeof t.name !== "string" || !t.name.trim()) continue;
          tools.push({
            name: t.name.trim().slice(0, 160),
            description: sanitizeDescription(t.description),
          });
          if (tools.length >= MAX_TOOLS_PER_SERVER) break;
        }
        out[name] = {
          configHash: entry.configHash,
          tools,
          instructions:
            typeof entry.instructions === "string" && entry.instructions.trim()
              ? entry.instructions.trim().slice(0, 1200)
              : null,
          updatedAt:
            typeof entry.updatedAt === "string"
              ? entry.updatedAt
              : new Date(this.#now()).toISOString(),
        };
      }
      return out;
    } catch {
      return {};
    }
  }

  #readNotes(): Record<string, string> {
    if (!existsSync(this.#notesPath)) return {};
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.#notesPath, "utf8"));
      if (!isRecord(parsed) || parsed.version !== 1 || !isRecord(parsed.notes)) return {};
      const out: Record<string, string> = {};
      for (const [name, val] of Object.entries(parsed.notes)) {
        if (typeof val !== "string") continue;
        const cleaned = sanitizeSingleLine(val, MAX_NOTE_CHARS);
        if (cleaned) out[name] = cleaned;
      }
      return out;
    } catch {
      return {};
    }
  }

  #saveProbedCache(): void {
    const payload: ProbedCacheFileData = {
      version: 1,
      servers: this.#probedCache,
    };
    writePrivateJsonAtomic(this.#cachePath, payload);
  }

  #saveNotes(): void {
    const payload: NotesFileData = {
      version: 1,
      notes: this.#notes,
    };
    writePrivateJsonAtomic(this.#notesPath, payload);
  }

  setNote(serverName: string, rawNote: string): { readonly name: string; readonly note: string } {
    this.#ensureLoaded();
    const name = serverName.trim();
    if (!name || name.length > 128 || hasControlChars(name) || RESERVED_SERVER_NAMES.has(name)) {
      throw new SidecarError("invalid_request", '"name" is invalid.', 400);
    }
    const note = sanitizeSingleLine(rawNote, MAX_NOTE_CHARS);
    if (note) {
      this.#notes[name] = note;
    } else {
      delete this.#notes[name];
    }
    this.#saveNotes();
    return { name, note };
  }

  getNote(serverName: string): string {
    this.#ensureLoaded();
    return this.#notes[serverName] ?? "";
  }

  #canAutoProbe(server: ConfiguredMcpServer, force: boolean): { ok: boolean; reason?: string } {
    if (server.transport.type === "http" && server.transport.hasOAuth) {
      return { ok: false, reason: "需要 OAuth 登录，无法自动探测" };
    }
    if (server.transport.hasRedactedSecrets) {
      return { ok: false, reason: "包含脱敏密钥，Sidecar 无法自动探测" };
    }
    if (!force) {
      const failure = this.#failures.get(server.name);
      if (failure && this.#now() - failure.failedAt < FAILURE_COOLDOWN_MS) {
        return { ok: false, reason: failure.message };
      }
    }
    return { ok: true };
  }

  #startProbe(
    server: ConfiguredMcpServer,
    options: { readonly background: boolean; readonly signal?: AbortSignal },
  ): Promise<void> {
    const existing = this.#inFlight.get(server.name);
    if (existing) return existing;

    const run = async () => {
      if (options.background) {
        this.#activeAutoProbes += 1;
      }
      try {
        const result = await this.#probeRunner(server, options.signal);
        this.#failures.delete(server.name);
        this.#probedCache[server.name] = {
          configHash: server.configHash,
          tools: result.tools,
          instructions: result.instructions,
          updatedAt: new Date(this.#now()).toISOString(),
        };
        this.#saveProbedCache();
        await this.#logger?.info("mcp_probe_succeeded", {
          server: server.name,
          transport: server.transport.type,
          toolCount: result.tools.length,
        });
      } catch (error) {
        const message = sanitizeSingleLine(
          redactUrlsInMessage(error instanceof Error ? error.message : String(error)),
          120,
        );
        this.#failures.set(server.name, {
          failedAt: this.#now(),
          message: message || "探测失败",
        });
        await this.#logger?.warn("mcp_probe_failed", {
          server: server.name,
          transport: server.transport.type,
          error: message,
        });
      } finally {
        if (options.background) {
          this.#activeAutoProbes = Math.max(0, this.#activeAutoProbes - 1);
        }
        this.#inFlight.delete(server.name);
      }
    };

    const promise = run();
    this.#inFlight.set(server.name, promise);
    return promise;
  }

  getMetadata(
    options: {
      readonly projectId?: string | null;
      readonly driver?: string | null;
      readonly cwd?: string | null;
      readonly autoProbe?: boolean;
    } = {},
  ): ToolsMetadataResponse {
    this.#ensureLoaded();
    const configured = readConfiguredMcpServers(this.#t3StateDir, options.projectId);
    const managedNames = new Set(configured.keys());
    const nativeDiscovered = options.driver
      ? discoverNativeProviderMcpServers({
          homeDir: this.#homeDir,
          t3StateDir: this.#t3StateDir,
          driver: options.driver,
          cwd: options.cwd ?? null,
          managedServerNames: managedNames,
        })
      : {
          entries: [] as readonly NativeMcpServerEntry[],
          servers: new Map<string, ConfiguredMcpServer>(),
        };

    const effectiveServers = new Map<string, ConfiguredMcpServer>(configured);
    for (const [name, nativeConfig] of nativeDiscovered.servers.entries()) {
      if (!effectiveServers.has(name)) {
        effectiveServers.set(name, nativeConfig);
      }
    }

    const allowedNames = new Set(effectiveServers.keys());
    const passiveSchemas = readAntigravityMcpSchemas(this.#t3StateDir, allowedNames);

    const servers: Record<string, McpServerMetadata> = {};
    const probingMcpNames: string[] = [];

    for (const [name, config] of effectiveServers.entries()) {
      const isNativeOnly = !managedNames.has(name);
      const note = this.#notes[name] ?? "";
      const probed = this.#probedCache[name];
      const hasFreshProbed = probed !== undefined && probed.configHash === config.configHash;
      const passive = passiveSchemas.get(name);
      const passiveHasData = Boolean(passive && (passive.tools.length > 0 || passive.instructions));
      const probedHasData = Boolean(
        hasFreshProbed && (probed.tools.length > 0 || probed.instructions),
      );
      const preferPassiveOverProbed =
        isNativeOnly &&
        passiveHasData &&
        passive !== undefined &&
        (!probedHasData ||
          (passive.updatedAt !== null &&
            probed?.updatedAt !== undefined &&
            passive.updatedAt > probed.updatedAt));

      let source: McpMetadataSource = "none";
      let tools: readonly McpToolDefinition[] = [];
      let instructions: string | null = null;
      let updatedAt: string | null = null;

      if (preferPassiveOverProbed && passive) {
        source = "antigravity_cache";
        tools = passive.tools;
        instructions = passive.instructions;
        updatedAt = passive.updatedAt;
      } else if (probedHasData && probed) {
        source = "probed";
        tools = probed.tools;
        instructions = probed.instructions;
        updatedAt = probed.updatedAt;
      } else if (passiveHasData && passive) {
        source = "antigravity_cache";
        tools = passive.tools;
        instructions = passive.instructions;
        updatedAt = passive.updatedAt;
      } else if (hasFreshProbed && probed) {
        source = "probed";
        tools = probed.tools;
        instructions = probed.instructions;
        updatedAt = probed.updatedAt;
      }

      const probeEligibility = this.#canAutoProbe(config, false);
      if (
        options.autoProbe !== false &&
        source === "none" &&
        probeEligibility.ok &&
        !this.#inFlight.has(name) &&
        this.#activeAutoProbes < MAX_CONCURRENT_AUTO_PROBES
      ) {
        void this.#startProbe(config, { background: true });
      }

      const probing = this.#inFlight.has(name);
      if (probing) probingMcpNames.push(name);

      const failure = this.#failures.get(name);
      const lastError =
        source === "none"
          ? (failure?.message ?? (!probeEligibility.ok ? (probeEligibility.reason ?? null) : null))
          : null;

      servers[name] = {
        name,
        source,
        tools,
        instructions,
        note,
        probing,
        lastError,
        updatedAt,
      };
    }

    return { servers, probingMcpNames, nativeServers: nativeDiscovered.entries };
  }

  async syncServers(
    options: {
      readonly projectId?: string | null;
      readonly driver?: string | null;
      readonly cwd?: string | null;
      readonly serverNames?: readonly string[];
      readonly signal?: AbortSignal;
    } = {},
  ): Promise<ToolsMetadataResponse> {
    this.#ensureLoaded();
    const configured = readConfiguredMcpServers(this.#t3StateDir, options.projectId);
    const managedNames = new Set(configured.keys());
    const effectiveServers = new Map<string, ConfiguredMcpServer>(configured);
    if (options.driver) {
      const nativeDiscovered = discoverNativeProviderMcpServers({
        homeDir: this.#homeDir,
        t3StateDir: this.#t3StateDir,
        driver: options.driver,
        cwd: options.cwd ?? null,
        managedServerNames: managedNames,
      });
      for (const [name, nativeConfig] of nativeDiscovered.servers.entries()) {
        if (!effectiveServers.has(name)) {
          effectiveServers.set(name, nativeConfig);
        }
      }
    }

    const filterSet =
      options.serverNames && options.serverNames.length > 0
        ? new Set(options.serverNames.map((n) => n.trim()).filter(Boolean))
        : null;

    const targets: ConfiguredMcpServer[] = [];
    for (const [name, config] of effectiveServers.entries()) {
      if (filterSet && !filterSet.has(name)) continue;
      const eligibility = this.#canAutoProbe(config, true);
      if (!eligibility.ok) {
        this.#failures.set(name, {
          failedAt: this.#now(),
          message: eligibility.reason ?? "无法探测",
        });
        continue;
      }
      targets.push(config);
    }

    // Run manual sync with bounded concurrency (2 at a time).
    let cursor = 0;
    const worker = async () => {
      while (cursor < targets.length) {
        if (options.signal?.aborted) return;
        const server = targets[cursor]!;
        cursor += 1;
        await this.#startProbe(server, {
          background: false,
          ...(options.signal ? { signal: options.signal } : {}),
        });
      }
    };
    const workerCount = Math.min(MAX_CONCURRENT_AUTO_PROBES, targets.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));

    return this.getMetadata({
      projectId: options.projectId,
      driver: options.driver,
      cwd: options.cwd,
      autoProbe: false,
    });
  }
}
