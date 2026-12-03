/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom workbench Hindsight memory picker */
import { BrainIcon, CheckIcon, SearchIcon, XIcon } from "lucide-react";
import { useState } from "react";
import { createPortal } from "react-dom";

import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Spinner } from "../../components/ui/spinner";
import {
  MemoryDetailDialog,
  detailFromRecallMemory,
  type MemoryDetailRecord,
} from "./MemoryDetailDialog";
import { MemoryParamsForm } from "./MemoryParamsPanel";
import {
  HINDSIGHT_FACT_TYPE_LABELS,
  MIN_RECALL_TRIGGER_CHARS,
  formatMemoryTimestamp,
  parseMemoryText,
  resolveTemporalWindow,
  selectItemFromRecallMemory,
  splitMemoryTags,
  useDraftMemoryMatch,
  useDraftSelectedMemories,
  useMemoryAssistStore,
  useMemoryPrefs,
} from "./memoryAssistStore";
import { useElapsedSeconds } from "./useElapsedSeconds";

type RecallTypeFilter = "all" | "observation" | "world" | "experience";

export interface MemoryPickerDialogProps {
  readonly draftKey: string;
  readonly environmentId: string;
  readonly projectCwd: string | null;
  readonly composerPrompt?: string;
  readonly onClose: () => void;
}

