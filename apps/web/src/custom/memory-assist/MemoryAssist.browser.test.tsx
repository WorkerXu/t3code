import "~/index.css";
import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { SharedTooltipProvider } from "../../components/ui/shared-tooltip";
import { matchWorkbenchMentionMenuItems } from "../workbench-mentions/mentionItems";
import { ComposerMemoryBar } from "./ComposerMemoryBar";
import { ComposerMemoryTriggerButton } from "./ComposerMemoryTriggerButton";
import { MemoryPickerDialog } from "./MemoryPickerDialog";
import {
  DEFAULT_MEMORY_PREFS,
  MEMORY_PREFS_STORAGE_KEY,
  formatMemorySummary,
  parseMemoryText,
  splitMemoryTags,
  useMemoryAssistStore,
} from "./memoryAssistStore";
import { clearMemoryBankOptionsCache } from "./useMemoryBankOptions";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function stubEnvironment() {
  const fetchMock = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", fetchMock);
  clearMemoryBankOptionsCache();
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
      clearMemoryBankOptionsCache();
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
  {
    bankId: "coding-agent::demo",
    name: "coding-agent::demo",
    factCount: 42,
    lastWriteAt: "2026-12-03T07:59:34Z",
    updatedAt: "2026-12-03T07:59:34Z",
  },
];

function ComposerHarness({ initialPrompt }: { readonly initialPrompt: string }) {
  const [prompt, setPrompt] = useState(initialPrompt);
  const [pickerOpen, setPickerOpen] = useState(false);
  return (
    <SharedTooltipProvider>
      <div>
        <ComposerMemoryBar draftKey="draft-1" environmentId="env-local" enabled />
        <input
          aria-label="测试输入框"
          value={prompt}
          onChange={(event) => setPrompt(event.target.value)}
        />
        <ComposerMemoryTriggerButton
          draftKey="draft-1"
          enabled
          onOpenPicker={() => setPickerOpen(true)}
        />
        {pickerOpen ? (
          <MemoryPickerDialog
            draftKey="draft-1"
            environmentId="env-local"
            projectCwd="/home/ubuntu/agent"
            onClose={() => setPickerOpen(false)}
          />
        ) : null}
      </div>
    </SharedTooltipProvider>
  );
}

