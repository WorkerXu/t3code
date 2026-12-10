import "~/index.css";

import { RegistryContext } from "@effect/atom-react";
import {
  AuthOrchestrationOperateScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  McpServerName,
  ProjectId,
  ProviderInstanceId,
  type AuthEnvironmentScope,
  type ManagedPolicySummary,
  type ServerProvider,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { ToastProvider } from "../../components/ui/toast";
import type { SidebarProjectGroupMember } from "../../sidebarProjectGrouping";

const envLocal = EnvironmentId.make("env-local");
const envRemote = EnvironmentId.make("env-remote");
const envEmpty = EnvironmentId.make("env-empty");
const projLocal = ProjectId.make("proj-local");
const projRemote = ProjectId.make("proj-remote");
const projEmpty = ProjectId.make("proj-empty");

type UpdateSettingsReq = {
  readonly environmentId: EnvironmentId;
  readonly input: { readonly patch: ServerSettingsPatch };
};

type WorkspaceSnapshotRefreshInput = {
  readonly environmentId: EnvironmentId | null;
  readonly gitCwd: string | null;
  readonly instanceId: ProviderInstanceId | undefined;
};

const mocks = vi.hoisted(() => ({
  settingsAtoms: new Map<EnvironmentId, Atom.Writable<ServerSettings | null>>(),
  providersAtoms: new Map<EnvironmentId, Atom.Writable<ReadonlyArray<ServerProvider> | null>>(),
  localEnvAtom: null as Atom.Writable<EnvironmentId | null> | null,
  scopesByEnv: new Map<EnvironmentId, ReadonlySet<AuthEnvironmentScope>>(),
  policyByEnv: new Map<EnvironmentId, ManagedPolicySummary | undefined>(),
  environments: [] as Array<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly displayUrl: string;
    readonly connection: { readonly phase: "connected" | "disconnected" };
  }>,
  updateSettings:
    vi.fn<(req: UpdateSettingsReq) => Promise<AsyncResult.AsyncResult<ServerSettings, Error>>>(),
  snapshotRefresh: vi.fn<
    (input: WorkspaceSnapshotRefreshInput) => {
      readonly refresh: () => void;
      readonly scanning: boolean;
    }
  >(() => ({ refresh: () => {}, scanning: false })),
}));

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      settingsValueAtom: (environmentId: EnvironmentId) =>
        mocks.settingsAtoms.get(environmentId)! as never,
      providersValueAtom: (environmentId: EnvironmentId) =>
        mocks.providersAtoms.get(environmentId)! as never,
    },
  };
});

vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: (() => ({ environments: mocks.environments })) as never,
}));

vi.mock(import("../../state/primaryEnvironment"), async (original) => {
  const { Atom: EffectAtom } = await import("effect/reactivity");
  const atom = EffectAtom.make<EnvironmentId | null>(null);
  mocks.localEnvAtom = atom;
  return {
    ...(await original()),
    localEnvironmentIdAtom: atom as never,
  };
});

vi.mock(import("../../state/managedPolicy"), async (original) => ({
  ...(await original()),
  useManagedPolicy: (environmentId: EnvironmentId | null | undefined) =>
    environmentId == null ? undefined : mocks.policyByEnv.get(environmentId),
}));

vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: (environmentId: EnvironmentId | null, scope: AuthEnvironmentScope) =>
    environmentId !== null && (mocks.scopesByEnv.get(environmentId)?.has(scope) ?? false),
}));

vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => mocks.updateSettings) as never,
}));

vi.mock(import("../../components/chat/useProviderWorkspaceSnapshotRefresh"), () => ({
  useProviderWorkspaceSnapshotRefresh: (input: WorkspaceSnapshotRefreshInput) =>
    mocks.snapshotRefresh(input),
}));

import { ProjectMcpSettings } from "./ProjectMcpSettings";

function makeMember(
  environmentId: EnvironmentId,
  id: ProjectId,
  environmentLabel: string,
  workspaceRoot: string,
): SidebarProjectGroupMember {
  return {
    id,
    environmentId,
    environmentLabel,
    physicalProjectKey: `${environmentId}:${workspaceRoot}`,
    title: "repo",
    workspaceRoot,
    isScratch: false,
  } as unknown as SidebarProjectGroupMember;
}

function makeSettingsWithMcps(overrides: Partial<ServerSettings> = {}): ServerSettings {
  return {
    ...DEFAULT_SERVER_SETTINGS,
    mcpGatewayEnabled: false,
    mcpServers: {
      [McpServerName.make("exa")]: {
        enabled: true,
        transport: { type: "http", url: "https://mcp.exa.ai/mcp", headers: [] },
      },
      [McpServerName.make("github")]: {
        enabled: false,
        transport: { type: "stdio", command: "npx", args: ["-y", "github-mcp"], env: [] },
      },
    },
    ...overrides,
  };
}

function makeProvider(
  driver: "claudeAgent" | "codex" | "antigravity",
  skills: ReadonlyArray<{
    readonly name: string;
    readonly path: string;
    readonly description?: string;
    readonly scope?: string;
    readonly enabled?: boolean;
    readonly userInvocationOnly?: boolean;
  }>,
  options?: {
    readonly slashCommands?: ReadonlyArray<{
      readonly name: string;
      readonly description?: string;
    }>;
    readonly workspaceSnapshots?: ReadonlyArray<{
      readonly cwd: string;
      readonly checkedAt: string;
      readonly slashCommands: ReadonlyArray<{
        readonly name: string;
        readonly description?: string;
      }>;
      readonly skills: ReadonlyArray<{
        readonly name: string;
        readonly path: string;
        readonly description?: string;
        readonly scope?: string;
        readonly enabled?: boolean;
        readonly userInvocationOnly?: boolean;
      }>;
    }>;
  },
): ServerProvider {
  const mapSkill = (s: {
    readonly name: string;
    readonly path: string;
    readonly description?: string;
    readonly scope?: string;
    readonly enabled?: boolean;
    readonly userInvocationOnly?: boolean;
  }) => ({
    name: s.name,
    path: s.path,
    enabled: s.enabled ?? true,
    ...(s.description ? { description: s.description } : {}),
    ...(s.scope ? { scope: s.scope } : {}),
    ...(s.userInvocationOnly !== undefined ? { userInvocationOnly: s.userInvocationOnly } : {}),
  });
  return {
    instanceId: ProviderInstanceId.make(driver),
    driver,
    displayName: driver === "claudeAgent" ? "Claude" : driver === "codex" ? "Codex" : "Antigravity",
    enabled: true,
    skills: skills.map(mapSkill),
    models: [],
    slashCommands: options?.slashCommands ?? [],
    ...(options?.workspaceSnapshots
      ? {
          workspaceSnapshots: options.workspaceSnapshots.map((snapshot) => ({
            ...snapshot,
            skills: snapshot.skills.map(mapSkill),
          })),
        }
      : {}),
  } as unknown as ServerProvider;
}

