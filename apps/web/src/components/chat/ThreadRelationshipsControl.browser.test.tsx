import "~/index.css";
import {
  EnvironmentId,
  NodeId,
  ThreadId,
  type OrchestrationV2ThreadFamily,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const state = vi.hoisted(() => ({
  projection: null as unknown,
  commandSucceeds: false,
  relatedShells: [] as unknown[],
  launchRelations: [] as unknown[],
  launchShells: [] as unknown[],
  refreshLaunches: vi.fn(),
  remoteShells: new Map<
    string,
    {
      readonly title: string;
      readonly providerInstanceId?: string;
      readonly runtime?: { readonly status: string } | null;
      readonly source?: {
        readonly status?: string;
        readonly activityRunStatus?: string | null;
      };
    }
  >(),
  connectedEnvironment: null as EnvironmentId | null,
  connectedEnvironments: new Map<
    EnvironmentId,
    {
      readonly label: string;
      readonly connection: { readonly phase: "connected" | "disconnected" };
    }
  >(),
  linkedEnvironments: new Map<EnvironmentId, string>(),
  family: null as OrchestrationV2ThreadFamily | null,
  familyQuery: {},
  providers: new Map<EnvironmentId, ReadonlyArray<ServerProvider>>(),
  threadTitles: {} as Record<string, string>,
  archivedThreads: [] as unknown[],
}));

vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((atom: unknown) =>
    atom === null
      ? { data: null, isSuccess: false, isPending: false }
      : {
          data: atom === state.familyQuery ? state.family : state.threadTitles,
          isSuccess: true,
          isPending: false,
        }) as never,
}));

vi.mock(import("../../state/orchestration"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    orchestrationEnvironment: {
      ...actual.orchestrationEnvironment,
      threadFamily: () => state.familyQuery as never,
    },
  };
});

vi.mock(import("@effect/atom-react"), async (original) => ({
  ...(await original()),
  useAtomValue: (() => false) as never,
}));

vi.mock(import("../../state/entities"), () => ({
  useReopenedRemoteTasks: () => new Set(),
  useQuietThreadShell: ((ref: { environmentId: EnvironmentId; threadId: ThreadId } | null) =>
    ref ? (state.remoteShells.get(`${ref.environmentId}/${ref.threadId}`) ?? null) : null) as never,
  useThreadItemCounts: () => "0:0",
  useQuietThreadProjection: ((ref: unknown) =>
    ref === null ? null : { projection: state.projection }) as never,
  useThreadRelationshipShells: (() =>
    state.projection === null
      ? []
      : [(state.projection as { thread: unknown }).thread, ...state.relatedShells]) as never,
  useQuietThreadShellsByIds: ((_environmentId: unknown, ids: ReadonlyArray<unknown>) =>
    (state.launchShells as Array<{ id: unknown }>).filter((thread) =>
      ids.includes(thread.id),
    )) as never,
  useProjects: (() => []) as never,
  useHiddenThreadKeys: (() => new Set()) as never,
  useAnyEnvironmentHiding: (() => false) as never,
}));
vi.mock(import("../../state/environments"), () => ({
  // The click rule reads the client setting, whose module asks for these.
  useEnvironments: (() => []) as never,
  usePrimaryEnvironment: (() => null) as never,
  useEnvironment: ((id: EnvironmentId | null) =>
    id === null
      ? null
      : (state.connectedEnvironments.get(id) ??
        (id === state.connectedEnvironment
          ? { label: "Linked machine", connection: { phase: "connected" } }
          : null))) as never,
  useEnvironmentProviders: () => state.providers,
}));
vi.mock(import("../../state/peerLinks"), () => ({
  peerLinkEnvironment: { readThread: {} } as never,
  useLinkedEnvironments: (() => state.linkedEnvironments) as never,
}));
vi.mock(import("../../lib/archivedThreadsState"), () => ({
  useArchivedThreadSnapshots: (() => ({
    snapshots: [{ environmentId: "environment", snapshot: { threads: state.archivedThreads } }],
  })) as never,
}));
vi.mock(import("../../state/use-atom-command"), () => ({
  useAtomCommand: (() => async () =>
    state.commandSucceeds
      ? AsyncResult.success(undefined)
      : AsyncResult.failure(Cause.fail(new Error("Connection lost")))) as never,
}));
vi.mock(import("../../custom/thread-relationships/useThreadLaunchRelations"), () => ({
  useThreadLaunchRelations: (() => ({
    relations: state.launchRelations,
    truncated: false,
    refresh: state.refreshLaunches,
  })) as never,
}));

