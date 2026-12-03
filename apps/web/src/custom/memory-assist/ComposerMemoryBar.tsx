/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom workbench Hindsight memory assist bar */
import {
  BrainIcon,
  CheckIcon,
  LightbulbIcon,
  Maximize2Icon,
  PlusIcon,
  RotateCcwIcon,
  SearchIcon,
  Wand2Icon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import ChatMarkdown from "../../components/ChatMarkdown";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { Spinner } from "../../components/ui/spinner";
import { WorkbenchApiError, optimizePromptWithMemories } from "../workbench/api";
import {
  MemoryDetailDialog,
  detailFromRecallMemory,
  detailFromReflectAnswer,
  detailFromReflectMemory,
  detailFromSelectedItem,
  type MemoryDetailRecord,
} from "./MemoryDetailDialog";
import {
  MIN_RECALL_TRIGGER_CHARS,
  formatMemorySummary,
  selectItemFromRecallMemory,
  selectItemFromReflectAnswer,
  selectItemFromReflectMemory,
  useDraftMemoryMatch,
  useDraftMemoryUndo,
  useDraftSelectedMemories,
  useMemoryAssistStore,
} from "./memoryAssistStore";
import { useElapsedSeconds } from "./useElapsedSeconds";

const LARGE_SELECTION_WARN_CHARS = 12_000;

export interface ComposerMemoryBarProps {
  readonly draftKey: string;
  readonly environmentId: string;
  readonly prompt: string;
  readonly projectCwd: string | null;
  readonly enabled: boolean;
  readonly onApplyOptimizedPrompt: (nextPrompt: string) => void;
  readonly onOpenPicker: () => void;
}

export function ComposerMemoryBar({
  draftKey,
  environmentId,
  prompt,
  projectCwd,
  enabled,
  onApplyOptimizedPrompt,
  onOpenPicker,
}: ComposerMemoryBarProps) {
  const selectedItems = useDraftSelectedMemories(draftKey);
  const undoState = useDraftMemoryUndo(draftKey);
  const matchState = useDraftMemoryMatch(draftKey);
  const toggleItem = useMemoryAssistStore((state) => state.toggleItem);
  const selectAllItems = useMemoryAssistStore((state) => state.selectAllItems);
  const removeItem = useMemoryAssistStore((state) => state.removeItem);
  const setItems = useMemoryAssistStore((state) => state.setItems);
  const setUndo = useMemoryAssistStore((state) => state.setUndo);
  const handlePromptEdited = useMemoryAssistStore((state) => state.handlePromptEdited);
  const triggerMatch = useMemoryAssistStore((state) => state.triggerMatch);
  const cancelMatch = useMemoryAssistStore((state) => state.cancelMatch);
  const dismissMatch = useMemoryAssistStore((state) => state.dismissMatch);

  const [optimizing, setOptimizing] = useState(false);
  const [optimizeError, setOptimizeError] = useState<string | null>(null);
  const [detailTarget, setDetailTarget] = useState<MemoryDetailRecord | null>(null);

  const elapsedSeconds = useElapsedSeconds(
    matchState.status === "loading" ? matchState.startedAt : null,
  );

  const trimmedPrompt = prompt.trim();
  const prevPromptRef = useRef<{ readonly draftKey: string; readonly trimmed: string }>({
    draftKey,
    trimmed: trimmedPrompt,
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears stale match results on prompt edits (and clears selected memories only when user empties non-empty input) in the external draft store
  useEffect(() => {
    const prev = prevPromptRef.current;
    if (prev.draftKey !== draftKey) {
      prevPromptRef.current = { draftKey, trimmed: trimmedPrompt };
      return;
    }
    if (prev.trimmed !== trimmedPrompt) {
      handlePromptEdited(draftKey, trimmedPrompt, prev.trimmed);
      prevPromptRef.current = { draftKey, trimmed: trimmedPrompt };
    }
  }, [draftKey, trimmedPrompt, handlePromptEdited]);

  const canMatchPrompt =
    trimmedPrompt.length >= MIN_RECALL_TRIGGER_CHARS && !trimmedPrompt.startsWith("/");

  const hasActiveMatch = matchState.status !== "idle";

  const selectedKeys = new Set(selectedItems.map((item) => item.key));
  const totalSelectedChars = selectedItems.reduce((sum, item) => sum + item.text.length, 0);

  const recallEntries =
    hasActiveMatch &&
    matchState.status === "done" &&
    matchState.mode === "recall" &&
    matchState.recallResult
      ? matchState.recallResult.results.map((raw) => ({
          raw,
          item: selectItemFromRecallMemory(raw),
        }))
      : [];
  const unselectedRecallEntries = recallEntries.filter(
    (entry) => !selectedKeys.has(entry.item.key),
  );

  const reflectResult =
    hasActiveMatch && matchState.status === "done" && matchState.mode === "reflect"
      ? matchState.reflectResult
      : null;
  const reflectAnswerItem = reflectResult ? selectItemFromReflectAnswer(reflectResult) : null;
  const reflectAnswerSelected = reflectAnswerItem ? selectedKeys.has(reflectAnswerItem.key) : false;
  const reflectSourceEntries = reflectResult
    ? reflectResult.basedOn.memories.map((raw) => ({
        raw,
        item: selectItemFromReflectMemory(raw),
      }))
    : [];
  const unselectedReflectSources = reflectSourceEntries.filter(
    (entry) => !selectedKeys.has(entry.item.key),
  );
  const reflectTotalSources = reflectResult
    ? reflectResult.basedOn.memories.length +
      reflectResult.basedOn.mentalModels.length +
      reflectResult.basedOn.directives.length
    : 0;

  const showMatchRow =
    hasActiveMatch &&
    (matchState.status === "loading" ||
      matchState.status === "error" ||
      (matchState.status === "done" &&
        (matchState.mode === "reflect"
          ? reflectResult !== null
          : unselectedRecallEntries.length > 0 || recallEntries.length === 0)));

  const handleOptimize = async () => {
    if (optimizing || selectedItems.length === 0 || !trimmedPrompt) return;
    setOptimizing(true);
    setOptimizeError(null);
    const originalPrompt = prompt;
    const restoredItems = [...selectedItems];
    try {
      const result = await optimizePromptWithMemories(environmentId, {
        prompt: originalPrompt,
        items: restoredItems.map((item) => item.ref),
      });
      setUndo(draftKey, {
        originalPrompt,
        optimizedPrompt: result.optimizedPrompt,
        restoredItems,
        notes: result.notes,
      });
      setItems(draftKey, []);
      dismissMatch(draftKey);
      onApplyOptimizedPrompt(result.optimizedPrompt);
      setOptimizing(false);
    } catch (error) {
      setOptimizeError(
        error instanceof WorkbenchApiError ? error.message : "提示词优化失败，请重试或直接发送。",
      );
      setOptimizing(false);
    }
  };

  const handleUndo = () => {
    if (!undoState) return;
    onApplyOptimizedPrompt(undoState.originalPrompt);
    setItems(draftKey, undoState.restoredItems);
    setUndo(draftKey, null);
    setOptimizeError(null);
  };

  if (
    !enabled ||
    (selectedItems.length === 0 && !showMatchRow && undoState === null && optimizeError === null)
  ) {
    return null;
  }

  return (
    <div
      data-composer-memory-bar="true"
      className="flex animate-step-in flex-col gap-1.5 border-b border-border/50 px-3 py-2 text-xs"
    >
      {selectedItems.length > 0 ? (
        <div className="flex items-start justify-between gap-2">
          <div className="flex max-h-24 min-w-0 flex-1 flex-wrap items-center gap-1.5 overflow-y-auto">
            <span className="inline-flex h-6 shrink-0 items-center gap-1 text-2xs font-medium text-muted-foreground">
              <BrainIcon className="size-3 text-primary" />
              已选 {selectedItems.length}
            </span>
            {selectedItems.map((item) => (
              <span
                key={item.key}
                className="inline-flex max-w-60 items-center overflow-hidden rounded-md border border-primary/35 bg-primary/10 text-xs text-foreground"
              >
                <button
                  type="button"
                  onClick={() => setDetailTarget(detailFromSelectedItem(item, matchState))}
                  className="flex min-w-0 items-center gap-1 px-2 py-0.5 text-left transition-colors hover:bg-primary/15"
                >
                  <span className="shrink-0 rounded bg-background/70 px-1 text-3xs text-muted-foreground">
                    {item.badge}
                  </span>
                  <span className="truncate">{item.title}</span>
                </button>
                <button
                  type="button"
                  aria-label={`移除记忆 ${item.title}`}
                  className="shrink-0 px-1 py-0.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                  onClick={() => removeItem(draftKey, item.key)}
                >
                  <XIcon className="size-3" />
                </button>
              </span>
            ))}
            {totalSelectedChars > LARGE_SELECTION_WARN_CHARS ? (
              <span className="text-3xs text-warning-foreground">
                约 {(totalSelectedChars / 1000).toFixed(1)} 千字
              </span>
            ) : null}
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              disabled={optimizing || !trimmedPrompt}
              onClick={() => void handleOptimize()}
              className="inline-flex h-6 items-center gap-1 rounded-md border border-border bg-background px-2 text-xs font-medium text-foreground transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
            >
              {optimizing ? (
                <Spinner className="size-3" />
              ) : (
                <Wand2Icon className="size-3 text-primary" />
              )}
              <span>{optimizing ? "优化中…" : "优化提示词"}</span>
            </button>
            <button
              type="button"
              onClick={() => setItems(draftKey, [])}
              className="h-6 rounded-md px-1.5 text-2xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              清空
            </button>
          </div>
        </div>
      ) : null}

      {undoState ? (
        <div className="flex animate-step-in items-center gap-2 rounded-md border border-border/70 bg-secondary/45 px-2 py-1 text-2xs text-muted-foreground">
          <Wand2Icon className="size-3 shrink-0 text-primary" />
          <span className="min-w-0 flex-1 truncate text-foreground">
            {undoState.notes ? `已优化提示词 · ${undoState.notes}` : "已优化提示词"}
          </span>
          <button
            type="button"
            onClick={handleUndo}
            className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 font-medium text-primary transition-colors hover:bg-accent"
          >
            <RotateCcwIcon className="size-3" />
            撤销
          </button>
          <button
            type="button"
            aria-label="关闭优化提示"
            onClick={() => setUndo(draftKey, null)}
            className="shrink-0 rounded p-0.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            <XIcon className="size-3" />
          </button>
        </div>
      ) : null}

      {optimizeError ? (
        <div className="flex items-center justify-between gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-2 py-1 text-2xs text-destructive">
          <span className="truncate">{optimizeError}</span>
          <div className="flex shrink-0 items-center gap-1">
            {selectedItems.length > 0 && trimmedPrompt ? (
              <button
                type="button"
                onClick={() => void handleOptimize()}
                className="rounded px-1.5 py-0.5 font-medium underline-offset-2 hover:underline"
              >
                重试
              </button>
            ) : null}
            <button
              type="button"
              aria-label="关闭错误提示"
              onClick={() => setOptimizeError(null)}
              className="rounded p-0.5 hover:bg-destructive/15"
            >
              <XIcon className="size-3" />
            </button>
          </div>
        </div>
      ) : null}

      {showMatchRow ? (
        matchState.status === "loading" ? (
          <div className="flex items-center justify-between gap-2 text-2xs text-muted-foreground">
            <span className="inline-flex items-center gap-1.5 tabular-nums">
              <Spinner className="size-3" />
              {matchState.mode === "reflect" ? "反思中" : "召回中"} {String(elapsedSeconds)}s
              {elapsedSeconds >= 25 ? (
                <span className="text-warning-foreground">· 较慢</span>
              ) : null}
            </span>
            <button
              type="button"
              onClick={() => cancelMatch(draftKey)}
              className="rounded px-1.5 py-0.5 font-medium text-foreground transition-colors hover:bg-accent"
            >
              停止
            </button>
          </div>
        ) : matchState.status === "error" ? (
          <div className="flex items-center justify-between gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-2 py-1 text-2xs text-destructive">
            <span className="truncate">{matchState.error}</span>
            <div className="flex shrink-0 items-center gap-1">
              {canMatchPrompt ? (
                <>
                  <button
                    type="button"
                    onClick={() =>
                      void triggerMatch(draftKey, {
                        environmentId,
                        prompt,
                        projectCwd,
                      })
                    }
                    className="rounded px-1.5 py-0.5 font-medium underline-offset-2 hover:underline"
                  >
                    重试
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      void triggerMatch(draftKey, {
                        environmentId,
                        prompt,
                        projectCwd,
                        modeOverride: matchState.mode === "reflect" ? "recall" : "reflect",
                      })
                    }
                    className="rounded px-1.5 py-0.5 font-medium underline-offset-2 hover:underline"
                  >
                    {matchState.mode === "reflect" ? "切换召回" : "切换反思"}
                  </button>
                </>
              ) : null}
              <button
                type="button"
                aria-label="关闭匹配错误"
                onClick={() => dismissMatch(draftKey)}
                className="rounded p-0.5 hover:bg-destructive/15"
              >
                <XIcon className="size-3" />
              </button>
            </div>
          </div>
        ) : matchState.mode === "reflect" && reflectResult ? (
          <div className="rounded-lg border border-border/80 bg-secondary/25 px-2.5 py-2">
            <div className="flex flex-wrap items-center justify-between gap-1.5">
              <div className="flex items-center gap-1.5 text-2xs">
                <LightbulbIcon className="size-3 text-primary" />
                <span className="font-medium text-foreground">反思</span>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                {reflectAnswerItem && reflectResult.text ? (
                  <button
                    type="button"
                    onClick={() => toggleItem(draftKey, reflectAnswerItem)}
                    className={`inline-flex h-6 items-center gap-1 rounded-md border px-2 text-2xs font-medium transition-colors ${
                      reflectAnswerSelected
                        ? "border-primary/45 bg-primary/12 text-primary"
                        : "border-border bg-background text-foreground hover:bg-accent"
                    }`}
                  >
                    {reflectAnswerSelected ? (
                      <>
                        <CheckIcon className="size-3" />
                        已选结论
                      </>
                    ) : (
                      <>
                        <PlusIcon className="size-3" />
                        选用结论
                      </>
                    )}
                  </button>
                ) : null}
                <button
                  type="button"
                  onClick={onOpenPicker}
                  className="h-6 rounded-md border border-border/70 bg-background/80 px-2 text-2xs text-foreground transition-colors hover:bg-accent"
                >
                  {reflectTotalSources > 0 ? `来源 ${String(reflectTotalSources)}` : "全部"}
                </button>
                {canMatchPrompt ? (
                  <button
                    type="button"
                    onClick={() =>
                      void triggerMatch(draftKey, {
                        environmentId,
                        prompt,
                        projectCwd,
                        modeOverride: "recall",
                      })
                    }
                    className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-2xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                  >
                    <SearchIcon className="size-3" />
                    召回
                  </button>
                ) : null}
                <button
                  type="button"
                  aria-label="收起反思结果"
                  onClick={() => dismissMatch(draftKey)}
                  className="flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                >
                  <XIcon className="size-3.5" />
                </button>
              </div>
            </div>

            {reflectResult.text ? (
              <div
                role="button"
                tabIndex={0}
                aria-label="查看反思结论详情"
                onClick={() => setDetailTarget(detailFromReflectAnswer(reflectResult))}
                onKeyDown={(event) => {
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    setDetailTarget(detailFromReflectAnswer(reflectResult));
                  }
                }}
                className="group relative mt-1.5 max-h-[4.75rem] cursor-pointer overflow-hidden rounded-md pr-6 text-xs leading-relaxed text-foreground transition-colors hover:bg-accent/35"
              >
                <ChatMarkdown
                  text={reflectResult.text}
                  cwd={projectCwd ?? undefined}
                  className="text-xs leading-relaxed"
                />
                {reflectResult.text.length > 140 || reflectResult.text.includes("\n") ? (
                  <div
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-x-0 bottom-0 h-5 bg-gradient-to-t from-secondary/90 to-transparent"
                  />
                ) : null}
                <SharedTooltipTrigger
                  side="top"
                  sideOffset={4}
                  render={
                    <span
                      aria-hidden="true"
                      className="absolute right-1 top-0.5 rounded p-0.5 text-muted-foreground/70 transition-colors group-hover:text-foreground"
                    />
                  }
                  label="查看完整结论"
                >
                  <Maximize2Icon className="size-3" />
                </SharedTooltipTrigger>
              </div>
            ) : (
              <p className="mt-1.5 text-2xs text-muted-foreground">未返回反思结论。</p>
            )}

            {unselectedReflectSources.length > 0 ? (
              <div className="mt-2 flex max-h-24 flex-wrap items-center gap-1.5 overflow-y-auto border-t border-border/50 pt-1.5">
                {unselectedReflectSources.map(({ raw, item }) => (
                  <span
                    key={item.key}
                    className="inline-flex max-w-60 items-center overflow-hidden rounded-md border border-border/80 bg-background/80 text-2xs text-foreground transition-colors hover:border-primary/40"
                  >
                    <button
                      type="button"
                      aria-label={`选用 ${item.title}`}
                      onClick={() => toggleItem(draftKey, item)}
                      className="flex shrink-0 items-center justify-center border-r border-border/50 px-1.5 py-0.5 text-muted-foreground transition-colors hover:bg-primary/15 hover:text-primary"
                    >
                      <PlusIcon className="size-3" />
                    </button>
                    <button
                      type="button"
                      onClick={() => setDetailTarget(detailFromReflectMemory(raw))}
                      className="flex min-w-0 items-center gap-1 px-1.5 py-0.5 text-left transition-colors hover:bg-accent"
                    >
                      <span className="shrink-0 rounded bg-secondary px-1 text-3xs text-muted-foreground">
                        {item.badge}
                      </span>
                      <span className="truncate">{formatMemorySummary(item.text, 24)}</span>
                    </button>
                  </span>
                ))}
              </div>
            ) : null}
          </div>
        ) : recallEntries.length === 0 ? (
          <div className="flex items-center justify-between gap-2 text-2xs text-muted-foreground">
            <span className="inline-flex items-center gap-1.5">
              <BrainIcon className="size-3" />
              未找到相关记忆
            </span>
            <div className="flex shrink-0 items-center gap-1">
              {canMatchPrompt ? (
                <button
                  type="button"
                  onClick={() =>
                    void triggerMatch(draftKey, {
                      environmentId,
                      prompt,
                      projectCwd,
                      modeOverride: "reflect",
                    })
                  }
                  className="rounded px-1.5 py-0.5 text-foreground transition-colors hover:bg-accent"
                >
                  反思
                </button>
              ) : null}
              <button
                type="button"
                onClick={onOpenPicker}
                className="rounded px-1.5 py-0.5 text-foreground transition-colors hover:bg-accent"
              >
                全部
              </button>
              <button
                type="button"
                aria-label="关闭提示"
                onClick={() => dismissMatch(draftKey)}
                className="rounded p-0.5 transition-colors hover:bg-accent hover:text-foreground"
              >
                <XIcon className="size-3.5" />
              </button>
            </div>
          </div>
        ) : (
          <div className="flex items-start justify-between gap-2">
            <div className="flex max-h-36 min-w-0 flex-1 flex-wrap items-center gap-1.5 overflow-y-auto">
              <span className="inline-flex h-6 shrink-0 items-center gap-1 text-2xs text-muted-foreground">
                <BrainIcon className="size-3" />
                召回 {recallEntries.length}
              </span>
              {unselectedRecallEntries.map(({ raw, item }) => (
                <span
                  key={item.key}
                  className="inline-flex max-w-60 items-center overflow-hidden rounded-md border border-border/80 bg-secondary/50 text-xs text-foreground transition-colors hover:border-primary/40"
                >
                  <button
                    type="button"
                    aria-label={`选用 ${item.title}`}
                    onClick={() => toggleItem(draftKey, item)}
                    className="flex shrink-0 items-center justify-center border-r border-border/50 px-1.5 py-0.5 text-muted-foreground transition-colors hover:bg-primary/15 hover:text-primary"
                  >
                    <PlusIcon className="size-3" />
                  </button>
                  <button
                    type="button"
                    onClick={() => setDetailTarget(detailFromRecallMemory(raw))}
                    className="flex min-w-0 items-center gap-1 px-1.5 py-0.5 text-left transition-colors hover:bg-accent"
                  >
                    <span className="shrink-0 rounded bg-background/80 px-1 text-3xs text-muted-foreground">
                      {item.badge}
                    </span>
                    <span className="truncate">{formatMemorySummary(item.text, 24)}</span>
                  </button>
                </span>
              ))}
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {unselectedRecallEntries.length >= 2 ? (
                <button
                  type="button"
                  onClick={() =>
                    selectAllItems(
                      draftKey,
                      unselectedRecallEntries.map((entry) => entry.item),
                    )
                  }
                  className="h-6 rounded-md px-1.5 text-2xs font-medium text-primary transition-colors hover:bg-accent"
                >
                  全选
                </button>
              ) : null}
              {canMatchPrompt ? (
                <button
                  type="button"
                  onClick={() =>
                    void triggerMatch(draftKey, {
                      environmentId,
                      prompt,
                      projectCwd,
                      modeOverride: "reflect",
                    })
                  }
                  className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-2xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                >
                  <LightbulbIcon className="size-3" />
                  反思
                </button>
              ) : null}
              <button
                type="button"
                onClick={onOpenPicker}
                className="h-6 rounded-md border border-border/70 bg-background/80 px-2 text-2xs text-foreground transition-colors hover:bg-accent"
              >
                全部
              </button>
              <button
                type="button"
                aria-label="收起召回结果"
                onClick={() => dismissMatch(draftKey)}
                className="flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              >
                <XIcon className="size-3.5" />
              </button>
            </div>
          </div>
        )
      ) : null}

      {detailTarget ? (
        <MemoryDetailDialog
          key={detailTarget.selectedItem.key}
          draftKey={draftKey}
          detail={detailTarget}
          projectCwd={projectCwd}
          onClose={() => setDetailTarget(null)}
        />
      ) : null}
    </div>
  );
}
