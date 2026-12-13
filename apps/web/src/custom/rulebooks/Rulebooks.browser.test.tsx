import "~/index.css";
import { EnvironmentId, ProjectId, ThreadId, type TaskFolder } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render, stubGlobal } from "../../../test/render";
import { SharedTooltipProvider } from "../../components/ui/shared-tooltip";
import { SidebarProvider } from "../../components/ui/sidebar";
import { ToastProvider } from "../../components/ui/toast";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import type {
  MagpieSkillsOverview,
  RulebookCommitDiff,
  RulebookCommitEntry,
  RulebookGroup,
  RulebookPackDetail,
  RulebooksOverviewResponse,
  RulebookThreadResolveResponse,
} from "./api";
import { parseThreadRulebooksContextRecord } from "./rulebookContextRecords";
import { RulebooksPage } from "./RulebooksPage";
import {
  commitThreadRulebooksInjection,
  prepareThreadRulebooksContextForSend,
} from "./rulebooksSend";
import { threadRulebooksKey, useRulebooksStore } from "./rulebooksStore";
import { ThreadRulebooksSection } from "./ThreadRulebooksSection";

const LOCAL_ENV_ID = EnvironmentId.make("env-local");
const REMOTE_ENV_ID = EnvironmentId.make("env-remote");
const PROJECT_ID = ProjectId.make("proj-1");
const THREAD_ID = ThreadId.make("thread-rb-1");

const testState = vi.hoisted(() => ({
  localEnvironmentId: "env-local" as string | null,
}));

vi.mock(import("@effect/atom-react"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    useAtomValue: (atom: unknown) =>
      atom === localEnvironmentIdAtom
        ? (testState.localEnvironmentId as never)
        : actual.useAtomValue(atom as never),
  };
});

vi.mock(import("../../state/session"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentScope: () => true,
}));

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeDefaultGroups(): RulebookGroup[] {
  return [
    { id: "engineering", label: "工程规范", order: 10 },
    { id: "workflow", label: "通用流程", order: 20 },
    { id: "project", label: "项目专属", order: 30 },
  ];
}

function makePackDetail(overrides: Partial<RulebookPackDetail> = {}): RulebookPackDetail {
  const id = overrides.id ?? "t3-web-rules";
  const body = overrides.body ?? "## Rules\n\nAlways keep changes inside apps/web.";
  return {
    id,
    title: overrides.title ?? "T3 前端规范",
    description: overrides.description ?? "修改前端组件和样式前必须查阅",
    group: overrides.group ?? "engineering",
    summaryLines: overrides.summaryLines ?? [
      "不触碰 apps/server 与 packages",
      "禁止原生 title 属性",
    ],
    skillPath: `/home/ubuntu/agent-rules/packs/${id}/SKILL.md`,
    hasScripts: overrides.hasScripts ?? true,
    scriptFiles: overrides.scriptFiles ?? ["scripts/verify-ui.sh"],
    boundRepos: overrides.boundRepos ?? ["t3code"],
    boundProjects: overrides.boundProjects ?? [],
    updatedAt: overrides.updatedAt ?? "2026-12-12T08:00:00Z",
    body,
    rawMarkdown: overrides.rawMarkdown ?? `---\nname: ${id}\n---\n\n${body}\n`,
  };
}

function makeOverview(
  packs: readonly RulebookPackDetail[],
  groups: readonly RulebookGroup[] = makeDefaultGroups(),
): RulebooksOverviewResponse {
  const repoBindings: Record<string, string[]> = {};
  const projectBindings: Record<string, string[]> = {};
  for (const pack of packs) {
    for (const repo of pack.boundRepos) {
      repoBindings[repo] = [...(repoBindings[repo] ?? []), pack.id];
    }
    for (const proj of pack.boundProjects) {
      projectBindings[proj] = [...(projectBindings[proj] ?? []), pack.id];
    }
  }
  return {
    repoDir: "/home/ubuntu/agent-rules",
    initialized: true,
    groups,
    packs: packs.map(({ body: _b, rawMarkdown: _r, ...summary }) => summary),
    repoBindings,
    projectBindings,
    availableRepos: [
      { id: "t3code", name: "t3code", path: "/home/ubuntu/agent/t3code" },
      { id: "colab", name: "colab", path: "/home/ubuntu/agent/colab" },
    ],
  };
}

async function renderRulebooksPage() {
  await page.viewport(1280, 800);
  return render(
    <ToastProvider>
      <SharedTooltipProvider>
        <SidebarProvider>
          <RulebooksPage />
        </SidebarProvider>
      </SharedTooltipProvider>
    </ToastProvider>,
  );
}

function setupTestEnv(
  fetchImpl: typeof fetch,
  localEnvironmentId: string | null = LOCAL_ENV_ID,
): Disposable & { readonly fetchMock: ReturnType<typeof vi.fn<typeof fetch>> } {
  testState.localEnvironmentId = localEnvironmentId;
  useRulebooksStore.setState({
    entries: {},
    revisionByThread: {},
    taskFoldersByThread: {},
    catalogRevision: 0,
  });
  const originalRegistryGet = appAtomRegistry.get.bind(appAtomRegistry);
  const registrySpy = vi
    .spyOn(appAtomRegistry, "get")
    .mockImplementation((atom) =>
      atom === localEnvironmentIdAtom
        ? (testState.localEnvironmentId as never)
        : originalRegistryGet(atom),
    );
  const fetchMock = vi.fn<typeof fetch>(fetchImpl);
  const fetchStub = stubGlobal("fetch", fetchMock);
  return {
    fetchMock,
    [Symbol.dispose]() {
      fetchStub[Symbol.dispose]();
      registrySpy.mockRestore();
      testState.localEnvironmentId = LOCAL_ENV_ID;
      useRulebooksStore.setState({
        entries: {},
        revisionByThread: {},
        taskFoldersByThread: {},
        catalogRevision: 0,
      });
    },
  };
}

