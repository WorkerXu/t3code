import "~/index.css";

import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";

import type {
  WorktreeMergeToDefaultData,
  WorktreeRemoveExecuteData,
  WorktreeRemovePreflightData,
  WorktreeRepoGitSafetyData,
} from "./api";
import { WorktreeRemovalDialog, type WorktreeRemovalTarget } from "./WorktreeRemovalDialog";

const quickActionsMock = vi.hoisted(() => ({
  runNativeWorktreeGitAction: vi.fn(),
  refreshWorktreeVcsStatus: vi.fn(async () => undefined),
}));

vi.mock("./quickActions", () => quickActionsMock);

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

function makeSafety(overrides: Partial<WorktreeRepoGitSafetyData> = {}): WorktreeRepoGitSafetyData {
  return {
    repositoryName: "api",
    repositoryPath: target.repositoryPath,
    worktreePath: target.worktreePath,
    isProjectRoot: false,
    branch: "t3/feature",
    headSha: "1111111111111111111111111111111111111111",
    inProgressOperation: null,
    dirtyCount: 0,
    dirtyFiles: [],
    remoteName: "origin",
    hasRemote: true,
    upstreamRef: "origin/t3/feature",
    noUpstreamBranch: false,
    unpushedCommitCount: 0,
    unpushedCommits: [],
    defaultBranch: "main",
    defaultBranchRef: "refs/remotes/origin/main",
    isOnDefaultBranch: false,
    isMergedIntoDefaultBranch: true,
    unmergedCommitCount: 0,
    unmergedCommits: [],
    fetchError: null,
    hasWarnings: false,
    canMergeToDefault: false,
    mergeBlockedReason: null,
    ...overrides,
  };
}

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
    gitSafety: null,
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

  it("displays git safety warnings, refreshes remote, and supports commit_push, push, and merge-to-default quick actions", async () => {
    let phase: "dirty" | "unpushed" | "unmerged" | "clean" = "dirty";
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];

    const buildPreflightForPhase = (): WorktreeRemovePreflightData => {
      if (phase === "dirty") {
        return makePreflight({
          dirtyCount: 1,
          dirtyFiles: [{ status: "M", path: "src/app.ts" }],
          requiresForce: true,
          gitSafety: makeSafety({
            dirtyCount: 1,
            dirtyFiles: [{ status: "M", path: "src/app.ts" }],
            isMergedIntoDefaultBranch: false,
            unmergedCommitCount: 1,
            hasWarnings: true,
            canMergeToDefault: false,
            mergeBlockedReason: "工作区有 1 处未提交改动，请先提交后再合并。",
          }),
        });
      }
      if (phase === "unpushed") {
        return makePreflight({
          gitSafety: makeSafety({
            unpushedCommitCount: 1,
            unpushedCommits: [{ sha: "aaaaaaa", shortSha: "aaaaaaa", subject: "feat: wip" }],
            isMergedIntoDefaultBranch: false,
            unmergedCommitCount: 1,
            unmergedCommits: [{ sha: "aaaaaaa", shortSha: "aaaaaaa", subject: "feat: wip" }],
            hasWarnings: true,
            canMergeToDefault: true,
          }),
        });
      }
      if (phase === "unmerged") {
        return makePreflight({
          gitSafety: makeSafety({
            unpushedCommitCount: 0,
            isMergedIntoDefaultBranch: false,
            unmergedCommitCount: 1,
            unmergedCommits: [{ sha: "aaaaaaa", shortSha: "aaaaaaa", subject: "feat: wip" }],
            hasWarnings: true,
            canMergeToDefault: true,
          }),
        });
      }
      return makePreflight({
        gitSafety: makeSafety({
          hasWarnings: false,
          isMergedIntoDefaultBranch: true,
        }),
      });
    };

    quickActionsMock.runNativeWorktreeGitAction.mockReset().mockImplementation(async (input) => {
      if (input.action === "commit_push") {
        phase = "unpushed";
      } else if (input.action === "push") {
        phase = "unmerged";
      }
      return { ok: true, result: {} as never };
    });
    quickActionsMock.refreshWorktreeVcsStatus.mockReset().mockResolvedValue(undefined);

    let mergeCallCount = 0;
    using _fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      requests.push({ url, body });
      if (url.endsWith("/remove-repository/preflight")) {
        return jsonResponse(buildPreflightForPhase());
      }
      if (url.endsWith("/merge-to-default")) {
        mergeCallCount += 1;
        if (mergeCallCount === 1) {
          return jsonResponse(
            {
              error: {
                code: "merge_conflict",
                message: "合并分支「t3/feature」到「main」发生冲突，已自动中止合并并保持原状。",
                details: { conflictFiles: ["src/app.ts"] },
              },
            },
            409,
          );
        }
        if (mergeCallCount === 2) {
          const partialResult: WorktreeMergeToDefaultData = {
            repositoryName: "api",
            branch: "t3/feature",
            defaultBranch: "main",
            remoteName: "origin",
            merged: true,
            alreadyMerged: false,
            fastForward: true,
            pushed: false,
            pushError: "remote rejected",
            commitSha: "2222222222222222222222222222222222222222",
          };
          return jsonResponse(partialResult);
        }
        phase = "clean";
        const result: WorktreeMergeToDefaultData = {
          repositoryName: "api",
          branch: "t3/feature",
          defaultBranch: "main",
          remoteName: "origin",
          merged: true,
          alreadyMerged: false,
          fastForward: true,
          pushed: true,
          pushError: null,
          commitSha: "2222222222222222222222222222222222222222",
        };
        return jsonResponse(result);
      }
      return jsonResponse({});
    });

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

    // Dirty phase: shows commit_push quick action; force confirm is required.
    await expect.element(page.getByRole("button", { name: "提交并推送" })).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "强制移除（丢弃未提交改动）" }))
      .toBeDisabled();

    // Refresh remote sends fetchRemote: true.
    await page.getByRole("button", { name: "刷新远端" }).click();
    await expect
      .poll(() =>
        requests.some(
          (req) =>
            req.url.endsWith("/remove-repository/preflight") && req.body.fetchRemote === true,
        ),
      )
      .toBe(true);

    // Click 提交并推送 -> transitions to unpushed phase, requiresForce becomes false -> 确认移除 enabled!
    await page.getByRole("button", { name: "提交并推送" }).click();
    await expect.element(page.getByRole("button", { name: "推送", exact: true })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "确认移除" })).toBeEnabled();
    await expect.element(page.getByText("feat: wip")).toBeVisible();

    // Click 推送 -> transitions to unmerged phase.
    await page.getByRole("button", { name: "推送", exact: true }).click();
    await expect.element(page.getByRole("button", { name: "合并到 main 并推送" })).toBeVisible();

    // First merge fails with conflict and lists conflict file.
    await page.getByRole("button", { name: "合并到 main 并推送" }).click();
    await expect.element(page.getByText("冲突文件")).toBeVisible();
    await expect.element(page.getByText("src/app.ts")).toBeVisible();

    // Second merge succeeds locally but push fails -> shows clear warning.
    await page.getByRole("button", { name: "合并到 main 并推送" }).click();
    await expect
      .element(page.getByText("本地已合并到 main，但推送失败：remote rejected"))
      .toBeVisible();

    // Third merge succeeds completely and flips safety panel to green!
    await page.getByRole("button", { name: "合并到 main 并推送" }).click();
    await expect.element(page.getByText("已提交、已推送并合并到 main")).toBeVisible();
    await expect.element(page.getByText("已合并到 main 并推送。")).toBeVisible();
  });
});
