/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom prompt autocomplete candidate popup */
import { useEffect, useRef } from "react";

import { ComposerBanner } from "../../components/chat/ComposerBanner";
import { cn } from "~/lib/utils";
import type { PromptAutocompleteCandidate } from "./matcher";

const VISIBLE_ROW_CAP = 5;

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

export function PromptAutocompletePopup({
  listId,
  candidates,
  activeIndex,
  onHighlight,
  onAccept,
}: PromptAutocompletePopupProps) {
  const listRef = useRef<HTMLDivElement | null>(null);
  const activeCandidateId = candidates[activeIndex]?.id ?? null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the keyboard-highlighted option into view within the 5-row listbox
  useEffect(() => {
    const listEl = listRef.current;
    if (!listEl || activeCandidateId === null) return;
    const activeEl = listEl.querySelector<HTMLElement>('[data-prompt-autocomplete-active="true"]');
    activeEl?.scrollIntoView({ block: "nearest" });
  }, [activeCandidateId]);

  return (
    <ComposerBanner.Surface
      className="flex min-h-0 w-full flex-col overflow-hidden pb-(--chat-composer-attachment-overlap)"
      data-prompt-autocomplete-popup="true"
    >
      <div className="flex items-center justify-between gap-2 border-b border-border/60 px-2.5 py-1.5">
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
          <span>历史提示词</span>
          {candidates.length > 0 ? (
            <span
              data-prompt-autocomplete-count="true"
              className="rounded bg-muted px-1.5 py-0.5 text-3xs leading-tight tabular-nums text-foreground/80"
            >
              {candidates.length > VISIBLE_ROW_CAP
                ? `${String(activeIndex + 1)}/${String(candidates.length)}`
                : String(candidates.length)}
            </span>
          ) : null}
        </span>
        <span
          data-prompt-autocomplete-key-hint="true"
          aria-hidden="true"
          className="shrink-0 select-none text-3xs text-muted-foreground/75"
        >
          Enter / Tab · Esc
        </span>
      </div>

      {/* 5 rows × 32px (h-8) + 4 × 2px (gap-0.5) + 12px vertical padding = 180px */}
      <div
        ref={listRef}
        id={listId}
        role="listbox"
        aria-label="提示词补全"
        className="flex max-h-[180px] scroll-p-1.5 flex-col gap-0.5 overflow-y-auto overscroll-contain p-1.5"
      >
        {candidates.length > 0 ? (
          candidates.map((candidate, index) => {
            const isActive = index === activeIndex;
            const hasMatch = candidate.matchLength > 0;
            const before = hasMatch
              ? formatPreviewSegment(candidate.text.slice(0, candidate.matchStart))
              : formatPreviewSegment(candidate.text);
            const matched = hasMatch
              ? formatPreviewSegment(
                  candidate.text.slice(
                    candidate.matchStart,
                    candidate.matchStart + candidate.matchLength,
                  ),
                )
              : "";
            const after = hasMatch
              ? formatPreviewSegment(
                  candidate.text.slice(candidate.matchStart + candidate.matchLength),
                )
              : "";

            return (
              <button
                key={candidate.id}
                type="button"
                role="option"
                aria-selected={isActive}
                tabIndex={-1}
                data-prompt-autocomplete-item={candidate.id}
                data-prompt-autocomplete-tier={candidate.tier}
                data-prompt-autocomplete-active={isActive ? "true" : "false"}
                className={cn(
                  "flex h-8 w-full min-w-0 shrink-0 cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 text-left text-sm leading-none transition-colors",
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
                  {hasMatch ? (
                    <mark className="rounded-xs bg-primary/15 font-medium text-foreground">
                      {matched}
                    </mark>
                  ) : null}
                  {after}
                </span>
              </button>
            );
          })
        ) : (
          <div
            data-prompt-autocomplete-empty="true"
            className="flex h-8 items-center px-2.5 text-xs text-muted-foreground"
          >
            <span data-prompt-autocomplete-empty-hint="true" className="min-w-0 truncate">
              暂无历史
            </span>
          </div>
        )}
      </div>
    </ComposerBanner.Surface>
  );
}
