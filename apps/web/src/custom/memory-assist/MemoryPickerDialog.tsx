/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom workbench Hindsight reflect dialog */
import {
  BrainIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  CopyIcon,
  DatabaseIcon,
  FileTextIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  SearchIcon,
  SlidersHorizontalIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Spinner } from "../../components/ui/spinner";
import { Switch } from "../../components/ui/switch";
import { Textarea } from "../../components/ui/textarea";
import { SkillMarkdownView } from "../skill-search/SkillMarkdownView";
import type { HindsightBudget, HindsightFactType, HindsightTagsMatch } from "../workbench/api";
import {
  MemoryDetailDialog,
  detailFromReflectMemory,
  detailFromReflectMentalModel,
  type MemoryDetailRecord,
} from "./MemoryDetailDialog";
import { SearchableMultiSelect, type SearchableMultiSelectOption } from "./SearchableMultiSelect";
import { buildGroupedMemoryTagOptions } from "./memoryTagGroups";
import {
  HINDSIGHT_BUDGET_LABELS,
  HINDSIGHT_FACT_TYPE_LABELS,
  bankScopeKey,
  countActiveReflectAdvancedOptions,
  formatMemorySummary,
  formatMemoryTimestamp,
  parseMemoryText,
  selectItemFromReflectAnswer,
  selectItemFromReflectMemory,
  selectItemFromReflectMentalModel,
  splitMemoryTags,
  useDraftMemoryReflect,
  useDraftSelectedMemories,
  useMemoryAssistStore,
  useMemoryBanks,
  useMemoryPrefs,
} from "./memoryAssistStore";
import { countTurnReflectSubmittedChars } from "./turnContextExtractor";
import { useElapsedSeconds } from "./useElapsedSeconds";
import { useMemoryBankOptions } from "./useMemoryBankOptions";

const FACT_TYPES: readonly HindsightFactType[] = ["world", "experience", "observation"];
const BUDGETS: readonly HindsightBudget[] = ["low", "mid", "high"];
const TOKEN_PRESETS = [1024, 2048, 4096, 8192] as const;
const TURN_REFLECT_QUICK_PROMPTS = [
  "这轮遗漏了什么吗？",
  "历史上我是怎么处理的？",
  "和项目既有规范或决策有冲突吗？",
] as const;

function isLikelyCurrentTurnMemory(
  raw: { readonly mentionedAt: string | null; readonly occurredStart: string | null },
  turnStartedAt: string | null,
): boolean {
  if (!turnStartedAt) return false;
  const turnStartMs = Date.parse(turnStartedAt);
  if (!Number.isFinite(turnStartMs)) return false;
  for (const iso of [raw.mentionedAt, raw.occurredStart]) {
    if (!iso) continue;
    const ms = Date.parse(iso);
    if (Number.isFinite(ms) && ms >= turnStartMs) return true;
  }
  return false;
}

function formatDurationMs(ms: number): string {
  if (ms >= 1000) return `${(ms / 1000).toFixed(1)}s`;
  return `${String(Math.round(ms))}ms`;
}

function validateSchemaText(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return '必须是一个 JSON 对象（例如 {"type": "object", ...}）';
    }
    return null;
  } catch {
    return "JSON 语法无效，请检查引号与括号";
  }
}

export interface MemoryPickerDialogProps {
  readonly draftKey: string;
  readonly environmentId: string;
  readonly projectCwd: string | null;
  readonly onClose: () => void;
}

