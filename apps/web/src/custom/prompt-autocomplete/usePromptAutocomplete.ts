import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";

import type { ComposerPromptEditorHandle } from "../../components/ComposerPromptEditorTiptap";
import {
  collapseExpandedComposerCursor,
  expandCollapsedComposerCursor,
} from "../../composer-logic";
import { useStableCallback } from "../../hooks/useStableCallback";
import {
  requestPromptAutocompleteRewrite,
  type KnowledgeAutocompleteCardData,
  type PromptAutocompleteRewriteSuggestionData,
} from "../workbench/api";
import {
  buildRewriteCandidates,
  matchKnowledgeCards,
  mergeAutocompleteCandidates,
} from "./knowledgeMatcher";
import { matchPromptAutocomplete, type PromptAutocompleteCandidate } from "./matcher";
import { makeKnowledgeScopeKey, usePromptAutocompleteStore } from "./promptAutocompleteStore";

export interface PromptAutocompleteKeyActions {
  readonly isActive: () => boolean;
  readonly hasGhostSuffix: () => boolean;
  readonly candidateCount: () => number;
  readonly acceptActive: () => boolean;
  readonly cycle: (direction: "next" | "prev") => void;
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
  ) => boolean;
}

interface LiveAutocompleteState {
  readonly active: boolean;
  readonly candidates: readonly PromptAutocompleteCandidate[];
  readonly activeIndex: number;
  readonly inputKey: string;
  readonly prompt: string;
  readonly cursor: number;
}

