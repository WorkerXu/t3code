import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";

import type { ComposerPromptEditorHandle } from "../../components/ComposerPromptEditorTiptap";
import {
  collapseExpandedComposerCursor,
  detectComposerTrigger,
  expandCollapsedComposerCursor,
} from "../../composer-logic";
import { useStableCallback } from "../../hooks/useStableCallback";
import {
  requestPromptAutocompleteRewrite,
  type KnowledgeAutocompleteCardData,
  type PromptAutocompleteRewriteSuggestionData,
} from "../workbench/api";
import {
  buildRecallCandidates,
  buildRewriteCandidates,
  matchKnowledgeCards,
  mergeAutocompleteCandidates,
  type MatchedKnowledgeCard,
} from "./knowledgeMatcher";
import { matchPromptAutocomplete, type PromptAutocompleteCandidate } from "./matcher";
import type {
  PromptAutocompleteTab,
  PromptAutocompleteTabSummary,
} from "./PromptAutocompletePopup";
import {
  makeKnowledgeScopeKey,
  REWRITE_CACHE_TTL_MS,
  usePromptAutocompleteStore,
} from "./promptAutocompleteStore";

export interface PromptAutocompleteKeyActions {
  readonly isActive: () => boolean;
  readonly candidateCount: () => number;
  readonly triggerManual: () => boolean;
  readonly acceptActive: () => boolean;
  readonly cycle: (direction: "next" | "prev") => void;
  readonly switchTab: (direction: "next" | "prev") => void;
  readonly dismiss: () => void;
}

export interface UsePromptAutocompleteInput {
  readonly environmentId: string;
  readonly currentProjectId: string | null;
  readonly currentProjectCwd?: string | null;
  readonly isLocalWorkbenchEnv: boolean;
  readonly environmentUnavailable: boolean;
  readonly prompt: string;
  readonly cursor: number;
  readonly composerMenuOpen: boolean;
  readonly isStashMenuOpen: boolean;
  readonly isLiteralPendingAnswer: boolean;
  readonly hasPendingQuestion: boolean;
  readonly editorDisabled: boolean;
  readonly composerEditorRef: RefObject<ComposerPromptEditorHandle | null>;
  readonly readComposerSnapshot: () => {
    readonly value: string;
    readonly expandedCursor: number;
  };
  readonly applyPromptReplacement: (
    rangeStart: number,
    rangeEnd: number,
    replacement: string,
    options?: {
      readonly focusEditorAfterReplace?: boolean;
    },
  ) => boolean;
}

interface LiveAutocompleteState {
  readonly active: boolean;
  readonly activeTab: PromptAutocompleteTab;
  readonly visibleTabs: readonly PromptAutocompleteTab[];
  readonly candidates: readonly PromptAutocompleteCandidate[];
  readonly activeIndex: number;
  readonly inputKey: string;
  readonly prompt: string;
  readonly cursor: number;
}

const MAX_AUTOCOMPLETE_RESULTS = 10;
const TAB_ASYNC_DEBOUNCE_MS = 150;
const REWRITE_FETCH_TIMEOUT_MS = 9_000;
const MIN_REWRITE_PROMPT_CHARS = 2;
const MAX_REWRITE_PROMPT_CHARS = 400;
const EMPTY_KNOWLEDGE_CARDS: readonly KnowledgeAutocompleteCardData[] = [];
const EMPTY_MATCHED_CARDS: readonly MatchedKnowledgeCard[] = [];
const EMPTY_CANDIDATES: readonly PromptAutocompleteCandidate[] = [];
const EMPTY_REWRITE_SUGGESTIONS: readonly PromptAutocompleteRewriteSuggestionData[] = [];

const TAB_LABELS: Readonly<Record<PromptAutocompleteTab, string>> = {
  history: "历史",
  recall: "记忆",
  skill: "技能",
};

interface InlineAutocompletePreview {
  readonly text: string;
  readonly isPurePrefixSuffix: boolean;
}

function resolveInlineAutocompletePreview(
  prompt: string,
  candidate: PromptAutocompleteCandidate,
): InlineAutocompletePreview | null {
  if (candidate.ghostSuffix && candidate.ghostSuffix.length > 0) {
    return {
      text: candidate.ghostSuffix,
      isPurePrefixSuffix: true,
    };
  }
  const safeStart = Math.max(0, Math.min(prompt.length, candidate.replaceStart));
  const safeEnd = Math.max(safeStart, Math.min(prompt.length, candidate.replaceEnd));
  const typed = prompt.slice(safeStart, safeEnd);
  if (
    typed.length > 0 &&
    candidate.text.length > typed.length &&
    candidate.text.toLowerCase().startsWith(typed.toLowerCase())
  ) {
    return {
      text: candidate.text.slice(typed.length),
      isPurePrefixSuffix: true,
    };
  }
  if (candidate.text.length === 0) {
    return null;
  }
  return {
    text: ` → ${candidate.text}`,
    isPurePrefixSuffix: false,
  };
}

