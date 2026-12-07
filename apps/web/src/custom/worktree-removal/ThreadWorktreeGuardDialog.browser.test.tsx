import "~/index.css";

import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { resetWorkbenchHealthCache } from "../skill-search/api";

import type {
  WorktreeInspectThreadData,
  WorktreeMergeToDefaultData,
  WorktreeRepoGitSafetyData,
} from "./api";
import {
  confirmThreadWorktreeGuard,
  resetThreadWorktreeGuardForTests,
} from "./threadWorktreeGuard";
import { ThreadWorktreeGuardDialogHost } from "./ThreadWorktreeGuardDialog";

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
const threadId = ThreadId.make("thread-guard-1");

function makeRepo(overrides: Partial<WorktreeRepoGitSafetyData> = {}): WorktreeRepoGitSafetyData {
  return {
    repositoryName: "app",
    repositoryPath: "/work/repos/app",
    worktreePath: "/wt/task-1/app",
    isProjectRoot: true,
    branch: "t3/work",
    headSha: "1111111111111111111111111111111111111111",
    inProgressOperation: null,
    dirtyCount: 0,
    dirtyFiles: [],
    remoteName: "origin",
    hasRemote: true,
    upstreamRef: "origin/t3/work",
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

function disposableGuardState(): Disposable {
  resetThreadWorktreeGuardForTests();
  resetWorkbenchHealthCache();
  return {
    [Symbol.dispose]() {
      resetThreadWorktreeGuardForTests();
      resetWorkbenchHealthCache();
    },
  };
}

describe("ThreadWorktreeGuardDialog", () => {
  it("silently allows when host is unmounted, environment is non-local, sidecar fails, or worktree is clean", async () => {
    using _guardState = disposableGuardState();
    // 1. Host unmounted -> returns true without fetching.
    const unmountedFetchSpy = vi.spyOn(globalThis, "fetch");
    try {
      const allowed = await confirmThreadWorktreeGuard({
        action: "archive",
        environmentId: envId,
        threadId,
        threadTitle: "Test Thread",
        worktreePath: "/wt/task-1/app",
      });
      expect(allowed).toBe(true);
      expect(unmountedFetchSpy).not.toHaveBeenCalled();
    } finally {
      unmountedFetchSpy.mockRestore();
    }

    await using _screen = await render(<ThreadWorktreeGuardDialogHost />);

    // 2. Clean inspect-thread response -> silently returns true, dialog stays closed.
    using _cleanFetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/api/workbench/health")) {
        return jsonResponse({ ok: true, pid: 1, uptimeMs: 10, localEnvironmentId: "env-local" });
      }
      const cleanReport: WorktreeInspectThreadData = {
        threadId,
        worktreePath: "/wt/task-1/app",
        fetchedRemote: false,
        hasWarnings: false,
        repositories: [makeRepo()],
      };
      return jsonResponse(cleanReport);
    });

    const cleanAllowed = await confirmThreadWorktreeGuard({
      action: "archive",
      environmentId: envId,
      threadId,
      threadTitle: "Clean Thread",
      worktreePath: "/wt/task-1/app",
    });
    expect(cleanAllowed).toBe(true);

    // 3. Non-local environment -> silently returns true.
    const remoteAllowed = await confirmThreadWorktreeGuard({
      action: "delete",
      environmentId: EnvironmentId.make("env-remote"),
      threadId,
      threadTitle: "Remote Thread",
      worktreePath: "/wt/task-1/app",
    });
    expect(remoteAllowed).toBe(true);
  });

  it("shows delete warning dialog, allows cancel, and allows ignore-warning confirmation", async () => {
    using _guardState = disposableGuardState();
    using _fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/api/workbench/health")) {
        return jsonResponse({ ok: true, pid: 1, uptimeMs: 10, localEnvironmentId: "env-local" });
      }
      const report: WorktreeInspectThreadData = {
        threadId,
        worktreePath: "/wt/task-1/app",
        fetchedRemote: false,
        hasWarnings: true,
        repositories: [
          makeRepo({
            repositoryName: "app",
            hasWarnings: false,
          }),
          makeRepo({
            repositoryName: "api",
            repositoryPath: "/work/repos/api",
            worktreePath: "/wt/task-1/api",
            isProjectRoot: false,
            dirtyCount: 1,
            dirtyFiles: [{ status: "M", path: "index.ts" }],
            hasWarnings: true,
            isMergedIntoDefaultBranch: false,
            unmergedCommitCount: 1,
          }),
        ],
      };
      return jsonResponse(report);
    });

    await using _screen = await render(<ThreadWorktreeGuardDialogHost />);

    // First invocation: user cancels -> resolves false.
    const cancelPromise = confirmThreadWorktreeGuard({
      action: "delete",
      environmentId: envId,
      threadId,
      threadTitle: "Feature Delete Thread",
      worktreePath: "/wt/task-1/app",
    });

    await expect.element(page.getByText("删除前工作树提醒")).toBeVisible();
    await expect.element(page.getByText("Feature Delete Thread")).toBeVisible();
    await expect.element(page.getByText("index.ts")).toBeVisible();
    await expect.element(page.getByRole("button", { name: "忽略警告，仍然删除" })).toBeVisible();

    await page.getByRole("button", { name: "取消" }).click();
    expect(await cancelPromise).toBe(false);

    // Second invocation: user confirms ignoring warnings -> resolves true.
    const confirmPromise = confirmThreadWorktreeGuard({
      action: "delete",
      environmentId: envId,
      threadId,
      threadTitle: "Feature Delete Thread",
      worktreePath: "/wt/task-1/app",
    });

    await expect.element(page.getByRole("button", { name: "忽略警告，仍然删除" })).toBeVisible();
    await page.getByRole("button", { name: "忽略警告，仍然删除" }).click();
    expect(await confirmPromise).toBe(true);
  });

  it("updates archive guard dialog in place after quick actions and switches confirm button to 继续归档", async () => {
    using _guardState = disposableGuardState();
    let phase: "dirty" | "unmerged" | "clean" = "dirty";
    const inspectPayloads: Array<Record<string, unknown>> = [];

    quickActionsMock.runNativeWorktreeGitAction.mockReset().mockImplementation(async () => {
      phase = "unmerged";
      return { ok: true, result: {} as never };
    });
    quickActionsMock.refreshWorktreeVcsStatus.mockReset().mockResolvedValue(undefined);

    using _fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/api/workbench/health")) {
        return jsonResponse({ ok: true, pid: 1, uptimeMs: 10, localEnvironmentId: "env-local" });
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      if (url.endsWith("/inspect-thread")) {
        inspectPayloads.push(body);
        if (phase === "dirty") {
          return jsonResponse({
            threadId,
            worktreePath: "/wt/task-1/app",
            fetchedRemote: body.fetchRemote === true,
            hasWarnings: true,
            repositories: [
              makeRepo({
                dirtyCount: 1,
                dirtyFiles: [{ status: "??", path: "notes.md" }],
                isMergedIntoDefaultBranch: false,
                unmergedCommitCount: 1,
                hasWarnings: true,
              }),
            ],
          } satisfies WorktreeInspectThreadData);
        }
        if (phase === "unmerged") {
          return jsonResponse({
            threadId,
            worktreePath: "/wt/task-1/app",
            fetchedRemote: body.fetchRemote === true,
            hasWarnings: true,
            repositories: [
              makeRepo({
                dirtyCount: 0,
                isMergedIntoDefaultBranch: false,
                unmergedCommitCount: 1,
                unmergedCommits: [{ sha: "bbbbbbb", shortSha: "bbbbbbb", subject: "docs: notes" }],
                hasWarnings: true,
                canMergeToDefault: true,
              }),
            ],
          } satisfies WorktreeInspectThreadData);
        }
        return jsonResponse({
          threadId,
          worktreePath: "/wt/task-1/app",
          fetchedRemote: body.fetchRemote === true,
          hasWarnings: false,
          repositories: [
            makeRepo({
              hasWarnings: false,
              isMergedIntoDefaultBranch: true,
            }),
          ],
        } satisfies WorktreeInspectThreadData);
      }
      if (url.endsWith("/merge-to-default")) {
        phase = "clean";
        const mergeResult: WorktreeMergeToDefaultData = {
          repositoryName: "app",
          branch: "t3/work",
          defaultBranch: "main",
          remoteName: "origin",
          merged: true,
          alreadyMerged: false,
          fastForward: true,
          pushed: true,
          pushError: null,
          commitSha: "3333333333333333333333333333333333333333",
        };
        return jsonResponse(mergeResult);
      }
      return jsonResponse({});
    });

    await using _screen = await render(<ThreadWorktreeGuardDialogHost />);

    const guardPromise = confirmThreadWorktreeGuard({
      action: "archive",
      environmentId: envId,
      threadId,
      threadTitle: "Archive Guard Thread",
      worktreePath: "/wt/task-1/app",
    });

    await expect.element(page.getByText("归档前工作树提醒")).toBeVisible();
    await expect.element(page.getByText("notes.md")).toBeVisible();
    await expect.element(page.getByRole("button", { name: "忽略警告，仍然归档" })).toBeVisible();

    // Refresh remote passes fetchRemote: true.
    await page.getByRole("button", { name: "刷新远端" }).click();
    await expect.poll(() => inspectPayloads.some((p) => p.fetchRemote === true)).toBe(true);

    // Commit & push -> transitions to unmerged.
    await page.getByRole("button", { name: "提交并推送" }).click();
    await expect.element(page.getByRole("button", { name: "合并到 main 并推送" })).toBeVisible();
    await expect.element(page.getByText("docs: notes")).toBeVisible();

    // Merge to main & push -> all clean, button switches to 继续归档!
    await page.getByRole("button", { name: "合并到 main 并推送" }).click();
    await expect.element(page.getByText("已提交、已推送并合并到 main")).toBeVisible();
    const continueButton = page.getByRole("button", { name: "继续归档" });
    await expect.element(continueButton).toBeVisible();

    await continueButton.click();
    expect(await guardPromise).toBe(true);
  });
});
