import { SidecarError } from "../errors.ts";
import type { SerialQueue } from "../magpie.ts";
import { extractGeminiText } from "../shared/geminiClient.ts";
import type { Logger } from "../shared/logger.ts";
import { decodeMentionItem, encodeMentionItem, type MentionInput } from "../shared/mentions.ts";
import type { ModelService } from "../shared/modelService.ts";
import { isRecord } from "../util.ts";
import { combineMemoryRecall, splitRecallClauses } from "./recall.ts";
import {
  MAGPIE_MEMORY_KINDS,
  type MagpieMemoryItem,
  type MagpieMemoryKind,
  type MagpieMemoryOrigin,
  type MagpieMemoryProject,
  type MagpieMemoryStatus,
  type MemoryDraftResponse,
  type MemoryDraftTurn,
  type MemoryListResponse,
  type MemoryOptimizeResponse,
  type MemoryRecallResponse,
} from "./types.ts";

const MEMORY_CACHE_TTL_MS = 15_000;
const SEMANTIC_CACHE_TTL_MS = 30_000;
const MAX_OPTIMIZE_MEMORIES = 8;
const MAX_DRAFT_CONTEXT_CHARS = 8_000;
const MAX_SAVE_TEXT_CHARS = 4_000;
const MAX_SAVE_WHY_CHARS = 500;

export const MEMORY_KIND_LABELS: Record<MagpieMemoryKind, string> = {
  profile: "关于你",
  preference: "偏好",
  rule: "规则",
  fact: "事实",
  reference: "参考",
  procedure: "做法",
  episode: "决定",
};

export interface MagpieMemoryClientLike {
  get(pathname: string): Promise<unknown>;
  call(pathname: string, body: unknown): Promise<unknown>;
}

interface ParsedMemoryStore {
  readonly memories: readonly MagpieMemoryItem[];
  readonly projects: readonly MagpieMemoryProject[];
}

export function encodeMemoryMentionIds(memoryIds: readonly string[]): string {
  const unique = [...new Set(memoryIds.map((id) => id.trim()).filter(Boolean))];
  return encodeMentionItem("mm", { kind: "memories", memoryIds: unique });
}

function decodeMemoryMentionIds(itemId: string): string[] {
  return decodeMentionItem(itemId, "mm", (value) => {
    if (!isRecord(value)) return null;
    if (value.kind === "memory" && typeof value.memoryId === "string" && value.memoryId.trim()) {
      return [value.memoryId.trim()];
    }
    if (value.kind === "memories" && Array.isArray(value.memoryIds)) {
      const ids = value.memoryIds
        .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
        .map((entry) => entry.trim());
      return ids.length > 0 ? [...new Set(ids)] : null;
    }
    return null;
  });
}

function isMemoryKind(value: unknown): value is MagpieMemoryKind {
  return typeof value === "string" && (MAGPIE_MEMORY_KINDS as readonly string[]).includes(value);
}

function normalizeStatus(value: unknown): MagpieMemoryStatus {
  if (
    value === "active" ||
    value === "candidate" ||
    value === "archived" ||
    value === "superseded"
  ) {
    return value;
  }
  return "active";
}

function normalizeOrigin(value: unknown): MagpieMemoryOrigin {
  if (value === "user" || value === "agent" || value === "inferred") return value;
  return "inferred";
}

function normalizePath(value: string): string {
  const trimmed = value.trim().replace(/\/+$/u, "");
  return trimmed || "/";
}

