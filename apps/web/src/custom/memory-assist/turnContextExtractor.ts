import type { ThreadCheckpointSummary } from "@t3tools/client-runtime/state/thread-checkpoints";
import type { ThreadHistoryGapSeam } from "@t3tools/client-runtime/state/threads";
import { turnItemIsWithdrawnReply } from "@t3tools/client-runtime/state/turn-item-presentation";
import { resolveUserMessagePresentation } from "@t3tools/client-runtime/user-message";
import type {
  OrchestrationV2ExecutionNode,
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2Run,
  OrchestrationV2RunAttempt,
  OrchestrationV2TurnItem,
  ScopedThreadRef,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import { stripInlineContextReferences } from "../../lib/composerContextReferences";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readThreadVisibleTurnItems } from "../../state/entities";
import { environmentThreadDetails } from "../../state/threads";

const MAX_USER_PROMPT_CODE_POINTS = 800;
const MAX_FOLLOW_UPS_CODE_POINTS = 500;
const MAX_ASSISTANT_ANSWER_CODE_POINTS = 2500;
const ASSISTANT_ANSWER_HEAD_CODE_POINTS = 1500;
const ASSISTANT_ANSWER_TAIL_CODE_POINTS = 1000;
const MAX_CHANGED_FILES_COUNT = 20;
const MAX_CHANGED_FILE_PATH_CODE_POINTS = 512;
const MAX_CONTEXT_LABEL_SNIPPET_CODE_POINTS = 40;

const HINDSIGHT_MEMORY_BLOCK_RE = /<hindsight_memory\b[^>]*>[\s\S]*?<\/hindsight_memory>/giu;
const CODE_FENCE_LINE_RE = /^[ \t]*`{3,}/gmu;

export interface TurnReflectChangedFile {
  readonly path: string;
  readonly kind?: string;
  readonly additions?: number;
  readonly deletions?: number;
}

export interface TurnReflectSnapshot {
  readonly contextKey: string;
  readonly contextLabel: string;
  readonly userPrompt: string;
  readonly userFollowUps: readonly string[];
  readonly assistantAnswer: string;
  readonly changedFiles: readonly TurnReflectChangedFile[];
  readonly interrupted: boolean;
  readonly incomplete: boolean;
  readonly filesIncomplete: boolean;
  readonly turnStartedAt: string | null;
}

type RunLike = Pick<
  OrchestrationV2Run,
  "id" | "userMessageId" | "requestedAt" | "startedAt" | "workStartedAt"
>;

type AttemptLike = Pick<
  OrchestrationV2RunAttempt,
  "id" | "runId" | "rootNodeId" | "status" | "attemptOrdinal"
>;

type NodeLike = Pick<OrchestrationV2ExecutionNode, "id" | "parentNodeId" | "rootNodeId">;

export interface ExtractTurnReflectSnapshotInput {
  readonly visibleTurnItems: ReadonlyArray<OrchestrationV2ProjectedTurnItem>;
  readonly anchorSourceThreadId: ThreadId;
  readonly anchorSourceItemId: TurnItemId;
  readonly fallbackMessageText?: string;
  readonly runs?: ReadonlyArray<RunLike>;
  readonly attempts?: ReadonlyArray<AttemptLike>;
  readonly nodes?: ReadonlyArray<NodeLike>;
  readonly checkpoints?: ReadonlyArray<ThreadCheckpointSummary>;
  readonly historyGaps?: ReadonlyArray<Pick<ThreadHistoryGapSeam, "seamItemId" | "ordinal">>;
}

function countCodePoints(text: string): number {
  let count = 0;
  for (const _cp of text) {
    count += 1;
  }
  return count;
}

function hasOddCodeFence(text: string): boolean {
  const matches = text.match(CODE_FENCE_LINE_RE);
  return matches !== null && matches.length % 2 === 1;
}

function trimHeadCodePoints(text: string, maxCodePoints: number): string {
  const trimmed = text.trim();
  if (maxCodePoints <= 0 || trimmed.length === 0) return "";
  const cps = Array.from(trimmed);
  if (cps.length <= maxCodePoints) return trimmed;

  const minMarker = "[…已省略 1 字…]";
  if (maxCodePoints <= countCodePoints(minMarker) + 4) {
    return cps.slice(0, maxCodePoints).join("");
  }

  let keep = Math.max(0, maxCodePoints - 18);
  let head = "";
  let closeFence = false;
  let marker = "";

  for (let pass = 0; pass < 4; pass += 1) {
    head = cps.slice(0, keep).join("").trimEnd();
    closeFence = hasOddCodeFence(head);
    const keptCount = countCodePoints(head);
    const omitted = Math.max(1, cps.length - keptCount);
    marker = `\n[…已省略 ${String(omitted)} 字…]`;
    const fenceSuffix = closeFence ? "\n```" : "";
    const budgetForHead = maxCodePoints - countCodePoints(marker) - countCodePoints(fenceSuffix);
    if (budgetForHead <= 0) {
      return cps.slice(0, maxCodePoints).join("");
    }
    if (keptCount <= budgetForHead && keep === budgetForHead) {
      break;
    }
    keep = budgetForHead;
  }

  head = cps.slice(0, keep).join("").trimEnd();
  closeFence = hasOddCodeFence(head);
  const keptCount = countCodePoints(head);
  const omitted = Math.max(1, cps.length - keptCount);
  let assembled = `${head}${closeFence ? "\n```" : ""}\n[…已省略 ${String(omitted)} 字…]`;
  while (countCodePoints(assembled) > maxCodePoints && keep > 0) {
    keep -= 1;
    head = cps.slice(0, keep).join("").trimEnd();
    closeFence = hasOddCodeFence(head);
    const nextOmitted = Math.max(1, cps.length - countCodePoints(head));
    assembled = `${head}${closeFence ? "\n```" : ""}\n[…已省略 ${String(nextOmitted)} 字…]`;
  }
  return assembled;
}

