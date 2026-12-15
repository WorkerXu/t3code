import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { SidecarError } from "../src/errors.ts";
import {
  detectMagpie,
  describeTargets,
  readMagpieEnabledAgents,
  readMagpieLibrarySnapshot,
  readDriver,
  readProviderInstance,
  resolveAgentSkillsDir,
} from "../src/skills/targets.ts";

const HOME = "/home/tester";

test("resolves Antigravity's global skills folder from the home directory", () => {
  assert.equal(
    resolveAgentSkillsDir({
      driver: "antigravity",
      instance: { driver: "antigravity", config: { homePath: "/ignored" } },
      homeDir: HOME,
      processEnv: {},
    }),
    "/home/tester/.gemini/config/skills",
  );
});

test("resolves Codex's skills folder from config, instance env, process env, and the default", () => {
  const base = { driver: "codex" as const, homeDir: HOME };
  assert.equal(
    resolveAgentSkillsDir({
      ...base,
      instance: { driver: "codex", config: { homePath: "/custom/codex" } },
      processEnv: {},
    }),
    "/custom/codex/skills",
  );
  assert.equal(
    resolveAgentSkillsDir({
      ...base,
      instance: {
        driver: "codex",
        environment: [{ name: "CODEX_HOME", value: "/instance/codex", sensitive: false }],
      },
      processEnv: {},
    }),
    "/instance/codex/skills",
  );
  assert.equal(
    resolveAgentSkillsDir({
      ...base,
      instance: { driver: "codex" },
      processEnv: { CODEX_HOME: "/process/codex" },
    }),
    "/process/codex/skills",
  );
  assert.equal(
    resolveAgentSkillsDir({
      ...base,
      instance: { driver: "codex" },
      processEnv: {},
    }),
    "/home/tester/.codex/skills",
  );
  assert.equal(
    resolveAgentSkillsDir({
      ...base,
      instance: { driver: "codex", config: { homePath: "~/codex-home" } },
      processEnv: {},
    }),
    "/home/tester/codex-home/skills",
  );
});

test("resolves Claude Code's skills folder from the same sources", () => {
  const base = { driver: "claudeAgent" as const, homeDir: HOME };
  assert.equal(
    resolveAgentSkillsDir({
      ...base,
      instance: { driver: "claudeAgent", config: { homePath: "/custom/claude" } },
      processEnv: {},
    }),
    "/custom/claude/skills",
  );
  assert.equal(
    resolveAgentSkillsDir({
      ...base,
      instance: { driver: "claudeAgent" },
      processEnv: { CLAUDE_CONFIG_DIR: "/process/claude" },
    }),
    "/process/claude/skills",
  );
  assert.equal(
    resolveAgentSkillsDir({ ...base, instance: { driver: "claudeAgent" }, processEnv: {} }),
    "/home/tester/.claude/skills",
  );
});

test("rejects a non-string homePath instead of falling back to the default folder", () => {
  for (const driver of ["codex", "claudeAgent"] as const) {
    assert.throws(
      () =>
        resolveAgentSkillsDir({
          driver,
          instance: { driver, config: { homePath: 42 } },
          homeDir: HOME,
          processEnv: {},
        }),
      (error: unknown) =>
        error instanceof SidecarError && error.code === "settings_invalid" && error.status === 400,
    );
  }
});

test("rejects a non-string provider environment value instead of ignoring it", () => {
  assert.throws(
    () =>
      resolveAgentSkillsDir({
        driver: "codex",
        instance: { driver: "codex", environment: [{ name: "CODEX_HOME", value: 42 }] },
        homeDir: HOME,
        processEnv: {},
      }),
    (error: unknown) =>
      error instanceof SidecarError && error.code === "settings_invalid" && error.status === 400,
  );
  assert.throws(
    () =>
      resolveAgentSkillsDir({
        driver: "claudeAgent",
        instance: {
          driver: "claudeAgent",
          environment: [{ name: "CLAUDE_CONFIG_DIR", value: ["nope"] }],
        },
        homeDir: HOME,
        processEnv: {},
      }),
    (error: unknown) =>
      error instanceof SidecarError && error.code === "settings_invalid" && error.status === 400,
  );
});

