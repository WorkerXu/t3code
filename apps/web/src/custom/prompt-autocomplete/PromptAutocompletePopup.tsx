/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom prompt autocomplete candidate popup */
import { memo, useEffect, useRef } from "react";

import { ComposerBanner } from "../../components/chat/ComposerBanner";
import { cn } from "~/lib/utils";
import type { PromptAutocompleteCandidate } from "./matcher";

export type PromptAutocompleteTab = "history" | "page";

export interface PromptAutocompleteTabSummary {
  readonly id: PromptAutocompleteTab;
  readonly label: string;
  readonly count: number;
}

const VISIBLE_ROW_CAP = 5;

function formatPreviewSegment(segment: string): string {
  return segment.replace(/\r?\n/g, " ↵ ");
}

function emptyTabHint(tab: PromptAutocompleteTab): string {
  return tab === "history" ? "暂无历史" : "暂无知识页";
}

export interface PromptAutocompletePopupProps {
  readonly listId: string;
  readonly tabs: readonly PromptAutocompleteTabSummary[];
  readonly activeTab: PromptAutocompleteTab;
  readonly candidates: readonly PromptAutocompleteCandidate[];
  readonly activeIndex: number;
  readonly onSelectTab: (tab: PromptAutocompleteTab) => void;
  readonly onHighlight: (index: number) => void;
  readonly onAccept: (candidate: PromptAutocompleteCandidate) => void;
}

export const PromptAutocompletePopup = memo(function PromptAutocompletePopup({
  listId,
  tabs,
  activeTab,
  candidates,
  activeIndex,
  onSelectTab,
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
  }, [activeCandidateId, activeIndex, activeTab]);

  const hasMultipleTabs = tabs.length >= 2;
  const jumpTabs = tabs.filter((tab) => tab.id !== activeTab && tab.count > 0);

  return (
    <ComposerBanner.Surface
      className="flex min-h-0 w-full flex-col overflow-hidden pb-(--chat-composer-attachment-overlap)"
      data-prompt-autocomplete-popup="true"
      data-prompt-autocomplete-active-tab={activeTab}
    >
      <div className="flex items-center gap-1 border-b border-border/60 px-2 py-1.5">
        <div role="tablist" aria-label="补全分类" className="flex items-center gap-1">
          {tabs.map((tab) => {
            const isSelected = tab.id === activeTab;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={isSelected}
                tabIndex={-1}
                data-prompt-autocomplete-tab={tab.id}
                className={cn(
                  "inline-flex h-6 cursor-pointer items-center gap-1 rounded-md px-2 text-xs font-medium transition-colors",
                  isSelected
                    ? "bg-accent text-accent-foreground"
                    : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                )}
                onPointerDown={(event) => {
                  // Keep editor focus intact when clicking tabs.
                  event.preventDefault();
                }}
                onClick={() => onSelectTab(tab.id)}
              >
                <span>{tab.label}</span>
                {tab.count > 0 ? (
                  <span
                    data-prompt-autocomplete-tab-count={tab.id}
                    className={cn(
                      "rounded px-1 text-3xs leading-tight tabular-nums",
                      isSelected
                        ? "bg-background/70 text-foreground"
                        : "bg-muted text-muted-foreground",
                    )}
                  >
                    {tab.count}
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>
        <span
          data-prompt-autocomplete-header-meta="true"
          className="ml-auto inline-flex shrink-0 select-none items-center gap-2 pl-2 text-3xs text-muted-foreground/70"
        >
          {candidates.length > VISIBLE_ROW_CAP ? (
            <span
              data-prompt-autocomplete-counter="true"
              className="tabular-nums text-muted-foreground"
            >
              {`${String(activeIndex + 1)}/${String(candidates.length)}`}
            </span>
          ) : (
            <span data-prompt-autocomplete-key-hint="true" aria-hidden="true">
              {hasMultipleTabs ? "←→ · Tab · Esc" : "Tab · Esc"}
            </span>
          )}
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
                {candidate.tier === "page" && (candidate.folderPath || candidate.attached) ? (
                  <span className="flex shrink-0 items-center gap-1">
                    {candidate.folderPath ? (
                      <span
                        data-prompt-autocomplete-folder={candidate.folderPath}
                        className="max-w-32 truncate rounded bg-muted px-1.5 py-0.5 text-3xs text-muted-foreground"
                      >
                        {candidate.folderPath}
                      </span>
                    ) : null}
                    {candidate.attached ? (
                      <span
                        data-prompt-autocomplete-attached="true"
                        className="rounded bg-primary/15 px-1.5 py-0.5 text-3xs font-medium text-primary"
                      >
                        已附带
                      </span>
                    ) : null}
                  </span>
                ) : null}
              </button>
            );
          })
        ) : (
          <div
            data-prompt-autocomplete-empty="true"
            className="flex h-8 items-center gap-2 px-2.5 text-xs text-muted-foreground"
          >
            <span data-prompt-autocomplete-empty-hint="true" className="min-w-0 truncate">
              {emptyTabHint(activeTab)}
            </span>
            {jumpTabs.length > 0 ? (
              <span className="ml-auto flex shrink-0 items-center gap-1">
                {jumpTabs.map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    tabIndex={-1}
                    data-prompt-autocomplete-empty-jump={tab.id}
                    className="inline-flex h-5 cursor-pointer items-center rounded-md bg-muted px-1.5 text-2xs font-medium text-foreground/85 transition-colors hover:bg-accent hover:text-accent-foreground"
                    onPointerDown={(event) => {
                      event.preventDefault();
                    }}
                    onClick={() => onSelectTab(tab.id)}
                  >
                    {`查看${tab.label} (${String(tab.count)})`}
                  </button>
                ))}
              </span>
            ) : null}
          </div>
        )}
      </div>
    </ComposerBanner.Surface>
  );
});
