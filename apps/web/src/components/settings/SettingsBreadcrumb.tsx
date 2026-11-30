import { msg, useGT, useMessages } from "gt-react";

import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
} from "../WorkspaceBreadcrumb";
import { SETTINGS_SECTION_LABELS } from "./settingsSearch";

const SETTINGS_LABEL = msg("Settings");

const SETTINGS_BREADCRUMB_LABELS: Readonly<Record<string, string>> = {
  ...SETTINGS_SECTION_LABELS,
  "/settings/diagnostics": msg("Diagnostics"),
  "/settings/open-source-licenses": msg("Open source licenses"),
};

const WORKBENCH_BREADCRUMB_LABELS: Readonly<Record<string, string>> = {
  "/settings/model-service": "模型服务",
  "/settings/jarvis": "Jarvis",
};

function settingsBreadcrumbLabel(pathname: string): { text: string; raw: boolean } | null {
  const normalizedPathname = pathname.replace(/\/+$/, "") || "/";
  const workbenchLabel = WORKBENCH_BREADCRUMB_LABELS[normalizedPathname];
  if (workbenchLabel) return { text: workbenchLabel, raw: true };
  const label = SETTINGS_BREADCRUMB_LABELS[normalizedPathname];
  return label ? { text: label, raw: false } : null;
}

export function SettingsBreadcrumb({ pathname }: { pathname: string }) {
  const gt = useGT();
  const m = useMessages();
  const sectionLabel = settingsBreadcrumbLabel(pathname);

  return (
    <WorkspaceBreadcrumb ariaLabel={gt("Settings breadcrumb")}>
      {sectionLabel ? (
        <>
          <WorkspaceBreadcrumbItem>{m(SETTINGS_LABEL)}</WorkspaceBreadcrumbItem>
          <WorkspaceBreadcrumbSeparator />
        </>
      ) : null}
      <WorkspaceBreadcrumbItem current className="truncate">
        {sectionLabel
          ? sectionLabel.raw
            ? sectionLabel.text
            : m(sectionLabel.text)
          : m(SETTINGS_LABEL)}
      </WorkspaceBreadcrumbItem>
    </WorkspaceBreadcrumb>
  );
}
