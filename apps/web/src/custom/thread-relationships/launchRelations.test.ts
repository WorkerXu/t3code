import {
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { ThreadLaunchRelation } from "./api";
import { buildThreadLaunchRows } from "./launchRelations";

const environmentId = EnvironmentId.make("environment");
const remoteEnvironmentId = EnvironmentId.make("colab");
const currentThreadId = ThreadId.make("current");
const providerInstanceId = ProviderInstanceId.make("codex");

function shell(
  id: string,
  title: string,
  options: {
    readonly status?: string;
    readonly activityRunStatus?: string | null;
    readonly archived?: boolean;
  } = {},
): OrchestrationV2ThreadShell {
  return {
    id: ThreadId.make(id),
    projectId: "project",
    title,
    providerInstanceId,
    status: options.status ?? "idle",
    activityRunStatus: options.activityRunStatus ?? null,
    archivedAt: options.archived === true ? "2026-11-01T00:00:00.000Z" : null,
    lineage: {
      rootThreadId: ThreadId.make(id),
      parentThreadId: null,
      relationshipToParent: null,
    },
    forkedFrom: null,
  } as unknown as OrchestrationV2ThreadShell;
}

function relation(
  threadId: string,
  direction: "parent" | "child",
  launchedAt: string,
  targetArchived = false,
  targetEnvironmentId: EnvironmentId = environmentId,
): ThreadLaunchRelation {
  return {
    direction,
    environmentId: targetEnvironmentId,
    threadId: ThreadId.make(threadId),
    launchedAt,
    targetArchived,
  };
}

function build(input: {
  readonly relations: ReadonlyArray<ThreadLaunchRelation>;
  readonly live?: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly archived?: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly titles?: Readonly<Record<string, string>>;
  readonly existing?: ReadonlyArray<string>;
  readonly existingKeys?: ReadonlyArray<string>;
  readonly hidden?: ReadonlyArray<string>;
  readonly hiddenKeys?: ReadonlyArray<string>;
  readonly hidingAnywhere?: boolean;
  readonly titleLookupSettled?: boolean;
}) {
  return buildThreadLaunchRows({
    environmentId,
    currentThreadId,
    relations: input.relations,
    existingNeighborIds: new Set((input.existing ?? []).map((threadId) => ThreadId.make(threadId))),
    existingNeighborKeys: new Set(input.existingKeys ?? []),
    hiddenKeys: new Set([
      ...(input.hidden ?? []).map((threadId) => `${environmentId}\u0000${threadId}`),
      ...(input.hiddenKeys ?? []),
    ]),
    hidingAnywhere: input.hidingAnywhere ?? false,
    liveShells: new Map((input.live ?? []).map((thread) => [thread.id, thread])),
    archivedShells: new Map((input.archived ?? []).map((thread) => [thread.id, thread])),
    resolvedTitles: input.titles ?? {},
    titleLookupSettled: input.titleLookupSettled ?? true,
  });
}

describe("buildThreadLaunchRows", () => {
  it("puts the launch parent first and children newest first", () => {
    const rows = build({
      relations: [
        relation("old-child", "child", "2026-11-20T00:00:00.000Z"),
        relation("parent", "parent", "2026-11-10T00:00:00.000Z"),
        relation("new-child", "child", "2026-11-25T00:00:00.000Z"),
      ],
      live: [
        shell("old-child", "Old child"),
        shell("parent", "Parent"),
        shell("new-child", "New child"),
      ],
    });
    expect(rows.map((row) => row.threadId)).toEqual(["parent", "new-child", "old-child"]);
  });

  it("dedupes existing relations, hidden tags, self, and duplicate directions", () => {
    const rows = build({
      relations: [
        relation("current", "child", "2026-11-25T00:00:00.000Z"),
        relation("existing", "child", "2026-11-24T00:00:00.000Z"),
        relation("hidden", "child", "2026-11-23T00:00:00.000Z"),
        relation("duplicate", "child", "2026-11-20T00:00:00.000Z"),
        relation("duplicate", "parent", "2026-11-19T00:00:00.000Z"),
      ],
      existing: ["existing"],
      hidden: ["hidden"],
      live: [
        shell("existing", "Existing"),
        shell("hidden", "Hidden"),
        shell("duplicate", "Duplicate"),
      ],
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      threadId: "duplicate",
      direction: "parent",
    });
  });

  it("prefers live title, then RPC title, then archived title", () => {
    const rows = build({
      relations: [
        relation("live", "child", "2026-11-25T00:00:00.000Z"),
        relation("rpc", "child", "2026-11-24T00:00:00.000Z"),
        relation("archived", "child", "2026-11-23T00:00:00.000Z"),
        relation("unknown", "child", "2026-11-22T00:00:00.000Z"),
      ],
      live: [shell("live", "Live title")],
      archived: [
        shell("archived", "Archived title", { archived: true }),
        shell("rpc", "Stale archived title", { archived: true }),
      ],
      titles: {
        live: "Stale RPC title",
        rpc: "Fresh RPC title",
        archived: "Fresh archived RPC title",
      },
      titleLookupSettled: false,
    });
    expect(rows.map((row) => row.title)).toEqual([
      "Live title",
      "Fresh RPC title",
      "Fresh archived RPC title",
      "unknown",
    ]);
  });

  it("drops a settled lookup that proves a target is gone", () => {
    const rows = build({
      relations: [relation("deleted", "child", "2026-11-25T00:00:00.000Z")],
      archived: [shell("deleted", "Stale snapshot", { archived: true })],
      titleLookupSettled: true,
    });
    expect(rows).toEqual([]);
  });

  it("keeps a running child status for the lineage count", () => {
    const rows = build({
      relations: [relation("running-child", "child", "2026-11-25T00:00:00.000Z")],
      live: [
        shell("running-child", "Running child", {
          status: "running",
          activityRunStatus: "running",
        }),
      ],
    });
    expect(rows[0]?.status).toBe("running");
  });

  it("hides unloaded targets while another environment is hiding tags", () => {
    const rows = build({
      relations: [
        relation("live", "child", "2026-11-25T00:00:00.000Z"),
        relation("archived", "child", "2026-11-24T00:00:00.000Z"),
      ],
      live: [shell("live", "Live")],
      archived: [shell("archived", "Archived", { archived: true })],
      hidingAnywhere: true,
    });
    expect(rows.map((row) => row.threadId)).toEqual(["live"]);
  });

  it("preserves cross-environment launch rows across settled local lookups and dedupes by environment", () => {
    const rows = build({
      relations: [
        relation("remote-child", "child", "2026-11-25T00:00:00.000Z", false, remoteEnvironmentId),
        relation("already-remote", "child", "2026-11-24T00:00:00.000Z", false, remoteEnvironmentId),
        relation("hidden-remote", "child", "2026-11-23T00:00:00.000Z", false, remoteEnvironmentId),
        relation("shared-id", "child", "2026-11-22T00:00:00.000Z", false, remoteEnvironmentId),
      ],
      existing: ["shared-id"],
      existingKeys: [`${remoteEnvironmentId}\u0000already-remote`],
      hiddenKeys: [`${remoteEnvironmentId}\u0000hidden-remote`],
      titleLookupSettled: true,
      hidingAnywhere: true,
    });
    expect(rows.map((row) => [row.environmentId, row.threadId, row.direction])).toEqual([
      [remoteEnvironmentId, "remote-child", "child"],
      [remoteEnvironmentId, "shared-id", "child"],
    ]);
  });
});
