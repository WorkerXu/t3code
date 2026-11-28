import {
  AuthOrchestrationOperateScope,
  AuthSourceControlWriteScope,
  EnvironmentId,
  ProjectId,
  ThreadId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { useDiffPanelStore } from "../diffPanelStore";
import { browserMiniPlayerSource, usePreviewMiniPlayerStore } from "../previewMiniPlayerStore";
import { useRightPanelStore } from "../rightPanelStore";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

const state = vi.hoisted(() => ({
  serverConfig: { shellThreadFamilies: false },
  familyLookupFails: false,
  scopes: new Map<string, Set<string>>(),
  threads: [] as {
    environmentId: EnvironmentId;
    id: ThreadId;
    projectId: ProjectId;
    title: string;
    worktreePath: string | null;
    archivedAt: string | null;
    runtime?: { readonly status: string; readonly activeRunId?: string | null } | null;
    lineage: {
      parentThreadId: ThreadId | null;
      relationshipToParent: "fork" | null;
      rootThreadId: ThreadId;
      sideChat?: boolean;
    };
    session: { status: "ready" | "stopped" } | null;
    latestTurn: null;
  }[],
  familyThreads: [] as {
    id: ThreadId;
    title?: string;
    status?: string;
    activeRunId?: string | null;
    archivedAt?: string | null;
    lineage: {
      parentThreadId: ThreadId | null;
      sideChat?: boolean;
      relationshipToParent?: "fork" | "subagent" | null;
    };
  }[],
  archivedLoaded: false,
  archivedLoadFails: false,
  archivedLoadCalls: 0,
  archivedThreads: [] as {
    id: ThreadId;
    title: string;
    archivedAt: string;
    lineage: {
      parentThreadId: ThreadId | null;
      relationshipToParent: "fork" | null;
      rootThreadId: ThreadId;
    };
  }[],
  requests: [] as { action: string; environmentId: string; input: { threadId?: string } }[],
  localEffects: [] as string[],
  confirm: vi.fn<(message: string) => Promise<boolean>>(),
  toasts: [] as string[],
  afterRequest: undefined as ((action: string) => void) | undefined,
  sessionLookupFails: false,
  failThreadIds: new Set<string>(),
  worktreeThreadIds: [] as ThreadId[],
  worktreeLookupFails: false,
}));

vi.mock("react", () => ({
  useCallback: (callback: unknown) => callback,
  useMemo: (factory: () => unknown) => factory(),
  useRef: (current: unknown) => ({ current }),
}));
vi.mock("@tanstack/react-router", () => ({
  useRouter: () => ({
    state: { location: { href: "/" }, matches: [] },
    history: { subscribe: () => () => {} },
    navigate: async () => {},
  }),
}));
vi.mock("../state/session", () => ({
  environmentSession: { sessionStateAtom: "session" },
  readEnvironmentScope: (environmentId: string, scope: string) =>
    state.scopes.get(environmentId)?.has(scope) === true,
  readEnvironmentScopeDenied: (environmentId: string, scope: string) =>
    state.scopes.get(environmentId)?.has(scope) !== true,
}));
vi.mock("../state/use-atom-command", () => ({
  useAtomCommand:
    (action: string) =>
    async (request: { environmentId: string; input: { threadId?: string } }) => {
      state.requests.push({ action, ...request });
      const scope =
        action === "removeWorktree" ? AuthSourceControlWriteScope : AuthOrchestrationOperateScope;
      if (
        !state.scopes.get(request.environmentId)?.has(scope) ||
        (action === "delete" &&
          request.input.threadId !== undefined &&
          state.failThreadIds.has(request.input.threadId))
      ) {
        return AsyncResult.failure(Cause.fail(new Error("Server denied the request")));
      }
      state.afterRequest?.(action);
      if (action === "delete" && request.input.threadId !== undefined) {
        state.threads = state.threads.filter((thread) => thread.id !== request.input.threadId);
      }
      return AsyncResult.success(undefined);
    },
}));
vi.mock("../state/use-atom-query-runner", () => ({
  useAtomQueryRunner: (family: unknown) => async (environmentId: string) => {
    if (family === "threadFamily") {
      return state.familyLookupFails
        ? AsyncResult.failure(Cause.fail(new Error("Family lookup failed")))
        : AsyncResult.success({ threads: state.familyThreads });
    }
    if (family === "worktreeThreadIds") {
      return state.worktreeLookupFails
        ? AsyncResult.failure(Cause.fail(new Error("Worktree lookup failed")))
        : AsyncResult.success({ threadIds: state.worktreeThreadIds });
    }
    return state.sessionLookupFails
      ? AsyncResult.failure(Cause.fail(new Error("Session lookup failed")))
      : AsyncResult.success({
          authenticated: true,
          scopes: [...(state.scopes.get(environmentId) ?? [])],
          auth: { serverUpdateScope: "environment:maintain" },
        });
  },
}));
vi.mock("../state/orchestration", () => ({
  orchestrationEnvironment: {
    threadFamily: "threadFamily",
    worktreeThreadIds: "worktreeThreadIds",
  },
}));
vi.mock("../state/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../state/server")>();
  const { Atom } = await import("effect/reactivity");
  return {
    ...actual,
    environmentServerConfigsAtom: Atom.make(new Map([["secondary", state.serverConfig]])),
  };
});
vi.mock("../state/threads", () => ({
  threadEnvironment: Object.fromEntries(
    [
      "archive",
      "unarchive",
      "delete",
      "settle",
      "unsettle",
      "pin",
      "unpin",
      "reorderPin",
      "snooze",
      "unsnooze",
      "stopSession",
    ].map((action) => [action, action]),
  ),
}));
vi.mock("../state/vcs", () => ({
  vcsEnvironment: { removeWorktree: "removeWorktree", refreshStatus: "refreshStatus" },
}));
vi.mock("../state/entities", () => ({
  readEnvironmentServerConfigLoaded: () => true,
  readThreadShell: (ref: ScopedThreadRef) =>
    state.threads.find(
      (thread) => thread.environmentId === ref.environmentId && thread.id === ref.threadId,
    ) ?? null,
  readThreadShells: () => state.threads,
  readEnvironmentThreadRefs: (environmentId: EnvironmentId) =>
    state.threads
      .filter((thread) => thread.environmentId === environmentId)
      .map((thread) => ({ environmentId, threadId: thread.id })),
  readProject: () => ({ workspaceRoot: "/project" }),
  readDelegatedUnderParent: () => new Set(),
}));
vi.mock("../components/Sidebar.logic", () => ({
  getFallbackThreadIdAfterDelete: () => null,
  pinOrderKeyBetween: () => "a",
}));
vi.mock("../composerDraftStore", () => ({
  useComposerDraftStore: (select: (store: unknown) => unknown) =>
    select({
      clearDraftThread: (ref: ScopedThreadRef) =>
        state.localEffects.push(`clear-draft:${ref.threadId}`),
      clearProjectDraftThreadById: () => state.localEffects.push("clear-project-draft"),
    }),
}));
vi.mock("../terminalUiStateStore", () => ({
  useTerminalUiStateStore: (select: (store: unknown) => unknown) =>
    select({
      clearTerminalUiState: () => state.localEffects.push("clear-terminal-ui"),
    }),
}));
vi.mock("../uiStateStore", () => ({
  useUiStateStore: (select: (store: unknown) => unknown) =>
    select({
      markThreadVisited: () => state.localEffects.push("mark-visited"),
    }),
}));
vi.mock("../lib/archivedThreadsState", () => ({
  refreshArchivedThreadsForEnvironment: () => state.localEffects.push("refresh-archive"),
  ensureArchivedThreadsLoaded: async () => {
    state.archivedLoadCalls += 1;
    if (state.archivedLoadFails) return false;
    state.archivedLoaded = true;
    return true;
  },
  readArchivedThreadSnapshotsForEnvironment: (environmentId: EnvironmentId) =>
    state.archivedLoaded
      ? {
          environmentId,
          snapshot: {
            schemaVersion: 1,
            snapshotSequence: 1,
            projects: [],
            threads: state.archivedThreads,
          },
        }
      : null,
}));
vi.mock("../lib/composerDraftUploads", () => ({
  releaseComposerDraftUploads: (ref: ScopedThreadRef) =>
    state.localEffects.push(`release-uploads:${ref.threadId}`),
}));
vi.mock("../localApi", () => ({
  readLocalApi: () => ({ dialogs: { confirm: state.confirm } }),
}));
vi.mock("../threadRoutes", () => ({
  resolveThreadRouteRef: () => null,
  buildThreadRouteParams: (ref: ScopedThreadRef) => ref,
}));
vi.mock("../components/ui/toast", () => ({
  stackedThreadToast: (toast: unknown) => toast,
  toastManager: {
    add: (toast: { title?: string }) => {
      if (toast.title) state.toasts.push(toast.title);
    },
  },
}));
vi.mock("./useHandleNewThread", () => ({ useNewThreadHandler: () => async () => {} }));
vi.mock("./useSettings", () => ({
  useClientSettings: (select: (settings: unknown) => unknown) =>
    select({
      sidebarThreadSortOrder: "createdAt",
      confirmThreadDelete: true,
      confirmThreadArchive: false,
      confirmThreadUnpin: true,
    }),
}));

