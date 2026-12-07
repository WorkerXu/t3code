/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom thread unified Tools (MCP + Skill) section in right details panel */
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ProjectId,
  type ProviderInstanceId,
  type ThreadId,
  type ThreadToolOverrides,
} from "@t3tools/contracts";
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
  getThreadMcpEditability,
  type EffectiveSkillRow,
  type GlobalMcpRow,
  type ThreadToolOverridesDelta,
} from "./mcpOverrides";
import { threadPinnedSkillsKey, useThreadPinnedSkillsStore } from "./threadPinnedSkillsStore";
import {
  ThreadToolsPickerDialog,
  type ThreadToolsPickerSavePayload,
} from "./ThreadToolsPickerDialog";
import { LocalSkillDetailDialog, type LocalSkillDetailTarget } from "./LocalSkillDetailDialog";
import {
  fetchThreadPinnedSkills,
  fetchToolsMetadata,
  updateThreadPinnedSkills,
  type McpServerMetadataData,
  type PinnedSkillItemData,
} from "./toolsApi";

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
      readonly mcpRow: GlobalMcpRow;
    }
  | {
      readonly kind: "skill";
      readonly key: string;
      readonly name: string;
      readonly displayName: string;
      readonly tooltip: string;
      readonly removable: boolean;
      readonly badge: string | null;
      readonly skillRow: EffectiveSkillRow | null;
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

function mcpSidebarTooltip(row: GlobalMcpRow, meta: McpServerMetadataData | undefined): string {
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
  latestCompactionId = null,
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

  const snapshotRefresh = useProviderWorkspaceSnapshotRefresh({
    environmentId,
    gitCwd: effectiveCwd,
    instanceId: activeProvider?.instanceId,
  });

  const isLocalWorkbench = localEnvironmentId !== null && localEnvironmentId === environmentId;
  const isAntigravityPriorityMode = activeProvider?.driver === "antigravity";

  const contextKey = `${environmentId}\0${threadId}\0${projectId}\0${effectiveCwd ?? ""}\0${resolvedProviderInstanceId ?? ""}`;
  const pinnedSkillsStoreKey =
    resolvedProviderInstanceId !== null
      ? threadPinnedSkillsKey(environmentId, threadId, resolvedProviderInstanceId)
      : "";
  const pinnedSkillsEntry = useThreadPinnedSkillsStore((state) =>
    pinnedSkillsStoreKey ? state.entries[pinnedSkillsStoreKey] : undefined,
  );
  const pinnedSkillsRequestKey =
    isLocalWorkbench && isAntigravityPriorityMode && !draftId && resolvedProviderInstanceId !== null
      ? `${pinnedSkillsStoreKey}\0${latestCompactionId ?? ""}`
      : null;

  const [expandedThreadKey, setExpandedThreadKey] = useState<string | null>(null);
  const [pickerContextKey, setPickerContextKey] = useState<string | null>(null);
  const [detailSkill, setDetailSkill] = useState<LocalSkillDetailTarget | null>(null);
  const [savingPicker, setSavingPicker] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [metadataState, setMetadataState] = useState<{
    readonly key: string;
    readonly servers: Readonly<Record<string, McpServerMetadataData>>;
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
  const metadataKey = isLocalWorkbench ? `${environmentId}\0${projectId}` : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads Antigravity per-thread priority skills from local Sidecar whenever thread, instance, or compaction changes
  useEffect(() => {
    if (!pinnedSkillsRequestKey || !resolvedProviderInstanceId || !pinnedSkillsStoreKey) return;
    const controller = new AbortController();
    void fetchThreadPinnedSkills({
      environmentId,
      threadId,
      providerInstanceId: resolvedProviderInstanceId,
      latestCompactionId,
      signal: controller.signal,
    })
      .then((data) => {
        if (controller.signal.aborted) return;
        useThreadPinnedSkillsStore.getState().setEntry(pinnedSkillsStoreKey, {
          requestKey: pinnedSkillsRequestKey,
          data,
          error: null,
        });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        if (error instanceof DOMException && error.name === "AbortError") return;
        const prev = useThreadPinnedSkillsStore.getState().entries[pinnedSkillsStoreKey];
        useThreadPinnedSkillsStore.getState().setEntry(pinnedSkillsStoreKey, {
          requestKey: pinnedSkillsRequestKey,
          data: prev?.requestKey === pinnedSkillsRequestKey ? prev.data : null,
          error: error instanceof Error ? error.message : "读取优先 Skill 失败。",
        });
      });
    return () => {
      controller.abort();
    };
  }, [
    pinnedSkillsRequestKey,
    pinnedSkillsStoreKey,
    environmentId,
    threadId,
    resolvedProviderInstanceId,
    latestCompactionId,
  ]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads cached MCP tool metadata and triggers background auto-probe when local workbench metadata is needed
  useEffect(() => {
    if (!metadataKey) return;
    if (!pickerOpen && metadataState?.key === metadataKey) return;
    const controller = new AbortController();
    void fetchToolsMetadata({
      environmentId,
      projectId,
      autoProbe: true,
      signal: controller.signal,
    })
      .then((res) => {
        if (controller.signal.aborted) return;
        setMetadataState({ key: metadataKey, servers: res.servers });
      })
      .catch(() => {
        // Non-blocking: tool list works without Sidecar metadata.
      });
    return () => {
      controller.abort();
    };
  }, [metadataKey, environmentId, projectId, pickerOpen, metadataState?.key]);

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

  const mcpRows = deriveGlobalMcpRows({
    settings,
    projectId,
    threadToolOverrides: effectiveOverrides,
  });
  const skillRows = deriveProviderSkillRows({
    provider: activeProvider,
    providers: providers ?? undefined,
    cwd: effectiveCwd,
    settings,
    projectId,
    threadToolOverrides: effectiveOverrides,
  });

  const hasAnyTools = mcpRows.length > 0 || skillRows.length > 0 || snapshotRefresh.scanning;
  if (!hasAnyTools) {
    return null;
  }

  const mcpMetadata: Readonly<Record<string, McpServerMetadataData>> =
    metadataKey && metadataState?.key === metadataKey ? metadataState.servers : {};

  const matchedPinnedSkills =
    pinnedSkillsRequestKey !== null && pinnedSkillsEntry?.requestKey === pinnedSkillsRequestKey
      ? pinnedSkillsEntry.data
      : null;

  const antigravityPinnedItems = matchedPinnedSkills?.items ?? [];
  const antigravityPinnedByLower = new Map<string, PinnedSkillItemData>(
    antigravityPinnedItems.map((item) => [item.name.toLowerCase(), item]),
  );

  // Build enabled-only sidebar rows: MCPs first, then regular Skills, then built-in Skills.
  const enabledRows: EnabledSidebarToolRow[] = [];
  for (const row of mcpRows) {
    if (!row.threadEffectiveEnabled) continue;
    enabledRows.push({
      kind: "mcp",
      key: `mcp:${row.name}`,
      name: row.name,
      displayName: row.name,
      tooltip: mcpSidebarTooltip(row, mcpMetadata[row.name]),
      removable: editability.editable,
      badge: null,
      mcpRow: row,
    });
  }

  if (isAntigravityPriorityMode) {
    const skillByLower = new Map<string, EffectiveSkillRow>(
      skillRows.map((row) => [row.name.toLowerCase(), row]),
    );
    const regularPinnedRows: EnabledSidebarToolRow[] = [];
    const builtInPinnedRows: EnabledSidebarToolRow[] = [];
    for (const pinned of antigravityPinnedItems) {
      const liveSkill = skillByLower.get(pinned.name.toLowerCase()) ?? null;
      const isBuiltIn = liveSkill?.builtIn === true;
      const entry: EnabledSidebarToolRow = {
        kind: "skill",
        key: `skill:${pinned.name}`,
        name: liveSkill?.name ?? pinned.name,
        displayName: liveSkill?.displayName ?? pinned.displayName ?? pinned.name,
        tooltip: liveSkill?.description || pinned.description || pinned.name,
        removable: editability.editable && isLocalWorkbench,
        badge: isBuiltIn ? "优先 · 内置" : "优先",
        skillRow: liveSkill,
      };
      if (isBuiltIn) {
        builtInPinnedRows.push(entry);
      } else {
        regularPinnedRows.push(entry);
      }
    }
    enabledRows.push(...regularPinnedRows, ...builtInPinnedRows);
  } else {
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
        removable: editability.editable && !row.pluginManaged,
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
  }

  const showAll = expandedThreadKey === threadKey;
  const hasOverflow = enabledRows.length > THREAD_TOOLS_DEFAULT_VISIBLE;
  const visibleRows = showAll ? enabledRows : enabledRows.slice(0, THREAD_TOOLS_DEFAULT_VISIBLE);
  const hiddenCount = enabledRows.length - visibleRows.length;

  const initialSelectedMcpNames = new Set(
    mcpRows.filter((row) => row.threadEffectiveEnabled).map((row) => row.name),
  );
  const initialSelectedSkillNames = new Set(
    isAntigravityPriorityMode
      ? antigravityPinnedItems.map((item) => item.name)
      : skillRows
          .filter((row) => row.threadEffectiveEnabled && !row.pluginManaged)
          .map((row) => row.name),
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

  const commitAntigravitySkills = async (
    nextItems: readonly PinnedSkillItemData[],
  ): Promise<string | null> => {
    if (!isLocalWorkbench || !resolvedProviderInstanceId || !pinnedSkillsRequestKey) {
      return "仅本机工作台支持保存优先 Skill。";
    }
    try {
      const updated = await updateThreadPinnedSkills({
        environmentId,
        threadId,
        providerInstanceId: resolvedProviderInstanceId,
        items: nextItems,
        ...(matchedPinnedSkills !== null ? { expectedRevision: matchedPinnedSkills.revision } : {}),
        latestCompactionId,
      });
      useThreadPinnedSkillsStore.getState().setEntry(pinnedSkillsStoreKey, {
        requestKey: pinnedSkillsRequestKey,
        data: updated,
        error: null,
      });
      return null;
    } catch (error) {
      return error instanceof Error ? error.message : "保存优先 Skill 失败。";
    }
  };

  const handleQuickRemove = async (row: EnabledSidebarToolRow) => {
    if (!row.removable) return;
    if (row.kind === "mcp") {
      const targetValue: boolean | null =
        row.mcpRow.projectEffectiveEnabled === false ? null : false;
      const err = await commitNativeDelta({ mcpServers: { [row.name]: targetValue } });
      if (err) {
        toastManager.add({ type: "error", title: `无法关闭 ${row.name}`, description: err });
      }
      return;
    }
    if (isAntigravityPriorityMode) {
      const remaining = antigravityPinnedItems.filter(
        (item) => item.name.toLowerCase() !== row.name.toLowerCase(),
      );
      const err = await commitAntigravitySkills(remaining);
      if (err) {
        toastManager.add({ type: "error", title: `无法移除 ${row.displayName}`, description: err });
      }
      return;
    }
    const targetValue: boolean | null =
      row.skillRow && row.skillRow.projectEffectiveEnabled === false ? null : false;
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
    let antigravitySkillsChanged = false;
    let nextAntigravityItems: PinnedSkillItemData[] = [];

    if (isAntigravityPriorityMode) {
      const selectedLower = new Set(
        [...payload.selectedSkillNames].map((name) => name.toLowerCase()),
      );
      const initialLower = new Set(
        [...initialSelectedSkillNames].map((name) => name.toLowerCase()),
      );
      if (selectedLower.size !== initialLower.size) {
        antigravitySkillsChanged = true;
      } else {
        for (const name of selectedLower) {
          if (!initialLower.has(name)) {
            antigravitySkillsChanged = true;
            break;
          }
        }
      }
      if (antigravitySkillsChanged) {
        const skillByLower = new Map(skillRows.map((row) => [row.name.toLowerCase(), row]));
        nextAntigravityItems = [...payload.selectedSkillNames]
          .map((rawName): PinnedSkillItemData => {
            const lower = rawName.toLowerCase();
            const live = skillByLower.get(lower);
            const prev = antigravityPinnedByLower.get(lower);
            const name = live?.name ?? prev?.name ?? rawName;
            const displayName = live?.displayName ?? prev?.displayName;
            const description = live?.description || prev?.description;
            return {
              name,
              ...(displayName && displayName !== name ? { displayName } : {}),
              ...(description ? { description } : {}),
            };
          })
          .sort((a, b) => a.name.localeCompare(b.name));
      }
    } else {
      const selectedLower = new Set(
        [...payload.selectedSkillNames].map((name) => name.toLowerCase()),
      );
      for (const row of skillRows) {
        if (row.pluginManaged) continue;
        const wasSelected = row.threadEffectiveEnabled;
        const isSelected = selectedLower.has(row.name.toLowerCase());
        if (wasSelected === isSelected) continue;
        nativeSkillChanges[row.name] =
          isSelected === row.projectEffectiveEnabled ? null : isSelected;
      }
    }

    const hasNativeChanges =
      Object.keys(mcpChanges).length > 0 || Object.keys(nativeSkillChanges).length > 0;

    let nativeErr: string | null = null;
    let antigravityErr: string | null = null;

    if (hasNativeChanges) {
      nativeErr = await commitNativeDelta({
        ...(Object.keys(mcpChanges).length > 0 ? { mcpServers: mcpChanges } : {}),
        ...(Object.keys(nativeSkillChanges).length > 0 ? { skills: nativeSkillChanges } : {}),
      });
    }

    if (antigravitySkillsChanged) {
      antigravityErr = await commitAntigravitySkills(nextAntigravityItems);
    }

    setSavingPicker(false);

    if (nativeErr && antigravityErr) {
      setSaveError(`MCP 保存失败（${nativeErr}）；优先 Skill 保存失败（${antigravityErr}）`);
      return;
    }
    if (nativeErr) {
      setSaveError(
        antigravitySkillsChanged
          ? `优先 Skill 已保存，但工具开关保存失败：${nativeErr}`
          : `保存失败：${nativeErr}`,
      );
      return;
    }
    if (antigravityErr) {
      setSaveError(
        hasNativeChanges
          ? `MCP 开关已保存，但优先 Skill 保存失败：${antigravityErr}`
          : `优先 Skill 保存失败：${antigravityErr}`,
      );
      return;
    }

    setPickerContextKey(null);
    window.setTimeout(() => {
      openerButtonRef.current?.focus();
    }, 0);
  };

  const pendingPriorityInjection =
    isAntigravityPriorityMode && matchedPinnedSkills?.pendingInjection === true;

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
            ) : pendingPriorityInjection ? (
              <Badge data-thread-tools-pending="true" variant="warning" size="sm">
                下轮生效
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
                              setDetailSkill({
                                name: row.name,
                                displayName: row.displayName,
                                path: row.skillRow?.path || undefined,
                                description: row.skillRow
                                  ? row.skillRow.description || undefined
                                  : row.tooltip !== row.name
                                    ? row.tooltip
                                    : undefined,
                                sourceLabel: row.skillRow?.sourceLabel,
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
                          </button>
                        ) : (
                          <div className="flex min-w-0 flex-1 items-center gap-1.5">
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
                          </div>
                        )
                      }
                    />
                    <TooltipPopup side="left">
                      <span className="block font-medium">
                        {row.kind === "mcp" ? `MCP · ${row.name}` : `Skill · ${row.name}`}
                      </span>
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
                        <TooltipPopup side="top">
                          {row.kind === "skill" && isAntigravityPriorityMode ? "取消优先" : "关闭"}
                        </TooltipPopup>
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
          providerInstanceId={resolvedProviderInstanceId}
          isLocalWorkbench={isLocalWorkbench}
          isAntigravityPriorityMode={isAntigravityPriorityMode}
          skillsScanning={snapshotRefresh.scanning}
          mcpRows={mcpRows}
          skillRows={skillRows}
          mcpMetadata={mcpMetadata}
          initialSelectedMcpNames={initialSelectedMcpNames}
          initialSelectedSkillNames={initialSelectedSkillNames}
          saving={savingPicker}
          saveError={saveError}
          onMetadataUpdated={(servers) => {
            if (metadataKey) {
              setMetadataState({ key: metadataKey, servers });
            }
          }}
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
          environmentId={environmentId}
          isLocalWorkbench={isLocalWorkbench}
          skill={detailSkill}
          onClose={() => setDetailSkill(null)}
        />
      ) : null}
    </div>
  );
}
