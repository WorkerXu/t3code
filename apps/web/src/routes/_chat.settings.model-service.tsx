import { createFileRoute } from "@tanstack/react-router";

import { ModelServiceSettingsPanel } from "../custom/workbench/settings/ModelServiceSettingsPanel";

export const Route = createFileRoute("/_chat/settings/model-service")({
  component: ModelServiceSettingsPanel,
});
