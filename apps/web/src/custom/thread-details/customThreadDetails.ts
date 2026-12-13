/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom thread details items and block labels */
import type { Msg } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";

interface CustomThreadDetailsLabel {
  readonly customLabel: string;
}

export type ThreadDetailsLabel = string | Msg | CustomThreadDetailsLabel;

export const CUSTOM_THREAD_DETAILS_ITEMS = [
  {
    id: "custom:mcpTools",
    label: { customLabel: "工具" } as const,
    defaultVisible: true,
  },
] as const;

export const CUSTOM_THREAD_DETAILS_BLOCKS = [
  {
    id: "custom:mcpTools",
    group: null,
    label: { customLabel: "工具" } as const,
  },
] as const;

export function resolveThreadDetailsLabel(
  label: ThreadDetailsLabel,
  resolve: MessageResolver,
): string {
  return typeof label === "object" && label !== null && "customLabel" in label
    ? label.customLabel
    : resolve(label);
}
