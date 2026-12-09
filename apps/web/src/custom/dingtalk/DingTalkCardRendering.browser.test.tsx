import { describe, expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";
import { ToastProvider } from "../../components/ui/toast";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { resetWorkbenchHealthCache } from "../skill-search/api";
import type { DingTalkMessageData } from "../workbench/api";
import { DingTalkPage } from "./DingTalkPage";

let mockLocalEnvironmentId: string | null = "env-local";

vi.mock(import("@effect/atom-react"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    useAtomValue: (atom: unknown) =>
      atom === localEnvironmentIdAtom
        ? (mockLocalEnvironmentId as never)
        : actual.useAtomValue(atom as never),
  };
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function stubConversationWithMessages(
  messages: readonly DingTalkMessageData[],
  options: {
    readonly onScrape?: (body: Record<string, unknown>) => Response;
  } = {},
) {
  mockLocalEnvironmentId = "env-local";
  resetWorkbenchHealthCache();
  const fetchMock = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", fetchMock);

  fetchMock.mockImplementation(async (input, init) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes("/api/workbench/webpage/scrape")) {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      if (options.onScrape) return options.onScrape(body);
      return jsonResponse({
        webpage: {
          url: String(body.url ?? ""),
          finalUrl: String(body.url ?? ""),
          host: "activity.aihuishou.com",
          title: "爱回收活动详情",
          description: null,
          markdown: "# 爱回收活动详情\n\n这是手动抓取后的正文内容。",
          engine: "local-fetch",
          truncated: false,
          fetchedAt: 1760000100000,
          cached: false,
        },
      });
    }
    if (url.includes("/api/workbench/health")) {
      return jsonResponse({ ok: true, pid: 100, uptimeMs: 100, localEnvironmentId: "env-local" });
    }
    if (url.includes("/api/workbench/dingtalk/status")) {
      return jsonResponse({
        dws: {
          installed: true,
          managed: true,
          version: "v1.0.68",
          expectedVersion: "v1.0.68",
          executable: "/tmp/dws",
          installing: false,
          installError: null,
          downloadedBytes: 0,
          totalBytes: null,
        },
        auth: {
          installed: true,
          authenticated: true,
          userId: "u-1",
          userName: "测试用户",
          corpName: "测试企业",
          errorCode: null,
        },
        login: {
          state: "idle",
          userCode: null,
          verificationUri: null,
          expiresAt: null,
          errorCode: null,
        },
        events: { running: true, pid: 200, restarts: 0 },
      });
    }
    if (url.includes("/api/workbench/dingtalk/conversations")) {
      return jsonResponse({
        available: true,
        pending: false,
        errorCode: null,
        conversations: [
          {
            conversationId: "cid-cards",
            title: "卡片渲染验证群",
            singleChat: false,
            unreadCount: 0,
            lastMessageAt: 1760000100000,
            muted: false,
            preview: "张三：[分享] 爱回收",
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
          conversationId: "cid-cards",
          title: "卡片渲染验证群",
          singleChat: false,
          unreadCount: 0,
          lastMessageAt: 1760000100000,
          muted: false,
        },
        messages,
      });
    }
    if (url.includes("/api/workbench/dingtalk/mark-viewed")) return jsonResponse({});
    if (url.includes("/api/workbench/dingtalk/mark-read")) {
      return jsonResponse({
        ok: true,
        conversationId: "cid-cards",
        messageId: messages[0]?.messageId ?? null,
        mode: "mark-read",
        deduplicated: false,
        unreadCount: 0,
        viewedAt: 1760000100000,
        errorCode: null,
      });
    }
    if (url.includes("/api/workbench/dingtalk/members")) {
      return jsonResponse({ available: true, errorCode: null, members: [] });
    }
    if (url.includes("/api/workbench/dingtalk/prefetch")) {
      return jsonResponse({ started: 0 });
    }
    return jsonResponse({ error: { code: "not_found", message: url } }, 404);
  });

  return {
    fetchMock,
    [Symbol.dispose]() {
      vi.unstubAllGlobals();
    },
  };
}

describe("DingTalkPage card, link & markdown rendering", () => {
  it("renders share link cards, structured chain/unsupported cards, bare URLs with attached @mentions, unwrapped dingtalk links, markdown alerts, and blocks unsafe schemes", async () => {
    const sampleMessages: DingTalkMessageData[] = [
      {
        messageId: "m-json-text",
        conversationId: "cid-cards",
        senderName: "研发甲",
        senderId: "dt-6",
        createdAt: 1760000070000,
        text: '{"requestId":"req-1","categoryId":576,"brandName":"RIMOWA"}',
        unsupported: false,
        mine: false,
      },
      {
        messageId: "m-md-alert",
        conversationId: "cid-cards",
        senderName: "云监控机器人",
        senderId: "bot-1",
        createdAt: 1760000060000,
        bot: true,
        cardTitle: "【云监控】节点内存告警",
        format: "markdown",
        text: [
          ">**告警名称:** [节点内存使用率_saas](dingtalk://dingtalkclient/page/link?url=https%3A%2F%2Fmonitor.example.com%2Falert%2F1&pc_slide=true)",
          ">- **当前值:** `92.5%`",
          "---",
          "### 排查项",
          "- 检查 [运行手册](https://wiki.example.com/oom) 与 [日程](dingtalk://dingtalkclient/page/calendar?id=9)",
          "- 过滤危险链接 [点我](javascript:alert(1))",
        ].join("\n"),
        unsupported: false,
        mine: false,
      },
      {
        messageId: "m-bare-mention",
        conversationId: "cid-cards",
        senderName: "设计乙",
        senderId: "dt-5",
        createdAt: 1760000050000,
        text: "设计稿已更新 https://www.figma.com/design/abc?node-id=1-2&t=abc@靳春(靳春) 请确认",
        unsupported: false,
        mine: false,
      },
      {
        messageId: "m-unsafe-card",
        conversationId: "cid-cards",
        senderName: "测试丙",
        senderId: "dt-4",
        createdAt: 1760000040000,
        text: "",
        cardTitle: "[分享] 危险协议卡片",
        card: {
          kind: "link",
          label: "分享",
          title: "危险协议卡片",
          url: "javascript:alert(1)",
        },
        unsupported: false,
        mine: false,
      },
      {
        messageId: "m-unsupported",
        conversationId: "cid-cards",
        senderName: "系统",
        senderId: "dt-3",
        createdAt: 1760000030000,
        text: "",
        cardTitle: "[卡片] 在钉钉中查看",
        card: {
          kind: "unsupported",
          label: "卡片",
          title: "在钉钉中查看",
        },
        unsupported: true,
        mine: false,
      },
      {
        messageId: "m-legacy-unsupported",
        conversationId: "cid-cards",
        senderName: "旧缓存",
        senderId: "dt-7",
        createdAt: 1760000025000,
        text: "",
        cardTitle: "[卡片] 在手机上查看",
        unsupported: true,
        mine: false,
      },
      {
        messageId: "m-chain",
        conversationId: "cid-cards",
        senderName: "行政",
        senderId: "dt-2",
        createdAt: 1760000020000,
        text: "",
        cardTitle: "[群接龙] 周五聚餐报名",
        card: {
          kind: "chain",
          label: "群接龙",
          title: "周五聚餐报名",
          description: "已有 5 人参与，详情见 https://dinner.example.com/plan",
        },
        unsupported: false,
        mine: false,
      },
      {
        messageId: "m-share",
        conversationId: "cid-cards",
        senderName: "张三",
        senderId: "dt-1",
        createdAt: 1760000010000,
        text: "",
        cardTitle: "[分享] 爱回收",
        card: {
          kind: "link",
          label: "分享",
          title: "爱回收",
          url: "https://activity.aihuishou.com/n/minions-download",
          host: "activity.aihuishou.com",
        },
        unsupported: false,
        mine: false,
      },
    ];

    using _env = stubConversationWithMessages(sampleMessages);

    await using _screen = await render(
      <ToastProvider>
        <DingTalkPage />
      </ToastProvider>,
    );

    await vi.waitFor(() => expect(document.body.textContent).toContain("卡片渲染验证群"));
    const convButton = [...document.querySelectorAll("button")].find((btn) =>
      btn.textContent?.includes("卡片渲染验证群"),
    );
    expect(convButton).toBeDefined();
    await act(async () => {
      convButton!.click();
    });

    await vi.waitFor(() => expect(document.body.textContent).toContain("爱回收"));

    // 1. Share link card renders as a clickable external anchor with title and host, NOT fallback copy
    const shareLink = document.querySelector<HTMLAnchorElement>(
      'a[href="https://activity.aihuishou.com/n/minions-download"]',
    );
    expect(shareLink).not.toBeNull();
    expect(shareLink?.target).toBe("_blank");
    expect(shareLink?.rel).toContain("noopener");
    expect(shareLink?.rel).toContain("noreferrer");
    expect(shareLink?.textContent).toContain("分享");
    expect(shareLink?.textContent).toContain("爱回收");
    expect(shareLink?.textContent).toContain("activity.aihuishou.com");
    expect(document.body.textContent).not.toContain("[卡片] 在手机上查看");

    // 2. Chain card without card.url renders structured card and linkifies URL inside description
    expect(document.body.textContent).toContain("群接龙");
    expect(document.body.textContent).toContain("周五聚餐报名");
    const chainDescLink = document.querySelector<HTMLAnchorElement>(
      'a[href="https://dinner.example.com/plan"]',
    );
    expect(chainDescLink).not.toBeNull();

    // 3. Unsupported card renders muted notice without any anchor
    expect(document.body.textContent).toContain("卡片 · 暂不支持预览，请在钉钉中查看");

    // 4. Unsafe card URL does NOT render an <a> tag
    expect(document.body.textContent).toContain("危险协议卡片");
    const allLinks = [...document.querySelectorAll("a")];
    expect(allLinks.some((a) => (a.getAttribute("href") ?? "").startsWith("javascript:"))).toBe(
      false,
    );

    // 5. Bare URL immediately followed by @靳春(靳春) splits cleanly into link + highlighted @mention
    const figmaLink = document.querySelector<HTMLAnchorElement>(
      'a[href="https://www.figma.com/design/abc?node-id=1-2&t=abc"]',
    );
    expect(figmaLink).not.toBeNull();
    expect(figmaLink?.textContent).toBe("https://www.figma.com/design/abc?node-id=1-2&t=abc");
    const mentionSpan = [...document.querySelectorAll("span")].find(
      (el) => el.textContent === "@靳春",
    );
    expect(mentionSpan).toBeDefined();
    expect(mentionSpan?.className).toContain("text-primary");

    // 6. Bot Markdown alert card renders blockquote, bold, inline code, list, hr, unwrapped dingtalk link, and plain non-http dingtalk/javascript labels
    expect(document.body.textContent).toContain("【云监控】节点内存告警");
    const alertLink = document.querySelector<HTMLAnchorElement>(
      'a[href="https://monitor.example.com/alert/1"]',
    );
    expect(alertLink).not.toBeNull();
    expect(alertLink?.textContent).toBe("节点内存使用率_saas");

    const wikiLink = document.querySelector<HTMLAnchorElement>(
      'a[href="https://wiki.example.com/oom"]',
    );
    expect(wikiLink).not.toBeNull();
    expect(wikiLink?.textContent).toBe("运行手册");

    expect(document.querySelector("blockquote")).not.toBeNull();
    expect(document.querySelector("strong")?.textContent).toContain("告警名称:");
    expect(document.querySelector("code")?.textContent).toBe("92.5%");
    expect(document.querySelector("hr")).not.toBeNull();
    expect(document.querySelector("ul li")).not.toBeNull();

    // Non-http dingtalk:// calendar link and javascript: link render label text only (no <a>)
    expect(document.body.textContent).toContain("日程");
    expect(document.body.textContent).toContain("点我");
    expect(allLinks.some((a) => a.textContent === "日程")).toBe(false);
    expect(allLinks.some((a) => a.textContent === "点我")).toBe(false);

    // 7. Pasted JSON remains visible verbatim
    expect(document.body.textContent).toContain(
      '{"requestId":"req-1","categoryId":576,"brandName":"RIMOWA"}',
    );
  });

  it("renders sibling manual '抓正文' button on safe link cards with zero auto-fetch and opens webpage preview modal on click", async () => {
    const scrapeCalls: Array<Record<string, unknown>> = [];
    const sampleMessages: DingTalkMessageData[] = [
      {
        messageId: "m-share-scrape",
        conversationId: "cid-cards",
        senderName: "张三",
        senderId: "dt-1",
        createdAt: 1760000010000,
        text: "",
        cardTitle: "[分享] 爱回收",
        card: {
          kind: "link",
          label: "分享",
          title: "爱回收",
          url: "https://activity.aihuishou.com/n/minions-download",
          host: "activity.aihuishou.com",
        },
        unsupported: false,
        mine: false,
      },
      {
        messageId: "m-unsafe-no-scrape",
        conversationId: "cid-cards",
        senderName: "测试丙",
        senderId: "dt-4",
        createdAt: 1760000005000,
        text: "",
        cardTitle: "[分享] 危险链接",
        card: {
          kind: "link",
          label: "分享",
          title: "危险链接",
          url: "javascript:alert(1)",
        },
        unsupported: false,
        mine: false,
      },
    ];

    using _env = stubConversationWithMessages(sampleMessages, {
      onScrape: (body) => {
        scrapeCalls.push(body);
        return jsonResponse({
          webpage: {
            url: String(body.url ?? ""),
            finalUrl: String(body.url ?? ""),
            host: "activity.aihuishou.com",
            title: body.refresh ? "爱回收活动详情（已刷新）" : "爱回收活动详情",
            description: null,
            markdown: body.refresh
              ? "# 刷新后的正文"
              : "# 爱回收活动详情\n\n这是手动抓取后的正文内容。",
            engine: "local-fetch",
            truncated: false,
            fetchedAt: 1760000100000,
            cached: false,
          },
        });
      },
    });

    await using _screen = await render(
      <ToastProvider>
        <DingTalkPage />
      </ToastProvider>,
    );

    await vi.waitFor(() => expect(document.body.textContent).toContain("卡片渲染验证群"));
    const convButton = [...document.querySelectorAll("button")].find((btn) =>
      btn.textContent?.includes("卡片渲染验证群"),
    );
    await act(async () => {
      convButton!.click();
    });

    await vi.waitFor(() => expect(document.body.textContent).toContain("爱回收"));

    // Zero auto-fetch on render!
    expect(scrapeCalls).toHaveLength(0);

    // Exactly 1 "复制链接" button and 1 "抓正文" button (for safe link card only, NOT for javascript: card), and NEVER nested inside <a>
    const copyButtons = [...document.querySelectorAll("button")].filter(
      (btn) => btn.textContent?.trim() === "复制链接",
    );
    expect(copyButtons).toHaveLength(1);
    expect(copyButtons[0]?.closest("a")).toBeNull();

    const writeTextMock = vi.fn().mockResolvedValue(undefined);
    const originalClipboard = navigator.clipboard;
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: writeTextMock },
    });
    try {
      await act(async () => {
        copyButtons[0]!.click();
      });
      await vi.waitFor(() =>
        expect(writeTextMock).toHaveBeenCalledWith(
          "https://activity.aihuishou.com/n/minions-download",
        ),
      );
      await vi.waitFor(() => expect(copyButtons[0]?.textContent?.trim()).toBe("已复制"));
    } finally {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: originalClipboard,
      });
    }

    const scrapeButtons = [...document.querySelectorAll("button")].filter(
      (btn) => btn.textContent?.trim() === "抓正文",
    );
    expect(scrapeButtons).toHaveLength(1);
    expect(scrapeButtons[0]?.closest("a")).toBeNull();

    // Click "抓正文" -> scrapes on demand and opens preview modal
    await act(async () => {
      scrapeButtons[0]!.click();
    });

    await vi.waitFor(() =>
      expect(document.body.textContent).toContain("这是手动抓取后的正文内容。"),
    );
    expect(scrapeCalls).toHaveLength(1);
    expect(scrapeCalls[0]).toMatchObject({
      environmentId: "env-local",
      url: "https://activity.aihuishou.com/n/minions-download",
    });
    expect(scrapeCalls[0]?.refresh).toBeUndefined();
    expect(document.body.textContent).toContain("本地解析");

    // Click "重新抓取" -> sends refresh: true
    const refreshBtn = [...document.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "重新抓取",
    );
    expect(refreshBtn).toBeDefined();
    await act(async () => {
      refreshBtn!.click();
    });
    await vi.waitFor(() => expect(document.body.textContent).toContain("刷新后的正文"));
    expect(scrapeCalls).toHaveLength(2);
    expect(scrapeCalls[1]).toMatchObject({
      environmentId: "env-local",
      url: "https://activity.aihuishou.com/n/minions-download",
      refresh: true,
    });

    // Pressing Escape on window closes the webpage preview modal even when focus is outside the portal
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await vi.waitFor(() =>
      expect(
        document.body.querySelector('div[role="dialog"][aria-label="网页正文预览"]'),
      ).toBeNull(),
    );
  });

  it("shows an error toast when copying a link card URL is rejected by the browser clipboard", async () => {
    const sampleMessages: DingTalkMessageData[] = [
      {
        messageId: "m-copy-fail",
        conversationId: "cid-cards",
        senderName: "张三",
        senderId: "dt-1",
        createdAt: 1760000010000,
        text: "",
        cardTitle: "[分享] 爱回收",
        card: {
          kind: "link",
          label: "分享",
          title: "爱回收",
          url: "https://activity.aihuishou.com/n/minions-download",
          host: "activity.aihuishou.com",
        },
        unsupported: false,
        mine: false,
      },
    ];
    using _env = stubConversationWithMessages(sampleMessages);

    await using _screen = await render(
      <ToastProvider>
        <DingTalkPage />
      </ToastProvider>,
    );

    await vi.waitFor(() => expect(document.body.textContent).toContain("卡片渲染验证群"));
    const convButton = [...document.querySelectorAll("button")].find((btn) =>
      btn.textContent?.includes("卡片渲染验证群"),
    );
    await act(async () => {
      convButton!.click();
    });
    await vi.waitFor(() => expect(document.body.textContent).toContain("复制链接"));

    const copyButton = [...document.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "复制链接",
    );
    expect(copyButton).toBeDefined();

    const originalClipboard = navigator.clipboard;
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: vi.fn().mockRejectedValue(new DOMException("Denied", "NotAllowedError")),
      },
    });
    try {
      await act(async () => {
        copyButton!.click();
      });
      await vi.waitFor(() =>
        expect(document.body.textContent).toContain("复制链接失败，请手动复制。"),
      );
      expect(copyButton?.textContent?.trim()).toBe("复制链接");
    } finally {
      errorSpy.mockRestore();
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: originalClipboard,
      });
    }
  });

  it("renders quick-copy buttons for text, grouped, and structured card messages while omitting pure media and unsupported cards", async () => {
    const sqlText =
      "/*TAG:main975_add*/ INSERT INTO e_user(id) VALUES (1);\nUPDATE e_user SET is_manger=0 WHERE id=87;";
    const sampleMessages: DingTalkMessageData[] = [
      {
        messageId: "m-pure-file",
        conversationId: "cid-cards",
        senderName: "张三",
        senderId: "dt-1",
        createdAt: 1760000090000,
        text: "",
        resources: [
          {
            kind: "file",
            name: "report.xlsx",
            sizeBytes: 2048,
            resourceId: "file-1",
            resourceIdType: "downloadCode",
          },
        ],
        unsupported: false,
        mine: false,
      },
      {
        messageId: "m-pure-image",
        conversationId: "cid-cards",
        senderName: "张三",
        senderId: "dt-1",
        createdAt: 1760000080000,
        text: "",
        resources: [
          {
            kind: "image",
            name: "photo.png",
            resourceId: "img-1",
            resourceIdType: "downloadCode",
          },
        ],
        unsupported: false,
        mine: false,
      },
      {
        messageId: "m-unsupported-no-copy",
        conversationId: "cid-cards",
        senderName: "系统",
        senderId: "dt-3",
        createdAt: 1760000070000,
        text: "",
        cardTitle: "[卡片] 在钉钉中查看",
        card: {
          kind: "unsupported",
          label: "卡片",
          title: "在钉钉中查看",
        },
        unsupported: true,
        mine: false,
      },
      {
        messageId: "m-unsafe-link-card",
        conversationId: "cid-cards",
        senderName: "测试丙",
        senderId: "dt-4",
        createdAt: 1760000060000,
        text: "",
        cardTitle: "[分享] 危险协议卡片",
        card: {
          kind: "link",
          label: "分享",
          title: "危险协议卡片",
          url: "javascript:alert(1)",
        },
        unsupported: false,
        mine: false,
      },
      {
        messageId: "m-share-copy",
        conversationId: "cid-cards",
        senderName: "张三",
        senderId: "dt-1",
        createdAt: 1760000050000,
        text: "",
        cardTitle: "[分享] 爱回收",
        card: {
          kind: "link",
          label: "分享",
          title: "爱回收",
          url: "https://activity.aihuishou.com/n/minions-download",
          host: "activity.aihuishou.com",
        },
        unsupported: false,
        mine: false,
      },
      {
        messageId: "m-alert-copy",
        conversationId: "cid-cards",
        senderName: "云监控机器人",
        senderId: "bot-1",
        createdAt: 1760000040000,
        bot: true,
        cardTitle: "【云监控】节点内存告警",
        format: "markdown",
        text: "> 当前值: 92.5%",
        unsupported: false,
        mine: false,
      },
      {
        messageId: "m-grouped-text",
        conversationId: "cid-cards",
        senderName: "going",
        senderId: "dt-9",
        createdAt: 1760000020000,
        text: "抽空review这个mr，安心买列表想支持多状态筛选",
        unsupported: false,
        mine: false,
      },
      {
        messageId: "m-sql-text",
        conversationId: "cid-cards",
        senderName: "going",
        senderId: "dt-9",
        createdAt: 1760000010000,
        text: sqlText,
        unsupported: false,
        mine: false,
      },
    ];
    using _env = stubConversationWithMessages(sampleMessages);

    await using _screen = await render(
      <ToastProvider>
        <DingTalkPage />
      </ToastProvider>,
    );

    await vi.waitFor(() => expect(document.body.textContent).toContain("卡片渲染验证群"));
    const convButton = [...document.querySelectorAll("button")].find((btn) =>
      btn.textContent?.includes("卡片渲染验证群"),
    );
    await act(async () => {
      convButton!.click();
    });
    await vi.waitFor(() => expect(document.body.textContent).toContain("INSERT INTO e_user"));

    // Only the 5 copyable messages (sql, grouped text, alert, share card, unsafe-url title-only card) render quick-copy buttons
    const copyButtons = [
      ...document.querySelectorAll<HTMLButtonElement>('button[aria-label="复制消息"]'),
    ];
    expect(copyButtons).toHaveLength(5);

    const originalClipboard = navigator.clipboard;
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    try {
      // Messages render chronologically oldest -> newest: [0]=m-sql-text, [1]=m-grouped-text, [2]=m-alert-copy, [3]=m-share-copy, [4]=m-unsafe-link-card
      await act(async () => {
        copyButtons[0]!.click();
      });
      await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith(sqlText));
      await vi.waitFor(() => expect(copyButtons[0]?.getAttribute("aria-label")).toBe("已复制"));
      await vi.waitFor(() => expect(document.body.textContent).toContain("已复制消息内容。"));

      await act(async () => {
        copyButtons[1]!.click();
      });
      await vi.waitFor(() =>
        expect(writeText).toHaveBeenCalledWith("抽空review这个mr，安心买列表想支持多状态筛选"),
      );

      await act(async () => {
        copyButtons[2]!.click();
      });
      await vi.waitFor(() =>
        expect(writeText).toHaveBeenCalledWith("【云监控】节点内存告警\n> 当前值: 92.5%"),
      );

      await act(async () => {
        copyButtons[3]!.click();
      });
      await vi.waitFor(() =>
        expect(writeText).toHaveBeenCalledWith(
          "爱回收\nhttps://activity.aihuishou.com/n/minions-download",
        ),
      );

      await act(async () => {
        copyButtons[4]!.click();
      });
      await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith("危险协议卡片"));
    } finally {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: originalClipboard,
      });
    }
  });

  it("shows an error toast when quick-copying a message is rejected by the browser clipboard", async () => {
    const sampleMessages: DingTalkMessageData[] = [
      {
        messageId: "m-msg-copy-fail",
        conversationId: "cid-cards",
        senderName: "going",
        senderId: "dt-9",
        createdAt: 1760000010000,
        text: "需要复制的正文",
        unsupported: false,
        mine: true,
      },
    ];
    using _env = stubConversationWithMessages(sampleMessages);

    await using _screen = await render(
      <ToastProvider>
        <DingTalkPage />
      </ToastProvider>,
    );

    await vi.waitFor(() => expect(document.body.textContent).toContain("卡片渲染验证群"));
    const convButton = [...document.querySelectorAll("button")].find((btn) =>
      btn.textContent?.includes("卡片渲染验证群"),
    );
    await act(async () => {
      convButton!.click();
    });
    await vi.waitFor(() => expect(document.body.textContent).toContain("需要复制的正文"));

    const copyButton = document.querySelector<HTMLButtonElement>('button[aria-label="复制消息"]');
    expect(copyButton).not.toBeNull();

    const originalClipboard = navigator.clipboard;
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: vi.fn().mockRejectedValue(new DOMException("Denied", "NotAllowedError")),
      },
    });
    try {
      await act(async () => {
        copyButton!.click();
      });
      await vi.waitFor(() =>
        expect(document.body.textContent).toContain("复制消息失败，请手动复制。"),
      );
      expect(copyButton?.getAttribute("aria-label")).toBe("复制消息");
    } finally {
      errorSpy.mockRestore();
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: originalClipboard,
      });
    }
  });
});
