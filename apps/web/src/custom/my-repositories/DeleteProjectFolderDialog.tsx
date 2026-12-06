/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom project folder disk deletion dialog */
import type { EnvironmentId } from "@t3tools/contracts";
import { AlertCircleIcon, AlertTriangleIcon, GitBranchIcon, InfoIcon } from "lucide-react";
import { useEffect, useState } from "react";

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
  executeDeleteProjectFolder,
  preflightDeleteProjectFolder,
  type ProjectFolderDeleteExecuteData,
  type ProjectFolderDeletePreflightData,
} from "./api";

export interface DeleteProjectFolderTarget {
  readonly path: string;
  readonly name: string;
}

export function DeleteProjectFolderTriggerButton(props: {
  readonly folderName: string;
  readonly disabled: boolean;
  readonly onClick: () => void;
}) {
  return (
    <Button
      size="xs"
      variant="ghost-destructive"
      disabled={props.disabled}
      aria-label={`从磁盘删除 ${props.folderName}`}
      onClick={props.onClick}
    >
      删除
    </Button>
  );
}

interface DeleteProjectFolderDialogProps {
  readonly environmentId: EnvironmentId;
  readonly workspaceRoot: string;
  readonly target: DeleteProjectFolderTarget | null;
  readonly onOpenChange: (open: boolean) => void;
  readonly onDeleted: (
    target: DeleteProjectFolderTarget,
    result: ProjectFolderDeleteExecuteData,
  ) => void;
}

type PreflightState =
  | { readonly kind: "loading" }
  | { readonly kind: "error"; readonly message: string }
  | { readonly kind: "ready"; readonly data: ProjectFolderDeletePreflightData };

