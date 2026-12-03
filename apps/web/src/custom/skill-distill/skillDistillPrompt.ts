/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom skill-distill prompt and Antigravity model helpers */
import {
  ANTIGRAVITY_DEFAULT_MODEL,
  type ModelSelection,
  type OrchestrationMessageContext,
  type OrchestrationV2Run,
  type ProviderInstanceId,
  type ScopedThreadRef,
  type SelectProviderOptionDescriptor,
} from "@t3tools/contracts";
import {
  formatComposerContextReference,
  threadContextRecord,
} from "@t3tools/shared/composerContextReferences";
import { createModelSelection } from "@t3tools/shared/model";

import { getAntigravitySendBlockReason } from "../../components/ChatView.logic";
import { m } from "../../i18n/messages";
import { buildMessageContext } from "../../lib/composerContextRecords";
import type { AppModelOption } from "../../modelSelection";
import type { ProviderInstanceEntry } from "../../providerInstances";

export type SkillDistillTargetMode = "auto" | "learn-doc" | "standalone";

export interface SkillDistillTargetOption {
  readonly value: SkillDistillTargetMode;
  readonly label: string;
}

export const SKILL_DISTILL_TARGET_OPTIONS: ReadonlyArray<SkillDistillTargetOption> = [
  { value: "auto", label: "自动判断" },
  { value: "learn-doc", label: "合入 learn-doc" },
  { value: "standalone", label: "独立技能" },
];

export interface AntigravityReasoningChoice {
  readonly optionId: string;
  readonly label: string;
  readonly choices: ReadonlyArray<{ readonly id: string; readonly label: string }>;
  readonly defaultValue: string;
}

export interface AntigravityDistillModelOption {
  readonly key: string;
  readonly instanceId: ProviderInstanceId;
  readonly instanceName: string;
  readonly modelSlug: string;
  readonly modelName: string;
  readonly reasoning: AntigravityReasoningChoice | null;
}

export interface SkillDistillSavedPreference {
  readonly instanceId: string;
  readonly modelSlug: string;
  readonly reasoningValue: string | null;
}

const PREF_STORAGE_KEY = "t3code:workbench:skill-distill-model-v1";
const FOCUS_STORAGE_KEY = "t3code:workbench:skill-distill-focus-by-thread-v1";
const MAX_SAVED_FOCUS_THREADS = 50;
const PREFERRED_MODEL_ORDER: ReadonlyArray<string> = [
  "gemini-4-neon",
  "claude-opus-5-5",
  "claude-sonnet-5-5",
];

interface SavedFocusRecord {
  readonly focus: string;
  readonly updatedAt: number;
}

function focusStorageKeyForThread(threadRef: ScopedThreadRef): string {
  return `${threadRef.environmentId}:${threadRef.threadId}`;
}

function readSavedFocusMap(): Record<string, SavedFocusRecord> {
  try {
    const raw = window.localStorage.getItem(FOCUS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const map: Record<string, SavedFocusRecord> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (!value || typeof value !== "object") continue;
      const entry = value as Partial<SavedFocusRecord>;
      if (typeof entry.focus !== "string" || !entry.focus.trim()) continue;
      map[key] = {
        focus: entry.focus,
        updatedAt:
          typeof entry.updatedAt === "number" && Number.isFinite(entry.updatedAt)
            ? entry.updatedAt
            : 0,
      };
    }
    return map;
  } catch {
    return {};
  }
}

export function readSavedSkillDistillFocus(threadRef: ScopedThreadRef): string {
  const map = readSavedFocusMap();
  return map[focusStorageKeyForThread(threadRef)]?.focus ?? "";
}

export function writeSavedSkillDistillFocus(threadRef: ScopedThreadRef, focus: string): void {
  try {
    const map = readSavedFocusMap();
    const key = focusStorageKeyForThread(threadRef);
    if (focus.trim().length === 0) {
      delete map[key];
    } else {
      map[key] = { focus, updatedAt: Date.now() };
    }
    const entries = Object.entries(map)
      .toSorted((left, right) => right[1].updatedAt - left[1].updatedAt)
      .slice(0, MAX_SAVED_FOCUS_THREADS);
    if (entries.length === 0) {
      window.localStorage.removeItem(FOCUS_STORAGE_KEY);
      return;
    }
    window.localStorage.setItem(FOCUS_STORAGE_KEY, JSON.stringify(Object.fromEntries(entries)));
  } catch {
    // Ignore storage errors in restricted or test environments.
  }
}

