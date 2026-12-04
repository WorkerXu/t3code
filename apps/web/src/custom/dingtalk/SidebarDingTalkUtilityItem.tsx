/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom DingTalk sidebar utility button */
import { MessageSquareDotIcon } from "lucide-react";

import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { SidebarMenuButton, SidebarMenuItem } from "../../components/ui/sidebar";
import type { DingTalkAtMeSummaryData } from "../workbench/api";
import { useDingTalkAtMeBadge } from "./useDingTalkAtMeBadge";

const DINGTALK_UTILITY_LABEL = "钉钉";
const MAX_TOOLTIP_CONVERSATIONS = 3;

function formatDingTalkAtMeTooltip(summary: DingTalkAtMeSummaryData): string {
  if (!summary.authenticated || summary.count <= 0) {
    return DINGTALK_UTILITY_LABEL;
  }
  const titles = summary.conversations
    .map((item) => item.title.trim())
    .filter((title) => title.length > 0);
  if (titles.length === 0) {
    return `${DINGTALK_UTILITY_LABEL} · ${summary.count} 个会话 @了你`;
  }
  const visibleTitles = titles.slice(0, MAX_TOOLTIP_CONVERSATIONS);
  const joined = visibleTitles.join("、");
  const suffix = summary.count > visibleTitles.length ? ` 等 ${summary.count} 个会话` : "";
  return `${DINGTALK_UTILITY_LABEL} · ${summary.count} 个会话 @了你：${joined}${suffix}`;
}

export function SidebarDingTalkUtilityItem({
  environmentId,
  onClick,
}: {
  environmentId: string;
  onClick: () => void;
}) {
  const summary = useDingTalkAtMeBadge(environmentId);
  const count = summary.authenticated ? summary.count : 0;
  const tooltipLabel = formatDingTalkAtMeTooltip(summary);
  const badgeText = count > 9 ? "9+" : String(count);

  return (
    <SidebarMenuItem className="shrink-0">
      <SharedTooltipTrigger
        render={
          <SidebarMenuButton
            aria-label={tooltipLabel}
            className="relative overflow-visible"
            onClick={onClick}
            size="icon"
          >
            <MessageSquareDotIcon />
            {count > 0 ? (
              <span
                aria-label={`${count} 个会话 @了你`}
                className="pointer-events-none absolute top-0 right-0 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-destructive px-1 text-3xs leading-none font-semibold text-white tabular-nums ring-2 ring-sidebar"
                data-dingtalk-at-me-badge={String(count)}
              >
                {badgeText}
              </span>
            ) : null}
          </SidebarMenuButton>
        }
        label={tooltipLabel}
      />
    </SidebarMenuItem>
  );
}
