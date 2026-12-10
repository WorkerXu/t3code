import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import http from "node:http";
import os from "node:os";

import { SidecarError } from "../errors.ts";
import { resolveFirecrawlExecutable, type FirecrawlCliOutput } from "../firecrawl/service.ts";
import { isRecord, readString } from "../util.ts";

export const MAX_CLIP_MARKDOWN_BYTES = 2 * 1024 * 1024;
const LOOPBACK_TIMEOUT_MS = 15_000;
const MAX_CLI_STDOUT_BYTES = 4 * 1024 * 1024;
const MAX_CLI_STDERR_BYTES = 64 * 1024;

export type LibraryClipMode = "main" | "full";

export interface FirecrawlHtmlCliInput {
  readonly executable: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}

export type FirecrawlHtmlCliRunner = (input: FirecrawlHtmlCliInput) => Promise<FirecrawlCliOutput>;

export interface ConvertHtmlToMarkdownOptions {
  readonly html: string;
  readonly fallbackText?: string | undefined;
  readonly sourceUrl?: string | null | undefined;
  readonly mode?: LibraryClipMode | undefined;
  readonly executable?: string | undefined;
  readonly homeDir?: string | undefined;
  readonly resolveExecutable?: (() => Promise<string>) | undefined;
  readonly runCli?: FirecrawlHtmlCliRunner | undefined;
  readonly timeoutMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface ConvertHtmlToMarkdownResult {
  readonly markdown: string;
  readonly title: string | null;
  readonly links: readonly string[];
  readonly warning: string | null;
  readonly degraded: boolean;
}

const INVISIBLE_WATERMARK_RE = /[\u200B\u200C\u200E\u200F\u202A-\u202E\u2060-\u2064\uFEFF]+/gu;
const EXTENDED_PICTOGRAPHIC_RE = /^\p{Extended_Pictographic}$/u;

function readPrevCodePointChar(source: string, offset: number): string {
  if (offset <= 0) return "";
  const lo = source.charCodeAt(offset - 1);
  if (offset >= 2 && lo >= 0xdc00 && lo <= 0xdfff) {
    const hi = source.charCodeAt(offset - 2);
    if (hi >= 0xd800 && hi <= 0xdbff) {
      return source.slice(offset - 2, offset);
    }
  }
  return source.slice(offset - 1, offset);
}

function readNextCodePointChar(source: string, offset: number): string {
  if (offset >= source.length) return "";
  const hi = source.charCodeAt(offset);
  if (offset + 1 < source.length && hi >= 0xd800 && hi <= 0xdbff) {
    const lo = source.charCodeAt(offset + 1);
    if (lo >= 0xdc00 && lo <= 0xdfff) {
      return source.slice(offset, offset + 2);
    }
  }
  return source.slice(offset, offset + 1);
}

function isEmojiZwjPrevChar(ch: string): boolean {
  if (!ch) return false;
  const cp = ch.codePointAt(0);
  if (cp === 0xfe0f || (cp !== undefined && cp >= 0x1f3fb && cp <= 0x1f3ff)) {
    return true;
  }
  return EXTENDED_PICTOGRAPHIC_RE.test(ch);
}

export function stripInvisibleWatermarkChars(value: string): string {
  if (!value) return "";
  const cleaned = value.replace(INVISIBLE_WATERMARK_RE, "");
  if (!cleaned.includes("\u200D")) return cleaned;
  return cleaned.replace(/\u200D/gu, (_match, offset: number, source: string) => {
    const prev = readPrevCodePointChar(source, offset);
    const next = readNextCodePointChar(source, offset + 1);
    return isEmojiZwjPrevChar(prev) && EXTENDED_PICTOGRAPHIC_RE.test(next) ? "\u200D" : "";
  });
}

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/gu, "&amp;")
    .replace(/"/gu, "&quot;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;");
}

function escapeHtmlText(value: string): string {
  return value.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;");
}

