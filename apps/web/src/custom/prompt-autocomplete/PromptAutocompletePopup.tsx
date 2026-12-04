/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom prompt autocomplete candidate popup */
import { memo, useEffect, useRef } from "react";

import { ComposerBanner } from "../../components/chat/ComposerBanner";
import { Kbd } from "../../components/ui/kbd";
import { Spinner } from "../../components/ui/spinner";
import { cn } from "~/lib/utils";
import type { PromptAutocompleteCandidate } from "./matcher";

export type PromptAutocompleteTab = "history" | "recall" | "skill" | "knowledge";

export interface PromptAutocompleteTabSummary {
  readonly id: PromptAutocompleteTab;
  readonly label: string;
  readonly count: number;
  readonly loading?: boolean;
  readonly isNoProject?: boolean;
}

const VISIBLE_ROW_CAP = 5;

function formatPreviewSegment(segment: string): string {
  return segment.replace(/\r?\n/g, " ↵ ");
}

function emptyTabHint(
  tab: PromptAutocompleteTab,
  hasMultipleTabs: boolean,
  hasJumpTargets: boolean,
  isNoProject: boolean,
): string {
  if (tab === "recall") {
    return isNoProject ? "未匹配到相关记忆（无项目记忆较少）" : "未匹配到相关记忆";
  }
  const suffix = hasMultipleTabs && !hasJumpTargets ? "，按 ←→ 切换" : "";
  if (tab === "history") return `暂无历史匹配${suffix}`;
  if (tab === "skill") return `暂无技能匹配${suffix}`;
  return `暂无知识匹配${suffix}`;
}

export interface PromptAutocompletePopupProps {
  readonly listId: string;
  readonly tabs: readonly PromptAutocompleteTabSummary[];
  readonly activeTab: PromptAutocompleteTab;
  readonly candidates: readonly PromptAutocompleteCandidate[];
  readonly activeIndex: number;
  readonly isRewriting?: boolean;
  readonly isTabLoading?: boolean;
  readonly isNoProject?: boolean;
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
  isRewriting = false,
  isTabLoading = false,
  isNoProject = false,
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
  const activeTabSummary = tabs.find((tab) => tab.id === activeTab);
  const resolvedIsNoProject = isNoProject || Boolean(activeTabSummary?.isNoProject);
  const jumpTabs = tabs.filter((tab) => tab.id !== activeTab && tab.count > 0);

  return (
    <ComposerBanner.Surface
      className="flex min-h-0 w-full flex-col overflow-hidden pb-(--chat-composer-attachment-overlap)"
      data-prompt-autocomplete-popup="true"
      data-prompt-autocomplete-active-tab={activeTab}
    >
      <div
        role="tablist"
        aria-label="补全分类"
        className="flex items-center gap-1 border-b border-border/60 px-2 py-1.5"
      >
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
              {tab.loading ? (
                <Spinner
                  size="sm"
                  className="size-3"
                  data-prompt-autocomplete-tab-loading={tab.id}
                  aria-hidden="true"
                />
              ) : tab.count > 0 ? (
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
            const isRewrite = candidate.tier === "rewrite";
            const isRecall = candidate.tier === "recall";
            const isKnowledge = candidate.tier === "knowledge";
            const badgeText = isRewrite
              ? (candidate.sourceLabel ?? "改写")
              : isRecall
                ? (candidate.sourceLabel ?? "记忆")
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
                        isRewrite || isRecall
                          ? "bg-primary/15 text-primary"
                          : "bg-muted text-muted-foreground",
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
          })
        ) : activeTab === "recall" && isTabLoading ? (
          <div
            data-prompt-autocomplete-recall-loading="true"
            className="flex h-8 items-center gap-2 px-2.5 text-xs text-muted-foreground"
          >
            <Spinner size="sm" className="size-3.5" aria-hidden="true" />
            <span>正在结合记忆生成…</span>
          </div>
        ) : (
          <div
            data-prompt-autocomplete-empty="true"
            className="flex h-8 items-center gap-2 px-2.5 text-xs text-muted-foreground"
          >
            <span data-prompt-autocomplete-empty-hint="true" className="min-w-0 truncate">
              {emptyTabHint(activeTab, hasMultipleTabs, jumpTabs.length > 0, resolvedIsNoProject)}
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

      <div className="flex items-center gap-3 border-t border-border/60 px-3 py-1.5 text-xs text-muted-foreground">
        <span className="inline-flex items-center gap-1">
          <Kbd>Tab</Kbd>
          <span>补全</span>
        </span>
        {hasMultipleTabs ? (
          <span className="inline-flex items-center gap-1">
            <Kbd>←→</Kbd>
            <span>分类</span>
          </span>
        ) : null}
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
