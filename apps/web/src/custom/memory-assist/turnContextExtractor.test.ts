import type { ThreadCheckpointSummary } from "@t3tools/client-runtime/state/thread-checkpoints";
import {
  CheckpointRef,
  MessageId,
  NodeId,
  type OrchestrationV2ProjectedTurnItem,
  RunAttemptId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { formatInlineContextReference } from "../../lib/composerContextReferences";
import { countTurnReflectSubmittedChars, extractTurnReflectSnapshot } from "./turnContextExtractor";

const THREAD_MAIN = ThreadId.make("thread-main");
const THREAD_PARENT = ThreadId.make("thread-parent");

function utc(iso: string) {
  return DateTime.makeUnsafe(iso);
}

function makeUserRow(input: {
  readonly id: string;
  readonly text: string;
  readonly runId?: string | null;
  readonly threadId?: ThreadId;
  readonly sourceThreadId?: ThreadId;
  readonly visibility?: "local" | "inherited" | "synthetic";
  readonly position?: number;
  readonly ordinal?: number;
  readonly messageId?: string;
  readonly inputIntent?: "turn_start" | "queued_turn" | "steer" | "promoted_queued_to_steer";
  readonly status?: "pending" | "completed";
  readonly createdBy?: "user" | "agent";
  readonly creationSource?: "web" | "server" | "provider";
  readonly scheduledTaskId?: string;
  readonly startedAt?: string;
  readonly updatedAt?: string;
}): OrchestrationV2ProjectedTurnItem {
  const sourceThreadId = input.sourceThreadId ?? input.threadId ?? THREAD_MAIN;
  const itemId = TurnItemId.make(input.id);
  return {
    position: input.position ?? 0,
    visibility: input.visibility ?? "local",
    sourceThreadId,
    sourceItemId: itemId,
    item: {
      type: "user_message",
      id: itemId,
      threadId: input.threadId ?? THREAD_MAIN,
      runId: input.runId === undefined || input.runId === null ? null : RunId.make(input.runId),
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: input.ordinal ?? input.position ?? 0,
      status: input.status ?? "completed",
      title: null,
      startedAt: utc(input.startedAt ?? "2026-12-08T01:00:00Z"),
      completedAt: utc(input.updatedAt ?? "2026-12-08T01:00:01Z"),
      updatedAt: utc(input.updatedAt ?? "2026-12-08T01:00:01Z"),
      createdBy: input.createdBy ?? "user",
      creationSource: input.creationSource ?? "web",
      messageId: MessageId.make(input.messageId ?? `msg-${input.id}`),
      ...(input.scheduledTaskId
        ? { scheduledTaskId: ScheduledTaskId.make(input.scheduledTaskId) }
        : {}),
      inputIntent: input.inputIntent ?? "turn_start",
      text: input.text,
      attachments: [],
    },
  };
}

function makeAssistantRow(input: {
  readonly id: string;
  readonly text: string;
  readonly runId?: string | null;
  readonly nodeId?: string | null;
  readonly threadId?: ThreadId;
  readonly sourceThreadId?: ThreadId;
  readonly visibility?: "local" | "inherited" | "synthetic";
  readonly position?: number;
  readonly ordinal?: number;
  readonly phase?: "commentary" | "partial_answer" | "final_answer";
  readonly status?: "completed" | "interrupted" | "cancelled";
  readonly updatedAt?: string;
}): OrchestrationV2ProjectedTurnItem {
  const sourceThreadId = input.sourceThreadId ?? input.threadId ?? THREAD_MAIN;
  const itemId = TurnItemId.make(input.id);
  return {
    position: input.position ?? 1,
    visibility: input.visibility ?? "local",
    sourceThreadId,
    sourceItemId: itemId,
    item: {
      type: "assistant_message",
      id: itemId,
      threadId: input.threadId ?? THREAD_MAIN,
      runId: input.runId === undefined || input.runId === null ? null : RunId.make(input.runId),
      nodeId: input.nodeId ? NodeId.make(input.nodeId) : null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: input.ordinal ?? input.position ?? 1,
      status: input.status ?? "completed",
      title: null,
      startedAt: utc("2026-12-08T01:00:02Z"),
      completedAt: utc(input.updatedAt ?? "2026-12-08T01:00:10Z"),
      updatedAt: utc(input.updatedAt ?? "2026-12-08T01:00:10Z"),
      ...(input.phase !== undefined ? { phase: input.phase } : {}),
      messageId: MessageId.make(`msg-${input.id}`),
      text: input.text,
      streaming: false,
    },
  };
}

function makeReasoningRow(
  id: string,
  runId: string | null,
  text: string,
): OrchestrationV2ProjectedTurnItem {
  const itemId = TurnItemId.make(id);
  return {
    position: 2,
    visibility: "local",
    sourceThreadId: THREAD_MAIN,
    sourceItemId: itemId,
    item: {
      type: "reasoning",
      id: itemId,
      threadId: THREAD_MAIN,
      runId: runId ? RunId.make(runId) : null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 2,
      status: "completed",
      title: null,
      startedAt: utc("2026-12-08T01:00:02Z"),
      completedAt: utc("2026-12-08T01:00:03Z"),
      updatedAt: utc("2026-12-08T01:00:03Z"),
      text,
      streaming: false,
    },
  };
}

function makeNotificationRow(id: string, runId: string | null): OrchestrationV2ProjectedTurnItem {
  const itemId = TurnItemId.make(id);
  return {
    position: 2,
    visibility: "local",
    sourceThreadId: THREAD_MAIN,
    sourceItemId: itemId,
    item: {
      type: "notification",
      id: itemId,
      threadId: THREAD_MAIN,
      runId: runId ? RunId.make(runId) : null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 2,
      status: "completed",
      title: null,
      startedAt: utc("2026-12-08T01:00:02Z"),
      completedAt: utc("2026-12-08T01:00:02Z"),
      updatedAt: utc("2026-12-08T01:00:02Z"),
      outcome: "completed",
      summary: "子代理已完成",
      source: { kind: "subagent" },
    },
  };
}

function makeFileChangeRow(input: {
  readonly id: string;
  readonly runId: string | null;
  readonly fileName: string;
  readonly status?: "completed" | "failed" | "cancelled" | "interrupted";
}): OrchestrationV2ProjectedTurnItem {
  const itemId = TurnItemId.make(input.id);
  return {
    position: 2,
    visibility: "local",
    sourceThreadId: THREAD_MAIN,
    sourceItemId: itemId,
    item: {
      type: "file_change",
      id: itemId,
      threadId: THREAD_MAIN,
      runId: input.runId ? RunId.make(input.runId) : null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 2,
      status: input.status ?? "completed",
      title: null,
      startedAt: utc("2026-12-08T01:00:02Z"),
      completedAt: utc("2026-12-08T01:00:03Z"),
      updatedAt: utc("2026-12-08T01:00:03Z"),
      fileName: input.fileName,
    },
  };
}

function makeCheckpoint(input: {
  readonly runId: string;
  readonly status?: "ready" | "missing" | "error" | "stale";
  readonly files: ReadonlyArray<{
    readonly path: string;
    readonly kind: string;
    readonly additions: number;
    readonly deletions: number;
  }>;
  readonly filesTotalCount?: number;
}): ThreadCheckpointSummary {
  return {
    runId: RunId.make(input.runId),
    checkpointTurnCount: 1,
    checkpointRef: CheckpointRef.make("cp-1"),
    status: input.status ?? "ready",
    files: input.files,
    ...(input.filesTotalCount !== undefined
      ? {
          filesTotal: {
            count: input.filesTotalCount,
            additions: 100,
            deletions: 10,
          },
        }
      : {}),
    assistantMessageId: null,
    completedAt: "2026-12-08T01:00:10Z",
  };
}

describe("extractTurnReflectSnapshot", () => {
  it("merges multi-segment partial + final answers, separates steer follow-ups, strips inline refs & hindsight_memory, excludes notifications/reasoning/superseded attempts, and attaches checkpoint files", () => {
    const inlineRef = formatInlineContextReference({
      kind: "file",
      contextId: "file_1",
      label: "service.ts",
    });
    const runId = "run-1";
    const oldNode = NodeId.make("node-old");
    const newNode = NodeId.make("node-new");

    const visibleTurnItems: OrchestrationV2ProjectedTurnItem[] = [
      makeUserRow({
        id: "u-main",
        runId,
        messageId: "msg-main",
        text: `<hindsight_memory>old injected memory</hindsight_memory>\n请检查 ${inlineRef} 的缓存隔离逻辑`,
        startedAt: "2026-12-08T01:00:00Z",
      }),
      makeNotificationRow("notif-1", runId),
      makeUserRow({
        id: "u-auto",
        runId,
        text: "定时任务通知文本",
        scheduledTaskId: "sched-1",
      }),
      makeUserRow({
        id: "u-server",
        runId,
        text: "服务端自动化通知",
        createdBy: "agent",
        creationSource: "server",
      }),
      makeAssistantRow({
        id: "a-superseded",
        runId,
        nodeId: "node-old",
        phase: "final_answer",
        text: "被 steer 替换掉的旧尝试回答",
      }),
      makeUserRow({
        id: "u-steer",
        runId,
        messageId: "msg-steer",
        inputIntent: "steer",
        text: "另外注意不要把长上下文写进日志",
        startedAt: "2026-12-08T01:00:05Z",
      }),
      makeReasoningRow("r-1", runId, "内部思考过程不应进入上下文"),
      makeAssistantRow({
        id: "a-commentary",
        runId,
        nodeId: "node-new",
        phase: "commentary",
        text: "先读取 service.ts 看看缓存实现…",
      }),
      makeAssistantRow({
        id: "a-partial",
        runId,
        nodeId: "node-new",
        phase: "partial_answer",
        text: "第一段长回答：已在 service.ts 中把 userQuery 与 hindsightQuery 严格隔离。",
      }),
      makeAssistantRow({
        id: "a-withdrawn",
        runId,
        nodeId: "node-new",
        status: "cancelled",
        text: "",
      }),
      makeAssistantRow({
        id: "a-final",
        runId,
        nodeId: "node-new",
        phase: "final_answer",
        text: "收尾：测试全部通过。",
      }),
    ];

    const snapshot = extractTurnReflectSnapshot({
      visibleTurnItems,
      anchorSourceThreadId: THREAD_MAIN,
      anchorSourceItemId: TurnItemId.make("a-final"),
      runs: [
        {
          id: RunId.make(runId),
          userMessageId: MessageId.make("msg-main"),
          requestedAt: utc("2026-12-08T00:59:58Z"),
          startedAt: utc("2026-12-08T01:00:00Z"),
        },
      ],
      attempts: [
        {
          id: RunAttemptId.make("att-old"),
          runId: RunId.make(runId),
          rootNodeId: oldNode,
          status: "superseded",
          attemptOrdinal: 1,
        },
        {
          id: RunAttemptId.make("att-new"),
          runId: RunId.make(runId),
          rootNodeId: newNode,
          status: "completed",
          attemptOrdinal: 2,
        },
      ],
      nodes: [
        { id: oldNode, parentNodeId: null, rootNodeId: oldNode },
        { id: newNode, parentNodeId: null, rootNodeId: newNode },
      ],
      checkpoints: [
        makeCheckpoint({
          runId,
          files: [
            {
              path: "workbench-sidecar/src/memory/service.ts",
              kind: "modified",
              additions: 22,
              deletions: 4,
            },
          ],
        }),
      ],
    });

    expect(snapshot.contextKey).toBe(`${THREAD_MAIN}:a-final`);
    expect(snapshot.contextLabel).toBe("针对：请检查 的缓存隔离逻辑");
    expect(snapshot.userPrompt).toBe("请检查  的缓存隔离逻辑");
    expect(snapshot.userPrompt).not.toContain("hindsight_memory");
    expect(snapshot.userFollowUps).toEqual(["另外注意不要把长上下文写进日志"]);
    expect(snapshot.assistantAnswer).toBe(
      "第一段长回答：已在 service.ts 中把 userQuery 与 hindsightQuery 严格隔离。\n\n收尾：测试全部通过。",
    );
    expect(snapshot.assistantAnswer).not.toContain("被 steer 替换掉");
    expect(snapshot.assistantAnswer).not.toContain("内部思考过程");
    expect(snapshot.assistantAnswer).not.toContain("先读取 service.ts");
    expect(snapshot.changedFiles).toEqual([
      {
        path: "workbench-sidecar/src/memory/service.ts",
        kind: "modified",
        additions: 22,
        deletions: 4,
      },
    ]);
    expect(snapshot.interrupted).toBe(false);
    expect(snapshot.incomplete).toBe(false);
    expect(snapshot.filesIncomplete).toBe(false);
    expect(snapshot.turnStartedAt).toBe("2026-12-08T00:59:58.000Z");
  });

  it("supports fork-inherited prefix rows without filtering by current threadId and falls back to commentary or fallbackMessageText", () => {
    const visibleTurnItems: OrchestrationV2ProjectedTurnItem[] = [
      makeUserRow({
        id: "inherited-u1",
        runId: "run-inherited",
        threadId: THREAD_PARENT,
        sourceThreadId: THREAD_PARENT,
        visibility: "inherited",
        text: "父线程中的原始问题",
      }),
      makeAssistantRow({
        id: "inherited-a1",
        runId: "run-inherited",
        threadId: THREAD_PARENT,
        sourceThreadId: THREAD_PARENT,
        visibility: "inherited",
        phase: "commentary",
        text: "仅有说明段时的兜底回答",
        status: "interrupted",
      }),
    ];

    const snap = extractTurnReflectSnapshot({
      visibleTurnItems,
      anchorSourceThreadId: THREAD_PARENT,
      anchorSourceItemId: TurnItemId.make("inherited-a1"),
    });

    expect(snap.contextKey).toBe(`${THREAD_PARENT}:inherited-a1`);
    expect(snap.userPrompt).toBe("父线程中的原始问题");
    expect(snap.assistantAnswer).toBe("仅有说明段时的兜底回答");
    expect(snap.interrupted).toBe(true);
    expect(snap.incomplete).toBe(false);

    const fallbackSnap = extractTurnReflectSnapshot({
      visibleTurnItems: [
        makeAssistantRow({
          id: "empty-a",
          runId: "run-empty",
          text: "   ",
        }),
      ],
      anchorSourceThreadId: THREAD_MAIN,
      anchorSourceItemId: TurnItemId.make("empty-a"),
      fallbackMessageText: "外部回退正文",
    });
    expect(fallbackSnap.assistantAnswer).toBe("外部回退正文");
    expect(fallbackSnap.incomplete).toBe(true);
  });

  it("handles unkeyed legacy history within user_message boundaries and stops before history gaps", () => {
    const visibleTurnItems: OrchestrationV2ProjectedTurnItem[] = [
      makeUserRow({ id: "old-u", runId: null, text: "更早一轮的问题", ordinal: 1 }),
      makeAssistantRow({ id: "old-a", runId: null, text: "更早一轮的回答", ordinal: 2 }),
      makeUserRow({ id: "cur-u", runId: null, text: "当前导入轮的问题", ordinal: 3 }),
      makeAssistantRow({ id: "cur-a1", runId: null, text: "无 phase 的第一段回答", ordinal: 4 }),
      makeAssistantRow({ id: "cur-a2", runId: null, text: "无 phase 的第二段回答", ordinal: 5 }),
    ];

    const normalUnkeyed = extractTurnReflectSnapshot({
      visibleTurnItems,
      anchorSourceThreadId: THREAD_MAIN,
      anchorSourceItemId: TurnItemId.make("cur-a2"),
    });
    expect(normalUnkeyed.userPrompt).toBe("当前导入轮的问题");
    expect(normalUnkeyed.assistantAnswer).toBe("无 phase 的第一段回答\n\n无 phase 的第二段回答");
    expect(normalUnkeyed.incomplete).toBe(false);

    // Gap right before cur-a1 prevents crossing into cur-u
    const gappedUnkeyed = extractTurnReflectSnapshot({
      visibleTurnItems,
      anchorSourceThreadId: THREAD_MAIN,
      anchorSourceItemId: TurnItemId.make("cur-a2"),
      historyGaps: [{ seamItemId: "cur-a1", ordinal: 4 }],
    });
    expect(gappedUnkeyed.userPrompt).toBe("");
    expect(gappedUnkeyed.incomplete).toBe(true);
    expect(gappedUnkeyed.assistantAnswer).toBe("无 phase 的第一段回答\n\n无 phase 的第二段回答");
  });

  it("avoids false-positive filesIncomplete on non-git-root Q&A turns, flags missing checkpoints with file edits or truncated totals, caps changedFiles at 20, and pre-trims text well below 64 KiB", () => {
    // Non-Git-root pure Q&A turn (status: "missing", files: [], no file_change items) -> filesIncomplete: false
    const pureQaMissingSnap = extractTurnReflectSnapshot({
      visibleTurnItems: [
        makeUserRow({ id: "u-qa", runId: "run-qa", text: "解释一下 Hindsight 记忆库映射逻辑" }),
        makeAssistantRow({ id: "a-qa", runId: "run-qa", text: "根据当前工作区路径匹配记忆库。" }),
      ],
      anchorSourceThreadId: THREAD_MAIN,
      anchorSourceItemId: TurnItemId.make("a-qa"),
      checkpoints: [makeCheckpoint({ runId: "run-qa", status: "missing", files: [] })],
    });
    expect(pureQaMissingSnap.changedFiles).toEqual([]);
    expect(pureQaMissingSnap.filesIncomplete).toBe(false);

    // Failed/cancelled file_change items do not count as file edits
    const failedEditSnap = extractTurnReflectSnapshot({
      visibleTurnItems: [
        makeUserRow({ id: "u-deny", runId: "run-deny", text: "修改只读文件" }),
        makeFileChangeRow({
          id: "fc-deny",
          runId: "run-deny",
          fileName: "notes.md",
          status: "failed",
        }),
        makeAssistantRow({ id: "a-deny", runId: "run-deny", text: "写入被拒绝，未修改文件。" }),
      ],
      anchorSourceThreadId: THREAD_MAIN,
      anchorSourceItemId: TurnItemId.make("a-deny"),
      checkpoints: [makeCheckpoint({ runId: "run-deny", status: "missing", files: [] })],
    });
    expect(failedEditSnap.filesIncomplete).toBe(false);

    // Missing checkpoint WITH completed file_change evidence -> filesIncomplete: true
    const missingWithEditsSnap = extractTurnReflectSnapshot({
      visibleTurnItems: [
        makeUserRow({ id: "u-m", runId: "run-m", text: "改几个文件" }),
        makeFileChangeRow({ id: "fc-1", runId: "run-m", fileName: "notes.md" }),
        makeAssistantRow({ id: "a-m", runId: "run-m", text: "改完了" }),
      ],
      anchorSourceThreadId: THREAD_MAIN,
      anchorSourceItemId: TurnItemId.make("a-m"),
      checkpoints: [makeCheckpoint({ runId: "run-m", status: "missing", files: [] })],
    });
    expect(missingWithEditsSnap.filesIncomplete).toBe(true);

    // Missing checkpoint WITH filesTotal.count > 0 -> filesIncomplete: true
    const missingWithTotalSnap = extractTurnReflectSnapshot({
      visibleTurnItems: [
        makeUserRow({ id: "u-mt", runId: "run-mt", text: "改了文件" }),
        makeAssistantRow({ id: "a-mt", runId: "run-mt", text: "完成" }),
      ],
      anchorSourceThreadId: THREAD_MAIN,
      anchorSourceItemId: TurnItemId.make("a-mt"),
      checkpoints: [
        makeCheckpoint({ runId: "run-mt", status: "missing", files: [], filesTotalCount: 3 }),
      ],
    });
    expect(missingWithTotalSnap.filesIncomplete).toBe(true);

    // Non-Git-root workspace where a tracked sub-repository captured edits cleanly -> files populated, filesIncomplete: false
    const subRepoCleanSnap = extractTurnReflectSnapshot({
      visibleTurnItems: [
        makeUserRow({ id: "u-sub", runId: "run-sub", text: "修改子仓库代码" }),
        makeFileChangeRow({ id: "fc-sub", runId: "run-sub", fileName: "t3code/src/a.ts" }),
        makeAssistantRow({ id: "a-sub", runId: "run-sub", text: "已修改" }),
      ],
      anchorSourceThreadId: THREAD_MAIN,
      anchorSourceItemId: TurnItemId.make("a-sub"),
      checkpoints: [
        {
          ...makeCheckpoint({ runId: "run-sub", status: "missing", files: [] }),
          repositories: [
            {
              scopeId: "scope-sub" as never,
              name: "t3code",
              repositoryPath: "/workspace/t3code",
              cwd: "/workspace/t3code",
              relativePath: "t3code",
              files: [{ path: "src/a.ts", kind: "modified", additions: 5, deletions: 1 }],
              baselineMissing: false,
            },
          ],
        },
      ],
    });
    expect(subRepoCleanSnap.changedFiles).toEqual([
      { path: "t3code/src/a.ts", kind: "modified", additions: 5, deletions: 1 },
    ]);
    expect(subRepoCleanSnap.filesIncomplete).toBe(false);

    const longAnswer = [
      "```ts",
      ...Array.from({ length: 150 }, (_, i) => `const v_${String(i)} = "${"中".repeat(25)}";`),
      "```",
      "最终结论：完成全部校验。",
    ].join("\n");

    const hugeSnap = extractTurnReflectSnapshot({
      visibleTurnItems: [
        makeUserRow({ id: "u-huge", runId: "run-huge", text: "🧠🚀".repeat(600) }),
        makeUserRow({
          id: "u-f1",
          runId: "run-huge",
          inputIntent: "steer",
          text: "插".repeat(700),
        }),
        makeAssistantRow({ id: "a-huge", runId: "run-huge", text: longAnswer }),
      ],
      anchorSourceThreadId: THREAD_MAIN,
      anchorSourceItemId: TurnItemId.make("a-huge"),
      checkpoints: [
        makeCheckpoint({
          runId: "run-huge",
          files: Array.from({ length: 24 }, (_, i) => ({
            path: `src/file_${String(i)}.ts`,
            kind: "modified",
            additions: i,
            deletions: 0,
          })),
          filesTotalCount: 30,
        }),
      ],
    });

    expect(Array.from(hugeSnap.userPrompt).length).toBeLessThanOrEqual(800);
    expect(new TextDecoder().decode(new TextEncoder().encode(hugeSnap.userPrompt))).toBe(
      hugeSnap.userPrompt,
    );
    expect(
      hugeSnap.userFollowUps.reduce((sum, item) => sum + Array.from(item).length, 0),
    ).toBeLessThanOrEqual(500);
    expect(Array.from(hugeSnap.assistantAnswer).length).toBeLessThanOrEqual(2500);
    expect(hugeSnap.assistantAnswer).toContain("[…已省略 ");
    expect(hugeSnap.assistantAnswer).toContain("最终结论：完成全部校验。");
    expect(hugeSnap.changedFiles).toHaveLength(20);
    expect(hugeSnap.filesIncomplete).toBe(true);
    expect(new TextEncoder().encode(JSON.stringify(hugeSnap)).byteLength).toBeLessThan(24 * 1024);

    // Live submitted char counter reflects answer & files toggles
    const fullCount = countTurnReflectSubmittedChars(hugeSnap, {
      includeAnswer: true,
      includeChangedFiles: true,
    });
    const noAnswerCount = countTurnReflectSubmittedChars(hugeSnap, {
      includeAnswer: false,
      includeChangedFiles: true,
    });
    const promptOnlyCount = countTurnReflectSubmittedChars(hugeSnap, {
      includeAnswer: false,
      includeChangedFiles: false,
    });
    expect(fullCount).toBeGreaterThan(noAnswerCount);
    expect(noAnswerCount).toBeGreaterThan(promptOnlyCount);
  });
});
