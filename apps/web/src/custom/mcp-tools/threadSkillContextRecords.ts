import type { ComposerContextRecord, UnknownContextRecord } from "@t3tools/contracts";
import {
  sanitizeComposerContextLabel,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";

import type { ThreadPinnedSkillsPrepareReasonData } from "./toolsApi";

const THREAD_SKILLS_CONTEXT_KIND = "t3-thread-skills";
const CLOSING_TAG_RE = /<\/t3_thread_skills\b/giu;
const ESCAPED_CLOSING_TAG_RE = /<\\\/t3_thread_skills\b/giu;

export interface ThreadSkillsContextPayload {
  readonly v: 1;
  readonly category: "pinned" | "cleared";
  readonly title: string;
  readonly subtitle?: string;
  readonly content: string;
}

function reasonSubtitle(
  reason: ThreadPinnedSkillsPrepareReasonData | undefined,
): string | undefined {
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
      return "已清空优先清单";
    default:
      return undefined;
  }
}

export function buildThreadSkillsContextRecord(input: {
  readonly producerId: string;
  readonly reason: ThreadPinnedSkillsPrepareReasonData | undefined;
  readonly skillCount?: number | undefined;
  readonly text: string;
}): UnknownContextRecord {
  const count = Math.max(0, input.skillCount ?? 0);
  const category = input.reason === "cleared" ? "cleared" : "pinned";
  const title =
    category === "cleared"
      ? "优先 Skill 已清空"
      : count > 0
        ? `优先 Skill · ${String(count)}`
        : "优先 Skill";
  const subtitle = reasonSubtitle(input.reason);
  const label = sanitizeComposerContextLabel(title, THREAD_SKILLS_CONTEXT_KIND);
  const safeInner = input.text.trim().replace(CLOSING_TAG_RE, "<\\/t3_thread_skills");
  const payload: ThreadSkillsContextPayload = {
    v: 1,
    category,
    title: label,
    ...(subtitle ? { subtitle } : {}),
    content: `<t3_thread_skills>\n${safeInner}\n</t3_thread_skills>`,
  };

  return {
    version: 1,
    kind: THREAD_SKILLS_CONTEXT_KIND,
    contextId: toKindScopedComposerContextId(THREAD_SKILLS_CONTEXT_KIND, input.producerId),
    label,
    payload,
  };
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
