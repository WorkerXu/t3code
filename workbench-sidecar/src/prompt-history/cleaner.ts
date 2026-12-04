import { isRecord } from "../util.ts";

export const PROMPT_HISTORY_MIN_CHARS = 4;
export const PROMPT_HISTORY_MAX_FULL_CHARS = 180;
export const PROMPT_HISTORY_MAX_FULL_LINES = 3;
export const PROMPT_HISTORY_MAX_PROMPT_CHARS = 280;
export const PROMPT_HISTORY_MAX_PROMPT_LINES = 5;
export const PROMPT_HISTORY_MAX_CLAUSE_CHARS = 100;
export const PROMPT_HISTORY_MAX_SUFFIX_CHARS = 120;

const MAX_CLAUSE_SCAN_CHARS = 4_000;
const MAX_CLAUSE_SCAN_LINES = 60;

const ATTACHMENT_ONLY_BOOTSTRAP_PROMPT =
  "[User attached one or more files without additional text. Respond using the conversation context and the attached files.]";
const PLAN_IMPLEMENTATION_PROMPT_PREFIX = "PLEASE IMPLEMENT THIS PLAN:\n";

const ULTRATHINK_PREFIX = /^Ultrathink:[ \t]*\n/i;
const LEGACY_AUTOMATION_PREFIX = /^\[Triggered by schedule task: [^\r\n]+\](?:\r?\n|$)/;
const LEGACY_AUTOMATION_MESSAGE_ID = /^scheduled-task-message:.+:\d+:(?:scheduled|manual)$/;

const REVIEW_COMMENT_BLOCK_PATTERN = /<review_comment\b[^>]*>[\s\S]*?<\/review_comment>/g;
const TRAILING_LEGACY_CONTEXT =
  /\n*<(terminal_context|element_context|preview_annotation)>([\s\S]*?)<\/\1>\s*$/;
const TRAILING_PROVIDER_ENVELOPE =
  /\n*<(t3_context\b[^>]*|assistant_citations)>[\s\S]*?<\/(?:t3_context|assistant_citations)>\s*$/;

// Matches `packages/shared/src/composerContextReferences.ts` CONTEXT_LINK
const COMPOSER_CONTEXT_REF_PATTERN =
  /!?\[[^[\]\n]{0,512}\]\(t3-context:\/\/v1\/[a-z][a-z0-9-]{0,39}\/[a-z0-9_-]{1,128}\)/gi;
// Matches `packages/shared/src/assistantCitations.ts` CITATION_LINK
const ASSISTANT_CITATION_LINK_PATTERN = /\[[^[\]\n]{0,512}\]\(t3-citation:\/\/v1\/[^\s)]+\)/g;
const INLINE_AT_CONTEXT_PATTERN = /(^|\s)@context:[^\s]+/gi;
const INLINE_BRACKET_MARKER_PATTERN = /\[\[[^[\]\n]{1,200}\]\]/g;

