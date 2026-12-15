/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom thread unified Tools (MCP + Skill) section in right details panel */
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ProjectId,
  type ProviderInstanceId,
  type ServerProviderSkill,
  type ThreadId,
  type ThreadToolOverrides,
} from "@t3tools/contracts";
import { applyThreadToolOverrides } from "@t3tools/shared/agentTools";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { useMessages } from "gt-react";
import { ChevronDownIcon, ChevronUpIcon, PlugIcon, PlusIcon, XIcon, ZapIcon } from "lucide-react";
import { useContext, useEffect, useId, useRef, useState } from "react";

import { deriveThreadPendingBackgroundTasks } from "../../components/ChatView.logic";
import { ThreadDetailsControl } from "../../components/chat/ThreadDetailsControl";
import { useProviderWorkspaceSnapshotRefresh } from "../../components/chat/useProviderWorkspaceSnapshotRefresh";
import { Badge } from "../../components/ui/badge";
import { toastManager } from "../../components/ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../components/ui/tooltip";
import type { DraftId } from "../../composerDraftStore";
import { useQuietThreadProjection, useQuietThreadShell } from "../../state/entities";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { environmentThreadDetails, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  applyThreadToolOverridesDelta,
  deriveGlobalMcpRows,
  deriveProviderSkillRows,
  deriveThreadMcpRows,
  getThreadMcpEditability,
  resolveEffectiveProviderSkillsForCwd,
  type EffectiveSkillRow,
  type EffectiveThreadMcpRow,
  type ThreadToolOverridesDelta,
} from "./mcpOverrides";
import { McpServerDetailDialog, type McpServerDetailTarget } from "./McpServerDetailDialog";
import {
  ThreadToolsPickerDialog,
  type ThreadToolsPickerSavePayload,
} from "./ThreadToolsPickerDialog";
import { LocalSkillDetailDialog, type LocalSkillDetailTarget } from "./LocalSkillDetailDialog";
import {
  fetchAntigravityBuiltInSkills,
  fetchToolsMetadata,
  syncAntigravityProjectSkills,
  type AntigravityBuiltInSkillData,
  type McpServerMetadataData,
  type NativeMcpServerData,
} from "./toolsApi";
import { useLocalSkillPolicies } from "./useLocalSkillPolicies";

const THREAD_TOOLS_DEFAULT_VISIBLE = 3;

interface PendingNativeDelta {
  readonly id: number;
  readonly threadKey: string;
  readonly delta: ThreadToolOverridesDelta;
}

interface AcknowledgedThreadOverrides {
  readonly threadKey: string;
  readonly streamed: ThreadToolOverrides | undefined;
  readonly overrides: ThreadToolOverrides;
}

type EnabledSidebarToolRow =
  | {
      readonly kind: "mcp";
      readonly key: string;
      readonly name: string;
      readonly displayName: string;
      readonly tooltip: string;
      readonly removable: boolean;
      readonly badge: string | null;
      readonly mcpRow: EffectiveThreadMcpRow;
    }
  | {
      readonly kind: "skill";
      readonly key: string;
      readonly name: string;
      readonly displayName: string;
      readonly tooltip: string;
      readonly removable: boolean;
      readonly badge: string | null;
      readonly skillRow: EffectiveSkillRow;
    };

interface ThreadMcpSectionProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly draftId?: DraftId | undefined;
  readonly gitCwd?: string | null | undefined;
  readonly workspaceRoot?: string | null | undefined;
  readonly latestCompactionId?: string | null | undefined;
  readonly providerInstanceId?: ProviderInstanceId | null | undefined;
}

function mcpSidebarTooltip(
  row: EffectiveThreadMcpRow,
  meta: McpServerMetadataData | undefined,
): string {
  const lines: string[] = [];
  if (meta?.note) lines.push(meta.note);
  if (meta && meta.tools.length > 0) {
    lines.push(
      meta.tools
        .slice(0, 5)
        .map((t) => (t.description ? `${t.name}：${t.description.slice(0, 50)}` : t.name))
        .join("\n"),
    );
  } else {
    lines.push(row.summary);
  }
  return lines.join("\n");
}

