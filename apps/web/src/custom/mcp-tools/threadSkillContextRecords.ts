import type { ComposerContextRecord } from "@t3tools/contracts";

const THREAD_SKILLS_CONTEXT_KIND = "t3-thread-skills";
const ESCAPED_CLOSING_TAG_RE = /<\\\/t3_thread_skills\b/giu;

interface ThreadSkillsContextPayload {
  readonly v: 1;
  readonly category: "pinned" | "cleared";
  readonly title: string;
  readonly subtitle?: string;
  readonly content: string;
}

export function parseThreadSkillsContextRecord(
  record: ComposerContextRecord | undefined,
): { readonly label: string; readonly payload: ThreadSkillsContextPayload } | null {
  if (!record || record.kind !== THREAD_SKILLS_CONTEXT_KIND || !("payload" in record)) {
    return null;
  }
  const raw = record.payload;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.v !== 1 || typeof obj.content !== "string") return null;
  if (obj.category !== "pinned" && obj.category !== "cleared") return null;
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

export function stripThreadSkillsTagForDisplay(content: string): string {
  const trimmed = content.trim();
  const openTag = "<t3_thread_skills>";
  const closeTag = "</t3_thread_skills>";
  const inner =
    trimmed.startsWith(openTag) && trimmed.endsWith(closeTag)
      ? trimmed.slice(openTag.length, trimmed.length - closeTag.length).trim()
      : trimmed;
  return inner.replace(ESCAPED_CLOSING_TAG_RE, "</t3_thread_skills");
}
