import { ProviderDriverKind, ProviderInstanceId, type ModelSelection } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { deriveProviderInstanceEntries } from "../../providerInstances";
import { resolveMultipleModelTargets } from "./chatViewSend";

function provider(instanceId: string, driver: string, model: string) {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make(driver),
    enabled: true,
    installed: true,
    version: null,
    status: "ready" as const,
    auth: { status: "authenticated" as const },
    checkedAt: "2026-01-01T00:00:00.000Z",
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
    });

    expect(targets[0]).toEqual({
      error: "The provider for pi-model is not available in this build.",
    });
    expect(targets[1]).not.toHaveProperty("error");
  });
});