function isSingleSpaceDoubleTrigger(input: {
  readonly previousPrompt: string;
  readonly previousCursor: number;
  readonly nextPrompt: string;
  readonly nextCursor: number;
  readonly textChanged: boolean;
  readonly fromHistory: boolean;
}): boolean {
  const { previousPrompt, previousCursor, nextPrompt, nextCursor, textChanged, fromHistory } =
    input;
  if (!textChanged || fromHistory) return false;
  if (nextPrompt.length !== previousPrompt.length + 1) return false;
  if (nextCursor !== previousCursor + 1) return false;
  if (nextCursor < 2 || nextCursor > nextPrompt.length) return false;
  if (nextPrompt[nextCursor - 1] !== " ") return false;
  if (nextPrompt.slice(0, nextCursor - 1) !== previousPrompt.slice(0, previousCursor)) return false;
  if (nextPrompt.slice(nextCursor) !== previousPrompt.slice(previousCursor)) return false;
  if (nextPrompt.slice(nextCursor - 2, nextCursor) !== "  ") return false;
  if (nextCursor > 2 && nextPrompt[nextCursor - 3] === " ") return false;

  const beforeSpaces = nextPrompt.slice(0, nextCursor - 2);
  if (beforeSpaces.trim().length === 0) return false;
  if (beforeSpaces.trimStart().startsWith("/")) return false;
  const lineStart = beforeSpaces.lastIndexOf("\n") + 1;
  const beforeSpacesOnLine = beforeSpaces.slice(lineStart);
  if (beforeSpacesOnLine.trim().length === 0) return false;
  if (beforeSpacesOnLine.trimStart().startsWith("/")) return false;
  return true;
}

