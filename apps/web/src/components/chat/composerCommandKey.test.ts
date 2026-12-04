import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { describe, expect, it, vi } from "vite-plus/test";

import { DraftId } from "../../composerDraftStore";
import { composerCommandKeyHandler } from "./composerCommandKey";

function setup(prompt: string, composerRichTextEnabled: boolean, planModeUiEnabled = false) {
  const applyPromptReplacement = vi.fn(() => true);
  const submitComposer = vi.fn();
  const toggleInteractionMode = vi.fn();
  const input: Parameters<typeof composerCommandKeyHandler>[0] = {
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
    composerRichTextEnabled,
    routeKind: "draft",
    phase: "ready",
    canSteer: true,
    followUpBehavior: "queue",
    isSoftwareKeyboardOpen: false,
    planModeUiEnabled,
    isLiteralPendingAnswer: false,
    pendingUserInputs: [],
    promptHistoryEntries: [],
    promptHistoryPositionRef: { current: null },
    composerDraftTarget: DraftId.make("draft"),
    promptRef: { current: prompt },
    composerImagesRef: { current: [] },
    composerFilesRef: { current: [] },
    composerTerminalContextsRef: { current: [] },
    composerPreviewAnnotations: [],
    composerReviewComments: [],
    composerEditorRef: {
      current: {
        focus: vi.fn(),
        focusAt: vi.fn(),
        focusAtEnd: vi.fn(),
        pasteAtCodeBlockEnd: () => false,
        readSelectionRange: () => ({ start: prompt.length, end: prompt.length }),
        captureAttachmentInsertion: () => undefined,
        requestCitationComment: vi.fn(),
        readSnapshot: () => ({
          value: prompt,
          cursor: prompt.length,
          expandedCursor: prompt.length,
          contextIds: [],
        }),
        isCaretOnVisualEdge: () => false,
      },
    },
    composerMenuItemsRef: { current: [] },
    activeComposerMenuItemRef: { current: null },
    setComposerDraftPrompt: vi.fn(),
    setComposerDraftThreadContexts: vi.fn(),
    setComposerDraftEnvironmentContexts: vi.fn(),
    setComposerCursor: vi.fn(),
    setComposerTrigger: vi.fn(),
    setComposerHighlightedItemId: vi.fn(),
    dismissComposerTrigger: vi.fn(),
    toggleInteractionMode,
    nudgeComposerMenuHighlight: vi.fn(),
    onSelectComposerItem: vi.fn(),
    resolveActiveComposerTrigger: () => ({ trigger: null }),
    readComposerSnapshot: () => ({ value: prompt }),
    applyPromptReplacement,
    submitComposer,
    promptSuggestion: null,
    dismissPromptSuggestion: vi.fn(),
  };
  return {
    onKey: composerCommandKeyHandler(input),
    applyPromptReplacement,
    submitComposer,
    toggleInteractionMode,
  };
}

function keyEvent(key: string, shiftKey: boolean, overrides: Partial<KeyboardEvent> = {}) {
  return {
    key,
    code: key === " " ? "Space" : "",
    shiftKey,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    isComposing: false,
    keyCode: 0,
    ...overrides,
  } as KeyboardEvent;
}

describe.each([false, true])("composer list keys (rich text: %s)", (richText) => {
  it.each([
    { prompt: "1. item", key: "Enter", shift: true },
    { prompt: "1. item", key: "Tab", shift: false },
    { prompt: "  1. item", key: "Tab", shift: true },
  ])("edits lists only in rich text for $key on $prompt", ({ prompt, key, shift }) => {
    const { onKey, applyPromptReplacement, submitComposer } = setup(prompt, richText);
    onKey(key, keyEvent(key, shift));
    expect(applyPromptReplacement).toHaveBeenCalledTimes(richText ? 1 : 0);
    expect(submitComposer).not.toHaveBeenCalled();
  });
});

