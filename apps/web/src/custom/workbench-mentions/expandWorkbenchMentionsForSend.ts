/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom workbench mention expansion errors */
import type { ComposerContextRecord, EnvironmentId } from "@t3tools/contracts";

import type { ComposerFileAttachment } from "../../composerDraftStore";
import {
  awaitAttachmentUploads,
  getUploadedAttachments,
  releaseAttachmentUpload,
  startAttachmentUpload,
} from "../../lib/attachmentUploadQueue";
import { buildSelectedMemoryContextRecords } from "../hindsight-project/knowledgeContextRecords";
import {
  encodeHindsightMentionItemId,
  type SelectedMemoryItem,
} from "../memory-assist/memoryAssistStore";
import {
  WorkbenchApiError,
  expandWorkbenchMentions,
  type WorkbenchMentionExpandItem,
} from "../workbench/api";
import { buildWebpageContextRecords } from "./webpageContextRecords";
import type { WorkbenchMentionChip } from "./workbenchMentionStore";

export type ExpandWorkbenchMentionsResult =
  | {
      readonly ok: true;
      readonly attachments: readonly ComposerFileAttachment[];
      readonly contextRecords: readonly ComposerContextRecord[];
    }
  | { readonly ok: false; readonly message: string };

/**
 * Memory and webpage items become inline UnknownContextRecords; external @DingTalk/@Jarvis stay file attachments.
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
    return { ok: true, attachments: [], contextRecords: [] };
  }
  const needsFileAttachments = input.mentions.some(
    (chip) => chip.sourceId === "dingtalk" || chip.sourceId === "jarvis",
  );
  if (needsFileAttachments && !input.usesAttachmentUploads) {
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

  const contextRecords: ComposerContextRecord[] = [];
  const attachments: ComposerFileAttachment[] = [];

  for (const [index, block] of blocks.entries()) {
    if (block.sourceId === "memory") {
      if (block.text.trim().length > 0) {
        const singleTitle = memoryItems.length === 1 ? memoryItems[0]?.title : undefined;
        contextRecords.push(
          ...buildSelectedMemoryContextRecords({
            requestId: `${requestId}-${String(index)}`,
            text: block.text,
            itemCount: memoryItems.length,
            singleTitle,
          }),
        );
      }
      continue;
    }
    if (block.sourceId === "webpage") {
      if (block.text.trim().length > 0) {
        contextRecords.push(
          ...buildWebpageContextRecords({
            requestId: `${requestId}-${String(index)}`,
            title: block.title,
            url: block.url,
            host: block.host,
            text: block.text,
          }),
        );
      }
      continue;
    }
    const file = new File([block.text], block.filename, { type: "text/plain;charset=utf-8" });
    attachments.push({
      type: "file",
      id: `wb-mention-${requestId}-${index}`,
      name: block.filename,
      mimeType: "text/plain",
      sizeBytes: file.size,
      file,
    });
  }

  if (attachments.length > 0) {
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
  }

  return { ok: true, attachments, contextRecords };
}