function decodeBasicHtmlEntities(value: string): string {
  return value
    .replace(/&nbsp;/giu, " ")
    .replace(/&quot;/giu, '"')
    .replace(/&#39;|&apos;/giu, "'")
    .replace(/&lt;/giu, "<")
    .replace(/&gt;/giu, ">")
    .replace(/&amp;/giu, "&")
    .replace(/&#(\d+);/gu, (_m, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : "";
    })
    .replace(/&#x([0-9a-f]+);/giu, (_m, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : "";
    });
}

function parseSafeHttpUrl(raw: string | null | undefined): URL | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2_048 || /[\u0000-\u001f\u007f]/u.test(trimmed)) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (parsed.username !== "" || parsed.password !== "") return null;
    if (!parsed.hostname) return null;
    return parsed;
  } catch {
    return null;
  }
}

function readTagAttribute(openTag: string, attrName: string): string | null {
  const escaped = attrName.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const pattern = new RegExp(
    `\\b${escaped}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>\\x60/>]+))`,
    "iu",
  );
  const match = pattern.exec(openTag);
  if (!match) return null;
  const raw = match[1] ?? match[2] ?? match[3] ?? "";
  return decodeBasicHtmlEntities(raw).trim();
}

function stripTagsToPlainText(html: string): string {
  return stripInvisibleWatermarkChars(decodeBasicHtmlEntities(html.replace(/<[^>]+>/gu, " ")))
    .replace(/\s+/gu, " ")
    .trim();
}

/**
 * Rewrites Discourse `<aside class="quote">` -> `<blockquote>` (preserving `data-username`)
 * and `<aside class="onebox">` -> `<div class="onebox-preserved">` using a balanced tag scan
 * so nested `<aside>` blocks stay structurally intact.
 */
function rewriteDiscourseAsides(html: string): string {
  const tagRe = /<(\/?)aside\b[^>]*>/giu;
  interface AsideFrame {
    readonly start: number;
    readonly openEnd: number;
    readonly openTag: string;
    readonly kind: "quote" | "onebox" | "other";
    readonly username: string | null;
  }

  let current = html;
  // Iteratively rewrite innermost matching <aside> blocks up to a bounded pass count.
  for (let pass = 0; pass < 12; pass += 1) {
    tagRe.lastIndex = 0;
    const stack: AsideFrame[] = [];
    const replacements: Array<{
      readonly start: number;
      readonly end: number;
      readonly text: string;
    }> = [];

    let match: RegExpExecArray | null;
    while ((match = tagRe.exec(current)) !== null) {
      const isClose = match[1] === "/";
      if (!isClose) {
        const openTag = match[0];
        const cls = readTagAttribute(openTag, "class") ?? "";
        const kind: AsideFrame["kind"] = /\bquote\b/iu.test(cls)
          ? "quote"
          : /\bonebox\b/iu.test(cls)
            ? "onebox"
            : "other";
        const username = kind === "quote" ? readTagAttribute(openTag, "data-username") : null;
        stack.push({
          start: match.index,
          openEnd: match.index + openTag.length,
          openTag,
          kind,
          username,
        });
      } else if (stack.length > 0) {
        const frame = stack.pop()!;
        const closeEnd = match.index + match[0].length;
        if (frame.kind === "other") continue;

        // Only collect non-overlapping innermost replacements in this pass.
        const last = replacements.at(-1);
        if (last && frame.start < last.end) continue;

        const inner = current.slice(frame.openEnd, match.index);
        if (frame.kind === "quote") {
          const username = frame.username?.trim() || null;
          const plainInner = stripTagsToPlainText(inner).toLowerCase();
          const needsAuthorHeader =
            username !== null && !plainInner.includes(username.toLowerCase());
          const authorPrefix = needsAuthorHeader
            ? `<p><strong>${escapeHtmlText(username)}</strong>:</p>`
            : "";
          const attr = username ? ` data-username="${escapeHtmlAttr(username)}"` : "";
          replacements.push({
            start: frame.start,
            end: closeEnd,
            text: `<blockquote${attr}>${authorPrefix}${inner}</blockquote>`,
          });
        } else {
          replacements.push({
            start: frame.start,
            end: closeEnd,
            text: `<div class="onebox-preserved">${inner}</div>`,
          });
        }
      }
    }

    if (replacements.length === 0) break;

    let next = "";
    let cursor = 0;
    for (const rep of replacements) {
      next += current.slice(cursor, rep.start) + rep.text;
      cursor = rep.end;
    }
    next += current.slice(cursor);
    current = next;
  }

  return current;
}

