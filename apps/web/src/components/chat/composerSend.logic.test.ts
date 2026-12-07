import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { describe, expect, it } from "vite-plus/test";
import type { ComposerThreadDraftState } from "../../composerDraftStore";
import { threadContextRecord } from "@t3tools/shared/composerContextReferences";
import {
  composerDraftContentChanged,
  disallowedProviderSendBlock,
  isPendingQuestionAnswer,
  multipleModelSendBlock,
  sideChatProviderBlock,
} from "./composerSend.logic";

const local = EnvironmentId.make("local");
const localThread = threadContextRecord(scopeThreadRef(local, ThreadId.make("a")), "Local");

it("detects draft edits during upload preparation without treating upload metadata as an edit", () => {
  const image = {
    type: "image" as const,
    id: "image",
    name: "a.png",
    mimeType: "image/png",
    sizeBytes: 1,
    previewUrl: "blob:image",
    file: new File(["before"], "a.png", { type: "image/png" }),
  };
  const draft: ComposerThreadDraftState = {
    prompt: "before",
    images: [image],
    files: [
      {
        type: "file",
        id: "file",
        name: "a.pdf",
        mimeType: "application/pdf",
        sizeBytes: 1,
        file: null,
      },
    ],
    nonPersistedImageIds: [],
    persistedAttachments: [],
    terminalContexts: [],
    previewAnnotations: [],
    reviewComments: [],
    threadContexts: [],
    environmentContexts: [],
    replyTo: null,
    modelSelectionByProvider: {},
    activeProvider: null,
    runtimeMode: null,
    interactionMode: null,
  };
  expect(
    composerDraftContentChanged(draft, {
      ...draft,
      files: [{ ...draft.files[0]!, uploadedAttachmentId: "upload", uploadEnvironmentId: local }],
    }),
  ).toBe(false);
  expect(composerDraftContentChanged(draft, { ...draft, prompt: "after" })).toBe(true);
  expect(composerDraftContentChanged(draft, { ...draft, files: [] })).toBe(true);
  expect(composerDraftContentChanged(draft, { ...draft, threadContexts: [localThread] })).toBe(
    true,
  );
  expect(composerDraftContentChanged(draft, { ...draft, images: [{ ...image }] })).toBe(false);
  expect(
    composerDraftContentChanged(draft, {
      ...draft,
      images: [{ ...image, file: new File(["after"], "a.png", { type: "image/png" }) }],
    }),
  ).toBe(true);
});

describe("multipleModelSendBlock", () => {
  const ready = {
    selectionCount: 2,
    serverSupportsWorktreeBootstrap: true,
    isLocalDraftThread: true,
    isGitRepo: true,
    branch: "main",
  };

  it("lets a new Git draft with a branch and models start", () => {
    expect(multipleModelSendBlock(ready)).toBeNull();
  });

  it("asks for a server update before checking the draft", () => {
    expect(
      multipleModelSendBlock({
        ...ready,
        serverSupportsWorktreeBootstrap: false,
        isGitRepo: false,
      }),
    ).toBe("server-outdated");
  });

  it.each([
    { isLocalDraftThread: false },
    { isGitRepo: false },
    { branch: null },
    { selectionCount: 0 },
  ])("needs a new Git thread with a branch and models (%o)", (override) => {
    expect(multipleModelSendBlock({ ...ready, ...override })).toBe("needs-new-git-thread");
  });
});

describe("disallowedProviderSendBlock", () => {
  it("blocks a single-model send whose resolved driver is not shipped", () => {
    expect(disallowedProviderSendBlock("codex")).toBeNull();
    expect(disallowedProviderSendBlock("claudeAgent")).toBeNull();
    expect(disallowedProviderSendBlock("antigravity")).toBeNull();
    expect(disallowedProviderSendBlock("opencode")).toMatch(/not available in this build/);
    expect(disallowedProviderSendBlock(null)).toMatch(/not available in this build/);
  });
});

describe("sideChatProviderBlock", () => {
  it("never starts /side with an initial message on a disallowed driver", () => {
    let sideChatStarts = 0;
    const startSideChat = () => {
      sideChatStarts += 1;
      return true;
    };
    const trySideChat = (driver: string, sendsInitialMessage: boolean) => {
      if (sideChatProviderBlock({ driver, sendsInitialMessage }) === null) startSideChat();
    };

    trySideChat("pi", true);
    expect(sideChatStarts).toBe(0);

    // An allowed driver and an empty side chat still start; an answer to an
    // open question returns before this side-chat branch is reached.
    trySideChat("codex", true);
    trySideChat("pi", false);
    expect(sideChatStarts).toBe(2);
  });

  it("keeps an open question's reply outside the side-chat provider gate", () => {
    let answers = 0;
    let sideChatStarts = 0;
    const route = {
      answeringPendingUserInput: true,
      startsSideChat: false,
      directAnnotation: false,
    };
    if (isPendingQuestionAnswer(route)) {
      answers += 1;
    } else if (sideChatProviderBlock({ driver: "pi", sendsInitialMessage: true }) === null) {
      sideChatStarts += 1;
    }
    expect(answers).toBe(1);
    expect(sideChatStarts).toBe(0);
  });
});
