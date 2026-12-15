/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom Slack companion summary polling */
import { useEffect } from "react";

import { fetchSlackSummary, type SlackSummaryResponse } from "../workbench/api";
import { useSlackCompanionStore } from "./slackCompanionStore";

const SUMMARY_POLL_INTERVAL_MS = 20_000;

export function formatSlackSummaryTooltip(
  summary: SlackSummaryResponse | null,
  shortcutHint: string,
): string {
  if (summary?.configured && summary.hasUnread) {
    const unreadNames: string[] = [];
    if (summary.muse.hasUnread) unreadNames.push("Muse");
    if (summary.dot.hasUnread) unreadNames.push("Dot");
    const who = unreadNames.length > 0 ? unreadNames.join(" / ") : "Muse / Dot";
    return `Slack 伴随聊 · ${who} 有新回复（${shortcutHint}）`;
  }
  return `Slack 伴随聊（${shortcutHint}）`;
}

export function useSlackSummaryPolling(
  environmentId: string | null,
  options: { readonly paused?: boolean } = {},
): SlackSummaryResponse | null {
  const paused = options.paused === true;
  const summary = useSlackCompanionStore((state) => state.summary);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls local Sidecar /slack/summary every 20s while the dock is collapsed to drive the unread indicator dot
  useEffect(() => {
    if (!environmentId || paused) return;

    let active = true;
    let inflight: AbortController | null = null;

    const poll = () => {
      if (!active) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      inflight?.abort();
      const controller = new AbortController();
      inflight = controller;
      void fetchSlackSummary(environmentId, controller.signal)
        .then((next) => {
          if (!active || inflight !== controller) return;
          useSlackCompanionStore.getState().setSummary(next);
        })
        .catch(() => {
          // Ignore transient polling failures; next interval or dock open retries cleanly.
        });
    };

    poll();
    const intervalId = window.setInterval(poll, SUMMARY_POLL_INTERVAL_MS);
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        poll();
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      active = false;
      inflight?.abort();
      window.clearInterval(intervalId);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [environmentId, paused]);

  return summary;
}
