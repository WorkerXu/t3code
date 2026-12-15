import { describe, expect, it, vi } from "vite-plus/test";

import { resolveExternalWebLinkHref, showExternalLinkContextMenu } from "./externalLinkContextMenu";

describe("external chat link context menu", () => {
  it.each([
    [
      "https://example.com/docs?topic=security#links",
      "https://example.com/docs?topic=security#links",
    ],
  ])("resolves the safe external web-link href for %s as %s", (href, expected) => {
    expect(resolveExternalWebLinkHref(href)).toBe(expected);
  });

  it.each([
    "javascript:alert(document.domain)",
    " \nJaVaScRiPt:alert(document.domain)",
    "/relative/path",
  ])("rejects unsafe external web-link href %s", (href) => {
    expect(resolveExternalWebLinkHref(href)).toBeNull();
  });

  it("appends extraItems at the end of the menu and invokes onSelect when chosen", async () => {
    const onScrape = vi.fn();
    const onCrawl = vi.fn();
    const showContextMenu = vi.fn(async () => "extra-crawl");
    const reportFailure = vi.fn();

    await showExternalLinkContextMenu({
      href: "https://docs.example.com/guide",
      position: { x: 24, y: 48 },
      canOpenInPreview: true,
      extraItems: [
        {
          id: "extra-scrape",
          label: "Quick scrape",
          separatorBefore: true,
          onSelect: onScrape,
        },
        {
          id: "extra-crawl",
          label: "Crawl site",
          onSelect: onCrawl,
        },
      ],
      showContextMenu,
      openInPreview: vi.fn(async () => undefined),
      openExternal: vi.fn(async () => undefined),
      copyLink: vi.fn(async () => undefined),
      reportFailure,
    });

    expect(showContextMenu).toHaveBeenCalledTimes(1);
    const [items] = showContextMenu.mock.calls[0] as unknown as [
      readonly { id: string; label: string; separatorBefore?: boolean }[],
    ];
    expect(items.map((item) => item.id)).toEqual([
      "open-in-preview",
      "open-external",
      "copy-link",
      "extra-scrape",
      "extra-crawl",
    ]);
    expect(items[3]?.separatorBefore).toBe(true);
    expect(onScrape).not.toHaveBeenCalled();
    expect(onCrawl).toHaveBeenCalledExactlyOnceWith("https://docs.example.com/guide");
    expect(reportFailure).not.toHaveBeenCalled();
  });

  it("reports failures thrown by an extraItem action", async () => {
    const boom = new Error("extra action failed");
    const reportFailure = vi.fn();

    await showExternalLinkContextMenu({
      href: "https://docs.example.com/guide",
      position: { x: 10, y: 20 },
      extraItems: [
        {
          id: "extra-fail",
          label: "Fail action",
          onSelect: async () => {
            throw boom;
          },
        },
      ],
      showContextMenu: vi.fn(async () => "extra-fail"),
      openInPreview: vi.fn(async () => undefined),
      openExternal: vi.fn(async () => undefined),
      copyLink: vi.fn(async () => undefined),
      reportFailure,
    });

    expect(reportFailure).toHaveBeenCalledExactlyOnceWith("external-link-extra-action", boom);
  });
});
