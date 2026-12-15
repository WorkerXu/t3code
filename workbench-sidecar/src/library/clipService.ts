import { createHash, randomUUID } from "node:crypto";
import type { Dirent } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

import { SidecarError } from "../errors.ts";
import type { FirecrawlService } from "../firecrawl/service.ts";
import { defaultCrawlFolderForUrl, escapeYamlString, safeTitleFileName } from "./crawlService.ts";
import {
  convertHtmlToMarkdown,
  extractHtmlTitleFallback,
  isBareHttpUrl,
  isHtmlBareUrlOnly,
  normalizePlainTextToMarkdown,
  stripInvisibleWatermarkChars,
  type FirecrawlHtmlCliRunner,
  type LibraryClipMode,
} from "./firecrawlHtml.ts";
import type { LibraryIndexEngine } from "./hindsightLibraryEngine.ts";
import {
  LibraryStorage,
  getLibraryMediaCategory,
  getLibraryMimeType,
  validateLibraryRelativePath,
} from "./storage.ts";
import type { LibraryEntry } from "./types.ts";

export const MAX_CLIP_HTML_BYTES = 4 * 1024 * 1024;
export const MAX_CLIP_TEXT_BYTES = 2 * 1024 * 1024;
export const MAX_CLIP_PREVIEW_ENTRIES = 32;
export const CLIP_PREVIEW_TTL_MS = 10 * 60_000;
const FRONTMATTER_SNIFF_BYTES = 2 * 1024;
const MAX_URL_LENGTH = 2_048;
const MAX_TITLE_LENGTH = 200;

export type LibraryClipSource = "paste" | "bookmarklet" | "userscript";
export type LibraryClipConflictStrategy = "overwrite" | "save_as_new";

export interface LibraryClipConflict {
  readonly existingPath: string;
  readonly existingTitle: string;
  readonly sameContent: boolean;
}

export interface LibraryClipCaptureInput {
  readonly source: LibraryClipSource;
  readonly url?: string | undefined;
  readonly title?: string | undefined;
  readonly html?: string | undefined;
  readonly text?: string | undefined;
  readonly folder?: string | undefined;
  readonly mode?: LibraryClipMode | undefined;
  readonly selectionOnly?: boolean | undefined;
  readonly postsCaptured?: number | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface LibraryClipCaptureResult {
  readonly captureId: string;
  readonly title: string;
  readonly sourceUrl: string | null;
  readonly capturedUrl: string | null;
  readonly folder: string;
  readonly fileName: string;
  readonly markdown: string;
  readonly charCount: number;
  readonly mode: LibraryClipMode;
  readonly selectionOnly: boolean;
  readonly postsCaptured: number | null;
  readonly conflict: LibraryClipConflict | null;
  readonly warning: string | null;
}

export interface LibraryClipCommitInput {
  readonly captureId: string;
  readonly folder?: string | undefined;
  readonly title?: string | undefined;
  readonly onConflict?: LibraryClipConflictStrategy | undefined;
}

export interface LibraryClipCommitResult {
  readonly ok: true;
  readonly entry: LibraryEntry;
  readonly skipped: boolean;
  readonly overwritten: boolean;
  readonly indexTriggered: boolean;
}

export interface LibraryClipServiceOptions {
  readonly storage: LibraryStorage;
  readonly runner: Pick<LibraryIndexEngine, "triggerIndex">;
  readonly firecrawl?: Pick<FirecrawlService, "resolveExecutable"> | undefined;
  readonly runHtmlCli?: FirecrawlHtmlCliRunner | undefined;
  readonly now?: (() => number) | undefined;
  readonly previewTtlMs?: number | undefined;
  readonly maxPreviewEntries?: number | undefined;
}

const TRACKING_QUERY_PARAMS: ReadonlySet<string> = new Set([
  "fbclid",
  "gclid",
  "dclid",
  "msclkid",
  "yclid",
  "mc_cid",
  "mc_eid",
  "spm",
  "igshid",
  "_hsenc",
  "_hsmi",
  "mkt_tok",
]);

const KNOWN_SITE_SUFFIXES: readonly string[] = [
  "LINUX DO",
  "LINUX.DO",
  "知乎",
  "知乎专栏",
  "掘金",
  "稀土掘金",
  "博客园",
  "CSDN博客",
  "CSDN",
  "SegmentFault 思否",
  "SegmentFault",
  "思否",
  "GitHub",
  "V2EX",
  "少数派",
  "微信公众号",
  "微信公众平台",
  "Medium",
  "Substack",
  "Reddit",
  "Stack Overflow",
  "Hacker News",
  "Discourse",
  "钉钉文档",
];

function isTrackingParam(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.startsWith("utm_") || TRACKING_QUERY_PARAMS.has(lower);
}

export function normalizeClipUrl(rawUrl: string): {
  readonly parsed: URL;
  readonly capturedUrl: string;
  readonly sourceUrl: string;
} {
  const trimmed = rawUrl.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_URL_LENGTH ||
    /[\u0000-\u001f\u007f]/u.test(trimmed)
  ) {
    throw new SidecarError("invalid_url", "来源网址必须是有效的 http 或 https 链接。", 400);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new SidecarError("invalid_url", "来源网址必须是有效的 http 或 https 链接。", 400);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new SidecarError("invalid_url", "来源网址仅支持 http 或 https 协议。", 400);
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new SidecarError("invalid_url", "出于安全限制，来源网址不能包含账号密码。", 400);
  }
  if (!parsed.hostname) {
    throw new SidecarError("invalid_url", "来源网址缺少有效主机名。", 400);
  }

