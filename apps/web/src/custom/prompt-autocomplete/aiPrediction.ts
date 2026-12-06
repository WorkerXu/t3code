const CJK_CHAR_PATTERN =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;
const CLAUSE_PUNCT_PATTERN = /[，。；！？、,.!?;:：]/u;
const ASCII_WORD_CHUNK_PATTERN = /^[ \t]*[a-zA-Z0-9._/-]+(?:[ \t](?=[a-zA-Z0-9]))?/u;
const MODEL_MENTION_PATTERN = /(?<![^\s,(["'])model:[a-zA-Z][a-zA-Z0-9_-]*\/[^\s,"']+/gu;
const CONTEXT_LINK_PATTERN =
  /!?\[[^[\]\n]{0,200}\]\(t3-context:\/\/v1\/[a-z][a-z0-9-]{0,39}\/[a-z0-9_-]{1,128}\)/gi;

export const AI_PREDICTION_DEFAULT_DEBOUNCE_MS = 160;
const AI_PREDICTION_CACHE_TTL_MS = 60_000;
const AI_PREDICTION_MAX_CACHE_ENTRIES = 24;
const MIN_AUTO_CJK_CHARS = 4;
const MIN_AUTO_NON_SPACE_CHARS = 8;

export interface ClientPredictionCacheEntry {
  readonly scopeKey: string;
  readonly prefix: string;
  readonly completion: string;
  readonly expiresAt: number;
}

function stripInlineChipsForLengthCheck(prompt: string): string {
  return prompt.replace(MODEL_MENTION_PATTERN, " ").replace(CONTEXT_LINK_PATTERN, " ").trim();
}

export function shouldAutoTriggerAiPrediction(prompt: string, expandedCursor: number): boolean {
  if (expandedCursor !== prompt.length) return false;
  const trimmed = prompt.trim();
  if (trimmed.length === 0 || prompt.trimStart().startsWith("/")) return false;
  // Ignore trailing line break right after Enter / Shift+Enter.
  if (/\r?\n$/u.test(prompt)) return false;

  const prose = stripInlineChipsForLengthCheck(prompt);
  if (prose.length === 0) return false;

  const cjkMatches = prose.match(CJK_CHAR_PATTERN);
  if (cjkMatches && cjkMatches.length >= MIN_AUTO_CJK_CHARS) {
    return true;
  }
  const nonSpaceChars = prose.replace(/\s+/gu, "").length;
  return nonSpaceChars >= MIN_AUTO_NON_SPACE_CHARS;
}

export function takeNextCompletionChunk(suffix: string): string {
  if (suffix.length === 0) return "";
  if (suffix.length <= 6) return suffix;

  // Prefer accepting a complete ASCII/code token when the continuation starts with one.
  const asciiMatch = suffix.match(ASCII_WORD_CHUNK_PATTERN);
  if (asciiMatch?.[0] && asciiMatch[0].trim().length > 0) {
    return asciiMatch[0];
  }

  // Prefer breaking right after the first clause punctuation within the next 14 chars.
  const chars = [...suffix];
  const punctLimit = Math.min(chars.length, 14);
  for (let i = 1; i < punctLimit; i += 1) {
    if (CLAUSE_PUNCT_PATTERN.test(chars[i]!)) {
      const candidate = chars.slice(0, i + 1).join("");
      const remainder = chars.slice(i + 1).join("");
      return remainder.length <= 2 ? suffix : candidate;
    }
  }

  // Otherwise take a comfortable 4-character chunk (avoiding a 1-2 char stub).
  if (chars.length <= 6) return suffix;
  return chars.slice(0, 4).join("");
}

export function lookupClientPredictionCache(
  cache: Map<string, ClientPredictionCacheEntry>,
  scopeKey: string,
  prefix: string,
  nowMs: number,
): string | null {
  const exactKey = `${scopeKey}\0${prefix}`;
  const exact = cache.get(exactKey);
  if (exact) {
    if (exact.expiresAt > nowMs) {
      cache.delete(exactKey);
      cache.set(exactKey, exact);
      return exact.completion;
    }
    cache.delete(exactKey);
  }

  for (const [key, entry] of cache.entries()) {
    if (entry.expiresAt <= nowMs) {
      cache.delete(key);
      continue;
    }
    if (entry.scopeKey !== scopeKey || entry.completion.length === 0) continue;
    if (prefix.length <= entry.prefix.length || !prefix.startsWith(entry.prefix)) continue;
    const typedDelta = prefix.slice(entry.prefix.length);
    if (entry.completion.startsWith(typedDelta) && entry.completion.length > typedDelta.length) {
      return entry.completion.slice(typedDelta.length);
    }
  }

  return null;
}

export function storeClientPredictionCache(
  cache: Map<string, ClientPredictionCacheEntry>,
  scopeKey: string,
  prefix: string,
  completion: string,
  nowMs: number,
): void {
  const key = `${scopeKey}\0${prefix}`;
  cache.delete(key);
  cache.set(key, {
    scopeKey,
    prefix,
    completion,
    expiresAt: nowMs + AI_PREDICTION_CACHE_TTL_MS,
  });
  while (cache.size > AI_PREDICTION_MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}
