import "~/index.css";
import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { SharedTooltipProvider } from "../../components/ui/shared-tooltip";
import { ComposerMemoryBar } from "./ComposerMemoryBar";
import { ComposerMemoryTriggerButton } from "./ComposerMemoryTriggerButton";
import { ComposerPageSearchTriggerButton } from "./ComposerPageSearchTriggerButton";
import { KnowledgePageSearchDialog } from "./KnowledgePageSearchDialog";
import {
  DEFAULT_MEMORY_PREFS,
  MEMORY_PREFS_STORAGE_KEY,
  selectItemFromReflectMemory,
  useMemoryAssistStore,
} from "./memoryAssistStore";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function stubEnvironment() {
  const fetchMock = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", fetchMock);
  try {
    window.localStorage.removeItem(MEMORY_PREFS_STORAGE_KEY);
  } catch {
    // Ignore storage unavailability
  }
  useMemoryAssistStore.setState({
    prefs: DEFAULT_MEMORY_PREFS,
    banks: [],
    banksStatus: "idle",
    banksError: null,
    suggestedBankId: null,
    lastProjectCwd: null,
    selectedByDraft: {},
    reflectByDraft: {},
  });
  return {
    fetchMock,
    [Symbol.dispose]() {
      vi.unstubAllGlobals();
      try {
        window.localStorage.removeItem(MEMORY_PREFS_STORAGE_KEY);
      } catch {
        // Ignore storage unavailability
      }
      useMemoryAssistStore.setState({
        prefs: DEFAULT_MEMORY_PREFS,
        banks: [],
        banksStatus: "idle",
        banksError: null,
        suggestedBankId: null,
        lastProjectCwd: null,
        selectedByDraft: {},
        reflectByDraft: {},
      });
    },
  };
}

const SAMPLE_BANKS = [
  {
    bankId: "主工作区",
    name: "主工作区",
    factCount: 210,
    lastWriteAt: "2026-12-04T09:00:00Z",
    updatedAt: "2026-12-04T09:00:00Z",
  },
];

function PageSearchHarness() {
  const [searchOpen, setSearchOpen] = useState(false);
  return (
    <SharedTooltipProvider>
      <div>
        <ComposerMemoryBar draftKey="draft-pages" environmentId="env-local" enabled />
        <ComposerMemoryTriggerButton draftKey="draft-pages" enabled onOpenPicker={() => {}} />
        <ComposerPageSearchTriggerButton
          draftKey="draft-pages"
          enabled
          onOpenSearch={() => setSearchOpen(true)}
        />
        {searchOpen ? (
          <KnowledgePageSearchDialog
            draftKey="draft-pages"
            environmentId="env-local"
            projectCwd="/home/ubuntu/agent"
            onClose={() => setSearchOpen(false)}
          />
        ) : null}
      </div>
    </SharedTooltipProvider>
  );
}