function setup(
  entries: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly settings: ServerSettings | null;
    readonly providers?: ReadonlyArray<ServerProvider>;
    readonly scopes?: ReadonlyArray<AuthEnvironmentScope>;
    readonly policy?: ManagedPolicySummary;
    readonly phase?: "connected" | "disconnected";
  }>,
) {
  const registry = AtomRegistry.make();
  if (mocks.localEnvAtom !== null) {
    registry.set(mocks.localEnvAtom, envLocal);
  }
  mocks.settingsAtoms.clear();
  mocks.providersAtoms.clear();
  mocks.scopesByEnv.clear();
  mocks.policyByEnv.clear();
  mocks.environments = [];
  mocks.updateSettings.mockReset();
  mocks.snapshotRefresh.mockReset();
  mocks.snapshotRefresh.mockReturnValue({ refresh: () => {}, scanning: false });

  for (const entry of entries) {
    mocks.settingsAtoms.set(entry.environmentId, Atom.make<ServerSettings | null>(entry.settings));
    mocks.providersAtoms.set(
      entry.environmentId,
      Atom.make<ReadonlyArray<ServerProvider> | null>(entry.providers ?? []),
    );
    mocks.scopesByEnv.set(
      entry.environmentId,
      new Set(
        entry.scopes ?? [
          AuthSettingsWriteScope,
          AuthProvidersManageScope,
          AuthOrchestrationOperateScope,
        ],
      ),
    );
    mocks.policyByEnv.set(entry.environmentId, entry.policy);
    mocks.environments.push({
      environmentId: entry.environmentId,
      label: entry.label,
      displayUrl: `https://${entry.environmentId}.local`,
      connection: { phase: entry.phase ?? "connected" },
    });
  }
  return {
    registry,
    [Symbol.dispose]() {
      mocks.settingsAtoms.clear();
      mocks.providersAtoms.clear();
      mocks.scopesByEnv.clear();
      mocks.policyByEnv.clear();
      mocks.environments = [];
    },
  };
}

