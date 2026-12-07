/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom worktree Git safety status and quick actions panel */
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import {
  AlertCircleIcon,
  AlertTriangleIcon,
  CheckCircle2Icon,
  CloudUploadIcon,
  GitBranchIcon,
  GitCommitIcon,
} from "lucide-react";
import { useState } from "react";

import { PullRequestGlyph } from "../../components/pullRequest/pullRequestIcons";

import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Spinner } from "../../components/ui/spinner";
import {
  mergeWorktreeToDefault,
  WorktreeApiError,
  type WorktreeCommitPreviewData,
  type WorktreeRepoGitSafetyData,
} from "./api";
import { refreshWorktreeVcsStatus, runNativeWorktreeGitAction } from "./quickActions";

type QuickActionKind = "commit_push" | "commit" | "push" | "merge";

type QuickActionFeedback =
  | { readonly kind: "success"; readonly message: string }
  | { readonly kind: "warning"; readonly message: string }
  | {
      readonly kind: "error";
      readonly message: string;
      readonly conflictFiles?: readonly string[];
    };

interface WorktreeGitSafetyPanelProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly repo: WorktreeRepoGitSafetyData;
  readonly showDirtyFiles?: boolean;
  readonly showRepoHeader?: boolean;
  readonly disabled?: boolean;
  readonly onBusyChange?: (busy: boolean) => void;
  readonly onActionCompleted: () => Promise<void> | void;
}

function sameCommitList(
  left: readonly WorktreeCommitPreviewData[],
  right: readonly WorktreeCommitPreviewData[],
): boolean {
  if (left.length !== right.length) return false;
  return left.every((item, index) => item.sha === right[index]?.sha);
}

function readConflictFiles(error: unknown): readonly string[] | undefined {
  if (!(error instanceof WorktreeApiError)) return undefined;
  const raw = error.details?.conflictFiles;
  if (!Array.isArray(raw)) return undefined;
  const files = raw.filter(
    (entry): entry is string => typeof entry === "string" && entry.length > 0,
  );
  return files.length > 0 ? files : undefined;
}

function formatCleanSummary(repo: WorktreeRepoGitSafetyData): string {
  const defaultBranch = repo.defaultBranch ?? "main";
  if (repo.hasRemote && repo.isMergedIntoDefaultBranch === true) {
    return `已提交、已推送并合并到 ${defaultBranch}`;
  }
  if (!repo.hasRemote && repo.isMergedIntoDefaultBranch === true) {
    return `已提交并合并到 ${defaultBranch}`;
  }
  if (repo.hasRemote) {
    return "工作区干净且已推送";
  }
  return "工作区干净";
}

function CommitPreviewList(props: {
  readonly title: string;
  readonly totalCount: number;
  readonly commits: readonly WorktreeCommitPreviewData[];
}) {
  if (props.commits.length === 0) return null;
  return (
    <div className="space-y-1">
      <p className="text-xs font-medium text-muted-foreground">{props.title}</p>
      <div className="rounded-md border bg-background/80 px-2.5 py-1.5 text-xs text-muted-foreground">
        {props.commits.map((commit) => (
          <div key={commit.sha} className="flex items-baseline gap-2 py-0.5">
            <span className="shrink-0 font-mono text-foreground">{commit.shortSha}</span>
            <span className="min-w-0 flex-1 truncate">{commit.subject || "(无提交说明)"}</span>
          </div>
        ))}
        {props.totalCount > props.commits.length ? (
          <div className="pt-0.5 text-muted-foreground/80">
            … 还有 {props.totalCount - props.commits.length} 个提交
          </div>
        ) : null}
      </div>
    </div>
  );
}