describe("KnowledgePageSearchDialog & independent composer page search button", () => {
  it("lists custom pages on empty query, runs native hybrid search with customOnly toggle, previews full Markdown via /api/workbench/memory/page, separates reflect/page badge counts, and clears only pages", async () => {
    using env = stubEnvironment();
    const pageRequests: string[] = [];
    const detailRequests: string[] = [];

    // Pre-attach 1 reflect memory item so we can assert badge separation & clear-pages-only
    useMemoryAssistStore.getState().toggleItem(
      "draft-pages",
      selectItemFromReflectMemory({
        id: "mem-existing-1",
        bankId: "主工作区",
        type: "observation",
        text: "已附带的记忆条目",
        context: "上下文",
        tags: [],
        occurredStart: null,
        occurredEnd: null,
        mentionedAt: null,
        documentId: null,
        chunkId: null,
      }),
    );

    env.fetchMock.mockImplementation(async (input) => {
      const urlStr =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const url = new URL(urlStr, "http://127.0.0.1");

      if (url.pathname === "/api/workbench/memory/banks") {
        return jsonResponse({ banks: SAMPLE_BANKS, suggestedBankId: "主工作区" });
      }
      if (url.pathname === "/api/workbench/memory/pages") {
        pageRequests.push(url.search);
        const q = url.searchParams.get("q") ?? "";
        const customOnly = url.searchParams.get("customOnly") === "true";
        if (!q) {
          return jsonResponse({
            bankId: "主工作区",
            query: "",
            mode: "list",
            items: [
              {
                pageId: "kp-custom-1",
                mentalModelId: "mm-custom-1",
                name: "页面与交互实现规范",
                folderPath: "前端",
                isCustom: true,
                snippet: "弹窗、表单与排版约定",
                score: null,
                updatedAt: "2026-12-04T10:00:00Z",
              },
            ],
          });
        }
        const allHits = [
          {
            pageId: "kp-custom-1",
            mentalModelId: "mm-custom-1",
            name: "页面与交互实现规范",
            folderPath: "前端",
            isCustom: true,
            snippet: "弹窗 Esc 叠层关闭与焦点恢复规范",
            score: 0.94,
            updatedAt: "2026-12-04T10:00:00Z",
          },
          {
            pageId: "kp-builtin-1",
            mentalModelId: "mm-builtin-1",
            name: "Component map",
            folderPath: "",
            isCustom: false,
            snippet: "Core architecture map of composer components",
            score: 0.88,
            updatedAt: "2026-12-03T09:00:00Z",
          },
          {
            pageId: "kp-init-1",
            mentalModelId: "mm-init-1",
            name: "Hindsight 1.3.0 升级",
            folderPath: "Initiatives",
            isCustom: false,
            snippet: "记录全量触发器与混合搜索升级进展",
            score: 0.81,
            updatedAt: "2026-12-02T08:00:00Z",
          },
        ];
        return jsonResponse({
          bankId: "主工作区",
          query: q,
          mode: "search",
          items: customOnly ? allHits.filter((item) => item.isCustom) : allHits,
        });
      }
      if (url.pathname === "/api/workbench/memory/page") {
        detailRequests.push(url.search);
        const pageId = url.searchParams.get("pageId") ?? "";
        return jsonResponse({
          pageId,
          bankId: "主工作区",
          name: pageId === "kp-builtin-1" ? "Component map" : "页面与交互实现规范",
          folderPath: "",
          isCustom: pageId !== "kp-builtin-1",
          body: "# Component map\n\n内置组件架构全文内容。",
          markdown: "# Component map\n\n内置组件架构全文内容。",
          updatedAt: "2026-12-03T09:00:00Z",
        });
      }
      return jsonResponse({ error: { code: "not_found", message: "not found" } }, 404);
    });

    await using _screen = await render(<PageSearchHarness />);

    // Initial state: reflect button badge shows 1 (memory item), page search button has no badge yet
    expect(document.querySelector('[data-memory-selected-count="true"]')?.textContent).toBe("1");
    expect(document.querySelector('[data-page-search-selected-count="true"]')).toBeNull();

    // Open knowledge page search dialog
    await userEvent.click(page.getByRole("button", { name: "搜索知识页" }));
    await expect.element(page.getByRole("dialog", { name: "搜索知识页" })).toBeVisible();

    // Empty query loads custom page list
    await expect.element(page.getByText("页面与交互实现规范")).toBeVisible();
    await expect.element(page.getByText("自定义知识页（1）")).toBeVisible();

    // Type search keyword & press Enter -> native hybrid search returns custom + 内置 + 特性 pages
    const searchInput = page.getByLabelText("搜索知识页关键词");
    await userEvent.fill(searchInput, "组件 规范");
    await userEvent.keyboard("{Enter}");

    await expect.element(page.getByText("共命中 3 个知识页")).toBeVisible();
    await expect.element(page.getByText("Component map")).toBeVisible();
    await expect.element(page.getByText("Hindsight 1.3.0 升级")).toBeVisible();
    expect(document.querySelector('[data-page-search-kind-badge="内置"]')).not.toBeNull();
    expect(document.querySelector('[data-page-search-kind-badge="特性"]')).not.toBeNull();
    expect(
      document.querySelector('[data-page-search-snippet="kp-builtin-1"]')?.textContent,
    ).toContain("Core architecture map");

    // Click built-in page row -> opens MemoryDetailDialog, fetches /api/workbench/memory/page, attaches inside preview
    await userEvent.click(page.getByText("Component map"));
    await expect.element(page.getByRole("dialog", { name: "记忆详情" })).toBeVisible();
    await expect.element(page.getByText("内置组件架构全文内容。")).toBeVisible();
    expect(detailRequests.some((q) => q.includes("pageId=kp-builtin-1"))).toBe(true);
    await userEvent.click(page.getByRole("button", { name: "选用" }));
    await expect.element(page.getByRole("dialog", { name: "记忆详情" })).not.toBeInTheDocument();

    // Also select custom page via checkbox
    await userEvent.click(page.getByRole("button", { name: "选择 页面与交互实现规范" }));

    // Toggle 「仅自定义页」 -> filters to custom-only via backend query param
    await userEvent.click(page.getByRole("switch", { name: "仅自定义页" }));
    await expect.element(page.getByText("共命中 1 个知识页")).toBeVisible();
    expect(pageRequests.some((q) => q.includes("customOnly=true"))).toBe(true);

    // Close dialog -> reflect badge stays 1, page search badge shows 2, ComposerMemoryBar has 3 chips
    await userEvent.click(page.getByRole("button", { name: "完成" }));
    await expect.element(page.getByRole("dialog", { name: "搜索知识页" })).not.toBeInTheDocument();
    expect(document.querySelector('[data-memory-selected-count="true"]')?.textContent).toBe("1");
    expect(document.querySelector('[data-page-search-selected-count="true"]')?.textContent).toBe(
      "2",
    );
    expect(useMemoryAssistStore.getState().getSelectedItems("draft-pages")).toHaveLength(3);

    // Reopen dialog and click 「清空已选知识页」 -> clears ONLY pages, preserving memory item
    await userEvent.click(page.getByRole("button", { name: "搜索知识页" }));
    await userEvent.click(page.getByRole("button", { name: "清空已选知识页" }));
    await userEvent.click(page.getByRole("button", { name: "完成" }));
    expect(document.querySelector('[data-memory-selected-count="true"]')?.textContent).toBe("1");
    expect(document.querySelector('[data-page-search-selected-count="true"]')).toBeNull();
    expect(
      useMemoryAssistStore
        .getState()
        .getSelectedItems("draft-pages")
        .map((i) => i.ref.kind),
    ).toEqual(["memory"]);
  });
});
