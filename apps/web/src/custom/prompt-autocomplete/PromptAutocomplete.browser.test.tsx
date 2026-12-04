import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import type { Editor } from "@tiptap/core";
import { type CSSProperties, useRef, useState } from "react";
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
import type { ProjectCustomPageSummaryData } from "../hindsight-project/api";
import { ComposerMemoryBar } from "../memory-assist/ComposerMemoryBar";
import { DEFAULT_MEMORY_PREFS, useMemoryAssistStore } from "../memory-assist/memoryAssistStore";
import type { PromptHistoryEntryData } from "../workbench/api";
import { PromptAutocompletePopup } from "./PromptAutocompletePopup";
import { PromptAutocompleteSettingsRow } from "./PromptAutocompleteSettingsRow";
import { PromptAutocompleteTriggerButton } from "./PromptAutocompleteTriggerButton";
import {
  PROMPT_AUTOCOMPLETE_ENABLED_STORAGE_KEY,
  PROMPT_AUTOCOMPLETE_PAGES_ENABLED_STORAGE_KEY,
  makePagesScopeKey,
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

const SAMPLE_CUSTOM_PAGES: readonly ProjectCustomPageSummaryData[] = [
  {
    id: "kp-page-1",
    mentalModelId: "mm-1",
    name: "页面与交互实现规范",
    parentId: null,
    folderPath: "",
    sourceQuery: "总结前端规范",
    consultScenario: "涉及前端页面、弹窗或样式改动",
    tags: [],
    isStale: false,
    lastRefreshedAt: "2026-12-04T10:00:00Z",
    lastRefreshFailedAt: null,
    refreshCron: "15 * * * *",
  },
  {
    id: "kp-page-2",
    mentalModelId: "mm-2",
    name: "弹窗焦点约定",
    parentId: "kf-ui",
    folderPath: "前端规范/弹窗",
    sourceQuery: "总结弹窗 Esc 与焦点处理",
    consultScenario: "涉及弹窗叠层交互",
    tags: ["ui"],
    isStale: false,
    lastRefreshedAt: "2026-12-04T10:05:00Z",
    lastRefreshFailedAt: null,
    refreshCron: "25 * * * *",
  },
];

function clearAutocompleteStorage() {
  try {
    window.localStorage.removeItem(PROMPT_AUTOCOMPLETE_ENABLED_STORAGE_KEY);
    window.localStorage.removeItem(PROMPT_AUTOCOMPLETE_PAGES_ENABLED_STORAGE_KEY);
  } catch {
    // Ignore storage unavailability
  }
}

function resetStores(
  entries: readonly PromptHistoryEntryData[] = SAMPLE_ENTRIES,
  options: {
    readonly pages?: readonly ProjectCustomPageSummaryData[];
    readonly bankId?: string | null;
    readonly projectCwd?: string | null;
    readonly pagesEnabled?: boolean;
  } = {},
) {
  clearAutocompleteStorage();
  const projectCwd = options.projectCwd ?? "/work/agent";
  const scopeKey = makePagesScopeKey("env-local", projectCwd);
  useMemoryAssistStore.setState({
    prefs: DEFAULT_MEMORY_PREFS,
    banks: [],
    banksStatus: "idle",
    banksError: null,
    suggestedBankId: null,
    lastProjectCwd: null,
    selectedByDraft: {},
    reflectByDraft: {},
  });
  usePromptAutocompleteStore.setState({
    enabled: true,
    pagesEnabled: options.pagesEnabled ?? true,
    entries,
    localRecorded: [],
    loadedEnvironmentId: "env-local",
    lastFetchedAt: Date.parse("2026-12-03T12:00:00.000Z"),
    revision: 1,
    status: "ready",
    pagesByScope:
      options.pages !== undefined
        ? {
            [scopeKey]: {
              bankId: options.bankId ?? "主工作区",
              pages: options.pages,
              lastFetchedAt: Date.parse("2099-01-01T00:00:00.000Z"),
            },
          }
        : {},
    pagesVersion: 0,
  });

  return {
    [Symbol.dispose]() {
      clearAutocompleteStorage();
      usePromptAutocompleteStore.setState({
        enabled: true,
        pagesEnabled: true,
        entries: [],
        localRecorded: [],
        loadedEnvironmentId: null,
        lastFetchedAt: null,
        revision: 0,
        status: "idle",
        pagesByScope: {},
        pagesVersion: 0,
      });
      useMemoryAssistStore.setState({
        prefs: DEFAULT_MEMORY_PREFS,
        banks: [],
        banksStatus: "idle",
        banksError: null,
        suggestedBankId: null,
        lastProjectCwd: null,
        selectedByDraft: {},
        reflectByDraft: {},
      });
    },
  };
}

function PromptAutocompleteHarness({
  onSubmit,
  projectCwd = "/work/agent",
}: {
  readonly onSubmit?: (prompt: string) => void;
  readonly projectCwd?: string | null;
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
    draftKey: "draft-autocomplete-test",
    environmentId: "env-local",
    currentProjectId: "proj-1",
    currentProjectCwd: projectCwd,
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
          <ComposerMemoryBar draftKey="draft-autocomplete-test" environmentId="env-local" enabled />
          <div ref={setMenuAnchor} className="relative px-4 pt-4 pb-2">
            {autocomplete.popupOpen ? (
              <ComposerCommandMenuLayer anchor={menuAnchor}>
                <PromptAutocompletePopup
                  listId="test-prompt-autocomplete"
                  tabs={autocomplete.tabs}
                  activeTab={autocomplete.activeTab}
                  candidates={autocomplete.candidates}
                  activeIndex={autocomplete.activeIndex}
                  onSelectTab={autocomplete.selectTab}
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
              disabled={
                prompt.trimStart().startsWith("/") ||
                (prompt.trim().length === 0 && !autocomplete.pagesEnabled)
              }
              active={autocomplete.popupOpen}
              onTrigger={autocomplete.triggerManual}
            />
          </div>
        </div>
      </div>
    </SharedTooltipProvider>
  );
}

describe("PromptAutocomplete 2-tab (历史 + 知识页) UI", () => {
  it("triggers on double-space with 2 tabs, shows inline ghost only on history, and accepts history via Tab", async () => {
    using _stores = resetStores(SAMPLE_ENTRIES, { pages: SAMPLE_CUSTOM_PAGES });
    await using _screen = await render(<PromptAutocompleteHarness />);

    const editor = page.getByRole("textbox", { name: "测试提示词输入" });
    await userEvent.click(editor);
    await userEvent.type(editor, "实现时");

    expect(document.querySelector('[data-prompt-autocomplete-popup="true"]')).toBeNull();

    // Double space triggers 2-tab popup
    await userEvent.type(editor, "  ");
    await vi.waitFor(() => {
      const popup = document.querySelector('[data-prompt-autocomplete-popup="true"]');
      expect(popup).not.toBeNull();
      expect(popup?.getAttribute("data-prompt-autocomplete-active-tab")).toBe("history");
      const tabs = [...(popup?.querySelectorAll<HTMLElement>('[role="tab"]') ?? [])];
      expect(tabs.map((tab) => tab.dataset.promptAutocompleteTab)).toEqual(["history", "page"]);
    });

    // Inline ghost suffix is visible on history tab
    expect(document.querySelector('[data-composer-inline-autocomplete="true"]')).not.toBeNull();

    // Tab accepts into composer
    await userEvent.keyboard("{Tab}");
    await vi.waitFor(() => {
      expect(document.querySelector('[data-prompt-autocomplete-popup="true"]')).toBeNull();
      expect(editor.element().textContent).toBe("实现时注意说明书问题");
    });
  });

  it("opens 知识页 tab on empty composer via Ctrl+Space, displays nested folder pages with folderPath, attaches/detaches chips without modifying prompt text, and hides inline ghost", async () => {
    using _stores = resetStores(SAMPLE_ENTRIES, { pages: SAMPLE_CUSTOM_PAGES });
    await using _screen = await render(<PromptAutocompleteHarness />);

    const editor = page.getByRole("textbox", { name: "测试提示词输入" });
    await userEvent.click(editor);

    // Ctrl+Space on empty composer opens directly on 知识页 tab listing all custom pages
    await userEvent.keyboard("{Control>} {/Control}");
    await vi.waitFor(() => {
      const popup = document.querySelector('[data-prompt-autocomplete-popup="true"]');
      expect(popup).not.toBeNull();
      expect(popup?.getAttribute("data-prompt-autocomplete-active-tab")).toBe("page");
    });

    // Inline ghost must NEVER appear on 知识页 tab
    expect(document.querySelector('[data-composer-inline-autocomplete="true"]')).toBeNull();

    // Both root and nested folder custom pages are visible, with nested folderPath badge
    await expect.element(page.getByText("页面与交互实现规范")).toBeVisible();
    await expect.element(page.getByText("弹窗焦点约定")).toBeVisible();
    expect(
      document.querySelector('[data-prompt-autocomplete-folder="前端规范/弹窗"]'),
    ).not.toBeNull();

    // Clicking nested page attaches chip in ComposerMemoryBar without changing composer text
    await userEvent.click(page.getByRole("option", { name: /弹窗焦点约定/ }));
    expect(editor.element().textContent).toBe("");
    expect(
      useMemoryAssistStore.getState().getSelectedItems("draft-autocomplete-test"),
    ).toHaveLength(1);
    expect(document.querySelector('[data-memory-chip-kind="page"]')).not.toBeNull();
    expect(document.querySelector('[data-prompt-autocomplete-attached="true"]')).not.toBeNull();

    // Clicking again detaches the chip
    await userEvent.click(page.getByRole("option", { name: /弹窗焦点约定/ }));
    expect(
      useMemoryAssistStore.getState().getSelectedItems("draft-autocomplete-test"),
    ).toHaveLength(0);
    expect(document.querySelector('[data-prompt-autocomplete-attached="true"]')).toBeNull();
  });

  it("accepts active candidate on Enter without submitting, toggles page chip on Enter on 知识页 tab, and submits on Enter when empty or after Escape", async () => {
    using _stores = resetStores(SAMPLE_ENTRIES, { pages: SAMPLE_CUSTOM_PAGES });
    const submitted: string[] = [];
    await using _screen = await render(
      <PromptAutocompleteHarness onSubmit={(value) => submitted.push(value)} />,
    );

    const editor = page.getByRole("textbox", { name: "测试提示词输入" });
    await userEvent.click(editor);
    await userEvent.type(editor, "实现时");
    await userEvent.keyboard("{Control>} {/Control}");
    await vi.waitFor(() => {
      expect(document.querySelector('[data-prompt-autocomplete-popup="true"]')).not.toBeNull();
    });

    // Enter with active history candidates accepts highlighted item instead of submitting
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => {
      expect(document.querySelector('[data-prompt-autocomplete-popup="true"]')).toBeNull();
      expect(editor.element().textContent).toBe("实现时注意说明书问题");
    });
    expect(submitted).toEqual([]);

    // Reopen on empty history (no matches for current text) -> Enter submits normally
    await userEvent.type(editor, "无匹配尾部");
    await userEvent.keyboard("{Control>} {/Control}");
    await vi.waitFor(() => {
      expect(document.querySelector('[data-prompt-autocomplete-empty="true"]')).not.toBeNull();
    });
    await userEvent.keyboard("{Enter}");
    expect(submitted).toEqual(["实现时注意说明书问题无匹配尾部"]);
    await vi.waitFor(() => {
      expect(document.querySelector('[data-prompt-autocomplete-popup="true"]')).toBeNull();
    });

    // Open popup with candidates, dismiss via Escape, then Enter submits normally
    await userEvent.keyboard("{Control>}a{/Control}{Backspace}");
    await userEvent.type(editor, "实现时");
    await userEvent.keyboard("{Control>} {/Control}");
    await vi.waitFor(() => {
      expect(document.querySelector('[data-prompt-autocomplete-popup="true"]')).not.toBeNull();
    });
    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => {
      expect(document.querySelector('[data-prompt-autocomplete-popup="true"]')).toBeNull();
    });
    await userEvent.keyboard("{Enter}");
    expect(submitted).toEqual(["实现时注意说明书问题无匹配尾部", "实现时"]);

    // On 知识页 tab, Enter toggles the highlighted page chip without submitting or changing prompt text
    await userEvent.keyboard("{Control>} {/Control}");
    await vi.waitFor(() => {
      expect(document.querySelector('[data-prompt-autocomplete-popup="true"]')).not.toBeNull();
    });
    await userEvent.keyboard("{ArrowRight}");
    await vi.waitFor(() => {
      const popup = document.querySelector('[data-prompt-autocomplete-popup="true"]');
      expect(popup?.getAttribute("data-prompt-autocomplete-active-tab")).toBe("page");
    });
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => {
      expect(
        useMemoryAssistStore.getState().getSelectedItems("draft-autocomplete-test"),
      ).toHaveLength(1);
    });
    expect(submitted).toEqual(["实现时注意说明书问题无匹配尾部", "实现时"]);
    expect(editor.element().textContent).toBe("实现时");

    // Pressing Enter again detaches the chip without submitting
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => {
      expect(
        useMemoryAssistStore.getState().getSelectedItems("draft-autocomplete-test"),
      ).toHaveLength(0);
    });
    expect(submitted).toEqual(["实现时注意说明书问题无匹配尾部", "实现时"]);
  });

  it("renders only main switch and 知识页 sub-switch in settings and tolerates legacy localStorage keys", async () => {
    using _stores = resetStores(SAMPLE_ENTRIES, { pages: [] });
    window.localStorage.setItem("t3code:workbench:prompt-autocomplete-recall-enabled-v1", "false");
    window.localStorage.setItem("t3code:workbench:prompt-autocomplete-rewrite-enabled-v1", "false");
    window.localStorage.setItem(
      "t3code:workbench:prompt-autocomplete-knowledge-enabled-v1",
      "false",
    );

    await using _screen = await render(<PromptAutocompleteSettingsRow />);

    const mainSwitch = page.getByRole("switch", { name: "提示词补全" });
    const pagesSwitch = page.getByRole("switch", { name: "知识页" });
    await expect.element(mainSwitch).toBeChecked();
    await expect.element(pagesSwitch).toBeChecked();

    await expect.element(page.getByRole("switch", { name: "技能" })).not.toBeInTheDocument();
    await expect.element(page.getByRole("switch", { name: "记忆召回" })).not.toBeInTheDocument();
    await expect.element(page.getByRole("switch", { name: "智能改写" })).not.toBeInTheDocument();

    await userEvent.click(pagesSwitch);
    await expect.element(pagesSwitch).not.toBeChecked();
    expect(usePromptAutocompleteStore.getState().pagesEnabled).toBe(false);

    await userEvent.click(mainSwitch);
    await expect.element(mainSwitch).not.toBeChecked();
    await expect.element(page.getByRole("switch", { name: "知识页" })).not.toBeInTheDocument();
  });
});
