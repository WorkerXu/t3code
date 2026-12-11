import { createFileRoute } from "@tanstack/react-router";

import { DingTalkPage } from "../custom/dingtalk/DingTalkPage";

export const Route = createFileRoute("/_chat/dingtalk")({
  validateSearch: (search: Record<string, unknown>): { conversationId?: string } => {
    const raw = typeof search.conversationId === "string" ? search.conversationId.trim() : "";
    return raw ? { conversationId: raw } : {};
  },
  component: DingTalkRoutePage,
});

function DingTalkRoutePage() {
  const search = Route.useSearch();
  return (
    <DingTalkPage
      {...(search.conversationId ? { initialConversationId: search.conversationId } : {})}
    />
  );
}
