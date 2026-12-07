import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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
  WorktreeRemovalService,
  type WorktreeRemovalServiceOptions,
} from "../src/worktree/service.ts";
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

function initGitRepo(
  repoPath: string,
  files: Readonly<Record<string, string>> = { "README.md": "hello\n" },
): void {
  fs.mkdirSync(repoPath, { recursive: true });
  git(repoPath, ["init", "-b", "main"]);
  for (const [relativePath, content] of Object.entries(files)) {
    const fullPath = path.join(repoPath, relativePath);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, content, "utf8");
  }
  git(repoPath, ["add", "-A"]);
  git(repoPath, ["commit", "-m", "initial commit"]);
}

function createSchemaDb(databasePath: string): DatabaseSync {
  const db = new DatabaseSync(databasePath);
  db.exec(`
    PRAGMA journal_mode = WAL;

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

    CREATE TABLE orchestration_v2_projection_runs (
      run_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      ordinal INTEGER NOT NULL,
      provider TEXT NOT NULL,
      provider_thread_id TEXT,
      status TEXT NOT NULL,
      requested_at TEXT NOT NULL,
      completed_at TEXT,
      payload_json TEXT NOT NULL
    );

    CREATE TABLE orchestration_v2_projection_runtime_requests (
      runtime_request_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      node_id TEXT NOT NULL,
      provider_turn_id TEXT,
      kind TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      resolved_at TEXT,
      payload_json TEXT NOT NULL
    );

    CREATE TABLE orchestration_v2_projection_provider_threads (
      provider_thread_id TEXT PRIMARY KEY,
      thread_id TEXT,
      owner_node_id TEXT,
      provider TEXT NOT NULL,
      provider_session_id TEXT,
      status TEXT NOT NULL,
      first_run_ordinal INTEGER,
      last_run_ordinal INTEGER,
      updated_at TEXT NOT NULL,
      payload_json TEXT NOT NULL
    );

    CREATE TABLE orchestration_v2_projection_turn_items (
      turn_item_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      run_id TEXT,
      node_id TEXT,
      provider_thread_id TEXT,
      provider_turn_id TEXT,
      parent_item_id TEXT,
      ordinal INTEGER NOT NULL,
      type TEXT NOT NULL,
      status TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      payload_json TEXT NOT NULL
    );

    CREATE TABLE orchestration_v2_projection_subagents (
      subagent_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      run_id TEXT,
      parent_node_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      provider_thread_id TEXT,
      child_thread_id TEXT,
      origin TEXT NOT NULL,
      status TEXT NOT NULL,
      started_at TEXT,
      completed_at TEXT,
      updated_at TEXT NOT NULL,
      payload_json TEXT NOT NULL
    );

    CREATE TABLE orchestration_v2_effect_outbox (
      effect_id TEXT PRIMARY KEY,
      command_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      effect_type TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      status TEXT NOT NULL,
      attempt_count INTEGER NOT NULL DEFAULT 0,
      available_at TEXT NOT NULL,
      lease_owner TEXT,
      lease_expires_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT,
      last_error TEXT
    );
  `);
  return db;
}

interface FixtureContext {
  readonly tempRoot: string;
  readonly databasePath: string;
  readonly workbenchDataDir: string;
  readonly procRoot: string;
  readonly projectRoot: string;
  readonly apiRepoPath: string;
  readonly webRepoPath: string;
  readonly sharedRepoPath: string;
  readonly taskFolderRoot: string;
  readonly projectWorktreePath: string;
  readonly apiWorktreePath: string;
  readonly webWorktreePath: string;
  readonly sharedWorktreePath: string;
  readonly threadId: string;
  readonly branch: string;
  readonly makeService: (
    overrides?: Partial<WorktreeRemovalServiceOptions>,
  ) => WorktreeRemovalService;
  readonly withDb: <T>(fn: (db: DatabaseSync) => T) => T;
}

