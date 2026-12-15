import {
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { createModelSelection } from "@t3tools/shared/model";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";
import { useComposerSend } from "../../components/chat/useComposerSend";
import { useImplementPlanInNewThread } from "../../components/chat/useProposedPlanSend";
import type { SideChatMessage } from "../../components/chat/useSideChat";
import {
  composerTargetKey,
  useComposerDraftStore,
  type ComposerFileAttachment,
} from "../../composerDraftStore";
import type { ComposerHandleRef } from "../../composerHandleContext";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentPresentations } from "../../state/presentation";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { threadEnvironment } from "../../state/threads";
import { useMemoryAssistStore, type SelectedMemoryItem } from "../memory-assist/memoryAssistStore";
import {
  encodeLibrarySnippetMentionItemId,
  encodeMcpToolMentionItemId,
  encodeSlackThreadMentionItemId,
} from "./mentionItems";
import { useWorkbenchMentionStore } from "./workbenchMentionStore";

const ENV_ID = EnvironmentId.make("env-local");
const THREAD_ID = ThreadId.make("thread-plan-send");
const PROJECT_ID = ProjectId.make("proj-plan-send");
const CODEX_INSTANCE_ID = ProviderInstanceId.make("codex");
const CODEX_SELECTION = createModelSelection(CODEX_INSTANCE_ID, "gpt-5.4");
const ROUTE_KEY = `${ENV_ID}:${THREAD_ID}`;

const harnessMocks = vi.hoisted(() => ({
  startTurnCalls: [] as Array<Record<string, unknown>>,
  createThreadCalls: [] as Array<Record<string, unknown>>,
  sideChatMessages: [] as Array<SideChatMessage | undefined>,
  threadErrors: [] as Array<{ threadId: string | null; error: string | null }>,
  navigateCalls: [] as unknown[],
  uploadedAttachments: [] as ComposerFileAttachment[],
  nextStartTurnFailure: null as Error | null,
}));

vi.mock(import("../../lib/attachmentUploadQueue"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    startAttachmentUpload: ((input: { image: ComposerFileAttachment }) => {
      harnessMocks.uploadedAttachments.push(input.image);
    }) as never,
    awaitAttachmentUploads: (async () => undefined) as never,
    refreshExpiredAttachmentUploads: (async () => undefined) as never,
    getUploadedAttachments: ((input: { images: readonly ComposerFileAttachment[] }) =>
      input.images.map((image, idx) => ({
        type: "file" as const,
        id: `uploaded-wb-${String(idx)}`,
        name: image.name,
        mimeType: image.mimeType,
        sizeBytes: image.sizeBytes,
      }))) as never,
    releaseAttachmentUpload: (() => undefined) as never,
  };
});

vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof import("@tanstack/react-router")>()),
  useNavigate: () => async (args: unknown) => {
    harnessMocks.navigateCalls.push(args);
  },
}));

vi.mock("../../state/session", async (original) => ({
  ...(await original<typeof import("../../state/session")>()),
  readEnvironmentScope: () => true,
  useEnvironmentScope: () => true,
}));

vi.mock("../../state/use-orchestration-command", () => ({
  useOrchestrationCommand: (command: unknown) => async (payload: Record<string, unknown>) => {
    if (command === threadEnvironment.startTurn) {
      harnessMocks.startTurnCalls.push(payload);
      if (harnessMocks.nextStartTurnFailure !== null) {
        const err = harnessMocks.nextStartTurnFailure;
        harnessMocks.nextStartTurnFailure = null;
        return AsyncResult.failure(Cause.fail(err));
      }
    } else if (command === threadEnvironment.create) {
      harnessMocks.createThreadCalls.push(payload);
    }
    return { _tag: "Success" as const, value: undefined };
  },
}));

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => async () => ({ _tag: "Success" as const, value: undefined }),
}));

vi.mock("../../components/ChatView.logic", async (original) => ({
  ...(await original<typeof import("../../components/ChatView.logic")>()),
  waitForStartedServerThread: async () => undefined,
}));

function makeMemory(id: string): SelectedMemoryItem {
  return {
    key: `memory:bank-1:${id}`,
    ref: { kind: "memory", bankId: "bank-1", id },
    badge: "记忆",
    bankId: "bank-1",
    title: `架构记忆 ${id}`,
    text: `重要约定 ${id}`,
    context: null,
  };
}

function makePage(id: string, title = `知识页 ${id}`): SelectedMemoryItem {
  return {
    key: `page:bank-1:${id}`,
    ref: { kind: "page", bankId: "bank-1", id },
    badge: "知识页",
    bankId: "bank-1",
    title,
    text: "",
    context: null,
  };
}

function makeReflect(id: string, title = `反思 ${id}`): SelectedMemoryItem {
  return {
    key: `reflect:bank-1:${id}`,
    ref: { kind: "reflect", bankId: "bank-1", id },
    badge: "反思",
    bankId: "bank-1",
    title,
    text: `结论 ${id}`,
    context: title,
  };
}

function countKnowledgeRecords(records: readonly unknown[] | undefined): number {
  return (records ?? []).filter(
    (record) =>
      typeof record === "object" &&
      record !== null &&
      "kind" in record &&
      (record as { kind?: unknown }).kind === "hindsight-knowledge",
  ).length;
}

function makeStubHarnessProps(options: {
  readonly promptRef: { current: string };
  readonly showPlanFollowUpPrompt: boolean;
  readonly onSideChat?: (message: SideChatMessage | undefined) => Promise<boolean>;
}) {
  const draftTarget = scopeThreadRef(ENV_ID, THREAD_ID);
  const composerRef = {
    current: {
      getSendContext: () => ({
        prompt: options.promptRef.current,
        images: [],
        files: [],
        terminalContexts: [],
        previewAnnotations: [],
        reviewComments: [],
        threadContexts: [],
        environmentContexts: [],
        providerAvailable: true,
        selectedProvider: ProviderDriverKind.make("codex"),
        selectedModel: "gpt-5.4",
        selectedProviderModels: [],
        selectedPromptEffort: null,
        selectedModelSelection: CODEX_SELECTION,
        interactionMode: "plan" as const,
        interactionModeEnabled: true,
        multipleModelSelections: null,
        shownPendingApprovalIds: [],
        answeringPendingUserInput: false,
      }),
      validateProviderInput: () => true,
      hasPendingAttachments: () => false,
      resetCursorState: () => undefined,
    },
  } as unknown as ComposerHandleRef;

  const activeThread = {
    id: THREAD_ID,
    environmentId: ENV_ID,
    projectId: PROJECT_ID,
    title: "Plan thread",
    modelSelection: CODEX_SELECTION,
    worktreePath: null,
    activeProviderThreadId: "pt-1",
    createdAt: "2026-12-07T00:00:00Z",
  } as never;

  const activeProject = {
    id: PROJECT_ID,
    environmentId: ENV_ID,
    title: "Demo project",
    workspaceRoot: "/work/demo",
  } as never;

  const activeProposedPlan = options.showPlanFollowUpPrompt
    ? {
        id: "plan-1",
        planMarkdown: "# Plan\n1. Do the thing",
      }
    : null;

  return {
    draftTarget,
    composerRef,
    activeThread,
    activeProject,
    activeProposedPlan: activeProposedPlan as never,
  };
}

