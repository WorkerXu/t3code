import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { partitionThreadList } from "@t3tools/client-runtime/state/thread-list";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  planSidebarThreadDrop,
  resolveSidebarDropTarget,
  resolveSidebarDropVerb,
  type SidebarListItem,
  type SidebarListMarker,
  type SidebarSection,
} from "../../components/Sidebar.logic";
import { createSidebarSortingStrategy } from "../../components/Sidebar.drag";
import { makeThreadFixture } from "../../test-fixtures";
import {
  DISPATCHED_SHELF_EXPANDED_KEY,
  DISPATCHED_SHELF_LABEL,
  isDispatchedTopLevelThread,
  resolveVisibleDispatchedThreads,
  splitActiveAndDispatchedThreads,
} from "./dispatchedSidebar";

const localEnv = EnvironmentId.make("local");
const remoteEnv = EnvironmentId.make("colab");
const projectId = ProjectId.make("project");

function makeShell(
  id: string,
  options: {
    readonly environmentId?: EnvironmentId;
    readonly createdBy?: "user" | "agent" | "system";
    readonly creationSource?: "web" | "desktop" | "cli" | "mcp" | "provider" | "server";
    readonly delegatedFrom?: {
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly title: string;
    } | null;
    readonly running?: boolean;
    readonly settled?: boolean;
    readonly pinned?: boolean;
    readonly snoozedUntil?: string | null;
    readonly updatedAt?: string;
  } = {},
) {
  const base = makeThreadFixture({
    environmentId: options.environmentId ?? localEnv,
    id: ThreadId.make(id),
    projectId,
    title: id,
    updatedAt: options.updatedAt ?? "2026-12-09T10:00:00.000Z",
    createdAt: options.updatedAt ?? "2026-12-09T10:00:00.000Z",
    settledOverride: options.settled ? "settled" : null,
    settledAt: options.settled ? "2026-12-09T10:00:00.000Z" : null,
    pinnedAt: options.pinned ? "2026-12-09T10:00:00.000Z" : null,
    snoozedUntil: options.snoozedUntil ?? null,
    snoozedAt: options.snoozedUntil ? "2026-12-09T09:00:00.000Z" : null,
    delegatedFrom: options.delegatedFrom ?? null,
    runtime: options.running
      ? {
          status: "running",
          activeRunId: "run-1" as never,
          providerInstanceId: "codex" as never,
          providerName: null,
          lastError: null,
          lastErrorClass: null,
          lastErrorCode: null,
          usageLimitResetAt: null,
          updatedAt: "2026-12-09T10:00:00.000Z",
        }
      : null,
  });
  return {
    ...base,
    source: {
      ...base.source,
      createdBy: options.createdBy ?? "user",
      creationSource: options.creationSource ?? "web",
    },
  };
}

