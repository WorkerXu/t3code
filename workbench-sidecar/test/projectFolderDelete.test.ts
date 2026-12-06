import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import type { SidecarConfig } from "../src/config.ts";
import { ProjectFolderDeleteService } from "../src/repos/folderDelete.ts";
import { createServer } from "../src/server.ts";

function git(cwd: string, args: readonly string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  }).trim();
}

async function listen(server: http.Server): Promise<{ port: number; close: () => Promise<void> }> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Unexpected server address");
  }
  return {
    port: address.port,
    close: async () => {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    },
  };
}

function createClonedRepo(remoteBareRoot: string, destDir: string): void {
  fs.mkdirSync(remoteBareRoot, { recursive: true });
  git(remoteBareRoot, ["init", "--bare", "-b", "main"]);
  const seedDir = `${remoteBareRoot}-seed`;
  fs.mkdirSync(seedDir, { recursive: true });
  git(seedDir, ["init", "-b", "main"]);
  fs.writeFileSync(path.join(seedDir, "README.md"), "# hello\n", "utf8");
  git(seedDir, ["add", "README.md"]);
  git(seedDir, ["commit", "-m", "init"]);
  git(seedDir, ["remote", "add", "origin", remoteBareRoot]);
  git(seedDir, ["push", "-u", "origin", "main"]);
  git(path.dirname(destDir), ["clone", remoteBareRoot, destDir]);
}

