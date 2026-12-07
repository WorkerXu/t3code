import type { ComposerContextRecord, EnvironmentId } from "@t3tools/contracts";

import type { ComposerFileAttachment } from "../../composerDraftStore";
import type { buildMessageContext } from "../../lib/composerContextRecords";
import {
  appendKnowledgeContextReferences,
  mergeMessageContextWithRecords,
} from "../hindsight-project/knowledgeContextRecords";
import {
  clearThreadAutoPageSearch,
  commitThreadPinnedPagesInjection,
  prepareThreadPinnedPagesContextForSend,
  type PreparedThreadPinnedPagesSend,
} from "../hindsight-project/threadPinnedPagesSend";
import {
  commitThreadPinnedSkillsInjection,
  prepareThreadPinnedSkillsContextForSend,
} from "../mcp-tools/threadPinnedSkillsSend";
import type { ThreadPinnedSkillsCommitStateData } from "../mcp-tools/toolsApi";
import {
  useMemoryAssistStore,
  type MemoryDraftReflectState,
  type SelectedMemoryItem,
} from "../memory-assist/memoryAssistStore";
import { expandWorkbenchMentionsForSend } from "./expandWorkbenchMentionsForSend";
import { useWorkbenchMentionStore, type WorkbenchMentionChip } from "./workbenchMentionStore";

export interface WorkbenchExtrasSnapshot {
  readonly mentions: readonly WorkbenchMentionChip[];
  readonly memoryItems: readonly SelectedMemoryItem[];
  readonly reflectState: MemoryDraftReflectState | undefined;
}

export type PreparedThreadPinnedSend = PreparedThreadPinnedPagesSend & {
  readonly pinnedSkillsCommitState?: ThreadPinnedSkillsCommitStateData | null;
};

export type PreparedWorkbenchSendContext =
  | {
      readonly ok: true;
      readonly attachments: readonly ComposerFileAttachment[];
      readonly contextRecords: readonly ComposerContextRecord[];
      readonly pinnedPrepared: PreparedThreadPinnedSend;
    }
  | {
      readonly ok: false;
      readonly message: string;
    };

export function snapshotWorkbenchExtras(draftKey: string): WorkbenchExtrasSnapshot {
  const mentionState = useWorkbenchMentionStore.getState();
  const memoryState = useMemoryAssistStore.getState();
  return {
    mentions: [...mentionState.getMentions(draftKey)],
    memoryItems: [...memoryState.getSelectedItems(draftKey)],
    reflectState: memoryState.reflectByDraft[draftKey],
  };
}

export function workbenchExtrasChanged(before: WorkbenchExtrasSnapshot, draftKey: string): boolean {
  const currentMentions = useWorkbenchMentionStore.getState().getMentions(draftKey);
  if (currentMentions.length !== before.mentions.length) return true;
  for (let index = 0; index < before.mentions.length; index += 1) {
    const prev = before.mentions[index]!;
    const next = currentMentions[index]!;
    if (prev.sourceId !== next.sourceId || prev.itemId !== next.itemId) {
      return true;
    }
  }
  const currentMemories = useMemoryAssistStore.getState().getSelectedItems(draftKey);
  if (currentMemories.length !== before.memoryItems.length) return true;
  for (let index = 0; index < before.memoryItems.length; index += 1) {
    if (before.memoryItems[index]!.key !== currentMemories[index]!.key) {
      return true;
    }
  }
  return false;
}

/**
 * Consumes ONLY the workbench mentions and selected memory items carried by this send,
 * never wiping entries added by the user while preparation was in flight.
 */
export function consumeSentWorkbenchExtras(draftKey: string, sent: WorkbenchExtrasSnapshot): void {
  if (sent.mentions.length > 0) {
    const mentionStore = useWorkbenchMentionStore.getState();
    for (const chip of sent.mentions) {
      mentionStore.removeMention(draftKey, chip.sourceId, chip.itemId);
    }
  }
  const memoryStore = useMemoryAssistStore.getState();
  if (sent.memoryItems.length > 0) {
    for (const item of sent.memoryItems) {
      memoryStore.removeItem(draftKey, item.key);
    }
  }
  const afterMemoryState = useMemoryAssistStore.getState();
  const remainingMemories = afterMemoryState.getSelectedItems(draftKey);
  const currentReflect = afterMemoryState.reflectByDraft[draftKey];
  if (remainingMemories.length === 0 && currentReflect === sent.reflectState) {
    memoryStore.clearDraft(draftKey);
  }
}

/**
 * Restores sent mentions / memories after a failed send only when the user has not
 * populated replacement entries in the same draft.
 */
export function restoreWorkbenchExtrasIfEmpty(
  draftKey: string,
  sent: WorkbenchExtrasSnapshot,
): void {
  if (sent.mentions.length > 0) {
    const mentionStore = useWorkbenchMentionStore.getState();
    if (mentionStore.getMentions(draftKey).length === 0) {
      mentionStore.setMentions(draftKey, sent.mentions);
    }
  }
  if (sent.memoryItems.length > 0) {
    const memoryStore = useMemoryAssistStore.getState();
    if (memoryStore.getSelectedItems(draftKey).length === 0) {
      memoryStore.setItems(draftKey, sent.memoryItems);
    }
  }
}

