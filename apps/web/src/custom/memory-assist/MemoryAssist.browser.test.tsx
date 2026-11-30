import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { SharedTooltipProvider } from "../../components/ui/shared-tooltip";
import { ComposerMemoryBar } from "./ComposerMemoryBar";
import { MemoryPickerDialog } from "./MemoryPickerDialog";
import { RememberMemoryDialog } from "./RememberMemoryDialog";
import { useMemoryAssistStore } from "./memoryAssistStore";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function stubEnvironment() {
  const fetchMock = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", fetchMock);
  useMemoryAssistStore.setState({ selectedByDraft: {}, undoByDraft: {}, revision: 0 });
  return {
    fetchMock,
    [Symbol.dispose]() {
      vi.unstubAllGlobals();
      useMemoryAssistStore.setState({ selectedByDraft: {}, undoByDraft: {}, revision: 0 });
    },
  };
}

const SAMPLE_MEMORIES = [
  {
    id: "m_name",
    text: "我的名字叫许涛，文末署名写许涛。",
    kind: "profile" as const,
    scope: "global",
    scopeLabel: "全局",
    tags: [],
    why: "个人署名规范",
    origin: "user" as const,
    status: "active" as const,
    pinned: true,
    created: "2026-11-30T10:00:00Z",
    updated: "2026-11-30T10:00:00Z",
    edited: "2026-11-30T10:00:00Z",
  },
  {
    id: "m_cron",
    text: "查 cron 进度：先登录 India 主机核对迁移记录与执行日志，再分模块汇总状态与积压情况。\n汇报需覆盖盘前新闻、文章采集和索引同步三个环节。",
    kind: "procedure" as const,
    scope: "project:dir:/home/ubuntu/t3code",
    scopeLabel: "t3code",
    tags: [],
    why: "多轮纠偏后定稿的排查步骤",
    origin: "user" as const,
    status: "active" as const,
    pinned: false,
    created: "2026-11-30T11:00:00Z",
    updated: "2026-11-30T11:30:00Z",
    edited: "2026-11-30T11:30:00Z",
  },
];

