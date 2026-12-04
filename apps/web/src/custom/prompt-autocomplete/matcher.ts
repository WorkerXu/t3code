import type { PromptHistoryEntryData, PromptHistoryEntryKind } from "../workbench/api";
import { normalizePromptHistoryKey } from "./cleaner";

export type PromptAutocompleteMatchTier = "full-prefix" | "clause-prefix" | "substring";

export interface PromptAutocompleteCandidate {
  readonly id: string;
  readonly text: string;
  readonly entryKind: PromptHistoryEntryKind;
  readonly tier: PromptAutocompleteMatchTier;
  readonly replaceStart: number;
  readonly replaceEnd: number;
  readonly ghostSuffix: string | null;
  readonly matchStart: number;
  readonly matchLength: number;
  readonly score: number;
  readonly count: number;
  readonly lastUsedAt: string;
}

export interface MatchPromptAutocompleteInput {
  readonly prompt: string;
  readonly cursor: number;
  readonly selectionEnd?: number;
  readonly entries: readonly PromptHistoryEntryData[];
  readonly currentProjectId?: string | null;
  readonly maxResults?: number;
  readonly nowMs?: number;
}

const MIN_QUERY_CHARS = 2;
const MAX_FULL_QUERY_CHARS = 180;
const DEFAULT_MAX_RESULTS = 10;
const FRECENCY_HALF_LIFE_MS = 14 * 24 * 60 * 60 * 1000;
const PROJECT_MATCH_BOOST = 1.25;
const ENTRY_KIND_MULTIPLIER: Readonly<Record<PromptHistoryEntryKind, number>> = {
  suffix: 1.2,
  full: 1.15,
  clause: 1.0,
};

const HARD_CLAUSE_DELIMITERS = new Set(["\n", "，", "。", "；", "！", "？"]);
const SOFT_ASCII_CLAUSE_DELIMITERS = new Set([",", ";", "!", "?"]);
const ABBREVIATION_BEFORE_DOT = /(?:^|\s)(?:e\.g|i\.e|etc|vs|mr|mrs|dr)$/i;
const CJK_CHAR_PATTERN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const ASCII_ALNUM_PATTERN = /^[a-z0-9]$/;
const NORMALIZED_CLAUSE_PUNCT = new Set([",", ".", ";", "!", "?"]);
const PUNCTUATION_NORMALIZATION_MAP: Readonly<Record<string, string>> = {
  "，": ",",
  "。": ".",
  "；": ";",
  "！": "!",
  "？": "?",
};

interface NormalizedCharSpan {
  readonly origStart: number;
  readonly origEnd: number;
}

interface NormalizedTextWithMap {
  readonly normalized: string;
  readonly spans: readonly NormalizedCharSpan[];
}

interface PrefixMatchResult {
  readonly ghostSuffix: string | null;
  readonly matchStart: number;
  readonly matchLength: number;
}

interface PreparedEntry {
  readonly entry: PromptHistoryEntryData;
  readonly lower: string;
  readonly map: NormalizedTextWithMap;
}

