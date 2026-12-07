/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom project MCP override settings */
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  isManagedSettingPath,
  type AuthEnvironmentScope,
  type EnvironmentId,
  type ServerSettings,
} from "@t3tools/contracts";
import { useMessages } from "gt-react";
import { ChevronDownIcon, ChevronUpIcon } from "lucide-react";
import { useContext, useRef, useState } from "react";

import { ManagedControl, ManagedNotice } from "../../components/ManagedPolicy";
import { McpServerIcon } from "../../components/McpServerIcon";
import { SettingsRow, SettingsSection } from "../../components/settings/settingsLayout";
import { settingsScopeEnvironmentLabel } from "../../components/settings/settingsScopeAxis";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Switch } from "../../components/ui/switch";
import { toastManager } from "../../components/ui/toast";
import type { SidebarProjectGroupMember } from "../../sidebarProjectGrouping";
import { environmentAtomList, environmentIdsKey } from "../../state/environmentAtomList";
import { useEnvironments } from "../../state/environments";
import { useManagedPolicy } from "../../state/managedPolicy";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  applyProjectMcpOverrideActionToSettings,
  buildProjectMcpOverridePatch,
  deriveGlobalMcpRows,
  type ProjectMcpOverrideAction,
} from "./mcpOverrides";

const PROJECT_MCP_DEFAULT_VISIBLE = 2;

const memberSettingsListAtom = environmentAtomList(
  "custom-project-mcp-settings",
  serverEnvironment.settingsValueAtom,
);

interface PendingProjectAction {
  readonly id: number;
  readonly memberKey: string;
  readonly action: ProjectMcpOverrideAction;
}