export function MemoryPickerDialog({
  draftKey,
  environmentId,
  projectCwd,
  composerPrompt = "",
  onClose,
}: MemoryPickerDialogProps) {
  const prefs = useMemoryPrefs();
  const draftMatch = useDraftMemoryMatch(draftKey);
  const selectedItems = useDraftSelectedMemories(draftKey);
  const toggleItem = useMemoryAssistStore((state) => state.toggleItem);
  const selectAllItems = useMemoryAssistStore((state) => state.selectAllItems);
  const setItems = useMemoryAssistStore((state) => state.setItems);
  const triggerMatch = useMemoryAssistStore((state) => state.triggerMatch);
  const cancelMatch = useMemoryAssistStore((state) => state.cancelMatch);

  const trimmedComposerPrompt = composerPrompt.trim();
  const hasComposerPrompt =
    trimmedComposerPrompt.length >= MIN_RECALL_TRIGGER_CHARS &&
    !trimmedComposerPrompt.startsWith("/");

  const [query, setQuery] = useState(
    () => draftMatch.query || (hasComposerPrompt ? trimmedComposerPrompt : ""),
  );
  const [detailTarget, setDetailTarget] = useState<MemoryDetailRecord | null>(null);
  const [recallTypeFilter, setRecallTypeFilter] = useState<RecallTypeFilter>("all");
  const [recallFilterQuery, setRecallFilterQuery] = useState("");

  const running = draftMatch.status === "loading";
  const runError = draftMatch.status === "error" ? draftMatch.error : null;
  const elapsedSeconds = useElapsedSeconds(running ? draftMatch.startedAt : null);

  const recallResult = draftMatch.recallResult;
  const selectedKeys = new Set(selectedItems.map((item) => item.key));

  const runQuery = async (overrideQuery?: string) => {
    const effectiveQuery = (overrideQuery ?? query).trim();
    if (!effectiveQuery) return;
    setRecallTypeFilter("all");
    setRecallFilterQuery("");
    await triggerMatch(draftKey, {
      environmentId,
      prompt: effectiveQuery,
      projectCwd,
      allowShortQuery: true,
    });
  };

  const allRecallSelectable = recallResult
    ? recallResult.results.map((raw) => ({
        raw,
        item: selectItemFromRecallMemory(raw),
        parsed: parseMemoryText(raw.text),
      }))
    : [];

  const recallCountByType = {
    observation: allRecallSelectable.filter((e) => e.raw.type === "observation").length,
    world: allRecallSelectable.filter((e) => e.raw.type === "world").length,
    experience: allRecallSelectable.filter((e) => e.raw.type === "experience").length,
  };
  const recallTypeTabs: Array<{ readonly id: RecallTypeFilter; readonly label: string }> = [
    ...(recallCountByType.observation > 0
      ? [{ id: "observation" as const, label: `观察 ${recallCountByType.observation}` }]
      : []),
    ...(recallCountByType.world > 0
      ? [{ id: "world" as const, label: `世界 ${recallCountByType.world}` }]
      : []),
    ...(recallCountByType.experience > 0
      ? [{ id: "experience" as const, label: `经历 ${recallCountByType.experience}` }]
      : []),
  ];

  const normalizedFilterNeedle = recallFilterQuery.trim().toLocaleLowerCase();
  const visibleRecallEntries = allRecallSelectable.filter((entry) => {
    if (recallTypeFilter !== "all" && entry.raw.type !== recallTypeFilter) return false;
    if (!normalizedFilterNeedle) return true;
    return (
      entry.parsed.body.toLocaleLowerCase().includes(normalizedFilterNeedle) ||
      entry.raw.entities.some((entity) =>
        entity.toLocaleLowerCase().includes(normalizedFilterNeedle),
      ) ||
      entry.raw.tags.some((tag) => tag.toLocaleLowerCase().includes(normalizedFilterNeedle))
    );
  });

  const temporal = resolveTemporalWindow(prefs.recall.windowStart, prefs.recall.windowEnd);
  const submitDisabled =
    running || !query.trim() || temporal.reversed || prefs.recall.types.length === 0;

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
        aria-label="记忆面板"
        className="flex h-[min(84dvh,740px)] w-full max-w-3xl animate-step-in flex-col overflow-hidden rounded-xl border border-border bg-card text-card-foreground shadow-xl"
      >
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-4 py-2.5">
          <div className="flex items-center gap-1.5">
            <BrainIcon className="size-4 text-primary" />
            <h2 className="text-sm font-semibold">记忆召回</h2>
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
                  if (!submitDisabled) void runQuery();
                }
              }}
              placeholder="输入关键词召回…"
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
            {hasComposerPrompt && query.trim() !== trimmedComposerPrompt && !running ? (
              <button
                type="button"
                onClick={() => {
                  setQuery(trimmedComposerPrompt);
                  void runQuery(trimmedComposerPrompt);
                }}
                className="shrink-0 rounded-md px-2 py-1 text-2xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              >
                用当前输入
              </button>
            ) : null}
            {running ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() => cancelMatch(draftKey)}
              >
                停止
              </Button>
            ) : (
              <Button
                type="button"
                size="xs"
                disabled={submitDisabled}
                onClick={() => void runQuery()}
              >
                召回
              </Button>
            )}
          </div>

          <MemoryParamsForm
            environmentId={environmentId}
            projectCwd={projectCwd}
            defaultOptionsOpen={false}
          />

          {runError ? (
            <div className="flex items-center justify-between gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-2.5 py-1.5 text-2xs text-destructive">
              <span className="truncate">{runError}</span>
              <button
                type="button"
                onClick={() => void runQuery()}
                className="shrink-0 font-medium underline-offset-2 hover:underline"
              >
                重试
              </button>
            </div>
          ) : null}
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-3">
          {running ? (
            <div className="flex flex-col items-center justify-center gap-2 py-16 text-xs text-muted-foreground">
              <div className="inline-flex items-center gap-2 tabular-nums text-foreground">
                <Spinner className="size-4" />
                <span>召回中 {String(elapsedSeconds)}s</span>
                {elapsedSeconds >= 25 ? (
                  <span className="text-2xs text-warning-foreground">较慢</span>
                ) : null}
              </div>
              {elapsedSeconds >= 25 ? (
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={() => cancelMatch(draftKey)}
                >
                  停止
                </Button>
              ) : null}
            </div>
          ) : !recallResult ? (
            <div className="py-16 text-center text-xs text-muted-foreground">输入内容开始召回</div>
          ) : allRecallSelectable.length === 0 ? (
            <div className="py-16 text-center text-xs text-muted-foreground">未找到相关记忆</div>
          ) : (
            <div className="space-y-2">
              <div className="sticky top-0 z-10 -mx-4 flex flex-wrap items-center justify-between gap-2 border-b border-border/60 bg-card/95 px-4 py-2 backdrop-blur-xs">
                <div className="flex flex-wrap items-center gap-1.5 text-2xs">
                  <span className="tabular-nums text-muted-foreground">
                    {visibleRecallEntries.length !== allRecallSelectable.length
                      ? `${String(visibleRecallEntries.length)} / ${String(allRecallSelectable.length)} 条`
                      : `${String(allRecallSelectable.length)} 条`}
                  </span>
                  {recallTypeTabs.length > 1 ? (
                    <div className="flex flex-wrap items-center gap-1">
                      {(
                        [
                          { id: "all" as const, label: "全部" },
                          ...recallTypeTabs,
                        ] satisfies ReadonlyArray<{
                          readonly id: RecallTypeFilter;
                          readonly label: string;
                        }>
                      ).map((tab) => (
                        <button
                          key={tab.id}
                          type="button"
                          onClick={() => setRecallTypeFilter(tab.id)}
                          className={`rounded-md px-2 py-0.5 transition-colors ${
                            recallTypeFilter === tab.id
                              ? "bg-primary/12 font-medium text-primary ring-1 ring-primary/35"
                              : "bg-secondary/40 text-muted-foreground hover:text-foreground"
                          }`}
                        >
                          {tab.label}
                        </button>
                      ))}
                    </div>
                  ) : null}
                </div>
                <div className="flex items-center gap-2">
                  <div className="w-36 sm:w-44">
                    <Input
                      size="sm"
                      value={recallFilterQuery}
                      onChange={(event) => setRecallFilterQuery(event.target.value)}
                      placeholder="筛选结果…"
                    />
                  </div>
                  {visibleRecallEntries.length > 0 ? (
                    <button
                      type="button"
                      onClick={() =>
                        selectAllItems(
                          draftKey,
                          visibleRecallEntries.map((entry) => entry.item),
                        )
                      }
                      className="shrink-0 text-2xs font-medium text-primary hover:underline"
                    >
                      全选
                    </button>
                  ) : null}
                </div>
              </div>

              {visibleRecallEntries.length === 0 ? (
                <div className="py-10 text-center text-xs text-muted-foreground">
                  未找到相关记忆
                </div>
              ) : (
                visibleRecallEntries.map(({ raw, item, parsed }) => {
                  const checked = selectedKeys.has(item.key);
                  const when = formatMemoryTimestamp(raw.mentionedAt || raw.occurredStart);
                  const { displayTags } = splitMemoryTags(raw.tags);
                  const metaPills = [
                    ...raw.entities.map((entity) => ({ key: `e:${entity}`, label: entity })),
                    ...displayTags.map((tag) => ({ key: `t:${tag}`, label: `#${tag}` })),
                  ].slice(0, 3);

                  return (
                    <div
                      key={item.key}
                      className={`rounded-lg border px-3 py-2.5 transition-colors ${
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
                          onClick={() => setDetailTarget(detailFromRecallMemory(raw))}
                          className="min-w-0 flex-1 text-left"
                        >
                          <p className="line-clamp-3 whitespace-pre-wrap break-words text-sm leading-relaxed text-foreground">
                            {parsed.body}
                          </p>
                          <div className="mt-1.5 flex items-center gap-1.5 text-2xs">
                            <span className="shrink-0 rounded bg-secondary px-1.5 py-0.5 font-medium text-foreground">
                              {HINDSIGHT_FACT_TYPE_LABELS[raw.type] ?? raw.type}
                            </span>
                            {metaPills.map((pill) => (
                              <span
                                key={pill.key}
                                className="truncate rounded bg-secondary/60 px-1.5 py-0.5 text-muted-foreground"
                              >
                                {pill.label}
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
                })
              )}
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
          detail={detailTarget}
          onClose={() => setDetailTarget(null)}
        />
      ) : null}
    </div>,
    document.body,
  );
}
