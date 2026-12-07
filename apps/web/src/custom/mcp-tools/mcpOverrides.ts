/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom MCP override logic and status copy */
import {
  isProviderNativeSubagentThread,
  mcpServerTransportSummary,
  requiredScopesForServerSettingsPatch,
  type AuthEnvironmentScope,
  type McpServerName,
  type McpServerProjectOverride,
  type OrchestrationV2AppThread,
  type OrchestrationV2ThreadShell,
  type ProjectId,
  type ProjectSettingsOverrides,
  type ServerSettings,
  type ServerSettingsPatch,
  type ThreadToolOverrides,
} from "@t3tools/contracts";
import { applyThreadToolOverrides } from "@t3tools/shared/agentTools";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";

const TERMINAL_RUN_STATUSES: ReadonlySet<string> = new Set([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
  "rolled_back",
]);

export type ProjectMcpOverrideAction =
  | { readonly kind: "toggle"; readonly name: McpServerName; readonly enabled: boolean }
  | { readonly kind: "reset"; readonly name: McpServerName };

export interface ProjectMcpOverridePatchResult {
  readonly changed: boolean;
  readonly patch: ServerSettingsPatch;
  readonly requiredScopes: ReadonlyArray<AuthEnvironmentScope>;
}

/**
 * Builds a sparse project-level MCP override patch from the raw `projectSettingsOverrides[projectId]`
 * entry without touching sibling project settings, unknown keys, unlisted project MCP entries, or
 * custom project transports and redacted secrets.
 */
export function buildProjectMcpOverridePatch(
  settings: ServerSettings,
  projectId: ProjectId,
  action: ProjectMcpOverrideAction,
): ProjectMcpOverridePatchResult {
  const rawEntry = Object.hasOwn(settings.projectSettingsOverrides, projectId)
    ? settings.projectSettingsOverrides[projectId]
    : undefined;
  const rawMcpServers = rawEntry?.mcpServers;
  const existing =
    rawMcpServers !== undefined && Object.hasOwn(rawMcpServers, action.name)
      ? rawMcpServers[action.name]
      : undefined;

  const nextMcpServers: Record<string, McpServerProjectOverride> =
    rawMcpServers !== undefined ? { ...rawMcpServers } : {};
  let changed = false;

  if (action.kind === "toggle") {
    if (existing !== undefined && existing.transport !== undefined) {
      nextMcpServers[action.name] = { ...existing, enabled: action.enabled };
      changed = existing.enabled !== action.enabled;
    } else {
      nextMcpServers[action.name] = { enabled: action.enabled };
      changed = existing === undefined || existing.enabled !== action.enabled;
    }
  } else {
    // Never delete an entry that owns a custom project transport (and possibly project-scoped secrets).
    if (existing === undefined || existing.transport !== undefined) {
      return { changed: false, patch: {}, requiredScopes: [] };
    }
    delete nextMcpServers[action.name];
    changed = true;
  }

  const nextEntry: Record<string, unknown> = rawEntry !== undefined ? { ...rawEntry } : {};
  if (Object.keys(nextMcpServers).length > 0) {
    nextEntry.mcpServers = nextMcpServers;
  } else {
    delete nextEntry.mcpServers;
  }

  const patch: ServerSettingsPatch = {
    projectSettingsOverrides: {
      [projectId]: nextEntry as ProjectSettingsOverrides,
    },
  };
  return {
    changed,
    patch,
    requiredScopes: requiredScopesForServerSettingsPatch(patch),
  };
}

/** Optimistically applies a project MCP override action to an in-memory settings snapshot. */
export function applyProjectMcpOverrideActionToSettings(
  settings: ServerSettings,
  projectId: ProjectId,
  action: ProjectMcpOverrideAction,
): ServerSettings {
  const result = buildProjectMcpOverridePatch(settings, projectId, action);
  const nextEntry = result.patch.projectSettingsOverrides?.[projectId];
  if (!result.changed || nextEntry == null) return settings;
  return {
    ...settings,
    projectSettingsOverrides: {
      ...settings.projectSettingsOverrides,
      [projectId]: nextEntry as ProjectSettingsOverrides,
    },
  };
}

