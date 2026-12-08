import type { DingTalkMessageCard } from "./types.ts";

export interface DingTalkCardSummary {
  label: string;
  title: string;
  description: string;
  kind?: DingTalkMessageCard["kind"];
  url?: string;
  host?: string;
}

export interface NormalizedHttpUrl {
  url: string;
  host: string;
}

const URL_PATTERN = /(?:dingtalk|https?):\/\/\S+/iu;
const INLINE_URL_GLOBAL = /(?:dingtalk|https?):\/\/\S+/giu;
const SHARE_LINK_PREFIX = /^\s*\[(分享|链接)\]\s*/u;
const EXPLICIT_CARD_PREFIX = /^\s*(?:\[卡片\]|\[卡片消息\])(?:\s+|$)/u;
const EXPLICIT_URL_FIELD = /(?:^|(?<=[\s\n]))url\s*[:：]\s*(\S+)/giu;
const ATTACHED_MENTION_IN_URL =
  /@(?:[\u3400-\u9fff]|([^\s@，。！？,.:;；：()（）]{1,24})[（(]\1[）)])/u;
const URL_STOP_CHAR = /[\s\u3400-\u9fff，。！？；：（）【】《》「」『』、""''<>`"]/u;
const CHAIN_HEADER = /^\s*chains\s*$/iu;
const JSON_LINE = /^\s*[[{]/u;
const TYPED_TEXT =
  /"text"\s*:\s*\{\s*"zh_Hans"\s*:\s*"((?:\\.|[^"\\])*)"\s*\}\s*,\s*"type"\s*:\s*"([A-Z]+)"/gu;
const ZH_TEXT = /"zh_Hans"\s*:\s*"((?:\\.|[^"\\])*)"/gu;
const CHAIN_MARKER = /(?:enroll_chains|"id"\s*:\s*"chains")/iu;
const SPACE = /\s+/gu;
const HORIZONTAL_SPACE = /[ \t]+/gu;
const IMAGE_CONTENT_PATTERN = /<imageContent>[\s\S]*?<\/imageContent>/giu;
const MAX_TITLE = 100;
const MAX_LINK_DESCRIPTION = 200;
const MAX_CARD_DESCRIPTION = 400;
const MAX_WALK_DEPTH = 12;

const CARD_MSGTYPES = new Set([
  "actioncard",
  "link",
  "oa",
  "interactivecard",
  "feedcard",
  "sampleactioncard",
  "samplelink",
]);

const CARD_MARKER_KEYS = new Set([
  "templateId",
  "cardData",
  "cardParamMap",
  "cardTemplateId",
  "cardBizId",
  "actionCard",
  "interactiveCard",
  "feedCard",
  "zh_Hans",
  "createSurface",
  "updateDataModel",
]);

const PREFERRED_URL_KEYS = [
  "pcUrl",
  "pc_message_url",
  "messageUrl",
  "messageURL",
  "message_url",
  "singleURL",
  "singleUrl",
  "actionURL",
  "actionUrl",
  "openUrl",
  "openURL",
  "url",
  "linkUrl",
  "linkURL",
  "link",
  "href",
  "jumpUrl",
  "targetUrl",
  "btnUrl",
  "mobileUrl",
] as const;

const IMAGE_URL_KEY_PATTERN = /(?:pic|img|image|icon|avatar|logo|banner|thumb|media)Url$/iu;

const TITLE_KEYS = ["title", "headerTitle", "header", "subject", "cardTitle", "name"] as const;
const DESCRIPTION_KEYS = [
  "description",
  "desc",
  "summary",
  "content",
  "text",
  "body",
  "markdown",
  "subTitle",
  "subtitle",
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function decodeBasicHtmlEntities(value: string): string {
  return value
    .replace(/&nbsp;/giu, " ")
    .replace(/&lt;/giu, "<")
    .replace(/&gt;/giu, ">")
    .replace(/&quot;/giu, '"')
    .replace(/&#39;/giu, "'")
    .replace(/&amp;/giu, "&");
}

function decoded(value: string): string {
  return value
    .replace(/\\"/gu, '"')
    .replace(/\\n/gu, " ")
    .replace(/\\u([\da-f]{4})/giu, (_, hex: string) =>
      String.fromCharCode(Number.parseInt(hex, 16)),
    )
    .replace(SPACE, " ")
    .trim();
}

function clamp(value: string, limit: number): string {
  const text = value.replace(SPACE, " ").trim();
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

function clampMultiline(value: string, limit: number): string {
  const normalized = value
    .replace(/\r\n?/gu, "\n")
    .split("\n")
    .map((line) => line.replace(HORIZONTAL_SPACE, " ").trim())
    .join("\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
  return normalized.length > limit ? `${normalized.slice(0, limit - 1)}…` : normalized;
}

function countChar(value: string, char: string): number {
  let total = 0;
  for (let i = 0; i < value.length; i += 1) {
    if (value[i] === char) total += 1;
  }
  return total;
}

export function trimExtractedUrlCandidate(rawToken: string): string {
  let token = rawToken;
  const mentionMatch = ATTACHED_MENTION_IN_URL.exec(token);
  if (mentionMatch && mentionMatch.index > 0) {
    token = token.slice(0, mentionMatch.index);
  }
  const stopMatch = URL_STOP_CHAR.exec(token);
  if (stopMatch) {
    token = token.slice(0, stopMatch.index);
  }
  while (token.length > 0) {
    const last = token[token.length - 1] ?? "";
    if (last === ")" && countChar(token, ")") > countChar(token, "(")) {
      token = token.slice(0, -1);
      continue;
    }
    if (last === "]" && countChar(token, "]") > countChar(token, "[")) {
      token = token.slice(0, -1);
      continue;
    }
    if (last === "}" && countChar(token, "}") > countChar(token, "{")) {
      token = token.slice(0, -1);
      continue;
    }
    if (/[.,;:!?']/u.test(last)) {
      token = token.slice(0, -1);
      continue;
    }
    break;
  }
  return token;
}

export function normalizeSafeHttpUrl(rawUrl: string): NormalizedHttpUrl | null {
  let candidate = decodeBasicHtmlEntities(rawUrl).trim();
  if (!candidate) return null;
  if (/^dingtalk:\/\//iu.test(candidate)) {
    try {
      const parsed = new URL(candidate);
      const isPageLink =
        parsed.hostname.toLowerCase() === "dingtalkclient" &&
        parsed.pathname.toLowerCase().replace(/\/+$/u, "") === "/page/link";
      const embedded = parsed.searchParams.get("url");
      if (!isPageLink || !embedded) return null;
      candidate = embedded.trim();
      if (/^https?%3a%2f%2f/iu.test(candidate)) {
        try {
          candidate = decodeURIComponent(candidate).trim();
        } catch {
          // Keep single-decoded value.
        }
      }
    } catch {
      return null;
    }
  }
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (!parsed.hostname) return null;
    return { url: parsed.toString(), host: parsed.host };
  } catch {
    return null;
  }
}

function dedupeRepeatedPhrase(value: string): string {
  const trimmed = value.replace(HORIZONTAL_SPACE, " ").trim();
  if (!trimmed) return "";
  const tokens = trimmed.split(" ");
  if (tokens.length >= 2 && tokens.length % 2 === 0) {
    const half = tokens.length / 2;
    const left = tokens.slice(0, half).join(" ");
    const right = tokens.slice(half).join(" ");
    if (left === right) return left;
  }
  return trimmed;
}

function parseShareOrLinkCard(raw: string): DingTalkMessageCard | null {
  const prefixMatch = SHARE_LINK_PREFIX.exec(raw);
  if (!prefixMatch) return null;
  const label = prefixMatch[1] === "链接" ? "链接" : "分享";
  const body = decodeBasicHtmlEntities(
    raw.slice(prefixMatch[0].length).replace(IMAGE_CONTENT_PATTERN, "\n").replace(/\r\n?/gu, "\n"),
  ).trim();
  if (!body) return null;

  const explicitUrls: NormalizedHttpUrl[] = [];
  const rawUrlTokens = new Set<string>();
  const withoutExplicitUrl = body
    .replace(EXPLICIT_URL_FIELD, (fullMatch, token: string) => {
      if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/u.test(token)) return fullMatch;
      if (!/^(?:https?|dingtalk):\/\//iu.test(token)) {
        rawUrlTokens.add(token);
        return "\n";
      }
      const trimmedToken = trimExtractedUrlCandidate(token);
      if (!trimmedToken) return fullMatch;
      rawUrlTokens.add(trimmedToken);
      const safe = normalizeSafeHttpUrl(trimmedToken);
      if (safe) {
        explicitUrls.push(safe);
        rawUrlTokens.add(safe.url);
      }
      const trailing = token.slice(trimmedToken.length);
      return trailing ? `\n${trailing}` : "\n";
    })
    .replace(/(?:^|[\s\n])url\s*[:：]\s*$/giu, "");

  const inlineUrls: NormalizedHttpUrl[] = [];
  const textSegments: string[] = [];
  let cursor = 0;
  for (const match of withoutExplicitUrl.matchAll(INLINE_URL_GLOBAL)) {
    const start = match.index ?? 0;
    const rawCandidate = match[0] ?? "";
    const trimmedToken = trimExtractedUrlCandidate(rawCandidate);
    if (!trimmedToken) continue;
    textSegments.push(withoutExplicitUrl.slice(cursor, start));
    rawUrlTokens.add(trimmedToken);
    const safe = normalizeSafeHttpUrl(trimmedToken);
    if (safe) {
      inlineUrls.push(safe);
      rawUrlTokens.add(safe.url);
    }
    cursor = start + trimmedToken.length;
  }
  textSegments.push(withoutExplicitUrl.slice(cursor));

  const primaryUrl = explicitUrls[0] ?? inlineUrls[0] ?? null;

  const chunks: string[] = [];
  const seenChunks = new Set<string>();
  for (const segment of textSegments) {
    for (const rawLine of segment.split("\n")) {
      const cleaned = dedupeRepeatedPhrase(rawLine);
      if (!cleaned) continue;
      if (/^[-|:：·•—]+$/u.test(cleaned)) continue;
      if (rawUrlTokens.has(cleaned)) continue;
      if (primaryUrl && (cleaned === primaryUrl.url || cleaned === primaryUrl.host)) continue;
      if (seenChunks.has(cleaned)) continue;
      seenChunks.add(cleaned);
      chunks.push(cleaned);
    }
  }

  const title = chunks[0] ?? "";
  const descriptionParts = chunks.slice(1).filter((part) => part !== title);
  const description = descriptionParts.join(" ").trim();

  if (primaryUrl) {
    const finalTitle = clamp(title || primaryUrl.host || primaryUrl.url, MAX_TITLE);
    const finalDescription =
      description && description !== finalTitle ? clamp(description, MAX_LINK_DESCRIPTION) : "";
    return {
      kind: "link",
      label,
      title: finalTitle,
      ...(finalDescription ? { description: finalDescription } : {}),
      url: primaryUrl.url,
      ...(primaryUrl.host ? { host: primaryUrl.host } : {}),
    };
  }

  if (!title) return null;
  const finalTitle = clamp(title, MAX_TITLE);
  const finalDescription =
    description && description !== finalTitle
      ? clampMultiline(description, MAX_CARD_DESCRIPTION)
      : "";
  return {
    kind: "card",
    label,
    title: finalTitle,
    ...(finalDescription ? { description: finalDescription } : {}),
  };
}

function jsonValue(line: string): unknown {
  try {
    return JSON.parse(line) as unknown;
  } catch {
    return null;
  }
}

function textIn(value: unknown): string {
  if (!isRecord(value)) return "";
  const text = value.text;
  if (!isRecord(text)) return "";
  const zh = text.zh_Hans;
  return typeof zh === "string" ? decoded(zh) : "";
}

function typedTexts(value: unknown, out: { type: string; text: string }[], depth = 0): void {
  if (depth > MAX_WALK_DEPTH) return;
  if (Array.isArray(value)) {
    for (const item of value) typedTexts(item, out, depth + 1);
    return;
  }
  if (!isRecord(value)) return;
  const type = typeof value.type === "string" ? value.type : "";
  const text = textIn(value);
  if (type && text) out.push({ type, text });
  for (const [key, child] of Object.entries(value)) {
    if (key === "text" || typeof child !== "object" || child === null) continue;
    typedTexts(child, out, depth + 1);
  }
}

function zhTexts(line: string, parsed: unknown): string[] {
  const texts: string[] = [];
  if (parsed !== null) {
    const walk = (value: unknown, depth = 0): void => {
      if (depth > MAX_WALK_DEPTH) return;
      if (Array.isArray(value)) {
        for (const item of value) walk(item, depth + 1);
        return;
      }
      if (!isRecord(value)) return;
      const zh = value.zh_Hans;
      if (typeof zh === "string" && zh.trim()) texts.push(decoded(zh));
      for (const [key, child] of Object.entries(value)) {
        if (key === "zh_Hans" || typeof child !== "object" || child === null) continue;
        walk(child, depth + 1);
      }
    };
    walk(parsed);
  }
  if (texts.length === 0) {
    for (const match of line.matchAll(ZH_TEXT)) {
      const text = decoded(match[1] ?? "");
      if (text) texts.push(text);
    }
  }
  return texts;
}

function chainDescription(value: string): string {
  const match = /^.+发起[，,]\s*(.+)$/u.exec(value);
  return clamp(match?.[1] ?? value, MAX_LINK_DESCRIPTION);
}

function extractTextValue(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (!isRecord(value)) return "";
  if (typeof value.zh_Hans === "string" && value.zh_Hans.trim()) return decoded(value.zh_Hans);
  if (typeof value.text === "string" && value.text.trim()) return value.text.trim();
  if (isRecord(value.text)) return extractTextValue(value.text);
  if (typeof value.content === "string" && value.content.trim()) return value.content.trim();
  return "";
}

function extractPreferredUrl(value: unknown, depth = 0): NormalizedHttpUrl | null {
  if (depth > MAX_WALK_DEPTH || value === null || value === undefined) return null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      const nested = jsonValue(trimmed);
      if (nested !== null) return extractPreferredUrl(nested, depth + 1);
    }
    return null;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = extractPreferredUrl(item, depth + 1);
      if (found) return found;
    }
    return null;
  }
  if (!isRecord(value)) return null;

  for (const key of PREFERRED_URL_KEYS) {
    const candidate = value[key];
    if (typeof candidate === "string" && candidate.trim()) {
      const safe = normalizeSafeHttpUrl(candidate);
      if (safe) return safe;
    }
  }

  for (const [key, child] of Object.entries(value)) {
    if (IMAGE_URL_KEY_PATTERN.test(key)) continue;
    if (typeof child === "string") {
      if (/^dingtalk:\/\/dingtalkclient\/page\/link\?/iu.test(child.trim())) {
        const safe = normalizeSafeHttpUrl(child);
        if (safe) return safe;
      }
      if (child.trim().startsWith("{") || child.trim().startsWith("[")) {
        const nested = jsonValue(child.trim());
        if (nested !== null) {
          const found = extractPreferredUrl(nested, depth + 1);
          if (found) return found;
        }
      }
      continue;
    }
    if (typeof child === "object" && child !== null) {
      const found = extractPreferredUrl(child, depth + 1);
      if (found) return found;
    }
  }
  return null;
}

function hasCardMarkersInValue(value: unknown, depth = 0): boolean {
  if (depth > MAX_WALK_DEPTH || value === null || value === undefined) return false;
  if (typeof value === "string") {
    return /^dingtalk:\/\//iu.test(value.trim()) || /enroll_chains/iu.test(value);
  }
  if (Array.isArray(value)) {
    return value.some((item) => hasCardMarkersInValue(item, depth + 1));
  }
  if (!isRecord(value)) return false;

  if (isRecord(value.header) && Array.isArray(value.contents)) return true;

  for (const [key, child] of Object.entries(value)) {
    if (CARD_MARKER_KEYS.has(key)) return true;
    if (
      key.toLowerCase() === "msgtype" &&
      typeof child === "string" &&
      CARD_MSGTYPES.has(child.toLowerCase())
    ) {
      return true;
    }
    if (key === "id" && child === "chains") return true;
    if (
      key === "oa" &&
      isRecord(child) &&
      ("head" in child || "body" in child || "message_url" in child || "pc_message_url" in child)
    ) {
      return true;
    }
    if (
      key === "link" &&
      isRecord(child) &&
      ("messageUrl" in child ||
        "messageURL" in child ||
        ("title" in child && ("url" in child || "text" in child)))
    ) {
      return true;
    }
    if (hasCardMarkersInValue(child, depth + 1)) return true;
  }
  return false;
}

function formatOaForm(form: unknown): string {
  if (!Array.isArray(form)) return "";
  const lines: string[] = [];
  for (const item of form) {
    if (!isRecord(item)) continue;
    const key = typeof item.key === "string" ? item.key.trim() : "";
    const val = typeof item.value === "string" ? item.value.trim() : "";
    if (key && val)
      lines.push(`${key}${key.endsWith(":") || key.endsWith("：") ? " " : "："}${val}`);
    else if (val) lines.push(val);
  }
  return lines.join("\n");
}

function extractContentsText(contents: unknown): string {
  if (!Array.isArray(contents)) return "";
  const lines: string[] = [];
  for (const item of contents) {
    if (!isRecord(item)) continue;
    const text = extractTextValue(item);
    if (text) lines.push(text);
    if (Array.isArray(item.fields)) {
      for (const field of item.fields) {
        if (!isRecord(field)) continue;
        const fieldText = extractTextValue(field.text ?? field.value ?? field);
        if (fieldText) lines.push(fieldText);
      }
    }
  }
  return lines.join("\n").trim();
}

function pickFromRecord(source: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const raw = source[key];
    const extracted = extractTextValue(raw);
    if (extracted) return extracted;
  }
  return "";
}

function extractParamMapCandidates(value: Record<string, unknown>): Record<string, unknown>[] {
  const candidates: Record<string, unknown>[] = [];
  const push = (entry: unknown): void => {
    if (typeof entry === "string") {
      const trimmed = entry.trim();
      if (trimmed.startsWith("{")) {
        const parsed = jsonValue(trimmed);
        if (isRecord(parsed)) candidates.push(parsed);
      }
      return;
    }
    if (isRecord(entry)) candidates.push(entry);
  };
  const interactive = isRecord(value.interactiveCard) ? value.interactiveCard : value;
  const cardData = interactive.cardData;
  if (isRecord(cardData)) {
    push(cardData.cardParamMap);
    push(cardData);
    if (isRecord(cardData.cardParamMap)) {
      for (const nested of Object.values(cardData.cardParamMap)) {
        if (typeof nested === "string" && nested.trim().startsWith("{")) {
          push(nested);
        }
      }
    }
  } else {
    push(cardData);
  }
  push(interactive.cardParamMap);
  push(interactive);
  return candidates;
}

function extractStandardJsonCard(root: Record<string, unknown>): DingTalkMessageCard | null {
  const msgtype = typeof root.msgtype === "string" ? root.msgtype.toLowerCase() : "";

  // 1. link card
  const linkObj = isRecord(root.link) ? root.link : msgtype === "link" ? root : null;
  if (linkObj) {
    const title = extractTextValue(linkObj.title);
    const description =
      extractTextValue(linkObj.text) || extractTextValue(linkObj.description) || "";
    const url = extractPreferredUrl(linkObj) ?? extractPreferredUrl(root);
    if (title || url) {
      const finalTitle = clamp(title || url?.host || url?.url || "", MAX_TITLE);
      const finalDescription =
        description && description !== finalTitle ? clamp(description, MAX_LINK_DESCRIPTION) : "";
      return {
        kind: url ? "link" : "card",
        label: "链接",
        title: finalTitle,
        ...(finalDescription ? { description: finalDescription } : {}),
        ...(url ? { url: url.url, host: url.host } : {}),
      };
    }
  }

  // 2. actionCard
  const actionObj = isRecord(root.actionCard)
    ? root.actionCard
    : msgtype === "actioncard" || msgtype === "sampleactioncard"
      ? root
      : null;
  if (actionObj) {
    const title = extractTextValue(actionObj.title);
    const description =
      extractTextValue(actionObj.text) ||
      extractTextValue(actionObj.markdown) ||
      extractTextValue(actionObj.description) ||
      "";
    const url = extractPreferredUrl(actionObj) ?? extractPreferredUrl(root);
    if (title || description || url) {
      const finalTitle = clamp(title || url?.host || "卡片消息", MAX_TITLE);
      const finalDescription =
        description && description !== finalTitle
          ? clampMultiline(description, MAX_CARD_DESCRIPTION)
          : "";
      return {
        kind: "card",
        label: "卡片",
        title: finalTitle,
        ...(finalDescription ? { description: finalDescription } : {}),
        ...(url ? { url: url.url, host: url.host } : {}),
      };
    }
  }

  // 3. feedCard
  const feedObj = isRecord(root.feedCard) ? root.feedCard : msgtype === "feedcard" ? root : null;
  if (feedObj && Array.isArray(feedObj.links)) {
    const items = feedObj.links.filter(isRecord);
    const first = items[0];
    if (first) {
      const title = extractTextValue(first.title);
      const url = extractPreferredUrl(first) ?? extractPreferredUrl(feedObj);
      const restTitles = items
        .slice(1)
        .map((item) => extractTextValue(item.title))
        .filter(Boolean);
      const description = restTitles.join(" · ");
      if (title || url) {
        return {
          kind: url ? "link" : "card",
          label: "卡片",
          title: clamp(title || url?.host || "卡片消息", MAX_TITLE),
          ...(description ? { description: clamp(description, MAX_LINK_DESCRIPTION) } : {}),
          ...(url ? { url: url.url, host: url.host } : {}),
        };
      }
    }
  }

  // 4. oa card
  const oaObj = isRecord(root.oa) ? root.oa : msgtype === "oa" ? root : null;
  if (oaObj) {
    const headText = isRecord(oaObj.head) ? extractTextValue(oaObj.head) : "";
    const bodyObj = isRecord(oaObj.body) ? oaObj.body : null;
    const bodyTitle = bodyObj ? extractTextValue(bodyObj.title) : "";
    const title = bodyTitle || headText;
    const bodyContent = bodyObj ? extractTextValue(bodyObj.content) : "";
    const formText = bodyObj ? formatOaForm(bodyObj.form) : "";
    const description = [bodyContent, formText].filter(Boolean).join("\n");
    const url = extractPreferredUrl(oaObj) ?? extractPreferredUrl(root);
    if (title || description || url) {
      const finalTitle = clamp(title || url?.host || "办公通知", MAX_TITLE);
      const label = headText && headText !== finalTitle ? clamp(headText, 16) : "卡片";
      const finalDescription =
        description && description !== finalTitle
          ? clampMultiline(description, MAX_CARD_DESCRIPTION)
          : "";
      return {
        kind: "card",
        label,
        title: finalTitle,
        ...(finalDescription ? { description: finalDescription } : {}),
        ...(url ? { url: url.url, host: url.host } : {}),
      };
    }
  }

  // 5. CardKit header + contents
  if (isRecord(root.header) && Array.isArray(root.contents)) {
    const title =
      extractTextValue(root.header.title) || extractTextValue(root.header.subTitle) || "";
    const description = extractContentsText(root.contents);
    const url = extractPreferredUrl(root);
    if (title || description || url) {
      const finalTitle = clamp(title || url?.host || "卡片消息", MAX_TITLE);
      const finalDescription =
        description && description !== finalTitle
          ? clampMultiline(description, MAX_CARD_DESCRIPTION)
          : "";
      return {
        kind: "card",
        label: "卡片",
        title: finalTitle,
        ...(finalDescription ? { description: finalDescription } : {}),
        ...(url ? { url: url.url, host: url.host } : {}),
      };
    }
  }

  // 6. interactiveCard / cardData / cardParamMap
  const candidates = extractParamMapCandidates(root);
  let title = "";
  let description = "";
  for (const candidate of candidates) {
    if (!title) title = pickFromRecord(candidate, TITLE_KEYS);
    if (!description) {
      const picked = pickFromRecord(candidate, DESCRIPTION_KEYS);
      if (picked && picked !== title) description = picked;
    }
  }
  const url = extractPreferredUrl(root);
  if (title || description || url) {
    const finalTitle = clamp(title || url?.host || "卡片消息", MAX_TITLE);
    const finalDescription =
      description && description !== finalTitle
        ? clampMultiline(description, MAX_CARD_DESCRIPTION)
        : "";
    return {
      kind: "card",
      label: "卡片",
      title: finalTitle,
      ...(finalDescription ? { description: finalDescription } : {}),
      ...(url ? { url: url.url, host: url.host } : {}),
    };
  }

  return null;
}

function parseJsonOrChainCard(raw: string): DingTalkMessageCard | null {
  const stripped = raw.replace(EXPLICIT_CARD_PREFIX, "").trim();
  if (!stripped) return null;

  const lines = stripped
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return null;

  const chain = CHAIN_HEADER.test(lines[0] ?? "");
  const wholeParsed = jsonValue(stripped);
  const parsedLines = wholeParsed !== null ? [wholeParsed] : lines.map((line) => jsonValue(line));
  const hasAnyParsedJson = parsedLines.some((entry) => entry !== null);

  let hasCardMarkers = chain || CHAIN_MARKER.test(stripped) || ZH_TEXT.test(stripped);
  ZH_TEXT.lastIndex = 0;
  if (!hasCardMarkers) {
    for (const parsed of parsedLines) {
      if (parsed !== null && hasCardMarkersInValue(parsed)) {
        hasCardMarkers = true;
        break;
      }
    }
  }

  if (!hasCardMarkers) return null;

  const typed: { type: string; text: string }[] = [];
  const untyped: string[] = [];
  let mentionsChain = false;
  let extractedUrl: NormalizedHttpUrl | null = null;

  if (wholeParsed !== null) {
    typedTexts(wholeParsed, typed);
    const texts = zhTexts(stripped, wholeParsed);
    untyped.push(...texts);
    if (CHAIN_MARKER.test(stripped) || texts.some((text) => /群接龙/u.test(text))) {
      mentionsChain = true;
    }
    extractedUrl = extractPreferredUrl(wholeParsed);
  } else {
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? "";
      const value = parsedLines[i] ?? null;
      if (value !== null) {
        typedTexts(value, typed);
        extractedUrl ??= extractPreferredUrl(value);
      }
      for (const match of line.matchAll(TYPED_TEXT)) {
        typed.push({ type: match[2] ?? "", text: decoded(match[1] ?? "") });
      }
      const texts = zhTexts(line, value);
      untyped.push(...texts);
      if (CHAIN_MARKER.test(line) || texts.some((text) => /群接龙/u.test(text))) {
        mentionsChain = true;
      }
    }
  }

  if (!extractedUrl && !hasAnyParsedJson) {
    for (const match of stripped.matchAll(INLINE_URL_GLOBAL)) {
      const safe = normalizeSafeHttpUrl(trimExtractedUrlCandidate(match[0] ?? ""));
      if (safe) {
        extractedUrl = safe;
        break;
      }
    }
  }

  let title = typed.find((entry) => entry.type === "TITLE")?.text ?? "";
  let description = typed.find((entry) => entry.type === "DESCRIPTION")?.text ?? "";
  if (!title) {
    const unique = [...new Set(untyped)].filter((text) => !/^群接龙$/u.test(text));
    title = unique[0] ?? "";
    description = description || (unique[1] ?? "");
  }

  if (chain || mentionsChain) {
    const finalDescription = description ? chainDescription(description) : "";
    return {
      kind: "chain",
      label: "群接龙",
      title: clamp(title || "群接龙", MAX_TITLE),
      ...(finalDescription ? { description: finalDescription } : {}),
      ...(extractedUrl ? { url: extractedUrl.url, host: extractedUrl.host } : {}),
    };
  }

  if (title) {
    const finalTitle = clamp(title, MAX_TITLE);
    const finalDescription =
      description && description !== finalTitle
        ? clampMultiline(description, MAX_CARD_DESCRIPTION)
        : "";
    return {
      kind: "card",
      label: "卡片",
      title: finalTitle,
      ...(finalDescription ? { description: finalDescription } : {}),
      ...(extractedUrl ? { url: extractedUrl.url, host: extractedUrl.host } : {}),
    };
  }

  if (isRecord(wholeParsed)) {
    const standard = extractStandardJsonCard(wholeParsed);
    if (standard) return standard;
  } else {
    for (const parsed of parsedLines) {
      if (isRecord(parsed)) {
        const standard = extractStandardJsonCard(parsed);
        if (standard) return standard;
      }
    }
  }

  if (extractedUrl) {
    return {
      kind: "link",
      label: "卡片",
      title: clamp(extractedUrl.host || extractedUrl.url, MAX_TITLE),
      url: extractedUrl.url,
      host: extractedUrl.host,
    };
  }

  if (hasAnyParsedJson) {
    return {
      kind: "unsupported",
      label: "卡片",
      title: "在钉钉中查看",
    };
  }

  return null;
}

export function parseDingTalkCard(raw: string): DingTalkMessageCard | null {
  const shareOrLink = parseShareOrLinkCard(raw);
  if (shareOrLink) return shareOrLink;
  return parseJsonOrChainCard(raw);
}

export function parseDingTalkCardSummary(body: string): DingTalkCardSummary | null {
  const card = parseDingTalkCard(body);
  if (!card || card.kind === "unsupported") return null;
  return {
    kind: card.kind,
    label:
      card.label ?? (card.kind === "link" ? "链接" : card.kind === "chain" ? "群接龙" : "卡片"),
    title: card.title,
    description: card.description ?? "",
    ...(card.url ? { url: card.url } : {}),
    ...(card.host ? { host: card.host } : {}),
  };
}

export function formatDingTalkCardSummary(summary: DingTalkCardSummary): string {
  const body = [
    summary.title,
    summary.description ? summary.description.replace(SPACE, " ").trim() : "",
  ]
    .filter(Boolean)
    .join(" · ");
  return body ? `[${summary.label}] ${body}` : `[${summary.label}] 在钉钉中查看`;
}

function isPayloadLine(line: string): boolean {
  return JSON_LINE.test(line) || URL_PATTERN.test(line) || CHAIN_HEADER.test(line);
}

export function compactDingTalkPreview(body: string, limit = 160): string {
  const card = parseDingTalkCard(body);
  if (card) {
    if (card.kind === "unsupported") return "[卡片] 在钉钉中查看";
    return clamp(
      formatDingTalkCardSummary({
        label: card.label ?? "卡片",
        title: card.title,
        description: card.description ?? "",
      }),
      limit,
    );
  }
  const kept = body
    .split(/\r?\n/u)
    .map((line) => line.replace(URL_PATTERN, " ").replace(SPACE, " ").trim())
    .filter((line) => line.length > 0 && !isPayloadLine(line));
  const text = clamp(kept.join(" "), limit);
  return text || "在钉钉中查看";
}