import { scopeThreadRef } from "@t3tools/client-runtime/environment";

import { render } from "../../../test/render";
import { isMacPlatform } from "../../lib/utils";
import { selectThreadRightPanelState, useRightPanelStore } from "../../rightPanelStore";
import { makeThreadProjectionFixture } from "../../test-fixtures";
import { ToastProvider } from "../ui/toast";
import { ThreadRelationshipsPanel } from "./ThreadRelationshipsControl";

const environmentId = EnvironmentId.make("environment");
const threadId = ThreadId.make("fork");

function setup() {
  useRightPanelStore.setState(useRightPanelStore.getInitialState());
  state.commandSucceeds = false;
  state.relatedShells = [];
  state.launchRelations = [];
  state.launchShells = [];
  state.refreshLaunches.mockClear();
  state.remoteShells.clear();
  state.connectedEnvironment = null;
  state.connectedEnvironments.clear();
  state.linkedEnvironments.clear();
  state.family = null;
  state.providers = new Map();
  state.threadTitles = { source: "Source" };
  state.archivedThreads = [];
  state.projection = {
    thread: {
      id: threadId,
      title: "Fork",
      activeProviderThreadId: null,
      lineage: { parentThreadId: ThreadId.make("source"), relationshipToParent: "fork" },
      forkedFrom: null,
    },
    runs: [{ id: "run", ordinal: 1, status: "completed" }],
    subagents: [],
    contextTransfers: [],
    providerThreads: [],
    providerSessions: [{ id: "session", status: "ready" }],
  };
}

function launchShell(id: string, title: string) {
  return {
    id: ThreadId.make(id),
    title,
    status: "idle",
    activityRunStatus: null,
    providerInstanceId: "codex",
    lineage: {
      rootThreadId: ThreadId.make(id),
      parentThreadId: null,
      relationshipToParent: null,
    },
    forkedFrom: null,
  };
}

it("shows a launched child and opens it from the relationship row", async () => {
  setup();
  state.launchRelations = [
    {
      direction: "parent",
      environmentId,
      threadId: ThreadId.make("source"),
      launchedAt: "2026-11-27T12:00:00Z",
      targetArchived: false,
    },
    {
      direction: "child",
      environmentId,
      threadId: ThreadId.make("launched-child"),
      launchedAt: "2026-11-28T12:00:00.000Z",
      targetArchived: false,
    },
  ];
  state.launchShells = [launchShell("launched-child", "Launched child")];
  await using screen = await render(
    <ThreadRelationshipsPanel
      environmentId={environmentId}
      threadId={threadId}
      showLineage
      showSideChats={false}
    />,
    { router: "/environment/fork" },
  );

  const row = screen.getByRole("button", { name: /Launched child/ });
  await expect.element(row).toBeVisible();
  await expect.element(screen.getByText("Source", { exact: true })).toBeVisible();
  await row.click();
  await vi.waitFor(() =>
    expect(screen.router?.state.location.pathname).toBe("/environment/launched-child"),
  );
});

it("refreshes a vanished live launch target even without a previous title lookup", async () => {
  setup();
  const projection = makeThreadProjectionFixture();
  state.projection = projection;
  const child = ThreadId.make("removed-child");
  state.launchRelations = [
    {
      direction: "child",
      environmentId,
      threadId: child,
      launchedAt: "2026-11-28T12:00:00Z",
      targetArchived: false,
    },
  ];
  state.launchShells = [launchShell(child, "Removed child")];
  const panel = (showSideChats: boolean) => (
    <ThreadRelationshipsPanel
      environmentId={environmentId}
      threadId={projection.thread.id}
      showLineage
      showSideChats={showSideChats}
    />
  );
  await using screen = await render(panel(false));
  await expect.element(screen.getByText("Removed child")).toBeVisible();
  state.launchShells = [];
  await screen.rerender(panel(true));
  await expect.element(screen.getByText("Removed child")).not.toBeInTheDocument();
  expect(state.refreshLaunches).toHaveBeenCalledOnce();
  await screen.rerender(panel(false));
  expect(state.refreshLaunches).toHaveBeenCalledOnce();
});