export function extractHtmlTitleFallback(rawHtml: string): string | null {
  const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/iu.exec(rawHtml);
  if (titleMatch?.[1]) {
    const cleaned = stripInvisibleWatermarkChars(stripTagsToPlainText(titleMatch[1]))
      .replace(/\s+/gu, " ")
      .trim();
    if (cleaned.length > 0) return cleaned.slice(0, 200);
  }
  const h1Match = /<h1\b[^>]*>([\s\S]*?)<\/h1\s*>/iu.exec(rawHtml);
  if (h1Match?.[1]) {
    const cleaned = stripInvisibleWatermarkChars(stripTagsToPlainText(h1Match[1]))
      .replace(/\s+/gu, " ")
      .trim();
    if (cleaned.length > 0) return cleaned.slice(0, 200);
  }
  return null;
}

export function preprocessClipHtml(rawHtml: string, sourceUrl?: string | null): string {
  let html = rawHtml;

  // 1. Strip dangerous / non-content executable and style blocks.
  html = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/giu, "")
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript\s*>/giu, "")
    .replace(/<iframe\b[^>]*>[\s\S]*?<\/iframe\s*>/giu, "")
    .replace(/<object\b[^>]*>[\s\S]*?<\/object\s*>/giu, "")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/giu, "")
    .replace(/<(?:script|noscript|iframe|object|embed|style)\b[^>]*\/?>/giu, "");

  // 2. Force-strip `<meta http-equiv="refresh" ...>` so firecrawl-local can never follow redirects.
  html = html.replace(
    /<meta\b[^>]*\bhttp-equiv\s*=\s*(?:"[^"]*\brefresh\b[^"]*"|'[^']*\brefresh\b[^']*'|refresh\b)[^>]*\/?>/giu,
    "",
  );

  // 3. Discourse-specific preservation of quote & onebox <aside> blocks.
  html = rewriteDiscourseAsides(html);

  // 4. Resolve and normalize <base href> using sourceUrl (merging existing <base href> if present).
  const validSource = parseSafeHttpUrl(sourceUrl);
  let effectiveBase: URL | null = validSource;
  if (validSource) {
    const existingBaseMatch = /<base\b[^>]*>/iu.exec(html);
    if (existingBaseMatch) {
      const existingHref = readTagAttribute(existingBaseMatch[0], "href");
      if (existingHref) {
        try {
          const resolved = new URL(existingHref, validSource);
          if (
            (resolved.protocol === "http:" || resolved.protocol === "https:") &&
            resolved.username === "" &&
            resolved.password === "" &&
            resolved.hostname
          ) {
            effectiveBase = resolved;
          }
        } catch {
          effectiveBase = validSource;
        }
      }
    }
  }

  // Always remove any original <base> tags so only our single validated <base> exists.
  html = html.replace(/<base\b[^>]*\/?>/giu, "");

  const baseTag = effectiveBase ? `<base href="${escapeHtmlAttr(effectiveBase.toString())}">` : "";
  const hasCharsetMeta = /<meta\b[^>]*\bcharset\s*=/iu.test(html);
  const headInject = `${hasCharsetMeta ? "" : '<meta charset="utf-8">'}${baseTag}`;

  if (/<head\b[^>]*>/iu.test(html)) {
    return html.replace(/<head\b[^>]*>/iu, (openHead) => `${openHead}${headInject}`);
  }
  if (/<html\b[^>]*>/iu.test(html)) {
    return html.replace(/<html\b[^>]*>/iu, (openHtml) => `${openHtml}<head>${headInject}</head>`);
  }
  return `<!doctype html><html><head><meta charset="utf-8">${baseTag}</head><body>${html}</body></html>`;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function isDangerousScheme(rawTarget: string): boolean {
  // Strip ASCII whitespace and control characters before checking scheme prefix.
  const normalized = rawTarget
    .replace(/^<+|>+$/gu, "")
    .replace(/[\u0000-\u0020\u007f]+/gu, "")
    .toLowerCase();
  return (
    normalized.startsWith("javascript:") ||
    normalized.startsWith("vbscript:") ||
    normalized.startsWith("data:text/html")
  );
}

