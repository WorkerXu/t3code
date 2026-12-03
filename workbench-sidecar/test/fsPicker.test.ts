import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, rm, symlink, utimes, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { promisify } from "node:util";

import { LocalEnvironmentResolver, SessionAuthenticator } from "../src/auth.ts";
import type { SidecarConfig } from "../src/config.ts";
import { SidecarError } from "../src/errors.ts";
import { scorePathMatch, type SemanticModelClient } from "../src/fs-picker/semanticSearch.ts";
import { FsPickerService, normalizeUserPath } from "../src/fs-picker/service.ts";
import { createServer } from "../src/server.ts";
import type { Installer } from "../src/skills/installer.ts";
import type { SkillsShService } from "../src/skills/skills-sh.ts";

const execFileAsync = promisify(execFile);

async function makeTempDir(prefix = "wb-fspicker-"): Promise<{
  readonly path: string;
  readonly cleanup: () => Promise<void>;
}> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  return {
    path: dir,
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}

function listen(server: http.Server): Promise<{ origin: string; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("Unexpected address"));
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

function geminiJson(payload: unknown): unknown {
  return {
    candidates: [
      {
        content: {
          parts: [{ text: JSON.stringify(payload) }],
        },
      },
    ],
  };
}

describe("fs-picker path normalization and scoring", () => {
  it("expands ~ and rejects relative paths or control characters", () => {
    assert.equal(normalizeUserPath("~", "/home/tester"), "/home/tester");
    assert.equal(
      normalizeUserPath("~/projects/demo", "/home/tester"),
      "/home/tester/projects/demo",
    );
    assert.equal(normalizeUserPath("/var/tmp/../log", "/home/tester"), "/var/log");
    assert.throws(() => normalizeUserPath("relative/dir", "/home/tester"), SidecarError);
    assert.throws(() => normalizeUserPath("/tmp/bad\0path", "/home/tester"), SidecarError);
    assert.throws(() => normalizeUserPath("/tmp/bad\npath", "/home/tester"), SidecarError);
  });

  it("ranks exact > prefix > word-boundary > substring > fuzzy matches", () => {
    const exact = scorePathMatch("dingtalk", "src/dingtalk", "dingtalk");
    const prefix = scorePathMatch("dingtalkService.ts", "src/dingtalkService.ts", "dingtalk");
    const boundary = scorePathMatch("sync-dingtalk.ts", "src/sync-dingtalk.ts", "dingtalk");
    const substring = scorePathMatch("mydingtalkapp.ts", "src/mydingtalkapp.ts", "dingtalk");
    const fuzzy = scorePathMatch("d_i_n_g_t_a_l_k.ts", "src/d_i_n_g_t_a_l_k.ts", "dingtalk");

    assert.ok(exact > prefix, `expected exact (${exact}) > prefix (${prefix})`);
    assert.ok(prefix > boundary, `expected prefix (${prefix}) > boundary (${boundary})`);
    assert.ok(boundary > substring, `expected boundary (${boundary}) > substring (${substring})`);
    assert.ok(substring > fuzzy, `expected substring (${substring}) > fuzzy (${fuzzy})`);
    assert.ok(fuzzy > 0);
    assert.equal(scorePathMatch("unrelated.ts", "src/unrelated.ts", "dingtalk"), 0);
  });
});

