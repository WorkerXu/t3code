import "~/index.css";

import { RegistryContext } from "@effect/atom-react";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  McpServerName,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type OrchestrationV2ThreadProjection,
  type ServerSettings,
  type ThreadToolOverrides,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { ToastProvider } from "../../components/ui/toast";
import { DraftId } from "../../composerDraftStore";
import { makeThreadProjectionFixture } from "../../test-fixtures";

const envId = EnvironmentId.make("env-1");
const projectId = ProjectId.make("proj-1");
const threadA = ThreadId.make("thread-a");
const threadB = ThreadId.make("thread-b");

type SetOverridesRequest = {
  readonly environmentId: EnvironmentId;
  readonly input: {
    readonly threadId: ThreadId;
    readonly toolOverrides: ThreadToolOverrides;
  };
};

const mocks = vi.hoisted(() => ({
  settingsAtom: null as Atom.Writable<ServerSettings | null> | null,
  projectionByThread: new Map<string, OrchestrationV2ThreadProjection | null>(),
  shellPendingBgByThread: new Map<string, ReadonlyArray<{ taskId: string; kind: string }>>(),
  canOperate: true,
  setToolOverrides:
    vi.fn<(req: SetOverridesRequest) => Promise<AsyncResult.AsyncResult<void, Error>>>(),
}));

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      settingsValueAtom: () => mocks.settingsAtom! as never,
    },
  };
});

vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useQuietThreadProjection: ((ref: { threadId: ThreadId } | null) => {
    if (ref === null) return null;
    const projection = mocks.projectionByThread.get(ref.threadId) ?? null;
    return projection === null ? null : { projection };
  }) as never,
  useQuietThreadShell: ((ref: { threadId: ThreadId } | null) => {
    if (ref === null) return null;
    const bg = mocks.shellPendingBgByThread.get(ref.threadId) ?? [];
    const projection = mocks.projectionByThread.get(ref.threadId) ?? null;
    return {
      runtime: null,
      pendingBackgroundTasks: bg,
      source: {
        archivedAt: projection?.thread.archivedAt ?? null,
        creationSource: projection?.thread.creationSource ?? "web",
        lineage: projection?.thread.lineage ?? {
          rootThreadId: ref.threadId,
          parentThreadId: null,
          relationshipToParent: null,
        },
        pendingBackgroundTasks: bg,
      },
    };
  }) as never,
}));

vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => mocks.canOperate,
}));

vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => mocks.setToolOverrides) as never,
}));

import { ThreadMcpSection } from "./ThreadMcpSection";

function makeMcpSettings(
  names: ReadonlyArray<{ name: string; enabled?: boolean }>,
): ServerSettings {
  return {
    ...DEFAULT_SERVER_SETTINGS,
    mcpGatewayEnabled: false,
    mcpServers: Object.fromEntries(
      names.map(({ name, enabled = true }) => [
        McpServerName.make(name),
        {
          enabled,
          transport: {
            type: "http" as const,
            url: `https://${name}.example/mcp`,
            headers: [],
          },
        },
      ]),
    ),
  };
}

