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

function makeMember(): SidebarProjectGroupMember {
  return {
    id: ProjectId.make("proj-1"),
    environmentId: LOCAL_ENV_ID,
    physicalProjectKey: "env-local:/work/suite",
    name: "suite",
    workspaceRoot: "/work/suite",
    isScratch: false,
    trackedFolders: [],
  } as unknown as SidebarProjectGroupMember;
}

function makeStatus(): ProjectMemoryStatusData {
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
    deepenAvailable: true,
    hindsightReachable: true,
    hindsightError: null,
    repos: [
      {
        path: "/work/suite/repo-up",
        name: "repo-up",
        isWorkspaceRoot: false,
        isExternal: false,
        branch: "main",
        currentHead: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        seededHead: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        commitsBehind: 0,
        syncStatus: "up_to_date",
        jobState: "idle",
        jobMessage: null,
        jobError: null,
        jobUpdatedAt: null,
      },
      {
        path: "/work/suite/repo-outdated",
        name: "repo-outdated",
        isWorkspaceRoot: false,
        isExternal: false,
        branch: "main",
        currentHead: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        seededHead: "cccccccccccccccccccccccccccccccccccccccc",
        commitsBehind: 3,
        syncStatus: "outdated",
        jobState: "idle",
        jobMessage: null,
        jobError: null,
        jobUpdatedAt: null,
      },
    ],
  };
}

function stubHindsightFetch() {
  const status = makeStatus();
  const seedPayloads: Array<Record<string, unknown>> = [];
  const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? "GET";
    if (url.includes("/api/workbench/hindsight/project/seed") && method === "POST") {
      const payload =
        typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
      seedPayloads.push(payload);
      return jsonResponse({
        bankId: status.bankId,
        started: Array.isArray(payload.repoPaths)
          ? payload.repoPaths
          : status.repos.map((r) => r.path),
        skipped: [],
        status,
      });
    }
    if (url.includes("/api/workbench/hindsight/project") && method === "GET") {
      return jsonResponse(status);
    }
    return jsonResponse({ error: { code: "not_found", message: "not found" } }, 404);
  });
  vi.stubGlobal("fetch", fetchMock);
  return {
    fetchMock,
    seedPayloads,
    [Symbol.dispose]() {
      vi.unstubAllGlobals();
    },
  };
}

async function selectRangeOption(label: string) {
  const trigger = page.getByRole("combobox", { name: "导入范围" });
  await userEvent.click(trigger);
  const option = page.getByRole("option", { name: label });
  await expect.element(option).toBeVisible();
  await userEvent.click(option);
}

describe("ProjectHindsightMemorySettings commit history range", () => {
  it("renders default incremental mode and sends seed request without range fields", async () => {
    using env = stubHindsightFetch();
    await using _screen = await render(<ProjectHindsightMemorySettings members={[makeMember()]} />);

    const seedAllButton = page.getByRole("button", { name: "全部导入（1）" });
    await expect.element(seedAllButton).toBeVisible();
    await expect
      .element(page.getByRole("combobox", { name: "导入范围" }))
      .toHaveTextContent("默认（增量）");

    await userEvent.click(seedAllButton);

    await vi.waitFor(() => expect(env.seedPayloads).toHaveLength(1));
    expect(env.seedPayloads[0]).toEqual({
      environmentId: LOCAL_ENV_ID,
      workspaceRoot: "/work/suite",
      extraRepoPaths: [],
    });
    // When all repos are already idle/done, no stale "已开始导入" footer notice remains stuck.
    await expect.element(page.getByRole("status")).not.toBeInTheDocument();
  });

  it("counts up_to_date repos and sends preset range payloads for days, commits, and all", async () => {
    using env = stubHindsightFetch();
    await using _screen = await render(<ProjectHindsightMemorySettings members={[makeMember()]} />);

    await expect.element(page.getByRole("button", { name: "全部导入（1）" })).toBeVisible();

    await selectRangeOption("近 1 年");
    const seedAllCustom = page.getByRole("button", { name: "全部导入（2）" });
    await expect.element(seedAllCustom).toBeVisible();
    await userEvent.click(seedAllCustom);
    await vi.waitFor(() => expect(env.seedPayloads).toHaveLength(1));
    expect(env.seedPayloads[0]).toMatchObject({ sinceDays: 365 });
    expect(env.seedPayloads[0]).not.toHaveProperty("maxCommits");
    expect(env.seedPayloads[0]).not.toHaveProperty("allCommits");

    await selectRangeOption("最近 1000 条");
    await userEvent.click(page.getByRole("button", { name: "全部导入（2）" }));
    await vi.waitFor(() => expect(env.seedPayloads).toHaveLength(2));
    expect(env.seedPayloads[1]).toMatchObject({ maxCommits: 1000 });
    expect(env.seedPayloads[1]).not.toHaveProperty("sinceDays");

    await selectRangeOption("全部提交");
    await userEvent.click(page.getByRole("button", { name: "全部导入（2）" }));
    await vi.waitFor(() => expect(env.seedPayloads).toHaveLength(3));
    expect(env.seedPayloads[2]).toMatchObject({ allCommits: true });
    expect(env.seedPayloads[2]).not.toHaveProperty("maxCommits");
    expect(env.seedPayloads[2]).not.toHaveProperty("sinceDays");
  });

  it("validates custom range inputs and sends combined sinceDays + maxCommits payload", async () => {
    using env = stubHindsightFetch();
    await using _screen = await render(<ProjectHindsightMemorySettings members={[makeMember()]} />);

    await expect.element(page.getByRole("button", { name: "全部导入（1）" })).toBeVisible();
    await selectRangeOption("自定义…");

    const daysInput = page.getByRole("textbox", { name: "自定义天数" });
    const commitsInput = page.getByRole("textbox", { name: "自定义条数" });
    const seedAllButton = page.getByRole("button", { name: "全部导入（2）" });
    const singleSeedButtons = page.getByRole("button", { name: "导入", exact: true });

    await expect.element(daysInput).toHaveValue("180");
    await expect.element(commitsInput).toHaveValue("");
    await expect.element(seedAllButton).toBeEnabled();

    // Clear days -> both empty -> validation error and disabled buttons
    await userEvent.clear(daysInput);
    await expect.element(page.getByRole("alert")).toHaveTextContent("请填 1–3650 天或 1–5000 条");
    await expect.element(seedAllButton).toBeDisabled();
    await expect.element(singleSeedButtons.first()).toBeDisabled();

    // Out-of-range days -> still disabled
    await userEvent.fill(daysInput, "9999");
    await expect.element(seedAllButton).toBeDisabled();

    // Valid combined days + commits
    await userEvent.clear(daysInput);
    await userEvent.fill(daysInput, "120");
    await userEvent.fill(commitsInput, "600");
    await expect.element(seedAllButton).toBeEnabled();
    await expect.element(singleSeedButtons.first()).toBeEnabled();

    await userEvent.click(seedAllButton);
    await vi.waitFor(() => expect(env.seedPayloads).toHaveLength(1));
    expect(env.seedPayloads[0]).toEqual({
      environmentId: LOCAL_ENV_ID,
      workspaceRoot: "/work/suite",
      extraRepoPaths: [],
      sinceDays: 120,
      maxCommits: 600,
    });
  });
});
