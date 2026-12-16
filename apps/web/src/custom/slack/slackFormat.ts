import type { SlackConversationData } from "../workbench/api";

interface SlackTextSegment {
  readonly kind: "text" | "link" | "mention";
  readonly start: number;
  readonly text: string;
  readonly href?: string;
}

export type SlackInlineRun =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "bold"; readonly runs: readonly SlackInlineRun[] }
  | { readonly kind: "italic"; readonly runs: readonly SlackInlineRun[] }
  | { readonly kind: "strike"; readonly runs: readonly SlackInlineRun[] }
  | { readonly kind: "code"; readonly text: string }
  | { readonly kind: "link"; readonly text: string; readonly href: string }
  | { readonly kind: "mention"; readonly text: string };

interface SlackListItem {
  readonly key: string;
  readonly indent: number;
  readonly marker: string;
  readonly runs: readonly SlackInlineRun[];
}

type SlackRichBlock =
  | { readonly kind: "paragraph"; readonly runs: readonly SlackInlineRun[] }
  | {
      readonly kind: "heading";
      readonly level: 1 | 2 | 3;
      readonly runs: readonly SlackInlineRun[];
    }
  | { readonly kind: "divider" }
  | { readonly kind: "ordered_list"; readonly items: readonly SlackListItem[] }
  | { readonly kind: "bullet_list"; readonly items: readonly SlackListItem[] }
  | { readonly kind: "blockquote"; readonly runs: readonly SlackInlineRun[] }
  | { readonly kind: "codeblock"; readonly text: string };

