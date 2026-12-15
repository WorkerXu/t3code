import "~/index.css";
import {
  EnvironmentId,
  MessageId,
  type OrchestrationV2ProjectedTurnItem,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import {
  TimelineRowCtx,
  type TimelineRowSharedState,
} from "../../components/chat/timelineRowContext";
import { SharedTooltipProvider } from "../../components/ui/shared-tooltip";
import type { ChatMessage } from "../../types";
import { resetWorkbenchHealthCache } from "../skill-search/api";
import { matchWorkbenchMentionMenuItems } from "../workbench-mentions/mentionItems";
import { AssistantReflectButton } from "./AssistantReflectButton";
import { ComposerMemoryBar } from "./ComposerMemoryBar";
import { ComposerMemoryTriggerButton } from "./ComposerMemoryTriggerButton";
import { MemoryPickerDialog } from "./MemoryPickerDialog";
import {
  DEFAULT_MEMORY_PREFS,
  MEMORY_PREFS_STORAGE_KEY,
  formatMemorySummary,
  parseMemoryText,
  splitMemoryTags,
  turnReflectThreadKey,
  useConsumeTurnReflectOpen,
  useMemoryAssistStore,
} from "./memoryAssistStore";
import type { TurnReflectSnapshot } from "./turnContextExtractor";
import { clearMemoryBankOptionsCache, useMemoryBankOptions } from "./useMemoryBankOptions";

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
    banksScopeKey: null,
    resolvedBankForScope: null,
    suggestedBankId: null,
    lastProjectCwd: null,
    selectedByDraft: {},
    reflectByDraft: {},
    pendingTurnReflectRequest: null,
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
        banksScopeKey: null,
        resolvedBankForScope: null,
        suggestedBankId: null,
        lastProjectCwd: null,
        selectedByDraft: {},
        reflectByDraft: {},
        pendingTurnReflectRequest: null,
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

function ComposerHarness({
  initialPrompt,
  projectCwd = "/home/ubuntu/agent",
  threadId = "thread-1",
}: {
  readonly initialPrompt: string;
  readonly projectCwd?: string;
  readonly threadId?: string;
}) {
  const [prompt, setPrompt] = useState(initialPrompt);
  const [pickerOpen, setPickerOpen] = useState(false);

  useConsumeTurnReflectOpen({
    environmentId: "env-local",
    activeThreadId: threadId,
    draftKey: "draft-1",
    enabled: true,
    onOpenPicker: () => setPickerOpen(true),
  });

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
          onOpenPicker={() => {
            useMemoryAssistStore.getState().activateNormalReflect("draft-1");
            setPickerOpen(true);
          }}
        />
        {pickerOpen ? (
          <MemoryPickerDialog
            draftKey="draft-1"
            environmentId="env-local"
            projectCwd={projectCwd}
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
    // reflect button badge counts all selected items (3).
    await userEvent.click(page.getByRole("button", { name: "完成" }));
    await expect.element(page.getByRole("dialog", { name: "记忆反思" })).not.toBeInTheDocument();
    expect(document.querySelector('[data-memory-selected-count="true"]')?.textContent).toBe("3");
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

  it("opens turn-context reflect with read-only collapsible card, quick prompt pills without auto-submit, toggles, likely-current-turn badge, chip contextLabel, A->B abort preserving chips, and detach flow", async () => {
    using env = stubEnvironment();
    const reflectRequests: Array<Record<string, unknown>> = [];
    let abortedTurnARequest = false;
    let resolveSlowTurnAStarted: (() => void) | null = null;
    const slowTurnAStarted = new Promise<void>((resolve) => {
      resolveSlowTurnAStarted = resolve;
    });

    env.fetchMock.mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/workbench/memory/banks")) {
        return jsonResponse({ banks: SAMPLE_BANKS, suggestedBankId: "主工作区" });
      }
      if (url.includes("/api/workbench/memory/reflect")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        reflectRequests.push(body);
        if (body.query === "慢请求用于测试切换中止") {
          resolveSlowTurnAStarted?.();
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              abortedTurnARequest = true;
              reject(new DOMException("Aborted", "AbortError"));
            });
          });
        }
        const turnContext = body.turnContext as { contextLabel?: string } | undefined;
        return jsonResponse({
          reflectId: `ref-${String(reflectRequests.length)}`,
          bankId: String(body.bankId),
          query: String(body.query),
          contextLabel: turnContext?.contextLabel ?? null,
          text: "1. 历史规定不修改 apps/server。\n2. 建议补充 400 校验用例。",
          basedOn: {
            memories: [
              {
                id: "mem-current-turn",
                bankId: String(body.bankId),
                type: "experience",
                text: "本轮刚入库的对话片段",
                context: "刚入库",
                tags: [],
                occurredStart: "2026-12-08T01:02:00Z",
                occurredEnd: null,
                mentionedAt: "2026-12-08T01:02:00Z",
                documentId: "doc-new",
                chunkId: null,
              },
              {
                id: "mem-historical",
                bankId: String(body.bankId),
                type: "observation",
                text: "历史决策：前端定制仅放在 apps/web/src/custom。",
                context: "架构规范",
                tags: ["arch"],
                occurredStart: "2026-12-02T00:00:00Z",
                occurredEnd: null,
                mentionedAt: "2026-12-02T08:00:00Z",
                documentId: "doc-old",
                chunkId: null,
              },
            ],
            mentalModels: [],
            directives: [],
          },
          usage: null,
          trace: null,
        });
      }
      return jsonResponse({ error: { code: "not_found", message: "not found" } }, 404);
    });

    const snapshotA: TurnReflectSnapshot = {
      contextKey: "thread-1:item-a",
      contextLabel: "针对：实现带本轮上下文反思",
      userPrompt: "请实现助手回答上的带本轮上下文反思功能",
      userFollowUps: ["同时兼容 Fork 继承前缀"],
      assistantAnswer: "已完成 Sidecar 提示词组装与 Web 弹窗卡片。",
      changedFiles: [
        {
          path: "workbench-sidecar/src/memory/turnContextPrompt.ts",
          kind: "added",
          additions: 180,
          deletions: 0,
        },
        {
          path: "apps/web/src/custom/memory-assist/MemoryPickerDialog.tsx",
          kind: "modified",
          additions: 95,
          deletions: 6,
        },
      ],
      interrupted: true,
      incomplete: false,
      filesIncomplete: true,
      turnStartedAt: "2026-12-08T01:00:00Z",
    };

    const snapshotB: TurnReflectSnapshot = {
      contextKey: "thread-1:item-b",
      contextLabel: "针对：排查数据库连接池",
      userPrompt: "",
      userFollowUps: [],
      assistantAnswer: "建议保持 statev2.sqlite 只读模式。",
      changedFiles: [],
      interrupted: false,
      incomplete: true,
      filesIncomplete: false,
      turnStartedAt: "2026-12-08T01:20:00Z",
    };

    await using _screen = await render(<ComposerHarness initialPrompt="" />);

    // 1. Dispatch one-shot turn reflect request for Response A
    useMemoryAssistStore
      .getState()
      .requestTurnReflect(turnReflectThreadKey("env-local", "thread-1"), snapshotA);

    await expect.element(page.getByRole("dialog", { name: "记忆反思" })).toBeVisible();
    await vi.waitFor(() =>
      expect(page.getByRole("combobox", { name: "选择记忆库" }).element()).toHaveValue("主工作区"),
    );

    // Context card is read-only (no textarea inside card), displays label & status badges
    const contextCard = document.querySelector('[data-turn-context-card="true"]');
    expect(contextCard).not.toBeNull();
    expect(contextCard?.querySelector("textarea")).toBeNull();
    await expect.element(page.getByText("已带入本轮上下文")).toBeVisible();
    await expect.element(page.getByText("针对：实现带本轮上下文反思")).toBeVisible();
    await expect.element(page.getByText("已中断")).toBeVisible();
    await expect.element(page.getByText("文件列表不完整")).toBeVisible();

    // Expand read-only preview & toggle 含改动文件 off -> char count shrinks
    const charsBefore = Number(
      document
        .querySelector('[data-turn-context-chars="true"]')
        ?.textContent?.replace(/[^\d]/gu, ""),
    );
    await userEvent.click(page.getByRole("button", { name: "展开" }));
    expect(document.querySelector('[data-turn-context-preview="true"]')).not.toBeNull();
    await expect.element(page.getByText("请实现助手回答上的带本轮上下文反思功能")).toBeVisible();
    await expect.element(page.getByText(/同时兼容 Fork 继承前缀/)).toBeVisible();
    await expect
      .element(page.getByText(/workbench-sidecar\/src\/memory\/turnContextPrompt\.ts/))
      .toBeVisible();

    await userEvent.click(page.getByRole("switch", { name: "含改动文件 (2)" }));
    const charsAfter = Number(
      document
        .querySelector('[data-turn-context-chars="true"]')
        ?.textContent?.replace(/[^\d]/gu, ""),
    );
    expect(charsAfter).toBeLessThan(charsBefore);
    await userEvent.click(page.getByRole("button", { name: "收起" }));

    // 2. Quick prompt pills appear when empty; clicking ONLY fills input and does NOT auto-submit
    await expect.element(page.getByRole("button", { name: "这轮遗漏了什么吗？" })).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "历史上我是怎么处理的？" }))
      .toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "和项目既有规范或决策有冲突吗？" }))
      .toBeVisible();

    await userEvent.click(page.getByRole("button", { name: "这轮遗漏了什么吗？" }));
    const questionInput = page.getByPlaceholder("输入问题…");
    await expect.element(questionInput).toHaveValue("这轮遗漏了什么吗？");
    expect(reflectRequests).toHaveLength(0);
    expect(document.querySelector('[data-turn-context-quick-prompts="true"]')).toBeNull();

    // 3. Submit reflect -> sends trimmed turnContext (changedFiles omitted because toggled off!)
    await userEvent.click(page.getByRole("button", { name: "反思", exact: true }));
    await vi.waitFor(() => expect(reflectRequests).toHaveLength(1));
    expect(reflectRequests[0]).toMatchObject({
      environmentId: "env-local",
      bankId: "主工作区",
      query: "这轮遗漏了什么吗？",
      turnContext: {
        contextLabel: "针对：实现带本轮上下文反思",
        userPrompt: "请实现助手回答上的带本轮上下文反思功能",
        userFollowUps: ["同时兼容 Fork 继承前缀"],
        assistantAnswer: "已完成 Sidecar 提示词组装与 Web 弹窗卡片。",
        interrupted: true,
      },
    });
    expect(
      (reflectRequests[0]!.turnContext as Record<string, unknown>).changedFiles,
    ).toBeUndefined();

    // 4. Evidence「疑似本轮」badge marks ONLY the memory with mentionedAt >= turnStartedAt
    await expect.element(page.getByText("疑似本轮")).toBeVisible();
    expect(document.body.textContent?.match(/疑似本轮/gu)).toHaveLength(1);

    // 5. Select reflect answer -> chip title includes contextLabel
    await userEvent.click(page.getByRole("button", { name: "附带反思回答" }));
    const selectedAfterA = useMemoryAssistStore.getState().getSelectedItems("draft-1");
    expect(selectedAfterA).toHaveLength(1);
    expect(selectedAfterA[0]?.title).toBe("这轮遗漏了什么吗？（针对：实现带本轮上下文反思）");

    // 6. Detach turn context -> removes card, keeps result with detached hint, next submit is plain
    await userEvent.click(page.getByRole("button", { name: "移除本轮上下文" }));
    expect(document.querySelector('[data-turn-context-card="true"]')).toBeNull();
    await expect.element(page.getByText("基于已移除的本轮上下文")).toBeVisible();
    await expect.element(page.getByText("疑似本轮")).toBeVisible();

    await userEvent.clear(questionInput);
    await userEvent.fill(questionInput, "普通反思问题");
    await userEvent.click(page.getByRole("button", { name: "反思", exact: true }));
    await vi.waitFor(() => expect(reflectRequests).toHaveLength(2));
    expect(reflectRequests[1]!.turnContext).toBeUndefined();
    expect(document.querySelector('[data-turn-context-detached-hint="true"]')).toBeNull();

    // 7. Re-activate A, start a slow reflect, then switch to Response B -> aborts A, clears old result/query, keeps selected chip!
    useMemoryAssistStore
      .getState()
      .requestTurnReflect(turnReflectThreadKey("env-local", "thread-1"), snapshotA);
    await expect.element(page.getByText("针对：实现带本轮上下文反思")).toBeVisible();
    await userEvent.fill(questionInput, "慢请求用于测试切换中止");
    await userEvent.click(page.getByRole("button", { name: "反思", exact: true }));
    await slowTurnAStarted;

    useMemoryAssistStore
      .getState()
      .requestTurnReflect(turnReflectThreadKey("env-local", "thread-1"), snapshotB);

    await vi.waitFor(() => expect(abortedTurnARequest).toBe(true));
    await expect.element(page.getByText("针对：排查数据库连接池")).toBeVisible();
    await expect.element(page.getByText("未找到本轮提问")).toBeVisible();
    await expect.element(questionInput).toHaveValue("");
    expect(useMemoryAssistStore.getState().reflectByDraft["draft-1"]?.result).toBeNull();
    // Previously selected chip from Turn A is preserved!
    expect(useMemoryAssistStore.getState().getSelectedItems("draft-1")).toHaveLength(1);
    expect(useMemoryAssistStore.getState().getSelectedItems("draft-1")[0]?.title).toBe(
      "这轮遗漏了什么吗？（针对：实现带本轮上下文反思）",
    );
  });

  it("discards stale cross-project ensureBanks responses so Project A never overwrites Project B bank scope", async () => {
    using env = stubEnvironment();
    const deferredA = Promise.withResolvers<Response>();
    const deferredB = Promise.withResolvers<Response>();

    env.fetchMock.mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("project-a")) {
        return deferredA.promise;
      }
      if (url.includes("project-b")) {
        return deferredB.promise;
      }
      return jsonResponse({ banks: SAMPLE_BANKS, suggestedBankId: null });
    });

    const store = useMemoryAssistStore.getState();
    const promiseA = store.ensureBanks("env-local", { projectCwd: "/work/project-a" });
    const promiseB = store.ensureBanks("env-local", { projectCwd: "/work/project-b" });

    // Project B resolves first
    deferredB.resolve(jsonResponse({ banks: SAMPLE_BANKS, suggestedBankId: "coding-agent::demo" }));
    expect(await promiseB).toBe("coding-agent::demo");

    // Stale Project A resolves later and MUST be ignored
    deferredA.resolve(jsonResponse({ banks: SAMPLE_BANKS, suggestedBankId: "主工作区" }));
    expect(await promiseA).toBeNull();

    const finalState = useMemoryAssistStore.getState();
    expect(finalState.resolvedBankForScope?.bankId).toBe("coding-agent::demo");
    expect(finalState.prefs.bankId).toBe("coding-agent::demo");
  });

  it("shows AssistantReflectButton only on local workbench completed/interrupted assistant rows with reply capability and dispatches turn reflect request on click", async () => {
    using env = stubEnvironment();
    resetWorkbenchHealthCache();

    env.fetchMock.mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/workbench/health")) {
        return jsonResponse({
          ok: true,
          pid: 1234,
          uptimeMs: 5000,
          localEnvironmentId: "env-local",
        });
      }
      return jsonResponse({ error: { code: "not_found", message: "not found" } }, 404);
    });

    const threadId = ThreadId.make("thread-btn");
    const envLocal = EnvironmentId.make("env-local");
    const envRemote = EnvironmentId.make("env-remote");
    const itemId = TurnItemId.make("item-assistant-1");
    const projectedItem: OrchestrationV2ProjectedTurnItem = {
      position: 1,
      visibility: "local",
      sourceThreadId: threadId,
      sourceItemId: itemId,
      item: {
        type: "assistant_message",
        id: itemId,
        threadId,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "completed",
        title: null,
        startedAt: DateTime.makeUnsafe("2026-12-08T01:00:00Z"),
        completedAt: DateTime.makeUnsafe("2026-12-08T01:00:05Z"),
        updatedAt: DateTime.makeUnsafe("2026-12-08T01:00:05Z"),
        messageId: MessageId.make("msg-1"),
        text: "这是助手回答正文。",
        streaming: false,
      },
    };
    const baseMessage: ChatMessage = {
      id: MessageId.make("msg-1"),
      role: "assistant",
      runId: null,
      text: "这是助手回答正文。",
      createdAt: "2026-12-08T01:00:00Z",
      updatedAt: "2026-12-08T01:00:05Z",
      streaming: false,
    };

    const makeCtx = (overrides: Partial<TimelineRowSharedState>): TimelineRowSharedState =>
      ({
        threadRef: { environmentId: envLocal, threadId },
        activeThreadEnvironmentId: envLocal,
        onReplyToResponse: () => true,
        ...overrides,
      }) as TimelineRowSharedState;

    // Local env + non-streaming + reply enabled -> visible and dispatches requestTurnReflect
    {
      await using _screen = await render(
        <SharedTooltipProvider>
          <TimelineRowCtx value={makeCtx({})}>
            <AssistantReflectButton message={baseMessage} projectedItem={projectedItem} />
          </TimelineRowCtx>
        </SharedTooltipProvider>,
      );
      const btn = page.getByRole("button", { name: "带本轮上下文反思" });
      await expect.element(btn).toBeVisible();
      await userEvent.click(btn);

      const pending = useMemoryAssistStore.getState().pendingTurnReflectRequest;
      expect(pending?.threadKey).toBe(turnReflectThreadKey("env-local", "thread-btn"));
      expect(pending?.snapshot.contextKey).toBe("thread-btn:item-assistant-1");
      expect(pending?.snapshot.assistantAnswer).toBe("这是助手回答正文。");
    }

    // Remote env -> hidden
    {
      await using _screen = await render(
        <SharedTooltipProvider>
          <TimelineRowCtx
            value={makeCtx({
              threadRef: { environmentId: envRemote, threadId },
              activeThreadEnvironmentId: envRemote,
            })}
          >
            <AssistantReflectButton message={baseMessage} projectedItem={projectedItem} />
          </TimelineRowCtx>
        </SharedTooltipProvider>,
      );
      await expect
        .element(page.getByRole("button", { name: "带本轮上下文反思" }))
        .not.toBeInTheDocument();
    }

    // Guest/read-only (onReplyToResponse undefined) or streaming -> hidden
    {
      await using _screen = await render(
        <SharedTooltipProvider>
          <TimelineRowCtx value={makeCtx({ onReplyToResponse: undefined })}>
            <AssistantReflectButton message={baseMessage} projectedItem={projectedItem} />
          </TimelineRowCtx>
        </SharedTooltipProvider>,
      );
      await expect
        .element(page.getByRole("button", { name: "带本轮上下文反思" }))
        .not.toBeInTheDocument();
    }
    resetWorkbenchHealthCache();
  });

  it("aborts in-flight bank-options requests on bank switch and preserves stale cache when background SWR fails", async () => {
    using env = stubEnvironment();
    let abortedBankA = false;
    let bankBFetchCount = 0;
    const bankADeferred = Promise.withResolvers<Response>();
    const bankBFirstDeferred = Promise.withResolvers<Response>();

    env.fetchMock.mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/workbench/memory/bank-options")) {
        const parsed = new URL(url, "http://127.0.0.1");
        const targetBank = parsed.searchParams.get("bankId");
        if (targetBank === "bank-a") {
          init?.signal?.addEventListener("abort", () => {
            abortedBankA = true;
          });
          return bankADeferred.promise;
        }
        if (targetBank === "bank-b") {
          bankBFetchCount += 1;
          if (bankBFetchCount === 1) {
            return bankBFirstDeferred.promise;
          }
          return jsonResponse({ error: { code: "hindsight_unreachable", message: "down" } }, 502);
        }
      }
      return jsonResponse({ error: { code: "not_found", message: "not found" } }, 404);
    });

    function BankOptionsProbe({
      bankId,
      enabled,
      staleTimeMs = 0,
    }: {
      readonly bankId: string;
      readonly enabled: boolean;
      readonly staleTimeMs?: number;
    }) {
      const { data, loading } = useMemoryBankOptions("env-local", bankId, enabled, {
        staleTimeMs,
      });
      return (
        <div>
          <span data-probe-loading={String(loading)}>{loading ? "loading" : "ready"}</span>
          <span data-probe-tags="true">{(data?.tags ?? []).map((t) => t.tag).join(",")}</span>
        </div>
      );
    }

    await using screen = await render(<BankOptionsProbe bankId="bank-a" enabled />);
    await expect.element(page.getByText("loading")).toBeVisible();

    // Switch to bank-b before bank-a resolves -> bank-a is aborted
    await screen.rerender(<BankOptionsProbe bankId="bank-b" enabled />);
    await vi.waitFor(() => expect(abortedBankA).toBe(true));

    // Resolve bank-b first, then late bank-a response must never overwrite bank-b
    bankBFirstDeferred.resolve(
      jsonResponse({
        bankId: "bank-b",
        tags: [{ tag: "repo:t3code", memoryCount: 1, mentalModelCount: 0, count: 1 }],
        mentalModels: [],
      }),
    );
    await vi.waitFor(() =>
      expect(document.querySelector('[data-probe-tags="true"]')?.textContent).toBe("repo:t3code"),
    );

    bankADeferred.resolve(
      jsonResponse({
        bankId: "bank-a",
        tags: [{ tag: "stale-bank-a-tag", memoryCount: 99, mentalModelCount: 0, count: 99 }],
        mentalModels: [],
      }),
    );
    expect(document.querySelector('[data-probe-tags="true"]')?.textContent).toBe("repo:t3code");

    // Re-enable bank-b triggers SWR which fails with 502 -> stale cached tag is preserved
    await screen.rerender(<BankOptionsProbe bankId="bank-b" enabled={false} />);
    await screen.rerender(<BankOptionsProbe bankId="bank-b" enabled />);
    await vi.waitFor(() => expect(bankBFetchCount).toBe(2));
    expect(document.querySelector('[data-probe-tags="true"]')?.textContent).toBe("repo:t3code");
  });

  it("groups reflect tag selector by semantics, hides gitlog-head cursors by default, filters via group pills, reveals cursors via toggle or search, and submits raw tag values", async () => {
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
            { tag: "gitlog-head:abcdef1234567890", count: 1 },
            { tag: "survey-state:main", count: 1 },
            { tag: "source:git", count: 15 },
            { tag: "deploy", count: 9 },
            { tag: "knowledge:convention", count: 5 },
            { tag: "knowledge:decision", count: 0 },
            { tag: "repo:t3code", count: 12 },
            { tag: "repo:agent", count: 2 },
            { tag: "repo:product-hub", count: 0 },
          ],
          mentalModels: [{ id: "mm-guide-1", name: "T3 工作台开发与上线约定", isPage: true }],
        });
      }
      if (url.includes("/api/workbench/memory/reflect")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        reflectRequests.push(body);
        return jsonResponse({
          reflectId: "ref-grouped-1",
          bankId: String(body.bankId),
          query: String(body.query),
          text: "已按标签分组过滤完成反思。",
          basedOn: { memories: [], mentalModels: [], directives: [] },
          usage: null,
          trace: null,
        });
      }
      return jsonResponse({ error: { code: "not_found", message: "not found" } }, 404);
    });

    await using _screen = await render(<ComposerHarness initialPrompt="" />);
    await userEvent.click(page.getByRole("button", { name: "记忆反思" }));
    await vi.waitFor(() =>
      expect(page.getByRole("combobox", { name: "选择记忆库" }).element()).toHaveValue("主工作区"),
    );

    await userEvent.click(page.getByRole("button", { name: /选项/ }));
    const tagInput = page.getByLabelText("反思标签");
    await userEvent.click(tagInput);

    // Wait for grouped options to render; internal gitlog/survey cursors MUST be hidden by default
    await expect.element(page.getByRole("option", { name: /repo:agent/ })).toBeVisible();
    const portalEl = document.querySelector<HTMLElement>(
      '[data-multi-select-portal="reflect-tags"]',
    );
    expect(portalEl).not.toBeNull();
    expect(
      portalEl?.querySelector('[data-multi-select-option="gitlog-head:abcdef1234567890"]'),
    ).toBeNull();
    expect(portalEl?.querySelector('[data-multi-select-option="survey-state:main"]')).toBeNull();

    // Group headers appear in priority order and repo:agent is pinned first with Chinese sublabel
    const groupHeaders = [
      ...(portalEl?.querySelectorAll("[data-multi-select-group-header]") ?? []),
    ].map((el) => el.getAttribute("data-multi-select-group-header"));
    expect(groupHeaders).toEqual(["repo", "knowledge", "custom", "source"]);
    const renderedOptionValues = [
      ...(portalEl?.querySelectorAll("[data-multi-select-option]") ?? []),
    ].map((el) => el.getAttribute("data-multi-select-option"));
    expect(renderedOptionValues[0]).toBe("repo:agent");
    expect(
      portalEl?.querySelector('[data-multi-select-option="repo:agent"]')?.textContent,
    ).toContain("全局 / 工作区根");

    // Top group filter pills narrow options immediately and switch back to 全部
    await userEvent.click(portalEl!.querySelector('[data-multi-select-group-tab="repo"]')!);
    expect(
      [...(portalEl?.querySelectorAll("[data-multi-select-option]") ?? [])].map((el) =>
        el.getAttribute("data-multi-select-option"),
      ),
    ).toEqual(["repo:agent", "repo:t3code", "repo:product-hub"]);
    expect(
      portalEl?.querySelector('[data-multi-select-option="repo:product-hub"]')?.textContent,
    ).toContain("已配置");

    await userEvent.click(portalEl!.querySelector('[data-multi-select-group-tab="knowledge"]')!);
    expect(
      [...(portalEl?.querySelectorAll("[data-multi-select-option]") ?? [])].map((el) =>
        el.getAttribute("data-multi-select-option"),
      ),
    ).toEqual(["knowledge:convention", "knowledge:decision"]);
    expect(
      portalEl?.querySelector('[data-multi-select-option="knowledge:convention"]')?.textContent,
    ).toContain("开发约定");

    await userEvent.click(portalEl!.querySelector('[data-multi-select-group-tab="all"]')!);
    expect(portalEl?.querySelector('[data-multi-select-option="deploy"]')).not.toBeNull();

    // Keyboard navigation skips sticky group headers across repo -> knowledge boundary
    await userEvent.keyboard("{ArrowDown}{ArrowDown}{ArrowDown}{ArrowDown}{Enter}");
    expect(document.querySelector('[data-multi-select-chip="knowledge:decision"]')).not.toBeNull();
    await userEvent.click(page.getByRole("button", { name: "移除 knowledge:decision" }));
    expect(document.querySelector('[data-multi-select-chip="knowledge:decision"]')).toBeNull();

    // Footer toggle reveals internal cursor tags and collapses them back
    const toggleHiddenBtn = portalEl!.querySelector<HTMLButtonElement>(
      '[data-multi-select-toggle-hidden="true"]',
    );
    expect(toggleHiddenBtn?.textContent).toContain("显示系统游标 (2)");
    await userEvent.click(toggleHiddenBtn!);
    await expect
      .element(page.getByRole("option", { name: /gitlog-head:abcdef1234567890/ }))
      .toBeVisible();
    expect(toggleHiddenBtn?.textContent).toContain("收起系统游标 (2)");
    await userEvent.click(toggleHiddenBtn!);
    expect(
      portalEl?.querySelector('[data-multi-select-option="gitlog-head:abcdef1234567890"]'),
    ).toBeNull();

    // Typing "gitlog" automatically reveals matching hidden cursor tag and allows selecting it
    await userEvent.fill(tagInput, "gitlog");
    await expect
      .element(page.getByRole("option", { name: /gitlog-head:abcdef1234567890/ }))
      .toBeVisible();
    await userEvent.click(page.getByRole("option", { name: /gitlog-head:abcdef1234567890/ }));

    // Typing Chinese sublabel matches knowledge tag and selects its original raw value
    await userEvent.fill(tagInput, "开发约定");
    await expect.element(page.getByRole("option", { name: /knowledge:convention/ })).toBeVisible();
    await userEvent.click(page.getByRole("option", { name: /knowledge:convention/ }));

    // Select a repo tag and verify ungrouped mental model selector stays flat (no group tabs)
    await userEvent.fill(tagInput, "t3code");
    await userEvent.click(page.getByRole("option", { name: /repo:t3code/ }));
    await userEvent.keyboard("{Escape}");
    expect(document.querySelector('[data-multi-select-portal="reflect-tags"]')).toBeNull();

    await userEvent.click(page.getByLabelText("排除的心智模型"));
    const mmPortal = document.querySelector('[data-multi-select-portal="reflect-exclude-models"]');
    expect(mmPortal).not.toBeNull();
    expect(mmPortal?.querySelector('[data-multi-select-group-tabs="true"]')).toBeNull();
    await userEvent.keyboard("{Escape}");

    // Submit reflect and verify exact original tag values are sent
    await userEvent.fill(page.getByPlaceholder("输入问题…"), "验证分组标签提交");
    await userEvent.click(page.getByRole("button", { name: "反思", exact: true }));
    await vi.waitFor(() => expect(reflectRequests).toHaveLength(1));
    expect(reflectRequests[0]?.tags).toEqual([
      "gitlog-head:abcdef1234567890",
      "knowledge:convention",
      "repo:t3code",
    ]);
  });
});
