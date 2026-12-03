import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import type { Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { LocalEnvironmentResolver, SessionAuthenticator } from "../src/auth.ts";
import type { SidecarConfig } from "../src/config.ts";
import { SidecarError } from "../src/errors.ts";
import { createServer } from "../src/server.ts";
import type { Installer } from "../src/skills/installer.ts";
import type { SkillsShService } from "../src/skills/skills-sh.ts";
import type { ThreadLaunchRelationReader } from "../src/state/ThreadLaunchRelations.ts";
import {
  WorktreeAddBranchService,
  type WorktreeAddBranchServiceOptions,
} from "../src/worktree/addBranch.ts";
import { jsonResponse, recordingFetch } from "./helpers.ts";

function git(cwd: string, args: readonly string[]): string {
  return execFileSync("git", [...args], {
    cwd,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      GIT_AUTHOR_NAME: "Test User",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test User",
      GIT_COMMITTER_EMAIL: "test@example.com",
      LANGUAGE: "C",
    },
  });
}

function tryGitConfig(cwd: string, key: string): string | null {
  try {
    return git(cwd, ["config", "--get", "--", key]).trim();
  } catch {
    return null;
  }
}

function initGitRepo(
  repoPath: string,
  files: Readonly<Record<string, string>> = { "README.md": "hello\n" },
  initialBranch = "main",
): void {
  fs.mkdirSync(repoPath, { recursive: true });
  git(repoPath, ["init", "-b", initialBranch]);
  for (const [relativePath, content] of Object.entries(files)) {
    const fullPath = path.join(repoPath, relativePath);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, content, "utf8");
  }
  git(repoPath, ["add", "-A"]);
  git(repoPath, ["commit", "-m", "initial commit"]);
}

function commitFile(
  repoPath: string,
  relativePath: string,
  content: string,
  message: string,
): string {
  const fullPath = path.join(repoPath, relativePath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, content, "utf8");
  git(repoPath, ["add", relativePath]);
  git(repoPath, ["commit", "-m", message]);
  return git(repoPath, ["rev-parse", "HEAD"]).trim();
}

function createSchemaDb(databasePath: string): DatabaseSync {
  const db = new DatabaseSync(databasePath);
  db.exec(`
    PRAGMA journal_mode = DELETE;

    CREATE TABLE task_folders (
      root TEXT PRIMARY KEY,
      real_root TEXT NOT NULL,
      project_id TEXT NOT NULL,
      project_root TEXT NOT NULL,
      anchor TEXT NOT NULL,
      project_path TEXT NOT NULL,
      project_is_worktree INTEGER NOT NULL,
      repositories_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL
    );

    CREATE TABLE orchestration_v2_projection_threads (
      thread_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      title TEXT NOT NULL,
      default_provider TEXT NOT NULL,
      runtime_mode TEXT NOT NULL,
      interaction_mode TEXT NOT NULL,
      active_provider_thread_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      archived_at TEXT,
      deleted_at TEXT,
      payload_json TEXT NOT NULL
    );
  `);
  return db;
}

