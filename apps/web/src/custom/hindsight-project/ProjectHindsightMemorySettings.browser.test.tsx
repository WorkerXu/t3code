import "~/index.css";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import type { SidebarProjectGroupMember } from "../../sidebarProjectGrouping";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { clearMemoryBankOptionsCache } from "../memory-assist/useMemoryBankOptions";
import type { HindsightPageTriggerData } from "../workbench/api";
import type {
  ProjectCustomFolderNodeData,
  ProjectCustomPageDetailData,
  ProjectCustomTreeNodeData,
  ProjectMemoryStatusData,
} from "./api";
import { ProjectHindsightMemorySettings } from "./ProjectHindsightMemorySettings";

const LOCAL_ENV_ID = EnvironmentId.make("env-local");

vi.mock(import("@effect/atom-react"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    useAtomValue: (atom: unknown) =>
      atom === localEnvironmentIdAtom
        ? (LOCAL_ENV_ID as never)
        : actual.useAtomValue(atom as never),
  };
});

vi.mock(import("../../state/environments"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironments: (() => ({
    environments: [
      {
        environmentId: LOCAL_ENV_ID,
        connection: { phase: "connected" },
      },
    ],
  })) as never,
}));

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

function makeMember(
  trackedFolders: ReadonlyArray<{ readonly path: string; readonly name: string }> = [],
): SidebarProjectGroupMember {
  return {
    id: ProjectId.make("proj-1"),
    environmentId: LOCAL_ENV_ID,
    physicalProjectKey: "env-local:/work/suite",
    name: "suite",
    workspaceRoot: "/work/suite",
    isScratch: false,
    trackedFolders,
  } as unknown as SidebarProjectGroupMember;
}

function makeStatus(overrides: Partial<ProjectMemoryStatusData> = {}): ProjectMemoryStatusData {
  return {
    workspaceRoot: "/work/suite",
    isScratch: false,
    bound: true,
    bankId: "coding-agent::suite",
    defaultBankId: "coding-agent::suite",
    worktreePath: "/home/test/.t3/worktrees/suite",
    worktreeMapped: true,
    retainTags: ["project:{gitProject}"],
    hasExternalFolders: false,
    externalFolderPaths: [],
    ...overrides,
  };
}

interface MockPageRecord {
  id: string;
  mentalModelId: string | null;
  name: string;
  parentId: string | null;
  folderPath: string;
  sourceQuery: string;
  consultScenario: string;
  tags: string[];
  isStale: boolean;
  lastRefreshedAt: string | null;
  lastRefreshFailedAt: string | null;
  refreshCron: string | null;
  trigger?: HindsightPageTriggerData | null;
  documentTokens?: number | null;
  maxTokens: number | null;
  capacityRatio?: number | null;
  capacityLevel?: "normal" | "warning" | "critical";
  deltaOperationsSkippedCount?: number;
  body: string;
  markdown: string;
}

interface MockFolderRecord {
  id: string;
  name: string;
  parentId: string | null;
  consultScenario?: string;
}

