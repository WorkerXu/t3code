import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { deriveProviderInstanceEntries } from "../../providerInstances";
import {
  filterAllowedProviderDefinitions,
  filterAllowedProviderInstanceEntries,
  filterAllowedProviders,
  isAllowedProviderDriver,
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
});
