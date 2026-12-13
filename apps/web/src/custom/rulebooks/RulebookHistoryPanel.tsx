/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom workbench rulebooks UI */
import {
  AlertCircleIcon,
  GitCommitHorizontalIcon,
  RefreshCwIcon,
  RotateCcwIcon,
} from "lucide-react";
import { useEffect, useState } from "react";

import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Spinner } from "../../components/ui/spinner";
import { stackedThreadToast, toastManager } from "../../components/ui/toast";
import { cn } from "../../lib/utils";
import { WorkbenchApiError } from "../workbench/api";
import {
  fetchRulebookCommitDiff,
  fetchRulebooksHistory,
  isRulebooksAbortError,
  rollbackRulebooks,
  type RulebookCommitDiff,
  type RulebookCommitEntry,
} from "./api";
import { formatRulebookShortTime } from "./rulebooksHelpers";

interface RulebookHistoryPanelProps {
  readonly environmentId: string;
  readonly packId: string;
  readonly onRolledBack: () => void;
}

interface HistoryLoadState {
  readonly key: string;
  readonly commits: readonly RulebookCommitEntry[];
  readonly error: string | null;
}

interface DiffLoadState {
  readonly key: string;
  readonly diff: RulebookCommitDiff | null;
  readonly error: string | null;
}

function diffLineClass(line: string): string {
  if (line.startsWith("+") && !line.startsWith("+++")) {
    return "bg-success/10 text-success-foreground";
  }
  if (line.startsWith("-") && !line.startsWith("---")) {
    return "bg-destructive/10 text-destructive";
  }
  if (line.startsWith("@@")) {
    return "bg-info/10 text-info-foreground";
  }
  return "text-foreground/85";
}

