import type { SlackConversationData } from "../workbench/api";

export interface SlackTextSegment {
  readonly kind: "text" | "link" | "mention";
  readonly start: number;
  readonly text: string;
  readonly href?: string;
}

const SLACK_TOKEN_RE = /<((?:https?:\/\/[^>|]+|mailto:[^>|]+|[#@][^>|]+))(?:\|([^>]+))?>/gu;

export function parseSlackMessageSegments(text: string): readonly SlackTextSegment[] {
  if (!text) return [];
  const segments: SlackTextSegment[] = [];
  let lastIndex = 0;
  for (const match of text.matchAll(SLACK_TOKEN_RE)) {
    const start = match.index ?? 0;
    if (start > lastIndex) {
      segments.push({ kind: "text", start: lastIndex, text: text.slice(lastIndex, start) });
    }
    const target = match[1] ?? "";
    const label = match[2];
    if (target.startsWith("http://") || target.startsWith("https://")) {
      segments.push({
        kind: "link",
        start,
        text: label ?? target,
        href: target,
      });
    } else if (target.startsWith("mailto:")) {
      segments.push({
        kind: "link",
        start,
        text: label ?? target.slice(7),
        href: target,
      });
    } else if (target.startsWith("#")) {
      segments.push({
        kind: "mention",
        start,
        text: `#${label ?? target.slice(1)}`,
      });
    } else if (target.startsWith("@")) {
      segments.push({
        kind: "mention",
        start,
        text: `@${label ?? target.slice(1)}`,
      });
    } else {
      segments.push({ kind: "text", start, text: match[0] });
    }
    lastIndex = start + match[0].length;
  }
  if (lastIndex < text.length) {
    segments.push({ kind: "text", start: lastIndex, text: text.slice(lastIndex) });
  }
  return segments;
}

export function formatSlackPlainPreview(text: string, maxLength = 60): string {
  const plain = parseSlackMessageSegments(text)
    .map((seg) => seg.text)
    .join("")
    .replace(/\s+/gu, " ")
    .trim();
  if (plain.length <= maxLength) return plain;
  return `${plain.slice(0, maxLength - 1)}…`;
}

export function formatSlackTimestamp(createdAtMs: number): string {
  if (!Number.isFinite(createdAtMs) || createdAtMs <= 0) return "";
  const date = new Date(createdAtMs);
  const now = new Date();
  const pad = (value: number) => String(value).padStart(2, "0");
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  if (sameDay) {
    return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  }
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function formatSlackConversationTitle(conv: SlackConversationData): string {
  const name = conv.displayName || conv.name || conv.id;
  if (conv.type === "im" || conv.type === "mpim") return name;
  return `#${name}`;
}

export function formatSlackFileSize(sizeBytes: number): string {
  if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) return "";
  if (sizeBytes < 1024) return `${sizeBytes} B`;
  if (sizeBytes < 1024 * 1024) return `${(sizeBytes / 1024).toFixed(1)} KB`;
  return `${(sizeBytes / (1024 * 1024)).toFixed(1)} MB`;
}
