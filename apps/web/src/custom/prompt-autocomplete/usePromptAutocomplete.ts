import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";

import type {
  ComposerPromptEditorHandle,
  InlineAutocompletePreview,
} from "../../components/ComposerPromptEditorTiptap";
import {
  collapseExpandedComposerCursor,
  detectComposerTrigger,
  expandCollapsedComposerCursor,
} from "../../composer-logic";
import { useStableCallback } from "../../hooks/useStableCallback";
import { predictPromptCompletion, reportPromptAutocompleteFeedback } from "../workbench/api";
import {
  AI_PREDICTION_DEFAULT_DEBOUNCE_MS,
  formatInlineAutocompleteDisplay,
  lookupClientPredictionCache,
  shouldAutoTriggerAiPrediction,
  shouldContinueAfterAccept,
  sliceBoundedPredictWirePayload,
  storeClientPredictionCache,
  takeNextCompletionChunk,
  type ClientPredictionCacheEntry,
} from "./aiPrediction";
import { usePromptAutocompleteStore } from "./promptAutocompleteStore";

export interface PromptAutocompleteKeyActions {
  readonly hasInlinePrediction: () => boolean;
  readonly acceptInlinePrediction: (mode: "full" | "chunk") => boolean;
  readonly triggerManual: () => boolean;
  readonly dismiss: () => void;
}

export interface UsePromptAutocompleteInput {
  readonly environmentId: string;
  readonly currentProjectId: string | null;
  readonly threadId?: string | null;
  readonly contextVersion?: string;
  readonly freshSessionArmed?: boolean;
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
  readonly resolveModelLabel?: (instanceId: string, model: string) => string | null;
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
  readonly completion: string;
  readonly replaceChars: number;
}

interface InflightPredictionState {
  readonly seq: number;
  readonly startedAt: number;
  readonly scopeKey: string;
  readonly prompt: string;
  readonly cursor: number;
  readonly wirePrefix: string;
  readonly wireSuffix: string;
  readonly controller: AbortController;
  readonly timeoutId: ReturnType<typeof setTimeout>;
}

const MISSING_KEY_BACKOFF_MS = 5 * 60_000;
const RATE_LIMIT_BACKOFF_MS = 30_000;
const TRANSIENT_FAILURE_BACKOFF_MS = 8_000;
const TRANSIENT_FAILURE_THRESHOLD = 2;
const AUTO_CLIENT_TIMEOUT_MS = 2_500;
const MANUAL_CLIENT_TIMEOUT_MS = 4_500;
const MAX_INFLIGHT_APPEND_DELTA = 24;
const INFLIGHT_REUSE_GRACE_MS = 900;

function formatDegradedErrorLabel(
  degraded: "missing_key" | "rate_limited" | "timeout" | "provider_failed",
): string {
  switch (degraded) {
    case "missing_key":
      return "未配置模型密钥";
    case "rate_limited":
      return "触发频率受限";
    case "timeout":
      return "补全请求超时";
    case "provider_failed":
      return "服务暂时不可用";
  }
}

