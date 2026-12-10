/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom project default tools (MCP + Skill) summary and modal manager */
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  isManagedSettingPath,
  type AuthEnvironmentScope,
  type EnvironmentId,
  type ProjectId,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { useMessages } from "gt-react";
import { FileTextIcon, LanguagesIcon, SearchIcon, XIcon, ZapIcon } from "lucide-react";
import { useContext, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { useProviderWorkspaceSnapshotRefresh } from "../../components/chat/useProviderWorkspaceSnapshotRefresh";
import { ManagedControl, ManagedNotice } from "../../components/ManagedPolicy";
import { McpServerIcon } from "../../components/McpServerIcon";
import { SettingsRow, SettingsSection } from "../../components/settings/settingsLayout";
import { settingsScopeEnvironmentLabel } from "../../components/settings/settingsScopeAxis";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Spinner } from "../../components/ui/spinner";
import { Switch } from "../../components/ui/switch";
import { toastManager } from "../../components/ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../components/ui/tooltip";
import type { SidebarProjectGroupMember } from "../../sidebarProjectGrouping";
import { environmentAtomList, environmentIdsKey } from "../../state/environmentAtomList";
import { useEnvironments } from "../../state/environments";
import { useManagedPolicy } from "../../state/managedPolicy";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { LocalSkillDetailDialog, type LocalSkillDetailTarget } from "./LocalSkillDetailDialog";
import {
  applyProjectMcpOverrideActionToSettings,
  applyProjectSkillOverrideActionToSettings,
  buildProjectMcpOverridePatch,
  buildProjectSkillOverridePatch,
  deriveGlobalMcpRows,
  deriveProjectSkillRows,
  resolveEffectiveProviderSkillsForCwd,
  searchToolsLocalLexical,
  type GlobalMcpRow,
  type LocalToolSearchCandidate,
  type ProjectMcpOverrideAction,
  type ProjectSkillOverrideAction,
  type ProjectSkillRow,
} from "./mcpOverrides";
import {
  searchWorkbenchTools,
  syncAntigravityProjectSkills,
  type ToolSearchCandidatePayload,
  type ToolSearchResultItemData,
} from "./toolsApi";
import { useLocalSkillPolicies } from "./useLocalSkillPolicies";
import {
  useToolDescriptionTranslations,
  type TranslatableDescriptionItem,
} from "./useToolDescriptionTranslations";

const SEARCH_DEBOUNCE_MS = 250;

const memberSettingsListAtom = environmentAtomList(
  "custom-project-mcp-settings",
  serverEnvironment.settingsValueAtom,
);
const memberProvidersListAtom = environmentAtomList(
  "custom-project-tool-providers",
  serverEnvironment.providersValueAtom,
);

type PendingProjectToolAction =
  | {
      readonly id: number;
      readonly memberKey: string;
      readonly category: "mcp";
      readonly action: ProjectMcpOverrideAction;
    }
  | {
      readonly id: number;
      readonly memberKey: string;
      readonly category: "skill";
      readonly action: ProjectSkillOverrideAction;
    };

interface AcknowledgedSettings {
  readonly environmentId: EnvironmentId;
  readonly streamed: ServerSettings | null;
  readonly settings: ServerSettings;
}

type ModalKindFilter = "all" | "mcp" | "skill" | "builtin";
type BuiltInProviderFilter = "claudeAgent" | "codex" | "all";

function rowHasDriver(row: ProjectSkillRow, driver: "claudeAgent" | "codex"): boolean {
  return row.providerDrivers.some((entry) => entry === driver);
}

function matchKindBadge(hit: ToolSearchResultItemData): string {
  switch (hit.matchKind) {
    case "exact":
      return "精确";
    case "hybrid":
      return hit.similarity !== null ? `相关 ${String(Math.round(hit.similarity * 100))}%` : "混合";
    case "semantic":
      return hit.similarity !== null ? `语义 ${String(Math.round(hit.similarity * 100))}%` : "语义";
    default:
      return "匹配";
  }
}

function isScannableProjectSkillProvider(
  provider: ServerProvider,
  includeAntigravity: boolean,
): boolean {
  if (!provider.enabled) return false;
  if (provider.driver === "claudeAgent" || provider.driver === "codex") return true;
  return includeAntigravity && provider.driver === "antigravity";
}

function resolveAntigravityDisabledSkills(
  settings: ServerSettings,
  projectId: ProjectId,
  builtInOnlyLowerNames: ReadonlySet<string>,
): string[] {
  const resolved = resolveProjectSettings(settings, projectId).settings.disabledSkills;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of resolved) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.includes(":")) continue;
    const lower = trimmed.toLowerCase();
    if (builtInOnlyLowerNames.has(lower) || seen.has(lower)) continue;
    seen.add(lower);
    out.push(trimmed);
  }
  return out.sort((left, right) => left.localeCompare(right));
}

