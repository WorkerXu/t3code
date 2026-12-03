import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import type { Editor } from "@tiptap/core";
import { undoDepth } from "@tiptap/pm/history";
import { type CSSProperties, useRef, useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, fakeTimers, render } from "../../../test/render";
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
import type { KnowledgeAutocompleteCardData, PromptHistoryEntryData } from "../workbench/api";
import { PromptAutocompletePopup } from "./PromptAutocompletePopup";
import { PromptAutocompleteSettingsRow } from "./PromptAutocompleteSettingsRow";
import {
  makeKnowledgeScopeKey,
  PROMPT_AUTOCOMPLETE_ENABLED_STORAGE_KEY,
  PROMPT_AUTOCOMPLETE_KNOWLEDGE_ENABLED_STORAGE_KEY,
  PROMPT_AUTOCOMPLETE_REWRITE_ENABLED_STORAGE_KEY,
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

const SAMPLE_KNOWLEDGE_CARDS: readonly KnowledgeAutocompleteCardData[] = [
  {
    id: "learn-doc:hindsight-deploy#1",
    docKey: "learn-doc:hindsight-deploy",
    sourceKind: "learn-doc",
    sourceLabel: "经验 · hindsight-deploy",
    sourceRef: "learn-doc/references/hindsight-deploy.md",
    bankId: null,
    triggers: ["更新 hindsight", "升级 hindsight", "hindsight", "补丁", "hooks.json"],
    checklist: [
      "从 ~/.gemini/config 同步 Antigravity 的 hooks.json 与 mcp_config.json",
      "重跑 strip-t3-instructions.sh 与 skip-t3-child-retain.sh",
    ],
    templatePrompt:
      "更新 hindsight 插件，完成后从 ~/.gemini/config 同步 Antigravity 的 hooks.json 和 mcp_config.json，并重跑 strip-t3-instructions.sh 与 skip-t3-child-retain.sh",
    updatedAt: "2026-12-03T11:50:00.000Z",
  },
  {
    id: "learn-doc:hindsight-deploy#2",
    docKey: "learn-doc:hindsight-deploy",
    sourceKind: "learn-doc",
    sourceLabel: "经验 · hindsight-deploy",
    sourceRef: "learn-doc/references/hindsight-deploy.md",
    bankId: null,
    triggers: ["hindsight", "补丁单测", "t3-child-filter"],
    checklist: ["跑离线单测 test-t3-child-filter.mjs"],
    templatePrompt: "验证 hindsight 本地补丁单测 test-t3-child-filter.mjs 并检查 diag.jsonl",
    updatedAt: "2026-12-03T11:45:00.000Z",
  },
];

function clearAutocompleteStorage() {
  try {
    window.localStorage.removeItem(PROMPT_AUTOCOMPLETE_ENABLED_STORAGE_KEY);
    window.localStorage.removeItem(PROMPT_AUTOCOMPLETE_KNOWLEDGE_ENABLED_STORAGE_KEY);
    window.localStorage.removeItem(PROMPT_AUTOCOMPLETE_REWRITE_ENABLED_STORAGE_KEY);
  } catch {
    // Ignore storage unavailability
  }
}

function resetAutocompleteStore(
  entries: readonly PromptHistoryEntryData[] = SAMPLE_ENTRIES,
  options: {
    readonly knowledgeCards?: readonly KnowledgeAutocompleteCardData[];
    readonly modelAvailable?: boolean;
    readonly projectCwd?: string | null;
  } = {},
) {
  clearAutocompleteStorage();
  const scopeKey = makeKnowledgeScopeKey("env-local", options.projectCwd ?? null);
  usePromptAutocompleteStore.setState({
    enabled: true,
    knowledgeEnabled: true,
    rewriteEnabled: true,
    entries,
    localRecorded: [],
    loadedEnvironmentId: "env-local",
    lastFetchedAt: Date.parse("2026-12-03T12:00:00.000Z"),
    revision: 1,
    status: "ready",
    knowledgeByScope: options.knowledgeCards
      ? {
          [scopeKey]: {
            cards: options.knowledgeCards,
            revision: 1,
            updatedAt: "2026-12-03T12:00:00.000Z",
            modelAvailable: options.modelAvailable ?? false,
            lastFetchedAt: Date.parse("2099-01-01T00:00:00.000Z"),
          },
        }
      : {},
    rewriteCache: {},
  });
  return {
    [Symbol.dispose]() {
      clearAutocompleteStorage();
      usePromptAutocompleteStore.setState({
        enabled: true,
        knowledgeEnabled: true,
        rewriteEnabled: true,
        entries: [],
        localRecorded: [],
        loadedEnvironmentId: null,
        lastFetchedAt: null,
        revision: 0,
        status: "idle",
        knowledgeByScope: {},
        rewriteCache: {},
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
  readonly isLocalWorkbenchEnv?: boolean;
  readonly currentProjectCwd?: string | null;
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
    currentProjectCwd: props.currentProjectCwd ?? null,
    isLocalWorkbenchEnv: props.isLocalWorkbenchEnv ?? false,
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
                  isRewriting={autocomplete.isRewriting}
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

  it("shows full arrow ghost preview for substring keyword match, guards ArrowRight, and replaces cleanly on Tab", async () => {
    using _store = resetAutocompleteStore();
    await using screen = await render(<PromptAutocompleteHarness initialPrompt="说明书" />);
    const editor = editorIn(screen.container);
    const depthBeforeFocus = undoDepth(editor.state);

    await act(async () => {
      editor.commands.focus("end");
    });

    await vi.waitFor(() => {
      const popup = document.querySelector("[data-prompt-autocomplete-popup='true']");
      expect(popup).not.toBeNull();
      expect(popup?.querySelector("mark")?.textContent).toBe("说明书");
      expect(popup?.textContent).toContain("实现时注意说明书问题");
      expect(
        screen.container.querySelector("[data-composer-inline-autocomplete-text]")?.textContent,
      ).toBe(" → 实现时注意说明书问题");
    });
    expect(serializeEditorDoc(editor.state.doc).value).toBe("说明书");
    expect(undoDepth(editor.state)).toBe(depthBeforeFocus);

    // ArrowRight must NOT accept whole-sentence arrow replacement previews
    await userEvent.keyboard("{ArrowRight}");
    expect(serializeEditorDoc(editor.state.doc).value).toBe("说明书");
    expect(
      screen.container.querySelector("[data-composer-inline-autocomplete-text]")?.textContent,
    ).toBe(" → 实现时注意说明书问题");

    await userEvent.keyboard("{Tab}");

    await vi.waitFor(() => {
      expect(serializeEditorDoc(editor.state.doc).value).toBe("实现时注意说明书问题");
      expect(screen.container.querySelector("[data-composer-inline-autocomplete]")).toBeNull();
      expect(document.querySelector("[data-prompt-autocomplete-popup='true']")).toBeNull();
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

  it("caps popup to 10 items with 5-row scrollable viewport and auto-scrolls on ArrowDown through items 6-10", async () => {
    const twelveEntries: PromptHistoryEntryData[] = Array.from({ length: 12 }, (_, idx) => ({
      text: `实现时检查第 ${String(idx + 1).padStart(2, "0")} 项边界条件`,
      kind: "full",
      count: 20 - idx,
      lastUsedAt: "2026-12-03T11:50:00.000Z",
      projectIds: ["proj-1"],
    }));
    using _store = resetAutocompleteStore(twelveEntries);
    await using screen = await render(<PromptAutocompleteHarness initialPrompt="实现时" />);
    const editor = editorIn(screen.container);

    await act(async () => {
      editor.commands.focus("end");
    });

    await vi.waitFor(() => {
      const popup = document.querySelector("[data-prompt-autocomplete-popup='true']");
      expect(popup).not.toBeNull();
      expect(popup?.querySelectorAll("[role='option']").length).toBe(10);
      expect(popup?.querySelector("[data-prompt-autocomplete-counter='true']")?.textContent).toBe(
        "1/10",
      );
    });

    const listbox = document.querySelector<HTMLElement>("[role='listbox']");
    expect(listbox).not.toBeNull();
    // 5-row max viewport height is 180px; 10 rows overflow and scroll cleanly.
    expect(listbox!.clientHeight).toBeLessThanOrEqual(184);
    expect(listbox!.scrollHeight).toBeGreaterThan(listbox!.clientHeight);

    // Move down 5 times -> lands on 6th item (index 5), scrolling listbox down
    for (let step = 0; step < 5; step += 1) {
      await userEvent.keyboard("{ArrowDown}");
    }

    await vi.waitFor(() => {
      expect(document.querySelector("[data-prompt-autocomplete-counter='true']")?.textContent).toBe(
        "6/10",
      );
      expect(listbox!.scrollTop).toBeGreaterThan(0);
    });

    const sixthOption = listbox!.querySelector<HTMLElement>(
      '[data-prompt-autocomplete-active="true"]',
    );
    expect(sixthOption).not.toBeNull();
    const listRect = listbox!.getBoundingClientRect();
    const activeRect = sixthOption!.getBoundingClientRect();
    expect(activeRect.bottom).toBeLessThanOrEqual(listRect.bottom + 2);
    expect(activeRect.top).toBeGreaterThanOrEqual(listRect.top - 2);

    // Continue down to 10/10 and wrap back to 1/10
    for (let step = 0; step < 4; step += 1) {
      await userEvent.keyboard("{ArrowDown}");
    }
    await vi.waitFor(() => {
      expect(document.querySelector("[data-prompt-autocomplete-counter='true']")?.textContent).toBe(
        "10/10",
      );
    });

    await userEvent.keyboard("{ArrowDown}");
    await vi.waitFor(() => {
      expect(document.querySelector("[data-prompt-autocomplete-counter='true']")?.textContent).toBe(
        "1/10",
      );
      expect(listbox!.scrollTop).toBe(0);
    });
  });

  it("shows full wrapping arrow ghost preview for knowledge card match, guards ArrowRight, and replaces cleanly on Tab without reopening", async () => {
    using _store = resetAutocompleteStore([], {
      knowledgeCards: SAMPLE_KNOWLEDGE_CARDS,
      modelAvailable: false,
    });
    await using screen = await render(<PromptAutocompleteHarness initialPrompt="更新 hidesight" />);
    const editor = editorIn(screen.container);
    const depthBeforeFocus = undoDepth(editor.state);

    await act(async () => {
      editor.commands.focus("end");
    });

    await vi.waitFor(() => {
      const popup = document.querySelector("[data-prompt-autocomplete-popup='true']");
      expect(popup).not.toBeNull();
      expect(popup?.textContent).toContain("经验 · hindsight-deploy");
      expect(popup?.textContent).toContain("strip-t3-instructions.sh");
      expect(
        screen.container.querySelector("[data-composer-inline-autocomplete-text]")?.textContent,
      ).toBe(` → ${SAMPLE_KNOWLEDGE_CARDS[0]!.templatePrompt}`);
    });

    // Ghost preview must be view-only, wrap cleanly without horizontal clipping, and preserve undo history
    expect(serializeEditorDoc(editor.state.doc).value).toBe("更新 hidesight");
    expect(undoDepth(editor.state)).toBe(depthBeforeFocus);
    const ghostWrapper = screen.container.querySelector<HTMLElement>(
      "[data-composer-inline-autocomplete]",
    );
    expect(ghostWrapper?.className).toContain("whitespace-pre-wrap");
    expect(ghostWrapper?.className).toContain("break-words");
    expect(ghostWrapper?.className).toContain("pointer-events-none");
    expect(ghostWrapper?.className).toContain("select-none");
    expect(editor.view.dom.scrollWidth).toBeLessThanOrEqual(editor.view.dom.clientWidth + 2);

    // ArrowRight must NOT accept arrow replacement preview
    await userEvent.keyboard("{ArrowRight}");
    expect(serializeEditorDoc(editor.state.doc).value).toBe("更新 hidesight");

    await userEvent.keyboard("{Tab}");

    await vi.waitFor(() => {
      expect(serializeEditorDoc(editor.state.doc).value).toBe(
        SAMPLE_KNOWLEDGE_CARDS[0]!.templatePrompt,
      );
      expect(screen.container.querySelector("[data-composer-inline-autocomplete]")).toBeNull();
      expect(document.querySelector("[data-prompt-autocomplete-popup='true']")).toBeNull();
    });
  });

  it("ranks top 2 strong prefixes -> 600ms rewrite + knowledge inside top 5 -> remaining prefixes & substrings, preserving active highlight without jump", async () => {
    const historyEntries: PromptHistoryEntryData[] = [
      {
        text: "更新 hindsight 前先备份 compose",
        kind: "full",
        count: 12,
        lastUsedAt: "2026-12-03T11:55:00.000Z",
        projectIds: ["proj-1"],
      },
      {
        text: "更新 hindsight 后核对服务健康",
        kind: "full",
        count: 10,
        lastUsedAt: "2026-12-03T11:50:00.000Z",
        projectIds: ["proj-1"],
      },
      {
        text: "更新 hindsight 顺便清理旧容器",
        kind: "full",
        count: 8,
        lastUsedAt: "2026-12-03T11:45:00.000Z",
        projectIds: ["proj-1"],
      },
      ...Array.from({ length: 6 }, (_, idx) => ({
        text: `运维记录：更新 hindsight 步骤 ${String(idx + 1)}`,
        kind: "full" as const,
        count: 6 - idx,
        lastUsedAt: "2026-12-03T11:20:00.000Z",
        projectIds: ["proj-1"],
      })),
    ];

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/prompt-autocomplete/rewrite")) {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              suggestions: [
                {
                  text: "更新 hindsight 插件并同步 hooks.json、mcp_config.json 与本地补丁脚本",
                  cardId: "learn-doc:hindsight-deploy#1",
                },
              ],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true, data: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    try {
      using _store = resetAutocompleteStore(historyEntries, {
        knowledgeCards: SAMPLE_KNOWLEDGE_CARDS,
        modelAvailable: true,
      });
      await using screen = await render(
        <PromptAutocompleteHarness initialPrompt="更新 hindsight" isLocalWorkbenchEnv />,
      );
      const editor = editorIn(screen.container);

      await act(async () => {
        editor.commands.focus("end");
      });

      // Immediately at 0ms: top 2 strong prefixes, then 2 knowledge cards inside top 5, then 3rd prefix & substrings
      await vi.waitFor(() => {
        const options = [...document.querySelectorAll<HTMLElement>("[role='option']")];
        expect(options.length).toBe(10);
        expect(options[0]?.dataset.promptAutocompleteTier).toBe("full-prefix");
        expect(options[1]?.dataset.promptAutocompleteTier).toBe("full-prefix");
        expect(options[2]?.dataset.promptAutocompleteTier).toBe("knowledge");
        expect(options[3]?.dataset.promptAutocompleteTier).toBe("knowledge");
        expect(options[4]?.dataset.promptAutocompleteTier).toBe("full-prefix");
        expect(options[5]?.dataset.promptAutocompleteTier).toBe("substring");
      });

      // Inline ghost suffix stays on top strong-prefix history item
      expect(
        screen.container.querySelector("[data-composer-inline-autocomplete-text]")?.textContent,
      ).toBe(" 前先备份 compose");

      // After 600ms pause, rewrite arrives right after top 2 strong prefixes and inside top 5 fold
      await vi.waitFor(
        () => {
          const options = [...document.querySelectorAll<HTMLElement>("[role='option']")];
          expect(options[0]?.dataset.promptAutocompleteTier).toBe("full-prefix");
          expect(options[1]?.dataset.promptAutocompleteTier).toBe("full-prefix");
          expect(options[2]?.dataset.promptAutocompleteTier).toBe("rewrite");
          expect(options[3]?.dataset.promptAutocompleteTier).toBe("knowledge");
          expect(options[4]?.dataset.promptAutocompleteTier).toBe("knowledge");
          expect(options[5]?.dataset.promptAutocompleteTier).toBe("full-prefix");
          expect(options[6]?.dataset.promptAutocompleteTier).toBe("substring");
        },
        { timeout: 2_500 },
      );

      // Anti-jump: active highlight remains on 1st strong-prefix history item & ghost text untouched
      expect(
        screen.container.querySelector("[data-composer-inline-autocomplete-text]")?.textContent,
      ).toBe(" 前先备份 compose");
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("preserves user-selected candidate by stable id when async rewrite arrives above it", async () => {
    let resolveRewrite!: (res: Response) => void;
    const rewriteRequested = new Promise<void>((resolve) => {
      vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/prompt-autocomplete/rewrite")) {
          resolve();
          return new Promise<Response>((res) => {
            resolveRewrite = res;
          });
        }
        return Promise.resolve(
          new Response(JSON.stringify({ ok: true, data: {} }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        );
      });
    });

    try {
      using _store = resetAutocompleteStore([], {
        knowledgeCards: SAMPLE_KNOWLEDGE_CARDS,
        modelAvailable: true,
      });
      await using screen = await render(
        <PromptAutocompleteHarness initialPrompt="更新 hidesight 顺便看单测" isLocalWorkbenchEnv />,
      );
      const editor = editorIn(screen.container);

      await act(async () => {
        editor.commands.focus("end");
      });

      let secondItemId = "";
      await vi.waitFor(() => {
        const options = [...document.querySelectorAll<HTMLElement>("[role='option']")];
        expect(options.length).toBe(2);
        secondItemId = options[1]?.dataset.promptAutocompleteItem ?? "";
        expect(secondItemId).not.toBe("");
      });

      // User manually selects the 2nd knowledge card before rewrite resolves
      await userEvent.keyboard("{ArrowDown}");
      await vi.waitFor(() => {
        const active = document.querySelector<HTMLElement>(
          '[data-prompt-autocomplete-active="true"]',
        );
        expect(active?.dataset.promptAutocompleteItem).toBe(secondItemId);
      });

      await rewriteRequested;
      resolveRewrite(
        new Response(
          JSON.stringify({
            ok: true,
            data: {
              suggestions: [
                {
                  text: "更新 hindsight 插件，同步配置并跑离线单测",
                  cardId: "learn-doc:hindsight-deploy#1",
                },
              ],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );

      // Rewrite appears at index 0, while active selection stays pinned on the user-selected card
      await vi.waitFor(() => {
        const options = [...document.querySelectorAll<HTMLElement>("[role='option']")];
        expect(options.length).toBe(3);
        expect(options[0]?.dataset.promptAutocompleteTier).toBe("rewrite");
        const active = document.querySelector<HTMLElement>(
          '[data-prompt-autocomplete-active="true"]',
        );
        expect(active?.dataset.promptAutocompleteItem).toBe(secondItemId);
        expect(options[2]?.dataset.promptAutocompleteActive).toBe("true");
      });
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("debounces 600ms rewrite, aborts in-flight request when user continues typing, and accepts resolved rewrite with Tab", async () => {
    const rewriteSignals: AbortSignal[] = [];
    let callCount = 0;

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/prompt-autocomplete/rewrite")) {
        callCount += 1;
        const signal = init?.signal;
        if (signal) rewriteSignals.push(signal);

        if (callCount === 1) {
          // Hold first request until aborted when user keeps typing
          return await new Promise<Response>((_resolve, reject) => {
            signal?.addEventListener(
              "abort",
              () => reject(new DOMException("Aborted", "AbortError")),
              { once: true },
            );
          });
        }

        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              suggestions: [
                {
                  text: "升级 hindsight 插件到 0.9.5，同步 hooks.json 与 mcp_config.json 并重跑补丁",
                  cardId: "learn-doc:hindsight-deploy#1",
                },
              ],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true, data: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    try {
      using _store = resetAutocompleteStore([], {
        knowledgeCards: SAMPLE_KNOWLEDGE_CARDS,
        modelAvailable: true,
      });
      await using screen = await render(
        <PromptAutocompleteHarness initialPrompt="升级 hidesight 到 0.9." isLocalWorkbenchEnv />,
      );
      const editor = editorIn(screen.container);

      await act(async () => {
        editor.commands.focus("end");
      });

      // Wait for first 600ms debounce to fire and show rewriting indicator
      await vi.waitFor(
        () => {
          expect(callCount).toBe(1);
          expect(
            document.querySelector("[data-prompt-autocomplete-rewriting='true']"),
          ).not.toBeNull();
        },
        { timeout: 2_000 },
      );

      // User continues typing "5" -> MUST abort first in-flight rewrite immediately
      await userEvent.keyboard("5");
      await vi.waitFor(() => {
        expect(rewriteSignals[0]?.aborted).toBe(true);
      });

      // After next 600ms pause -> second rewrite resolves and displays at top with full arrow ghost preview
      await vi.waitFor(
        () => {
          expect(callCount).toBe(2);
          const firstOption = document.querySelector<HTMLElement>("[role='option']");
          expect(firstOption?.dataset.promptAutocompleteTier).toBe("rewrite");
          expect(firstOption?.textContent).toContain("0.9.5");
          expect(
            screen.container.querySelector("[data-composer-inline-autocomplete-text]")?.textContent,
          ).toBe(" → 升级 hindsight 插件到 0.9.5，同步 hooks.json 与 mcp_config.json 并重跑补丁");
        },
        { timeout: 2_500 },
      );

      await userEvent.keyboard("{Tab}");
      await vi.waitFor(() => {
        expect(serializeEditorDoc(editor.state.doc).value).toBe(
          "升级 hindsight 插件到 0.9.5，同步 hooks.json 与 mcp_config.json 并重跑补丁",
        );
        expect(screen.container.querySelector("[data-composer-inline-autocomplete]")).toBeNull();
        expect(document.querySelector("[data-prompt-autocomplete-popup='true']")).toBeNull();
      });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("applies the two Settings sub-switches (经验与技能补全 / 停顿智能改写) immediately and persists to localStorage", async () => {
    let rewriteRequests = 0;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/prompt-autocomplete/rewrite")) {
        rewriteRequests += 1;
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              suggestions: [
                {
                  text: "更新 hindsight 插件并同步配置",
                  cardId: "learn-doc:hindsight-deploy#1",
                },
              ],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true, data: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    try {
      using _store = resetAutocompleteStore([], {
        knowledgeCards: SAMPLE_KNOWLEDGE_CARDS,
        modelAvailable: true,
      });
      await using screen = await render(
        <PromptAutocompleteHarness
          initialPrompt="更新 hidesight"
          showSettingsToggle
          isLocalWorkbenchEnv
        />,
      );
      const editor = editorIn(screen.container);

      const knowledgeToggle = page.getByRole("switch", { name: "经验与技能补全" });
      const rewriteToggle = page.getByRole("switch", { name: "停顿智能改写" });
      await expect.element(knowledgeToggle).toBeVisible();
      await expect.element(rewriteToggle).toBeVisible();

      // Turn off rewrite before focusing -> no rewrite request should be sent even after pausing
      await rewriteToggle.click();
      await vi.waitFor(() => {
        expect(usePromptAutocompleteStore.getState().rewriteEnabled).toBe(false);
        expect(window.localStorage.getItem(PROMPT_AUTOCOMPLETE_REWRITE_ENABLED_STORAGE_KEY)).toBe(
          "false",
        );
      });

      await act(async () => {
        editor.commands.focus("end");
      });

      await vi.waitFor(() => {
        expect(document.querySelector("[data-prompt-autocomplete-popup='true']")).not.toBeNull();
      });

      // Turn off knowledge -> popup disappears immediately because only knowledge cards matched
      await knowledgeToggle.click();
      await vi.waitFor(() => {
        expect(usePromptAutocompleteStore.getState().knowledgeEnabled).toBe(false);
        expect(window.localStorage.getItem(PROMPT_AUTOCOMPLETE_KNOWLEDGE_ENABLED_STORAGE_KEY)).toBe(
          "false",
        );
        expect(document.querySelector("[data-prompt-autocomplete-popup='true']")).toBeNull();
      });

      // Turning knowledge back on restores knowledge popup immediately
      await knowledgeToggle.click();
      await act(async () => {
        editor.commands.focus("end");
      });
      await vi.waitFor(() => {
        expect(document.querySelector("[data-prompt-autocomplete-popup='true']")).not.toBeNull();
      });
      expect(rewriteRequests).toBe(0);

      // Turning off master switch hides both indented sub-switches
      const masterToggle = page.getByRole("switch", { name: "提示词自动补全" });
      await masterToggle.click();
      await expect.element(knowledgeToggle).not.toBeInTheDocument();
      await expect.element(rewriteToggle).not.toBeInTheDocument();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("updates full inline ghost preview live on ArrowDown, ArrowUp, and mouse hover across all candidate tiers without mutating editor text", async () => {
    const rewriteText =
      "升级并更新 hindsight 插件，同步 hooks.json、mcp_config.json 并重跑补丁脚本";
    const historyEntries: PromptHistoryEntryData[] = [
      {
        text: "更新 hindsight 前先备份 compose",
        kind: "full",
        count: 10,
        lastUsedAt: "2026-12-03T11:55:00.000Z",
        projectIds: ["proj-1"],
      },
      {
        text: "运维记录：更新 hindsight 后检查容器健康",
        kind: "full",
        count: 6,
        lastUsedAt: "2026-12-03T11:30:00.000Z",
        projectIds: ["proj-1"],
      },
    ];

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/prompt-autocomplete/rewrite")) {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              suggestions: [
                {
                  text: rewriteText,
                  cardId: "learn-doc:hindsight-deploy#1",
                },
              ],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true, data: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    try {
      using _store = resetAutocompleteStore(historyEntries, {
        knowledgeCards: SAMPLE_KNOWLEDGE_CARDS,
        modelAvailable: true,
      });
      await using screen = await render(
        <PromptAutocompleteHarness initialPrompt="更新 hindsight" isLocalWorkbenchEnv />,
      );
      const editor = editorIn(screen.container);
      const depthBeforeFocus = undoDepth(editor.state);

      await act(async () => {
        editor.commands.focus("end");
      });

      // Wait for rewrite to settle: [0] full-prefix, [1] rewrite, [2] knowledge #1 (prefix), [3] knowledge #2 (arrow), [4] substring (arrow)
      await vi.waitFor(
        () => {
          const options = [...document.querySelectorAll<HTMLElement>("[role='option']")];
          expect(options.length).toBe(5);
          expect(options[0]?.dataset.promptAutocompleteTier).toBe("full-prefix");
          expect(options[1]?.dataset.promptAutocompleteTier).toBe("rewrite");
          expect(options[2]?.dataset.promptAutocompleteTier).toBe("knowledge");
          expect(options[3]?.dataset.promptAutocompleteTier).toBe("knowledge");
          expect(options[4]?.dataset.promptAutocompleteTier).toBe("substring");
        },
        { timeout: 2_500 },
      );

      expect(
        screen.container.querySelector("[data-composer-inline-autocomplete-text]")?.textContent,
      ).toBe(" 前先备份 compose");

      // ArrowDown -> rewrite (non-prefix -> arrow full preview)
      await userEvent.keyboard("{ArrowDown}");
      await vi.waitFor(() => {
        expect(
          screen.container.querySelector("[data-composer-inline-autocomplete-text]")?.textContent,
        ).toBe(` → ${rewriteText}`);
      });
      expect(serializeEditorDoc(editor.state.doc).value).toBe("更新 hindsight");
      expect(undoDepth(editor.state)).toBe(depthBeforeFocus);

      // ArrowRight must NOT accept rewrite arrow preview
      await userEvent.keyboard("{ArrowRight}");
      expect(serializeEditorDoc(editor.state.doc).value).toBe("更新 hindsight");

      // ArrowDown -> knowledge #1 (starts with typed "更新 hindsight" -> pure prefix continuation without arrow)
      await userEvent.keyboard("{ArrowDown}");
      const expectedKnowledgePrefixSuffix = SAMPLE_KNOWLEDGE_CARDS[0]!.templatePrompt.slice(
        "更新 hindsight".length,
      );
      await vi.waitFor(() => {
        expect(
          screen.container.querySelector("[data-composer-inline-autocomplete-text]")?.textContent,
        ).toBe(expectedKnowledgePrefixSuffix);
      });

      // ArrowDown -> knowledge #2 (non-prefix -> arrow full preview)
      await userEvent.keyboard("{ArrowDown}");
      await vi.waitFor(() => {
        expect(
          screen.container.querySelector("[data-composer-inline-autocomplete-text]")?.textContent,
        ).toBe(` → ${SAMPLE_KNOWLEDGE_CARDS[1]!.templatePrompt}`);
      });

      // ArrowRight must NOT accept knowledge arrow preview
      await userEvent.keyboard("{ArrowRight}");
      expect(serializeEditorDoc(editor.state.doc).value).toBe("更新 hindsight");

      // ArrowUp -> back to knowledge #1 prefix suffix
      await userEvent.keyboard("{ArrowUp}");
      await vi.waitFor(() => {
        expect(
          screen.container.querySelector("[data-composer-inline-autocomplete-text]")?.textContent,
        ).toBe(expectedKnowledgePrefixSuffix);
      });

      // Hover over substring option -> switches ghost preview immediately without modifying doc
      const substringOption = page.getByRole("option", {
        name: /运维记录：更新 hindsight 后检查容器健康/,
      });
      await userEvent.hover(substringOption);
      await vi.waitFor(() => {
        expect(
          screen.container.querySelector("[data-composer-inline-autocomplete-text]")?.textContent,
        ).toBe(" → 运维记录：更新 hindsight 后检查容器健康");
      });
      expect(serializeEditorDoc(editor.state.doc).value).toBe("更新 hindsight");
      expect(undoDepth(editor.state)).toBe(depthBeforeFocus);

      // Click rewrite option -> replaces text cleanly (no " → ") and closes popup + ghost
      const rewriteOption = page.getByRole("option", { name: new RegExp(rewriteText) });
      await rewriteOption.click();
      await vi.waitFor(() => {
        expect(serializeEditorDoc(editor.state.doc).value).toBe(rewriteText);
        expect(screen.container.querySelector("[data-composer-inline-autocomplete]")).toBeNull();
        expect(document.querySelector("[data-prompt-autocomplete-popup='true']")).toBeNull();
      });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("suppresses nested re-open and 600ms rewrite after accepting a multi-trigger sentence, allows clean Enter submit, and re-activates on further typing", async () => {
    let rewriteRequestCount = 0;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/prompt-autocomplete/rewrite")) {
        rewriteRequestCount += 1;
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              suggestions: [
                {
                  text: "更新 hindsight 插件并同步配置与补丁单测",
                  cardId: "learn-doc:hindsight-deploy#1",
                },
              ],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true, data: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    try {
      using _store = resetAutocompleteStore([], {
        knowledgeCards: SAMPLE_KNOWLEDGE_CARDS,
        modelAvailable: true,
      });
      const onSubmit = vi.fn();
      await using screen = await render(
        <PromptAutocompleteHarness
          initialPrompt="更新 hidesight"
          onSubmit={onSubmit}
          isLocalWorkbenchEnv
        />,
      );
      const editor = editorIn(screen.container);

      await act(async () => {
        editor.commands.focus("end");
      });

      // Immediately shows 0ms knowledge cards + full arrow ghost preview
      await vi.waitFor(() => {
        expect(document.querySelectorAll("[role='option']").length).toBe(2);
        expect(
          screen.container.querySelector("[data-composer-inline-autocomplete-text]")?.textContent,
        ).toBe(` → ${SAMPLE_KNOWLEDGE_CARDS[0]!.templatePrompt}`);
      });

      const requestsBeforeAccept = rewriteRequestCount;

      {
        using _timers = fakeTimers();
        // Accept long knowledge template (which contains multiple triggers: hindsight, hooks.json, 补丁)
        await userEvent.keyboard("{Tab}");

        await vi.waitFor(() => {
          expect(serializeEditorDoc(editor.state.doc).value).toBe(
            SAMPLE_KNOWLEDGE_CARDS[0]!.templatePrompt,
          );
          expect(document.querySelector("[data-prompt-autocomplete-popup='true']")).toBeNull();
          expect(screen.container.querySelector("[data-composer-inline-autocomplete]")).toBeNull();
        });

        // Advance past the 600ms rewrite debounce: popup must stay closed and no new rewrite request may fire
        await act(async () => {
          await vi.advanceTimersByTimeAsync(800);
        });
        expect(document.querySelector("[data-prompt-autocomplete-popup='true']")).toBeNull();
        expect(screen.container.querySelector("[data-composer-inline-autocomplete]")).toBeNull();
        expect(rewriteRequestCount).toBe(requestsBeforeAccept);
      }

      // Enter submits the replaced sentence cleanly with zero interference
      await userEvent.keyboard("{Enter}");
      await vi.waitFor(() => {
        expect(onSubmit).toHaveBeenCalledTimes(1);
        expect(onSubmit).toHaveBeenCalledWith(SAMPLE_KNOWLEDGE_CARDS[0]!.templatePrompt);
      });

      // Typing further text changes the snapshot and naturally re-activates autocomplete
      await userEvent.keyboard("，补丁单测");
      await vi.waitFor(() => {
        expect(document.querySelector("[data-prompt-autocomplete-popup='true']")).not.toBeNull();
        expect(
          screen.container.querySelector("[data-composer-inline-autocomplete-text]")?.textContent,
        ).toBe(` → ${SAMPLE_KNOWLEDGE_CARDS[0]!.templatePrompt}`);
      });

      // And after pausing again, rewrite naturally re-engages for the newly edited prompt
      await vi.waitFor(
        () => {
          expect(rewriteRequestCount).toBe(requestsBeforeAccept + 1);
          expect(
            screen.container.querySelector("[data-composer-inline-autocomplete-text]")?.textContent,
          ).toBe(" → 更新 hindsight 插件并同步配置与补丁单测");
        },
        { timeout: 2_500 },
      );
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
