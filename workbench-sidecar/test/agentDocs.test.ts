import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { promisify } from "node:util";

import { AgentDocsService, parseAgentDocFrontmatter } from "../src/agent-docs/service.ts";
import { LocalEnvironmentResolver, SessionAuthenticator } from "../src/auth.ts";
import type { SidecarConfig } from "../src/config.ts";
import { InstructionFilesService } from "../src/instruction-files/service.ts";
import { SerialQueue, type MagpieClient } from "../src/magpie.ts";
import { createServer } from "../src/server.ts";
import type { Installer } from "../src/skills/installer.ts";
import type { SkillsShService } from "../src/skills/skills-sh.ts";

const execFileAsync = promisify(execFile);

async function makeTempEnv(): Promise<{
  readonly tmpRoot: string;
  readonly homeDir: string;
  readonly repoDir: string;
  readonly cleanup: () => Promise<void>;
}> {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "wb-agent-docs-"));
  const homeDir = path.join(tmpRoot, "home");
  const repoDir = path.join(homeDir, "agent", "agent-docs");
  await mkdir(homeDir, { recursive: true });
  return {
    tmpRoot,
    homeDir,
    repoDir,
    cleanup: () => rm(tmpRoot, { recursive: true, force: true }),
  };
}

async function git(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", [...args], {
    cwd,
    encoding: "utf8",
  });
  return stdout;
}

const MOCK_CHECK_SCRIPT = `
import fs from "node:fs";
import path from "node:path";

const write = process.argv.includes("--write");
const repoDir = process.cwd();
const docsDir = path.join(repoDir, "docs");
const errors = [];
const warnings = [];
let checkedFiles = 0;

const agentsPath = path.join(repoDir, "AGENTS.md");
if (fs.existsSync(agentsPath)) {
  checkedFiles += 1;
  const bytes = fs.statSync(agentsPath).size;
  if (bytes > 3072) {
    errors.push({ file: "AGENTS.md", rule: "agents_size", message: "AGENTS.md 超过 3072 字节上限" });
  }
}

const docFiles = [];
function walk(dir, rel) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const nextRel = rel + "/" + entry.name;
    if (entry.isDirectory()) walk(full, nextRel);
    else if (entry.isFile() && entry.name.endsWith(".md")) docFiles.push(nextRel);
  }
}
walk(docsDir, "docs");
docFiles.sort();

for (const rel of docFiles) {
  checkedFiles += 1;
  const text = fs.readFileSync(path.join(repoDir, rel), "utf8");
  if (!text.startsWith("---")) {
    errors.push({ file: rel, rule: "frontmatter_required", message: "缺少 YAML frontmatter" });
  } else if (text.includes("FORBIDDEN_TOKEN")) {
    errors.push({ file: rel, rule: "forbidden_token", message: "包含禁用标记 FORBIDDEN_TOKEN" });
  }
}

let indexUpdated = false;
if (write && errors.length === 0) {
  const indexContent = "# INDEX\\n\\n" + docFiles.map((f) => "- " + f).join("\\n") + "\\n";
  const indexPath = path.join(repoDir, "INDEX.md");
  const prev = fs.existsSync(indexPath) ? fs.readFileSync(indexPath, "utf8") : "";
  if (prev !== indexContent) {
    fs.writeFileSync(indexPath, indexContent, "utf8");
    indexUpdated = true;
  }
}

const payload = { ok: errors.length === 0, checkedFiles, indexUpdated, errors, warnings };
process.stdout.write(JSON.stringify(payload) + "\\n");
process.exit(errors.length === 0 ? 0 : 1);
`;