describe("dispatchedSidebar classification and partitioning", () => {
  it("exposes expected label and storage key", () => {
    expect(DISPATCHED_SHELF_LABEL).toBe("已分派");
    expect(DISPATCHED_SHELF_EXPANDED_KEY).toBe("t3code:sidebar:dispatched-expanded");
  });

  it("classifies local mcp launches, remote delegated threads, and mcp:launch ids as dispatched", () => {
    expect(
      isDispatchedTopLevelThread(
        makeShell("local-mcp", { createdBy: "agent", creationSource: "mcp" }),
      ),
    ).toBe(true);
    expect(
      isDispatchedTopLevelThread(
        makeShell("remote-delegated", {
          environmentId: remoteEnv,
          delegatedFrom: {
            environmentId: localEnv,
            threadId: ThreadId.make("parent"),
            title: "Parent",
          },
        }),
      ),
    ).toBe(true);
    expect(isDispatchedTopLevelThread(makeShell("mcp:launch:abc"))).toBe(true);
    expect(
      isDispatchedTopLevelThread({
        id: "direct-fields",
        createdBy: "agent",
        creationSource: "mcp",
      }),
    ).toBe(true);
  });

  it("does not misclassify user threads or DingTalk server threads", () => {
    expect(
      isDispatchedTopLevelThread(
        makeShell("user-web", { createdBy: "user", creationSource: "web" }),
      ),
    ).toBe(false);
    expect(
      isDispatchedTopLevelThread(
        makeShell("dingtalk-server", { createdBy: "agent", creationSource: "server" }),
      ),
    ).toBe(false);
    expect(
      isDispatchedTopLevelThread(
        makeShell("user-mcp", { createdBy: "user", creationSource: "mcp" }),
      ),
    ).toBe(false);
  });

  it("preserves working, settled, pinned, and snoozed precedence before splitting dispatched threads", () => {
    const now = "2026-12-09T10:30:00.000Z";
    const threads = [
      makeShell("regular-1", { updatedAt: "2026-12-09T10:05:00.000Z" }),
      makeShell("dispatched-working", {
        createdBy: "agent",
        creationSource: "mcp",
        running: true,
        updatedAt: "2026-12-09T10:04:00.000Z",
      }),
      makeShell("dispatched-settled", {
        createdBy: "agent",
        creationSource: "mcp",
        settled: true,
        updatedAt: "2026-12-09T10:03:00.000Z",
      }),
      makeShell("dispatched-pinned", {
        createdBy: "agent",
        creationSource: "mcp",
        pinned: true,
        updatedAt: "2026-12-09T10:02:00.000Z",
      }),
      makeShell("dispatched-snoozed", {
        createdBy: "agent",
        creationSource: "mcp",
        snoozedUntil: "2026-12-09T12:00:00.000Z",
        updatedAt: "2026-12-09T10:01:00.000Z",
      }),
      makeShell("dispatched-local-done", {
        createdBy: "agent",
        creationSource: "mcp",
        updatedAt: "2026-12-09T10:06:00.000Z",
      }),
      makeShell("dispatched-remote-done", {
        environmentId: remoteEnv,
        createdBy: "agent",
        creationSource: "mcp",
        updatedAt: "2026-12-09T10:00:00.000Z",
      }),
    ];

    const partition = partitionThreadList({
      threads,
      now,
      scopedProjectKeys: null,
      delegatedUnderParent: new Set(),
      workingShelfEnabled: true,
      sortActiveBySend: false,
    });
    const { activeThreads, dispatchedThreads } = splitActiveAndDispatchedThreads(
      partition.activeThreads,
    );

    expect(partition.workingThreads.map((t) => t.id)).toEqual(["dispatched-working"]);
    expect(partition.settledThreads.map((t) => t.id)).toEqual(["dispatched-settled"]);
    expect(partition.pinnedThreads.map((t) => t.id)).toEqual(["dispatched-pinned"]);
    expect(partition.snoozedThreads.map((t) => t.id)).toEqual(["dispatched-snoozed"]);
    expect(activeThreads.map((t) => t.id)).toEqual(["regular-1"]);
    expect(dispatchedThreads.map((t) => t.id)).toEqual([
      "dispatched-local-done",
      "dispatched-remote-done",
    ]);
  });

  it("reveals only the active route thread when the dispatched shelf is collapsed", () => {
    const first = makeShell("d1", { createdBy: "agent", creationSource: "mcp" });
    const second = makeShell("d2", {
      environmentId: remoteEnv,
      createdBy: "agent",
      creationSource: "mcp",
    });
    const secondKey = scopedThreadKey(scopeThreadRef(second.environmentId, second.id));

    expect(
      resolveVisibleDispatchedThreads({
        dispatchedThreads: [first, second],
        expanded: false,
        routeThreadKey: null,
      }),
    ).toEqual([]);
    expect(
      resolveVisibleDispatchedThreads({
        dispatchedThreads: [first, second],
        expanded: false,
        routeThreadKey: secondKey,
      }).map((t) => t.id),
    ).toEqual(["d2"]);
    expect(
      resolveVisibleDispatchedThreads({
        dispatchedThreads: [first, second],
        expanded: true,
        routeThreadKey: null,
      }).map((t) => t.id),
    ).toEqual(["d1", "d2"]);
  });

  it("handles drag-and-drop cleanly for dispatched rows without allowing drops into dispatched", () => {
    const marker = (name: SidebarListMarker): SidebarListItem => ({ kind: "marker", marker: name });
    const row = (key: string, section: SidebarSection): SidebarListItem => ({
      kind: "thread",
      key,
      section,
    });
    const items: readonly SidebarListItem[] = [
      marker("pinned-header"),
      row("p1", "pinned"),
      marker("pinned-divider"),
      row("a1", "active"),
      marker("working-header"),
      row("w1", "working"),
      marker("dispatched-header"),
      row("d1", "dispatched"),
      marker("settled-header"),
      row("s1", "settled"),
    ];

    // Dropping into dispatched is disallowed.
    expect(resolveSidebarDropTarget(items, "a1", "d1")).toBeNull();
    expect(resolveSidebarDropVerb("active", "dispatched")).toBeNull();

    // Dragging FROM dispatched TO pinned or settled works; dragging to active is a no-op.
    const toPinned = resolveSidebarDropTarget(items, "d1", "p1");
    expect(toPinned?.section).toBe("pinned");
    expect(resolveSidebarDropVerb("dispatched", "pinned")).toBe("pin");
    expect(
      planSidebarThreadDrop({
        activeKey: "d1",
        activeSection: "dispatched",
        target: toPinned!,
        pinnedOrder: ["p1"],
        pinnedKeysById: new Map([["p1", "m"]]),
        activeOrder: ["a1"],
        activeKeysById: new Map([["a1", "m"]]),
      }).kind,
    ).toBe("pin");

    const toSettled = resolveSidebarDropTarget(items, "d1", "s1");
    expect(toSettled?.section).toBe("settled");
    expect(resolveSidebarDropVerb("dispatched", "settled")).toBe("settle");
    expect(
      planSidebarThreadDrop({
        activeKey: "d1",
        activeSection: "dispatched",
        target: toSettled!,
        pinnedOrder: ["p1"],
        pinnedKeysById: new Map([["p1", "m"]]),
        activeOrder: ["a1"],
        activeKeysById: new Map([["a1", "m"]]),
      }),
    ).toEqual({ kind: "settle" });

    const toActive = resolveSidebarDropTarget(items, "d1", "a1");
    expect(resolveSidebarDropVerb("dispatched", "active")).toBeNull();
    expect(
      planSidebarThreadDrop({
        activeKey: "d1",
        activeSection: "dispatched",
        target: toActive!,
        pinnedOrder: ["p1"],
        pinnedKeysById: new Map([["p1", "m"]]),
        activeOrder: ["a1"],
        activeKeysById: new Map([["a1", "m"]]),
      }),
    ).toEqual({ kind: "none" });

    // Sorting strategy projects dispatched rows without runtime errors.
    const strategy = createSidebarSortingStrategy({
      items,
      settledOrder: ["d1", "s1"],
      settledExpanded: true,
      dispatchedThreadCount: 1,
    });
    const rects = items.map((_, index) => ({
      top: index * 40,
      bottom: index * 40 + 36,
      left: 0,
      right: 260,
      width: 260,
      height: 36,
    }));
    const activeIndex = items.findIndex((item) => item.kind === "thread" && item.key === "d1");
    const overIndex = items.findIndex((item) => item.kind === "thread" && item.key === "s1");
    expect(() =>
      strategy({
        activeIndex,
        overIndex,
        activeNodeRect: rects[activeIndex]!,
        rects,
        index: overIndex,
      }),
    ).not.toThrow();
  });
});
