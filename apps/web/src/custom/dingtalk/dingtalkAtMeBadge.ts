import type { DingTalkAtMeSummaryData } from "../workbench/api";

const DINGTALK_UTILITY_LABEL = "钉钉";
const MAX_TOOLTIP_CONVERSATIONS = 3;

function resolveBadgeCounts(summary: DingTalkAtMeSummaryData): {
  readonly directCount: number;
  readonly atMeCount: number;
} {
  if (!summary.authenticated || summary.count <= 0) {
    return { directCount: 0, atMeCount: 0 };
  }
  if (typeof summary.directCount === "number" || typeof summary.atMeCount === "number") {
    const directCount = Math.max(0, Math.min(summary.count, Math.floor(summary.directCount ?? 0)));
    const atMeCount = Math.max(
      0,
      Math.min(
        summary.count - directCount,
        Math.floor(summary.atMeCount ?? summary.count - directCount),
      ),
    );
    return { directCount, atMeCount };
  }
  const hintDirect = summary.conversations.filter((item) => item.singleChat === true).length;
  if (hintDirect > 0 && summary.conversations.length >= summary.count) {
    return { directCount: hintDirect, atMeCount: Math.max(0, summary.count - hintDirect) };
  }
  return { directCount: 0, atMeCount: summary.count };
}

export function formatDingTalkBadgeCount(count: number): string {
  return count > 9 ? "9+" : String(count);
}

export function formatDingTalkBadgePhrase(summary: DingTalkAtMeSummaryData): string {
  const { directCount, atMeCount } = resolveBadgeCounts(summary);
  if (directCount > 0 && atMeCount > 0) {
    return `${directCount} 个单聊、${atMeCount} 个 @了你`;
  }
  if (directCount > 0) {
    return `${directCount} 个未读单聊`;
  }
  return `${summary.count} 个会话 @了你`;
}

export function formatDingTalkAtMeTooltip(summary: DingTalkAtMeSummaryData): string {
  if (!summary.authenticated || summary.count <= 0) {
    return DINGTALK_UTILITY_LABEL;
  }
  const phrase = formatDingTalkBadgePhrase(summary);
  const titles = summary.conversations
    .map((item) => item.title.trim())
    .filter((title) => title.length > 0);
  if (titles.length === 0) {
    return `${DINGTALK_UTILITY_LABEL} · ${phrase}`;
  }
  const visibleTitles = titles.slice(0, MAX_TOOLTIP_CONVERSATIONS);
  const joined = visibleTitles.join("、");
  const suffix = summary.count > visibleTitles.length ? ` 等 ${summary.count} 个会话` : "";
  return `${DINGTALK_UTILITY_LABEL} · ${phrase}：${joined}${suffix}`;
}
