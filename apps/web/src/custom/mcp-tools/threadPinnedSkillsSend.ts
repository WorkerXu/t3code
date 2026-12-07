import type { ComposerContextRecord, EnvironmentId } from "@t3tools/contracts";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { serverEnvironment } from "../../state/server";
import { buildThreadSkillsContextRecord } from "./threadSkillContextRecords";
import { threadPinnedSkillsKey, useThreadPinnedSkillsStore } from "./threadPinnedSkillsStore";
import {
  markThreadPinnedSkillsInjected,
  prepareThreadPinnedSkillsForSend,
  type ThreadPinnedSkillsCommitStateData,
} from "./toolsApi";

let pinnedSkillsContextSeq = 0;

export interface PreparedThreadPinnedSkillsSend {
  readonly contextRecords: readonly ComposerContextRecord[];
  readonly commitState: ThreadPinnedSkillsCommitStateData | null;
}

function isAntigravityProviderInstance(
  environmentId: EnvironmentId,
  providerInstanceId: string | null | undefined,
): boolean {
  if (!providerInstanceId) return false;
  const providers = appAtomRegistry.get(serverEnvironment.providersValueAtom(environmentId));
  const matched = providers?.find((provider) => provider.instanceId === providerInstanceId);
  if (matched) return matched.driver === "antigravity";
  return providerInstanceId === "antigravity";
}

export async function prepareThreadPinnedSkillsContextForSend(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: string;
  readonly promptText?: string;
  readonly latestCompactionId: string | null;
  readonly providerInstanceId?: string | null;
  readonly freshSession: boolean;
  readonly forceCompaction?: boolean;
  readonly isFirstTurn?: boolean;
}): Promise<PreparedThreadPinnedSkillsSend> {
  const trimmedPrompt = input.promptText?.trim() ?? "";
  // Never attach extra context to slash commands (e.g. /compact).
  if (trimmedPrompt.startsWith("/")) {
    return { contextRecords: [], commitState: null };
  }

  const localEnvironmentId = appAtomRegistry.get(localEnvironmentIdAtom);
  if (localEnvironmentId === null || localEnvironmentId !== input.environmentId) {
    return { contextRecords: [], commitState: null };
  }

  const providerInstanceId = input.providerInstanceId?.trim() || null;
  if (
    !providerInstanceId ||
    !isAntigravityProviderInstance(input.environmentId, providerInstanceId)
  ) {
    return { contextRecords: [], commitState: null };
  }

  let prepared;
  try {
    prepared = await prepareThreadPinnedSkillsForSend({
      environmentId: input.environmentId,
      threadId: input.threadId,
      providerInstanceId,
      latestCompactionId: input.latestCompactionId,
      freshSession: input.freshSession,
      ...(input.forceCompaction === true ? { forceCompaction: true } : {}),
      ...(input.isFirstTurn === true ? { isFirstTurn: true } : {}),
    });
  } catch {
    // Non-blocking: never block message dispatch when Sidecar is unreachable.
    return { contextRecords: [], commitState: null };
  }

  if (!prepared.shouldInject || !prepared.block) {
    return { contextRecords: [], commitState: null };
  }

  pinnedSkillsContextSeq += 1;
  const record = buildThreadSkillsContextRecord({
    producerId: `ts-${String(Date.now())}-${String(pinnedSkillsContextSeq)}`,
    reason: prepared.reason,
    skillCount: prepared.skillCount,
    text: prepared.block.text,
  });

  return {
    contextRecords: [record],
    commitState: prepared.commitState ?? null,
  };
}

export async function commitThreadPinnedSkillsInjection(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: string;
  readonly commitState: ThreadPinnedSkillsCommitStateData;
  readonly messageId?: string | null;
}): Promise<void> {
  try {
    const res = await markThreadPinnedSkillsInjected({
      environmentId: input.environmentId,
      threadId: input.threadId,
      providerInstanceId: input.commitState.providerInstanceId,
      signature: input.commitState.signature,
      compactionId: input.commitState.compactionId,
      ...(input.messageId ? { messageId: input.messageId } : {}),
      reason: input.commitState.reason,
      cleared: input.commitState.cleared,
    });
    useThreadPinnedSkillsStore
      .getState()
      .applyInjected(
        threadPinnedSkillsKey(
          input.environmentId,
          input.threadId,
          input.commitState.providerInstanceId,
        ),
        res.lastInjectedAt,
      );
  } catch {
    // Non-blocking: next turn will reconcile state.
  }
}
