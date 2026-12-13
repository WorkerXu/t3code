import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";

import { LocalEnvironmentResolver, SessionAuthenticator } from "../src/auth.ts";
import { readConfig, type SidecarConfig } from "../src/config.ts";
import { SidecarError } from "../src/errors.ts";
import { SerialQueue } from "../src/magpie.ts";
import { RulebooksService } from "../src/rulebooks/service.ts";
import { createServer } from "../src/server.ts";
import type { Installer } from "../src/skills/installer.ts";
import type { SkillsShService } from "../src/skills/skills-sh.ts";
import type { ThreadLaunchRelationReader } from "../src/state/ThreadLaunchRelations.ts";
import { jsonResponse, recordingFetch } from "./helpers.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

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

function makeConfig(root: string, overrides: Partial<SidecarConfig> = {}): SidecarConfig {
  const stateDir = path.join(root, "t3-state");
  const workbenchDataDir = path.join(root, "workbench-data");
  const homeDir = path.join(root, "home");
  const magpieConfigDir = path.join(root, "magpie");
  const rulebooksDir = path.join(root, "agent-rules");
  return {
    host: "127.0.0.1",
    port: 0,
    t3ServerOrigin: "http://127.0.0.1:5733",
    t3StateDir: stateDir,
    t3DatabasePath: path.join(stateDir, "statev2.sqlite"),
    workbenchDataDir,
    homeDir,
    magpieBaseUrl: "http://127.0.0.1:3881",
    magpieWebKey: null,
    magpieConfigDir,
    magpieLibraryDir: path.join(magpieConfigDir, "library"),
    allowedOrigins: [],
    trustedProxyProto: false,
    githubToken: null,
    geminiTestOrigin: null,
    rulebooksDir,
    fetchTimeoutMs: 5000,
    ...overrides,
  };
}

