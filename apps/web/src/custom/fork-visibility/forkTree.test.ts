import { describe, expect, it } from "vite-plus/test";

import {
  buildForkCascadeMessage,
  collectForkDescendants,
  forkThreadKey,
  hiddenForkThreadKeys,
  isForkThread,
  isListedSidebarThread,
  resolveVisibleAncestorRef,
  type ForkLineageLike,
  type ForkThreadLike,
} from "./forkTree";

interface ThreadOptions {
  readonly title?: string;
  readonly archivedAt?: string | null;
  readonly relationship?: ForkLineageLike["relationshipToParent"];
  readonly sideChat?: boolean;
  readonly workflowStep?: boolean;
  readonly environmentId?: string;
}

function thread(
  id: string,
  parentId: string | null,
  options: ThreadOptions = {},
): ForkThreadLike & { readonly title: string } {
  return {
    environmentId: options.environmentId ?? "env-local",
    id,
    title: options.title ?? id,
    archivedAt: options.archivedAt ?? null,
    lineage: {
      parentThreadId: parentId,
      relationshipToParent: options.relationship ?? (parentId === null ? null : ("fork" as const)),
      ...(options.sideChat === undefined ? {} : { sideChat: options.sideChat }),
      ...(options.workflowStep === undefined ? {} : { workflowStep: options.workflowStep }),
    },
  };
}

function keyOf(entry: ForkThreadLike): string {
  return forkThreadKey(entry.environmentId, entry.id);
}

describe("hiddenForkThreadKeys", () => {
  it("hides a fork whose parent still has a row", () => {
    const root = thread("root", null, { relationship: null });
    const fork = thread("fork", "root");
    expect(hiddenForkThreadKeys([root, fork])).toEqual(new Set([keyOf(fork)]));
  });

  it("keeps a root thread and a non-fork child visible", () => {
    const root = thread("root", null, { relationship: null });
    expect(hiddenForkThreadKeys([root])).toEqual(new Set());
  });

  it("falls back to showing an orphan fork whose parent is missing", () => {
    const fork = thread("fork", "gone");
    expect(hiddenForkThreadKeys([fork])).toEqual(new Set());
  });

  it("falls back to showing a fork whose parent is archived", () => {
    const root = thread("root", null, { relationship: null, archivedAt: "2026-01-01T00:00:00Z" });
    const fork = thread("fork", "root");
    expect(hiddenForkThreadKeys([root, fork])).toEqual(new Set());
  });

  it("hides every level of a fork chain", () => {
    const root = thread("root", null, { relationship: null });
    const first = thread("first", "root");
    const second = thread("second", "first");
    const third = thread("third", "second");
    expect(hiddenForkThreadKeys([root, first, second, third])).toEqual(
      new Set([keyOf(first), keyOf(second), keyOf(third)]),
    );
  });

  it("walks through a subagent parent to the listed thread above it", () => {
    const root = thread("root", null, { relationship: null });
    const subagent = thread("sub", "root", { relationship: "subagent" });
    const fork = thread("fork", "sub");
    expect(hiddenForkThreadKeys([root, subagent, fork])).toEqual(new Set([keyOf(fork)]));
  });

  it("hides the child of an orphaned fork, which becomes its visible parent", () => {
    const first = thread("first", "gone");
    const second = thread("second", "first");
    expect(hiddenForkThreadKeys([first, second])).toEqual(new Set([keyOf(second)]));
  });

  it("hides the child of a visible orphan fork", () => {
    const orphan = thread("orphan", "gone");
    const child = thread("child", "orphan");
    expect(hiddenForkThreadKeys([orphan, child])).toEqual(new Set([keyOf(child)]));
  });

  it("survives a parent cycle", () => {
    const a = thread("a", "b");
    const b = thread("b", "a");
    expect(hiddenForkThreadKeys([a, b])).toEqual(new Set());
  });

  it("keeps forks from another environment orphaned", () => {
    const root = thread("root", null, { relationship: null, environmentId: "env-remote" });
    const fork = thread("fork", "root", { environmentId: "env-local" });
    expect(hiddenForkThreadKeys([root, fork])).toEqual(new Set());
  });
});

