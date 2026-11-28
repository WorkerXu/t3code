import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  parseScopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
  scopedThreadKey,
} from "@t3tools/client-runtime/environment";
import { settlePromise, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { canSnooze, threadWokeAt } from "@t3tools/client-runtime/state/thread-settled";
import { threadRuntimeCanArchive } from "@t3tools/client-runtime/state/models";
import {
  AuthOrchestrationOperateScope,
  AuthSourceControlWriteScope,
  EnvironmentAuthorizationError,
  EnvironmentId,
  type ScopedThreadRef,
  ThreadId,
  sessionGrantsScope,
} from "@t3tools/contracts";
import { resolveWorktreeCleanup } from "@t3tools/shared/projectSettings";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-react";
import { useRouter } from "@tanstack/react-router";

import { getFallbackThreadIdAfterDelete, pinOrderKeyBetween } from "../components/Sidebar.logic";
import {
  buildForkCascadeMessage,
  collectForkDescendants,
  type ForkLineageLike,
} from "../custom/fork-visibility/forkTree";
import {
  cascadeAllowsWorktreeRemoval,
  dedupeThreadRefs,
  runCascadeDelete,
  runCascadeUndo,
  threadRefKey,
} from "../custom/fork-visibility/cascade";
import { useComposerDraftStore } from "../composerDraftStore";
import { environmentSession, readEnvironmentScope } from "../state/session";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentServerConfigsAtom } from "../state/server";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import { orchestrationEnvironment } from "../state/orchestration";
import { projectEnvironment } from "../state/projects";
import { threadEnvironment } from "../state/threads";
import { vcsEnvironment } from "../state/vcs";
import { useNewThreadHandler } from "./useHandleNewThread";
import {
  ensureArchivedThreadsLoaded,
  readArchivedThreadSnapshotsForEnvironment,
  refreshArchivedThreadsForEnvironment,
} from "../lib/archivedThreadsState";
import { releaseComposerDraftUploads } from "../lib/composerDraftUploads";
import { announce } from "../lib/announce";
import { m } from "../i18n/messages";
import { readLocalApi } from "../localApi";
import {
  readDelegatedUnderParent,
  readEnvironmentServerConfigLoaded,
  readEnvironmentSupportsAutoSettleOptOut,
  readEnvironmentThreadRefs,
  readProject,
  readThreadShell,
  readThreadShells,
} from "../state/entities";
import { useUiStateStore } from "../uiStateStore";
import { useDiffPanelStore } from "../diffPanelStore";
import { usePreviewMiniPlayerStore } from "../previewMiniPlayerStore";
import { clearThreadPreviewState } from "../previewStateStore";
import { useRightPanelStore } from "../rightPanelStore";
import { useTerminalUiStateStore } from "../terminalUiStateStore";
import { buildThreadRouteParams, resolveThreadRouteRef } from "../threadRoutes";
import { formatWorktreePathForDisplay, getOrphanedWorktreePathForThread } from "../worktreeCleanup";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { useClientSettings } from "./useSettings";
import * as ThreadUndo from "@t3tools/client-runtime/state/thread-undo";
import { showThreadUndoNotice } from "./showThreadUndoNotice";
import { useAtomCommand } from "../state/use-atom-command";
import { threadTriagePermitted, useOrchestrationCommand } from "../state/use-orchestration-command";
import { useAtomQueryRunner } from "../state/use-atom-query-runner";

export class ThreadArchiveBlockedError extends Schema.TaggedError<ThreadArchiveBlockedError>()(
  "ThreadArchiveBlockedError",
  {
    environmentId: EnvironmentId,
    threadId: ThreadId,
  },
) {
  override get message(): string {
    return m(msg("Cannot archive while the provider is active."));
  }
}

export class ThreadSettlementUnsupportedError extends Schema.TaggedError<ThreadSettlementUnsupportedError>()(
  "ThreadSettlementUnsupportedError",
  {
    environmentId: EnvironmentId,
    threadId: ThreadId,
  },
) {
  override get message(): string {
    return m(
      msg(
        "This environment's server does not support settling yet. Update the server to use Settle.",
      ),
    );
  }
}

export class ThreadSnoozeUnsupportedError extends Schema.TaggedError<ThreadSnoozeUnsupportedError>()(
  "ThreadSnoozeUnsupportedError",
  {
    environmentId: EnvironmentId,
    threadId: ThreadId,
  },
) {
  override get message(): string {
    return m(
      msg(
        "This environment's server does not support snoozing yet. Update the server to use Snooze.",
      ),
    );
  }
}

export class ThreadSnoozeBlockedError extends Schema.TaggedError<ThreadSnoozeBlockedError>()(
  "ThreadSnoozeBlockedError",
  {
    environmentId: EnvironmentId,
    threadId: ThreadId,
  },
) {
  override get message(): string {
    return m(
      msg("This thread is waiting on you. Respond to the pending request before snoozing it."),
    );
  }
}

function topOfPinnedRunOrderKey(): string | undefined {
  let firstKey: string | null = null;
  for (const shell of readThreadShells()) {
    if (shell.pinnedAt == null || shell.pinOrderKey == null) continue;
    if (firstKey === null || shell.pinOrderKey < firstKey) firstKey = shell.pinOrderKey;
  }
  return pinOrderKeyBetween(null, firstKey) ?? undefined;
}

export class ThreadAutoSettleOptOutUnsupportedError extends Schema.TaggedError<ThreadAutoSettleOptOutUnsupportedError>()(
  "ThreadAutoSettleOptOutUnsupportedError",
  {
    environmentId: EnvironmentId,
    threadId: ThreadId,
  },
) {
  override get message(): string {
    return m(
      msg(
        "This environment's server does not support turning auto-settle off per thread yet. Update the server to use it.",
      ),
    );
  }
}

export class ThreadPinningUnsupportedError extends Schema.TaggedError<ThreadPinningUnsupportedError>()(
  "ThreadPinningUnsupportedError",
  {
    environmentId: EnvironmentId,
    threadId: ThreadId,
  },
) {
  override get message(): string {
    return m(
      msg("This environment's server does not support pinning yet. Update the server to use Pin."),
    );
  }
}

export class ThreadPinReorderUnsupportedError extends Schema.TaggedError<ThreadPinReorderUnsupportedError>()(
  "ThreadPinReorderUnsupportedError",
  {
    environmentId: EnvironmentId,
    threadId: ThreadId,
  },
) {
  override get message(): string {
    return m(
      msg(
        "This environment's server does not support reordering pinned threads yet. Update the server to reorder pins.",
      ),
    );
  }
}

export class ThreadActiveReorderUnsupportedError extends Schema.TaggedError<ThreadActiveReorderUnsupportedError>()(
  "ThreadActiveReorderUnsupportedError",
  {
    environmentId: EnvironmentId,
    threadId: ThreadId,
  },
) {
  override get message(): string {
    return m(msg("Update this environment's server to reorder active threads."));
  }
}

