/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom workbench Hindsight memory attachment chips bar */
import { BrainIcon, XIcon } from "lucide-react";
import { useState } from "react";

import {
  MemoryDetailDialog,
  detailFromSelectedItem,
  type MemoryDetailRecord,
} from "./MemoryDetailDialog";
import {
  useDraftMemoryReflect,
  useDraftSelectedMemories,
  useMemoryAssistStore,
} from "./memoryAssistStore";

const LARGE_SELECTION_WARN_CHARS = 12_000;

export interface ComposerMemoryBarProps {
  readonly draftKey: string;
  readonly environmentId: string;
  readonly enabled: boolean;
}

export function ComposerMemoryBar({ draftKey, environmentId, enabled }: ComposerMemoryBarProps) {
  const selectedItems = useDraftSelectedMemories(draftKey);
  const reflectState = useDraftMemoryReflect(draftKey);
  const removeItem = useMemoryAssistStore((state) => state.removeItem);
  const setItems = useMemoryAssistStore((state) => state.setItems);
  const [detailTarget, setDetailTarget] = useState<MemoryDetailRecord | null>(null);

  if (!enabled || selectedItems.length === 0) {
    return null;
  }

  const totalSelectedChars = selectedItems.reduce((sum, item) => sum + item.text.length, 0);

  return (
    <div
      data-composer-memory-bar="true"
      className="flex animate-step-in flex-col gap-1.5 border-b border-border/50 px-3 py-2 text-xs"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex max-h-24 min-w-0 flex-1 flex-wrap items-center gap-1.5 overflow-y-auto">
          <span className="inline-flex h-6 shrink-0 items-center gap-1 text-2xs font-medium text-muted-foreground">
            <BrainIcon className="size-3 text-primary" />
            已选 {selectedItems.length}
          </span>
          {selectedItems.map((item) => (
            <span
              key={item.key}
              data-memory-chip-kind={item.ref.kind}
              className="inline-flex max-w-60 items-center overflow-hidden rounded-md border border-primary/35 bg-primary/10 text-xs text-foreground"
            >
              <button
                type="button"
                onClick={() => setDetailTarget(detailFromSelectedItem(item, reflectState))}
                className="flex min-w-0 items-center gap-1 px-2 py-0.5 text-left transition-colors hover:bg-primary/15"
              >
                <span className="shrink-0 rounded bg-background/70 px-1 text-3xs text-muted-foreground">
                  {item.badge}
                </span>
                <span className="truncate">{item.title}</span>
              </button>
              <button
                type="button"
                aria-label={`移除 ${item.title}`}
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
        <button
          type="button"
          onClick={() => setItems(draftKey, [])}
          className="h-6 shrink-0 rounded-md px-1.5 text-2xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          清空
        </button>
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
    </div>
  );
}