describe("RulebooksService core repository and Git history", () => {
  it("lazily initializes repo, performs CRUD with frontmatter/summary truncation, preserves scripts, and tracks Git history + rollback", async () => {
    const tmp = makeTempDir("rulebooks-core-");
    const homeDir = path.join(tmp, "home");
    const agentDir = path.join(homeDir, "agent");
    const repoA = path.join(agentDir, "t3code");
    const repoB = path.join(agentDir, "service.stock.java");
    const nonGitDir = path.join(agentDir, "notes");
    fs.mkdirSync(repoA, { recursive: true });
    fs.mkdirSync(repoB, { recursive: true });
    fs.mkdirSync(nonGitDir, { recursive: true });
    git(repoA, ["init", "-b", "main"]);
    git(repoB, ["init", "-b", "main"]);

    const rulebooksDir = path.join(tmp, "agent-rules");
    const workbenchDataDir = path.join(tmp, "workbench-data");
    let clock = 1_760_000_000_000;

    const service = new RulebooksService({
      rulebooksDir,
      workbenchDataDir,
      homeDir,
      now: () => {
        clock += 1000;
        return clock;
      },
    });

    // Constructor stays lazy so server startup never touches disk prematurely.
    assert.equal(fs.existsSync(rulebooksDir), false);

    // Config resolves default ~/agent-rules and supports T3_WORKBENCH_RULEBOOKS_DIR override.
    assert.equal(readConfig({ HOME: "/home/demo" }).rulebooksDir, "/home/demo/agent-rules");
    assert.equal(
      readConfig({ HOME: "/home/demo", T3_WORKBENCH_RULEBOOKS_DIR: "/custom/rules/" }).rulebooksDir,
      "/custom/rules",
    );

    const initialOverview = await service.listOverview();
    assert.equal(initialOverview.initialized, true);
    assert.equal(initialOverview.repoDir, rulebooksDir);
    assert.equal(fs.existsSync(path.join(rulebooksDir, ".git")), true);
    assert.equal(fs.existsSync(path.join(rulebooksDir, ".gitignore")), true);
    assert.equal(fs.existsSync(path.join(rulebooksDir, "bindings.json")), true);
    assert.equal(initialOverview.groups.length, 3);
    assert.deepEqual(
      initialOverview.availableRepos.map((repo) => repo.id),
      ["service.stock.java", "t3code"],
    );

    const fifteenLines = Array.from(
      { length: 15 },
      (_, idx) => `规则 ${String(idx + 1)}: 必须遵守`,
    );
    const created = await service.savePack({
      id: "t3-workbench",
      title: "T3 工作台规范",
      description: "修改 t3code 或 sidecar 前必读: 含冒号测试",
      group: "engineering",
      summaryLines: fifteenLines,
      body: "# T3 工作台规范\n\n第一版正文内容。",
      boundRepos: ["t3code"],
      boundProjects: ["proj-t3"],
    });
    assert.ok(created.commitSha);
    assert.equal(created.pack.id, "t3-workbench");
    assert.equal(created.pack.title, "T3 工作台规范");
    assert.equal(created.pack.description, "修改 t3code 或 sidecar 前必读: 含冒号测试");
    assert.equal(created.pack.summaryLines.length, 10);
    assert.equal(created.pack.summaryLines[0], "规则 1: 必须遵守");
    assert.equal(created.pack.summaryLines[9], "规则 10: 必须遵守");
    assert.deepEqual(created.pack.boundRepos, ["t3code"]);
    assert.deepEqual(created.pack.boundProjects, ["proj-t3"]);
    assert.equal(created.pack.hasScripts, false);

    // Add scripts/ and references/ and verify savePack preserves them.
    const scriptsDir = path.join(rulebooksDir, "packs", "t3-workbench", "scripts");
    const refsDir = path.join(rulebooksDir, "packs", "t3-workbench", "references");
    fs.mkdirSync(scriptsDir, { recursive: true });
    fs.mkdirSync(refsDir, { recursive: true });
    fs.writeFileSync(path.join(scriptsDir, "verify.sh"), "#!/usr/bin/env bash\necho ok\n");
    fs.writeFileSync(path.join(refsDir, "notes.md"), "reference notes\n");

    const updated = await service.savePack({
      id: "t3-workbench",
      body: "# T3 工作台规范\n\n第二版正文内容。",
    });
    assert.ok(updated.commitSha);
    assert.equal(updated.pack.hasScripts, true);
    assert.deepEqual(updated.pack.scriptFiles, ["scripts/verify.sh"]);
    assert.equal(fs.existsSync(path.join(refsDir, "notes.md")), true);

    const createdSecond = await service.savePack({
      id: "java-stock",
      title: "Java 库存服务规范",
      description: "修改库存服务前必读",
      group: "project",
      summaryLines: ["所有 SQL 必须走索引"],
      body: "# Java 规范\n\n原始正文。",
      boundRepos: ["service.stock.java"],
    });
    assert.ok(createdSecond.commitSha);

    // Verify commit history and diff.
    const allHistory = await service.listHistory();
    assert.ok(allHistory.length >= 4);
    const packHistory = await service.listHistory({ packId: "t3-workbench" });
    assert.equal(packHistory.length, 2);
    assert.equal(packHistory[0]!.sha, updated.commitSha);
    assert.equal(packHistory[1]!.sha, created.commitSha);

    const diff = await service.getCommitDiff(updated.commitSha!);
    assert.equal(diff.sha, updated.commitSha);
    assert.equal(diff.truncated, false);
    assert.match(diff.stat, /SKILL\.md/u);
    assert.match(diff.diff, /第二版正文内容/u);

    // Single-pack rollback restores t3-workbench v1 while keeping java-stock untouched.
    const packRollback = await service.rollbackToCommit(created.commitSha!, "t3-workbench");
    assert.equal(packRollback.changed, true);
    assert.equal(packRollback.packId, "t3-workbench");
    assert.ok(packRollback.commitSha);

    const afterPackRollback = await service.getPack("t3-workbench");
    assert.match(afterPackRollback.body, /第一版正文内容/u);
    assert.equal(afterPackRollback.hasScripts, false);
    assert.equal((await service.getPack("java-stock")).id, "java-stock");

    // Whole-repo rollback to created.commitSha removes java-stock and restores bindings.json.
    const repoRollback = await service.rollbackToCommit(created.commitSha!);
    assert.equal(repoRollback.changed, true);
    assert.equal(repoRollback.packId, null);
    assert.ok(repoRollback.commitSha);

    const overviewAfterRepoRollback = await service.listOverview();
    assert.deepEqual(
      overviewAfterRepoRollback.packs.map((pack) => pack.id),
      ["t3-workbench"],
    );
    assert.deepEqual(overviewAfterRepoRollback.repoBindings, { t3code: ["t3-workbench"] });

    // Deleting a pack cleans up bindings.json and leaves repo clean.
    const deleted = await service.deletePack("t3-workbench");
    assert.equal(deleted.deleted, true);
    assert.ok(deleted.commitSha);
    const afterDelete = await service.listOverview();
    assert.deepEqual(afterDelete.packs, []);
    assert.deepEqual(afterDelete.repoBindings, {});
    assert.deepEqual(afterDelete.projectBindings, {});
    assert.equal(git(rulebooksDir, ["status", "--porcelain"]), "");

    // History was never rewritten (forward rollback commits preserved).
    const finalHistory = await service.listHistory({ limit: 50 });
    assert.ok(finalHistory.some((entry) => entry.sha === updated.commitSha));
    assert.ok(finalHistory.some((entry) => entry.sha === packRollback.commitSha));
    assert.ok(finalHistory.some((entry) => entry.sha === repoRollback.commitSha));
  });

  it("supports custom groups, bindings updates, and summary fallback parsing", async () => {
    const tmp = makeTempDir("rulebooks-groups-");
    const rulebooksDir = path.join(tmp, "agent-rules");
    const service = new RulebooksService({
      rulebooksDir,
      workbenchDataDir: path.join(tmp, "data"),
      homeDir: path.join(tmp, "home"),
    });

    await service.ensureRepoInitialized();
    const groupsRes = await service.saveGroups([
      { id: "workflow", label: "流程", order: 5 },
      { id: "security", label: "安全红线", description: "发布前必须核验", order: 1 },
    ]);
    assert.ok(groupsRes.commitSha);
    assert.deepEqual(
      groupsRes.groups.map((g) => g.id),
      ["security", "workflow"],
    );

    // Write a hand-authored SKILL.md using `summary:` instead of `summaryLines:`.
    const manualDir = path.join(rulebooksDir, "packs", "hand-authored");
    fs.mkdirSync(manualDir, { recursive: true });
    fs.writeFileSync(
      path.join(manualDir, "SKILL.md"),
      [
        "---",
        "name: hand-authored",
        "description: 手写规范测试",
        "group: security",
        "summary:",
        "  - 红线一",
        "  - 红线二",
        "---",
        "",
        "# 手写规范标题",
        "",
        "正文内容。",
      ].join("\n"),
    );

    const detail = await service.getPack("hand-authored");
    assert.equal(detail.title, "手写规范标题");
    assert.deepEqual(detail.summaryLines, ["红线一", "红线二"]);

    const bindRes = await service.setPackBindings("hand-authored", {
      repos: ["t3code"],
      projects: ["proj-sec"],
    });
    assert.ok(bindRes.commitSha);
    assert.deepEqual(bindRes.repoBindings, { t3code: ["hand-authored"] });
    assert.deepEqual(bindRes.projectBindings, { "proj-sec": ["hand-authored"] });
  });
});

