import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import type { Editor } from "@tiptap/core";
import { undoDepth } from "@tiptap/pm/history";
import { type CSSProperties, useRef, useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../../test/render";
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
    text: "实现时补齐完整浏览器测试",
    kind: "clause",
    count: 3,
    lastUsedAt: "2026-12-03T11:30:00.000Z",
    projectIds: ["proj-2"],
  },
  {
    text: "检查 api.ts 的边界情况",
    kind: "full",
    count: 4,
    lastUsedAt: "2026-12-03T11:20:00.000Z",
    projectIds: ["proj-1"],
  },
];

function resetAutocompleteStore(entries: readonly PromptHistoryEntryData[] = SAMPLE_ENTRIES) {
  try {
    window.localStorage.removeItem(PROMPT_AUTOCOMPLETE_ENABLED_STORAGE_KEY);
  } catch {
    // Ignore storage unavailability
  }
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
      try {
        window.localStorage.removeItem(PROMPT_AUTOCOMPLETE_ENABLED_STORAGE_KEY);
      } catch {
        // Ignore storage unavailability
      }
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

function editorIn(container: HTMLElement): Editor {
  const el = container.querySelector<HTMLElement & { editor: Editor }>(".tiptap");
  if (!el?.editor) throw new Error("Tiptap editor did not mount");
  return el.editor;
}

function PromptAutocompleteHarness(props: {
  readonly initialPrompt?: string;
  readonly onSubmit?: (prompt: string) => void;
  readonly showSettingsToggle?: boolean;
}) {
  const initialPrompt = props.initialPrompt ?? "";
  const [prompt, setPrompt] = useState(initialPrompt);
  const [cursor, setCursor] = useState(initialPrompt.length);
  const [anchor, setAnchor] = useState<HTMLDivElement | null>(null);
  const promptRef = useRef(initialPrompt);
  const editorRef = useRef<ComposerPromptEditorHandle | null>(null);

  const readComposerSnapshot = () => {
    const snapshot = editorRef.current?.readSnapshot();
    if (snapshot) return snapshot;
    return {
      value: promptRef.current,
      cursor,
      expandedCursor: expandCollapsedComposerCursor(promptRef.current, cursor, false),
      contextIds: [] as string[],
    };
  };

  const applyPromptReplacement = (rangeStart: number, rangeEnd: number, replacement: string) => {
    const next = replaceTextRange(promptRef.current, rangeStart, rangeEnd, replacement);
    const nextCursor = collapseExpandedComposerCursor(next.text, next.cursor, false);
    promptRef.current = next.text;
    setPrompt(next.text);
    setCursor(nextCursor);
    return true;
  };

  const trigger = detectComposerTrigger(
    prompt,
    expandCollapsedComposerCursor(prompt, cursor, false),
  );
  const composerMenuOpen = trigger !== null;

  const autocomplete = usePromptAutocomplete({
    environmentId: "env-local",
    currentProjectId: "proj-1",
    isLocalWorkbenchEnv: false,
    environmentUnavailable: false,
    prompt,
    cursor,
    composerMenuOpen,
    isStashMenuOpen: false,
    isLiteralPendingAnswer: false,
    hasPendingQuestion: false,
    editorDisabled: false,
    composerEditorRef: editorRef,
    readComposerSnapshot,
    applyPromptReplacement,
  });

  const onCommandKeyDown = (key: string, event: KeyboardEvent, isTaskItem?: boolean) =>
    composerCommandKeyHandler({
      keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
      getShortcutContext: () => ({
        terminalFocus: false,
        terminalOpen: false,
        previewFocus: false,
        previewOpen: false,
        isWeb: true,
        isDesktop: false,
      }),
      sendShortcut: "enter",
      composerRichTextEnabled: true,
      routeKind: "draft",
      phase: "ready",
      canSteer: true,
      followUpBehavior: "queue",
      isSoftwareKeyboardOpen: false,
      planModeUiEnabled: false,
      isLiteralPendingAnswer: false,
      pendingUserInputs: [],
      promptHistoryEntries: [],
      promptHistoryPositionRef: { current: null },
      composerDraftTarget: DraftId.make("draft"),
      promptRef,
      composerImagesRef: { current: [] },
      composerFilesRef: { current: [] },
      composerTerminalContextsRef: { current: [] },
      composerPreviewAnnotations: [],
      composerReviewComments: [],
      composerEditorRef: editorRef,
      composerMenuItemsRef: { current: [] },
      activeComposerMenuItemRef: { current: null },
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
      resolveActiveComposerTrigger: () => {
        const snap = readComposerSnapshot();
        return { trigger: detectComposerTrigger(snap.value, snap.expandedCursor) };
      },
      readComposerSnapshot: () => ({ value: readComposerSnapshot().value }),
      applyPromptReplacement,
      submitComposer: () => {
        props.onSubmit?.(promptRef.current);
      },
      promptSuggestion: null,
      dismissPromptSuggestion: () => {},
      promptAutocomplete: autocomplete.keyActions,
    })(key, event, isTaskItem);

  return (
    <SharedTooltipProvider>
      <div className="flex min-h-96 flex-col justify-end gap-4 p-6">
        <form
          data-chat-composer-form="true"
          className="relative w-full max-w-xl"
          style={{ "--chat-composer-drawer-inset": "0.75rem" } as CSSProperties}
        >
          <div
            ref={setAnchor}
            data-chat-composer-main-surface="true"
            className="relative rounded-xl border p-3"
          >
            {autocomplete.popupOpen ? (
              <ComposerCommandMenuLayer anchor={anchor}>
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
              editorRef={editorRef}
              value={prompt}
              cursor={cursor}
              richTextEnabled
              contextRecords={new Map()}
              skills={[]}
              disabled={false}
              placeholder="输入提示词..."
              inlineAutocompleteSuffix={autocomplete.inlineAutocompleteSuffix}
              onChange={(nextValue, nextCursor) => {
                promptRef.current = nextValue;
                setPrompt(nextValue);
                setCursor(nextCursor);
                autocomplete.syncEditorCursorState();
              }}
              onVisibleSelectionChange={autocomplete.syncEditorCursorState}
              onCompositionChange={autocomplete.onCompositionChange}
              onFocusChange={autocomplete.onFocusChange}
              onCommandKeyDown={onCommandKeyDown}
              onPaste={() => {}}
            />
          </div>
        </form>
        {props.showSettingsToggle ? <PromptAutocompleteSettingsRow /> : null}
      </div>
    </SharedTooltipProvider>
  );
}

describe("PromptAutocomplete browser integration", () => {
  it("renders inline ghost text and popup without mutating ProseMirror doc or undo stack, and accepts on Tab", async () => {
    using _store = resetAutocompleteStore();
    await using screen = await render(<PromptAutocompleteHarness initialPrompt="实现时" />);
    const editor = editorIn(screen.container);

    const depthBeforeFocus = undoDepth(editor.state);
    await act(async () => {
      editor.commands.focus("end");
    });

    await vi.waitFor(() => {
      const ghost = screen.container.querySelector("[data-composer-inline-autocomplete-text]");
      expect(ghost?.textContent).toBe("注意说明书问题");
    });

    // Ghost widget must NEVER mutate serialized document or undo history
    expect(serializeEditorDoc(editor.state.doc).value).toBe("实现时");
    expect(undoDepth(editor.state)).toBe(depthBeforeFocus);

    // Popup is rendered in portal with compact Chinese footer hints and matched highlight
    await vi.waitFor(() => {
      const popup = document.querySelector("[data-prompt-autocomplete-popup='true']");
      expect(popup).not.toBeNull();
      expect(popup?.textContent).toContain("补全");
      expect(popup?.textContent).toContain("切换");
      expect(popup?.textContent).toContain("关闭");
      expect(popup?.querySelectorAll("[role='option']").length).toBe(3);
    });

    await userEvent.keyboard("{Tab}");

    await vi.waitFor(() => {
      expect(serializeEditorDoc(editor.state.doc).value).toBe("实现时注意说明书问题");
      expect(screen.container.querySelector("[data-composer-inline-autocomplete]")).toBeNull();
      expect(document.querySelector("[data-prompt-autocomplete-popup='true']")).toBeNull();
    });
  });

  it("cycles candidates with ArrowDown and accepts the highlighted candidate with Tab", async () => {
    using _store = resetAutocompleteStore();
    await using screen = await render(<PromptAutocompleteHarness initialPrompt="实现时" />);
    const editor = editorIn(screen.container);

    await act(async () => {
      editor.commands.focus("end");
    });

    await vi.waitFor(() => {
      expect(
        screen.container.querySelector("[data-composer-inline-autocomplete-text]")?.textContent,
      ).toBe("注意说明书问题");
    });

    await userEvent.keyboard("{ArrowDown}");

    await vi.waitFor(() => {
      expect(
        screen.container.querySelector("[data-composer-inline-autocomplete-text]")?.textContent,
      ).toBe("注意不要重启服务");
    });

    await userEvent.keyboard("{Tab}");

    await vi.waitFor(() => {
      expect(serializeEditorDoc(editor.state.doc).value).toBe("实现时注意不要重启服务");
    });
  });

  it("accepts a candidate on ArrowRight and on direct popup row click", async () => {
    using _store = resetAutocompleteStore();
    await using screen = await render(<PromptAutocompleteHarness initialPrompt="检查 api.ts" />);
    const editor = editorIn(screen.container);

    await act(async () => {
      editor.commands.focus("end");
    });

    await vi.waitFor(() => {
      expect(
        screen.container.querySelector("[data-composer-inline-autocomplete-text]")?.textContent,
      ).toBe(" 的边界情况");
    });

    await userEvent.keyboard("{ArrowRight}");

    await vi.waitFor(() => {
      expect(serializeEditorDoc(editor.state.doc).value).toBe("检查 api.ts 的边界情况");
    });

    // Click second popup row directly
    await using screen2 = await render(<PromptAutocompleteHarness initialPrompt="实现时" />);
    const editor2 = editorIn(screen2.container);
    await act(async () => {
      editor2.commands.focus("end");
    });

    await vi.waitFor(() => {
      expect(document.querySelectorAll("[data-prompt-autocomplete-item]").length).toBe(3);
    });

    const secondOption = page.getByRole("option", { name: /实现时注意不要重启服务/ });
    await secondOption.click();

    await vi.waitFor(() => {
      expect(serializeEditorDoc(editor2.state.doc).value).toBe("实现时注意不要重启服务");
    });
  });

  it("dismisses on Escape for the current snapshot and re-activates on next text edit", async () => {
    using _store = resetAutocompleteStore();
    await using screen = await render(<PromptAutocompleteHarness initialPrompt="实现时" />);
    const editor = editorIn(screen.container);

    await act(async () => {
      editor.commands.focus("end");
    });

    await vi.waitFor(() => {
      expect(document.querySelector("[data-prompt-autocomplete-popup='true']")).not.toBeNull();
    });

    await userEvent.keyboard("{Escape}");

    await vi.waitFor(() => {
      expect(screen.container.querySelector("[data-composer-inline-autocomplete]")).toBeNull();
      expect(document.querySelector("[data-prompt-autocomplete-popup='true']")).toBeNull();
    });

    // Typing another character re-activates autocomplete
    await userEvent.keyboard("注");

    await vi.waitFor(() => {
      expect(
        screen.container.querySelector("[data-composer-inline-autocomplete-text]")?.textContent,
      ).toBe("意说明书问题");
      expect(document.querySelector("[data-prompt-autocomplete-popup='true']")).not.toBeNull();
    });
  });

  it("supports substring keyword match without misleading ghost suffix and replaces on Tab", async () => {
    using _store = resetAutocompleteStore();
    await using screen = await render(<PromptAutocompleteHarness initialPrompt="说明书" />);
    const editor = editorIn(screen.container);

    await act(async () => {
      editor.commands.focus("end");
    });

    await vi.waitFor(() => {
      const popup = document.querySelector("[data-prompt-autocomplete-popup='true']");
      expect(popup).not.toBeNull();
      expect(popup?.querySelector("mark")?.textContent).toBe("说明书");
      expect(popup?.textContent).toContain("实现时注意说明书问题");
    });
    // Substring match must NOT show an inline ghost suffix
    expect(screen.container.querySelector("[data-composer-inline-autocomplete]")).toBeNull();

    await userEvent.keyboard("{Tab}");

    await vi.waitFor(() => {
      expect(serializeEditorDoc(editor.state.doc).value).toBe("实现时注意说明书问题");
    });
  });

  it("replaces only the trailing clause while preserving earlier prompt text", async () => {
    using _store = resetAutocompleteStore();
    await using screen = await render(
      <PromptAutocompleteHarness initialPrompt="先看构建日志，实现时" />,
    );
    const editor = editorIn(screen.container);

    await act(async () => {
      editor.commands.focus("end");
    });

    await vi.waitFor(() => {
      expect(
        screen.container.querySelector("[data-composer-inline-autocomplete-text]")?.textContent,
      ).toBe("注意说明书问题");
    });

    await userEvent.keyboard("{Tab}");

    await vi.waitFor(() => {
      expect(serializeEditorDoc(editor.state.doc).value).toBe("先看构建日志，实现时注意说明书问题");
    });
  });

  it("never hijacks Enter when autocomplete popup is open", async () => {
    using _store = resetAutocompleteStore();
    const onSubmit = vi.fn();
    await using screen = await render(
      <PromptAutocompleteHarness initialPrompt="实现时" onSubmit={onSubmit} />,
    );
    const editor = editorIn(screen.container);

    await act(async () => {
      editor.commands.focus("end");
    });

    await vi.waitFor(() => {
      expect(document.querySelector("[data-prompt-autocomplete-popup='true']")).not.toBeNull();
    });

    await userEvent.keyboard("{Enter}");

    await vi.waitFor(() => {
      expect(onSubmit).toHaveBeenCalledTimes(1);
      expect(onSubmit).toHaveBeenCalledWith("实现时");
    });
    expect(serializeEditorDoc(editor.state.doc).value).toBe("实现时");
  });

  it("suppresses ghost text and popup during IME composition", async () => {
    using _store = resetAutocompleteStore();
    await using screen = await render(<PromptAutocompleteHarness initialPrompt="实现时" />);
    const editor = editorIn(screen.container);

    await act(async () => {
      editor.commands.focus("end");
    });

    await vi.waitFor(() => {
      expect(screen.container.querySelector("[data-composer-inline-autocomplete]")).not.toBeNull();
      expect(document.querySelector("[data-prompt-autocomplete-popup='true']")).not.toBeNull();
    });

    await act(async () => {
      editor.view.dom.dispatchEvent(new CompositionEvent("compositionstart", { data: "zhu" }));
    });

    await vi.waitFor(() => {
      expect(screen.container.querySelector("[data-composer-inline-autocomplete]")).toBeNull();
      expect(document.querySelector("[data-prompt-autocomplete-popup='true']")).toBeNull();
    });

    await act(async () => {
      editor.view.dom.dispatchEvent(new CompositionEvent("compositionend", { data: "" }));
    });

    await vi.waitFor(() => {
      expect(screen.container.querySelector("[data-composer-inline-autocomplete]")).not.toBeNull();
      expect(document.querySelector("[data-prompt-autocomplete-popup='true']")).not.toBeNull();
    });
  });

  it("toggles prompt autocomplete via the Settings switch and persists to localStorage", async () => {
    using _store = resetAutocompleteStore();
    await using screen = await render(
      <PromptAutocompleteHarness initialPrompt="实现时" showSettingsToggle />,
    );
    const editor = editorIn(screen.container);

    await act(async () => {
      editor.commands.focus("end");
    });

    await vi.waitFor(() => {
      expect(document.querySelector("[data-prompt-autocomplete-popup='true']")).not.toBeNull();
    });

    const toggle = page.getByRole("switch", { name: "提示词自动补全" });
    await expect.element(toggle).toBeVisible();
    await toggle.click();

    await vi.waitFor(() => {
      expect(usePromptAutocompleteStore.getState().enabled).toBe(false);
      expect(window.localStorage.getItem(PROMPT_AUTOCOMPLETE_ENABLED_STORAGE_KEY)).toBe("false");
    });

    // Re-focusing the editor while disabled must NOT show ghost text or popup
    await act(async () => {
      editor.commands.focus("end");
    });
    expect(screen.container.querySelector("[data-composer-inline-autocomplete]")).toBeNull();
    expect(document.querySelector("[data-prompt-autocomplete-popup='true']")).toBeNull();

    // Turning it back on restores autocomplete
    await toggle.click();
    await vi.waitFor(() => {
      expect(usePromptAutocompleteStore.getState().enabled).toBe(true);
      expect(window.localStorage.getItem(PROMPT_AUTOCOMPLETE_ENABLED_STORAGE_KEY)).toBe("true");
    });

    await act(async () => {
      editor.commands.focus("end");
    });
    await vi.waitFor(() => {
      expect(screen.container.querySelector("[data-composer-inline-autocomplete]")).not.toBeNull();
      expect(document.querySelector("[data-prompt-autocomplete-popup='true']")).not.toBeNull();
    });
  });
});
