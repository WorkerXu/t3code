import { describe, expect, it, vi } from "vite-plus/test";

import {
  cascadeAllowsWorktreeRemoval,
  dedupeThreadRefs,
  runCascadeDelete,
  runCascadeUndo,
  threadRefKey,
} from "./cascade";

const parent = { environmentId: "env-local", threadId: "parent" };
const first = { environmentId: "env-local", threadId: "first" };
const second = { environmentId: "env-local", threadId: "second" };

describe("dedupeThreadRefs", () => {
  it("keeps the first ref for each environment and thread", () => {
    expect(dedupeThreadRefs([first, { ...first }, second])).toEqual([first, second]);
    expect(dedupeThreadRefs([{ ...first, environmentId: "env-remote" }, first])).toHaveLength(2);
    expect(threadRefKey(first)).toContain("env-local");
  });
});

describe("runCascadeDelete", () => {
  it("deletes the parent before its forks", async () => {
    const order: string[] = [];
    const outcome = await runCascadeDelete({
      parent,
      confirmedForks: [first, second],
      deleteOne: async (ref) => {
        order.push(ref.threadId);
        return "success";
      },
    });
    expect(order).toEqual(["parent", "first", "second"]);
    expect(outcome).toEqual({
      parentDeleted: true,
      deletedForks: [first, second],
      failedForks: [],
    });
    expect(cascadeAllowsWorktreeRemoval(outcome)).toBe(true);
  });

  it("stops when the parent cannot be deleted", async () => {
    const deleteOne = vi.fn(async () => "failure" as const);
    const outcome = await runCascadeDelete({
      parent,
      confirmedForks: [first],
      deleteOne,
    });
    expect(deleteOne).toHaveBeenCalledOnce();
    expect(outcome.parentDeleted).toBe(false);
    expect(outcome.failedForks).toEqual([first]);
    expect(cascadeAllowsWorktreeRemoval(outcome)).toBe(false);
  });

  it("reports a failed fork and blocks worktree removal", async () => {
    const outcome = await runCascadeDelete({
      parent,
      confirmedForks: [first, second],
      deleteOne: async (ref) => (ref.threadId === "first" ? "failure" : "success"),
    });
    expect(outcome.parentDeleted).toBe(true);
    expect(outcome.deletedForks).toEqual([second]);
    expect(outcome.failedForks).toEqual([first]);
    expect(cascadeAllowsWorktreeRemoval(outcome)).toBe(false);
  });
});

describe("runCascadeUndo", () => {
  it("restores what it can and reports the rest", async () => {
    const outcome = await runCascadeUndo({
      refs: [parent, first, second],
      unarchiveOne: async (ref) => (ref.threadId === "second" ? "failure" : "success"),
    });
    expect(outcome.restored).toEqual([parent, first]);
    expect(outcome.failed).toEqual([second]);
  });
});
