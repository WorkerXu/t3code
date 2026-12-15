import "~/index.css";

import { RegistryContext } from "@effect/atom-react";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  McpServerName,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2ThreadProjection,
  type ServerProvider,
  type ServerSettings,
  type ThreadToolOverrides,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { ToastProvider } from "../../components/ui/toast";
import { DraftId } from "../../composerDraftStore";
import { makeThreadProjectionFixture } from "../../test-fixtures";

const envId = EnvironmentId.make("env-1");
const projectId = ProjectId.make("proj-1");
const threadA = ThreadId.make("thread-a");
const threadB = ThreadId.make("thread-b");

type SetOverridesRequest = {
  readonly environmentId: EnvironmentId;
  readonly input: {
    readonly threadId: ThreadId;
    readonly toolOverrides: ThreadToolOverrides;
  };
};

const mocks = vi.hoisted(() => ({
  settingsAtom: null as Atom.Writable<ServerSettings | null> | null,
  providersAtom: null as Atom.Writable<ReadonlyArray<ServerProvider> | null> | null,
  localEnvAtom: null as Atom.Writable<EnvironmentId | null> | null,
  projectionByThread: new Map<string, OrchestrationV2ThreadProjection | null>(),
  shellPendingBgByThread: new Map<string, ReadonlyArray<{ taskId: string; kind: string }>>(),
  canOperate: true,
  snapshotRefreshArgs: [] as Array<{ readonly instanceId?: ProviderInstanceId | undefined }>,
  setToolOverrides:
    vi.fn<(req: SetOverridesRequest) => Promise<AsyncResult.AsyncResult<void, Error>>>(),
}));

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      settingsValueAtom: () => mocks.settingsAtom! as never,
      providersValueAtom: () => mocks.providersAtom! as never,
    },
  };
});

vi.mock(import("../../state/primaryEnvironment"), async (original) => {
  const { Atom: EffectAtom } = await import("effect/reactivity");
  const atom = EffectAtom.make<EnvironmentId | null>(null);
  mocks.localEnvAtom = atom;
  return {
    ...(await original()),
    localEnvironmentIdAtom: atom as never,
  };
});

vi.mock(import("../../components/chat/useProviderWorkspaceSnapshotRefresh"), () => ({
  useProviderWorkspaceSnapshotRefresh: (args: {
    readonly instanceId?: ProviderInstanceId | undefined;
  }) => {
    mocks.snapshotRefreshArgs.push(args);
    return { refresh: () => {}, scanning: false };
  },
}));

vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useQuietThreadProjection: ((ref: { threadId: ThreadId } | null) => {
    if (ref === null) return null;
    const projection = mocks.projectionByThread.get(ref.threadId) ?? null;
    return projection === null ? null : { projection };
  }) as never,
  useQuietThreadShell: ((ref: { threadId: ThreadId } | null) => {
    if (ref === null) return null;
    const bg = mocks.shellPendingBgByThread.get(ref.threadId) ?? [];
    const projection = mocks.projectionByThread.get(ref.threadId) ?? null;
    return {
      runtime: null,
      pendingBackgroundTasks: bg,
      source: {
        archivedAt: projection?.thread.archivedAt ?? null,
        creationSource: projection?.thread.creationSource ?? "web",
        worktreePath: projection?.thread.worktreePath ?? null,
        lineage: projection?.thread.lineage ?? {
          rootThreadId: ref.threadId,
          parentThreadId: null,
          relationshipToParent: null,
        },
        pendingBackgroundTasks: bg,
      },
    };
  }) as never,
}));

vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => mocks.canOperate,
}));

vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => mocks.setToolOverrides) as never,
}));

import { ThreadMcpSection } from "./ThreadMcpSection";

function makeSettings(
  names: ReadonlyArray<{ name: string; enabled?: boolean }>,
  extra: Partial<ServerSettings> = {},
): ServerSettings {
  return {
    ...DEFAULT_SERVER_SETTINGS,
    mcpGatewayEnabled: false,
    mcpServers: Object.fromEntries(
      names.map(({ name, enabled = true }) => [
        McpServerName.make(name),
        {
          enabled,
          transport: {
            type: "http" as const,
            url: `https://${name}.example/mcp`,
            headers: [],
          },
        },
      ]),
    ),
    ...extra,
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
    readonly userInvocable?: boolean;
    readonly userInvocationOnly?: boolean;
  }>,
  options?: {
    readonly slashCommands?: ReadonlyArray<{
      readonly name: string;
      readonly description?: string;
    }>;
  },
): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(driver),
    driver,
    displayName: driver === "claudeAgent" ? "Claude" : driver === "codex" ? "Codex" : "Antigravity",
    enabled: true,
    skills: skills.map((s) => ({
      name: s.name,
      path: s.path,
      enabled: s.enabled ?? true,
      ...(s.description ? { description: s.description } : {}),
      ...(s.scope ? { scope: s.scope } : {}),
      ...(s.userInvocable !== undefined ? { userInvocable: s.userInvocable } : {}),
      ...(s.userInvocationOnly !== undefined ? { userInvocationOnly: s.userInvocationOnly } : {}),
    })),
    models: [],
    slashCommands: options?.slashCommands ?? [],
  } as unknown as ServerProvider;
}

