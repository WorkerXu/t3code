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
  useProviderWorkspaceSnapshotRefresh: () => ({ refresh: () => {}, scanning: false }),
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
import { useThreadPinnedSkillsStore } from "./threadPinnedSkillsStore";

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
  mocks.canOperate = true;
  mocks.setToolOverrides.mockReset();
  mocks.setToolOverrides.mockResolvedValue(AsyncResult.success(undefined));
  useThreadPinnedSkillsStore.setState({ entries: {} });
  return {
    registry,
    [Symbol.dispose]() {
      mocks.projectionByThread.clear();
      mocks.shellPendingBgByThread.clear();
      useThreadPinnedSkillsStore.setState({ entries: {} });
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

  it("supports Antigravity hybrid priority skills via Sidecar without touching native skill overrides", async () => {
    let savedPinnedItems: Array<{ name: string; description?: string }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/workbench/tools/metadata")) {
        return new Response(
          JSON.stringify({ ok: true, data: { servers: {}, probingMcpNames: [] } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/workbench/tools/pinned-skills")) {
        if (init?.method === "PUT") {
          const body = JSON.parse(String(init.body)) as {
            items: Array<{ name: string; description?: string }>;
          };
          savedPinnedItems = body.items;
          return new Response(
            JSON.stringify({
              ok: true,
              data: {
                environmentId: envId,
                threadId: threadA,
                providerInstanceId: "antigravity",
                revision: 1,
                items: savedPinnedItems,
                pendingInjection: savedPinnedItems.length > 0,
                lastInjectedAt: null,
                lastInjectedReason: null,
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              environmentId: envId,
              threadId: threadA,
              providerInstanceId: "antigravity",
              revision: 0,
              items: savedPinnedItems,
              pendingInjection: false,
              lastInjectedAt: null,
              lastInjectedReason: null,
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
    ]);

    using ctx = setup(makeSettings([{ name: "exa", enabled: false }]), [agyProvider]);
    mocks.projectionByThread.set(threadA, makeProjection(threadA));

    await using _screen = await render(
      <RegistryContext.Provider value={ctx.registry}>
        <ToastProvider timeout={0}>
          <ThreadMcpSection
            environmentId={envId}
            threadId={threadA}
            projectId={projectId}
            providerInstanceId={ProviderInstanceId.make("antigravity")}
          />
        </ToastProvider>
      </RegistryContext.Provider>,
    );

    await page.getByRole("button", { name: "添加工具" }).click();
    await expect.element(page.getByText("优先启用")).toBeVisible();
    // Built-in Antigravity skill now appears in the 内置 Skill group with 全选 / 取消全选 batch toggle.
    expect(
      document.querySelector(
        '[data-tools-picker-group="builtin"] [data-tools-picker-item="skill:swarm_pane"]',
      ),
    ).not.toBeNull();
    expect(document.querySelector('[data-tools-picker-builtin-toggle-all="on"]')?.textContent).toBe(
      "全选",
    );

    await userEvent.click(page.getByRole("checkbox", { name: /hindsight-recall/ }));
    await userEvent.click(page.getByRole("button", { name: "全选内置 Skill" }));
    expect(
      document.querySelector('[data-tools-picker-builtin-toggle-all="off"]')?.textContent,
    ).toBe("取消全选");
    await userEvent.click(page.getByRole("button", { name: "保存", exact: true }));

    await vi.waitFor(() =>
      expect(savedPinnedItems.map((i) => i.name)).toEqual(["hindsight-recall", "swarm_pane"]),
    );
    // Native toolOverrides was NOT called because only Antigravity priority skills changed.
    expect(mocks.setToolOverrides).toHaveBeenCalledTimes(0);
    await expect.element(page.getByText("下轮生效")).toBeVisible();
    await expect.element(page.getByText("hindsight-recall")).toBeVisible();
    expect(document.querySelector('[data-thread-tool-name="swarm_pane"]')?.textContent).toContain(
      "优先 · 内置",
    );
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
});