function truncateUtf8Bytes(
  input: string,
  maxBytes: number,
): {
  readonly text: string;
  readonly truncated: boolean;
} {
  if (Buffer.byteLength(input, "utf8") <= maxBytes) {
    return { text: input, truncated: false };
  }
  let endIndex = 0;
  let bytes = 0;
  for (const ch of input) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (bytes + chBytes > maxBytes) break;
    bytes += chBytes;
    endIndex += ch.length;
  }
  return { text: input.slice(0, endIndex).trimEnd(), truncated: true };
}

export function sanitizeClipMarkdown(
  rawMarkdown: string,
  options: { readonly loopbackOrigin?: string | undefined } = {},
): { readonly markdown: string; readonly truncated: boolean } {
  let md = stripInvisibleWatermarkChars(rawMarkdown).replace(/\r\n?/gu, "\n");

  // Strip any residual dangerous HTML tags.
  md = md
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/giu, "")
    .replace(/<iframe\b[^>]*>[\s\S]*?<\/iframe\s*>/giu, "")
    .replace(/<object\b[^>]*>[\s\S]*?<\/object\s*>/giu, "")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/giu, "")
    .replace(/<\/?(?:script|iframe|object|embed|style)\b[^>]*\/?>/giu, "");

  // Neutralize dangerous schemes inside inline Markdown links/images: [label](url) / ![alt](url).
  md = md.replace(
    /(!?)\[([^\]]*)\]\(((?:[^()]*|\([^()]*\))*)\)/gu,
    (full, _bang: string, label: string, rawTarget: string) => {
      const trimmed = rawTarget.trim();
      const targetUrl = trimmed.startsWith("<")
        ? (trimmed.match(/^<([^>]*)>/u)?.[1] ?? trimmed)
        : trimmed.replace(/\s+(?:"[^"]*"|'[^']*')\s*$/u, "");
      if (isDangerousScheme(targetUrl)) {
        return label;
      }
      if (options.loopbackOrigin && targetUrl.startsWith(options.loopbackOrigin)) {
        return label;
      }
      return full;
    },
  );

  // Neutralize reference-style link definitions pointing to dangerous schemes or loopback origin.
  md = md.replace(/^[ \t]*\[[^\]]+\]:[ \t]*(.+)$/gmu, (line, rest: string) => {
    const token = rest.trim().split(/\s+/u)[0] ?? "";
    if (isDangerousScheme(token)) return "";
    if (options.loopbackOrigin && token.replace(/^<|>$/gu, "").startsWith(options.loopbackOrigin)) {
      return "";
    }
    return line;
  });

  // Strip autolinks using dangerous schemes: <javascript:...>, <vbscript:...>, <data:text/html,...>.
  md = md.replace(/<([^>\s]+)>/gu, (full, inner: string) => {
    if (isDangerousScheme(inner)) return "";
    if (options.loopbackOrigin && inner.startsWith(options.loopbackOrigin)) return "";
    return full;
  });

  // Neutralize residual inline HTML href/src attributes with dangerous schemes.
  md = md.replace(
    /\b(?:href|src)\s*=\s*(?:"([^"]*)"|'([^']*)')/giu,
    (full, dq: string | undefined, sq: string | undefined) => {
      const value = dq ?? sq ?? "";
      if (isDangerousScheme(value)) return "";
      if (options.loopbackOrigin && value.startsWith(options.loopbackOrigin)) return "";
      return full;
    },
  );

  // Remove any remaining leaked loopback origin URLs.
  if (options.loopbackOrigin) {
    const loopbackRe = new RegExp(
      `${escapeRegExp(options.loopbackOrigin)}(?:\\/[^\\s)>\\]]*)?`,
      "gu",
    );
    md = md.replace(loopbackRe, "");
  }

  // Normalize blank lines and trailing whitespace.
  md = md
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/u, ""))
    .join("\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();

  const capped = truncateUtf8Bytes(md, MAX_CLIP_MARKDOWN_BYTES);
  return { markdown: capped.text, truncated: capped.truncated };
}