describe("collectForkDescendants", () => {
  it("collects every live fork level below a thread", () => {
    const root = thread("root", null, { relationship: null });
    const first = thread("first", "root");
    const second = thread("second", "root");
    const nested = thread("nested", "first");
    expect(
      collectForkDescendants([root, first, second, nested], {
        environmentId: "env-local",
        threadId: "root",
      }).map((entry) => entry.id),
    ).toEqual(["first", "second", "nested"]);
  });

  it("keeps archived forks for deletion but does not re-archive them", () => {
    const root = thread("root", null, { relationship: null });
    const archived = thread("archived", "root", { archivedAt: "2026-01-01T00:00:00Z" });
    const nested = thread("nested", "archived");
    expect(
      collectForkDescendants([root, archived, nested], {
        environmentId: "env-local",
        threadId: "root",
      }).map((entry) => entry.id),
    ).toEqual(["archived", "nested"]);
    expect(
      collectForkDescendants(
        [root, archived, nested],
        { environmentId: "env-local", threadId: "root" },
        { action: "archive" },
      ).map((entry) => entry.id),
    ).toEqual(["nested"]);
  });

  it("reaches a live grandchild through an archived middle fork", () => {
    const root = thread("root", null, { relationship: null });
    const archived = thread("archived", "root", { archivedAt: "2026-01-01T00:00:00Z" });
    const grandchild = thread("grandchild", "archived");
    expect(
      collectForkDescendants(
        [root, archived, grandchild],
        { environmentId: "env-local", threadId: "root" },
        { action: "archive" },
      ).map((entry) => entry.id),
    ).toEqual(["grandchild"]);
    expect(
      collectForkDescendants(
        [root, archived, grandchild],
        { environmentId: "env-local", threadId: "root" },
        { action: "delete" },
      ).map((entry) => entry.id),
    ).toEqual(["archived", "grandchild"]);
  });

  it("ignores subagents, side chats, and other environments", () => {
    const root = thread("root", null, { relationship: null });
    const subagent = thread("sub", "root", { relationship: "subagent" });
    const other = thread("other", "root", { environmentId: "env-remote" });
    expect(
      collectForkDescendants([root, subagent, other], {
        environmentId: "env-local",
        threadId: "root",
      }),
    ).toEqual([]);
  });
});

describe("resolveVisibleAncestorRef", () => {
  it("returns the thread itself when it is visible", () => {
    const root = thread("root", null, { relationship: null });
    expect(
      resolveVisibleAncestorRef(
        { environmentId: "env-local", threadId: "root" },
        [root],
        () => true,
      ),
    ).toEqual({ environmentId: "env-local", threadId: "root" });
  });

  it("walks up past hidden forks to the nearest visible ancestor", () => {
    const root = thread("root", null, { relationship: null });
    const first = thread("first", "root");
    const second = thread("second", "first");
    const hidden = new Set([keyOf(first), keyOf(second)]);
    expect(
      resolveVisibleAncestorRef(
        { environmentId: "env-local", threadId: "second" },
        [root, first, second],
        (entry) => !hidden.has(keyOf(entry)),
      ),
    ).toEqual({ environmentId: "env-local", threadId: "root" });
  });

  it("returns null when nothing above the fork is visible", () => {
    const fork = thread("fork", "gone");
    expect(
      resolveVisibleAncestorRef(
        { environmentId: "env-local", threadId: "fork" },
        [fork],
        () => false,
      ),
    ).toEqual(null);
  });

  it("returns null when the thread is missing", () => {
    expect(
      resolveVisibleAncestorRef({ environmentId: "env-local", threadId: "gone" }, [], () => true),
    ).toEqual(null);
  });
});

describe("lineage helpers", () => {
  it("recognises forks and listed rows", () => {
    expect(isForkThread(thread("fork", "root"))).toBe(true);
    expect(isForkThread(thread("root", null, { relationship: null }))).toBe(false);
    expect(isListedSidebarThread(thread("sub", "root", { relationship: "subagent" }))).toBe(false);
    expect(isListedSidebarThread(thread("chat", "root", { sideChat: true }))).toBe(false);
    expect(isListedSidebarThread(thread("step", "root", { workflowStep: true }))).toBe(false);
    expect(isListedSidebarThread(thread("fork", "root"))).toBe(true);
  });
});

describe("buildForkCascadeMessage", () => {
  const forks = Array.from({ length: 7 }, (_, index) => ({ title: `fork-${index + 1}` }));

  it("names the thread, the fork count, and the first five forks", () => {
    const message = buildForkCascadeMessage({ action: "archive", title: "Release notes", forks });
    expect(message).toContain("归档「Release notes」？");
    expect(message).toContain("还有 7 个 fork 对话");
    expect(message).toContain("1. fork-1");
    expect(message).toContain("5. fork-5");
    expect(message).not.toContain("fork-6");
    expect(message).toContain("另有 2 个未列出");
    expect(message).toContain("撤销时会一并恢复");
  });

  it("warns that deletion is permanent", () => {
    const message = buildForkCascadeMessage({
      action: "delete",
      title: "Release notes",
      forks: forks.slice(0, 2),
    });
    expect(message).toContain("删除「Release notes」？");
    expect(message).toContain("无法恢复");
    expect(message).not.toContain("另有");
  });

  it("names a batch instead of a single thread", () => {
    const message = buildForkCascadeMessage({
      action: "delete",
      title: null,
      bulkCount: 3,
      forks: forks.slice(0, 1),
    });
    expect(message).toContain("删除选中的 3 个对话？");
  });

  it("falls back to a generic name for untitled threads", () => {
    const message = buildForkCascadeMessage({
      action: "delete",
      title: null,
      forks: [{ title: "" }],
    });
    expect(message).toContain("删除这个主会话？");
    expect(message).toContain("1. 未命名对话");
  });
});
