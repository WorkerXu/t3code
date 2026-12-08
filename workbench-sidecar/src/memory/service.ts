import { randomUUID } from "node:crypto";

import { SidecarError } from "../errors.ts";
import type { Logger } from "../shared/logger.ts";
import {
  MENTION_MAX_TURN_CHARS,
  decodeMentionItem,
  encodeMentionItem,
  truncateMentionText,
  type MentionInput,
} from "../shared/mentions.ts";
import { isRecord } from "../util.ts";
import type { HindsightClient } from "./hindsightClient.ts";
import { buildHindsightMemoryInjection } from "./memoryPrompt.ts";
import { isReservedCustomPageName } from "./projectMemory.ts";
import { buildTurnContextReflectPrompt } from "./turnContextPrompt.ts";
import {
  HINDSIGHT_BUDGETS,
  HINDSIGHT_FACT_TYPES,
  HINDSIGHT_TAGS_MATCHES,
  type HindsightAggregatedTagItem,
  type HindsightBankConfigResponse,
  type HindsightBankOptionsResponse,
  type HindsightBanksResponse,
  type HindsightBudget,
  type HindsightFactType,
  type HindsightPageNode,
  type HindsightReflectRequest,
  type HindsightReflectResponse,
  type HindsightSelectedItemRef,
  type HindsightTagsMatch,
  type MemoryPageDetailResponse,
  type MemoryPageSearchItem,
  type MemoryPagesResponse,
} from "./types.ts";

const CACHE_TTL_MS = 4 * 60 * 60_000;
const MAX_MEMORY_CACHE = 2000;
const MAX_REFLECT_CACHE = 200;

const FACT_TYPE_LABELS: Readonly<Record<string, string>> = {
  world: "世界",
  experience: "经历",
  observation: "观察",
};

interface CachedMemoryEntry {
  readonly bankId: string;
  readonly id: string;
  readonly type: string;
  readonly text: string;
  readonly context: string | null;
  readonly at: number;
}

interface CachedReflectEntry {
  readonly reflectId: string;
  readonly bankId: string;
  readonly query: string;
  readonly contextLabel: string | null;
  readonly text: string;
  readonly at: number;
}

interface ExpandedMemoryMentionBlock {
  readonly sourceId: "memory";
  readonly delivery: "inline" | "attachment";
  readonly filename: string;
  readonly text: string;
}

interface ResolvedPageIndexBlock {
  readonly category: "page_index";
  readonly bankId: string;
  readonly heading: string;
  readonly body: string;
}

interface ResolvedReflectBlock {
  readonly category: "reflect";
  readonly bankId: string;
  readonly query: string;
  readonly contextLabel: string | null;
  readonly text: string;
  readonly heading: string;
  readonly body: string;
}

interface ResolvedMemoryBlock {
  readonly category: "memory";
  readonly bankId: string;
  readonly factType: string;
  readonly text: string;
  readonly context: string | null;
  readonly heading: string;
  readonly body: string;
}

interface ResolvedMentalModelFallbackBlock {
  readonly category: "mental_model_fallback";
  readonly bankId: string;
  readonly name: string;
  readonly heading: string;
  readonly body: string;
}

type ResolvedSelectionBlock =
  | ResolvedPageIndexBlock
  | ResolvedReflectBlock
  | ResolvedMemoryBlock
  | ResolvedMentalModelFallbackBlock;

interface IndexedPageNode {
  readonly pageId: string;
  readonly mentalModelId: string | null;
  readonly name: string;
  readonly folderPath: string;
}

interface PageTreeIndex {
  readonly byPageId: ReadonlyMap<string, IndexedPageNode>;
  readonly byMentalModelId: ReadonlyMap<string, IndexedPageNode>;
}

