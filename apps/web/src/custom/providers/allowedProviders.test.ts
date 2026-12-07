import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import { createModelSelection } from "@t3tools/shared/model";
import { describe, expect, it } from "vite-plus/test";

import { disallowedProviderSendBlock } from "../../components/chat/composerSend.logic";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import {
  filterAllowedAgentMcpServers,
  filterAllowedProviderDefinitions,
  filterAllowedProviderInstanceEntries,
  filterAllowedProviders,
  isAllowedProviderDriver,
  resolveAllowedDirectModelSelection,
  resolveProviderDriverForInstance,
} from "./allowedProviders";

const DISALLOWED = [
  "acpRegistry",
  "cursor",
  "fx",
  "grok",
  "kiro",
  "muse",
  "opencode",
  "pi",
] as const;

function serverProvider(driver: string): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(driver),
    driver: ProviderDriverKind.make(driver),
    displayName: driver,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
  } as ServerProvider;
}

describe("provider allowlist", () => {
  it("accepts only the three shipped drivers", () => {
    for (const driver of ["antigravity", "codex", "claudeAgent"]) {
      expect(isAllowedProviderDriver(driver)).toBe(true);
    }
    for (const driver of DISALLOWED) {
      expect(isAllowedProviderDriver(driver)).toBe(false);
    }
    expect(isAllowedProviderDriver(null)).toBe(false);
    expect(isAllowedProviderDriver(undefined)).toBe(false);
  });

  it("drops configured disallowed instances without consulting a managed policy", () => {
    const providers = [
      serverProvider("codex"),
      ...DISALLOWED.map((driver) => serverProvider(driver)),
    ];
    const filtered = filterAllowedProviders(providers);
    expect(filtered.map((provider) => provider.driver)).toEqual(["codex"]);

    const entries = filterAllowedProviderInstanceEntries(deriveProviderInstanceEntries(providers));
    expect(entries.map((entry) => entry.driverKind)).toEqual(["codex"]);

    const definitions = filterAllowedProviderDefinitions(
      providers.map((provider) => ({ driverKind: provider.driver })),
    );
    expect(definitions.map((definition) => definition.driverKind)).toEqual(["codex"]);
  });

  it("returns empty collections when no shipped provider is configured", () => {
    const providers = DISALLOWED.map((driver) => serverProvider(driver));
    expect(filterAllowedProviders(providers)).toEqual([]);
    expect(filterAllowedProviderInstanceEntries(deriveProviderInstanceEntries(providers))).toEqual(
      [],
    );
    expect(
      filterAllowedProviderDefinitions(
        providers.map((provider) => ({ driverKind: provider.driver })),
      ),
    ).toEqual([]);
  });

  it("excludes disallowed stored/project/env defaults in DingTalk direct selection and blocks disallowed drivers", () => {
    const grokProvider = {
      ...serverProvider("grok"),
      models: [{ slug: "grok-4", name: "Grok 4" }],
    } as unknown as ServerProvider;
    const codexProvider = {
      ...serverProvider("codex"),
      models: [{ slug: "gpt-5.4", name: "GPT-5.4" }],
    } as unknown as ServerProvider;
    const entries = deriveProviderInstanceEntries([grokProvider, codexProvider]);

    const resolved = resolveAllowedDirectModelSelection({
      entries,
      storedSelection: createModelSelection(ProviderInstanceId.make("grok"), "grok-4"),
      projectDefaultSelection: createModelSelection(ProviderInstanceId.make("grok"), "grok-4"),
      envDefaultSelection: createModelSelection(ProviderInstanceId.make("grok"), "grok-4"),
      createSelection: (instanceId, model) => createModelSelection(instanceId, model),
    });
    expect(resolved.allowedEntries.map((entry) => entry.driverKind)).toEqual(["codex"]);
    expect(resolved.activeSelection?.instanceId).toBe("codex");
    expect(resolved.activeSelection?.model).toBe("gpt-5.4");

    const grokDriver = resolveProviderDriverForInstance("grok", [grokProvider, codexProvider], {
      providerInstances: {
        custom_kiro: { driver: ProviderDriverKind.make("kiro") },
      },
    });
    expect(grokDriver).toBe("grok");
    expect(disallowedProviderSendBlock(grokDriver)).toMatch(/not available in this build/);

    const customKiroDriver = resolveProviderDriverForInstance("custom_kiro", [codexProvider], {
      providerInstances: {
        custom_kiro: { driver: ProviderDriverKind.make("kiro") },
      },
    });
    expect(customKiroDriver).toBe("kiro");
    expect(disallowedProviderSendBlock(customKiroDriver)).toMatch(/not available in this build/);
    expect(
      disallowedProviderSendBlock(resolveProviderDriverForInstance("codex", [codexProvider])),
    ).toBeNull();
  });

  it("filters disallowed agent MCP server sources while keeping allowed sources", () => {
    const servers = [
      {
        name: "grok-only",
        sources: [{ driver: "grok", agent: "Grok Build" }],
      },
      {
        name: "shared-server",
        sources: [
          { driver: "kiro", agent: "Kiro" },
          { driver: "codex", agent: "Codex" },
          { driver: "cursor", agent: "Cursor" },
        ],
      },
      {
        name: "claude-server",
        sources: [{ driver: "claudeAgent", agent: "Claude" }],
      },
    ];
    const filtered = filterAllowedAgentMcpServers(servers);
    expect(filtered).toEqual([
      {
        name: "shared-server",
        sources: [{ driver: "codex", agent: "Codex" }],
      },
      {
        name: "claude-server",
        sources: [{ driver: "claudeAgent", agent: "Claude" }],
      },
    ]);
  });
});
