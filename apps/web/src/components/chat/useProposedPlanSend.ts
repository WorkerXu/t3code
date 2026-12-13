import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type MessageId,
  type ModelSelection,
  type ProviderInteractionMode,
  type RuntimeMode,
} from "@t3tools/contracts";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { StartThreadTurnInput } from "@t3tools/client-runtime/operations";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { truncate } from "@t3tools/shared/String";
import { useNavigate } from "@tanstack/react-router";
import { msg } from "gt-react";
import type { Dispatch, SetStateAction } from "react";
import { m } from "~/i18n/messages";
import { newMessageId, newThreadId } from "~/lib/utils";
import {
  type ComposerThreadTarget,
  composerTargetKey,
  useComposerDraftStore,
} from "../../composerDraftStore";
import type { ComposerHandleRef } from "../../composerHandleContext";
import {
  applyWorkbenchContextToMessage,
  commitWorkbenchSendPostEffects,
  consumeSentWorkbenchExtras,
  prepareWorkbenchSendContext,
  snapshotWorkbenchExtras,
} from "../../custom/workbench-mentions/workbenchSendContext";
import { releaseDraftAttachments } from "../../lib/attachmentUploadQueue";
import { buildMessageContext } from "../../lib/composerContextRecords";
import {
  buildPlanImplementationPrompt,
  buildPlanImplementationThreadTitle,
} from "../../proposedPlan";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import type { LatestProposedPlanState } from "../../session-logic";
import { environmentPresentations } from "../../state/presentation";
import { readEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import type { ChatMessage } from "../../types";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  boundAttachmentIds,
  formatOutgoingPrompt,
  type makeThreadErrorSetter,
  waitForStartedServerThread,
  withMessageContext,
} from "../ChatView.logic";
import { draftSendState, prepareTurnAttachments } from "./chatViewSend";
import { disallowedProviderSendBlock } from "./composerSend.logic";
import type { useLocalDispatchState } from "./useLocalDispatchState";
import type { useTimelineFollow } from "./useTimelineFollow";

type LocalDispatchState = ReturnType<typeof useLocalDispatchState>;

interface PlanSendBase {
  readonly environmentId: EnvironmentId;
  readonly routeThreadKey: string;
  readonly activeThread: EnvironmentThreadShell | undefined;
  readonly activeThreadBranch: string | null;
  readonly activeProposedPlan: LatestProposedPlanState | null;
  readonly isServerThread: boolean;
  readonly isSendBusy: boolean;
  readonly composerRef: ComposerHandleRef;
  readonly beginLocalDispatch: LocalDispatchState["beginLocalDispatch"];
  readonly resetLocalDispatch: LocalDispatchState["resetLocalDispatch"];
}

interface PlanFollowUpSendInput extends PlanSendBase {
  readonly runtimeMode: RuntimeMode;
  readonly localCheckoutBranchMismatch: { readonly currentBranch: string } | null;
  readonly setOptimisticUserMessages: Dispatch<SetStateAction<ChatMessage[]>>;
  readonly setThreadError: ReturnType<typeof makeThreadErrorSetter>;
  readonly anchorNewTurn: ReturnType<typeof useTimelineFollow>["anchorNewTurn"];
  readonly persistThreadSettingsForNextTurn: (input: {
    threadId: EnvironmentThreadShell["id"];
    createdAt: string;
    branch?: string;
    runtimeMode: RuntimeMode;
    interactionMode: ProviderInteractionMode;
  }) => Promise<AtomCommandResult<void, unknown>>;
}

/**
 * Answers a proposed plan on this thread: refine it in plan mode, or implement it here
 * (which links the turn to the plan). Resolves whether the turn started.
 */
