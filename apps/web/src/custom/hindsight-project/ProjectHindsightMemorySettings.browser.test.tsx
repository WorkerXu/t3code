import "~/index.css";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import type { SidebarProjectGroupMember } from "../../sidebarProjectGrouping";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import type { ProjectMemoryStatusData } from "./api";
import { ProjectHindsightMemorySettings } from "./ProjectHindsightMemorySettings";

const LOCAL_ENV_ID = EnvironmentId.make("env-local");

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
        connection: { phase: "connected" },
      },
    ],
  })) as never,
}));

vi.mock(import("../../state/session"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentScope: () => true,
}));

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeMember(
  trackedFolders: ReadonlyArray<{ readonly path: string; readonly name: string }> = [],
): SidebarProjectGroupMember {
  return {
    id: ProjectId.make("proj-1"),
    environmentId: LOCAL_ENV_ID,
    physicalProjectKey: "env-local:/work/suite",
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

function stubHindsightFetch(initialStatus: ProjectMemoryStatusData) {
  let currentStatus = initialStatus;
  const bindPayloads: Array<Record<string, unknown>> = [];
  const unbindPayloads: Array<Record<string, unknown>> = [];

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
    return jsonResponse({ error: { code: "not_found", message: "not found" } }, 404);
  });

  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock);
  return {
    bindPayloads,
    unbindPayloads,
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
});
