/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom prompt autocomplete toolbar trigger */
import { TextCursorInputIcon } from "lucide-react";

import { Button } from "../../components/ui/button";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { cn } from "~/lib/utils";

export interface PromptAutocompleteTriggerButtonProps {
  readonly visible: boolean;
  readonly disabled: boolean;
  readonly active?: boolean;
  readonly onTrigger: () => boolean | void;
}

export function PromptAutocompleteTriggerButton({
  visible,
  disabled,
  active = false,
  onTrigger,
}: PromptAutocompleteTriggerButtonProps) {
  if (!visible) return null;

  return (
    <SharedTooltipTrigger
      render={
        <Button
          type="button"
          variant={active ? "secondary" : "ghost"}
          size="icon-xs"
          data-prompt-autocomplete-trigger="true"
          disabled={disabled}
          onPointerDown={(event) => event.preventDefault()}
          onClick={() => {
            onTrigger();
          }}
          aria-label="提示词补全"
        />
      }
      label="提示词补全 · 双空格 / Ctrl+Space"
    >
      <TextCursorInputIcon className={cn("size-3.5", active && "text-primary")} />
    </SharedTooltipTrigger>
  );
}