  const capturedUrl = parsed.toString();
  const canonical = new URL(capturedUrl);
  canonical.hash = "";

  const keptParams: Array<readonly [string, string]> = [];
  for (const [key, value] of canonical.searchParams.entries()) {
    if (!isTrackingParam(key)) {
      keptParams.push([key, value]);
    }
  }
  keptParams.sort(
    ([aKey, aVal], [bKey, bVal]) => aKey.localeCompare(bKey) || aVal.localeCompare(bVal),
  );
  canonical.search = "";
  for (const [key, value] of keptParams) {
    canonical.searchParams.append(key, value);
  }

  // Discourse topic post permalink normalization:
  // /t/<slug>/<topicId>/<postNumber> -> /t/<slug>/<topicId>
  // /t/<topicId>/<postNumber> -> /t/<topicId>
  let pathname = canonical.pathname;
  const discourseSlugMatch = /^(\/t\/[^/]+\/\d+)\/\d+\/?$/u.exec(pathname);
  const discourseShortMatch = /^(\/t\/\d+)\/\d+\/?$/u.exec(pathname);
  if (discourseSlugMatch) {
    pathname = discourseSlugMatch[1]!;
  } else if (discourseShortMatch) {
    pathname = discourseShortMatch[1]!;
  } else if (pathname.length > 1) {
    pathname = pathname.replace(/\/+$/u, "");
  }
  canonical.pathname = pathname || "/";

  return {
    parsed,
    capturedUrl,
    sourceUrl: canonical.toString(),
  };
}

function tryNormalizeUrlSilent(rawUrl: string | null | undefined): string | null {
  if (!rawUrl) return null;
  try {
    return normalizeClipUrl(rawUrl).sourceUrl;
  } catch {
    return null;
  }
}

function normalizeTitleText(raw: string): string {
  return stripInvisibleWatermarkChars(raw)
    .replace(/[\u0000-\u001f\u007f]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, MAX_TITLE_LENGTH);
}

function extractFirstMarkdownHeading(markdown: string): string | null {
  const match = /^#\s+(.+)$/mu.exec(markdown);
  if (!match?.[1]) return null;
  const cleaned = normalizeTitleText(match[1].replace(/\[([^\]]+)\]\([^)]*\)/gu, "$1"));
  return cleaned.length > 0 ? cleaned : null;
}

export function stripSiteSuffixForFileName(title: string, parsedUrl?: URL | null): string {
  const normalized = normalizeTitleText(title);
  if (!normalized) return normalized;

  const sepRe = /\s+(?:-|–|—|\||·)\s+([^|·—–-]+)$/u;
  const match = sepRe.exec(normalized);
  if (!match) return normalized;

  const prefix = normalized.slice(0, match.index).trim();
  const suffix = match[1]!.trim();
  if (prefix.length < 2) return normalized;

  const suffixLower = suffix.toLowerCase();
  for (const known of KNOWN_SITE_SUFFIXES) {
    if (suffixLower === known.toLowerCase()) {
      return prefix;
    }
  }

  if (parsedUrl) {
    const host = parsedUrl.hostname.toLowerCase().replace(/^www\./u, "");
    const hostWords = host.replace(/\./gu, " ");
    const hostHead = host.split(".")[0] ?? "";
    if (
      suffixLower === host ||
      suffixLower === hostWords ||
      (hostHead.length >= 3 && suffixLower === hostHead)
    ) {
      return prefix;
    }
  }

  return normalized;
}

