/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom worktree add-branch dialog */
import type { EnvironmentId, ThreadId, VcsRef } from "@t3tools/contracts";
import { useMessages } from "gt-react";
import { AlertCircleIcon, CheckIcon, GitBranchIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogFooter,
  DialogHeader,
  DialogPopup,
  DialogTitle,
} from "../../components/ui/dialog";
import { Input } from "../../components/ui/input";
import { Spinner } from "../../components/ui/spinner";
import { cn } from "../../lib/utils";
import { usePaginatedBranches } from "../../state/queries";
import {
  cleanupAddWorktreeBranch,
  inspectAddWorktreeBranch,
  prepareAddWorktreeBranch,
  type InspectAddWorktreeBranchResult,
} from "./api";

export interface AddWorktreeRepositoryTarget {
  readonly repositoryPath: string;
  readonly name: string;
}

export type NativeAddRepositoryResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly message: string; readonly interrupted?: boolean };

interface SelectedBranchRef {
  readonly name: string;
  readonly isRemote: boolean;
}

interface AddWorktreeRepositoryDialogProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly taskFolderWorktreePath: string;
  readonly target: AddWorktreeRepositoryTarget | null;
  readonly onOpenChange: (open: boolean) => void;
  readonly onSubmittingChange: (repositoryName: string | null) => void;
  readonly onAddNativeRepository: (
    repository: AddWorktreeRepositoryTarget,
  ) => Promise<NativeAddRepositoryResult>;
  readonly onAdded: (repository: AddWorktreeRepositoryTarget) => void;
}

type InspectState =
  | { readonly kind: "loading" }
  | { readonly kind: "error"; readonly message: string }
  | { readonly kind: "ready"; readonly data: InspectAddWorktreeBranchResult };

function isDefaultBranchRef(ref: VcsRef, defaultBranch: string | null): boolean {
  if (ref.isRemote === true) return false;
  if (defaultBranch !== null && ref.name === defaultBranch) return true;
  return ref.isDefault;
}

function resolveDefaultSelection(
  refs: readonly VcsRef[],
  defaultBranch: string | null,
  branchesLoaded: boolean,
): SelectedBranchRef | null {
  if (defaultBranch !== null) {
    const localDefault = refs.find((ref) => ref.isRemote !== true && ref.name === defaultBranch);
    if (localDefault !== undefined) {
      return { name: localDefault.name, isRemote: false };
    }
  }
  const flagLocalDefault = refs.find((ref) => ref.isRemote !== true && ref.isDefault);
  if (flagLocalDefault !== undefined) {
    return { name: flagLocalDefault.name, isRemote: false };
  }
  if (defaultBranch !== null) {
    const remoteDefault = refs.find(
      (ref) =>
        ref.isRemote === true &&
        (ref.name === `origin/${defaultBranch}` || ref.name.endsWith(`/${defaultBranch}`)),
    );
    if (remoteDefault !== undefined) {
      return { name: remoteDefault.name, isRemote: true };
    }
  }
  const anyDefault = refs.find((ref) => ref.isDefault);
  if (anyDefault !== undefined) {
    return { name: anyDefault.name, isRemote: anyDefault.isRemote === true };
  }
  const first = refs[0];
  if (first !== undefined) {
    return { name: first.name, isRemote: first.isRemote === true };
  }
  if (branchesLoaded && defaultBranch !== null) {
    return { name: defaultBranch, isRemote: false };
  }
  return null;
}

