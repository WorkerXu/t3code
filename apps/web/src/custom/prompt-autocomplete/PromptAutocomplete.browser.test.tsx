import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import type { Editor } from "@tiptap/core";
import { type CSSProperties, useEffect, useRef, useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import {
  ComposerPromptEditorTiptap,
  type ComposerPromptEditorHandle,
} from "../../components/ComposerPromptEditorTiptap";
import { composerCommandKeyHandler } from "../../components/chat/composerCommandKey";
import { SharedTooltipProvider } from "../../components/ui/shared-tooltip";
import {
  collapseExpandedComposerCursor,
  detectComposerTrigger,
  expandCollapsedComposerCursor,
  replaceTextRange,
} from "../../composer-logic";
import { DraftId } from "../../composerDraftStore";
import { serializeEditorDoc } from "../../composer-rich-text-doc";
import { PromptAutocompleteSettingsRow } from "./PromptAutocompleteSettingsRow";
import {
  LEGACY_PROMPT_AUTOCOMPLETE_AI_ENABLED_KEY,
  LEGACY_PROMPT_AUTOCOMPLETE_ENABLED_KEY,
  PROMPT_AUTOCOMPLETE_ENABLED_STORAGE_KEY,
  usePromptAutocompleteStore,
} from "./promptAutocompleteStore";
import { usePromptAutocomplete } from "./usePromptAutocomplete";

function clearAutocompleteStorage() {
  try {
    window.localStorage.removeItem(PROMPT_AUTOCOMPLETE_ENABLED_STORAGE_KEY);
    window.localStorage.removeItem(LEGACY_PROMPT_AUTOCOMPLETE_ENABLED_KEY);
    window.localStorage.removeItem(LEGACY_PROMPT_AUTOCOMPLETE_AI_ENABLED_KEY);
  } catch {
    // Ignore storage unavailability
  }
}

function resetStore(enabled = true) {
  clearAutocompleteStorage();
  usePromptAutocompleteStore.setState({
    enabled,
    runtimeStatus: { model: null, latencyMs: null, status: "idle", manualError: null },
  });
  return {
    [Symbol.dispose]() {
      clearAutocompleteStorage();
      usePromptAutocompleteStore.setState({
        enabled: true,
        runtimeStatus: { model: null, latencyMs: null, status: "idle", manualError: null },
      });
    },
  };
}

function PromptAutocompleteHarness({
  onSubmit,
  onReady,
  aiDebounceMs = 30,
  threadId = "thread-42",
  freshSessionArmed = false,
  contextVersion = "v1",
}: {
  readonly onSubmit?: (prompt: string) => void;
  readonly onReady?: (api: {
    readonly triggerCompositionStart: () => void;
    readonly triggerCompositionEnd: () => void;
    readonly insertText: (text: string) => void;
    readonly readPrompt: () => string;
  }) => void;
  readonly aiDebounceMs?: number;
  readonly threadId?: string | null;
  readonly freshSessionArmed?: boolean;
  readonly contextVersion?: string;
}) {
  const [prompt, setPrompt] = useState("");
  const [cursor, setCursor] = useState(0);
  const promptRef = useRef("");
  const cursorRef = useRef(0);
  const editorRef = useRef<ComposerPromptEditorHandle | null>(null);
  const draftTarget = DraftId.make("draft-autocomplete-test");
  const pendingPromptHistoryRef = useRef<{ targetKey: string } | null>(null);
  const promptHistoryPositionRef = useRef<null>(null);
  const composerMenuItemsRef = useRef<never[]>([]);
  const activeComposerMenuItemRef = useRef<null>(null);

  const readComposerSnapshot = () => {
    const editor = editorRef.current as
      | (ComposerPromptEditorHandle & { getEditor?: () => Editor | null })
      | null;
    const tiptap = editor?.getEditor?.();
    if (tiptap) {
      const value = serializeEditorDoc(tiptap.state.doc).value;
      const range = editor?.readSelectionRange() ?? { start: value.length, end: value.length };
      return { value, expandedCursor: range.end };
    }
    return {
      value: promptRef.current,
      expandedCursor: expandCollapsedComposerCursor(promptRef.current, cursorRef.current, false),
    };
  };

  const applyPromptReplacement = (
    rangeStart: number,
    rangeEnd: number,
    replacement: string,
    options?: {
      readonly expandedCursorAfterReplace?: number;
      readonly focusEditorAfterReplace?: boolean;
    },
  ): boolean => {
    const snapshot = readComposerSnapshot();
    const { text: nextPrompt, cursor: nextExpandedCursor } = replaceTextRange(
      snapshot.value,
      rangeStart,
      rangeEnd,
      replacement,
    );
    const finalExpandedCursor = options?.expandedCursorAfterReplace ?? nextExpandedCursor;
    const nextCollapsedCursor = collapseExpandedComposerCursor(
      nextPrompt,
      finalExpandedCursor,
      false,
    );
    promptRef.current = nextPrompt;
    cursorRef.current = nextCollapsedCursor;
    setPrompt(nextPrompt);
    setCursor(nextCollapsedCursor);
    editorRef.current?.focusAt(finalExpandedCursor);
    return true;
  };

  const autocomplete = usePromptAutocomplete({
    environmentId: "env-local",
    currentProjectId: "proj-1",
    threadId,
    contextVersion,
    freshSessionArmed,
    aiDebounceMs,
    isLocalWorkbenchEnv: true,
    environmentUnavailable: false,
    prompt,
    cursor,
    composerMenuOpen: false,
    isStashMenuOpen: false,
    isLiteralPendingAnswer: false,
    hasPendingQuestion: false,
    editorDisabled: false,
    resolveModelLabel: (instanceId, model) => {
      if (instanceId === "codex" && model === "eshetang/gpt-6.2-astra") return "GPT-6.2 Astra";
      if (instanceId === "antigravity" && model === "claude-opus-5-5") return "Claude Opus 5.5";
      return null;
    },
    composerEditorRef: editorRef,
    readComposerSnapshot,
    applyPromptReplacement,
  });

  useEffect(() => {
    if (!onReady) return;
    onReady({
      triggerCompositionStart: () => autocomplete.onCompositionChange(true),
      triggerCompositionEnd: () => autocomplete.onCompositionChange(false),
      insertText: (text: string) => {
        const snapshot = readComposerSnapshot();
        const nextPrompt = snapshot.value + text;
        promptRef.current = nextPrompt;
        cursorRef.current = nextPrompt.length;
        setPrompt(nextPrompt);
        setCursor(nextPrompt.length);
        autocomplete.handlePromptChange(nextPrompt, nextPrompt.length, true, false);
      },
      readPrompt: () => promptRef.current,
    });
  });

  const onCommandKeyDown = (key: string, event: KeyboardEvent, isTaskItem?: boolean) =>
    composerCommandKeyHandler({
      keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
      getShortcutContext: () => ({
        terminalFocus: false,
        terminalOpen: false,
        modelPickerOpen: false,
        previewFocus: false,
        previewOpen: false,
        isWeb: true,
        isDesktop: false,
      }),
      sendShortcut: "enter",
      composerRichTextEnabled: true,
      routeKind: "draft",
      phase: "ready",
      canSteer: false,
      followUpBehavior: "queue",
      isSoftwareKeyboardOpen: false,
      planModeUiEnabled: false,
      isLiteralPendingAnswer: false,
      readPromptHistory: () => ({ entries: [], earlier: null }),
      canRecallPromptHistory: () => false,
      pendingPromptHistoryRef,
      promptHistoryPositionRef,
      composerDraftTarget: draftTarget,
      promptRef,
      composerEditorRef: editorRef,
      composerMenuItemsRef,
      activeComposerMenuItemRef,
      setComposerDraftPrompt: (_target, next) => {
        promptRef.current = next;
        setPrompt(next);
      },
      setComposerDraftThreadContexts: () => {},
      setComposerDraftEnvironmentContexts: () => {},
      setComposerCursor: setCursor,
      setComposerTrigger: () => {},
      setComposerHighlightedItemId: () => {},
      dismissComposerTrigger: () => {},
      toggleInteractionMode: () => {},
      nudgeComposerMenuHighlight: () => {},
      onSelectComposerItem: () => {},
      resolveActiveComposerTrigger: () => ({
        trigger: detectComposerTrigger(
          promptRef.current,
          expandCollapsedComposerCursor(promptRef.current, cursor, false),
        ),
      }),
      readComposerSnapshot,
      applyPromptReplacement,
      submitComposer: () => {
        onSubmit?.(promptRef.current);
      },
      promptSuggestion: null,
      dismissPromptSuggestion: () => {},
      promptAutocomplete: autocomplete.keyActions,
    })(key, event, isTaskItem);

  const surfaceVars: CSSProperties = {
    ["--chat-composer-attachment-overlap" as string]: "0px",
  };

  return (
    <SharedTooltipProvider>
      <div className="mx-auto max-w-2xl p-6" style={surfaceVars}>
        <div className="rounded-2xl border border-border bg-card">
          <div className="relative px-4 pt-4 pb-2">
            <ComposerPromptEditorTiptap
              draftKey="draft-autocomplete-test"
              ariaLabel="测试提示词输入"
              editorRef={editorRef}
              value={prompt}
              cursor={cursor}
              placeholder="输入提示词…"
              contextRecords={new Map()}
              skills={[]}
              disabled={false}
              onPaste={() => {}}
              inlineAutocompletePreview={autocomplete.inlineAutocompletePreview}
              onAcceptInlineAutocomplete={autocomplete.acceptInlinePredictionFull}
              onChange={(
                nextValue,
                nextCursor,
                expandedCursor,
                _c,
                _s,
                textChanged,
                fromHistory,
              ) => {
                promptRef.current = nextValue;
                cursorRef.current = nextCursor;
                setPrompt(nextValue);
                setCursor(nextCursor);
                autocomplete.handlePromptChange(
                  nextValue,
                  expandedCursor,
                  textChanged,
                  fromHistory ?? false,
                );
              }}
              onVisibleSelectionChange={autocomplete.syncEditorCursorState}
              onCompositionChange={autocomplete.onCompositionChange}
              onFocusChange={autocomplete.onFocusChange}
              onCommandKeyDown={onCommandKeyDown}
            />
          </div>
        </div>
      </div>
    </SharedTooltipProvider>
  );
}

function mockPredictFetch(
  handler:
    | string
    | ((body: Record<string, unknown>) =>
        | Promise<{ readonly completion: string; readonly replaceChars?: number }>
        | {
            readonly completion: string;
            readonly replaceChars?: number;
          }),
  requests?: Array<Record<string, unknown>>,
): typeof fetch {
  return vi.fn<typeof fetch>(async (input, init) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes("/prompt-history/predict")) {
      const body =
        typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
      requests?.push(body);
      const resolved =
        typeof handler === "string"
          ? { completion: handler, replaceChars: 0 }
          : await handler(body);
      return new Response(
        JSON.stringify({
          ok: true,
          data: {
            completion: resolved.completion,
            replaceChars: resolved.replaceChars ?? 0,
            cached: false,
            model: "gemini-3.5-flash-lite",
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response("not found", { status: 404 });
  });
}

describe("PromptAutocomplete contextual inline ghost text", () => {
  it("predicts inline ghost text, consumes typed prefix locally, supports Ctrl+ArrowRight/Alt+ArrowRight chunk accept, Tab full accept, and does not hijack Enter", async () => {
    using _store = resetStore(true);
    const predictRequests: Array<Record<string, unknown>> = [];
    vi.stubGlobal("fetch", mockPredictFetch("也不好看，可以也默认折叠吗", predictRequests));
    try {
      const submitted: string[] = [];
      await using _screen = await render(
        <PromptAutocompleteHarness onSubmit={(value) => submitted.push(value)} />,
      );

      const editor = page.getByRole("textbox", { name: "测试提示词输入" });
      await userEvent.click(editor);
      await userEvent.type(editor, "项目设置里的文件夹多了");

      await vi.waitFor(() => {
        const ghost = document.querySelector('[data-composer-inline-autocomplete-text="true"]');
        expect(ghost?.textContent).toBe("也不好看，可以也默认折叠吗");
      });
      expect(predictRequests).toHaveLength(1);
      expect(predictRequests[0]).toMatchObject({
        environmentId: "env-local",
        prefix: "项目设置里的文件夹多了",
        threadId: "thread-42",
        projectId: "proj-1",
      });

      // Local ghost consumption without another API call
      await userEvent.type(editor, "也不");
      await vi.waitFor(() => {
        const ghost = document.querySelector('[data-composer-inline-autocomplete-text="true"]');
        expect(ghost?.textContent).toBe("好看，可以也默认折叠吗");
      });
      expect(predictRequests).toHaveLength(1);

      // Ctrl+ArrowRight accepts one clause chunk and preserves remaining ghost text
      await userEvent.keyboard("{Control>}{ArrowRight}{/Control}");
      await vi.waitFor(() => {
        const ghost = document.querySelector('[data-composer-inline-autocomplete-text="true"]');
        expect(ghost?.textContent).toBe("可以也默认折叠吗");
      });

      // Alt+ArrowRight accepts one Chinese word-aligned chunk ("可以也默认"), leaving "折叠吗"
      await userEvent.keyboard("{Alt>}{ArrowRight}{/Alt}");
      await vi.waitFor(() => {
        const ghost = document.querySelector('[data-composer-inline-autocomplete-text="true"]');
        expect(ghost?.textContent).toBe("折叠吗");
      });

      // Tab accepts remaining ghost text without submitting
      await userEvent.keyboard("{Tab}");
      await vi.waitFor(() => {
        expect(editor.element().textContent).toBe(
          "项目设置里的文件夹多了也不好看，可以也默认折叠吗",
        );
        expect(document.querySelector('[data-composer-inline-autocomplete="true"]')).toBeNull();
      });
      expect(submitted).toEqual([]);

      // Enter submits directly even when ghost text is visible
      await userEvent.keyboard("{Control>}a{/Control}{Backspace}");
      await userEvent.type(editor, "项目设置里的文件夹多了");
      await vi.waitFor(() => {
        const ghost = document.querySelector('[data-composer-inline-autocomplete-text="true"]');
        expect(ghost?.textContent).toBe("也不好看，可以也默认折叠吗");
      });
      await userEvent.keyboard("{Enter}");
      expect(submitted).toEqual(["项目设置里的文件夹多了"]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("renders typo-correction preview with strikethrough and readable model names, then replaces typo with full model tokens on Tab", async () => {
    using _store = resetStore(true);
    const predictRequests: Array<Record<string, unknown>> = [];
    const fullReplacement =
      "派发两个子任务审查你的方案，模型用 model:codex/eshetang/gpt-6.2-astra 和 model:antigravity/claude-opus-5-5";
    vi.stubGlobal(
      "fetch",
      mockPredictFetch(() => ({ completion: fullReplacement, replaceChars: 3 }), predictRequests),
    );
    try {
      let readPrompt = () => "";
      await using _screen = await render(
        <PromptAutocompleteHarness
          onReady={(api) => {
            readPrompt = api.readPrompt;
          }}
        />,
      );

      const editor = page.getByRole("textbox", { name: "测试提示词输入" });
      await userEvent.click(editor);
      await userEvent.type(editor, "排两个");

      await vi.waitFor(() => {
        const strike = document.querySelector('[data-composer-inline-autocomplete-replace="true"]');
        const arrow = document.querySelector('[data-composer-inline-autocomplete-arrow="true"]');
        const ghost = document.querySelector('[data-composer-inline-autocomplete-text="true"]');
        expect(strike?.textContent).toBe("排两个");
        expect(arrow?.textContent).toBe("→");
        expect(ghost?.textContent).toBe(
          "派发两个子任务审查你的方案，模型用 @GPT-6.2 Astra 和 @Claude Opus 5.5",
        );
      });

      await userEvent.keyboard("{Tab}");
      await vi.waitFor(() => {
        expect(readPrompt()).toBe(fullReplacement);
        expect(document.querySelector('[data-composer-inline-autocomplete="true"]')).toBeNull();
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("requires tap-up within threshold on touch (ignores scroll drag, pointercancel, and mouse click on ghost text), supports IME & Esc & Alt+\\ & freshSession", async () => {
    using _store = resetStore(true);
    const predictRequests: Array<Record<string, unknown>> = [];
    vi.stubGlobal("fetch", mockPredictFetch("直接改成纯文本输出吧", predictRequests));
    try {
      let harnessApi: {
        readonly triggerCompositionStart: () => void;
        readonly triggerCompositionEnd: () => void;
        readonly insertText: (text: string) => void;
        readonly readPrompt: () => string;
      } | null = null;
      await using _screen = await render(
        <PromptAutocompleteHarness
          freshSessionArmed
          onReady={(api) => {
            harnessApi = api;
          }}
        />,
      );

      const editor = page.getByRole("textbox", { name: "测试提示词输入" });
      await userEvent.click(editor);

      // During IME composition, no prediction fires; after compositionend it fires with freshSession=true
      harnessApi!.triggerCompositionStart();
      harnessApi!.insertText("为了降低延迟");
      expect(document.querySelector('[data-composer-inline-autocomplete="true"]')).toBeNull();
      expect(predictRequests).toHaveLength(0);

      harnessApi!.triggerCompositionEnd();
      await vi.waitFor(() => {
        const ghost = document.querySelector('[data-composer-inline-autocomplete-text="true"]');
        expect(ghost?.textContent).toBe("直接改成纯文本输出吧");
      });
      expect(predictRequests[0]).toMatchObject({ freshSession: true });

      const ghostText = document.querySelector<HTMLElement>(
        '[data-composer-inline-autocomplete-text="true"]',
      )!;
      const kbdBadge = document.querySelector<HTMLElement>(
        '[data-composer-inline-autocomplete-kbd="true"]',
      )!;

      // Mouse click on ghost text body must NOT accept
      ghostText.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          cancelable: true,
          pointerId: 1,
          button: 0,
          pointerType: "mouse",
          clientX: 10,
          clientY: 10,
        }),
      );
      ghostText.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          cancelable: true,
          pointerId: 1,
          button: 0,
          pointerType: "mouse",
          clientX: 10,
          clientY: 10,
        }),
      );
      expect(harnessApi!.readPrompt()).toBe("为了降低延迟");

      // Touch drag (scroll > 12px) must NOT accept
      ghostText.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          cancelable: true,
          pointerId: 2,
          pointerType: "touch",
          clientX: 10,
          clientY: 10,
        }),
      );
      ghostText.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          cancelable: true,
          pointerId: 2,
          pointerType: "touch",
          clientX: 10,
          clientY: 40,
        }),
      );
      ghostText.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          cancelable: true,
          pointerId: 2,
          pointerType: "touch",
          clientX: 10,
          clientY: 40,
        }),
      );
      expect(harnessApi!.readPrompt()).toBe("为了降低延迟");

      // Touch pointercancel must NOT accept
      ghostText.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          cancelable: true,
          pointerId: 3,
          pointerType: "touch",
          clientX: 10,
          clientY: 10,
        }),
      );
      ghostText.dispatchEvent(
        new PointerEvent("pointercancel", {
          bubbles: true,
          pointerId: 3,
          pointerType: "touch",
        }),
      );
      ghostText.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          cancelable: true,
          pointerId: 3,
          pointerType: "touch",
          clientX: 10,
          clientY: 10,
        }),
      );
      expect(harnessApi!.readPrompt()).toBe("为了降低延迟");

      // Clean touch tap (pointerdown + pointerup within 12px) on pill accepts and keeps focus
      kbdBadge.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          cancelable: true,
          pointerId: 4,
          pointerType: "touch",
          clientX: 20,
          clientY: 20,
        }),
      );
      kbdBadge.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          cancelable: true,
          pointerId: 4,
          pointerType: "touch",
          clientX: 22,
          clientY: 21,
        }),
      );
      await vi.waitFor(() => {
        expect(harnessApi!.readPrompt()).toBe("为了降低延迟直接改成纯文本输出吧");
        expect(document.querySelector('[data-composer-inline-autocomplete="true"]')).toBeNull();
      });

      // Esc dismisses and Alt+\ manually triggers even on a 1-char or standalone reply
      await userEvent.keyboard("{Control>}a{/Control}{Backspace}");
      await userEvent.type(editor, "好的");
      expect(document.querySelector('[data-composer-inline-autocomplete="true"]')).toBeNull();
      await userEvent.keyboard("{Alt>}\\{/Alt}");
      await vi.waitFor(() => {
        const ghost = document.querySelector('[data-composer-inline-autocomplete-text="true"]');
        expect(ghost?.textContent).toBe("直接改成纯文本输出吧");
      });
      await userEvent.keyboard("{Escape}");
      await vi.waitFor(() => {
        expect(document.querySelector('[data-composer-inline-autocomplete="true"]')).toBeNull();
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("reuses an in-flight prediction when user continues appending matching text before it returns", async () => {
    using _store = resetStore(true);
    const predictRequests: Array<Record<string, unknown>> = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    vi.stubGlobal(
      "fetch",
      mockPredictFetch(async (body) => {
        if (body.prefix === "项目设置里") {
          await firstGate;
          return { completion: "的文件夹多了也不好看", replaceChars: 0 };
        }
        return { completion: "兜底结果", replaceChars: 0 };
      }, predictRequests),
    );

    try {
      await using _screen = await render(<PromptAutocompleteHarness aiDebounceMs={40} />);
      const editor = page.getByRole("textbox", { name: "测试提示词输入" });
      await userEvent.click(editor);
      await userEvent.type(editor, "项目设置里");

      await vi.waitFor(() => {
        expect(predictRequests).toHaveLength(1);
      });

      // User appends matching chars while request #1 is still in flight
      await userEvent.type(editor, "的文件夹");
      releaseFirst();

      await vi.waitFor(() => {
        const ghost = document.querySelector('[data-composer-inline-autocomplete-text="true"]');
        expect(ghost?.textContent).toBe("多了也不好看");
      });
      // Reused in-flight prediction without needing a second fetch
      expect(predictRequests).toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("preserves ghost text and in-flight requests across Chinese IME composition and chains Tab continuation on mid-sentence accepts", async () => {
    using _store = resetStore(true);
    const predictRequests: Array<Record<string, unknown>> = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    vi.stubGlobal(
      "fetch",
      mockPredictFetch(async (body) => {
        if (body.prefix === "项目设置里") {
          await firstGate;
          return { completion: "的文件夹多了也不好看，", replaceChars: 0 };
        }
        if (body.prefix === "项目设置里的文件夹多了也不好看，") {
          return { completion: "默认折叠吧", replaceChars: 0 };
        }
        return { completion: "", replaceChars: 0 };
      }, predictRequests),
    );

    try {
      let harnessApi: {
        readonly triggerCompositionStart: () => void;
        readonly triggerCompositionEnd: () => void;
        readonly insertText: (text: string) => void;
        readonly readPrompt: () => string;
      } | null = null;
      await using _screen = await render(
        <PromptAutocompleteHarness
          aiDebounceMs={30}
          onReady={(api) => {
            harnessApi = api;
          }}
        />,
      );

      const editor = page.getByRole("textbox", { name: "测试提示词输入" });
      await userEvent.click(editor);
      await userEvent.type(editor, "项目设置里");

      await vi.waitFor(() => {
        expect(predictRequests).toHaveLength(1);
      });

      // User starts Chinese IME composition while request #1 is still in flight;
      // request #1 must NOT be aborted, and once it lands it aligns cleanly with committed text.
      harnessApi!.triggerCompositionStart();
      harnessApi!.insertText("的文件");
      harnessApi!.triggerCompositionEnd();
      releaseFirst();

      await vi.waitFor(() => {
        const ghost = document.querySelector('[data-composer-inline-autocomplete-text="true"]');
        expect(ghost?.textContent).toBe("夹多了也不好看，");
      });
      expect(predictRequests).toHaveLength(1);

      // Next IME composition hides ghost visually during composition, then consumes matching
      // Chinese chars ("夹多了") locally in 0ms without triggering another network call!
      harnessApi!.triggerCompositionStart();
      await vi.waitFor(() => {
        expect(document.querySelector('[data-composer-inline-autocomplete="true"]')).toBeNull();
      });
      harnessApi!.insertText("夹多了");
      harnessApi!.triggerCompositionEnd();

      await vi.waitFor(() => {
        const ghost = document.querySelector('[data-composer-inline-autocomplete-text="true"]');
        expect(ghost?.textContent).toBe("也不好看，");
      });
      expect(predictRequests).toHaveLength(1);

      // Tab accepts mid-sentence clause ("也不好看，") and automatically prefetches next clause ("默认折叠吧")
      await userEvent.keyboard("{Tab}");
      await vi.waitFor(() => {
        expect(harnessApi!.readPrompt()).toBe("项目设置里的文件夹多了也不好看，");
      });
      await vi.waitFor(() => {
        const ghost = document.querySelector('[data-composer-inline-autocomplete-text="true"]');
        expect(ghost?.textContent).toBe("默认折叠吧");
      });
      expect(predictRequests).toHaveLength(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("renders single 提示词补全 switch in settings with shortcut and live status when enabled", async () => {
    using _store = resetStore(true);
    usePromptAutocompleteStore.getState().recordPredictionOutcome({
      model: "gemini-3.5-flash-lite",
      latencyMs: 520,
      status: "ok",
      manualError: null,
    });
    await using _screen = await render(<PromptAutocompleteSettingsRow />);

    const mainSwitch = page.getByRole("switch", { name: "提示词补全" });
    await expect.element(mainSwitch).toBeChecked();
    await expect
      .element(page.getByText(/Tab 采纳 · .*逐段 · .*手动 · gemini-3\.5-flash-lite · 520ms/))
      .toBeVisible();
    expect(document.querySelectorAll('[role="switch"]')).toHaveLength(1);

    // Turning off hides live status suffix per UI guidelines
    await userEvent.click(mainSwitch);
    await expect.element(mainSwitch).not.toBeChecked();
    expect(usePromptAutocompleteStore.getState().enabled).toBe(false);
    await expect.element(page.getByText(/gemini-3\.5-flash-lite/)).not.toBeInTheDocument();
  });
});
