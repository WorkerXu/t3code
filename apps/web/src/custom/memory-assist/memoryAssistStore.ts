/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom workbench Hindsight memory labels and errors */
import { create } from "zustand";

import {
  WorkbenchApiError,
  fetchMemoryBankConfig,
  fetchMemoryBanks,
  recallHindsightMemories,
  reflectHindsightMemories,
  type HindsightBankInfoData,
  type HindsightBudget,
  type HindsightFactType,
  type HindsightRecallItemData,
  type HindsightRecallResponseData,
  type HindsightReflectBasedOnDirectiveData,
  type HindsightReflectBasedOnMemoryData,
  type HindsightReflectBasedOnMentalModelData,
  type HindsightReflectResponseData,
  type HindsightSelectedItemRefData,
  type HindsightTagsMatch,
} from "../workbench/api";

export const MIN_RECALL_TRIGGER_CHARS = 2;
export const MEMORY_PREFS_STORAGE_KEY = "t3code:workbench:hindsight-memory-prefs-v1";

export type HindsightMatchMode = "recall" | "reflect";

export interface HindsightRecallParams {
  readonly types: readonly HindsightFactType[];
  readonly budget: HindsightBudget;
  readonly maxTokens: number;
  readonly queryTimestamp: string;
  readonly includeChunks: boolean;
  readonly includeEntities: boolean;
  readonly preferObservations: boolean | null;
  readonly tags: string;
  readonly tagsMatch: HindsightTagsMatch;
  readonly windowStart: string;
  readonly windowEnd: string;
}

export interface HindsightReflectParams {
  readonly budget: HindsightBudget;
  readonly factTypes: readonly HindsightFactType[];
  readonly usePluginPrompt: boolean;
  readonly maxTokens: number;
  readonly includeFacts: boolean;
  readonly includeToolCalls: boolean;
  readonly tags: string;
  readonly tagsMatch: HindsightTagsMatch;
  readonly excludeMentalModels: boolean;
  readonly excludeMentalModelIds: string;
}

export interface HindsightMemoryPrefs {
  readonly mode: HindsightMatchMode;
  readonly bankId: string | null;
  readonly recall: HindsightRecallParams;
  readonly reflect: HindsightReflectParams;
}

const DEFAULT_RECALL_PARAMS: HindsightRecallParams = {
  types: ["world", "experience", "observation"],
  budget: "mid",
  maxTokens: 4096,
  queryTimestamp: "",
  includeChunks: false,
  includeEntities: true,
  preferObservations: null,
  tags: "",
  tagsMatch: "any",
  windowStart: "",
  windowEnd: "",
};

const DEFAULT_REFLECT_PARAMS: HindsightReflectParams = {
  budget: "low",
  factTypes: [],
  usePluginPrompt: true,
  maxTokens: 4096,
  includeFacts: true,
  includeToolCalls: true,
  tags: "",
  tagsMatch: "any",
  excludeMentalModels: false,
  excludeMentalModelIds: "",
};

export const DEFAULT_MEMORY_PREFS: HindsightMemoryPrefs = {
  mode: "recall",
  bankId: null,
  recall: DEFAULT_RECALL_PARAMS,
  reflect: DEFAULT_REFLECT_PARAMS,
};

export const HINDSIGHT_FACT_TYPE_LABELS: Readonly<Record<string, string>> = {
  world: "世界",
  experience: "经历",
  observation: "观察",
};

export const HINDSIGHT_BUDGET_LABELS: Readonly<Record<HindsightBudget, string>> = {
  low: "低",
  mid: "中",
  high: "高",
};

export const HINDSIGHT_TAGS_MATCH_OPTIONS: ReadonlyArray<{
  readonly value: HindsightTagsMatch;
  readonly label: string;
}> = [
  { value: "any", label: "任意（含未标记）" },
  { value: "all", label: "全部（含未标记）" },
  { value: "any_strict", label: "任意（严格）" },
  { value: "all_strict", label: "全部（严格）" },
  { value: "exact", label: "精确匹配" },
];

export interface TemporalWindowResolution {
  readonly complete: boolean;
  readonly reversed: boolean;
  readonly value?: { readonly start: string; readonly end: string };
}

/**
 * Matches Hindsight Control Plane's `resolveTemporalWindow`: both ends must be
 * filled, and an end earlier than start is rejected client-side before sending.
 */
export function resolveTemporalWindow(start: string, end: string): TemporalWindowResolution {
  const s = start.trim();
  const e = end.trim();
  const complete = Boolean(s && e);
  const reversed = complete && e < s;
  if (!complete || reversed) {
    return { complete, reversed };
  }
  return { complete, reversed, value: { start: s, end: e } };
}