function AddWorktreeRepositoryDialogBody(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly taskFolderWorktreePath: string;
  readonly target: AddWorktreeRepositoryTarget;
  readonly isSubmitting: boolean;
  readonly onSubmittingChange: (submitting: boolean) => void;
  readonly onRetry: () => void;
  readonly onClose: () => void;
  readonly onAddNativeRepository: (
    repository: AddWorktreeRepositoryTarget,
  ) => Promise<NativeAddRepositoryResult>;
  readonly onAdded: (repository: AddWorktreeRepositoryTarget) => void;
}) {
  const messages = useMessages();
  const [inspectState, setInspectState] = useState<InspectState>({ kind: "loading" });
  const [searchQuery, setSearchQuery] = useState("");
  const [userSelectedRef, setUserSelectedRef] = useState<SelectedBranchRef | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const { environmentId, threadId, taskFolderWorktreePath, target } = props;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches branch inspection from the local sidecar when the dialog opens
  useEffect(() => {
    const controller = new AbortController();
    void inspectAddWorktreeBranch({
      environmentId,
      threadId,
      worktreePath: taskFolderWorktreePath,
      repositoryPath: target.repositoryPath,
      signal: controller.signal,
    }).then(
      (data) => {
        if (controller.signal.aborted) return;
        setInspectState({ kind: "ready", data });
      },
      (error: unknown) => {
        if (controller.signal.aborted) return;
        setInspectState({
          kind: "error",
          message: error instanceof Error ? error.message : String(error),
        });
      },
    );
    return () => {
      controller.abort();
    };
  }, [environmentId, threadId, taskFolderWorktreePath, target.repositoryPath]);

  const branches = usePaginatedBranches(
    {
      environmentId,
      cwd: target.repositoryPath,
      query: searchQuery.trim(),
    },
    messages,
  );

  const readyData = inspectState.kind === "ready" ? inspectState.data : null;
  const defaultBranch = readyData?.defaultBranch ?? null;
  const normalizedQuery = searchQuery.trim().toLowerCase();

  const filteredRefs = branches.refs.filter((ref) =>
    normalizedQuery.length === 0 ? true : ref.name.toLowerCase().includes(normalizedQuery),
  );

  const sortedRefs = [...filteredRefs].sort((left, right) => {
    const leftDefault = isDefaultBranchRef(left, defaultBranch);
    const rightDefault = isDefaultBranchRef(right, defaultBranch);
    if (leftDefault !== rightDefault) return leftDefault ? -1 : 1;
    const leftRemote = left.isRemote === true;
    const rightRemote = right.isRemote === true;
    if (leftRemote !== rightRemote) return leftRemote ? 1 : -1;
    return 0;
  });

  const branchesLoaded = !branches.isPending || branches.data !== null;
  const selectedRef =
    userSelectedRef ?? resolveDefaultSelection(sortedRefs, defaultBranch, branchesLoaded);
  const hasNextPage = branches.data?.nextCursor != null;

  const handleConfirm = async () => {
    if (props.isSubmitting || readyData === null) return;
    if (!readyData.threadBranchAlreadyExists && selectedRef === null) return;

    props.onSubmittingChange(true);
    setSubmitError(null);

    if (readyData.threadBranchAlreadyExists) {
      const nativeResult = await props.onAddNativeRepository(target).then(
        (result) => result,
        (error: unknown): NativeAddRepositoryResult => ({
          ok: false,
          message: error instanceof Error ? error.message : String(error),
        }),
      );
      props.onSubmittingChange(false);
      if (!nativeResult.ok) {
        if (!nativeResult.interrupted) {
          setSubmitError(nativeResult.message);
        }
        return;
      }
      props.onAdded(target);
      props.onClose();
      return;
    }

    const baseChoice = selectedRef;
    if (baseChoice === null) {
      props.onSubmittingChange(false);
      return;
    }

    const prepareOutcome = await prepareAddWorktreeBranch({
      environmentId,
      threadId,
      worktreePath: taskFolderWorktreePath,
      repositoryPath: target.repositoryPath,
      baseRef: baseChoice.name,
      isRemote: baseChoice.isRemote,
    }).then(
      (result) => ({ ok: true as const, result }),
      (error: unknown) => ({
        ok: false as const,
        message: error instanceof Error ? error.message : String(error),
      }),
    );

    if (!prepareOutcome.ok) {
      props.onSubmittingChange(false);
      setSubmitError(prepareOutcome.message);
      return;
    }

    const nativeResult = await props.onAddNativeRepository(target).then(
      (result) => result,
      (error: unknown): NativeAddRepositoryResult => ({
        ok: false,
        message: error instanceof Error ? error.message : String(error),
      }),
    );

    if (!nativeResult.ok) {
      if (prepareOutcome.result.prepared && prepareOutcome.result.commitSha !== null) {
        await cleanupAddWorktreeBranch({
          environmentId,
          repositoryPath: target.repositoryPath,
          threadBranch: prepareOutcome.result.threadBranch,
          commitSha: prepareOutcome.result.commitSha,
        }).then(
          () => undefined,
          () => undefined,
        );
      }
      props.onSubmittingChange(false);
      if (!nativeResult.interrupted) {
        setSubmitError(nativeResult.message);
      }
      return;
    }

    props.onSubmittingChange(false);
    props.onAdded(target);
    props.onClose();
  };

  const confirmDisabled =
    props.isSubmitting ||
    readyData === null ||
    (!readyData.threadBranchAlreadyExists && selectedRef === null);

  return (
    <>
      <DialogHeader>
        <DialogTitle>添加仓库 · {target.name}</DialogTitle>
      </DialogHeader>

      <div className="flex flex-col gap-3 px-6 pb-5 text-sm">
        {inspectState.kind === "loading" ? (
          <div className="flex items-center gap-2 rounded-lg border px-3 py-4 text-muted-foreground">
            <Spinner size="sm" />
            <span>正在读取分支信息…</span>
          </div>
        ) : null}

        {inspectState.kind === "error" ? (
          <div className="flex items-start justify-between gap-3 rounded-lg border border-destructive/30 bg-destructive/8 px-3 py-2.5 text-destructive-foreground">
            <div className="flex min-w-0 items-start gap-2">
              <AlertCircleIcon className="mt-0.5 size-4 shrink-0" aria-hidden />
              <span className="break-words">{inspectState.message}</span>
            </div>
            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled={props.isSubmitting}
              onClick={props.onRetry}
            >
              重试
            </Button>
          </div>
        ) : null}

        {readyData !== null && readyData.threadBranchAlreadyExists ? (
          <div className="flex items-center gap-2 rounded-lg border bg-muted/40 px-3 py-2.5 text-foreground">
            <GitBranchIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            <span className="break-all">
              已存在同名分支 <span className="font-mono">{readyData.threadBranch}</span>
              ，将直接检出
            </span>
          </div>
        ) : null}

        {readyData !== null && !readyData.threadBranchAlreadyExists ? (
          <div className="flex flex-col gap-2">
            <Input
              size="sm"
              type="search"
              placeholder="搜索分支…"
              value={searchQuery}
              disabled={props.isSubmitting}
              onChange={(event) => {
                setSearchQuery(event.target.value);
              }}
            />

            <div
              role="listbox"
              aria-label="基准分支"
              className="flex max-h-64 flex-col overflow-y-auto rounded-lg border bg-background p-1"
            >
              {branches.isPending && branches.data === null ? (
                <div className="flex items-center gap-2 px-2.5 py-4 text-xs text-muted-foreground">
                  <Spinner size="xs" />
                  <span>正在加载分支…</span>
                </div>
              ) : branches.error !== null && sortedRefs.length === 0 ? (
                <div className="px-2.5 py-3 text-xs text-destructive-foreground">
                  {branches.error}
                </div>
              ) : sortedRefs.length === 0 ? (
                <div className="px-2.5 py-4 text-center text-xs text-muted-foreground">
                  未找到匹配的分支
                </div>
              ) : (
                sortedRefs.map((ref) => {
                  const isRemote = ref.isRemote === true;
                  const isDefault = isDefaultBranchRef(ref, defaultBranch);
                  const isSelected =
                    selectedRef !== null &&
                    selectedRef.name === ref.name &&
                    selectedRef.isRemote === isRemote;

                  return (
                    <button
                      key={`${isRemote ? "remote" : "local"}:${ref.name}`}
                      type="button"
                      role="option"
                      aria-selected={isSelected}
                      disabled={props.isSubmitting}
                      onClick={() => {
                        setUserSelectedRef({ name: ref.name, isRemote });
                        setSubmitError(null);
                      }}
                      className={cn(
                        "flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-left text-xs transition-colors disabled:pointer-events-none disabled:opacity-60",
                        isSelected
                          ? "bg-accent text-accent-foreground"
                          : "text-foreground hover:bg-accent/50",
                      )}
                    >
                      <span className="flex min-w-0 items-center gap-1.5">
                        <GitBranchIcon
                          className="size-3.5 shrink-0 text-muted-foreground"
                          aria-hidden
                        />
                        <span className="truncate font-mono">{ref.name}</span>
                      </span>
                      <span className="flex shrink-0 items-center gap-1.5">
                        {isDefault ? (
                          <Badge variant="secondary" size="sm">
                            默认
                          </Badge>
                        ) : null}
                        {isRemote ? (
                          <Badge variant="outline" size="sm">
                            远程
                          </Badge>
                        ) : null}
                        <CheckIcon
                          className={cn(
                            "size-3.5 shrink-0",
                            isSelected ? "opacity-100" : "opacity-0",
                          )}
                          aria-hidden
                        />
                      </span>
                    </button>
                  );
                })
              )}

              {hasNextPage ? (
                <div className="mt-1 border-t pt-1 text-center">
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    disabled={branches.isFetchingNextPage || props.isSubmitting}
                    onClick={branches.loadNext}
                  >
                    {branches.isFetchingNextPage ? "加载中…" : "加载更多"}
                  </Button>
                </div>
              ) : null}
            </div>
          </div>
        ) : null}

        {submitError !== null ? (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/8 px-3 py-2 text-xs text-destructive-foreground"
          >
            <AlertCircleIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden />
            <span className="break-words">{submitError}</span>
          </div>
        ) : null}
      </div>

      <DialogFooter>
        <DialogClose render={<Button variant="outline" disabled={props.isSubmitting} />}>
          取消
        </DialogClose>
        <Button
          type="button"
          disabled={confirmDisabled}
          onClick={() => {
            void handleConfirm();
          }}
        >
          {props.isSubmitting ? (
            <>
              <Spinner />
              添加中…
            </>
          ) : (
            "添加"
          )}
        </Button>
      </DialogFooter>
    </>
  );
}

export function AddWorktreeRepositoryDialog(props: AddWorktreeRepositoryDialogProps) {
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [retryKey, setRetryKey] = useState(0);
  const { target, onOpenChange, onSubmittingChange } = props;

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen && isSubmitting) return;
    onOpenChange(nextOpen);
  };

  const handleSubmittingChange = (submitting: boolean) => {
    setIsSubmitting(submitting);
    onSubmittingChange(submitting && target !== null ? target.name : null);
  };

  return (
    <Dialog open={target !== null} onOpenChange={handleOpenChange}>
      <DialogPopup showCloseButton={!isSubmitting}>
        {target !== null ? (
          <AddWorktreeRepositoryDialogBody
            key={`${target.repositoryPath}:${String(retryKey)}`}
            environmentId={props.environmentId}
            threadId={props.threadId}
            taskFolderWorktreePath={props.taskFolderWorktreePath}
            target={target}
            isSubmitting={isSubmitting}
            onSubmittingChange={handleSubmittingChange}
            onRetry={() => {
              setRetryKey((current) => current + 1);
            }}
            onClose={() => {
              onOpenChange(false);
            }}
            onAddNativeRepository={props.onAddNativeRepository}
            onAdded={props.onAdded}
          />
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}
