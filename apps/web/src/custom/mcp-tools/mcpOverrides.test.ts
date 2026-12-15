import {
  AuthOrchestrationOperateScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  DEFAULT_SERVER_SETTINGS,
  McpServerName,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type McpServerConfig,
  type ProjectSettingsOverrides,
  type ServerSettings,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { makeThreadProjectionFixture } from "../../test-fixtures";
import {
  NATIVE_MCP_READONLY_REASON,
  applyProjectMcpOverrideActionToSettings,
  applyProjectSkillOverrideActionToSettings,
  applyThreadToolOverridesDelta,
  buildProjectMcpOverridePatch,
  buildProjectSkillOverridePatch,
  buildThreadMcpToolOverrides,
  deriveGlobalMcpRows,
  deriveProjectSkillRows,
  deriveProviderSkillRows,
  deriveThreadMcpRows,
  getThreadMcpEditability,
  isBuiltInSkill,
  isBuiltInToggleableSkill,
  isHiddenOrBuiltInSkill,
  isPluginManagedSkill,
  resolveEffectiveProviderSkillsForCwd,
  searchToolsLocalLexical,
} from "./mcpOverrides";
import type { ServerProvider } from "@t3tools/contracts";

const projectId = ProjectId.make("project-alpha");
const otherProjectId = ProjectId.make("project-beta");

const exaName = McpServerName.make("exa");
const githubName = McpServerName.make("github");
const hindsightName = McpServerName.make("hindsight");
const projectOnlyName = McpServerName.make("project-custom");

const exaServer: McpServerConfig = {
  enabled: true,
  transport: {
    type: "http",
    url: "https://mcp.exa.ai/mcp",
    headers: [{ name: "Authorization", value: "", sensitive: true, valueRedacted: true }],
  },
};

const githubServer: McpServerConfig = {
  enabled: false,
  transport: {
    type: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-github"],
    env: [{ name: "GITHUB_TOKEN", value: "", sensitive: true, valueRedacted: true }],
  },
};

const hindsightServer: McpServerConfig = {
  enabled: true,
  transport: {
    type: "stdio",
    command: "/usr/bin/ssh",
    args: ["host", "hindsight-mcp"],
    env: [],
  },
};

function makeSettings(overrides: Partial<ServerSettings> = {}): ServerSettings {
  return {
    ...DEFAULT_SERVER_SETTINGS,
    mcpGatewayEnabled: false,
    mcpServers: {
      [hindsightName]: hindsightServer,
      [exaName]: exaServer,
      [githubName]: githubServer,
    },
    ...overrides,
  };
}

describe("buildProjectMcpOverridePatch", () => {
  it("writes a sparse { enabled } override without copying global transport and preserves siblings and unknown keys", () => {
    const existingEntry = {
      defaultModelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5.4",
      },
      worktreeCleanup: { mode: "off" as const },
      disabledSkills: { "grill-me": true },
      providerInstances: {
        [ProviderInstanceId.make("codex")]: { enabled: true },
      },
      mcpServers: {
        [projectOnlyName]: {
          enabled: true,
          transport: {
            type: "stdio" as const,
            command: "node",
            args: ["local-mcp.js"],
            env: [{ name: "SECRET", value: "", sensitive: true, valueRedacted: true }],
          },
        },
      },
      futureUnknownFlag: { nested: 42 },
    } as unknown as ProjectSettingsOverrides;

    const settings = makeSettings({
      projectSettingsOverrides: {
        [projectId]: existingEntry,
        [otherProjectId]: { defaultAutoPull: true },
      },
    });

    const result = buildProjectMcpOverridePatch(settings, projectId, {
      kind: "toggle",
      name: exaName,
      enabled: false,
    });

    expect(result.changed).toBe(true);
    const patchedEntry = result.patch.projectSettingsOverrides?.[projectId] as Record<
      string,
      unknown
    >;
    expect(patchedEntry).toBeDefined();
    expect(patchedEntry).not.toBeNull();
    // Only touches the target project entry in the patch.
    expect(Object.keys(result.patch.projectSettingsOverrides ?? {})).toEqual([projectId]);
    // Siblings and unknown keys preserved verbatim.
    expect(patchedEntry.defaultModelSelection).toEqual(existingEntry.defaultModelSelection);
    expect(patchedEntry.worktreeCleanup).toEqual(existingEntry.worktreeCleanup);
    expect(patchedEntry.disabledSkills).toEqual(existingEntry.disabledSkills);
    expect(patchedEntry.providerInstances).toEqual(existingEntry.providerInstances);
    expect(patchedEntry.futureUnknownFlag).toEqual({ nested: 42 });
    // Target server got sparse { enabled: false } with NO transport copied from global.
    const patchedMcp = patchedEntry.mcpServers as Record<string, Record<string, unknown>>;
    expect(patchedMcp[exaName]).toEqual({ enabled: false });
    expect("transport" in patchedMcp[exaName]!).toBe(false);
    // Unlisted project-only MCP server + redacted secret preserved verbatim.
    expect(patchedMcp[projectOnlyName]).toEqual(existingEntry.mcpServers?.[projectOnlyName]);
    // Because the project entry contains a transport, providers:manage is required alongside settings:write.
    expect(result.requiredScopes).toEqual([AuthSettingsWriteScope, AuthProvidersManageScope]);
  });

  it("requires only settings:write for a sparse toggle without transports or scripts, and adds orchestration:operate when scripts are present", () => {
    const plainSettings = makeSettings();
    const plainResult = buildProjectMcpOverridePatch(plainSettings, projectId, {
      kind: "toggle",
      name: exaName,
      enabled: false,
    });
    expect(plainResult.requiredScopes).toEqual([AuthSettingsWriteScope]);

    const scriptedSettings = makeSettings({
      projectSettingsOverrides: {
        [projectId]: {
          defaultProjectScripts: [
            {
              id: "build",
              name: "Build",
              command: "pnpm build",
              icon: "build",
              runOnWorktreeCreate: false,
            },
          ],
        },
      },
    });
    const scriptedResult = buildProjectMcpOverridePatch(scriptedSettings, projectId, {
      kind: "toggle",
      name: exaName,
      enabled: false,
    });
    expect(scriptedResult.requiredScopes).toEqual([
      AuthSettingsWriteScope,
      AuthOrchestrationOperateScope,
    ]);
  });

  it("updates only enabled on a row that already has a custom project transport and redacted secrets", () => {
    const customTransportEntry = {
      enabled: true,
      transport: {
        type: "http" as const,
        url: "https://project.internal/mcp",
        headers: [{ name: "X-Api-Key", value: "", sensitive: true, valueRedacted: true }],
        oauth: {
          clientId: "client-1",
          clientSecret: { value: "", sensitive: true, valueRedacted: true },
        },
      },
    };
    const settings = makeSettings({
      projectSettingsOverrides: {
        [projectId]: {
          mcpServers: {
            [exaName]: customTransportEntry,
          },
        },
      },
    });

    const toggleResult = buildProjectMcpOverridePatch(settings, projectId, {
      kind: "toggle",
      name: exaName,
      enabled: false,
    });
    expect(toggleResult.changed).toBe(true);
    expect(toggleResult.patch.projectSettingsOverrides?.[projectId]?.mcpServers?.[exaName]).toEqual(
      {
        ...customTransportEntry,
        enabled: false,
      },
    );
    expect(toggleResult.requiredScopes).toEqual([AuthSettingsWriteScope, AuthProvidersManageScope]);

    // Refuses to reset/delete a row that owns a project transport.
    const resetResult = buildProjectMcpOverridePatch(settings, projectId, {
      kind: "reset",
      name: exaName,
    });
    expect(resetResult.changed).toBe(false);
    expect(resetResult.patch).toEqual({});
    expect(resetResult.requiredScopes).toEqual([]);
  });

  it("omits mcpServers when resetting the last sparse override and never emits null", () => {
    const onlyMcpSettings = makeSettings({
      projectSettingsOverrides: {
        [projectId]: {
          mcpServers: {
            [exaName]: { enabled: false },
          },
        },
      },
    });

    const resetLast = buildProjectMcpOverridePatch(onlyMcpSettings, projectId, {
      kind: "reset",
      name: exaName,
    });
    expect(resetLast.changed).toBe(true);
    const entry = resetLast.patch.projectSettingsOverrides?.[projectId];
    expect(entry).toEqual({});
    expect(entry).not.toBeNull();
    expect("mcpServers" in (entry ?? {})).toBe(false);

    const withSiblingSettings = makeSettings({
      projectSettingsOverrides: {
        [projectId]: {
          defaultAutoPull: true,
          mcpServers: {
            [exaName]: { enabled: false },
            [githubName]: { enabled: true },
          },
        },
      },
    });
    const resetOne = buildProjectMcpOverridePatch(withSiblingSettings, projectId, {
      kind: "reset",
      name: exaName,
    });
    expect(resetOne.changed).toBe(true);
    expect(resetOne.patch.projectSettingsOverrides?.[projectId]).toEqual({
      defaultAutoPull: true,
      mcpServers: {
        [githubName]: { enabled: true },
      },
    });
  });

  it("applies optimistic actions onto in-memory settings cleanly", () => {
    const settings = makeSettings();
    const toggled = applyProjectMcpOverrideActionToSettings(settings, projectId, {
      kind: "toggle",
      name: exaName,
      enabled: false,
    });
    expect(toggled.projectSettingsOverrides[projectId]?.mcpServers?.[exaName]).toEqual({
      enabled: false,
    });
    const reset = applyProjectMcpOverrideActionToSettings(toggled, projectId, {
      kind: "reset",
      name: exaName,
    });
    expect(reset.projectSettingsOverrides[projectId]).toEqual({});
  });
});

