import "~/index.css";

import { EnvironmentId, ThreadId, type VcsRef } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const branchMock = vi.hoisted(() => ({
  refs: [] as VcsRef[],
}));

vi.mock(import("../../state/queries"), async (original) => ({
  ...(await original()),
  usePaginatedBranches: (target) => {
    const query = (target.query ?? "").trim().toLowerCase();
    const filtered =
      query.length === 0
        ? branchMock.refs
        : branchMock.refs.filter((ref) => ref.name.toLowerCase().includes(query));
    return {
      data: {
        refs: filtered,
        isRepo: true,
        hasPrimaryRemote: true,
        nextCursor: null,
        totalCount: filtered.length,
      },
      refs: filtered,
      error: null,
      isPending: false,
      isLoadingFirstPage: false,
      isFetchingNextPage: false,
      refresh: () => {},
      loadNext: () => {},
    };
  },
}));

import { render } from "../../../test/render";
import type { InspectAddWorktreeBranchResult, PrepareAddWorktreeBranchResult } from "./api";
import {
  AddWorktreeRepositoryDialog,
  type AddWorktreeRepositoryTarget,
  type NativeAddRepositoryResult,
} from "./AddWorktreeRepositoryDialog";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const envId = EnvironmentId.make("env-local");
const threadId = ThreadId.make("thread-1");
const target: AddWorktreeRepositoryTarget = {
  repositoryPath: "/work/repos/service-a",
  name: "service-a",
};

const SAMPLE_REFS: VcsRef[] = [
  { name: "dev", current: false, isDefault: false, worktreePath: null },
  { name: "main", current: true, isDefault: true, worktreePath: null },
  {
    name: "origin/main",
    isRemote: true,
    remoteName: "origin",
    current: false,
    isDefault: false,
    worktreePath: null,
  },
  {
    name: "origin/release/2.0",
    isRemote: true,
    remoteName: "origin",
    current: false,
    isDefault: false,
    worktreePath: null,
  },
];