test("rejects an explicit null homePath or provider environment value", () => {
  for (const driver of ["codex", "claudeAgent"] as const) {
    assert.throws(
      () =>
        resolveAgentSkillsDir({
          driver,
          instance: { driver, config: { homePath: null } },
          homeDir: HOME,
          processEnv: {},
        }),
      (error: unknown) =>
        error instanceof SidecarError && error.code === "settings_invalid" && error.status === 400,
    );
  }
  assert.throws(
    () =>
      resolveAgentSkillsDir({
        driver: "codex",
        instance: { driver: "codex", environment: [{ name: "CODEX_HOME", value: null }] },
        homeDir: HOME,
        processEnv: {},
      }),
    (error: unknown) =>
      error instanceof SidecarError && error.code === "settings_invalid" && error.status === 400,
  );
  assert.throws(
    () =>
      resolveAgentSkillsDir({
        driver: "claudeAgent",
        instance: {
          driver: "claudeAgent",
          environment: [{ name: "CLAUDE_CONFIG_DIR", value: null }],
        },
        homeDir: HOME,
        processEnv: {},
      }),
    (error: unknown) =>
      error instanceof SidecarError && error.code === "settings_invalid" && error.status === 400,
  );
});

test("ignores empty environment variables", () => {
  assert.equal(
    resolveAgentSkillsDir({
      driver: "codex",
      instance: { driver: "codex" },
      homeDir: HOME,
      processEnv: { CODEX_HOME: "  " },
    }),
    "/home/tester/.codex/skills",
  );
});

test("rejects unsupported drivers", () => {
  assert.throws(
    () => readDriver({ driver: "opencode" }),
    (error: unknown) => error instanceof SidecarError && error.code === "unsupported_driver",
  );
  assert.equal(readDriver({ driver: "antigravity" }), "antigravity");
});

test("readProviderInstance hydrates the three built-in default instances", () => {
  for (const id of ["antigravity", "codex", "claudeAgent"]) {
    assert.deepEqual(readProviderInstance({}, id), { driver: id, enabled: true });
    assert.deepEqual(readProviderInstance({ providerInstances: {} }, id), {
      driver: id,
      enabled: true,
    });
  }
  assert.equal(
    readProviderInstance({ providerInstances: { "codex-work": { driver: "codex" } } }, "codex-work")
      .driver,
    "codex",
  );
});

test("readProviderInstance still reports unknown custom instances", () => {
  assert.throws(
    () => readProviderInstance({ providerInstances: {} }, "codex-work"),
    (error: unknown) => error instanceof SidecarError && error.status === 404,
  );
  assert.throws(
    () => readProviderInstance({}, "someone-elses-agent"),
    (error: unknown) => error instanceof SidecarError && error.code === "instance_not_found",
  );
});

test("readDriver rejects a configured disallowed driver", () => {
  const instance = readProviderInstance(
    { providerInstances: { "registry-agent": { driver: "acpRegistry" } } },
    "registry-agent",
  );
  assert.throws(
    () => readDriver(instance),
    (error: unknown) => error instanceof SidecarError && error.code === "unsupported_driver",
  );
});

test("an explicit relative home path is refused instead of guessed", () => {
  assert.throws(
    () =>
      resolveAgentSkillsDir({
        driver: "codex",
        instance: { driver: "codex", config: { homePath: "relative/codex" } },
        homeDir: HOME,
        processEnv: {},
      }),
    (error: unknown) => error instanceof SidecarError && error.code === "target_invalid",
  );
  assert.throws(
    () =>
      resolveAgentSkillsDir({
        driver: "claudeAgent",
        instance: { driver: "claudeAgent" },
        homeDir: HOME,
        processEnv: { CLAUDE_CONFIG_DIR: "../claude" },
      }),
    (error: unknown) => error instanceof SidecarError && error.code === "target_invalid",
  );
});

