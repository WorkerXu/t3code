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
  applyProjectMcpOverrideActionToSettings,
  applyProjectSkillOverrideActionToSettings,
  applyThreadToolOverridesDelta,
  buildProjectMcpOverridePatch,
  buildProjectSkillOverridePatch,
  buildThreadMcpToolOverrides,
  deriveGlobalMcpRows,
  deriveProjectSkillRows,
  deriveProviderSkillRows,
  getThreadMcpEditability,
  isBuiltInToggleableSkill,
  isHiddenOrBuiltInSkill,
  isPluginManagedSkill,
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

    // Right sidebar keeps built-in and Codex plugin skills hidden so only personal skills appear.
    expect(
      deriveProviderSkillRows({ provider: codex, cwd: null, settings, projectId }).map(
        (r) => r.name,
      ),
    ).toEqual(["agent-browser"]);
    expect(
      deriveProviderSkillRows({ provider: claude, cwd: null, settings, projectId }).map(
        (r) => r.name,
      ),
    ).toEqual(["plug:tool"]);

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
      })),
    ).toEqual([
      { name: "agent-browser", builtIn: false, providers: ["Codex"] },
      { name: "anthropic-skills:pdf", builtIn: true, providers: ["Claude"] },
      { name: "openai-curated-remote:helper", builtIn: true, providers: ["Codex"] },
      { name: "openai-docs", builtIn: true, providers: ["Codex"] },
      { name: "visualize:visualize", builtIn: true, providers: ["Codex"] },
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
});