describe("FsPickerService core operations", () => {
  it("returns existing standard roots and valid projectCwd first", async () => {
    const tmp = await makeTempDir();
    try {
      const homeDir = path.join(tmp.path, "home");
      const desktopDir = path.join(homeDir, "Desktop");
      const docsDir = path.join(homeDir, "Documents");
      const projectDir = path.join(tmp.path, "my-project");
      await mkdir(desktopDir, { recursive: true });
      await mkdir(docsDir, { recursive: true });
      await mkdir(projectDir, { recursive: true });

      const service = new FsPickerService({ homeDir });
      const result = await service.roots(projectDir);

      assert.equal(result.homeDir, homeDir);
      assert.equal(result.sep, path.sep);
      assert.deepEqual(
        result.roots.map((r) => ({ id: r.id, label: r.label, path: r.path })),
        [
          { id: "project", label: "当前项目", path: projectDir },
          { id: "home", label: "主目录", path: homeDir },
          { id: "desktop", label: "桌面", path: desktopDir },
          { id: "documents", label: "文稿", path: docsDir },
        ],
      );

      // Non-existent projectCwd is silently ignored.
      const withoutMissing = await service.roots(path.join(tmp.path, "does-not-exist"));
      assert.equal(withoutMissing.roots[0]?.id, "home");
    } finally {
      await tmp.cleanup();
    }
  });

  it("lists directories and files with hidden filter, git detection, symlinks, sorting, and truncation", async () => {
    const tmp = await makeTempDir();
    try {
      const homeDir = path.join(tmp.path, "home");
      await mkdir(homeDir, { recursive: true });

      const repoDir = path.join(homeDir, "repo-10");
      const plainDir = path.join(homeDir, "repo-2");
      const hiddenDir = path.join(homeDir, ".secret-dir");
      await mkdir(path.join(repoDir, ".git"), { recursive: true });
      await mkdir(plainDir, { recursive: true });
      await mkdir(hiddenDir, { recursive: true });

      const fileSmall = path.join(homeDir, "a.txt");
      const fileLarge = path.join(homeDir, "b.ts");
      const hiddenFile = path.join(homeDir, ".env");
      await writeFile(fileSmall, "hi");
      await writeFile(fileLarge, "const x = 1;\n".repeat(20));
      await writeFile(hiddenFile, "KEY=1");

      await utimes(fileSmall, new Date(1_700_000_000_000), new Date(1_700_000_000_000));
      await utimes(fileLarge, new Date(1_700_100_000_000), new Date(1_700_100_000_000));

      await symlink(repoDir, path.join(homeDir, "link-to-repo"));
      await symlink(path.join(homeDir, "missing-target"), path.join(homeDir, "broken-link"));

      const service = new FsPickerService({ homeDir });

      // Default: hidden excluded, dirs first, natural name asc
      const listed = await service.list({ dir: "~" });
      assert.equal(listed.dir, homeDir);
      assert.equal(listed.parentDir, tmp.path);
      assert.equal(listed.truncated, false);
      assert.deepEqual(
        listed.entries.map((e) => e.name),
        ["link-to-repo", "repo-2", "repo-10", "a.txt", "b.ts", "broken-link"],
      );
      const repoEntry = listed.entries.find((e) => e.name === "repo-10");
      assert.equal(repoEntry?.isGitRepo, true);
      const plainEntry = listed.entries.find((e) => e.name === "repo-2");
      assert.equal(plainEntry?.isGitRepo, false);
      const linkEntry = listed.entries.find((e) => e.name === "link-to-repo");
      assert.equal(linkEntry?.kind, "symlink");
      assert.equal(linkEntry?.targetKind, "directory");
      assert.equal(linkEntry?.isGitRepo, true);
      const brokenEntry = listed.entries.find((e) => e.name === "broken-link");
      assert.equal(brokenEntry?.kind, "symlink");
      assert.equal(brokenEntry?.targetKind, "unknown");

      // Show hidden
      const withHidden = await service.list({ dir: homeDir, showHidden: true });
      assert.ok(withHidden.entries.some((e) => e.name === ".secret-dir" && e.isHidden));
      assert.ok(withHidden.entries.some((e) => e.name === ".env" && e.isHidden));

      // Sort by size desc (dirs still first)
      const bySizeDesc = await service.list({ dir: homeDir, sort: "size", order: "desc" });
      const filesOnly = bySizeDesc.entries.filter((e) => e.targetKind === "file");
      assert.deepEqual(
        filesOnly.map((e) => e.name),
        ["b.ts", "a.txt"],
      );

      // Sort by mtime desc
      const byMtimeDesc = await service.list({ dir: homeDir, sort: "mtime", order: "desc" });
      const filesByMtime = byMtimeDesc.entries.filter((e) => e.targetKind === "file");
      assert.deepEqual(
        filesByMtime.map((e) => e.name),
        ["b.ts", "a.txt"],
      );

      // Truncation above 500 entries
      const bigDir = path.join(tmp.path, "big");
      await mkdir(bigDir, { recursive: true });
      await Promise.all(
        Array.from({ length: 520 }, (_, i) =>
          writeFile(path.join(bigDir, `f-${String(i).padStart(3, "0")}.txt`), "x"),
        ),
      );
      const bigList = await service.list({ dir: bigDir });
      assert.equal(bigList.totalCount, 520);
      assert.equal(bigList.entries.length, 500);
      assert.equal(bigList.truncated, true);
    } finally {
      await tmp.cleanup();
    }
  });

  it("previews text, truncated text, binary, git repo with README, worktree branch, broken symlink, and FIFO", async () => {
    const tmp = await makeTempDir();
    try {
      const homeDir = tmp.path;
      const service = new FsPickerService({ homeDir });

      // Regular git repo with README.md
      const repoDir = path.join(homeDir, "demo-repo");
      await mkdir(path.join(repoDir, ".git"), { recursive: true });
      await writeFile(path.join(repoDir, ".git", "HEAD"), "ref: refs/heads/feat/finder\n");
      await writeFile(path.join(repoDir, "README.md"), "# Demo Repo\nHello Finder\n");
      await writeFile(path.join(repoDir, "index.ts"), "export const v = 1;\n");

      const repoPreview = await service.preview(repoDir);
      assert.equal(repoPreview.kind, "directory");
      assert.equal(repoPreview.isGitRepo, true);
      assert.equal(repoPreview.gitBranch, "feat/finder");
      assert.equal(repoPreview.childCount, 3);
      assert.equal(repoPreview.childCountMore, false);
      assert.equal(repoPreview.previewKind, "readme");
      assert.match(repoPreview.previewText ?? "", /Demo Repo/);

      // Worktree with .git pointer file
      const wtGitDir = path.join(homeDir, "real-git-wt");
      await mkdir(wtGitDir, { recursive: true });
      await writeFile(path.join(wtGitDir, "HEAD"), "ref: refs/heads/worktree-branch\n");
      const wtDir = path.join(homeDir, "wt-checkout");
      await mkdir(wtDir, { recursive: true });
      await writeFile(path.join(wtDir, ".git"), `gitdir: ${wtGitDir}\n`);

      const wtPreview = await service.preview(wtDir);
      assert.equal(wtPreview.isGitRepo, true);
      assert.equal(wtPreview.gitBranch, "worktree-branch");
      assert.equal(wtPreview.previewKind, "directory");

      // Large text file > 16 KB
      const largeText = path.join(homeDir, "large.log");
      await writeFile(largeText, "A".repeat(20_000));
      const largePreview = await service.preview(largeText);
      assert.equal(largePreview.previewKind, "text");
      assert.equal(largePreview.truncated, true);
      assert.equal(largePreview.previewText?.length, 16 * 1024);

      // Binary file with NUL byte
      const binFile = path.join(homeDir, "image.bin");
      await writeFile(binFile, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]));
      const binPreview = await service.preview(binFile);
      assert.equal(binPreview.previewKind, "binary");
      assert.equal(binPreview.previewText, null);

      // Broken symlink
      const broken = path.join(homeDir, "dangling");
      await symlink(path.join(homeDir, "nope"), broken);
      const brokenPreview = await service.preview(broken);
      assert.equal(brokenPreview.kind, "symlink");
      assert.equal(brokenPreview.targetKind, "unknown");
      assert.equal(brokenPreview.previewKind, "unreadable");

      // Named FIFO pipe must be refused without blocking
      const fifoPath = path.join(homeDir, "test.fifo");
      let fifoCreated = false;
      try {
        await execFileAsync("mkfifo", [fifoPath]);
        fifoCreated = true;
      } catch {
        fifoCreated = false;
      }
      if (fifoCreated) {
        const fifoPreview = await service.preview(fifoPath);
        assert.equal(fifoPreview.previewKind, "unreadable");
        assert.equal(fifoPreview.previewText, null);
      }
    } finally {
      await tmp.cleanup();
    }
  });

  it("supports normal search, rejects root '/', and respects skipped dirs unless inside them", async () => {
    const tmp = await makeTempDir();
    try {
      const root = path.join(tmp.path, "workspace");
      await mkdir(path.join(root, "src", "dingtalk"), { recursive: true });
      await mkdir(path.join(root, "node_modules", "pkg"), { recursive: true });
      await mkdir(path.join(root, "dist", "bundle"), { recursive: true });
      await writeFile(
        path.join(root, "src", "dingtalk", "markRead.ts"),
        "export function markRead() {}",
      );
      await writeFile(path.join(root, "node_modules", "pkg", "markRead.ts"), "ignored");
      await writeFile(path.join(root, "dist", "bundle", "markRead.js"), "built");

      const service = new FsPickerService({ homeDir: tmp.path });

      await assert.rejects(
        () => service.search({ rootDir: "/", query: "etc", mode: "directory" }),
        (error: unknown) =>
          error instanceof SidecarError &&
          error.status === 400 &&
          error.message === "请先进入具体目录再搜索",
      );

      const fileRes = await service.search({
        rootDir: root,
        query: "markRead",
        mode: "file",
        semantic: false,
      });
      assert.equal(fileRes.semantic, false);
      assert.equal(fileRes.degraded, false);
      assert.deepEqual(
        fileRes.items.map((i) => i.relativePath),
        ["src/dingtalk/markRead.ts"],
      );

      // When rootDir itself is inside dist, searching dist is allowed.
      const insideDist = await service.search({
        rootDir: path.join(root, "dist"),
        query: "markRead",
        mode: "file",
        semantic: false,
      });
      assert.deepEqual(
        insideDist.items.map((i) => i.relativePath),
        ["bundle/markRead.js"],
      );
    } finally {
      await tmp.cleanup();
    }
  });

  it("runs tier-1 semantic search with intent expansion + rerank and degrades gracefully when model fails", async () => {
    const tmp = await makeTempDir();
    try {
      const root = path.join(tmp.path, "repo");
      await mkdir(path.join(root, "src", "dingtalk"), { recursive: true });
      await mkdir(path.join(root, "src", "billing"), { recursive: true });
      await writeFile(
        path.join(root, "src", "dingtalk", "sync.ts"),
        "export async function markReadConversation(id: string) { return dwsMarkRead(id); }\n",
      );
      await writeFile(
        path.join(root, "src", "dingtalk", "README.md"),
        "# DingTalk Sync\n处理钉钉消息同步与已读状态。\n",
      );
      await writeFile(
        path.join(root, "src", "billing", "invoice.ts"),
        "export function calculateInvoice() { return 42; }\n",
      );
      // Sensitive file should never be scanned for content
      await writeFile(path.join(root, ".env"), "SECRET_TOKEN=markReadConversation\n");

      let callCount = 0;
      const mockModel: SemanticModelClient = {
        generateContent: async () => {
          callCount += 1;
          if (callCount === 1) {
            return geminiJson({
              nameTerms: ["dingtalk", "sync", "read", "dws"],
              contentTerms: ["markReadConversation", "dwsMarkRead"],
              extensions: [".ts"],
            });
          }
          return geminiJson({
            ranked: [
              { index: 0, reason: "钉钉已读接口" },
              { index: 1, reason: "钉钉同步目录" },
            ],
          });
        },
      };

      const service = new FsPickerService({ homeDir: tmp.path, modelService: mockModel });
      const res = await service.search({
        rootDir: root,
        query: "钉钉已读",
        mode: "both",
        semantic: true,
      });

      assert.equal(res.semantic, true);
      assert.equal(res.degraded, false);
      assert.ok(res.items.length >= 2);
      assert.ok(res.items.some((i) => i.relativePath === "src/dingtalk/sync.ts"));
      assert.ok(res.items.every((i) => i.name !== ".env"));
      const topItem = res.items[0];
      assert.ok(topItem?.reason === "钉钉已读接口" || topItem?.reason === "钉钉同步目录");
      assert.ok((topItem?.snippet ?? "").length > 0);

      // Graceful degradation when model is missing
      const noModelService = new FsPickerService({ homeDir: tmp.path });
      const degradedMissing = await noModelService.search({
        rootDir: root,
        query: "dingtalk",
        mode: "directory",
        semantic: true,
      });
      assert.equal(degradedMissing.semantic, true);
      assert.equal(degradedMissing.degraded, true);
      assert.equal(degradedMissing.degradedReason, "按名称匹配");
      assert.ok(degradedMissing.items.some((i) => i.relativePath === "src/dingtalk"));

      // Graceful degradation when model throws missing_key
      const failingModel: SemanticModelClient = {
        generateContent: async () => {
          throw new SidecarError("missing_key", "Save a Gemini API key first.", 400);
        },
      };
      const degradedErrorService = new FsPickerService({
        homeDir: tmp.path,
        modelService: failingModel,
      });
      const degradedError = await degradedErrorService.search({
        rootDir: root,
        query: "invoice",
        mode: "file",
        semantic: true,
      });
      assert.equal(degradedError.degraded, true);
      assert.equal(degradedError.degradedReason, "按名称匹配");
      assert.ok(degradedError.items.some((i) => i.name === "invoice.ts"));

      // Step C failure preserves Step B recall without marking degraded
      let stepCall = 0;
      const rerankFailModel: SemanticModelClient = {
        generateContent: async () => {
          stepCall += 1;
          if (stepCall === 1) {
            return geminiJson({
              nameTerms: ["dingtalk", "sync"],
              contentTerms: ["markReadConversation"],
              extensions: [".ts"],
            });
          }
          throw new SidecarError("timeout", "timed out", 504);
        },
      };
      const partialService = new FsPickerService({
        homeDir: tmp.path,
        modelService: rerankFailModel,
      });
      const partialRes = await partialService.search({
        rootDir: root,
        query: "钉钉已读",
        mode: "both",
        semantic: true,
      });
      assert.equal(partialRes.degraded, false);
      assert.ok(partialRes.items.some((i) => i.relativePath === "src/dingtalk/sync.ts"));
    } finally {
      await tmp.cleanup();
    }
  });

  it("creates folders safely via mkdir and rejects duplicates or invalid names", async () => {
    const tmp = await makeTempDir();
    try {
      const service = new FsPickerService({ homeDir: tmp.path });
      const created = await service.mkdir({ parentDir: tmp.path, name: "新建项目" });
      assert.equal(created.entry.name, "新建项目");
      assert.equal(created.entry.kind, "directory");
      assert.equal(created.entry.path, path.join(tmp.path, "新建项目"));

      // Duplicate -> 409
      await assert.rejects(
        () => service.mkdir({ parentDir: tmp.path, name: "新建项目" }),
        (error: unknown) => error instanceof SidecarError && error.status === 409,
      );

      // Invalid names -> 400
      for (const badName of ["", "   ", ".", "..", "a/b", "a\\b", "bad\0name"]) {
        await assert.rejects(
          () => service.mkdir({ parentDir: tmp.path, name: badName }),
          (error: unknown) => error instanceof SidecarError && error.status === 400,
        );
      }
    } finally {
      await tmp.cleanup();
    }
  });

  it("deletes empty and non-empty directories safely while rejecting files, symlinks, and protected paths", async () => {
    const tmp = await makeTempDir();
    try {
      const homeDir = path.join(tmp.path, "home");
      const emptyDir = path.join(homeDir, "empty-dir");
      const nestedDir = path.join(homeDir, "nested-dir");
      const nestedChild = path.join(nestedDir, "sub", "file.txt");
      const realTargetDir = path.join(homeDir, "real-target");
      const symlinkDir = path.join(homeDir, "link-dir");
      const regularFile = path.join(homeDir, "note.txt");
      const t3Dir = path.join(homeDir, ".t3");
      const t3Userdata = path.join(t3Dir, "userdata", "db");
      const projectDir = path.join(homeDir, "workspace", "app");

      await mkdir(emptyDir, { recursive: true });
      await mkdir(path.dirname(nestedChild), { recursive: true });
      await writeFile(nestedChild, "hello");
      await mkdir(realTargetDir, { recursive: true });
      await writeFile(path.join(realTargetDir, "keep.txt"), "keep");
      await symlink(realTargetDir, symlinkDir);
      await writeFile(regularFile, "plain file");
      await mkdir(t3Userdata, { recursive: true });
      await mkdir(projectDir, { recursive: true });

      const service = new FsPickerService({ homeDir });

      // Deletes empty directory
      const deletedEmpty = await service.deleteDirectory({ path: emptyDir });
      assert.deepEqual(deletedEmpty, { deletedPath: emptyDir, parentDir: homeDir });
      await assert.rejects(() => access(emptyDir));

      // Deletes non-empty directory recursively
      const deletedNested = await service.deleteDirectory({ path: nestedDir });
      assert.deepEqual(deletedNested, { deletedPath: nestedDir, parentDir: homeDir });
      await assert.rejects(() => access(nestedDir));

      // Rejects symlink without deleting its target
      await assert.rejects(
        () => service.deleteDirectory({ path: symlinkDir }),
        (error: unknown) =>
          error instanceof SidecarError &&
          error.status === 400 &&
          error.code === "symlink_not_supported",
      );
      await access(path.join(realTargetDir, "keep.txt"));

      // Rejects regular file
      await assert.rejects(
        () => service.deleteDirectory({ path: regularFile }),
        (error: unknown) =>
          error instanceof SidecarError && error.status === 400 && error.code === "not_directory",
      );
      await access(regularFile);

      // Rejects protected root, homeDir, ancestors, ~/.t3, ~/.t3/userdata/*, and projectCwd / ancestor
      for (const protectedPath of ["/", tmp.path, homeDir, t3Dir, t3Userdata]) {
        await assert.rejects(
          () => service.deleteDirectory({ path: protectedPath }),
          (error: unknown) =>
            error instanceof SidecarError &&
            error.status === 403 &&
            error.code === "protected_path",
        );
      }

      for (const projectProtected of [projectDir, path.join(homeDir, "workspace")]) {
        await assert.rejects(
          () => service.deleteDirectory({ path: projectProtected, projectCwd: projectDir }),
          (error: unknown) =>
            error instanceof SidecarError &&
            error.status === 403 &&
            error.code === "protected_path",
        );
      }
      await access(projectDir);
    } finally {
      await tmp.cleanup();
    }
  });
});

