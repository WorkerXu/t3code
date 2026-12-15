import path from "node:path";

import { SidecarError } from "../errors.ts";
import { encodeMentionItem, type MentionInput } from "../shared/mentions.ts";
import { isRecord } from "../util.ts";
import { LibraryStorage, validateLibraryRelativePath } from "./storage.ts";
import {
  LIBRARY_MEDIA_CATEGORIES,
  type ExpandedLibraryMentionBlock,
  type LibraryMediaCategory,
  type LibraryMentionPayload,
} from "./types.ts";

export const LIBRARY_MENTION_PREFIX = "lib";
export const LIBRARY_MENTION_MAX_ITEM_ID_LENGTH = 2_048;
export const LIBRARY_MENTION_MAX_FILE_CHARS = 48_000;
export const LIBRARY_MENTION_MAX_ITEMS = 8;

const SNIPPET_CONTEXT_PADDING_LINES = 2;
const MAX_PASSAGE_SNIPPET_ENCODE_CHARS = 400;
const MAX_PASSAGE_SNIPPET_DECODE_CHARS = 600;

function isLibraryMediaCategory(value: unknown): value is LibraryMediaCategory {
  return (
    typeof value === "string" && (LIBRARY_MEDIA_CATEGORIES as readonly string[]).includes(value)
  );
}

function formatMediaCategoryLabel(mediaType: LibraryMediaCategory): string {
  switch (mediaType) {
    case "document":
      return "文档";
    case "image":
      return "图片";
    case "audio":
      return "音频";
    case "video":
      return "视频";
    case "text":
      return "文本";
  }
}

