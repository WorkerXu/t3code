import "~/index.css";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  ProjectId,
  ThreadId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { useHandleNewThread } from "../../hooks/useHandleNewThread";
import { useNowMinute } from "../../hooks/useNowMinute";
import { __setClientSettingsForTests, getClientSettings } from "../../hooks/useSettings";
import { useThreadRouteTarget } from "../../hooks/useThreadRouteTarget";
import { useProjects, useQuietThreadShells, useServerConfigs } from "../../state/entities";
import { useEnvironmentIdentities } from "../../state/environments";
import { makeThreadFixture } from "../../test-fixtures";
import type { Project } from "../../types";
import Sidebar from "../../components/Sidebar";
import { SidebarProvider } from "../../components/ui/sidebar";
import { DISPATCHED_SHELF_EXPANDED_KEY } from "./dispatchedSidebar";

vi.mock("../../state/entities", { spy: true });
vi.mock("../../state/environments", { spy: true });
vi.mock("../../hooks/useHandleNewThread", { spy: true });
vi.mock("../../hooks/useNowMinute", { spy: true });
vi.mock("../../hooks/useThreadRouteTarget", { spy: true });
vi.mock("../../state/session", { spy: true });
vi.mock("../../state/use-orchestration-command", { spy: true });
vi.mock("../../localApi", { spy: true });
vi.mock("../../state/terminalSessions", { spy: true });
vi.mock(import("../../state/server"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig } = await import("@t3tools/shared/keybindings");
  const keybindings = compileResolvedKeybindingsConfig([]);
  return { ...(await original()), primaryServerKeybindingsAtom: Atom.make(keybindings) };
});
vi.mock("../../commandPaletteBus", () => ({
  openCommandPalette: vi.fn(),
  isCommandPaletteOpen: () => false,
}));
vi.mock("../../components/sidebar/SidebarChrome", () => ({
  SidebarChromeHeader: () => null,
  SidebarChromeFooter: () => null,
}));

const localEnv = EnvironmentId.make("local");
const remoteEnv = EnvironmentId.make("colab");
const projectId = ProjectId.make("proj-1");

function makeProject(environmentId: EnvironmentId): Project {
  return {
    id: projectId,
    environmentId,
    title: "Workbench",
    workspaceRoot: "/projects/workbench",
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-12-09T00:00:00.000Z",
    updatedAt: "2026-12-09T00:00:00.000Z",
    scripts: [],
  };
}