const MOCK_DOCTOR_SCRIPT = `
import fs from "node:fs";
import path from "node:path";

const repoDir = process.cwd();
const homeDir = process.env.HOME || "";
const agentsPath = path.join(repoDir, "AGENTS.md");
const targets = [
  { id: "codex", label: "Codex 全局入口", target: path.join(homeDir, ".codex", "AGENTS.md") },
  { id: "claude", label: "Claude 全局入口", target: path.join(homeDir, ".claude", "CLAUDE.md") },
  { id: "gemini", label: "Antigravity / Gemini 全局入口", target: path.join(homeDir, ".gemini", "GEMINI.md") },
];
const checks = targets.map((t) => {
  try {
    const st = fs.lstatSync(t.target);
    if (!st.isSymbolicLink()) {
      return { id: t.id, label: t.label, status: "warn", detail: "当前为普通文件，未软链到统一文档库", target: t.target };
    }
    const resolved = fs.realpathSync(t.target);
    const expected = fs.realpathSync(agentsPath);
    if (resolved === expected) {
      return { id: t.id, label: t.label, status: "ok", detail: "软链正常", target: t.target };
    }
    return { id: t.id, label: t.label, status: "error", detail: "软链指向其他路径", target: t.target };
  } catch {
    return { id: t.id, label: t.label, status: "error", detail: "文件不存在", target: t.target };
  }
});
const ok = checks.every((c) => c.status === "ok");
process.stdout.write(JSON.stringify({ ok, repoDir, agentsPath, checks }) + "\\n");
process.exit(ok ? 0 : 1);
`;

async function initSampleAgentDocsRepo(repoDir: string): Promise<void> {
  await mkdir(path.join(repoDir, "docs", "eng"), { recursive: true });
  await mkdir(path.join(repoDir, "scripts"), { recursive: true });
  await writeFile(path.join(repoDir, "AGENTS.md"), "# Global Rules\n\nKeep it concise.\n", "utf8");
  await writeFile(
    path.join(repoDir, "docs", "eng", "testing.md"),
    [
      "---",
      'title: "测试规范"',
      'description: "单测与浏览器测试约定"',
      "scope: engineering",
      "triggers:",
      "  - vitest",
      "  - unit test",
      "---",
      "",
      "# Testing Guide",
      "",
      "Always use isolated temp dirs.",
      "",
    ].join("\n"),
    "utf8",
  );
  await writeFile(path.join(repoDir, "INDEX.md"), "# INDEX\n\n- docs/eng/testing.md\n", "utf8");
  await writeFile(path.join(repoDir, "scripts", "check.mjs"), MOCK_CHECK_SCRIPT, "utf8");
  await writeFile(path.join(repoDir, "scripts", "doctor.mjs"), MOCK_DOCTOR_SCRIPT, "utf8");

  await git(repoDir, ["init", "-b", "main"]);
  await git(repoDir, ["config", "user.email", "test@example.com"]);
  await git(repoDir, ["config", "user.name", "Test User"]);
  await git(repoDir, ["add", "-A"]);
  await git(repoDir, ["commit", "-m", "chore: init agent-docs"]);
}

function listen(server: http.Server): Promise<{ origin: string; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("Unexpected server address"));
        return;
      }
      resolve({
        origin: `http://127.0.0.1:${String(address.port)}`,
        close: () =>
          new Promise<void>((res, rej) => server.close((err) => (err ? rej(err) : res()))),
      });
    });
  });
}