function trimHeadTailCodePoints(
  text: string,
  maxCodePoints: number,
  preferredHead = ASSISTANT_ANSWER_HEAD_CODE_POINTS,
  preferredTail = ASSISTANT_ANSWER_TAIL_CODE_POINTS,
): string {
  const trimmed = text.trim();
  if (maxCodePoints <= 0 || trimmed.length === 0) return "";
  const cps = Array.from(trimmed);
  if (cps.length <= maxCodePoints) return trimmed;
  if (maxCodePoints < 64) {
    return trimHeadCodePoints(trimmed, maxCodePoints);
  }

  const headRatio = preferredHead / (preferredHead + preferredTail);
  let headBudget = Math.max(
    1,
    Math.min(preferredHead, Math.floor((maxCodePoints - 24) * headRatio)),
  );
  let tailBudget = Math.max(1, Math.min(preferredTail, maxCodePoints - 24 - headBudget));

  const build = (hLen: number, tLen: number) => {
    const head = cps.slice(0, hLen).join("").trimEnd();
    const tail = cps
      .slice(cps.length - tLen)
      .join("")
      .trimStart();
    const closeHead = hasOddCodeFence(head);
    const openTail = hasOddCodeFence(tail);
    const omitted = Math.max(1, cps.length - countCodePoints(head) - countCodePoints(tail));
    const headPart = closeHead ? `${head}\n\`\`\`` : head;
    const tailPart = openTail ? `\`\`\`\n${tail}` : tail;
    return `${headPart}\n[…已省略 ${String(omitted)} 字…]\n${tailPart}`;
  };

  let candidate = build(headBudget, tailBudget);
  let guard = 0;
  while (countCodePoints(candidate) > maxCodePoints && guard < 16) {
    const overflow = countCodePoints(candidate) - maxCodePoints;
    const trimHead = Math.ceil(overflow * headRatio);
    const trimTail = overflow - trimHead;
    headBudget = Math.max(1, headBudget - trimHead);
    tailBudget = Math.max(1, tailBudget - trimTail);
    candidate = build(headBudget, tailBudget);
    guard += 1;
  }

  if (countCodePoints(candidate) > maxCodePoints) {
    return trimHeadCodePoints(trimmed, maxCodePoints);
  }
  return candidate;
}

function trimFollowUps(rawFollowUps: readonly string[]): readonly string[] {
  const out: string[] = [];
  let remaining = MAX_FOLLOW_UPS_CODE_POINTS;

  for (const raw of rawFollowUps) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (remaining <= 0) break;
    const len = countCodePoints(trimmed);
    if (len <= remaining) {
      out.push(trimmed);
      remaining -= len;
    } else {
      const clipped = trimHeadCodePoints(trimmed, remaining);
      if (clipped) out.push(clipped);
      remaining = 0;
      break;
    }
  }
  return out;
}