export function usePromptAutocomplete(input: UsePromptAutocompleteInput) {
  const {
    environmentId,
    currentProjectId,
    threadId = null,
    contextVersion = "",
    freshSessionArmed = false,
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
    resolveModelLabel,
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
  const inflightRef = useRef<InflightPredictionState | null>(null);
  const aiRequestSeqRef = useRef(0);
  const aiBackoffUntilRef = useRef(0);
  const consecutiveFailuresRef = useRef(0);
  const aiCacheRef = useRef<Map<string, ClientPredictionCacheEntry>>(new Map());
  const liveGhostRef = useRef<AiGhostState | null>(null);
  const candidateGhostRef = useRef<AiGhostState | null>(null);
  const lastShownSignatureRef = useRef<string | null>(null);

  const expandedCursor = expandCollapsedComposerCursor(prompt, cursor, isLiteralPendingAnswer);
  const scopeKey = [
    environmentId,
    threadId ?? "",
    currentProjectId ?? "",
    contextVersion,
    freshSessionArmed ? "fresh" : "",
  ].join("\u0000");
  const readLatestSnapshot = useStableCallback(() => readComposerSnapshot());

  const liveEnvRef = useRef({
    enabled,
    isLocalWorkbenchEnv,
    environmentUnavailable,
    composerMenuOpen,
    isStashMenuOpen,
    isLiteralPendingAnswer,
    hasPendingQuestion,
    editorDisabled,
    scopeKey,
    freshSessionArmed,
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps latest eligibility flags readable inside async debounce and fetch callbacks
  useLayoutEffect(() => {
    liveEnvRef.current = {
      enabled,
      isLocalWorkbenchEnv,
      environmentUnavailable,
      composerMenuOpen,
      isStashMenuOpen,
      isLiteralPendingAnswer,
      hasPendingQuestion,
      editorDisabled,
      scopeKey,
      freshSessionArmed,
    };
  });

  const clearTimerOnly = useStableCallback(() => {
    if (aiTimerRef.current !== null) {
      clearTimeout(aiTimerRef.current);
      aiTimerRef.current = null;
    }
  });

  const abortInflight = useStableCallback(() => {
    const active = inflightRef.current;
    if (active !== null) {
      clearTimeout(active.timeoutId);
      active.controller.abort();
      inflightRef.current = null;
    }
  });

  const cancelPendingAiPrediction = useStableCallback(() => {
    clearTimerOnly();
    abortInflight();
    aiRequestSeqRef.current += 1;
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels debounce timer and aborts in-flight fetch when scope/enabled changes or on unmount
  useEffect(() => {
    if (!enabled || scopeKey.length === 0) {
      cancelPendingAiPrediction();
    }
    return () => {
      cancelPendingAiPrediction();
    };
  }, [cancelPendingAiPrediction, enabled, scopeKey]);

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

  const activeGhost =
    eligible &&
    aiGhost !== null &&
    aiGhost.scopeKey === scopeKey &&
    aiGhost.prompt === prompt &&
    aiGhost.cursor === expandedCursor &&
    aiGhost.completion.length > 0
      ? aiGhost
      : null;

  const inlineAutocompletePreview: InlineAutocompletePreview | null =
    activeGhost !== null
      ? {
          displayText: formatInlineAutocompleteDisplay(activeGhost.completion, resolveModelLabel),
          replaceChars: activeGhost.replaceChars,
        }
      : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors committed ghost state into a ref for synchronous keyboard and touch handlers
  useLayoutEffect(() => {
    liveGhostRef.current = activeGhost;
  });

  const publishGhost = useStableCallback(
    (nextGhost: AiGhostState | null, shownLatencyMs?: number) => {
      candidateGhostRef.current = nextGhost;
      liveGhostRef.current = nextGhost;
      setAiGhost(nextGhost);
      if (nextGhost !== null && nextGhost.completion.length > 0 && !composingRef.current) {
        const signature = `${nextGhost.scopeKey}\0${nextGhost.prompt}\0${nextGhost.completion}`;
        if (lastShownSignatureRef.current !== signature) {
          lastShownSignatureRef.current = signature;
          reportPromptAutocompleteFeedback({
            environmentId,
            event: "shown",
            ...(shownLatencyMs !== undefined
              ? { latencyMs: Math.max(0, Math.round(shownLatencyMs)) }
              : {}),
          });
        }
      } else if (nextGhost === null) {
        lastShownSignatureRef.current = null;
      }
    },
  );

  const clearAiGhost = useStableCallback(() => {
    cancelPendingAiPrediction();
    publishGhost(null);
  });

  const isCurrentlyEligibleToPredict = useStableCallback(
    (snapshotPrompt: string, snapshotCursor: number, manual: boolean): boolean => {
      const env = liveEnvRef.current;
      if (
        !usePromptAutocompleteStore.getState().enabled ||
        !env.enabled ||
        !env.isLocalWorkbenchEnv ||
        env.environmentUnavailable ||
        !focusedRef.current ||
        composingRef.current ||
        env.composerMenuOpen ||
        env.isStashMenuOpen ||
        env.isLiteralPendingAnswer ||
        env.hasPendingQuestion ||
        env.editorDisabled
      ) {
        return false;
      }
      const trimmed = snapshotPrompt.trim();
      if (trimmed.length === 0 || snapshotPrompt.trimStart().startsWith("/")) {
        return false;
      }
      const editor = composerEditorRef.current;
      if (editor?.isInCodeBlock?.()) return false;
      const range = editor?.readSelectionRange();
      if (range && range.start !== range.end) return false;
      if (detectComposerTrigger(snapshotPrompt, snapshotCursor) !== null) return false;
      if (!manual && !shouldAutoTriggerAiPrediction(snapshotPrompt, snapshotCursor)) return false;
      return true;
    },
  );

  const scheduleAiPrediction = useStableCallback(function schedulePrediction(
    nextPrompt: string,
    nextCursor: number,
    options: { readonly manual: boolean; readonly delayOverrideMs?: number },
  ) {
    clearTimerOnly();

    const store = usePromptAutocompleteStore.getState();
    if (!store.enabled || !isLocalWorkbenchEnv || environmentUnavailable) {
      abortInflight();
      aiRequestSeqRef.current += 1;
      publishGhost(null);
      return;
    }

    if (!options.manual && !shouldAutoTriggerAiPrediction(nextPrompt, nextCursor)) {
      abortInflight();
      aiRequestSeqRef.current += 1;
      publishGhost(null);
      return;
    }

    // Local ghost consumption: uses candidateGhostRef (which survives Chinese IME composition)
    // so committing matching Chinese characters consumes the ghost in 0ms without hitting the network.
    const prevGhost = candidateGhostRef.current;
    if (
      !options.manual &&
      prevGhost !== null &&
      prevGhost.replaceChars === 0 &&
      prevGhost.scopeKey === scopeKey &&
      nextCursor === nextPrompt.length &&
      nextPrompt.length > prevGhost.prompt.length &&
      nextPrompt.startsWith(prevGhost.prompt)
    ) {
      const typedDelta = nextPrompt.slice(prevGhost.prompt.length);
      if (prevGhost.completion.startsWith(typedDelta)) {
        const remainder = prevGhost.completion.slice(typedDelta.length);
        const nextGhost: AiGhostState | null =
          remainder.length > 0
            ? {
                scopeKey,
                prompt: nextPrompt,
                cursor: nextCursor,
                completion: remainder,
                replaceChars: 0,
              }
            : null;
        publishGhost(nextGhost, 0);
        if (nextGhost !== null) {
          return;
        }
      }
    }

    const wire = sliceBoundedPredictWirePayload(nextPrompt, nextCursor);
    const cacheScope = `${scopeKey}\u0000${wire.suffix}`;

    if (!options.manual) {
      const cached = lookupClientPredictionCache(
        aiCacheRef.current,
        cacheScope,
        wire.prefix,
        Date.now(),
      );
      if (cached !== null) {
        abortInflight();
        aiRequestSeqRef.current += 1;
        const nextGhost: AiGhostState | null =
          cached.completion.length > 0
            ? {
                scopeKey,
                prompt: nextPrompt,
                cursor: nextCursor,
                completion: cached.completion,
                replaceChars: cached.replaceChars,
              }
            : null;
        publishGhost(nextGhost, 0);
        return;
      }
    }

    publishGhost(null);

    // Keep an existing in-flight prediction alive when the user is simply appending more
    // characters at the end of the same prompt; give it a grace window to finish and align
    // instead of aborting it on every word pause (which caused high client-disconnect rates).
    const existingInflight = inflightRef.current;
    const canReuseInflight =
      !options.manual &&
      existingInflight !== null &&
      existingInflight.scopeKey === scopeKey &&
      existingInflight.wireSuffix === wire.suffix &&
      nextCursor === nextPrompt.length &&
      existingInflight.cursor === existingInflight.prompt.length &&
      nextPrompt.length > existingInflight.prompt.length &&
      nextPrompt.length - existingInflight.prompt.length <= MAX_INFLIGHT_APPEND_DELTA &&
      nextPrompt.startsWith(existingInflight.prompt);

    if (!canReuseInflight) {
      abortInflight();
    }

    if (options.manual) {
      aiBackoffUntilRef.current = 0;
      consecutiveFailuresRef.current = 0;
    } else if (Date.now() < aiBackoffUntilRef.current) {
      return;
    }

    const triggerStartedAt = Date.now();
    const seq = aiRequestSeqRef.current + 1;
    aiRequestSeqRef.current = seq;
    const baseDelayMs = options.manual ? 0 : Math.max(0, options.delayOverrideMs ?? aiDebounceMs);
    const delayMs =
      canReuseInflight && existingInflight !== null
        ? Math.max(
            baseDelayMs,
            INFLIGHT_REUSE_GRACE_MS - (triggerStartedAt - existingInflight.startedAt),
          )
        : baseDelayMs;
    const requestScopeKey = scopeKey;

    const runFetch = () => {
      aiTimerRef.current = null;
      if (seq !== aiRequestSeqRef.current) return;
      const snapshot = readLatestSnapshot();
      if (snapshot.value !== nextPrompt || snapshot.expandedCursor !== nextCursor) return;
      if (liveEnvRef.current.scopeKey !== requestScopeKey) return;
      if (!isCurrentlyEligibleToPredict(snapshot.value, snapshot.expandedCursor, options.manual)) {
        return;
      }

      // Supersede any older kept-alive in-flight request once our own grace/debounce fires.
      abortInflight();

      const controller = new AbortController();
      const timeoutMs = options.manual ? MANUAL_CLIENT_TIMEOUT_MS : AUTO_CLIENT_TIMEOUT_MS;
      let timedOut = false;
      const timeoutId = setTimeout(() => {
        timedOut = true;
        controller.abort();
        reportPromptAutocompleteFeedback({ environmentId, event: "client_timeout" });
        usePromptAutocompleteStore.getState().recordPredictionOutcome({
          status: "timeout",
          ...(options.manual ? { manualError: "补全请求超时" } : {}),
        });
      }, timeoutMs);

      const fetchStartedAt = Date.now();
      const inflight: InflightPredictionState = {
        seq,
        startedAt: fetchStartedAt,
        scopeKey: requestScopeKey,
        prompt: nextPrompt,
        cursor: nextCursor,
        wirePrefix: wire.prefix,
        wireSuffix: wire.suffix,
        controller,
        timeoutId,
      };
      inflightRef.current = inflight;

      void predictPromptCompletion(
        {
          environmentId,
          prefix: wire.prefix,
          ...(wire.suffix.length > 0 ? { suffix: wire.suffix } : {}),
          threadId,
          projectId: currentProjectId,
          ...(liveEnvRef.current.freshSessionArmed ? { freshSession: true } : {}),
          ...(options.manual ? { manual: true } : {}),
        },
        controller.signal,
      )
        .then((result) => {
          clearTimeout(timeoutId);
          if (inflightRef.current === inflight) {
            inflightRef.current = null;
          }
          if (controller.signal.aborted) return;

          const latencyMs = Math.max(0, Date.now() - fetchStartedAt);
          const e2eLatencyMs = Math.max(0, Date.now() - triggerStartedAt);

          if (result.degraded === "missing_key") {
            aiBackoffUntilRef.current = Date.now() + MISSING_KEY_BACKOFF_MS;
            usePromptAutocompleteStore.getState().recordPredictionOutcome({
              model: result.model,
              status: "missing_key",
              manualError: formatDegradedErrorLabel("missing_key"),
            });
            return;
          }
          if (result.degraded === "rate_limited") {
            aiBackoffUntilRef.current = Date.now() + RATE_LIMIT_BACKOFF_MS;
            usePromptAutocompleteStore.getState().recordPredictionOutcome({
              model: result.model,
              status: "rate_limited",
              ...(options.manual ? { manualError: formatDegradedErrorLabel("rate_limited") } : {}),
            });
            return;
          }
          if (result.degraded === "timeout" || result.degraded === "provider_failed") {
            consecutiveFailuresRef.current += 1;
            if (consecutiveFailuresRef.current >= TRANSIENT_FAILURE_THRESHOLD) {
              aiBackoffUntilRef.current = Date.now() + TRANSIENT_FAILURE_BACKOFF_MS;
            }
            usePromptAutocompleteStore.getState().recordPredictionOutcome({
              model: result.model,
              status: result.degraded,
              ...(options.manual ? { manualError: formatDegradedErrorLabel(result.degraded) } : {}),
            });
            return;
          }

          consecutiveFailuresRef.current = 0;
          usePromptAutocompleteStore.getState().recordPredictionOutcome({
            model: result.model,
            latencyMs,
            status: result.completion.length > 0 ? "ok" : "empty",
            manualError: null,
          });

          const replaceChars =
            typeof result.replaceChars === "number" &&
            Number.isInteger(result.replaceChars) &&
            result.replaceChars > 0
              ? result.replaceChars
              : 0;

          storeClientPredictionCache(
            aiCacheRef.current,
            cacheScope,
            wire.prefix,
            result.completion,
            replaceChars,
            Date.now(),
          );

          if (liveEnvRef.current.scopeKey !== requestScopeKey) return;
          const latest = readLatestSnapshot();
          if (!isCurrentlyEligibleToPredict(latest.value, latest.expandedCursor, options.manual)) {
            return;
          }

          // Exact match against the prompt that originated this request.
          if (latest.value === nextPrompt && latest.expandedCursor === nextCursor) {
            if (result.completion.length === 0 || replaceChars > nextCursor) return;
            clearTimerOnly();
            publishGhost(
              {
                scopeKey: requestScopeKey,
                prompt: latest.value,
                cursor: latest.expandedCursor,
                completion: result.completion,
                replaceChars,
              },
              e2eLatencyMs,
            );
            return;
          }

          // Append-alignment reuse: user kept typing at the end while this request was in flight.
          if (
            result.completion.length > 0 &&
            replaceChars === 0 &&
            nextCursor === nextPrompt.length &&
            latest.expandedCursor === latest.value.length &&
            latest.value.length > nextPrompt.length &&
            latest.value.startsWith(nextPrompt)
          ) {
            const typedDelta = latest.value.slice(nextPrompt.length);
            if (
              result.completion.startsWith(typedDelta) &&
              result.completion.length > typedDelta.length
            ) {
              clearTimerOnly();
              const remainder = result.completion.slice(typedDelta.length);
              publishGhost(
                {
                  scopeKey: requestScopeKey,
                  prompt: latest.value,
                  cursor: latest.expandedCursor,
                  completion: remainder,
                  replaceChars: 0,
                },
                e2eLatencyMs,
              );
              return;
            }
          }

          // Kept-alive request finished without matching what the user appended: trigger immediately
          // for the latest prompt instead of waiting out the remaining grace window.
          if (
            !options.manual &&
            inflightRef.current === null &&
            latest.value !== nextPrompt &&
            latest.expandedCursor === latest.value.length &&
            isCurrentlyEligibleToPredict(latest.value, latest.expandedCursor, false)
          ) {
            schedulePrediction(latest.value, latest.expandedCursor, {
              manual: false,
              delayOverrideMs: 0,
            });
          }
        })
        .catch(() => {
          clearTimeout(timeoutId);
          if (inflightRef.current === inflight) {
            inflightRef.current = null;
          }
          if (!timedOut && options.manual && !controller.signal.aborted) {
            usePromptAutocompleteStore.getState().recordPredictionOutcome({
              status: "provider_failed",
              manualError: formatDegradedErrorLabel("provider_failed"),
            });
          }
        });
    };

    if (delayMs === 0) {
      runFetch();
    } else {
      aiTimerRef.current = setTimeout(runFetch, delayMs);
    }
  });

  const syncEditorCursorState = useStableCallback(() => {
    const editor = composerEditorRef.current;
    if (!editor) return;
    const range = editor.readSelectionRange();
    setSelectionCollapsed(range.start === range.end);
    setIsInCodeBlock(editor.isInCodeBlock?.() ?? false);
  });

  const dismiss = useStableCallback(() => {
    if (liveGhostRef.current !== null) {
      reportPromptAutocompleteFeedback({ environmentId, event: "dismissed" });
    }
    const snapshot = readLatestSnapshot();
    suppressedPromptRef.current = snapshot.value;
    pendingAutoAfterCompositionRef.current = false;
    clearAiGhost();
  });

  const canAutoPredictForSnapshot = useStableCallback(
    (nextPrompt: string, nextExpandedCursor: number): boolean =>
      isCurrentlyEligibleToPredict(nextPrompt, nextExpandedCursor, false),
  );

  const triggerManual = useStableCallback((): boolean => {
    if (
      !usePromptAutocompleteStore.getState().enabled ||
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
        // Keep candidate ghost and in-flight request alive across IME composition;
        // ProseMirror hides the decoration visually while composing.
        pendingAutoAfterCompositionRef.current = true;
        clearTimerOnly();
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
      // Only pause pending debounce timers during IME composition; preserve candidateGhostRef
      // and any matching in-flight request so committed Chinese words consume ghost text in 0ms.
      preCompositionPromptRef.current = readLatestSnapshot().value;
      clearTimerOnly();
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
      } else {
        clearAiGhost();
      }
      return;
    }
    // Composition cancelled without changing text: surface any prediction cached while composing.
    if (
      candidateGhostRef.current === null &&
      canAutoPredictForSnapshot(snapshot.value, snapshot.expandedCursor)
    ) {
      const wire = sliceBoundedPredictWirePayload(snapshot.value, snapshot.expandedCursor);
      const cacheScope = `${scopeKey}\u0000${wire.suffix}`;
      const cached = lookupClientPredictionCache(
        aiCacheRef.current,
        cacheScope,
        wire.prefix,
        Date.now(),
      );
      if (cached && cached.completion.length > 0) {
        publishGhost(
          {
            scopeKey,
            prompt: snapshot.value,
            cursor: snapshot.expandedCursor,
            completion: cached.completion,
            replaceChars: cached.replaceChars,
          },
          0,
        );
      }
    }
  });

  const acceptInlinePrediction = useStableCallback((mode: "full" | "chunk"): boolean => {
    const snapshot = readLatestSnapshot();
    const ghost = liveGhostRef.current;
    if (
      !ghost ||
      ghost.scopeKey !== scopeKey ||
      ghost.completion.length === 0 ||
      snapshot.value !== ghost.prompt ||
      snapshot.expandedCursor !== ghost.cursor
    ) {
      return false;
    }

    const inserted =
      mode === "chunk" ? takeNextCompletionChunk(ghost.completion) : ghost.completion;
    if (inserted.length === 0) return false;
    const remainder = ghost.completion.slice(inserted.length);

    const safeCursor = Math.max(0, Math.min(ghost.prompt.length, ghost.cursor));
    const replaceStart = Math.max(0, safeCursor - ghost.replaceChars);
    const expectedPrompt =
      ghost.prompt.slice(0, replaceStart) + inserted + ghost.prompt.slice(safeCursor);

    suppressedPromptRef.current = expectedPrompt;
    pendingAutoAfterCompositionRef.current = false;
    cancelPendingAiPrediction();

    const applied = applyPromptReplacement(replaceStart, safeCursor, inserted, {
      focusEditorAfterReplace: true,
    });
    if (applied) {
      const expectedCursor = expandCollapsedComposerCursor(
        expectedPrompt,
        collapseExpandedComposerCursor(
          expectedPrompt,
          replaceStart + inserted.length,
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
              completion: remainder,
              replaceChars: 0,
            }
          : null;
      if (nextGhost !== null) {
        const wireAfter = sliceBoundedPredictWirePayload(expectedPrompt, expectedCursor);
        const cacheScope = `${scopeKey}\u0000${wireAfter.suffix}`;
        storeClientPredictionCache(
          aiCacheRef.current,
          cacheScope,
          wireAfter.prefix,
          remainder,
          0,
          Date.now(),
        );
      }
      reportPromptAutocompleteFeedback({
        environmentId,
        event: mode === "chunk" ? "accepted_chunk" : "accepted_full",
      });
      publishGhost(nextGhost);
      // Chain next completion automatically after full accept when the accepted text is not a finished sentence.
      if (
        mode === "full" &&
        nextGhost === null &&
        shouldContinueAfterAccept(expectedPrompt, inserted) &&
        canAutoPredictForSnapshot(expectedPrompt, expectedCursor)
      ) {
        scheduleAiPrediction(expectedPrompt, expectedCursor, {
          manual: false,
          delayOverrideMs: Math.max(220, aiDebounceMs),
        });
      }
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
    if (!ghost || ghost.scopeKey !== scopeKey || ghost.completion.length === 0) return false;
    const editor = composerEditorRef.current;
    if (editor?.isInCodeBlock?.()) return false;
    const range = editor?.readSelectionRange();
    if (range && range.start !== range.end) return false;
    const snapshot = readLatestSnapshot();
    return snapshot.value === ghost.prompt && snapshot.expandedCursor === ghost.cursor;
  };

  const keyActions: PromptAutocompleteKeyActions = {
    hasInlinePrediction: hasValidLiveAiGhost,
    acceptInlinePrediction,
    triggerManual,
    dismiss,
  };

  return {
    enabled,
    inlineAutocompletePreview,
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
