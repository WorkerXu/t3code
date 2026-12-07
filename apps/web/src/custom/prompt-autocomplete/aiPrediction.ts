import { collectComposerModelMentions } from "@t3tools/client-runtime/composer-model-mentions";

const CJK_CHAR_PATTERN =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;
const LETTER_OR_DIGIT_PATTERN = /[\p{L}\p{N}]/gu;
const CLAUSE_PUNCT_PATTERN = /[，。；！？、,.!?;:：]/u;
const ASCII_WORD_CHUNK_PATTERN = /^[ \t]*[a-zA-Z0-9._/-]+(?:[ \t](?=[a-zA-Z0-9]))?/u;
const CONTEXT_LINK_PATTERN =
  /!?\[[^[\]\n]{0,200}\]\(t3-context:\/\/v1\/[a-z][a-z0-9-]{0,39}\/[a-z0-9_-]{1,128}\)/gi;

export const AI_PREDICTION_DEFAULT_DEBOUNCE_MS = 160;
const AI_PREDICTION_CACHE_TTL_MS = 60_000;
const AI_PREDICTION_MAX_CACHE_ENTRIES = 24;
const MIN_AUTO_CJK_CHARS = 2;
const MIN_AUTO_NON_SPACE_CHARS = 6;
const MIN_AUTO_MEANINGFUL_CHARS = 2;
const MAX_WIRE_PREFIX_CHARS = 1_200;
const MAX_WIRE_SUFFIX_CHARS = 240;

const STANDALONE_SHORT_CJK_REPLIES: ReadonlySet<string> = new Set([
  "好的",
  "可以",
  "收到",
  "谢谢",
  "不用",
  "没有",
  "是的",
  "不是",
  "行吧",
  "好吧",
  "对的",
  "嗯嗯",
  "辛苦",
  "搞定",
]);

const TERMINAL_SENTENCE_END_PATTERN = /[。！？.!?吗呢吧][ \t]*$/u;

const GRAPHEME_SEGMENTER =
  typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : null;

const CJK_WORD_SEGMENTER =
  typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter("zh-CN", { granularity: "word" })
    : null;

export interface ClientPredictionCacheEntry {
  readonly scopeKey: string;
  readonly prefix: string;
  readonly completion: string;
  readonly replaceChars: number;
  readonly expiresAt: number;
}

export interface ClientPredictionCacheHit {
  readonly completion: string;
  readonly replaceChars: number;
}

function splitGraphemes(text: string): string[] {
  if (!text) return [];
  if (GRAPHEME_SEGMENTER) {
    return Array.from(GRAPHEME_SEGMENTER.segment(text), (item) => item.segment);
  }
  return [...text];
}

function stripInlineChipsForLengthCheck(prompt: string): string {
  const mentions = collectComposerModelMentions(prompt);
  let rebuilt = "";
  let cursor = 0;
  for (const mention of mentions) {
    rebuilt += prompt.slice(cursor, mention.start);
    rebuilt += " ";
    cursor = mention.end;
  }
  rebuilt += prompt.slice(cursor);
  return rebuilt.replace(CONTEXT_LINK_PATTERN, " ").trim();
}

export function shouldAutoTriggerAiPrediction(prompt: string, expandedCursor: number): boolean {
  if (expandedCursor !== prompt.length) return false;
  const trimmed = prompt.trim();
  if (trimmed.length === 0 || prompt.trimStart().startsWith("/")) return false;
  // Ignore trailing line break right after Enter / Shift+Enter.
  if (/\r?\n$/u.test(prompt)) return false;

  const prose = stripInlineChipsForLengthCheck(prompt);
  if (prose.length === 0) return false;

  const meaningfulMatches = prose.match(LETTER_OR_DIGIT_PATTERN);
  if (!meaningfulMatches || meaningfulMatches.length < MIN_AUTO_MEANINGFUL_CHARS) {
    return false;
  }

  const cjkMatches = prose.match(CJK_CHAR_PATTERN);
  if (cjkMatches && cjkMatches.length >= MIN_AUTO_CJK_CHARS) {
    if (cjkMatches.length === 2 && STANDALONE_SHORT_CJK_REPLIES.has(prose.trim())) {
      return false;
    }
    return true;
  }
  const nonSpaceChars = prose.replace(/\s+/gu, "").length;
  return nonSpaceChars >= MIN_AUTO_NON_SPACE_CHARS;
}

