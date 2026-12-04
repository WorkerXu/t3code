import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, it } from "node:test";

import { SidecarError } from "../src/errors.ts";
import { ProjectMemoryService, defaultBankIdForWorkspace } from "../src/memory/projectMemory.ts";
import { handleProjectMemoryRoute } from "../src/memory/projectMemoryRoutes.ts";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("ProjectMemoryService", () => {
  it("reports unbound, bound, scratch, and external folder statuses from local config", async () => {
    const homeDir = createTempDir("t3-pm-status-");
    const t3StateDir = path.join(homeDir, ".t3", "userdata");
    const configPath = path.join(homeDir, ".hindsight", "coding-agent.json");
    const workspaceRoot = path.join(homeDir, "projects", "suite");
    const insideRepo = path.join(workspaceRoot, "suite-api");
    const externalRepo = path.join(homeDir, "other", "shared-lib");
    mkdirSync(workspaceRoot, { recursive: true });

    const service = new ProjectMemoryService({
      configPath,
      homeDir,
      t3StateDir,
    });

    const unboundStatus = await service.getProjectStatus({
      workspaceRoot,
      repoPaths: [insideRepo, externalRepo, "~/other/extra-lib"],
    });
    assert.equal(unboundStatus.workspaceRoot, workspaceRoot);
    assert.equal(unboundStatus.isScratch, false);
    assert.equal(unboundStatus.bound, false);
    assert.equal(unboundStatus.bankId, null);
    assert.equal(unboundStatus.defaultBankId, "coding-agent::suite");
    assert.equal(unboundStatus.worktreePath, path.join(homeDir, ".t3", "worktrees", "suite"));
    assert.equal(unboundStatus.worktreeMapped, false);
    assert.deepEqual(unboundStatus.retainTags, []);
    assert.equal(unboundStatus.hasExternalFolders, true);
    assert.deepEqual(unboundStatus.externalFolderPaths, [
      path.join(homeDir, "other", "extra-lib"),
      externalRepo,
    ]);

    await service.bindProject({ workspaceRoot });
    const boundStatus = await service.getProjectStatus({
      workspaceRoot,
      repoPaths: [insideRepo],
    });
    assert.equal(boundStatus.bound, true);
    assert.equal(boundStatus.bankId, "coding-agent::suite");
    assert.equal(boundStatus.worktreeMapped, true);
    assert.deepEqual(boundStatus.retainTags, ["project:{gitProject}"]);
    assert.equal(boundStatus.hasExternalFolders, false);
    assert.deepEqual(boundStatus.externalFolderPaths, []);

    const scratchRoot = path.join(homeDir, ".t3", "scratch", "2026-12-02-tmp");
    const scratchStatus = await service.getProjectStatus({ workspaceRoot: scratchRoot });
    assert.equal(scratchStatus.isScratch, true);
    assert.equal(scratchStatus.bound, false);
    assert.equal(scratchStatus.bankId, null);
  });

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

  it("renames bank, cleans up unused default retainTags entry, and unbinds cleanly without dropping custom bank settings", async () => {
    const homeDir = createTempDir("t3-pm-unbind-");
    const t3StateDir = path.join(homeDir, ".t3", "userdata");
    const configPath = path.join(homeDir, ".hindsight", "coding-agent.json");
    const workspaceRoot = path.join(homeDir, "projects", "demo-app");
    mkdirSync(workspaceRoot, { recursive: true });

    const service = new ProjectMemoryService({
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
    assert.equal(renamed.status.worktreeMapped, true);

    // Default bank entry should have been cleaned up after renaming when no longer referenced.
    const afterRename = JSON.parse(readFileSync(configPath, "utf8")) as {
      mapPathToBank?: Record<string, string>;
      banks?: Record<string, Record<string, unknown>>;
    };
    assert.equal(afterRename.banks?.["coding-agent::demo-app"], undefined);
    assert.deepEqual(afterRename.banks?.["coding-agent::custom-demo"]?.retainTags, [
      "project:{gitProject}",
    ]);
    assert.equal(
      afterRename.mapPathToBank?.[path.join(homeDir, ".t3", "worktrees", "demo-app")],
      "coding-agent::custom-demo",
    );

    // Add a custom property to banks["coding-agent::custom-demo"] to verify unbind keeps it.
    afterRename.banks!["coding-agent::custom-demo"]!.customNote = "keep-me";
    writeFileSync(configPath, JSON.stringify(afterRename, null, 2), "utf8");

    const unbound = await service.unbindProject({ workspaceRoot });
    assert.equal(unbound.changed, true);
    assert.equal(unbound.removedBankId, "coding-agent::custom-demo");
    assert.equal(unbound.status.bound, false);
    assert.equal(unbound.status.bankId, null);
    assert.equal(unbound.status.worktreeMapped, false);

    const afterUnbind = JSON.parse(readFileSync(configPath, "utf8")) as {
      mapPathToBank?: Record<string, string>;
      banks?: Record<string, Record<string, unknown>>;
    };
    assert.equal(afterUnbind.mapPathToBank?.[workspaceRoot], undefined);
    assert.equal(
      afterUnbind.mapPathToBank?.[path.join(homeDir, ".t3", "worktrees", "demo-app")],
      undefined,
    );
    assert.equal(afterUnbind.banks?.["coding-agent::custom-demo"]?.customNote, "keep-me");
  });

  it("returns 404 not_found for removed project/seed route", async () => {
    const homeDir = createTempDir("t3-pm-route-");
    const t3StateDir = path.join(homeDir, ".t3", "userdata");
    const configPath = path.join(homeDir, ".hindsight", "coding-agent.json");
    const workspaceRoot = path.join(homeDir, "projects", "route-proj");
    mkdirSync(workspaceRoot, { recursive: true });

    const service = new ProjectMemoryService({
      configPath,
      homeDir,
      t3StateDir,
    });

    const stream = Readable.from([
      Buffer.from(
        JSON.stringify({
          environmentId: "env-local",
          workspaceRoot,
        }),
        "utf8",
      ),
    ]) as Readable & Partial<IncomingMessage>;
    stream.method = "POST";
    stream.headers = { "content-type": "application/json" };

    const emitter = new EventEmitter();
    const fakeResponse = Object.assign(emitter, {
      statusCode: 0,
      writableEnded: false,
      setHeader: () => fakeResponse,
      end: () => {
        fakeResponse.writableEnded = true;
        return fakeResponse;
      },
    });

    await assert.rejects(
      () =>
        handleProjectMemoryRoute(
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
        ),
      (error: unknown) => {
        assert.ok(error instanceof SidecarError);
        assert.equal(error.status, 404);
        assert.equal(error.code, "not_found");
        return true;
      },
    );
  });
});