describe("AddWorktreeRepositoryDialog", () => {
  it("preselects default branch, filters and picks a remote branch, and runs prepare before native add", async () => {
    branchMock.refs = SAMPLE_REFS;
    const events: string[] = [];
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];

    const inspectPayload: InspectAddWorktreeBranchResult = {
      threadBranch: "t3/feat-add",
      threadBranchAlreadyExists: false,
      defaultBranch: "main",
    };
    const preparePayload: PrepareAddWorktreeBranchResult = {
      prepared: true,
      alreadyExists: false,
      threadBranch: "t3/feat-add",
      baseRef: "origin/release/2.0",
      commitSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    };

    using _fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      requests.push({ url, body });
      if (url.endsWith("/inspect-add-branch")) {
        events.push("inspect");
        return jsonResponse(inspectPayload);
      }
      if (url.endsWith("/prepare-add-branch")) {
        events.push("prepare");
        return jsonResponse(preparePayload);
      }
      return jsonResponse({ cleaned: false });
    });

    const onAddNativeRepository = vi.fn(async (): Promise<NativeAddRepositoryResult> => {
      events.push("native-add");
      return { ok: true };
    });
    const onAdded = vi.fn();
    const onOpenChange = vi.fn();
    const onSubmittingChange = vi.fn();

    await using _screen = await render(
      <AddWorktreeRepositoryDialog
        environmentId={envId}
        threadId={threadId}
        taskFolderWorktreePath="/wt/task-1/app"
        target={target}
        onOpenChange={onOpenChange}
        onSubmittingChange={onSubmittingChange}
        onAddNativeRepository={onAddNativeRepository}
        onAdded={onAdded}
      />,
    );

    await expect.element(page.getByText("添加仓库 · service-a")).toBeVisible();
    const mainOption = page.getByRole("option", { name: /main.*默认/ });
    await expect.element(mainOption).toHaveAttribute("aria-selected", "true");

    const searchInput = page.getByPlaceholder("搜索分支…");
    await userEvent.type(searchInput, "release");

    const remoteOption = page.getByRole("option", { name: /origin\/release\/2\.0.*远程/ });
    await expect.element(remoteOption).toBeVisible();
    await remoteOption.click();
    await expect.element(remoteOption).toHaveAttribute("aria-selected", "true");

    await page.getByRole("button", { name: "添加" }).click();

    await expect.poll(() => onAdded.mock.calls.length).toBe(1);
    expect(events).toEqual(["inspect", "prepare", "native-add"]);
    expect(onAddNativeRepository).toHaveBeenCalledExactlyOnceWith(target);
    expect(onAdded).toHaveBeenCalledExactlyOnceWith(target);
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(onSubmittingChange).toHaveBeenNthCalledWith(1, "service-a");
    expect(onSubmittingChange).toHaveBeenNthCalledWith(2, null);

    const prepareCall = requests.find((req) => req.url.endsWith("/prepare-add-branch"));
    expect(prepareCall?.body).toEqual({
      environmentId: "env-local",
      threadId: "thread-1",
      worktreePath: "/wt/task-1/app",
      repositoryPath: "/work/repos/service-a",
      baseRef: "origin/release/2.0",
      isRemote: true,
    });
  });

  it("cleans up the prepared branch and shows inline error when native add fails", async () => {
    branchMock.refs = SAMPLE_REFS;
    const events: string[] = [];
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    const commitSha = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

    using _fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      requests.push({ url, body });
      if (url.endsWith("/inspect-add-branch")) {
        events.push("inspect");
        return jsonResponse({
          threadBranch: "t3/feat-rollback",
          threadBranchAlreadyExists: false,
          defaultBranch: "main",
        } satisfies InspectAddWorktreeBranchResult);
      }
      if (url.endsWith("/prepare-add-branch")) {
        events.push("prepare");
        return jsonResponse({
          prepared: true,
          alreadyExists: false,
          threadBranch: "t3/feat-rollback",
          baseRef: "dev",
          commitSha,
        } satisfies PrepareAddWorktreeBranchResult);
      }
      if (url.endsWith("/cleanup-add-branch")) {
        events.push("cleanup");
        return jsonResponse({ cleaned: true });
      }
      return jsonResponse({});
    });

    const onAddNativeRepository = vi.fn(async (): Promise<NativeAddRepositoryResult> => {
      events.push("native-add");
      return { ok: false, message: "目标目录已被占用" };
    });
    const onAdded = vi.fn();
    const onOpenChange = vi.fn();

    await using _screen = await render(
      <AddWorktreeRepositoryDialog
        environmentId={envId}
        threadId={threadId}
        taskFolderWorktreePath="/wt/task-1/app"
        target={target}
        onOpenChange={onOpenChange}
        onSubmittingChange={() => {}}
        onAddNativeRepository={onAddNativeRepository}
        onAdded={onAdded}
      />,
    );

    const devOption = page.getByRole("option", { name: /^dev$/ });
    await expect.element(devOption).toBeVisible();
    await devOption.click();

    await page.getByRole("button", { name: "添加" }).click();

    await expect.element(page.getByText("目标目录已被占用")).toBeVisible();
    expect(events).toEqual(["inspect", "prepare", "native-add", "cleanup"]);
    expect(onAdded).not.toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalledWith(false);

    const cleanupCall = requests.find((req) => req.url.endsWith("/cleanup-add-branch"));
    expect(cleanupCall?.body).toEqual({
      environmentId: "env-local",
      repositoryPath: "/work/repos/service-a",
      threadBranch: "t3/feat-rollback",
      commitSha,
    });
  });

  it("skips prepare-add-branch and goes straight to native add when thread branch already exists", async () => {
    branchMock.refs = SAMPLE_REFS;
    const requestedUrls: string[] = [];

    using _fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      requestedUrls.push(url);
      return jsonResponse({
        threadBranch: "t3/existing-branch",
        threadBranchAlreadyExists: true,
        defaultBranch: "main",
      } satisfies InspectAddWorktreeBranchResult);
    });

    const onAddNativeRepository = vi.fn(async (): Promise<NativeAddRepositoryResult> => ({
      ok: true,
    }));
    const onAdded = vi.fn();
    const onOpenChange = vi.fn();

    await using _screen = await render(
      <AddWorktreeRepositoryDialog
        environmentId={envId}
        threadId={threadId}
        taskFolderWorktreePath="/wt/task-1/app"
        target={target}
        onOpenChange={onOpenChange}
        onSubmittingChange={() => {}}
        onAddNativeRepository={onAddNativeRepository}
        onAdded={onAdded}
      />,
    );

    await expect
      .element(page.getByText(/已存在同名分支 t3\/existing-branch，将直接检出/))
      .toBeVisible();
    await expect.element(page.getByPlaceholder("搜索分支…")).not.toBeInTheDocument();

    await page.getByRole("button", { name: "添加" }).click();

    await expect.poll(() => onAdded.mock.calls.length).toBe(1);
    expect(onAddNativeRepository).toHaveBeenCalledExactlyOnceWith(target);
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(requestedUrls.some((url) => url.endsWith("/prepare-add-branch"))).toBe(false);
    expect(requestedUrls.some((url) => url.endsWith("/cleanup-add-branch"))).toBe(false);
  });
});
