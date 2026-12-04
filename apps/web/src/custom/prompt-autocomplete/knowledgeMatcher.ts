import type {
  KnowledgeAutocompleteCardData,
  PromptAutocompleteRewriteSuggestionData,
} from "../workbench/api";
import { findPromptClauseStart, type PromptAutocompleteCandidate } from "./matcher";

export interface MatchedKnowledgeCard {
  readonly card: KnowledgeAutocompleteCardData;
  readonly score: number;
  readonly candidate: PromptAutocompleteCandidate;
}

export interface MatchKnowledgeCardsInput {
  readonly prompt: string;
  readonly cursor: number;
  readonly selectionEnd?: number;
  readonly cards: readonly KnowledgeAutocompleteCardData[];
  readonly maxResults?: number;
}

export interface MergeAutocompleteCandidatesInput {
  readonly prompt: string;
  readonly historyCandidates: readonly PromptAutocompleteCandidate[];
  readonly rewriteCandidates: readonly PromptAutocompleteCandidate[];
  readonly knowledgeCandidates: readonly PromptAutocompleteCandidate[];
  readonly maxResults?: number;
}

const DEFAULT_MAX_KNOWLEDGE_RESULTS = 10;
const DEFAULT_MERGED_MAX_RESULTS = 10;
const FIRST_SCREEN_ROWS = 5;
const MAX_LAYER1_STRONG_PREFIX = 2;
const MIN_QUERY_CHARS = 2;
const MAX_QUERY_CHARS = 180;
const MIN_MATCH_SCORE = 34;

const GENERIC_LATIN_STOPWORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "this",
  "that",
  "from",
  "have",
  "just",
  "help",
  "test",
  "code",
  "file",
  "make",
  "work",
  "need",
  "want",
  "check",
  "please",
  "update",
  "fix",
  "add",
  "run",
  "show",
  "list",
  "open",
  "read",
  "write",
  "use",
  "get",
  "set",
  "new",
  "all",
  "not",
  "but",
  "are",
  "was",
  "can",
  "how",
  "why",
  "what",
  "when",
  "where",
]);

const GENERIC_CJK_STOPWORDS = new Set([
  "帮我",
  "帮忙",
  "请问",
  "请帮",
  "一下",
  "一个",
  "这个",
  "那个",
  "可以",
  "需要",
  "怎么",
  "什么",
  "为什么",
  "现在",
  "目前",
  "然后",
  "并且",
  "或者",
  "还有",
  "就是",
  "不是",
  "没有",
  "不要",
  "开始",
  "继续",
  "完成",
  "检查",
  "修改",
  "查看",
  "看看",
  "处理",
  "分析",
  "优化",
  "修复",
  "实现",
  "更新",
  "升级",
  "删除",
  "添加",
  "新增",
  "创建",
  "运行",
  "测试",
  "问题",
  "错误",
  "报错",
  "功能",
  "代码",
  "文件",
  "内容",
  "信息",
  "结果",
  "支持",
  "使用",
  "默认",
  "配置",
  "设置",
  "相关",
  "所有",
  "全部",
  "当前",
  "本地",
  "进行",
  "确保",
  "注意",
  "这里",
  "那里",
  "麻烦",
  "顺便",
  "如果",
  "但是",
  "因为",
  "所以",
  "应该",
  "必须",
  "可能",
  "已经",
  "还是",
  "直接",
  "重新",
  "再次",
  "自动",
  "手动",
  "系统",
  "服务",
  "项目",
  "方法",
  "数据",
  "逻辑",
  "页面",
  "接口",
  "环境",
  "你好",
  "谢谢",
]);

const ACTION_CJK_VERBS = new Set([
  "更新",
  "升级",
  "检查",
  "修改",
  "修复",
  "优化",
  "查看",
  "排查",
  "运行",
  "测试",
  "配置",
  "安装",
  "同步",
  "备份",
  "还原",
  "迁移",
]);

function normalizeTextKey(text: string): string {
  return text.trim().replace(/\s+/gu, " ").toLowerCase();
}