it("shows the launch parent from a top-level launched thread", async () => {
  setup();
  state.projection = {
    ...(state.projection as Record<string, unknown>),
    thread: {
      ...(state.projection as { thread: Record<string, unknown> }).thread,
      title: "Launched child",
      lineage: {
        rootThreadId: threadId,
        parentThreadId: null,
        relationshipToParent: null,
      },
    },
  };
  state.threadTitles = { "launch-parent": "Launch parent" };
  state.launchRelations = [
    {
      direction: "parent",
      environmentId,
      threadId: ThreadId.make("launch-parent"),
      launchedAt: "2026-11-28T12:00:00.000Z",
      targetArchived: true,
    },
  ];
  state.archivedThreads = [
    {
      ...launchShell("launch-parent", "Stale parent title"),
      archivedAt: DateTime.makeUnsafe("2026-11-28T13:00:00Z"),
    },
  ];
  await using screen = await render(
    <ThreadRelationshipsPanel
      environmentId={environmentId}
      threadId={threadId}
      showLineage
      showSideChats={false}
    />,
    { router: "/environment/fork" },
  );

  const row = screen.getByRole("button", { name: /Launch parent/ });
  await userEvent.hover(page.getByText("Launch parent", { exact: true }));
  await expect.element(page.getByText("Open parent thread in this chat")).toBeVisible();
  await row.click();
  await vi.waitFor(() =>
    expect(screen.router?.state.location.pathname).toBe("/environment/launch-parent"),
  );
});

it.each([["merge", "Could not merge back"]])(
  "clears the previous %s error after a successful retry",
  async (action, title) => {
    setup();
    await using screen = await render(
      <ToastProvider timeout={0}>
        <ThreadRelationshipsPanel
          environmentId={environmentId}
          threadId={threadId}
          showLineage
          showSideChats
        />
      </ToastProvider>,
      { router: "/environment/fork" },
    );

    const runAction = async () => {
      if (action === "merge") {
        await screen.getByRole("button", { name: "Merge back to source conversation" }).click();
      } else {
        await screen.getByRole("button", { name: "More thread actions" }).click();
        await page.getByRole("menuitem", { name: "Disconnect agent session" }).click();
      }
    };

    await runAction();
    await expect.element(page.getByText(title, { exact: true })).toBeVisible();
    expect(screen.router?.state.location.pathname).toBe("/environment/fork");

    state.commandSucceeds = true;
    await runAction();

    await expect.element(page.getByText(title, { exact: true })).not.toBeInTheDocument();
    await vi.waitFor(() => {
      expect(screen.router?.state.location.pathname).toBe(
        action === "merge" ? "/environment/source" : "/environment/fork",
      );
    });
    if (action === "disconnect") {
      await expect
        .element(screen.getByRole("button", { name: "More thread actions" }))
        .toBeEnabled();
    }
  },
);

it("opens an idle child beside the thread, and in its place with the modifier", async () => {
  setup();
  const projection = makeThreadProjectionFixture();
  const childId = ThreadId.make("omitted-child");
  const environmentId = EnvironmentId.make("local");
  state.projection = {
    ...projection,
    subagents: [
      {
        id: NodeId.make("agent"),
        threadId: projection.thread.id,
        runId: null,
        parentNodeId: NodeId.make("parent"),
        origin: "app_owned",
        createdBy: "agent",
        driver: "codex",
        providerInstanceId: projection.thread.providerInstanceId,
        providerThreadId: null,
        childThreadId: childId,
        nativeTaskRef: null,
        prompt: "Inspect the change",
        title: "Idle child",
        model: null,
        status: "completed",
        result: null,
        startedAt: null,
        completedAt: projection.thread.updatedAt,
        updatedAt: projection.thread.updatedAt,
      },
    ],
  };
  await using screen = await render(
    <ThreadRelationshipsPanel
      environmentId={environmentId}
      threadId={projection.thread.id}
      showLineage
      showSideChats
    />,
  );
  await screen.getByRole("button", { name: /Previous agents/ }).click();
  const child = screen.getByRole("button", { name: /Idle child/ });
  await expect.element(child).toBeEnabled();
  const panelRef = scopeThreadRef(environmentId, projection.thread.id);
  const panel = () =>
    selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, panelRef);
  await child.click();
  expect(panel()).toMatchObject({
    isOpen: true,
    activeSurfaceId: "thread:omitted-child",
    surfaces: [{ kind: "thread", threadId: childId }],
  });
  expect(screen.router?.state.location.pathname).toBe("/");
  // Idle children can be omitted from the shell; the route loads the child's own detail.
  await child.click({ modifiers: [isMacPlatform(navigator.platform) ? "Meta" : "Control"] });
  await vi.waitFor(() =>
    expect(screen.router?.state.location.pathname).toBe("/local/omitted-child"),
  );
  expect(panel().surfaces).toHaveLength(1);
});