export function RulebookHistoryPanel({
  environmentId,
  packId,
  onRolledBack,
}: RulebookHistoryPanelProps) {
  const [scope, setScope] = useState<"pack" | "all">("pack");
  const [reloadNonce, setReloadNonce] = useState(0);
  const [historyState, setHistoryState] = useState<HistoryLoadState | null>(null);
  const [selectedSha, setSelectedSha] = useState<string | null>(null);
  const [diffState, setDiffState] = useState<DiffLoadState | null>(null);
  const [confirmRollbackSha, setConfirmRollbackSha] = useState<string | null>(null);
  const [rollingBack, setRollingBack] = useState(false);

  const historyKey = `${environmentId}\0${scope === "pack" ? packId : "*"}\0${String(reloadNonce)}`;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads Git commit history for the current rulebook pack or entire repository
  useEffect(() => {
    const controller = new AbortController();
    void fetchRulebooksHistory(
      {
        environmentId,
        ...(scope === "pack" ? { packId } : {}),
        limit: 30,
      },
      controller.signal,
    )
      .then((res) => {
        if (controller.signal.aborted) return;
        setHistoryState({ key: historyKey, commits: res.commits, error: null });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted || isRulebooksAbortError(error)) return;
        setHistoryState({
          key: historyKey,
          commits: [],
          error: error instanceof WorkbenchApiError ? error.message : "读取提交历史失败。",
        });
      });
    return () => {
      controller.abort();
    };
  }, [environmentId, packId, scope, historyKey]);

  const historyLoading = historyState === null || historyState.key !== historyKey;
  const historyError = historyState?.key === historyKey ? historyState.error : null;
  const commits = historyState?.key === historyKey ? historyState.commits : [];

  const effectiveSha =
    selectedSha !== null && commits.some((commit) => commit.sha === selectedSha)
      ? selectedSha
      : (commits[0]?.sha ?? null);

  const diffKey = effectiveSha ? `${environmentId}\0${effectiveSha}` : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads stat and unified diff whenever the selected Git commit changes
  useEffect(() => {
    if (!effectiveSha || !diffKey) return;
    const controller = new AbortController();
    void fetchRulebookCommitDiff({ environmentId, sha: effectiveSha }, controller.signal)
      .then((diff) => {
        if (controller.signal.aborted) return;
        setDiffState({ key: diffKey, diff, error: null });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted || isRulebooksAbortError(error)) return;
        setDiffState({
          key: diffKey,
          diff: null,
          error: error instanceof WorkbenchApiError ? error.message : "读取提交差异失败。",
        });
      });
    return () => {
      controller.abort();
    };
  }, [environmentId, effectiveSha, diffKey]);

  const diffLoading = diffKey !== null && (diffState === null || diffState.key !== diffKey);
  const diffError = diffKey !== null && diffState?.key === diffKey ? diffState.error : null;
  const diffData = diffKey !== null && diffState?.key === diffKey ? diffState.diff : null;

  const handleRollback = async (sha: string) => {
    if (rollingBack) return;
    setRollingBack(true);
    try {
      const result = await rollbackRulebooks({
        environmentId,
        sha,
        ...(scope === "pack" ? { packId } : {}),
      });
      setRollingBack(false);
      setConfirmRollbackSha(null);
      setReloadNonce((n) => n + 1);
      toastManager.add(
        stackedThreadToast({
          type: result.changed ? "success" : "info",
          title: result.changed ? `已回滚至 ${result.shortSha}` : "内容与目标版本一致，无需变更",
          ...(result.commitSha ? { description: `新提交 ${result.commitSha.slice(0, 7)}` } : {}),
        }),
      );
      if (result.changed) {
        onRolledBack();
      }
    } catch (error: unknown) {
      setRollingBack(false);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "回滚失败",
          description: error instanceof Error ? error.message : "请稍后重试。",
        }),
      );
    }
  };

  const diffLines = diffData?.diff ? diffData.diff.split("\n") : [];

  return (
    <div
      data-rulebook-history-panel="true"
      className="flex min-h-0 flex-1 flex-col overflow-hidden"
    >
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/60 px-5 py-2.5">
        <div className="flex items-center gap-1 rounded-lg bg-muted/50 p-0.5">
          <button
            type="button"
            onClick={() => {
              setScope("pack");
              setConfirmRollbackSha(null);
            }}
            className={cn(
              "rounded-md px-2.5 py-1 text-xs transition-colors",
              scope === "pack"
                ? "bg-background font-medium text-foreground shadow-xs"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            当前规范包
          </button>
          <button
            type="button"
            onClick={() => {
              setScope("all");
              setConfirmRollbackSha(null);
            }}
            className={cn(
              "rounded-md px-2.5 py-1 text-xs transition-colors",
              scope === "all"
                ? "bg-background font-medium text-foreground shadow-xs"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            整仓历史
          </button>
        </div>

        <Button
          type="button"
          size="icon-xs"
          variant="ghost"
          aria-label="刷新提交历史"
          onClick={() => setReloadNonce((n) => n + 1)}
        >
          <RefreshCwIcon className="size-3.5" />
        </Button>
      </div>

      {historyLoading ? (
        <div className="flex flex-1 items-center justify-center gap-2 text-xs text-muted-foreground">
          <Spinner size="xs" aria-hidden="true" />
          <span>正在读取提交历史…</span>
        </div>
      ) : historyError ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-xs text-destructive">
          <div role="alert" className="flex items-center gap-1.5">
            <AlertCircleIcon className="size-4 shrink-0" aria-hidden="true" />
            <span>{historyError}</span>
          </div>
          <Button
            type="button"
            size="xs"
            variant="outline"
            onClick={() => setReloadNonce((n) => n + 1)}
          >
            重试
          </Button>
        </div>
      ) : commits.length === 0 ? (
        <div className="flex flex-1 items-center justify-center p-6 text-xs text-muted-foreground">
          暂无提交记录
        </div>
      ) : (
        <div className="grid min-h-0 flex-1 grid-cols-1 divide-y divide-border/60 overflow-hidden lg:grid-cols-12 lg:divide-x lg:divide-y-0">
          {/* Commit list */}
          <div className="flex min-h-40 flex-col overflow-y-auto bg-muted/15 p-2 lg:col-span-5">
            <div className="flex flex-col gap-1">
              {commits.map((commit) => {
                const selected = commit.sha === effectiveSha;
                const formattedDate = formatRulebookShortTime(commit.date);
                return (
                  <button
                    key={commit.sha}
                    type="button"
                    data-rulebook-commit-sha={commit.sha}
                    onClick={() => {
                      setSelectedSha(commit.sha);
                      setConfirmRollbackSha(null);
                    }}
                    className={cn(
                      "flex w-full flex-col gap-1 rounded-lg px-2.5 py-2 text-left transition-colors",
                      selected
                        ? "bg-background text-foreground shadow-xs ring-1 ring-border/70"
                        : "hover:bg-muted/60",
                    )}
                  >
                    <div className="flex items-center gap-1.5">
                      <GitCommitHorizontalIcon
                        className="size-3.5 shrink-0 text-muted-foreground"
                        aria-hidden="true"
                      />
                      <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
                        {commit.message}
                      </span>
                    </div>
                    <div className="flex items-center gap-1.5 text-2xs text-muted-foreground">
                      <span className="font-mono">{commit.shortSha}</span>
                      <span>·</span>
                      <span className="truncate">{commit.author}</span>
                      {formattedDate ? (
                        <span className="ml-auto shrink-0 tabular-nums">{formattedDate}</span>
                      ) : null}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Diff preview & rollback */}
          <div className="flex min-h-0 flex-col overflow-hidden lg:col-span-7">
            {diffLoading ? (
              <div className="flex flex-1 items-center justify-center gap-2 text-xs text-muted-foreground">
                <Spinner size="xs" aria-hidden="true" />
                <span>正在加载差异…</span>
              </div>
            ) : diffError ? (
              <div role="alert" className="p-5 text-xs text-destructive">
                {diffError}
              </div>
            ) : diffData ? (
              <>
                <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border/60 px-4 py-2.5">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="font-mono text-xs font-medium text-foreground">
                        {diffData.shortSha}
                      </span>
                      <span className="truncate text-xs text-foreground">{diffData.message}</span>
                      {diffData.truncated ? (
                        <Badge variant="warning" size="sm">
                          已截断
                        </Badge>
                      ) : null}
                    </div>
                  </div>
                  {confirmRollbackSha === diffData.sha ? (
                    <div className="flex shrink-0 items-center gap-1.5">
                      <span className="text-2xs text-muted-foreground">
                        前向生成新提交，不改写历史
                      </span>
                      <Button
                        type="button"
                        size="xs"
                        variant="destructive"
                        disabled={rollingBack}
                        onClick={() => void handleRollback(diffData.sha)}
                      >
                        {rollingBack ? <Spinner size="xs" aria-hidden="true" /> : null}
                        确认回滚
                      </Button>
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        disabled={rollingBack}
                        onClick={() => setConfirmRollbackSha(null)}
                      >
                        取消
                      </Button>
                    </div>
                  ) : (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={rollingBack}
                      onClick={() => setConfirmRollbackSha(diffData.sha)}
                    >
                      <RotateCcwIcon className="size-3.5" aria-hidden="true" />
                      回滚到此版本
                    </Button>
                  )}
                </div>

                <div className="min-h-0 flex-1 overflow-y-auto p-4">
                  {diffData.stat ? (
                    <pre
                      data-rulebook-commit-stat="true"
                      className="mb-3 overflow-x-auto rounded-lg border border-border/70 bg-muted/30 p-3 font-mono text-2xs leading-relaxed text-muted-foreground"
                    >
                      {diffData.stat}
                    </pre>
                  ) : null}
                  {diffLines.length > 0 ? (
                    <div
                      data-rulebook-commit-diff="true"
                      className="overflow-x-auto rounded-lg border border-border/70 bg-card font-mono text-2xs leading-5"
                    >
                      {diffLines.map((line, index) => (
                        <div
                          key={`${diffData.sha}:${String(index)}`}
                          className={cn("px-3 whitespace-pre", diffLineClass(line))}
                        >
                          {line || " "}
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div className="py-8 text-center text-xs text-muted-foreground">
                      该提交无文本差异
                    </div>
                  )}
                </div>
              </>
            ) : null}
          </div>
        </div>
      )}
    </div>
  );
}
