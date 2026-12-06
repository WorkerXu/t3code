import "~/index.css";
import { RegistryContext } from "@effect/atom-react";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  type ProjectTrackedFolder,
  type WorkspaceFolderState,
  type WorkspaceScannedFolder,
} from "@t3tools/contracts";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import type { SidebarProjectGroupMember } from "../../sidebarProjectGrouping";

interface ListedFolder extends ProjectTrackedFolder {
  readonly state?: WorkspaceFolderState;
}

const mockState = vi.hoisted(() => ({
  localEnvId: "env-local" as EnvironmentId,
  listedFolders: [] as ListedFolder[],
  scannedFolders: [] as WorkspaceScannedFolder[],
  updateProject: vi.fn<
    (request: {
      environmentId: EnvironmentId;
      input: {
        projectId: ProjectId;
        trackFolders?: ReadonlyArray<{ path: string; name: string }>;
        untrackFolders?: ReadonlyArray<string>;
      };
    }) => Promise<AsyncResult.Success<void> | AsyncResult.Failure<void, Error>>
  >(),
  refreshList: vi.fn(),
  refreshScan: vi.fn(),
}));

vi.mock(import("~/state/primaryEnvironment"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    localEnvironmentIdAtom: Atom.make<EnvironmentId | null>(mockState.localEnvId),
  };
});

vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: (() => ({
    environments: [
      {
        environmentId: mockState.localEnvId,
        label: "Local",
        connection: { phase: "connected" },
        serverConfig: {
          keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
          settings: DEFAULT_SERVER_SETTINGS,
          environment: {
            platform: { os: "linux", machine: "server" },
            capabilities: { projectOrganization: true },
          },
        },
      },
    ],
  })) as never,
  usePrimaryEnvironmentId: () => mockState.localEnvId,
  usePrimaryEnvironment: (() => ({
    environmentId: mockState.localEnvId,
    label: "Local",
  })) as never,
}));

vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: () => true,
  useEnvironmentScope: () => true,
  useEnvironmentsWithScope: () => new Set([mockState.localEnvId]),
}));

vi.mock(import("~/state/filesystem"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useFilesystemReadAccess: (() => ({ canReadFiles: true, reason: null })) as never,
    filesystemEnvironment: {
      ...actual.filesystemEnvironment,
      listFolders: (() => ({ kind: "listFolders" })) as never,
      scanFolders: (() => ({ kind: "scanFolders" })) as never,
    },
  };
});

vi.mock(import("~/state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((query: { kind: "listFolders" | "scanFolders" } | null) => {
    if (query?.kind === "listFolders") {
      return {
        data: { folders: mockState.listedFolders },
        isPending: false,
        error: null,
        refresh: mockState.refreshList,
      };
    }
    if (query?.kind === "scanFolders") {
      return {
        data: { folders: mockState.scannedFolders, isGitRepository: false },
        isPending: false,
        error: null,
        refresh: mockState.refreshScan,
      };
    }
    return { data: undefined, isPending: false, error: null, refresh: vi.fn() };
  }) as never,
}));

vi.mock(import("~/state/use-orchestration-command"), async (original) => ({
  ...(await original()),
  useOrchestrationCommand: (() => mockState.updateProject) as never,
}));

vi.mock(import("~/custom/hindsight-project/api"), async (original) => ({
  ...(await original()),
  notifyProjectMemoryChanged: vi.fn(),
}));

import { ProjectRepositoriesSettings } from "../../components/settings/ProjectRepositoriesSettings";

function makeFolder(
  name: string,
  options: { readonly discovered?: boolean; readonly state?: WorkspaceFolderState } = {},
): ListedFolder {
  return {
    name,
    path: `/home/ubuntu/agent/${name}`,
    discovered: options.discovered ?? true,
    state: options.state ?? "git",
  };
}

function makeMember(
  id: string,
  workspaceRoot = "/home/ubuntu/agent",
  trackedFolders: ReadonlyArray<ProjectTrackedFolder> = [],
): SidebarProjectGroupMember {
  return {
    id: ProjectId.make(id),
    environmentId: EnvironmentId.make("env-local"),
    physicalProjectKey: `env-local:${workspaceRoot}`,
    environmentLabel: "Local",
    title: "主工作区",
    workspaceRoot,
    trackedFolders,
    defaultModelSelection: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
  };
}