import { ThreadCascadeDeletePartialError, useThreadActions } from "./useThreadActions";

function seedThreadPanelState(ref: ScopedThreadRef) {
  useRightPanelStore.getState().show(ref);
  useDiffPanelStore.getState().selectGitScope(ref, "branch");
  usePreviewMiniPlayerStore.getState().open(ref, browserMiniPlayerSource("tab"));
}

function threadPanelStatePresence(ref: ScopedThreadRef) {
  const key = scopedThreadKey(ref);
  return {
    rightPanel: key in useRightPanelStore.getState().byThreadKey,
    diffPanel: key in useDiffPanelStore.getState().byThreadKey,
    miniPlayer: key in usePreviewMiniPlayerStore.getState().byThreadKey,
  };
}
const panelStateKept = { rightPanel: true, diffPanel: true, miniPlayer: true };
const panelStateCleared = { rightPanel: false, diffPanel: false, miniPlayer: false };

const primary = EnvironmentId.make("primary");
const secondary = EnvironmentId.make("secondary");
const target = { environmentId: secondary, threadId: ThreadId.make("thread") };
type ThreadActions = ReturnType<typeof useThreadActions>;
const operations = [
  {
    name: "archive",
    run: (actions: ThreadActions, ref: ScopedThreadRef) => actions.archiveThread(ref),
  },
  {
    name: "unarchive",
    run: (actions: ThreadActions, ref: ScopedThreadRef) => actions.unarchiveThread(ref),
  },
  {
    name: "settle",
    run: (actions: ThreadActions, ref: ScopedThreadRef) => actions.settleThread(ref),
  },
  {
    name: "unsettle",
    run: (actions: ThreadActions, ref: ScopedThreadRef) => actions.unsettleThread(ref),
  },
  {
    name: "snooze",
    run: (actions: ThreadActions, ref: ScopedThreadRef) =>
      actions.snoozeThread(ref, "2099-01-01T00:00:00Z"),
  },
  {
    name: "unsnooze",
    run: (actions: ThreadActions, ref: ScopedThreadRef) => actions.unsnoozeThread(ref),
  },
  { name: "pin", run: (actions: ThreadActions, ref: ScopedThreadRef) => actions.pinThread(ref) },
  {
    name: "unpin",
    run: (actions: ThreadActions, ref: ScopedThreadRef) => actions.unpinThread(ref),
  },
  {
    name: "reorderPin",
    run: (actions: ThreadActions, ref: ScopedThreadRef) => actions.reorderPinnedThread(ref, "b"),
  },
] as const;