function decodeYamlScalar(rawValue: string): string {
  const trimmed = rawValue.trim();
  if (trimmed.length === 0) return "";
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === "string") return parsed;
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/''/gu, "'");
  }
  return trimmed;
}

function parseFrontmatterHead(headText: string): {
  readonly title: string | null;
  readonly sourceUrl: string | null;
  readonly contentSha256: string | null;
} | null {
  const normalized = headText.replace(/\r\n?/gu, "\n");
  if (!normalized.startsWith("---\n")) return null;
  const closeIdx = normalized.indexOf("\n---", 4);
  const block = closeIdx === -1 ? normalized.slice(4) : normalized.slice(4, closeIdx);
  let title: string | null = null;
  let sourceUrl: string | null = null;
  let contentSha256: string | null = null;

  for (const line of block.split("\n")) {
    const colonIdx = line.indexOf(":");
    if (colonIdx <= 0) continue;
    const key = line.slice(0, colonIdx).trim();
    const rawVal = line.slice(colonIdx + 1);
    if (key === "title") {
      title = decodeYamlScalar(rawVal) || null;
    } else if (key === "source_url") {
      sourceUrl = decodeYamlScalar(rawVal) || null;
    } else if (key === "content_sha256") {
      contentSha256 = decodeYamlScalar(rawVal) || null;
    }
  }

  if (!sourceUrl && !title && !contentSha256) return null;
  return { title, sourceUrl, contentSha256 };
}

