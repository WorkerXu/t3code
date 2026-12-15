/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom local library quick-save button */
import { useAtomValue } from "@effect/atom-react";
import { CheckIcon, LibraryBigIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "../../components/ui/button";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { Spinner } from "../../components/ui/spinner";
import { stackedThreadToast, toastManager } from "../../components/ui/toast";
import { cn } from "../../lib/utils";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import type { ChatFileAttachment, ChatImageAttachment } from "../../types";
import { useWorkbenchLocalEnvironment } from "../skill-search/useSkillSearchInstall";
import { WorkbenchApiError, importLibraryHistoricalAttachments } from "../workbench/api";
import { isLibrarySelfAttachmentName, isSupportedLibraryFileDescriptor } from "./libraryHelpers";

const CHAT_IMPORT_FOLDER = "对话导入";

export function SaveAttachmentToLibraryButton({
  environmentId,
  file,
  appearance = "inline",
  className,
}: {
  readonly environmentId: string;
  readonly file: ChatFileAttachment | ChatImageAttachment;
  readonly appearance?: "inline" | "floating";
  readonly className?: string;
}) {
  const localEnvironmentId = useAtomValue(localEnvironmentIdAtom);
  const isLocalWorkbenchReachable = useWorkbenchLocalEnvironment(localEnvironmentId);
  const [status, setStatus] = useState<"idle" | "saving" | "saved">("idle");

  if (
    ("downloadable" in file && file.downloadable === false) ||
    localEnvironmentId === null ||
    localEnvironmentId !== environmentId ||
    !isLocalWorkbenchReachable ||
    isLibrarySelfAttachmentName(file.name) ||
    !isSupportedLibraryFileDescriptor({ name: file.name, mimeType: file.mimeType })
  ) {
    return null;
  }

  const handleSave = async () => {
    if (status === "saving" || status === "saved") return;
    setStatus("saving");
    try {
      const result = await importLibraryHistoricalAttachments(environmentId, {
        attachmentIds: [file.id],
        folder: CHAT_IMPORT_FOLDER,
        nameOverrides: { [file.id]: file.name },
      });
      if (result.imported.length > 0) {
        setStatus("saved");
        toastManager.add(
          stackedThreadToast({
            type: "success",
            title: `已存入本地资料库（${CHAT_IMPORT_FOLDER}）`,
            timeout: 3_000,
          }),
        );
        return;
      }
      setStatus("idle");
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: result.skipped[0]?.reason ?? "存入资料库失败，该附件可能不支持或已过期。",
          timeout: 5_000,
        }),
      );
    } catch (error) {
      setStatus("idle");
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: error instanceof WorkbenchApiError ? error.message : "存入本地资料库失败。",
          timeout: 5_000,
        }),
      );
    }
  };

  const tooltipText =
    status === "saved" ? "已存入本地资料库" : status === "saving" ? "正在存入…" : "存入本地资料库";
  const floating = appearance === "floating";

  const button = (
    <SharedTooltipTrigger
      render={
        <Button
          size="icon-xs"
          variant={floating ? "media-close" : "ghost-muted"}
          aria-label={tooltipText}
          disabled={status === "saving"}
          onClick={(event) => {
            if (floating) {
              event.stopPropagation();
            }
            void handleSave();
          }}
        />
      }
      label={tooltipText}
    >
      {status === "saving" ? (
        <Spinner className="size-3.5" />
      ) : status === "saved" ? (
        <CheckIcon className={floating ? "text-success" : "text-primary"} />
      ) : (
        <LibraryBigIcon />
      )}
    </SharedTooltipTrigger>
  );

  if (!floating) {
    return button;
  }

  return (
    <span
      className={cn(
        "absolute top-1.5 right-1.5 z-20 transition-opacity",
        status === "idle"
          ? "opacity-0 group-hover/media:opacity-100 group-focus-within/media:opacity-100 [@media(hover:none)]:opacity-85"
          : "opacity-100",
        className,
      )}
    >
      {button}
    </span>
  );
}