function normalizeWithSourceMap(text: string): NormalizedTextWithMap {
  interface RawToken {
    readonly value: string;
    readonly isSpace: boolean;
    readonly isCjk: boolean;
    readonly isAsciiAlnum: boolean;
    readonly isClausePunct: boolean;
    readonly origStart: number;
    readonly origEnd: number;
  }

  const rawTokens: RawToken[] = [];
  let i = 0;
  while (i < text.length) {
    const cp = text.codePointAt(i)!;
    const charLen = cp > 0xffff ? 2 : 1;
    const ch = text.slice(i, i + charLen);
    if (/\s/.test(ch)) {
      const spaceStart = i;
      i += charLen;
      while (i < text.length) {
        const nextCp = text.codePointAt(i)!;
        const nextLen = nextCp > 0xffff ? 2 : 1;
        if (!/\s/.test(text.slice(i, i + nextLen))) break;
        i += nextLen;
      }
      if (rawTokens.length > 0) {
        rawTokens.push({
          value: " ",
          isSpace: true,
          isCjk: false,
          isAsciiAlnum: false,
          isClausePunct: false,
          origStart: spaceStart,
          origEnd: i,
        });
      }
      continue;
    }

    const mapped = PUNCTUATION_NORMALIZATION_MAP[ch] ?? ch.toLowerCase();
    rawTokens.push({
      value: mapped,
      isSpace: false,
      isCjk: CJK_CHAR_PATTERN.test(ch),
      isAsciiAlnum: ASCII_ALNUM_PATTERN.test(mapped),
      isClausePunct: NORMALIZED_CLAUSE_PUNCT.has(mapped),
      origStart: i,
      origEnd: i + charLen,
    });
    i += charLen;
  }

  while (rawTokens.length > 0 && rawTokens[rawTokens.length - 1]!.isSpace) {
    rawTokens.pop();
  }

  const spans: NormalizedCharSpan[] = [];
  const chars: string[] = [];

  for (let idx = 0; idx < rawTokens.length; idx += 1) {
    const token = rawTokens[idx]!;
    if (token.isSpace) {
      const prev = rawTokens[idx - 1];
      const next = rawTokens[idx + 1];
      if (!prev || !next) continue;
      if (prev.isClausePunct || next.isClausePunct) {
        continue;
      }
      if ((prev.isCjk && next.isAsciiAlnum) || (prev.isAsciiAlnum && next.isCjk)) {
        continue;
      }
    }
    for (let k = 0; k < token.value.length; k += 1) {
      chars.push(token.value[k]!);
      spans.push({ origStart: token.origStart, origEnd: token.origEnd });
    }
  }

  return {
    normalized: chars.join(""),
    spans,
  };
}

function matchPrefix(
  text: string,
  entryLower: string,
  entryMap: NormalizedTextWithMap,
  query: string,
  queryLower: string,
  queryNorm: string,
): PrefixMatchResult | null {
  if (text.length > query.length && entryLower.startsWith(queryLower)) {
    return {
      ghostSuffix: text.slice(query.length),
      matchStart: 0,
      matchLength: query.length,
    };
  }
  if (
    queryNorm.length > 0 &&
    entryMap.normalized.length > queryNorm.length &&
    entryMap.normalized.startsWith(queryNorm)
  ) {
    const firstSpan = entryMap.spans[0];
    const lastSpan = entryMap.spans[queryNorm.length - 1];
    if (firstSpan && lastSpan) {
      return {
        ghostSuffix: null,
        matchStart: firstSpan.origStart,
        matchLength: lastSpan.origEnd - firstSpan.origStart,
      };
    }
  }
  return null;
}

function matchSubstring(
  text: string,
  entryLower: string,
  entryMap: NormalizedTextWithMap,
  query: string,
  queryLower: string,
  queryNorm: string,
): { readonly matchStart: number; readonly matchLength: number } | null {
  if (text.length > query.length) {
    const matchIndex = entryLower.indexOf(queryLower);
    if (matchIndex > 0) {
      return { matchStart: matchIndex, matchLength: query.length };
    }
  }
  if (queryNorm.length > 0 && entryMap.normalized.length > queryNorm.length) {
    const normIndex = entryMap.normalized.indexOf(queryNorm);
    if (normIndex > 0) {
      const firstSpan = entryMap.spans[normIndex];
      const lastSpan = entryMap.spans[normIndex + queryNorm.length - 1];
      if (firstSpan && lastSpan) {
        return {
          matchStart: firstSpan.origStart,
          matchLength: lastSpan.origEnd - firstSpan.origStart,
        };
      }
    }
  }
  return null;
}

function isInsideUrlToken(text: string, index: number): boolean {
  let start = index;
  while (start > 0 && !/\s/.test(text[start - 1]!)) {
    start -= 1;
  }
  return /^https?:\/\//i.test(text.slice(start, index + 1));
}