describe("RulebooksPage", () => {
  it("shows non-local degradation empty state without calling Sidecar when localEnvironmentId is null", async () => {
    using env = setupTestEnv(async () => jsonResponse({}, 500), null);

    await using _screen = await renderRulebooksPage();
    await expect.element(page.getByText("规范与技能中心仅支持在本机工作台环境管理")).toBeVisible();
    expect(env.fetchMock).not.toHaveBeenCalled();
  });

  it("supports virtual group filtering, creating/editing packs with redline summaries and read-only Chinese translation toggle, and saving cross-repo bindings", async () => {
    let groups = makeDefaultGroups();
    const packMap = new Map<string, RulebookPackDetail>([
      ["t3-web-rules", makePackDetail()],
      [
        "release-flow",
        makePackDetail({
          id: "release-flow",
          title: "发版核验流程",
          group: "workflow",
          description: "上线前对比产物 SHA-256",
          summaryLines: ["核验入口 HTML 与 chunk 响应类型"],
          hasScripts: false,
          scriptFiles: [],
          boundRepos: ["colab"],
          body: "## Release Checklist\n\nVerify index.html SHA-256.",
        }),
      ],
    ]);

    const saveCalls: Array<Record<string, unknown>> = [];
    const bindingCalls: Array<Record<string, unknown>> = [];
    const translateCalls: Array<Record<string, unknown>> = [];

    using _env = setupTestEnv(async (input, init) => {
      const rawUrl =
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const url = new URL(rawUrl, "http://localhost");
      const method = (init?.method ?? "GET").toUpperCase();

      if (url.pathname === "/api/workbench/rulebooks/overview" && method === "GET") {
        return jsonResponse(makeOverview([...packMap.values()], groups));
      }
      if (url.pathname === "/api/workbench/rulebooks/pack" && method === "GET") {
        const id = url.searchParams.get("id") ?? "";
        const found = packMap.get(id);
        return found ? jsonResponse(found) : jsonResponse({ error: { message: "not found" } }, 404);
      }
      if (url.pathname === "/api/workbench/rulebooks/pack" && method === "PUT") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        saveCalls.push(body);
        const id = String(body.id ?? "");
        const prev = packMap.get(id);
        const next = makePackDetail({
          ...prev,
          id,
          title: typeof body.title === "string" ? body.title : (prev?.title ?? id),
          description:
            typeof body.description === "string" ? body.description : (prev?.description ?? ""),
          group: typeof body.group === "string" ? body.group : (prev?.group ?? "engineering"),
          summaryLines: Array.isArray(body.summaryLines)
            ? body.summaryLines.map(String)
            : (prev?.summaryLines ?? []),
          body: typeof body.body === "string" ? body.body : (prev?.body ?? ""),
          boundRepos: prev?.boundRepos ?? [],
          boundProjects: prev?.boundProjects ?? [],
        });
        packMap.set(id, next);
        return jsonResponse({ pack: next, commitSha: "abc1234567890" });
      }
      if (url.pathname === "/api/workbench/rulebooks/groups" && method === "PUT") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { groups: RulebookGroup[] };
        groups = body.groups;
        return jsonResponse({ groups, commitSha: "grp9876543" });
      }
      if (url.pathname === "/api/workbench/rulebooks/bindings" && method === "PUT") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          packId: string;
          repos?: string[];
          projects?: string[];
        };
        bindingCalls.push(body);
        const target = packMap.get(body.packId);
        if (target) {
          packMap.set(body.packId, {
            ...target,
            boundRepos: body.repos ?? target.boundRepos,
            boundProjects: body.projects ?? target.boundProjects,
          });
        }
        const ov = makeOverview([...packMap.values()], groups);
        return jsonResponse({
          repoBindings: ov.repoBindings,
          projectBindings: ov.projectBindings,
          commitSha: "bnd5555555",
        });
      }
      if (url.pathname === "/api/workbench/rulebooks/translate" && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        translateCalls.push(body);
        return jsonResponse({
          translated: "## 规则\n\n所有修改必须保留在 apps/web 目录内。",
          cached: false,
          alreadyChinese: false,
        });
      }
      return jsonResponse({ error: { message: `unexpected ${method} ${url.pathname}` } }, 404);
    });

    await using _screen = await renderRulebooksPage();

    // Shows ~/agent-rules hint and scripts badge
    await expect.element(page.getByText("~/agent-rules")).toBeVisible();
    await expect.element(page.getByText("scripts/verify-ui.sh")).toBeVisible();

    // Virtual group counts align cleanly along the right edge with "全部" when not hovered.
    const allCountRect = document
      .querySelector('[data-rulebook-group-count="all"]')!
      .getBoundingClientRect();
    for (const groupId of ["engineering", "workflow", "project"]) {
      const groupCountRect = document
        .querySelector(`[data-rulebook-group-count="${groupId}"]`)!
        .getBoundingClientRect();
      expect(Math.abs(allCountRect.right - groupCountRect.right)).toBeLessThanOrEqual(1);
    }

    // Virtual group filter: filter to workflow shows only release-flow
    await userEvent.click(document.querySelector('[data-rulebook-group-id="workflow"]')!);
    await vi.waitFor(() => {
      expect(document.querySelector('[data-rulebook-pack-id="release-flow"]')).not.toBeNull();
      expect(document.querySelector('[data-rulebook-pack-id="t3-web-rules"]')).toBeNull();
    });

    // Create a new virtual group and verify it appears in the left group tree
    await userEvent.click(page.getByLabelText("新建虚拟分组"));
    await userEvent.fill(page.getByLabelText("新分组名称"), "发布运维");
    await userEvent.fill(page.getByLabelText("新分组 ID（可选）"), "ops-release");
    await userEvent.click(page.getByRole("button", { name: "添加", exact: true }));
    await vi.waitFor(() => {
      expect(document.querySelector('[data-rulebook-group-id="ops-release"]')).not.toBeNull();
    });

    // Switch back to all
    await userEvent.click(document.querySelector('[data-rulebook-group-id="all"]')!);
    await vi.waitFor(() => {
      expect(document.querySelector('[data-rulebook-pack-id="t3-web-rules"]')).not.toBeNull();
    });

    // Edit SKILL.md body draft, translate to Chinese (read-only), switch back without losing draft
    const bodyTextarea = page.getByLabelText("SKILL.md 正文编辑器");
    await userEvent.fill(bodyTextarea, "## Rules\n\nKeep zero core intrusion.");
    await userEvent.click(document.querySelector('[data-rulebook-translate-btn="true"]')!);

    await expect.element(page.getByText("所有修改必须保留在 apps/web 目录内。")).toBeVisible();
    expect(translateCalls).toHaveLength(1);
    expect(translateCalls[0]?.content).toBe("## Rules\n\nKeep zero core intrusion.");

    // Switch back to original preserves unsaved draft
    await userEvent.click(document.querySelector('[data-rulebook-translate-btn="true"]')!);
    await expect.element(bodyTextarea).toHaveValue("## Rules\n\nKeep zero core intrusion.");

    // Add a redline summary line and save pack
    await userEvent.click(page.getByRole("button", { name: "添加红线" }));
    const thirdSummary = page.getByLabelText("红线摘要 3");
    await userEvent.fill(thirdSummary, "保存前必须运行 vp lint");
    await userEvent.click(page.getByRole("button", { name: "保存" }));

    await vi.waitFor(() => expect(saveCalls).toHaveLength(1));
    expect(saveCalls[0]?.summaryLines).toEqual([
      "不触碰 apps/server 与 packages",
      "禁止原生 title 属性",
      "保存前必须运行 vp lint",
    ]);

    // Create a brand new pack
    await userEvent.click(page.getByRole("button", { name: "新建规范包" }));
    await userEvent.fill(page.getByLabelText("规范标题"), "移动端测试红线");
    await userEvent.fill(page.getByLabelText("规范 ID"), "mobile-test-rules");
    await userEvent.fill(page.getByLabelText("触发场景"), "跑端到端测试前");
    await userEvent.fill(page.getByLabelText("SKILL.md 正文编辑器"), "# Mobile rules");
    await userEvent.click(page.getByRole("button", { name: "保存" }));

    await vi.waitFor(() => expect(saveCalls).toHaveLength(2));
    expect(saveCalls[1]?.id).toBe("mobile-test-rules");

    // Cross-repo bindings tab: bind colab + custom repo and save
    await vi.waitFor(() => {
      expect(document.querySelector('[data-rulebook-subtab="bindings"]')).not.toBeNull();
    });
    await userEvent.click(document.querySelector('[data-rulebook-subtab="bindings"]')!);
    await vi.waitFor(() => {
      expect(document.querySelector('[data-binding-repo="colab"]')).not.toBeNull();
    });
    await userEvent.click(document.querySelector('[data-binding-repo="colab"]')!);
    await userEvent.fill(page.getByLabelText("添加自定义仓库名或路径"), "custom-repo");
    const bindingsPanel = document.querySelector('[data-rulebook-bindings-panel="true"]')!;
    const addRepoBtn = Array.from(bindingsPanel.querySelectorAll<HTMLButtonElement>("button")).find(
      (btn) => btn.textContent?.trim() === "添加",
    )!;
    await userEvent.click(addRepoBtn);
    await userEvent.click(page.getByRole("button", { name: "保存绑定" }));

    await vi.waitFor(() => expect(bindingCalls).toHaveLength(1));
    expect(bindingCalls[0]?.packId).toBe("mobile-test-rules");
    expect(bindingCalls[0]?.repos).toEqual(["colab", "custom-repo"]);
  });

  it("displays Git history diff and executes forward rollback with two-step confirmation", async () => {
    const pack = makePackDetail();
    const commits: RulebookCommitEntry[] = [
      {
        sha: "aaaaaaa111111111111111111111111111111111",
        shortSha: "aaaaaaa",
        message: "更新规范包：T3 前端规范 (t3-web-rules)",
        author: "T3 Workbench",
        date: "2026-12-12T10:00:00Z",
        files: ["packs/t3-web-rules/SKILL.md"],
      },
      {
        sha: "bbbbbbb222222222222222222222222222222222",
        shortSha: "bbbbbbb",
        message: "新建规范包：T3 前端规范 (t3-web-rules)",
        author: "T3 Workbench",
        date: "2026-12-11T10:00:00Z",
        files: ["packs/t3-web-rules/SKILL.md"],
      },
    ];
    const diffs: Record<string, RulebookCommitDiff> = {
      aaaaaaa111111111111111111111111111111111: {
        sha: "aaaaaaa111111111111111111111111111111111",
        shortSha: "aaaaaaa",
        message: "更新规范包：T3 前端规范 (t3-web-rules)",
        author: "T3 Workbench",
        date: "2026-12-12T10:00:00Z",
        stat: "packs/t3-web-rules/SKILL.md | 2 +-",
        diff: "@@ -1,2 +1,2 @@\n-old rule\n+new rule",
        truncated: false,
      },
      bbbbbbb222222222222222222222222222222222: {
        sha: "bbbbbbb222222222222222222222222222222222",
        shortSha: "bbbbbbb",
        message: "新建规范包：T3 前端规范 (t3-web-rules)",
        author: "T3 Workbench",
        date: "2026-12-11T10:00:00Z",
        stat: "packs/t3-web-rules/SKILL.md | 5 +++++",
        diff: "@@ -0,0 +1,2 @@\n+initial baseline rule",
        truncated: false,
      },
    };
    const rollbackCalls: Array<Record<string, unknown>> = [];

    using _env = setupTestEnv(async (input, init) => {
      const rawUrl =
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const url = new URL(rawUrl, "http://localhost");
      if (url.pathname === "/api/workbench/rulebooks/overview") {
        return jsonResponse(makeOverview([pack]));
      }
      if (url.pathname === "/api/workbench/rulebooks/pack") {
        return jsonResponse(pack);
      }
      if (url.pathname === "/api/workbench/rulebooks/history") {
        return jsonResponse({ commits });
      }
      if (url.pathname === "/api/workbench/rulebooks/commit-diff") {
        const sha = url.searchParams.get("sha") ?? "";
        return jsonResponse(diffs[sha]);
      }
      if (url.pathname === "/api/workbench/rulebooks/rollback") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        rollbackCalls.push(body);
        return jsonResponse({
          rolledBackToSha: body.sha,
          shortSha: "bbbbbbb",
          packId: body.packId ?? null,
          commitSha: "ccccccc3333333",
          changed: true,
        });
      }
      return jsonResponse({ error: { message: "not found" } }, 404);
    });

    await using _screen = await renderRulebooksPage();
    await vi.waitFor(() => {
      expect(document.querySelector('[data-rulebook-subtab="history"]')).not.toBeNull();
    });

    await userEvent.click(document.querySelector('[data-rulebook-subtab="history"]')!);
    await expect.element(page.getByText("+new rule")).toBeVisible();

    // Select second commit and verify its diff
    await userEvent.click(
      document.querySelector(
        '[data-rulebook-commit-sha="bbbbbbb222222222222222222222222222222222"]',
      )!,
    );
    await expect.element(page.getByText("+initial baseline rule")).toBeVisible();

    // Two-step rollback
    await userEvent.click(page.getByRole("button", { name: "回滚到此版本" }));
    await expect.element(page.getByText("前向生成新提交，不改写历史")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "确认回滚" }));

    await vi.waitFor(() => expect(rollbackCalls).toHaveLength(1));
    expect(rollbackCalls[0]).toMatchObject({
      environmentId: LOCAL_ENV_ID,
      sha: "bbbbbbb222222222222222222222222222222222",
      packId: "t3-web-rules",
    });
  });

  it("imports a Hindsight knowledge page into the rulebook catalog and opens it for editing", async () => {
    const packMap = new Map<string, RulebookPackDetail>([["t3-web-rules", makePackDetail()]]);
    const importCalls: Array<Record<string, unknown>> = [];

    using _env = setupTestEnv(async (input, init) => {
      const rawUrl =
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const url = new URL(rawUrl, "http://localhost");
      if (url.pathname === "/api/workbench/rulebooks/overview") {
        return jsonResponse(makeOverview([...packMap.values()]));
      }
      if (url.pathname === "/api/workbench/rulebooks/pack") {
        const id = url.searchParams.get("id") ?? "";
        const found = packMap.get(id);
        return found ? jsonResponse(found) : jsonResponse({ error: { message: "not found" } }, 404);
      }
      if (url.pathname === "/api/workbench/memory/banks") {
        return jsonResponse({
          banks: [
            {
              bankId: "bank-main",
              name: "主工作区",
              factCount: 42,
              lastWriteAt: null,
              updatedAt: null,
            },
          ],
          suggestedBankId: "bank-main",
        });
      }
      if (url.pathname === "/api/workbench/hindsight/project/pages") {
        return jsonResponse({
          bankId: "bank-main",
          tree: [],
          pages: [
            {
              id: "kp-deploy-guide",
              mentalModelId: "mm-1",
              name: "Deploy Guide",
              parentId: null,
              folderPath: "ops/deploy",
              sourceQuery: "deploy",
              consultScenario: "上线前核验",
              tags: [],
              isStale: false,
              lastRefreshedAt: null,
              lastRefreshFailedAt: null,
              refreshCron: null,
            },
          ],
        });
      }
      if (url.pathname === "/api/workbench/rulebooks/import-hindsight-page") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        importCalls.push(body);
        const importedPack = makePackDetail({
          id: String(body.packId),
          title: "Deploy Guide",
          group: String(body.group ?? "engineering"),
          boundRepos: Array.isArray(body.repos) ? body.repos.map(String) : [],
          body: "# Deploy Guide\n\nImported content.",
        });
        packMap.set(importedPack.id, importedPack);
        return jsonResponse({
          pack: importedPack,
          commitSha: "imp7777777",
          importedFrom: {
            bankId: String(body.bankId),
            pageId: String(body.pageId),
            pageName: "Deploy Guide",
          },
        });
      }
      return jsonResponse({ error: { message: "not found" } }, 404);
    });

    await using _screen = await renderRulebooksPage();
    await expect.element(page.getByRole("button", { name: "从 Hindsight 导入" })).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "从 Hindsight 导入" }));

    await vi.waitFor(() => {
      expect(
        document.querySelector('[data-import-hindsight-page-id="kp-deploy-guide"]'),
      ).not.toBeNull();
    });
    await userEvent.click(
      document.querySelector('[data-import-hindsight-page-id="kp-deploy-guide"]')!,
    );
    await expect.element(page.getByLabelText("目标规范包 ID")).toHaveValue("deploy-guide");

    await userEvent.click(page.getByRole("button", { name: "导入为规范包" }));

    await vi.waitFor(() => expect(importCalls).toHaveLength(1));
    expect(importCalls[0]).toMatchObject({
      environmentId: LOCAL_ENV_ID,
      bankId: "bank-main",
      pageId: "kp-deploy-guide",
      packId: "deploy-guide",
    });
    await expect.element(page.getByLabelText("规范标题")).toHaveValue("Deploy Guide");
  });

  it("toggles Magpie third-party skill agent sync and renders degraded state when Magpie is offline", async () => {
    let magpieOverview: MagpieSkillsOverview = {
      available: true,
      reason: null,
      sharedSkills: true,
      skillRouter: true,
      knownAgents: ["agy", "codex", "claude"],
      groups: ["frontend"],
      skills: [
        {
          name: "react-doctor",
          description: "React performance audit skill",
          group: "frontend",
          source: "github:example/react-doctor",
          agents: ["codex"],
          path: "/home/ubuntu/.magpie/skills/react-doctor",
        },
      ],
    };
    const agentUpdateCalls: Array<Record<string, unknown>> = [];

    using _env = setupTestEnv(async (input, init) => {
      const rawUrl =
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const url = new URL(rawUrl, "http://localhost");
      if (url.pathname === "/api/workbench/rulebooks/overview") {
        return jsonResponse(makeOverview([]));
      }
      if (url.pathname === "/api/workbench/rulebooks/magpie") {
        return jsonResponse(magpieOverview);
      }
      if (url.pathname === "/api/workbench/rulebooks/magpie/agents") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          name: string;
          agents: string[];
        };
        agentUpdateCalls.push(body);
        magpieOverview = {
          ...magpieOverview,
          skills: magpieOverview.skills.map((skill) =>
            skill.name === body.name ? { ...skill, agents: body.agents } : skill,
          ),
        };
        return jsonResponse({
          name: body.name,
          agents: body.agents,
          skill: magpieOverview.skills[0] ?? null,
          overview: magpieOverview,
        });
      }
      return jsonResponse({ error: { message: "not found" } }, 404);
    });

    await using screen = await renderRulebooksPage();
    await userEvent.click(document.querySelector('[data-rulebooks-view-tab="magpie"]')!);
    await expect.element(page.getByText("react-doctor")).toBeVisible();

    const claudeToggle = page.getByLabelText("react-doctor 同步到 Claude");
    await userEvent.click(claudeToggle);

    await vi.waitFor(() => expect(agentUpdateCalls).toHaveLength(1));
    expect(agentUpdateCalls[0]).toMatchObject({
      name: "react-doctor",
      agents: ["codex", "claude"],
    });

    // Simulate Magpie offline degraded state
    magpieOverview = {
      available: false,
      reason: "Magpie daemon 3430 未启动",
      sharedSkills: false,
      skillRouter: false,
      knownAgents: ["agy", "codex", "claude"],
      groups: [],
      skills: [],
    };
    await userEvent.click(page.getByLabelText("刷新 Magpie 技能"));
    await expect.element(page.getByText("Magpie 技能服务当前不可用")).toBeVisible();
    await expect.element(page.getByText("Magpie daemon 3430 未启动")).toBeVisible();
    expect(screen.container).toBeTruthy();
  });

  it("renders stacked Magpie cards for 6 agents and 900-char descriptions without overflow, supports secondary agents toggle, Chinese summary toggle, and LocalSkillDetailDialog", async () => {
    const longBrowserDesc =
      "Headless browser automation CLI built for AI coding agents to open pages, inspect accessibility snapshots, click controls, fill forms, and verify screenshots reliably. "
        .repeat(6)
        .trim();
    const longTasteDesc =
      "High-craft frontend visual design guidelines covering layout hierarchy, spacing rhythm, typography contrast, and interactive micro-states for modern web apps. "
        .repeat(6)
        .trim();
    expect(longBrowserDesc.length).toBeGreaterThanOrEqual(900);
    expect(longTasteDesc.length).toBeGreaterThanOrEqual(900);

    const translatedBrowserDesc =
      "面向 AI 编程代理的无头浏览器自动化工具，支持打开网页、读取可访问性快照、点击交互控件、填写表单以及执行多视口截图核验，适用于端到端页面巡检与回归测试。".repeat(
        4,
      );
    const translatedTasteDesc =
      "面向现代 Web 应用的高质感前端视觉设计准则，覆盖信息层级、留白节奏、字体对比度与交互微状态。";

    let magpieOverview: MagpieSkillsOverview = {
      available: true,
      reason: null,
      sharedSkills: false,
      skillRouter: false,
      knownAgents: ["agy", "codex", "claude", "grok", "workbuddy", "codebuddy"],
      knownAgentItems: [
        { id: "agy", name: "Antigravity", primary: true },
        { id: "codex", name: "Codex", primary: true },
        { id: "claude", name: "Claude", primary: true },
        { id: "grok", name: "Grok Build", primary: false },
        { id: "workbuddy", name: "WorkBuddy", primary: false },
        { id: "codebuddy", name: "CodeBuddy", primary: false },
      ],
      groups: ["前端设计", "效率工具"],
      skills: [
        {
          name: "agent-browser",
          description: longBrowserDesc,
          group: "效率工具",
          source: "vercel-labs/agent-browser",
          sourceUrl: null,
          manual: true,
          kind: "folder",
          agents: ["agy", "codex", "claude"],
          path: "/home/ubuntu/.config/magpie/library/skills/agent-browser",
          skillMdPath: "/home/ubuntu/.config/magpie/library/skills/agent-browser/SKILL.md",
        },
        {
          name: "design-taste-frontend",
          description: longTasteDesc,
          group: "前端设计",
          source: "leonxlnx/taste-skill",
          sourceUrl: "https://github.com/leonxlnx/taste-skill/tree/HEAD/skills/taste-skill",
          manual: false,
          kind: "github",
          agents: ["agy", "codex", "grok", "workbuddy"],
          path: "/home/ubuntu/.config/magpie/library/skills/design-taste-frontend",
          skillMdPath: "/home/ubuntu/.config/magpie/library/skills/design-taste-frontend/SKILL.md",
        },
        {
          name: "quarkclouddrive",
          description: "夸克网盘文件上传、下载与分享转存工具",
          group: null,
          source: null,
          sourceUrl: null,
          manual: false,
          kind: "folder",
          agents: ["agy", "claude", "codex"],
          path: "/home/ubuntu/.config/magpie/library/skills/quarkclouddrive",
        },
      ],
    };

    const agentUpdateCalls: Array<Record<string, unknown>> = [];
    const detailCalls: Array<Record<string, unknown>> = [];
    const translateDescCalls: Array<Record<string, unknown>> = [];

    using _env = setupTestEnv(async (input, init) => {
      const rawUrl =
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const url = new URL(rawUrl, "http://localhost");

      if (url.pathname === "/api/workbench/rulebooks/overview") {
        return jsonResponse(makeOverview([]));
      }
      if (url.pathname === "/api/workbench/rulebooks/magpie") {
        return jsonResponse(magpieOverview);
      }
      if (url.pathname === "/api/workbench/rulebooks/magpie/agents") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          name: string;
          agents: string[];
        };
        agentUpdateCalls.push(body);
        magpieOverview = {
          ...magpieOverview,
          skills: magpieOverview.skills.map((skill) =>
            skill.name === body.name ? { ...skill, agents: body.agents } : skill,
          ),
        };
        return jsonResponse({
          name: body.name,
          agents: body.agents,
          skill: magpieOverview.skills.find((s) => s.name === body.name) ?? null,
          overview: magpieOverview,
        });
      }
      if (url.pathname === "/api/workbench/tools/translate-descriptions") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        translateDescCalls.push(body);
        return jsonResponse({
          ok: true,
          data: {
            translations: {
              "agent-browser": translatedBrowserDesc,
              "design-taste-frontend": translatedTasteDesc,
            },
            degraded: false,
            cachedCount: 0,
            translatedCount: 2,
          },
        });
      }
      if (url.pathname === "/api/workbench/tools/skill-detail") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          skillPath: string;
          fallbackName?: string;
        };
        detailCalls.push(body);
        return jsonResponse({
          ok: true,
          data: {
            name: body.fallbackName ?? "skill",
            description: "Loaded from SKILL.md",
            frontmatter: [{ key: "name", value: body.fallbackName ?? "skill" }],
            markdown: `# ${body.fallbackName ?? "Skill"}\n\nFull SKILL.md preview body.`,
            contentHash: "hash1234567890abcdef",
          },
        });
      }
      return jsonResponse({ error: { message: `unexpected ${url.pathname}` } }, 404);
    });

    await using _screen = await renderRulebooksPage();
    await userEvent.click(document.querySelector('[data-rulebooks-view-tab="magpie"]')!);
    await expect.element(page.getByText("agent-browser")).toBeVisible();

    // 1. Badges, compact link source, no raw filesystem path noise on cards.
    await expect.element(page.getByText("仅手动")).toBeVisible();
    const tasteLink = document.querySelector<HTMLAnchorElement>(
      '[data-magpie-source-link="design-taste-frontend"]',
    );
    expect(tasteLink).not.toBeNull();
    expect(tasteLink?.textContent).toContain("leonxlnx/taste-skill");
    expect(tasteLink?.getAttribute("href")).toBe(
      "https://github.com/leonxlnx/taste-skill/tree/HEAD/skills/taste-skill",
    );
    expect(document.body.textContent).not.toContain("~/.config/magpie/library/skills");
    expect(document.body.textContent).not.toContain("/home/ubuntu/.config/magpie/library/skills");

    // 2. Default only renders 3 primary agents; secondary agents are hidden behind toggle and light synced badge.
    expect(document.querySelector('[data-magpie-toggle="agent-browser:agy"]')).not.toBeNull();
    expect(document.querySelector('[data-magpie-toggle="agent-browser:codex"]')).not.toBeNull();
    expect(document.querySelector('[data-magpie-toggle="agent-browser:claude"]')).not.toBeNull();
    expect(document.querySelector('[data-magpie-toggle="agent-browser:grok"]')).toBeNull();
    expect(document.querySelector('[data-magpie-toggle="agent-browser:workbuddy"]')).toBeNull();
    expect(document.querySelector('[data-magpie-toggle="agent-browser:codebuddy"]')).toBeNull();
    await expect.element(page.getByText("其他端已同步 2")).toBeVisible();

    // Toggle "显示其他端（3）" reveals formal names and dispatches agent sync update.
    await userEvent.click(document.querySelector('[data-magpie-secondary-agents-toggle="true"]')!);
    await expect.element(page.getByLabelText("agent-browser 同步到 Grok Build")).toBeVisible();
    await expect.element(page.getByLabelText("agent-browser 同步到 WorkBuddy")).toBeVisible();
    await expect.element(page.getByLabelText("agent-browser 同步到 CodeBuddy")).toBeVisible();

    await userEvent.click(page.getByLabelText("agent-browser 同步到 Grok Build"));
    await vi.waitFor(() => expect(agentUpdateCalls).toHaveLength(1));
    expect(agentUpdateCalls[0]).toMatchObject({
      name: "agent-browser",
      agents: ["agy", "codex", "claude", "grok"],
    });

    // 3. Chinese description translation loads by default and toggles cleanly to original English.
    await vi.waitFor(() => {
      expect(translateDescCalls.length).toBeGreaterThanOrEqual(1);
      const desc = document.querySelector('[data-magpie-skill-description="agent-browser"]');
      expect(desc?.textContent).toContain("面向 AI 编程代理的无头浏览器自动化工具");
    });

    // 4. Long description is clamped by default and expands/collapses inline; short Chinese description omits expand button.
    const browserDescEl = document.querySelector<HTMLElement>(
      '[data-magpie-skill-description="agent-browser"]',
    )!;
    expect(browserDescEl.className).toContain("line-clamp-2");
    await vi.waitFor(() => {
      expect(document.querySelector('[data-magpie-expand-desc="agent-browser"]')).not.toBeNull();
    });
    expect(document.querySelector('[data-magpie-expand-desc="design-taste-frontend"]')).toBeNull();
    const clampedHeight = browserDescEl.getBoundingClientRect().height;
    await userEvent.click(document.querySelector('[data-magpie-expand-desc="agent-browser"]')!);
    await vi.waitFor(() => {
      expect(browserDescEl.className).not.toContain("line-clamp-2");
    });
    const expandedHeight = browserDescEl.getBoundingClientRect().height;
    expect(expandedHeight).toBeGreaterThan(clampedHeight);
    await userEvent.click(document.querySelector('[data-magpie-expand-desc="agent-browser"]')!);
    await vi.waitFor(() => {
      expect(browserDescEl.className).toContain("line-clamp-2");
    });

    // Toggle Chinese -> Original English (904-char design-taste-frontend now overflows and shows expand) -> Chinese.
    await userEvent.click(document.querySelector('[data-magpie-translate-toggle="true"]')!);
    await vi.waitFor(() => {
      expect(browserDescEl.textContent).toContain("Headless browser automation CLI");
      expect(
        document.querySelector('[data-magpie-expand-desc="design-taste-frontend"]'),
      ).not.toBeNull();
    });
    await userEvent.click(document.querySelector('[data-magpie-translate-toggle="true"]')!);
    await vi.waitFor(() => {
      expect(browserDescEl.textContent).toContain("面向 AI 编程代理的无头浏览器自动化工具");
    });

    // 5. Cards never overflow horizontally on desktop or narrow viewports even with all 6 agents shown.
    for (const [width, height] of [
      [1280, 800],
      [640, 800],
    ] as const) {
      await page.viewport(width, height);
      await vi.waitFor(() => {
        const cards = document.querySelectorAll<HTMLElement>("[data-magpie-skill-name]");
        expect(cards.length).toBe(3);
        for (const card of cards) {
          expect(card.scrollWidth).toBeLessThanOrEqual(card.clientWidth + 1);
        }
      });
    }
    await page.viewport(1280, 800);

    // 6. Clicking "详情" opens LocalSkillDetailDialog and sends SKILL.md path.
    await userEvent.click(
      document.querySelector('[data-magpie-skill-detail="design-taste-frontend"]')!,
    );
    await expect.element(page.getByText("Full SKILL.md preview body.")).toBeVisible();
    expect(detailCalls[0]).toMatchObject({
      environmentId: LOCAL_ENV_ID,
      skillPath: "/home/ubuntu/.config/magpie/library/skills/design-taste-frontend/SKILL.md",
      fallbackName: "design-taste-frontend",
    });
    await userEvent.click(page.getByLabelText("关闭 Skill 详情"));
    await vi.waitFor(() => {
      expect(document.querySelector('[data-local-skill-detail-dialog="true"]')).toBeNull();
    });

    // Clicking skill name on a skill without explicit skillMdPath appends /SKILL.md automatically.
    await userEvent.click(document.querySelector('[data-magpie-skill-open="quarkclouddrive"]')!);
    await vi.waitFor(() => expect(detailCalls).toHaveLength(2));
    expect(detailCalls[1]).toMatchObject({
      environmentId: LOCAL_ENV_ID,
      skillPath: "/home/ubuntu/.config/magpie/library/skills/quarkclouddrive/SKILL.md",
      fallbackName: "quarkclouddrive",
    });
  });
});

