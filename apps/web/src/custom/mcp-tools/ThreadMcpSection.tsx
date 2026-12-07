/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom thread MCP toggle section in right details panel */
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ProjectId,
  type ThreadId,
  type ThreadToolOverrides,
} from "@t3tools/contracts";
import { useMessages } from "gt-react";
import { ChevronDownIcon, ChevronUpIcon, RotateCcwIcon } from "lucide-react";
import { useContext, useId, useRef, useState } from "react";

import { deriveThreadPendingBackgroundTasks } from "../../components/ChatView.logic";
import { ThreadDetailsControl } from "../../components/chat/ThreadDetailsControl";
import { Badge } from "../../components/ui/badge";
import { Switch } from "../../components/ui/switch";
import { toastManager } from "../../components/ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../components/ui/tooltip";
import type { DraftId } from "../../composerDraftStore";
import { cn } from "../../lib/utils";
import { useQuietThreadProjection, useQuietThreadShell } from "../../state/entities";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { environmentThreadDetails, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  buildThreadMcpToolOverrides,
  deriveGlobalMcpRows,
  getThreadMcpEditability,
  type ThreadMcpOverrideAction,
} from "./mcpOverrides";

const THREAD_MCP_DEFAULT_VISIBLE = 2;

interface PendingThreadAction {
  readonly id: number;
  readonly threadKey: string;
  readonly action: ThreadMcpOverrideAction;
}

interface AcknowledgedThreadOverrides {
  readonly threadKey: string;
  readonly streamed: ThreadToolOverrides | undefined;
  readonly overrides: ThreadToolOverrides;
}

interface ThreadMcpSectionProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly draftId?: DraftId | undefined;
}