it("moves Disconnect onto Side chats when Lineage is empty, and keeps Lineage with Disconnect if Side chats are hidden", async () => {
  setup();
  const rootId = ThreadId.make("root-only-side-chats");
  const sideChatId = ThreadId.make("side-chat-1");
  const projection = makeThreadProjectionFixture();
  state.projection = {
    ...projection,
    thread: {
      ...projection.thread,
      id: rootId,
      title: "Root",
      lineage: { rootThreadId: rootId, parentThreadId: null, relationshipToParent: null },
    },
    providerSessions: [{ id: "session", status: "ready" }],
  };
  state.relatedShells = [
    {
      ...launchShell(sideChatId, "Quick side question"),
      lineage: {
        rootThreadId: rootId,
        parentThreadId: rootId,
        relationshipToParent: "fork",
        sideChat: true,
      },
    },
  ];

  await using screen = await render(
    <ThreadRelationshipsPanel
      environmentId={environmentId}
      threadId={rootId}
      showLineage
      showSideChats
    />,
  );

  expect(document.querySelector("[data-thread-relationships-panel]")).toBeNull();
  expect(document.querySelector("[data-thread-side-chats-panel]")).not.toBeNull();
  const moreBtn = screen.getByRole("button", { name: "More thread actions" });
  await expect.element(moreBtn).toBeVisible();
  expect(
    document.querySelector("[data-thread-side-chats-panel]")?.contains(moreBtn.element()),
  ).toBe(true);

  await screen.rerender(
    <ThreadRelationshipsPanel
      environmentId={environmentId}
      threadId={rootId}
      showLineage
      showSideChats={false}
    />,
  );

  expect(document.querySelector("[data-thread-side-chats-panel]")).toBeNull();
  expect(document.querySelector("[data-thread-relationships-panel]")).not.toBeNull();
  await expect.element(screen.getByRole("button", { name: "More thread actions" })).toBeVisible();
});

it("keeps Side chats expanded by default and allows collapsing and re-expanding while keeping header visible", async () => {
  setup();
  const rootId = ThreadId.make("root-collapsible-side-chats");
  const sideChat1 = ThreadId.make("side-chat-a");
  const sideChat2 = ThreadId.make("side-chat-b");
  const projection = makeThreadProjectionFixture();
  state.projection = {
    ...projection,
    thread: {
      ...projection.thread,
      id: rootId,
      title: "Main",
      lineage: { rootThreadId: rootId, parentThreadId: null, relationshipToParent: null },
    },
    providerSessions: [{ id: "session", status: "ready" }],
  };
  state.relatedShells = [
    {
      ...launchShell(sideChat1, "First side question"),
      lineage: {
        rootThreadId: rootId,
        parentThreadId: rootId,
        relationshipToParent: "fork",
        sideChat: true,
      },
    },
    {
      ...launchShell(sideChat2, "Second side question"),
      lineage: {
        rootThreadId: rootId,
        parentThreadId: rootId,
        relationshipToParent: "fork",
        sideChat: true,
      },
    },
  ];

  await using screen = await render(
    <ThreadRelationshipsPanel
      environmentId={environmentId}
      threadId={rootId}
      showLineage
      showSideChats
    />,
  );

  const toggleBtn = screen.getByRole("button", { name: /Side chats/ });
  await expect.element(toggleBtn).toHaveAttribute("aria-expanded", "true");
  await expect.element(screen.getByRole("button", { name: /First side question/ })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: /Second side question/ })).toBeVisible();

  await toggleBtn.click();
  await expect.element(toggleBtn).toHaveAttribute("aria-expanded", "false");
  await expect.element(toggleBtn).toBeVisible();
  expect(document.querySelector("[data-thread-side-chats-count]")?.textContent).toBe("2");
  expect(document.querySelector("#thread-details-side-chats-list")).toBeNull();
  await expect.element(screen.getByRole("button", { name: "More thread actions" })).toBeVisible();

  await toggleBtn.click();
  await expect.element(toggleBtn).toHaveAttribute("aria-expanded", "true");
  await expect.element(screen.getByRole("button", { name: /First side question/ })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: /Second side question/ })).toBeVisible();
});