function indexPageTree(nodes: readonly HindsightPageNode[]): PageTreeIndex {
  const byPageId = new Map<string, IndexedPageNode>();
  const byMentalModelId = new Map<string, IndexedPageNode>();
  const walk = (items: readonly HindsightPageNode[], parentFolderPath: string) => {
    for (const node of items) {
      if (node.kind === "folder") {
        const folderPath = parentFolderPath ? `${parentFolderPath}/${node.name}` : node.name;
        walk(node.children, folderPath);
        continue;
      }
      const entry: IndexedPageNode = {
        pageId: node.id,
        mentalModelId: node.mentalModelId,
        name: node.name,
        folderPath: parentFolderPath,
      };
      byPageId.set(node.id, entry);
      if (node.mentalModelId) {
        byMentalModelId.set(node.mentalModelId, entry);
      }
    }
  };
  walk(nodes, "");
  return { byPageId, byMentalModelId };
}

function formatPageRefBlock(
  bankId: string,
  page: { readonly pageId: string; readonly name: string; readonly folderPath: string },
): ResolvedPageIndexBlock {
  const body = page.folderPath
    ? `目录：${page.folderPath}\npage_id: ${page.pageId}`
    : `page_id: ${page.pageId}`;
  return {
    category: "page_index",
    bankId,
    heading: `[知识页 · ${page.name} · ${bankId}]`,
    body,
  };
}

function formatReflectMarkdown(blocks: readonly ResolvedReflectBlock[]): string {
  if (blocks.length === 1) {
    const block = blocks[0]!;
    const question = block.contextLabel ? `${block.query}（${block.contextLabel}）` : block.query;
    return [
      "# Hindsight 反思结论",
      "",
      `- 记忆库：${block.bankId}`,
      `- 问题：${question}`,
      "",
      block.text.trim(),
    ].join("\n");
  }
  const sections = blocks.map((block, index) => {
    const question = block.contextLabel ? `${block.query}（${block.contextLabel}）` : block.query;
    return [
      `## ${String(index + 1)}. ${question}`,
      "",
      `- 记忆库：${block.bankId}`,
      `- 问题：${question}`,
      "",
      block.text.trim(),
    ].join("\n");
  });
  return `# Hindsight 反思结论\n\n${sections.join("\n\n---\n\n")}`;
}

function formatMemoriesMarkdown(
  blocks: readonly (ResolvedMemoryBlock | ResolvedMentalModelFallbackBlock)[],
  title: string,
): string {
  const sections = blocks.map((block, index) => {
    if (block.category === "mental_model_fallback") {
      return [
        `## ${String(index + 1)}. 知识页 · ${block.name} · ${block.bankId}`,
        "",
        block.body.trim(),
      ].join("\n");
    }
    const lines = [
      `## ${String(index + 1)}. ${factTypeLabel(block.factType)} · ${block.bankId}`,
      "",
      block.text.trim(),
    ];
    if (block.context?.trim()) {
      lines.push("", `上下文：${block.context.trim()}`);
    }
    return lines.join("\n");
  });
  return `# ${title}\n\n${sections.join("\n\n")}`;
}

function factTypeLabel(type: string): string {
  return FACT_TYPE_LABELS[type] ?? type;
}

export function encodeHindsightMentionItem(ref: HindsightSelectedItemRef): string {
  const typeTag = ref.kind === "reflect" ? "r" : ref.kind === "page" ? "p" : "m";
  return encodeMentionItem("hm", { t: typeTag, b: ref.bankId, id: ref.id });
}

function decodeHindsightMentionItem(itemId: string): HindsightSelectedItemRef {
  return decodeMentionItem<HindsightSelectedItemRef>(itemId, "hm", (value) => {
    if (!isRecord(value)) return null;
    const type = value.t;
    const bankId = typeof value.b === "string" && value.b.trim() ? value.b.trim() : "";
    const id = typeof value.id === "string" && value.id.trim() ? value.id.trim() : "";
    if (!bankId || !id) return null;
    if (type === "m") return { kind: "memory", bankId, id };
    if (type === "r") return { kind: "reflect", bankId, id };
    if (type === "p") return { kind: "page", bankId, id };
    return null;
  });
}