function parseProjects(raw: unknown): MagpieMemoryProject[] {
  if (!isRecord(raw)) return [];
  const projects: MagpieMemoryProject[] = [];
  for (const [key, value] of Object.entries(raw)) {
    if (!key.trim()) continue;
    const record = isRecord(value) ? value : {};
    const name =
      typeof record.name === "string" && record.name.trim()
        ? record.name.trim()
        : key.replace(/^dir:/u, "").split("/").filter(Boolean).pop() || key;
    const roots: string[] = [];
    if (Array.isArray(record.roots)) {
      for (const root of record.roots) {
        if (typeof root === "string" && root.trim()) roots.push(normalizePath(root));
      }
    }
    if (typeof record.path === "string" && record.path.trim()) {
      roots.push(normalizePath(record.path));
    }
    if (roots.length === 0 && key.startsWith("dir:/")) {
      roots.push(normalizePath(key.slice(4)));
    }
    projects.push({
      key,
      name,
      roots: [...new Set(roots)],
    });
  }
  projects.sort((left, right) => left.name.localeCompare(right.name, "zh-CN"));
  return projects;
}

function formatScopeLabel(
  scope: string,
  projectsByKey: ReadonlyMap<string, MagpieMemoryProject>,
): string {
  if (scope === "global") return "全局";
  if (scope.startsWith("project:")) {
    const key = scope.slice("project:".length);
    const project = projectsByKey.get(key);
    if (project) return project.name;
    return key.replace(/^dir:/u, "").split("/").filter(Boolean).pop() || key;
  }
  if (scope.startsWith("agent:")) {
    return `仅 ${scope.slice("agent:".length)}`;
  }
  return scope || "全局";
}

export function matchProjectKeyForCwd(
  projects: readonly MagpieMemoryProject[],
  projectCwd: string | null | undefined,
): string | null {
  if (!projectCwd || !projectCwd.trim()) return null;
  const target = normalizePath(projectCwd);
  let bestKey: string | null = null;
  let bestLength = -1;
  for (const project of projects) {
    for (const root of project.roots) {
      if (target === root || (root !== "/" && target.startsWith(`${root}/`))) {
        if (root.length > bestLength) {
          bestLength = root.length;
          bestKey = project.key;
        }
      }
    }
  }
  return bestKey;
}

function parseMemoryView(raw: unknown): ParsedMemoryStore {
  if (!isRecord(raw)) {
    throw new SidecarError("magpie_invalid_response", "Magpie 记忆接口返回了无法识别的数据。", 502);
  }
  const projects = parseProjects(raw.projects);
  const projectsByKey = new Map(projects.map((project) => [project.key, project]));
  const rawList = Array.isArray(raw.memories) ? raw.memories : [];
  const memories: MagpieMemoryItem[] = [];

  for (const entry of rawList) {
    if (!isRecord(entry)) continue;
    const id = typeof entry.id === "string" ? entry.id.trim() : "";
    const text = typeof entry.text === "string" ? entry.text.trim() : "";
    if (!id || !text) continue;
    const scope =
      typeof entry.scope === "string" && entry.scope.trim() ? entry.scope.trim() : "global";
    const kind: MagpieMemoryKind = isMemoryKind(entry.kind) ? entry.kind : "fact";
    const tags = Array.isArray(entry.tags)
      ? entry.tags.filter((tag): tag is string => typeof tag === "string" && tag.trim().length > 0)
      : [];
    memories.push({
      id,
      text,
      kind,
      scope,
      scopeLabel: formatScopeLabel(scope, projectsByKey),
      tags,
      why: typeof entry.why === "string" ? entry.why.trim() : "",
      origin: normalizeOrigin(entry.origin),
      status: normalizeStatus(entry.status),
      pinned: entry.pinned === true,
      created: typeof entry.created === "string" ? entry.created : "",
      updated: typeof entry.updated === "string" ? entry.updated : "",
      edited: typeof entry.edited === "string" ? entry.edited : "",
    });
  }

  return { memories, projects };
}