describe("ThreadRulebooksSection", () => {
  it("shows inherited rulebooks, supports temporary suppression/restore and manual pinning via picker dialog", async () => {
    const repoPack = makePackDetail({ id: "t3-web-rules", title: "T3 前端规范" });
    const extraPack = makePackDetail({
      id: "release-flow",
      title: "发版核验流程",
      group: "workflow",
      boundRepos: [],
    });

    let pinnedPackIds: string[] = [];
    let suppressedPackIds: string[] = [];
    const overrideCalls: Array<Record<string, unknown>> = [];

    const buildResolveResponse = (): RulebookThreadResolveResponse => {
      const items: RulebookThreadResolveResponse["items"][number][] = [
        {
          pack: repoPack,
          source: "repo",
          matchedRepos: ["t3code"],
          suppressed: suppressedPackIds.includes(repoPack.id),
        },
        ...(pinnedPackIds.includes(extraPack.id)
          ? [
              {
                pack: extraPack,
                source: "thread_pinned" as const,
                matchedRepos: [],
                suppressed: false,
              },
            ]
          : []),
      ];
      return {
        threadId: THREAD_ID,
        items,
        pinnedPackIds: [...pinnedPackIds],
        suppressedPackIds: [...suppressedPackIds],
        activeCount: items.filter((item) => !item.suppressed).length,
        pendingInjection: true,
        lastInjectedAt: null,
        lastInjectedReason: null,
      };
    };

    using _env = setupTestEnv(async (input, init) => {
      const rawUrl =
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const url = new URL(rawUrl, "http://localhost");
      if (url.pathname === "/api/workbench/rulebooks/thread/resolve") {
        return jsonResponse(buildResolveResponse());
      }
      if (url.pathname === "/api/workbench/rulebooks/thread/overrides") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          pinnedPackIds: string[];
          suppressedPackIds: string[];
        };
        overrideCalls.push(body);
        pinnedPackIds = [...body.pinnedPackIds];
        suppressedPackIds = [...body.suppressedPackIds];
        return jsonResponse(buildResolveResponse());
      }
      if (url.pathname === "/api/workbench/rulebooks/overview") {
        return jsonResponse(makeOverview([repoPack, extraPack]));
      }
      return jsonResponse({ error: { message: "not found" } }, 404);
    });

    await using screen = await render(
      <SharedTooltipProvider>
        <ThreadRulebooksSection
          environmentId={LOCAL_ENV_ID}
          threadId={THREAD_ID}
          projectId={PROJECT_ID}
          workspaceRoot="/home/ubuntu/agent/t3code"
        />
      </SharedTooltipProvider>,
    );

    await expect.element(page.getByText("生效规范")).toBeVisible();
    await expect.element(page.getByText("待注入")).toBeVisible();
    await expect.element(page.getByText("T3 前端规范")).toBeVisible();
    await expect.element(page.getByText("仓库 · t3code")).toBeVisible();

    // Temporarily suppress inherited rulebook
    await userEvent.click(page.getByLabelText("在本对话暂时屏蔽 T3 前端规范"));
    await vi.waitFor(() => expect(overrideCalls).toHaveLength(1));
    expect(overrideCalls[0]?.suppressedPackIds).toEqual(["t3-web-rules"]);
    await expect.element(page.getByText("已屏蔽")).toBeVisible();

    // Restore suppressed rulebook
    await userEvent.click(page.getByLabelText("恢复 T3 前端规范"));
    await vi.waitFor(() => expect(overrideCalls).toHaveLength(2));
    expect(overrideCalls[1]?.suppressedPackIds).toEqual([]);

    // Open picker dialog and manually pin release-flow
    await userEvent.click(page.getByLabelText("加挂规范包"));
    await vi.waitFor(() => {
      expect(
        document.querySelector('[data-rulebooks-picker-pack-id="release-flow"]'),
      ).not.toBeNull();
    });
    await userEvent.click(
      document.querySelector('[data-rulebooks-picker-pack-id="release-flow"]')!,
    );
    await userEvent.click(page.getByRole("button", { name: "保存" }));

    await vi.waitFor(() => expect(overrideCalls).toHaveLength(3));
    expect(overrideCalls[2]?.pinnedPackIds).toEqual(["release-flow"]);
    await expect.element(page.getByText("发版核验流程")).toBeVisible();
    await expect.element(page.getByText("手动")).toBeVisible();

    // Re-open picker and click 管理规范库 to navigate to /rulebooks
    await userEvent.click(page.getByLabelText("加挂规范包"));
    await vi.waitFor(() => {
      expect(document.querySelector('[data-rulebooks-picker-manage="true"]')).not.toBeNull();
    });
    await userEvent.click(document.querySelector('[data-rulebooks-picker-manage="true"]')!);
    await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe("/rulebooks"));
  });

  it("hides automatically on remote environments and /linked/ read-only routes without calling Sidecar", async () => {
    using env = setupTestEnv(async () => jsonResponse({}, 500));

    await using remoteScreen = await render(
      <SharedTooltipProvider>
        <ThreadRulebooksSection
          environmentId={REMOTE_ENV_ID}
          threadId={THREAD_ID}
          projectId={PROJECT_ID}
          workspaceRoot="/remote/repo"
        />
      </SharedTooltipProvider>,
    );
    expect(remoteScreen.container.querySelector("[data-thread-rulebooks-section]")).toBeNull();

    await using linkedScreen = await render(
      <SharedTooltipProvider>
        <ThreadRulebooksSection
          environmentId={LOCAL_ENV_ID}
          threadId={THREAD_ID}
          projectId={PROJECT_ID}
          workspaceRoot="/home/ubuntu/agent/t3code"
        />
      </SharedTooltipProvider>,
      { router: "/linked/env-via/env-local/thread-1" },
    );
    expect(linkedScreen.container.querySelector("[data-thread-rulebooks-section]")).toBeNull();
    expect(env.fetchMock).not.toHaveBeenCalled();
  });
});

