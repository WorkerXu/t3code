/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom chat web link library crawl actions */
import { CheckIcon, FileDownIcon, GlobeIcon, LibraryBigIcon } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import type { ExternalLinkExtraContextMenuItem } from "../../components/chat/externalLinkContextMenu";
import { Button } from "../../components/ui/button";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { Spinner } from "../../components/ui/spinner";
import { stackedThreadToast, toastManager } from "../../components/ui/toast";
import { cn } from "../../lib/utils";
import {
  WorkbenchApiError,
  fetchLibraryCrawlJobs,
  startLibraryCrawl,
  type LibraryCrawlJobData,
} from "../workbench/api";

export const CHAT_WEB_CRAWL_DEFAULT_FOLDER = "网页抓取";

const MAX_PUBLIC_URL_LENGTH = 2_048;
const CRAWL_POLL_INTERVAL_MS = 1_500;
const CRAWL_POLL_MAX_ATTEMPTS = 30;
const POPOVER_ESTIMATED_WIDTH_PX = 224;
const POPOVER_ESTIMATED_HEIGHT_PX = 84;
const POPOVER_GAP_PX = 6;
const VIEWPORT_MARGIN_PX = 8;

const activePolledCrawlJobIds = new Set<string>();

function isBlockedIpv4Octets(a: number, b: number, c: number, d: number): boolean {
  if (
    !Number.isInteger(a) ||
    !Number.isInteger(b) ||
    !Number.isInteger(c) ||
    !Number.isInteger(d) ||
    a < 0 ||
    a > 255 ||
    b < 0 ||
    b > 255 ||
    c < 0 ||
    c > 255 ||
    d < 0 ||
    d > 255
  ) {
    return true;
  }
  if (a === 0) return true;
  if (a === 10) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a >= 224) return true;
  return false;
}

