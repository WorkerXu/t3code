import "~/index.css";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import type { SidebarProjectGroupMember } from "../../sidebarProjectGrouping";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { notifyProjectMemoryChanged, type ProjectMemoryStatusData } from "./api";
import { ProjectHindsightMemorySettings } from "./ProjectHindsightMemorySettings";

const LOCAL_ENV_ID = EnvironmentId.make("env-local");
const REMOTE_ENV_ID = EnvironmentId.make("env-remote");

const envMockState = vi.hoisted(() => ({
  connectionPhase: "connected" as "connected" | "disconnected",
  canOperate: true,
}));

vi.mock(import("@effect/atom-react"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    useAtomValue: (atom: unknown) =>
      atom === localEnvironmentIdAtom
        ? (LOCAL_ENV_ID as never)
        : actual.useAtomValue(atom as never),
  };
});

vi.mock(import("../../state/environments"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironments: (() => ({
    environments: [
      {
        environmentId: LOCAL_ENV_ID,
        connection: { phase: envMockState.connectionPhase },
      },
      {
        environmentId: REMOTE_ENV_ID,
        connection: { phase: "connected" },
      },
    ],
  })) as never,
}));

vi.mock(import("../../state/session"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentScope: () => envMockState.canOperate,
}));

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeMember(
  trackedFolders: ReadonlyArray<{ readonly path: string; readonly name: string }> = [],
  environmentId: EnvironmentId = LOCAL_ENV_ID,
): SidebarProjectGroupMember {
  return {
    id: ProjectId.make("proj-1"),
    environmentId,
    physicalProjectKey: `${environmentId}:/work/suite`,
    name: "suite",
    workspaceRoot: "/work/suite",
    isScratch: false,
    trackedFolders,
  } as unknown as SidebarProjectGroupMember;
}

function makeStatus(overrides: Partial<ProjectMemoryStatusData> = {}): ProjectMemoryStatusData {
  return {
    workspaceRoot: "/work/suite",
    isScratch: false,
    bound: true,
    bankId: "coding-agent::suite",
    defaultBankId: "coding-agent::suite",
    worktreePath: "/home/test/.t3/worktrees/suite",
    worktreeMapped: true,
    retainTags: ["project:{gitProject}"],
    hasExternalFolders: false,
    externalFolderPaths: [],
    ...overrides,
  };
}

function stubHindsightFetch(
  initialStatus: ProjectMemoryStatusData,
  options: { readonly failRepoLabelsSync?: boolean } = {},
) {
  let currentStatus = initialStatus;
  const bindPayloads: Array<Record<string, unknown>> = [];
  const unbindPayloads: Array<Record<string, unknown>> = [];
  const syncRepoLabelsPayloads: Array<Record<string, unknown>> = [];

  const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
    const urlStr =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(urlStr, "http://127.0.0.1");
    const method = init?.method ?? "GET";
    const payload =
      typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};

    if (url.pathname === "/api/workbench/hindsight/project" && method === "GET") {
      return jsonResponse(currentStatus);
    }
    if (url.pathname === "/api/workbench/hindsight/project/bind" && method === "POST") {
      bindPayloads.push(payload);
      const nextBankId =
        typeof payload.bankId === "string" && payload.bankId.trim().length > 0
          ? payload.bankId.trim()
          : currentStatus.defaultBankId;
      currentStatus = {
        ...currentStatus,
        bound: true,
        bankId: nextBankId,
        worktreeMapped: true,
        retainTags: ["project:{gitProject}"],
      };
      return jsonResponse({ changed: true, skippedReason: null, status: currentStatus });
    }
    if (url.pathname === "/api/workbench/hindsight/project/unbind" && method === "POST") {
      unbindPayloads.push(payload);
      const removedBankId = currentStatus.bankId;
      currentStatus = {
        ...currentStatus,
        bound: false,
        bankId: null,
        worktreeMapped: false,
        retainTags: [],
      };
      return jsonResponse({ changed: true, removedBankId, status: currentStatus });
    }
    if (url.pathname === "/api/workbench/hindsight/project/sync-repo-labels" && method === "POST") {
      syncRepoLabelsPayloads.push(payload);
      if (options.failRepoLabelsSync) {
        return jsonResponse({ error: { code: "hindsight_unreachable", message: "offline" } }, 502);
      }
      return jsonResponse({
        ok: true,
        syncedBanks: [currentStatus.bankId ?? currentStatus.defaultBankId],
        skippedBanks: [],
        errors: [],
      });
    }
    return jsonResponse({ error: { code: "not_found", message: "not found" } }, 404);
  });

  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock);
  return {
    bindPayloads,
    unbindPayloads,
    syncRepoLabelsPayloads,
    [Symbol.dispose]() {
      spy.mockRestore();
    },
  };
}

