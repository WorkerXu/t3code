import assert from "node:assert/strict";
import {
  lstat,
  mkdir,
  mkdtemp,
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

import { LocalEnvironmentResolver, SessionAuthenticator } from "../src/auth.ts";
import type { SidecarConfig } from "../src/config.ts";
import { SidecarError } from "../src/errors.ts";
import { InstructionFilesService } from "../src/instruction-files/service.ts";
import { createServer } from "../src/server.ts";
import type { ModelService } from "../src/shared/modelService.ts";
import type { Installer } from "../src/skills/installer.ts";
import type { SkillsShService } from "../src/skills/skills-sh.ts";

async function makeTempHome(): Promise<{
  readonly homeDir: string;
  readonly cleanup: () => Promise<void>;
}> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wb-instr-files-"));
  return {
    homeDir: dir,
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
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

describe("InstructionFilesService", () => {
  it("inspects missing, regular, @AGENTS.md directive, symlink, and broken symlink files", async () => {
    const { homeDir, cleanup } = await makeTempHome();
    try {
      const repoDir = path.join(homeDir, "agent", "t3code");
      await mkdir(repoDir, { recursive: true });
      await writeFile(path.join(repoDir, "AGENTS.md"), "# Repo Rules\n", "utf8");
      await writeFile(path.join(repoDir, "CLAUDE.md"), "@AGENTS.md\n", "utf8");
      await symlink("NON_EXISTENT.md", path.join(repoDir, "GEMINI.md"));

      const service = new InstructionFilesService({ homeDir });
      const res = await service.inspect({ scope: "directory", dir: repoDir });

      assert.equal(res.scope, "directory");
      assert.equal(res.files.length, 3);

      const [agents, claude, gemini] = res.files;
      assert.ok(agents && claude && gemini);
      assert.equal(agents.name, "AGENTS.md");
      assert.equal(agents.kind, "file");
      assert.equal(agents.content, "# Repo Rules\n");
      assert.equal(agents.includesAgentsDirective, false);

      assert.equal(claude.name, "CLAUDE.md");
      assert.equal(claude.kind, "file");
      assert.equal(claude.includesAgentsDirective, true);
      assert.equal(claude.symlinksToAgents, false);

      assert.equal(gemini.name, "GEMINI.md");
      assert.equal(gemini.kind, "broken_symlink");
      assert.equal(gemini.symlinkTarget, "NON_EXISTENT.md");
      assert.ok(gemini.error?.includes("悬空软链"));
    } finally {
      await cleanup();
    }
  });

  it("writes files with optimistic concurrency conflict detection and supports force overwrite", async () => {
    const { homeDir, cleanup } = await makeTempHome();
    try {
      const workDir = path.join(homeDir, ".t3", "worktrees", "agent", "t3-demo");
      await mkdir(workDir, { recursive: true });

      const service = new InstructionFilesService({ homeDir });

      // Create AGENTS.md from missing state
      const created = await service.write({
        scope: "directory",
        dir: workDir,
        file: "AGENTS.md",
        content: "# Version 1\n",
        expectedMtimeMs: null,
      });
      const v1 = created.files.find((f) => f.name === "AGENTS.md");
      assert.ok(v1);
      assert.equal(v1.kind, "file");
      assert.equal(v1.content, "# Version 1\n");
      assert.notEqual(v1.mtimeMs, null);

      // Simulate an external edit changing mtime
      await writeFile(path.join(workDir, "AGENTS.md"), "# External Edit\n", "utf8");
      const future = new Date((v1.mtimeMs ?? 0) + 5000);
      await utimes(path.join(workDir, "AGENTS.md"), future, future);

      // Stale write must fail with 409 file_conflict
      await assert.rejects(
        () =>
          service.write({
            scope: "directory",
            dir: workDir,
            file: "AGENTS.md",
            content: "# Version 2\n",
            expectedMtimeMs: v1.mtimeMs,
          }),
        (err: unknown) =>
          err instanceof SidecarError && err.code === "file_conflict" && err.status === 409,
      );

      // Force write succeeds
      const forced = await service.write({
        scope: "directory",
        dir: workDir,
        file: "AGENTS.md",
        content: "# Forced Version 2\n",
        expectedMtimeMs: v1.mtimeMs,
        force: true,
      });
      assert.equal(
        forced.files.find((f) => f.name === "AGENTS.md")?.content,
        "# Forced Version 2\n",
      );
    } finally {
      await cleanup();
    }
  });

  it("creates relative symlinks to AGENTS.md, preserves symlinks on write, and unlinks back to standalone file", async () => {
    const { homeDir, cleanup } = await makeTempHome();
    try {
      const repoDir = path.join(homeDir, "agent", "demo");
      await mkdir(repoDir, { recursive: true });
      const service = new InstructionFilesService({ homeDir });

      // Refuses symlink when AGENTS.md does not exist yet
      await assert.rejects(
        () =>
          service.symlinkToAgents({
            scope: "directory",
            dir: repoDir,
            file: "CLAUDE.md",
          }),
        (err: unknown) => err instanceof SidecarError && err.code === "agents_missing",
      );

      // Create AGENTS.md and existing non-empty CLAUDE.md
      await writeFile(path.join(repoDir, "AGENTS.md"), "# Shared Rules\n", "utf8");
      await writeFile(path.join(repoDir, "CLAUDE.md"), "# Old Claude Rules\n", "utf8");

      // Symlinking over non-empty CLAUDE.md requires overwrite=true
      await assert.rejects(
        () =>
          service.symlinkToAgents({
            scope: "directory",
            dir: repoDir,
            file: "CLAUDE.md",
          }),
        (err: unknown) =>
          err instanceof SidecarError && err.code === "overwrite_required" && err.status === 409,
      );

      // One-click symlink for missing GEMINI.md succeeds without overwrite
      const linkedGemini = await service.symlinkToAgents({
        scope: "directory",
        dir: repoDir,
        file: "GEMINI.md",
      });
      const geminiEntry = linkedGemini.files.find((f) => f.name === "GEMINI.md");
      assert.ok(geminiEntry);
      assert.equal(geminiEntry.kind, "symlink");
      assert.equal(geminiEntry.symlinkTarget, "AGENTS.md");
      assert.equal(geminiEntry.symlinksToAgents, true);
      assert.equal(geminiEntry.content, "# Shared Rules\n");
      assert.equal(await readlink(path.join(repoDir, "GEMINI.md")), "AGENTS.md");

      // Overwrite CLAUDE.md with symlink
      const linkedClaude = await service.symlinkToAgents({
        scope: "directory",
        dir: repoDir,
        file: "CLAUDE.md",
        overwrite: true,
      });
      assert.equal(linkedClaude.files.find((f) => f.name === "CLAUDE.md")?.symlinksToAgents, true);

      // Editing through symlink updates AGENTS.md AND keeps CLAUDE.md as a symlink
      const updated = await service.write({
        scope: "directory",
        dir: repoDir,
        file: "CLAUDE.md",
        content: "# Updated Through Symlink\n",
      });
      assert.equal(
        updated.files.find((f) => f.name === "AGENTS.md")?.content,
        "# Updated Through Symlink\n",
      );
      assert.equal(updated.files.find((f) => f.name === "CLAUDE.md")?.kind, "symlink");
      assert.equal((await lstat(path.join(repoDir, "CLAUDE.md"))).isSymbolicLink(), true);

      // Unlink CLAUDE.md into standalone file preserving content
      const unlinked = await service.unlinkSymlink({
        scope: "directory",
        dir: repoDir,
        file: "CLAUDE.md",
        copyContent: true,
      });
      const standaloneClaude = unlinked.files.find((f) => f.name === "CLAUDE.md");
      assert.ok(standaloneClaude);
      assert.equal(standaloneClaude.kind, "file");
      assert.equal(standaloneClaude.symlinksToAgents, false);
      assert.equal(standaloneClaude.content, "# Updated Through Symlink\n");
      assert.equal((await lstat(path.join(repoDir, "CLAUDE.md"))).isSymbolicLink(), false);
    } finally {
      await cleanup();
    }
  });

  it("supports global scope across ~/.codex, ~/.claude, and ~/.gemini including absolute symlinks", async () => {
    const { homeDir, cleanup } = await makeTempHome();
    try {
      const service = new InstructionFilesService({ homeDir });

      // Write global AGENTS.md (auto-creates ~/.codex)
      await service.write({
        scope: "global",
        file: "AGENTS.md",
        content: "# Global Agents\n",
      });

      // Symlink global CLAUDE.md -> ~/.codex/AGENTS.md
      const res = await service.symlinkToAgents({
        scope: "global",
        file: "CLAUDE.md",
      });
      const claude = res.files.find((f) => f.name === "CLAUDE.md");
      assert.ok(claude);
      assert.equal(claude.kind, "symlink");
      assert.equal(claude.symlinksToAgents, true);
      assert.equal(claude.symlinkTarget, path.join(homeDir, ".codex", "AGENTS.md"));
      assert.equal(
        await readFile(path.join(homeDir, ".claude", "CLAUDE.md"), "utf8"),
        "# Global Agents\n",
      );
    } finally {
      await cleanup();
    }
  });

  it("scans another conversation directory (root + subrepos) and blocks sensitive/disallowed paths", async () => {
    const { homeDir, cleanup } = await makeTempHome();
    try {
      const otherWorktree = path.join(homeDir, ".t3", "worktrees", "agent", "t3-other");
      const subRepoA = path.join(otherWorktree, "t3code");
      const subRepoB = path.join(otherWorktree, "colab");
      const ignoredDir = path.join(otherWorktree, "node_modules");
      await mkdir(subRepoA, { recursive: true });
      await mkdir(subRepoB, { recursive: true });
      await mkdir(ignoredDir, { recursive: true });

      await writeFile(path.join(otherWorktree, "AGENTS.md"), "# Root Rules\n", "utf8");
      await writeFile(path.join(subRepoA, "AGENTS.md"), "# T3 Rules\n", "utf8");
      await writeFile(path.join(subRepoB, "GEMINI.md"), "# Colab Rules\n", "utf8");
      await writeFile(path.join(ignoredDir, "AGENTS.md"), "# Should Be Ignored\n", "utf8");

      // Disallowed symlink pointing to a non-rule file
      const secretFile = path.join(homeDir, "secret.txt");
      await writeFile(secretFile, "TOP_SECRET", "utf8");
      await symlink(secretFile, path.join(subRepoA, "CLAUDE.md"));

      const service = new InstructionFilesService({ homeDir });

      // Scan returns root + subrepos, excludes node_modules and disallowed symlink
      const scanned = await service.scanDirectory(otherWorktree);
      assert.equal(scanned.dirExists, true);
      assert.deepEqual(
        scanned.files.map((f) => `${f.relativeDir}:${f.name}`),
        [":AGENTS.md", "colab:GEMINI.md", "t3code:AGENTS.md"],
      );

      // Inspect marks disallowed symlink with error and empty content, and write rejects 403
      const inspectedSubA = await service.inspect({ scope: "directory", dir: subRepoA });
      const badClaude = inspectedSubA.files.find((f) => f.name === "CLAUDE.md");
      assert.ok(badClaude);
      assert.equal(badClaude.content, "");
      assert.ok(badClaude.error?.includes("不在允许的规则文件范围内"));

      await assert.rejects(
        () =>
          service.write({
            scope: "directory",
            dir: subRepoA,
            file: "CLAUDE.md",
            content: "overwrite secret",
          }),
        (err: unknown) => err instanceof SidecarError && err.status === 403,
      );

      // Sensitive directories like ~/.ssh and ~/.t3/userdata are forbidden
      const sshDir = path.join(homeDir, ".ssh");
      const t3UserData = path.join(homeDir, ".t3", "userdata");
      await mkdir(sshDir, { recursive: true });
      await mkdir(t3UserData, { recursive: true });

      await assert.rejects(
        () => service.inspect({ scope: "directory", dir: sshDir }),
        (err: unknown) => err instanceof SidecarError && err.status === 403,
      );
      await assert.rejects(
        () => service.inspect({ scope: "directory", dir: t3UserData }),
        (err: unknown) => err instanceof SidecarError && err.status === 403,
      );

      // Missing scan dir returns dirExists: false without throwing
      const missingScan = await service.scanDirectory(
        path.join(homeDir, ".t3", "worktrees", "agent", "t3-deleted"),
      );
      assert.equal(missingScan.dirExists, false);
      assert.deepEqual(missingScan.files, []);
    } finally {
      await cleanup();
    }
  });

  it("lists markdown files for @ autocomplete prioritizing instruction files and respecting ignore/security boundaries", async () => {
    const { homeDir, cleanup } = await makeTempHome();
    try {
      const repoDir = path.join(homeDir, "agent", "t3code");
      const docsDir = path.join(repoDir, "docs");
      const nodeModules = path.join(repoDir, "node_modules", "pkg");
      await mkdir(docsDir, { recursive: true });
      await mkdir(nodeModules, { recursive: true });
      await writeFile(path.join(repoDir, "AGENTS.md"), "# Agents\n", "utf8");
      await writeFile(path.join(repoDir, "README.md"), "# Readme\n", "utf8");
      await writeFile(path.join(repoDir, "notes.txt"), "not md\n", "utf8");
      await writeFile(path.join(docsDir, "guide.md"), "# Guide\n", "utf8");
      await writeFile(path.join(docsDir, "CLAUDE.md"), "# Sub Claude\n", "utf8");
      await writeFile(path.join(nodeModules, "README.md"), "# Ignored\n", "utf8");

      const service = new InstructionFilesService({ homeDir });
      const listed = await service.listMarkdownFiles({ scope: "directory", dir: repoDir });
      assert.deepEqual(
        listed.files.map((item) => item.insertText),
        ["AGENTS.md", "README.md", "docs/CLAUDE.md", "docs/guide.md"],
      );

      // Global scope lists existing global markdown files with ~/ paths
      await mkdir(path.join(homeDir, ".codex"), { recursive: true });
      await mkdir(path.join(homeDir, ".gemini"), { recursive: true });
      await writeFile(path.join(homeDir, ".codex", "AGENTS.md"), "# Global\n", "utf8");
      await writeFile(path.join(homeDir, ".gemini", "GEMINI.md"), "# Gemini\n", "utf8");

      const globalListed = await service.listMarkdownFiles({ scope: "global" });
      assert.deepEqual(
        globalListed.files.map((item) => item.insertText),
        ["~/.codex/AGENTS.md", "~/.gemini/GEMINI.md"],
      );
    } finally {
      await cleanup();
    }
  });

  it("translates English instruction markdown with disk cache, short-circuits Chinese text, and validates limits", async () => {
    const { homeDir, cleanup } = await makeTempHome();
    try {
      const dataDir = path.join(homeDir, ".config", "t3code-workbench");
      let llmCalls = 0;
      const fakeModel: Pick<ModelService, "generateContent"> = {
        generateContent: async (req) => {
          llmCalls += 1;
          assert.ok(req.systemInstruction?.includes("AGENTS.md"));
          return {
            candidates: [
              {
                content: {
                  parts: [{ text: "# 仓库规范\n\n使用 `@AGENTS.md` 保持精简。" }],
                },
              },
            ],
          };
        },
      };

      const service = new InstructionFilesService({
        homeDir,
        workbenchDataDir: dataDir,
        modelService: fakeModel,
        now: () => 1_700_000_000_000,
      });

      // Predominantly Chinese content short-circuits without calling LLM
      const cnResult = await service.translateMarkdown({
        content: "# 规则说明\n\n回复尽量简短，不要修改无关文件。",
      });
      assert.equal(cnResult.alreadyChinese, true);
      assert.equal(cnResult.cached, true);
      assert.equal(llmCalls, 0);

      // English content translates via LLM and writes disk cache
      const enMarkdown = "# Repo Rules\n\nReference `@AGENTS.md` and keep replies concise.";
      const first = await service.translateMarkdown({ content: enMarkdown });
      assert.equal(first.alreadyChinese, false);
      assert.equal(first.cached, false);
      assert.equal(first.translated, "# 仓库规范\n\n使用 `@AGENTS.md` 保持精简。");
      assert.equal(llmCalls, 1);

      // Fresh service instance hits persisted disk cache without invoking LLM
      const secondService = new InstructionFilesService({
        homeDir,
        workbenchDataDir: dataDir,
        modelService: fakeModel,
      });
      const second = await secondService.translateMarkdown({ content: `${enMarkdown}\r\n` });
      assert.equal(second.alreadyChinese, false);
      assert.equal(second.cached, true);
      assert.equal(second.translated, first.translated);
      assert.equal(llmCalls, 1);

      // Empty and oversized content fail with 400
      await assert.rejects(
        () => service.translateMarkdown({ content: "   \n  " }),
        (err: unknown) => err instanceof SidecarError && err.status === 400,
      );
      await assert.rejects(
        () => service.translateMarkdown({ content: "a".repeat(64 * 1024 + 1) }),
        (err: unknown) => err instanceof SidecarError && err.status === 400,
      );

      // Service without modelService rejects English translation with 503
      const noModelService = new InstructionFilesService({ homeDir });
      await assert.rejects(
        () => noModelService.translateMarkdown({ content: "Always run unit tests before push." }),
        (err: unknown) => err instanceof SidecarError && err.status === 503,
      );
    } finally {
      await cleanup();
    }
  });
});

describe("instruction-files HTTP routes", () => {
  it("enforces local environment guard and serves inspect/write/symlink/unlink/scan end-to-end", async () => {
    const { homeDir, cleanup } = await makeTempHome();
    const repoDir = path.join(homeDir, "agent", "t3code");
    await mkdir(repoDir, { recursive: true });

    const mockT3 = http.createServer((req, res) => {
      if (req.url === "/api/auth/session") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            authenticated: true,
            scopes: ["orchestration:read", "orchestration:operate"],
          }),
        );
        return;
      }
      if (req.url === "/.well-known/t3/environment") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ environmentId: "env-local" }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const t3Host = await listen(mockT3);
    const config: SidecarConfig = {
      host: "127.0.0.1",
      port: 0,
      t3ServerOrigin: t3Host.origin,
      t3StateDir: path.join(homeDir, ".t3", "userdata"),
      t3DatabasePath: path.join(homeDir, ".t3", "userdata", "statev2.sqlite"),
      workbenchDataDir: path.join(homeDir, ".config", "t3code-workbench"),
      homeDir,
      magpieBaseUrl: "http://127.0.0.1:3430",
      magpieWebKey: null,
      magpieConfigDir: path.join(homeDir, ".config", "magpie"),
      magpieLibraryDir: path.join(homeDir, ".config", "magpie", "library"),
      allowedOrigins: [t3Host.origin],
      trustedProxyProto: false,
      githubToken: null,
      geminiTestOrigin: null,
      fetchTimeoutMs: 5000,
    };

    let translateCalls = 0;
    const mockModelService = {
      generateContent: async () => {
        translateCalls += 1;
        return {
          candidates: [
            {
              content: {
                parts: [{ text: "# 测试规范\n\n请先运行单元测试。" }],
              },
            },
          ],
        };
      },
    } as unknown as ModelService;

    const server = createServer({
      config,
      skills: {} as SkillsShService,
      installer: {} as Installer,
      auth: new SessionAuthenticator({ origin: t3Host.origin, timeoutMs: 5000 }),
      localEnvironment: new LocalEnvironmentResolver({ origin: t3Host.origin, timeoutMs: 5000 }),
      modelService: mockModelService,
      threadLaunchRelations: {
        listForThread: async () => ({
          environmentId: "env-local",
          threadId: "",
          parents: [],
          children: [],
        }),
      } as never,
    });
    const host = await listen(server);

    try {
      const headers = {
        cookie: "t3_session=ok",
        origin: t3Host.origin,
        "content-type": "application/json",
      };

      // Rejects non-local environmentId
      const remoteRes = await fetch(
        `${host.origin}/api/workbench/instruction-files/inspect?environmentId=env-remote&scope=directory&dir=${encodeURIComponent(repoDir)}`,
        { headers: { cookie: "t3_session=ok" } },
      );
      assert.equal(remoteRes.status, 400);

      // Write AGENTS.md
      const writeRes = await fetch(`${host.origin}/api/workbench/instruction-files/write`, {
        method: "PUT",
        headers,
        body: JSON.stringify({
          environmentId: "env-local",
          scope: "directory",
          dir: repoDir,
          file: "AGENTS.md",
          content: "# HTTP Test\n",
          expectedMtimeMs: null,
        }),
      });
      assert.equal(writeRes.status, 200);
      const written = (await writeRes.json()) as {
        files: Array<{ name: string; content: string }>;
      };
      assert.equal(written.files.find((f) => f.name === "AGENTS.md")?.content, "# HTTP Test\n");

      // Symlink CLAUDE.md -> AGENTS.md
      const symRes = await fetch(`${host.origin}/api/workbench/instruction-files/symlink`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          environmentId: "env-local",
          scope: "directory",
          dir: repoDir,
          file: "CLAUDE.md",
        }),
      });
      assert.equal(symRes.status, 200);
      const symData = (await symRes.json()) as {
        files: Array<{ name: string; symlinksToAgents: boolean }>;
      };
      assert.equal(symData.files.find((f) => f.name === "CLAUDE.md")?.symlinksToAgents, true);

      // Scan parent directory discovers t3code/AGENTS.md and t3code/CLAUDE.md
      const scanRes = await fetch(
        `${host.origin}/api/workbench/instruction-files/scan?environmentId=env-local&dir=${encodeURIComponent(path.join(homeDir, "agent"))}`,
        { headers: { cookie: "t3_session=ok" } },
      );
      assert.equal(scanRes.status, 200);
      const scanData = (await scanRes.json()) as {
        dirExists: boolean;
        files: Array<{ relativeDir: string; name: string }>;
      };
      assert.equal(scanData.dirExists, true);
      assert.deepEqual(
        scanData.files.map((f) => `${f.relativeDir}:${f.name}`),
        ["t3code:AGENTS.md", "t3code:CLAUDE.md"],
      );

      // Unlink CLAUDE.md back to standalone file
      const unlinkRes = await fetch(`${host.origin}/api/workbench/instruction-files/unlink`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          environmentId: "env-local",
          scope: "directory",
          dir: repoDir,
          file: "CLAUDE.md",
          copyContent: true,
        }),
      });
      assert.equal(unlinkRes.status, 200);
      const unlinkData = (await unlinkRes.json()) as {
        files: Array<{ name: string; kind: string; content: string }>;
      };
      assert.equal(unlinkData.files.find((f) => f.name === "CLAUDE.md")?.kind, "file");
      assert.equal(unlinkData.files.find((f) => f.name === "CLAUDE.md")?.content, "# HTTP Test\n");

      // Markdown candidates endpoint lists .md files in repoDir
      const mdRes = await fetch(
        `${host.origin}/api/workbench/instruction-files/markdown-files?environmentId=env-local&scope=directory&dir=${encodeURIComponent(repoDir)}`,
        { headers: { cookie: "t3_session=ok" } },
      );
      assert.equal(mdRes.status, 200);
      const mdData = (await mdRes.json()) as { files: Array<{ insertText: string }> };
      assert.deepEqual(
        mdData.files.map((f) => f.insertText),
        ["AGENTS.md", "CLAUDE.md"],
      );

      // Translate endpoint rejects non-local environmentId
      const remoteTranslateRes = await fetch(
        `${host.origin}/api/workbench/instruction-files/translate`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            environmentId: "env-remote",
            content: "# Rules\nAlways run unit tests.",
          }),
        },
      );
      assert.equal(remoteTranslateRes.status, 400);

      // Translate endpoint translates English markdown and caches second call
      const translateRes = await fetch(`${host.origin}/api/workbench/instruction-files/translate`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          environmentId: "env-local",
          content: "# Rules\n\nAlways run unit tests.",
        }),
      });
      assert.equal(translateRes.status, 200);
      const translateData = (await translateRes.json()) as {
        translated: string;
        cached: boolean;
        alreadyChinese: boolean;
      };
      assert.equal(translateData.translated, "# 测试规范\n\n请先运行单元测试。");
      assert.equal(translateData.cached, false);
      assert.equal(translateData.alreadyChinese, false);
      assert.equal(translateCalls, 1);

      const cachedTranslateRes = await fetch(
        `${host.origin}/api/workbench/instruction-files/translate`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            environmentId: "env-local",
            content: "# Rules\n\nAlways run unit tests.",
          }),
        },
      );
      assert.equal(cachedTranslateRes.status, 200);
      const cachedTranslateData = (await cachedTranslateRes.json()) as {
        translated: string;
        cached: boolean;
        alreadyChinese: boolean;
      };
      assert.equal(cachedTranslateData.cached, true);
      assert.equal(cachedTranslateData.translated, translateData.translated);
      assert.equal(translateCalls, 1);
    } finally {
      await host.close();
      await t3Host.close();
      await cleanup();
    }
  });
});