export type ThreadMcpOverrideAction =
  | { readonly kind: "toggle"; readonly name: string; readonly enabled: boolean }
  | { readonly kind: "reset"; readonly name: string }
  | { readonly kind: "resetAll"; readonly names: ReadonlyArray<string> };

/**
 * Builds the full `ThreadToolOverrides` payload for `thread.tool-overrides.set`,
 * always preserving `skills` and any unlisted project-only MCP overrides.
 */
export function buildThreadMcpToolOverrides(
  currentOverrides: ThreadToolOverrides | undefined,
  action: ThreadMcpOverrideAction,
): ThreadToolOverrides {
  const nextMcpServers: Record<string, boolean> = { ...currentOverrides?.mcpServers };
  switch (action.kind) {
    case "toggle":
      nextMcpServers[action.name] = action.enabled;
      break;
    case "reset":
      delete nextMcpServers[action.name];
      break;
    case "resetAll":
      for (const name of action.names) {
        delete nextMcpServers[name];
      }
      break;
  }

  const hasSkills =
    currentOverrides?.skills !== undefined && Object.keys(currentOverrides.skills).length > 0;
  return {
    ...(Object.keys(nextMcpServers).length > 0 ? { mcpServers: nextMcpServers } : {}),
    ...(hasSkills ? { skills: { ...currentOverrides.skills } } : {}),
  };
}

export type ThreadMcpReadOnlyReason =
  | "draft"
  | "archived"
  | "native-subagent"
  | "loading"
  | "permission"
  | "busy";

export type ThreadMcpEditability =
  | { readonly editable: true; readonly reason: null; readonly badge: null; readonly hint: null }
  | {
      readonly editable: false;
      readonly reason: ThreadMcpReadOnlyReason;
      readonly badge: string;
      readonly hint: string;
    };

export interface ThreadMcpEditabilityInput {
  readonly draftId?: string | null | undefined;
  readonly projection: {
    readonly thread: Pick<OrchestrationV2AppThread, "archivedAt" | "lineage" | "creationSource">;
    readonly runs: ReadonlyArray<{ readonly status: string }>;
    readonly runtimeRequests: ReadonlyArray<{ readonly status: string }>;
    readonly providerThreads?: ReadonlyArray<{
      readonly pendingBackgroundTasks?: ReadonlyArray<unknown> | undefined;
    }>;
  } | null;
  readonly threadShell?:
    | (Pick<OrchestrationV2ThreadShell, "archivedAt" | "lineage" | "creationSource"> & {
        readonly pendingBackgroundTasks?: ReadonlyArray<unknown> | undefined;
      })
    | null
    | undefined;
  readonly pendingBackgroundTasks?: ReadonlyArray<unknown> | undefined;
  readonly canOperate: boolean;
}

/**
 * Mirrors server editability checks for `thread.tool-overrides.set`
 * (`Orchestrator.ts` unfinished runs, pending runtime requests, and active background work).
 */