const SLACK_TOKEN_RE = /<((?:https?:\/\/[^>|]+|mailto:[^>|]+|[#@][^>|]+))(?:\|([^>]+))?>/gu;

const SLACK_COMMON_EMOJI: Readonly<Record<string, string>> = {
  wave: "👋",
  white_check_mark: "✅",
  heavy_check_mark: "✔️",
  check: "✅",
  x: "❌",
  tada: "🎉",
  rocket: "🚀",
  eyes: "👀",
  thumbsup: "👍",
  "+1": "👍",
  thumbsdown: "👎",
  "-1": "👎",
  fire: "🔥",
  sparkles: "✨",
  warning: "⚠️",
  bulb: "💡",
  memo: "📝",
  wrench: "🔧",
  bug: "🐛",
  thinking_face: "🤔",
  pray: "🙏",
  smile: "😄",
  slightly_smiling_face: "🙂",
  robot_face: "🤖",
  hourglass_flowing_sand: "⏳",
  mag: "🔍",
  link: "🔗",
  pushpin: "📌",
  lock: "🔒",
  key: "🔑",
  zap: "⚡",
  "100": "💯",
  heart: "❤️",
  clap: "👏",
  ok_hand: "👌",
};

const EMOJI_SHORTCODE_RE = /:([a-z0-9_+-]+):/giu;

function replaceCommonSlackEmoji(text: string): string {
  return text.replace(EMOJI_SHORTCODE_RE, (full, code: string) => {
    const mapped = SLACK_COMMON_EMOJI[code.toLowerCase()];
    return mapped ?? full;
  });
}

function parseSlackMessageSegments(text: string): readonly SlackTextSegment[] {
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

const MARKDOWN_LINK_RE = /\[([^\]\n]+)\]\((https?:\/\/(?:[^\s()<>]+|\([^\s()<>]+\))+)\)/gu;

const INLINE_FORMAT_RE =
  /(`[^`\n]+`)|(\[[^\]\n]+\]\(https?:\/\/(?:[^\s()<>]+|\([^\s()<>]+\))+\))|(<(?:https?:\/\/[^>|]+|mailto:[^>|]+|[#@][^>|]+)(?:\|[^>]+)?>)|(https?:\/\/[^\s<>()]+)|((?:^|[\s(（[【])@[A-Za-z0-9._\u4e00-\u9fff-]+)|(\*\*(?!\s)(?:[^*\n]|\*(?!\*))+?\*\*)|(\*(?!\s)[^*\n]+?(?<!\s)\*)|(~~(?!\s)[^~\n]+?(?<!\s)~~)|(~(?!\s)[^~\n]+?(?<!\s)~)|((?:^|[\s(（[【])_(?!\s)[^_\n]+?(?<!\s)_(?=$|[\s.,;:!?)\]）】]))/gu;

function parseSlackInlineRuns(text: string, depth = 0): readonly SlackInlineRun[] {
  if (!text) return [];
  const runs: SlackInlineRun[] = [];
  let lastIndex = 0;
  const canNest = depth < 2;

  for (const match of text.matchAll(INLINE_FORMAT_RE)) {
    const start = match.index ?? 0;
    const raw = match[0];
    if (start > lastIndex) {
      runs.push({ kind: "text", text: replaceCommonSlackEmoji(text.slice(lastIndex, start)) });
    }

    const codeMatch = match[1];
    const mdLinkMatch = match[2];
    const angleMatch = match[3];
    const urlMatch = match[4];
    const plainMentionMatch = match[5];
    const mdBoldMatch = match[6];
    const slackBoldMatch = match[7];
    const mdStrikeMatch = match[8];
    const slackStrikeMatch = match[9];
    const italicMatch = match[10];

    if (codeMatch) {
      runs.push({ kind: "code", text: codeMatch.slice(1, -1) });
    } else if (mdLinkMatch) {
      const splitIdx = mdLinkMatch.indexOf("](");
      const label = splitIdx > 1 ? mdLinkMatch.slice(1, splitIdx).trim() : "";
      const href = splitIdx > 1 ? mdLinkMatch.slice(splitIdx + 2, -1).trim() : "";
      if (label && href) {
        runs.push({ kind: "link", text: replaceCommonSlackEmoji(label), href });
      } else {
        runs.push({ kind: "text", text: replaceCommonSlackEmoji(mdLinkMatch) });
      }
    } else if (angleMatch) {
      const inner = angleMatch.slice(1, -1);
      const pipeIdx = inner.indexOf("|");
      const target = pipeIdx >= 0 ? inner.slice(0, pipeIdx) : inner;
      const label = pipeIdx >= 0 ? inner.slice(pipeIdx + 1) : undefined;
      if (target.startsWith("http://") || target.startsWith("https://")) {
        runs.push({ kind: "link", text: label ?? target, href: target });
      } else if (target.startsWith("mailto:")) {
        runs.push({ kind: "link", text: label ?? target.slice(7), href: target });
      } else if (target.startsWith("#")) {
        runs.push({ kind: "mention", text: `#${label ?? target.slice(1)}` });
      } else if (target.startsWith("@")) {
        runs.push({ kind: "mention", text: `@${label ?? target.slice(1)}` });
      } else {
        runs.push({ kind: "text", text: angleMatch });
      }
    } else if (urlMatch) {
      const trimmedUrl = urlMatch.replace(/[.,;:!?)\]}]+$/u, "");
      const trailing = urlMatch.slice(trimmedUrl.length);
      runs.push({ kind: "link", text: trimmedUrl, href: trimmedUrl });
      if (trailing) {
        runs.push({ kind: "text", text: trailing });
      }
    } else if (plainMentionMatch) {
      const atIdx = plainMentionMatch.indexOf("@");
      if (atIdx > 0) {
        runs.push({ kind: "text", text: plainMentionMatch.slice(0, atIdx) });
      }
      runs.push({ kind: "mention", text: plainMentionMatch.slice(atIdx) });
    } else if (mdBoldMatch && mdBoldMatch.length > 4) {
      const inner = mdBoldMatch.slice(2, -2);
      runs.push({
        kind: "bold",
        runs: canNest
          ? parseSlackInlineRuns(inner, depth + 1)
          : [{ kind: "text", text: replaceCommonSlackEmoji(inner) }],
      });
    } else if (slackBoldMatch && slackBoldMatch.length > 2) {
      const inner = slackBoldMatch.slice(1, -1);
      runs.push({
        kind: "bold",
        runs: canNest
          ? parseSlackInlineRuns(inner, depth + 1)
          : [{ kind: "text", text: replaceCommonSlackEmoji(inner) }],
      });
    } else if (mdStrikeMatch && mdStrikeMatch.length > 4) {
      const inner = mdStrikeMatch.slice(2, -2);
      runs.push({
        kind: "strike",
        runs: canNest
          ? parseSlackInlineRuns(inner, depth + 1)
          : [{ kind: "text", text: replaceCommonSlackEmoji(inner) }],
      });
    } else if (slackStrikeMatch && slackStrikeMatch.length > 2) {
      const inner = slackStrikeMatch.slice(1, -1);
      runs.push({
        kind: "strike",
        runs: canNest
          ? parseSlackInlineRuns(inner, depth + 1)
          : [{ kind: "text", text: replaceCommonSlackEmoji(inner) }],
      });
    } else if (italicMatch) {
      const underIdx = italicMatch.indexOf("_");
      if (underIdx > 0) {
        runs.push({ kind: "text", text: italicMatch.slice(0, underIdx) });
      }
      const inner = italicMatch.slice(underIdx + 1, -1);
      runs.push({
        kind: "italic",
        runs: canNest
          ? parseSlackInlineRuns(inner, depth + 1)
          : [{ kind: "text", text: replaceCommonSlackEmoji(inner) }],
      });
    } else {
      runs.push({ kind: "text", text: replaceCommonSlackEmoji(raw) });
    }

    lastIndex = start + raw.length;
  }

  if (lastIndex < text.length) {
    runs.push({ kind: "text", text: replaceCommonSlackEmoji(text.slice(lastIndex)) });
  }
  return runs;
}

