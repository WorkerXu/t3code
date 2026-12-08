import path from "node:path";

import { SidecarError } from "../errors.ts";
import { encodeMentionItem, type MentionInput } from "../shared/mentions.ts";
import { isRecord } from "../util.ts";
import { LibraryStorage, validateLibraryRelativePath } from "./storage.ts";
import type { ExpandedLibraryMentionBlock, LibraryMentionPayload } from "./types.ts";

export const LIBRARY_MENTION_PREFIX = "lib";
export const LIBRARY_MENTION_MAX_ITEM_ID_LENGTH = 2_048;
export const LIBRARY_MENTION_MAX_FILE_CHARS = 48_000;
export const LIBRARY_MENTION_MAX_ITEMS = 8;

const SNIPPET_CONTEXT_PADDING_LINES = 2;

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
  readonly fileText: string;
}): ExpandedLibraryMentionBlock {
  const truncated = input.fileText.length > LIBRARY_MENTION_MAX_FILE_CHARS;
  const body = truncated
    ? `${input.fileText.slice(0, LIBRARY_MENTION_MAX_FILE_CHARS).trimEnd()}\n\n…（文件内容较长，已按 48,000 字符上限截断）`
    : input.fileText;

  const headerLines = [
    `# 本地资料 · ${input.fileName}`,
    `- 路径：${input.path}`,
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
      const loaded = await this.#storage.readFileText(payload.path);
      const fileName = path.posix.basename(loaded.relPath);
      if (payload.kind === "snippet") {
        blocks.push(
          formatSnippetBlock({
            fileName,
            path: loaded.relPath,
            startLine: payload.startLine,
            endLine: payload.endLine,
            ...(payload.heading ? { heading: payload.heading } : {}),
            fileText: loaded.text,
          }),
        );
      } else {
        blocks.push(
          formatFileBlock({
            fileName,
            path: loaded.relPath,
            fileText: loaded.text,
          }),
        );
      }
    }
    return blocks;
  }
}
