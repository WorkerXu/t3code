import { ProviderDriverKind, ProviderInstanceId, type ModelSelection } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { deriveProviderInstanceEntries } from "../../providerInstances";
import { resolveMultipleModelTargets } from "./chatViewSend";

function provider(
  instanceId: string,
  driver: string,
  model: string,
  showInteractionModeToggle?: boolean,
) {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make(driver),
    enabled: true,
    installed: true,
    version: null,
    status: "ready" as const,
    auth: { status: "authenticated" as const },
    checkedAt: "2026-01-01T00:00:00.000Z",
    ...(showInteractionModeToggle !== undefined ? { showInteractionModeToggle } : {}),
    models: [{ slug: model, name: `${model} model`, isCustom: false, capabilities: {} }],
    slashCommands: [],
    skills: [],
  };
}

describe("resolveMultipleModelTargets provider policy", () => {
  it("rejects a disallowed provider instance even when it is ready", () => {
    const entries = deriveProviderInstanceEntries([
      provider("pi", "pi", "pi-model"),
      provider("codex", "codex", "gpt"),
    ]);
    const targets = resolveMultipleModelTargets({
      selections: [
        {
          instanceId: ProviderInstanceId.make("pi"),
          model: "pi-model",
        } as unknown as ModelSelection,
        {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt",
        } as unknown as ModelSelection,
      ],
      providerInstanceEntries: entries,
      messageText: "hello",
      interactionMode: "default",
    });

    expect(targets[0]).toEqual({
      error: "The provider for pi-model is not available in this build.",
    });
    expect(targets[1]).not.toHaveProperty("error");
  });

  it("keeps plan interactionMode only for providers with showInteractionModeToggle: true", () => {
    const entries = deriveProviderInstanceEntries([
      provider("codex", "codex", "gpt", true),
      provider("antigravity", "antigravity", "ag-model", false),
    ]);
    const targets = resolveMultipleModelTargets({
      selections: [
        { instanceId: ProviderInstanceId.make("codex"), model: "gpt" },
        { instanceId: ProviderInstanceId.make("antigravity"), model: "ag-model" },
      ],
      providerInstanceEntries: entries,
      messageText: "hello",
      interactionMode: "plan",
    });

    expect(targets[0]).toMatchObject({ interactionMode: "plan" });
    expect(targets[1]).toMatchObject({ interactionMode: "default" });
  });
});
