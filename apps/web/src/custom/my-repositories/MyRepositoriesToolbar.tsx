/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom my-repositories toolbar */
import { AlertCircleIcon, RefreshCwIcon, Settings2Icon } from "lucide-react";

import { Button } from "../../components/ui/button";
import { Spinner } from "../../components/ui/spinner";
import type { RepositorySearchResultData, RepositorySourceFilter } from "./api";

export interface MyRepositoriesToolbarProps {
  readonly sourceFilter: RepositorySourceFilter;
  readonly onSourceFilterChange: (next: RepositorySourceFilter) => void;
  readonly data: RepositorySearchResultData | null;
  readonly isLoading: boolean;
  readonly isRefreshing: boolean;
  readonly isSearchingRemote?: boolean;
  readonly error: string | null;
  readonly onRefresh: () => void;
  readonly onOpenGitLabConfig: () => void;
}

const SOURCE_TABS: ReadonlyArray<{
  readonly value: RepositorySourceFilter;
  readonly label: string;
}> = [
  { value: "all", label: "全部" },
  { value: "github", label: "GitHub" },
  { value: "gitlab", label: "GitLab" },
];

export function MyRepositoriesToolbar({
  sourceFilter,
  onSourceFilterChange,
  data,
  isLoading,
  isRefreshing,
  isSearchingRemote = false,
  error,
  onRefresh,
  onOpenGitLabConfig,
}: MyRepositoriesToolbarProps) {
  const githubStatus = data?.sources.github ?? null;
  const gitlabStatus = data?.sources.gitlab ?? null;
  const gitlabNeedsToken = gitlabStatus?.needsToken === true;
  const gitlabHasError = gitlabStatus?.status === "error" && !gitlabNeedsToken;
  const githubHasError =
    githubStatus !== null &&
    (githubStatus.status === "error" || githubStatus.status === "unconfigured");

  const countFor = (value: RepositorySourceFilter): number | null => {
    if (!data) return null;
    if (value === "github") return data.sources.github.totalCached;
    if (value === "gitlab") return data.sources.gitlab.totalCached;
    return data.sources.github.totalCached + data.sources.gitlab.totalCached;
  };

  const keepInputFocus = (event: React.MouseEvent) => {
    event.preventDefault();
  };

  return (
    <div className="shrink-0 border-b border-border/70 px-3 py-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div
          className="inline-flex items-center gap-0.5 rounded-lg border border-border bg-muted/60 p-0.5"
          role="tablist"
          aria-label="仓库来源筛选"
        >
          {SOURCE_TABS.map((tab) => {
            const selected = sourceFilter === tab.value;
            const count = countFor(tab.value);
            return (
              <button
                key={tab.value}
                type="button"
                role="tab"
                aria-selected={selected}
                onMouseDown={keepInputFocus}
                onClick={() => {
                  onSourceFilterChange(tab.value);
                }}
                className={
                  selected
                    ? "inline-flex h-6 items-center rounded-md bg-primary/12 px-2.5 text-xs font-medium text-primary ring-1 ring-primary/35 transition-colors"
                    : "inline-flex h-6 items-center rounded-md px-2.5 text-xs text-muted-foreground transition-colors hover:bg-accent/70 hover:text-foreground"
                }
              >
                <span>{tab.label}</span>
                {count !== null && count > 0 ? (
                  <span
                    className={
                      selected
                        ? "ms-1 text-2xs font-medium text-primary/80"
                        : "ms-1 text-2xs text-muted-foreground"
                    }
                  >
                    {count}
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>

        <div className="flex items-center gap-1">
          {isSearchingRemote ? (
            <span
              role="status"
              className="inline-flex items-center gap-1 px-1.5 text-2xs text-muted-foreground"
            >
              <Spinner className="size-3" />
              <span>远端搜索中</span>
            </span>
          ) : null}
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={isLoading || isRefreshing}
            onMouseDown={keepInputFocus}
            onClick={onRefresh}
            aria-label="刷新仓库列表"
          >
            {isRefreshing || isLoading ? (
              <Spinner className="size-3.5" />
            ) : (
              <RefreshCwIcon className="size-3.5" />
            )}
            <span>刷新</span>
          </Button>
          <Button
            type="button"
            size="xs"
            variant={gitlabNeedsToken ? "warning-outline" : "ghost"}
            onMouseDown={keepInputFocus}
            onClick={onOpenGitLabConfig}
          >
            <Settings2Icon className="size-3.5" />
            <span>{gitlabNeedsToken ? "配置 GitLab" : "GitLab 配置"}</span>
          </Button>
        </div>
      </div>

      {error ? (
        <div
          role="alert"
          className="mt-2 flex items-center gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive"
        >
          <AlertCircleIcon className="size-3.5 shrink-0" />
          <span className="min-w-0 flex-1">{error}</span>
        </div>
      ) : null}

      {gitlabNeedsToken && sourceFilter !== "github" ? (
        <div className="mt-2 flex items-center justify-between gap-2 rounded-md border border-warning/35 bg-warning/10 px-2.5 py-1.5 text-xs text-foreground">
          <span className="min-w-0 flex-1 text-muted-foreground">
            {gitlabStatus?.host || "内网 GitLab"} 未配置只读 Token
          </span>
          <Button
            type="button"
            size="xs"
            variant="outline"
            onMouseDown={keepInputFocus}
            onClick={onOpenGitLabConfig}
          >
            配置
          </Button>
        </div>
      ) : null}

      {gitlabHasError && sourceFilter !== "github" ? (
        <div
          role="alert"
          className="mt-2 flex items-center justify-between gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive"
        >
          <span className="min-w-0 flex-1">
            内网 GitLab 异常：{gitlabStatus?.errorMessage ?? "请检查 Mac SSH 连接与 Token。"}
          </span>
          <Button
            type="button"
            size="xs"
            variant="outline"
            onMouseDown={keepInputFocus}
            onClick={onOpenGitLabConfig}
          >
            检查配置
          </Button>
        </div>
      ) : null}

      {githubHasError && sourceFilter !== "gitlab" ? (
        <div
          role="alert"
          className="mt-2 flex items-center gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive"
        >
          <AlertCircleIcon className="size-3.5 shrink-0" />
          <span className="min-w-0 flex-1">
            GitHub 异常：{githubStatus?.errorMessage ?? "请确认本机 gh CLI 已登录。"}
          </span>
        </div>
      ) : null}
    </div>
  );
}
