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

  it("unifies Hindsight knowledge pages and project rules in one two-column layout without top tabs", async () => {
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

    // 1. Single-page layout: no top segmented tabs, both sections rendered in left sidebar
    await expect.element(page.getByRole("button", { name: "返回对话" })).toBeVisible();
    await expect.element(page.getByRole("heading", { name: "知识库" })).toBeVisible();
    expect(document.querySelector('[role="tab"]')).toBeNull();
    expect(document.querySelector('[data-knowledge-group="pages"]')).not.toBeNull();
    expect(document.querySelector('[data-knowledge-group="rules"]')).not.toBeNull();

    // Tree folder, custom page, built-in page, and rule targets are all visible
    await expect.element(page.getByText("运维手册")).toBeVisible();
    await expect.element(page.getByText("部署清单").first()).toBeVisible();
    await expect.element(page.getByText("Component map")).toBeVisible();
    await expect.element(page.getByText("当前目录根")).toBeVisible();
    await expect.element(page.getByText("全局三端")).toBeVisible();
    await expect.element(page.getByText("Beta Web")).not.toBeInTheDocument();

    // Unified search filters across both sections and auto-expands matching other projects
    const searchInput = page.getByLabelText("搜索知识页或规则文件");
    await userEvent.fill(searchInput, "Beta Web");
    await expect.element(page.getByText("Beta Web")).toBeVisible();
    await expect.element(page.getByText("无匹配知识页")).toBeVisible();
    await userEvent.clear(searchInput);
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

    // 9. Seamlessly switch to project rules in the same page: edit, translate keeps draft, cross-section guard, save, symlink, unlink
    await userEvent.click(
      document.querySelector('[data-project-rules-target="dir:/home/ubuntu/work/task-1"]')!,
    );
    const ruleEditor = page.getByLabelText("规则文件内容");
    await expect.element(ruleEditor).toHaveValue("# Project Agents Rules\n");

    await userEvent.click(document.querySelector('[data-project-rules-file-tab="CLAUDE.md"]')!);
    await expect.element(ruleEditor).toHaveValue("# Claude Project Rules\n");
    await userEvent.fill(ruleEditor, "# Claude Project Rules\n\nKeep tests green.\n");

    // Translate view keeps unsaved draft intact
    await userEvent.click(document.querySelector('[data-project-rules-translate-btn="true"]')!);
    await expect.element(page.getByText("Claude 项目规则（中文翻译）")).toBeVisible();
    await userEvent.click(document.querySelector('[data-project-rules-translate-btn="true"]')!);
    await expect.element(ruleEditor).toHaveValue("# Claude Project Rules\n\nKeep tests green.\n");

    // Cross-section unsaved draft guard when clicking a knowledge page
    await userEvent.click(document.querySelector('[data-knowledge-page-item="kp-deploy"]')!);
    await expect.element(page.getByText("当前内容有未保存修改，切换将丢弃草稿。")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "继续编辑" }));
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

    // Discard unsaved rule edit and switch back to knowledge page
    await userEvent.fill(ruleEditor, "# Unsaved discardable edit\n");
    await userEvent.click(document.querySelector('[data-knowledge-page-item="kp-deploy"]')!);
    await expect.element(page.getByText("当前内容有未保存修改，切换将丢弃草稿。")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "放弃修改并切换" }));
    await expect.element(page.getByText("Sidecar 监听 127.0.0.1:3880。")).toBeVisible();
  });

  it("keeps project rules usable when Hindsight is unreachable", async () => {
    using _cleanup = createTestCleanup();
    await page.viewport(1280, 800);

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const rawUrl =
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const url = new URL(rawUrl, "http://127.0.0.1");

      if (url.pathname === "/api/workbench/memory/banks") {
        return makeJsonResponse(
          { error: { code: "hindsight_unreachable", message: "无法连接 Hindsight 服务" } },
          502,
        );
      }

      if (url.pathname === "/api/workbench/instruction-files/inspect") {
        return makeJsonResponse({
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
              content: "# Global Fallback Rules\n",
              sizeBytes: 24,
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
      }

      return makeJsonResponse({ error: "not found" }, 404);
    });

    await using _screen = await renderPage();
    await expect.element(page.getByText("Hindsight 未连接")).toBeVisible();
    await userEvent.click(document.querySelector('[data-project-rules-target="global"]')!);
    await expect
      .element(page.getByLabelText("规则文件内容"))
      .toHaveValue("# Global Fallback Rules\n");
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
});