describe("fs-picker HTTP routes and authorization", () => {
  it("enforces session scope, local environment, content-type, and method checks", async () => {
    const tmp = await makeTempDir();
    const homeDir = path.join(tmp.path, "home");
    await mkdir(path.join(homeDir, "Desktop"), { recursive: true });
    await writeFile(path.join(homeDir, "hello.txt"), "hello world");

    const t3Mock = http.createServer((req, res) => {
      if (req.url === "/.well-known/t3/environment") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ environmentId: "env-local" }));
        return;
      }
      if (req.url === "/api/auth/session") {
        const cookie = req.headers.cookie ?? "";
        res.writeHead(200, { "content-type": "application/json" });
        if (cookie.includes("role=readonly")) {
          res.end(
            JSON.stringify({
              authenticated: true,
              permissions: ["orchestration:read"],
            }),
          );
          return;
        }
        if (cookie.includes("role=operator")) {
          res.end(
            JSON.stringify({
              authenticated: true,
              permissions: ["orchestration:read", "orchestration:operate"],
            }),
          );
          return;
        }
        res.end(JSON.stringify({ authenticated: false }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const mockT3 = await listen(t3Mock);
    const config: SidecarConfig = {
      host: "127.0.0.1",
      port: 0,
      t3ServerOrigin: mockT3.origin,
      t3StateDir: path.join(tmp.path, "state"),
      t3DatabasePath: path.join(tmp.path, "state", "statev2.sqlite"),
      workbenchDataDir: path.join(tmp.path, "wb"),
      homeDir,
      magpieBaseUrl: "http://127.0.0.1:3430",
      magpieWebKey: null,
      magpieConfigDir: path.join(tmp.path, "magpie"),
      magpieLibraryDir: path.join(tmp.path, "magpie", "library"),
      allowedOrigins: [],
      trustedProxyProto: false,
      githubToken: null,
      geminiTestOrigin: null,
      fetchTimeoutMs: 5000,
    };

    const sidecar = createServer({
      config,
      skills: {} as SkillsShService,
      installer: {} as Installer,
      auth: new SessionAuthenticator({ origin: mockT3.origin, timeoutMs: 5000 }),
      localEnvironment: new LocalEnvironmentResolver({ origin: mockT3.origin, timeoutMs: 5000 }),
      threadLaunchRelations: {
        listForThread: async () => ({ threadId: "t1", relations: [], truncated: false }),
      },
      fsPicker: new FsPickerService({ homeDir }),
    });
    const running = await listen(sidecar);

    try {
      // Unauthenticated -> 401
      const unauth = await fetch(
        `${running.origin}/api/workbench/fs-picker/roots?environmentId=env-local`,
      );
      assert.equal(unauth.status, 401);

      // Wrong environment -> 400 not_local_environment
      const remoteEnv = await fetch(
        `${running.origin}/api/workbench/fs-picker/roots?environmentId=env-remote`,
        { headers: { cookie: "role=readonly" } },
      );
      assert.equal(remoteEnv.status, 400);
      const remoteErr = (await remoteEnv.json()) as { error: { code: string } };
      assert.equal(remoteErr.error.code, "not_local_environment");

      // Read-only session can call roots, list, preview, search
      const rootsRes = await fetch(
        `${running.origin}/api/workbench/fs-picker/roots?environmentId=env-local`,
        { headers: { cookie: "role=readonly" } },
      );
      assert.equal(rootsRes.status, 200);
      const rootsBody = (await rootsRes.json()) as { roots: Array<{ id: string }> };
      assert.ok(rootsBody.roots.some((r) => r.id === "home"));
      assert.ok(rootsBody.roots.some((r) => r.id === "desktop"));

      const listRes = await fetch(
        `${running.origin}/api/workbench/fs-picker/list?environmentId=env-local&dir=${encodeURIComponent(homeDir)}`,
        { headers: { cookie: "role=readonly" } },
      );
      assert.equal(listRes.status, 200);

      const previewRes = await fetch(
        `${running.origin}/api/workbench/fs-picker/preview?environmentId=env-local&path=${encodeURIComponent(path.join(homeDir, "hello.txt"))}`,
        { headers: { cookie: "role=readonly" } },
      );
      assert.equal(previewRes.status, 200);
      const previewBody = (await previewRes.json()) as { previewText: string };
      assert.equal(previewBody.previewText, "hello world");

      // POST search without JSON content-type -> 415
      const badContentType = await fetch(`${running.origin}/api/workbench/fs-picker/search`, {
        method: "POST",
        headers: {
          cookie: "role=readonly",
          origin: running.origin,
          "content-type": "text/plain",
        },
        body: "{}",
      });
      assert.equal(badContentType.status, 415);

      const searchRes = await fetch(`${running.origin}/api/workbench/fs-picker/search`, {
        method: "POST",
        headers: {
          cookie: "role=readonly",
          origin: running.origin,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          environmentId: "env-local",
          rootDir: homeDir,
          query: "hello",
          mode: "file",
        }),
      });
      assert.equal(searchRes.status, 200);

      // Read-only session cannot call mkdir -> 403
      const forbiddenMkdir = await fetch(`${running.origin}/api/workbench/fs-picker/mkdir`, {
        method: "POST",
        headers: {
          cookie: "role=readonly",
          origin: running.origin,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          environmentId: "env-local",
          parentDir: homeDir,
          name: "blocked",
        }),
      });
      assert.equal(forbiddenMkdir.status, 403);

      // Operator session can call mkdir -> 200
      const okMkdir = await fetch(`${running.origin}/api/workbench/fs-picker/mkdir`, {
        method: "POST",
        headers: {
          cookie: "role=operator",
          origin: running.origin,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          environmentId: "env-local",
          parentDir: homeDir,
          name: "created-dir",
        }),
      });
      assert.equal(okMkdir.status, 200);
      const mkdirBody = (await okMkdir.json()) as { entry: { name: string; path: string } };
      assert.equal(mkdirBody.entry.name, "created-dir");

      // Read-only session cannot call rmdir -> 403
      const forbiddenRmdir = await fetch(`${running.origin}/api/workbench/fs-picker/rmdir`, {
        method: "POST",
        headers: {
          cookie: "role=readonly",
          origin: running.origin,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          environmentId: "env-local",
          path: mkdirBody.entry.path,
          confirm: true,
        }),
      });
      assert.equal(forbiddenRmdir.status, 403);

      // Operator without confirm: true -> 400 confirmation_required
      const unconfirmedRmdir = await fetch(`${running.origin}/api/workbench/fs-picker/rmdir`, {
        method: "POST",
        headers: {
          cookie: "role=operator",
          origin: running.origin,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          environmentId: "env-local",
          path: mkdirBody.entry.path,
        }),
      });
      assert.equal(unconfirmedRmdir.status, 400);
      const unconfirmedBody = (await unconfirmedRmdir.json()) as { error: { code: string } };
      assert.equal(unconfirmedBody.error.code, "confirmation_required");

      // Operator with confirm: true -> 200 and removes directory
      const okRmdir = await fetch(`${running.origin}/api/workbench/fs-picker/rmdir`, {
        method: "POST",
        headers: {
          cookie: "role=operator",
          origin: running.origin,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          environmentId: "env-local",
          path: mkdirBody.entry.path,
          confirm: true,
        }),
      });
      assert.equal(okRmdir.status, 200);
      const rmdirBody = (await okRmdir.json()) as { deletedPath: string; parentDir: string };
      assert.equal(rmdirBody.deletedPath, mkdirBody.entry.path);
      assert.equal(rmdirBody.parentDir, homeDir);
      await assert.rejects(() => access(mkdirBody.entry.path));

      // Wrong HTTP method -> 405
      const wrongMethod = await fetch(`${running.origin}/api/workbench/fs-picker/roots`, {
        method: "POST",
        headers: { cookie: "role=operator", origin: running.origin },
      });
      assert.equal(wrongMethod.status, 405);
    } finally {
      await running.close();
      await mockT3.close();
      await tmp.cleanup();
    }
  });
});
