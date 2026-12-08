import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import {
  extractGeminiText,
  GEMINI_EMBEDDING_DEFAULT_DIMS,
  GEMINI_EMBEDDING_DEFAULT_MODEL,
} from "../shared/geminiClient.ts";
import type { Logger } from "../shared/logger.ts";
import type { ModelService } from "../shared/modelService.ts";
import { isRecord } from "../util.ts";
import type { McpSchemaService } from "./mcpSchemas.ts";
import type { SiliconFlowRerankHit } from "./siliconflowClient.ts";
import type {
  McpServerMetadata,
  ToolKind,
  ToolSearchCandidate,
  ToolSearchMatchKind,
  ToolSearchResponse,
  ToolSearchResultItem,
} from "./types.ts";

const VECTOR_CACHE_FILENAME = "tool-vector-index.json";
const EXTRACTOR_VERSION = "v5";
const EMBED_BATCH_SIZE = 32;
const EMBED_MAX_CONCURRENCY = 3;
const MAX_CACHED_VECTORS = 1000;
const QUERY_VECTOR_CACHE_TTL_MS = 5 * 60_000;
const MAX_QUERY_VECTOR_CACHE = 64;
const RERANK_CACHE_TTL_MS = 5 * 60_000;
const MAX_RERANK_CACHE = 128;
const RRF_K = 40;

/**
 * Calibrated Stage-1 whole-capability-document floors per embedding model family:
 * - BAAI/bge-m3 (1024d): unrelated & homonym-trap queries sit < 0.50 while true semantic hits >= 0.50.
 * - gemini-embedding-001 (768d): unrelated queries sit around 0.45-0.61 while matches score >= 0.63.
 */
export const DEFAULT_BGE_MIN_VECTOR_SIMILARITY = 0.5;
export const DEFAULT_MIN_VECTOR_SIMILARITY = 0.63;

const SEMANTIC_RELATIVE_DROP = 0.055;
const MAX_STAGE1_USER_SEMANTIC_HITS = 6;
const MAX_STAGE1_BUILTIN_SEMANTIC_HITS = 6;

const BGE_STAGE1_RELATIVE_TRIGGER = 0.56;
const BGE_RERANK_POOL_MIN_SIM = 0.34;
const BGE_CONFIDENT_RERANK_MIN_WV = 0.42;
const BGE_HIGH_CONFIDENT_RERANK = 0.2;
const BGE_SEMANTIC_RERANK_SUPPORT_FLOOR = 0.001;

const GEMINI_STAGE1_RELATIVE_TRIGGER = 0.66;
const GEMINI_RERANK_POOL_MIN_SIM = 0.52;

const SILICONFLOW_RERANK_MAX_VECTOR = 28;
const SILICONFLOW_RERANK_MAX_LEXICAL = 6;
const SILICONFLOW_RERANK_MAX_POOL = 32;
const CROSS_ENCODER_CONFIDENT_FLOOR = 0.05;
const CROSS_ENCODER_RELATIVE_RATIO = 0.12;

const GEMINI_RERANK_MAX_VECTOR = 10;
const GEMINI_RERANK_MAX_LEXICAL = 6;
const GEMINI_RERANK_MAX_POOL = 12;
const GEMINI_RERANK_MIN_SCORE = 55;
const GEMINI_RERANK_RELATIVE_DROP = 25;
const GEMINI_RERANK_RELATIVE_TRIGGER = 85;

const DEFAULT_RERANK_TIMEOUT_MS = 4_500;
const RERANK_BACKOFF_MS = 30_000;

const SHORT_ASCII_RE = /^[a-z0-9]{1,3}$/u;
const PURE_ASCII_IDENTIFIER_RE = /^[a-z0-9][a-z0-9._:/-]*$/iu;
const NEGATIVE_CAPABILITY_CLAUSE_RE =
  /^(?:do not use\b|don't use\b|not for\b|it is not for\b|avoid using\b|never use\b|不要用于|不适用于|请勿用于)/iu;
const MAX_DOC_TEXT_CHARS = 2400;
const MAX_LLM_RERANK_SUMMARY_CHARS = 320;
const MAX_SNIPPET_CHARS = 120;

const TOOL_RERANK_SYSTEM_PROMPT =
  '你是精准的工具检索重排器。给定用户搜索词与候选工具列表（MCP/Skill），请严格按“该工具能否直接满足用户搜索词意图”给每个相关候选打 0-100 的相关度整数分：90-100=核心直接匹配，70-89=高度相关可用，55-69=部分场景可用，低于55=弱相关或无关（直接忽略，不要返回）。宁缺毋滥，不要因为个别字面巧合打高分；如果搜索词与所有候选都无关，返回空数组 {"items":[]}。严格输出 JSON：{"items":[{"id":"...","score":92}]}。';

const CJK_SEGMENTER =
  typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter("zh-CN", { granularity: "word" })
    : null;

/**
 * Pure grammatical particles, demonstratives, interrogatives, and generic intent auxiliaries.
 * Concrete content words (time nouns, domain verbs/nouns) are deliberately excluded.
 */
const CJK_FILLER_TOKENS: ReadonlySet<string> = new Set([
  "的",
  "了",
  "是",
  "在",
  "和",
  "与",
  "一个",
  "一下",
  "一些",
  "可以",
  "用于",
  "用来",
  "工具",
  "帮我",
  "帮忙",
  "我要",
  "我想",
  "需要",
  "什么",
  "怎么",
  "怎么样",
  "怎样",
  "如何",
  "哪些",
  "哪个",
  "为什么",
  "请问",
  "能否",
  "能不能",
  "有没有",
  "没有",
  "这里",
  "那里",
  "这个",
  "那个",
  "进行",
  "使用",
  "通过",
  "关于",
  "相关",
  "支持",
]);

/**
 * Pure English grammatical stopwords (articles, pronouns, prepositions, auxiliaries) so casual
 * phrases like "for me" do not falsely match hyphenated tool identifiers like "grill-me".
 */
const ENGLISH_STOPWORDS: ReadonlySet<string> = new Set([
  "a",
  "an",
  "the",
  "to",
  "of",
  "in",
  "on",
  "at",
  "by",
  "for",
  "with",
  "from",
  "as",
  "is",
  "am",
  "are",
  "was",
  "were",
  "be",
  "been",
  "do",
  "does",
  "did",
  "me",
  "my",
  "we",
  "us",
  "our",
  "you",
  "your",
  "he",
  "him",
  "his",
  "she",
  "her",
  "it",
  "its",
  "they",
  "them",
  "or",
  "and",
  "but",
  "if",
  "so",
  "no",
  "not",
  "can",
  "will",
  "this",
  "that",
  "these",
  "those",
  "how",
  "what",
  "why",
  "when",
  "where",
  "who",
  "all",
  "any",
  "into",
  "onto",
  "out",
  "up",
  "about",
  "just",
  "get",
  "use",
  "make",
  "help",
  "please",
  "want",
  "need",
]);

interface CachedVectorEntry {
  readonly values: readonly number[];
  readonly updatedAt: number;
}

interface VectorCacheFileData {
  readonly version: 1;
  readonly model: string;
  readonly dims: number;
  readonly entries: Readonly<Record<string, CachedVectorEntry>>;
}

interface QueryVectorCacheEntry {
  readonly values: readonly number[];
  readonly cachedAt: number;
}

interface RerankScoreEntry {
  readonly id: string;
  readonly score: number;
}

interface RerankCacheEntry {
  readonly scores: readonly RerankScoreEntry[];
  readonly cachedAt: number;
}

export type ToolEmbedClient = Pick<ModelService, "embedContent" | "batchEmbedContents"> &
  Partial<Pick<ModelService, "generateContent">>;

export interface ToolSiliconFlowClient {
  readonly isConfigured: () => boolean;
  readonly getEmbeddingSpec: () => { readonly model: string; readonly dims: number };
  readonly getRerankModel: () => string;
  readonly embedContent: (input: {
    readonly text: string;
    readonly model?: string;
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
  }) => Promise<readonly number[]>;
  readonly batchEmbedContents: (input: {
    readonly items: readonly { readonly text: string }[];
    readonly model?: string;
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
  }) => Promise<readonly (readonly number[])[]>;
  readonly rerank: (input: {
    readonly query: string;
    readonly documents: readonly string[];
    readonly model?: string;
    readonly topN?: number;
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
  }) => Promise<readonly SiliconFlowRerankHit[]>;
}

export interface ToolSearchServiceOptions {
  readonly workbenchDataDir: string;
  readonly mcpSchemas: McpSchemaService;
  readonly siliconflow?: ToolSiliconFlowClient;
  readonly modelService?: ToolEmbedClient;
  readonly getCachedTranslation?: (rawText: string) => string | null;
  readonly logger?: Logger;
  readonly embeddingModel?: string;
  readonly embeddingDims?: number;
  readonly minVectorSimilarity?: number;
  readonly enableRerank?: boolean;
  readonly rerankTimeoutMs?: number;
  readonly now?: () => number;
}

interface ActiveEmbedProfile {
  readonly provider: "siliconflow" | "gemini";
  readonly model: string;
  readonly dims: number;
  readonly minVectorSimilarity: number;
  readonly relativeTrigger: number;
  readonly poolMinSim: number;
}

interface EnrichedCandidate {
  readonly candidate: ToolSearchCandidate;
  readonly mcpMeta: McpServerMetadata | null;
  readonly zhDescription: string | null;
  readonly docText: string;
  readonly capabilitySummary: string;
  readonly llmRerankSummary: string;
}

export interface LexicalScoredCandidate {
  readonly candidate: ToolSearchCandidate;
  readonly exact: boolean;
  readonly directNameMatch: boolean;
  readonly strongMatch: boolean;
  readonly score: number;
  readonly snippet: string;
}

interface ExtractedQueryTokens {
  readonly primary: readonly string[];
  readonly secondary: readonly string[];
  readonly all: readonly string[];
}

function writePrivateJsonAtomic(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tempPath = `${filePath}.${randomBytes(6).toString("hex")}.tmp`;
  const payload = JSON.stringify(data);
  try {
    writeFileSync(tempPath, payload, { encoding: "utf8", mode: 0o600 });
    try {
      chmodSync(tempPath, 0o600);
    } catch {
      // Ignore chmod failures on non-POSIX filesystems.
    }
    renameSync(tempPath, filePath);
  } catch (error) {
    try {
      unlinkSync(tempPath);
    } catch {
      // Best-effort cleanup.
    }
    throw error;
  }
}

function normalizeWhitespace(raw: string): string {
  return raw.replace(/\s+/gu, " ").trim();
}

function clipSnippet(raw: string): string {
  const cleaned = normalizeWhitespace(raw);
  if (cleaned.length <= MAX_SNIPPET_CHARS) return cleaned;
  return `${cleaned.slice(0, MAX_SNIPPET_CHARS - 1).trimEnd()}…`;
}

function normalizeIdentifier(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[\s._:/-]+/gu, "");
}