async function createTestHarness(
  options: {
    readonly permissions?: ReadonlySet<string> | null;
  } = {},
) {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wb-folder-delete-"));
  const homeDir = path.join(tempRoot, "home");
  const workspaceRoot = path.join(homeDir, "workspace");
  const outsideDir = path.join(homeDir, "outside-repo");
  const procRoot = path.join(tempRoot, "proc");
  fs.mkdirSync(workspaceRoot, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.mkdirSync(procRoot, { recursive: true });

  const folderDelete = new ProjectFolderDeleteService({ homeDir, procRoot });
  const sidecarConfig: SidecarConfig = {
    host: "127.0.0.1",
    port: 0,
    t3ServerOrigin: "http://127.0.0.1:5733",
    t3StateDir: path.join(homeDir, ".t3"),
    t3DatabasePath: path.join(homeDir, "statev2.sqlite"),
    workbenchDataDir: path.join(tempRoot, "wb-data"),
    homeDir,
    magpieBaseUrl: "http://127.0.0.1:3430",
    magpieWebKey: null,
    magpieConfigDir: homeDir,
    magpieLibraryDir: homeDir,
    allowedOrigins: [],
    trustedProxyProto: false,
    githubToken: null,
    geminiTestOrigin: null,
    hindsightConfigPath: path.join(homeDir, ".hindsight", "coding-agent.json"),
    hindsightApiUrl: null,
    hindsightApiToken: null,
    fetchTimeoutMs: 5_000,
  };

  let currentPermissions: ReadonlySet<string> | null = options.permissions ?? null;
  const server = createServer({
    config: sidecarConfig,
    skills: {} as never,
    installer: {} as never,
    auth: {
      isAuthenticated: async () => true,
      readSessionAccess: async () => ({
        authenticated: true,
        permissions: currentPermissions,
      }),
    } as never,
    localEnvironment: { get: async () => "env-local" } as never,
    threadLaunchRelations: {
      listForThread: async () => ({ threadId: "", children: [], parent: null }),
    } as never,
    projectFolderDelete: folderDelete,
  });

  const listener = await listen(server);
  const base = `http://127.0.0.1:${listener.port}`;
  const writeHeaders = {
    cookie: "t3_session=ok",
    origin: base,
    "content-type": "application/json",
  };

  return {
    tempRoot,
    homeDir,
    workspaceRoot,
    outsideDir,
    procRoot,
    base,
    writeHeaders,
    setPermissions: (next: ReadonlySet<string> | null) => {
      currentPermissions = next;
    },
    close: async () => {
      await listener.close();
      fs.rmSync(tempRoot, { recursive: true, force: true });
    },
  };
}

describe("ProjectFolderDeleteService & HTTP routes", () => {
  it("deletes clean cloned repo directly without force, and requires force for dirty/unpushed repo", async () => {
    const h = await createTestHarness();
    try {
      const cleanRepo = path.join(h.workspaceRoot, "repo-clean");
      createClonedRepo(path.join(h.tempRoot, "remote-clean.git"), cleanRepo);

      const cleanPreflightRes = await fetch(
        `${h.base}/api/workbench/repos/folder-delete/preflight`,
        {
          method: "POST",
          headers: h.writeHeaders,
          body: JSON.stringify({
            environmentId: "env-local",
            workspaceRoot: h.workspaceRoot,
            folderPath: cleanRepo,
          }),
        },
      );
      assert.equal(cleanPreflightRes.status, 200);
      const cleanPreflight = (await cleanPreflightRes.json()) as {
        canDelete: boolean;
        requiresForce: boolean;
        isGitRepo: boolean;
        hasRemote: boolean;
        branch: string | null;
        dirtyFileCount: number;
      };
      assert.equal(cleanPreflight.canDelete, true);
      assert.equal(cleanPreflight.requiresForce, false);
      assert.equal(cleanPreflight.isGitRepo, true);
      assert.equal(cleanPreflight.hasRemote, true);
      assert.equal(cleanPreflight.branch, "main");
      assert.equal(cleanPreflight.dirtyFileCount, 0);

      // Mismatched confirmName rejected with 400
      const mismatchRes = await fetch(`${h.base}/api/workbench/repos/folder-delete`, {
        method: "POST",
        headers: h.writeHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          workspaceRoot: h.workspaceRoot,
          folderPath: cleanRepo,
          confirmName: "wrong-name",
        }),
      });
      assert.equal(mismatchRes.status, 400);
      assert.equal(fs.existsSync(cleanRepo), true);

      // Matching confirmName deletes cleanly
      const deleteCleanRes = await fetch(`${h.base}/api/workbench/repos/folder-delete`, {
        method: "POST",
        headers: h.writeHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          workspaceRoot: h.workspaceRoot,
          folderPath: cleanRepo,
          confirmName: "repo-clean",
        }),
      });
      assert.equal(deleteCleanRes.status, 200);
      assert.equal(fs.existsSync(cleanRepo), false);

      // Dirty + unpushed repo requires force
      const dirtyRepo = path.join(h.workspaceRoot, "repo-dirty");
      createClonedRepo(path.join(h.tempRoot, "remote-dirty.git"), dirtyRepo);
      fs.writeFileSync(path.join(dirtyRepo, "README.md"), "# changed\n", "utf8");
      git(dirtyRepo, ["add", "README.md"]);
      git(dirtyRepo, ["commit", "-m", "unpushed"]);
      fs.writeFileSync(path.join(dirtyRepo, "untracked.txt"), "draft\n", "utf8");

      const dirtyPreflightRes = await fetch(
        `${h.base}/api/workbench/repos/folder-delete/preflight`,
        {
          method: "POST",
          headers: h.writeHeaders,
          body: JSON.stringify({
            environmentId: "env-local",
            workspaceRoot: h.workspaceRoot,
            folderPath: dirtyRepo,
          }),
        },
      );
      const dirtyPreflight = (await dirtyPreflightRes.json()) as {
        canDelete: boolean;
        requiresForce: boolean;
        dirtyFileCount: number;
        unpushedBranches: Array<{ branch: string; ahead: number }>;
      };
      assert.equal(dirtyPreflight.canDelete, true);
      assert.equal(dirtyPreflight.requiresForce, true);
      assert.equal(dirtyPreflight.dirtyFileCount, 1);
      assert.equal(dirtyPreflight.unpushedBranches.length, 1);
      assert.equal(dirtyPreflight.unpushedBranches[0]?.ahead, 1);

      const withoutForce = await fetch(`${h.base}/api/workbench/repos/folder-delete`, {
        method: "POST",
        headers: h.writeHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          workspaceRoot: h.workspaceRoot,
          folderPath: dirtyRepo,
          confirmName: "repo-dirty",
        }),
      });
      assert.equal(withoutForce.status, 409);
      assert.equal(fs.existsSync(dirtyRepo), true);

      const withForce = await fetch(`${h.base}/api/workbench/repos/folder-delete`, {
        method: "POST",
        headers: h.writeHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          workspaceRoot: h.workspaceRoot,
          folderPath: dirtyRepo,
          confirmName: "repo-dirty",
          force: true,
        }),
      });
      assert.equal(withForce.status, 200);
      assert.equal(fs.existsSync(dirtyRepo), false);
    } finally {
      await h.close();
    }
  });

  it("blocks active linked worktrees, process occupancy, symlinks, workspace root self, and outside paths", async () => {
    const h = await createTestHarness();
    try {
      // 1. Active linked worktree blocks even with force=true
      const repoWithWt = path.join(h.workspaceRoot, "repo-wt");
      createClonedRepo(path.join(h.tempRoot, "remote-wt.git"), repoWithWt);
      const wtPath = path.join(h.tempRoot, "active-wt");
      git(repoWithWt, ["worktree", "add", "-b", "t3/feat", wtPath]);

      const wtPre = (await (
        await fetch(`${h.base}/api/workbench/repos/folder-delete/preflight`, {
          method: "POST",
          headers: h.writeHeaders,
          body: JSON.stringify({
            environmentId: "env-local",
            workspaceRoot: h.workspaceRoot,
            folderPath: repoWithWt,
          }),
        })
      ).json()) as { canDelete: boolean; blockers: Array<{ code: string }> };
      assert.equal(wtPre.canDelete, false);
      assert.ok(wtPre.blockers.some((b) => b.code === "linked_worktrees"));

      const wtDel = await fetch(`${h.base}/api/workbench/repos/folder-delete`, {
        method: "POST",
        headers: h.writeHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          workspaceRoot: h.workspaceRoot,
          folderPath: repoWithWt,
          confirmName: "repo-wt",
          force: true,
        }),
      });
      assert.equal(wtDel.status, 409);
      assert.equal(fs.existsSync(repoWithWt), true);

      // 2. Process occupancy blocks deletion
      const occupiedDir = path.join(h.workspaceRoot, "plain-occupied");
      fs.mkdirSync(occupiedDir, { recursive: true });
      const fakePidDir = path.join(h.procRoot, "424242");
      fs.mkdirSync(fakePidDir, { recursive: true });
      fs.symlinkSync(occupiedDir, path.join(fakePidDir, "cwd"));
      fs.writeFileSync(path.join(fakePidDir, "comm"), "bash\n", "utf8");

      const occPre = (await (
        await fetch(`${h.base}/api/workbench/repos/folder-delete/preflight`, {
          method: "POST",
          headers: h.writeHeaders,
          body: JSON.stringify({
            environmentId: "env-local",
            workspaceRoot: h.workspaceRoot,
            folderPath: occupiedDir,
          }),
        })
      ).json()) as {
        canDelete: boolean;
        blockers: Array<{ code: string }>;
        occupyingPids: number[];
      };
      assert.equal(occPre.canDelete, false);
      assert.deepEqual(occPre.occupyingPids, [424242]);
      assert.ok(occPre.blockers.some((b) => b.code === "process_occupied"));

      // 3. Symlink, workspaceRoot self, and outside directory are blocked
      const symLink = path.join(h.workspaceRoot, "sym-repo");
      fs.symlinkSync(h.outsideDir, symLink);

      for (const [targetPath, expectedCode] of [
        [symLink, "symlink_not_supported"],
        [h.workspaceRoot, "workspace_root_self"],
        [h.outsideDir, "outside_workspace"],
      ] as const) {
        const res = (await (
          await fetch(`${h.base}/api/workbench/repos/folder-delete/preflight`, {
            method: "POST",
            headers: h.writeHeaders,
            body: JSON.stringify({
              environmentId: "env-local",
              workspaceRoot: h.workspaceRoot,
              folderPath: targetPath,
            }),
          })
        ).json()) as { canDelete: boolean; blockers: Array<{ code: string }> };
        assert.equal(res.canDelete, false);
        assert.equal(res.blockers[0]?.code, expectedCode);
      }

      // 4. Read-only session gets 403
      h.setPermissions(new Set(["orchestration:read"]));
      const roRes = await fetch(`${h.base}/api/workbench/repos/folder-delete/preflight`, {
        method: "POST",
        headers: h.writeHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          workspaceRoot: h.workspaceRoot,
          folderPath: occupiedDir,
        }),
      });
      assert.equal(roRes.status, 403);
    } finally {
      await h.close();
    }
  });
});