it("renders a remote launched child from a local parent and opens it across environments", async () => {
  setup();
  const remoteEnv = EnvironmentId.make("colab");
  const remoteChildId = ThreadId.make("colab-child");
  state.connectedEnvironments.set(remoteEnv, {
    label: "Colab GPU",
    connection: { phase: "connected" },
  });
  state.remoteShells.set(`${remoteEnv}/${remoteChildId}`, {
    title: "Train model on Colab",
    providerInstanceId: "codex",
    runtime: { status: "running" },
    source: {
      status: "running",
      activityRunStatus: "running",
    },
  });
  state.launchRelations = [
    {
      direction: "child",
      environmentId: remoteEnv,
      threadId: remoteChildId,
      launchedAt: "2026-12-09T08:00:00.000Z",
      targetArchived: false,
    },
  ];
  await using screen = await render(
    <ThreadRelationshipsPanel
      environmentId={environmentId}
      threadId={threadId}
      showLineage
      showSideChats={false}
    />,
    { router: "/environment/fork" },
  );

  const row = screen.getByRole("button", { name: /Train model on Colab/ });
  await expect.element(row).toBeVisible();
  await expect.element(row.getByText(/Colab GPU/)).toBeVisible();
  await expect.element(row.getByText(/Running/)).toBeVisible();
  await row.click();
  await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe("/colab/colab-child"));
});

it("renders the local launch parent when viewing a remote thread and avoids duplicating delegatedFrom", async () => {
  setup();
  const remoteEnv = EnvironmentId.make("colab");
  const remoteChildId = ThreadId.make("colab-child");
  const localParentId = ThreadId.make("local-parent");
  const projection = makeThreadProjectionFixture();
  state.projection = {
    ...projection,
    thread: {
      ...projection.thread,
      id: remoteChildId,
      title: "Colab Worker",
      lineage: {
        rootThreadId: remoteChildId,
        parentThreadId: null,
        relationshipToParent: null,
      },
      forkedFrom: null,
    },
  };
  state.connectedEnvironments.set(environmentId, {
    label: "Local Host",
    connection: { phase: "connected" },
  });
  state.remoteShells.set(`${environmentId}/${localParentId}`, {
    title: "Coordinator Thread",
    providerInstanceId: "codex",
    runtime: null,
    source: {
      status: "idle",
      activityRunStatus: null,
    },
  });
  state.launchRelations = [
    {
      direction: "parent",
      environmentId,
      threadId: localParentId,
      launchedAt: "2026-12-09T08:00:00.000Z",
      targetArchived: false,
    },
  ];
  await using screen = await render(
    <ThreadRelationshipsPanel
      environmentId={remoteEnv}
      threadId={remoteChildId}
      showLineage
      showSideChats={false}
    />,
    { router: "/colab/colab-child" },
  );

  const row = screen.getByRole("button", { name: /Coordinator Thread/ });
  await expect.element(row).toBeVisible();
  await expect.element(row.getByText(/Local Host/)).toBeVisible();
  await row.click();
  await vi.waitFor(() =>
    expect(screen.router?.state.location.pathname).toBe("/environment/local-parent"),
  );

  // When delegatedFrom already names the same local parent, launch row is deduplicated.
  state.projection = {
    ...(state.projection as Record<string, unknown>),
    thread: {
      ...(state.projection as { thread: Record<string, unknown> }).thread,
      delegatedFrom: {
        environmentId,
        threadId: localParentId,
        title: "Coordinator Thread",
      },
    },
  };
  await screen.rerender(
    <ThreadRelationshipsPanel
      environmentId={remoteEnv}
      threadId={remoteChildId}
      showLineage
      showSideChats={false}
    />,
  );
  expect(document.querySelectorAll("[data-thread-relationships-panel] li button")).toHaveLength(1);
});