describe("ProjectRepositoriesSettings folder overflow collapse (mocked queries)", () => {
  it("renders all folders without a toggle when count is within the default limit (<= 3)", async () => {
    vi.clearAllMocks();
    mockState.listedFolders = [makeFolder("alpha"), makeFolder("beta"), makeFolder("gamma")];
    mockState.scannedFolders = [];

    const registry = AtomRegistry.make();
    using _registry = { [Symbol.dispose]: () => registry.dispose() };

    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <ProjectRepositoriesSettings members={[makeMember("p-small")]} />
      </RegistryContext.Provider>,
    );

    await expect.element(screen.getByRole("heading", { name: /^alpha/ })).toBeVisible();
    await expect.element(screen.getByRole("heading", { name: /^beta/ })).toBeVisible();
    await expect.element(screen.getByRole("heading", { name: /^gamma/ })).toBeVisible();
    expect(screen.container.querySelector("[data-project-folders-count]")?.textContent).toBe("3");
    expect(screen.container.querySelector("[data-project-folders-toggle]")).toBeNull();
  });

  it("collapses to 3 folders by default when more than 3 exist, expands/collapses on click, and resets on project switch", async () => {
    vi.clearAllMocks();
    const sevenFolders = [
      makeFolder("Luxury"),
      makeFolder("codexhost-workbench"),
      makeFolder("luxury_flutter"),
      makeFolder("saas-bff"),
      makeFolder("service.merchant"),
      makeFolder("service.stock.java"),
      makeFolder("t3code"),
    ];
    mockState.listedFolders = sevenFolders;
    mockState.scannedFolders = [];

    const registry = AtomRegistry.make();
    using _registry = { [Symbol.dispose]: () => registry.dispose() };

    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <ProjectRepositoriesSettings members={[makeMember("p-main", "/home/ubuntu/agent")]} />
      </RegistryContext.Provider>,
    );

    expect(screen.container.querySelector("[data-project-folders-count]")?.textContent).toBe("7");

    await expect.element(screen.getByRole("heading", { name: /^Luxury/ })).toBeVisible();
    await expect
      .element(screen.getByRole("heading", { name: /^codexhost-workbench/ }))
      .toBeVisible();
    await expect.element(screen.getByRole("heading", { name: /^luxury_flutter/ })).toBeVisible();
    expect(screen.container.textContent).not.toContain("saas-bff");
    expect(screen.container.textContent).not.toContain("t3code");

    const expandButton = screen.getByRole("button", { name: "展开其余 4 项" });
    await expect.element(expandButton).toBeVisible();
    await expect.element(expandButton).toHaveAttribute("aria-expanded", "false");

    const listEl = screen.container.querySelector("[data-project-folders-list]");
    expect(listEl?.id).toBeTruthy();
    await expect.element(expandButton).toHaveAttribute("aria-controls", listEl!.id);

    await userEvent.click(expandButton);

    await expect.element(screen.getByRole("heading", { name: /^saas-bff/ })).toBeVisible();
    await expect.element(screen.getByRole("heading", { name: /^service\.merchant/ })).toBeVisible();
    await expect
      .element(screen.getByRole("heading", { name: /^service\.stock\.java/ }))
      .toBeVisible();
    await expect.element(screen.getByRole("heading", { name: /^t3code/ })).toBeVisible();

    const collapseButton = screen.getByRole("button", { name: "收起" });
    await expect.element(collapseButton).toBeVisible();
    await expect.element(collapseButton).toHaveAttribute("aria-expanded", "true");

    // Switching projects resets to collapsed state
    await screen.rerender(
      <RegistryContext.Provider value={registry}>
        <ProjectRepositoriesSettings members={[makeMember("p-other", "/home/ubuntu/other")]} />
      </RegistryContext.Provider>,
    );

    await expect.element(screen.getByRole("button", { name: "展开其余 4 项" })).toBeVisible();
    expect(screen.container.textContent).not.toContain("t3code");

    // Expanding and collapsing manually works cleanly
    await userEvent.click(screen.getByRole("button", { name: "展开其余 4 项" }));
    await expect.element(screen.getByRole("heading", { name: /^t3code/ })).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "收起" }));
    await expect.element(screen.getByRole("button", { name: "展开其余 4 项" })).toBeVisible();
    expect(screen.container.textContent).not.toContain("t3code");
  });

  it("auto-expands when adding a suggested folder past 3 and hides toggle when removing back to 3", async () => {
    vi.clearAllMocks();
    mockState.listedFolders = [
      makeFolder("repo-1", { discovered: false }),
      makeFolder("repo-2", { discovered: false }),
      makeFolder("repo-3", { discovered: false }),
    ];
    mockState.scannedFolders = [
      {
        name: "repo-4",
        path: "/home/ubuntu/agent/repo-4",
        isGitRepository: true,
        source: "code-workspace",
      },
    ];
    mockState.updateProject.mockImplementation(async ({ input }) => {
      if (input.trackFolders) {
        mockState.listedFolders = [
          ...mockState.listedFolders,
          ...input.trackFolders.map((folder) => makeFolder(folder.name, { discovered: false })),
        ];
      }
      if (input.untrackFolders) {
        const removed = new Set(input.untrackFolders);
        mockState.listedFolders = mockState.listedFolders.filter(
          (folder) => !removed.has(folder.path),
        );
      }
      return AsyncResult.success(undefined);
    });

    const registry = AtomRegistry.make();
    using _registry = { [Symbol.dispose]: () => registry.dispose() };

    const member = makeMember("p-dynamic");
    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <ProjectRepositoriesSettings members={[member]} />
      </RegistryContext.Provider>,
    );

    expect(screen.container.querySelector("[data-project-folders-toggle]")).toBeNull();
    await userEvent.click(page.getByRole("button", { name: "Add repo-4 to the project" }));

    await screen.rerender(
      <RegistryContext.Provider value={registry}>
        <ProjectRepositoriesSettings members={[member]} />
      </RegistryContext.Provider>,
    );

    await expect.element(screen.getByRole("heading", { name: /^repo-4/ })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "收起" })).toBeVisible();

    await userEvent.click(page.getByRole("button", { name: "Remove repo-4 from the project" }));
    await screen.rerender(
      <RegistryContext.Provider value={registry}>
        <ProjectRepositoriesSettings members={[member]} />
      </RegistryContext.Provider>,
    );

    expect(screen.container.querySelector("[data-project-folders-toggle]")).toBeNull();
    expect(screen.container.querySelector("[data-project-folders-count]")?.textContent).toBe("3");
  });
});
