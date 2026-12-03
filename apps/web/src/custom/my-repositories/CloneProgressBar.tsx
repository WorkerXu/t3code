/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom clone progress bar */
import type { GitLabCloneProgressData } from "./api";

export const INITIAL_GITLAB_CLONE_PROGRESS: GitLabCloneProgressData = {
  stage: "connecting",
  stageLabel: "连接仓库",
  stagePercent: null,
  overallPercent: 0,
  transferred: null,
  speed: null,
  elapsedMs: 0,
};

export interface CloneProgressBarProps {
  readonly progress: GitLabCloneProgressData;
  readonly onCancel?: () => void;
  readonly cancelling?: boolean;
  readonly className?: string;
}

export function CloneProgressBar({
  progress,
  onCancel,
  cancelling = false,
  className,
}: CloneProgressBarProps) {
  const clampedPercent = Math.max(0, Math.min(100, Math.round(progress.overallPercent)));
  const barWidth = clampedPercent === 0 ? 6 : Math.max(6, clampedPercent);

  const metaParts: string[] = [`${String(clampedPercent)}%`];
  if (progress.transferred) metaParts.push(progress.transferred);
  if (progress.speed) metaParts.push(progress.speed);

  return (
    <div className={className ? `flex flex-col gap-1.5 ${className}` : "flex flex-col gap-1.5"}>
      <div className="flex items-center justify-between gap-2 text-xs">
        <span className="min-w-0 truncate font-medium text-foreground">{progress.stageLabel}</span>
        <div className="flex shrink-0 items-center gap-2">
          <span className="tabular-nums text-muted-foreground">{metaParts.join(" · ")}</span>
          {onCancel ? (
            <button
              type="button"
              disabled={cancelling}
              onClick={onCancel}
              className="cursor-pointer text-xs font-medium text-muted-foreground transition-colors hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
            >
              {cancelling ? "取消中…" : "取消"}
            </button>
          ) : null}
        </div>
      </div>
      <div
        role="progressbar"
        aria-label={progress.stageLabel}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={clampedPercent}
        className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
      >
        <div
          className="h-full rounded-full bg-primary transition-[width] duration-300 ease-out"
          style={{ width: `${String(barWidth)}%` }}
        />
      </div>
    </div>
  );
}
