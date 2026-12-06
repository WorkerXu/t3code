/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom thread pinned knowledge pages send-time injection helper */
import type { ComposerContextRecord, EnvironmentId } from "@t3tools/contracts";

import { stackedThreadToast, toastManager } from "../../components/ui/toast";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import type { SelectedMemoryItem } from "../memory-assist/memoryAssistStore";
import { WorkbenchApiError } from "../workbench/api";
import {
  markThreadPinnedPagesInjected,
  prepareThreadPinnedPagesForSend,
  type ThreadPinnedPagesCommitStateData,
} from "./api";
import { buildKnowledgeGuideContextRecord } from "./knowledgeContextRecords";
import { threadPinnedPagesKey, useThreadPinnedPagesStore } from "./threadPinnedPagesStore";

let pinnedContextSeq = 0;

export interface PreparedThreadPinnedPagesSend {
  readonly contextRecords: readonly ComposerContextRecord[];
  readonly commitState: ThreadPinnedPagesCommitStateData | null;
  readonly autoSearchConsumed: boolean;
  readonly autoSearchRevision: number | null;
}

export function clearThreadAutoPageSearch(
  draftKey: string,
  expectedRevision?: number | null,
): void {
  useThreadPinnedPagesStore.getState().clearAutoSearch(draftKey, expectedRevision ?? undefined);
}

export async function prepareThreadPinnedPagesContextForSend(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: string;
  readonly draftKey?: string;
  readonly promptText?: string;
  readonly workspaceRoot: string | null | undefined;
  readonly latestCompactionId: string | null;
  readonly providerInstanceId?: string | null;
  readonly freshSession: boolean;
  readonly forceCompaction?: boolean;
  readonly isFirstTurn?: boolean;
  readonly memoryItems?: readonly SelectedMemoryItem[];
}): Promise<PreparedThreadPinnedPagesSend> {
  const trimmedPrompt = input.promptText?.trim() ?? "";
  // Never attach knowledge context to slash commands (e.g. /compact requires empty extra payload
  // and clean text to trigger native compaction, and slash commands must not consume one-shot search).
  if (trimmedPrompt.startsWith("/")) {
    return {
      contextRecords: [],
      commitState: null,
      autoSearchConsumed: false,
      autoSearchRevision: null,
    };
  }

  const storeState = useThreadPinnedPagesStore.getState();
  const autoSearchArmed = Boolean(
    input.draftKey && storeState.autoSearchEnabledByDraft[input.draftKey],
  );
  const autoSearchRevision =
    autoSearchArmed && input.draftKey
      ? (storeState.autoSearchRevisionByDraft[input.draftKey] ?? 0)
      : null;

  const localEnvironmentId = appAtomRegistry.get(localEnvironmentIdAtom);
  if (localEnvironmentId === null || localEnvironmentId !== input.environmentId) {
    return {
      contextRecords: [],
      commitState: null,
      autoSearchConsumed: false,
      autoSearchRevision,
    };
  }
  const workspaceRoot = input.workspaceRoot?.trim();
  if (!workspaceRoot) {
    return {
      contextRecords: [],
      commitState: null,
      autoSearchConsumed: false,
      autoSearchRevision,
    };
  }

  const excludePageIds = (input.memoryItems ?? [])
    .filter((item) => item.ref.kind === "page")
    .map((item) => item.ref.id);
  const autoSearchQuery = autoSearchArmed && trimmedPrompt.length > 0 ? trimmedPrompt : undefined;

  let prepared;
  try {
    prepared = await prepareThreadPinnedPagesForSend({
      environmentId: input.environmentId,
      threadId: input.threadId,
      workspaceRoot,
      latestCompactionId: input.latestCompactionId,
      ...(input.providerInstanceId !== undefined
        ? { providerInstanceId: input.providerInstanceId }
        : {}),
      freshSession: input.freshSession,
      ...(input.forceCompaction === true ? { forceCompaction: true } : {}),
      ...(input.isFirstTurn === true ? { isFirstTurn: true } : {}),
      ...(excludePageIds.length > 0 ? { excludePageIds } : {}),
      ...(autoSearchQuery ? { autoSearchQuery } : {}),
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
          title: "知识页引导准备失败，已继续发送",
          description: error.message,
        }),
      );
    }
    return {
      contextRecords: [],
      commitState: null,
      autoSearchConsumed: false,
      autoSearchRevision,
    };
  }

  const autoSearchConsumed = Boolean(autoSearchQuery);
  if (prepared.autoSearchSkippedReason === "first_turn_hook_active") {
    toastManager.add(
      stackedThreadToast({
        type: "info",
        title: "首轮已由 Hindsight 自动匹配知识页",
      }),
    );
  }

  if (!prepared.shouldInject || !prepared.block) {
    return {
      contextRecords: [],
      commitState: null,
      autoSearchConsumed,
      autoSearchRevision,
    };
  }

  pinnedContextSeq += 1;
  const record = buildKnowledgeGuideContextRecord({
    producerId: `kp-${String(Date.now())}-${String(pinnedContextSeq)}`,
    reason: prepared.reason,
    pinnedCount: prepared.pinnedCount,
    autoMatchedCount: prepared.autoMatchedCount,
    text: prepared.block.text,
  });

  return {
    contextRecords: [record],
    commitState: prepared.commitState ?? null,
    autoSearchConsumed,
    autoSearchRevision,
  };
}

export async function commitThreadPinnedPagesInjection(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: string;
  readonly commitState: ThreadPinnedPagesCommitStateData;
  readonly messageId?: string | null;
  readonly providerInstanceId?: string | null;
}): Promise<void> {
  try {
    const providerInstanceId =
      input.providerInstanceId !== undefined
        ? input.providerInstanceId
        : input.commitState.providerInstanceId;
    const res = await markThreadPinnedPagesInjected({
      environmentId: input.environmentId,
      threadId: input.threadId,
      bankId: input.commitState.bankId,
      signature: input.commitState.signature,
      compactionId: input.commitState.compactionId,
      ...(providerInstanceId !== undefined ? { providerInstanceId } : {}),
      ...(input.messageId !== undefined ? { messageId: input.messageId } : {}),
      ...(input.commitState.reason !== undefined ? { reason: input.commitState.reason } : {}),
    });
    useThreadPinnedPagesStore
      .getState()
      .applyInjected(threadPinnedPagesKey(input.environmentId, input.threadId), res.lastInjectedAt);
  } catch {
    // Non-blocking: message already dispatched; next turn will reconcile state.
  }
}
