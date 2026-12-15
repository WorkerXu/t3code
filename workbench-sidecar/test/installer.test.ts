import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { SidecarError } from "../src/errors.ts";
import type { MagpieClient, SerialQueue } from "../src/magpie.ts";
import {
  Installer,
  PathLock,
  atomicReplaceDirectory,
  normalizeMagpieSource,
  removeBackup,
  resolveMagpieTargetAgents,
  resolvePathLockKey,
  safeSkillDirName,
} from "../src/skills/installer.ts";
import type { SkillPreview, SkillsShService } from "../src/skills/skills-sh.ts";
import type { MagpieLibrarySnapshot, TargetDescription } from "../src/skills/targets.ts";
import { buildTarGz, deferred } from "./helpers.ts";

const SHA = "a".repeat(40);

async function makeRoot(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), "workbench-installer-"));
}

function fakeSkills(
  options: {
    readonly preview?: Partial<SkillPreview>;
    readonly archive?: Buffer;
  } = {},
): SkillsShService {
  const preview: SkillPreview = {
    name: "pdf",
    source: "anthropics/skills",
    description: "Fills PDF forms.",
    contentPreview: "Read a PDF.",
    markdown: "# PDF\n\nRead a PDF.",
    frontmatter: [{ key: "name", value: "pdf" }],
    files: ["SKILL.md"],
    repoUrl: "https://github.com/anthropics/skills",
    commitSha: SHA,
    archiveUrl: `https://codeload.github.com/anthropics/skills/tar.gz/${SHA}`,
    skillPath: "pdf",
    ...options.preview,
  };
  return {
    preview: async () => preview,
    downloadArchive: async () =>
      options.archive ??
      buildTarGz([
        { path: `skills-${SHA}/pdf/SKILL.md`, data: "---\nname: pdf\n---\n# PDF\n" },
        { path: `skills-${SHA}/pdf/scripts/extract.py`, data: "print(1)\n" },
        { path: `skills-${SHA}/other/SKILL.md`, data: "other" },
      ]),
    resolveSkillPath: async () => preview.skillPath,
  } as unknown as SkillsShService;
}

interface MagpieCall {
  readonly path: string;
  readonly body: unknown;
}

function fakeMagpie(): { client: MagpieClient; calls: MagpieCall[] } {
  const calls: MagpieCall[] = [];
  const client = {
    call: async (callPath: string, body: unknown) => {
      calls.push({ path: callPath, body });
      if (callPath === "/api/library/skills/probe") {
        return {
          source: (body as { source?: string } | null)?.source ?? "anthropics/skills",
          kind: "github",
          candidates: [{ path: "pdf", name: "pdf", have: false }],
        };
      }
      return {};
    },
  } as unknown as MagpieClient;
  return { client, calls };
}

function target(agentSkillsDir: string, magpie: TargetDescription["magpie"]): TargetDescription {
  return {
    isLocal: true,
    driver: "codex",
    agentSkillsDir,
    magpie,
  };
}

function makeInstaller(input: {
  readonly target: TargetDescription;
  readonly magpie?: { client: MagpieClient; calls: MagpieCall[] };
  readonly library?: Readonly<Record<string, unknown>> | null;
  readonly readLibrary?: () => Promise<MagpieLibrarySnapshot>;
  readonly preview?: Partial<SkillPreview>;
}): { installer: Installer; magpie: { client: MagpieClient; calls: MagpieCall[] } } {
  const magpie = input.magpie ?? fakeMagpie();
  const installer = new Installer({
    skills: fakeSkills({ preview: input.preview }),
    magpie: magpie.client,
    magpieWrites: { run: (task: () => Promise<unknown>) => task() } as unknown as SerialQueue,
    readLibrary:
      input.readLibrary ??
      (async () =>
        input.library == null
          ? { kind: "missing" as const }
          : { kind: "ok" as const, library: input.library }),
    resolveTarget: async () => input.target,
  });
  return { installer, magpie };
}

