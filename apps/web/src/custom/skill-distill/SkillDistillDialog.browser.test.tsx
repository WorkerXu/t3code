import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type ServerProvider,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";

import type { AppModelOption } from "../../modelSelection";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { SkillDistillDialog } from "./SkillDistillDialog";
import type { LaunchSkillDistillSideChatInput } from "./useSkillDistillSideChat";

const launchMock = vi.fn<(input: LaunchSkillDistillSideChatInput) => Promise<boolean>>();

vi.mock("./useSkillDistillSideChat", () => ({
  useSkillDistillSideChat: () => ({
    dispatching: false,
    error: null,
    clearError: () => undefined,
    launch: launchMock,
  }),
}));

function makeEntry(input: {
  readonly instanceId: string;
  readonly driverKind: "antigravity" | "codex";
  readonly displayName: string;
  readonly models: ServerProvider["models"];
}): ProviderInstanceEntry {
  const instanceId = ProviderInstanceId.make(input.instanceId);
  const driverKind = ProviderDriverKind.make(input.driverKind);
  const snapshot: ServerProvider = {
    driver: driverKind,
    instanceId,
    displayName: input.displayName,
    enabled: true,
    installed: true,
    version: "1.5.12",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-01T08:00:00.000Z",
    models: input.models,
    slashCommands: [],
    skills: [],
  };
  return {
    instanceId,
    driverKind,
    displayName: input.displayName,
    enabled: true,
    installed: true,
    status: "ready",
    isDefault: true,
    isAvailable: true,
    snapshot,
    models: input.models,
  };
}

function resetDialogState() {
  window.localStorage.clear();
  launchMock.mockReset();
  launchMock.mockResolvedValue(true);
  return {
    [Symbol.dispose]() {
      window.localStorage.clear();
      launchMock.mockReset();
    },
  };
}

