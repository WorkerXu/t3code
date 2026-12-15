/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom MCP and Skill override logic and status copy */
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
  type ProviderDriverKind,
  type ServerProvider,
  type ServerProviderSkill,
  type ServerSettings,
  type ServerSettingsPatch,
  type ThreadToolOverrides,
} from "@t3tools/contracts";
import {
  resolveProviderSkillsForCwd,
  resolveProviderSlashCommandsForCwd,
} from "@t3tools/client-runtime/providerSkills";
import { applyThreadToolOverrides, isSkillDisabled } from "@t3tools/shared/agentTools";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";

const TERMINAL_RUN_STATUSES: ReadonlySet<string> = new Set([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
  "rolled_back",
]);

const RESERVED_MCP_NAMES: ReadonlySet<string> = new Set(["t3-code", "t3-code-direct"]);

const CJK_SEGMENTER =
  typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter("zh-CN", { granularity: "word" })
    : null;

const CJK_FILLER_TOKENS: ReadonlySet<string> = new Set([
  "的",
  "了",
  "是",
  "在",
  "和",
  "与",
  "一个",
  "一下",
  "一些",
  "可以",
  "用于",
  "用来",
  "工具",
  "帮我",
  "帮忙",
  "我要",
  "我想",
  "需要",
  "什么",
  "怎么",
  "怎么样",
  "怎样",
  "如何",
  "哪些",
  "哪个",
  "为什么",
  "请问",
  "能否",
  "能不能",
  "有没有",
  "没有",
  "这里",
  "那里",
  "这个",
  "那个",
  "进行",
  "使用",
  "通过",
  "关于",
  "相关",
  "支持",
]);

const ENGLISH_STOPWORDS: ReadonlySet<string> = new Set([
  "a",
  "an",
  "the",
  "to",
  "of",
  "in",
  "on",
  "at",
  "by",
  "for",
  "with",
  "from",
  "as",
  "is",
  "am",
  "are",
  "was",
  "were",
  "be",
  "been",
  "do",
  "does",
  "did",
  "me",
  "my",
  "we",
  "us",
  "our",
  "you",
  "your",
  "he",
  "him",
  "his",
  "she",
  "her",
  "it",
  "its",
  "they",
  "them",
  "or",
  "and",
  "but",
  "if",
  "so",
  "no",
  "not",
  "can",
  "will",
  "this",
  "that",
  "these",
  "those",
  "how",
  "what",
  "why",
  "when",
  "where",
  "who",
  "all",
  "any",
  "into",
  "onto",
  "out",
  "up",
  "about",
  "just",
  "get",
  "use",
  "make",
  "help",
  "please",
  "want",
  "need",
]);

export type ProjectMcpOverrideAction =
  | { readonly kind: "toggle"; readonly name: McpServerName; readonly enabled: boolean }
  | { readonly kind: "reset"; readonly name: McpServerName };

export type ProjectSkillOverrideAction =
  | { readonly kind: "toggle"; readonly name: string; readonly enabled: boolean }
  | { readonly kind: "reset"; readonly name: string }
  | {
      readonly kind: "batchToggle";
      readonly names: ReadonlyArray<string>;
      readonly enabled: boolean;
      readonly label: string;
    }
  | {
      readonly kind: "batchReset";
      readonly names: ReadonlyArray<string>;
      readonly label: string;
    };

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

function findCaseInsensitiveKey(
  record: Readonly<Record<string, boolean>> | undefined,
  name: string,
): string | undefined {
  if (!record) return undefined;
  if (Object.hasOwn(record, name)) return name;
  const lowered = name.toLowerCase();
  return Object.keys(record).find((key) => key.toLowerCase() === lowered);
}

/**
 * Builds a project-level `disabledSkills` override patch preserving all sibling project settings.
 * Note: In `projectSettingsOverrides[projectId].disabledSkills`, `true` disables the skill and
 * `false` re-enables an environment-disabled skill. Deleting the key restores inheritance.
 */
