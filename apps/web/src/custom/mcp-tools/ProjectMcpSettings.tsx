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
  type ServerSettings,
} from "@t3tools/contracts";
import { useMessages } from "gt-react";
import { FileTextIcon, LanguagesIcon, SearchIcon, XIcon, ZapIcon } from "lucide-react";
import { useContext, useRef, useState } from "react";
import { createPortal } from "react-dom";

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
  type GlobalMcpRow,
  type ProjectMcpOverrideAction,
  type ProjectSkillOverrideAction,
  type ProjectSkillRow,
} from "./mcpOverrides";
import {
  useToolDescriptionTranslations,
  type TranslatableDescriptionItem,
} from "./useToolDescriptionTranslations";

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

  const membersWithTools = uniqueMembers.filter((member, index) => {
    const settings = settingsList[index];
    if (!settings) return false;
    const mcpRows = deriveGlobalMcpRows({ settings, projectId: member.id });
    if (mcpRows.length > 0) return true;
    const providers = providersList[index] ?? [];
    const skillRows = deriveProjectSkillRows({
      providers,
      cwd: member.workspaceRoot,
      settings,
      projectId: member.id,
    });
    return skillRows.length > 0;
  });
  if (membersWithTools.length === 0) return null;

  const envCounts = new Map<EnvironmentId, number>();
  for (const member of membersWithTools) {
    envCounts.set(member.environmentId, (envCounts.get(member.environmentId) ?? 0) + 1);
  }

  return (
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
      (current, item) =>
        item.category === "mcp"
          ? applyProjectMcpOverrideActionToSettings(current, projectId, item.action)
          : applyProjectSkillOverrideActionToSettings(current, projectId, item.action),
      confirmedSettings,
    );

  const mcpRows = deriveGlobalMcpRows({ settings: effectiveSettings, projectId });
  const skillRows = deriveProjectSkillRows({
    providers,
    cwd: member.workspaceRoot,
    settings: effectiveSettings,
    projectId,
  });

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

  const overrideCount =
    mcpRows.filter((row) => row.projectHasOverride).length +
    skillRows.filter((row) => row.projectHasOverride).length;
  const summaryText = summarizeProjectTools(mcpRows, skillRows);
  const labelSuffix = showMemberHeading ? ` (${environmentLabel})` : "";

  return (
    <>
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
            onClick={() => setDialogOpen(true)}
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
          workspaceRoot={showWorkspaceRoot ? member.workspaceRoot : null}
          showMemberHeading={showMemberHeading}
          isLocalWorkbench={isLocalWorkbench}
          isDisconnected={isDisconnected}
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
  readonly workspaceRoot: string | null;
  readonly showMemberHeading: boolean;
  readonly isLocalWorkbench: boolean;
  readonly isDisconnected: boolean;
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
  showMemberHeading,
  isLocalWorkbench,
  isDisconnected,
  effectiveSettings,
  mcpRows,
  skillRows,
  policy,
  hasScope,
  onEnqueueAction,
  onClose,
}: ProjectToolsManagerDialogProps) {
  const [query, setQuery] = useState("");
  const [kindFilter, setKindFilter] = useState<ModalKindFilter>("all");
  const [detailSkill, setDetailSkill] = useState<LocalSkillDetailTarget | null>(null);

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

  const normalizedQuery = query.trim().toLowerCase();
  const filteredMcpRows =
    effectiveFilter === "skill" || effectiveFilter === "builtin"
      ? []
      : normalizedQuery
        ? mcpRows.filter(
            (row) =>
              row.name.toLowerCase().includes(normalizedQuery) ||
              row.summary.toLowerCase().includes(normalizedQuery),
          )
        : mcpRows;

  const matchesSkillQuery = (row: ProjectSkillRow): boolean => {
    if (!normalizedQuery) return true;
    const translated = descTranslations.resolveText(`skill:${row.name}`, row.description);
    return (
      row.name.toLowerCase().includes(normalizedQuery) ||
      row.displayName.toLowerCase().includes(normalizedQuery) ||
      row.description.toLowerCase().includes(normalizedQuery) ||
      translated.toLowerCase().includes(normalizedQuery) ||
      row.providerLabels.some((label) => label.toLowerCase().includes(normalizedQuery))
    );
  };

  const filteredUserSkillRows =
    effectiveFilter === "mcp" || effectiveFilter === "builtin"
      ? []
      : userSkillRows.filter(matchesSkillQuery);

  const filteredBuiltInSkillRows =
    effectiveFilter === "mcp" || effectiveFilter === "skill"
      ? []
      : builtInSkillRows.filter(matchesSkillQuery);

  const labelSuffix = showMemberHeading ? ` (${environmentLabel})` : "";
  const totalTools = mcpRows.length + skillRows.length;
  const overrideCount =
    mcpRows.filter((row) => row.projectHasOverride).length +
    skillRows.filter((row) => row.projectHasOverride).length;

  const builtInManaged = isManagedSettingPath(policy, "disabledSkills");
  const visibleBuiltInNames = filteredBuiltInSkillRows.map((row) => row.name);
  const hasAnyEnabledBuiltIn = filteredBuiltInSkillRows.some((row) => row.projectEffectiveEnabled);
  const hasAnyOverriddenBuiltIn = filteredBuiltInSkillRows.some((row) => row.projectHasOverride);
  const batchToggleTargetEnabled = !hasAnyEnabledBuiltIn;
  const batchToggleAction: ProjectSkillOverrideAction = {
    kind: "batchToggle",
    names: visibleBuiltInNames,
    enabled: batchToggleTargetEnabled,
    label: normalizedQuery ? "匹配的内置 Skill" : "内置 Skill",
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
    label: normalizedQuery ? "匹配的内置 Skill" : "内置 Skill",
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

  if (typeof document === "undefined") return null;

  return createPortal(
    <div
      data-project-tools-dialog="true"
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
            {workspaceRoot ? (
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
            <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
            <div className="min-w-0 flex-1">
              <Input
                size="sm"
                autoFocus
                aria-label="筛选默认 MCP 或 Skill"
                value={query}
                onChange={(event) => setQuery(event.currentTarget.value)}
                placeholder="筛选 MCP 或 Skill…"
              />
            </div>
            {query.length > 0 ? (
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-label="清空筛选"
                onClick={() => setQuery("")}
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
        </div>

        <div className="min-h-48 flex-1 overflow-y-auto px-3 py-2">
          {filteredMcpRows.length === 0 &&
          filteredUserSkillRows.length === 0 &&
          filteredBuiltInSkillRows.length === 0 ? (
            <div className="py-10 text-center text-xs text-muted-foreground">无匹配工具</div>
          ) : (
            <div className="space-y-3">
              {filteredMcpRows.length > 0 ? (
                <div data-project-tools-group="mcp" className="space-y-1">
                  <div className="flex items-center justify-between px-1.5 py-0.5 text-2xs font-medium text-muted-foreground">
                    <span>MCP</span>
                    <span className="tabular-nums">{filteredMcpRows.length}</span>
                  </div>
                  <div className="divide-y divide-border/60 rounded-lg border border-border/70 bg-background/40">
                    {filteredMcpRows.map((row) => {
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
                            <p className="truncate text-xs text-muted-foreground">{row.summary}</p>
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

              {filteredUserSkillRows.length > 0 ? (
                <div data-project-tools-group="skill" className="space-y-1">
                  <div className="flex items-center justify-between px-1.5 py-0.5 text-2xs font-medium text-muted-foreground">
                    <span>Skill（Claude / Codex）</span>
                    <span className="tabular-nums">{filteredUserSkillRows.length}</span>
                  </div>
                  <div className="divide-y divide-border/60 rounded-lg border border-border/70 bg-background/40">
                    {filteredUserSkillRows.map((row) => (
                      <ProjectSkillListItem
                        key={`skill:${row.name}`}
                        row={row}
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

              {filteredBuiltInSkillRows.length > 0 ? (
                <div data-project-tools-group="builtin" className="space-y-1">
                  <div className="flex items-center justify-between gap-2 px-1.5 py-0.5 text-2xs font-medium text-muted-foreground">
                    <span>内置 Skill（Claude / Codex）</span>
                    <div className="flex items-center gap-1.5">
                      {hasAnyOverriddenBuiltIn ? (
                        <Button
                          type="button"
                          size="micro"
                          variant="ghost"
                          disabled={batchResetDisabled}
                          data-project-builtin-reset-all="true"
                          aria-label={
                            normalizedQuery
                              ? `恢复当前筛选的内置 Skill${labelSuffix} 为默认`
                              : `恢复全部内置 Skill${labelSuffix} 为默认`
                          }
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
                        aria-label={
                          batchToggleTargetEnabled
                            ? normalizedQuery
                              ? `开启当前筛选的内置 Skill${labelSuffix}`
                              : `全部开启内置 Skill${labelSuffix}`
                            : normalizedQuery
                              ? `关闭当前筛选的内置 Skill${labelSuffix}`
                              : `全部关闭内置 Skill${labelSuffix}`
                        }
                        onClick={() =>
                          onEnqueueAction({
                            category: "skill",
                            action: batchToggleAction,
                          })
                        }
                      >
                        {batchToggleTargetEnabled
                          ? normalizedQuery
                            ? "开启匹配项"
                            : "全部开启"
                          : normalizedQuery
                            ? "关闭匹配项"
                            : "全部关闭"}
                      </Button>
                      <span className="tabular-nums">{filteredBuiltInSkillRows.length}</span>
                    </div>
                  </div>
                  <div className="divide-y divide-border/60 rounded-lg border border-border/70 bg-background/40">
                    {filteredBuiltInSkillRows.map((row) => (
                      <ProjectSkillListItem
                        key={`builtin:${row.name}`}
                        row={row}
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
          <span className="text-xs tabular-nums text-muted-foreground">
            共 {totalTools} 项{overrideCount > 0 ? ` · 已覆盖 ${overrideCount} 项` : ""}
          </span>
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
          {row.builtIn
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
                        path: row.path,
                        description: row.description,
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
