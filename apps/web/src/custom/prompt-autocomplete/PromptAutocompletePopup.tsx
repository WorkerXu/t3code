/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom prompt autocomplete candidate popup */
import { memo } from "react";

import { ComposerBanner } from "../../components/chat/ComposerBanner";
import { Kbd } from "../../components/ui/kbd";
import { cn } from "~/lib/utils";
import type { PromptAutocompleteCandidate } from "./matcher";

function formatPreviewSegment(segment: string): string {
  return segment.replace(/\r?\n/g, " ↵ ");
}

export interface PromptAutocompletePopupProps {
  readonly listId: string;
  readonly candidates: readonly PromptAutocompleteCandidate[];
  readonly activeIndex: number;
  readonly onHighlight: (index: number) => void;
  readonly onAccept: (candidate: PromptAutocompleteCandidate) => void;
}

export const PromptAutocompletePopup = memo(function PromptAutocompletePopup({
  listId,
  candidates,
  activeIndex,
  onHighlight,
  onAccept,
}: PromptAutocompletePopupProps) {
  if (candidates.length === 0) return null;

  return (
    <ComposerBanner.Surface
      className="flex min-h-0 w-full flex-col overflow-hidden pb-(--chat-composer-attachment-overlap)"
      data-prompt-autocomplete-popup="true"
    >
      <div
        id={listId}
        role="listbox"
        aria-label="历史提示词补全"
        className="flex flex-col gap-0.5 p-1.5"
      >
        {candidates.map((candidate, index) => {
          const isActive = index === activeIndex;
          const before = formatPreviewSegment(candidate.text.slice(0, candidate.matchStart));
          const matched = formatPreviewSegment(
            candidate.text.slice(
              candidate.matchStart,
              candidate.matchStart + candidate.matchLength,
            ),
          );
          const after = formatPreviewSegment(
            candidate.text.slice(candidate.matchStart + candidate.matchLength),
          );
          return (
            <button
              key={candidate.id}
              type="button"
              role="option"
              aria-selected={isActive}
              tabIndex={-1}
              data-prompt-autocomplete-item={candidate.id}
              data-prompt-autocomplete-active={isActive ? "true" : "false"}
              className={cn(
                "flex w-full min-w-0 cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs leading-snug transition-colors",
                isActive
                  ? "bg-accent text-accent-foreground"
                  : "text-foreground/90 hover:bg-accent/50",
              )}
              onPointerDown={(event) => {
                // Keep editor focus intact so blur does not hide the popup before click commits.
                event.preventDefault();
              }}
              onMouseEnter={() => {
                if (!isActive) onHighlight(index);
              }}
              onClick={() => onAccept(candidate)}
            >
              <span className="min-w-0 flex-1 truncate">
                {before}
                <mark className="rounded-xs bg-primary/15 font-medium text-foreground">
                  {matched}
                </mark>
                {after}
              </span>
              {isActive ? (
                <Kbd variant="outline" className="shrink-0">
                  Tab
                </Kbd>
              ) : null}
            </button>
          );
        })}
      </div>
      <div className="flex items-center gap-3 border-t border-border/60 px-3 py-1.5 text-xs text-muted-foreground">
        <span className="inline-flex items-center gap-1">
          <Kbd>Tab</Kbd>
          <span>补全</span>
        </span>
        {candidates.length >= 2 ? (
          <span className="inline-flex items-center gap-1">
            <Kbd>↑↓</Kbd>
            <span>切换</span>
          </span>
        ) : null}
        <span className="inline-flex items-center gap-1">
          <Kbd>Esc</Kbd>
          <span>关闭</span>
        </span>
      </div>
    </ComposerBanner.Surface>
  );
});
