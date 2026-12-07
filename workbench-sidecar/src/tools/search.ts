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
const EXTRACTOR_VERSION = "v1";
const EMBED_BATCH_SIZE = 24;
const MAX_CACHED_VECTORS = 500;
const QUERY_VECTOR_CACHE_TTL_MS = 5 * 60_000;
const MAX_QUERY_VECTOR_CACHE = 64;
const RRF_K = 40;
/**
 * Calibrated for gemini-embedding-001 (768d, RETRIEVAL_DOCUMENT / RETRIEVAL_QUERY):
 * unrelated queries typically sit around 0.40-0.52 while true Chinese/English intent matches
 * score 0.58-0.82+. Filtering before RRF ensures unrelated tools never sneak in via rank alone.
 */
export const DEFAULT_MIN_VECTOR_SIMILARITY = 0.6;
const SEMANTIC_RELATIVE_DROP = 0.1;
const SHORT_ASCII_RE = /^[a-z0-9]{1,3}$/u;
const MAX_DOC_TEXT_CHARS = 3200;
const MAX_SNIPPET_CHARS = 120;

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
  "可以",
  "用于",
  "用来",
  "工具",
  "帮我",
  "帮忙",
  "我要",
  "我想",
  "需要",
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

export type ToolEmbedClient = Pick<ModelService, "embedContent" | "batchEmbedContents">;

export interface ToolSearchServiceOptions {
  readonly workbenchDataDir: string;
  readonly mcpSchemas: McpSchemaService;
  readonly modelService?: ToolEmbedClient;
  readonly logger?: Logger;
  readonly embeddingModel?: string;
  readonly embeddingDims?: number;
  readonly minVectorSimilarity?: number;
  readonly now?: () => number;
}

interface EnrichedCandidate {
  readonly candidate: ToolSearchCandidate;
  readonly mcpMeta: McpServerMetadata | null;
  readonly docText: string;
  readonly contentHash: string;
}

export interface LexicalScoredCandidate {
  readonly candidate: ToolSearchCandidate;
  readonly exact: boolean;
  readonly score: number;
  readonly snippet: string;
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

export function tokenizeSearchText(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];

  const tokens: string[] = [];
  const seen = new Set<string>();
  const add = (value: string) => {
    const normalized = value.trim().toLowerCase();
    if (!normalized) return;
    if (CJK_FILLER_TOKENS.has(normalized)) return;
    if (/^[a-z0-9]$/u.test(normalized)) return;
    if (seen.has(normalized)) return;
    seen.add(normalized);
    tokens.push(normalized);
  };

  // Split camelCase boundaries while keeping original identifier intact too.
  const parts = trimmed.split(/[\s,，。、；;:：/\\|()（）[\]{}]+/u).filter(Boolean);
  for (const part of parts) {
    const lowerPart = part.toLowerCase();
    add(lowerPart);

    // Split hyphen/underscore/dot segments for ASCII identifiers.
    const subIdentifiers = part.split(/[-_.:/]+/u).filter(Boolean);
    for (const sub of subIdentifiers) {
      add(sub);
      const camelParts = sub.replace(/([a-z0-9])([A-Z])/gu, "$1 $2").split(/\s+/u);
      for (const cp of camelParts) add(cp);
    }

    // Segment CJK runs with Intl.Segmenter + overlapping 2-char bigrams for recall.
    const cjkRuns = part.match(/[\p{Script=Han}]+/gu) ?? [];
    for (const run of cjkRuns) {
      if (CJK_SEGMENTER) {
        for (const seg of CJK_SEGMENTER.segment(run)) {
          if (seg.isWordLike && seg.segment.length >= 2) {
            add(seg.segment);
          }
        }
      }
      if (run.length >= 2) {
        for (let i = 0; i <= run.length - 2 && tokens.length < 32; i += 1) {
          add(run.slice(i, i + 2));
        }
      }
      if (run.length === 1) {
        add(run);
      }
    }
  }

  return tokens.slice(0, 32);
}