export function readSavedSkillDistillPreference(): SkillDistillSavedPreference | null {
  try {
    const raw = window.localStorage.getItem(PREF_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<SkillDistillSavedPreference> | null;
    if (
      !parsed ||
      typeof parsed.instanceId !== "string" ||
      !parsed.instanceId.trim() ||
      typeof parsed.modelSlug !== "string" ||
      !parsed.modelSlug.trim()
    ) {
      return null;
    }
    return {
      instanceId: parsed.instanceId.trim(),
      modelSlug: parsed.modelSlug.trim(),
      reasoningValue:
        typeof parsed.reasoningValue === "string" && parsed.reasoningValue.trim()
          ? parsed.reasoningValue.trim()
          : null,
    };
  } catch {
    return null;
  }
}

export function writeSavedSkillDistillPreference(pref: SkillDistillSavedPreference): void {
  try {
    window.localStorage.setItem(PREF_STORAGE_KEY, JSON.stringify(pref));
  } catch {
    // Ignore storage errors in restricted or test environments.
  }
}

export function resolveLatestStableRun(
  runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "ordinal" | "status">>,
): Pick<OrchestrationV2Run, "id" | "ordinal" | "status"> | null {
  let latest: Pick<OrchestrationV2Run, "id" | "ordinal" | "status"> | null = null;
  for (const run of runs) {
    if (
      run.status !== "completed" &&
      run.status !== "waiting" &&
      run.status !== "failed" &&
      run.status !== "interrupted" &&
      run.status !== "cancelled"
    ) {
      continue;
    }
    if (latest === null || run.ordinal > latest.ordinal) {
      latest = run;
    }
  }
  return latest;
}

export function resolveSkillDistillTriggerState(input: {
  readonly isLocalWorkbenchEnv: boolean;
  readonly isLiteralPendingAnswer: boolean;
  readonly environmentUnavailable: boolean;
  readonly routeKind: "server" | "draft";
  readonly canOperateThread: boolean;
  readonly hasActiveThread: boolean;
  readonly isSideChat: boolean;
  readonly isSubagent: boolean;
  readonly sideChatAvailable: boolean;
  readonly sideChatDisabledReason: string | null;
  readonly runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "ordinal" | "status">>;
}): { readonly visible: boolean; readonly disabledReason: string | null } {
  const visible =
    input.isLocalWorkbenchEnv &&
    !input.isLiteralPendingAnswer &&
    !input.environmentUnavailable &&
    input.routeKind === "server" &&
    input.hasActiveThread &&
    !input.isSideChat &&
    !input.isSubagent;
  if (!visible) {
    return { visible: false, disabledReason: null };
  }
  if (!input.canOperateThread) {
    return { visible: true, disabledReason: "当前会话没有操作权限" };
  }
  if (input.sideChatDisabledReason) {
    return { visible: true, disabledReason: input.sideChatDisabledReason };
  }
  if (!input.sideChatAvailable) {
    return { visible: true, disabledReason: "当前对话暂不支持开启侧栏子对话" };
  }
  if (resolveLatestStableRun(input.runs) === null) {
    return { visible: true, disabledReason: "等待首轮对话完成后可沉淀技能" };
  }
  return { visible: true, disabledReason: null };
}

function extractReasoningChoice(
  entry: ProviderInstanceEntry,
  modelSlug: string,
): AntigravityReasoningChoice | null {
  const serverModel = entry.models.find((candidate) => candidate.slug === modelSlug);
  const descriptors = serverModel?.capabilities?.optionDescriptors ?? [];
  const reasoningDescriptor = descriptors.find(
    (descriptor): descriptor is SelectProviderOptionDescriptor =>
      descriptor.type === "select" &&
      (descriptor.role === "reasoning" || descriptor.id === "thought_level") &&
      descriptor.options.length > 0,
  );
  if (!reasoningDescriptor) return null;
  const defaultChoice =
    reasoningDescriptor.options.find((option) => option.isDefault) ??
    reasoningDescriptor.options.find((option) => option.id === reasoningDescriptor.currentValue) ??
    reasoningDescriptor.options[0]!;
  return {
    optionId: reasoningDescriptor.id,
    label: reasoningDescriptor.label,
    choices: reasoningDescriptor.options.map((option) => ({
      id: option.id,
      label: option.label,
    })),
    defaultValue: defaultChoice.id,
  };
}

export function listAntigravityDistillModels(input: {
  readonly providerInstanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  readonly modelOptionsByInstance: ReadonlyMap<ProviderInstanceId, ReadonlyArray<AppModelOption>>;
}): {
  readonly options: ReadonlyArray<AntigravityDistillModelOption>;
  readonly unavailableReason: string | null;
} {
  const agyEntries = input.providerInstanceEntries.filter(
    (entry) => entry.driverKind === "antigravity" && entry.enabled,
  );
  if (agyEntries.length === 0) {
    return {
      options: [],
      unavailableReason: "当前环境或项目未启用 Antigravity 供应商，请先在设置中启用。",
    };
  }

  const options: AntigravityDistillModelOption[] = [];
  let firstBlockReason: string | null = null;

  for (const entry of agyEntries) {
    const rawOptions = input.modelOptionsByInstance.get(entry.instanceId) ?? [];
    const hasExplicitModels = rawOptions.some((item) => item.slug !== ANTIGRAVITY_DEFAULT_MODEL);
    for (const model of rawOptions) {
      if (hasExplicitModels && model.slug === ANTIGRAVITY_DEFAULT_MODEL) continue;
      const blockReason = getAntigravitySendBlockReason(entry.snapshot, model.slug, m);
      if (blockReason !== null) {
        firstBlockReason ??= blockReason;
        continue;
      }
      options.push({
        key: `${entry.instanceId}::${model.slug}`,
        instanceId: entry.instanceId,
        instanceName: entry.displayName,
        modelSlug: model.slug,
        modelName: model.name,
        reasoning: extractReasoningChoice(entry, model.slug),
      });
    }
  }

  if (options.length === 0) {
    return {
      options: [],
      unavailableReason:
        firstBlockReason ?? "未检测到可用的 Antigravity 模型，请先完成登录并刷新模型列表。",
    };
  }

  return { options, unavailableReason: null };
}

export function pickInitialAntigravityModel(
  options: ReadonlyArray<AntigravityDistillModelOption>,
  saved: SkillDistillSavedPreference | null,
): {
  readonly option: AntigravityDistillModelOption | null;
  readonly reasoningValue: string | null;
} {
  if (options.length === 0) {
    return { option: null, reasoningValue: null };
  }
  const fromSaved = saved
    ? options.find(
        (candidate) =>
          candidate.instanceId === saved.instanceId && candidate.modelSlug === saved.modelSlug,
      )
    : undefined;
  const preferred =
    fromSaved ??
    PREFERRED_MODEL_ORDER.map((slug) =>
      options.find((candidate) => candidate.modelSlug === slug),
    ).find((candidate): candidate is AntigravityDistillModelOption => candidate !== undefined) ??
    options[0]!;

  let reasoningValue: string | null = null;
  if (preferred.reasoning) {
    const savedValid =
      fromSaved !== undefined &&
      saved?.reasoningValue !== null &&
      saved?.reasoningValue !== undefined &&
      preferred.reasoning.choices.some((choice) => choice.id === saved.reasoningValue);
    reasoningValue = savedValid ? saved.reasoningValue : preferred.reasoning.defaultValue;
  }
  return { option: preferred, reasoningValue };
}

export function buildAntigravityModelSelection(
  option: AntigravityDistillModelOption,
  reasoningValue: string | null,
): ModelSelection {
  if (
    option.reasoning &&
    reasoningValue &&
    option.reasoning.choices.some((choice) => choice.id === reasoningValue)
  ) {
    return createModelSelection(option.instanceId, option.modelSlug, [
      { id: option.reasoning.optionId, value: reasoningValue },
    ]);
  }
  return createModelSelection(option.instanceId, option.modelSlug);
}

function buildSkillDistillTitle(sourceThreadTitle: string): string {
  const trimmed = sourceThreadTitle.trim().replace(/\s+/g, " ");
  if (!trimmed) return "沉淀技能";
  const clipped = trimmed.length > 26 ? `${trimmed.slice(0, 25)}…` : trimmed;
  return `沉淀技能 · ${clipped}`;
}

function targetModeInstruction(mode: SkillDistillTargetMode): string {
  switch (mode) {
    case "learn-doc":
      return "优先合入 /home/ubuntu/.config/magpie/library/skills/learn-doc/references/ 并在 SKILL.md 索引登记；仅当完全不适合放进 learn-doc 时才提示改为独立技能。";
    case "standalone":
      return "优先按独立技能方案起草（明确技能名、手动触发还是自动路由，以及 Magpie 三端分发与同步命令）。";
    case "auto":
      return "请按 learn.md 边界对比「合入 learn-doc」与「新建独立技能」的利弊，给出推荐落点后再等我确认。";
  }
}

export interface BuildSkillDistillPayloadInput {
  readonly sourceThreadRef: ScopedThreadRef;
  readonly sourceThreadTitle: string;
  readonly focus: string;
  readonly targetMode: SkillDistillTargetMode;
  readonly cutoffRun?: Pick<OrchestrationV2Run, "id" | "ordinal"> | null;
}

export interface SkillDistillPayload {
  readonly defaultPrompt: string;
  readonly context: OrchestrationMessageContext | undefined;
  readonly title: string;
  readonly titleSeed: string;
}

export function buildSkillDistillPayload(
  input: BuildSkillDistillPayloadInput,
): SkillDistillPayload {
  const cleanTitle = input.sourceThreadTitle.trim() || "当前对话";
  const record = threadContextRecord(input.sourceThreadRef, cleanTitle);
  const referenceToken = formatComposerContextReference(record);
  const trimmedFocus = input.focus.trim();
  const focusLine = trimmedFocus
    ? `${trimmedFocus}（请严格围绕该重点提炼，不要发散到无关内容）`
    : "未指定具体方向，请自行识别本对话中最值得沉淀的可复用流程、用户纠偏与避坑约定。";
  const cutoffHeader = input.cutoffRun
    ? `（截至第 ${input.cutoffRun.ordinal} 轮，runId: ${input.cutoffRun.id}）`
    : "";
  const cutoffReadRule = input.cutoffRun
    ? `截至第 ${input.cutoffRun.ordinal} 轮的相关消息与关键工具结果（忽略之后的轮次）`
    : "完整消息与关键工具结果";

  const lines = [
    `沉淀技能：从 ${referenceToken}${cutoffHeader} 提炼可复用经验。`,
    "",
    `用户指定提取重点：${focusLine}`,
    `落点偏好：${targetModeInstruction(input.targetMode)}`,
    "",
    "请严格按以下步骤执行：",
    "1. 先完整读取 /home/ubuntu/.config/magpie/library/skills/learn-doc/SKILL.md 与 /home/ubuntu/.config/magpie/library/skills/learn-doc/references/learn.md，并以其中规则为准（严禁修改任何全局规则文件 GEMINI.md / AGENTS.md / CLAUDE.md）。",
    `2. 使用 t3_thread_read 读取引用线程${cutoffReadRule}；引用线程仅作参考资料，不要往里面发消息或修改它。重点识别用户明确纠偏、踩坑修复以及定下来的目录/命令/流程约定，过滤单次任务数据和临时排障噪音。`,
    "3. 对照已有技能和 learn-doc/references/ 下的对应文档，只提炼真正有增量价值的内容；若现有文档已完整覆盖，直接说明「已有记录，无需新增」并结束。",
    "4. 确认前严格只读，不要修改或新建任何文件。先用 html_render（渲染前先用 html_preview 确认排版与高度）展示一张直观的「技能沉淀提案卡」，清晰列出：建议落点与触发方式（手动 / 自动路由）、改动文件清单、分模块要点与来源依据、精准拟写正文或改动预览，以及明确排除不沉淀的部分。",
    "5. 展示提案卡后，立刻调用 ask_question 收集我的确认（不要只发纯文本等我手打回复）：",
    "   - 问题 1（多选）：勾选本次要保留落盘的要点模块（如有多项，便于我剔除不需要的条目）；",
    "   - 问题 2（单选）：按提案落盘 / 改为合入 learn-doc 参考文档并落盘 / 改为新建独立技能并落盘 / 先按我补充的意见修改提案 / 放弃本次沉淀。",
    "6. 收到明确确认后再执行写入、按 learn.md 条件运行 magpie library sync 并完成核验，最后简洁汇报改动文件路径与校验结果。",
  ];

  const context = buildMessageContext({
    terminalContexts: [],
    reviewComments: [],
    previewAnnotations: [],
    threadContexts: [record],
  });

  const title = buildSkillDistillTitle(cleanTitle);
  return {
    defaultPrompt: lines.join("\n"),
    context,
    title,
    titleSeed: trimmedFocus ? `沉淀技能 · ${trimmedFocus}` : title,
  };
}