export function buildProjectSkillOverridePatch(
  settings: ServerSettings,
  projectId: ProjectId,
  action: ProjectSkillOverrideAction,
): ProjectMcpOverridePatchResult {
  const rawEntry = Object.hasOwn(settings.projectSettingsOverrides, projectId)
    ? settings.projectSettingsOverrides[projectId]
    : undefined;
  const rawDisabledSkills = rawEntry?.disabledSkills;
  const nextDisabledSkills: Record<string, boolean> =
    rawDisabledSkills !== undefined ? { ...rawDisabledSkills } : {};
  let changed = false;

  const applySingleToggle = (name: string, enabled: boolean) => {
    const existingKey = findCaseInsensitiveKey(nextDisabledSkills, name);
    const existingDisabledValue =
      existingKey !== undefined ? nextDisabledSkills[existingKey] : undefined;
    const targetDisabled = !enabled;
    const globalDisabled = isSkillDisabled(settings.disabledSkills, name);
    if (existingKey !== undefined && existingKey !== name) {
      delete nextDisabledSkills[existingKey];
    }
    if (targetDisabled === globalDisabled) {
      if (existingKey !== undefined) {
        delete nextDisabledSkills[name];
        changed = true;
      }
    } else {
      nextDisabledSkills[name] = targetDisabled;
      if (existingDisabledValue !== targetDisabled) {
        changed = true;
      }
    }
  };

  const applySingleReset = (name: string) => {
    const existingKey = findCaseInsensitiveKey(nextDisabledSkills, name);
    if (existingKey !== undefined) {
      delete nextDisabledSkills[existingKey];
      changed = true;
    }
  };

  if (action.kind === "toggle") {
    applySingleToggle(action.name, action.enabled);
  } else if (action.kind === "reset") {
    applySingleReset(action.name);
  } else if (action.kind === "batchToggle") {
    const seen = new Set<string>();
    for (const name of action.names) {
      const lowered = name.trim().toLowerCase();
      if (!lowered || seen.has(lowered)) continue;
      seen.add(lowered);
      applySingleToggle(name, action.enabled);
    }
  } else {
    const seen = new Set<string>();
    for (const name of action.names) {
      const lowered = name.trim().toLowerCase();
      if (!lowered || seen.has(lowered)) continue;
      seen.add(lowered);
      applySingleReset(name);
    }
  }

  if (!changed) {
    return { changed: false, patch: {}, requiredScopes: [] };
  }

  const nextEntry: Record<string, unknown> = rawEntry !== undefined ? { ...rawEntry } : {};
  if (Object.keys(nextDisabledSkills).length > 0) {
    nextEntry.disabledSkills = nextDisabledSkills;
  } else {
    delete nextEntry.disabledSkills;
  }

  const patch: ServerSettingsPatch = {
    projectSettingsOverrides: {
      [projectId]: nextEntry as ProjectSettingsOverrides,
    },
  };
  return {
    changed: true,
    patch,
    requiredScopes: requiredScopesForServerSettingsPatch(patch),
  };
}