describe("buildThreadMcpToolOverrides", () => {
  it("preserves skills and unlisted project-only MCP overrides on toggle, reset, and resetAll", () => {
    const current = {
      mcpServers: {
        [projectOnlyName]: false,
        [exaName]: false,
      },
      skills: {
        "grill-me": false,
      },
    };

    const toggled = buildThreadMcpToolOverrides(current, {
      kind: "toggle",
      name: githubName,
      enabled: true,
    });
    expect(toggled).toEqual({
      mcpServers: {
        [projectOnlyName]: false,
        [exaName]: false,
        [githubName]: true,
      },
      skills: {
        "grill-me": false,
      },
    });

    const resetOne = buildThreadMcpToolOverrides(toggled, {
      kind: "reset",
      name: exaName,
    });
    expect(resetOne).toEqual({
      mcpServers: {
        [projectOnlyName]: false,
        [githubName]: true,
      },
      skills: {
        "grill-me": false,
      },
    });

    const resetListed = buildThreadMcpToolOverrides(resetOne, {
      kind: "resetAll",
      names: [exaName, githubName, hindsightName],
    });
    expect(resetListed).toEqual({
      mcpServers: {
        [projectOnlyName]: false,
      },
      skills: {
        "grill-me": false,
      },
    });
  });

  it("omits mcpServers cleanly when no MCP overrides remain", () => {
    const resetToEmpty = buildThreadMcpToolOverrides(
      { mcpServers: { [exaName]: false } },
      { kind: "reset", name: exaName },
    );
    expect(resetToEmpty).toEqual({});
    expect("mcpServers" in resetToEmpty).toBe(false);

    const resetWithSkillsOnly = buildThreadMcpToolOverrides(
      { mcpServers: { [exaName]: false }, skills: { brainstorm: true } },
      { kind: "resetAll", names: [exaName] },
    );
    expect(resetWithSkillsOnly).toEqual({ skills: { brainstorm: true } });
    expect("mcpServers" in resetWithSkillsOnly).toBe(false);
  });
});

describe("getThreadMcpEditability", () => {
  it("returns editable when projection is idle and user can operate", () => {
    const projection = makeThreadProjectionFixture();
    const result = getThreadMcpEditability({
      projection,
      canOperate: true,
    });
    expect(result).toEqual({ editable: true, reason: null, badge: null, hint: null });
  });

  it("returns draft when draftId is set", () => {
    const result = getThreadMcpEditability({
      draftId: "draft-1",
      projection: null,
      canOperate: true,
    });
    expect(result.editable).toBe(false);
    expect(result.reason).toBe("draft");
  });

  it("returns archived when thread is archived", () => {
    const projection = makeThreadProjectionFixture();
    const archivedProjection = {
      ...projection,
      thread: {
        ...projection.thread,
        archivedAt: DateTime.makeUnsafe("2026-01-02T00:00:00.000Z"),
      },
    };
    const result = getThreadMcpEditability({
      projection: archivedProjection,
      canOperate: true,
    });
    expect(result.editable).toBe(false);
    expect(result.reason).toBe("archived");
  });

  it("returns native-subagent for provider-native subagent threads", () => {
    const projection = makeThreadProjectionFixture();
    const nativeSubagent = {
      ...projection,
      thread: {
        ...projection.thread,
        creationSource: "provider" as const,
        lineage: {
          rootThreadId: ThreadId.make("root"),
          parentThreadId: ThreadId.make("root"),
          relationshipToParent: "subagent" as const,
        },
      },
    };
    const result = getThreadMcpEditability({
      projection: nativeSubagent,
      canOperate: true,
    });
    expect(result.editable).toBe(false);
    expect(result.reason).toBe("native-subagent");
  });

  it("returns loading when projection is null and permission when canOperate is false", () => {
    expect(getThreadMcpEditability({ projection: null, canOperate: true }).reason).toBe("loading");
    expect(
      getThreadMcpEditability({ projection: makeThreadProjectionFixture(), canOperate: false })
        .reason,
    ).toBe("permission");
  });

  it.each(["preparing", "queued", "starting", "running", "waiting"] as const)(
    "returns busy for active run status %s",
    (status) => {
      const projection = makeThreadProjectionFixture();
      const result = getThreadMcpEditability({
        projection: {
          ...projection,
          runs: [
            {
              id: RunId.make("run-1"),
              threadId: projection.thread.id,
              ordinal: 1,
              status,
            } as unknown as (typeof projection.runs)[number],
          ],
        },
        canOperate: true,
      });
      expect(result.editable).toBe(false);
      expect(result.reason).toBe("busy");
    },
  );

  it("allows editing when runs are all terminal and requests are not pending", () => {
    const projection = makeThreadProjectionFixture();
    const result = getThreadMcpEditability({
      projection: {
        ...projection,
        runs: (["completed", "failed", "cancelled", "interrupted", "rolled_back"] as const).map(
          (status, idx) =>
            ({
              id: RunId.make(`run-${String(idx)}`),
              threadId: projection.thread.id,
              ordinal: idx + 1,
              status,
            }) as unknown as (typeof projection.runs)[number],
        ),
        runtimeRequests: [
          {
            id: RuntimeRequestId.make("req-1"),
            status: "resolved",
          } as unknown as (typeof projection.runtimeRequests)[number],
        ],
      },
      canOperate: true,
    });
    expect(result.editable).toBe(true);
  });

  it("returns busy for pending runtime requests or pending background tasks", () => {
    const projection = makeThreadProjectionFixture();
    const withRequest = getThreadMcpEditability({
      projection: {
        ...projection,
        runtimeRequests: [
          {
            id: RuntimeRequestId.make("req-pending"),
            status: "pending",
          } as unknown as (typeof projection.runtimeRequests)[number],
        ],
      },
      canOperate: true,
    });
    expect(withRequest.reason).toBe("busy");

    const withShellBg = getThreadMcpEditability({
      projection,
      threadShell: {
        archivedAt: null,
        creationSource: "web",
        lineage: projection.thread.lineage,
        pendingBackgroundTasks: [{ taskId: "bg-1", kind: "command" }],
      },
      canOperate: true,
    });
    expect(withShellBg.reason).toBe("busy");

    const withProviderThreadBg = getThreadMcpEditability({
      projection: {
        ...projection,
        providerThreads: [{ pendingBackgroundTasks: [{ taskId: "bg-2", kind: "monitor" }] }],
      },
      canOperate: true,
    });
    expect(withProviderThreadBg.reason).toBe("busy");
  });
});

describe("deriveGlobalMcpRows", () => {
  it("lists only global MCPs in stable alphabetical order with 3-layer precedence even when mcpGatewayEnabled is false", () => {
    const settings = makeSettings({
      mcpGatewayEnabled: false,
      projectSettingsOverrides: {
        [projectId]: {
          mcpServers: {
            [exaName]: { enabled: false },
            [githubName]: {
              enabled: true,
              transport: {
                type: "http",
                url: "https://github-project.internal/mcp",
                headers: [],
              },
            },
            [projectOnlyName]: {
              enabled: true,
              transport: {
                type: "stdio",
                command: "node",
                args: ["only.js"],
                env: [],
              },
            },
          },
        },
      },
    });

    const rows = deriveGlobalMcpRows({
      settings,
      projectId,
      threadToolOverrides: {
        mcpServers: {
          [exaName]: true,
          [hindsightName]: false,
          [projectOnlyName]: false,
        },
      },
    });

    // Sorted alphabetically, including project-only custom transport servers.
    expect(rows.map((row) => row.name)).toEqual([
      exaName,
      githubName,
      hindsightName,
      projectOnlyName,
    ]);

    // exa: global true -> project false (sparse) -> thread true
    expect(rows[0]).toEqual({
      name: exaName,
      transportType: "http",
      summary: "https://mcp.exa.ai/mcp",
      definedBy: "settings",
      globalEnabled: true,
      projectHasOverride: true,
      projectHasTransport: false,
      projectEffectiveEnabled: false,
      threadHasOverride: true,
      threadEffectiveEnabled: true,
    });

    // github: global false -> project true (custom transport) -> thread inherits true
    expect(rows[1]).toEqual({
      name: githubName,
      transportType: "http",
      summary: "https://github-project.internal/mcp",
      definedBy: "project",
      globalEnabled: false,
      projectHasOverride: true,
      projectHasTransport: true,
      projectEffectiveEnabled: true,
      threadHasOverride: false,
      threadEffectiveEnabled: true,
    });

    // hindsight: global true -> project inherits true -> thread false
    expect(rows[2]).toEqual({
      name: hindsightName,
      transportType: "stdio",
      summary: "/usr/bin/ssh host hindsight-mcp",
      definedBy: "settings",
      globalEnabled: true,
      projectHasOverride: false,
      projectHasTransport: false,
      projectEffectiveEnabled: true,
      threadHasOverride: true,
      threadEffectiveEnabled: false,
    });

    // project-only server: definedBy project, thread override false
    expect(rows[3]).toEqual({
      name: projectOnlyName,
      transportType: "stdio",
      summary: "node only.js",
      definedBy: "project",
      globalEnabled: true,
      projectHasOverride: true,
      projectHasTransport: true,
      projectEffectiveEnabled: true,
      threadHasOverride: true,
      threadEffectiveEnabled: false,
    });
  });
});