test("installs a skill into the agent folder", async () => {
  const root = await makeRoot();
  try {
    const { installer } = makeInstaller({
      target: target(path.join(root, "skills"), { available: false }),
    });
    const result = await installer.install({
      environmentId: "env-local",
      instanceId: "codex",
      targetMode: "agent",
      source: "anthropics/skills",
      skillId: "pdf",
      commitSha: SHA,
      resolution: "ask",
    });
    assert.equal(result.status, "installed");
    assert.equal(result.skillName, "pdf");
    assert.equal(
      await fs.readFile(path.join(root, "skills/pdf/SKILL.md"), "utf8"),
      "---\nname: pdf\n---\n# PDF\n",
    );
    assert.equal(
      await fs.readFile(path.join(root, "skills/pdf/scripts/extract.py"), "utf8"),
      "print(1)\n",
    );
    await assert.rejects(() => fs.stat(path.join(root, "skills/other")));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("asks before replacing an existing agent skill", async () => {
  const root = await makeRoot();
  try {
    await fs.mkdir(path.join(root, "skills/pdf"), { recursive: true });
    const { installer } = makeInstaller({
      target: target(path.join(root, "skills"), { available: false }),
    });
    await assert.rejects(
      () =>
        installer.install({
          environmentId: "env-local",
          instanceId: "codex",
          targetMode: "agent",
          source: "anthropics/skills",
          skillId: "pdf",
          commitSha: SHA,
          resolution: "ask",
        }),
      (error: unknown) => error instanceof SidecarError && error.status === 409,
    );
    const conflict = await installer.checkConflict({
      environmentId: "env-local",
      instanceId: "codex",
      targetMode: "agent",
      source: "anthropics/skills",
      skillId: "pdf",
    });
    assert.equal(conflict.conflict, true);
    assert.equal(conflict.targetPath, path.join(root, "skills/pdf"));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("reuse leaves the existing agent skill untouched", async () => {
  const root = await makeRoot();
  try {
    await fs.mkdir(path.join(root, "skills/pdf"), { recursive: true });
    await fs.writeFile(path.join(root, "skills/pdf/SKILL.md"), "local", "utf8");
    const { installer } = makeInstaller({
      target: target(path.join(root, "skills"), { available: false }),
    });
    const result = await installer.install({
      environmentId: "env-local",
      instanceId: "codex",
      targetMode: "agent",
      source: "anthropics/skills",
      skillId: "pdf",
      commitSha: SHA,
      resolution: "reuse",
    });
    assert.equal(result.status, "reused");
    assert.equal(await fs.readFile(path.join(root, "skills/pdf/SKILL.md"), "utf8"), "local");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("overwrite replaces the folder and prunes stale files", async () => {
  const root = await makeRoot();
  try {
    await fs.mkdir(path.join(root, "skills/pdf"), { recursive: true });
    await fs.writeFile(path.join(root, "skills/pdf/stale.txt"), "old", "utf8");
    const { installer } = makeInstaller({
      target: target(path.join(root, "skills"), { available: false }),
    });
    const result = await installer.install({
      environmentId: "env-local",
      instanceId: "codex",
      targetMode: "agent",
      source: "anthropics/skills",
      skillId: "pdf",
      commitSha: SHA,
      resolution: "overwrite",
    });
    assert.equal(result.status, "overwritten");
    await assert.rejects(() => fs.stat(path.join(root, "skills/pdf/stale.txt")));
    const leftovers = (await fs.readdir(path.join(root, "skills"))).filter((name) =>
      name.startsWith(".workbench-"),
    );
    assert.deepEqual(leftovers, []);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("overwriting a linked skill never deletes the link target", async () => {
  const root = await makeRoot();
  try {
    const source = path.join(root, "library/pdf");
    await fs.mkdir(source, { recursive: true });
    await fs.writeFile(path.join(source, "SKILL.md"), "library copy", "utf8");
    const agentDir = path.join(root, "skills");
    await fs.mkdir(agentDir, { recursive: true });
    await fs.symlink(source, path.join(agentDir, "pdf"));

    const { installer } = makeInstaller({ target: target(agentDir, { available: false }) });
    await installer.install({
      environmentId: "env-local",
      instanceId: "codex",
      targetMode: "agent",
      source: "anthropics/skills",
      skillId: "pdf",
      commitSha: SHA,
      resolution: "overwrite",
    });
    assert.equal(await fs.readFile(path.join(source, "SKILL.md"), "utf8"), "library copy");
    const installed = await fs.lstat(path.join(agentDir, "pdf"));
    assert.equal(installed.isSymbolicLink(), false);
    assert.equal(installed.isDirectory(), true);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("removeBackup unlinks a symlink backup without touching its target", async () => {
  const root = await makeRoot();
  try {
    const source = path.join(root, "library/pdf");
    await fs.mkdir(source, { recursive: true });
    const backup = path.join(root, "agent/pdf.backup");
    await fs.mkdir(path.dirname(backup), { recursive: true });
    await fs.symlink(source, backup);
    await removeBackup(backup);
    await assert.rejects(() => fs.lstat(backup));
    assert.ok((await fs.stat(source)).isDirectory());
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("a failed swap restores the previous copy", async () => {
  const root = await makeRoot();
  try {
    const targetPath = path.join(root, "skills/pdf");
    await fs.mkdir(targetPath, { recursive: true });
    await fs.writeFile(path.join(targetPath, "SKILL.md"), "original", "utf8");
    let renames = 0;
    await assert.rejects(
      () =>
        atomicReplaceDirectory(
          targetPath,
          async (staged) => {
            await fs.mkdir(staged, { recursive: true });
            await fs.writeFile(path.join(staged, "SKILL.md"), "staged", "utf8");
          },
          {
            rename: async (from, to) => {
              renames += 1;
              if (renames === 2) throw new Error("disk full");
              await fs.rename(from, to);
            },
          },
        ),
      (error: unknown) => error instanceof SidecarError && error.code === "install_failed",
    );
    assert.equal(await fs.readFile(path.join(targetPath, "SKILL.md"), "utf8"), "original");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("rejects Magpie installs when the library is shared", async () => {
  const { installer } = makeInstaller({
    target: target("/tmp/unused", {
      available: true,
      sharedMode: true,
      agentId: "codex",
      libraryDir: "/tmp/library",
    }),
  });
  await assert.rejects(
    () =>
      installer.install({
        environmentId: "env-local",
        instanceId: "codex",
        targetMode: "magpie",
        source: "anthropics/skills",
        skillId: "pdf",
        commitSha: SHA,
        resolution: "ask",
      }),
    (error: unknown) => error instanceof SidecarError && error.code === "magpie_shared_mode",
  );
});

test("a fresh Magpie install only distributes to the selected agent", async () => {
  const { installer, magpie } = makeInstaller({
    target: target("/tmp/unused", {
      available: true,
      sharedMode: false,
      agentId: "codex",
      libraryDir: "/tmp/library",
      routerEnabled: false,
    }),
    library: { skills: [] },
  });
  const result = await installer.install({
    environmentId: "env-local",
    instanceId: "codex",
    targetMode: "magpie",
    source: "anthropics/skills",
    skillId: "pdf",
    commitSha: SHA,
    resolution: "ask",
  });
  assert.equal(result.status, "installed");
  assert.deepEqual(magpie.calls, [
    {
      path: "/api/library/skills/probe",
      body: { source: "anthropics/skills" },
    },
    {
      path: "/api/library/skills/install",
      body: { source: "anthropics/skills", paths: ["pdf"], agents: ["codex"] },
    },
  ]);
  // Magpie installs from the repository's HEAD, so it must not claim our pin.
  assert.equal(result.commitSha, null);
});

test("Magpie reuse keeps existing agents and adds the current one", async () => {
  const { installer, magpie } = makeInstaller({
    target: target("/tmp/unused", {
      available: true,
      sharedMode: false,
      agentId: "codex",
      libraryDir: "/tmp/library",
      routerEnabled: true,
    }),
    library: {
      skillRouter: true,
      skills: [
        {
          name: "pdf",
          source: { kind: "github", repo: "anthropics/skills", path: "pdf" },
          agents: ["claude", "agy"],
        },
      ],
    },
  });
  const result = await installer.install({
    environmentId: "env-local",
    instanceId: "codex",
    targetMode: "magpie",
    source: "anthropics/skills",
    skillId: "pdf",
    commitSha: SHA,
    resolution: "reuse",
  });
  assert.equal(result.status, "reused");
  assert.equal(result.commitSha, null);
  assert.deepEqual(magpie.calls[0], {
    path: "/api/library/skills/agents",
    body: { name: "pdf", agents: ["claude", "agy", "codex"] },
  });
  assert.deepEqual(magpie.calls[1], {
    path: "/api/library/skills/router-direct",
    body: { name: "pdf", on: true },
  });
});

test("Magpie overwrite refuses a skill that came from another source", async () => {
  const { installer, magpie } = makeInstaller({
    target: target("/tmp/unused", {
      available: true,
      sharedMode: false,
      agentId: "codex",
      libraryDir: "/tmp/library",
    }),
    library: {
      skillRouter: true,
      skills: [
        {
          name: "pdf",
          source: { kind: "github", repo: "someone-else/skills", path: "pdf" },
          agents: ["claude"],
        },
      ],
    },
  });
  await assert.rejects(
    () =>
      installer.install({
        environmentId: "env-local",
        instanceId: "codex",
        targetMode: "magpie",
        source: "anthropics/skills",
        skillId: "pdf",
        commitSha: SHA,
        resolution: "overwrite",
      }),
    (error: unknown) => error instanceof SidecarError && error.code === "overwrite_blocked",
  );
  assert.deepEqual(magpie.calls, []);

  const conflict = await installer.checkConflict({
    environmentId: "env-local",
    instanceId: "codex",
    targetMode: "magpie",
    source: "anthropics/skills",
    skillId: "pdf",
  });
  assert.equal(conflict.conflict, true);
  assert.equal(conflict.canOverwrite, false);
  assert.equal(conflict.sourceMatches, false);
  assert.ok(conflict.overwriteBlockedReason !== undefined);
});

test("Magpie overwrite from the same source updates, keeps agents, and enables the router", async () => {
  const { installer, magpie } = makeInstaller({
    target: target("/tmp/unused", {
      available: true,
      sharedMode: false,
      agentId: "codex",
      libraryDir: "/tmp/library",
      routerEnabled: true,
    }),
    library: {
      skillRouter: true,
      skills: [
        {
          name: "pdf",
          source: { kind: "github", repo: "https://GitHub.com/Anthropics/Skills.git", path: "pdf" },
          agents: ["claude"],
        },
      ],
    },
  });
  const result = await installer.install({
    environmentId: "env-local",
    instanceId: "codex",
    targetMode: "magpie",
    source: "anthropics/skills",
    skillId: "pdf",
    commitSha: SHA,
    resolution: "overwrite",
  });
  assert.equal(result.status, "overwritten");
  assert.equal(result.commitSha, null);
  assert.deepEqual(
    magpie.calls.map((call) => call.path),
    [
      "/api/library/skills/update",
      "/api/library/skills/agents",
      "/api/library/skills/router-direct",
    ],
  );
  assert.deepEqual(magpie.calls[0]?.body, { name: "pdf", replace: true });
  assert.deepEqual(magpie.calls[1]?.body, { name: "pdf", agents: ["claude", "codex"] });
});

test("Magpie installs reject an environment that is not local", async () => {
  const installer = new Installer({
    skills: fakeSkills(),
    magpie: fakeMagpie().client,
    magpieWrites: { run: (task: () => Promise<unknown>) => task() } as unknown as SerialQueue,
    readLibrary: async () => ({ kind: "missing" }),
    resolveTarget: async () => {
      throw new SidecarError("not_local_environment", "nope", 400);
    },
  });
  await assert.rejects(
    () =>
      installer.install({
        environmentId: "env-remote",
        instanceId: "codex",
        targetMode: "agent",
        source: "anthropics/skills",
        skillId: "pdf",
        commitSha: SHA,
        resolution: "ask",
      }),
    (error: unknown) => error instanceof SidecarError && error.status === 400,
  );
});

test("PathLock serializes work on the same target", async () => {
  const lock = new PathLock();
  const events: string[] = [];
  const firstStarted = deferred<void>();
  const releaseFirst = deferred<void>();
  const first = lock.run("/skills/pdf", async () => {
    events.push("first:start");
    firstStarted.resolve();
    await releaseFirst.promise;
    events.push("first:end");
  });
  await firstStarted.promise;
  const second = lock.run("/skills/pdf", async () => {
    events.push("second:start");
  });
  releaseFirst.resolve();
  await Promise.all([first, second]);
  assert.deepEqual(events, ["first:start", "first:end", "second:start"]);
});

test("safeSkillDirName keeps valid names and sanitizes the rest", () => {
  assert.equal(safeSkillDirName("pdf", "pdf"), "pdf");
  assert.equal(safeSkillDirName("PDF Helper", "pdf-helper"), "pdf-helper");
  assert.equal(safeSkillDirName("../evil", "nested/skill"), "skill");
});

const sharedMagpieTarget = target("/tmp/unused", {
  available: true,
  sharedMode: false,
  agentId: "codex",
  libraryDir: "/tmp/library",
  routerEnabled: true,
});

function magpieInstall(installer: Installer) {
  return installer.install({
    environmentId: "env-local",
    instanceId: "codex",
    targetMode: "magpie",
    source: "anthropics/skills",
    skillId: "pdf",
    commitSha: SHA,
    resolution: "ask",
  });
}

test("a shared-mode switch after targets aborts inside the write queue", async () => {
  const { installer, magpie } = makeInstaller({
    target: sharedMagpieTarget,
    readLibrary: async () => ({
      kind: "ok",
      library: { skills: [], sharedSkills: true, skillRouter: true },
    }),
  });
  await assert.rejects(
    () => magpieInstall(installer),
    (error: unknown) => error instanceof SidecarError && error.code === "magpie_shared_mode",
  );
  assert.deepEqual(magpie.calls, []);
});

test("a library read failure inside the write queue performs zero Magpie writes", async () => {
  const { installer, magpie } = makeInstaller({
    target: sharedMagpieTarget,
    readLibrary: async () => ({ kind: "invalid", message: "library.json is not JSON" }),
  });
  await assert.rejects(
    () => magpieInstall(installer),
    (error: unknown) => error instanceof SidecarError && error.code === "magpie_library_unreadable",
  );
  assert.deepEqual(magpie.calls, []);
});

test("a missing library inside the write queue performs zero Magpie writes", async () => {
  const { installer, magpie } = makeInstaller({
    target: sharedMagpieTarget,
    readLibrary: async () => ({ kind: "missing" }),
  });
  await assert.rejects(
    () => magpieInstall(installer),
    (error: unknown) =>
      error instanceof SidecarError && error.code === "magpie_library_unavailable",
  );
  assert.deepEqual(magpie.calls, []);
});

test("a double rename failure reports the preserved backup instead of a restore", async () => {
  const root = await makeRoot();
  try {
    const targetPath = path.join(root, "skills/pdf");
    await fs.mkdir(targetPath, { recursive: true });
    await fs.writeFile(path.join(targetPath, "SKILL.md"), "original", "utf8");
    let renames = 0;
    await assert.rejects(
      () =>
        atomicReplaceDirectory(
          targetPath,
          async (staged) => {
            await fs.mkdir(staged, { recursive: true });
            await fs.writeFile(path.join(staged, "SKILL.md"), "staged", "utf8");
          },
          {
            rename: async (from, to) => {
              renames += 1;
              if (renames >= 2) throw new Error("disk full");
              await fs.rename(from, to);
            },
          },
        ),
      (error: unknown) => {
        if (!(error instanceof SidecarError)) return false;
        assert.equal(error.code, "install_rollback_failed");
        assert.equal(error.details?.backupRetained, true);
        const backupPath = error.details?.backupPath;
        assert.equal(typeof backupPath, "string");
        return true;
      },
    );
    await assert.rejects(() => fs.lstat(targetPath));
    const backups = (await fs.readdir(path.join(root, "skills"))).filter((name) =>
      name.startsWith(".workbench-backup-"),
    );
    assert.equal(backups.length, 1);
    assert.equal(
      await fs.readFile(path.join(root, "skills", backups[0]!, "SKILL.md"), "utf8"),
      "original",
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("a symlinked parent folder shares one install lock key", async () => {
  const root = await makeRoot();
  try {
    const real = path.join(root, "real");
    const alias = path.join(root, "alias");
    await fs.mkdir(real, { recursive: true });
    await fs.symlink(real, alias);
    const first = await resolvePathLockKey(path.join(real, "pdf"));
    const second = await resolvePathLockKey(path.join(alias, "pdf"));
    assert.equal(first, second);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("rejects a staged SKILL.md that is a symlink and leaves the target untouched", async () => {
  const root = await makeRoot();
  try {
    const installer = new Installer({
      skills: fakeSkills({
        archive: buildTarGz([
          { path: `skills-${SHA}/pdf/SKILL.md`, type: "symlink", linkPath: "other.md" },
          { path: `skills-${SHA}/pdf/other.md`, data: "not the manifest" },
        ]),
      }),
      magpie: fakeMagpie().client,
      magpieWrites: { run: (task: () => Promise<unknown>) => task() } as unknown as SerialQueue,
      readLibrary: async () => ({ kind: "missing" }),
      resolveTarget: async () => target(path.join(root, "skills"), { available: false }),
    });
    await assert.rejects(
      () =>
        installer.install({
          environmentId: "env-local",
          instanceId: "codex",
          targetMode: "agent",
          source: "anthropics/skills",
          skillId: "pdf",
          commitSha: SHA,
          resolution: "ask",
        }),
      (error: unknown) => error instanceof SidecarError && error.code === "skill_manifest_invalid",
    );
    await assert.rejects(() => fs.lstat(path.join(root, "skills/pdf")));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("installs a single-skill repository whose SKILL.md is at the root", async () => {
  const root = await makeRoot();
  try {
    const installer = new Installer({
      skills: fakeSkills({
        preview: { name: "root-skill", skillPath: "" },
        archive: buildTarGz([
          { path: `repo-${SHA}/SKILL.md`, data: "# Root skill\n" },
          { path: `repo-${SHA}/scripts/run.sh`, data: "echo hi\n", mode: 0o755 },
        ]),
      }),
      magpie: fakeMagpie().client,
      magpieWrites: { run: (task: () => Promise<unknown>) => task() } as unknown as SerialQueue,
      readLibrary: async () => ({ kind: "missing" }),
      resolveTarget: async () => target(path.join(root, "skills"), { available: false }),
    });
    const result = await installer.install({
      environmentId: "env-local",
      instanceId: "codex",
      targetMode: "agent",
      source: "anthropics/skills",
      skillId: "root-skill",
      commitSha: SHA,
      resolution: "ask",
    });
    assert.equal(result.status, "installed");
    assert.equal(
      await fs.readFile(path.join(root, "skills/root-skill/SKILL.md"), "utf8"),
      "# Root skill\n",
    );
    assert.equal(
      await fs.readFile(path.join(root, "skills/root-skill/scripts/run.sh"), "utf8"),
      "echo hi\n",
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("Magpie source comparison lowercases owner/repo but keeps subpath case", () => {
  assert.equal(
    normalizeMagpieSource({
      repo: "https://GitHub.com/Anthropics/Skills.git",
      skillPath: "Plugins/PDF",
      fallbackName: "pdf",
    }),
    "anthropics/skills#Plugins/PDF",
  );
  assert.notEqual(
    normalizeMagpieSource({
      repo: "anthropics/skills",
      skillPath: "plugins/pdf",
      fallbackName: "pdf",
    }),
    normalizeMagpieSource({
      repo: "anthropics/skills",
      skillPath: "Plugins/PDF",
      fallbackName: "pdf",
    }),
  );
});

test("manualOnly: true atomically configures SKILL.md and agents/openai.yaml on agent install and overwrite", async () => {
  const root = await makeRoot();
  try {
    const { installer } = makeInstaller({
      target: target(path.join(root, "skills"), { available: false }),
    });
    const installed = await installer.install({
      environmentId: "env-local",
      instanceId: "codex",
      targetMode: "agent",
      source: "anthropics/skills",
      skillId: "pdf",
      commitSha: SHA,
      resolution: "ask",
      manualOnly: true,
    });
    assert.equal(installed.status, "installed");
    assert.equal(installed.manualOnly, true);
    const skillMd = await fs.readFile(path.join(root, "skills/pdf/SKILL.md"), "utf8");
    const openaiYaml = await fs.readFile(path.join(root, "skills/pdf/agents/openai.yaml"), "utf8");
    assert.match(skillMd, /^disable-model-invocation: true$/mu);
    assert.match(openaiYaml, /policy:\n  allow_implicit_invocation: false/u);

    // Overwrite preserves manualOnly config cleanly too.
    const overwritten = await installer.install({
      environmentId: "env-local",
      instanceId: "codex",
      targetMode: "agent",
      source: "anthropics/skills",
      skillId: "pdf",
      commitSha: SHA,
      resolution: "overwrite",
      manualOnly: true,
    });
    assert.equal(overwritten.status, "overwritten");
    assert.equal(overwritten.manualOnly, true);
    assert.match(
      await fs.readFile(path.join(root, "skills/pdf/agents/openai.yaml"), "utf8"),
      /allow_implicit_invocation: false/u,
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("manualOnly: true on agent reuse updates realpath target without breaking symlinks and rejects escaping links", async () => {
  const root = await makeRoot();
  const outside = await makeRoot();
  try {
    const libraryDir = path.join(root, "library");
    const realSkill = path.join(libraryDir, "skills/pdf");
    const agentDir = path.join(root, "skills");
    await fs.mkdir(realSkill, { recursive: true });
    await fs.mkdir(agentDir, { recursive: true });
    await fs.writeFile(path.join(realSkill, "SKILL.md"), "---\nname: pdf\n---\n# PDF\n", "utf8");
    await fs.symlink(realSkill, path.join(agentDir, "pdf"));

    const { installer } = makeInstaller({
      target: target(agentDir, {
        available: true,
        sharedMode: false,
        agentId: "codex",
        libraryDir,
      }),
    });
    const reused = await installer.install({
      environmentId: "env-local",
      instanceId: "codex",
      targetMode: "agent",
      source: "anthropics/skills",
      skillId: "pdf",
      commitSha: SHA,
      resolution: "reuse",
      manualOnly: true,
    });
    assert.equal(reused.status, "reused");
    assert.equal(reused.manualOnly, true);
    assert.equal((await fs.lstat(path.join(agentDir, "pdf"))).isSymbolicLink(), true);
    assert.match(
      await fs.readFile(path.join(realSkill, "SKILL.md"), "utf8"),
      /disable-model-invocation: true/u,
    );
    assert.match(
      await fs.readFile(path.join(realSkill, "agents/openai.yaml"), "utf8"),
      /allow_implicit_invocation: false/u,
    );

    // Symlink escaping allowed roots must be rejected.
    const evilTarget = path.join(outside, "evil-pdf");
    await fs.mkdir(evilTarget, { recursive: true });
    await fs.writeFile(path.join(evilTarget, "SKILL.md"), "---\nname: pdf\n---\n", "utf8");
    await fs.unlink(path.join(agentDir, "pdf"));
    await fs.symlink(evilTarget, path.join(agentDir, "pdf"));

    await assert.rejects(
      () =>
        installer.install({
          environmentId: "env-local",
          instanceId: "codex",
          targetMode: "agent",
          source: "anthropics/skills",
          skillId: "pdf",
          commitSha: SHA,
          resolution: "reuse",
          manualOnly: true,
        }),
      (error: unknown) => error instanceof SidecarError && error.code === "forbidden_path",
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(outside, { recursive: true, force: true });
  }
});

test("manualOnly: true applies manual-only config after Magpie install, overwrite, and reuse", async () => {
  const root = await makeRoot();
  try {
    const libraryDir = path.join(root, "magpie-library");
    const skillDir = path.join(libraryDir, "skills/pdf");
    const calls: MagpieCall[] = [];
    const client = {
      call: async (callPath: string, body: unknown) => {
        calls.push({ path: callPath, body });
        if (callPath === "/api/library/skills/probe") {
          return {
            source: "anthropics/skills",
            kind: "github",
            candidates: [{ path: "pdf", name: "pdf", have: false }],
          };
        }
        if (
          callPath === "/api/library/skills/install" ||
          callPath === "/api/library/skills/update"
        ) {
          await fs.mkdir(skillDir, { recursive: true });
          await fs.writeFile(
            path.join(skillDir, "SKILL.md"),
            "---\nname: pdf\ndescription: PDF helper\n---\n# PDF\n",
            "utf8",
          );
        }
        return {};
      },
    } as unknown as MagpieClient;

    // 1. Fresh Magpie install
    const fresh = makeInstaller({
      target: target(path.join(root, "agent-skills"), {
        available: true,
        sharedMode: false,
        agentId: "codex",
        libraryDir,
        routerEnabled: false,
      }),
      magpie: { client, calls },
      library: { dir: libraryDir, skills: [] },
    });
    const installed = await fresh.installer.install({
      environmentId: "env-local",
      instanceId: "codex",
      targetMode: "magpie",
      source: "anthropics/skills",
      skillId: "pdf",
      commitSha: SHA,
      resolution: "ask",
      manualOnly: true,
    });
    assert.equal(installed.status, "installed");
    assert.equal(installed.manualOnly, true);
    assert.match(
      await fs.readFile(path.join(skillDir, "SKILL.md"), "utf8"),
      /disable-model-invocation: true/u,
    );
    assert.match(
      await fs.readFile(path.join(skillDir, "agents/openai.yaml"), "utf8"),
      /allow_implicit_invocation: false/u,
    );

    // 2. Magpie reuse (reset skillDir without manual config first to verify reuse backfills it)
    await fs.rm(path.join(skillDir, "agents"), { recursive: true, force: true });
    await fs.writeFile(path.join(skillDir, "SKILL.md"), "---\nname: pdf\n---\n# Local\n", "utf8");
    const existingLib = {
      dir: libraryDir,
      skills: [
        {
          name: "pdf",
          source: { kind: "github", repo: "anthropics/skills", path: "pdf" },
          agents: ["claude"],
        },
      ],
    };
    const reuser = makeInstaller({
      target: target(path.join(root, "agent-skills"), {
        available: true,
        sharedMode: false,
        agentId: "codex",
        libraryDir,
        routerEnabled: false,
      }),
      magpie: { client, calls },
      library: existingLib,
    });
    const reused = await reuser.installer.install({
      environmentId: "env-local",
      instanceId: "codex",
      targetMode: "magpie",
      source: "anthropics/skills",
      skillId: "pdf",
      commitSha: SHA,
      resolution: "reuse",
      manualOnly: true,
    });
    assert.equal(reused.status, "reused");
    assert.equal(reused.manualOnly, true);
    assert.match(
      await fs.readFile(path.join(skillDir, "SKILL.md"), "utf8"),
      /disable-model-invocation: true/u,
    );
    assert.match(
      await fs.readFile(path.join(skillDir, "agents/openai.yaml"), "utf8"),
      /allow_implicit_invocation: false/u,
    );

    // 3. Magpie overwrite
    await fs.rm(path.join(skillDir, "agents"), { recursive: true, force: true });
    const overwritten = await reuser.installer.install({
      environmentId: "env-local",
      instanceId: "codex",
      targetMode: "magpie",
      source: "anthropics/skills",
      skillId: "pdf",
      commitSha: SHA,
      resolution: "overwrite",
      manualOnly: true,
    });
    assert.equal(overwritten.status, "overwritten");
    assert.equal(overwritten.manualOnly, true);
    assert.match(
      await fs.readFile(path.join(skillDir, "agents/openai.yaml"), "utf8"),
      /allow_implicit_invocation: false/u,
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("Magpie install probes Magpie first and installs using Magpie's authoritative path", async () => {
  const calls: MagpieCall[] = [];
  const client = {
    call: async (callPath: string, body: unknown) => {
      calls.push({ path: callPath, body });
      if (callPath === "/api/library/skills/probe") {
        return {
          source: "pbakaus/impeccable",
          kind: "github",
          candidates: [
            { path: "cursor-plugin/skills/impeccable", name: "impeccable", have: false },
          ],
        };
      }
      return { result: { installed: ["impeccable"] } };
    },
  } as unknown as MagpieClient;

  const { installer } = makeInstaller({
    target: target("/tmp/unused", {
      available: true,
      sharedMode: false,
      agentId: "agy",
      libraryDir: "/tmp/library",
      routerEnabled: false,
    }),
    magpie: { client, calls },
    library: { skills: [] },
    preview: {
      name: "impeccable",
      source: "pbakaus/impeccable",
      skillPath: ".agent/skills/impeccable",
    },
  });

  const result = await installer.install({
    environmentId: "env-local",
    instanceId: "agy",
    targetMode: "magpie",
    source: "pbakaus/impeccable",
    skillId: "impeccable",
    commitSha: SHA,
    resolution: "ask",
  });

  assert.equal(result.status, "installed");
  assert.equal(result.skillName, "impeccable");
  assert.deepEqual(calls, [
    {
      path: "/api/library/skills/probe",
      body: { source: "pbakaus/impeccable" },
    },
    {
      path: "/api/library/skills/install",
      body: {
        source: "pbakaus/impeccable",
        paths: ["cursor-plugin/skills/impeccable"],
        agents: ["agy"],
      },
    },
  ]);
});

test("Magpie install fails without calling install when probe finds no matching candidate", async () => {
  const calls: MagpieCall[] = [];
  const client = {
    call: async (callPath: string, body: unknown) => {
      calls.push({ path: callPath, body });
      if (callPath === "/api/library/skills/probe") {
        return { source: "acme/dot-only", kind: "github", candidates: [] };
      }
      return {};
    },
  } as unknown as MagpieClient;

  const { installer } = makeInstaller({
    target: target("/tmp/unused", {
      available: true,
      sharedMode: false,
      agentId: "agy",
      libraryDir: "/tmp/library",
      routerEnabled: false,
    }),
    magpie: { client, calls },
    library: { skills: [] },
    preview: {
      name: "helper",
      source: "acme/dot-only",
      skillPath: ".agents/skills/helper",
    },
  });

  await assert.rejects(
    () =>
      installer.install({
        environmentId: "env-local",
        instanceId: "agy",
        targetMode: "magpie",
        source: "acme/dot-only",
        skillId: "helper",
        commitSha: SHA,
        resolution: "ask",
      }),
    (error: unknown) =>
      error instanceof SidecarError &&
      error.code === "magpie_skill_not_found" &&
      error.status === 422,
  );
  assert.deepEqual(calls, [
    {
      path: "/api/library/skills/probe",
      body: { source: "acme/dot-only" },
    },
  ]);
});

test("Magpie conflict check and overwrite match via Magpie probe when preview path differs within same repo", async () => {
  const calls: MagpieCall[] = [];
  const client = {
    call: async (callPath: string, body: unknown) => {
      calls.push({ path: callPath, body });
      if (callPath === "/api/library/skills/probe") {
        return {
          source: "pbakaus/impeccable",
          kind: "github",
          candidates: [{ path: "cursor-plugin/skills/impeccable", name: "impeccable", have: true }],
        };
      }
      return { result: { changed: ["agy"] } };
    },
  } as unknown as MagpieClient;

  const { installer } = makeInstaller({
    target: target("/tmp/unused", {
      available: true,
      sharedMode: false,
      agentId: "agy",
      libraryDir: "/tmp/library",
      routerEnabled: false,
    }),
    magpie: { client, calls },
    library: {
      skills: [
        {
          name: "impeccable",
          source: {
            kind: "github",
            repo: "pbakaus/impeccable",
            path: "cursor-plugin/skills/impeccable",
          },
          agents: ["claude"],
        },
      ],
    },
    preview: {
      name: "impeccable",
      source: "pbakaus/impeccable",
      skillPath: "plugin/skills/impeccable",
    },
  });

  const conflict = await installer.checkConflict({
    environmentId: "env-local",
    instanceId: "agy",
    targetMode: "magpie",
    source: "pbakaus/impeccable",
    skillId: "impeccable",
  });
  assert.equal(conflict.conflict, true);
  assert.equal(conflict.sourceMatches, true);
  assert.equal(conflict.canOverwrite, true);

  const overwritten = await installer.install({
    environmentId: "env-local",
    instanceId: "agy",
    targetMode: "magpie",
    source: "pbakaus/impeccable",
    skillId: "impeccable",
    commitSha: SHA,
    resolution: "overwrite",
  });
  assert.equal(overwritten.status, "overwritten");
  assert.deepEqual(
    calls.map((call) => call.path),
    [
      "/api/library/skills/probe",
      "/api/library/skills/probe",
      "/api/library/skills/update",
      "/api/library/skills/agents",
    ],
  );
});

test("Magpie fresh install syncs all enabled supported agents from instructions.agents", async () => {
  const { installer, magpie } = makeInstaller({
    target: target("/tmp/unused", {
      available: true,
      sharedMode: false,
      agentId: "codex",
      libraryDir: "/tmp/library",
      routerEnabled: false,
    }),
    library: {
      instructions: {
        agents: ["codex", "agy", "cursor", 42, null, "claude", "agy"],
      },
      skills: [],
    },
  });

  const result = await installer.install({
    environmentId: "env-local",
    instanceId: "codex",
    targetMode: "magpie",
    source: "anthropics/skills",
    skillId: "pdf",
    commitSha: SHA,
    resolution: "ask",
  });

  assert.equal(result.status, "installed");
  assert.deepEqual(magpie.calls, [
    {
      path: "/api/library/skills/probe",
      body: { source: "anthropics/skills" },
    },
    {
      path: "/api/library/skills/install",
      body: {
        source: "anthropics/skills",
        paths: ["pdf"],
        agents: ["agy", "claude", "codex"],
      },
    },
  ]);
});

test("Magpie fresh install supports live instruction agent objects and falls back to [agentId] when empty", async () => {
  const liveRun = makeInstaller({
    target: target("/tmp/unused", {
      available: true,
      sharedMode: false,
      agentId: "codex",
      libraryDir: "/tmp/library",
      routerEnabled: false,
    }),
    library: {
      instructions: {
        agents: [
          { agent: "agy", on: true },
          { agent: "claude", on: true },
          { agent: "codex", on: false },
          { agent: "cursor", on: true },
        ],
      },
      skills: [],
    },
  });
  await liveRun.installer.install({
    environmentId: "env-local",
    instanceId: "codex",
    targetMode: "magpie",
    source: "anthropics/skills",
    skillId: "pdf",
    commitSha: SHA,
    resolution: "ask",
  });
  assert.deepEqual(liveRun.magpie.calls[1], {
    path: "/api/library/skills/install",
    body: {
      source: "anthropics/skills",
      paths: ["pdf"],
      agents: ["agy", "claude", "codex"],
    },
  });

  const fallbackRun = makeInstaller({
    target: target("/tmp/unused", {
      available: true,
      sharedMode: false,
      agentId: "agy",
      libraryDir: "/tmp/library",
      routerEnabled: false,
    }),
    library: {
      instructions: { agents: ["cursor", null, 123] },
      skills: [],
    },
  });
  await fallbackRun.installer.install({
    environmentId: "env-local",
    instanceId: "antigravity",
    targetMode: "magpie",
    source: "anthropics/skills",
    skillId: "pdf",
    commitSha: SHA,
    resolution: "ask",
  });
  assert.deepEqual(fallbackRun.magpie.calls[1], {
    path: "/api/library/skills/install",
    body: {
      source: "anthropics/skills",
      paths: ["pdf"],
      agents: ["agy"],
    },
  });
});

test("Magpie reuse and overwrite merge enabled agents while preserving externally bound agents", async () => {
  const sharedLibrary = {
    skillRouter: false,
    instructions: {
      agents: ["agy", "claude", "codex"],
    },
    skills: [
      {
        name: "pdf",
        source: { kind: "github", repo: "anthropics/skills", path: "pdf" },
        agents: ["cursor", "claude", "windsurf"],
      },
    ],
  };

  const reuseRun = makeInstaller({
    target: target("/tmp/unused", {
      available: true,
      sharedMode: false,
      agentId: "codex",
      libraryDir: "/tmp/library",
      routerEnabled: false,
    }),
    library: sharedLibrary,
  });
  const reused = await reuseRun.installer.install({
    environmentId: "env-local",
    instanceId: "codex",
    targetMode: "magpie",
    source: "anthropics/skills",
    skillId: "pdf",
    commitSha: SHA,
    resolution: "reuse",
  });
  assert.equal(reused.status, "reused");
  assert.deepEqual(reuseRun.magpie.calls, [
    {
      path: "/api/library/skills/agents",
      body: {
        name: "pdf",
        agents: ["cursor", "claude", "windsurf", "agy", "codex"],
      },
    },
  ]);

  const overwriteRun = makeInstaller({
    target: target("/tmp/unused", {
      available: true,
      sharedMode: false,
      agentId: "agy",
      libraryDir: "/tmp/library",
      routerEnabled: false,
    }),
    library: sharedLibrary,
  });
  const overwritten = await overwriteRun.installer.install({
    environmentId: "env-local",
    instanceId: "antigravity",
    targetMode: "magpie",
    source: "anthropics/skills",
    skillId: "pdf",
    commitSha: SHA,
    resolution: "overwrite",
  });
  assert.equal(overwritten.status, "overwritten");
  assert.deepEqual(overwriteRun.magpie.calls, [
    {
      path: "/api/library/skills/update",
      body: { name: "pdf", replace: true },
    },
    {
      path: "/api/library/skills/agents",
      body: {
        name: "pdf",
        agents: ["cursor", "claude", "windsurf", "agy", "codex"],
      },
    },
  ]);
});

test("resolveMagpieTargetAgents deduplicates and keeps deterministic ordering", () => {
  assert.deepEqual(
    resolveMagpieTargetAgents({
      agentId: "codex",
      library: {},
    }),
    ["codex"],
  );
  assert.deepEqual(
    resolveMagpieTargetAgents({
      existingAgents: ["windsurf", "claude", "windsurf"],
      agentId: "codex",
      library: { instructions: { agents: ["codex", "agy", "claude"] } },
    }),
    ["windsurf", "claude", "agy", "codex"],
  );
});
