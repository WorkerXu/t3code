import { randomUUID } from "node:crypto";

import { SidecarError } from "../errors.ts";
import { extractGeminiText } from "../shared/geminiClient.ts";
import type { Logger } from "../shared/logger.ts";
import { decodeMentionItem, encodeMentionItem, type MentionInput } from "../shared/mentions.ts";
import type { ModelService } from "../shared/modelService.ts";
import { isRecord } from "../util.ts";
import type { HindsightClient } from "./hindsightClient.ts";
import { buildHindsightMemoryInjection, buildPluginReflectQuery } from "./reflectPrompt.ts";
import {
  HINDSIGHT_BUDGETS,
  HINDSIGHT_FACT_TYPES,
  HINDSIGHT_TAGS_MATCH_MODES,
  type HindsightBankConfigResponse,
  type HindsightBanksResponse,
  type HindsightBudget,
  type HindsightFactType,
  type HindsightRecallRequest,
  type HindsightRecallResponse,
  type HindsightReflectRequest,
  type HindsightReflectResponse,
  type HindsightSelectedItemRef,
  type HindsightTagsMatch,
  type MemoryOptimizeResponse,
} from "./types.ts";

const CACHE_TTL_MS = 4 * 60 * 60_000;
const MAX_MEMORY_CACHE = 2000;
const MAX_REFLECT_CACHE = 64;
const MAX_OPTIMIZE_CONTEXT_CHARS = 32_000;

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

interface CachedMentalModelEntry {
  readonly bankId: string;
  readonly id: string;
  readonly text: string;
  readonly context: string | null;
  readonly at: number;
}

interface CachedDirectiveEntry {
  readonly bankId: string;
  readonly id: string;
  readonly name: string;
  readonly content: string;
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

function parseJsonResponse(raw: string): Record<string, unknown> {
  const trimmed = raw.trim();
  const unwrapped = trimmed.replace(/^```(?:json)?\s*/iu, "").replace(/\s*```$/u, "");
  let parsed: unknown;
  try {
    parsed = JSON.parse(unwrapped);
  } catch {
    const start = unwrapped.indexOf("{");
    const end = unwrapped.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        parsed = JSON.parse(unwrapped.slice(start, end + 1));
      } catch {
        throw new SidecarError("provider_failed", "模型返回的内容不是合法 JSON，请重试。", 502);
      }
    } else {
      throw new SidecarError("provider_failed", "模型返回的内容不是合法 JSON，请重试。", 502);
    }
  }
  if (!isRecord(parsed)) {
    throw new SidecarError("provider_failed", "模型返回的 JSON 结构无效，请重试。", 502);
  }
  return parsed;
}

export function encodeHindsightMentionItem(ref: HindsightSelectedItemRef): string {
  if (ref.kind === "reflect") {
    return encodeMentionItem("hm", { t: "r", b: ref.bankId, id: ref.reflectId });
  }
  const t = ref.kind === "memory" ? "m" : ref.kind === "mental_model" ? "mm" : "d";
  return encodeMentionItem("hm", { t, b: ref.bankId, id: ref.id });
}

function decodeHindsightMentionItem(itemId: string): HindsightSelectedItemRef {
  return decodeMentionItem<HindsightSelectedItemRef>(itemId, "hm", (value) => {
    if (!isRecord(value)) return null;
    const type = value.t;
    const bankId = typeof value.b === "string" && value.b.trim() ? value.b.trim() : "";
    const id = typeof value.id === "string" && value.id.trim() ? value.id.trim() : "";
    if (!bankId || !id) return null;
    if (type === "m") return { kind: "memory", bankId, id };
    if (type === "r") return { kind: "reflect", bankId, reflectId: id };
    if (type === "mm") return { kind: "mental_model", bankId, id };
    if (type === "d") return { kind: "directive", bankId, id };
    return null;
  });
}

