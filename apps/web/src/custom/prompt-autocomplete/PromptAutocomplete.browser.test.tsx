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
import { ComposerCommandMenuLayer } from "../../components/chat/ComposerCommandMenuLayer";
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
import type { PromptHistoryEntryData } from "../workbench/api";
import { PromptAutocompletePopup } from "./PromptAutocompletePopup";
import { PromptAutocompleteSettingsRow } from "./PromptAutocompleteSettingsRow";
import { PromptAutocompleteTriggerButton } from "./PromptAutocompleteTriggerButton";
import {
  PROMPT_AUTOCOMPLETE_ENABLED_STORAGE_KEY,
  usePromptAutocompleteStore,
} from "./promptAutocompleteStore";
import { usePromptAutocomplete } from "./usePromptAutocomplete";

const SAMPLE_ENTRIES: readonly PromptHistoryEntryData[] = [
  {
    text: "实现时注意说明书问题",
    kind: "full",
    count: 8,
    lastUsedAt: "2026-12-03T11:50:00.000Z",
    projectIds: ["proj-1"],
  },
  {
    text: "实现时注意不要重启服务",
    kind: "full",
    count: 5,
    lastUsedAt: "2026-12-03T11:40:00.000Z",
    projectIds: ["proj-1"],
  },
  {
    text: "检查 api.ts 的边界情况",
    kind: "full",
    count: 4,
    lastUsedAt: "2026-12-03T11:20:00.000Z",
    projectIds: ["proj-1"],
  },
];

function clearAutocompleteStorage() {
  try {
    window.localStorage.removeItem(PROMPT_AUTOCOMPLETE_ENABLED_STORAGE_KEY);
  } catch {
    // Ignore storage unavailability
  }
}

function resetStores(entries: readonly PromptHistoryEntryData[] = SAMPLE_ENTRIES) {
  clearAutocompleteStorage();
  usePromptAutocompleteStore.setState({
    enabled: true,
    entries,
    localRecorded: [],
    loadedEnvironmentId: "env-local",
    lastFetchedAt: Date.parse("2026-12-03T12:00:00.000Z"),
    revision: 1,
    status: "ready",
  });

  return {
    [Symbol.dispose]() {
      clearAutocompleteStorage();
      usePromptAutocompleteStore.setState({
        enabled: true,
        entries: [],
        localRecorded: [],
        loadedEnvironmentId: null,
        lastFetchedAt: null,
        revision: 0,
        status: "idle",
      });
    },
  };
}

function PromptAutocompleteHarness({
  onSubmit,
  onReady,
}: {
  readonly onSubmit?: (prompt: string) => void;
  readonly onReady?: (api: {
    readonly triggerCompositionStart: () => void;
    readonly triggerCompositionEnd: () => void;
    readonly insertText: (text: string) => void;
  }) => void;
}) {
  const [prompt, setPrompt] = useState("");
  const [cursor, setCursor] = useState(0);
  const [menuAnchor, setMenuAnchor] = useState<HTMLDivElement | null>(null);
  const promptRef = useRef("");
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
      expandedCursor: expandCollapsedComposerCursor(promptRef.current, cursor, false),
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
    setPrompt(nextPrompt);
    setCursor(nextCollapsedCursor);
    editorRef.current?.focusAt(finalExpandedCursor);
    return true;
  };

  const autocomplete = usePromptAutocomplete({
    environmentId: "env-local",
    currentProjectId: "proj-1",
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
          <div ref={setMenuAnchor} className="relative px-4 pt-4 pb-2">
            {autocomplete.popupOpen ? (
              <ComposerCommandMenuLayer anchor={menuAnchor}>
                <PromptAutocompletePopup
                  listId="test-prompt-autocomplete"
                  candidates={autocomplete.candidates}
                  activeIndex={autocomplete.activeIndex}
                  onHighlight={autocomplete.highlightIndex}
                  onAccept={autocomplete.acceptCandidate}
                />
              </ComposerCommandMenuLayer>
            ) : null}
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
          <div className="flex items-center gap-2 px-3 pb-2">
            <PromptAutocompleteTriggerButton
              visible={autocomplete.enabled}
              disabled={prompt.trimStart().startsWith("/") || prompt.trim().length === 0}
              active={autocomplete.popupOpen}
              onTrigger={autocomplete.triggerManual}
            />
          </div>
        </div>
      </div>
    </SharedTooltipProvider>
  );
}