export function applyProjectSkillOverrideActionToSettings(
  settings: ServerSettings,
  projectId: ProjectId,
  action: ProjectSkillOverrideAction,
): ServerSettings {
  const result = buildProjectSkillOverridePatch(settings, projectId, action);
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

export interface ThreadToolOverridesDelta {
  /** `boolean` sets explicit thread override; `null` deletes override to inherit project default. */
  readonly mcpServers?: Readonly<Record<string, boolean | null>>;
  /** `boolean` sets explicit thread override (`true` enables, `false` disables); `null` deletes override. */
  readonly skills?: Readonly<Record<string, boolean | null>>;
}

/**
 * Replays ONLY user-modified MCP and Skill keys onto the latest `ThreadToolOverrides` snapshot,
 * preserving sibling entries, hidden items, and other providers' skill switches.
 */
export function applyThreadToolOverridesDelta(
  currentOverrides: ThreadToolOverrides | undefined,
  delta: ThreadToolOverridesDelta,
): ThreadToolOverrides {
  const nextMcpServers: Record<string, boolean> = { ...currentOverrides?.mcpServers };
  const nextSkills: Record<string, boolean> = { ...currentOverrides?.skills };

  if (delta.mcpServers) {
    for (const [name, value] of Object.entries(delta.mcpServers)) {
      if (value === null) {
        delete nextMcpServers[name];
      } else {
        nextMcpServers[name] = value;
      }
    }
  }

  if (delta.skills) {
    for (const [name, value] of Object.entries(delta.skills)) {
      const existingKey = findCaseInsensitiveKey(nextSkills, name);
      if (existingKey !== undefined && existingKey !== name) {
        delete nextSkills[existingKey];
      }
      if (value === null) {
        delete nextSkills[name];
      } else {
        nextSkills[name] = value;
      }
    }
  }

  return {
    ...(Object.keys(nextMcpServers).length > 0 ? { mcpServers: nextMcpServers } : {}),
    ...(Object.keys(nextSkills).length > 0 ? { skills: nextSkills } : {}),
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
  readonly definedBy: "settings" | "project";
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
 * Derives stably sorted MCP rows (both globally configured and project-only servers)
 * with 3-layer effective state (global -> project -> thread).
 */
export function deriveGlobalMcpRows(input: DeriveGlobalMcpRowsInput): ReadonlyArray<GlobalMcpRow> {
  const projectResolved = resolveProjectSettings(input.settings, input.projectId).settings;
  const threadResolved = applyThreadToolOverrides(projectResolved, input.threadToolOverrides);
  const rawProjectMcp =
    input.projectId !== null &&
    Object.hasOwn(input.settings.projectSettingsOverrides, input.projectId)
      ? input.settings.projectSettingsOverrides[input.projectId]?.mcpServers
      : undefined;
  const rawThreadMcp = input.threadToolOverrides?.mcpServers;

  const allNames = new Set<string>(Object.keys(input.settings.mcpServers));
  if (rawProjectMcp) {
    for (const [name, override] of Object.entries(rawProjectMcp)) {
      if (override.transport !== undefined) {
        allNames.add(name);
      }
    }
  }
  for (const reserved of RESERVED_MCP_NAMES) {
    allNames.delete(reserved);
  }

  const sortedNames = [...allNames].sort((left, right) => left.localeCompare(right));
  if (sortedNames.length === 0) return [];

  const rows: GlobalMcpRow[] = [];
  for (const rawName of sortedNames) {
    const name = rawName as McpServerName;
    const globalConfig = Object.hasOwn(input.settings.mcpServers, name)
      ? input.settings.mcpServers[name]
      : undefined;
    const projectOverride =
      rawProjectMcp !== undefined && Object.hasOwn(rawProjectMcp, name)
        ? rawProjectMcp[name]
        : undefined;
    const projectServer = projectResolved.mcpServers[name] ?? globalConfig;
    if (!projectServer) continue;
    const threadServer = threadResolved.mcpServers[name] ?? projectServer;

    rows.push({
      name,
      transportType: projectServer.transport.type,
      summary: mcpServerTransportSummary(projectServer.transport),
      definedBy:
        globalConfig === undefined || projectOverride?.transport !== undefined
          ? "project"
          : "settings",
      globalEnabled: globalConfig?.enabled ?? projectServer.enabled,
      projectHasOverride: projectOverride !== undefined,
      projectHasTransport: projectOverride?.transport !== undefined,
      projectEffectiveEnabled: projectServer.enabled,
      threadHasOverride: rawThreadMcp !== undefined && Object.hasOwn(rawThreadMcp, name),
      threadEffectiveEnabled: threadServer.enabled,
    });
  }
  return rows;
}

export const NATIVE_MCP_READONLY_REASON = "由当前提供商原生配置注入，不支持在 T3 单独关闭";

export interface NativeMcpServerInput {
  readonly name: string;
  readonly transportType: "stdio" | "http";
  readonly summary: string;
  readonly sourceLabel: string;
  readonly managedByT3?: boolean | undefined;
}

export interface EffectiveThreadMcpRow {
  readonly name: string;
  readonly transportType: "stdio" | "http";
  readonly summary: string;
  readonly sourceLabel?: string | undefined;
  readonly nativeReadOnly: boolean;
  readonly readOnlyReason?: string | undefined;
  readonly projectEffectiveEnabled: boolean;
  readonly threadEffectiveEnabled: boolean;
  readonly managedRow?: GlobalMcpRow | undefined;
}

/**
 * Merges T3-managed MCP rows with read-only provider-native MCP servers (excluding
 * reserved names and servers already managed by T3 settings). Native servers are
 * always read-only and must never be written to `thread.toolOverrides.mcpServers`.
 */
export function deriveThreadMcpRows(input: {
  readonly mcpRows: ReadonlyArray<GlobalMcpRow>;
  readonly nativeServers?: ReadonlyArray<NativeMcpServerInput> | undefined;
}): ReadonlyArray<EffectiveThreadMcpRow> {
  const rows: EffectiveThreadMcpRow[] = [];
  const seenNames = new Set<string>();

  for (const row of input.mcpRows) {
    seenNames.add(row.name);
    rows.push({
      name: row.name,
      transportType: row.transportType,
      summary: row.summary,
      nativeReadOnly: false,
      projectEffectiveEnabled: row.projectEffectiveEnabled,
      threadEffectiveEnabled: row.threadEffectiveEnabled,
      managedRow: row,
    });
  }

  const nativeRows: EffectiveThreadMcpRow[] = [];
  for (const native of input.nativeServers ?? []) {
    const name = native.name.trim();
    if (
      !name ||
      RESERVED_MCP_NAMES.has(name) ||
      native.managedByT3 === true ||
      seenNames.has(name)
    ) {
      continue;
    }
    seenNames.add(name);
    nativeRows.push({
      name,
      transportType: native.transportType,
      summary: native.summary,
      sourceLabel: native.sourceLabel,
      nativeReadOnly: true,
      readOnlyReason: NATIVE_MCP_READONLY_REASON,
      projectEffectiveEnabled: true,
      threadEffectiveEnabled: true,
    });
  }
  nativeRows.sort((left, right) => left.name.localeCompare(right.name));
  rows.push(...nativeRows);
  return rows;
}

const CLAUDE_BUNDLED_SKILL_NAMES: ReadonlySet<string> = new Set([
  "artifact-capabilities",
  "artifact-design",
  "artifact-diagramming",
  "batch",
  "claude-api",
  "code-review",
  "dataviz",
  "debug",
  "design",
  "design-sync",
  "doctor",
  "fewer-permission-prompts",
  "init",
  "keybindings-help",
  "loop",
  "plugin-authoring",
  "run",
  "run-skill-generator",
  "schedule",
  "security-review",
  "simplify",
  "slides",
  "update-config",
  "verify",
  "whiteboard",
]);

function normalizePath(value: string): string {
  return value.replaceAll("\\", "/");
}

function isAlwaysHiddenSkill(
  skill: Pick<ServerProviderSkill, "name" | "enabled" | "userInvocable">,
): boolean {
  if (!skill.enabled) return true;
  if (skill.userInvocable === false) return true;
  const lowerName = skill.name.trim().toLowerCase();
  return !lowerName || lowerName === "magpie-skills";
}

/**
 * Detects Codex `.system` / plugin skills and Claude `synced` (`anthropic-skills:*`) or binary-bundled
 * built-in skills that natively support project- and thread-level `disabledSkills` overrides.
 */
export function isBuiltInToggleableSkill(
  skill: Pick<ServerProviderSkill, "name" | "path" | "scope" | "enabled" | "userInvocable">,
  driver: ProviderDriverKind | null,
): boolean {
  if (isAlwaysHiddenSkill(skill)) return false;
  const lowerName = skill.name.trim().toLowerCase();
  const lowerScope = skill.scope?.trim().toLowerCase() ?? "";
  const normPath = normalizePath(skill.path).toLowerCase();

  if (driver === "codex") {
    return (
      lowerScope === "system" ||
      normPath.includes("/.codex/skills/.system/") ||
      normPath.includes("/.codex/plugins/") ||
      normPath.includes("/.agents/plugins/")
    );
  }
  if (driver === "claudeAgent") {
    return (
      normPath.includes("/.claude/skills/synced/") ||
      lowerName.startsWith("anthropic-skills:") ||
      (!normPath && CLAUDE_BUNDLED_SKILL_NAMES.has(lowerName))
    );
  }
  return false;
}

/**
 * Detects any built-in/system/synced/plugin-bundled skill across Claude, Codex, and Antigravity.
 */
export function isBuiltInSkill(
  skill: Pick<ServerProviderSkill, "name" | "path" | "scope" | "enabled" | "userInvocable">,
  driver: ProviderDriverKind | null,
): boolean {
  if (isBuiltInToggleableSkill(skill, driver)) return true;
  if (isAlwaysHiddenSkill(skill)) return false;
  const lowerScope = skill.scope?.trim().toLowerCase() ?? "";
  const normPath = normalizePath(skill.path).toLowerCase();

  if (lowerScope === "system") return true;
  if (normPath.includes("/.codex/skills/.system/")) return true;
  if (normPath.includes("/antigravity-acp/builtin/skills/")) return true;
  if (driver === "antigravity") {
    return normPath.includes("/builtin/skills/");
  }
  return false;
}

/**
 * Excludes provider-disabled, hidden (`userInvocable === false`), built-in/system skills,
 * Codex bundled/remote plugin skills, Claude synced/bundled packs, and the Magpie router wrapper shell.
 * Keeps `userInvocationOnly: true` (user-invocable skills) and personal/project skills.
 */
export function isHiddenOrBuiltInSkill(
  skill: Pick<ServerProviderSkill, "name" | "path" | "scope" | "enabled" | "userInvocable">,
  driver: ProviderDriverKind | null,
): boolean {
  if (isAlwaysHiddenSkill(skill)) return true;
  return isBuiltInSkill(skill, driver);
}

/**
 * Unions Codex and Antigravity machine built-in/plugin skills into workspace snapshots and
 * synthesizes Claude bundled skills from `slashCommands`.
 */
export function resolveEffectiveProviderSkillsForCwd(
  provider: ServerProvider,
  cwd: string | null | undefined,
): ReadonlyArray<ServerProviderSkill> {
  const baseSkills = resolveProviderSkillsForCwd(provider, cwd);
  const seen = new Set<string>();
  const combined: ServerProviderSkill[] = [];

  const append = (skill: ServerProviderSkill) => {
    const key = skill.name.trim().toLowerCase();
    if (!key || seen.has(key)) return;
    seen.add(key);
    combined.push(skill);
  };

  for (const skill of baseSkills) {
    append(skill);
  }

  if (provider.driver === "codex" && baseSkills !== provider.skills) {
    for (const machineSkill of provider.skills) {
      if (!isBuiltInToggleableSkill(machineSkill, provider.driver)) continue;
      append(machineSkill);
    }
  }

  if (provider.driver === "antigravity" && baseSkills !== provider.skills) {
    for (const machineSkill of provider.skills) {
      if (!isBuiltInSkill(machineSkill, provider.driver)) continue;
      append(machineSkill);
    }
  }

  if (provider.driver === "claudeAgent") {
    const slashCommands = resolveProviderSlashCommandsForCwd(provider, cwd);
    for (const command of slashCommands) {
      const trimmedName = command.name.trim();
      const lowerName = trimmedName.toLowerCase();
      if (!CLAUDE_BUNDLED_SKILL_NAMES.has(lowerName) || seen.has(lowerName)) continue;
      append({
        name: trimmedName,
        path: "",
        enabled: true,
        scope: "system",
        ...(command.description?.trim() ? { description: command.description.trim() } : {}),
      });
    }
  }

  return combined;
}

/**
 * Claude regular plugin skills ignore `skillOverrides` (`ClaudeSkills.ts:1011`).
 * Detect them so UI marks them read-only rather than pretending they can be switched off.
 */
export function isPluginManagedSkill(
  skill: Pick<ServerProviderSkill, "name" | "path" | "scope">,
  driver: ProviderDriverKind | null,
): boolean {
  if (driver !== "claudeAgent") return false;
  const normPath = normalizePath(skill.path).toLowerCase();
  if (normPath.includes("/.claude/plugins/")) return true;
  const lowerScope = skill.scope?.trim().toLowerCase() ?? "";
  if (lowerScope === "plugin") return true;
  return false;
}

function skillSourceLabel(skill: Pick<ServerProviderSkill, "path" | "scope">): string {
  const lowerScope = skill.scope?.trim().toLowerCase() ?? "";
  if (
    lowerScope === "project" ||
    lowerScope === "workspace" ||
    lowerScope === "local" ||
    lowerScope === "repo" ||
    lowerScope === "repository"
  ) {
    return "项目";
  }
  if (lowerScope === "user" || lowerScope === "personal") {
    return "个人";
  }
  const normPath = normalizePath(skill.path).toLowerCase();
  if (normPath.includes("/.agents/skills/") || normPath.includes("/.claude/skills/")) {
    return "个人";
  }
  return "Skill";
}

function extractDistinctShortDescription(
  fullDescription: string,
  rawShortDescription: string | undefined,
): string | undefined {
  const shortDesc = rawShortDescription?.trim();
  if (!shortDesc) return undefined;
  if (fullDescription && fullDescription.toLowerCase().includes(shortDesc.toLowerCase())) {
    return undefined;
  }
  return shortDesc;
}

const ANTIGRAVITY_BUILTIN_READONLY_REASON = "反重力内置 Skill 不支持单独关闭";
const ANTIGRAVITY_NON_WORKTREE_READONLY_REASON = "非 worktree 反重力对话下为只读展示";

export interface EffectiveSkillRow {
  readonly name: string;
  readonly displayName: string;
  readonly description: string;
  readonly shortDescription?: string | undefined;
  readonly sourceLabel: string;
  readonly path: string;
  readonly builtIn: boolean;
  readonly userInvocationOnly: boolean;
  readonly syncedAliasCollision: boolean;
  readonly pluginManaged: boolean;
  readonly readOnly?: boolean | undefined;
  readonly readOnlyReason?: string | undefined;
  readonly globalDisabled: boolean;
  readonly projectHasOverride: boolean;
  readonly projectEffectiveEnabled: boolean;
  readonly threadHasOverride: boolean;
  readonly threadEffectiveEnabled: boolean;
}

export function deriveProviderSkillRows(input: {
  readonly provider: ServerProvider | null | undefined;
  readonly providers?: ReadonlyArray<ServerProvider> | undefined;
  readonly cwd: string | null | undefined;
  readonly settings: ServerSettings;
  readonly projectId: ProjectId | null;
  readonly threadToolOverrides?: ThreadToolOverrides | undefined;
  readonly codexManualOnlyPaths?: ReadonlySet<string> | undefined;
  readonly antigravityManualOnlyPaths?: ReadonlySet<string> | undefined;
  readonly includeAntigravitySkills?: boolean | undefined;
  readonly includeAntigravityReadOnlySkills?: boolean | undefined;
  readonly extraAntigravityBuiltInSkills?: ReadonlyArray<ServerProviderSkill> | undefined;
}): ReadonlyArray<EffectiveSkillRow> {
  if (!input.provider) return [];
  const driver = input.provider.driver;
  const isNativeSkillDriver = driver === "claudeAgent" || driver === "codex";
  const isAntigravityEditable = input.includeAntigravitySkills === true && driver === "antigravity";
  const isAntigravityReadOnly =
    !isAntigravityEditable &&
    input.includeAntigravityReadOnlySkills === true &&
    driver === "antigravity";
  if (!isNativeSkillDriver && !isAntigravityEditable && !isAntigravityReadOnly) return [];
  const baseRawSkills = resolveEffectiveProviderSkillsForCwd(input.provider, input.cwd);
  const extraBuiltIns =
    driver === "antigravity" && input.extraAntigravityBuiltInSkills !== undefined
      ? input.extraAntigravityBuiltInSkills.filter((skill) => isBuiltInSkill(skill, driver))
      : [];
  const rawSkills = extraBuiltIns.length > 0 ? [...baseRawSkills, ...extraBuiltIns] : baseRawSkills;
  if (rawSkills.length === 0) return [];

  const projectResolved = resolveProjectSettings(input.settings, input.projectId).settings;
  const threadResolved = applyThreadToolOverrides(projectResolved, input.threadToolOverrides);
  const rawProjectDisabled =
    input.projectId !== null &&
    Object.hasOwn(input.settings.projectSettingsOverrides, input.projectId)
      ? input.settings.projectSettingsOverrides[input.projectId]?.disabledSkills
      : undefined;
  const rawThreadSkills = input.threadToolOverrides?.skills;

  const syncedAliasNames = new Set<string>();
  const providersForAlias = input.providers ?? [input.provider];
  for (const candidateProvider of providersForAlias) {
    if (!candidateProvider.enabled || candidateProvider.driver !== "claudeAgent") continue;
    for (const skill of resolveEffectiveProviderSkillsForCwd(candidateProvider, input.cwd)) {
      if (isAlwaysHiddenSkill(skill)) continue;
      const lower = skill.name.trim().toLowerCase();
      if (lower.startsWith("anthropic-skills:")) {
        syncedAliasNames.add(lower.slice("anthropic-skills:".length));
      }
    }
  }

  const seen = new Set<string>();
  const rows: EffectiveSkillRow[] = [];

  for (const skill of rawSkills) {
    if (isAlwaysHiddenSkill(skill)) continue;

    const pluginManaged = isPluginManagedSkill(skill, driver);
    const builtIn = !pluginManaged && isBuiltInSkill(skill, driver);
    const isAntigravityBuiltIn = driver === "antigravity" && builtIn;
    let readOnly = false;
    let readOnlyReason: string | undefined;

    if (driver === "antigravity") {
      if (builtIn) {
        readOnly = true;
        readOnlyReason = ANTIGRAVITY_BUILTIN_READONLY_REASON;
      } else {
        if (!isAntigravityExcludableUserSkill(skill, driver)) continue;
        if (isAntigravityReadOnly) {
          readOnly = true;
          readOnlyReason = ANTIGRAVITY_NON_WORKTREE_READONLY_REASON;
        }
      }
    }

    const alwaysEnabled = pluginManaged || isAntigravityBuiltIn;
    const projectEffectiveEnabled = alwaysEnabled
      ? true
      : !isSkillDisabled(projectResolved.disabledSkills, skill.name);
    if (driver === "antigravity" && isAntigravityReadOnly && !builtIn && !projectEffectiveEnabled) {
      continue;
    }

    const lowerKey = skill.name.trim().toLowerCase();
    if (seen.has(lowerKey)) continue;
    seen.add(lowerKey);

    const projectOverrideKey = findCaseInsensitiveKey(rawProjectDisabled, skill.name);
    const threadOverrideKey = findCaseInsensitiveKey(rawThreadSkills, skill.name);
    const threadEffectiveEnabled = alwaysEnabled
      ? true
      : driver === "antigravity" && isAntigravityReadOnly
        ? projectEffectiveEnabled
        : !isSkillDisabled(threadResolved.disabledSkills, skill.name);

    const description = skill.description?.trim() || skill.shortDescription?.trim() || "";
    const shortDescription = extractDistinctShortDescription(description, skill.shortDescription);

    rows.push({
      name: skill.name,
      displayName: skill.displayName?.trim() || skill.name,
      description,
      ...(shortDescription ? { shortDescription } : {}),
      sourceLabel: builtIn ? "内置" : pluginManaged ? "插件" : skillSourceLabel(skill),
      path: skill.path,
      builtIn,
      userInvocationOnly:
        skill.userInvocationOnly === true ||
        (driver === "codex" &&
          Boolean(skill.path && input.codexManualOnlyPaths?.has(skill.path))) ||
        (driver === "antigravity" &&
          Boolean(skill.path && input.antigravityManualOnlyPaths?.has(skill.path))),
      syncedAliasCollision:
        !pluginManaged && !readOnly && !skill.name.includes(":") && syncedAliasNames.has(lowerKey),
      pluginManaged,
      readOnly,
      ...(readOnlyReason ? { readOnlyReason } : {}),
      globalDisabled: isSkillDisabled(input.settings.disabledSkills, skill.name),
      projectHasOverride: isAntigravityBuiltIn ? false : projectOverrideKey !== undefined,
      projectEffectiveEnabled,
      threadHasOverride:
        isAntigravityBuiltIn || (driver === "antigravity" && isAntigravityReadOnly)
          ? false
          : threadOverrideKey !== undefined,
      threadEffectiveEnabled,
    });
  }

  rows.sort((left, right) => left.name.localeCompare(right.name));
  return rows;
}

export interface ProjectSkillRow {
  readonly name: string;
  readonly displayName: string;
  readonly description: string;
  readonly shortDescription?: string | undefined;
  readonly path?: string | undefined;
  readonly providerLabels: ReadonlyArray<string>;
  readonly providerDrivers: ReadonlyArray<ProviderDriverKind>;
  readonly builtIn: boolean;
  readonly userInvocationOnly: boolean;
  readonly syncedAliasCollision: boolean;
  readonly globalDisabled: boolean;
  readonly projectHasOverride: boolean;
  readonly projectEffectiveEnabled: boolean;
}

function isAntigravityExcludableUserSkill(
  skill: Pick<ServerProviderSkill, "name" | "path" | "scope" | "enabled" | "userInvocable">,
  driver: ProviderDriverKind,
): boolean {
  if (isHiddenOrBuiltInSkill(skill, driver)) return false;
  const trimmedName = skill.name.trim();
  if (!trimmedName || trimmedName.includes(":")) return false;
  const normPath = normalizePath(skill.path).toLowerCase();
  // Antigravity manifest `exclude` does not filter CLI-only directories (~/.gemini/antigravity-cli/skills and ~/.gemini/skills).
  if (
    normPath.includes("/.gemini/antigravity-cli/skills/") ||
    normPath.includes("/.gemini/skills/")
  ) {
    return false;
  }
  return true;
}

/**
 * Aggregates visible and built-in toggleable skills for project-level default settings.
 * Includes Antigravity user skills when `includeAntigravitySkills` is enabled (local Sidecar `.agent/skills.json` sync).
 */
export function deriveProjectSkillRows(input: {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly cwd: string | null | undefined;
  readonly settings: ServerSettings;
  readonly projectId: ProjectId;
  readonly codexManualOnlyPaths?: ReadonlySet<string> | undefined;
  readonly includeAntigravitySkills?: boolean | undefined;
}): ReadonlyArray<ProjectSkillRow> {
  const projectResolved = resolveProjectSettings(input.settings, input.projectId).settings;
  const rawProjectDisabled = Object.hasOwn(input.settings.projectSettingsOverrides, input.projectId)
    ? input.settings.projectSettingsOverrides[input.projectId]?.disabledSkills
    : undefined;

  const map = new Map<
    string,
    {
      name: string;
      displayName: string;
      description: string;
      shortDescription: string | undefined;
      path: string | undefined;
      providerLabels: string[];
      providerDrivers: ProviderDriverKind[];
      builtIn: boolean;
      userInvocationOnly: boolean;
    }
  >();

  for (const provider of input.providers) {
    if (!provider.enabled) continue;
    const isNativeSkillDriver = provider.driver === "claudeAgent" || provider.driver === "codex";
    const isAntigravityDriver =
      input.includeAntigravitySkills === true && provider.driver === "antigravity";
    if (!isNativeSkillDriver && !isAntigravityDriver) continue;
    const skills = resolveEffectiveProviderSkillsForCwd(provider, input.cwd);
    const providerLabel = provider.displayName || provider.instanceId;
    for (const skill of skills) {
      if (isAlwaysHiddenSkill(skill)) continue;
      if (isPluginManagedSkill(skill, provider.driver)) continue;
      if (
        provider.driver === "antigravity" &&
        !isAntigravityExcludableUserSkill(skill, provider.driver)
      ) {
        continue;
      }
      const builtIn = isBuiltInToggleableSkill(skill, provider.driver);
      const key = skill.name.trim().toLowerCase();
      const existing = map.get(key);
      const description = skill.description?.trim() || skill.shortDescription?.trim() || "";
      const rawShort = skill.shortDescription?.trim() || undefined;
      const isManualOnly =
        skill.userInvocationOnly === true ||
        (provider.driver === "codex" &&
          Boolean(skill.path && input.codexManualOnlyPaths?.has(skill.path)));
      if (!existing) {
        map.set(key, {
          name: skill.name,
          displayName: skill.displayName?.trim() || skill.name,
          description,
          shortDescription: extractDistinctShortDescription(description, rawShort),
          path: skill.path || undefined,
          providerLabels: [providerLabel],
          providerDrivers: [provider.driver],
          builtIn,
          userInvocationOnly: isManualOnly,
        });
      } else {
        const previousDescription = existing.description;
        if (description && description.length > existing.description.length) {
          existing.description = description;
          if (!existing.shortDescription) {
            existing.shortDescription = extractDistinctShortDescription(
              existing.description,
              previousDescription,
            );
          }
        }
        if (!existing.shortDescription && rawShort) {
          existing.shortDescription = extractDistinctShortDescription(
            existing.description,
            rawShort,
          );
        }
        if (!existing.path && skill.path) {
          existing.path = skill.path;
        }
        if (!builtIn) {
          existing.builtIn = false;
        }
        if (isManualOnly) {
          existing.userInvocationOnly = true;
        }
        if (!existing.providerLabels.includes(providerLabel)) {
          existing.providerLabels.push(providerLabel);
        }
        if (!existing.providerDrivers.includes(provider.driver)) {
          existing.providerDrivers.push(provider.driver);
        }
      }
    }
  }

  const syncedAliasNames = new Set<string>();
  for (const key of map.keys()) {
    if (key.startsWith("anthropic-skills:")) {
      syncedAliasNames.add(key.slice("anthropic-skills:".length));
    }
  }

  return [...map.values()]
    .map((entry): ProjectSkillRow => {
      const lower = entry.name.trim().toLowerCase();
      const shortDescription = extractDistinctShortDescription(
        entry.description,
        entry.shortDescription,
      );
      return {
        name: entry.name,
        displayName: entry.displayName,
        description: entry.description,
        ...(shortDescription ? { shortDescription } : {}),
        ...(entry.path ? { path: entry.path } : {}),
        providerLabels: entry.providerLabels,
        providerDrivers: entry.providerDrivers,
        builtIn: entry.builtIn,
        userInvocationOnly: entry.userInvocationOnly,
        syncedAliasCollision: !entry.name.includes(":") && syncedAliasNames.has(lower),
        globalDisabled: isSkillDisabled(input.settings.disabledSkills, entry.name),
        projectHasOverride: findCaseInsensitiveKey(rawProjectDisabled, entry.name) !== undefined,
        projectEffectiveEnabled: !isSkillDisabled(projectResolved.disabledSkills, entry.name),
      };
    })
    .sort((left, right) => left.name.localeCompare(right.name));
}

export interface LocalToolSearchCandidate {
  readonly id: string;
  readonly kind: "mcp" | "skill";
  readonly name: string;
  readonly displayName?: string;
  readonly description?: string;
  readonly extraText?: string;
}

export interface LocalToolSearchHit {
  readonly id: string;
  readonly kind: "mcp" | "skill";
  readonly name: string;
  readonly matchKind: "exact" | "lexical";
  readonly similarity: null;
  readonly snippet: string;
}

function tokenizeLocal(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const tokens: string[] = [];
  const seen = new Set<string>();
  const add = (value: string) => {
    const norm = value.trim().toLowerCase();
    if (
      !norm ||
      CJK_FILLER_TOKENS.has(norm) ||
      ENGLISH_STOPWORDS.has(norm) ||
      /^[a-z0-9]$/u.test(norm) ||
      seen.has(norm)
    ) {
      return;
    }
    seen.add(norm);
    tokens.push(norm);
  };
  for (const part of trimmed.split(/[\s,，。、；;:：/\\|()（）[\]{}]+/u).filter(Boolean)) {
    add(part);
    for (const sub of part.split(/[-_.:/]+/u).filter(Boolean)) {
      add(sub);
      for (const cp of sub.replace(/([a-z0-9])([A-Z])/gu, "$1 $2").split(/\s+/u)) {
        add(cp);
      }
    }
    const cjkRuns = part.match(/[\p{Script=Han}]+/gu) ?? [];
    for (const run of cjkRuns) {
      if (CJK_SEGMENTER) {
        for (const seg of CJK_SEGMENTER.segment(run)) {
          if (seg.isWordLike && seg.segment.length >= 2) add(seg.segment);
        }
      }
      if (run.length >= 2) {
        for (let i = 0; i <= run.length - 2 && tokens.length < 32; i += 1) {
          add(run.slice(i, i + 2));
        }
      } else if (run.length === 1) {
        add(run);
      }
    }
  }
  return tokens.slice(0, 32);
}

const SHORT_ASCII_RE = /^[a-z0-9]{1,3}$/u;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function fieldContainsTokenLocal(lowerField: string, token: string): boolean {
  if (!lowerField || !token) return false;
  if (SHORT_ASCII_RE.test(token)) {
    return new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(token)}(?:$|[^a-z0-9])`, "u").test(lowerField);
  }
  return lowerField.includes(token);
}

/**
 * Fallback client-side lexical search used on remote environments or when Sidecar is unavailable.
 */
export function searchToolsLocalLexical(
  candidates: readonly LocalToolSearchCandidate[],
  query: string,
): readonly LocalToolSearchHit[] {
  const trimmed = query.trim();
  if (!trimmed) return [];
  const lowerQuery = trimmed.toLowerCase();
  const tokens = tokenizeLocal(trimmed);

  const scored: Array<{
    readonly hit: LocalToolSearchHit;
    readonly exact: boolean;
    readonly score: number;
  }> = [];
  for (const candidate of candidates) {
    const lowerName = candidate.name.toLowerCase();
    const lowerDisplay = (candidate.displayName ?? "").toLowerCase();
    const lowerDesc = (candidate.description ?? "").toLowerCase();
    const lowerExtra = (candidate.extraText ?? "").toLowerCase();

    const exact =
      lowerName === lowerQuery || (lowerDisplay.length > 0 && lowerDisplay === lowerQuery);
    let score = 0;
    if (exact) score += 1000;
    else if (
      lowerName.startsWith(lowerQuery) ||
      (lowerDisplay && lowerDisplay.startsWith(lowerQuery))
    ) {
      score += 400;
    } else if (
      lowerName.includes(lowerQuery) ||
      (lowerDisplay && lowerDisplay.includes(lowerQuery))
    ) {
      score += 240;
    }
    if (lowerDesc.includes(lowerQuery)) score += 120;
    if (lowerExtra.includes(lowerQuery)) score += 100;

    for (const token of tokens) {
      if (
        fieldContainsTokenLocal(lowerName, token) ||
        (lowerDisplay && fieldContainsTokenLocal(lowerDisplay, token))
      ) {
        score += 40;
      }
      if (fieldContainsTokenLocal(lowerDesc, token)) score += 20;
      if (fieldContainsTokenLocal(lowerExtra, token)) score += 16;
    }
    if (score <= 0) continue;

    scored.push({
      exact,
      score,
      hit: {
        id: candidate.id,
        kind: candidate.kind,
        name: candidate.name,
        matchKind: exact ? "exact" : "lexical",
        similarity: null,
        snippet: (candidate.description ?? "").slice(0, 120),
      },
    });
  }

  scored.sort(
    (a, b) =>
      Number(b.exact) - Number(a.exact) ||
      b.score - a.score ||
      a.hit.name.localeCompare(b.hit.name),
  );
  return scored.map((entry) => entry.hit);
}
