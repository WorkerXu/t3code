import { createFileRoute } from "@tanstack/react-router";

import { DingTalkPage } from "../custom/dingtalk/DingTalkPage";

export const Route = createFileRoute("/_chat/dingtalk")({
  component: DingTalkPage,
});
