import type { ContextMenuItem } from "@t3tools/contracts";
import { msg } from "gt-react";

import { m } from "../../i18n/messages";

type ExternalLinkContextMenuAction =
  | "open-in-preview"
  | "open-external"
  | "copy-link"
  | "link-to-thread"
  | "unlink-from-thread";

export interface ExternalLinkExtraContextMenuItem {
  readonly id: string;
  readonly label: string;
  readonly separatorBefore?: boolean;
  readonly onSelect: (href: string) => Promise<void> | void;
}

type ExternalLinkContextMenuFailureOperation =
  | "show-link-context-menu"
  | "open-link-in-preview"
  | "open-link-external"
  | "copy-link"
  | "link-pull-request-to-thread"
  | "unlink-pull-request-from-thread"
  | "external-link-extra-action";

const FAILURE_OPERATION_BY_ACTION = {
  "open-in-preview": "open-link-in-preview",
  "open-external": "open-link-external",
  "copy-link": "copy-link",
  "link-to-thread": "link-pull-request-to-thread",
  "unlink-from-thread": "unlink-pull-request-from-thread",
} as const satisfies Record<ExternalLinkContextMenuAction, ExternalLinkContextMenuFailureOperation>;

const EXTERNAL_LINK_CONTEXT_MENU_ITEMS = [
  { id: "open-in-preview", label: msg("Open in integrated browser") },
  { id: "open-external", label: msg("Open in system browser") },
  { id: "copy-link", label: msg("Copy Link") },
] as const satisfies readonly ContextMenuItem<ExternalLinkContextMenuAction>[];

function externalLinkContextMenuItems(options: {
  readonly canOpenInPreview: boolean;
  readonly threadLinkAction?: "link-to-thread" | "unlink-from-thread" | undefined;
  readonly extraItems?: readonly ExternalLinkExtraContextMenuItem[] | undefined;
}): readonly ContextMenuItem<string>[] {
  const baseItems: ContextMenuItem<string>[] = (
    options.canOpenInPreview
      ? EXTERNAL_LINK_CONTEXT_MENU_ITEMS
      : EXTERNAL_LINK_CONTEXT_MENU_ITEMS.filter((item) => item.id !== "open-in-preview")
  ).map((item) => ({ id: item.id, label: m(item.label) }));
  const items: ContextMenuItem<string>[] =
    options.threadLinkAction === undefined
      ? baseItems
      : [
          {
            id: options.threadLinkAction,
            label:
              options.threadLinkAction === "link-to-thread"
                ? m(msg("Link to thread"))
                : m(msg("Unlink from thread")),
          },
          ...baseItems,
        ];
  if (!options.extraItems || options.extraItems.length === 0) return items;
  return [
    ...items,
    ...options.extraItems.map((item) => ({
      id: item.id,
      label: item.label,
      ...(item.separatorBefore !== undefined ? { separatorBefore: item.separatorBefore } : {}),
    })),
  ];
}

interface ShowExternalLinkContextMenuOptions {
  readonly href: string;
  readonly position: { readonly x: number; readonly y: number };
  readonly canOpenInPreview?: boolean;
  readonly threadLinkAction?: "link-to-thread" | "unlink-from-thread" | undefined;
  readonly extraItems?: readonly ExternalLinkExtraContextMenuItem[] | undefined;
  readonly showContextMenu: (
    items: readonly ContextMenuItem<string>[],
    position: { readonly x: number; readonly y: number },
  ) => Promise<string | null>;
  readonly openInPreview: (href: string) => Promise<void>;
  readonly openExternal: (href: string) => Promise<void>;
  readonly copyLink: (href: string) => Promise<unknown>;
  readonly updateThreadLink?: (href: string, linked: boolean) => Promise<void>;
  readonly reportFailure: (
    operation: ExternalLinkContextMenuFailureOperation,
    cause: unknown,
  ) => void;
}

function resolveExternalWebLink(href: string | null | undefined): URL | null {
  if (!href) return null;
  try {
    const url = new URL(href.startsWith("//") ? `https:${href}` : href);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url;
  } catch {
    return null;
  }
}

export function resolveExternalWebLinkHref(href: string | null | undefined): string | null {
  return resolveExternalWebLink(href)?.href ?? null;
}

export function resolveExternalWebLinkHost(href: string | undefined): string | null {
  return resolveExternalWebLink(href)?.hostname || null;
}

export async function showExternalLinkContextMenu({
  href,
  position,
  canOpenInPreview = true,
  threadLinkAction,
  extraItems,
  showContextMenu,
  openInPreview,
  openExternal,
  copyLink,
  updateThreadLink,
  reportFailure,
}: ShowExternalLinkContextMenuOptions): Promise<void> {
  let action: string | null;
  try {
    action = await showContextMenu(
      externalLinkContextMenuItems({ canOpenInPreview, threadLinkAction, extraItems }),
      position,
    );
  } catch (cause) {
    reportFailure("show-link-context-menu", cause);
    return;
  }

  try {
    if (action === "open-in-preview") {
      await openInPreview(href);
    } else if (action === "open-external") {
      await openExternal(href);
    } else if (action === "copy-link") {
      await copyLink(href);
    } else if (action === "link-to-thread" || action === "unlink-from-thread") {
      await updateThreadLink?.(href, action === "link-to-thread");
    } else if (action !== null && extraItems) {
      const matchedExtra = extraItems.find((item) => item.id === action);
      if (matchedExtra) {
        await matchedExtra.onSelect(href);
      }
    }
  } catch (cause) {
    if (action) {
      const operation: ExternalLinkContextMenuFailureOperation =
        action in FAILURE_OPERATION_BY_ACTION
          ? FAILURE_OPERATION_BY_ACTION[action as ExternalLinkContextMenuAction]
          : "external-link-extra-action";
      reportFailure(operation, cause);
    }
  }
}