describe("ProjectHindsightMemorySettings", () => {
  it("toggles unified project memory binding on and off without rendering custom pages", async () => {
    using env = stubHindsightFetch(
      makeStatus({
        bound: false,
        bankId: null,
        worktreeMapped: false,
        retainTags: [],
      }),
    );
    await using _screen = await render(<ProjectHindsightMemorySettings members={[makeMember()]} />);

    const toggle = page.getByRole("switch", { name: "启用统一项目记忆库" });
    await expect.element(toggle).toBeVisible();
    await expect.element(toggle).not.toBeChecked();
    await expect.element(page.getByText("记忆库名称")).not.toBeInTheDocument();
    await expect.element(page.getByText("自定义知识页")).not.toBeInTheDocument();

    await userEvent.click(toggle);
    await vi.waitFor(() => expect(env.bindPayloads).toHaveLength(1));
    await expect.element(toggle).toBeChecked();
    await expect.element(page.getByText("记忆库名称")).toBeVisible();
    await expect.element(page.getByText("自定义知识页")).not.toBeInTheDocument();

    await userEvent.click(toggle);
    await vi.waitFor(() => expect(env.unbindPayloads).toHaveLength(1));
    await expect.element(toggle).not.toBeChecked();
    await expect.element(page.getByText("记忆库名称")).not.toBeInTheDocument();
    expect(env.syncRepoLabelsPayloads).toHaveLength(0);
  });

  it("edits and saves the memory bank name", async () => {
    using env = stubHindsightFetch(makeStatus());
    await using _screen = await render(<ProjectHindsightMemorySettings members={[makeMember()]} />);

    const bankInput = page.getByRole("textbox").first();
    const saveButton = page.getByRole("button", { name: "保存" });

    await expect.element(bankInput).toHaveValue("coding-agent::suite");
    await expect.element(saveButton).toBeDisabled();

    await userEvent.clear(bankInput);
    await userEvent.fill(bankInput, "coding-agent::custom-suite");
    await expect.element(saveButton).toBeEnabled();

    await userEvent.click(saveButton);
    await vi.waitFor(() => expect(env.bindPayloads).toHaveLength(1));
    expect(env.bindPayloads[0]).toEqual({
      environmentId: LOCAL_ENV_ID,
      workspaceRoot: "/work/suite",
      bankId: "coding-agent::custom-suite",
      repoPaths: [],
    });
    await expect.element(page.getByText("已保存：coding-agent::custom-suite")).toBeVisible();
  });

  it("shows external folder warning banner when external folders are present", async () => {
    envMockState.connectionPhase = "connected";
    envMockState.canOperate = true;
    using _env = stubHindsightFetch(
      makeStatus({
        hasExternalFolders: true,
        externalFolderPaths: ["/work/other/shared-lib"],
      }),
    );
    await using _screen = await render(
      <ProjectHindsightMemorySettings
        members={[makeMember([{ path: "/work/other/shared-lib", name: "shared-lib" }])]}
      />,
    );

    await expect
      .element(page.getByText("含项目外目录，worktree 对话可能无法自动命中此记忆库"))
      .toBeVisible();
  });

  it("silently triggers repo labels sync when multi-repo trackedFolders load, change, or notify folder updates", async () => {
    envMockState.connectionPhase = "connected";
    envMockState.canOperate = true;
    using env = stubHindsightFetch(makeStatus());

    await using screen = await render(
      <ProjectHindsightMemorySettings
        members={[makeMember([{ path: "/work/suite/api", name: "api" }])]}
      />,
    );

    await vi.waitFor(() => expect(env.syncRepoLabelsPayloads).toHaveLength(1));
    expect(env.syncRepoLabelsPayloads[0]).toEqual({
      environmentId: LOCAL_ENV_ID,
      workspaceRoot: "/work/suite",
    });

    // Updating trackedFolders triggers immediate re-sync
    await screen.rerender(
      <ProjectHindsightMemorySettings
        members={[
          makeMember([
            { path: "/work/suite/api", name: "api" },
            { path: "/work/suite/web", name: "web" },
          ]),
        ]}
      />,
    );
    await vi.waitFor(() => expect(env.syncRepoLabelsPayloads).toHaveLength(2));

    // Sibling folder change notification triggers immediate sync
    notifyProjectMemoryChanged("/work/suite");
    await vi.waitFor(() => expect(env.syncRepoLabelsPayloads).toHaveLength(3));

    // Binding-only notification does not redundantly trigger repo-labels sync
    notifyProjectMemoryChanged("/work/suite", "binding");
    await expect.element(page.getByText("记忆库名称")).toBeVisible();
    expect(env.syncRepoLabelsPayloads).toHaveLength(3);
  });

  it("ignores sync-repo-labels failures silently and skips remote, disconnected, or read-only checkouts", async () => {
    // 1. Sync failure stays silent and never renders an error alert
    envMockState.connectionPhase = "connected";
    envMockState.canOperate = true;
    {
      using env = stubHindsightFetch(makeStatus(), { failRepoLabelsSync: true });
      await using _screen = await render(
        <ProjectHindsightMemorySettings
          members={[makeMember([{ path: "/work/suite/api", name: "api" }])]}
        />,
      );
      await vi.waitFor(() => expect(env.syncRepoLabelsPayloads).toHaveLength(1));
      await expect.element(page.getByText("记忆库名称")).toBeVisible();
      await expect.element(page.getByRole("alert")).not.toBeInTheDocument();
    }

    // 2. Remote environment skips completely
    {
      using env = stubHindsightFetch(makeStatus());
      await using _screen = await render(
        <ProjectHindsightMemorySettings
          members={[makeMember([{ path: "/work/suite/api", name: "api" }], REMOTE_ENV_ID)]}
        />,
      );
      expect(env.syncRepoLabelsPayloads).toHaveLength(0);
    }

    // 3. Read-only local session skips repo-labels sync
    envMockState.canOperate = false;
    {
      using env = stubHindsightFetch(makeStatus());
      await using _screen = await render(
        <ProjectHindsightMemorySettings
          members={[makeMember([{ path: "/work/suite/api", name: "api" }])]}
        />,
      );
      await expect.element(page.getByText("记忆库名称")).toBeVisible();
      expect(env.syncRepoLabelsPayloads).toHaveLength(0);
    }

    // 4. Disconnected local environment skips repo-labels sync
    envMockState.canOperate = true;
    envMockState.connectionPhase = "disconnected";
    {
      using env = stubHindsightFetch(makeStatus());
      await using _screen = await render(
        <ProjectHindsightMemorySettings
          members={[makeMember([{ path: "/work/suite/api", name: "api" }])]}
        />,
      );
      await expect.element(page.getByText("记忆库名称")).toBeVisible();
      expect(env.syncRepoLabelsPayloads).toHaveLength(0);
    }

    envMockState.connectionPhase = "connected";
    envMockState.canOperate = true;
  });
});
