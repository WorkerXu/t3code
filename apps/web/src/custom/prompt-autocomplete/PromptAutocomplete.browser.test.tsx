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
import { PromptAutocompleteTriggerButton } from "./PromptAutocompleteTriggerButton";
import {
  makeKnowledgeScopeKey,
  PROMPT_AUTOCOMPLETE_ENABLED_STORAGE_KEY,
  PROMPT_AUTOCOMPLETE_KNOWLEDGE_ENABLED_STORAGE_KEY,
  PROMPT_AUTOCOMPLETE_RECALL_ENABLED_STORAGE_KEY,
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
  {
    id: "hindsight-page:coding-agent::t3code:conventions#1",
    docKey: "hindsight-page:coding-agent::t3code:conventions",
    sourceKind: "hindsight-page",
    sourceLabel: "知识页 · Conventions",
    sourceRef: "Conventions",
    bankId: "coding-agent::t3code",
    triggers: ["hindsight", "conventions", "项目规范"],
    checklist: ["提交前运行 vp fmt --check 与 vp lint"],
    templatePrompt: "按项目 Conventions 规范检查 hindsight 改动并跑 vp fmt 与 vp lint",
    updatedAt: "2026-12-03T11:40:00.000Z",
  },
  {
    id: "skill:hindsight-ops#1",
    docKey: "skill:hindsight-ops",
    sourceKind: "skill",
    sourceLabel: "技能 · hindsight-ops",
    sourceRef: "skills/hindsight-ops/SKILL.md",
    bankId: null,
    triggers: ["hindsight", "升级 hindsight", "hidesight"],
    checklist: ["应被前端过滤掉的非 learn-doc 普通技能"],
    templatePrompt: "普通技能卡片不应出现在 learn-doc 独占的技能 Tab 中",
    updatedAt: "2026-12-03T11:44:00.000Z",
  },
];