beforeEach(() => {
  state.serverConfig.shellThreadFamilies = false;
  state.familyLookupFails = false;
  state.familyThreads = [];
  state.archivedLoaded = false;
  state.archivedLoadFails = false;
  state.archivedLoadCalls = 0;
  state.archivedThreads = [];
  state.scopes = new Map([
    [primary, new Set([AuthOrchestrationOperateScope])],
    [secondary, new Set<string>()],
  ]);
  state.threads = [
    {
      environmentId: secondary,
      id: target.threadId,
      projectId: ProjectId.make("project"),
      title: "Thread",
      worktreePath: null,
      archivedAt: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: target.threadId },
      session: null,
      latestTurn: null,
    },
  ];
  state.requests = [];
  state.localEffects = [];
  state.confirm.mockReset().mockResolvedValue(true);
  state.toasts = [];
  state.afterRequest = undefined;
  state.sessionLookupFails = false;
  state.failThreadIds = new Set();
  state.worktreeThreadIds = [];
  state.worktreeLookupFails = false;
  useRightPanelStore.setState(useRightPanelStore.getInitialState(), true);
  useDiffPanelStore.setState(useDiffPanelStore.getInitialState(), true);
  usePreviewMiniPlayerStore.setState(usePreviewMiniPlayerStore.getInitialState(), true);
});