export class ThreadFamilyUnavailableError extends Schema.TaggedError<ThreadFamilyUnavailableError>()(
  "ThreadFamilyUnavailableError",
  {
    environmentId: EnvironmentId,
    threadId: ThreadId,
  },
) {
  override get message(): string {
    return "无法读取完整的 fork 家族。为避免误删或误归档，操作已取消，请稍后重试。";
  }
}

export class ThreadCascadeArchiveBlockedError extends Schema.TaggedError<ThreadCascadeArchiveBlockedError>()(
  "ThreadCascadeArchiveBlockedError",
  {
    environmentId: EnvironmentId,
    threadId: ThreadId,
    blockedTitles: Schema.Array(Schema.String),
  },
) {
  override get message(): string {
    return `有 fork 对话仍在运行，无法安全归档：${this.blockedTitles.join("、")}`;
  }
}

export class ThreadCascadeDeletePartialError extends Schema.TaggedError<ThreadCascadeDeletePartialError>()(
  "ThreadCascadeDeletePartialError",
  {
    environmentId: EnvironmentId,
    threadId: ThreadId,
    deletedCount: Schema.Number,
    failedTitles: Schema.Array(Schema.String),
  },
) {
  override get message(): string {
    return `已删除 ${String(this.deletedCount)} 个对话，但有 ${String(this.failedTitles.length)} 个 fork 删除失败（${this.failedTitles.join("、")}）；共享工作区没有被强制清理。`;
  }
}

export class ThreadCascadeUndoError extends Schema.TaggedError<ThreadCascadeUndoError>()(
  "ThreadCascadeUndoError",
  {
    environmentId: EnvironmentId,
    threadId: ThreadId,
    failedTitles: Schema.Array(Schema.String),
  },
) {
  override get message(): string {
    return `部分对话没能恢复：${this.failedTitles.join("、")}`;
  }
}

async function requestThreadUnpinConfirmation(input: {
  enabled: boolean;
  title: string | null;
  confirm: ((message: string) => Promise<boolean>) | null;
}) {
  const { confirm } = input;
  if (!input.enabled || confirm === null) {
    return AsyncResult.success(true);
  }

  return settlePromise(() =>
    confirm(
      [
        input.title === null
          ? m(msg('Unpin thread "this thread"?'))
          : m(msg('Unpin thread "{title}"?', { title: input.title })),
        m(msg("This will move the thread out of your pinned section.")),
      ].join("\n"),
    ),
  );
}

export async function navigateAfterThreadDeletion(navigate: () => Promise<void>) {
  const result = await settlePromise(navigate);
  if (result._tag === "Failure") {
    const error = squashAtomCommandFailure(result);
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: m(msg("Thread deleted, but navigation failed")),
        description: thrownErrorMessage(error, m) ?? m(msg("An error occurred.")),
      }),
    );
  }
}

function useMarkThreadUnread() {
  const markThreadUnreadMutation = useAtomCommand(threadEnvironment.markUnread, {
    reportFailure: false,
  });
  const markThreadUnreadLocal = useUiStateStore((state) => state.markThreadUnread);
  return (target: ScopedThreadRef) => {
    if (readEnvironmentServerConfigLoaded(target.environmentId)) {
      void markThreadUnreadMutation({
        environmentId: target.environmentId,
        input: { threadId: target.threadId },
      });
      return;
    }
    const thread = readThreadShell(target);
    markThreadUnreadLocal(scopedThreadKey(target), thread?.latestRun?.completedAt);
  };
}

export function useAcknowledgeThreadWoke() {
  const visitThreadMutation = useAtomCommand(threadEnvironment.visit, { reportFailure: false });
  const markThreadVisited = useUiStateStore((state) => state.markThreadVisited);
  return (target: ScopedThreadRef, wokeAt: string) => {
    if (readEnvironmentServerConfigLoaded(target.environmentId)) {
      void visitThreadMutation({
        environmentId: target.environmentId,
        input: { threadId: target.threadId, visitedAt: wokeAt },
      });
      return;
    }
    markThreadVisited(scopedThreadKey(target), wokeAt);
  };
}

// These Undos restore a thread's place in the list, which archiving or deleting it ends.
const LIST_PLACEMENT_UNDO_KINDS = ["settle", "snooze", "pin"];

function expireThreadUndos(target: ScopedThreadRef, kinds: readonly string[]) {
  for (const kind of kinds) ThreadUndo.invalidate(kind, scopedThreadKey(target));
}

function clearDeletedThreadPanelState(ref: ScopedThreadRef) {
  clearThreadPreviewState(ref);
  useRightPanelStore.getState().removeThread(ref);
  useDiffPanelStore.getState().removeThread(ref);
  usePreviewMiniPlayerStore.getState().removeThread(ref);
}

/** A No project thread that already has its own folder, on a server that can promote it. */
export function canTurnThreadIntoProject(threadRef: ScopedThreadRef): boolean {
  const thread = readThreadShell(threadRef);
  const config = appAtomRegistry.get(environmentServerConfigsAtom).get(threadRef.environmentId);
  if (!thread?.worktreePath || config?.environment.capabilities.threadProjectFromScratch !== true) {
    return false;
  }
  const project = readProject({
    environmentId: threadRef.environmentId,
    projectId: thread.projectId,
  });
  return project !== null && isScratchProject(project, config.scratchWorkspaceRoot);
}

function threadOperationFailure(target: ScopedThreadRef) {
  return readEnvironmentScope(target.environmentId, AuthOrchestrationOperateScope)
    ? null
    : AsyncResult.failure(
        Cause.fail(
          new EnvironmentAuthorizationError({
            message: m(msg("This connection cannot change threads.")),
            requiredScope: AuthOrchestrationOperateScope,
          }),
        ),
      );
}

type ShellThread = ReturnType<typeof readThreadShells>[number];

interface CascadeForkRow {
  readonly environmentId: EnvironmentId;
  readonly id: ThreadId;
  readonly title: string;
  readonly archivedAt: string | null;
  readonly lineage: ForkLineageLike;
  readonly canArchive: boolean;
}

/** Family rows carry run status rather than the shell's runtime summary. */
function familyRowCanArchive(row: {
  readonly status?: string | undefined;
  readonly activeRunId?: string | null | undefined;
}): boolean {
  if (row.status === "queued") return row.activeRunId == null;
  return row.status !== "preparing" && row.status !== "starting" && row.status !== "running";
}

function cascadeRowForShell(shell: ShellThread): CascadeForkRow {
  return {
    environmentId: shell.environmentId,
    id: shell.id,
    title: shell.title,
    archivedAt: shell.archivedAt ?? null,
    lineage: shell.lineage,
    canArchive: threadRuntimeCanArchive(shell.runtime),
  };
}

function worktreePathComparisonKey(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? "";
  return trimmed.length === 0 ? null : normalizeProjectPathForComparison(trimmed);
}