export function isBareHttpUrl(rawText: string): boolean {
  const trimmed = rawText.trim();
  if (!trimmed || /\s/u.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") && Boolean(parsed.hostname)
    );
  } catch {
    return false;
  }
}

export function isHtmlBareUrlOnly(rawHtml: string): boolean {
  const withoutHead = rawHtml
    .replace(/<head\b[^>]*>[\s\S]*?<\/head\s*>/giu, "")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/giu, "")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/giu, "");
  if (/<(?:img|pre|code|table|blockquote|ul|ol)\b/iu.test(withoutHead)) {
    return false;
  }
  const plain = stripTagsToPlainText(withoutHead);
  return isBareHttpUrl(plain);
}

export function normalizePlainTextToMarkdown(rawText: string): {
  readonly markdown: string;
  readonly truncated: boolean;
} {
  return sanitizeClipMarkdown(rawText);
}

function fallbackHtmlToMarkdown(preprocessedHtml: string, fallbackText?: string): string {
  const bodyMatch = /<body\b[^>]*>([\s\S]*?)<\/body\s*>/iu.exec(preprocessedHtml);
  let text = bodyMatch?.[1] ?? preprocessedHtml;

  // Preserve basic block structure before stripping remaining tags.
  text = text
    .replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1\s*>/giu, (_m, level: string, inner: string) => {
      const clean = stripTagsToPlainText(inner);
      return clean ? `\n\n${"#".repeat(Number(level))} ${clean}\n\n` : "";
    })
    .replace(/<pre\b[^>]*>([\s\S]*?)<\/pre\s*>/giu, (_m, inner: string) => {
      const code = decodeBasicHtmlEntities(inner.replace(/<[^>]+>/gu, "")).trim();
      return code ? `\n\n\`\`\`\n${code}\n\`\`\`\n\n` : "";
    })
    .replace(/<blockquote\b[^>]*>([\s\S]*?)<\/blockquote\s*>/giu, (_m, inner: string) => {
      const clean = stripTagsToPlainText(inner);
      if (!clean) return "";
      const quoted = clean
        .split("\n")
        .map((line) => `> ${line}`)
        .join("\n");
      return `\n\n${quoted}\n\n`;
    })
    .replace(/<a\b([^>]*)>([\s\S]*?)<\/a\s*>/giu, (_m, attrs: string, inner: string) => {
      const label = stripTagsToPlainText(inner);
      const href = readTagAttribute(`<a ${attrs}>`, "href");
      if (href && /^https?:\/\//iu.test(href) && label) {
        return `[${label}](${href})`;
      }
      return label;
    })
    .replace(/<li\b[^>]*>/giu, "\n- ")
    .replace(/<br\s*\/?>/giu, "\n")
    .replace(/<\/(?:p|div|section|article|tr|li|ul|ol|header|footer|h[1-6])\s*>/giu, "\n\n")
    .replace(/<[^>]+>/gu, "");

  const decoded = decodeBasicHtmlEntities(text).trim();
  if (decoded.length > 0) return decoded;
  return fallbackText?.trim() ?? "";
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

