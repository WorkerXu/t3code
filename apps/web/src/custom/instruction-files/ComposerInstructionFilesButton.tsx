/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom workbench instruction files trigger button */
import { ScrollTextIcon } from "lucide-react";

import { Button } from "../../components/ui/button";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";

export interface ComposerInstructionFilesButtonProps {
  readonly enabled: boolean;
  readonly onOpen: () => void;
}

export function ComposerInstructionFilesButton({
  enabled,
  onOpen,
}: ComposerInstructionFilesButtonProps) {
  if (!enabled) return null;

  return (
    <SharedTooltipTrigger
      render={
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          data-instruction-files-trigger="true"
          onPointerDown={(event) => event.preventDefault()}
          onClick={onOpen}
          aria-label="规则文件"
        />
      }
      label="规则文件 · AGENTS / CLAUDE / GEMINI"
    >
      <ScrollTextIcon className="size-3.5" />
    </SharedTooltipTrigger>
  );
}
