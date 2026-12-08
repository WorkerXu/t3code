import type { ComposerContextRecord, UnknownContextRecord } from "@t3tools/contracts";
import {
  sanitizeComposerContextLabel,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";

const WORKBENCH_WEBPAGE_CONTEXT_KIND = "workbench-webpage";
const MAX_PAYLOAD_JSON_CHARS = 60_000;
const CLOSING_TAG_RE = /<\/webpage_context\b/giu;
const ESCAPED_CLOSING_TAG_RE = /<\\\/webpage_context\b/giu;

export interface WebpageContextPayload {
  readonly v: 1;
  readonly title: string;
  readonly url: string;
  readonly host: string;
  readonly content: string;
}

function sanitizeInnerTagBody(text: string): string {
  return text.replace(CLOSING_TAG_RE, "<\\/webpage_context");
}

function unwrapIfWrapped(raw: string): string {
  const trimmed = raw.trim();
  const openTag = "<webpage_context>";
  const closeTag = "</webpage_context>";
  if (trimmed.startsWith(openTag) && trimmed.endsWith(closeTag)) {
    return trimmed.slice(openTag.length, trimmed.length - closeTag.length).trim();
  }
  return trimmed;
}

function fitPayloadToBudget(
  base: Omit<WebpageContextPayload, "content">,
  rawText: string,
): WebpageContextPayload {
  let inner = sanitizeInnerTagBody(unwrapIfWrapped(rawText));
  const suffix = "\n…（网页正文已按单条上下文上限截断）";
  let payload: WebpageContextPayload = {
    ...base,
    content: `<webpage_context>\n${inner}\n</webpage_context>`,
  };
  let encodedLen = JSON.stringify(payload).length;
  while (encodedLen > MAX_PAYLOAD_JSON_CHARS && inner.length > 0) {
    const overflow = encodedLen - MAX_PAYLOAD_JSON_CHARS;
    const shrinkBy = Math.max(256, Math.ceil(overflow * 0.75) + suffix.length);
    const keep = Math.max(0, inner.length - shrinkBy);
    inner = keep > 0 ? `${inner.slice(0, keep).trimEnd()}${suffix}` : "";
    payload = {
      ...base,
      content: `<webpage_context>\n${inner}\n</webpage_context>`,
    };
    encodedLen = JSON.stringify(payload).length;
  }
  return payload;
}

function deriveHostFromUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.host;
  } catch {
    return "";
  }
}

export function buildWebpageContextRecords(input: {
  readonly requestId: string;
  readonly title?: string | undefined;
  readonly url?: string | undefined;
  readonly host?: string | undefined;
  readonly text: string;
}): readonly UnknownContextRecord[] {
  const trimmedText = input.text.trim();
  if (trimmedText.length === 0) return [];

  const url = input.url?.trim() ?? "";
  const host = input.host?.trim() || (url ? deriveHostFromUrl(url) : "");
  const rawTitle = input.title?.trim() || host || "网页内容";
  const compactLabel = rawTitle.length > 28 ? `${rawTitle.slice(0, 28)}…` : rawTitle;
  const label = sanitizeComposerContextLabel(compactLabel, WORKBENCH_WEBPAGE_CONTEXT_KIND);

  const payload = fitPayloadToBudget(
    {
      v: 1,
      title: rawTitle.slice(0, 200),
      url: url.slice(0, 2_048),
      host: host.slice(0, 256),
    },
    trimmedText,
  );

  return [
    {
      version: 1,
      kind: WORKBENCH_WEBPAGE_CONTEXT_KIND,
      contextId: toKindScopedComposerContextId(
        WORKBENCH_WEBPAGE_CONTEXT_KIND,
        `${input.requestId}-wp`,
      ),
      label,
      payload,
    },
  ];
}

export function parseWebpageContextRecord(
  record: ComposerContextRecord | undefined,
): { readonly label: string; readonly payload: WebpageContextPayload } | null {
  if (!record || record.kind !== WORKBENCH_WEBPAGE_CONTEXT_KIND || !("payload" in record)) {
    return null;
  }
  const raw = record.payload;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.v !== 1 || typeof obj.content !== "string") return null;
  const title =
    typeof obj.title === "string" && obj.title.trim().length > 0 ? obj.title.trim() : record.label;
  const url = typeof obj.url === "string" ? obj.url.trim() : "";
  const host =
    typeof obj.host === "string" && obj.host.trim().length > 0
      ? obj.host.trim()
      : url
        ? deriveHostFromUrl(url)
        : "";
  return {
    label: record.label,
    payload: {
      v: 1,
      title,
      url,
      host,
      content: obj.content,
    },
  };
}

export function stripWebpageTagForDisplay(content: string): string {
  const trimmed = content.trim();
  const openTag = "<webpage_context>";
  const closeTag = "</webpage_context>";
  const inner =
    trimmed.startsWith(openTag) && trimmed.endsWith(closeTag)
      ? trimmed.slice(openTag.length, trimmed.length - closeTag.length).trim()
      : trimmed;
  return inner.replace(ESCAPED_CLOSING_TAG_RE, "</webpage_context");
}
