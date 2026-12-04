/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom workbench Hindsight reflect dialog */
import {
  BrainIcon,
  CheckIcon,
  DatabaseIcon,
  FileTextIcon,
  RefreshCwIcon,
  SearchIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";

import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Spinner } from "../../components/ui/spinner";
import { SkillMarkdownView } from "../skill-search/SkillMarkdownView";
import type { HindsightBudget, HindsightFactType } from "../workbench/api";
import {
  MemoryDetailDialog,
  detailFromReflectMemory,
  detailFromReflectMentalModel,
  type MemoryDetailRecord,
} from "./MemoryDetailDialog";
import {
  HINDSIGHT_BUDGET_LABELS,
  HINDSIGHT_FACT_TYPE_LABELS,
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
import { useElapsedSeconds } from "./useElapsedSeconds";

const FACT_TYPES: readonly HindsightFactType[] = ["world", "experience", "observation"];
const BUDGETS: readonly HindsightBudget[] = ["low", "mid", "high"];

function formatDurationMs(ms: number): string {
  if (ms >= 1000) return `${(ms / 1000).toFixed(1)}s`;
  return `${String(Math.round(ms))}ms`;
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
  const draftReflect = useDraftMemoryReflect(draftKey);
  const selectedItems = useDraftSelectedMemories(draftKey);
  const setBankId = useMemoryAssistStore((state) => state.setBankId);
  const updateReflectParams = useMemoryAssistStore((state) => state.updateReflectParams);
  const ensureBanks = useMemoryAssistStore((state) => state.ensureBanks);
  const toggleItem = useMemoryAssistStore((state) => state.toggleItem);
  const selectAllItems = useMemoryAssistStore((state) => state.selectAllItems);
  const setItems = useMemoryAssistStore((state) => state.setItems);
  const runReflect = useMemoryAssistStore((state) => state.runReflect);
  const cancelReflect = useMemoryAssistStore((state) => state.cancelReflect);

  const [query, setQuery] = useState(() => draftReflect.query);
  const [detailTarget, setDetailTarget] = useState<MemoryDetailRecord | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads available Hindsight banks and defaults to current project's bound bank when dialog mounts
  useEffect(() => {
    void ensureBanks(environmentId, { projectCwd });
  }, [environmentId, projectCwd, ensureBanks]);

  const running = draftReflect.status === "loading";
  const runError = draftReflect.status === "error" ? draftReflect.error : null;
  const elapsedSeconds = useElapsedSeconds(running ? draftReflect.startedAt : null);
  const result = draftReflect.result;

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

  const toggleFactType = (type: HindsightFactType) => {
    const current = prefs.reflect.factTypes;
    if (current.includes(type)) {
      if (current.length <= 1) return;
      updateReflectParams({ factTypes: current.filter((entry) => entry !== type) });
    } else {
      updateReflectParams({ factTypes: [...current, type] });
    }
  };

  const submitDisabled = running || !query.trim() || prefs.reflect.factTypes.length === 0;

  const handleSubmitReflect = () => {
    if (submitDisabled) return;
    void runReflect(draftKey, {
      environmentId,
      query,
      projectCwd,
    });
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
        className="flex h-[min(86dvh,760px)] w-full max-w-3xl animate-step-in flex-col overflow-hidden rounded-xl border border-border bg-card text-card-foreground shadow-xl"
      >
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-4 py-2.5">
          <div className="flex items-center gap-1.5">
            <BrainIcon className="size-4 text-primary" />
            <h2 className="text-sm font-semibold">记忆反思</h2>
          </div>
          <Button type="button" size="icon-xs" variant="ghost" onClick={onClose} aria-label="关闭">
            <XIcon className="size-4" />
          </Button>
        </div>

        <div className="shrink-0 space-y-2 border-b border-border/70 px-4 py-2.5">
          <div className="flex items-center gap-1.5">
            {running ? (
              <Spinner className="size-3.5 shrink-0" />
            ) : (
              <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" />
            )}
            <Input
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

          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex min-w-0 flex-1 items-center gap-1.5">
              <DatabaseIcon className="size-3.5 shrink-0 text-muted-foreground" />
              <select
                aria-label="选择记忆库"
                value={prefs.bankId ?? ""}
                onChange={(event) => setBankId(event.target.value || null)}
                className="h-7 min-w-36 max-w-60 flex-1 rounded-md border border-border bg-background px-2 text-xs text-foreground outline-none focus:border-primary"
              >
                {banks.length === 0 ? (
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
                  <Spinner className="size-3" />
                ) : (
                  <RefreshCwIcon className="size-3" />
                )}
              </Button>
            </div>

            <div className="flex shrink-0 flex-wrap items-center gap-3">
              <div className="flex items-center gap-1.5">
                <span className="text-2xs text-muted-foreground">预算</span>
                <div className="flex items-center gap-0.5 rounded-md border border-border bg-secondary/40 p-0.5">
                  {BUDGETS.map((budget) => (
                    <button
                      key={budget}
                      type="button"
                      aria-pressed={prefs.reflect.budget === budget}
                      onClick={() => updateReflectParams({ budget })}
                      className={
                        prefs.reflect.budget === budget
                          ? "rounded bg-background px-2 py-0.5 text-2xs font-medium text-foreground shadow-2xs"
                          : "rounded px-2 py-0.5 text-2xs text-muted-foreground hover:text-foreground"
                      }
                    >
                      {HINDSIGHT_BUDGET_LABELS[budget]}
                    </button>
                  ))}
                </div>
              </div>

              <div className="flex items-center gap-1.5">
                <span className="text-2xs text-muted-foreground">事实类型</span>
                <div className="flex items-center gap-1">
                  {FACT_TYPES.map((type) => {
                    const active = prefs.reflect.factTypes.includes(type);
                    return (
                      <button
                        key={type}
                        type="button"
                        aria-pressed={active}
                        onClick={() => toggleFactType(type)}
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
            </div>
          </div>

          {banksError ? (
            <div className="rounded-md border border-destructive/30 bg-destructive/10 px-2.5 py-1.5 text-2xs text-destructive">
              {banksError}
            </div>
          ) : null}

          {runError ? (
            <div className="flex items-center justify-between gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-2.5 py-1.5 text-2xs text-destructive">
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

        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
          {running ? (
            <div className="flex flex-col items-center justify-center gap-2.5 py-16 text-xs text-muted-foreground">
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
            <div className="py-16 text-center text-xs text-muted-foreground">输入问题开始反思</div>
          ) : (
            <div className="space-y-4">
              {result.usage || result.trace ? (
                <div
                  data-reflect-metrics="true"
                  className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md border border-border/60 bg-secondary/25 px-3 py-1.5 text-2xs tabular-nums text-muted-foreground"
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
                  <h3 className="text-xs font-semibold text-foreground">回答</h3>
                  {answerItem ? (
                    <button
                      type="button"
                      aria-pressed={answerSelected}
                      onClick={() => toggleItem(draftKey, answerItem)}
                      className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-2xs font-medium transition-colors ${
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
                  className="rounded-lg border border-border/70 bg-background/60 px-3.5 py-3"
                >
                  <SkillMarkdownView markdown={result.text} />
                </div>
              </section>

              <section className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5">
                    <h3 className="text-xs font-semibold text-foreground">依据记忆</h3>
                    <span className="rounded bg-secondary px-1.5 py-0.5 text-3xs tabular-nums text-muted-foreground">
                      {allEvidenceItems.length}
                    </span>
                  </div>
                  {allEvidenceItems.length > 1 ? (
                    <button
                      type="button"
                      onClick={() => selectAllItems(draftKey, allEvidenceItems)}
                      className="text-2xs font-medium text-primary hover:underline"
                    >
                      全选
                    </button>
                  ) : null}
                </div>

                {allEvidenceItems.length === 0 ? (
                  <p className="text-xs text-muted-foreground">无引用依据</p>
                ) : (
                  <div className="space-y-1.5">
                    {mentalModelEntries.map(({ raw, item }) => {
                      const checked = selectedKeys.has(item.key);
                      return (
                        <div
                          key={item.key}
                          className={`rounded-lg border px-3 py-2 transition-colors ${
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
                              <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                                <FileTextIcon className="size-3.5 shrink-0 text-primary" />
                                <span className="truncate">{raw.name}</span>
                                <span className="shrink-0 rounded bg-secondary px-1.5 py-0.5 text-3xs font-normal text-muted-foreground">
                                  知识页
                                </span>
                              </div>
                              <p className="mt-1 line-clamp-2 text-xs text-muted-foreground">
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

                      return (
                        <div
                          key={item.key}
                          className={`rounded-lg border px-3 py-2 transition-colors ${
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
                              <div className="mt-1.5 flex items-center gap-1.5 text-2xs">
                                <span className="shrink-0 rounded bg-secondary px-1.5 py-0.5 font-medium text-foreground">
                                  {HINDSIGHT_FACT_TYPE_LABELS[raw.type] ?? raw.type}
                                </span>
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

        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-border px-4 py-2.5 text-xs">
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