async function makeStateDir(settings: unknown): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "workbench-state-"));
  await fs.writeFile(path.join(dir, "settings.json"), JSON.stringify(settings), "utf8");
  return dir;
}

test("describeTargets resolves the instance driver and Magpie state", async () => {
  const stateDir = await makeStateDir({
    providerInstances: {
      "codex-personal": { driver: "codex", enabled: true, config: { homePath: "/codex" } },
    },
  });
  const configDir = await fs.mkdtemp(path.join(os.tmpdir(), "workbench-magpie-"));
  const libraryDir = path.join(configDir, "library");
  await fs.writeFile(
    path.join(configDir, "library.json"),
    JSON.stringify({ skills: [], sharedSkills: true, skillRouter: true }),
    "utf8",
  );
  try {
    const target = await describeTargets({
      environmentId: "env-local",
      instanceId: "codex-personal",
      localEnvironmentId: "env-local",
      stateDir,
      homeDir: HOME,
      magpieConfigDir: configDir,
      magpieLibraryDir: libraryDir,
      processEnv: {},
      allowMagpie: true,
    });
    assert.equal(target.driver, "codex");
    assert.equal(target.agentSkillsDir, "/codex/skills");
    assert.equal(target.magpie.available, true);
    assert.equal(target.magpie.sharedMode, true);
    assert.equal(target.magpie.routerEnabled, true);
    assert.equal(target.magpie.agentId, "codex");
    assert.equal(target.magpie.libraryDir, libraryDir);
  } finally {
    await fs.rm(stateDir, { recursive: true, force: true });
    await fs.rm(configDir, { recursive: true, force: true });
  }
});

test("describeTargets rejects other environments", async () => {
  await assert.rejects(
    () =>
      describeTargets({
        environmentId: "env-remote",
        instanceId: "codex",
        localEnvironmentId: "env-local",
        stateDir: "/nonexistent",
        homeDir: HOME,
        magpieConfigDir: "/nonexistent",
        magpieLibraryDir: "/nonexistent",
        processEnv: {},
        allowMagpie: false,
      }),
    (error: unknown) => error instanceof SidecarError && error.code === "not_local_environment",
  );
});

test("detectMagpie marks a missing library as unavailable", async () => {
  const status = await detectMagpie({
    configDir: path.join(os.tmpdir(), "workbench-magpie-missing"),
    libraryDir: path.join(os.tmpdir(), "workbench-magpie-missing"),
    driver: "antigravity",
    processEnv: {},
  });
  assert.equal(status.available, false);
  assert.ok(status.disabledReason !== undefined);
});

test("detectMagpie honours MAGPIE_DISABLED", async () => {
  const status = await detectMagpie({
    configDir: "/tmp",
    libraryDir: "/tmp",
    driver: "codex",
    processEnv: { MAGPIE_DISABLED: "1" },
  });
  assert.equal(status.available, false);
});

test("the standard sibling library.json layout is detected by default", async () => {
  const configDir = await fs.mkdtemp(path.join(os.tmpdir(), "workbench-magpie-config-"));
  const libraryDir = path.join(configDir, "library");
  await fs.mkdir(path.join(libraryDir, "skills"), { recursive: true });
  await fs.writeFile(
    path.join(configDir, "library.json"),
    JSON.stringify({ skills: [{ name: "pdf" }], sharedSkills: false, skillRouter: false }),
    "utf8",
  );
  try {
    const status = await detectMagpie({
      configDir,
      libraryDir,
      driver: "claudeAgent",
      processEnv: {},
    });
    assert.equal(status.available, true);
    assert.equal(status.libraryDir, libraryDir);
    assert.equal(status.sharedMode, false);
    assert.equal(status.agentId, "claude");
  } finally {
    await fs.rm(configDir, { recursive: true, force: true });
  }
});