describe("prepareThreadRulebooksContextForSend", () => {
  it("injects on first turn with draft worktreeRepositories, deduplicates on follow-up, re-injects when subrepos change, and skips slash commands and non-local envs", async () => {
    const prepareBodies: Array<Record<string, unknown>> = [];
    const markBodies: Array<Record<string, unknown>> = [];
    let callIdx = 0;

    using env = setupTestEnv(async (input, init) => {
      const rawUrl =
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const url = new URL(rawUrl, "http://localhost");
      if (url.pathname === "/api/workbench/rulebooks/thread/prepare-send") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        prepareBodies.push(body);
        callIdx += 1;
        if (callIdx === 1) {
          return jsonResponse({
            shouldInject: true,
            reason: "first_turn",
            activeCount: 2,
            activePackIds: ["t3-web-rules", "release-flow"],
            block: {
              filename: "thread-rulebooks-guide.txt",
              text: "### T3 前端规范 (t3-web-rules)\n- 硬约束摘要：\n  - 不触碰 apps/server",
            },
            commitState: {
              signature: "sig-turn-1",
              compactionId: null,
              providerInstanceId: "codex",
              reason: "first_turn",
            },
          });
        }
        if (callIdx === 2) {
          return jsonResponse({
            shouldInject: false,
            activeCount: 2,
            activePackIds: ["t3-web-rules", "release-flow"],
          });
        }
        return jsonResponse({
          shouldInject: true,
          reason: "changed",
          activeCount: 1,
          activePackIds: ["colab-rules"],
          block: {
            filename: "thread-rulebooks-guide.txt",
            text: "### Colab 规范 (colab-rules)",
          },
          commitState: {
            signature: "sig-turn-3",
            compactionId: null,
            providerInstanceId: "codex",
            reason: "changed",
          },
        });
      }
      if (url.pathname === "/api/workbench/rulebooks/thread/mark-injected") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        markBodies.push(body);
        return jsonResponse({
          ok: true,
          threadId: THREAD_ID,
          lastInjectedSignature: String(body.signature ?? ""),
          lastInjectedCompactionId: null,
          lastInjectedProviderInstanceId: "codex",
          lastInjectedMessageId: String(body.messageId ?? ""),
          lastInjectedReason: "first_turn",
          lastInjectedAt: "2026-12-12T12:00:00Z",
        });
      }
      return jsonResponse({ error: { message: "not found" } }, 404);
    });

    // 1. Slash command skips immediately without fetch
    const slashResult = await prepareThreadRulebooksContextForSend({
      environmentId: LOCAL_ENV_ID,
      threadId: THREAD_ID,
      promptText: "/compact",
      projectId: PROJECT_ID,
      workspaceRoot: "/home/ubuntu/agent",
      isFirstTurn: false,
    });
    expect(slashResult.contextRecords).toEqual([]);
    expect(slashResult.commitState).toBeNull();
    expect(env.fetchMock).not.toHaveBeenCalled();

    // 2. Non-local environment and /linked/ pathname skip without fetch
    const remoteResult = await prepareThreadRulebooksContextForSend({
      environmentId: REMOTE_ENV_ID,
      threadId: THREAD_ID,
      promptText: "修改前端页面",
      projectId: PROJECT_ID,
      workspaceRoot: "/remote/t3code",
      isFirstTurn: true,
    });
    expect(remoteResult.contextRecords).toEqual([]);
    const linkedResult = await prepareThreadRulebooksContextForSend({
      environmentId: LOCAL_ENV_ID,
      threadId: THREAD_ID,
      promptText: "修改前端页面",
      projectId: PROJECT_ID,
      workspaceRoot: "/home/ubuntu/agent/t3code",
      pathname: "/linked/env-via/env-local/thread-1",
      isFirstTurn: true,
    });
    expect(linkedResult.contextRecords).toEqual([]);
    expect(env.fetchMock).not.toHaveBeenCalled();

    // 3. Draft first turn with worktreeRepositories injects 1 rulebooks context record
    const firstTurn = await prepareThreadRulebooksContextForSend({
      environmentId: LOCAL_ENV_ID,
      threadId: THREAD_ID,
      promptText: "帮我实现规范库页面",
      projectId: PROJECT_ID,
      workspaceRoot: "/home/ubuntu/agent",
      worktreeRepositories: [{ path: "t3code" }, { path: "/home/ubuntu/agent/colab" }],
      providerInstanceId: "codex",
      isFirstTurn: true,
    });
    expect(prepareBodies).toHaveLength(1);
    expect(prepareBodies[0]?.repoNames).toEqual(["t3code", "colab"]);
    expect(prepareBodies[0]?.repoPaths).toEqual([
      "/home/ubuntu/agent/t3code",
      "/home/ubuntu/agent/colab",
    ]);
    expect(firstTurn.contextRecords).toHaveLength(1);
    const parsedFirst = parseThreadRulebooksContextRecord(firstTurn.contextRecords[0]);
    expect(parsedFirst?.payload.title).toBe("生效规范 · 2");
    expect(parsedFirst?.payload.subtitle).toBe("首轮注入");
    expect(parsedFirst?.payload.content).toContain("<t3_thread_rulebooks>");

    // Commit receipt updates store lastInjectedAt & clears pendingInjection
    const threadKey = threadRulebooksKey(LOCAL_ENV_ID, THREAD_ID);
    useRulebooksStore.getState().setEntry(threadKey, {
      requestKey: "rk-1",
      data: {
        threadId: THREAD_ID,
        items: [],
        pinnedPackIds: [],
        suppressedPackIds: [],
        activeCount: 2,
        pendingInjection: true,
        lastInjectedAt: null,
        lastInjectedReason: null,
      },
      error: null,
    });
    await commitThreadRulebooksInjection({
      environmentId: LOCAL_ENV_ID,
      threadId: THREAD_ID,
      commitState: firstTurn.commitState!,
      messageId: "msg-1",
      providerInstanceId: "codex",
    });
    expect(markBodies).toHaveLength(1);
    expect(useRulebooksStore.getState().entries[threadKey]?.data?.pendingInjection).toBe(false);
    expect(useRulebooksStore.getState().entries[threadKey]?.data?.lastInjectedAt).toBe(
      "2026-12-12T12:00:00Z",
    );

    // 4. Follow-up turn deduplicates (0 context records)
    const secondTurn = await prepareThreadRulebooksContextForSend({
      environmentId: LOCAL_ENV_ID,
      threadId: THREAD_ID,
      promptText: "继续修改",
      projectId: PROJECT_ID,
      workspaceRoot: "/home/ubuntu/agent",
      worktreeRepositories: [{ path: "t3code" }, { path: "/home/ubuntu/agent/colab" }],
      providerInstanceId: "codex",
      isFirstTurn: false,
    });
    expect(secondTurn.contextRecords).toEqual([]);
    expect(secondTurn.commitState).toBeNull();

    // 5. Subrepo change via taskFolder triggers re-injection with updated repoNames/repoPaths
    const updatedTaskFolder: TaskFolder = {
      root: "/home/ubuntu/.t3/worktrees/agent/wt-1",
      projectId: PROJECT_ID,
      projectRoot: "/home/ubuntu/agent",
      anchor: "/home/ubuntu/agent",
      projectPath: "/home/ubuntu/.t3/worktrees/agent/wt-1",
      projectIsWorktree: false,
      repositories: [
        {
          name: "colab",
          repositoryPath: "/home/ubuntu/agent/colab",
          worktreePath: "/home/ubuntu/.t3/worktrees/agent/wt-1/colab",
        },
      ],
    };
    const thirdTurn = await prepareThreadRulebooksContextForSend({
      environmentId: LOCAL_ENV_ID,
      threadId: THREAD_ID,
      promptText: "现在开始改 colab",
      projectId: PROJECT_ID,
      workspaceRoot: "/home/ubuntu/agent",
      taskFolder: updatedTaskFolder,
      providerInstanceId: "codex",
      isFirstTurn: false,
    });
    expect(prepareBodies).toHaveLength(3);
    expect(prepareBodies[2]?.repoNames).toEqual(["colab"]);
    expect(prepareBodies[2]?.repoPaths).toEqual([
      "/home/ubuntu/agent/colab",
      "/home/ubuntu/.t3/worktrees/agent/wt-1/colab",
    ]);
    expect(thirdTurn.contextRecords).toHaveLength(1);
    const parsedThird = parseThreadRulebooksContextRecord(thirdTurn.contextRecords[0]);
    expect(parsedThird?.payload.title).toBe("生效规范 · 1");
    expect(parsedThird?.payload.subtitle).toBe("规范变更重注");
  });

  it("handles cleared rulebooks block and silently degrades when Sidecar is unreachable", async () => {
    using _envCleared = setupTestEnv(async () =>
      jsonResponse({
        shouldInject: true,
        reason: "cleared",
        activeCount: 0,
        activePackIds: [],
        block: {
          filename: "thread-rulebooks-guide.txt",
          text: "本对话生效规范已清空，后续不再套用此前注入的对话级规范约束。",
        },
        commitState: {
          signature: "",
          compactionId: null,
          providerInstanceId: "codex",
          reason: "cleared",
        },
      }),
    );

    const clearedResult = await prepareThreadRulebooksContextForSend({
      environmentId: LOCAL_ENV_ID,
      threadId: THREAD_ID,
      promptText: "继续",
      projectId: PROJECT_ID,
      workspaceRoot: "/home/ubuntu/agent/t3code",
    });
    expect(clearedResult.contextRecords).toHaveLength(1);
    const parsedCleared = parseThreadRulebooksContextRecord(clearedResult.contextRecords[0]);
    expect(parsedCleared?.payload.category).toBe("cleared");
    expect(parsedCleared?.payload.title).toBe("生效规范已清空");

    using _envDown = setupTestEnv(async () => {
      throw new TypeError("Failed to fetch");
    });

    const degraded = await prepareThreadRulebooksContextForSend({
      environmentId: LOCAL_ENV_ID,
      threadId: THREAD_ID,
      promptText: "网络断开也能发消息",
      projectId: PROJECT_ID,
      workspaceRoot: "/home/ubuntu/agent/t3code",
    });
    expect(degraded).toEqual({ contextRecords: [], commitState: null });
  });
});