function parseCommaList(raw: string): string[] {
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

export function countActiveRecallOptions(
  params: HindsightRecallParams,
  bankPreferObservations: boolean | null,
): number {
  const shownPrefer = params.preferObservations ?? bankPreferObservations ?? false;
  const typesCustomized =
    params.types.length !== DEFAULT_RECALL_PARAMS.types.length ||
    DEFAULT_RECALL_PARAMS.types.some((t) => !params.types.includes(t));
  return [
    typesCustomized,
    params.maxTokens !== DEFAULT_RECALL_PARAMS.maxTokens,
    Boolean(params.queryTimestamp.trim()),
    params.includeChunks !== DEFAULT_RECALL_PARAMS.includeChunks,
    params.includeEntities !== DEFAULT_RECALL_PARAMS.includeEntities,
    shownPrefer !== (bankPreferObservations ?? false),
    Boolean(params.tags.trim()),
    Boolean(params.windowStart.trim() || params.windowEnd.trim()),
  ].filter(Boolean).length;
}

export function countActiveReflectOptions(params: HindsightReflectParams): number {
  return [
    params.factTypes.length > 0,
    params.usePluginPrompt !== DEFAULT_REFLECT_PARAMS.usePluginPrompt,
    params.maxTokens !== DEFAULT_REFLECT_PARAMS.maxTokens,
    params.includeFacts !== DEFAULT_REFLECT_PARAMS.includeFacts,
    params.includeToolCalls !== DEFAULT_REFLECT_PARAMS.includeToolCalls,
    Boolean(params.tags.trim()),
    params.excludeMentalModels !== DEFAULT_REFLECT_PARAMS.excludeMentalModels,
    Boolean(params.excludeMentalModelIds.trim()),
  ].filter(Boolean).length;
}

export function hasCustomMemoryPrefs(
  prefs: HindsightMemoryPrefs,
  bankPreferObservations: boolean | null,
): boolean {
  if (prefs.mode !== DEFAULT_MEMORY_PREFS.mode) return true;
  if (prefs.recall.budget !== DEFAULT_RECALL_PARAMS.budget) return true;
  if (countActiveRecallOptions(prefs.recall, bankPreferObservations) > 0) return true;
  if (prefs.reflect.budget !== DEFAULT_REFLECT_PARAMS.budget) return true;
  return countActiveReflectOptions(prefs.reflect) > 0;
}

function isFactType(value: unknown): value is HindsightFactType {
  return value === "world" || value === "experience" || value === "observation";
}

function isBudget(value: unknown): value is HindsightBudget {
  return value === "low" || value === "mid" || value === "high";
}

function isTagsMatch(value: unknown): value is HindsightTagsMatch {
  return (
    value === "any" ||
    value === "all" ||
    value === "any_strict" ||
    value === "all_strict" ||
    value === "exact"
  );
}

function readStoredPrefs(): HindsightMemoryPrefs {
  try {
    const raw = window.localStorage.getItem(MEMORY_PREFS_STORAGE_KEY);
    if (!raw) return DEFAULT_MEMORY_PREFS;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return DEFAULT_MEMORY_PREFS;

    const mode: HindsightMatchMode = parsed.mode === "reflect" ? "reflect" : "recall";
    const bankId =
      typeof parsed.bankId === "string" && parsed.bankId.trim() ? parsed.bankId.trim() : null;

    const rawRecall =
      parsed.recall && typeof parsed.recall === "object"
        ? (parsed.recall as Record<string, unknown>)
        : {};
    const recallTypes = Array.isArray(rawRecall.types)
      ? rawRecall.types.filter(isFactType)
      : [...DEFAULT_RECALL_PARAMS.types];
    const recall: HindsightRecallParams = {
      types: recallTypes.length > 0 ? recallTypes : DEFAULT_RECALL_PARAMS.types,
      budget: isBudget(rawRecall.budget) ? rawRecall.budget : DEFAULT_RECALL_PARAMS.budget,
      maxTokens:
        typeof rawRecall.maxTokens === "number" &&
        Number.isInteger(rawRecall.maxTokens) &&
        rawRecall.maxTokens >= 1
          ? rawRecall.maxTokens
          : DEFAULT_RECALL_PARAMS.maxTokens,
      queryTimestamp: typeof rawRecall.queryTimestamp === "string" ? rawRecall.queryTimestamp : "",
      includeChunks:
        typeof rawRecall.includeChunks === "boolean"
          ? rawRecall.includeChunks
          : DEFAULT_RECALL_PARAMS.includeChunks,
      includeEntities:
        typeof rawRecall.includeEntities === "boolean"
          ? rawRecall.includeEntities
          : DEFAULT_RECALL_PARAMS.includeEntities,
      preferObservations:
        typeof rawRecall.preferObservations === "boolean" ? rawRecall.preferObservations : null,
      tags: typeof rawRecall.tags === "string" ? rawRecall.tags : "",
      tagsMatch: isTagsMatch(rawRecall.tagsMatch)
        ? rawRecall.tagsMatch
        : DEFAULT_RECALL_PARAMS.tagsMatch,
      windowStart: typeof rawRecall.windowStart === "string" ? rawRecall.windowStart : "",
      windowEnd: typeof rawRecall.windowEnd === "string" ? rawRecall.windowEnd : "",
    };

    const rawReflect =
      parsed.reflect && typeof parsed.reflect === "object"
        ? (parsed.reflect as Record<string, unknown>)
        : {};
    const reflectFactTypes = Array.isArray(rawReflect.factTypes)
      ? rawReflect.factTypes.filter(isFactType)
      : [];
    const reflect: HindsightReflectParams = {
      budget: isBudget(rawReflect.budget) ? rawReflect.budget : DEFAULT_REFLECT_PARAMS.budget,
      factTypes: reflectFactTypes,
      usePluginPrompt:
        typeof rawReflect.usePluginPrompt === "boolean"
          ? rawReflect.usePluginPrompt
          : DEFAULT_REFLECT_PARAMS.usePluginPrompt,
      maxTokens:
        typeof rawReflect.maxTokens === "number" &&
        Number.isInteger(rawReflect.maxTokens) &&
        rawReflect.maxTokens >= 1
          ? rawReflect.maxTokens
          : DEFAULT_REFLECT_PARAMS.maxTokens,
      includeFacts:
        typeof rawReflect.includeFacts === "boolean"
          ? rawReflect.includeFacts
          : DEFAULT_REFLECT_PARAMS.includeFacts,
      includeToolCalls:
        typeof rawReflect.includeToolCalls === "boolean"
          ? rawReflect.includeToolCalls
          : DEFAULT_REFLECT_PARAMS.includeToolCalls,
      tags: typeof rawReflect.tags === "string" ? rawReflect.tags : "",
      tagsMatch: isTagsMatch(rawReflect.tagsMatch)
        ? rawReflect.tagsMatch
        : DEFAULT_REFLECT_PARAMS.tagsMatch,
      excludeMentalModels:
        typeof rawReflect.excludeMentalModels === "boolean"
          ? rawReflect.excludeMentalModels
          : DEFAULT_REFLECT_PARAMS.excludeMentalModels,
      excludeMentalModelIds:
        typeof rawReflect.excludeMentalModelIds === "string"
          ? rawReflect.excludeMentalModelIds
          : "",
    };

    return { mode, bankId, recall, reflect };
  } catch {
    return DEFAULT_MEMORY_PREFS;
  }
}

function writeStoredPrefs(prefs: HindsightMemoryPrefs): void {
  try {
    window.localStorage.setItem(MEMORY_PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage failures in restricted or test environments.
  }
}

export interface SelectedMemoryItem {
  readonly key: string;
  readonly ref: HindsightSelectedItemRefData;
  readonly badge: string;
  readonly bankId: string;
  readonly title: string;
  readonly text: string;
  readonly context: string | null;
}

function selectionKeyForRef(ref: HindsightSelectedItemRefData): string {
  if (ref.kind === "reflect") return `r:${ref.bankId}:${ref.reflectId}`;
  return `${ref.kind}:${ref.bankId}:${ref.id}`;
}

export interface ParsedMemoryText {
  readonly body: string;
  readonly refId: string | null;
  readonly metadata: readonly string[];
}

const LEADING_REF_ID_LINE_RE = /^\s*REF-ID:\s*(\S+)\s*(?:\r?\n|$)/iu;
const LEADING_REF_ID_INLINE_RE = /^\s*REF-ID:\s*(\S+)\s*[-–—|:]?\s*/iu;
const TRAILING_META_SEGMENT_RE =
  /\s*\|\s*((?:When|Involving|Context|Source|Occurred|Mentioned|Date|Entities)\s*:.*)$/iu;
const BOILERPLATE_CONTEXT_RE =
  /conversation between the user and you|coding agent|git commit-message history for/iu;
const TECHNICAL_TAG_RE =
  /^(?:gitlog-head:|source:|session:|harness:|originator:|commit:|[0-9a-f]{16,}$)/iu;

export function parseMemoryText(rawText: string): ParsedMemoryText {
  let working = rawText.trim();
  let refId: string | null = null;

  const lineMatch = LEADING_REF_ID_LINE_RE.exec(working);
  if (lineMatch?.[1]) {
    refId = lineMatch[1];
    working = working.slice(lineMatch[0].length).trimStart();
  } else {
    const inlineMatch = LEADING_REF_ID_INLINE_RE.exec(working);
    if (inlineMatch?.[1]) {
      refId = inlineMatch[1];
      working = working.slice(inlineMatch[0].length).trimStart();
    }
  }

  const metadata: string[] = [];
  const metaMatch = TRAILING_META_SEGMENT_RE.exec(working);
  if (metaMatch?.[1]) {
    const bodyPart = working.slice(0, metaMatch.index).trim();
    if (bodyPart.length > 0) {
      working = bodyPart;
      for (const piece of metaMatch[1].split(/\s*\|\s*/u)) {
        const cleaned = piece.trim();
        if (cleaned.length > 0) metadata.push(cleaned);
      }
    }
  }

  return {
    body: working || rawText.trim(),
    refId,
    metadata,
  };
}

export function isNoisyMemoryContext(context: string | null | undefined): boolean {
  if (!context?.trim()) return true;
  return BOILERPLATE_CONTEXT_RE.test(context);
}

export function splitMemoryTags(tags: readonly string[]): {
  readonly displayTags: readonly string[];
  readonly technicalTags: readonly string[];
} {
  const displayTags: string[] = [];
  const technicalTags: string[] = [];
  for (const tag of tags) {
    if (TECHNICAL_TAG_RE.test(tag)) technicalTags.push(tag);
    else displayTags.push(tag);
  }
  return { displayTags, technicalTags };
}

function stripMarkdownSyntaxForSummary(text: string): string {
  return text
    .replace(/^#{1,6}\s+/gmu, "")
    .replace(/^[-*+]\s+/gmu, "")
    .replace(/[*_`~]/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
}

export function formatMemorySummary(text: string, maxChars = 42): string {
  const parsed = parseMemoryText(text);
  const firstLine =
    parsed.body
      .split(/\r?\n/u)
      .map((line) => stripMarkdownSyntaxForSummary(line))
      .find((line) => line.length > 0) ?? stripMarkdownSyntaxForSummary(parsed.body);
  if (firstLine.length <= maxChars) return firstLine;
  return `${firstLine.slice(0, maxChars - 1)}…`;
}

export function formatMemoryTimestamp(iso: string | null | undefined): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (value: number) => String(value).padStart(2, "0");
  const isDateOnly =
    date.getUTCHours() === 0 && date.getUTCMinutes() === 0 && date.getUTCSeconds() === 0;
  const day = `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
  return isDateOnly ? day : `${day} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}`;
}

export function selectItemFromRecallMemory(item: HindsightRecallItemData): SelectedMemoryItem {
  const ref: HindsightSelectedItemRefData = {
    kind: "memory",
    bankId: item.bankId,
    id: item.id,
  };
  return {
    key: selectionKeyForRef(ref),
    ref,
    badge: HINDSIGHT_FACT_TYPE_LABELS[item.type] ?? item.type,
    bankId: item.bankId,
    title: formatMemorySummary(item.text, 28),
    text: item.text,
    context: item.context,
  };
}

export function selectItemFromReflectAnswer(res: HindsightReflectResponseData): SelectedMemoryItem {
  const ref: HindsightSelectedItemRefData = {
    kind: "reflect",
    bankId: res.bankId,
    reflectId: res.reflectId,
  };
  return {
    key: selectionKeyForRef(ref),
    ref,
    badge: "反思结论",
    bankId: res.bankId,
    title: formatMemorySummary(res.text || res.query, 28),
    text: res.text,
    context: `查询：${formatMemorySummary(res.query, 60)}`,
  };
}

export function selectItemFromReflectMemory(
  item: HindsightReflectBasedOnMemoryData,
): SelectedMemoryItem {
  const ref: HindsightSelectedItemRefData = {
    kind: "memory",
    bankId: item.bankId,
    id: item.id,
  };
  return {
    key: selectionKeyForRef(ref),
    ref,
    badge: HINDSIGHT_FACT_TYPE_LABELS[item.type] ?? item.type,
    bankId: item.bankId,
    title: formatMemorySummary(item.text, 28),
    text: item.text,
    context: item.context,
  };
}

export function selectItemFromMentalModel(
  item: HindsightReflectBasedOnMentalModelData,
): SelectedMemoryItem {
  const ref: HindsightSelectedItemRefData = {
    kind: "mental_model",
    bankId: item.bankId,
    id: item.id,
  };
  return {
    key: selectionKeyForRef(ref),
    ref,
    badge: "心智模型",
    bankId: item.bankId,
    title: formatMemorySummary(item.context || item.text, 28),
    text: item.text,
    context: item.context,
  };
}

export function selectItemFromDirective(
  item: HindsightReflectBasedOnDirectiveData,
): SelectedMemoryItem {
  const ref: HindsightSelectedItemRefData = {
    kind: "directive",
    bankId: item.bankId,
    id: item.id,
  };
  return {
    key: selectionKeyForRef(ref),
    ref,
    badge: "指令",
    bankId: item.bankId,
    title: formatMemorySummary(item.name || item.content, 28),
    text: item.content,
    context: item.name,
  };
}

function toBase64Url(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "");
}

export function encodeHindsightMentionItemId(ref: HindsightSelectedItemRefData): string {
  if (ref.kind === "reflect") {
    return `hm:${toBase64Url(JSON.stringify({ t: "r", b: ref.bankId, id: ref.reflectId }))}`;
  }
  const t = ref.kind === "memory" ? "m" : ref.kind === "mental_model" ? "mm" : "d";
  return `hm:${toBase64Url(JSON.stringify({ t, b: ref.bankId, id: ref.id }))}`;
}

export interface MemoryPromptUndoState {
  readonly originalPrompt: string;
  readonly optimizedPrompt: string;
  readonly restoredItems: readonly SelectedMemoryItem[];
  readonly notes: string | null;
}

export interface MemoryDraftMatchState {
  readonly status: "idle" | "loading" | "done" | "error";
  readonly mode: HindsightMatchMode;
  readonly query: string;
  readonly bankId: string | null;
  readonly startedAt: number | null;
  readonly recallResult: HindsightRecallResponseData | null;
  readonly reflectResult: HindsightReflectResponseData | null;
  readonly error: string | null;
}

interface MemoryAssistState {
  readonly prefs: HindsightMemoryPrefs;
  readonly banks: readonly HindsightBankInfoData[];
  readonly banksStatus: "idle" | "loading" | "ready" | "error";
  readonly banksError: string | null;
  readonly suggestedBankId: string | null;
  readonly bankPreferObservationsById: Readonly<Record<string, boolean>>;
  readonly selectedByDraft: Readonly<Record<string, readonly SelectedMemoryItem[]>>;
  readonly undoByDraft: Readonly<Record<string, MemoryPromptUndoState>>;
  readonly matchByDraft: Readonly<Record<string, MemoryDraftMatchState>>;

  setMode: (mode: HindsightMatchMode) => void;
  setBankId: (bankId: string | null) => void;
  updateRecallParams: (patch: Partial<HindsightRecallParams>) => void;
  updateReflectParams: (patch: Partial<HindsightReflectParams>) => void;
  resetRecallParams: () => void;
  resetReflectParams: () => void;

  ensureBanks: (
    environmentId: string,
    options?: { readonly projectCwd?: string | null; readonly force?: boolean },
  ) => Promise<string | null>;
  loadBankConfig: (environmentId: string, bankId: string) => Promise<boolean | null>;

  toggleItem: (draftKey: string, item: SelectedMemoryItem) => void;
  selectAllItems: (draftKey: string, items: readonly SelectedMemoryItem[]) => void;
  setItems: (draftKey: string, items: readonly SelectedMemoryItem[]) => void;
  removeItem: (draftKey: string, itemKey: string) => void;
  clearDraft: (draftKey: string) => void;
  getSelectedItems: (draftKey: string) => readonly SelectedMemoryItem[];
  setUndo: (draftKey: string, undo: MemoryPromptUndoState | null) => void;

  handlePromptEdited: (
    draftKey: string,
    nextTrimmedPrompt: string,
    prevTrimmedPrompt: string,
  ) => void;
  triggerMatch: (
    draftKey: string,
    input: {
      readonly environmentId: string;
      readonly prompt: string;
      readonly projectCwd?: string | null;
      readonly modeOverride?: HindsightMatchMode;
      readonly bankIdOverride?: string | null;
      readonly allowShortQuery?: boolean;
    },
  ) => Promise<void>;
  cancelMatch: (draftKey: string) => void;
  dismissMatch: (draftKey: string) => void;
}

const EMPTY_SELECTED: readonly SelectedMemoryItem[] = [];
const IDLE_MATCH: MemoryDraftMatchState = {
  status: "idle",
  mode: "recall",
  query: "",
  bankId: null,
  startedAt: null,
  recallResult: null,
  reflectResult: null,
  error: null,
};

const matchControllers = new Map<string, AbortController>();

function abortDraftMatch(draftKey: string): void {
  const existing = matchControllers.get(draftKey);
  if (existing) {
    existing.abort();
    matchControllers.delete(draftKey);
  }
}

function resolveEffectiveBankId(
  preferredBankId: string | null,
  suggestedBankId: string | null,
  banks: readonly HindsightBankInfoData[],
): string | null {
  if (banks.length === 0) return preferredBankId;
  if (preferredBankId && banks.some((bank) => bank.bankId === preferredBankId)) {
    return preferredBankId;
  }
  if (suggestedBankId && banks.some((bank) => bank.bankId === suggestedBankId)) {
    return suggestedBankId;
  }
  return banks[0]?.bankId ?? null;
}

export const useMemoryAssistStore = create<MemoryAssistState>((set, get) => ({
  prefs: readStoredPrefs(),
  banks: [],
  banksStatus: "idle",
  banksError: null,
  suggestedBankId: null,
  bankPreferObservationsById: {},
  selectedByDraft: {},
  undoByDraft: {},
  matchByDraft: {},

  setMode: (mode) => {
    const next = { ...get().prefs, mode };
    writeStoredPrefs(next);
    set({ prefs: next });
  },

  setBankId: (bankId) => {
    const trimmed = bankId?.trim() || null;
    const next = {
      ...get().prefs,
      bankId: trimmed,
      recall: { ...get().prefs.recall, preferObservations: null },
    };
    writeStoredPrefs(next);
    set({ prefs: next });
  },

  updateRecallParams: (patch) => {
    const current = get().prefs;
    const next: HindsightMemoryPrefs = {
      ...current,
      recall: { ...current.recall, ...patch },
    };
    writeStoredPrefs(next);
    set({ prefs: next });
  },

  updateReflectParams: (patch) => {
    const current = get().prefs;
    const next: HindsightMemoryPrefs = {
      ...current,
      reflect: { ...current.reflect, ...patch },
    };
    writeStoredPrefs(next);
    set({ prefs: next });
  },

  resetRecallParams: () => {
    const current = get().prefs;
    const next: HindsightMemoryPrefs = {
      ...current,
      recall: DEFAULT_RECALL_PARAMS,
    };
    writeStoredPrefs(next);
    set({ prefs: next });
  },

  resetReflectParams: () => {
    const current = get().prefs;
    const next: HindsightMemoryPrefs = {
      ...current,
      reflect: DEFAULT_REFLECT_PARAMS,
    };
    writeStoredPrefs(next);
    set({ prefs: next });
  },

  ensureBanks: async (environmentId, options = {}) => {
    const state = get();
    if (!options.force && state.banksStatus === "ready" && state.banks.length > 0) {
      return resolveEffectiveBankId(state.prefs.bankId, state.suggestedBankId, state.banks);
    }
    set({ banksStatus: "loading", banksError: null });
    try {
      const res = await fetchMemoryBanks(
        environmentId,
        options.projectCwd !== undefined ? { projectCwd: options.projectCwd } : {},
      );
      const effective = resolveEffectiveBankId(get().prefs.bankId, res.suggestedBankId, res.banks);
      const nextPrefs =
        effective && effective !== get().prefs.bankId
          ? { ...get().prefs, bankId: effective }
          : get().prefs;
      if (nextPrefs !== get().prefs) {
        writeStoredPrefs(nextPrefs);
      }
      set({
        banks: res.banks,
        banksStatus: "ready",
        banksError: null,
        suggestedBankId: res.suggestedBankId,
        prefs: nextPrefs,
      });
      return effective;
    } catch (error) {
      const message =
        error instanceof WorkbenchApiError ? error.message : "读取 Hindsight 记忆库列表失败。";
      set({ banksStatus: "error", banksError: message });
      return get().prefs.bankId;
    }
  },

  loadBankConfig: async (environmentId, bankId) => {
    const trimmed = bankId.trim();
    if (!trimmed) return null;
    const cached = get().bankPreferObservationsById[trimmed];
    if (cached !== undefined) return cached;
    try {
      const res = await fetchMemoryBankConfig(environmentId, trimmed);
      set((state) => ({
        bankPreferObservationsById: {
          ...state.bankPreferObservationsById,
          [trimmed]: res.recallPreferObservations,
        },
      }));
      return res.recallPreferObservations;
    } catch {
      return null;
    }
  },

  toggleItem: (draftKey, item) => {
    set((state) => {
      const current = state.selectedByDraft[draftKey] ?? EMPTY_SELECTED;
      const exists = current.some((entry) => entry.key === item.key);
      const next = exists ? current.filter((entry) => entry.key !== item.key) : [...current, item];
      if (next.length === 0) {
        const rest = { ...state.selectedByDraft };
        delete rest[draftKey];
        return { selectedByDraft: rest };
      }
      return {
        selectedByDraft: {
          ...state.selectedByDraft,
          [draftKey]: next,
        },
      };
    });
  },

  selectAllItems: (draftKey, items) => {
    if (items.length === 0) return;
    set((state) => {
      const current = state.selectedByDraft[draftKey] ?? EMPTY_SELECTED;
      const merged = [...current];
      const seen = new Set(current.map((entry) => entry.key));
      for (const item of items) {
        if (seen.has(item.key)) continue;
        seen.add(item.key);
        merged.push(item);
      }
      return {
        selectedByDraft: {
          ...state.selectedByDraft,
          [draftKey]: merged,
        },
      };
    });
  },

  setItems: (draftKey, items) => {
    const deduped: SelectedMemoryItem[] = [];
    const seen = new Set<string>();
    for (const item of items) {
      if (seen.has(item.key)) continue;
      seen.add(item.key);
      deduped.push(item);
    }
    set((state) => {
      if (deduped.length === 0) {
        const rest = { ...state.selectedByDraft };
        delete rest[draftKey];
        return { selectedByDraft: rest };
      }
      return {
        selectedByDraft: {
          ...state.selectedByDraft,
          [draftKey]: deduped,
        },
      };
    });
  },

  removeItem: (draftKey, itemKey) => {
    set((state) => {
      const current = state.selectedByDraft[draftKey];
      if (!current) return state;
      const next = current.filter((entry) => entry.key !== itemKey);
      if (next.length === 0) {
        const rest = { ...state.selectedByDraft };
        delete rest[draftKey];
        return { selectedByDraft: rest };
      }
      return {
        selectedByDraft: {
          ...state.selectedByDraft,
          [draftKey]: next,
        },
      };
    });
  },

  clearDraft: (draftKey) => {
    abortDraftMatch(draftKey);
    set((state) => {
      const nextSelected = { ...state.selectedByDraft };
      const nextUndo = { ...state.undoByDraft };
      const nextMatch = { ...state.matchByDraft };
      delete nextSelected[draftKey];
      delete nextUndo[draftKey];
      delete nextMatch[draftKey];
      return {
        selectedByDraft: nextSelected,
        undoByDraft: nextUndo,
        matchByDraft: nextMatch,
      };
    });
  },

  getSelectedItems: (draftKey) => get().selectedByDraft[draftKey] ?? EMPTY_SELECTED,

  setUndo: (draftKey, undo) => {
    set((state) => {
      if (undo === null) {
        if (!(draftKey in state.undoByDraft)) return state;
        const rest = { ...state.undoByDraft };
        delete rest[draftKey];
        return { undoByDraft: rest };
      }
      return {
        undoByDraft: {
          ...state.undoByDraft,
          [draftKey]: undo,
        },
      };
    });
  },

  handlePromptEdited: (draftKey, nextTrimmedPrompt, prevTrimmedPrompt) => {
    if (nextTrimmedPrompt === prevTrimmedPrompt) return;
    const state = get();
    const currentMatch = state.matchByDraft[draftKey];
    const shouldClearMatch = currentMatch !== undefined && currentMatch.query !== nextTrimmedPrompt;
    const shouldClearSelected =
      prevTrimmedPrompt.length > 0 &&
      nextTrimmedPrompt.length === 0 &&
      draftKey in state.selectedByDraft;

    if (!shouldClearMatch && !shouldClearSelected) return;
    if (shouldClearMatch) abortDraftMatch(draftKey);

    set((prev) => {
      let nextMatch = prev.matchByDraft;
      if (shouldClearMatch && draftKey in nextMatch) {
        const rest = { ...nextMatch };
        delete rest[draftKey];
        nextMatch = rest;
      }
      let nextSelected = prev.selectedByDraft;
      if (shouldClearSelected && draftKey in nextSelected) {
        const rest = { ...nextSelected };
        delete rest[draftKey];
        nextSelected = rest;
      }
      return {
        matchByDraft: nextMatch,
        selectedByDraft: nextSelected,
      };
    });
  },

  triggerMatch: async (draftKey, input) => {
    const query = input.prompt.trim();
    const minLen = input.allowShortQuery ? 1 : MIN_RECALL_TRIGGER_CHARS;
    if (query.length < minLen || (!input.allowShortQuery && query.startsWith("/"))) return;

    abortDraftMatch(draftKey);
    const controller = new AbortController();
    matchControllers.set(draftKey, controller);

    if (input.modeOverride && input.modeOverride !== get().prefs.mode) {
      get().setMode(input.modeOverride);
    }
    const mode = get().prefs.mode;
    const initialBankId = input.bankIdOverride ?? get().prefs.bankId;
    const startedAt = Date.now();
    const prevMatch = get().matchByDraft[draftKey];
    const keptRecall = prevMatch?.recallResult ?? null;
    const keptReflect = prevMatch?.reflectResult ?? null;

    set((state) => ({
      matchByDraft: {
        ...state.matchByDraft,
        [draftKey]: {
          status: "loading",
          mode,
          query,
          bankId: initialBankId,
          startedAt,
          recallResult: keptRecall,
          reflectResult: keptReflect,
          error: null,
        },
      },
    }));

    const resolvedBankId =
      initialBankId ??
      (await get().ensureBanks(
        input.environmentId,
        input.projectCwd !== undefined ? { projectCwd: input.projectCwd } : {},
      ));
    if (controller.signal.aborted) return;

    if (!resolvedBankId) {
      matchControllers.delete(draftKey);
      set((state) => ({
        matchByDraft: {
          ...state.matchByDraft,
          [draftKey]: {
            status: "error",
            mode,
            query,
            bankId: null,
            startedAt: null,
            recallResult: keptRecall,
            reflectResult: keptReflect,
            error: get().banksError ?? "暂无可用记忆库，请检查服务或刷新重试。",
          },
        },
      }));
      return;
    }

    set((state) => ({
      matchByDraft: {
        ...state.matchByDraft,
        [draftKey]: {
          status: "loading",
          mode,
          query,
          bankId: resolvedBankId,
          startedAt,
          recallResult: keptRecall,
          reflectResult: keptReflect,
          error: null,
        },
      },
    }));

    try {
      if (mode === "recall") {
        const params = get().prefs.recall;
        const temporal = resolveTemporalWindow(params.windowStart, params.windowEnd);
        if (temporal.reversed) {
          throw new WorkbenchApiError("invalid_temporal_window", "结束时间不能早于开始时间。", 400);
        }
        if (params.types.length === 0) {
          throw new WorkbenchApiError("invalid_types", "请至少选择一种记忆类型。", 400);
        }
        const tags = parseCommaList(params.tags);
        const bankPref = get().bankPreferObservationsById[resolvedBankId];
        const preferObservations =
          params.preferObservations !== null
            ? params.preferObservations
            : bankPref === undefined
              ? undefined
              : bankPref;

        const recallResult = await recallHindsightMemories(
          input.environmentId,
          {
            bankId: resolvedBankId,
            query,
            types: params.types,
            budget: params.budget,
            maxTokens: params.maxTokens,
            ...(params.queryTimestamp.trim()
              ? { queryTimestamp: params.queryTimestamp.trim() }
              : {}),
            includeChunks: params.includeChunks,
            includeEntities: params.includeEntities,
            ...(preferObservations !== undefined ? { preferObservations } : {}),
            ...(tags.length > 0 ? { tags, tagsMatch: params.tagsMatch } : {}),
            ...(temporal.value ? { temporalWindow: temporal.value } : {}),
          },
          controller.signal,
        );
        if (controller.signal.aborted) return;
        matchControllers.delete(draftKey);
        set((state) => ({
          matchByDraft: {
            ...state.matchByDraft,
            [draftKey]: {
              status: "done",
              mode: "recall",
              query,
              bankId: resolvedBankId,
              startedAt: null,
              recallResult,
              reflectResult: keptReflect,
              error: null,
            },
          },
        }));
      } else {
        const params = get().prefs.reflect;
        const tags = parseCommaList(params.tags);
        const excludeIds = parseCommaList(params.excludeMentalModelIds);
        const reflectResult = await reflectHindsightMemories(
          input.environmentId,
          {
            bankId: resolvedBankId,
            query,
            usePluginPrompt: params.usePluginPrompt,
            budget: params.budget,
            maxTokens: params.maxTokens,
            ...(params.factTypes.length > 0 ? { factTypes: params.factTypes } : {}),
            includeFacts: params.includeFacts,
            includeToolCalls: params.includeToolCalls,
            ...(tags.length > 0 ? { tags, tagsMatch: params.tagsMatch } : {}),
            excludeMentalModels: params.excludeMentalModels,
            ...(excludeIds.length > 0 ? { excludeMentalModelIds: excludeIds } : {}),
          },
          controller.signal,
        );
        if (controller.signal.aborted) return;
        matchControllers.delete(draftKey);
        set((state) => ({
          matchByDraft: {
            ...state.matchByDraft,
            [draftKey]: {
              status: "done",
              mode: "reflect",
              query,
              bankId: resolvedBankId,
              startedAt: null,
              recallResult: keptRecall,
              reflectResult,
              error: null,
            },
          },
        }));
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      matchControllers.delete(draftKey);
      const message =
        error instanceof WorkbenchApiError
          ? error.message
          : mode === "reflect"
            ? "反思失败，请重试或切换召回。"
            : "召回失败，请重试。";
      set((state) => ({
        matchByDraft: {
          ...state.matchByDraft,
          [draftKey]: {
            status: "error",
            mode,
            query,
            bankId: resolvedBankId,
            startedAt: null,
            recallResult: keptRecall,
            reflectResult: keptReflect,
            error: message,
          },
        },
      }));
    }
  },

  cancelMatch: (draftKey) => {
    abortDraftMatch(draftKey);
    set((state) => {
      const current = state.matchByDraft[draftKey];
      if (!current) return state;
      const hasExistingResult =
        (current.mode === "recall" && current.recallResult !== null) ||
        (current.mode === "reflect" && current.reflectResult !== null) ||
        current.recallResult !== null ||
        current.reflectResult !== null;
      if (hasExistingResult) {
        return {
          matchByDraft: {
            ...state.matchByDraft,
            [draftKey]: {
              ...current,
              status: "done",
              startedAt: null,
              error: null,
            },
          },
        };
      }
      const rest = { ...state.matchByDraft };
      delete rest[draftKey];
      return { matchByDraft: rest };
    });
  },

  dismissMatch: (draftKey) => {
    abortDraftMatch(draftKey);
    set((state) => {
      if (!(draftKey in state.matchByDraft)) return state;
      const rest = { ...state.matchByDraft };
      delete rest[draftKey];
      return { matchByDraft: rest };
    });
  },
}));

export function useMemoryPrefs(): HindsightMemoryPrefs {
  return useMemoryAssistStore((state) => state.prefs);
}

export function useMemoryBanks() {
  const banks = useMemoryAssistStore((state) => state.banks);
  const status = useMemoryAssistStore((state) => state.banksStatus);
  const error = useMemoryAssistStore((state) => state.banksError);
  const bankPreferObservationsById = useMemoryAssistStore(
    (state) => state.bankPreferObservationsById,
  );
  return { banks, status, error, bankPreferObservationsById };
}

export function useDraftSelectedMemories(draftKey: string): readonly SelectedMemoryItem[] {
  return useMemoryAssistStore((state) => state.selectedByDraft[draftKey] ?? EMPTY_SELECTED);
}

export function useDraftMemoryUndo(draftKey: string): MemoryPromptUndoState | null {
  return useMemoryAssistStore((state) => state.undoByDraft[draftKey] ?? null);
}

export function useDraftMemoryMatch(draftKey: string): MemoryDraftMatchState {
  return useMemoryAssistStore((state) => state.matchByDraft[draftKey] ?? IDLE_MATCH);
}