function damerauLevenshtein(left: string, right: string, maxDistance: number): number {
  const lenA = left.length;
  const lenB = right.length;
  if (Math.abs(lenA - lenB) > maxDistance) return maxDistance + 1;
  if (left === right) return 0;
  if (lenA === 0) return lenB;
  if (lenB === 0) return lenA;

  const matrix: number[][] = Array.from({ length: lenA + 1 }, () =>
    new Array<number>(lenB + 1).fill(0),
  );
  for (let i = 0; i <= lenA; i += 1) matrix[i]![0] = i;
  for (let j = 0; j <= lenB; j += 1) matrix[0]![j] = j;

  for (let i = 1; i <= lenA; i += 1) {
    let rowMin = maxDistance + 1;
    for (let j = 1; j <= lenB; j += 1) {
      const cost = left[i - 1] === right[j - 1] ? 0 : 1;
      let best = Math.min(
        matrix[i - 1]![j]! + 1,
        matrix[i]![j - 1]! + 1,
        matrix[i - 1]![j - 1]! + cost,
      );
      if (i > 1 && j > 1 && left[i - 1] === right[j - 2] && left[i - 2] === right[j - 1]) {
        best = Math.min(best, matrix[i - 2]![j - 2]! + 1);
      }
      matrix[i]![j] = best;
      if (best < rowMin) rowMin = best;
    }
    if (rowMin > maxDistance) return maxDistance + 1;
  }

  return matrix[lenA]![lenB]!;
}

function isSameMultiset(left: string, right: string): boolean {
  if (left.length !== right.length) return false;
  const counts = new Map<string, number>();
  for (const ch of left) {
    counts.set(ch, (counts.get(ch) ?? 0) + 1);
  }
  for (const ch of right) {
    const next = (counts.get(ch) ?? 0) - 1;
    if (next < 0) return false;
    counts.set(ch, next);
  }
  return true;
}

function extractLatinTokens(text: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (token: string) => {
    if (token.length < 2 || seen.has(token)) return;
    seen.add(token);
    out.push(token);
  };
  for (const match of text.toLowerCase().matchAll(/[a-z0-9][a-z0-9._-]{1,}/gu)) {
    const whole = match[0];
    add(whole);
    for (const part of whole.split(/[._-]+/u)) {
      if (part.length >= 2) add(part);
    }
  }
  return out;
}

function extractCjkRuns(text: string): string[] {
  const out: string[] = [];
  for (const match of text.matchAll(/[\p{Script=Han}]{2,}/gu)) {
    out.push(match[0]);
  }
  return out;
}

function extractCjkBigrams(runs: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const run of runs) {
    for (let i = 0; i <= run.length - 2; i += 1) {
      const bg = run.slice(i, i + 2);
      if (seen.has(bg)) continue;
      seen.add(bg);
      out.push(bg);
    }
  }
  return out;
}

interface CardSearchFeatures {
  readonly triggersLower: readonly string[];
  readonly latinTokens: readonly string[];
  readonly cjkText: string;
  readonly cjkBigrams: ReadonlySet<string>;
}