export function usePlanFollowUpSend(input: PlanFollowUpSendInput) {
  const {
    environmentId,
    routeThreadKey,
    activeThread,
    activeProposedPlan,
    isServerThread,
    isSendBusy,
    composerRef,
    beginLocalDispatch,
    resetLocalDispatch,
    runtimeMode,
    localCheckoutBranchMismatch,
    setOptimisticUserMessages,
    setThreadError,
    anchorNewTurn,
    persistThreadSettingsForNextTurn,
  } = input;
  const startThreadTurn = useOrchestrationCommand(threadEnvironment.startTurn, {
    reportFailure: false,
  });
  const setComposerDraftInteractionMode = useComposerDraftStore(
    (store) => store.setInteractionMode,
  );
  const { sendInFlight: sendInFlightRef } = draftSendState(routeThreadKey);

  return async function submitPlanFollowUp({
    text,
    attachments,
    optimisticAttachments,
    context,
    interactionMode: nextInteractionMode,
  }: {
    text: string;
    attachments?: StartThreadTurnInput["message"]["attachments"];
    optimisticAttachments?: ChatMessage["attachments"];
    context?: ReturnType<typeof buildMessageContext>;
    interactionMode: "default" | "plan";
  }): Promise<MessageId | null> {
    if (
      !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope) ||
      !activeThread ||
      !isServerThread ||
      isSendBusy ||
      sendInFlightRef.current
    ) {
      return null;
    }

    const trimmed = text.trim();
    if (!trimmed) {
      return null;
    }

    const sendCtx = composerRef.current?.getSendContext();
    if (!sendCtx?.providerAvailable || !sendCtx.interactionModeEnabled) {
      return null;
    }
    const providerBlock = disallowedProviderSendBlock(sendCtx.selectedProvider);
    if (providerBlock !== null) {
      setThreadError(activeThread.id, providerBlock);
      return null;
    }

    const threadIdForSend = activeThread.id;
    const messageIdForSend = newMessageId();
    const messageCreatedAt = new Date().toISOString();
    const outgoingMessageText = formatOutgoingPrompt({
      provider: sendCtx.selectedProvider,
      model: sendCtx.selectedModel,
      models: sendCtx.selectedProviderModels,
      effort: sendCtx.selectedPromptEffort,
      text: trimmed,
    });

    sendInFlightRef.current = true;
    beginLocalDispatch({ preparingWorktree: false });
    setThreadError(threadIdForSend, null);

    anchorNewTurn(
      scopedThreadKey(scopeThreadRef(activeThread.environmentId, threadIdForSend)),
      messageIdForSend,
    );

    setOptimisticUserMessages((existing) => [
      ...existing,
      {
        id: messageIdForSend,
        role: "user",
        text: outgoingMessageText,
        ...(optimisticAttachments && optimisticAttachments.length > 0
          ? { attachments: optimisticAttachments }
          : {}),
        ...(context ? { context } : {}),
        runId: null,
        createdAt: messageCreatedAt,
        updatedAt: messageCreatedAt,
        streaming: false,
      },
    ]);

    const settingsResult = await persistThreadSettingsForNextTurn({
      threadId: threadIdForSend,
      createdAt: messageCreatedAt,
      ...(localCheckoutBranchMismatch ? { branch: localCheckoutBranchMismatch.currentBranch } : {}),
      runtimeMode,
      interactionMode: nextInteractionMode,
    });
    let failure: AtomCommandResult<unknown, unknown> | null =
      settingsResult._tag === "Failure" ? settingsResult : null;

    if (failure === null) {
      setComposerDraftInteractionMode(
        scopeThreadRef(activeThread.environmentId, threadIdForSend),
        nextInteractionMode,
      );

      const startResult = await startThreadTurn({
        environmentId,
        input: {
          threadId: threadIdForSend,
          message: {
            messageId: messageIdForSend,
            role: "user",
            ...withMessageContext({ text: outgoingMessageText, context }),
            attachments: attachments ?? [],
          },
          modelSelection: sendCtx.selectedModelSelection,
          titleSeed: activeThread.title,
          runtimeMode,
          interactionMode: nextInteractionMode,
          ...(nextInteractionMode === "default" && activeProposedPlan
            ? {
                sourceProposedPlan: {
                  threadId: activeThread.id,
                  planId: activeProposedPlan.id,
                },
              }
            : {}),
          createdAt: messageCreatedAt,
        },
      });
      failure = startResult._tag === "Failure" ? startResult : null;
    }

    if (failure === null) {
      sendInFlightRef.current = false;
      resetLocalDispatch();
      return messageIdForSend;
    }

    setOptimisticUserMessages((existing) =>
      existing.filter((message) => message.id !== messageIdForSend),
    );
    if (!isAtomCommandInterrupted(failure)) {
      const error = squashAtomCommandFailure(failure);
      setThreadError(
        threadIdForSend,
        thrownErrorMessage(error, m) ?? m(msg`Failed to send plan follow-up.`),
      );
    }
    sendInFlightRef.current = false;
    resetLocalDispatch();
    return null;
  };
}

