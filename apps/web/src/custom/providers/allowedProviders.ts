import type { ModelSelection, ProviderDriverKind, ServerProvider } from "@t3tools/contracts";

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

export function resolveProviderDriverForInstance(
  instanceId: string | null | undefined,
  providers: ReadonlyArray<Pick<ServerProvider, "instanceId" | "driver">>,
  settings?: {
    readonly providerInstances?: Readonly<Record<string, { readonly driver?: string }>>;
  } | null,
): string | null {
  if (!instanceId) return null;
  const fromProviders = providers.find((provider) => provider.instanceId === instanceId)?.driver;
  if (fromProviders) return fromProviders;
  const fromSettings = settings?.providerInstances?.[instanceId]?.driver;
  if (fromSettings) return fromSettings;
  return isAllowedProviderDriver(instanceId) ? instanceId : null;
}

export function resolveAllowedDirectModelSelection(input: {
  readonly entries: ReadonlyArray<ProviderInstanceEntry>;
  readonly storedSelection: ModelSelection | null;
  readonly projectDefaultSelection: ModelSelection | null | undefined;
  readonly envDefaultSelection: ModelSelection | null | undefined;
  readonly createSelection: (
    instanceId: ProviderInstanceEntry["instanceId"],
    model: string,
  ) => ModelSelection;
}): {
  readonly allowedEntries: ProviderInstanceEntry[];
  readonly defaultSelection: ModelSelection | null;
  readonly activeSelection: ModelSelection | null;
} {
  const allowedEntries = filterAllowedProviderInstanceEntries(input.entries);
  const enabledEntries = allowedEntries.filter((entry) => entry.enabled);
  const candidates: ReadonlyArray<ModelSelection | null | undefined> = [
    input.projectDefaultSelection,
    input.envDefaultSelection,
  ];
  let defaultSelection: ModelSelection | null = null;
  for (const candidate of candidates) {
    if (candidate && enabledEntries.some((entry) => entry.instanceId === candidate.instanceId)) {
      defaultSelection = candidate;
      break;
    }
  }
  if (defaultSelection === null) {
    const first = enabledEntries[0] ?? allowedEntries[0];
    const firstModel = first?.models[0]?.slug;
    defaultSelection =
      first && firstModel ? input.createSelection(first.instanceId, firstModel) : null;
  }
  const activeSelection =
    input.storedSelection &&
    allowedEntries.some(
      (entry) => entry.instanceId === input.storedSelection?.instanceId && entry.enabled,
    )
      ? input.storedSelection
      : defaultSelection;
  return { allowedEntries, defaultSelection, activeSelection };
}

export function filterAllowedAgentMcpServers<
  TSource extends { readonly driver: string },
  TServer extends { readonly sources: ReadonlyArray<TSource> },
>(servers: ReadonlyArray<TServer>): TServer[] {
  const out: TServer[] = [];
  for (const server of servers) {
    const allowedSources = server.sources.filter((source) =>
      isAllowedProviderDriver(source.driver),
    );
    if (allowedSources.length === 0) continue;
    out.push({ ...server, sources: allowedSources });
  }
  return out;
}
