import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, fakeTimers, render } from "../../../test/render";
import "../../index.css";

import ChatMarkdown from "../../components/ChatMarkdown";
import { ToastProvider } from "../../components/ui/toast";
import { chatMarkdownClipboardPayload } from "../../markdown-clipboard";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { resetWorkbenchHealthCache } from "../skill-search/api";
import type { LibraryCrawlJobData, LibraryFolderEntry } from "../workbench/api";
import {
  CHAT_WEB_CRAWL_DEFAULT_FOLDER,
  buildLibraryWebLinkContextMenuItems,
  isCrawlablePublicWebUrl,
  quickScrapeUrlToLibrary,
} from "./ChatWebLinkLibraryActions";

const LOCAL_ENV_ID = EnvironmentId.make("env-local");
const REMOTE_ENV_ID = EnvironmentId.make("env-remote");

const testState = vi.hoisted(() => ({
  localEnvironmentId: "env-local" as string | null,
  chooseContextMenu: vi.fn(),
}));

vi.mock(import("@effect/atom-react"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    useAtomValue: (atom: unknown) =>
      atom === localEnvironmentIdAtom
        ? (testState.localEnvironmentId as never)
        : actual.useAtomValue(atom as never),
  };
});

vi.mock(import("../../localApi"), async (importOriginal) => ({
  ...(await importOriginal()),
  readLocalApi: () =>
    ({
      contextMenu: { show: testState.chooseContextMenu },
      shell: { openExternal: vi.fn(async () => undefined) },
    }) as never,
}));

