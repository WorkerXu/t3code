/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom worktree subrepository removal confirmation dialog */
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import {
  AlertCircleIcon,
  AlertTriangleIcon,
  GitBranchIcon,
  InfoIcon,
  RefreshCwIcon,
  UsersIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../../components/ui/alert-dialog";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Checkbox } from "../../components/ui/checkbox";
import { Spinner } from "../../components/ui/spinner";
import { stackedThreadToast, toastManager } from "../../components/ui/toast";
import {
  executeWorktreeRemoval,
  preflightWorktreeRemoval,
  type WorktreeRemoveExecuteData,
  type WorktreeRemovePreflightData,
} from "./api";
import { WorktreeGitSafetyPanel } from "./WorktreeGitSafetyPanel";

export interface WorktreeRemovalTarget {
  readonly repositoryPath: string;
  readonly worktreePath: string;
  readonly name: string;
}

interface WorktreeRemovalDialogProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly taskFolderWorktreePath: string;
  readonly target: WorktreeRemovalTarget | null;
  readonly providerDriver?: string | null;
  readonly onOpenChange: (open: boolean) => void;
  readonly onSubmittingChange: (repositoryPath: string | null) => void;
  readonly onRemoved: (target: WorktreeRemovalTarget, result: WorktreeRemoveExecuteData) => void;
}

type PreflightState =
  | { readonly kind: "loading" }
  | { readonly kind: "error"; readonly message: string }
  | { readonly kind: "ready"; readonly data: WorktreeRemovePreflightData };