function clearAutocompleteStorage() {
  try {
    window.localStorage.removeItem(PROMPT_AUTOCOMPLETE_ENABLED_STORAGE_KEY);
    window.localStorage.removeItem(PROMPT_AUTOCOMPLETE_KNOWLEDGE_ENABLED_STORAGE_KEY);
    window.localStorage.removeItem(PROMPT_AUTOCOMPLETE_RECALL_ENABLED_STORAGE_KEY);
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
    readonly recallEnabled?: boolean;
    readonly knowledgeEnabled?: boolean;
    readonly rewriteEnabled?: boolean;
  } = {},
) {
  clearAutocompleteStorage();
  const scopeKey = makeKnowledgeScopeKey("env-local", options.projectCwd ?? null);
  usePromptAutocompleteStore.setState({
    enabled: true,
    knowledgeEnabled: options.knowledgeEnabled ?? true,
    recallEnabled: options.recallEnabled ?? true,
    rewriteEnabled: options.rewriteEnabled ?? true,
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
        recallEnabled: true,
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

async function focusEditorEnd(editor: Editor): Promise<void> {
  await act(async () => {
    editor.commands.setTextSelection(editor.state.doc.content.size);
    editor.view.focus();
  });
  await vi.waitFor(() => {
    expect(editor.view.hasFocus()).toBe(true);
  });
}

function PromptAutocompleteHarness(props: {
  readonly initialPrompt?: string;
  readonly onSubmit?: (prompt: string) => void;
  readonly showSettingsToggle?: boolean;
  readonly showTriggerButton?: boolean;
  readonly isLocalWorkbenchEnv?: boolean;
  readonly currentProjectId?: string | null;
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

  const applyPromptReplacement = (
    rangeStart: number,
    rangeEnd: number,
    replacement: string,
    options?: {
      readonly expandedCursorAfterReplace?: number;
      readonly focusEditorAfterReplace?: boolean;
    },
  ) => {
    const next = replaceTextRange(promptRef.current, rangeStart, rangeEnd, replacement);
    const nextCursor = collapseExpandedComposerCursor(
      next.text,
      options?.expandedCursorAfterReplace ?? next.cursor,
      false,
    );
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
    currentProjectId: props.currentProjectId === undefined ? "proj-1" : props.currentProjectId,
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
                  tabs={autocomplete.tabs}
                  activeTab={autocomplete.activeTab}
                  candidates={autocomplete.candidates}
                  activeIndex={autocomplete.activeIndex}
                  isRewriting={autocomplete.isRewriting}
                  isTabLoading={autocomplete.isTabLoading}
                  onSelectTab={autocomplete.selectTab}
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
              onChange={(
                nextValue,
                nextCursor,
                nextExpandedCursor,
                _cursorAdjacent,
                _contextIds,
                textChanged,
                fromHistory,
              ) => {
                promptRef.current = nextValue;
                setPrompt(nextValue);
                setCursor(nextCursor);
                autocomplete.handlePromptChange(
                  nextValue,
                  nextExpandedCursor,
                  textChanged,
                  fromHistory ?? false,
                );
              }}
              onVisibleSelectionChange={autocomplete.syncEditorCursorState}
              onCompositionChange={autocomplete.onCompositionChange}
              onFocusChange={autocomplete.onFocusChange}
              onCommandKeyDown={onCommandKeyDown}
              onPaste={() => {}}
            />
            {props.showTriggerButton ? (
              <div className="mt-2 flex items-center gap-1">
                <PromptAutocompleteTriggerButton
                  visible={autocomplete.enabled && (props.isLocalWorkbenchEnv ?? true)}
                  disabled={
                    composerMenuOpen ||
                    prompt.trim().length === 0 ||
                    prompt.trimStart().startsWith("/")
                  }
                  active={autocomplete.popupOpen}
                  onTrigger={autocomplete.triggerManual}
                />
              </div>
            ) : null}
          </div>
        </form>
        {props.showSettingsToggle ? <PromptAutocompleteSettingsRow /> : null}
      </div>
    </SharedTooltipProvider>
  );
}

describe("PromptAutocomplete browser integration", () => {
  it("stays silent on single space, strips double-space trigger cleanly, shows 3-tab popup with inline ghost, and accepts on Tab", async () => {
    using _store = resetAutocompleteStore();
    await using screen = await render(<PromptAutocompleteHarness initialPrompt="实现时" />);
    const editor = editorIn(screen.container);

    await focusEditorEnd(editor);

    // Never auto-opens on focus or normal typing
    expect(document.querySelector("[data-prompt-autocomplete-popup='true']")).toBeNull();
    expect(screen.container.querySelector("[data-composer-inline-autocomplete]")).toBeNull();

    // Typing 1 space between words stays quiet
    await userEvent.keyboard(" ");
    expect(serializeEditorDoc(editor.state.doc).value).toBe("实现时 ");
    expect(document.querySelector("[data-prompt-autocomplete-popup='true']")).toBeNull();

    // 2nd space strips the 2 spaces and opens popup on 历史 tab with ghost text
    await userEvent.keyboard(" ");

    await vi.waitFor(() => {
      expect(serializeEditorDoc(editor.state.doc).value).toBe("实现时");
      const popup = document.querySelector("[data-prompt-autocomplete-popup='true']");
      expect(popup).not.toBeNull();
      expect(popup?.getAttribute("data-prompt-autocomplete-active-tab")).toBe("history");
      const tabs = [...(popup?.querySelectorAll<HTMLElement>("[role='tab']") ?? [])];
      expect(tabs.map((tab) => tab.dataset.promptAutocompleteTab)).toEqual([
        "history",
        "recall",
        "skill",
      ]);
      // No bottom instructional toolbar; minimal key hint lives on the top header right
      expect(popup?.textContent).not.toContain("补全");
      expect(popup?.textContent).not.toContain("分类");
      expect(popup?.textContent).not.toContain("切换");
      expect(popup?.textContent).not.toContain("关闭");
      expect(popup?.querySelector("[data-prompt-autocomplete-key-hint='true']")?.textContent).toBe(
        "←→ · Tab · Esc",
      );
      // No redundant per-row Tab keycap inside candidate rows
      expect(popup?.querySelectorAll("[role='option'] kbd").length).toBe(0);
      expect(
        popup?.querySelector("[data-prompt-autocomplete-tab-count='history']")?.textContent,
      ).toBe("3");
      expect(
        screen.container.querySelector("[data-composer-inline-autocomplete-text]")?.textContent,
      ).toBe("注意说明书问题");
    });

    // Tab accepts cleanly without reopening or leaving trailing spaces
    await userEvent.keyboard("{Tab}");

    await vi.waitFor(() => {
      expect(serializeEditorDoc(editor.state.doc).value).toBe("实现时注意说明书问题");
      expect(screen.container.querySelector("[data-composer-inline-autocomplete]")).toBeNull();
      expect(document.querySelector("[data-prompt-autocomplete-popup='true']")).toBeNull();
    });
  });

  it("blocks double-space trigger on line-1/line-2 indentation, pasted double spaces, and a 3rd consecutive space, while allowing double-space after text on line 2", async () => {
    using _store = resetAutocompleteStore();
    await using screen = await render(<PromptAutocompleteHarness initialPrompt="" />);
    const editor = editorIn(screen.container);

    await focusEditorEnd(editor);

    // 1. Line-1 leading 2-space indentation must NOT trigger
    await userEvent.keyboard("  ");
    expect(serializeEditorDoc(editor.state.doc).value).toBe("  ");
    expect(document.querySelector("[data-prompt-autocomplete-popup='true']")).toBeNull();

    // 2. Pasting text with 2 consecutive spaces must NOT trigger, and typing a 3rd space must NOT trigger
    await act(async () => {
      editor.commands.clearContent(true);
      editor.commands.focus("end");
      editor.commands.insertContent({ type: "text", text: "实现时  " });
    });
    await focusEditorEnd(editor);
    expect(serializeEditorDoc(editor.state.doc).value).toBe("实现时  ");
    expect(document.querySelector("[data-prompt-autocomplete-popup='true']")).toBeNull();

    await userEvent.keyboard(" ");
    expect(serializeEditorDoc(editor.state.doc).value).toBe("实现时   ");
    expect(document.querySelector("[data-prompt-autocomplete-popup='true']")).toBeNull();

    // 3. Line-2 leading 2-space indentation (after Shift+Enter) must NOT trigger
    await act(async () => {
      editor.commands.setContent("第一行");
    });
    await focusEditorEnd(editor);
    await userEvent.keyboard("{Shift>}{Enter}{/Shift}  ");
    expect(serializeEditorDoc(editor.state.doc).value).toBe("第一行\n  ");
    expect(document.querySelector("[data-prompt-autocomplete-popup='true']")).toBeNull();

    // 4. Typing text on line 2 followed by double-space DOES trigger and strips the 2 spaces
    await userEvent.keyboard("实现时  ");
    await vi.waitFor(() => {
      expect(serializeEditorDoc(editor.state.doc).value).toBe("第一行\n  实现时");
      expect(document.querySelector("[data-prompt-autocomplete-popup='true']")).not.toBeNull();
    });
  });

  it("opens via Ctrl+Space and toolbar button, dismisses on Escape without spaces, and submits cleanly on Enter", async () => {
    using _store = resetAutocompleteStore();
    const onSubmit = vi.fn();
    await using screen = await render(
      <PromptAutocompleteHarness
        initialPrompt="实现时"
        onSubmit={onSubmit}
        showTriggerButton
        isLocalWorkbenchEnv
      />,
    );
    const editor = editorIn(screen.container);

    await focusEditorEnd(editor);

    // Ctrl+Space opens popup
    await userEvent.keyboard("{Control>} {/Control}");
    await vi.waitFor(() => {
      expect(document.querySelector("[data-prompt-autocomplete-popup='true']")).not.toBeNull();
    });

    // Escape closes popup
    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => {
      expect(document.querySelector("[data-prompt-autocomplete-popup='true']")).toBeNull();
      expect(serializeEditorDoc(editor.state.doc).value).toBe("实现时");
    });

    // Clicking iPad toolbar button opens popup while keeping focus
    const triggerButton = page.getByRole("button", { name: "提示词补全" });
    await triggerButton.click();
    await vi.waitFor(() => {
      expect(document.querySelector("[data-prompt-autocomplete-popup='true']")).not.toBeNull();
    });

    // Enter never hijacks submit, submits cleanly and closes popup
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => {
      expect(onSubmit).toHaveBeenCalledTimes(1);
      expect(onSubmit).toHaveBeenCalledWith("实现时");
      expect(document.querySelector("[data-prompt-autocomplete-popup='true']")).toBeNull();
    });

    // Toolbar button is disabled when input is empty or starts with /
    await act(async () => {
      editor.commands.setContent("/model");
    });
    await expect.element(triggerButton).toBeDisabled();
  });

  it("shows 0ms badges across 历史/记忆/技能 3 tabs, filters out non-learn-doc skill and hindsight-page cards, switches tabs cyclically with ArrowLeft/ArrowRight, keeps empty tabs open, and updates full inline ghost preview live", async () => {
    using _store = resetAutocompleteStore([], {
      knowledgeCards: SAMPLE_KNOWLEDGE_CARDS,
      modelAvailable: false,
    });
    await using screen = await render(<PromptAutocompleteHarness initialPrompt="更新 hidesight" />);
    const editor = editorIn(screen.container);
    const depthBeforeOpen = undoDepth(editor.state);

    await focusEditorEnd(editor);

    await userEvent.keyboard("{Control>} {/Control}");

    // Opens on 历史 (empty -> stays open with compact empty hint + 0ms jump button for 技能 (2) only)
    await vi.waitFor(() => {
      const popup = document.querySelector("[data-prompt-autocomplete-popup='true']");
      expect(popup).not.toBeNull();
      expect(popup?.getAttribute("data-prompt-autocomplete-active-tab")).toBe("history");
      const tabs = [...(popup?.querySelectorAll<HTMLElement>("[role='tab']") ?? [])];
      expect(tabs.map((tab) => tab.dataset.promptAutocompleteTab)).toEqual([
        "history",
        "recall",
        "skill",
      ]);
      expect(
        popup?.querySelector("[data-prompt-autocomplete-empty-hint='true']")?.textContent,
      ).toBe("暂无历史匹配");
      expect(
        popup?.querySelector("[data-prompt-autocomplete-empty-jump='skill']")?.textContent,
      ).toBe("查看技能 (2)");
      expect(popup?.querySelector("[data-prompt-autocomplete-empty-jump='knowledge']")).toBeNull();
      expect(popup?.querySelector("[data-prompt-autocomplete-tab='knowledge']")).toBeNull();
      expect(popup?.querySelector("[data-prompt-autocomplete-tab-count='history']")).toBeNull();
      expect(
        popup?.querySelector("[data-prompt-autocomplete-tab-count='skill']")?.textContent,
      ).toBe("2");
      expect(screen.container.querySelector("[data-composer-inline-autocomplete]")).toBeNull();
    });

    // Clicking the empty-state jump button keeps editor focus and switches directly to 技能
    const skillJumpButton = document.querySelector<HTMLButtonElement>(
      "[data-prompt-autocomplete-empty-jump='skill']",
    );
    expect(skillJumpButton).not.toBeNull();
    await userEvent.click(skillJumpButton!);
    await vi.waitFor(() => {
      const popup = document.querySelector("[data-prompt-autocomplete-popup='true']");
      expect(popup?.getAttribute("data-prompt-autocomplete-active-tab")).toBe("skill");
      expect(editor.view.hasFocus()).toBe(true);
      const options = [...(popup?.querySelectorAll<HTMLElement>("[role='option']") ?? [])];
      expect(options.map((option) => option.dataset.promptAutocompleteItem)).toEqual([
        "knowledge:learn-doc:hindsight-deploy#1",
        "knowledge:learn-doc:hindsight-deploy#2",
      ]);
      expect(popup?.textContent).not.toContain("普通技能卡片");
      expect(popup?.textContent).not.toContain("Conventions");
    });

    // Navigate back to 历史 to verify Tab on empty tab does not lose focus or close popup
    await userEvent.keyboard("{ArrowLeft}{ArrowLeft}");
    await vi.waitFor(() => {
      expect(
        document
          .querySelector("[data-prompt-autocomplete-popup='true']")
          ?.getAttribute("data-prompt-autocomplete-active-tab"),
      ).toBe("history");
    });

    // Tab on empty tab does not lose focus or close popup
    await userEvent.keyboard("{Tab}");
    expect(document.querySelector("[data-prompt-autocomplete-popup='true']")).not.toBeNull();

    // ArrowRight -> 记忆 (empty because isLocalWorkbenchEnv is false), ArrowRight -> 技能 (2 learn-doc cards only)
    await userEvent.keyboard("{ArrowRight}{ArrowRight}");
    await vi.waitFor(() => {
      const popup = document.querySelector("[data-prompt-autocomplete-popup='true']");
      expect(popup?.getAttribute("data-prompt-autocomplete-active-tab")).toBe("skill");
      expect(popup?.querySelectorAll("[role='option']").length).toBe(2);
      expect(
        screen.container.querySelector("[data-composer-inline-autocomplete-text]")?.textContent,
      ).toBe(` → ${SAMPLE_KNOWLEDGE_CARDS[0]!.templatePrompt}`);
    });

    // Ghost preview wraps cleanly and never mutates editor doc or undo history
    expect(serializeEditorDoc(editor.state.doc).value).toBe("更新 hidesight");
    expect(undoDepth(editor.state)).toBe(depthBeforeOpen);
    const ghostWrapper = screen.container.querySelector<HTMLElement>(
      "[data-composer-inline-autocomplete]",
    );
    expect(ghostWrapper?.className).toContain("whitespace-pre-wrap");
    expect(ghostWrapper?.className).toContain("break-words");

    // ArrowDown cycles to 2nd learn-doc card and updates inline ghost preview
    await userEvent.keyboard("{ArrowDown}");
    await vi.waitFor(() => {
      expect(
        screen.container.querySelector("[data-composer-inline-autocomplete-text]")?.textContent,
      ).toBe(` → ${SAMPLE_KNOWLEDGE_CARDS[1]!.templatePrompt}`);
    });

    // ArrowRight wraps directly from 技能 back to 历史; ArrowLeft wraps directly back to 技能
    await userEvent.keyboard("{ArrowRight}");
    await vi.waitFor(() => {
      expect(
        document
          .querySelector("[data-prompt-autocomplete-popup='true']")
          ?.getAttribute("data-prompt-autocomplete-active-tab"),
      ).toBe("history");
    });
    await userEvent.keyboard("{ArrowLeft}");
    await vi.waitFor(() => {
      const popup = document.querySelector("[data-prompt-autocomplete-popup='true']");
      expect(popup?.getAttribute("data-prompt-autocomplete-active-tab")).toBe("skill");
      expect(
        screen.container.querySelector("[data-composer-inline-autocomplete-text]")?.textContent,
      ).toBe(` → ${SAMPLE_KNOWLEDGE_CARDS[0]!.templatePrompt}`);
    });

    // Tab accepts the highlighted 技能 candidate cleanly
    await userEvent.keyboard("{Tab}");
    await vi.waitFor(() => {
      expect(serializeEditorDoc(editor.state.doc).value).toBe(
        SAMPLE_KNOWLEDGE_CARDS[0]!.templatePrompt,
      );
      expect(document.querySelector("[data-prompt-autocomplete-popup='true']")).toBeNull();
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

    await focusEditorEnd(editor);
    await userEvent.keyboard("{Control>} {/Control}");

    await vi.waitFor(() => {
      const popup = document.querySelector("[data-prompt-autocomplete-popup='true']");
      expect(popup).not.toBeNull();
      expect(popup?.querySelectorAll("[role='option']").length).toBe(10);
      expect(popup?.querySelector("[data-prompt-autocomplete-counter='true']")?.textContent).toBe(
        "1/10",
      );
      expect(popup?.querySelector("[data-prompt-autocomplete-key-hint='true']")).toBeNull();
    });

    const listbox = document.querySelector<HTMLElement>("[role='listbox']");
    expect(listbox).not.toBeNull();
    expect(listbox!.clientHeight).toBeLessThanOrEqual(184);
    expect(listbox!.scrollHeight).toBeGreaterThan(listbox!.clientHeight);

    for (let step = 0; step < 5; step += 1) {
      await userEvent.keyboard("{ArrowDown}");
    }

    await vi.waitFor(() => {
      expect(document.querySelector("[data-prompt-autocomplete-counter='true']")?.textContent).toBe(
        "6/10",
      );
      expect(listbox!.scrollTop).toBeGreaterThan(0);
    });
  });

  it("strictly lazy-loads 记忆 tab after 150ms debounce, skips rapid pass-through, aborts in-flight on tab switch, and caches hits in LRU", async () => {
    const recallRequests: Array<{
      readonly body: Record<string, unknown>;
      readonly signal: AbortSignal | undefined;
    }> = [];
    let holdFirstRequest = false;

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/prompt-autocomplete/rewrite")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        recallRequests.push({ body, signal: init?.signal ?? undefined });
        if (holdFirstRequest) {
          holdFirstRequest = false;
          return await new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener(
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
                  text: "帮我查一下今天新加坡本地的最新新闻",
                  cardId: "recall",
                  sourceKind: "recall",
                  sourceLabel: "记忆",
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
        projectCwd: "/work/t3code",
      });
      await using screen = await render(
        <PromptAutocompleteHarness
          initialPrompt="我这里的新闻"
          isLocalWorkbenchEnv
          currentProjectCwd="/work/t3code"
        />,
      );
      const editor = editorIn(screen.container);

      await act(async () => {
        editor.commands.focus("end");
      });

      {
        using _timers = fakeTimers();
        await userEvent.keyboard("{Control>} {/Control}");

        // Staying on 历史 must NEVER fire recall
        await act(async () => {
          await vi.advanceTimersByTimeAsync(500);
        });
        expect(recallRequests.length).toBe(0);

        // Rapid → → passing through 记忆 to 技能 within 150ms must NOT fire recall
        await userEvent.keyboard("{ArrowRight}");
        await act(async () => {
          await vi.advanceTimersByTimeAsync(60);
        });
        await userEvent.keyboard("{ArrowRight}");
        await act(async () => {
          await vi.advanceTimersByTimeAsync(400);
        });
        expect(recallRequests.filter((r) => r.body.mode === "recall").length).toBe(0);

        // Navigate back to 记忆 with slow response -> shows loading then aborts on leaving tab
        holdFirstRequest = true;
        await userEvent.keyboard("{ArrowLeft}");
        expect(
          document.querySelector("[data-prompt-autocomplete-recall-loading='true']")?.textContent,
        ).toContain("正在结合记忆生成…");
        await act(async () => {
          await vi.advanceTimersByTimeAsync(200);
        });
        expect(recallRequests.length).toBe(1);
        expect(recallRequests[0]?.body.mode).toBe("recall");

        // Switch away to 历史 -> aborts in-flight recall immediately
        await userEvent.keyboard("{ArrowLeft}");
        expect(recallRequests[0]?.signal?.aborted).toBe(true);

        // Switch back to 记忆 -> resolves, renders recall suggestion + count badge + ghost preview
        await userEvent.keyboard("{ArrowRight}");
        await act(async () => {
          await vi.advanceTimersByTimeAsync(200);
        });
      }

      await vi.waitFor(() => {
        const popup = document.querySelector("[data-prompt-autocomplete-popup='true']");
        expect(
          popup?.querySelector("[data-prompt-autocomplete-tab-count='recall']")?.textContent,
        ).toBe("1");
        const option = popup?.querySelector<HTMLElement>("[role='option']");
        expect(option?.dataset.promptAutocompleteTier).toBe("recall");
        expect(option?.textContent).toContain("新加坡本地的最新新闻");
        // Recall tab omits redundant "记忆" badge and per-row Tab keycap
        expect(option?.querySelector("[data-prompt-autocomplete-badge]")).toBeNull();
        expect(option?.querySelector("kbd")).toBeNull();
        expect(
          screen.container.querySelector("[data-composer-inline-autocomplete-text]")?.textContent,
        ).toBe(" → 帮我查一下今天新加坡本地的最新新闻");
      });

      // Switch away and back to 记忆 -> LRU cache hit, zero extra requests
      const countAfterFirstSuccess = recallRequests.length;
      await userEvent.keyboard("{ArrowLeft}{ArrowRight}");
      await vi.waitFor(() => {
        expect(
          document.querySelector("[data-prompt-autocomplete-tab-count='recall']")?.textContent,
        ).toBe("1");
      });
      expect(recallRequests.length).toBe(countAfterFirstSuccess);

      // Accept recall suggestion with Tab
      await userEvent.keyboard("{Tab}");
      await vi.waitFor(() => {
        expect(serializeEditorDoc(editor.state.doc).value).toBe(
          "帮我查一下今天新加坡本地的最新新闻",
        );
        expect(document.querySelector("[data-prompt-autocomplete-popup='true']")).toBeNull();
      });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("prepends 150ms mode=cards rewrite on active 技能 tab while preserving highlighted candidate id without jump", async () => {
    let resolveRewrite!: (res: Response) => void;
    const rewriteRequested = new Promise<void>((resolve) => {
      vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/prompt-autocomplete/rewrite")) {
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          if (body.mode === "cards") {
            resolve();
            return new Promise<Response>((res) => {
              resolveRewrite = res;
            });
          }
        }
        return Promise.resolve(
          new Response(JSON.stringify({ ok: true, data: { suggestions: [] } }), {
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
        recallEnabled: false,
      });
      await using screen = await render(
        <PromptAutocompleteHarness initialPrompt="更新 hidesight 顺便看单测" isLocalWorkbenchEnv />,
      );
      const editor = editorIn(screen.container);

      await act(async () => {
        editor.commands.focus("end");
      });

      await userEvent.keyboard("{Control>} {/Control}");
      // Move to 技能 tab (history -> skill since recallEnabled=false)
      await userEvent.keyboard("{ArrowRight}");

      let secondItemId = "";
      await vi.waitFor(() => {
        const options = [...document.querySelectorAll<HTMLElement>("[role='option']")];
        expect(options.length).toBe(2);
        secondItemId = options[1]?.dataset.promptAutocompleteItem ?? "";
        expect(secondItemId).not.toBe("");
      });

      // Highlight 2nd item before rewrite resolves
      await userEvent.keyboard("{ArrowDown}");
      await vi.waitFor(() => {
        const active = document.querySelector<HTMLElement>(
          '[data-prompt-autocomplete-active="true"]',
        );
        expect(active?.dataset.promptAutocompleteItem).toBe(secondItemId);
      });

      await rewriteRequested;
      await vi.waitFor(() => {
        const popup = document.querySelector("[data-prompt-autocomplete-popup='true']");
        expect(
          popup?.querySelector("[data-prompt-autocomplete-rewriting='true']")?.textContent,
        ).toBe("思考中…");
        expect(popup?.querySelector("[data-prompt-autocomplete-key-hint='true']")).toBeNull();
      });

      resolveRewrite(
        new Response(
          JSON.stringify({
            ok: true,
            data: {
              cacheable: true,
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

      await vi.waitFor(() => {
        const popup = document.querySelector("[data-prompt-autocomplete-popup='true']");
        const options = [...document.querySelectorAll<HTMLElement>("[role='option']")];
        expect(options.length).toBe(3);
        expect(options[0]?.dataset.promptAutocompleteTier).toBe("rewrite");
        expect(
          options[0]?.querySelector("[data-prompt-autocomplete-badge='rewrite']")?.textContent,
        ).toBe("改写 · hindsight-deploy");
        expect(
          options[1]?.querySelector("[data-prompt-autocomplete-badge='knowledge']")?.textContent,
        ).toBe("经验 · hindsight-deploy");
        expect(popup?.querySelectorAll("[role='option'] kbd").length).toBe(0);
        expect(popup?.querySelector("[data-prompt-autocomplete-rewriting='true']")).toBeNull();
        expect(
          popup?.querySelector("[data-prompt-autocomplete-key-hint='true']")?.textContent,
        ).toBe("←→ · Tab · Esc");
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

  it("supports live refinement while open, temporarily hides during IME composition, and persists Settings switches", async () => {
    using _store = resetAutocompleteStore();
    await using screen = await render(
      <PromptAutocompleteHarness initialPrompt="实现" showSettingsToggle />,
    );
    const editor = editorIn(screen.container);

    await focusEditorEnd(editor);
    await userEvent.keyboard("{Control>} {/Control}");

    await vi.waitFor(() => {
      expect(document.querySelectorAll("[role='option']").length).toBe(3);
    });

    // Typing while open refines live
    await userEvent.keyboard("时注意不要");
    await vi.waitFor(() => {
      const options = [...document.querySelectorAll<HTMLElement>("[role='option']")];
      expect(options.length).toBe(1);
      expect(options[0]?.textContent).toContain("实现时注意不要重启服务");
    });

    // IME composition hides popup temporarily and restores on compositionend
    await act(async () => {
      editor.view.dom.dispatchEvent(new CompositionEvent("compositionstart", { data: "chong" }));
    });
    await vi.waitFor(() => {
      expect(document.querySelector("[data-prompt-autocomplete-popup='true']")).toBeNull();
    });
    await act(async () => {
      editor.view.dom.dispatchEvent(new CompositionEvent("compositionend", { data: "" }));
    });
    await vi.waitFor(() => {
      expect(document.querySelector("[data-prompt-autocomplete-popup='true']")).not.toBeNull();
    });

    // Verify all 4 Settings switches, double-space description & persistence
    expect(screen.container.textContent).toContain("双空格或 Ctrl+Space 呼出分类补全");
    expect(screen.container.textContent).toContain("技能补全");
    expect(screen.container.textContent).not.toContain("技能与知识补全");
    const masterToggle = page.getByRole("switch", { name: "提示词补全" });
    const knowledgeToggle = page.getByRole("switch", { name: "技能补全" });
    const recallToggle = page.getByRole("switch", { name: "记忆召回补全" });
    const rewriteToggle = page.getByRole("switch", { name: "智能改写" });

    await expect.element(masterToggle).toBeVisible();
    await expect.element(knowledgeToggle).toBeVisible();
    await expect.element(recallToggle).toBeVisible();
    await expect.element(rewriteToggle).toBeVisible();

    await recallToggle.click();
    await knowledgeToggle.click();
    await rewriteToggle.click();
    await vi.waitFor(() => {
      expect(usePromptAutocompleteStore.getState().recallEnabled).toBe(false);
      expect(usePromptAutocompleteStore.getState().knowledgeEnabled).toBe(false);
      expect(usePromptAutocompleteStore.getState().rewriteEnabled).toBe(false);
      expect(window.localStorage.getItem(PROMPT_AUTOCOMPLETE_RECALL_ENABLED_STORAGE_KEY)).toBe(
        "false",
      );
      expect(window.localStorage.getItem(PROMPT_AUTOCOMPLETE_KNOWLEDGE_ENABLED_STORAGE_KEY)).toBe(
        "false",
      );
      expect(window.localStorage.getItem(PROMPT_AUTOCOMPLETE_REWRITE_ENABLED_STORAGE_KEY)).toBe(
        "false",
      );
    });

    // Re-opening via Ctrl+Space now shows only the 历史 tab with single-tab key hint
    await focusEditorEnd(editor);
    await userEvent.keyboard("{Control>} {/Control}");
    await vi.waitFor(() => {
      const tabs = [...document.querySelectorAll<HTMLElement>("[role='tab']")];
      expect(tabs.map((tab) => tab.dataset.promptAutocompleteTab)).toEqual(["history"]);
      expect(
        document.querySelector("[data-prompt-autocomplete-key-hint='true']")?.textContent,
      ).toBe("Tab · Esc");
    });

    // Turning off master switch hides all 3 sub-switches and persists
    await masterToggle.click();
    await vi.waitFor(() => {
      expect(window.localStorage.getItem(PROMPT_AUTOCOMPLETE_ENABLED_STORAGE_KEY)).toBe("false");
    });
    await expect.element(knowledgeToggle).not.toBeInTheDocument();
    await expect.element(recallToggle).not.toBeInTheDocument();
    await expect.element(rewriteToggle).not.toBeInTheDocument();
  });

  it("sends noProject=true and shows tailored empty-recall hint in no-project mode while keeping standard hint in project mode", async () => {
    const rewriteBodies: Array<Record<string, unknown>> = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/prompt-autocomplete/rewrite")) {
        rewriteBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return new Response(JSON.stringify({ ok: true, data: { suggestions: [] } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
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
        projectCwd: "/work/scratch",
      });

      // 1. No-project mode: sends noProject: true and shows "(无项目记忆较少)" on empty recall
      await using noProjectScreen = await render(
        <PromptAutocompleteHarness
          initialPrompt="帮我整理一份"
          isLocalWorkbenchEnv
          currentProjectId={null}
          currentProjectCwd="/work/scratch"
        />,
      );
      const noProjectEditor = editorIn(noProjectScreen.container);
      await focusEditorEnd(noProjectEditor);

      await userEvent.keyboard("{Control>} {/Control}");
      await userEvent.keyboard("{ArrowRight}");

      await vi.waitFor(() => {
        expect(rewriteBodies.length).toBe(1);
        expect(rewriteBodies[0]?.mode).toBe("recall");
        expect(rewriteBodies[0]?.noProject).toBe(true);
        const emptyHint = document.querySelector<HTMLElement>(
          "[data-prompt-autocomplete-empty-hint='true']",
        );
        expect(emptyHint?.textContent).toBe("未匹配到相关记忆（无项目记忆较少）");
        const emptyRow = document.querySelector<HTMLElement>(
          "[data-prompt-autocomplete-empty='true']",
        );
        expect(emptyRow?.clientHeight ?? 0).toBeLessThanOrEqual(40);
      });

      // 2. Project mode with same cwd & prompt: uses a distinct recall cache key, sends noProject: false,
      // and shows standard "未匹配到相关记忆" hint.
      await userEvent.keyboard("{Escape}");
      await using projectScreen = await render(
        <PromptAutocompleteHarness
          initialPrompt="帮我整理一份"
          isLocalWorkbenchEnv
          currentProjectId="proj-1"
          currentProjectCwd="/work/scratch"
        />,
      );
      const projectEditor = editorIn(projectScreen.container);
      await focusEditorEnd(projectEditor);

      await userEvent.keyboard("{Control>} {/Control}");
      await userEvent.keyboard("{ArrowRight}");

      await vi.waitFor(() => {
        expect(rewriteBodies.length).toBe(2);
        expect(rewriteBodies[1]?.mode).toBe("recall");
        expect(rewriteBodies[1]?.noProject).toBe(false);
        const emptyHint = document.querySelector<HTMLElement>(
          "[data-prompt-autocomplete-empty-hint='true']",
        );
        expect(emptyHint?.textContent).toBe("未匹配到相关记忆");
      });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("does not cache cacheable:false responses or timed-out fetches, stops loading without looping, and retries on tab switch or reopen", async () => {
    let recallAttempt = 0;
    let cardsAttempt = 0;
    let holdRecallForever = false;
    const observedSignals: Array<AbortSignal | undefined> = [];

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/prompt-autocomplete/rewrite")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        if (body.mode === "recall") {
          recallAttempt += 1;
          observedSignals.push(init?.signal ?? undefined);
          if (holdRecallForever) {
            return await new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener(
                "abort",
                () => reject(new DOMException("Aborted", "AbortError")),
                { once: true },
              );
            });
          }
          if (recallAttempt <= 2) {
            return new Response(
              JSON.stringify({ ok: true, data: { suggestions: [], cacheable: false } }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          return new Response(
            JSON.stringify({
              ok: true,
              data: {
                cacheable: true,
                suggestions: [
                  {
                    text: "更新 hindsight 插件后记得跑补丁单测",
                    cardId: "recall",
                    sourceKind: "recall",
                    sourceLabel: "记忆",
                  },
                ],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (body.mode === "cards") {
          cardsAttempt += 1;
          if (cardsAttempt === 1) {
            return new Response(
              JSON.stringify({ ok: true, data: { suggestions: [], cacheable: false } }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          return new Response(
            JSON.stringify({
              ok: true,
              data: {
                cacheable: true,
                suggestions: [
                  {
                    text: "升级 hindsight 后同步 hooks.json 并重跑补丁脚本",
                    cardId: "learn-doc:hindsight-deploy#1",
                  },
                ],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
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
        projectCwd: "/work/t3code",
      });
      await using screen = await render(
        <PromptAutocompleteHarness
          initialPrompt="更新 hidesight"
          isLocalWorkbenchEnv
          currentProjectCwd="/work/t3code"
        />,
      );
      const editor = editorIn(screen.container);
      await focusEditorEnd(editor);

      // 1. Open popup and move to 记忆 tab -> receives cacheable: false (fakeTimers verify zero retry loop)
      {
        using _timers = fakeTimers();
        await userEvent.keyboard("{Control>} {/Control}");
        await userEvent.keyboard("{ArrowRight}");
        await act(async () => {
          await vi.advanceTimersByTimeAsync(200);
        });
        expect(recallAttempt).toBe(1);
        expect(
          document.querySelector("[data-prompt-autocomplete-recall-loading='true']"),
        ).toBeNull();
        expect(
          document.querySelector("[data-prompt-autocomplete-tab-loading='recall']"),
        ).toBeNull();
        expect(
          document.querySelector("[data-prompt-autocomplete-empty-hint='true']")?.textContent,
        ).toBe("未匹配到相关记忆");
        // Must NOT pollute rewriteCache and must NOT loop while staying on the tab
        expect(Object.keys(usePromptAutocompleteStore.getState().rewriteCache)).toEqual([]);
        await act(async () => {
          await vi.advanceTimersByTimeAsync(500);
        });
        expect(recallAttempt).toBe(1);
      }

      // 2. Switch away to 历史 and back to 记忆 -> clears failedKey and retries (2nd cacheable: false)
      await userEvent.keyboard("{ArrowLeft}{ArrowRight}");
      await vi.waitFor(() => {
        expect(recallAttempt).toBe(2);
        expect(
          document.querySelector("[data-prompt-autocomplete-recall-loading='true']"),
        ).toBeNull();
      });
      expect(Object.keys(usePromptAutocompleteStore.getState().rewriteCache)).toEqual([]);

      // 3. Close and reopen popup -> clears failedKey, 3rd attempt returns cacheable: true & caches
      await userEvent.keyboard("{Escape}");
      await userEvent.keyboard("{Control>} {/Control}");
      await userEvent.keyboard("{ArrowRight}");

      await vi.waitFor(() => {
        expect(recallAttempt).toBe(3);
        const option = document.querySelector<HTMLElement>("[role='option']");
        expect(option?.dataset.promptAutocompleteTier).toBe("recall");
        expect(option?.textContent).toContain("更新 hindsight 插件后记得跑补丁单测");
        expect(option?.querySelector("[data-prompt-autocomplete-badge]")).toBeNull();
        expect(option?.querySelector("kbd")).toBeNull();
      });
      expect(Object.keys(usePromptAutocompleteStore.getState().rewriteCache).length).toBe(1);

      // 4. Move to 技能 tab -> 1st mode=cards returns cacheable: false (not cached, no loop)
      {
        using _timers = fakeTimers();
        await userEvent.keyboard("{ArrowRight}");
        await act(async () => {
          await vi.advanceTimersByTimeAsync(200);
        });
        expect(cardsAttempt).toBe(1);
        expect(document.querySelector("[data-prompt-autocomplete-rewriting='true']")).toBeNull();
        expect(
          Object.keys(usePromptAutocompleteStore.getState().rewriteCache).some((k) =>
            k.startsWith("cards\u0000"),
          ),
        ).toBe(false);
        await act(async () => {
          await vi.advanceTimersByTimeAsync(500);
        });
        expect(cardsAttempt).toBe(1);
      }

      // Switch tab away and back to 技能 -> retries and caches cacheable: true
      await userEvent.keyboard("{ArrowLeft}{ArrowRight}");
      await vi.waitFor(() => {
        expect(cardsAttempt).toBe(2);
        const firstOption = document.querySelector<HTMLElement>("[role='option']");
        expect(firstOption?.dataset.promptAutocompleteTier).toBe("rewrite");
        expect(firstOption?.textContent).toContain("升级 hindsight 后同步 hooks.json");
      });
      expect(
        Object.keys(usePromptAutocompleteStore.getState().rewriteCache).some((k) =>
          k.startsWith("cards\u0000"),
        ),
      ).toBe(true);

      // 5. Frontend 9s AbortController safety ceiling aborts a hung recall fetch, stops spinner, and never caches
      await userEvent.keyboard("{Escape}");
      usePromptAutocompleteStore.setState({ rewriteCache: {} });
      holdRecallForever = true;
      const attemptsBeforeHang = recallAttempt;
      {
        using _timers = fakeTimers();
        await userEvent.keyboard("{Control>} {/Control}");
        await userEvent.keyboard("{ArrowRight}");
        await act(async () => {
          await vi.advanceTimersByTimeAsync(200);
        });
        expect(recallAttempt).toBe(attemptsBeforeHang + 1);
        expect(
          document.querySelector("[data-prompt-autocomplete-recall-loading='true']"),
        ).not.toBeNull();
        await act(async () => {
          await vi.advanceTimersByTimeAsync(9_100);
        });
        expect(observedSignals.at(-1)?.aborted).toBe(true);
        expect(
          document.querySelector("[data-prompt-autocomplete-recall-loading='true']"),
        ).toBeNull();
        expect(Object.keys(usePromptAutocompleteStore.getState().rewriteCache)).toEqual([]);
      }
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