function makeProjection(
  threadId: ThreadId,
  overrides: Partial<OrchestrationV2ThreadProjection> & {
    readonly toolOverrides?: ThreadToolOverrides | undefined;
    readonly archivedAt?: DateTime.Utc | null;
    readonly nativeSubagent?: boolean;
    readonly worktreePath?: string | null;
  } = {},
): OrchestrationV2ThreadProjection {
  const base = makeThreadProjectionFixture();
  return {
    ...base,
    ...overrides,
    thread: {
      ...base.thread,
      id: threadId,
      projectId,
      archivedAt: overrides.archivedAt ?? null,
      worktreePath: overrides.worktreePath ?? null,
      creationSource: overrides.nativeSubagent ? "provider" : "web",
      lineage: overrides.nativeSubagent
        ? { rootThreadId: threadA, parentThreadId: threadA, relationshipToParent: "subagent" }
        : { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
      ...(overrides.toolOverrides !== undefined ? { toolOverrides: overrides.toolOverrides } : {}),
    },
  };
}

function setup(
  settings: ServerSettings | null,
  providers: ReadonlyArray<ServerProvider> = [],
  localEnv: EnvironmentId | null = envId,
) {
  const registry = AtomRegistry.make();
  mocks.settingsAtom = Atom.make<ServerSettings | null>(settings);
  mocks.providersAtom = Atom.make<ReadonlyArray<ServerProvider> | null>(providers);
  if (mocks.localEnvAtom !== null) {
    registry.set(mocks.localEnvAtom, localEnv);
  }
  mocks.projectionByThread.clear();
  mocks.shellPendingBgByThread.clear();
  mocks.snapshotRefreshArgs.length = 0;
  mocks.canOperate = true;
  mocks.setToolOverrides.mockReset();
  mocks.setToolOverrides.mockResolvedValue(AsyncResult.success(undefined));
  return {
    registry,
    [Symbol.dispose]() {
      mocks.projectionByThread.clear();
      mocks.shellPendingBgByThread.clear();
      mocks.snapshotRefreshArgs.length = 0;
      vi.restoreAllMocks();
    },
  };
}

describe("ThreadMcpSection (Unified Tools Panel + Picker Dialog)", () => {
  it("renders nothing when neither MCPs nor visible Skills exist", async () => {
    using ctx = setup(makeSettings([]), []);
    mocks.projectionByThread.set(threadA, makeProjection(threadA));
    await using _screen = await render(
      <RegistryContext.Provider value={ctx.registry}>
        <ThreadMcpSection environmentId={envId} threadId={threadA} projectId={projectId} />
      </RegistryContext.Provider>,
    );
    expect(document.querySelector('[data-thread-tools-section="true"]')).toBeNull();
  });

  it("shows enabled MCPs, personal Skills, then built-in Skills in sidebar, folds after 3 items, and hides disabled & router wrapper items", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ ok: true, data: { servers: {}, probingMcpNames: [] } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    const codexProvider = makeProvider("codex", [
      {
        name: "quarkclouddrive",
        path: "/home/u/.codex/skills/quarkclouddrive/SKILL.md",
        description: "夸克网盘操作",
        scope: "user",
      },
      {
        name: "grill-me",
        path: "/home/u/.codex/skills/grill-me/SKILL.md",
        description: "方案压测追问",
        scope: "user",
      },
      {
        name: "openai-docs",
        path: "/home/u/.codex/skills/.system/openai-docs/SKILL.md",
        description: "Official OpenAI docs",
        scope: "system",
      },
      {
        name: "magpie-skills",
        path: "/home/u/.codex/skills/magpie-skills/SKILL.md",
        description: "Router shell",
        scope: "user",
      },
    ]);

    using ctx = setup(
      makeSettings([
        { name: "alpha", enabled: true },
        { name: "beta", enabled: false },
        { name: "gamma", enabled: true },
      ]),
      [codexProvider],
    );
    mocks.projectionByThread.set(threadA, makeProjection(threadA));
    mocks.projectionByThread.set(threadB, makeProjection(threadB));

    await using screen = await render(
      <RegistryContext.Provider value={ctx.registry}>
        <div className="w-[280px]">
          <ThreadMcpSection
            environmentId={envId}
            threadId={threadA}
            projectId={projectId}
            providerInstanceId={ProviderInstanceId.make("codex")}
          />
        </div>
      </RegistryContext.Provider>,
    );

    // 5 enabled items total: MCPs (alpha, gamma), regular Skills (grill-me, quarkclouddrive), built-in Skill (openai-docs).
    // Disabled MCP beta & magpie-skills wrapper remain hidden.
    expect(document.querySelector('[data-thread-tools-count="true"]')?.textContent).toBe("5");
    const collapsedNames = [
      ...document.querySelectorAll<HTMLElement>("[data-thread-tool-name]"),
    ].map((el) => el.dataset.threadToolName);
    expect(collapsedNames).toEqual(["alpha", "gamma", "grill-me"]);

    await page.getByRole("button", { name: "展开其余 2 项" }).click();
    const expandedNames = [
      ...document.querySelectorAll<HTMLElement>("[data-thread-tool-name]"),
    ].map((el) => el.dataset.threadToolName);
    expect(expandedNames).toEqual(["alpha", "gamma", "grill-me", "quarkclouddrive", "openai-docs"]);
    const builtInRow = document.querySelector('[data-thread-tool-name="openai-docs"]');
    expect(builtInRow?.textContent).toContain("内置");

    // Switching thread collapses back to 3 rows.
    await screen.rerender(
      <RegistryContext.Provider value={ctx.registry}>
        <div className="w-[280px]">
          <ThreadMcpSection
            environmentId={envId}
            threadId={threadB}
            projectId={projectId}
            providerInstanceId={ProviderInstanceId.make("codex")}
          />
        </div>
      </RegistryContext.Provider>,
    );
    expect(document.querySelectorAll("[data-thread-tool-name]").length).toBe(3);
    expect(fetchMock).toHaveBeenCalled();
  });

  it("opens picker dialog when all tools are off, searches via backend vector endpoint, preserves selections across filter, and saves delta", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/workbench/tools/metadata")) {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              servers: {
                "tencent-zhihu": {
                  name: "tencent-zhihu",
                  source: "antigravity_cache",
                  tools: [{ name: "zhihu_search", description: "知乎站内搜索能力" }],
                  instructions: null,
                  note: "",
                  probing: false,
                  lastError: null,
                  updatedAt: null,
                },
              },
              probingMcpNames: [],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/workbench/tools/search")) {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              query: "知乎",
              mode: "hybrid",
              degraded: false,
              items: [
                {
                  id: "mcp:tencent-zhihu",
                  kind: "mcp",
                  name: "tencent-zhihu",
                  matchKind: "hybrid",
                  similarity: 0.72,
                  snippet: "zhihu_search · 知乎站内搜索能力",
                },
              ],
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

    const codexProvider = makeProvider("codex", [
      {
        name: "quarkclouddrive",
        path: "/home/u/.codex/skills/quarkclouddrive/SKILL.md",
        description: "夸克网盘",
        scope: "user",
      },
    ]);

    using ctx = setup(
      makeSettings([{ name: "tencent-zhihu", enabled: false }], {
        projectSettingsOverrides: {
          [projectId]: {
            disabledSkills: { quarkclouddrive: true },
          },
        },
      }),
      [codexProvider],
    );
    mocks.projectionByThread.set(
      threadA,
      makeProjection(threadA, {
        toolOverrides: {
          skills: { "other-hidden-skill": false },
        },
      }),
    );

    await using _screen = await render(
      <RegistryContext.Provider value={ctx.registry}>
        <ToastProvider timeout={0}>
          <ThreadMcpSection
            environmentId={envId}
            threadId={threadA}
            projectId={projectId}
            providerInstanceId={ProviderInstanceId.make("codex")}
          />
        </ToastProvider>
      </RegistryContext.Provider>,
    );

    await expect.element(page.getByText("暂无已开启工具")).toBeVisible();
    await page.getByRole("button", { name: "添加工具" }).click();
    await expect.element(page.getByRole("dialog", { name: "添加工具" })).toBeVisible();

    // First select quarkclouddrive while viewing grouped list.
    await userEvent.click(page.getByRole("checkbox", { name: /quarkclouddrive/ }));
    expect(document.querySelector('[data-tools-picker-selected-count="true"]')?.textContent).toBe(
      "已选 1 项",
    );

    // Now search for 知乎 -> triggers backend search -> select tencent-zhihu -> quarkclouddrive selection stays preserved!
    const searchInput = page.getByLabelText("搜索 MCP 或 Skill");
    await searchInput.fill("知乎");
    await userEvent.keyboard("{Enter}");

    await vi.waitFor(() =>
      expect(document.querySelector('[data-tools-picker-search-results="true"]')).not.toBeNull(),
    );
    await userEvent.click(page.getByRole("checkbox", { name: /tencent-zhihu/ }));
    expect(document.querySelector('[data-tools-picker-selected-count="true"]')?.textContent).toBe(
      "已选 2 项",
    );

    await userEvent.click(page.getByRole("button", { name: "保存", exact: true }));
    await vi.waitFor(() => expect(mocks.setToolOverrides).toHaveBeenCalledTimes(1));

    // Preserved untouched hidden skill override and enabled both tencent-zhihu & quarkclouddrive.
    expect(mocks.setToolOverrides.mock.calls[0]?.[0].input.toolOverrides).toEqual({
      mcpServers: { "tencent-zhihu": true },
      skills: {
        "other-hidden-skill": false,
        quarkclouddrive: true,
      },
    });
  });

  it("shows read-only user and built-in skills for non-worktree Antigravity threads without calling pinned-skills or worktree sync", async () => {
    const requestedUrls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      requestedUrls.push(url);
      if (url.includes("/api/workbench/tools/metadata")) {
        return new Response(
          JSON.stringify({ ok: true, data: { servers: {}, probingMcpNames: [] } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/workbench/tools/skill-policies")) {
        return new Response(JSON.stringify({ ok: true, data: { policiesByPath: {} } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/api/workbench/tools/translate-descriptions")) {
        return new Response(
          JSON.stringify({
            ok: true,
            data: { translations: {}, degraded: false, cachedCount: 0, translatedCount: 0 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true, data: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const agyProvider = makeProvider(
      "antigravity",
      [
        {
          name: "hindsight-recall",
          path: "/home/u/.gemini/config/skills/hindsight-recall/SKILL.md",
          description: "回顾历史对话",
          scope: "user",
        },
        {
          name: "swarm_pane",
          path: "/home/u/.t3/userdata/providers/antigravity/h/antigravity-acp/builtin/skills/swarm_pane/SKILL.md",
          description: "Built-in",
          scope: "user",
        },
        {
          name: "codexhost-delegation",
          path: "/home/u/.gemini/antigravity-cli/skills/codexhost-delegation/SKILL.md",
          description: "CLI-only skill",
          scope: "user",
        },
      ],
      {
        slashCommands: [{ name: "antigravity-guide", description: "Guide for Antigravity" }],
      },
    );

    using ctx = setup(
      makeSettings([
        { name: "exa", enabled: true },
        { name: "github", enabled: false },
      ]),
      [agyProvider],
    );
    mocks.projectionByThread.set(threadA, makeProjection(threadA));

    await using _screen = await render(
      <RegistryContext.Provider value={ctx.registry}>
        <ToastProvider timeout={0}>
          <div className="w-[280px]">
            <ThreadMcpSection
              environmentId={envId}
              threadId={threadA}
              projectId={projectId}
              workspaceRoot="/repo"
              providerInstanceId={ProviderInstanceId.make("antigravity")}
            />
          </div>
        </ToastProvider>
      </RegistryContext.Provider>,
    );

    // Non-worktree Antigravity threads still refresh provider workspace snapshots for read-only skill display.
    expect(
      mocks.snapshotRefreshArgs.some(
        (call) => call.instanceId === ProviderInstanceId.make("antigravity"),
      ),
    ).toBe(true);

    // Sidebar shows enabled MCP + read-only user skill + read-only built-in skill (excluding CLI-only skills).
    expect(document.querySelector('[data-thread-tools-count="true"]')?.textContent).toBe("3");
    expect(
      [...document.querySelectorAll<HTMLElement>("[data-thread-tool-name]")].map(
        (el) => el.dataset.threadToolName,
      ),
    ).toEqual(["exa", "hindsight-recall", "swarm_pane"]);
    expect(document.querySelector('[data-thread-tool-remove="mcp:exa"]')).not.toBeNull();
    expect(document.querySelector('[data-thread-tool-remove="skill:hindsight-recall"]')).toBeNull();
    expect(document.querySelector('[data-thread-tool-remove="skill:swarm_pane"]')).toBeNull();
    expect(document.querySelector('[data-thread-tool-name="swarm_pane"]')?.textContent).toContain(
      "内置",
    );
    expect(document.querySelector('[data-thread-tool-name="codexhost-delegation"]')).toBeNull();
    expect(document.querySelector('[data-thread-tools-pending="true"]')).toBeNull();
    expect(document.body.textContent).not.toContain("优先");

    // Picker dialog shows MCP + read-only Skill + read-only Built-in Skill, with tabs and disabled checkboxes.
    await page.getByRole("button", { name: "添加工具" }).click();
    await expect.element(page.getByRole("dialog", { name: "添加工具" })).toBeVisible();
    expect(document.querySelector('[role="tablist"]')).not.toBeNull();
    expect(document.querySelector('[data-tools-picker-group="skill"]')).not.toBeNull();
    expect(document.querySelector('[data-tools-picker-group="builtin"]')).not.toBeNull();
    expect(document.querySelector("[data-tools-picker-builtin-toggle-all]")).toBeNull();
    expect(
      [...document.querySelectorAll<HTMLElement>("[data-tools-picker-item]")].map(
        (el) => el.dataset.toolsPickerItem,
      ),
    ).toEqual(["mcp:exa", "mcp:github", "skill:hindsight-recall", "skill:swarm_pane"]);

    const recallCheckbox = document.querySelector<HTMLButtonElement>(
      '[data-tools-picker-checkbox="skill:hindsight-recall"]',
    )!;
    const builtinCheckbox = document.querySelector<HTMLButtonElement>(
      '[data-tools-picker-checkbox="skill:swarm_pane"]',
    )!;
    expect(recallCheckbox.disabled).toBe(true);
    expect(recallCheckbox.getAttribute("aria-checked")).toBe("true");
    expect(builtinCheckbox.disabled).toBe(true);
    expect(builtinCheckbox.getAttribute("aria-checked")).toBe("true");
    expect(document.querySelector('[data-tools-picker-selected-count="true"]')?.textContent).toBe(
      "已选 1 项 · 2 项只读",
    );

    // Hovering read-only badges shows the corresponding read-only reasons.
    await userEvent.hover(
      document.querySelector<HTMLElement>(
        '[data-tools-picker-item="skill:hindsight-recall"] [data-tools-picker-skill-readonly="true"]',
      )!,
    );
    await expect.element(page.getByText("非 worktree 反重力对话下为只读展示")).toBeVisible();

    await userEvent.hover(
      document.querySelector<HTMLElement>(
        '[data-tools-picker-item="skill:swarm_pane"] [data-tools-picker-skill-readonly="true"]',
      )!,
    );
    await expect.element(page.getByText("反重力内置 Skill 不支持单独关闭")).toBeVisible();

    // Toggling MCP still works cleanly and only writes mcpServers without touching skills or worktree sync.
    await userEvent.click(page.getByRole("checkbox", { name: /github/ }));
    expect(document.querySelector('[data-tools-picker-selected-count="true"]')?.textContent).toBe(
      "已选 2 项 · 2 项只读",
    );
    await userEvent.click(page.getByRole("button", { name: "保存", exact: true }));
    await vi.waitFor(() => expect(mocks.setToolOverrides).toHaveBeenCalledTimes(1));
    expect(mocks.setToolOverrides.mock.calls[0]?.[0].input.toolOverrides).toEqual({
      mcpServers: { github: true },
    });

    // Zero /pinned-skills or /antigravity-skills-sync requests across initial load and save.
    expect(requestedUrls.some((url) => url.includes("/pinned-skills"))).toBe(false);
    expect(requestedUrls.some((url) => url.includes("/antigravity-skills-sync"))).toBe(false);
  });

  it("supports quick remove button in sidebar and marks Claude plugin skills read-only", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ ok: true, data: { servers: {}, probingMcpNames: [] } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    const claudeProvider = makeProvider("claudeAgent", [
      {
        name: "my-custom-skill",
        path: "/home/u/.claude/skills/my-custom-skill/SKILL.md",
        description: "自定义技能",
        scope: "user",
      },
      {
        name: "superpowers:brainstorming",
        path: "/home/u/.claude/plugins/cache/superpowers/skills/brainstorming/SKILL.md",
        description: "插件技能",
        scope: "plugin",
      },
    ]);

    using ctx = setup(makeSettings([{ name: "exa", enabled: true }]), [claudeProvider]);
    mocks.projectionByThread.set(threadA, makeProjection(threadA));

    await using _screen = await render(
      <RegistryContext.Provider value={ctx.registry}>
        <ToastProvider timeout={0}>
          <ThreadMcpSection
            environmentId={envId}
            threadId={threadA}
            projectId={projectId}
            providerInstanceId={ProviderInstanceId.make("claudeAgent")}
          />
        </ToastProvider>
      </RegistryContext.Provider>,
    );

    // Quick-remove MCP exa directly from sidebar.
    await userEvent.click(page.getByRole("button", { name: "移除 exa" }));
    await vi.waitFor(() => expect(mocks.setToolOverrides).toHaveBeenCalledTimes(1));
    expect(mocks.setToolOverrides.mock.calls[0]?.[0].input.toolOverrides).toEqual({
      mcpServers: { exa: false },
    });

    // Plugin-managed Claude skill has no remove button and is read-only inside picker.
    expect(
      document.querySelector('[data-thread-tool-remove="skill:superpowers:brainstorming"]'),
    ).toBeNull();
    await userEvent.click(page.getByRole("button", { name: "添加工具" }));
    await expect.element(page.getByRole("dialog").getByText("由插件管理")).toBeVisible();
    await expect.element(page.getByRole("checkbox", { name: /brainstorming/ })).toBeDisabled();
  });

  it("opens local Skill detail dialog and translates both description and markdown body, plus auto-translates English picker descriptions", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/workbench/tools/metadata")) {
        return new Response(
          JSON.stringify({ ok: true, data: { servers: {}, probingMcpNames: [] } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/workbench/tools/translate-descriptions")) {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              translations: {
                "skill:agent-browser": "面向 AI 智能体的浏览器自动化命令行工具",
              },
              degraded: false,
              cachedCount: 0,
              translatedCount: 1,
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/workbench/tools/skill-detail")) {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              name: "agent-browser",
              description: "Browser automation CLI for AI agents",
              frontmatter: [
                { key: "name", value: "agent-browser" },
                { key: "description", value: "Browser automation CLI for AI agents" },
              ],
              markdown: "# Agent Browser\n\nAutomate web interactions safely.",
              contentHash: "hash1234567890abcdef",
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/workbench/tools/skill-translate")) {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              translatedMarkdown: "# 浏览器代理\n\n安全自动化网页交互。",
              translatedFrontmatter: {
                description: "面向 AI 智能体的浏览器自动化 CLI",
              },
              cached: false,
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

    const codexProvider = makeProvider("codex", [
      {
        name: "agent-browser",
        path: "/home/u/.codex/skills/agent-browser/SKILL.md",
        description: "Browser automation CLI for AI agents",
        scope: "user",
      },
    ]);

    using ctx = setup(makeSettings([]), [codexProvider]);
    mocks.projectionByThread.set(threadA, makeProjection(threadA));

    await using _screen = await render(
      <RegistryContext.Provider value={ctx.registry}>
        <ToastProvider timeout={0}>
          <ThreadMcpSection
            environmentId={envId}
            threadId={threadA}
            projectId={projectId}
            providerInstanceId={ProviderInstanceId.make("codex")}
          />
        </ToastProvider>
      </RegistryContext.Provider>,
    );

    // 1. Click skill row in sidebar -> opens LocalSkillDetailDialog -> translates both description & markdown.
    await userEvent.click(page.getByRole("button", { name: "agent-browser" }));
    await expect
      .element(page.getByRole("dialog", { name: "Skill 详情：agent-browser" }))
      .toBeVisible();
    await expect.element(page.getByText("Browser automation CLI for AI agents")).toBeVisible();
    await expect.element(page.getByText("Automate web interactions safely.")).toBeVisible();

    await userEvent.click(page.getByRole("button", { name: "译为中文" }));
    await expect.element(page.getByText("面向 AI 智能体的浏览器自动化 CLI")).toBeVisible();
    await expect.element(page.getByText("安全自动化网页交互。")).toBeVisible();

    await userEvent.click(page.getByRole("button", { name: "查看原文" }));
    await expect.element(page.getByText("Browser automation CLI for AI agents")).toBeVisible();

    await userEvent.click(page.getByRole("button", { name: "关闭 Skill 详情" }));

    // 2. Open picker dialog -> English description auto-translates to Chinese and toggles cleanly.
    await userEvent.click(page.getByRole("button", { name: "添加工具" }));
    await expect.element(page.getByText("面向 AI 智能体的浏览器自动化命令行工具")).toBeVisible();

    await userEvent.click(page.getByRole("button", { name: "切换英文原描述" }));
    await expect.element(page.getByText("Browser automation CLI for AI agents")).toBeVisible();
  });

  it("locks editing with badge and hint for draft, busy, archived, and native-subagent states", async () => {
    using ctx = setup(makeSettings([{ name: "alpha", enabled: true }]), []);

    await using screen = await render(
      <RegistryContext.Provider value={ctx.registry}>
        <ThreadMcpSection
          environmentId={envId}
          threadId={threadA}
          projectId={projectId}
          draftId={DraftId.make("draft-1")}
        />
      </RegistryContext.Provider>,
    );
    await expect.element(page.getByRole("button", { name: "添加工具" })).toBeDisabled();
    expect(document.querySelector('[data-thread-mcp-readonly-badge="true"]')?.textContent).toBe(
      "草稿",
    );

    mocks.projectionByThread.set(
      threadA,
      makeProjection(threadA, {
        runs: [
          {
            id: RunId.make("run-1"),
            threadId: threadA,
            ordinal: 1,
            status: "running",
          } as unknown as OrchestrationV2ThreadProjection["runs"][number],
        ],
      }),
    );
    await screen.rerender(
      <RegistryContext.Provider value={ctx.registry}>
        <ThreadMcpSection environmentId={envId} threadId={threadA} projectId={projectId} />
      </RegistryContext.Provider>,
    );
    await expect.element(page.getByRole("button", { name: "添加工具" })).toBeDisabled();
    expect(document.querySelector('[data-thread-mcp-readonly-badge="true"]')?.textContent).toBe(
      "运行中",
    );

    mocks.projectionByThread.set(
      threadA,
      makeProjection(threadA, { archivedAt: DateTime.makeUnsafe("2026-01-02T00:00:00.000Z") }),
    );
    await screen.rerender(
      <RegistryContext.Provider value={ctx.registry}>
        <ThreadMcpSection environmentId={envId} threadId={threadA} projectId={projectId} />
      </RegistryContext.Provider>,
    );
    expect(document.querySelector('[data-thread-mcp-readonly-badge="true"]')?.textContent).toBe(
      "已归档",
    );

    mocks.projectionByThread.set(threadA, makeProjection(threadA, { nativeSubagent: true }));
    await screen.rerender(
      <RegistryContext.Provider value={ctx.registry}>
        <ThreadMcpSection environmentId={envId} threadId={threadA} projectId={projectId} />
      </RegistryContext.Provider>,
    );
    expect(document.querySelector('[data-thread-mcp-readonly-badge="true"]')?.textContent).toBe(
      "只读",
    );
  });

  it("supports built-in filter tab, batch toggle, manual-only and alias-collision badges, and empty-path bundled skill detail", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/workbench/tools/metadata")) {
        return new Response(
          JSON.stringify({ ok: true, data: { servers: {}, probingMcpNames: [] } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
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
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              query: "simplify",
              mode: "hybrid",
              degraded: false,
              items: [
                {
                  id: "skill:simplify",
                  kind: "skill",
                  name: "simplify",
                  matchKind: "exact",
                  similarity: null,
                  snippet: "Review changed code for reuse and quality",
                },
              ],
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

    const claudeProvider = makeProvider(
      "claudeAgent",
      [
        {
          name: "deploy-prod",
          path: "/home/u/.claude/skills/deploy-prod/SKILL.md",
          description: "Manual deploy only",
          scope: "user",
          userInvocationOnly: true,
        },
        {
          name: "skill-creator",
          path: "/home/u/.claude/skills/skill-creator/SKILL.md",
          description: "Local skill creator",
          scope: "user",
        },
        {
          name: "anthropic-skills:skill-creator",
          path: "/home/u/.claude/skills/synced/org/skill-creator/SKILL.md",
          description: "Synced skill creator",
          scope: "user",
        },
      ],
      {
        slashCommands: [
          { name: "simplify", description: "Review changed code for reuse and quality" },
          { name: "compact", description: "Compact thread" },
        ],
      },
    );

    using ctx = setup(makeSettings([]), [claudeProvider]);
    mocks.projectionByThread.set(threadA, makeProjection(threadA));

    await using _screen = await render(
      <RegistryContext.Provider value={ctx.registry}>
        <ToastProvider timeout={0}>
          <div className="w-[280px]">
            <ThreadMcpSection
              environmentId={envId}
              threadId={threadA}
              projectId={projectId}
              providerInstanceId={ProviderInstanceId.make("claudeAgent")}
            />
          </div>
        </ToastProvider>
      </RegistryContext.Provider>,
    );

    // Expand sidebar so binary-bundled `simplify` is visible after personal skills.
    await page.getByRole("button", { name: "展开其余 1 项" }).click();
    const expandedNames = [
      ...document.querySelectorAll<HTMLElement>("[data-thread-tool-name]"),
    ].map((el) => el.dataset.threadToolName);
    expect(expandedNames).toEqual([
      "deploy-prod",
      "skill-creator",
      "anthropic-skills:skill-creator",
      "simplify",
    ]);

    // Clicking binary-bundled `simplify` (empty path) opens LocalSkillDetailDialog with the built-in notice.
    await userEvent.click(
      document.querySelector<HTMLElement>('[data-thread-tool-detail="skill:simplify"]')!,
    );
    await expect.element(page.getByRole("dialog", { name: "Skill 详情：simplify" })).toBeVisible();
    await expect
      .element(page.getByText("该 Skill 为内置技能，无独立本地 SKILL.md 文件。"))
      .toBeVisible();
    await expect.element(page.getByText("Review changed code for reuse and quality")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "关闭 Skill 详情" }));

    // Open picker dialog -> verify 仅手动, 含同名联动 badges, 内置 tab, search 内置 badge, and 全部关闭 / 全部开启 batch toggle.
    await userEvent.click(page.getByRole("button", { name: "添加工具" }));
    await expect.element(page.getByRole("dialog", { name: "添加工具" })).toBeVisible();
    expect(
      document.querySelector(
        '[data-tools-picker-item="skill:deploy-prod"] [data-tools-picker-skill-manual-only="true"]',
      )?.textContent,
    ).toBe("仅手动");
    expect(
      document.querySelector(
        '[data-tools-picker-item="skill:skill-creator"] [data-tools-picker-skill-alias-collision="true"]',
      )?.textContent,
    ).toBe("含同名联动");
    expect(
      document.querySelector(
        '[data-tools-picker-item="skill:anthropic-skills:skill-creator"] [data-tools-picker-skill-alias-collision="true"]',
      ),
    ).toBeNull();

    // Switch to 内置 tab -> only built-in group visible.
    await userEvent.click(page.getByRole("tab", { name: "内置", exact: true }));
    expect(document.querySelector('[data-tools-picker-group="skill"]')).toBeNull();
    expect(
      document.querySelector(
        '[data-tools-picker-group="builtin"] [data-tools-picker-item="skill:simplify"]',
      ),
    ).not.toBeNull();

    // Search while on 内置 tab -> search hit shows 内置 badge.
    const searchInput = page.getByLabelText("搜索 MCP 或 Skill");
    await searchInput.fill("simplify");
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() =>
      expect(
        document.querySelector(
          '[data-tools-picker-search-results="true"] [data-tools-picker-skill-builtin="true"]',
        )?.textContent,
      ).toBe("内置"),
    );

    // Clear search, batch toggle built-ins off -> on -> off, and save.
    await userEvent.click(page.getByRole("button", { name: "清空搜索" }));
    expect(
      document.querySelector('[data-tools-picker-builtin-toggle-all="off"]')?.textContent,
    ).toBe("全部关闭");
    await userEvent.click(page.getByRole("button", { name: "全部关闭内置 Skill" }));
    expect(document.querySelector('[data-tools-picker-builtin-toggle-all="on"]')?.textContent).toBe(
      "全部开启",
    );
    await userEvent.click(page.getByRole("button", { name: "全部开启内置 Skill" }));
    expect(
      document.querySelector('[data-tools-picker-builtin-toggle-all="off"]')?.textContent,
    ).toBe("全部关闭");
    await userEvent.click(page.getByRole("button", { name: "全部关闭内置 Skill" }));

    await userEvent.click(page.getByRole("button", { name: "保存", exact: true }));
    await vi.waitFor(() => expect(mocks.setToolOverrides).toHaveBeenCalledTimes(1));
    expect(mocks.setToolOverrides.mock.calls[0]?.[0].input.toolOverrides).toEqual({
      skills: {
        "anthropic-skills:skill-creator": false,
        simplify: false,
      },
    });
  });

  it("renders 仅手动 badge in sidebar and picker for Codex skills detected via Sidecar policies, including combined 内置 + 仅手动 without overflow", async () => {
    const grillPath = "/home/u/.codex/skills/grill-me/SKILL.md";
    const statuslinePath = "/home/u/.codex/skills/.system/create-statusline/SKILL.md";
    const normalPath = "/home/u/.codex/skills/brainstorming/SKILL.md";

    const policyBodies: Array<{ readonly environmentId: string; readonly skillPaths: string[] }> =
      [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/workbench/tools/skill-policies")) {
        if (typeof init?.body === "string") {
          policyBodies.push(
            JSON.parse(init.body) as { environmentId: string; skillPaths: string[] },
          );
        }
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              policiesByPath: {
                [grillPath]: { disableModelInvocation: true, codexManualOnly: true },
                [statuslinePath]: { disableModelInvocation: false, codexManualOnly: true },
                [normalPath]: { disableModelInvocation: false, codexManualOnly: false },
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({ ok: true, data: { servers: {}, probingMcpNames: [] } }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      );
    });

    const codexProvider = makeProvider("codex", [
      {
        name: "grill-me",
        path: grillPath,
        description: "方案压测追问",
        scope: "user",
      },
      {
        name: "brainstorming",
        path: normalPath,
        description: "头脑风暴",
        scope: "user",
      },
      {
        name: "create-statusline",
        path: statuslinePath,
        description: "Statusline helper",
        scope: "system",
      },
    ]);

    using ctx = setup(makeSettings([]), [codexProvider]);
    mocks.projectionByThread.set(threadA, makeProjection(threadA));

    await using _screen = await render(
      <RegistryContext.Provider value={ctx.registry}>
        <div className="w-[260px]">
          <ThreadMcpSection
            environmentId={envId}
            threadId={threadA}
            projectId={projectId}
            providerInstanceId={ProviderInstanceId.make("codex")}
          />
        </div>
      </RegistryContext.Provider>,
    );

    await vi.waitFor(() => {
      expect(
        document.querySelector(
          '[data-thread-tool-name="grill-me"] [data-thread-tool-manual-only="true"]',
        )?.textContent,
      ).toBe("仅手动");
      expect(
        document.querySelector(
          '[data-thread-tool-name="create-statusline"] [data-thread-tool-manual-only="true"]',
        )?.textContent,
      ).toBe("仅手动");
    });

    // Regular non-manual skill has no 仅手动 badge.
    expect(
      document.querySelector(
        '[data-thread-tool-name="brainstorming"] [data-thread-tool-manual-only="true"]',
      ),
    ).toBeNull();

    // Built-in + manual-only skill renders both 内置 and 仅手动 without overflowing the 260px sidebar.
    const combinedRow = document.querySelector<HTMLElement>(
      '[data-thread-tool-name="create-statusline"]',
    )!;
    expect(combinedRow.textContent).toContain("内置");
    expect(combinedRow.textContent).toContain("仅手动");
    expect(combinedRow.scrollWidth).toBeLessThanOrEqual(combinedRow.clientWidth + 1);

    // Picker dialog also reflects Codex manual-only badges from Sidecar.
    await userEvent.click(page.getByRole("button", { name: "添加工具" }));
    await expect.element(page.getByRole("dialog", { name: "添加工具" })).toBeVisible();
    expect(
      document.querySelector(
        '[data-tools-picker-item="skill:grill-me"] [data-tools-picker-skill-manual-only="true"]',
      )?.textContent,
    ).toBe("仅手动");
    expect(
      document.querySelector(
        '[data-tools-picker-item="skill:create-statusline"] [data-tools-picker-skill-manual-only="true"]',
      )?.textContent,
    ).toBe("仅手动");
    expect(policyBodies.length).toBeGreaterThan(0);
  });

  it("closes LocalSkillDetailDialog on cross-environment switch without fetching remote path from local Sidecar", async () => {
    const remoteEnvId = EnvironmentId.make("env-remote");
    const detailCalls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/workbench/tools/skill-detail")) {
        detailCalls.push(url);
      }
      if (url.includes("/api/workbench/tools/metadata")) {
        return new Response(JSON.stringify({ servers: {}, probingMcpNames: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ policies: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const remoteProvider = makeProvider("claudeAgent", [
      {
        name: "apk-reverse",
        path: "/root/.claude/skills/apk-reverse/SKILL.md",
        description: "Remote APK reverse skill",
        scope: "user",
      },
    ]);
    using ctx = setup(makeSettings([]), [remoteProvider], envId);
    mocks.projectionByThread.set(threadA, makeProjection(threadA));
    mocks.projectionByThread.set(threadB, makeProjection(threadB));

    await using screen = await render(
      <RegistryContext.Provider value={ctx.registry}>
        <ThreadMcpSection
          environmentId={remoteEnvId}
          threadId={threadA}
          projectId={projectId}
          providerInstanceId={ProviderInstanceId.make("claudeAgent")}
        />
      </RegistryContext.Provider>,
    );

    await userEvent.click(
      document.querySelector<HTMLButtonElement>('[data-thread-tool-detail="skill:apk-reverse"]')!,
    );
    await expect.element(page.getByText("远程环境暂不支持读取本地 SKILL.md 全文。")).toBeVisible();
    expect(detailCalls).toHaveLength(0);

    // Switch the same unkeyed section instance to a local thread: dialog must unmount cleanly
    // and never forward the remote skill path to local Sidecar /tools/skill-detail.
    await screen.rerender(
      <RegistryContext.Provider value={ctx.registry}>
        <ThreadMcpSection
          environmentId={envId}
          threadId={threadB}
          projectId={projectId}
          providerInstanceId={ProviderInstanceId.make("claudeAgent")}
        />
      </RegistryContext.Provider>,
    );
    expect(document.querySelector('[data-local-skill-detail-dialog="true"]')).toBeNull();
    expect(detailCalls).toHaveLength(0);
  });

  it("enables session-level Antigravity user skill overrides and single-worktree sync ONLY for local worktree threads", async () => {
    const remoteEnvId = EnvironmentId.make("env-remote");
    const syncCalls: Array<{
      readonly environmentId: string;
      readonly projectId: string;
      readonly threadId?: string;
      readonly disabledSkills?: readonly string[];
    }> = [];
    let syncMode: "ok" | "tracked" = "ok";

    const recallPath = "/home/u/.gemini/config/skills/hindsight-recall/SKILL.md";
    const manualPath = "/home/u/.gemini/config/skills/grill-me/SKILL.md";
    const impeccablePath = "/home/u/.gemini/config/skills/impeccable/SKILL.md";
    const cliOnlyPath = "/home/u/.gemini/antigravity-cli/skills/codexhost-delegation/SKILL.md";
    const builtinPath =
      "/home/u/.t3/userdata/providers/antigravity/h/antigravity-acp/builtin/skills/swarm_pane/SKILL.md";

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/workbench/tools/metadata")) {
        return new Response(
          JSON.stringify({ ok: true, data: { servers: {}, probingMcpNames: [] } }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      }
      if (url.includes("/api/workbench/tools/skill-policies")) {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              policiesByPath: {
                [recallPath]: { disableModelInvocation: false, codexManualOnly: false },
                [manualPath]: { disableModelInvocation: true, codexManualOnly: false },
                [impeccablePath]: { disableModelInvocation: false, codexManualOnly: false },
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/workbench/tools/antigravity-skills-sync")) {
        const payload = JSON.parse(String(init?.body ?? "{}")) as {
          environmentId: string;
          projectId: string;
          threadId?: string;
          disabledSkills?: string[];
        };
        syncCalls.push(payload);
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              projectId: payload.projectId,
              excludedSkills: payload.disabledSkills ?? [],
              syncedDirectories: syncMode === "tracked" ? [] : ["/wt/agent/t3-wt1"],
              unchangedDirectories: [],
              skippedTracked: syncMode === "tracked" ? ["/wt/agent/t3-wt1"] : [],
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

    const agyProvider = makeProvider("antigravity", [
      {
        name: "hindsight-recall",
        path: recallPath,
        description: "回顾历史对话",
        scope: "user",
      },
      {
        name: "grill-me",
        path: manualPath,
        description: "追问规划",
        scope: "user",
      },
      {
        name: "impeccable",
        path: impeccablePath,
        description: "前端视觉润色",
        scope: "user",
      },
      {
        name: "codexhost-delegation",
        path: cliOnlyPath,
        description: "CLI-only skill",
        scope: "user",
      },
      {
        name: "swarm_pane",
        path: builtinPath,
        description: "Built-in",
        scope: "system",
      },
    ]);

    using ctx = setup(
      makeSettings([{ name: "exa", enabled: true }], {
        projectSettingsOverrides: {
          [projectId]: {
            disabledSkills: { impeccable: true },
          },
        },
      }),
      [agyProvider],
    );
    mocks.projectionByThread.set(
      threadA,
      makeProjection(threadA, { worktreePath: "/wt/agent/t3-wt1" }),
    );
    mocks.projectionByThread.set(
      threadB,
      makeProjection(threadB, { worktreePath: "/wt/agent/t3-remote-wt" }),
    );

    await using screen = await render(
      <RegistryContext.Provider value={ctx.registry}>
        <ToastProvider position="bottom-right" timeout={0}>
          <div className="w-[280px]">
            <ThreadMcpSection
              environmentId={envId}
              threadId={threadA}
              projectId={projectId}
              gitCwd="/wt/agent/t3-wt1"
              workspaceRoot="/repo"
              providerInstanceId={ProviderInstanceId.make("antigravity")}
            />
          </div>
        </ToastProvider>
      </RegistryContext.Provider>,
    );

    // Local worktree Antigravity thread shows enabled user skills + read-only built-in skill
    // (excluding project-disabled impeccable and CLI-only codexhost-delegation) and marks disable-model-invocation skill with 仅手动.
    expect(document.querySelector('[data-thread-tools-count="true"]')?.textContent).toBe("4");
    expect(document.querySelector('[data-thread-tool-name="hindsight-recall"]')).not.toBeNull();
    expect(document.querySelector('[data-thread-tool-name="grill-me"]')).not.toBeNull();
    expect(document.querySelector('[data-thread-tool-name="impeccable"]')).toBeNull();
    expect(document.querySelector('[data-thread-tool-name="codexhost-delegation"]')).toBeNull();
    await userEvent.click(page.getByRole("button", { name: "展开其余 1 项" }));
    const builtInSidebarRow = document.querySelector<HTMLElement>(
      '[data-thread-tool-name="swarm_pane"]',
    );
    expect(builtInSidebarRow).not.toBeNull();
    expect(builtInSidebarRow?.textContent).toContain("内置");
    expect(document.querySelector('[data-thread-tool-remove="skill:swarm_pane"]')).toBeNull();
    await vi.waitFor(() => {
      expect(
        document.querySelector(
          '[data-thread-tool-name="grill-me"] [data-thread-tool-manual-only="true"]',
        )?.textContent,
      ).toBe("仅手动");
    });

    // Quick-remove hindsight-recall -> saves thread override and syncs ONLY this worktree thread with merged disabled skills (never built-ins).
    await userEvent.click(
      document.querySelector<HTMLButtonElement>(
        '[data-thread-tool-remove="skill:hindsight-recall"]',
      )!,
    );
    await vi.waitFor(() => expect(syncCalls).toHaveLength(1));
    expect(mocks.setToolOverrides).toHaveBeenCalledWith({
      environmentId: envId,
      input: {
        threadId: threadA,
        toolOverrides: { skills: { "hindsight-recall": false } },
      },
    });
    expect(syncCalls[0]).toEqual({
      environmentId: envId,
      projectId,
      threadId: threadA,
      disabledSkills: ["hindsight-recall", "impeccable"],
    });

    // Open picker -> verify 内置 tab shows read-only swarm_pane without batch toggle button, then re-enable impeccable.
    syncMode = "tracked";
    await userEvent.click(page.getByRole("button", { name: "添加工具" }));
    await expect.element(page.getByRole("dialog", { name: "添加工具" })).toBeVisible();
    await userEvent.click(page.getByRole("tab", { name: "内置", exact: true }));
    expect(document.querySelector("[data-tools-picker-builtin-toggle-all]")).toBeNull();
    const builtInCheckbox = document.querySelector<HTMLButtonElement>(
      '[data-tools-picker-checkbox="skill:swarm_pane"]',
    )!;
    expect(builtInCheckbox.disabled).toBe(true);
    expect(builtInCheckbox.getAttribute("aria-checked")).toBe("true");

    await userEvent.click(page.getByRole("tab", { name: /^Skill/ }));
    await userEvent.click(
      document.querySelector<HTMLElement>('[data-tools-picker-checkbox="skill:impeccable"]')!,
    );
    await userEvent.click(page.getByRole("button", { name: "保存" }));
    await vi.waitFor(() => expect(syncCalls).toHaveLength(2));
    expect(syncCalls[1]).toEqual({
      environmentId: envId,
      projectId,
      threadId: threadA,
      disabledSkills: ["hindsight-recall"],
    });
    await expect.element(page.getByText("当前 worktree 未同步到 Antigravity")).toBeVisible();

    // Remote Antigravity worktree thread shows effective user + built-in skills as read-only and never invokes local worktree sync.
    await screen.rerender(
      <RegistryContext.Provider value={ctx.registry}>
        <ToastProvider position="bottom-right" timeout={0}>
          <div className="w-[280px]">
            <ThreadMcpSection
              environmentId={remoteEnvId}
              threadId={threadB}
              projectId={projectId}
              gitCwd="/wt/agent/t3-remote-wt"
              workspaceRoot="/remote/repo"
              providerInstanceId={ProviderInstanceId.make("antigravity")}
            />
          </div>
        </ToastProvider>
      </RegistryContext.Provider>,
    );
    expect(document.querySelector('[data-thread-tool-name="exa"]')).not.toBeNull();
    expect(document.querySelector('[data-thread-tool-name="grill-me"]')).not.toBeNull();
    expect(document.querySelector('[data-thread-tool-name="hindsight-recall"]')).not.toBeNull();
    expect(document.querySelector('[data-thread-tool-name="impeccable"]')).toBeNull();
    expect(document.querySelector('[data-thread-tool-name="codexhost-delegation"]')).toBeNull();
    expect(document.querySelectorAll('[data-thread-tool-remove^="skill:"]').length).toBe(0);
    await userEvent.click(page.getByRole("button", { name: "展开其余 1 项" }));
    expect(document.querySelector('[data-thread-tool-name="swarm_pane"]')?.textContent).toContain(
      "内置",
    );
    expect(document.querySelector('[data-thread-tool-remove="skill:swarm_pane"]')).toBeNull();
    expect(syncCalls).toHaveLength(2);
  });

  it("supports Antigravity built-in detail modal, search 内置 badge, stale disabledSkills filtering, and read-only-only picker state", async () => {
    const recallPath = "/home/u/.gemini/config/skills/hindsight-recall/SKILL.md";
    const builtinPath =
      "/home/u/.t3/userdata/providers/antigravity/h/antigravity-acp/builtin/skills/swarm_pane/SKILL.md";
    const syncCalls: Array<{ readonly disabledSkills?: readonly string[] }> = [];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/workbench/tools/metadata")) {
        return new Response(
          JSON.stringify({ ok: true, data: { servers: {}, probingMcpNames: [] } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/workbench/tools/skill-policies")) {
        return new Response(JSON.stringify({ ok: true, data: { policiesByPath: {} } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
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
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              query: "swarm",
              mode: "hybrid",
              degraded: false,
              items: [
                {
                  id: "skill:swarm_pane",
                  kind: "skill",
                  name: "swarm_pane",
                  matchKind: "exact",
                  similarity: null,
                  snippet: "Swarm UI overview layout",
                },
              ],
              probingMcpNames: [],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/workbench/tools/skill-detail")) {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              name: "swarm_pane",
              description: "Swarm UI overview layout",
              frontmatter: [
                { key: "name", value: "swarm_pane" },
                { key: "description", value: "Swarm UI overview layout" },
              ],
              markdown: "# Swarm Pane\n\nCoordinates swarm overview cards.",
              contentHash: "swarmhash1234",
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/workbench/tools/antigravity-skills-sync")) {
        const payload = JSON.parse(String(init?.body ?? "{}")) as {
          disabledSkills?: string[];
        };
        syncCalls.push(payload);
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              projectId,
              excludedSkills: payload.disabledSkills ?? [],
              syncedDirectories: ["/wt/agent/t3-wt1"],
              unchangedDirectories: [],
              skippedTracked: [],
              failedDirectories: [],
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

    const agyProvider = makeProvider("antigravity", [
      {
        name: "hindsight-recall",
        path: recallPath,
        description: "回顾历史对话",
        scope: "user",
      },
      {
        name: "swarm_pane",
        path: builtinPath,
        description: "Swarm UI overview layout",
        scope: "system",
      },
    ]);

    using ctx = setup(
      makeSettings([], {
        disabledSkills: ["swarm_pane"],
      }),
      [agyProvider],
    );
    mocks.projectionByThread.set(
      threadA,
      makeProjection(threadA, { worktreePath: "/wt/agent/t3-wt1" }),
    );
    mocks.projectionByThread.set(threadB, makeProjection(threadB, { worktreePath: null }));

    await using screen = await render(
      <RegistryContext.Provider value={ctx.registry}>
        <ToastProvider timeout={0}>
          <div className="w-[260px]">
            <ThreadMcpSection
              environmentId={envId}
              threadId={threadA}
              projectId={projectId}
              gitCwd="/wt/agent/t3-wt1"
              workspaceRoot="/repo"
              providerInstanceId={ProviderInstanceId.make("antigravity")}
            />
          </div>
        </ToastProvider>
      </RegistryContext.Provider>,
    );

    // Built-in skill displays 内置 badge in 260px sidebar without overflow, has no remove button, and opens detail dialog.
    const builtInRow = document.querySelector<HTMLElement>('[data-thread-tool-name="swarm_pane"]')!;
    expect(builtInRow.textContent).toContain("内置");
    expect(builtInRow.scrollWidth).toBeLessThanOrEqual(builtInRow.clientWidth + 1);
    expect(document.querySelector('[data-thread-tool-remove="skill:swarm_pane"]')).toBeNull();

    await userEvent.click(
      document.querySelector<HTMLElement>('[data-thread-tool-detail="skill:swarm_pane"]')!,
    );
    await expect
      .element(page.getByRole("dialog", { name: "Skill 详情：swarm_pane" }))
      .toBeVisible();
    await expect.element(page.getByText("Coordinates swarm overview cards.")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "关闭 Skill 详情" }));

    // Picker search shows 内置 + 只读 badges, disabled checkbox, and clickable detail button.
    await userEvent.click(page.getByRole("button", { name: "添加工具" }));
    await expect.element(page.getByRole("dialog", { name: "添加工具" })).toBeVisible();
    const searchInput = page.getByLabelText("搜索 MCP 或 Skill");
    await searchInput.fill("swarm");
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() =>
      expect(
        document.querySelector(
          '[data-tools-picker-search-results="true"] [data-tools-picker-skill-builtin="true"]',
        )?.textContent,
      ).toBe("内置"),
    );
    expect(
      document.querySelector(
        '[data-tools-picker-search-results="true"] [data-tools-picker-skill-readonly="true"]',
      )?.textContent,
    ).toBe("只读");

    await userEvent.click(
      document.querySelector<HTMLButtonElement>('[data-tools-picker-skill-detail="swarm_pane"]')!,
    );
    await expect
      .element(page.getByRole("dialog", { name: "Skill 详情：swarm_pane" }))
      .toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "关闭 Skill 详情" }));
    await userEvent.click(page.getByRole("button", { name: "取消" }));

    // Quick-removing user skill filters out stale built-in name from antigravity-skills-sync disabledSkills.
    await userEvent.click(
      document.querySelector<HTMLButtonElement>(
        '[data-thread-tool-remove="skill:hindsight-recall"]',
      )!,
    );
    await vi.waitFor(() => expect(syncCalls).toHaveLength(1));
    expect(syncCalls[0]?.disabledSkills).toEqual(["hindsight-recall"]);

    // Non-worktree thread with zero MCPs shows read-only-only picker footer and disables Save.
    await screen.rerender(
      <RegistryContext.Provider value={ctx.registry}>
        <ToastProvider timeout={0}>
          <div className="w-[260px]">
            <ThreadMcpSection
              environmentId={envId}
              threadId={threadB}
              projectId={projectId}
              gitCwd="/repo"
              workspaceRoot="/repo"
              providerInstanceId={ProviderInstanceId.make("antigravity")}
            />
          </div>
        </ToastProvider>
      </RegistryContext.Provider>,
    );
    expect(document.querySelectorAll('[data-thread-tool-remove^="skill:"]').length).toBe(0);
    await userEvent.click(page.getByRole("button", { name: "添加工具" }));
    await expect.element(page.getByRole("dialog", { name: "添加工具" })).toBeVisible();
    expect(document.querySelector('[data-tools-picker-selected-count="true"]')?.textContent).toBe(
      "仅只读 · 2 项生效",
    );
    await expect.element(page.getByRole("button", { name: "保存", exact: true })).toBeDisabled();
    expect(syncCalls).toHaveLength(1);
  });

  it("loads Antigravity built-in skills from Sidecar when upstream provider.skills has none", async () => {
    const recallPath = "/home/u/.gemini/config/skills/hindsight-recall/SKILL.md";
    const swarmPath =
      "/home/u/.t3/userdata/providers/antigravity/h/antigravity-acp/builtin/skills/native_swarm/SKILL.md";
    const workflowPath =
      "/home/u/.t3/userdata/providers/antigravity/h/antigravity-acp/builtin/skills/run-workflow/SKILL.md";
    const syncCalls: Array<{ readonly disabledSkills?: readonly string[] }> = [];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/workbench/tools/antigravity-builtin-skills")) {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              skills: [
                {
                  name: "run-workflow",
                  description: "Orchestrate multi-agent workflows",
                  path: workflowPath,
                  userInvocationOnly: false,
                },
                {
                  name: "swarm",
                  description: "Run a parallel multi-agent swarm",
                  path: swarmPath,
                  userInvocationOnly: true,
                },
              ],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/workbench/tools/skill-policies")) {
        return new Response(JSON.stringify({ ok: true, data: { policiesByPath: {} } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/api/workbench/tools/metadata")) {
        return new Response(
          JSON.stringify({ ok: true, data: { servers: {}, probingMcpNames: [] } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/workbench/tools/translate-descriptions")) {
        return new Response(
          JSON.stringify({
            ok: true,
            data: { translations: {}, degraded: false, cachedCount: 0, translatedCount: 0 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/workbench/tools/skill-detail")) {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              name: "swarm",
              description: "Run a parallel multi-agent swarm",
              frontmatter: [
                { key: "name", value: "swarm" },
                { key: "disable-model-invocation", value: "true" },
              ],
              markdown: "# Swarm\n\nCollaborate on a shared message board.",
              contentHash: "swarmbuiltin123",
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/workbench/tools/antigravity-skills-sync")) {
        const payload = JSON.parse(String(init?.body ?? "{}")) as {
          disabledSkills?: string[];
        };
        syncCalls.push(payload);
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              projectId,
              excludedSkills: payload.disabledSkills ?? [],
              syncedDirectories: ["/wt/agent/t3-wt1"],
              unchangedDirectories: [],
              skippedTracked: [],
              failedDirectories: [],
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

    // Upstream server only reports the user skill (matching live AntigravitySkills.ts behavior).
    const agyProvider = makeProvider("antigravity", [
      {
        name: "hindsight-recall",
        path: recallPath,
        description: "回顾历史对话",
        scope: "user",
      },
    ]);

    using ctx = setup(
      makeSettings([], {
        disabledSkills: ["swarm"],
      }),
      [agyProvider],
    );
    mocks.projectionByThread.set(
      threadA,
      makeProjection(threadA, { worktreePath: "/wt/agent/t3-wt1" }),
    );

    await using _screen = await render(
      <RegistryContext.Provider value={ctx.registry}>
        <ToastProvider timeout={0}>
          <div className="w-[260px]">
            <ThreadMcpSection
              environmentId={envId}
              threadId={threadA}
              projectId={projectId}
              gitCwd="/wt/agent/t3-wt1"
              workspaceRoot="/repo"
              providerInstanceId={ProviderInstanceId.make("antigravity")}
            />
          </div>
        </ToastProvider>
      </RegistryContext.Provider>,
    );

    // Sidecar-discovered built-in skills appear read-only in sidebar with 内置 + 仅手动 badges.
    await vi.waitFor(() =>
      expect(document.querySelector('[data-thread-tool-name="swarm"]')).not.toBeNull(),
    );
    const swarmRow = document.querySelector<HTMLElement>('[data-thread-tool-name="swarm"]')!;
    expect(swarmRow.textContent).toContain("内置");
    expect(swarmRow.textContent).toContain("仅手动");
    expect(document.querySelector('[data-thread-tool-remove="skill:swarm"]')).toBeNull();
    expect(document.querySelector('[data-thread-tool-name="run-workflow"]')).not.toBeNull();

    // Picker exposes the 内置 tab with both Sidecar built-ins and opens detail dialog.
    await userEvent.click(page.getByRole("button", { name: "添加工具" }));
    await expect.element(page.getByRole("dialog", { name: "添加工具" })).toBeVisible();
    const builtInTab = document.querySelector<HTMLButtonElement>(
      '[data-tools-picker-filter="builtin"]',
    );
    expect(builtInTab?.textContent).toBe("内置");
    await userEvent.click(builtInTab!);
    expect(document.querySelector('[data-tools-picker-item="skill:swarm"]')).not.toBeNull();
    expect(document.querySelector('[data-tools-picker-item="skill:run-workflow"]')).not.toBeNull();

    await userEvent.click(
      document.querySelector<HTMLButtonElement>('[data-tools-picker-skill-detail="swarm"]')!,
    );
    await expect.element(page.getByRole("dialog", { name: "Skill 详情：swarm" })).toBeVisible();
    await expect.element(page.getByText("Collaborate on a shared message board.")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "关闭 Skill 详情" }));
    await userEvent.click(page.getByRole("button", { name: "取消" }));

    // Toggling off the user skill still excludes Sidecar built-ins from antigravity-skills-sync.
    await userEvent.click(
      document.querySelector<HTMLButtonElement>(
        '[data-thread-tool-remove="skill:hindsight-recall"]',
      )!,
    );
    await vi.waitFor(() => expect(syncCalls).toHaveLength(1));
    expect(syncCalls[0]?.disabledSkills).toEqual(["hindsight-recall"]);
  });

  it("sends skillPath + contentHash (without markdown body) when translating a local skill file", async () => {
    const translateBodies: Array<Record<string, unknown>> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/workbench/tools/metadata")) {
        return new Response(
          JSON.stringify({
            ok: true,
            data: { servers: {}, probingMcpNames: [], nativeServers: [] },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/workbench/tools/skill-detail")) {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              name: "large-guide",
              description: "Long English guide",
              frontmatter: [
                { key: "name", value: "large-guide" },
                { key: "description", value: "Long English guide" },
              ],
              markdown: `# Large Guide\n\n${"Paragraph content. ".repeat(300)}`,
              contentHash: "hash-large-doc-1234",
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/workbench/tools/skill-translate")) {
        translateBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              translatedMarkdown: "# 大文档指南\n\n已分段翻译。",
              translatedFrontmatter: { description: "长篇英文指南" },
              cached: false,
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

    const codexProvider = makeProvider("codex", [
      {
        name: "large-guide",
        path: "/home/u/.codex/skills/large-guide/SKILL.md",
        description: "Long English guide",
        scope: "user",
      },
    ]);

    using ctx = setup(makeSettings([]), [codexProvider]);
    mocks.projectionByThread.set(threadA, makeProjection(threadA));

    await using _screen = await render(
      <RegistryContext.Provider value={ctx.registry}>
        <ToastProvider timeout={0}>
          <ThreadMcpSection
            environmentId={envId}
            threadId={threadA}
            projectId={projectId}
            providerInstanceId={ProviderInstanceId.make("codex")}
          />
        </ToastProvider>
      </RegistryContext.Provider>,
    );

    await userEvent.click(page.getByRole("button", { name: "large-guide" }));
    await expect
      .element(page.getByRole("dialog", { name: "Skill 详情：large-guide" }))
      .toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "译为中文" }));
    await expect.element(page.getByText("已分段翻译。")).toBeVisible();

    expect(translateBodies).toHaveLength(1);
    expect(translateBodies[0]).toEqual({
      environmentId: envId,
      skillPath: "/home/u/.codex/skills/large-guide/SKILL.md",
      contentHash: "hash-large-doc-1234",
    });
    expect("markdown" in translateBodies[0]!).toBe(false);
  });

  it("displays native read-only MCPs, opens MCP detail dialog with tools/search/translate/note/sync, and never writes native MCPs to toolOverrides", async () => {
    const metadataUrls: string[] = [];
    const syncPayloads: Array<Record<string, unknown>> = [];
    const notePayloads: Array<Record<string, unknown>> = [];
    let syncedExtraTool = false;

    const buildHindsightTools = () => [
      { name: "hindsight_recall", description: "Recall memories from project bank" },
      { name: "hindsight_reflect", description: "Deep reasoning over project memory" },
      { name: "hindsight_search_pages", description: "Search knowledge pages" },
      { name: "hindsight_read_page", description: "Read one knowledge page" },
      { name: "hindsight_list_pages", description: "List all knowledge pages" },
      { name: "hindsight_sync_status", description: "Inspect sync health" },
      ...(syncedExtraTool
        ? [{ name: "hindsight_ingest_document", description: "Ingest external note" }]
        : []),
    ];

    const buildMetadataPayload = () => ({
      servers: {
        exa: {
          name: "exa",
          source: "none",
          tools: [],
          instructions: null,
          note: "",
          probing: false,
          lastError: "需要 OAuth 登录，无法自动探测",
          updatedAt: null,
        },
        hindsight: {
          name: "hindsight",
          source: syncedExtraTool ? "probed" : "antigravity_cache",
          tools: buildHindsightTools(),
          instructions: "| Action | Tool |\n|---|---|\n| Recall | `hindsight_recall` |",
          note: "",
          probing: false,
          lastError: null,
          updatedAt: "2026-12-15T00:00:00.000Z",
        },
      },
      probingMcpNames: [],
      nativeServers: [
        {
          name: "hindsight",
          transportType: "stdio",
          summary: "/usr/local/bin/hindsight-mcp",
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
      ],
    });

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/workbench/tools/metadata")) {
        metadataUrls.push(url);
        return new Response(JSON.stringify({ ok: true, data: buildMetadataPayload() }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/api/workbench/tools/antigravity-builtin-skills")) {
        return new Response(JSON.stringify({ ok: true, data: { skills: [] } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/api/workbench/tools/mcp-note")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { name: string; note: string };
        notePayloads.push(body);
        return new Response(
          JSON.stringify({ ok: true, data: { name: body.name, note: body.note } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/workbench/tools/mcp-sync")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        syncPayloads.push(body);
        syncedExtraTool = true;
        return new Response(JSON.stringify({ ok: true, data: buildMetadataPayload() }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/api/workbench/tools/translate-descriptions")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          items: Array<{ id: string; text: string }>;
        };
        const translations = Object.fromEntries(
          body.items.map((item) => [item.id, `译:${item.text}`]),
        );
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              translations,
              degraded: false,
              cachedCount: 0,
              translatedCount: body.items.length,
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

    const agyProvider = makeProvider("antigravity", []);
    using ctx = setup(makeSettings([{ name: "exa", enabled: true }]), [agyProvider]);
    mocks.projectionByThread.set(threadA, makeProjection(threadA));

    await using _screen = await render(
      <RegistryContext.Provider value={ctx.registry}>
        <ToastProvider timeout={0}>
          <div className="w-[260px]">
            <ThreadMcpSection
              environmentId={envId}
              threadId={threadA}
              projectId={projectId}
              gitCwd="/home/u/workspace"
              providerInstanceId={ProviderInstanceId.make("antigravity")}
            />
          </div>
        </ToastProvider>
      </RegistryContext.Provider>,
    );

    // 1. Metadata request forwards driver & cwd; native hindsight appears with 原生 badge & no remove button.
    await vi.waitFor(() =>
      expect(document.querySelector('[data-thread-mcp-row="hindsight"]')).not.toBeNull(),
    );
    expect(metadataUrls.some((u) => u.includes("driver=antigravity"))).toBe(true);
    expect(metadataUrls.some((u) => u.includes("cwd=%2Fhome%2Fu%2Fworkspace"))).toBe(true);

    const nativeSidebarRow = document.querySelector<HTMLElement>(
      '[data-thread-mcp-row="hindsight"]',
    )!;
    expect(nativeSidebarRow.textContent).toContain("原生");
    expect(nativeSidebarRow.getAttribute("data-thread-tool-readonly")).toBe("true");
    expect(document.querySelector('[data-thread-tool-remove="mcp:hindsight"]')).toBeNull();
    // T3-managed exa is NOT duplicated as native.
    expect(document.querySelectorAll('[data-thread-mcp-row="exa"]')).toHaveLength(1);

    // 2. Clicking native MCP row in sidebar opens McpServerDetailDialog with 原生 + 只读 + tools + table instructions.
    await userEvent.click(
      document.querySelector<HTMLButtonElement>('[data-thread-tool-detail="mcp:hindsight"]')!,
    );
    await expect.element(page.getByRole("dialog", { name: "MCP 详情：hindsight" })).toBeVisible();
    expect(document.querySelector('[data-mcp-detail-native="true"]')?.textContent).toBe("原生");
    expect(document.querySelector('[data-mcp-detail-readonly="true"]')?.textContent).toBe("只读");
    expect(document.querySelector('[data-mcp-detail-tool-count="true"]')?.textContent).toBe(
      "6 个工具",
    );
    // Instructions rendered as GFM table via SkillMarkdownView.
    expect(document.querySelector('[data-mcp-detail-instructions="true"] table')).not.toBeNull();

    // Search filter (>= 6 tools) filters tools cleanly.
    const searchInput = document.querySelector<HTMLInputElement>('[data-mcp-detail-search="true"]');
    expect(searchInput).not.toBeNull();
    await userEvent.fill(searchInput!, "reflect");
    expect(document.querySelectorAll("[data-mcp-detail-tool]")).toHaveLength(1);
    expect(document.querySelector('[data-mcp-detail-tool="hindsight_reflect"]')).not.toBeNull();
    await userEvent.click(page.getByRole("button", { name: "清空工具筛选" }));
    expect(document.querySelectorAll("[data-mcp-detail-tool]")).toHaveLength(6);

    // Edit & save usage note inside MCP detail dialog.
    await userEvent.click(
      document.querySelector<HTMLButtonElement>('[data-mcp-detail-edit-note="true"]')!,
    );
    await userEvent.fill(page.getByRole("textbox", { name: "hindsight 用途备注" }), "项目记忆库");
    await userEvent.click(
      document.querySelector<HTMLButtonElement>('[data-mcp-detail-save-note="true"]')!,
    );
    await vi.waitFor(() =>
      expect(document.querySelector('[data-mcp-detail-note="true"]')?.textContent).toBe(
        "项目记忆库",
      ),
    );
    expect(notePayloads).toEqual([{ environmentId: envId, name: "hindsight", note: "项目记忆库" }]);

    // Translate tool descriptions & toggle back to original.
    await userEvent.click(
      document.querySelector<HTMLButtonElement>('[data-mcp-detail-translate-btn="true"]')!,
    );
    await expect.element(page.getByText("译:Recall memories from project bank")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "查看原文" }));
    await expect.element(page.getByText("Recall memories from project bank")).toBeVisible();

    // Sync tool definitions forwards driver, cwd, and serverNames and updates list to 7 tools.
    await userEvent.click(
      document.querySelector<HTMLButtonElement>('[data-mcp-detail-sync-btn="true"]')!,
    );
    await vi.waitFor(() =>
      expect(document.querySelector('[data-mcp-detail-tool-count="true"]')?.textContent).toBe(
        "7 个工具",
      ),
    );
    expect(syncPayloads[0]).toEqual({
      environmentId: envId,
      projectId,
      driver: "antigravity",
      cwd: "/home/u/workspace",
      serverNames: ["hindsight"],
    });
    await userEvent.click(page.getByRole("button", { name: "关闭 MCP 详情" }));

    // 3. Picker shows native hindsight as disabled checked with 原生 + 只读 badges, opens exa OAuth detail,
    //    and saving a toggle on exa NEVER writes "hindsight" into thread.toolOverrides.mcpServers.
    await userEvent.click(page.getByRole("button", { name: "添加工具" }));
    await expect.element(page.getByRole("dialog", { name: "添加工具" })).toBeVisible();
    const nativeCheckbox = document.querySelector<HTMLButtonElement>(
      '[data-tools-picker-checkbox="mcp:hindsight"]',
    )!;
    expect(nativeCheckbox.disabled).toBe(true);
    expect(nativeCheckbox.getAttribute("aria-checked")).toBe("true");
    expect(
      document.querySelector(
        '[data-tools-picker-item="mcp:hindsight"] [data-tools-picker-mcp-native="true"]',
      )?.textContent,
    ).toBe("原生");
    expect(
      document.querySelector(
        '[data-tools-picker-item="mcp:hindsight"] [data-tools-picker-mcp-readonly="true"]',
      )?.textContent,
    ).toBe("只读");
    expect(document.querySelector('[data-tools-picker-selected-count="true"]')?.textContent).toBe(
      "已选 1 项 · 1 项只读",
    );

    // Clicking detail icon on exa in picker opens MCP detail dialog showing OAuth error notice.
    await userEvent.click(
      document.querySelector<HTMLButtonElement>('[data-tools-picker-mcp-detail="exa"]')!,
    );
    await expect.element(page.getByRole("dialog", { name: "MCP 详情：exa" })).toBeVisible();
    expect(document.querySelector('[data-mcp-detail-probe-error="true"]')?.textContent).toContain(
      "需要 OAuth 登录",
    );
    await userEvent.click(page.getByRole("button", { name: "关闭 MCP 详情" }));

    // Toggle T3-managed exa off and save -> toolOverrides.mcpServers only contains exa, never hindsight.
    await userEvent.click(
      document.querySelector<HTMLButtonElement>('[data-tools-picker-checkbox="mcp:exa"]')!,
    );
    await userEvent.click(
      document.querySelector<HTMLButtonElement>('[data-tools-picker-save="true"]')!,
    );
    await vi.waitFor(() => expect(mocks.setToolOverrides).toHaveBeenCalledTimes(1));
    const savedOverrides = mocks.setToolOverrides.mock.calls[0]![0].input.toolOverrides;
    expect(savedOverrides).toEqual({ mcpServers: { exa: false } });
    expect("hindsight" in (savedOverrides.mcpServers ?? {})).toBe(false);
  });
});