async function withFixture(run: (ctx: FixtureContext) => Promise<void>): Promise<void> {
  const tempRoot = fs.realpathSync(
    await fsp.mkdtemp(path.join(os.tmpdir(), "workbench-wt-removal-")),
  );
  try {
    const databasePath = path.join(tempRoot, "statev2.sqlite");
    const workbenchDataDir = path.join(tempRoot, "workbench-data");
    const procRoot = path.join(tempRoot, "fake-proc");
    fs.mkdirSync(workbenchDataDir, { recursive: true });
    fs.mkdirSync(procRoot, { recursive: true });

    const workspaceAnchor = path.join(tempRoot, "repos");
    const projectRoot = path.join(workspaceAnchor, "app");
    const apiRepoPath = path.join(projectRoot, "services", "api");
    const webRepoPath = path.join(projectRoot, "web");
    const sharedRepoPath = path.join(workspaceAnchor, "shared");

    fs.mkdirSync(projectRoot, { recursive: true });
    initGitRepo(apiRepoPath, {
      "README.md": "api\n",
      ".gitignore": ".env*\nnode_modules/\n",
    });
    initGitRepo(webRepoPath, { "README.md": "web\n" });
    initGitRepo(sharedRepoPath, { "README.md": "shared\n" });

    const branch = "t3/feature-remove";
    const taskFolderRoot = path.join(tempRoot, "worktrees", "task-1");
    const projectWorktreePath = path.join(taskFolderRoot, "app");
    const apiWorktreePath = path.join(projectWorktreePath, "services", "api");
    const webWorktreePath = path.join(projectWorktreePath, "web");
    const sharedWorktreePath = path.join(taskFolderRoot, "shared");

    fs.mkdirSync(path.dirname(apiWorktreePath), { recursive: true });
    fs.mkdirSync(path.dirname(webWorktreePath), { recursive: true });
    fs.mkdirSync(path.dirname(sharedWorktreePath), { recursive: true });

    git(apiRepoPath, ["worktree", "add", "-b", branch, apiWorktreePath, "HEAD"]);
    git(webRepoPath, ["worktree", "add", "-b", branch, webWorktreePath, "HEAD"]);
    git(sharedRepoPath, ["worktree", "add", "-b", branch, sharedWorktreePath, "HEAD"]);

    const repositories = [
      { repositoryPath: apiRepoPath, worktreePath: apiWorktreePath, name: "api" },
      { repositoryPath: webRepoPath, worktreePath: webWorktreePath, name: "web" },
      { repositoryPath: sharedRepoPath, worktreePath: sharedWorktreePath, name: "shared" },
    ];
    const threadId = "thread-main";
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
        "project-1",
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
        "project-1",
        "Main Worktree Thread",
        "codex",
        "full-access",
        "default",
        "provider-thread-1",
        now,
        now,
        JSON.stringify({ id: threadId, worktreePath: projectWorktreePath, branch }),
      );

      db.prepare(
        `INSERT INTO orchestration_v2_projection_runs (
          run_id, thread_id, ordinal, provider, provider_thread_id, status,
          requested_at, completed_at, payload_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        "run-1",
        threadId,
        1,
        "codex",
        "provider-thread-1",
        "completed",
        now,
        now,
        JSON.stringify({ id: "run-1", status: "completed" }),
      );
    } finally {
      db.close();
    }

    const ctx: FixtureContext = {
      tempRoot,
      databasePath,
      workbenchDataDir,
      procRoot,
      projectRoot,
      apiRepoPath,
      webRepoPath,
      sharedRepoPath,
      taskFolderRoot,
      projectWorktreePath,
      apiWorktreePath,
      webWorktreePath,
      sharedWorktreePath,
      threadId,
      branch,
      makeService: (overrides = {}) =>
        new WorktreeRemovalService({
          databasePath,
          workbenchDataDir,
          procRoot,
          ...overrides,
        }),
      withDb: <T>(fn: (d: DatabaseSync) => T): T => {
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

test("clean subrepo removal updates DB, deletes worktree, cleans empty intermediate dirs, preserves branch and creates no symlink", async () => {
  await withFixture(async (ctx) => {
    const service = ctx.makeService();

    const preflight = await service.preflight({
      threadId: ctx.threadId,
      worktreePath: ctx.projectWorktreePath,
      repositoryPath: ctx.apiRepoPath,
    });
    assert.equal(preflight.canRemove, true);
    assert.deepEqual(preflight.blockers, []);
    assert.equal(preflight.dirtyCount, 0);
    assert.equal(preflight.ignoredCount, 0);
    assert.equal(preflight.requiresForce, false);
    assert.equal(preflight.requiresSharedConfirm, false);
    assert.equal(preflight.isOutsideProjectCwd, false);
    assert.equal(preflight.branch, ctx.branch);

    const siblingPreflight = await service.preflight({
      threadId: ctx.threadId,
      worktreePath: ctx.projectWorktreePath,
      repositoryPath: ctx.sharedRepoPath,
    });
    assert.equal(siblingPreflight.isOutsideProjectCwd, true);

    const result = await service.removeRepository({
      threadId: ctx.threadId,
      worktreePath: ctx.projectWorktreePath,
      repositoryPath: ctx.apiRepoPath,
    });
    assert.equal(result.removed, true);
    assert.equal(result.resurrected, false);
    assert.equal(result.branchPreserved, ctx.branch);
    assert.equal(result.remainingRepositories.length, 2);

    // Worktree directory and empty intermediate `services/` directory are gone.
    assert.equal(fs.existsSync(ctx.apiWorktreePath), false);
    assert.equal(fs.existsSync(path.dirname(ctx.apiWorktreePath)), false);
    // Project path, root, and remaining worktrees are preserved; no symlink was created.
    assert.equal(fs.existsSync(ctx.projectWorktreePath), true);
    assert.equal(fs.existsSync(ctx.webWorktreePath), true);
    assert.throws(() => fs.lstatSync(ctx.apiWorktreePath));

    // Local branch in source repo MUST be preserved.
    const branches = git(ctx.apiRepoPath, ["branch", "--list", ctx.branch]).trim();
    assert.match(branches, new RegExp(ctx.branch));

    // DB updated cleanly.
    const stored = ctx.withDb((db) => {
      const row = db
        .prepare("SELECT repositories_json FROM task_folders WHERE root = ?")
        .get(ctx.taskFolderRoot) as { repositories_json: string };
      return JSON.parse(row.repositories_json) as Array<{ repositoryPath: string }>;
    });
    assert.deepEqual(
      stored.map((entry) => entry.repositoryPath),
      [ctx.webRepoPath, ctx.sharedRepoPath],
    );

    // Operation log directory has no leftover op files.
    const opsDir = path.join(ctx.workbenchDataDir, "worktree-removal-ops");
    const ops = fs.existsSync(opsDir) ? fs.readdirSync(opsDir) : [];
    assert.deepEqual(ops, []);
  });
});

test("dirty worktree warns in preflight, returns 409 without force, and succeeds with single --force", async () => {
  await withFixture(async (ctx) => {
    fs.writeFileSync(path.join(ctx.apiWorktreePath, "README.md"), "modified\n", "utf8");
    fs.writeFileSync(path.join(ctx.apiWorktreePath, "untracked.txt"), "draft\n", "utf8");

    const service = ctx.makeService();
    const preflight = await service.preflight({
      threadId: ctx.threadId,
      worktreePath: ctx.projectWorktreePath,
      repositoryPath: ctx.apiRepoPath,
    });
    assert.equal(preflight.canRemove, true);
    assert.equal(preflight.requiresForce, true);
    assert.equal(preflight.dirtyCount, 2);
    assert.equal(preflight.dirtyFiles.length, 2);

    await assert.rejects(
      () =>
        service.removeRepository({
          threadId: ctx.threadId,
          worktreePath: ctx.projectWorktreePath,
          repositoryPath: ctx.apiRepoPath,
        }),
      (error: unknown) => {
        assert.ok(error instanceof SidecarError);
        assert.equal(error.status, 409);
        assert.equal(error.code, "dirty_worktree");
        assert.equal(error.details?.dirtyCount, 2);
        return true;
      },
    );
    assert.equal(fs.existsSync(ctx.apiWorktreePath), true);

    const forced = await service.removeRepository({
      threadId: ctx.threadId,
      worktreePath: ctx.projectWorktreePath,
      repositoryPath: ctx.apiRepoPath,
      force: true,
    });
    assert.equal(forced.removed, true);
    assert.equal(fs.existsSync(ctx.apiWorktreePath), false);
    assert.match(git(ctx.apiRepoPath, ["branch", "--list", ctx.branch]), new RegExp(ctx.branch));
  });
});

test("ignored entries highlight .env files first and allow non-force removal", async () => {
  await withFixture(async (ctx) => {
    fs.writeFileSync(path.join(ctx.apiWorktreePath, ".env"), "SECRET=1\n", "utf8");
    fs.writeFileSync(path.join(ctx.apiWorktreePath, ".env.local"), "TOKEN=2\n", "utf8");
    fs.mkdirSync(path.join(ctx.apiWorktreePath, "node_modules"), { recursive: true });
    fs.writeFileSync(path.join(ctx.apiWorktreePath, "node_modules", "pkg.js"), "x\n", "utf8");

    const service = ctx.makeService();
    const preflight = await service.preflight({
      threadId: ctx.threadId,
      worktreePath: ctx.projectWorktreePath,
      repositoryPath: ctx.apiRepoPath,
    });
    assert.equal(preflight.canRemove, true);
    assert.equal(preflight.dirtyCount, 0);
    assert.equal(preflight.requiresForce, false);
    assert.equal(preflight.ignoredCount, 3);
    assert.equal(preflight.ignoredEntries[0]?.sensitive, true);
    assert.equal(preflight.ignoredEntries[1]?.sensitive, true);
    assert.equal(preflight.ignoredEntries[2]?.path, "node_modules/");
    assert.equal(preflight.ignoredEntries[2]?.sensitive, false);

    const result = await service.removeRepository({
      threadId: ctx.threadId,
      worktreePath: ctx.projectWorktreePath,
      repositoryPath: ctx.apiRepoPath,
    });
    assert.equal(result.removed, true);
  });
});

test("blocks locked worktree even with force=true", async () => {
  await withFixture(async (ctx) => {
    git(ctx.apiRepoPath, ["worktree", "lock", "--reason", "important backup", ctx.apiWorktreePath]);
    const service = ctx.makeService();

    const preflight = await service.preflight({
      threadId: ctx.threadId,
      worktreePath: ctx.projectWorktreePath,
      repositoryPath: ctx.apiRepoPath,
    });
    assert.equal(preflight.canRemove, false);
    assert.equal(preflight.blockers[0]?.code, "worktree_locked");
    assert.match(preflight.blockers[0]?.message ?? "", /important backup/);

    await assert.rejects(
      () =>
        service.removeRepository({
          threadId: ctx.threadId,
          worktreePath: ctx.projectWorktreePath,
          repositoryPath: ctx.apiRepoPath,
          force: true,
        }),
      (error: unknown) => error instanceof SidecarError && error.code === "worktree_blocked",
    );
    assert.equal(fs.existsSync(ctx.apiWorktreePath), true);
  });
});

test("blocks worktree containing initialized submodule and git-annex worktrees", async () => {
  await withFixture(async (ctx) => {
    const subRepoPath = path.join(ctx.tempRoot, "sub-lib");
    initGitRepo(subRepoPath, { "lib.txt": "lib\n" });

    git(ctx.apiWorktreePath, [
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "add",
      subRepoPath,
      "vendor/lib",
    ]);
    git(ctx.apiWorktreePath, ["commit", "-m", "add submodule"]);

    const service = ctx.makeService();
    const preflight = await service.preflight({
      threadId: ctx.threadId,
      worktreePath: ctx.projectWorktreePath,
      repositoryPath: ctx.apiRepoPath,
    });
    assert.equal(preflight.canRemove, false);
    assert.equal(preflight.blockers[0]?.code, "worktree_has_submodules");

    // Simulate git-annex on web worktree by replacing `.git` pointer file with a symlink to admin dir.
    const webGitFile = path.join(ctx.webWorktreePath, ".git");
    const adminDir = fs
      .readFileSync(webGitFile, "utf8")
      .replace(/^gitdir:\s*/u, "")
      .trim();
    fs.unlinkSync(webGitFile);
    fs.symlinkSync(adminDir, webGitFile);

    const annexPreflight = await service.preflight({
      threadId: ctx.threadId,
      worktreePath: ctx.projectWorktreePath,
      repositoryPath: ctx.webRepoPath,
    });
    assert.equal(annexPreflight.canRemove, false);
    assert.equal(annexPreflight.blockers[0]?.code, "git_annex_unsupported");
  });
});

test("blocks when project t3.json declares worktreeLayout (including JSONC comments)", async () => {
  await withFixture(async (ctx) => {
    fs.writeFileSync(
      path.join(ctx.projectRoot, "t3.json"),
      `{
        // custom layout
        "worktreeLayout": {
          "create": "./scripts/layout.sh",
        },
      }`,
      "utf8",
    );
    const service = ctx.makeService();
    const preflight = await service.preflight({
      threadId: ctx.threadId,
      worktreePath: ctx.projectWorktreePath,
      repositoryPath: ctx.apiRepoPath,
    });
    assert.equal(preflight.canRemove, false);
    assert.equal(preflight.blockers[0]?.code, "custom_worktree_layout");
  });
});

test("handles shared threads confirmation and blocks when any shared thread or target thread is busy", async () => {
  await withFixture(async (ctx) => {
    const now = "2026-12-03T00:00:00.000Z";
    ctx.withDb((db) => {
      db.prepare(
        `INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)`,
      ).run(
        "thread-shared",
        "project-1",
        "Forked Thread",
        "codex",
        "full-access",
        "default",
        "provider-thread-2",
        now,
        now,
        JSON.stringify({ id: "thread-shared", worktreePath: ctx.projectWorktreePath }),
      );
    });

    const service = ctx.makeService();
    const preflight = await service.preflight({
      threadId: ctx.threadId,
      worktreePath: ctx.projectWorktreePath,
      repositoryPath: ctx.apiRepoPath,
    });
    assert.equal(preflight.canRemove, true);
    assert.equal(preflight.requiresSharedConfirm, true);
    assert.deepEqual(preflight.sharedThreads, [
      { threadId: "thread-shared", title: "Forked Thread", archived: false },
    ]);

    await assert.rejects(
      () =>
        service.removeRepository({
          threadId: ctx.threadId,
          worktreePath: ctx.projectWorktreePath,
          repositoryPath: ctx.apiRepoPath,
        }),
      (error: unknown) =>
        error instanceof SidecarError &&
        error.status === 409 &&
        error.code === "shared_task_folder_requires_confirmation",
    );

    // Now start an active run on the shared thread -> hard block even with allowShared: true.
    ctx.withDb((db) => {
      db.prepare(
        `INSERT INTO orchestration_v2_projection_runs (
          run_id, thread_id, ordinal, provider, provider_thread_id, status,
          requested_at, completed_at, payload_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
      ).run("run-shared-1", "thread-shared", 1, "codex", "provider-thread-2", "running", now, "{}");
    });

    const busyPreflight = await service.preflight({
      threadId: ctx.threadId,
      worktreePath: ctx.projectWorktreePath,
      repositoryPath: ctx.apiRepoPath,
    });
    assert.equal(busyPreflight.canRemove, false);
    assert.ok(busyPreflight.blockers.some((b) => b.code === "thread_busy"));

    await assert.rejects(
      () =>
        service.removeRepository({
          threadId: ctx.threadId,
          worktreePath: ctx.projectWorktreePath,
          repositoryPath: ctx.apiRepoPath,
          allowShared: true,
        }),
      (error: unknown) => error instanceof SidecarError && error.code === "worktree_blocked",
    );

    // Finish the shared run -> execute with allowShared: true succeeds.
    ctx.withDb((db) => {
      db.prepare(
        "UPDATE orchestration_v2_projection_runs SET status = 'completed' WHERE run_id = ?",
      ).run("run-shared-1");
    });
    const ok = await service.removeRepository({
      threadId: ctx.threadId,
      worktreePath: ctx.projectWorktreePath,
      repositoryPath: ctx.apiRepoPath,
      allowShared: true,
    });
    assert.equal(ok.removed, true);
  });
});