function buildSafeDocumentText(
  candidate: ToolSearchCandidate,
  mcpMeta: McpServerMetadata | null,
): string {
  const lines: string[] = [];
  lines.push(candidate.kind === "mcp" ? `类型: MCP 工具服务` : `类型: Skill 技能`);
  lines.push(`名称: ${candidate.name}`);
  if (candidate.displayName && candidate.displayName !== candidate.name) {
    lines.push(`显示名: ${candidate.displayName}`);
  }
  if (candidate.kind === "mcp") {
    if (candidate.transportType) {
      lines.push(`连接方式: ${candidate.transportType}`);
    }
    if (mcpMeta?.note) {
      lines.push(`用途备注: ${mcpMeta.note}`);
    }
    if (mcpMeta?.instructions) {
      lines.push(`使用说明: ${mcpMeta.instructions.slice(0, 400)}`);
    }
    if (mcpMeta && mcpMeta.tools.length > 0) {
      lines.push("提供的工具:");
      for (const tool of mcpMeta.tools.slice(0, 24)) {
        const desc = tool.description ? `: ${tool.description.slice(0, 240)}` : "";
        lines.push(`- ${tool.name}${desc}`);
      }
    } else if (candidate.description) {
      lines.push(`说明: ${candidate.description}`);
    }
  } else {
    if (candidate.description) {
      lines.push(`说明: ${candidate.description}`);
    }
    if (candidate.sourceLabel) {
      lines.push(`来源: ${candidate.sourceLabel}`);
    }
  }
  return lines.join("\n").slice(0, MAX_DOC_TEXT_CHARS);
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

export function scoreToolsLexical(
  candidates: readonly ToolSearchCandidate[],
  query: string,
  mcpMetaMap?: ReadonlyMap<string, McpServerMetadata>,
): readonly LexicalScoredCandidate[] {
  const trimmed = query.trim();
  if (!trimmed) return [];
  const lowerQuery = trimmed.toLowerCase();
  const tokens = tokenizeSearchText(trimmed);

  // Compute simple IDF across candidates so rare discriminating terms outrank generic words.
  const docTokenSets = candidates.map((candidate) => {
    const meta = candidate.kind === "mcp" ? (mcpMetaMap?.get(candidate.name) ?? null) : null;
    const text = [
      candidate.name,
      candidate.displayName ?? "",
      candidate.description ?? "",
      candidate.sourceLabel ?? "",
      meta?.note ?? "",
      meta?.instructions ?? "",
      ...(meta?.tools.map((t) => `${t.name} ${t.description}`) ?? []),
    ]
      .join(" ")
      .toLowerCase();
    return { text, meta };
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
    const meta = docTokenSets[i]!.meta;
    const lowerName = candidate.name.toLowerCase();
    const lowerDisplay = (candidate.displayName ?? "").toLowerCase();
    const lowerDesc = (candidate.description ?? "").toLowerCase();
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

    if (exact) {
      score += 1000;
    } else if (
      lowerName.startsWith(lowerQuery) ||
      (lowerDisplay && lowerDisplay.startsWith(lowerQuery))
    ) {
      score += 400;
    } else if (
      lowerName.includes(lowerQuery) ||
      (lowerDisplay && lowerDisplay.includes(lowerQuery))
    ) {
      score += 240;
    }

    if (lowerToolNames.includes(lowerQuery)) score += 180;
    if (lowerNote.includes(lowerQuery)) score += 160;
    if (lowerDesc.includes(lowerQuery)) score += 110;
    if (lowerToolDescs.includes(lowerQuery)) score += 100;
    if (lowerSource.includes(lowerQuery)) score += 90;

    let matchedTokenCount = 0;
    for (const token of tokens) {
      const idf = idfByToken.get(token) ?? 1;
      let tokenHit = false;
      if (
        fieldContainsToken(lowerName, token) ||
        (lowerDisplay && fieldContainsToken(lowerDisplay, token))
      ) {
        score += 36 * idf;
        tokenHit = true;
      }
      if (fieldContainsToken(lowerToolNames, token)) {
        score += 28 * idf;
        tokenHit = true;
      }
      if (fieldContainsToken(lowerNote, token)) {
        score += 26 * idf;
        tokenHit = true;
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
      if (tokenHit) matchedTokenCount += 1;
    }

    if (tokens.length > 1 && matchedTokenCount === tokens.length) {
      score += 45;
    }

    if (score <= 0) continue;

    scored.push({
      candidate,
      exact,
      score,
      snippet: pickBestMatchedSnippet(candidate, meta, lowerQuery, tokens),
    });
  }

  scored.sort(
    (a, b) =>
      Number(b.exact) - Number(a.exact) ||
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
  readonly #logger: Logger | undefined;
  readonly #embeddingModel: string;
  readonly #embeddingDims: number;
  readonly #minVectorSimilarity: number;
  readonly #now: () => number;

  #vectorCache: Record<string, CachedVectorEntry> = {};
  #cacheLoaded = false;
  readonly #inFlightDocEmbeds = new Map<string, Promise<readonly number[] | null>>();
  readonly #queryVectorCache = new Map<string, QueryVectorCacheEntry>();

  constructor(options: ToolSearchServiceOptions) {
    this.#cachePath = path.join(options.workbenchDataDir, VECTOR_CACHE_FILENAME);
    this.#mcpSchemas = options.mcpSchemas;
    this.#modelService = options.modelService;
    this.#logger = options.logger;
    this.#embeddingModel = options.embeddingModel ?? GEMINI_EMBEDDING_DEFAULT_MODEL;
    this.#embeddingDims = options.embeddingDims ?? GEMINI_EMBEDDING_DEFAULT_DIMS;
    this.#minVectorSimilarity = options.minVectorSimilarity ?? DEFAULT_MIN_VECTOR_SIMILARITY;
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

    const enriched: EnrichedCandidate[] = filteredCandidates.map((candidate) => {
      const mcpMeta = candidate.kind === "mcp" ? (mcpMetaMap.get(candidate.name) ?? null) : null;
      const docText = buildSafeDocumentText(candidate, mcpMeta);
      return {
        candidate,
        mcpMeta,
        docText,
        contentHash: this.#hashDocument(docText),
      };
    });

    const lexicalResults = scoreToolsLexical(filteredCandidates, query, mcpMetaMap);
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

    // Score vector candidates and filter by minimum cosine similarity BEFORE RRF.
    const vectorHits: Array<{
      readonly enriched: EnrichedCandidate;
      readonly similarity: number;
    }> = [];
    const similarityById = new Map<string, number>();

    for (const item of enriched) {
      const vec = docVectors.get(item.contentHash);
      if (!vec) continue;
      const sim = dotProduct(queryVector, vec);
      similarityById.set(item.candidate.id, sim);
      if (sim >= this.#minVectorSimilarity) {
        vectorHits.push({ enriched: item, similarity: sim });
      }
    }

    vectorHits.sort(
      (a, b) =>
        b.similarity - a.similarity ||
        a.enriched.candidate.name.localeCompare(b.enriched.candidate.name),
    );
    const topVectorSim = vectorHits[0]?.similarity ?? 0;
    const effectiveSemanticFloor =
      topVectorSim >= 0.68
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

    // RRF fusion strictly over candidates that passed at least one filtered list.
    const enrichedById = new Map<string, EnrichedCandidate>(
      enriched.map((item) => [item.candidate.id, item]),
    );
    const survivingIds = new Set<string>([...lexicalById.keys(), ...vectorRankById.keys()]);
    const fused: Array<{
      readonly item: ToolSearchResultItem;
      readonly exact: boolean;
      readonly rrfScore: number;
      readonly rawSimilarity: number;
      readonly lexicalScore: number;
    }> = [];

    for (const id of survivingIds) {
      const entry = enrichedById.get(id);
      if (!entry) continue;
      const lex = lexicalById.get(id);
      const vec = vectorRankById.get(id);
      const exact = lex?.item.exact === true;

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

      // Weight semantic rank slightly higher when a strong vector hit exists so cross-lingual
      // intent matches beat incidental 2-char lexical overlaps.
      const lexWeight = lex && lex.item.score >= 120 ? 1.0 : 0.65;
      const vecWeight = vec && vec.similarity >= 0.68 ? 1.45 : 1.1;
      const rrfScore =
        (lex ? lexWeight / (RRF_K + lex.rank) : 0) + (vec ? vecWeight / (RRF_K + vec.rank) : 0);
      const rawSimilarity = similarityById.get(id) ?? 0;
      const snippet = lex?.item.snippet || defaultSnippetFor(entry.candidate, entry.mcpMeta);

      fused.push({
        exact,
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

    return {
      query,
      mode: "hybrid",
      degraded: false,
      items: fused.map((f) => f.item),
      probingMcpNames: metadata.probingMcpNames,
    };
  }
}