function findPromptClauseStart(beforeCaret: string): number {
  let delimIndex = -1;
  for (let i = beforeCaret.length - 1; i >= 0; i -= 1) {
    const ch = beforeCaret[i]!;
    if (HARD_CLAUSE_DELIMITERS.has(ch)) {
      delimIndex = i;
      break;
    }
    if (SOFT_ASCII_CLAUSE_DELIMITERS.has(ch)) {
      if (!isInsideUrlToken(beforeCaret, i)) {
        delimIndex = i;
        break;
      }
      continue;
    }
    if (ch === ".") {
      const next = i + 1 < beforeCaret.length ? beforeCaret[i + 1]! : "";
      if (
        /\s/.test(next) &&
        !isInsideUrlToken(beforeCaret, i) &&
        !(i > 0 && beforeCaret[i - 1] === ".") &&
        !ABBREVIATION_BEFORE_DOT.test(beforeCaret.slice(0, i))
      ) {
        delimIndex = i;
        break;
      }
    }
  }

  let start = delimIndex + 1;
  while (
    start < beforeCaret.length &&
    (beforeCaret[start] === " " || beforeCaret[start] === "\t")
  ) {
    start += 1;
  }
  return start;
}

function computeCandidateScore(
  entry: PromptHistoryEntryData,
  currentProjectId: string | null | undefined,
  nowMs: number,
): { readonly score: number; readonly lastUsedMs: number } {
  const parsedMs = Date.parse(entry.lastUsedAt);
  const lastUsedMs = Number.isFinite(parsedMs) ? parsedMs : 0;
  const ageMs = lastUsedMs > 0 ? Math.max(0, nowMs - lastUsedMs) : FRECENCY_HALF_LIFE_MS * 4;
  const recencyDecay = 0.25 + 0.75 * Math.pow(0.5, ageMs / FRECENCY_HALF_LIFE_MS);
  const freqScore = 1 + Math.log2(Math.max(1, entry.count));
  const projectBoost =
    currentProjectId && entry.projectIds.includes(currentProjectId) ? PROJECT_MATCH_BOOST : 1;
  return {
    score: freqScore * recencyDecay * projectBoost,
    lastUsedMs,
  };
}

interface RankedCandidate {
  readonly candidate: PromptAutocompleteCandidate;
  readonly lastUsedMs: number;
}

function compareRanked(left: RankedCandidate, right: RankedCandidate): number {
  return (
    right.candidate.score - left.candidate.score ||
    right.lastUsedMs - left.lastUsedMs ||
    left.candidate.text.length - right.candidate.text.length ||
    left.candidate.text.localeCompare(right.candidate.text)
  );
}