export function parseSlackRichBlocks(text: string): readonly SlackRichBlock[] {
  if (!text) return [];
  const blocks: SlackRichBlock[] = [];
  const fenceParts = text.split(/```/u);

  for (let idx = 0; idx < fenceParts.length; idx += 1) {
    const part = fenceParts[idx] ?? "";
    const isCodeBlock = idx % 2 === 1 && idx < fenceParts.length - 1;
    if (isCodeBlock) {
      const cleaned = part
        .replace(/^[a-zA-Z0-9_+-]{1,20}\r?\n/u, "")
        .replace(/^\r?\n/u, "")
        .replace(/\r?\n$/u, "");
      if (cleaned.length > 0) {
        blocks.push({ kind: "codeblock", text: cleaned });
      }
      continue;
    }

    const lines = part.split(/\r?\n/u);
    let paragraphLines: string[] = [];
    let quoteLines: string[] = [];
    let orderedItems: SlackListItem[] = [];
    let bulletItems: SlackListItem[] = [];

    const flushParagraph = () => {
      if (paragraphLines.length === 0) return;
      const joined = paragraphLines.join("\n").trim();
      if (joined.length > 0) {
        blocks.push({ kind: "paragraph", runs: parseSlackInlineRuns(joined) });
      }
      paragraphLines = [];
    };

    const flushQuote = () => {
      if (quoteLines.length === 0) return;
      const joined = quoteLines.join("\n").trim();
      if (joined.length > 0) {
        blocks.push({ kind: "blockquote", runs: parseSlackInlineRuns(joined) });
      }
      quoteLines = [];
    };

    const flushOrderedList = () => {
      if (orderedItems.length === 0) return;
      blocks.push({ kind: "ordered_list", items: orderedItems });
      orderedItems = [];
    };

    const flushBulletList = () => {
      if (bulletItems.length === 0) return;
      blocks.push({ kind: "bullet_list", items: bulletItems });
      bulletItems = [];
    };

    const flushAll = () => {
      flushParagraph();
      flushQuote();
      flushOrderedList();
      flushBulletList();
    };

    for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
      const line = lines[lineIdx] ?? "";
      const trimmed = line.trim();
      if (trimmed.length === 0) {
        flushAll();
        continue;
      }

      if (/^(?:-{3,}|\*{3,}|_{3,})$/u.test(trimmed)) {
        flushAll();
        blocks.push({ kind: "divider" });
        continue;
      }

      const headingMatch = /^(#{1,3})\s+(.+)$/u.exec(trimmed);
      if (headingMatch) {
        flushAll();
        const level = Math.min(3, Math.max(1, headingMatch[1]!.length)) as 1 | 2 | 3;
        blocks.push({
          kind: "heading",
          level,
          runs: parseSlackInlineRuns(headingMatch[2]!.trim()),
        });
        continue;
      }

      if (/^>\s?/u.test(line)) {
        flushParagraph();
        flushOrderedList();
        flushBulletList();
        quoteLines.push(line.replace(/^>\s?/u, ""));
        continue;
      }

      const orderedMatch = /^(\s*)(\d+)\.\s+(.+)$/u.exec(line);
      if (orderedMatch) {
        flushParagraph();
        flushQuote();
        flushBulletList();
        const indent = Math.min(3, Math.floor((orderedMatch[1]?.length ?? 0) / 2));
        orderedItems.push({
          key: `ol:${idx}:${lineIdx}`,
          indent,
          marker: `${orderedMatch[2]}.`,
          runs: parseSlackInlineRuns(orderedMatch[3]!.trim()),
        });
        continue;
      }

      const bulletMatch = /^(\s*)(?:[-*•])\s+(.+)$/u.exec(line);
      if (bulletMatch) {
        flushParagraph();
        flushQuote();
        flushOrderedList();
        const indent = Math.min(3, Math.floor((bulletMatch[1]?.length ?? 0) / 2));
        bulletItems.push({
          key: `ul:${idx}:${lineIdx}`,
          indent,
          marker: "•",
          runs: parseSlackInlineRuns(bulletMatch[2]!.trim()),
        });
        continue;
      }

      flushQuote();
      flushOrderedList();
      flushBulletList();
      paragraphLines.push(line);
    }
    flushAll();
  }

  return blocks;
}

export function formatSlackPlainPreview(text: string, maxLength = 60): string {
  const withoutMdLinks = text.replace(MARKDOWN_LINK_RE, (_full, label: string) => label);
  const plain = parseSlackMessageSegments(withoutMdLinks)
    .map((seg) => seg.text)
    .join("")
    .replace(/\s+/gu, " ")
    .trim();
  if (plain.length <= maxLength) return plain;
  return `${plain.slice(0, maxLength - 1)}…`;
}

export function getSlackDayKey(createdAtMs: number): string {
  if (!Number.isFinite(createdAtMs) || createdAtMs <= 0) return "";
  const date = new Date(createdAtMs);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function formatSlackDateDivider(createdAtMs: number): string {
  if (!Number.isFinite(createdAtMs) || createdAtMs <= 0) return "";
  const date = new Date(createdAtMs);
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfDate = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const diffDays = Math.round((startOfToday - startOfDate) / 86_400_000);
  if (diffDays === 0) return "今天";
  if (diffDays === 1) return "昨天";
  const weekdays = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
  const weekday = weekdays[date.getDay()] ?? "";
  if (date.getFullYear() === now.getFullYear()) {
    return `${date.getMonth() + 1}月${date.getDate()}日 ${weekday}`;
  }
  return `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日`;
}

export function formatSlackTimeOnly(createdAtMs: number): string {
  if (!Number.isFinite(createdAtMs) || createdAtMs <= 0) return "";
  const date = new Date(createdAtMs);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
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

export function formatSlackTsTime(ts: string | null): string {
  if (!ts) return "";
  const sec = Number.parseFloat(ts);
  if (!Number.isFinite(sec) || sec <= 0) return "";
  return formatSlackTimestamp(Math.round(sec * 1000));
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

export function pickSlackAvatarToneIndex(seed: string, isBot: boolean, paletteSize = 7): number {
  if (isBot || paletteSize <= 1) return 0;
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  }
  return hash % paletteSize;
}
