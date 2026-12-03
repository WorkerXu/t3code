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
  countActiveRecallOptions,
  formatMemorySummary,
  parseMemoryText,
  splitMemoryTags,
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
    bankPreferObservationsById: {},
    selectedByDraft: {},
    undoByDraft: {},
    matchByDraft: {},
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
        bankPreferObservationsById: {},
        selectedByDraft: {},
        undoByDraft: {},
        matchByDraft: {},
      });
    },
  };
}

const SAMPLE_BANKS = [
  {
    bankId: "coding-agent::t3-scratch",
    name: "coding-agent::t3-scratch",
    factCount: 113,
    lastWriteAt: "2026-12-02T07:37:48Z",
    updatedAt: "2026-12-02T07:37:48Z",
  },
  {
    bankId: "coding-agent::codexhost-workbench",
    name: "coding-agent::codexhost-workbench",
    factCount: 34,
    lastWriteAt: "2026-12-02T07:59:34Z",
    updatedAt: "2026-12-02T07:59:34Z",
  },
];

const SAMPLE_RECALL_RESULTS = Array.from({ length: 10 }, (_, idx) => ({
  id: `hs-mem-${idx + 1}`,
  bankId: "coding-agent::t3-scratch",
  type: idx % 2 === 0 ? "observation" : "world",
  text:
    idx === 0
      ? "REF-ID: conv:pref-1 用户偏好回复简洁直接，少用反引号。 | When: 2026-12-02 | Involving: user"
      : idx === 1
        ? "Hindsight 1.3.0 部署在本机 127.0.0.1:8888。"
        : `Hindsight 召回条目 #${idx + 1}`,
  context: idx === 0 ? "conversation between the user and you (the coding agent)" : null,
  entities: idx === 1 ? ["Hindsight"] : [],
  tags: idx === 0 ? ["preference", "gitlog-head:2effaa8123456789"] : [],
  occurredStart: "2026-12-02T00:00:00Z",
  occurredEnd: null,
  mentionedAt: "2026-12-02T08:00:00Z",
  documentId: `doc-${idx + 1}`,
  chunkId: idx === 0 ? "chunk-1" : null,
  chunkText: idx === 0 ? "原始分块：用户偏好回复简洁直接，像 Telegram 风格一样。" : null,
}));

function ComposerHarness({
  initialPrompt,
  onApply,
}: {
  readonly initialPrompt: string;
  readonly onApply: (next: string) => void;
}) {
  const [prompt, setPrompt] = useState(initialPrompt);
  const [pickerOpen, setPickerOpen] = useState(false);
  return (
    <SharedTooltipProvider>
      <div>
        <ComposerMemoryBar
          draftKey="draft-1"
          environmentId="env-local"
          prompt={prompt}
          projectCwd="/home/ubuntu/t3code"
          enabled
          onApplyOptimizedPrompt={(next) => {
            onApply(next);
            setPrompt(next);
          }}
          onOpenPicker={() => setPickerOpen(true)}
        />
        <input
          aria-label="测试输入框"
          value={prompt}
          onChange={(event) => setPrompt(event.target.value)}
        />
        <ComposerMemoryTriggerButton
          draftKey="draft-1"
          environmentId="env-local"
          prompt={prompt}
          projectCwd="/home/ubuntu/t3code"
          enabled
          onOpenPicker={() => setPickerOpen(true)}
        />
        {pickerOpen ? (
          <MemoryPickerDialog
            draftKey="draft-1"
            environmentId="env-local"
            projectCwd="/home/ubuntu/t3code"
            composerPrompt={prompt}
            onClose={() => setPickerOpen(false)}
          />
        ) : null}
      </div>
    </SharedTooltipProvider>
  );
}

