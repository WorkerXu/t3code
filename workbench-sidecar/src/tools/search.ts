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
import type {
  McpServerMetadata,
  ToolKind,
  ToolSearchCandidate,
  ToolSearchMatchKind,
  ToolSearchResponse,
  ToolSearchResultItem,
} from "./types.ts";

const VECTOR_CACHE_FILENAME = "tool-vector-index.json";
const EXTRACTOR_VERSION = "v2";
const EMBED_BATCH_SIZE = 24;
const MAX_CACHED_VECTORS = 500;
const QUERY_VECTOR_CACHE_TTL_MS = 5 * 60_000;
const MAX_QUERY_VECTOR_CACHE = 64;
const RERANK_CACHE_TTL_MS = 5 * 60_000;
const MAX_RERANK_CACHE = 128;
const RRF_K = 40;
/**
 * Calibrated for clean bilingual gemini-embedding-001 (768d) Stage-1 fallback:
 * unrelated queries typically sit around 0.45-0.61 while true Chinese/English intent matches
 * score 0.64-0.82+. Filtering before RRF keeps fallback clean when Stage-2 reranking is absent
 * or degrades.
 */
export const DEFAULT_MIN_VECTOR_SIMILARITY = 0.63;
const SEMANTIC_RELATIVE_DROP = 0.055;
const STAGE1_RELATIVE_TRIGGER = 0.66;
const MAX_STAGE1_SEMANTIC_ONLY_HITS = 6;
const RERANK_POOL_MIN_SIMILARITY = 0.54;
const RERANK_EARLY_EXIT_TOP_SIM = 0.56;
const RERANK_SKIP_CLEAR_WINNER_SIM = 0.715;
const RERANK_SKIP_CLEAR_WINNER_GAP = 0.08;
const RERANK_SKIP_HYBRID_WINNER_SIM = 0.66;
const RERANK_SKIP_HYBRID_WINNER_GAP = 0.06;
const RERANK_MAX_VECTOR_CANDIDATES = 10;
const RERANK_MAX_LEXICAL_CANDIDATES = 6;
const RERANK_MAX_POOL_SIZE = 12;
const RERANK_MIN_SCORE = 55;
const RERANK_RELATIVE_DROP = 25;
const RERANK_RELATIVE_TRIGGER = 85;
const DEFAULT_RERANK_TIMEOUT_MS = 3_000;
const RERANK_SECONDARY_MODEL = "gemini-3.1-flash-lite-preview";
const RERANK_PRIMARY_COOLDOWN_MS = 60_000;
const RERANK_ALL_COOLDOWN_MS = 30_000;
const SHORT_ASCII_RE = /^[a-z0-9]{1,3}$/u;
const PURE_ASCII_IDENTIFIER_RE = /^[a-z0-9][a-z0-9._:/-]*$/iu;
const MAX_DOC_TEXT_CHARS = 2400;
const MAX_RERANK_SUMMARY_CHARS = 320;
const MAX_SNIPPET_CHARS = 120;

const TOOL_RERANK_SYSTEM_PROMPT =
  '你是精准的工具检索重排器。给定用户搜索词与候选工具列表（MCP/Skill），请严格按“该工具能否直接满足用户搜索词意图”给每个相关候选打 0-100 的相关度整数分：90-100=核心直接匹配，70-89=高度相关可用，55-69=部分场景可用，低于55=弱相关或无关（直接忽略，不要返回）。宁缺毋滥，不要因为个别字面巧合打高分；如果搜索词与所有候选都无关，返回空数组 {"items":[]}。严格输出 JSON：{"items":[{"id":"...","score":92}]}。';

const CJK_SEGMENTER =
  typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter("zh-CN", { granularity: "word" })
    : null;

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
  "今天",
  "明天",
  "昨天",
  "现在",
  "最近",
  "中午",
  "晚上",
  "早上",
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
  "查看",
  "操作",
  "处理",
  "功能",
  "任务",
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

