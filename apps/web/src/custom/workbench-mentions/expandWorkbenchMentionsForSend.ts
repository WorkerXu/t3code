/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom workbench mention expansion errors */
import type { EnvironmentId } from "@t3tools/contracts";

import type { ComposerFileAttachment } from "../../composerDraftStore";
import {
  awaitAttachmentUploads,
  getUploadedAttachments,
  releaseAttachmentUpload,
  startAttachmentUpload,
} from "../../lib/attachmentUploadQueue";
import {
  WorkbenchApiError,
  expandWorkbenchMentions,
  type WorkbenchMentionExpandItem,
} from "../workbench/api";
import {
  encodeHindsightMentionItemId,
  type SelectedMemoryItem,
} from "../memory-assist/memoryAssistStore";
import type { WorkbenchMentionChip } from "./workbenchMentionStore";

export type ExpandWorkbenchMentionsResult =
  | { readonly ok: true; readonly attachments: readonly ComposerFileAttachment[] }
  | { readonly ok: false; readonly message: string };

/**
 * Scheme A: expand selected @DingTalk / @Jarvis / Hindsight Memory items via Sidecar, wrap each block
 * as a UTF-8 `text/plain` file attachment (without `pasted-text` source tag), and
 * upload it through T3's native attachment upload queue before sending the turn.
 * Any failure aborts the send and preserves the user's draft and chips.
 */
let expandSeq = 0;

export async function expandWorkbenchMentionsForSend(input: {
  readonly environmentId: EnvironmentId;
  readonly mentions: readonly WorkbenchMentionChip[];
  readonly memoryItems?: readonly SelectedMemoryItem[];
  readonly usesAttachmentUploads: boolean;
}): Promise<ExpandWorkbenchMentionsResult> {
  const memoryItems = input.memoryItems ?? [];
  if (input.mentions.length === 0 && memoryItems.length === 0) {
    return { ok: true, attachments: [] };
  }
  if (!input.usesAttachmentUploads) {
    return {
      ok: false,
      message: "当前连接不支持文件附件上传，无法发送工作台引用上下文。",
    };
  }

  expandSeq += 1;
  const requestId = `wm-${Date.now()}-${expandSeq}`;
  const payload: WorkbenchMentionExpandItem[] = input.mentions.map((chip) => ({
    sourceId: chip.sourceId,
    itemId: chip.itemId,
    label: chip.label,
  }));
  for (const item of memoryItems) {
    payload.push({
      sourceId: "memory",
      itemId: encodeHindsightMentionItemId(item.ref),
      label: item.title,
    });
  }

  let blocks;
  try {
    const response = await expandWorkbenchMentions(input.environmentId, payload, requestId);
    blocks = response.blocks;
  } catch (error) {
    return {
      ok: false,
      message:
        error instanceof WorkbenchApiError
          ? error.message
          : "展开工作台引用上下文失败，消息未发送，请重试。",
    };
  }

  const attachments: ComposerFileAttachment[] = blocks.map((block, index) => {
    const file = new File([block.text], block.filename, { type: "text/plain;charset=utf-8" });
    return {
      type: "file",
      id: `wb-mention-${requestId}-${index}`,
      name: block.filename,
      mimeType: "text/plain",
      sizeBytes: file.size,
      file,
    };
  });

  for (const attachment of attachments) {
    startAttachmentUpload({
      environmentId: input.environmentId,
      image: attachment,
    });
  }

  await awaitAttachmentUploads(attachments.map((attachment) => attachment.id));
  const uploaded = getUploadedAttachments({
    environmentId: input.environmentId,
    images: attachments,
  });
  if (uploaded === null || uploaded.length !== attachments.length) {
    for (const attachment of attachments) {
      releaseAttachmentUpload(attachment.id);
    }
    return {
      ok: false,
      message: "上传工作台引用上下文附件失败，消息未发送，请重试。",
    };
  }

  return { ok: true, attachments };
}
