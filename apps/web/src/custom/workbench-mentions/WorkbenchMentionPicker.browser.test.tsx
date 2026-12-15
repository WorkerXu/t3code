import { RegistryContext } from "@effect/atom-react";
import {
  DEFAULT_SERVER_SETTINGS,
  McpServerName,
  ProjectId,
  type ServerSettings,
  type ThreadToolOverrides,
} from "@t3tools/contracts";
import { Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { decodeMcpToolMentionItemId } from "./mentionItems";
import { WorkbenchMentionPicker } from "./WorkbenchMentionPicker";
import type { WorkbenchMentionChip } from "./workbenchMentionStore";

const serverSettingsMocks = vi.hoisted(() => ({
  settingsAtom: null as Atom.Writable<ServerSettings | null> | null,
  threadToolOverridesByKey: new Map<string, ThreadToolOverrides>(),
}));

vi.mock(import("../../state/entities"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useQuietThreadProjection: (ref) => {
      if (ref === null) return null;
      const overrides = serverSettingsMocks.threadToolOverridesByKey.get(
        `${ref.environmentId}:${ref.threadId}`,
      );
      if (overrides === undefined) return null;
      return { projection: { thread: { toolOverrides: overrides } } } as never;
    },
  };
});

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  const { Atom: EffectAtom } = await import("effect/reactivity");
  const atom = EffectAtom.make<ServerSettings | null>(null);
  serverSettingsMocks.settingsAtom = atom;
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      settingsValueAtom: () => serverSettingsMocks.settingsAtom! as never,
    },
  };
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function stubFetch() {
  const fetchMock = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", fetchMock);
  return {
    fetchMock,
    [Symbol.dispose]() {
      vi.unstubAllGlobals();
    },
  };
}

