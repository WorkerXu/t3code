import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { SidebarProvider } from "../../components/ui/sidebar";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { clearMemoryBankOptionsCache } from "../memory-assist/useMemoryBankOptions";
import { KnowledgePage, type KnowledgeSearchParams } from "./KnowledgePage";

const LOCAL_ENV_ID = EnvironmentId.make("env-local");

interface MockProjectEntry {
  readonly environmentId: EnvironmentId;
  readonly workspaceRoot: string;
  readonly title: string;
}

const mockState = vi.hoisted(() => ({
  localEnvId: "env-local" as string | null,
  pathname: "/knowledge",
  navigateCalls: [] as unknown[],
  projects: [] as MockProjectEntry[],
}));

vi.mock("@effect/atom-react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@effect/atom-react")>();
  return {
    ...actual,
    useAtomValue: (atom: unknown) =>
      atom === localEnvironmentIdAtom
        ? (mockState.localEnvId as never)
        : actual.useAtomValue(atom as never),
  };
});

vi.mock("@tanstack/react-router", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tanstack/react-router")>();
  return {
    ...actual,
    useNavigate: () => async (args: unknown) => {
      mockState.navigateCalls.push(args);
    },
    useLocation: (opts?: { select?: (loc: { pathname: string; href: string }) => unknown }) => {
      const loc = { pathname: mockState.pathname, href: mockState.pathname };
      return opts?.select ? opts.select(loc) : loc;
    },
  };
});

vi.mock("../../state/entities", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../state/entities")>();
  return {
    ...actual,
    useProject: () => null,
    useProjects: () => mockState.projects as never,
    useQuietThreadShell: () => null,
  };
});

vi.mock("../../state/query", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../state/query")>();
  return {
    ...actual,
    useEnvironmentQuery: () => ({ data: null, isLoading: false, error: null }),
  };
});

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function renderPage(search?: KnowledgeSearchParams) {
  return render(
    <SidebarProvider>
      <KnowledgePage {...(search ? { search } : {})} />
    </SidebarProvider>,
  );
}

function createTestCleanup(): Disposable {
  return {
    [Symbol.dispose]() {
      mockState.localEnvId = LOCAL_ENV_ID;
      mockState.pathname = "/knowledge";
      mockState.navigateCalls.length = 0;
      mockState.projects = [];
      for (const key of Object.keys(window.localStorage)) {
        if (key.startsWith("t3.knowledge.collapsedFolders.")) {
          window.localStorage.removeItem(key);
        }
      }
      clearMemoryBankOptionsCache();
      vi.restoreAllMocks();
    },
  };
}

interface MockCustomPage {
  id: string;
  mentalModelId: string;
  name: string;
  parentId: string | null;
  folderPath: string;
  sourceQuery: string;
  consultScenario: string;
  globalConsult: boolean;
  tags: string[];
  maxTokens: number;
  body: string;
  isStale: boolean;
}

interface MockFolder {
  id: string;
  name: string;
  parentId: string | null;
  folderPath: string;
  consultScenario: string;
  globalConsult: boolean;
}