export function usePromptAutocomplete(input: UsePromptAutocompleteInput) {
  const {
    environmentId,
    currentProjectId,
    currentProjectCwd = null,
    isLocalWorkbenchEnv,
    environmentUnavailable,
    prompt,
    cursor,
    composerMenuOpen,
    isStashMenuOpen,
    isLiteralPendingAnswer,
    hasPendingQuestion,
    editorDisabled,
    composerEditorRef,
    readComposerSnapshot,
    applyPromptReplacement,
  } = input;

  const enabled = usePromptAutocompleteStore((state) => state.enabled);
  const knowledgeEnabled = usePromptAutocompleteStore((state) => state.knowledgeEnabled);
  const recallEnabled = usePromptAutocompleteStore((state) => state.recallEnabled);
  const rewriteEnabled = usePromptAutocompleteStore((state) => state.rewriteEnabled);
  const entries = usePromptAutocompleteStore((state) => state.entries);
  const lastFetchedAt = usePromptAutocompleteStore((state) => state.lastFetchedAt);
  const knowledgeScopeKey = makeKnowledgeScopeKey(environmentId, currentProjectCwd);
  const knowledgeBucket = usePromptAutocompleteStore(
    (state) => state.knowledgeByScope[knowledgeScopeKey] ?? null,
  );
  const knowledgeCards = knowledgeBucket?.cards ?? EMPTY_KNOWLEDGE_CARDS;
  const knowledgeRevision = knowledgeBucket?.revision ?? 0;
  const modelAvailable = knowledgeBucket?.modelAvailable ?? false;

  const [isEditorFocused, setIsEditorFocused] = useState(false);
  const [isEditorComposing, setIsEditorComposing] = useState(false);
  const [isInCodeBlock, setIsInCodeBlock] = useState(false);
  const [selectionCollapsed, setSelectionCollapsed] = useState(true);
  const [sessionOpen, setSessionOpen] = useState(false);
  const [sessionNowMs, setSessionNowMs] = useState(0);
  const [requestedTab, setRequestedTab] = useState<PromptAutocompleteTab>("history");
  const [selectionState, setSelectionState] = useState<{
    readonly inputKey: string;
    readonly candidateId: string | null;
  }>({ inputKey: "", candidateId: null });
  const [cardsRewriteLoadingKey, setCardsRewriteLoadingKey] = useState<string | null>(null);
  const [cardsRewriteFailedKey, setCardsRewriteFailedKey] = useState<string | null>(null);
  const [recallLoadingKey, setRecallLoadingKey] = useState<string | null>(null);
  const [recallFailedKey, setRecallFailedKey] = useState<string | null>(null);
  const [transientRewriteResult, setTransientRewriteResult] = useState<{
    readonly key: string;
    readonly suggestions: readonly PromptAutocompleteRewriteSuggestionData[];
  } | null>(null);

  const focusedRef = useRef(false);
  const composingRef = useRef(false);
  const expandedCursor = expandCollapsedComposerCursor(prompt, cursor, isLiteralPendingAnswer);
  const lastObservedSnapshotRef = useRef<{
    readonly prompt: string;
    readonly cursor: number;
  }>({ prompt, cursor: expandedCursor });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads the read-only local historical prompt index for this environment when autocomplete is enabled
  useEffect(() => {
    if (!enabled || !isLocalWorkbenchEnv || environmentUnavailable) return;
    void usePromptAutocompleteStore.getState().ensureLoaded(environmentId);
  }, [enabled, environmentId, environmentUnavailable, isLocalWorkbenchEnv]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads cached knowledge autocomplete cards scoped to environment and project cwd
  useEffect(() => {
    if (!enabled || !knowledgeEnabled || !isLocalWorkbenchEnv || environmentUnavailable) return;
    void usePromptAutocompleteStore
      .getState()
      .ensureKnowledgeLoaded(environmentId, currentProjectCwd);
  }, [
    currentProjectCwd,
    enabled,
    environmentId,
    environmentUnavailable,
    isLocalWorkbenchEnv,
    knowledgeEnabled,
  ]);

  const trimmedPrompt = prompt.trim();
  const shouldAutoCloseSession =
    sessionOpen &&
    (!enabled ||
      composerMenuOpen ||
      isStashMenuOpen ||
      isLiteralPendingAnswer ||
      hasPendingQuestion ||
      editorDisabled ||
      trimmedPrompt.length === 0 ||
      prompt.trimStart().startsWith("/"));
  if (shouldAutoCloseSession) {
    setSessionOpen(false);
  }

  const visibleTabs: PromptAutocompleteTab[] = ["history"];
  if (recallEnabled) {
    visibleTabs.push("recall");
  }
  if (knowledgeEnabled) {
    visibleTabs.push("skill");
  }
  const activeTab: PromptAutocompleteTab = visibleTabs.includes(requestedTab)
    ? requestedTab
    : (visibleTabs[0] ?? "history");

  const eligible =
    sessionOpen &&
    !shouldAutoCloseSession &&
    enabled &&
    isEditorFocused &&
    !isEditorComposing &&
    !isInCodeBlock &&
    selectionCollapsed &&
    !composerMenuOpen &&
    !isStashMenuOpen &&
    !isLiteralPendingAnswer &&
    !hasPendingQuestion &&
    !editorDisabled &&
    trimmedPrompt.length > 0 &&
    !prompt.trimStart().startsWith("/");

  const historyCandidates =
    eligible && entries.length > 0
      ? matchPromptAutocomplete({
          prompt,
          cursor: expandedCursor,
          entries,
          currentProjectId,
          maxResults: MAX_AUTOCOMPLETE_RESULTS,
          ...(lastFetchedAt !== null ? { nowMs: lastFetchedAt } : {}),
        })
      : EMPTY_CANDIDATES;

  const skillCards =
    eligible && knowledgeEnabled && knowledgeCards.length > 0
      ? knowledgeCards.filter((card) => card.sourceKind === "learn-doc")
      : EMPTY_KNOWLEDGE_CARDS;

  const matchedSkillCards =
    eligible && skillCards.length > 0
      ? matchKnowledgeCards({
          prompt,
          cursor: expandedCursor,
          cards: skillCards,
          maxResults: MAX_AUTOCOMPLETE_RESULTS,
        })
      : EMPTY_MATCHED_CARDS;

  const skillMatchedIdsKey = matchedSkillCards
    .slice(0, 3)
    .map((match) => match.card.id)
    .join(",");

  const isNoProject = currentProjectId === null;
  const normalizedPromptKey = trimmedPrompt.toLowerCase();
  const promptWithinRewriteBounds =
    trimmedPrompt.length >= MIN_REWRITE_PROMPT_CHARS &&
    trimmedPrompt.length <= MAX_REWRITE_PROMPT_CHARS;

  const skillRewriteCacheKey =
    eligible &&
    knowledgeEnabled &&
    rewriteEnabled &&
    isLocalWorkbenchEnv &&
    !environmentUnavailable &&
    modelAvailable &&
    promptWithinRewriteBounds &&
    skillMatchedIdsKey.length > 0
      ? `cards\u0000skill\u0000${knowledgeScopeKey}\u0000${String(knowledgeRevision)}\u0000${normalizedPromptKey}\u0000${skillMatchedIdsKey}`
      : "";

  const recallCacheKey =
    eligible &&
    recallEnabled &&
    isLocalWorkbenchEnv &&
    !environmentUnavailable &&
    promptWithinRewriteBounds
      ? `recall\u0000${isNoProject ? "1" : "0"}\u0000${knowledgeScopeKey}\u0000${normalizedPromptKey}`
      : "";

  const cachedSkillRewriteEntry = usePromptAutocompleteStore((state) =>
    skillRewriteCacheKey ? state.rewriteCache[skillRewriteCacheKey] : undefined,
  );
  const cachedRecallEntry = usePromptAutocompleteStore((state) =>
    recallCacheKey ? state.rewriteCache[recallCacheKey] : undefined,
  );

  const cachedSkillRewriteSuggestions =
    cachedSkillRewriteEntry && sessionNowMs - cachedSkillRewriteEntry.at <= REWRITE_CACHE_TTL_MS
      ? cachedSkillRewriteEntry.suggestions
      : undefined;
  const cachedRecallSuggestions =
    cachedRecallEntry && sessionNowMs - cachedRecallEntry.at <= REWRITE_CACHE_TTL_MS
      ? cachedRecallEntry.suggestions
      : undefined;

  const activeCardsRewriteCacheKey = activeTab === "skill" ? skillRewriteCacheKey : "";
  const activeCardsRewriteIdsKey = activeTab === "skill" ? skillMatchedIdsKey : "";
  const activeCardsCachedSuggestions =
    activeTab === "skill" ? cachedSkillRewriteSuggestions : undefined;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- debounces 150ms mode=cards rewrite requests for the active skill tab with AbortController cancellation and 9s timeout guard
  useEffect(() => {
    if (
      !activeCardsRewriteCacheKey ||
      activeCardsCachedSuggestions !== undefined ||
      cardsRewriteFailedKey === activeCardsRewriteCacheKey
    ) {
      return;
    }

    let cancelled = false;
    let timedOut = false;
    let controller: AbortController | null = null;
    let timeoutTimer: number | null = null;
    const matchedCardIds = activeCardsRewriteIdsKey.split(",").filter((id) => id.length > 0);
    if (matchedCardIds.length === 0) return;

    const timer = window.setTimeout(() => {
      if (cancelled) return;
      const latestEntry =
        usePromptAutocompleteStore.getState().rewriteCache[activeCardsRewriteCacheKey];
      if (latestEntry && Date.now() - latestEntry.at <= REWRITE_CACHE_TTL_MS) {
        return;
      }
      controller = new AbortController();
      timeoutTimer = window.setTimeout(() => {
        if (cancelled) return;
        timedOut = true;
        controller?.abort();
        setCardsRewriteLoadingKey((current) =>
          current === activeCardsRewriteCacheKey ? null : current,
        );
        setCardsRewriteFailedKey(activeCardsRewriteCacheKey);
      }, REWRITE_FETCH_TIMEOUT_MS);
      setCardsRewriteLoadingKey(activeCardsRewriteCacheKey);
      void requestPromptAutocompleteRewrite(
        environmentId,
        {
          mode: "cards",
          prompt: trimmedPrompt,
          matchedCardIds,
          projectCwd: currentProjectCwd,
          noProject: isNoProject,
        },
        controller.signal,
      ).then(
        (data) => {
          if (timeoutTimer !== null) {
            window.clearTimeout(timeoutTimer);
            timeoutTimer = null;
          }
          if (cancelled || timedOut || controller?.signal.aborted) return;
          if (data.cacheable !== false) {
            usePromptAutocompleteStore
              .getState()
              .cacheRewriteSuggestions(activeCardsRewriteCacheKey, data.suggestions);
            setCardsRewriteFailedKey((current) =>
              current === activeCardsRewriteCacheKey ? null : current,
            );
            setTransientRewriteResult((current) =>
              current?.key === activeCardsRewriteCacheKey ? null : current,
            );
          } else {
            setCardsRewriteFailedKey(activeCardsRewriteCacheKey);
            setTransientRewriteResult(
              data.suggestions.length > 0
                ? { key: activeCardsRewriteCacheKey, suggestions: data.suggestions }
                : null,
            );
          }
          setCardsRewriteLoadingKey((current) =>
            current === activeCardsRewriteCacheKey ? null : current,
          );
        },
        () => {
          if (timeoutTimer !== null) {
            window.clearTimeout(timeoutTimer);
            timeoutTimer = null;
          }
          if (cancelled || timedOut || controller?.signal.aborted) return;
          setCardsRewriteLoadingKey((current) =>
            current === activeCardsRewriteCacheKey ? null : current,
          );
          setCardsRewriteFailedKey(activeCardsRewriteCacheKey);
        },
      );
    }, TAB_ASYNC_DEBOUNCE_MS);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      if (timeoutTimer !== null) {
        window.clearTimeout(timeoutTimer);
      }
      controller?.abort();
      setCardsRewriteLoadingKey((current) =>
        current === activeCardsRewriteCacheKey ? null : current,
      );
    };
  }, [
    activeCardsCachedSuggestions,
    activeCardsRewriteCacheKey,
    activeCardsRewriteIdsKey,
    cardsRewriteFailedKey,
    currentProjectCwd,
    environmentId,
    isNoProject,
    trimmedPrompt,
  ]);

  const activeRecallKey = activeTab === "recall" ? recallCacheKey : "";

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- strictly lazy 150ms debounced mode=recall fetch only while popup is open on the recall tab, with AbortController cancellation and 9s timeout guard
  useEffect(() => {
    if (
      !activeRecallKey ||
      cachedRecallSuggestions !== undefined ||
      recallFailedKey === activeRecallKey
    ) {
      return;
    }

    let cancelled = false;
    let timedOut = false;
    let controller: AbortController | null = null;
    let timeoutTimer: number | null = null;

    const timer = window.setTimeout(() => {
      if (cancelled) return;
      const latestEntry = usePromptAutocompleteStore.getState().rewriteCache[activeRecallKey];
      if (latestEntry && Date.now() - latestEntry.at <= REWRITE_CACHE_TTL_MS) {
        return;
      }
      controller = new AbortController();
      timeoutTimer = window.setTimeout(() => {
        if (cancelled) return;
        timedOut = true;
        controller?.abort();
        setRecallLoadingKey((current) => (current === activeRecallKey ? null : current));
        setRecallFailedKey(activeRecallKey);
      }, REWRITE_FETCH_TIMEOUT_MS);
      setRecallLoadingKey(activeRecallKey);
      void requestPromptAutocompleteRewrite(
        environmentId,
        {
          mode: "recall",
          prompt: trimmedPrompt,
          projectCwd: currentProjectCwd,
          noProject: isNoProject,
        },
        controller.signal,
      ).then(
        (data) => {
          if (timeoutTimer !== null) {
            window.clearTimeout(timeoutTimer);
            timeoutTimer = null;
          }
          if (cancelled || timedOut || controller?.signal.aborted) return;
          if (data.cacheable !== false) {
            usePromptAutocompleteStore
              .getState()
              .cacheRewriteSuggestions(activeRecallKey, data.suggestions);
            setRecallFailedKey((current) => (current === activeRecallKey ? null : current));
            setTransientRewriteResult((current) =>
              current?.key === activeRecallKey ? null : current,
            );
          } else {
            setRecallFailedKey(activeRecallKey);
            setTransientRewriteResult(
              data.suggestions.length > 0
                ? { key: activeRecallKey, suggestions: data.suggestions }
                : null,
            );
          }
          setRecallLoadingKey((current) => (current === activeRecallKey ? null : current));
        },
        () => {
          if (timeoutTimer !== null) {
            window.clearTimeout(timeoutTimer);
            timeoutTimer = null;
          }
          if (cancelled || timedOut || controller?.signal.aborted) return;
          setRecallLoadingKey((current) => (current === activeRecallKey ? null : current));
          setRecallFailedKey(activeRecallKey);
        },
      );
    }, TAB_ASYNC_DEBOUNCE_MS);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      if (timeoutTimer !== null) {
        window.clearTimeout(timeoutTimer);
      }
      controller?.abort();
      setRecallLoadingKey((current) => (current === activeRecallKey ? null : current));
    };
  }, [
    activeRecallKey,
    cachedRecallSuggestions,
    currentProjectCwd,
    environmentId,
    isNoProject,
    recallFailedKey,
    trimmedPrompt,
  ]);

  const effectiveSkillRewriteSuggestions =
    cachedSkillRewriteSuggestions ??
    (transientRewriteResult?.key === skillRewriteCacheKey
      ? transientRewriteResult.suggestions
      : undefined);
  const effectiveRecallSuggestions =
    cachedRecallSuggestions ??
    (transientRewriteResult?.key === recallCacheKey
      ? transientRewriteResult.suggestions
      : undefined);

  const skillRewriteCandidates =
    effectiveSkillRewriteSuggestions && effectiveSkillRewriteSuggestions.length > 0
      ? buildRewriteCandidates({
          prompt,
          cursor: expandedCursor,
          suggestions: effectiveSkillRewriteSuggestions,
          matchedCards: matchedSkillCards,
        })
      : EMPTY_CANDIDATES;

  const skillCandidates =
    eligible && matchedSkillCards.length > 0
      ? mergeAutocompleteCandidates({
          prompt,
          historyCandidates: EMPTY_CANDIDATES,
          rewriteCandidates: skillRewriteCandidates,
          knowledgeCandidates: matchedSkillCards.map((match) => match.candidate),
          maxResults: MAX_AUTOCOMPLETE_RESULTS,
        })
      : EMPTY_CANDIDATES;

  const recallSuggestions = effectiveRecallSuggestions ?? EMPTY_REWRITE_SUGGESTIONS;
  const recallCandidates =
    eligible && recallSuggestions.length > 0
      ? buildRecallCandidates({
          prompt,
          cursor: expandedCursor,
          suggestions: recallSuggestions,
        })
      : EMPTY_CANDIDATES;

  const isRecallLoading = Boolean(
    eligible &&
    activeTab === "recall" &&
    activeRecallKey &&
    ((cachedRecallSuggestions === undefined && recallFailedKey !== activeRecallKey) ||
      recallLoadingKey === activeRecallKey),
  );

  const candidates = !eligible
    ? EMPTY_CANDIDATES
    : activeTab === "history"
      ? historyCandidates
      : activeTab === "recall"
        ? recallCandidates
        : skillCandidates;

  const tabs: PromptAutocompleteTabSummary[] = visibleTabs.map((tabId) => {
    if (tabId === "history") {
      return { id: tabId, label: TAB_LABELS[tabId], count: historyCandidates.length };
    }
    if (tabId === "recall") {
      return {
        id: tabId,
        label: TAB_LABELS[tabId],
        count: recallCandidates.length,
        loading: isRecallLoading,
        ...(isNoProject ? { isNoProject: true } : {}),
      };
    }
    return { id: tabId, label: TAB_LABELS[tabId], count: skillCandidates.length };
  });

  const inputKey = `${activeTab}\u0000${prompt}\u0000${String(expandedCursor)}`;
  const pinnedIndex =
    selectionState.inputKey === inputKey && selectionState.candidateId !== null
      ? candidates.findIndex((candidate) => candidate.id === selectionState.candidateId)
      : -1;
  const activeIndex = pinnedIndex >= 0 ? pinnedIndex : 0;

  const activeCandidate = candidates[activeIndex] ?? candidates[0] ?? null;
  const popupOpen = eligible;
  const isRewriting = Boolean(
    popupOpen &&
    activeCardsRewriteCacheKey &&
    cardsRewriteLoadingKey === activeCardsRewriteCacheKey,
  );
  const inlineAutocompletePreview =
    popupOpen && activeCandidate ? resolveInlineAutocompletePreview(prompt, activeCandidate) : null;
  const inlineAutocompleteSuffix = inlineAutocompletePreview?.text ?? null;

  const liveRef = useRef<LiveAutocompleteState>({
    active: false,
    activeTab: "history",
    visibleTabs: ["history"],
    candidates: [],
    activeIndex: 0,
    inputKey: "",
    prompt: "",
    cursor: 0,
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors committed autocomplete state into refs for synchronous keyboard and double-space handlers
  useLayoutEffect(() => {
    liveRef.current = {
      active: popupOpen,
      activeTab,
      visibleTabs,
      candidates,
      activeIndex,
      inputKey,
      prompt,
      cursor: expandedCursor,
    };
    lastObservedSnapshotRef.current = {
      prompt,
      cursor: expandedCursor,
    };
  });

  const syncEditorCursorState = useStableCallback(() => {
    const editor = composerEditorRef.current;
    if (!editor) return;
    const range = editor.readSelectionRange();
    setSelectionCollapsed(range.start === range.end);
    setIsInCodeBlock(editor.isInCodeBlock?.() ?? false);
  });

  const refreshIndexesIfAvailable = useStableCallback(() => {
    if (!enabled || !isLocalWorkbenchEnv || environmentUnavailable) return;
    const store = usePromptAutocompleteStore.getState();
    void store.ensureLoaded(environmentId);
    if (store.knowledgeEnabled) {
      void store.ensureKnowledgeLoaded(environmentId, currentProjectCwd);
    }
  });

  const openSession = useStableCallback((nextPrompt: string, nextCursor: number) => {
    const store = usePromptAutocompleteStore.getState();
    const initialTab: PromptAutocompleteTab = "history";
    const nextVisibleTabs: PromptAutocompleteTab[] = ["history"];
    if (store.recallEnabled) nextVisibleTabs.push("recall");
    if (store.knowledgeEnabled) nextVisibleTabs.push("skill");
    liveRef.current = {
      ...liveRef.current,
      active: true,
      activeTab: initialTab,
      visibleTabs: nextVisibleTabs,
      prompt: nextPrompt,
      cursor: nextCursor,
    };
    setRequestedTab(initialTab);
    setSelectionState({ inputKey: "", candidateId: null });
    setSessionNowMs(Date.now());
    setRecallFailedKey(null);
    setCardsRewriteFailedKey(null);
    setTransientRewriteResult(null);
    setIsEditorFocused(true);
    focusedRef.current = true;
    setSessionOpen(true);
    if (store.enabled && isLocalWorkbenchEnv && !environmentUnavailable) {
      void store.ensureLoaded(environmentId);
      if (store.knowledgeEnabled) {
        void store.ensureKnowledgeLoaded(environmentId, currentProjectCwd);
      }
    }
  });

  const dismiss = useStableCallback(() => {
    const live = liveRef.current;
    liveRef.current = {
      ...live,
      active: false,
      candidates: EMPTY_CANDIDATES,
    };
    setSessionOpen(false);
    setSelectionState({ inputKey: "", candidateId: null });
    setRecallFailedKey(null);
    setCardsRewriteFailedKey(null);
    setTransientRewriteResult(null);
  });

  const triggerManual = useStableCallback((): boolean => {
    if (
      !enabled ||
      composingRef.current ||
      composerMenuOpen ||
      isStashMenuOpen ||
      isLiteralPendingAnswer ||
      hasPendingQuestion ||
      editorDisabled
    ) {
      return false;
    }
    const editor = composerEditorRef.current;
    if (editor?.isInCodeBlock?.()) return false;
    const range = editor?.readSelectionRange();
    if (range && range.start !== range.end) return false;
    const snapshot = readComposerSnapshot();
    const trimmed = snapshot.value.trim();
    if (trimmed.length === 0 || trimmed.startsWith("/")) {
      return false;
    }
    if (detectComposerTrigger(snapshot.value, snapshot.expandedCursor) !== null) {
      return false;
    }
    if (editor && !focusedRef.current) {
      editor.focus();
    }
    setSelectionCollapsed(true);
    setIsInCodeBlock(false);
    openSession(snapshot.value, snapshot.expandedCursor);
    return true;
  });

  const handlePromptChange = useStableCallback(
    (
      nextPrompt: string,
      nextExpandedCursor: number,
      textChanged: boolean,
      fromHistory: boolean = false,
    ) => {
      syncEditorCursorState();
      const previous = lastObservedSnapshotRef.current;
      lastObservedSnapshotRef.current = {
        prompt: nextPrompt,
        cursor: nextExpandedCursor,
      };

      const trimmedNext = nextPrompt.trim();
      if (trimmedNext.length === 0 || nextPrompt.trimStart().startsWith("/")) {
        if (liveRef.current.active) {
          dismiss();
        }
        return;
      }

      if (liveRef.current.active) {
        if (textChanged) {
          setSessionNowMs(Date.now());
          setRecallFailedKey(null);
          setCardsRewriteFailedKey(null);
          setTransientRewriteResult(null);
        }
        return;
      }

      if (
        !enabled ||
        composingRef.current ||
        isStashMenuOpen ||
        isLiteralPendingAnswer ||
        hasPendingQuestion ||
        editorDisabled
      ) {
        return;
      }

      const editor = composerEditorRef.current;
      if (editor?.isInCodeBlock?.()) return;
      const range = editor?.readSelectionRange();
      if (range && range.start !== range.end) return;
      if (detectComposerTrigger(nextPrompt, nextExpandedCursor) !== null) return;

      if (
        !isSingleSpaceDoubleTrigger({
          previousPrompt: previous.prompt,
          previousCursor: previous.cursor,
          nextPrompt,
          nextCursor: nextExpandedCursor,
          textChanged,
          fromHistory,
        })
      ) {
        return;
      }

      const strippedPrompt =
        nextPrompt.slice(0, nextExpandedCursor - 2) + nextPrompt.slice(nextExpandedCursor);
      const strippedCursor = nextExpandedCursor - 2;
      const applied = applyPromptReplacement(nextExpandedCursor - 2, nextExpandedCursor, "", {
        focusEditorAfterReplace: true,
      });
      if (!applied) return;

      lastObservedSnapshotRef.current = {
        prompt: strippedPrompt,
        cursor: strippedCursor,
      };
      setSelectionCollapsed(true);
      setIsInCodeBlock(false);
      openSession(strippedPrompt, strippedCursor);
    },
  );

  const onFocusChange = useStableCallback((focused: boolean) => {
    focusedRef.current = focused;
    setIsEditorFocused(focused);
    if (focused) {
      syncEditorCursorState();
      refreshIndexesIfAvailable();
    } else {
      dismiss();
    }
  });

  const onCompositionChange = useStableCallback((composing: boolean) => {
    composingRef.current = composing;
    setIsEditorComposing(composing);
  });

  const selectTab = useStableCallback((tab: PromptAutocompleteTab) => {
    const live = liveRef.current;
    if (!live.visibleTabs.includes(tab)) return;
    liveRef.current = { ...live, activeTab: tab, activeIndex: 0 };
    setRequestedTab(tab);
    setSelectionState({ inputKey: "", candidateId: null });
    setSessionNowMs(Date.now());
    setRecallFailedKey(null);
    setCardsRewriteFailedKey(null);
    setTransientRewriteResult(null);
  });

  const switchTab = useStableCallback((direction: "next" | "prev") => {
    const live = liveRef.current;
    const currentTabs = live.visibleTabs;
    if (currentTabs.length < 2) return;
    const currentIdx = currentTabs.indexOf(live.activeTab);
    const safeIdx = currentIdx >= 0 ? currentIdx : 0;
    const delta = direction === "next" ? 1 : -1;
    const nextTab = currentTabs[(safeIdx + delta + currentTabs.length) % currentTabs.length]!;
    liveRef.current = { ...live, activeTab: nextTab, activeIndex: 0 };
    setRequestedTab(nextTab);
    setSelectionState({ inputKey: "", candidateId: null });
    setSessionNowMs(Date.now());
    setRecallFailedKey(null);
    setCardsRewriteFailedKey(null);
    setTransientRewriteResult(null);
  });

  const acceptCandidate = useStableCallback((candidate: PromptAutocompleteCandidate): boolean => {
    const snapshot = readComposerSnapshot();
    const live = liveRef.current;
    if (snapshot.value !== live.prompt || snapshot.expandedCursor !== live.cursor) {
      return false;
    }
    const applied = applyPromptReplacement(
      candidate.replaceStart,
      candidate.replaceEnd,
      candidate.text,
      { focusEditorAfterReplace: true },
    );
    if (applied) {
      const safeStart = Math.max(0, Math.min(live.prompt.length, candidate.replaceStart));
      const safeEnd = Math.max(safeStart, Math.min(live.prompt.length, candidate.replaceEnd));
      const expectedPrompt =
        live.prompt.slice(0, safeStart) + candidate.text + live.prompt.slice(safeEnd);
      const expectedCursor = expandCollapsedComposerCursor(
        expectedPrompt,
        collapseExpandedComposerCursor(
          expectedPrompt,
          safeStart + candidate.text.length,
          isLiteralPendingAnswer,
        ),
        isLiteralPendingAnswer,
      );
      const afterSnapshot = readComposerSnapshot();
      const snapshotUpdated =
        afterSnapshot.value !== live.prompt || afterSnapshot.expandedCursor !== live.cursor;
      const actualPrompt = snapshotUpdated ? afterSnapshot.value : expectedPrompt;
      const actualCursor = snapshotUpdated ? afterSnapshot.expandedCursor : expectedCursor;
      lastObservedSnapshotRef.current = { prompt: actualPrompt, cursor: actualCursor };
      liveRef.current = {
        ...live,
        active: false,
        candidates: EMPTY_CANDIDATES,
        prompt: actualPrompt,
        cursor: actualCursor,
      };
      setSessionOpen(false);
      setSelectionState({ inputKey: "", candidateId: null });
      setRecallFailedKey(null);
      setCardsRewriteFailedKey(null);
      setTransientRewriteResult(null);
    }
    return applied;
  });

  const highlightIndex = useStableCallback((index: number) => {
    const live = liveRef.current;
    if (index < 0 || index >= live.candidates.length) return;
    const target = live.candidates[index];
    if (!target) return;
    liveRef.current = { ...live, activeIndex: index };
    setSelectionState({ inputKey: live.inputKey, candidateId: target.id });
  });

  const keyActions: PromptAutocompleteKeyActions = {
    isActive: () => {
      const live = liveRef.current;
      if (!live.active) return false;
      const editor = composerEditorRef.current;
      if (editor?.isInCodeBlock?.()) return false;
      const range = editor?.readSelectionRange();
      if (range && range.start !== range.end) return false;
      const snapshot = readComposerSnapshot();
      return snapshot.value === live.prompt && snapshot.expandedCursor === live.cursor;
    },
    candidateCount: () => liveRef.current.candidates.length,
    triggerManual,
    acceptActive: () => {
      const live = liveRef.current;
      const candidate = live.candidates[live.activeIndex] ?? live.candidates[0] ?? null;
      if (!candidate) return false;
      return acceptCandidate(candidate);
    },
    cycle: (direction) => {
      const live = liveRef.current;
      const count = live.candidates.length;
      if (count < 2) return;
      const delta = direction === "next" ? 1 : -1;
      const nextIndex = (live.activeIndex + delta + count) % count;
      const nextCandidate = live.candidates[nextIndex];
      if (!nextCandidate) return;
      liveRef.current = { ...live, activeIndex: nextIndex };
      setSelectionState({ inputKey: live.inputKey, candidateId: nextCandidate.id });
    },
    switchTab,
    dismiss,
  };

  return {
    enabled,
    popupOpen,
    tabs,
    activeTab,
    candidates,
    activeIndex,
    isRewriting,
    isTabLoading: isRecallLoading,
    isNoProject,
    inlineAutocompleteSuffix,
    triggerManual,
    dismiss,
    selectTab,
    acceptCandidate,
    highlightIndex,
    handlePromptChange,
    onFocusChange,
    onCompositionChange,
    syncEditorCursorState,
    keyActions,
  };
}
