/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom rulebook capture UI */
import { useAtomValue } from "@effect/atom-react";
import { type ScopedThreadRef } from "@t3tools/contracts";
import { useLocation } from "@tanstack/react-router";
import { BookPlusIcon } from "lucide-react";
import { useState } from "react";
import { Button } from "../../components/ui/button";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { RulebookCaptureDialog } from "./RulebookCaptureDialog";
import { isLinkedReadOnlyPathname } from "./rulebooksSend";

export function RulebookCaptureButton({
  threadRef,
  text,
  role,
  messageId,
}: {
  threadRef: ScopedThreadRef | null;
  text: string;
  role: "user" | "assistant";
  messageId: string;
}) {
  const local = useAtomValue(localEnvironmentIdAtom);
  const linked = useLocation({ select: (location) => isLinkedReadOnlyPathname(location.pathname) });
  const [openFor, setOpenFor] = useState<string | null>(null);
  if (!threadRef || local !== threadRef.environmentId || linked || !text.trim()) return null;
  const key = `${threadRef.environmentId}/${threadRef.threadId}/${messageId}`;
  return (
    <>
      <SharedTooltipTrigger
        render={
          <Button
            type="button"
            size="xs"
            variant="ghost"
            aria-label="沉淀为规范"
            onClick={() => setOpenFor(key)}
          />
        }
        label="沉淀为规范"
      >
        <BookPlusIcon className="size-3" />
      </SharedTooltipTrigger>
      {openFor === key && (
        <RulebookCaptureDialog
          key={key}
          threadRef={threadRef}
          text={text}
          role={role}
          messageId={messageId}
          onClose={() => setOpenFor(null)}
        />
      )}
    </>
  );
}
