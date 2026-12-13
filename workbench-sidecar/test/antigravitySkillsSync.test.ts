import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";

import { ProjectWorkspacesReader } from "../src/state/ProjectWorkspacesReader.ts";
import { AntigravitySkillsSyncService } from "../src/tools/antigravitySkillsSync.ts";
import { McpSchemaService } from "../src/tools/mcpSchemas.ts";
import { handleToolsRoute } from "../src/tools/routes.ts";
import { ToolSearchService } from "../src/tools/search.ts";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function git(cwd: string, args: readonly string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
      GIT_TERMINAL_PROMPT: "0",
    },
  }).trim();
}

function createStateDb(
  dbPath: string,
  seed: {
    readonly projects: readonly {
      readonly projectId: string;
      readonly workspaceRoot: string;
      readonly deletedAt?: string | null;
    }[];
    readonly taskFolders?: readonly {
      readonly root: string;
      readonly projectId: string;
      readonly projectPath: string;
    }[];
    readonly threads?: readonly {
      readonly threadId: string;
      readonly projectId: string;
      readonly worktreePath: string | null;
      readonly deletedAt?: string | null;
      readonly archivedAt?: string | null;
      readonly updatedAt?: string | null;
      readonly toolOverrides?: { readonly skills?: Readonly<Record<string, boolean>> };
    }[];
  },
): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE projection_projects (
        project_id TEXT PRIMARY KEY,
        title TEXT,
        workspace_root TEXT NOT NULL,
        deleted_at TEXT
      );
      CREATE TABLE task_folders (
        root TEXT PRIMARY KEY,
        project_id TEXT,
        project_path TEXT
      );
      CREATE TABLE orchestration_v2_projection_threads (
        thread_id TEXT PRIMARY KEY,
        project_id TEXT,
        updated_at TEXT,
        archived_at TEXT,
        deleted_at TEXT,
        payload_json TEXT NOT NULL
      );
    `);
    const insertProj = db.prepare(
      "INSERT INTO projection_projects (project_id, title, workspace_root, deleted_at) VALUES (?, ?, ?, ?)",
    );
    for (const p of seed.projects) {
      insertProj.run(p.projectId, p.projectId, p.workspaceRoot, p.deletedAt ?? null);
    }
    const insertFolder = db.prepare(
      "INSERT INTO task_folders (root, project_id, project_path) VALUES (?, ?, ?)",
    );
    for (const f of seed.taskFolders ?? []) {
      insertFolder.run(f.root, f.projectId, f.projectPath);
    }
    const insertThread = db.prepare(
      "INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, updated_at, archived_at, deleted_at, payload_json) VALUES (?, ?, ?, ?, ?, ?)",
    );
    for (const t of seed.threads ?? []) {
      insertThread.run(
        t.threadId,
        t.projectId,
        t.updatedAt ?? "2026-12-10T00:00:00Z",
        t.archivedAt ?? null,
        t.deletedAt ?? null,
        JSON.stringify({
          worktreePath: t.worktreePath,
          ...(t.toolOverrides ? { toolOverrides: t.toolOverrides } : {}),
        }),
      );
    }
  } finally {
    db.close();
  }
}

describe("ProjectWorkspacesReader", () => {
  it("reads project workspaceRoot and deduplicates active task_folders and thread worktrees", async () => {
    const tmp = makeTempDir("ag-ws-reader-");
    try {
      const dbPath = path.join(tmp, "statev2.sqlite");
      createStateDb(dbPath, {
        projects: [
          { projectId: "proj-1", workspaceRoot: "/repo/main" },
          {
            projectId: "proj-del",
            workspaceRoot: "/repo/deleted",
            deletedAt: "2026-12-01T00:00:00Z",
          },
        ],
        taskFolders: [
          { root: "/wt/a", projectId: "proj-1", projectPath: "/wt/a" },
          { root: "/wt/b", projectId: "proj-1", projectPath: "/wt/b" },
        ],
        threads: [
          { threadId: "t1", projectId: "proj-1", worktreePath: "/wt/b" },
          { threadId: "t2", projectId: "proj-1", worktreePath: "/wt/c" },
          {
            threadId: "t3",
            projectId: "proj-1",
            worktreePath: "/wt/deleted",
            deletedAt: "2026-12-02T00:00:00Z",
          },
          { threadId: "t4", projectId: "proj-1", worktreePath: null },
        ],
      });

      const reader = new ProjectWorkspacesReader(dbPath);
      const snap = await reader.readProjectWorkspaces({ projectId: "proj-1" });
      assert.equal(snap.workspaceRoot, "/repo/main");
      assert.deepEqual([...snap.worktreePaths].sort(), ["/wt/a", "/wt/b", "/wt/c"]);

      const deletedSnap = await reader.readProjectWorkspaces({ projectId: "proj-del" });
      assert.equal(deletedSnap.workspaceRoot, null);
      assert.deepEqual(deletedSnap.worktreePaths, []);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("extracts active non-subagent worktreeSkillOverrides and reads single thread worktree info", async () => {
    const tmp = makeTempDir("ag-ws-thread-");
    try {
      const dbPath = path.join(tmp, "statev2.sqlite");
      createStateDb(dbPath, {
        projects: [{ projectId: "proj-1", workspaceRoot: "/repo/main" }],
        threads: [
          {
            threadId: "t-old",
            projectId: "proj-1",
            worktreePath: "/wt/a",
            updatedAt: "2026-12-10T01:00:00Z",
            toolOverrides: { skills: { brainstorming: false } },
          },
          {
            threadId: "t-new",
            projectId: "proj-1",
            worktreePath: "/wt/a",
            updatedAt: "2026-12-10T02:00:00Z",
            toolOverrides: { skills: { impeccable: true } },
          },
          {
            threadId: "thread:subagent:abc",
            projectId: "proj-1",
            worktreePath: "/wt/a",
            updatedAt: "2026-12-10T03:00:00Z",
            toolOverrides: { skills: { grilling: false } },
          },
          {
            threadId: "t-archived",
            projectId: "proj-1",
            worktreePath: "/wt/b",
            archivedAt: "2026-12-10T03:00:00Z",
            toolOverrides: { skills: { grilling: false } },
          },
          {
            threadId: "t-local",
            projectId: "proj-1",
            worktreePath: null,
          },
        ],
      });

      const reader = new ProjectWorkspacesReader(dbPath);
      const projSnap = await reader.readProjectWorkspaces({ projectId: "proj-1" });
      assert.deepEqual(projSnap.worktreeSkillOverrides, {
        "/wt/a": { impeccable: true },
      });

      const wtThread = await reader.readThreadWorktree({ projectId: "proj-1", threadId: "t-new" });
      assert.equal(wtThread.workspaceRoot, "/repo/main");
      assert.equal(wtThread.worktreePath, "/wt/a");
      assert.deepEqual(wtThread.skillOverrides, { impeccable: true });

      const localThread = await reader.readThreadWorktree({
        projectId: "proj-1",
        threadId: "t-local",
      });
      assert.equal(localThread.worktreePath, null);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("AntigravitySkillsSyncService", () => {
  it("syncs main git repo and git worktree cleanly with .git/info/exclude and cleans up on re-enable", async () => {
    const tmp = makeTempDir("ag-sync-git-");
    try {
      const repoDir = path.join(tmp, "repo");
      const wtDir = path.join(tmp, "wt-1");
      const stateDir = path.join(tmp, "t3-state");
      const dataDir = path.join(tmp, "sidecar-data");
      const homeDir = path.join(tmp, "home");
      fs.mkdirSync(repoDir, { recursive: true });
      fs.mkdirSync(stateDir, { recursive: true });
      fs.mkdirSync(dataDir, { recursive: true });

      git(repoDir, ["init", "-b", "main"]);
      fs.writeFileSync(path.join(repoDir, "README.md"), "# demo\n");
      git(repoDir, ["add", "README.md"]);
      git(repoDir, ["commit", "-m", "init"]);
      git(repoDir, ["worktree", "add", "-b", "feat-1", wtDir]);

      // Create a skill whose directory name differs from its SKILL.md frontmatter name.
      const renamedDir = path.join(homeDir, ".gemini", "config", "skills", "custom-folder-name");
      fs.mkdirSync(renamedDir, { recursive: true });
      fs.writeFileSync(
        path.join(renamedDir, "SKILL.md"),
        "---\nname: display-frontmatter-name\ndescription: demo\n---\n",
      );

      const service = new AntigravitySkillsSyncService({
        t3StateDir: stateDir,
        workbenchDataDir: dataDir,
        homeDir,
        projectWorkspaces: {
          readProjectWorkspaces: async () => ({
            projectId: "proj-1",
            workspaceRoot: repoDir,
            worktreePaths: [wtDir, path.join(tmp, "missing-wt")],
          }),
        },
      });

      const res = await service.syncProject({
        projectId: "proj-1",
        disabledSkills: [
          "brainstorming",
          "display-frontmatter-name",
          "anthropic-skills:pdf",
          "../evil",
        ],
      });

      assert.deepEqual(res.excludedSkills, ["brainstorming", "custom-folder-name"]);
      assert.equal(res.syncedDirectories.length, 2);
      assert.equal(res.skippedTracked.length, 0);
      assert.equal(res.failedDirectories.length, 0);

      for (const dir of [repoDir, wtDir]) {
        const manifest = JSON.parse(
          fs.readFileSync(path.join(dir, ".agent", "skills.json"), "utf8"),
        ) as { exclude: string[] };
        assert.deepEqual(manifest.exclude, ["brainstorming", "custom-folder-name"]);
        // Git status must remain completely clean in both main repo and worktree.
        assert.equal(git(dir, ["status", "--porcelain"]), "");
      }

      // Idempotent second call reports unchanged.
      const res2 = await service.syncProject({
        projectId: "proj-1",
        disabledSkills: ["brainstorming", "display-frontmatter-name"],
      });
      assert.equal(res2.syncedDirectories.length, 0);
      assert.equal(res2.unchangedDirectories.length, 2);

      // Re-enabling all skills removes .agent/skills.json and empty .agent/ directory.
      const res3 = await service.syncProject({
        projectId: "proj-1",
        disabledSkills: [],
      });
      assert.equal(res3.syncedDirectories.length, 2);
      for (const dir of [repoDir, wtDir]) {
        assert.equal(fs.existsSync(path.join(dir, ".agent")), false);
        assert.equal(git(dir, ["status", "--porcelain"]), "");
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("preserves existing entries, inherits, and hand-authored exclude items while managing only T3 items", async () => {
    const tmp = makeTempDir("ag-sync-merge-");
    try {
      const wsDir = path.join(tmp, "workspace");
      const agentDir = path.join(wsDir, ".agent");
      fs.mkdirSync(agentDir, { recursive: true });
      fs.writeFileSync(
        path.join(agentDir, "skills.json"),
        JSON.stringify(
          {
            entries: [{ path: "tools/skills" }],
            exclude: ["manual-team-exclude"],
          },
          null,
          2,
        ) + "\n",
      );

      const service = new AntigravitySkillsSyncService({
        t3StateDir: path.join(tmp, "t3"),
        workbenchDataDir: path.join(tmp, "data"),
        homeDir: path.join(tmp, "home"),
        projectWorkspaces: {
          readProjectWorkspaces: async () => ({
            projectId: "proj-merge",
            workspaceRoot: wsDir,
            worktreePaths: [],
          }),
        },
      });

      await service.syncProject({
        projectId: "proj-merge",
        disabledSkills: ["impeccable", "brainstorming"],
      });
      const afterAdd = JSON.parse(
        fs.readFileSync(path.join(agentDir, "skills.json"), "utf8"),
      ) as Record<string, unknown>;
      assert.deepEqual(afterAdd.entries, [{ path: "tools/skills" }]);
      assert.deepEqual(afterAdd.exclude, ["manual-team-exclude", "brainstorming", "impeccable"]);

      // Re-enable brainstorming; keep impeccable and manual-team-exclude.
      await service.syncProject({
        projectId: "proj-merge",
        disabledSkills: ["impeccable"],
      });
      const afterPartial = JSON.parse(
        fs.readFileSync(path.join(agentDir, "skills.json"), "utf8"),
      ) as Record<string, unknown>;
      assert.deepEqual(afterPartial.exclude, ["manual-team-exclude", "impeccable"]);

      // Re-enable everything; manual-team-exclude and entries must still remain intact!
      await service.syncProject({
        projectId: "proj-merge",
        disabledSkills: [],
      });
      const afterClear = JSON.parse(
        fs.readFileSync(path.join(agentDir, "skills.json"), "utf8"),
      ) as Record<string, unknown>;
      assert.deepEqual(afterClear.entries, [{ path: "tools/skills" }]);
      assert.deepEqual(afterClear.exclude, ["manual-team-exclude"]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("skips git-tracked .agent/skills.json without modifying it and reports corrupt JSON safely", async () => {
    const tmp = makeTempDir("ag-sync-guards-");
    try {
      const trackedRepo = path.join(tmp, "tracked-repo");
      const brokenWs = path.join(tmp, "broken-ws");
      fs.mkdirSync(path.join(trackedRepo, ".agent"), { recursive: true });
      fs.mkdirSync(path.join(brokenWs, ".agent"), { recursive: true });

      git(trackedRepo, ["init", "-b", "main"]);
      const originalTracked = '{"entries":[{"path":"team-skills"}]}\n';
      fs.writeFileSync(path.join(trackedRepo, ".agent", "skills.json"), originalTracked);
      git(trackedRepo, ["add", ".agent/skills.json"]);
      git(trackedRepo, ["commit", "-m", "track skills.json"]);

      fs.writeFileSync(path.join(brokenWs, ".agent", "skills.json"), "{ invalid json");

      const service = new AntigravitySkillsSyncService({
        t3StateDir: path.join(tmp, "t3"),
        workbenchDataDir: path.join(tmp, "data"),
        homeDir: path.join(tmp, "home"),
        projectWorkspaces: {
          readProjectWorkspaces: async () => ({
            projectId: "proj-guard",
            workspaceRoot: trackedRepo,
            worktreePaths: [brokenWs],
          }),
        },
      });

      const res = await service.syncProject({
        projectId: "proj-guard",
        disabledSkills: ["impeccable"],
      });
      assert.deepEqual(res.skippedTracked, [fs.realpathSync(trackedRepo)]);
      assert.equal(res.failedDirectories.length, 1);
      assert.equal(res.failedDirectories[0]!.directory, fs.realpathSync(brokenWs));
      assert.equal(
        fs.readFileSync(path.join(trackedRepo, ".agent", "skills.json"), "utf8"),
        originalTracked,
      );
      assert.equal(
        fs.readFileSync(path.join(brokenWs, ".agent", "skills.json"), "utf8"),
        "{ invalid json",
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("falls back to reading merged global + project disabledSkills from settings.json when omitted", async () => {
    const tmp = makeTempDir("ag-sync-settings-");
    try {
      const wsDir = path.join(tmp, "ws");
      const stateDir = path.join(tmp, "t3");
      fs.mkdirSync(wsDir, { recursive: true });
      fs.mkdirSync(stateDir, { recursive: true });
      fs.writeFileSync(
        path.join(stateDir, "settings.json"),
        JSON.stringify({
          disabledSkills: ["global-off", "re-enabled-in-project"],
          projectSettingsOverrides: {
            "proj-s": {
              disabledSkills: {
                "re-enabled-in-project": false,
                "project-off": true,
              },
            },
          },
        }),
      );

      const service = new AntigravitySkillsSyncService({
        t3StateDir: stateDir,
        workbenchDataDir: path.join(tmp, "data"),
        homeDir: path.join(tmp, "home"),
        projectWorkspaces: {
          readProjectWorkspaces: async () => ({
            projectId: "proj-s",
            workspaceRoot: wsDir,
            worktreePaths: [],
          }),
        },
      });

      const res = await service.syncProject({ projectId: "proj-s" });
      assert.deepEqual(res.excludedSkills, ["global-off", "project-off"]);
      const manifest = JSON.parse(
        fs.readFileSync(path.join(wsDir, ".agent", "skills.json"), "utf8"),
      ) as { exclude: string[] };
      assert.deepEqual(manifest.exclude, ["global-off", "project-off"]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("syncs single worktree thread without touching project root, rejects local threads, and preserves worktree overrides on project sync", async () => {
    const tmp = makeTempDir("ag-sync-thread-wt-");
    try {
      const rootDir = path.join(tmp, "main-ws");
      const wt1Dir = path.join(tmp, "wt-1");
      const wt2Dir = path.join(tmp, "wt-2");
      const stateDir = path.join(tmp, "t3");
      const dataDir = path.join(tmp, "data");
      fs.mkdirSync(rootDir, { recursive: true });
      fs.mkdirSync(wt1Dir, { recursive: true });
      fs.mkdirSync(wt2Dir, { recursive: true });
      fs.mkdirSync(stateDir, { recursive: true });
      fs.writeFileSync(
        path.join(stateDir, "settings.json"),
        JSON.stringify({
          projectSettingsOverrides: {
            "proj-wt": {
              disabledSkills: { brainstorming: true, impeccable: true },
            },
          },
        }),
      );

      const service = new AntigravitySkillsSyncService({
        t3StateDir: stateDir,
        workbenchDataDir: dataDir,
        homeDir: path.join(tmp, "home"),
        projectWorkspaces: {
          readProjectWorkspaces: async () => ({
            projectId: "proj-wt",
            workspaceRoot: rootDir,
            worktreePaths: [wt1Dir, wt2Dir],
            worktreeSkillOverrides: {
              [wt1Dir]: { impeccable: true, grilling: false },
            },
          }),
          readThreadWorktree: async ({ threadId }) => {
            if (threadId === "t-local") {
              return {
                projectId: "proj-wt",
                threadId,
                workspaceRoot: rootDir,
                worktreePath: null,
                skillOverrides: null,
              };
            }
            if (threadId === "t-same-as-root") {
              return {
                projectId: "proj-wt",
                threadId,
                workspaceRoot: rootDir,
                worktreePath: rootDir,
                skillOverrides: null,
              };
            }
            return {
              projectId: "proj-wt",
              threadId,
              workspaceRoot: rootDir,
              worktreePath: wt1Dir,
              skillOverrides: { impeccable: true, grilling: false },
            };
          },
        },
      });

      // Local threads must be rejected with worktree_required (400).
      await assert.rejects(
        () =>
          service.syncThreadWorktree({
            projectId: "proj-wt",
            threadId: "t-local",
            disabledSkills: ["grilling"],
          }),
        (error: unknown) =>
          typeof error === "object" &&
          error !== null &&
          (error as { code?: string; status?: number }).code === "worktree_required" &&
          (error as { status?: number }).status === 400,
      );
      await assert.rejects(
        () =>
          service.syncThreadWorktree({
            projectId: "proj-wt",
            threadId: "t-same-as-root",
            disabledSkills: ["grilling"],
          }),
        (error: unknown) =>
          typeof error === "object" &&
          error !== null &&
          (error as { code?: string }).code === "worktree_required",
      );

      // Syncing thread wt1 updates ONLY wt1 (project root and wt2 remain untouched).
      const threadRes = await service.syncThreadWorktree({
        projectId: "proj-wt",
        threadId: "t-wt1",
      });
      assert.deepEqual(threadRes.excludedSkills, ["brainstorming", "grilling"]);
      assert.deepEqual(threadRes.syncedDirectories, [fs.realpathSync(wt1Dir)]);
      assert.equal(fs.existsSync(path.join(rootDir, ".agent")), false);
      assert.equal(fs.existsSync(path.join(wt2Dir, ".agent")), false);

      // Later project-level sync updates root + wt2 with project defaults, while preserving wt1's thread override!
      const projRes = await service.syncProject({
        projectId: "proj-wt",
        disabledSkills: ["brainstorming", "impeccable", "quarkclouddrive"],
      });
      assert.deepEqual(projRes.excludedSkills, ["brainstorming", "impeccable", "quarkclouddrive"]);

      const rootManifest = JSON.parse(
        fs.readFileSync(path.join(rootDir, ".agent", "skills.json"), "utf8"),
      ) as { exclude: string[] };
      const wt1Manifest = JSON.parse(
        fs.readFileSync(path.join(wt1Dir, ".agent", "skills.json"), "utf8"),
      ) as { exclude: string[] };
      const wt2Manifest = JSON.parse(
        fs.readFileSync(path.join(wt2Dir, ".agent", "skills.json"), "utf8"),
      ) as { exclude: string[] };

      assert.deepEqual(rootManifest.exclude, ["brainstorming", "impeccable", "quarkclouddrive"]);
      assert.deepEqual(wt2Manifest.exclude, ["brainstorming", "impeccable", "quarkclouddrive"]);
      // wt1 inherits quarkclouddrive from project, keeps impeccable enabled (not excluded), and keeps grilling excluded!
      assert.deepEqual(wt1Manifest.exclude, ["brainstorming", "grilling", "quarkclouddrive"]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("detaches shared project-root .agent symlink in multi-repo worktree without touching project root", async () => {
    const tmp = makeTempDir("ag-sync-wt-symlink-");
    try {
      const rootDir = path.join(tmp, "workspace");
      const wtDir = path.join(tmp, "worktree-multi");
      const wtClearDir = path.join(tmp, "worktree-clear");
      const rootAgentDir = path.join(rootDir, ".agent");
      fs.mkdirSync(rootAgentDir, { recursive: true });
      fs.mkdirSync(wtDir, { recursive: true });
      fs.mkdirSync(wtClearDir, { recursive: true });

      const rootOriginal = `${JSON.stringify({ exclude: ["root-only-skill"] }, null, 2)}\n`;
      fs.writeFileSync(path.join(rootAgentDir, "skills.json"), rootOriginal);
      fs.symlinkSync(rootAgentDir, path.join(wtDir, ".agent"), "dir");
      fs.symlinkSync(rootAgentDir, path.join(wtClearDir, ".agent"), "dir");

      const service = new AntigravitySkillsSyncService({
        t3StateDir: path.join(tmp, "t3"),
        workbenchDataDir: path.join(tmp, "data"),
        homeDir: path.join(tmp, "home"),
        projectWorkspaces: {
          readProjectWorkspaces: async () => ({
            projectId: "proj-multi",
            workspaceRoot: rootDir,
            worktreePaths: [wtDir, wtClearDir],
          }),
          readThreadWorktree: async ({ threadId }) => ({
            projectId: "proj-multi",
            threadId,
            workspaceRoot: rootDir,
            worktreePath: threadId === "t-clear" ? wtClearDir : wtDir,
            skillOverrides: null,
          }),
        },
      });

      const res = await service.syncThreadWorktree({
        projectId: "proj-multi",
        threadId: "t-multi",
        disabledSkills: ["worktree-only-skill"],
      });

      assert.deepEqual(res.failedDirectories, []);
      assert.deepEqual(res.syncedDirectories, [fs.realpathSync(wtDir)]);
      assert.equal(fs.lstatSync(path.join(wtDir, ".agent")).isSymbolicLink(), false);
      assert.equal(fs.lstatSync(path.join(wtDir, ".agent")).isDirectory(), true);

      const wtManifest = JSON.parse(
        fs.readFileSync(path.join(wtDir, ".agent", "skills.json"), "utf8"),
      ) as { exclude: string[] };
      assert.deepEqual(wtManifest.exclude, ["worktree-only-skill"]);
      assert.equal(fs.readFileSync(path.join(rootAgentDir, "skills.json"), "utf8"), rootOriginal);

      const clearRes = await service.syncThreadWorktree({
        projectId: "proj-multi",
        threadId: "t-clear",
        disabledSkills: [],
      });
      assert.deepEqual(clearRes.failedDirectories, []);
      assert.deepEqual(clearRes.syncedDirectories, [fs.realpathSync(wtClearDir)]);
      assert.equal(fs.existsSync(path.join(wtClearDir, ".agent")), false);
      assert.equal(fs.readFileSync(path.join(rootAgentDir, "skills.json"), "utf8"), rootOriginal);

      // Git worktree with shared project-root .agent symlink also maintains .git/info/exclude cleanly.
      const gitRoot = path.join(tmp, "git-root");
      const gitWt = path.join(tmp, "git-wt");
      fs.mkdirSync(gitRoot, { recursive: true });
      git(gitRoot, ["init", "-b", "main"]);
      fs.writeFileSync(path.join(gitRoot, "README.md"), "# repo\n");
      git(gitRoot, ["add", "README.md"]);
      git(gitRoot, ["commit", "-m", "init"]);
      git(gitRoot, ["worktree", "add", "-b", "wt-symlink", gitWt]);
      fs.mkdirSync(path.join(gitRoot, ".agent"), { recursive: true });
      fs.writeFileSync(
        path.join(gitRoot, ".agent", "skills.json"),
        '{\n  "exclude": ["root-keep"]\n}\n',
      );
      fs.symlinkSync(path.join(gitRoot, ".agent"), path.join(gitWt, ".agent"), "dir");

      const gitService = new AntigravitySkillsSyncService({
        t3StateDir: path.join(tmp, "t3"),
        workbenchDataDir: path.join(tmp, "data-git"),
        homeDir: path.join(tmp, "home"),
        projectWorkspaces: {
          readProjectWorkspaces: async () => ({
            projectId: "proj-git-symlink",
            workspaceRoot: gitRoot,
            worktreePaths: [gitWt],
          }),
          readThreadWorktree: async ({ threadId }) => ({
            projectId: "proj-git-symlink",
            threadId,
            workspaceRoot: gitRoot,
            worktreePath: gitWt,
            skillOverrides: null,
          }),
        },
      });
      const gitWtRes = await gitService.syncThreadWorktree({
        projectId: "proj-git-symlink",
        threadId: "t-git-wt",
        disabledSkills: ["wt-only"],
      });
      assert.deepEqual(gitWtRes.failedDirectories, []);
      assert.equal(fs.lstatSync(path.join(gitWt, ".agent")).isSymbolicLink(), false);
      assert.equal(git(gitWt, ["status", "--porcelain"]), "");
      assert.deepEqual(
        (
          JSON.parse(fs.readFileSync(path.join(gitRoot, ".agent", "skills.json"), "utf8")) as {
            exclude: string[];
          }
        ).exclude,
        ["root-keep"],
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("still rejects .agent symlinks pointing outside project root .agent", async () => {
    const tmp = makeTempDir("ag-sync-wt-evil-symlink-");
    try {
      const rootDir = path.join(tmp, "workspace");
      const wtExternal = path.join(tmp, "wt-external");
      const wtOtherSubdir = path.join(tmp, "wt-other-subdir");
      const externalDir = path.join(tmp, "outside-secret");
      const rootSubdir = path.join(rootDir, "other-dir");
      fs.mkdirSync(path.join(rootDir, ".agent"), { recursive: true });
      fs.mkdirSync(rootSubdir, { recursive: true });
      fs.mkdirSync(wtExternal, { recursive: true });
      fs.mkdirSync(wtOtherSubdir, { recursive: true });
      fs.mkdirSync(externalDir, { recursive: true });

      fs.symlinkSync(externalDir, path.join(wtExternal, ".agent"), "dir");
      fs.symlinkSync(rootSubdir, path.join(wtOtherSubdir, ".agent"), "dir");

      const service = new AntigravitySkillsSyncService({
        t3StateDir: path.join(tmp, "t3"),
        workbenchDataDir: path.join(tmp, "data"),
        homeDir: path.join(tmp, "home"),
        projectWorkspaces: {
          readProjectWorkspaces: async () => ({
            projectId: "proj-evil",
            workspaceRoot: rootDir,
            worktreePaths: [wtExternal, wtOtherSubdir],
          }),
          readThreadWorktree: async ({ threadId }) => ({
            projectId: "proj-evil",
            threadId,
            workspaceRoot: rootDir,
            worktreePath: wtExternal,
            skillOverrides: null,
          }),
        },
      });

      const threadRes = await service.syncThreadWorktree({
        projectId: "proj-evil",
        threadId: "t-evil",
        disabledSkills: ["impeccable"],
      });
      assert.equal(threadRes.syncedDirectories.length, 0);
      assert.equal(threadRes.failedDirectories.length, 1);
      assert.match(threadRes.failedDirectories[0]!.error, /软链接/u);
      assert.equal(fs.lstatSync(path.join(wtExternal, ".agent")).isSymbolicLink(), true);
      assert.equal(fs.existsSync(path.join(externalDir, "skills.json")), false);

      const projRes = await service.syncProject({
        projectId: "proj-evil",
        disabledSkills: ["impeccable"],
      });
      assert.deepEqual(projRes.syncedDirectories, [fs.realpathSync(rootDir)]);
      assert.equal(projRes.failedDirectories.length, 2);
      assert.equal(fs.existsSync(path.join(externalDir, "skills.json")), false);
      assert.equal(fs.existsSync(path.join(rootSubdir, "skills.json")), false);

      // Even if project root .agent itself is a symlink escaping outside, chained worktree symlink must fail.
      const chainedRoot = path.join(tmp, "chained-root");
      const chainedWt = path.join(tmp, "chained-wt");
      fs.mkdirSync(chainedRoot, { recursive: true });
      fs.mkdirSync(chainedWt, { recursive: true });
      fs.symlinkSync(externalDir, path.join(chainedRoot, ".agent"), "dir");
      fs.symlinkSync(path.join(chainedRoot, ".agent"), path.join(chainedWt, ".agent"), "dir");

      const chainedService = new AntigravitySkillsSyncService({
        t3StateDir: path.join(tmp, "t3"),
        workbenchDataDir: path.join(tmp, "data-chained"),
        homeDir: path.join(tmp, "home"),
        projectWorkspaces: {
          readProjectWorkspaces: async () => ({
            projectId: "proj-chained",
            workspaceRoot: chainedRoot,
            worktreePaths: [chainedWt],
          }),
          readThreadWorktree: async ({ threadId }) => ({
            projectId: "proj-chained",
            threadId,
            workspaceRoot: chainedRoot,
            worktreePath: chainedWt,
            skillOverrides: null,
          }),
        },
      });
      const chainedRes = await chainedService.syncThreadWorktree({
        projectId: "proj-chained",
        threadId: "t-chained",
        disabledSkills: ["impeccable"],
      });
      assert.equal(chainedRes.failedDirectories.length, 1);
      assert.equal(fs.existsSync(path.join(externalDir, "skills.json")), false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("handleToolsRoute antigravity-skills-sync", () => {
  it("enforces local environment guard and syncs on POST", async () => {
    const tmp = makeTempDir("ag-route-");
    try {
      const wsDir = path.join(tmp, "ws");
      const stateDir = path.join(tmp, "t3");
      const dataDir = path.join(tmp, "data");
      fs.mkdirSync(wsDir, { recursive: true });
      fs.mkdirSync(stateDir, { recursive: true });
      fs.mkdirSync(dataDir, { recursive: true });

      const mcpSchemas = new McpSchemaService({
        t3StateDir: stateDir,
        workbenchDataDir: dataDir,
      });
      const search = new ToolSearchService({
        workbenchDataDir: dataDir,
        mcpSchemas,
      });
      const antigravitySkillsSync = new AntigravitySkillsSyncService({
        t3StateDir: stateDir,
        workbenchDataDir: dataDir,
        homeDir: path.join(tmp, "home"),
        projectWorkspaces: {
          readProjectWorkspaces: async () => ({
            projectId: "proj-route",
            workspaceRoot: wsDir,
            worktreePaths: [],
          }),
          readThreadWorktree: async () => ({
            projectId: "proj-route",
            threadId: "t-wt",
            workspaceRoot: wsDir,
            worktreePath: path.join(tmp, "wt-route"),
            skillOverrides: null,
          }),
        },
      });
      fs.mkdirSync(path.join(tmp, "wt-route"), { recursive: true });

      const server = http.createServer((req, res) => {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        handleToolsRoute(
          url.pathname.replace(/^\/api\/workbench\/tools\//, ""),
          req,
          res,
          url,
          { mcpSchemas, search, antigravitySkillsSync },
          {
            requireSessionScope: async () => null,
            requireLocalEnv: async (envId) => {
              if (envId !== "env-local") {
                const err = Object.assign(new Error("remote rejected"), {
                  code: "remote_environment_unsupported",
                  status: 400,
                });
                throw err;
              }
            },
            requireJsonContentType: () => {},
          },
        ).catch((error: unknown) => {
          const status =
            typeof error === "object" && error !== null && "status" in error
              ? Number((error as { status: unknown }).status)
              : 500;
          res.statusCode = status;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ error: { message: String(error) } }));
        });
      });

      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      assert(address && typeof address === "object");
      const base = `http://127.0.0.1:${String(address.port)}`;
      try {
        const remoteResp = await fetch(`${base}/api/workbench/tools/antigravity-skills-sync`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            environmentId: "env-remote",
            projectId: "proj-route",
            disabledSkills: ["impeccable"],
          }),
        });
        assert.equal(remoteResp.status, 400);

        const okResp = await fetch(`${base}/api/workbench/tools/antigravity-skills-sync`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            environmentId: "env-local",
            projectId: "proj-route",
            disabledSkills: ["impeccable"],
          }),
        });
        assert.equal(okResp.status, 200);
        const body = (await okResp.json()) as {
          ok: boolean;
          data: { excludedSkills: string[]; syncedDirectories: string[] };
        };
        assert.equal(body.ok, true);
        assert.deepEqual(body.data.excludedSkills, ["impeccable"]);
        assert.equal(body.data.syncedDirectories.length, 1);

        const threadResp = await fetch(`${base}/api/workbench/tools/antigravity-skills-sync`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            environmentId: "env-local",
            projectId: "proj-route",
            threadId: "t-wt",
            disabledSkills: ["brainstorming"],
          }),
        });
        assert.equal(threadResp.status, 200);
        const threadBody = (await threadResp.json()) as {
          ok: boolean;
          data: { excludedSkills: string[]; syncedDirectories: string[] };
        };
        assert.equal(threadBody.ok, true);
        assert.deepEqual(threadBody.data.excludedSkills, ["brainstorming"]);
        assert.deepEqual(threadBody.data.syncedDirectories, [
          fs.realpathSync(path.join(tmp, "wt-route")),
        ]);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