describe("skill filtering, overrides, and local lexical search", () => {
  it("filters built-in, system, synced, hidden, disabled, and magpie-skills shell while keeping userInvocationOnly", () => {
    expect(
      isHiddenOrBuiltInSkill(
        {
          name: "openai-docs",
          path: "/u/.codex/skills/.system/openai-docs/SKILL.md",
          scope: "system",
          enabled: true,
        },
        ProviderDriverKind.make("codex"),
      ),
    ).toBe(true);
    expect(
      isHiddenOrBuiltInSkill(
        {
          name: "pdf",
          path: "/u/.claude/skills/synced/bucket/pdf/SKILL.md",
          scope: "user",
          enabled: true,
        },
        ProviderDriverKind.make("claudeAgent"),
      ),
    ).toBe(true);
    expect(
      isHiddenOrBuiltInSkill(
        {
          name: "swarm_pane",
          path: "/u/antigravity-acp/builtin/skills/swarm_pane/SKILL.md",
          scope: "user",
          enabled: true,
        },
        ProviderDriverKind.make("antigravity"),
      ),
    ).toBe(true);
    expect(
      isHiddenOrBuiltInSkill(
        {
          name: "magpie-skills",
          path: "/u/.gemini/config/skills/magpie-skills/SKILL.md",
          scope: "user",
          enabled: true,
        },
        ProviderDriverKind.make("antigravity"),
      ),
    ).toBe(true);
    expect(
      isHiddenOrBuiltInSkill(
        {
          name: "agent-only",
          path: "/u/.claude/skills/agent-only/SKILL.md",
          scope: "user",
          enabled: true,
          userInvocable: false,
        },
        ProviderDriverKind.make("claudeAgent"),
      ),
    ).toBe(true);
    expect(
      isHiddenOrBuiltInSkill(
        {
          name: "quarkclouddrive",
          path: "/u/.claude/skills/quarkclouddrive/SKILL.md",
          scope: "user",
          enabled: true,
        },
        ProviderDriverKind.make("claudeAgent"),
      ),
    ).toBe(false);
    expect(
      isPluginManagedSkill(
        {
          name: "my-plugin:helper",
          path: "/u/.claude/plugins/my-plugin/skills/helper/SKILL.md",
          scope: "user",
        },
        ProviderDriverKind.make("claudeAgent"),
      ),
    ).toBe(true);
  });

  it("writes inverted project disabledSkills boolean and preserves sibling project settings", () => {
    const settings = makeSettings({
      projectSettingsOverrides: {
        [projectId]: {
          defaultAutoPull: true,
        },
      },
    });
    const disableRes = buildProjectSkillOverridePatch(settings, projectId, {
      kind: "toggle",
      name: "quarkclouddrive",
      enabled: false,
    });
    expect(disableRes.changed).toBe(true);
    expect(disableRes.patch.projectSettingsOverrides?.[projectId]).toEqual({
      defaultAutoPull: true,
      disabledSkills: { quarkclouddrive: true },
    });

    const updated = applyProjectSkillOverrideActionToSettings(settings, projectId, {
      kind: "toggle",
      name: "quarkclouddrive",
      enabled: false,
    });
    const resetRes = buildProjectSkillOverridePatch(updated, projectId, {
      kind: "reset",
      name: "quarkclouddrive",
    });
    expect(resetRes.changed).toBe(true);
    expect(resetRes.patch.projectSettingsOverrides?.[projectId]).toEqual({
      defaultAutoPull: true,
    });
  });

  it("replays thread tool deltas without clobbering untouched entries and respects case-insensitive skill keys", () => {
    const next = applyThreadToolOverridesDelta(
      {
        mcpServers: { exa: false, other: true },
        skills: { "Grill-Me": false, hiddenSkill: false },
      },
      {
        mcpServers: { exa: null },
        skills: { "grill-me": true },
      },
    );
    expect(next).toEqual({
      mcpServers: { other: true },
      skills: { "grill-me": true, hiddenSkill: false },
    });
  });

  it("derives provider and project skill rows cleanly and searches lexically with short-ASCII boundaries", () => {
    const claude = {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      driver: "claudeAgent",
      displayName: "Claude",
      enabled: true,
      skills: [
        {
          name: "grill-me",
          path: "/u/.claude/skills/grill-me/SKILL.md",
          description: "Relentless interview",
          scope: "user",
          enabled: true,
        },
        {
          name: "plug:tool",
          path: "/u/.claude/plugins/plug/skills/tool/SKILL.md",
          description: "Plugin",
          scope: "user",
          enabled: true,
        },
      ],
      models: [],
      slashCommands: [],
    } as unknown as ServerProvider;

    const settings = makeSettings({
      projectSettingsOverrides: {
        [projectId]: {
          disabledSkills: { "grill-me": true },
        },
      },
    });
    const rows = deriveProviderSkillRows({ provider: claude, cwd: null, settings, projectId });
    expect(rows.find((r) => r.name === "grill-me")?.projectEffectiveEnabled).toBe(false);
    expect(rows.find((r) => r.name === "plug:tool")?.pluginManaged).toBe(true);

    const projectSkills = deriveProjectSkillRows({
      providers: [claude],
      cwd: null,
      settings,
      projectId,
    });
    expect(projectSkills.map((r) => r.name)).toEqual(["grill-me"]);
    expect(projectSkills[0]?.builtIn).toBe(false);
    expect(projectSkills[0]?.providerDrivers).toEqual(["claudeAgent"]);

    const hits = searchToolsLocalLexical(
      [
        { id: "skill:grill-me", kind: "skill", name: "grill-me", description: "Interview" },
        { id: "skill:memory", kind: "skill", name: "memory", description: "Remember things" },
      ],
      "grill-me",
    );
    expect(hits.map((h) => h.name)).toEqual(["grill-me"]);
  });

  it("exposes Codex .system and Claude synced built-in skills at project level with atomic batch toggle/reset while keeping sidebar filtered", () => {
    expect(
      isBuiltInToggleableSkill(
        {
          name: "openai-docs",
          path: "/u/.codex/skills/.system/openai-docs/SKILL.md",
          scope: "system",
          enabled: true,
        },
        ProviderDriverKind.make("codex"),
      ),
    ).toBe(true);
    expect(
      isBuiltInToggleableSkill(
        {
          name: "visualize:visualize",
          path: "/u/.codex/plugins/cache/openai-curated/visualize/SKILL.md",
          scope: "user",
          enabled: true,
        },
        ProviderDriverKind.make("codex"),
      ),
    ).toBe(true);
    expect(
      isBuiltInToggleableSkill(
        {
          name: "openai-curated-remote:helper",
          path: "/u/.agents/plugins/openai-curated-remote/helper/SKILL.md",
          scope: "user",
          enabled: true,
        },
        ProviderDriverKind.make("codex"),
      ),
    ).toBe(true);
    expect(
      isHiddenOrBuiltInSkill(
        {
          name: "visualize:visualize",
          path: "/u/.codex/plugins/cache/openai-curated/visualize/SKILL.md",
          scope: "user",
          enabled: true,
        },
        ProviderDriverKind.make("codex"),
      ),
    ).toBe(true);
    expect(
      isHiddenOrBuiltInSkill(
        {
          name: "openai-curated-remote:helper",
          path: "/u/.agents/plugins/openai-curated-remote/helper/SKILL.md",
          scope: "user",
          enabled: true,
        },
        ProviderDriverKind.make("codex"),
      ),
    ).toBe(true);
    expect(
      isBuiltInToggleableSkill(
        {
          name: "anthropic-skills:pdf",
          path: "/u/.claude/skills/synced/bucket/pdf/SKILL.md",
          scope: "user",
          enabled: true,
        },
        ProviderDriverKind.make("claudeAgent"),
      ),
    ).toBe(true);
    expect(
      isBuiltInToggleableSkill(
        {
          name: "antigravity-guide",
          path: "/u/antigravity-acp/builtin/skills/antigravity-guide/SKILL.md",
          scope: "system",
          enabled: true,
        },
        ProviderDriverKind.make("antigravity"),
      ),
    ).toBe(false);

    const claude = {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      driver: "claudeAgent",
      displayName: "Claude",
      enabled: true,
      skills: [
        {
          name: "anthropic-skills:pdf",
          path: "/u/.claude/skills/synced/bucket/pdf/SKILL.md",
          description: "PDF helper",
          scope: "user",
          enabled: true,
        },
        {
          name: "plug:tool",
          path: "/u/.claude/plugins/plug/skills/tool/SKILL.md",
          description: "Plugin skill",
          scope: "user",
          enabled: true,
        },
      ],
      models: [],
      slashCommands: [],
    } as unknown as ServerProvider;

    const codex = {
      instanceId: ProviderInstanceId.make("codex"),
      driver: "codex",
      displayName: "Codex",
      enabled: true,
      skills: [
        {
          name: "agent-browser",
          path: "/u/.codex/skills/agent-browser/SKILL.md",
          description: "Browser CLI",
          scope: "user",
          enabled: true,
        },
        {
          name: "openai-docs",
          path: "/u/.codex/skills/.system/openai-docs/SKILL.md",
          description: "OpenAI docs",
          scope: "system",
          enabled: true,
        },
        {
          name: "visualize:visualize",
          path: "/u/.codex/plugins/cache/openai-curated/visualize/SKILL.md",
          description: "Codex bundled plugin skill",
          scope: "user",
          enabled: true,
        },
        {
          name: "openai-curated-remote:helper",
          path: "/u/.agents/plugins/openai-curated-remote/helper/SKILL.md",
          description: "Codex remote plugin skill",
          scope: "user",
          enabled: true,
        },
      ],
      models: [],
      slashCommands: [],
    } as unknown as ServerProvider;

    const antigravity = {
      instanceId: ProviderInstanceId.make("antigravity"),
      driver: "antigravity",
      displayName: "Antigravity",
      enabled: true,
      skills: [
        {
          name: "hindsight-recall",
          path: "/u/.gemini/config/skills/hindsight-recall/SKILL.md",
          description: "Recall memories",
          scope: "user",
          enabled: true,
        },
        {
          name: "antigravity-guide",
          path: "/u/antigravity-acp/builtin/skills/antigravity-guide/SKILL.md",
          description: "AGY guide",
          scope: "system",
          enabled: true,
        },
      ],
      models: [],
      slashCommands: [],
    } as unknown as ServerProvider;

    const settings = makeSettings({
      projectSettingsOverrides: {
        [projectId]: {
          defaultAutoPull: true,
          disabledSkills: { "agent-browser": true },
        },
      },
    });

    // Right sidebar now unlocks built-in and Codex plugin skills with builtIn: true & sourceLabel: "内置".
    expect(
      deriveProviderSkillRows({ provider: codex, cwd: null, settings, projectId }).map((r) => ({
        name: r.name,
        builtIn: r.builtIn,
        sourceLabel: r.sourceLabel,
      })),
    ).toEqual([
      { name: "agent-browser", builtIn: false, sourceLabel: "个人" },
      { name: "openai-curated-remote:helper", builtIn: true, sourceLabel: "内置" },
      { name: "openai-docs", builtIn: true, sourceLabel: "内置" },
      { name: "visualize:visualize", builtIn: true, sourceLabel: "内置" },
    ]);
    expect(
      deriveProviderSkillRows({ provider: claude, cwd: null, settings, projectId }).map((r) => ({
        name: r.name,
        builtIn: r.builtIn,
        pluginManaged: r.pluginManaged,
        sourceLabel: r.sourceLabel,
      })),
    ).toEqual([
      {
        name: "anthropic-skills:pdf",
        builtIn: true,
        pluginManaged: false,
        sourceLabel: "内置",
      },
      { name: "plug:tool", builtIn: false, pluginManaged: true, sourceLabel: "插件" },
    ]);
    // Antigravity threads stay MCP-only in the right sidebar until upstream supports Skill toggles.
    expect(
      deriveProviderSkillRows({ provider: antigravity, cwd: null, settings, projectId }),
    ).toEqual([]);

    // Project default tools includes Codex .system, Codex plugin skills, and Claude synced built-ins, excluding Antigravity & Claude plugins.
    const projectSkills = deriveProjectSkillRows({
      providers: [claude, codex, antigravity],
      cwd: null,
      settings,
      projectId,
    });
    expect(
      projectSkills.map((row) => ({
        name: row.name,
        builtIn: row.builtIn,
        providers: row.providerLabels,
        drivers: row.providerDrivers,
      })),
    ).toEqual([
      { name: "agent-browser", builtIn: false, providers: ["Codex"], drivers: ["codex"] },
      {
        name: "anthropic-skills:pdf",
        builtIn: true,
        providers: ["Claude"],
        drivers: ["claudeAgent"],
      },
      {
        name: "openai-curated-remote:helper",
        builtIn: true,
        providers: ["Codex"],
        drivers: ["codex"],
      },
      { name: "openai-docs", builtIn: true, providers: ["Codex"], drivers: ["codex"] },
      { name: "visualize:visualize", builtIn: true, providers: ["Codex"], drivers: ["codex"] },
    ]);

    // Batch disable writes both in a single atomic patch without clobbering existing overrides or sibling settings.
    const batchDisable = buildProjectSkillOverridePatch(settings, projectId, {
      kind: "batchToggle",
      names: ["anthropic-skills:pdf", "openai-docs"],
      enabled: false,
      label: "内置 Skill",
    });
    expect(batchDisable.changed).toBe(true);
    expect(batchDisable.patch.projectSettingsOverrides?.[projectId]).toEqual({
      defaultAutoPull: true,
      disabledSkills: {
        "agent-browser": true,
        "anthropic-skills:pdf": true,
        "openai-docs": true,
      },
    });

    const afterDisable = applyProjectSkillOverrideActionToSettings(settings, projectId, {
      kind: "batchToggle",
      names: ["anthropic-skills:pdf", "openai-docs"],
      enabled: false,
      label: "内置 Skill",
    });
    const batchReset = buildProjectSkillOverridePatch(afterDisable, projectId, {
      kind: "batchReset",
      names: ["anthropic-skills:pdf", "openai-docs"],
      label: "内置 Skill",
    });
    expect(batchReset.changed).toBe(true);
    expect(batchReset.patch.projectSettingsOverrides?.[projectId]).toEqual({
      defaultAutoPull: true,
      disabledSkills: {
        "agent-browser": true,
      },
    });
  });

  it("unions Codex machine built-in/plugin skills into workspace snapshots, synthesizes Claude bundled skills from slashCommands, and keeps Antigravity MCP-only", () => {
    const cwd = "/home/ubuntu/agent/t3code";

    const codex = {
      instanceId: ProviderInstanceId.make("codex"),
      driver: "codex",
      displayName: "Codex",
      enabled: true,
      skills: [
        {
          name: "openai-docs",
          path: "/u/.codex/skills/.system/openai-docs/SKILL.md",
          description: "OpenAI docs",
          scope: "system",
          enabled: true,
        },
        {
          name: "visualize:visualize",
          path: "/u/.codex/plugins/cache/openai-curated/visualize/SKILL.md",
          description: "Remote curated plugin skill",
          scope: "user",
          enabled: true,
        },
        {
          name: "machine-personal-only",
          path: "/u/.codex/skills/machine-personal-only/SKILL.md",
          description: "Not a built-in plugin skill",
          scope: "user",
          enabled: true,
        },
      ],
      workspaceSnapshots: [
        {
          cwd,
          checkedAt: "2026-12-07T15:00:00.000Z",
          slashCommands: [],
          skills: [
            {
              name: "agent-browser",
              path: "/u/.codex/skills/agent-browser/SKILL.md",
              description: "Workspace browser skill",
              scope: "user",
              enabled: true,
            },
            {
              name: "openai-docs",
              path: "/u/.codex/skills/.system/openai-docs/SKILL.md",
              description: "Workspace OpenAI docs",
              scope: "system",
              enabled: true,
            },
          ],
        },
      ],
      models: [],
      slashCommands: [],
    } as unknown as ServerProvider;

    const codexEffective = resolveEffectiveProviderSkillsForCwd(codex, cwd);
    expect(codexEffective.map((s) => s.name)).toEqual([
      "agent-browser",
      "openai-docs",
      "visualize:visualize",
    ]);
    // Dedupes openai-docs in favor of the workspace snapshot entry and skips non-built-in machine skills.
    expect(codexEffective.find((s) => s.name === "openai-docs")?.description).toBe(
      "Workspace OpenAI docs",
    );

    const claude = {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      driver: "claudeAgent",
      displayName: "Claude",
      enabled: true,
      skills: [
        {
          name: "grill-me",
          path: "/u/.claude/skills/grill-me/SKILL.md",
          description: "Personal skill",
          scope: "user",
          enabled: true,
        },
      ],
      slashCommands: [
        { name: "simplify", description: "Review changed code for reuse and quality" },
        { name: "dataviz", description: "Create interactive data visualizations" },
        { name: "compact", description: "Compact conversation" },
        { name: "clear", description: "Clear conversation" },
        { name: "model", description: "Switch model" },
        { name: "effort", description: "Set reasoning effort" },
      ],
      models: [],
    } as unknown as ServerProvider;

    const claudeEffective = resolveEffectiveProviderSkillsForCwd(claude, null);
    expect(claudeEffective.map((s) => s.name)).toEqual(["grill-me", "simplify", "dataviz"]);
    expect(claudeEffective.find((s) => s.name === "simplify")).toEqual({
      name: "simplify",
      path: "",
      enabled: true,
      scope: "system",
      description: "Review changed code for reuse and quality",
    });
    expect(
      isBuiltInToggleableSkill(
        claudeEffective.find((s) => s.name === "simplify")!,
        ProviderDriverKind.make("claudeAgent"),
      ),
    ).toBe(true);

    const antigravity = {
      instanceId: ProviderInstanceId.make("antigravity"),
      driver: "antigravity",
      displayName: "Antigravity",
      enabled: true,
      skills: [
        {
          name: "hindsight-recall",
          path: "/u/.gemini/config/skills/hindsight-recall/SKILL.md",
          description: "Recall memories",
          scope: "user",
          enabled: true,
        },
        {
          name: "antigravity-guide",
          path: "/u/antigravity-acp/builtin/skills/antigravity-guide/SKILL.md",
          description: "Guide for Antigravity",
          scope: "system",
          enabled: true,
        },
      ],
      slashCommands: [
        { name: "swarm_pane", description: "Swarm pane guide" },
        { name: "compact", description: "Compact conversation" },
      ],
      models: [],
    } as unknown as ServerProvider;

    const agyEffective = resolveEffectiveProviderSkillsForCwd(antigravity, null);
    expect(agyEffective.map((s) => s.name)).toEqual(["hindsight-recall", "antigravity-guide"]);
    expect(
      isBuiltInSkill(
        agyEffective.find((s) => s.name === "antigravity-guide")!,
        ProviderDriverKind.make("antigravity"),
      ),
    ).toBe(true);
    expect(
      isBuiltInToggleableSkill(
        agyEffective.find((s) => s.name === "antigravity-guide")!,
        ProviderDriverKind.make("antigravity"),
      ),
    ).toBe(false);
    expect(
      deriveProviderSkillRows({
        provider: antigravity,
        cwd: null,
        settings: makeSettings(),
        projectId,
      }),
    ).toEqual([]);
  });

  it("derives builtIn, userInvocationOnly, and syncedAliasCollision across provider and project rows while still excluding disabled, non-user-invocable, and magpie-skills", () => {
    const cwd = "/home/ubuntu/agent/t3code";

    const claude = {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      driver: "claudeAgent",
      displayName: "Claude",
      enabled: true,
      skills: [
        {
          name: "anthropic-skills:skill-creator",
          path: "/u/.claude/skills/synced/org/skill-creator/SKILL.md",
          description: "Create Claude skills",
          scope: "user",
          enabled: true,
        },
        {
          name: "deploy-prod",
          path: "/u/.claude/skills/deploy-prod/SKILL.md",
          description: "Manual deploy only",
          scope: "user",
          enabled: true,
          userInvocationOnly: true,
        },
        {
          name: "disabled-skill",
          path: "/u/.claude/skills/disabled-skill/SKILL.md",
          description: "Disabled",
          scope: "user",
          enabled: false,
        },
        {
          name: "agent-only",
          path: "/u/.claude/skills/agent-only/SKILL.md",
          description: "Hidden from user",
          scope: "user",
          enabled: true,
          userInvocable: false,
        },
        {
          name: "magpie-skills",
          path: "/u/.claude/skills/magpie-skills/SKILL.md",
          description: "Router wrapper",
          scope: "user",
          enabled: true,
        },
      ],
      slashCommands: [
        { name: "simplify", description: "Simplify changed code" },
        { name: "compact", description: "Compact thread" },
      ],
      models: [],
    } as unknown as ServerProvider;

    const codex = {
      instanceId: ProviderInstanceId.make("codex"),
      driver: "codex",
      displayName: "Codex",
      enabled: true,
      skills: [
        {
          name: "skill-creator",
          path: "/u/.codex/skills/.system/skill-creator/SKILL.md",
          description: "Codex skill creator",
          scope: "system",
          enabled: true,
        },
        {
          name: "curated-remote:chart",
          path: "/u/.codex/plugins/cache/openai-curated/chart/SKILL.md",
          description: "Chart plugin",
          scope: "user",
          enabled: true,
        },
      ],
      workspaceSnapshots: [
        {
          cwd,
          checkedAt: "2026-12-07T15:00:00.000Z",
          slashCommands: [],
          skills: [
            {
              name: "skill-creator",
              path: "/u/.codex/skills/.system/skill-creator/SKILL.md",
              description: "Codex skill creator",
              scope: "system",
              enabled: true,
            },
          ],
        },
      ],
      models: [],
      slashCommands: [],
    } as unknown as ServerProvider;

    const settings = makeSettings();

    const claudeRows = deriveProviderSkillRows({
      provider: claude,
      providers: [claude, codex],
      cwd,
      settings,
      projectId,
    });
    expect(
      claudeRows.map((row) => ({
        name: row.name,
        builtIn: row.builtIn,
        sourceLabel: row.sourceLabel,
        userInvocationOnly: row.userInvocationOnly,
        syncedAliasCollision: row.syncedAliasCollision,
      })),
    ).toEqual([
      {
        name: "anthropic-skills:skill-creator",
        builtIn: true,
        sourceLabel: "内置",
        userInvocationOnly: false,
        syncedAliasCollision: false,
      },
      {
        name: "deploy-prod",
        builtIn: false,
        sourceLabel: "个人",
        userInvocationOnly: true,
        syncedAliasCollision: false,
      },
      {
        name: "simplify",
        builtIn: true,
        sourceLabel: "内置",
        userInvocationOnly: false,
        syncedAliasCollision: false,
      },
    ]);

    const codexRows = deriveProviderSkillRows({
      provider: codex,
      providers: [claude, codex],
      cwd,
      settings,
      projectId,
    });
    expect(
      codexRows.map((row) => ({
        name: row.name,
        builtIn: row.builtIn,
        sourceLabel: row.sourceLabel,
        syncedAliasCollision: row.syncedAliasCollision,
      })),
    ).toEqual([
      {
        name: "curated-remote:chart",
        builtIn: true,
        sourceLabel: "内置",
        syncedAliasCollision: false,
      },
      {
        name: "skill-creator",
        builtIn: true,
        sourceLabel: "内置",
        syncedAliasCollision: true,
      },
    ]);

    const projectRows = deriveProjectSkillRows({
      providers: [claude, codex],
      cwd,
      settings,
      projectId,
    });
    expect(
      projectRows.map((row) => ({
        name: row.name,
        builtIn: row.builtIn,
        userInvocationOnly: row.userInvocationOnly,
        syncedAliasCollision: row.syncedAliasCollision,
        providers: row.providerLabels,
        drivers: row.providerDrivers,
      })),
    ).toEqual([
      {
        name: "anthropic-skills:skill-creator",
        builtIn: true,
        userInvocationOnly: false,
        syncedAliasCollision: false,
        providers: ["Claude"],
        drivers: ["claudeAgent"],
      },
      {
        name: "curated-remote:chart",
        builtIn: true,
        userInvocationOnly: false,
        syncedAliasCollision: false,
        providers: ["Codex"],
        drivers: ["codex"],
      },
      {
        name: "deploy-prod",
        builtIn: false,
        userInvocationOnly: true,
        syncedAliasCollision: false,
        providers: ["Claude"],
        drivers: ["claudeAgent"],
      },
      {
        name: "simplify",
        builtIn: true,
        userInvocationOnly: false,
        syncedAliasCollision: false,
        providers: ["Claude"],
        drivers: ["claudeAgent"],
      },
      {
        name: "skill-creator",
        builtIn: true,
        userInvocationOnly: false,
        syncedAliasCollision: true,
        providers: ["Codex"],
        drivers: ["codex"],
      },
    ]);
  });

  it("deduplicates providerDrivers across multiple instances and shared skills in deriveProjectSkillRows", () => {
    const claudePrimary = {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      driver: "claudeAgent",
      displayName: "Claude Personal",
      enabled: true,
      skills: [
        {
          name: "shared-skill",
          path: "/u/.claude/skills/shared-skill/SKILL.md",
          description: "Shared across providers",
          scope: "user",
          enabled: true,
        },
      ],
      models: [],
      slashCommands: [],
    } as unknown as ServerProvider;

    const claudeWork = {
      instanceId: ProviderInstanceId.make("claude-work"),
      driver: "claudeAgent",
      displayName: "Claude Work",
      enabled: true,
      skills: [
        {
          name: "shared-skill",
          path: "/u/.claude/skills/shared-skill/SKILL.md",
          description: "Shared across providers",
          scope: "user",
          enabled: true,
        },
      ],
      models: [],
      slashCommands: [],
    } as unknown as ServerProvider;

    const codex = {
      instanceId: ProviderInstanceId.make("codex"),
      driver: "codex",
      displayName: "My Custom Codex",
      enabled: true,
      skills: [
        {
          name: "shared-skill",
          path: "/u/.codex/skills/shared-skill/SKILL.md",
          description: "Shared across providers",
          scope: "user",
          enabled: true,
        },
      ],
      models: [],
      slashCommands: [],
    } as unknown as ServerProvider;

    const rows = deriveProjectSkillRows({
      providers: [claudePrimary, claudeWork, codex],
      cwd: null,
      settings: makeSettings(),
      projectId,
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.providerLabels).toEqual(["Claude Personal", "Claude Work", "My Custom Codex"]);
    expect(rows[0]?.providerDrivers).toEqual(["claudeAgent", "codex"]);
  });

  it("applies codexManualOnlyPaths to Codex skills only in deriveProviderSkillRows and deriveProjectSkillRows", () => {
    const codexSkillPath = "/u/.codex/skills/hindsight-mem-page/SKILL.md";
    const codexBuiltInManualPath = "/u/.codex/skills/.system/create-statusline/SKILL.md";
    const claudeSkillPath = "/u/.claude/skills/plain-claude/SKILL.md";

    const codex = {
      instanceId: ProviderInstanceId.make("codex"),
      driver: "codex",
      displayName: "Codex",
      enabled: true,
      skills: [
        {
          name: "hindsight-mem-page",
          path: codexSkillPath,
          description: "Manage Hindsight pages",
          scope: "user",
          enabled: true,
        },
        {
          name: "create-statusline",
          path: codexBuiltInManualPath,
          description: "Statusline helper",
          scope: "system",
          enabled: true,
        },
      ],
      models: [],
      slashCommands: [],
    } as unknown as ServerProvider;

    const claude = {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      driver: "claudeAgent",
      displayName: "Claude",
      enabled: true,
      skills: [
        {
          name: "plain-claude",
          path: claudeSkillPath,
          description: "Regular Claude skill",
          scope: "user",
          enabled: true,
        },
      ],
      models: [],
      slashCommands: [],
    } as unknown as ServerProvider;

    const codexManualOnlyPaths = new Set([codexSkillPath, codexBuiltInManualPath, claudeSkillPath]);

    const codexRows = deriveProviderSkillRows({
      provider: codex,
      cwd: null,
      settings: makeSettings(),
      projectId,
      codexManualOnlyPaths,
    });
    expect(
      codexRows.map((row) => ({
        name: row.name,
        builtIn: row.builtIn,
        userInvocationOnly: row.userInvocationOnly,
      })),
    ).toEqual([
      { name: "create-statusline", builtIn: true, userInvocationOnly: true },
      { name: "hindsight-mem-page", builtIn: false, userInvocationOnly: true },
    ]);

    // Claude skills must NOT be marked manual-only from codexManualOnlyPaths.
    const claudeRows = deriveProviderSkillRows({
      provider: claude,
      cwd: null,
      settings: makeSettings(),
      projectId,
      codexManualOnlyPaths,
    });
    expect(
      claudeRows.map((row) => ({ name: row.name, userInvocationOnly: row.userInvocationOnly })),
    ).toEqual([{ name: "plain-claude", userInvocationOnly: false }]);

    const projectRows = deriveProjectSkillRows({
      providers: [claude, codex],
      cwd: null,
      settings: makeSettings(),
      projectId,
      codexManualOnlyPaths,
    });
    expect(
      projectRows.map((row) => ({ name: row.name, userInvocationOnly: row.userInvocationOnly })),
    ).toEqual([
      { name: "create-statusline", userInvocationOnly: true },
      { name: "hindsight-mem-page", userInvocationOnly: true },
      { name: "plain-claude", userInvocationOnly: false },
    ]);
  });

  it("prefers full SKILL.md description over shortDescription and keeps the richer description across providers", () => {
    const codex = {
      instanceId: ProviderInstanceId.make("codex"),
      driver: "codex",
      displayName: "Codex",
      enabled: true,
      skills: [
        {
          name: "grill-me",
          path: "/u/.codex/skills/grill-me/SKILL.md",
          displayName: "Grill Me",
          shortDescription: "Sharpen a plan through interview",
          description: "A relentless interview to sharpen a plan or design.",
          scope: "user",
          enabled: true,
        },
        {
          name: "short-only",
          path: "/u/.codex/skills/short-only/SKILL.md",
          shortDescription: "Compact fallback description",
          scope: "user",
          enabled: true,
        },
        {
          name: "merged-skill",
          path: "/u/.codex/skills/merged-skill/SKILL.md",
          shortDescription: "Brief summary",
          scope: "user",
          enabled: true,
        },
      ],
      models: [],
      slashCommands: [],
    } as unknown as ServerProvider;

    const claude = {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      driver: "claudeAgent",
      displayName: "Claude",
      enabled: true,
      skills: [
        {
          name: "merged-skill",
          path: "/u/.claude/skills/merged-skill/SKILL.md",
          description: "Full SKILL.md description with design and architecture keywords",
          scope: "user",
          enabled: true,
        },
      ],
      models: [],
      slashCommands: [],
    } as unknown as ServerProvider;

    const codexRows = deriveProviderSkillRows({
      provider: codex,
      cwd: null,
      settings: makeSettings(),
      projectId,
    });
    expect(codexRows.find((row) => row.name === "grill-me")?.description).toBe(
      "A relentless interview to sharpen a plan or design.",
    );
    expect(codexRows.find((row) => row.name === "grill-me")?.shortDescription).toBe(
      "Sharpen a plan through interview",
    );
    expect(codexRows.find((row) => row.name === "short-only")?.description).toBe(
      "Compact fallback description",
    );
    expect(codexRows.find((row) => row.name === "short-only")?.shortDescription).toBeUndefined();

    const projectRows = deriveProjectSkillRows({
      providers: [codex, claude],
      cwd: null,
      settings: makeSettings(),
      projectId,
    });
    expect(projectRows.find((row) => row.name === "merged-skill")?.description).toBe(
      "Full SKILL.md description with design and architecture keywords",
    );
    expect(projectRows.find((row) => row.name === "merged-skill")?.shortDescription).toBe(
      "Brief summary",
    );

    // Local lexical fallback must ignore English stopwords like "for" and "me".
    expect(
      searchToolsLocalLexical(
        [
          {
            id: "skill:grill-me",
            kind: "skill",
            name: "grill-me",
            displayName: "Grill Me",
            description: "A relentless interview to sharpen a plan or design.",
          },
        ],
        "illustrate a watercolor postcard for me",
      ),
    ).toEqual([]);
  });

  it("includes excludable Antigravity user skills only when includeAntigravitySkills is enabled", () => {
    const antigravity = {
      instanceId: ProviderInstanceId.make("antigravity"),
      driver: "antigravity",
      displayName: "Antigravity",
      enabled: true,
      skills: [
        {
          name: "impeccable",
          path: "/home/u/.gemini/config/skills/impeccable/SKILL.md",
          description: "Frontend design polish",
          scope: "user",
          enabled: true,
        },
        {
          name: "workspace-only",
          path: "/repo/.agents/skills/workspace-only/SKILL.md",
          description: "Repo skill",
          scope: "project",
          enabled: true,
        },
        {
          name: "codexhost-delegation",
          path: "/home/u/.gemini/antigravity-cli/skills/codexhost-delegation/SKILL.md",
          description: "CLI-only skill not filterable by skills.json",
          scope: "user",
          enabled: true,
        },
        {
          name: "legacy-cli",
          path: "/home/u/.gemini/skills/legacy-cli/SKILL.md",
          description: "Legacy CLI skill",
          scope: "user",
          enabled: true,
        },
        {
          name: "agy-customizations",
          path: "/home/u/antigravity-acp/builtin/skills/agy-customizations/SKILL.md",
          description: "Built-in skill",
          scope: "system",
          enabled: true,
        },
      ],
      models: [],
      slashCommands: [],
    } as unknown as ServerProvider;

    expect(
      deriveProjectSkillRows({
        providers: [antigravity],
        cwd: "/repo",
        settings: makeSettings(),
        projectId,
      }),
    ).toEqual([]);

    const included = deriveProjectSkillRows({
      providers: [antigravity],
      cwd: "/repo",
      settings: makeSettings(),
      projectId,
      includeAntigravitySkills: true,
    });
    expect(included.map((row) => row.name)).toEqual(["impeccable", "workspace-only"]);

    expect(
      deriveProviderSkillRows({
        provider: antigravity,
        cwd: "/repo",
        settings: makeSettings(),
        projectId,
      }),
    ).toEqual([]);

    const providerIncluded = deriveProviderSkillRows({
      provider: antigravity,
      cwd: "/repo",
      settings: makeSettings({
        disabledSkills: ["agy-customizations"],
        projectSettingsOverrides: {
          [projectId]: { disabledSkills: { impeccable: true, "agy-customizations": true } },
        },
      }),
      projectId,
      threadToolOverrides: {
        skills: { impeccable: true, "workspace-only": false, "agy-customizations": false },
      },
      antigravityManualOnlyPaths: new Set(["/home/u/.gemini/config/skills/impeccable/SKILL.md"]),
      includeAntigravitySkills: true,
    });
    expect(
      providerIncluded.map((row) => ({
        name: row.name,
        builtIn: row.builtIn,
        readOnly: row.readOnly,
        readOnlyReason: row.readOnlyReason,
        sourceLabel: row.sourceLabel,
        userInvocationOnly: row.userInvocationOnly,
        projectHasOverride: row.projectHasOverride,
        projectEffectiveEnabled: row.projectEffectiveEnabled,
        threadHasOverride: row.threadHasOverride,
        threadEffectiveEnabled: row.threadEffectiveEnabled,
      })),
    ).toEqual([
      {
        name: "agy-customizations",
        builtIn: true,
        readOnly: true,
        readOnlyReason: "反重力内置 Skill 不支持单独关闭",
        sourceLabel: "内置",
        userInvocationOnly: false,
        projectHasOverride: false,
        projectEffectiveEnabled: true,
        threadHasOverride: false,
        threadEffectiveEnabled: true,
      },
      {
        name: "impeccable",
        builtIn: false,
        readOnly: false,
        readOnlyReason: undefined,
        sourceLabel: "个人",
        userInvocationOnly: true,
        projectHasOverride: true,
        projectEffectiveEnabled: false,
        threadHasOverride: true,
        threadEffectiveEnabled: true,
      },
      {
        name: "workspace-only",
        builtIn: false,
        readOnly: false,
        readOnlyReason: undefined,
        sourceLabel: "项目",
        userInvocationOnly: false,
        projectHasOverride: false,
        projectEffectiveEnabled: true,
        threadHasOverride: true,
        threadEffectiveEnabled: false,
      },
    ]);
  });

  it("unions Antigravity top-level built-in skills into workspace snapshots while keeping deriveProjectSkillRows isolated", () => {
    const cwd = "/wt/agent/t3-wt1";
    const antigravity = {
      instanceId: ProviderInstanceId.make("antigravity"),
      driver: "antigravity",
      displayName: "Antigravity",
      enabled: true,
      skills: [
        {
          name: "antigravity-guide",
          path: "/home/u/antigravity-acp/builtin/skills/antigravity-guide/SKILL.md",
          description: "Top-level Antigravity guide",
          scope: "system",
          enabled: true,
        },
        {
          name: "swarm_pane",
          path: "/home/u/custom/builtin/skills/swarm_pane/SKILL.md",
          description: "Swarm pane guide",
          scope: "user",
          enabled: true,
        },
        {
          name: "disabled-builtin",
          path: "/home/u/antigravity-acp/builtin/skills/disabled-builtin/SKILL.md",
          description: "Disabled built-in",
          scope: "system",
          enabled: false,
        },
        {
          name: "top-only-user",
          path: "/home/u/.gemini/config/skills/top-only-user/SKILL.md",
          description: "Not in workspace snapshot",
          scope: "user",
          enabled: true,
        },
      ],
      workspaceSnapshots: [
        {
          cwd,
          checkedAt: "2026-12-10T10:00:00.000Z",
          slashCommands: [],
          skills: [
            {
              name: "workspace-only",
              path: "/wt/agent/t3-wt1/.agents/skills/workspace-only/SKILL.md",
              description: "Workspace skill",
              scope: "project",
              enabled: true,
            },
            {
              name: "antigravity-guide",
              path: "/home/u/antigravity-acp/builtin/skills/antigravity-guide/SKILL.md",
              description: "Workspace Antigravity guide",
              scope: "system",
              enabled: true,
            },
          ],
        },
      ],
      models: [],
      slashCommands: [],
    } as unknown as ServerProvider;

    const effective = resolveEffectiveProviderSkillsForCwd(antigravity, cwd);
    expect(effective.map((skill) => skill.name)).toEqual([
      "workspace-only",
      "antigravity-guide",
      "swarm_pane",
    ]);
    expect(effective.find((skill) => skill.name === "antigravity-guide")?.description).toBe(
      "Workspace Antigravity guide",
    );

    // Project default skill settings must never include Antigravity built-in skills.
    const projectRows = deriveProjectSkillRows({
      providers: [antigravity],
      cwd,
      settings: makeSettings(),
      projectId,
      includeAntigravitySkills: true,
    });
    expect(projectRows.map((row) => row.name)).toEqual(["workspace-only"]);

    // Local worktree provider rows include both toggleable user skill and merged read-only built-ins.
    const providerRows = deriveProviderSkillRows({
      provider: antigravity,
      cwd,
      settings: makeSettings(),
      projectId,
      includeAntigravitySkills: true,
    });
    expect(
      providerRows.map((row) => ({
        name: row.name,
        builtIn: row.builtIn,
        readOnly: row.readOnly,
        readOnlyReason: row.readOnlyReason,
      })),
    ).toEqual([
      {
        name: "antigravity-guide",
        builtIn: true,
        readOnly: true,
        readOnlyReason: "反重力内置 Skill 不支持单独关闭",
      },
      {
        name: "swarm_pane",
        builtIn: true,
        readOnly: true,
        readOnlyReason: "反重力内置 Skill 不支持单独关闭",
      },
      {
        name: "workspace-only",
        builtIn: false,
        readOnly: false,
        readOnlyReason: undefined,
      },
    ]);
  });

  it("derives read-only effective user and built-in skills for non-worktree Antigravity threads via includeAntigravityReadOnlySkills", () => {
    const recallPath = "/home/u/.gemini/config/skills/hindsight-recall/SKILL.md";
    const claude = {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      driver: "claudeAgent",
      displayName: "Claude",
      enabled: true,
      skills: [
        {
          name: "anthropic-skills:hindsight-recall",
          path: "/u/.claude/skills/synced/org/hindsight-recall/SKILL.md",
          description: "Synced alias",
          scope: "user",
          enabled: true,
        },
      ],
      models: [],
      slashCommands: [],
    } as unknown as ServerProvider;

    const antigravity = {
      instanceId: ProviderInstanceId.make("antigravity"),
      driver: "antigravity",
      displayName: "Antigravity",
      enabled: true,
      skills: [
        {
          name: "hindsight-recall",
          path: recallPath,
          description: "Recall memories",
          scope: "user",
          enabled: true,
        },
        {
          name: "impeccable",
          path: "/home/u/.gemini/config/skills/impeccable/SKILL.md",
          description: "Disabled at project level",
          scope: "user",
          enabled: true,
        },
        {
          name: "codexhost-delegation",
          path: "/home/u/.gemini/antigravity-cli/skills/codexhost-delegation/SKILL.md",
          description: "CLI-only skill",
          scope: "user",
          enabled: true,
        },
        {
          name: "legacy-cli",
          path: "/home/u/.gemini/skills/legacy-cli/SKILL.md",
          description: "Legacy CLI skill",
          scope: "user",
          enabled: true,
        },
        {
          name: "magpie-skills",
          path: "/home/u/.gemini/config/skills/magpie-skills/SKILL.md",
          description: "Always hidden router",
          scope: "user",
          enabled: true,
        },
        {
          name: "agent-only",
          path: "/home/u/.gemini/config/skills/agent-only/SKILL.md",
          description: "Hidden from user",
          scope: "user",
          enabled: true,
          userInvocable: false,
        },
        {
          name: "swarm_pane",
          path: "/home/u/.t3/userdata/providers/antigravity/h/antigravity-acp/builtin/skills/swarm_pane/SKILL.md",
          description: "Swarm pane built-in",
          scope: "user",
          enabled: true,
        },
        {
          name: "antigravity-guide",
          path: "/home/u/builtin/skills/antigravity-guide/SKILL.md",
          description: "Antigravity guide",
          scope: "system",
          enabled: true,
        },
      ],
      models: [],
      slashCommands: [],
    } as unknown as ServerProvider;

    const rows = deriveProviderSkillRows({
      provider: antigravity,
      providers: [claude, antigravity],
      cwd: "/repo",
      settings: makeSettings({
        projectSettingsOverrides: {
          [projectId]: { disabledSkills: { impeccable: true } },
        },
      }),
      projectId,
      threadToolOverrides: {
        skills: { "hindsight-recall": false, swarm_pane: false },
      },
      antigravityManualOnlyPaths: new Set([recallPath]),
      includeAntigravityReadOnlySkills: true,
    });

    expect(
      rows.map((row) => ({
        name: row.name,
        builtIn: row.builtIn,
        readOnly: row.readOnly,
        readOnlyReason: row.readOnlyReason,
        sourceLabel: row.sourceLabel,
        userInvocationOnly: row.userInvocationOnly,
        syncedAliasCollision: row.syncedAliasCollision,
        projectEffectiveEnabled: row.projectEffectiveEnabled,
        threadHasOverride: row.threadHasOverride,
        threadEffectiveEnabled: row.threadEffectiveEnabled,
      })),
    ).toEqual([
      {
        name: "antigravity-guide",
        builtIn: true,
        readOnly: true,
        readOnlyReason: "反重力内置 Skill 不支持单独关闭",
        sourceLabel: "内置",
        userInvocationOnly: false,
        syncedAliasCollision: false,
        projectEffectiveEnabled: true,
        threadHasOverride: false,
        threadEffectiveEnabled: true,
      },
      {
        name: "hindsight-recall",
        builtIn: false,
        readOnly: true,
        readOnlyReason: "非 worktree 反重力对话下为只读展示",
        sourceLabel: "个人",
        userInvocationOnly: true,
        syncedAliasCollision: false,
        projectEffectiveEnabled: true,
        threadHasOverride: false,
        threadEffectiveEnabled: true,
      },
      {
        name: "swarm_pane",
        builtIn: true,
        readOnly: true,
        readOnlyReason: "反重力内置 Skill 不支持单独关闭",
        sourceLabel: "内置",
        userInvocationOnly: false,
        syncedAliasCollision: false,
        projectEffectiveEnabled: true,
        threadHasOverride: false,
        threadEffectiveEnabled: true,
      },
    ]);
  });

  it("merges Sidecar extraAntigravityBuiltInSkills even when provider.skills is empty, dedupes overlaps, and ignores non-Antigravity drivers", () => {
    const emptyAgy = {
      instanceId: ProviderInstanceId.make("antigravity"),
      driver: "antigravity",
      displayName: "Antigravity",
      enabled: true,
      skills: [],
      models: [],
      slashCommands: [],
    } as unknown as ServerProvider;

    const extraBuiltIns = [
      {
        name: "run-workflow",
        path: "/home/u/.t3/userdata/providers/antigravity/h/antigravity-acp/builtin/skills/run-workflow/SKILL.md",
        description: "Orchestrate workflows",
        scope: "system",
        enabled: true,
      },
      {
        name: "swarm",
        path: "/home/u/.t3/userdata/providers/antigravity/h/antigravity-acp/builtin/skills/native_swarm/SKILL.md",
        description: "Multi-agent swarm",
        scope: "system",
        enabled: true,
        userInvocationOnly: true,
      },
      {
        // Non-builtin entry passed via extraAntigravityBuiltInSkills must be ignored.
        name: "spoofed-user-skill",
        path: "/home/u/.gemini/config/skills/spoofed/SKILL.md",
        description: "Not a builtin",
        scope: "user",
        enabled: true,
      },
    ];

    const rows = deriveProviderSkillRows({
      provider: emptyAgy,
      cwd: "/repo",
      settings: makeSettings(),
      projectId,
      includeAntigravityReadOnlySkills: true,
      extraAntigravityBuiltInSkills: extraBuiltIns,
    });

    expect(
      rows.map((row) => ({
        name: row.name,
        builtIn: row.builtIn,
        readOnly: row.readOnly,
        sourceLabel: row.sourceLabel,
        userInvocationOnly: row.userInvocationOnly,
      })),
    ).toEqual([
      {
        name: "run-workflow",
        builtIn: true,
        readOnly: true,
        sourceLabel: "内置",
        userInvocationOnly: false,
      },
      {
        name: "swarm",
        builtIn: true,
        readOnly: true,
        sourceLabel: "内置",
        userInvocationOnly: true,
      },
    ]);

    // Upstream skill takes precedence when both upstream and Sidecar report the same built-in name.
    const agyWithOverlap = {
      ...emptyAgy,
      skills: [
        {
          name: "run-workflow",
          path: "/home/u/.t3/userdata/providers/antigravity/h/antigravity-acp/builtin/skills/run-workflow/SKILL.md",
          description: "Upstream description",
          scope: "system",
          enabled: true,
        },
      ],
    } as unknown as ServerProvider;
    const deduped = deriveProviderSkillRows({
      provider: agyWithOverlap,
      cwd: "/repo",
      settings: makeSettings(),
      projectId,
      includeAntigravitySkills: true,
      extraAntigravityBuiltInSkills: extraBuiltIns,
    });
    expect(deduped.map((row) => row.name)).toEqual(["run-workflow", "swarm"]);
    expect(deduped.find((row) => row.name === "run-workflow")?.description).toBe(
      "Upstream description",
    );

    // Non-Antigravity drivers ignore extraAntigravityBuiltInSkills completely.
    const codex = {
      instanceId: ProviderInstanceId.make("codex"),
      driver: "codex",
      displayName: "Codex",
      enabled: true,
      skills: [],
      models: [],
      slashCommands: [],
    } as unknown as ServerProvider;
    expect(
      deriveProviderSkillRows({
        provider: codex,
        cwd: "/repo",
        settings: makeSettings(),
        projectId,
        extraAntigravityBuiltInSkills: extraBuiltIns,
      }),
    ).toEqual([]);
  });
});

describe("deriveThreadMcpRows", () => {
  it("merges read-only native MCP servers after T3-managed rows, deduplicating managed & reserved names", () => {
    const managedRows = deriveGlobalMcpRows({
      settings: makeSettings(),
      projectId,
    });

    const merged = deriveThreadMcpRows({
      mcpRows: managedRows,
      nativeServers: [
        {
          name: "magpie",
          transportType: "http",
          summary: "https://magpie.local/mcp",
          sourceLabel: "Antigravity 原生",
          managedByT3: false,
        },
        {
          name: "exa",
          transportType: "http",
          summary: "https://mcp.exa.ai/mcp",
          sourceLabel: "Antigravity 原生",
          managedByT3: true,
        },
        {
          name: "hindsight",
          transportType: "stdio",
          summary: "/usr/local/bin/hindsight-mcp",
          sourceLabel: "Antigravity 原生",
          managedByT3: false,
        },
        {
          name: "t3-code",
          transportType: "stdio",
          summary: "node",
          sourceLabel: "Antigravity 原生",
          managedByT3: false,
        },
        {
          name: "alpha-native",
          transportType: "stdio",
          summary: "uvx",
          sourceLabel: "Antigravity 原生",
          managedByT3: false,
        },
      ],
    });

    expect(
      merged.map((row) => ({
        name: row.name,
        nativeReadOnly: row.nativeReadOnly,
        threadEffectiveEnabled: row.threadEffectiveEnabled,
        sourceLabel: row.sourceLabel,
        readOnlyReason: row.readOnlyReason,
      })),
    ).toEqual([
      {
        name: "exa",
        nativeReadOnly: false,
        threadEffectiveEnabled: true,
        sourceLabel: undefined,
        readOnlyReason: undefined,
      },
      {
        name: "github",
        nativeReadOnly: false,
        threadEffectiveEnabled: false,
        sourceLabel: undefined,
        readOnlyReason: undefined,
      },
      {
        name: "hindsight",
        nativeReadOnly: false,
        threadEffectiveEnabled: true,
        sourceLabel: undefined,
        readOnlyReason: undefined,
      },
      {
        name: "alpha-native",
        nativeReadOnly: true,
        threadEffectiveEnabled: true,
        sourceLabel: "Antigravity 原生",
        readOnlyReason: NATIVE_MCP_READONLY_REASON,
      },
      {
        name: "magpie",
        nativeReadOnly: true,
        threadEffectiveEnabled: true,
        sourceLabel: "Antigravity 原生",
        readOnlyReason: NATIVE_MCP_READONLY_REASON,
      },
    ]);
  });
});
