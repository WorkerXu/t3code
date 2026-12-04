/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom workbench Hindsight memory reflect trigger */
import { BrainIcon } from "lucide-react";

import { Button } from "../../components/ui/button";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { useDraftSelectedMemories } from "./memoryAssistStore";

export interface ComposerMemoryTriggerButtonProps {
  readonly draftKey: string;
  readonly enabled: boolean;
  readonly onOpenPicker: () => void;
}

export function ComposerMemoryTriggerButton({
  draftKey,
  enabled,
  onOpenPicker,
}: ComposerMemoryTriggerButtonProps) {
  const selectedItems = useDraftSelectedMemories(draftKey);
  const nonPageCount = selectedItems.filter((item) => item.ref.kind !== "page").length;

  if (!enabled) return null;

  return (
    <SharedTooltipTrigger
      render={
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          data-memory-trigger="reflect"
          onPointerDown={(event) => event.preventDefault()}
          onClick={onOpenPicker}
          aria-label="记忆反思"
        />
      }
      label="记忆反思 · Alt+M"
    >
      <span className="relative inline-flex items-center justify-center">
        <BrainIcon className={nonPageCount > 0 ? "size-3.5 text-primary" : "size-3.5"} />
        {nonPageCount > 0 ? (
          <span
            data-memory-selected-count="true"
            className="absolute -right-1.5 -top-1.5 flex min-w-3.5 items-center justify-center rounded-full bg-primary px-0.5 text-3xs font-semibold leading-tight text-primary-foreground"
          >
            {nonPageCount}
          </span>
        ) : null}
      </span>
    </SharedTooltipTrigger>
  );
}
