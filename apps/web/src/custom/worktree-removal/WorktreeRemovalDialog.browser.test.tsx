import "~/index.css";

import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";

import type { WorktreeRemoveExecuteData, WorktreeRemovePreflightData } from "./api";
import { WorktreeRemovalDialog, type WorktreeRemovalTarget } from "./WorktreeRemovalDialog";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const envId = EnvironmentId.make("env-local");
const threadId = ThreadId.make("thread-1");
const target: WorktreeRemovalTarget = {
  repositoryPath: "/work/repos/api",
  worktreePath: "/wt/task-1/api",
  name: "api",
};

function makePreflight(
  overrides: Partial<WorktreeRemovePreflightData> = {},
): WorktreeRemovePreflightData {
  return {
    canRemove: true,
    blockers: [],
    dirtyFiles: [],
    dirtyCount: 0,
    ignoredEntries: [],
    ignoredCount: 0,
    sharedThreads: [],
    isOutsideProjectCwd: false,
    requiresForce: false,
    requiresSharedConfirm: false,
    repositoryName: "api",
    repositoryPath: target.repositoryPath,
    worktreePath: target.worktreePath,
    branch: "t3/feature",
    ...overrides,
  };
}

describe("WorktreeRemovalDialog", () => {
  it("shows hard blockers and keeps confirm button disabled", async () => {
    using _fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      jsonResponse(
        makePreflight({
          canRemove: false,
          blockers: [{ code: "worktree_locked", message: "该工作树已被 Git 锁定。" }],
        }),
      ),
    );

    await using _screen = await render(
      <WorktreeRemovalDialog
        environmentId={envId}
        threadId={threadId}
        taskFolderWorktreePath="/wt/task-1/app"
        target={target}
        onOpenChange={() => {}}
        onSubmittingChange={() => {}}
        onRemoved={() => {}}
      />,
    );

    await expect.element(page.getByText("当前无法移除此子仓库")).toBeVisible();
    await expect.element(page.getByText("该工作树已被 Git 锁定。")).toBeVisible();
    await expect.element(page.getByRole("button", { name: "确认移除" })).toBeDisabled();
    await expect.element(page.getByRole("button", { name: "重新检查" })).toBeVisible();
  });

  it("requires force and shared confirmations, shows Antigravity notice, and posts execute payload", async () => {
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    const executeResult: WorktreeRemoveExecuteData = {
      removed: true,
      resurrected: false,
      repositoryName: "api",
      repositoryPath: target.repositoryPath,
      worktreePath: target.worktreePath,
      branchPreserved: "t3/feature",
      remainingRepositories: [],
    };
    using _fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      requests.push({ url, body });
      if (url.endsWith("/remove-repository/preflight")) {
        return jsonResponse(
          makePreflight({
            dirtyCount: 2,
            dirtyFiles: [
              { status: "M", path: "src/index.ts" },
              { status: "??", path: "draft.txt" },
            ],
            ignoredCount: 1,
            ignoredEntries: [{ path: ".env.local", sensitive: true }],
            sharedThreads: [{ threadId: "thread-2", title: "Forked Thread", archived: false }],
            isOutsideProjectCwd: true,
            requiresForce: true,
            requiresSharedConfirm: true,
          }),
        );
      }
      return jsonResponse(executeResult);
    });

    const onRemoved = vi.fn();
    const onOpenChange = vi.fn();
    const onSubmittingChange = vi.fn();

    await using _screen = await render(
      <WorktreeRemovalDialog
        environmentId={envId}
        threadId={threadId}
        taskFolderWorktreePath="/wt/task-1/app"
        target={target}
        providerDriver="antigravity"
        onOpenChange={onOpenChange}
        onSubmittingChange={onSubmittingChange}
        onRemoved={onRemoved}
      />,
    );

    await expect.element(page.getByText("检测到 2 处未提交或未跟踪改动")).toBeVisible();
    await expect.element(page.getByText(".env.local")).toBeVisible();
    await expect.element(page.getByText("本地配置")).toBeVisible();
    await expect.element(page.getByText("Forked Thread")).toBeVisible();
    await expect
      .element(page.getByText(/Antigravity 热会话已授权的目录白名单将在会话重新打开后收缩/))
      .toBeVisible();

    const confirmButton = page.getByRole("button", { name: "强制移除（丢弃未提交改动）" });
    await expect.element(confirmButton).toBeDisabled();

    await page.getByRole("checkbox", { name: "强制移除（丢弃未提交改动）" }).click();
    await expect.element(confirmButton).toBeDisabled();

    await page.getByRole("checkbox", { name: "我确认从以上共用的会话中一并移除该子仓库" }).click();
    await expect.element(confirmButton).toBeEnabled();

    await confirmButton.click();

    await expect.poll(() => onRemoved.mock.calls.length).toBe(1);
    expect(onRemoved).toHaveBeenCalledWith(target, executeResult);
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(onSubmittingChange).toHaveBeenNthCalledWith(1, target.repositoryPath);
    expect(onSubmittingChange).toHaveBeenNthCalledWith(2, null);

    const execCall = requests.find((req) => req.url.endsWith("/remove-repository"));
    expect(execCall?.body).toEqual({
      environmentId: "env-local",
      threadId: "thread-1",
      worktreePath: "/wt/task-1/app",
      repositoryPath: "/work/repos/api",
      force: true,
      allowShared: true,
    });
  });

  it("completes clean removal and notifies caller even when resurrected is true", async () => {
    const executeResult: WorktreeRemoveExecuteData = {
      removed: true,
      resurrected: true,
      repositoryName: "api",
      repositoryPath: target.repositoryPath,
      worktreePath: target.worktreePath,
      branchPreserved: "t3/feature",
      remainingRepositories: [target],
    };
    using _fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/remove-repository/preflight")) {
        return jsonResponse(makePreflight());
      }
      return jsonResponse(executeResult);
    });

    const onRemoved = vi.fn();
    await using _screen = await render(
      <WorktreeRemovalDialog
        environmentId={envId}
        threadId={threadId}
        taskFolderWorktreePath="/wt/task-1/app"
        target={target}
        onOpenChange={() => {}}
        onSubmittingChange={() => {}}
        onRemoved={onRemoved}
      />,
    );

    const confirmButton = page.getByRole("button", { name: "确认移除" });
    await expect.element(confirmButton).toBeEnabled();
    await confirmButton.click();

    await expect.poll(() => onRemoved.mock.calls.length).toBe(1);
    expect(onRemoved).toHaveBeenCalledWith(target, executeResult);
  });

  it("retries after preflight error and displays inline error when execute fails", async () => {
    let preflightCalls = 0;
    using _fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/remove-repository/preflight")) {
        preflightCalls += 1;
        if (preflightCalls === 1) {
          return jsonResponse(
            { error: { code: "state_busy", message: "本地 T3 数据库正忙" } },
            503,
          );
        }
        return jsonResponse(makePreflight());
      }
      return jsonResponse(
        { error: { code: "git_worktree_remove_failed", message: "移除工作树目录失败" } },
        409,
      );
    });

    const onRemoved = vi.fn();
    const onOpenChange = vi.fn();
    await using _screen = await render(
      <WorktreeRemovalDialog
        environmentId={envId}
        threadId={threadId}
        taskFolderWorktreePath="/wt/task-1/app"
        target={target}
        onOpenChange={onOpenChange}
        onSubmittingChange={() => {}}
        onRemoved={onRemoved}
      />,
    );

    await expect.element(page.getByText("预检失败")).toBeVisible();
    await expect.element(page.getByText("本地 T3 数据库正忙")).toBeVisible();

    await page.getByRole("button", { name: "重新检查" }).click();
    const confirmButton = page.getByRole("button", { name: "确认移除" });
    await expect.element(confirmButton).toBeEnabled();

    await confirmButton.click();
    await expect.element(page.getByText("移除工作树目录失败")).toBeVisible();
    expect(onRemoved).not.toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
  });
});