interface ImplementPlanInNewThreadInput extends PlanSendBase {
  readonly activeProject: EnvironmentProject | null;
  readonly activeEnvironmentUnavailable: boolean;
  readonly defaultRuntimeMode: RuntimeMode;
  readonly composerDraftTarget: ComposerThreadTarget;
}

/**
 * Starts a fresh thread that implements the active proposed plan, then opens it. The new
 * thread is deleted again if it cannot be started or opened.
 */
export function useImplementPlanInNewThread(input: ImplementPlanInNewThreadInput) {
  const {
    environmentId,
    routeThreadKey,
    activeThread,
    activeThreadBranch,
    activeProposedPlan,
    isServerThread,
    isSendBusy,
    composerRef,
    beginLocalDispatch,
    resetLocalDispatch,
    activeProject,
    activeEnvironmentUnavailable,
    defaultRuntimeMode,
    composerDraftTarget,
  } = input;
  const navigate = useNavigate();
  const createThread = useOrchestrationCommand(threadEnvironment.create, { reportFailure: false });
  const deleteThread = useOrchestrationCommand(threadEnvironment.delete, { reportFailure: false });
  const startThreadTurn = useOrchestrationCommand(threadEnvironment.startTurn, {
    reportFailure: false,
  });
  const { sendInFlight: sendInFlightRef } = draftSendState(routeThreadKey);

  return async () => {
    if (
      !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope) ||
      !activeThread ||
      !activeProject ||
      !activeProposedPlan ||
      !isServerThread ||
      isSendBusy ||
      activeEnvironmentUnavailable ||
      sendInFlightRef.current
    ) {
      return;
    }

    const sendCtx = composerRef.current?.getSendContext();
    if (!sendCtx?.providerAvailable || !sendCtx.interactionModeEnabled) {
      return;
    }
    const providerBlock = disallowedProviderSendBlock(sendCtx.selectedProvider);
    if (providerBlock !== null) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(msg`Could not start implementation thread`),
          description: providerBlock,
        }),
      );
      return;
    }

    const createdAt = new Date().toISOString();
    const nextThreadId = newThreadId();
    const startMessageId = newMessageId();
    const planMarkdown = activeProposedPlan.planMarkdown;
    const outgoingImplementationPrompt = formatOutgoingPrompt({
      provider: sendCtx.selectedProvider,
      model: sendCtx.selectedModel,
      models: sendCtx.selectedProviderModels,
      effort: sendCtx.selectedPromptEffort,
      text: buildPlanImplementationPrompt(planMarkdown),
    });
    const nextThreadTitle = truncate(buildPlanImplementationThreadTitle(planMarkdown));
    const nextThreadModelSelection: ModelSelection = sendCtx.selectedModelSelection;
    const workbenchDraftKey = composerTargetKey(composerDraftTarget);
    const workbenchExtrasSnapshot = snapshotWorkbenchExtras(workbenchDraftKey, environmentId);
    const usesAttachmentUploads =
      (appAtomRegistry.get(environmentPresentations.presentationAtom(environmentId))
        ?.serverConfig ?? null) !== null;

    sendInFlightRef.current = true;
    beginLocalDispatch({ preparingWorktree: false });

    const preparedWorkbench = await prepareWorkbenchSendContext({
      environmentId,
      threadId: nextThreadId,
      draftKey: workbenchDraftKey,
      promptText: outgoingImplementationPrompt,
      projectId: activeProject.id,
      workspaceRoot: activeProject.workspaceRoot,
      worktreePath: activeThread.worktreePath,
      latestCompactionId: null,
      providerInstanceId: nextThreadModelSelection.instanceId,
      freshSession: true,
      isFirstTurn: true,
      usesAttachmentUploads,
      extrasSnapshot: workbenchExtrasSnapshot,
    });
    if (!preparedWorkbench.ok) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(msg`Could not start implementation thread`),
          description: preparedWorkbench.message,
        }),
      );
      sendInFlightRef.current = false;
      resetLocalDispatch();
      return;
    }

    let turnAttachments: StartThreadTurnInput["message"]["attachments"] = [];
    if (preparedWorkbench.attachments.length > 0) {
      const preparedAttachments = await settlePromise(() =>
        prepareTurnAttachments({
          environmentId,
          attachments: preparedWorkbench.attachments,
          usesAttachmentUploads,
          draftTarget: composerDraftTarget,
        }),
      );
      if (preparedAttachments._tag === "Failure") {
        releaseDraftAttachments(preparedWorkbench.attachments);
        if (!isAtomCommandInterrupted(preparedAttachments)) {
          const error = squashAtomCommandFailure(preparedAttachments);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: m(msg`Could not start implementation thread`),
              description:
                thrownErrorMessage(error, m) ??
                m(msg`An error occurred while creating the new thread.`),
            }),
          );
        }
        sendInFlightRef.current = false;
        resetLocalDispatch();
        return;
      }
      turnAttachments = preparedAttachments.value;
    }

    const attachmentIds = boundAttachmentIds(turnAttachments, preparedWorkbench.attachments);
    const attachmentContext =
      preparedWorkbench.attachments.length > 0
        ? buildMessageContext({
            terminalContexts: [],
            reviewComments: [],
            previewAnnotations: [],
            threadContexts: [],
            environmentContexts: [],
            attachments: preparedWorkbench.attachments.map((attachment, index) => ({
              attachment,
              attachmentId: attachmentIds[index] ?? attachment.id,
            })),
          })
        : undefined;
    const messagePayload = applyWorkbenchContextToMessage({
      text: outgoingImplementationPrompt,
      context: attachmentContext,
      contextRecords: preparedWorkbench.contextRecords,
    });

    const createResult = await createThread({
      environmentId,
      input: {
        threadId: nextThreadId,
        projectId: activeProject.id,
        title: nextThreadTitle,
        modelSelection: nextThreadModelSelection,
        runtimeMode: defaultRuntimeMode,
        interactionMode: "default",
        branch: activeThreadBranch,
        worktreePath: activeThread.worktreePath,
        createdAt,
      },
    });
    let failure: AtomCommandResult<unknown, unknown> | null =
      createResult._tag === "Failure" ? createResult : null;

    if (failure === null) {
      const startResult = await startThreadTurn({
        environmentId,
        input: {
          threadId: nextThreadId,
          message: {
            messageId: startMessageId,
            role: "user",
            ...withMessageContext(messagePayload),
            attachments: turnAttachments,
          },
          modelSelection: nextThreadModelSelection,
          titleSeed: nextThreadTitle,
          runtimeMode: defaultRuntimeMode,
          interactionMode: "default",
          sourceProposedPlan: {
            threadId: activeThread.id,
            planId: activeProposedPlan.id,
          },
          createdAt,
        },
      });
      failure = startResult._tag === "Failure" ? startResult : null;
    }

    if (failure === null) {
      consumeSentWorkbenchExtras(workbenchDraftKey, workbenchExtrasSnapshot);
      commitWorkbenchSendPostEffects({
        environmentId,
        threadId: nextThreadId,
        draftKey: workbenchDraftKey,
        pinnedPrepared: preparedWorkbench.pinnedPrepared,
        rulebooksPrepared: preparedWorkbench.rulebooksPrepared,
        messageId: startMessageId,
        providerInstanceId: nextThreadModelSelection.instanceId,
      });
      if (preparedWorkbench.attachments.length > 0 && usesAttachmentUploads) {
        releaseDraftAttachments(preparedWorkbench.attachments);
      }
      const startedResult = await settlePromise(() =>
        waitForStartedServerThread(scopeThreadRef(activeThread.environmentId, nextThreadId)),
      );
      failure = startedResult._tag === "Failure" ? startedResult : null;
    }

    if (failure === null) {
      const navigateResult = await settlePromise(() =>
        navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(scopeThreadRef(activeThread.environmentId, nextThreadId)),
        }),
      );
      failure = navigateResult._tag === "Failure" ? navigateResult : null;
    }

    if (failure !== null) {
      if (preparedWorkbench.attachments.length > 0 && usesAttachmentUploads) {
        releaseDraftAttachments(preparedWorkbench.attachments);
      }
      const cleanupResult = await deleteThread({
        environmentId,
        input: {
          threadId: nextThreadId,
        },
      });
      if (cleanupResult._tag === "Failure" && !isAtomCommandInterrupted(cleanupResult)) {
        console.warn(
          "Failed to clean up implementation thread after start failure.",
          squashAtomCommandFailure(cleanupResult),
        );
      }
      if (!isAtomCommandInterrupted(failure)) {
        const error = squashAtomCommandFailure(failure);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: m(msg`Could not start implementation thread`),
            description:
              thrownErrorMessage(error, m) ??
              m(msg`An error occurred while creating the new thread.`),
          }),
        );
      }
    }
    sendInFlightRef.current = false;
    resetLocalDispatch();
  };
}