function isNormalizedAlias(left: string, right: string): boolean {
  const normLeft = normalizeIdentifier(left);
  const normRight = normalizeIdentifier(right);
  return normLeft.length > 0 && normLeft === normRight;
}

function extractQueryTokens(raw: string): ExtractedQueryTokens {
  const trimmed = raw.trim();
  if (!trimmed) return { primary: [], secondary: [], all: [] };

  const primary: string[] = [];
  const secondary: string[] = [];
  const seenPrimary = new Set<string>();
  const seenSecondary = new Set<string>();

  const addPrimary = (value: string) => {
    const normalized = value.trim().toLowerCase();
    if (!normalized) return;
    if (CJK_FILLER_TOKENS.has(normalized) || ENGLISH_STOPWORDS.has(normalized)) return;
    if (/^[a-z0-9]$/u.test(normalized)) return;
    if (seenPrimary.has(normalized)) return;
    seenPrimary.add(normalized);
    primary.push(normalized);
  };

  const addSecondary = (value: string) => {
    const normalized = value.trim().toLowerCase();
    if (!normalized) return;
    if (CJK_FILLER_TOKENS.has(normalized) || ENGLISH_STOPWORDS.has(normalized)) return;
    if (/^[a-z0-9]$/u.test(normalized)) return;
    if (seenPrimary.has(normalized) || seenSecondary.has(normalized)) return;
    seenSecondary.add(normalized);
    secondary.push(normalized);
  };

  const parts = trimmed.split(/[\s,，。、；;:：/\\|()（）[\]{}]+/u).filter(Boolean);
  for (const part of parts) {
    const hasHan = /\p{Script=Han}/u.test(part);
    if (!hasHan) {
      addPrimary(part);
      const subIdentifiers = part.split(/[-_.:/]+/u).filter(Boolean);
      for (const sub of subIdentifiers) {
        addPrimary(sub);
        const camelParts = sub.replace(/([a-z0-9])([A-Z])/gu, "$1 $2").split(/\s+/u);
        for (const cp of camelParts) addPrimary(cp);
      }
      continue;
    }

    const asciiRuns = part.match(/[A-Za-z0-9][A-Za-z0-9._:-]*/gu) ?? [];
    for (const ascii of asciiRuns) {
      addPrimary(ascii);
      for (const sub of ascii.split(/[-_.:]+/u).filter(Boolean)) {
        addPrimary(sub);
      }
    }

    const cjkRuns = part.match(/[\p{Script=Han}]+/gu) ?? [];
    for (const run of cjkRuns) {
      if (CJK_SEGMENTER) {
        const words: string[] = [];
        let singleCharBuffer = "";
        const flushSingleChars = () => {
          if (singleCharBuffer.length >= 2) {
            words.push(singleCharBuffer);
          }
          singleCharBuffer = "";
        };
        for (const seg of CJK_SEGMENTER.segment(run)) {
          if (!seg.isWordLike) {
            flushSingleChars();
            continue;
          }
          // Coalesce adjacent non-filler single characters that ICU occasionally splits
          // (e.g. "上传" -> "上"+"传", "网盘" -> "网"+"盘", "知乎" -> "知"+"乎").
          if (seg.segment.length === 1 && !CJK_FILLER_TOKENS.has(seg.segment)) {
            singleCharBuffer += seg.segment;
          } else {
            flushSingleChars();
            if (seg.segment.length >= 2) {
              words.push(seg.segment);
            }
          }
        }
        flushSingleChars();

        if (words.length > 0) {
          for (const word of words) {
            addPrimary(word);
            if (word.length >= 3) {
              for (let i = 0; i <= word.length - 2 && secondary.length < 16; i += 1) {
                addSecondary(word.slice(i, i + 2));
              }
            }
          }
        } else if (run.length >= 2) {
          addPrimary(run);
        } else if (run.length === 1) {
          addPrimary(run);
        }
      } else if (run.length >= 2) {
        for (let i = 0; i <= run.length - 2 && primary.length < 24; i += 1) {
          addPrimary(run.slice(i, i + 2));
        }
      } else {
        addPrimary(run);
      }
    }
  }

  const cappedPrimary = primary.slice(0, 24);
  const cappedSecondary = secondary.slice(0, 12);
  return {
    primary: cappedPrimary,
    secondary: cappedSecondary,
    all: [...cappedPrimary, ...cappedSecondary].slice(0, 32),
  };
}

export function tokenizeSearchText(raw: string): string[] {
  return [...extractQueryTokens(raw).all];
}

function mcpSummaryTranslationKey(mcpMeta: McpServerMetadata | null): string | null {
  if (!mcpMeta || mcpMeta.note || mcpMeta.tools.length === 0) return null;
  const first = mcpMeta.tools[0]!;
  if (first.description) return `${first.name} · ${first.description}`;
  return null;
}

function distinctShortDescription(candidate: ToolSearchCandidate): string | null {
  const shortDesc = candidate.shortDescription?.trim();
  if (!shortDesc) return null;
  const fullDesc = candidate.description?.trim() ?? "";
  if (fullDesc && fullDesc.toLowerCase().includes(shortDesc.toLowerCase())) {
    return null;
  }
  return shortDesc;
}

function splitPositiveCapabilitySentences(raw: string): string[] {
  const normalized = normalizeWhitespace(raw);
  if (!normalized) return [];
  const rawParts = normalized
    .split(/(?<=[.!?。！？;；])\s*/u)
    .map((part) => part.trim())
    .filter((part) => part.length >= 4 && !NEGATIVE_CAPABILITY_CLAUSE_RE.test(part));
  if (rawParts.length > 0) return rawParts;
  return NEGATIVE_CAPABILITY_CLAUSE_RE.test(normalized) ? [] : [normalized];
}

function buildSafeDocumentText(
  candidate: ToolSearchCandidate,
  mcpMeta: McpServerMetadata | null,
  zhDescription: string | null,
  zhShortDescription: string | null,
): string {
  const lines: string[] = [candidate.name];
  if (candidate.displayName && !isNormalizedAlias(candidate.displayName, candidate.name)) {
    lines.push(candidate.displayName);
  }
  const capabilityText = buildCapabilitySummaryText(
    candidate,
    mcpMeta,
    zhDescription,
    zhShortDescription,
    { singleLanguageForHan: null },
  );
  if (capabilityText) {
    lines.push(capabilityText);
  }
  return lines.join("\n").slice(0, MAX_DOC_TEXT_CHARS);
}

/**
 * Builds capability-only summary text (omitting tool names so homonyms in identifiers like "grill"
 * or "review" cannot double-score in Stage-2 reranking, and excluding "Do not use..." clauses).
 * When `singleLanguageForHan` is set (Stage-2 reranking), avoids duplicating both languages when
 * the query's own language already has full capability text, preventing cross-encoder dilution.
 */
