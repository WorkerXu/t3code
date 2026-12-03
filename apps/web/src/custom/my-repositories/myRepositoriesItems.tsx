/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom my-repositories palette items */
import { SourceControlProviderKind, type EnvironmentId } from "@t3tools/contracts";
import { BookMarkedIcon } from "lucide-react";

import {
  ITEM_ICON_CLASS,
  type CommandPaletteActionItem,
  type CommandPaletteGroup,
} from "../../components/CommandPalette.logic";
import { remoteProjectSourceIcon } from "../../components/CommandPaletteAddProject";
import type { RepositoryEntryData, RepositoryVisibility } from "./api";
import { getDistinctRepoDisplayName } from "./fuzzy";

export const MY_REPOSITORIES_INPUT_PLACEHOLDER = "搜索仓库...";

function myRepositoriesSourceItemValue(environmentId: EnvironmentId): string {
  return `action:add-project:${environmentId}:my-repositories`;
}

export function buildMyRepositoriesSourceItem(input: {
  readonly environmentId: EnvironmentId;
  readonly onSelect: () => void;
}): CommandPaletteActionItem {
  return {
    kind: "action",
    value: myRepositoriesSourceItemValue(input.environmentId),
    searchTerms: [
      "my repositories",
      "my repos",
      "repos",
      "github",
      "gitlab",
      "xianghuanji",
      "clone",
      "我的仓库",
      "搜索",
      "内网",
    ],
    title: "我的仓库",
    description: "搜索 GitHub / GitLab",
    icon: <BookMarkedIcon className={ITEM_ICON_CLASS} />,
    keepOpen: true,
    run: async () => {
      input.onSelect();
    },
  };
}

const VISIBILITY_LABELS: Record<RepositoryVisibility, string> = {
  private: "私有",
  internal: "内部",
  public: "公开",
};

function formatRepoUpdatedAt(iso: string | null): string | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  const diffMin = Math.max(0, Math.floor((Date.now() - ms) / 60_000));
  if (diffMin < 1) return "刚刚更新";
  if (diffMin < 60) return `${String(diffMin)} 分钟前`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${String(diffHour)} 小时前`;
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 30) return `${String(diffDay)} 天前`;
  const date = new Date(ms);
  return `${String(date.getFullYear())}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

export function buildMyRepositoryResultGroups(input: {
  readonly items: readonly RepositoryEntryData[];
  readonly totalMatched: number;
  readonly query: string;
  readonly onSelect: (repo: RepositoryEntryData) => void;
}): CommandPaletteGroup[] {
  if (input.items.length === 0) return [];

  const truncatedSuffix =
    input.items.length < input.totalMatched ? `，显示前 ${String(input.items.length)} 个` : "";
  const groupLabel =
    input.query.trim().length > 0
      ? `匹配到 ${String(input.totalMatched)} 个仓库${truncatedSuffix}`
      : `我的仓库（共 ${String(input.totalMatched)} 个${truncatedSuffix}）`;

  const actionItems: CommandPaletteActionItem[] = input.items.map((repo) => {
    const updated = formatRepoUpdatedAt(repo.updatedAt);
    const distinctDisplayName = getDistinctRepoDisplayName(repo);
    const transportText = repo.cloneTransport === "mac-ssh" ? "经 Mac SSH" : null;
    const descriptionParts = [repo.description.trim() || null, transportText, updated].filter(
      (part): part is string => part !== null,
    );

    return {
      kind: "action",
      value: `my-repo:${repo.id}`,
      searchTerms: [
        repo.fullName,
        repo.name,
        ...(distinctDisplayName ? [distinctDisplayName] : []),
        repo.owner,
        repo.description,
        repo.source,
        repo.host,
      ],
      title: distinctDisplayName ? `${repo.fullName} · ${distinctDisplayName}` : repo.fullName,
      description: descriptionParts.join(" · "),
      icon: remoteProjectSourceIcon(SourceControlProviderKind.make(repo.source), ITEM_ICON_CLASS),
      titleTrailingContent: (
        <span className="ms-auto flex shrink-0 items-center gap-1.5 text-2xs text-muted-foreground">
          <span className="rounded bg-muted px-1.5 py-0.5 font-medium">
            {repo.source === "github" ? "GitHub" : "GitLab"}
          </span>
          <span className="rounded border border-border/80 px-1.5 py-0.5">
            {VISIBILITY_LABELS[repo.visibility]}
          </span>
          {repo.archived ? (
            <span className="rounded border border-warning/40 px-1.5 py-0.5 text-warning">
              已归档
            </span>
          ) : null}
        </span>
      ),
      keepOpen: true,
      run: async () => {
        input.onSelect(repo);
      },
    };
  });

  return [
    {
      value: "my-repositories:results",
      label: groupLabel,
      items: actionItems,
    },
  ];
}

export function myRepositoriesEmptyMessage(input: {
  readonly isLoading: boolean;
  readonly query: string;
}): string {
  if (input.isLoading) return "加载仓库中...";
  if (input.query.trim().length > 0) return "没有匹配的仓库";
  return "暂无仓库";
}

export function describeCustomCloneTransport(repo: RepositoryEntryData): string {
  return repo.cloneTransport === "mac-ssh" ? `${repo.sshUrl}（经 Mac SSH）` : repo.webUrl;
}