function makeSidebarThread(
  id: string,
  title: string,
  options: {
    readonly environmentId?: EnvironmentId;
    readonly createdBy?: "user" | "agent";
    readonly creationSource?: "web" | "mcp" | "server";
    readonly delegatedFrom?: {
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly title: string;
    } | null;
    readonly running?: boolean;
    readonly settled?: boolean;
    readonly updatedAt?: string;
  } = {},
): EnvironmentThreadShell {
  const base = makeThreadFixture({
    environmentId: options.environmentId ?? localEnv,
    id: ThreadId.make(id),
    projectId,
    title,
    createdAt: options.updatedAt ?? "2026-12-09T08:00:00.000Z",
    updatedAt: options.updatedAt ?? "2026-12-09T08:00:00.000Z",
    settledOverride: options.settled ? "settled" : null,
    settledAt: options.settled ? "2026-12-09T08:00:00.000Z" : null,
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
          updatedAt: "2026-12-09T08:00:00.000Z",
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

function setupMocks(
  threads: ReadonlyArray<EnvironmentThreadShell>,
  routeThreadRef: ScopedThreadRef | null = null,
) {
  localStorage.removeItem(DISPATCHED_SHELF_EXPANDED_KEY);
  vi.mocked(useNowMinute).mockReturnValue("2026-12-09T09:00");
  vi.mocked(useProjects).mockReturnValue([makeProject(localEnv), makeProject(remoteEnv)]);
  vi.mocked(useQuietThreadShells).mockReturnValue(threads as EnvironmentThreadShell[]);
  vi.mocked(useServerConfigs).mockReturnValue(
    new Map([
      [localEnv, { environment: { environmentId: localEnv } } as never],
      [remoteEnv, { environment: { environmentId: remoteEnv } } as never],
    ]),
  );
  vi.mocked(useEnvironmentIdentities).mockReturnValue([
    { environmentId: localEnv, label: "Local" } as never,
    { environmentId: remoteEnv, label: "Colab" } as never,
  ]);
  vi.mocked(useThreadRouteTarget).mockReturnValue(
    routeThreadRef ? { kind: "server", threadRef: routeThreadRef } : null,
  );
  vi.mocked(useHandleNewThread).mockReturnValue({
    activeDraftThread: null,
    activeThread: null,
    defaultProjectRef: null,
    defaultProjectFallbackReady: true,
    handleNewThread: vi.fn(),
    routeDraftId: null,
    routeThreadRef,
  });
}

describe("Sidebar dispatched shelf", () => {
  it("groups idle local and remote dispatched threads into collapsible 已分派 while keeping working and settled shelves intact", async () => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      boringSidebarEnabled: false,
      sidebarWorkingShelfEnabled: true,
    });

    const regular = makeSidebarThread("regular", "User task", {
      updatedAt: "2026-12-09T08:05:00.000Z",
    });
    const workingDispatched = makeSidebarThread("disp-working", "Working agent job", {
      createdBy: "agent",
      creationSource: "mcp",
      running: true,
      updatedAt: "2026-12-09T08:04:00.000Z",
    });
    const localDispatched = makeSidebarThread("disp-local", "Local launched job", {
      createdBy: "agent",
      creationSource: "mcp",
      updatedAt: "2026-12-09T08:03:00.000Z",
    });
    const remoteDispatched = makeSidebarThread("disp-remote", "Colab launched job", {
      environmentId: remoteEnv,
      createdBy: "agent",
      creationSource: "mcp",
      delegatedFrom: {
        environmentId: localEnv,
        threadId: ThreadId.make("regular"),
        title: "User task",
      },
      updatedAt: "2026-12-09T08:02:00.000Z",
    });
    const settledDispatched = makeSidebarThread("disp-settled", "Settled agent job", {
      createdBy: "agent",
      creationSource: "mcp",
      settled: true,
      updatedAt: "2026-12-09T08:01:00.000Z",
    });

    setupMocks([regular, workingDispatched, localDispatched, remoteDispatched, settledDispatched]);

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

    // Regular active thread is visible in main active list.
    await expect.element(screen.getByText("User task")).toBeVisible();

    // Working shelf holds the running dispatched thread (count 1).
    const workingToggle = screen.getByTestId("sidebar-working-shelf-toggle");
    await expect.element(workingToggle).toBeVisible();
    await expect.element(workingToggle).toHaveTextContent("Working1");

    // Dispatched shelf is collapsed by default with label 已分派 and count 2.
    const dispatchedToggle = screen.getByTestId("sidebar-dispatched-shelf-toggle");
    await expect.element(dispatchedToggle).toBeVisible();
    await expect.element(dispatchedToggle).toHaveTextContent("已分派2");
    await expect.element(screen.getByText("Local launched job")).not.toBeInTheDocument();
    await expect.element(screen.getByText("Colab launched job")).not.toBeInTheDocument();

    // Settled shelf holds the settled dispatched thread (count 1).
    const settledToggle = screen.getByTestId("sidebar-settled-shelf-toggle");
    await expect.element(settledToggle).toHaveTextContent("Settled1");

    // Expanding 已分派 reveals both local and remote dispatched threads.
    await userEvent.click(dispatchedToggle);
    await expect.element(screen.getByText("Local launched job")).toBeVisible();
    await expect.element(screen.getByText("Colab launched job")).toBeVisible();
    await expect.element(screen.getByText("Working agent job")).not.toBeInTheDocument();
    await expect.element(screen.getByText("Settled agent job")).not.toBeInTheDocument();

    // Collapsing hides them again.
    await userEvent.click(dispatchedToggle);
    await expect.element(screen.getByText("Local launched job")).not.toBeInTheDocument();
    await expect.element(screen.getByText("Colab launched job")).not.toBeInTheDocument();
  });

  it("reveals only the active route dispatched thread while collapsed and keeps dispatched threads out of boring folders", async () => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      boringSidebarEnabled: true,
    });

    const regular = makeSidebarThread("regular", "Folder task");
    const openDispatched = makeSidebarThread("disp-open", "Open dispatched task", {
      createdBy: "agent",
      creationSource: "mcp",
    });
    const otherDispatched = makeSidebarThread("disp-other", "Other dispatched task", {
      createdBy: "agent",
      creationSource: "mcp",
    });

    setupMocks(
      [regular, openDispatched, otherDispatched],
      scopeThreadRef(openDispatched.environmentId, openDispatched.id),
    );

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

    const dispatchedToggle = screen.getByTestId("sidebar-dispatched-shelf-toggle");
    await expect.element(dispatchedToggle).toBeVisible();
    await expect.element(dispatchedToggle).toHaveTextContent("已分派2");

    // Collapsed shelf still reveals the open route thread, and hides the other dispatched thread.
    await expect.element(screen.getByText("Open dispatched task")).toBeVisible();
    await expect.element(screen.getByText("Other dispatched task")).not.toBeInTheDocument();
    // Open dispatched thread appears once (not duplicated inside the project folder).
    expect(document.querySelectorAll("li[data-thread-item]").length).toBeLessThanOrEqual(2);
  });
});
