import {
  ANTIGRAVITY_DEFAULT_MODEL,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type ServerProvider,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { AppModelOption } from "../../modelSelection";
import type { ProviderInstanceEntry } from "../../providerInstances";
import {
  buildAntigravityModelSelection,
  buildSkillDistillPayload,
  listAntigravityDistillModels,
  pickInitialAntigravityModel,
  readSavedSkillDistillFocus,
  resolveLatestStableRun,
  resolveSkillDistillTriggerState,
  writeSavedSkillDistillFocus,
} from "./skillDistillPrompt";

function makeProviderEntry(input: {
  readonly instanceId: string;
  readonly driverKind: "antigravity" | "codex" | "claudeAgent";
  readonly displayName: string;
  readonly enabled?: boolean;
  readonly status?: ServerProvider["status"];
  readonly models: ServerProvider["models"];
}): ProviderInstanceEntry {
  const instanceId = ProviderInstanceId.make(input.instanceId);
  const driverKind = ProviderDriverKind.make(input.driverKind);
  const status = input.status ?? "ready";
  const snapshot: ServerProvider = {
    driver: driverKind,
    instanceId,
    displayName: input.displayName,
    enabled: input.enabled ?? true,
    installed: true,
    version: "1.5.12",
    status,
    auth: { status: status === "ready" ? "authenticated" : "unauthenticated" },
    checkedAt: "2026-12-01T08:00:00.000Z",
    models: input.models,
    slashCommands: [],
    skills: [],
  };
  return {
    instanceId,
    driverKind,
    displayName: input.displayName,
    enabled: input.enabled ?? true,
    installed: true,
    status,
    isDefault: true,
    isAvailable: (input.enabled ?? true) && status !== "error" && status !== "disabled",
    snapshot,
    models: input.models,
  };
}

describe("skillDistillPrompt", () => {
  it("lists only enabled and sendable Antigravity models with reasoning options", () => {
    const agyEntry = makeProviderEntry({
      instanceId: "antigravity",
      driverKind: "antigravity",
      displayName: "Antigravity",
      models: [
        {
          slug: ANTIGRAVITY_DEFAULT_MODEL,
          name: "Default",
          isCustom: false,
          capabilities: null,
        },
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
                  { id: "low", label: "Low" },
                  { id: "high", label: "High", isDefault: true },
                  { id: "xhigh", label: "Extra High" },
                ],
              },
            ],
          },
        },
        {
          slug: "claude-opus-5-5",
          name: "Claude Opus 5.5",
          isCustom: false,
          capabilities: {
            optionDescriptors: [
              {
                id: "thought_level",
                label: "Thought level",
                type: "select",
                role: "reasoning",
                options: [
                  { id: "medium", label: "Medium", isDefault: true },
                  { id: "high", label: "High" },
                ],
              },
            ],
          },
        },
      ],
    });
    const codexEntry = makeProviderEntry({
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
    const disabledAgy = makeProviderEntry({
      instanceId: "antigravity-disabled",
      driverKind: "antigravity",
      displayName: "Antigravity Disabled",
      enabled: false,
      models: [
        {
          slug: "gemini-4-carbon",
          name: "Gemini 4 Carbon",
          isCustom: false,
          capabilities: null,
        },
      ],
    });

    const modelOptionsByInstance = new Map<ProviderInstanceId, ReadonlyArray<AppModelOption>>([
      [
        agyEntry.instanceId,
        [
          { slug: ANTIGRAVITY_DEFAULT_MODEL, name: "Default", isCustom: false },
          { slug: "gemini-4-neon", name: "Gemini 4 Neon", isCustom: false },
          { slug: "claude-opus-5-5", name: "Claude Opus 5.5", isCustom: false },
        ],
      ],
      [
        codexEntry.instanceId,
        [{ slug: "eshetang/gpt-6.2-astra", name: "GPT-6.2 Astra", isCustom: false }],
      ],
      [
        disabledAgy.instanceId,
        [{ slug: "gemini-4-carbon", name: "Gemini 4 Carbon", isCustom: false }],
      ],
    ]);

    const result = listAntigravityDistillModels({
      providerInstanceEntries: [codexEntry, agyEntry, disabledAgy],
      modelOptionsByInstance,
    });

    expect(result.unavailableReason).toBeNull();
    expect(result.options.map((item) => item.modelSlug)).toEqual([
      "gemini-4-neon",
      "claude-opus-5-5",
    ]);
    expect(result.options[0]?.reasoning?.optionId).toBe("thought_level");
    expect(result.options[0]?.reasoning?.defaultValue).toBe("high");

    const picked = pickInitialAntigravityModel(result.options, {
      instanceId: "antigravity",
      modelSlug: "claude-opus-5-5",
      reasoningValue: "high",
    });
    expect(picked.option?.modelSlug).toBe("claude-opus-5-5");
    expect(picked.reasoningValue).toBe("high");

    const selection = buildAntigravityModelSelection(picked.option!, picked.reasoningValue);
    expect(selection).toEqual({
      instanceId: ProviderInstanceId.make("antigravity"),
      model: "claude-opus-5-5",
      options: [{ id: "thought_level", value: "high" }],
    });
  });

  it("builds a non-slash prompt that embeds user focus, native thread context, cutoff run, html_render, and ask_question", () => {
    const payload = buildSkillDistillPayload({
      sourceThreadRef: {
        environmentId: EnvironmentId.make("env-local"),
        threadId: ThreadId.make("thread-video"),
      },
      sourceThreadTitle: "提取 voidJan 的 X 帖子视频",
      focus: "视频提取流程",
      targetMode: "learn-doc",
      cutoffRun: { id: RunId.make("run-7"), ordinal: 7 },
    });

    expect(payload.defaultPrompt.startsWith("/")).toBe(false);
    expect(payload.defaultPrompt).not.toContain("`");
    expect(payload.defaultPrompt).toContain("t3-context://v1/thread/thread_thread-video");
    expect(payload.defaultPrompt).toContain("截至第 7 轮");
    expect(payload.defaultPrompt).toContain("用户指定提取重点：视频提取流程");
    expect(payload.defaultPrompt).toContain(
      "/home/ubuntu/.config/magpie/library/skills/learn-doc/SKILL.md",
    );
    expect(payload.defaultPrompt).toContain(
      "/home/ubuntu/.config/magpie/library/skills/learn-doc/references/learn.md",
    );
    expect(payload.defaultPrompt).toContain("html_render");
    expect(payload.defaultPrompt).toContain("ask_question");

    for (const targetMode of ["auto", "learn-doc", "standalone"] as const) {
      const candidate = buildSkillDistillPayload({
        sourceThreadRef: {
          environmentId: EnvironmentId.make("env-local"),
          threadId: ThreadId.make("thread-video"),
        },
        sourceThreadTitle: "测试对话",
        focus: "发布流程",
        targetMode,
      });
      expect(candidate.defaultPrompt).not.toContain("`");
    }

    expect(payload.context?.records).toHaveLength(1);
    expect(payload.context?.records[0]).toMatchObject({
      kind: "thread",
      threadId: ThreadId.make("thread-video"),
      environmentId: EnvironmentId.make("env-local"),
    });
  });

  it("remembers and isolates saved focus per thread in localStorage", () => {
    const store = new Map<string, string>();
    const originalWindow = globalThis.window;
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        localStorage: {
          getItem: (key: string) => store.get(key) ?? null,
          setItem: (key: string, value: string) => {
            store.set(key, value);
          },
          removeItem: (key: string) => {
            store.delete(key);
          },
        },
      },
    });
    try {
      const threadA = {
        environmentId: EnvironmentId.make("env-local"),
        threadId: ThreadId.make("thread-a"),
      };
      const threadB = {
        environmentId: EnvironmentId.make("env-local"),
        threadId: ThreadId.make("thread-b"),
      };

      expect(readSavedSkillDistillFocus(threadA)).toBe("");
      writeSavedSkillDistillFocus(threadA, "视频提取流程");
      expect(readSavedSkillDistillFocus(threadA)).toBe("视频提取流程");
      expect(readSavedSkillDistillFocus(threadB)).toBe("");

      writeSavedSkillDistillFocus(threadA, "   ");
      expect(readSavedSkillDistillFocus(threadA)).toBe("");
    } finally {
      Object.defineProperty(globalThis, "window", {
        configurable: true,
        value: originalWindow,
      });
    }
  });

  it("resolves latest stable run and trigger availability cleanly", () => {
    const latest = resolveLatestStableRun([
      { id: RunId.make("r1"), ordinal: 1, status: "completed" },
      { id: RunId.make("r2"), ordinal: 2, status: "rolled_back" },
      { id: RunId.make("r3"), ordinal: 3, status: "running" },
    ]);
    expect(latest?.ordinal).toBe(1);

    expect(
      resolveSkillDistillTriggerState({
        isLocalWorkbenchEnv: true,
        isLiteralPendingAnswer: false,
        environmentUnavailable: false,
        routeKind: "server",
        canOperateThread: true,
        hasActiveThread: true,
        isSideChat: false,
        isSubagent: false,
        sideChatAvailable: true,
        sideChatDisabledReason: null,
        runs: [{ id: RunId.make("r1"), ordinal: 1, status: "running" }],
      }),
    ).toEqual({
      visible: true,
      disabledReason: "等待首轮对话完成后可沉淀技能",
    });

    expect(
      resolveSkillDistillTriggerState({
        isLocalWorkbenchEnv: true,
        isLiteralPendingAnswer: false,
        environmentUnavailable: false,
        routeKind: "server",
        canOperateThread: true,
        hasActiveThread: true,
        isSideChat: true,
        isSubagent: false,
        sideChatAvailable: false,
        sideChatDisabledReason: "Side chats cannot start side chats.",
        runs: [{ id: RunId.make("r1"), ordinal: 1, status: "completed" }],
      }),
    ).toEqual({
      visible: false,
      disabledReason: null,
    });
  });
});
