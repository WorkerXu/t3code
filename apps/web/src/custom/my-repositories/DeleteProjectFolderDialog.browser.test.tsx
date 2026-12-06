import "~/index.css";
import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import type { ProjectFolderDeletePreflightData } from "./api";
import {
  DeleteProjectFolderDialog,
  DeleteProjectFolderTriggerButton,
} from "./DeleteProjectFolderDialog";

const ENV_ID = EnvironmentId.make("env-local");

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makePreflight(
  overrides: Partial<ProjectFolderDeletePreflightData> = {},
): ProjectFolderDeletePreflightData {
  return {
    canDelete: true,
    requiresForce: false,
    folderPath: "/home/ubuntu/agent/demo-repo",
    folderName: "demo-repo",
    workspaceRoot: "/home/ubuntu/agent",
    isGitRepo: true,
    hasRemote: true,
    branch: "main",
    entryCount: 4,
    dirtyFiles: [],
    dirtyFileCount: 0,
    unpushedBranches: [],
    localOnlyBranches: [],
    linkedWorktrees: [],
    occupyingPids: [],
    blockers: [],
    ...overrides,
  };
}

describe("DeleteProjectFolderDialog (mocked API)", () => {
  it("deletes a clean repository directly after preflight passes", async () => {
    const deletePayloads: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const body =
        typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
      if (url.endsWith("/folder-delete/preflight")) {
        return jsonResponse(makePreflight());
      }
      if (url.endsWith("/folder-delete")) {
        deletePayloads.push(body);
        return jsonResponse({
          deleted: true,
          deletedPath: "/home/ubuntu/agent/demo-repo",
          folderName: "demo-repo",
        });
      }
      return jsonResponse({ error: { code: "not_found", message: url } }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      const onDeleted = vi.fn();
      const onOpenChange = vi.fn();
      await using _screen = await render(
        <DeleteProjectFolderDialog
          environmentId={ENV_ID}
          workspaceRoot="/home/ubuntu/agent"
          target={{ path: "/home/ubuntu/agent/demo-repo", name: "demo-repo" }}
          onOpenChange={onOpenChange}
          onDeleted={onDeleted}
        />,
      );

      await expect.element(page.getByText("工作区干净，未检测到未推送提交。")).toBeVisible();
      const confirmBtn = page.getByRole("button", { name: "永久删除" });
      await expect.element(confirmBtn).toBeEnabled();
      await userEvent.click(confirmBtn);

      await vi.waitFor(() => {
        expect(onDeleted).toHaveBeenCalledTimes(1);
      });
      expect(deletePayloads[0]).toMatchObject({
        environmentId: "env-local",
        workspaceRoot: "/home/ubuntu/agent",
        folderPath: "/home/ubuntu/agent/demo-repo",
        confirmName: "demo-repo",
      });
      expect(deletePayloads[0]?.force).toBeUndefined();
      expect(onOpenChange).toHaveBeenCalledWith(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("requires explicit risk confirmation when repo has dirty files or unpushed commits", async () => {
    const deletePayloads: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const body =
        typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
      if (url.endsWith("/folder-delete/preflight")) {
        return jsonResponse(
          makePreflight({
            requiresForce: true,
            dirtyFileCount: 2,
            dirtyFiles: [
              { xy: " M", path: "src/index.ts" },
              { xy: "??", path: "notes.txt" },
            ],
            unpushedBranches: [{ branch: "feat/demo", ahead: 3, upstream: "origin/feat/demo" }],
          }),
        );
      }
      if (url.endsWith("/folder-delete")) {
        deletePayloads.push(body);
        return jsonResponse({
          deleted: true,
          deletedPath: "/home/ubuntu/agent/demo-repo",
          folderName: "demo-repo",
        });
      }
      return jsonResponse({ error: { code: "not_found", message: url } }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      const onDeleted = vi.fn();
      await using _screen = await render(
        <DeleteProjectFolderDialog
          environmentId={ENV_ID}
          workspaceRoot="/home/ubuntu/agent"
          target={{ path: "/home/ubuntu/agent/demo-repo", name: "demo-repo" }}
          onOpenChange={() => {}}
          onDeleted={onDeleted}
        />,
      );

      await expect.element(page.getByText("2 处未提交或未跟踪改动")).toBeVisible();
      await expect.element(page.getByText("src/index.ts")).toBeVisible();
      const confirmBtn = page.getByRole("button", { name: "永久删除" });
      await expect.element(confirmBtn).toBeDisabled();

      await userEvent.click(page.getByRole("checkbox"));
      await expect.element(confirmBtn).toBeEnabled();
      await userEvent.click(confirmBtn);

      await vi.waitFor(() => {
        expect(onDeleted).toHaveBeenCalledTimes(1);
      });
      expect(deletePayloads[0]?.force).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("blocks deletion when active linked worktrees exist and allows retrying preflight", async () => {
    let callCount = 0;
    const fetchMock = vi.fn<typeof fetch>(async () => {
      callCount += 1;
      return jsonResponse(
        makePreflight({
          canDelete: false,
          linkedWorktrees: [
            { path: "/home/ubuntu/.t3/worktrees/agent/t-1/demo-repo", branch: "t3/feat" },
          ],
          blockers: [
            {
              code: "linked_worktrees",
              message: "此仓库仍关联 1 个活跃 Git 工作树，请先移除相关工作树。",
              details: ["/home/ubuntu/.t3/worktrees/agent/t-1/demo-repo (t3/feat)"],
            },
          ],
        }),
      );
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      const onTrigger = vi.fn();
      await using _screen = await render(
        <>
          <DeleteProjectFolderTriggerButton
            folderName="demo-repo"
            disabled={false}
            onClick={onTrigger}
          />
          <DeleteProjectFolderDialog
            environmentId={ENV_ID}
            workspaceRoot="/home/ubuntu/agent"
            target={{ path: "/home/ubuntu/agent/demo-repo", name: "demo-repo" }}
            onOpenChange={() => {}}
            onDeleted={() => {}}
          />
        </>,
      );

      await expect.element(page.getByText("当前无法删除此文件夹")).toBeVisible();
      await expect.element(page.getByRole("button", { name: "永久删除" })).toBeDisabled();

      await userEvent.click(page.getByRole("button", { name: "重新检查" }));
      await vi.waitFor(() => {
        expect(callCount).toBe(2);
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
