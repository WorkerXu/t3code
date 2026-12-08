/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom workbench Hindsight reflect memory store */
import { useEffect } from "react";
import { create } from "zustand";

import {
  WorkbenchApiError,
  fetchMemoryBanks,
  reflectHindsightMemories,
  type HindsightBankInfoData,
  type HindsightBudget,
  type HindsightFactType,
  type HindsightReflectMemoryItemData,
  type HindsightReflectMentalModelItemData,
  type HindsightReflectResponseData,
  type HindsightReflectTurnContextData,
  type HindsightSelectedItemRefData,
  type HindsightTagsMatch,
  type MemoryPageSearchItemData,
} from "../workbench/api";
import type { TurnReflectSnapshot } from "./turnContextExtractor";

export const MEMORY_PREFS_STORAGE_KEY = "t3code:workbench:hindsight-memory-prefs-v1";

export interface HindsightReflectParams {
  readonly budget: HindsightBudget;
  readonly factTypes: readonly HindsightFactType[];
  readonly maxTokens: number;
  readonly includeFacts: boolean;
  readonly includeToolCalls: boolean;
  readonly tags: readonly string[];
  readonly tagsMatch: HindsightTagsMatch;
  readonly excludeMentalModels: boolean;
  readonly excludeMentalModelIds: readonly string[];
  readonly responseSchemaText: string;
}

export interface HindsightMemoryPrefs {
  readonly bankId: string | null;
  readonly reflect: HindsightReflectParams;
}

const DEFAULT_REFLECT_PARAMS: HindsightReflectParams = {
  budget: "mid",
  factTypes: ["world", "experience", "observation"],
  maxTokens: 4096,
  includeFacts: true,
  includeToolCalls: true,
  tags: [],
  tagsMatch: "any",
  excludeMentalModels: false,
  excludeMentalModelIds: [],
  responseSchemaText: "",
};