function buildCardFeatures(card: KnowledgeAutocompleteCardData): CardSearchFeatures {
  const triggersLower = card.triggers
    .map((trigger) => trigger.trim().toLowerCase())
    .filter((trigger) => trigger.length >= 2);

  const sourceTail = card.sourceLabel.replace(/^[^·]+·\s*/u, "").trim();
  const refStem = card.sourceRef
    .replace(/^learn-doc\/references\//u, "")
    .replace(/^skills\//u, "")
    .replace(/\/SKILL\.md$/iu, "")
    .replace(/\.md$/iu, "");
  const primaryText = [...triggersLower, sourceTail, refStem].join(" ");
  const latinTokens = extractLatinTokens(primaryText);
  const cjkRuns = extractCjkRuns(primaryText);
  const cjkBigrams = new Set(extractCjkBigrams(cjkRuns));

  return {
    triggersLower,
    latinTokens,
    cjkText: primaryText,
    cjkBigrams,
  };
}

function isStopwordPhrase(text: string): boolean {
  const lower = text.trim().toLowerCase();
  if (lower.length < 2) return true;
  if (GENERIC_LATIN_STOPWORDS.has(lower) || GENERIC_CJK_STOPWORDS.has(lower)) {
    return true;
  }
  const latin = extractLatinTokens(lower).filter((token) => !GENERIC_LATIN_STOPWORDS.has(token));
  if (latin.length > 0) return false;
  const runs = extractCjkRuns(lower);
  if (runs.length === 0) return true;
  // Consider a pure-CJK phrase generic if every non-overlapping 2-char chunk is a stopword.
  for (const run of runs) {
    if (run.length % 2 === 0) {
      let allGeneric = true;
      for (let i = 0; i < run.length; i += 2) {
        if (!GENERIC_CJK_STOPWORDS.has(run.slice(i, i + 2))) {
          allGeneric = false;
          break;
        }
      }
      if (!allGeneric) return false;
    } else {
      const bigrams = extractCjkBigrams([run]);
      if (bigrams.some((bg) => !GENERIC_CJK_STOPWORDS.has(bg))) {
        return false;
      }
    }
  }
  return true;
}

function scoreCardMatch(
  queryLower: string,
  clauseLower: string,
  queryLatinTokens: readonly string[],
  queryCjkBigrams: readonly string[],
  queryActionVerbs: readonly string[],
  card: KnowledgeAutocompleteCardData,
): { readonly score: number; readonly highlightTerm: string | null } {
  const features = buildCardFeatures(card);

  let score = 0;
  let strongDomainHits = 0;
  let mediumDomainHits = 0;
  let highlightTerm: string | null = null;
  const setHighlight = (term: string) => {
    if (highlightTerm === null || term.length > highlightTerm.length) {
      highlightTerm = term;
    }
  };

  // 1. Direct trigger phrase match
  let bestTriggerBonus = 0;
  for (const trigger of features.triggersLower) {
    if (isStopwordPhrase(trigger)) continue;
    if (queryLower.includes(trigger) || clauseLower.includes(trigger)) {
      const bonus = 56 + Math.min(20, trigger.length * 2);
      if (bonus > bestTriggerBonus) {
        bestTriggerBonus = bonus;
        setHighlight(trigger);
      }
      strongDomainHits += 1;
      continue;
    }
    if (
      !isStopwordPhrase(clauseLower) &&
      clauseLower.length >= 2 &&
      trigger.startsWith(clauseLower)
    ) {
      const bonus = clauseLower.length >= 3 ? 48 : 38;
      if (bonus > bestTriggerBonus) {
        bestTriggerBonus = bonus;
        setHighlight(clauseLower);
      }
      strongDomainHits += 1;
      continue;
    }
    if (!isStopwordPhrase(queryLower) && queryLower.length >= 2 && trigger.startsWith(queryLower)) {
      const bonus = queryLower.length >= 3 ? 48 : 38;
      if (bonus > bestTriggerBonus) {
        bestTriggerBonus = bonus;
        setHighlight(queryLower);
      }
      strongDomainHits += 1;
    }
  }
  score += bestTriggerBonus;

  // 2. ASCII/Latin exact, prefix, and Damerau-Levenshtein typo-tolerant matching
  for (const qToken of queryLatinTokens) {
    if (GENERIC_LATIN_STOPWORDS.has(qToken)) continue;
    let bestTokenScore = 0;
    let matchedTarget: string | null = null;
    let isStrongTokenHit = false;
    let isMediumTokenHit = false;

    for (const cToken of features.latinTokens) {
      if (GENERIC_LATIN_STOPWORDS.has(cToken)) continue;
      if (qToken === cToken) {
        if (qToken.length >= 3) {
          if (55 > bestTokenScore) {
            bestTokenScore = 55;
            matchedTarget = cToken;
            isStrongTokenHit = true;
          }
        } else if (30 > bestTokenScore) {
          bestTokenScore = 30;
          matchedTarget = cToken;
          isMediumTokenHit = true;
        }
        continue;
      }

      if (
        (qToken.length >= 4 && cToken.startsWith(qToken)) ||
        (cToken.length >= 4 && qToken.startsWith(cToken))
      ) {
        if (38 > bestTokenScore) {
          bestTokenScore = 38;
          matchedTarget = cToken;
          isStrongTokenHit = true;
        }
        continue;
      }

      const minLen = Math.min(qToken.length, cToken.length);
      const maxDist = minLen >= 7 ? 2 : minLen >= 4 ? 1 : 0;
      if (maxDist === 0) continue;

      const dist = damerauLevenshtein(qToken, cToken, maxDist);
      if (dist <= maxDist) {
        // Guard short 4-5 char fuzzy matches against unrelated substitutions.
        if (minLen < 6 && qToken[0] !== cToken[0] && !isSameMultiset(qToken, cToken)) {
          continue;
        }
        const fuzzyScore = dist === 1 ? 42 : 34;
        if (fuzzyScore > bestTokenScore) {
          bestTokenScore = fuzzyScore;
          matchedTarget = cToken;
          isStrongTokenHit = true;
        }
      }
    }

    if (bestTokenScore > 0) {
      score += bestTokenScore;
      if (matchedTarget) setHighlight(matchedTarget);
      if (isStrongTokenHit) strongDomainHits += 1;
      else if (isMediumTokenHit) mediumDomainHits += 1;
    }
  }

  // 3. CJK non-stopword 2-gram overlap (handles reversed phrases like "提取视频" <-> "视频提取")
  let matchedDomainCjkBigrams = 0;
  for (const bigram of queryCjkBigrams) {
    if (GENERIC_CJK_STOPWORDS.has(bigram)) continue;
    if (features.cjkBigrams.has(bigram)) {
      matchedDomainCjkBigrams += 1;
      score += 24;
      setHighlight(bigram);
    }
  }
  if (matchedDomainCjkBigrams >= 2) {
    strongDomainHits += 1;
  } else if (matchedDomainCjkBigrams === 1) {
    mediumDomainHits += 1;
  }

  // Gate strictly on domain confidence before applying secondary boosts.
  const hasConfidentDomainHit = strongDomainHits >= 1 || mediumDomainHits >= 2;
  if (!hasConfidentDomainHit || score < MIN_MATCH_SCORE) {
    return { score: 0, highlightTerm: null };
  }

  // 4. Secondary action-verb & project-page tie-break boosts
  for (const verb of queryActionVerbs) {
    if (features.cjkText.includes(verb) || card.templatePrompt.includes(verb)) {
      score += 14;
      break;
    }
  }
  if (card.sourceKind === "hindsight-page") {
    score += 4;
  }

  return { score, highlightTerm };
}

function findHighlightOffsets(
  templatePrompt: string,
  highlightTerm: string | null,
): { readonly matchStart: number; readonly matchLength: number } {
  if (!highlightTerm || highlightTerm.length === 0) {
    return { matchStart: 0, matchLength: 0 };
  }
  const idx = templatePrompt.toLowerCase().indexOf(highlightTerm.toLowerCase());
  if (idx < 0) return { matchStart: 0, matchLength: 0 };
  return { matchStart: idx, matchLength: highlightTerm.length };
}

export function matchKnowledgeCards(input: MatchKnowledgeCardsInput): MatchedKnowledgeCard[] {
  const { prompt, cursor, selectionEnd, cards, maxResults = DEFAULT_MAX_KNOWLEDGE_RESULTS } = input;

  if (maxResults <= 0 || cards.length === 0 || prompt.length === 0) {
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
  const clauseStart = findPromptClauseStart(beforeCaret);
  const clauseQuery = beforeCaret.slice(clauseStart).trim();
  if (clauseQuery.startsWith("/")) {
    return [];
  }

  const lineStart = beforeCaret.lastIndexOf("\n") + 1;
  const lineQuery = beforeCaret.slice(lineStart).trim().slice(-MAX_QUERY_CHARS);
  if (lineQuery.length < MIN_QUERY_CHARS) {
    return [];
  }

  const queryLower = lineQuery.toLowerCase();
  const clauseLower = clauseQuery.toLowerCase();
  const queryLatinTokens = extractLatinTokens(lineQuery);
  const queryCjkRuns = extractCjkRuns(lineQuery);
  const queryCjkBigrams = extractCjkBigrams(queryCjkRuns);
  const queryActionVerbs = queryCjkBigrams.filter((bg) => ACTION_CJK_VERBS.has(bg));
  const currentPromptKey = normalizeTextKey(prompt);

  const matches: MatchedKnowledgeCard[] = [];
  for (const card of cards) {
    const templatePrompt = card.templatePrompt.trim();
    if (templatePrompt.length === 0) continue;
    if (normalizeTextKey(templatePrompt) === currentPromptKey) continue;

    const { score, highlightTerm } = scoreCardMatch(
      queryLower,
      clauseLower,
      queryLatinTokens,
      queryCjkBigrams,
      queryActionVerbs,
      card,
    );
    if (score < MIN_MATCH_SCORE) continue;

    const { matchStart, matchLength } = findHighlightOffsets(templatePrompt, highlightTerm);
    matches.push({
      card,
      score,
      candidate: {
        id: `knowledge:${card.id}`,
        text: templatePrompt,
        entryKind: "full",
        tier: "knowledge",
        replaceStart: 0,
        replaceEnd: cursor,
        ghostSuffix: null,
        matchStart,
        matchLength,
        score,
        count: 1,
        lastUsedAt: card.updatedAt,
        sourceKind: card.sourceKind,
        sourceLabel: card.sourceLabel,
        cardId: card.id,
      },
    });
  }

  matches.sort(
    (left, right) =>
      right.score - left.score ||
      Date.parse(right.card.updatedAt) - Date.parse(left.card.updatedAt) ||
      left.card.id.localeCompare(right.card.id),
  );

  return matches.slice(0, maxResults);
}

export function buildRewriteCandidates(input: {
  readonly prompt: string;
  readonly cursor: number;
  readonly suggestions: readonly PromptAutocompleteRewriteSuggestionData[];
  readonly matchedCards: readonly MatchedKnowledgeCard[];
}): PromptAutocompleteCandidate[] {
  const { prompt, cursor, suggestions, matchedCards } = input;
  if (suggestions.length === 0) return [];
  const cardsById = new Map<string, KnowledgeAutocompleteCardData>();
  for (const match of matchedCards) {
    cardsById.set(match.card.id, match.card);
  }
  const currentPromptKey = normalizeTextKey(prompt);
  const out: PromptAutocompleteCandidate[] = [];
  const seen = new Set<string>();

  for (const suggestion of suggestions) {
    const text = suggestion.text.trim();
    if (text.length < 2) continue;
    const key = normalizeTextKey(text);
    if (key === currentPromptKey || seen.has(key)) continue;
    const card = cardsById.get(suggestion.cardId);
    if (!card) continue;
    seen.add(key);

    const sourceTail = card.sourceLabel.replace(/^[^·]+·\s*/u, "").trim();
    const rewriteLabel = sourceTail.length > 0 ? `改写 · ${sourceTail}` : "改写";
    out.push({
      id: `rewrite:${card.id}:${String(out.length + 1)}`,
      text,
      entryKind: "full",
      tier: "rewrite",
      replaceStart: 0,
      replaceEnd: cursor,
      ghostSuffix: null,
      matchStart: 0,
      matchLength: 0,
      score: 1000 - out.length,
      count: 1,
      lastUsedAt: card.updatedAt,
      sourceKind: card.sourceKind,
      sourceLabel: rewriteLabel,
      cardId: card.id,
    });
    if (out.length >= 2) break;
  }

  return out;
}

export function buildRecallCandidates(input: {
  readonly prompt: string;
  readonly cursor: number;
  readonly suggestions: readonly PromptAutocompleteRewriteSuggestionData[];
}): PromptAutocompleteCandidate[] {
  const { prompt, cursor, suggestions } = input;
  if (suggestions.length === 0) return [];
  const currentPromptKey = normalizeTextKey(prompt);
  const out: PromptAutocompleteCandidate[] = [];
  const seen = new Set<string>();

  for (const suggestion of suggestions) {
    const text = suggestion.text.trim();
    if (text.length < 2) continue;
    const key = normalizeTextKey(text);
    if (key === currentPromptKey || seen.has(key)) continue;
    seen.add(key);

    out.push({
      id: `recall:${String(out.length + 1)}:${key}`,
      text,
      entryKind: "full",
      tier: "recall",
      replaceStart: 0,
      replaceEnd: cursor,
      ghostSuffix: null,
      matchStart: 0,
      matchLength: 0,
      score: 1000 - out.length,
      count: 1,
      lastUsedAt: "",
      sourceKind: "recall",
      // oxlint-disable-next-line t3code/no-untranslated-copy -- Chinese-only custom recall badge label
      sourceLabel: suggestion.sourceLabel?.trim() || "记忆",
      cardId: suggestion.cardId.trim() || "recall",
    });
    if (out.length >= 2) break;
  }

  return out;
}

export function mergeAutocompleteCandidates(
  input: MergeAutocompleteCandidatesInput,
): PromptAutocompleteCandidate[] {
  const {
    prompt,
    historyCandidates,
    rewriteCandidates,
    knowledgeCandidates,
    maxResults = DEFAULT_MERGED_MAX_RESULTS,
  } = input;

  if (maxResults <= 0) return [];

  const currentPromptKey = normalizeTextKey(prompt);
  const results: PromptAutocompleteCandidate[] = [];
  const seenTexts = new Set<string>();
  const seenOutcomes = new Set<string>();

  const tryPush = (candidate: PromptAutocompleteCandidate): boolean => {
    if (results.length >= maxResults) return false;
    const textKey = normalizeTextKey(candidate.text);
    if (textKey.length === 0 || seenTexts.has(textKey)) return false;
    const outcome = normalizeTextKey(
      prompt.slice(0, candidate.replaceStart) + candidate.text + prompt.slice(candidate.replaceEnd),
    );
    if (outcome === currentPromptKey || seenOutcomes.has(outcome)) return false;
    seenTexts.add(textKey);
    seenOutcomes.add(outcome);
    results.push(candidate);
    return true;
  };

  const hasKnowledgeOrRewrite = rewriteCandidates.length > 0 || knowledgeCandidates.length > 0;
  if (!hasKnowledgeOrRewrite) {
    for (const candidate of historyCandidates) {
      if (results.length >= maxResults) break;
      tryPush(candidate);
    }
    return results;
  }

  const strongPrefixHistory: PromptAutocompleteCandidate[] = [];
  const substringHistory: PromptAutocompleteCandidate[] = [];
  for (const candidate of historyCandidates) {
    if (candidate.tier === "full-prefix" || candidate.tier === "clause-prefix") {
      strongPrefixHistory.push(candidate);
    } else {
      substringHistory.push(candidate);
    }
  }

  // Layer 1: up to 2 strong-prefix historical matches so inline ghost text stays smooth.
  let layer1Count = 0;
  let strongPrefixCursor = 0;
  while (
    strongPrefixCursor < strongPrefixHistory.length &&
    layer1Count < MAX_LAYER1_STRONG_PREFIX &&
    results.length < maxResults
  ) {
    const candidate = strongPrefixHistory[strongPrefixCursor]!;
    strongPrefixCursor += 1;
    if (tryPush(candidate)) {
      layer1Count += 1;
    }
  }

  // Layer 2: smart rewrites (1-2) followed immediately by 0ms knowledge cards, guaranteed
  // at least 3 slots (up to filling the 5-row visible fold) ahead of remaining history.
  const knowledgePool: readonly PromptAutocompleteCandidate[] = [
    ...rewriteCandidates,
    ...knowledgeCandidates,
  ];
  const layer2Quota = Math.min(
    maxResults - results.length,
    Math.max(3, FIRST_SCREEN_ROWS - layer1Count),
  );
  let layer2Count = 0;
  let knowledgeCursor = 0;
  while (
    knowledgeCursor < knowledgePool.length &&
    layer2Count < layer2Quota &&
    results.length < maxResults
  ) {
    const candidate = knowledgePool[knowledgeCursor]!;
    knowledgeCursor += 1;
    if (tryPush(candidate)) {
      layer2Count += 1;
    }
  }

  // Layer 3: remaining strong-prefix history -> weak substring history -> remaining knowledge.
  for (
    let i = strongPrefixCursor;
    i < strongPrefixHistory.length && results.length < maxResults;
    i += 1
  ) {
    tryPush(strongPrefixHistory[i]!);
  }
  for (const candidate of substringHistory) {
    if (results.length >= maxResults) break;
    tryPush(candidate);
  }
  for (let i = knowledgeCursor; i < knowledgePool.length && results.length < maxResults; i += 1) {
    tryPush(knowledgePool[i]!);
  }

  return results;
}