export function ThreadMcpSection({
  environmentId,
  threadId,
  projectId,
  draftId,
}: ThreadMcpSectionProps) {
  const headingId = useId();
  const listId = `${headingId}-list`;
  const m = useMessages();
  const registry = useContext(RegistryContext);

  const threadKey = `${environmentId}:${threadId}`;
  const ref = scopeThreadRef(environmentId, threadId);
  const detailRef = draftId ? null : ref;

  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const projection = useQuietThreadProjection(detailRef)?.projection ?? null;
  const threadShell = useQuietThreadShell(detailRef);
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const setToolOverrides = useAtomCommand(threadEnvironment.setToolOverrides, {
    reportFailure: false,
  });

  const [expandedThreadKey, setExpandedThreadKey] = useState<string | null>(null);
  const [pendingActions, setPendingActions] = useState<ReadonlyArray<PendingThreadAction>>([]);
  const [acknowledgedState, setAcknowledgedState] = useState<AcknowledgedThreadOverrides | null>(
    null,
  );
  const queueRef = useRef<Promise<void>>(Promise.resolve());
  const acknowledgedRef = useRef<AcknowledgedThreadOverrides | null>(null);
  const nextActionIdRef = useRef(0);

  if (settings === null || Object.keys(settings.mcpServers).length === 0) {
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

  const effectiveOverrides = pendingActions
    .filter((item) => item.threadKey === threadKey)
    .reduce<ThreadToolOverrides | undefined>(
      (current, item) => buildThreadMcpToolOverrides(current, item.action),
      confirmedOverrides,
    );

  const rows = deriveGlobalMcpRows({
    settings,
    projectId,
    threadToolOverrides: effectiveOverrides,
  });
  if (rows.length === 0) return null;

  const enabledCount = rows.filter((row) => row.threadEffectiveEnabled).length;
  const hasAnyThreadOverride = rows.some((row) => row.threadHasOverride);
  const showAll = expandedThreadKey === threadKey;
  const hasOverflow = rows.length > THREAD_MCP_DEFAULT_VISIBLE;
  const visibleRows = showAll ? rows : rows.slice(0, THREAD_MCP_DEFAULT_VISIBLE);
  const hiddenCount = rows.length - visibleRows.length;

  const enqueueAction = (action: ThreadMcpOverrideAction) => {
    if (!editability.editable) return;
    const id = ++nextActionIdRef.current;
    const targetRef = ref;
    const targetKey = threadKey;
    const streamedAtEnqueue = streamedOverrides;
    setPendingActions((current) => [...current, { id, threadKey: targetKey, action }]);

    const clearPending = () => {
      setPendingActions((current) => current.filter((item) => item.id !== id));
    };

    const runAction = async () => {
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

      const nextOverrides = buildThreadMcpToolOverrides(baseOverrides, action);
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

      toastManager.add({
        type: "error",
        title: "无法更新 MCP 工具",
        description: formatEnvironmentQueryError(result.cause, m),
      });
    };

    queueRef.current = queueRef.current.then(runAction).then(clearPending, (error: unknown) => {
      clearPending();
      toastManager.add({
        type: "error",
        title: "无法更新 MCP 工具",
        description: error instanceof Error ? error.message : String(error),
      });
    });
  };

  return (
    <section
      data-thread-mcp-section="true"
      aria-labelledby={headingId}
      className="px-2 pt-2 pb-2.5"
    >
      <div className="mb-1 flex min-h-8 min-w-0 items-center justify-between gap-2 px-2.5">
        <h3
          id={headingId}
          className="flex min-w-0 items-center gap-1.5 text-2xs font-medium text-muted-foreground select-none"
        >
          <span className="truncate">MCP 工具</span>
          <span
            data-thread-mcp-count="true"
            className="shrink-0 tabular-nums text-muted-foreground/80"
          >
            {enabledCount}/{rows.length}
          </span>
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
          ) : hasAnyThreadOverride ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <ThreadDetailsControl
                    part="icon"
                    variant="ghost"
                    size="icon-xs"
                    aria-label="恢复全部为默认"
                    data-thread-mcp-reset-all="true"
                    onClick={() =>
                      enqueueAction({
                        kind: "resetAll",
                        names: rows.map((row) => row.name),
                      })
                    }
                  >
                    <RotateCcwIcon className="size-3.5 text-muted-foreground" aria-hidden />
                  </ThreadDetailsControl>
                }
              />
              <TooltipPopup side="top">恢复全部为默认</TooltipPopup>
            </Tooltip>
          ) : null}
        </div>
      </div>

      {!editability.editable ? (
        <p data-thread-mcp-hint="true" className="mb-1 px-2.5 text-2xs text-muted-foreground">
          {editability.hint}
        </p>
      ) : null}

      <div
        id={listId}
        data-thread-details-mcp-list="true"
        className="flex max-h-56 flex-col overflow-y-auto"
      >
        {visibleRows.map((row) => (
          <div
            key={row.name}
            data-thread-mcp-row={row.name}
            data-thread-mcp-enabled={row.threadEffectiveEnabled ? "true" : "false"}
            data-thread-mcp-overridden={row.threadHasOverride ? "true" : "false"}
            className="group/mcp flex min-h-8 items-center gap-1.5 rounded-lg px-2.5 py-1 transition-colors hover:bg-black/[0.035] dark:hover:bg-white/[0.08]"
          >
            <Tooltip>
              <TooltipTrigger
                delay={250}
                render={
                  <div className="flex min-w-0 flex-1 items-center gap-1">
                    <span
                      className={cn(
                        "min-w-0 truncate text-xs font-medium",
                        row.threadEffectiveEnabled ? "text-foreground/85" : "text-muted-foreground",
                      )}
                    >
                      {row.name}
                    </span>
                    {!row.globalEnabled ? (
                      <Badge variant="outline" size="sm" data-thread-mcp-global-off="true">
                        全局关闭
                      </Badge>
                    ) : null}
                    {row.threadHasOverride ? (
                      <Badge variant="secondary" size="sm" data-thread-mcp-override-badge="true">
                        已覆盖
                      </Badge>
                    ) : null}
                  </div>
                }
              />
              <TooltipPopup side="left">
                <span className="block font-medium">{row.name}</span>
                <span className="block text-muted-foreground">{row.summary}</span>
              </TooltipPopup>
            </Tooltip>
            <div className="flex shrink-0 items-center gap-1">
              {row.threadHasOverride && editability.editable ? (
                <span className="flex opacity-0 transition-opacity group-hover/mcp:opacity-100 group-focus-within/mcp:opacity-100 pointer-coarse:opacity-100 [@media(hover:none)]:opacity-100">
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <ThreadDetailsControl
                          part="icon"
                          variant="ghost"
                          size="icon-xs"
                          aria-label={`恢复 ${row.name} 为继承`}
                          data-thread-mcp-reset={row.name}
                          onClick={() => enqueueAction({ kind: "reset", name: row.name })}
                        >
                          <RotateCcwIcon className="size-3 text-muted-foreground" aria-hidden />
                        </ThreadDetailsControl>
                      }
                    />
                    <TooltipPopup side="top">恢复继承</TooltipPopup>
                  </Tooltip>
                </span>
              ) : null}
              <Switch
                size="sm"
                checked={row.threadEffectiveEnabled}
                disabled={!editability.editable}
                aria-label={`切换 ${row.name}`}
                onCheckedChange={(checked) =>
                  enqueueAction({ kind: "toggle", name: row.name, enabled: checked })
                }
              />
            </div>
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
          className="mt-0.5 active:scale-100"
          onClick={() => setExpandedThreadKey(showAll ? null : threadKey)}
        >
          {showAll ? (
            <ChevronUpIcon className="size-3.5 shrink-0" aria-hidden />
          ) : (
            <ChevronDownIcon className="size-3.5 shrink-0" aria-hidden />
          )}
          <span className="text-xs">{showAll ? "收起" : `展开其余 ${String(hiddenCount)} 项`}</span>
        </ThreadDetailsControl>
      ) : null}
    </section>
  );
}
