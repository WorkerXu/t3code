import type { ComposerContextRecord, EnvironmentId, TaskFolder } from "@t3tools/contracts";

import type { ComposerFileAttachment } from "../../composerDraftStore";
import type { buildMessageContext } from "../../lib/composerContextRecords";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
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
  useMemoryAssistStore,
  type MemoryDraftReflectState,
  type SelectedMemoryItem,
} from "../memory-assist/memoryAssistStore";
import {
  commitThreadRulebooksInjection,
  prepareThreadRulebooksContextForSend,
  type PreparedThreadRulebooksSend,
} from "../rulebooks/rulebooksSend";
import { expandWorkbenchMentionsForSend } from "./expandWorkbenchMentionsForSend";
import { useWorkbenchMentionStore, type WorkbenchMentionChip } from "./workbenchMentionStore";

export interface WorkbenchExtrasSnapshot {
  readonly mentions: readonly WorkbenchMentionChip[];
  readonly memoryItems: readonly SelectedMemoryItem[];
  readonly reflectState: MemoryDraftReflectState | undefined;
}

export type PreparedWorkbenchSendContext =
  | {
      readonly ok: true;
      readonly attachments: readonly ComposerFileAttachment[];
      readonly contextRecords: readonly ComposerContextRecord[];
      readonly pinnedPrepared: PreparedThreadPinnedPagesSend;
      readonly rulebooksPrepared: PreparedThreadRulebooksSend;
    }
  | {
      readonly ok: false;
      readonly message: string;
    };

const EMPTY_WORKBENCH_EXTRAS: WorkbenchExtrasSnapshot = {
  mentions: [],
  memoryItems: [],
  reflectState: undefined,
};

function isLocalWorkbenchEnvironmentId(environmentId: EnvironmentId): boolean {
  const localEnvironmentId = appAtomRegistry.get(localEnvironmentIdAtom);
  return localEnvironmentId !== null && localEnvironmentId === environmentId;
}

export function snapshotWorkbenchExtras(
  draftKey: string,
  environmentId?: EnvironmentId,
): WorkbenchExtrasSnapshot {
  if (environmentId !== undefined && !isLocalWorkbenchEnvironmentId(environmentId)) {
    return EMPTY_WORKBENCH_EXTRAS;
  }
  const mentionState = useWorkbenchMentionStore.getState();
  const memoryState = useMemoryAssistStore.getState();
  return {
    mentions: [...mentionState.getMentions(draftKey)],
    memoryItems: [...memoryState.getSelectedItems(draftKey)],
    reflectState: memoryState.reflectByDraft[draftKey],
  };
}

export function workbenchExtrasChanged(
  before: WorkbenchExtrasSnapshot,
  draftKey: string,
  environmentId?: EnvironmentId,
): boolean {
  if (environmentId !== undefined && !isLocalWorkbenchEnvironmentId(environmentId)) {
    return before.mentions.length > 0 || before.memoryItems.length > 0;
  }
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
  readonly projectId?: string | null;
  readonly workspaceRoot: string | null | undefined;
  readonly worktreePath?: string | null;
  readonly taskFolder?: TaskFolder | null;
  readonly worktreeRepositories?: ReadonlyArray<{ readonly path: string }> | undefined;
  readonly repoNames?: readonly string[] | undefined;
  readonly repoPaths?: readonly string[] | undefined;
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

  if (
    isLocalWorkbenchEnvironmentId(input.environmentId) &&
    (input.extrasSnapshot.mentions.length > 0 || input.extrasSnapshot.memoryItems.length > 0)
  ) {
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

  const [pinnedPrepared, rulebooksPrepared] = await Promise.all([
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
    prepareThreadRulebooksContextForSend({
      environmentId: input.environmentId,
      threadId: input.threadId,
      promptText: input.promptText,
      ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
      workspaceRoot: input.workspaceRoot,
      ...(input.worktreePath !== undefined ? { worktreePath: input.worktreePath } : {}),
      ...(input.taskFolder !== undefined ? { taskFolder: input.taskFolder } : {}),
      ...(input.worktreeRepositories !== undefined
        ? { worktreeRepositories: input.worktreeRepositories }
        : {}),
      ...(input.repoNames !== undefined ? { repoNames: input.repoNames } : {}),
      ...(input.repoPaths !== undefined ? { repoPaths: input.repoPaths } : {}),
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
      ...rulebooksPrepared.contextRecords,
    ],
    pinnedPrepared,
    rulebooksPrepared,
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
  readonly pinnedPrepared: PreparedThreadPinnedPagesSend;
  readonly rulebooksPrepared?: PreparedThreadRulebooksSend;
  readonly messageId?: string | null;
  readonly providerInstanceId?: string | null;
  readonly commitPinnedPages?: boolean;
  readonly commitRulebooks?: boolean;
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
  if (input.commitRulebooks !== false && input.rulebooksPrepared?.commitState) {
    void commitThreadRulebooksInjection({
      environmentId: input.environmentId,
      threadId: input.threadId,
      commitState: input.rulebooksPrepared.commitState,
      ...(input.messageId !== undefined ? { messageId: input.messageId } : {}),
      ...(input.providerInstanceId !== undefined
        ? { providerInstanceId: input.providerInstanceId }
        : {}),
    });
  }
}