function buildCapabilitySummaryText(
  candidate: ToolSearchCandidate,
  mcpMeta: McpServerMetadata | null,
  zhDescription: string | null,
  zhShortDescription: string | null,
  options: { readonly singleLanguageForHan: boolean | null } = { singleLanguageForHan: null },
): string {
  const zhLines: string[] = [];
  const otherLines: string[] = [];
  const seen = new Set<string>();
  const pushUnique = (text: string) => {
    const clean = normalizeWhitespace(text);
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    if (containsHan(clean)) zhLines.push(clean);
    else otherLines.push(clean);
  };

  if (candidate.kind === "mcp") {
    if (mcpMeta?.note) pushUnique(mcpMeta.note);
    if (zhDescription && zhDescription !== mcpMeta?.note) pushUnique(zhDescription);
    if (mcpMeta?.instructions) {
      const positiveInst = splitPositiveCapabilitySentences(
        mcpMeta.instructions.slice(0, 320),
      ).join(" ");
      if (positiveInst) pushUnique(positiveInst);
    }
    if (mcpMeta && mcpMeta.tools.length > 0) {
      for (const tool of mcpMeta.tools.slice(0, 12)) {
        const desc = tool.description
          ? splitPositiveCapabilitySentences(tool.description.slice(0, 180)).join(" ")
          : "";
        if (desc) pushUnique(desc);
        else pushUnique(tool.name);
      }
    } else if (candidate.description && candidate.description !== zhDescription) {
      pushUnique(candidate.description);
    }
  } else {
    const shortDesc = distinctShortDescription(candidate);
    if (zhDescription) {
      const posZh = splitPositiveCapabilitySentences(zhDescription).join(" ");
      if (posZh) pushUnique(posZh);
    }
    if (zhShortDescription && zhShortDescription !== zhDescription) {
      pushUnique(zhShortDescription);
    }
    if (candidate.description && candidate.description !== zhDescription) {
      const posEn = splitPositiveCapabilitySentences(candidate.description).join(" ");
      if (posEn) pushUnique(posEn);
    }
    if (shortDesc && shortDesc !== zhShortDescription && shortDesc !== zhDescription) {
      pushUnique(shortDesc);
    }
  }

  let selected: readonly string[];
  if (options.singleLanguageForHan === true && zhLines.length > 0) {
    selected = zhLines;
  } else if (options.singleLanguageForHan === false && otherLines.length > 0) {
    selected = otherLines;
  } else {
    selected = [...zhLines, ...otherLines];
  }
  return selected.join("\n").slice(0, 900);
}

function buildLlmRerankSummary(
  candidate: ToolSearchCandidate,
  mcpMeta: McpServerMetadata | null,
  zhDescription: string | null,
  zhShortDescription: string | null,
): string {
  if (candidate.kind === "mcp") {
    const pieces: string[] = [];
    if (mcpMeta?.note) pieces.push(normalizeWhitespace(mcpMeta.note));
    if (zhDescription && zhDescription !== mcpMeta?.note) {
      pieces.push(normalizeWhitespace(zhDescription));
    }
    if (mcpMeta && mcpMeta.tools.length > 0) {
      pieces.push(
        mcpMeta.tools
          .slice(0, 8)
          .map((tool) => {
            const desc = normalizeWhitespace(tool.description).slice(0, 72);
            return desc ? `${tool.name}(${desc})` : tool.name;
          })
          .join("; "),
      );
    } else if (candidate.description && candidate.description !== zhDescription) {
      pieces.push(normalizeWhitespace(candidate.description));
    }
    return pieces.join(" | ").slice(0, MAX_LLM_RERANK_SUMMARY_CHARS);
  }
  const pieces = [
    zhDescription || candidate.description || "",
    zhShortDescription || distinctShortDescription(candidate) || "",
  ]
    .map((p) => normalizeWhitespace(p))
    .filter((p, idx, arr) => p.length > 0 && arr.indexOf(p) === idx);
  return pieces.join(" | ").slice(0, MAX_LLM_RERANK_SUMMARY_CHARS);
}

function containsHan(text: string): boolean {
  return /\p{Script=Han}/u.test(text);
}

function isBuiltInCandidate(candidate: ToolSearchCandidate): boolean {
  return candidate.kind === "skill" && Boolean(candidate.sourceLabel?.includes("内置"));
}

function defaultSnippetFor(
  candidate: ToolSearchCandidate,
  mcpMeta: McpServerMetadata | null,
): string {
  if (candidate.kind === "mcp") {
    if (mcpMeta?.note) return clipSnippet(mcpMeta.note);
    if (mcpMeta && mcpMeta.tools.length > 0) {
      const first = mcpMeta.tools[0]!;
      if (first.description) {
        return clipSnippet(`${first.name} · ${first.description}`);
      }
      return clipSnippet(
        mcpMeta.tools
          .slice(0, 4)
          .map((t) => t.name)
          .join("、"),
      );
    }
    return candidate.description ? clipSnippet(candidate.description) : "";
  }
  return candidate.description ? clipSnippet(candidate.description) : "";
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function fieldContainsToken(lowerField: string, token: string): boolean {
  if (!lowerField || !token) return false;
  if (SHORT_ASCII_RE.test(token)) {
    const re = new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(token)}(?:$|[^a-z0-9])`, "u");
    return re.test(lowerField);
  }
  return lowerField.includes(token);
}

function pickBestMatchedSnippet(
  candidate: ToolSearchCandidate,
  mcpMeta: McpServerMetadata | null,
  lowerQuery: string,
  tokens: readonly string[],
): string {
  if (candidate.kind === "mcp" && mcpMeta) {
    if (
      mcpMeta.note &&
      (mcpMeta.note.toLowerCase().includes(lowerQuery) ||
        tokens.some((t) => mcpMeta.note.toLowerCase().includes(t)))
    ) {
      return clipSnippet(mcpMeta.note);
    }
    let bestTool: { readonly score: number; readonly text: string } | null = null;
    for (const tool of mcpMeta.tools) {
      const haystack = `${tool.name} ${tool.description}`.toLowerCase();
      let score = 0;
      if (haystack.includes(lowerQuery)) score += 6;
      for (const token of tokens) {
        if (fieldContainsToken(tool.name.toLowerCase(), token)) score += 3;
        else if (fieldContainsToken(tool.description.toLowerCase(), token)) score += 2;
      }
      if (score > 0 && (!bestTool || score > bestTool.score)) {
        const text = tool.description ? `${tool.name} · ${tool.description}` : tool.name;
        bestTool = { score, text };
      }
    }
    if (bestTool) return clipSnippet(bestTool.text);
  }
  return defaultSnippetFor(candidate, mcpMeta);
}

function parseGeminiRerankResponse(
  rawText: string,
  allowedIds: ReadonlySet<string>,
): readonly RerankScoreEntry[] | null {
  let trimmed = rawText.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("```")) {
    trimmed = trimmed
      .replace(/^```(?:json)?\s*/iu, "")
      .replace(/\s*```$/u, "")
      .trim();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start < 0 || end <= start) return null;
    try {
      parsed = JSON.parse(trimmed.slice(start, end + 1));
    } catch {
      return null;
    }
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.items)) return null;

  const byId = new Map<string, number>();
  for (const item of parsed.items) {
    if (!isRecord(item)) continue;
    const id = typeof item.id === "string" ? item.id.trim() : "";
    const rawScore = typeof item.score === "number" ? item.score : Number(item.score);
    if (!id || !allowedIds.has(id) || !Number.isFinite(rawScore)) continue;
    const clamped = Math.max(0, Math.min(100, Math.round(rawScore)));
    const prev = byId.get(id);
    if (prev === undefined || clamped > prev) {
      byId.set(id, clamped);
    }
  }
  return [...byId.entries()]
    .map(([id, score]) => ({ id, score }))
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
}