describe("thread action permissions", () => {
  it.each(operations)("$name requires the target environment's grant", async ({ run }) => {
    const result = await run(useThreadActions(), target);
    expect(result._tag).toBe("Failure");
    expect(state.requests).toEqual([]);
    expect(state.localEffects).toEqual([]);
  });

  it.each(operations)("$name rechecks a retained callback after revocation", async ({ run }) => {
    state.scopes.get(secondary)!.add(AuthOrchestrationOperateScope);
    const actions = useThreadActions();
    state.scopes.get(secondary)!.clear();
    await run(actions, target);
    expect(state.requests).toEqual([]);
  });

  it.each(operations)(
    "$name works after the target gains only task permission",
    async ({ name, run }) => {
      const actions = useThreadActions();
      state.scopes.get(primary)!.clear();
      state.scopes.get(secondary)!.add(AuthOrchestrationOperateScope);
      expect((await run(actions, target))._tag).toBe("Success");
      expect(state.requests).toEqual([
        expect.objectContaining({ action: name, environmentId: secondary }),
      ]);
    },
  );

  it.each(["confirmAndDeleteThread", "confirmAndUnpinThread"] as const)(
    "%s blocks a forbidden confirmation",
    async (action) => {
      await useThreadActions()[action](target);
      expect(state.confirm).not.toHaveBeenCalled();
      expect(state.requests).toEqual([]);
    },
  );

  it.each(["confirmAndDeleteThread", "confirmAndUnpinThread"] as const)(
    "%s rechecks after the confirmation",
    async (action) => {
      state.scopes.get(secondary)!.add(AuthOrchestrationOperateScope);
      const confirmation = deferred<boolean>();
      state.confirm.mockReturnValue(confirmation.promise);
      const result = useThreadActions()[action](target);
      await vi.waitFor(() => expect(state.confirm).toHaveBeenCalledOnce());
      state.scopes.get(secondary)!.clear();
      confirmation.resolve(true);
      await result;
      expect(state.requests).toEqual([]);
      expect(state.localEffects).toEqual([]);
    },
  );

  it("names an archived thread in its delete confirmation and preserves it on cancel", async () => {
    state.threads = [];
    state.scopes.get(secondary)!.add(AuthOrchestrationOperateScope);
    state.confirm.mockResolvedValue(false);
    await useThreadActions().confirmAndDeleteThread(target, "Archived release notes");
    expect(state.confirm).toHaveBeenCalledWith(
      expect.stringContaining('Delete thread "Archived release notes"?'),
      { variant: "destructive" },
    );
    expect(state.requests).toEqual([]);
  });

  it("deletes an archived thread only with its own environment's grant", async () => {
    state.serverConfig.shellThreadFamilies = true;
    state.familyThreads = [
      {
        id: ThreadId.make("side-chat"),
        lineage: { parentThreadId: target.threadId, sideChat: true },
      },
      {
        id: ThreadId.make("fork"),
        lineage: { parentThreadId: target.threadId, relationshipToParent: "fork" },
      },
      {
        id: ThreadId.make("other-side-chat"),
        lineage: { parentThreadId: ThreadId.make("other-parent"), sideChat: true },
      },
    ];
    state.threads = [];
    seedThreadPanelState(target);
    const actions = useThreadActions();
    await actions.deleteThread(target);
    expect(state.requests).toEqual([]);
    expect(threadPanelStatePresence(target)).toEqual(panelStateKept);
    state.scopes.get(secondary)!.add(AuthOrchestrationOperateScope);
    expect((await actions.deleteThread(target))._tag).toBe("Success");
    expect(state.requests).toEqual([
      expect.objectContaining({ action: "delete", environmentId: secondary }),
      expect.objectContaining({
        action: "delete",
        environmentId: secondary,
        input: { threadId: "fork" },
      }),
    ]);
    expect(threadPanelStatePresence(target)).toEqual(panelStateCleared);
    expect(state.localEffects).toEqual([
      "refresh-archive",
      "release-uploads:thread",
      "clear-draft:thread",
      "release-uploads:side-chat",
      "clear-draft:side-chat",
      "clear-terminal-ui",
      "release-uploads:fork",
      "clear-draft:fork",
      "clear-terminal-ui",
    ]);
    expect(state.localEffects).not.toContain("clear-draft:other-side-chat");

    // The family read also finds forks, so a failed read must fail closed.
    state.familyLookupFails = true;
    state.requests = [];
    state.localEffects = [];
    expect((await actions.deleteThread(target))._tag).toBe("Failure");
    expect(state.requests).toEqual([]);
    expect(state.localEffects).toEqual([]);
  });

  it("stops before delete and local cleanup when permission is revoked during session stop", async () => {
    state.scopes.get(secondary)!.add(AuthOrchestrationOperateScope);
    state.threads[0]!.session = { status: "ready" };
    state.afterRequest = () => state.scopes.get(secondary)!.clear();
    seedThreadPanelState(target);
    expect((await useThreadActions().deleteThread(target))._tag).toBe("Failure");
    expect(state.requests.map((request) => request.action)).toEqual(["stopSession"]);
    expect(state.localEffects).toEqual([]);
    expect(threadPanelStatePresence(target)).toEqual(panelStateKept);
  });

  it.each([
    { reason: "without source-control permission", sessionLookupFails: false },
    { reason: "when the permission lookup fails", sessionLookupFails: true },
  ])("deletes a worktree thread and keeps its worktree $reason", async ({ sessionLookupFails }) => {
    state.scopes.get(secondary)!.add(AuthOrchestrationOperateScope);
    state.threads[0]!.worktreePath = "/worktrees/thread";
    state.sessionLookupFails = sessionLookupFails;
    seedThreadPanelState(target);
    expect((await useThreadActions().deleteThread(target))._tag).toBe("Success");
    expect(state.confirm).not.toHaveBeenCalled();
    expect(state.requests.map((request) => request.action)).toEqual(["stopSession", "delete"]);
    expect(state.localEffects).toContain("clear-terminal-ui");
    expect(threadPanelStatePresence(target)).toEqual(panelStateCleared);
  });

  it("offers to delete the worktree that only its side chats share", async () => {
    state.scopes
      .get(secondary)!
      .add(AuthOrchestrationOperateScope)
      .add(AuthSourceControlWriteScope);
    state.threads[0]!.worktreePath = "/worktrees/thread";
    state.threads.push({
      ...state.threads[0]!,
      id: ThreadId.make("side-chat"),
      lineage: {
        parentThreadId: target.threadId,
        relationshipToParent: "fork",
        rootThreadId: target.threadId,
        sideChat: true,
      },
    });
    expect((await useThreadActions().deleteThread(target))._tag).toBe("Success");
    expect(state.confirm).toHaveBeenCalledOnce();
    expect(state.requests.map((request) => request.action)).toEqual([
      "stopSession",
      "delete",
      "removeWorktree",
      "refreshStatus",
    ]);
  });

  it("clears the drafts of the side chats deleted with it", async () => {
    state.scopes.get(secondary)!.add(AuthOrchestrationOperateScope);
    const parent = state.threads[0]!;
    state.threads.push(
      {
        ...parent,
        id: ThreadId.make("side-chat"),
        lineage: { ...parent.lineage, parentThreadId: parent.id, sideChat: true },
      },
      {
        ...parent,
        id: ThreadId.make("fork"),
        lineage: { ...parent.lineage, parentThreadId: parent.id },
      },
    );
    expect((await useThreadActions().deleteThread(target))._tag).toBe("Success");
    expect(state.localEffects).toEqual(
      expect.arrayContaining(["release-uploads:side-chat", "clear-draft:side-chat"]),
    );
    expect(state.localEffects).not.toContain("clear-draft:fork");
  });

  it("does not request worktree removal after its grant is revoked during delete", async () => {
    state.scopes
      .get(secondary)!
      .add(AuthOrchestrationOperateScope)
      .add(AuthSourceControlWriteScope);
    state.threads[0]!.worktreePath = "/worktrees/thread";
    state.afterRequest = () => state.scopes.get(secondary)!.delete(AuthSourceControlWriteScope);
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const result = await useThreadActions().deleteThread(target);
      expect(result._tag).toBe("Success");
      expect(state.requests.map((request) => request.action)).toEqual(["stopSession", "delete"]);
      expect(state.toasts).toEqual([]);
      expect(state.localEffects).toContain("clear-terminal-ui");
    } finally {
      consoleError.mockRestore();
    }
  });

  function addFork(id: string, overrides: Partial<(typeof state.threads)[number]> = {}): void {
    const parent = state.threads[0]!;
    state.threads.push({
      ...parent,
      id: ThreadId.make(id),
      ...overrides,
      lineage: {
        ...parent.lineage,
        parentThreadId: parent.id,
        relationshipToParent: "fork",
      },
    });
  }

  it("a failed fork delete prevents force worktree removal", async () => {
    state.scopes
      .get(secondary)!
      .add(AuthOrchestrationOperateScope)
      .add(AuthSourceControlWriteScope);
    state.threads[0]!.worktreePath = "/worktrees/thread";
    addFork("fork");
    state.failThreadIds.add("fork");

    const result = await useThreadActions().deleteThread(target);

    expect(result._tag).toBe("Failure");
    if (result._tag !== "Failure") throw new Error("expected a failed cascade delete");
    expect(squashAtomCommandFailure(result)).toBeInstanceOf(ThreadCascadeDeletePartialError);
    const actions = state.requests.map((request) => request.action);
    expect(actions).toEqual(["stopSession", "delete", "delete"]);
    expect(actions).not.toContain("removeWorktree");
    expect(actions).not.toContain("refreshStatus");
    // Only the cascade confirmation; the worktree prompt never runs.
    expect(state.confirm).toHaveBeenCalledOnce();
    expect(state.confirm.mock.calls[0]?.[0]).toContain("fork");
  });

  it("a running fork blocks archiving the parent with zero writes", async () => {
    state.scopes.get(secondary)!.add(AuthOrchestrationOperateScope);
    addFork("fork", { runtime: { status: "running", activeRunId: "run" } });

    const result = await useThreadActions().archiveThread(target);

    expect(result._tag).toBe("Failure");
    expect(state.requests).toEqual([]);
    expect(state.confirm).not.toHaveBeenCalled();
  });

  it("deletes only the fork ids that were confirmed", async () => {
    state.scopes.get(secondary)!.add(AuthOrchestrationOperateScope);
    addFork("fork-a");
    addFork("fork-b");

    const result = await useThreadActions().deleteThread(target, {
      confirmedForkIds: new Set([
        scopedThreadKey({ environmentId: secondary, threadId: ThreadId.make("fork-a") }),
      ]),
      skipForkConfirmation: true,
    });

    expect(result._tag).toBe("Success");
    expect(
      state.requests
        .filter((request) => request.action === "delete")
        .map((request) => request.input.threadId),
    ).toEqual([target.threadId, "fork-a"]);
    expect(state.threads.map((thread) => thread.id)).toContain("fork-b");
    expect(state.confirm).not.toHaveBeenCalled();
  });

  it("does not delete a fork that appeared after an empty confirmation", async () => {
    state.scopes.get(secondary)!.add(AuthOrchestrationOperateScope);
    addFork("late-fork");

    const result = await useThreadActions().deleteThread(target, {
      confirmedForkIds: new Set(),
      skipForkConfirmation: true,
    });

    expect(result._tag).toBe("Success");
    expect(
      state.requests
        .filter((request) => request.action === "delete")
        .map((request) => request.input.threadId),
    ).toEqual([target.threadId]);
    expect(state.threads.map((thread) => thread.id)).toContain("late-fork");
  });

  it("fails closed when the live thread family cannot be loaded", async () => {
    state.serverConfig.shellThreadFamilies = true;
    state.familyLookupFails = true;
    state.scopes.get(secondary)!.add(AuthOrchestrationOperateScope);

    const result = await useThreadActions().deleteThread(target);

    expect(result._tag).toBe("Failure");
    expect(state.requests).toEqual([]);
    expect(state.localEffects).toEqual([]);
  });

  it("rechecks worktree occupants after the confirmation keeps a newly attached thread safe", async () => {
    state.scopes
      .get(secondary)!
      .add(AuthOrchestrationOperateScope)
      .add(AuthSourceControlWriteScope);
    state.serverConfig.shellThreadFamilies = true;
    state.threads[0]!.worktreePath = "/worktrees/thread";
    const confirmation = deferred<boolean>();
    state.confirm.mockReturnValue(confirmation.promise);

    const deleting = useThreadActions().deleteThread(target);
    await vi.waitFor(() => expect(state.confirm).toHaveBeenCalledOnce());
    // The dialog is open when another thread attaches to the same worktree.
    state.worktreeThreadIds = [ThreadId.make("late-occupant")];
    confirmation.resolve(true);

    expect((await deleting)._tag).toBe("Success");
    const actions = state.requests.map((request) => request.action);
    expect(actions).toEqual(["stopSession", "delete"]);
    expect(actions).not.toContain("removeWorktree");
  });

  it("rechecks live shell occupants after the confirmation, not only the server list", async () => {
    state.scopes
      .get(secondary)!
      .add(AuthOrchestrationOperateScope)
      .add(AuthSourceControlWriteScope);
    state.serverConfig.shellThreadFamilies = false;
    state.threads[0]!.worktreePath = "/worktrees/thread";
    const baseThread = state.threads[0]!;
    const confirmation = deferred<boolean>();
    state.confirm.mockReturnValue(confirmation.promise);

    const deleting = useThreadActions().deleteThread(target);
    await vi.waitFor(() => expect(state.confirm).toHaveBeenCalledOnce());
    state.threads.push({
      ...baseThread,
      id: ThreadId.make("late-shell"),
      worktreePath: "/worktrees/thread",
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: ThreadId.make("late-shell"),
      },
    });
    confirmation.resolve(true);

    expect((await deleting)._tag).toBe("Success");
    expect(state.requests.map((request) => request.action)).not.toContain("removeWorktree");
  });

  it("normalizes a trailing slash before force-removing another thread's worktree", async () => {
    state.scopes
      .get(secondary)!
      .add(AuthOrchestrationOperateScope)
      .add(AuthSourceControlWriteScope);
    state.serverConfig.shellThreadFamilies = false;
    state.threads[0]!.worktreePath = "/worktrees/thread";
    const baseThread = state.threads[0]!;
    const confirmation = deferred<boolean>();
    state.confirm.mockReturnValue(confirmation.promise);

    const deleting = useThreadActions().deleteThread(target);
    await vi.waitFor(() => expect(state.confirm).toHaveBeenCalledOnce());
    state.threads.push({
      ...baseThread,
      id: ThreadId.make("late-shell"),
      worktreePath: "/worktrees/thread/",
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: ThreadId.make("late-shell"),
      },
    });
    confirmation.resolve(true);

    expect((await deleting)._tag).toBe("Success");
    expect(state.requests.map((request) => request.action)).not.toContain("removeWorktree");
  });

  it("keeps the worktree when the post-confirmation occupant query fails", async () => {
    state.scopes
      .get(secondary)!
      .add(AuthOrchestrationOperateScope)
      .add(AuthSourceControlWriteScope);
    state.serverConfig.shellThreadFamilies = true;
    state.threads[0]!.worktreePath = "/worktrees/thread";
    const confirmation = deferred<boolean>();
    state.confirm.mockReturnValue(confirmation.promise);

    const deleting = useThreadActions().deleteThread(target);
    await vi.waitFor(() => expect(state.confirm).toHaveBeenCalledOnce());
    state.worktreeLookupFails = true;
    confirmation.resolve(true);

    expect((await deleting)._tag).toBe("Success");
    expect(state.requests.map((request) => request.action)).not.toContain("removeWorktree");
  });

  it("lets a fresh running family row block archiving over a stale idle shell", async () => {
    state.scopes.get(secondary)!.add(AuthOrchestrationOperateScope);
    state.serverConfig.shellThreadFamilies = true;
    addFork("fork", { runtime: { status: "idle" } });
    state.familyThreads = [
      {
        id: ThreadId.make("fork"),
        title: "Fork",
        status: "running",
        activeRunId: "run",
        lineage: { parentThreadId: target.threadId, relationshipToParent: "fork" },
      },
    ];

    const result = await useThreadActions().archiveThread(target);

    expect(result._tag).toBe("Failure");
    expect(state.requests).toEqual([]);
    expect(state.confirm).not.toHaveBeenCalled();
  });

  it("checks the authoritative root runtime even with no forks and no confirmation", async () => {
    state.scopes.get(secondary)!.add(AuthOrchestrationOperateScope);
    state.serverConfig.shellThreadFamilies = true;
    state.familyThreads = [
      {
        id: target.threadId,
        title: "Thread",
        status: "running",
        activeRunId: "run",
        lineage: { parentThreadId: null, relationshipToParent: null },
      },
    ];

    const result = await useThreadActions().archiveThread(target);

    expect(result._tag).toBe("Failure");
    expect(state.requests).toEqual([]);
    expect(state.confirm).not.toHaveBeenCalled();
  });

  it("rechecks a fork that starts running while the archive dialog is open", async () => {
    state.scopes.get(secondary)!.add(AuthOrchestrationOperateScope);
    state.serverConfig.shellThreadFamilies = true;
    addFork("fork", { runtime: { status: "idle" } });
    state.familyThreads = [
      {
        id: ThreadId.make("fork"),
        title: "Fork",
        status: "idle",
        lineage: { parentThreadId: target.threadId, relationshipToParent: "fork" },
      },
    ];
    const confirmation = deferred<boolean>();
    state.confirm.mockReturnValue(confirmation.promise);

    const archiving = useThreadActions().archiveThread(target);
    await vi.waitFor(() => expect(state.confirm).toHaveBeenCalledOnce());
    state.familyThreads[0]!.status = "running";
    state.familyThreads[0]!.activeRunId = "run";
    confirmation.resolve(true);

    expect((await archiving)._tag).toBe("Failure");
    expect(state.requests).toEqual([]);
  });

  it("bridges an archived intermediate fork to a live grandchild", async () => {
    state.scopes.get(secondary)!.add(AuthOrchestrationOperateScope);
    state.serverConfig.shellThreadFamilies = true;
    state.archivedLoaded = true;
    state.archivedThreads = [
      {
        id: ThreadId.make("middle"),
        title: "Middle fork",
        archivedAt: "2026-03-09T10:11:00.000Z",
        lineage: {
          parentThreadId: target.threadId,
          relationshipToParent: "fork",
          rootThreadId: target.threadId,
        },
      },
    ];
    // The stock family RPC omits archived rows, so only the grandchild is here.
    state.familyThreads = [
      {
        id: ThreadId.make("grandchild"),
        title: "Live grandchild",
        status: "idle",
        lineage: { parentThreadId: ThreadId.make("middle"), relationshipToParent: "fork" },
      },
    ];

    expect((await useThreadActions().deleteThread(target))._tag).toBe("Success");
    expect(
      state.requests
        .filter((request) => request.action === "delete")
        .map((request) => request.input.threadId),
    ).toEqual([target.threadId, "middle", "grandchild"]);
  });

  it("loads a cold archived-threads cache before discovering a live grandchild", async () => {
    state.scopes.get(secondary)!.add(AuthOrchestrationOperateScope);
    state.serverConfig.shellThreadFamilies = true;
    state.archivedLoaded = false;
    state.archivedThreads = [
      {
        id: ThreadId.make("middle"),
        title: "Middle fork",
        archivedAt: "2026-03-09T10:11:00.000Z",
        lineage: {
          parentThreadId: target.threadId,
          relationshipToParent: "fork",
          rootThreadId: target.threadId,
        },
      },
    ];
    state.familyThreads = [
      {
        id: ThreadId.make("grandchild"),
        title: "Live grandchild",
        status: "idle",
        lineage: { parentThreadId: ThreadId.make("middle"), relationshipToParent: "fork" },
      },
    ];

    expect((await useThreadActions().deleteThread(target))._tag).toBe("Success");
    expect(state.archivedLoadCalls).toBe(1);
    expect(
      state.requests
        .filter((request) => request.action === "delete")
        .map((request) => request.input.threadId),
    ).toEqual([target.threadId, "middle", "grandchild"]);
  });

  it("fails closed when a cold archived-threads cache cannot load", async () => {
    state.scopes.get(secondary)!.add(AuthOrchestrationOperateScope);
    state.serverConfig.shellThreadFamilies = true;
    state.archivedLoadFails = true;

    const result = await useThreadActions().deleteThread(target);

    expect(result._tag).toBe("Failure");
    expect(state.archivedLoadCalls).toBe(1);
    expect(state.requests).toEqual([]);
  });

  it("reports deleted forks so a bulk batch never deletes one twice", async () => {
    state.scopes.get(secondary)!.add(AuthOrchestrationOperateScope);
    addFork("fork");
    const forkRef = scopeThreadRef(secondary, ThreadId.make("fork"));
    const reported = new Set<string>();

    expect(
      (
        await useThreadActions().deleteThread(target, {
          confirmedForkIds: new Set([scopedThreadKey(forkRef)]),
          skipForkConfirmation: true,
          onDeletedThreadIds: (threadIds) => {
            for (const threadId of threadIds) reported.add(threadId);
          },
        })
      )._tag,
    ).toBe("Success");
    expect([...reported]).toEqual([target.threadId, "fork"]);

    // A later root receives the fork in its already-deleted set and skips it.
    state.requests = [];
    const otherRoot = { environmentId: secondary, threadId: ThreadId.make("other-root") };
    state.threads.push({
      ...state.threads[0]!,
      id: otherRoot.threadId,
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: otherRoot.threadId,
      },
    });
    expect(
      (
        await useThreadActions().deleteThread(otherRoot, {
          deletedThreadKeys: new Set([scopedThreadKey(forkRef)]),
          confirmedForkIds: new Set([scopedThreadKey(forkRef)]),
          skipForkConfirmation: true,
        })
      )._tag,
    ).toBe("Success");
    expect(
      state.requests
        .filter((request) => request.action === "delete")
        .map((request) => request.input.threadId),
    ).toEqual([otherRoot.threadId]);
  });
});