describe("WorkbenchMentionPicker", () => {
  it("walks DingTalk two-step picker and primes selected messages", async () => {
    using env = stubFetch();
    let primed = false;
    env.fetchMock.mockImplementation(async (input) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/workbench/dingtalk/conversations")) {
        return jsonResponse({
          available: true,
          pending: false,
          errorCode: null,
          conversations: [
            {
              conversationId: "cid-1",
              title: "普通群",
              singleChat: false,
              unreadCount: 1,
              lastMessageAt: 1760000000000,
              muted: false,
              preview: "发货超时",
            },
          ],
        });
      }
      if (url.includes("/api/workbench/dingtalk/messages")) {
        return jsonResponse({
          available: true,
          pending: false,
          errorCode: null,
          hasMore: false,
          nextCursor: null,
          conversation: {
            conversationId: "cid-1",
            title: "普通群",
            singleChat: false,
            unreadCount: 0,
            lastMessageAt: 1760000000000,
            muted: false,
          },
          messages: [
            {
              messageId: "m-1",
              conversationId: "cid-1",
              senderName: "张三",
              createdAt: 1760000000000,
              text: "发货接口超时了",
              unsupported: false,
              mine: false,
            },
          ],
        });
      }
      if (url.includes("/api/workbench/dingtalk/mention-prime")) {
        primed = true;
        return jsonResponse({ cached: 1, evicted: 0 });
      }
      return jsonResponse({ error: { code: "not_found", message: url } }, 404);
    });

    const selected: WorkbenchMentionChip[] = [];
    const onClose = vi.fn();
    await using _screen = await render(
      <WorkbenchMentionPicker
        source="dingtalk"
        environmentId="env-local"
        onSelect={(chips) => selected.push(...chips)}
        onClose={onClose}
      />,
    );

    await vi.waitFor(() => expect(document.body.textContent).toContain("普通群"));
    const convBtn = [...document.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("普通群"),
    );
    await act(async () => {
      convBtn!.click();
    });

    await vi.waitFor(() => expect(document.body.textContent).toContain("发货接口超时了"));
    const msgBtn = [...document.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("发货接口超时了"),
    );
    await act(async () => {
      msgBtn!.click();
    });

    const insertBtn = [...document.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "插入引用",
    );
    await act(async () => {
      insertBtn!.click();
    });

    expect(primed).toBe(true);
    expect(selected.length).toBe(1);
    expect(selected[0]?.sourceId).toBe("dingtalk");
    expect(onClose).toHaveBeenCalled();
  });

  it("shows Jarvis settings link directly from /projects without serial /status call when not logged in", async () => {
    using env = stubFetch();
    const seenUrls: string[] = [];
    env.fetchMock.mockImplementation(async (input) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      seenUrls.push(url);
      if (url.includes("/api/workbench/jarvis/projects")) {
        return jsonResponse({
          available: false,
          errorCode: "not_logged_in",
          projects: [],
          complete: false,
          userId: null,
        });
      }
      return jsonResponse({ error: { code: "not_found", message: url } }, 404);
    });

    await using _screen = await render(
      <WorkbenchMentionPicker
        source="jarvis"
        environmentId="env-jarvis-unauth"
        onSelect={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    await vi.waitFor(() => expect(document.body.textContent).toContain("前往 Jarvis 设置"));
    expect(seenUrls.some((url) => url.includes("/api/workbench/jarvis/status"))).toBe(false);
    expect(seenUrls.some((url) => url.includes("/api/workbench/jarvis/projects"))).toBe(true);
  });

  it("renders Jarvis projects immediately from cache on reopen and sends refresh=1 on manual refresh", async () => {
    using env = stubFetch();
    const seenUrls: string[] = [];
    let projectFetchCount = 0;
    const secondRefreshDeferred = Promise.withResolvers<Response>();

    env.fetchMock.mockImplementation(async (input) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      seenUrls.push(url);
      if (url.includes("/api/workbench/jarvis/projects")) {
        projectFetchCount += 1;
        if (url.includes("refresh=1")) {
          return jsonResponse({
            available: true,
            errorCode: null,
            projects: [
              { id: 101, name: "安心买" },
              { id: 103, name: "风控中心" },
            ],
            complete: true,
            userId: 42,
          });
        }
        if (projectFetchCount === 2) {
          return await secondRefreshDeferred.promise;
        }
        return jsonResponse({
          available: true,
          errorCode: null,
          projects: [{ id: 101, name: "安心买" }],
          complete: true,
          userId: 42,
        });
      }
      if (url.includes("/api/workbench/jarvis/last-project")) {
        return jsonResponse({ project: { id: 101, name: "安心买" } });
      }
      return jsonResponse({ error: { code: "not_found", message: url } }, 404);
    });

    // First open populates module cache
    {
      await using _first = await render(
        <WorkbenchMentionPicker
          source="jarvis"
          environmentId="env-jarvis-cached"
          onSelect={vi.fn()}
          onClose={vi.fn()}
        />,
      );
      await vi.waitFor(() => expect(document.body.textContent).toContain("安心买"));
      await vi.waitFor(() => expect(document.body.textContent).toContain("上次：安心买"));
    }

    // Reopen renders cached project immediately even while background refresh is still pending
    await using _second = await render(
      <WorkbenchMentionPicker
        source="jarvis"
        environmentId="env-jarvis-cached"
        onSelect={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(document.body.textContent).toContain("安心买");
    expect(document.body.textContent).not.toContain("正在加载项目列表");

    // Background refresh updates list when resolved
    secondRefreshDeferred.resolve(
      jsonResponse({
        available: true,
        errorCode: null,
        projects: [
          { id: 101, name: "安心买" },
          { id: 102, name: "结算中心" },
        ],
        complete: true,
        userId: 42,
      }),
    );
    await vi.waitFor(() => expect(document.body.textContent).toContain("结算中心"));

    // Clicking manual refresh calls /projects?...&refresh=1
    const refreshBtn = document.querySelector('button[aria-label="刷新项目列表"]');
    expect(refreshBtn).not.toBeNull();
    await act(async () => {
      (refreshBtn as HTMLButtonElement).click();
    });
    await vi.waitFor(() => expect(document.body.textContent).toContain("风控中心"));
    expect(
      seenUrls.some(
        (url) => url.includes("/api/workbench/jarvis/projects") && url.includes("refresh=1"),
      ),
    ).toBe(true);
    expect(seenUrls.some((url) => url.includes("/api/workbench/jarvis/status"))).toBe(false);
  });

  it("pre-populates URL, previews scraped webpage, handles errors, and adds webpage mention chip", async () => {
    using env = stubFetch();
    const scrapePayloads: Array<Record<string, unknown>> = [];
    env.fetchMock.mockImplementation(async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/workbench/webpage/scrape")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        scrapePayloads.push(body);
        if (String(body.url).includes("127.0.0.1")) {
          return jsonResponse(
            {
              error: {
                code: "blocked_target",
                message: "出于安全限制，暂不允许抓取本机或内网地址。",
              },
            },
            400,
          );
        }
        return jsonResponse({
          webpage: {
            url: "https://docs.example.com/guide",
            finalUrl: "https://docs.example.com/guide",
            host: "docs.example.com",
            title: "Firecrawl Local 文档",
            description: "本地抓取说明",
            markdown: "# Firecrawl Local\n\n支持静态抓取与浏览器渲染。",
            engine: "local-browser",
            truncated: true,
            fetchedAt: 1760000000000,
            cached: false,
          },
        });
      }
      return jsonResponse({ error: { code: "not_found", message: url } }, 404);
    });

    const selected: WorkbenchMentionChip[] = [];
    const onClose = vi.fn();
    await using _screen = await render(
      <WorkbenchMentionPicker
        source="webpage"
        initialQuery="https://docs.example.com/guide"
        environmentId="env-local"
        onSelect={(chips) => selected.push(...chips)}
        onClose={onClose}
      />,
    );

    const input = document.querySelector<HTMLInputElement>("input");
    expect(input?.value).toBe("https://docs.example.com/guide");

    const previewBtn = [...document.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "抓取预览",
    );
    expect(previewBtn).toBeDefined();
    await act(async () => {
      previewBtn!.click();
    });

    await vi.waitFor(() => expect(document.body.textContent).toContain("Firecrawl Local 文档"));
    expect(document.body.textContent).toContain("docs.example.com");
    expect(document.body.textContent).toContain("浏览器渲染");
    expect(document.body.textContent).toContain("已截断");
    expect(document.body.textContent).toContain("支持静态抓取与浏览器渲染");
    expect(scrapePayloads).toHaveLength(1);
    expect(scrapePayloads[0]).toMatchObject({
      environmentId: "env-local",
      url: "https://docs.example.com/guide",
    });

    const addBtn = [...document.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "加入本轮引用",
    );
    expect(addBtn).toBeDefined();
    await act(async () => {
      addBtn!.click();
    });

    expect(selected).toHaveLength(1);
    expect(selected[0]?.sourceId).toBe("webpage");
    expect(selected[0]?.itemId.startsWith("wp:")).toBe(true);
    expect(selected[0]?.label).toBe("Firecrawl Local 文档");
    expect(selected[0]?.sublabel).toBe("docs.example.com");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("shows Chinese error banner when webpage scrape target is blocked", async () => {
    using env = stubFetch();
    env.fetchMock.mockImplementation(async (input) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/workbench/webpage/scrape")) {
        return jsonResponse(
          {
            error: {
              code: "blocked_target",
              message: "出于安全限制，暂不允许抓取本机或内网地址。",
            },
          },
          400,
        );
      }
      return jsonResponse({ error: { code: "not_found", message: url } }, 404);
    });

    await using _screen = await render(
      <WorkbenchMentionPicker
        source="webpage"
        initialQuery="http://127.0.0.1:3880/secret"
        environmentId="env-local"
        onSelect={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const previewBtn = [...document.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "抓取预览",
    );
    await act(async () => {
      previewBtn!.click();
    });

    await vi.waitFor(() =>
      expect(document.body.textContent).toContain("出于安全限制，暂不允许抓取本机或内网地址。"),
    );
  });

  it("switches to paste-clip tab, converts pasted HTML via /library/capture, re-captures on mode toggle, and attaches inline webpage clip chip", async () => {
    using env = stubFetch();
    const captureRequests: Array<Record<string, unknown>> = [];
    let captureSeq = 0;

    env.fetchMock.mockImplementation(async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/workbench/library/capture")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        captureRequests.push(body);
        if (String(body.text ?? "").trim() === "https://linux.do/t/only-url/1") {
          return jsonResponse(
            {
              error: {
                code: "clip_url_only",
                message: "你粘贴的是一条网址，请直接复制网页正文内容，或切回「网址抓取」。",
              },
            },
            400,
          );
        }
        captureSeq += 1;
        const mode = body.mode === "full" ? "full" : "main";
        return jsonResponse({
          captureId: `cap-${String(captureSeq)}`,
          title: "Linux.do 登录帖子",
          sourceUrl: "https://linux.do/t/demo/123",
          capturedUrl: "https://linux.do/t/demo/123",
          folder: "web/linux-do",
          fileName: "linux-do-post.md",
          markdown:
            mode === "full"
              ? "# Linux.do 登录帖子\n\n包含侧栏与完整回复正文。"
              : "# Linux.do 登录帖子\n\n仅核心正文内容。",
          charCount: mode === "full" ? 26 : 20,
          mode,
          selectionOnly: false,
          postsCaptured: null,
          conflict: null,
          warning: null,
        });
      }
      return jsonResponse({ error: { code: "not_found", message: url } }, 404);
    });

    const selected: WorkbenchMentionChip[] = [];
    const onClose = vi.fn();
    await using _screen = await render(
      <WorkbenchMentionPicker
        source="webpage"
        environmentId="env-local"
        onSelect={(chips) => selected.push(...chips)}
        onClose={onClose}
      />,
    );

    // Switch to「粘贴剪藏」tab
    const clipTab = [...document.querySelectorAll<HTMLButtonElement>('button[role="tab"]')].find(
      (btn) => btn.textContent?.includes("粘贴剪藏"),
    );
    expect(clipTab).toBeDefined();
    await act(async () => {
      clipTab!.click();
    });

    const pasteArea = document.querySelector<HTMLTextAreaElement>("#webpage-mention-clip-paste");
    expect(pasteArea).not.toBeNull();

    // Pasting a bare URL shows Sidecar's Chinese error guidance
    const urlOnlyDt = new DataTransfer();
    urlOnlyDt.setData("text/plain", "https://linux.do/t/only-url/1");
    await act(async () => {
      pasteArea!.dispatchEvent(
        new ClipboardEvent("paste", {
          clipboardData: urlOnlyDt,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    await vi.waitFor(() => expect(document.body.textContent).toContain("你粘贴的是一条网址"));

    // Fill optional source URL, then paste rich HTML
    const clipUrlInput = document.querySelector<HTMLInputElement>("#webpage-mention-clip-url");
    expect(clipUrlInput).not.toBeNull();
    await userEvent.fill(clipUrlInput!, "https://linux.do/t/demo/123");

    const richDt = new DataTransfer();
    richDt.setData("text/html", "<article><h1>Linux.do 登录帖子</h1><p>核心正文</p></article>");
    richDt.setData("text/plain", "Linux.do 登录帖子 核心正文");
    await act(async () => {
      pasteArea!.dispatchEvent(
        new ClipboardEvent("paste", {
          clipboardData: richDt,
          bubbles: true,
          cancelable: true,
        }),
      );
    });

    await vi.waitFor(() => expect(captureRequests).toHaveLength(2));
    expect(captureRequests[1]).toMatchObject({
      environmentId: "env-local",
      source: "paste",
      url: "https://linux.do/t/demo/123",
      mode: "main",
      html: "<article><h1>Linux.do 登录帖子</h1><p>核心正文</p></article>",
    });
    await vi.waitFor(() =>
      expect(document.querySelector('[data-webpage-clip-preview="true"]')?.textContent).toContain(
        "仅核心正文内容。",
      ),
    );

    // Switch extraction mode to「保留全页」and verify auto re-capture
    const fullModeBtn = [...document.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "保留全页",
    );
    expect(fullModeBtn).toBeDefined();
    await act(async () => {
      fullModeBtn!.click();
    });
    await vi.waitFor(() => expect(captureRequests).toHaveLength(3));
    expect(captureRequests[2]).toMatchObject({ mode: "full" });
    await vi.waitFor(() =>
      expect(document.querySelector('[data-webpage-clip-preview="true"]')?.textContent).toContain(
        "包含侧栏与完整回复正文。",
      ),
    );

    // Edit attachment title and add to current turn
    const titleInput = document.querySelector<HTMLInputElement>("#webpage-mention-clip-title");
    expect(titleInput).not.toBeNull();
    await userEvent.clear(titleInput!);
    await userEvent.type(titleInput!, "自定义剪藏标题");

    const addBtn = [...document.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "加入本轮引用",
    );
    expect(addBtn).toBeDefined();
    await act(async () => {
      addBtn!.click();
    });

    expect(selected).toHaveLength(1);
    expect(selected[0]).toMatchObject({
      sourceId: "webpage",
      itemId: "wpclip:cap-2",
      label: "自定义剪藏标题",
      sublabel: "linux.do",
      inlineWebpageClip: {
        filename: "linux-do-post.md",
        title: "自定义剪藏标题",
        host: "linux.do",
        sourceUrl: "https://linux.do/t/demo/123",
        markdown: "# Linux.do 登录帖子\n\n包含侧栏与完整回复正文。",
      },
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("portals the picker backdrop to document.body so clipped/transformed ancestors cannot cover it", async () => {
    await using screen = await render(
      <div
        data-test-clipped-parent="true"
        style={{ overflow: "hidden", transform: "translateZ(0)", width: "200px", height: "120px" }}
      >
        <WorkbenchMentionPicker
          source="webpage"
          environmentId="env-local"
          onSelect={vi.fn()}
          onClose={vi.fn()}
        />
      </div>,
    );

    const clippedParent = screen.container.querySelector('[data-test-clipped-parent="true"]');
    expect(clippedParent?.textContent).not.toContain("抓取网页内容");

    const portalDialog = document.body.querySelector('div[role="dialog"][aria-modal="true"]');
    expect(portalDialog).not.toBeNull();
    expect(portalDialog?.parentElement).toBe(document.body);
  });

  it("focuses the URL input on mount and closes via window Escape or backdrop click even if focus leaves the dialog", async () => {
    const backgroundInput = document.createElement("input");
    document.body.appendChild(backgroundInput);
    backgroundInput.focus();
    const onClose = vi.fn();

    try {
      await using _screen = await render(
        <WorkbenchMentionPicker
          source="webpage"
          environmentId="env-local"
          onSelect={vi.fn()}
          onClose={onClose}
        />,
      );

      const dialog = document.body.querySelector<HTMLDivElement>(
        'div[role="dialog"][aria-modal="true"]',
      );
      expect(dialog).not.toBeNull();
      const urlInput = dialog?.querySelector<HTMLInputElement>("input");
      expect(urlInput).not.toBeNull();
      await vi.waitFor(() => expect(document.activeElement).toBe(urlInput));

      // Even if focus moves back to a background element, pressing Escape closes the picker.
      backgroundInput.focus();
      expect(document.activeElement).toBe(backgroundInput);
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });
      expect(onClose).toHaveBeenCalledTimes(1);

      // Clicking the backdrop overlay itself also closes the picker.
      await act(async () => {
        dialog!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });
      expect(onClose).toHaveBeenCalledTimes(2);
    } finally {
      backgroundInput.remove();
    }
  });

  it("supports @library semantic search multi-select (snippets + whole file), browse tab, focus, Escape, and backdrop close", async () => {
    using env = stubFetch();
    const searchBodies: Array<Record<string, unknown>> = [];
    env.fetchMock.mockImplementation(async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/workbench/library/status")) {
        return jsonResponse({
          engine: "hindsight_kb",
          bankId: "workbench-library",
          available: true,
          errorCode: null,
          errorMessage: null,
          libraryDir: "/home/ubuntu/.t3/library",
          index: {
            state: "ready",
            indexedFiles: 2,
            pendingFiles: 0,
            failedFiles: 0,
            totalFiles: 2,
            documentsByMediaType: { text: 2 },
            lastIndexedAt: 1760000000000,
            lastError: null,
          },
          activeCrawlJobs: 0,
        });
      }
      if (url.includes("/api/workbench/library/tree")) {
        return jsonResponse({
          folders: [
            {
              path: "specs",
              name: "specs",
              parentPath: "",
              fileCount: 2,
              updatedAt: 1760000000000,
            },
          ],
          files: [
            {
              path: "specs/auth.md",
              name: "auth.md",
              folder: "specs",
              extension: ".md",
              mediaType: "text",
              mimeType: "text/markdown; charset=utf-8",
              sizeBytes: 420,
              updatedAt: 1760000000000,
            },
            {
              path: "specs/cache.md",
              name: "cache.md",
              folder: "specs",
              extension: ".md",
              mediaType: "text",
              mimeType: "text/markdown; charset=utf-8",
              sizeBytes: 320,
              updatedAt: 1760000000000,
            },
          ],
          totalFiles: 2,
          totalSizeBytes: 740,
        });
      }
      if (url.includes("/api/workbench/library/search")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        searchBodies.push(body);
        return jsonResponse({
          query: String(body.query ?? ""),
          mediaTypes: [],
          durationMs: 14,
          hits: [
            {
              id: "hit-auth-1",
              path: "specs/auth.md",
              fileName: "auth.md",
              folder: "specs",
              rank: 1,
              score: 0.91,
              mediaType: "text",
              mimeType: "text/markdown; charset=utf-8",
              documentId: "lib-auth-1",
              passageIndex: 0,
              page: null,
              startMs: null,
              endMs: null,
              hasPassageMedia: false,
              kind: "text",
              heading: "Token 刷新",
              scope: "specs",
              startLine: 10,
              endLine: 22,
              snippet: "当访问令牌即将过期时，客户端通过 refresh_token 自动换票。",
            },
          ],
        });
      }
      return jsonResponse({ error: { code: "not_found", message: url } }, 404);
    });

    const selected: WorkbenchMentionChip[] = [];
    const onClose = vi.fn();
    await using _screen = await render(
      <WorkbenchMentionPicker
        source="library"
        environmentId="env-local"
        onSelect={(chips) => selected.push(...chips)}
        onClose={onClose}
      />,
    );

    const dialog = document.body.querySelector<HTMLDivElement>(
      'div[role="dialog"][aria-modal="true"][aria-label="引用本地资料库"]',
    );
    expect(dialog).not.toBeNull();
    expect(dialog?.parentElement).toBe(document.body);

    const searchInput = await vi.waitFor(() => {
      const input = dialog!.querySelector<HTMLInputElement>(
        'input[placeholder="输入问题或关键词回车检索…"]',
      );
      expect(input).not.toBeNull();
      return input!;
    });
    await vi.waitFor(() => expect(document.activeElement).toBe(searchInput));

    await userEvent.type(searchInput, "Token 刷新{Enter}");
    await vi.waitFor(() => expect(document.body.textContent).toContain("refresh_token 自动换票"));
    expect(searchBodies).toHaveLength(1);

    // Select both the snippet AND the whole file via secondary button
    const snippetBtn = dialog!.querySelector<HTMLButtonElement>(
      'button[aria-label="选择片段 auth.md L10-L22"]',
    );
    expect(snippetBtn).not.toBeNull();
    await act(async () => {
      snippetBtn!.click();
    });

    const wholeFileBtn = [...dialog!.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "选整篇",
    );
    expect(wholeFileBtn).toBeDefined();
    await act(async () => {
      wholeFileBtn!.click();
    });

    // Switch to Browse Files tab and also select cache.md
    const browseTab = [...dialog!.querySelectorAll<HTMLButtonElement>('button[role="tab"]')].find(
      (b) => b.textContent?.trim() === "浏览文件",
    );
    await act(async () => {
      browseTab!.click();
    });
    await vi.waitFor(() => expect(dialog!.textContent).toContain("cache.md"));
    const cacheRow = [...dialog!.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("cache.md"),
    );
    await act(async () => {
      cacheRow!.click();
    });

    expect(dialog!.textContent).toContain("已选 3 项");

    const insertBtn = [...dialog!.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "插入引用",
    );
    await act(async () => {
      insertBtn!.click();
    });

    expect(selected).toHaveLength(3);
    expect(selected.every((chip) => chip.sourceId === "library")).toBe(true);
    expect(selected.every((chip) => chip.itemId.startsWith("lib:"))).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1);

    // Global Escape and backdrop click still invoke onClose
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(2);
    await act(async () => {
      dialog!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(3);
  });

  it("shows indexing notice in @library picker, switches to browse tab directly, and clears notice automatically when 2s status poll completes", async () => {
    using env = stubFetch();
    let indexingDone = false;
    const realSetInterval = window.setInterval.bind(window);
    const intervals: Array<{ readonly callback: () => void; readonly delay: number | undefined }> =
      [];
    const setIntervalSpy = vi.spyOn(window, "setInterval").mockImplementation(((
      handler: TimerHandler,
      timeout?: number,
    ) => {
      if (typeof handler === "function") {
        intervals.push({ callback: handler as () => void, delay: timeout });
      }
      return realSetInterval(() => undefined, timeout ?? 60_000);
    }) as typeof window.setInterval);

    try {
      env.fetchMock.mockImplementation(async (input) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes("/api/workbench/library/status")) {
          return jsonResponse({
            engine: "hindsight_kb",
            bankId: "workbench-library",
            available: true,
            errorCode: null,
            errorMessage: null,
            libraryDir: "/home/ubuntu/.t3/library",
            index: {
              state: indexingDone ? "ready" : "indexing",
              indexedFiles: indexingDone ? 2 : 0,
              pendingFiles: indexingDone ? 0 : 2,
              failedFiles: 0,
              totalFiles: 2,
              documentsByMediaType: indexingDone ? { text: 2 } : {},
              lastIndexedAt: 1760000000000,
              lastError: null,
            },
            activeCrawlJobs: 0,
          });
        }
        if (url.includes("/api/workbench/library/tree")) {
          return jsonResponse({
            folders: [
              {
                path: "specs",
                name: "specs",
                parentPath: "",
                fileCount: 2,
                updatedAt: 1760000000000,
              },
            ],
            files: [
              {
                path: "specs/auth.md",
                name: "auth.md",
                folder: "specs",
                extension: ".md",
                sizeBytes: 420,
                updatedAt: 1760000000000,
              },
              {
                path: "specs/cache.md",
                name: "cache.md",
                folder: "specs",
                extension: ".md",
                sizeBytes: 320,
                updatedAt: 1760000000000,
              },
            ],
            totalFiles: 2,
            totalSizeBytes: 740,
          });
        }
        return jsonResponse({ error: { code: "not_found", message: url } }, 404);
      });

      await using _screen = await render(
        <WorkbenchMentionPicker
          source="library"
          environmentId="env-local"
          onSelect={vi.fn()}
          onClose={vi.fn()}
        />,
      );

      const dialog = document.body.querySelector<HTMLDivElement>(
        'div[role="dialog"][aria-modal="true"][aria-label="引用本地资料库"]',
      );
      expect(dialog).not.toBeNull();

      await vi.waitFor(() =>
        expect(dialog!.textContent).toContain("资料库正在后台构建索引，暂不可执行语义检索"),
      );
      expect(dialog!.querySelector('[role="status"]')).not.toBeNull();
      expect(dialog!.textContent).not.toContain("未找到匹配片段");
      expect(intervals.some((item) => item.delay === 2_000)).toBe(true);

      // Clicking "切换到浏览文件" immediately switches to the browse tab with files ready
      const switchBrowseBtn = [...dialog!.querySelectorAll("button")].find(
        (btn) => btn.textContent?.trim() === "切换到浏览文件",
      );
      expect(switchBrowseBtn).toBeDefined();
      await act(async () => {
        switchBrowseBtn!.click();
      });

      const browseTab = [...dialog!.querySelectorAll<HTMLButtonElement>('button[role="tab"]')].find(
        (btn) => btn.textContent?.trim() === "浏览文件",
      );
      expect(browseTab?.getAttribute("aria-selected")).toBe("true");
      await vi.waitFor(() => expect(dialog!.textContent).toContain("auth.md"));
      expect(dialog!.textContent).toContain("cache.md");

      // Switch back to search tab and simulate 2s poll seeing index ready
      const searchTab = [...dialog!.querySelectorAll<HTMLButtonElement>('button[role="tab"]')].find(
        (btn) => btn.textContent?.trim() === "语义搜片段",
      );
      await act(async () => {
        searchTab!.click();
      });

      indexingDone = true;
      await act(async () => {
        intervals.at(-1)?.callback();
      });

      await vi.waitFor(() => expect(dialog!.textContent).toContain("输入问题后按回车检索相关片段"));
      expect(dialog!.textContent).not.toContain("资料库正在后台构建索引");
    } finally {
      setIntervalSpy.mockRestore();
    }
  });

  it("shows backend indexing notice instead of empty results when @library search returns indexState=indexing and supports retry after completion", async () => {
    using env = stubFetch();
    let indexingDone = false;
    let searchCount = 0;
    const realSetInterval = window.setInterval.bind(window);
    const intervals: Array<() => void> = [];
    const setIntervalSpy = vi.spyOn(window, "setInterval").mockImplementation(((
      handler: TimerHandler,
      timeout?: number,
    ) => {
      if (typeof handler === "function") {
        intervals.push(handler as () => void);
      }
      return realSetInterval(() => undefined, timeout ?? 60_000);
    }) as typeof window.setInterval);

    try {
      env.fetchMock.mockImplementation(async (input, init) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes("/api/workbench/library/status")) {
          return jsonResponse({
            engine: "hindsight_kb",
            bankId: "workbench-library",
            available: true,
            errorCode: null,
            errorMessage: null,
            libraryDir: "/home/ubuntu/.t3/library",
            index: {
              state: indexingDone ? "ready" : "stale",
              indexedFiles: indexingDone ? 1 : 0,
              pendingFiles: 0,
              failedFiles: 0,
              totalFiles: 1,
              documentsByMediaType: indexingDone ? { text: 1 } : {},
              lastIndexedAt: 1760000000000,
              lastError: null,
            },
            activeCrawlJobs: 0,
          });
        }
        if (url.includes("/api/workbench/library/tree")) {
          return jsonResponse({
            folders: [],
            files: [
              {
                path: "specs/auth.md",
                name: "auth.md",
                folder: "specs",
                extension: ".md",
                mediaType: "text",
                mimeType: "text/markdown; charset=utf-8",
                sizeBytes: 420,
                updatedAt: 1760000000000,
              },
            ],
            totalFiles: 1,
            totalSizeBytes: 420,
          });
        }
        if (url.includes("/api/workbench/library/search")) {
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          searchCount += 1;
          if (!indexingDone) {
            return jsonResponse({
              query: String(body.query ?? ""),
              mediaTypes: [],
              durationMs: 1,
              indexState: "indexing",
              notice: "资料库正在后台构建索引，暂不可执行检索，请等待索引完成后重试。",
              hits: [],
            });
          }
          return jsonResponse({
            query: String(body.query ?? ""),
            mediaTypes: [],
            durationMs: 10,
            hits: [
              {
                id: "hit-auth-1",
                path: "specs/auth.md",
                fileName: "auth.md",
                folder: "specs",
                rank: 1,
                score: 0.91,
                mediaType: "text",
                mimeType: "text/markdown; charset=utf-8",
                documentId: "lib-auth-1",
                passageIndex: 0,
                page: null,
                startMs: null,
                endMs: null,
                hasPassageMedia: false,
                kind: "text",
                heading: "Token 刷新",
                scope: "specs",
                startLine: 10,
                endLine: 22,
                snippet: "当访问令牌即将过期时，客户端通过 refresh_token 自动换票。",
              },
            ],
          });
        }
        return jsonResponse({ error: { code: "not_found", message: url } }, 404);
      });

      await using _screen = await render(
        <WorkbenchMentionPicker
          source="library"
          environmentId="env-local"
          onSelect={vi.fn()}
          onClose={vi.fn()}
        />,
      );

      const dialog = document.body.querySelector<HTMLDivElement>(
        'div[role="dialog"][aria-modal="true"][aria-label="引用本地资料库"]',
      );
      expect(dialog).not.toBeNull();

      const searchInput = await vi.waitFor(() => {
        const input = dialog!.querySelector<HTMLInputElement>(
          'input[placeholder="输入问题或关键词回车检索…"]',
        );
        expect(input).not.toBeNull();
        return input!;
      });

      await userEvent.type(searchInput, "Token 刷新{Enter}");
      await vi.waitFor(() =>
        expect(dialog!.textContent).toContain(
          "资料库正在后台构建索引，暂不可执行检索，请等待索引完成后重试。",
        ),
      );
      expect(searchCount).toBe(1);
      expect(dialog!.textContent).not.toContain("未找到匹配片段");
      expect(
        [...dialog!.querySelectorAll("button")].some(
          (btn) => btn.textContent?.trim() === "切换到浏览文件",
        ),
      ).toBe(true);

      // Poll fires after indexing completes -> shows ready-to-retry prompt instead of empty results
      indexingDone = true;
      await vi.waitFor(() => expect(intervals.length).toBeGreaterThan(0));
      await act(async () => {
        intervals.at(-1)?.();
      });

      await vi.waitFor(() =>
        expect(dialog!.textContent).toContain("索引已构建完成，可立即重试检索。"),
      );
      expect(dialog!.textContent).not.toContain("未找到匹配片段");

      const retryBtn = [...dialog!.querySelectorAll("button")].find(
        (btn) => btn.textContent?.trim() === "重试检索",
      );
      expect(retryBtn).toBeDefined();
      await act(async () => {
        retryBtn!.click();
      });

      await vi.waitFor(() => expect(dialog!.textContent).toContain("refresh_token 自动换票"));
      expect(searchCount).toBe(2);
    } finally {
      setIntervalSpy.mockRestore();
    }
  });

  it("supports multimodal @library search with media type filter pills, PDF page & video timestamp badges, and passage selection", async () => {
    using env = stubFetch();
    const searchBodies: Array<Record<string, unknown>> = [];
    env.fetchMock.mockImplementation(async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/workbench/library/status")) {
        return jsonResponse({
          engine: "hindsight_kb",
          bankId: "workbench-library",
          available: true,
          errorCode: null,
          errorMessage: null,
          libraryDir: "/home/ubuntu/.t3/library",
          index: {
            state: "ready",
            indexedFiles: 2,
            pendingFiles: 0,
            failedFiles: 0,
            totalFiles: 2,
            documentsByMediaType: { document: 1, video: 1 },
            lastIndexedAt: 1760000000000,
            lastError: null,
          },
          activeCrawlJobs: 0,
        });
      }
      if (url.includes("/api/workbench/library/tree")) {
        return jsonResponse({
          folders: [],
          files: [
            {
              path: "docs/spec.pdf",
              name: "spec.pdf",
              folder: "docs",
              extension: ".pdf",
              mediaType: "document",
              mimeType: "application/pdf",
              sizeBytes: 2048,
              updatedAt: 1760000000000,
            },
            {
              path: "media/demo.mp4",
              name: "demo.mp4",
              folder: "media",
              extension: ".mp4",
              mediaType: "video",
              mimeType: "video/mp4",
              sizeBytes: 4096,
              updatedAt: 1760000000000,
            },
          ],
          totalFiles: 2,
          totalSizeBytes: 6144,
        });
      }
      if (url.includes("/api/workbench/library/search")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        searchBodies.push(body);
        const mediaTypes = Array.isArray(body.mediaTypes) ? body.mediaTypes : [];
        const allHits = [
          {
            id: "hit-pdf-1",
            path: "docs/spec.pdf",
            fileName: "spec.pdf",
            folder: "docs",
            rank: 1,
            score: null,
            mediaType: "document",
            mimeType: "application/pdf",
            documentId: "lib-pdf-1",
            passageIndex: 2,
            page: 3,
            startMs: null,
            endMs: null,
            hasPassageMedia: true,
            kind: "document",
            heading: null,
            scope: null,
            startLine: 1,
            endLine: 1,
            snippet: "第 3 页系统架构图说明。",
          },
          {
            id: "hit-vid-1",
            path: "media/demo.mp4",
            fileName: "demo.mp4",
            folder: "media",
            rank: 2,
            score: null,
            mediaType: "video",
            mimeType: "video/mp4",
            documentId: "lib-vid-1",
            passageIndex: 1,
            page: null,
            startMs: 12_000,
            endMs: 25_000,
            hasPassageMedia: true,
            kind: "video",
            heading: null,
            scope: null,
            startLine: 1,
            endLine: 1,
            snippet: "演示多模态知识库配置流程。",
          },
        ];
        const hits =
          mediaTypes.length > 0
            ? allHits.filter((hit) => mediaTypes.includes(hit.mediaType))
            : allHits;
        return jsonResponse({
          query: String(body.query ?? ""),
          mediaTypes,
          durationMs: 18,
          hits,
        });
      }
      return jsonResponse({ error: { code: "not_found", message: url } }, 404);
    });

    const selected: WorkbenchMentionChip[] = [];
    await using _screen = await render(
      <WorkbenchMentionPicker
        source="library"
        environmentId="env-local"
        onSelect={(chips) => selected.push(...chips)}
        onClose={vi.fn()}
      />,
    );

    const dialog = document.body.querySelector<HTMLDivElement>(
      'div[role="dialog"][aria-modal="true"][aria-label="引用本地资料库"]',
    )!;
    const searchInput = await vi.waitFor(() => {
      const input = dialog.querySelector<HTMLInputElement>(
        'input[placeholder="输入问题或关键词回车检索…"]',
      );
      expect(input).not.toBeNull();
      return input!;
    });

    await userEvent.type(searchInput, "架构演示{Enter}");
    await vi.waitFor(() => expect(dialog.textContent).toContain("第 3 页"));
    expect(dialog.textContent).toContain("00:12–00:25");

    // Filter by "视频" capsule
    const filterGroup = dialog.querySelector('[role="group"][aria-label="按媒体类型筛选"]')!;
    const videoFilterBtn = [...filterGroup.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "视频",
    )!;
    await act(async () => {
      videoFilterBtn.click();
    });
    await vi.waitFor(() => expect(searchBodies).toHaveLength(2));
    expect(searchBodies[1]).toMatchObject({
      query: "架构演示",
      mediaTypes: ["video"],
    });
    await vi.waitFor(() => expect(dialog.textContent).not.toContain("第 3 页"));
    expect(dialog.textContent).toContain("00:12–00:25");

    // Select the video passage chip
    const videoPassageBtn = dialog.querySelector<HTMLButtonElement>(
      'button[aria-label="选择片段 demo.mp4 00:12–00:25"]',
    );
    expect(videoPassageBtn).not.toBeNull();
    await act(async () => {
      videoPassageBtn!.click();
    });
    const insertBtn = [...dialog.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "插入引用",
    )!;
    await act(async () => {
      insertBtn.click();
    });

    expect(selected).toHaveLength(1);
    expect(selected[0]).toMatchObject({
      sourceId: "library",
      label: "demo.mp4 00:12–00:25",
    });
    expect(selected[0]?.itemId.startsWith("lib:")).toBe(true);
  });

  it("loads enabled T3 and native MCP tools, filters by server pill and bilingual search, and emits inlineMcpTool chips", async () => {
    using env = stubFetch();
    const registry = AtomRegistry.make();
    const projectId = ProjectId.make("proj-mcp-1");
    const settings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      mcpServers: {
        [McpServerName.make("exa")]: {
          enabled: true,
          transport: { type: "http", url: "https://mcp.exa.ai/mcp", headers: [] },
        },
        [McpServerName.make("disabled-global")]: {
          enabled: false,
          transport: { type: "stdio", command: "disabled-global-mcp", args: [], env: [] },
        },
        [McpServerName.make("disabled-project")]: {
          enabled: true,
          transport: { type: "stdio", command: "disabled-project-mcp", args: [], env: [] },
        },
      },
      projectSettingsOverrides: {
        [projectId]: {
          mcpServers: {
            [McpServerName.make("disabled-project")]: { enabled: false },
          },
        },
      },
    };
    registry.set(serverSettingsMocks.settingsAtom!, settings);

    let metadataUrl = "";
    env.fetchMock.mockImplementation(async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/workbench/tools/metadata")) {
        metadataUrl = url;
        return jsonResponse({
          ok: true,
          data: {
            probingMcpNames: [],
            servers: {
              exa: {
                name: "exa",
                source: "probed",
                tools: [
                  {
                    name: "web_search_exa",
                    description: "Search the web in real time using Exa",
                  },
                ],
                instructions: null,
                note: "",
                probing: false,
                lastError: null,
                updatedAt: "2026-12-15T00:00:00Z",
              },
              "disabled-global": {
                name: "disabled-global",
                source: "probed",
                tools: [{ name: "hidden_global_tool", description: "Must stay hidden" }],
                instructions: null,
                note: "",
                probing: false,
                lastError: null,
                updatedAt: "2026-12-15T00:00:00Z",
              },
              "disabled-project": {
                name: "disabled-project",
                source: "probed",
                tools: [
                  { name: "hidden_project_tool", description: "Must stay hidden in project" },
                ],
                instructions: null,
                note: "",
                probing: false,
                lastError: null,
                updatedAt: "2026-12-15T00:00:00Z",
              },
              hindsight: {
                name: "hindsight",
                source: "probed",
                tools: [
                  {
                    name: "hindsight_recall",
                    description: "Recall long-term project memories",
                  },
                  {
                    name: "hindsight_reflect",
                    description: "Synthesize reasoning over stored facts",
                  },
                ],
                instructions: null,
                note: "",
                probing: false,
                lastError: null,
                updatedAt: "2026-12-15T00:00:00Z",
              },
            },
            nativeServers: [
              {
                name: "hindsight",
                transportType: "stdio",
                summary: "hindsight-mcp",
                sourceLabel: "Antigravity 原生",
                managedByT3: false,
              },
            ],
          },
        });
      }
      if (url.includes("/api/workbench/tools/translate-descriptions")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          items?: ReadonlyArray<{ id: string; text: string }>;
        };
        const translations: Record<string, string> = {};
        for (const item of body.items ?? []) {
          if (item.id === "mcp-tool:exa:web_search_exa") {
            translations[item.id] = "使用 Exa 实时搜索全网信息";
          } else if (item.id === "mcp-tool:hindsight:hindsight_recall") {
            translations[item.id] = "检索长期项目记忆";
          } else if (item.id === "mcp-tool:hindsight:hindsight_reflect") {
            translations[item.id] = "基于已存事实进行深度推理";
          }
        }
        return jsonResponse({
          ok: true,
          data: {
            translations,
            degraded: false,
            cachedCount: 0,
            translatedCount: Object.keys(translations).length,
          },
        });
      }
      return jsonResponse({ error: { code: "not_found", message: url } }, 404);
    });

    const selected: WorkbenchMentionChip[] = [];
    const onClose = vi.fn();
    await using _screen = await render(
      <RegistryContext.Provider value={registry}>
        <WorkbenchMentionPicker
          source="mcp-tool"
          environmentId="env-local"
          projectId={projectId}
          driver="antigravity"
          cwd="/work/demo"
          onSelect={(chips) => selected.push(...chips)}
          onClose={onClose}
        />
      </RegistryContext.Provider>,
    );

    const dialog = document.body.querySelector<HTMLDivElement>(
      'div[data-mcp-tool-mention-picker="true"]',
    );
    expect(dialog).not.toBeNull();

    await vi.waitFor(() => expect(dialog!.textContent).toContain("web_search_exa"));
    expect(dialog!.textContent).toContain("hindsight_recall");
    expect(dialog!.textContent).toContain("hindsight_reflect");
    // Disabled global and project-disabled T3 MCP tools must be filtered out
    expect(dialog!.textContent).not.toContain("hidden_global_tool");
    expect(dialog!.textContent).not.toContain("hidden_project_tool");

    // Verify metadata query params forwarded projectId, driver, cwd
    expect(metadataUrl).toContain(`projectId=${projectId}`);
    expect(metadataUrl).toContain("driver=antigravity");
    expect(metadataUrl).toContain("cwd=%2Fwork%2Fdemo");

    // Verify server filter pills include native marker and tool counts
    const allPill = dialog!.querySelector<HTMLButtonElement>(
      'button[data-mcp-picker-server-pill="all"]',
    );
    const hindsightPill = dialog!.querySelector<HTMLButtonElement>(
      'button[data-mcp-picker-server-pill="hindsight"]',
    );
    expect(allPill?.textContent).toContain("3");
    expect(hindsightPill?.textContent).toContain("原生");
    expect(hindsightPill?.textContent).toContain("2");

    // Chinese translation appears and supports Chinese keyword search
    await vi.waitFor(() => expect(dialog!.textContent).toContain("使用 Exa 实时搜索全网信息"));
    const searchInput = dialog!.querySelector<HTMLInputElement>(
      'input[data-mcp-picker-search="true"]',
    )!;
    expect(document.activeElement).toBe(searchInput);

    await userEvent.type(searchInput, "实时搜索");
    await vi.waitFor(() => {
      expect(dialog!.querySelector('[data-mcp-picker-tool="exa:web_search_exa"]')).not.toBeNull();
      expect(
        dialog!.querySelector('[data-mcp-picker-tool="hindsight:hindsight_recall"]'),
      ).toBeNull();
    });

    // English description search also matches while Chinese translations are active
    await userEvent.clear(searchInput);
    await userEvent.type(searchInput, "Synthesize reasoning");
    await vi.waitFor(() => {
      expect(
        dialog!.querySelector('[data-mcp-picker-tool="hindsight:hindsight_reflect"]'),
      ).not.toBeNull();
      expect(dialog!.querySelector('[data-mcp-picker-tool="exa:web_search_exa"]')).toBeNull();
    });

    // Toggle to raw English view
    const rawLangBtn = dialog!.querySelector<HTMLButtonElement>(
      'button[data-mcp-picker-lang="raw"]',
    )!;
    await act(async () => {
      rawLangBtn.click();
    });
    expect(dialog!.textContent).toContain("Synthesize reasoning over stored facts");

    // Clear search, filter by hindsight server pill, pick one tool, then return to all and pick another
    await userEvent.clear(searchInput);
    await act(async () => {
      hindsightPill!.click();
    });
    expect(dialog!.querySelector('[data-mcp-picker-tool="exa:web_search_exa"]')).toBeNull();
    expect(
      dialog!.querySelector('[data-mcp-picker-tool="hindsight:hindsight_recall"]'),
    ).not.toBeNull();

    await act(async () => {
      dialog!
        .querySelector<HTMLButtonElement>('[data-mcp-picker-tool="hindsight:hindsight_recall"]')!
        .click();
    });

    await act(async () => {
      allPill!.click();
    });
    await act(async () => {
      dialog!
        .querySelector<HTMLButtonElement>('[data-mcp-picker-tool="exa:web_search_exa"]')!
        .click();
    });

    expect(dialog!.textContent).toContain("已选 2 / 4 项");

    const confirmBtn = dialog!.querySelector<HTMLButtonElement>(
      'button[data-mcp-picker-confirm="true"]',
    )!;
    await act(async () => {
      confirmBtn.click();
    });

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(selected).toHaveLength(2);
    expect(selected[0]).toMatchObject({
      sourceId: "mcp-tool",
      label: "hindsight · hindsight_recall",
      sublabel: "Antigravity 原生",
      inlineMcpTool: {
        serverName: "hindsight",
        toolName: "hindsight_recall",
        description: "Recall long-term project memories",
        sourceLabel: "Antigravity 原生",
      },
    });
    expect(decodeMcpToolMentionItemId(selected[0]!.itemId)).toEqual({
      serverName: "hindsight",
      toolName: "hindsight_recall",
    });
    expect(selected[1]).toMatchObject({
      sourceId: "mcp-tool",
      label: "exa · web_search_exa",
      inlineMcpTool: {
        serverName: "exa",
        toolName: "web_search_exa",
        description: "Search the web in real time using Exa",
      },
    });
  });

  it("supports syncing MCP tool definitions, initialQuery prefill, and closing via Escape", async () => {
    using env = stubFetch();
    const registry = AtomRegistry.make();
    registry.set(serverSettingsMocks.settingsAtom!, null);

    let syncCalls = 0;
    let lastSyncBody: Record<string, unknown> | null = null;
    env.fetchMock.mockImplementation(async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/workbench/tools/metadata")) {
        return jsonResponse({
          ok: true,
          data: {
            probingMcpNames: [],
            servers: {},
            nativeServers: [
              {
                name: "magpie",
                transportType: "stdio",
                summary: "magpie-mcp",
                sourceLabel: "Codex 原生",
                managedByT3: false,
              },
            ],
          },
        });
      }
      if (url.includes("/api/workbench/tools/mcp-sync")) {
        syncCalls += 1;
        lastSyncBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return jsonResponse({
          ok: true,
          data: {
            probingMcpNames: [],
            servers: {
              magpie: {
                name: "magpie",
                source: "probed",
                tools: [
                  {
                    name: "magpie_search",
                    description: "按语义搜索本地代码仓库",
                  },
                ],
                instructions: null,
                note: "",
                probing: false,
                lastError: null,
                updatedAt: "2026-12-15T00:01:00Z",
              },
            },
            nativeServers: [
              {
                name: "magpie",
                transportType: "stdio",
                summary: "magpie-mcp",
                sourceLabel: "Codex 原生",
                managedByT3: false,
              },
            ],
          },
        });
      }
      return jsonResponse({ error: { code: "not_found", message: url } }, 404);
    });

    const onClose = vi.fn();
    await using _screen = await render(
      <RegistryContext.Provider value={registry}>
        <WorkbenchMentionPicker
          source="mcp-tool"
          environmentId="env-local"
          projectId="proj-2"
          driver="codex"
          cwd="/work/repo"
          initialQuery="magpie"
          onSelect={vi.fn()}
          onClose={onClose}
        />
      </RegistryContext.Provider>,
    );

    const dialog = document.body.querySelector<HTMLDivElement>(
      'div[data-mcp-tool-mention-picker="true"]',
    )!;
    await vi.waitFor(() => expect(dialog.textContent).toContain("暂无可用 MCP 工具"));

    const searchInput = dialog.querySelector<HTMLInputElement>(
      'input[data-mcp-picker-search="true"]',
    )!;
    expect(searchInput.value).toBe("magpie");

    const syncBtn = dialog.querySelector<HTMLButtonElement>(
      'button[data-mcp-picker-sync-btn="true"]',
    )!;
    await act(async () => {
      syncBtn.click();
    });

    await vi.waitFor(() => expect(dialog.textContent).toContain("magpie_search"));
    expect(syncCalls).toBe(1);
    expect(lastSyncBody).toEqual({
      environmentId: "env-local",
      projectId: "proj-2",
      driver: "codex",
      cwd: "/work/repo",
    });

    await userEvent.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("respects thread-level toolOverrides when enabling project-disabled MCPs and disabling project-enabled MCPs", async () => {
    using env = stubFetch();
    const registry = AtomRegistry.make();
    const projectId = ProjectId.make("proj-thread-override");
    const threadId = "thread-override-1";
    const settings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      mcpServers: {
        [McpServerName.make("exa")]: {
          enabled: true,
          transport: { type: "http", url: "https://mcp.exa.ai/mcp", headers: [] },
        },
        [McpServerName.make("tencent-gh-reader")]: {
          enabled: true,
          transport: { type: "stdio", command: "gh-reader", args: [], env: [] },
        },
      },
      projectSettingsOverrides: {
        [projectId]: {
          mcpServers: {
            [McpServerName.make("tencent-gh-reader")]: { enabled: false },
          },
        },
      },
    };
    registry.set(serverSettingsMocks.settingsAtom!, settings);
    serverSettingsMocks.threadToolOverridesByKey.set(`env-local:${threadId}`, {
      mcpServers: {
        [McpServerName.make("exa")]: false,
        [McpServerName.make("tencent-gh-reader")]: true,
      },
    });

    env.fetchMock.mockImplementation(async (input) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/workbench/tools/metadata")) {
        return jsonResponse({
          ok: true,
          data: {
            probingMcpNames: [],
            servers: {
              exa: {
                name: "exa",
                source: "probed",
                tools: [{ name: "web_search_exa", description: "Exa search" }],
                instructions: null,
                note: "",
                probing: false,
                lastError: null,
                updatedAt: "2026-12-15T00:00:00Z",
              },
              "tencent-gh-reader": {
                name: "tencent-gh-reader",
                source: "probed",
                tools: [{ name: "gh_reader_list_sites", description: "List reader sites" }],
                instructions: null,
                note: "",
                probing: false,
                lastError: null,
                updatedAt: "2026-12-15T00:00:00Z",
              },
            },
            nativeServers: [],
          },
        });
      }
      if (url.includes("/api/workbench/tools/translate-descriptions")) {
        return jsonResponse({
          ok: true,
          data: { translations: {}, degraded: false, cachedCount: 0, translatedCount: 0 },
        });
      }
      return jsonResponse({ error: { code: "not_found", message: url } }, 404);
    });

    try {
      await using _screen = await render(
        <RegistryContext.Provider value={registry}>
          <WorkbenchMentionPicker
            source="mcp-tool"
            environmentId="env-local"
            projectId={projectId}
            threadId={threadId}
            driver="antigravity"
            cwd="/work/repo"
            onSelect={vi.fn()}
            onClose={vi.fn()}
          />
        </RegistryContext.Provider>,
      );

      const dialog = document.body.querySelector<HTMLDivElement>(
        'div[data-mcp-tool-mention-picker="true"]',
      )!;
      await vi.waitFor(() => expect(dialog.textContent).toContain("gh_reader_list_sites"));
      expect(dialog.textContent).not.toContain("web_search_exa");
      expect(
        dialog.querySelector('button[data-mcp-picker-server-pill="tencent-gh-reader"]'),
      ).not.toBeNull();
      expect(dialog.querySelector('button[data-mcp-picker-server-pill="exa"]')).toBeNull();
    } finally {
      serverSettingsMocks.threadToolOverridesByKey.delete(`env-local:${threadId}`);
    }
  });
});