function defaultRunFirecrawlHtmlCli(input: FirecrawlHtmlCliInput): Promise<FirecrawlCliOutput> {
  return new Promise<FirecrawlCliOutput>((resolve, reject) => {
    if (input.signal?.aborted) {
      reject(new SidecarError("cancelled", "网页剪藏已取消。", 400));
      return;
    }

    // oxlint-disable-next-line t3code/no-global-process-runtime -- standalone Node sidecar outside Effect runtime
    const detached = os.platform() !== "win32";
    const child = spawn(input.executable, [...input.args], {
      shell: false,
      detached,
      windowsHide: true,
      env: { ...input.env },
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
          // Already exited.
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

    const finishError = (error: unknown) => {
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
      finishError(new SidecarError("cancelled", "网页剪藏已取消。", 400));
    };
    input.signal?.addEventListener("abort", onAbort, { once: true });

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      killChild();
    }, input.timeoutMs);
    timeoutTimer.unref();

    child.stdout.on("data", (chunk: Buffer) => {
      if (settled) return;
      stdoutBytes += chunk.byteLength;
      if (stdoutBytes > MAX_CLI_STDOUT_BYTES) {
        killChild();
        finishError(new SidecarError("scrape_failed", "转换结果体积过大，超出单次剪藏限制。", 502));
        return;
      }
      stdoutChunks.push(chunk);
    });

    child.stderr.on("data", (chunk: Buffer) => {
      if (settled || stderrBytes >= MAX_CLI_STDERR_BYTES) return;
      const remaining = MAX_CLI_STDERR_BYTES - stderrBytes;
      const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
      stderrBytes += slice.byteLength;
      stderrChunks.push(slice);
    });

    child.once("error", (error: NodeJS.ErrnoException) => {
      finishError(error);
    });

    child.once("close", (code, signal) => {
      finishSuccess(code, signal);
    });
  });
}