export function shouldContinueAfterAccept(
  promptAfterAccept: string,
  acceptedCompletion: string,
): boolean {
  if (promptAfterAccept.trim().length < 4 || acceptedCompletion.trim().length === 0) {
    return false;
  }
  return !TERMINAL_SENTENCE_END_PATTERN.test(acceptedCompletion);
}

export function sliceBoundedPredictWirePayload(
  prompt: string,
  expandedCursor: number,
): { readonly prefix: string; readonly suffix: string } {
  const safeCursor = Math.max(0, Math.min(prompt.length, expandedCursor));
  const rawPrefix = prompt.slice(0, safeCursor);
  const rawSuffix = prompt.slice(safeCursor);

  let prefixStart = Math.max(0, rawPrefix.length - MAX_WIRE_PREFIX_CHARS);
  if (prefixStart > 0) {
    for (const mention of collectComposerModelMentions(rawPrefix)) {
      if (mention.start < prefixStart && mention.end > prefixStart) {
        prefixStart = mention.end;
        break;
      }
    }
    const linkRegex = new RegExp(CONTEXT_LINK_PATTERN.source, CONTEXT_LINK_PATTERN.flags);
    for (const match of rawPrefix.matchAll(linkRegex)) {
      const start = match.index;
      const end = start + match[0].length;
      if (start < prefixStart && end > prefixStart) {
        prefixStart = end;
        break;
      }
    }
    const code = rawPrefix.charCodeAt(prefixStart);
    if (code >= 0xdc00 && code <= 0xdfff) {
      prefixStart += 1;
    }
  }

  let suffixEnd = Math.min(rawSuffix.length, MAX_WIRE_SUFFIX_CHARS);
  if (suffixEnd < rawSuffix.length) {
    for (const mention of collectComposerModelMentions(rawSuffix)) {
      if (mention.start < suffixEnd && mention.end > suffixEnd) {
        suffixEnd = mention.start;
        break;
      }
    }
    const linkRegex = new RegExp(CONTEXT_LINK_PATTERN.source, CONTEXT_LINK_PATTERN.flags);
    for (const match of rawSuffix.matchAll(linkRegex)) {
      const start = match.index;
      const end = start + match[0].length;
      if (start < suffixEnd && end > suffixEnd) {
        suffixEnd = start;
        break;
      }
    }
    if (suffixEnd > 0) {
      const prevCode = rawSuffix.charCodeAt(suffixEnd - 1);
      if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
        suffixEnd -= 1;
      }
    }
  }

  return {
    prefix: rawPrefix.slice(prefixStart),
    suffix: rawSuffix.slice(0, suffixEnd),
  };
}

function humanizeModelSlugFallback(model: string): string {
  const leaf = model.split("/").pop()?.trim() || model.trim();
  if (!leaf) return model;
  return leaf
    .replace(/^gpt-/i, "GPT-")
    .replace(/^claude-/i, "Claude ")
    .replace(/^gemini-/i, "Gemini ")
    .replace(/-(\d+)-(\d+)$/u, " $1.$2")
    .replace(/-/gu, " ")
    .replace(/\b([a-z])/gu, (m) => m.toUpperCase())
    .replace(/\s+/gu, " ")
    .trim();
}

/** Converts raw `model:instance/slug` tokens into readable short names for ghost preview only. */
export function formatInlineAutocompleteDisplay(
  rawCompletion: string,
  resolveModelLabel?: (instanceId: string, model: string) => string | null,
): string {
  const mentions = collectComposerModelMentions(rawCompletion);
  if (mentions.length === 0) return rawCompletion;

  let out = "";
  let cursor = 0;
  for (const mention of mentions) {
    out += rawCompletion.slice(cursor, mention.start);
    const resolved = resolveModelLabel?.(mention.instanceId, mention.model);
    const label =
      resolved && resolved.trim().length > 0
        ? resolved.trim()
        : humanizeModelSlugFallback(mention.model);
    out += `@${label}`;
    cursor = mention.end;
  }
  out += rawCompletion.slice(cursor);
  return out;
}