function FeedbackBanner(props: { readonly feedback: QuickActionFeedback }) {
  const { feedback } = props;
  if (feedback.kind === "success") {
    return (
      <div className="flex items-start gap-2 rounded-md border border-success/30 bg-success/8 px-2.5 py-1.5 text-xs text-success-foreground">
        <CheckCircle2Icon className="mt-0.5 size-3.5 shrink-0" aria-hidden />
        <span className="min-w-0 flex-1 leading-relaxed">{feedback.message}</span>
      </div>
    );
  }
  if (feedback.kind === "warning") {
    return (
      <div className="flex items-start gap-2 rounded-md border border-warning/30 bg-warning/8 px-2.5 py-1.5 text-xs text-warning-foreground">
        <AlertTriangleIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden />
        <span className="min-w-0 flex-1 leading-relaxed">{feedback.message}</span>
      </div>
    );
  }
  return (
    <div className="space-y-1.5 rounded-md border border-destructive/30 bg-destructive/8 px-2.5 py-2 text-xs text-destructive-foreground">
      <div className="flex items-start gap-2">
        <AlertCircleIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden />
        <span className="min-w-0 flex-1 leading-relaxed">{feedback.message}</span>
      </div>
      {feedback.conflictFiles && feedback.conflictFiles.length > 0 ? (
        <div className="space-y-1">
          <p className="font-medium">冲突文件</p>
          <div className="max-h-24 overflow-y-auto rounded-sm border bg-background/80 px-2 py-1 font-mono text-xs text-muted-foreground">
            {feedback.conflictFiles.map((filePath) => (
              <div key={filePath} className="truncate">
                {filePath}
              </div>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  );
}

export function WorktreeGitSafetyPanel(props: WorktreeGitSafetyPanelProps) {
  const {
    environmentId,
    threadId,
    repo,
    showDirtyFiles = false,
    showRepoHeader = false,
    disabled = false,
  } = props;
  const [activeAction, setActiveAction] = useState<QuickActionKind | null>(null);
  const [feedback, setFeedback] = useState<QuickActionFeedback | null>(null);

  const isBusy = activeAction !== null;
  const controlsDisabled = disabled || isBusy;

  const finishRefresh = async () => {
    await props.onActionCompleted();
  };

  const handleNativeAction = async (kind: "commit" | "commit_push" | "push") => {
    if (controlsDisabled) return;
    setActiveAction(kind);
    setFeedback(null);
    props.onBusyChange?.(true);
    try {
      const outcome = await runNativeWorktreeGitAction({
        environmentId,
        threadId,
        worktreePath: repo.worktreePath,
        repositoryPath: repo.repositoryPath,
        action: kind,
        expectedBranch: repo.branch,
      });
      if (!outcome.ok) {
        setFeedback({ kind: "error", message: outcome.message });
        return;
      }
      const successMessage =
        kind === "commit_push"
          ? "已完成提交并推送。"
          : kind === "commit"
            ? "已完成提交改动。"
            : "已推送到远端。";
      setFeedback({ kind: "success", message: successMessage });
      await finishRefresh();
    } finally {
      setActiveAction(null);
      props.onBusyChange?.(false);
    }
  };

  const handleMergeToDefault = async () => {
    if (controlsDisabled || !repo.canMergeToDefault) return;
    setActiveAction("merge");
    setFeedback(null);
    props.onBusyChange?.(true);
    try {
      const result = await mergeWorktreeToDefault({
        environmentId,
        threadId,
        worktreePath: repo.worktreePath,
        repositoryPath: repo.repositoryPath,
        push: repo.hasRemote,
      });
      await refreshWorktreeVcsStatus({
        environmentId,
        worktreePath: repo.worktreePath,
        repositoryPath: repo.repositoryPath,
      });
      if (result.pushError !== null) {
        setFeedback({
          kind: "warning",
          message: `本地已合并到 ${result.defaultBranch}，但推送失败：${result.pushError}`,
        });
      } else if (result.alreadyMerged) {
        setFeedback({
          kind: "success",
          message: result.pushed
            ? `分支提交已在 ${result.defaultBranch} 中，并已同步推送。`
            : `分支提交已在 ${result.defaultBranch} 中。`,
        });
      } else if (result.pushed) {
        setFeedback({
          kind: "success",
          message: `已合并到 ${result.defaultBranch} 并推送。`,
        });
      } else {
        setFeedback({
          kind: "success",
          message: `已本地合并到 ${result.defaultBranch}。`,
        });
      }
      await finishRefresh();
    } catch (error: unknown) {
      const conflictFiles = readConflictFiles(error);
      setFeedback({
        kind: "error",
        message: error instanceof Error ? error.message : String(error),
        ...(conflictFiles ? { conflictFiles } : {}),
      });
    } finally {
      setActiveAction(null);
      props.onBusyChange?.(false);
    }
  };

  const defaultBranchLabel = repo.defaultBranch ?? "main";

  if (!repo.hasWarnings) {
    return (
      <div className="space-y-2 rounded-lg border border-success/30 bg-success/8 px-3 py-2 text-xs">
        <div className="flex flex-wrap items-center gap-2 text-success-foreground">
          <CheckCircle2Icon className="size-4 shrink-0" aria-hidden />
          {showRepoHeader ? (
            <span className="font-medium text-foreground">{repo.repositoryName}</span>
          ) : null}
          {showRepoHeader && repo.isProjectRoot ? (
            <Badge variant="secondary" size="sm">
              主仓库
            </Badge>
          ) : null}
          {showRepoHeader && repo.branch ? (
            <Badge variant="outline" size="sm">
              <GitBranchIcon />
              {repo.branch}
            </Badge>
          ) : null}
          <span className="min-w-0 flex-1 font-medium">{formatCleanSummary(repo)}</span>
          {!repo.hasRemote ? (
            <Badge variant="secondary" size="sm">
              无远端
            </Badge>
          ) : null}
        </div>
        {repo.fetchError !== null ? (
          <p className="text-xs text-warning-foreground">{repo.fetchError}</p>
        ) : null}
        {feedback !== null ? <FeedbackBanner feedback={feedback} /> : null}
      </div>
    );
  }

  const showCommitButton = repo.dirtyCount > 0;
  const showPushButton = repo.dirtyCount === 0 && repo.unpushedCommitCount > 0 && repo.hasRemote;
  const showMergeButton = repo.dirtyCount === 0 && repo.isMergedIntoDefaultBranch === false;
  const showCombinedCommits =
    repo.unpushedCommits.length > 0 &&
    repo.isMergedIntoDefaultBranch === false &&
    sameCommitList(repo.unpushedCommits, repo.unmergedCommits);

  return (
    <div className="space-y-2.5 rounded-lg border border-warning/30 bg-warning/8 px-3 py-2.5 text-xs">
      {showRepoHeader ? (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="font-medium text-sm text-foreground">{repo.repositoryName}</span>
          {repo.isProjectRoot ? (
            <Badge variant="secondary" size="sm">
              主仓库
            </Badge>
          ) : null}
          {repo.branch ? (
            <Badge variant="outline" size="sm">
              <GitBranchIcon />
              {repo.branch}
            </Badge>
          ) : null}
        </div>
      ) : null}

      <div className="flex flex-wrap items-center gap-1.5">
        {repo.inProgressOperation !== null ? (
          <Badge variant="error" size="sm">
            进行中：{repo.inProgressOperation}
          </Badge>
        ) : null}
        {repo.branch === null && repo.headSha !== null ? (
          <Badge variant="warning" size="sm">
            游离 HEAD
          </Badge>
        ) : null}
        {repo.dirtyCount > 0 ? (
          <Badge variant="error" size="sm">
            未提交 {repo.dirtyCount} 项
          </Badge>
        ) : null}
        {repo.unpushedCommitCount > 0 ? (
          <Badge variant="warning" size="sm">
            {repo.noUpstreamBranch
              ? `未推送 ${repo.unpushedCommitCount} 个提交（无上游）`
              : `未推送 ${repo.unpushedCommitCount} 个提交`}
          </Badge>
        ) : null}
        {repo.isMergedIntoDefaultBranch === false && repo.defaultBranch !== null ? (
          <Badge variant="warning" size="sm">
            未合并到 {repo.defaultBranch}（{repo.unmergedCommitCount} 个提交）
          </Badge>
        ) : null}
        {!repo.hasRemote ? (
          <Badge variant="secondary" size="sm">
            无远端
          </Badge>
        ) : null}
      </div>

      {repo.fetchError !== null ? (
        <div className="flex items-start gap-1.5 text-warning-foreground">
          <AlertTriangleIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden />
          <span className="min-w-0 flex-1 leading-relaxed">{repo.fetchError}</span>
        </div>
      ) : null}

      {showDirtyFiles && repo.dirtyCount > 0 ? (
        <div className="max-h-28 overflow-y-auto rounded-md border bg-background/80 px-2.5 py-1.5 font-mono text-xs text-muted-foreground">
          {repo.dirtyFiles.map((file) => (
            <div key={`${file.status}:${file.path}`} className="flex gap-2 truncate">
              <span className="w-5 shrink-0 font-semibold text-destructive-foreground">
                {file.status}
              </span>
              <span className="min-w-0 flex-1 truncate">{file.path}</span>
            </div>
          ))}
          {repo.dirtyCount > repo.dirtyFiles.length ? (
            <div className="pt-1 text-muted-foreground/80">
              … 还有 {repo.dirtyCount - repo.dirtyFiles.length} 项未展开
            </div>
          ) : null}
        </div>
      ) : null}

      {showCombinedCommits ? (
        <CommitPreviewList
          title={`未推送且未合并到 ${defaultBranchLabel} 的提交`}
          totalCount={Math.max(repo.unpushedCommitCount, repo.unmergedCommitCount)}
          commits={repo.unpushedCommits}
        />
      ) : (
        <>
          {repo.unpushedCommits.length > 0 ? (
            <CommitPreviewList
              title="未推送提交"
              totalCount={repo.unpushedCommitCount}
              commits={repo.unpushedCommits}
            />
          ) : null}
          {repo.isMergedIntoDefaultBranch === false && repo.unmergedCommits.length > 0 ? (
            <CommitPreviewList
              title={`未合并到 ${defaultBranchLabel} 的提交`}
              totalCount={repo.unmergedCommitCount}
              commits={repo.unmergedCommits}
            />
          ) : null}
        </>
      )}

      {showCommitButton || showPushButton || showMergeButton ? (
        <div className="space-y-1.5 pt-0.5">
          <div className="flex flex-wrap items-center gap-2">
            {showCommitButton ? (
              <Button
                variant="outline"
                size="xs"
                disabled={controlsDisabled}
                onClick={() => void handleNativeAction(repo.hasRemote ? "commit_push" : "commit")}
              >
                {activeAction === "commit_push" || activeAction === "commit" ? (
                  <Spinner />
                ) : repo.hasRemote ? (
                  <CloudUploadIcon />
                ) : (
                  <GitCommitIcon />
                )}
                {repo.hasRemote ? "提交并推送" : "提交改动"}
              </Button>
            ) : null}

            {showPushButton ? (
              <Button
                variant="outline"
                size="xs"
                disabled={controlsDisabled}
                onClick={() => void handleNativeAction("push")}
              >
                {activeAction === "push" ? <Spinner /> : <CloudUploadIcon />}
                推送
              </Button>
            ) : null}

            {showMergeButton ? (
              <Button
                variant="outline"
                size="xs"
                disabled={controlsDisabled || !repo.canMergeToDefault}
                title={
                  !repo.canMergeToDefault && repo.mergeBlockedReason
                    ? repo.mergeBlockedReason
                    : undefined
                }
                onClick={() => void handleMergeToDefault()}
              >
                {activeAction === "merge" ? <Spinner /> : <PullRequestGlyph.merged />}
                {repo.hasRemote
                  ? `合并到 ${defaultBranchLabel} 并推送`
                  : `合并到 ${defaultBranchLabel}`}
              </Button>
            ) : null}
          </div>

          {showMergeButton && !repo.canMergeToDefault && repo.mergeBlockedReason !== null ? (
            <p className="text-xs text-muted-foreground">{repo.mergeBlockedReason}</p>
          ) : null}
        </div>
      ) : null}

      {feedback !== null ? <FeedbackBanner feedback={feedback} /> : null}
    </div>
  );
}