vi.mock(import("../../state/session"), async (importOriginal) => {
  const { AuthStandardClientScopes } = await import("@t3tools/contracts");
  const granted = new Set<string>(AuthStandardClientScopes);
  const hasScope = (environmentId: unknown, scope: string) =>
    environmentId !== null && granted.has(scope);
  return {
    ...(await importOriginal()),
    useEnvironmentScope: hasScope as never,
    readEnvironmentScope: hasScope as never,
  };
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeCrawlJob(overrides: Partial<LibraryCrawlJobData> = {}): LibraryCrawlJobData {
  return {
    jobId: "job-1",
    url: "https://docs.example.com/guide",
    host: "docs.example.com",
    mode: "scrape",
    folder: CHAT_WEB_CRAWL_DEFAULT_FOLDER,
    limit: 1,
    maxDepth: 1,
    browser: "auto",
    entireDomain: false,
    includePaths: [],
    excludePaths: [],
    concurrency: null,
    ignoreRobots: false,
    state: "done",
    savedFiles: 1,
    startedAt: 1_760_000_000_000,
    finishedAt: 1_760_000_001_000,
    error: null,
    ...overrides,
  };
}

function makeFolder(path: string): LibraryFolderEntry {
  const name = path.split("/").at(-1) ?? path;
  const parentPath = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
  return {
    path,
    name,
    parentPath,
    fileCount: 2,
    updatedAt: 1_760_000_000_000,
  };
}

function setupWorkbenchEnv(localEnvId: string | null = LOCAL_ENV_ID) {
  testState.localEnvironmentId = localEnvId;
  testState.chooseContextMenu.mockReset().mockResolvedValue(null);
  resetWorkbenchHealthCache();
  const fetchMock = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", fetchMock);
  return {
    fetchMock,
    [Symbol.dispose]() {
      vi.unstubAllGlobals();
      resetWorkbenchHealthCache();
    },
  };
}

describe("isCrawlablePublicWebUrl", () => {
  it.each([
    [
      "https://docs.example.com/guide?tab=api#intro",
      "https://docs.example.com/guide?tab=api#intro",
    ],
    ["http://example.com/articles/1", "http://example.com/articles/1"],
    ["//cdn.example.org/docs/index.html", "https://cdn.example.org/docs/index.html"],
    ["http://1.1.1.1/status", "http://1.1.1.1/status"],
    ["http://172.15.0.1/public", "http://172.15.0.1/public"],
    ["http://172.32.0.1/public", "http://172.32.0.1/public"],
  ])("allows public web URL %s", (input, expected) => {
    expect(isCrawlablePublicWebUrl(input)).toBe(expected);
  });

  it.each([
    null,
    undefined,
    "",
    "   ",
    "file:///etc/passwd",
    "javascript:alert(1)",
    "mailto:user@example.com",
    "/relative/path",
    "http://localhost:3000/app",
    "https://sub.localhost:8080/page",
    "http://myhost.local/status",
    "http://service.internal/docs",
    "http://home.arpa/router",
    "http://127.0.0.1:8000/",
    "http://127.2.3.4/test",
    "http://0.0.0.0:3000/",
    "http://[::1]:3000/",
    "http://[::ffff:127.0.0.1]/",
    "http://10.0.0.1/admin",
    "http://192.168.1.10:8080/",
    "http://172.16.0.1/",
    "http://172.31.255.254/",
    "http://169.254.169.254/latest/meta-data",
    "http://intranet/wiki",
    "https://user:secret@example.com/private",
  ])("blocks non-public or non-web URL %s", (input) => {
    expect(isCrawlablePublicWebUrl(input)).toBeNull();
  });
});

describe("ChatWebLinkLibraryActions in ChatMarkdown", () => {
  it("shows inline trigger only on public web links, hides on localhost/file links, and keeps copied markdown clean", async () => {
    using env = setupWorkbenchEnv(LOCAL_ENV_ID);
    env.fetchMock.mockImplementation(async (input) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/workbench/health")) {
        return jsonResponse({
          ok: true,
          pid: 100,
          uptimeMs: 100,
          localEnvironmentId: LOCAL_ENV_ID,
        });
      }
      return jsonResponse({ ok: true });
    });

    await using screen = await render(
      <ToastProvider>
        <ChatMarkdown
          cwd="/tmp/project"
          environmentId={LOCAL_ENV_ID}
          text={
            "Public [Docs](https://docs.example.com/guide), local [App](http://localhost:3000), private [LAN](http://192.168.1.10/admin), and [Code](/tmp/project/src/App.tsx)."
          }
        />
      </ToastProvider>,
    );

    await vi.waitFor(() => {
      expect(screen.container.querySelectorAll('button[aria-label="抓取到资料库"]')).toHaveLength(
        1,
      );
    });

    // Trigger is inside an inline span wrapper next to the public link, not inline-flex.
    const triggerButton = screen.container.querySelector<HTMLButtonElement>(
      'button[aria-label="抓取到资料库"]',
    )!;
    const weblinkWrapper = triggerButton.closest("span.inline");
    expect(weblinkWrapper).not.toBeNull();
    expect(weblinkWrapper?.querySelector("a")?.getAttribute("href")).toBe(
      "https://docs.example.com/guide",
    );

    // Copying the paragraph containing the public link + trigger omits button artifacts.
    const paragraph = screen.container.querySelector("p")!;
    const range = document.createRange();
    range.selectNodeContents(paragraph);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    const payload = chatMarkdownClipboardPayload(selection);
    expect(payload?.text).toContain("[Docs](https://docs.example.com/guide)");
    expect(payload?.text).not.toContain("抓取");

    // Clicking the trigger opens the floating menu, and Escape closes it.
    await userEvent.click(triggerButton);
    const menu = document.body.querySelector('div[role="menu"][aria-label="抓取网页到资料库"]');
    expect(menu).not.toBeNull();
    expect(menu?.textContent).toContain("一键单页存入资料库");
    expect(menu?.textContent).toContain("整站抓取 / 选目录…");

    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => {
      expect(
        document.body.querySelector('div[role="menu"][aria-label="抓取网页到资料库"]'),
      ).toBeNull();
    });
  });

  it("hides inline trigger and context menu library items on remote environments", async () => {
    using env = setupWorkbenchEnv(LOCAL_ENV_ID);
    env.fetchMock.mockImplementation(async () =>
      jsonResponse({ ok: true, pid: 100, uptimeMs: 100, localEnvironmentId: LOCAL_ENV_ID }),
    );

    await using screen = await render(
      <ToastProvider>
        <ChatMarkdown
          cwd="/tmp/project"
          environmentId={REMOTE_ENV_ID}
          text="[Docs](https://docs.example.com/guide)"
        />
      </ToastProvider>,
    );

    expect(screen.container.querySelectorAll('button[aria-label="抓取到资料库"]')).toHaveLength(0);

    const anchor = screen.container.querySelector("a")!;
    await act(async () => {
      anchor.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 16,
          clientY: 24,
        }),
      );
    });

    await vi.waitFor(() => expect(testState.chooseContextMenu).toHaveBeenCalledTimes(1));
    const offeredIds = (
      (testState.chooseContextMenu.mock.lastCall?.[0] ?? []) as readonly { id: string }[]
    ).map((item) => item.id);
    expect(offeredIds).not.toContain("save-to-library-scrape");
    expect(offeredIds).not.toContain("save-to-library-crawl");
  });

  it("submits single-page scrape immediately from popover menu and displays success toast", async () => {
    using env = setupWorkbenchEnv(LOCAL_ENV_ID);
    const crawlPayloads: Record<string, unknown>[] = [];

    env.fetchMock.mockImplementation(async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.includes("/api/workbench/health")) {
        return jsonResponse({
          ok: true,
          pid: 100,
          uptimeMs: 100,
          localEnvironmentId: LOCAL_ENV_ID,
        });
      }
      if (url.includes("/api/workbench/library/crawl") && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        crawlPayloads.push(body);
        return jsonResponse({
          ok: true,
          job: makeCrawlJob({
            url: String(body.url ?? ""),
            mode: "scrape",
            folder: String(body.folder ?? CHAT_WEB_CRAWL_DEFAULT_FOLDER),
            state: "done",
          }),
        });
      }
      return jsonResponse({ ok: true });
    });

    await using screen = await render(
      <ToastProvider>
        <ChatMarkdown
          cwd="/tmp/project"
          environmentId={LOCAL_ENV_ID}
          text="Read [Guide](https://docs.example.com/guide)."
        />
      </ToastProvider>,
    );

    const triggerButton = await vi.waitFor(() => {
      const btn = screen.container.querySelector<HTMLButtonElement>(
        'button[aria-label="抓取到资料库"]',
      );
      expect(btn).not.toBeNull();
      return btn!;
    });

    await userEvent.click(triggerButton);
    const quickScrapeItem = await vi.waitFor(() => {
      const item = [
        ...document.body.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]'),
      ].find((el) => el.textContent?.includes("一键单页存入资料库"));
      expect(item).not.toBeNull();
      return item!;
    });

    await userEvent.click(quickScrapeItem);

    await vi.waitFor(() => expect(crawlPayloads).toHaveLength(1));
    expect(crawlPayloads[0]).toEqual({
      environmentId: LOCAL_ENV_ID,
      url: "https://docs.example.com/guide",
      mode: "scrape",
      folder: "网页抓取",
    });

    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("已抓取并存入资料库（网页抓取）");
    });
    expect(
      document.body.querySelector('div[role="menu"][aria-label="抓取网页到资料库"]'),
    ).toBeNull();
  });

  it("opens prefilled LibraryCrawlDialog in crawl mode, fetches folders automatically, allows switching mode/folder, and submits", async () => {
    using env = setupWorkbenchEnv(LOCAL_ENV_ID);
    const crawlPayloads: Record<string, unknown>[] = [];
    let treeRequested = false;

    env.fetchMock.mockImplementation(async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.includes("/api/workbench/health")) {
        return jsonResponse({
          ok: true,
          pid: 100,
          uptimeMs: 100,
          localEnvironmentId: LOCAL_ENV_ID,
        });
      }
      if (url.includes("/api/workbench/library/tree") && method === "GET") {
        treeRequested = true;
        return jsonResponse({
          folders: [makeFolder("前端文档"), makeFolder("网页抓取")],
          files: [],
          totalFiles: 0,
          totalSizeBytes: 0,
        });
      }
      if (url.includes("/api/workbench/library/crawl") && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        crawlPayloads.push(body);
        return jsonResponse({
          ok: true,
          job: makeCrawlJob({
            jobId: "job-crawl-1",
            url: String(body.url ?? ""),
            mode: (body.mode as "scrape" | "crawl") ?? "crawl",
            folder: String(body.folder ?? ""),
            state: "done",
            savedFiles: 1,
          }),
        });
      }
      return jsonResponse({ ok: true });
    });

    await using screen = await render(
      <ToastProvider>
        <ChatMarkdown
          cwd="/tmp/project"
          environmentId={LOCAL_ENV_ID}
          text="Check [Docs](https://docs.example.com/api)."
        />
      </ToastProvider>,
    );

    const triggerButton = await vi.waitFor(() => {
      const btn = screen.container.querySelector<HTMLButtonElement>(
        'button[aria-label="抓取到资料库"]',
      );
      expect(btn).not.toBeNull();
      return btn!;
    });

    await userEvent.click(triggerButton);
    const openDialogItem = await vi.waitFor(() => {
      const item = [
        ...document.body.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]'),
      ].find((el) => el.textContent?.includes("整站抓取 / 选目录…"));
      expect(item).not.toBeNull();
      return item!;
    });
    await userEvent.click(openDialogItem);

    const dialog = await vi.waitFor(() => {
      const el = document.body.querySelector<HTMLElement>(
        'div[role="dialog"][aria-label="抓取网页或整站入库"]',
      );
      expect(el).not.toBeNull();
      return el!;
    });

    // Prefilled URL and crawl mode active by default.
    const urlInput = dialog.querySelector<HTMLInputElement>("#library-crawl-url")!;
    expect(urlInput.value).toBe("https://docs.example.com/api");
    const crawlModeButton = [...dialog.querySelectorAll<HTMLButtonElement>("button")].find((btn) =>
      btn.textContent?.includes("整站抓取"),
    )!;
    expect(crawlModeButton.getAttribute("aria-pressed")).toBe("true");

    // Automatically fetched folders appear as quick-select chips.
    await vi.waitFor(() => {
      expect(treeRequested).toBe(true);
      expect(dialog.textContent).toContain("前端文档");
    });

    // Pick the fetched folder chip and switch to scrape mode before submitting.
    const folderChip = [...dialog.querySelectorAll<HTMLButtonElement>("button")].find(
      (btn) => btn.textContent?.trim() === "前端文档",
    )!;
    await userEvent.click(folderChip);
    const folderInput = dialog.querySelector<HTMLInputElement>("#library-crawl-folder")!;
    expect(folderInput.value).toBe("前端文档");

    const scrapeModeButton = [...dialog.querySelectorAll<HTMLButtonElement>("button")].find((btn) =>
      btn.textContent?.includes("单页抓取"),
    )!;
    await userEvent.click(scrapeModeButton);
    expect(scrapeModeButton.getAttribute("aria-pressed")).toBe("true");

    const submitButton = [
      ...dialog.querySelectorAll<HTMLButtonElement>('button[type="submit"]'),
    ][0]!;
    await userEvent.click(submitButton);

    await vi.waitFor(() => expect(crawlPayloads).toHaveLength(1));
    expect(crawlPayloads[0]).toEqual({
      environmentId: LOCAL_ENV_ID,
      url: "https://docs.example.com/api",
      mode: "scrape",
      folder: "前端文档",
    });

    await vi.waitFor(() => {
      expect(
        document.body.querySelector('div[role="dialog"][aria-label="抓取网页或整站入库"]'),
      ).toBeNull();
      expect(document.body.textContent).toContain("已抓取并存入资料库（前端文档）");
    });
  });

  it("triggers quick scrape and crawl dialog from external link context menu extraItems", async () => {
    using env = setupWorkbenchEnv(LOCAL_ENV_ID);
    const crawlPayloads: Record<string, unknown>[] = [];

    env.fetchMock.mockImplementation(async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.includes("/api/workbench/health")) {
        return jsonResponse({
          ok: true,
          pid: 100,
          uptimeMs: 100,
          localEnvironmentId: LOCAL_ENV_ID,
        });
      }
      if (url.includes("/api/workbench/library/tree") && method === "GET") {
        return jsonResponse({ folders: [], files: [], totalFiles: 0, totalSizeBytes: 0 });
      }
      if (url.includes("/api/workbench/library/crawl") && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        crawlPayloads.push(body);
        return jsonResponse({
          ok: true,
          job: makeCrawlJob({ url: String(body.url ?? ""), state: "done" }),
        });
      }
      return jsonResponse({ ok: true });
    });

    await using screen = await render(
      <ToastProvider>
        <ChatMarkdown
          cwd="/tmp/project"
          threadRef={{ environmentId: LOCAL_ENV_ID, threadId: ThreadId.make("thread-1") }}
          text="See [Docs](https://docs.example.com/ctx)."
        />
      </ToastProvider>,
    );

    await vi.waitFor(() => {
      expect(screen.container.querySelectorAll('button[aria-label="抓取到资料库"]')).toHaveLength(
        1,
      );
    });

    const anchor = screen.container.querySelector("a")!;

    // 1. Choose single-page scrape from context menu.
    testState.chooseContextMenu.mockResolvedValueOnce("save-to-library-scrape");
    await act(async () => {
      anchor.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 20,
          clientY: 30,
        }),
      );
    });

    await vi.waitFor(() => expect(crawlPayloads).toHaveLength(1));
    const offeredItems = testState.chooseContextMenu.mock.calls[0]?.[0] as readonly {
      id: string;
      label: string;
    }[];
    expect(offeredItems.map((item) => item.id)).toContain("save-to-library-scrape");
    expect(offeredItems.map((item) => item.id)).toContain("save-to-library-crawl");
    expect(crawlPayloads[0]).toEqual({
      environmentId: LOCAL_ENV_ID,
      url: "https://docs.example.com/ctx",
      mode: "scrape",
      folder: "网页抓取",
    });

    // 2. Choose full-site crawl from context menu -> opens prefilled LibraryCrawlDialog.
    testState.chooseContextMenu.mockResolvedValueOnce("save-to-library-crawl");
    await act(async () => {
      anchor.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 20,
          clientY: 30,
        }),
      );
    });

    const dialog = await vi.waitFor(() => {
      const el = document.body.querySelector<HTMLElement>(
        'div[role="dialog"][aria-label="抓取网页或整站入库"]',
      );
      expect(el).not.toBeNull();
      return el!;
    });
    expect(dialog.querySelector<HTMLInputElement>("#library-crawl-url")?.value).toBe(
      "https://docs.example.com/ctx",
    );
  });

  it("polls running scrape jobs until done and reports final toast", async () => {
    using env = setupWorkbenchEnv(LOCAL_ENV_ID);
    using _timers = fakeTimers();
    let pollCount = 0;
    env.fetchMock.mockImplementation(async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.includes("/api/workbench/library/crawl") && method === "POST") {
        return jsonResponse({
          ok: true,
          job: makeCrawlJob({
            jobId: "job-poll-1",
            url: "https://docs.example.com/slow",
            state: "running",
          }),
        });
      }
      if (url.includes("/api/workbench/library/crawl") && method === "GET") {
        pollCount += 1;
        return jsonResponse({
          jobs: [
            makeCrawlJob({
              jobId: "job-poll-1",
              url: "https://docs.example.com/slow",
              state: pollCount >= 2 ? "done" : "running",
            }),
          ],
        });
      }
      return jsonResponse({ ok: true });
    });

    await using _screen = await render(
      <ToastProvider>
        <div />
      </ToastProvider>,
    );

    const result = await quickScrapeUrlToLibrary(LOCAL_ENV_ID, "https://docs.example.com/slow");
    expect(result.ok).toBe(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_500);
    });
    expect(pollCount).toBe(1);
    expect(document.body.textContent).toContain("已开始抓取网页入库（网页抓取）");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_500);
    });
    expect(pollCount).toBe(2);
    expect(document.body.textContent).toContain("已抓取并存入资料库（网页抓取）");
  });

  it("returns empty context menu items when workbench is unreachable or href is private", () => {
    const onOpenCrawlDialog = vi.fn();
    expect(
      buildLibraryWebLinkContextMenuItems({
        href: "https://docs.example.com/a",
        environmentId: LOCAL_ENV_ID,
        isLocalWorkbenchReachable: false,
        onOpenCrawlDialog,
      }),
    ).toEqual([]);
    expect(
      buildLibraryWebLinkContextMenuItems({
        href: "http://127.0.0.1:8080",
        environmentId: LOCAL_ENV_ID,
        isLocalWorkbenchReachable: true,
        onOpenCrawlDialog,
      }),
    ).toEqual([]);
  });
});
