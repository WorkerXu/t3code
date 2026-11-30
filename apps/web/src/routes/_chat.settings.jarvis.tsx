import { createFileRoute } from "@tanstack/react-router";

import { JarvisSettingsPanel } from "../custom/workbench/settings/JarvisSettingsPanel";

export const Route = createFileRoute("/_chat/settings/jarvis")({
  component: JarvisSettingsPanel,
});