async function createTestServer(options: {
  readonly homeDir: string;
  readonly repoDir: string;
  readonly magpie?: Pick<MagpieClient, "get" | "call"> | null;
  readonly translateFn?: (input: {
    readonly content: string;
    readonly signal?: AbortSignal;
  }) => Promise<{
    readonly translated: string;
    readonly cached: boolean;
    readonly alreadyChinese: boolean;
  }>;
}): Promise<{
  readonly origin: string;
  readonly t3Origin: string;
  readonly close: () => Promise<void>;
}> {
  const t3Mock = http.createServer((req, res) => {
    if (req.url === "/.well-known/t3/environment") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ environmentId: "env-local" }));
      return;
    }
    if (req.url === "/api/auth/session") {
      if (req.headers.cookie === "t3_session=valid") {
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            authenticated: true,
            role: "owner",
            permissions: ["orchestration:read", "orchestration:operate"],
          }),
        );
        return;
      }
      res.statusCode = 401;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  const t3Info = await listen(t3Mock);

  const config: SidecarConfig = {
    host: "127.0.0.1",
    port: 0,
    t3ServerOrigin: t3Info.origin,
    t3StateDir: path.join(options.homeDir, ".t3", "userdata"),
    t3DatabasePath: path.join(options.homeDir, ".t3", "userdata", "statev2.sqlite"),
    workbenchDataDir: path.join(options.homeDir, ".config", "t3code-workbench"),
    homeDir: options.homeDir,
    magpieBaseUrl: "http://127.0.0.1:3430",
    magpieWebKey: null,
    magpieConfigDir: path.join(options.homeDir, ".config", "magpie"),
    magpieLibraryDir: path.join(options.homeDir, ".config", "magpie", "library"),
    allowedOrigins: [],
    trustedProxyProto: false,
    githubToken: null,
    geminiTestOrigin: null,
    agentDocsDir: options.repoDir,
    fetchTimeoutMs: 5000,
  };

  const instructionFiles = new InstructionFilesService({
    homeDir: options.homeDir,
    workbenchDataDir: config.workbenchDataDir,
  });

  const agentDocs = new AgentDocsService({
    agentDocsDir: options.repoDir,
    homeDir: options.homeDir,
    magpie: options.magpie ?? null,
    magpieWrites: new SerialQueue(),
    translateMarkdown:
      options.translateFn ?? ((input) => instructionFiles.translateMarkdown(input)),
    now: () => Date.UTC(2026, 11, 13, 12, 0, 0),
  });

  const server = createServer({
    config,
    skills: {} as SkillsShService,
    installer: {} as Installer,
    auth: new SessionAuthenticator({ origin: t3Info.origin, timeoutMs: 2000 }),
    localEnvironment: new LocalEnvironmentResolver({ origin: t3Info.origin, timeoutMs: 2000 }),
    threadLaunchRelations: {
      query: async () => [],
      close: async () => undefined,
    } as never,
    instructionFiles,
    agentDocs,
  });

  const sidecarInfo = await listen(server);
  return {
    origin: sidecarInfo.origin,
    t3Origin: t3Info.origin,
    close: async () => {
      await sidecarInfo.close();
      await t3Info.close();
    },
  };
}

describe("parseAgentDocFrontmatter", () => {
  it("parses scalar fields and both inline and block triggers", () => {
    const inlineDoc = [
      "---",
      'title: "Release Flow"',
      "description: Deploy rules",
      "scope: ops",
      'triggers: ["deploy", "release"]',
      "---",
      "# Body",
    ].join("\n");
    assert.deepEqual(parseAgentDocFrontmatter(inlineDoc), {
      title: "Release Flow",
      description: "Deploy rules",
      scope: "ops",
      triggers: ["deploy", "release"],
    });

    const blockDoc = [
      "---",
      "title: 前端规范",
      "triggers:",
      "  - react",
      '  - "tailwind"',
      "---",
      "Body",
    ].join("\n");
    assert.deepEqual(parseAgentDocFrontmatter(blockDoc), {
      title: "前端规范",
      description: null,
      scope: null,
      triggers: ["react", "tailwind"],
    });
  });
});