test("blocks on pending background work, archived/deleted target thread, and /proc/*/cwd occupancy", async () => {
  await withFixture(async (ctx) => {
    const now = "2026-12-03T00:00:00.000Z";
    const service = ctx.makeService();

    // 1. Harmless title generation outbox effect does NOT block.
    ctx.withDb((db) => {
      db.prepare(
        `INSERT INTO orchestration_v2_effect_outbox (
          effect_id, command_id, thread_id, effect_type, payload_json, status,
          available_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        "eff-title",
        "cmd-1",
        ctx.threadId,
        "thread-title.generate",
        "{}",
        "pending",
        now,
        now,
        now,
      );
    });
    assert.equal(
      (
        await service.preflight({
          threadId: ctx.threadId,
          worktreePath: ctx.projectWorktreePath,
          repositoryPath: ctx.apiRepoPath,
        })
      ).canRemove,
      true,
    );

    // 2. Pending background task on active provider thread blocks.
    ctx.withDb((db) => {
      db.prepare(
        `INSERT INTO orchestration_v2_projection_provider_threads (
          provider_thread_id, thread_id, provider, status, updated_at, payload_json
        ) VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(
        "provider-thread-1",
        ctx.threadId,
        "codex",
        "idle",
        now,
        JSON.stringify({ pendingBackgroundTasks: [{ taskId: "bg-1", kind: "subagent" }] }),
      );
    });
    const bgPreflight = await service.preflight({
      threadId: ctx.threadId,
      worktreePath: ctx.projectWorktreePath,
      repositoryPath: ctx.apiRepoPath,
    });
    assert.equal(bgPreflight.canRemove, false);
    assert.ok(bgPreflight.blockers.some((b) => b.code === "thread_busy"));

    // Clear bg task and test /proc/*/cwd occupancy.
    ctx.withDb((db) => {
      db.prepare("DELETE FROM orchestration_v2_projection_provider_threads").run();
    });
    const fakePidDir = path.join(ctx.procRoot, "99999");
    fs.mkdirSync(fakePidDir, { recursive: true });
    fs.symlinkSync(ctx.apiWorktreePath, path.join(fakePidDir, "cwd"));
    fs.writeFileSync(path.join(fakePidDir, "comm"), "zsh\n", "utf8");

    const procPreflight = await service.preflight({
      threadId: ctx.threadId,
      worktreePath: ctx.projectWorktreePath,
      repositoryPath: ctx.apiRepoPath,
    });
    assert.equal(procPreflight.canRemove, false);
    assert.ok(procPreflight.blockers.some((b) => b.code === "worktree_in_use"));
    assert.match(procPreflight.blockers[0]?.message ?? "", /99999.*zsh/);

    // Clear fake proc and test archived target thread.
    fs.rmSync(fakePidDir, { recursive: true, force: true });
    ctx.withDb((db) => {
      db.prepare(
        "UPDATE orchestration_v2_projection_threads SET archived_at = ? WHERE thread_id = ?",
      ).run(now, ctx.threadId);
    });
    const archivedPreflight = await service.preflight({
      threadId: ctx.threadId,
      worktreePath: ctx.projectWorktreePath,
      repositoryPath: ctx.apiRepoPath,
    });
    assert.equal(archivedPreflight.canRemove, false);
    assert.ok(archivedPreflight.blockers.some((b) => b.code === "thread_archived"));

    // Deleted target thread.
    ctx.withDb((db) => {
      db.prepare(
        "UPDATE orchestration_v2_projection_threads SET deleted_at = ? WHERE thread_id = ?",
      ).run(now, ctx.threadId);
    });
    const deletedPreflight = await service.preflight({
      threadId: ctx.threadId,
      worktreePath: ctx.projectWorktreePath,
      repositoryPath: ctx.apiRepoPath,
    });
    assert.equal(deletedPreflight.canRemove, false);
    assert.ok(deletedPreflight.blockers.some((b) => b.code === "thread_deleted"));
  });
});

test("enforces strict schema contract: rejects extra columns, triggers, and unknown repositories_json keys without writing", async () => {
  // 1. Unknown key in repositories_json
  await withFixture(async (ctx) => {
    ctx.withDb((db) => {
      const row = db
        .prepare("SELECT repositories_json FROM task_folders WHERE root = ?")
        .get(ctx.taskFolderRoot) as { repositories_json: string };
      const parsed = JSON.parse(row.repositories_json) as Array<Record<string, unknown>>;
      parsed[0]!.unknownFutureField = true;
      db.prepare("UPDATE task_folders SET repositories_json = ? WHERE root = ?").run(
        JSON.stringify(parsed),
        ctx.taskFolderRoot,
      );
    });
    const service = ctx.makeService();
    await assert.rejects(
      () =>
        service.preflight({
          threadId: ctx.threadId,
          worktreePath: ctx.projectWorktreePath,
          repositoryPath: ctx.apiRepoPath,
        }),
      (error: unknown) =>
        error instanceof SidecarError && error.code === "schema_contract_mismatch",
    );
  });

  // 2. Unexpected trigger on task_folders
  await withFixture(async (ctx) => {
    ctx.withDb((db) => {
      db.exec("CREATE TRIGGER tr_unexpected AFTER UPDATE ON task_folders BEGIN SELECT 1; END;");
    });
    const service = ctx.makeService();
    await assert.rejects(
      () =>
        service.removeRepository({
          threadId: ctx.threadId,
          worktreePath: ctx.projectWorktreePath,
          repositoryPath: ctx.apiRepoPath,
        }),
      (error: unknown) =>
        error instanceof SidecarError && error.code === "schema_contract_mismatch",
    );
  });

  // 3. Unexpected extra column in task_folders
  await withFixture(async (ctx) => {
    ctx.withDb((db) => {
      db.exec("ALTER TABLE task_folders ADD COLUMN future_flag INTEGER NOT NULL DEFAULT 0");
    });
    const service = ctx.makeService();
    await assert.rejects(
      () =>
        service.removeRepository({
          threadId: ctx.threadId,
          worktreePath: ctx.projectWorktreePath,
          repositoryPath: ctx.apiRepoPath,
        }),
      (error: unknown) =>
        error instanceof SidecarError && error.code === "schema_contract_mismatch",
    );
  });
});

test("CAS conflict aborts without overwriting concurrent change; Step 3 recheck rolls back cleanly", async () => {
  // 1. CAS conflict between preflight and Step 1 write
  await withFixture(async (ctx) => {
    const concurrentEntry = {
      repositoryPath: "/tmp/concurrent-repo",
      worktreePath: path.join(ctx.taskFolderRoot, "concurrent-repo"),
      name: "concurrent",
    };
    const service = ctx.makeService({
      onBeforeDbWrite: () => {
        ctx.withDb((db) => {
          const row = db
            .prepare("SELECT repositories_json FROM task_folders WHERE root = ?")
            .get(ctx.taskFolderRoot) as { repositories_json: string };
          const list = JSON.parse(row.repositories_json) as unknown[];
          list.push(concurrentEntry);
          db.prepare("UPDATE task_folders SET repositories_json = ? WHERE root = ?").run(
            JSON.stringify(list),
            ctx.taskFolderRoot,
          );
        });
      },
    });
    await assert.rejects(
      () =>
        service.removeRepository({
          threadId: ctx.threadId,
          worktreePath: ctx.projectWorktreePath,
          repositoryPath: ctx.apiRepoPath,
        }),
      (error: unknown) => error instanceof SidecarError && error.code === "cas_conflict",
    );
    assert.equal(fs.existsSync(ctx.apiWorktreePath), true);
  });

  // 2. Step 3 recheck detects newly started run -> CAS rollback + worktree untouched
  await withFixture(async (ctx) => {
    const now = "2026-12-03T00:00:00.000Z";
    const service = ctx.makeService({
      onAfterDbWrite: () => {
        ctx.withDb((db) => {
          db.prepare(
            `INSERT INTO orchestration_v2_projection_runs (
              run_id, thread_id, ordinal, provider, provider_thread_id, status,
              requested_at, completed_at, payload_json
            ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
          ).run("run-race", ctx.threadId, 2, "codex", "provider-thread-1", "running", now, "{}");
        });
      },
    });
    await assert.rejects(
      () =>
        service.removeRepository({
          threadId: ctx.threadId,
          worktreePath: ctx.projectWorktreePath,
          repositoryPath: ctx.apiRepoPath,
        }),
      (error: unknown) => error instanceof SidecarError && error.code === "worktree_busy_recheck",
    );
    assert.equal(fs.existsSync(ctx.apiWorktreePath), true);
    const stored = ctx.withDb((db) => {
      const row = db
        .prepare("SELECT repositories_json FROM task_folders WHERE root = ?")
        .get(ctx.taskFolderRoot) as { repositories_json: string };
      return JSON.parse(row.repositories_json) as Array<{ repositoryPath: string }>;
    });
    assert.equal(stored.length, 3);
    assert.ok(stored.some((entry) => entry.repositoryPath === ctx.apiRepoPath));
  });

  // 3. Step 3 recheck detects target thread moved to another worktree or local root (targetThreadWorktreeMismatch) -> CAS rollback + worktree untouched
  for (const mode of ["moved-other", "moved-local"] as const) {
    await withFixture(async (ctx) => {
      const movedWorktreePath =
        mode === "moved-other" ? path.join(ctx.tempRoot, "other-worktree") : null;
      const service = ctx.makeService({
        onAfterDbWrite: () => {
          ctx.withDb((db) => {
            db.prepare(
              "UPDATE orchestration_v2_projection_threads SET payload_json = ? WHERE thread_id = ?",
            ).run(
              JSON.stringify({
                id: ctx.threadId,
                worktreePath: movedWorktreePath,
              }),
              ctx.threadId,
            );
          });
        },
      });
      await assert.rejects(
        () =>
          service.removeRepository({
            threadId: ctx.threadId,
            worktreePath: ctx.projectWorktreePath,
            repositoryPath: ctx.apiRepoPath,
          }),
        (error: unknown) =>
          error instanceof SidecarError &&
          error.code === "worktree_busy_recheck" &&
          error.message.includes("工作树路径与目标 TaskFolder 不一致"),
      );
      assert.equal(fs.existsSync(ctx.apiWorktreePath), true);
      const stored = ctx.withDb((db) => {
        const row = db
          .prepare("SELECT repositories_json FROM task_folders WHERE root = ?")
          .get(ctx.taskFolderRoot) as { repositories_json: string };
        return JSON.parse(row.repositories_json) as Array<{ repositoryPath: string }>;
      });
      assert.equal(stored.length, 3);
      assert.ok(stored.some((entry) => entry.repositoryPath === ctx.apiRepoPath));
    });
  }
});

test("Step 5 rolls back on git worktree remove failure, never overwrites concurrent DB writes, and Step 7 detects resurrection", async () => {
  // 1. Lock worktree right before Step 4 (even with force=true, single --force must refuse) -> CAS rollback
  await withFixture(async (ctx) => {
    const service = ctx.makeService({
      onBeforeGitRemove: () => {
        git(ctx.apiRepoPath, ["worktree", "lock", ctx.apiWorktreePath]);
      },
    });
    await assert.rejects(
      () =>
        service.removeRepository({
          threadId: ctx.threadId,
          worktreePath: ctx.projectWorktreePath,
          repositoryPath: ctx.apiRepoPath,
          force: true,
        }),
      (error: unknown) =>
        error instanceof SidecarError && error.code === "git_worktree_remove_failed",
    );
    assert.equal(fs.existsSync(ctx.apiWorktreePath), true);
    const stored = ctx.withDb((db) => {
      const row = db
        .prepare("SELECT repositories_json FROM task_folders WHERE root = ?")
        .get(ctx.taskFolderRoot) as { repositories_json: string };
      return JSON.parse(row.repositories_json) as Array<{ repositoryPath: string }>;
    });
    assert.equal(stored.length, 3);
  });

  // 2. Git fails AND concurrent DB write happened -> CAS rollback does NOT overwrite concurrent write
  await withFixture(async (ctx) => {
    const concurrentEntry = {
      repositoryPath: "/tmp/other-concurrent",
      worktreePath: path.join(ctx.taskFolderRoot, "other-concurrent"),
      name: "other",
    };
    const service = ctx.makeService({
      onBeforeGitRemove: () => {
        git(ctx.apiRepoPath, ["worktree", "lock", ctx.apiWorktreePath]);
        ctx.withDb((db) => {
          const row = db
            .prepare("SELECT repositories_json FROM task_folders WHERE root = ?")
            .get(ctx.taskFolderRoot) as { repositories_json: string };
          const list = JSON.parse(row.repositories_json) as unknown[];
          list.push(concurrentEntry);
          db.prepare("UPDATE task_folders SET repositories_json = ? WHERE root = ?").run(
            JSON.stringify(list),
            ctx.taskFolderRoot,
          );
        });
      },
    });
    await assert.rejects(
      () =>
        service.removeRepository({
          threadId: ctx.threadId,
          worktreePath: ctx.projectWorktreePath,
          repositoryPath: ctx.apiRepoPath,
        }),
      (error: unknown) =>
        error instanceof SidecarError && error.code === "git_worktree_remove_failed",
    );
    const stored = ctx.withDb((db) => {
      const row = db
        .prepare("SELECT repositories_json FROM task_folders WHERE root = ?")
        .get(ctx.taskFolderRoot) as { repositories_json: string };
      return JSON.parse(row.repositories_json) as Array<{ repositoryPath: string }>;
    });
    assert.ok(stored.some((entry) => entry.repositoryPath === concurrentEntry.repositoryPath));
  });

  // 3. Step 7 detects concurrent server overwrite resurrection
  await withFixture(async (ctx) => {
    let originalJson = "";
    ctx.withDb((db) => {
      const row = db
        .prepare("SELECT repositories_json FROM task_folders WHERE root = ?")
        .get(ctx.taskFolderRoot) as { repositories_json: string };
      originalJson = row.repositories_json;
    });
    const service = ctx.makeService({
      onAfterGitRemove: () => {
        ctx.withDb((db) => {
          db.prepare("UPDATE task_folders SET repositories_json = ? WHERE root = ?").run(
            originalJson,
            ctx.taskFolderRoot,
          );
        });
      },
    });
    const result = await service.removeRepository({
      threadId: ctx.threadId,
      worktreePath: ctx.projectWorktreePath,
      repositoryPath: ctx.apiRepoPath,
    });
    assert.equal(result.removed, true);
    assert.equal(result.resurrected, true);
    assert.equal(fs.existsSync(ctx.apiWorktreePath), false);
  });
});

test("HTTP routes enforce source-control:write permission, same-origin, local env, and work end-to-end", async () => {
  await withFixture(async (ctx) => {
    const permissionsState = {
      permissions: ["orchestration:read", "orchestration:operate"] as string[],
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
      worktree: ctx.makeService(),
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    const baseUrl = `http://127.0.0.1:${String(port)}`;

    try {
      const payload = {
        environmentId: "env-local",
        threadId: ctx.threadId,
        worktreePath: ctx.projectWorktreePath,
        repositoryPath: ctx.apiRepoPath,
      };

      // Missing source-control:write -> 403
      const forbiddenRes = await fetch(
        `${baseUrl}/api/workbench/worktree/remove-repository/preflight`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: baseUrl,
            cookie: "t3=session",
          },
          body: JSON.stringify(payload),
        },
      );
      assert.equal(forbiddenRes.status, 403);

      // Cross-origin -> 403
      permissionsState.permissions = ["orchestration:read", "source-control:write"];
      const badOriginRes = await fetch(
        `${baseUrl}/api/workbench/worktree/remove-repository/preflight`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: "https://evil.example",
            cookie: "t3=session",
          },
          body: JSON.stringify(payload),
        },
      );
      assert.equal(badOriginRes.status, 403);

      // Non-local environment -> 400
      const remoteEnvRes = await fetch(
        `${baseUrl}/api/workbench/worktree/remove-repository/preflight`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: baseUrl,
            cookie: "t3=session",
          },
          body: JSON.stringify({ ...payload, environmentId: "env-remote" }),
        },
      );
      assert.equal(remoteEnvRes.status, 400);

      // Preflight succeeds with source-control:write
      const preflightRes = await fetch(
        `${baseUrl}/api/workbench/worktree/remove-repository/preflight`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: baseUrl,
            cookie: "t3=session",
          },
          body: JSON.stringify(payload),
        },
      );
      assert.equal(preflightRes.status, 200);
      const preflightBody = (await preflightRes.json()) as {
        canRemove: boolean;
        repositoryName: string;
      };
      assert.equal(preflightBody.canRemove, true);
      assert.equal(preflightBody.repositoryName, "api");

      // Execute succeeds end-to-end
      const execRes = await fetch(`${baseUrl}/api/workbench/worktree/remove-repository`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: baseUrl,
          cookie: "t3=session",
        },
        body: JSON.stringify(payload),
      });
      assert.equal(execRes.status, 200);
      const execBody = (await execRes.json()) as { removed: boolean; resurrected: boolean };
      assert.equal(execBody.removed, true);
      assert.equal(execBody.resurrected, false);
      assert.equal(fs.existsSync(ctx.apiWorktreePath), false);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