function stringListsEqual(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

function reportAntigravitySyncIssues(syncRes: {
  readonly failedDirectories?: readonly { readonly directory: string; readonly error: string }[];
  readonly skippedTracked?: readonly string[];
}): void {
  const failed = Array.isArray(syncRes?.failedDirectories) ? syncRes.failedDirectories : [];
  const skipped = Array.isArray(syncRes?.skippedTracked) ? syncRes.skippedTracked : [];
  if (failed.length > 0) {
    toastManager.add({
      type: "error",
      title: "Antigravity Skill 同步部分失败",
      description: failed[0]!.error,
    });
  } else if (skipped.length > 0) {
    toastManager.add({
      type: "warning",
      title: "部分目录未同步到 Antigravity",
      description: ".agent/skills.json 已被 Git 跟踪，已跳过以避免污染仓库",
    });
  }
}

function ProjectProviderWorkspaceScanner({
  environmentId,
  gitCwd,
  instanceId,
}: {
  readonly environmentId: EnvironmentId;
  readonly gitCwd: string | null;
  readonly instanceId: ProviderInstanceId;
}) {
  useProviderWorkspaceSnapshotRefresh({
    environmentId,
    gitCwd,
    instanceId,
  });
  return null;
}

function ProjectProvidersScanningHint({
  environmentId,
  gitCwd,
  instanceIds,
  anyScanning = false,
}: {
  readonly environmentId: EnvironmentId;
  readonly gitCwd: string | null;
  readonly instanceIds: ReadonlyArray<ProviderInstanceId>;
  readonly anyScanning?: boolean;
}) {
  const head = instanceIds[0];
  const { scanning } = useProviderWorkspaceSnapshotRefresh({
    environmentId,
    gitCwd,
    instanceId: head,
  });
  const nextAnyScanning = anyScanning || scanning;
  if (instanceIds.length > 1) {
    return (
      <ProjectProvidersScanningHint
        environmentId={environmentId}
        gitCwd={gitCwd}
        instanceIds={instanceIds.slice(1)}
        anyScanning={nextAnyScanning}
      />
    );
  }
  if (!nextAnyScanning) return null;
  return (
    <span
      data-project-tools-scanning="true"
      className="inline-flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground"
    >
      <Spinner className="size-3" />
      <span>正在扫描项目 Skill…</span>
    </span>
  );
}

function formatProjectToolActionLabel(
  payload:
    | { readonly category: "mcp"; readonly action: ProjectMcpOverrideAction }
    | { readonly category: "skill"; readonly action: ProjectSkillOverrideAction },
): string {
  if (payload.category === "mcp") {
    return payload.action.name;
  }
  if (payload.action.kind === "batchToggle" || payload.action.kind === "batchReset") {
    return payload.action.label;
  }
  return payload.action.name;
}

function formatMissingScopeReason(missingScopes: ReadonlyArray<AuthEnvironmentScope>): string {
  if (missingScopes.includes(AuthProvidersManageScope)) {
    return "缺少提供方管理权限，无法修改含自定义配置的 MCP";
  }
  if (missingScopes.includes(AuthOrchestrationOperateScope)) {
    return "缺少项目操作权限，无法保存该项目设置";
  }
  if (missingScopes.includes(AuthAccessWriteScope)) {
    return "缺少访问配置写入权限";
  }
  return "缺少设置写入权限";
}

function summarizeProjectTools(
  mcpRows: ReadonlyArray<GlobalMcpRow>,
  skillRows: ReadonlyArray<ProjectSkillRow>,
): string {
  const parts: string[] = [];
  if (mcpRows.length > 0) {
    const enabledMcps = mcpRows.filter((row) => row.projectEffectiveEnabled).length;
    parts.push(`${String(mcpRows.length)} 个 MCP（已开 ${String(enabledMcps)}）`);
  }
  const userSkills = skillRows.filter((row) => !row.builtIn);
  if (userSkills.length > 0) {
    const enabledSkills = userSkills.filter((row) => row.projectEffectiveEnabled).length;
    parts.push(`${String(userSkills.length)} 个 Skill（已开 ${String(enabledSkills)}）`);
  }
  const builtInSkills = skillRows.filter((row) => row.builtIn);
  if (builtInSkills.length > 0) {
    const enabledBuiltIns = builtInSkills.filter((row) => row.projectEffectiveEnabled).length;
    parts.push(`${String(builtInSkills.length)} 个内置（已开 ${String(enabledBuiltIns)}）`);
  }
  return parts.join(" · ");
}

export function ProjectMcpSettings({
  members,
}: {
  readonly members: ReadonlyArray<SidebarProjectGroupMember>;
}) {
  const { environments } = useEnvironments();
  const localEnvironmentId = useAtomValue(localEnvironmentIdAtom);
  const seenKeys = new Set<string>();
  const uniqueMembers: SidebarProjectGroupMember[] = [];
  for (const member of members) {
    const key = `${member.environmentId}\0${member.id}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    uniqueMembers.push(member);
  }

  const envKey = environmentIdsKey(uniqueMembers.map((member) => member.environmentId));
  const settingsList = useAtomValue(memberSettingsListAtom(envKey));
  const providersList = useAtomValue(memberProvidersListAtom(envKey));

  const membersWithTools: SidebarProjectGroupMember[] = [];
  const pendingScanMembers: Array<{
    readonly member: SidebarProjectGroupMember;
    readonly providerIds: ReadonlyArray<ProviderInstanceId>;
    readonly isDisconnected: boolean;
  }> = [];

  for (let index = 0; index < uniqueMembers.length; index += 1) {
    const member = uniqueMembers[index]!;
    const settings = settingsList[index];
    if (!settings) continue;
    const providers = providersList[index] ?? [];
    const isLocalMember =
      localEnvironmentId !== null && localEnvironmentId === member.environmentId;
    const mcpRows = deriveGlobalMcpRows({ settings, projectId: member.id });
    const skillRows =
      mcpRows.length > 0
        ? []
        : deriveProjectSkillRows({
            providers,
            cwd: member.workspaceRoot,
            settings,
            projectId: member.id,
            includeAntigravitySkills: isLocalMember,
          });
    if (mcpRows.length > 0 || skillRows.length > 0) {
      membersWithTools.push(member);
    } else {
      const providerIds = providers
        .filter((provider) => isScannableProjectSkillProvider(provider, isLocalMember))
        .map((provider) => provider.instanceId);
      if (providerIds.length > 0) {
        const env = environments.find((entry) => entry.environmentId === member.environmentId);
        const isDisconnected = env !== undefined && env.connection.phase !== "connected";
        pendingScanMembers.push({ member, providerIds, isDisconnected });
      }
    }
  }

  const hiddenScanners = pendingScanMembers.flatMap(({ member, providerIds, isDisconnected }) =>
    providerIds.map((instanceId) => (
      <ProjectProviderWorkspaceScanner
        key={`pending:${member.environmentId}:${member.id}:${instanceId}`}
        environmentId={member.environmentId}
        gitCwd={isDisconnected ? null : member.workspaceRoot}
        instanceId={instanceId}
      />
    )),
  );

  if (membersWithTools.length === 0) {
    return hiddenScanners.length > 0 ? <>{hiddenScanners}</> : null;
  }

  const envCounts = new Map<EnvironmentId, number>();
  for (const member of membersWithTools) {
    envCounts.set(member.environmentId, (envCounts.get(member.environmentId) ?? 0) + 1);
  }

  return (
    <>
      {hiddenScanners}
      <SettingsSection
        id="project-mcp-tools"
        title="默认工具"
        description="按项目覆盖默认 MCP 与 Skill，下次建立会话生效"
      >
        {membersWithTools.map((member) => (
          <MemberProjectToolSummaryRow
            key={`${member.environmentId}:${member.id}`}
            member={member}
            showMemberHeading={membersWithTools.length > 1}
            showWorkspaceRoot={(envCounts.get(member.environmentId) ?? 0) > 1}
          />
        ))}
      </SettingsSection>
    </>
  );
}

function MemberProjectToolSummaryRow({
  member,
  showMemberHeading,
  showWorkspaceRoot,
}: {
  readonly member: SidebarProjectGroupMember;
  readonly showMemberHeading: boolean;
  readonly showWorkspaceRoot: boolean;
}) {
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const environmentId = member.environmentId;
  const projectId = member.id;
  const memberKey = `${environmentId}\0${projectId}`;

  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const providers = useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? [];
  const localEnvironmentId = useAtomValue(localEnvironmentIdAtom);
  const isLocalWorkbench = localEnvironmentId !== null && localEnvironmentId === environmentId;
  const policy = useManagedPolicy(environmentId);
  const { environments } = useEnvironments();
  const environment = environments.find((entry) => entry.environmentId === environmentId);
  const isDisconnected = environment !== undefined && environment.connection.phase !== "connected";

  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const canManageProviders = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const canWriteAccess = useEnvironmentScope(environmentId, AuthAccessWriteScope);

  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    reportFailure: false,
  });

  const [dialogOpen, setDialogOpen] = useState(false);
  const [pendingActions, setPendingActions] = useState<ReadonlyArray<PendingProjectToolAction>>([]);
  const [acknowledgedState, setAcknowledgedState] = useState<AcknowledgedSettings | null>(null);
  const queueRef = useRef<Promise<void>>(Promise.resolve());
  const acknowledgedRef = useRef<AcknowledgedSettings | null>(null);
  const nextActionIdRef = useRef(0);
  const openerButtonRef = useRef<HTMLButtonElement | null>(null);

  const codexSkillPaths: string[] = [];
  const codexRefreshParts: string[] = [];
  for (const provider of providers) {
    if (!provider.enabled || provider.driver !== "codex") continue;
    const wsCheckedAt =
      provider.workspaceSnapshots?.find((snapshot) => snapshot.cwd === member.workspaceRoot)
        ?.checkedAt ?? "";
    codexRefreshParts.push(`${provider.instanceId}:${provider.checkedAt ?? ""}:${wsCheckedAt}`);
    for (const skill of resolveEffectiveProviderSkillsForCwd(provider, member.workspaceRoot)) {
      if (!skill.enabled || skill.userInvocable === false || !skill.path.trim()) continue;
      codexSkillPaths.push(skill.path);
    }
  }
  const codexManualOnlyPaths = useLocalSkillPolicies({
    environmentId,
    enabled: isLocalWorkbench && dialogOpen && codexSkillPaths.length > 0,
    skillPaths: codexSkillPaths,
    refreshKey: codexRefreshParts.join("|"),
  });

  const hasAntigravityProvider = providers.some(
    (provider) => provider.enabled && provider.driver === "antigravity",
  );

  const confirmedSettings =
    settings !== null &&
    acknowledgedState !== null &&
    acknowledgedState.environmentId === environmentId &&
    acknowledgedState.streamed === settings
      ? acknowledgedState.settings
      : settings;

  const effectiveSettings =
    confirmedSettings === null
      ? null
      : pendingActions
          .filter((item) => item.memberKey === memberKey)
          .reduce(
            (current, item) =>
              item.category === "mcp"
                ? applyProjectMcpOverrideActionToSettings(current, projectId, item.action)
                : applyProjectSkillOverrideActionToSettings(current, projectId, item.action),
            confirmedSettings,
          );

  const mcpRows =
    effectiveSettings === null
      ? []
      : deriveGlobalMcpRows({ settings: effectiveSettings, projectId });
  const skillRows =
    effectiveSettings === null
      ? []
      : deriveProjectSkillRows({
          providers,
          cwd: member.workspaceRoot,
          settings: effectiveSettings,
          projectId,
          codexManualOnlyPaths,
          includeAntigravitySkills: isLocalWorkbench,
        });
  const builtInOnlySkillNames = new Set(
    skillRows.filter((row) => row.builtIn).map((row) => row.name.trim().toLowerCase()),
  );

  if (settings === null || effectiveSettings === null) return null;

  if (mcpRows.length === 0 && skillRows.length === 0) return null;

  const hasScope = (scope: AuthEnvironmentScope): boolean => {
    switch (scope) {
      case AuthSettingsWriteScope:
        return canWriteSettings;
      case AuthProvidersManageScope:
        return canManageProviders;
      case AuthOrchestrationOperateScope:
        return canOperate;
      case AuthAccessWriteScope:
        return canWriteAccess;
      default:
        return false;
    }
  };

  const environmentLabel = environment
    ? settingsScopeEnvironmentLabel(environment, environments)
    : (member.environmentLabel ?? environmentId);

  const enqueueAction = (
    payload:
      | { readonly category: "mcp"; readonly action: ProjectMcpOverrideAction }
      | { readonly category: "skill"; readonly action: ProjectSkillOverrideAction },
  ) => {
    const id = ++nextActionIdRef.current;
    const settingsAtEnqueue = settings;
    const item: PendingProjectToolAction =
      payload.category === "mcp"
        ? { id, memberKey, category: "mcp", action: payload.action }
        : { id, memberKey, category: "skill", action: payload.action };
    setPendingActions((current) => [...current, item]);

    const clearPending = () => {
      setPendingActions((current) => current.filter((entry) => entry.id !== id));
    };

    const runAction = async () => {
      const streamed = registry.get(serverEnvironment.settingsValueAtom(environmentId));
      const saved = acknowledgedRef.current;
      const liveSettings =
        saved !== null && saved.environmentId === environmentId && saved.streamed === streamed
          ? saved.settings
          : (streamed ?? settingsAtEnqueue);
      if (liveSettings === null) return;

      const built =
        payload.category === "mcp"
          ? buildProjectMcpOverridePatch(liveSettings, projectId, payload.action)
          : buildProjectSkillOverridePatch(liveSettings, projectId, payload.action);
      if (!built.changed) return;

      const prevAntigravityDisabled =
        payload.category === "skill" && isLocalWorkbench && hasAntigravityProvider
          ? resolveAntigravityDisabledSkills(liveSettings, projectId, builtInOnlySkillNames)
          : null;

      const result = await updateSettings({
        environmentId,
        input: { patch: built.patch },
      });
      if (result._tag === "Success") {
        const nextStreamed = registry.get(serverEnvironment.settingsValueAtom(environmentId));
        const nextAck: AcknowledgedSettings = {
          environmentId,
          streamed: nextStreamed,
          settings: result.value,
        };
        acknowledgedRef.current = nextAck;
        setAcknowledgedState(nextAck);

        if (prevAntigravityDisabled !== null) {
          const nextAntigravityDisabled = resolveAntigravityDisabledSkills(
            result.value,
            projectId,
            builtInOnlySkillNames,
          );
          if (!stringListsEqual(prevAntigravityDisabled, nextAntigravityDisabled)) {
            try {
              const syncRes = await syncAntigravityProjectSkills({
                environmentId,
                projectId,
                disabledSkills: nextAntigravityDisabled,
              });
              reportAntigravitySyncIssues(syncRes);
            } catch (error: unknown) {
              toastManager.add({
                type: "error",
                title: "Antigravity Skill 同步失败",
                description: error instanceof Error ? error.message : String(error),
              });
            }
          }
        }
        return;
      }
      const actionLabel = formatProjectToolActionLabel(payload);
      toastManager.add({
        type: "error",
        title: `无法更新 ${actionLabel}`,
        description: formatEnvironmentQueryError(result.cause, m),
      });
    };

    queueRef.current = queueRef.current.then(runAction).then(clearPending, (error: unknown) => {
      clearPending();
      const actionLabel = formatProjectToolActionLabel(payload);
      toastManager.add({
        type: "error",
        title: `无法更新 ${actionLabel}`,
        description: error instanceof Error ? error.message : String(error),
      });
    });
  };

  const scannableProviderIds = providers
    .filter((provider) => isScannableProjectSkillProvider(provider, isLocalWorkbench))
    .map((provider) => provider.instanceId);

  const overrideCount =
    mcpRows.filter((row) => row.projectHasOverride).length +
    skillRows.filter((row) => row.projectHasOverride).length;
  const summaryText = summarizeProjectTools(mcpRows, skillRows);
  const labelSuffix = showMemberHeading ? ` (${environmentLabel})` : "";

  const handleOpenDialog = () => {
    setDialogOpen(true);
    if (!isLocalWorkbench || !hasAntigravityProvider || !canWriteSettings || isDisconnected) {
      return;
    }
    const initialDisabled = resolveAntigravityDisabledSkills(
      effectiveSettings,
      projectId,
      builtInOnlySkillNames,
    );
    if (initialDisabled.length === 0) return;
    const builtInSnapshot = new Set(builtInOnlySkillNames);
    const runReconcile = async () => {
      const streamed = registry.get(serverEnvironment.settingsValueAtom(environmentId));
      const saved = acknowledgedRef.current;
      const liveSettings =
        saved !== null && saved.environmentId === environmentId && saved.streamed === streamed
          ? saved.settings
          : (streamed ?? effectiveSettings);
      const nextDisabled = resolveAntigravityDisabledSkills(
        liveSettings,
        projectId,
        builtInSnapshot,
      );
      if (nextDisabled.length === 0) return;
      try {
        const syncRes = await syncAntigravityProjectSkills({
          environmentId,
          projectId,
          disabledSkills: nextDisabled,
        });
        reportAntigravitySyncIssues(syncRes);
      } catch (error: unknown) {
        toastManager.add({
          type: "error",
          title: "Antigravity Skill 同步失败",
          description: error instanceof Error ? error.message : String(error),
        });
      }
    };
    queueRef.current = queueRef.current.then(runReconcile, runReconcile);
  };

  return (
    <>
      {scannableProviderIds.map((instanceId) => (
        <ProjectProviderWorkspaceScanner
          key={instanceId}
          environmentId={environmentId}
          gitCwd={isDisconnected ? null : member.workspaceRoot}
          instanceId={instanceId}
        />
      ))}

      <SettingsRow
        data-project-mcp-member={`${environmentId}:${projectId}`}
        data-project-tools-summary-row={`${environmentId}:${projectId}`}
        title={
          <span className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span className="min-w-0 truncate">
              {showMemberHeading ? environmentLabel : "MCP 与 Skill"}
            </span>
            {showWorkspaceRoot ? (
              <span className="min-w-0 truncate font-normal text-xs text-muted-foreground">
                {member.workspaceRoot}
              </span>
            ) : null}
            {overrideCount > 0 ? (
              <Badge size="sm" variant="secondary" data-project-tools-override-count="true">
                <span className="tabular-nums">已覆盖 {overrideCount} 项</span>
              </Badge>
            ) : null}
          </span>
        }
        description={summaryText}
        status={isDisconnected ? "环境未连接" : undefined}
        control={
          <Button
            ref={openerButtonRef}
            type="button"
            size="sm"
            variant="outline"
            data-project-tools-manage={`${environmentId}:${projectId}`}
            aria-label={`管理默认工具${labelSuffix}`}
            onClick={handleOpenDialog}
          >
            管理
          </Button>
        }
      />

      {dialogOpen ? (
        <ProjectToolsManagerDialog
          environmentId={environmentId}
          projectId={projectId}
          environmentLabel={environmentLabel}
          workspaceRoot={member.workspaceRoot}
          showWorkspaceRoot={showWorkspaceRoot}
          showMemberHeading={showMemberHeading}
          isLocalWorkbench={isLocalWorkbench}
          isDisconnected={isDisconnected}
          hasAntigravityProvider={hasAntigravityProvider}
          scannableProviderIds={scannableProviderIds}
          effectiveSettings={effectiveSettings}
          mcpRows={mcpRows}
          skillRows={skillRows}
          policy={policy}
          hasScope={hasScope}
          onEnqueueAction={enqueueAction}
          onClose={() => {
            setDialogOpen(false);
            window.setTimeout(() => {
              openerButtonRef.current?.focus();
            }, 0);
          }}
        />
      ) : null}
    </>
  );
}

interface ProjectToolsManagerDialogProps {
  readonly environmentId: EnvironmentId;
  readonly projectId: SidebarProjectGroupMember["id"];
  readonly environmentLabel: string;
  readonly workspaceRoot: string;
  readonly showWorkspaceRoot: boolean;
  readonly showMemberHeading: boolean;
  readonly isLocalWorkbench: boolean;
  readonly isDisconnected: boolean;
  readonly hasAntigravityProvider: boolean;
  readonly scannableProviderIds: ReadonlyArray<ProviderInstanceId>;
  readonly effectiveSettings: ServerSettings;
  readonly mcpRows: ReadonlyArray<GlobalMcpRow>;
  readonly skillRows: ReadonlyArray<ProjectSkillRow>;
  readonly policy: ReturnType<typeof useManagedPolicy>;
  readonly hasScope: (scope: AuthEnvironmentScope) => boolean;
  readonly onEnqueueAction: (
    payload:
      | { readonly category: "mcp"; readonly action: ProjectMcpOverrideAction }
      | { readonly category: "skill"; readonly action: ProjectSkillOverrideAction },
  ) => void;
  readonly onClose: () => void;
}

function ProjectToolsManagerDialog({
  environmentId,
  projectId,
  environmentLabel,
  workspaceRoot,
  showWorkspaceRoot,
  showMemberHeading,
  isLocalWorkbench,
  isDisconnected,
  hasAntigravityProvider,
  scannableProviderIds,
  effectiveSettings,
  mcpRows,
  skillRows,
  policy,
  hasScope,
  onEnqueueAction,
  onClose,
}: ProjectToolsManagerDialogProps) {
  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [kindFilter, setKindFilter] = useState<ModalKindFilter>("all");
  const [builtInProviderFilter, setBuiltInProviderFilter] =
    useState<BuiltInProviderFilter>("claudeAgent");
  const [searchNonce, setSearchNonce] = useState(0);
  const [detailSkill, setDetailSkill] = useState<LocalSkillDetailTarget | null>(null);
  const [searchState, setSearchState] = useState<{
    readonly key: string;
    readonly items: readonly ToolSearchResultItemData[] | null;
    readonly mode: "hybrid" | "lexical";
    readonly degraded: boolean;
  } | null>(null);
  const debounceTimerRef = useRef<number | null>(null);

  const translatableItems: TranslatableDescriptionItem[] = [];
  for (const row of skillRows) {
    if (row.description) {
      translatableItems.push({ id: `skill:${row.name}`, text: row.description });
    }
  }
  const descTranslations = useToolDescriptionTranslations({
    environmentId,
    enabled: isLocalWorkbench,
    items: translatableItems,
  });

  const userSkillRows = skillRows.filter((row) => !row.builtIn);
  const builtInSkillRows = skillRows.filter((row) => row.builtIn);

  const filterTabs: Array<{ readonly id: ModalKindFilter; readonly label: string }> = [
    { id: "all", label: "全部" },
  ];
  if (mcpRows.length > 0) filterTabs.push({ id: "mcp", label: "MCP" });
  if (userSkillRows.length > 0) filterTabs.push({ id: "skill", label: "Skill" });
  if (builtInSkillRows.length > 0) filterTabs.push({ id: "builtin", label: "内置" });
  const effectiveFilter: ModalKindFilter = filterTabs.some((tab) => tab.id === kindFilter)
    ? kindFilter
    : "all";

  const apiKindFilter: "all" | "mcp" | "skill" =
    effectiveFilter === "all" ? "all" : effectiveFilter === "mcp" ? "mcp" : "skill";
  const scopedMcpRows = effectiveFilter === "all" || effectiveFilter === "mcp" ? mcpRows : [];
  const scopedUserSkillRows =
    effectiveFilter === "all" || effectiveFilter === "skill" ? userSkillRows : [];
  const scopedBuiltInSkillRows =
    effectiveFilter === "all" || effectiveFilter === "builtin" ? builtInSkillRows : [];
  const scopedSkillRows =
    effectiveFilter === "all"
      ? skillRows
      : effectiveFilter === "skill"
        ? userSkillRows
        : effectiveFilter === "builtin"
          ? builtInSkillRows
          : [];

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- debounces non-empty tool search queries by 250ms to match ThreadToolsPickerDialog without pre-filter list jumping
  useEffect(() => {
    const trimmed = query.trim();
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    if (trimmed.length === 0) {
      return;
    }
    if (trimmed === debouncedQuery) return;
    debounceTimerRef.current = window.setTimeout(() => {
      debounceTimerRef.current = null;
      setDebouncedQuery(trimmed);
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
    };
  }, [query, debouncedQuery]);

  const activeQuery = debouncedQuery.trim();
  const isSearchActive = activeQuery.length > 0;
  const remoteCandidatesPayload =
    isLocalWorkbench && isSearchActive
      ? JSON.stringify([
          ...scopedMcpRows.map((row): ToolSearchCandidatePayload => ({
            id: `mcp:${row.name}`,
            kind: "mcp",
            name: row.name,
            transportType: row.transportType,
            description: row.summary,
          })),
          ...scopedSkillRows.map((row): ToolSearchCandidatePayload => ({
            id: `skill:${row.name}`,
            kind: "skill",
            name: row.name,
            ...(row.displayName !== row.name ? { displayName: row.displayName } : {}),
            ...(row.description ? { description: row.description } : {}),
            ...(row.shortDescription ? { shortDescription: row.shortDescription } : {}),
            sourceLabel: row.builtIn
              ? `${row.providerLabels.join(" / ")} 内置`
              : row.providerLabels.join(" / "),
          })),
        ])
      : "";

  const searchRequestKey = isSearchActive
    ? `${environmentId}\0${projectId}\0${workspaceRoot}\0${effectiveFilter}\0${activeQuery}\0${remoteCandidatesPayload}\0${String(searchNonce)}`
    : "";

  const currentRemoteState =
    isLocalWorkbench && Boolean(searchRequestKey) && searchState?.key === searchRequestKey
      ? searchState
      : null;
  const searchLoading =
    isLocalWorkbench && Boolean(searchRequestKey) && currentRemoteState === null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- executes a single debounced backend vector+BM25 search on local workbench and degrades cleanly to local lexical search on failure
  useEffect(() => {
    if (!isLocalWorkbench || !searchRequestKey || !activeQuery || !remoteCandidatesPayload) return;

    let candidates: ToolSearchCandidatePayload[];
    try {
      candidates = JSON.parse(remoteCandidatesPayload) as ToolSearchCandidatePayload[];
    } catch {
      return;
    }

    const controller = new AbortController();
    void searchWorkbenchTools({
      environmentId,
      projectId,
      query: activeQuery,
      kindFilter: apiKindFilter,
      candidates,
      signal: controller.signal,
    })
      .then((res) => {
        if (controller.signal.aborted) return;
        setSearchState({
          key: searchRequestKey,
          items: Array.isArray(res?.items) ? res.items : null,
          mode: res?.mode === "hybrid" ? "hybrid" : "lexical",
          degraded: res?.degraded ?? !Array.isArray(res?.items),
        });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        if (error instanceof DOMException && error.name === "AbortError") return;
        setSearchState({
          key: searchRequestKey,
          items: null,
          mode: "lexical",
          degraded: true,
        });
      });

    return () => {
      controller.abort();
    };
  }, [
    isLocalWorkbench,
    searchRequestKey,
    activeQuery,
    remoteCandidatesPayload,
    environmentId,
    projectId,
    apiKindFilter,
  ]);

  const triggerImmediateSearch = () => {
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    const trimmed = query.trim();
    if (trimmed === debouncedQuery) {
      if (trimmed.length > 0) setSearchNonce((n) => n + 1);
    } else {
      setDebouncedQuery(trimmed);
    }
  };

  const useLocalFallback =
    isSearchActive &&
    (!isLocalWorkbench || (currentRemoteState !== null && currentRemoteState.items === null));

  const buildLocalSearchResults = (): readonly ToolSearchResultItemData[] => {
    const localCandidates: LocalToolSearchCandidate[] = [];
    for (const row of scopedMcpRows) {
      localCandidates.push({
        id: `mcp:${row.name}`,
        kind: "mcp",
        name: row.name,
        description: row.summary,
        extraText: row.transportType,
      });
    }
    for (const row of scopedSkillRows) {
      const translated = descTranslations.resolveText(`skill:${row.name}`, row.description);
      const extraParts = [
        ...row.providerLabels,
        ...(row.builtIn ? ["内置"] : []),
        ...(row.shortDescription ? [row.shortDescription] : []),
        ...(translated && translated !== row.description ? [translated] : []),
      ];
      localCandidates.push({
        id: `skill:${row.name}`,
        kind: "skill",
        name: row.name,
        displayName: row.displayName,
        description: row.description,
        extraText: extraParts.join(" "),
      });
    }
    return searchToolsLocalLexical(localCandidates, activeQuery);
  };

  const searchResults: readonly ToolSearchResultItemData[] = useLocalFallback
    ? buildLocalSearchResults()
    : (currentRemoteState?.items ?? []);

  const matchedMcpEntries: Array<{
    readonly row: GlobalMcpRow;
    readonly hit?: ToolSearchResultItemData;
  }> = [];
  const matchedUserSkillEntries: Array<{
    readonly row: ProjectSkillRow;
    readonly hit?: ToolSearchResultItemData;
  }> = [];
  const matchedBuiltInSkillEntries: Array<{
    readonly row: ProjectSkillRow;
    readonly hit?: ToolSearchResultItemData;
  }> = [];

  if (isSearchActive) {
    if (!searchLoading) {
      const mcpByName = new Map(scopedMcpRows.map((row) => [row.name, row]));
      const userSkillByLowerName = new Map(
        scopedUserSkillRows.map((row) => [row.name.toLowerCase(), row]),
      );
      const builtInSkillByLowerName = new Map(
        scopedBuiltInSkillRows.map((row) => [row.name.toLowerCase(), row]),
      );
      const seenMcp = new Set<string>();
      const seenUserSkill = new Set<string>();
      const seenBuiltInSkill = new Set<string>();

      for (const hit of searchResults) {
        if (hit.kind === "mcp") {
          const row = mcpByName.get(hit.name);
          if (row && !seenMcp.has(row.name)) {
            seenMcp.add(row.name);
            matchedMcpEntries.push({ row, hit });
          }
        } else {
          const lowerName = hit.name.toLowerCase();
          const userRow = userSkillByLowerName.get(lowerName);
          if (userRow && !seenUserSkill.has(lowerName)) {
            seenUserSkill.add(lowerName);
            matchedUserSkillEntries.push({ row: userRow, hit });
            continue;
          }
          const builtInRow = builtInSkillByLowerName.get(lowerName);
          if (builtInRow && !seenBuiltInSkill.has(lowerName)) {
            seenBuiltInSkill.add(lowerName);
            matchedBuiltInSkillEntries.push({ row: builtInRow, hit });
          }
        }
      }
    }
  } else {
    for (const row of scopedMcpRows) {
      matchedMcpEntries.push({ row });
    }
    for (const row of scopedUserSkillRows) {
      matchedUserSkillEntries.push({ row });
    }
    for (const row of scopedBuiltInSkillRows) {
      matchedBuiltInSkillEntries.push({ row });
    }
  }

  const labelSuffix = showMemberHeading ? ` (${environmentLabel})` : "";
  const totalTools = mcpRows.length + skillRows.length;
  const overrideCount =
    mcpRows.filter((row) => row.projectHasOverride).length +
    skillRows.filter((row) => row.projectHasOverride).length;

  const hasClaudeBuiltIns = builtInSkillRows.some((row) => rowHasDriver(row, "claudeAgent"));
  const hasCodexBuiltIns = builtInSkillRows.some((row) => rowHasDriver(row, "codex"));
  const hasBothBuiltInProviders = hasClaudeBuiltIns && hasCodexBuiltIns;
  const singleBuiltInProviderLabel =
    hasClaudeBuiltIns && !hasCodexBuiltIns
      ? "Claude"
      : !hasClaudeBuiltIns && hasCodexBuiltIns
        ? "Codex"
        : null;

  const claudeBuiltInEntries = matchedBuiltInSkillEntries.filter(({ row }) =>
    rowHasDriver(row, "claudeAgent"),
  );
  const codexBuiltInEntries = matchedBuiltInSkillEntries.filter(({ row }) =>
    rowHasDriver(row, "codex"),
  );

  const effectiveBuiltInProvider: BuiltInProviderFilter = !hasBothBuiltInProviders
    ? "all"
    : isSearchActive &&
        matchedBuiltInSkillEntries.length > 0 &&
        ((builtInProviderFilter === "claudeAgent" && claudeBuiltInEntries.length === 0) ||
          (builtInProviderFilter === "codex" && codexBuiltInEntries.length === 0))
      ? "all"
      : builtInProviderFilter;

  const displayedBuiltInSkillEntries =
    effectiveBuiltInProvider === "claudeAgent"
      ? claudeBuiltInEntries
      : effectiveBuiltInProvider === "codex"
        ? codexBuiltInEntries
        : matchedBuiltInSkillEntries;

  const builtInProviderPills: ReadonlyArray<{
    readonly id: BuiltInProviderFilter;
    readonly label: string;
    readonly count: number;
  }> = [
    { id: "claudeAgent", label: "Claude", count: claudeBuiltInEntries.length },
    { id: "codex", label: "Codex", count: codexBuiltInEntries.length },
    { id: "all", label: "全部", count: matchedBuiltInSkillEntries.length },
  ];

  const builtInProviderScopeLabel =
    effectiveBuiltInProvider === "claudeAgent"
      ? "Claude 内置 Skill"
      : effectiveBuiltInProvider === "codex"
        ? "Codex 内置 Skill"
        : "内置 Skill";

  const builtInBatchActionLabel = isSearchActive
    ? effectiveBuiltInProvider === "all"
      ? "匹配的内置 Skill"
      : `匹配的 ${builtInProviderScopeLabel}`
    : builtInProviderScopeLabel;

  const builtInManaged = isManagedSettingPath(policy, "disabledSkills");
  const visibleBuiltInNames = displayedBuiltInSkillEntries.map((entry) => entry.row.name);
  const hasAnyEnabledBuiltIn = displayedBuiltInSkillEntries.some(
    (entry) => entry.row.projectEffectiveEnabled,
  );
  const hasAnyOverriddenBuiltIn = displayedBuiltInSkillEntries.some(
    (entry) => entry.row.projectHasOverride,
  );
  const batchToggleTargetEnabled = !hasAnyEnabledBuiltIn;
  const batchToggleAction: ProjectSkillOverrideAction = {
    kind: "batchToggle",
    names: visibleBuiltInNames,
    enabled: batchToggleTargetEnabled,
    label: builtInBatchActionLabel,
  };
  const batchTogglePlan =
    visibleBuiltInNames.length > 0
      ? buildProjectSkillOverridePatch(effectiveSettings, projectId, batchToggleAction)
      : null;
  const batchToggleDisabled =
    builtInManaged ||
    isDisconnected ||
    batchTogglePlan === null ||
    !batchTogglePlan.changed ||
    batchTogglePlan.requiredScopes.some((scope) => !hasScope(scope));

  const batchResetAction: ProjectSkillOverrideAction = {
    kind: "batchReset",
    names: visibleBuiltInNames,
    label: builtInBatchActionLabel,
  };
  const batchResetPlan =
    hasAnyOverriddenBuiltIn && visibleBuiltInNames.length > 0
      ? buildProjectSkillOverridePatch(effectiveSettings, projectId, batchResetAction)
      : null;
  const batchResetDisabled =
    builtInManaged ||
    isDisconnected ||
    batchResetPlan === null ||
    !batchResetPlan.changed ||
    batchResetPlan.requiredScopes.some((scope) => !hasScope(scope));

  const builtInBatchResetAriaLabel = isSearchActive
    ? `恢复当前筛选的内置 Skill${labelSuffix} 为默认`
    : effectiveBuiltInProvider === "all"
      ? `恢复全部内置 Skill${labelSuffix} 为默认`
      : `恢复 ${builtInProviderScopeLabel}${labelSuffix} 为默认`;

  const builtInBatchToggleAriaLabel = batchToggleTargetEnabled
    ? isSearchActive
      ? `开启当前筛选的内置 Skill${labelSuffix}`
      : effectiveBuiltInProvider === "all"
        ? `全部开启内置 Skill${labelSuffix}`
        : `开启 ${builtInProviderScopeLabel}${labelSuffix}`
    : isSearchActive
      ? `关闭当前筛选的内置 Skill${labelSuffix}`
      : effectiveBuiltInProvider === "all"
        ? `全部关闭内置 Skill${labelSuffix}`
        : `关闭 ${builtInProviderScopeLabel}${labelSuffix}`;

  if (typeof document === "undefined") return null;

  return createPortal(
    <div
      data-project-tools-dialog="true"
      data-project-tools-scope={projectId}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && detailSkill === null) {
          onClose();
        }
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape" && detailSkill === null) {
          event.preventDefault();
          onClose();
        }
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`默认工具${labelSuffix}`}
        className="flex max-h-[82vh] w-full max-w-xl animate-step-in flex-col overflow-hidden rounded-xl border border-border bg-card text-card-foreground shadow-xl"
      >
        <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-2.5">
          <div className="flex min-w-0 items-center gap-2">
            <h2 className="truncate text-sm font-semibold">默认工具</h2>
            {showMemberHeading ? (
              <Badge variant="outline" size="sm" className="shrink-0">
                {environmentLabel}
              </Badge>
            ) : null}
            {showWorkspaceRoot && workspaceRoot ? (
              <span className="min-w-0 truncate text-xs text-muted-foreground">
                {workspaceRoot}
              </span>
            ) : null}
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {isLocalWorkbench && descTranslations.hasTranslatableItems ? (
              <Button
                type="button"
                size="xs"
                variant={descTranslations.showTranslated ? "secondary" : "ghost"}
                data-project-tools-translate-toggle="true"
                aria-label={descTranslations.showTranslated ? "切换英文原描述" : "译为中文描述"}
                onClick={() => descTranslations.setShowTranslated((current) => !current)}
              >
                {descTranslations.translating ? (
                  <Spinner className="size-3" />
                ) : (
                  <LanguagesIcon className="size-3.5" aria-hidden />
                )}
                <span>{descTranslations.showTranslated ? "中文" : "原文"}</span>
              </Button>
            ) : null}
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              aria-label="关闭默认工具"
              onClick={onClose}
            >
              <XIcon className="size-4" />
            </Button>
          </div>
        </div>

        <div className="space-y-2 border-b border-border/70 px-4 py-2.5">
          <div className="flex items-center gap-2">
            {searchLoading ? (
              <Spinner className="size-3.5 shrink-0" />
            ) : (
              <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
            )}
            <div className="min-w-0 flex-1">
              <Input
                size="sm"
                autoFocus
                aria-label="筛选默认 MCP 或 Skill"
                value={query}
                onChange={(event) => {
                  const next = event.currentTarget.value;
                  setQuery(next);
                  if (next.trim().length === 0) {
                    if (debounceTimerRef.current !== null) {
                      window.clearTimeout(debounceTimerRef.current);
                      debounceTimerRef.current = null;
                    }
                    setDebouncedQuery("");
                  }
                }}
                onKeyDown={(event) => {
                  if (
                    event.key === "Enter" &&
                    !event.metaKey &&
                    !event.ctrlKey &&
                    !event.nativeEvent.isComposing
                  ) {
                    event.preventDefault();
                    event.stopPropagation();
                    triggerImmediateSearch();
                  }
                }}
                placeholder="用自然语言或名称搜索 MCP 与 Skill…"
              />
            </div>
            {query.length > 0 ? (
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-label="清空筛选"
                onClick={() => {
                  if (debounceTimerRef.current !== null) {
                    window.clearTimeout(debounceTimerRef.current);
                    debounceTimerRef.current = null;
                  }
                  setQuery("");
                  setDebouncedQuery("");
                }}
              >
                <XIcon className="size-3.5" />
              </Button>
            ) : null}
          </div>

          {filterTabs.length > 2 ? (
            <div className="flex items-center gap-1">
              {filterTabs.map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  data-project-tools-filter={tab.id}
                  onClick={() => setKindFilter(tab.id)}
                  className={
                    effectiveFilter === tab.id
                      ? "rounded-md bg-secondary px-2 py-0.5 text-xs font-medium text-foreground"
                      : "rounded-md px-2 py-0.5 text-xs text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground"
                  }
                >
                  {tab.label}
                </button>
              ))}
            </div>
          ) : null}

          {hasAntigravityProvider ? (
            <p
              data-project-tools-antigravity-note="true"
              className="text-2xs text-muted-foreground"
            >
              {isLocalWorkbench
                ? "Antigravity 用户 Skill 下轮生效；新建 worktree 首轮不自动同步"
                : "远程环境 Skill 开关仅对 Claude / Codex 生效，Antigravity 仅支持 MCP"}
            </p>
          ) : null}
        </div>

        <div className="min-h-48 flex-1 overflow-y-auto px-3 py-2">
          {isSearchActive && searchLoading ? (
            <div
              data-project-tools-searching="true"
              className="flex items-center justify-center py-10"
            >
              <Spinner className="size-4" />
            </div>
          ) : matchedMcpEntries.length === 0 &&
            matchedUserSkillEntries.length === 0 &&
            matchedBuiltInSkillEntries.length === 0 ? (
            <div
              data-project-tools-empty="true"
              className="py-10 text-center text-xs text-muted-foreground"
            >
              无匹配工具
            </div>
          ) : (
            <div className="space-y-3">
              {matchedMcpEntries.length > 0 ? (
                <div data-project-tools-group="mcp" className="space-y-1">
                  <div className="flex items-center justify-between px-1.5 py-0.5 text-2xs font-medium text-muted-foreground">
                    <span>MCP</span>
                    <span className="tabular-nums">{matchedMcpEntries.length}</span>
                  </div>
                  <div className="divide-y divide-border/60 rounded-lg border border-border/70 bg-background/40">
                    {matchedMcpEntries.map(({ row, hit }) => {
                      const managed = isManagedSettingPath(policy, `mcpServers.${row.name}`);
                      const managedReason =
                        managed && policy !== undefined
                          ? `由 ${policy.organization} 管理`
                          : undefined;

                      const togglePlan = buildProjectMcpOverridePatch(
                        effectiveSettings,
                        projectId,
                        {
                          kind: "toggle",
                          name: row.name,
                          enabled: !row.projectEffectiveEnabled,
                        },
                      );
                      const missingToggleScopes = togglePlan.requiredScopes.filter(
                        (scope) => !hasScope(scope),
                      );

                      const canShowReset = row.projectHasOverride && !row.projectHasTransport;
                      const resetPlan = canShowReset
                        ? buildProjectMcpOverridePatch(effectiveSettings, projectId, {
                            kind: "reset",
                            name: row.name,
                          })
                        : null;
                      const missingResetScopes =
                        resetPlan !== null
                          ? resetPlan.requiredScopes.filter((scope) => !hasScope(scope))
                          : [];

                      const toggleDisabled =
                        managed || isDisconnected || missingToggleScopes.length > 0;
                      const resetDisabled =
                        managed || isDisconnected || missingResetScopes.length > 0;
                      const scopeDenial =
                        missingToggleScopes.length > 0
                          ? formatMissingScopeReason(missingToggleScopes)
                          : null;

                      const status =
                        managedReason !== undefined ? (
                          <ManagedNotice>{managedReason}</ManagedNotice>
                        ) : isDisconnected ? (
                          "环境未连接"
                        ) : scopeDenial !== null ? (
                          scopeDenial
                        ) : undefined;
                      const mcpSummary =
                        hit?.snippet && hit.snippet !== row.summary ? hit.snippet : row.summary;

                      return (
                        <div
                          key={`mcp:${row.name}`}
                          data-project-mcp-row={row.name}
                          className="group/project-tool flex items-center justify-between gap-3 px-3 py-2.5"
                        >
                          <div className="min-w-0 flex-1 space-y-0.5">
                            <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-sm font-medium">
                              <McpServerIcon
                                icon={undefined}
                                command={row.transportType === "stdio"}
                              />
                              <span className="min-w-0 truncate">{row.name}</span>
                              {hit ? (
                                <Badge
                                  size="sm"
                                  variant="outline"
                                  className="shrink-0"
                                  data-project-tool-match-badge="true"
                                >
                                  <span className="tabular-nums">{matchKindBadge(hit)}</span>
                                </Badge>
                              ) : null}
                              {!row.globalEnabled && row.definedBy === "settings" ? (
                                <Badge
                                  size="sm"
                                  variant="outline"
                                  data-project-mcp-global-off="true"
                                >
                                  全局关闭
                                </Badge>
                              ) : null}
                              {row.projectHasTransport ? (
                                <Badge size="sm" variant="info" data-project-mcp-custom="true">
                                  项目自定义
                                </Badge>
                              ) : row.projectHasOverride ? (
                                <Badge
                                  size="sm"
                                  variant="secondary"
                                  data-project-mcp-override="true"
                                >
                                  项目覆盖
                                </Badge>
                              ) : null}
                            </div>
                            <p className="truncate text-xs text-muted-foreground">{mcpSummary}</p>
                            {status ? (
                              <div className="text-xs text-muted-foreground">{status}</div>
                            ) : null}
                          </div>
                          <ManagedControl reason={managedReason}>
                            <div className="flex shrink-0 items-center gap-2">
                              {canShowReset ? (
                                <span className="inline-flex opacity-0 transition-opacity group-hover/project-tool:opacity-100 group-focus-within/project-tool:opacity-100 pointer-coarse:opacity-100 [@media(hover:none)]:opacity-100">
                                  <Button
                                    type="button"
                                    size="xs"
                                    variant="ghost"
                                    disabled={resetDisabled}
                                    aria-label={`恢复 ${row.name}${labelSuffix} 为默认`}
                                    data-project-mcp-reset={row.name}
                                    onClick={() =>
                                      onEnqueueAction({
                                        category: "mcp",
                                        action: { kind: "reset", name: row.name },
                                      })
                                    }
                                  >
                                    恢复默认
                                  </Button>
                                </span>
                              ) : null}
                              <Switch
                                checked={row.projectEffectiveEnabled}
                                disabled={toggleDisabled}
                                aria-label={`切换 ${row.name}${labelSuffix}`}
                                onCheckedChange={(checked) =>
                                  onEnqueueAction({
                                    category: "mcp",
                                    action: { kind: "toggle", name: row.name, enabled: checked },
                                  })
                                }
                              />
                            </div>
                          </ManagedControl>
                        </div>
                      );
                    })}
                  </div>
                </div>
              ) : null}

              {matchedUserSkillEntries.length > 0 ? (
                <div data-project-tools-group="skill" className="space-y-1">
                  <div className="flex items-center justify-between px-1.5 py-0.5 text-2xs font-medium text-muted-foreground">
                    <span>Skill（Claude / Codex）</span>
                    <span className="tabular-nums">{matchedUserSkillEntries.length}</span>
                  </div>
                  <div className="divide-y divide-border/60 rounded-lg border border-border/70 bg-background/40">
                    {matchedUserSkillEntries.map(({ row, hit }) => (
                      <ProjectSkillListItem
                        key={`skill:${row.name}`}
                        row={row}
                        searchHit={hit}
                        projectId={projectId}
                        labelSuffix={labelSuffix}
                        effectiveSettings={effectiveSettings}
                        policy={policy}
                        isDisconnected={isDisconnected}
                        hasScope={hasScope}
                        displayDescription={
                          descTranslations.resolveText(`skill:${row.name}`, row.description) ||
                          row.providerLabels.join(" / ")
                        }
                        onEnqueueAction={onEnqueueAction}
                        onOpenDetail={setDetailSkill}
                      />
                    ))}
                  </div>
                </div>
              ) : null}

              {matchedBuiltInSkillEntries.length > 0 ? (
                <div data-project-tools-group="builtin" className="space-y-1">
                  <div className="flex items-center justify-between gap-2 px-1.5 py-0.5 text-2xs font-medium text-muted-foreground">
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <span>
                        {hasBothBuiltInProviders
                          ? "内置 Skill"
                          : singleBuiltInProviderLabel
                            ? `内置 Skill（${singleBuiltInProviderLabel}）`
                            : "内置 Skill"}
                      </span>
                      {hasBothBuiltInProviders ? (
                        <div
                          role="tablist"
                          aria-label="按供应商筛选内置 Skill"
                          className="inline-flex items-center rounded-md bg-muted/60 p-0.5"
                        >
                          {builtInProviderPills.map((pill) => {
                            const active = effectiveBuiltInProvider === pill.id;
                            const disabled = isSearchActive && pill.count === 0;
                            return (
                              <button
                                key={pill.id}
                                type="button"
                                role="tab"
                                aria-selected={active}
                                disabled={disabled}
                                data-project-builtin-provider={pill.id}
                                onClick={() => setBuiltInProviderFilter(pill.id)}
                                className={
                                  active
                                    ? "inline-flex items-center gap-1 rounded bg-background px-1.5 py-0.5 text-2xs font-medium text-foreground shadow-2xs"
                                    : "inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-2xs text-muted-foreground transition-colors hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40"
                                }
                              >
                                <span>{pill.label}</span>
                                <span className="tabular-nums">{pill.count}</span>
                              </button>
                            );
                          })}
                        </div>
                      ) : null}
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      {hasAnyOverriddenBuiltIn ? (
                        <Button
                          type="button"
                          size="micro"
                          variant="ghost"
                          disabled={batchResetDisabled}
                          data-project-builtin-reset-all="true"
                          aria-label={builtInBatchResetAriaLabel}
                          onClick={() =>
                            onEnqueueAction({
                              category: "skill",
                              action: batchResetAction,
                            })
                          }
                        >
                          恢复默认
                        </Button>
                      ) : null}
                      <Button
                        type="button"
                        size="micro"
                        variant="ghost"
                        disabled={batchToggleDisabled}
                        data-project-builtin-toggle-all={batchToggleTargetEnabled ? "on" : "off"}
                        aria-label={builtInBatchToggleAriaLabel}
                        onClick={() =>
                          onEnqueueAction({
                            category: "skill",
                            action: batchToggleAction,
                          })
                        }
                      >
                        {batchToggleTargetEnabled
                          ? isSearchActive
                            ? "开启匹配项"
                            : "全部开启"
                          : isSearchActive
                            ? "关闭匹配项"
                            : "全部关闭"}
                      </Button>
                      {!hasBothBuiltInProviders ? (
                        <span className="tabular-nums">{displayedBuiltInSkillEntries.length}</span>
                      ) : null}
                    </div>
                  </div>
                  <div className="divide-y divide-border/60 rounded-lg border border-border/70 bg-background/40">
                    {displayedBuiltInSkillEntries.map(({ row, hit }) => (
                      <ProjectSkillListItem
                        key={`builtin:${row.name}`}
                        row={row}
                        searchHit={hit}
                        hideProviderBadge={
                          effectiveBuiltInProvider !== "all" || singleBuiltInProviderLabel !== null
                        }
                        projectId={projectId}
                        labelSuffix={labelSuffix}
                        effectiveSettings={effectiveSettings}
                        policy={policy}
                        isDisconnected={isDisconnected}
                        hasScope={hasScope}
                        displayDescription={
                          descTranslations.resolveText(`skill:${row.name}`, row.description) ||
                          row.providerLabels.join(" / ")
                        }
                        onEnqueueAction={onEnqueueAction}
                        onOpenDetail={setDetailSkill}
                      />
                    ))}
                  </div>
                </div>
              ) : null}
            </div>
          )}
        </div>

        <div className="flex items-center justify-between gap-2 border-t border-border px-4 py-2.5">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
            <span className="text-xs tabular-nums text-muted-foreground">
              共 {totalTools} 项{overrideCount > 0 ? ` · 已覆盖 ${overrideCount} 项` : ""}
            </span>
            {scannableProviderIds.length > 0 && !isDisconnected ? (
              <ProjectProvidersScanningHint
                environmentId={environmentId}
                gitCwd={workspaceRoot}
                instanceIds={scannableProviderIds}
              />
            ) : null}
          </div>
          <Button type="button" size="xs" onClick={onClose}>
            完成
          </Button>
        </div>
      </div>

      {detailSkill ? (
        <LocalSkillDetailDialog
          environmentId={environmentId}
          isLocalWorkbench={isLocalWorkbench}
          skill={detailSkill}
          onClose={() => setDetailSkill(null)}
        />
      ) : null}
    </div>,
    document.body,
  );
}

function ProjectSkillListItem({
  row,
  searchHit,
  hideProviderBadge = false,
  projectId,
  labelSuffix,
  effectiveSettings,
  policy,
  isDisconnected,
  hasScope,
  displayDescription,
  onEnqueueAction,
  onOpenDetail,
}: {
  readonly row: ProjectSkillRow;
  readonly searchHit?: ToolSearchResultItemData | undefined;
  readonly hideProviderBadge?: boolean;
  readonly projectId: SidebarProjectGroupMember["id"];
  readonly labelSuffix: string;
  readonly effectiveSettings: ServerSettings;
  readonly policy: ReturnType<typeof useManagedPolicy>;
  readonly isDisconnected: boolean;
  readonly hasScope: (scope: AuthEnvironmentScope) => boolean;
  readonly displayDescription: string;
  readonly onEnqueueAction: ProjectToolsManagerDialogProps["onEnqueueAction"];
  readonly onOpenDetail: (target: LocalSkillDetailTarget) => void;
}) {
  const managed = isManagedSettingPath(policy, "disabledSkills");
  const managedReason =
    managed && policy !== undefined ? `由 ${policy.organization} 管理` : undefined;

  const togglePlan = buildProjectSkillOverridePatch(effectiveSettings, projectId, {
    kind: "toggle",
    name: row.name,
    enabled: !row.projectEffectiveEnabled,
  });
  const missingToggleScopes = togglePlan.requiredScopes.filter((scope) => !hasScope(scope));

  const resetPlan = row.projectHasOverride
    ? buildProjectSkillOverridePatch(effectiveSettings, projectId, {
        kind: "reset",
        name: row.name,
      })
    : null;
  const missingResetScopes =
    resetPlan !== null ? resetPlan.requiredScopes.filter((scope) => !hasScope(scope)) : [];

  const toggleDisabled = managed || isDisconnected || missingToggleScopes.length > 0;
  const resetDisabled = managed || isDisconnected || missingResetScopes.length > 0;
  const scopeDenial =
    missingToggleScopes.length > 0 ? formatMissingScopeReason(missingToggleScopes) : null;

  const status =
    managedReason !== undefined ? (
      <ManagedNotice>{managedReason}</ManagedNotice>
    ) : isDisconnected ? (
      "环境未连接"
    ) : scopeDenial !== null ? (
      scopeDenial
    ) : undefined;

  return (
    <div
      data-project-skill-row={row.name}
      data-project-skill-builtin={row.builtIn ? "true" : undefined}
      className="group/project-tool flex items-center justify-between gap-3 px-3 py-2.5"
    >
      <div className="min-w-0 flex-1 space-y-0.5">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-sm font-medium">
          <ZapIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
          <span className="min-w-0 truncate">{row.displayName}</span>
          {searchHit ? (
            <Badge
              size="sm"
              variant="outline"
              className="shrink-0"
              data-project-tool-match-badge="true"
            >
              <span className="tabular-nums">{matchKindBadge(searchHit)}</span>
            </Badge>
          ) : null}
          {row.builtIn && !hideProviderBadge
            ? row.providerLabels.map((providerLabel) => (
                <Badge
                  key={providerLabel}
                  size="sm"
                  variant="outline"
                  data-project-skill-provider={providerLabel}
                >
                  {providerLabel}
                </Badge>
              ))
            : null}
          {row.userInvocationOnly ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Badge size="sm" variant="outline" data-project-skill-manual-only="true">
                    仅手动
                  </Badge>
                }
              />
              <TooltipPopup side="top">
                不会自动注入模型上下文，仅在手动输入 / 或 $ 技能名时触发
              </TooltipPopup>
            </Tooltip>
          ) : null}
          {row.syncedAliasCollision ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Badge size="sm" variant="outline" data-project-skill-alias-collision="true">
                    含同名联动
                  </Badge>
                }
              />
              <TooltipPopup side="top">
                {`关闭同名 ${row.name} 会同时关闭 Claude 的 anthropic-skills:${row.name}`}
              </TooltipPopup>
            </Tooltip>
          ) : null}
          {row.globalDisabled ? (
            <Badge size="sm" variant="outline" data-project-skill-global-off="true">
              全局关闭
            </Badge>
          ) : null}
          {row.projectHasOverride ? (
            <Badge size="sm" variant="secondary" data-project-skill-override="true">
              项目覆盖
            </Badge>
          ) : null}
        </div>
        <p className="truncate text-xs text-muted-foreground">{displayDescription}</p>
        {status ? <div className="text-xs text-muted-foreground">{status}</div> : null}
      </div>
      <ManagedControl reason={managedReason}>
        <div className="flex shrink-0 items-center gap-1.5">
          {row.projectHasOverride ? (
            <span className="inline-flex opacity-0 transition-opacity group-hover/project-tool:opacity-100 group-focus-within/project-tool:opacity-100 pointer-coarse:opacity-100 [@media(hover:none)]:opacity-100">
              <Button
                type="button"
                size="xs"
                variant="ghost"
                disabled={resetDisabled}
                aria-label={`恢复 Skill ${row.displayName}${labelSuffix} 为默认`}
                data-project-skill-reset={row.name}
                onClick={() =>
                  onEnqueueAction({
                    category: "skill",
                    action: { kind: "reset", name: row.name },
                  })
                }
              >
                恢复默认
              </Button>
            </span>
          ) : null}
          <span className="inline-flex opacity-40 transition-opacity group-hover/project-tool:opacity-100 group-focus-within/project-tool:opacity-100 pointer-coarse:opacity-100 [@media(hover:none)]:opacity-100">
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost"
                    aria-label={`查看 Skill ${row.displayName} 详情`}
                    data-project-skill-detail={row.name}
                    onClick={() =>
                      onOpenDetail({
                        name: row.name,
                        displayName: row.displayName,
                        path: row.path || undefined,
                        description: row.description,
                        sourceLabel: row.builtIn ? "内置" : undefined,
                        providerLabels: row.providerLabels,
                      })
                    }
                  >
                    <FileTextIcon className="size-3 text-muted-foreground" aria-hidden />
                  </Button>
                }
              />
              <TooltipPopup side="top">查看详情与翻译</TooltipPopup>
            </Tooltip>
          </span>
          <Switch
            checked={row.projectEffectiveEnabled}
            disabled={toggleDisabled}
            aria-label={`切换 Skill ${row.displayName}${labelSuffix}`}
            onCheckedChange={(checked) =>
              onEnqueueAction({
                category: "skill",
                action: { kind: "toggle", name: row.name, enabled: checked },
              })
            }
          />
        </div>
      </ManagedControl>
    </div>
  );
}