const FENCE_LINE_PATTERN = /^(?:`{3,}|~{3,})/;
const STACKTRACE_OR_LOG_PATTERNS: readonly RegExp[] = [
  /^at\s+(?:async\s+)?(?:\S+\s+)?\(?[^\s)]+:\d+(?::\d+)?\)?/,
  /^Traceback \(most recent call last\):/i,
  /^File "[^"]+", line \d+/,
  /^(?:[A-Z][A-Za-z0-9_]*(?:Error|Exception)|Error|UnhandledPromiseRejection|Caused by|panic|fatal error):/i,
  /^goroutine \d+ \[/,
  /^(?:[-•*]\s*)?\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}/,
  /^\[?\d{2}:\d{2}:\d{2}(?:\.\d+)?\]?\s/,
  /^(?:[-•*]\s*)?(?:\[?\d{4}[-/]\d{1,2}[-/]\d{1,2}[T ]\d{1,2}:\d{2}(?::\d{2})?\]?|\[?\d{1,2}:\d{2}(?::\d{2})?\]?)\s+[^\s:：，。！？；,;!?][^\n:：，。！？；,;!?]{0,19}[:：]/u,
  /^\[?(?:TRACE|DEBUG|INFO|WARN|WARNING|ERROR|FATAL|CRITICAL)\]?(?:\s|:)/,
  /^(?:diff --git |index [0-9a-f]{7,}\.\.|@@ -\d+|(?:\+\+\+|---) [ab]\/)/,
  /^(?:\$\s+\S+|npm ERR!|pnpm ERR!|ERR_|ENOENT:|EACCES:|ECONNREFUSED:|exit code \d+)/i,
  /^[^\s:]+\.[a-z]{1,6}(?::\d+(?::\d+)?|\(\d+,\d+\))(?:\s*[-:]\s*(?:error|warning)|$)/i,
  /^https?:\/\/\S+$/i,
];

const MEANINGFUL_CHAR_PATTERN = /[\p{L}\p{N}]/gu;
const CJK_CHAR_PATTERN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const CHINESE_CLAUSE_DELIMITERS = new Set(["，", "。", "；", "！", "？"]);
const ASCII_CLAUSE_DELIMITERS = new Set([",", ";", "!", "?"]);
const ABBREVIATION_BEFORE_DOT = /(?:^|\s)(?:e\.g|i\.e|etc|vs|mr|mrs|dr)$/i;
const PUNCTUATION_NORMALIZATION_MAP: Readonly<Record<string, string>> = {
  "，": ",",
  "。": ".",
  "；": ";",
  "！": "!",
  "？": "?",
};
const NORMALIZE_PUNCT_PATTERN = /[，。；！？]/g;
const SPACE_AROUND_CLAUSE_PUNCT_PATTERN = /[ \t]*([,.;!?])[ \t]*/g;
const CJK_THEN_ASCII_SPACE_PATTERN =
  /([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}])[ \t]+([a-z0-9])/gu;
const ASCII_THEN_CJK_SPACE_PATTERN =
  /([a-z0-9])[ \t]+([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}])/gu;

export function normalizePromptHistoryKey(text: string): string {
  return text
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim()
    .replace(NORMALIZE_PUNCT_PATTERN, (ch) => PUNCTUATION_NORMALIZATION_MAP[ch] ?? ch)
    .replace(SPACE_AROUND_CLAUSE_PUNCT_PATTERN, "$1")
    .replace(CJK_THEN_ASCII_SPACE_PATTERN, "$1$2")
    .replace(ASCII_THEN_CJK_SPACE_PATTERN, "$1$2");
}

export interface HumanPromptRowInput {
  readonly role: string;
  readonly messageId?: string | null;
  readonly payload: unknown;
}

export function extractHumanMessageText(input: HumanPromptRowInput): string | null {
  if (input.role !== "user") return null;
  if (!isRecord(input.payload)) return null;
  const { payload } = input;
  if (typeof payload.text !== "string") return null;

  // Exclude agent-generated or server-generated user-role messages.
  if (payload.createdBy === "agent") return null;
  if (typeof payload.createdBy === "string" && payload.createdBy !== "user") return null;
  if (payload.creationSource === "server") return null;

  // Exclude scheduled tasks and guest messages.
  if (payload.scheduledTaskId !== undefined && payload.scheduledTaskId !== null) return null;
  if (
    isRecord(payload.context) &&
    payload.context.guest !== undefined &&
    payload.context.guest !== null
  ) {
    return null;
  }

  // Exclude legacy automation messages.
  if (LEGACY_AUTOMATION_PREFIX.test(payload.text)) return null;
  if (typeof input.messageId === "string" && LEGACY_AUTOMATION_MESSAGE_ID.test(input.messageId)) {
    return null;
  }

  return payload.text;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stripTrailingReviewComments(prompt: string): string {
  let cut = prompt.length;
  for (const match of [...prompt.matchAll(REVIEW_COMMENT_BLOCK_PATTERN)].toReversed()) {
    const blockEnd = match.index + match[0].length;
    if (prompt.slice(blockEnd, cut).trim().length > 0) break;
    cut = match.index;
  }
  return cut === prompt.length ? prompt : prompt.slice(0, cut).trimEnd();
}

function stripInlineTerminalLabels(prompt: string, headers: readonly string[]): string {
  let result = prompt;
  for (const header of headers) {
    const match = /^(.+?) lines? (\d+(?:-\d+)?)$/.exec(header);
    if (!match) continue;
    const label = `@${match[1]!.trim().toLowerCase().replace(/\s+/g, "-")}:${match[2]}`;
    const labelPattern = new RegExp(`(?<![\\w@.-])${escapeRegExp(label)}(?![\\d-])`);
    const index = result.search(labelPattern);
    if (index < 0) continue;
    let end = index + label.length;
    let start = index;
    if (result[end] === " ") end += 1;
    else if (result[start - 1] === " ") start -= 1;
    result = result.slice(0, start) + result.slice(end);
  }
  return result;
}

function stripInlineMarkerMatches(text: string, pattern: RegExp): string {
  const regex = new RegExp(pattern.source, pattern.flags);
  return text.replace(regex, (_match, offset: number, full: string) => {
    const end = offset + _match.length;
    const before = offset > 0 ? full[offset - 1] : "";
    const after = end < full.length ? full[end] : "";
    if (before && after && !/\s/.test(before) && !/\s/.test(after)) {
      return " ";
    }
    return "";
  });
}

export function cleanPromptText(rawText: string): string {
  let prompt = rawText.replace(/\r\n?/g, "\n").trim();
  if (prompt.length === 0) return "";

  if (ULTRATHINK_PREFIX.test(prompt)) {
    prompt = prompt.replace(ULTRATHINK_PREFIX, "").trimStart();
  }

  while (prompt.length > 0) {
    const withoutReviewComments = stripTrailingReviewComments(prompt);
    if (withoutReviewComments !== prompt) {
      prompt = withoutReviewComments;
      continue;
    }
    const legacy = TRAILING_LEGACY_CONTEXT.exec(prompt);
    if (legacy) {
      const body = legacy[2] ?? "";
      const tag = legacy[1];
      if (
        tag === "preview_annotation" &&
        /^<preview_annotation>\s*$/m.test(body) &&
        !/^(?:Id|Page|Comment|Targets): /m.test(body)
      ) {
        break;
      }
      const headers = Array.from(body.matchAll(/^- (.+):$/gm), (m) => m[1]!);
      prompt = prompt.slice(0, legacy.index).trimEnd();
      if (tag === "terminal_context" && headers.length > 0) {
        prompt = stripInlineTerminalLabels(prompt, headers);
      }
      continue;
    }
    const providerEnvelope = TRAILING_PROVIDER_ENVELOPE.exec(prompt);
    if (providerEnvelope) {
      prompt = prompt.slice(0, providerEnvelope.index).trimEnd();
      continue;
    }
    break;
  }

  prompt = stripInlineMarkerMatches(prompt, COMPOSER_CONTEXT_REF_PATTERN);
  prompt = stripInlineMarkerMatches(prompt, ASSISTANT_CITATION_LINK_PATTERN);
  prompt = prompt.replace(INLINE_AT_CONTEXT_PATTERN, "$1");
  prompt = stripInlineMarkerMatches(prompt, INLINE_BRACKET_MARKER_PATTERN);

  const lines = prompt.split("\n").map((line) => line.replace(/[ \t]+/g, " ").trim());

  const collapsedLines: string[] = [];
  for (const line of lines) {
    if (line.length === 0) {
      if (collapsedLines.length > 0 && collapsedLines[collapsedLines.length - 1] !== "") {
        collapsedLines.push("");
      }
    } else {
      collapsedLines.push(line);
    }
  }
  while (collapsedLines.length > 0 && collapsedLines[collapsedLines.length - 1] === "") {
    collapsedLines.pop();
  }

  const normalized = collapsedLines.join("\n").trim();
  if (normalized.length === 0) return "";
  if (normalized === ATTACHMENT_ONLY_BOOTSTRAP_PROMPT) return "";
  if (normalized.startsWith(PLAN_IMPLEMENTATION_PROMPT_PREFIX)) return "";
  if (normalized.startsWith("/")) return "";

  return normalized;
}

export function looksLikeStacktraceOrLogLine(line: string): boolean {
  const trimmed = line.trim();
  if (trimmed.length === 0) return false;
  if (FENCE_LINE_PATTERN.test(trimmed)) return true;
  if (
    trimmed.length > 40 &&
    ((trimmed.startsWith("{") && trimmed.endsWith("}")) ||
      (trimmed.startsWith("[") && trimmed.endsWith("]")))
  ) {
    return true;
  }
  return STACKTRACE_OR_LOG_PATTERNS.some((pattern) => pattern.test(trimmed));
}

function hasEnoughMeaningfulChars(text: string): boolean {
  const matches = text.match(MEANINGFUL_CHAR_PATTERN);
  return matches !== null && matches.length >= 2;
}

function isInsideUrlToken(line: string, index: number): boolean {
  let tokenStart = index;
  while (tokenStart > 0 && !/\s/.test(line[tokenStart - 1]!)) {
    tokenStart -= 1;
  }
  const prefix = line.slice(tokenStart, index + 1);
  return /^https?:\/\//i.test(prefix);
}

interface ClauseSegment {
  readonly text: string;
  readonly start: number;
  readonly end: number;
}

function cleanClauseSlice(raw: string): string {
  return raw
    .replace(/^[，。；！？,;!?]+/u, "")
    .replace(/[，。；！？,;!?]+$/u, "")
    .replace(/(?<!\.)\.$/u, "")
    .replace(/[ \t]+/g, " ")
    .trim();
}

function splitLineIntoClauseSegments(line: string): ClauseSegment[] {
  const segments: ClauseSegment[] = [];
  let start = 0;

  const pushSlice = (end: number) => {
    let sliceStart = start;
    let sliceEnd = end;
    while (sliceStart < sliceEnd && /[ \t，。；！？,;!?]/u.test(line[sliceStart]!)) {
      sliceStart += 1;
    }
    while (sliceEnd > sliceStart && /[ \t，。；！？,;!?]/u.test(line[sliceEnd - 1]!)) {
      sliceEnd -= 1;
    }
    if (
      sliceEnd > sliceStart &&
      line[sliceEnd - 1] === "." &&
      !(sliceEnd - 2 >= sliceStart && line[sliceEnd - 2] === ".")
    ) {
      sliceEnd -= 1;
      while (sliceEnd > sliceStart && /[ \t]/u.test(line[sliceEnd - 1]!)) {
        sliceEnd -= 1;
      }
    }
    const cleaned = cleanClauseSlice(line.slice(start, end).trim());
    if (cleaned.length > 0 && sliceStart < sliceEnd) {
      segments.push({ text: cleaned, start: sliceStart, end: sliceEnd });
    }
  };

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    const next = i + 1 < line.length ? line[i + 1]! : "";

    if (CHINESE_CLAUSE_DELIMITERS.has(ch)) {
      pushSlice(i);
      start = i + 1;
      continue;
    }

    if (ASCII_CLAUSE_DELIMITERS.has(ch)) {
      if (isInsideUrlToken(line, i)) continue;
      if (next === "" || /\s/.test(next) || CJK_CHAR_PATTERN.test(next)) {
        pushSlice(i);
        start = i + 1;
      }
      continue;
    }

    if (ch === ".") {
      if (isInsideUrlToken(line, i)) continue;
      // Split English sentence period only when followed by whitespace or end-of-line
      // (protects decimals like 0.1.13 and filenames like api.ts).
      if (next === "" || /\s/.test(next)) {
        const before = line.slice(start, i);
        // Avoid splitting on ellipsis `...` or common abbreviations like `e.g.` / `i.e.`.
        if (before.endsWith(".") || ABBREVIATION_BEFORE_DOT.test(before)) continue;
        pushSlice(i);
        start = i + 1;
      }
    }
  }

  if (start < line.length) {
    pushSlice(line.length);
  }

  return segments;
}

export function splitLineIntoClauses(line: string): string[] {
  return splitLineIntoClauseSegments(line).map((segment) => segment.text);
}

export interface ExtractedPromptEntries {
  readonly full: string | null;
  readonly clauses: readonly string[];
  readonly suffixes: readonly string[];
}

export function extractPromptEntries(cleanedPrompt: string): ExtractedPromptEntries {
  if (cleanedPrompt.length < PROMPT_HISTORY_MIN_CHARS || cleanedPrompt.startsWith("/")) {
    return { full: null, clauses: [], suffixes: [] };
  }

  const rawLines = cleanedPrompt.split("\n");
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;
  let hasCodeFence = false;
  let hasStacktraceLine = false;
  const nonCodeLines: string[] = [];

  for (const line of rawLines) {
    const fenceMatch = /^(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      hasCodeFence = true;
      const marker = fenceMatch[1]!;
      if (!inFence) {
        inFence = true;
        fenceChar = marker[0]!;
        fenceLen = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen && line.trim() === marker) {
        inFence = false;
      }
      continue;
    }
    if (inFence) continue;
    if (line.length === 0) continue;
    if (looksLikeStacktraceOrLogLine(line)) {
      hasStacktraceLine = true;
      continue;
    }
    nonCodeLines.push(line);
  }

  const fullEligible =
    !hasCodeFence &&
    !hasStacktraceLine &&
    cleanedPrompt.length >= PROMPT_HISTORY_MIN_CHARS &&
    cleanedPrompt.length <= PROMPT_HISTORY_MAX_FULL_CHARS &&
    cleanedPrompt.length <= PROMPT_HISTORY_MAX_PROMPT_CHARS &&
    rawLines.length <= PROMPT_HISTORY_MAX_FULL_LINES &&
    rawLines.length <= PROMPT_HISTORY_MAX_PROMPT_LINES &&
    hasEnoughMeaningfulChars(cleanedPrompt);

  const full = fullEligible ? cleanedPrompt : null;

  // Skip clause extraction on gigantic pasted dumps.
  if (cleanedPrompt.length > MAX_CLAUSE_SCAN_CHARS || rawLines.length > MAX_CLAUSE_SCAN_LINES) {
    return { full, clauses: [], suffixes: [] };
  }

  const fullKey = full ? normalizePromptHistoryKey(full) : null;
  const fullWithoutTrailingPunctKey = full
    ? normalizePromptHistoryKey(full.replace(/[，。；！？,.;!?]+$/u, "").trim())
    : null;

  const clauses: string[] = [];
  const suffixes: string[] = [];
  const seenClauseKeys = new Set<string>();
  const seenSuffixKeys = new Set<string>();

  for (const line of nonCodeLines) {
    const segments = splitLineIntoClauseSegments(line);
    for (const segment of segments) {
      const clause = segment.text;
      if (
        clause.length < PROMPT_HISTORY_MIN_CHARS ||
        clause.length > PROMPT_HISTORY_MAX_CLAUSE_CHARS
      ) {
        continue;
      }
      if (clause.startsWith("/")) continue;
      if (looksLikeStacktraceOrLogLine(clause)) continue;
      if (!hasEnoughMeaningfulChars(clause)) continue;

      const key = normalizePromptHistoryKey(clause);
      if (key.length === 0 || key === fullKey || key === fullWithoutTrailingPunctKey) continue;
      if (seenClauseKeys.has(key)) continue;

      seenClauseKeys.add(key);
      clauses.push(clause);
    }

    if (segments.length >= 2) {
      for (const tailLen of [2, 3] as const) {
        if (segments.length < tailLen) continue;
        const first = segments[segments.length - tailLen]!;
        const last = segments[segments.length - 1]!;
        const suffix = cleanClauseSlice(line.slice(first.start, last.end));
        if (
          suffix.length < PROMPT_HISTORY_MIN_CHARS ||
          suffix.length > PROMPT_HISTORY_MAX_SUFFIX_CHARS
        ) {
          continue;
        }
        if (suffix.startsWith("/")) continue;
        if (looksLikeStacktraceOrLogLine(suffix)) continue;
        if (!hasEnoughMeaningfulChars(suffix)) continue;

        const key = normalizePromptHistoryKey(suffix);
        if (key.length === 0 || key === fullKey || key === fullWithoutTrailingPunctKey) continue;
        if (seenClauseKeys.has(key) || seenSuffixKeys.has(key)) continue;

        seenSuffixKeys.add(key);
        suffixes.push(suffix);
      }
    }
  }

  return { full, clauses, suffixes };
}