export interface ToolSearchServiceOptions {
  readonly workbenchDataDir: string;
  readonly mcpSchemas: McpSchemaService;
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

interface EnrichedCandidate {
  readonly candidate: ToolSearchCandidate;
  readonly mcpMeta: McpServerMetadata | null;
  readonly zhDescription: string | null;
  readonly docText: string;
  readonly rerankSummary: string;
  readonly contentHash: string;
}

export interface LexicalScoredCandidate {
  readonly candidate: ToolSearchCandidate;
  readonly exact: boolean;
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
    if (CJK_FILLER_TOKENS.has(normalized)) return;
    if (/^[a-z0-9]$/u.test(normalized)) return;
    if (seenPrimary.has(normalized)) return;
    seenPrimary.add(normalized);
    primary.push(normalized);
  };

  const addSecondary = (value: string) => {
    const normalized = value.trim().toLowerCase();
    if (!normalized) return;
    if (CJK_FILLER_TOKENS.has(normalized)) return;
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

    // Extract any ASCII segments embedded inside mixed Chinese/English queries.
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
            // Break compound words (>= 3 chars, including coalesced short runs like "知乎搜")
            // into secondary 2-char subwords for recall without polluting primary count.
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

function buildSafeDocumentText(
  candidate: ToolSearchCandidate,
  mcpMeta: McpServerMetadata | null,
  zhDescription: string | null,
): string {
  const lines: string[] = [candidate.name];
  if (candidate.displayName && candidate.displayName !== candidate.name) {
    lines.push(candidate.displayName);
  }
  if (candidate.kind === "mcp") {
    if (mcpMeta?.note) {
      lines.push(mcpMeta.note);
    }
    if (mcpMeta?.instructions) {
      lines.push(mcpMeta.instructions.slice(0, 320));
    }
    if (mcpMeta && mcpMeta.tools.length > 0) {
      for (const tool of mcpMeta.tools.slice(0, 20)) {
        const desc = tool.description ? `: ${tool.description.slice(0, 200)}` : "";
        lines.push(`${tool.name}${desc}`);
      }
    } else {
      if (zhDescription) lines.push(zhDescription);
      if (candidate.description && candidate.description !== zhDescription) {
        lines.push(candidate.description);
      }
    }
  } else {
    if (zhDescription) {
      lines.push(zhDescription);
    }
    if (candidate.description && candidate.description !== zhDescription) {
      lines.push(candidate.description);
    }
  }
  return lines.join("\n").slice(0, MAX_DOC_TEXT_CHARS);
}

function buildRerankSummary(
  candidate: ToolSearchCandidate,
  mcpMeta: McpServerMetadata | null,
  zhDescription: string | null,
): string {
  if (candidate.kind === "mcp") {
    const pieces: string[] = [];
    if (mcpMeta?.note) pieces.push(normalizeWhitespace(mcpMeta.note));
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
    } else if (zhDescription || candidate.description) {
      pieces.push(normalizeWhitespace(zhDescription || candidate.description || ""));
    }
    return pieces.join(" | ").slice(0, MAX_RERANK_SUMMARY_CHARS);
  }
  const primaryText = zhDescription || candidate.description || "";
  return normalizeWhitespace(primaryText).slice(0, MAX_RERANK_SUMMARY_CHARS);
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

function parseRerankResponse(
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
  const extracted = extractQueryTokens(trimmed);
  const { primary: primaryTokens, secondary: secondaryTokens, all: tokens } = extracted;
  const hasHanQuery = /\p{Script=Han}/u.test(trimmed);

  // Compute simple IDF across candidates so rare discriminating terms outrank generic words.
  const docTokenSets = candidates.map((candidate) => {
    const meta = candidate.kind === "mcp" ? (mcpMetaMap?.get(candidate.name) ?? null) : null;
    const zhDesc = zhDescriptionById?.get(candidate.id) ?? "";
    const text = [
      candidate.name,
      candidate.displayName ?? "",
      candidate.description ?? "",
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
    const lowerDesc = `${candidate.description ?? ""} ${zhDesc}`.trim().toLowerCase();
    const lowerSource = (candidate.sourceLabel ?? "").toLowerCase();
    const lowerNote = (meta?.note ?? "").toLowerCase();
    const lowerToolNames = (meta?.tools.map((t) => t.name).join(" ") ?? "").toLowerCase();
    const lowerToolDescs = [
      meta?.instructions ?? "",
      ...(meta?.tools.map((t) => t.description) ?? []),
    ]
      .join(" ")
      .toLowerCase();

    const exact =
      lowerName === lowerQuery || (lowerDisplay.length > 0 && lowerDisplay === lowerQuery);
    let score = 0;
    let strongSignal = false;

    if (exact) {
      score += 1000;
      strongSignal = true;
    } else if (
      lowerName.startsWith(lowerQuery) ||
      (lowerDisplay && lowerDisplay.startsWith(lowerQuery))
    ) {
      score += 400;
      strongSignal = true;
    } else if (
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

    // Require multi-word Chinese queries to match either an identity/full-query field or at least
    // 2 primary words so an incidental single-word description overlap does not pollute results.
    const strongMatch =
      strongSignal ||
      matchedIdentityCount > 0 ||
      (primaryTokens.length <= 1 ? matchedPrimaryCount >= 1 : matchedPrimaryCount >= 2);

    if (hasHanQuery && primaryTokens.length >= 2 && !strongMatch) {
      continue;
    }

    scored.push({
      candidate,
      exact,
      strongMatch,
      score,
      snippet: pickBestMatchedSnippet(candidate, meta, lowerQuery, tokens),
    });
  }

  scored.sort(
    (a, b) =>
      Number(b.exact) - Number(a.exact) ||
      Number(b.strongMatch) - Number(a.strongMatch) ||
      b.score - a.score ||
      a.candidate.name.localeCompare(b.candidate.name),
  );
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

export class ToolSearchService {
  readonly #cachePath: string;
  readonly #mcpSchemas: McpSchemaService;
  readonly #modelService: ToolEmbedClient | undefined;
  readonly #getCachedTranslation: ((rawText: string) => string | null) | undefined;
  readonly #logger: Logger | undefined;
  readonly #embeddingModel: string;
  readonly #embeddingDims: number;
  readonly #minVectorSimilarity: number;
  readonly #enableRerank: boolean;
  readonly #rerankTimeoutMs: number;
  readonly #now: () => number;

  #vectorCache: Record<string, CachedVectorEntry> = {};
  #cacheLoaded = false;
  readonly #inFlightDocEmbeds = new Map<string, Promise<readonly number[] | null>>();
  readonly #queryVectorCache = new Map<string, QueryVectorCacheEntry>();
  readonly #rerankCache = new Map<string, RerankCacheEntry>();
  #preferSecondaryRerankUntil = 0;
  #rerankBackoffUntil = 0;

  constructor(options: ToolSearchServiceOptions) {
    this.#cachePath = path.join(options.workbenchDataDir, VECTOR_CACHE_FILENAME);
    this.#mcpSchemas = options.mcpSchemas;
    this.#modelService = options.modelService;
    this.#getCachedTranslation = options.getCachedTranslation;
    this.#logger = options.logger;
    this.#embeddingModel = options.embeddingModel ?? GEMINI_EMBEDDING_DEFAULT_MODEL;
    this.#embeddingDims = options.embeddingDims ?? GEMINI_EMBEDDING_DEFAULT_DIMS;
    this.#minVectorSimilarity = options.minVectorSimilarity ?? DEFAULT_MIN_VECTOR_SIMILARITY;
    this.#enableRerank = options.enableRerank ?? true;
    this.#rerankTimeoutMs = options.rerankTimeoutMs ?? DEFAULT_RERANK_TIMEOUT_MS;
    this.#now = options.now ?? Date.now;
  }

  #ensureLoaded(): void {
    if (this.#cacheLoaded) return;
    this.#cacheLoaded = true;
    if (!existsSync(this.#cachePath)) return;
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.#cachePath, "utf8"));
      if (
        !isRecord(parsed) ||
        parsed.version !== 1 ||
        parsed.model !== this.#embeddingModel ||
        parsed.dims !== this.#embeddingDims ||
        !isRecord(parsed.entries)
      ) {
        return;
      }
      const next: Record<string, CachedVectorEntry> = {};
      for (const [hash, entry] of Object.entries(parsed.entries)) {
        if (!isRecord(entry) || !Array.isArray(entry.values)) continue;
        if (entry.values.length !== this.#embeddingDims) continue;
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

  #persistVectorCache(): void {
    const entries = Object.entries(this.#vectorCache);
    if (entries.length > MAX_CACHED_VECTORS) {
      entries.sort((a, b) => b[1].updatedAt - a[1].updatedAt);
      this.#vectorCache = Object.fromEntries(entries.slice(0, MAX_CACHED_VECTORS));
    }
    const payload: VectorCacheFileData = {
      version: 1,
      model: this.#embeddingModel,
      dims: this.#embeddingDims,
      entries: this.#vectorCache,
    };
    try {
      writePrivateJsonAtomic(this.#cachePath, payload);
    } catch {
      // Non-fatal: in-memory cache still serves current session.
    }
  }

  #hashDocument(docText: string): string {
    return createHash("sha256")
      .update(
        `${EXTRACTOR_VERSION}\0${this.#embeddingModel}\0${String(this.#embeddingDims)}\0RETRIEVAL_DOCUMENT\0${docText}`,
      )
      .digest("hex")
      .slice(0, 32);
  }

  async #embedQuery(query: string, signal?: AbortSignal): Promise<readonly number[] | null> {
    if (!this.#modelService) return null;
    const key = `${this.#embeddingModel}\0${String(this.#embeddingDims)}\0${query.toLowerCase()}`;
    const now = this.#now();
    const cached = this.#queryVectorCache.get(key);
    if (cached && now - cached.cachedAt <= QUERY_VECTOR_CACHE_TTL_MS) {
      return cached.values;
    }

    const vector = await this.#modelService.embedContent({
      model: this.#embeddingModel,
      text: query,
      taskType: "RETRIEVAL_QUERY",
      outputDimensionality: this.#embeddingDims,
      timeoutMs: 6_000,
      ...(signal ? { signal } : {}),
    });

    this.#queryVectorCache.delete(key);
    this.#queryVectorCache.set(key, { values: vector, cachedAt: this.#now() });
    if (this.#queryVectorCache.size > MAX_QUERY_VECTOR_CACHE) {
      const oldestKey = this.#queryVectorCache.keys().next().value;
      if (oldestKey !== undefined) this.#queryVectorCache.delete(oldestKey);
    }
    return vector;
  }

  async #ensureDocVectors(
    enriched: readonly EnrichedCandidate[],
    signal?: AbortSignal,
  ): Promise<Map<string, readonly number[]>> {
    this.#ensureLoaded();
    const vectors = new Map<string, readonly number[]>();
    if (!this.#modelService) return vectors;

    const toFetch: EnrichedCandidate[] = [];
    const pendingWaits: Array<{
      readonly hash: string;
      readonly promise: Promise<readonly number[] | null>;
    }> = [];
    const seenMissing = new Set<string>();

    for (const item of enriched) {
      const cached = this.#vectorCache[item.contentHash];
      if (cached) {
        vectors.set(item.contentHash, cached.values);
        continue;
      }
      const inFlight = this.#inFlightDocEmbeds.get(item.contentHash);
      if (inFlight) {
        if (!seenMissing.has(item.contentHash)) {
          seenMissing.add(item.contentHash);
          pendingWaits.push({ hash: item.contentHash, promise: inFlight });
        }
        continue;
      }
      if (!seenMissing.has(item.contentHash)) {
        seenMissing.add(item.contentHash);
        toFetch.push(item);
      }
    }

    let cacheMutated = false;

    if (toFetch.length > 0) {
      for (let start = 0; start < toFetch.length; start += EMBED_BATCH_SIZE) {
        const batch = toFetch.slice(start, start + EMBED_BATCH_SIZE);
        const batchPromise = this.#modelService
          .batchEmbedContents({
            model: this.#embeddingModel,
            items: batch.map((entry) => ({
              text: entry.docText,
              taskType: "RETRIEVAL_DOCUMENT" as const,
              outputDimensionality: this.#embeddingDims,
            })),
            timeoutMs: 10_000,
            ...(signal ? { signal } : {}),
          })
          .catch((error: unknown) => {
            throw error;
          });

        for (let idx = 0; idx < batch.length; idx += 1) {
          const item = batch[idx]!;
          const itemPromise = batchPromise
            .then((results) => results[idx] ?? null)
            .catch(() => null);
          this.#inFlightDocEmbeds.set(item.contentHash, itemPromise);
        }

        try {
          const results = await batchPromise;
          const now = this.#now();
          for (let idx = 0; idx < batch.length; idx += 1) {
            const item = batch[idx]!;
            const vec = results[idx];
            if (vec && vec.length === this.#embeddingDims) {
              this.#vectorCache[item.contentHash] = { values: vec, updatedAt: now };
              vectors.set(item.contentHash, vec);
              cacheMutated = true;
            }
          }
        } finally {
          for (const item of batch) {
            this.#inFlightDocEmbeds.delete(item.contentHash);
          }
        }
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
      this.#persistVectorCache();
    }

    return vectors;
  }

  async #rerankPool(
    query: string,
    pool: readonly EnrichedCandidate[],
    signal?: AbortSignal,
  ): Promise<readonly RerankScoreEntry[] | null> {
    const generateContent = this.#modelService?.generateContent?.bind(this.#modelService);
    if (!this.#enableRerank || !generateContent || pool.length === 0) {
      return null;
    }

    const poolSignature = pool
      .map((entry) => `${entry.candidate.id}:${entry.contentHash}`)
      .sort()
      .join("|");
    const cacheKey = `${query.toLowerCase()}\0${poolSignature}`;
    const now = this.#now();
    const cached = this.#rerankCache.get(cacheKey);
    if (cached && now - cached.cachedAt <= RERANK_CACHE_TTL_MS) {
      return cached.scores;
    }

    const prompt = JSON.stringify({
      query,
      candidates: pool.map((entry) => ({
        id: entry.candidate.id,
        name: entry.candidate.name,
        kind: entry.candidate.kind,
        desc: entry.rerankSummary,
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

    const invokeRerank = async (model: string | undefined, timeoutMs: number) =>
      generateContent({
        ...(model ? { model } : {}),
        systemInstruction: TOOL_RERANK_SYSTEM_PROMPT,
        prompt,
        responseSchema,
        temperature: 0,
        thinkingLevel: "minimal",
        maxOutputTokens: 256,
        timeoutMs,
        ...(signal ? { signal } : {}),
      });

    const startedAt = this.#now();
    if (startedAt < this.#rerankBackoffUntil) {
      return null;
    }
    const preferSecondary = startedAt < this.#preferSecondaryRerankUntil;
    const attempts: ReadonlyArray<string | undefined> = preferSecondary
      ? [RERANK_SECONDARY_MODEL]
      : [undefined, RERANK_SECONDARY_MODEL];

    let rawResponse: unknown = null;
    let lastError: unknown = null;
    let sawRateLimit = false;
    for (let index = 0; index < attempts.length; index += 1) {
      const model = attempts[index];
      const elapsed = this.#now() - startedAt;
      const remainingMs = this.#rerankTimeoutMs - elapsed;
      if (index > 0 && remainingMs < 800) break;
      try {
        rawResponse = await invokeRerank(model, Math.max(800, remainingMs));
        lastError = null;
        break;
      } catch (error) {
        if (signal?.aborted) throw error;
        lastError = error;
        const code =
          isRecord(error) && typeof error.code === "string"
            ? error.code
            : error instanceof Error && /rate.?limit|quota/iu.test(error.message)
              ? "rate_limited"
              : "";
        if (code === "rate_limited" || code === "quota_exhausted") {
          sawRateLimit = true;
          if (model === undefined) {
            this.#preferSecondaryRerankUntil = this.#now() + RERANK_PRIMARY_COOLDOWN_MS;
            continue;
          }
        }
        break;
      }
    }

    if (lastError !== null || rawResponse === null) {
      if (sawRateLimit) {
        this.#rerankBackoffUntil = this.#now() + RERANK_ALL_COOLDOWN_MS;
      }
      await this.#logger?.warn("tool_search_rerank_fallback", {
        error: lastError instanceof Error ? lastError.message : String(lastError ?? "empty"),
      });
      return null;
    }

    const text = extractGeminiText(rawResponse) ?? "";
    const allowedIds = new Set(pool.map((entry) => entry.candidate.id));
    const scores = parseRerankResponse(text, allowedIds);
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
    readonly enrichedById: ReadonlyMap<string, EnrichedCandidate>;
    readonly lexicalById: ReadonlyMap<
      string,
      { readonly rank: number; readonly item: LexicalScoredCandidate }
    >;
    readonly allVectorScored: readonly {
      readonly enriched: EnrichedCandidate;
      readonly similarity: number;
    }[];
    readonly similarityById: ReadonlyMap<string, number>;
  }): readonly ToolSearchResultItem[] {
    const vectorHits = input.allVectorScored.filter(
      (hit) => hit.similarity >= this.#minVectorSimilarity,
    );
    const topVectorSim = vectorHits[0]?.similarity ?? 0;
    const effectiveSemanticFloor =
      topVectorSim >= STAGE1_RELATIVE_TRIGGER
        ? Math.max(this.#minVectorSimilarity, topVectorSim - SEMANTIC_RELATIVE_DROP)
        : this.#minVectorSimilarity;
    const prunedVectorHits = vectorHits.filter((hit) => hit.similarity >= effectiveSemanticFloor);
    const vectorRankById = new Map<
      string,
      { readonly rank: number; readonly similarity: number }
    >();
    prunedVectorHits.forEach((hit, index) => {
      vectorRankById.set(hit.enriched.candidate.id, {
        rank: index + 1,
        similarity: hit.similarity,
      });
    });

    const survivingIds = new Set<string>([...input.lexicalById.keys(), ...vectorRankById.keys()]);
    const fused: Array<{
      readonly item: ToolSearchResultItem;
      readonly exact: boolean;
      readonly strongLexical: boolean;
      readonly rrfScore: number;
      readonly rawSimilarity: number;
      readonly lexicalScore: number;
    }> = [];

    for (const id of survivingIds) {
      const entry = input.enrichedById.get(id);
      if (!entry) continue;
      const lex = input.lexicalById.get(id);
      const vec = vectorRankById.get(id);
      const exact = lex?.item.exact === true;
      const strongLexical = lex?.item.strongMatch === true;

      let matchKind: ToolSearchMatchKind;
      if (exact) {
        matchKind = "exact";
      } else if (lex && vec) {
        matchKind = "hybrid";
      } else if (vec) {
        matchKind = "semantic";
      } else {
        matchKind = "lexical";
      }

      const rawSimilarity = input.similarityById.get(id) ?? 0;
      const hasSemanticDeficit = topVectorSim > 0 && topVectorSim - rawSimilarity >= 0.04;
      const lexWeight =
        lex === undefined
          ? 0
          : exact
            ? 2.0
            : strongLexical && !hasSemanticDeficit
              ? 1.0
              : strongLexical
                ? 0.45
                : 0.2;
      const vecWeight = vec
        ? vec.similarity >= topVectorSim - 0.015
          ? 1.6
          : vec.similarity >= 0.68
            ? 1.35
            : 1.05
        : 0;
      const rrfScore =
        (lex ? lexWeight / (RRF_K + lex.rank) : 0) + (vec ? vecWeight / (RRF_K + vec.rank) : 0);
      const snippet = lex?.item.snippet || defaultSnippetFor(entry.candidate, entry.mcpMeta);

      fused.push({
        exact,
        strongLexical,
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
        b.rrfScore - a.rrfScore ||
        b.rawSimilarity - a.rawSimilarity ||
        b.lexicalScore - a.lexicalScore ||
        a.item.name.localeCompare(b.item.name),
    );

    // Cap pure semantic-only tail in Stage-1 fallback so broad queries stay concise.
    const result: ToolSearchResultItem[] = [];
    let semanticOnlyCount = 0;
    for (const entry of fused) {
      if (entry.item.matchKind === "semantic") {
        if (semanticOnlyCount >= MAX_STAGE1_SEMANTIC_ONLY_HITS) continue;
        semanticOnlyCount += 1;
      }
      result.push(entry.item);
    }
    return result;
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
      const zhDescription =
        candidate.description && this.#getCachedTranslation
          ? this.#getCachedTranslation(candidate.description)
          : null;
      if (zhDescription) {
        zhDescriptionById.set(candidate.id, zhDescription);
      }
      const docText = buildSafeDocumentText(candidate, mcpMeta, zhDescription);
      const rerankSummary = buildRerankSummary(candidate, mcpMeta, zhDescription);
      return {
        candidate,
        mcpMeta,
        zhDescription,
        docText,
        rerankSummary,
        contentHash: this.#hashDocument(docText),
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

    if (!this.#modelService) {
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

    let queryVector: readonly number[] | null = null;
    let docVectors: Map<string, readonly number[]> | null = null;
    let degraded = false;

    try {
      const [qVec, dVecs] = await Promise.all([
        this.#embedQuery(query, input.signal),
        this.#ensureDocVectors(enriched, input.signal),
      ]);
      queryVector = qVec;
      docVectors = dVecs;
    } catch (error) {
      if (input.signal?.aborted) throw error;
      degraded = true;
      await this.#logger?.warn("tool_search_vector_degraded", {
        error: error instanceof Error ? error.message : String(error),
      });
    }

    if (degraded || !queryVector || !docVectors) {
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
    const allVectorScored: Array<{
      readonly enriched: EnrichedCandidate;
      readonly similarity: number;
    }> = [];
    const similarityById = new Map<string, number>();

    for (const item of enriched) {
      const vec = docVectors.get(item.contentHash);
      if (!vec) continue;
      const sim = dotProduct(queryVector, vec);
      similarityById.set(item.candidate.id, sim);
      allVectorScored.push({ enriched: item, similarity: sim });
    }
    allVectorScored.sort(
      (a, b) =>
        b.similarity - a.similarity ||
        a.enriched.candidate.name.localeCompare(b.enriched.candidate.name),
    );

    const topVectorHit = allVectorScored[0];
    const topVectorSim = topVectorHit?.similarity ?? 0;
    const secondVectorSim = allVectorScored[1]?.similarity ?? 0;
    const vectorGap = allVectorScored.length === 1 ? 1 : topVectorSim - secondVectorSim;
    const topVectorHasStrongLexical =
      topVectorHit !== undefined &&
      lexicalById.get(topVectorHit.enriched.candidate.id)?.item.strongMatch === true;
    const hasExactMatch = lexicalResults.some((hit) => hit.exact);
    const isClearIdentifierLookup =
      PURE_ASCII_IDENTIFIER_RE.test(query) &&
      lexicalResults.length > 0 &&
      lexicalResults[0]!.score >= 240;
    const isClearVectorWinner =
      (topVectorSim >= RERANK_SKIP_CLEAR_WINNER_SIM && vectorGap >= RERANK_SKIP_CLEAR_WINNER_GAP) ||
      (topVectorHasStrongLexical &&
        topVectorSim >= RERANK_SKIP_HYBRID_WINNER_SIM &&
        vectorGap >= RERANK_SKIP_HYBRID_WINNER_GAP);

    // Fast path: obvious negative queries (low vector ceiling + zero lexical hits) skip Stage 2.
    if (
      !hasExactMatch &&
      lexicalResults.length === 0 &&
      topVectorSim < Math.min(this.#minVectorSimilarity, RERANK_EARLY_EXIT_TOP_SIM)
    ) {
      return {
        query,
        mode: "hybrid",
        degraded: false,
        items: [],
        probingMcpNames: metadata.probingMcpNames,
      };
    }

    // Fast path: exact name match, unambiguous ASCII identifier lookup, or clear single vector
    // winner avoids extra LLM rerank latency and preserves API quota for ambiguous queries.
    if (
      !this.#enableRerank ||
      !this.#modelService.generateContent ||
      hasExactMatch ||
      isClearIdentifierLookup ||
      isClearVectorWinner
    ) {
      const items = this.#buildStage1FallbackItems({
        enrichedById,
        lexicalById,
        allVectorScored,
        similarityById,
      });
      return {
        query,
        mode: "hybrid",
        degraded: false,
        items,
        probingMcpNames: metadata.probingMcpNames,
      };
    }

    // Stage 2: Build compact recall pool (top vector + top lexical) and cross-encode rerank.
    const poolIds = new Set<string>();
    const rerankPool: EnrichedCandidate[] = [];
    const pushToPool = (entry: EnrichedCandidate | undefined) => {
      if (!entry || poolIds.has(entry.candidate.id) || rerankPool.length >= RERANK_MAX_POOL_SIZE) {
        return;
      }
      poolIds.add(entry.candidate.id);
      rerankPool.push(entry);
    };

    const poolMinSim = Math.min(this.#minVectorSimilarity, RERANK_POOL_MIN_SIMILARITY);
    for (const hit of allVectorScored) {
      if (hit.similarity < poolMinSim) break;
      pushToPool(hit.enriched);
      if (rerankPool.length >= RERANK_MAX_VECTOR_CANDIDATES) break;
    }
    for (const lex of lexicalResults.slice(0, RERANK_MAX_LEXICAL_CANDIDATES)) {
      pushToPool(enrichedById.get(lex.candidate.id));
    }

    const reranked = await this.#rerankPool(query, rerankPool, input.signal);
    if (reranked === null) {
      const items = this.#buildStage1FallbackItems({
        enrichedById,
        lexicalById,
        allVectorScored,
        similarityById,
      });
      return {
        query,
        mode: "hybrid",
        degraded: false,
        items,
        probingMcpNames: metadata.probingMcpNames,
      };
    }

    const topRerankScore = reranked[0]?.score ?? 0;
    const effectiveRerankFloor =
      topRerankScore >= RERANK_RELATIVE_TRIGGER
        ? Math.max(RERANK_MIN_SCORE, topRerankScore - RERANK_RELATIVE_DROP)
        : RERANK_MIN_SCORE;

    const kept = reranked.filter((entry) => entry.score >= effectiveRerankFloor);
    const items: ToolSearchResultItem[] = [];
    for (const entry of kept) {
      const candidateEntry = enrichedById.get(entry.id);
      if (!candidateEntry) continue;
      const lex = lexicalById.get(entry.id);
      const matchKind: ToolSearchMatchKind =
        lex?.item.exact === true ? "exact" : lex?.item.strongMatch ? "hybrid" : "semantic";
      const snippet =
        lex?.item.snippet || defaultSnippetFor(candidateEntry.candidate, candidateEntry.mcpMeta);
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