describe("Memory assist UI", () => {
  it("recalls suggestions silently, lets user pick memories, optimizes prompt, and supports undo", async () => {
    using env = stubEnvironment();
    env.fetchMock.mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/workbench/memory/recall")) {
        return jsonResponse({
          currentProjectKey: "dir:/home/ubuntu/t3code",
          semanticUsed: true,
          candidates: [
            {
              memory: SAMPLE_MEMORIES[0],
              matchKind: "keyword",
              matchedClauses: ["最后署名写入我的名字"],
              matchedTerms: ["署名", "名字"],
              scopeTier: "global",
              tentative: false,
            },
            {
              memory: SAMPLE_MEMORIES[1],
              matchKind: "keyword",
              matchedClauses: ["cron进度"],
              matchedTerms: ["cron", "进度"],
              scopeTier: "project",
              tentative: false,
            },
          ],
        });
      }
      if (url.includes("/api/workbench/memory/optimize")) {
        return jsonResponse({
          optimizedPrompt: "先登录 India 主机核对迁移记录汇报 cron 进度，最后署名写入：许涛。",
          notes: "已融合 cron 流程与署名",
        });
      }
      return jsonResponse({ error: { code: "not_found", message: "not found" } }, 404);
    });

    const appliedPrompts: string[] = [];
    await using _screen = await render(
      <SharedTooltipProvider>
        <ComposerMemoryBar
          draftKey="draft-1"
          environmentId="env-local"
          prompt="cron进度，最后署名写入我的名字"
          projectCwd="/home/ubuntu/t3code"
          enabled
          onApplyOptimizedPrompt={(next) => appliedPrompts.push(next)}
          onOpenPicker={() => undefined}
        />
      </SharedTooltipProvider>,
    );

    await expect.element(page.getByText("相关记忆")).toBeVisible();
    await expect.element(page.getByText(/我的名字叫许涛/)).toBeVisible();

    await page.getByRole("button", { name: /我的名字叫许涛/ }).click();
    await expect.element(page.getByText("已选记忆")).toBeVisible();

    await page.getByRole("button", { name: "优化提示词" }).click();
    await expect.element(page.getByText(/已优化提示词：已融合 cron 流程与署名/)).toBeVisible();
    expect(appliedPrompts[0]).toContain("许涛");

    await page.getByRole("button", { name: "撤销还原" }).click();
    expect(appliedPrompts[1]).toBe("cron进度，最后署名写入我的名字");
    await expect.element(page.getByText("已选记忆")).toBeVisible();
  });

  it("filters, expands, and selects memories in MemoryPickerDialog", async () => {
    using env = stubEnvironment();
    env.fetchMock.mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/workbench/memory/list")) {
        return jsonResponse({
          memories: SAMPLE_MEMORIES,
          projects: [
            {
              key: "dir:/home/ubuntu/t3code",
              name: "t3code",
              roots: ["/home/ubuntu/t3code"],
            },
          ],
          currentProjectKey: "dir:/home/ubuntu/t3code",
          semanticEnabled: true,
        });
      }
      return jsonResponse({}, 404);
    });

    let confirmed: readonly unknown[] = [];
    await using _screen = await render(
      <MemoryPickerDialog
        environmentId="env-local"
        projectCwd="/home/ubuntu/t3code"
        initialSelected={[]}
        onConfirm={(picked) => {
          confirmed = picked;
        }}
        onClose={() => undefined}
      />,
    );

    await expect.element(page.getByText("选择 Magpie 记忆")).toBeVisible();
    await expect.element(page.getByText("本地语义已就绪")).toBeVisible();
    await expect.element(page.getByText(/当前项目 · t3code/)).toBeVisible();

    await page.getByRole("button", { name: "展开全文" }).click();
    await expect.element(page.getByText("收起")).toBeVisible();

    await page.getByRole("button", { name: /查 cron 进度/ }).click();
    await page.getByRole("button", { name: "确定" }).click();
    expect(confirmed).toHaveLength(1);
  });

  it("drafts memory from conversation, shows similar memories, and saves to Magpie", async () => {
    using env = stubEnvironment();
    const savedBodies: unknown[] = [];
    env.fetchMock.mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/workbench/memory/list")) {
        return jsonResponse({
          memories: SAMPLE_MEMORIES,
          projects: [
            {
              key: "dir:/home/ubuntu/t3code",
              name: "t3code",
              roots: ["/home/ubuntu/t3code"],
            },
          ],
          currentProjectKey: "dir:/home/ubuntu/t3code",
          semanticEnabled: true,
        });
      }
      if (url.includes("/api/workbench/memory/draft")) {
        return jsonResponse({
          text: "查 cron 进度：先登录 India 主机核对迁移记录，再按模块汇总状态。",
          kind: "procedure",
          scope: "global",
          why: "用户在对话中确认的标准排查流程",
          fallback: false,
          error: null,
          similarMemories: [SAMPLE_MEMORIES[1]],
        });
      }
      if (url.includes("/api/workbench/memory/save")) {
        savedBodies.push(JSON.parse(String(init?.body ?? "{}")));
        return jsonResponse({ memory: SAMPLE_MEMORIES[1], updated: true });
      }
      return jsonResponse({}, 404);
    });

    await using _screen = await render(
      <RememberMemoryDialog
        environmentId="env-local"
        projectCwd="/home/ubuntu/t3code"
        targetText="本次 cron 进度一切正常"
        turns={[
          { role: "user", text: "帮我查一下 cron 进度" },
          { role: "assistant", text: "本次 cron 进度一切正常" },
        ]}
        onClose={() => undefined}
      />,
    );

    await expect.element(page.getByText("记住到 Magpie")).toBeVisible();
    await expect
      .element(page.getByLabelText("记忆正文"))
      .toHaveValue("查 cron 进度：先登录 India 主机核对迁移记录，再按模块汇总状态。");
    await expect.element(page.getByText(/发现相近的已有记忆/)).toBeVisible();

    await page.getByRole("button", { name: /做法 · t3code/ }).click();
    await page.getByRole("button", { name: "更新记忆" }).click();
    await expect.element(page.getByText("已更新 Magpie 中的该条记忆")).toBeVisible();
    expect(savedBodies[0]).toMatchObject({
      id: "m_cron",
      kind: "procedure",
      scope: "project:dir:/home/ubuntu/t3code",
    });
  });
});