export function matchPromptAutocomplete(
  input: MatchPromptAutocompleteInput,
): PromptAutocompleteCandidate[] {
  const {
    prompt,
    cursor,
    selectionEnd,
    entries,
    currentProjectId = null,
    maxResults = DEFAULT_MAX_RESULTS,
    nowMs = Date.now(),
  } = input;

  if (maxResults <= 0 || entries.length === 0 || prompt.length === 0) {
    return [];
  }
  if (!Number.isInteger(cursor) || cursor <= 0 || cursor > prompt.length) {
    return [];
  }
  if (selectionEnd !== undefined && selectionEnd !== cursor) {
    return [];
  }

  const nextNewline = prompt.indexOf("\n", cursor);
  const restOfLine = nextNewline === -1 ? prompt.slice(cursor) : prompt.slice(cursor, nextNewline);
  if (restOfLine.trim().length > 0) {
    return [];
  }

  if (prompt.trimStart().startsWith("/")) {
    return [];
  }

  const beforeCaret = prompt.slice(0, cursor);
  const fullQuery =
    !beforeCaret.includes("\n") &&
    beforeCaret.length <= MAX_FULL_QUERY_CHARS &&
    !/^\s/.test(beforeCaret)
      ? beforeCaret
      : null;

  const clauseStart = findPromptClauseStart(beforeCaret);
  const clauseQuery = beforeCaret.slice(clauseStart);
  if (clauseQuery.startsWith("/")) {
    return [];
  }

  const hasFullQuery = fullQuery !== null && fullQuery.trim().length >= MIN_QUERY_CHARS;
  const hasClauseQuery = clauseQuery.trim().length >= MIN_QUERY_CHARS;
  if (!hasFullQuery && !hasClauseQuery) {
    return [];
  }

  const fullLower = fullQuery?.toLowerCase() ?? "";
  const fullNorm = fullQuery !== null ? normalizePromptHistoryKey(fullQuery) : "";
  const clauseLower = clauseQuery.toLowerCase();
  const clauseNorm = normalizePromptHistoryKey(clauseQuery);
  const beforeCaretLower = beforeCaret.toLowerCase();
  const beforeCaretNorm = normalizePromptHistoryKey(beforeCaret);
  const beforeClause = clauseStart > 0 ? beforeCaret.slice(0, clauseStart) : "";
  const beforeClauseLower = beforeClause.toLowerCase();
  const beforeClauseNorm = beforeClause.length > 0 ? normalizePromptHistoryKey(beforeClause) : "";
  const currentPromptLower = prompt.toLowerCase();
  const currentPromptNorm = normalizePromptHistoryKey(prompt);

  const prefixMatches: RankedCandidate[] = [];
  const substringMatches: RankedCandidate[] = [];
  const preparedEntries: PreparedEntry[] = [];

  for (const entry of entries) {
    const text = entry.text;
    if (text.length === 0) continue;
    const entryLower = text.toLowerCase();
    const entryMap = normalizeWithSourceMap(text);
    const entryNorm = entryMap.normalized;
    if (
      entryNorm.length === 0 ||
      entryLower === beforeCaretLower ||
      entryLower === currentPromptLower ||
      entryNorm === beforeCaretNorm ||
      entryNorm === currentPromptNorm
    ) {
      continue;
    }

    preparedEntries.push({ entry, lower: entryLower, map: entryMap });

    if (hasFullQuery && fullQuery !== null && entry.kind === "full") {
      const fullMatched = matchPrefix(text, entryLower, entryMap, fullQuery, fullLower, fullNorm);
      if (fullMatched) {
        const { score, lastUsedMs } = computeCandidateScore(entry, currentProjectId, nowMs);
        prefixMatches.push({
          lastUsedMs,
          candidate: {
            id: `full-prefix:${entryNorm}`,
            text,
            entryKind: entry.kind,
            tier: "full-prefix",
            replaceStart: 0,
            replaceEnd: cursor,
            ghostSuffix: fullMatched.ghostSuffix,
            matchStart: fullMatched.matchStart,
            matchLength: fullMatched.matchLength,
            score: score * ENTRY_KIND_MULTIPLIER[entry.kind],
            count: entry.count,
            lastUsedAt: entry.lastUsedAt,
          },
        });
        continue;
      }
    }

    if (hasClauseQuery) {
      const startsWithBeforeClause =
        (beforeClauseLower.length > 0 && entryLower.startsWith(beforeClauseLower)) ||
        (beforeClauseNorm.length > 0 && entryNorm.startsWith(beforeClauseNorm));
      const clauseMatched = matchPrefix(
        text,
        entryLower,
        entryMap,
        clauseQuery,
        clauseLower,
        clauseNorm,
      );
      if (clauseMatched) {
        if (startsWithBeforeClause) continue;
        const { score, lastUsedMs } = computeCandidateScore(entry, currentProjectId, nowMs);
        prefixMatches.push({
          lastUsedMs,
          candidate: {
            id: `clause-prefix:${entryNorm}`,
            text,
            entryKind: entry.kind,
            tier: "clause-prefix",
            replaceStart: clauseStart,
            replaceEnd: cursor,
            ghostSuffix: clauseMatched.ghostSuffix,
            matchStart: clauseMatched.matchStart,
            matchLength: clauseMatched.matchLength,
            score: score * ENTRY_KIND_MULTIPLIER[entry.kind],
            count: entry.count,
            lastUsedAt: entry.lastUsedAt,
          },
        });
        continue;
      }

      const subMatched = matchSubstring(
        text,
        entryLower,
        entryMap,
        clauseQuery,
        clauseLower,
        clauseNorm,
      );
      if (subMatched) {
        const replaceStart = startsWithBeforeClause ? 0 : clauseStart;
        const { score, lastUsedMs } = computeCandidateScore(entry, currentProjectId, nowMs);
        substringMatches.push({
          lastUsedMs,
          candidate: {
            id: `substring:${entryNorm}`,
            text,
            entryKind: entry.kind,
            tier: "substring",
            replaceStart,
            replaceEnd: cursor,
            ghostSuffix: null,
            matchStart: subMatched.matchStart,
            matchLength: subMatched.matchLength,
            score: score * ENTRY_KIND_MULTIPLIER[entry.kind],
            count: entry.count,
            lastUsedAt: entry.lastUsedAt,
          },
        });
      }
    }
  }

  if (prefixMatches.length === 0) {
    const lastSpaceIndex = Math.max(beforeCaret.lastIndexOf(" "), beforeCaret.lastIndexOf("\t"));
    const tailStart = lastSpaceIndex + 1;
    const tailQuery = tailStart > clauseStart ? beforeCaret.slice(tailStart) : "";
    if (tailQuery.length >= MIN_QUERY_CHARS && !tailQuery.startsWith("/")) {
      const tailLower = tailQuery.toLowerCase();
      const tailNorm = normalizePromptHistoryKey(tailQuery);
      const beforeTail = beforeCaret.slice(0, tailStart);
      const beforeTailLower = beforeTail.toLowerCase();
      const beforeTailNorm = normalizePromptHistoryKey(beforeTail);

      for (const { entry, lower: entryLower, map: entryMap } of preparedEntries) {
        const entryNorm = entryMap.normalized;
        if (
          (beforeTailLower.length > 0 && entryLower.startsWith(beforeTailLower)) ||
          (beforeTailNorm.length > 0 && entryNorm.startsWith(beforeTailNorm))
        ) {
          continue;
        }
        const tailMatched = matchPrefix(
          entry.text,
          entryLower,
          entryMap,
          tailQuery,
          tailLower,
          tailNorm,
        );
        if (!tailMatched) continue;

        const { score, lastUsedMs } = computeCandidateScore(entry, currentProjectId, nowMs);
        prefixMatches.push({
          lastUsedMs,
          candidate: {
            id: `clause-prefix:${entryNorm}`,
            text: entry.text,
            entryKind: entry.kind,
            tier: "clause-prefix",
            replaceStart: tailStart,
            replaceEnd: cursor,
            ghostSuffix: tailMatched.ghostSuffix,
            matchStart: tailMatched.matchStart,
            matchLength: tailMatched.matchLength,
            score: score * ENTRY_KIND_MULTIPLIER[entry.kind],
            count: entry.count,
            lastUsedAt: entry.lastUsedAt,
          },
        });
      }
    }
  }

  prefixMatches.sort(compareRanked);

  const results: PromptAutocompleteCandidate[] = [];
  const seenTexts = new Set<string>();
  const seenOutcomes = new Set<string>();

  const appendRanked = (bucket: readonly RankedCandidate[]) => {
    for (const { candidate } of bucket) {
      if (results.length >= maxResults) return;
      const textKey = normalizePromptHistoryKey(candidate.text);
      if (textKey.length === 0 || seenTexts.has(textKey)) continue;
      const typedSegment = prompt.slice(candidate.replaceStart, candidate.replaceEnd);
      if (normalizePromptHistoryKey(typedSegment) === textKey) continue;
      const outcome = normalizePromptHistoryKey(
        prompt.slice(0, candidate.replaceStart) +
          candidate.text +
          prompt.slice(candidate.replaceEnd),
      );
      if (outcome === currentPromptNorm || seenOutcomes.has(outcome)) continue;

      seenTexts.add(textKey);
      seenOutcomes.add(outcome);
      results.push(candidate);
    }
  };

  appendRanked(prefixMatches);

  if (results.length < maxResults && substringMatches.length > 0) {
    substringMatches.sort(compareRanked);
    appendRanked(substringMatches);
  }

  return results;
}