function createHarnessCleanup(): Disposable {
  return {
    [Symbol.dispose]() {
      harnessMocks.startTurnCalls.length = 0;
      harnessMocks.createThreadCalls.length = 0;
      harnessMocks.nextStartTurnFailure = null;
      harnessMocks.sideChatMessages.length = 0;
      harnessMocks.threadErrors.length = 0;
      harnessMocks.navigateCalls.length = 0;
      useWorkbenchMentionStore.setState({ byDraftKey: {} });
      useMemoryAssistStore.setState({ selectedByDraft: {}, reflectByDraft: {} });
      useComposerDraftStore.getState().clearComposerContent(scopeThreadRef(ENV_ID, THREAD_ID));
      vi.restoreAllMocks();
    },
  };
}

describe("composer workbench send integration (Items 4 & 8)", () => {
  it("attaches inline page index AND uploaded memory/reflect markdown attachments on Plan Implement (empty text), Plan Refine, Implement in new thread, and /side", async () => {
    using _cleanup = createHarnessCleanup();
    harnessMocks.uploadedAttachments.length = 0;
    const presentationsAtom = environmentPresentations.presentationsAtom;
    const envPresentationAtom = environmentPresentations.presentationAtom(ENV_ID);
    const originalGet = appAtomRegistry.get.bind(appAtomRegistry);
    vi.spyOn(appAtomRegistry, "get").mockImplementation((atom) => {
      if (atom === localEnvironmentIdAtom) return ENV_ID as never;
      if (atom === presentationsAtom) {
        return new Map([
          [ENV_ID, { serverConfig: { environment: { capabilities: {} } } }],
        ]) as never;
      }
      if (atom === envPresentationAtom) {
        return { serverConfig: { environment: { capabilities: {} } } } as never;
      }
      return originalGet(atom as never);
    });

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/workbench/mentions/expand")) {
        return new Response(
          JSON.stringify({
            blocks: [
              {
                sourceId: "memory",
                delivery: "inline",
                filename: "hindsight-page-index.txt",
                text: "<hindsight_memory>\n1. [知识页 · 架构约定 · bank-1]\npage_id: kp-arch\n</hindsight_memory>",
              },
              {
                sourceId: "memory",
                delivery: "attachment",
                filename: "hindsight-reflect.md",
                text: "# Hindsight 反思结论\n\n- 记忆库：bank-1\n- 问题：反思架构边界\n\n不要改上游服务端。",
              },
              {
                sourceId: "memory",
                delivery: "attachment",
                filename: "hindsight-memories.md",
                text: "# 引用记忆\n\n## 1. 世界 · bank-1\n\n工作台手选记忆内容",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    });

    const promptRef = { current: "" };
    const currentRouteThreadKeyRef = { current: ROUTE_KEY };
    const stub = makeStubHarnessProps({
      promptRef,
      showPlanFollowUpPrompt: true,
      onSideChat: async (message) => {
        harnessMocks.sideChatMessages.push(message);
        return true;
      },
    });
    const draftKey = composerTargetKey(stub.draftTarget);

    let sendFn!: ReturnType<typeof useComposerSend>["onSend"];
    let implementNewThreadFn!: ReturnType<typeof useImplementPlanInNewThread>;

    function Harness() {
      const { onSend } = useComposerSend({
        environmentId: ENV_ID,
        workspaceMissing: false,
        routeThreadKey: ROUTE_KEY,
        currentRouteThreadKeyRef,
        draftId: null,
        draftThread: null,
        activeThread: stub.activeThread,
        activeThreadKey: ROUTE_KEY,
        activeThreadBranch: null,
        activeProject: stub.activeProject,
        workspaceRoot: "/work/demo",
        latestCompactionId: null,
        activeProjectIsScratch: false,
        activeProjectDefaultModelSelection: null,
        activeProposedPlan: stub.activeProposedPlan,
        activeMessageCount: 2,
        isServerThread: true,
        isLocalDraftThread: false,
        isGitRepo: false,
        knownIsGitRepo: false,
        phase: "ready",
        runtimeMode: "full-access",
        sendEnvMode: "local",
        worktreeRepositories: undefined,
        startFromOrigin: false,
        localCheckoutBranchMismatch: null,
        logicalProjectEnvironments: [],
        providerInstanceEntries: [],
        composerRef: stub.composerRef,
        composerDraftTarget: stub.draftTarget,
        promptRef,
        composerImagesRef: { current: [] },
        composerFilesRef: { current: [] },
        composerTerminalContextsRef: { current: [] },
        feedbackUploadsInFlightRef: { current: new Set() },
        queuedRunEdit: { isEditing: false, saveEdit: async () => undefined } as never,
        isRevertingCheckpoint: false,
        threadDetailLoading: false,
        activeEnvironmentUnavailable: false,
        isSendBusy: false,
        sendQueuesBehindSetup: false,
        isDraftHeroState: false,
        panelAnimationsActive: false,
        panelAnimationDurationMs: 0,
        keepFullHistory: false,
        freshSessionAvailable: false,
        resumeCompactionTokens: null,
        showPlanFollowUpPrompt: true,
        usageLimitsKey: ROUTE_KEY,
        usageLimitsOffered: false,
        openUsageLimits: () => false,
        clearUsageLimitsFor: () => undefined,
        needsLoadBalancing: false,
        loadBalancing: {
          refresh: () => undefined,
          refreshSelection: async () => null,
          pending: false,
          environmentId: null,
          failed: false,
        },
        refreshBeforeSend: () => null,
        readPendingEnvironmentChange: () => null,
        pendingApprovals: [],
        respondingRequestIds: [],
        activePendingUserInput: null,
        onAdvanceActivePendingUserInput: () => undefined,
        onRespondToApproval: async () => undefined,
        beginLocalDispatch: () => undefined,
        resetLocalDispatch: () => undefined,
        beginWorktreeSetup: () => undefined,
        captureDraftHeroComposerRect: () => undefined,
        setDockedDraftHeroThreadKey: () => undefined,
        setSetupQueueSendThreadKey: () => undefined,
        setOptimisticUserMessages: () => undefined,
        optimisticBlobPreviews: { track: () => undefined, release: () => undefined },
        setFeedbackSubmissionsByThreadKey: () => undefined,
        setThreadError: (threadId, error) => {
          harnessMocks.threadErrors.push({ threadId, error });
        },
        setKeepFullHistory: () => undefined,
        anchorNewTurn: () => undefined,
        acknowledgeActiveThreadWoke: () => undefined,
        handleInteractionModeChange: () => undefined,
        onSideChat: async (message) => {
          harnessMocks.sideChatMessages.push(message);
          return true;
        },
        sideChatDisabledReason: null,
        handleNewThreadInActiveProject: () => undefined,
        persistThreadSettingsForNextTurn: async () => AsyncResult.success(undefined),
        linkCheckoutPullRequest: () => undefined,
      });
      const onImplementNewThread = useImplementPlanInNewThread({
        environmentId: ENV_ID,
        routeThreadKey: ROUTE_KEY,
        activeThread: stub.activeThread,
        activeThreadBranch: null,
        activeProposedPlan: stub.activeProposedPlan,
        isServerThread: true,
        isSendBusy: false,
        composerRef: stub.composerRef,
        beginLocalDispatch: () => undefined,
        resetLocalDispatch: () => undefined,
        activeProject: stub.activeProject,
        activeEnvironmentUnavailable: false,
        defaultRuntimeMode: "full-access",
        composerDraftTarget: stub.draftTarget,
      });
      sendFn = onSend;
      implementNewThreadFn = onImplementNewThread;
      return null;
    }

    await using _screen = await render(<Harness />);

    const mixedItems = (suffix: string) => [
      makePage("kp-arch", "架构约定"),
      makeMemory(`mem-${suffix}`),
      makeReflect(`ref-${suffix}`, "反思架构边界"),
    ];

    // 1. Plan Implement with EMPTY text + mixed page/memory/reflect -> sends inline page-index AND uploaded .md attachments
    promptRef.current = "";
    useComposerDraftStore.getState().setPrompt(stub.draftTarget, "");
    useMemoryAssistStore.getState().setItems(draftKey, mixedItems("plan-impl"));
    await act(async () => {
      await sendFn();
    });
    expect(harnessMocks.startTurnCalls).toHaveLength(1);
    const implInput = (harnessMocks.startTurnCalls[0] as { input: Record<string, unknown> }).input;
    expect(implInput.interactionMode).toBe("default");
    expect(implInput.sourceProposedPlan).toEqual({ threadId: THREAD_ID, planId: "plan-1" });
    const implMsg = implInput.message as {
      attachments?: Array<{ name?: string; mimeType?: string }>;
      context?: { records: unknown[] };
    };
    expect(countKnowledgeRecords(implMsg.context?.records)).toBe(1);
    expect(implMsg.attachments?.map((item) => item.name)).toEqual([
      "hindsight-reflect.md",
      "hindsight-memories.md",
    ]);
    expect(implMsg.attachments?.every((item) => item.mimeType === "text/markdown")).toBe(true);
    expect(useMemoryAssistStore.getState().getSelectedItems(draftKey)).toEqual([]);

    // 2. Plan Refine with text + mixed page/memory/reflect -> sends interactionMode="plan" + inline record AND .md attachments
    promptRef.current = "请把第二阶段拆分得更细";
    useComposerDraftStore.getState().setPrompt(stub.draftTarget, promptRef.current);
    useMemoryAssistStore.getState().setItems(draftKey, mixedItems("plan-refine"));
    await act(async () => {
      await sendFn();
    });
    expect(harnessMocks.startTurnCalls).toHaveLength(2);
    const refineInput = (harnessMocks.startTurnCalls[1] as { input: Record<string, unknown> })
      .input;
    expect(refineInput.interactionMode).toBe("plan");
    const refineMsg = refineInput.message as {
      attachments?: Array<{ name?: string; mimeType?: string }>;
      context?: { records: unknown[] };
    };
    expect(countKnowledgeRecords(refineMsg.context?.records)).toBe(1);
    expect(refineMsg.attachments?.map((item) => item.name)).toEqual([
      "hindsight-reflect.md",
      "hindsight-memories.md",
    ]);

    // 3. Implement in a new thread -> sends inline page-index AND uploaded .md attachments for the new thread ID
    useMemoryAssistStore.getState().setItems(draftKey, mixedItems("plan-new-thread"));
    await act(async () => {
      await implementNewThreadFn();
    });
    expect(harnessMocks.createThreadCalls).toHaveLength(1);
    expect(harnessMocks.startTurnCalls).toHaveLength(3);
    const newThreadInput = (harnessMocks.startTurnCalls[2] as { input: Record<string, unknown> })
      .input;
    const newThreadMsg = newThreadInput.message as {
      attachments?: Array<{ name?: string; mimeType?: string }>;
      context?: { records: unknown[] };
    };
    expect(countKnowledgeRecords(newThreadMsg.context?.records)).toBe(1);
    expect(newThreadMsg.attachments?.map((item) => item.name)).toEqual([
      "hindsight-reflect.md",
      "hindsight-memories.md",
    ]);
    expect(useMemoryAssistStore.getState().getSelectedItems(draftKey)).toEqual([]);

    // 4. /side with prompt + mixed page/memory/reflect -> sends inline record AND uploaded .md attachments to onSideChat
    promptRef.current = "/side 顺手查一下缓存问题";
    useComposerDraftStore.getState().setPrompt(stub.draftTarget, promptRef.current);
    useMemoryAssistStore.getState().setItems(draftKey, mixedItems("side-mem"));
    await act(async () => {
      await sendFn();
    });
    expect(harnessMocks.sideChatMessages).toHaveLength(1);
    expect(countKnowledgeRecords(harnessMocks.sideChatMessages[0]?.context?.records)).toBe(1);
    expect(
      (
        harnessMocks.sideChatMessages[0]?.attachments as
          | Array<{ name?: string; mimeType?: string }>
          | undefined
      )?.map((item) => item.name),
    ).toEqual(["hindsight-reflect.md", "hindsight-memories.md"]);
  });

  it("aborts and preserves newly typed draft and newly added mention if user edits while Sidecar preparation is in flight", async () => {
    using _cleanup = createHarnessCleanup();
    const presentationsAtom = environmentPresentations.presentationsAtom;
    const originalGet = appAtomRegistry.get.bind(appAtomRegistry);
    vi.spyOn(appAtomRegistry, "get").mockImplementation((atom) => {
      if (atom === localEnvironmentIdAtom) return ENV_ID as never;
      if (atom === presentationsAtom) {
        return new Map([
          [ENV_ID, { serverConfig: { environment: { capabilities: {} } } }],
        ]) as never;
      }
      return originalGet(atom as never);
    });

    const prepareDeferred = Promise.withResolvers<Response>();
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/workbench/hindsight/thread/pinned-pages/prepare-send")) {
        return prepareDeferred.promise;
      }
      return new Response("not found", { status: 404 });
    });

    const promptRef = { current: "初始消息" };
    const currentRouteThreadKeyRef = { current: ROUTE_KEY };
    const stub = makeStubHarnessProps({
      promptRef,
      showPlanFollowUpPrompt: false,
    });
    const draftKey = composerTargetKey(stub.draftTarget);
    useComposerDraftStore.getState().setPrompt(stub.draftTarget, "初始消息");

    let sendFn!: ReturnType<typeof useComposerSend>["onSend"];
    function Harness() {
      const { onSend } = useComposerSend({
        environmentId: ENV_ID,
        workspaceMissing: false,
        routeThreadKey: ROUTE_KEY,
        currentRouteThreadKeyRef,
        draftId: null,
        draftThread: null,
        activeThread: stub.activeThread,
        activeThreadKey: ROUTE_KEY,
        activeThreadBranch: null,
        activeProject: stub.activeProject,
        workspaceRoot: "/work/demo",
        latestCompactionId: null,
        activeProjectIsScratch: false,
        activeProjectDefaultModelSelection: null,
        activeProposedPlan: null,
        activeMessageCount: 2,
        isServerThread: true,
        isLocalDraftThread: false,
        isGitRepo: false,
        knownIsGitRepo: false,
        phase: "ready",
        runtimeMode: "full-access",
        sendEnvMode: "local",
        worktreeRepositories: undefined,
        startFromOrigin: false,
        localCheckoutBranchMismatch: null,
        logicalProjectEnvironments: [],
        providerInstanceEntries: [],
        composerRef: stub.composerRef,
        composerDraftTarget: stub.draftTarget,
        promptRef,
        composerImagesRef: { current: [] },
        composerFilesRef: { current: [] },
        composerTerminalContextsRef: { current: [] },
        feedbackUploadsInFlightRef: { current: new Set() },
        queuedRunEdit: { isEditing: false, saveEdit: async () => undefined } as never,
        isRevertingCheckpoint: false,
        threadDetailLoading: false,
        activeEnvironmentUnavailable: false,
        isSendBusy: false,
        sendQueuesBehindSetup: false,
        isDraftHeroState: false,
        panelAnimationsActive: false,
        panelAnimationDurationMs: 0,
        keepFullHistory: false,
        freshSessionAvailable: false,
        resumeCompactionTokens: null,
        showPlanFollowUpPrompt: false,
        usageLimitsKey: ROUTE_KEY,
        usageLimitsOffered: false,
        openUsageLimits: () => false,
        clearUsageLimitsFor: () => undefined,
        needsLoadBalancing: false,
        loadBalancing: {
          refresh: () => undefined,
          refreshSelection: async () => null,
          pending: false,
          environmentId: null,
          failed: false,
        },
        refreshBeforeSend: () => null,
        readPendingEnvironmentChange: () => null,
        pendingApprovals: [],
        respondingRequestIds: [],
        activePendingUserInput: null,
        onAdvanceActivePendingUserInput: () => undefined,
        onRespondToApproval: async () => undefined,
        beginLocalDispatch: () => undefined,
        resetLocalDispatch: () => undefined,
        beginWorktreeSetup: () => undefined,
        captureDraftHeroComposerRect: () => undefined,
        setDockedDraftHeroThreadKey: () => undefined,
        setSetupQueueSendThreadKey: () => undefined,
        setOptimisticUserMessages: () => undefined,
        optimisticBlobPreviews: { track: () => undefined, release: () => undefined },
        setFeedbackSubmissionsByThreadKey: () => undefined,
        setThreadError: (threadId, error) => {
          harnessMocks.threadErrors.push({ threadId, error });
        },
        setKeepFullHistory: () => undefined,
        anchorNewTurn: () => undefined,
        acknowledgeActiveThreadWoke: () => undefined,
        handleInteractionModeChange: () => undefined,
        onSideChat: undefined,
        sideChatDisabledReason: null,
        handleNewThreadInActiveProject: () => undefined,
        persistThreadSettingsForNextTurn: async () => AsyncResult.success(undefined),
        linkCheckoutPullRequest: () => undefined,
      });
      sendFn = onSend;
      return null;
    }

    await using _screen = await render(<Harness />);

    // Trigger send (pauses while Sidecar prepare-send is pending)
    const sendPromise = sendFn();

    // While waiting for Sidecar, user types extra text and adds a new workbench mention
    promptRef.current = "初始消息 + 等待期间新增文字";
    useComposerDraftStore.getState().setPrompt(stub.draftTarget, promptRef.current);
    useWorkbenchMentionStore.getState().addMention(draftKey, {
      sourceId: "dingtalk",
      itemId: "new-msg-1",
      label: "新选钉钉消息",
    });

    prepareDeferred.resolve(
      new Response(JSON.stringify({ shouldInject: false }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    await act(async () => {
      await sendPromise;
    });

    // Must NOT have started a turn, and MUST preserve the user's newly typed prompt & mention
    expect(harnessMocks.startTurnCalls).toHaveLength(0);
    expect(useComposerDraftStore.getState().getComposerDraft(stub.draftTarget)?.prompt).toBe(
      "初始消息 + 等待期间新增文字",
    );
    expect(promptRef.current).toBe("初始消息 + 等待期间新增文字");
    expect(
      useWorkbenchMentionStore
        .getState()
        .getMentions(draftKey)
        .map((c) => c.itemId),
    ).toEqual(["new-msg-1"]);
    expect(harnessMocks.threadErrors.at(-1)?.error).toContain("Draft changed while preparing");
  });

  it("sends mixed page index inline + memory/reflect markdown attachments on normal send", async () => {
    using _cleanup = createHarnessCleanup();
    harnessMocks.uploadedAttachments.length = 0;
    const presentationsAtom = environmentPresentations.presentationsAtom;
    const originalGet = appAtomRegistry.get.bind(appAtomRegistry);
    vi.spyOn(appAtomRegistry, "get").mockImplementation((atom) => {
      if (atom === localEnvironmentIdAtom) return ENV_ID as never;
      if (atom === presentationsAtom) {
        return new Map([
          [ENV_ID, { serverConfig: { environment: { capabilities: {} } } }],
        ]) as never;
      }
      return originalGet(atom as never);
    });

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/workbench/mentions/expand")) {
        return new Response(
          JSON.stringify({
            blocks: [
              {
                sourceId: "memory",
                delivery: "inline",
                filename: "hindsight-page-index.txt",
                text: "<hindsight_memory>\n1. [知识页 · 架构约定 · bank-1]\npage_id: kp-arch\n</hindsight_memory>",
              },
              {
                sourceId: "memory",
                delivery: "attachment",
                filename: "hindsight-reflect.md",
                text: "# Hindsight 反思结论\n\n- 记忆库：bank-1\n- 问题：如何发布\n\n仅同步 dist。",
              },
              {
                sourceId: "memory",
                delivery: "attachment",
                filename: "hindsight-memories.md",
                text: "# 引用记忆\n\n## 1. 世界 · bank-1\n\n端口 3880。",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/workbench/hindsight/thread/pinned-pages/prepare-send")) {
        return new Response(JSON.stringify({ shouldInject: false }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    });

    const promptRef = { current: "按记忆和知识页帮我执行" };
    const currentRouteThreadKeyRef = { current: ROUTE_KEY };
    const stub = makeStubHarnessProps({
      promptRef,
      showPlanFollowUpPrompt: false,
    });
    const draftKey = composerTargetKey(stub.draftTarget);
    useComposerDraftStore.getState().setPrompt(stub.draftTarget, promptRef.current);
    useMemoryAssistStore
      .getState()
      .setItems(draftKey, [
        makePage("kp-arch", "架构约定"),
        makeMemory("normal-mem"),
        makeReflect("normal-ref", "如何发布"),
      ]);

    let sendFn!: ReturnType<typeof useComposerSend>["onSend"];
    function Harness() {
      const { onSend } = useComposerSend({
        environmentId: ENV_ID,
        workspaceMissing: false,
        routeThreadKey: ROUTE_KEY,
        currentRouteThreadKeyRef,
        draftId: null,
        draftThread: null,
        activeThread: stub.activeThread,
        activeThreadKey: ROUTE_KEY,
        activeThreadBranch: null,
        activeProject: stub.activeProject,
        workspaceRoot: "/work/demo",
        latestCompactionId: null,
        activeProjectIsScratch: false,
        activeProjectDefaultModelSelection: null,
        activeProposedPlan: null,
        activeMessageCount: 2,
        isServerThread: true,
        isLocalDraftThread: false,
        isGitRepo: false,
        knownIsGitRepo: false,
        phase: "ready",
        runtimeMode: "full-access",
        sendEnvMode: "local",
        worktreeRepositories: undefined,
        startFromOrigin: false,
        localCheckoutBranchMismatch: null,
        logicalProjectEnvironments: [],
        providerInstanceEntries: [],
        composerRef: stub.composerRef,
        composerDraftTarget: stub.draftTarget,
        promptRef,
        composerImagesRef: { current: [] },
        composerFilesRef: { current: [] },
        composerTerminalContextsRef: { current: [] },
        feedbackUploadsInFlightRef: { current: new Set() },
        queuedRunEdit: { isEditing: false, saveEdit: async () => undefined } as never,
        isRevertingCheckpoint: false,
        threadDetailLoading: false,
        activeEnvironmentUnavailable: false,
        isSendBusy: false,
        sendQueuesBehindSetup: false,
        isDraftHeroState: false,
        panelAnimationsActive: false,
        panelAnimationDurationMs: 0,
        keepFullHistory: false,
        freshSessionAvailable: false,
        resumeCompactionTokens: null,
        showPlanFollowUpPrompt: false,
        usageLimitsKey: ROUTE_KEY,
        usageLimitsOffered: false,
        openUsageLimits: () => false,
        clearUsageLimitsFor: () => undefined,
        needsLoadBalancing: false,
        loadBalancing: {
          refresh: () => undefined,
          refreshSelection: async () => null,
          pending: false,
          environmentId: null,
          failed: false,
        },
        refreshBeforeSend: () => null,
        readPendingEnvironmentChange: () => null,
        pendingApprovals: [],
        respondingRequestIds: [],
        activePendingUserInput: null,
        onAdvanceActivePendingUserInput: () => undefined,
        onRespondToApproval: async () => undefined,
        beginLocalDispatch: () => undefined,
        resetLocalDispatch: () => undefined,
        beginWorktreeSetup: () => undefined,
        captureDraftHeroComposerRect: () => undefined,
        setDockedDraftHeroThreadKey: () => undefined,
        setSetupQueueSendThreadKey: () => undefined,
        setOptimisticUserMessages: () => undefined,
        optimisticBlobPreviews: { track: () => undefined, release: () => undefined },
        setFeedbackSubmissionsByThreadKey: () => undefined,
        setThreadError: (threadId, error) => {
          harnessMocks.threadErrors.push({ threadId, error });
        },
        setKeepFullHistory: () => undefined,
        anchorNewTurn: () => undefined,
        acknowledgeActiveThreadWoke: () => undefined,
        handleInteractionModeChange: () => undefined,
        onSideChat: undefined,
        sideChatDisabledReason: null,
        handleNewThreadInActiveProject: () => undefined,
        persistThreadSettingsForNextTurn: async () => AsyncResult.success(undefined),
        linkCheckoutPullRequest: () => undefined,
      });
      sendFn = onSend;
      return null;
    }

    await using _screen = await render(<Harness />);
    await act(async () => {
      await sendFn();
    });

    expect(harnessMocks.startTurnCalls).toHaveLength(1);
    const sentInput = (
      harnessMocks.startTurnCalls[0] as {
        input?: {
          message?: {
            text?: string;
            attachments?: Array<{ type?: string; name?: string; mimeType?: string }>;
            context?: { records?: Array<{ kind?: string; label?: string }> };
          };
        };
      }
    ).input;
    expect(sentInput?.message?.attachments?.map((item) => item.name)).toEqual([
      "hindsight-reflect.md",
      "hindsight-memories.md",
    ]);
    expect(
      sentInput?.message?.attachments?.every((item) => item.mimeType === "text/markdown"),
    ).toBe(true);
    const knowledgeRecords = (sentInput?.message?.context?.records ?? []).filter(
      (record) => record.kind === "hindsight-knowledge",
    );
    expect(knowledgeRecords).toHaveLength(1);
    expect(knowledgeRecords[0]?.label).toBe("知识页 · 架构约定");
    expect(useMemoryAssistStore.getState().getSelectedItems(draftKey)).toEqual([]);
  });

  it("sends library mentions as uploaded markdown file attachments and clears draft mentions", async () => {
    using _cleanup = createHarnessCleanup();
    harnessMocks.uploadedAttachments.length = 0;
    const presentationsAtom = environmentPresentations.presentationsAtom;
    const originalGet = appAtomRegistry.get.bind(appAtomRegistry);
    vi.spyOn(appAtomRegistry, "get").mockImplementation((atom) => {
      if (atom === localEnvironmentIdAtom) return ENV_ID as never;
      if (atom === presentationsAtom) {
        return new Map([
          [ENV_ID, { serverConfig: { environment: { capabilities: {} } } }],
        ]) as never;
      }
      return originalGet(atom as never);
    });

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/workbench/mentions/expand")) {
        return new Response(
          JSON.stringify({
            blocks: [
              {
                sourceId: "library",
                filename: "auth.md",
                title: "鉴权规范",
                text: "# 鉴权规范\n\n使用短期访问令牌。",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/workbench/hindsight/thread/pinned-pages/prepare-send")) {
        return new Response(JSON.stringify({ shouldInject: false }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    });

    const promptRef = { current: "按照本地资料库中的鉴权规范帮我检查代码" };
    const currentRouteThreadKeyRef = { current: ROUTE_KEY };
    const stub = makeStubHarnessProps({
      promptRef,
      showPlanFollowUpPrompt: false,
    });
    const draftKey = composerTargetKey(stub.draftTarget);
    useComposerDraftStore.getState().setPrompt(stub.draftTarget, promptRef.current);
    useWorkbenchMentionStore.getState().addMention(draftKey, {
      sourceId: "library",
      itemId: encodeLibrarySnippetMentionItemId({
        path: "specs/auth.md",
        startLine: 1,
        endLine: 12,
        heading: "鉴权规范",
      }),
      label: "auth.md L1-L12",
      sublabel: "鉴权规范",
    });

    let sendFn!: ReturnType<typeof useComposerSend>["onSend"];
    function Harness() {
      const { onSend } = useComposerSend({
        environmentId: ENV_ID,
        workspaceMissing: false,
        routeThreadKey: ROUTE_KEY,
        currentRouteThreadKeyRef,
        draftId: null,
        draftThread: null,
        activeThread: stub.activeThread,
        activeThreadKey: ROUTE_KEY,
        activeThreadBranch: null,
        activeProject: stub.activeProject,
        workspaceRoot: "/work/demo",
        latestCompactionId: null,
        activeProjectIsScratch: false,
        activeProjectDefaultModelSelection: null,
        activeProposedPlan: null,
        activeMessageCount: 2,
        isServerThread: true,
        isLocalDraftThread: false,
        isGitRepo: false,
        knownIsGitRepo: false,
        phase: "ready",
        runtimeMode: "full-access",
        sendEnvMode: "local",
        worktreeRepositories: undefined,
        startFromOrigin: false,
        localCheckoutBranchMismatch: null,
        logicalProjectEnvironments: [],
        providerInstanceEntries: [],
        composerRef: stub.composerRef,
        composerDraftTarget: stub.draftTarget,
        promptRef,
        composerImagesRef: { current: [] },
        composerFilesRef: { current: [] },
        composerTerminalContextsRef: { current: [] },
        feedbackUploadsInFlightRef: { current: new Set() },
        queuedRunEdit: { isEditing: false, saveEdit: async () => undefined } as never,
        isRevertingCheckpoint: false,
        threadDetailLoading: false,
        activeEnvironmentUnavailable: false,
        isSendBusy: false,
        sendQueuesBehindSetup: false,
        isDraftHeroState: false,
        panelAnimationsActive: false,
        panelAnimationDurationMs: 0,
        keepFullHistory: false,
        freshSessionAvailable: false,
        resumeCompactionTokens: null,
        showPlanFollowUpPrompt: false,
        usageLimitsKey: ROUTE_KEY,
        usageLimitsOffered: false,
        openUsageLimits: () => false,
        clearUsageLimitsFor: () => undefined,
        needsLoadBalancing: false,
        loadBalancing: {
          refresh: () => undefined,
          refreshSelection: async () => null,
          pending: false,
          environmentId: null,
          failed: false,
        },
        refreshBeforeSend: () => null,
        readPendingEnvironmentChange: () => null,
        pendingApprovals: [],
        respondingRequestIds: [],
        activePendingUserInput: null,
        onAdvanceActivePendingUserInput: () => undefined,
        onRespondToApproval: async () => undefined,
        beginLocalDispatch: () => undefined,
        resetLocalDispatch: () => undefined,
        beginWorktreeSetup: () => undefined,
        captureDraftHeroComposerRect: () => undefined,
        setDockedDraftHeroThreadKey: () => undefined,
        setSetupQueueSendThreadKey: () => undefined,
        setOptimisticUserMessages: () => undefined,
        optimisticBlobPreviews: { track: () => undefined, release: () => undefined },
        setFeedbackSubmissionsByThreadKey: () => undefined,
        setThreadError: (threadId, error) => {
          harnessMocks.threadErrors.push({ threadId, error });
        },
        setKeepFullHistory: () => undefined,
        anchorNewTurn: () => undefined,
        acknowledgeActiveThreadWoke: () => undefined,
        handleInteractionModeChange: () => undefined,
        onSideChat: undefined,
        sideChatDisabledReason: null,
        handleNewThreadInActiveProject: () => undefined,
        persistThreadSettingsForNextTurn: async () => AsyncResult.success(undefined),
        linkCheckoutPullRequest: () => undefined,
      });
      sendFn = onSend;
      return null;
    }

    await using _screen = await render(<Harness />);
    await act(async () => {
      await sendFn();
    });

    expect(harnessMocks.startTurnCalls).toHaveLength(1);
    const sentInput = (
      harnessMocks.startTurnCalls[0] as {
        input?: {
          message?: {
            attachments?: readonly unknown[];
            context?: { records?: readonly unknown[] };
          };
        };
      }
    ).input;
    const attachments = sentInput?.message?.attachments ?? [];
    expect(attachments).toHaveLength(1);
    expect(attachments[0]).toMatchObject({
      type: "file",
      name: "library-鉴权规范.md",
      mimeType: "text/markdown",
    });
    expect(sentInput?.message?.context?.records ?? []).toEqual([]);
    expect(harnessMocks.uploadedAttachments.map((file) => file.name)).toContain(
      "library-鉴权规范.md",
    );
    expect(useWorkbenchMentionStore.getState().getMentions(draftKey)).toEqual([]);
  });

  it("sends mcp-tool mentions inline without /mentions/expand or file attachments, consumes on success, and restores on send failure", async () => {
    using _cleanup = createHarnessCleanup();
    harnessMocks.uploadedAttachments.length = 0;
    const presentationsAtom = environmentPresentations.presentationsAtom;
    const originalGet = appAtomRegistry.get.bind(appAtomRegistry);
    vi.spyOn(appAtomRegistry, "get").mockImplementation((atom) => {
      if (atom === localEnvironmentIdAtom) return ENV_ID as never;
      if (atom === presentationsAtom) {
        return new Map([
          [ENV_ID, { serverConfig: { environment: { capabilities: {} } } }],
        ]) as never;
      }
      return originalGet(atom as never);
    });

    const requestedUrls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      requestedUrls.push(url);
      return new Response("not found", { status: 404 });
    });

    const promptRef = { current: "优先用 hindsight 查一下登录方案" };
    const currentRouteThreadKeyRef = { current: ROUTE_KEY };
    const stub = makeStubHarnessProps({
      promptRef,
      showPlanFollowUpPrompt: false,
    });
    const draftKey = composerTargetKey(stub.draftTarget);
    const mcpChip = {
      sourceId: "mcp-tool" as const,
      itemId: encodeMcpToolMentionItemId("hindsight", "hindsight_recall"),
      label: "hindsight · hindsight_recall",
      sublabel: "Antigravity 原生",
      inlineMcpTool: {
        serverName: "hindsight",
        toolName: "hindsight_recall",
        description: "Recall long-term project memories",
        sourceLabel: "Antigravity 原生",
      },
    };
    useComposerDraftStore.getState().setPrompt(stub.draftTarget, promptRef.current);
    useWorkbenchMentionStore.getState().addMention(draftKey, mcpChip);

    let sendFn!: ReturnType<typeof useComposerSend>["onSend"];
    function Harness() {
      const { onSend } = useComposerSend({
        environmentId: ENV_ID,
        workspaceMissing: false,
        routeThreadKey: ROUTE_KEY,
        currentRouteThreadKeyRef,
        draftId: null,
        draftThread: null,
        activeThread: stub.activeThread,
        activeThreadKey: ROUTE_KEY,
        activeThreadBranch: null,
        activeProject: stub.activeProject,
        workspaceRoot: "/work/demo",
        latestCompactionId: null,
        activeProjectIsScratch: false,
        activeProjectDefaultModelSelection: null,
        activeProposedPlan: null,
        activeMessageCount: 2,
        isServerThread: true,
        isLocalDraftThread: false,
        isGitRepo: false,
        knownIsGitRepo: false,
        phase: "ready",
        runtimeMode: "full-access",
        sendEnvMode: "local",
        worktreeRepositories: undefined,
        startFromOrigin: false,
        localCheckoutBranchMismatch: null,
        logicalProjectEnvironments: [],
        providerInstanceEntries: [],
        composerRef: stub.composerRef,
        composerDraftTarget: stub.draftTarget,
        promptRef,
        composerImagesRef: { current: [] },
        composerFilesRef: { current: [] },
        composerTerminalContextsRef: { current: [] },
        feedbackUploadsInFlightRef: { current: new Set() },
        queuedRunEdit: { isEditing: false, saveEdit: async () => undefined } as never,
        isRevertingCheckpoint: false,
        threadDetailLoading: false,
        activeEnvironmentUnavailable: false,
        isSendBusy: false,
        sendQueuesBehindSetup: false,
        isDraftHeroState: false,
        panelAnimationsActive: false,
        panelAnimationDurationMs: 0,
        keepFullHistory: false,
        freshSessionAvailable: false,
        resumeCompactionTokens: null,
        showPlanFollowUpPrompt: false,
        usageLimitsKey: ROUTE_KEY,
        usageLimitsOffered: false,
        openUsageLimits: () => false,
        clearUsageLimitsFor: () => undefined,
        needsLoadBalancing: false,
        loadBalancing: {
          refresh: () => undefined,
          refreshSelection: async () => null,
          pending: false,
          environmentId: null,
          failed: false,
        },
        refreshBeforeSend: () => null,
        readPendingEnvironmentChange: () => null,
        pendingApprovals: [],
        respondingRequestIds: [],
        activePendingUserInput: null,
        onAdvanceActivePendingUserInput: () => undefined,
        onRespondToApproval: async () => undefined,
        beginLocalDispatch: () => undefined,
        resetLocalDispatch: () => undefined,
        beginWorktreeSetup: () => undefined,
        captureDraftHeroComposerRect: () => undefined,
        setDockedDraftHeroThreadKey: () => undefined,
        setSetupQueueSendThreadKey: () => undefined,
        setOptimisticUserMessages: () => undefined,
        optimisticBlobPreviews: { track: () => undefined, release: () => undefined },
        setFeedbackSubmissionsByThreadKey: () => undefined,
        setThreadError: (threadId, error) => {
          harnessMocks.threadErrors.push({ threadId, error });
        },
        setKeepFullHistory: () => undefined,
        anchorNewTurn: () => undefined,
        acknowledgeActiveThreadWoke: () => undefined,
        handleInteractionModeChange: () => undefined,
        onSideChat: undefined,
        sideChatDisabledReason: null,
        handleNewThreadInActiveProject: () => undefined,
        persistThreadSettingsForNextTurn: async () => AsyncResult.success(undefined),
        linkCheckoutPullRequest: () => undefined,
      });
      sendFn = onSend;
      return null;
    }

    await using _screen = await render(<Harness />);

    // 1. Failure path: startTurn fails -> mcp-tool chip must be restored intact
    harnessMocks.nextStartTurnFailure = new Error("turn start failed");
    await act(async () => {
      await sendFn();
    });
    expect(requestedUrls.some((url) => url.includes("/api/workbench/mentions/expand"))).toBe(false);
    expect(useWorkbenchMentionStore.getState().getMentions(draftKey)).toEqual([mcpChip]);

    // 2. Success path: sends inline workbench-mcp-tool record, zero file attachments, consumes chip
    harnessMocks.startTurnCalls.length = 0;
    await act(async () => {
      await sendFn();
    });
    expect(requestedUrls.some((url) => url.includes("/api/workbench/mentions/expand"))).toBe(false);
    expect(harnessMocks.uploadedAttachments).toEqual([]);
    expect(harnessMocks.startTurnCalls).toHaveLength(1);
    const sentInput = (
      harnessMocks.startTurnCalls[0] as {
        input?: {
          message?: {
            text?: string;
            attachments?: readonly unknown[];
            context?: {
              records?: ReadonlyArray<{
                kind?: string;
                label?: string;
                payload?: Record<string, unknown>;
              }>;
            };
          };
        };
      }
    ).input;
    expect(sentInput?.message?.attachments ?? []).toEqual([]);
    expect(sentInput?.message?.text).toContain("t3-context://v1/workbench-mcp-tool/");
    const records = sentInput?.message?.context?.records ?? [];
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      kind: "workbench-mcp-tool",
      label: "hindsight · hindsight_recall",
      payload: {
        v: 1,
        serverName: "hindsight",
        toolName: "hindsight_recall",
        sourceLabel: "Antigravity 原生",
      },
    });
    expect(useWorkbenchMentionStore.getState().getMentions(draftKey)).toEqual([]);
  });

  it("sends mixed mcp-tool inline context and external library attachment together and consumes both chips", async () => {
    using _cleanup = createHarnessCleanup();
    harnessMocks.uploadedAttachments.length = 0;
    const presentationsAtom = environmentPresentations.presentationsAtom;
    const originalGet = appAtomRegistry.get.bind(appAtomRegistry);
    vi.spyOn(appAtomRegistry, "get").mockImplementation((atom) => {
      if (atom === localEnvironmentIdAtom) return ENV_ID as never;
      if (atom === presentationsAtom) {
        return new Map([
          [ENV_ID, { serverConfig: { environment: { capabilities: {} } } }],
        ]) as never;
      }
      return originalGet(atom as never);
    });

    const expandPayloads: Array<{ mentions?: Array<{ sourceId: string }> }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/workbench/mentions/expand")) {
        expandPayloads.push(
          JSON.parse(String(init?.body ?? "{}")) as { mentions?: Array<{ sourceId: string }> },
        );
        return new Response(
          JSON.stringify({
            blocks: [
              {
                sourceId: "library",
                filename: "auth.md",
                title: "鉴权规范",
                text: "# 鉴权规范\n\n使用短期令牌。",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    });

    const promptRef = { current: "对照鉴权规范并用 exa 搜索最佳实践" };
    const currentRouteThreadKeyRef = { current: ROUTE_KEY };
    const stub = makeStubHarnessProps({
      promptRef,
      showPlanFollowUpPrompt: false,
    });
    const draftKey = composerTargetKey(stub.draftTarget);
    useComposerDraftStore.getState().setPrompt(stub.draftTarget, promptRef.current);
    useWorkbenchMentionStore.getState().setMentions(draftKey, [
      {
        sourceId: "library",
        itemId: encodeLibrarySnippetMentionItemId({
          path: "specs/auth.md",
          startLine: 1,
          endLine: 10,
          heading: "鉴权规范",
        }),
        label: "auth.md L1-L10",
      },
      {
        sourceId: "mcp-tool",
        itemId: encodeMcpToolMentionItemId("exa", "web_search_exa"),
        label: "exa · web_search_exa",
        inlineMcpTool: {
          serverName: "exa",
          toolName: "web_search_exa",
          description: "Search the web",
        },
      },
    ]);

    let sendFn!: ReturnType<typeof useComposerSend>["onSend"];
    function Harness() {
      const { onSend } = useComposerSend({
        environmentId: ENV_ID,
        workspaceMissing: false,
        routeThreadKey: ROUTE_KEY,
        currentRouteThreadKeyRef,
        draftId: null,
        draftThread: null,
        activeThread: stub.activeThread,
        activeThreadKey: ROUTE_KEY,
        activeThreadBranch: null,
        activeProject: stub.activeProject,
        workspaceRoot: "/work/demo",
        latestCompactionId: null,
        activeProjectIsScratch: false,
        activeProjectDefaultModelSelection: null,
        activeProposedPlan: null,
        activeMessageCount: 2,
        isServerThread: true,
        isLocalDraftThread: false,
        isGitRepo: false,
        knownIsGitRepo: false,
        phase: "ready",
        runtimeMode: "full-access",
        sendEnvMode: "local",
        worktreeRepositories: undefined,
        startFromOrigin: false,
        localCheckoutBranchMismatch: null,
        logicalProjectEnvironments: [],
        providerInstanceEntries: [],
        composerRef: stub.composerRef,
        composerDraftTarget: stub.draftTarget,
        promptRef,
        composerImagesRef: { current: [] },
        composerFilesRef: { current: [] },
        composerTerminalContextsRef: { current: [] },
        feedbackUploadsInFlightRef: { current: new Set() },
        queuedRunEdit: { isEditing: false, saveEdit: async () => undefined } as never,
        isRevertingCheckpoint: false,
        threadDetailLoading: false,
        activeEnvironmentUnavailable: false,
        isSendBusy: false,
        sendQueuesBehindSetup: false,
        isDraftHeroState: false,
        panelAnimationsActive: false,
        panelAnimationDurationMs: 0,
        keepFullHistory: false,
        freshSessionAvailable: false,
        resumeCompactionTokens: null,
        showPlanFollowUpPrompt: false,
        usageLimitsKey: ROUTE_KEY,
        usageLimitsOffered: false,
        openUsageLimits: () => false,
        clearUsageLimitsFor: () => undefined,
        needsLoadBalancing: false,
        loadBalancing: {
          refresh: () => undefined,
          refreshSelection: async () => null,
          pending: false,
          environmentId: null,
          failed: false,
        },
        refreshBeforeSend: () => null,
        readPendingEnvironmentChange: () => null,
        pendingApprovals: [],
        respondingRequestIds: [],
        activePendingUserInput: null,
        onAdvanceActivePendingUserInput: () => undefined,
        onRespondToApproval: async () => undefined,
        beginLocalDispatch: () => undefined,
        resetLocalDispatch: () => undefined,
        beginWorktreeSetup: () => undefined,
        captureDraftHeroComposerRect: () => undefined,
        setDockedDraftHeroThreadKey: () => undefined,
        setSetupQueueSendThreadKey: () => undefined,
        setOptimisticUserMessages: () => undefined,
        optimisticBlobPreviews: { track: () => undefined, release: () => undefined },
        setFeedbackSubmissionsByThreadKey: () => undefined,
        setThreadError: (threadId, error) => {
          harnessMocks.threadErrors.push({ threadId, error });
        },
        setKeepFullHistory: () => undefined,
        anchorNewTurn: () => undefined,
        acknowledgeActiveThreadWoke: () => undefined,
        handleInteractionModeChange: () => undefined,
        onSideChat: undefined,
        sideChatDisabledReason: null,
        handleNewThreadInActiveProject: () => undefined,
        persistThreadSettingsForNextTurn: async () => AsyncResult.success(undefined),
        linkCheckoutPullRequest: () => undefined,
      });
      sendFn = onSend;
      return null;
    }

    await using _screen = await render(<Harness />);
    await act(async () => {
      await sendFn();
    });

    expect(expandPayloads).toHaveLength(1);
    expect(expandPayloads[0]?.mentions?.map((item) => item.sourceId)).toEqual(["library"]);
    expect(harnessMocks.startTurnCalls).toHaveLength(1);
    const sentInput = (
      harnessMocks.startTurnCalls[0] as {
        input?: {
          message?: {
            attachments?: Array<{ name?: string; mimeType?: string }>;
            context?: { records?: Array<{ kind?: string; label?: string }> };
          };
        };
      }
    ).input;
    expect(sentInput?.message?.attachments?.map((item) => item.name)).toEqual([
      "library-鉴权规范.md",
    ]);
    expect(sentInput?.message?.context?.records).toEqual([
      expect.objectContaining({
        kind: "workbench-mcp-tool",
        label: "exa · web_search_exa",
      }),
    ]);
    expect(useWorkbenchMentionStore.getState().getMentions(draftKey)).toEqual([]);
  });

  it("uploads slack thread mentions as slack-*.md file attachments during composer send and clears the chip", async () => {
    using _cleanup = createHarnessCleanup();
    harnessMocks.uploadedAttachments.length = 0;
    const presentationsAtom = environmentPresentations.presentationsAtom;
    const originalGet = appAtomRegistry.get.bind(appAtomRegistry);
    vi.spyOn(appAtomRegistry, "get").mockImplementation((atom) => {
      if (atom === localEnvironmentIdAtom) return ENV_ID as never;
      if (atom === presentationsAtom) {
        return new Map([
          [ENV_ID, { serverConfig: { environment: { capabilities: {} } } }],
        ]) as never;
      }
      return originalGet(atom as never);
    });

    const expandPayloads: Array<{ mentions?: Array<{ sourceId: string; itemId: string }> }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/workbench/mentions/expand")) {
        expandPayloads.push(
          JSON.parse(String(init?.body ?? "{}")) as {
            mentions?: Array<{ sourceId: string; itemId: string }>;
          },
        );
        return new Response(
          JSON.stringify({
            blocks: [
              {
                sourceId: "slack",
                filename: "muse-thread.md",
                title: "Muse 架构讨论",
                text: "# Muse 架构讨论\n\nMuse: 优先采用右侧伴随滑舱。",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/workbench/hindsight/thread/pinned-pages/prepare-send")) {
        return new Response(JSON.stringify({ shouldInject: false }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    });

    const promptRef = { current: "结合 Muse 的讨论继续实现" };
    const currentRouteThreadKeyRef = { current: ROUTE_KEY };
    const stub = makeStubHarnessProps({
      promptRef,
      showPlanFollowUpPrompt: false,
    });
    const draftKey = composerTargetKey(stub.draftTarget);
    useComposerDraftStore.getState().setPrompt(stub.draftTarget, promptRef.current);
    useWorkbenchMentionStore.getState().setMentions(draftKey, [
      {
        sourceId: "slack",
        itemId: encodeSlackThreadMentionItemId({
          channelId: "D_MUSE",
          threadTs: "1760000100.000100",
          title: "Muse 架构讨论",
        }),
        label: "Slack 线程：Muse",
      },
    ]);

    let sendFn!: ReturnType<typeof useComposerSend>["onSend"];
    function Harness() {
      const { onSend } = useComposerSend({
        environmentId: ENV_ID,
        workspaceMissing: false,
        routeThreadKey: ROUTE_KEY,
        currentRouteThreadKeyRef,
        draftId: null,
        draftThread: null,
        activeThread: stub.activeThread,
        activeThreadKey: ROUTE_KEY,
        activeThreadBranch: null,
        activeProject: stub.activeProject,
        workspaceRoot: "/work/demo",
        latestCompactionId: null,
        activeProjectIsScratch: false,
        activeProjectDefaultModelSelection: null,
        activeProposedPlan: null,
        activeMessageCount: 2,
        isServerThread: true,
        isLocalDraftThread: false,
        isGitRepo: false,
        knownIsGitRepo: false,
        phase: "ready",
        runtimeMode: "full-access",
        sendEnvMode: "local",
        worktreeRepositories: undefined,
        startFromOrigin: false,
        localCheckoutBranchMismatch: null,
        logicalProjectEnvironments: [],
        providerInstanceEntries: [],
        composerRef: stub.composerRef,
        composerDraftTarget: stub.draftTarget,
        promptRef,
        composerImagesRef: { current: [] },
        composerFilesRef: { current: [] },
        composerTerminalContextsRef: { current: [] },
        feedbackUploadsInFlightRef: { current: new Set() },
        queuedRunEdit: { isEditing: false, saveEdit: async () => undefined } as never,
        isRevertingCheckpoint: false,
        threadDetailLoading: false,
        activeEnvironmentUnavailable: false,
        isSendBusy: false,
        sendQueuesBehindSetup: false,
        isDraftHeroState: false,
        panelAnimationsActive: false,
        panelAnimationDurationMs: 0,
        keepFullHistory: false,
        freshSessionAvailable: false,
        resumeCompactionTokens: null,
        showPlanFollowUpPrompt: false,
        usageLimitsKey: ROUTE_KEY,
        usageLimitsOffered: false,
        openUsageLimits: () => false,
        clearUsageLimitsFor: () => undefined,
        needsLoadBalancing: false,
        loadBalancing: {
          refresh: () => undefined,
          refreshSelection: async () => null,
          pending: false,
          environmentId: null,
          failed: false,
        },
        refreshBeforeSend: () => null,
        readPendingEnvironmentChange: () => null,
        pendingApprovals: [],
        respondingRequestIds: [],
        activePendingUserInput: null,
        onAdvanceActivePendingUserInput: () => undefined,
        onRespondToApproval: async () => undefined,
        beginLocalDispatch: () => undefined,
        resetLocalDispatch: () => undefined,
        beginWorktreeSetup: () => undefined,
        captureDraftHeroComposerRect: () => undefined,
        setDockedDraftHeroThreadKey: () => undefined,
        setSetupQueueSendThreadKey: () => undefined,
        setOptimisticUserMessages: () => undefined,
        optimisticBlobPreviews: { track: () => undefined, release: () => undefined },
        setFeedbackSubmissionsByThreadKey: () => undefined,
        setThreadError: (threadId, error) => {
          harnessMocks.threadErrors.push({ threadId, error });
        },
        setKeepFullHistory: () => undefined,
        anchorNewTurn: () => undefined,
        acknowledgeActiveThreadWoke: () => undefined,
        handleInteractionModeChange: () => undefined,
        onSideChat: undefined,
        sideChatDisabledReason: null,
        handleNewThreadInActiveProject: () => undefined,
        persistThreadSettingsForNextTurn: async () => AsyncResult.success(undefined),
        linkCheckoutPullRequest: () => undefined,
      });
      sendFn = onSend;
      return null;
    }

    await using _screen = await render(<Harness />);
    await act(async () => {
      await sendFn();
    });

    expect(expandPayloads).toHaveLength(1);
    expect(expandPayloads[0]?.mentions?.map((item) => item.sourceId)).toEqual(["slack"]);
    expect(harnessMocks.startTurnCalls).toHaveLength(1);
    const sentInput = (
      harnessMocks.startTurnCalls[0] as {
        input?: {
          message?: {
            attachments?: Array<{ name?: string; mimeType?: string }>;
          };
        };
      }
    ).input;
    expect(sentInput?.message?.attachments?.map((item) => item.name)).toEqual([
      "slack-Muse-架构讨论.md",
    ]);
    expect(sentInput?.message?.attachments?.[0]?.mimeType).toBe("text/markdown");
    expect(useWorkbenchMentionStore.getState().getMentions(draftKey)).toEqual([]);
  });
});
