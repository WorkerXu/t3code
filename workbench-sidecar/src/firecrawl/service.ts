import { spawn } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { access } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import { SidecarError } from "../errors.ts";
import { encodeMentionItem, type MentionInput } from "../shared/mentions.ts";
import { isRecord, readString } from "../util.ts";

const MAX_URL_LENGTH = 2_048;
const DEFAULT_TIMEOUT_MS = 25_000;
const MIN_TIMEOUT_MS = 3_000;
const MAX_TIMEOUT_MS = 45_000;
const MAX_STDOUT_BYTES = 2 * 1024 * 1024;
const MAX_STDERR_BYTES = 64 * 1024;
const MAX_MARKDOWN_CHARS = 48_000;
const DEFAULT_CACHE_MAX_ENTRIES = 64;
const DEFAULT_CACHE_TTL_MS = 5 * 60_000;
const WEBPAGE_MENTION_PREFIX = "wp";

export const WEBPAGE_MENTION_MAX_ITEM_ID_LENGTH = 3_072;
export const WEBPAGE_MENTION_EXPAND_TIMEOUT_MS = 45_000;

export interface FirecrawlScrapeResult {
  readonly url: string;
  readonly finalUrl: string;
  readonly host: string;
  readonly title: string;
  readonly description: string | null;
  readonly markdown: string;
  readonly engine: string | null;
  readonly truncated: boolean;
  readonly fetchedAt: number;
  readonly cached: boolean;
}

export interface ExpandedWebpageMentionBlock {
  readonly sourceId: "webpage";
  readonly filename: string;
  readonly text: string;
  readonly title: string;
  readonly url: string;
  readonly host: string;
}

export interface FirecrawlCliOutput {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly timedOut: boolean;
}

export interface FirecrawlScrapeRunInput {
  readonly executable: string;
  readonly args: readonly string[];
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}

export interface FirecrawlServiceOptions {
  readonly executable?: string;
  readonly homeDir?: string;
  readonly defaultTimeoutMs?: number;
  readonly cacheTtlMs?: number;
  readonly cacheMaxEntries?: number;
  readonly now?: () => number;
  readonly runScrape?: (input: FirecrawlScrapeRunInput) => Promise<FirecrawlCliOutput>;
}

const BLOCKED_TARGET_MESSAGE = "出于安全限制，暂不允许抓取本机或内网地址。";

function isBlockedIpv4Octets(a: number, b: number, c: number, d: number): boolean {
  if (
    !Number.isInteger(a) ||
    !Number.isInteger(b) ||
    !Number.isInteger(c) ||
    !Number.isInteger(d) ||
    a < 0 ||
    a > 255 ||
    b < 0 ||
    b > 255 ||
    c < 0 ||
    c > 255 ||
    d < 0 ||
    d > 255
  ) {
    return true;
  }
  if (a === 0) return true; // 0.0.0.0/8 unspecified
  if (a === 10) return true; // 10.0.0.0/8 RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC1918
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC1918
  if (a >= 224) return true; // multicast & reserved
  return false;
}

