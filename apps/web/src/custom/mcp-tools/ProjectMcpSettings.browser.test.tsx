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
  type AuthEnvironmentScope,
  type ManagedPolicySummary,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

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

const mocks = vi.hoisted(() => ({
  settingsAtoms: new Map<EnvironmentId, Atom.Writable<ServerSettings | null>>(),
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
}));

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      settingsValueAtom: (environmentId: EnvironmentId) =>
        mocks.settingsAtoms.get(environmentId)! as never,
    },
  };
});

vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: (() => ({ environments: mocks.environments })) as never,
}));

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

function setup(
  entries: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly settings: ServerSettings | null;
    readonly scopes?: ReadonlyArray<AuthEnvironmentScope>;
    readonly policy?: ManagedPolicySummary;
    readonly phase?: "connected" | "disconnected";
  }>,
) {
  const registry = AtomRegistry.make();
  mocks.settingsAtoms.clear();
  mocks.scopesByEnv.clear();
  mocks.policyByEnv.clear();
  mocks.environments = [];
  mocks.updateSettings.mockReset();

  for (const entry of entries) {
    mocks.settingsAtoms.set(entry.environmentId, Atom.make<ServerSettings | null>(entry.settings));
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
      mocks.scopesByEnv.clear();
      mocks.policyByEnv.clear();
      mocks.environments = [];
    },
  };
}

describe("ProjectMcpSettings", () => {
  it("returns null when no member has global MCP servers, and renders multi-environment headings while skipping empty environments", async () => {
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

    await expect.element(page.getByRole("heading", { name: "MCP 工具" })).toBeVisible();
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

    // Custom transport row shows 项目自定义 badge and NEVER shows 恢复默认.
    await expect.element(page.getByText("项目自定义")).toBeVisible();
    expect(document.querySelector('[data-project-mcp-reset="github"]')).toBeNull();

    // Rapidly toggle exa (sparse) and github (custom transport).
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

    // Resolve first call -> second call builds on top of first saved result, preserving exa AND customTransport secrets.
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

    // Reset button is shown on sparse exa row and removes only exa.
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

  it("enforces managed policy lock and checks required scopes accurately", async () => {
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
        // Has settings:write, but lacks providers:manage -> writing an entry with transport must be disabled!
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

    // exa is locked by managed policy.
    await expect.element(page.getByText("由 Acme Corp 管理")).toBeVisible();
    await expect.element(page.getByRole("switch", { name: "切换 exa" })).toBeDisabled();
    // github (and any write to this project entry) requires providers:manage.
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

    const exaSwitch = page.getByRole("switch", { name: "切换 exa" });
    await expect.element(exaSwitch).toHaveAttribute("aria-checked", "true");
    await exaSwitch.click();

    await expect.element(page.getByText("无法更新 exa")).toBeVisible();
    await expect.element(exaSwitch).toHaveAttribute("aria-checked", "true");
  });

  it("shows only 2 MCP rows by default per member and expands/collapses the rest on demand", async () => {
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

    expect(
      [...document.querySelectorAll<HTMLElement>("[data-project-mcp-row]")].map(
        (el) => el.dataset.projectMcpRow,
      ),
    ).toEqual(["alpha", "beta"]);
    const toggleBtn = page.getByRole("button", { name: "展开其余 2 项" });
    await expect.element(toggleBtn).toHaveAttribute("aria-expanded", "false");

    await toggleBtn.click();
    expect(
      [...document.querySelectorAll<HTMLElement>("[data-project-mcp-row]")].map(
        (el) => el.dataset.projectMcpRow,
      ),
    ).toEqual(["alpha", "beta", "gamma", "zeta"]);
    const collapseBtn = page.getByRole("button", { name: "收起" });
    await expect.element(collapseBtn).toHaveAttribute("aria-expanded", "true");

    await collapseBtn.click();
    expect(
      [...document.querySelectorAll<HTMLElement>("[data-project-mcp-row]")].map(
        (el) => el.dataset.projectMcpRow,
      ),
    ).toEqual(["alpha", "beta"]);
  });
});