function WorktreeRemovalDialogBody(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly taskFolderWorktreePath: string;
  readonly target: WorktreeRemovalTarget;
  readonly providerDriver: string | null;
  readonly isSubmitting: boolean;
  readonly onSubmittingChange: (submitting: boolean) => void;
  readonly onQuickActionBusyChange: (busy: boolean) => void;
  readonly onRetry: () => void;
  readonly onClose: () => void;
  readonly onRemoved: (target: WorktreeRemovalTarget, result: WorktreeRemoveExecuteData) => void;
}) {
  const [preflightState, setPreflightState] = useState<PreflightState>({ kind: "loading" });
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [isQuickActionBusy, setIsQuickActionBusy] = useState(false);
  const [forceConfirmed, setForceConfirmed] = useState(false);
  const [sharedConfirmed, setSharedConfirmed] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const requestSeqRef = useRef(0);
  const abortControllerRef = useRef<AbortController | null>(null);

  const { environmentId, threadId, taskFolderWorktreePath, target } = props;

  const loadPreflight = async (options: {
    readonly fetchRemote: boolean;
    readonly inPlace: boolean;
  }) => {
    abortControllerRef.current?.abort();
    const controller = new AbortController();
    abortControllerRef.current = controller;
    const seq = requestSeqRef.current + 1;
    requestSeqRef.current = seq;

    if (options.inPlace) {
      setIsRefreshing(true);
    }
    try {
      const data = await preflightWorktreeRemoval({
        environmentId,
        threadId,
        worktreePath: taskFolderWorktreePath,
        repositoryPath: target.repositoryPath,
        fetchRemote: options.fetchRemote,
        signal: controller.signal,
      });
      if (controller.signal.aborted || requestSeqRef.current !== seq) return;
      setPreflightState({ kind: "ready", data });
      setSubmitError(null);
      if (!data.requiresForce) setForceConfirmed(false);
      if (!data.requiresSharedConfirm) setSharedConfirmed(false);
    } catch (error: unknown) {
      if (controller.signal.aborted || requestSeqRef.current !== seq) return;
      const message = error instanceof Error ? error.message : String(error);
      if (options.inPlace) {
        setSubmitError(message);
      } else {
        setPreflightState({ kind: "error", message });
      }
    } finally {
      if (requestSeqRef.current === seq) {
        setIsRefreshing(false);
      }
    }
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches preflight checks from the local sidecar when the dialog mounts
  useEffect(() => {
    const controller = new AbortController();
    abortControllerRef.current = controller;
    const seq = requestSeqRef.current + 1;
    requestSeqRef.current = seq;

    void preflightWorktreeRemoval({
      environmentId,
      threadId,
      worktreePath: taskFolderWorktreePath,
      repositoryPath: target.repositoryPath,
      signal: controller.signal,
    }).then(
      (data) => {
        if (controller.signal.aborted || requestSeqRef.current !== seq) return;
        setPreflightState({ kind: "ready", data });
      },
      (error: unknown) => {
        if (controller.signal.aborted || requestSeqRef.current !== seq) return;
        setPreflightState({
          kind: "error",
          message: error instanceof Error ? error.message : String(error),
        });
      },
    );
    return () => {
      controller.abort();
    };
  }, [environmentId, threadId, taskFolderWorktreePath, target.repositoryPath]);

  const handleQuickActionBusyChange = (busy: boolean) => {
    setIsQuickActionBusy(busy);
    props.onQuickActionBusyChange(busy);
  };

  const handleRetry = () => {
    if (props.isSubmitting || isQuickActionBusy || isRefreshing) return;
    props.onRetry();
  };

  const handleRefreshRemote = () => {
    if (props.isSubmitting || isQuickActionBusy || isRefreshing) return;
    void loadPreflight({ fetchRemote: true, inPlace: preflightState.kind === "ready" });
  };

  const handleConfirm = async () => {
    if (
      preflightState.kind !== "ready" ||
      props.isSubmitting ||
      isQuickActionBusy ||
      isRefreshing
    ) {
      return;
    }
    const data = preflightState.data;
    if (!data.canRemove) return;
    if (data.requiresForce && !forceConfirmed) return;
    if (data.requiresSharedConfirm && !sharedConfirmed) return;

    props.onSubmittingChange(true);
    setSubmitError(null);

    const outcome = await executeWorktreeRemoval({
      environmentId,
      threadId,
      worktreePath: taskFolderWorktreePath,
      repositoryPath: target.repositoryPath,
      ...(data.requiresForce ? { force: true } : {}),
      ...(data.requiresSharedConfirm ? { allowShared: true } : {}),
    }).then(
      (result) => ({ ok: true as const, result }),
      (error: unknown) => ({
        ok: false as const,
        message: error instanceof Error ? error.message : String(error),
      }),
    );

    props.onSubmittingChange(false);
    if (!outcome.ok) {
      setSubmitError(outcome.message);
      return;
    }

    if (outcome.result.resurrected) {
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: `子仓库「${target.name}」工作树目录已移除，但记录与并发操作发生冲突`,
          description: "检测到并发仓库变更重新写入了记录，请刷新后再次点击移除以同步状态。",
        }),
      );
    } else {
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: `已从此对话移除「${target.name}」`,
          description: outcome.result.branchPreserved
            ? `已保留源仓库分支 ${outcome.result.branchPreserved}。`
            : "已保留源仓库与本地分支。",
        }),
      );
    }

    props.onRemoved(target, outcome.result);
    props.onClose();
  };

  const readyData = preflightState.kind === "ready" ? preflightState.data : null;
  const interactionLocked = props.isSubmitting || isQuickActionBusy || isRefreshing;
  const confirmDisabled =
    interactionLocked ||
    readyData === null ||
    !readyData.canRemove ||
    (readyData.requiresForce && !forceConfirmed) ||
    (readyData.requiresSharedConfirm && !sharedConfirmed);

  const showRetryButton =
    preflightState.kind === "error" || (readyData !== null && !readyData.canRemove);

  return (
    <>
      <AlertDialogHeader>
        <AlertDialogTitle>从此对话移除「{target.name}」？</AlertDialogTitle>
        <AlertDialogDescription>
          将从当前工作树对话中移除该子仓库的独立工作树目录，不影响源仓库及其历史提交。
        </AlertDialogDescription>
      </AlertDialogHeader>

      <div className="flex max-h-[min(26rem,55dvh)] flex-col gap-3 overflow-y-auto px-6 pb-5 text-sm">
        <div className="flex flex-wrap items-center gap-2 rounded-lg border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
          <span className="min-w-0 flex-1 truncate font-mono">{target.worktreePath}</span>
          {readyData?.branch ? (
            <Badge variant="outline" size="sm">
              <GitBranchIcon />
              {readyData.branch}
            </Badge>
          ) : null}
          {readyData !== null ? (
            <Button
              variant="outline"
              size="xs"
              disabled={interactionLocked}
              onClick={handleRefreshRemote}
            >
              {isRefreshing ? <Spinner /> : <RefreshCwIcon />}
              刷新远端
            </Button>
          ) : null}
        </div>

        {preflightState.kind === "loading" ? (
          <div className="flex items-center gap-2.5 rounded-lg border px-3 py-4 text-muted-foreground">
            <Spinner />
            <span>正在检查工作树状态、未提交改动与会话占用情况…</span>
          </div>
        ) : null}

        {preflightState.kind === "error" ? (
          <div className="flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/8 px-3 py-2.5 text-destructive-foreground">
            <AlertCircleIcon className="mt-0.5 size-4 shrink-0" aria-hidden />
            <div className="min-w-0 flex-1 space-y-1">
              <p className="font-medium">预检失败</p>
              <p className="text-xs leading-relaxed opacity-90">{preflightState.message}</p>
            </div>
          </div>
        ) : null}

        {readyData !== null && readyData.blockers.length > 0 ? (
          <div className="flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/8 px-3 py-2.5 text-destructive-foreground">
            <AlertCircleIcon className="mt-0.5 size-4 shrink-0" aria-hidden />
            <div className="min-w-0 flex-1 space-y-1.5">
              <p className="font-medium">当前无法移除此子仓库</p>
              <ul className="list-disc space-y-1 ps-4 text-xs leading-relaxed">
                {readyData.blockers.map((blocker) => (
                  <li key={`${blocker.code}:${blocker.message}`}>{blocker.message}</li>
                ))}
              </ul>
            </div>
          </div>
        ) : null}

        {readyData !== null && readyData.dirtyCount > 0 ? (
          <div className="space-y-2 rounded-lg border border-destructive/30 bg-destructive/6 px-3 py-2.5">
            <div className="flex items-center gap-2 font-medium text-destructive-foreground">
              <AlertTriangleIcon className="size-4 shrink-0" aria-hidden />
              <span>检测到 {readyData.dirtyCount} 处未提交或未跟踪改动</span>
            </div>
            <div className="max-h-32 overflow-y-auto rounded-md border bg-background/80 px-2.5 py-1.5 font-mono text-xs text-muted-foreground">
              {readyData.dirtyFiles.map((file) => (
                <div key={`${file.status}:${file.path}`} className="flex gap-2 truncate">
                  <span className="w-5 shrink-0 font-semibold text-destructive-foreground">
                    {file.status}
                  </span>
                  <span className="min-w-0 flex-1 truncate">{file.path}</span>
                </div>
              ))}
              {readyData.dirtyCount > readyData.dirtyFiles.length ? (
                <div className="pt-1 text-muted-foreground/80">
                  … 还有 {readyData.dirtyCount - readyData.dirtyFiles.length} 项未展开
                </div>
              ) : null}
            </div>
            {readyData.canRemove ? (
              <label className="flex cursor-pointer items-start gap-2 pt-0.5 text-xs leading-snug has-disabled:cursor-not-allowed has-disabled:opacity-64">
                <Checkbox
                  checked={forceConfirmed}
                  disabled={interactionLocked}
                  onCheckedChange={(checked) => setForceConfirmed(checked === true)}
                />
                <span>强制移除（丢弃未提交改动）</span>
              </label>
            ) : null}
          </div>
        ) : null}

        {readyData !== null && readyData.gitSafety !== null && readyData.gitSafety !== undefined ? (
          <WorktreeGitSafetyPanel
            environmentId={environmentId}
            threadId={threadId}
            repo={readyData.gitSafety}
            showDirtyFiles={false}
            showRepoHeader={false}
            disabled={props.isSubmitting || isRefreshing}
            onBusyChange={handleQuickActionBusyChange}
            onActionCompleted={() => loadPreflight({ fetchRemote: false, inPlace: true })}
          />
        ) : null}

        {readyData !== null && readyData.ignoredCount > 0 ? (
          <div className="space-y-2 rounded-lg border border-warning/30 bg-warning/8 px-3 py-2.5">
            <div className="flex items-center gap-2 font-medium text-warning-foreground">
              <AlertTriangleIcon className="size-4 shrink-0" aria-hidden />
              <span>
                包含 {readyData.ignoredCount} 项被 Git 忽略的文件或目录（移除工作树时将一并删除）
              </span>
            </div>
            <div className="max-h-28 overflow-y-auto rounded-md border bg-background/80 px-2.5 py-1.5 font-mono text-xs text-muted-foreground">
              {readyData.ignoredEntries.map((entry) => (
                <div key={entry.path} className="flex items-center gap-2 py-0.5">
                  <span className="min-w-0 flex-1 truncate">{entry.path}</span>
                  {entry.sensitive ? (
                    <Badge variant="warning" size="sm">
                      本地配置
                    </Badge>
                  ) : null}
                </div>
              ))}
              {readyData.ignoredCount > readyData.ignoredEntries.length ? (
                <div className="pt-1 text-muted-foreground/80">
                  … 还有 {readyData.ignoredCount - readyData.ignoredEntries.length} 项未展开
                </div>
              ) : null}
            </div>
          </div>
        ) : null}

        {readyData !== null && readyData.sharedThreads.length > 0 ? (
          <div className="space-y-2 rounded-lg border border-warning/30 bg-warning/8 px-3 py-2.5">
            <div className="flex items-center gap-2 font-medium text-warning-foreground">
              <UsersIcon className="size-4 shrink-0" aria-hidden />
              <span>
                此工作树正被另外 {readyData.sharedThreads.length} 个会话共用，移除会同步生效
              </span>
            </div>
            <ul className="space-y-1 text-xs text-muted-foreground">
              {readyData.sharedThreads.map((thread) => (
                <li key={thread.threadId} className="flex items-center gap-2">
                  <span className="min-w-0 flex-1 truncate">{thread.title}</span>
                  {thread.archived ? (
                    <Badge variant="secondary" size="sm">
                      已归档
                    </Badge>
                  ) : null}
                </li>
              ))}
            </ul>
            {readyData.canRemove ? (
              <label className="flex cursor-pointer items-start gap-2 pt-0.5 text-xs leading-snug has-disabled:cursor-not-allowed has-disabled:opacity-64">
                <Checkbox
                  checked={sharedConfirmed}
                  disabled={interactionLocked}
                  onCheckedChange={(checked) => setSharedConfirmed(checked === true)}
                />
                <span>我确认从以上共用的会话中一并移除该子仓库</span>
              </label>
            ) : null}
          </div>
        ) : null}

        {readyData !== null ? (
          <div className="flex items-start gap-2 rounded-lg border bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
            <InfoIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden />
            <ul className="space-y-1 leading-relaxed">
              <li>
                {readyData.branch
                  ? `分支「${readyData.branch}」将保留在源仓库中，不会删除任何分支或提交。`
                  : "分支将保留在源仓库中，不会删除任何分支或提交。"}
              </li>
              <li>回滚到更早检查点时，系统会自动跳过已移除的子仓库。</li>
              {readyData.isOutsideProjectCwd && props.providerDriver === "antigravity" ? (
                <li>
                  该子仓库位于主目录外，当前 Antigravity
                  热会话已授权的目录白名单将在会话重新打开后收缩。
                </li>
              ) : null}
            </ul>
          </div>
        ) : null}

        {submitError !== null ? (
          <div className="flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/8 px-3 py-2 text-xs text-destructive-foreground">
            <AlertCircleIcon className="mt-0.5 size-4 shrink-0" aria-hidden />
            <span className="min-w-0 flex-1 leading-relaxed">{submitError}</span>
          </div>
        ) : null}
      </div>

      <AlertDialogFooter>
        <AlertDialogClose render={<Button variant="outline" disabled={interactionLocked} />}>
          取消
        </AlertDialogClose>
        {showRetryButton ? (
          <Button variant="outline" disabled={interactionLocked} onClick={handleRetry}>
            重新检查
          </Button>
        ) : null}
        <Button
          variant={readyData?.requiresForce ? "destructive" : "default"}
          disabled={confirmDisabled}
          onClick={() => void handleConfirm()}
        >
          {props.isSubmitting ? (
            <>
              <Spinner />
              正在移除…
            </>
          ) : readyData?.requiresForce ? (
            "强制移除（丢弃未提交改动）"
          ) : (
            "确认移除"
          )}
        </Button>
      </AlertDialogFooter>
    </>
  );
}