function sha256File(filePath: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

interface FixtureContext {
  readonly tempRoot: string;
  readonly databasePath: string;
  readonly workbenchDataDir: string;
  readonly workspaceAnchor: string;
  readonly projectRoot: string;
  readonly existingRepoPath: string;
  readonly targetRepoPath: string;
  readonly targetBareRemotePath: string;
  readonly outsideRepoPath: string;
  readonly taskFolderRoot: string;
  readonly projectWorktreePath: string;
  readonly existingWorktreePath: string;
  readonly threadId: string;
  readonly dbBranch: string;
  readonly makeService: (
    overrides?: Partial<WorktreeAddBranchServiceOptions>,
  ) => WorktreeAddBranchService;
  readonly withDb: <T>(fn: (db: DatabaseSync) => T) => T;
}

async function withFixture(run: (ctx: FixtureContext) => Promise<void>): Promise<void> {
  const tempRoot = fs.realpathSync(
    await fsp.mkdtemp(path.join(os.tmpdir(), "workbench-wt-add-branch-")),
  );
  try {
    const databasePath = path.join(tempRoot, "statev2.sqlite");
    const workbenchDataDir = path.join(tempRoot, "workbench-data");
    fs.mkdirSync(workbenchDataDir, { recursive: true });

    const workspaceAnchor = path.join(tempRoot, "workspace");
    const projectRoot = path.join(workspaceAnchor, "app");
    const existingRepoPath = path.join(projectRoot, "core");
    const targetRepoPath = path.join(workspaceAnchor, "service-a");
    const targetBareRemotePath = path.join(tempRoot, "remotes", "service-a.git");
    const outsideRepoPath = path.join(tempRoot, "outside-repo");

    fs.mkdirSync(projectRoot, { recursive: true });
    initGitRepo(existingRepoPath, { "README.md": "core\n" });
    initGitRepo(outsideRepoPath, { "README.md": "outside\n" });

    // Create target repo with a local bare remote and multiple branches.
    fs.mkdirSync(path.dirname(targetBareRemotePath), { recursive: true });
    git(tempRoot, ["init", "--bare", targetBareRemotePath]);
    initGitRepo(targetRepoPath, { "README.md": "service-a main\n" }, "main");
    git(targetRepoPath, ["remote", "add", "origin", targetBareRemotePath]);
    git(targetRepoPath, ["push", "-u", "origin", "main"]);
    git(targetBareRemotePath, ["symbolic-ref", "HEAD", "refs/heads/main"]);

    // Create a local `dev` branch with a distinct commit.
    git(targetRepoPath, ["checkout", "-b", "dev"]);
    commitFile(targetRepoPath, "dev.txt", "dev commit\n", "dev commit");

    // Create a remote `release/2.0` branch and push it, then remove local `release/2.0`.
    git(targetRepoPath, ["checkout", "-b", "release/2.0", "main"]);
    commitFile(targetRepoPath, "release.txt", "release 2.0\n", "release 2.0 commit");
    git(targetRepoPath, ["push", "origin", "release/2.0"]);
    git(targetRepoPath, ["checkout", "main"]);
    git(targetRepoPath, ["branch", "-D", "release/2.0"]);
    git(targetRepoPath, ["remote", "set-head", "origin", "main"]);

    const dbBranch = "t3/original-branch";
    const taskFolderRoot = path.join(tempRoot, "worktrees", "task-1");
    const projectWorktreePath = path.join(taskFolderRoot, "app");
    const existingWorktreePath = path.join(projectWorktreePath, "core");
    fs.mkdirSync(path.dirname(existingWorktreePath), { recursive: true });
    git(existingRepoPath, ["worktree", "add", "-b", dbBranch, existingWorktreePath, "HEAD"]);

    const repositories = [
      { repositoryPath: existingRepoPath, worktreePath: existingWorktreePath, name: "core" },
    ];
    const threadId = "thread-add-1";
    const now = "2026-12-03T00:00:00.000Z";

    const db = createSchemaDb(databasePath);
    try {
      db.prepare(
        `INSERT INTO task_folders (
          root, real_root, project_id, project_root, anchor, project_path,
          project_is_worktree, repositories_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        taskFolderRoot,
        fs.realpathSync(taskFolderRoot),
        "proj-1",
        projectRoot,
        workspaceAnchor,
        projectWorktreePath,
        0,
        JSON.stringify(repositories),
        now,
      );

      db.prepare(
        `INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)`,
      ).run(
        threadId,
        "proj-1",
        "Add Repo Thread",
        "codex",
        "full-access",
        "default",
        null,
        now,
        now,
        JSON.stringify({ id: threadId, worktreePath: projectWorktreePath, branch: dbBranch }),
      );
    } finally {
      db.close();
    }

    const ctx: FixtureContext = {
      tempRoot,
      databasePath,
      workbenchDataDir,
      workspaceAnchor,
      projectRoot,
      existingRepoPath,
      targetRepoPath,
      targetBareRemotePath,
      outsideRepoPath,
      taskFolderRoot,
      projectWorktreePath,
      existingWorktreePath,
      threadId,
      dbBranch,
      makeService: (overrides = {}) =>
        new WorktreeAddBranchService({
          databasePath,
          ...overrides,
        }),
      withDb: (fn) => {
        const handle = new DatabaseSync(databasePath);
        try {
          return fn(handle);
        } finally {
          handle.close();
        }
      },
    };
    await run(ctx);
  } finally {
    await fsp.rm(tempRoot, { recursive: true, force: true });
  }
}

test("inspect-add-branch resolves renamed checkout branch, DB fallback, default branch, existing branch, and rejects invalid targets", async () => {
  await withFixture(async (ctx) => {
    const service = ctx.makeService();

    // 1. Rename active checkout branch; inspect must prefer checkout HEAD over DB branch.
    git(ctx.existingWorktreePath, ["branch", "-m", ctx.dbBranch, "feat/renamed-branch"]);
    const renamedInspect = await service.inspectAddBranch({
      threadId: ctx.threadId,
      worktreePath: ctx.projectWorktreePath,
      repositoryPath: ctx.targetRepoPath,
    });
    assert.deepEqual(renamedInspect, {
      threadBranch: "feat/renamed-branch",
      threadBranchAlreadyExists: false,
      defaultBranch: "main",
    });

    // 2. Existing same-named branch in target repo is detected.
    git(ctx.targetRepoPath, ["branch", "feat/renamed-branch", "main"]);
    const existsInspect = await service.inspectAddBranch({
      threadId: ctx.threadId,
      worktreePath: ctx.projectWorktreePath,
      repositoryPath: ctx.targetRepoPath,
    });
    assert.equal(existsInspect.threadBranchAlreadyExists, true);
    git(ctx.targetRepoPath, ["branch", "-D", "feat/renamed-branch"]);

    // 3. Detached HEAD in active checkout falls back to DB thread branch.
    git(ctx.existingWorktreePath, ["checkout", "--detach", "HEAD"]);
    const fallbackInspect = await service.inspectAddBranch({
      threadId: ctx.threadId,
      worktreePath: ctx.projectWorktreePath,
      repositoryPath: ctx.targetRepoPath,
    });
    assert.equal(fallbackInspect.threadBranch, ctx.dbBranch);
    assert.equal(fallbackInspect.threadBranchAlreadyExists, false);

    // 4. Default branch falls back to current branch when refs/remotes/origin/HEAD is absent.
    git(ctx.targetRepoPath, ["symbolic-ref", "-d", "refs/remotes/origin/HEAD"]);
    git(ctx.targetRepoPath, ["checkout", "dev"]);
    const noOriginHeadInspect = await service.inspectAddBranch({
      threadId: ctx.threadId,
      worktreePath: ctx.projectWorktreePath,
      repositoryPath: ctx.targetRepoPath,
    });
    assert.equal(noOriginHeadInspect.defaultBranch, "dev");

    // 5. Repository already in task_folders.repositories -> 409
    await assert.rejects(
      () =>
        service.inspectAddBranch({
          threadId: ctx.threadId,
          worktreePath: ctx.projectWorktreePath,
          repositoryPath: ctx.existingRepoPath,
        }),
      (error: unknown) =>
        error instanceof SidecarError &&
        error.status === 409 &&
        error.code === "repository_already_in_task_folder",
    );

    // 6. Repository outside taskFolder.anchor -> 400
    await assert.rejects(
      () =>
        service.inspectAddBranch({
          threadId: ctx.threadId,
          worktreePath: ctx.projectWorktreePath,
          repositoryPath: ctx.outsideRepoPath,
        }),
      (error: unknown) =>
        error instanceof SidecarError &&
        error.status === 400 &&
        error.code === "repository_outside_anchor",
    );

    // 7. Non-git directory -> 400
    const nonGitDir = path.join(ctx.workspaceAnchor, "plain-folder");
    fs.mkdirSync(nonGitDir, { recursive: true });
    await assert.rejects(
      () =>
        service.inspectAddBranch({
          threadId: ctx.threadId,
          worktreePath: ctx.projectWorktreePath,
          repositoryPath: nonGitDir,
        }),
      (error: unknown) =>
        error instanceof SidecarError &&
        error.status === 400 &&
        error.code === "invalid_repository",
    );
  });
});

test("prepare-add-branch supports local and remote base refs, writes merge-base config, preserves existing branches, validates baseRef, and keeps SQLite read-only", async () => {
  await withFixture(async (ctx) => {
    const service = ctx.makeService();
    const dbHashBefore = sha256File(ctx.databasePath);

    // Make SQLite file read-only to guarantee zero writes to statev2.sqlite.
    fs.chmodSync(ctx.databasePath, 0o444);
    try {
      // 1. Local base branch `dev`
      const devSha = git(ctx.targetRepoPath, ["rev-parse", "refs/heads/dev^{commit}"]).trim();
      const localPrepared = await service.prepareAddBranch({
        threadId: ctx.threadId,
        worktreePath: ctx.projectWorktreePath,
        repositoryPath: ctx.targetRepoPath,
        baseRef: "dev",
        isRemote: false,
      });
      assert.deepEqual(localPrepared, {
        prepared: true,
        alreadyExists: false,
        threadBranch: ctx.dbBranch,
        baseRef: "dev",
        commitSha: devSha,
      });
      assert.equal(
        git(ctx.targetRepoPath, ["rev-parse", `refs/heads/${ctx.dbBranch}^{commit}`]).trim(),
        devSha,
      );
      assert.equal(tryGitConfig(ctx.targetRepoPath, `branch.${ctx.dbBranch}.remote`), null);
      assert.equal(tryGitConfig(ctx.targetRepoPath, `branch.${ctx.dbBranch}.merge`), null);
      assert.equal(tryGitConfig(ctx.targetRepoPath, `branch.${ctx.dbBranch}.t3-merge-base`), "dev");
      assert.equal(
        tryGitConfig(ctx.targetRepoPath, `branch.${ctx.dbBranch}.t3-merge-base-ref`),
        null,
      );

      // 2. Existing same-named branch is never overwritten
      const existingResult = await service.prepareAddBranch({
        threadId: ctx.threadId,
        worktreePath: ctx.projectWorktreePath,
        repositoryPath: ctx.targetRepoPath,
        baseRef: "main",
        isRemote: false,
      });
      assert.deepEqual(existingResult, {
        prepared: false,
        alreadyExists: true,
        threadBranch: ctx.dbBranch,
        baseRef: null,
        commitSha: null,
      });
      assert.equal(
        git(ctx.targetRepoPath, ["rev-parse", `refs/heads/${ctx.dbBranch}^{commit}`]).trim(),
        devSha,
      );

      // Delete created branch so we can test remote base branch next.
      git(ctx.targetRepoPath, ["branch", "-D", ctx.dbBranch]);

      // 3. Push a new commit to the bare remote `release/2.0` from another clone,
      // then verify `prepareAddBranch` fetches and starts from the updated remote commit.
      const pusherDir = path.join(ctx.tempRoot, "pusher");
      git(ctx.tempRoot, ["clone", ctx.targetBareRemotePath, pusherDir]);
      git(pusherDir, ["checkout", "-b", "release/2.0", "origin/release/2.0"]);
      const updatedRemoteSha = commitFile(
        pusherDir,
        "remote-update.txt",
        "fresh from remote\n",
        "remote update",
      );
      git(pusherDir, ["push", "origin", "release/2.0"]);

      const remotePrepared = await service.prepareAddBranch({
        threadId: ctx.threadId,
        worktreePath: ctx.projectWorktreePath,
        repositoryPath: ctx.targetRepoPath,
        baseRef: "origin/release/2.0",
        isRemote: true,
      });
      assert.deepEqual(remotePrepared, {
        prepared: true,
        alreadyExists: false,
        threadBranch: ctx.dbBranch,
        baseRef: "origin/release/2.0",
        commitSha: updatedRemoteSha,
      });
      assert.equal(
        git(ctx.targetRepoPath, ["rev-parse", `refs/heads/${ctx.dbBranch}^{commit}`]).trim(),
        updatedRemoteSha,
      );
      assert.equal(tryGitConfig(ctx.targetRepoPath, `branch.${ctx.dbBranch}.remote`), null);
      assert.equal(tryGitConfig(ctx.targetRepoPath, `branch.${ctx.dbBranch}.merge`), null);
      assert.equal(
        tryGitConfig(ctx.targetRepoPath, `branch.${ctx.dbBranch}.t3-merge-base`),
        "release/2.0",
      );
      assert.equal(
        tryGitConfig(ctx.targetRepoPath, `branch.${ctx.dbBranch}.t3-merge-base-ref`),
        "refs/remotes/origin/release/2.0",
      );

      // 4. Offline / unreachable remote degrades gracefully to local refs/remotes/<baseRef>
      git(ctx.targetRepoPath, ["branch", "-D", ctx.dbBranch]);
      git(ctx.targetRepoPath, [
        "remote",
        "set-url",
        "origin",
        path.join(ctx.tempRoot, "nonexistent-remote.git"),
      ]);
      const offlinePrepared = await service.prepareAddBranch({
        threadId: ctx.threadId,
        worktreePath: ctx.projectWorktreePath,
        repositoryPath: ctx.targetRepoPath,
        baseRef: "origin/release/2.0",
        isRemote: true,
      });
      assert.equal(offlinePrepared.prepared, true);
      assert.equal(offlinePrepared.commitSha, updatedRemoteSha);

      // 5. Invalid baseRef values return 400 invalid_base_branch
      git(ctx.targetRepoPath, ["branch", "-D", ctx.dbBranch]);
      const invalidBaseRefs = [
        "",
        "   ",
        "dev branch",
        "dev\nmain",
        "-main",
        "main..dev",
        "HEAD",
        "bad@{ref}",
        "does-not-exist",
      ];
      for (const badRef of invalidBaseRefs) {
        await assert.rejects(
          () =>
            service.prepareAddBranch({
              threadId: ctx.threadId,
              worktreePath: ctx.projectWorktreePath,
              repositoryPath: ctx.targetRepoPath,
              baseRef: badRef,
              isRemote: false,
            }),
          (error: unknown) =>
            error instanceof SidecarError &&
            error.status === 400 &&
            error.code === "invalid_base_branch",
          `expected invalid_base_branch for ${JSON.stringify(badRef)}`,
        );
      }

      // 6. SQLite file hash unchanged
      assert.equal(sha256File(ctx.databasePath), dbHashBefore);
    } finally {
      fs.chmodSync(ctx.databasePath, 0o644);
    }
  });
});

test("cleanup-add-branch only deletes branches prepared by this sidecar with matching SHA and not checked out", async () => {
  await withFixture(async (ctx) => {
    const service = ctx.makeService();

    // 1. Refuses to delete a branch not prepared by this sidecar
    const mainSha = git(ctx.targetRepoPath, ["rev-parse", "refs/heads/main^{commit}"]).trim();
    git(ctx.targetRepoPath, ["branch", "pre-existing", mainSha]);
    const unrecordedCleanup = await service.cleanupAddBranch({
      repositoryPath: ctx.targetRepoPath,
      threadBranch: "pre-existing",
      commitSha: mainSha,
    });
    assert.deepEqual(unrecordedCleanup, { cleaned: false });
    assert.equal(
      git(ctx.targetRepoPath, ["rev-parse", "--verify", "refs/heads/pre-existing^{commit}"]).trim(),
      mainSha,
    );

    // 2. Prepare branch -> cleanup succeeds and removes branch + config
    const prepared1 = await service.prepareAddBranch({
      threadId: ctx.threadId,
      worktreePath: ctx.projectWorktreePath,
      repositoryPath: ctx.targetRepoPath,
      baseRef: "dev",
      isRemote: false,
    });
    assert.equal(prepared1.prepared, true);
    assert.ok(prepared1.commitSha);

    const cleaned1 = await service.cleanupAddBranch({
      repositoryPath: ctx.targetRepoPath,
      threadBranch: prepared1.threadBranch,
      commitSha: prepared1.commitSha,
    });
    assert.deepEqual(cleaned1, { cleaned: true });
    assert.throws(() =>
      git(ctx.targetRepoPath, ["show-ref", "--verify", `refs/heads/${prepared1.threadBranch}`]),
    );
    assert.equal(
      tryGitConfig(ctx.targetRepoPath, `branch.${prepared1.threadBranch}.t3-merge-base`),
      null,
    );

    // Second cleanup of same branch returns cleaned: false (already removed from map)
    const cleanedAgain = await service.cleanupAddBranch({
      repositoryPath: ctx.targetRepoPath,
      threadBranch: prepared1.threadBranch,
      commitSha: prepared1.commitSha,
    });
    assert.deepEqual(cleanedAgain, { cleaned: false });

    // 3. Refuses cleanup when branch HEAD has moved to a different commit SHA
    const prepared2 = await service.prepareAddBranch({
      threadId: ctx.threadId,
      worktreePath: ctx.projectWorktreePath,
      repositoryPath: ctx.targetRepoPath,
      baseRef: "dev",
      isRemote: false,
    });
    assert.ok(prepared2.commitSha);
    // Move branch ref to `main` (simulating a commit/move)
    git(ctx.targetRepoPath, ["branch", "-f", prepared2.threadBranch, "main"]);
    const movedCleanup = await service.cleanupAddBranch({
      repositoryPath: ctx.targetRepoPath,
      threadBranch: prepared2.threadBranch,
      commitSha: prepared2.commitSha,
    });
    assert.deepEqual(movedCleanup, { cleaned: false });
    assert.equal(
      git(ctx.targetRepoPath, [
        "rev-parse",
        `refs/heads/${prepared2.threadBranch}^{commit}`,
      ]).trim(),
      mainSha,
    );
    git(ctx.targetRepoPath, ["branch", "-D", prepared2.threadBranch]);

    // 4. Refuses cleanup when branch is checked out in a worktree (even with matching SHA)
    const prepared3 = await service.prepareAddBranch({
      threadId: ctx.threadId,
      worktreePath: ctx.projectWorktreePath,
      repositoryPath: ctx.targetRepoPath,
      baseRef: "dev",
      isRemote: false,
    });
    assert.ok(prepared3.commitSha);
    const checkedOutWt = path.join(ctx.tempRoot, "temp-wt-checkout");
    git(ctx.targetRepoPath, ["worktree", "add", checkedOutWt, prepared3.threadBranch]);
    try {
      const checkedOutCleanup = await service.cleanupAddBranch({
        repositoryPath: ctx.targetRepoPath,
        threadBranch: prepared3.threadBranch,
        commitSha: prepared3.commitSha,
      });
      assert.deepEqual(checkedOutCleanup, { cleaned: false });
      assert.equal(
        git(ctx.targetRepoPath, [
          "rev-parse",
          `refs/heads/${prepared3.threadBranch}^{commit}`,
        ]).trim(),
        prepared3.commitSha,
      );
    } finally {
      git(ctx.targetRepoPath, ["worktree", "remove", "--force", checkedOutWt]);
    }
  });
});

test("HTTP routes enforce source-control:write, JSON Content-Type, local environment, and execute inspect/prepare/cleanup", async () => {
  await withFixture(async (ctx) => {
    const permissionsState: { permissions: string[] } = {
      permissions: ["orchestration:read"],
    };
    const config: SidecarConfig = {
      host: "127.0.0.1",
      port: 0,
      t3ServerOrigin: "http://127.0.0.1:5733",
      t3StateDir: ctx.tempRoot,
      t3DatabasePath: ctx.databasePath,
      workbenchDataDir: ctx.workbenchDataDir,
      homeDir: ctx.tempRoot,
      magpieBaseUrl: "http://127.0.0.1:3881",
      magpieWebKey: null,
      magpieConfigDir: ctx.tempRoot,
      magpieLibraryDir: ctx.tempRoot,
      allowedOrigins: [],
      trustedProxyProto: false,
      githubToken: null,
      geminiTestOrigin: null,
      fetchTimeoutMs: 5000,
    };
    const localEnvironment = new LocalEnvironmentResolver({
      origin: config.t3ServerOrigin,
      fetchImpl: recordingFetch(() => jsonResponse({ environmentId: "env-local" })).fetch,
      cacheTtlMs: 10,
    });
    const auth = new SessionAuthenticator({
      origin: config.t3ServerOrigin,
      fetchImpl: recordingFetch(() =>
        jsonResponse({ authenticated: true, permissions: permissionsState.permissions }),
      ).fetch,
    });
    const server: Server = createServer({
      config,
      skills: {} as SkillsShService,
      installer: {} as Installer,
      auth,
      localEnvironment,
      threadLaunchRelations: {} as ThreadLaunchRelationReader,
      worktreeAddBranch: ctx.makeService(),
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    const baseUrl = `http://127.0.0.1:${String(port)}`;

    try {
      const inspectPayload = {
        environmentId: "env-local",
        threadId: ctx.threadId,
        worktreePath: ctx.projectWorktreePath,
        repositoryPath: ctx.targetRepoPath,
      };

      // Missing source-control:write -> 403
      const forbiddenRes = await fetch(`${baseUrl}/api/workbench/worktree/inspect-add-branch`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: baseUrl,
          cookie: "t3=session",
        },
        body: JSON.stringify(inspectPayload),
      });
      assert.equal(forbiddenRes.status, 403);

      // Grant source-control:write
      permissionsState.permissions = ["orchestration:read", "source-control:write"];

      // Missing JSON Content-Type -> 415
      const badContentTypeRes = await fetch(
        `${baseUrl}/api/workbench/worktree/inspect-add-branch`,
        {
          method: "POST",
          headers: {
            "content-type": "text/plain",
            origin: baseUrl,
            cookie: "t3=session",
          },
          body: JSON.stringify(inspectPayload),
        },
      );
      assert.equal(badContentTypeRes.status, 415);

      // Non-local environment -> 400
      const remoteEnvRes = await fetch(`${baseUrl}/api/workbench/worktree/inspect-add-branch`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: baseUrl,
          cookie: "t3=session",
        },
        body: JSON.stringify({ ...inspectPayload, environmentId: "env-remote" }),
      });
      assert.equal(remoteEnvRes.status, 400);

      // GET -> 405
      const methodRes = await fetch(`${baseUrl}/api/workbench/worktree/inspect-add-branch`, {
        method: "GET",
        headers: {
          origin: baseUrl,
          cookie: "t3=session",
        },
      });
      assert.equal(methodRes.status, 405);

      // inspect-add-branch -> 200
      const inspectRes = await fetch(`${baseUrl}/api/workbench/worktree/inspect-add-branch`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: baseUrl,
          cookie: "t3=session",
        },
        body: JSON.stringify(inspectPayload),
      });
      assert.equal(inspectRes.status, 200);
      const inspectBody = (await inspectRes.json()) as {
        threadBranch: string;
        threadBranchAlreadyExists: boolean;
        defaultBranch: string | null;
      };
      assert.deepEqual(inspectBody, {
        threadBranch: ctx.dbBranch,
        threadBranchAlreadyExists: false,
        defaultBranch: "main",
      });

      // prepare-add-branch -> 200
      const prepareRes = await fetch(`${baseUrl}/api/workbench/worktree/prepare-add-branch`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: baseUrl,
          cookie: "t3=session",
        },
        body: JSON.stringify({
          ...inspectPayload,
          baseRef: "dev",
          isRemote: false,
        }),
      });
      assert.equal(prepareRes.status, 200);
      const prepareBody = (await prepareRes.json()) as {
        prepared: boolean;
        alreadyExists: boolean;
        threadBranch: string;
        baseRef: string | null;
        commitSha: string | null;
      };
      assert.equal(prepareBody.prepared, true);
      assert.equal(prepareBody.alreadyExists, false);
      assert.equal(prepareBody.threadBranch, ctx.dbBranch);
      assert.ok(prepareBody.commitSha);

      // cleanup-add-branch -> 200
      const cleanupRes = await fetch(`${baseUrl}/api/workbench/worktree/cleanup-add-branch`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: baseUrl,
          cookie: "t3=session",
        },
        body: JSON.stringify({
          environmentId: "env-local",
          repositoryPath: ctx.targetRepoPath,
          threadBranch: prepareBody.threadBranch,
          commitSha: prepareBody.commitSha,
        }),
      });
      assert.equal(cleanupRes.status, 200);
      const cleanupBody = (await cleanupRes.json()) as { cleaned: boolean };
      assert.deepEqual(cleanupBody, { cleaned: true });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