function sanitizeUserText(raw: string): string {
  const withoutMemory = raw.replace(HINDSIGHT_MEMORY_BLOCK_RE, "");
  const withoutRefs = stripInlineContextReferences(withoutMemory);
  return withoutRefs.replace(/\n{3,}/gu, "\n\n").trim();
}

function sanitizeAssistantText(raw: string): string {
  return raw.replace(HINDSIGHT_MEMORY_BLOCK_RE, "").trim();
}

function buildContextLabel(userPrompt: string, assistantAnswer: string): string {
  const source = userPrompt || assistantAnswer;
  const firstLine =
    source
      .split(/\r?\n/u)
      .map((line) =>
        line
          .replace(/^#{1,6}\s+/u, "")
          .replace(/^[-*+]\s+/u, "")
          .replace(/[*_`~]/gu, "")
          .replace(/\s+/gu, " ")
          .trim(),
      )
      .find((line) => line.length > 0) ?? "";
  if (!firstLine) return "针对：本轮对话";
  const cps = Array.from(firstLine);
  const snippet =
    cps.length <= MAX_CONTEXT_LABEL_SNIPPET_CODE_POINTS
      ? firstLine
      : `${cps.slice(0, MAX_CONTEXT_LABEL_SNIPPET_CODE_POINTS - 1).join("")}…`;
  return `针对：${snippet}`;
}

function toIsoTimestamp(value: DateTime.Utc | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") {
    return Number.isFinite(Date.parse(value)) ? value : null;
  }
  return DateTime.formatIso(value);
}

function earliestIsoTimestamp(candidates: ReadonlyArray<string | null>): string | null {
  let bestIso: string | null = null;
  let bestMs = Number.POSITIVE_INFINITY;
  for (const iso of candidates) {
    if (!iso) continue;
    const ms = Date.parse(iso);
    if (Number.isFinite(ms) && ms < bestMs) {
      bestMs = ms;
      bestIso = iso;
    }
  }
  return bestIso;
}

type UserMessageTurnItem = Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }>;
type AssistantMessageTurnItem = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "assistant_message" }
>;

function extractHumanUserMessageText(item: UserMessageTurnItem): string | null {
  if (item.idleCompaction !== undefined) return null;
  if (item.inputIntent === "queued_turn" && item.status === "pending") return null;
  const presentation = resolveUserMessagePresentation({
    id: item.messageId,
    role: "user",
    text: item.text,
    createdBy: item.createdBy,
    creationSource: item.creationSource,
    scheduledTaskId: item.scheduledTaskId,
    context: item.context,
  });
  if (presentation.attribution === "automation" || presentation.attribution === "t3code") {
    return null;
  }
  return sanitizeUserText(presentation.text);
}

function isUsableAssistantItem(item: OrchestrationV2TurnItem): item is AssistantMessageTurnItem {
  return (
    item.type === "assistant_message" &&
    !turnItemIsWithdrawnReply(item) &&
    item.status !== "cancelled"
  );
}

function mergeAssistantSegments(
  items: ReadonlyArray<AssistantMessageTurnItem>,
  fallbackMessageText: string | undefined,
): string {
  const substantive = items
    .filter((item) => item.phase !== "commentary")
    .map((item) => sanitizeAssistantText(item.text))
    .filter((text) => text.length > 0);
  if (substantive.length > 0) {
    return substantive.join("\n\n");
  }
  const commentary = items
    .filter((item) => item.phase === "commentary")
    .map((item) => sanitizeAssistantText(item.text))
    .filter((text) => text.length > 0);
  if (commentary.length > 0) {
    return commentary.join("\n\n");
  }
  return sanitizeAssistantText(fallbackMessageText ?? "");
}

function extractCheckpointChangedFiles(
  runId: OrchestrationV2TurnItem["runId"],
  checkpoints: ReadonlyArray<ThreadCheckpointSummary> | undefined,
  hasFileEditEvidence: boolean,
): {
  readonly changedFiles: readonly TurnReflectChangedFile[];
  readonly filesIncomplete: boolean;
} {
  if (runId === null || !checkpoints || checkpoints.length === 0) {
    return { changedFiles: [], filesIncomplete: false };
  }
  const matching = checkpoints.filter((checkpoint) => checkpoint.runId === runId);
  if (matching.length === 0) {
    return { changedFiles: [], filesIncomplete: false };
  }

  let filesIncomplete = false;
  let hasMissingOrErrorCheckpoint = false;
  const byPath = new Map<string, TurnReflectChangedFile>();
  const addFile = (
    rawPath: string,
    file: { readonly kind: string; readonly additions: number; readonly deletions: number },
  ) => {
    const trimmedPath = rawPath.trim();
    if (!trimmedPath) return;
    const safePath =
      countCodePoints(trimmedPath) <= MAX_CHANGED_FILE_PATH_CODE_POINTS
        ? trimmedPath
        : Array.from(trimmedPath).slice(0, MAX_CHANGED_FILE_PATH_CODE_POINTS).join("");
    byPath.set(safePath, {
      path: safePath,
      ...(file.kind.trim() ? { kind: file.kind.trim() } : {}),
      additions: file.additions,
      deletions: file.deletions,
    });
  };

  for (const checkpoint of matching) {
    if (checkpoint.status === "missing" || checkpoint.status === "error") {
      hasMissingOrErrorCheckpoint = true;
    }
    if (
      checkpoint.filesTotal !== undefined &&
      checkpoint.filesTotal.count > checkpoint.files.length
    ) {
      filesIncomplete = true;
    }
    for (const file of checkpoint.files) {
      addFile(file.path, file);
    }
    for (const repo of checkpoint.repositories ?? []) {
      if (
        repo.baselineMissing ||
        (repo.filesTotal !== undefined && repo.filesTotal.count > repo.files.length)
      ) {
        filesIncomplete = true;
      }
      const prefix =
        repo.relativePath !== undefined
          ? repo.relativePath === "" || repo.relativePath === "."
            ? ""
            : `${repo.relativePath}/`
          : repo.name
            ? `${repo.name}/`
            : "";
      for (const file of repo.files) {
        const trimmed = file.path.trim();
        if (!trimmed) continue;
        addFile(`${prefix}${trimmed}`, file);
      }
    }
  }

  const allFiles = Array.from(byPath.values());
  if (allFiles.length > MAX_CHANGED_FILES_COUNT) {
    filesIncomplete = true;
  }
  if (hasMissingOrErrorCheckpoint && allFiles.length === 0 && hasFileEditEvidence) {
    filesIncomplete = true;
  }
  return {
    changedFiles: allFiles.slice(0, MAX_CHANGED_FILES_COUNT),
    filesIncomplete,
  };
}

export function extractTurnReflectSnapshot(
  input: ExtractTurnReflectSnapshotInput,
): TurnReflectSnapshot {
  const contextKey = `${input.anchorSourceThreadId}:${input.anchorSourceItemId}`;
  const anchorIndex = input.visibleTurnItems.findIndex(
    (row) =>
      row.sourceThreadId === input.anchorSourceThreadId &&
      row.sourceItemId === input.anchorSourceItemId,
  );

  if (anchorIndex < 0) {
    const fallbackAnswer = trimHeadTailCodePoints(
      sanitizeAssistantText(input.fallbackMessageText ?? ""),
      MAX_ASSISTANT_ANSWER_CODE_POINTS,
    );
    return {
      contextKey,
      contextLabel: buildContextLabel("", fallbackAnswer),
      userPrompt: "",
      userFollowUps: [],
      assistantAnswer: fallbackAnswer,
      changedFiles: [],
      interrupted: false,
      incomplete: true,
      filesIncomplete: false,
      turnStartedAt: null,
    };
  }

  const anchorRow = input.visibleTurnItems[anchorIndex]!;
  const anchorItem = anchorRow.item;
  const interrupted = anchorItem.status === "interrupted";

  const attemptByRootNodeId = new Map(
    (input.attempts ?? []).map((attempt) => [attempt.rootNodeId, attempt] as const),
  );
  const nodeById = new Map((input.nodes ?? []).map((node) => [node.id, node] as const));

  const resolveAttempt = (item: OrchestrationV2TurnItem): AttemptLike | undefined => {
    if (item.nodeId === null || item.runId === null) return undefined;
    let nodeId: OrchestrationV2ExecutionNode["id"] | null = item.nodeId;
    const visited = new Set<OrchestrationV2ExecutionNode["id"]>();
    while (nodeId !== null && !visited.has(nodeId)) {
      visited.add(nodeId);
      const directAttempt = attemptByRootNodeId.get(nodeId);
      if (directAttempt?.runId === item.runId) return directAttempt;
      const node = nodeById.get(nodeId);
      if (node === undefined) return undefined;
      const rootAttempt = attemptByRootNodeId.get(node.rootNodeId);
      if (rootAttempt?.runId === item.runId) return rootAttempt;
      nodeId = node.parentNodeId;
    }
    return undefined;
  };

  let primaryUserRow: { readonly item: UserMessageTurnItem; readonly text: string } | null = null;
  const followUpTexts: string[] = [];
  const assistantSegments: AssistantMessageTurnItem[] = [];
  let matchedRun: RunLike | undefined;
  let hasFileEditEvidence = false;

  if (anchorItem.runId !== null) {
    const targetRunId = anchorItem.runId;
    matchedRun = (input.runs ?? []).find((run) => run.id === targetRunId);
    const anchorAttempt = resolveAttempt(anchorItem);

    const runUserCandidates: Array<{ readonly item: UserMessageTurnItem; readonly text: string }> =
      [];

    for (let index = 0; index <= anchorIndex; index += 1) {
      const { item } = input.visibleTurnItems[index]!;
      if (item.type === "user_message" && index < anchorIndex) {
        const matchesRun =
          item.runId === targetRunId ||
          (matchedRun !== undefined && item.messageId === matchedRun.userMessageId);
        if (!matchesRun) continue;
        const text = extractHumanUserMessageText(item);
        if (text === null) continue;
        runUserCandidates.push({ item, text });
        continue;
      }

      if (item.runId !== targetRunId) continue;
      const itemAttempt = resolveAttempt(item);
      if (anchorAttempt !== undefined) {
        if (itemAttempt !== undefined && itemAttempt.id !== anchorAttempt.id) {
          continue;
        }
      } else if (itemAttempt?.status === "superseded") {
        continue;
      }

      if (item.type === "file_change") {
        if (item.status !== "failed" && item.status !== "cancelled") {
          hasFileEditEvidence = true;
        }
        continue;
      }

      if (!isUsableAssistantItem(item)) continue;
      assistantSegments.push(item);
    }

    if (runUserCandidates.length > 0) {
      const explicitPrimaryIndex =
        matchedRun !== undefined
          ? runUserCandidates.findIndex(
              (candidate) => candidate.item.messageId === matchedRun!.userMessageId,
            )
          : -1;
      const nonSteerIndex = runUserCandidates.findIndex(
        (candidate) =>
          candidate.item.inputIntent !== "steer" &&
          candidate.item.inputIntent !== "promoted_queued_to_steer",
      );
      const primaryIndex =
        explicitPrimaryIndex >= 0
          ? explicitPrimaryIndex
          : matchedRun !== undefined
            ? nonSteerIndex
            : nonSteerIndex >= 0
              ? nonSteerIndex
              : 0;
      primaryUserRow = primaryIndex >= 0 ? (runUserCandidates[primaryIndex] ?? null) : null;
      for (let idx = 0; idx < runUserCandidates.length; idx += 1) {
        if (idx === primaryIndex) continue;
        const followUp = runUserCandidates[idx]!.text;
        if (followUp.length > 0) followUpTexts.push(followUp);
      }
    }
  } else {
    const gapSeamIds = new Set((input.historyGaps ?? []).map((gap) => gap.seamItemId));
    const unkeyedAssistantsReversed: AssistantMessageTurnItem[] = [];
    const unkeyedUsersReversed: Array<{
      readonly item: UserMessageTurnItem;
      readonly text: string;
    }> = [];
    let collectingUsers = false;

    for (let index = anchorIndex; index >= 0; index -= 1) {
      const row = input.visibleTurnItems[index]!;
      const { item } = row;
      if (item.runId !== null) break;

      if (item.type === "user_message") {
        const text = extractHumanUserMessageText(item);
        if (text !== null) {
          collectingUsers = true;
          unkeyedUsersReversed.push({ item, text });
        }
      } else if (isUsableAssistantItem(item)) {
        if (collectingUsers) break;
        unkeyedAssistantsReversed.push(item);
      }

      if (gapSeamIds.has(row.sourceItemId)) {
        break;
      }
    }

    assistantSegments.push(...unkeyedAssistantsReversed.toReversed());
    const unkeyedUsers = unkeyedUsersReversed.toReversed();
    if (unkeyedUsers.length > 0) {
      primaryUserRow = unkeyedUsers[0]!;
      for (let idx = 1; idx < unkeyedUsers.length; idx += 1) {
        const followUp = unkeyedUsers[idx]!.text;
        if (followUp.length > 0) followUpTexts.push(followUp);
      }
    }
  }

  const incomplete = primaryUserRow === null;
  const userPrompt = trimHeadCodePoints(primaryUserRow?.text ?? "", MAX_USER_PROMPT_CODE_POINTS);
  const userFollowUps = trimFollowUps(followUpTexts);
  const rawAnswer = mergeAssistantSegments(assistantSegments, input.fallbackMessageText);
  const assistantAnswer = trimHeadTailCodePoints(rawAnswer, MAX_ASSISTANT_ANSWER_CODE_POINTS);
  const { changedFiles, filesIncomplete } = extractCheckpointChangedFiles(
    anchorItem.runId,
    input.checkpoints,
    hasFileEditEvidence,
  );

  const turnStartedAt = earliestIsoTimestamp([
    toIsoTimestamp(primaryUserRow?.item.startedAt),
    toIsoTimestamp(primaryUserRow?.item.updatedAt),
    toIsoTimestamp(matchedRun?.requestedAt),
    toIsoTimestamp(matchedRun?.startedAt),
    toIsoTimestamp(matchedRun?.workStartedAt),
    primaryUserRow === null && matchedRun === undefined
      ? toIsoTimestamp(assistantSegments[0]?.startedAt ?? anchorItem.startedAt)
      : null,
  ]);

  return {
    contextKey,
    contextLabel: buildContextLabel(userPrompt, assistantAnswer),
    userPrompt,
    userFollowUps,
    assistantAnswer,
    changedFiles,
    interrupted,
    incomplete,
    filesIncomplete,
    turnStartedAt,
  };
}

export function readTurnReflectSnapshotFromStore(
  threadRef: ScopedThreadRef,
  options: {
    readonly anchorSourceThreadId: ThreadId;
    readonly anchorSourceItemId: TurnItemId;
    readonly fallbackMessageText?: string;
  },
): TurnReflectSnapshot {
  const visibleTurnItems = readThreadVisibleTurnItems(threadRef);
  const structure = appAtomRegistry.get(
    environmentThreadDetails.quietThreadAtom(threadRef),
  )?.projection;
  const checkpoints = appAtomRegistry.get(
    environmentThreadDetails.checkpointSummariesAtom(threadRef),
  );
  const history = appAtomRegistry.get(environmentThreadDetails.historyAtom(threadRef));

  return extractTurnReflectSnapshot({
    visibleTurnItems,
    anchorSourceThreadId: options.anchorSourceThreadId,
    anchorSourceItemId: options.anchorSourceItemId,
    ...(options.fallbackMessageText !== undefined
      ? { fallbackMessageText: options.fallbackMessageText }
      : {}),
    ...(structure?.runs ? { runs: structure.runs } : {}),
    ...(structure?.attempts ? { attempts: structure.attempts } : {}),
    ...(structure?.nodes ? { nodes: structure.nodes } : {}),
    checkpoints,
    ...(history.gaps ? { historyGaps: history.gaps } : {}),
  });
}

export function countTurnReflectSubmittedChars(
  snapshot: TurnReflectSnapshot,
  options: { readonly includeAnswer: boolean; readonly includeChangedFiles: boolean },
): number {
  let total = countCodePoints(snapshot.userPrompt);
  for (const followUp of snapshot.userFollowUps) {
    total += countCodePoints(followUp);
  }
  if (options.includeAnswer) {
    total += countCodePoints(snapshot.assistantAnswer);
  }
  if (options.includeChangedFiles) {
    for (const file of snapshot.changedFiles) {
      total += countCodePoints(file.path);
    }
  }
  return total;
}
