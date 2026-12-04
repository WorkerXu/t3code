import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";

import type { ComposerPromptEditorHandle } from "../../components/ComposerPromptEditorTiptap";
import {
  collapseExpandedComposerCursor,
  detectComposerTrigger,
  expandCollapsedComposerCursor,
} from "../../composer-logic";
import { useStableCallback } from "../../hooks/useStableCallback";
import type { ProjectCustomPageSummaryData } from "../hindsight-project/api";
import {
  selectItemFromCustomPage,
  useDraftSelectedMemories,
  useMemoryAssistStore,
} from "../memory-assist/memoryAssistStore";
import {
  matchCustomPageCandidates,
  matchPromptAutocomplete,
  type PromptAutocompleteCandidate,
} from "./matcher";
import type {
  PromptAutocompleteTab,
  PromptAutocompleteTabSummary,
} from "./PromptAutocompletePopup";
import { makePagesScopeKey, usePromptAutocompleteStore } from "./promptAutocompleteStore";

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
  readonly draftKey: string;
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
const EMPTY_PAGES: readonly ProjectCustomPageSummaryData[] = [];
const EMPTY_CANDIDATES: readonly PromptAutocompleteCandidate[] = [];

const TAB_LABELS: Readonly<Record<PromptAutocompleteTab, string>> = {
  history: "历史",
  page: "知识页",
};

interface InlineAutocompletePreview {
  readonly text: string;
  readonly isPurePrefixSuffix: boolean;
}

