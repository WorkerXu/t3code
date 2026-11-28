import type { ProviderDriverKind, ServerProvider } from "@t3tools/contracts";

import type { ProviderInstanceEntry } from "../../providerInstances";

/**
 * This workbench build only ships three agents. Everything else stays in the
 * upstream code so future merges keep working, but no surface offers it.
 */
const ALLOWED_PROVIDER_DRIVERS = ["antigravity", "codex", "claudeAgent"] as const;

export type AllowedProviderDriver = (typeof ALLOWED_PROVIDER_DRIVERS)[number];

const ALLOWED_PROVIDER_DRIVER_SET: ReadonlySet<string> = new Set(ALLOWED_PROVIDER_DRIVERS);

export function isAllowedProviderDriver(driver: string | null | undefined): boolean {
  return typeof driver === "string" && ALLOWED_PROVIDER_DRIVER_SET.has(driver);
}

export function filterAllowedProviderDefinitions<
  T extends { readonly driverKind: ProviderDriverKind },
>(definitions: ReadonlyArray<T>): T[] {
  return definitions.filter((definition) => isAllowedProviderDriver(definition.driverKind));
}

export function filterAllowedProviders(providers: ReadonlyArray<ServerProvider>): ServerProvider[] {
  return providers.filter((provider) => isAllowedProviderDriver(provider.driver));
}

export function filterAllowedProviderInstanceEntries(
  entries: ReadonlyArray<ProviderInstanceEntry>,
): ProviderInstanceEntry[] {
  return entries.filter((entry) => isAllowedProviderDriver(entry.driverKind));
}