export function takeNextCompletionChunk(suffix: string): string {
  if (suffix.length === 0) return "";

  // Accept a leading `model:instance/slug` mention atomically so partial accept never splits a chip.
  const leadingSpaceMatch = /^[ \t]*/u.exec(suffix);
  const leadingSpaces = leadingSpaceMatch?.[0] ?? "";
  const afterSpaces = suffix.slice(leadingSpaces.length);
  const firstMention = collectComposerModelMentions(afterSpaces)[0];
  if (firstMention && firstMention.start === 0) {
    const endAfterMention = leadingSpaces.length + firstMention.end;
    const trailingSpace = suffix[endAfterMention] === " " ? 1 : 0;
    return suffix.slice(0, endAfterMention + trailingSpace);
  }

  const graphemes = splitGraphemes(suffix);
  if (graphemes.length <= 6) return suffix;

  // Prefer accepting a complete ASCII/code token when the continuation starts with one.
  const asciiMatch = suffix.match(ASCII_WORD_CHUNK_PATTERN);
  if (asciiMatch?.[0] && asciiMatch[0].trim().length > 0) {
    return asciiMatch[0];
  }

  // Prefer breaking right after the first clause punctuation within the next 14 graphemes.
  const punctLimit = Math.min(graphemes.length, 14);
  for (let i = 1; i < punctLimit; i += 1) {
    if (CLAUSE_PUNCT_PATTERN.test(graphemes[i]!)) {
      const candidate = graphemes.slice(0, i + 1).join("");
      const remainderCount = graphemes.length - (i + 1);
      return remainderCount <= 2 ? suffix : candidate;
    }
  }

  // Otherwise take a natural Chinese word-aligned chunk (~4+ graphemes) without splitting words or model tokens.
  const modelBoundaryOffset = firstMention ? leadingSpaces.length + firstMention.start : -1;
  let candidate = "";
  if (CJK_WORD_SEGMENTER) {
    let acc = "";
    let accGraphemes = 0;
    for (const seg of CJK_WORD_SEGMENTER.segment(suffix)) {
      const nextAcc = acc + seg.segment;
      if (modelBoundaryOffset > 0 && nextAcc.length > modelBoundaryOffset) {
        break;
      }
      acc = nextAcc;
      accGraphemes += splitGraphemes(seg.segment).length;
      if (accGraphemes >= 4) break;
    }
    candidate = acc;
  }
  if (candidate.length === 0) {
    candidate = graphemes.slice(0, 4).join("");
  }
  if (modelBoundaryOffset > 0 && modelBoundaryOffset < candidate.length) {
    return suffix.slice(0, modelBoundaryOffset);
  }
  const remainingGraphemes = graphemes.length - splitGraphemes(candidate).length;
  return remainingGraphemes <= 2 ? suffix : candidate;
}

export function lookupClientPredictionCache(
  cache: Map<string, ClientPredictionCacheEntry>,
  scopeKey: string,
  prefix: string,
  nowMs: number,
): ClientPredictionCacheHit | null {
  const exactKey = `${scopeKey}\0${prefix}`;
  const exact = cache.get(exactKey);
  if (exact) {
    if (exact.expiresAt > nowMs) {
      cache.delete(exactKey);
      cache.set(exactKey, exact);
      return { completion: exact.completion, replaceChars: exact.replaceChars };
    }
    cache.delete(exactKey);
  }

  let best: { readonly prefixLen: number; readonly completion: string } | null = null;
  for (const [key, entry] of cache.entries()) {
    if (entry.expiresAt <= nowMs) {
      cache.delete(key);
      continue;
    }
    if (entry.scopeKey !== scopeKey || entry.completion.length === 0 || entry.replaceChars > 0) {
      continue;
    }
    if (prefix.length <= entry.prefix.length || !prefix.startsWith(entry.prefix)) continue;
    const typedDelta = prefix.slice(entry.prefix.length);
    if (entry.completion.startsWith(typedDelta) && entry.completion.length > typedDelta.length) {
      if (!best || entry.prefix.length >= best.prefixLen) {
        best = {
          prefixLen: entry.prefix.length,
          completion: entry.completion.slice(typedDelta.length),
        };
      }
    }
  }

  return best ? { completion: best.completion, replaceChars: 0 } : null;
}

export function storeClientPredictionCache(
  cache: Map<string, ClientPredictionCacheEntry>,
  scopeKey: string,
  prefix: string,
  completion: string,
  replaceChars: number,
  nowMs: number,
): void {
  // Never cache empty predictions so transient abstains do not block retries.
  if (completion.length === 0) return;
  const key = `${scopeKey}\0${prefix}`;
  cache.delete(key);
  cache.set(key, {
    scopeKey,
    prefix,
    completion,
    replaceChars,
    expiresAt: nowMs + AI_PREDICTION_CACHE_TTL_MS,
  });
  while (cache.size > AI_PREDICTION_MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}
