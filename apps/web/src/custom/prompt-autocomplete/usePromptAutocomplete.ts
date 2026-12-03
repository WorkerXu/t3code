import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";

import type { ComposerPromptEditorHandle } from "../../components/ComposerPromptEditorTiptap";
import { expandCollapsedComposerCursor } from "../../composer-logic";
import { useStableCallback } from "../../hooks/useStableCallback";
import { matchPromptAutocomplete, type PromptAutocompleteCandidate } from "./matcher";
import { usePromptAutocompleteStore } from "./promptAutocompleteStore";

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
  readonly queryKey: string;
  readonly prompt: string;
  readonly cursor: number;
}

export function usePromptAutocomplete(input: UsePromptAutocompleteInput) {
  const {
    environmentId,
    currentProjectId,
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
  const entries = usePromptAutocompleteStore((state) => state.entries);
  const lastFetchedAt = usePromptAutocompleteStore((state) => state.lastFetchedAt);

  const [isEditorFocused, setIsEditorFocused] = useState(false);
  const [isEditorComposing, setIsEditorComposing] = useState(false);
  const [isInCodeBlock, setIsInCodeBlock] = useState(false);
  const [selectionCollapsed, setSelectionCollapsed] = useState(true);
  const [dismissed, setDismissed] = useState<{
    readonly prompt: string;
    readonly cursor: number;
  } | null>(null);
  const [selectionState, setSelectionState] = useState<{
    readonly queryKey: string;
    readonly index: number;
  }>({ queryKey: "", index: 0 });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads the read-only local historical prompt index for this environment when autocomplete is enabled
  useEffect(() => {
    if (!enabled || !isLocalWorkbenchEnv || environmentUnavailable) return;
    void usePromptAutocompleteStore.getState().ensureLoaded(environmentId);
  }, [enabled, environmentId, environmentUnavailable, isLocalWorkbenchEnv]);

  const expandedCursor = expandCollapsedComposerCursor(prompt, cursor, isLiteralPendingAnswer);
  const isDismissed =
    dismissed !== null && dismissed.prompt === prompt && dismissed.cursor === expandedCursor;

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
    entries.length > 0;

  const candidates = eligible
    ? matchPromptAutocomplete({
        prompt,
        cursor: expandedCursor,
        entries,
        currentProjectId,
        maxResults: 5,
        ...(lastFetchedAt !== null ? { nowMs: lastFetchedAt } : {}),
      })
    : [];

  const queryKey = `${prompt}\u0000${expandedCursor}\u0000${candidates.map((c) => c.id).join("|")}`;
  const activeIndex =
    selectionState.queryKey === queryKey
      ? Math.max(0, Math.min(selectionState.index, Math.max(0, candidates.length - 1)))
      : 0;

  const activeCandidate = candidates[activeIndex] ?? candidates[0] ?? null;
  const isActive = eligible && candidates.length > 0 && activeCandidate !== null;
  const inlineAutocompleteSuffix =
    isActive && activeCandidate.ghostSuffix ? activeCandidate.ghostSuffix : null;

  const liveRef = useRef<LiveAutocompleteState>({
    active: false,
    candidates: [],
    activeIndex: 0,
    queryKey: "",
    prompt: "",
    cursor: 0,
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors committed autocomplete candidates into a ref for synchronous keyboard handlers
  useLayoutEffect(() => {
    liveRef.current = {
      active: isActive,
      candidates,
      activeIndex,
      queryKey,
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
        void usePromptAutocompleteStore.getState().ensureLoaded(environmentId);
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
      setDismissed(null);
      setSelectionState({ queryKey: "", index: 0 });
    }
    return applied;
  });

  const highlightIndex = useStableCallback((index: number) => {
    const live = liveRef.current;
    if (index < 0 || index >= live.candidates.length) return;
    liveRef.current = { ...live, activeIndex: index };
    setSelectionState({ queryKey: live.queryKey, index });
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
      return Boolean(candidate?.ghostSuffix);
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
      liveRef.current = { ...live, activeIndex: nextIndex };
      setSelectionState({ queryKey: live.queryKey, index: nextIndex });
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
    inlineAutocompleteSuffix,
    acceptCandidate,
    highlightIndex,
    onFocusChange,
    onCompositionChange,
    syncEditorCursorState,
    keyActions,
  };
}
