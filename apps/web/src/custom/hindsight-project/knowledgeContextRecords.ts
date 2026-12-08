import type {
  ComposerContextRecord,
  OrchestrationMessageContext,
  UnknownContextRecord,
} from "@t3tools/contracts";
import {
  formatComposerContextReference,
  sanitizeComposerContextLabel,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";

import type { ThreadPinnedPagesPrepareReason } from "./api";

const HINDSIGHT_KNOWLEDGE_CONTEXT_KIND = "hindsight-knowledge";
const MAX_PAYLOAD_JSON_CHARS = 60_000;
const MAX_SINGLE_CHUNK_CHARS = 48_000;
const MAX_TOTAL_MEMORY_INLINE_CHARS = 96_000;
const CLOSING_TAG_RE = /<\/(hindsight_knowledge|hindsight_memory)\b/giu;
const ESCAPED_CLOSING_TAG_RE = /<\\\/(hindsight_knowledge|hindsight_memory)\b/giu;

export type HindsightKnowledgeContextCategory =
  | "pinned"
  | "auto-search"
  | "mixed"
  | "cleared"
  | "memory";

export interface HindsightKnowledgeContextPayload {
  readonly v: 1;
  readonly category: HindsightKnowledgeContextCategory;
  readonly title: string;
  readonly subtitle?: string;
  readonly content: string;
}

function sanitizeInnerTagBody(text: string): string {
  return text.replace(CLOSING_TAG_RE, "<\\/$1");
}

function unwrapIfWrapped(tag: "hindsight_knowledge" | "hindsight_memory", raw: string): string {
  const trimmed = raw.trim();
  const openTag = `<${tag}>`;
  const closeTag = `</${tag}>`;
  if (trimmed.startsWith(openTag) && trimmed.endsWith(closeTag)) {
    return trimmed.slice(openTag.length, trimmed.length - closeTag.length).trim();
  }
  return trimmed;
}

function wrapInHindsightTag(
  tag: "hindsight_knowledge" | "hindsight_memory",
  rawText: string,
): string {
  const inner = sanitizeInnerTagBody(unwrapIfWrapped(tag, rawText));
  return `<${tag}>\n${inner}\n</${tag}>`;
}

export function stripHindsightTagForDisplay(content: string): string {
  const trimmed = content.trim();
  for (const tag of ["hindsight_knowledge", "hindsight_memory"] as const) {
    const openTag = `<${tag}>`;
    const closeTag = `</${tag}>`;
    if (trimmed.startsWith(openTag) && trimmed.endsWith(closeTag)) {
      return trimmed
        .slice(openTag.length, trimmed.length - closeTag.length)
        .trim()
        .replace(ESCAPED_CLOSING_TAG_RE, "</$1");
    }
  }
  return trimmed.replace(ESCAPED_CLOSING_TAG_RE, "</$1");
}

function fitPayloadToBudget(
  tag: "hindsight_knowledge" | "hindsight_memory",
  base: Omit<HindsightKnowledgeContextPayload, "content">,
  rawText: string,
): HindsightKnowledgeContextPayload {
  let inner = sanitizeInnerTagBody(unwrapIfWrapped(tag, rawText));
  const suffix = "\n…（内容已按单条上下文上限截断）";
  let payload: HindsightKnowledgeContextPayload = {
    ...base,
    content: `<${tag}>\n${inner}\n</${tag}>`,
  };
  let encodedLen = JSON.stringify(payload).length;
  while (encodedLen > MAX_PAYLOAD_JSON_CHARS && inner.length > 0) {
    const overflow = encodedLen - MAX_PAYLOAD_JSON_CHARS;
    const shrinkBy = Math.max(256, Math.ceil(overflow * 0.75) + suffix.length);
    const keep = Math.max(0, inner.length - shrinkBy);
    inner = keep > 0 ? `${inner.slice(0, keep).trimEnd()}${suffix}` : "";
    payload = {
      ...base,
      content: `<${tag}>\n${inner}\n</${tag}>`,
    };
    encodedLen = JSON.stringify(payload).length;
  }
  return payload;
}

function reasonSubtitle(reason: ThreadPinnedPagesPrepareReason | undefined): string | undefined {
  switch (reason) {
    case "first_turn":
      return "首轮注入";
    case "fresh_session":
      return "新会话重注";
    case "compaction":
      return "压缩后重注";
    case "provider_changed":
      return "切换驱动重注";
    case "changed":
      return "清单变更重注";
    case "cleared":
      return "已清空常驻指引";
    case "auto_search":
      return "本轮按提问匹配";
    default:
      return undefined;
  }
}

export function buildKnowledgeGuideContextRecord(input: {
  readonly producerId: string;
  readonly reason: ThreadPinnedPagesPrepareReason | undefined;
  readonly pinnedCount?: number | undefined;
  readonly autoMatchedCount?: number | undefined;
  readonly text: string;
}): UnknownContextRecord {
  const pinnedCount = Math.max(0, input.pinnedCount ?? 0);
  const autoMatchedCount = Math.max(0, input.autoMatchedCount ?? 0);

  let category: HindsightKnowledgeContextCategory;
  let title: string;
  let subtitle: string | undefined;

  if (input.reason === "cleared") {
    category = "cleared";
    title = "常驻知识页已清空";
    subtitle = reasonSubtitle("cleared");
  } else if (pinnedCount > 0 && autoMatchedCount > 0) {
    category = "mixed";
    title = `知识页 · ${String(pinnedCount + autoMatchedCount)}`;
    subtitle = `常驻 ${String(pinnedCount)} · 匹配 ${String(autoMatchedCount)}`;
  } else if (input.reason === "auto_search" || (pinnedCount === 0 && autoMatchedCount > 0)) {
    category = "auto-search";
    title = autoMatchedCount > 0 ? `自动匹配 · ${String(autoMatchedCount)}` : "自动匹配知识页";
    subtitle = reasonSubtitle("auto_search");
  } else {
    category = "pinned";
    title = pinnedCount > 0 ? `常驻知识页 · ${String(pinnedCount)}` : "常驻知识页";
    subtitle = reasonSubtitle(input.reason);
  }

  const label = sanitizeComposerContextLabel(title, HINDSIGHT_KNOWLEDGE_CONTEXT_KIND);
  const payload = fitPayloadToBudget(
    "hindsight_knowledge",
    {
      v: 1,
      category,
      title: label,
      ...(subtitle ? { subtitle } : {}),
    },
    input.text,
  );

  return {
    version: 1,
    kind: HINDSIGHT_KNOWLEDGE_CONTEXT_KIND,
    contextId: toKindScopedComposerContextId(HINDSIGHT_KNOWLEDGE_CONTEXT_KIND, input.producerId),
    label,
    payload,
  };
}

function splitTextIntoChunks(text: string, maxChunkChars: number): string[] {
  if (text.length <= maxChunkChars) return [text];
  const chunks: string[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    const remaining = text.length - cursor;
    if (remaining <= maxChunkChars) {
      chunks.push(text.slice(cursor).trim());
      break;
    }
    const end = cursor + maxChunkChars;
    const splitAt = text.lastIndexOf("\n", end);
    const cut = splitAt > cursor + Math.floor(maxChunkChars * 0.5) ? splitAt : end;
    chunks.push(text.slice(cursor, cut).trim());
    cursor = cut;
    while (cursor < text.length && (text[cursor] === "\n" || text[cursor] === "\r")) {
      cursor += 1;
    }
  }
  return chunks.filter((chunk) => chunk.length > 0);
}

export function buildSelectedMemoryContextRecords(input: {
  readonly requestId: string;
  readonly text: string;
  readonly itemCount: number;
  readonly singleTitle?: string | undefined;
  readonly itemKind?: "page" | "memory" | undefined;
}): readonly UnknownContextRecord[] {
  const unwrapped = unwrapIfWrapped("hindsight_memory", input.text);
  const bounded =
    unwrapped.length <= MAX_TOTAL_MEMORY_INLINE_CHARS
      ? unwrapped
      : `${unwrapped.slice(0, MAX_TOTAL_MEMORY_INLINE_CHARS).trimEnd()}\n…（记忆上下文已按单轮上限截断）`;
  const chunks = splitTextIntoChunks(bounded, MAX_SINGLE_CHUNK_CHARS);
  const trimmedSingle = input.singleTitle?.trim();
  const isPage = input.itemKind === "page";
  const count = Math.max(1, input.itemCount);
  const baseTitle = isPage
    ? count === 1 && trimmedSingle
      ? `知识页 · ${trimmedSingle.length > 22 ? `${trimmedSingle.slice(0, 22)}…` : trimmedSingle}`
      : `${String(count)} 项知识页`
    : count === 1 && trimmedSingle
      ? `记忆 · ${trimmedSingle.length > 22 ? `${trimmedSingle.slice(0, 22)}…` : trimmedSingle}`
      : `引用记忆 · ${String(count)}`;

  return chunks.map((chunk, index) => {
    const rawLabel =
      chunks.length > 1
        ? `${baseTitle} (${String(index + 1)}/${String(chunks.length)})`
        : baseTitle;
    const label = sanitizeComposerContextLabel(rawLabel, HINDSIGHT_KNOWLEDGE_CONTEXT_KIND);
    const subtitle = isPage
      ? chunks.length > 1
        ? `手选知识页片段 ${String(index + 1)}/${String(chunks.length)}`
        : `手选 ${String(count)} 项知识页`
      : chunks.length > 1
        ? `手选记忆片段 ${String(index + 1)}/${String(chunks.length)}`
        : `手选 ${String(count)} 条记忆`;
    const payload = fitPayloadToBudget(
      "hindsight_memory",
      {
        v: 1,
        category: "memory",
        title: label,
        subtitle,
      },
      wrapInHindsightTag("hindsight_memory", chunk),
    );
    return {
      version: 1,
      kind: HINDSIGHT_KNOWLEDGE_CONTEXT_KIND,
      contextId: toKindScopedComposerContextId(
        HINDSIGHT_KNOWLEDGE_CONTEXT_KIND,
        `${input.requestId}-mem-${String(index + 1)}`,
      ),
      label,
      payload,
    };
  });
}

export function appendKnowledgeContextReferences(
  text: string,
  records: readonly ComposerContextRecord[],
): string {
  if (records.length === 0) return text;
  const refs = records.map((record) => formatComposerContextReference(record)).join(" ");
  if (text.trim().length === 0) return refs;
  return `${text}\n\n${refs}`;
}

export function mergeMessageContextWithRecords(
  baseContext: OrchestrationMessageContext | undefined,
  extraRecords: readonly ComposerContextRecord[],
): OrchestrationMessageContext | undefined {
  if (extraRecords.length === 0) return baseContext;
  return {
    version: 1,
    records: [...(baseContext?.records ?? []), ...extraRecords],
  };
}

export function parseHindsightKnowledgeContextRecord(
  record: ComposerContextRecord | undefined,
): { readonly label: string; readonly payload: HindsightKnowledgeContextPayload } | null {
  if (!record || record.kind !== HINDSIGHT_KNOWLEDGE_CONTEXT_KIND || !("payload" in record)) {
    return null;
  }
  const raw = record.payload;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.v !== 1 || typeof obj.content !== "string") return null;
  const category = obj.category;
  if (
    category !== "pinned" &&
    category !== "auto-search" &&
    category !== "mixed" &&
    category !== "cleared" &&
    category !== "memory"
  ) {
    return null;
  }
  const title =
    typeof obj.title === "string" && obj.title.trim().length > 0 ? obj.title.trim() : record.label;
  const subtitle =
    typeof obj.subtitle === "string" && obj.subtitle.trim().length > 0
      ? obj.subtitle.trim()
      : undefined;
  return {
    label: record.label,
    payload: {
      v: 1,
      category,
      title,
      ...(subtitle ? { subtitle } : {}),
      content: obj.content,
    },
  };
}