export async function prepareWorkbenchSendContext(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: string;
  readonly draftKey: string;
  readonly promptText: string;
  readonly workspaceRoot: string | null | undefined;
  readonly latestCompactionId: string | null;
  readonly providerInstanceId?: string | null;
  readonly freshSession: boolean;
  readonly forceCompaction?: boolean;
  readonly isFirstTurn?: boolean;
  readonly usesAttachmentUploads: boolean;
  readonly extrasSnapshot: WorkbenchExtrasSnapshot;
}): Promise<PreparedWorkbenchSendContext> {
  let expandedAttachments: readonly ComposerFileAttachment[] = [];
  let expandedContextRecords: readonly ComposerContextRecord[] = [];

  if (input.extrasSnapshot.mentions.length > 0 || input.extrasSnapshot.memoryItems.length > 0) {
    const expanded = await expandWorkbenchMentionsForSend({
      environmentId: input.environmentId,
      mentions: input.extrasSnapshot.mentions,
      memoryItems: input.extrasSnapshot.memoryItems,
      usesAttachmentUploads: input.usesAttachmentUploads,
    });
    if (!expanded.ok) {
      return { ok: false, message: expanded.message };
    }
    expandedAttachments = expanded.attachments;
    expandedContextRecords = expanded.contextRecords;
  }

  const [pinnedPrepared, pinnedSkillsPrepared] = await Promise.all([
    prepareThreadPinnedPagesContextForSend({
      environmentId: input.environmentId,
      threadId: input.threadId,
      draftKey: input.draftKey,
      promptText: input.promptText,
      workspaceRoot: input.workspaceRoot,
      latestCompactionId: input.latestCompactionId,
      ...(input.providerInstanceId !== undefined
        ? { providerInstanceId: input.providerInstanceId }
        : {}),
      freshSession: input.freshSession,
      ...(input.forceCompaction === true ? { forceCompaction: true } : {}),
      ...(input.isFirstTurn === true ? { isFirstTurn: true } : {}),
      memoryItems: input.extrasSnapshot.memoryItems,
    }),
    prepareThreadPinnedSkillsContextForSend({
      environmentId: input.environmentId,
      threadId: input.threadId,
      promptText: input.promptText,
      latestCompactionId: input.latestCompactionId,
      ...(input.providerInstanceId !== undefined
        ? { providerInstanceId: input.providerInstanceId }
        : {}),
      freshSession: input.freshSession,
      ...(input.forceCompaction === true ? { forceCompaction: true } : {}),
      ...(input.isFirstTurn === true ? { isFirstTurn: true } : {}),
    }),
  ]);

  return {
    ok: true,
    attachments: expandedAttachments,
    contextRecords: [
      ...expandedContextRecords,
      ...pinnedPrepared.contextRecords,
      ...pinnedSkillsPrepared.contextRecords,
    ],
    pinnedPrepared: {
      ...pinnedPrepared,
      pinnedSkillsCommitState: pinnedSkillsPrepared.commitState,
    },
  };
}

export function applyWorkbenchContextToMessage(input: {
  readonly text: string;
  readonly context: ReturnType<typeof buildMessageContext>;
  readonly contextRecords: readonly ComposerContextRecord[];
}): {
  readonly text: string;
  readonly context: ReturnType<typeof buildMessageContext>;
} {
  return {
    text: appendKnowledgeContextReferences(input.text, input.contextRecords),
    context: mergeMessageContextWithRecords(input.context, input.contextRecords),
  };
}

export function commitWorkbenchSendPostEffects(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: string;
  readonly draftKey: string;
  readonly pinnedPrepared: PreparedThreadPinnedSend;
  readonly messageId?: string | null;
  readonly providerInstanceId?: string | null;
  readonly commitPinnedPages?: boolean;
}): void {
  if (input.pinnedPrepared.autoSearchConsumed) {
    clearThreadAutoPageSearch(input.draftKey, input.pinnedPrepared.autoSearchRevision);
  }
  if (input.commitPinnedPages !== false && input.pinnedPrepared.commitState) {
    void commitThreadPinnedPagesInjection({
      environmentId: input.environmentId,
      threadId: input.threadId,
      commitState: input.pinnedPrepared.commitState,
      ...(input.messageId !== undefined ? { messageId: input.messageId } : {}),
      ...(input.providerInstanceId !== undefined
        ? { providerInstanceId: input.providerInstanceId }
        : {}),
    });
  }
  if (input.commitPinnedPages !== false && input.pinnedPrepared.pinnedSkillsCommitState) {
    void commitThreadPinnedSkillsInjection({
      environmentId: input.environmentId,
      threadId: input.threadId,
      commitState: input.pinnedPrepared.pinnedSkillsCommitState,
      ...(input.messageId !== undefined ? { messageId: input.messageId } : {}),
    });
  }
}
