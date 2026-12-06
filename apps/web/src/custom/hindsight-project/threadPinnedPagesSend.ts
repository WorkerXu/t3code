/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom thread pinned knowledge pages send-time injection helper */
import type { EnvironmentId } from "@t3tools/contracts";

import { stackedThreadToast, toastManager } from "../../components/ui/toast";
import type { ComposerFileAttachment } from "../../composerDraftStore";
import {
  awaitAttachmentUploads,
  getUploadedAttachments,
  releaseAttachmentUpload,
  startAttachmentUpload,
} from "../../lib/attachmentUploadQueue";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import type { SelectedMemoryItem } from "../memory-assist/memoryAssistStore";
import { WorkbenchApiError } from "../workbench/api";
import {
  markThreadPinnedPagesInjected,
  prepareThreadPinnedPagesForSend,
  type ThreadPinnedPagesCommitStateData,
} from "./api";
import { threadPinnedPagesKey, useThreadPinnedPagesStore } from "./threadPinnedPagesStore";

let pinnedUploadSeq = 0;

export interface PreparedThreadPinnedPagesSend {
  readonly attachment: ComposerFileAttachment | null;
  readonly commitState: ThreadPinnedPagesCommitStateData | null;
}

export async function prepareThreadPinnedPagesAttachmentForSend(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: string;
  readonly workspaceRoot: string | null | undefined;
  readonly latestCompactionId: string | null;
  readonly freshSession: boolean;
  readonly memoryItems?: readonly SelectedMemoryItem[];
  readonly usesAttachmentUploads: boolean;
}): Promise<PreparedThreadPinnedPagesSend> {
  const localEnvironmentId = appAtomRegistry.get(localEnvironmentIdAtom);
  if (localEnvironmentId === null || localEnvironmentId !== input.environmentId) {
    return { attachment: null, commitState: null };
  }
  const workspaceRoot = input.workspaceRoot?.trim();
  if (!workspaceRoot || !input.usesAttachmentUploads) {
    return { attachment: null, commitState: null };
  }

  const excludePageIds = (input.memoryItems ?? [])
    .filter((item) => item.ref.kind === "page")
    .map((item) => item.ref.id);

  let prepared;
  try {
    prepared = await prepareThreadPinnedPagesForSend({
      environmentId: input.environmentId,
      threadId: input.threadId,
      workspaceRoot,
      latestCompactionId: input.latestCompactionId,
      freshSession: input.freshSession,
      ...(excludePageIds.length > 0 ? { excludePageIds } : {}),
    });
  } catch (error) {
    if (
      error instanceof WorkbenchApiError &&
      error.code !== "workbench_unreachable" &&
      error.status >= 400
    ) {
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: "常驻知识页准备失败，已继续发送",
          description: error.message,
        }),
      );
    }
    return { attachment: null, commitState: null };
  }

  if (!prepared.shouldInject || !prepared.block) {
    return { attachment: null, commitState: null };
  }

  pinnedUploadSeq += 1;
  const file = new File([prepared.block.text], prepared.block.filename, {
    type: "text/plain;charset=utf-8",
  });
  const attachment: ComposerFileAttachment = {
    type: "file",
    id: `wb-pinned-pages-${Date.now()}-${pinnedUploadSeq}`,
    name: prepared.block.filename,
    mimeType: "text/plain",
    sizeBytes: file.size,
    file,
  };

  startAttachmentUpload({
    environmentId: input.environmentId,
    image: attachment,
  });
  await awaitAttachmentUploads([attachment.id]);
  const uploaded = getUploadedAttachments({
    environmentId: input.environmentId,
    images: [attachment],
  });
  if (uploaded === null || uploaded.length !== 1) {
    releaseAttachmentUpload(attachment.id);
    toastManager.add(
      stackedThreadToast({
        type: "warning",
        title: "常驻知识页附件上传失败，已继续发送",
      }),
    );
    return { attachment: null, commitState: null };
  }

  return {
    attachment,
    commitState: prepared.commitState ?? null,
  };
}

export async function commitThreadPinnedPagesInjection(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: string;
  readonly commitState: ThreadPinnedPagesCommitStateData;
}): Promise<void> {
  try {
    const res = await markThreadPinnedPagesInjected({
      environmentId: input.environmentId,
      threadId: input.threadId,
      bankId: input.commitState.bankId,
      signature: input.commitState.signature,
      compactionId: input.commitState.compactionId,
    });
    useThreadPinnedPagesStore
      .getState()
      .applyInjected(threadPinnedPagesKey(input.environmentId, input.threadId), res.lastInjectedAt);
  } catch {
    // Non-blocking: message already dispatched; next turn will reconcile state.
  }
}
