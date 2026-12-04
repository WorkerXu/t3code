/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom workbench knowledge page search trigger button */
import { BookOpenIcon } from "lucide-react";

import { Button } from "../../components/ui/button";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { useDraftSelectedMemories } from "./memoryAssistStore";

export interface ComposerPageSearchTriggerButtonProps {
  readonly draftKey: string;
  readonly enabled: boolean;
  readonly onOpenSearch: () => void;
}

export function ComposerPageSearchTriggerButton({
  draftKey,
  enabled,
  onOpenSearch,
}: ComposerPageSearchTriggerButtonProps) {
  const selectedItems = useDraftSelectedMemories(draftKey);
  const pageCount = selectedItems.filter((item) => item.ref.kind === "page").length;

  if (!enabled) return null;

  return (
    <SharedTooltipTrigger
      render={
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          data-memory-trigger="page-search"
          onPointerDown={(event) => event.preventDefault()}
          onClick={onOpenSearch}
          aria-label="搜索知识页"
        />
      }
      label="搜索知识页"
    >
      <span className="relative inline-flex items-center justify-center">
        <BookOpenIcon className={pageCount > 0 ? "size-3.5 text-primary" : "size-3.5"} />
        {pageCount > 0 ? (
          <span
            data-page-search-selected-count="true"
            className="absolute -right-1.5 -top-1.5 flex min-w-3.5 items-center justify-center rounded-full bg-primary px-0.5 text-3xs font-semibold leading-tight text-primary-foreground"
          >
            {pageCount}
          </span>
        ) : null}
      </span>
    </SharedTooltipTrigger>
  );
}