async function readHeadUtf8(filePath: string, limitBytes: number): Promise<string | null> {
  let handle: fs.FileHandle | null = null;
  try {
    handle = await fs.open(filePath, "r");
    const buf = Buffer.alloc(limitBytes);
    const { bytesRead } = await handle.read(buf, 0, limitBytes, 0);
    return buf.subarray(0, bytesRead).toString("utf8");
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

function formatClipDocumentMarkdown(input: {
  readonly title: string;
  readonly sourceUrl: string | null;
  readonly capturedUrl: string | null;
  readonly fetchedAtIso: string;
  readonly captureMethod: LibraryClipSource;
  readonly contentSha256: string;
  readonly postsCaptured: number | null;
  readonly bodyMarkdown: string;
}): string {
  const lines: string[] = [
    "---",
    `title: ${escapeYamlString(input.title)}`,
    ...(input.sourceUrl ? [`source_url: ${escapeYamlString(input.sourceUrl)}`] : []),
    `content_sha256: ${escapeYamlString(input.contentSha256)}`,
    `fetched_at: ${escapeYamlString(input.fetchedAtIso)}`,
    `capture_method: ${escapeYamlString(input.captureMethod)}`,
    "trust: web-untrusted",
    ...(input.postsCaptured !== null && input.postsCaptured > 0
      ? [`posts_captured: ${String(input.postsCaptured)}`]
      : []),
    ...(input.capturedUrl ? [`captured_url: ${escapeYamlString(input.capturedUrl)}`] : []),
    "---",
    "",
  ];

  const body = input.bodyMarkdown.trim();
  const hasTopHeading = /^#\s+/u.test(body);
  if (!hasTopHeading && input.title.trim().length > 0) {
    lines.push(`# ${input.title.trim()}`, "");
  }
  lines.push(body, "");
  return lines.join("\n");
}

interface CachedClipPreview {
  readonly captureId: string;
  readonly source: LibraryClipSource;
  readonly title: string;
  readonly sourceUrl: string | null;
  readonly capturedUrl: string | null;
  readonly parsedUrl: URL | null;
  readonly folder: string;
  readonly fileName: string;
  readonly markdown: string;
  readonly contentSha256: string;
  readonly mode: LibraryClipMode;
  readonly selectionOnly: boolean;
  readonly postsCaptured: number | null;
  readonly createdAt: number;
}

export class LibraryClipService {
  readonly #storage: LibraryStorage;
  readonly #runner: Pick<LibraryIndexEngine, "triggerIndex">;
  readonly #firecrawl: Pick<FirecrawlService, "resolveExecutable"> | undefined;
  readonly #runHtmlCli: FirecrawlHtmlCliRunner | undefined;
  readonly #now: () => number;
  readonly #previewTtlMs: number;
  readonly #maxPreviewEntries: number;
  readonly #previews = new Map<string, CachedClipPreview>();

  constructor(options: LibraryClipServiceOptions) {
    this.#storage = options.storage;
    this.#runner = options.runner;
    this.#firecrawl = options.firecrawl;
    this.#runHtmlCli = options.runHtmlCli;
    this.#now = options.now ?? Date.now;
    this.#previewTtlMs = options.previewTtlMs ?? CLIP_PREVIEW_TTL_MS;
    this.#maxPreviewEntries = Math.max(1, options.maxPreviewEntries ?? MAX_CLIP_PREVIEW_ENTRIES);
  }

  async capture(input: LibraryClipCaptureInput): Promise<LibraryClipCaptureResult> {
    if (
      input.source !== "paste" &&
      input.source !== "bookmarklet" &&
      input.source !== "userscript"
    ) {
      throw new SidecarError(
        "invalid_request",
        '"source" must be "paste", "bookmarklet", or "userscript".',
        400,
      );
    }
    const mode: LibraryClipMode =
      input.mode === undefined
        ? "main"
        : input.mode === "main" || input.mode === "full"
          ? input.mode
          : (() => {
              throw new SidecarError("invalid_request", '"mode" must be "main" or "full".', 400);
            })();
    const selectionOnly = input.selectionOnly === true;

    let postsCaptured: number | null = null;
    if (input.postsCaptured !== undefined) {
      if (
        typeof input.postsCaptured !== "number" ||
        !Number.isInteger(input.postsCaptured) ||
        input.postsCaptured < 0 ||
        input.postsCaptured > 10_000
      ) {
        throw new SidecarError(
          "invalid_request",
          '"postsCaptured" must be a non-negative integer.',
          400,
        );
      }
      postsCaptured = input.postsCaptured > 0 ? input.postsCaptured : null;
    }

    const rawHtml = typeof input.html === "string" ? input.html : "";
    const rawText = typeof input.text === "string" ? input.text : "";

    if (rawHtml.length > 0 && Buffer.byteLength(rawHtml, "utf8") > MAX_CLIP_HTML_BYTES) {
      throw new SidecarError("payload_too_large", "剪藏网页 HTML 体积超出 4 MiB 上限。", 413);
    }
    if (rawText.length > 0 && Buffer.byteLength(rawText, "utf8") > MAX_CLIP_TEXT_BYTES) {
      throw new SidecarError("payload_too_large", "剪藏纯文本体积超出 2 MiB 上限。", 413);
    }

    const hasHtml = rawHtml.trim().length > 0;
    const hasText = rawText.trim().length > 0;
    if (!hasHtml && !hasText) {
      throw new SidecarError("clip_empty", "剪藏内容为空，请先复制网页正文后再粘贴。", 400);
    }

    if (!hasHtml && isBareHttpUrl(rawText)) {
      throw new SidecarError(
        "clip_url_only",
        "检测到只粘贴了网页链接而无正文内容，请复制网页正文后粘贴，或改用「抓取入库」。",
        400,
      );
    }
    if (hasHtml && isHtmlBareUrlOnly(rawHtml)) {
      throw new SidecarError(
        "clip_url_only",
        "检测到只粘贴了网页链接而无正文内容，请复制网页正文后粘贴，或改用「抓取入库」。",
        400,
      );
    }

    const urlInfo =
      typeof input.url === "string" && input.url.trim().length > 0
        ? normalizeClipUrl(input.url)
        : null;

    let markdown: string;
    let detectedTitle: string | null = null;
    let warning: string | null = null;

    if (hasHtml) {
      const converted = await convertHtmlToMarkdown({
        html: rawHtml,
        fallbackText: hasText ? rawText : undefined,
        sourceUrl: urlInfo?.capturedUrl ?? null,
        mode,
        resolveExecutable: this.#firecrawl ? () => this.#firecrawl!.resolveExecutable() : undefined,
        runCli: this.#runHtmlCli,
        signal: input.signal,
      });
      markdown = converted.markdown;
      detectedTitle = converted.title ?? extractHtmlTitleFallback(rawHtml);
      warning = converted.warning;
    } else {
      const normalized = normalizePlainTextToMarkdown(rawText);
      markdown = normalized.markdown;
      warning = normalized.truncated ? "正文内容超过 2 MiB 上限，已按上限截断。" : null;
    }

    if (markdown.trim().length === 0) {
      throw new SidecarError("clip_empty", "未能从剪藏内容中提取到有效正文。", 400);
    }

    const explicitTitle = typeof input.title === "string" ? normalizeTitleText(input.title) : "";
    const urlFallbackTitle = urlInfo
      ? normalizeTitleText(
          `${urlInfo.parsed.hostname}${urlInfo.parsed.pathname === "/" ? "" : urlInfo.parsed.pathname}`,
        )
      : "";
    const title =
      explicitTitle ||
      (detectedTitle ? normalizeTitleText(detectedTitle) : "") ||
      extractFirstMarkdownHeading(markdown) ||
      urlFallbackTitle ||
      "网页剪藏";

    const explicitFolder =
      typeof input.folder === "string" && input.folder.trim().length > 0
        ? validateLibraryRelativePath(input.folder, { allowEmpty: true })
        : "";
    const folder = explicitFolder || (urlInfo ? defaultCrawlFolderForUrl(urlInfo.parsed) : "");

    const strippedTitle = stripSiteSuffixForFileName(title, urlInfo?.parsed ?? null);
    const fileName = safeTitleFileName(strippedTitle, urlInfo?.parsed ?? null);
    const contentSha256 = createHash("sha256").update(markdown, "utf8").digest("hex");

    const conflict = urlInfo
      ? await this.#findConflictInFolder(folder, urlInfo.sourceUrl, contentSha256)
      : null;

    const captureId = randomUUID();
    this.#storePreview({
      captureId,
      source: input.source,
      title,
      sourceUrl: urlInfo?.sourceUrl ?? null,
      capturedUrl: urlInfo?.capturedUrl ?? null,
      parsedUrl: urlInfo?.parsed ?? null,
      folder,
      fileName,
      markdown,
      contentSha256,
      mode,
      selectionOnly,
      postsCaptured,
      createdAt: this.#now(),
    });

    return {
      captureId,
      title,
      sourceUrl: urlInfo?.sourceUrl ?? null,
      capturedUrl: urlInfo?.capturedUrl ?? null,
      folder,
      fileName,
      markdown,
      charCount: markdown.length,
      mode,
      selectionOnly,
      postsCaptured,
      conflict,
      warning,
    };
  }

  async commit(input: LibraryClipCommitInput): Promise<LibraryClipCommitResult> {
    this.#pruneExpired();
    const captureId = typeof input.captureId === "string" ? input.captureId.trim() : "";
    if (!captureId) {
      throw new SidecarError("invalid_request", '"captureId" is required.', 400);
    }

    const cached = this.#previews.get(captureId);
    if (!cached || this.#now() - cached.createdAt >= this.#previewTtlMs) {
      this.#previews.delete(captureId);
      throw new SidecarError("clip_expired", "剪藏预览已过期，请重新粘贴或再次点击书签剪藏。", 404);
    }

    if (
      input.onConflict !== undefined &&
      input.onConflict !== "overwrite" &&
      input.onConflict !== "save_as_new"
    ) {
      throw new SidecarError(
        "invalid_request",
        '"onConflict" must be "overwrite" or "save_as_new".',
        400,
      );
    }

    const finalFolder =
      input.folder !== undefined
        ? validateLibraryRelativePath(input.folder, { allowEmpty: true })
        : cached.folder;
    const normalizedCommitTitle =
      typeof input.title === "string" ? normalizeTitleText(input.title) : "";
    const finalTitle = normalizedCommitTitle || cached.title;

    const conflict = cached.sourceUrl
      ? await this.#findConflictInFolder(finalFolder, cached.sourceUrl, cached.contentSha256)
      : null;

    if (conflict && conflict.sameContent && input.onConflict !== "save_as_new") {
      const existingEntry = await this.#statExistingEntry(conflict.existingPath);
      this.#previews.delete(captureId);
      return {
        ok: true,
        entry: existingEntry,
        skipped: true,
        overwritten: false,
        indexTriggered: false,
      };
    }

    const fullMarkdown = formatClipDocumentMarkdown({
      title: finalTitle,
      sourceUrl: cached.sourceUrl,
      capturedUrl: cached.capturedUrl,
      fetchedAtIso: new Date(this.#now()).toISOString(),
      captureMethod: cached.source,
      contentSha256: cached.contentSha256,
      postsCaptured: cached.postsCaptured,
      bodyMarkdown: cached.markdown,
    });

    if (conflict && input.onConflict === "overwrite") {
      const entry = await this.#storage.overwriteTextFile(conflict.existingPath, fullMarkdown);
      this.#previews.delete(captureId);
      void this.#runner.triggerIndex().catch(() => undefined);
      return {
        ok: true,
        entry,
        skipped: false,
        overwritten: true,
        indexTriggered: true,
      };
    }

    const strippedTitle = stripSiteSuffixForFileName(finalTitle, cached.parsedUrl);
    const fileName = safeTitleFileName(strippedTitle, cached.parsedUrl);
    const saved = await this.#storage.saveTextFile({
      fileName,
      content: fullMarkdown,
      folder: finalFolder,
      overwrite: false,
    });
    this.#previews.delete(captureId);
    void this.#runner.triggerIndex().catch(() => undefined);
    return {
      ok: true,
      entry: saved.file,
      skipped: false,
      overwritten: false,
      indexTriggered: true,
    };
  }

  #pruneExpired(): void {
    const now = this.#now();
    for (const [id, item] of this.#previews.entries()) {
      if (now - item.createdAt >= this.#previewTtlMs) {
        this.#previews.delete(id);
      }
    }
  }

  #storePreview(entry: CachedClipPreview): void {
    this.#pruneExpired();
    while (this.#previews.size >= this.#maxPreviewEntries) {
      const oldestKey = this.#previews.keys().next().value;
      if (oldestKey === undefined) break;
      this.#previews.delete(oldestKey);
    }
    this.#previews.set(entry.captureId, entry);
  }

  async #findConflictInFolder(
    folder: string,
    normalizedSourceUrl: string,
    contentSha256: string,
  ): Promise<LibraryClipConflict | null> {
    const { relPath, absPath } = await this.#storage.resolveSafePath(folder, { allowEmpty: true });
    let dirents: Dirent[];
    try {
      const stat = await fs.lstat(absPath);
      if (stat.isSymbolicLink() || !stat.isDirectory()) return null;
      dirents = await fs.readdir(absPath, { withFileTypes: true });
    } catch {
      return null;
    }

    let bestMatch: {
      readonly conflict: LibraryClipConflict;
      readonly mtimeMs: number;
    } | null = null;

    for (const dirent of dirents) {
      if (dirent.name.startsWith(".") || dirent.isSymbolicLink() || !dirent.isFile()) continue;
      if (!dirent.name.toLowerCase().endsWith(".md")) continue;
      const childAbs = path.join(absPath, dirent.name);
      const head = await readHeadUtf8(childAbs, FRONTMATTER_SNIFF_BYTES);
      if (!head) continue;
      const fm = parseFrontmatterHead(head);
      if (!fm?.sourceUrl) continue;
      const existingNormalized = tryNormalizeUrlSilent(fm.sourceUrl);
      if (existingNormalized !== normalizedSourceUrl) continue;

      const stat = await fs.stat(childAbs).catch(() => null);
      const mtimeMs = stat?.mtimeMs ?? 0;
      const existingPath = relPath ? `${relPath}/${dirent.name}` : dirent.name;
      const sameContent = fm.contentSha256 !== null && fm.contentSha256 === contentSha256;
      const candidate: LibraryClipConflict = {
        existingPath,
        existingTitle: fm.title || dirent.name,
        sameContent,
      };

      if (
        bestMatch === null ||
        (candidate.sameContent && !bestMatch.conflict.sameContent) ||
        (candidate.sameContent === bestMatch.conflict.sameContent && mtimeMs > bestMatch.mtimeMs)
      ) {
        bestMatch = { conflict: candidate, mtimeMs };
      }
    }

    return bestMatch?.conflict ?? null;
  }

  async #statExistingEntry(relPath: string): Promise<LibraryEntry> {
    const { relPath: safeRel, absPath } = await this.#storage.resolveSafePath(relPath, {
      allowEmpty: false,
    });
    const stat = await fs.stat(absPath);
    const name = path.posix.basename(safeRel);
    const dir = path.posix.dirname(safeRel);
    const ext = path.posix.extname(name).toLowerCase();
    return {
      kind: "file",
      name,
      path: safeRel,
      parentPath: dir === "." ? "" : dir,
      sizeBytes: stat.size,
      mtimeMs: stat.mtimeMs,
      ext,
      mediaType: getLibraryMediaCategory(ext) ?? "text",
      mimeType: getLibraryMimeType(ext),
    };
  }
}