interface AcknowledgedSettings {
  readonly environmentId: EnvironmentId;
  readonly streamed: ServerSettings | null;
  readonly settings: ServerSettings;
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

export function ProjectMcpSettings({
  members,
}: {
  readonly members: ReadonlyArray<SidebarProjectGroupMember>;
}) {
  const seenKeys = new Set<string>();
  const uniqueMembers: SidebarProjectGroupMember[] = [];
  for (const member of members) {
    const key = `${member.environmentId}\0${member.id}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    uniqueMembers.push(member);
  }

  const settingsList = useAtomValue(
    memberSettingsListAtom(environmentIdsKey(uniqueMembers.map((member) => member.environmentId))),
  );
  const membersWithMcps = uniqueMembers.filter(
    (_, index) => Object.keys(settingsList[index]?.mcpServers ?? {}).length > 0,
  );
  if (membersWithMcps.length === 0) return null;

  const envCounts = new Map<EnvironmentId, number>();
  for (const member of membersWithMcps) {
    envCounts.set(member.environmentId, (envCounts.get(member.environmentId) ?? 0) + 1);
  }

  return (
    <SettingsSection
      id="project-mcp-tools"
      title="MCP 工具"
      description="按项目覆盖全局 MCP，新会话生效"
    >
      {membersWithMcps.map((member) => (
        <MemberProjectMcpRows
          key={`${member.environmentId}:${member.id}`}
          member={member}
          showMemberHeading={membersWithMcps.length > 1}
          showWorkspaceRoot={(envCounts.get(member.environmentId) ?? 0) > 1}
        />
      ))}
    </SettingsSection>
  );
}

function MemberProjectMcpRows({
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

  const [expanded, setExpanded] = useState(false);
  const [pendingActions, setPendingActions] = useState<ReadonlyArray<PendingProjectAction>>([]);
  const [acknowledgedState, setAcknowledgedState] = useState<AcknowledgedSettings | null>(null);
  const queueRef = useRef<Promise<void>>(Promise.resolve());
  const acknowledgedRef = useRef<AcknowledgedSettings | null>(null);
  const nextActionIdRef = useRef(0);

  if (settings === null) return null;

  const confirmedSettings =
    acknowledgedState !== null &&
    acknowledgedState.environmentId === environmentId &&
    acknowledgedState.streamed === settings
      ? acknowledgedState.settings
      : settings;

  const effectiveSettings = pendingActions
    .filter((item) => item.memberKey === memberKey)
    .reduce(
      (current, item) => applyProjectMcpOverrideActionToSettings(current, projectId, item.action),
      confirmedSettings,
    );

  const rows = deriveGlobalMcpRows({ settings: effectiveSettings, projectId });
  if (rows.length === 0) return null;

  const hasOverflow = rows.length > PROJECT_MCP_DEFAULT_VISIBLE;
  const visibleRows = expanded ? rows : rows.slice(0, PROJECT_MCP_DEFAULT_VISIBLE);
  const hiddenCount = rows.length - visibleRows.length;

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

  const enqueueAction = (action: ProjectMcpOverrideAction) => {
    const id = ++nextActionIdRef.current;
    const settingsAtEnqueue = settings;
    setPendingActions((current) => [...current, { id, memberKey, action }]);

    const clearPending = () => {
      setPendingActions((current) => current.filter((item) => item.id !== id));
    };

    const runAction = async () => {
      const streamed = registry.get(serverEnvironment.settingsValueAtom(environmentId));
      const saved = acknowledgedRef.current;
      const liveSettings =
        saved !== null && saved.environmentId === environmentId && saved.streamed === streamed
          ? saved.settings
          : (streamed ?? settingsAtEnqueue);
      if (liveSettings === null) return;

      const built = buildProjectMcpOverridePatch(liveSettings, projectId, action);
      if (!built.changed) return;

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
        return;
      }
      toastManager.add({
        type: "error",
        title: `无法更新 ${action.name}`,
        description: formatEnvironmentQueryError(result.cause, m),
      });
    };

    queueRef.current = queueRef.current.then(runAction).then(clearPending, (error: unknown) => {
      clearPending();
      toastManager.add({
        type: "error",
        title: `无法更新 ${action.name}`,
        description: error instanceof Error ? error.message : String(error),
      });
    });
  };

  return (
    <>
      {showMemberHeading ? (
        <div
          data-project-mcp-member-heading={`${environmentId}:${projectId}`}
          className="flex min-w-0 items-center justify-between gap-2 bg-muted/25 px-3 py-1.5 text-xs font-medium text-muted-foreground first:rounded-t-xl sm:px-4"
        >
          <span className="min-w-0 truncate">{environmentLabel}</span>
          {showWorkspaceRoot ? (
            <span className="min-w-0 truncate font-normal text-muted-foreground/80">
              {member.workspaceRoot}
            </span>
          ) : null}
        </div>
      ) : null}
      {visibleRows.map((row) => {
        const managed = isManagedSettingPath(policy, `mcpServers.${row.name}`);
        const managedReason =
          managed && policy !== undefined ? `由 ${policy.organization} 管理` : undefined;

        const togglePlan = buildProjectMcpOverridePatch(effectiveSettings, projectId, {
          kind: "toggle",
          name: row.name,
          enabled: !row.projectEffectiveEnabled,
        });
        const missingToggleScopes = togglePlan.requiredScopes.filter((scope) => !hasScope(scope));

        const canShowReset = row.projectHasOverride && !row.projectHasTransport;
        const resetPlan = canShowReset
          ? buildProjectMcpOverridePatch(effectiveSettings, projectId, {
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
        const labelSuffix = showMemberHeading ? ` (${environmentLabel})` : "";

        const status =
          managedReason !== undefined ? (
            <ManagedNotice>{managedReason}</ManagedNotice>
          ) : isDisconnected ? (
            "环境未连接"
          ) : scopeDenial !== null ? (
            scopeDenial
          ) : undefined;

        return (
          <SettingsRow
            key={row.name}
            data-project-mcp-member={`${environmentId}:${projectId}`}
            data-project-mcp-row={row.name}
            title={
              <span className="flex min-w-0 flex-wrap items-center gap-1.5">
                <McpServerIcon icon={undefined} command={row.transportType === "stdio"} />
                <span className="min-w-0 truncate">{row.name}</span>
                {!row.globalEnabled ? (
                  <Badge size="sm" variant="outline" data-project-mcp-global-off="true">
                    全局关闭
                  </Badge>
                ) : null}
                {row.projectHasTransport ? (
                  <Badge size="sm" variant="info" data-project-mcp-custom="true">
                    项目自定义
                  </Badge>
                ) : row.projectHasOverride ? (
                  <Badge size="sm" variant="secondary" data-project-mcp-override="true">
                    项目覆盖
                  </Badge>
                ) : null}
              </span>
            }
            description={row.summary}
            status={status}
            control={
              <ManagedControl reason={managedReason}>
                <div className="flex items-center gap-2">
                  {canShowReset ? (
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      disabled={resetDisabled}
                      aria-label={`恢复 ${row.name}${labelSuffix} 为默认`}
                      data-project-mcp-reset={row.name}
                      onClick={() => enqueueAction({ kind: "reset", name: row.name })}
                    >
                      恢复默认
                    </Button>
                  ) : null}
                  <Switch
                    checked={row.projectEffectiveEnabled}
                    disabled={toggleDisabled}
                    aria-label={`切换 ${row.name}${labelSuffix}`}
                    onCheckedChange={(checked) =>
                      enqueueAction({ kind: "toggle", name: row.name, enabled: checked })
                    }
                  />
                </div>
              </ManagedControl>
            }
          />
        );
      })}
      {hasOverflow ? (
        <div className="px-2 py-1.5 sm:px-3">
          <button
            type="button"
            aria-expanded={expanded}
            data-project-mcp-toggle={`${environmentId}:${projectId}`}
            onClick={() => setExpanded((current) => !current)}
            className="flex h-8 w-full cursor-pointer items-center justify-center gap-1.5 rounded-lg text-xs font-medium text-muted-foreground outline-none transition-colors hover:bg-muted/50 hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            {expanded ? (
              <ChevronUpIcon className="size-3.5 shrink-0" aria-hidden />
            ) : (
              <ChevronDownIcon className="size-3.5 shrink-0" aria-hidden />
            )}
            <span>{expanded ? "收起" : `展开其余 ${String(hiddenCount)} 项`}</span>
          </button>
        </div>
      ) : null}
    </>
  );
}
