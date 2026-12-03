import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, it } from "node:test";

import { SidecarError } from "../src/errors.ts";
import {
  HindsightClient,
  type HindsightRetainDocumentInput,
} from "../src/memory/hindsightClient.ts";
import {
  ProjectMemoryService,
  defaultBankIdForWorkspace,
  type DeepenRunArgs,
} from "../src/memory/projectMemory.ts";
import { handleProjectMemoryRoute } from "../src/memory/projectMemoryRoutes.ts";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initGitRepo(dir: string, commitMessages: readonly string[]): string[] {
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir, stdio: "ignore" });
  const shas: string[] = [];
  for (let i = 0; i < commitMessages.length; i += 1) {
    writeFileSync(path.join(dir, `file-${String(i)}.txt`), `${commitMessages[i]}\n`, "utf8");
    execFileSync("git", ["add", "."], { cwd: dir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", commitMessages[i]!], { cwd: dir, stdio: "ignore" });
    const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
    shas.push(sha);
  }
  return shas;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("ProjectMemoryService", () => {
  it("binds a multi-repo project, preserves unrelated config, and respects ensureMode", async () => {
    const homeDir = createTempDir("t3-pm-home-");
    const t3StateDir = path.join(homeDir, ".t3", "userdata");
    const configPath = path.join(homeDir, ".hindsight", "coding-agent.json");
    mkdirSync(path.dirname(configPath), { recursive: true });
    writeFileSync(
      configPath,
      JSON.stringify(
        {
          apiUrl: "http://127.0.0.1:8888",
          apiToken: "synthetic-test-token-do-not-use",
          autoInject: "recall",
          mapPathToBank: {
            [path.join(homeDir, ".t3", "scratch")]: "coding-agent::t3-scratch",
          },
        },
        null,
        2,
      ),
      { mode: 0o600 },
    );

    const workspaceRoot = path.join(homeDir, "projects", "team-alpha");
    mkdirSync(workspaceRoot, { recursive: true });

    const service = new ProjectMemoryService({
      hindsightClient: { getDocumentTags: async () => null },
      configPath,
      homeDir,
      t3StateDir,
    });

    assert.equal(defaultBankIdForWorkspace(workspaceRoot), "coding-agent::team-alpha");

    const bound = await service.bindProject({ workspaceRoot, ensureMode: true });
    assert.equal(bound.changed, true);
    assert.equal(bound.skippedReason, null);
    assert.equal(bound.status.bound, true);
    assert.equal(bound.status.bankId, "coding-agent::team-alpha");
    assert.equal(bound.status.worktreeMapped, true);
    assert.deepEqual(bound.status.retainTags, ["project:{gitProject}"]);

    const written = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
    assert.equal(written.apiToken, "synthetic-test-token-do-not-use");
    assert.equal(written.autoInject, "recall");
    assert.equal(statSync(configPath).mode & 0o777, 0o600);

    // Calling bind with ensureMode again should not overwrite existing binding.
    const second = await service.bindProject({
      workspaceRoot,
      bankId: "coding-agent::override-attempt",
      ensureMode: true,
    });
    assert.equal(second.changed, false);
    assert.equal(second.skippedReason, "already_mapped");
    assert.equal(second.status.bankId, "coding-agent::team-alpha");

    // Scratch projects are skipped automatically.
    const scratchRoot = path.join(homeDir, ".t3", "scratch", "2026-12-02-tmp");
    const scratch = await service.bindProject({ workspaceRoot: scratchRoot, ensureMode: true });
    assert.equal(scratch.changed, false);
    assert.equal(scratch.skippedReason, "scratch");
    assert.equal(scratch.status.isScratch, true);
  });

  it("renames bank and unbinds cleanly without dropping custom bank settings", async () => {
    const homeDir = createTempDir("t3-pm-unbind-");
    const t3StateDir = path.join(homeDir, ".t3", "userdata");
    const configPath = path.join(homeDir, ".hindsight", "coding-agent.json");
    const workspaceRoot = path.join(homeDir, "projects", "demo-app");
    mkdirSync(workspaceRoot, { recursive: true });

    const service = new ProjectMemoryService({
      hindsightClient: { getDocumentTags: async () => null },
      configPath,
      homeDir,
      t3StateDir,
    });

    await service.bindProject({ workspaceRoot });
    const renamed = await service.bindProject({
      workspaceRoot,
      bankId: "coding-agent::custom-demo",
    });
    assert.equal(renamed.changed, true);
    assert.equal(renamed.status.bankId, "coding-agent::custom-demo");

    // Add a custom property to banks["coding-agent::custom-demo"] to verify unbind keeps it.
    const raw = JSON.parse(readFileSync(configPath, "utf8")) as {
      banks: Record<string, Record<string, unknown>>;
    };
    raw.banks["coding-agent::custom-demo"]!.customNote = "keep-me";
    writeFileSync(configPath, JSON.stringify(raw, null, 2), "utf8");

    const unbound = await service.unbindProject({ workspaceRoot });
    assert.equal(unbound.changed, true);
    assert.equal(unbound.removedBankId, "coding-agent::custom-demo");
    assert.equal(unbound.status.bound, false);
    assert.equal(unbound.status.bankId, null);

    const after = JSON.parse(readFileSync(configPath, "utf8")) as {
      mapPathToBank?: Record<string, string>;
      banks?: Record<string, Record<string, unknown>>;
    };
    assert.equal(after.mapPathToBank?.[workspaceRoot], undefined);
    assert.equal(after.banks?.["coding-agent::custom-demo"]?.customNote, "keep-me");
  });

  it("discovers repos, reports sync status, detects external folders, and seeds incrementally", async () => {
    const homeDir = createTempDir("t3-pm-repos-");
    const t3StateDir = path.join(homeDir, ".t3", "userdata");
    const configPath = path.join(homeDir, ".hindsight", "coding-agent.json");
    const workspaceRoot = path.join(homeDir, "projects", "suite");
    const apiRepo = path.join(workspaceRoot, "suite-api");
    const webRepo = path.join(workspaceRoot, "suite-web");
    const emptyRepo = path.join(workspaceRoot, "suite-empty");
    const externalRepo = path.join(homeDir, "other", "shared-lib");

    const apiShas = initGitRepo(apiRepo, ["init api", "add healthcheck"]);
    const webShas = initGitRepo(webRepo, ["init web"]);
    initGitRepo(emptyRepo, []);
    const externalShas = initGitRepo(externalRepo, ["init shared"]);

    const docTags = new Map<string, readonly string[]>([
      ["gitlog:suite-api", ["source:git-log", `gitlog-head:${apiShas[0]}`]],
      ["gitlog:suite-web", ["source:git-log", `gitlog-head:${webShas[0]}`]],
    ]);

    const deepenCalls: DeepenRunArgs[] = [];
    const service = new ProjectMemoryService({
      hindsightClient: {
        getDocumentTags: async (_bankId, documentId) => docTags.get(documentId) ?? null,
      },
      configPath,
      homeDir,
      t3StateDir,
      runDeepen: async (args) => {
        deepenCalls.push(args);
        const name = path.basename(args.repoPath);
        if (name === "suite-api") {
          docTags.set("gitlog:suite-api", ["source:git-log", `gitlog-head:${apiShas[1]}`]);
        }
        if (name === "shared-lib") {
          docTags.set("gitlog:shared-lib", ["source:git-log", `gitlog-head:${externalShas[0]}`]);
        }
        return { ok: true, output: `✅ deepen complete in 1.2s for ${name}` };
      },
    });

    await service.bindProject({ workspaceRoot });

    const before = await service.getProjectStatus({
      workspaceRoot,
      repoPaths: [externalRepo],
    });
    assert.equal(before.hasExternalFolders, true);
    assert.deepEqual(before.externalFolderPaths, [externalRepo]);
    assert.equal(before.repos.length, 4);

    const byName = new Map(before.repos.map((r) => [r.name, r]));
    assert.equal(byName.get("suite-api")?.syncStatus, "outdated");
    assert.equal(byName.get("suite-api")?.commitsBehind, 1);
    assert.equal(byName.get("suite-web")?.syncStatus, "up_to_date");
    assert.equal(byName.get("suite-web")?.commitsBehind, 0);
    assert.equal(byName.get("suite-empty")?.syncStatus, "no_commits");
    assert.equal(byName.get("shared-lib")?.syncStatus, "not_seeded");
    assert.equal(byName.get("shared-lib")?.isExternal, true);

    // Project-wide seed should start only outdated + not_seeded repos, skipping up_to_date + no_commits.
    const seeded = await service.triggerSeed({
      workspaceRoot,
      extraRepoPaths: [externalRepo],
    });
    assert.deepEqual(seeded.started.map((p) => path.basename(p)).toSorted(), [
      "shared-lib",
      "suite-api",
    ]);
    assert.equal(seeded.skipped.length, 2);

    await service.drainForTests();
    assert.equal(deepenCalls.length, 2);
    assert.equal(deepenCalls[0]?.bankId, "coding-agent::suite");

    const after = await service.getProjectStatus({
      workspaceRoot,
      repoPaths: [externalRepo],
    });
    const afterByName = new Map(after.repos.map((r) => [r.name, r]));
    assert.equal(afterByName.get("suite-api")?.syncStatus, "up_to_date");
    assert.equal(afterByName.get("suite-api")?.jobState, "done");
    assert.equal(afterByName.get("shared-lib")?.syncStatus, "up_to_date");
    assert.equal(afterByName.get("shared-lib")?.jobState, "done");
  });

  it("stays usable when Hindsight server is unreachable", async () => {
    const homeDir = createTempDir("t3-pm-offline-");
    const t3StateDir = path.join(homeDir, ".t3", "userdata");
    const configPath = path.join(homeDir, ".hindsight", "coding-agent.json");
    const workspaceRoot = path.join(homeDir, "projects", "offline-proj");
    initGitRepo(workspaceRoot, ["initial commit"]);

    const service = new ProjectMemoryService({
      hindsightClient: {
        getDocumentTags: async () => {
          throw new Error("connection refused");
        },
      },
      configPath,
      homeDir,
      t3StateDir,
    });

    await service.bindProject({ workspaceRoot });
    const status = await service.getProjectStatus({ workspaceRoot });
    assert.equal(status.bound, true);
    assert.equal(status.hindsightReachable, false);
    assert.match(status.hindsightError ?? "", /connection refused/u);
    assert.equal(status.repos[0]?.syncStatus, "unknown");
  });

  it("validates seed range parameters at the route layer", async () => {
    const homeDir = createTempDir("t3-pm-route-");
    const t3StateDir = path.join(homeDir, ".t3", "userdata");
    const configPath = path.join(homeDir, ".hindsight", "coding-agent.json");
    const workspaceRoot = path.join(homeDir, "projects", "route-proj");
    initGitRepo(workspaceRoot, ["initial commit"]);

    const retainCalls: HindsightRetainDocumentInput[] = [];
    const service = new ProjectMemoryService({
      hindsightClient: {
        getDocumentTags: async () => null,
        hasGitlogStrategy: async () => true,
        retainDocument: async (input) => {
          retainCalls.push(input);
          return { operationId: null };
        },
      },
      configPath,
      homeDir,
      t3StateDir,
    });
    await service.bindProject({ workspaceRoot });

    const invokeSeedRoute = async (payload: Record<string, unknown>) => {
      const stream = Readable.from([Buffer.from(JSON.stringify(payload), "utf8")]) as Readable &
        Partial<IncomingMessage>;
      stream.method = "POST";
      stream.headers = { "content-type": "application/json" };

      const emitter = new EventEmitter();
      let rawBody = "";
      const fakeResponse = Object.assign(emitter, {
        statusCode: 0,
        writableEnded: false,
        setHeader: () => fakeResponse,
        end: (chunk?: Buffer | string) => {
          if (chunk) rawBody += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : chunk;
          fakeResponse.writableEnded = true;
          return fakeResponse;
        },
      });

      await handleProjectMemoryRoute(
        "project/seed",
        stream as IncomingMessage,
        fakeResponse as unknown as ServerResponse,
        new URL("http://127.0.0.1/api/workbench/hindsight/project/seed"),
        service,
        {
          requireSessionScope: async () => "session-1",
          requireLocalEnv: async () => {},
          requireJsonContentType: () => {},
        },
      );
      return {
        statusCode: fakeResponse.statusCode,
        body: JSON.parse(rawBody) as Record<string, unknown>,
      };
    };

    const invalidBodies: Array<Record<string, unknown>> = [
      { sinceDays: 90, sinceDate: "2026-01-01" },
      { allCommits: true, maxCommits: 500 },
      { allCommits: true, sinceDays: 90 },
      { allCommits: true, sinceDate: "2026-01-01" },
      { maxCommits: 0 },
      { maxCommits: -10 },
      { maxCommits: 5001 },
      { maxCommits: 10.5 },
      { maxCommits: "100" },
      { sinceDays: 0 },
      { sinceDays: 3651 },
      { sinceDays: 30.2 },
      { sinceDate: "2026-02-31" },
      { sinceDate: "2025-02-29" },
      { sinceDate: "2026-1-5" },
      { sinceDate: 20260101 },
      { allCommits: "true" },
    ];

    for (const bad of invalidBodies) {
      await assert.rejects(
        () =>
          invokeSeedRoute({
            environmentId: "env-local",
            workspaceRoot,
            ...bad,
          }),
        (error: unknown) => {
          assert.ok(
            error instanceof SidecarError,
            `Expected SidecarError for ${JSON.stringify(bad)}`,
          );
          assert.equal(error.status, 400);
          assert.equal(error.code, "invalid_request");
          return true;
        },
      );
    }

    // Valid combination: sinceDays + maxCommits
    const okCombo = await invokeSeedRoute({
      environmentId: "env-local",
      workspaceRoot,
      sinceDays: 90,
      maxCommits: 200,
    });
    assert.equal(okCombo.statusCode, 200);
    await service.drainForTests();
    assert.equal(retainCalls.length, 1);

    // Valid leap-year sinceDate + maxCommits
    const okLeap = await invokeSeedRoute({
      environmentId: "env-local",
      workspaceRoot,
      sinceDate: "2024-02-29",
      maxCommits: 50,
    });
    assert.equal(okLeap.statusCode, 200);
    await service.drainForTests();
    assert.equal(retainCalls.length, 2);
  });

  it("extracts exact non-merge commit history for custom ranges without skipping up_to_date repos", async () => {
    const homeDir = createTempDir("t3-pm-range-");
    const t3StateDir = path.join(homeDir, ".t3", "userdata");
    const configPath = path.join(homeDir, ".hindsight", "coding-agent.json");
    const workspaceRoot = path.join(homeDir, "projects", "mono");
    const repoDir = path.join(workspaceRoot, "app-core");
    mkdirSync(repoDir, { recursive: true });

    const commitWithDate = (file: string, subject: string, body: string, iso: string) => {
      writeFileSync(path.join(repoDir, file), `${subject}\n${iso}\n`, "utf8");
      execFileSync("git", ["add", "."], { cwd: repoDir, stdio: "ignore" });
      const msg = body ? `${subject}\n\n${body}` : subject;
      execFileSync("git", ["commit", "-m", msg], {
        cwd: repoDir,
        stdio: "ignore",
        env: {
          ...process.env,
          GIT_AUTHOR_DATE: iso,
          GIT_COMMITTER_DATE: iso,
        },
      });
      return execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf8" }).trim();
    };

    execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "dev@example.com"], {
      cwd: repoDir,
      stdio: "ignore",
    });
    execFileSync("git", ["config", "user.name", "Dev Author"], { cwd: repoDir, stdio: "ignore" });

    commitWithDate("c1.txt", "c1 very old", "old body", "2025-01-10T10:00:00Z");
    commitWithDate("c2.txt", "c2 mid year", "", "2026-06-15T12:00:00Z");

    // Create a side branch and merge it with --no-ff to ensure merge commits are excluded.
    execFileSync("git", ["checkout", "-b", "feature/x"], { cwd: repoDir, stdio: "ignore" });
    commitWithDate("c3.txt", "c3 branch work", "branch details", "2026-10-20T08:30:00Z");
    execFileSync("git", ["checkout", "main"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["merge", "--no-ff", "feature/x", "-m", "Merge branch feature/x"], {
      cwd: repoDir,
      stdio: "ignore",
      env: {
        ...process.env,
        GIT_AUTHOR_DATE: "2026-10-21T09:00:00Z",
        GIT_COMMITTER_DATE: "2026-10-21T09:00:00Z",
      },
    });
    const headSha = commitWithDate("c4.txt", "c4 latest", "latest body", "2026-11-28T16:45:00Z");

    const retainCalls: HindsightRetainDocumentInput[] = [];
    const waitedOps: string[] = [];
    const fixedNow = new Date("2026-12-01T00:00:00Z");

    const service = new ProjectMemoryService({
      hindsightClient: {
        // Pretend repo is already up_to_date at current HEAD!
        getDocumentTags: async () => ["source:git-log", `gitlog-head:${headSha}`],
        hasGitlogStrategy: async () => true,
        retainDocument: async (input) => {
          retainCalls.push(input);
          return { operationId: `op-${String(retainCalls.length)}` };
        },
        waitForOperation: async (_bankId, operationId) => {
          waitedOps.push(operationId);
          return { status: "completed", error: null };
        },
      },
      configPath,
      homeDir,
      t3StateDir,
      now: () => fixedNow,
    });

    await service.bindProject({ workspaceRoot });
    // Add reserved tags and observationScopes: "per_source" to verify alignment with deepen.js.
    const cfg = JSON.parse(readFileSync(configPath, "utf8")) as {
      banks: Record<string, Record<string, unknown>>;
    };
    cfg.banks["coding-agent::mono"]!.retainTags = [
      "project:{gitProject}",
      "team:core",
      "source:should-ignore",
      "harness:should-ignore",
    ];
    cfg.banks["coding-agent::mono"]!.observationScopes = "per_source";
    writeFileSync(configPath, JSON.stringify(cfg, null, 2), "utf8");

    // 1. Verify status is up_to_date, yet custom range project-wide seed STILL runs it!
    const statusBefore = await service.getProjectStatus({ workspaceRoot });
    assert.equal(statusBefore.repos[0]?.syncStatus, "up_to_date");

    // sinceDays: 60 from 2026-12-01 => cutoff 2026-10-02 => c3 (2026-10-20) and c4 (2026-11-28), excluding merge
    const resSinceDays = await service.triggerSeed({ workspaceRoot, sinceDays: 60 });
    assert.deepEqual(resSinceDays.started, [repoDir]);
    assert.equal(resSinceDays.skipped.length, 0);
    await service.drainForTests();

    const call1 = retainCalls[0]!;
    assert.equal(call1.bankId, "coding-agent::mono");
    assert.equal(call1.documentId, "gitlog:app-core");
    assert.equal(call1.context, "git commit-message history for app-core");
    assert.equal(call1.strategy, "gitlog");
    assert.equal(call1.timestamp, "2026-11-28T16:45:00+00:00");
    assert.deepEqual(call1.tags, [
      "project:app-core",
      "team:core",
      "source:git",
      "source:git-log",
      `gitlog-head:${headSha}`,
    ]);
    assert.deepEqual(call1.observationScopes, [[], ["source:git"], ["source:git-log"]]);
    const blocks1 = call1.content.split("\n\n---\n\n");
    assert.equal(blocks1.length, 2);
    assert.match(blocks1[0]!, /2026-10-20 Dev Author\nc3 branch work\n\nbranch details$/u);
    assert.match(blocks1[1]!, /2026-11-28 Dev Author\nc4 latest\n\nlatest body$/u);
    assert.ok(!call1.content.includes("Merge branch feature/x"));
    assert.deepEqual(waitedOps, ["op-1"]);

    const statusAfterDays = await service.getProjectStatus({ workspaceRoot });
    assert.equal(statusAfterDays.repos[0]?.jobState, "done");
    assert.equal(
      statusAfterDays.repos[0]?.jobMessage,
      "已导入 2 条提交（2026-10-20 ~ 2026-11-28）",
    );

    // 2. sinceDate: "2026-06-01" => c2, c3, c4 (3 non-merge commits)
    await service.triggerSeed({ workspaceRoot, sinceDate: "2026-06-01" });
    await service.drainForTests();
    const blocks2 = retainCalls[1]!.content.split("\n\n---\n\n");
    assert.equal(blocks2.length, 3);
    assert.match(blocks2[0]!, /c2 mid year/u);
    assert.match(blocks2[2]!, /c4 latest/u);

    // 3. maxCommits: 2 => newest 2 non-merge commits (c3, c4) oldest-first
    await service.triggerSeed({ workspaceRoot, maxCommits: 2 });
    await service.drainForTests();
    const blocks3 = retainCalls[2]!.content.split("\n\n---\n\n");
    assert.equal(blocks3.length, 2);
    assert.match(blocks3[0]!, /c3 branch work/u);
    assert.match(blocks3[1]!, /c4 latest/u);

    // 4. sinceDays + maxCommits combo: sinceDays 200 (c2, c3, c4) capped to maxCommits 1 => only c4
    await service.triggerSeed({ workspaceRoot, sinceDays: 200, maxCommits: 1 });
    await service.drainForTests();
    const blocks4 = retainCalls[3]!.content.split("\n\n---\n\n");
    assert.equal(blocks4.length, 1);
    assert.match(blocks4[0]!, /c4 latest/u);

    // 5. allCommits: true => all 4 non-merge commits oldest-first (c1..c4)
    await service.triggerSeed({ workspaceRoot, allCommits: true });
    await service.drainForTests();
    const blocks5 = retainCalls[4]!.content.split("\n\n---\n\n");
    assert.equal(blocks5.length, 4);
    assert.match(blocks5[0]!, /c1 very old/u);
    assert.match(blocks5[3]!, /c4 latest/u);
  });

  it("does not overwrite Hindsight document when selected range matches zero commits", async () => {
    const homeDir = createTempDir("t3-pm-empty-range-");
    const t3StateDir = path.join(homeDir, ".t3", "userdata");
    const configPath = path.join(homeDir, ".hindsight", "coding-agent.json");
    const workspaceRoot = path.join(homeDir, "projects", "old-repo");
    mkdirSync(workspaceRoot, { recursive: true });
    execFileSync("git", ["init", "-b", "main"], { cwd: workspaceRoot, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], {
      cwd: workspaceRoot,
      stdio: "ignore",
    });
    execFileSync("git", ["config", "user.name", "Test User"], {
      cwd: workspaceRoot,
      stdio: "ignore",
    });
    writeFileSync(path.join(workspaceRoot, "old.txt"), "old\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: workspaceRoot, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "ancient commit"], {
      cwd: workspaceRoot,
      stdio: "ignore",
      env: {
        ...process.env,
        GIT_AUTHOR_DATE: "2024-01-01T00:00:00Z",
        GIT_COMMITTER_DATE: "2024-01-01T00:00:00Z",
      },
    });

    let retainCount = 0;
    let strategyChecks = 0;
    const service = new ProjectMemoryService({
      hindsightClient: {
        getDocumentTags: async () => null,
        hasGitlogStrategy: async () => {
          strategyChecks += 1;
          return true;
        },
        retainDocument: async () => {
          retainCount += 1;
          return { operationId: null };
        },
      },
      configPath,
      homeDir,
      t3StateDir,
      now: () => new Date("2026-12-01T00:00:00Z"),
    });

    await service.bindProject({ workspaceRoot });
    await service.triggerSeed({ workspaceRoot, sinceDays: 30 });
    await service.drainForTests();

    assert.equal(retainCount, 0);
    assert.equal(strategyChecks, 0);
    const status = await service.getProjectStatus({ workspaceRoot });
    assert.equal(status.repos[0]?.jobState, "done");
    assert.equal(status.repos[0]?.jobMessage, "所选范围内暂无提交");
  });

  it("initializes bank strategy via deepen.js --git-ingest none before retaining when gitlog strategy is absent", async () => {
    const homeDir = createTempDir("t3-pm-bootstrap-");
    const t3StateDir = path.join(homeDir, ".t3", "userdata");
    const configPath = path.join(homeDir, ".hindsight", "coding-agent.json");
    const workspaceRoot = path.join(homeDir, "projects", "fresh-bank");
    initGitRepo(workspaceRoot, ["first commit", "second commit"]);

    const order: string[] = [];
    const deepenCalls: DeepenRunArgs[] = [];

    const service = new ProjectMemoryService({
      hindsightClient: {
        getDocumentTags: async () => null,
        hasGitlogStrategy: async () => {
          order.push("check-strategy");
          return false;
        },
        retainDocument: async () => {
          order.push("retain");
          return { operationId: "op-bootstrap" };
        },
        waitForOperation: async (_bankId, opId) => {
          order.push(`wait:${opId}`);
          return { status: "completed", error: null };
        },
      },
      configPath,
      homeDir,
      t3StateDir,
      runDeepen: async (args) => {
        order.push("deepen-bootstrap");
        deepenCalls.push(args);
        return { ok: true, output: "bank configured" };
      },
    });

    await service.bindProject({ workspaceRoot });
    await service.triggerSeed({ workspaceRoot, maxCommits: 50 });
    await service.drainForTests();

    assert.deepEqual(order, ["check-strategy", "deepen-bootstrap", "retain", "wait:op-bootstrap"]);
    assert.equal(deepenCalls.length, 1);
    assert.deepEqual(deepenCalls[0]?.extraArgs, ["--git-ingest", "none"]);
    assert.deepEqual(deepenCalls[0]?.extraEnv, { HINDSIGHT_RETAIN_SESSIONS: "0" });
  });

  it("HindsightClient supports hasGitlogStrategy, retainDocument, and waitForOperation with 429 backoff", async () => {
    const requests: Array<{ url: string; method: string; body?: unknown }> = [];
    let pollCount = 0;

    const client = new HindsightClient({
      apiUrl: "http://127.0.0.1:9999",
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const method = init?.method ?? "GET";
        const body =
          typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
        requests.push({ url, method, body });

        if (url.endsWith("/config")) {
          return new Response(
            JSON.stringify({
              config: { retain_strategies: { gitlog: { retain_chunk_size: 12000 } } },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.endsWith("/memories") && method === "POST") {
          return new Response(JSON.stringify({ operation_id: "op-123" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.endsWith("/operations/op-123")) {
          pollCount += 1;
          if (pollCount === 1) {
            return new Response("rate limited", { status: 429, headers: { "retry-after": "0" } });
          }
          if (pollCount === 2) {
            return new Response(JSON.stringify({ status: "running" }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          return new Response(JSON.stringify({ status: "completed" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch,
    });

    const hasStrategy = await client.hasGitlogStrategy("bank-a");
    assert.equal(hasStrategy, true);

    const retained = await client.retainDocument({
      bankId: "bank-a",
      content: "abc 2026-12-01 Dev\ninit",
      context: "git commit-message history for demo",
      documentId: "gitlog:demo",
      tags: ["project:demo", "source:git", "source:git-log"],
      strategy: "gitlog",
      observationScopes: "shared",
      timestamp: "2026-12-01T00:00:00Z",
    });
    assert.equal(retained.operationId, "op-123");
    const retainBody = requests[1]?.body as {
      items: Array<Record<string, unknown>>;
      async: boolean;
    };
    assert.equal(retainBody.async, true);
    assert.equal(retainBody.items[0]?.update_mode, undefined);
    assert.equal(retainBody.items[0]?.document_id, "gitlog:demo");

    const op = await client.waitForOperation("bank-a", "op-123", {
      pollIntervalMs: 5,
      timeoutMs: 5_000,
    });
    assert.deepEqual(op, { status: "completed", error: null });
    assert.equal(pollCount, 3);
  });
});