describe("AgentDocs API & Service", () => {
  it("enforces 401 auth JSON, non-local environment guard, and JSON content-type on writes", async () => {
    const { homeDir, repoDir, cleanup } = await makeTempEnv();
    await initSampleAgentDocsRepo(repoDir);
    const srv = await createTestServer({ homeDir, repoDir });
    try {
      const unauthOverview = await fetch(
        `${srv.origin}/api/workbench/agent-docs/overview?environmentId=env-local`,
      );
      assert.equal(unauthOverview.status, 401);
      assert.match(unauthOverview.headers.get("content-type") ?? "", /application\/json/u);

      const unauthMagpie = await fetch(
        `${srv.origin}/api/workbench/agent-docs/magpie/overview?environmentId=env-local`,
      );
      assert.equal(unauthMagpie.status, 401);

      const nonLocal = await fetch(
        `${srv.origin}/api/workbench/agent-docs/overview?environmentId=env-remote`,
        { headers: { cookie: "t3_session=valid" } },
      );
      assert.ok(nonLocal.status === 400 || nonLocal.status === 403);
      const nonLocalJson = (await nonLocal.json()) as { error?: { message?: string } };
      assert.ok((nonLocalJson.error?.message ?? "").length > 0);

      const badContentType = await fetch(`${srv.origin}/api/workbench/agent-docs/file`, {
        method: "PUT",
        headers: { cookie: "t3_session=valid", origin: srv.t3Origin, "content-type": "text/plain" },
        body: "{}",
      });
      assert.equal(badContentType.status, 415);
    } finally {
      await srv.close();
      await cleanup();
    }
  });

  it("gracefully returns exists: false when default agent-docs repo is not initialized", async () => {
    const { homeDir, repoDir, cleanup } = await makeTempEnv();
    const srv = await createTestServer({ homeDir, repoDir });
    try {
      const res = await fetch(
        `${srv.origin}/api/workbench/agent-docs/overview?environmentId=env-local`,
        { headers: { cookie: "t3_session=valid" } },
      );
      assert.equal(res.status, 200);
      const json = (await res.json()) as { exists: boolean; files: unknown[]; repoDir: string };
      assert.equal(json.exists, false);
      assert.deepEqual(json.files, []);
      assert.equal(json.repoDir, repoDir);
    } finally {
      await srv.close();
      await cleanup();
    }
  });

  it("blocks path traversal, sensitive repoDir, wrong basename, read-only INDEX.md edits, and forbidden deletes", async () => {
    const { homeDir, repoDir, cleanup } = await makeTempEnv();
    await initSampleAgentDocsRepo(repoDir);
    const otherDir = path.join(homeDir, "agent", "other-repo");
    await mkdir(path.join(otherDir, ".git"), { recursive: true });
    const fakeNoGitDir = path.join(homeDir, "workspace", "agent-docs");
    await mkdir(fakeNoGitDir, { recursive: true });
    const sensitiveDir = path.join(homeDir, ".ssh", "agent-docs");
    await mkdir(path.join(sensitiveDir, ".git"), { recursive: true });

    const srv = await createTestServer({ homeDir, repoDir });
    const headers = {
      cookie: "t3_session=valid",
      origin: srv.t3Origin,
      "content-type": "application/json",
    };
    try {
      // Traversal in file path
      const traversal = await fetch(
        `${srv.origin}/api/workbench/agent-docs/file?environmentId=env-local&path=${encodeURIComponent("../secret.md")}`,
        { headers: { cookie: "t3_session=valid" } },
      );
      assert.equal(traversal.status, 400);

      // Script read blocked
      const readScript = await fetch(
        `${srv.origin}/api/workbench/agent-docs/file?environmentId=env-local&path=${encodeURIComponent("scripts/check.mjs")}`,
        { headers: { cookie: "t3_session=valid" } },
      );
      assert.equal(readScript.status, 400);

      // Wrong basename repoDir blocked
      const wrongBase = await fetch(
        `${srv.origin}/api/workbench/agent-docs/overview?environmentId=env-local&repoDir=${encodeURIComponent(otherDir)}`,
        { headers: { cookie: "t3_session=valid" } },
      );
      assert.equal(wrongBase.status, 400);

      // Missing .git repoDir blocked
      const missingGit = await fetch(
        `${srv.origin}/api/workbench/agent-docs/overview?environmentId=env-local&repoDir=${encodeURIComponent(fakeNoGitDir)}`,
        { headers: { cookie: "t3_session=valid" } },
      );
      assert.equal(missingGit.status, 400);

      // Sensitive dir blocked
      const sensitiveRes = await fetch(
        `${srv.origin}/api/workbench/agent-docs/overview?environmentId=env-local&repoDir=${encodeURIComponent(sensitiveDir)}`,
        { headers: { cookie: "t3_session=valid" } },
      );
      assert.equal(sensitiveRes.status, 403);

      // Editing INDEX.md blocked
      const editIndex = await fetch(`${srv.origin}/api/workbench/agent-docs/file`, {
        method: "PUT",
        headers,
        body: JSON.stringify({
          environmentId: "env-local",
          path: "INDEX.md",
          content: "# hacked",
        }),
      });
      assert.equal(editIndex.status, 400);

      // Deleting AGENTS.md and scripts/check.mjs blocked
      const delAgents = await fetch(`${srv.origin}/api/workbench/agent-docs/file`, {
        method: "DELETE",
        headers,
        body: JSON.stringify({ environmentId: "env-local", path: "AGENTS.md" }),
      });
      assert.equal(delAgents.status, 400);

      const delScript = await fetch(`${srv.origin}/api/workbench/agent-docs/file`, {
        method: "DELETE",
        headers,
        body: JSON.stringify({ environmentId: "env-local", path: "scripts/check.mjs" }),
      });
      assert.equal(delScript.status, 400);
    } finally {
      await srv.close();
      await cleanup();
    }
  });

  it("supports overview, file CRUD, optimistic locking 409, worktree repoDir, check, and git commit", async () => {
    const { homeDir, repoDir, cleanup } = await makeTempEnv();
    await initSampleAgentDocsRepo(repoDir);

    // Also add a git worktree under ~/.t3/worktrees/.../agent-docs
    const wtRoot = path.join(homeDir, ".t3", "worktrees", "agent", "t3-demo");
    await mkdir(wtRoot, { recursive: true });
    const wtAgentDocs = path.join(wtRoot, "agent-docs");
    await git(repoDir, ["worktree", "add", "-b", "t3/demo-docs", wtAgentDocs]);

    const srv = await createTestServer({ homeDir, repoDir });
    const headers = {
      cookie: "t3_session=valid",
      origin: srv.t3Origin,
      "content-type": "application/json",
    };
    try {
      // Overview on default repo
      const ovRes = await fetch(
        `${srv.origin}/api/workbench/agent-docs/overview?environmentId=env-local`,
        { headers: { cookie: "t3_session=valid" } },
      );
      assert.equal(ovRes.status, 200);
      const ov = (await ovRes.json()) as {
        exists: boolean;
        isWorktree: boolean;
        branch: string;
        dirty: boolean;
        files: Array<{ path: string; readOnly: boolean; title: string | null; triggers: string[] }>;
      };
      assert.equal(ov.exists, true);
      assert.equal(ov.isWorktree, false);
      assert.equal(ov.branch, "main");
      assert.equal(ov.dirty, false);
      assert.deepEqual(
        ov.files.map((f) => f.path),
        ["AGENTS.md", "INDEX.md", "docs/eng/testing.md"],
      );
      assert.equal(ov.files[1]?.readOnly, true);
      assert.equal(ov.files[2]?.title, "测试规范");
      assert.deepEqual(ov.files[2]?.triggers, ["vitest", "unit test"]);

      // Overview on worktree repoDir
      const wtOvRes = await fetch(
        `${srv.origin}/api/workbench/agent-docs/overview?environmentId=env-local&repoDir=${encodeURIComponent(wtAgentDocs)}`,
        { headers: { cookie: "t3_session=valid" } },
      );
      assert.equal(wtOvRes.status, 200);
      const wtOv = (await wtOvRes.json()) as { isWorktree: boolean; branch: string };
      assert.equal(wtOv.isWorktree, true);
      assert.equal(wtOv.branch, "t3/demo-docs");

      // Create new doc with auto-frontmatter template -> runs check.mjs --write updating INDEX.md
      const createRes = await fetch(`${srv.origin}/api/workbench/agent-docs/file`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          environmentId: "env-local",
          path: "docs/ops/deploy.md",
          title: "发布手册",
          scope: "ops",
          triggers: ["deploy", "release"],
          content: "# Deploy\n\nStep 1.\n",
        }),
      });
      assert.equal(createRes.status, 201);
      const created = (await createRes.json()) as {
        file: { path: string; mtimeMs: number; frontmatter: { title: string; scope: string } };
        checkResult: { ok: boolean; indexUpdated: boolean };
      };
      assert.equal(created.file.path, "docs/ops/deploy.md");
      assert.equal(created.file.frontmatter.title, "发布手册");
      assert.equal(created.file.frontmatter.scope, "ops");
      assert.equal(created.checkResult.ok, true);
      assert.equal(created.checkResult.indexUpdated, true);
      const updatedIndex = await readFile(path.join(repoDir, "INDEX.md"), "utf8");
      assert.ok(updatedIndex.includes("docs/ops/deploy.md"));

      // Optimistic lock 409 conflict
      const deployAbs = path.join(repoDir, "docs", "ops", "deploy.md");
      const future = new Date(created.file.mtimeMs + 5000);
      await utimes(deployAbs, future, future);

      const conflictRes = await fetch(`${srv.origin}/api/workbench/agent-docs/file`, {
        method: "PUT",
        headers,
        body: JSON.stringify({
          environmentId: "env-local",
          path: "docs/ops/deploy.md",
          content: "---\ntitle: Updated\n---\nFORBIDDEN_TOKEN\n",
          expectedMtimeMs: created.file.mtimeMs,
        }),
      });
      assert.equal(conflictRes.status, 409);

      // Force overwrite with invalid content -> PUT succeeds, returns failing checkResult
      const forceRes = await fetch(`${srv.origin}/api/workbench/agent-docs/file`, {
        method: "PUT",
        headers,
        body: JSON.stringify({
          environmentId: "env-local",
          path: "docs/ops/deploy.md",
          content: "---\ntitle: Updated\n---\nFORBIDDEN_TOKEN\n",
          expectedMtimeMs: created.file.mtimeMs,
          force: true,
        }),
      });
      assert.equal(forceRes.status, 200);
      const forceJson = (await forceRes.json()) as {
        checkResult: { ok: boolean; errors: Array<{ rule: string }> };
      };
      assert.equal(forceJson.checkResult.ok, false);
      assert.equal(forceJson.checkResult.errors[0]?.rule, "forbidden_token");

      // POST check reports same error
      const checkRes = await fetch(`${srv.origin}/api/workbench/agent-docs/check`, {
        method: "POST",
        headers,
        body: JSON.stringify({ environmentId: "env-local", write: false }),
      });
      assert.equal(checkRes.status, 200);
      const checkJson = (await checkRes.json()) as { ok: boolean; errors: Array<{ rule: string }> };
      assert.equal(checkJson.ok, false);
      assert.equal(checkJson.errors[0]?.rule, "forbidden_token");

      // git-commit must refuse when check fails
      const badCommitRes = await fetch(`${srv.origin}/api/workbench/agent-docs/git-commit`, {
        method: "POST",
        headers,
        body: JSON.stringify({ environmentId: "env-local", message: "docs: should fail" }),
      });
      assert.equal(badCommitRes.status, 400);
      const badCommitJson = (await badCommitRes.json()) as {
        errors: Array<{ rule: string }>;
        checkResult: { ok: boolean };
      };
      assert.equal(badCommitJson.checkResult.ok, false);
      assert.equal(badCommitJson.errors[0]?.rule, "forbidden_token");

      // Fix content -> git-status shows dirty -> git-commit succeeds
      const fixRes = await fetch(`${srv.origin}/api/workbench/agent-docs/file`, {
        method: "PUT",
        headers,
        body: JSON.stringify({
          environmentId: "env-local",
          path: "docs/ops/deploy.md",
          content: "---\ntitle: 发布手册\nscope: ops\n---\n# Clean\n",
          force: true,
        }),
      });
      assert.equal(fixRes.status, 200);

      const statusRes = await fetch(
        `${srv.origin}/api/workbench/agent-docs/git-status?environmentId=env-local`,
        { headers: { cookie: "t3_session=valid" } },
      );
      assert.equal(statusRes.status, 200);
      const gitStatus = (await statusRes.json()) as {
        branch: string;
        dirtyFiles: Array<{ path: string }>;
        commits: Array<{ subject: string }>;
      };
      assert.equal(gitStatus.branch, "main");
      assert.ok(gitStatus.dirtyFiles.some((f) => f.path.includes("docs/ops/deploy.md")));
      assert.equal(gitStatus.commits[0]?.subject, "chore: init agent-docs");

      const commitRes = await fetch(`${srv.origin}/api/workbench/agent-docs/git-commit`, {
        method: "POST",
        headers,
        body: JSON.stringify({ environmentId: "env-local", message: "docs: add deploy guide" }),
      });
      assert.equal(commitRes.status, 200);
      const commitJson = (await commitRes.json()) as {
        committed: boolean;
        sha: string | null;
        pushed: boolean;
      };
      assert.equal(commitJson.committed, true);
      assert.ok(commitJson.sha && commitJson.sha.length >= 7);
      assert.equal(commitJson.pushed, false);

      // Delete doc removes file and refreshes INDEX.md
      const delRes = await fetch(`${srv.origin}/api/workbench/agent-docs/file`, {
        method: "DELETE",
        headers,
        body: JSON.stringify({ environmentId: "env-local", path: "docs/ops/deploy.md" }),
      });
      assert.equal(delRes.status, 200);
      const delJson = (await delRes.json()) as { deleted: boolean; checkResult: { ok: boolean } };
      assert.equal(delJson.deleted, true);
      assert.equal(delJson.checkResult.ok, true);
      const indexAfterDelete = await readFile(path.join(repoDir, "INDEX.md"), "utf8");
      assert.ok(!indexAfterDelete.includes("docs/ops/deploy.md"));
    } finally {
      await srv.close();
      await cleanup();
    }
  });

  it("runs doctor and fixes three-client symlinks with backup without touching .t3/userdata", async () => {
    const { homeDir, repoDir, cleanup } = await makeTempEnv();
    await initSampleAgentDocsRepo(repoDir);

    // Seed regular file, stale symlink, missing gemini target, and untouched .t3/userdata sentinel.
    const codexDir = path.join(homeDir, ".codex");
    const claudeDir = path.join(homeDir, ".claude");
    const t3Userdata = path.join(homeDir, ".t3", "userdata");
    await mkdir(codexDir, { recursive: true });
    await mkdir(claudeDir, { recursive: true });
    await mkdir(t3Userdata, { recursive: true });
    await writeFile(path.join(codexDir, "AGENTS.md"), "# Old Codex Rules\n", "utf8");
    await symlink("/nonexistent/old.md", path.join(claudeDir, "CLAUDE.md"));
    await writeFile(path.join(t3Userdata, "sentinel.txt"), "do-not-touch", "utf8");

    const srv = await createTestServer({ homeDir, repoDir });
    const headers = {
      cookie: "t3_session=valid",
      origin: srv.t3Origin,
      "content-type": "application/json",
    };
    try {
      const doctorBeforeRes = await fetch(
        `${srv.origin}/api/workbench/agent-docs/doctor?environmentId=env-local`,
        { headers: { cookie: "t3_session=valid" } },
      );
      assert.equal(doctorBeforeRes.status, 200);
      const doctorBefore = (await doctorBeforeRes.json()) as {
        ok: boolean;
        checks: Array<{ id: string; status: string }>;
      };
      assert.equal(doctorBefore.ok, false);

      const fixRes = await fetch(`${srv.origin}/api/workbench/agent-docs/fix-symlinks`, {
        method: "POST",
        headers,
        body: JSON.stringify({ environmentId: "env-local" }),
      });
      assert.equal(fixRes.status, 200);
      const fixJson = (await fixRes.json()) as {
        fixed: Array<{ target: string; action: string; backupPath?: string }>;
        doctor: { ok: boolean; checks: Array<{ id: string; status: string }> };
      };
      assert.equal(fixJson.doctor.ok, true);
      assert.equal(fixJson.fixed.length, 3);
      const codexFix = fixJson.fixed.find((f) => f.target.endsWith("/.codex/AGENTS.md"));
      assert.equal(codexFix?.action, "backed_up_and_linked");
      assert.ok(codexFix?.backupPath);
      assert.equal(await readFile(codexFix.backupPath, "utf8"), "# Old Codex Rules\n");

      const claudeFix = fixJson.fixed.find((f) => f.target.endsWith("/.claude/CLAUDE.md"));
      assert.equal(claudeFix?.action, "updated");

      const geminiFix = fixJson.fixed.find((f) => f.target.endsWith("/.gemini/GEMINI.md"));
      assert.equal(geminiFix?.action, "created");

      for (const target of [
        path.join(homeDir, ".codex", "AGENTS.md"),
        path.join(homeDir, ".claude", "CLAUDE.md"),
        path.join(homeDir, ".gemini", "GEMINI.md"),
      ]) {
        const st = await lstat(target);
        assert.equal(st.isSymbolicLink(), true);
        const linkTarget = await readlink(target);
        assert.ok(linkTarget.endsWith("/agent-docs/AGENTS.md"));
      }

      // .t3/userdata untouched
      const userdataEntries = await readdir(t3Userdata);
      assert.deepEqual(userdataEntries, ["sentinel.txt"]);
      assert.equal(await readFile(path.join(t3Userdata, "sentinel.txt"), "utf8"), "do-not-touch");
    } finally {
      await srv.close();
      await cleanup();
    }
  });

  it("supports translate and Magpie overview + skill-agents PUT proxy", async () => {
    const { homeDir, repoDir, cleanup } = await makeTempEnv();
    await initSampleAgentDocsRepo(repoDir);

    const skillAgents = new Map<string, string[]>([
      ["playwright-cli", ["agy", "codex"]],
      ["brainstorming", ["claude"]],
    ]);
    const mockMagpie: Pick<MagpieClient, "get" | "call"> = {
      get: async (route) => {
        if (route !== "/api/library") throw new Error("unexpected route");
        return {
          dir: "~/magpie-lib",
          sharedSkills: true,
          skillRouter: false,
          agents: [
            { id: "agy", name: "Antigravity" },
            { id: "codex", name: "Codex" },
            { id: "claude", name: "Claude" },
            { id: "cursor", name: "Cursor" },
          ],
          skillGroups: [{ name: "Browser", skills: ["playwright-cli"] }],
          skills: [
            {
              name: "playwright-cli",
              description: "Automate browser tasks",
              source: "https://github.com/example/playwright-skill",
              agents: skillAgents.get("playwright-cli") ?? [],
            },
            {
              name: "brainstorming",
              description: "Structured ideation",
              manual: true,
              agents: skillAgents.get("brainstorming") ?? [],
            },
          ],
        };
      },
      call: async (route, payload) => {
        assert.equal(route, "/api/library/skills/agents");
        const body = payload as { name: string; agents: string[] };
        skillAgents.set(body.name, [...body.agents]);
        return { ok: true };
      },
    };

    const srv = await createTestServer({
      homeDir,
      repoDir,
      magpie: mockMagpie,
      translateFn: async ({ content }) => ({
        translated: `[ZH] ${content}`,
        cached: false,
        alreadyChinese: false,
      }),
    });
    const headers = {
      cookie: "t3_session=valid",
      origin: srv.t3Origin,
      "content-type": "application/json",
    };
    try {
      const trRes = await fetch(`${srv.origin}/api/workbench/agent-docs/translate`, {
        method: "POST",
        headers,
        body: JSON.stringify({ environmentId: "env-local", content: "# English Doc" }),
      });
      assert.equal(trRes.status, 200);
      const trJson = (await trRes.json()) as { translated: string; cached: boolean };
      assert.equal(trJson.translated, "[ZH] # English Doc");

      const magpieRes = await fetch(
        `${srv.origin}/api/workbench/agent-docs/magpie/overview?environmentId=env-local`,
        { headers: { cookie: "t3_session=valid" } },
      );
      assert.equal(magpieRes.status, 200);
      const magpieJson = (await magpieRes.json()) as {
        available: boolean;
        groups: string[];
        knownAgentItems: Array<{ id: string; primary: boolean }>;
        skills: Array<{
          name: string;
          group: string | null;
          source: string | null;
          skillMdPath: string | null;
          agents: string[];
        }>;
      };
      assert.equal(magpieJson.available, true);
      assert.deepEqual(magpieJson.groups, ["Browser"]);
      const pw = magpieJson.skills.find((s) => s.name === "playwright-cli");
      assert.equal(pw?.group, "Browser");
      assert.equal(pw?.source, "example/playwright-skill");
      assert.equal(
        pw?.skillMdPath,
        path.join(homeDir, "magpie-lib", "skills", "playwright-cli", "SKILL.md"),
      );

      const putRes = await fetch(`${srv.origin}/api/workbench/agent-docs/magpie/skill-agents`, {
        method: "PUT",
        headers,
        body: JSON.stringify({
          environmentId: "env-local",
          name: "playwright-cli",
          agents: ["codex", "claude"],
        }),
      });
      assert.equal(putRes.status, 200);
      const putJson = (await putRes.json()) as {
        name: string;
        agents: string[];
        overview: { skills: Array<{ name: string; agents: string[] }> };
      };
      assert.deepEqual(putJson.agents, ["codex", "claude"]);
      assert.deepEqual(putJson.overview.skills.find((s) => s.name === "playwright-cli")?.agents, [
        "codex",
        "claude",
      ]);
    } finally {
      await srv.close();
      await cleanup();
    }
  });
});