export function getThreadMcpEditability(input: ThreadMcpEditabilityInput): ThreadMcpEditability {
  if (input.draftId) {
    return {
      editable: false,
      reason: "draft",
      badge: "草稿",
      hint: "首条消息后可单独切换",
    };
  }

  const thread = input.projection?.thread ?? input.threadShell ?? null;
  if (thread?.archivedAt != null) {
    return {
      editable: false,
      reason: "archived",
      badge: "已归档",
      hint: "归档对话不可切换",
    };
  }

  if (thread !== null && isProviderNativeSubagentThread(thread)) {
    return {
      editable: false,
      reason: "native-subagent",
      badge: "只读",
      hint: "子任务对话不可切换",
    };
  }

  if (input.projection === null) {
    return {
      editable: false,
      reason: "loading",
      badge: "加载中",
      hint: "会话加载中",
    };
  }

  if (!input.canOperate) {
    return {
      editable: false,
      reason: "permission",
      badge: "只读",
      hint: "当前连接无操作权限",
    };
  }

  const hasUnfinishedRun = input.projection.runs.some(
    (run) => !TERMINAL_RUN_STATUSES.has(run.status),
  );
  const hasPendingRuntimeRequest = input.projection.runtimeRequests.some(
    (request) => request.status === "pending",
  );
  const hasPendingBackgroundTasks =
    input.pendingBackgroundTasks !== undefined
      ? input.pendingBackgroundTasks.length > 0
      : (input.threadShell?.pendingBackgroundTasks?.length ?? 0) > 0 ||
        (input.projection.providerThreads?.some(
          (providerThread) => (providerThread.pendingBackgroundTasks?.length ?? 0) > 0,
        ) ??
          false);

  if (hasUnfinishedRun || hasPendingRuntimeRequest || hasPendingBackgroundTasks) {
    return {
      editable: false,
      reason: "busy",
      badge: "运行中",
      hint: "运行中，完成后可切换",
    };
  }

  return { editable: true, reason: null, badge: null, hint: null };
}

export interface GlobalMcpRow {
  readonly name: McpServerName;
  readonly transportType: "stdio" | "http";
  readonly summary: string;
  readonly globalEnabled: boolean;
  readonly projectHasOverride: boolean;
  readonly projectHasTransport: boolean;
  readonly projectEffectiveEnabled: boolean;
  readonly threadHasOverride: boolean;
  readonly threadEffectiveEnabled: boolean;
}

export interface DeriveGlobalMcpRowsInput {
  readonly settings: ServerSettings;
  readonly projectId: ProjectId | null;
  readonly threadToolOverrides?: ThreadToolOverrides | undefined;
}

/**
 * Derives stably sorted global MCP rows with 3-layer effective state (global -> project -> thread).
 * Lists globally configured servers regardless of `mcpGatewayEnabled` or global `enabled` flag.
 */
export function deriveGlobalMcpRows(input: DeriveGlobalMcpRowsInput): ReadonlyArray<GlobalMcpRow> {
  const globalNames = Object.keys(input.settings.mcpServers).sort((left, right) =>
    left.localeCompare(right),
  );
  if (globalNames.length === 0) return [];

  const projectResolved = resolveProjectSettings(input.settings, input.projectId).settings;
  const threadResolved = applyThreadToolOverrides(projectResolved, input.threadToolOverrides);
  const rawProjectMcp =
    input.projectId !== null &&
    Object.hasOwn(input.settings.projectSettingsOverrides, input.projectId)
      ? input.settings.projectSettingsOverrides[input.projectId]?.mcpServers
      : undefined;
  const rawThreadMcp = input.threadToolOverrides?.mcpServers;

  return globalNames.map((rawName) => {
    const name = rawName as McpServerName;
    const globalConfig = input.settings.mcpServers[name]!;
    const projectOverride =
      rawProjectMcp !== undefined && Object.hasOwn(rawProjectMcp, name)
        ? rawProjectMcp[name]
        : undefined;
    const projectServer = projectResolved.mcpServers[name] ?? globalConfig;
    const threadServer = threadResolved.mcpServers[name] ?? projectServer;

    return {
      name,
      transportType: projectServer.transport.type,
      summary: mcpServerTransportSummary(projectServer.transport),
      globalEnabled: globalConfig.enabled,
      projectHasOverride: projectOverride !== undefined,
      projectHasTransport: projectOverride?.transport !== undefined,
      projectEffectiveEnabled: projectServer.enabled,
      threadHasOverride: rawThreadMcp !== undefined && Object.hasOwn(rawThreadMcp, name),
      threadEffectiveEnabled: threadServer.enabled,
    };
  });
}
