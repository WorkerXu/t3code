import type {
  KnowledgeCardSourceKind,
  PromptHistoryEntryData,
  PromptHistoryEntryKind,
} from "../workbench/api";

export type PromptAutocompleteMatchTier =
  | "full-prefix"
  | "clause-prefix"
  | "substring"
  | "knowledge"
  | "rewrite"
  | "recall";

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
  readonly sourceKind?: KnowledgeCardSourceKind | "recall";
  readonly sourceLabel?: string;
  readonly cardId?: string;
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

const HARD_CLAUSE_DELIMITERS = new Set(["\n", "，", "。", "；", "！", "？"]);
const SOFT_ASCII_CLAUSE_DELIMITERS = new Set([",", ";", "!", "?"]);
const ABBREVIATION_BEFORE_DOT = /(?:^|\s)(?:e\.g|i\.e|etc|vs|mr|mrs|dr)$/i;

function isInsideUrlToken(text: string, index: number): boolean {
  let start = index;
  while (start > 0 && !/\s/.test(text[start - 1]!)) {
    start -= 1;
  }
  return /^https?:\/\//i.test(text.slice(start, index + 1));
}

export function findPromptClauseStart(beforeCaret: string): number {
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

  // Caret must sit at the end of the current line/paragraph (only optional trailing spaces allowed).
  const nextNewline = prompt.indexOf("\n", cursor);
  const restOfLine = nextNewline === -1 ? prompt.slice(cursor) : prompt.slice(cursor, nextNewline);
  if (restOfLine.trim().length > 0) {
    return [];
  }

  // Slash commands are handled by the command menu.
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
  const clauseLower = clauseQuery.toLowerCase();
  const beforeCaretLower = beforeCaret.toLowerCase();
  const beforeClauseLower = clauseStart > 0 ? beforeCaret.slice(0, clauseStart).toLowerCase() : "";
  const currentPromptLower = prompt.toLowerCase();

  const fullPrefixMatches: RankedCandidate[] = [];
  const clausePrefixMatches: RankedCandidate[] = [];
  const substringMatches: RankedCandidate[] = [];

  for (const entry of entries) {
    const text = entry.text;
    if (text.length === 0) continue;
    const entryLower = text.toLowerCase();
    // Never suggest an entry identical to what the user already typed.
    if (entryLower === beforeCaretLower || entryLower === currentPromptLower) continue;

    if (
      hasFullQuery &&
      fullQuery !== null &&
      entry.kind === "full" &&
      text.length > fullQuery.length &&
      entryLower.startsWith(fullLower)
    ) {
      const { score, lastUsedMs } = computeCandidateScore(entry, currentProjectId, nowMs);
      fullPrefixMatches.push({
        lastUsedMs,
        candidate: {
          id: `full-prefix:${entryLower}`,
          text,
          entryKind: entry.kind,
          tier: "full-prefix",
          replaceStart: 0,
          replaceEnd: cursor,
          ghostSuffix: text.slice(fullQuery.length),
          matchStart: 0,
          matchLength: fullQuery.length,
          score,
          count: entry.count,
          lastUsedAt: entry.lastUsedAt,
        },
      });
      continue;
    }

    if (hasClauseQuery) {
      if (text.length > clauseQuery.length && entryLower.startsWith(clauseLower)) {
        // Avoid duplicating text already present before clauseStart.
        if (beforeClauseLower.length > 0 && entryLower.startsWith(beforeClauseLower)) continue;
        const { score, lastUsedMs } = computeCandidateScore(entry, currentProjectId, nowMs);
        clausePrefixMatches.push({
          lastUsedMs,
          candidate: {
            id: `clause-prefix:${entryLower}`,
            text,
            entryKind: entry.kind,
            tier: "clause-prefix",
            replaceStart: clauseStart,
            replaceEnd: cursor,
            ghostSuffix: text.slice(clauseQuery.length),
            matchStart: 0,
            matchLength: clauseQuery.length,
            score,
            count: entry.count,
            lastUsedAt: entry.lastUsedAt,
          },
        });
        continue;
      }

      const matchIndex = entryLower.indexOf(clauseLower);
      if (matchIndex > 0 && text.length > clauseQuery.length) {
        // If the entry already begins with the existing prompt prefix, replace from 0 rather than duplicating the prefix.
        const replaceStart =
          beforeClauseLower.length > 0 && entryLower.startsWith(beforeClauseLower)
            ? 0
            : clauseStart;
        const { score, lastUsedMs } = computeCandidateScore(entry, currentProjectId, nowMs);
        substringMatches.push({
          lastUsedMs,
          candidate: {
            id: `substring:${entryLower}`,
            text,
            entryKind: entry.kind,
            tier: "substring",
            replaceStart,
            replaceEnd: cursor,
            ghostSuffix: null,
            matchStart: matchIndex,
            matchLength: clauseQuery.length,
            score,
            count: entry.count,
            lastUsedAt: entry.lastUsedAt,
          },
        });
      }
    }
  }

  fullPrefixMatches.sort(compareRanked);
  clausePrefixMatches.sort(compareRanked);

  const results: PromptAutocompleteCandidate[] = [];
  const seenTexts = new Set<string>();
  const seenOutcomes = new Set<string>();

  const appendRanked = (bucket: readonly RankedCandidate[]) => {
    for (const { candidate } of bucket) {
      if (results.length >= maxResults) return;
      const textKey = candidate.text.toLowerCase();
      if (seenTexts.has(textKey)) continue;
      const typedSegment = prompt.slice(candidate.replaceStart, candidate.replaceEnd);
      if (typedSegment.toLowerCase() === textKey) continue;
      const outcome = (
        prompt.slice(0, candidate.replaceStart) +
        candidate.text +
        prompt.slice(candidate.replaceEnd)
      ).toLowerCase();
      if (outcome === currentPromptLower || seenOutcomes.has(outcome)) continue;

      seenTexts.add(textKey);
      seenOutcomes.add(outcome);
      results.push(candidate);
    }
  };

  appendRanked(fullPrefixMatches);
  appendRanked(clausePrefixMatches);

  if (results.length < maxResults && substringMatches.length > 0) {
    substringMatches.sort(compareRanked);
    appendRanked(substringMatches);
  }

  return results;
}