describe("ProjectMcpSettings", () => {
  it("returns null when no member has MCPs or skills, and renders multi-environment headings while skipping empty environments", async () => {
    {
      using emptyCtx = setup([
        { environmentId: envEmpty, label: "Empty", settings: DEFAULT_SERVER_SETTINGS },
      ]);
      await using _emptyScreen = await render(
        <RegistryContext.Provider value={emptyCtx.registry}>
          <ProjectMcpSettings members={[makeMember(envEmpty, projEmpty, "Empty", "/empty")]} />
        </RegistryContext.Provider>,
      );
      expect(document.getElementById("project-mcp-tools")).toBeNull();
    }

    using multiCtx = setup([
      { environmentId: envLocal, label: "本机", settings: makeSettingsWithMcps() },
      { environmentId: envEmpty, label: "空环境", settings: DEFAULT_SERVER_SETTINGS },
      { environmentId: envRemote, label: "开发机", settings: makeSettingsWithMcps() },
    ]);
    await using _screen = await render(
      <RegistryContext.Provider value={multiCtx.registry}>
        <ProjectMcpSettings
          members={[
            makeMember(envLocal, projLocal, "本机", "/local/repo"),
            makeMember(envEmpty, projEmpty, "空环境", "/empty/repo"),
            makeMember(envRemote, projRemote, "开发机", "/remote/repo"),
          ]}
        />
      </RegistryContext.Provider>,
    );

    await expect.element(page.getByRole("heading", { name: "默认工具" })).toBeVisible();
    await expect.element(page.getByText("本机", { exact: true })).toBeVisible();
    await expect.element(page.getByText("开发机", { exact: true })).toBeVisible();
    expect(
      document.querySelector(`[data-project-mcp-member="${envEmpty}:${projEmpty}"]`),
    ).toBeNull();
  });

  it("serializes rapid toggles, emits sparse overrides, hides reset on custom transport rows, and resets sparse rows", async () => {
    const customTransport = {
      enabled: true,
      transport: {
        type: "stdio" as const,
        command: "node",
        args: ["custom-github.js"],
        env: [{ name: "TOKEN", value: "", sensitive: true, valueRedacted: true }],
      },
    };
    const initial = makeSettingsWithMcps({
      projectSettingsOverrides: {
        [projLocal]: {
          defaultAutoPull: true,
          mcpServers: {
            [McpServerName.make("github")]: customTransport,
          },
        },
      },
    });
    using ctx = setup([{ environmentId: envLocal, label: "本机", settings: initial }]);

    let resolveFirst!: (res: AsyncResult.AsyncResult<ServerSettings, Error>) => void;
    const firstPromise = new Promise<AsyncResult.AsyncResult<ServerSettings, Error>>((resolve) => {
      resolveFirst = resolve;
    });
    let savedSettings = initial;
    mocks.updateSettings
      .mockImplementationOnce(async (_req) => {
        const res = await firstPromise;
        if (res._tag === "Success") savedSettings = res.value;
        return res;
      })
      .mockImplementation(async (req) => {
        savedSettings = {
          ...savedSettings,
          projectSettingsOverrides: {
            ...savedSettings.projectSettingsOverrides,
            ...(req.input.patch
              .projectSettingsOverrides as ServerSettings["projectSettingsOverrides"]),
          },
        };
        return AsyncResult.success(savedSettings);
      });

    await using _screen = await render(
      <RegistryContext.Provider value={ctx.registry}>
        <ToastProvider timeout={0}>
          <ProjectMcpSettings members={[makeMember(envLocal, projLocal, "本机", "/local/repo")]} />
        </ToastProvider>
      </RegistryContext.Provider>,
    );

    // Inline list stays collapsed to one compact summary row until "管理" is clicked.
    expect(document.querySelector('[data-project-mcp-row="github"]')).toBeNull();
    await page.getByRole("button", { name: "管理默认工具" }).click();
    await expect.element(page.getByRole("dialog", { name: "默认工具" })).toBeVisible();

    await expect.element(page.getByText("项目自定义")).toBeVisible();
    expect(document.querySelector('[data-project-mcp-reset="github"]')).toBeNull();

    await page.getByRole("switch", { name: "切换 exa" }).click();
    await page.getByRole("switch", { name: "切换 github" }).click();

    expect(mocks.updateSettings).toHaveBeenCalledTimes(1);
    const firstPatchEntry =
      mocks.updateSettings.mock.calls[0]?.[0].input.patch.projectSettingsOverrides?.[projLocal];
    expect(firstPatchEntry).toEqual({
      defaultAutoPull: true,
      mcpServers: {
        github: customTransport,
        exa: { enabled: false },
      },
    });

    resolveFirst(
      AsyncResult.success({
        ...initial,
        projectSettingsOverrides: {
          [projLocal]: firstPatchEntry!,
        },
      }),
    );

    await vi.waitFor(() => expect(mocks.updateSettings).toHaveBeenCalledTimes(2));
    const secondPatchEntry =
      mocks.updateSettings.mock.calls[1]?.[0].input.patch.projectSettingsOverrides?.[projLocal];
    expect(secondPatchEntry).toEqual({
      defaultAutoPull: true,
      mcpServers: {
        github: { ...customTransport, enabled: false },
        exa: { enabled: false },
      },
    });

    await page.getByRole("button", { name: "恢复 exa 为默认" }).click();
    await vi.waitFor(() => expect(mocks.updateSettings).toHaveBeenCalledTimes(3));
    expect(
      mocks.updateSettings.mock.calls[2]?.[0].input.patch.projectSettingsOverrides?.[projLocal],
    ).toEqual({
      defaultAutoPull: true,
      mcpServers: {
        github: { ...customTransport, enabled: false },
      },
    });
  });

  it("renders project-level user, built-in, and Codex plugin Skills, auto-refreshes snapshots, supports Sidecar hybrid search and batch disabling, and preserves sibling settings", async () => {
    const searchBodies: Array<{
      readonly query: string;
      readonly kindFilter?: string;
      readonly candidates: ReadonlyArray<{
        readonly id: string;
        readonly kind: string;
        readonly name: string;
        readonly description?: string;
        readonly sourceLabel?: string;
      }>;
    }> = [];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/workbench/tools/translate-descriptions")) {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              translations: {
                "skill:agent-browser": "面向 AI 智能体的浏览器自动化命令行工具",
                "skill:openai-docs": "查询 OpenAI 与 Codex 官方文档",
                "skill:visualize:visualize": "将复杂概念转化为直观图表",
                "skill:anthropic-skills:pdf": "处理与生成 PDF 文档",
              },
              degraded: false,
              cachedCount: 0,
              translatedCount: 4,
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/workbench/tools/search")) {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as (typeof searchBodies)[number];
        searchBodies.push(parsed);
        if (parsed.query === "文档处理") {
          return new Response(
            JSON.stringify({
              ok: true,
              data: {
                query: parsed.query,
                mode: "hybrid",
                degraded: false,
                items: [
                  {
                    id: "skill:anthropic-skills:pdf",
                    kind: "skill",
                    name: "anthropic-skills:pdf",
                    matchKind: "semantic",
                    similarity: 0.85,
                    snippet: "Create and edit PDF files",
                  },
                ],
                probingMcpNames: [],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (parsed.query === "Claude") {
          return new Response(
            JSON.stringify({
              ok: true,
              data: {
                query: parsed.query,
                mode: "hybrid",
                degraded: false,
                items: [
                  {
                    id: "skill:anthropic-skills:pdf",
                    kind: "skill",
                    name: "anthropic-skills:pdf",
                    matchKind: "lexical",
                    similarity: null,
                    snippet: "Create and edit PDF files",
                  },
                ],
                probingMcpNames: [],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              query: parsed.query,
              mode: "hybrid",
              degraded: false,
              items: [],
              probingMcpNames: [],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true, data: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const initial: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      mcpGatewayEnabled: false,
      projectSettingsOverrides: {
        [projLocal]: {
          defaultAutoPull: true,
        },
      },
    };
    const codexProvider = makeProvider("codex", [
      {
        name: "agent-browser",
        path: "/home/u/.codex/skills/agent-browser/SKILL.md",
        description: "Browser automation CLI for AI agents",
        scope: "user",
      },
      {
        name: "openai-docs",
        path: "/home/u/.codex/skills/.system/openai-docs/SKILL.md",
        description: "Consult official OpenAI docs",
        scope: "system",
      },
      {
        name: "visualize:visualize",
        path: "/home/u/.codex/plugins/cache/openai-curated/visualize/SKILL.md",
        description: "Visualize ideas as structured diagrams",
        scope: "user",
      },
    ]);
    const claudeProvider = makeProvider("claudeAgent", [
      {
        name: "anthropic-skills:pdf",
        path: "/home/u/.claude/skills/synced/org_acc/pdf/SKILL.md",
        description: "Create and edit PDF files",
        scope: "user",
      },
      {
        name: "plug:tool",
        path: "/home/u/.claude/plugins/plug/skills/tool/SKILL.md",
        description: "Plugin managed skill",
        scope: "plugin",
      },
    ]);
    const antigravityProvider = makeProvider("antigravity", [
      {
        name: "antigravity-guide",
        path: "/home/u/antigravity-acp/builtin/skills/antigravity-guide/SKILL.md",
        description: "Antigravity built-in",
        scope: "system",
      },
    ]);

    using ctx = setup([
      {
        environmentId: envLocal,
        label: "本机",
        settings: initial,
        providers: [codexProvider, claudeProvider, antigravityProvider],
        scopes: [AuthSettingsWriteScope],
      },
    ]);
    mocks.snapshotRefresh.mockImplementation((input) => ({
      refresh: () => {},
      scanning: input.instanceId === claudeProvider.instanceId,
    }));
    let saved = initial;
    mocks.updateSettings.mockImplementation(async (req) => {
      saved = {
        ...saved,
        projectSettingsOverrides: {
          ...saved.projectSettingsOverrides,
          ...(req.input.patch
            .projectSettingsOverrides as ServerSettings["projectSettingsOverrides"]),
        },
      };
      return AsyncResult.success(saved);
    });

    await using _screen = await render(
      <RegistryContext.Provider value={ctx.registry}>
        <ToastProvider timeout={0}>
          <ProjectMcpSettings members={[makeMember(envLocal, projLocal, "本机", "/local/repo")]} />
        </ToastProvider>
      </RegistryContext.Provider>,
    );

    // Auto-refreshes workspace snapshots for enabled Claude, Codex, and local Antigravity providers.
    expect(mocks.snapshotRefresh).toHaveBeenCalledWith({
      environmentId: envLocal,
      gitCwd: "/local/repo",
      instanceId: codexProvider.instanceId,
    });
    expect(mocks.snapshotRefresh).toHaveBeenCalledWith({
      environmentId: envLocal,
      gitCwd: "/local/repo",
      instanceId: claudeProvider.instanceId,
    });
    expect(mocks.snapshotRefresh).toHaveBeenCalledWith({
      environmentId: envLocal,
      gitCwd: "/local/repo",
      instanceId: antigravityProvider.instanceId,
    });

    // Compact summary row distinguishes regular and built-in (including Codex plugin) skill counts.
    await expect.element(page.getByText("1 个 Skill（已开 1） · 3 个内置（已开 3）")).toBeVisible();

    await page.getByRole("button", { name: "管理默认工具" }).click();

    // Subtle scanning indicator appears inside dialog while Claude snapshot is scanning.
    await expect.element(page.getByText("正在扫描项目 Skill…")).toBeVisible();

    // User skill + Claude synced built-ins are visible by default (Claude pill active);
    // Codex built-ins stay hidden until switching pills; Claude plugin & Antigravity built-in stay excluded.
    expect(document.querySelector('[data-project-skill-row="plug:tool"]')).toBeNull();
    expect(document.querySelector('[data-project-skill-row="antigravity-guide"]')).toBeNull();
    expect(
      document.querySelector(
        '[data-project-tools-group="skill"] [data-project-skill-row="visualize:visualize"]',
      ),
    ).toBeNull();
    expect(
      document.querySelector(
        '[data-project-tools-group="builtin"] [data-project-skill-row="anthropic-skills:pdf"]',
      ),
    ).not.toBeNull();
    expect(
      document.querySelector(
        '[data-project-tools-group="builtin"] [data-project-skill-row="openai-docs"]',
      ),
    ).toBeNull();
    await expect.element(page.getByText("面向 AI 智能体的浏览器自动化命令行工具")).toBeVisible();
    await expect.element(page.getByText("处理与生成 PDF 文档")).toBeVisible();

    // Switching to Codex pill reveals Codex .system & plugin built-ins in 内置 group with Chinese descriptions.
    await page.getByRole("tab", { name: /^Codex/ }).click();
    expect(
      document.querySelector(
        '[data-project-tools-group="builtin"] [data-project-skill-row="visualize:visualize"]',
      ),
    ).not.toBeNull();
    expect(
      document.querySelector(
        '[data-project-tools-group="builtin"] [data-project-skill-row="openai-docs"]',
      ),
    ).not.toBeNull();
    expect(
      document.querySelector(
        '[data-project-tools-group="builtin"] [data-project-skill-row="anthropic-skills:pdf"]',
      ),
    ).toBeNull();
    await expect.element(page.getByText("查询 OpenAI 与 Codex 官方文档")).toBeVisible();
    await expect.element(page.getByText("将复杂概念转化为直观图表")).toBeVisible();
    await page.getByRole("tab", { name: /^Claude/ }).click();

    // Toggling user skill off writes disabledSkills: { agent-browser: true } while preserving defaultAutoPull.
    const skillSwitch = page.getByRole("switch", { name: "切换 Skill agent-browser" });
    await expect.element(skillSwitch).toHaveAttribute("aria-checked", "true");
    await skillSwitch.click();
    await vi.waitFor(() => expect(mocks.updateSettings).toHaveBeenCalledTimes(1));
    expect(
      mocks.updateSettings.mock.calls[0]?.[0].input.patch.projectSettingsOverrides?.[projLocal],
    ).toEqual({
      defaultAutoPull: true,
      disabledSkills: { "agent-browser": true },
    });

    // Resetting user skill removes disabledSkills while keeping defaultAutoPull.
    await page.getByRole("button", { name: "恢复 Skill agent-browser 为默认" }).click();
    await vi.waitFor(() => expect(mocks.updateSettings).toHaveBeenCalledTimes(2));
    expect(
      mocks.updateSettings.mock.calls[1]?.[0].input.patch.projectSettingsOverrides?.[projLocal],
    ).toEqual({
      defaultAutoPull: true,
    });

    // Natural-language Chinese semantic query matches anthropic-skills:pdf via Sidecar with 语义 85% badge
    // while sending original English descriptions to Sidecar for stable embedding cache hashes.
    const searchInput = page.getByLabelText("筛选默认 MCP 或 Skill");
    await searchInput.fill("文档处理");
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(searchBodies.length).toBe(1));
    expect(searchBodies[0]?.kindFilter).toBe("all");
    expect(
      searchBodies[0]?.candidates.find((c) => c.id === "skill:anthropic-skills:pdf"),
    ).toMatchObject({
      description: "Create and edit PDF files",
      sourceLabel: "Claude 内置",
    });
    await expect.element(page.getByText("语义 85%")).toBeVisible();
    expect(document.querySelector('[data-project-skill-row="openai-docs"]')).toBeNull();
    expect(
      document.querySelector('[data-project-skill-row="anthropic-skills:pdf"]'),
    ).not.toBeNull();

    // Clear search and switch to 内置 tab + 全部 pill, then disable all built-in skills in one atomic RPC call.
    await page.getByRole("button", { name: "清空筛选" }).click();
    await page.getByRole("button", { name: "内置", exact: true }).click();
    expect(document.querySelector('[data-project-tools-group="skill"]')).toBeNull();
    await page.getByRole("tab", { name: /^全部/ }).click();
    await page.getByRole("button", { name: "全部关闭内置 Skill" }).click();
    await vi.waitFor(() => expect(mocks.updateSettings).toHaveBeenCalledTimes(3));
    expect(
      mocks.updateSettings.mock.calls[2]?.[0].input.patch.projectSettingsOverrides?.[projLocal],
    ).toEqual({
      defaultAutoPull: true,
      disabledSkills: {
        "anthropic-skills:pdf": true,
        "openai-docs": true,
        "visualize:visualize": true,
      },
    });

    // Reset all built-ins back to inherited defaults in one atomic call.
    await page.getByRole("button", { name: "恢复全部内置 Skill 为默认" }).click();
    await vi.waitFor(() => expect(mocks.updateSettings).toHaveBeenCalledTimes(4));
    expect(
      mocks.updateSettings.mock.calls[3]?.[0].input.patch.projectSettingsOverrides?.[projLocal],
    ).toEqual({
      defaultAutoPull: true,
    });

    // Searching by provider name ("Claude") on 内置 tab sends kindFilter: "skill" with only built-in candidates
    // and scopes batch disable to only Claude's built-in skills.
    await searchInput.fill("Claude");
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(searchBodies.length).toBe(2));
    expect(searchBodies[1]?.kindFilter).toBe("skill");
    expect(searchBodies[1]?.candidates.map((c) => c.name)).toEqual([
      "anthropic-skills:pdf",
      "openai-docs",
      "visualize:visualize",
    ]);
    await vi.waitFor(() => {
      expect(document.querySelector('[data-project-skill-row="openai-docs"]')).toBeNull();
      expect(
        document.querySelector('[data-project-skill-row="anthropic-skills:pdf"]'),
      ).not.toBeNull();
    });
    await expect.element(page.getByText("匹配")).toBeVisible();
    await page.getByRole("button", { name: "关闭当前筛选的内置 Skill" }).click();
    await vi.waitFor(() => expect(mocks.updateSettings).toHaveBeenCalledTimes(5));
    expect(
      mocks.updateSettings.mock.calls[4]?.[0].input.patch.projectSettingsOverrides?.[projLocal],
    ).toEqual({
      defaultAutoPull: true,
      disabledSkills: {
        "anthropic-skills:pdf": true,
      },
    });
    vi.restoreAllMocks();
  });

  it("uses local lexical fallback on remote environments without calling Sidecar search endpoint", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const claudeProvider = makeProvider("claudeAgent", [
      {
        name: "anthropic-skills:pdf",
        path: "/home/u/.claude/skills/synced/org_acc/pdf/SKILL.md",
        description: "Create and edit PDF files",
        scope: "user",
      },
    ]);
    const codexProvider = makeProvider("codex", [
      {
        name: "openai-docs",
        path: "/home/u/.codex/skills/.system/openai-docs/SKILL.md",
        description: "Consult official OpenAI docs",
        scope: "system",
      },
    ]);

    using remoteCtx = setup([
      {
        environmentId: envRemote,
        label: "开发机",
        settings: makeSettingsWithMcps(),
        providers: [claudeProvider, codexProvider],
        scopes: [AuthSettingsWriteScope],
      },
    ]);

    await using _screen = await render(
      <RegistryContext.Provider value={remoteCtx.registry}>
        <ToastProvider timeout={0}>
          <ProjectMcpSettings
            members={[makeMember(envRemote, projRemote, "开发机", "/remote/repo")]}
          />
        </ToastProvider>
      </RegistryContext.Provider>,
    );

    await page.getByRole("button", { name: "管理默认工具" }).click();
    expect(document.querySelector('[data-project-tools-antigravity-note="true"]')).toBeNull();
    const searchInput = page.getByLabelText("筛选默认 MCP 或 Skill");
    await searchInput.fill("Claude");
    await userEvent.keyboard("{Enter}");

    await vi.waitFor(() => {
      expect(document.querySelector('[data-project-skill-row="openai-docs"]')).toBeNull();
      expect(
        document.querySelector('[data-project-skill-row="anthropic-skills:pdf"]'),
      ).not.toBeNull();
    });
    await expect.element(page.getByText("匹配")).toBeVisible();
    expect(document.querySelector('[data-project-mcp-row="exa"]')).toBeNull();
    expect(
      fetchSpy.mock.calls.some(([input]) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        return url.includes("/api/workbench/tools/search");
      }),
    ).toBe(false);
    vi.restoreAllMocks();
  });

  it("enforces managed policy lock and checks required scopes accurately inside modal", async () => {
    const withTransport = makeSettingsWithMcps({
      projectSettingsOverrides: {
        [projLocal]: {
          mcpServers: {
            [McpServerName.make("github")]: {
              enabled: true,
              transport: { type: "stdio", command: "node", args: ["g.js"], env: [] },
            },
          },
        },
      },
    });
    using lockedCtx = setup([
      {
        environmentId: envLocal,
        label: "本机",
        settings: withTransport,
        scopes: [AuthSettingsWriteScope],
        policy: {
          organization: "Acme Corp",
          lockedSettings: ["mcpServers.exa"],
        },
      },
    ]);

    await using _screen = await render(
      <RegistryContext.Provider value={lockedCtx.registry}>
        <ToastProvider timeout={0}>
          <ProjectMcpSettings members={[makeMember(envLocal, projLocal, "本机", "/local/repo")]} />
        </ToastProvider>
      </RegistryContext.Provider>,
    );

    await page.getByRole("button", { name: "管理默认工具" }).click();

    await expect.element(page.getByText("由 Acme Corp 管理")).toBeVisible();
    await expect.element(page.getByRole("switch", { name: "切换 exa" })).toBeDisabled();
    await expect
      .element(page.getByText("缺少提供方管理权限，无法修改含自定义配置的 MCP"))
      .toBeVisible();
    await expect.element(page.getByRole("switch", { name: "切换 github" })).toBeDisabled();
  });

  it("shows error toast and reverts optimistic toggle state when server rejects", async () => {
    using editableCtx = setup([
      {
        environmentId: envLocal,
        label: "本机",
        settings: makeSettingsWithMcps(),
        scopes: [AuthSettingsWriteScope],
      },
    ]);
    mocks.updateSettings.mockResolvedValueOnce(
      AsyncResult.failure(Cause.fail(new Error("Settings write denied"))),
    );

    await using _screen = await render(
      <RegistryContext.Provider value={editableCtx.registry}>
        <ToastProvider timeout={0}>
          <ProjectMcpSettings members={[makeMember(envLocal, projLocal, "本机", "/local/repo")]} />
        </ToastProvider>
      </RegistryContext.Provider>,
    );

    await page.getByRole("button", { name: "管理默认工具" }).click();

    const exaSwitch = page.getByRole("switch", { name: "切换 exa" });
    await expect.element(exaSwitch).toHaveAttribute("aria-checked", "true");
    await exaSwitch.click();

    await expect.element(page.getByText("无法更新 exa")).toBeVisible();
    await expect.element(exaSwitch).toHaveAttribute("aria-checked", "true");
  });

  it("shows compact summary row in settings, degrades cleanly on Sidecar search error, and filters all tools inside modal", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Sidecar unavailable"));
    const fourServers = makeSettingsWithMcps({
      mcpServers: {
        [McpServerName.make("alpha")]: {
          enabled: true,
          transport: { type: "http", url: "https://alpha.example/mcp", headers: [] },
        },
        [McpServerName.make("beta")]: {
          enabled: true,
          transport: { type: "http", url: "https://beta.example/mcp", headers: [] },
        },
        [McpServerName.make("gamma")]: {
          enabled: false,
          transport: { type: "http", url: "https://gamma.example/mcp", headers: [] },
        },
        [McpServerName.make("zeta")]: {
          enabled: true,
          transport: { type: "stdio", command: "npx", args: ["-y", "zeta"], env: [] },
        },
      },
    });
    using foldCtx = setup([
      {
        environmentId: envLocal,
        label: "本机",
        settings: fourServers,
        scopes: [AuthSettingsWriteScope],
      },
    ]);

    await using _screen = await render(
      <RegistryContext.Provider value={foldCtx.registry}>
        <ToastProvider timeout={0}>
          <ProjectMcpSettings members={[makeMember(envLocal, projLocal, "本机", "/local/repo")]} />
        </ToastProvider>
      </RegistryContext.Provider>,
    );

    // Inline list is not rendered directly on the Project Settings page.
    expect(document.querySelectorAll("[data-project-mcp-row]").length).toBe(0);
    await expect.element(page.getByText("4 个 MCP（已开 3）")).toBeVisible();

    await page.getByRole("button", { name: "管理默认工具" }).click();
    expect(
      [...document.querySelectorAll<HTMLElement>("[data-project-mcp-row]")].map(
        (el) => el.dataset.projectMcpRow,
      ),
    ).toEqual(["alpha", "beta", "gamma", "zeta"]);

    await page.getByLabelText("筛选默认 MCP 或 Skill").fill("zeta");
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() =>
      expect(
        [...document.querySelectorAll<HTMLElement>("[data-project-mcp-row]")].map(
          (el) => el.dataset.projectMcpRow,
        ),
      ).toEqual(["zeta"]),
    );
    await expect.element(page.getByText("精确")).toBeVisible();
    vi.restoreAllMocks();
  });

  it("renders Claude binary-bundled skills, Codex machine-union plugin skills, manual-only and alias-collision badges, and Antigravity capability notice", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ ok: true, data: { translations: {}, degraded: false } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    const initial: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      mcpGatewayEnabled: false,
      projectSettingsOverrides: {
        [projLocal]: {
          defaultAutoPull: true,
        },
      },
    };
    const codexProvider = makeProvider(
      "codex",
      [
        {
          name: "skill-creator",
          path: "/home/u/.codex/skills/.system/skill-creator/SKILL.md",
          description: "Create new skills",
          scope: "system",
        },
        {
          name: "curated-remote:design",
          path: "/home/u/.codex/plugins/cache/openai-curated/design/SKILL.md",
          description: "Remote curated plugin missing from workspace snapshot",
          scope: "user",
        },
      ],
      {
        workspaceSnapshots: [
          {
            cwd: "/local/repo",
            checkedAt: "2026-12-07T15:00:00.000Z",
            slashCommands: [],
            skills: [
              {
                name: "skill-creator",
                path: "/home/u/.codex/skills/.system/skill-creator/SKILL.md",
                description: "Create new skills",
                scope: "system",
              },
            ],
          },
        ],
      },
    );
    const claudeProvider = makeProvider(
      "claudeAgent",
      [
        {
          name: "anthropic-skills:skill-creator",
          path: "/home/u/.claude/skills/synced/org/skill-creator/SKILL.md",
          description: "Claude synced skill creator",
          scope: "user",
        },
        {
          name: "release-prod",
          path: "/home/u/.claude/skills/release-prod/SKILL.md",
          description: "Manual release command",
          scope: "user",
          userInvocationOnly: true,
        },
      ],
      {
        slashCommands: [
          { name: "simplify", description: "Review changed code for reuse and quality" },
          { name: "compact", description: "Compact thread" },
        ],
      },
    );
    const antigravityProvider = makeProvider("antigravity", []);

    using ctx = setup([
      {
        environmentId: envLocal,
        label: "本机",
        settings: initial,
        providers: [codexProvider, claudeProvider, antigravityProvider],
        scopes: [AuthSettingsWriteScope],
      },
    ]);
    let saved = initial;
    mocks.updateSettings.mockImplementation(async (req) => {
      saved = {
        ...saved,
        projectSettingsOverrides: {
          ...saved.projectSettingsOverrides,
          ...(req.input.patch
            .projectSettingsOverrides as ServerSettings["projectSettingsOverrides"]),
        },
      };
      return AsyncResult.success(saved);
    });

    await using _screen = await render(
      <RegistryContext.Provider value={ctx.registry}>
        <ToastProvider timeout={0}>
          <ProjectMcpSettings members={[makeMember(envLocal, projLocal, "本机", "/local/repo")]} />
        </ToastProvider>
      </RegistryContext.Provider>,
    );

    await page.getByRole("button", { name: "管理默认工具" }).click();

    // Antigravity capability notice reflects local .agent/skills.json sync support.
    const antigravityNote = document.querySelector('[data-project-tools-antigravity-note="true"]');
    expect(antigravityNote?.textContent).toBe(
      "Antigravity 用户 Skill 下轮生效；新建 worktree 首轮不自动同步",
    );

    // Claude binary-bundled `simplify` (ignoring `compact`) appears immediately on default Claude pill;
    // switching to 全部 reveals Codex machine-union `curated-remote:design` and `skill-creator` as well.
    expect(document.querySelector('[data-project-skill-row="compact"]')).toBeNull();
    expect(
      document.querySelector(
        '[data-project-tools-group="builtin"] [data-project-skill-row="simplify"]',
      ),
    ).not.toBeNull();
    await page.getByRole("tab", { name: /^全部/ }).click();
    expect(
      document.querySelector(
        '[data-project-tools-group="builtin"] [data-project-skill-row="curated-remote:design"]',
      ),
    ).not.toBeNull();

    // Manual-only and alias-collision badges render on the exact expected rows.
    expect(
      document.querySelector(
        '[data-project-skill-row="release-prod"] [data-project-skill-manual-only="true"]',
      )?.textContent,
    ).toBe("仅手动");
    expect(
      document.querySelector(
        '[data-project-skill-row="skill-creator"] [data-project-skill-alias-collision="true"]',
      )?.textContent,
    ).toBe("含同名联动");
    expect(
      document.querySelector(
        '[data-project-skill-row="anthropic-skills:skill-creator"] [data-project-skill-alias-collision="true"]',
      ),
    ).toBeNull();

    // Opening detail dialog on binary-bundled `simplify` (no local SKILL.md) shows the built-in notice cleanly.
    await page.getByRole("button", { name: "查看 Skill simplify 详情" }).click();
    const detailDialog = page.getByRole("dialog", { name: "Skill 详情：simplify" });
    await expect.element(detailDialog).toBeVisible();
    await expect
      .element(detailDialog.getByText("该 Skill 为内置技能，无独立本地 SKILL.md 文件。"))
      .toBeVisible();
    await expect
      .element(detailDialog.getByText("Review changed code for reuse and quality"))
      .toBeVisible();
    await detailDialog.getByRole("button", { name: "关闭 Skill 详情" }).click();

    // Toggling `simplify` individually and batch-disabling built-in skills both work cleanly.
    await page.getByRole("switch", { name: "切换 Skill simplify" }).click();
    await vi.waitFor(() => expect(mocks.updateSettings).toHaveBeenCalledTimes(1));
    expect(
      mocks.updateSettings.mock.calls[0]?.[0].input.patch.projectSettingsOverrides?.[projLocal],
    ).toEqual({
      defaultAutoPull: true,
      disabledSkills: { simplify: true },
    });

    await page.getByRole("button", { name: "全部关闭内置 Skill" }).click();
    await vi.waitFor(() => expect(mocks.updateSettings).toHaveBeenCalledTimes(2));
    expect(
      mocks.updateSettings.mock.calls[1]?.[0].input.patch.projectSettingsOverrides?.[projLocal],
    ).toEqual({
      defaultAutoPull: true,
      disabledSkills: {
        "anthropic-skills:skill-creator": true,
        "curated-remote:design": true,
        simplify: true,
        "skill-creator": true,
      },
    });
    vi.restoreAllMocks();
  });

  it("separates Claude and Codex built-ins via segmented pills inside one built-in card, scopes batch actions per pill, and auto-falls back on cross-provider search", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/workbench/tools/translate-descriptions")) {
        return new Response(
          JSON.stringify({
            ok: true,
            data: { translations: {}, degraded: false, cachedCount: 0, translatedCount: 0 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/workbench/tools/search")) {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as { readonly query: string };
        if (parsed.query === "openai-docs") {
          return new Response(
            JSON.stringify({
              ok: true,
              data: {
                query: parsed.query,
                mode: "hybrid",
                degraded: false,
                items: [
                  {
                    id: "skill:openai-docs",
                    kind: "skill",
                    name: "openai-docs",
                    matchKind: "exact",
                    similarity: null,
                    snippet: "Consult official OpenAI docs",
                  },
                ],
                probingMcpNames: [],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              query: parsed.query,
              mode: "hybrid",
              degraded: false,
              items: [],
              probingMcpNames: [],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true, data: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const initial = makeSettingsWithMcps({
      projectSettingsOverrides: {
        [projLocal]: {
          defaultAutoPull: true,
        },
      },
    });
    const claudeProvider = makeProvider(
      "claudeAgent",
      [
        {
          name: "anthropic-skills:pdf",
          path: "/home/u/.claude/skills/synced/org_acc/pdf/SKILL.md",
          description: "Create and edit PDF files",
          scope: "user",
        },
      ],
      {
        slashCommands: [{ name: "simplify", description: "Simplify changed code" }],
      },
    );
    const codexProvider = makeProvider("codex", [
      {
        name: "agent-browser",
        path: "/home/u/.codex/skills/agent-browser/SKILL.md",
        description: "Browser automation CLI",
        scope: "user",
      },
      {
        name: "openai-docs",
        path: "/home/u/.codex/skills/.system/openai-docs/SKILL.md",
        description: "Consult official OpenAI docs",
        scope: "system",
      },
      {
        name: "visualize:visualize",
        path: "/home/u/.codex/plugins/cache/openai-curated/visualize/SKILL.md",
        description: "Visualize concepts",
        scope: "user",
      },
    ]);

    using ctx = setup([
      {
        environmentId: envLocal,
        label: "本机",
        settings: initial,
        providers: [claudeProvider, codexProvider],
        scopes: [AuthSettingsWriteScope],
      },
    ]);
    let saved = initial;
    mocks.updateSettings.mockImplementation(async (req) => {
      saved = {
        ...saved,
        projectSettingsOverrides: {
          ...saved.projectSettingsOverrides,
          ...(req.input.patch
            .projectSettingsOverrides as ServerSettings["projectSettingsOverrides"]),
        },
      };
      return AsyncResult.success(saved);
    });

    await using _screen = await render(
      <RegistryContext.Provider value={ctx.registry}>
        <ToastProvider timeout={0}>
          <ProjectMcpSettings members={[makeMember(envLocal, projLocal, "本机", "/local/repo")]} />
        </ToastProvider>
      </RegistryContext.Provider>,
    );

    await page.getByRole("button", { name: "管理默认工具" }).click();

    // Top filter stays cleanly at 4 tabs (全部 | MCP | Skill | 内置) with one unified built-in card.
    expect(
      [...document.querySelectorAll<HTMLElement>("[data-project-tools-filter]")].map((el) =>
        el.textContent?.trim(),
      ),
    ).toEqual(["全部", "MCP", "Skill", "内置"]);
    expect(document.querySelectorAll('[data-project-tools-group="builtin"]').length).toBe(1);

    const claudePill = page.getByRole("tab", { name: /^Claude/ });
    const codexPill = page.getByRole("tab", { name: /^Codex/ });
    const allPill = page.getByRole("tab", { name: /^全部/ });
    await expect.element(claudePill).toHaveAttribute("aria-selected", "true");
    await expect.element(codexPill).toHaveAttribute("aria-selected", "false");
    await expect.element(allPill).toHaveAttribute("aria-selected", "false");

    // Default Claude pill shows only Claude built-ins WITHOUT redundant per-row Claude badges.
    expect(
      [
        ...document.querySelectorAll<HTMLElement>(
          '[data-project-tools-group="builtin"] [data-project-skill-row]',
        ),
      ].map((el) => el.dataset.projectSkillRow),
    ).toEqual(["anthropic-skills:pdf", "simplify"]);
    expect(
      document.querySelectorAll(
        '[data-project-tools-group="builtin"] [data-project-skill-provider]',
      ).length,
    ).toBe(0);

    // Clicking 全部关闭 while on Claude pill disables ONLY Claude built-ins in 1 atomic patch.
    await page.getByRole("button", { name: "关闭 Claude 内置 Skill" }).click();
    await vi.waitFor(() => expect(mocks.updateSettings).toHaveBeenCalledTimes(1));
    expect(
      mocks.updateSettings.mock.calls[0]?.[0].input.patch.projectSettingsOverrides?.[projLocal],
    ).toEqual({
      defaultAutoPull: true,
      disabledSkills: {
        "anthropic-skills:pdf": true,
        simplify: true,
      },
    });

    // Reset Claude built-ins back to default before verifying Codex-only batch disable.
    await page.getByRole("button", { name: "恢复 Claude 内置 Skill 为默认" }).click();
    await vi.waitFor(() => expect(mocks.updateSettings).toHaveBeenCalledTimes(2));
    expect(
      mocks.updateSettings.mock.calls[1]?.[0].input.patch.projectSettingsOverrides?.[projLocal],
    ).toEqual({
      defaultAutoPull: true,
    });

    // Switching to Codex pill shows only Codex built-ins WITHOUT redundant per-row Codex badges.
    await codexPill.click();
    await expect.element(codexPill).toHaveAttribute("aria-selected", "true");
    expect(
      [
        ...document.querySelectorAll<HTMLElement>(
          '[data-project-tools-group="builtin"] [data-project-skill-row]',
        ),
      ].map((el) => el.dataset.projectSkillRow),
    ).toEqual(["openai-docs", "visualize:visualize"]);
    expect(
      document.querySelectorAll(
        '[data-project-tools-group="builtin"] [data-project-skill-provider]',
      ).length,
    ).toBe(0);

    // Clicking 全部关闭 while on Codex pill disables ONLY Codex built-ins in 1 atomic patch.
    await page.getByRole("button", { name: "关闭 Codex 内置 Skill" }).click();
    await vi.waitFor(() => expect(mocks.updateSettings).toHaveBeenCalledTimes(3));
    expect(
      mocks.updateSettings.mock.calls[2]?.[0].input.patch.projectSettingsOverrides?.[projLocal],
    ).toEqual({
      defaultAutoPull: true,
      disabledSkills: {
        "openai-docs": true,
        "visualize:visualize": true,
      },
    });

    // Also disable Claude built-ins, then switch to 全部 pill and verify badges + atomic reset of all built-ins.
    await claudePill.click();
    await page.getByRole("button", { name: "关闭 Claude 内置 Skill" }).click();
    await vi.waitFor(() => expect(mocks.updateSettings).toHaveBeenCalledTimes(4));

    await allPill.click();
    await expect.element(allPill).toHaveAttribute("aria-selected", "true");
    expect(
      [
        ...document.querySelectorAll<HTMLElement>(
          '[data-project-tools-group="builtin"] [data-project-skill-row]',
        ),
      ].map((el) => el.dataset.projectSkillRow),
    ).toEqual(["anthropic-skills:pdf", "openai-docs", "simplify", "visualize:visualize"]);
    expect(
      document.querySelector(
        '[data-project-skill-row="anthropic-skills:pdf"] [data-project-skill-provider="Claude"]',
      )?.textContent,
    ).toBe("Claude");
    expect(
      document.querySelector(
        '[data-project-skill-row="openai-docs"] [data-project-skill-provider="Codex"]',
      )?.textContent,
    ).toBe("Codex");

    await page.getByRole("button", { name: "恢复全部内置 Skill 为默认" }).click();
    await vi.waitFor(() => expect(mocks.updateSettings).toHaveBeenCalledTimes(5));
    expect(
      mocks.updateSettings.mock.calls[4]?.[0].input.patch.projectSettingsOverrides?.[projLocal],
    ).toEqual({
      defaultAutoPull: true,
    });

    // Searching a Codex-only skill while Claude pill is selected auto-falls back to 全部 so matches are never hidden.
    await claudePill.click();
    await expect.element(claudePill).toHaveAttribute("aria-selected", "true");
    const searchInput = page.getByLabelText("筛选默认 MCP 或 Skill");
    await searchInput.fill("openai-docs");
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => {
      expect(
        document.querySelector(
          '[data-project-tools-group="builtin"] [data-project-skill-row="openai-docs"]',
        ),
      ).not.toBeNull();
    });
    await expect.element(allPill).toHaveAttribute("aria-selected", "true");
    expect(
      document.querySelector(
        '[data-project-skill-row="openai-docs"] [data-project-skill-provider="Codex"]',
      )?.textContent,
    ).toBe("Codex");

    // Clearing search restores the user's selected Claude pill cleanly.
    await page.getByRole("button", { name: "清空筛选" }).click();
    await expect.element(claudePill).toHaveAttribute("aria-selected", "true");
    expect(
      document.querySelector(
        '[data-project-tools-group="builtin"] [data-project-skill-row="openai-docs"]',
      ),
    ).toBeNull();
    vi.restoreAllMocks();
  });

  it("omits the built-in provider pill switcher when only one provider has built-in skills", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ ok: true, data: { translations: {}, degraded: false } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    const codexOnly = makeProvider("codex", [
      {
        name: "openai-docs",
        path: "/home/u/.codex/skills/.system/openai-docs/SKILL.md",
        description: "Consult official OpenAI docs",
        scope: "system",
      },
    ]);

    using ctx = setup([
      {
        environmentId: envLocal,
        label: "本机",
        settings: DEFAULT_SERVER_SETTINGS,
        providers: [codexOnly],
        scopes: [AuthSettingsWriteScope],
      },
    ]);

    await using _screen = await render(
      <RegistryContext.Provider value={ctx.registry}>
        <ToastProvider timeout={0}>
          <ProjectMcpSettings members={[makeMember(envLocal, projLocal, "本机", "/local/repo")]} />
        </ToastProvider>
      </RegistryContext.Provider>,
    );

    await page.getByRole("button", { name: "管理默认工具" }).click();
    await expect.element(page.getByText("内置 Skill（Codex）")).toBeVisible();
    expect(document.querySelector('[role="tablist"]')).toBeNull();
    expect(
      document.querySelector(
        '[data-project-tools-group="builtin"] [data-project-skill-row="openai-docs"]',
      ),
    ).not.toBeNull();
    expect(
      document.querySelectorAll(
        '[data-project-tools-group="builtin"] [data-project-skill-provider]',
      ).length,
    ).toBe(0);
    vi.restoreAllMocks();
  });

  it("detects Codex manual-only skills via Sidecar skill-policies endpoint inside project tools modal", async () => {
    const manualPath = "/home/u/.codex/skills/hindsight-mem-page/SKILL.md";
    const autoPath = "/home/u/.codex/skills/brainstorming/SKILL.md";

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/workbench/tools/skill-policies")) {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              policiesByPath: {
                [manualPath]: { disableModelInvocation: true, codexManualOnly: true },
                [autoPath]: { disableModelInvocation: false, codexManualOnly: false },
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({ ok: true, data: { translations: {}, degraded: false } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const codexProvider = makeProvider("codex", [
      {
        name: "hindsight-mem-page",
        path: manualPath,
        description: "维护 Hindsight 知识页",
        scope: "user",
      },
      {
        name: "brainstorming",
        path: autoPath,
        description: "头脑风暴",
        scope: "user",
      },
    ]);

    using ctx = setup([
      {
        environmentId: envLocal,
        label: "本机",
        settings: DEFAULT_SERVER_SETTINGS,
        providers: [codexProvider],
        scopes: [AuthSettingsWriteScope],
      },
    ]);

    await using _screen = await render(
      <RegistryContext.Provider value={ctx.registry}>
        <ToastProvider timeout={0}>
          <ProjectMcpSettings members={[makeMember(envLocal, projLocal, "本机", "/local/repo")]} />
        </ToastProvider>
      </RegistryContext.Provider>,
    );

    await page.getByRole("button", { name: "管理默认工具" }).click();
    await vi.waitFor(() => {
      expect(
        document.querySelector(
          '[data-project-skill-row="hindsight-mem-page"] [data-project-skill-manual-only="true"]',
        )?.textContent,
      ).toBe("仅手动");
    });
    expect(
      document.querySelector(
        '[data-project-skill-row="brainstorming"] [data-project-skill-manual-only="true"]',
      ),
    ).toBeNull();
    vi.restoreAllMocks();
  });

  it("syncs project user skills to Antigravity on local workbench, shows warning/error toasts, and skips sync on remote environments", async () => {
    const syncCalls: Array<{
      readonly environmentId: string;
      readonly projectId: string;
      readonly disabledSkills?: readonly string[];
    }> = [];
    let syncMode: "ok" | "tracked" | "fail" = "ok";

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/workbench/tools/antigravity-skills-sync")) {
        const payload = JSON.parse(String(init?.body ?? "{}")) as {
          environmentId: string;
          projectId: string;
          disabledSkills?: string[];
        };
        syncCalls.push(payload);
        if (syncMode === "fail") {
          return new Response(
            JSON.stringify({ error: { code: "internal_error", message: "磁盘不可写" } }),
            { status: 500, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              projectId: payload.projectId,
              excludedSkills: payload.disabledSkills ?? [],
              syncedDirectories: syncMode === "tracked" ? [] : ["/local/repo"],
              unchangedDirectories: [],
              skippedTracked: syncMode === "tracked" ? ["/local/repo"] : [],
              failedDirectories: [],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({ ok: true, data: { translations: {}, degraded: false } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const antigravityLocal = makeProvider("antigravity", [
      {
        name: "impeccable",
        path: "/home/u/.gemini/config/skills/impeccable/SKILL.md",
        description: "Frontend design polish",
        scope: "user",
      },
      {
        name: "codexhost-delegation",
        path: "/home/u/.gemini/antigravity-cli/skills/codexhost-delegation/SKILL.md",
        description: "CLI-only skill",
        scope: "user",
      },
    ]);
    const claudeRemote = makeProvider("claudeAgent", [
      {
        name: "impeccable",
        path: "/remote/.claude/skills/impeccable/SKILL.md",
        description: "Frontend design polish",
        scope: "user",
      },
    ]);
    const antigravityRemote = makeProvider("antigravity", []);

    let localSaved: ServerSettings = DEFAULT_SERVER_SETTINGS;
    let remoteSaved: ServerSettings = DEFAULT_SERVER_SETTINGS;

    using ctx = setup([
      {
        environmentId: envLocal,
        label: "本机",
        settings: localSaved,
        providers: [antigravityLocal],
        scopes: [AuthSettingsWriteScope],
      },
      {
        environmentId: envRemote,
        label: "远程",
        settings: remoteSaved,
        providers: [claudeRemote, antigravityRemote],
        scopes: [AuthSettingsWriteScope],
      },
    ]);

    mocks.updateSettings.mockImplementation(async (req) => {
      if (req.environmentId === envLocal) {
        localSaved = {
          ...localSaved,
          projectSettingsOverrides: {
            ...localSaved.projectSettingsOverrides,
            ...(req.input.patch
              .projectSettingsOverrides as ServerSettings["projectSettingsOverrides"]),
          },
        };
        return AsyncResult.success(localSaved);
      }
      remoteSaved = {
        ...remoteSaved,
        projectSettingsOverrides: {
          ...remoteSaved.projectSettingsOverrides,
          ...(req.input.patch
            .projectSettingsOverrides as ServerSettings["projectSettingsOverrides"]),
        },
      };
      return AsyncResult.success(remoteSaved);
    });

    await using _screen = await render(
      <RegistryContext.Provider value={ctx.registry}>
        <ToastProvider timeout={0}>
          <ProjectMcpSettings
            members={[
              makeMember(envLocal, projLocal, "本机", "/local/repo"),
              makeMember(envRemote, projRemote, "远程", "/remote/repo"),
            ]}
          />
        </ToastProvider>
      </RegistryContext.Provider>,
    );

    // 1. Open local member dialog: Antigravity-only config/skills user skill appears, CLI-only skill is excluded.
    await page.getByRole("button", { name: "管理默认工具 (本机)" }).click();
    expect(document.querySelector('[data-project-skill-row="impeccable"]')).not.toBeNull();
    expect(document.querySelector('[data-project-skill-row="codexhost-delegation"]')).toBeNull();
    expect(
      document.querySelector('[data-project-tools-antigravity-note="true"]')?.textContent,
    ).toBe("Antigravity 用户 Skill 下轮生效；新建 worktree 首轮不自动同步");

    // Toggle off -> triggers local Antigravity sync with ["impeccable"].
    await page.getByRole("switch", { name: "切换 Skill impeccable (本机)" }).click();
    await vi.waitFor(() => expect(syncCalls).toHaveLength(1));
    expect(syncCalls[0]).toEqual({
      environmentId: envLocal,
      projectId: projLocal,
      disabledSkills: ["impeccable"],
    });

    // Toggle back on with skippedTracked -> shows warning toast.
    syncMode = "tracked";
    await page.getByRole("switch", { name: "切换 Skill impeccable (本机)" }).click();
    await vi.waitFor(() => expect(syncCalls).toHaveLength(2));
    expect(syncCalls[1]).toEqual({
      environmentId: envLocal,
      projectId: projLocal,
      disabledSkills: [],
    });
    await expect.element(page.getByText("部分目录未同步到 Antigravity")).toBeVisible();

    // Toggle off again with failure -> shows error toast.
    syncMode = "fail";
    await page.getByRole("switch", { name: "切换 Skill impeccable (本机)" }).click();
    await vi.waitFor(() => expect(syncCalls).toHaveLength(3));
    await expect.element(page.getByText("Antigravity Skill 同步失败")).toBeVisible();

    await page.getByRole("button", { name: "完成" }).click();

    // 2. Open remote member dialog: shows remote-only notice and NEVER calls local Sidecar sync.
    await page.getByRole("button", { name: "管理默认工具 (远程)" }).click();
    expect(
      document.querySelector('[data-project-tools-antigravity-note="true"]')?.textContent,
    ).toBe("远程环境 Skill 开关仅对 Claude / Codex 生效，Antigravity 仅支持 MCP");

    await page.getByRole("switch", { name: "切换 Skill impeccable (远程)" }).click();
    await vi.waitFor(() => expect(mocks.updateSettings).toHaveBeenCalledTimes(4));
    expect(syncCalls).toHaveLength(3);

    vi.restoreAllMocks();
  });
});