function parseIpv4Octets(host: string): readonly [number, number, number, number] | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/u.test(part)) return null;
    const value = Number(part);
    if (!Number.isInteger(value) || value < 0 || value > 255) return null;
    nums.push(value);
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function parseIpv6Words(rawHost: string): readonly number[] | null {
  if (rawHost.includes("%")) return null;
  let host = rawHost;
  const lastColon = host.lastIndexOf(":");
  if (lastColon !== -1 && host.slice(lastColon + 1).includes(".")) {
    const octets = parseIpv4Octets(host.slice(lastColon + 1));
    if (!octets) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    host = `${host.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = host.split("::");
  if (halves.length > 2) return null;

  const parseGroups = (segment: string): number[] | null => {
    if (segment === "") return [];
    const groups = segment.split(":");
    const parsed: number[] = [];
    for (const group of groups) {
      if (!/^[0-9a-f]{1,4}$/iu.test(group)) return null;
      parsed.push(Number.parseInt(group, 16));
    }
    return parsed;
  };

  const left = parseGroups(halves[0] ?? "");
  if (!left) return null;
  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }
  const right = parseGroups(halves[1] ?? "");
  if (!right) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isBlockedIpv6(host: string): boolean {
  const words = parseIpv6Words(host);
  if (!words || words.length !== 8) return true;
  const w0 = words[0]!;
  const w1 = words[1]!;
  const w2 = words[2]!;
  const w3 = words[3]!;
  const w4 = words[4]!;
  const w5 = words[5]!;
  const w6 = words[6]!;
  const w7 = words[7]!;

  const firstSevenZero =
    w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0 && w6 === 0;
  if (firstSevenZero && (w7 === 0 || w7 === 1)) return true;

  if ((w0 & 0xfe00) === 0xfc00) return true;
  if ((w0 & 0xffc0) === 0xfe80) return true;
  if ((w0 & 0xff00) === 0xff00) return true;

  if (w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0xffff) {
    return isBlockedIpv4Octets((w6 >> 8) & 0xff, w6 & 0xff, (w7 >> 8) & 0xff, w7 & 0xff);
  }
  if (w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0) {
    return isBlockedIpv4Octets((w6 >> 8) & 0xff, w6 & 0xff, (w7 >> 8) & 0xff, w7 & 0xff);
  }
  if (w0 === 0x0064 && w1 === 0xff9b && w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0) {
    return isBlockedIpv4Octets((w6 >> 8) & 0xff, w6 & 0xff, (w7 >> 8) & 0xff, w7 & 0xff);
  }

  return false;
}

export function isCrawlablePublicWebUrl(rawHref: string | null | undefined): string | null {
  if (typeof rawHref !== "string") return null;
  const trimmed = rawHref.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_PUBLIC_URL_LENGTH ||
    /[\u0000-\u001f\u007f]/u.test(trimmed)
  ) {
    return null;
  }

  const candidate =
    trimmed.startsWith("//") && !trimmed.startsWith("///") ? `https:${trimmed}` : trimmed;

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (parsed.username !== "" || parsed.password !== "") return null;

  let host = parsed.hostname.toLowerCase().replace(/\.+$/u, "");
  if (host.startsWith("[") && host.endsWith("]")) {
    host = host.slice(1, -1);
  }
  if (!host) return null;

  if (
    host === "localhost" ||
    host === "ip6-localhost" ||
    host === "ip6-loopback" ||
    host === "home.arpa" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".home.arpa")
  ) {
    return null;
  }

  if (host.includes(":")) {
    return isBlockedIpv6(host) ? null : parsed.toString();
  }

  const ipv4Octets = parseIpv4Octets(host);
  if (ipv4Octets) {
    return isBlockedIpv4Octets(ipv4Octets[0], ipv4Octets[1], ipv4Octets[2], ipv4Octets[3])
      ? null
      : parsed.toString();
  }

  if (!host.includes(".") || host.startsWith(".") || host.includes("..")) {
    return null;
  }

  return parsed.toString();
}

function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function crawlDoneTitle(job: LibraryCrawlJobData): string {
  const folderLabel = job.folder || CHAT_WEB_CRAWL_DEFAULT_FOLDER;
  if (job.mode === "crawl" && job.savedFiles > 0) {
    return `整站抓取已完成，共入库 ${job.savedFiles} 篇（${folderLabel}）`;
  }
  return `已抓取并存入资料库（${folderLabel}）`;
}

async function pollCrawlJobUntilSettled(
  environmentId: string,
  initialJob: LibraryCrawlJobData,
  startedToastId?: ReturnType<typeof toastManager.add>,
): Promise<void> {
  if (activePolledCrawlJobIds.has(initialJob.jobId)) return;
  activePolledCrawlJobIds.add(initialJob.jobId);
  try {
    for (let attempt = 0; attempt < CRAWL_POLL_MAX_ATTEMPTS; attempt += 1) {
      await waitMs(CRAWL_POLL_INTERVAL_MS);
      let jobs: readonly LibraryCrawlJobData[];
      try {
        const result = await fetchLibraryCrawlJobs(environmentId);
        jobs = result.jobs;
      } catch {
        continue;
      }
      const matched = jobs.find((item) => item.jobId === initialJob.jobId);
      if (!matched) return;
      if (matched.state === "done") {
        if (startedToastId !== undefined) toastManager.close(startedToastId);
        toastManager.add(
          stackedThreadToast({
            type: "success",
            title: crawlDoneTitle(matched),
            description: matched.url,
            timeout: 4_000,
          }),
        );
        return;
      }
      if (matched.state === "error") {
        if (startedToastId !== undefined) toastManager.close(startedToastId);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: matched.error || "网页抓取失败。",
            description: matched.url,
            timeout: 5_000,
          }),
        );
        return;
      }
      if (matched.state === "cancelled") {
        if (startedToastId !== undefined) toastManager.close(startedToastId);
        return;
      }
    }
  } finally {
    activePolledCrawlJobIds.delete(initialJob.jobId);
  }
}

export function notifyLibraryCrawlJobStarted(
  environmentId: string,
  job: LibraryCrawlJobData,
): void {
  const folderLabel = job.folder || CHAT_WEB_CRAWL_DEFAULT_FOLDER;
  if (job.state === "done") {
    toastManager.add(
      stackedThreadToast({
        type: "success",
        title: crawlDoneTitle(job),
        description: job.url,
        timeout: 4_000,
      }),
    );
    return;
  }
  if (job.state === "error") {
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: job.error || "网页抓取失败。",
        description: job.url,
        timeout: 5_000,
      }),
    );
    return;
  }
  if (job.state === "cancelled") {
    return;
  }
  const startedToastId = toastManager.add(
    stackedThreadToast({
      type: "info",
      title:
        job.mode === "crawl"
          ? `已开始整站抓取入库（${folderLabel}）`
          : `已开始抓取网页入库（${folderLabel}）`,
      description: job.url,
      timeout: 4_000,
    }),
  );
  void pollCrawlJobUntilSettled(environmentId, job, startedToastId);
}

export async function quickScrapeUrlToLibrary(
  environmentId: string,
  url: string,
): Promise<{ readonly ok: true; readonly job: LibraryCrawlJobData } | { readonly ok: false }> {
  const normalizedUrl = isCrawlablePublicWebUrl(url);
  if (!normalizedUrl) {
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: "仅支持抓取公网 http/https 网页链接。",
        timeout: 4_000,
      }),
    );
    return { ok: false };
  }

  const startedToastId = toastManager.add(
    stackedThreadToast({
      type: "info",
      title: `已开始抓取网页入库（${CHAT_WEB_CRAWL_DEFAULT_FOLDER}）`,
      description: normalizedUrl,
      timeout: 4_000,
    }),
  );

  try {
    const { job } = await startLibraryCrawl(environmentId, {
      url: normalizedUrl,
      mode: "scrape",
      folder: CHAT_WEB_CRAWL_DEFAULT_FOLDER,
    });

    if (job.state === "done") {
      toastManager.close(startedToastId);
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: crawlDoneTitle(job),
          description: job.url || normalizedUrl,
          timeout: 4_000,
        }),
      );
      return { ok: true, job };
    }

    if (job.state === "error") {
      toastManager.close(startedToastId);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: job.error || "网页抓取失败。",
          description: job.url || normalizedUrl,
          timeout: 5_000,
        }),
      );
      return { ok: false };
    }

    if (job.state === "cancelled") {
      toastManager.close(startedToastId);
      return { ok: false };
    }

    void pollCrawlJobUntilSettled(environmentId, job, startedToastId);
    return { ok: true, job };
  } catch (error) {
    toastManager.close(startedToastId);
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: error instanceof WorkbenchApiError ? error.message : "抓取网页存入资料库失败。",
        description: normalizedUrl,
        timeout: 5_000,
      }),
    );
    return { ok: false };
  }
}

export function buildLibraryWebLinkContextMenuItems({
  href,
  environmentId,
  isLocalWorkbenchReachable,
  onOpenCrawlDialog,
}: {
  readonly href: string | null | undefined;
  readonly environmentId: string | null;
  readonly isLocalWorkbenchReachable: boolean;
  readonly onOpenCrawlDialog: (url: string, mode: "scrape" | "crawl") => void;
}): readonly ExternalLinkExtraContextMenuItem[] {
  if (!isLocalWorkbenchReachable || !environmentId) return [];
  const normalizedUrl = isCrawlablePublicWebUrl(href);
  if (!normalizedUrl) return [];
  return [
    {
      id: "save-to-library-scrape",
      label: "一键单页存入资料库",
      separatorBefore: true,
      onSelect: async () => {
        await quickScrapeUrlToLibrary(environmentId, normalizedUrl);
      },
    },
    {
      id: "save-to-library-crawl",
      label: "抓取到资料库（可选整站）…",
      onSelect: () => {
        onOpenCrawlDialog(normalizedUrl, "crawl");
      },
    },
  ];
}

interface PopoverAnchorState {
  readonly left: number;
  readonly top: number;
  readonly anchorTop: number;
  readonly anchorBottom: number;
  readonly anchorLeft: number;
}

function computeMenuPosition(
  anchor: { readonly left: number; readonly top: number; readonly bottom: number },
  menuWidth: number,
  menuHeight: number,
): { readonly left: number; readonly top: number } {
  const viewportWidth = window.innerWidth;
  const viewportHeight = window.innerHeight;
  const maxLeft = Math.max(VIEWPORT_MARGIN_PX, viewportWidth - menuWidth - VIEWPORT_MARGIN_PX);
  const left = Math.min(Math.max(VIEWPORT_MARGIN_PX, anchor.left), maxLeft);
  const fitsBelow =
    anchor.bottom + POPOVER_GAP_PX + menuHeight <= viewportHeight - VIEWPORT_MARGIN_PX;
  const fitsAbove = anchor.top - POPOVER_GAP_PX - menuHeight >= VIEWPORT_MARGIN_PX;
  const top =
    fitsBelow || !fitsAbove
      ? Math.max(
          VIEWPORT_MARGIN_PX,
          Math.min(
            anchor.bottom + POPOVER_GAP_PX,
            viewportHeight - menuHeight - VIEWPORT_MARGIN_PX,
          ),
        )
      : Math.max(VIEWPORT_MARGIN_PX, anchor.top - POPOVER_GAP_PX - menuHeight);
  return { left, top };
}

export function ChatWebLinkLibraryTrigger({
  url,
  environmentId,
  onOpenCrawlDialog,
}: {
  readonly url: string;
  readonly environmentId: string;
  readonly onOpenCrawlDialog: (url: string, mode: "scrape" | "crawl") => void;
}) {
  const [status, setStatus] = useState<"idle" | "saving" | "submitted">("idle");
  const [menuAnchor, setMenuAnchor] = useState<PopoverAnchorState | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const mountedRef = useRef(true);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks component unmount so in-flight quick scrape responses do not update state on an unmounted trigger
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const menuOpen = menuAnchor !== null;
  const closeMenu = () => setMenuAnchor(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clamps the portaled popover coordinates against measured DOM bounds to prevent viewport overflow
  useLayoutEffect(() => {
    if (!menuAnchor || !menuRef.current) return;
    const rect = menuRef.current.getBoundingClientRect();
    const clamped = computeMenuPosition(
      {
        left: menuAnchor.anchorLeft,
        top: menuAnchor.anchorTop,
        bottom: menuAnchor.anchorBottom,
      },
      rect.width || POPOVER_ESTIMATED_WIDTH_PX,
      rect.height || POPOVER_ESTIMATED_HEIGHT_PX,
    );
    menuRef.current.style.left = `${clamped.left}px`;
    menuRef.current.style.top = `${clamped.top}px`;
  }, [menuAnchor]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to Escape, outside pointer clicks, scroll, and resize to dismiss the portaled link action menu
  useEffect(() => {
    if (!menuOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setMenuAnchor(null);
        buttonRef.current?.focus({ preventScroll: true });
        return;
      }
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        const items = menuRef.current?.querySelectorAll<HTMLButtonElement>(
          'button[role="menuitem"]:not(:disabled)',
        );
        if (!items || items.length === 0) return;
        event.preventDefault();
        const activeIndex = [...items].findIndex((item) => item === document.activeElement);
        const nextIndex =
          event.key === "ArrowDown"
            ? (activeIndex + 1 + items.length) % items.length
            : (activeIndex - 1 + items.length) % items.length;
        items[nextIndex]?.focus({ preventScroll: true });
      }
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (menuRef.current?.contains(target) || buttonRef.current?.contains(target)) return;
      setMenuAnchor(null);
    };
    const onScroll = (event: Event) => {
      const target = event.target;
      if (target instanceof Node && menuRef.current?.contains(target)) return;
      setMenuAnchor(null);
    };
    const onResize = () => {
      setMenuAnchor(null);
    };

    window.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onResize);
    };
  }, [menuOpen]);

  const openMenu = () => {
    const rect = buttonRef.current?.getBoundingClientRect();
    if (!rect) return;
    const initial = computeMenuPosition(
      { left: rect.left, top: rect.top, bottom: rect.bottom },
      POPOVER_ESTIMATED_WIDTH_PX,
      POPOVER_ESTIMATED_HEIGHT_PX,
    );
    setMenuAnchor({
      left: initial.left,
      top: initial.top,
      anchorTop: rect.top,
      anchorBottom: rect.bottom,
      anchorLeft: rect.left,
    });
  };

  const handleQuickScrape = async () => {
    if (status === "saving") return;
    closeMenu();
    setStatus("saving");
    const result = await quickScrapeUrlToLibrary(environmentId, url);
    if (!mountedRef.current) return;
    setStatus(result.ok ? "submitted" : "idle");
  };

  const tooltipLabel =
    status === "saving"
      ? "正在抓取网页入库…"
      : status === "submitted"
        ? "已提交网页入库"
        : "抓取到资料库";

  const keepVisible = menuOpen || status !== "idle";

  const popoverMenu =
    menuAnchor !== null ? (
      <div
        ref={menuRef}
        role="menu"
        aria-label="抓取网页到资料库"
        data-markdown-copy=""
        style={{ left: menuAnchor.left, top: menuAnchor.top }}
        onClick={(event) => {
          event.stopPropagation();
        }}
        onPointerDown={(event) => {
          event.stopPropagation();
        }}
        className="fixed z-50 w-56 rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg"
      >
        <button
          type="button"
          role="menuitem"
          disabled={status === "saving"}
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            void handleQuickScrape();
          }}
          className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs text-popover-foreground transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent focus-visible:text-accent-foreground focus-visible:outline-none disabled:pointer-events-none disabled:opacity-60"
        >
          <FileDownIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="truncate">一键单页存入资料库</span>
        </button>
        <button
          type="button"
          role="menuitem"
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            closeMenu();
            onOpenCrawlDialog(url, "crawl");
          }}
          className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs text-popover-foreground transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent focus-visible:text-accent-foreground focus-visible:outline-none"
        >
          <GlobeIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="truncate">整站抓取 / 选目录…</span>
        </button>
      </div>
    ) : null;

  return (
    <span
      data-markdown-copy=""
      data-thread-find-ignore="true"
      className={cn(
        "ms-0.5 inline-flex align-middle transition-opacity",
        keepVisible
          ? "opacity-100"
          : "opacity-0 group-hover/weblink:opacity-100 group-focus-within/weblink:opacity-100 [@media(hover:none)]:opacity-70",
      )}
    >
      <SharedTooltipTrigger
        disabled={menuOpen}
        label={tooltipLabel}
        render={
          <Button
            ref={buttonRef}
            type="button"
            size="icon-tiny"
            variant="ghost-muted"
            data-markdown-copy=""
            aria-label={tooltipLabel}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            disabled={status === "saving"}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              if (menuOpen) {
                closeMenu();
              } else {
                openMenu();
              }
            }}
          />
        }
      >
        {status === "saving" ? (
          <Spinner size="xs" aria-hidden="true" />
        ) : status === "submitted" ? (
          <CheckIcon className="text-primary" aria-hidden="true" />
        ) : (
          <LibraryBigIcon aria-hidden="true" />
        )}
      </SharedTooltipTrigger>
      {popoverMenu !== null && typeof document !== "undefined"
        ? createPortal(popoverMenu, document.body)
        : popoverMenu}
    </span>
  );
}
