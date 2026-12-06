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

interface AiGhostState {
  readonly scopeKey: string;
  readonly prompt: string;
  readonly cursor: number;
  readonly suffix: string;
}

const MISSING_KEY_BACKOFF_MS = 5 * 60_000;
const RATE_LIMIT_BACKOFF_MS = 30_000;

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

  const [isEditorFocused, setIsEditorFocused] = useState(false);
  const [isEditorComposing, setIsEditorComposing] = useState(false);
  const [isInCodeBlock, setIsInCodeBlock] = useState(false);
  const [selectionCollapsed, setSelectionCollapsed] = useState(true);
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
  const liveGhostRef = useRef<AiGhostState | null>(null);

  const expandedCursor = expandCollapsedComposerCursor(prompt, cursor, isLiteralPendingAnswer);
  const scopeKey = `${environmentId}\u0000${threadId ?? ""}\u0000${currentProjectId ?? ""}\u0000${workspaceRoot ?? ""}`;
  const readLatestSnapshot = useStableCallback(() => readComposerSnapshot());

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
  const eligible =
    enabled &&
    isLocalWorkbenchEnv &&
    !environmentUnavailable &&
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

  const inlineAutocompleteSuffix =
    eligible &&
    aiGhost !== null &&
    aiGhost.scopeKey === scopeKey &&
    aiGhost.prompt === prompt &&
    aiGhost.cursor === expandedCursor &&
    aiGhost.suffix.length > 0
      ? aiGhost.suffix
      : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors committed ghost state into a ref for synchronous keyboard and touch handlers
  useLayoutEffect(() => {
    liveGhostRef.current =
      inlineAutocompleteSuffix !== null
        ? { scopeKey, prompt, cursor: expandedCursor, suffix: inlineAutocompleteSuffix }
        : null;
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
    liveGhostRef.current = null;
    setAiGhost(null);
  });

  const scheduleAiPrediction = useStableCallback(
    (nextPrompt: string, nextCursor: number, options: { readonly manual: boolean }) => {
      cancelPendingAiPrediction();

      const store = usePromptAutocompleteStore.getState();
      if (!store.enabled || !isLocalWorkbenchEnv || environmentUnavailable) {
        liveGhostRef.current = null;
        setAiGhost(null);
        return;
      }

      if (!options.manual && !shouldAutoTriggerAiPrediction(nextPrompt, nextCursor)) {
        liveGhostRef.current = null;
        setAiGhost(null);
        return;
      }

      // 0ms client-side prefix consumption if user typed matching characters of current ghost text.
      const prevGhost = liveGhostRef.current;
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
          liveGhostRef.current = nextGhost;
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
          liveGhostRef.current = nextGhost;
          setAiGhost(nextGhost);
          return;
        }
      }

      liveGhostRef.current = null;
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

            if (result.completion.length > 0) {
              const nextGhost: AiGhostState = {
                scopeKey,
                prompt: nextPrompt,
                cursor: nextCursor,
                suffix: result.completion,
              };
              liveGhostRef.current = nextGhost;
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

  const dismiss = useStableCallback(() => {
    const snapshot = readLatestSnapshot();
    suppressedPromptRef.current = snapshot.value;
    pendingAutoAfterCompositionRef.current = false;
    clearAiGhost();
  });

  const canAutoPredictForSnapshot = useStableCallback(
    (nextPrompt: string, nextExpandedCursor: number): boolean => {
      if (
        !enabled ||
        !isLocalWorkbenchEnv ||
        environmentUnavailable ||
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
      !isLocalWorkbenchEnv ||
      environmentUnavailable ||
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
    const snapshot = readLatestSnapshot();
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
    focusedRef.current = true;
    setIsEditorFocused(true);
    setSelectionCollapsed(true);
    setIsInCodeBlock(false);
    scheduleAiPrediction(snapshot.value, snapshot.expandedCursor, { manual: true });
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
        return;
      }

      if (!textChanged || fromHistory) {
        if (
          liveGhostRef.current !== null &&
          (liveGhostRef.current.prompt !== nextPrompt ||
            liveGhostRef.current.cursor !== nextExpandedCursor)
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

      if (!canAutoPredictForSnapshot(nextPrompt, nextExpandedCursor)) {
        clearAiGhost();
        return;
      }

      scheduleAiPrediction(nextPrompt, nextExpandedCursor, { manual: false });
    },
  );

  const onFocusChange = useStableCallback((focused: boolean) => {
    focusedRef.current = focused;
    setIsEditorFocused(focused);
    if (focused) {
      syncEditorCursorState();
    } else {
      pendingAutoAfterCompositionRef.current = false;
      clearAiGhost();
    }
  });

  const onCompositionChange = useStableCallback((composing: boolean) => {
    composingRef.current = composing;
    setIsEditorComposing(composing);
    if (composing) {
      preCompositionPromptRef.current = readLatestSnapshot().value;
      clearAiGhost();
      return;
    }
    const snapshot = readLatestSnapshot();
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
      if (canAutoPredictForSnapshot(snapshot.value, snapshot.expandedCursor)) {
        scheduleAiPrediction(snapshot.value, snapshot.expandedCursor, { manual: false });
      }
    }
  });

  const acceptInlinePrediction = useStableCallback((mode: "full" | "chunk"): boolean => {
    const snapshot = readLatestSnapshot();
    const ghost = liveGhostRef.current;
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
      suppressedPromptRef.current = expectedPrompt;

      const nextGhost: AiGhostState | null =
        remainder.length > 0
          ? {
              scopeKey,
              prompt: expectedPrompt,
              cursor: expectedCursor,
              suffix: remainder,
            }
          : null;
      if (nextGhost !== null) {
        const suffixAfter = expectedPrompt.slice(expectedCursor);
        const cacheScope = `${scopeKey}\u0000${suffixAfter.slice(0, 64)}`;
        storeClientPredictionCache(
          aiCacheRef.current,
          cacheScope,
          expectedPrompt.slice(0, expectedCursor),
          remainder,
          Date.now(),
        );
      }
      liveGhostRef.current = nextGhost;
      setAiGhost(nextGhost);
    } else {
      suppressedPromptRef.current = null;
    }
    return applied;
  });

  const acceptInlinePredictionFull = useStableCallback(() => {
    acceptInlinePrediction("full");
  });

  const hasValidLiveAiGhost = (): boolean => {
    const ghost = liveGhostRef.current;
    if (!ghost || ghost.scopeKey !== scopeKey || ghost.suffix.length === 0) return false;
    const editor = composerEditorRef.current;
    if (editor?.isInCodeBlock?.()) return false;
    const range = editor?.readSelectionRange();
    if (range && range.start !== range.end) return false;
    const snapshot = readLatestSnapshot();
    return snapshot.value === ghost.prompt && snapshot.expandedCursor === ghost.cursor;
  };

  const keyActions: PromptAutocompleteKeyActions = {
    isActive: () => false,
    candidateCount: () => 0,
    hasInlinePrediction: hasValidLiveAiGhost,
    acceptInlinePrediction,
    triggerManual,
    acceptActive: () => acceptInlinePrediction("full"),
    cycle: () => {},
    dismiss,
  };

  return {
    enabled,
    inlineAutocompleteSuffix,
    acceptInlinePredictionFull,
    triggerManual,
    dismiss,
    handlePromptChange,
    onFocusChange,
    onCompositionChange,
    syncEditorCursorState,
    keyActions,
  };
}