describe("Hindsight Memory assist UI", () => {
  it("sanitizes REF-ID prefixes, trailing metadata, technical tags, advanced option counts, and @ mention copy", () => {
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

    expect(countActiveRecallOptions(DEFAULT_MEMORY_PREFS.recall, false)).toBe(0);
    expect(
      countActiveRecallOptions({ ...DEFAULT_MEMORY_PREFS.recall, types: ["observation"] }, false),
    ).toBe(1);

    const mentionItems = matchWorkbenchMentionMenuItems("hindsight");
    expect(mentionItems.some((item) => item.label === "Hindsight 记忆")).toBe(true);
    expect(matchWorkbenchMentionMenuItems("magpie").some((item) => item.source === "memory")).toBe(
      false,
    );
  });

  it("supports split chip interactions (title opens detail card, + selects, selected chip opens detail), advanced params, stacked Esc, optimize and undo", async () => {
    using env = stubEnvironment();
    const recallBodies: Array<Record<string, unknown>> = [];
    const optimizeBodies: Array<Record<string, unknown>> = [];

    env.fetchMock.mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/workbench/memory/banks")) {
        return jsonResponse({
          banks: SAMPLE_BANKS,
          suggestedBankId: null,
        });
      }
      if (url.includes("/api/workbench/memory/bank-config")) {
        return jsonResponse({
          bankId: "coding-agent::t3-scratch",
          recallPreferObservations: false,
        });
      }
      if (url.includes("/api/workbench/memory/recall")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        recallBodies.push(body);
        return jsonResponse({
          bankId: String(body.bankId),
          query: String(body.query),
          results: SAMPLE_RECALL_RESULTS,
          entitiesCount: 1,
          chunksCount: 1,
        });
      }
      if (url.includes("/api/workbench/memory/optimize")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        optimizeBodies.push(body);
        return jsonResponse({
          optimizedPrompt: "结合 Hindsight 本机部署信息与简洁回复偏好执行任务。",
          notes: "已融合 10 条记忆",
        });
      }
      return jsonResponse({ error: { code: "not_found", message: "not found" } }, 404);
    });

    const appliedPrompts: string[] = [];
    await using _screen = await render(
      <ComposerHarness
        initialPrompt="检查 Hindsight 记忆接入方案"
        onApply={(next) => appliedPrompts.push(next)}
      />,
    );

    // 1. Direct click uses simplified Chinese label "召回记忆"
    await page.getByRole("button", { name: "召回记忆" }).click();
    await vi.waitFor(() => {
      expect(recallBodies).toHaveLength(1);
    });
    expect(recallBodies[0]).toMatchObject({
      bankId: "coding-agent::t3-scratch",
      budget: "mid",
      maxTokens: 4096,
      types: ["world", "experience", "observation"],
      includeEntities: true,
      includeChunks: false,
    });
    await expect.element(page.getByText("召回 10")).toBeVisible();

    // 2. Clicking Recall chip title opens MemoryDetailDialog without auto-selecting
    await page.getByRole("button", { name: /^观察\s*用户偏好回复简洁直接/ }).click();
    const detailDialog = page.getByRole("dialog", { name: "记忆详情" });
    await expect.element(detailDialog).toBeVisible();
    await expect
      .element(detailDialog.getByText("用户偏好回复简洁直接，少用反引号。"))
      .toBeVisible();
    await expect.element(detailDialog.getByText("#preference")).toBeVisible();
    // Raw info is collapsed by default
    await expect.element(detailDialog.getByText(/gitlog-head:2effaa8/)).not.toBeInTheDocument();
    await detailDialog.getByRole("button", { name: "原始信息" }).click();
    await expect.element(detailDialog.getByText(/gitlog-head:2effaa8/)).toBeVisible();
    await expect.element(detailDialog.getByText(/原始分块：用户偏好回复简洁直接/)).toBeVisible();

    // Selecting inside detail card auto-closes the dialog
    await detailDialog.getByRole("button", { name: "选用", exact: true }).click();
    await expect.element(detailDialog).not.toBeInTheDocument();
    expect(useMemoryAssistStore.getState().getSelectedItems("draft-1")).toHaveLength(1);

    // Re-opening selected chip lets user unselect inside detail card
    await page.getByRole("button", { name: /^观察\s*用户偏好回复简洁直接/ }).click();
    await expect.element(detailDialog).toBeVisible();
    await expect
      .element(detailDialog.getByRole("button", { name: "取消选用", exact: true }))
      .toBeVisible();
    await detailDialog.getByRole("button", { name: "取消选用", exact: true }).click();
    expect(useMemoryAssistStore.getState().getSelectedItems("draft-1")).toHaveLength(0);
    await detailDialog.getByRole("button", { name: "关闭详情" }).click();
    await expect.element(detailDialog).not.toBeInTheDocument();

    // 3. Clicking "+" on a candidate chip selects directly, and clicking the selected chip opens enriched detail card
    await page.getByRole("button", { name: /选用 用户偏好回复简洁直接/ }).click();
    await expect.element(page.getByText("已选 1")).toBeVisible();
    await page.getByRole("button", { name: /^观察\s*用户偏好回复简洁直接/ }).click();
    await expect.element(page.getByRole("dialog", { name: "记忆详情" })).toBeVisible();
    await expect
      .element(page.getByRole("dialog", { name: "记忆详情" }).getByText("#preference"))
      .toBeVisible();
    await page.getByRole("button", { name: "关闭详情" }).click();

    // 4. Select all remaining items from the bar
    await page.getByRole("button", { name: "全选" }).click();
    await expect.element(page.getByText("已选 10")).toBeVisible();

    // 5. Open unified MemoryPickerDialog, open "高级", customize budget/types/maxTokens, run Recall
    await page.getByRole("button", { name: "打开记忆面板" }).click();
    const pickerDialog = page.getByRole("dialog", { name: "记忆面板" });
    await expect.element(pickerDialog).toBeVisible();
    await pickerDialog.getByRole("button", { name: "高", exact: true }).click();
    await pickerDialog.getByRole("button", { name: /高级/ }).click();
    await pickerDialog.getByRole("button", { name: "经历", exact: true }).click();
    await expect.element(pickerDialog.getByRole("button", { name: /高级\s*1/ })).toBeVisible();
    await pickerDialog.getByLabelText("最大令牌数").fill("8192");
    await expect.element(pickerDialog.getByRole("button", { name: /高级\s*2/ })).toBeVisible();
    await pickerDialog.getByRole("button", { name: "召回", exact: true }).click();

    await vi.waitFor(() => {
      expect(recallBodies).toHaveLength(2);
    });
    expect(recallBodies[1]).toMatchObject({
      budget: "high",
      maxTokens: 8192,
      types: ["world", "observation"],
    });

    // 6. Filter Recall results and click card body -> opens detail card on top of picker; Esc closes ONLY detail card
    await pickerDialog.getByPlaceholder("筛选结果…").fill("127.0.0.1");
    await expect.element(pickerDialog.getByText("1 / 10 条")).toBeVisible();
    await pickerDialog.getByRole("button", { name: /Hindsight 1\.3\.0 部署在本机/ }).click();
    await expect.element(page.getByRole("dialog", { name: "记忆详情" })).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByRole("dialog", { name: "记忆详情" })).not.toBeInTheDocument();
    await expect.element(pickerDialog).toBeVisible();

    // Checkbox in picker toggles selection independently of detail card
    await pickerDialog.getByRole("button", { name: "取消选择该记忆" }).click();
    expect(useMemoryAssistStore.getState().getSelectedItems("draft-1")).toHaveLength(9);
    await pickerDialog.getByRole("button", { name: "选择该记忆" }).click();
    expect(useMemoryAssistStore.getState().getSelectedItems("draft-1")).toHaveLength(10);

    // Close picker -> bar stays synced
    await pickerDialog.getByRole("button", { name: "完成" }).click();

    // 7. Optimize prompt sends all 10 item refs and supports undo
    await page.getByRole("button", { name: "优化提示词" }).click();
    await vi.waitFor(() => {
      expect(optimizeBodies).toHaveLength(1);
    });
    const optimizeItems = optimizeBodies[0]?.items;
    expect(Array.isArray(optimizeItems) ? optimizeItems.length : 0).toBe(10);
    await expect.element(page.getByText(/已优化提示词 · 已融合 10 条记忆/)).toBeVisible();
    expect(appliedPrompts[0]).toContain("Hindsight");

    await page.getByRole("button", { name: "撤销" }).click();
    expect(appliedPrompts[1]).toBe("检查 Hindsight 记忆接入方案");
    await expect.element(page.getByText("已选 10")).toBeVisible();

    // Clearing prompt empties selected items
    await page.getByLabelText("测试输入框").fill("");
    await expect.element(page.getByText("已选 10")).not.toBeInTheDocument();
  });

  it("exposes Recall-only UI without Reflect controls in trigger, bar, and picker", async () => {
    using env = stubEnvironment();
    env.fetchMock.mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/workbench/memory/banks")) {
        return jsonResponse({
          banks: SAMPLE_BANKS,
          suggestedBankId: "coding-agent::t3-scratch",
        });
      }
      if (url.includes("/api/workbench/memory/bank-config")) {
        return jsonResponse({
          bankId: "coding-agent::t3-scratch",
          recallPreferObservations: false,
        });
      }
      if (url.includes("/api/workbench/memory/recall")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return jsonResponse({
          bankId: String(body.bankId),
          query: String(body.query),
          results: [],
          entitiesCount: 0,
          chunksCount: 0,
        });
      }
      return jsonResponse({}, 404);
    });

    await using _screen = await render(
      <ComposerHarness initialPrompt="检查 Hindsight 召回界面" onApply={() => {}} />,
    );

    await expect.element(page.getByRole("button", { name: "召回记忆" })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "反思记忆" })).not.toBeInTheDocument();

    await page.getByRole("button", { name: "召回记忆" }).click();
    await expect.element(page.getByText("未找到相关记忆")).toBeVisible();
    await expect.element(page.getByRole("button", { name: "反思" })).not.toBeInTheDocument();

    await page.getByRole("button", { name: "打开记忆面板" }).click();
    const pickerDialog = page.getByRole("dialog", { name: "记忆面板" });
    await expect.element(pickerDialog).toBeVisible();
    await expect.element(pickerDialog.getByRole("tab", { name: "反思" })).not.toBeInTheDocument();
    await expect
      .element(pickerDialog.getByRole("button", { name: "召回", exact: true }))
      .toBeVisible();
    await pickerDialog.getByRole("button", { name: "完成" }).click();
  });
});
