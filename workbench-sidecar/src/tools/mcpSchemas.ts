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
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import { SidecarError } from "../errors.ts";
import type { Logger } from "../shared/logger.ts";
import { isRecord } from "../util.ts";
import type { McpMetadataSource, McpServerMetadata, McpToolDefinition } from "./types.ts";

const CACHE_FILENAME = "mcp-tool-defs-cache.json";
const NOTES_FILENAME = "mcp-notes.json";
const RESERVED_SERVER_NAMES: ReadonlySet<string> = new Set([
  "t3-code",
  "t3-code-direct",
  "magpie",
  "hindsight",
]);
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
          error instanceof Error ? error.message : String(error),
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
      readonly autoProbe?: boolean;
    } = {},
  ): {
    readonly servers: Record<string, McpServerMetadata>;
    readonly probingMcpNames: string[];
  } {
    this.#ensureLoaded();
    const configured = readConfiguredMcpServers(this.#t3StateDir, options.projectId);
    const allowedNames = new Set(configured.keys());
    const passiveSchemas = readAntigravityMcpSchemas(this.#t3StateDir, allowedNames);

    const servers: Record<string, McpServerMetadata> = {};
    const probingMcpNames: string[] = [];

    for (const [name, config] of configured.entries()) {
      const note = this.#notes[name] ?? "";
      const probed = this.#probedCache[name];
      const hasFreshProbed = probed !== undefined && probed.configHash === config.configHash;
      const passive = passiveSchemas.get(name);

      let source: McpMetadataSource = "none";
      let tools: readonly McpToolDefinition[] = [];
      let instructions: string | null = null;
      let updatedAt: string | null = null;

      if (hasFreshProbed && (probed.tools.length > 0 || probed.instructions)) {
        source = "probed";
        tools = probed.tools;
        instructions = probed.instructions;
        updatedAt = probed.updatedAt;
      } else if (passive && (passive.tools.length > 0 || passive.instructions)) {
        source = "antigravity_cache";
        tools = passive.tools;
        instructions = passive.instructions;
        updatedAt = passive.updatedAt;
      } else if (hasFreshProbed) {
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

    return { servers, probingMcpNames };
  }

  async syncServers(
    options: {
      readonly projectId?: string | null;
      readonly serverNames?: readonly string[];
      readonly signal?: AbortSignal;
    } = {},
  ): Promise<{
    readonly servers: Record<string, McpServerMetadata>;
    readonly probingMcpNames: string[];
  }> {
    this.#ensureLoaded();
    const configured = readConfiguredMcpServers(this.#t3StateDir, options.projectId);
    const filterSet =
      options.serverNames && options.serverNames.length > 0
        ? new Set(options.serverNames.map((n) => n.trim()).filter(Boolean))
        : null;

    const targets: ConfiguredMcpServer[] = [];
    for (const [name, config] of configured.entries()) {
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

    return this.getMetadata({ projectId: options.projectId, autoProbe: false });
  }
}