describe("RulebooksService thread inheritance and prepareSend state machine", () => {
  it("resolves repo/project/thread inheritance and deduplicates send injection across turns, repo changes, compaction, provider change, and clear", async () => {
    const tmp = makeTempDir("rulebooks-thread-");
    const rulebooksDir = path.join(tmp, "agent-rules");
    const workbenchDataDir = path.join(tmp, "data");
    let clock = 1_760_000_000_000;

    const service = new RulebooksService({
      rulebooksDir,
      workbenchDataDir,
      homeDir: path.join(tmp, "home"),
      now: () => {
        clock += 5000;
        return clock;
      },
    });

    await service.savePack({
      id: "t3-rules",
      title: "T3 规范",
      description: "改动 t3code 必读",
      group: "engineering",
      summaryLines: ["严禁改 apps/server/*"],
      body: "# T3 规范正文",
      boundRepos: ["t3code"],
    });
    const scriptDir = path.join(rulebooksDir, "packs", "t3-rules", "scripts");
    fs.mkdirSync(scriptDir, { recursive: true });
    fs.writeFileSync(path.join(scriptDir, "check.sh"), "#!/bin/sh\n");

    await service.savePack({
      id: "java-rules",
      title: "Java 规范",
      description: "改动库存服务必读",
      group: "engineering",
      summaryLines: ["事务必须显式声明"],
      body: "# Java 规范正文",
      boundRepos: ["service.stock.java"],
    });

    await service.savePack({
      id: "proj-rules",
      title: "项目规范",
      description: "本项目默认规范",
      group: "project",
      summaryLines: ["统一使用中文提交说明"],
      body: "# 项目规范正文",
      boundProjects: ["proj-main"],
    });

    await service.savePack({
      id: "extra-pinned",
      title: "临时规范",
      description: "仅本对话临时启用",
      group: "workflow",
      summaryLines: ["先写测试再写实现"],
      body: "# 临时规范正文",
    });

    const baseCtx = {
      threadId: "thread-1",
      projectId: "proj-main",
      workspaceRoot: "/home/tester/agent",
      repoNames: ["t3code"],
      repoPaths: ["/home/tester/.t3/worktrees/agent/t3-123/t3code"],
      providerInstanceId: "antigravity",
    };

    // Initial resolve shows repo + project inheritance.
    const resolved1 = service.getThreadRulebooks(baseCtx);
    assert.equal(resolved1.activeCount, 2);
    assert.equal(resolved1.pendingInjection, true);
    const byId1 = new Map(resolved1.items.map((item) => [item.pack.id, item]));
    assert.equal(byId1.get("t3-rules")?.source, "repo");
    assert.deepEqual(byId1.get("t3-rules")?.matchedRepos, ["t3code"]);
    assert.equal(byId1.get("t3-rules")?.suppressed, false);
    assert.equal(byId1.get("proj-rules")?.source, "project");

    // Thread overrides: pin extra-pinned, suppress proj-rules.
    const afterOverride = await service.setThreadOverrides({
      ...baseCtx,
      pinnedPackIds: ["extra-pinned"],
      suppressedPackIds: ["proj-rules"],
    });
    assert.equal(afterOverride.activeCount, 2);
    const byId2 = new Map(afterOverride.items.map((item) => [item.pack.id, item]));
    assert.equal(byId2.get("proj-rules")?.suppressed, true);
    assert.equal(byId2.get("extra-pinned")?.source, "thread_pinned");
    assert.equal(byId2.get("extra-pinned")?.suppressed, false);

    // 1. First turn injects active packs with authoritative header, summary, skillPath, and scripts.
    const first = service.prepareSend({ ...baseCtx, isFirstTurn: true });
    assert.equal(first.shouldInject, true);
    assert.equal(first.reason, "first_turn");
    assert.equal(first.activeCount, 2);
    assert.deepEqual(first.activePackIds, ["t3-rules", "extra-pinned"]);
    assert.equal(first.block?.filename, "thread-rulebooks-guide.txt");
    assert.match(first.block!.text, /硬约束/u);
    assert.match(first.block!.text, /严禁改 apps\/server\/\*/u);
    assert.match(first.block!.text, /SKILL\.md/u);
    assert.match(first.block!.text, /check\.sh/u);
    assert.doesNotMatch(first.block!.text, /统一使用中文提交说明/u);

    await service.markInjected({
      threadId: "thread-1",
      signature: first.commitState!.signature,
      compactionId: first.commitState!.compactionId,
      providerInstanceId: first.commitState!.providerInstanceId,
      messageId: "msg-1",
      reason: first.commitState!.reason,
    });

    // Thread state file lives in workbenchDataDir, NOT in the rulebooks git repo.
    assert.equal(fs.existsSync(path.join(workbenchDataDir, "rulebooks-thread-state.json")), true);
    assert.equal(fs.existsSync(path.join(rulebooksDir, "rulebooks-thread-state.json")), false);

    // 2. Normal follow-up turn does not re-inject (0 token).
    const followUp = service.prepareSend(baseCtx);
    assert.equal(followUp.shouldInject, false);
    assert.equal(followUp.activeCount, 2);

    // 3. Adding a new sub-repo triggers `changed` re-injection.
    const multiRepoCtx = {
      ...baseCtx,
      repoNames: ["t3code", "service.stock.java"],
      repoPaths: [
        "/home/tester/.t3/worktrees/agent/t3-123/t3code",
        "/home/tester/.t3/worktrees/agent/t3-123/service.stock.java",
      ],
    };
    const afterNewRepo = service.prepareSend(multiRepoCtx);
    assert.equal(afterNewRepo.shouldInject, true);
    assert.equal(afterNewRepo.reason, "changed");
    assert.equal(afterNewRepo.activeCount, 3);
    assert.match(afterNewRepo.block!.text, /事务必须显式声明/u);
    await service.markInjected({
      threadId: "thread-1",
      signature: afterNewRepo.commitState!.signature,
      compactionId: afterNewRepo.commitState!.compactionId,
      providerInstanceId: afterNewRepo.commitState!.providerInstanceId,
      reason: afterNewRepo.commitState!.reason,
    });

    // 4. Compaction triggers `compaction` re-injection.
    const afterCompaction = service.prepareSend({
      ...multiRepoCtx,
      latestCompactionId: "cmp-1",
    });
    assert.equal(afterCompaction.shouldInject, true);
    assert.equal(afterCompaction.reason, "compaction");
    await service.markInjected({
      threadId: "thread-1",
      signature: afterCompaction.commitState!.signature,
      compactionId: afterCompaction.commitState!.compactionId,
      providerInstanceId: afterCompaction.commitState!.providerInstanceId,
      reason: afterCompaction.commitState!.reason,
    });

    // 5. Provider change triggers `provider_changed` re-injection.
    const afterProvider = service.prepareSend({
      ...multiRepoCtx,
      latestCompactionId: "cmp-1",
      providerInstanceId: "codex",
    });
    assert.equal(afterProvider.shouldInject, true);
    assert.equal(afterProvider.reason, "provider_changed");
    await service.markInjected({
      threadId: "thread-1",
      signature: afterProvider.commitState!.signature,
      compactionId: afterProvider.commitState!.compactionId,
      providerInstanceId: afterProvider.commitState!.providerInstanceId,
      reason: afterProvider.commitState!.reason,
    });

    // 6. Suppressing all remaining active packs triggers `cleared`, then stops repeating.
    await service.setThreadOverrides({
      ...multiRepoCtx,
      pinnedPackIds: [],
      suppressedPackIds: ["t3-rules", "java-rules", "proj-rules"],
    });
    const cleared = service.prepareSend({
      ...multiRepoCtx,
      latestCompactionId: "cmp-1",
      providerInstanceId: "codex",
    });
    assert.equal(cleared.shouldInject, true);
    assert.equal(cleared.reason, "cleared");
    assert.equal(cleared.activeCount, 0);
    assert.match(cleared.block!.text, /已清空/u);
    await service.markInjected({
      threadId: "thread-1",
      signature: cleared.commitState!.signature,
      compactionId: cleared.commitState!.compactionId,
      providerInstanceId: cleared.commitState!.providerInstanceId,
      reason: cleared.commitState!.reason,
    });

    const afterCleared = service.prepareSend({
      ...multiRepoCtx,
      latestCompactionId: "cmp-1",
      providerInstanceId: "codex",
    });
    assert.equal(afterCleared.shouldInject, false);
  });
});

