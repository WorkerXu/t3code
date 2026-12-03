/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom skill-distill side chat launcher */
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  ModelSelection,
  OrchestrationMessageContext,
  RuntimeMode,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { useRef, useState } from "react";

import { m } from "../../i18n/messages";
import { newMessageId, newThreadId } from "../../lib/utils";
import { useRightPanelStore } from "../../rightPanelStore";
import { readThreadShell, waitForThreadShell } from "../../state/entities";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";

export interface LaunchSkillDistillSideChatInput {
  readonly sourceThreadRef: ScopedThreadRef;
  readonly runtimeMode: RuntimeMode;
  readonly modelSelection: ModelSelection;
  readonly title: string;
  readonly titleSeed: string;
  readonly text: string;
  readonly context: OrchestrationMessageContext | undefined;
}

export function useSkillDistillSideChat() {
  const pendingRef = useRef(false);
  const [dispatching, setDispatching] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const forkSideChat = useAtomCommand(threadEnvironment.forkSideChat, { reportFailure: false });
  const deleteThread = useAtomCommand(threadEnvironment.delete, { reportFailure: false });
  const setThreadRuntimeMode = useOrchestrationCommand(threadEnvironment.setRuntimeMode, {
    reportFailure: false,
  });
  const startThreadTurn = useOrchestrationCommand(threadEnvironment.startTurn, {
    reportFailure: false,
  });

  const formatFailure = (
    failure: Extract<AtomCommandResult<unknown, unknown>, { readonly _tag: "Failure" }>,
    fallback: string,
  ): string | null => {
    if (isAtomCommandInterrupted(failure)) return null;
    return thrownErrorMessage(squashAtomCommandFailure(failure), m) ?? fallback;
  };

  const runLaunch = async (input: LaunchSkillDistillSideChatInput): Promise<boolean> => {
    const { sourceThreadRef, runtimeMode, modelSelection, title, titleSeed, text, context } = input;
    const targetThreadId = newThreadId();
    const fork = await forkSideChat({
      environmentId: sourceThreadRef.environmentId,
      input: { sourceThreadId: sourceThreadRef.threadId, targetThreadId, title },
    });
    if (fork._tag === "Failure") {
      setError(formatFailure(fork, "无法创建沉淀技能侧栏子对话，请稍后重试。"));
      return false;
    }

    const discard = () =>
      void deleteThread({
        environmentId: sourceThreadRef.environmentId,
        input: { threadId: targetThreadId, onlyIfUnused: true },
      });

    const targetRef = scopeThreadRef(sourceThreadRef.environmentId, targetThreadId);
    if (!(await waitForThreadShell(targetRef))) {
      setError("侧栏子对话已创建，但尚未同步到当前客户端，请重试。");
      discard();
      return false;
    }

    const sideChat = readThreadShell(targetRef);
    if (sideChat === null) {
      setError("侧栏子对话不可用，请重试。");
      discard();
      return false;
    }

    if (runtimeMode !== sideChat.runtimeMode) {
      const mode = await setThreadRuntimeMode({
        environmentId: sourceThreadRef.environmentId,
        input: { threadId: targetThreadId, runtimeMode, createdAt: new Date().toISOString() },
      });
      if (mode._tag === "Failure") {
        setError(formatFailure(mode, "无法设置侧栏子对话的权限模式，请重试。"));
        discard();
        return false;
      }
    }

    const turn = await startThreadTurn({
      environmentId: sourceThreadRef.environmentId,
      input: {
        threadId: targetThreadId,
        message: {
          messageId: newMessageId(),
          role: "user",
          text,
          attachments: [],
          ...(context === undefined ? {} : { context }),
        },
        modelSelection,
        titleSeed,
        runtimeMode,
        interactionMode: "default",
        createdAt: new Date().toISOString(),
      },
    });
    if (turn._tag === "Failure") {
      setError(formatFailure(turn, "无法发送技能沉淀任务，请检查 Antigravity 模型状态后重试。"));
      discard();
      return false;
    }

    useRightPanelStore.getState().openThread(sourceThreadRef, targetThreadId);
    return true;
  };

  const launch = (input: LaunchSkillDistillSideChatInput): Promise<boolean> => {
    if (pendingRef.current) return Promise.resolve(false);
    pendingRef.current = true;
    setDispatching(true);
    setError(null);
    return runLaunch(input).finally(() => {
      pendingRef.current = false;
      setDispatching(false);
    });
  };

  return {
    dispatching,
    error,
    clearError: () => setError(null),
    launch,
  };
}