export function useThreadActions() {
  const archiveThreadMutation = useOrchestrationCommand(threadEnvironment.archive, {
    reportFailure: false,
  });
  const unarchiveThreadMutation = useOrchestrationCommand(threadEnvironment.unarchive, {
    reportFailure: false,
  });
  const deleteThreadMutation = useOrchestrationCommand(threadEnvironment.delete, {
    reportFailure: false,
  });
  const settleThreadMutation = useOrchestrationCommand(
    threadEnvironment.settle,
    { reportFailure: false },
    threadTriagePermitted,
  );
  const unsettleThreadMutation = useOrchestrationCommand(
    threadEnvironment.unsettle,
    { reportFailure: false },
    threadTriagePermitted,
  );
  const pinThreadMutation = useOrchestrationCommand(threadEnvironment.pin, {
    reportFailure: false,
  });
  const unpinThreadMutation = useOrchestrationCommand(threadEnvironment.unpin, {
    reportFailure: false,
  });
  const setThreadAutoSettleMutation = useOrchestrationCommand(threadEnvironment.setAutoSettle, {
    reportFailure: false,
  });
  const reorderPinnedThreadMutation = useOrchestrationCommand(threadEnvironment.reorderPin, {
    reportFailure: false,
  });
  const reorderActiveThreadMutation = useOrchestrationCommand(threadEnvironment.reorderActive, {
    reportFailure: false,
  });
  const snoozeThreadMutation = useOrchestrationCommand(
    threadEnvironment.snooze,
    { reportFailure: false },
    threadTriagePermitted,
  );
  const unsnoozeThreadMutation = useOrchestrationCommand(
    threadEnvironment.unsnooze,
    { reportFailure: false },
    threadTriagePermitted,
  );
  const markThreadUnread = useMarkThreadUnread();
  const createProjectFromThread = useAtomCommand(projectEnvironment.createFromThread, {
    reportFailure: false,
  });
  const stopThreadSession = useOrchestrationCommand(threadEnvironment.stopSession);
  const removeWorktree = useAtomCommand(vcsEnvironment.removeWorktree, {
    reportFailure: false,
  });
  const loadSessionState = useAtomQueryRunner(environmentSession.sessionStateAtom, {
    reportFailure: false,
  });
  const loadWorktreeThreadIds = useAtomQueryRunner(orchestrationEnvironment.worktreeThreadIds, {
    reportFailure: false,
    refresh: true,
  });
  const loadThreadFamily = useAtomQueryRunner(orchestrationEnvironment.threadFamily, {
    reportFailure: false,
    refresh: true,
  });
  const refreshVcsStatus = useAtomCommand(vcsEnvironment.refreshStatus, {
    reportFailure: false,
  });
  const sidebarThreadSortOrder = useClientSettings((settings) => settings.sidebarThreadSortOrder);
  const confirmThreadDelete = useClientSettings((settings) => settings.confirmThreadDelete);
  const confirmThreadArchive = useClientSettings((settings) => settings.confirmThreadArchive);
  const confirmThreadUnpin = useClientSettings((settings) => settings.confirmThreadUnpin);
  const clearComposerDraftForThread = useComposerDraftStore((store) => store.clearDraftThread);
  const clearProjectDraftThreadById = useComposerDraftStore(
    (store) => store.clearProjectDraftThreadById,
  );
  const clearTerminalUiState = useTerminalUiStateStore((state) => state.clearTerminalUiState);
  const markThreadVisited = useUiStateStore((state) => state.markThreadVisited);
  const router = useRouter();
  const handleNewThread = useNewThreadHandler();

  const resolveThreadTarget = (target: ScopedThreadRef) => {
    const thread = readThreadShell(target);
    if (!thread) {
      return null;
    }
    return {
      thread,
      threadRef: target,
    };
  };
  const getCurrentRouteThreadRef = () => {
    const currentRouteParams = router.state.matches[router.state.matches.length - 1]?.params ?? {};
    return resolveThreadRouteRef(currentRouteParams);
  };

  const unarchiveThread = async (target: ScopedThreadRef, opts: { navigate?: boolean } = {}) => {
    ThreadUndo.invalidate("archive", scopedThreadKey(target));
    const result = await unarchiveThreadMutation({
      environmentId: target.environmentId,
      input: { threadId: target.threadId },
    });
    if (result._tag === "Failure") {
      return result;
    }
    refreshArchivedThreadsForEnvironment(target.environmentId);
    if (opts.navigate) {
      return settlePromise(() =>
        router.navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(target),
        }),
      );
    }
    return result;
  };

  /**
   * Loads the authoritative family when the server supports it, then merges the
   * rows we already hold. A failed family read fails the action closed: the UI
   * must not promise a full cascade it could not see.
   */
  const loadCascadeRows = async (
    threadRef: ScopedThreadRef,
  ): Promise<
    | { readonly ok: true; readonly rows: ReadonlyArray<CascadeForkRow> }
    | { readonly ok: false; readonly error: ThreadFamilyUnavailableError }
  > => {
    const environmentId = threadRef.environmentId;
    const rows = new Map<string, CascadeForkRow>();
    for (const shell of readThreadShells()) {
      if (shell.environmentId !== environmentId) continue;
      rows.set(threadRefKey({ environmentId, threadId: shell.id }), cascadeRowForShell(shell));
    }
    // `threadFamily` only carries active threads. An archived middle fork can
    // still have a live child, so the loaded archive page bridges that link.
    // A cold cache must be fetched first, or an archived parent stays invisible
    // and its live grandchild would be orphaned by a cascade.
    if (readArchivedThreadSnapshotsForEnvironment(environmentId) === null) {
      const loaded = await ensureArchivedThreadsLoaded(environmentId);
      if (!loaded || readArchivedThreadSnapshotsForEnvironment(environmentId) === null) {
        return {
          ok: false,
          error: new ThreadFamilyUnavailableError({
            environmentId,
            threadId: threadRef.threadId,
          }),
        };
      }
    }
    const archived = readArchivedThreadSnapshotsForEnvironment(environmentId);
    for (const thread of archived?.snapshot.threads ?? []) {
      const key = threadRefKey({ environmentId, threadId: thread.id });
      if (rows.has(key)) continue;
      rows.set(key, {
        environmentId,
        id: thread.id,
        title: thread.title,
        archivedAt: typeof thread.archivedAt === "string" ? thread.archivedAt : null,
        lineage: thread.lineage,
        canArchive: false,
      });
    }
    const environmentConfig = appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId);
    if (environmentConfig?.shellThreadFamilies === true) {
      const family = await loadThreadFamily({
        environmentId,
        input: { threadId: threadRef.threadId },
      });
      if (family._tag !== "Success") {
        return {
          ok: false,
          error: new ThreadFamilyUnavailableError({
            environmentId,
            threadId: threadRef.threadId,
          }),
        };
      }
      for (const row of family.value.threads) {
        const key = threadRefKey({ environmentId, threadId: row.id });
        // The family RPC is authoritative for runtime and archive state; a
        // stale local shell must not keep a now-running fork looking idle.
        const known = rows.get(key);
        rows.set(key, {
          environmentId,
          id: row.id,
          title: row.title ?? known?.title ?? "",
          archivedAt: typeof row.archivedAt === "string" ? row.archivedAt : null,
          lineage: row.lineage,
          canArchive: familyRowCanArchive(row),
        });
      }
    }
    return { ok: true, rows: [...rows.values()] };
  };

  const loadForkCascade = async (
    threadRef: ScopedThreadRef,
    action: "archive" | "delete",
  ): Promise<
    | {
        readonly ok: true;
        readonly rows: ReadonlyArray<CascadeForkRow>;
        readonly forks: ReadonlyArray<CascadeForkRow>;
        readonly blocked: ReadonlyArray<CascadeForkRow>;
      }
    | { readonly ok: false; readonly error: ThreadFamilyUnavailableError }
  > => {
    const rows = await loadCascadeRows(threadRef);
    if (!rows.ok) return rows;
    const forks = collectForkDescendants(rows.rows, threadRef, { action });
    return {
      ok: true,
      rows: rows.rows,
      forks,
      blocked: action === "archive" ? forks.filter((fork) => !fork.canArchive) : [],
    };
  };

  const confirmForkCascade = async (
    action: "archive" | "delete",
    title: string | null,
    forks: ReadonlyArray<{ readonly title?: string | undefined }>,
  ): Promise<boolean> => {
    const api = readLocalApi();
    if (api == null) return true;
    const options = action === "delete" ? { variant: "destructive" as const } : {};
    const confirmed = await settlePromise(() =>
      api.dialogs.confirm(buildForkCascadeMessage({ action, title, forks }), options),
    );
    return confirmed._tag === "Success" && confirmed.value;
  };

  const archiveThread = async (
    target: ScopedThreadRef,
    opts: { onArchived?: () => void; skipConfirmation?: boolean } = {},
  ) => {
    const resolved = resolveThreadTarget(target);
    if (!resolved) return AsyncResult.success(undefined);
    const { thread, threadRef } = resolved;
    const requestingRouteHref = router.state.location.href;
    const currentRouteThreadRef = getCurrentRouteThreadRef();
    const shouldNavigateToDraft =
      currentRouteThreadRef?.threadId === threadRef.threadId &&
      currentRouteThreadRef.environmentId === threadRef.environmentId;
    if (!threadRuntimeCanArchive(thread.runtime)) {
      return AsyncResult.failure(
        Cause.fail(
          new ThreadArchiveBlockedError({
            environmentId: threadRef.environmentId,
            threadId: threadRef.threadId,
          }),
        ),
      );
    }

    const cascade = await loadForkCascade(threadRef, "archive");
    if (!cascade.ok) return AsyncResult.failure(Cause.fail(cascade.error));
    // The root's runtime comes from the same authoritative merge as its forks:
    // a stale idle shell must not archive a thread the family reports running,
    // even when there are no forks and the confirmation is off.
    const rootRow = cascade.rows.find((row) => row.id === threadRef.threadId);
    if (rootRow !== undefined && !rootRow.canArchive) {
      return AsyncResult.failure(
        Cause.fail(
          new ThreadArchiveBlockedError({
            environmentId: threadRef.environmentId,
            threadId: threadRef.threadId,
          }),
        ),
      );
    }
    const forks = cascade.forks;
    if (cascade.blocked.length > 0) {
      return AsyncResult.failure(
        Cause.fail(
          new ThreadCascadeArchiveBlockedError({
            environmentId: threadRef.environmentId,
            threadId: threadRef.threadId,
            blockedTitles: cascade.blocked.map((fork) => fork.title.trim() || "未命名对话"),
          }),
        ),
      );
    }
    let waitedForConfirmation = false;
    if (opts.skipConfirmation !== true) {
      if (forks.length > 0) {
        waitedForConfirmation = true;
        const confirmed = await confirmForkCascade("archive", thread.title, forks);
        if (!confirmed) return AsyncResult.success(undefined);
      } else if (confirmThreadArchive) {
        const api = readLocalApi();
        if (api != null) {
          waitedForConfirmation = true;
          const confirmed = await settlePromise(() =>
            api.dialogs.confirm(m(msg('Archive thread "{title}"?', { title: thread.title }))),
          );
          if (confirmed._tag === "Failure") return confirmed;
          if (!confirmed.value) return AsyncResult.success(undefined);
        }
      }
    }
    // A fork may have started running while the dialog was open. Re-read the
    // family before the first write and block instead of archiving live work.
    if (waitedForConfirmation) {
      const refreshed = await loadCascadeRows(threadRef);
      if (!refreshed.ok) return AsyncResult.failure(Cause.fail(refreshed.error));
      const rowsById = new Map(refreshed.rows.map((row) => [row.id, row]));
      const currentTarget = rowsById.get(threadRef.threadId);
      if (currentTarget !== undefined && !currentTarget.canArchive) {
        return AsyncResult.failure(
          Cause.fail(
            new ThreadArchiveBlockedError({
              environmentId: threadRef.environmentId,
              threadId: threadRef.threadId,
            }),
          ),
        );
      }
      const blockedNow = forks.filter((fork) => rowsById.get(fork.id)?.canArchive === false);
      if (blockedNow.length > 0) {
        return AsyncResult.failure(
          Cause.fail(
            new ThreadCascadeArchiveBlockedError({
              environmentId: threadRef.environmentId,
              threadId: threadRef.threadId,
              blockedTitles: blockedNow.map((fork) => fork.title.trim() || "未命名对话"),
            }),
          ),
        );
      }
    }

    const action = ThreadUndo.begin("archive", scopedThreadKey(threadRef));
    const archiveResult = await archiveThreadMutation({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId },
    });
    if (archiveResult._tag === "Failure") {
      action.finish();
      return archiveResult;
    }
    expireThreadUndos(threadRef, LIST_PLACEMENT_UNDO_KINDS);
    const wokeAt = threadWokeAt(thread, { now: new Date().toISOString() });
    if (wokeAt !== null) {
      markThreadVisited(scopedThreadKey(threadRef), wokeAt);
    }
    const archivedForks: ScopedThreadRef[] = [];
    const failedForks: CascadeForkRow[] = [];
    for (const fork of forks) {
      const forkRef = scopeThreadRef(fork.environmentId, fork.id);
      const forkResult = await archiveThreadMutation({
        environmentId: forkRef.environmentId,
        input: { threadId: forkRef.threadId },
      });
      if (forkResult._tag === "Success") {
        archivedForks.push(forkRef);
        expireThreadUndos(forkRef, LIST_PLACEMENT_UNDO_KINDS);
      } else {
        failedForks.push(fork);
      }
    }
    if (failedForks.length > 0) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(msg("Some forks could not be archived")),
          description: m(
            msg("These threads are still listed: {titles}", {
              titles: failedForks
                .map((fork) => fork.title.trim() || m(msg("Untitled thread")))
                .join(", "),
            }),
          ),
        }),
      );
    }
    refreshArchivedThreadsForEnvironment(threadRef.environmentId);
    opts.onArchived?.();
    const forkTitles = new Map(
      forks.map((fork) => [
        threadRefKey({ environmentId: fork.environmentId, threadId: fork.id }),
        fork.title,
      ]),
    );
    showThreadUndoNotice({
      action: "Archived",
      claim: action,
      undo: async () => {
        const outcome = await runCascadeUndo({
          refs: [threadRef, ...archivedForks],
          unarchiveOne: async (ref) => {
            const result = await unarchiveThread(ref, {
              navigate: ref.threadId === threadRef.threadId && shouldNavigateToDraft,
            });
            return result._tag === "Success" ? "success" : "failure";
          },
        });
        if (outcome.failed.length > 0) {
          return AsyncResult.failure(
            Cause.fail(
              new ThreadCascadeUndoError({
                environmentId: threadRef.environmentId,
                threadId: threadRef.threadId,
                failedTitles: outcome.failed.map((ref) =>
                  ref.threadId === threadRef.threadId
                    ? thread.title.trim() || "未命名对话"
                    : forkTitles.get(threadRefKey(ref))?.trim() || "未命名对话",
                ),
              }),
            ),
          );
        }
        return AsyncResult.success(undefined);
      },
      failureTitle: m(msg("Failed to undo archive")),
    });

    if (shouldNavigateToDraft && router.state.location.href === requestingRouteHref) {
      const navigationResult = await settlePromise(() =>
        handleNewThread(scopeProjectRef(thread.environmentId, thread.projectId)),
      );
      if (navigationResult._tag === "Failure") {
        return navigationResult;
      }
      return archiveResult;
    }

    return archiveResult;
  };

  const deleteThread = async (
    target: ScopedThreadRef,
    opts: {
      deletedThreadKeys?: ReadonlySet<string>;
      /** Exact forks the user already confirmed; nothing else may be deleted. */
      confirmedForkIds?: ReadonlySet<string>;
      skipForkConfirmation?: boolean;
      /** Lets a bulk batch record the forks one root already removed. */
      onDeletedThreadIds?: (threadIds: ReadonlySet<ThreadId>) => void;
    } = {},
  ) => {
    const permissionFailure = threadOperationFailure(target);
    if (permissionFailure) return permissionFailure;
    if (opts.deletedThreadKeys?.has(scopedThreadKey(target)) === true) {
      return AsyncResult.success(undefined);
    }
    const routeThreadRefAtStart = getCurrentRouteThreadRef();
    // The family is authoritative for forks the list has not loaded. Without
    // it we cannot promise a complete cascade, so the action stops here.
    const cascadeRows = await loadCascadeRows(target);
    if (!cascadeRows.ok) return AsyncResult.failure(Cause.fail(cascadeRows.error));
    const resolved = resolveThreadTarget(target);
    const threadRef = resolved?.threadRef ?? target;
    const thread = resolved?.thread ?? null;
    const forkTitles = new Map(
      cascadeRows.rows.map((row) => [
        threadRefKey({ environmentId: row.environmentId, threadId: row.id }),
        row.title,
      ]),
    );
    const deletedIds =
      opts.deletedThreadKeys && opts.deletedThreadKeys.size > 0
        ? new Set<ThreadId>(
            [...opts.deletedThreadKeys].flatMap((threadKey) => {
              const ref = parseScopedThreadKey(threadKey);
              return ref && ref.environmentId === threadRef.environmentId ? [ref.threadId] : [];
            }),
          )
        : undefined;
    // Freeze the confirmed list here. A fork that appears between the dialog
    // and the deletes is not part of the operation and must survive.
    // An explicitly empty set means "the user confirmed no forks", which is not
    // the same as "no list was passed".
    const forks =
      opts.confirmedForkIds !== undefined
        ? dedupeThreadRefs(
            [...opts.confirmedForkIds].flatMap((threadKey) => {
              const ref = parseScopedThreadKey(threadKey);
              return ref && ref.environmentId === target.environmentId
                ? [scopeThreadRef(ref.environmentId, ref.threadId)]
                : [];
            }),
          ).filter((ref) => ref.threadId !== target.threadId)
        : collectForkDescendants(cascadeRows.rows, target, { action: "delete" }).map((fork) =>
            scopeThreadRef(fork.environmentId, fork.id),
          );
    const pendingForks = forks.filter((ref) => deletedIds?.has(ref.threadId) !== true);
    if (pendingForks.length > 0 && opts.skipForkConfirmation !== true) {
      const confirmed = await confirmForkCascade(
        "delete",
        thread?.title ?? null,
        forks.map((ref) => ({ title: forkTitles.get(threadRefKey(ref)) })),
      );
      if (!confirmed) return AsyncResult.success(undefined);
    }
    const threads = readEnvironmentThreadRefs(threadRef.environmentId).flatMap((ref) => {
      const shell = readThreadShell(ref);
      return shell === null ? [] : [shell];
    });
    const threadProject =
      thread === null
        ? null
        : readProject({
            environmentId: threadRef.environmentId,
            projectId: thread.projectId,
          });
    // Deleting a thread also deletes its side chats, which share its worktree.
    const sideChatIds = cascadeRows.rows
      .filter(
        (row) => row.lineage.sideChat === true && row.lineage.parentThreadId === threadRef.threadId,
      )
      .map((row) => row.id);
    const environmentConfig = appAtomRegistry
      .get(environmentServerConfigsAtom)
      .get(threadRef.environmentId);

    if (thread !== null && thread.runtime !== null) {
      await stopThreadSession({
        environmentId: threadRef.environmentId,
        input: { threadId: threadRef.threadId },
      });
    }

    const deletedThreadIds = new Set<ThreadId>([
      ...(deletedIds ?? []),
      ...pendingForks.map((fork) => fork.threadId),
      ...sideChatIds,
    ]);
    const shouldNavigateToFallback =
      routeThreadRefAtStart?.threadId === threadRef.threadId &&
      routeThreadRefAtStart.environmentId === threadRef.environmentId;
    const fallbackThreadId = getFallbackThreadIdAfterDelete({
      threads,
      deletedThreadId: threadRef.threadId,
      deletedThreadIds,
      sortOrder: sidebarThreadSortOrder,
      now: new Date().toISOString(),
      delegatedUnderParent: readDelegatedUnderParent(),
    });
    let navigatedDuringDelete = false;
    // The missing-thread redirect and the index draft replace this entry; any other history
    // action while the delete is pending is the user's own choice, which must win.
    const stopWatchingHistory = router.history.subscribe(({ action }) => {
      if (action.type !== "REPLACE") navigatedDuringDelete = true;
    });
    let parentMutationResult: Awaited<ReturnType<typeof deleteThreadMutation>> | null = null;
    let watchingHistory = true;
    const cascadeDelete = await runCascadeDelete({
      parent: scopeThreadRef(threadRef.environmentId, threadRef.threadId),
      confirmedForks: pendingForks,
      deleteOne: async (ref) => {
        const result = await deleteThreadMutation({
          environmentId: ref.environmentId,
          input: { threadId: ref.threadId },
        });
        if (ref.threadId === threadRef.threadId) {
          parentMutationResult = result;
          watchingHistory = false;
          stopWatchingHistory();
        }
        return result._tag === "Success" ? "success" : "failure";
      },
    });
    if (watchingHistory) stopWatchingHistory();
    if (!cascadeDelete.parentDeleted) {
      return parentMutationResult ?? AsyncResult.success(undefined);
    }
    opts.onDeletedThreadIds?.(
      new Set<ThreadId>([
        threadRef.threadId,
        ...cascadeDelete.deletedForks.map((fork) => fork.threadId),
        ...sideChatIds,
      ]),
    );
    expireThreadUndos(threadRef, [...LIST_PLACEMENT_UNDO_KINDS, "archive"]);
    refreshArchivedThreadsForEnvironment(threadRef.environmentId);
    releaseComposerDraftUploads(threadRef);
    clearComposerDraftForThread(threadRef);
    // The server deletes the thread's side chats with it.
    for (const sideChatId of sideChatIds) {
      const sideChatRef = scopeThreadRef(threadRef.environmentId, sideChatId);
      releaseComposerDraftUploads(sideChatRef);
      clearComposerDraftForThread(sideChatRef);
    }
    if (thread !== null) {
      clearProjectDraftThreadById(
        scopeProjectRef(threadRef.environmentId, thread.projectId),
        threadRef,
      );
    }
    clearTerminalUiState(threadRef);
    clearDeletedThreadPanelState(threadRef);
    for (const forkRef of cascadeDelete.deletedForks) {
      expireThreadUndos(forkRef, [...LIST_PLACEMENT_UNDO_KINDS, "archive"]);
      releaseComposerDraftUploads(forkRef);
      clearComposerDraftForThread(forkRef);
      clearTerminalUiState(forkRef);
      clearDeletedThreadPanelState(forkRef);
    }

    if (shouldNavigateToFallback && !navigatedDuringDelete) {
      const fallbackThread = fallbackThreadId
        ? readThreadShell(scopeThreadRef(threadRef.environmentId, fallbackThreadId))
        : null;
      await navigateAfterThreadDeletion(() =>
        fallbackThread
          ? router.navigate({
              to: "/$environmentId/$threadId",
              params: buildThreadRouteParams(
                scopeThreadRef(fallbackThread.environmentId, fallbackThread.id),
              ),
              replace: true,
            })
          : router.navigate({ to: "/", replace: true }),
      );
    }

    // A fork that failed to delete still occupies the worktree, so nothing is
    // force-removed. The partial failure is reported instead of hidden.
    if (cascadeDelete.failedForks.length > 0) {
      return AsyncResult.failure(
        Cause.fail(
          new ThreadCascadeDeletePartialError({
            environmentId: threadRef.environmentId,
            threadId: threadRef.threadId,
            deletedCount: 1 + cascadeDelete.deletedForks.length,
            failedTitles: cascadeDelete.failedForks.map(
              (ref) => forkTitles.get(threadRefKey(ref))?.trim() || "未命名对话",
            ),
          }),
        ),
      );
    }

    // Worktree removal is decided from the state *after* every deletion, never
    // from the pre-delete list. Bulk deletes leave this to a later pass.
    if (
      !cascadeAllowsWorktreeRemoval(cascadeDelete) ||
      thread === null ||
      threadProject === null ||
      deletedThreadIds.size > 1
    ) {
      return parentMutationResult ?? AsyncResult.success(undefined);
    }
    const removedIds = new Set<ThreadId>([
      threadRef.threadId,
      ...sideChatIds,
      ...cascadeDelete.deletedForks.map((ref) => ref.threadId),
    ]);
    const survivingThreads = readThreadShells()
      .filter(
        (shell) => shell.environmentId === threadRef.environmentId && !removedIds.has(shell.id),
      )
      .map((shell) => ({ id: shell.id, worktreePath: shell.worktreePath }));
    let orphanedWorktreePath = getOrphanedWorktreePathForThread(
      [...survivingThreads, { id: thread.id, worktreePath: thread.worktreePath }],
      threadRef.threadId,
    );
    // A shell that leaves idle subagent children out cannot prove nobody else uses the worktree,
    // so the server's list decides. A failed read keeps the worktree.
    if (orphanedWorktreePath !== null && environmentConfig?.shellThreadFamilies === true) {
      const occupants = await loadWorktreeThreadIds({
        environmentId: threadRef.environmentId,
        input: { worktreePath: orphanedWorktreePath },
      });
      if (
        occupants._tag !== "Success" ||
        occupants.value.threadIds.some((threadId) => !removedIds.has(threadId))
      ) {
        orphanedWorktreePath = null;
      }
    }
    if (orphanedWorktreePath === null) {
      return parentMutationResult ?? AsyncResult.success(undefined);
    }
    const displayWorktreePath = formatWorktreePathForDisplay(orphanedWorktreePath);
    const localApi = readLocalApi();
    if (
      localApi == null ||
      isScratchProject(threadProject, environmentConfig?.scratchWorkspaceRoot)
    ) {
      return parentMutationResult ?? AsyncResult.success(undefined);
    }
    const sessionResult = await loadSessionState(threadRef.environmentId);
    const worktreePermissionFailure = threadOperationFailure(threadRef);
    if (worktreePermissionFailure) return worktreePermissionFailure;
    const canDeleteWorktree =
      sessionResult._tag === "Success" &&
      sessionGrantsScope(sessionResult.value, AuthSourceControlWriteScope);
    if (!canDeleteWorktree) {
      return parentMutationResult ?? AsyncResult.success(undefined);
    }
    const environmentSettings = environmentConfig?.settings;
    const automaticWorktreeCleanup = environmentSettings
      ? resolveWorktreeCleanup(environmentSettings, thread.projectId).worktreeOnDelete
      : false;
    let shouldDeleteWorktree = automaticWorktreeCleanup;
    if (!automaticWorktreeCleanup) {
      const confirmationResult = await settlePromise(() =>
        localApi.dialogs.confirm(
          [
            m(msg("This thread is the only one linked to this worktree:")),
            displayWorktreePath,
            "",
            m(msg("Delete the worktree too?")),
          ].join("\n"),
          { variant: "destructive" },
        ),
      );
      if (confirmationResult._tag === "Failure") {
        return confirmationResult;
      }
      shouldDeleteWorktree = confirmationResult.value;
    }
    if (!shouldDeleteWorktree) {
      return parentMutationResult ?? AsyncResult.success(undefined);
    }
    // The dialog can stay open while another thread attaches to this worktree,
    // so prove it is still empty immediately before a force removal.
    const lateShells = readEnvironmentThreadRefs(threadRef.environmentId).flatMap((ref) => {
      const shell = readThreadShell(ref);
      return shell === null ? [] : [shell];
    });
    const orphanedWorktreeKey = worktreePathComparisonKey(orphanedWorktreePath);
    if (
      lateShells.some(
        (shell) =>
          worktreePathComparisonKey(shell.worktreePath) === orphanedWorktreeKey &&
          !removedIds.has(shell.id),
      )
    ) {
      return parentMutationResult ?? AsyncResult.success(undefined);
    }
    if (environmentConfig?.shellThreadFamilies === true) {
      const occupants = await loadWorktreeThreadIds({
        environmentId: threadRef.environmentId,
        input: { worktreePath: orphanedWorktreePath },
      });
      if (
        occupants._tag !== "Success" ||
        occupants.value.threadIds.some((threadId) => !removedIds.has(threadId))
      ) {
        return parentMutationResult ?? AsyncResult.success(undefined);
      }
    }

    const removeResult = readEnvironmentScope(threadRef.environmentId, AuthSourceControlWriteScope)
      ? await removeWorktree({
          environmentId: threadRef.environmentId,
          input: {
            cwd: threadProject.workspaceRoot,
            path: orphanedWorktreePath,
            force: true,
          },
        })
      : AsyncResult.failure(
          Cause.fail(
            new EnvironmentAuthorizationError({
              message: m(msg("This connection can no longer remove worktrees.")),
              requiredScope: AuthSourceControlWriteScope,
            }),
          ),
        );
    const refreshResult =
      removeResult._tag === "Success"
        ? await refreshVcsStatus({
            environmentId: threadRef.environmentId,
            input: { cwd: threadProject.workspaceRoot },
          })
        : null;
    const cleanupFailure =
      removeResult._tag === "Failure"
        ? removeResult
        : refreshResult?._tag === "Failure"
          ? refreshResult
          : null;
    if (cleanupFailure) {
      const removalFailed = removeResult._tag === "Failure";
      const error = squashAtomCommandFailure(cleanupFailure);
      const message = thrownErrorMessage(error, m) ?? m(msg("An error occurred."));
      console.error("Worktree cleanup failed after thread deletion", {
        threadId: threadRef.threadId,
        projectCwd: threadProject.workspaceRoot,
        worktreePath: orphanedWorktreePath,
        error,
      });
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: removalFailed
            ? m(msg("Failed to delete worktree"))
            : m(msg("Worktree deleted, but Git status refresh failed")),
          description: removalFailed
            ? m(
                msg("Could not remove {path}. {message}", {
                  path: displayWorktreePath ?? orphanedWorktreePath,
                  message,
                }),
              )
            : message,
        }),
      );
      // Cleanup has its own toast; reporting its failure would falsely imply deletion failed.
    }
    return parentMutationResult ?? AsyncResult.success(undefined);
  };

  const unsettleThread = async (target: ScopedThreadRef, restoreUnsettledAt?: string | null) => {
    if (!readEnvironmentServerConfigLoaded(target.environmentId)) {
      return AsyncResult.failure(
        Cause.fail(
          new ThreadSettlementUnsupportedError({
            environmentId: target.environmentId,
            threadId: target.threadId,
          }),
        ),
      );
    }
    ThreadUndo.invalidate("settle", scopedThreadKey(target));
    // reason "user" pins active until real activity, suppressing auto-settle.
    return unsettleThreadMutation({
      environmentId: target.environmentId,
      input: {
        threadId: target.threadId,
        reason: "user",
        ...(restoreUnsettledAt === undefined ? {} : { restoreUnsettledAt }),
      },
    });
  };

  const setThreadAutoSettle = async (target: ScopedThreadRef, enabled: boolean) => {
    if (!readEnvironmentSupportsAutoSettleOptOut(target.environmentId)) {
      return AsyncResult.failure(
        Cause.fail(
          new ThreadAutoSettleOptOutUnsupportedError({
            environmentId: target.environmentId,
            threadId: target.threadId,
          }),
        ),
      );
    }
    return setThreadAutoSettleMutation({
      environmentId: target.environmentId,
      input: { threadId: target.threadId, enabled },
    });
  };

  const sendPin = async (target: ScopedThreadRef, opts: { orderKey?: string } = {}) => {
    if (!readEnvironmentServerConfigLoaded(target.environmentId)) {
      return AsyncResult.failure(
        Cause.fail(
          new ThreadPinningUnsupportedError({
            environmentId: target.environmentId,
            threadId: target.threadId,
          }),
        ),
      );
    }
    const orderKey = opts.orderKey ?? topOfPinnedRunOrderKey();
    ThreadUndo.invalidate("pin", scopedThreadKey(target));
    // Pinning clears snooze, so older Settled or Snoozed undos would fight this pin.
    ThreadUndo.invalidate("settle", scopedThreadKey(target));
    ThreadUndo.invalidate("snooze", scopedThreadKey(target));
    return pinThreadMutation({
      environmentId: target.environmentId,
      input: {
        threadId: target.threadId,
        ...(orderKey !== undefined ? { orderKey } : {}),
      },
    });
  };

  const pinThread = async (target: ScopedThreadRef, opts: { orderKey?: string } = {}) => {
    const result = await sendPin(target, opts);
    if (result._tag === "Success") announce(m(msg("Pinned 1 thread")));
    return result;
  };

  const unpinThread = async (target: ScopedThreadRef) => {
    if (!readEnvironmentServerConfigLoaded(target.environmentId)) {
      return AsyncResult.failure(
        Cause.fail(
          new ThreadPinningUnsupportedError({
            environmentId: target.environmentId,
            threadId: target.threadId,
          }),
        ),
      );
    }
    const thread = readThreadShell(target);
    const undoPlan = ThreadUndo.planThreadUndo("unpin", thread);
    const action = ThreadUndo.begin("pin", scopedThreadKey(target));
    const result = await unpinThreadMutation({
      environmentId: target.environmentId,
      input: { threadId: target.threadId },
    });
    if (result._tag === "Success" && action.isCurrent()) {
      showThreadUndoNotice({
        action: "Unpinned",
        claim: action,
        undo: () => runUndoPlan(target, undoPlan),
        failureTitle: m(msg("Failed to undo unpin")),
      });
    } else {
      action.finish();
    }
    return result;
  };

  const settleThread = async (target: ScopedThreadRef) => {
    if (!readEnvironmentServerConfigLoaded(target.environmentId)) {
      return AsyncResult.failure(
        Cause.fail(
          new ThreadSettlementUnsupportedError({
            environmentId: target.environmentId,
            threadId: target.threadId,
          }),
        ),
      );
    }
    const resolved = resolveThreadTarget(target);
    const nowIso = new Date().toISOString();
    const wokeAt = resolved ? threadWokeAt(resolved.thread, { now: nowIso }) : null;
    const undoPlan = ThreadUndo.planThreadUndo("settle", resolved?.thread);
    // An older unpin/snooze Undo would re-pin or re-snooze, and the server
    // treats either as a promotion that un-settles; settling supersedes them.
    ThreadUndo.invalidate("pin", scopedThreadKey(target));
    ThreadUndo.invalidate("snooze", scopedThreadKey(target));
    const action = ThreadUndo.begin("settle", scopedThreadKey(target));
    const result = await settleThreadMutation({
      environmentId: target.environmentId,
      input: { threadId: target.threadId },
    });
    if (result._tag !== "Success") {
      action.finish();
      return result;
    }
    if (wokeAt !== null) {
      markThreadVisited(scopedThreadKey(target), wokeAt);
    }
    showThreadUndoNotice({
      action: "Settled",
      claim: action,
      undo: () => runUndoPlan(target, undoPlan),
      failureTitle: m(msg("Failed to undo settle")),
    });
    return result;
  };

  const confirmAndUnpinThread = async (target: ScopedThreadRef) => {
    const permissionFailure = threadOperationFailure(target);
    if (permissionFailure) return permissionFailure;
    const localApi = readLocalApi();
    const resolved = resolveThreadTarget(target);
    const confirmationResult = await requestThreadUnpinConfirmation({
      enabled: confirmThreadUnpin,
      title: resolved?.thread.title ?? null,
      confirm: localApi ? (message) => localApi.dialogs.confirm(message) : null,
    });
    if (confirmationResult._tag === "Failure") {
      return confirmationResult;
    }
    if (!confirmationResult.value) {
      return AsyncResult.success(undefined);
    }
    return unpinThread(target);
  };

  const reorderPinnedThread = async (target: ScopedThreadRef, orderKey: string) => {
    if (!readEnvironmentServerConfigLoaded(target.environmentId)) {
      return AsyncResult.failure(
        Cause.fail(
          new ThreadPinReorderUnsupportedError({
            environmentId: target.environmentId,
            threadId: target.threadId,
          }),
        ),
      );
    }
    ThreadUndo.invalidate("pin", scopedThreadKey(target));
    return reorderPinnedThreadMutation({
      environmentId: target.environmentId,
      input: { threadId: target.threadId, orderKey },
    });
  };

  const reorderActiveThread = async (target: ScopedThreadRef, orderKey: string) => {
    if (!readEnvironmentServerConfigLoaded(target.environmentId)) {
      return AsyncResult.failure(
        Cause.fail(
          new ThreadActiveReorderUnsupportedError({
            environmentId: target.environmentId,
            threadId: target.threadId,
          }),
        ),
      );
    }
    return reorderActiveThreadMutation({
      environmentId: target.environmentId,
      input: { threadId: target.threadId, orderKey },
    });
  };

  const unsnoozeThread = async (target: ScopedThreadRef) => {
    if (!readEnvironmentServerConfigLoaded(target.environmentId)) {
      return AsyncResult.failure(
        Cause.fail(
          new ThreadSnoozeUnsupportedError({
            environmentId: target.environmentId,
            threadId: target.threadId,
          }),
        ),
      );
    }
    ThreadUndo.invalidate("snooze", scopedThreadKey(target));
    return unsnoozeThreadMutation({
      environmentId: target.environmentId,
      input: { threadId: target.threadId, reason: "user" },
    });
  };

  const snoozeThread = async (target: ScopedThreadRef, snoozedUntil: string) => {
    if (!readEnvironmentServerConfigLoaded(target.environmentId)) {
      return AsyncResult.failure(
        Cause.fail(
          new ThreadSnoozeUnsupportedError({
            environmentId: target.environmentId,
            threadId: target.threadId,
          }),
        ),
      );
    }
    const resolved = resolveThreadTarget(target);
    if (resolved && !canSnooze(resolved.thread, { now: new Date().toISOString() })) {
      return AsyncResult.failure(
        Cause.fail(
          new ThreadSnoozeBlockedError({
            environmentId: resolved.threadRef.environmentId,
            threadId: resolved.threadRef.threadId,
          }),
        ),
      );
    }
    const action = ThreadUndo.begin("snooze", scopedThreadKey(target));
    const result = await snoozeThreadMutation({
      environmentId: target.environmentId,
      input: { threadId: target.threadId, snoozedUntil },
    });
    if (result._tag !== "Success") {
      action.finish();
      return result;
    }
    showThreadUndoNotice({
      action: "Snoozed",
      claim: action,
      undo: () => runUndoPlan(target, ThreadUndo.planThreadUndo("snooze")),
      failureTitle: m(msg("Failed to wake thread")),
    });
    return result;
  };

  const runUndoPlan = (target: ScopedThreadRef, plan: ThreadUndo.ThreadUndoPlan) => {
    let cancelledOnDevice = false;
    return ThreadUndo.executeThreadUndo(
      plan,
      async (step) => {
        if (
          cancelledOnDevice &&
          !ThreadUndo.restoresAfterDeviceCancel(step, readThreadShell(target))
        ) {
          return AsyncResult.success(undefined);
        }
        switch (step.action) {
          case "unsettle": {
            const result = await unsettleThread(target, step.restoreUnsettledAt);
            cancelledOnDevice =
              result._tag === "Success" && ThreadUndo.cancelledOnDevice(result.value);
            return result;
          }
          case "unsnooze":
            return unsnoozeThread(target);
          case "pin":
            return sendPin(target, step.orderKey === undefined ? {} : { orderKey: step.orderKey });
          case "reorderActive":
            return reorderActiveThread(target, step.orderKey);
          case "snooze":
            return snoozeThreadMutation({
              environmentId: target.environmentId,
              input: { threadId: target.threadId, snoozedUntil: step.snoozedUntil },
            });
        }
      },
      (result) => result._tag === "Success",
    );
  };

  const confirmAndDeleteThread = async (target: ScopedThreadRef, knownTitle?: string) => {
    const permissionFailure = threadOperationFailure(target);
    if (permissionFailure) return permissionFailure;
    const localApi = readLocalApi();
    const resolved = resolveThreadTarget(target);

    // Ask once, with the full family in view, instead of a simple prompt that
    // the cascade would immediately follow with a second one.
    const cascade = await loadForkCascade(target, "delete");
    if (!cascade.ok) return AsyncResult.failure(Cause.fail(cascade.error));
    if (cascade.forks.length > 0) {
      return deleteThread(target);
    }

    if (confirmThreadDelete && localApi) {
      const title = resolved?.thread.title ?? knownTitle ?? null;
      const confirmationResult = await settlePromise(() =>
        localApi.dialogs.confirm(
          [
            title === null
              ? m(msg('Delete thread "this thread"?'))
              : m(msg('Delete thread "{title}"?', { title })),
            m(msg("This permanently clears conversation history for this thread.")),
          ].join("\n"),
          { variant: "destructive" },
        ),
      );
      if (confirmationResult._tag === "Failure") {
        return confirmationResult;
      }
      if (!confirmationResult.value) {
        return AsyncResult.success(undefined);
      }
    }

    return deleteThread(target);
  };

  return {
    loadForkCascade,
    archiveThread,
    unarchiveThread,
    deleteThread,
    confirmAndDeleteThread,
    settleThread,
    unsettleThread,
    snoozeThread,
    unsnoozeThread,
    pinThread,
    unpinThread,
    confirmAndUnpinThread,
    reorderPinnedThread,
    reorderActiveThread,
    markThreadUnread,
    setThreadAutoSettle,
    turnThreadIntoProject: (target: ScopedThreadRef) =>
      createProjectFromThread({
        environmentId: target.environmentId,
        input: { threadId: target.threadId },
      }),
  };
}
