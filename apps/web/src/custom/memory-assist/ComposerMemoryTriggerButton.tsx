/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom workbench Hindsight memory trigger */
import { BrainIcon, ChevronDownIcon, LightbulbIcon } from "lucide-react";

import { Button } from "../../components/ui/button";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { Spinner } from "../../components/ui/spinner";
import {
  MIN_RECALL_TRIGGER_CHARS,
  hasCustomMemoryPrefs,
  useDraftMemoryMatch,
  useDraftMemoryUndo,
  useDraftSelectedMemories,
  useMemoryAssistStore,
  useMemoryBanks,
  useMemoryPrefs,
} from "./memoryAssistStore";

export interface ComposerMemoryTriggerButtonProps {
  readonly draftKey: string;
  readonly environmentId: string;
  readonly prompt: string;
  readonly projectCwd: string | null;
  readonly enabled: boolean;
  readonly onOpenPicker: () => void;
}

export function ComposerMemoryTriggerButton({
  draftKey,
  environmentId,
  prompt,
  projectCwd,
  enabled,
  onOpenPicker,
}: ComposerMemoryTriggerButtonProps) {
  const prefs = useMemoryPrefs();
  const { bankPreferObservationsById } = useMemoryBanks();
  const selectedItems = useDraftSelectedMemories(draftKey);
  const undoState = useDraftMemoryUndo(draftKey);
  const matchState = useDraftMemoryMatch(draftKey);
  const triggerMatch = useMemoryAssistStore((state) => state.triggerMatch);

  if (!enabled) return null;

  const trimmedPrompt = prompt.trim();
  const isShowingOptimizedPrompt =
    undoState !== null && trimmedPrompt === undoState.optimizedPrompt.trim();
  const canMatchPrompt =
    trimmedPrompt.length >= MIN_RECALL_TRIGGER_CHARS &&
    !trimmedPrompt.startsWith("/") &&
    !isShowingOptimizedPrompt;

  const isLoading = matchState.status === "loading";
  const hasMatchedCurrent =
    matchState.status === "done" && matchState.query === trimmedPrompt && canMatchPrompt;

  const bankPref =
    prefs.bankId !== null && prefs.bankId in bankPreferObservationsById
      ? (bankPreferObservationsById[prefs.bankId] ?? null)
      : null;
  const customized = hasCustomMemoryPrefs(prefs, bankPref);

  const bankHint = prefs.bankId ? ` · ${prefs.bankId}` : "";
  const isReflect = prefs.mode === "reflect";
  const actionLabel = isReflect ? "反思记忆" : "召回记忆";
  const loadingLabel = isReflect ? "反思中…" : "召回中…";

  const matchTooltip = !canMatchPrompt
    ? `输入至少 ${String(MIN_RECALL_TRIGGER_CHARS)} 字${isReflect ? "反思" : "召回"}记忆${bankHint}`
    : `按当前输入${actionLabel}${bankHint}`;

  return (
    <div className="inline-flex items-center rounded-md border border-border/60 bg-background/40">
      <SharedTooltipTrigger
        render={
          <Button
            type="button"
            variant={hasMatchedCurrent ? "secondary" : "ghost"}
            size="xs"
            data-memory-trigger="match"
            disabled={!canMatchPrompt || isLoading}
            onPointerDown={(event) => event.preventDefault()}
            onClick={() =>
              void triggerMatch(draftKey, {
                environmentId,
                prompt,
                projectCwd,
              })
            }
            aria-label={isLoading ? loadingLabel : actionLabel}
          />
        }
        label={matchTooltip}
      >
        {isLoading ? (
          <Spinner className="size-3.5" />
        ) : isReflect ? (
          <LightbulbIcon
            className={
              hasMatchedCurrent || selectedItems.length > 0 ? "size-3.5 text-primary" : "size-3.5"
            }
          />
        ) : (
          <BrainIcon
            className={
              hasMatchedCurrent || selectedItems.length > 0 ? "size-3.5 text-primary" : "size-3.5"
            }
          />
        )}
        <span className="hidden sm:inline">{isLoading ? loadingLabel : actionLabel}</span>
      </SharedTooltipTrigger>

      <span aria-hidden="true" className="h-3.5 w-px bg-border/70" />

      <SharedTooltipTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            data-memory-trigger="picker"
            onPointerDown={(event) => event.preventDefault()}
            onClick={onOpenPicker}
            aria-label="打开记忆面板"
          />
        }
        label={`打开记忆面板${bankHint} · Alt+M`}
      >
        <span className="relative inline-flex items-center justify-center">
          <ChevronDownIcon className="size-3.5 text-muted-foreground" />
          {selectedItems.length > 0 ? (
            <span className="absolute -right-1.5 -top-1.5 flex min-w-3.5 items-center justify-center rounded-full bg-primary px-0.5 text-3xs font-semibold leading-tight text-primary-foreground">
              {selectedItems.length}
            </span>
          ) : customized ? (
            <span
              aria-hidden="true"
              className="absolute -right-0.5 -top-0.5 size-1.5 rounded-full bg-primary"
            />
          ) : null}
        </span>
      </SharedTooltipTrigger>
    </div>
  );
}
