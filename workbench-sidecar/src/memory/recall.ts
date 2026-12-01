import type { MagpieMemoryItem, MemoryRecallCandidate, MemoryScopeTier } from "./types.ts";

const MAX_CLAUSES = 4;
const DEFAULT_RECALL_LIMIT = 4;

const CJK_STOP_WORDS = new Set([
  "我的",
  "你的",
  "他的",
  "她的",
  "它的",
  "我们",
  "你们",
  "他们",
  "这个",
  "那个",
  "这些",
  "那些",
  "什么",
  "怎么",
  "怎样",
  "如何",
  "为什么",
  "可以",
  "能够",
  "需要",
  "应该",
  "已经",
  "正在",
  "如果",
  "因为",
  "所以",
  "但是",
  "不过",
  "而且",
  "或者",
  "以及",
  "还是",
  "就是",
  "不是",
  "没有",
  "一下",
  "一些",
  "一点",
  "一起",
  "一直",
  "一样",
  "帮我",
  "请帮",
  "请问",
  "麻烦",
  "看看",
  "看下",
  "查下",
  "查一",
  "写入",
  "写上",
  "加上",
  "最后",
  "然后",
  "现在",
  "今天",
  "明天",
  "刚才",
  "之前",
  "之后",
  "这里",
  "那里",
  "里面",
  "外面",
  "方面",
  "时候",
  "东西",
  "地方",
  "问题",
  "情况",
  "一下",
  "处理",
  "执行",
  "进行",
  "使用",
  "通过",
  "根据",
  "关于",
  "对于",
  "按照",
  "有没有",
  "是不是",
  "好的",
  "知道",
  "明白",
  "谢谢",
  "感谢",
  "没事",
  "不用",
  "回事",
]);

const CJK_BOUNDARY_CHARS = new Set([
  "的",
  "了",
  "着",
  "过",
  "吧",
  "吗",
  "呢",
  "啊",
  "呀",
  "哦",
  "嗯",
  "把",
  "被",
  "给",
  "让",
  "向",
  "往",
  "在",
  "从",
  "到",
  "与",
  "和",
  "跟",
  "或",
  "也",
  "都",
  "就",
  "才",
  "又",
  "还",
  "再",
  "很",
  "太",
  "最",
  "更",
  "请",
  "帮",
  "我",
  "你",
  "他",
  "她",
  "它",
  "这",
  "那",
  "个",
  "一",
  "有",
  "没",
  "不",
  "啥",
  "么",
  "看",
  "来",
  "去",
  "是",
  "为",
  "以",
  "之",
  "于",
]);

const ASCII_STOP_WORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "that",
  "this",
  "from",
  "into",
  "have",
  "has",
  "are",
  "was",
  "were",
  "will",
  "can",
  "not",
  "but",
  "you",
  "your",
  "our",
  "out",
  "all",
  "any",
  "how",
  "what",
  "when",
  "where",
  "why",
  "use",
  "get",
  "set",
  "run",
  "add",
  "fix",
]);

export interface ClauseTerm {
  readonly text: string;
  readonly kind: "ascii" | "cjk";
}

export function splitRecallClauses(query: string, maxClauses = MAX_CLAUSES): string[] {
  const normalized = query.trim();
  if (!normalized) return [];
  const rawParts = normalized
    .split(/[\r\n。！？!?；;，,、]+/u)
    .map((part) => part.trim())
    .filter((part) => part.length >= 2);
  const seen = new Set<string>();
  const clauses: string[] = [];
  for (const part of rawParts) {
    const key = part.toLocaleLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    clauses.push(part);
    if (clauses.length >= maxClauses) break;
  }
  if (clauses.length === 0 && normalized.length >= 2) {
    clauses.push(normalized);
  }
  return clauses;
}

export function extractClauseTerms(clause: string): ClauseTerm[] {
  const terms: ClauseTerm[] = [];
  const seen = new Set<string>();

  const push = (text: string, kind: "ascii" | "cjk") => {
    if (seen.has(text)) return;
    seen.add(text);
    terms.push({ text, kind });
  };

  for (const match of clause.matchAll(/[a-z0-9][a-z0-9_.-]*/giu)) {
    const token = match[0].toLocaleLowerCase();
    if (token.length < 2 || ASCII_STOP_WORDS.has(token)) continue;
    push(token, "ascii");
  }

  for (const match of clause.matchAll(/[\u3400-\u9fff]+/gu)) {
    const segment = match[0];
    if (segment.length < 2) continue;
    const chars = [...segment];
    for (let index = 0; index < chars.length - 1; index += 1) {
      const left = chars[index]!;
      const right = chars[index + 1]!;
      const bigram = `${left}${right}`;
      if (CJK_STOP_WORDS.has(bigram)) continue;
      if (CJK_BOUNDARY_CHARS.has(left) || CJK_BOUNDARY_CHARS.has(right)) continue;
      push(bigram, "cjk");
    }
  }

  return terms;
}