describe("SkillDistillDialog", () => {
  it("filters to Antigravity models only, previews and edits prompt, and launches a side chat", async () => {
    using _env = resetDialogState();
    const agyEntry = makeEntry({
      instanceId: "antigravity",
      driverKind: "antigravity",
      displayName: "Antigravity",
      models: [
        {
          slug: "gemini-4-neon",
          name: "Gemini 4 Neon",
          isCustom: false,
          capabilities: {
            optionDescriptors: [
              {
                id: "thought_level",
                label: "Thought level",
                type: "select",
                role: "reasoning",
                options: [
                  { id: "high", label: "High", isDefault: true },
                  { id: "xhigh", label: "Extra High" },
                ],
              },
            ],
          },
        },
        {
          slug: "gemini-pro-orchestrator-neon",
          name: "Orchestrator (Neon)",
          isCustom: false,
          capabilities: null,
        },
      ],
    });
    const codexEntry = makeEntry({
      instanceId: "codex",
      driverKind: "codex",
      displayName: "Codex",
      models: [
        {
          slug: "eshetang/gpt-6.2-astra",
          name: "GPT-6.2 Astra",
          isCustom: false,
          capabilities: null,
        },
      ],
    });
    const modelOptionsByInstance = new Map<ProviderInstanceId, ReadonlyArray<AppModelOption>>([
      [
        agyEntry.instanceId,
        [
          { slug: "gemini-4-neon", name: "Gemini 4 Neon", isCustom: false },
          { slug: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)", isCustom: false },
        ],
      ],
      [
        codexEntry.instanceId,
        [{ slug: "eshetang/gpt-6.2-astra", name: "GPT-6.2 Astra", isCustom: false }],
      ],
    ]);

    let closed = 0;
    await using _screen = await render(
      <SkillDistillDialog
        sourceThreadRef={{
          environmentId: EnvironmentId.make("env-local"),
          threadId: ThreadId.make("thread-video"),
        }}
        sourceThreadTitle="提取 voidJan 的 X 帖子视频"
        sourceThreadRuns={[{ id: RunId.make("run-7"), ordinal: 7, status: "completed" }]}
        runtimeMode="full-access"
        providerInstanceEntries={[codexEntry, agyEntry]}
        modelOptionsByInstance={modelOptionsByInstance}
        onClose={() => {
          closed += 1;
        }}
      />,
    );

    const modelSelect = page.getByLabelText("模型");
    await expect.element(modelSelect).toBeVisible();
    await expect.element(modelSelect).toHaveValue("antigravity::gemini-4-neon");
    expect((await modelSelect.element()).textContent).not.toContain("GPT-6.2 Astra");

    await page.getByLabelText("提取重点").fill("视频提取流程");
    await page.getByLabelText("思考深度").selectOptions("xhigh");
    await page.getByRole("button", { name: "合入 learn-doc" }).click();

    await page.getByRole("button", { name: /^提示词/ }).click();
    const promptArea = page.getByLabelText("沉淀提示词");
    await expect.element(promptArea).toBeVisible();
    const defaultValue = ((await promptArea.element()) as HTMLTextAreaElement).value;
    expect(defaultValue).toContain("用户指定提取重点：视频提取流程");
    expect(defaultValue).not.toContain("`");
    expect(defaultValue).toContain("html_render");
    expect(defaultValue).toContain("ask_question");

    await page.getByRole("button", { name: "开始沉淀" }).click();
    expect(launchMock).toHaveBeenCalledTimes(1);
    const call = launchMock.mock.calls[0]?.[0];
    expect(call?.modelSelection).toEqual({
      instanceId: ProviderInstanceId.make("antigravity"),
      model: "gemini-4-neon",
      options: [{ id: "thought_level", value: "xhigh" }],
    });
    expect(call?.text).toContain("用户指定提取重点：视频提取流程");
    expect(call?.context?.records).toHaveLength(1);
    expect(closed).toBe(1);
  });

  it("restores last focus for the same thread, clears cleanly, and isolates other threads", async () => {
    using _env = resetDialogState();
    const agyEntry = makeEntry({
      instanceId: "antigravity",
      driverKind: "antigravity",
      displayName: "Antigravity",
      models: [
        {
          slug: "gemini-4-neon",
          name: "Gemini 4 Neon",
          isCustom: false,
          capabilities: null,
        },
      ],
    });
    const modelOptionsByInstance = new Map<ProviderInstanceId, ReadonlyArray<AppModelOption>>([
      [agyEntry.instanceId, [{ slug: "gemini-4-neon", name: "Gemini 4 Neon", isCustom: false }]],
    ]);
    const threadA = {
      environmentId: EnvironmentId.make("env-local"),
      threadId: ThreadId.make("thread-a"),
    };
    const threadB = {
      environmentId: EnvironmentId.make("env-local"),
      threadId: ThreadId.make("thread-b"),
    };

    {
      await using _first = await render(
        <SkillDistillDialog
          sourceThreadRef={threadA}
          sourceThreadTitle="对话 A"
          sourceThreadRuns={[{ id: RunId.make("run-1"), ordinal: 1, status: "completed" }]}
          runtimeMode="full-access"
          providerInstanceEntries={[agyEntry]}
          modelOptionsByInstance={modelOptionsByInstance}
          onClose={() => undefined}
        />,
      );
      await page.getByLabelText("提取重点").fill("视频提取流程");
    }

    {
      await using _other = await render(
        <SkillDistillDialog
          sourceThreadRef={threadB}
          sourceThreadTitle="对话 B"
          sourceThreadRuns={[{ id: RunId.make("run-1"), ordinal: 1, status: "completed" }]}
          runtimeMode="full-access"
          providerInstanceEntries={[agyEntry]}
          modelOptionsByInstance={modelOptionsByInstance}
          onClose={() => undefined}
        />,
      );
      await expect.element(page.getByLabelText("提取重点")).toHaveValue("");
    }

    {
      await using _reopen = await render(
        <SkillDistillDialog
          sourceThreadRef={threadA}
          sourceThreadTitle="对话 A"
          sourceThreadRuns={[{ id: RunId.make("run-1"), ordinal: 1, status: "completed" }]}
          runtimeMode="full-access"
          providerInstanceEntries={[agyEntry]}
          modelOptionsByInstance={modelOptionsByInstance}
          onClose={() => undefined}
        />,
      );
      await expect.element(page.getByLabelText("提取重点")).toHaveValue("视频提取流程");
      await page.getByRole("button", { name: "清空" }).click();
      await expect.element(page.getByLabelText("提取重点")).toHaveValue("");
    }
  });

  it("shows an unavailable message and disables submission when no Antigravity model is enabled", async () => {
    using _env = resetDialogState();
    const codexEntry = makeEntry({
      instanceId: "codex",
      driverKind: "codex",
      displayName: "Codex",
      models: [
        {
          slug: "eshetang/gpt-6.2-astra",
          name: "GPT-6.2 Astra",
          isCustom: false,
          capabilities: null,
        },
      ],
    });

    await using _screen = await render(
      <SkillDistillDialog
        sourceThreadRef={{
          environmentId: EnvironmentId.make("env-local"),
          threadId: ThreadId.make("thread-video"),
        }}
        sourceThreadTitle="提取 voidJan 的 X 帖子视频"
        sourceThreadRuns={[{ id: RunId.make("run-7"), ordinal: 7, status: "completed" }]}
        runtimeMode="full-access"
        providerInstanceEntries={[codexEntry]}
        modelOptionsByInstance={
          new Map([
            [
              codexEntry.instanceId,
              [{ slug: "eshetang/gpt-6.2-astra", name: "GPT-6.2 Astra", isCustom: false }],
            ],
          ])
        }
        onClose={() => undefined}
      />,
    );

    await expect.element(page.getByText(/未启用 Antigravity 供应商/)).toBeVisible();
    await expect.element(page.getByRole("button", { name: "开始沉淀" })).toBeDisabled();
  });
});
