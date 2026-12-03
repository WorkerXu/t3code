/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom workbench Hindsight memory parameters UI */
import {
  ChevronDownIcon,
  ChevronUpIcon,
  DatabaseIcon,
  LightbulbIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  SearchIcon,
} from "lucide-react";
import { useEffect, useState } from "react";

import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Spinner } from "../../components/ui/spinner";
import type { HindsightBudget, HindsightFactType, HindsightTagsMatch } from "../workbench/api";
import {
  HINDSIGHT_BUDGET_LABELS,
  HINDSIGHT_FACT_TYPE_LABELS,
  HINDSIGHT_TAGS_MATCH_OPTIONS,
  countActiveRecallOptions,
  countActiveReflectOptions,
  resolveTemporalWindow,
  type HindsightMatchMode,
  useMemoryAssistStore,
  useMemoryBanks,
  useMemoryPrefs,
} from "./memoryAssistStore";

const FACT_TYPES: readonly HindsightFactType[] = ["world", "experience", "observation"];
const BUDGETS: readonly HindsightBudget[] = ["low", "mid", "high"];

function ToggleSwitch({
  checked,
  onChange,
  ariaLabel,
}: {
  readonly checked: boolean;
  readonly onChange: (next: boolean) => void;
  readonly ariaLabel: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      onClick={() => onChange(!checked)}
      className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors ${
        checked ? "border-primary bg-primary" : "border-border bg-secondary"
      }`}
    >
      <span
        className={`inline-block size-3.5 rounded-full bg-background shadow-xs transition-transform ${
          checked ? "translate-x-4.5" : "translate-x-0.5"
        }`}
      />
    </button>
  );
}

export interface MemoryParamsFormProps {
  readonly environmentId: string;
  readonly projectCwd: string | null;
  readonly showModeSwitch?: boolean;
  readonly showBankSelector?: boolean;
  readonly defaultOptionsOpen?: boolean;
}

export function MemoryParamsForm({
  environmentId,
  projectCwd,
  showModeSwitch = false,
  showBankSelector = true,
  defaultOptionsOpen = false,
}: MemoryParamsFormProps) {
  const prefs = useMemoryPrefs();
  const {
    banks,
    status: banksStatus,
    error: banksError,
    bankPreferObservationsById,
  } = useMemoryBanks();
  const setMode = useMemoryAssistStore((state) => state.setMode);
  const setBankId = useMemoryAssistStore((state) => state.setBankId);
  const updateRecallParams = useMemoryAssistStore((state) => state.updateRecallParams);
  const updateReflectParams = useMemoryAssistStore((state) => state.updateReflectParams);
  const resetRecallParams = useMemoryAssistStore((state) => state.resetRecallParams);
  const resetReflectParams = useMemoryAssistStore((state) => state.resetReflectParams);
  const ensureBanks = useMemoryAssistStore((state) => state.ensureBanks);
  const loadBankConfig = useMemoryAssistStore((state) => state.loadBankConfig);

  const [optionsOpen, setOptionsOpen] = useState(defaultOptionsOpen);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads Hindsight bank catalog when the parameter form mounts
  useEffect(() => {
    void ensureBanks(environmentId, { projectCwd });
  }, [environmentId, projectCwd, ensureBanks]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- syncs selected bank's recall_prefer_observations default from Hindsight
  useEffect(() => {
    if (!prefs.bankId) return;
    void loadBankConfig(environmentId, prefs.bankId);
  }, [environmentId, prefs.bankId, loadBankConfig]);

  const bankPreferObservations =
    prefs.bankId !== null && prefs.bankId in bankPreferObservationsById
      ? (bankPreferObservationsById[prefs.bankId] ?? null)
      : null;

  const shownPreferObservations =
    prefs.recall.preferObservations ?? bankPreferObservations ?? false;

  const activeRecallOptions = countActiveRecallOptions(prefs.recall, bankPreferObservations);
  const activeReflectOptions = countActiveReflectOptions(prefs.reflect);
  const activeOptions = prefs.mode === "recall" ? activeRecallOptions : activeReflectOptions;

  const temporalWindow = resolveTemporalWindow(prefs.recall.windowStart, prefs.recall.windowEnd);
  const currentBudget = prefs.mode === "recall" ? prefs.recall.budget : prefs.reflect.budget;

  const toggleRecallType = (type: HindsightFactType) => {
    const current = prefs.recall.types;
    if (current.includes(type)) {
      if (current.length <= 1) return;
      updateRecallParams({ types: current.filter((item) => item !== type) });
    } else {
      updateRecallParams({ types: [...current, type] });
    }
  };

  const toggleReflectFactType = (type: HindsightFactType) => {
    const current = prefs.reflect.factTypes;
    if (current.includes(type)) {
      updateReflectParams({ factTypes: current.filter((item) => item !== type) });
    } else {
      updateReflectParams({ factTypes: [...current, type] });
    }
  };

  return (
    <div className="space-y-2 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        {showBankSelector ? (
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            <DatabaseIcon className="size-3.5 shrink-0 text-muted-foreground" />
            <select
              aria-label="选择记忆库"
              value={prefs.bankId ?? ""}
              onChange={(event) => setBankId(event.target.value || null)}
              className="h-7 min-w-40 max-w-full flex-1 rounded-md border border-border bg-background px-2 text-xs text-foreground outline-none focus:border-primary"
            >
              {banks.length === 0 ? (
                <option value="">{banksStatus === "loading" ? "加载记忆库…" : "暂无记忆库"}</option>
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
                <Spinner className="size-3" />
              ) : (
                <RefreshCwIcon className="size-3" />
              )}
            </Button>
          </div>
        ) : null}

        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {showModeSwitch ? (
            <div className="flex items-center gap-0.5 rounded-lg border border-border bg-secondary/40 p-0.5">
              {(
                [
                  { id: "recall" as const, label: "召回", icon: SearchIcon },
                  { id: "reflect" as const, label: "反思", icon: LightbulbIcon },
                ] satisfies ReadonlyArray<{
                  readonly id: HindsightMatchMode;
                  readonly label: string;
                  readonly icon: typeof SearchIcon;
                }>
              ).map((tab) => {
                const Icon = tab.icon;
                const active = prefs.mode === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setMode(tab.id)}
                    className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-xs transition-colors ${
                      active
                        ? "bg-primary/12 font-medium text-primary ring-1 ring-primary/35"
                        : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    <Icon className="size-3" />
                    {tab.label}
                  </button>
                );
              })}
            </div>
          ) : null}

          <div className="flex items-center gap-1.5">
            <span className="text-2xs text-muted-foreground">预算</span>
            <div className="flex items-center gap-0.5 rounded-md border border-border bg-secondary/40 p-0.5">
              {BUDGETS.map((budget) => (
                <button
                  key={budget}
                  type="button"
                  aria-pressed={currentBudget === budget}
                  onClick={() => {
                    if (prefs.mode === "recall") updateRecallParams({ budget });
                    else updateReflectParams({ budget });
                  }}
                  className={
                    currentBudget === budget
                      ? "rounded bg-background px-2 py-0.5 text-2xs font-medium text-foreground shadow-2xs"
                      : "rounded px-2 py-0.5 text-2xs text-muted-foreground hover:text-foreground"
                  }
                >
                  {HINDSIGHT_BUDGET_LABELS[budget]}
                </button>
              ))}
            </div>
          </div>

          <button
            type="button"
            aria-expanded={optionsOpen}
            onClick={() => setOptionsOpen((prev) => !prev)}
            className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-2xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            {optionsOpen ? (
              <ChevronUpIcon className="size-3.5" />
            ) : (
              <ChevronDownIcon className="size-3.5" />
            )}
            高级
            {activeOptions > 0 ? (
              <span className="rounded bg-primary/15 px-1 text-3xs font-medium tabular-nums text-primary">
                {activeOptions}
              </span>
            ) : null}
          </button>
        </div>
      </div>

      {banksError ? (
        <div className="rounded-md border border-destructive/30 bg-destructive/10 px-2.5 py-1.5 text-2xs text-destructive">
          {banksError}
        </div>
      ) : null}

      {!optionsOpen && prefs.mode === "recall" && temporalWindow.reversed ? (
        <p className="text-2xs text-destructive">结束时间不能早于开始时间。</p>
      ) : null}

      {optionsOpen ? (
        prefs.mode === "recall" ? (
          <div className="space-y-3 rounded-lg border border-border/80 bg-secondary/20 p-3">
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div className="space-y-2.5">
                <div className="text-2xs font-medium text-muted-foreground">检索</div>

                <div className="flex items-center justify-between gap-2">
                  <span className="text-foreground">类型</span>
                  <div className="flex items-center gap-1">
                    {FACT_TYPES.map((type) => {
                      const active = prefs.recall.types.includes(type);
                      return (
                        <button
                          key={type}
                          type="button"
                          aria-pressed={active}
                          onClick={() => toggleRecallType(type)}
                          className={`rounded-full border px-2 py-0.5 text-2xs transition-colors ${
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

                <div className="flex items-center justify-between gap-2">
                  <label htmlFor="hs-recall-max-tokens" className="text-foreground">
                    最大令牌数
                  </label>
                  <Input
                    id="hs-recall-max-tokens"
                    type="number"
                    min={1}
                    max={65536}
                    value={String(prefs.recall.maxTokens)}
                    onChange={(event) => {
                      const val = Number.parseInt(event.target.value, 10);
                      if (Number.isFinite(val) && val >= 1) {
                        updateRecallParams({ maxTokens: val });
                      }
                    }}
                    className="h-7 w-28"
                  />
                </div>

                <div className="flex items-center justify-between gap-2">
                  <label htmlFor="hs-recall-query-ts" className="text-foreground">
                    查询日期
                  </label>
                  <Input
                    id="hs-recall-query-ts"
                    type="datetime-local"
                    lang="zh-CN"
                    value={prefs.recall.queryTimestamp}
                    onChange={(event) => updateRecallParams({ queryTimestamp: event.target.value })}
                    className="h-7 w-44"
                  />
                </div>

                <div className="flex items-center justify-between gap-2">
                  <span className="text-foreground">分块</span>
                  <ToggleSwitch
                    checked={prefs.recall.includeChunks}
                    onChange={(next) => updateRecallParams({ includeChunks: next })}
                    ariaLabel="包含原始分块"
                  />
                </div>

                <div className="flex items-center justify-between gap-2">
                  <span className="text-foreground">实体</span>
                  <ToggleSwitch
                    checked={prefs.recall.includeEntities}
                    onChange={(next) => updateRecallParams({ includeEntities: next })}
                    ariaLabel="包含实体"
                  />
                </div>

                <div className="flex items-center justify-between gap-2">
                  <span className="text-foreground">优先使用观察</span>
                  <ToggleSwitch
                    checked={shownPreferObservations}
                    onChange={(next) => updateRecallParams({ preferObservations: next })}
                    ariaLabel="优先使用观察"
                  />
                </div>
              </div>

              <div className="space-y-2.5">
                <div className="text-2xs font-medium text-muted-foreground">筛选</div>
                <div className="flex items-center justify-between gap-2">
                  <label htmlFor="hs-recall-tags" className="shrink-0 text-foreground">
                    标签
                  </label>
                  <Input
                    id="hs-recall-tags"
                    value={prefs.recall.tags}
                    onChange={(event) => updateRecallParams({ tags: event.target.value })}
                    placeholder="逗号分隔"
                    className="h-7 w-44"
                  />
                </div>

                <div className="flex items-center justify-between gap-2">
                  <label htmlFor="hs-recall-tags-match" className="shrink-0 text-foreground">
                    标签匹配
                  </label>
                  <select
                    id="hs-recall-tags-match"
                    value={prefs.recall.tagsMatch}
                    onChange={(event) =>
                      updateRecallParams({ tagsMatch: event.target.value as HindsightTagsMatch })
                    }
                    className="h-7 w-44 rounded-md border border-border bg-background px-2 text-xs text-foreground outline-none focus:border-primary"
                  >
                    {HINDSIGHT_TAGS_MATCH_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-foreground">时间范围</span>
                    {prefs.recall.windowStart || prefs.recall.windowEnd ? (
                      <button
                        type="button"
                        onClick={() => updateRecallParams({ windowStart: "", windowEnd: "" })}
                        className="text-3xs text-muted-foreground hover:text-foreground hover:underline"
                      >
                        清空时间
                      </button>
                    ) : null}
                  </div>
                  <div className="flex flex-col gap-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <label
                        htmlFor="hs-recall-window-start"
                        className="shrink-0 text-2xs text-muted-foreground"
                      >
                        开始时间
                      </label>
                      <Input
                        id="hs-recall-window-start"
                        aria-label="时间范围开始"
                        type="datetime-local"
                        lang="zh-CN"
                        value={prefs.recall.windowStart}
                        onChange={(event) =>
                          updateRecallParams({ windowStart: event.target.value })
                        }
                        className="h-7 w-44"
                      />
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <label
                        htmlFor="hs-recall-window-end"
                        className="shrink-0 text-2xs text-muted-foreground"
                      >
                        结束时间
                      </label>
                      <Input
                        id="hs-recall-window-end"
                        aria-label="时间范围结束"
                        type="datetime-local"
                        lang="zh-CN"
                        value={prefs.recall.windowEnd}
                        onChange={(event) => updateRecallParams({ windowEnd: event.target.value })}
                        className="h-7 w-44"
                      />
                    </div>
                  </div>
                  {temporalWindow.reversed ? (
                    <p className="text-2xs text-destructive">结束时间不能早于开始时间。</p>
                  ) : null}
                </div>
              </div>
            </div>

            <div className="flex justify-end border-t border-border/50 pt-2">
              <button
                type="button"
                onClick={resetRecallParams}
                className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-2xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              >
                <RotateCcwIcon className="size-3" />
                恢复默认
              </button>
            </div>
          </div>
        ) : (
          <div className="space-y-3 rounded-lg border border-border/80 bg-secondary/20 p-3">
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div className="space-y-2.5">
                <div className="text-2xs font-medium text-muted-foreground">回答</div>

                <div className="flex items-center justify-between gap-2">
                  <span className="shrink-0 text-foreground">类型</span>
                  <div className="flex flex-wrap items-center justify-end gap-1">
                    <button
                      type="button"
                      aria-pressed={prefs.reflect.factTypes.length === 0}
                      onClick={() => updateReflectParams({ factTypes: [] })}
                      className={`rounded-full border px-2 py-0.5 text-2xs transition-colors ${
                        prefs.reflect.factTypes.length === 0
                          ? "border-primary/45 bg-primary/12 font-medium text-primary"
                          : "border-border bg-secondary/40 text-muted-foreground hover:text-foreground"
                      }`}
                    >
                      全部
                    </button>
                    {FACT_TYPES.map((type) => {
                      const active = prefs.reflect.factTypes.includes(type);
                      return (
                        <button
                          key={type}
                          type="button"
                          aria-pressed={active}
                          onClick={() => toggleReflectFactType(type)}
                          className={`rounded-full border px-2 py-0.5 text-2xs transition-colors ${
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

                <div className="flex items-center justify-between gap-2">
                  <span className="text-foreground">插件首轮模板</span>
                  <ToggleSwitch
                    checked={prefs.reflect.usePluginPrompt}
                    onChange={(next) => updateReflectParams({ usePluginPrompt: next })}
                    ariaLabel="使用插件首轮模板"
                  />
                </div>

                <div className="flex items-center justify-between gap-2">
                  <label htmlFor="hs-reflect-max-tokens" className="text-foreground">
                    最大令牌数
                  </label>
                  <Input
                    id="hs-reflect-max-tokens"
                    type="number"
                    min={1}
                    max={65536}
                    value={String(prefs.reflect.maxTokens)}
                    onChange={(event) => {
                      const val = Number.parseInt(event.target.value, 10);
                      if (Number.isFinite(val) && val >= 1) {
                        updateReflectParams({ maxTokens: val });
                      }
                    }}
                    className="h-7 w-28"
                  />
                </div>

                <div className="flex items-center justify-between gap-2">
                  <span className="text-foreground">包含来源</span>
                  <ToggleSwitch
                    checked={prefs.reflect.includeFacts}
                    onChange={(next) => updateReflectParams({ includeFacts: next })}
                    ariaLabel="包含来源记忆"
                  />
                </div>

                <div className="flex items-center justify-between gap-2">
                  <span className="text-foreground">包含工具</span>
                  <ToggleSwitch
                    checked={prefs.reflect.includeToolCalls}
                    onChange={(next) => updateReflectParams({ includeToolCalls: next })}
                    ariaLabel="包含工具轨迹"
                  />
                </div>
              </div>

              <div className="space-y-2.5">
                <div className="text-2xs font-medium text-muted-foreground">范围</div>
                <div className="flex items-center justify-between gap-2">
                  <label htmlFor="hs-reflect-tags" className="shrink-0 text-foreground">
                    标签
                  </label>
                  <Input
                    id="hs-reflect-tags"
                    value={prefs.reflect.tags}
                    onChange={(event) => updateReflectParams({ tags: event.target.value })}
                    placeholder="逗号分隔"
                    className="h-7 w-44"
                  />
                </div>

                <div className="flex items-center justify-between gap-2">
                  <label htmlFor="hs-reflect-tags-match" className="shrink-0 text-foreground">
                    标签匹配
                  </label>
                  <select
                    id="hs-reflect-tags-match"
                    value={prefs.reflect.tagsMatch}
                    onChange={(event) =>
                      updateReflectParams({ tagsMatch: event.target.value as HindsightTagsMatch })
                    }
                    className="h-7 w-44 rounded-md border border-border bg-background px-2 text-xs text-foreground outline-none focus:border-primary"
                  >
                    {HINDSIGHT_TAGS_MATCH_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="flex items-center justify-between gap-2">
                  <span className="text-foreground">排除心智模型</span>
                  <ToggleSwitch
                    checked={prefs.reflect.excludeMentalModels}
                    onChange={(next) => updateReflectParams({ excludeMentalModels: next })}
                    ariaLabel="排除所有心智模型"
                  />
                </div>

                <div className="flex items-center justify-between gap-2">
                  <label htmlFor="hs-reflect-exclude-mm" className="shrink-0 text-foreground">
                    排除的心智模型 ID
                  </label>
                  <Input
                    id="hs-reflect-exclude-mm"
                    value={prefs.reflect.excludeMentalModelIds}
                    onChange={(event) =>
                      updateReflectParams({ excludeMentalModelIds: event.target.value })
                    }
                    placeholder="model-a, model-b"
                    className="h-7 w-44"
                  />
                </div>
              </div>
            </div>

            <div className="flex justify-end border-t border-border/50 pt-2">
              <button
                type="button"
                onClick={resetReflectParams}
                className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-2xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              >
                <RotateCcwIcon className="size-3" />
                恢复默认
              </button>
            </div>
          </div>
        )
      ) : null}
    </div>
  );
}