export function MemoryPickerDialog({
  draftKey,
  environmentId,
  projectCwd,
  onClose,
}: MemoryPickerDialogProps) {
  const prefs = useMemoryPrefs();
  const { banks, status: banksStatus, error: banksError } = useMemoryBanks();
  const resolvedBankForScope = useMemoryAssistStore((state) => state.resolvedBankForScope);
  const draftReflect = useDraftMemoryReflect(draftKey);
  const selectedItems = useDraftSelectedMemories(draftKey);
  const setBankId = useMemoryAssistStore((state) => state.setBankId);
  const updateReflectParams = useMemoryAssistStore((state) => state.updateReflectParams);
  const resetReflectAdvancedParams = useMemoryAssistStore(
    (state) => state.resetReflectAdvancedParams,
  );
  const ensureBanks = useMemoryAssistStore((state) => state.ensureBanks);
  const detachTurnContext = useMemoryAssistStore((state) => state.detachTurnContext);
  const updateTurnContextOptions = useMemoryAssistStore((state) => state.updateTurnContextOptions);
  const toggleItem = useMemoryAssistStore((state) => state.toggleItem);
  const selectAllItems = useMemoryAssistStore((state) => state.selectAllItems);
  const setItems = useMemoryAssistStore((state) => state.setItems);
  const runReflect = useMemoryAssistStore((state) => state.runReflect);
  const cancelReflect = useMemoryAssistStore((state) => state.cancelReflect);

  const scopeKey = bankScopeKey(environmentId, projectCwd);
  const scopedBankId =
    resolvedBankForScope?.scopeKey === scopeKey ? resolvedBankForScope.bankId : null;

  const [query, setQuery] = useState(() => draftReflect.query);
  const [detailTarget, setDetailTarget] = useState<MemoryDetailRecord | null>(null);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [contextExpanded, setContextExpanded] = useState(false);
  const [maxTokensInput, setMaxTokensInput] = useState(() => String(prefs.reflect.maxTokens));
  const [schemaOpen, setSchemaOpen] = useState(
    () => prefs.reflect.responseSchemaText.trim().length > 0,
  );
  const [copiedJson, setCopiedJson] = useState(false);
  const copyTimerRef = useRef<number | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const prevContextKeyRef = useRef<string | null>(draftReflect.contextKey);
  const detachedInDialogRef = useRef(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads available Hindsight banks and defaults to current project's bound bank when dialog mounts
  useEffect(() => {
    void ensureBanks(environmentId, { projectCwd });
  }, [environmentId, projectCwd, ensureBanks]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- syncs local input and focus when switching between turn-context sources or normal reflect mode while the dialog stays open
  useEffect(() => {
    if (prevContextKeyRef.current === draftReflect.contextKey) return;
    prevContextKeyRef.current = draftReflect.contextKey;
    setContextExpanded(false);
    if (detachedInDialogRef.current) {
      detachedInDialogRef.current = false;
      inputRef.current?.focus();
      return;
    }
    setQuery(draftReflect.query);
    inputRef.current?.focus();
  }, [draftReflect.contextKey, draftReflect.query]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cleans up structured JSON copy timer on unmount
  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    },
    [],
  );

  const { data: bankOptions, loading: bankOptionsLoading } = useMemoryBankOptions(
    environmentId,
    scopedBankId,
    optionsOpen,
  );

  const tagSelectOptions: SearchableMultiSelectOption[] = buildGroupedMemoryTagOptions(
    bankOptions?.tags ?? [],
  );

  const mentalModelSelectOptions: SearchableMultiSelectOption[] = (
    bankOptions?.mentalModels ?? []
  ).map((model) => ({
    value: model.id,
    label: model.name,
    sublabel: model.id,
    badge: model.isPage ? "页面" : "心智模型",
  }));

  const running = draftReflect.status === "loading";
  const runError = draftReflect.status === "error" ? draftReflect.error : null;
  const elapsedSeconds = useElapsedSeconds(running ? draftReflect.startedAt : null);
  const result = draftReflect.result;
  const turnContext = draftReflect.turnContext;
  const submittedContextChars = turnContext
    ? countTurnReflectSubmittedChars(turnContext, {
        includeAnswer: draftReflect.includeAnswer,
        includeChangedFiles: draftReflect.includeChangedFiles,
      })
    : 0;
  const followUpOccurrenceCounts = new Map<string, number>();
  const followUpPreviewItems = (turnContext?.userFollowUps ?? []).map((text) => {
    const count = (followUpOccurrenceCounts.get(text) ?? 0) + 1;
    followUpOccurrenceCounts.set(text, count);
    return { key: `${text}\u0000${String(count)}`, text };
  });
  const resultFromDetachedContext =
    result !== null &&
    draftReflect.resultContextKey !== null &&
    draftReflect.resultContextKey !== draftReflect.contextKey;
  const evidenceTurnStartedAt =
    draftReflect.resultTurnStartedAt ??
    (draftReflect.resultContextKey !== null ? (turnContext?.turnStartedAt ?? null) : null);

  const activeAdvancedCount = countActiveReflectAdvancedOptions(prefs.reflect);
  const schemaError = validateSchemaText(prefs.reflect.responseSchemaText);

  const selectedKeys = new Set(selectedItems.map((item) => item.key));
  const answerItem = result ? selectItemFromReflectAnswer(result) : null;
  const answerSelected = answerItem !== null && selectedKeys.has(answerItem.key);

  const memoryEntries = result
    ? result.basedOn.memories.map((raw) => ({
        raw,
        item: selectItemFromReflectMemory(raw),
        parsed: parseMemoryText(raw.text),
      }))
    : [];

  const mentalModelEntries = result
    ? result.basedOn.mentalModels.map((raw) => ({
        raw,
        item: selectItemFromReflectMentalModel(raw),
      }))
    : [];

  const allEvidenceItems = [
    ...memoryEntries.map((entry) => entry.item),
    ...mentalModelEntries.map((entry) => entry.item),
  ];

  const structuredOutputText =
    result && result.structuredOutput !== undefined && result.structuredOutput !== null
      ? JSON.stringify(result.structuredOutput, null, 2)
      : null;

  const toggleFactType = (type: HindsightFactType) => {
    const current = prefs.reflect.factTypes;
    if (current.includes(type)) {
      if (current.length <= 1) return;
      updateReflectParams({ factTypes: current.filter((entry) => entry !== type) });
    } else {
      updateReflectParams({ factTypes: [...current, type] });
    }
  };

  const submitDisabled =
    running || !query.trim() || prefs.reflect.factTypes.length === 0 || schemaError !== null;

  const handleSubmitReflect = () => {
    if (submitDisabled) return;
    void runReflect(draftKey, {
      environmentId,
      query,
      projectCwd,
      bankIdOverride: scopedBankId,
    });
  };

  const handleDetachTurnContext = () => {
    detachedInDialogRef.current = true;
    setContextExpanded(false);
    detachTurnContext(draftKey);
  };

  const handleCopyStructuredOutput = async () => {
    if (!structuredOutputText) return;
    try {
      await navigator.clipboard.writeText(structuredOutputText);
      setCopiedJson(true);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedJson(false);
        copyTimerRef.current = null;
      }, 1500);
    } catch {
      // Ignore clipboard failures in restricted environments.
    }
  };

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4"
      onMouseDown={(event) => {
        if (detailTarget !== null) return;
        if (event.target === event.currentTarget) onClose();
      }}
      onKeyDown={(event) => {
        if (detailTarget !== null) return;
        if (event.key === "Escape") {
          event.preventDefault();
          onClose();
          return;
        }
        if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
          event.preventDefault();
          onClose();
        }
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="记忆反思"
        className="flex h-[min(88dvh,780px)] w-full max-w-3xl animate-step-in flex-col overflow-hidden rounded-xl border border-border bg-card text-card-foreground shadow-xl"
      >
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-4 py-3">
          <div className="flex items-center gap-2">
            <BrainIcon className="size-4 text-primary" />
            <h2 className="text-base font-semibold">记忆反思</h2>
          </div>
          <Button type="button" size="icon-xs" variant="ghost" onClick={onClose} aria-label="关闭">
            <XIcon className="size-4" />
          </Button>
        </div>

        <div className="shrink-0 space-y-2.5 border-b border-border/70 px-4 py-3">
          <div className="flex items-center gap-2">
            {running ? (
              <Spinner className="size-4 shrink-0" />
            ) : (
              <SearchIcon className="size-4 shrink-0 text-muted-foreground" />
            )}
            <Input
              ref={inputRef}
              autoFocus
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (
                  event.key === "Enter" &&
                  !event.metaKey &&
                  !event.ctrlKey &&
                  !event.nativeEvent.isComposing
                ) {
                  event.preventDefault();
                  event.stopPropagation();
                  handleSubmitReflect();
                }
              }}
              placeholder="输入问题…"
              className="min-w-0 flex-1"
            />
            {query.length > 0 && !running ? (
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-label="清空输入"
                onClick={() => setQuery("")}
              >
                <XIcon className="size-3.5" />
              </Button>
            ) : null}
            {running ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() => cancelReflect(draftKey)}
              >
                停止
              </Button>
            ) : (
              <Button
                type="button"
                size="xs"
                disabled={submitDisabled}
                onClick={handleSubmitReflect}
              >
                反思
              </Button>
            )}
          </div>

          {turnContext ? (
            <div
              data-turn-context-card="true"
              className="rounded-lg border border-border/80 bg-secondary/25 px-3 py-2 text-xs"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                  <span className="shrink-0 font-medium text-foreground">已带入本轮上下文</span>
                  <span className="min-w-0 truncate text-muted-foreground">
                    {turnContext.contextLabel}
                  </span>
                  <span
                    data-turn-context-chars="true"
                    className="shrink-0 tabular-nums text-muted-foreground"
                  >
                    {String(submittedContextChars)} 字
                  </span>
                  {turnContext.interrupted ? (
                    <Badge variant="warning" size="sm">
                      已中断
                    </Badge>
                  ) : null}
                  {turnContext.incomplete ? (
                    <Badge variant="warning" size="sm">
                      未找到本轮提问
                    </Badge>
                  ) : null}
                  {turnContext.filesIncomplete ? (
                    <Badge variant="secondary" size="sm">
                      文件列表不完整
                    </Badge>
                  ) : null}
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    aria-expanded={contextExpanded}
                    onClick={() => setContextExpanded((prev) => !prev)}
                  >
                    {contextExpanded ? (
                      <>
                        收起
                        <ChevronUpIcon className="size-3.5" />
                      </>
                    ) : (
                      <>
                        展开
                        <ChevronDownIcon className="size-3.5" />
                      </>
                    )}
                  </Button>
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost"
                    aria-label="移除本轮上下文"
                    onClick={handleDetachTurnContext}
                  >
                    <XIcon className="size-3.5" />
                  </Button>
                </div>
              </div>

              {turnContext.assistantAnswer.length > 0 || turnContext.changedFiles.length > 0 ? (
                <div className="mt-1.5 flex flex-wrap items-center gap-3">
                  {turnContext.assistantAnswer.length > 0 ? (
                    <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground">
                      <Switch
                        size="sm"
                        checked={draftReflect.includeAnswer}
                        aria-label="含助手回答"
                        onCheckedChange={(checked) =>
                          updateTurnContextOptions(draftKey, { includeAnswer: Boolean(checked) })
                        }
                      />
                      <span>含助手回答</span>
                    </label>
                  ) : null}
                  {turnContext.changedFiles.length > 0 ? (
                    <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground">
                      <Switch
                        size="sm"
                        checked={draftReflect.includeChangedFiles}
                        aria-label={`含改动文件 (${String(turnContext.changedFiles.length)})`}
                        onCheckedChange={(checked) =>
                          updateTurnContextOptions(draftKey, {
                            includeChangedFiles: Boolean(checked),
                          })
                        }
                      />
                      <span>含改动文件 ({String(turnContext.changedFiles.length)})</span>
                    </label>
                  ) : null}
                </div>
              ) : null}

              {contextExpanded ? (
                <div
                  data-turn-context-preview="true"
                  className="mt-2 max-h-48 space-y-2 overflow-y-auto border-t border-border/60 pt-2 pr-1 text-xs"
                >
                  {turnContext.userPrompt ? (
                    <div className="space-y-0.5">
                      <div className="font-medium text-muted-foreground">本轮提问</div>
                      <p className="whitespace-pre-wrap break-words text-foreground/90">
                        {turnContext.userPrompt}
                      </p>
                    </div>
                  ) : null}
                  {followUpPreviewItems.length > 0 ? (
                    <div className="space-y-0.5">
                      <div className="font-medium text-muted-foreground">补充插话</div>
                      <ul className="space-y-1 text-foreground/85">
                        {followUpPreviewItems.map((followUp) => (
                          <li key={followUp.key} className="whitespace-pre-wrap break-words">
                            • {followUp.text}
                          </li>
                        ))}
                      </ul>
                    </div>
                  ) : null}
                  {turnContext.assistantAnswer ? (
                    <div className="space-y-0.5">
                      <div className="flex items-center gap-1.5 font-medium text-muted-foreground">
                        <span>助手回答摘录</span>
                        {!draftReflect.includeAnswer ? <span>（当前未包含）</span> : null}
                      </div>
                      <p
                        className={
                          draftReflect.includeAnswer
                            ? "whitespace-pre-wrap break-words text-foreground/85"
                            : "whitespace-pre-wrap break-words text-muted-foreground line-through"
                        }
                      >
                        {turnContext.assistantAnswer}
                      </p>
                    </div>
                  ) : null}
                  {turnContext.changedFiles.length > 0 ? (
                    <div className="space-y-0.5">
                      <div className="flex items-center gap-1.5 font-medium text-muted-foreground">
                        <span>改动文件</span>
                        {!draftReflect.includeChangedFiles ? <span>（当前未包含）</span> : null}
                      </div>
                      <ul
                        className={
                          draftReflect.includeChangedFiles
                            ? "space-y-0.5 font-mono text-foreground/85"
                            : "space-y-0.5 font-mono text-muted-foreground line-through"
                        }
                      >
                        {turnContext.changedFiles.map((file) => (
                          <li key={file.path} className="truncate">
                            {file.path}
                            {file.additions !== undefined || file.deletions !== undefined
                              ? ` (+${String(file.additions ?? 0)}/-${String(file.deletions ?? 0)})`
                              : ""}
                          </li>
                        ))}
                      </ul>
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}

          {turnContext && query.trim().length === 0 && !running ? (
            <div
              data-turn-context-quick-prompts="true"
              className="flex flex-wrap items-center gap-1.5"
            >
              {TURN_REFLECT_QUICK_PROMPTS.map((preset) => (
                <Button
                  key={preset}
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={() => {
                    setQuery(preset);
                    inputRef.current?.focus();
                  }}
                >
                  {preset}
                </Button>
              ))}
            </div>
          ) : null}

          <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
            <div className="flex min-w-0 flex-1 items-center gap-1.5">
              <DatabaseIcon className="size-3.5 shrink-0 text-muted-foreground" />
              <select
                aria-label="选择记忆库"
                value={scopedBankId ?? ""}
                onChange={(event) => setBankId(event.target.value || null, scopeKey)}
                className="h-8 min-w-36 max-w-60 flex-1 rounded-md border border-border bg-background px-2.5 text-sm text-foreground outline-none focus:border-primary"
              >
                {banks.length === 0 || (scopedBankId === null && banksStatus === "loading") ? (
                  <option value="">
                    {banksStatus === "loading" ? "加载记忆库…" : "暂无记忆库"}
                  </option>
                ) : null}
                {banks.map((bank) => (
                  <option key={bank.bankId} value={bank.bankId}>
                    {bank.bankId}（{bank.factCount}）
                  </option>
                ))}
              </select>
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                disabled={banksStatus === "loading"}
                onClick={() => void ensureBanks(environmentId, { projectCwd, force: true })}
                aria-label="刷新记忆库列表"
              >
                {banksStatus === "loading" ? (
                  <Spinner className="size-3.5" />
                ) : (
                  <RefreshCwIcon className="size-3.5" />
                )}
              </Button>
            </div>

            <div className="flex shrink-0 flex-wrap items-center gap-3">
              <div className="flex items-center gap-1.5">
                <span className="text-xs font-medium text-muted-foreground">预算</span>
                <div className="flex items-center gap-0.5 rounded-md border border-border bg-secondary/40 p-0.5">
                  {BUDGETS.map((budget) => (
                    <button
                      key={budget}
                      type="button"
                      aria-pressed={prefs.reflect.budget === budget}
                      onClick={() => updateReflectParams({ budget })}
                      className={
                        prefs.reflect.budget === budget
                          ? "rounded bg-background px-2.5 py-0.5 text-xs font-medium text-foreground shadow-2xs"
                          : "rounded px-2.5 py-0.5 text-xs text-muted-foreground hover:text-foreground"
                      }
                    >
                      {HINDSIGHT_BUDGET_LABELS[budget]}
                    </button>
                  ))}
                </div>
              </div>

              <div className="flex items-center gap-1.5">
                <span className="text-xs font-medium text-muted-foreground">事实类型</span>
                <div className="flex items-center gap-1">
                  {FACT_TYPES.map((type) => {
                    const active = prefs.reflect.factTypes.includes(type);
                    return (
                      <button
                        key={type}
                        type="button"
                        aria-pressed={active}
                        onClick={() => toggleFactType(type)}
                        className={`rounded-full border px-2.5 py-0.5 text-xs transition-colors ${
                          active
                            ? "border-primary/45 bg-primary/12 font-medium text-primary"
                            : "border-border bg-secondary/40 text-muted-foreground hover:text-foreground"
                        }`}
                      >
                        {HINDSIGHT_FACT_TYPE_LABELS[type]}
                      </button>
                    );
                  })}
                </div>
              </div>

              <button
                type="button"
                aria-expanded={optionsOpen}
                data-reflect-options-toggle="true"
                onClick={() => setOptionsOpen((prev) => !prev)}
                className={`inline-flex h-7 items-center gap-1.5 rounded-md border px-2.5 text-xs font-medium transition-colors ${
                  optionsOpen || activeAdvancedCount > 0
                    ? "border-primary/45 bg-primary/10 text-primary"
                    : "border-border bg-background text-foreground/85 hover:bg-accent"
                }`}
              >
                <SlidersHorizontalIcon className="size-3.5" />
                选项
                {activeAdvancedCount > 0 ? (
                  <span
                    data-reflect-options-badge="true"
                    className="rounded-full bg-primary px-1.5 text-xs font-semibold tabular-nums text-primary-foreground"
                  >
                    {activeAdvancedCount}
                  </span>
                ) : null}
                {optionsOpen ? (
                  <ChevronUpIcon className="size-3.5" />
                ) : (
                  <ChevronDownIcon className="size-3.5" />
                )}
              </button>
            </div>
          </div>

          {optionsOpen ? (
            <div
              data-reflect-options-panel="true"
              className="space-y-3 rounded-lg border border-border/80 bg-secondary/20 p-3.5 text-sm"
            >
              <div className="flex items-center justify-between gap-2 border-b border-border/50 pb-2">
                <span className="text-xs font-semibold text-foreground">高级选项</span>
                <button
                  type="button"
                  disabled={activeAdvancedCount === 0}
                  onClick={() => {
                    resetReflectAdvancedParams();
                    setMaxTokensInput("4096");
                    setSchemaOpen(false);
                  }}
                  className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground disabled:opacity-45"
                >
                  <RotateCcwIcon className="size-3" />
                  重置默认
                </button>
              </div>

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                {/* 左栏：回答 */}
                <div className="space-y-3">
                  <div className="text-xs font-semibold text-foreground/80">回答</div>

                  <div className="space-y-1.5">
                    <label
                      htmlFor="reflect-max-tokens"
                      className="block text-sm font-medium text-foreground"
                    >
                      最大令牌数
                    </label>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <div className="w-28">
                        <Input
                          id="reflect-max-tokens"
                          type="number"
                          min={256}
                          max={32768}
                          size="sm"
                          value={maxTokensInput}
                          onChange={(event) => {
                            const raw = event.currentTarget.value;
                            setMaxTokensInput(raw);
                            const parsed = Number.parseInt(raw, 10);
                            if (Number.isInteger(parsed) && parsed >= 256 && parsed <= 32_768) {
                              updateReflectParams({ maxTokens: parsed });
                            }
                          }}
                          onBlur={() => {
                            setMaxTokensInput(String(prefs.reflect.maxTokens));
                          }}
                        />
                      </div>
                      {TOKEN_PRESETS.map((preset) => (
                        <button
                          key={preset}
                          type="button"
                          onClick={() => {
                            updateReflectParams({ maxTokens: preset });
                            setMaxTokensInput(String(preset));
                          }}
                          className={
                            prefs.reflect.maxTokens === preset
                              ? "rounded border border-primary/50 bg-primary/12 px-2 py-0.5 font-mono text-xs font-medium text-primary"
                              : "rounded border border-border bg-background px-2 py-0.5 font-mono text-xs text-muted-foreground hover:text-foreground"
                          }
                        >
                          {preset}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="flex items-center justify-between gap-3">
                    <span className="text-sm font-medium text-foreground">包含来源</span>
                    <Switch
                      checked={prefs.reflect.includeFacts}
                      aria-label="包含来源"
                      onCheckedChange={(checked) =>
                        updateReflectParams({ includeFacts: Boolean(checked) })
                      }
                    />
                  </div>

                  <div className="flex items-center justify-between gap-3">
                    <span className="text-sm font-medium text-foreground">包含工具</span>
                    <Switch
                      checked={prefs.reflect.includeToolCalls}
                      aria-label="包含工具"
                      onCheckedChange={(checked) =>
                        updateReflectParams({ includeToolCalls: Boolean(checked) })
                      }
                    />
                  </div>

                  <div className="space-y-1.5">
                    <button
                      type="button"
                      aria-expanded={schemaOpen}
                      onClick={() => setSchemaOpen((prev) => !prev)}
                      className="inline-flex items-center gap-1 text-sm font-medium text-primary hover:underline"
                    >
                      结构化输出模式
                      {schemaOpen ? (
                        <ChevronUpIcon className="size-3.5" />
                      ) : (
                        <ChevronDownIcon className="size-3.5" />
                      )}
                    </button>
                    {schemaOpen ? (
                      <div className="space-y-1">
                        <Textarea
                          id="reflect-response-schema"
                          aria-label="结构化输出模式 JSON Schema"
                          rows={3}
                          value={prefs.reflect.responseSchemaText}
                          onChange={(event) =>
                            updateReflectParams({
                              responseSchemaText: event.currentTarget.value,
                            })
                          }
                          placeholder='{"type":"object","properties":{"summary":{"type":"string"}}}'
                        />
                        {schemaError ? (
                          <div className="text-xs text-destructive">{schemaError}</div>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                </div>

                {/* 右栏：范围 */}
                <div className="space-y-3">
                  <div className="text-xs font-semibold text-foreground/80">范围</div>

                  <div className="space-y-1.5">
                    <label
                      htmlFor="reflect-tags-select"
                      className="block text-sm font-medium text-foreground"
                    >
                      标签
                    </label>
                    <SearchableMultiSelect
                      id="reflect-tags-select"
                      ariaLabel="反思标签"
                      dataTestId="reflect-tags"
                      values={prefs.reflect.tags}
                      options={tagSelectOptions}
                      allowCustom
                      loading={bankOptionsLoading}
                      placeholder="搜索或输入标签…"
                      emptyText="暂无已有标签，可直接输入添加"
                      onChange={(next) => updateReflectParams({ tags: next })}
                    />
                  </div>

                  <div className="space-y-1.5">
                    <label
                      htmlFor="reflect-tags-match"
                      className="block text-sm font-medium text-foreground"
                    >
                      标签匹配
                    </label>
                    <select
                      id="reflect-tags-match"
                      aria-label="标签匹配"
                      value={prefs.reflect.tagsMatch}
                      onChange={(event) =>
                        updateReflectParams({
                          tagsMatch: event.currentTarget.value as HindsightTagsMatch,
                        })
                      }
                      className="h-9 w-full rounded-md border border-border bg-background px-2.5 text-sm text-foreground outline-none focus:border-primary"
                    >
                      <option value="any">任意（含未标记）</option>
                      <option value="all">全部（含未标记）</option>
                      <option value="any_strict">任意（严格）</option>
                      <option value="all_strict">全部（严格）</option>
                      <option value="exact">精确匹配</option>
                    </select>
                  </div>

                  <div className="flex items-center justify-between gap-3">
                    <span className="text-sm font-medium text-foreground">排除心智模型</span>
                    <Switch
                      checked={prefs.reflect.excludeMentalModels}
                      aria-label="排除心智模型"
                      onCheckedChange={(checked) =>
                        updateReflectParams({ excludeMentalModels: Boolean(checked) })
                      }
                    />
                  </div>

                  <div className="space-y-1.5">
                    <label
                      htmlFor="reflect-exclude-models"
                      className="block text-sm font-medium text-foreground"
                    >
                      排除的心智模型
                    </label>
                    <SearchableMultiSelect
                      id="reflect-exclude-models"
                      ariaLabel="排除的心智模型"
                      dataTestId="reflect-exclude-models"
                      values={prefs.reflect.excludeMentalModelIds}
                      options={mentalModelSelectOptions}
                      allowCustom={false}
                      disabled={prefs.reflect.excludeMentalModels}
                      loading={bankOptionsLoading}
                      placeholder={
                        prefs.reflect.excludeMentalModels
                          ? "已排除全部心智模型"
                          : "按名称搜索要排除的模型…"
                      }
                      emptyText="暂无可选心智模型"
                      onChange={(next) => updateReflectParams({ excludeMentalModelIds: next })}
                    />
                  </div>
                </div>
              </div>
            </div>
          ) : null}

          {banksError ? (
            <div className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">
              {banksError}
            </div>
          ) : null}

          {runError ? (
            <div className="flex items-center justify-between gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">
              <span className="truncate">{runError}</span>
              <button
                type="button"
                onClick={handleSubmitReflect}
                className="shrink-0 font-medium underline-offset-2 hover:underline"
              >
                重试
              </button>
            </div>
          ) : null}
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3.5">
          {running ? (
            <div className="flex flex-col items-center justify-center gap-2.5 py-16 text-sm text-muted-foreground">
              <div className="inline-flex items-center gap-2 tabular-nums text-foreground">
                <Spinner className="size-4" />
                <span>反思中 {String(elapsedSeconds)}s</span>
              </div>
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() => cancelReflect(draftKey)}
              >
                停止
              </Button>
            </div>
          ) : !result ? (
            <div className="py-16 text-center text-sm text-muted-foreground">输入问题开始反思</div>
          ) : (
            <div className="space-y-4">
              {resultFromDetachedContext ? (
                <div
                  data-turn-context-detached-hint="true"
                  className="rounded-md border border-border/60 bg-secondary/20 px-3 py-1.5 text-xs text-muted-foreground"
                >
                  基于已移除的本轮上下文
                </div>
              ) : null}

              {result.usage || result.trace ? (
                <div
                  data-reflect-metrics="true"
                  className="flex flex-wrap items-center gap-x-3.5 gap-y-1 rounded-md border border-border/60 bg-secondary/25 px-3 py-2 text-xs tabular-nums text-foreground/80"
                >
                  {result.usage ? (
                    <>
                      <span>输入 {result.usage.inputTokens}</span>
                      <span>输出 {result.usage.outputTokens}</span>
                    </>
                  ) : null}
                  {result.trace ? (
                    <>
                      <span>
                        工具调用 {result.trace.toolCallsCount} 次（
                        {formatDurationMs(result.trace.toolCallsDurationMs)}）
                      </span>
                      <span>
                        LLM {result.trace.llmCallsCount} 次（
                        {formatDurationMs(result.trace.llmCallsDurationMs)}）
                      </span>
                    </>
                  ) : null}
                </div>
              ) : null}

              <section className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-sm font-semibold text-foreground">回答</h3>
                  {answerItem ? (
                    <button
                      type="button"
                      aria-pressed={answerSelected}
                      onClick={() => toggleItem(draftKey, answerItem)}
                      className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium transition-colors ${
                        answerSelected
                          ? "border-primary/45 bg-primary/12 text-primary"
                          : "border-border bg-background text-foreground hover:bg-accent"
                      }`}
                    >
                      <span
                        className={`flex size-3.5 items-center justify-center rounded border ${
                          answerSelected
                            ? "border-primary bg-primary text-primary-foreground"
                            : "border-border bg-background"
                        }`}
                      >
                        {answerSelected ? <CheckIcon className="size-2.5" /> : null}
                      </span>
                      附带反思回答
                    </button>
                  ) : null}
                </div>
                <div
                  data-reflect-answer="true"
                  className="rounded-lg border border-border/70 bg-background/60 px-4 py-3"
                >
                  <SkillMarkdownView markdown={result.text} />
                </div>
              </section>

              {structuredOutputText ? (
                <section data-reflect-structured-output="true" className="space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="text-sm font-semibold text-foreground">结构化输出</h3>
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      onClick={() => void handleCopyStructuredOutput()}
                    >
                      {copiedJson ? (
                        <>
                          <CheckIcon className="size-3.5 text-primary" />
                          已复制
                        </>
                      ) : (
                        <>
                          <CopyIcon className="size-3.5" />
                          复制 JSON
                        </>
                      )}
                    </Button>
                  </div>
                  <pre className="max-h-60 overflow-auto rounded-lg border border-border/70 bg-background px-3.5 py-3 font-mono text-sm leading-6 text-foreground">
                    <code>{structuredOutputText}</code>
                  </pre>
                </section>
              ) : null}

              <section className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <h3 className="text-sm font-semibold text-foreground">依据记忆</h3>
                    <span className="rounded bg-secondary px-2 py-0.5 text-xs tabular-nums text-foreground/80">
                      {allEvidenceItems.length}
                    </span>
                  </div>
                  {allEvidenceItems.length > 1 ? (
                    <button
                      type="button"
                      onClick={() => selectAllItems(draftKey, allEvidenceItems)}
                      className="text-xs font-medium text-primary hover:underline"
                    >
                      全选
                    </button>
                  ) : null}
                </div>

                {allEvidenceItems.length === 0 ? (
                  <p className="text-sm text-muted-foreground">
                    {!prefs.reflect.includeFacts
                      ? "无引用依据（已关闭「包含来源」，可开启以查看依据记忆）"
                      : "无引用依据"}
                  </p>
                ) : (
                  <div className="space-y-2">
                    {mentalModelEntries.map(({ raw, item }) => {
                      const checked = selectedKeys.has(item.key);
                      return (
                        <div
                          key={item.key}
                          className={`rounded-lg border px-3.5 py-2.5 transition-colors ${
                            checked
                              ? "border-primary/45 bg-primary/8"
                              : "border-border/70 bg-background/60 hover:bg-accent/30"
                          }`}
                        >
                          <div className="flex items-start gap-2.5">
                            <button
                              type="button"
                              aria-label={checked ? `取消选择 ${raw.name}` : `选择 ${raw.name}`}
                              onClick={() => toggleItem(draftKey, item)}
                              className={`mt-0.5 flex size-4 shrink-0 items-center justify-center rounded border transition-colors ${
                                checked
                                  ? "border-primary bg-primary text-primary-foreground"
                                  : "border-border bg-background hover:border-primary/60"
                              }`}
                            >
                              {checked ? <CheckIcon className="size-3" /> : null}
                            </button>
                            <button
                              type="button"
                              onClick={() => setDetailTarget(detailFromReflectMentalModel(raw))}
                              className="min-w-0 flex-1 text-left"
                            >
                              <div className="flex items-center gap-1.5 text-sm font-medium text-foreground">
                                <FileTextIcon className="size-3.5 shrink-0 text-primary" />
                                <span className="truncate">{raw.name}</span>
                                <span className="shrink-0 rounded bg-secondary px-1.5 py-0.5 text-xs font-normal text-muted-foreground">
                                  知识页
                                </span>
                              </div>
                              <p className="mt-1 line-clamp-2 text-sm text-muted-foreground">
                                {formatMemorySummary(raw.text, 100)}
                              </p>
                            </button>
                          </div>
                        </div>
                      );
                    })}

                    {memoryEntries.map(({ raw, item, parsed }) => {
                      const checked = selectedKeys.has(item.key);
                      const when = formatMemoryTimestamp(raw.mentionedAt || raw.occurredStart);
                      const { displayTags } = splitMemoryTags(raw.tags);
                      const likelyCurrentTurn = isLikelyCurrentTurnMemory(
                        raw,
                        evidenceTurnStartedAt,
                      );

                      return (
                        <div
                          key={item.key}
                          className={`rounded-lg border px-3.5 py-2.5 transition-colors ${
                            checked
                              ? "border-primary/45 bg-primary/8"
                              : "border-border/70 bg-background/60 hover:bg-accent/30"
                          }`}
                        >
                          <div className="flex items-start gap-2.5">
                            <button
                              type="button"
                              aria-label={checked ? "取消选择该记忆" : "选择该记忆"}
                              onClick={() => toggleItem(draftKey, item)}
                              className={`mt-0.5 flex size-4 shrink-0 items-center justify-center rounded border transition-colors ${
                                checked
                                  ? "border-primary bg-primary text-primary-foreground"
                                  : "border-border bg-background hover:border-primary/60"
                              }`}
                            >
                              {checked ? <CheckIcon className="size-3" /> : null}
                            </button>
                            <button
                              type="button"
                              onClick={() => setDetailTarget(detailFromReflectMemory(raw))}
                              className="min-w-0 flex-1 text-left"
                            >
                              <p className="line-clamp-3 whitespace-pre-wrap break-words text-sm leading-relaxed text-foreground">
                                {parsed.body}
                              </p>
                              <div className="mt-1.5 flex items-center gap-1.5 text-xs">
                                <span className="shrink-0 rounded bg-secondary px-1.5 py-0.5 font-medium text-foreground">
                                  {HINDSIGHT_FACT_TYPE_LABELS[raw.type] ?? raw.type}
                                </span>
                                {likelyCurrentTurn ? (
                                  <Badge variant="warning" size="sm">
                                    疑似本轮
                                  </Badge>
                                ) : null}
                                {displayTags.slice(0, 3).map((tag) => (
                                  <span
                                    key={tag}
                                    className="truncate rounded bg-secondary/60 px-1.5 py-0.5 text-muted-foreground"
                                  >
                                    #{tag}
                                  </span>
                                ))}
                                {when ? (
                                  <span className="ml-auto shrink-0 tabular-nums text-muted-foreground">
                                    {when}
                                  </span>
                                ) : null}
                              </div>
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>
            </div>
          )}
        </div>

        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-border px-4 py-3 text-sm">
          <span className="tabular-nums text-muted-foreground">
            已选 <strong className="text-foreground">{selectedItems.length}</strong> 项
          </span>
          <div className="flex items-center gap-2">
            {selectedItems.length > 0 ? (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={() => setItems(draftKey, [])}
              >
                清空
              </Button>
            ) : null}
            <Button type="button" size="xs" onClick={onClose}>
              完成
            </Button>
          </div>
        </div>
      </div>

      {detailTarget ? (
        <MemoryDetailDialog
          key={detailTarget.selectedItem.key}
          draftKey={draftKey}
          environmentId={environmentId}
          detail={detailTarget}
          onClose={() => setDetailTarget(null)}
        />
      ) : null}
    </div>,
    document.body,
  );
}