export const DEFAULT_MEMORY_PREFS: HindsightMemoryPrefs = {
  bankId: null,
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

function readStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function countActiveReflectAdvancedOptions(params: HindsightReflectParams): number {
  let count = 0;
  if (params.maxTokens !== DEFAULT_REFLECT_PARAMS.maxTokens) count += 1;
  if (!params.includeFacts) count += 1;
  if (!params.includeToolCalls) count += 1;
  if (params.tags.length > 0) count += 1;
  if (params.tagsMatch !== DEFAULT_REFLECT_PARAMS.tagsMatch) count += 1;
  if (params.excludeMentalModels) count += 1;
  if (!params.excludeMentalModels && params.excludeMentalModelIds.length > 0) count += 1;
  if (params.responseSchemaText.trim().length > 0) count += 1;
  return count;
}

function readStoredPrefs(): HindsightMemoryPrefs {
  try {
    const raw = window.localStorage.getItem(MEMORY_PREFS_STORAGE_KEY);
    if (!raw) return DEFAULT_MEMORY_PREFS;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return DEFAULT_MEMORY_PREFS;

    const bankId =
      typeof parsed.bankId === "string" && parsed.bankId.trim() ? parsed.bankId.trim() : null;

    const rawReflect =
      parsed.reflect && typeof parsed.reflect === "object"
        ? (parsed.reflect as Record<string, unknown>)
        : {};
    const factTypes = Array.isArray(rawReflect.factTypes)
      ? rawReflect.factTypes.filter(isFactType)
      : [...DEFAULT_REFLECT_PARAMS.factTypes];
    const maxTokens =
      typeof rawReflect.maxTokens === "number" &&
      Number.isInteger(rawReflect.maxTokens) &&
      rawReflect.maxTokens >= 256 &&
      rawReflect.maxTokens <= 32_768
        ? rawReflect.maxTokens
        : DEFAULT_REFLECT_PARAMS.maxTokens;

    return {
      bankId,
      reflect: {
        budget: isBudget(rawReflect.budget) ? rawReflect.budget : DEFAULT_REFLECT_PARAMS.budget,
        factTypes: factTypes.length > 0 ? factTypes : DEFAULT_REFLECT_PARAMS.factTypes,
        maxTokens,
        includeFacts:
          typeof rawReflect.includeFacts === "boolean"
            ? rawReflect.includeFacts
            : DEFAULT_REFLECT_PARAMS.includeFacts,
        includeToolCalls:
          typeof rawReflect.includeToolCalls === "boolean"
            ? rawReflect.includeToolCalls
            : DEFAULT_REFLECT_PARAMS.includeToolCalls,
        tags: readStringArray(rawReflect.tags),
        tagsMatch: isTagsMatch(rawReflect.tagsMatch)
          ? rawReflect.tagsMatch
          : DEFAULT_REFLECT_PARAMS.tagsMatch,
        excludeMentalModels: rawReflect.excludeMentalModels === true,
        excludeMentalModelIds: readStringArray(rawReflect.excludeMentalModelIds),
        responseSchemaText:
          typeof rawReflect.responseSchemaText === "string" ? rawReflect.responseSchemaText : "",
      },
    };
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
  readonly factType?: string | null;
  readonly bankId: string;
  readonly title: string;
  readonly text: string;
  readonly context: string | null;
  readonly needsRemoteBody?: boolean;
}

function selectionKeyForRef(ref: HindsightSelectedItemRefData): string {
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

export function selectItemFromReflectAnswer(
  result: HindsightReflectResponseData,
): SelectedMemoryItem {
  const ref: HindsightSelectedItemRefData = {
    kind: "reflect",
    bankId: result.bankId,
    id: result.reflectId,
  };
  const contextLabel = result.contextLabel?.trim() || null;
  const title = contextLabel
    ? `${formatMemorySummary(result.query, 28)}（${formatMemorySummary(contextLabel, 44)}）`
    : formatMemorySummary(result.query, 28);
  return {
    key: selectionKeyForRef(ref),
    ref,
    badge: "反思",
    bankId: result.bankId,
    title,
    text: result.text,
    context: contextLabel ? `${result.query}（${contextLabel}）` : result.query,
  };
}

export function selectItemFromReflectMemory(
  item: HindsightReflectMemoryItemData,
): SelectedMemoryItem {
  const ref: HindsightSelectedItemRefData = {
    kind: "memory",
    bankId: item.bankId,
    id: item.id,
  };
  return {
    key: selectionKeyForRef(ref),
    ref,
    badge: "记忆",
    factType: item.type,
    bankId: item.bankId,
    title: formatMemorySummary(item.text, 28),
    text: item.text,
    context: item.context,
  };
}

export function selectItemFromReflectMentalModel(
  item: HindsightReflectMentalModelItemData,
): SelectedMemoryItem {
  const ref: HindsightSelectedItemRefData = {
    kind: "page",
    bankId: item.bankId,
    id: item.id,
  };
  return {
    key: selectionKeyForRef(ref),
    ref,
    badge: "知识页",
    bankId: item.bankId,
    title: item.name,
    text: item.text,
    context: item.context,
  };
}

export function selectItemFromMemoryPage(
  bankId: string,
  page: MemoryPageSearchItemData,
): SelectedMemoryItem {
  const ref: HindsightSelectedItemRefData = {
    kind: "page",
    bankId,
    id: page.pageId,
  };
  return {
    key: selectionKeyForRef(ref),
    ref,
    badge: "知识页",
    bankId,
    title: page.name,
    text: "",
    context: page.folderPath || null,
    needsRemoteBody: true,
  };
}

function toBase64Url(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "");
}

export function encodeHindsightMentionItemId(ref: HindsightSelectedItemRefData): string {
  const typeTag = ref.kind === "reflect" ? "r" : ref.kind === "page" ? "p" : "m";
  return `hm:${toBase64Url(JSON.stringify({ t: typeTag, b: ref.bankId, id: ref.id }))}`;
}

export function turnReflectThreadKey(environmentId: string, threadId: string): string {
  return `${environmentId}\u0000${threadId}`;
}

export function bankScopeKey(environmentId: string, projectCwd: string | null | undefined): string {
  return `${environmentId}\u0000${projectCwd?.trim() ?? ""}`;
}

export interface PendingTurnReflectRequest {
  readonly threadKey: string;
  readonly nonce: number;
  readonly snapshot: TurnReflectSnapshot;
}

export interface ResolvedBankForScope {
  readonly scopeKey: string;
  readonly bankId: string | null;
}

export interface MemoryDraftReflectState {
  readonly status: "idle" | "loading" | "done" | "error";
  readonly query: string;
  readonly bankId: string | null;
  readonly startedAt: number | null;
  readonly result: HindsightReflectResponseData | null;
  readonly error: string | null;
  readonly turnContext: TurnReflectSnapshot | null;
  readonly contextKey: string | null;
  readonly includeAnswer: boolean;
  readonly includeChangedFiles: boolean;
  readonly resultContextKey: string | null;
  readonly resultTurnStartedAt: string | null;
}

interface MemoryAssistState {
  readonly prefs: HindsightMemoryPrefs;
  readonly banks: readonly HindsightBankInfoData[];
  readonly banksStatus: "idle" | "loading" | "ready" | "error";
  readonly banksError: string | null;
  readonly banksScopeKey: string | null;
  readonly resolvedBankForScope: ResolvedBankForScope | null;
  readonly suggestedBankId: string | null;
  readonly lastProjectCwd: string | null;
  readonly selectedByDraft: Readonly<Record<string, readonly SelectedMemoryItem[]>>;
  readonly reflectByDraft: Readonly<Record<string, MemoryDraftReflectState>>;
  readonly pendingTurnReflectRequest: PendingTurnReflectRequest | null;

  setBankId: (bankId: string | null, scopeKey?: string | null) => void;
  updateReflectParams: (patch: Partial<HindsightReflectParams>) => void;
  resetReflectAdvancedParams: () => void;

  ensureBanks: (
    environmentId: string,
    options?: { readonly projectCwd?: string | null; readonly force?: boolean },
  ) => Promise<string | null>;

  requestTurnReflect: (threadKey: string, snapshot: TurnReflectSnapshot) => void;
  consumeTurnReflectRequest: (threadKey: string) => PendingTurnReflectRequest | null;
  activateTurnReflect: (draftKey: string, snapshot: TurnReflectSnapshot) => void;
  activateNormalReflect: (draftKey: string) => void;
  detachTurnContext: (draftKey: string) => void;
  updateTurnContextOptions: (
    draftKey: string,
    patch: { readonly includeAnswer?: boolean; readonly includeChangedFiles?: boolean },
  ) => void;

  toggleItem: (draftKey: string, item: SelectedMemoryItem) => void;
  selectAllItems: (draftKey: string, items: readonly SelectedMemoryItem[]) => void;
  setItems: (draftKey: string, items: readonly SelectedMemoryItem[]) => void;
  removeItem: (draftKey: string, itemKey: string) => void;
  clearPagesFromDraft: (draftKey: string) => void;
  clearDraft: (draftKey: string) => void;
  getSelectedItems: (draftKey: string) => readonly SelectedMemoryItem[];

  runReflect: (
    draftKey: string,
    input: {
      readonly environmentId: string;
      readonly query: string;
      readonly projectCwd?: string | null;
      readonly bankIdOverride?: string | null;
    },
  ) => Promise<void>;
  cancelReflect: (draftKey: string) => void;
}

const EMPTY_SELECTED: readonly SelectedMemoryItem[] = [];
const IDLE_REFLECT: MemoryDraftReflectState = {
  status: "idle",
  query: "",
  bankId: null,
  startedAt: null,
  result: null,
  error: null,
  turnContext: null,
  contextKey: null,
  includeAnswer: true,
  includeChangedFiles: false,
  resultContextKey: null,
  resultTurnStartedAt: null,
};

const reflectControllers = new Map<string, AbortController>();
let ensureBanksSeq = 0;
let activeEnsureBanksSeq = 0;
let turnReflectNonceSeq = 0;

function abortDraftReflect(draftKey: string): void {
  const existing = reflectControllers.get(draftKey);
  if (existing) {
    existing.abort();
    reflectControllers.delete(draftKey);
  }
}

function buildTurnContextPayload(
  state: MemoryDraftReflectState | undefined,
): HindsightReflectTurnContextData | undefined {
  const snapshot = state?.turnContext;
  if (!snapshot) return undefined;
  const userPrompt = snapshot.userPrompt.trim();
  const userFollowUps = snapshot.userFollowUps.map((entry) => entry.trim()).filter(Boolean);
  const assistantAnswer = state.includeAnswer ? snapshot.assistantAnswer.trim() : "";
  const changedFiles = state.includeChangedFiles ? snapshot.changedFiles : [];

  if (
    userPrompt.length === 0 &&
    userFollowUps.length === 0 &&
    assistantAnswer.length === 0 &&
    changedFiles.length === 0
  ) {
    return undefined;
  }

  return {
    ...(snapshot.contextLabel ? { contextLabel: snapshot.contextLabel } : {}),
    ...(userPrompt.length > 0 ? { userPrompt } : {}),
    ...(userFollowUps.length > 0 ? { userFollowUps } : {}),
    ...(assistantAnswer.length > 0 ? { assistantAnswer } : {}),
    ...(changedFiles.length > 0 ? { changedFiles } : {}),
    ...(snapshot.interrupted ? { interrupted: true } : {}),
    ...(snapshot.incomplete ? { incomplete: true } : {}),
  };
}

function resolveEffectiveBankId(
  preferredBankId: string | null,
  suggestedBankId: string | null,
  banks: readonly HindsightBankInfoData[],
  preferSuggested: boolean,
): string | null {
  if (banks.length === 0) return preferredBankId;
  if (preferSuggested && suggestedBankId && banks.some((bank) => bank.bankId === suggestedBankId)) {
    return suggestedBankId;
  }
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
  banksScopeKey: null,
  resolvedBankForScope: null,
  suggestedBankId: null,
  lastProjectCwd: null,
  selectedByDraft: {},
  reflectByDraft: {},
  pendingTurnReflectRequest: null,

  setBankId: (bankId, scopeKey) => {
    const trimmed = bankId?.trim() || null;
    const current = get().prefs;
    const bankChanged = trimmed !== current.bankId;
    const next: HindsightMemoryPrefs = {
      ...current,
      bankId: trimmed,
      reflect: bankChanged ? { ...current.reflect, excludeMentalModelIds: [] } : current.reflect,
    };
    writeStoredPrefs(next);
    const effectiveScopeKey = scopeKey ?? get().banksScopeKey;
    set({
      prefs: next,
      ...(effectiveScopeKey !== null
        ? { resolvedBankForScope: { scopeKey: effectiveScopeKey, bankId: trimmed } }
        : {}),
    });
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

  resetReflectAdvancedParams: () => {
    const current = get().prefs;
    const next: HindsightMemoryPrefs = {
      ...current,
      reflect: {
        ...DEFAULT_REFLECT_PARAMS,
        budget: current.reflect.budget,
        factTypes: current.reflect.factTypes,
      },
    };
    writeStoredPrefs(next);
    set({ prefs: next });
  },

  ensureBanks: async (environmentId, options = {}) => {
    const state = get();
    const normalizedCwd = options.projectCwd?.trim() || null;
    const scopeKey = bankScopeKey(environmentId, normalizedCwd);
    const scopeChanged = scopeKey !== state.banksScopeKey;

    if (
      !options.force &&
      !scopeChanged &&
      state.banksStatus === "ready" &&
      state.banks.length > 0
    ) {
      if (state.resolvedBankForScope?.scopeKey === scopeKey) {
        return state.resolvedBankForScope.bankId;
      }
      return resolveEffectiveBankId(state.prefs.bankId, state.suggestedBankId, state.banks, false);
    }

    const requestSeq = ++ensureBanksSeq;
    activeEnsureBanksSeq = requestSeq;

    set({
      banksStatus: "loading",
      banksError: null,
      banksScopeKey: scopeKey,
      ...(scopeChanged ? { resolvedBankForScope: null } : {}),
    });
    try {
      const res = await fetchMemoryBanks(
        environmentId,
        normalizedCwd !== null ? { projectCwd: normalizedCwd } : {},
      );
      if (requestSeq !== activeEnsureBanksSeq) {
        return null;
      }
      const preferSuggested = scopeChanged || get().prefs.bankId === null;
      const effective = resolveEffectiveBankId(
        get().prefs.bankId,
        res.suggestedBankId,
        res.banks,
        preferSuggested,
      );
      const nextPrefs =
        effective && effective !== get().prefs.bankId
          ? {
              ...get().prefs,
              bankId: effective,
              reflect: { ...get().prefs.reflect, excludeMentalModelIds: [] },
            }
          : get().prefs;
      if (nextPrefs !== get().prefs) {
        writeStoredPrefs(nextPrefs);
      }
      set({
        banks: res.banks,
        banksStatus: "ready",
        banksError: null,
        banksScopeKey: scopeKey,
        resolvedBankForScope: { scopeKey, bankId: effective },
        suggestedBankId: res.suggestedBankId,
        lastProjectCwd: normalizedCwd,
        prefs: nextPrefs,
      });
      return effective;
    } catch (error) {
      if (requestSeq !== activeEnsureBanksSeq) {
        return null;
      }
      const message =
        error instanceof WorkbenchApiError ? error.message : "读取 Hindsight 记忆库列表失败。";
      set({ banksStatus: "error", banksError: message });
      return null;
    }
  },

  requestTurnReflect: (threadKey, snapshot) => {
    set({
      pendingTurnReflectRequest: {
        threadKey,
        nonce: ++turnReflectNonceSeq,
        snapshot,
      },
    });
  },

  consumeTurnReflectRequest: (threadKey) => {
    const pending = get().pendingTurnReflectRequest;
    if (!pending || pending.threadKey !== threadKey) {
      return null;
    }
    set({ pendingTurnReflectRequest: null });
    return pending;
  },

  activateTurnReflect: (draftKey, snapshot) => {
    const current = get().reflectByDraft[draftKey];
    if (current && current.contextKey === snapshot.contextKey) {
      return;
    }
    abortDraftReflect(draftKey);
    const nextState: MemoryDraftReflectState = {
      status: "idle",
      query: "",
      bankId: null,
      startedAt: null,
      result: null,
      error: null,
      turnContext: snapshot,
      contextKey: snapshot.contextKey,
      includeAnswer: true,
      includeChangedFiles: snapshot.changedFiles.length > 0,
      resultContextKey: null,
      resultTurnStartedAt: null,
    };
    set((state) => ({
      reflectByDraft: {
        ...state.reflectByDraft,
        [draftKey]: nextState,
      },
    }));
  },

  activateNormalReflect: (draftKey) => {
    const current = get().reflectByDraft[draftKey];
    if (!current || current.contextKey === null) {
      return;
    }
    abortDraftReflect(draftKey);
    set((state) => {
      const nextReflect = { ...state.reflectByDraft };
      delete nextReflect[draftKey];
      return { reflectByDraft: nextReflect };
    });
  },

  detachTurnContext: (draftKey) => {
    const current = get().reflectByDraft[draftKey];
    if (!current || (current.turnContext === null && current.contextKey === null)) {
      return;
    }
    if (current.status === "loading") {
      abortDraftReflect(draftKey);
    }
    set((state) => {
      const latest = state.reflectByDraft[draftKey];
      if (!latest) return state;
      if (latest.result !== null) {
        return {
          reflectByDraft: {
            ...state.reflectByDraft,
            [draftKey]: {
              ...latest,
              status: "done",
              startedAt: null,
              error: null,
              turnContext: null,
              contextKey: null,
              includeAnswer: true,
              includeChangedFiles: false,
            },
          },
        };
      }
      return {
        reflectByDraft: {
          ...state.reflectByDraft,
          [draftKey]: {
            ...latest,
            status: "idle",
            startedAt: null,
            error: null,
            turnContext: null,
            contextKey: null,
            includeAnswer: true,
            includeChangedFiles: false,
          },
        },
      };
    });
  },

  updateTurnContextOptions: (draftKey, patch) => {
    set((state) => {
      const current = state.reflectByDraft[draftKey];
      if (!current || current.turnContext === null) return state;
      return {
        reflectByDraft: {
          ...state.reflectByDraft,
          [draftKey]: {
            ...current,
            ...(patch.includeAnswer !== undefined ? { includeAnswer: patch.includeAnswer } : {}),
            ...(patch.includeChangedFiles !== undefined
              ? { includeChangedFiles: patch.includeChangedFiles }
              : {}),
          },
        },
      };
    });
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

  clearPagesFromDraft: (draftKey) => {
    set((state) => {
      const current = state.selectedByDraft[draftKey];
      if (!current) return state;
      const next = current.filter((entry) => entry.ref.kind !== "page");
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
    abortDraftReflect(draftKey);
    set((state) => {
      const nextSelected = { ...state.selectedByDraft };
      const nextReflect = { ...state.reflectByDraft };
      delete nextSelected[draftKey];
      delete nextReflect[draftKey];
      return {
        selectedByDraft: nextSelected,
        reflectByDraft: nextReflect,
      };
    });
  },

  getSelectedItems: (draftKey) => get().selectedByDraft[draftKey] ?? EMPTY_SELECTED,

  runReflect: async (draftKey, input) => {
    const query = input.query.trim();
    if (!query) return;

    abortDraftReflect(draftKey);
    const controller = new AbortController();
    reflectControllers.set(draftKey, controller);

    const scopeKey = bankScopeKey(input.environmentId, input.projectCwd ?? null);
    const hasExplicitOverride = input.bankIdOverride !== undefined;
    const initialBankId = hasExplicitOverride
      ? input.bankIdOverride?.trim() || null
      : get().resolvedBankForScope?.scopeKey === scopeKey
        ? (get().resolvedBankForScope?.bankId ?? null)
        : input.projectCwd === undefined
          ? get().prefs.bankId
          : null;
    const startedAt = Date.now();
    const prevReflect = get().reflectByDraft[draftKey] ?? IDLE_REFLECT;
    const keptResult = prevReflect.result;
    const turnContextPayload = buildTurnContextPayload(prevReflect);
    const submittedContextKey = turnContextPayload ? prevReflect.contextKey : null;
    const submittedTurnStartedAt = turnContextPayload
      ? (prevReflect.turnContext?.turnStartedAt ?? null)
      : null;

    set((state) => {
      const latest = state.reflectByDraft[draftKey] ?? prevReflect;
      return {
        reflectByDraft: {
          ...state.reflectByDraft,
          [draftKey]: {
            ...latest,
            status: "loading",
            query,
            bankId: initialBankId,
            startedAt,
            result: keptResult,
            error: null,
          },
        },
      };
    });

    const resolvedBankId =
      initialBankId ??
      (await get().ensureBanks(
        input.environmentId,
        input.projectCwd !== undefined ? { projectCwd: input.projectCwd } : {},
      ));
    if (controller.signal.aborted || reflectControllers.get(draftKey) !== controller) return;

    if (!resolvedBankId) {
      reflectControllers.delete(draftKey);
      set((state) => {
        const latest = state.reflectByDraft[draftKey] ?? prevReflect;
        return {
          reflectByDraft: {
            ...state.reflectByDraft,
            [draftKey]: {
              ...latest,
              status: "error",
              query,
              bankId: null,
              startedAt: null,
              result: keptResult,
              error: get().banksError ?? "暂无可用记忆库，请检查服务或刷新重试。",
            },
          },
        };
      });
      return;
    }

    set((state) => {
      const latest = state.reflectByDraft[draftKey] ?? prevReflect;
      return {
        reflectByDraft: {
          ...state.reflectByDraft,
          [draftKey]: {
            ...latest,
            status: "loading",
            query,
            bankId: resolvedBankId,
            startedAt,
            result: keptResult,
            error: null,
          },
        },
      };
    });

    try {
      const params = get().prefs.reflect;
      if (params.factTypes.length === 0) {
        throw new WorkbenchApiError("invalid_types", "请至少选择一种事实类型。", 400);
      }
      if (
        !Number.isInteger(params.maxTokens) ||
        params.maxTokens < 256 ||
        params.maxTokens > 32_768
      ) {
        throw new WorkbenchApiError(
          "invalid_max_tokens",
          "最大令牌数需在 256 到 32768 之间。",
          400,
        );
      }

      let parsedResponseSchema: Readonly<Record<string, unknown>> | null = null;
      const trimmedSchema = params.responseSchemaText.trim();
      if (trimmedSchema.length > 0) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(trimmedSchema);
        } catch {
          throw new WorkbenchApiError(
            "invalid_response_schema",
            "结构化输出模式 JSON 语法无效，请检查后重试。",
            400,
          );
        }
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
          throw new WorkbenchApiError(
            "invalid_response_schema",
            "结构化输出模式必须是 JSON 对象。",
            400,
          );
        }
        parsedResponseSchema = parsed as Record<string, unknown>;
      }

      const result = await reflectHindsightMemories(
        input.environmentId,
        {
          bankId: resolvedBankId,
          query,
          budget: params.budget,
          factTypes: params.factTypes,
          ...(params.maxTokens !== DEFAULT_REFLECT_PARAMS.maxTokens
            ? { maxTokens: params.maxTokens }
            : {}),
          ...(params.includeFacts !== DEFAULT_REFLECT_PARAMS.includeFacts
            ? { includeFacts: params.includeFacts }
            : {}),
          ...(params.includeToolCalls !== DEFAULT_REFLECT_PARAMS.includeToolCalls
            ? { includeToolCalls: params.includeToolCalls }
            : {}),
          ...(params.tags.length > 0 ? { tags: params.tags, tagsMatch: params.tagsMatch } : {}),
          ...(params.excludeMentalModels ? { excludeMentalModels: true } : {}),
          ...(!params.excludeMentalModels && params.excludeMentalModelIds.length > 0
            ? { excludeMentalModelIds: params.excludeMentalModelIds }
            : {}),
          ...(parsedResponseSchema ? { responseSchema: parsedResponseSchema } : {}),
          ...(turnContextPayload ? { turnContext: turnContextPayload } : {}),
        },
        controller.signal,
      );
      if (controller.signal.aborted || reflectControllers.get(draftKey) !== controller) return;
      reflectControllers.delete(draftKey);
      set((state) => {
        const latest = state.reflectByDraft[draftKey] ?? prevReflect;
        return {
          reflectByDraft: {
            ...state.reflectByDraft,
            [draftKey]: {
              ...latest,
              status: "done",
              query,
              bankId: resolvedBankId,
              startedAt: null,
              result,
              error: null,
              resultContextKey: submittedContextKey,
              resultTurnStartedAt: submittedTurnStartedAt,
            },
          },
        };
      });
    } catch (error) {
      if (controller.signal.aborted || reflectControllers.get(draftKey) !== controller) return;
      reflectControllers.delete(draftKey);
      const message = error instanceof WorkbenchApiError ? error.message : "反思失败，请重试。";
      set((state) => {
        const latest = state.reflectByDraft[draftKey] ?? prevReflect;
        return {
          reflectByDraft: {
            ...state.reflectByDraft,
            [draftKey]: {
              ...latest,
              status: "error",
              query,
              bankId: resolvedBankId,
              startedAt: null,
              result: keptResult,
              error: message,
            },
          },
        };
      });
    }
  },

  cancelReflect: (draftKey) => {
    abortDraftReflect(draftKey);
    set((state) => {
      const current = state.reflectByDraft[draftKey];
      if (!current) return state;
      if (current.result !== null) {
        return {
          reflectByDraft: {
            ...state.reflectByDraft,
            [draftKey]: {
              ...current,
              status: "done",
              startedAt: null,
              error: null,
            },
          },
        };
      }
      if (current.turnContext !== null) {
        return {
          reflectByDraft: {
            ...state.reflectByDraft,
            [draftKey]: {
              ...current,
              status: "idle",
              startedAt: null,
              error: null,
            },
          },
        };
      }
      const rest = { ...state.reflectByDraft };
      delete rest[draftKey];
      return { reflectByDraft: rest };
    });
  },
}));

export function useConsumeTurnReflectOpen({
  environmentId,
  activeThreadId,
  draftKey,
  enabled,
  onOpenPicker,
}: {
  readonly environmentId: string;
  readonly activeThreadId: string | null;
  readonly draftKey: string;
  readonly enabled: boolean;
  readonly onOpenPicker: () => void;
}): void {
  const targetThreadKey = activeThreadId
    ? turnReflectThreadKey(environmentId, activeThreadId)
    : null;
  const pendingNonce = useMemoryAssistStore((state) =>
    targetThreadKey !== null && state.pendingTurnReflectRequest?.threadKey === targetThreadKey
      ? state.pendingTurnReflectRequest.nonce
      : null,
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- consumes one-shot turn-context reflect open request for the active thread and opens the composer's shared memory reflect dialog
  useEffect(() => {
    if (!enabled || targetThreadKey === null || pendingNonce === null) return;
    const store = useMemoryAssistStore.getState();
    const consumed = store.consumeTurnReflectRequest(targetThreadKey);
    if (!consumed) return;
    store.activateTurnReflect(draftKey, consumed.snapshot);
    onOpenPicker();
  }, [enabled, targetThreadKey, pendingNonce, draftKey, onOpenPicker]);
}

export function useMemoryPrefs(): HindsightMemoryPrefs {
  return useMemoryAssistStore((state) => state.prefs);
}

export function useMemoryBanks() {
  const banks = useMemoryAssistStore((state) => state.banks);
  const status = useMemoryAssistStore((state) => state.banksStatus);
  const error = useMemoryAssistStore((state) => state.banksError);
  return { banks, status, error };
}

export function useDraftSelectedMemories(draftKey: string): readonly SelectedMemoryItem[] {
  return useMemoryAssistStore((state) => state.selectedByDraft[draftKey] ?? EMPTY_SELECTED);
}

export function useDraftMemoryReflect(draftKey: string): MemoryDraftReflectState {
  return useMemoryAssistStore((state) => state.reflectByDraft[draftKey] ?? IDLE_REFLECT);
}
