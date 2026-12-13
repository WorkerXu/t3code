import { createFileRoute } from "@tanstack/react-router";

import { RulebooksPage } from "../custom/rulebooks/RulebooksPage";

export const Route = createFileRoute("/_chat/rulebooks")({
  component: RulebooksPage,
});