export function scoreToolsLexical(
  candidates: readonly ToolSearchCandidate[],
  query: string,
  mcpMetaMap?: ReadonlyMap<string, McpServerMetadata>,
  zhDescriptionById?: ReadonlyMap<string, string>,
): readonly LexicalScoredCandidate[] {
  const trimmed = query.trim();
  if (!trimmed) return [];
  const lowerQuery = trimmed.toLowerCase();
  const normalizedQuery = normalizeIdentifier(trimmed);
  const isSingleIdentifierQuery = PURE_ASCII_IDENTIFIER_RE.test(trimmed);
  const extracted = extractQueryTokens(trimmed);
  const { primary: primaryTokens, secondary: secondaryTokens, all: tokens } = extracted;

  const docTokenSets = candidates.map((candidate) => {
    const meta = candidate.kind === "mcp" ? (mcpMetaMap?.get(candidate.name) ?? null) : null;
    const zhDesc = zhDescriptionById?.get(candidate.id) ?? "";
    const text = [
      candidate.name,
      candidate.displayName ?? "",
      candidate.description ?? "",
      candidate.shortDescription ?? "",
      zhDesc,
      candidate.sourceLabel ?? "",
      meta?.note ?? "",
      meta?.instructions ?? "",
      ...(meta?.tools.map((t) => `${t.name} ${t.description}`) ?? []),
    ]
      .join(" ")
      .toLowerCase();
    return { text, meta, zhDesc };
  });

  const docCount = Math.max(1, candidates.length);
  const idfByToken = new Map<string, number>();
  for (const token of tokens) {
    let df = 0;
    for (const entry of docTokenSets) {
      if (entry.text.includes(token)) df += 1;
    }
    idfByToken.set(token, Math.log((docCount + 1) / (df + 0.5)) + 1);
  }

  const scored: LexicalScoredCandidate[] = [];
  for (let i = 0; i < candidates.length; i += 1) {
    const candidate = candidates[i]!;
    const { meta, zhDesc } = docTokenSets[i]!;
    const lowerName = candidate.name.toLowerCase();
    const lowerDisplay = (candidate.displayName ?? "").toLowerCase();
    const lowerDesc = `${candidate.description ?? ""} ${candidate.shortDescription ?? ""} ${zhDesc}`
      .trim()
      .toLowerCase();
    const lowerSource = (candidate.sourceLabel ?? "").toLowerCase();
    const lowerNote = (meta?.note ?? "").toLowerCase();
    const mcpToolNames = meta?.tools.map((t) => t.name) ?? [];
    const lowerToolNames = mcpToolNames.join(" ").toLowerCase();
    const lowerToolDescs = [
      meta?.instructions ?? "",
      ...(meta?.tools.map((t) => t.description) ?? []),
    ]
      .join(" ")
      .toLowerCase();

    // Direct-name matching applies ONLY to whole-query matches (allowing case/space/hyphen/underscore
    // normalization) or single-identifier prefix/substring completion — NEVER to a casual word inside
    // a natural-language sentence (e.g. "grill" in "please grill the zucchini").
    const exact =
      lowerName === lowerQuery ||
      (lowerDisplay.length > 0 && lowerDisplay === lowerQuery) ||
      isNormalizedAlias(candidate.name, trimmed) ||
      (candidate.displayName ? isNormalizedAlias(candidate.displayName, trimmed) : false) ||
      mcpToolNames.some((toolName) => isNormalizedAlias(toolName, trimmed));

    const namePrefixCompletion =
      isSingleIdentifierQuery &&
      lowerQuery.length >= 2 &&
      (lowerName.startsWith(lowerQuery) ||
        (lowerDisplay.length > 0 && lowerDisplay.startsWith(lowerQuery)) ||
        (normalizedQuery.length >= 2 &&
          normalizeIdentifier(candidate.name).startsWith(normalizedQuery)) ||
        mcpToolNames.some((toolName) => toolName.toLowerCase().startsWith(lowerQuery)));

    const nameSubstringCompletion =
      isSingleIdentifierQuery &&
      lowerQuery.length >= 4 &&
      (lowerName.includes(lowerQuery) ||
        (lowerDisplay.length > 0 && lowerDisplay.includes(lowerQuery)) ||
        mcpToolNames.some((toolName) => toolName.toLowerCase().includes(lowerQuery)));

    const directNameMatch = exact || namePrefixCompletion || nameSubstringCompletion;

    let score = 0;
    let strongSignal = false;

    if (exact) {
      score += 1000;
      strongSignal = true;
    } else if (
      namePrefixCompletion ||
      lowerName.startsWith(lowerQuery) ||
      (lowerDisplay && lowerDisplay.startsWith(lowerQuery))
    ) {
      score += 400;
      strongSignal = true;
    } else if (
      nameSubstringCompletion ||
      lowerName.includes(lowerQuery) ||
      (lowerDisplay && lowerDisplay.includes(lowerQuery))
    ) {
      score += 240;
      strongSignal = true;
    }

    if (lowerToolNames.includes(lowerQuery)) {
      score += 180;
      strongSignal = true;
    }
    if (lowerNote.includes(lowerQuery)) {
      score += 160;
      strongSignal = true;
    }
    if (lowerDesc.includes(lowerQuery)) {
      score += 120;
      strongSignal = true;
    }
    if (lowerToolDescs.includes(lowerQuery)) {
      score += 100;
      strongSignal = true;
    }
    if (lowerSource.includes(lowerQuery)) {
      score += 90;
    }

    let matchedPrimaryCount = 0;
    let matchedIdentityCount = 0;
    for (const token of primaryTokens) {
      const idf = idfByToken.get(token) ?? 1;
      let tokenHit = false;
      if (
        fieldContainsToken(lowerName, token) ||
        (lowerDisplay && fieldContainsToken(lowerDisplay, token))
      ) {
        score += 36 * idf;
        tokenHit = true;
        matchedIdentityCount += 1;
      }
      if (fieldContainsToken(lowerToolNames, token)) {
        score += 28 * idf;
        tokenHit = true;
        matchedIdentityCount += 1;
      }
      if (fieldContainsToken(lowerNote, token)) {
        score += 26 * idf;
        tokenHit = true;
        matchedIdentityCount += 1;
      }
      if (fieldContainsToken(lowerDesc, token)) {
        score += 18 * idf;
        tokenHit = true;
      }
      if (fieldContainsToken(lowerToolDescs, token)) {
        score += 16 * idf;
        tokenHit = true;
      }
      if (fieldContainsToken(lowerSource, token)) {
        score += 14 * idf;
        tokenHit = true;
      }
      if (tokenHit) matchedPrimaryCount += 1;
    }

    for (const token of secondaryTokens) {
      const idf = idfByToken.get(token) ?? 1;
      if (
        fieldContainsToken(lowerName, token) ||
        (lowerDisplay && fieldContainsToken(lowerDisplay, token))
      ) {
        score += 18 * idf;
        matchedIdentityCount += 1;
      } else if (
        fieldContainsToken(lowerNote, token) ||
        fieldContainsToken(lowerToolNames, token)
      ) {
        score += 12 * idf;
      } else if (
        fieldContainsToken(lowerDesc, token) ||
        fieldContainsToken(lowerToolDescs, token)
      ) {
        score += 6 * idf;
      }
    }

    if (primaryTokens.length > 1 && matchedPrimaryCount === primaryTokens.length) {
      score += 55;
    }

    if (score <= 0) continue;

    // For multi-word queries, a lone incidental word hitting a tool name (e.g. "grill" in
    // "please grill the zucchini") is only a Stage-1 recall candidate, NOT a strongMatch.
    const strongMatch =
      directNameMatch ||
      strongSignal ||
      (primaryTokens.length <= 1
        ? matchedPrimaryCount >= 1 || matchedIdentityCount > 0
        : matchedPrimaryCount >= 2);

    scored.push({
      candidate,
      exact,
      directNameMatch,
      strongMatch,
      score,
      snippet: pickBestMatchedSnippet(candidate, meta, lowerQuery, tokens),
    });
  }

  scored.sort(
    (a, b) =>
      Number(b.exact) - Number(a.exact) ||
      Number(b.directNameMatch) - Number(a.directNameMatch) ||
      Number(b.strongMatch) - Number(a.strongMatch) ||
      b.score - a.score ||
      a.candidate.name.localeCompare(b.candidate.name),
  );

  // When strong lexical hits exist (direct name, full phrase, or multi-term match), drop weak
  // single-term partial tails. When none exist, keep partial hits for recall & pure-lexical fallback.
  if (scored.some((hit) => hit.strongMatch)) {
    return scored.filter((hit) => hit.strongMatch);
  }
  return scored;
}

function dotProduct(a: readonly number[], b: readonly number[]): number {
  const len = Math.min(a.length, b.length);
  let sum = 0;
  for (let i = 0; i < len; i += 1) {
    sum += a[i]! * b[i]!;
  }
  return sum;
}

function capSemanticDisplayBuckets<T extends { readonly item: ToolSearchResultItem }>(
  entries: readonly T[],
  enrichedById: ReadonlyMap<string, EnrichedCandidate>,
): ToolSearchResultItem[] {
  const result: ToolSearchResultItem[] = [];
  let userSemanticCount = 0;
  let builtInSemanticCount = 0;
  for (const entry of entries) {
    if (entry.item.matchKind === "semantic") {
      const candidate = enrichedById.get(entry.item.id)?.candidate;
      if (candidate && isBuiltInCandidate(candidate)) {
        if (builtInSemanticCount >= MAX_STAGE1_BUILTIN_SEMANTIC_HITS) continue;
        builtInSemanticCount += 1;
      } else {
        if (userSemanticCount >= MAX_STAGE1_USER_SEMANTIC_HITS) continue;
        userSemanticCount += 1;
      }
    }
    result.push(entry.item);
  }
  return result;
}

