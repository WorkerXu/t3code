/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom workbench memory assist bar */
import { BrainIcon, PlusIcon, RotateCcwIcon, Wand2Icon, XIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { Spinner } from "../../components/ui/spinner";
import {
  WorkbenchApiError,
  optimizePromptWithMemories,
  recallMemories,
  type MemoryRecallCandidateData,
} from "../workbench/api";
import {
  MAX_SELECTED_MEMORIES_PER_DRAFT,
  MEMORY_KIND_LABELS,
  formatMemorySummary,
  useDraftMemoryUndo,
  useDraftSelectedMemories,
  useMemoryAssistStore,
} from "./memoryAssistStore";

const RECALL_DEBOUNCE_MS = 500;
const MIN_RECALL_QUERY_CHARS = 4;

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
  const selectedMemories = useDraftSelectedMemories(draftKey);
  const undoState = useDraftMemoryUndo(draftKey);
  const memoryRevision = useMemoryAssistStore((state) => state.revision);
  const toggleMemory = useMemoryAssistStore((state) => state.toggleMemory);
  const removeMemory = useMemoryAssistStore((state) => state.removeMemory);
  const setMemories = useMemoryAssistStore((state) => state.setMemories);
  const setUndo = useMemoryAssistStore((state) => state.setUndo);

  const [recallResult, setRecallResult] = useState<{
    readonly query: string;
    readonly revision: number;
    readonly candidates: readonly MemoryRecallCandidateData[];
  }>({ query: "", revision: -1, candidates: [] });
  const [optimizing, setOptimizing] = useState(false);
  const [optimizeError, setOptimizeError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const trimmedPrompt = prompt.trim();
  const isShowingOptimizedPrompt =
    undoState !== null && trimmedPrompt === undoState.optimizedPrompt.trim();
  const canRecall =
    enabled &&
    !isShowingOptimizedPrompt &&
    trimmedPrompt.length >= MIN_RECALL_QUERY_CHARS &&
    !trimmedPrompt.startsWith("/");

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- debounces local Magpie memory recall against the current composer input and cancels stale requests
  useEffect(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    if (!canRecall) return;

    const timer = window.setTimeout(() => {
      const controller = new AbortController();
      abortRef.current = controller;
      void recallMemories(
        environmentId,
        { query: trimmedPrompt, projectCwd, limit: 4 },
        controller.signal,
      )
        .then((res) => {
          if (controller.signal.aborted) return;
          setRecallResult({
            query: trimmedPrompt,
            revision: memoryRevision,
            candidates: res.candidates,
          });
        })
        .catch(() => {
          if (controller.signal.aborted) return;
          setRecallResult({ query: trimmedPrompt, revision: memoryRevision, candidates: [] });
        });
    }, RECALL_DEBOUNCE_MS);

    return () => {
      window.clearTimeout(timer);
      abortRef.current?.abort();
    };
  }, [canRecall, environmentId, projectCwd, trimmedPrompt, memoryRevision]);

  const candidates =
    canRecall && recallResult.query === trimmedPrompt && recallResult.revision === memoryRevision
      ? recallResult.candidates
      : [];

  const selectedIds = new Set(selectedMemories.map((memory) => memory.id));
  const unselectedCandidates = candidates.filter((entry) => !selectedIds.has(entry.memory.id));

  const handleOptimize = async () => {
    if (optimizing || selectedMemories.length === 0 || !trimmedPrompt) return;
    setOptimizing(true);
    setOptimizeError(null);
    const originalPrompt = prompt;
    const restoredMemories = [...selectedMemories];
    try {
      const result = await optimizePromptWithMemories(environmentId, {
        prompt: originalPrompt,
        memoryIds: restoredMemories.map((memory) => memory.id),
        projectCwd,
      });
      setUndo(draftKey, {
        originalPrompt,
        optimizedPrompt: result.optimizedPrompt,
        restoredMemories,
        notes: result.notes,
      });
      setMemories(draftKey, []);
      onApplyOptimizedPrompt(result.optimizedPrompt);
    } catch (error) {
      setOptimizeError(
        error instanceof WorkbenchApiError
          ? error.message
          : "提示词优化失败，请重试或直接附带原文发送。",
      );
    } finally {
      setOptimizing(false);
    }
  };

  const handleUndo = () => {
    if (!undoState) return;
    onApplyOptimizedPrompt(undoState.originalPrompt);
    setMemories(draftKey, undoState.restoredMemories);
    setUndo(draftKey, null);
    setOptimizeError(null);
  };

  if (
    !enabled ||
    (selectedMemories.length === 0 &&
      unselectedCandidates.length === 0 &&
      undoState === null &&
      optimizeError === null)
  ) {
    return null;
  }

  return (
    <div
      data-composer-memory-bar="true"
      className="flex flex-col gap-1.5 border-b border-border/50 px-3 py-2 text-xs"
    >
      {selectedMemories.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="inline-flex items-center gap-1 text-2xs font-medium text-muted-foreground">
            <BrainIcon className="size-3 text-primary" />
            已选记忆
          </span>
          {selectedMemories.map((memory) => (
            <SharedTooltipTrigger
              key={memory.id}
              side="bottom"
              sideOffset={6}
              render={
                <span className="inline-flex max-w-64 items-center gap-1 rounded-md border border-primary/35 bg-primary/10 px-2 py-0.5 text-xs text-foreground" />
              }
              label={
                <div className="max-w-xs space-y-1 text-left">
                  <div className="text-2xs text-muted-foreground">
                    {MEMORY_KIND_LABELS[memory.kind]} · {memory.scopeLabel}
                  </div>
                  <div className="whitespace-pre-wrap text-xs">{memory.text}</div>
                  {memory.why ? (
                    <div className="text-2xs text-muted-foreground">原因：{memory.why}</div>
                  ) : null}
                </div>
              }
            >
              <span className="shrink-0 rounded bg-background/70 px-1 text-3xs text-muted-foreground">
                {MEMORY_KIND_LABELS[memory.kind]}
              </span>
              <span className="truncate">{formatMemorySummary(memory.text, 28)}</span>
              <button
                type="button"
                aria-label={`移除记忆 ${formatMemorySummary(memory.text, 20)}`}
                className="ml-0.5 shrink-0 rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
                onClick={() => removeMemory(draftKey, memory.id)}
              >
                <XIcon className="size-3" />
              </button>
            </SharedTooltipTrigger>
          ))}
          <div className="ml-auto flex items-center gap-1.5">
            <button
              type="button"
              disabled={optimizing || !trimmedPrompt}
              onClick={() => void handleOptimize()}
              className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2 py-0.5 text-xs font-medium text-foreground transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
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
              onClick={onOpenPicker}
              className="rounded-md px-1.5 py-0.5 text-2xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              选记忆
            </button>
          </div>
        </div>
      ) : null}

      {undoState ? (
        <div className="flex flex-wrap items-center gap-2 rounded-md border border-border/70 bg-secondary/45 px-2 py-1 text-2xs text-muted-foreground">
          <Wand2Icon className="size-3 shrink-0 text-primary" />
          <span className="min-w-0 flex-1 truncate text-foreground">
            {undoState.notes ? `已优化提示词：${undoState.notes}` : "已按选定记忆优化提示词"}
          </span>
          <button
            type="button"
            onClick={handleUndo}
            className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 font-medium text-primary hover:bg-accent"
          >
            <RotateCcwIcon className="size-3" />
            撤销还原
          </button>
          <button
            type="button"
            aria-label="关闭优化提示"
            onClick={() => setUndo(draftKey, null)}
            className="shrink-0 rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <XIcon className="size-3" />
          </button>
        </div>
      ) : null}

      {optimizeError ? (
        <div className="flex items-center justify-between gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-2 py-1 text-2xs text-destructive">
          <span className="truncate">{optimizeError}</span>
          <div className="flex shrink-0 items-center gap-1">
            {selectedMemories.length > 0 && trimmedPrompt ? (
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

      {unselectedCandidates.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="inline-flex items-center gap-1 text-2xs text-muted-foreground">
            <BrainIcon className="size-3" />
            相关记忆
          </span>
          {unselectedCandidates.map((candidate) => {
            const { memory } = candidate;
            const disabled = selectedMemories.length >= MAX_SELECTED_MEMORIES_PER_DRAFT;
            return (
              <SharedTooltipTrigger
                key={memory.id}
                side="bottom"
                sideOffset={6}
                render={
                  <button
                    type="button"
                    disabled={disabled}
                    onClick={() => toggleMemory(draftKey, memory)}
                    className="inline-flex max-w-64 items-center gap-1 rounded-md border border-border/80 bg-secondary/50 px-2 py-0.5 text-left text-xs text-foreground transition-colors hover:border-primary/40 hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
                  />
                }
                label={
                  <div className="max-w-xs space-y-1 text-left">
                    <div className="text-2xs text-muted-foreground">
                      {MEMORY_KIND_LABELS[memory.kind]} · {memory.scopeLabel}
                      {candidate.tentative ? " · 可能相关" : ""}
                    </div>
                    <div className="whitespace-pre-wrap text-xs">{memory.text}</div>
                    {memory.why ? (
                      <div className="text-2xs text-muted-foreground">原因：{memory.why}</div>
                    ) : null}
                  </div>
                }
              >
                <PlusIcon className="size-3 shrink-0 text-muted-foreground" />
                <span className="shrink-0 rounded bg-background/80 px-1 text-3xs text-muted-foreground">
                  {MEMORY_KIND_LABELS[memory.kind]}
                </span>
                <span className="truncate">{formatMemorySummary(memory.text, 26)}</span>
                {candidate.scopeTier === "other" ? (
                  <span className="shrink-0 rounded bg-muted px-1 text-3xs text-muted-foreground">
                    {memory.scopeLabel}
                  </span>
                ) : null}
                {candidate.tentative ? (
                  <span className="shrink-0 rounded bg-muted px-1 text-3xs text-muted-foreground">
                    可能相关
                  </span>
                ) : null}
              </SharedTooltipTrigger>
            );
          })}
          <button
            type="button"
            onClick={onOpenPicker}
            className="ml-auto rounded-md px-1.5 py-0.5 text-2xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            更多…
          </button>
        </div>
      ) : null}
    </div>
  );
}
