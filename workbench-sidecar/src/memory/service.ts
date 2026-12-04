import { randomUUID } from "node:crypto";

import { SidecarError } from "../errors.ts";
import type { Logger } from "../shared/logger.ts";
import { decodeMentionItem, encodeMentionItem, type MentionInput } from "../shared/mentions.ts";
import { isRecord } from "../util.ts";
import type { HindsightClient } from "./hindsightClient.ts";
import { buildHindsightMemoryInjection } from "./memoryPrompt.ts";
import {
  HINDSIGHT_BUDGETS,
  HINDSIGHT_FACT_TYPES,
  type HindsightBankConfigResponse,
  type HindsightBanksResponse,
  type HindsightBudget,
  type HindsightFactType,
  type HindsightReflectRequest,
  type HindsightReflectResponse,
  type HindsightSelectedItemRef,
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
  readonly text: string;
  readonly at: number;
}

interface ResolvedSelectionBlock {
  readonly heading: string;
  readonly body: string;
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

    const res = await this.#hindsight.reflect(
      {
        bankId,
        query,
        ...(input.budget !== undefined ? { budget: input.budget } : {}),
        ...(input.factTypes !== undefined ? { factTypes: input.factTypes } : {}),
      },
      signal,
    );

    const reflectId = randomUUID();
    this.#cacheReflect({
      reflectId,
      bankId,
      query,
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
    });

    return {
      reflectId,
      bankId,
      query,
      text: res.text,
      basedOn: res.basedOn,
      usage: res.usage,
      trace: res.trace,
    };
  }

  async #resolvePageBlock(
    bankId: string,
    id: string,
    signal?: AbortSignal,
  ): Promise<ResolvedSelectionBlock | null> {
    const preferMentalModel = id.startsWith("mm-");
    if (preferMentalModel) {
      const mm = await this.#hindsight.getMentalModel(bankId, id, signal);
      if (mm) {
        const body = mm.content.trim() || "(暂无正文)";
        return {
          heading: `[知识页 · ${mm.name} · ${bankId}]`,
          body,
        };
      }
      const page = await this.#hindsight.getPage(bankId, id, signal);
      if (page) {
        const body = page.body.trim() || page.markdown.trim() || "(暂无正文)";
        return {
          heading: `[知识页 · ${page.name} · ${bankId}]`,
          body,
        };
      }
      return null;
    }

    const page = await this.#hindsight.getPage(bankId, id, signal);
    if (page) {
      const body = page.body.trim() || page.markdown.trim() || "(暂无正文)";
      return {
        heading: `[知识页 · ${page.name} · ${bankId}]`,
        body,
      };
    }
    const mm = await this.#hindsight.getMentalModel(bankId, id, signal);
    if (mm) {
      const body = mm.content.trim() || "(暂无正文)";
      return {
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
        blocks.push({
          heading: `[反思 · ${ref.bankId}] 问题：${cached.query}`,
          body: cached.text,
        });
        continue;
      }

      if (ref.kind === "page") {
        const block = await this.#resolvePageBlock(ref.bankId, ref.id, options.signal);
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
        heading: `[${factTypeLabel(resolved.type)} · ${ref.bankId}]`,
        body: `${resolved.text}${contextLine}`,
      });
    }

    return blocks;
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
