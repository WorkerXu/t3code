import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";

import type { ComposerPromptEditorHandle } from "../../components/ComposerPromptEditorTiptap";
import {
  collapseExpandedComposerCursor,
  detectComposerTrigger,
  expandCollapsedComposerCursor,
} from "../../composer-logic";
import { useStableCallback } from "../../hooks/useStableCallback";
import { predictPromptCompletion } from "../workbench/api";
import {
  AI_PREDICTION_DEFAULT_DEBOUNCE_MS,
  lookupClientPredictionCache,
  shouldAutoTriggerAiPrediction,
  storeClientPredictionCache,
  takeNextCompletionChunk,
  type ClientPredictionCacheEntry,
} from "./aiPrediction";
import { matchPromptAutocomplete, type PromptAutocompleteCandidate } from "./matcher";
import { usePromptAutocompleteStore } from "./promptAutocompleteStore";

export interface PromptAutocompleteKeyActions {
  readonly isActive: () => boolean;
  readonly candidateCount: () => number;
  readonly hasInlinePrediction?: () => boolean;
  readonly acceptInlinePrediction?: (mode: "full" | "chunk") => boolean;
  readonly triggerManual: () => boolean;
  readonly acceptActive: () => boolean;
  readonly cycle: (direction: "next" | "prev") => void;
  readonly dismiss: () => void;
}

export interface UsePromptAutocompleteInput {
  readonly environmentId: string;
  readonly currentProjectId: string | null;
  readonly threadId?: string | null;
  readonly workspaceRoot?: string | null;
  readonly aiDebounceMs?: number;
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

type AutocompleteTriggerMode = "closed" | "auto" | "manual";

interface AiGhostState {
  readonly scopeKey: string;
  readonly prompt: string;
  readonly cursor: number;
  readonly suffix: string;
}

interface LiveAutocompleteState {
  readonly active: boolean;
  readonly triggerMode: AutocompleteTriggerMode;
  readonly candidates: readonly PromptAutocompleteCandidate[];
  readonly activeIndex: number;
  readonly inputKey: string;
  readonly prompt: string;
  readonly cursor: number;
  readonly aiGhost: AiGhostState | null;
}

const MAX_AUTOCOMPLETE_RESULTS = 10;
const EMPTY_CANDIDATES: readonly PromptAutocompleteCandidate[] = [];
const MISSING_KEY_BACKOFF_MS = 5 * 60_000;
const RATE_LIMIT_BACKOFF_MS = 30_000;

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
    threadId = null,
    workspaceRoot = null,
    aiDebounceMs = AI_PREDICTION_DEFAULT_DEBOUNCE_MS,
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
  const aiEnabled = usePromptAutocompleteStore((state) => state.aiEnabled);
  const entries = usePromptAutocompleteStore((state) => state.entries);
  const lastFetchedAt = usePromptAutocompleteStore((state) => state.lastFetchedAt);

  const [isEditorFocused, setIsEditorFocused] = useState(false);
  const [isEditorComposing, setIsEditorComposing] = useState(false);
  const [isInCodeBlock, setIsInCodeBlock] = useState(false);
  const [selectionCollapsed, setSelectionCollapsed] = useState(true);
  const [triggerMode, setTriggerMode] = useState<AutocompleteTriggerMode>("closed");
  const [selectionState, setSelectionState] = useState<{
    readonly inputKey: string;
    readonly candidateId: string | null;
  }>({ inputKey: "", candidateId: null });
  const [aiGhost, setAiGhost] = useState<AiGhostState | null>(null);

  const focusedRef = useRef(false);
  const composingRef = useRef(false);
  const pendingAutoAfterCompositionRef = useRef(false);
  const preCompositionPromptRef = useRef<string | null>(null);
  const suppressedPromptRef = useRef<string | null>(null);
  const aiTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const aiAbortRef = useRef<AbortController | null>(null);
  const aiRequestSeqRef = useRef(0);
  const aiBackoffUntilRef = useRef(0);
  const aiCacheRef = useRef<Map<string, ClientPredictionCacheEntry>>(new Map());

