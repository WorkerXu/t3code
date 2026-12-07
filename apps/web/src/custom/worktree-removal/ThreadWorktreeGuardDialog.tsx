/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom thread archive and delete worktree safety guard dialog */
import { AlertCircleIcon, RefreshCwIcon } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../../components/ui/alert-dialog";
import { Button } from "../../components/ui/button";
import { Spinner } from "../../components/ui/spinner";
import { inspectThreadWorktreeSafety, type WorktreeInspectThreadData } from "./api";
import {
  completeThreadWorktreeGuardClose,
  readThreadWorktreeGuardState,
  respondToThreadWorktreeGuard,
  subscribeThreadWorktreeGuardHost,
  type ThreadWorktreeGuardRequest,
} from "./threadWorktreeGuard";
import { WorktreeGitSafetyPanel } from "./WorktreeGitSafetyPanel";

function ThreadWorktreeGuardDialogBody(props: {
  readonly request: ThreadWorktreeGuardRequest;
  readonly initialReport: WorktreeInspectThreadData;
  readonly onBusyChange: (busy: boolean) => void;
}) {
  const { request } = props;
  const [report, setReport] = useState<WorktreeInspectThreadData>(props.initialReport);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [busyRepos, setBusyRepos] = useState<ReadonlySet<string>>(() => new Set());
  const [initialWarningPaths] = useState<ReadonlySet<string>>(
    () =>
      new Set(
        props.initialReport.repositories
          .filter((repo) => repo.hasWarnings)
          .map((repo) => repo.worktreePath),
      ),
  );

  const requestSeqRef = useRef(0);
  const abortControllerRef = useRef<AbortController | null>(null);
  const busyReposRef = useRef<Set<string>>(new Set());
  const isRefreshingRef = useRef(false);

  const isAnyBusy = isRefreshing || busyRepos.size > 0;

  const notifyParentBusy = () => {
    props.onBusyChange(isRefreshingRef.current || busyReposRef.current.size > 0);
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- aborts any in-flight sidecar inspection request on unmount
  useEffect(() => {
    return () => {
      abortControllerRef.current?.abort();
    };
  }, []);

  const recheckReport = async (fetchRemote: boolean) => {
    abortControllerRef.current?.abort();
    const controller = new AbortController();
    abortControllerRef.current = controller;
    const seq = requestSeqRef.current + 1;
    requestSeqRef.current = seq;

    isRefreshingRef.current = true;
    setIsRefreshing(true);
    notifyParentBusy();
    setRefreshError(null);
    try {
      const next = await inspectThreadWorktreeSafety({
        environmentId: request.environmentId,
        threadId: request.threadId,
        worktreePath: request.worktreePath,
        fetchRemote,
        signal: controller.signal,
      });
      if (controller.signal.aborted || requestSeqRef.current !== seq) return;
      setReport(next);
    } catch (error: unknown) {
      if (controller.signal.aborted || requestSeqRef.current !== seq) return;
      setRefreshError(error instanceof Error ? error.message : String(error));
    } finally {
      if (requestSeqRef.current === seq) {
        isRefreshingRef.current = false;
        setIsRefreshing(false);
        notifyParentBusy();
      }
    }
  };

  const handleRepoBusyChange = (worktreePath: string, busy: boolean) => {
    if (busy) {
      busyReposRef.current.add(worktreePath);
    } else {
      busyReposRef.current.delete(worktreePath);
    }
    setBusyRepos(new Set(busyReposRef.current));
    notifyParentBusy();
  };

  const sortedRepos = [...report.repositories].sort((left, right) => {
    const leftGroup = left.hasWarnings || initialWarningPaths.has(left.worktreePath) ? 0 : 1;
    const rightGroup = right.hasWarnings || initialWarningPaths.has(right.worktreePath) ? 0 : 1;
    if (leftGroup !== rightGroup) return leftGroup - rightGroup;
    if (left.hasWarnings !== right.hasWarnings) return left.hasWarnings ? -1 : 1;
    return 0;
  });

  const warningCount = report.repositories.filter((repo) => repo.hasWarnings).length;
  const isDelete = request.action === "delete";
  const title = isDelete ? "删除前工作树提醒" : "归档前工作树提醒";
  const description = report.hasWarnings
    ? isDelete
      ? "检测到工作树仍有未提交、未推送或未合并的改动，建议先处理后再删除会话。"
      : "检测到工作树仍有未提交、未推送或未合并的改动，建议先处理后再归档会话。"
    : isDelete
      ? "所有仓库已处理完毕，可以安全继续删除会话。"
      : "所有仓库已处理完毕，可以安全继续归档会话。";

  const confirmLabel = report.hasWarnings
    ? isDelete
      ? "忽略警告，仍然删除"
      : "忽略警告，仍然归档"
    : isDelete
      ? "继续删除"
      : "继续归档";

  const confirmVariant = isDelete
    ? "destructive"
    : report.hasWarnings
      ? "warning-outline"
      : "default";

  return (
    <>
      <AlertDialogHeader>
        <AlertDialogTitle>{title}</AlertDialogTitle>
        <AlertDialogDescription>{description}</AlertDialogDescription>
      </AlertDialogHeader>

      <div className="flex max-h-96 flex-col gap-3 overflow-y-auto px-6 pb-5 text-sm">
        <div className="flex flex-wrap items-center gap-2 rounded-lg border bg-muted/40 px-3 py-2 text-xs">
          <div className="min-w-0 flex-1 space-y-0.5">
            <p className="truncate font-medium text-foreground">{request.threadTitle}</p>
            <p className="text-muted-foreground">
              {warningCount > 0
                ? `共 ${String(report.repositories.length)} 个仓库，${String(warningCount)} 个需要留意`
                : `共 ${String(report.repositories.length)} 个仓库，全部已达标`}
            </p>
          </div>
          <Button
            variant="outline"
            size="xs"
            disabled={isAnyBusy}
            onClick={() => void recheckReport(true)}
          >
            {isRefreshing ? <Spinner /> : <RefreshCwIcon />}
            刷新远端
          </Button>
        </div>

        {refreshError !== null ? (
          <div className="flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/8 px-3 py-2 text-xs text-destructive-foreground">
            <AlertCircleIcon className="mt-0.5 size-4 shrink-0" aria-hidden />
            <span className="min-w-0 flex-1 leading-relaxed">{refreshError}</span>
          </div>
        ) : null}

        <div className="flex flex-col gap-2.5">
          {sortedRepos.map((repo) => (
            <WorktreeGitSafetyPanel
              key={repo.worktreePath}
              environmentId={request.environmentId}
              threadId={request.threadId}
              repo={repo}
              showDirtyFiles
              showRepoHeader
              disabled={isRefreshing}
              onBusyChange={(busy) => handleRepoBusyChange(repo.worktreePath, busy)}
              onActionCompleted={() => recheckReport(false)}
            />
          ))}
        </div>
      </div>

      <AlertDialogFooter>
        <AlertDialogClose render={<Button variant="outline" disabled={isAnyBusy} />}>
          取消
        </AlertDialogClose>
        <Button
          variant={confirmVariant}
          disabled={isAnyBusy}
          onClick={() => respondToThreadWorktreeGuard(true)}
        >
          {confirmLabel}
        </Button>
      </AlertDialogFooter>
    </>
  );
}

export function ThreadWorktreeGuardDialogHost() {
  const state = useSyncExternalStore(
    subscribeThreadWorktreeGuardHost,
    readThreadWorktreeGuardState,
    readThreadWorktreeGuardState,
  );
  const [isBusy, setIsBusy] = useState(false);

  return (
    <AlertDialog
      open={state.status === "confirming"}
      onOpenChange={(open) => {
        if (!open && !isBusy) {
          respondToThreadWorktreeGuard(false);
        }
      }}
      onOpenChangeComplete={(open) => {
        if (!open) {
          setIsBusy(false);
          completeThreadWorktreeGuardClose();
        }
      }}
    >
      <AlertDialogPopup>
        {state.status !== "idle" ? (
          <ThreadWorktreeGuardDialogBody
            key={`${state.request.action}:${state.request.environmentId}:${state.request.threadId}:${state.request.worktreePath}`}
            request={state.request}
            initialReport={state.initialReport}
            onBusyChange={setIsBusy}
          />
        ) : null}
      </AlertDialogPopup>
    </AlertDialog>
  );
}