function dedupeRefs(refs: readonly HindsightSelectedItemRef[]): HindsightSelectedItemRef[] {
  const seen = new Set<string>();
  const out: HindsightSelectedItemRef[] = [];
  for (const ref of refs) {
    const key =
      ref.kind === "reflect"
        ? `r:${ref.bankId}:${ref.reflectId}`
        : `${ref.kind}:${ref.bankId}:${ref.id}`;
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
  return (
    typeof value === "string" && (HINDSIGHT_TAGS_MATCH_MODES as readonly string[]).includes(value)
  );
}

export interface MemoryServiceOptions {
  readonly hindsight: HindsightClient;
  readonly model: Pick<ModelService, "generateContent">;
  readonly logger: Logger;
  readonly now?: () => number;
}

export class MemoryService {
  readonly #hindsight: HindsightClient;
  readonly #model: Pick<ModelService, "generateContent">;
  readonly #logger: Logger;
  readonly #now: () => number;

  readonly #memoryCache = new Map<string, CachedMemoryEntry>();
  readonly #mentalModelCache = new Map<string, CachedMentalModelEntry>();
  readonly #directiveCache = new Map<string, CachedDirectiveEntry>();
  readonly #reflectCache = new Map<string, CachedReflectEntry>();

  constructor(options: MemoryServiceOptions) {
    this.#hindsight = options.hindsight;
    this.#model = options.model;
    this.#logger = options.logger;
    this.#now = options.now ?? Date.now;
  }

  #cacheMemory(entry: Omit<CachedMemoryEntry, "at">): void {
    const key = `${entry.bankId}\u0000${entry.id}`;
    this.#memoryCache.delete(key);
    this.#memoryCache.set(key, { ...entry, at: this.#now() });
    trimMapToLimit(this.#memoryCache, MAX_MEMORY_CACHE);
  }

  #cacheMentalModel(entry: Omit<CachedMentalModelEntry, "at">): void {
    const key = `${entry.bankId}\u0000${entry.id}`;
    this.#mentalModelCache.delete(key);
    this.#mentalModelCache.set(key, { ...entry, at: this.#now() });
    trimMapToLimit(this.#mentalModelCache, MAX_MEMORY_CACHE);
  }

  #cacheDirective(entry: Omit<CachedDirectiveEntry, "at">): void {
    const key = `${entry.bankId}\u0000${entry.id}`;
    this.#directiveCache.delete(key);
    this.#directiveCache.set(key, { ...entry, at: this.#now() });
    trimMapToLimit(this.#directiveCache, MAX_MEMORY_CACHE);
  }

  #cacheReflect(entry: Omit<CachedReflectEntry, "at">): void {
    this.#reflectCache.delete(entry.reflectId);
    this.#reflectCache.set(entry.reflectId, { ...entry, at: this.#now() });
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

  async recall(
    input: HindsightRecallRequest,
    signal?: AbortSignal,
  ): Promise<HindsightRecallResponse> {
    const bankId = input.bankId.trim();
    if (!bankId) {
      throw new SidecarError("invalid_request", "请先选择一个 Hindsight 记忆库。", 400);
    }
    const query = input.query.trim();
    if (!query) {
      throw new SidecarError("invalid_request", "请输入要召回的内容。", 400);
    }
    if (input.types !== undefined && input.types.length === 0) {
      throw new SidecarError("invalid_request", "请至少选择一种事实类型。", 400);
    }
    if (input.temporalWindow && input.temporalWindow.end < input.temporalWindow.start) {
      throw new SidecarError("invalid_request", "时间范围无效：结束时间不能早于开始时间。", 400);
    }

    const res = await this.#hindsight.recall({ ...input, bankId, query }, signal);
    for (const item of res.results) {
      this.#cacheMemory({
        bankId: item.bankId,
        id: item.id,
        type: item.type,
        text: item.text,
        context: item.context,
      });
    }
    return {
      bankId,
      query,
      results: res.results,
      entitiesCount: res.entitiesCount,
      chunksCount: res.chunksCount,
    };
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
      throw new SidecarError("invalid_request", "请输入要反思的内容。", 400);
    }
    const usePluginPrompt = input.usePluginPrompt !== false;
    const budget = input.budget ?? "low";
    const effectiveQuery = usePluginPrompt ? buildPluginReflectQuery(query) : query;

    const res = await this.#hindsight.reflect(
      {
        ...input,
        bankId,
        query,
        budget,
        effectiveQuery,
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
    for (const memory of res.basedOn.memories) {
      this.#cacheMemory({
        bankId: memory.bankId,
        id: memory.id,
        type: memory.type,
        text: memory.text,
        context: memory.context,
      });
    }
    for (const model of res.basedOn.mentalModels) {
      this.#cacheMentalModel({
        bankId: model.bankId,
        id: model.id,
        text: model.text,
        context: model.context,
      });
    }
    for (const directive of res.basedOn.directives) {
      this.#cacheDirective({
        bankId: directive.bankId,
        id: directive.id,
        name: directive.name,
        content: directive.content,
      });
    }

    return {
      reflectId,
      bankId,
      query,
      usedPluginPrompt: usePluginPrompt,
      budget,
      text: res.text,
      basedOn: res.basedOn,
      toolCalls: res.toolCalls,
      usage: res.usage,
    };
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
        const cached = this.#reflectCache.get(ref.reflectId);
        if (!cached || now - cached.at > CACHE_TTL_MS || cached.bankId !== ref.bankId) {
          if (options.failClosed !== false) {
            throw new SidecarError(
              "reflect_expired",
              "选中的 Reflect 反思结果已过期（可能因 Sidecar 重启），请重新反思或移除后重试。",
              404,
            );
          }
          continue;
        }
        blocks.push({
          heading: `[Reflect 反思 · ${cached.bankId}]`,
          body: cached.text,
        });
        continue;
      }

      if (ref.kind === "memory") {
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
        continue;
      }

      if (ref.kind === "mental_model") {
        const key = `${ref.bankId}\u0000${ref.id}`;
        const cached = this.#mentalModelCache.get(key);
        let text: string | null = cached && now - cached.at <= CACHE_TTL_MS ? cached.text : null;
        if (!text) {
          const fetched = await this.#hindsight.getMentalModel(ref.bankId, ref.id, options.signal);
          if (fetched) {
            this.#cacheMentalModel({
              bankId: ref.bankId,
              id: fetched.id,
              text: fetched.content,
              context: fetched.name,
            });
            text = fetched.content;
          }
        }
        if (!text) {
          if (options.failClosed !== false) {
            throw new SidecarError("memory_not_found", "所选心智模型已不存在，请移除后重试。", 404);
          }
          continue;
        }
        blocks.push({
          heading: `[心智模型 · ${ref.bankId}]`,
          body: text,
        });
        continue;
      }

      if (ref.kind === "directive") {
        const key = `${ref.bankId}\u0000${ref.id}`;
        const cached = this.#directiveCache.get(key);
        let resolved: { readonly name: string; readonly content: string } | null =
          cached && now - cached.at <= CACHE_TTL_MS ? cached : null;
        if (!resolved) {
          const fetched = await this.#hindsight.getDirective(ref.bankId, ref.id, options.signal);
          if (fetched) {
            this.#cacheDirective({
              bankId: ref.bankId,
              id: fetched.id,
              name: fetched.name,
              content: fetched.content,
            });
            resolved = fetched;
          }
        }
        if (!resolved) {
          if (options.failClosed !== false) {
            throw new SidecarError("memory_not_found", "所选指令已不存在，请移除后重试。", 404);
          }
          continue;
        }
        blocks.push({
          heading: `[指令 · ${resolved.name} · ${ref.bankId}]`,
          body: resolved.content,
        });
      }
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

  async optimizePrompt(
    input: {
      readonly prompt: string;
      readonly items: readonly HindsightSelectedItemRef[];
    },
    signal?: AbortSignal,
  ): Promise<MemoryOptimizeResponse> {
    const prompt = input.prompt.trim();
    if (!prompt) {
      throw new SidecarError("invalid_request", "请先输入提示词内容。", 400);
    }
    if (input.items.length === 0) {
      throw new SidecarError("invalid_request", "请先选择至少一条记忆或反思结论。", 400);
    }

    const blocks = await this.#resolveSelections(input.items, { failClosed: true, signal });
    if (blocks.length === 0) {
      throw new SidecarError("memory_not_found", "选中的记忆不存在，请刷新后重试。", 404);
    }

    const memoryBlock = blocks
      .map((block, index) => `${index + 1}. ${block.heading}\n${block.body}`)
      .join("\n\n");
    if (memoryBlock.length > MAX_OPTIMIZE_CONTEXT_CHARS) {
      throw new SidecarError(
        "context_too_large",
        `选中的记忆总长度（${memoryBlock.length} 字）超出单次提示词融合上限（${MAX_OPTIMIZE_CONTEXT_CHARS} 字），请取消部分条目或直接作为附件发送。`,
        400,
      );
    }

    const response = await this.#model.generateContent({
      systemInstruction: [
        "你是提示词融合优化助手。用户写了一段提示词，并手动勾选了若干条来自 Hindsight 记忆库的记忆或反思结论，请你把其中与当前任务相关的背景、约束和决策准确融合进用户的原始提示词中，让指令更清晰完整。",
        "严格约束：",
        "1. 只依据用户选中的记忆补全步骤、补充背景或替换占位指代，不要编造未在选定内容中出现的事实。",
        "2. 严格保留用户的原始目标、约束和语言风格，不要凭空添加未要求的任务。",
        "3. 如果选定内容包含具体步骤、主机名、路径、命令口径、字面值或汇报字段，必须完整保留，不得删减或篡改。",
        "4. 不要添加「不要调用记忆工具」或限制后续查询记忆的指令。",
        "5. 只输出 JSON，不要包含 Markdown 代码块之外的多余解释。",
      ].join("\n"),
      prompt: `用户原始提示词：\n${prompt}\n\n用户选定的 Hindsight 记忆与反思内容：\n${memoryBlock}`,
      temperature: 0.1,
      maxOutputTokens: 4096,
      responseSchema: {
        type: "OBJECT",
        properties: {
          optimizedPrompt: { type: "STRING" },
          notes: { type: "STRING" },
        },
        required: ["optimizedPrompt"],
      },
    });

    const rawText = extractGeminiText(response);
    if (!rawText) {
      throw new SidecarError("provider_failed", "模型未返回优化结果，请重试。", 502);
    }
    const parsed = parseJsonResponse(rawText);
    const optimizedPrompt =
      typeof parsed.optimizedPrompt === "string" ? parsed.optimizedPrompt.trim() : "";
    if (!optimizedPrompt) {
      throw new SidecarError("provider_failed", "模型返回的优化提示词为空，请重试。", 502);
    }
    const notes =
      typeof parsed.notes === "string" && parsed.notes.trim().length > 0
        ? parsed.notes.trim()
        : null;
    this.#logger.debug("memory.optimize.done", {
      selectedCount: blocks.length,
      promptChars: prompt.length,
      optimizedChars: optimizedPrompt.length,
    });
    return { optimizedPrompt, notes };
  }
}