const MAX_AUTOCOMPLETE_RESULTS = 10;
const REWRITE_DEBOUNCE_MS = 600;
const MIN_REWRITE_PROMPT_CHARS = 4;
const MAX_REWRITE_PROMPT_CHARS = 400;
const EMPTY_KNOWLEDGE_CARDS: readonly KnowledgeAutocompleteCardData[] = [];
const EMPTY_CANDIDATES: readonly PromptAutocompleteCandidate[] = [];
const EMPTY_REWRITE_SUGGESTIONS: readonly PromptAutocompleteRewriteSuggestionData[] = [];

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
  const [dismissed, setDismissed] = useState<{
    readonly prompt: string;
    readonly cursor: number;
  } | null>(null);
  const [selectionState, setSelectionState] = useState<{
    readonly inputKey: string;
    readonly candidateId: string | null;
  }>({ inputKey: "", candidateId: null });
  const [rewriteLoadingKey, setRewriteLoadingKey] = useState<string | null>(null);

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

  const expandedCursor = expandCollapsedComposerCursor(prompt, cursor, isLiteralPendingAnswer);
  const isDismissed =
    dismissed !== null && dismissed.prompt === prompt && dismissed.cursor === expandedCursor;

  const hasAnySource = entries.length > 0 || (knowledgeEnabled && knowledgeCards.length > 0);
  const eligible =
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
    !isDismissed &&
    prompt.length > 0 &&
    hasAnySource;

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

  const matchedKnowledge =
    eligible && knowledgeEnabled && knowledgeCards.length > 0
      ? matchKnowledgeCards({
          prompt,
          cursor: expandedCursor,
          cards: knowledgeCards,
          maxResults: MAX_AUTOCOMPLETE_RESULTS,
        })
      : [];

  const matchedCardIdsKey = matchedKnowledge
    .slice(0, 3)
    .map((match) => match.card.id)
    .join(",");
  const trimmedPrompt = prompt.trim();
  const rewriteEligible =
    eligible &&
    knowledgeEnabled &&
    rewriteEnabled &&
    isLocalWorkbenchEnv &&
    !environmentUnavailable &&
    modelAvailable &&
    trimmedPrompt.length >= MIN_REWRITE_PROMPT_CHARS &&
    trimmedPrompt.length <= MAX_REWRITE_PROMPT_CHARS &&
    matchedCardIdsKey.length > 0;

  const rewriteCacheKey = rewriteEligible
    ? `${knowledgeScopeKey}\u0000${String(knowledgeRevision)}\u0000${trimmedPrompt}\u0000${matchedCardIdsKey}`
    : "";

  const cachedRewriteSuggestions = usePromptAutocompleteStore((state) =>
    rewriteCacheKey ? state.rewriteCache[rewriteCacheKey] : undefined,
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- debounces 600ms prompt rewrite requests to sidecar with AbortController cancellation
  useEffect(() => {
    if (!rewriteCacheKey || cachedRewriteSuggestions !== undefined) {
      return;
    }

    let cancelled = false;
    let controller: AbortController | null = null;
    const matchedCardIds = matchedCardIdsKey.split(",").filter((id) => id.length > 0);

    const timer = window.setTimeout(() => {
      if (cancelled) return;
      controller = new AbortController();
      setRewriteLoadingKey(rewriteCacheKey);
      void requestPromptAutocompleteRewrite(
        environmentId,
        {
          prompt: trimmedPrompt,
          matchedCardIds,
          projectCwd: currentProjectCwd,
        },
        controller.signal,
      ).then(
        (data) => {
          if (cancelled || controller?.signal.aborted) return;
          usePromptAutocompleteStore
            .getState()
            .cacheRewriteSuggestions(rewriteCacheKey, data.suggestions);
          setRewriteLoadingKey((current) => (current === rewriteCacheKey ? null : current));
        },
        () => {
          if (cancelled || controller?.signal.aborted) return;
          setRewriteLoadingKey((current) => (current === rewriteCacheKey ? null : current));
        },
      );
    }, REWRITE_DEBOUNCE_MS);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      controller?.abort();
      setRewriteLoadingKey((current) => (current === rewriteCacheKey ? null : current));
    };
  }, [
    cachedRewriteSuggestions,
    currentProjectCwd,
    environmentId,
    matchedCardIdsKey,
    rewriteCacheKey,
    trimmedPrompt,
  ]);

  const activeRewriteSuggestions =
    rewriteCacheKey && cachedRewriteSuggestions !== undefined
      ? cachedRewriteSuggestions
      : EMPTY_REWRITE_SUGGESTIONS;

  const rewriteCandidates =
    activeRewriteSuggestions.length > 0
      ? buildRewriteCandidates({
          prompt,
          cursor: expandedCursor,
          suggestions: activeRewriteSuggestions,
          matchedCards: matchedKnowledge,
        })
      : EMPTY_CANDIDATES;

  const knowledgeCandidates =
    matchedKnowledge.length > 0
      ? matchedKnowledge.map((match) => match.candidate)
      : EMPTY_CANDIDATES;

  const candidates = eligible
    ? mergeAutocompleteCandidates({
        prompt,
        historyCandidates,
        rewriteCandidates,
        knowledgeCandidates,
        maxResults: MAX_AUTOCOMPLETE_RESULTS,
      })
    : EMPTY_CANDIDATES;

  const inputKey = `${prompt}\u0000${String(expandedCursor)}`;
  const pinnedIndex =
    selectionState.inputKey === inputKey && selectionState.candidateId !== null
      ? candidates.findIndex((candidate) => candidate.id === selectionState.candidateId)
      : -1;
  const activeIndex = pinnedIndex >= 0 ? pinnedIndex : 0;

  const activeCandidate = candidates[activeIndex] ?? candidates[0] ?? null;
  const isActive = eligible && candidates.length > 0 && activeCandidate !== null;
  const isRewriting = Boolean(isActive && rewriteCacheKey && rewriteLoadingKey === rewriteCacheKey);
  const inlineAutocompletePreview =
    isActive && activeCandidate ? resolveInlineAutocompletePreview(prompt, activeCandidate) : null;
  const inlineAutocompleteSuffix = inlineAutocompletePreview?.text ?? null;

  const liveRef = useRef<LiveAutocompleteState>({
    active: false,
    candidates: [],
    activeIndex: 0,
    inputKey: "",
    prompt: "",
    cursor: 0,
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors committed autocomplete candidates into a ref for synchronous keyboard handlers
  useLayoutEffect(() => {
    liveRef.current = {
      active: isActive,
      candidates,
      activeIndex,
      inputKey,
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

  const onFocusChange = useStableCallback((focused: boolean) => {
    setIsEditorFocused(focused);
    if (focused) {
      syncEditorCursorState();
      if (enabled && isLocalWorkbenchEnv && !environmentUnavailable) {
        const store = usePromptAutocompleteStore.getState();
        void store.ensureLoaded(environmentId);
        if (store.knowledgeEnabled) {
          void store.ensureKnowledgeLoaded(environmentId, currentProjectCwd);
        }
      }
    }
  });

  const onCompositionChange = useStableCallback((composing: boolean) => {
    setIsEditorComposing(composing);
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
      liveRef.current = {
        ...live,
        active: false,
        candidates: EMPTY_CANDIDATES,
        prompt: actualPrompt,
        cursor: actualCursor,
      };
      setDismissed({ prompt: actualPrompt, cursor: actualCursor });
      setSelectionState({ inputKey: "", candidateId: null });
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
      if (!live.active || live.candidates.length === 0) return false;
      const editor = composerEditorRef.current;
      if (editor?.isInCodeBlock?.()) return false;
      const range = editor?.readSelectionRange();
      if (range && range.start !== range.end) return false;
      const snapshot = readComposerSnapshot();
      return snapshot.value === live.prompt && snapshot.expandedCursor === live.cursor;
    },
    hasGhostSuffix: () => {
      const live = liveRef.current;
      const candidate = live.candidates[live.activeIndex] ?? live.candidates[0] ?? null;
      if (!candidate) return false;
      return resolveInlineAutocompletePreview(live.prompt, candidate)?.isPurePrefixSuffix ?? false;
    },
    candidateCount: () => liveRef.current.candidates.length,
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
    dismiss: () => {
      const live = liveRef.current;
      liveRef.current = { ...live, active: false, candidates: [] };
      setDismissed({ prompt: live.prompt, cursor: live.cursor });
    },
  };

  return {
    popupOpen: isActive,
    candidates,
    activeIndex,
    isRewriting,
    inlineAutocompleteSuffix,
    acceptCandidate,
    highlightIndex,
    onFocusChange,
    onCompositionChange,
    syncEditorCursorState,
    keyActions,
  };
}