test("the legacy nested library.json still works for older installs", async () => {
  const configDir = await fs.mkdtemp(path.join(os.tmpdir(), "workbench-magpie-legacy-"));
  const libraryDir = path.join(configDir, "library");
  await fs.mkdir(libraryDir, { recursive: true });
  await fs.writeFile(path.join(libraryDir, "library.json"), JSON.stringify({ skills: [] }), "utf8");
  try {
    const status = await detectMagpie({ configDir, libraryDir, driver: "codex", processEnv: {} });
    assert.equal(status.available, true);
  } finally {
    await fs.rm(configDir, { recursive: true, force: true });
  }
});

test("an unreadable library file is reported instead of treated as missing", async () => {
  const configDir = await fs.mkdtemp(path.join(os.tmpdir(), "workbench-magpie-broken-"));
  await fs.writeFile(path.join(configDir, "library.json"), "{ not json", "utf8");
  try {
    const snapshot = await readMagpieLibrarySnapshot({
      configDir,
      libraryDir: path.join(configDir, "library"),
    });
    assert.equal(snapshot.kind, "invalid");
    const status = await detectMagpie({
      configDir,
      libraryDir: path.join(configDir, "library"),
      driver: "codex",
      processEnv: {},
    });
    assert.equal(status.available, false);
    assert.match(status.disabledReason ?? "", /not JSON/u);
  } finally {
    await fs.rm(configDir, { recursive: true, force: true });
  }
});

test("readMagpieEnabledAgents filters, deduplicates, and stably sorts disk and live instruction agents", () => {
  assert.deepEqual(
    readMagpieEnabledAgents({
      instructions: {
        agents: ["codex", "agy", 42, null, "cursor", "claude", "agy"],
      },
    }),
    ["agy", "claude", "codex"],
  );
  assert.deepEqual(
    readMagpieEnabledAgents({
      instructions: {
        agents: [
          { agent: "codex", on: true },
          { agent: "claude", on: false },
          { agent: "agy", on: true },
          { agent: "cursor", on: true },
        ],
      },
    }),
    ["agy", "codex"],
  );
  assert.deepEqual(readMagpieEnabledAgents({ skills: [] }), []);
  assert.deepEqual(readMagpieEnabledAgents({ instructions: { agents: ["cursor", 123] } }), []);
});

test("detectMagpie exposes filtered enabledAgents from disk and live library snapshots", async () => {
  const configDir = await fs.mkdtemp(path.join(os.tmpdir(), "workbench-magpie-agents-"));
  const libraryDir = path.join(configDir, "library");
  await fs.writeFile(
    path.join(configDir, "library.json"),
    JSON.stringify({
      instructions: { agents: ["codex", "cursor", "agy", "claude"] },
      skills: [],
    }),
    "utf8",
  );
  try {
    const diskStatus = await detectMagpie({
      configDir,
      libraryDir,
      driver: "codex",
      processEnv: {},
    });
    assert.equal(diskStatus.available, true);
    assert.deepEqual(diskStatus.enabledAgents, ["agy", "claude", "codex"]);

    const liveStatus = await detectMagpie({
      configDir,
      libraryDir,
      driver: "codex",
      processEnv: {},
      readLiveLibrary: async () => ({
        sharedSkills: false,
        instructions: {
          agents: [
            { agent: "agy", on: true },
            { agent: "claude", on: false },
            { agent: "codex", on: true },
          ],
        },
      }),
    });
    assert.equal(liveStatus.available, true);
    assert.deepEqual(liveStatus.enabledAgents, ["agy", "codex"]);
  } finally {
    await fs.rm(configDir, { recursive: true, force: true });
  }
});