export class ToolSearchService {
  readonly #cachePath: string;
  readonly #mcpSchemas: McpSchemaService;
  readonly #siliconflow: ToolSiliconFlowClient | undefined;
  readonly #modelService: ToolEmbedClient | undefined;
  readonly #getCachedTranslation: ((rawText: string) => string | null) | undefined;
  readonly #logger: Logger | undefined;
  readonly #overrideEmbeddingModel: string | undefined;
  readonly #overrideEmbeddingDims: number | undefined;
  readonly #overrideMinVectorSimilarity: number | undefined;
  readonly #enableRerank: boolean;
  readonly #rerankTimeoutMs: number;
  readonly #now: () => number;

  #vectorCache: Record<string, CachedVectorEntry> = {};
  #loadedCacheKey: string | null = null;
  readonly #inFlightDocEmbeds = new Map<string, Promise<readonly number[] | null>>();
  readonly #queryVectorCache = new Map<string, QueryVectorCacheEntry>();
  readonly #rerankCache = new Map<string, RerankCacheEntry>();
  #geminiRerankBackoffUntil = 0;

  constructor(options: ToolSearchServiceOptions) {
    this.#cachePath = path.join(options.workbenchDataDir, VECTOR_CACHE_FILENAME);
    this.#mcpSchemas = options.mcpSchemas;
    this.#siliconflow = options.siliconflow;
    this.#modelService = options.modelService;
    this.#getCachedTranslation = options.getCachedTranslation;
    this.#logger = options.logger;
    this.#overrideEmbeddingModel = options.embeddingModel;
    this.#overrideEmbeddingDims = options.embeddingDims;
    this.#overrideMinVectorSimilarity = options.minVectorSimilarity;
    this.#enableRerank = options.enableRerank ?? true;
    this.#rerankTimeoutMs = options.rerankTimeoutMs ?? DEFAULT_RERANK_TIMEOUT_MS;
    this.#now = options.now ?? Date.now;
  }