describe("PromptAutocomplete pure-history auto-trigger UI", () => {
  it("auto-opens on typing with inline ghost and zero tabs, accepts via Tab/Enter, and preserves normal double spaces", async () => {
    using _stores = resetStores(SAMPLE_ENTRIES);
    const submitted: string[] = [];
    await using _screen = await render(
      <PromptAutocompleteHarness onSubmit={(value) => submitted.push(value)} />,
    );

    const editor = page.getByRole("textbox", { name: "测试提示词输入" });
    await userEvent.click(editor);
    await userEvent.type(editor, "实现时");

    // Auto-opens immediately without needing double-space or Ctrl+Space
    await vi.waitFor(() => {
      const popup = document.querySelector('[data-prompt-autocomplete-popup="true"]');
      expect(popup).not.toBeNull();
      // Pure history popup has NO tablist/tabs
      expect(popup?.querySelectorAll('[role="tab"]')).toHaveLength(0);
    });
    expect(document.querySelector('[data-composer-inline-autocomplete="true"]')).not.toBeNull();

    // Tab accepts candidate into composer and closes popup without submitting
    await userEvent.keyboard("{Tab}");
    await vi.waitFor(() => {
      expect(document.querySelector('[data-prompt-autocomplete-popup="true"]')).toBeNull();
      expect(editor.element().textContent).toBe("实现时注意说明书问题");
    });
    expect(submitted).toEqual([]);

    // Typing two spaces is NOT eaten (double-space trigger removed)
    await userEvent.type(editor, "  ");
    expect(editor.element().textContent).toBe("实现时注意说明书问题  ");
    // No matches for trailing spaces -> no empty box in auto mode
    expect(document.querySelector('[data-prompt-autocomplete-popup="true"]')).toBeNull();
  });

  it("does not pop an empty box when typing unmatched text, supports Esc suppression + Enter submit + reopen on next real edit, and keeps Ctrl+Space manual trigger", async () => {
    using _stores = resetStores(SAMPLE_ENTRIES);
    const submitted: string[] = [];
    await using _screen = await render(
      <PromptAutocompleteHarness onSubmit={(value) => submitted.push(value)} />,
    );

    const editor = page.getByRole("textbox", { name: "测试提示词输入" });
    await userEvent.click(editor);

    // 1. Unmatched text in auto mode must NOT pop up an empty box
    await userEvent.type(editor, "完全不匹配的历史内容");
    expect(document.querySelector('[data-prompt-autocomplete-popup="true"]')).toBeNull();

    // Manual Ctrl+Space CAN still open popup and show empty hint
    await userEvent.keyboard("{Control>} {/Control}");
    await vi.waitFor(() => {
      expect(document.querySelector('[data-prompt-autocomplete-empty="true"]')).not.toBeNull();
    });
    // Pressing Enter while empty popup is open dismisses and submits normally
    await userEvent.keyboard("{Enter}");
    expect(submitted).toEqual(["完全不匹配的历史内容"]);
    await vi.waitFor(() => {
      expect(document.querySelector('[data-prompt-autocomplete-popup="true"]')).toBeNull();
    });

    // 2. Type matching text -> auto-opens -> Esc dismisses -> ArrowLeft/ArrowRight does NOT reopen -> Enter submits!
    await userEvent.keyboard("{Control>}a{/Control}{Backspace}");
    await userEvent.type(editor, "实现时");
    await vi.waitFor(() => {
      expect(document.querySelector('[data-prompt-autocomplete-popup="true"]')).not.toBeNull();
    });

    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => {
      expect(document.querySelector('[data-prompt-autocomplete-popup="true"]')).toBeNull();
    });

    await userEvent.keyboard("{ArrowLeft}{ArrowRight}");
    expect(document.querySelector('[data-prompt-autocomplete-popup="true"]')).toBeNull();

    await userEvent.keyboard("{Enter}");
    expect(submitted).toEqual(["完全不匹配的历史内容", "实现时"]);

    // 3. Typing a new matching character after Esc re-opens auto popup; Enter accepts candidate
    await userEvent.type(editor, "注");
    await vi.waitFor(() => {
      expect(document.querySelector('[data-prompt-autocomplete-popup="true"]')).not.toBeNull();
    });
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => {
      expect(document.querySelector('[data-prompt-autocomplete-popup="true"]')).toBeNull();
      expect(editor.element().textContent).toBe("实现时注意说明书问题");
    });
    // Accepting via Enter did NOT submit
    expect(submitted).toEqual(["完全不匹配的历史内容", "实现时"]);

    // Exact match with history -> no popup -> Enter submits directly
    await userEvent.keyboard("{Enter}");
    expect(submitted).toEqual(["完全不匹配的历史内容", "实现时", "实现时注意说明书问题"]);
  });

  it("auto-opens immediately after Chinese IME composition ends", async () => {
    using _stores = resetStores(SAMPLE_ENTRIES);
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

    // During IME composition, text changes do NOT prematurely open popup
    harnessApi!.triggerCompositionStart();
    harnessApi!.insertText("实现时");
    expect(document.querySelector('[data-prompt-autocomplete-popup="true"]')).toBeNull();

    // Once composition ends, popup opens immediately for the committed text
    harnessApi!.triggerCompositionEnd();
    await vi.waitFor(() => {
      expect(document.querySelector('[data-prompt-autocomplete-popup="true"]')).not.toBeNull();
    });
  });

  it("renders single 提示词补全 switch with updated auto-trigger subtitle and no 知识页 sub-switch", async () => {
    using _stores = resetStores(SAMPLE_ENTRIES);
    await using _screen = await render(<PromptAutocompleteSettingsRow />);

    const mainSwitch = page.getByRole("switch", { name: "提示词补全" });
    await expect.element(mainSwitch).toBeChecked();
    await expect.element(page.getByText("输入自动触发 · Ctrl+Space")).toBeVisible();
    await expect.element(page.getByRole("switch", { name: "知识页" })).not.toBeInTheDocument();

    await userEvent.click(mainSwitch);
    await expect.element(mainSwitch).not.toBeChecked();
    expect(usePromptAutocompleteStore.getState().enabled).toBe(false);
  });
});
