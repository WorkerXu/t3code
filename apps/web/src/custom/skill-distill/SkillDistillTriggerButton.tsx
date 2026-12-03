/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom skill-distill trigger button */
import { GraduationCapIcon } from "lucide-react";

import { Button } from "../../components/ui/button";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";

export interface SkillDistillTriggerButtonProps {
  readonly visible: boolean;
  readonly disabledReason: string | null;
  readonly onOpen: () => void;
}

export function SkillDistillTriggerButton({
  visible,
  disabledReason,
  onOpen,
}: SkillDistillTriggerButtonProps) {
  if (!visible) return null;

  const disabled = disabledReason !== null;
  return (
    <SharedTooltipTrigger
      render={
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          data-skill-distill-trigger="true"
          disabled={disabled}
          onPointerDown={(event) => event.preventDefault()}
          onClick={onOpen}
          aria-label="沉淀技能"
        />
      }
      label={disabledReason ?? "沉淀技能"}
    >
      <GraduationCapIcon className="size-4" />
    </SharedTooltipTrigger>
  );
}
