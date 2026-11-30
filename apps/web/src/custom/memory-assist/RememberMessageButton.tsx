/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom workbench remember button */
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { BookmarkPlusIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "../../components/ui/button";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { readThreadVisibleTurnItems } from "../../state/entities";
import type { MemoryDraftTurnInput } from "../workbench/api";
import { RememberMemoryDialog } from "./RememberMemoryDialog";

function extractRecentConversationTurns(
  threadRef: ScopedThreadRef,
  targetMessageId: string,
  targetText: string,
): MemoryDraftTurnInput[] {
  const items = readThreadVisibleTurnItems(threadRef);
  const turns: MemoryDraftTurnInput[] = [];
  let matchedTarget = false;

  for (const projected of items) {
    const item = projected.item;
    if (item.type !== "user_message" && item.type !== "assistant_message") continue;
    const rawText = typeof item.text === "string" ? item.text.trim() : "";
    const isTarget =
      item.type === "assistant_message" &&
      (item.id === targetMessageId ||
        projected.sourceItemId === targetMessageId ||
        ("messageId" in item && item.messageId === targetMessageId));
    const text = rawText || (isTarget ? targetText.trim() : "");
    if (text) {
      turns.push({
        role: item.type === "user_message" ? "user" : "assistant",
        text,
      });
    }
    if (isTarget) {
      matchedTarget = true;
      break;
    }
  }

  if (!matchedTarget && targetText.trim()) {
    turns.push({ role: "assistant", text: targetText.trim() });
  }
  return turns.slice(-8);
}

export function RememberMessageButton({
  environmentId,
  threadRef,
  messageId,
  messageText,
  projectCwd,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef | null;
  readonly messageId: string;
  readonly messageText: string;
  readonly projectCwd: string | null;
}) {
  const [open, setOpen] = useState(false);
  const [turns, setTurns] = useState<readonly MemoryDraftTurnInput[]>([]);

  if (!threadRef || !messageText.trim()) return null;

  const handleOpen = () => {
    setTurns(extractRecentConversationTurns(threadRef, messageId, messageText));
    setOpen(true);
  };

  return (
    <>
      <SharedTooltipTrigger
        render={
          <Button
            type="button"
            size="xs"
            variant="ghost-muted"
            onClick={handleOpen}
            aria-label="记住到 Magpie"
          />
        }
        label="记住到 Magpie"
      >
        <BookmarkPlusIcon className="size-3" />
      </SharedTooltipTrigger>
      {open ? (
        <RememberMemoryDialog
          environmentId={environmentId}
          projectCwd={projectCwd}
          targetText={messageText}
          turns={turns}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </>
  );
}
