import type { ComposerContextRecord } from "@t3tools/contracts";

const WORKBENCH_WEBPAGE_CONTEXT_KIND = "workbench-webpage";
const ESCAPED_CLOSING_TAG_RE = /<\\\/webpage_context\b/giu;

export interface WebpageContextPayload {
  readonly v: 1;
  readonly title: string;
  readonly url: string;
  readonly host: string;
  readonly content: string;
}

/**
 * Backward-compatible reader for historical inline workbench-webpage context records.
 * New webpage mentions are uploaded as native `.md` file attachments.
 */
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
  const host = typeof obj.host === "string" ? obj.host.trim() : "";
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
