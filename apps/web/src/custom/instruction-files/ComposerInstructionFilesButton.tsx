/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom workbench docs and instruction files entry button */
import { useLocation, useNavigate } from "@tanstack/react-router";
import type { ProjectId, ThreadId } from "@t3tools/contracts";
import { ScrollTextIcon } from "lucide-react";

import { Button } from "../../components/ui/button";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";

interface ComposerInstructionFilesButtonProps {
  readonly enabled: boolean;
  readonly cwd?: string | null;
  readonly threadId?: ThreadId | null;
  readonly projectId?: ProjectId | null;
}

export function ComposerInstructionFilesButton({
  enabled,
  cwd,
  threadId,
  projectId,
}: ComposerInstructionFilesButtonProps) {
  const navigate = useNavigate();
  const returnTo = useLocation({
    select: (location) => location.href,
  });

  if (!enabled) return null;

  const handleOpen = () => {
    void navigate({
      to: "/agent-docs",
      search: {
        ...(cwd ? { cwd } : {}),
        ...(threadId ? { threadId } : {}),
        ...(projectId ? { projectId } : {}),
        ...(returnTo ? { returnTo } : {}),
      },
    });
  };

  return (
    <SharedTooltipTrigger
      render={
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          data-instruction-files-trigger="true"
          onPointerDown={(event) => event.preventDefault()}
          onClick={handleOpen}
          aria-label="文档库与规则文件"
        />
      }
      label="文档库与规则文件"
    >
      <ScrollTextIcon className="size-3.5" />
    </SharedTooltipTrigger>
  );
}
