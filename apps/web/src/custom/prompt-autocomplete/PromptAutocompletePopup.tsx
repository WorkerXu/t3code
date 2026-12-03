/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom prompt autocomplete candidate popup */
import { memo, useEffect, useRef } from "react";

import { ComposerBanner } from "../../components/chat/ComposerBanner";
import { Kbd } from "../../components/ui/kbd";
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
  readonly isRewriting?: boolean;
  readonly onHighlight: (index: number) => void;
  readonly onAccept: (candidate: PromptAutocompleteCandidate) => void;
}

export const PromptAutocompletePopup = memo(function PromptAutocompletePopup({
  listId,
  candidates,
  activeIndex,
  isRewriting = false,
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
  }, [activeCandidateId, activeIndex]);

  if (candidates.length === 0) return null;

  return (
    <ComposerBanner.Surface
      className="flex min-h-0 w-full flex-col overflow-hidden pb-(--chat-composer-attachment-overlap)"
      data-prompt-autocomplete-popup="true"
    >
      {/* 5 rows × 32px (h-8) + 4 × 2px (gap-0.5) + 12px vertical padding = 180px */}
      <div
        ref={listRef}
        id={listId}
        role="listbox"
        aria-label="提示词自动补全"
        className="flex max-h-[180px] scroll-p-1.5 flex-col gap-0.5 overflow-y-auto overscroll-contain p-1.5"
      >
        {candidates.map((candidate, index) => {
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
          const isRewrite = candidate.tier === "rewrite";
          const isKnowledge = candidate.tier === "knowledge";
          const badgeText = isRewrite
            ? (candidate.sourceLabel ?? "改写")
            : isKnowledge
              ? (candidate.sourceLabel ?? "知识")
              : null;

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
                "flex h-8 w-full min-w-0 shrink-0 cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 text-left text-xs leading-none transition-colors",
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
              <span className="flex shrink-0 items-center gap-1.5">
                {badgeText ? (
                  <span
                    data-prompt-autocomplete-badge={candidate.tier}
                    className={cn(
                      "max-w-36 truncate rounded px-1.5 py-0.5 text-3xs font-medium",
                      isRewrite ? "bg-primary/15 text-primary" : "bg-muted text-muted-foreground",
                    )}
                  >
                    {badgeText}
                  </span>
                ) : null}
                {isActive ? (
                  <Kbd variant="outline" className="shrink-0">
                    Tab
                  </Kbd>
                ) : null}
              </span>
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
        {isRewriting || candidates.length > VISIBLE_ROW_CAP ? (
          <span className="ml-auto inline-flex items-center gap-2 text-2xs text-muted-foreground">
            {isRewriting ? <span data-prompt-autocomplete-rewriting="true">思考中…</span> : null}
            {candidates.length > VISIBLE_ROW_CAP ? (
              <span data-prompt-autocomplete-counter="true" className="tabular-nums">
                {`${String(activeIndex + 1)}/${String(candidates.length)}`}
              </span>
            ) : null}
          </span>
        ) : null}
      </div>
    </ComposerBanner.Surface>
  );
});
