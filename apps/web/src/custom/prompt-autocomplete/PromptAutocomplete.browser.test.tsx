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
  PROMPT_AUTOCOMPLETE_ENABLED_STORAGE_KEY,
  usePromptAutocompleteStore,
} from "./promptAutocompleteStore";
import { usePromptAutocomplete } from "./usePromptAutocomplete";

function clearAutocompleteStorage() {
  try {
    window.localStorage.removeItem(PROMPT_AUTOCOMPLETE_ENABLED_STORAGE_KEY);
  } catch {
    // Ignore storage unavailability
  }
}

function resetStore(enabled = true) {
  clearAutocompleteStorage();
  usePromptAutocompleteStore.setState({ enabled });
  return {
    [Symbol.dispose]() {
      clearAutocompleteStorage();
      usePromptAutocompleteStore.setState({ enabled: true });
    },
  };
}

function PromptAutocompleteHarness({
  onSubmit,
  onReady,
  aiDebounceMs = 30,
  threadId = "thread-42",
}: {
  readonly onSubmit?: (prompt: string) => void;
  readonly onReady?: (api: {
    readonly triggerCompositionStart: () => void;
    readonly triggerCompositionEnd: () => void;
    readonly insertText: (text: string) => void;
  }) => void;
  readonly aiDebounceMs?: number;
  readonly threadId?: string | null;
}) {
  const [prompt, setPrompt] = useState("");
  const [cursor, setCursor] = useState(0);
  const promptRef = useRef("");
  const cursorRef = useRef(0);
  const editorRef = useRef<ComposerPromptEditorHandle | null>(null);
  const draftTarget = DraftId.make("draft-autocomplete-test");
  const promptHistoryPositionRef = useRef<null>(null);
  const composerImagesRef = useRef<never[]>([]);
  const composerFilesRef = useRef<never[]>([]);
  const composerTerminalContextsRef = useRef<never[]>([]);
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
      pendingUserInputs: [],
      promptHistoryEntries: [],
      promptHistoryPositionRef,
      composerDraftTarget: draftTarget,
      promptRef,
      composerImagesRef,
      composerFilesRef,
      composerTerminalContextsRef,
      composerPreviewAnnotations: [],
      composerReviewComments: [],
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
              inlineAutocompleteSuffix={autocomplete.inlineAutocompleteSuffix}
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
  completion: string,
  requests?: Array<Record<string, unknown>>,
): typeof fetch {
  return vi.fn<typeof fetch>(async (input, init) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes("/prompt-history/predict")) {
      const body =
        typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
      requests?.push(body);
      return new Response(
        JSON.stringify({
          ok: true,
          data: {
            completion,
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
  it("predicts inline ghost text without any history popup, consumes typed prefix in 0ms, supports Ctrl+ArrowRight chunk accept, Tab full accept, and does not hijack Enter", async () => {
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
      expect(document.querySelector('[data-prompt-autocomplete-popup="true"]')).toBeNull();
      expect(predictRequests).toHaveLength(1);
      expect(predictRequests[0]).toMatchObject({
        environmentId: "env-local",
        prefix: "项目设置里的文件夹多了",
        threadId: "thread-42",
        projectId: "proj-1",
      });

      // Typing matching prefix consumes ghost text in 0ms without another API call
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
        expect(editor.element().textContent).toBe(
          "项目设置里的文件夹多了也不好看，可以也默认折叠吗Tab",
        );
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

  it("supports tap/click on ghost text or Tab badge (iPad/mobile), Esc dismissal, Ctrl+Space manual trigger, and Chinese IME composition safety", async () => {
    using _store = resetStore(true);
    const predictRequests: Array<Record<string, unknown>> = [];
    vi.stubGlobal("fetch", mockPredictFetch("直接改成纯文本输出吧", predictRequests));
    try {
      let harnessApi: {
        readonly triggerCompositionStart: () => void;
        readonly triggerCompositionEnd: () => void;
        readonly insertText: (text: string) => void;
      } | null = null;
      await using _screen = await render(
        <PromptAutocompleteHarness
          onReady={(api) => {
            harnessApi = api;
          }}
        />,
      );

      const editor = page.getByRole("textbox", { name: "测试提示词输入" });
      await userEvent.click(editor);

      // During IME composition, no prediction fires; after compositionend it fires cleanly
      harnessApi!.triggerCompositionStart();
      harnessApi!.insertText("为了降低延迟");
      expect(document.querySelector('[data-composer-inline-autocomplete="true"]')).toBeNull();
      expect(predictRequests).toHaveLength(0);

      harnessApi!.triggerCompositionEnd();
      await vi.waitFor(() => {
        const ghost = document.querySelector('[data-composer-inline-autocomplete-text="true"]');
        expect(ghost?.textContent).toBe("直接改成纯文本输出吧");
      });

      // Tapping / clicking the inline ghost pill accepts immediately and keeps focus
      const kbdBadge = document.querySelector<HTMLElement>(
        '[data-composer-inline-autocomplete-kbd="true"]',
      );
      expect(kbdBadge).not.toBeNull();
      kbdBadge!.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          cancelable: true,
          button: 0,
          pointerType: "touch",
        }),
      );
      await vi.waitFor(() => {
        expect(editor.element().textContent).toBe("为了降低延迟直接改成纯文本输出吧");
        expect(document.querySelector('[data-composer-inline-autocomplete="true"]')).toBeNull();
      });

      // Esc dismisses and Ctrl+Space manually forces a fresh prediction even on short text
      await userEvent.keyboard("{Control>}a{/Control}{Backspace}");
      await userEvent.type(editor, "改下");
      expect(document.querySelector('[data-composer-inline-autocomplete="true"]')).toBeNull();
      await userEvent.keyboard("{Control>} {/Control}");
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

  it("renders single 提示词补全 switch in settings", async () => {
    using _store = resetStore(true);
    await using _screen = await render(<PromptAutocompleteSettingsRow />);

    const mainSwitch = page.getByRole("switch", { name: "提示词补全" });
    await expect.element(mainSwitch).toBeChecked();
    await expect.element(page.getByText("灰字续写 · Tab / 点击采纳 · Ctrl+→ 逐段")).toBeVisible();
    expect(document.querySelectorAll('[role="switch"]')).toHaveLength(1);

    await userEvent.click(mainSwitch);
    await expect.element(mainSwitch).not.toBeChecked();
    expect(usePromptAutocompleteStore.getState().enabled).toBe(false);
  });
});