function cleanFallbackText(text: string, maxChars = 600): string {
  const normalized = text
    .replace(/```[\s\S]*?```/gu, " [代码块] ")
    .replace(/\s+/gu, " ")
    .trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, maxChars - 1)}…`;
}

function parseJsonObject(text: string | null): Record<string, unknown> | null {
  if (!text) return null;
  const trimmed = text.trim();
  const unwrapped = trimmed.startsWith("```")
    ? trimmed.replace(/^```(?:json)?\s*/iu, "").replace(/\s*```$/u, "")
    : trimmed;
  try {
    const parsed: unknown = JSON.parse(unwrapped);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export class MemoryService {
  readonly #magpie: MagpieMemoryClientLike;
  readonly #magpieWrites: SerialQueue;
  readonly #model: Pick<ModelService, "generateContent">;
  readonly #logger: Logger;
  readonly #now: () => number;

  #memoryCache: { readonly at: number; readonly data: ParsedMemoryStore } | null = null;
  #semanticCache: { readonly at: number; readonly enabled: boolean } | null = null;

  constructor(options: {
    readonly magpie: MagpieMemoryClientLike;
    readonly magpieWrites: SerialQueue;
    readonly model: Pick<ModelService, "generateContent">;
    readonly logger: Logger;
    readonly now?: () => number;
  }) {
    this.#magpie = options.magpie;
    this.#magpieWrites = options.magpieWrites;
    this.#model = options.model;
    this.#logger = options.logger;
    this.#now = options.now ?? Date.now;
  }

  invalidateCache(): void {
    this.#memoryCache = null;
    this.#semanticCache = null;
  }

  async #loadStore(refresh = false): Promise<ParsedMemoryStore> {
    const now = this.#now();
    if (!refresh && this.#memoryCache && now - this.#memoryCache.at < MEMORY_CACHE_TTL_MS) {
      return this.#memoryCache.data;
    }
    const raw = await this.#magpie.get("/api/memory");
    const data = parseMemoryView(raw);
    this.#memoryCache = { at: now, data };
    return data;
  }

  async #isSemanticReady(refresh = false): Promise<boolean> {
    const now = this.#now();
    if (!refresh && this.#semanticCache && now - this.#semanticCache.at < SEMANTIC_CACHE_TTL_MS) {
      return this.#semanticCache.enabled;
    }
    try {
      const raw = await this.#magpie.get("/api/memory/semantic");
      const enabled =
        isRecord(raw) &&
        raw.on === true &&
        raw.installed === true &&
        raw.downloading !== true &&
        raw.reading !== true;
      this.#semanticCache = { at: now, enabled };
      return enabled;
    } catch {
      this.#semanticCache = { at: now, enabled: false };
      return false;
    }
  }

  async #rankClause(clause: string): Promise<string[]> {
    try {
      const raw = await this.#magpie.call("/api/memory/rank", {
        q: clause,
        status: "active",
      });
      if (!isRecord(raw) || !Array.isArray(raw.ids)) return [];
      return raw.ids.filter((id): id is string => typeof id === "string" && id.length > 0);
    } catch {
      return [];
    }
  }

  async list(
    options: {
      readonly projectCwd?: string | null;
      readonly includeAllStatuses?: boolean;
      readonly refresh?: boolean;
    } = {},
  ): Promise<MemoryListResponse> {
    const [store, semanticEnabled] = await Promise.all([
      this.#loadStore(options.refresh === true),
      this.#isSemanticReady(options.refresh === true),
    ]);
    const currentProjectKey = matchProjectKeyForCwd(store.projects, options.projectCwd);
    const filtered = options.includeAllStatuses
      ? store.memories
      : store.memories.filter((memory) => memory.status === "active");

    const sorted = [...filtered].sort((left, right) => {
      const tier = (scope: string) => {
        if (currentProjectKey && scope === `project:${currentProjectKey}`) return 3;
        if (scope === "global") return 2;
        return 1;
      };
      const tierDiff = tier(right.scope) - tier(left.scope);
      if (tierDiff !== 0) return tierDiff;
      if (left.pinned !== right.pinned) return left.pinned ? -1 : 1;
      return right.updated.localeCompare(left.updated);
    });

    return {
      memories: sorted,
      projects: store.projects,
      currentProjectKey,
      semanticEnabled,
    };
  }

  async recall(input: {
    readonly query: string;
    readonly projectCwd?: string | null;
    readonly limit?: number;
  }): Promise<MemoryRecallResponse> {
    const query = input.query.trim();
    if (query.length < 2) {
      return { candidates: [], currentProjectKey: null, semanticUsed: false };
    }
    const [store, semanticEnabled] = await Promise.all([
      this.#loadStore(false),
      this.#isSemanticReady(false),
    ]);
    const currentProjectKey = matchProjectKeyForCwd(store.projects, input.projectCwd);
    const clauses = splitRecallClauses(query);
    const semanticRanksByClause = new Map<string, readonly string[]>();

    let semanticUsed = false;
    if (semanticEnabled && clauses.length > 0) {
      const pairs = await Promise.all(
        clauses.map(async (clause) => [clause, await this.#rankClause(clause)] as const),
      );
      for (const [clause, ids] of pairs) {
        if (ids.length > 0) semanticUsed = true;
        semanticRanksByClause.set(clause, ids);
      }
    }

    const candidates = combineMemoryRecall({
      query,
      memories: store.memories,
      currentProjectKey,
      semanticRanksByClause,
      ...(input.limit !== undefined ? { limit: input.limit } : {}),
    });

    return { candidates, currentProjectKey, semanticUsed };
  }

  async expandMentions(
    mentions: readonly MentionInput[],
    options: { readonly failClosed?: boolean } = {},
  ): Promise<string> {
    const requestedIds: string[] = [];
    for (const mention of mentions) {
      for (const id of decodeMemoryMentionIds(mention.itemId)) {
        if (!requestedIds.includes(id)) requestedIds.push(id);
      }
    }
    if (requestedIds.length === 0) {
      throw new SidecarError("invalid_mention_item", "未选择任何记忆。", 400);
    }

    let store = await this.#loadStore(false);
    let byId = new Map(store.memories.map((memory) => [memory.id, memory]));
    if (requestedIds.some((id) => !byId.has(id))) {
      store = await this.#loadStore(true);
      byId = new Map(store.memories.map((memory) => [memory.id, memory]));
    }

    const resolved: MagpieMemoryItem[] = [];
    for (const id of requestedIds) {
      const memory = byId.get(id);
      if (!memory) {
        if (options.failClosed !== false) {
          throw new SidecarError(
            "memory_not_found",
            "所选记忆已不存在或已被删除，请移除后重试。",
            404,
          );
        }
        continue;
      }
      resolved.push(memory);
    }

    const lines: string[] = [
      "[t3code Magpie Memory]",
      "以下记忆已由用户在本轮发送前手动选定，请优先依据这些记忆执行，非必要不要再调用记忆搜索工具重复查询。",
      "",
    ];
    resolved.forEach((memory, index) => {
      const kindLabel = MEMORY_KIND_LABELS[memory.kind] ?? memory.kind;
      lines.push(`${index + 1}. [${kindLabel} · ${memory.scopeLabel}]`);
      lines.push(memory.text);
      if (memory.why) {
        lines.push(`背景：${memory.why}`);
      }
      lines.push("");
    });
    return lines.join("\n").trim();
  }

  async optimizePrompt(input: {
    readonly prompt: string;
    readonly memoryIds: readonly string[];
    readonly projectCwd?: string | null;
  }): Promise<MemoryOptimizeResponse> {
    const prompt = input.prompt.trim();
    if (!prompt) {
      throw new SidecarError("invalid_request", "请先输入提示词内容。", 400);
    }
    const ids = [...new Set(input.memoryIds.map((id) => id.trim()).filter(Boolean))].slice(
      0,
      MAX_OPTIMIZE_MEMORIES,
    );
    if (ids.length === 0) {
      throw new SidecarError("invalid_request", "请先选择至少一条记忆。", 400);
    }

    let store = await this.#loadStore(false);
    let byId = new Map(store.memories.map((memory) => [memory.id, memory]));
    if (ids.some((id) => !byId.has(id))) {
      store = await this.#loadStore(true);
      byId = new Map(store.memories.map((memory) => [memory.id, memory]));
    }
    const memories = ids
      .map((id) => byId.get(id))
      .filter((entry): entry is MagpieMemoryItem => entry !== undefined);
    if (memories.length === 0) {
      throw new SidecarError("memory_not_found", "选中的记忆不存在，请刷新后重试。", 404);
    }

    const memoryBlock = memories
      .map((memory, index) => {
        const kindLabel = MEMORY_KIND_LABELS[memory.kind] ?? memory.kind;
        const whyPart = memory.why ? `\n背景：${memory.why}` : "";
        return `${index + 1}. [${kindLabel} · ${memory.scopeLabel}]\n${memory.text}${whyPart}`;
      })
      .join("\n\n");

    const response = await this.#model.generateContent({
      systemInstruction: [
        "你是提示词融合优化助手。用户写了一段简短提示词，并手动勾选了若干条 Magpie 记忆，请你把选中的记忆准确融合进用户的原始提示词中，使主模型无需再调用记忆工具就能直接执行。",
        "严格约束：",
        "1. 只依据用户选中的记忆补全步骤、补充背景或替换占位指代（例如把「我的名字」直接替换为记忆里的姓名）。",
        "2. 严格保留用户的原始目标、约束和语言风格，不要凭空添加未要求的任务，不要编造未在选定记忆中出现的事实。",
        "3. 如果选定记忆包含具体步骤、主机名、路径、命令口径或汇报字段，必须完整保留，不得删减或篡改。",
        "4. 如果某条选中记忆与原提示词无关，可作为简短补充要求附在末尾或忽略，不得喧宾夺主。",
        "5. 只输出 JSON，不要包含 Markdown 代码块之外的多余解释。",
      ].join("\n"),
      prompt: `用户原始提示词：\n${prompt}\n\n用户手动选定的记忆：\n${memoryBlock}`,
      temperature: 0.1,
      maxOutputTokens: 2048,
      responseSchema: {
        type: "OBJECT",
        properties: {
          optimizedPrompt: { type: "STRING" },
          notes: { type: "STRING" },
        },
        required: ["optimizedPrompt"],
      },
    });

    const parsed = parseJsonObject(extractGeminiText(response));
    const optimizedPrompt =
      typeof parsed?.optimizedPrompt === "string" ? parsed.optimizedPrompt.trim() : "";
    if (!optimizedPrompt) {
      throw new SidecarError(
        "gemini_invalid_response",
        "模型未返回有效的优化提示词，请重试。",
        502,
      );
    }
    const notes =
      typeof parsed?.notes === "string" && parsed.notes.trim() ? parsed.notes.trim() : null;
    return { optimizedPrompt, notes };
  }

  async draftFromConversation(input: {
    readonly turns: readonly MemoryDraftTurn[];
    readonly targetText: string;
    readonly mode?: "conversation" | "single";
    readonly projectCwd?: string | null;
  }): Promise<MemoryDraftResponse> {
    const targetText = input.targetText.trim();
    if (!targetText) {
      throw new SidecarError("invalid_request", "目标消息内容为空。", 400);
    }
    const mode = input.mode === "single" ? "single" : "conversation";
    const store = await this.#loadStore(false).catch(() => ({
      memories: [] as MagpieMemoryItem[],
      projects: [] as MagpieMemoryProject[],
    }));
    const currentProjectKey = matchProjectKeyForCwd(store.projects, input.projectCwd);
    const defaultScope = currentProjectKey ? `project:${currentProjectKey}` : "global";

    // Build bounded context text from recent turns
    const usableTurns =
      mode === "single"
        ? [{ role: "assistant" as const, text: targetText }]
        : input.turns.length > 0
          ? input.turns
          : [{ role: "assistant" as const, text: targetText }];

    const formattedTurns: string[] = [];
    let budget = MAX_DRAFT_CONTEXT_CHARS;
    for (let index = usableTurns.length - 1; index >= 0 && budget > 0; index -= 1) {
      const turn = usableTurns[index]!;
      const label = turn.role === "user" ? "用户" : "助手";
      const piece = turn.text.trim().slice(0, Math.min(2_600, budget));
      if (!piece) continue;
      formattedTurns.unshift(`[${label}]\n${piece}`);
      budget -= piece.length;
    }
    const conversationText = formattedTurns.join("\n\n");

    // Find similar active memories for dedupe hint (keyword-only, fast & local)
    const similaritySeed = [
      ...usableTurns
        .filter((turn) => turn.role === "user")
        .slice(-2)
        .map((turn) => turn.text.trim().slice(0, 120)),
      targetText.slice(0, 200),
    ]
      .filter(Boolean)
      .join("，");
    const similarCandidates = combineMemoryRecall({
      query: similaritySeed,
      memories: store.memories,
      currentProjectKey,
      semanticRanksByClause: new Map(),
      limit: 3,
    })
      .filter((candidate) => candidate.matchKind === "keyword")
      .map((candidate) => candidate.memory);

    const alreadyKnownText =
      similarCandidates.length > 0
        ? similarCandidates
            .map(
              (memory) =>
                `- [${memory.kind} · ${memory.scopeLabel}] ${memory.text}${memory.why ? ` (原因: ${memory.why})` : ""}`,
            )
            .join("\n")
        : "（无明显重复记忆）";

    const currentProjectName = currentProjectKey
      ? (store.projects.find((project) => project.key === currentProjectKey)?.name ??
        currentProjectKey)
      : null;

    const fallbackResponse = (error: string | null): MemoryDraftResponse => ({
      text: cleanFallbackText(targetText),
      kind: "procedure",
      scope: defaultScope,
      why: "",
      fallback: true,
      error,
      similarMemories: similarCandidates,
    });

    try {
      const response = await this.#model.generateContent({
        systemInstruction: [
          "你是 Magpie 记忆提炼助手。用户在一次编程助手对话后点击了「记住」，请你把这段内容提炼成 1 条可在未来对话中复用的高质量记忆。",
          "类型定义严格对齐 Magpie：",
          "- profile: 关于用户本人的长期信息（姓名、角色、署名、常用语言等）",
          "- preference: 用户的偏好与表达习惯",
          "- rule: 从纠偏中总结出的明确规则及原因",
          "- fact: 代码里看不出来的项目或环境事实（部署主机、服务地址、约束）",
          "- reference: 资源或文档的位置（链接、目录、面板地址）",
          "- procedure: 经过验证可重复使用的工作流或排查步骤（保留关键触发词、主机/路径/命令口径和汇报要求，剥离本次一次性运行输出数据）",
          "- episode: 已经定下来的重要决定及原因",
          "要求：",
          "1. 只输出 1 条最核心、最值得长期复用的记忆；保留用户常用来呼出它的关键词（如 cron、进度、名字、署名等）。",
          "2. 严禁记录密钥、Token、密码、一次性日志结果或代码里显而易见的细节。",
          '3. scope 只能返回 "global" 或 "project"：跨项目通用的个人偏好/身份/通用流程选 "global"，仅适用当前仓库的选 "project"。',
          "4. 用中文输出（专有名词和命令保持原文），只返回 JSON。",
        ].join("\n"),
        prompt: [
          currentProjectName ? `当前项目：${currentProjectName}` : "当前项目：未绑定项目",
          `提炼模式：${mode === "single" ? "仅基于当前选定的一条消息" : "结合前几轮用户纠偏与最终跑通的步骤"}`,
          "",
          "库里已有的相近记忆（供去重参考）：",
          alreadyKnownText,
          "",
          "对话内容：",
          conversationText,
        ].join("\n"),
        temperature: 0.1,
        maxOutputTokens: 1024,
        responseSchema: {
          type: "OBJECT",
          properties: {
            text: { type: "STRING" },
            kind: {
              type: "STRING",
              enum: [...MAGPIE_MEMORY_KINDS],
            },
            scope: {
              type: "STRING",
              enum: ["global", "project"],
            },
            why: { type: "STRING" },
          },
          required: ["text", "kind", "scope"],
        },
      });

      const parsed = parseJsonObject(extractGeminiText(response));
      const draftedText = typeof parsed?.text === "string" ? parsed.text.trim() : "";
      if (!draftedText) {
        return fallbackResponse("模型未返回有效草案，已填入精简原文。");
      }
      const kind: MagpieMemoryKind = isMemoryKind(parsed?.kind) ? parsed.kind : "procedure";
      const scope =
        parsed?.scope === "project" && currentProjectKey
          ? `project:${currentProjectKey}`
          : "global";
      const why =
        typeof parsed?.why === "string" ? parsed.why.trim().slice(0, MAX_SAVE_WHY_CHARS) : "";

      return {
        text: draftedText.slice(0, MAX_SAVE_TEXT_CHARS),
        kind,
        scope,
        why,
        fallback: false,
        error: null,
        similarMemories: similarCandidates,
      };
    } catch (error) {
      const reason =
        error instanceof SidecarError
          ? error.message
          : "提炼失败，已填入精简原文，可手动修改保存。";
      void this.#logger
        .warn("memory_draft_fallback", {
          errorCode: error instanceof SidecarError ? error.code : "unknown",
        })
        .catch(() => undefined);
      return fallbackResponse(reason);
    }
  }

  async saveMemory(input: {
    readonly id?: string | null;
    readonly text: string;
    readonly kind: MagpieMemoryKind;
    readonly scope: string;
    readonly why?: string | null;
    readonly tags?: readonly string[];
  }): Promise<{ readonly memory: MagpieMemoryItem; readonly updated: boolean }> {
    const text = input.text.trim();
    if (!text) {
      throw new SidecarError("invalid_request", "记忆正文不能为空。", 400);
    }
    if (text.length > MAX_SAVE_TEXT_CHARS) {
      throw new SidecarError(
        "invalid_request",
        `记忆正文不能超过 ${MAX_SAVE_TEXT_CHARS} 字。`,
        400,
      );
    }
    if (!isMemoryKind(input.kind)) {
      throw new SidecarError("invalid_request", "无效的记忆类型。", 400);
    }
    const scope = input.scope.trim() || "global";
    if (scope !== "global" && !scope.startsWith("project:") && !scope.startsWith("agent:")) {
      throw new SidecarError("invalid_request", "无效的适用范围。", 400);
    }
    const why = (input.why ?? "").trim().slice(0, MAX_SAVE_WHY_CHARS);
    const id = input.id?.trim() || null;
    const tags = (input.tags ?? []).map((tag) => tag.trim()).filter(Boolean);

    const payload: Record<string, unknown> = {
      ...(id ? { id } : {}),
      text,
      kind: input.kind,
      scope,
      why,
      tags,
    };

    const result = await this.#magpieWrites.run(async () => {
      const raw = await this.#magpie.call("/api/memory", payload);
      this.invalidateCache();
      const parsed = parseMemoryView(raw);
      this.#memoryCache = { at: this.#now(), data: parsed };
      const saved =
        (id ? parsed.memories.find((memory) => memory.id === id) : undefined) ??
        parsed.memories
          .filter((memory) => memory.text === text && memory.scope === scope)
          .sort((left, right) => right.updated.localeCompare(left.updated))[0] ??
        parsed.memories[0];
      if (!saved) {
        throw new SidecarError(
          "magpie_save_failed",
          "已写入 Magpie，但未在响应中找到该记忆。",
          502,
        );
      }
      return saved;
    });

    return { memory: result, updated: id !== null };
  }
}