  const expandedCursor = expandCollapsedComposerCursor(prompt, cursor, isLiteralPendingAnswer);
  const scopeKey = `${environmentId}\u0000${threadId ?? ""}\u0000${currentProjectId ?? ""}\u0000${workspaceRoot ?? ""}`;
  const readLatestSnapshot = useStableCallback(() => readComposerSnapshot());

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads the read-only local historical prompt index for this environment when autocomplete is enabled
  useEffect(() => {
    if (!enabled || !isLocalWorkbenchEnv || environmentUnavailable) return;
    void usePromptAutocompleteStore.getState().ensureLoaded(environmentId);
  }, [enabled, environmentId, environmentUnavailable, isLocalWorkbenchEnv]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears pending AI debounce timer and aborts in-flight prediction fetch on unmount
  useEffect(() => {
    return () => {
      if (aiTimerRef.current !== null) {
        clearTimeout(aiTimerRef.current);
        aiTimerRef.current = null;
      }
      aiAbortRef.current?.abort();
      aiAbortRef.current = null;
    };
  }, []);

  const trimmedPrompt = prompt.trim();
  const baseEligible =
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

  const shouldAutoCloseSession =
    triggerMode !== "closed" &&
    (!enabled ||
      composerMenuOpen ||
      isStashMenuOpen ||
      isLiteralPendingAnswer ||
      hasPendingQuestion ||
      editorDisabled ||
      trimmedPrompt.length === 0 ||
      prompt.trimStart().startsWith("/"));
  if (shouldAutoCloseSession) {
    setTriggerMode("closed");
  }

  const eligible = triggerMode !== "closed" && !shouldAutoCloseSession && baseEligible;

  const candidates =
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

  // Non-intrusive rule: in auto mode, only show popup when there is at least 1 candidate.
  // In manual mode (Ctrl+Space / button click), allow showing the empty-state hint.
  const popupOpen = eligible && (triggerMode === "manual" || candidates.length > 0);

  const inputKey = `${prompt}\u0000${String(expandedCursor)}`;
  const pinnedIndex =
    selectionState.inputKey === inputKey && selectionState.candidateId !== null
      ? candidates.findIndex((candidate) => candidate.id === selectionState.candidateId)
      : -1;
  const activeIndex = pinnedIndex >= 0 ? pinnedIndex : 0;

  const activeCandidate = candidates[activeIndex] ?? candidates[0] ?? null;
  const inlineAutocompletePreview =
    popupOpen && activeCandidate ? resolveInlineAutocompletePreview(prompt, activeCandidate) : null;

  const activeAiGhost =
    baseEligible &&
    aiEnabled &&
    isLocalWorkbenchEnv &&
    !environmentUnavailable &&
    !popupOpen &&
    candidates.length === 0 &&
    aiGhost !== null &&
    aiGhost.scopeKey === scopeKey &&
    aiGhost.prompt === prompt &&
    aiGhost.cursor === expandedCursor &&
    aiGhost.suffix.length > 0
      ? aiGhost.suffix
      : null;

  const inlineAutocompleteSuffix = inlineAutocompletePreview?.text ?? activeAiGhost ?? null;

  const liveRef = useRef<LiveAutocompleteState>({
    active: false,
    triggerMode: "closed",
    candidates: [],
    activeIndex: 0,
    inputKey: "",
    prompt: "",
    cursor: 0,
    aiGhost: null,
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors committed autocomplete state into refs for synchronous keyboard and composition handlers
  useLayoutEffect(() => {
    liveRef.current = {
      active: popupOpen,
      triggerMode,
      candidates,
      activeIndex,
      inputKey,
      prompt,
      cursor: expandedCursor,
      aiGhost:
        activeAiGhost !== null
          ? { scopeKey, prompt, cursor: expandedCursor, suffix: activeAiGhost }
          : null,
    };
  });

  const cancelPendingAiPrediction = useStableCallback(() => {
    if (aiTimerRef.current !== null) {
      clearTimeout(aiTimerRef.current);
      aiTimerRef.current = null;
    }
    if (aiAbortRef.current !== null) {
      aiAbortRef.current.abort();
      aiAbortRef.current = null;
    }
    aiRequestSeqRef.current += 1;
  });

  const clearAiGhost = useStableCallback(() => {
    cancelPendingAiPrediction();
    liveRef.current = { ...liveRef.current, aiGhost: null };
    setAiGhost(null);
  });

  const scheduleAiPrediction = useStableCallback(
    (nextPrompt: string, nextCursor: number, options: { readonly manual: boolean }) => {
      cancelPendingAiPrediction();

      const store = usePromptAutocompleteStore.getState();
      if (!store.enabled || !store.aiEnabled || !isLocalWorkbenchEnv || environmentUnavailable) {
        liveRef.current = { ...liveRef.current, aiGhost: null };
        setAiGhost(null);
        return;
      }

      if (!options.manual && !shouldAutoTriggerAiPrediction(nextPrompt, nextCursor)) {
        liveRef.current = { ...liveRef.current, aiGhost: null };
        setAiGhost(null);
        return;
      }

      // 0ms client-side prefix consumption if user typed matching characters of current ghost text.
      const prevGhost = liveRef.current.aiGhost;
      if (
        !options.manual &&
        prevGhost !== null &&
        prevGhost.scopeKey === scopeKey &&
        nextCursor === nextPrompt.length &&
        nextPrompt.length > prevGhost.prompt.length &&
        nextPrompt.startsWith(prevGhost.prompt)
      ) {
        const typedDelta = nextPrompt.slice(prevGhost.prompt.length);
        if (prevGhost.suffix.startsWith(typedDelta)) {
          const remainder = prevGhost.suffix.slice(typedDelta.length);
          const nextGhost =
            remainder.length > 0
              ? { scopeKey, prompt: nextPrompt, cursor: nextCursor, suffix: remainder }
              : null;
          liveRef.current = { ...liveRef.current, aiGhost: nextGhost };
          setAiGhost(nextGhost);
          return;
        }
      }

      const prefix = nextPrompt.slice(0, nextCursor);
      const suffix = nextPrompt.slice(nextCursor);
      const cacheScope = `${scopeKey}\u0000${suffix.slice(0, 64)}`;

      if (!options.manual) {
        const cached = lookupClientPredictionCache(
          aiCacheRef.current,
          cacheScope,
          prefix,
          Date.now(),
        );
        if (cached !== null) {
          const nextGhost =
            cached.length > 0
              ? { scopeKey, prompt: nextPrompt, cursor: nextCursor, suffix: cached }
              : null;
          liveRef.current = { ...liveRef.current, aiGhost: nextGhost };
          setAiGhost(nextGhost);
          return;
        }
      }

      liveRef.current = { ...liveRef.current, aiGhost: null };
      setAiGhost(null);

      if (!options.manual && Date.now() < aiBackoffUntilRef.current) {
        return;
      }

      const seq = aiRequestSeqRef.current + 1;
      aiRequestSeqRef.current = seq;
      const delayMs = options.manual ? 0 : Math.max(0, aiDebounceMs);

      const runFetch = () => {
        aiTimerRef.current = null;
        if (seq !== aiRequestSeqRef.current) return;
        if (!focusedRef.current || composingRef.current) return;
        const snapshot = readLatestSnapshot();
        if (snapshot.value !== nextPrompt || snapshot.expandedCursor !== nextCursor) return;

        const controller = new AbortController();
        aiAbortRef.current = controller;

        void predictPromptCompletion(
          {
            environmentId,
            prefix,
            ...(suffix.length > 0 ? { suffix } : {}),
            threadId,
            projectId: currentProjectId,
            workspaceRoot,
            ...(options.manual ? { manual: true } : {}),
          },
          controller.signal,
        )
          .then((result) => {
            if (seq !== aiRequestSeqRef.current || controller.signal.aborted) return;
            if (aiAbortRef.current === controller) {
              aiAbortRef.current = null;
            }
            if (result.degraded === "missing_key") {
              aiBackoffUntilRef.current = Date.now() + MISSING_KEY_BACKOFF_MS;
              return;
            }
            if (result.degraded === "rate_limited") {
              aiBackoffUntilRef.current = Date.now() + RATE_LIMIT_BACKOFF_MS;
              return;
            }
            if (!result.degraded) {
              storeClientPredictionCache(
                aiCacheRef.current,
                cacheScope,
                prefix,
                result.completion,
                Date.now(),
              );
            }
            if (!focusedRef.current || composingRef.current) return;
            const latest = readLatestSnapshot();
            if (latest.value !== nextPrompt || latest.expandedCursor !== nextCursor) return;
            if (liveRef.current.candidates.length > 0) return;

            if (result.completion.length > 0) {
              const nextGhost: AiGhostState = {
                scopeKey,
                prompt: nextPrompt,
                cursor: nextCursor,
                suffix: result.completion,
              };
              liveRef.current = {
                ...liveRef.current,
                active: false,
                triggerMode: "closed",
                aiGhost: nextGhost,
              };
              setTriggerMode("closed");
              setAiGhost(nextGhost);
            }
          })
          .catch(() => {
            if (aiAbortRef.current === controller) {
              aiAbortRef.current = null;
            }
          });
      };

      if (delayMs === 0) {
        runFetch();
      } else {
        aiTimerRef.current = setTimeout(runFetch, delayMs);
      }
    },
  );

  const syncEditorCursorState = useStableCallback(() => {
    const editor = composerEditorRef.current;
    if (!editor) return;
    const range = editor.readSelectionRange();
    setSelectionCollapsed(range.start === range.end);
    setIsInCodeBlock(editor.isInCodeBlock?.() ?? false);
  });

  const refreshIndexesIfAvailable = useStableCallback(() => {
    if (!enabled || !isLocalWorkbenchEnv || environmentUnavailable) return;
    void usePromptAutocompleteStore.getState().ensureLoaded(environmentId);
  });

  const openSession = useStableCallback(
    (nextPrompt: string, nextCursor: number, mode: "auto" | "manual") => {
      const store = usePromptAutocompleteStore.getState();
      const nextCandidates =
        store.entries.length > 0 && nextPrompt.trim().length > 0
          ? matchPromptAutocomplete({
              prompt: nextPrompt,
              cursor: nextCursor,
              entries: store.entries,
              currentProjectId,
              maxResults: MAX_AUTOCOMPLETE_RESULTS,
              ...(store.lastFetchedAt !== null ? { nowMs: store.lastFetchedAt } : {}),
            })
          : EMPTY_CANDIDATES;
      const willBeActive = mode === "manual" || nextCandidates.length > 0;
      liveRef.current = {
        ...liveRef.current,
        active: willBeActive,
        triggerMode: mode,
        candidates: nextCandidates,
        activeIndex: 0,
        inputKey: `${nextPrompt}\u0000${String(nextCursor)}`,
        prompt: nextPrompt,
        cursor: nextCursor,
      };
      setSelectionState({ inputKey: "", candidateId: null });
      setIsEditorFocused(true);
      focusedRef.current = true;
      setTriggerMode(mode);
      if (store.enabled && isLocalWorkbenchEnv && !environmentUnavailable) {
        void store.ensureLoaded(environmentId);
      }
      if (nextCandidates.length > 0) {
        clearAiGhost();
      } else {
        scheduleAiPrediction(nextPrompt, nextCursor, { manual: mode === "manual" });
      }
    },
  );

  const dismiss = useStableCallback(() => {
    const snapshot = readComposerSnapshot();
    suppressedPromptRef.current = snapshot.value;
    pendingAutoAfterCompositionRef.current = false;
    cancelPendingAiPrediction();
    const live = liveRef.current;
    liveRef.current = {
      ...live,
      active: false,
      triggerMode: "closed",
      candidates: EMPTY_CANDIDATES,
      aiGhost: null,
    };
    setTriggerMode("closed");
    setSelectionState({ inputKey: "", candidateId: null });
    setAiGhost(null);
  });

  const canAutoOpenForSnapshot = useStableCallback(
    (nextPrompt: string, nextExpandedCursor: number): boolean => {
      if (
        !enabled ||
        !focusedRef.current ||
        composingRef.current ||
        composerMenuOpen ||
        isStashMenuOpen ||
        isLiteralPendingAnswer ||
        hasPendingQuestion ||
        editorDisabled
      ) {
        return false;
      }
      const trimmed = nextPrompt.trim();
      if (trimmed.length === 0 || nextPrompt.trimStart().startsWith("/")) {
        return false;
      }
      const editor = composerEditorRef.current;
      if (editor?.isInCodeBlock?.()) return false;
      const range = editor?.readSelectionRange();
      if (range && range.start !== range.end) return false;
      if (detectComposerTrigger(nextPrompt, nextExpandedCursor) !== null) return false;
      return true;
    },
  );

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
    suppressedPromptRef.current = null;
    pendingAutoAfterCompositionRef.current = false;
    setSelectionCollapsed(true);
    setIsInCodeBlock(false);
    openSession(snapshot.value, snapshot.expandedCursor, "manual");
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

      const trimmedNext = nextPrompt.trim();
      if (trimmedNext.length === 0 || nextPrompt.trimStart().startsWith("/")) {
        suppressedPromptRef.current = null;
        pendingAutoAfterCompositionRef.current = false;
        clearAiGhost();
        if (liveRef.current.triggerMode !== "closed") {
          liveRef.current = {
            ...liveRef.current,
            active: false,
            triggerMode: "closed",
            candidates: EMPTY_CANDIDATES,
          };
          setTriggerMode("closed");
          setSelectionState({ inputKey: "", candidateId: null });
        }
        return;
      }

      if (!textChanged || fromHistory) {
        if (
          liveRef.current.aiGhost !== null &&
          (liveRef.current.aiGhost.prompt !== nextPrompt ||
            liveRef.current.aiGhost.cursor !== nextExpandedCursor)
        ) {
          clearAiGhost();
        }
        return;
      }

      if (suppressedPromptRef.current !== null && nextPrompt === suppressedPromptRef.current) {
        return;
      }
      suppressedPromptRef.current = null;

      if (composingRef.current) {
        pendingAutoAfterCompositionRef.current = true;
        clearAiGhost();
        return;
      }

      if (!canAutoOpenForSnapshot(nextPrompt, nextExpandedCursor)) {
        clearAiGhost();
        if (liveRef.current.triggerMode !== "closed") {
          liveRef.current = {
            ...liveRef.current,
            active: false,
            triggerMode: "closed",
            candidates: EMPTY_CANDIDATES,
          };
          setTriggerMode("closed");
          setSelectionState({ inputKey: "", candidateId: null });
        }
        return;
      }

      openSession(nextPrompt, nextExpandedCursor, "auto");
    },
  );

  const onFocusChange = useStableCallback((focused: boolean) => {
    focusedRef.current = focused;
    setIsEditorFocused(focused);
    if (focused) {
      syncEditorCursorState();
      refreshIndexesIfAvailable();
    } else {
      pendingAutoAfterCompositionRef.current = false;
      cancelPendingAiPrediction();
      liveRef.current = {
        ...liveRef.current,
        active: false,
        triggerMode: "closed",
        candidates: EMPTY_CANDIDATES,
        aiGhost: null,
      };
      setTriggerMode("closed");
      setSelectionState({ inputKey: "", candidateId: null });
      setAiGhost(null);
    }
  });

  const onCompositionChange = useStableCallback((composing: boolean) => {
    composingRef.current = composing;
    setIsEditorComposing(composing);
    if (composing) {
      preCompositionPromptRef.current = readComposerSnapshot().value;
      clearAiGhost();
      return;
    }
    const snapshot = readComposerSnapshot();
    const changedDuringComposition =
      pendingAutoAfterCompositionRef.current ||
      (preCompositionPromptRef.current !== null &&
        snapshot.value !== preCompositionPromptRef.current);
    pendingAutoAfterCompositionRef.current = false;
    preCompositionPromptRef.current = null;
    if (changedDuringComposition) {
      if (suppressedPromptRef.current !== null && snapshot.value === suppressedPromptRef.current) {
        return;
      }
      suppressedPromptRef.current = null;
      if (canAutoOpenForSnapshot(snapshot.value, snapshot.expandedCursor)) {
        openSession(snapshot.value, snapshot.expandedCursor, "auto");
      }
    }
  });

  const acceptCandidate = useStableCallback((candidate: PromptAutocompleteCandidate): boolean => {
    const snapshot = readComposerSnapshot();
    const live = liveRef.current;
    if (snapshot.value !== live.prompt || snapshot.expandedCursor !== live.cursor) {
      return false;
    }
    const safeStart = Math.max(0, Math.min(live.prompt.length, candidate.replaceStart));
    const safeEnd = Math.max(safeStart, Math.min(live.prompt.length, candidate.replaceEnd));
    const expectedPrompt =
      live.prompt.slice(0, safeStart) + candidate.text + live.prompt.slice(safeEnd);

    // Pre-mark expectedPrompt as suppressed before applyPromptReplacement so any synchronous
    // editor onChange emitted during replacement will not re-open autocomplete.
    suppressedPromptRef.current = expectedPrompt;
    pendingAutoAfterCompositionRef.current = false;
    cancelPendingAiPrediction();

    const applied = applyPromptReplacement(
      candidate.replaceStart,
      candidate.replaceEnd,
      candidate.text,
      { focusEditorAfterReplace: true },
    );
    if (applied) {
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
      suppressedPromptRef.current = actualPrompt;
      liveRef.current = {
        ...live,
        active: false,
        triggerMode: "closed",
        candidates: EMPTY_CANDIDATES,
        prompt: actualPrompt,
        cursor: actualCursor,
        aiGhost: null,
      };
      setTriggerMode("closed");
      setSelectionState({ inputKey: "", candidateId: null });
      setAiGhost(null);
    } else {
      suppressedPromptRef.current = null;
    }
    return applied;
  });

  const acceptInlinePrediction = useStableCallback((mode: "full" | "chunk"): boolean => {
    const snapshot = readComposerSnapshot();
    const ghost = liveRef.current.aiGhost;
    if (
      !ghost ||
      ghost.scopeKey !== scopeKey ||
      ghost.suffix.length === 0 ||
      snapshot.value !== ghost.prompt ||
      snapshot.expandedCursor !== ghost.cursor
    ) {
      return false;
    }

    const inserted = mode === "chunk" ? takeNextCompletionChunk(ghost.suffix) : ghost.suffix;
    if (inserted.length === 0) return false;
    const remainder = ghost.suffix.slice(inserted.length);

    const safeCursor = Math.max(0, Math.min(ghost.prompt.length, ghost.cursor));
    const expectedPrompt =
      ghost.prompt.slice(0, safeCursor) + inserted + ghost.prompt.slice(safeCursor);

    suppressedPromptRef.current = expectedPrompt;
    pendingAutoAfterCompositionRef.current = false;
    cancelPendingAiPrediction();

    const applied = applyPromptReplacement(safeCursor, safeCursor, inserted, {
      focusEditorAfterReplace: true,
    });
    if (applied) {
      const expectedCursor = expandCollapsedComposerCursor(
        expectedPrompt,
        collapseExpandedComposerCursor(
          expectedPrompt,
          safeCursor + inserted.length,
          isLiteralPendingAnswer,
        ),
        isLiteralPendingAnswer,
      );
      const actualPrompt = expectedPrompt;
      const actualCursor = expectedCursor;
      suppressedPromptRef.current = actualPrompt;

      const nextGhost: AiGhostState | null =
        remainder.length > 0
          ? {
              scopeKey,
              prompt: actualPrompt,
              cursor: actualCursor,
              suffix: remainder,
            }
          : null;
      if (nextGhost !== null) {
        const suffixAfter = actualPrompt.slice(actualCursor);
        const cacheScope = `${scopeKey}\u0000${suffixAfter.slice(0, 64)}`;
        storeClientPredictionCache(
          aiCacheRef.current,
          cacheScope,
          actualPrompt.slice(0, actualCursor),
          remainder,
          Date.now(),
        );
      }
      liveRef.current = {
        ...liveRef.current,
        active: false,
        triggerMode: "closed",
        candidates: EMPTY_CANDIDATES,
        prompt: actualPrompt,
        cursor: actualCursor,
        aiGhost: nextGhost,
      };
      setTriggerMode("closed");
      setSelectionState({ inputKey: "", candidateId: null });
      setAiGhost(nextGhost);
    } else {
      suppressedPromptRef.current = null;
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

  const hasValidLiveAiGhost = (): boolean => {
    const ghost = liveRef.current.aiGhost;
    if (!ghost || ghost.scopeKey !== scopeKey || ghost.suffix.length === 0) return false;
    const editor = composerEditorRef.current;
    if (editor?.isInCodeBlock?.()) return false;
    const range = editor?.readSelectionRange();
    if (range && range.start !== range.end) return false;
    const snapshot = readLatestSnapshot();
    return snapshot.value === ghost.prompt && snapshot.expandedCursor === ghost.cursor;
  };

  const keyActions: PromptAutocompleteKeyActions = {
    isActive: () => {
      const live = liveRef.current;
      if (!live.active) return false;
      const editor = composerEditorRef.current;
      if (editor?.isInCodeBlock?.()) return false;
      const range = editor?.readSelectionRange();
      if (range && range.start !== range.end) return false;
      const snapshot = readLatestSnapshot();
      return snapshot.value === live.prompt && snapshot.expandedCursor === live.cursor;
    },
    candidateCount: () => liveRef.current.candidates.length,
    hasInlinePrediction: hasValidLiveAiGhost,
    acceptInlinePrediction,
    triggerManual,
    acceptActive: () => {
      const live = liveRef.current;
      const candidate = live.candidates[live.activeIndex] ?? live.candidates[0] ?? null;
      if (candidate) {
        return acceptCandidate(candidate);
      }
      if (hasValidLiveAiGhost()) {
        return acceptInlinePrediction("full");
      }
      return false;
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
    dismiss,
  };

  return {
    enabled,
    aiEnabled,
    popupOpen,
    candidates,
    activeIndex,
    inlineAutocompleteSuffix,
    triggerManual,
    dismiss,
    acceptCandidate,
    highlightIndex,
    handlePromptChange,
    onFocusChange,
    onCompositionChange,
    syncEditorCursorState,
    keyActions,
  };
}