describe("Hindsight Memory Reflect UI", () => {
  it("sanitizes REF-ID prefixes, trailing metadata, technical tags, and @ mention copy", () => {
    const parsed = parseMemoryText(
      "REF-ID: conversation:xyz99 保留简洁回复习惯。 | When: 2026-12-02 | Involving: user",
    );
    expect(parsed.refId).toBe("conversation:xyz99");
    expect(parsed.body).toBe("保留简洁回复习惯。");
    expect(parsed.metadata).toEqual(["When: 2026-12-02", "Involving: user"]);
    expect(formatMemorySummary("REF-ID: conversation:xyz99 ## **核心结论**", 24)).toBe("核心结论");

    const tags = splitMemoryTags(["project:demo-api", "gitlog-head:abcdef123456", "source:git"]);
    expect(tags.displayTags).toEqual(["project:demo-api"]);
    expect(tags.technicalTags).toEqual(["gitlog-head:abcdef123456", "source:git"]);

    const mentionItems = matchWorkbenchMentionMenuItems("反思");
    expect(mentionItems.some((item) => item.label === "Hindsight 记忆")).toBe(true);
  });

  it("renders a pure icon trigger button, runs manual Hindsight reflect with budget/factTypes, attaches reflect answer & evidence chips, and preserves chips when composer input is cleared", async () => {
    using env = stubEnvironment();
    const reflectRequests: Array<Record<string, unknown>> = [];

    env.fetchMock.mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/workbench/memory/banks")) {
        return jsonResponse({ banks: SAMPLE_BANKS, suggestedBankId: "主工作区" });
      }
      if (url.includes("/api/workbench/memory/reflect")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        reflectRequests.push(body);
        return jsonResponse({
          reflectId: "ref-1",
          bankId: String(body.bankId),
          query: String(body.query),
          text: "## 部署约定\n\nSidecar 运行在 **3880** 端口，只重启 Sidecar 不重启 T3 服务端。",
          basedOn: {
            memories: [
              {
                id: "mem-1",
                bankId: String(body.bankId),
                type: "observation",
                text: "REF-ID: conv:deploy-1 Sidecar 监听 3880 端口，修改 Web/Sidecar 不重启 t3code.service。",
                context: "部署记录",
                tags: ["ops", "gitlog-head:1234567890abcdef"],
                occurredStart: "2026-12-04T00:00:00Z",
                occurredEnd: null,
                mentionedAt: "2026-12-04T08:00:00Z",
                documentId: "doc-1",
                chunkId: "chunk-1",
              },
            ],
            mentalModels: [
              {
                id: "mm-guide-1",
                bankId: String(body.bankId),
                name: "T3 工作台开发与上线约定",
                text: "# T3 工作台开发与上线约定\n\n不要修改 apps/server。",
                context: "T3 工作台开发与上线约定",
              },
            ],
            directives: [],
          },
          usage: {
            inputTokens: 1200,
            outputTokens: 320,
            totalTokens: 1520,
            cachedTokens: 0,
            thoughtsTokens: 0,
          },
          trace: {
            toolCallsCount: 2,
            toolCallsDurationMs: 350,
            llmCallsCount: 1,
            llmCallsDurationMs: 1400,
          },
        });
      }
      return jsonResponse({ error: { code: "not_found", message: "not found" } }, 404);
    });

    await using _screen = await render(<ComposerHarness initialPrompt="输入框已有草稿内容" />);

    // 1. Trigger button is pure icon (no text, no split dropdown, no recall/optimize controls)
    const triggerBtn = page.getByRole("button", { name: "记忆反思" });
    await expect.element(triggerBtn).toBeVisible();
    expect(triggerBtn.element().textContent?.trim()).toBe("");
    await expect.element(page.getByText("召回记忆")).not.toBeInTheDocument();
    await expect.element(page.getByText("优化提示词")).not.toBeInTheDocument();

    // 2. Clicking icon opens reflect dialog with EMPTY question input (does NOT read composerPrompt!)
    await userEvent.click(triggerBtn);
    await expect.element(page.getByRole("dialog", { name: "记忆反思" })).toBeVisible();
    const questionInput = page.getByPlaceholder("输入问题…");
    await expect.element(questionInput).toHaveValue("");
    await expect.element(page.getByText("输入问题开始反思")).toBeVisible();

    // Defaults to suggested bank ("主工作区")
    await vi.waitFor(() =>
      expect(page.getByRole("combobox", { name: "选择记忆库" }).element()).toHaveValue("主工作区"),
    );

    // 3. Switch budget to 高 and deselect 经历 (keep 世界 + 观察)
    await userEvent.click(page.getByRole("button", { name: "高", exact: true }));
    await userEvent.click(page.getByRole("button", { name: "经历", exact: true }));

    // 4. Enter manual question & submit
    await userEvent.fill(questionInput, "Sidecar 部署和重启规则是什么？");
    await userEvent.click(page.getByRole("button", { name: "反思", exact: true }));

    await vi.waitFor(() => expect(reflectRequests).toHaveLength(1));
    expect(reflectRequests[0]).toEqual({
      environmentId: "env-local",
      bankId: "主工作区",
      query: "Sidecar 部署和重启规则是什么？",
      budget: "high",
      factTypes: ["world", "observation"],
    });

    // 5. Verify metrics, Markdown answer, and evidence items render
    await expect.element(page.getByText("输入 1200")).toBeVisible();
    await expect.element(page.getByText("输出 320")).toBeVisible();
    await expect.element(page.getByText("工具调用 2 次（350ms）")).toBeVisible();
    await expect.element(page.getByText("LLM 1 次（1.4s）")).toBeVisible();
    await expect.element(page.getByText(/Sidecar 运行在/)).toBeVisible();
    await expect.element(page.getByText("T3 工作台开发与上线约定").first()).toBeVisible();

    // 6. Select reflect answer + evidence memory + evidence knowledge page
    await userEvent.click(page.getByRole("button", { name: "附带反思回答" }));
    await userEvent.click(page.getByRole("button", { name: "选择该记忆" }));
    await userEvent.click(page.getByRole("button", { name: "选择 T3 工作台开发与上线约定" }));
    expect(useMemoryAssistStore.getState().getSelectedItems("draft-1")).toHaveLength(3);

    // Clicking evidence body opens MemoryDetailDialog with collapsed 原始信息; Esc closes only detail
    await userEvent.click(
      page.getByRole("dialog", { name: "记忆反思" }).getByText(/Sidecar 监听 3880 端口/),
    );
    await expect.element(page.getByRole("dialog", { name: "记忆详情" })).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "原始信息" }));
    await expect.element(page.getByText("REF-ID: conv:deploy-1")).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByRole("dialog", { name: "记忆详情" })).not.toBeInTheDocument();
    await expect.element(page.getByRole("dialog", { name: "记忆反思" })).toBeVisible();

    // 7. Close reflect dialog -> 3 chips (反思 / 记忆 / 知识页) appear in ComposerMemoryBar;
    // reflect button badge counts ONLY non-page items (2), while page items belong to page search badge.
    await userEvent.click(page.getByRole("button", { name: "完成" }));
    await expect.element(page.getByRole("dialog", { name: "记忆反思" })).not.toBeInTheDocument();
    expect(document.querySelector('[data-memory-selected-count="true"]')?.textContent).toBe("2");
    expect(document.querySelector('[data-memory-chip-kind="reflect"]')).not.toBeNull();
    expect(document.querySelector('[data-memory-chip-kind="memory"]')).not.toBeNull();
    expect(document.querySelector('[data-memory-chip-kind="page"]')).not.toBeNull();
    await expect.element(page.getByText("优化提示词")).not.toBeInTheDocument();

    // 8. Clearing composer input MUST NOT clear manually attached chips!
    const composerInput = page.getByLabelText("测试输入框");
    await userEvent.clear(composerInput);
    expect(useMemoryAssistStore.getState().getSelectedItems("draft-1")).toHaveLength(3);
    expect(document.querySelector('[data-composer-memory-bar="true"]')).not.toBeNull();
  });

  it("exposes collapsible 2-column reflect advanced options, sends extended payload, renders structuredOutput JSON card, and resets defaults", async () => {
    using env = stubEnvironment();
    const reflectRequests: Array<Record<string, unknown>> = [];

    env.fetchMock.mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/workbench/memory/banks")) {
        return jsonResponse({ banks: SAMPLE_BANKS, suggestedBankId: "主工作区" });
      }
      if (url.includes("/api/workbench/memory/bank-options")) {
        return jsonResponse({
          bankId: "主工作区",
          tags: [
            { tag: "deploy", count: 9 },
            { tag: "frontend", count: 4 },
          ],
          mentalModels: [
            { id: "mm-guide-1", name: "T3 工作台开发与上线约定", isPage: true },
            { id: "mm-core-2", name: "通用编码模型", isPage: false },
          ],
        });
      }
      if (url.includes("/api/workbench/memory/reflect")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        reflectRequests.push(body);
        return jsonResponse({
          reflectId: "ref-adv-1",
          bankId: String(body.bankId),
          query: String(body.query),
          text: "结构化摘要已生成。",
          structuredOutput: {
            servicePort: 3880,
            restartT3: false,
          },
          basedOn: { memories: [], mentalModels: [], directives: [] },
          usage: {
            inputTokens: 500,
            outputTokens: 120,
            totalTokens: 620,
            cachedTokens: 0,
            thoughtsTokens: 0,
          },
          trace: {
            toolCallsCount: 1,
            toolCallsDurationMs: 120,
            llmCallsCount: 1,
            llmCallsDurationMs: 600,
          },
        });
      }
      return jsonResponse({ error: { code: "not_found", message: "not found" } }, 404);
    });

    await using _screen = await render(<ComposerHarness initialPrompt="" />);
    await userEvent.click(page.getByRole("button", { name: "记忆反思" }));
    await vi.waitFor(() =>
      expect(page.getByRole("combobox", { name: "选择记忆库" }).element()).toHaveValue("主工作区"),
    );

    // Expand 「选项」 panel
    await userEvent.click(page.getByRole("button", { name: /选项/ }));
    expect(document.querySelector('[data-reflect-options-panel="true"]')).not.toBeNull();

    // Left column: change maxTokens to 2048, toggle off 包含来源 & 包含工具, input JSON Schema
    await userEvent.click(page.getByRole("button", { name: "2048", exact: true }));
    await userEvent.click(page.getByRole("switch", { name: "包含来源" }));
    await userEvent.click(page.getByRole("switch", { name: "包含工具" }));
    await userEvent.click(page.getByRole("button", { name: "结构化输出模式" }));
    const schemaInput = page.getByLabelText("结构化输出模式 JSON Schema");
    await userEvent.fill(schemaInput, "{invalid");
    await expect.element(page.getByText(/JSON 语法无效/)).toBeVisible();
    await userEvent.clear(schemaInput);
    await userEvent.fill(
      schemaInput,
      '{"type":"object","properties":{"servicePort":{"type":"number"}}}',
    );
    await expect.element(page.getByText(/JSON 语法无效/)).not.toBeInTheDocument();

    // Right column: select tag "deploy", change tagsMatch to all_strict, exclude model mm-guide-1
    const tagInput = page.getByLabelText("反思标签");
    await userEvent.click(tagInput);
    await expect.element(page.getByRole("option", { name: /deploy/ })).toBeVisible();
    await userEvent.click(page.getByRole("option", { name: /deploy/ }));
    await userEvent.selectOptions(page.getByLabelText("标签匹配"), "all_strict");

    const excludeInput = page.getByLabelText("排除的心智模型");
    await userEvent.click(excludeInput);
    await expect
      .element(page.getByRole("option", { name: /T3 工作台开发与上线约定/ }))
      .toBeVisible();
    await userEvent.click(page.getByRole("option", { name: /T3 工作台开发与上线约定/ }));

    // Active advanced options badge reflects modified options
    expect(Number(document.querySelector('[data-reflect-options-badge="true"]')?.textContent)).toBe(
      7,
    );

    // Submit reflect and verify extended payload + structuredOutput JSON card
    await userEvent.fill(page.getByPlaceholder("输入问题…"), "返回结构化部署配置");
    await userEvent.click(page.getByRole("button", { name: "反思", exact: true }));

    await vi.waitFor(() => expect(reflectRequests).toHaveLength(1));
    expect(reflectRequests[0]).toEqual({
      environmentId: "env-local",
      bankId: "主工作区",
      query: "返回结构化部署配置",
      budget: "mid",
      factTypes: ["world", "experience", "observation"],
      maxTokens: 2048,
      includeFacts: false,
      includeToolCalls: false,
      tags: ["deploy"],
      tagsMatch: "all_strict",
      excludeMentalModelIds: ["mm-guide-1"],
      responseSchema: { type: "object", properties: { servicePort: { type: "number" } } },
    });

    await vi.waitFor(() => {
      const card = document.querySelector('[data-reflect-structured-output="true"]');
      expect(card).not.toBeNull();
      expect(card?.textContent).toContain('"servicePort": 3880');
      expect(card?.textContent).toContain('"restartT3": false');
    });

    // Toggling 「排除心智模型」 disables 「排除的心智模型」 multi-select
    await userEvent.click(page.getByRole("switch", { name: "排除心智模型" }));
    await expect.element(page.getByLabelText("排除的心智模型")).toBeDisabled();

    // Reset defaults restores all advanced params and hides badge
    await userEvent.click(page.getByRole("button", { name: "重置默认" }));
    expect(document.querySelector('[data-reflect-options-badge="true"]')).toBeNull();
    expect(useMemoryAssistStore.getState().prefs.reflect.maxTokens).toBe(4096);
    expect(useMemoryAssistStore.getState().prefs.reflect.tags).toEqual([]);
    expect(useMemoryAssistStore.getState().prefs.reflect.excludeMentalModels).toBe(false);
  });
});