function parseFirecrawlJson(stdout: string): unknown {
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

export async function convertHtmlToMarkdown(
  options: ConvertHtmlToMarkdownOptions,
): Promise<ConvertHtmlToMarkdownResult> {
  const mode: LibraryClipMode = options.mode === "full" ? "full" : "main";
  const timeoutMs = Math.max(
    1_000,
    Math.min(LOOPBACK_TIMEOUT_MS, options.timeoutMs ?? LOOPBACK_TIMEOUT_MS),
  );
  const preprocessedHtml = preprocessClipHtml(options.html, options.sourceUrl);
  const htmlBuffer = Buffer.from(preprocessedHtml, "utf8");
  const token = randomBytes(16).toString("hex");
  const expectedPath = `/${token}.html`;

  let served = false;
  const server = http.createServer((req, res) => {
    if (served || req.method !== "GET" || req.url !== expectedPath) {
      res.statusCode = 404;
      res.setHeader("connection", "close");
      res.end("Not Found");
      return;
    }
    served = true;
    res.statusCode = 200;
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.setHeader("content-length", String(htmlBuffer.byteLength));
    res.setHeader("cache-control", "no-store");
    res.setHeader("connection", "close");
    res.end(htmlBuffer, () => {
      server.close();
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new SidecarError("internal_error", "无法启动本地转换回环服务。", 500);
  }

  const loopbackOrigin = `http://127.0.0.1:${String(address.port)}`;
  const loopbackUrl = `${loopbackOrigin}${expectedPath}`;
  const closeServer = () => {
    try {
      server.close();
      server.closeAllConnections?.();
    } catch {
      // Ignore already closed server.
    }
  };

  const guardTimer = setTimeout(() => {
    closeServer();
  }, timeoutMs + 1_000);
  guardTimer.unref();

  let cliOutput: FirecrawlCliOutput | null = null;
  let cliError: unknown = null;

  try {
    const executable = options.resolveExecutable
      ? await options.resolveExecutable()
      : await resolveFirecrawlExecutable({
          executable: options.executable,
          homeDir: options.homeDir,
        });
    const args: string[] = [
      "scrape",
      "--browser",
      "never",
      "--format",
      "markdown,links",
      ...(mode === "full" ? ["--full-page"] : []),
      loopbackUrl,
    ];
    const runCli = options.runCli ?? defaultRunFirecrawlHtmlCli;
    cliOutput = await runCli({
      executable,
      args,
      env: {
        ...process.env,
        FIRECRAWL_CLOUD: "off",
      },
      timeoutMs,
      ...(options.signal ? { signal: options.signal } : {}),
    });
  } catch (error) {
    if (error instanceof SidecarError && error.code === "cancelled") {
      throw error;
    }
    cliError = error;
  } finally {
    clearTimeout(guardTimer);
    closeServer();
  }

  const fallbackTitle = extractHtmlTitleFallback(options.html);

  // Try parsing structured firecrawl-local output first.
  if (cliOutput && !cliOutput.timedOut && cliOutput.exitCode === 0) {
    const parsed = parseFirecrawlJson(cliOutput.stdout);
    if (isRecord(parsed) && parsed.success === true && isRecord(parsed.data)) {
      const rawMarkdown = typeof parsed.data.markdown === "string" ? parsed.data.markdown : "";
      const sanitized = sanitizeClipMarkdown(rawMarkdown, { loopbackOrigin });
      if (sanitized.markdown.length > 0) {
        const metadata = isRecord(parsed.data.metadata) ? parsed.data.metadata : {};
        const rawMetaTitle = readString(metadata, "title");
        const metaTitle = rawMetaTitle
          ? stripInvisibleWatermarkChars(rawMetaTitle).replace(/\s+/gu, " ").trim() || null
          : null;
        const links = Array.isArray(parsed.data.links)
          ? parsed.data.links.filter(
              (link): link is string =>
                typeof link === "string" &&
                !link.startsWith(loopbackOrigin) &&
                !isDangerousScheme(link),
            )
          : [];
        return {
          markdown: sanitized.markdown,
          title: metaTitle || fallbackTitle,
          links,
          warning: sanitized.truncated ? "正文内容超过 2 MiB 上限，已按上限截断。" : null,
          degraded: false,
        };
      }
    }
  }

  // Graceful degradation to built-in HTML-to-Markdown/text extractor when firecrawl-local fails or returns empty.
  const degradedRaw = fallbackHtmlToMarkdown(preprocessedHtml, options.fallbackText);
  const degradedSanitized = sanitizeClipMarkdown(degradedRaw, { loopbackOrigin });
  if (degradedSanitized.markdown.length === 0) {
    throw new SidecarError("clip_empty", "未能从剪藏内容中提取到有效正文。", 400);
  }

  const errnoCode =
    cliError && typeof cliError === "object" && "code" in cliError
      ? String((cliError as { code?: unknown }).code ?? "")
      : "";
  let warning: string;
  if (errnoCode === "ENOENT") {
    warning = "本机未检测到 firecrawl-local，已降级为基础正文提取。";
  } else if (cliOutput?.timedOut) {
    warning = "本地 HTML 转换超时，已降级为基础正文提取。";
  } else {
    warning = "正文智能提取返回异常或为空，已降级为基础正文提取。";
  }
  if (degradedSanitized.truncated) {
    warning = `${warning} 正文内容超过 2 MiB 上限，已按上限截断。`;
  }

  return {
    markdown: degradedSanitized.markdown,
    title: fallbackTitle,
    links: [],
    warning,
    degraded: true,
  };
}