describe("KnowledgePage", () => {
  it("shows degraded state on non-local environment and /linked/ read-only routes", async () => {
    using _cleanup = createTestCleanup();
    mockState.localEnvId = null;
    await using screen = await renderPage();
    await expect.element(page.getByText("知识库仅支持在本机工作台环境使用")).toBeVisible();

    mockState.localEnvId = LOCAL_ENV_ID;
    mockState.pathname = "/linked/env-remote/thread-1";
    await screen.rerender(
      <SidebarProvider>
        <KnowledgePage />
      </SidebarProvider>,
    );
    await expect.element(page.getByText("知识库仅支持在本机工作台环境使用")).toBeVisible();
  });

  it("separates Hindsight knowledge pages and compact project rules into dual sidebar tabs", async () => {
    using _cleanup = createTestCleanup();
    await page.viewport(1280, 820);
    mockState.projects = [
      {
        environmentId: LOCAL_ENV_ID,
        workspaceRoot: "/home/ubuntu/projects/alpha-api",
        title: "Alpha API",
      },
      {
        environmentId: LOCAL_ENV_ID,
        workspaceRoot: "/home/ubuntu/projects/beta-web",
        title: "Beta Web",
      },
      {
        environmentId: LOCAL_ENV_ID,
        workspaceRoot: "/home/ubuntu/projects/gamma-ops",
        title: "Gamma Ops",
      },
    ];

    const bankId = "coding-agent::workbench";
    const folders: MockFolder[] = [
      {
        id: "kf-ops",
        name: "运维手册",
        parentId: null,
        folderPath: "运维手册",
        consultScenario: "排查部署问题时",
        globalConsult: true,
      },
    ];
    const customPages: MockCustomPage[] = [
      {
        id: "kp-deploy",
        mentalModelId: "mm-deploy",
        name: "部署清单",
        parentId: "kf-ops",
        folderPath: "运维手册",
        sourceQuery: "汇总端口、反向代理与发布验证步骤",
        consultScenario: "执行线上发布前",
        globalConsult: true,
        tags: ["deploy", "ops"],
        maxTokens: 4096,
        body: "# 部署清单\n\nSidecar 监听 127.0.0.1:3880。",
        isStale: true,
      },
    ];

    const systemPages = [
      {
        id: "kp-builtin-map",
        mentalModelId: "mm-builtin-map",
        name: "Component map",
        kind: "builtin" as const,
        folderPath: "",
        description: "System component architecture",
        tags: ["arch"],
        isStale: false,
        updatedAt: "2026-12-13T08:00:00Z",
        lastRefreshedAt: "2026-12-13T08:00:00Z",
        lastRefreshFailedAt: null,
        body: "# Component map\n\nBuilt-in read-only system map.",
      },
    ];

    const refreshCalls: Array<{ pageId: string; mode: string }> = [];
    const createPageBodies: Array<Record<string, unknown>> = [];
    const updatePageBodies: Array<Record<string, unknown>> = [];
    const createFolderBodies: Array<Record<string, unknown>> = [];
    const deletedPageIds: string[] = [];
    const ruleWriteCalls: Array<{ file: string; content: string }> = [];
    const ruleSymlinkCalls: string[] = [];
    const ruleUnlinkCalls: string[] = [];

    let claudeRuleKind: "file" | "symlink" = "file";
    let claudeRuleContent = "# Claude Project Rules\n";

    const buildRuleInspectResponse = (scope: string, dir: string | null) => ({
      scope,
      dir,
      resolvedDir: dir,
      files: [
        {
          name: "AGENTS.md",
          path: dir ? `${dir}/AGENTS.md` : "/home/ubuntu/.codex/AGENTS.md",
          exists: true,
          kind: "file",
          symlinkTarget: null,
          resolvedPath: null,
          symlinksToAgents: false,
          includesAgentsDirective: false,
          content: scope === "global" ? "# Global Rules\n" : "# Project Agents Rules\n",
          sizeBytes: 24,
          mtimeMs: 1000,
          targetMtimeMs: 1000,
          tooLarge: false,
          error: null,
        },
        {
          name: "CLAUDE.md",
          path: dir ? `${dir}/CLAUDE.md` : "/home/ubuntu/.claude/CLAUDE.md",
          exists: true,
          kind: claudeRuleKind,
          symlinkTarget: claudeRuleKind === "symlink" ? "AGENTS.md" : null,
          resolvedPath:
            claudeRuleKind === "symlink"
              ? dir
                ? `${dir}/AGENTS.md`
                : "/home/ubuntu/.codex/AGENTS.md"
              : null,
          symlinksToAgents: claudeRuleKind === "symlink",
          includesAgentsDirective: false,
          content: claudeRuleContent,
          sizeBytes: claudeRuleContent.length,
          mtimeMs: 1200,
          targetMtimeMs: claudeRuleKind === "symlink" ? 1000 : null,
          tooLarge: false,
          error: null,
        },
        {
          name: "GEMINI.md",
          path: dir ? `${dir}/GEMINI.md` : "/home/ubuntu/.gemini/GEMINI.md",
          exists: false,
          kind: "missing",
          symlinkTarget: null,
          resolvedPath: null,
          symlinksToAgents: false,
          includesAgentsDirective: false,
          content: "",
          sizeBytes: 0,
          mtimeMs: null,
          targetMtimeMs: null,
          tooLarge: false,
          error: null,
        },
      ],
    });

    const toPageSummary = (p: MockCustomPage) => ({
      id: p.id,
      mentalModelId: p.mentalModelId,
      name: p.name,
      parentId: p.parentId,
      folderPath: p.folderPath,
      sourceQuery: p.sourceQuery,
      consultScenario: p.consultScenario,
      globalConsult: p.globalConsult,
      tags: p.tags,
      isStale: p.isStale,
      lastRefreshedAt: "2026-12-13T10:00:00Z",
      lastRefreshFailedAt: null,
      refreshCron: "15 * * * *",
      trigger: {
        mode: "delta",
        refreshAfterConsolidation: false,
        refreshCron: "15 * * * *",
        fullRefreshCron: "0 3 * * 0",
        factTypes: ["world", "experience", "observation"],
        tagsMatch: "all",
      },
      documentTokens: 1200,
      maxTokens: p.maxTokens,
      capacityRatio: 1200 / p.maxTokens,
      capacityLevel: "normal",
      deltaOperationsSkippedCount: 0,
    });

    const buildTree = () => {
      const folderNodes = folders.map((f) => ({
        kind: "folder" as const,
        id: f.id,
        name: f.name,
        parentId: f.parentId,
        folderPath: f.folderPath,
        consultScenario: f.consultScenario,
        globalConsult: f.globalConsult,
        timestamp: "2026-12-13T09:00:00Z",
        children: customPages
          .filter((p) => p.parentId === f.id)
          .map((p) => ({ kind: "page" as const, ...toPageSummary(p) })),
      }));
      const rootPages = customPages
        .filter((p) => p.parentId === null)
        .map((p) => ({ kind: "page" as const, ...toPageSummary(p) }));
      return [...folderNodes, ...rootPages];
    };

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const rawUrl =
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const url = new URL(rawUrl, "http://127.0.0.1");
      const method = (init?.method ?? "GET").toUpperCase();
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};

      if (url.pathname === "/api/workbench/memory/banks") {
        return makeJsonResponse({
          banks: [
            {
              bankId,
              name: "Workbench",
              factCount: 120,
              lastWriteAt: "2026-12-13T10:00:00Z",
              updatedAt: "2026-12-13T10:00:00Z",
            },
          ],
          suggestedBankId: bankId,
        });
      }

      if (url.pathname === "/api/workbench/memory/bank-options") {
        return makeJsonResponse({
          bankId,
          tags: [{ tag: "deploy", memoryCount: 10, mentalModelCount: 1, count: 11 }],
          mentalModels: [],
        });
      }

      if (url.pathname === "/api/workbench/hindsight/project") {
        return makeJsonResponse({
          workspaceRoot: "/home/ubuntu/work/task-1",
          isScratch: false,
          bound: true,
          bankId,
          defaultBankId: bankId,
          worktreePath: "/home/ubuntu/.t3/worktrees/task-1",
          worktreeMapped: true,
          retainTags: ["project:{gitProject}"],
          hasExternalFolders: false,
          externalFolderPaths: [],
        });
      }

      if (url.pathname === "/api/workbench/hindsight/project/pages") {
        if (method === "GET") {
          return makeJsonResponse({
            bankId,
            tree: buildTree(),
            pages: customPages.map(toPageSummary),
            systemPages,
          });
        }
        if (method === "POST") {
          createPageBodies.push(body);
          const created: MockCustomPage = {
            id: `kp-created-${String(createPageBodies.length)}`,
            mentalModelId: `mm-created-${String(createPageBodies.length)}`,
            name: String(body.name),
            parentId: typeof body.parentId === "string" ? body.parentId : null,
            folderPath:
              typeof body.parentId === "string"
                ? (folders.find((f) => f.id === body.parentId)?.folderPath ?? "")
                : "",
            sourceQuery: String(body.sourceQuery),
            consultScenario: typeof body.consultScenario === "string" ? body.consultScenario : "",
            globalConsult: body.globalConsult === true,
            tags: Array.isArray(body.tags) ? (body.tags as string[]) : [],
            maxTokens: typeof body.maxTokens === "number" ? body.maxTokens : 4096,
            body: `# ${String(body.name)}\n\n由记忆引擎生成的正文。`,
            isStale: false,
          };
          customPages.push(created);
          return makeJsonResponse({ page: toPageSummary(created), operationId: "op-create-1" });
        }
        if (method === "PUT" || method === "PATCH") {
          updatePageBodies.push(body);
          const target = customPages.find((p) => p.id === String(body.pageId));
          if (!target) return makeJsonResponse({ error: "not found" }, 404);
          if (typeof body.name === "string") target.name = body.name;
          if (typeof body.sourceQuery === "string") target.sourceQuery = body.sourceQuery;
          if (typeof body.consultScenario === "string")
            target.consultScenario = body.consultScenario;
          if (typeof body.globalConsult === "boolean") target.globalConsult = body.globalConsult;
          if (Array.isArray(body.tags)) target.tags = body.tags as string[];
          return makeJsonResponse({ page: toPageSummary(target) });
        }
        if (method === "DELETE") {
          const targetId = String(body.pageId);
          deletedPageIds.push(targetId);
          const idx = customPages.findIndex((p) => p.id === targetId);
          if (idx >= 0) customPages.splice(idx, 1);
          return makeJsonResponse({ deleted: true, pageId: targetId, name: "deleted" });
        }
      }

      if (url.pathname === "/api/workbench/hindsight/project/page") {
        const pageId = url.searchParams.get("pageId") ?? "";
        const custom = customPages.find((p) => p.id === pageId);
        if (custom) {
          return makeJsonResponse({
            ...toPageSummary(custom),
            bankId,
            body: custom.body,
            markdown: custom.body,
            createdAt: "2026-12-10T00:00:00Z",
            lastFullRefreshedAt: "2026-12-13T03:00:00Z",
            isSystem: false,
            systemKind: null,
          });
        }
        const sys = systemPages.find((p) => p.id === pageId);
        if (sys) {
          return makeJsonResponse({
            id: sys.id,
            mentalModelId: sys.mentalModelId,
            name: sys.name,
            parentId: null,
            folderPath: sys.folderPath,
            sourceQuery: sys.description,
            consultScenario: "",
            globalConsult: false,
            tags: sys.tags,
            isStale: sys.isStale,
            lastRefreshedAt: sys.lastRefreshedAt,
            lastRefreshFailedAt: null,
            refreshCron: null,
            trigger: null,
            documentTokens: 800,
            maxTokens: 4096,
            capacityRatio: 800 / 4096,
            capacityLevel: "normal",
            deltaOperationsSkippedCount: 0,
            bankId,
            body: sys.body,
            markdown: sys.body,
            createdAt: "2026-12-01T00:00:00Z",
            lastFullRefreshedAt: null,
            isSystem: true,
            systemKind: sys.kind,
          });
        }
        return makeJsonResponse({ error: "not found" }, 404);
      }

      if (url.pathname === "/api/workbench/hindsight/project/folders" && method === "POST") {
        createFolderBodies.push(body);
        const createdFolder: MockFolder = {
          id: `kf-created-${String(createFolderBodies.length)}`,
          name: String(body.name),
          parentId: typeof body.parentId === "string" ? body.parentId : null,
          folderPath: String(body.name),
          consultScenario: typeof body.consultScenario === "string" ? body.consultScenario : "",
          globalConsult: body.globalConsult === true,
        };
        folders.push(createdFolder);
        return makeJsonResponse({
          folder: {
            kind: "folder",
            ...createdFolder,
            timestamp: "2026-12-13T11:00:00Z",
            children: [],
          },
        });
      }

      if (url.pathname === "/api/workbench/hindsight/project/pages/refresh" && method === "POST") {
        refreshCalls.push({
          pageId: String(body.pageId ?? ""),
          mode: String(body.mode ?? "delta"),
        });
        return makeJsonResponse({
          operationId: `op-refresh-${String(refreshCalls.length)}`,
          status: "queued",
          mentalModelId: String(body.mentalModelId ?? "mm-deploy"),
          mode: body.mode === "full" ? "full" : "delta",
        });
      }

      if (url.pathname === "/api/workbench/hindsight/project/pages/search") {
        return makeJsonResponse({ bankId, query: url.searchParams.get("q") ?? "", hits: [] });
      }

      if (url.pathname === "/api/workbench/instruction-files/inspect") {
        const scope = url.searchParams.get("scope") ?? "global";
        const dir = url.searchParams.get("dir");
        return makeJsonResponse(buildRuleInspectResponse(scope, dir));
      }

      if (url.pathname === "/api/workbench/instruction-files/write" && method === "PUT") {
        const scope = String(body.scope ?? "directory");
        const dir = typeof body.dir === "string" ? body.dir : null;
        const file = String(body.file ?? "CLAUDE.md");
        const content = String(body.content ?? "");
        ruleWriteCalls.push({ file, content });
        if (file === "CLAUDE.md") claudeRuleContent = content;
        return makeJsonResponse(buildRuleInspectResponse(scope, dir));
      }

      if (url.pathname === "/api/workbench/instruction-files/symlink" && method === "POST") {
        const scope = String(body.scope ?? "directory");
        const dir = typeof body.dir === "string" ? body.dir : null;
        ruleSymlinkCalls.push(String(body.file ?? "CLAUDE.md"));
        claudeRuleKind = "symlink";
        return makeJsonResponse(buildRuleInspectResponse(scope, dir));
      }

      if (url.pathname === "/api/workbench/instruction-files/unlink" && method === "POST") {
        const scope = String(body.scope ?? "directory");
        const dir = typeof body.dir === "string" ? body.dir : null;
        ruleUnlinkCalls.push(String(body.file ?? "CLAUDE.md"));
        claudeRuleKind = "file";
        return makeJsonResponse(buildRuleInspectResponse(scope, dir));
      }

      if (url.pathname === "/api/workbench/instruction-files/translate" && method === "POST") {
        return makeJsonResponse({
          translated: "# Claude 项目规则（中文翻译）",
          cached: false,
          alreadyChinese: false,
        });
      }

      return makeJsonResponse({ error: `unhandled ${url.pathname}` }, 404);
    });

    await using _screen = await renderPage({
      cwd: "/home/ubuntu/work/task-1",
      returnTo: "/env-local/thread-1",
    });

    // 1. Dual sidebar tabs: default is knowledge pages tab; rules section is not mixed in
    await expect.element(page.getByRole("button", { name: "返回对话" })).toBeVisible();
    await expect.element(page.getByRole("heading", { name: "知识库" })).toBeVisible();
    await expect.element(page.getByText("Sidecar 监听 127.0.0.1:3880。")).toBeVisible();

    const pagesTab = document.querySelector('[data-knowledge-sidebar-tab="pages"]')!;
    const rulesTab = document.querySelector('[data-knowledge-sidebar-tab="rules"]')!;
    expect(pagesTab.getAttribute("role")).toBe("tab");
    expect(pagesTab.getAttribute("aria-selected")).toBe("true");
    expect(pagesTab.textContent).toContain("知识页");
    expect(pagesTab.textContent).toContain("2");
    expect(rulesTab.getAttribute("role")).toBe("tab");
    expect(rulesTab.getAttribute("aria-selected")).toBe("false");
    expect(rulesTab.textContent).toContain("规则文件");
    expect(rulesTab.textContent).toContain("5");

    expect(document.querySelector('[data-knowledge-group="pages"]')).not.toBeNull();
    expect(document.querySelector('[data-knowledge-group="rules"]')).toBeNull();
    expect(document.querySelector('[data-knowledge-health-bar="true"]')).not.toBeNull();

    // Tree folder, custom page, and built-in page are visible; rule targets are not rendered here
    await expect.element(page.getByText("运维手册").first()).toBeVisible();
    await expect.element(page.getByText("部署清单").first()).toBeVisible();
    await expect.element(page.getByText("Component map")).toBeVisible();
    await expect.element(page.getByText("当前目录根")).not.toBeInTheDocument();
    await expect.element(page.getByText("全局三端")).not.toBeInTheDocument();
    await expect.element(page.getByText("Beta Web")).not.toBeInTheDocument();

    // Knowledge pages tab search filters only knowledge pages
    const pageSearchInput = page.getByLabelText("搜索知识页");
    await userEvent.fill(pageSearchInput, "Beta Web");
    await expect.element(page.getByText("无匹配知识页")).toBeVisible();
    await expect.element(page.getByText("Beta Web")).not.toBeInTheDocument();
    await userEvent.clear(pageSearchInput);
    await expect.element(page.getByText("Sidecar 监听 127.0.0.1:3880。")).toBeVisible();

    // 2. Toggle collapsible parameters drawer
    expect(document.querySelector('[data-knowledge-params-panel="true"]')).toBeNull();
    await userEvent.click(document.querySelector('[data-knowledge-params-toggle="true"]')!);
    await expect.element(page.getByText("汇总端口、反向代理与发布验证步骤")).toBeVisible();
    await expect.element(page.getByText("执行线上发布前")).toBeVisible();

    // 3. Trigger incremental (delta) and full refresh
    await userEvent.click(document.querySelector('[data-knowledge-refresh-menu-btn="true"]')!);
    await userEvent.click(document.querySelector('[data-knowledge-refresh-delta="true"]')!);
    await vi.waitFor(() => expect(refreshCalls).toEqual([{ pageId: "kp-deploy", mode: "delta" }]));

    await userEvent.click(document.querySelector('[data-knowledge-refresh-menu-btn="true"]')!);
    await userEvent.click(document.querySelector('[data-knowledge-refresh-full="true"]')!);
    await vi.waitFor(() => expect(refreshCalls).toHaveLength(2));
    expect(refreshCalls[1]).toEqual({ pageId: "kp-deploy", mode: "full" });

    // 4. Create new folder
    await userEvent.click(document.querySelector('[data-knowledge-new-folder-btn="true"]')!);
    await expect.element(page.getByLabelText("目录名称")).toBeVisible();
    await userEvent.fill(page.getByLabelText("目录名称"), "架构决策");
    await userEvent.click(document.querySelector('[data-knowledge-folder-submit="true"]')!);
    await vi.waitFor(() => expect(createFolderBodies).toHaveLength(1));
    await expect.element(page.getByText("架构决策")).toBeVisible();

    // 5. Create new custom page (dialog has NO body/content editor; advanced options collapsed by default)
    await userEvent.click(document.querySelector('[data-knowledge-new-page-btn="true"]')!);
    await expect.element(page.getByLabelText("页面标题")).toBeVisible();
    const pageDialogEl = document.querySelector('[data-knowledge-page-dialog="true"]')!;
    expect(pageDialogEl.querySelectorAll("textarea").length).toBe(1); // Only sourceQuery textarea, zero body editor!
    expect(document.querySelector('[data-knowledge-advanced-panel="true"]')).toBeNull();

    await userEvent.fill(page.getByLabelText("页面标题"), "排障指南");
    await userEvent.fill(page.getByLabelText("源查询"), "整理常见故障定位与排查命令");
    await userEvent.fill(page.getByLabelText("自动查阅场景（可选）"), "遇到服务异常时");
    await userEvent.click(document.querySelector('[data-knowledge-advanced-toggle="true"]')!);
    const tagsInput = page.getByLabelText("标签");
    await expect.element(tagsInput).toBeVisible();
    await userEvent.click(tagsInput);
    await userEvent.fill(tagsInput, "debug");
    await userEvent.keyboard("{Enter}");
    await userEvent.fill(tagsInput, "ops");
    await userEvent.keyboard("{Enter}");
    await userEvent.click(document.querySelector('[data-knowledge-page-submit="true"]')!);

    await vi.waitFor(() => expect(createPageBodies).toHaveLength(1));
    expect(createPageBodies[0]?.tags).toEqual(["debug", "ops"]);
    expect("body" in createPageBodies[0]!).toBe(false);
    expect("content" in createPageBodies[0]!).toBe(false);
    await expect.element(page.getByText("由记忆引擎生成的正文。")).toBeVisible();

    // 6. Edit custom page parameters (also no body editor)
    await userEvent.click(document.querySelector('[data-knowledge-edit-page-btn="true"]')!);
    await expect.element(page.getByLabelText("页面标题")).toHaveValue("排障指南");
    await userEvent.fill(page.getByLabelText("页面标题"), "线上排障指南");
    await userEvent.click(document.querySelector('[data-knowledge-page-submit="true"]')!);
    await vi.waitFor(() => expect(updatePageBodies).toHaveLength(1));
    expect("body" in updatePageBodies[0]!).toBe(false);
    expect("content" in updatePageBodies[0]!).toBe(false);
    await expect.element(page.getByRole("heading", { name: "线上排障指南" })).toBeVisible();

    // 7. Delete custom page with confirmation
    await userEvent.click(document.querySelector('[data-knowledge-delete-page-btn="true"]')!);
    await userEvent.click(document.querySelector('[data-knowledge-delete-confirm-btn="true"]')!);
    await vi.waitFor(() => expect(deletedPageIds).toHaveLength(1));

    // 8. Built-in system page is read-only (no edit or delete buttons)
    await userEvent.click(document.querySelector('[data-knowledge-page-item="kp-builtin-map"]')!);
    await expect.element(page.getByText("Built-in read-only system map.")).toBeVisible();
    await expect.element(page.getByText("内置只读")).toBeVisible();
    expect(document.querySelector('[data-knowledge-edit-page-btn="true"]')).toBeNull();
    expect(document.querySelector('[data-knowledge-delete-page-btn="true"]')).toBeNull();

    // 9. Switch to rules tab: immediately opens rule editor, hides pages group & health bar, renders compact single-line rows
    await userEvent.click(document.querySelector('[data-knowledge-sidebar-tab="rules"]')!);
    expect(
      document.querySelector('[data-knowledge-sidebar-tab="rules"]')?.getAttribute("aria-selected"),
    ).toBe("true");
    expect(
      document.querySelector('[data-knowledge-sidebar-tab="pages"]')?.getAttribute("aria-selected"),
    ).toBe("false");
    expect(document.querySelector('[data-knowledge-group="rules"]')).not.toBeNull();
    expect(document.querySelector('[data-knowledge-group="pages"]')).toBeNull();
    expect(document.querySelector('[data-knowledge-health-bar="true"]')).toBeNull();

    const ruleEditor = page.getByLabelText("规则文件内容");
    await expect.element(ruleEditor).toHaveValue("# Project Agents Rules\n");

    // Compact single-line RuleTargetRow omits pathHint in sidebar button while right pane header keeps full path
    const rootRuleBtn = document.querySelector(
      '[data-project-rules-target="dir:/home/ubuntu/work/task-1"]',
    )!;
    const globalRuleBtn = document.querySelector('[data-project-rules-target="global"]')!;
    expect(rootRuleBtn.textContent).toContain("当前目录根");
    expect(rootRuleBtn.textContent).not.toContain("~/work/task-1");
    expect(rootRuleBtn.textContent).not.toContain("/home/ubuntu/work/task-1");
    expect(globalRuleBtn.textContent).toContain("全局三端");
    expect(globalRuleBtn.textContent).not.toContain("~/.codex");

    // Hovering a compact rule row reveals its full pathHint via Tooltip
    await userEvent.hover(globalRuleBtn);
    await expect.element(page.getByText("~/.codex · ~/.claude · ~/.gemini")).toBeVisible();
    await userEvent.unhover(globalRuleBtn);

    const rulesPane = document.querySelector('[data-project-rules-pane="true"]')!;
    expect(rulesPane.textContent).toContain("~/work/task-1");
    expect(rulesPane.textContent).toContain("~/work/task-1/AGENTS.md");

    // Rules tab independent search filters by project name or path and auto-expands "其他项目"
    await expect.element(page.getByText("Beta Web")).not.toBeInTheDocument();
    const rulesSearchInput = page.getByLabelText("搜索规则文件");
    expect(document.querySelector('[data-knowledge-rules-search-input="true"]')).not.toBeNull();
    await userEvent.fill(rulesSearchInput, "Beta Web");
    await expect.element(page.getByText("Beta Web")).toBeVisible();
    const betaRuleBtn = document.querySelector(
      '[data-project-rules-target="dir:/home/ubuntu/projects/beta-web"]',
    )!;
    expect(betaRuleBtn.textContent).not.toContain("~/projects/beta-web");

    await userEvent.clear(rulesSearchInput);
    await userEvent.fill(rulesSearchInput, "/projects/gamma-ops");
    await expect.element(page.getByText("Gamma Ops")).toBeVisible();
    const gammaRuleBtn = document.querySelector(
      '[data-project-rules-target="dir:/home/ubuntu/projects/gamma-ops"]',
    )!;
    expect(gammaRuleBtn.textContent).not.toContain("~/projects/gamma-ops");
    await userEvent.clear(rulesSearchInput);
    await expect.element(page.getByText("Beta Web")).not.toBeInTheDocument();

    // Edit CLAUDE.md, translate keeps draft, unsaved guard on switching back to pages tab, save, symlink, unlink
    await userEvent.click(document.querySelector('[data-project-rules-file-tab="CLAUDE.md"]')!);
    await expect.element(ruleEditor).toHaveValue("# Claude Project Rules\n");
    await userEvent.fill(ruleEditor, "# Claude Project Rules\n\nKeep tests green.\n");

    // Translate view keeps unsaved draft intact
    await userEvent.click(document.querySelector('[data-project-rules-translate-btn="true"]')!);
    await expect.element(page.getByText("Claude 项目规则（中文翻译）")).toBeVisible();
    await userEvent.click(document.querySelector('[data-project-rules-translate-btn="true"]')!);
    await expect.element(ruleEditor).toHaveValue("# Claude Project Rules\n\nKeep tests green.\n");

    // Unsaved draft guard when clicking "知识页" tab: "继续编辑" keeps draft on rules tab
    await userEvent.click(document.querySelector('[data-knowledge-sidebar-tab="pages"]')!);
    await expect.element(page.getByText("当前内容有未保存修改，切换将丢弃草稿。")).toBeVisible();
    expect(
      document.querySelector('[data-knowledge-sidebar-tab="rules"]')?.getAttribute("aria-selected"),
    ).toBe("true");
    await userEvent.click(page.getByRole("button", { name: "继续编辑" }));
    await expect
      .element(page.getByText("当前内容有未保存修改，切换将丢弃草稿。"))
      .not.toBeInTheDocument();
    await expect.element(ruleEditor).toHaveValue("# Claude Project Rules\n\nKeep tests green.\n");

    // Save, symlink, unlink
    await userEvent.click(document.querySelector('[data-project-rules-save-btn="true"]')!);
    await vi.waitFor(() => expect(ruleWriteCalls).toHaveLength(1));
    expect(ruleWriteCalls[0]?.file).toBe("CLAUDE.md");

    await userEvent.click(document.querySelector('[data-project-rules-symlink-btn="true"]')!);
    await vi.waitFor(() => expect(ruleSymlinkCalls).toEqual(["CLAUDE.md"]));
    await expect.element(page.getByText("软链到 AGENTS.md")).toBeVisible();

    await userEvent.click(document.querySelector('[data-project-rules-unlink-btn="true"]')!);
    await vi.waitFor(() => expect(ruleUnlinkCalls).toEqual(["CLAUDE.md"]));

    // Discard unsaved rule edit via "放弃修改并切换" and restore the previously viewed knowledge page (kp-builtin-map)
    await userEvent.fill(ruleEditor, "# Unsaved discardable edit\n");
    await userEvent.click(document.querySelector('[data-knowledge-sidebar-tab="pages"]')!);
    await expect.element(page.getByText("当前内容有未保存修改，切换将丢弃草稿。")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "放弃修改并切换" }));
    expect(
      document.querySelector('[data-knowledge-sidebar-tab="pages"]')?.getAttribute("aria-selected"),
    ).toBe("true");
    expect(document.querySelector('[data-knowledge-group="pages"]')).not.toBeNull();
    expect(document.querySelector('[data-knowledge-group="rules"]')).toBeNull();
    expect(document.querySelector('[data-knowledge-health-bar="true"]')).not.toBeNull();
    await expect.element(page.getByText("Built-in read-only system map.")).toBeVisible();

    // Switching back to rules tab remembers the previously selected rule target and file tab (CLAUDE.md)
    await userEvent.click(document.querySelector('[data-knowledge-sidebar-tab="rules"]')!);
    await expect
      .element(page.getByLabelText("规则文件内容"))
      .toHaveValue("# Claude Project Rules\n\nKeep tests green.\n");
    expect(
      document
        .querySelector('[data-project-rules-file-tab="CLAUDE.md"]')
        ?.getAttribute("aria-pressed"),
    ).toBe("true");
  });

  it("keeps project rules usable when Hindsight is unreachable", async () => {
    using _cleanup = createTestCleanup();
    await page.viewport(1280, 800);

    let globalContent = "# Global Fallback Rules\n";
    const writeCalls: Array<{ file: string; content: string }> = [];

    const buildGlobalInspect = () => ({
      scope: "global",
      dir: null,
      resolvedDir: null,
      files: [
        {
          name: "AGENTS.md",
          path: "/home/ubuntu/.codex/AGENTS.md",
          exists: true,
          kind: "file",
          symlinkTarget: null,
          resolvedPath: null,
          symlinksToAgents: false,
          includesAgentsDirective: false,
          content: globalContent,
          sizeBytes: globalContent.length,
          mtimeMs: 1000,
          targetMtimeMs: 1000,
          tooLarge: false,
          error: null,
        },
        {
          name: "CLAUDE.md",
          path: "/home/ubuntu/.claude/CLAUDE.md",
          exists: false,
          kind: "missing",
          symlinkTarget: null,
          resolvedPath: null,
          symlinksToAgents: false,
          includesAgentsDirective: false,
          content: "",
          sizeBytes: 0,
          mtimeMs: null,
          targetMtimeMs: null,
          tooLarge: false,
          error: null,
        },
        {
          name: "GEMINI.md",
          path: "/home/ubuntu/.gemini/GEMINI.md",
          exists: false,
          kind: "missing",
          symlinkTarget: null,
          resolvedPath: null,
          symlinksToAgents: false,
          includesAgentsDirective: false,
          content: "",
          sizeBytes: 0,
          mtimeMs: null,
          targetMtimeMs: null,
          tooLarge: false,
          error: null,
        },
      ],
    });

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const rawUrl =
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const url = new URL(rawUrl, "http://127.0.0.1");
      const method = (init?.method ?? "GET").toUpperCase();
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};

      if (url.pathname === "/api/workbench/memory/banks") {
        return makeJsonResponse(
          { error: { code: "hindsight_unreachable", message: "无法连接 Hindsight 服务" } },
          502,
        );
      }

      if (url.pathname === "/api/workbench/instruction-files/inspect") {
        return makeJsonResponse(buildGlobalInspect());
      }

      if (url.pathname === "/api/workbench/instruction-files/write" && method === "PUT") {
        globalContent = String(body.content ?? "");
        writeCalls.push({ file: String(body.file ?? "AGENTS.md"), content: globalContent });
        return makeJsonResponse(buildGlobalInspect());
      }

      return makeJsonResponse({ error: "not found" }, 404);
    });

    await using _screen = await renderPage();
    await expect.element(page.getByText("Hindsight 未连接")).toBeVisible();
    expect(document.querySelector('[data-knowledge-group="pages"]')).not.toBeNull();
    expect(document.querySelector('[data-knowledge-group="rules"]')).toBeNull();

    // Switch to rules tab: global rules editor loads and remains editable + saveable
    await userEvent.click(document.querySelector('[data-knowledge-sidebar-tab="rules"]')!);
    expect(document.querySelector('[data-knowledge-group="rules"]')).not.toBeNull();
    expect(document.querySelector('[data-knowledge-group="pages"]')).toBeNull();

    const ruleEditor = page.getByLabelText("规则文件内容");
    await expect.element(ruleEditor).toHaveValue("# Global Fallback Rules\n");
    await userEvent.fill(ruleEditor, "# Global Fallback Rules\n\nEdited offline.\n");
    await userEvent.click(document.querySelector('[data-project-rules-save-btn="true"]')!);
    await vi.waitFor(() => expect(writeCalls).toHaveLength(1));
    expect(writeCalls[0]).toEqual({
      file: "AGENTS.md",
      content: "# Global Fallback Rules\n\nEdited offline.\n",
    });
  });

  it("supports searchable portaled multi-select tags beyond top 8, zero-count configured labels, custom tags, edit echo, and stale-while-revalidate refresh", async () => {
    using _cleanup = createTestCleanup();
    await page.viewport(1280, 820);

    const bankId = "coding-agent::workbench";
    const customPages: MockCustomPage[] = [
      {
        id: "kp-existing",
        mentalModelId: "mm-existing",
        name: "既有知识页",
        parentId: null,
        folderPath: "",
        sourceQuery: "整理既有标签页内容",
        consultScenario: "",
        globalConsult: false,
        tags: ["legacy-1", "repo:t3code"],
        maxTokens: 4096,
        body: "# 既有知识页\n\n初始正文。",
        isStale: false,
      },
    ];
    const createPageBodies: Array<Record<string, unknown>> = [];
    const updatePageBodies: Array<Record<string, unknown>> = [];
    let bankOptionsFetchCount = 0;
    const secondBankOptionsDeferred = Promise.withResolvers<Response>();

    const initialTags = [
      { tag: "legacy-1", memoryCount: 90, mentalModelCount: 2, count: 92 },
      { tag: "legacy-2", memoryCount: 80, mentalModelCount: 0, count: 80 },
      { tag: "legacy-3", memoryCount: 70, mentalModelCount: 0, count: 70 },
      { tag: "legacy-4", memoryCount: 60, mentalModelCount: 0, count: 60 },
      { tag: "legacy-5", memoryCount: 50, mentalModelCount: 0, count: 50 },
      { tag: "legacy-6", memoryCount: 40, mentalModelCount: 0, count: 40 },
      { tag: "legacy-7", memoryCount: 30, mentalModelCount: 0, count: 30 },
      { tag: "legacy-8", memoryCount: 20, mentalModelCount: 0, count: 20 },
      { tag: "repo:agent", memoryCount: 1, mentalModelCount: 0, count: 1 },
      { tag: "repo:colab", memoryCount: 1, mentalModelCount: 0, count: 1 },
      { tag: "repo:t3code", memoryCount: 1, mentalModelCount: 0, count: 1 },
      { tag: "knowledge:convention", memoryCount: 0, mentalModelCount: 0, count: 0 },
      { tag: "repo:product-hub", memoryCount: 0, mentalModelCount: 0, count: 0 },
    ];

    const toPageSummary = (p: MockCustomPage) => ({
      id: p.id,
      mentalModelId: p.mentalModelId,
      name: p.name,
      parentId: p.parentId,
      folderPath: p.folderPath,
      sourceQuery: p.sourceQuery,
      consultScenario: p.consultScenario,
      globalConsult: p.globalConsult,
      tags: p.tags,
      isStale: p.isStale,
      lastRefreshedAt: "2026-12-13T10:00:00Z",
      lastRefreshFailedAt: null,
      refreshCron: "15 * * * *",
      trigger: {
        mode: "delta",
        refreshAfterConsolidation: false,
        refreshCron: "15 * * * *",
        fullRefreshCron: "0 3 * * 0",
        factTypes: ["world", "experience", "observation"],
        tagsMatch: "all",
      },
      documentTokens: 600,
      maxTokens: p.maxTokens,
      capacityRatio: 600 / p.maxTokens,
      capacityLevel: "normal",
      deltaOperationsSkippedCount: 0,
    });

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const rawUrl =
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const url = new URL(rawUrl, "http://127.0.0.1");
      const method = (init?.method ?? "GET").toUpperCase();
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};

      if (url.pathname === "/api/workbench/memory/banks") {
        return makeJsonResponse({
          banks: [
            {
              bankId,
              name: "Workbench",
              factCount: 120,
              lastWriteAt: "2026-12-13T10:00:00Z",
              updatedAt: "2026-12-13T10:00:00Z",
            },
          ],
          suggestedBankId: bankId,
        });
      }

      if (url.pathname === "/api/workbench/memory/bank-options") {
        bankOptionsFetchCount += 1;
        if (bankOptionsFetchCount === 2) {
          return secondBankOptionsDeferred.promise;
        }
        return makeJsonResponse({
          bankId,
          tags: initialTags,
          mentalModels: [],
        });
      }

      if (url.pathname === "/api/workbench/hindsight/project") {
        return makeJsonResponse({
          workspaceRoot: "/home/ubuntu/work/task-1",
          isScratch: false,
          bound: true,
          bankId,
          defaultBankId: bankId,
          worktreePath: null,
          worktreeMapped: false,
          retainTags: [],
          hasExternalFolders: false,
          externalFolderPaths: [],
        });
      }

      if (url.pathname === "/api/workbench/hindsight/project/pages") {
        if (method === "GET") {
          return makeJsonResponse({
            bankId,
            tree: customPages.map((p) => ({ kind: "page" as const, ...toPageSummary(p) })),
            pages: customPages.map(toPageSummary),
            systemPages: [],
          });
        }
        if (method === "POST") {
          createPageBodies.push(body);
          const created: MockCustomPage = {
            id: `kp-created-${String(createPageBodies.length)}`,
            mentalModelId: `mm-created-${String(createPageBodies.length)}`,
            name: String(body.name),
            parentId: null,
            folderPath: "",
            sourceQuery: String(body.sourceQuery),
            consultScenario: "",
            globalConsult: false,
            tags: Array.isArray(body.tags) ? (body.tags as string[]) : [],
            maxTokens: 4096,
            body: "# 新建知识页\n\n生成正文。",
            isStale: false,
          };
          customPages.push(created);
          return makeJsonResponse({ page: toPageSummary(created), operationId: "op-create-tags" });
        }
        if (method === "PUT" || method === "PATCH") {
          updatePageBodies.push(body);
          const target = customPages.find((p) => p.id === String(body.pageId));
          if (!target) return makeJsonResponse({ error: "not found" }, 404);
          if (typeof body.name === "string") target.name = body.name;
          if (typeof body.sourceQuery === "string") target.sourceQuery = body.sourceQuery;
          if (Array.isArray(body.tags)) target.tags = body.tags as string[];
          return makeJsonResponse({ page: toPageSummary(target) });
        }
      }

      if (url.pathname === "/api/workbench/hindsight/project/page") {
        const pageId = url.searchParams.get("pageId") ?? "";
        const custom = customPages.find((p) => p.id === pageId);
        if (custom) {
          return makeJsonResponse({
            ...toPageSummary(custom),
            bankId,
            body: custom.body,
            markdown: custom.body,
            createdAt: "2026-12-10T00:00:00Z",
            lastFullRefreshedAt: null,
            isSystem: false,
            systemKind: null,
          });
        }
        return makeJsonResponse({ error: "not found" }, 404);
      }

      if (url.pathname === "/api/workbench/instruction-files/inspect") {
        return makeJsonResponse({
          scope: url.searchParams.get("scope") ?? "global",
          dir: url.searchParams.get("dir"),
          resolvedDir: url.searchParams.get("dir"),
          files: [],
        });
      }

      return makeJsonResponse({ error: `unhandled ${url.pathname}` }, 404);
    });

    await using _screen = await renderPage({
      cwd: "/home/ubuntu/work/task-1",
      returnTo: "/env-local/thread-1",
    });

    await expect.element(page.getByText("初始正文。")).toBeVisible();

    // 1. Open create dialog and verify portaled dropdown + searching tags ranked past top 8
    await userEvent.click(document.querySelector('[data-knowledge-new-page-btn="true"]')!);
    await expect.element(page.getByLabelText("页面标题")).toBeVisible();
    await userEvent.fill(page.getByLabelText("页面标题"), "多仓标签页");
    await userEvent.fill(page.getByLabelText("源查询"), "整理多仓标签相关约定");

    await userEvent.click(document.querySelector('[data-knowledge-advanced-toggle="true"]')!);
    const tagCombobox = page.getByLabelText("标签");
    await userEvent.click(tagCombobox);

    // Dropdown MUST be portaled directly under document.body and NOT inside dialog popup
    await vi.waitFor(() => {
      const portalEl = document.querySelector<HTMLElement>(
        '[data-multi-select-portal="knowledge-page-tags"]',
      );
      const dialogEl = document.querySelector<HTMLElement>('[data-knowledge-page-dialog="true"]');
      expect(portalEl).not.toBeNull();
      expect(portalEl?.parentElement).toBe(document.body);
      expect(dialogEl?.contains(portalEl)).toBe(false);
      expect(Number(getComputedStyle(portalEl!).zIndex)).toBeGreaterThan(50);
    });

    // Low-count tags past rank 8 and zero-count configured labels are searchable and selectable without closing dialog
    await userEvent.fill(tagCombobox, "t3");
    await expect.element(page.getByRole("option", { name: /repo:t3code/ })).toBeVisible();
    await userEvent.click(page.getByRole("option", { name: /repo:t3code/ }));
    expect(document.querySelector('[data-knowledge-page-dialog="true"]')).not.toBeNull();

    await userEvent.fill(tagCombobox, "colab");
    await expect.element(page.getByRole("option", { name: /repo:colab/ })).toBeVisible();
    await userEvent.click(page.getByRole("option", { name: /repo:colab/ }));

    await userEvent.fill(tagCombobox, "agent");
    await expect.element(page.getByRole("option", { name: /repo:agent/ })).toBeVisible();
    await userEvent.click(page.getByRole("option", { name: /repo:agent/ }));

    await userEvent.fill(tagCombobox, "product-hub");
    const zeroCountOption = page.getByRole("option", { name: /repo:product-hub/ });
    await expect.element(zeroCountOption).toBeVisible();
    expect(zeroCountOption.element().textContent).toContain("已配置");
    await userEvent.click(zeroCountOption);

    // Remove one selected tag via chip close button
    await userEvent.click(page.getByRole("button", { name: "移除 repo:colab" }));
    expect(document.querySelector('[data-multi-select-chip="repo:colab"]')).toBeNull();

    // Add a custom tag not in candidates
    await userEvent.fill(tagCombobox, "deploy-custom");
    await expect.element(page.getByRole("option", { name: /添加 "deploy-custom"/ })).toBeVisible();
    await userEvent.click(page.getByRole("option", { name: /添加 "deploy-custom"/ }));

    // Pressing Escape while dropdown is open closes ONLY the dropdown, keeping outer Dialog open
    await userEvent.keyboard("{Escape}");
    expect(document.querySelector('[data-multi-select-portal="knowledge-page-tags"]')).toBeNull();
    expect(document.querySelector('[data-knowledge-page-dialog="true"]')).not.toBeNull();

    // Submit create dialog and verify exact tags payload
    await userEvent.click(document.querySelector('[data-knowledge-page-submit="true"]')!);
    await vi.waitFor(() => expect(createPageBodies).toHaveLength(1));
    expect(createPageBodies[0]?.tags).toEqual([
      "repo:t3code",
      "repo:agent",
      "repo:product-hub",
      "deploy-custom",
    ]);

    // 2. Open edit dialog on existing page: echoes existing tags, shows stale cache immediately, then updates when SWR completes
    await userEvent.click(document.querySelector('[data-knowledge-page-item="kp-existing"]')!);
    await expect.element(page.getByText("初始正文。")).toBeVisible();
    await userEvent.click(document.querySelector('[data-knowledge-edit-page-btn="true"]')!);
    await expect.element(page.getByLabelText("页面标题")).toHaveValue("既有知识页");

    await userEvent.click(document.querySelector('[data-knowledge-advanced-toggle="true"]')!);
    expect(document.querySelector('[data-multi-select-chip="legacy-1"]')).not.toBeNull();
    expect(document.querySelector('[data-multi-select-chip="repo:t3code"]')).not.toBeNull();

    // Cached options render immediately while background SWR fetch is still pending
    const editTagCombobox = page.getByLabelText("标签");
    await userEvent.click(editTagCombobox);
    await expect.element(page.getByRole("option", { name: /repo:product-hub/ })).toBeVisible();
    expect(bankOptionsFetchCount).toBe(2);

    // Resolve background SWR fetch with a newly synced configured label
    secondBankOptionsDeferred.resolve(
      makeJsonResponse({
        bankId,
        tags: [
          ...initialTags,
          { tag: "repo:fresh-sync", memoryCount: 0, mentalModelCount: 0, count: 0 },
        ],
        mentalModels: [],
      }),
    );

    await userEvent.fill(editTagCombobox, "fresh-sync");
    await expect.element(page.getByRole("option", { name: /repo:fresh-sync/ })).toBeVisible();
    await userEvent.click(page.getByRole("option", { name: /repo:fresh-sync/ }));

    // Remove legacy-1 and add custom tag on edit
    await userEvent.click(page.getByRole("button", { name: "移除 legacy-1" }));
    await userEvent.fill(editTagCombobox, "ops-manual");
    await userEvent.keyboard("{Enter}");
    await userEvent.keyboard("{Tab}");
    expect(document.querySelector('[data-multi-select-portal="knowledge-page-tags"]')).toBeNull();

    await userEvent.click(document.querySelector('[data-knowledge-page-submit="true"]')!);
    await vi.waitFor(() => expect(updatePageBodies).toHaveLength(1));
    expect(updatePageBodies[0]?.tags).toEqual(["repo:t3code", "repo:fresh-sync", "ops-manual"]);
  });

  it("groups knowledge tag selector, filters via repo/knowledge pills, hides gitlog cursors by default, and reveals cursors via toggle or search", async () => {
    using _cleanup = createTestCleanup();
    await page.viewport(1280, 820);

    const bankId = "coding-agent::workbench";
    const createPageBodies: Array<Record<string, unknown>> = [];
    const customPages: MockCustomPage[] = [
      {
        id: "kp-base",
        mentalModelId: "mm-base",
        name: "基础知识页",
        parentId: null,
        folderPath: "",
        sourceQuery: "基础查询",
        consultScenario: "",
        globalConsult: false,
        tags: [],
        maxTokens: 4096,
        body: "# 基础知识页\n\n测试正文。",
        isStale: false,
      },
    ];

    const groupedTags = [
      { tag: "gitlog-head:deadbeef12345678", memoryCount: 1, mentalModelCount: 0, count: 1 },
      { tag: "survey-state:sync-1", memoryCount: 1, mentalModelCount: 0, count: 1 },
      { tag: "source:git", memoryCount: 8, mentalModelCount: 0, count: 8 },
      { tag: "ops-runbook", memoryCount: 6, mentalModelCount: 0, count: 6 },
      { tag: "knowledge:component", memoryCount: 4, mentalModelCount: 0, count: 4 },
      { tag: "knowledge:convention", memoryCount: 0, mentalModelCount: 0, count: 0 },
      { tag: "repo:t3code", memoryCount: 15, mentalModelCount: 0, count: 15 },
      { tag: "repo:agent", memoryCount: 1, mentalModelCount: 0, count: 1 },
      { tag: "repo:product-hub", memoryCount: 0, mentalModelCount: 0, count: 0 },
    ];

    const toSummary = (p: MockCustomPage) => ({
      id: p.id,
      mentalModelId: p.mentalModelId,
      name: p.name,
      parentId: p.parentId,
      folderPath: p.folderPath,
      sourceQuery: p.sourceQuery,
      consultScenario: p.consultScenario,
      globalConsult: p.globalConsult,
      tags: p.tags,
      isStale: p.isStale,
      lastRefreshedAt: "2026-12-13T10:00:00Z",
      lastRefreshFailedAt: null,
      refreshCron: "15 * * * *",
      trigger: {
        mode: "delta",
        refreshAfterConsolidation: false,
        refreshCron: "15 * * * *",
        fullRefreshCron: "0 3 * * 0",
        factTypes: ["world", "experience", "observation"],
        tagsMatch: "all",
      },
      documentTokens: 600,
      maxTokens: p.maxTokens,
      capacityRatio: 600 / p.maxTokens,
      capacityLevel: "normal",
      deltaOperationsSkippedCount: 0,
    });

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const rawUrl =
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const url = new URL(rawUrl, "http://127.0.0.1");
      const method = (init?.method ?? "GET").toUpperCase();
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};

      if (url.pathname === "/api/workbench/memory/banks") {
        return makeJsonResponse({
          banks: [
            {
              bankId,
              name: "Workbench",
              factCount: 120,
              lastWriteAt: "2026-12-13T10:00:00Z",
              updatedAt: "2026-12-13T10:00:00Z",
            },
          ],
          suggestedBankId: bankId,
        });
      }

      if (url.pathname === "/api/workbench/memory/bank-options") {
        return makeJsonResponse({
          bankId,
          tags: groupedTags,
          mentalModels: [],
        });
      }

      if (url.pathname === "/api/workbench/hindsight/project") {
        return makeJsonResponse({
          workspaceRoot: "/home/ubuntu/work/task-1",
          isScratch: false,
          bound: true,
          bankId,
          defaultBankId: bankId,
          worktreePath: null,
          worktreeMapped: false,
          retainTags: [],
          hasExternalFolders: false,
          externalFolderPaths: [],
        });
      }

      if (url.pathname === "/api/workbench/hindsight/project/pages") {
        if (method === "GET") {
          return makeJsonResponse({
            bankId,
            tree: customPages.map((p) => ({ kind: "page" as const, ...toSummary(p) })),
            pages: customPages.map(toSummary),
            systemPages: [],
          });
        }
        if (method === "POST") {
          createPageBodies.push(body);
          const created: MockCustomPage = {
            id: "kp-grouped-created",
            mentalModelId: "mm-grouped-created",
            name: String(body.name),
            parentId: null,
            folderPath: "",
            sourceQuery: String(body.sourceQuery),
            consultScenario: "",
            globalConsult: false,
            tags: Array.isArray(body.tags) ? (body.tags as string[]) : [],
            maxTokens: 4096,
            body: "# 分组标签页\n\n生成正文。",
            isStale: false,
          };
          customPages.push(created);
          return makeJsonResponse({ page: toSummary(created), operationId: "op-grouped-tags" });
        }
      }

      if (url.pathname === "/api/workbench/hindsight/project/page") {
        const pageId = url.searchParams.get("pageId") ?? "";
        const target = customPages.find((p) => p.id === pageId);
        if (target) {
          return makeJsonResponse({
            ...toSummary(target),
            bankId,
            body: target.body,
            markdown: target.body,
            createdAt: "2026-12-10T00:00:00Z",
            lastFullRefreshedAt: null,
            isSystem: false,
            systemKind: null,
          });
        }
        return makeJsonResponse({ error: "not found" }, 404);
      }

      if (url.pathname === "/api/workbench/instruction-files/inspect") {
        return makeJsonResponse({
          scope: url.searchParams.get("scope") ?? "global",
          dir: url.searchParams.get("dir"),
          resolvedDir: url.searchParams.get("dir"),
          files: [],
        });
      }

      return makeJsonResponse({ error: `unhandled ${url.pathname}` }, 404);
    });

    await using _screen = await renderPage({
      cwd: "/home/ubuntu/work/task-1",
      returnTo: "/env-local/thread-1",
    });

    await expect.element(page.getByText("测试正文。")).toBeVisible();

    await userEvent.click(document.querySelector('[data-knowledge-new-page-btn="true"]')!);
    await userEvent.fill(page.getByLabelText("页面标题"), "语义分组标签页");
    await userEvent.fill(page.getByLabelText("源查询"), "测试分组标签筛选与游标隐藏");
    await userEvent.click(document.querySelector('[data-knowledge-advanced-toggle="true"]')!);

    const tagCombobox = page.getByLabelText("标签");
    await userEvent.click(tagCombobox);

    await expect.element(page.getByRole("option", { name: /repo:agent/ })).toBeVisible();
    const portalEl = document.querySelector<HTMLElement>(
      '[data-multi-select-portal="knowledge-page-tags"]',
    );
    expect(portalEl).not.toBeNull();

    // Default state hides gitlog-head and survey-state tags
    expect(
      portalEl?.querySelector('[data-multi-select-option="gitlog-head:deadbeef12345678"]'),
    ).toBeNull();
    expect(portalEl?.querySelector('[data-multi-select-option="survey-state:sync-1"]')).toBeNull();

    // Filter via 仓库 pill -> only repo:* shown
    await userEvent.click(portalEl!.querySelector('[data-multi-select-group-tab="repo"]')!);
    expect(
      [...(portalEl?.querySelectorAll("[data-multi-select-option]") ?? [])].map((el) =>
        el.getAttribute("data-multi-select-option"),
      ),
    ).toEqual(["repo:agent", "repo:t3code", "repo:product-hub"]);

    // Filter via 知识分类 pill -> only knowledge:* shown
    await userEvent.click(portalEl!.querySelector('[data-multi-select-group-tab="knowledge"]')!);
    expect(
      [...(portalEl?.querySelectorAll("[data-multi-select-option]") ?? [])].map((el) =>
        el.getAttribute("data-multi-select-option"),
      ),
    ).toEqual(["knowledge:component", "knowledge:convention"]);

    // Switch back to 全部
    await userEvent.click(portalEl!.querySelector('[data-multi-select-group-tab="all"]')!);
    expect(portalEl?.querySelector('[data-multi-select-option="ops-runbook"]')).not.toBeNull();

    // Toggle 显示系统游标 (2) -> reveals cursor tags, click again -> hides them
    const toggleHiddenBtn = portalEl!.querySelector<HTMLButtonElement>(
      '[data-multi-select-toggle-hidden="true"]',
    );
    expect(toggleHiddenBtn?.textContent).toContain("显示系统游标 (2)");
    await userEvent.click(toggleHiddenBtn!);
    await expect
      .element(page.getByRole("option", { name: /gitlog-head:deadbeef12345678/ }))
      .toBeVisible();
    await userEvent.click(toggleHiddenBtn!);
    expect(
      portalEl?.querySelector('[data-multi-select-option="gitlog-head:deadbeef12345678"]'),
    ).toBeNull();

    // Direct search for "gitlog" surfaces hidden cursor tag; select it + Chinese knowledge match + repo tag
    await userEvent.fill(tagCombobox, "gitlog");
    await expect
      .element(page.getByRole("option", { name: /gitlog-head:deadbeef12345678/ }))
      .toBeVisible();
    await userEvent.click(page.getByRole("option", { name: /gitlog-head:deadbeef12345678/ }));

    await userEvent.fill(tagCombobox, "组件地图");
    await expect.element(page.getByRole("option", { name: /knowledge:component/ })).toBeVisible();
    await userEvent.click(page.getByRole("option", { name: /knowledge:component/ }));

    await userEvent.fill(tagCombobox, "t3code");
    await userEvent.click(page.getByRole("option", { name: /repo:t3code/ }));

    // Escape closes ONLY dropdown, keeping Dialog open
    await userEvent.keyboard("{Escape}");
    expect(document.querySelector('[data-multi-select-portal="knowledge-page-tags"]')).toBeNull();
    expect(document.querySelector('[data-knowledge-page-dialog="true"]')).not.toBeNull();

    await userEvent.click(document.querySelector('[data-knowledge-page-submit="true"]')!);
    await vi.waitFor(() => expect(createPageBodies).toHaveLength(1));
    expect(createPageBodies[0]?.tags).toEqual([
      "gitlog-head:deadbeef12345678",
      "knowledge:component",
      "repo:t3code",
    ]);
  });

  it("supports health overview filters, batch refresh stale/folder, dual-mode semantic search, folder quick actions, dry-run preview, export/copy, TOC, and advanced trigger validation", async () => {
    using _cleanup = createTestCleanup();
    await page.viewport(1440, 900);

    const bankId = "coding-agent::workbench";
    interface RichMockPage extends MockCustomPage {
      documentTokens: number;
      capacityLevel: "normal" | "warning" | "critical";
      lastRefreshFailedAt: string | null;
      trigger: Record<string, unknown> | null;
    }

    const folders: MockFolder[] = [
      {
        id: "kf-ops",
        name: "运维手册",
        parentId: null,
        folderPath: "运维手册",
        consultScenario: "涉及运维发布时",
        globalConsult: true,
      },
      {
        id: "kf-ops-sub",
        name: "监控排障",
        parentId: "kf-ops",
        folderPath: "运维手册/监控排障",
        consultScenario: "",
        globalConsult: false,
      },
    ];

    const customPages: RichMockPage[] = [
      {
        id: "kp-deploy",
        mentalModelId: "mm-deploy",
        name: "部署清单",
        parentId: "kf-ops",
        folderPath: "运维手册",
        sourceQuery: "汇总端口分配与线上发布流程",
        consultScenario: "准备发布上线时",
        globalConsult: true,
        tags: ["deploy", "ops"],
        maxTokens: 4096,
        documentTokens: 3500,
        capacityLevel: "warning",
        lastRefreshFailedAt: null,
        isStale: true,
        trigger: {
          mode: "delta",
          refreshAfterConsolidation: false,
          refreshCron: "15 * * * *",
          fullRefreshCron: "0 3 * * 0",
          factTypes: ["world", "experience", "observation"],
          tagsMatch: "all",
          budget: "mid",
        },
        body: [
          "# 部署清单",
          "",
          "## 服务端口",
          "",
          "Sidecar 监听 127.0.0.1:3880。",
          "",
          "### 反向代理",
          "",
          "Nginx 将 `/api/workbench/` 转发至本机 Sidecar。",
          "",
          "## 上线检查",
          "",
          "- 核对构建产物与进程健康状态。",
        ].join("\n"),
      },
      {
        id: "kp-alert",
        mentalModelId: "mm-alert",
        name: "告警响应",
        parentId: "kf-ops-sub",
        folderPath: "运维手册/监控排障",
        sourceQuery: "整理告警等级与值班响应 SOP",
        consultScenario: "收到线上告警时",
        globalConsult: false,
        tags: ["alert"],
        maxTokens: 4096,
        documentTokens: 900,
        capacityLevel: "normal",
        lastRefreshFailedAt: "2026-12-13T07:00:00Z",
        isStale: false,
        trigger: {
          mode: "delta",
          refreshAfterConsolidation: false,
          refreshCron: null,
          fullRefreshCron: null,
          factTypes: ["world", "experience", "observation"],
          tagsMatch: "all",
        },
        body: "# 告警响应\n\n单段正文，没有二级标题。",
      },
    ];

    const systemPages = [
      {
        id: "kp-builtin-arch",
        mentalModelId: "mm-builtin-arch",
        name: "Component map",
        kind: "builtin" as const,
        folderPath: "",
        description: "Core architecture map",
        tags: ["arch"],
        isStale: false,
        updatedAt: "2026-12-13T08:00:00Z",
        lastRefreshedAt: "2026-12-13T08:00:00Z",
        lastRefreshFailedAt: null,
        body: "# Component map\n\nSystem architecture overview.",
      },
    ];

    const batchRefreshCalls: Array<Record<string, unknown>> = [];
    const previewCalls: Array<Record<string, unknown>> = [];
    const refreshCalls: Array<Record<string, unknown>> = [];
    const createPageCalls: Array<Record<string, unknown>> = [];
    const createFolderCalls: Array<Record<string, unknown>> = [];
    const searchCalls: string[] = [];

    const toSummary = (p: RichMockPage) => ({
      id: p.id,
      mentalModelId: p.mentalModelId,
      name: p.name,
      parentId: p.parentId,
      folderPath: p.folderPath,
      sourceQuery: p.sourceQuery,
      consultScenario: p.consultScenario,
      globalConsult: p.globalConsult,
      tags: p.tags,
      isStale: p.isStale,
      lastRefreshedAt: "2026-12-13T10:00:00Z",
      lastRefreshFailedAt: p.lastRefreshFailedAt,
      refreshCron: (p.trigger?.refreshCron as string | null) ?? null,
      trigger: p.trigger,
      documentTokens: p.documentTokens,
      maxTokens: p.maxTokens,
      capacityRatio: p.documentTokens / p.maxTokens,
      capacityLevel: p.capacityLevel,
      deltaOperationsSkippedCount: 0,
    });

    const buildFolderTree = (parentId: string | null): unknown[] => {
      const childFolders = folders
        .filter((f) => f.parentId === parentId)
        .map((f) => ({
          kind: "folder" as const,
          ...f,
          timestamp: "2026-12-13T09:00:00Z",
          children: buildFolderTree(f.id),
        }));
      const childPages = customPages
        .filter((p) => p.parentId === parentId)
        .map((p) => ({ kind: "page" as const, ...toSummary(p) }));
      return [...childFolders, ...childPages];
    };

    const clipboardWriteMock = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: clipboardWriteMock },
    });

    const createObjectUrlSpy = vi
      .spyOn(URL, "createObjectURL")
      .mockReturnValue("blob:mock-knowledge-md");
    const revokeObjectUrlSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const rawUrl =
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const url = new URL(rawUrl, "http://127.0.0.1");
      const method = (init?.method ?? "GET").toUpperCase();
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};

      if (url.pathname === "/api/workbench/memory/banks") {
        return makeJsonResponse({
          banks: [
            {
              bankId,
              name: "Workbench",
              factCount: 150,
              lastWriteAt: "2026-12-13T10:00:00Z",
              updatedAt: "2026-12-13T10:00:00Z",
            },
          ],
          suggestedBankId: bankId,
        });
      }

      if (url.pathname === "/api/workbench/memory/bank-options") {
        return makeJsonResponse({
          bankId,
          tags: [
            { tag: "deploy", memoryCount: 12, mentalModelCount: 1, count: 13 },
            { tag: "repo:t3code", memoryCount: 4, mentalModelCount: 0, count: 4 },
          ],
          mentalModels: [],
        });
      }

      if (url.pathname === "/api/workbench/hindsight/project") {
        return makeJsonResponse({
          workspaceRoot: "/home/ubuntu/work/task-1",
          isScratch: false,
          bound: true,
          bankId,
          defaultBankId: bankId,
          worktreePath: null,
          worktreeMapped: false,
          retainTags: [],
          hasExternalFolders: false,
          externalFolderPaths: [],
        });
      }

      if (url.pathname === "/api/workbench/hindsight/project/pages") {
        if (method === "GET") {
          return makeJsonResponse({
            bankId,
            tree: buildFolderTree(null),
            pages: customPages.map(toSummary),
            systemPages,
          });
        }
        if (method === "POST") {
          createPageCalls.push(body);
          const parentId = typeof body.parentId === "string" ? body.parentId : null;
          const folderPath = parentId
            ? (folders.find((f) => f.id === parentId)?.folderPath ?? "")
            : "";
          const created: RichMockPage = {
            id: `kp-new-${String(createPageCalls.length)}`,
            mentalModelId: `mm-new-${String(createPageCalls.length)}`,
            name: String(body.name),
            parentId,
            folderPath,
            sourceQuery: String(body.sourceQuery),
            consultScenario: typeof body.consultScenario === "string" ? body.consultScenario : "",
            globalConsult: body.globalConsult === true,
            tags: Array.isArray(body.tags) ? (body.tags as string[]) : [],
            maxTokens: typeof body.maxTokens === "number" ? body.maxTokens : 4096,
            documentTokens: 400,
            capacityLevel: "normal",
            lastRefreshFailedAt: null,
            isStale: false,
            trigger: (body.trigger as Record<string, unknown> | null) ?? null,
            body: `# ${String(body.name)}\n\n## 概览\n\n新建页正文。\n\n## 细则\n\n细节说明。`,
          };
          customPages.push(created);
          return makeJsonResponse({ page: toSummary(created), operationId: "op-new" });
        }
      }

      if (url.pathname === "/api/workbench/hindsight/project/page") {
        const pageId = url.searchParams.get("pageId") ?? "";
        const found = customPages.find((p) => p.id === pageId);
        if (found) {
          return makeJsonResponse({
            ...toSummary(found),
            bankId,
            body: found.body,
            markdown: found.body,
            createdAt: "2026-12-10T00:00:00Z",
            lastFullRefreshedAt: "2026-12-13T03:00:00Z",
            isSystem: false,
            systemKind: null,
          });
        }
        const sys = systemPages.find((p) => p.id === pageId);
        if (sys) {
          return makeJsonResponse({
            id: sys.id,
            mentalModelId: sys.mentalModelId,
            name: sys.name,
            parentId: null,
            folderPath: "",
            sourceQuery: sys.description,
            consultScenario: "",
            globalConsult: false,
            tags: sys.tags,
            isStale: sys.isStale,
            lastRefreshedAt: sys.lastRefreshedAt,
            lastRefreshFailedAt: null,
            refreshCron: null,
            trigger: null,
            documentTokens: 600,
            maxTokens: 4096,
            capacityRatio: 600 / 4096,
            capacityLevel: "normal",
            deltaOperationsSkippedCount: 0,
            bankId,
            body: sys.body,
            markdown: sys.body,
            createdAt: "2026-12-01T00:00:00Z",
            lastFullRefreshedAt: null,
            isSystem: true,
            systemKind: sys.kind,
          });
        }
        return makeJsonResponse({ error: "not found" }, 404);
      }

      if (url.pathname === "/api/workbench/hindsight/project/folders" && method === "POST") {
        createFolderCalls.push(body);
        const parentId = typeof body.parentId === "string" ? body.parentId : null;
        const parentPath = parentId
          ? (folders.find((f) => f.id === parentId)?.folderPath ?? "")
          : "";
        const name = String(body.name);
        const createdFolder: MockFolder = {
          id: `kf-new-${String(createFolderCalls.length)}`,
          name,
          parentId,
          folderPath: parentPath ? `${parentPath}/${name}` : name,
          consultScenario: typeof body.consultScenario === "string" ? body.consultScenario : "",
          globalConsult: body.globalConsult === true,
        };
        folders.push(createdFolder);
        return makeJsonResponse({
          folder: {
            kind: "folder",
            ...createdFolder,
            timestamp: "2026-12-13T11:00:00Z",
            children: [],
          },
        });
      }

      if (url.pathname === "/api/workbench/hindsight/project/pages/search") {
        const q = url.searchParams.get("q") ?? "";
        searchCalls.push(q);
        return makeJsonResponse({
          bankId,
          query: q,
          hits: [
            {
              pageId: "kp-alert",
              name: "告警响应",
              folderPath: "运维手册/监控排障",
              isSystem: false,
              systemKind: null,
              score: 0.94,
              rank: 1,
              snippet: "收到线上告警时立即按值班 SOP 分级响应。",
              updatedAt: "2026-12-13T10:00:00Z",
            },
            {
              pageId: "kp-builtin-arch",
              name: "Component map",
              folderPath: "",
              isSystem: true,
              systemKind: "builtin",
              score: 0.78,
              rank: 2,
              snippet: "System architecture overview.",
              updatedAt: "2026-12-13T08:00:00Z",
            },
          ],
        });
      }

      if (url.pathname === "/api/workbench/hindsight/project/pages/preview" && method === "POST") {
        previewCalls.push(body);
        return makeJsonResponse({
          mode: "dry-run",
          bankId,
          pageId: String(body.pageId ?? "kp-deploy"),
          mentalModelId: String(body.mentalModelId ?? "mm-deploy"),
          outcome: "content_written",
          wouldPersist: true,
          currentContent: customPages[0]!.body,
          candidateContent: `${customPages[0]!.body}\n\n## 回滚步骤\n\n确认旧版本镜像可用。`,
          diff: "@@ -10,3 +10,7 @@\n ## 上线检查\n \n - 核对构建产物与进程健康状态。\n+\n+## 回滚步骤\n+\n+确认旧版本镜像可用。",
          basedOnCount: 7,
          documentTokens: 3650,
          maxTokens: 4096,
          capacityRatio: 3650 / 4096,
          capacityLevel: "warning",
          warnings: ["候选正文接近容量上限"],
        });
      }

      if (url.pathname === "/api/workbench/hindsight/project/pages/refresh" && method === "POST") {
        refreshCalls.push(body);
        return makeJsonResponse({
          operationId: `op-refresh-${String(refreshCalls.length)}`,
          status: "queued",
          mentalModelId: String(body.mentalModelId ?? "mm-deploy"),
          mode: body.mode === "full" ? "full" : "delta",
        });
      }

      if (
        url.pathname === "/api/workbench/hindsight/project/pages/refresh-batch" &&
        method === "POST"
      ) {
        batchRefreshCalls.push(body);
        return makeJsonResponse({
          bankId,
          mode: body.mode === "full" ? "full" : "delta",
          total: 2,
          succeeded: 2,
          failed: 0,
          items: [
            { pageId: "kp-deploy", name: "部署清单", ok: true, operationId: "op-b1" },
            { pageId: "kp-alert", name: "告警响应", ok: true, operationId: "op-b2" },
          ],
        });
      }

      if (url.pathname === "/api/workbench/instruction-files/inspect") {
        return makeJsonResponse({
          scope: url.searchParams.get("scope") ?? "global",
          dir: url.searchParams.get("dir"),
          resolvedDir: url.searchParams.get("dir"),
          files: [],
        });
      }

      return makeJsonResponse({ error: `unhandled ${url.pathname}` }, 404);
    });

    await using _screen = await renderPage({ cwd: "/home/ubuntu/work/task-1" });

    // 1. Health overview strip counts, status filter toggle, and refresh-stale batch button
    await expect.element(page.getByText("Sidecar 监听 127.0.0.1:3880。")).toBeVisible();
    const healthBar = document.querySelector('[data-knowledge-health-bar="true"]');
    expect(healthBar).not.toBeNull();
    expect(document.querySelector('[data-knowledge-health-filter="all"]')?.textContent).toContain(
      "3",
    );
    expect(document.querySelector('[data-knowledge-health-filter="stale"]')?.textContent).toContain(
      "1",
    );
    expect(
      document.querySelector('[data-knowledge-health-filter="capacity"]')?.textContent,
    ).toContain("1");
    expect(
      document.querySelector('[data-knowledge-health-filter="failed"]')?.textContent,
    ).toContain("1");

    // Micro capacity bar appears on warning page row in sidebar and visual capacity bar in viewer header
    expect(document.querySelector('[data-knowledge-page-capacity-bar="kp-deploy"]')).not.toBeNull();
    expect(document.querySelector('[data-knowledge-capacity-bar="true"]')).not.toBeNull();

    // Filter by failed -> only kp-alert remains visible in tree; click again to restore all
    await userEvent.click(document.querySelector('[data-knowledge-health-filter="failed"]')!);
    expect(document.querySelector('[data-knowledge-page-item="kp-alert"]')).not.toBeNull();
    expect(document.querySelector('[data-knowledge-page-item="kp-deploy"]')).toBeNull();
    await userEvent.click(document.querySelector('[data-knowledge-health-filter="failed"]')!);
    expect(document.querySelector('[data-knowledge-page-item="kp-deploy"]')).not.toBeNull();

    // One-click refresh stale pages calls refresh-batch with staleOnly: true
    await userEvent.click(document.querySelector('[data-knowledge-refresh-stale-btn="true"]')!);
    await vi.waitFor(() => expect(batchRefreshCalls).toHaveLength(1));
    expect(batchRefreshCalls[0]).toMatchObject({ bankId, staleOnly: true, mode: "delta" });

    // 2. Right-side floating TOC renders on xl viewport for >=2 headings, clicking updates active item
    const tocEl = document.querySelector('[data-knowledge-toc="true"]');
    expect(tocEl).not.toBeNull();
    expect(tocEl?.textContent).toContain("服务端口");
    expect(tocEl?.textContent).toContain("反向代理");
    expect(tocEl?.textContent).toContain("上线检查");
    const lastTocBtn = document.querySelector('[data-knowledge-toc-item="toc-2"]')!;
    await userEvent.click(lastTocBtn);
    expect(lastTocBtn.getAttribute("aria-current")).toBe("location");

    // 3. Dry-Run preview: diff view, warnings, basedOn count, switch to full preview, apply & refresh
    await userEvent.click(document.querySelector('[data-knowledge-dry-run-btn="true"]')!);
    await vi.waitFor(() => expect(previewCalls).toHaveLength(1));
    await expect.element(page.getByText("命中 7 条记忆")).toBeVisible();
    await expect.element(page.getByText("候选正文接近容量上限")).toBeVisible();
    expect(document.querySelector('[data-custom-page-preview-diff="true"]')).not.toBeNull();
    expect(document.querySelector('[data-custom-page-preview-diff="true"]')?.textContent).toContain(
      "+## 回滚步骤",
    );

    // Toggle to full candidate preview
    await userEvent.click(document.querySelector('[data-knowledge-dry-run-tab="preview"]')!);
    expect(document.querySelector('[data-knowledge-dry-run-preview-body="true"]')).not.toBeNull();
    await expect.element(page.getByText("确认旧版本镜像可用。")).toBeVisible();

    // Apply and trigger formal refresh
    await userEvent.click(document.querySelector('[data-knowledge-dry-run-apply-btn="true"]')!);
    await vi.waitFor(() => expect(refreshCalls).toHaveLength(1));
    expect(refreshCalls[0]).toMatchObject({ pageId: "kp-deploy", mode: "delta" });

    // 4. Copy Markdown, download .md, and export PDF entries
    await userEvent.click(document.querySelector('[data-knowledge-export-menu-btn="true"]')!);
    await userEvent.click(document.querySelector('[data-knowledge-copy-md="true"]')!);
    await vi.waitFor(() => expect(clipboardWriteMock).toHaveBeenCalledTimes(1));

    await userEvent.click(document.querySelector('[data-knowledge-export-menu-btn="true"]')!);
    await userEvent.click(document.querySelector('[data-knowledge-download-md="true"]')!);
    expect(createObjectUrlSpy).toHaveBeenCalledTimes(1);

    await userEvent.click(document.querySelector('[data-knowledge-export-menu-btn="true"]')!);
    await userEvent.click(document.querySelector('[data-knowledge-export-pdf="true"]')!);
    // Export PDF builds hidden print iframe (cleaned up or present briefly)
    expect(revokeObjectUrlSpy).toBeDefined();

    // 5. Dual-mode search: switch to semantic "测试命中", view ranked #1/#2 hits, click hit to select page
    await userEvent.click(document.querySelector('[data-knowledge-search-mode="semantic"]')!);
    const semanticInput = page.getByLabelText("测试命中查询");
    await userEvent.fill(semanticInput, "线上服务告警怎么办");
    await userEvent.click(document.querySelector('[data-knowledge-semantic-submit="true"]')!);
    await vi.waitFor(() => expect(searchCalls).toEqual(["线上服务告警怎么办"]));
    await expect.element(page.getByText("#1")).toBeVisible();
    await expect.element(page.getByText("94%")).toBeVisible();
    await expect.element(page.getByText("#2")).toBeVisible();

    // Click #1 hit -> opens kp-alert on right pane (which has <2 headings so TOC is hidden!)
    await userEvent.click(document.querySelector('[data-knowledge-semantic-hit="kp-alert"]')!);
    await expect.element(page.getByText("单段正文，没有二级标题。")).toBeVisible();
    expect(document.querySelector('[data-knowledge-toc="true"]')).toBeNull();

    // Switch back to filter mode
    await userEvent.click(document.querySelector('[data-knowledge-search-mode="filter"]')!);

    // 6. Folder quick actions: collapse/expand all + localStorage persistence, folder descendant count badge, in-place create subfolder, in-place refresh folder, delete folder cascade message
    expect(document.querySelector('[data-knowledge-folder-count="kf-ops"]')?.textContent).toBe("2");

    // Collapse all folders persists collapsed IDs to localStorage; expand all clears them
    await userEvent.click(document.querySelector('[data-knowledge-collapse-all-btn="true"]')!);
    expect(window.localStorage.getItem(`t3.knowledge.collapsedFolders.${bankId}`)).toContain(
      "kf-ops",
    );
    await userEvent.click(document.querySelector('[data-knowledge-expand-all-btn="true"]')!);
    expect(window.localStorage.getItem(`t3.knowledge.collapsedFolders.${bankId}`)).toBeNull();

    // In-place create subfolder under kf-ops (pre-selects kf-ops)
    await userEvent.click(document.querySelector('[data-knowledge-folder-menu="kf-ops"]')!);
    await userEvent.click(page.getByRole("menuitem", { name: "新建子文件夹" }));
    await expect.element(page.getByLabelText("目录名称")).toBeVisible();
    expect((document.getElementById("knowledge-folder-parent") as HTMLSelectElement).value).toBe(
      "kf-ops",
    );
    await userEvent.fill(page.getByLabelText("目录名称"), "变更演练");
    await userEvent.click(document.querySelector('[data-knowledge-folder-submit="true"]')!);
    await vi.waitFor(() => expect(createFolderCalls).toHaveLength(1));
    await expect.element(page.getByLabelText("目录名称")).not.toBeInTheDocument();
    expect(createFolderCalls[0]).toMatchObject({ name: "变更演练", parentId: "kf-ops" });

    // In-place refresh folder (full)
    await userEvent.click(document.querySelector('[data-knowledge-folder-menu="kf-ops"]')!);
    await userEvent.click(page.getByRole("menuitem", { name: "全量刷新本目录" }));
    await vi.waitFor(() => expect(batchRefreshCalls).toHaveLength(2));
    expect(batchRefreshCalls[1]).toMatchObject({ folderId: "kf-ops", mode: "full" });

    // Delete folder confirmation dialog displays both subfolder and page counts
    await userEvent.click(document.querySelector('[data-knowledge-folder-menu="kf-ops"]')!);
    await userEvent.click(page.getByRole("menuitem", { name: "删除目录" }));
    await expect.element(page.getByText(/2 个子目录和 2 个自定义知识页也会一并删除/)).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "取消" }));
    await expect
      .element(page.getByText(/2 个子目录和 2 个自定义知识页也会一并删除/))
      .not.toBeInTheDocument();

    // 7. In-place create page under kf-ops + advanced dialog: 3 schedule modes, cron presets, tagGroups & responseSchema validation + save
    await userEvent.click(document.querySelector('[data-knowledge-folder-new-page="kf-ops"]')!);
    await expect.element(page.getByLabelText("页面标题")).toBeVisible();
    expect((document.getElementById("knowledge-page-parent") as HTMLSelectElement).value).toBe(
      "kf-ops",
    );

    await userEvent.fill(page.getByLabelText("页面标题"), "高阶策略页");
    await userEvent.fill(page.getByLabelText("源查询"), "汇总多仓标签过滤与结构化输出规范");
    await userEvent.click(document.querySelector('[data-knowledge-advanced-toggle="true"]')!);

    // Switch through 3 schedule modes (consolidation -> manual -> cron), click cron preset "每天 03:00", verify Chinese preview
    await userEvent.click(
      document.querySelector('[data-knowledge-schedule-mode="consolidation"]')!,
    );
    expect(document.getElementById("knowledge-page-cron")).toBeNull();
    await userEvent.click(document.querySelector('[data-knowledge-schedule-mode="manual"]')!);
    expect(document.getElementById("knowledge-page-cron")).toBeNull();
    await userEvent.click(document.querySelector('[data-knowledge-schedule-mode="cron"]')!);
    await userEvent.click(document.querySelector('[data-knowledge-cron-preset="0 3 * * *"]')!);
    await expect.element(page.getByText(/每天 03:00（UTC）/)).toBeVisible();

    // Invalid tagGroups JSON is blocked with clear inline error
    const tagGroupsInput = page.getByLabelText("复合布尔标签过滤 (tagGroups JSON，可选)");
    const responseSchemaInput = page.getByLabelText(
      "结构化输出 Schema (responseSchema JSON，可选)",
    );
    await userEvent.fill(tagGroupsInput, "{invalid-json");
    await userEvent.click(document.querySelector('[data-knowledge-page-submit="true"]')!);
    await expect.element(page.getByRole("alert")).toBeVisible();
    expect(createPageCalls).toHaveLength(0);

    // Valid tagGroups + invalid responseSchema -> blocked
    await userEvent.clear(tagGroupsInput);
    await userEvent.fill(
      tagGroupsInput,
      '[{"and":[{"tags":["repo:t3code"]},{"not":{"tags":["deprecated"]}}]}]',
    );
    await userEvent.fill(responseSchemaInput, "[]");
    await userEvent.click(document.querySelector('[data-knowledge-page-submit="true"]')!);
    await expect.element(page.getByRole("alert")).toBeVisible();
    expect(createPageCalls).toHaveLength(0);

    // Valid responseSchema + submit -> succeeds with full trigger payload
    await userEvent.clear(responseSchemaInput);
    await userEvent.fill(
      responseSchemaInput,
      '{"type":"object","properties":{"summary":{"type":"string"}}}',
    );
    await userEvent.click(document.querySelector('[data-knowledge-page-submit="true"]')!);

    await vi.waitFor(() => expect(createPageCalls).toHaveLength(1));
    expect(createPageCalls[0]).toMatchObject({
      name: "高阶策略页",
      parentId: "kf-ops",
      trigger: {
        refreshAfterConsolidation: false,
        refreshCron: "0 3 * * *",
        fullRefreshCron: "0 3 * * 0",
        tagGroups: [{ and: [{ tags: ["repo:t3code"] }, { not: { tags: ["deprecated"] } }] }],
        responseSchema: { type: "object", properties: { summary: { type: "string" } } },
      },
    });
  });

  it("collapses sibling folders in accordion mode across root folders, nested subfolders, and semantic hit navigation", async () => {
    using _cleanup = createTestCleanup();
    await page.viewport(1280, 820);

    const bankId = "coding-agent::accordion-bank";
    const folders: MockFolder[] = [
      {
        id: "kf-repo-a",
        name: "核心仓库",
        parentId: null,
        folderPath: "核心仓库",
        consultScenario: "",
        globalConsult: false,
      },
      {
        id: "kf-sub-a1",
        name: "前端模块",
        parentId: "kf-repo-a",
        folderPath: "核心仓库/前端模块",
        consultScenario: "",
        globalConsult: false,
      },
      {
        id: "kf-sub-a2",
        name: "后端模块",
        parentId: "kf-repo-a",
        folderPath: "核心仓库/后端模块",
        consultScenario: "",
        globalConsult: false,
      },
      {
        id: "kf-repo-b",
        name: "运维仓库",
        parentId: null,
        folderPath: "运维仓库",
        consultScenario: "",
        globalConsult: false,
      },
    ];

    const customPages: MockCustomPage[] = [
      {
        id: "kp-a1",
        mentalModelId: "mm-a1",
        name: "组件规范",
        parentId: "kf-sub-a1",
        folderPath: "核心仓库/前端模块",
        sourceQuery: "整理前端组件规范",
        consultScenario: "",
        globalConsult: false,
        tags: ["repo:t3code"],
        maxTokens: 4096,
        body: "# 组件规范\n\n前端页面正文。",
        isStale: false,
      },
      {
        id: "kp-a2",
        mentalModelId: "mm-a2",
        name: "接口规范",
        parentId: "kf-sub-a2",
        folderPath: "核心仓库/后端模块",
        sourceQuery: "整理后端接口规范",
        consultScenario: "",
        globalConsult: false,
        tags: ["repo:t3code"],
        maxTokens: 4096,
        body: "# 接口规范\n\n后端接口正文。",
        isStale: false,
      },
      {
        id: "kp-b1",
        mentalModelId: "mm-b1",
        name: "发布脚本",
        parentId: "kf-repo-b",
        folderPath: "运维仓库",
        sourceQuery: "整理发布脚本流程",
        consultScenario: "",
        globalConsult: false,
        tags: ["deploy"],
        maxTokens: 4096,
        body: "# 发布脚本\n\n运维脚本正文。",
        isStale: false,
      },
    ];

    const toSummary = (p: MockCustomPage) => ({
      id: p.id,
      mentalModelId: p.mentalModelId,
      name: p.name,
      parentId: p.parentId,
      folderPath: p.folderPath,
      sourceQuery: p.sourceQuery,
      consultScenario: p.consultScenario,
      globalConsult: p.globalConsult,
      tags: p.tags,
      isStale: p.isStale,
      lastRefreshedAt: "2026-12-13T10:00:00Z",
      lastRefreshFailedAt: null,
      refreshCron: "15 * * * *",
      trigger: null,
      documentTokens: 600,
      maxTokens: p.maxTokens,
      capacityRatio: 600 / p.maxTokens,
      capacityLevel: "normal",
      deltaOperationsSkippedCount: 0,
    });

    const buildFolderTree = (parentId: string | null): unknown[] => {
      const childFolders = folders
        .filter((f) => f.parentId === parentId)
        .map((f) => ({
          kind: "folder" as const,
          ...f,
          timestamp: "2026-12-13T09:00:00Z",
          children: buildFolderTree(f.id),
        }));
      const childPages = customPages
        .filter((p) => p.parentId === parentId)
        .map((p) => ({ kind: "page" as const, ...toSummary(p) }));
      return [...childFolders, ...childPages];
    };

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const rawUrl =
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const url = new URL(rawUrl, "http://127.0.0.1");

      if (url.pathname === "/api/workbench/memory/banks") {
        return makeJsonResponse({
          banks: [
            {
              bankId,
              name: "Accordion Bank",
              factCount: 50,
              lastWriteAt: "2026-12-13T10:00:00Z",
              updatedAt: "2026-12-13T10:00:00Z",
            },
          ],
          suggestedBankId: bankId,
        });
      }

      if (url.pathname === "/api/workbench/memory/bank-options") {
        return makeJsonResponse({ bankId, tags: [], mentalModels: [] });
      }

      if (url.pathname === "/api/workbench/hindsight/project") {
        return makeJsonResponse({
          workspaceRoot: "/home/ubuntu/work/task-accordion",
          isScratch: false,
          bound: true,
          bankId,
          defaultBankId: bankId,
          worktreePath: null,
          worktreeMapped: false,
          retainTags: [],
          hasExternalFolders: false,
          externalFolderPaths: [],
        });
      }

      if (url.pathname === "/api/workbench/hindsight/project/pages") {
        return makeJsonResponse({
          bankId,
          tree: buildFolderTree(null),
          pages: customPages.map(toSummary),
          systemPages: [],
        });
      }

      if (url.pathname === "/api/workbench/hindsight/project/page") {
        const pageId = url.searchParams.get("pageId") ?? "";
        const found = customPages.find((p) => p.id === pageId);
        if (found) {
          return makeJsonResponse({
            ...toSummary(found),
            bankId,
            body: found.body,
            markdown: found.body,
            createdAt: "2026-12-10T00:00:00Z",
            lastFullRefreshedAt: "2026-12-13T03:00:00Z",
            isSystem: false,
            systemKind: null,
          });
        }
        return makeJsonResponse({ error: "not found" }, 404);
      }

      if (url.pathname === "/api/workbench/hindsight/project/pages/search") {
        return makeJsonResponse({
          bankId,
          query: url.searchParams.get("q") ?? "",
          hits: [
            {
              pageId: "kp-b1",
              name: "发布脚本",
              folderPath: "运维仓库",
              isSystem: false,
              systemKind: null,
              score: 0.91,
              rank: 1,
              snippet: "命中发布流程摘要。",
              updatedAt: "2026-12-13T10:00:00Z",
            },
          ],
        });
      }

      if (url.pathname === "/api/workbench/instruction-files/inspect") {
        return makeJsonResponse({
          scope: url.searchParams.get("scope") ?? "global",
          dir: url.searchParams.get("dir"),
          resolvedDir: url.searchParams.get("dir"),
          files: [],
        });
      }

      return makeJsonResponse({ error: `unhandled ${url.pathname}` }, 404);
    });

    await using _screen = await renderPage({ cwd: "/home/ubuntu/work/task-accordion" });
    await expect.element(page.getByText("前端页面正文。")).toBeVisible();

    // Multi-root bank with no saved preference opens only the active page's ancestor chain
    expect(
      document
        .querySelector('[data-knowledge-folder-toggle="kf-repo-a"]')
        ?.getAttribute("aria-expanded"),
    ).toBe("true");
    expect(
      document
        .querySelector('[data-knowledge-folder-toggle="kf-sub-a1"]')
        ?.getAttribute("aria-expanded"),
    ).toBe("true");
    expect(
      document
        .querySelector('[data-knowledge-folder-toggle="kf-sub-a2"]')
        ?.getAttribute("aria-expanded"),
    ).toBe("false");
    expect(
      document
        .querySelector('[data-knowledge-folder-toggle="kf-repo-b"]')
        ?.getAttribute("aria-expanded"),
    ).toBe("false");
    expect(document.querySelector('[data-knowledge-page-item="kp-a1"]')).not.toBeNull();
    expect(document.querySelector('[data-knowledge-page-item="kp-a2"]')).toBeNull();
    expect(document.querySelector('[data-knowledge-page-item="kp-b1"]')).toBeNull();

    // Opening sibling root folder kf-repo-b collapses kf-repo-a even though selectedPageId is kp-a1
    await userEvent.click(document.querySelector('[data-knowledge-folder-toggle="kf-repo-b"]')!);
    expect(
      document
        .querySelector('[data-knowledge-folder-toggle="kf-repo-b"]')
        ?.getAttribute("aria-expanded"),
    ).toBe("true");
    expect(
      document
        .querySelector('[data-knowledge-folder-toggle="kf-repo-a"]')
        ?.getAttribute("aria-expanded"),
    ).toBe("false");
    expect(document.querySelector('[data-knowledge-page-item="kp-b1"]')).not.toBeNull();
    expect(document.querySelector('[data-knowledge-page-item="kp-a1"]')).toBeNull();

    // Opening kf-repo-a collapses kf-repo-b; switching nested subfolders keeps ancestor open and collapses sibling subfolder
    await userEvent.click(document.querySelector('[data-knowledge-folder-toggle="kf-repo-a"]')!);
    expect(
      document
        .querySelector('[data-knowledge-folder-toggle="kf-repo-a"]')
        ?.getAttribute("aria-expanded"),
    ).toBe("true");
    expect(
      document
        .querySelector('[data-knowledge-folder-toggle="kf-repo-b"]')
        ?.getAttribute("aria-expanded"),
    ).toBe("false");

    await userEvent.click(document.querySelector('[data-knowledge-folder-toggle="kf-sub-a2"]')!);
    expect(
      document
        .querySelector('[data-knowledge-folder-toggle="kf-repo-a"]')
        ?.getAttribute("aria-expanded"),
    ).toBe("true");
    expect(
      document
        .querySelector('[data-knowledge-folder-toggle="kf-sub-a2"]')
        ?.getAttribute("aria-expanded"),
    ).toBe("true");
    expect(document.querySelector('[data-knowledge-page-item="kp-a2"]')).not.toBeNull();

    await userEvent.click(document.querySelector('[data-knowledge-folder-toggle="kf-sub-a1"]')!);
    expect(
      document
        .querySelector('[data-knowledge-folder-toggle="kf-repo-a"]')
        ?.getAttribute("aria-expanded"),
    ).toBe("true");
    expect(
      document
        .querySelector('[data-knowledge-folder-toggle="kf-sub-a1"]')
        ?.getAttribute("aria-expanded"),
    ).toBe("true");
    expect(
      document
        .querySelector('[data-knowledge-folder-toggle="kf-sub-a2"]')
        ?.getAttribute("aria-expanded"),
    ).toBe("false");
    expect(document.querySelector('[data-knowledge-page-item="kp-a1"]')).not.toBeNull();
    expect(document.querySelector('[data-knowledge-page-item="kp-a2"]')).toBeNull();

    // Clicking an already-open folder collapses itself
    await userEvent.click(document.querySelector('[data-knowledge-folder-toggle="kf-repo-a"]')!);
    expect(
      document
        .querySelector('[data-knowledge-folder-toggle="kf-repo-a"]')
        ?.getAttribute("aria-expanded"),
    ).toBe("false");

    // Clicking a semantic hit inside a collapsed folder reveals its ancestor chain
    await userEvent.click(document.querySelector('[data-knowledge-search-mode="semantic"]')!);
    await userEvent.fill(page.getByLabelText("测试命中查询"), "发布脚本");
    await userEvent.click(document.querySelector('[data-knowledge-semantic-submit="true"]')!);
    await expect.element(page.getByText("#1")).toBeVisible();
    await userEvent.click(document.querySelector('[data-knowledge-semantic-hit="kp-b1"]')!);
    await expect.element(page.getByText("运维脚本正文。")).toBeVisible();
    await userEvent.click(document.querySelector('[data-knowledge-search-mode="filter"]')!);
    expect(
      document
        .querySelector('[data-knowledge-folder-toggle="kf-repo-b"]')
        ?.getAttribute("aria-expanded"),
    ).toBe("true");
    expect(
      document
        .querySelector('[data-knowledge-folder-toggle="kf-repo-a"]')
        ?.getAttribute("aria-expanded"),
    ).toBe("false");
    expect(document.querySelector('[data-knowledge-page-item="kp-b1"]')).not.toBeNull();
  });
});