function stubHindsightFetch(
  initialStatus: ProjectMemoryStatusData,
  initial: {
    readonly folders?: readonly MockFolderRecord[];
    readonly pages?: readonly MockPageRecord[];
  } = {},
) {
  let currentStatus = initialStatus;
  let seq = 10;
  const folders: MockFolderRecord[] = [...(initial.folders ?? [])];
  const pages: MockPageRecord[] = [...(initial.pages ?? [])];

  const bindPayloads: Array<Record<string, unknown>> = [];
  const unbindPayloads: Array<Record<string, unknown>> = [];
  const createdFolders: Array<Record<string, unknown>> = [];
  const updatedFolders: Array<Record<string, unknown>> = [];
  const createdPages: Array<Record<string, unknown>> = [];
  const updatedPages: Array<Record<string, unknown>> = [];
  const deletedPageIds: string[] = [];
  const deletedFolderIds: string[] = [];
  const refreshedPages: Array<Record<string, unknown>> = [];
  const previewPayloads: Array<Record<string, unknown>> = [];
  clearMemoryBankOptionsCache();

  const folderPathFor = (folderId: string | null): string => {
    if (!folderId) return "";
    const parts: string[] = [];
    let cursor: string | null = folderId;
    while (cursor) {
      const f = folders.find((entry) => entry.id === cursor);
      if (!f) break;
      parts.unshift(f.name);
      cursor = f.parentId;
    }
    return parts.join("/");
  };

  const buildTree = (parentId: string | null): ProjectCustomTreeNodeData[] => {
    const out: ProjectCustomTreeNodeData[] = [];
    for (const folder of folders.filter((entry) => entry.parentId === parentId)) {
      const node: ProjectCustomFolderNodeData = {
        kind: "folder",
        id: folder.id,
        name: folder.name,
        parentId: folder.parentId,
        folderPath: folderPathFor(folder.id),
        consultScenario: folder.consultScenario ?? "",
        timestamp: "2026-12-04T10:00:00Z",
        children: buildTree(folder.id),
      };
      out.push(node);
    }
    for (const pg of pages.filter((entry) => entry.parentId === parentId)) {
      out.push({
        kind: "page",
        ...pg,
        folderPath: folderPathFor(pg.parentId),
      });
    }
    return out;
  };

  const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
    const urlStr =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(urlStr, "http://127.0.0.1");
    const method = init?.method ?? "GET";
    const payload =
      typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};

    if (url.pathname === "/api/workbench/hindsight/project/bind" && method === "POST") {
      bindPayloads.push(payload);
      const nextBankId =
        typeof payload.bankId === "string" && payload.bankId.trim().length > 0
          ? payload.bankId.trim()
          : currentStatus.defaultBankId;
      currentStatus = {
        ...currentStatus,
        bound: true,
        bankId: nextBankId,
        worktreeMapped: true,
        retainTags: ["project:{gitProject}"],
      };
      return jsonResponse({ changed: true, skippedReason: null, status: currentStatus });
    }
    if (url.pathname === "/api/workbench/hindsight/project/unbind" && method === "POST") {
      unbindPayloads.push(payload);
      const removedBankId = currentStatus.bankId;
      currentStatus = {
        ...currentStatus,
        bound: false,
        bankId: null,
        worktreeMapped: false,
        retainTags: [],
      };
      return jsonResponse({ changed: true, removedBankId, status: currentStatus });
    }
    if (url.pathname === "/api/workbench/hindsight/project/pages/refresh" && method === "POST") {
      refreshedPages.push(payload);
      return jsonResponse({
        operationId: "op-refresh-1",
        status: "queued",
        mentalModelId: String(payload.mentalModelId ?? "mm-1"),
      });
    }
    if (url.pathname === "/api/workbench/hindsight/project/folders" && method === "POST") {
      createdFolders.push(payload);
      seq += 1;
      const folder: MockFolderRecord = {
        id: `kf-${seq}`,
        name: String(payload.name ?? ""),
        parentId: typeof payload.parentId === "string" ? payload.parentId : null,
        consultScenario: typeof payload.consultScenario === "string" ? payload.consultScenario : "",
      };
      folders.push(folder);
      return jsonResponse({
        folder: {
          kind: "folder",
          id: folder.id,
          name: folder.name,
          parentId: folder.parentId,
          folderPath: folderPathFor(folder.id),
          consultScenario: folder.consultScenario ?? "",
          timestamp: "2026-12-04T11:00:00Z",
          children: [],
        },
      });
    }
    if (url.pathname === "/api/workbench/hindsight/project/folders" && method === "PATCH") {
      updatedFolders.push(payload);
      const target = folders.find((entry) => entry.id === payload.folderId);
      if (target) {
        if (typeof payload.name === "string") target.name = payload.name;
        if ("parentId" in payload) {
          target.parentId = typeof payload.parentId === "string" ? payload.parentId : null;
        }
        if (typeof payload.consultScenario === "string") {
          target.consultScenario = payload.consultScenario;
        }
      }
      return jsonResponse({
        folder: target
          ? {
              kind: "folder",
              id: target.id,
              name: target.name,
              parentId: target.parentId,
              folderPath: folderPathFor(target.id),
              consultScenario: target.consultScenario ?? "",
              timestamp: "2026-12-04T11:00:00Z",
              children: [],
            }
          : null,
      });
    }
    if (url.pathname === "/api/workbench/hindsight/project/folders" && method === "DELETE") {
      const folderId = String(payload.folderId ?? "");
      deletedFolderIds.push(folderId);
      const removeSubtree = (id: string) => {
        for (const child of folders.filter((entry) => entry.parentId === id)) {
          removeSubtree(child.id);
        }
        for (let i = pages.length - 1; i >= 0; i -= 1) {
          if (pages[i]!.parentId === id) pages.splice(i, 1);
        }
        const idx = folders.findIndex((entry) => entry.id === id);
        if (idx >= 0) folders.splice(idx, 1);
      };
      removeSubtree(folderId);
      return jsonResponse({ deleted: true, folderId, name: "deleted", deletedPageCount: 1 });
    }
    if (url.pathname === "/api/workbench/hindsight/project/pages" && method === "GET") {
      const flatPages = pages.map((pg) => ({
        ...pg,
        folderPath: folderPathFor(pg.parentId),
      }));
      return jsonResponse({
        bankId: currentStatus.bankId,
        tree: buildTree(null),
        pages: flatPages,
      });
    }
    if (url.pathname === "/api/workbench/hindsight/project/pages" && method === "POST") {
      createdPages.push(payload);
      seq += 1;
      const parentId = typeof payload.parentId === "string" ? payload.parentId : null;
      const record: MockPageRecord = {
        id: `kp-${seq}`,
        mentalModelId: `mm-${seq}`,
        name: String(payload.name ?? ""),
        parentId,
        folderPath: folderPathFor(parentId),
        sourceQuery: String(payload.sourceQuery ?? ""),
        consultScenario: String(payload.consultScenario ?? ""),
        tags: Array.isArray(payload.tags) ? (payload.tags as string[]) : [],
        isStale: false,
        lastRefreshedAt: "2026-12-04T11:00:00Z",
        lastRefreshFailedAt: null,
        refreshCron: "15 * * * *",
        body: `# ${String(payload.name ?? "")}\n\n自动生成的正文内容。`,
        markdown: `# ${String(payload.name ?? "")}\n\n自动生成的正文内容。`,
        maxTokens: typeof payload.maxTokens === "number" ? payload.maxTokens : 4096,
      };
      pages.push(record);
      return jsonResponse({ page: record, operationId: `op-${seq}` });
    }
    if (url.pathname === "/api/workbench/hindsight/project/pages" && method === "PATCH") {
      updatedPages.push(payload);
      const target = pages.find((entry) => entry.id === payload.pageId);
      if (target) {
        if (typeof payload.name === "string") target.name = payload.name;
        if ("parentId" in payload) {
          target.parentId = typeof payload.parentId === "string" ? payload.parentId : null;
          target.folderPath = folderPathFor(target.parentId);
        }
        if (typeof payload.sourceQuery === "string") target.sourceQuery = payload.sourceQuery;
        if (typeof payload.consultScenario === "string") {
          target.consultScenario = payload.consultScenario;
        }
      }
      return jsonResponse({ page: target });
    }
    if (url.pathname === "/api/workbench/hindsight/project/pages" && method === "DELETE") {
      const pageId = String(payload.pageId ?? "");
      deletedPageIds.push(pageId);
      const idx = pages.findIndex((entry) => entry.id === pageId);
      if (idx >= 0) pages.splice(idx, 1);
      return jsonResponse({ deleted: true, pageId, name: "deleted" });
    }
    if (url.pathname === "/api/workbench/hindsight/project/pages/search" && method === "GET") {
      const q = url.searchParams.get("q") ?? "";
      if (q.includes("无命中")) {
        return jsonResponse({
          bankId: currentStatus.bankId ?? "coding-agent::suite",
          query: q,
          hits: [],
        });
      }
      const hits = pages.map((pg, idx) => ({
        pageId: pg.id,
        name: pg.name,
        folderPath: folderPathFor(pg.parentId),
        score: Math.max(0.5, 0.96 - idx * 0.1),
        rank: idx + 1,
      }));
      return jsonResponse({
        bankId: currentStatus.bankId ?? "coding-agent::suite",
        query: q,
        hits,
      });
    }
    if (url.pathname === "/api/workbench/memory/bank-options" && method === "GET") {
      return jsonResponse({
        bankId: url.searchParams.get("bankId") ?? currentStatus.bankId ?? "coding-agent::suite",
        tags: [
          { tag: "ops", count: 12 },
          { tag: "ui", count: 7 },
        ],
        mentalModels: [
          { id: "mm-guide-1", name: "上线约定", isPage: true },
          { id: "mm-core-2", name: "核心记忆模型", isPage: false },
        ],
      });
    }
    if (url.pathname === "/api/workbench/hindsight/project/pages/preview" && method === "POST") {
      previewPayloads.push(payload);
      const isEdit = typeof payload.pageId === "string" && payload.pageId.length > 0;
      if (isEdit) {
        return jsonResponse({
          mode: "edit-diff",
          bankId: currentStatus.bankId ?? "coding-agent::suite",
          currentContent: "# 旧内容\n\n旧规则",
          candidateContent: "# 旧内容\n\n新规则",
          diff: "@@ -1,3 +1,3 @@\n # 旧内容\n \n-旧规则\n+新规则",
          basedOnCount: 5,
          documentTokens: 3519,
          maxTokens: 4096,
          capacityRatio: 3519 / 4096,
          capacityLevel: "warning",
          warnings: [],
        });
      }
      return jsonResponse({
        mode: "create-preview",
        bankId: currentStatus.bankId ?? "coding-agent::suite",
        candidateContent: "# 首版正文\n\n自动试生成的规范摘要。",
        basedOnCount: 2,
        documentTokens: 1600,
        maxTokens: 4096,
        capacityRatio: 1600 / 4096,
        capacityLevel: "normal",
        overlappingPages: [
          {
            pageId: "kp-root-1",
            name: "页面与交互实现规范",
            folderPath: "",
            score: 0.94,
          },
        ],
        warnings: ["支撑记忆仅 2 条，首版正文可能偏薄"],
      });
    }
    if (url.pathname === "/api/workbench/hindsight/project/page" && method === "GET") {
      const pageId = url.searchParams.get("pageId") ?? "";
      const target = pages.find((entry) => entry.id === pageId);
      if (!target) {
        return jsonResponse({ error: { code: "hindsight_not_found", message: "not found" } }, 404);
      }
      const detail: ProjectCustomPageDetailData = {
        ...target,
        bankId: currentStatus.bankId ?? "coding-agent::suite",
        folderPath: folderPathFor(target.parentId),
        createdAt: "2026-12-04T09:00:00Z",
        lastFullRefreshedAt: target.lastRefreshedAt,
      };
      return jsonResponse(detail);
    }
    if (url.pathname === "/api/workbench/hindsight/project" && method === "GET") {
      return jsonResponse(currentStatus);
    }
    return jsonResponse({ error: { code: "not_found", message: "not found" } }, 404);
  });

  vi.stubGlobal("fetch", fetchMock);
  return {
    fetchMock,
    bindPayloads,
    unbindPayloads,
    createdFolders,
    updatedFolders,
    createdPages,
    updatedPages,
    deletedPageIds,
    deletedFolderIds,
    refreshedPages,
    previewPayloads,
    [Symbol.dispose]() {
      vi.unstubAllGlobals();
      clearMemoryBankOptionsCache();
    },
  };
}