function makeProjection(
  threadId: ThreadId,
  overrides: Partial<OrchestrationV2ThreadProjection> & {
    readonly toolOverrides?: ThreadToolOverrides | undefined;
    readonly archivedAt?: DateTime.Utc | null;
    readonly nativeSubagent?: boolean;
  } = {},
): OrchestrationV2ThreadProjection {
  const base = makeThreadProjectionFixture();
  return {
    ...base,
    ...overrides,
    thread: {
      ...base.thread,
      id: threadId,
      projectId,
      archivedAt: overrides.archivedAt ?? null,
      creationSource: overrides.nativeSubagent ? "provider" : "web",
      lineage: overrides.nativeSubagent
        ? { rootThreadId: threadA, parentThreadId: threadA, relationshipToParent: "subagent" }
        : { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
      ...(overrides.toolOverrides !== undefined ? { toolOverrides: overrides.toolOverrides } : {}),
    },
  };
}

function setup(settings: ServerSettings | null) {
  const registry = AtomRegistry.make();
  mocks.settingsAtom = Atom.make<ServerSettings | null>(settings);
  mocks.projectionByThread.clear();
  mocks.shellPendingBgByThread.clear();
  mocks.canOperate = true;
  mocks.setToolOverrides.mockReset();
  mocks.setToolOverrides.mockResolvedValue(AsyncResult.success(undefined));
  return {
    registry,
    [Symbol.dispose]() {
      mocks.projectionByThread.clear();
      mocks.shellPendingBgByThread.clear();
    },
  };
}

describe("ThreadMcpSection", () => {
  it("renders nothing when no global MCP servers are configured", async () => {
    using ctx = setup(makeMcpSettings([]));
    mocks.projectionByThread.set(threadA, makeProjection(threadA));
    await using _screen = await render(
      <RegistryContext.Provider value={ctx.registry}>
        <ThreadMcpSection environmentId={envId} threadId={threadA} projectId={projectId} />
      </RegistryContext.Provider>,
    );
    expect(document.querySelector('[data-thread-mcp-section="true"]')).toBeNull();
  });

  it("shows 2 rows by default in alphabetical order, expands/collapses per thread, and resets expansion on thread switch", async () => {
    using ctx = setup(
      makeMcpSettings([
        { name: "zeta", enabled: true },
        { name: "alpha", enabled: true },
        { name: "beta", enabled: false },
        { name: "gamma", enabled: true },
      ]),
    );
    mocks.projectionByThread.set(threadA, makeProjection(threadA));
    mocks.projectionByThread.set(threadB, makeProjection(threadB));

    await using screen = await render(
      <RegistryContext.Provider value={ctx.registry}>
        <div className="w-[280px]">
          <ThreadMcpSection environmentId={envId} threadId={threadA} projectId={projectId} />
        </div>
      </RegistryContext.Provider>,
    );

    expect(document.querySelector('[data-thread-mcp-count="true"]')?.textContent).toBe("3/4");
    expect(document.querySelector('[data-thread-mcp-hint="true"]')).toBeNull();
    const collapsedNames = [...document.querySelectorAll<HTMLElement>("[data-thread-mcp-row]")].map(
      (el) => el.dataset.threadMcpRow,
    );
    expect(collapsedNames).toEqual(["alpha", "beta"]);

    const toggleBtn = page.getByRole("button", { name: "展开其余 2 项" });
    await expect.element(toggleBtn).toHaveAttribute("aria-expanded", "false");
    await toggleBtn.click();

    await expect
      .element(page.getByRole("button", { name: "收起" }))
      .toHaveAttribute("aria-expanded", "true");
    const expandedNames = [...document.querySelectorAll<HTMLElement>("[data-thread-mcp-row]")].map(
      (el) => el.dataset.threadMcpRow,
    );
    expect(expandedNames).toEqual(["alpha", "beta", "gamma", "zeta"]);

    // Switching to another thread collapses back to 2 default rows.
    await screen.rerender(
      <RegistryContext.Provider value={ctx.registry}>
        <div className="w-[280px]">
          <ThreadMcpSection environmentId={envId} threadId={threadB} projectId={projectId} />
        </div>
      </RegistryContext.Provider>,
    );
    const afterSwitchNames = [
      ...document.querySelectorAll<HTMLElement>("[data-thread-mcp-row]"),
    ].map((el) => el.dataset.threadMcpRow);
    expect(afterSwitchNames).toEqual(["alpha", "beta"]);
  });

  it("serializes rapid double-toggles without clobbering and preserves skills and unlisted project overrides", async () => {
    using ctx = setup(
      makeMcpSettings([
        { name: "alpha", enabled: true },
        { name: "beta", enabled: true },
      ]),
    );
    mocks.projectionByThread.set(
      threadA,
      makeProjection(threadA, {
        toolOverrides: {
          mcpServers: { "project-only": false },
          skills: { "grill-me": false },
        },
      }),
    );

    let resolveFirst!: (value: AsyncResult.AsyncResult<void, Error>) => void;
    const firstPromise = new Promise<AsyncResult.AsyncResult<void, Error>>((resolve) => {
      resolveFirst = resolve;
    });
    mocks.setToolOverrides
      .mockImplementationOnce(() => firstPromise)
      .mockImplementationOnce(async () => AsyncResult.success(undefined));

    await using _screen = await render(
      <RegistryContext.Provider value={ctx.registry}>
        <ToastProvider timeout={0}>
          <ThreadMcpSection environmentId={envId} threadId={threadA} projectId={projectId} />
        </ToastProvider>
      </RegistryContext.Provider>,
    );

    const alphaSwitch = page.getByRole("switch", { name: "切换 alpha" });
    const betaSwitch = page.getByRole("switch", { name: "切换 beta" });

    // Rapid double toggle before the first RPC finishes.
    await alphaSwitch.click();
    await betaSwitch.click();

    await expect.element(alphaSwitch).toHaveAttribute("aria-checked", "false");
    await expect.element(betaSwitch).toHaveAttribute("aria-checked", "false");
    expect(mocks.setToolOverrides).toHaveBeenCalledTimes(1);
    expect(mocks.setToolOverrides.mock.calls[0]?.[0].input.toolOverrides).toEqual({
      mcpServers: { "project-only": false, alpha: false },
      skills: { "grill-me": false },
    });

    // Resolve first RPC -> second RPC runs with alpha preserved!
    resolveFirst(AsyncResult.success(undefined));
    await vi.waitFor(() => expect(mocks.setToolOverrides).toHaveBeenCalledTimes(2));
    expect(mocks.setToolOverrides.mock.calls[1]?.[0].input.toolOverrides).toEqual({
      mcpServers: { "project-only": false, alpha: false, beta: false },
      skills: { "grill-me": false },
    });

    // Single reset on alpha removes only alpha while preserving beta, project-only, and skills.
    await page.getByRole("button", { name: "恢复 alpha 为继承" }).click();
    await vi.waitFor(() => expect(mocks.setToolOverrides).toHaveBeenCalledTimes(3));
    expect(mocks.setToolOverrides.mock.calls[2]?.[0].input.toolOverrides).toEqual({
      mcpServers: { "project-only": false, beta: false },
      skills: { "grill-me": false },
    });

    // Reset-all clears listed global overrides while preserving project-only and skills.
    await page.getByRole("button", { name: "恢复全部为默认" }).click();
    await vi.waitFor(() => expect(mocks.setToolOverrides).toHaveBeenCalledTimes(4));
    expect(mocks.setToolOverrides.mock.calls[3]?.[0].input.toolOverrides).toEqual({
      mcpServers: { "project-only": false },
      skills: { "grill-me": false },
    });
  });

  it("shows error toast and reverts optimistic switch state when server rejects", async () => {
    using ctx = setup(makeMcpSettings([{ name: "alpha", enabled: true }]));
    mocks.projectionByThread.set(threadA, makeProjection(threadA));
    mocks.setToolOverrides.mockResolvedValueOnce(
      AsyncResult.failure(
        Cause.fail(new Error("Tools can change once the thread's current work finishes.")),
      ),
    );

    await using _screen = await render(
      <RegistryContext.Provider value={ctx.registry}>
        <ToastProvider timeout={0}>
          <ThreadMcpSection environmentId={envId} threadId={threadA} projectId={projectId} />
        </ToastProvider>
      </RegistryContext.Provider>,
    );

    const alphaSwitch = page.getByRole("switch", { name: "切换 alpha" });
    await expect.element(alphaSwitch).toHaveAttribute("aria-checked", "true");
    await alphaSwitch.click();

    await expect.element(page.getByText("无法更新 MCP 工具")).toBeVisible();
    await expect
      .element(page.getByText("Tools can change once the thread's current work finishes."))
      .toBeVisible();
    await expect.element(alphaSwitch).toHaveAttribute("aria-checked", "true");
  });

  it("disables toggles with badge and hint for busy, draft, archived, native-subagent, and pending-request states", async () => {
    using ctx = setup(makeMcpSettings([{ name: "alpha", enabled: true }]));

    // Draft
    await using screen = await render(
      <RegistryContext.Provider value={ctx.registry}>
        <ThreadMcpSection
          environmentId={envId}
          threadId={threadA}
          projectId={projectId}
          draftId={DraftId.make("draft-1")}
        />
      </RegistryContext.Provider>,
    );
    await expect.element(page.getByRole("switch", { name: "切换 alpha" })).toBeDisabled();
    expect(document.querySelector('[data-thread-mcp-readonly-badge="true"]')?.textContent).toBe(
      "草稿",
    );
    expect(document.querySelector('[data-thread-mcp-hint="true"]')?.textContent).toBe(
      "首条消息后可单独切换",
    );

    // Busy (active run)
    mocks.projectionByThread.set(
      threadA,
      makeProjection(threadA, {
        runs: [
          {
            id: RunId.make("run-1"),
            threadId: threadA,
            ordinal: 1,
            status: "running",
          } as unknown as OrchestrationV2ThreadProjection["runs"][number],
        ],
      }),
    );
    await screen.rerender(
      <RegistryContext.Provider value={ctx.registry}>
        <ThreadMcpSection environmentId={envId} threadId={threadA} projectId={projectId} />
      </RegistryContext.Provider>,
    );
    await expect.element(page.getByRole("switch", { name: "切换 alpha" })).toBeDisabled();
    expect(document.querySelector('[data-thread-mcp-readonly-badge="true"]')?.textContent).toBe(
      "运行中",
    );

    // Busy (pending runtimeRequest)
    mocks.projectionByThread.set(
      threadA,
      makeProjection(threadA, {
        runtimeRequests: [
          {
            id: RuntimeRequestId.make("req-1"),
            status: "pending",
          } as unknown as OrchestrationV2ThreadProjection["runtimeRequests"][number],
        ],
      }),
    );
    await screen.rerender(
      <RegistryContext.Provider value={ctx.registry}>
        <ThreadMcpSection environmentId={envId} threadId={threadA} projectId={projectId} />
      </RegistryContext.Provider>,
    );
    await expect.element(page.getByRole("switch", { name: "切换 alpha" })).toBeDisabled();
    expect(document.querySelector('[data-thread-mcp-readonly-badge="true"]')?.textContent).toBe(
      "运行中",
    );

    // Archived
    mocks.projectionByThread.set(
      threadA,
      makeProjection(threadA, { archivedAt: DateTime.makeUnsafe("2026-01-02T00:00:00.000Z") }),
    );
    await screen.rerender(
      <RegistryContext.Provider value={ctx.registry}>
        <ThreadMcpSection environmentId={envId} threadId={threadA} projectId={projectId} />
      </RegistryContext.Provider>,
    );
    await expect.element(page.getByRole("switch", { name: "切换 alpha" })).toBeDisabled();
    expect(document.querySelector('[data-thread-mcp-readonly-badge="true"]')?.textContent).toBe(
      "已归档",
    );

    // Native subagent
    mocks.projectionByThread.set(threadA, makeProjection(threadA, { nativeSubagent: true }));
    await screen.rerender(
      <RegistryContext.Provider value={ctx.registry}>
        <ThreadMcpSection environmentId={envId} threadId={threadA} projectId={projectId} />
      </RegistryContext.Provider>,
    );
    await expect.element(page.getByRole("switch", { name: "切换 alpha" })).toBeDisabled();
    expect(document.querySelector('[data-thread-mcp-readonly-badge="true"]')?.textContent).toBe(
      "只读",
    );
  });
});