function resolveInlineAutocompletePreview(
  prompt: string,
  candidate: PromptAutocompleteCandidate,
): InlineAutocompletePreview | null {
  if (candidate.tier === "page") return null;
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
    draftKey,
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
  const pagesEnabled = usePromptAutocompleteStore((state) => state.pagesEnabled);
  const entries = usePromptAutocompleteStore((state) => state.entries);
  const lastFetchedAt = usePromptAutocompleteStore((state) => state.lastFetchedAt);
  const pagesVersion = usePromptAutocompleteStore((state) => state.pagesVersion);
  const pagesScopeKey = makePagesScopeKey(environmentId, currentProjectCwd);
  const pagesBucket = usePromptAutocompleteStore(
    (state) => state.pagesByScope[pagesScopeKey] ?? null,
  );
  const selectedMemories = useDraftSelectedMemories(draftKey);
  const customPages = pagesBucket?.pages ?? EMPTY_PAGES;
  const customPagesBankId = pagesBucket?.bankId ?? null;

  const [isEditorFocused, setIsEditorFocused] = useState(false);
  const [isEditorComposing, setIsEditorComposing] = useState(false);
  const [isInCodeBlock, setIsInCodeBlock] = useState(false);
  const [selectionCollapsed, setSelectionCollapsed] = useState(true);
  const [sessionOpen, setSessionOpen] = useState(false);
  const [requestedTab, setRequestedTab] = useState<PromptAutocompleteTab>("history");
  const [selectionState, setSelectionState] = useState<{
    readonly inputKey: string;
    readonly candidateId: string | null;
  }>({ inputKey: "", candidateId: null });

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

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads custom knowledge pages for the active project and refreshes when project pages change
  useEffect(() => {
    if (!enabled || !pagesEnabled || !isLocalWorkbenchEnv || environmentUnavailable) return;
    if (pagesVersion < 0) return;
    void usePromptAutocompleteStore.getState().ensurePagesLoaded(environmentId, currentProjectCwd);
  }, [
    currentProjectCwd,
    enabled,
    environmentId,
    environmentUnavailable,
    isLocalWorkbenchEnv,
    pagesEnabled,
    pagesVersion,
  ]);

  const trimmedPrompt = prompt.trim();
  const allowEmptyPrompt = pagesEnabled;
  const shouldAutoCloseSession =
    sessionOpen &&
    (!enabled ||
      composerMenuOpen ||
      isStashMenuOpen ||
      isLiteralPendingAnswer ||
      hasPendingQuestion ||
      editorDisabled ||
      (trimmedPrompt.length === 0 && !allowEmptyPrompt) ||
      prompt.trimStart().startsWith("/"));
  if (shouldAutoCloseSession) {
    setSessionOpen(false);
  }

  const visibleTabs: PromptAutocompleteTab[] = ["history"];
  if (pagesEnabled) {
    visibleTabs.push("page");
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
    (trimmedPrompt.length > 0 || allowEmptyPrompt) &&
    !prompt.trimStart().startsWith("/");

  const historyCandidates =
    eligible && trimmedPrompt.length > 0 && entries.length > 0
      ? matchPromptAutocomplete({
          prompt,
          cursor: expandedCursor,
          entries,
          currentProjectId,
          maxResults: MAX_AUTOCOMPLETE_RESULTS,
          ...(lastFetchedAt !== null ? { nowMs: lastFetchedAt } : {}),
        })
      : EMPTY_CANDIDATES;

  const attachedKeys = new Set(selectedMemories.map((item) => item.key));
  const pageCandidates =
    eligible && pagesEnabled && customPages.length > 0
      ? matchCustomPageCandidates({
          prompt,
          cursor: expandedCursor,
          bankId: customPagesBankId,
          pages: customPages,
          attachedKeys,
        })
      : EMPTY_CANDIDATES;

  const candidates = !eligible
    ? EMPTY_CANDIDATES
    : activeTab === "history"
      ? historyCandidates
      : pageCandidates;

  const tabs: PromptAutocompleteTabSummary[] = visibleTabs.map((tabId) => ({
    id: tabId,
    label: TAB_LABELS[tabId],
    count: tabId === "history" ? historyCandidates.length : pageCandidates.length,
  }));

  const inputKey = `${activeTab}\u0000${prompt}\u0000${String(expandedCursor)}`;
  const pinnedIndex =
    selectionState.inputKey === inputKey && selectionState.candidateId !== null
      ? candidates.findIndex((candidate) => candidate.id === selectionState.candidateId)
      : -1;
  const activeIndex = pinnedIndex >= 0 ? pinnedIndex : 0;

  const activeCandidate = candidates[activeIndex] ?? candidates[0] ?? null;
  const popupOpen = eligible;
  const inlineAutocompletePreview =
    popupOpen && activeTab === "history" && activeCandidate
      ? resolveInlineAutocompletePreview(prompt, activeCandidate)
      : null;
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
    if (store.pagesEnabled) {
      void store.ensurePagesLoaded(environmentId, currentProjectCwd);
    }
  });

  const openSession = useStableCallback(
    (nextPrompt: string, nextCursor: number, preferredTab?: PromptAutocompleteTab) => {
      const store = usePromptAutocompleteStore.getState();
      const nextVisibleTabs: PromptAutocompleteTab[] = ["history"];
      if (store.pagesEnabled) nextVisibleTabs.push("page");
      const initialTab: PromptAutocompleteTab =
        preferredTab && nextVisibleTabs.includes(preferredTab)
          ? preferredTab
          : nextPrompt.trim().length === 0 && store.pagesEnabled
            ? "page"
            : "history";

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
      setIsEditorFocused(true);
      focusedRef.current = true;
      setSessionOpen(true);
      if (store.enabled && isLocalWorkbenchEnv && !environmentUnavailable) {
        void store.ensureLoaded(environmentId);
        if (store.pagesEnabled) {
          void store.ensurePagesLoaded(environmentId, currentProjectCwd);
        }
      }
    },
  );

  const dismiss = useStableCallback(() => {
    const live = liveRef.current;
    liveRef.current = {
      ...live,
      active: false,
      candidates: EMPTY_CANDIDATES,
    };
    setSessionOpen(false);
    setSelectionState({ inputKey: "", candidateId: null });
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
    if (trimmed.startsWith("/")) {
      return false;
    }
    if (trimmed.length === 0 && !usePromptAutocompleteStore.getState().pagesEnabled) {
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
      if (
        nextPrompt.trimStart().startsWith("/") ||
        (trimmedNext.length === 0 && !usePromptAutocompleteStore.getState().pagesEnabled)
      ) {
        if (liveRef.current.active) {
          dismiss();
        }
        return;
      }

      if (liveRef.current.active) {
        if (trimmedNext.length === 0 && liveRef.current.activeTab === "history") {
          dismiss();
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
  });

  const acceptCandidate = useStableCallback((candidate: PromptAutocompleteCandidate): boolean => {
    if (candidate.tier === "page" && candidate.pageRef) {
      useMemoryAssistStore
        .getState()
        .toggleItem(
          draftKey,
          selectItemFromCustomPage(candidate.pageRef.bankId, candidate.pageRef.page),
        );
      return true;
    }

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
    pagesEnabled,
    popupOpen,
    tabs,
    activeTab,
    candidates,
    activeIndex,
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
