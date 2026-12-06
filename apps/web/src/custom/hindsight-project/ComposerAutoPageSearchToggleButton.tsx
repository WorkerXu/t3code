/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom one-shot Hindsight auto page search toggle */
import { ScanSearchIcon } from "lucide-react";

import { Button } from "../../components/ui/button";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { cn } from "~/lib/utils";
import { useThreadPinnedPagesStore } from "./threadPinnedPagesStore";

export interface ComposerAutoPageSearchToggleButtonProps {
  readonly draftKey: string;
  readonly enabled: boolean;
  readonly disabled?: boolean;
}

export function ComposerAutoPageSearchToggleButton({
  draftKey,
  enabled,
  disabled = false,
}: ComposerAutoPageSearchToggleButtonProps) {
  const active = useThreadPinnedPagesStore((state) =>
    Boolean(state.autoSearchEnabledByDraft[draftKey]),
  );
  const toggleAutoSearch = useThreadPinnedPagesStore((state) => state.toggleAutoSearch);

  if (!enabled) return null;

  return (
    <SharedTooltipTrigger
      render={
        <Button
          type="button"
          variant={active ? "secondary" : "ghost"}
          size="icon-xs"
          data-auto-page-search-toggle="true"
          data-auto-page-search-active={active ? "true" : "false"}
          disabled={disabled}
          aria-pressed={active}
          aria-label="本轮自动匹配知识页"
          onPointerDown={(event) => event.preventDefault()}
          onClick={() => {
            toggleAutoSearch(draftKey);
          }}
        />
      }
      label={active ? "已开启 · 本轮自动匹配知识页" : "本轮自动匹配知识页"}
    >
      <span className="relative inline-flex items-center justify-center">
        <ScanSearchIcon className={cn("size-3.5", active && "text-primary")} />
        {active ? (
          <span
            aria-hidden="true"
            data-auto-page-search-dot="true"
            className="absolute -right-1 -top-1 size-1.5 rounded-full bg-primary"
          />
        ) : null}
      </span>
    </SharedTooltipTrigger>
  );
}