export function ThreadMcpSection({
  environmentId,
  threadId,
  projectId,
  draftId,
  gitCwd = null,
  workspaceRoot = null,
  providerInstanceId = null,
}: ThreadMcpSectionProps) {
  const headingId = useId();
  const listId = `${headingId}-list`;
  const m = useMessages();
  const registry = useContext(RegistryContext);

  const threadKey = `${environmentId}:${threadId}`;
  const ref = scopeThreadRef(environmentId, threadId);
  const detailRef = draftId ? null : ref;

  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const providers = useAtomValue(serverEnvironment.providersValueAtom(environmentId));
  const localEnvironmentId = useAtomValue(localEnvironmentIdAtom);
  const projection = useQuietThreadProjection(detailRef)?.projection ?? null;
  const threadShell = useQuietThreadShell(detailRef);
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const setToolOverrides = useAtomCommand(threadEnvironment.setToolOverrides, {
    reportFailure: false,
  });

  const effectiveCwd = gitCwd ?? workspaceRoot ?? null;
  const resolvedProviderInstanceId: ProviderInstanceId | null =
    providerInstanceId ?? providers?.find((provider) => provider.enabled)?.instanceId ?? null;
  const activeProvider =
    resolvedProviderInstanceId !== null
      ? (providers?.find((provider) => provider.instanceId === resolvedProviderInstanceId) ?? null)
      : null;

  const isLocalWorkbench = localEnvironmentId !== null && localEnvironmentId === environmentId;
  const isAntigravityDriver = activeProvider?.driver === "antigravity";
  const threadWorktreePath =
    projection?.thread.worktreePath ?? threadShell?.source.worktreePath ?? null;
  const isLocalAntigravityWorktree =
    isLocalWorkbench &&
    isAntigravityDriver &&
    !draftId &&
    typeof threadWorktreePath === "string" &&
    threadWorktreePath.trim().length > 0 &&
    threadWorktreePath.trim() !== (workspaceRoot?.trim() ?? "");

  const supportsNativeSkillControl =
    activeProvider?.driver === "claudeAgent" || activeProvider?.driver === "codex";
  const supportsSkillDisplay = supportsNativeSkillControl || isAntigravityDriver;

  const snapshotRefresh = useProviderWorkspaceSnapshotRefresh({
    environmentId,
    gitCwd: effectiveCwd,
    instanceId: supportsSkillDisplay ? activeProvider?.instanceId : undefined,
  });

  const contextKey = `${environmentId}\0${threadId}\0${projectId}\0${effectiveCwd ?? ""}\0${resolvedProviderInstanceId ?? ""}`;

  const [expandedThreadKey, setExpandedThreadKey] = useState<string | null>(null);
  const [pickerContextKey, setPickerContextKey] = useState<string | null>(null);
  const [detailSkillState, setDetailSkillState] = useState<{
    readonly contextKey: string;
    readonly skill: LocalSkillDetailTarget;
  } | null>(null);
  const [detailMcpState, setDetailMcpState] = useState<{
    readonly contextKey: string;
    readonly server: McpServerDetailTarget;
  } | null>(null);
  const [savingPicker, setSavingPicker] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [metadataState, setMetadataState] = useState<{
    readonly key: string;
    readonly servers: Readonly<Record<string, McpServerMetadataData>>;
    readonly nativeServers: readonly NativeMcpServerData[];
  } | null>(null);
  const [antigravityBuiltInState, setAntigravityBuiltInState] = useState<{
    readonly environmentId: string;
    readonly skills: ReadonlyArray<ServerProviderSkill>;
  } | null>(null);
  const [pendingDeltas, setPendingDeltas] = useState<ReadonlyArray<PendingNativeDelta>>([]);
  const [acknowledgedState, setAcknowledgedState] = useState<AcknowledgedThreadOverrides | null>(
    null,
  );

  const queueRef = useRef<Promise<void>>(Promise.resolve());
  const acknowledgedRef = useRef<AcknowledgedThreadOverrides | null>(null);
  const nextDeltaIdRef = useRef(0);
  const openerButtonRef = useRef<HTMLButtonElement | null>(null);

  const pickerOpen = pickerContextKey === contextKey;
  const detailSkill =
    detailSkillState !== null && detailSkillState.contextKey === contextKey
      ? detailSkillState.skill
      : null;
  const detailMcp =
    detailMcpState !== null && detailMcpState.contextKey === contextKey
      ? detailMcpState.server
      : null;
  const activeDriver = activeProvider?.driver ?? null;
  const metadataKey = isLocalWorkbench
    ? `${environmentId}\0${projectId}\0${activeDriver ?? ""}\0${effectiveCwd ?? ""}`
    : null;
  const shouldLoadAntigravityBuiltIns = isLocalWorkbench && isAntigravityDriver;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads Antigravity built-in skills from Sidecar because upstream server does not scan antigravity-acp/builtin/skills
  useEffect(() => {
    if (!shouldLoadAntigravityBuiltIns) return;
    const controller = new AbortController();
    void fetchAntigravityBuiltInSkills({
      environmentId,
      signal: controller.signal,
    })
      .then((res) => {
        if (controller.signal.aborted) return;
        const rawList = Array.isArray(res?.skills) ? res.skills : [];
        const mapped: ServerProviderSkill[] = rawList
          .filter(
            (item): item is AntigravityBuiltInSkillData =>
              typeof item?.name === "string" &&
              item.name.trim().length > 0 &&
              typeof item.path === "string" &&
              item.path.trim().length > 0,
          )
          .map((item) => ({
            name: item.name.trim(),
            path: item.path.trim(),
            enabled: true,
            scope: "system",
            ...(item.description?.trim() ? { description: item.description.trim() } : {}),
            ...(item.userInvocationOnly ? { userInvocationOnly: true } : {}),
          }));
        setAntigravityBuiltInState({ environmentId, skills: mapped });
      })
      .catch(() => {
        // Non-blocking: tool panel degrades cleanly if Sidecar built-in skill discovery fails.
      });
    return () => {
      controller.abort();
    };
  }, [shouldLoadAntigravityBuiltIns, environmentId]);

  const localPolicyMode: "codex" | "antigravity" = isAntigravityDriver ? "antigravity" : "codex";
  const localPolicySkillPaths =
    activeProvider && (activeProvider.driver === "codex" || isAntigravityDriver)
      ? resolveEffectiveProviderSkillsForCwd(activeProvider, effectiveCwd)
          .filter(
            (skill) =>
              skill.enabled && skill.userInvocable !== false && skill.path.trim().length > 0,
          )
          .map((skill) => skill.path)
      : [];
  const localPolicyRefreshKey =
    activeProvider && (activeProvider.driver === "codex" || isAntigravityDriver)
      ? `${activeProvider.checkedAt ?? ""}|${
          (effectiveCwd
            ? activeProvider.workspaceSnapshots?.find((snapshot) => snapshot.cwd === effectiveCwd)
                ?.checkedAt
            : undefined) ?? ""
        }`
      : "";
  const localManualOnlyPaths = useLocalSkillPolicies({
    environmentId,
    enabled: isLocalWorkbench && localPolicySkillPaths.length > 0,
    skillPaths: localPolicySkillPaths,
    refreshKey: localPolicyRefreshKey,
    mode: localPolicyMode,
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads cached MCP tool metadata and triggers background auto-probe when local workbench metadata is needed
  useEffect(() => {
    if (!metadataKey) return;
    if (!pickerOpen && metadataState?.key === metadataKey) return;
    const controller = new AbortController();
    void fetchToolsMetadata({
      environmentId,
      projectId,
      ...(activeDriver ? { driver: activeDriver } : {}),
      ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
      autoProbe: true,
      signal: controller.signal,
    })
      .then((res) => {
        if (controller.signal.aborted) return;
        setMetadataState({
          key: metadataKey,
          servers: res.servers ?? {},
          nativeServers: Array.isArray(res.nativeServers) ? res.nativeServers : [],
        });
      })
      .catch(() => {
        // Non-blocking: tool list works without Sidecar metadata.
      });
    return () => {
      controller.abort();
    };
  }, [
    metadataKey,
    environmentId,
    projectId,
    activeDriver,
    effectiveCwd,
    pickerOpen,
    metadataState?.key,
  ]);

  if (settings === null) {
    return null;
  }

  const pendingBackgroundTasks =
    threadShell === null || Array.isArray(threadShell.pendingBackgroundTasks)
      ? deriveThreadPendingBackgroundTasks(projection, threadShell)
      : deriveThreadPendingBackgroundTasks(projection, null);
  const editability = getThreadMcpEditability({
    draftId,
    projection,
    threadShell: threadShell?.source ?? null,
    pendingBackgroundTasks,
    canOperate,
  });

  const streamedOverrides = projection?.thread.toolOverrides;
  const confirmedOverrides =
    acknowledgedState !== null &&
    acknowledgedState.threadKey === threadKey &&
    acknowledgedState.streamed === streamedOverrides
      ? acknowledgedState.overrides
      : streamedOverrides;

  const effectiveOverrides = pendingDeltas
    .filter((item) => item.threadKey === threadKey)
    .reduce<ThreadToolOverrides | undefined>(
      (current, item) => applyThreadToolOverridesDelta(current, item.delta),
      confirmedOverrides,
    );

  const mcpMetadata: Readonly<Record<string, McpServerMetadataData>> =
    metadataKey && metadataState?.key === metadataKey ? metadataState.servers : {};
  const nativeMcpServers: readonly NativeMcpServerData[] =
    metadataKey && metadataState?.key === metadataKey ? metadataState.nativeServers : [];

  const mcpRows = deriveGlobalMcpRows({
    settings,
    projectId,
    threadToolOverrides: effectiveOverrides,
  });
  const threadMcpRows = deriveThreadMcpRows({
    mcpRows,
    nativeServers: nativeMcpServers,
  });
  const extraAntigravityBuiltInSkills =
    shouldLoadAntigravityBuiltIns && antigravityBuiltInState?.environmentId === environmentId
      ? antigravityBuiltInState.skills
      : undefined;

  const skillRows = deriveProviderSkillRows({
    provider: activeProvider,
    providers: providers ?? undefined,
    cwd: effectiveCwd,
    settings,
    projectId,
    threadToolOverrides: effectiveOverrides,
    codexManualOnlyPaths: localPolicyMode === "codex" ? localManualOnlyPaths : undefined,
    antigravityManualOnlyPaths:
      localPolicyMode === "antigravity" ? localManualOnlyPaths : undefined,
    includeAntigravitySkills: isLocalAntigravityWorktree,
    includeAntigravityReadOnlySkills: isAntigravityDriver && !isLocalAntigravityWorktree,
    extraAntigravityBuiltInSkills,
  });

  const hasAnyTools = threadMcpRows.length > 0 || skillRows.length > 0 || snapshotRefresh.scanning;
  if (!hasAnyTools) {
    return null;
  }

  // Build enabled-only sidebar rows: MCPs first (T3-managed then native), then regular Skills, then built-in Skills.
  const enabledRows: EnabledSidebarToolRow[] = [];
  for (const row of threadMcpRows) {
    if (!row.threadEffectiveEnabled) continue;
    enabledRows.push({
      kind: "mcp",
      key: `mcp:${row.name}`,
      name: row.name,
      displayName: row.name,
      tooltip: mcpSidebarTooltip(row, mcpMetadata[row.name]),
      removable: editability.editable && !row.nativeReadOnly,
      badge: row.nativeReadOnly ? "原生" : null,
      mcpRow: row,
    });
  }

  const regularSkillRows: EnabledSidebarToolRow[] = [];
  const builtInSkillRows: EnabledSidebarToolRow[] = [];
  for (const row of skillRows) {
    if (!row.threadEffectiveEnabled) continue;
    const entry: EnabledSidebarToolRow = {
      kind: "skill",
      key: `skill:${row.name}`,
      name: row.name,
      displayName: row.displayName,
      tooltip: row.description || row.name,
      removable: editability.editable && !row.pluginManaged && !row.readOnly,
      badge: row.pluginManaged ? "由插件管理" : row.builtIn ? "内置" : null,
      skillRow: row,
    };
    if (row.builtIn) {
      builtInSkillRows.push(entry);
    } else {
      regularSkillRows.push(entry);
    }
  }
  enabledRows.push(...regularSkillRows, ...builtInSkillRows);

  const showAll = expandedThreadKey === threadKey;
  const hasOverflow = enabledRows.length > THREAD_TOOLS_DEFAULT_VISIBLE;
  const visibleRows = showAll ? enabledRows : enabledRows.slice(0, THREAD_TOOLS_DEFAULT_VISIBLE);
  const hiddenCount = enabledRows.length - visibleRows.length;

  const initialSelectedMcpNames = new Set(
    mcpRows.filter((row) => row.threadEffectiveEnabled).map((row) => row.name),
  );
  const initialSelectedSkillNames = new Set(
    skillRows
      .filter((row) => row.threadEffectiveEnabled && !row.pluginManaged && !row.readOnly)
      .map((row) => row.name),
  );
  const readOnlySkillLowerNames = new Set(
    skillRows
      .filter((row) => row.pluginManaged || row.readOnly)
      .map((row) => row.name.trim().toLowerCase()),
  );

  const commitNativeDelta = async (delta: ThreadToolOverridesDelta): Promise<string | null> => {
    const id = ++nextDeltaIdRef.current;
    const targetRef = ref;
    const targetKey = threadKey;
    const streamedAtEnqueue = streamedOverrides;
    setPendingDeltas((current) => [...current, { id, threadKey: targetKey, delta }]);

    const clearPending = () => {
      setPendingDeltas((current) => current.filter((item) => item.id !== id));
    };

    let failureMessage: string | null = null;
    const runTask = async () => {
      const liveProjection = registry.get(
        environmentThreadDetails.quietThreadAtom(targetRef),
      )?.projection;
      const liveStreamed =
        liveProjection !== undefined ? liveProjection.thread.toolOverrides : streamedAtEnqueue;
      const saved = acknowledgedRef.current;
      const baseOverrides =
        saved !== null && saved.threadKey === targetKey && saved.streamed === liveStreamed
          ? saved.overrides
          : liveStreamed;

      const nextOverrides = applyThreadToolOverridesDelta(baseOverrides, delta);
      const result = await setToolOverrides({
        environmentId: targetRef.environmentId,
        input: {
          threadId: targetRef.threadId,
          toolOverrides: nextOverrides,
        },
      });

      if (result._tag === "Success") {
        const postProjection = registry.get(
          environmentThreadDetails.quietThreadAtom(targetRef),
        )?.projection;
        const postStreamed =
          postProjection !== undefined ? postProjection.thread.toolOverrides : liveStreamed;
        const nextAck: AcknowledgedThreadOverrides = {
          threadKey: targetKey,
          streamed: postStreamed,
          overrides: nextOverrides,
        };
        acknowledgedRef.current = nextAck;
        setAcknowledgedState(nextAck);

        if (
          isLocalAntigravityWorktree &&
          delta.skills !== undefined &&
          Object.keys(delta.skills).length > 0
        ) {
          const liveSettings =
            registry.get(serverEnvironment.settingsValueAtom(targetRef.environmentId)) ?? settings;
          const projectEffective = resolveProjectSettings(liveSettings, projectId).settings;
          const threadEffective = applyThreadToolOverrides(projectEffective, nextOverrides);
          const seenDisabled = new Set<string>();
          const disabledSkills: string[] = [];
          for (const rawItem of threadEffective.disabledSkills) {
            const trimmed = rawItem.trim();
            if (!trimmed || trimmed.includes(":")) continue;
            const lower = trimmed.toLowerCase();
            if (readOnlySkillLowerNames.has(lower) || seenDisabled.has(lower)) continue;
            seenDisabled.add(lower);
            disabledSkills.push(trimmed);
          }
          disabledSkills.sort((left, right) => left.localeCompare(right));
          try {
            const syncRes = await syncAntigravityProjectSkills({
              environmentId: targetRef.environmentId,
              projectId,
              threadId: targetRef.threadId,
              disabledSkills,
            });
            const failed = Array.isArray(syncRes?.failedDirectories)
              ? syncRes.failedDirectories
              : [];
            const skipped = Array.isArray(syncRes?.skippedTracked) ? syncRes.skippedTracked : [];
            if (failed.length > 0) {
              toastManager.add({
                type: "error",
                title: "Antigravity Skill 同步失败",
                description: failed[0]!.error,
              });
            } else if (skipped.length > 0) {
              toastManager.add({
                type: "warning",
                title: "当前 worktree 未同步到 Antigravity",
                description: ".agent/skills.json 已被 Git 跟踪，已跳过以避免污染仓库",
              });
            }
          } catch (error: unknown) {
            toastManager.add({
              type: "error",
              title: "Antigravity Skill 同步失败",
              description: error instanceof Error ? error.message : String(error),
            });
          }
        }
        return;
      }
      failureMessage = formatEnvironmentQueryError(result.cause, m);
    };

    const chained = queueRef.current.then(runTask).then(clearPending, (error: unknown) => {
      clearPending();
      failureMessage = error instanceof Error ? error.message : String(error);
    });
    queueRef.current = chained;
    await chained;
    return failureMessage;
  };

  const handleQuickRemove = async (row: EnabledSidebarToolRow) => {
    if (!row.removable) return;
    if (row.kind === "mcp") {
      if (row.mcpRow.nativeReadOnly) return;
      const targetValue: boolean | null =
        row.mcpRow.projectEffectiveEnabled === false ? null : false;
      const err = await commitNativeDelta({ mcpServers: { [row.name]: targetValue } });
      if (err) {
        toastManager.add({ type: "error", title: `无法关闭 ${row.name}`, description: err });
      }
      return;
    }
    const targetValue: boolean | null =
      row.skillRow.projectEffectiveEnabled === false ? null : false;
    const err = await commitNativeDelta({ skills: { [row.name]: targetValue } });
    if (err) {
      toastManager.add({ type: "error", title: `无法关闭 ${row.displayName}`, description: err });
    }
  };

  const handleSaveFromPicker = async (payload: ThreadToolsPickerSavePayload) => {
    if (!editability.editable || savingPicker) return;
    setSavingPicker(true);
    setSaveError(null);

    const mcpChanges: Record<string, boolean | null> = {};
    for (const row of mcpRows) {
      const wasSelected = initialSelectedMcpNames.has(row.name);
      const isSelected = payload.selectedMcpNames.has(row.name);
      if (wasSelected === isSelected) continue;
      mcpChanges[row.name] = isSelected === row.projectEffectiveEnabled ? null : isSelected;
    }

    const nativeSkillChanges: Record<string, boolean | null> = {};
    const selectedLower = new Set(
      [...payload.selectedSkillNames].map((name) => name.toLowerCase()),
    );
    for (const row of skillRows) {
      if (row.pluginManaged || row.readOnly) continue;
      const wasSelected = row.threadEffectiveEnabled;
      const isSelected = selectedLower.has(row.name.toLowerCase());
      if (wasSelected === isSelected) continue;
      nativeSkillChanges[row.name] = isSelected === row.projectEffectiveEnabled ? null : isSelected;
    }

    const hasNativeChanges =
      Object.keys(mcpChanges).length > 0 || Object.keys(nativeSkillChanges).length > 0;

    let nativeErr: string | null = null;

    if (hasNativeChanges) {
      nativeErr = await commitNativeDelta({
        ...(Object.keys(mcpChanges).length > 0 ? { mcpServers: mcpChanges } : {}),
        ...(Object.keys(nativeSkillChanges).length > 0 ? { skills: nativeSkillChanges } : {}),
      });
    }

    setSavingPicker(false);

    if (nativeErr) {
      setSaveError(`保存失败：${nativeErr}`);
      return;
    }

    setPickerContextKey(null);
    window.setTimeout(() => {
      openerButtonRef.current?.focus();
    }, 0);
  };

  const handleMetadataUpdated = (update: {
    readonly servers: Readonly<Record<string, McpServerMetadataData>>;
    readonly nativeServers?: readonly NativeMcpServerData[] | undefined;
  }) => {
    if (!metadataKey) return;
    setMetadataState((prev) => ({
      key: metadataKey,
      servers: update.servers,
      nativeServers:
        update.nativeServers !== undefined
          ? update.nativeServers
          : prev?.key === metadataKey
            ? prev.nativeServers
            : [],
    }));
  };

  const handleNoteSaved = (serverName: string, note: string) => {
    if (!metadataKey) return;
    setMetadataState((prev) => {
      const prevServers = prev?.key === metadataKey ? prev.servers : {};
      const prevNative = prev?.key === metadataKey ? prev.nativeServers : [];
      const existing = prevServers[serverName];
      return {
        key: metadataKey,
        nativeServers: prevNative,
        servers: {
          ...prevServers,
          [serverName]: existing
            ? { ...existing, note }
            : {
                name: serverName,
                source: "none",
                tools: [],
                instructions: null,
                note,
                probing: false,
                lastError: null,
                updatedAt: null,
              },
        },
      };
    });
  };

  return (
    <div data-thread-mcp-section="true" data-thread-tools-section="true">
      <section aria-labelledby={headingId} className="px-2 pt-2 pb-2.5">
        <div className="mb-1 flex min-h-8 min-w-0 items-center justify-between gap-2 px-2.5">
          <h3
            id={headingId}
            className="flex min-w-0 items-center gap-1.5 text-2xs font-medium text-muted-foreground select-none"
          >
            <span className="truncate">工具</span>
            {enabledRows.length > 0 ? (
              <span
                data-thread-mcp-count="true"
                data-thread-tools-count="true"
                className="shrink-0 tabular-nums text-muted-foreground/80"
              >
                {enabledRows.length}
              </span>
            ) : null}
          </h3>
          <div className="flex shrink-0 items-center gap-1">
            {!editability.editable ? (
              <Badge
                data-thread-mcp-readonly-badge="true"
                variant={editability.reason === "busy" ? "warning" : "outline"}
                size="sm"
              >
                {editability.badge}
              </Badge>
            ) : null}
            <Tooltip>
              <TooltipTrigger
                render={
                  <ThreadDetailsControl
                    ref={openerButtonRef}
                    part="icon"
                    variant="ghost"
                    size="icon-xs"
                    aria-label="添加工具"
                    data-thread-tools-add="true"
                    disabled={!editability.editable}
                    onClick={() => {
                      setSaveError(null);
                      snapshotRefresh.refresh();
                      setPickerContextKey(contextKey);
                    }}
                  >
                    <PlusIcon className="size-3.5 text-muted-foreground" aria-hidden />
                  </ThreadDetailsControl>
                }
              />
              <TooltipPopup side="top">添加工具</TooltipPopup>
            </Tooltip>
          </div>
        </div>

        {!editability.editable ? (
          <p data-thread-mcp-hint="true" className="mb-1 px-2.5 text-2xs text-muted-foreground">
            {editability.hint}
          </p>
        ) : null}

        {enabledRows.length === 0 ? (
          <div data-thread-tools-empty="true" className="px-2.5 py-1 text-xs text-muted-foreground">
            暂无已开启工具
          </div>
        ) : (
          <>
            <div
              id={listId}
              data-thread-details-mcp-list="true"
              data-thread-details-tools-list="true"
              className="flex max-h-56 flex-col overflow-y-auto"
            >
              {visibleRows.map((row) => (
                <div
                  key={row.key}
                  data-thread-tool-kind={row.kind}
                  data-thread-tool-name={row.name}
                  data-thread-tool-readonly={
                    (row.kind === "skill" &&
                      (row.skillRow.readOnly || row.skillRow.pluginManaged)) ||
                    (row.kind === "mcp" && row.mcpRow.nativeReadOnly)
                      ? "true"
                      : undefined
                  }
                  data-thread-mcp-native={
                    row.kind === "mcp" && row.mcpRow.nativeReadOnly ? "true" : undefined
                  }
                  data-thread-mcp-row={row.kind === "mcp" ? row.name : undefined}
                  className="group/tool flex min-h-8 items-center gap-1.5 rounded-lg px-2 py-1 transition-colors hover:bg-black/[0.035] dark:hover:bg-white/[0.08]"
                >
                  <Tooltip>
                    <TooltipTrigger
                      delay={250}
                      render={
                        row.kind === "skill" ? (
                          <button
                            type="button"
                            data-thread-tool-detail={row.key}
                            onClick={() =>
                              setDetailSkillState({
                                contextKey,
                                skill: {
                                  name: row.name,
                                  displayName: row.displayName,
                                  path: row.skillRow.path || undefined,
                                  description: row.skillRow.description || undefined,
                                  sourceLabel: row.skillRow.sourceLabel,
                                },
                              })
                            }
                            className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left outline-none focus-visible:underline"
                          >
                            <ZapIcon
                              className="size-3.5 shrink-0 text-muted-foreground"
                              aria-hidden
                            />
                            <span className="min-w-0 truncate text-xs font-medium text-foreground/85">
                              {row.displayName}
                            </span>
                            {row.badge ? (
                              <Badge variant="outline" size="sm" className="shrink-0">
                                {row.badge}
                              </Badge>
                            ) : null}
                            {row.skillRow.userInvocationOnly ? (
                              <Badge
                                variant="outline"
                                size="sm"
                                data-thread-tool-manual-only="true"
                                className="shrink-0"
                              >
                                仅手动
                              </Badge>
                            ) : null}
                          </button>
                        ) : (
                          <button
                            type="button"
                            data-thread-tool-detail={row.key}
                            onClick={() =>
                              setDetailMcpState({
                                contextKey,
                                server: {
                                  name: row.mcpRow.name,
                                  transportType: row.mcpRow.transportType,
                                  summary: row.mcpRow.summary,
                                  sourceLabel: row.mcpRow.sourceLabel,
                                  nativeReadOnly: row.mcpRow.nativeReadOnly,
                                  readOnlyReason: row.mcpRow.readOnlyReason,
                                },
                              })
                            }
                            className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left outline-none focus-visible:underline"
                          >
                            <PlugIcon
                              className="size-3.5 shrink-0 text-muted-foreground"
                              aria-hidden
                            />
                            <span className="min-w-0 truncate text-xs font-medium text-foreground/85">
                              {row.displayName}
                            </span>
                            {row.badge ? (
                              <Badge variant="outline" size="sm" className="shrink-0">
                                {row.badge}
                              </Badge>
                            ) : null}
                          </button>
                        )
                      }
                    />
                    <TooltipPopup side="left">
                      <span className="block font-medium">
                        {row.kind === "mcp" ? `MCP · ${row.name}` : `Skill · ${row.name}`}
                      </span>
                      {row.kind === "mcp" && row.mcpRow.readOnlyReason ? (
                        <span className="block text-muted-foreground">
                          {row.mcpRow.readOnlyReason}
                        </span>
                      ) : null}
                      {row.kind === "skill" && row.skillRow.userInvocationOnly ? (
                        <span className="block text-muted-foreground">
                          仅手动调用，不自动注入模型上下文
                        </span>
                      ) : null}
                      {row.kind === "skill" && row.skillRow.readOnlyReason ? (
                        <span className="block text-muted-foreground">
                          {row.skillRow.readOnlyReason}
                        </span>
                      ) : null}
                      <span className="block whitespace-pre-wrap text-muted-foreground">
                        {row.tooltip}
                      </span>
                    </TooltipPopup>
                  </Tooltip>

                  {row.removable ? (
                    <span className="flex shrink-0 opacity-0 transition-opacity group-hover/tool:opacity-100 group-focus-within/tool:opacity-100 pointer-coarse:opacity-100 [@media(hover:none)]:opacity-100">
                      <Tooltip>
                        <TooltipTrigger
                          render={
                            <ThreadDetailsControl
                              part="icon"
                              variant="ghost"
                              size="icon-xs"
                              aria-label={`移除 ${row.displayName}`}
                              data-thread-tool-remove={row.key}
                              onClick={() => void handleQuickRemove(row)}
                            >
                              <XIcon className="size-3.5 text-muted-foreground" aria-hidden />
                            </ThreadDetailsControl>
                          }
                        />
                        <TooltipPopup side="top">关闭</TooltipPopup>
                      </Tooltip>
                    </span>
                  ) : null}
                </div>
              ))}
            </div>

            {hasOverflow ? (
              <ThreadDetailsControl
                size="sm"
                variant="ghost"
                part="row"
                tone="muted"
                aria-expanded={showAll}
                aria-controls={listId}
                data-thread-mcp-toggle="true"
                data-thread-tools-toggle="true"
                className="mt-0.5 active:scale-100"
                onClick={() => setExpandedThreadKey(showAll ? null : threadKey)}
              >
                {showAll ? (
                  <ChevronUpIcon className="size-3.5 shrink-0" aria-hidden />
                ) : (
                  <ChevronDownIcon className="size-3.5 shrink-0" aria-hidden />
                )}
                <span className="text-xs">
                  {showAll ? "收起" : `展开其余 ${String(hiddenCount)} 项`}
                </span>
              </ThreadDetailsControl>
            ) : null}
          </>
        )}
      </section>

      {pickerOpen ? (
        <ThreadToolsPickerDialog
          key={contextKey}
          environmentId={environmentId}
          projectId={projectId}
          cwd={effectiveCwd}
          driver={activeDriver}
          providerInstanceId={resolvedProviderInstanceId}
          isLocalWorkbench={isLocalWorkbench}
          skillsScanning={snapshotRefresh.scanning}
          mcpRows={threadMcpRows}
          skillRows={skillRows}
          mcpMetadata={mcpMetadata}
          initialSelectedMcpNames={initialSelectedMcpNames}
          initialSelectedSkillNames={initialSelectedSkillNames}
          saving={savingPicker}
          saveError={saveError}
          onMetadataUpdated={handleMetadataUpdated}
          onNoteSaved={handleNoteSaved}
          onClose={() => {
            setPickerContextKey(null);
            window.setTimeout(() => {
              openerButtonRef.current?.focus();
            }, 0);
          }}
          onSave={handleSaveFromPicker}
        />
      ) : null}

      {detailSkill ? (
        <LocalSkillDetailDialog
          key={contextKey}
          environmentId={environmentId}
          isLocalWorkbench={isLocalWorkbench}
          skill={detailSkill}
          onClose={() => setDetailSkillState(null)}
        />
      ) : null}

      {detailMcp ? (
        <McpServerDetailDialog
          key={`${contextKey}\0${detailMcp.name}`}
          environmentId={environmentId}
          projectId={projectId}
          driver={activeDriver}
          cwd={effectiveCwd}
          isLocalWorkbench={isLocalWorkbench}
          server={detailMcp}
          metadata={mcpMetadata[detailMcp.name]}
          onMetadataUpdated={handleMetadataUpdated}
          onNoteSaved={handleNoteSaved}
          onClose={() => setDetailMcpState(null)}
        />
      ) : null}
    </div>
  );
}
