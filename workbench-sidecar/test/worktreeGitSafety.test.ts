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
import { inspectRepoGitSafety } from "../src/worktree/gitSafety.ts";
import { WorktreeSafetyService } from "../src/worktree/safetyService.ts";
import { WorktreeRemovalService } from "../src/worktree/service.ts";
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
  options: {
    readonly defaultBranch?: string;
    readonly files?: Readonly<Record<string, string>>;
  } = {},
): void {
  const defaultBranch = options.defaultBranch ?? "main";
  const files = options.files ?? { "README.md": "hello\n" };
  fs.mkdirSync(repoPath, { recursive: true });
  git(repoPath, ["init", "-b", defaultBranch]);
  git(repoPath, ["config", "user.name", "Test User"]);
  git(repoPath, ["config", "user.email", "test@example.com"]);
  for (const [relativePath, content] of Object.entries(files)) {
    const fullPath = path.join(repoPath, relativePath);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, content, "utf8");
  }
  git(repoPath, ["add", "-A"]);
  git(repoPath, ["commit", "-m", "initial commit"]);
}

function attachBareRemote(repoPath: string, remotePath: string, defaultBranch = "main"): void {
  fs.mkdirSync(remotePath, { recursive: true });
  git(remotePath, ["init", "--bare", "-b", defaultBranch]);
  git(repoPath, ["remote", "add", "origin", remotePath]);
  git(repoPath, ["push", "-u", "origin", defaultBranch]);
  git(repoPath, ["remote", "set-head", "origin", defaultBranch]);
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
  `);
  return db;
}

async function withTempDir(run: (tempRoot: string) => Promise<void>): Promise<void> {
  const tempRoot = fs.realpathSync(
    await fsp.mkdtemp(path.join(os.tmpdir(), "workbench-wt-safety-")),
  );
  try {
    await run(tempRoot);
  } finally {
    await fsp.rm(tempRoot, { recursive: true, force: true });
  }
}

test("inspectRepoGitSafety covers clean, dirty, unpushed (no/with upstream), unmerged, merged, detached HEAD, in-progress op, fetchRemote, and no-remote", async () => {
  await withTempDir(async (tempRoot) => {
    const remotePath = path.join(tempRoot, "origin.git");
    const repoPath = path.join(tempRoot, "repo");
    const wtPath = path.join(tempRoot, "wt-feature");
    initGitRepo(repoPath, {
      files: { "README.md": "v1\n", ".gitignore": ".env\n" },
    });
    attachBareRemote(repoPath, remotePath, "main");
    git(repoPath, ["worktree", "add", "--no-track", "-b", "t3/feat", wtPath, "origin/main"]);

    // 1. Fresh clean worktree (0 commits, no upstream -> no false positives)
    const fresh = await inspectRepoGitSafety({
      repositoryPath: repoPath,
      worktreePath: wtPath,
      name: "repo",
    });
    assert.equal(fresh.hasWarnings, false);
    assert.equal(fresh.dirtyCount, 0);
    assert.equal(fresh.unpushedCommitCount, 0);
    assert.equal(fresh.noUpstreamBranch, false);
    assert.equal(fresh.defaultBranch, "main");
    assert.equal(fresh.isMergedIntoDefaultBranch, true);
    assert.equal(fresh.canMergeToDefault, false);
    assert.equal(fresh.mergeBlockedReason, null);

    // 2. Dirty + untracked (ignored .env excluded)
    fs.writeFileSync(path.join(wtPath, "README.md"), "v2\n");
    fs.writeFileSync(path.join(wtPath, "draft.txt"), "new file\n");
    fs.writeFileSync(path.join(wtPath, ".env"), "SECRET=1\n");
    const dirty = await inspectRepoGitSafety({
      repositoryPath: repoPath,
      worktreePath: wtPath,
      name: "repo",
    });
    assert.equal(dirty.hasWarnings, true);
    assert.equal(dirty.dirtyCount, 2);
    assert.equal(dirty.canMergeToDefault, false);
    assert.match(dirty.mergeBlockedReason ?? "", /未提交改动/);

    // 3. Commit without upstream -> unpushed (noUpstreamBranch=true) & unmerged
    fs.unlinkSync(path.join(wtPath, ".env"));
    git(wtPath, ["add", "-A"]);
    git(wtPath, ["commit", "-m", "feat: add draft"]);
    const unpushedNoUpstream = await inspectRepoGitSafety({
      repositoryPath: repoPath,
      worktreePath: wtPath,
      name: "repo",
    });
    assert.equal(unpushedNoUpstream.hasWarnings, true);
    assert.equal(unpushedNoUpstream.dirtyCount, 0);
    assert.equal(unpushedNoUpstream.upstreamRef, null);
    assert.equal(unpushedNoUpstream.noUpstreamBranch, true);
    assert.equal(unpushedNoUpstream.unpushedCommitCount, 1);
    assert.equal(unpushedNoUpstream.unpushedCommits[0]?.subject, "feat: add draft");
    assert.equal(unpushedNoUpstream.isMergedIntoDefaultBranch, false);
    assert.equal(unpushedNoUpstream.unmergedCommitCount, 1);
    assert.equal(unpushedNoUpstream.canMergeToDefault, true);
    assert.equal(unpushedNoUpstream.mergeBlockedReason, null);

    // 4. Push branch with upstream -> unpushed=0, still unmerged into main
    git(wtPath, ["push", "-u", "origin", "t3/feat"]);
    const pushedUnmerged = await inspectRepoGitSafety({
      repositoryPath: repoPath,
      worktreePath: wtPath,
      name: "repo",
    });
    assert.equal(pushedUnmerged.upstreamRef, "origin/t3/feat");
    assert.equal(pushedUnmerged.noUpstreamBranch, false);
    assert.equal(pushedUnmerged.unpushedCommitCount, 0);
    assert.equal(pushedUnmerged.isMergedIntoDefaultBranch, false);
    assert.equal(pushedUnmerged.unmergedCommitCount, 1);
    assert.equal(pushedUnmerged.hasWarnings, true);
    assert.equal(pushedUnmerged.canMergeToDefault, true);

    // 5. Commit again on branch with upstream -> unpushed=1, unmerged=2
    fs.writeFileSync(path.join(wtPath, "draft.txt"), "updated\n");
    git(wtPath, ["add", "-A"]);
    git(wtPath, ["commit", "-m", "feat: update draft"]);
    const unpushedWithUpstream = await inspectRepoGitSafety({
      repositoryPath: repoPath,
      worktreePath: wtPath,
      name: "repo",
    });
    assert.equal(unpushedWithUpstream.upstreamRef, "origin/t3/feat");
    assert.equal(unpushedWithUpstream.noUpstreamBranch, false);
    assert.equal(unpushedWithUpstream.unpushedCommitCount, 1);
    assert.equal(unpushedWithUpstream.unmergedCommitCount, 2);

    // 6. Advance origin/main from another clone to merge t3/feat remotely -> test fetchRemote
    git(wtPath, ["push"]);
    const secondClone = path.join(tempRoot, "second-clone");
    git(tempRoot, ["clone", remotePath, secondClone]);
    git(secondClone, ["checkout", "main"]);
    git(secondClone, ["merge", "--ff-only", "origin/t3/feat"]);
    git(secondClone, ["push", "origin", "main"]);

    // Without fetchRemote, local refs/remotes/origin/main is still stale -> unmerged
    const stale = await inspectRepoGitSafety({
      repositoryPath: repoPath,
      worktreePath: wtPath,
      name: "repo",
      fetchRemote: false,
    });
    assert.equal(stale.isMergedIntoDefaultBranch, false);

    // With fetchRemote: true, it fetches origin and detects merged!
    const refreshed = await inspectRepoGitSafety({
      repositoryPath: repoPath,
      worktreePath: wtPath,
      name: "repo",
      fetchRemote: true,
    });
    assert.equal(refreshed.fetchError, null);
    assert.equal(refreshed.isMergedIntoDefaultBranch, true);
    assert.equal(refreshed.hasWarnings, false);

    // 7. Detached HEAD triggers warning and blocks merge
    git(wtPath, ["checkout", "--detach", "HEAD"]);
    const detached = await inspectRepoGitSafety({
      repositoryPath: repoPath,
      worktreePath: wtPath,
      name: "repo",
    });
    assert.equal(detached.branch, null);
    assert.ok(detached.headSha);
    assert.equal(detached.hasWarnings, true);
    assert.equal(detached.canMergeToDefault, false);

    // 8. In-progress operation marker (rebase-merge)
    git(wtPath, ["checkout", "t3/feat"]);
    const wtGitDir = git(wtPath, ["rev-parse", "--absolute-git-dir"]).trim();
    fs.mkdirSync(path.join(wtGitDir, "rebase-merge"));
    const rebasing = await inspectRepoGitSafety({
      repositoryPath: repoPath,
      worktreePath: wtPath,
      name: "repo",
    });
    assert.equal(rebasing.inProgressOperation, "rebase");
    assert.equal(rebasing.hasWarnings, true);
    assert.equal(rebasing.canMergeToDefault, false);
    fs.rmSync(path.join(wtGitDir, "rebase-merge"), { recursive: true, force: true });

    // 9. Broken remote with fetchRemote: true sets fetchError without throwing
    git(repoPath, ["remote", "set-url", "origin", path.join(tempRoot, "nonexistent.git")]);
    const fetchFailed = await inspectRepoGitSafety({
      repositoryPath: repoPath,
      worktreePath: wtPath,
      name: "repo",
      fetchRemote: true,
    });
    assert.ok(fetchFailed.fetchError);

    // 10. Local-only repo (no remote, master default branch)
    const localRepo = path.join(tempRoot, "local-only");
    const localWt = path.join(tempRoot, "local-wt");
    initGitRepo(localRepo, { defaultBranch: "master" });
    git(localRepo, ["worktree", "add", "-b", "t3/local-feat", localWt, "master"]);
    fs.writeFileSync(path.join(localWt, "note.txt"), "local\n");
    git(localWt, ["add", "-A"]);
    git(localWt, ["commit", "-m", "local commit"]);
    const localReport = await inspectRepoGitSafety({
      repositoryPath: localRepo,
      worktreePath: localWt,
      name: "local-only",
    });
    assert.equal(localReport.hasRemote, false);
    assert.equal(localReport.remoteName, null);
    assert.equal(localReport.defaultBranch, "master");
    assert.equal(localReport.unpushedCommitCount, 0);
    assert.equal(localReport.isMergedIntoDefaultBranch, false);
    assert.equal(localReport.canMergeToDefault, true);
  });
});

test("inspect-thread supports TaskFolder multi-repo, classic single-repo worktree, missing worktree, and blocks unauthorized paths", async () => {
  await withTempDir(async (tempRoot) => {
    const dbPath = path.join(tempRoot, "statev2.sqlite");
    const mainRemote = path.join(tempRoot, "main-origin.git");
    const apiRemote = path.join(tempRoot, "api-origin.git");
    const singleRemote = path.join(tempRoot, "single-origin.git");

    const projectRoot = path.join(tempRoot, "repos", "app");
    const apiRepo = path.join(tempRoot, "repos", "api");
    const singleRepo = path.join(tempRoot, "repos", "single");
    const unrelatedRepo = path.join(tempRoot, "repos", "secret");

    initGitRepo(projectRoot);
    attachBareRemote(projectRoot, mainRemote);
    initGitRepo(apiRepo);
    attachBareRemote(apiRepo, apiRemote);
    initGitRepo(singleRepo);
    attachBareRemote(singleRepo, singleRemote);
    initGitRepo(unrelatedRepo);

    const taskFolderRoot = path.join(tempRoot, "worktrees", "task-multi");
    const projectWt = path.join(taskFolderRoot, "app");
    const apiWt = path.join(taskFolderRoot, "api");
    const singleWt = path.join(tempRoot, "worktrees", "single-wt");
    const missingWt = path.join(tempRoot, "worktrees", "already-gone");

    fs.mkdirSync(taskFolderRoot, { recursive: true });
    git(projectRoot, ["worktree", "add", "-b", "t3/multi", projectWt, "origin/main"]);
    git(apiRepo, ["worktree", "add", "-b", "t3/multi", apiWt, "origin/main"]);
    git(singleRepo, ["worktree", "add", "-b", "t3/single", singleWt, "origin/main"]);

    // Make apiWt unpushed + unmerged, keep projectWt clean; make singleWt dirty.
    fs.writeFileSync(path.join(apiWt, "change.txt"), "api change\n");
    git(apiWt, ["add", "-A"]);
    git(apiWt, ["commit", "-m", "api work"]);
    fs.writeFileSync(path.join(singleWt, "wip.txt"), "dirty\n");

    const now = "2026-12-07T00:00:00.000Z";
    const db = createSchemaDb(dbPath);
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
        path.join(tempRoot, "repos"),
        projectWt,
        1,
        JSON.stringify([{ repositoryPath: apiRepo, worktreePath: apiWt, name: "api" }]),
        now,
      );

      const insertThread = db.prepare(
        `INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json
        ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, NULL, NULL, ?)`,
      );
      insertThread.run(
        "thread-multi",
        "proj-1",
        "Multi Repo Thread",
        "codex",
        "full-access",
        "default",
        now,
        now,
        JSON.stringify({ id: "thread-multi", worktreePath: projectWt }),
      );
      insertThread.run(
        "thread-single",
        "proj-2",
        "Single Repo Thread",
        "codex",
        "full-access",
        "default",
        now,
        now,
        JSON.stringify({ id: "thread-single", worktreePath: singleWt }),
      );
      insertThread.run(
        "thread-missing",
        "proj-2",
        "Missing WT Thread",
        "codex",
        "full-access",
        "default",
        now,
        now,
        JSON.stringify({ id: "thread-missing", worktreePath: missingWt }),
      );
    } finally {
      db.close();
    }

    const service = new WorktreeSafetyService({ databasePath: dbPath });

    // Multi-repo TaskFolder inspection includes both project root and subrepo.
    const multi = await service.inspectThread({
      threadId: "thread-multi",
      worktreePath: projectWt,
    });
    assert.equal(multi.hasWarnings, true);
    assert.equal(multi.repositories.length, 2);
    const rootReport = multi.repositories.find((r) => r.isProjectRoot);
    const apiReport = multi.repositories.find((r) => r.repositoryName === "api");
    assert.ok(rootReport);
    assert.equal(rootReport.hasWarnings, false);
    assert.ok(apiReport);
    assert.equal(apiReport.hasWarnings, true);
    assert.equal(apiReport.unpushedCommitCount, 1);

    // Classic single-repo worktree derives repositoryPath via git-common-dir.
    const single = await service.inspectThread({
      threadId: "thread-single",
      worktreePath: singleWt,
    });
    assert.equal(single.hasWarnings, true);
    assert.equal(single.repositories.length, 1);
    assert.equal(single.repositories[0]?.repositoryName, "single");
    assert.equal(single.repositories[0]?.dirtyCount, 1);

    // Missing worktree directory returns empty non-blocking result.
    const missing = await service.inspectThread({
      threadId: "thread-missing",
      worktreePath: missingWt,
    });
    assert.equal(missing.hasWarnings, false);
    assert.deepEqual(missing.repositories, []);

    // Unauthorized arbitrary path is rejected with 403.
    await assert.rejects(
      () =>
        service.inspectThread({
          threadId: "thread-single",
          worktreePath: unrelatedRepo,
        }),
      (error: unknown) =>
        error instanceof SidecarError &&
        error.status === 403 &&
        error.code === "thread_worktree_mismatch",
    );
    await assert.rejects(
      () =>
        service.inspectThread({
          threadId: "thread-single",
          worktreePath: projectWt,
        }),
      (error: unknown) =>
        error instanceof SidecarError &&
        error.status === 403 &&
        error.code === "thread_worktree_mismatch",
    );
  });
});

test("merge-to-default handles ff-only, regular merge, already merged, conflict abort, guardrails, and push failure", async () => {
  await withTempDir(async (tempRoot) => {
    const dbPath = path.join(tempRoot, "statev2.sqlite");
    const remotePath = path.join(tempRoot, "origin.git");
    const repoPath = path.join(tempRoot, "repo");
    const wtPath = path.join(tempRoot, "wt-merge");
    initGitRepo(repoPath, { files: { "README.md": "line1\n", "other.txt": "base\n" } });
    attachBareRemote(repoPath, remotePath, "main");
    git(repoPath, ["worktree", "add", "-b", "t3/merge-test", wtPath, "origin/main"]);

    const now = "2026-12-07T00:00:00.000Z";
    const db = createSchemaDb(dbPath);
    try {
      db.prepare(
        `INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json
        ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, NULL, NULL, ?)`,
      ).run(
        "thread-merge",
        "proj-1",
        "Merge Thread",
        "codex",
        "full-access",
        "default",
        now,
        now,
        JSON.stringify({ id: "thread-merge", worktreePath: wtPath }),
      );
    } finally {
      db.close();
    }

    const service = new WorktreeSafetyService({ databasePath: dbPath });

    // 1. Dirty worktree -> 409 dirty_worktree
    fs.writeFileSync(path.join(wtPath, "README.md"), "dirty wt\n");
    await assert.rejects(
      () =>
        service.mergeToDefault({
          threadId: "thread-merge",
          worktreePath: wtPath,
          repositoryPath: repoPath,
        }),
      (error: unknown) =>
        error instanceof SidecarError && error.status === 409 && error.code === "dirty_worktree",
    );

    // Commit change in worktree
    git(wtPath, ["add", "-A"]);
    git(wtPath, ["commit", "-m", "feat: ff commit"]);

    // 2. Dirty source repo -> 409 source_repo_dirty (must NOT stash or modify file!)
    const sourceScratchFile = path.join(repoPath, "source-untracked.txt");
    fs.writeFileSync(sourceScratchFile, "keep me\n");
    await assert.rejects(
      () =>
        service.mergeToDefault({
          threadId: "thread-merge",
          worktreePath: wtPath,
          repositoryPath: repoPath,
        }),
      (error: unknown) =>
        error instanceof SidecarError && error.status === 409 && error.code === "source_repo_dirty",
    );
    assert.equal(fs.readFileSync(sourceScratchFile, "utf8"), "keep me\n");
    fs.unlinkSync(sourceScratchFile);

    // 3. Source repo on wrong branch -> 409 source_repo_wrong_branch (must NOT switch branch!)
    git(repoPath, ["checkout", "-b", "other-branch"]);
    await assert.rejects(
      () =>
        service.mergeToDefault({
          threadId: "thread-merge",
          worktreePath: wtPath,
          repositoryPath: repoPath,
        }),
      (error: unknown) =>
        error instanceof SidecarError &&
        error.status === 409 &&
        error.code === "source_repo_wrong_branch",
    );
    assert.equal(git(repoPath, ["symbolic-ref", "--short", "HEAD"]).trim(), "other-branch");
    git(repoPath, ["checkout", "main"]);
    git(repoPath, ["branch", "-D", "other-branch"]);

    // 4. Fast-forward merge + push succeeds!
    const ffResult = await service.mergeToDefault({
      threadId: "thread-merge",
      worktreePath: wtPath,
      repositoryPath: repoPath,
    });
    assert.equal(ffResult.merged, true);
    assert.equal(ffResult.alreadyMerged, false);
    assert.equal(ffResult.fastForward, true);
    assert.equal(ffResult.pushed, true);
    assert.equal(ffResult.pushError, null);
    assert.equal(ffResult.defaultBranch, "main");
    assert.equal(ffResult.branch, "t3/merge-test");
    assert.ok(ffResult.commitSha.length >= 40);

    // Re-inspecting worktree is now completely clean & merged!
    const afterFf = await inspectRepoGitSafety({
      repositoryPath: repoPath,
      worktreePath: wtPath,
      name: "repo",
    });
    assert.equal(afterFf.hasWarnings, false);
    assert.equal(afterFf.isMergedIntoDefaultBranch, true);
    assert.equal(afterFf.unpushedCommitCount, 0);

    // 5. Calling merge again reports alreadyMerged=true
    const already = await service.mergeToDefault({
      threadId: "thread-merge",
      worktreePath: wtPath,
      repositoryPath: repoPath,
    });
    assert.equal(already.alreadyMerged, true);
    assert.equal(already.merged, false);
    assert.equal(already.pushed, true);

    // 5b. Even if the feature branch has an older upstream tracking ref (origin/t3/merge-test),
    // once a new commit is merged into origin/main directly, re-inspection reports zero unpushed warnings.
    git(wtPath, ["push", "-u", "origin", "t3/merge-test"]);
    fs.writeFileSync(path.join(wtPath, "README.md"), "merged without pushing feature branch\n");
    git(wtPath, ["add", "-A"]);
    git(wtPath, ["commit", "-m", "feat: commit merged directly into main"]);
    const directMergeResult = await service.mergeToDefault({
      threadId: "thread-merge",
      worktreePath: wtPath,
      repositoryPath: repoPath,
    });
    assert.equal(directMergeResult.merged, true);
    assert.equal(directMergeResult.pushed, true);
    const afterDirectMerge = await inspectRepoGitSafety({
      repositoryPath: repoPath,
      worktreePath: wtPath,
      name: "repo",
    });
    assert.equal(afterDirectMerge.hasWarnings, false);
    assert.equal(afterDirectMerge.isMergedIntoDefaultBranch, true);
    assert.equal(afterDirectMerge.unpushedCommitCount, 0);

    // 6. Regular (non-FF) merge: advance origin/main on other.txt from another clone, edit README.md in wt
    const clone2 = path.join(tempRoot, "clone2");
    git(tempRoot, ["clone", remotePath, clone2]);
    fs.writeFileSync(path.join(clone2, "other.txt"), "remote update\n");
    git(clone2, ["add", "-A"]);
    git(clone2, ["commit", "-m", "remote non-conflicting change"]);
    git(clone2, ["push", "origin", "main"]);

    fs.writeFileSync(path.join(wtPath, "README.md"), "wt non-conflicting change\n");
    git(wtPath, ["add", "-A"]);
    git(wtPath, ["commit", "-m", "wt non-conflicting change"]);

    const normalMerge = await service.mergeToDefault({
      threadId: "thread-merge",
      worktreePath: wtPath,
      repositoryPath: repoPath,
    });
    assert.equal(normalMerge.merged, true);
    assert.equal(normalMerge.fastForward, false);
    assert.equal(normalMerge.pushed, true);
    assert.equal(normalMerge.pushError, null);
    assert.equal(fs.readFileSync(path.join(repoPath, "other.txt"), "utf8"), "remote update\n");
    assert.equal(
      fs.readFileSync(path.join(repoPath, "README.md"), "utf8"),
      "wt non-conflicting change\n",
    );

    // 7. Merge conflict -> 409 merge_conflict with conflictFiles + automatic git merge --abort (source repo stays clean)
    git(clone2, ["pull", "--ff-only", "origin", "main"]);
    fs.writeFileSync(path.join(clone2, "README.md"), "remote conflict side\n");
    git(clone2, ["add", "-A"]);
    git(clone2, ["commit", "-m", "remote conflicting edit"]);
    git(clone2, ["push", "origin", "main"]);

    fs.writeFileSync(path.join(wtPath, "README.md"), "wt conflict side\n");
    git(wtPath, ["add", "-A"]);
    git(wtPath, ["commit", "-m", "wt conflicting edit"]);

    await assert.rejects(
      () =>
        service.mergeToDefault({
          threadId: "thread-merge",
          worktreePath: wtPath,
          repositoryPath: repoPath,
        }),
      (error: unknown) =>
        error instanceof SidecarError &&
        error.status === 409 &&
        error.code === "merge_conflict" &&
        Array.isArray(error.details?.conflictFiles) &&
        error.details.conflictFiles.includes("README.md"),
    );
    // Source repo must be completely clean and have no MERGE_HEAD left behind!
    assert.equal(git(repoPath, ["status", "--porcelain"]).trim(), "");
    assert.equal(fs.existsSync(path.join(repoPath, ".git", "MERGE_HEAD")), false);

    // 8. Local main diverged from origin/main -> 409 default_branch_diverged
    fs.writeFileSync(path.join(clone2, "other.txt"), "remote diverge\n");
    git(clone2, ["add", "-A"]);
    git(clone2, ["commit", "-m", "remote diverge"]);
    git(clone2, ["push", "origin", "main"]);

    fs.writeFileSync(path.join(repoPath, "local-diverge.txt"), "local main commit\n");
    git(repoPath, ["add", "-A"]);
    git(repoPath, ["commit", "-m", "local main commit"]);

    await assert.rejects(
      () =>
        service.mergeToDefault({
          threadId: "thread-merge",
          worktreePath: wtPath,
          repositoryPath: repoPath,
        }),
      (error: unknown) =>
        error instanceof SidecarError &&
        error.status === 409 &&
        error.code === "default_branch_diverged",
    );

    // Reset local main to origin/main and prepare a clean fast-forward commit for push-failure test.
    git(repoPath, ["reset", "--hard", "origin/main"]);
    git(wtPath, ["reset", "--hard", "origin/main"]);
    fs.writeFileSync(path.join(wtPath, "push-fail.txt"), "push fail test\n");
    git(wtPath, ["add", "-A"]);
    git(wtPath, ["commit", "-m", "feat: trigger push failure"]);

    // 9. Push failure returns merged=true, pushed=false, pushError != null (via failing pre-receive hook)
    const hookPath = path.join(remotePath, "hooks", "pre-receive");
    fs.writeFileSync(hookPath, "#!/bin/sh\necho 'rejected by hook' >&2\nexit 1\n", { mode: 0o755 });
    const pushFailResult = await service.mergeToDefault({
      threadId: "thread-merge",
      worktreePath: wtPath,
      repositoryPath: repoPath,
    });
    assert.equal(pushFailResult.merged, true);
    assert.equal(pushFailResult.pushed, false);
    assert.match(pushFailResult.pushError ?? "", /rejected by hook/i);
    assert.equal(fs.existsSync(path.join(repoPath, "push-fail.txt")), true);
  });
});

test("HTTP routes enforce permissions for inspect-thread, merge-to-default, and preflight gitSafety", async () => {
  await withTempDir(async (tempRoot) => {
    const dbPath = path.join(tempRoot, "statev2.sqlite");
    const workbenchDataDir = path.join(tempRoot, "wb-data");
    fs.mkdirSync(workbenchDataDir, { recursive: true });

    const remotePath = path.join(tempRoot, "origin.git");
    const repoPath = path.join(tempRoot, "repos", "api");
    const projectRoot = path.join(tempRoot, "repos", "app");
    fs.mkdirSync(projectRoot, { recursive: true });
    initGitRepo(repoPath);
    attachBareRemote(repoPath, remotePath, "main");

    const taskFolderRoot = path.join(tempRoot, "worktrees", "task-http");
    const projectWt = path.join(taskFolderRoot, "app");
    const apiWt = path.join(projectWt, "api");
    fs.mkdirSync(projectWt, { recursive: true });
    git(repoPath, ["worktree", "add", "-b", "t3/http-branch", apiWt, "origin/main"]);

    fs.writeFileSync(path.join(apiWt, "feature.txt"), "hello\n");
    git(apiWt, ["add", "-A"]);
    git(apiWt, ["commit", "-m", "feat: http merge"]);

    const now = "2026-12-07T00:00:00.000Z";
    const db = createSchemaDb(dbPath);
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
        path.join(tempRoot, "repos"),
        projectWt,
        0,
        JSON.stringify([{ repositoryPath: repoPath, worktreePath: apiWt, name: "api" }]),
        now,
      );
      db.prepare(
        `INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json
        ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, NULL, NULL, ?)`,
      ).run(
        "thread-http",
        "proj-1",
        "HTTP Thread",
        "codex",
        "full-access",
        "default",
        now,
        now,
        JSON.stringify({ id: "thread-http", worktreePath: projectWt }),
      );
    } finally {
      db.close();
    }

    const permissionsState = { permissions: ["orchestration:read"] as string[] };
    const config: SidecarConfig = {
      host: "127.0.0.1",
      port: 0,
      t3ServerOrigin: "http://127.0.0.1:5733",
      t3StateDir: tempRoot,
      t3DatabasePath: dbPath,
      workbenchDataDir,
      homeDir: tempRoot,
      magpieBaseUrl: "http://127.0.0.1:3881",
      magpieWebKey: null,
      magpieConfigDir: tempRoot,
      magpieLibraryDir: tempRoot,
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
      worktree: new WorktreeRemovalService({
        databasePath: dbPath,
        workbenchDataDir,
      }),
      worktreeSafety: new WorktreeSafetyService({ databasePath: dbPath }),
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    const baseUrl = `http://127.0.0.1:${String(port)}`;

    const post = (route: string, body: unknown) =>
      fetch(`${baseUrl}/api/workbench/worktree/${route}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: baseUrl,
          cookie: "t3=session",
        },
        body: JSON.stringify(body),
      });

    try {
      // 1. inspect-thread requires orchestration:operate (403 with only orchestration:read)
      const inspectDenied = await post("inspect-thread", {
        environmentId: "env-local",
        threadId: "thread-http",
        worktreePath: projectWt,
      });
      assert.equal(inspectDenied.status, 403);

      // 2. Grant orchestration:operate -> inspect-thread succeeds, merge-to-default still 403
      permissionsState.permissions = ["orchestration:read", "orchestration:operate"];
      const inspectOk = await post("inspect-thread", {
        environmentId: "env-local",
        threadId: "thread-http",
        worktreePath: projectWt,
      });
      assert.equal(inspectOk.status, 200);
      const inspectBody = (await inspectOk.json()) as {
        hasWarnings: boolean;
        repositories: Array<{ unpushedCommitCount: number; canMergeToDefault: boolean }>;
      };
      assert.equal(inspectBody.hasWarnings, true);
      assert.equal(inspectBody.repositories.length, 1);
      assert.equal(inspectBody.repositories[0]?.unpushedCommitCount, 1);
      assert.equal(inspectBody.repositories[0]?.canMergeToDefault, true);

      const mergeDenied = await post("merge-to-default", {
        environmentId: "env-local",
        threadId: "thread-http",
        worktreePath: apiWt,
        repositoryPath: repoPath,
      });
      assert.equal(mergeDenied.status, 403);

      // 3. Grant source-control:write -> preflight includes gitSafety & merge-to-default succeeds
      permissionsState.permissions = [
        "orchestration:read",
        "orchestration:operate",
        "source-control:write",
      ];
      const preflightRes = await post("remove-repository/preflight", {
        environmentId: "env-local",
        threadId: "thread-http",
        worktreePath: projectWt,
        repositoryPath: repoPath,
        fetchRemote: true,
      });
      assert.equal(preflightRes.status, 200);
      const preflightBody = (await preflightRes.json()) as {
        canRemove: boolean;
        gitSafety: { hasWarnings: boolean; unmergedCommitCount: number } | null;
      };
      assert.equal(preflightBody.canRemove, true);
      assert.ok(preflightBody.gitSafety);
      assert.equal(preflightBody.gitSafety.hasWarnings, true);
      assert.equal(preflightBody.gitSafety.unmergedCommitCount, 1);

      const mergeOk = await post("merge-to-default", {
        environmentId: "env-local",
        threadId: "thread-http",
        worktreePath: apiWt,
        repositoryPath: repoPath,
      });
      assert.equal(mergeOk.status, 200);
      const mergeBody = (await mergeOk.json()) as {
        merged: boolean;
        fastForward: boolean;
        pushed: boolean;
      };
      assert.equal(mergeBody.merged, true);
      assert.equal(mergeBody.fastForward, true);
      assert.equal(mergeBody.pushed, true);

      // Subsequent inspect-thread is now completely clean!
      const inspectAfter = await post("inspect-thread", {
        environmentId: "env-local",
        threadId: "thread-http",
        worktreePath: projectWt,
      });
      assert.equal(inspectAfter.status, 200);
      const inspectAfterBody = (await inspectAfter.json()) as { hasWarnings: boolean };
      assert.equal(inspectAfterBody.hasWarnings, false);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
