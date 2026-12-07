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
    readPromptHistory: () => ({ entries: [], earlier: null }),
    canRecallPromptHistory: () => false,
    pendingPromptHistoryRef: { current: null },
    promptHistoryPositionRef: { current: null },
    composerDraftTarget: DraftId.make("draft"),
    promptRef: { current: prompt },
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
    input,
    onKey: composerCommandKeyHandler(input),
    applyPromptReplacement,
    submitComposer,
    toggleInteractionMode,
  };
}

function keyEvent(key: string, shiftKey: boolean, overrides: Partial<KeyboardEvent> = {}) {
  return {
    key,
    code: key === " " ? "Space" : key,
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
  it.each([{ prompt: "1. item", key: "Enter", shift: true }])(
    "edits lists only in rich text for $key on $prompt",
    ({ prompt, key, shift }) => {
      const { onKey, applyPromptReplacement, submitComposer } = setup(prompt, richText);
      onKey(key, keyEvent(key, shift));
      expect(applyPromptReplacement).toHaveBeenCalledTimes(richText ? 1 : 0);
      expect(submitComposer).not.toHaveBeenCalled();
    },
  );
});

describe("composer menu arrows", () => {
  function setupOpenMenu() {
    const { input } = setup("/\nSecond paragraph", true);
    const nudgeComposerMenuHighlight = vi.fn();
    const onKey = composerCommandKeyHandler({
      ...input,
      composerMenuItemsRef: {
        current: [
          {
            id: "model",
            type: "slash-command",
            command: "model",
            label: "/model",
            description: "",
          },
        ],
      },
      resolveActiveComposerTrigger: () => ({
        trigger: { kind: "slash-command", query: "", rangeStart: 0, rangeEnd: 1 },
      }),
      nudgeComposerMenuHighlight,
    });
    return { onKey, nudgeComposerMenuHighlight };
  }

  it("moves the highlight on a plain arrow", () => {
    const { onKey, nudgeComposerMenuHighlight } = setupOpenMenu();
    expect(onKey("ArrowDown", keyEvent("ArrowDown", false))).toBe(true);
    expect(nudgeComposerMenuHighlight).toHaveBeenCalledWith("ArrowDown");
  });

  it.each(["ctrlKey", "altKey", "metaKey"] as const)(
    "leaves a %s arrow to the editor",
    (modifier) => {
      const { onKey, nudgeComposerMenuHighlight } = setupOpenMenu();
      for (const key of ["ArrowDown", "ArrowUp"]) {
        expect(onKey(key, { ...keyEvent(key, false), [modifier]: true })).toBe(false);
      }
      expect(nudgeComposerMenuHighlight).not.toHaveBeenCalled();
    },
  );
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

describe("inline prompt autocomplete key priority", () => {
  function setupWithAutocomplete(options: {
    prompt: string;
    menuActive?: boolean;
    promptSuggestion?: string | null;
    inCodeBlock?: boolean;
    autocompleteActive?: boolean;
    sendShortcut?: Parameters<typeof composerCommandKeyHandler>[0]["sendShortcut"];
  }) {
    const applyPromptReplacement = vi.fn(() => true);
    const submitComposer = vi.fn();
    const onSelectComposerItem = vi.fn();
    const dismissComposerTrigger = vi.fn();
    const dismissPromptSuggestion = vi.fn();
    const triggerManual = vi.fn(() => true);
    const acceptInlinePrediction = vi.fn((_mode: "full" | "chunk") => true);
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
      readPromptHistory: () => ({ entries: [], earlier: null }),
      canRecallPromptHistory: () => false,
      pendingPromptHistoryRef: { current: null },
      promptHistoryPositionRef: { current: null },
      composerDraftTarget: DraftId.make("draft"),
      promptRef: { current: options.prompt },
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
        hasInlinePrediction: () => options.autocompleteActive ?? true,
        acceptInlinePrediction,
        triggerManual,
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
      acceptInlinePrediction,
      dismiss,
    };
  }

  it("handles Tab full accept, Ctrl/Alt+ArrowRight chunk accept, Escape dismiss, and Ctrl+Space manual trigger while leaving Enter and Arrow keys untouched", () => {
    const ctx = setupWithAutocomplete({ prompt: "排两个" });

    expect(ctx.onKey("Tab", keyEvent("Tab", false))).toBe(true);
    expect(ctx.acceptInlinePrediction).toHaveBeenLastCalledWith("full");

    expect(ctx.onKey("ArrowRight", keyEvent("ArrowRight", false, { ctrlKey: true }))).toBe(true);
    expect(ctx.acceptInlinePrediction).toHaveBeenLastCalledWith("chunk");

    expect(ctx.onKey("ArrowRight", keyEvent("ArrowRight", false, { altKey: true }))).toBe(true);
    expect(ctx.acceptInlinePrediction).toHaveBeenLastCalledWith("chunk");

    // Plain ArrowLeft / ArrowRight are NOT intercepted (caret moves naturally)
    expect(ctx.onKey("ArrowRight", keyEvent("ArrowRight", false))).toBe(false);
    expect(ctx.onKey("ArrowLeft", keyEvent("ArrowLeft", false))).toBe(false);
    expect(ctx.acceptInlinePrediction).toHaveBeenCalledTimes(3);

    // ArrowUp / ArrowDown stay free for native prompt history
    expect(ctx.onKey("ArrowDown", keyEvent("ArrowDown", false))).toBe(false);
    expect(ctx.onKey("ArrowUp", keyEvent("ArrowUp", false))).toBe(false);

    expect(ctx.onKey("Escape", keyEvent("Escape", false))).toBe(true);
    expect(ctx.dismiss).toHaveBeenCalledTimes(1);

    // Ctrl+Space triggers prediction manually
    expect(ctx.onKey(" ", keyEvent(" ", false, { ctrlKey: true }))).toBe(true);
    expect(ctx.triggerManual).toHaveBeenCalledTimes(1);
  });

  it("submits normally on Enter even when inline ghost prediction is visible", () => {
    const visibleGhost = setupWithAutocomplete({
      prompt: "部署前检查",
      autocompleteActive: true,
    });
    expect(visibleGhost.onKey("Enter", keyEvent("Enter", false))).toBe(true);
    expect(visibleGhost.acceptInlinePrediction).not.toHaveBeenCalled();
    expect(visibleGhost.dismiss).toHaveBeenCalledTimes(1);
    expect(visibleGhost.submitComposer).toHaveBeenCalledTimes(1);

    // Modifier-key send (e.g. Ctrl+Enter with mod-enter shortcut) also submits cleanly
    const modifierSend = setupWithAutocomplete({
      prompt: "实现时",
      autocompleteActive: true,
      sendShortcut: "mod-enter",
    });
    expect(modifierSend.onKey("Enter", keyEvent("Enter", false, { ctrlKey: true }))).toBe(true);
    expect(modifierSend.acceptInlinePrediction).not.toHaveBeenCalled();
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
    expect(withMenu.acceptInlinePrediction).not.toHaveBeenCalled();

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
    expect(withSuggestion.acceptInlinePrediction).not.toHaveBeenCalled();

    const inCode = setupWithAutocomplete({ prompt: "const a = 1", inCodeBlock: true });
    expect(inCode.onKey("Tab", keyEvent("Tab", false))).toBe(false);
    expect(inCode.acceptInlinePrediction).not.toHaveBeenCalled();

    const composing = setupWithAutocomplete({ prompt: "实现时" });
    const imeTab = keyEvent("Tab", false, { isComposing: true });
    expect(composing.onKey("Tab", imeTab)).toBe(false);
    expect(composing.acceptInlinePrediction).not.toHaveBeenCalled();
  });
});