export function WorktreeRemovalDialog(props: WorktreeRemovalDialogProps) {
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isQuickActionBusy, setIsQuickActionBusy] = useState(false);
  const [reloadNonce, setReloadNonce] = useState(0);

  const handleSubmittingChange = (submitting: boolean) => {
    setIsSubmitting(submitting);
    props.onSubmittingChange(
      submitting && props.target !== null ? props.target.repositoryPath : null,
    );
  };

  return (
    <AlertDialog
      open={props.target !== null}
      onOpenChange={(open) => {
        if (!open && !isSubmitting && !isQuickActionBusy) {
          props.onOpenChange(false);
        }
      }}
    >
      <AlertDialogPopup>
        {props.target !== null ? (
          <WorktreeRemovalDialogBody
            key={`${props.threadId}:${props.target.repositoryPath}:${props.target.worktreePath}:${String(reloadNonce)}`}
            environmentId={props.environmentId}
            threadId={props.threadId}
            taskFolderWorktreePath={props.taskFolderWorktreePath}
            target={props.target}
            providerDriver={props.providerDriver ?? null}
            isSubmitting={isSubmitting}
            onSubmittingChange={handleSubmittingChange}
            onQuickActionBusyChange={setIsQuickActionBusy}
            onRetry={() => setReloadNonce((count) => count + 1)}
            onClose={() => props.onOpenChange(false)}
            onRemoved={props.onRemoved}
          />
        ) : null}
      </AlertDialogPopup>
    </AlertDialog>
  );
}
