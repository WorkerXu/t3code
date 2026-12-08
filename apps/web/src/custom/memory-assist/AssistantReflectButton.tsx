/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom workbench turn-context memory reflect button */
import { BrainIcon } from "lucide-react";
import { use } from "react";

import { TimelineRowCtx, type TimelineRow } from "../../components/chat/timelineRowContext";
import { Button } from "../../components/ui/button";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import type { ChatMessage } from "../../types";
import { useWorkbenchLocalEnvironment } from "../skill-search/useSkillSearchInstall";
import { turnReflectThreadKey, useMemoryAssistStore } from "./memoryAssistStore";
import { readTurnReflectSnapshotFromStore } from "./turnContextExtractor";

export interface AssistantReflectButtonProps {
  readonly message: ChatMessage;
  readonly projectedItem?: Extract<TimelineRow, { kind: "message" }>["projectedItem"];
}

export function AssistantReflectButton({ message, projectedItem }: AssistantReflectButtonProps) {
  const ctx = use(TimelineRowCtx);
  const isLocalWorkbenchEnv = useWorkbenchLocalEnvironment(ctx.activeThreadEnvironmentId);

  if (
    !isLocalWorkbenchEnv ||
    !ctx.threadRef ||
    !ctx.onReplyToResponse ||
    message.streaming ||
    !projectedItem ||
    projectedItem.item.type !== "assistant_message" ||
    (projectedItem.item.status !== "completed" && projectedItem.item.status !== "interrupted")
  ) {
    return null;
  }

  const threadRef = ctx.threadRef;
  const handleReflect = () => {
    const snapshot = readTurnReflectSnapshotFromStore(threadRef, {
      anchorSourceThreadId: projectedItem.sourceThreadId,
      anchorSourceItemId: projectedItem.sourceItemId,
      fallbackMessageText: message.text,
    });
    useMemoryAssistStore
      .getState()
      .requestTurnReflect(
        turnReflectThreadKey(threadRef.environmentId, threadRef.threadId),
        snapshot,
      );
  };

  return (
    <SharedTooltipTrigger
      render={
        <Button
          type="button"
          size="xs"
          variant="ghost-muted"
          onClick={handleReflect}
          aria-label="带本轮上下文反思"
        />
      }
      label="带本轮上下文反思"
    >
      <BrainIcon className="size-3" />
    </SharedTooltipTrigger>
  );
}