  #resolveEmbedProfiles(): readonly ActiveEmbedProfile[] {
    const profiles: ActiveEmbedProfile[] = [];
    if (this.#siliconflow?.isConfigured()) {
      const spec = this.#siliconflow.getEmbeddingSpec();
      profiles.push({
        provider: "siliconflow",
        model: this.#overrideEmbeddingModel ?? spec.model,
        dims: this.#overrideEmbeddingDims ?? spec.dims,
        minVectorSimilarity: this.#overrideMinVectorSimilarity ?? DEFAULT_BGE_MIN_VECTOR_SIMILARITY,
        relativeTrigger: BGE_STAGE1_RELATIVE_TRIGGER,
        poolMinSim: BGE_RERANK_POOL_MIN_SIM,
      });
    }
    if (this.#modelService) {
      profiles.push({
        provider: "gemini",
        model: this.#overrideEmbeddingModel ?? GEMINI_EMBEDDING_DEFAULT_MODEL,
        dims: this.#overrideEmbeddingDims ?? GEMINI_EMBEDDING_DEFAULT_DIMS,
        minVectorSimilarity: this.#overrideMinVectorSimilarity ?? DEFAULT_MIN_VECTOR_SIMILARITY,
        relativeTrigger: GEMINI_STAGE1_RELATIVE_TRIGGER,
        poolMinSim: GEMINI_RERANK_POOL_MIN_SIM,
      });
    }
    return profiles;
  }

  #ensureLoaded(profile: ActiveEmbedProfile): void {
    const cacheKey = `${profile.model}\0${String(profile.dims)}`;
    if (this.#loadedCacheKey === cacheKey) return;
    this.#loadedCacheKey = cacheKey;
    this.#vectorCache = {};
    if (!existsSync(this.#cachePath)) return;
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.#cachePath, "utf8"));
      if (
        !isRecord(parsed) ||
        parsed.version !== 1 ||
        parsed.model !== profile.model ||
        parsed.dims !== profile.dims ||
        !isRecord(parsed.entries)
      ) {
        return;
      }
      const next: Record<string, CachedVectorEntry> = {};
      for (const [hash, entry] of Object.entries(parsed.entries)) {
        if (!isRecord(entry) || !Array.isArray(entry.values)) continue;
        if (entry.values.length !== profile.dims) continue;
        if (!entry.values.every((v) => typeof v === "number" && Number.isFinite(v))) continue;
        next[hash] = {
          values: entry.values as number[],
          updatedAt: typeof entry.updatedAt === "number" ? entry.updatedAt : this.#now(),
        };
      }
      this.#vectorCache = next;
    } catch {
      this.#vectorCache = {};
    }
  }

  #persistVectorCache(profile: ActiveEmbedProfile): void {
    const entries = Object.entries(this.#vectorCache);
    if (entries.length > MAX_CACHED_VECTORS) {
      entries.sort((a, b) => b[1].updatedAt - a[1].updatedAt);
      this.#vectorCache = Object.fromEntries(entries.slice(0, MAX_CACHED_VECTORS));
    }
    const payload: VectorCacheFileData = {
      version: 1,
      model: profile.model,
      dims: profile.dims,
      entries: this.#vectorCache,
    };
    try {
      writePrivateJsonAtomic(this.#cachePath, payload);
    } catch {
      // Non-fatal: in-memory cache still serves current session.
    }
  }

  #hashText(text: string, profile: ActiveEmbedProfile): string {
    return createHash("sha256")
      .update(
        `${EXTRACTOR_VERSION}\0${profile.provider}\0${profile.model}\0${String(profile.dims)}\0RETRIEVAL_DOCUMENT\0${text}`,
      )
      .digest("hex")
      .slice(0, 32);
  }

  async #embedQuery(
    query: string,
    profile: ActiveEmbedProfile,
    signal?: AbortSignal,
  ): Promise<readonly number[] | null> {
    const key = `${profile.provider}\0${profile.model}\0${String(profile.dims)}\0${query.toLowerCase()}`;
    const now = this.#now();
    const cached = this.#queryVectorCache.get(key);
    if (cached && now - cached.cachedAt <= QUERY_VECTOR_CACHE_TTL_MS) {
      return cached.values;
    }

    let vector: readonly number[];
    if (profile.provider === "siliconflow") {
      if (!this.#siliconflow) return null;
      vector = await this.#siliconflow.embedContent({
        model: profile.model,
        text: query,
        timeoutMs: 6_000,
        ...(signal ? { signal } : {}),
      });
    } else {
      if (!this.#modelService) return null;
      vector = await this.#modelService.embedContent({
        model: profile.model,
        text: query,
        taskType: "RETRIEVAL_QUERY",
        outputDimensionality: profile.dims,
        timeoutMs: 6_000,
        ...(signal ? { signal } : {}),
      });
    }

    this.#queryVectorCache.delete(key);
    this.#queryVectorCache.set(key, { values: vector, cachedAt: this.#now() });
    if (this.#queryVectorCache.size > MAX_QUERY_VECTOR_CACHE) {
      const oldestKey = this.#queryVectorCache.keys().next().value;
      if (oldestKey !== undefined) this.#queryVectorCache.delete(oldestKey);
    }
    return vector;
  }

  async #ensureTextVectors(
    texts: readonly string[],
    profile: ActiveEmbedProfile,
    signal?: AbortSignal,
  ): Promise<Map<string, readonly number[]>> {
    this.#ensureLoaded(profile);
    const vectors = new Map<string, readonly number[]>();
    const toFetch: Array<{ readonly text: string; readonly hash: string }> = [];
    const pendingWaits: Array<{
      readonly hash: string;
      readonly promise: Promise<readonly number[] | null>;
    }> = [];
    const seen = new Set<string>();

    for (const text of texts) {
      if (!text) continue;
      const hash = this.#hashText(text, profile);
      if (seen.has(hash)) continue;
      seen.add(hash);

      const cached = this.#vectorCache[hash];
      if (cached) {
        vectors.set(hash, cached.values);
        continue;
      }
      const inFlight = this.#inFlightDocEmbeds.get(hash);
      if (inFlight) {
        pendingWaits.push({ hash, promise: inFlight });
        continue;
      }
      toFetch.push({ text, hash });
    }

    let cacheMutated = false;

    if (toFetch.length > 0) {
      const batches: Array<Array<{ readonly text: string; readonly hash: string }>> = [];
      for (let start = 0; start < toFetch.length; start += EMBED_BATCH_SIZE) {
        batches.push(toFetch.slice(start, start + EMBED_BATCH_SIZE));
      }

      const runBatch = async (
        batch: readonly { readonly text: string; readonly hash: string }[],
      ): Promise<void> => {
        const batchPromise =
          profile.provider === "siliconflow"
            ? this.#siliconflow!.batchEmbedContents({
                model: profile.model,
                items: batch.map((item) => ({ text: item.text })),
                timeoutMs: 12_000,
                ...(signal ? { signal } : {}),
              })
            : this.#modelService!.batchEmbedContents({
                model: profile.model,
                items: batch.map((item) => ({
                  text: item.text,
                  taskType: "RETRIEVAL_DOCUMENT" as const,
                  outputDimensionality: profile.dims,
                })),
                timeoutMs: 12_000,
                ...(signal ? { signal } : {}),
              });

        for (let idx = 0; idx < batch.length; idx += 1) {
          const item = batch[idx]!;
          const itemPromise = batchPromise
            .then((results) => results[idx] ?? null)
            .catch(() => null);
          this.#inFlightDocEmbeds.set(item.hash, itemPromise);
        }

        try {
          const results = await batchPromise;
          const now = this.#now();
          for (let idx = 0; idx < batch.length; idx += 1) {
            const item = batch[idx]!;
            const vec = results[idx];
            if (vec && vec.length === profile.dims) {
              this.#vectorCache[item.hash] = { values: vec, updatedAt: now };
              vectors.set(item.hash, vec);
              cacheMutated = true;
            }
          }
        } finally {
          for (const item of batch) {
            this.#inFlightDocEmbeds.delete(item.hash);
          }
        }
      };

      for (let i = 0; i < batches.length; i += EMBED_MAX_CONCURRENCY) {
        await Promise.all(batches.slice(i, i + EMBED_MAX_CONCURRENCY).map((b) => runBatch(b)));
      }
    }

    if (pendingWaits.length > 0) {
      const waited = await Promise.all(pendingWaits.map((p) => p.promise));
      for (let i = 0; i < pendingWaits.length; i += 1) {
        const vec = waited[i];
        if (vec) vectors.set(pendingWaits[i]!.hash, vec);
      }
    }

    if (cacheMutated) {
      this.#persistVectorCache(profile);
    }

    return vectors;
  }

  async #rerankWithSiliconFlow(
    query: string,
    pool: readonly {
      readonly entry: EnrichedCandidate;
      readonly capabilityDoc: string;
      readonly docHash: string;
    }[],
    signal?: AbortSignal,
  ): Promise<readonly RerankScoreEntry[] | null> {
    if (!this.#enableRerank || !this.#siliconflow?.isConfigured() || pool.length === 0) {
      return null;
    }
    const rerankModel = this.#siliconflow.getRerankModel();
    const poolSignature = pool
      .map((item) => `${item.entry.candidate.id}:${item.docHash}`)
      .sort()
      .join("|");
    const cacheKey = `sf\0${rerankModel}\0${query.toLowerCase()}\0${poolSignature}`;
    const now = this.#now();
    const cached = this.#rerankCache.get(cacheKey);
    if (cached && now - cached.cachedAt <= RERANK_CACHE_TTL_MS) {
      return cached.scores;
    }

    try {
      const hits = await this.#siliconflow.rerank({
        query,
        documents: pool.map((item) => item.capabilityDoc),
        model: rerankModel,
        timeoutMs: this.#rerankTimeoutMs,
        ...(signal ? { signal } : {}),
      });
      const scores: RerankScoreEntry[] = [];
      for (const hit of hits) {
        const item = pool[hit.index];
        if (!item) continue;
        scores.push({ id: item.entry.candidate.id, score: hit.score });
      }
      scores.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));

      this.#rerankCache.delete(cacheKey);
      this.#rerankCache.set(cacheKey, { scores, cachedAt: this.#now() });
      if (this.#rerankCache.size > MAX_RERANK_CACHE) {
        const oldestKey = this.#rerankCache.keys().next().value;
        if (oldestKey !== undefined) this.#rerankCache.delete(oldestKey);
      }
      return scores;
    } catch (error) {
      if (signal?.aborted) throw error;
      await this.#logger?.warn("tool_search_rerank_fallback", {
        provider: "siliconflow",
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  async #rerankWithGemini(
    query: string,
    pool: readonly EnrichedCandidate[],
    hashById: ReadonlyMap<string, string>,
    signal?: AbortSignal,
  ): Promise<readonly RerankScoreEntry[] | null> {
    const generateContent = this.#modelService?.generateContent?.bind(this.#modelService);
    if (!this.#enableRerank || !generateContent || pool.length === 0) {
      return null;
    }

    const poolSignature = pool
      .map((entry) => `${entry.candidate.id}:${hashById.get(entry.candidate.id) ?? ""}`)
      .sort()
      .join("|");
    const cacheKey = `gemini\0${query.toLowerCase()}\0${poolSignature}`;
    const now = this.#now();
    const cached = this.#rerankCache.get(cacheKey);
    if (cached && now - cached.cachedAt <= RERANK_CACHE_TTL_MS) {
      return cached.scores;
    }
    if (now < this.#geminiRerankBackoffUntil) {
      return null;
    }

    const prompt = JSON.stringify({
      query,
      candidates: pool.map((entry) => ({
        id: entry.candidate.id,
        name: entry.candidate.name,
        kind: entry.candidate.kind,
        desc: entry.llmRerankSummary,
      })),
    });
    const responseSchema = {
      type: "OBJECT",
      properties: {
        items: {
          type: "ARRAY",
          items: {
            type: "OBJECT",
            properties: {
              id: { type: "STRING" },
              score: { type: "INTEGER" },
            },
            required: ["id", "score"],
          },
        },
      },
      required: ["items"],
    } as const;

    let rawResponse: unknown;
    try {
      rawResponse = await generateContent({
        systemInstruction: TOOL_RERANK_SYSTEM_PROMPT,
        prompt,
        responseSchema,
        temperature: 0,
        thinkingLevel: "minimal",
        maxOutputTokens: 256,
        timeoutMs: this.#rerankTimeoutMs,
        ...(signal ? { signal } : {}),
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      const code =
        isRecord(error) && typeof error.code === "string"
          ? error.code
          : error instanceof Error && /rate.?limit|quota/iu.test(error.message)
            ? "rate_limited"
            : "";
      if (code === "rate_limited" || code === "quota_exhausted") {
        this.#geminiRerankBackoffUntil = this.#now() + RERANK_BACKOFF_MS;
      }
      await this.#logger?.warn("tool_search_rerank_fallback", {
        provider: "gemini",
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }

    const text = extractGeminiText(rawResponse) ?? "";
    const allowedIds = new Set(pool.map((entry) => entry.candidate.id));
    const scores = parseGeminiRerankResponse(text, allowedIds);
    if (scores === null) return null;

    this.#rerankCache.delete(cacheKey);
    this.#rerankCache.set(cacheKey, { scores, cachedAt: this.#now() });
    if (this.#rerankCache.size > MAX_RERANK_CACHE) {
      const oldestKey = this.#rerankCache.keys().next().value;
      if (oldestKey !== undefined) this.#rerankCache.delete(oldestKey);
    }
    return scores;
  }

  #buildStage1FallbackItems(input: {
    readonly profile: ActiveEmbedProfile;
    readonly enrichedById: ReadonlyMap<string, EnrichedCandidate>;
    readonly lexicalById: ReadonlyMap<
      string,
      { readonly rank: number; readonly item: LexicalScoredCandidate }
    >;
    readonly allVectorScored: readonly {
      readonly enriched: EnrichedCandidate;
      readonly wholeSimilarity: number;
    }[];
    readonly wholeSimById: ReadonlyMap<string, number>;
    readonly rerankScoreById?: ReadonlyMap<string, number>;
    readonly rerankRankById?: ReadonlyMap<string, number>;
    readonly rerankerEvaluated?: boolean;
  }): readonly ToolSearchResultItem[] {
    const vectorHits = input.allVectorScored.filter((hit) => {
      if (hit.wholeSimilarity < input.profile.minVectorSimilarity) return false;
      if (input.rerankerEvaluated) {
        const rr = input.rerankScoreById?.get(hit.enriched.candidate.id) ?? 0;
        if (rr < BGE_SEMANTIC_RERANK_SUPPORT_FLOOR) return false;
      }
      return true;
    });

    const topVectorSim = vectorHits[0]?.wholeSimilarity ?? 0;
    const effectiveSemanticFloor =
      topVectorSim >= input.profile.relativeTrigger
        ? Math.max(input.profile.minVectorSimilarity, topVectorSim - SEMANTIC_RELATIVE_DROP)
        : input.profile.minVectorSimilarity;
    const prunedVectorHits = vectorHits.filter(
      (hit) => hit.wholeSimilarity >= effectiveSemanticFloor,
    );
    const vectorRankById = new Map<
      string,
      { readonly rank: number; readonly similarity: number }
    >();
    prunedVectorHits.forEach((hit, index) => {
      vectorRankById.set(hit.enriched.candidate.id, {
        rank: index + 1,
        similarity: hit.wholeSimilarity,
      });
    });

    // When the cross-encoder has evaluated the pool, only direct-name matches (whole-query exact/alias
    // or single-identifier prefix completion) bypass neural admission; casual words in natural-language
    // sentences cannot override capability reranking.
    const survivingIds = new Set<string>(vectorRankById.keys());
    for (const [id, entry] of input.lexicalById) {
      if (input.rerankerEvaluated) {
        if (entry.item.directNameMatch) {
          survivingIds.add(id);
        }
      } else if (entry.item.strongMatch) {
        survivingIds.add(id);
      }
    }

    const fused: Array<{
      readonly item: ToolSearchResultItem;
      readonly exact: boolean;
      readonly directName: boolean;
      readonly rrfScore: number;
      readonly rawSimilarity: number;
      readonly lexicalScore: number;
    }> = [];

    for (const id of survivingIds) {
      const entry = input.enrichedById.get(id);
      if (!entry) continue;
      const lex = input.lexicalById.get(id);
      const vec = vectorRankById.get(id);
      const rerankRank = input.rerankRankById?.get(id);
      const exact = lex?.item.exact === true;
      const directName = lex?.item.directNameMatch === true;
      const strongLexical = lex?.item.strongMatch === true;

      let matchKind: ToolSearchMatchKind;
      if (exact) {
        matchKind = "exact";
      } else if ((directName || strongLexical) && vec) {
        matchKind = "hybrid";
      } else if (vec) {
        matchKind = "semantic";
      } else {
        matchKind = "lexical";
      }

      const rawSimilarity = input.wholeSimById.get(id) ?? 0;
      const hasSemanticDeficit = topVectorSim > 0 && topVectorSim - rawSimilarity >= 0.04;
      const lexWeight =
        lex === undefined
          ? 0
          : exact
            ? 2.0
            : directName
              ? 1.5
              : strongLexical && !hasSemanticDeficit
                ? 1.0
                : strongLexical
                  ? 0.45
                  : 0.2;
      const vecWeight = vec
        ? vec.similarity >= topVectorSim - 0.015
          ? 1.6
          : vec.similarity >= input.profile.relativeTrigger
            ? 1.35
            : 1.05
        : 0;
      const rerankTieBreak = rerankRank !== undefined ? 0.5 / (RRF_K + rerankRank) : 0;
      const rrfScore =
        (lex ? lexWeight / (RRF_K + lex.rank) : 0) +
        (vec ? vecWeight / (RRF_K + vec.rank) : 0) +
        rerankTieBreak;
      const snippet = lex?.item.snippet || defaultSnippetFor(entry.candidate, entry.mcpMeta);

      fused.push({
        exact,
        directName,
        rrfScore,
        rawSimilarity,
        lexicalScore: lex?.item.score ?? 0,
        item: {
          id: entry.candidate.id,
          kind: entry.candidate.kind,
          name: entry.candidate.name,
          matchKind,
          similarity: vec ? Math.round(vec.similarity * 100) / 100 : null,
          snippet,
        },
      });
    }

    fused.sort(
      (a, b) =>
        Number(b.exact) - Number(a.exact) ||
        Number(b.directName) - Number(a.directName) ||
        b.rrfScore - a.rrfScore ||
        b.rawSimilarity - a.rawSimilarity ||
        b.lexicalScore - a.lexicalScore ||
        a.item.name.localeCompare(b.item.name),
    );

    return capSemanticDisplayBuckets(fused, input.enrichedById);
  }

  async search(input: {
    readonly query: string;
    readonly projectId?: string | null;
    readonly kindFilter?: "all" | ToolKind;
    readonly candidates: readonly ToolSearchCandidate[];
    readonly signal?: AbortSignal;
  }): Promise<ToolSearchResponse> {
    const query = input.query.trim();
    const kindFilter = input.kindFilter ?? "all";
    const filteredCandidates =
      kindFilter === "all"
        ? input.candidates
        : input.candidates.filter((c) => c.kind === kindFilter);

    const metadata = this.#mcpSchemas.getMetadata({
      projectId: input.projectId,
      autoProbe: true,
    });
    const mcpMetaMap = new Map<string, McpServerMetadata>(Object.entries(metadata.servers));

    if (!query || filteredCandidates.length === 0) {
      return {
        query,
        mode: "lexical",
        degraded: false,
        items: [],
        probingMcpNames: metadata.probingMcpNames,
      };
    }

    const zhDescriptionById = new Map<string, string>();
    const enriched: EnrichedCandidate[] = filteredCandidates.map((candidate) => {
      const mcpMeta = candidate.kind === "mcp" ? (mcpMetaMap.get(candidate.name) ?? null) : null;
      const translationSource =
        candidate.kind === "mcp"
          ? (mcpSummaryTranslationKey(mcpMeta) ?? candidate.description ?? null)
          : (candidate.description ?? null);
      const zhDescription =
        translationSource && this.#getCachedTranslation
          ? this.#getCachedTranslation(translationSource)
          : null;
      const shortDesc = candidate.kind === "skill" ? distinctShortDescription(candidate) : null;
      const zhShortDescription =
        shortDesc && this.#getCachedTranslation ? this.#getCachedTranslation(shortDesc) : null;
      const combinedZh = [zhDescription, zhShortDescription]
        .filter((s, idx, arr): s is string => Boolean(s) && arr.indexOf(s) === idx)
        .join(" ");
      if (combinedZh) {
        zhDescriptionById.set(candidate.id, combinedZh);
      }
      const docText = buildSafeDocumentText(candidate, mcpMeta, zhDescription, zhShortDescription);
      const capabilitySummary =
        buildCapabilitySummaryText(candidate, mcpMeta, zhDescription, zhShortDescription, {
          singleLanguageForHan: containsHan(query),
        }) ||
        candidate.displayName ||
        candidate.name;
      const llmRerankSummary = buildLlmRerankSummary(
        candidate,
        mcpMeta,
        zhDescription,
        zhShortDescription,
      );
      return {
        candidate,
        mcpMeta,
        zhDescription,
        docText,
        capabilitySummary,
        llmRerankSummary,
      };
    });

    const lexicalResults = scoreToolsLexical(
      filteredCandidates,
      query,
      mcpMetaMap,
      zhDescriptionById,
    );
    const lexicalById = new Map<
      string,
      { readonly rank: number; readonly item: LexicalScoredCandidate }
    >();
    lexicalResults.forEach((item, index) => {
      lexicalById.set(item.candidate.id, { rank: index + 1, item });
    });

    const embedProfiles = this.#resolveEmbedProfiles();
    if (embedProfiles.length === 0) {
      return {
        query,
        mode: "lexical",
        degraded: true,
        items: lexicalResults.map((hit) => ({
          id: hit.candidate.id,
          kind: hit.candidate.kind,
          name: hit.candidate.name,
          matchKind: hit.exact ? "exact" : "lexical",
          similarity: null,
          snippet: hit.snippet,
        })),
        probingMcpNames: metadata.probingMcpNames,
      };
    }

    let activeProfile: ActiveEmbedProfile | null = null;
    let queryVector: readonly number[] | null = null;
    let vectorMap: Map<string, readonly number[]> | null = null;

    for (const profile of embedProfiles) {
      const textsToEmbed: string[] = enriched.map((entry) => entry.docText);
      try {
        const [qVec, vecs] = await Promise.all([
          this.#embedQuery(query, profile, input.signal),
          this.#ensureTextVectors(textsToEmbed, profile, input.signal),
        ]);
        if (qVec) {
          activeProfile = profile;
          queryVector = qVec;
          vectorMap = vecs;
          break;
        }
      } catch (error) {
        if (input.signal?.aborted) throw error;
        await this.#logger?.warn("tool_search_vector_degraded", {
          provider: profile.provider,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    if (!activeProfile || !queryVector || !vectorMap) {
      return {
        query,
        mode: "lexical",
        degraded: true,
        items: lexicalResults.map((hit) => ({
          id: hit.candidate.id,
          kind: hit.candidate.kind,
          name: hit.candidate.name,
          matchKind: hit.exact ? "exact" : "lexical",
          similarity: null,
          snippet: hit.snippet,
        })),
        probingMcpNames: metadata.probingMcpNames,
      };
    }

    const enrichedById = new Map<string, EnrichedCandidate>(
      enriched.map((item) => [item.candidate.id, item]),
    );
    const hashById = new Map<string, string>();
    const allVectorScored: Array<{
      readonly enriched: EnrichedCandidate;
      readonly wholeSimilarity: number;
    }> = [];
    const wholeSimById = new Map<string, number>();

    for (const item of enriched) {
      const docHash = this.#hashText(item.docText, activeProfile);
      hashById.set(item.candidate.id, docHash);
      const wholeVec = vectorMap.get(docHash);
      if (!wholeVec) continue;
      const wholeSim = dotProduct(queryVector, wholeVec);
      wholeSimById.set(item.candidate.id, wholeSim);

      allVectorScored.push({
        enriched: item,
        wholeSimilarity: wholeSim,
      });
    }

    allVectorScored.sort(
      (a, b) =>
        b.wholeSimilarity - a.wholeSimilarity ||
        a.enriched.candidate.name.localeCompare(b.enriched.candidate.name),
    );

    const directNameHits = lexicalResults.filter((hit) => hit.directNameMatch);
    const hasExactMatch = directNameHits.some((hit) => hit.exact);
    const isSingleIdentifierCompletion =
      PURE_ASCII_IDENTIFIER_RE.test(query) && directNameHits.length > 0;
    const extractedTokens = extractQueryTokens(query);

    const canUseSiliconFlowRerank =
      activeProfile.provider === "siliconflow" && Boolean(this.#siliconflow?.isConfigured());
    const canUseGeminiRerank = Boolean(this.#modelService?.generateContent);

    // Direct tool-name lookups (exact/normalized alias or single-identifier prefix completion)
    // bypass natural-language capability reranking and return immediately.
    if (
      !this.#enableRerank ||
      (!canUseSiliconFlowRerank && !canUseGeminiRerank) ||
      hasExactMatch ||
      isSingleIdentifierCompletion ||
      extractedTokens.primary.length === 0
    ) {
      const items = this.#buildStage1FallbackItems({
        profile: activeProfile,
        enrichedById,
        lexicalById,
        allVectorScored,
        wholeSimById,
      });
      return {
        query,
        mode: "hybrid",
        degraded: false,
        items,
        probingMcpNames: metadata.probingMcpNames,
      };
    }

    // Build broad Stage-2 recall pool from both vector and lexical hits without prematurely
    // dropping natural-language queries before reranking.
    const maxPool = canUseSiliconFlowRerank ? SILICONFLOW_RERANK_MAX_POOL : GEMINI_RERANK_MAX_POOL;
    const maxVector = canUseSiliconFlowRerank
      ? SILICONFLOW_RERANK_MAX_VECTOR
      : GEMINI_RERANK_MAX_VECTOR;
    const maxLexical = canUseSiliconFlowRerank
      ? SILICONFLOW_RERANK_MAX_LEXICAL
      : GEMINI_RERANK_MAX_LEXICAL;

    const poolIds = new Set<string>();
    const rerankPool: Array<{
      readonly entry: EnrichedCandidate;
      readonly capabilityDoc: string;
      readonly docHash: string;
    }> = [];
    const pushToPool = (id: string) => {
      if (poolIds.has(id) || rerankPool.length >= maxPool) return;
      const entry = enrichedById.get(id);
      if (!entry) return;
      poolIds.add(id);
      rerankPool.push({
        entry,
        capabilityDoc: entry.capabilitySummary,
        docHash: hashById.get(id) ?? "",
      });
    };

    const poolMinSim = Math.min(activeProfile.minVectorSimilarity, activeProfile.poolMinSim);
    for (const hit of allVectorScored) {
      if (hit.wholeSimilarity < poolMinSim) break;
      pushToPool(hit.enriched.candidate.id);
      if (rerankPool.length >= maxVector) break;
    }
    for (const lex of lexicalResults.slice(0, maxLexical)) {
      pushToPool(lex.candidate.id);
    }

    if (rerankPool.length === 0) {
      return {
        query,
        mode: "hybrid",
        degraded: false,
        items: [],
        probingMcpNames: metadata.probingMcpNames,
      };
    }

    // Primary Stage-2 path: SiliconFlow capability cross-encoder (BAAI/bge-reranker-v2-m3).
    if (canUseSiliconFlowRerank) {
      const reranked = await this.#rerankWithSiliconFlow(query, rerankPool, input.signal);
      if (reranked !== null) {
        const rerankScoreById = new Map<string, number>();
        const rerankRankById = new Map<string, number>();
        reranked.forEach((entry, index) => {
          rerankScoreById.set(entry.id, entry.score);
          rerankRankById.set(entry.id, index + 1);
        });

        // Per-candidate confident capability admission: require either overwhelming cross-encoder
        // score (>= 0.20) or confident cross-encoder score (>= 0.05) backed by whole-doc topical
        // alignment (>= 0.42) so spurious rerank spikes cannot slip through on unrelated queries.
        const confident = reranked.filter((entry) => {
          const wv = wholeSimById.get(entry.id) ?? 0;
          return (
            entry.score >= BGE_HIGH_CONFIDENT_RERANK ||
            (entry.score >= CROSS_ENCODER_CONFIDENT_FLOOR && wv >= BGE_CONFIDENT_RERANK_MIN_WV)
          );
        });

        if (confident.length > 0) {
          const topConfident = confident[0]!.score;
          const effectiveFloor = Math.max(
            CROSS_ENCODER_CONFIDENT_FLOOR,
            topConfident * CROSS_ENCODER_RELATIVE_RATIO,
          );
          const kept = confident.filter((entry) => entry.score >= effectiveFloor);
          const items: ToolSearchResultItem[] = [];
          for (const entry of kept) {
            const candidateEntry = enrichedById.get(entry.id);
            if (!candidateEntry) continue;
            const lex = lexicalById.get(entry.id);
            const vecSim = wholeSimById.get(entry.id) ?? 0;
            const matchKind: ToolSearchMatchKind =
              lex?.item.exact === true ? "exact" : lex?.item.strongMatch ? "hybrid" : "semantic";
            const snippet =
              lex?.item.snippet ||
              defaultSnippetFor(candidateEntry.candidate, candidateEntry.mcpMeta);
            const displaySim = Math.max(entry.score, vecSim);
            items.push({
              id: candidateEntry.candidate.id,
              kind: candidateEntry.candidate.kind,
              name: candidateEntry.candidate.name,
              matchKind,
              similarity: Math.round(displaySim * 100) / 100,
              snippet,
            });
          }
          return {
            query,
            mode: "hybrid",
            degraded: false,
            items,
            probingMcpNames: metadata.probingMcpNames,
          };
        }

        // Broad/paraphrased intent or negative query: admit only candidates with BOTH whole-doc
        // semantic alignment (>= 0.50) AND non-vetoed capability rerank support (>= 0.001), plus
        // any direct-name match. Homonym traps and unrelated queries cleanly return empty.
        const items = this.#buildStage1FallbackItems({
          profile: activeProfile,
          enrichedById,
          lexicalById,
          allVectorScored,
          wholeSimById,
          rerankScoreById,
          rerankRankById,
          rerankerEvaluated: true,
        });
        return {
          query,
          mode: "hybrid",
          degraded: false,
          items,
          probingMcpNames: metadata.probingMcpNames,
        };
      }
    }

    // Fallback Stage-2 path: Gemini structured JSON reranker (when SiliconFlow is unconfigured).
    if (!canUseSiliconFlowRerank && canUseGeminiRerank) {
      const reranked = await this.#rerankWithGemini(
        query,
        rerankPool.map((item) => item.entry),
        hashById,
        input.signal,
      );
      if (reranked !== null) {
        const topRerankScore = reranked[0]?.score ?? 0;
        const effectiveRerankFloor =
          topRerankScore >= GEMINI_RERANK_RELATIVE_TRIGGER
            ? Math.max(GEMINI_RERANK_MIN_SCORE, topRerankScore - GEMINI_RERANK_RELATIVE_DROP)
            : GEMINI_RERANK_MIN_SCORE;
        const kept = reranked.filter((entry) => entry.score >= effectiveRerankFloor);
        const items: ToolSearchResultItem[] = [];
        for (const entry of kept) {
          const candidateEntry = enrichedById.get(entry.id);
          if (!candidateEntry) continue;
          const lex = lexicalById.get(entry.id);
          const matchKind: ToolSearchMatchKind =
            lex?.item.exact === true ? "exact" : lex?.item.strongMatch ? "hybrid" : "semantic";
          const snippet =
            lex?.item.snippet ||
            defaultSnippetFor(candidateEntry.candidate, candidateEntry.mcpMeta);
          items.push({
            id: candidateEntry.candidate.id,
            kind: candidateEntry.candidate.kind,
            name: candidateEntry.candidate.name,
            matchKind,
            similarity: Math.round(entry.score) / 100,
            snippet,
          });
        }
        return {
          query,
          mode: "hybrid",
          degraded: false,
          items,
          probingMcpNames: metadata.probingMcpNames,
        };
      }
    }

    const items = this.#buildStage1FallbackItems({
      profile: activeProfile,
      enrichedById,
      lexicalById,
      allVectorScored,
      wholeSimById,
    });
    return {
      query,
      mode: "hybrid",
      degraded: false,
      items,
      probingMcpNames: metadata.probingMcpNames,
    };
  }
}