function parseIpv4Octets(host: string): readonly [number, number, number, number] | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/u.test(part)) return null;
    const value = Number(part);
    if (!Number.isInteger(value) || value < 0 || value > 255) return null;
    nums.push(value);
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function parseIpv6Words(rawHost: string): readonly number[] | null {
  if (rawHost.includes("%")) return null;
  let host = rawHost;
  // Convert trailing IPv4 dotted-quad (e.g. ::ffff:127.0.0.1) to two hex groups.
  const lastColon = host.lastIndexOf(":");
  if (lastColon !== -1 && host.slice(lastColon + 1).includes(".")) {
    const octets = parseIpv4Octets(host.slice(lastColon + 1));
    if (!octets) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    host = `${host.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = host.split("::");
  if (halves.length > 2) return null;

  const parseGroups = (segment: string): number[] | null => {
    if (segment === "") return [];
    const groups = segment.split(":");
    const parsed: number[] = [];
    for (const group of groups) {
      if (!/^[0-9a-f]{1,4}$/iu.test(group)) return null;
      parsed.push(Number.parseInt(group, 16));
    }
    return parsed;
  };

  const left = parseGroups(halves[0] ?? "");
  if (!left) return null;
  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }
  const right = parseGroups(halves[1] ?? "");
  if (!right) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isBlockedIpv6(host: string): boolean {
  const words = parseIpv6Words(host);
  if (!words || words.length !== 8) return true;
  const w0 = words[0]!;
  const w1 = words[1]!;
  const w2 = words[2]!;
  const w3 = words[3]!;
  const w4 = words[4]!;
  const w5 = words[5]!;
  const w6 = words[6]!;
  const w7 = words[7]!;

  // :: (unspecified) and ::1 (loopback)
  const firstSevenZero =
    w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0 && w6 === 0;
  if (firstSevenZero && (w7 === 0 || w7 === 1)) return true;

  // fc00::/7 (unique local address)
  if ((w0 & 0xfe00) === 0xfc00) return true;

  // fe80::/10 (link-local)
  if ((w0 & 0xffc0) === 0xfe80) return true;

  // ff00::/8 (multicast)
  if ((w0 & 0xff00) === 0xff00) return true;

  // IPv4-mapped ::ffff:0:0/96
  if (w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0xffff) {
    return isBlockedIpv4Octets((w6 >> 8) & 0xff, w6 & 0xff, (w7 >> 8) & 0xff, w7 & 0xff);
  }

  // IPv4-compatible ::/96 (deprecated)
  if (w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0) {
    return isBlockedIpv4Octets((w6 >> 8) & 0xff, w6 & 0xff, (w7 >> 8) & 0xff, w7 & 0xff);
  }

  // Well-known NAT64 prefix 64:ff9b::/96
  if (w0 === 0x0064 && w1 === 0xff9b && w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0) {
    return isBlockedIpv4Octets((w6 >> 8) & 0xff, w6 & 0xff, (w7 >> 8) & 0xff, w7 & 0xff);
  }

  return false;
}

export function validatePublicWebpageUrl(rawUrl: string): URL {
  if (typeof rawUrl !== "string") {
    throw new SidecarError("invalid_url", "请输入有效的 http 或 https 公开网页链接。", 400);
  }
  const trimmed = rawUrl.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_URL_LENGTH ||
    /[\u0000-\u001f\u007f]/u.test(trimmed)
  ) {
    throw new SidecarError("invalid_url", "请输入有效的 http 或 https 公开网页链接。", 400);
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new SidecarError("invalid_url", "请输入有效的 http 或 https 公开网页链接。", 400);
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new SidecarError("invalid_url", "仅支持抓取 http 或 https 公开网页链接。", 400);
  }

  if (parsed.username !== "" || parsed.password !== "") {
    throw new SidecarError("invalid_url", "出于安全限制，暂不支持包含账号密码的网页链接。", 400);
  }

  let host = parsed.hostname.toLowerCase().replace(/\.+$/u, "");
  if (host.startsWith("[") && host.endsWith("]")) {
    host = host.slice(1, -1);
  }
  if (!host) {
    throw new SidecarError("invalid_url", "请输入有效的 http 或 https 公开网页链接。", 400);
  }

  if (
    host === "localhost" ||
    host === "ip6-localhost" ||
    host === "ip6-loopback" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    throw new SidecarError("blocked_target", BLOCKED_TARGET_MESSAGE, 400);
  }

  const ipVersion = net.isIP(host);
  if (ipVersion === 4) {
    const octets = parseIpv4Octets(host);
    if (!octets || isBlockedIpv4Octets(octets[0], octets[1], octets[2], octets[3])) {
      throw new SidecarError("blocked_target", BLOCKED_TARGET_MESSAGE, 400);
    }
  } else if (ipVersion === 6 || host.includes(":")) {
    if (isBlockedIpv6(host)) {
      throw new SidecarError("blocked_target", BLOCKED_TARGET_MESSAGE, 400);
    }
  }

  return parsed;
}

export function encodeWebpageMentionItemId(url: string): string {
  return encodeMentionItem(WEBPAGE_MENTION_PREFIX, { url });
}

export function decodeWebpageMentionItemId(itemId: string): { readonly url: string } {
  if (
    typeof itemId !== "string" ||
    itemId.length === 0 ||
    itemId.length > WEBPAGE_MENTION_MAX_ITEM_ID_LENGTH ||
    !itemId.startsWith(`${WEBPAGE_MENTION_PREFIX}:`)
  ) {
    throw new SidecarError("invalid_mention_item", "无效的网页引用标识。", 400);
  }
  const encoded = itemId.slice(WEBPAGE_MENTION_PREFIX.length + 1);
  if (!/^[A-Za-z0-9_-]+$/u.test(encoded)) {
    throw new SidecarError("invalid_mention_item", "网页引用编码格式无效。", 400);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
  } catch {
    throw new SidecarError("invalid_mention_item", "网页引用内容解析失败。", 400);
  }
  if (!isRecord(parsed) || typeof parsed.url !== "string" || parsed.url.trim().length === 0) {
    throw new SidecarError("invalid_mention_item", "网页引用缺少有效链接。", 400);
  }
  return { url: parsed.url };
}

function clampTimeoutMs(timeoutMs: number | undefined, fallback: number): number {
  const candidate =
    typeof timeoutMs === "number" && Number.isFinite(timeoutMs) ? Math.floor(timeoutMs) : fallback;
  return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, candidate));
}

function signalProcessGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    // oxlint-disable-next-line t3code/no-global-process-runtime -- standalone Node sidecar outside Effect runtime
    if (os.platform() !== "win32") {
      process.kill(-pid, signal);
      return;
    }
  } catch {
    // Fall back to signaling the direct child PID.
  }
  try {
    process.kill(pid, signal);
  } catch {
    // Already exited.
  }
}

async function isExecutableFile(filePath: string): Promise<boolean> {
  try {
    await access(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export async function resolveFirecrawlExecutable(
  options: {
    readonly executable?: string | undefined;
    readonly homeDir?: string | undefined;
  } = {},
): Promise<string> {
  const configured = options.executable?.trim();
  if (configured) return configured;
  const envBin = process.env.FIRECRAWL_LOCAL_BIN?.trim();
  if (envBin) return envBin;
  const homeDir = options.homeDir ?? os.homedir();
  const candidates = [
    "/usr/local/bin/firecrawl-local",
    path.join(homeDir, ".cargo", "bin", "firecrawl-local"),
  ];
  for (const candidate of candidates) {
    if (await isExecutableFile(candidate)) return candidate;
  }
  return "firecrawl-local";
}

function runFirecrawlCli(input: FirecrawlScrapeRunInput): Promise<FirecrawlCliOutput> {
  return new Promise<FirecrawlCliOutput>((resolve, reject) => {
    if (input.signal?.aborted) {
      reject(abortErrorFromSignal(input.signal));
      return;
    }

    // oxlint-disable-next-line t3code/no-global-process-runtime -- standalone Node sidecar outside Effect runtime
    const detached = os.platform() !== "win32";
    const child = spawn(input.executable, [...input.args], {
      shell: false,
      detached,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let timedOut = false;
    let forceKillTimer: NodeJS.Timeout | undefined;

    const killChild = () => {
      const pid = child.pid;
      if (pid === undefined) {
        try {
          child.kill("SIGTERM");
        } catch {
          // Ignore already-exited child.
        }
        return;
      }
      signalProcessGroup(pid, "SIGTERM");
      if (!forceKillTimer) {
        forceKillTimer = setTimeout(() => {
          signalProcessGroup(pid, "SIGKILL");
        }, 750);
        forceKillTimer.unref();
      }
    };

    const cleanup = () => {
      clearTimeout(timeoutTimer);
      clearTimeout(forceKillTimer);
      input.signal?.removeEventListener("abort", onAbort);
    };

    const finishError = (error: SidecarError) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };

    const finishSuccess = (exitCode: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        exitCode,
        signal,
        timedOut,
      });
    };

    const onAbort = () => {
      killChild();
      finishError(abortErrorFromSignal(input.signal));
    };

    input.signal?.addEventListener("abort", onAbort, { once: true });

    // Give firecrawl-local's internal --timeout a brief grace window to print structured JSON before hard-killing.
    const hardTimeoutMs = input.timeoutMs + 3_000;
    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      killChild();
    }, hardTimeoutMs);
    timeoutTimer.unref();

    child.stdout.on("data", (chunk: Buffer) => {
      if (settled) return;
      stdoutBytes += chunk.byteLength;
      if (stdoutBytes > MAX_STDOUT_BYTES) {
        killChild();
        finishError(new SidecarError("scrape_failed", "网页内容过大，超出单次抓取限制。", 502));
        return;
      }
      stdoutChunks.push(chunk);
    });

    child.stderr.on("data", (chunk: Buffer) => {
      if (settled || stderrBytes >= MAX_STDERR_BYTES) return;
      const remaining = MAX_STDERR_BYTES - stderrBytes;
      const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
      stderrBytes += slice.byteLength;
      stderrChunks.push(slice);
    });

    child.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") {
        finishError(
          new SidecarError(
            "firecrawl_not_installed",
            "本机未安装 firecrawl-local，请先安装后再抓取网页。",
            503,
          ),
        );
        return;
      }
      finishError(new SidecarError("scrape_failed", "启动网页抓取工具失败，请稍后重试。", 502));
    });

    child.once("close", (code, signal) => {
      finishSuccess(code, signal);
    });
  });
}

function abortErrorFromSignal(signal: AbortSignal | undefined): SidecarError {
  if (signal?.reason instanceof SidecarError) {
    return signal.reason;
  }
  if (
    signal?.reason instanceof Error &&
    (signal.reason.name === "TimeoutError" || /timeout/iu.test(signal.reason.message))
  ) {
    return new SidecarError("timeout", "抓取网页超时，请稍后重试。", 504);
  }
  return new SidecarError("cancelled", "网页抓取已取消。", 400);
}

function parseJsonPayload(stdout: string): unknown {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(trimmed.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

function safeUpstreamFailureMessage(rawError: unknown): string {
  if (typeof rawError === "string") {
    const cleaned = rawError.replace(/[\u0000-\u001f\u007f]+/gu, " ").trim();
    if (cleaned.length > 0 && cleaned.length <= 160) {
      if (/status\s*403|forbidden/iu.test(cleaned)) {
        return "目标网页拒绝访问（403），无法抓取正文。";
      }
      if (/status\s*404|not found/iu.test(cleaned)) {
        return "目标网页不存在（404），请检查链接是否正确。";
      }
      if (/dns|resolve|enotfound|no such host/iu.test(cleaned)) {
        return "无法解析目标域名，请检查链接后重试。";
      }
      return `抓取网页失败：${cleaned}`;
    }
  }
  return "抓取网页失败，请确认链接可公开访问后重试。";
}

function parseSafeFinalUrl(candidate: string | null, fallbackUrl: string): URL {
  if (candidate) {
    try {
      const parsed = new URL(candidate.trim());
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        return parsed;
      }
    } catch {
      // Fall back to requested URL.
    }
  }
  return new URL(fallbackUrl);
}

export function formatWebpageMentionMarkdown(result: FirecrawlScrapeResult): string {
  const lines = [`# ${result.title}`, `来源：${result.finalUrl}`];
  if (result.description) {
    lines.push(`摘要：${result.description}`);
  }
  if (result.truncated) {
    lines.push("注：网页正文较长，已按上限截断。");
  }
  lines.push("", result.markdown);
  return lines.join("\n");
}

interface InflightScrape {
  readonly controller: AbortController;
  waiters: number;
  readonly promise: Promise<FirecrawlScrapeResult>;
}

export class FirecrawlService {
  readonly #executableOption: string | undefined;
  readonly #homeDir: string;
  readonly #defaultTimeoutMs: number;
  readonly #cacheTtlMs: number;
  readonly #cacheMaxEntries: number;
  readonly #now: () => number;
  readonly #runScrape: (input: FirecrawlScrapeRunInput) => Promise<FirecrawlCliOutput>;
  readonly #cache = new Map<string, FirecrawlScrapeResult>();
  readonly #inflight = new Map<string, InflightScrape>();

  constructor(options: FirecrawlServiceOptions = {}) {
    this.#executableOption = options.executable?.trim() || undefined;
    this.#homeDir = options.homeDir ?? os.homedir();
    this.#defaultTimeoutMs = clampTimeoutMs(options.defaultTimeoutMs, DEFAULT_TIMEOUT_MS);
    this.#cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.#cacheMaxEntries = Math.max(1, options.cacheMaxEntries ?? DEFAULT_CACHE_MAX_ENTRIES);
    this.#now = options.now ?? Date.now;
    this.#runScrape = options.runScrape ?? runFirecrawlCli;
  }

  clearCache(): void {
    this.#cache.clear();
  }

  resolveExecutable(): Promise<string> {
    return this.#resolveExecutable();
  }

  async #resolveExecutable(): Promise<string> {
    return resolveFirecrawlExecutable({
      executable: this.#executableOption,
      homeDir: this.#homeDir,
    });
  }

  #getCached(normalizedUrl: string): FirecrawlScrapeResult | null {
    const cached = this.#cache.get(normalizedUrl);
    if (!cached) return null;
    if (this.#now() - cached.fetchedAt >= this.#cacheTtlMs) {
      this.#cache.delete(normalizedUrl);
      return null;
    }
    // Refresh LRU order.
    this.#cache.delete(normalizedUrl);
    this.#cache.set(normalizedUrl, cached);
    return { ...cached, cached: true };
  }

  #setCached(normalizedUrl: string, result: FirecrawlScrapeResult): void {
    this.#cache.delete(normalizedUrl);
    this.#cache.set(normalizedUrl, { ...result, cached: false });
    while (this.#cache.size > this.#cacheMaxEntries) {
      const oldest = this.#cache.keys().next().value;
      if (oldest === undefined) break;
      this.#cache.delete(oldest);
    }
  }

  async #executeScrape(
    parsedUrl: URL,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<FirecrawlScrapeResult> {
    const normalizedUrl = parsedUrl.toString();
    const executable = await this.#resolveExecutable();
    const args = [
      "scrape",
      normalizedUrl,
      "--public-only",
      "--format",
      "markdown",
      "--timeout",
      String(timeoutMs),
    ] as const;

    const output = await this.#runScrape({
      executable,
      args,
      timeoutMs,
      ...(signal ? { signal } : {}),
    });

    if (output.timedOut) {
      throw new SidecarError("timeout", "抓取网页超时，请稍后重试。", 504);
    }

    const parsed = parseJsonPayload(output.stdout);
    if (isRecord(parsed) && parsed.success === false) {
      const code = readString(parsed, "code");
      const rawErr = parsed.error;
      if (code === "BLOCKED_TARGET") {
        throw new SidecarError("blocked_target", BLOCKED_TARGET_MESSAGE, 400);
      }
      if (
        code === "TIMEOUT" ||
        (typeof rawErr === "string" && /timeout|timed out/iu.test(rawErr))
      ) {
        throw new SidecarError("timeout", "抓取网页超时，请稍后重试。", 504);
      }
      throw new SidecarError("scrape_failed", safeUpstreamFailureMessage(rawErr), 502);
    }

    if (output.exitCode !== 0) {
      const combined = `${output.stderr}\n${output.stdout}`;
      if (/timeout|timed out/iu.test(combined)) {
        throw new SidecarError("timeout", "抓取网页超时，请稍后重试。", 504);
      }
      throw new SidecarError("scrape_failed", "抓取网页失败，请确认链接可公开访问后重试。", 502);
    }

    if (!isRecord(parsed) || parsed.success !== true || !isRecord(parsed.data)) {
      throw new SidecarError("scrape_failed", "网页抓取返回了无法解析的结果，请稍后重试。", 502);
    }

    const rawMarkdown = typeof parsed.data.markdown === "string" ? parsed.data.markdown.trim() : "";
    if (rawMarkdown.length === 0) {
      throw new SidecarError("empty_webpage", "未能从该网页提取到有效正文内容。", 422);
    }

    const metadata = isRecord(parsed.data.metadata) ? parsed.data.metadata : {};
    const finalParsed = parseSafeFinalUrl(
      readString(metadata, "url") ?? readString(metadata, "sourceURL"),
      normalizedUrl,
    );
    const host = finalParsed.host || parsedUrl.host;
    const rawTitle = readString(metadata, "title")?.replace(/\s+/gu, " ").trim() ?? "";
    const title = rawTitle.length > 0 ? rawTitle : host || finalParsed.toString();
    const rawDescription = readString(metadata, "description")?.replace(/\s+/gu, " ").trim() ?? "";
    const description = rawDescription.length > 0 ? rawDescription : null;
    const engine = readString(metadata, "engine") ?? null;

    const truncated = rawMarkdown.length > MAX_MARKDOWN_CHARS;
    const markdown = truncated ? rawMarkdown.slice(0, MAX_MARKDOWN_CHARS).trimEnd() : rawMarkdown;

    const result: FirecrawlScrapeResult = {
      url: normalizedUrl,
      finalUrl: finalParsed.toString(),
      host,
      title,
      description,
      markdown,
      engine,
      truncated,
      fetchedAt: this.#now(),
      cached: false,
    };
    this.#setCached(normalizedUrl, result);
    return result;
  }

  async scrape(
    rawUrl: string,
    options: {
      readonly refresh?: boolean;
      readonly timeoutMs?: number;
      readonly signal?: AbortSignal;
    } = {},
  ): Promise<FirecrawlScrapeResult> {
    if (options.signal?.aborted) {
      throw abortErrorFromSignal(options.signal);
    }
    const parsedUrl = validatePublicWebpageUrl(rawUrl);
    const normalizedUrl = parsedUrl.toString();
    const timeoutMs = clampTimeoutMs(options.timeoutMs, this.#defaultTimeoutMs);
    const refresh = options.refresh === true;

    if (!refresh) {
      const cached = this.#getCached(normalizedUrl);
      if (cached) return cached;
    }

    if (refresh) {
      return this.#executeScrape(parsedUrl, timeoutMs, options.signal);
    }

    let entry = this.#inflight.get(normalizedUrl);
    if (!entry) {
      const controller = new AbortController();
      const created: InflightScrape = {
        controller,
        waiters: 0,
        promise: this.#executeScrape(parsedUrl, timeoutMs, controller.signal).finally(() => {
          if (this.#inflight.get(normalizedUrl) === created) {
            this.#inflight.delete(normalizedUrl);
          }
        }),
      };
      // Prevent unhandled rejection when last waiter aborts early before promise settles.
      created.promise.catch(() => undefined);
      this.#inflight.set(normalizedUrl, created);
      entry = created;
    }

    entry.waiters += 1;
    const shared = entry;

    if (!options.signal) {
      try {
        return await shared.promise;
      } finally {
        shared.waiters = Math.max(0, shared.waiters - 1);
      }
    }

    return new Promise<FirecrawlScrapeResult>((resolve, reject) => {
      let done = false;
      const releaseWaiter = () => {
        if (done) return false;
        done = true;
        options.signal?.removeEventListener("abort", onAbort);
        shared.waiters = Math.max(0, shared.waiters - 1);
        return true;
      };
      const onAbort = () => {
        if (!releaseWaiter()) return;
        if (shared.waiters === 0) {
          shared.controller.abort(abortErrorFromSignal(options.signal));
          if (this.#inflight.get(normalizedUrl) === shared) {
            this.#inflight.delete(normalizedUrl);
          }
        }
        reject(abortErrorFromSignal(options.signal));
      };
      options.signal!.addEventListener("abort", onAbort, { once: true });
      shared.promise.then(
        (result) => {
          if (!releaseWaiter()) return;
          resolve(result);
        },
        (error: unknown) => {
          if (!releaseWaiter()) return;
          reject(error);
        },
      );
    });
  }

  async expandMentions(
    mentions: readonly MentionInput[],
    options: {
      readonly signal?: AbortSignal;
      readonly timeoutMs?: number;
    } = {},
  ): Promise<readonly ExpandedWebpageMentionBlock[]> {
    const urls = mentions.map((mention) => decodeWebpageMentionItemId(mention.itemId).url);
    return Promise.all(
      urls.map(async (url): Promise<ExpandedWebpageMentionBlock> => {
        const result = await this.scrape(url, {
          ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
          ...(options.signal ? { signal: options.signal } : {}),
        });
        return {
          sourceId: "webpage",
          filename: "webpage-context.md",
          text: formatWebpageMentionMarkdown(result),
          title: result.title,
          url: result.finalUrl,
          host: result.host,
        };
      }),
    );
  }
}
