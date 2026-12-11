import "~/index.css";
import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import ChatMarkdown from "../../components/ChatMarkdown";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";

const LOCAL_ENV_ID = EnvironmentId.make("env-local");
const REMOTE_ENV_ID = EnvironmentId.make("env-remote");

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

vi.mock(import("../../state/server"), async (importOriginal) => {
  const actual = await importOriginal();
  const { Atom } = await import("effect/reactivity");
  const noConfig = Atom.make(null);
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      configValueAtom: (() => noConfig) as never,
    },
  };
});

vi.mock(import("../../state/session"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentScope: () => true,
  readEnvironmentScope: () => true,
}));

vi.mock(import("../../remoteOpen"), async (importOriginal) => ({
  ...(await importOriginal()),
  useRemoteOpenResolution: () => ({ state: { mode: "local-exec" }, isResolved: true }) as never,
}));

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("MarkdownHindsightPageDraftLink", () => {
  it("opens create/edit draft dialogs with preloaded previews, creates folder + page + marks applied, and opens page view dialog", async () => {
    const callOrder: string[] = [];
    const createdFolders: Array<Record<string, unknown>> = [];
    const createdPages: Array<Record<string, unknown>> = [];
    const updatedPages: Array<Record<string, unknown>> = [];
    const appliedDrafts: Array<Record<string, unknown>> = [];

    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const urlStr =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const url = new URL(urlStr, "http://127.0.0.1");
      const method = init?.method ?? "GET";
      const payload =
        typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};

      if (url.pathname === "/api/workbench/hindsight/project/page-draft" && method === "GET") {
        const draftId = url.searchParams.get("draftId");
        if (draftId === "draft-20261204-video") {
          return jsonResponse({
            bankId: "主工作区",
            workspaceRoot: "/work/suite",
            folderOptions: [{ id: "kf-ops", label: "运维目录" }],
            currentPage: null,
            draft: {
              id: "draft-20261204-video",
              mode: "create",
              bankId: "主工作区",
              workspaceRoot: "/work/suite",
              pageId: null,
              mentalModelId: null,
              name: "视频提取与本地转写",
              parentId: null,
              newFolderName: "工具目录",
              sourceQuery: "总结视频提取与本地转写流程",
              consultScenario: "涉及视频下载与转写",
              tags: ["video", "asr"],
              maxTokens: 4096,
              trigger: null,
              preview: {
                mode: "create-preview",
                bankId: "主工作区",
                candidateContent: "## 视频提取规范\n\n默认使用 ydt 进行下载与本地转写。",
                basedOnCount: 5,
                documentTokens: 1600,
                maxTokens: 4096,
                capacityRatio: 1600 / 4096,
                capacityLevel: "normal",
                overlappingPages: [
                  { pageId: "kp-tools", name: "本机工具清单", folderPath: "", score: 0.74 },
                ],
                warnings: [],
              },
              createdAt: "2026-12-04T12:00:00Z",
              appliedAt: null,
              appliedPageId: null,
              summary: null,
            },
          });
        }
        if (draftId === "draft-20261204-tools") {
          return jsonResponse({
            bankId: "主工作区",
            workspaceRoot: "/work/suite",
            folderOptions: [{ id: "kf-ops", label: "运维目录" }],
            currentPage: {
              id: "kp-tools",
              mentalModelId: "mm-tools",
              name: "本机工具清单与运维经验",
              parentId: "kf-ops",
              folderPath: "运维目录",
              sourceQuery: "旧源查询",
              consultScenario: "旧场景",
              tags: ["ops"],
              maxTokens: 4096,
              lastRefreshedAt: "2026-12-04T10:00:00Z",
            },
            draft: {
              id: "draft-20261204-tools",
              mode: "edit",
              bankId: "主工作区",
              workspaceRoot: "/work/suite",
              pageId: "kp-tools",
              mentalModelId: "mm-tools",
              name: "本机工具清单与运维经验",
              parentId: "kf-ops",
              newFolderName: null,
              sourceQuery: "更新后的本机工具与运维经验查询",
              consultScenario: "涉及本机工具选型与补丁",
              tags: ["ops", "tools"],
              maxTokens: 4096,
              trigger: null,
              preview: {
                mode: "edit-diff",
                bankId: "主工作区",
                currentContent: "# 工具清单\n\n旧工具：foo",
                candidateContent: "# 工具清单\n\n新工具：bar",
                diff: "@@ -1,3 +1,3 @@\n # 工具清单\n \n-旧工具：foo\n+新工具：bar",
                basedOnCount: 6,
                documentTokens: 3500,
                maxTokens: 4096,
                capacityRatio: 3500 / 4096,
                capacityLevel: "warning",
                warnings: ["候选容量偏高"],
              },
              createdAt: "2026-12-04T12:05:00Z",
              appliedAt: null,
              appliedPageId: null,
              summary: null,
            },
          });
        }
      }

      if (url.pathname === "/api/workbench/hindsight/project/folders" && method === "POST") {
        callOrder.push("create-folder");
        createdFolders.push(payload);
        return jsonResponse({
          folder: {
            kind: "folder",
            id: "kf-new-tools",
            name: String(payload.name ?? ""),
            parentId: null,
            folderPath: String(payload.name ?? ""),
            timestamp: "2026-12-04T12:10:00Z",
            children: [],
          },
        });
      }

      if (url.pathname === "/api/workbench/hindsight/project/pages" && method === "POST") {
        callOrder.push("create-page");
        createdPages.push(payload);
        return jsonResponse({
          page: {
            id: "kp-video-created",
            mentalModelId: "mm-video-created",
            name: String(payload.name ?? ""),
            parentId: typeof payload.parentId === "string" ? payload.parentId : null,
            folderPath: "工具目录",
            sourceQuery: String(payload.sourceQuery ?? ""),
            consultScenario: String(payload.consultScenario ?? ""),
            tags: Array.isArray(payload.tags) ? payload.tags : [],
            isStale: false,
            lastRefreshedAt: null,
            lastRefreshFailedAt: null,
            refreshCron: "15 * * * *",
            maxTokens: Number(payload.maxTokens ?? 4096),
          },
          operationId: "op-1",
        });
      }

      if (url.pathname === "/api/workbench/hindsight/project/pages" && method === "PATCH") {
        callOrder.push("update-page");
        updatedPages.push(payload);
        return jsonResponse({ page: { id: "kp-tools", name: String(payload.name ?? "") } });
      }

      if (
        url.pathname === "/api/workbench/hindsight/project/page-draft/apply" &&
        method === "POST"
      ) {
        callOrder.push("apply-draft");
        appliedDrafts.push(payload);
        return jsonResponse({
          draft: {
            id: String(payload.draftId ?? ""),
            appliedAt: "2026-12-04T12:10:01Z",
            appliedPageId: typeof payload.pageId === "string" ? payload.pageId : null,
          },
        });
      }

      if (url.pathname === "/api/workbench/hindsight/project/pages" && method === "GET") {
        return jsonResponse({
          bankId: "主工作区",
          tree: [],
          pages: [],
        });
      }

      if (url.pathname === "/api/workbench/hindsight/project/page" && method === "GET") {
        return jsonResponse({
          bankId: "主工作区",
          id: "kp-tools",
          mentalModelId: "mm-tools",
          name: "本机工具清单与运维经验",
          parentId: null,
          folderPath: "",
          sourceQuery: "整理本机工具清单",
          consultScenario: "涉及本机工具选型",
          tags: ["ops"],
          isStale: false,
          lastRefreshedAt: "2026-12-04T10:00:00Z",
          lastRefreshFailedAt: null,
          refreshCron: "15 * * * *",
          documentTokens: 1200,
          maxTokens: 4096,
          capacityRatio: 1200 / 4096,
          capacityLevel: "normal",
          deltaOperationsSkippedCount: 0,
          body: "## 已落盘正文\n\n这里是既有知识页的详细内容。",
          markdown: "## 已落盘正文\n\n这里是既有知识页的详细内容。",
          createdAt: "2026-12-01T00:00:00Z",
          lastFullRefreshedAt: "2026-12-04T10:00:00Z",
        });
      }

      return jsonResponse({ error: { code: "not_found", message: "Not found" } }, 404);
    });

    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock);
    try {
      const markdown = [
        "请确认以下草稿：",
        "- [预览并新建：视频提取与本地转写](t3-hindsight-draft://draft-20261204-video)",
        "- [预览并修改：本机工具清单与运维经验](t3-hindsight-draft://draft-20261204-tools)",
        `- 直达查看：[本机工具清单与运维经验](t3-hindsight-page://${encodeURIComponent("主工作区")}/kp-tools)`,
      ].join("\n");

      await using _screen = await render(
        <ChatMarkdown text={markdown} cwd="/work/suite" environmentId={LOCAL_ENV_ID} />,
      );

      // 1. Click create draft chip -> dialog opens with prefilled fields, newFolderName option, and preloaded create-preview
      await userEvent.click(page.getByRole("button", { name: "预览并新建：视频提取与本地转写" }));
      await expect.element(page.getByRole("dialog", { name: "新建自定义知识页" })).toBeVisible();
      await expect.element(page.getByLabelText("页面名称")).toHaveValue("视频提取与本地转写");
      await expect.element(page.getByLabelText("源查询")).toHaveValue("总结视频提取与本地转写流程");

      const folderSelect = document.querySelector<HTMLSelectElement>("#custom-page-folder");
      expect(folderSelect).not.toBeNull();
      expect(folderSelect?.value).toBe("__create_folder__");
      expect(folderSelect?.selectedOptions[0]?.textContent).toContain("新建文件夹：工具目录");

      // Preview markdown & 3 health badges are already visible without clicking "预览"
      await expect.element(page.getByText("默认使用 ydt 进行下载与本地转写。")).toBeVisible();
      expect(document.querySelector('[data-preview-badge="based-on"]')?.textContent).toContain(
        "支撑 5 条记忆",
      );
      expect(document.querySelector('[data-preview-badge="capacity"]')?.textContent).toContain(
        "首版容量 39%",
      );
      expect(document.querySelector('[data-preview-badge="overlap"]')?.textContent).toContain(
        "本机工具清单",
      );

      // Manually edit sourceQuery and submit -> creates folder first, then page, then marks draft applied
      await userEvent.clear(page.getByLabelText("源查询"));
      await userEvent.fill(page.getByLabelText("源查询"), "手动微调后的视频提取与转写流程");
      await userEvent.click(page.getByRole("button", { name: "创建", exact: true }));

      await vi.waitFor(() => {
        expect(document.querySelector('[data-custom-page-dialog="create"]')).toBeNull();
      });

      expect(callOrder).toEqual(["create-folder", "create-page", "apply-draft"]);
      expect(createdFolders).toHaveLength(1);
      expect(createdFolders[0]?.name).toBe("工具目录");
      expect(createdPages).toHaveLength(1);
      expect(createdPages[0]?.parentId).toBe("kf-new-tools");
      expect(createdPages[0]?.sourceQuery).toBe("手动微调后的视频提取与转写流程");
      expect(appliedDrafts).toHaveLength(1);
      expect(appliedDrafts[0]).toMatchObject({
        environmentId: LOCAL_ENV_ID,
        draftId: "draft-20261204-video",
        pageId: "kp-video-created",
      });

      // Chip now shows "已应用" badge
      const createChip = document.querySelector(
        '[data-hindsight-draft-link="draft-20261204-video"]',
      );
      expect(createChip?.getAttribute("data-draft-applied")).toBe("true");
      expect(createChip?.textContent).toContain("已应用");

      // 2. Click edit draft chip -> opens edit dialog with preloaded red/green diff; cancelling triggers no mutations
      await userEvent.click(
        page.getByRole("button", { name: "预览并修改：本机工具清单与运维经验" }),
      );
      await expect.element(page.getByRole("dialog", { name: "编辑自定义知识页" })).toBeVisible();
      const diffEl = document.querySelector('[data-custom-page-preview-diff="true"]');
      expect(diffEl).not.toBeNull();
      expect(diffEl?.textContent).toContain("-旧工具：foo");
      expect(diffEl?.textContent).toContain("+新工具：bar");
      expect(document.querySelector('[data-preview-badge="capacity"]')?.textContent).toContain(
        "候选容量 85%",
      );

      await userEvent.click(page.getByRole("button", { name: "取消", exact: true }));
      await vi.waitFor(() => {
        expect(document.querySelector('[data-custom-page-dialog="edit"]')).toBeNull();
      });
      expect(updatedPages).toHaveLength(0);
      expect(appliedDrafts).toHaveLength(1);

      // 3. Click page link chip -> opens ProjectCustomPageViewDialog showing page markdown body
      await userEvent.click(page.getByRole("button", { name: "本机工具清单与运维经验" }));
      await expect.element(page.getByText("这里是既有知识页的详细内容。")).toBeVisible();
      await userEvent.click(page.getByRole("button", { name: "关闭" }));
      await vi.waitFor(() => {
        expect(document.querySelector('[data-custom-page-dialog="view"]')).toBeNull();
      });
    } finally {
      spy.mockRestore();
    }
  });

  it("degrades safely to a disabled chip when environment is not the local workbench", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock);
    try {
      await using _screen = await render(
        <ChatMarkdown
          text="[远端草稿](t3-hindsight-draft://draft-remote-01)"
          cwd="/remote/repo"
          environmentId={REMOTE_ENV_ID}
        />,
      );
      const chip = document.querySelector('[data-hindsight-draft-link="draft-remote-01"]');
      expect(chip).not.toBeNull();
      expect(chip?.getAttribute("aria-disabled")).toBe("true");
      expect(chip?.tagName).toBe("SPAN");
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it("prefills merged trigger options from currentPage and draft.trigger, submitting trigger only when draft overrides it", async () => {
    const updatedPages: Array<Record<string, unknown>> = [];

    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const urlStr =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const url = new URL(urlStr, "http://127.0.0.1");
      const method = init?.method ?? "GET";
      const payload =
        typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};

      if (url.pathname === "/api/workbench/memory/bank-options" && method === "GET") {
        return jsonResponse({ bankId: "主工作区", tags: [], mentalModels: [] });
      }

      if (url.pathname === "/api/workbench/hindsight/project/page-draft" && method === "GET") {
        const draftId = url.searchParams.get("draftId");
        const baseCurrentPage = {
          id: "kp-loc",
          mentalModelId: "mm-loc",
          name: "用户所在地与偏好",
          parentId: null,
          folderPath: "",
          sourceQuery: "总结用户所在地与偏好",
          consultScenario: "涉及所在地与时区",
          tags: ["profile"],
          maxTokens: 4096,
          trigger: {
            mode: "delta",
            refreshAfterConsolidation: false,
            refreshCron: "0 3 * * *",
            factTypes: ["world", "observation"],
            tagsMatch: "all_strict",
            excludeMentalModels: true,
          },
          lastRefreshedAt: "2026-12-04T10:00:00Z",
        };
        if (draftId === "draft-trigger-override") {
          return jsonResponse({
            bankId: "主工作区",
            workspaceRoot: "/work/suite",
            folderOptions: [],
            currentPage: baseCurrentPage,
            draft: {
              id: "draft-trigger-override",
              mode: "edit",
              bankId: "主工作区",
              workspaceRoot: "/work/suite",
              pageId: "kp-loc",
              mentalModelId: "mm-loc",
              name: "用户所在地与偏好",
              parentId: null,
              newFolderName: null,
              sourceQuery: "总结用户所在地与偏好（更新）",
              consultScenario: "涉及所在地与时区",
              tags: ["profile"],
              maxTokens: 4096,
              trigger: { tagsMatch: "all" },
              preview: null,
              createdAt: "2026-12-04T12:00:00Z",
              appliedAt: null,
              appliedPageId: null,
              summary: null,
            },
          });
        }
        if (draftId === "draft-trigger-inherit") {
          return jsonResponse({
            bankId: "主工作区",
            workspaceRoot: "/work/suite",
            folderOptions: [],
            currentPage: baseCurrentPage,
            draft: {
              id: "draft-trigger-inherit",
              mode: "edit",
              bankId: "主工作区",
              workspaceRoot: "/work/suite",
              pageId: "kp-loc",
              mentalModelId: "mm-loc",
              name: "用户所在地与偏好",
              parentId: null,
              newFolderName: null,
              sourceQuery: "仅改查询不动选项",
              consultScenario: "涉及所在地与时区",
              tags: ["profile"],
              maxTokens: 4096,
              trigger: null,
              preview: null,
              createdAt: "2026-12-04T12:05:00Z",
              appliedAt: null,
              appliedPageId: null,
              summary: null,
            },
          });
        }
      }

      if (url.pathname === "/api/workbench/hindsight/project/pages" && method === "PATCH") {
        updatedPages.push(payload);
        return jsonResponse({ page: { id: "kp-loc", name: String(payload.name ?? "") } });
      }

      if (
        url.pathname === "/api/workbench/hindsight/project/page-draft/apply" &&
        method === "POST"
      ) {
        return jsonResponse({
          draft: {
            id: String(payload.draftId ?? ""),
            appliedAt: "2026-12-04T12:20:00Z",
            appliedPageId: "kp-loc",
          },
        });
      }

      return jsonResponse({ error: { code: "not_found", message: "Not found" } }, 404);
    });

    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock);
    try {
      const markdown = [
        "- [放宽标签筛选草稿](t3-hindsight-draft://draft-trigger-override)",
        "- [仅改查询草稿](t3-hindsight-draft://draft-trigger-inherit)",
      ].join("\n");

      await using _screen = await render(
        <ChatMarkdown text={markdown} cwd="/work/suite" environmentId={LOCAL_ENV_ID} />,
      );

      // 1. Partial draft.trigger overrides currentPage.trigger while preserving existing cron/factTypes, and submits immediately on Save
      await userEvent.click(page.getByRole("button", { name: "放宽标签筛选草稿" }));
      await expect.element(page.getByRole("dialog", { name: "编辑自定义知识页" })).toBeVisible();
      await userEvent.click(page.getByRole("tab", { name: "选项" }));
      await expect.element(page.getByLabelText("标签匹配")).toHaveValue("all");
      await expect.element(page.getByLabelText("定时刷新 Cron 表达式")).toHaveValue("0 3 * * *");

      await userEvent.click(page.getByRole("button", { name: "保存", exact: true }));
      await vi.waitFor(() => expect(updatedPages).toHaveLength(1));
      expect(updatedPages[0]).toMatchObject({
        pageId: "kp-loc",
        trigger: {
          refreshAfterConsolidation: false,
          refreshCron: "0 3 * * *",
          factTypes: ["world", "observation"],
          tagsMatch: "all",
          excludeMentalModels: true,
        },
      });

      // 2. When draft.trigger is null, Options tab still reflects currentPage.trigger, and saving does NOT resend trigger
      await userEvent.click(page.getByRole("button", { name: "仅改查询草稿" }));
      await expect.element(page.getByRole("dialog", { name: "编辑自定义知识页" })).toBeVisible();
      await userEvent.click(page.getByRole("tab", { name: "选项" }));
      await expect.element(page.getByLabelText("标签匹配")).toHaveValue("all_strict");

      await userEvent.click(page.getByRole("button", { name: "保存", exact: true }));
      await vi.waitFor(() => expect(updatedPages).toHaveLength(2));
      expect(updatedPages[1]?.trigger).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
  });

  it("honors explicit fullRefreshCron: null and defaults missing fullRefreshCron to 0 3 * * 0 in create drafts", async () => {
    const createdPages: Array<Record<string, unknown>> = [];

    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const urlStr =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const url = new URL(urlStr, "http://127.0.0.1");
      const method = init?.method ?? "GET";
      const payload =
        typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};

      if (url.pathname === "/api/workbench/memory/bank-options" && method === "GET") {
        return jsonResponse({ bankId: "主工作区", tags: [], mentalModels: [] });
      }

      if (url.pathname === "/api/workbench/hindsight/project/page-draft" && method === "GET") {
        const draftId = url.searchParams.get("draftId");
        if (draftId === "draft-create-disable-full") {
          return jsonResponse({
            bankId: "主工作区",
            workspaceRoot: "/work/suite",
            folderOptions: [],
            currentPage: null,
            draft: {
              id: "draft-create-disable-full",
              mode: "create",
              bankId: "主工作区",
              workspaceRoot: "/work/suite",
              pageId: null,
              mentalModelId: null,
              name: "草稿显式关闭完整刷新",
              parentId: null,
              newFolderName: null,
              sourceQuery: "验证草稿可显式关闭定时完整刷新",
              consultScenario: "",
              tags: [],
              maxTokens: 4096,
              trigger: { fullRefreshCron: null },
              preview: null,
              createdAt: "2026-12-07T06:00:00Z",
              appliedAt: null,
              appliedPageId: null,
              summary: null,
            },
          });
        }
        if (draftId === "draft-create-partial-trigger") {
          return jsonResponse({
            bankId: "主工作区",
            workspaceRoot: "/work/suite",
            folderOptions: [],
            currentPage: null,
            draft: {
              id: "draft-create-partial-trigger",
              mode: "create",
              bankId: "主工作区",
              workspaceRoot: "/work/suite",
              pageId: null,
              mentalModelId: null,
              name: "草稿默认开启完整刷新",
              parentId: null,
              newFolderName: null,
              sourceQuery: "验证部分 trigger 草稿默认开启完整刷新",
              consultScenario: "",
              tags: [],
              maxTokens: 4096,
              trigger: { tagsMatch: "all_strict" },
              preview: null,
              createdAt: "2026-12-07T06:05:00Z",
              appliedAt: null,
              appliedPageId: null,
              summary: null,
            },
          });
        }
      }

      if (url.pathname === "/api/workbench/hindsight/project/pages" && method === "POST") {
        createdPages.push(payload);
        return jsonResponse({
          page: {
            id: `kp-draft-${createdPages.length}`,
            mentalModelId: `mm-draft-${createdPages.length}`,
            name: String(payload.name ?? ""),
            parentId: null,
            folderPath: "",
            sourceQuery: String(payload.sourceQuery ?? ""),
            consultScenario: "",
            tags: [],
            isStale: false,
            lastRefreshedAt: null,
            lastRefreshFailedAt: null,
            refreshCron: "15 * * * *",
            maxTokens: 4096,
          },
          operationId: `op-${createdPages.length}`,
        });
      }

      if (
        url.pathname === "/api/workbench/hindsight/project/page-draft/apply" &&
        method === "POST"
      ) {
        return jsonResponse({
          draft: {
            id: String(payload.draftId ?? ""),
            appliedAt: "2026-12-07T06:10:00Z",
            appliedPageId: typeof payload.pageId === "string" ? payload.pageId : null,
          },
        });
      }

      return jsonResponse({ error: { code: "not_found", message: "Not found" } }, 404);
    });

    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock);
    try {
      const markdown = [
        "- [关闭完整刷新草稿](t3-hindsight-draft://draft-create-disable-full)",
        "- [部分选项新建草稿](t3-hindsight-draft://draft-create-partial-trigger)",
      ].join("\n");

      await using _screen = await render(
        <ChatMarkdown text={markdown} cwd="/work/suite" environmentId={LOCAL_ENV_ID} />,
      );

      // 1. Explicit fullRefreshCron: null in create draft -> Switch OFF, submits null
      await userEvent.click(page.getByRole("button", { name: "关闭完整刷新草稿" }));
      await expect.element(page.getByRole("dialog", { name: "新建自定义知识页" })).toBeVisible();
      await userEvent.click(page.getByRole("tab", { name: "选项" }));
      await expect
        .element(page.getByRole("switch", { name: "定时完整刷新" }))
        .toHaveAttribute("aria-checked", "false");
      await userEvent.click(page.getByRole("button", { name: "创建", exact: true }));
      await vi.waitFor(() => expect(createdPages).toHaveLength(1));
      expect(createdPages[0]).toMatchObject({
        name: "草稿显式关闭完整刷新",
        trigger: {
          fullRefreshCron: null,
        },
      });

      // 2. Partial trigger omitting fullRefreshCron in create draft -> Switch ON with "0 3 * * 0", submits "0 3 * * 0"
      await userEvent.click(page.getByRole("button", { name: "部分选项新建草稿" }));
      await expect.element(page.getByRole("dialog", { name: "新建自定义知识页" })).toBeVisible();
      await userEvent.click(page.getByRole("tab", { name: "选项" }));
      await expect
        .element(page.getByRole("switch", { name: "定时完整刷新" }))
        .toHaveAttribute("aria-checked", "true");
      await expect
        .element(page.getByLabelText("定时完整刷新 Cron 表达式"))
        .toHaveValue("0 3 * * 0");
      await userEvent.click(page.getByRole("button", { name: "创建", exact: true }));
      await vi.waitFor(() => expect(createdPages).toHaveLength(2));
      expect(createdPages[1]).toMatchObject({
        name: "草稿默认开启完整刷新",
        trigger: {
          tagsMatch: "all_strict",
          fullRefreshCron: "0 3 * * 0",
        },
      });
    } finally {
      spy.mockRestore();
    }
  });

  it("hydrates globalConsult, tagGroups, and responseSchema from drafts, validates JSON, and forwards advanced options to preview and submit", async () => {
    const createdPages: Array<Record<string, unknown>> = [];
    const updatedPages: Array<Record<string, unknown>> = [];
    const previewPayloads: Array<Record<string, unknown>> = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      const payload =
        typeof init?.body === "string" && init.body.length > 0
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : {};

      if (url.includes("/api/workbench/hindsight/project/page-draft?")) {
        const draftId = new URL(url, "http://localhost").searchParams.get("draftId");
        if (draftId === "draft-create-advanced") {
          return jsonResponse({
            bankId: "主工作区",
            workspaceRoot: "/work/suite",
            folderOptions: [],
            currentPage: null,
            draft: {
              id: "draft-create-advanced",
              mode: "create",
              bankId: "主工作区",
              workspaceRoot: "/work/suite",
              pageId: null,
              mentalModelId: null,
              name: "高级配置规范页",
              parentId: null,
              newFolderName: null,
              sourceQuery: "总结发布与回滚规范",
              consultScenario: "涉及线上发布",
              globalConsult: true,
              tags: [],
              maxTokens: 4096,
              trigger: {
                tagGroups: [
                  { and: [{ tags: ["release"], match: "all_strict" }, { not: { tags: ["old"] } }] },
                ],
                responseSchema: {
                  type: "object",
                  properties: { checklist: { type: "array" } },
                },
                reflectSearchObservationsMaxTokens: 2048,
                reflectSearchObservationsIncludeEntities: false,
                keepTrace: true,
              },
              preview: null,
              createdAt: "2026-12-11T15:00:00Z",
              appliedAt: null,
              appliedPageId: null,
              summary: null,
            },
          });
        }
        if (draftId === "draft-edit-keep-global") {
          return jsonResponse({
            bankId: "主工作区",
            workspaceRoot: "/work/suite",
            folderOptions: [],
            currentPage: {
              id: "kp-existing-global",
              mentalModelId: "mm-existing-global",
              name: "已有全局页",
              parentId: null,
              folderPath: "",
              sourceQuery: "旧查询",
              consultScenario: "涉及旧场景",
              globalConsult: true,
              tags: [],
              maxTokens: 4096,
              trigger: null,
              lastRefreshedAt: "2026-12-11T14:00:00Z",
            },
            draft: {
              id: "draft-edit-keep-global",
              mode: "edit",
              bankId: "主工作区",
              workspaceRoot: "/work/suite",
              pageId: "kp-existing-global",
              mentalModelId: "mm-existing-global",
              name: "",
              parentId: null,
              newFolderName: null,
              sourceQuery: "更新后的查询",
              consultScenario: "",
              globalConsult: null,
              tags: [],
              maxTokens: null,
              trigger: null,
              preview: null,
              createdAt: "2026-12-11T15:00:00Z",
              appliedAt: null,
              appliedPageId: null,
              summary: null,
            },
          });
        }
      }

      if (url.includes("/api/workbench/hindsight/bank-options?")) {
        return jsonResponse({ bankId: "主工作区", tags: [], mentalModels: [] });
      }

      if (url.includes("/api/workbench/hindsight/project/pages/preview") && method === "POST") {
        previewPayloads.push(payload);
        return jsonResponse({
          mode: "create-preview",
          bankId: "主工作区",
          candidateContent: "# 预览正文",
          basedOnCount: 5,
          documentTokens: 120,
          maxTokens: 4096,
          capacityRatio: 0.03,
          capacityLevel: "normal",
          overlappingPages: [],
          warnings: [],
        });
      }

      if (url.includes("/api/workbench/hindsight/project/pages") && method === "POST") {
        createdPages.push(payload);
        return jsonResponse({
          bankId: "主工作区",
          page: { id: "kp-adv-created", name: String(payload.name ?? "") },
        });
      }

      if (url.includes("/api/workbench/hindsight/project/pages") && method === "PATCH") {
        updatedPages.push(payload);
        return jsonResponse({
          bankId: "主工作区",
          page: { id: String(payload.pageId ?? ""), name: String(payload.name ?? "") },
        });
      }

      if (url.includes("/api/workbench/hindsight/project/page-draft/apply") && method === "POST") {
        return jsonResponse({
          draft: {
            id: String(payload.draftId ?? ""),
            appliedAt: "2026-12-11T15:10:00Z",
            appliedPageId: typeof payload.pageId === "string" ? payload.pageId : null,
          },
        });
      }

      return jsonResponse({ error: { code: "not_found", message: "Not found" } }, 404);
    });

    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock);
    try {
      const markdown = [
        "- [高级选项新建草稿](t3-hindsight-draft://draft-create-advanced)",
        "- [继承全局开关草稿](t3-hindsight-draft://draft-edit-keep-global)",
      ].join("\n");

      await using _screen = await render(
        <ChatMarkdown text={markdown} cwd="/work/suite" environmentId={LOCAL_ENV_ID} />,
      );

      // 1. Create draft hydrates globalConsult: true and advanced trigger fields
      await userEvent.click(page.getByRole("button", { name: "高级选项新建草稿" }));
      await expect.element(page.getByRole("dialog", { name: "新建自定义知识页" })).toBeVisible();
      await expect
        .element(page.getByRole("switch", { name: "同步到全局" }))
        .toHaveAttribute("aria-checked", "true");

      // Preview forwards advanced reflect options (tagGroups, responseSchema, obsMaxTokens, obsIncludeEntities)
      await userEvent.click(page.getByRole("button", { name: "预览", exact: true }));
      await vi.waitFor(() => expect(previewPayloads).toHaveLength(1));
      expect(previewPayloads[0]).toMatchObject({
        trigger: {
          tagGroups: [
            { and: [{ tags: ["release"], match: "all_strict" }, { not: { tags: ["old"] } }] },
          ],
          responseSchema: {
            type: "object",
            properties: { checklist: { type: "array" } },
          },
          reflectSearchObservationsMaxTokens: 2048,
          reflectSearchObservationsIncludeEntities: false,
        },
      });

      // Open options -> advanced options, verify invalid JSON blocks submit, then fix and submit
      await userEvent.click(page.getByRole("tab", { name: "选项" }));
      await userEvent.click(page.getByRole("button", { name: "高级选项" }));
      const tagGroupsInput = page.getByLabelText("标签组合过滤（JSON）");
      await expect.element(tagGroupsInput).toBeVisible();
      await expect.element(page.getByLabelText("结构化输出 Schema（JSON）")).toBeVisible();

      await userEvent.clear(tagGroupsInput);
      await userEvent.fill(tagGroupsInput, "{not-valid-json");
      await userEvent.click(page.getByRole("button", { name: "创建", exact: true }));
      await expect.element(page.getByText("标签组合过滤必须是合法 JSON 数组")).toBeVisible();
      expect(createdPages).toHaveLength(0);

      await userEvent.clear(tagGroupsInput);
      await userEvent.fill(
        tagGroupsInput,
        '[{"and":[{"tags":["release"],"match":"all_strict"},{"not":{"tags":["old"]}}]}]',
      );
      await userEvent.click(page.getByRole("button", { name: "创建", exact: true }));
      await vi.waitFor(() => expect(createdPages).toHaveLength(1));
      expect(createdPages[0]).toMatchObject({
        name: "高级配置规范页",
        globalConsult: true,
        trigger: {
          tagGroups: [
            { and: [{ tags: ["release"], match: "all_strict" }, { not: { tags: ["old"] } }] },
          ],
          responseSchema: {
            type: "object",
            properties: { checklist: { type: "array" } },
          },
          reflectSearchObservationsMaxTokens: 2048,
          reflectSearchObservationsIncludeEntities: false,
          keepTrace: true,
        },
      });

      // 2. Edit draft with globalConsult: null inherits currentPage.globalConsult: true
      await userEvent.click(page.getByRole("button", { name: "继承全局开关草稿" }));
      await expect.element(page.getByRole("dialog", { name: "编辑自定义知识页" })).toBeVisible();
      await expect
        .element(page.getByRole("switch", { name: "同步到全局" }))
        .toHaveAttribute("aria-checked", "true");
      await userEvent.click(page.getByRole("button", { name: "保存", exact: true }));
      await vi.waitFor(() => expect(updatedPages).toHaveLength(1));
      expect(updatedPages[0]).toMatchObject({
        pageId: "kp-existing-global",
        globalConsult: true,
        sourceQuery: "更新后的查询",
      });
    } finally {
      spy.mockRestore();
    }
  });
});
