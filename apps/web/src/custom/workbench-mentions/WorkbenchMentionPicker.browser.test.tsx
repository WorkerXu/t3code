import { describe, expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";
import { WorkbenchMentionPicker } from "./WorkbenchMentionPicker";
import type { WorkbenchMentionChip } from "./workbenchMentionStore";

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
});
