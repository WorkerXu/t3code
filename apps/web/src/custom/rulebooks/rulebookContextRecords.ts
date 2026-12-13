import type { ComposerContextRecord, UnknownContextRecord } from "@t3tools/contracts";
import {
  sanitizeComposerContextLabel,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";

import type { RulebookPrepareReason } from "./api";

const THREAD_RULEBOOKS_CONTEXT_KIND = "t3-thread-rulebooks";
const MAX_PAYLOAD_JSON_CHARS = 60_000;
const CLOSING_TAG_RE = /<\/t3_thread_rulebooks\b/giu;
const ESCAPED_CLOSING_TAG_RE = /<\\\/t3_thread_rulebooks\b/giu;

type ThreadRulebooksContextCategory = "active" | "cleared";

interface ThreadRulebooksContextPayload {
  readonly v: 1;
  readonly category: ThreadRulebooksContextCategory;
  readonly title: string;
  readonly subtitle?: string;
  readonly content: string;
}

function sanitizeInnerTagBody(text: string): string {
  return text.replace(CLOSING_TAG_RE, "<\\/t3_thread_rulebooks");
}

function unwrapIfWrapped(raw: string): string {
  const trimmed = raw.trim();
  const openTag = "<t3_thread_rulebooks>";
  const closeTag = "</t3_thread_rulebooks>";
  if (trimmed.startsWith(openTag) && trimmed.endsWith(closeTag)) {
    return trimmed.slice(openTag.length, trimmed.length - closeTag.length).trim();
  }
  return trimmed;
}

function fitPayloadToBudget(
  base: Omit<ThreadRulebooksContextPayload, "content">,
  rawText: string,
): ThreadRulebooksContextPayload {
  let inner = sanitizeInnerTagBody(unwrapIfWrapped(rawText));
  const suffix = "\n…（规范内容已按单条上下文上限截断）";
  let payload: ThreadRulebooksContextPayload = {
    ...base,
    content: `<t3_thread_rulebooks>\n${inner}\n</t3_thread_rulebooks>`,
  };
  let encodedLen = JSON.stringify(payload).length;
  while (encodedLen > MAX_PAYLOAD_JSON_CHARS && inner.length > 0) {
    const overflow = encodedLen - MAX_PAYLOAD_JSON_CHARS;
    const shrinkBy = Math.max(256, Math.ceil(overflow * 0.75) + suffix.length);
    const keep = Math.max(0, inner.length - shrinkBy);
    inner = keep > 0 ? `${inner.slice(0, keep).trimEnd()}${suffix}` : "";
    payload = {
      ...base,
      content: `<t3_thread_rulebooks>\n${inner}\n</t3_thread_rulebooks>`,
    };
    encodedLen = JSON.stringify(payload).length;
  }
  return payload;
}

function reasonSubtitle(reason: RulebookPrepareReason | undefined): string | undefined {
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
      return "规范变更重注";
    case "cleared":
      return "已清空生效规范";
    default:
      return undefined;
  }
}

export function buildRulebooksGuideContextRecord(input: {
  readonly producerId: string;
  readonly reason: RulebookPrepareReason | undefined;
  readonly activeCount?: number | undefined;
  readonly text: string;
}): UnknownContextRecord {
  const activeCount = Math.max(0, input.activeCount ?? 0);
  const category: ThreadRulebooksContextCategory =
    input.reason === "cleared" ? "cleared" : "active";
  const rawTitle =
    category === "cleared"
      ? "生效规范已清空"
      : activeCount > 0
        ? `生效规范 · ${String(activeCount)}`
        : "生效规范";
  const subtitle = reasonSubtitle(input.reason);
  const label = sanitizeComposerContextLabel(rawTitle, THREAD_RULEBOOKS_CONTEXT_KIND);
  const payload = fitPayloadToBudget(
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
    kind: THREAD_RULEBOOKS_CONTEXT_KIND,
    contextId: toKindScopedComposerContextId(THREAD_RULEBOOKS_CONTEXT_KIND, input.producerId),
    label,
    payload,
  };
}

export function parseThreadRulebooksContextRecord(
  record: ComposerContextRecord | undefined,
): { readonly label: string; readonly payload: ThreadRulebooksContextPayload } | null {
  if (!record || record.kind !== THREAD_RULEBOOKS_CONTEXT_KIND || !("payload" in record)) {
    return null;
  }
  const raw = record.payload;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.v !== 1 || typeof obj.content !== "string") return null;
  if (obj.category !== "active" && obj.category !== "cleared") return null;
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
      category: obj.category,
      title,
      ...(subtitle ? { subtitle } : {}),
      content: obj.content,
    },
  };
}

export function stripThreadRulebooksTagForDisplay(content: string): string {
  const inner = unwrapIfWrapped(content);
  return inner.replace(ESCAPED_CLOSING_TAG_RE, "</t3_thread_rulebooks");
}