function dedupeRefs(refs: readonly HindsightSelectedItemRef[]): HindsightSelectedItemRef[] {
  const seen = new Set<string>();
  const out: HindsightSelectedItemRef[] = [];
  for (const ref of refs) {
    const key = `${ref.kind}:${ref.bankId}:${ref.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(ref);
  }
  return out;
}

function trimMapToLimit<K, V>(map: Map<K, V>, maxEntries: number): void {
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export function isValidFactType(value: unknown): value is HindsightFactType {
  return typeof value === "string" && (HINDSIGHT_FACT_TYPES as readonly string[]).includes(value);
}

export function isValidBudget(value: unknown): value is HindsightBudget {
  return typeof value === "string" && (HINDSIGHT_BUDGETS as readonly string[]).includes(value);
}

export function isValidTagsMatch(value: unknown): value is HindsightTagsMatch {
  return typeof value === "string" && (HINDSIGHT_TAGS_MATCHES as readonly string[]).includes(value);
}

const INITIATIVES_FOLDER_NAME_LOWER = "initiatives";
const REFLECT_MIN_TOKENS = 256;
const REFLECT_MAX_TOKENS = 32_768;

interface IndexedTreePageMeta {
  readonly pageId: string;
  readonly mentalModelId: string | null;
  readonly name: string;
  readonly folderPath: string;
  readonly isCustom: boolean;
  readonly updatedAt: string | null;
}

function indexAllTreePages(
  nodes: readonly HindsightPageNode[],
  depth = 0,
  parentFolderPath = "",
  insideInitiatives = false,
  outList: IndexedTreePageMeta[] = [],
  outById = new Map<string, IndexedTreePageMeta>(),
): {
  readonly list: readonly IndexedTreePageMeta[];
  readonly byId: ReadonlyMap<string, IndexedTreePageMeta>;
} {
  for (const node of nodes) {
    if (node.kind === "folder") {
      const nextFolderPath = parentFolderPath ? `${parentFolderPath}/${node.name}` : node.name;
      const nextInitiatives =
        insideInitiatives || node.name.trim().toLowerCase() === INITIATIVES_FOLDER_NAME_LOWER;
      indexAllTreePages(
        node.children,
        depth + 1,
        nextFolderPath,
        nextInitiatives,
        outList,
        outById,
      );
      continue;
    }
    const lowerName = node.name.trim().toLowerCase();
    const isCustom =
      !insideInitiatives &&
      !(depth === 0 && isReservedCustomPageName(node.name)) &&
      lowerName !== INITIATIVES_FOLDER_NAME_LOWER;
    const meta: IndexedTreePageMeta = {
      pageId: node.id,
      mentalModelId: node.mentalModelId,
      name: node.name,
      folderPath: parentFolderPath,
      isCustom,
      updatedAt: node.timestamp,
    };
    outList.push(meta);
    outById.set(node.id, meta);
  }
  return { list: outList, byId: outById };
}

function normalizeStringList(values: readonly string[] | undefined): string[] | undefined {
  if (values === undefined) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export interface MemoryServiceOptions {
  readonly hindsight: HindsightClient;
  readonly logger: Logger;
  readonly now?: () => number;
}

export class MemoryService {
  readonly #hindsight: HindsightClient;
  readonly #logger: Logger;
  readonly #now: () => number;

  readonly #memoryCache = new Map<string, CachedMemoryEntry>();
  readonly #reflectCache = new Map<string, CachedReflectEntry>();

  constructor(options: MemoryServiceOptions) {
    this.#hindsight = options.hindsight;
    this.#logger = options.logger;
    this.#now = options.now ?? Date.now;
  }

  #cacheMemory(entry: Omit<CachedMemoryEntry, "at">): void {
    const key = `${entry.bankId}\u0000${entry.id}`;
    this.#memoryCache.delete(key);
    this.#memoryCache.set(key, { ...entry, at: this.#now() });
    trimMapToLimit(this.#memoryCache, MAX_MEMORY_CACHE);
  }

  #cacheReflect(entry: Omit<CachedReflectEntry, "at">): void {
    const key = `${entry.bankId}\u0000${entry.reflectId}`;
    this.#reflectCache.delete(key);
    this.#reflectCache.set(key, { ...entry, at: this.#now() });
    trimMapToLimit(this.#reflectCache, MAX_REFLECT_CACHE);
  }

  async listBanks(
    options: { readonly projectCwd?: string | null; readonly signal?: AbortSignal } = {},
  ): Promise<HindsightBanksResponse> {
    const banks = await this.#hindsight.listBanks(options.signal);
    const suggestedBankId = this.#hindsight.suggestExistingBankId(options.projectCwd, banks);
    return { banks, suggestedBankId };
  }

  async getBankConfig(bankId: string, signal?: AbortSignal): Promise<HindsightBankConfigResponse> {
    const trimmed = bankId.trim();
    if (!trimmed) {
      throw new SidecarError("invalid_request", '"bankId" is required.', 400);
    }
    return this.#hindsight.getBankConfig(trimmed, signal);
  }

  async getBankOptions(
    bankId: string,
    signal?: AbortSignal,
  ): Promise<HindsightBankOptionsResponse> {
    const trimmed = bankId.trim();
    if (!trimmed) {
      throw new SidecarError("invalid_request", '"bankId" is required.', 400);
    }
    const [memoryTags, mentalModelTags, mentalModels] = await Promise.all([
      this.#hindsight.listTags(trimmed, { source: "memories", limit: 500 }, signal),
      this.#hindsight.listTags(trimmed, { source: "mental_models", limit: 500 }, signal),
      this.#hindsight.listMentalModels(trimmed, signal),
    ]);

    const tagMap = new Map<string, { memoryCount: number; mentalModelCount: number }>();
    for (const item of memoryTags) {
      const existing = tagMap.get(item.tag) ?? { memoryCount: 0, mentalModelCount: 0 };
      existing.memoryCount += item.count;
      tagMap.set(item.tag, existing);
    }
    for (const item of mentalModelTags) {
      const existing = tagMap.get(item.tag) ?? { memoryCount: 0, mentalModelCount: 0 };
      existing.mentalModelCount += item.count;
      tagMap.set(item.tag, existing);
    }

    const tags: HindsightAggregatedTagItem[] = [...tagMap.entries()]
      .map(([tag, counts]) => ({
        tag,
        memoryCount: counts.memoryCount,
        mentalModelCount: counts.mentalModelCount,
        count: counts.memoryCount + counts.mentalModelCount,
      }))
      .toSorted((left, right) => right.count - left.count || left.tag.localeCompare(right.tag));

    return {
      bankId: trimmed,
      tags,
      mentalModels,
    };
  }

  async searchOrListPages(input: {
    readonly bankId?: string | null;
    readonly projectCwd?: string | null;
    readonly q?: string | null;
    readonly customOnly?: boolean;
    readonly signal?: AbortSignal;
  }): Promise<MemoryPagesResponse> {
    const explicitBankId = input.bankId?.trim() || null;
    const projectCwd = input.projectCwd?.trim() || null;
    if (!explicitBankId && !projectCwd) {
      throw new SidecarError("invalid_request", '"bankId" or "projectCwd" is required.', 400);
    }
    const bankId = explicitBankId ?? this.#hindsight.resolveBankForCwd(projectCwd);
    const query = input.q?.trim() ?? "";
    if (!bankId) {
      return {
        bankId: null,
        query,
        mode: query.length > 0 ? "search" : "list",
        items: [],
      };
    }

    if (query.length === 0) {
      const roots = await this.#hindsight.getPageTree(bankId, input.signal);
      const indexed = indexAllTreePages(roots);
      const items: MemoryPageSearchItem[] = indexed.list
        .filter((meta) => meta.isCustom)
        .map((meta) => ({
          pageId: meta.pageId,
          mentalModelId: meta.mentalModelId,
          name: meta.name,
          folderPath: meta.folderPath,
          isCustom: true,
          score: null,
          snippet: "",
          updatedAt: meta.updatedAt,
        }));
      return {
        bankId,
        query: "",
        mode: "list",
        items,
      };
    }

    const [hits, roots] = await Promise.all([
      this.#hindsight.searchPages(bankId, query, 20, input.signal),
      this.#hindsight.getPageTree(bankId, input.signal),
    ]);
    const indexed = indexAllTreePages(roots);
    const items: MemoryPageSearchItem[] = [];
    for (const hit of hits) {
      const meta = indexed.byId.get(hit.id);
      const isCustom = meta ? meta.isCustom : !isReservedCustomPageName(hit.name);
      if (input.customOnly === true && !isCustom) continue;
      items.push({
        pageId: hit.id,
        mentalModelId: meta?.mentalModelId ?? hit.mentalModelId,
        name: meta?.name ?? hit.name,
        folderPath: meta?.folderPath ?? "",
        isCustom,
        score: hit.score,
        snippet: hit.snippet,
        updatedAt: hit.updatedAt ?? meta?.updatedAt ?? null,
      });
    }

    return {
      bankId,
      query,
      mode: "search",
      items,
    };
  }

  async getMemoryPage(input: {
    readonly bankId: string;
    readonly pageId: string;
    readonly signal?: AbortSignal;
  }): Promise<MemoryPageDetailResponse> {
    const bankId = input.bankId.trim();
    const pageId = input.pageId.trim();
    if (!bankId) {
      throw new SidecarError("invalid_request", '"bankId" is required.', 400);
    }
    if (!pageId) {
      throw new SidecarError("invalid_request", '"pageId" is required.', 400);
    }
    const page = await this.#hindsight.getPage(bankId, pageId, input.signal);
    if (page) {
      return {
        bankId,
        pageId: page.id,
        name: page.name,
        body: page.body,
        markdown: page.markdown,
        description: page.description,
        tags: page.tags,
        updatedAt: page.timestamp,
      };
    }
    if (pageId.startsWith("mm-")) {
      const mm = await this.#hindsight.getMentalModel(bankId, pageId, input.signal);
      if (mm) {
        return {
          bankId,
          pageId: mm.id,
          name: mm.name,
          body: mm.content,
          markdown: mm.content,
          description: mm.sourceQuery,
          tags: mm.tags,
          updatedAt: mm.lastRefreshedAt,
        };
      }
    }
    throw new SidecarError("hindsight_not_found", "知识页不存在。", 404);
  }

  async reflect(
    input: HindsightReflectRequest,
    signal?: AbortSignal,
  ): Promise<HindsightReflectResponse> {
    const bankId = input.bankId.trim();
    if (!bankId) {
      throw new SidecarError("invalid_request", "请先选择一个 Hindsight 记忆库。", 400);
    }
    const query = input.query.trim();
    if (!query) {
      throw new SidecarError("invalid_request", "请输入要反思的问题。", 400);
    }
    if (input.factTypes !== undefined && input.factTypes.length === 0) {
      throw new SidecarError("invalid_request", "请至少选择一种事实类型。", 400);
    }
    if (
      input.maxTokens !== undefined &&
      (!Number.isInteger(input.maxTokens) ||
        input.maxTokens < REFLECT_MIN_TOKENS ||
        input.maxTokens > REFLECT_MAX_TOKENS)
    ) {
      throw new SidecarError(
        "invalid_request",
        `maxTokens 必须是 ${String(REFLECT_MIN_TOKENS)} 到 ${String(REFLECT_MAX_TOKENS)} 之间的整数。`,
        400,
      );
    }
    if (input.tagsMatch !== undefined && !isValidTagsMatch(input.tagsMatch)) {
      throw new SidecarError("invalid_request", 'Invalid "tagsMatch".', 400);
    }
    if (
      input.responseSchema !== undefined &&
      input.responseSchema !== null &&
      !isRecord(input.responseSchema)
    ) {
      throw new SidecarError("invalid_request", '"responseSchema" must be a JSON object.', 400);
    }

    const tags = normalizeStringList(input.tags);
    const excludeMentalModelIds = normalizeStringList(input.excludeMentalModelIds);
    const builtPrompt = buildTurnContextReflectPrompt(query, input.turnContext);

    const res = await this.#hindsight.reflect(
      {
        bankId,
        query: builtPrompt.hindsightQuery,
        ...(input.budget !== undefined ? { budget: input.budget } : {}),
        ...(input.factTypes !== undefined ? { factTypes: input.factTypes } : {}),
        ...(input.maxTokens !== undefined ? { maxTokens: input.maxTokens } : {}),
        ...(input.includeFacts !== undefined ? { includeFacts: input.includeFacts } : {}),
        ...(input.includeToolCalls !== undefined
          ? { includeToolCalls: input.includeToolCalls }
          : {}),
        ...(tags && tags.length > 0 ? { tags } : {}),
        ...(input.tagsMatch !== undefined ? { tagsMatch: input.tagsMatch } : {}),
        ...(input.excludeMentalModels !== undefined
          ? { excludeMentalModels: input.excludeMentalModels }
          : {}),
        ...(excludeMentalModelIds && excludeMentalModelIds.length > 0
          ? { excludeMentalModelIds }
          : {}),
        ...(input.responseSchema ? { responseSchema: input.responseSchema } : {}),
      },
      signal,
    );

    const reflectId = randomUUID();
    this.#cacheReflect({
      reflectId,
      bankId,
      query,
      contextLabel: builtPrompt.contextLabel,
      text: res.text,
    });

    for (const item of res.basedOn.memories) {
      this.#cacheMemory({
        bankId: item.bankId,
        id: item.id,
        type: item.type,
        text: item.text,
        context: item.context,
      });
    }

    this.#logger.debug("memory.reflect.done", {
      bankId,
      budget: input.budget ?? "mid",
      memoriesCount: res.basedOn.memories.length,
      mentalModelsCount: res.basedOn.mentalModels.length,
      textChars: res.text.length,
      hasTurnContext: builtPrompt.hasTurnContext,
      hindsightQueryLength: builtPrompt.hindsightQuery.length,
      changedFileCount: builtPrompt.changedFileCount,
    });

    return {
      reflectId,
      bankId,
      query,
      contextLabel: builtPrompt.contextLabel,
      text: res.text,
      basedOn: res.basedOn,
      usage: res.usage,
      trace: res.trace,
      structuredOutput: res.structuredOutput,
    };
  }

  async #resolvePageBlock(
    bankId: string,
    id: string,
    pageTreeIndex: PageTreeIndex,
    signal?: AbortSignal,
  ): Promise<ResolvedPageIndexBlock | ResolvedMentalModelFallbackBlock | null> {
    const preferMentalModel = id.startsWith("mm-");
    if (preferMentalModel) {
      const treeNode = pageTreeIndex.byMentalModelId.get(id) ?? pageTreeIndex.byPageId.get(id);
      if (treeNode) {
        return formatPageRefBlock(bankId, treeNode);
      }
      const mm = await this.#hindsight.getMentalModel(bankId, id, signal);
      if (mm) {
        const body = mm.content.trim() || "(暂无正文)";
        return {
          category: "mental_model_fallback",
          bankId,
          name: mm.name,
          heading: `[知识页 · ${mm.name} · ${bankId}]`,
          body,
        };
      }
      const page = await this.#hindsight.getPage(bankId, id, signal);
      if (page) {
        return formatPageRefBlock(bankId, {
          pageId: page.id,
          name: page.name,
          folderPath: "",
        });
      }
      return null;
    }

    const treeNode = pageTreeIndex.byPageId.get(id) ?? pageTreeIndex.byMentalModelId.get(id);
    if (treeNode) {
      return formatPageRefBlock(bankId, treeNode);
    }
    const page = await this.#hindsight.getPage(bankId, id, signal);
    if (page) {
      return formatPageRefBlock(bankId, {
        pageId: page.id,
        name: page.name,
        folderPath: "",
      });
    }
    const mm = await this.#hindsight.getMentalModel(bankId, id, signal);
    if (mm) {
      const body = mm.content.trim() || "(暂无正文)";
      return {
        category: "mental_model_fallback",
        bankId,
        name: mm.name,
        heading: `[知识页 · ${mm.name} · ${bankId}]`,
        body,
      };
    }
    return null;
  }

  async #resolveSelections(
    refs: readonly HindsightSelectedItemRef[],
    options: { readonly failClosed?: boolean; readonly signal?: AbortSignal } = {},
  ): Promise<readonly ResolvedSelectionBlock[]> {
    const unique = dedupeRefs(refs);
    const now = this.#now();
    const blocks: ResolvedSelectionBlock[] = [];
    const pageTreeCache = new Map<string, PageTreeIndex>();
    const getPageTreeIndex = async (bankId: string): Promise<PageTreeIndex> => {
      const cached = pageTreeCache.get(bankId);
      if (cached) return cached;
      const roots = await this.#hindsight.getPageTree(bankId, options.signal);
      const index = indexPageTree(roots);
      pageTreeCache.set(bankId, index);
      return index;
    };

    for (const ref of unique) {
      if (ref.kind === "reflect") {
        const key = `${ref.bankId}\u0000${ref.id}`;
        const cached = this.#reflectCache.get(key);
        if (!cached || now - cached.at > CACHE_TTL_MS) {
          if (options.failClosed !== false) {
            throw new SidecarError(
              "memory_not_found",
              "所选反思结果已过期或不存在，请重新反思或移除后重试。",
              404,
            );
          }
          continue;
        }
        const questionHeading = cached.contextLabel
          ? `问题：${cached.query}（${cached.contextLabel}）`
          : `问题：${cached.query}`;
        blocks.push({
          category: "reflect",
          bankId: ref.bankId,
          query: cached.query,
          contextLabel: cached.contextLabel,
          text: cached.text,
          heading: `[反思 · ${ref.bankId}] ${questionHeading}`,
          body: cached.text,
        });
        continue;
      }

      if (ref.kind === "page") {
        const pageTreeIndex = await getPageTreeIndex(ref.bankId);
        const block = await this.#resolvePageBlock(
          ref.bankId,
          ref.id,
          pageTreeIndex,
          options.signal,
        );
        if (!block) {
          if (options.failClosed !== false) {
            throw new SidecarError(
              "memory_not_found",
              "所选知识页已不存在或已被删除，请移除后重试。",
              404,
            );
          }
          continue;
        }
        blocks.push(block);
        continue;
      }

      const key = `${ref.bankId}\u0000${ref.id}`;
      const cached = this.#memoryCache.get(key);
      let resolved: {
        readonly type: string;
        readonly text: string;
        readonly context: string | null;
      } | null = cached && now - cached.at <= CACHE_TTL_MS ? cached : null;
      if (!resolved) {
        const fetched = await this.#hindsight.getMemory(ref.bankId, ref.id, options.signal);
        if (fetched) {
          this.#cacheMemory({
            bankId: ref.bankId,
            id: fetched.id,
            type: fetched.type,
            text: fetched.text,
            context: fetched.context,
          });
          resolved = fetched;
        }
      }
      if (!resolved) {
        if (options.failClosed !== false) {
          throw new SidecarError(
            "memory_not_found",
            "所选 Hindsight 记忆已不存在或已被删除，请移除后重试。",
            404,
          );
        }
        continue;
      }
      const contextLine = resolved.context ? `\n上下文：${resolved.context}` : "";
      blocks.push({
        category: "memory",
        bankId: ref.bankId,
        factType: resolved.type,
        text: resolved.text,
        context: resolved.context,
        heading: `[${factTypeLabel(resolved.type)} · ${ref.bankId}]`,
        body: `${resolved.text}${contextLine}`,
      });
    }

    return blocks;
  }

  async expandMentionBlocks(
    mentions: readonly MentionInput[],
    options: { readonly failClosed?: boolean; readonly signal?: AbortSignal } = {},
  ): Promise<readonly ExpandedMemoryMentionBlock[]> {
    const refs = mentions.map((mention) => decodeHindsightMentionItem(mention.itemId));
    if (refs.length === 0) {
      throw new SidecarError("invalid_mention_item", "未选择任何记忆。", 400);
    }
    const resolved = await this.#resolveSelections(refs, options);
    if (resolved.length === 0) {
      throw new SidecarError("memory_not_found", "选中的记忆不存在，请移除后重试。", 404);
    }

    const indexBlocks: ResolvedPageIndexBlock[] = [];
    const reflectBlocks: ResolvedReflectBlock[] = [];
    const memoryBlocks: (ResolvedMemoryBlock | ResolvedMentalModelFallbackBlock)[] = [];

    for (const block of resolved) {
      if (block.category === "page_index") {
        indexBlocks.push(block);
      } else if (block.category === "reflect") {
        reflectBlocks.push(block);
      } else {
        memoryBlocks.push(block);
      }
    }

    const out: ExpandedMemoryMentionBlock[] = [];
    if (indexBlocks.length > 0) {
      const indexBody = indexBlocks
        .map((block, index) => `${index + 1}. ${block.heading}\n${block.body}`)
        .join("\n\n");
      out.push({
        sourceId: "memory",
        delivery: "inline",
        filename: "hindsight-page-index.txt",
        text: truncateMentionText(
          buildHindsightMemoryInjection(indexBody),
          MENTION_MAX_TURN_CHARS,
          "\n…（记忆上下文已截断）",
        ),
      });
    }
    if (reflectBlocks.length > 0) {
      out.push({
        sourceId: "memory",
        delivery: "attachment",
        filename: "hindsight-reflect.md",
        text: truncateMentionText(
          formatReflectMarkdown(reflectBlocks),
          MENTION_MAX_TURN_CHARS,
          "\n\n…（反思内容已截断）",
        ),
      });
    }
    if (memoryBlocks.length > 0) {
      const onlyMentalModelFallback = memoryBlocks.every(
        (block) => block.category === "mental_model_fallback",
      );
      out.push({
        sourceId: "memory",
        delivery: "attachment",
        filename: onlyMentalModelFallback ? "hindsight-mental-model.md" : "hindsight-memories.md",
        text: truncateMentionText(
          formatMemoriesMarkdown(memoryBlocks, onlyMentalModelFallback ? "知识页正文" : "引用记忆"),
          MENTION_MAX_TURN_CHARS,
          "\n\n…（记忆内容已截断）",
        ),
      });
    }

    return out;
  }

  async expandMentions(
    mentions: readonly MentionInput[],
    options: { readonly failClosed?: boolean; readonly signal?: AbortSignal } = {},
  ): Promise<string> {
    const refs = mentions.map((mention) => decodeHindsightMentionItem(mention.itemId));
    if (refs.length === 0) {
      throw new SidecarError("invalid_mention_item", "未选择任何记忆。", 400);
    }
    const blocks = await this.#resolveSelections(refs, options);
    if (blocks.length === 0) {
      throw new SidecarError("memory_not_found", "选中的记忆不存在，请移除后重试。", 404);
    }

    const body = blocks
      .map((block, index) => `${index + 1}. ${block.heading}\n${block.body}`)
      .join("\n\n");
    return buildHindsightMemoryInjection(body);
  }
}