function searchableTextOf(memory: MagpieMemoryItem): string {
  return `${memory.text}\n${memory.why}`.toLocaleLowerCase();
}

export function resolveScopeTier(scope: string, currentProjectKey: string | null): MemoryScopeTier {
  if (currentProjectKey && scope === `project:${currentProjectKey}`) {
    return "project";
  }
  if (scope === "global") {
    return "global";
  }
  return "other";
}

function asciiTermMatches(haystack: string, term: string): boolean {
  if (!haystack.includes(term)) return false;
  if (term.length >= 4) return true;
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  return new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`, "iu").test(haystack);
}

interface KeywordHit {
  readonly memory: MagpieMemoryItem;
  readonly score: number;
  readonly strong: boolean;
  readonly matchedTerms: readonly string[];
}

function buildDocumentFrequency(
  haystacks: readonly string[],
  terms: readonly ClauseTerm[],
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const term of terms) {
    let df = 0;
    for (const haystack of haystacks) {
      const matched =
        term.kind === "ascii"
          ? asciiTermMatches(haystack, term.text)
          : haystack.includes(term.text);
      if (matched) df += 1;
    }
    counts.set(term.text, df);
  }
  return counts;
}

function rankClauseKeywords(
  memories: readonly MagpieMemoryItem[],
  haystacks: readonly string[],
  clause: string,
): KeywordHit[] {
  const terms = extractClauseTerms(clause);
  if (terms.length === 0 || memories.length === 0) return [];
  const docFreq = buildDocumentFrequency(haystacks, terms);
  const totalDocs = Math.max(1, memories.length);
  const hits: KeywordHit[] = [];

  for (let index = 0; index < memories.length; index += 1) {
    const memory = memories[index]!;
    const haystack = haystacks[index]!;
    const matchedTerms: string[] = [];
    let score = 0;
    let hasStrongAscii = false;
    let hasHighIdfCjk = false;

    for (const term of terms) {
      const matched =
        term.kind === "ascii"
          ? asciiTermMatches(haystack, term.text)
          : haystack.includes(term.text);
      if (!matched) continue;
      const df = docFreq.get(term.text) ?? 1;
      const ratio = df / totalDocs;
      // Ignore ultra-common terms that match >30% of the memory corpus unless paired with specific terms
      const idf = Math.log((totalDocs + 1) / (df + 0.5)) + 0.5;
      matchedTerms.push(term.text);
      if (term.kind === "ascii") {
        score += 1.6 * idf;
        if (term.text.length >= 3 && ratio <= 0.25) hasStrongAscii = true;
      } else {
        score += idf;
        if (df <= Math.max(3, Math.floor(totalDocs * 0.06))) hasHighIdfCjk = true;
      }
    }

    if (matchedTerms.length === 0) continue;
    // Require at least one high-specificity match or 2+ matched terms to prevent casual chatter noise
    const specificEnough = hasStrongAscii || hasHighIdfCjk || matchedTerms.length >= 2;
    if (!specificEnough) continue;

    // Strong match (eligible even for cross-project memories):
    // - explicit ASCII keyword + another match, or a rare ASCII keyword (<= 8% of corpus)
    // - or >= 2 matched terms with strong score
    // - or a very rare CJK term (appears in <= 2% of corpus, at most 3 docs)
    const minDf = Math.min(...matchedTerms.map((term) => docFreq.get(term) ?? totalDocs));
    const strong =
      (hasStrongAscii && (matchedTerms.length >= 2 || minDf <= Math.max(4, totalDocs * 0.08))) ||
      (matchedTerms.length >= 2 && score >= 4.2) ||
      (hasHighIdfCjk && minDf <= 3 && score >= 3.2);

    hits.push({ memory, score, strong, matchedTerms });
  }

  hits.sort((left, right) => right.score - left.score);
  return hits;
}

const TIER_WEIGHT: Record<MemoryScopeTier, number> = {
  project: 3,
  global: 2,
  other: 1,
};

const TIER_SCORE_BONUS: Record<MemoryScopeTier, number> = {
  project: 1.5,
  global: 0.6,
  other: 0,
};

function effectiveQueryChars(query: string): number {
  const ascii = [...query.matchAll(/[a-z0-9]/giu)].length;
  const cjk = [...query.matchAll(/[\u3400-\u9fff]/gu)].length;
  return ascii + cjk;
}

export function combineMemoryRecall(input: {
  readonly query: string;
  readonly memories: readonly MagpieMemoryItem[];
  readonly currentProjectKey: string | null;
  readonly semanticRanksByClause: ReadonlyMap<string, readonly string[]>;
  readonly limit?: number;
}): MemoryRecallCandidate[] {
  const limit = Math.max(1, Math.min(8, input.limit ?? DEFAULT_RECALL_LIMIT));
  const activeMemories = input.memories.filter((memory) => memory.status === "active");
  if (activeMemories.length === 0) return [];

  const clauses = splitRecallClauses(input.query);
  if (clauses.length === 0) return [];

  const byId = new Map(activeMemories.map((memory) => [memory.id, memory]));
  const haystacks = activeMemories.map(searchableTextOf);

  interface Aggregated {
    readonly memory: MagpieMemoryItem;
    readonly scopeTier: MemoryScopeTier;
    keywordScore: number;
    keywordStrong: boolean;
    bestSemanticRank: number;
    readonly matchedClauses: Set<string>;
    readonly matchedTerms: Set<string>;
  }

  const aggregated = new Map<string, Aggregated>();
  const ensure = (memory: MagpieMemoryItem): Aggregated => {
    const existing = aggregated.get(memory.id);
    if (existing) return existing;
    const entry: Aggregated = {
      memory,
      scopeTier: resolveScopeTier(memory.scope, input.currentProjectKey),
      keywordScore: 0,
      keywordStrong: false,
      bestSemanticRank: Number.POSITIVE_INFINITY,
      matchedClauses: new Set<string>(),
      matchedTerms: new Set<string>(),
    };
    aggregated.set(memory.id, entry);
    return entry;
  };

  let anyKeywordHit = false;
  const clauseKeywordWinners = new Map<string, KeywordHit[]>();

  for (const clause of clauses) {
    const hits = rankClauseKeywords(activeMemories, haystacks, clause);
    const eligibleHits = hits.filter((hit) => {
      const tier = resolveScopeTier(hit.memory.scope, input.currentProjectKey);
      return tier !== "other" || hit.strong;
    });
    clauseKeywordWinners.set(clause, eligibleHits);
    for (const hit of eligibleHits.slice(0, limit)) {
      anyKeywordHit = true;
      const entry = ensure(hit.memory);
      entry.keywordScore = Math.max(entry.keywordScore, hit.score);
      if (hit.strong) entry.keywordStrong = true;
      entry.matchedClauses.add(clause);
      for (const term of hit.matchedTerms) entry.matchedTerms.add(term);
    }

    const semanticIds = input.semanticRanksByClause.get(clause) ?? [];
    for (let rank = 0; rank < Math.min(semanticIds.length, 6); rank += 1) {
      const id = semanticIds[rank]!;
      const memory = byId.get(id);
      if (!memory) continue;
      const existing = aggregated.get(id);
      if (existing) {
        existing.bestSemanticRank = Math.min(existing.bestSemanticRank, rank);
        existing.matchedClauses.add(clause);
      }
    }
  }

  const compareEntries = (left: Aggregated, right: Aggregated): number => {
    // Keyword hits always rank before semantic-only items
    const leftKw = left.keywordScore > 0 ? 1 : 0;
    const rightKw = right.keywordScore > 0 ? 1 : 0;
    if (leftKw !== rightKw) return rightKw - leftKw;
    // Combine keyword relevance with scope/pin boost so a strong cross-project hit
    // (e.g. matching "cron" + "进度") is not buried under a weak global match.
    const leftTotal =
      left.keywordScore + TIER_SCORE_BONUS[left.scopeTier] + (left.memory.pinned ? 0.4 : 0);
    const rightTotal =
      right.keywordScore + TIER_SCORE_BONUS[right.scopeTier] + (right.memory.pinned ? 0.4 : 0);
    if (Math.abs(rightTotal - leftTotal) > 0.25) {
      return rightTotal - leftTotal;
    }
    // Tiebreak by scope tier (Project > Global > Other), then pinned, then semantic rank
    const tierDiff = TIER_WEIGHT[right.scopeTier] - TIER_WEIGHT[left.scopeTier];
    if (tierDiff !== 0) return tierDiff;
    if (left.memory.pinned !== right.memory.pinned) return left.memory.pinned ? -1 : 1;
    if (left.bestSemanticRank !== right.bestSemanticRank) {
      return left.bestSemanticRank - right.bestSemanticRank;
    }
    return right.memory.updated.localeCompare(left.memory.updated);
  };

  if (anyKeywordHit) {
    // Ensure each clause that had keyword hits gets representation first (so multi-intent prompts surface both)
    const selectedIds = new Set<string>();
    const results: Aggregated[] = [];

    for (const clause of clauses) {
      const hits = clauseKeywordWinners.get(clause) ?? [];
      if (hits.length === 0) continue;
      const rankedForClause = hits
        .map((hit) => aggregated.get(hit.memory.id))
        .filter((entry): entry is Aggregated => entry !== undefined)
        .sort(compareEntries);
      const best = rankedForClause.find((entry) => !selectedIds.has(entry.memory.id));
      if (best && results.length < limit) {
        selectedIds.add(best.memory.id);
        results.push(best);
      }
    }

    const remainingKeyword = [...aggregated.values()]
      .filter((entry) => entry.keywordScore > 0 && !selectedIds.has(entry.memory.id))
      .sort(compareEntries);
    for (const entry of remainingKeyword) {
      if (results.length >= limit) break;
      selectedIds.add(entry.memory.id);
      results.push(entry);
    }

    // Supplement with semantic top-1 per clause that had no keyword hit (project/global only),
    // up to at most 1 tentative semantic supplement so we don't flood unrelated items.
    if (results.length < limit) {
      const clausesWithoutKeyword = clauses.filter(
        (clause) => (clauseKeywordWinners.get(clause)?.length ?? 0) === 0,
      );
      for (const clause of clausesWithoutKeyword) {
        if (results.length >= limit) break;
        const semanticIds = input.semanticRanksByClause.get(clause) ?? [];
        const pick = semanticIds
          .slice(0, 3)
          .map((id) => byId.get(id))
          .find(
            (memory): memory is MagpieMemoryItem =>
              memory !== undefined &&
              !selectedIds.has(memory.id) &&
              resolveScopeTier(memory.scope, input.currentProjectKey) !== "other",
          );
        if (pick) {
          const entry = ensure(pick);
          entry.bestSemanticRank = semanticIds.indexOf(pick.id);
          entry.matchedClauses.add(clause);
          selectedIds.add(pick.id);
          results.push(entry);
          break;
        }
      }
    }

    results.sort(compareEntries);
    return results.slice(0, limit).map((entry) => ({
      memory: entry.memory,
      matchKind: entry.keywordScore > 0 ? "keyword" : "semantic",
      matchedClauses: [...entry.matchedClauses],
      matchedTerms: [...entry.matchedTerms],
      scopeTier: entry.scopeTier,
      tentative: entry.keywordScore === 0,
    }));
  }

  // No keyword match at all: because /api/memory/rank returns order without similarity scores,
  // return at most 1 tentative semantic suggestion (only when the query carries enough concrete
  // terms and a project/global memory sits at the top of semantic rank).
  const concreteTerms = new Set(
    clauses.flatMap((clause) => extractClauseTerms(clause).map((t) => t.text)),
  );
  if (effectiveQueryChars(input.query) < 6 || concreteTerms.size < 2) {
    return [];
  }
  const semanticCandidates: { memory: MagpieMemoryItem; clause: string; rank: number }[] = [];
  for (const clause of clauses) {
    const semanticIds = input.semanticRanksByClause.get(clause) ?? [];
    for (let rank = 0; rank < Math.min(semanticIds.length, 3); rank += 1) {
      const memory = byId.get(semanticIds[rank]!);
      if (!memory) continue;
      if (resolveScopeTier(memory.scope, input.currentProjectKey) === "other") continue;
      semanticCandidates.push({ memory, clause, rank });
      break;
    }
  }
  if (semanticCandidates.length === 0) return [];
  semanticCandidates.sort((left, right) => {
    const leftTier = resolveScopeTier(left.memory.scope, input.currentProjectKey);
    const rightTier = resolveScopeTier(right.memory.scope, input.currentProjectKey);
    const tierDiff = TIER_WEIGHT[rightTier] - TIER_WEIGHT[leftTier];
    if (tierDiff !== 0) return tierDiff;
    if (left.rank !== right.rank) return left.rank - right.rank;
    if (left.memory.pinned !== right.memory.pinned) return left.memory.pinned ? -1 : 1;
    return right.memory.updated.localeCompare(left.memory.updated);
  });
  const top = semanticCandidates[0]!;
  return [
    {
      memory: top.memory,
      matchKind: "semantic",
      matchedClauses: [top.clause],
      matchedTerms: [],
      scopeTier: resolveScopeTier(top.memory.scope, input.currentProjectKey),
      tentative: true,
    },
  ];
}