describe("Shift+Tab plan mode toggle", () => {
  it("toggles plan mode when enabled and not outdenting a list item", () => {
    const { onKey, toggleInteractionMode } = setup("hello", true, true);
    expect(onKey("Tab", keyEvent("Tab", true))).toBe(true);
    expect(toggleInteractionMode).toHaveBeenCalledTimes(1);
  });

  it("outdents an indented rich-text list item instead of toggling plan mode", () => {
    const { onKey, applyPromptReplacement, toggleInteractionMode } = setup("  1. item", true, true);
    expect(onKey("Tab", keyEvent("Tab", true))).toBe(true);
    expect(applyPromptReplacement).toHaveBeenCalledTimes(1);
    expect(toggleInteractionMode).not.toHaveBeenCalled();
  });

  it("does not toggle plan mode when disabled for the provider", () => {
    const { onKey, toggleInteractionMode } = setup("hello", true, false);
    expect(onKey("Tab", keyEvent("Tab", true))).toBe(false);
    expect(toggleInteractionMode).not.toHaveBeenCalled();
  });
});

describe("historical prompt autocomplete key priority", () => {
  function setupWithAutocomplete(options: {
    prompt: string;
    menuActive?: boolean;
    promptSuggestion?: string | null;
    inCodeBlock?: boolean;
    candidateCount?: number;
    autocompleteActive?: boolean;
    sendShortcut?: Parameters<typeof composerCommandKeyHandler>[0]["sendShortcut"];
  }) {
    const applyPromptReplacement = vi.fn(() => true);
    const submitComposer = vi.fn();
    const onSelectComposerItem = vi.fn();
    const dismissComposerTrigger = vi.fn();
    const dismissPromptSuggestion = vi.fn();
    const triggerManual = vi.fn(() => true);
    const acceptActive = vi.fn(() => true);
    const cycle = vi.fn();
    const switchTab = vi.fn();
    const dismiss = vi.fn();

    const trigger = options.menuActive
      ? { kind: "slash-command" as const, query: "mo", rangeStart: 0, rangeEnd: 3 }
      : null;

    const input: Parameters<typeof composerCommandKeyHandler>[0] = {
      keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
      getShortcutContext: () => ({
        terminalFocus: false,
        terminalOpen: false,
        previewFocus: false,
        previewOpen: false,
        isWeb: true,
        isDesktop: false,
      }),
      sendShortcut: options.sendShortcut ?? "enter",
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
      promptRef: { current: options.prompt },
      composerImagesRef: { current: [] },
      composerFilesRef: { current: [] },
      composerTerminalContextsRef: { current: [] },
      composerPreviewAnnotations: [],
      composerReviewComments: [],
      composerEditorRef: {
        current: {
          focus: vi.fn(),
          focusAt: vi.fn(),
          focusAtEnd: vi.fn(),
          pasteAtCodeBlockEnd: () => false,
          readSelectionRange: () => ({
            start: options.prompt.length,
            end: options.prompt.length,
          }),
          captureAttachmentInsertion: () => undefined,
          requestCitationComment: vi.fn(),
          readSnapshot: () => ({
            value: options.prompt,
            cursor: options.prompt.length,
            expandedCursor: options.prompt.length,
            contextIds: [],
          }),
          isCaretOnVisualEdge: () => false,
          isInCodeBlock: () => options.inCodeBlock ?? false,
        },
      },
      composerMenuItemsRef: {
        current: options.menuActive
          ? [
              {
                id: "slash:model",
                type: "slash-command",
                command: "model",
                label: "/model",
                description: "Switch model",
              },
            ]
          : [],
      },
      activeComposerMenuItemRef: { current: null },
      setComposerDraftPrompt: vi.fn(),
      setComposerDraftThreadContexts: vi.fn(),
      setComposerDraftEnvironmentContexts: vi.fn(),
      setComposerCursor: vi.fn(),
      setComposerTrigger: vi.fn(),
      setComposerHighlightedItemId: vi.fn(),
      dismissComposerTrigger,
      toggleInteractionMode: vi.fn(),
      nudgeComposerMenuHighlight: vi.fn(),
      onSelectComposerItem,
      resolveActiveComposerTrigger: () => ({ trigger }),
      readComposerSnapshot: () => ({ value: options.prompt }),
      applyPromptReplacement,
      submitComposer,
      promptSuggestion: options.promptSuggestion ?? null,
      dismissPromptSuggestion,
      promptAutocomplete: {
        isActive: () => options.autocompleteActive ?? true,
        candidateCount: () => options.candidateCount ?? 2,
        triggerManual,
        acceptActive,
        cycle,
        switchTab,
        dismiss,
      },
    };

    return {
      onKey: composerCommandKeyHandler(input),
      applyPromptReplacement,
      submitComposer,
      onSelectComposerItem,
      dismissComposerTrigger,
      dismissPromptSuggestion,
      triggerManual,
      acceptActive,
      cycle,
      switchTab,
      dismiss,
    };
  }

  it("handles Tab, Enter (accepting active candidate without submitting), ArrowLeft/ArrowRight tab switching, ArrowDown/Up, Escape, and Ctrl+Space", () => {
    const ctx = setupWithAutocomplete({ prompt: "实现时", candidateCount: 3 });

    expect(ctx.onKey("Tab", keyEvent("Tab", false))).toBe(true);
    expect(ctx.acceptActive).toHaveBeenCalledTimes(1);

    // Enter with active candidates accepts active candidate and does not submit
    expect(ctx.onKey("Enter", keyEvent("Enter", false))).toBe(true);
    expect(ctx.acceptActive).toHaveBeenCalledTimes(2);
    expect(ctx.submitComposer).not.toHaveBeenCalled();

    expect(ctx.onKey("ArrowRight", keyEvent("ArrowRight", false))).toBe(true);
    expect(ctx.switchTab).toHaveBeenLastCalledWith("next");
    expect(ctx.acceptActive).toHaveBeenCalledTimes(2);

    expect(ctx.onKey("ArrowLeft", keyEvent("ArrowLeft", false))).toBe(true);
    expect(ctx.switchTab).toHaveBeenLastCalledWith("prev");

    expect(ctx.onKey("ArrowDown", keyEvent("ArrowDown", false))).toBe(true);
    expect(ctx.cycle).toHaveBeenLastCalledWith("next");

    expect(ctx.onKey("ArrowUp", keyEvent("ArrowUp", false))).toBe(true);
    expect(ctx.cycle).toHaveBeenLastCalledWith("prev");

    expect(ctx.onKey("Escape", keyEvent("Escape", false))).toBe(true);
    expect(ctx.dismiss).toHaveBeenCalledTimes(1);

    // Ctrl+Space opens autocomplete manually
    expect(ctx.onKey(" ", keyEvent(" ", false, { ctrlKey: true }))).toBe(true);
    expect(ctx.triggerManual).toHaveBeenCalledTimes(1);
  });

  it("submits normally on Enter when autocomplete is empty, dismissed, or submitted with modifier keys", () => {
    const emptyTab = setupWithAutocomplete({
      prompt: "部署",
      autocompleteActive: true,
      candidateCount: 0,
    });

    expect(emptyTab.onKey("ArrowRight", keyEvent("ArrowRight", false))).toBe(true);
    expect(emptyTab.switchTab).toHaveBeenCalledWith("next");
    expect(emptyTab.onKey("ArrowLeft", keyEvent("ArrowLeft", false))).toBe(true);
    expect(emptyTab.switchTab).toHaveBeenCalledWith("prev");
    expect(emptyTab.onKey("ArrowDown", keyEvent("ArrowDown", false))).toBe(true);
    expect(emptyTab.onKey("ArrowUp", keyEvent("ArrowUp", false))).toBe(true);
    expect(emptyTab.onKey("Tab", keyEvent("Tab", false))).toBe(true);
    expect(emptyTab.acceptActive).not.toHaveBeenCalled();

    // Empty popup state: Enter dismisses and submits normally
    expect(emptyTab.onKey("Enter", keyEvent("Enter", false))).toBe(true);
    expect(emptyTab.acceptActive).not.toHaveBeenCalled();
    expect(emptyTab.dismiss).toHaveBeenCalledTimes(1);
    expect(emptyTab.submitComposer).toHaveBeenCalledTimes(1);

    // After Escape closes popup (inactive): Enter submits normally
    const afterEscape = setupWithAutocomplete({
      prompt: "实现时",
      autocompleteActive: false,
      candidateCount: 3,
    });
    expect(afterEscape.onKey("Enter", keyEvent("Enter", false))).toBe(true);
    expect(afterEscape.acceptActive).not.toHaveBeenCalled();
    expect(afterEscape.submitComposer).toHaveBeenCalledTimes(1);

    // Modifier-key send (e.g. Ctrl+Enter with mod-enter shortcut) still submits instead of accepting
    const modifierSend = setupWithAutocomplete({
      prompt: "实现时",
      autocompleteActive: true,
      candidateCount: 3,
      sendShortcut: "mod-enter",
    });
    expect(modifierSend.onKey("Enter", keyEvent("Enter", false, { ctrlKey: true }))).toBe(true);
    expect(modifierSend.acceptActive).not.toHaveBeenCalled();
    expect(modifierSend.dismiss).toHaveBeenCalledTimes(1);
    expect(modifierSend.submitComposer).toHaveBeenCalledTimes(1);
  });

  it("delegates Ctrl+Space on empty input to triggerManual and blocks when input starts with /, inside code block, composing, or menu is open", () => {
    const empty = setupWithAutocomplete({ prompt: "   ", autocompleteActive: false });
    expect(empty.onKey(" ", keyEvent(" ", false, { ctrlKey: true }))).toBe(true);
    expect(empty.triggerManual).toHaveBeenCalledTimes(1);

    const emptyDeclined = setupWithAutocomplete({ prompt: "   ", autocompleteActive: false });
    emptyDeclined.triggerManual.mockReturnValue(false);
    expect(emptyDeclined.onKey(" ", keyEvent(" ", false, { ctrlKey: true }))).toBe(false);
    expect(emptyDeclined.triggerManual).toHaveBeenCalledTimes(1);

    const slash = setupWithAutocomplete({ prompt: "/model", autocompleteActive: false });
    expect(slash.onKey(" ", keyEvent(" ", false, { ctrlKey: true }))).toBe(false);
    expect(slash.triggerManual).not.toHaveBeenCalled();

    const inCode = setupWithAutocomplete({
      prompt: "const a = 1",
      inCodeBlock: true,
      autocompleteActive: false,
    });
    expect(inCode.onKey(" ", keyEvent(" ", false, { ctrlKey: true }))).toBe(false);
    expect(inCode.triggerManual).not.toHaveBeenCalled();

    const composing = setupWithAutocomplete({ prompt: "部署", autocompleteActive: false });
    expect(composing.onKey(" ", keyEvent(" ", false, { ctrlKey: true, isComposing: true }))).toBe(
      false,
    );
    expect(composing.triggerManual).not.toHaveBeenCalled();

    const menuOpen = setupWithAutocomplete({
      prompt: "/mo",
      menuActive: true,
      autocompleteActive: false,
    });
    expect(menuOpen.onKey(" ", keyEvent(" ", false, { ctrlKey: true }))).toBe(false);
    expect(menuOpen.triggerManual).not.toHaveBeenCalled();
  });

  it("yields to command menu, empty-composer promptSuggestion, code blocks, and IME composition", () => {
    const withMenu = setupWithAutocomplete({ prompt: "/mo", menuActive: true });
    expect(withMenu.onKey("Tab", keyEvent("Tab", false))).toBe(true);
    expect(withMenu.onSelectComposerItem).toHaveBeenCalledTimes(1);
    expect(withMenu.acceptActive).not.toHaveBeenCalled();

    const withSuggestion = setupWithAutocomplete({
      prompt: "",
      promptSuggestion: "Next suggested prompt",
    });
    expect(withSuggestion.onKey("Tab", keyEvent("Tab", false))).toBe(true);
    expect(withSuggestion.applyPromptReplacement).toHaveBeenCalledWith(
      0,
      0,
      "Next suggested prompt",
    );
    expect(withSuggestion.acceptActive).not.toHaveBeenCalled();

    const inCode = setupWithAutocomplete({ prompt: "const a = 1", inCodeBlock: true });
    expect(inCode.onKey("Tab", keyEvent("Tab", false))).toBe(false);
    expect(inCode.acceptActive).not.toHaveBeenCalled();

    const composing = setupWithAutocomplete({ prompt: "实现时" });
    const imeTab = keyEvent("Tab", false, { isComposing: true });
    expect(composing.onKey("Tab", imeTab)).toBe(false);
    expect(composing.acceptActive).not.toHaveBeenCalled();
  });
});