describe("ProjectHindsightMemorySettings", () => {
  it("toggles unified project memory binding on and off and hides custom pages when unbound", async () => {
    using env = stubHindsightFetch(
      makeStatus({
        bound: false,
        bankId: null,
        worktreeMapped: false,
        retainTags: [],
      }),
    );
    await using _screen = await render(<ProjectHindsightMemorySettings members={[makeMember()]} />);

    const toggle = page.getByRole("switch", { name: "启用统一项目记忆库" });
    await expect.element(toggle).toBeVisible();
    await expect.element(toggle).not.toBeChecked();
    await expect.element(page.getByText("自定义知识页")).not.toBeInTheDocument();

    await userEvent.click(toggle);
    await vi.waitFor(() => expect(env.bindPayloads).toHaveLength(1));
    await expect.element(toggle).toBeChecked();
    await expect.element(page.getByText("自定义知识页")).toBeVisible();
    await expect.element(page.getByText("暂无自定义知识页")).toBeVisible();

    await userEvent.click(toggle);
    await vi.waitFor(() => expect(env.unbindPayloads).toHaveLength(1));
    await expect.element(toggle).not.toBeChecked();
    await expect.element(page.getByText("自定义知识页")).not.toBeInTheDocument();
  });

  it("edits and saves the memory bank name", async () => {
    using env = stubHindsightFetch(makeStatus());
    await using _screen = await render(<ProjectHindsightMemorySettings members={[makeMember()]} />);

    const bankInput = page.getByRole("textbox").first();
    const saveButton = page.getByRole("button", { name: "保存" });

    await expect.element(bankInput).toHaveValue("coding-agent::suite");
    await expect.element(saveButton).toBeDisabled();

    await userEvent.clear(bankInput);
    await userEvent.fill(bankInput, "coding-agent::custom-suite");
    await expect.element(saveButton).toBeEnabled();

    await userEvent.click(saveButton);
    await vi.waitFor(() => expect(env.bindPayloads).toHaveLength(1));
    expect(env.bindPayloads[0]).toEqual({
      environmentId: LOCAL_ENV_ID,
      workspaceRoot: "/work/suite",
      bankId: "coding-agent::custom-suite",
      repoPaths: [],
    });
  });

  it("manages custom page tree: folders, nested page creation, collapse/expand, view, regenerate, edit, and delete", async () => {
    using env = stubHindsightFetch(makeStatus(), {
      pages: [
        {
          id: "kp-root-1",
          mentalModelId: "mm-root-1",
          name: "T3 开发约定",
          parentId: null,
          folderPath: "",
          sourceQuery: "总结 T3 开发约定",
          consultScenario: "涉及 t3code 改动",
          tags: [],
          isStale: true,
          lastRefreshedAt: "2026-12-04T10:30:00Z",
          lastRefreshFailedAt: null,
          refreshCron: "36 * * * *",
          body: "# T3 开发约定\n\n不要修改 apps/server。",
          markdown: "# T3 开发约定\n\n不要修改 apps/server。",
          maxTokens: 4096,
        },
      ],
    });

    await using _screen = await render(<ProjectHindsightMemorySettings members={[makeMember()]} />);

    await expect.element(page.getByText("T3 开发约定")).toBeVisible();
    await expect.element(page.getByText("已过期")).toBeVisible();

    // 1. Create a folder
    await userEvent.click(page.getByRole("button", { name: "新建文件夹" }));
    await expect.element(page.getByRole("dialog", { name: "新建文件夹" })).toBeVisible();
    await userEvent.fill(page.getByLabelText("文件夹名称"), "前端规范");
    await userEvent.click(page.getByRole("button", { name: "创建" }));
    await vi.waitFor(() => expect(env.createdFolders).toHaveLength(1));
    await expect.element(page.getByText("前端规范")).toBeVisible();

    // 2. Create a page inside the new folder
    await userEvent.click(page.getByRole("button", { name: "在 前端规范 下新建页面" }));
    await expect.element(page.getByRole("dialog", { name: "新建自定义知识页" })).toBeVisible();
    await userEvent.fill(page.getByLabelText("页面名称"), "弹窗规范");
    await userEvent.fill(page.getByLabelText("源查询"), "总结弹窗交互与 Esc 处理");
    await userEvent.fill(page.getByLabelText("自动查阅场景（选填）"), "涉及弹窗改动");
    await userEvent.click(page.getByRole("button", { name: "创建" }));
    await vi.waitFor(() => expect(env.createdPages).toHaveLength(1));
    expect(env.createdPages[0]).toMatchObject({
      name: "弹窗规范",
      parentId: "kf-11",
      sourceQuery: "总结弹窗交互与 Esc 处理",
      consultScenario: "涉及弹窗改动",
    });
    await expect.element(page.getByText("弹窗规范")).toBeVisible();

    // 3. Collapse and expand folder tree
    const folderToggle = page.getByRole("button", { name: /^前端规范/ });
    await userEvent.click(folderToggle);
    await expect.element(page.getByText("弹窗规范")).not.toBeInTheDocument();
    await userEvent.click(folderToggle);
    await expect.element(page.getByText("弹窗规范")).toBeVisible();

    // 4. View page detail, refresh dropdown menu (manual & full), download menu, dry-run, edit
    await userEvent.click(page.getByRole("button", { name: "查看 T3 开发约定" }));
    await expect.element(page.getByText("不要修改 apps/server。")).toBeVisible();

    // Refresh dropdown menu: 手动刷新 (mode: null) & 立即完整刷新 (mode: "full")
    await userEvent.click(page.getByRole("button", { name: "刷新", exact: true }));
    await userEvent.click(page.getByRole("menuitem", { name: /手动刷新/ }));
    await vi.waitFor(() => expect(env.refreshedPages).toHaveLength(1));
    expect(env.refreshedPages[0]).toMatchObject({ pageId: "kp-root-1", mode: null });

    await userEvent.click(page.getByRole("button", { name: "刷新", exact: true }));
    await userEvent.click(page.getByRole("menuitem", { name: /立即完整刷新/ }));
    await vi.waitFor(() => expect(env.refreshedPages).toHaveLength(2));
    expect(env.refreshedPages[1]).toMatchObject({ pageId: "kp-root-1", mode: "full" });

    // Download dropdown menu offers both Markdown & PDF
    await userEvent.click(page.getByRole("button", { name: "下载", exact: true }));
    await expect.element(page.getByRole("menuitem", { name: "下载 Markdown" })).toBeVisible();
    await expect.element(page.getByRole("menuitem", { name: "下载 PDF" })).toBeVisible();
    await userEvent.keyboard("{Escape}");

    // Dry-run rehearsal in view dialog calls preview with dryRunOnly: true and renders diff
    await userEvent.click(page.getByRole("button", { name: "试运行演练" }));
    await vi.waitFor(() => expect(env.previewPayloads).toHaveLength(1));
    expect(env.previewPayloads[0]).toMatchObject({
      pageId: "kp-root-1",
      dryRunOnly: true,
    });
    await vi.waitFor(() => {
      expect(document.querySelector('[data-custom-page-dry-run="true"]')).not.toBeNull();
      expect(document.querySelector('[data-custom-page-preview-diff="true"]')).not.toBeNull();
    });

    await userEvent.click(page.getByRole("button", { name: "编辑" }));
    await expect.element(page.getByRole("dialog", { name: "编辑自定义知识页" })).toBeVisible();
    const nameInput = page.getByLabelText("页面名称");
    await userEvent.clear(nameInput);
    await userEvent.fill(nameInput, "T3 工作台约定");
    await userEvent.click(page.getByRole("button", { name: "保存", exact: true }).last());
    await vi.waitFor(() => expect(env.updatedPages).toHaveLength(1));
    expect(env.updatedPages[0]).toMatchObject({ pageId: "kp-root-1", name: "T3 工作台约定" });

    // Close view dialog
    await userEvent.click(page.getByRole("button", { name: "关闭" }));

    // 5. Delete folder shows child count warning and deletes on confirm
    await userEvent.click(page.getByRole("button", { name: "删除文件夹 前端规范" }));
    await expect.element(page.getByText(/将一并删除其中 1 个子项/)).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "确认删除" }));
    await vi.waitFor(() => expect(env.deletedFolderIds).toEqual(["kf-11"]));
    await expect.element(page.getByText("前端规范")).not.toBeInTheDocument();

    // 6. Delete root page with 2-step confirm
    await userEvent.click(page.getByRole("button", { name: "删除 T3 工作台约定" }));
    await userEvent.click(page.getByRole("button", { name: "确认删除" }));
    await vi.waitFor(() => expect(env.deletedPageIds).toEqual(["kp-root-1"]));
    await expect.element(page.getByText("暂无自定义知识页")).toBeVisible();
  });

  it("shows external folder warning banner when external folders are present", async () => {
    using _env = stubHindsightFetch(
      makeStatus({
        hasExternalFolders: true,
        externalFolderPaths: ["/work/other/shared-lib"],
      }),
    );
    await using _screen = await render(
      <ProjectHindsightMemorySettings
        members={[makeMember([{ path: "/work/other/shared-lib", name: "shared-lib" }])]}
      />,
    );

    await expect
      .element(page.getByText("含项目外目录，worktree 对话可能无法自动命中此记忆库"))
      .toBeVisible();
  });

  it("displays capacity warning badges only at >=80% and critical banner with token usage in detail dialog", async () => {
    using _env = stubHindsightFetch(makeStatus({ bound: true, bankId: "主工作区" }), {
      pages: [
        {
          id: "kp-cap-normal",
          mentalModelId: "mm-cap-normal",
          name: "正常容量页",
          parentId: null,
          folderPath: "",
          sourceQuery: "normal",
          consultScenario: "",
          tags: [],
          isStale: false,
          lastRefreshedAt: "2026-12-04T10:00:00Z",
          lastRefreshFailedAt: null,
          refreshCron: "10 * * * *",
          documentTokens: 2048,
          maxTokens: 4096,
          capacityRatio: 0.5,
          capacityLevel: "normal",
          deltaOperationsSkippedCount: 0,
          body: "# 正常页\n\n内容未接近上限。",
          markdown: "# 正常页\n\n内容未接近上限。",
        },
        {
          id: "kp-cap-warning",
          mentalModelId: "mm-cap-warning",
          name: "预警容量页",
          parentId: null,
          folderPath: "",
          sourceQuery: "warning",
          consultScenario: "",
          tags: [],
          isStale: false,
          lastRefreshedAt: "2026-12-04T10:00:00Z",
          lastRefreshFailedAt: null,
          refreshCron: "20 * * * *",
          documentTokens: 3519,
          maxTokens: 4096,
          capacityRatio: 3519 / 4096,
          capacityLevel: "warning",
          deltaOperationsSkippedCount: 0,
          body: "# 预警页\n\n容量已达 86%。",
          markdown: "# 预警页\n\n容量已达 86%。",
        },
        {
          id: "kp-cap-critical",
          mentalModelId: "mm-cap-critical",
          name: "高危容量页",
          parentId: null,
          folderPath: "",
          sourceQuery: "critical",
          consultScenario: "",
          tags: [],
          isStale: false,
          lastRefreshedAt: "2026-12-04T10:00:00Z",
          lastRefreshFailedAt: null,
          refreshCron: "30 * * * *",
          documentTokens: 3932,
          maxTokens: 4096,
          capacityRatio: 3932 / 4096,
          capacityLevel: "critical",
          deltaOperationsSkippedCount: 1,
          body: "# 高危页\n\n容量已达 96%。",
          markdown: "# 高危页\n\n容量已达 96%。",
        },
      ],
    });

    await using _screen = await render(<ProjectHindsightMemorySettings members={[makeMember()]} />);

    await expect.element(page.getByText("正常容量页")).toBeVisible();
    // <80% renders no badge
    const normalRow = document.querySelector('[data-custom-page-id="kp-cap-normal"]');
    expect(normalRow?.querySelector("[data-page-capacity-badge]")).toBeNull();
    // 86% renders warning badge
    const warningRow = document.querySelector('[data-custom-page-id="kp-cap-warning"]');
    expect(
      warningRow?.querySelector('[data-page-capacity-badge="warning"]')?.textContent,
    ).toContain("容量 86%");
    // 96% renders critical badge
    const criticalRow = document.querySelector('[data-custom-page-id="kp-cap-critical"]');
    expect(
      criticalRow?.querySelector('[data-page-capacity-badge="critical"]')?.textContent,
    ).toContain("接近上限 96%");

    // Normal page view dialog shows real tokens without alert banner
    await userEvent.click(page.getByRole("button", { name: "查看 正常容量页" }));
    await expect.element(page.getByText("2,048 / 4,096 tokens")).toBeVisible();
    expect(document.querySelector("[data-page-capacity-alert]")).toBeNull();
    await userEvent.click(page.getByRole("button", { name: "关闭" }));

    // Critical page view dialog shows real tokens + alert banner with quick edit action
    await userEvent.click(page.getByRole("button", { name: "查看 高危容量页" }));
    await expect.element(page.getByText("3,932 / 4,096 tokens")).toBeVisible();
    const alertEl = document.querySelector('[data-page-capacity-alert="critical"]');
    expect(alertEl?.textContent).toContain("接近容量上限");
    expect(alertEl?.textContent).toContain("已跳过 1 条增量更新");

    const quickEditBtn = alertEl?.querySelector("button");
    expect(quickEditBtn).not.toBeNull();
    await userEvent.click(quickEditBtn!);
    await expect.element(page.getByRole("dialog", { name: "编辑自定义知识页" })).toBeVisible();
    // Opens advanced section automatically so max tokens input is immediately visible
    await expect.element(page.getByLabelText("最大令牌数")).toBeVisible();
  });

  it("tests search hit ranking above custom pages list and supports read-only preview in create and edit dialogs", async () => {
    using env = stubHindsightFetch(makeStatus({ bound: true, bankId: "主工作区" }), {
      folders: [{ id: "kf-fe", name: "前端", parentId: null }],
      pages: [
        {
          id: "kp-ui",
          mentalModelId: "mm-ui",
          name: "页面与交互实现规范",
          parentId: null,
          folderPath: "",
          sourceQuery: "整理弹窗与表单规范",
          consultScenario: "涉及弹窗改动",
          tags: [],
          isStale: false,
          lastRefreshedAt: "2026-12-04T10:00:00Z",
          lastRefreshFailedAt: null,
          refreshCron: "15 * * * *",
          documentTokens: 2048,
          maxTokens: 4096,
          capacityRatio: 0.5,
          capacityLevel: "normal",
          deltaOperationsSkippedCount: 0,
          body: "# 旧内容\n\n旧规则",
          markdown: "# 旧内容\n\n旧规则",
        },
        {
          id: "kp-modal",
          mentalModelId: "mm-modal",
          name: "弹窗焦点约定",
          parentId: "kf-fe",
          folderPath: "前端",
          sourceQuery: "整理 Esc 叠层焦点规范",
          consultScenario: "",
          tags: [],
          isStale: false,
          lastRefreshedAt: "2026-12-04T10:00:00Z",
          lastRefreshFailedAt: null,
          refreshCron: "20 * * * *",
          documentTokens: 1200,
          maxTokens: 4096,
          capacityRatio: 1200 / 4096,
          capacityLevel: "normal",
          deltaOperationsSkippedCount: 0,
          body: "# 弹窗焦点约定",
          markdown: "# 弹窗焦点约定",
        },
      ],
    });

    await using _screen = await render(<ProjectHindsightMemorySettings members={[makeMember()]} />);
    await expect.element(page.getByText("页面与交互实现规范")).toBeVisible();
    // Folders default to collapsed on initial load; child pages stay hidden until expanded
    const feFolderToggle = page.getByRole("button", { name: /^前端/ });
    await expect.element(feFolderToggle).toHaveAttribute("aria-expanded", "false");
    await expect.element(page.getByText("弹窗焦点约定")).not.toBeInTheDocument();
    await userEvent.click(feFolderToggle);
    await expect.element(feFolderToggle).toHaveAttribute("aria-expanded", "true");
    await expect.element(page.getByText("弹窗焦点约定")).toBeVisible();
    await userEvent.click(feFolderToggle);
    await expect.element(feFolderToggle).toHaveAttribute("aria-expanded", "false");
    await expect.element(page.getByText("弹窗焦点约定")).not.toBeInTheDocument();
    // Normal state has zero search result panel noise
    expect(document.querySelector('[data-custom-pages-search-results="true"]')).toBeNull();

    // 1. Hit-test search shows ranked hits (#1, #2) and clears cleanly
    const searchInput = page.getByLabelText("测试命中查询");
    await userEvent.fill(searchInput, "弹窗 Esc 关闭交互");
    await userEvent.click(page.getByRole("button", { name: "测试", exact: true }));
    await expect.element(page.getByText("#1")).toBeVisible();
    await expect.element(page.getByText("#2")).toBeVisible();

    // Empty hit query shows no-hit message
    await userEvent.clear(searchInput);
    expect(document.querySelector('[data-custom-pages-search-results="true"]')).toBeNull();
    await userEvent.fill(searchInput, "无命中测试");
    await userEvent.click(page.getByRole("button", { name: "测试", exact: true }));
    await expect.element(page.getByText("未命中任何自定义知识页")).toBeVisible();

    // Clearing via clear button hides panel immediately
    await userEvent.click(page.getByRole("button", { name: "清空测试命中" }));
    expect(document.querySelector('[data-custom-pages-search-results="true"]')).toBeNull();

    // 2. Create dialog preview shows Markdown + 3 health badges without creating page
    await userEvent.click(page.getByRole("button", { name: "新建页面" }).first());
    await expect.element(page.getByRole("dialog", { name: "新建自定义知识页" })).toBeVisible();
    await userEvent.fill(page.getByLabelText("页面名称"), "样式草稿");
    await userEvent.fill(page.getByLabelText("源查询"), "整理前端弹窗样式");
    await userEvent.click(page.getByRole("button", { name: "预览", exact: true }));
    await expect.element(page.getByText("自动试生成的规范摘要。")).toBeVisible();
    expect(document.querySelector('[data-preview-badge="based-on"]')?.textContent).toContain(
      "支撑 2 条记忆",
    );
    expect(document.querySelector('[data-preview-badge="capacity"]')?.textContent).toContain(
      "首版容量 39%",
    );
    expect(document.querySelector('[data-preview-badge="overlap"]')?.textContent).toContain(
      "页面与交互实现规范",
    );
    expect(env.createdPages).toHaveLength(0);
    await userEvent.click(page.getByRole("button", { name: "取消", exact: true }));

    // 3. Edit dialog preview shows red/green diff + candidate capacity without mutating page
    await userEvent.click(page.getByRole("button", { name: "查看 页面与交互实现规范" }));
    await userEvent.click(page.getByRole("button", { name: "编辑", exact: true }));
    await expect.element(page.getByRole("dialog", { name: "编辑自定义知识页" })).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "预览", exact: true }));
    await vi.waitFor(() => {
      expect(document.querySelector('[data-custom-page-preview-diff="true"]')).not.toBeNull();
    });
    const diffText = document.querySelector('[data-custom-page-preview-diff="true"]')?.textContent;
    expect(diffText).toContain("-旧规则");
    expect(diffText).toContain("+新规则");
    expect(document.querySelector('[data-preview-badge="capacity"]')?.textContent).toContain(
      "候选容量 86%",
    );
    expect(env.updatedPages).toHaveLength(0);
  });

  it("configures 2-tab page form options (schedule mode, cron preview, rewrite mode, searchable tags & excluded models) and submits full trigger payload", async () => {
    using env = stubHindsightFetch(makeStatus({ bound: true, bankId: "主工作区" }), { pages: [] });
    await using _screen = await render(<ProjectHindsightMemorySettings members={[makeMember()]} />);

    await userEvent.click(page.getByRole("button", { name: "新建页面" }).first());
    await expect.element(page.getByRole("dialog", { name: "新建自定义知识页" })).toBeVisible();

    // Tab 1: 概览
    await userEvent.fill(page.getByLabelText("页面名称"), "全量选项验证页");
    await userEvent.fill(page.getByLabelText("源查询"), "整理全部触发器选项");
    await userEvent.click(page.getByRole("button", { name: "2048", exact: true }));

    // Switch to Tab 2: 选项
    await userEvent.click(page.getByRole("tab", { name: "选项" }));
    // Schedule mode: 按计划 -> click 每天 03:00 preset -> sees UTC description & next run
    await userEvent.click(page.getByRole("button", { name: /按计划/ }));
    await userEvent.click(page.getByRole("button", { name: "每天 03:00" }));
    await expect.element(page.getByText(/每天 03:00（UTC）/)).toBeVisible();
    await expect.element(page.getByText(/下次：/).first()).toBeVisible();

    // Rewrite mode: 完全重写
    await userEvent.click(page.getByRole("button", { name: /完全重写/ }));
    // Scheduled full refresh is enabled by default in create mode with Sunday 03:00 UTC
    await expect
      .element(page.getByRole("switch", { name: "定时完整刷新" }))
      .toHaveAttribute("aria-checked", "true");
    await expect.element(page.getByLabelText("定时完整刷新 Cron 表达式")).toHaveValue("0 3 * * 0");
    await expect.element(page.getByText("每周日 03:00（UTC）")).toBeVisible();

    // Tags SearchableMultiSelect: pick existing tag "ops" and add custom tag "release"
    const tagInput = page.getByLabelText("页面标签");
    await userEvent.click(tagInput);
    await expect.element(page.getByRole("option", { name: /ops/ })).toBeVisible();
    await userEvent.click(page.getByRole("option", { name: /ops/ }));
    await userEvent.fill(tagInput, "release");
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByRole("button", { name: "移除 ops" })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "移除 release" })).toBeVisible();

    // Select tagsMatch = all_strict
    await userEvent.selectOptions(page.getByLabelText("标签匹配"), "all_strict");

    // Expand 高级选项 and select an excluded mental model, then verify excludeMentalModels disables it
    await userEvent.click(page.getByRole("button", { name: "高级选项" }));
    const excludeModelsInput = page.getByLabelText("排除心智模型");
    await userEvent.click(excludeModelsInput);
    await expect.element(page.getByRole("option", { name: /上线约定/ })).toBeVisible();
    await userEvent.click(page.getByRole("option", { name: /上线约定/ }));
    await expect.element(page.getByRole("button", { name: "移除 上线约定" })).toBeVisible();

    await userEvent.click(page.getByRole("switch", { name: "保留刷新轨迹" }));

    // Submit create form and verify full payload
    await userEvent.click(page.getByRole("button", { name: "创建", exact: true }));
    await vi.waitFor(() => expect(env.createdPages).toHaveLength(1));
    expect(env.createdPages[0]).toMatchObject({
      name: "全量选项验证页",
      maxTokens: 2048,
      tags: ["ops", "release"],
      trigger: {
        mode: "full",
        refreshAfterConsolidation: false,
        refreshCron: "0 3 * * *",
        fullRefreshCron: "0 3 * * 0",
        tagsMatch: "all_strict",
        excludeMentalModels: false,
        excludeMentalModelIds: ["mm-guide-1"],
        keepTrace: true,
      },
    });
  });

  it("creates, displays, edits, and clears folder consultScenario in folder modal and tree row", async () => {
    using env = stubHindsightFetch(makeStatus({ bound: true, bankId: "主工作区" }), {
      folders: [
        {
          id: "kf-existing",
          name: "已有目录",
          parentId: null,
          consultScenario: "",
        },
      ],
    });

    await using _screen = await render(<ProjectHindsightMemorySettings members={[makeMember()]} />);
    await expect.element(page.getByText("已有目录")).toBeVisible();

    // Folder without scenario renders no scenario badge
    const existingRow = document.querySelector('[data-custom-folder-id="kf-existing"]');
    expect(existingRow?.querySelector("[data-folder-consult-scenario]")).toBeNull();

    // 1. Create folder with optional consultScenario
    await userEvent.click(page.getByRole("button", { name: "新建文件夹" }));
    await expect.element(page.getByRole("dialog", { name: "新建文件夹" })).toBeVisible();
    await userEvent.fill(page.getByLabelText("文件夹名称"), "工具");
    const createScenarioInput = page.getByLabelText("自动查阅场景（选填）");
    await expect.element(createScenarioInput).toHaveValue("");
    await userEvent.fill(createScenarioInput, "  涉及本机 CLI、视频或 MCP 工具  ");
    await userEvent.click(page.getByRole("button", { name: "创建" }));

    await vi.waitFor(() => expect(env.createdFolders).toHaveLength(1));
    expect(env.createdFolders[0]).toMatchObject({
      name: "工具",
      parentId: null,
      consultScenario: "涉及本机 CLI、视频或 MCP 工具",
    });

    await expect.element(page.getByText("工具", { exact: true })).toBeVisible();
    const createdRow = document.querySelector('[data-custom-folder-id="kf-11"]');
    const badge = createdRow?.querySelector('[data-folder-consult-scenario="true"]');
    expect(badge?.textContent).toBe("涉及本机 CLI、视频或 MCP 工具");

    // 2. Edit folder: verify scenario pre-fill, update text, and confirm echo
    await userEvent.click(page.getByRole("button", { name: "编辑文件夹 工具" }));
    await expect.element(page.getByRole("dialog", { name: "编辑文件夹" })).toBeVisible();
    const editScenarioInput = page.getByLabelText("自动查阅场景（选填）");
    await expect.element(editScenarioInput).toHaveValue("涉及本机 CLI、视频或 MCP 工具");
    await userEvent.clear(editScenarioInput);
    await userEvent.fill(editScenarioInput, "涉及本机 CLI 与运维脚本");
    await userEvent.click(page.getByRole("button", { name: "保存", exact: true }).last());

    await vi.waitFor(() => expect(env.updatedFolders).toHaveLength(1));
    expect(env.updatedFolders[0]).toMatchObject({
      folderId: "kf-11",
      name: "工具",
      parentId: null,
      consultScenario: "涉及本机 CLI 与运维脚本",
    });
    await vi.waitFor(() => {
      const updatedBadge = document
        .querySelector('[data-custom-folder-id="kf-11"]')
        ?.querySelector('[data-folder-consult-scenario="true"]');
      expect(updatedBadge?.textContent).toBe("涉及本机 CLI 与运维脚本");
    });

    // 3. Clear folder consultScenario -> sends empty string and hides badge
    await userEvent.click(page.getByRole("button", { name: "编辑文件夹 工具" }));
    const clearScenarioInput = page.getByLabelText("自动查阅场景（选填）");
    await expect.element(clearScenarioInput).toHaveValue("涉及本机 CLI 与运维脚本");
    await userEvent.clear(clearScenarioInput);
    await userEvent.click(page.getByRole("button", { name: "保存", exact: true }).last());

    await vi.waitFor(() => expect(env.updatedFolders).toHaveLength(2));
    expect(env.updatedFolders[1]).toMatchObject({
      folderId: "kf-11",
      consultScenario: "",
    });
    await vi.waitFor(() => {
      const clearedRow = document.querySelector('[data-custom-folder-id="kf-11"]');
      expect(clearedRow?.querySelector('[data-folder-consult-scenario="true"]')).toBeNull();
    });
  });

  it("defaults scheduled full refresh ON (0 3 * * 0) in create mode, supports opt-out, and keeps edit mode faithful to existing trigger", async () => {
    using env = stubHindsightFetch(makeStatus({ bound: true, bankId: "主工作区" }), {
      pages: [
        {
          id: "kp-disabled-full",
          mentalModelId: "mm-disabled-full",
          name: "关闭完整刷新旧页",
          parentId: null,
          folderPath: "",
          sourceQuery: "已有页面查询",
          consultScenario: "",
          tags: [],
          isStale: false,
          lastRefreshedAt: "2026-12-04T10:00:00Z",
          lastRefreshFailedAt: null,
          refreshCron: "15 * * * *",
          trigger: {
            mode: "delta",
            refreshAfterConsolidation: false,
            refreshCron: "15 * * * *",
            fullRefreshCron: null,
            factTypes: ["world", "experience", "observation"],
            tagsMatch: "all",
          },
          maxTokens: 4096,
          body: "# 旧页正文",
          markdown: "# 旧页正文",
        },
        {
          id: "kp-enabled-full",
          mentalModelId: "mm-enabled-full",
          name: "开启完整刷新旧页",
          parentId: null,
          folderPath: "",
          sourceQuery: "已开启完整刷新页面查询",
          consultScenario: "",
          tags: [],
          isStale: false,
          lastRefreshedAt: "2026-12-04T10:00:00Z",
          lastRefreshFailedAt: null,
          refreshCron: "20 * * * *",
          trigger: {
            mode: "delta",
            refreshAfterConsolidation: false,
            refreshCron: "20 * * * *",
            fullRefreshCron: "0 3 * * 0",
            factTypes: ["world", "experience", "observation"],
            tagsMatch: "all",
          },
          maxTokens: 4096,
          body: "# 开启页正文",
          markdown: "# 开启页正文",
        },
      ],
    });

    await using _screen = await render(<ProjectHindsightMemorySettings members={[makeMember()]} />);
    await expect.element(page.getByText("关闭完整刷新旧页")).toBeVisible();

    // 1. Create without visiting Options tab -> omits trigger so Sidecar applies default full_refresh_cron
    await userEvent.click(page.getByRole("button", { name: "新建页面" }).first());
    await expect.element(page.getByRole("dialog", { name: "新建自定义知识页" })).toBeVisible();
    await userEvent.fill(page.getByLabelText("页面名称"), "直创默认页");
    await userEvent.fill(page.getByLabelText("源查询"), "整理默认刷新行为");
    await userEvent.click(page.getByRole("button", { name: "创建", exact: true }));
    await vi.waitFor(() => expect(env.createdPages).toHaveLength(1));
    expect(env.createdPages[0]?.trigger).toBeUndefined();

    // 2. Create opening Options tab -> Switch is ON with "0 3 * * 0" + UTC preview; changing another option submits fullRefreshCron: "0 3 * * 0"
    await userEvent.click(page.getByRole("button", { name: "新建页面" }).first());
    await expect.element(page.getByRole("dialog", { name: "新建自定义知识页" })).toBeVisible();
    await userEvent.fill(page.getByLabelText("页面名称"), "改其他选项页");
    await userEvent.fill(page.getByLabelText("源查询"), "验证保留默认完整刷新");
    await userEvent.click(page.getByRole("tab", { name: "选项" }));
    await expect
      .element(page.getByRole("switch", { name: "定时完整刷新" }))
      .toHaveAttribute("aria-checked", "true");
    await expect.element(page.getByLabelText("定时完整刷新 Cron 表达式")).toHaveValue("0 3 * * 0");
    await expect.element(page.getByText("每周日 03:00（UTC）")).toBeVisible();
    await expect.element(page.getByText(/下次：/)).toBeVisible();

    await userEvent.selectOptions(page.getByLabelText("标签匹配"), "any");
    await userEvent.click(page.getByRole("button", { name: "创建", exact: true }));
    await vi.waitFor(() => expect(env.createdPages).toHaveLength(2));
    expect(env.createdPages[1]).toMatchObject({
      name: "改其他选项页",
      trigger: {
        fullRefreshCron: "0 3 * * 0",
        tagsMatch: "any",
      },
    });

    // 3. Create toggling "定时完整刷新" OFF -> submits fullRefreshCron: null
    await userEvent.click(page.getByRole("button", { name: "新建页面" }).first());
    await expect.element(page.getByRole("dialog", { name: "新建自定义知识页" })).toBeVisible();
    await userEvent.fill(page.getByLabelText("页面名称"), "手动关闭完整刷新页");
    await userEvent.fill(page.getByLabelText("源查询"), "验证可主动关闭");
    await userEvent.click(page.getByRole("tab", { name: "选项" }));
    await userEvent.click(page.getByRole("switch", { name: "定时完整刷新" }));
    await expect
      .element(page.getByRole("switch", { name: "定时完整刷新" }))
      .toHaveAttribute("aria-checked", "false");
    expect(document.querySelector("#custom-page-full-refresh-cron")).toBeNull();
    await userEvent.click(page.getByRole("button", { name: "创建", exact: true }));
    await vi.waitFor(() => expect(env.createdPages).toHaveLength(3));
    expect(env.createdPages[2]).toMatchObject({
      name: "手动关闭完整刷新页",
      trigger: {
        fullRefreshCron: null,
      },
    });

    // 4. Edit existing page with fullRefreshCron: null -> Switch stays OFF and saving another option keeps null
    await userEvent.click(page.getByRole("button", { name: "查看 关闭完整刷新旧页" }));
    await userEvent.click(page.getByRole("button", { name: "编辑", exact: true }));
    await expect.element(page.getByRole("dialog", { name: "编辑自定义知识页" })).toBeVisible();
    await userEvent.click(page.getByRole("tab", { name: "选项" }));
    await expect
      .element(page.getByRole("switch", { name: "定时完整刷新" }))
      .toHaveAttribute("aria-checked", "false");
    expect(document.querySelector("#custom-page-full-refresh-cron")).toBeNull();
    await userEvent.selectOptions(page.getByLabelText("标签匹配"), "any");
    await userEvent.click(
      page
        .getByRole("dialog", { name: "编辑自定义知识页" })
        .getByRole("button", { name: "保存", exact: true }),
    );
    await vi.waitFor(() => expect(env.updatedPages).toHaveLength(1));
    expect(env.updatedPages[0]).toMatchObject({
      pageId: "kp-disabled-full",
      trigger: {
        fullRefreshCron: null,
        tagsMatch: "any",
      },
    });
    await userEvent.click(page.getByRole("button", { name: "关闭" }));

    // 5. Edit existing page with fullRefreshCron: "0 3 * * 0" -> Switch is ON with "0 3 * * 0"
    await userEvent.click(page.getByRole("button", { name: "查看 开启完整刷新旧页" }));
    await userEvent.click(page.getByRole("button", { name: "编辑", exact: true }));
    await expect.element(page.getByRole("dialog", { name: "编辑自定义知识页" })).toBeVisible();
    await userEvent.click(page.getByRole("tab", { name: "选项" }));
    await expect
      .element(page.getByRole("switch", { name: "定时完整刷新" }))
      .toHaveAttribute("aria-checked", "true");
    await expect.element(page.getByLabelText("定时完整刷新 Cron 表达式")).toHaveValue("0 3 * * 0");
  });
});