function formatBytesHuman(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${String(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatLibraryTimeMs(ms: number): string {
  const safeSeconds = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(safeSeconds / 3600);
  const minutes = Math.floor((safeSeconds % 3600) / 60);
  const seconds = safeSeconds % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return hours > 0
    ? `${String(hours)}:${pad(minutes)}:${pad(seconds)}`
    : `${pad(minutes)}:${pad(seconds)}`;
}

export function formatLibraryTimeRangeMs(
  startMs: number | null | undefined,
  endMs: number | null | undefined,
): string | null {
  if (typeof startMs === "number" && Number.isFinite(startMs) && startMs >= 0) {
    if (typeof endMs === "number" && Number.isFinite(endMs) && endMs >= startMs) {
      return `${formatLibraryTimeMs(startMs)}–${formatLibraryTimeMs(endMs)}`;
    }
    return formatLibraryTimeMs(startMs);
  }
  if (typeof endMs === "number" && Number.isFinite(endMs) && endMs >= 0) {
    return `00:00–${formatLibraryTimeMs(endMs)}`;
  }
  return null;
}

export function encodeLibraryMentionItemId(payload: LibraryMentionPayload): string {
  if (payload.kind === "snippet") {
    return encodeMentionItem(LIBRARY_MENTION_PREFIX, {
      kind: "snippet",
      path: payload.path,
      startLine: payload.startLine,
      endLine: payload.endLine,
      ...(payload.heading ? { heading: payload.heading } : {}),
    });
  }
  if (payload.kind === "passage") {
    const snippet =
      typeof payload.snippet === "string" && payload.snippet.trim().length > 0
        ? payload.snippet.trim().slice(0, MAX_PASSAGE_SNIPPET_ENCODE_CHARS)
        : undefined;
    return encodeMentionItem(LIBRARY_MENTION_PREFIX, {
      kind: "passage",
      path: payload.path,
      ...(payload.mediaType ? { mediaType: payload.mediaType } : {}),
      ...(payload.documentId ? { documentId: payload.documentId } : {}),
      ...(typeof payload.passageIndex === "number" ? { passageIndex: payload.passageIndex } : {}),
      ...(typeof payload.page === "number" ? { page: payload.page } : {}),
      ...(typeof payload.startMs === "number" ? { startMs: payload.startMs } : {}),
      ...(typeof payload.endMs === "number" ? { endMs: payload.endMs } : {}),
      ...(snippet ? { snippet } : {}),
    });
  }
  return encodeMentionItem(LIBRARY_MENTION_PREFIX, {
    kind: "file",
    path: payload.path,
  });
}

export function decodeLibraryMentionItemId(itemId: string): LibraryMentionPayload {
  if (
    typeof itemId !== "string" ||
    itemId.length === 0 ||
    itemId.length > LIBRARY_MENTION_MAX_ITEM_ID_LENGTH ||
    !itemId.startsWith(`${LIBRARY_MENTION_PREFIX}:`)
  ) {
    throw new SidecarError("invalid_mention_item", "无效的本地资料引用标识。", 400);
  }
  const encoded = itemId.slice(LIBRARY_MENTION_PREFIX.length + 1);
  if (!/^[A-Za-z0-9_-]+$/u.test(encoded)) {
    throw new SidecarError("invalid_mention_item", "本地资料引用编码格式无效。", 400);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
  } catch {
    throw new SidecarError("invalid_mention_item", "本地资料引用内容解析失败。", 400);
  }
  if (!isRecord(parsed)) {
    throw new SidecarError("invalid_mention_item", "本地资料引用数据结构无效。", 400);
  }

  const kind = parsed.kind;
  const rawPath = parsed.path;
  if (typeof rawPath !== "string" || rawPath.trim().length === 0) {
    throw new SidecarError("invalid_mention_item", "本地资料引用缺少有效路径。", 400);
  }
  const safePath = validateLibraryRelativePath(rawPath, { allowEmpty: false });

  if (kind === "file") {
    return { kind: "file", path: safePath };
  }

  if (kind === "snippet") {
    const startLine = parsed.startLine;
    const endLine = parsed.endLine;
    if (
      typeof startLine !== "number" ||
      !Number.isInteger(startLine) ||
      startLine < 1 ||
      typeof endLine !== "number" ||
      !Number.isInteger(endLine) ||
      endLine < startLine
    ) {
      throw new SidecarError("invalid_mention_item", "本地资料片段引用缺少有效行号范围。", 400);
    }
    const heading =
      typeof parsed.heading === "string" && parsed.heading.trim().length > 0
        ? parsed.heading
            .replace(/[\u0000-\u001f\u007f]+/gu, " ")
            .trim()
            .slice(0, 200)
        : undefined;
    return {
      kind: "snippet",
      path: safePath,
      startLine,
      endLine,
      ...(heading ? { heading } : {}),
    };
  }

  if (kind === "passage") {
    const mediaType = isLibraryMediaCategory(parsed.mediaType) ? parsed.mediaType : undefined;
    const documentId =
      typeof parsed.documentId === "string" &&
      parsed.documentId.trim().length > 0 &&
      parsed.documentId.length <= 128 &&
      /^[A-Za-z0-9._:-]+$/u.test(parsed.documentId.trim())
        ? parsed.documentId.trim()
        : undefined;
    const passageIndex =
      typeof parsed.passageIndex === "number" &&
      Number.isInteger(parsed.passageIndex) &&
      parsed.passageIndex >= 0
        ? parsed.passageIndex
        : undefined;
    const page =
      typeof parsed.page === "number" && Number.isInteger(parsed.page) && parsed.page >= 1
        ? parsed.page
        : null;
    const startMs =
      typeof parsed.startMs === "number" && Number.isFinite(parsed.startMs) && parsed.startMs >= 0
        ? Math.round(parsed.startMs)
        : null;
    const endMs =
      typeof parsed.endMs === "number" && Number.isFinite(parsed.endMs) && parsed.endMs >= 0
        ? Math.round(parsed.endMs)
        : null;
    const snippet =
      typeof parsed.snippet === "string" && parsed.snippet.trim().length > 0
        ? parsed.snippet
            .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]+/gu, " ")
            .trim()
            .slice(0, MAX_PASSAGE_SNIPPET_DECODE_CHARS)
        : undefined;
    return {
      kind: "passage",
      path: safePath,
      ...(mediaType ? { mediaType } : {}),
      ...(documentId ? { documentId } : {}),
      ...(passageIndex !== undefined ? { passageIndex } : {}),
      ...(page !== null ? { page } : {}),
      ...(startMs !== null ? { startMs } : {}),
      ...(endMs !== null ? { endMs } : {}),
      ...(snippet ? { snippet } : {}),
    };
  }

  throw new SidecarError("invalid_mention_item", "不支持的本地资料引用类型。", 400);
}

function safeMentionAttachmentSlug(fileName: string): string {
  const withoutMd = fileName.replace(/\.md$/iu, "");
  const cleaned = withoutMd
    .replace(/[^a-zA-Z0-9._\u4e00-\u9fff-]+/gu, "-")
    .replace(/-+/gu, "-")
    .replace(/^[-.]+|[-.]+$/gu, "")
    .slice(0, 64);
  return cleaned || "document";
}

function formatSnippetBlock(input: {
  readonly fileName: string;
  readonly path: string;
  readonly absPath: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly heading?: string;
  readonly fileText: string;
}): ExpandedLibraryMentionBlock {
  const allLines = input.fileText.split(/\r?\n/u);
  const totalLines = allLines.length;
  const from = Math.max(1, input.startLine - SNIPPET_CONTEXT_PADDING_LINES);
  const clampedFrom = totalLines > 0 ? Math.min(from, totalLines) : 1;
  const clampedTo =
    totalLines > 0
      ? Math.min(totalLines, Math.max(clampedFrom, input.endLine + SNIPPET_CONTEXT_PADDING_LINES))
      : 0;
  const excerpt =
    clampedTo >= clampedFrom ? allLines.slice(clampedFrom - 1, clampedTo).join("\n") : "";
  const rangeLabel =
    clampedTo >= clampedFrom
      ? clampedFrom === clampedTo
        ? `L${String(clampedFrom)}`
        : `L${String(clampedFrom)}-L${String(clampedTo)}`
      : `L${String(input.startLine)}-L${String(input.endLine)}`;

  const headerLines = [
    `# 本地资料 · ${input.fileName}`,
    `- 路径：${input.path}`,
    `- 本地绝对路径：${input.absPath}`,
    ...(input.heading ? [`- 章节：${input.heading}`] : []),
    `- 行号：${rangeLabel}`,
  ];
  const text = `${headerLines.join("\n")}\n\n${excerpt}`;
  const title = input.heading
    ? `${input.fileName} · ${input.heading}`
    : `${input.fileName} (${rangeLabel})`;

  return {
    sourceId: "library",
    delivery: "attachment",
    filename: `library-${safeMentionAttachmentSlug(input.fileName)}.md`,
    text,
    title,
  };
}

function formatFileBlock(input: {
  readonly fileName: string;
  readonly path: string;
  readonly absPath: string;
  readonly fileText: string;
}): ExpandedLibraryMentionBlock {
  const truncated = input.fileText.length > LIBRARY_MENTION_MAX_FILE_CHARS;
  const body = truncated
    ? `${input.fileText.slice(0, LIBRARY_MENTION_MAX_FILE_CHARS).trimEnd()}\n\n…（文件内容较长，已按 48,000 字符上限截断）`
    : input.fileText;

  const headerLines = [
    `# 本地资料 · ${input.fileName}`,
    `- 路径：${input.path}`,
    `- 本地绝对路径：${input.absPath}`,
    ...(truncated ? ["- 说明：文件内容超过 48,000 字符，已按上限截断。"] : []),
  ];

  return {
    sourceId: "library",
    delivery: "attachment",
    filename: `library-${safeMentionAttachmentSlug(input.fileName)}.md`,
    text: `${headerLines.join("\n")}\n\n${body}`,
    title: input.fileName,
  };
}

function formatArchifyBlueprintBlock(input: {
  readonly fileName: string;
  readonly path: string;
  readonly htmlAbsPath: string;
  readonly blueprintAbsPath: string;
  readonly blueprintFormat: "json" | "markdown";
  readonly blueprintContent: string;
}): ExpandedLibraryMentionBlock {
  const headerLines = [
    `# Archify 架构图蓝图上下文 · ${input.fileName}`,
    `- 路径：${input.path}`,
    `- HTML 绝对路径：${input.htmlAbsPath}`,
    `- 蓝图绝对路径：${input.blueprintAbsPath}`,
    `- 蓝图格式：${input.blueprintFormat}`,
  ];
  const header = headerLines.join("\n");
  const fenceLang = input.blueprintFormat === "markdown" ? "markdown" : "json";
  const openFence = `\n\n\`\`\`${fenceLang}\n`;
  const closeFence = "\n```";
  const full = `${header}${openFence}${input.blueprintContent}${closeFence}`;

  let text = full;
  if (full.length > LIBRARY_MENTION_MAX_FILE_CHARS) {
    const truncNotice = `\n\n…（蓝图内容超过 48,000 字符上限，已截断；请使用 read_file 读取完整蓝图：${input.blueprintAbsPath}）`;
    const budget = Math.max(
      0,
      LIBRARY_MENTION_MAX_FILE_CHARS -
        header.length -
        openFence.length -
        closeFence.length -
        truncNotice.length,
    );
    const sliced = input.blueprintContent.slice(0, budget).trimEnd();
    text = `${header}${openFence}${sliced}${closeFence}${truncNotice}`;
  }

  return {
    sourceId: "library",
    delivery: "attachment",
    filename: `library-${safeMentionAttachmentSlug(input.fileName)}.md`,
    text,
    title: `${input.fileName}（Archify 蓝图）`,
  };
}

function formatArchifyDigestBlock(input: {
  readonly fileName: string;
  readonly path: string;
  readonly htmlAbsPath: string;
  readonly blueprintStatus?: "fresh" | "stale" | "missing";
  readonly digest: string;
}): ExpandedLibraryMentionBlock {
  const headerLines = [
    `# Archify 架构图语义摘要 · ${input.fileName}`,
    `- 路径：${input.path}`,
    `- HTML 绝对路径：${input.htmlAbsPath}`,
    ...(input.blueprintStatus === "stale"
      ? ["- 说明：配对蓝图已过期（stale），以下内容提取自最新 HTML 语义信息。"]
      : ["- 说明：当前未附带蓝图 JSON，以下内容为精炼语义摘要。"]),
  ];
  const header = headerLines.join("\n");
  const separator = "\n\n";
  const full = `${header}${separator}${input.digest}`;

  let text = full;
  if (full.length > LIBRARY_MENTION_MAX_FILE_CHARS) {
    const truncNotice = "\n\n…（摘要内容超过 48,000 字符上限，已截断）";
    const budget = Math.max(
      0,
      LIBRARY_MENTION_MAX_FILE_CHARS - header.length - separator.length - truncNotice.length,
    );
    text = `${header}${separator}${input.digest.slice(0, budget).trimEnd()}${truncNotice}`;
  }

  return {
    sourceId: "library",
    delivery: "attachment",
    filename: `library-${safeMentionAttachmentSlug(input.fileName)}.md`,
    text,
    title: `${input.fileName}（Archify 摘要）`,
  };
}

function formatMultimodalFileBlock(input: {
  readonly fileName: string;
  readonly path: string;
  readonly absPath: string;
  readonly mediaType: LibraryMediaCategory;
  readonly mimeType: string;
  readonly sizeBytes: number;
}): ExpandedLibraryMentionBlock {
  const mediaLabel = formatMediaCategoryLabel(input.mediaType);
  const headerLines = [
    `# 本地资料 · ${input.fileName}`,
    `- 路径：${input.path}`,
    `- 本地绝对路径：${input.absPath}`,
    `- 媒体类型：${input.mediaType} (${input.mimeType})`,
    `- 文件大小：${formatBytesHuman(input.sizeBytes)}`,
  ];
  const body = `该资料为本地${mediaLabel}文件，可直接使用 read_file 读取上述本地绝对路径查看原文件内容。`;
  return {
    sourceId: "library",
    delivery: "attachment",
    filename: `library-${safeMentionAttachmentSlug(input.fileName)}.md`,
    text: `${headerLines.join("\n")}\n\n${body}`,
    title: input.fileName,
  };
}

function formatMultimodalPassageBlock(input: {
  readonly fileName: string;
  readonly path: string;
  readonly absPath: string;
  readonly mediaType: LibraryMediaCategory;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly documentId?: string;
  readonly passageIndex?: number;
  readonly page?: number | null;
  readonly startMs?: number | null;
  readonly endMs?: number | null;
  readonly snippet?: string;
}): ExpandedLibraryMentionBlock {
  const mediaLabel = formatMediaCategoryLabel(input.mediaType);
  const timeRange = formatLibraryTimeRangeMs(input.startMs, input.endMs);
  const headerLines = [
    `# 本地资料 · ${input.fileName}`,
    `- 路径：${input.path}`,
    `- 本地绝对路径：${input.absPath}`,
    `- 媒体类型：${input.mediaType} (${input.mimeType})`,
    `- 文件大小：${formatBytesHuman(input.sizeBytes)}`,
    ...(typeof input.page === "number" ? [`- 页码：第 ${String(input.page)} 页`] : []),
    ...(timeRange ? [`- 时间段：${timeRange}`] : []),
    ...(typeof input.passageIndex === "number"
      ? [`- 片段序号：#${String(input.passageIndex)}`]
      : []),
    ...(input.documentId ? [`- 文档 ID：${input.documentId}`] : []),
  ];

  const sections: string[] = [headerLines.join("\n")];
  if (input.snippet && input.snippet.trim().length > 0) {
    sections.push(`## 检索摘要\n\n${input.snippet.trim()}`);
  }
  sections.push(`如需查看原始${mediaLabel}内容，可直接使用 read_file 读取上述本地绝对路径。`);

  const locatorSuffix =
    typeof input.page === "number"
      ? `第 ${String(input.page)} 页`
      : timeRange
        ? timeRange
        : mediaLabel;

  return {
    sourceId: "library",
    delivery: "attachment",
    filename: `library-${safeMentionAttachmentSlug(input.fileName)}.md`,
    text: sections.join("\n\n"),
    title: `${input.fileName} · ${locatorSuffix}`,
  };
}

export class LibraryMentionService {
  readonly #storage: LibraryStorage;

  constructor(options: { readonly storage: LibraryStorage }) {
    this.#storage = options.storage;
  }

  async expandMentions(
    mentions: readonly MentionInput[],
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<readonly ExpandedLibraryMentionBlock[]> {
    const blocks: ExpandedLibraryMentionBlock[] = [];
    for (const mention of mentions) {
      if (options.signal?.aborted) {
        throw new SidecarError("cancelled", "本地资料引用展开已取消。", 400);
      }
      const payload = decodeLibraryMentionItemId(mention.itemId);
      if (payload.kind === "snippet") {
        const loaded = await this.#storage.readIndexableText(payload.path);
        const fileName = path.posix.basename(loaded.relPath);
        blocks.push(
          formatSnippetBlock({
            fileName,
            path: loaded.relPath,
            absPath: loaded.absPath,
            startLine: payload.startLine,
            endLine: payload.endLine,
            ...(payload.heading ? { heading: payload.heading } : {}),
            fileText: loaded.text,
          }),
        );
        continue;
      }

      if (payload.kind === "passage") {
        const info = await this.#storage.resolveExistingFile(payload.path);
        blocks.push(
          formatMultimodalPassageBlock({
            fileName: info.name,
            path: info.relPath,
            absPath: info.absPath,
            mediaType: payload.mediaType ?? info.mediaType,
            mimeType: info.mimeType,
            sizeBytes: info.sizeBytes,
            ...(payload.documentId ? { documentId: payload.documentId } : {}),
            ...(payload.passageIndex !== undefined ? { passageIndex: payload.passageIndex } : {}),
            ...(payload.page !== undefined ? { page: payload.page } : {}),
            ...(payload.startMs !== undefined ? { startMs: payload.startMs } : {}),
            ...(payload.endMs !== undefined ? { endMs: payload.endMs } : {}),
            ...(payload.snippet ? { snippet: payload.snippet } : {}),
          }),
        );
        continue;
      }

      const info = await this.#storage.resolveExistingFile(payload.path);
      if (info.mediaType === "text") {
        const loaded = await this.#storage.readIndexableText(info.relPath);
        if (loaded.isArchify) {
          if (
            loaded.blueprintStatus === "fresh" &&
            loaded.blueprintContent !== null &&
            loaded.blueprintContent !== undefined &&
            loaded.blueprintAbsPath
          ) {
            blocks.push(
              formatArchifyBlueprintBlock({
                fileName: loaded.name,
                path: loaded.relPath,
                htmlAbsPath: loaded.absPath,
                blueprintAbsPath: loaded.blueprintAbsPath,
                blueprintFormat: loaded.blueprintFormat ?? "json",
                blueprintContent: loaded.blueprintContent,
              }),
            );
          } else {
            blocks.push(
              formatArchifyDigestBlock({
                fileName: loaded.name,
                path: loaded.relPath,
                htmlAbsPath: loaded.absPath,
                ...(loaded.blueprintStatus ? { blueprintStatus: loaded.blueprintStatus } : {}),
                digest: loaded.text,
              }),
            );
          }
        } else {
          blocks.push(
            formatFileBlock({
              fileName: loaded.name,
              path: loaded.relPath,
              absPath: loaded.absPath,
              fileText: loaded.text,
            }),
          );
        }
      } else {
        blocks.push(
          formatMultimodalFileBlock({
            fileName: info.name,
            path: info.relPath,
            absPath: info.absPath,
            mediaType: info.mediaType,
            mimeType: info.mimeType,
            sizeBytes: info.sizeBytes,
          }),
        );
      }
    }
    return blocks;
  }
}