describe("RulebooksService Hindsight import, Magpie proxy, and translation", () => {
  it("imports a Hindsight page into a committed pack and handles unavailable hindsightClient", async () => {
    const tmp = makeTempDir("rulebooks-import-");
    const unconfigured = new RulebooksService({
      rulebooksDir: path.join(tmp, "rules-unconfigured"),
      workbenchDataDir: path.join(tmp, "data-1"),
      homeDir: path.join(tmp, "home"),
    });
    await assert.rejects(
      () =>
        unconfigured.importFromHindsightPage({
          bankId: "coding-agent::t3code",
          pageId: "kp-1",
          packId: "imported-pack",
        }),
      (error: unknown) =>
        error instanceof SidecarError &&
        error.code === "hindsight_unavailable" &&
        error.status === 503,
    );

    const service = new RulebooksService({
      rulebooksDir: path.join(tmp, "rules"),
      workbenchDataDir: path.join(tmp, "data-2"),
      homeDir: path.join(tmp, "home"),
      hindsightClient: {
        getPage: async (bankId, pageId) => {
          if (pageId !== "kp-rules") return null;
          return {
            id: pageId,
            name: "T3 工作台开发与上线约定",
            type: "page",
            description: "二开与上线红线",
            tags: ["t3code"],
            timestamp: "2026-12-13T00:00:00Z",
            body: "# 约定\n\n- 严禁修改 `apps/server/*`\n- 提交前运行 `vp run check:changed`\n",
            markdown: "",
          };
        },
      },
    });

    const imported = await service.importFromHindsightPage({
      bankId: "coding-agent::t3code",
      pageId: "kp-rules",
      packId: "t3-deploy-rules",
      group: "engineering",
      repos: ["t3code"],
    });
    assert.ok(imported.commitSha);
    assert.equal(imported.pack.id, "t3-deploy-rules");
    assert.equal(imported.pack.title, "T3 工作台开发与上线约定");
    assert.deepEqual(imported.pack.boundRepos, ["t3code"]);
    assert.deepEqual(imported.pack.summaryLines, [
      "严禁修改 apps/server/*",
      "提交前运行 vp run check:changed",
    ]);
    assert.equal(imported.importedFrom.pageId, "kp-rules");
  });

  it("proxies Magpie skills list/agents and degrades gracefully when Magpie is unreachable", async () => {
    const tmp = makeTempDir("rulebooks-magpie-");
    const calls: { readonly path: string; readonly body: unknown }[] = [];
    let currentAgents = ["agy", "codex"];

    const service = new RulebooksService({
      rulebooksDir: path.join(tmp, "rules"),
      workbenchDataDir: path.join(tmp, "data"),
      homeDir: path.join(tmp, "home"),
      magpie: {
        get: async (pathname) => {
          assert.equal(pathname, "/api/library");
          return {
            dir: "/home/tester/.config/magpie/library",
            sharedSkills: false,
            skillRouter: true,
            groups: ["dev"],
            skills: [
              {
                name: "agent-browser",
                description: "Browser automation",
                group: "dev",
                from: "vercel-labs/agent-browser",
                agents: currentAgents,
              },
            ],
          };
        },
        call: async (pathname, body) => {
          calls.push({ path: pathname, body });
          const payload = body as { readonly agents: string[] };
          currentAgents = [...payload.agents];
          return { ok: true };
        },
      },
      magpieWrites: new SerialQueue(),
      translateMarkdown: async ({ content }) => ({
        translated: `中文：${content}`,
        cached: false,
        alreadyChinese: false,
      }),
    });

    const list = await service.listMagpieSkills();
    assert.equal(list.available, true);
    assert.equal(list.skillRouter, true);
    assert.deepEqual(list.groups, ["dev"]);
    assert.equal(list.skills.length, 1);
    assert.deepEqual(list.skills[0]!.agents, ["agy", "codex"]);

    const updated = await service.setMagpieSkillAgents({
      name: "agent-browser",
      agents: ["agy", "claude", "codex"],
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.path, "/api/library/skills/agents");
    assert.deepEqual(updated.agents, ["agy", "claude", "codex"]);

    const translated = await service.translateContent({ content: "Hello world" });
    assert.equal(translated.translated, "中文：Hello world");

    const offlineService = new RulebooksService({
      rulebooksDir: path.join(tmp, "rules-offline"),
      workbenchDataDir: path.join(tmp, "data-offline"),
      homeDir: path.join(tmp, "home"),
      magpie: {
        get: async () => {
          throw new SidecarError("magpie_unreachable", "Magpie offline", 502);
        },
        call: async () => {
          throw new SidecarError("magpie_unreachable", "Magpie offline", 502);
        },
      },
      magpieWrites: new SerialQueue(),
    });
    const offline = await offlineService.listMagpieSkills();
    assert.equal(offline.available, false);
    assert.match(offline.reason ?? "", /Magpie offline/u);
    assert.deepEqual(offline.skills, []);
    assert.deepEqual(offline.knownAgents, ["agy", "codex", "claude"]);
    assert.deepEqual(offline.knownAgentItems, [
      { id: "agy", name: "Antigravity", primary: true },
      { id: "codex", name: "Codex", primary: true },
      { id: "claude", name: "Claude", primary: true },
    ]);
  });

  it("maps real Magpie /api/library structure (6 agents with names, skillGroups backfill, short repo/URL source, manual flag, skillMdPath, 900-char description)", async () => {
    const tmp = makeTempDir("rulebooks-magpie-real-");
    const longDescription = "Browser automation CLI for AI agents. ".repeat(24).trim();
    assert.ok(longDescription.length >= 900);

    const service = new RulebooksService({
      rulebooksDir: path.join(tmp, "rules"),
      workbenchDataDir: path.join(tmp, "data"),
      homeDir: "/home/tester",
      magpie: {
        get: async (pathname) => {
          assert.equal(pathname, "/api/library");
          return {
            dir: "/home/tester/.config/magpie/library",
            sharedSkills: false,
            skillRouter: false,
            agents: [
              { id: "agy", name: "Antigravity CLI" },
              { id: "codex", name: "Codex" },
              { id: "claude", name: "Claude Code" },
              { id: "grok", name: "Grok Build" },
              { id: "workbuddy", name: "WorkBuddy" },
              { id: "codebuddy", name: "CodeBuddy" },
            ],
            skillGroups: [
              { name: "前端设计", skills: ["design-taste-frontend"] },
              { name: "记忆工具", skills: ["hindsight-coding-agent"] },
            ],
            skills: [
              {
                name: "agent-browser",
                description: longDescription,
                from: "vercel-labs/agent-browser",
                manual: true,
                kind: "folder",
                agents: ["agy", "claude", "codex"],
              },
              {
                name: "design-taste-frontend",
                description: "Frontend design taste and UI aesthetics",
                kind: "github",
                repo: "leonxlnx/taste-skill",
                path: "skills/taste-skill",
                source: "https://github.com/leonxlnx/taste-skill/tree/HEAD/skills/taste-skill",
                agents: ["agy", "codex", "claude"],
              },
              {
                name: "hindsight-coding-agent",
                description: "Hindsight coding agent memory helper",
                source: "https://github.com/vectorize-io/hindsight-skill/tree/main/skills/coding",
                agents: ["agy", "claude", "codex", "grok", "workbuddy", "codebuddy"],
              },
              {
                name: "custom-web-skill",
                description: "Hosted skill",
                source: "https://skills.example.com/catalog/custom-web/",
                agents: ["codex"],
              },
            ],
          };
        },
        call: async () => ({ ok: true }),
      },
      magpieWrites: new SerialQueue(),
    });

    const overview = await service.listMagpieSkills();
    assert.equal(overview.available, true);
    assert.deepEqual(overview.knownAgents, [
      "agy",
      "codex",
      "claude",
      "grok",
      "workbuddy",
      "codebuddy",
    ]);
    assert.deepEqual(overview.knownAgentItems, [
      { id: "agy", name: "Antigravity", primary: true },
      { id: "codex", name: "Codex", primary: true },
      { id: "claude", name: "Claude", primary: true },
      { id: "grok", name: "Grok Build", primary: false },
      { id: "workbuddy", name: "WorkBuddy", primary: false },
      { id: "codebuddy", name: "CodeBuddy", primary: false },
    ]);
    assert.deepEqual(overview.groups, ["前端设计", "记忆工具"]);

    const byName = new Map(overview.skills.map((skill) => [skill.name, skill]));

    const agentBrowser = byName.get("agent-browser")!;
    assert.equal(agentBrowser.description.length, longDescription.length);
    assert.equal(agentBrowser.manual, true);
    assert.equal(agentBrowser.kind, "folder");
    assert.equal(agentBrowser.source, "vercel-labs/agent-browser");
    assert.equal(agentBrowser.sourceUrl, null);
    assert.equal(agentBrowser.path, "/home/tester/.config/magpie/library/skills/agent-browser");
    assert.equal(
      agentBrowser.skillMdPath,
      "/home/tester/.config/magpie/library/skills/agent-browser/SKILL.md",
    );

    const taste = byName.get("design-taste-frontend")!;
    assert.equal(taste.group, "前端设计");
    assert.equal(taste.source, "leonxlnx/taste-skill");
    assert.equal(
      taste.sourceUrl,
      "https://github.com/leonxlnx/taste-skill/tree/HEAD/skills/taste-skill",
    );
    assert.equal(taste.manual, false);
    assert.equal(taste.kind, "github");
    // Relative repo subpath in `entry.path` must not clobber the local filesystem path.
    assert.equal(taste.path, "/home/tester/.config/magpie/library/skills/design-taste-frontend");
    assert.equal(
      taste.skillMdPath,
      "/home/tester/.config/magpie/library/skills/design-taste-frontend/SKILL.md",
    );

    const hindsight = byName.get("hindsight-coding-agent")!;
    assert.equal(hindsight.group, "记忆工具");
    assert.equal(hindsight.source, "vectorize-io/hindsight-skill");
    assert.equal(
      hindsight.sourceUrl,
      "https://github.com/vectorize-io/hindsight-skill/tree/main/skills/coding",
    );

    const hosted = byName.get("custom-web-skill")!;
    assert.equal(hosted.source, "skills.example.com/catalog/custom-web");
    assert.equal(hosted.sourceUrl, "https://skills.example.com/catalog/custom-web/");
  });
});

describe("Rulebooks HTTP routes end-to-end", () => {
  it("enforces local environment guard, auth scopes, slug validation, and serves full rulebooks lifecycle", async () => {
    const tmp = makeTempDir("rulebooks-http-");
    const config = makeConfig(tmp);
    fs.mkdirSync(config.t3StateDir, { recursive: true });
    fs.mkdirSync(config.workbenchDataDir, { recursive: true });
    fs.mkdirSync(config.homeDir, { recursive: true });

    let permissions: readonly string[] = ["orchestration:read", "orchestration:operate"];
    const envFetch = recordingFetch(() => jsonResponse({ environmentId: "env-local" }));
    const authFetch = recordingFetch(() => jsonResponse({ authenticated: true, permissions }));

    const rulebooks = new RulebooksService({
      rulebooksDir: config.rulebooksDir!,
      workbenchDataDir: config.workbenchDataDir,
      homeDir: config.homeDir,
      hindsightClient: {
        getPage: async (_bankId, pageId) => ({
          id: pageId,
          name: "导入规范",
          type: "page",
          description: "来自 Hindsight",
          tags: [],
          timestamp: null,
          body: "- 保持零侵入",
          markdown: "",
        }),
      },
      magpie: {
        get: async () => ({
          sharedSkills: false,
          skillRouter: false,
          skills: [{ name: "pdf", description: "PDF", agents: ["codex"] }],
        }),
        call: async () => ({ ok: true }),
      },
      magpieWrites: new SerialQueue(),
      translateMarkdown: async ({ content }) => ({
        translated: `译文:${content}`,
        cached: false,
        alreadyChinese: false,
      }),
    });

    const server = createServer({
      config,
      skills: {} as unknown as SkillsShService,
      installer: {} as unknown as Installer,
      auth: new SessionAuthenticator({
        origin: config.t3ServerOrigin,
        fetchImpl: authFetch.fetch,
      }),
      localEnvironment: new LocalEnvironmentResolver({
        origin: config.t3ServerOrigin,
        fetchImpl: envFetch.fetch,
      }),
      threadLaunchRelations: {
        listForThread: async () => ({ threadId: "", relations: [], truncated: false }),
      } as unknown as ThreadLaunchRelationReader,
      rulebooks,
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert(address && typeof address === "object");
    const base = `http://127.0.0.1:${String(address.port)}`;

    const authedHeaders = {
      cookie: "t3=good",
      origin: "http://127.0.0.1:5733",
      "content-type": "application/json",
    };

    try {
      // Unauthenticated request rejected with 401.
      const unauth = await fetch(
        `${base}/api/workbench/rulebooks/overview?environmentId=env-local`,
      );
      assert.equal(unauth.status, 401);

      // Remote environment rejected with 400.
      const remote = await fetch(
        `${base}/api/workbench/rulebooks/overview?environmentId=env-remote`,
        { headers: { cookie: "t3=good", origin: "http://127.0.0.1:5733" } },
      );
      assert.equal(remote.status, 400);

      // Path traversal pack id rejected with 400.
      const traversal = await fetch(
        `${base}/api/workbench/rulebooks/pack?environmentId=env-local&id=..%2Fetc`,
        { headers: { cookie: "t3=good", origin: "http://127.0.0.1:5733" } },
      );
      assert.equal(traversal.status, 400);

      // Read-only session cannot write (403).
      permissions = ["orchestration:read"];
      const forbiddenWrite = await fetch(`${base}/api/workbench/rulebooks/pack`, {
        method: "PUT",
        headers: authedHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          id: "demo-pack",
          title: "Demo",
          body: "# Demo",
        }),
      });
      assert.equal(forbiddenWrite.status, 403);

      // Full read+operate flow.
      permissions = ["orchestration:read", "orchestration:operate"];
      const saveResp = await fetch(`${base}/api/workbench/rulebooks/pack`, {
        method: "PUT",
        headers: authedHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          id: "demo-pack",
          title: "演示规范",
          description: "演示场景",
          summaryLines: ["规则 A"],
          body: "English body text",
          boundRepos: ["t3code"],
        }),
      });
      assert.equal(saveResp.status, 200);
      const saved = (await saveResp.json()) as {
        pack: { id: string };
        commitSha: string;
      };
      assert.equal(saved.pack.id, "demo-pack");
      assert.ok(saved.commitSha);

      const resolveResp = await fetch(`${base}/api/workbench/rulebooks/thread/resolve`, {
        method: "POST",
        headers: authedHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          threadId: "t-http",
          repoNames: ["t3code"],
        }),
      });
      assert.equal(resolveResp.status, 200);
      const resolved = (await resolveResp.json()) as { activeCount: number };
      assert.equal(resolved.activeCount, 1);

      const prepareResp = await fetch(`${base}/api/workbench/rulebooks/thread/prepare-send`, {
        method: "POST",
        headers: authedHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          threadId: "t-http",
          repoNames: ["t3code"],
          isFirstTurn: true,
        }),
      });
      assert.equal(prepareResp.status, 200);
      const prepared = (await prepareResp.json()) as {
        shouldInject: boolean;
        commitState: { signature: string; compactionId: string | null; reason: string };
      };
      assert.equal(prepared.shouldInject, true);

      const markResp = await fetch(`${base}/api/workbench/rulebooks/thread/mark-injected`, {
        method: "POST",
        headers: authedHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          threadId: "t-http",
          signature: prepared.commitState.signature,
          compactionId: prepared.commitState.compactionId,
          reason: prepared.commitState.reason,
        }),
      });
      assert.equal(markResp.status, 200);

      const importResp = await fetch(`${base}/api/workbench/rulebooks/import-hindsight-page`, {
        method: "POST",
        headers: authedHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          bankId: "coding-agent::t3code",
          pageId: "kp-1",
          packId: "from-hindsight",
        }),
      });
      assert.equal(importResp.status, 200);

      const translateResp = await fetch(`${base}/api/workbench/rulebooks/translate`, {
        method: "POST",
        headers: authedHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          packId: "demo-pack",
        }),
      });
      assert.equal(translateResp.status, 200);
      const translated = (await translateResp.json()) as { translated: string };
      assert.equal(translated.translated, "译文:English body text");

      const magpieResp = await fetch(
        `${base}/api/workbench/rulebooks/magpie?environmentId=env-local`,
        { headers: { cookie: "t3=good", origin: "http://127.0.0.1:5733" } },
      );
      assert.equal(magpieResp.status, 200);
      const magpieBody = (await magpieResp.json()) as {
        available: boolean;
        skills: { name: string }[];
      };
      assert.equal(magpieBody.available, true);
      assert.equal(magpieBody.skills[0]?.name, "pdf");

      const historyResp = await fetch(
        `${base}/api/workbench/rulebooks/history?environmentId=env-local`,
        { headers: { cookie: "t3=good", origin: "http://127.0.0.1:5733" } },
      );
      assert.equal(historyResp.status, 200);
      const historyBody = (await historyResp.json()) as { commits: { sha: string }[] };
      assert.ok(historyBody.commits.length >= 2);

      const packGetResp = await fetch(
        `${base}/api/workbench/rulebooks/pack?environmentId=env-local&id=demo-pack`,
        { headers: { cookie: "t3=good", origin: "http://127.0.0.1:5733" } },
      );
      assert.equal(packGetResp.status, 200);
      const packGetBody = (await packGetResp.json()) as { id: string; body: string };
      assert.equal(packGetBody.id, "demo-pack");
      assert.equal(packGetBody.body, "English body text");

      const diffResp = await fetch(
        `${base}/api/workbench/rulebooks/commit-diff?environmentId=env-local&sha=${saved.commitSha}`,
        { headers: { cookie: "t3=good", origin: "http://127.0.0.1:5733" } },
      );
      assert.equal(diffResp.status, 200);
      const diffBody = (await diffResp.json()) as { sha: string; diff: string };
      assert.equal(diffBody.sha, saved.commitSha);
      assert.match(diffBody.diff, /demo-pack/u);

      const groupsResp = await fetch(`${base}/api/workbench/rulebooks/groups`, {
        method: "PUT",
        headers: authedHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          groups: [
            { id: "engineering", label: "工程规范", order: 10 },
            { id: "custom-ops", label: "运维规范", order: 20 },
          ],
        }),
      });
      assert.equal(groupsResp.status, 200);

      const bindingsResp = await fetch(`${base}/api/workbench/rulebooks/bindings`, {
        method: "PUT",
        headers: authedHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          packId: "demo-pack",
          repos: ["t3code", "codexhost-workbench"],
        }),
      });
      assert.equal(bindingsResp.status, 200);
      const bindingsBody = (await bindingsResp.json()) as {
        repoBindings: Record<string, string[]>;
      };
      assert.deepEqual(bindingsBody.repoBindings["codexhost-workbench"], ["demo-pack"]);

      const overridesResp = await fetch(`${base}/api/workbench/rulebooks/thread/overrides`, {
        method: "PUT",
        headers: authedHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          threadId: "t-http",
          pinnedPackIds: ["from-hindsight"],
          suppressedPackIds: [],
          repoNames: ["t3code"],
        }),
      });
      assert.equal(overridesResp.status, 200);
      const overridesBody = (await overridesResp.json()) as { activeCount: number };
      assert.equal(overridesBody.activeCount, 2);

      const threadGetResp = await fetch(
        `${base}/api/workbench/rulebooks/thread?environmentId=env-local&threadId=t-http&repoName=t3code`,
        { headers: { cookie: "t3=good", origin: "http://127.0.0.1:5733" } },
      );
      assert.equal(threadGetResp.status, 200);
      const threadGetBody = (await threadGetResp.json()) as { activeCount: number };
      assert.equal(threadGetBody.activeCount, 2);

      const magpieAgentsResp = await fetch(`${base}/api/workbench/rulebooks/magpie/agents`, {
        method: "POST",
        headers: authedHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          name: "pdf",
          agents: ["codex", "claude"],
        }),
      });
      assert.equal(magpieAgentsResp.status, 200);

      const rollbackResp = await fetch(`${base}/api/workbench/rulebooks/rollback`, {
        method: "POST",
        headers: authedHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          sha: saved.commitSha,
          packId: "demo-pack",
        }),
      });
      assert.equal(rollbackResp.status, 200);

      const deleteResp = await fetch(`${base}/api/workbench/rulebooks/pack/delete`, {
        method: "POST",
        headers: authedHeaders,
        body: JSON.stringify({ environmentId: "env-local", id: "from-hindsight" }),
      });
      assert.equal(deleteResp.status, 200);
      const deleted = (await deleteResp.json()) as { deleted: boolean; id: string };
      assert.equal(deleted.deleted, true);
      assert.equal(deleted.id, "from-hindsight");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