function DeleteProjectFolderDialogBody(props: {
  readonly environmentId: EnvironmentId;
  readonly workspaceRoot: string;
  readonly target: DeleteProjectFolderTarget;
  readonly isSubmitting: boolean;
  readonly onSubmittingChange: (submitting: boolean) => void;
  readonly onRetry: () => void;
  readonly onClose: () => void;
  readonly onDeleted: (
    target: DeleteProjectFolderTarget,
    result: ProjectFolderDeleteExecuteData,
  ) => void;
}) {
  const [preflightState, setPreflightState] = useState<PreflightState>({ kind: "loading" });
  const [forceConfirmed, setForceConfirmed] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const { environmentId, workspaceRoot, target } = props;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads disk deletion preflight checks from local sidecar when the dialog opens
  useEffect(() => {
    const controller = new AbortController();
    void preflightDeleteProjectFolder({
      environmentId,
      workspaceRoot,
      folderPath: target.path,
      signal: controller.signal,
    }).then(
      (data) => {
        if (controller.signal.aborted) return;
        setPreflightState({ kind: "ready", data });
      },
      (error: unknown) => {
        if (controller.signal.aborted) return;
        setPreflightState({
          kind: "error",
          message: error instanceof Error ? error.message : String(error),
        });
      },
    );
    return () => {
      controller.abort();
    };
  }, [environmentId, workspaceRoot, target.path]);

  const handleConfirm = async () => {
    if (preflightState.kind !== "ready" || props.isSubmitting) return;
    const data = preflightState.data;
    if (!data.canDelete) return;
    if (data.requiresForce && !forceConfirmed) return;

    props.onSubmittingChange(true);
    setSubmitError(null);

    const outcome = await executeDeleteProjectFolder({
      environmentId,
      workspaceRoot,
      folderPath: target.path,
      confirmName: data.folderName,
      ...(data.requiresForce ? { force: true } : {}),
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

    toastManager.add(
      stackedThreadToast({
        type: "success",
        title: `已从磁盘删除「${target.name}」`,
      }),
    );

    props.onDeleted(target, outcome.result);
    props.onClose();
  };

  const readyData = preflightState.kind === "ready" ? preflightState.data : null;
  const confirmDisabled =
    props.isSubmitting ||
    readyData === null ||
    !readyData.canDelete ||
    (readyData.requiresForce && !forceConfirmed);
  const showRetryButton =
    preflightState.kind === "error" || (readyData !== null && !readyData.canDelete);

  const hasGitWarnings =
    readyData !== null &&
    readyData.isGitRepo &&
    (readyData.dirtyFileCount > 0 ||
      readyData.unpushedBranches.length > 0 ||
      readyData.localOnlyBranches.length > 0 ||
      !readyData.hasRemote);

  return (
    <>
      <AlertDialogHeader>
        <AlertDialogTitle>永久删除「{target.name}」？</AlertDialogTitle>
        <AlertDialogDescription>
          此操作将从磁盘永久删除该文件夹及其全部内容，无法恢复。
        </AlertDialogDescription>
      </AlertDialogHeader>

      <div className="flex max-h-[min(26rem,55dvh)] flex-col gap-3 overflow-y-auto px-6 pb-5 text-sm">
        <div className="flex flex-wrap items-center gap-2 rounded-lg border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
          <span className="min-w-0 flex-1 truncate font-mono">{target.path}</span>
          {readyData?.branch ? (
            <Badge variant="outline" size="sm">
              <GitBranchIcon />
              {readyData.branch}
            </Badge>
          ) : null}
        </div>

        {preflightState.kind === "loading" ? (
          <div className="flex items-center gap-2.5 rounded-lg border px-3 py-4 text-muted-foreground">
            <Spinner />
            <span>正在检查目录状态、未推送提交与工作树占用…</span>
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
            <div className="min-w-0 flex-1 space-y-2">
              <p className="font-medium">当前无法删除此文件夹</p>
              <ul className="list-disc space-y-1.5 ps-4 text-xs leading-relaxed">
                {readyData.blockers.map((blocker) => (
                  <li key={`${blocker.code}:${blocker.message}`} className="space-y-1">
                    <div>{blocker.message}</div>
                    {blocker.details && blocker.details.length > 0 ? (
                      <div className="max-h-24 overflow-y-auto rounded border border-destructive/20 bg-background/80 px-2 py-1 font-mono text-2xs text-muted-foreground">
                        {blocker.details.map((detail) => (
                          <div key={detail} className="truncate">
                            {detail}
                          </div>
                        ))}
                      </div>
                    ) : null}
                  </li>
                ))}
              </ul>
            </div>
          </div>
        ) : null}

        {readyData !== null && readyData.canDelete && readyData.requiresForce ? (
          <div className="space-y-2.5 rounded-lg border border-destructive/30 bg-destructive/6 px-3 py-2.5">
            <div className="flex items-center gap-2 font-medium text-destructive-foreground">
              <AlertTriangleIcon className="size-4 shrink-0" aria-hidden />
              <span>删除将丢失本地未备份内容</span>
            </div>

            {readyData.dirtyFileCount > 0 ? (
              <div className="space-y-1.5">
                <p className="text-xs text-muted-foreground">
                  {readyData.dirtyFileCount} 处未提交或未跟踪改动
                </p>
                <div className="max-h-32 overflow-y-auto rounded-md border bg-background/80 px-2.5 py-1.5 font-mono text-xs text-muted-foreground">
                  {readyData.dirtyFiles.map((file) => (
                    <div key={`${file.xy}:${file.path}`} className="flex gap-2 truncate">
                      <span className="w-5 shrink-0 font-semibold text-destructive-foreground">
                        {file.xy.trim() || "?"}
                      </span>
                      <span className="min-w-0 flex-1 truncate">{file.path}</span>
                    </div>
                  ))}
                  {readyData.dirtyFileCount > readyData.dirtyFiles.length ? (
                    <div className="pt-1 text-muted-foreground/80">
                      … 还有 {readyData.dirtyFileCount - readyData.dirtyFiles.length} 项未展开
                    </div>
                  ) : null}
                </div>
              </div>
            ) : null}

            {readyData.unpushedBranches.length > 0 ? (
              <ul className="list-disc space-y-1 ps-4 text-xs text-muted-foreground">
                {readyData.unpushedBranches.map((item) => (
                  <li key={item.branch}>
                    分支 <span className="font-mono text-foreground">{item.branch}</span> 领先{" "}
                    {item.upstream} {item.ahead} 个未推送提交
                  </li>
                ))}
              </ul>
            ) : null}

            {readyData.localOnlyBranches.length > 0 ? (
              <p className="text-xs text-muted-foreground">
                未关联远端的本地分支：
                <span className="font-mono text-foreground">
                  {readyData.localOnlyBranches.join("、")}
                </span>
              </p>
            ) : null}

            {readyData.isGitRepo && !readyData.hasRemote ? (
              <p className="text-xs text-muted-foreground">
                该仓库未配置远程仓库，删除后本地提交无法从远端找回。
              </p>
            ) : null}

            {!hasGitWarnings && !readyData.isGitRepo && readyData.entryCount > 0 ? (
              <p className="text-xs text-muted-foreground">
                非 Git 文件夹，内含 {readyData.entryCount} 项文件或子目录。
              </p>
            ) : null}

            <label className="flex cursor-pointer items-start gap-2 pt-0.5 text-xs leading-snug has-disabled:cursor-not-allowed has-disabled:opacity-64">
              <Checkbox
                checked={forceConfirmed}
                disabled={props.isSubmitting}
                onCheckedChange={(checked) => setForceConfirmed(checked === true)}
              />
              <span>确认永久删除以上内容（不可恢复）</span>
            </label>
          </div>
        ) : null}

        {readyData !== null && readyData.canDelete && !readyData.requiresForce ? (
          <div className="flex items-start gap-2 rounded-lg border bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
            <InfoIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden />
            <span>
              {readyData.isGitRepo ? "工作区干净，未检测到未推送提交。" : "目标为空文件夹。"}
            </span>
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
        <AlertDialogClose render={<Button variant="outline" disabled={props.isSubmitting} />}>
          取消
        </AlertDialogClose>
        {showRetryButton ? (
          <Button variant="outline" disabled={props.isSubmitting} onClick={props.onRetry}>
            重新检查
          </Button>
        ) : null}
        <Button
          variant="destructive"
          disabled={confirmDisabled}
          onClick={() => void handleConfirm()}
        >
          {props.isSubmitting ? (
            <>
              <Spinner />
              正在删除…
            </>
          ) : (
            "永久删除"
          )}
        </Button>
      </AlertDialogFooter>
    </>
  );
}

export function DeleteProjectFolderDialog(props: DeleteProjectFolderDialogProps) {
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [reloadNonce, setReloadNonce] = useState(0);

  return (
    <AlertDialog
      open={props.target !== null}
      onOpenChange={(open) => {
        if (!open && !isSubmitting) {
          props.onOpenChange(false);
        }
      }}
    >
      <AlertDialogPopup>
        {props.target !== null ? (
          <DeleteProjectFolderDialogBody
            key={`${props.workspaceRoot}:${props.target.path}:${String(reloadNonce)}`}
            environmentId={props.environmentId}
            workspaceRoot={props.workspaceRoot}
            target={props.target}
            isSubmitting={isSubmitting}
            onSubmittingChange={setIsSubmitting}
            onRetry={() => setReloadNonce((count) => count + 1)}
            onClose={() => props.onOpenChange(false)}
            onDeleted={props.onDeleted}
          />
        ) : null}
      </AlertDialogPopup>
    </AlertDialog>
  );
}
