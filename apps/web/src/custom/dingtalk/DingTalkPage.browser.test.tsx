import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { ToastProvider, toastManager } from "../../components/ui/toast";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { resetWorkbenchHealthCache } from "../skill-search/api";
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

function stubFetch(localEnvironmentId: string | null) {
  mockLocalEnvironmentId = localEnvironmentId;
  resetWorkbenchHealthCache();
  const fetchMock = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", fetchMock);
  return {
    fetchMock,
    [Symbol.dispose]() {
      vi.unstubAllGlobals();
    },
  };
}

describe("DingTalkPage", () => {
  it("shows local-only notice when local environment is unavailable", async () => {
    using env = stubFetch(null);
    await using _screen = await render(
      <ToastProvider>
        <DingTalkPage />
      </ToastProvider>,
    );
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain("钉钉工作台仅在运行 Sidecar 的本机环境可用"),
    );
    expect(env.fetchMock).not.toHaveBeenCalled();
  });

  it("renders conversations, loads messages, and opens dispatch scoring modal", async () => {
    using env = stubFetch("env-local");
    env.fetchMock.mockImplementation(async (input) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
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
              conversationId: "cid-1",
              title: "普通群",
              singleChat: false,
              unreadCount: 2,
              lastMessageAt: 1760000000000,
              muted: false,
              preview: "张三：帮我查一下发货超时",
              atMe: true,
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
              messageId: "m-2",
              conversationId: "cid-1",
              senderName: "张三",
              senderId: "dt-1",
              createdAt: 1760000060000,
              text: "2026-11-30 17:38:56-环境-PROD\n异常堆栈：\nLine 1: com.example.Service.lock()\nLine 2: com.example.Service.syncOrder()\nLine 3: com.example.Proxy.invoke()\nLine 4: java.lang.reflect.Method.invoke()",
              unsupported: false,
              mine: false,
            },
            {
              messageId: "m-1",
              conversationId: "cid-1",
              senderName: "张三",
              senderId: "dt-1",
              createdAt: 1760000000000,
              text: "帮我查一下发货超时",
              unsupported: false,
              mine: false,
            },
          ],
        });
      }
      if (url.includes("/api/workbench/dingtalk/mark-viewed")) {
        return jsonResponse({});
      }
      if (url.includes("/api/workbench/dingtalk/mark-read")) {
        return jsonResponse({
          ok: true,
          conversationId: "cid-1",
          messageId: "m-2",
          mode: "mark-read",
          deduplicated: false,
          unreadCount: 0,
          viewedAt: 1760000060000,
          errorCode: null,
        });
      }
      if (url.includes("/api/workbench/dingtalk/mark-all-read")) {
        return jsonResponse({ ok: true, clearedCount: 1, errorCode: null });
      }
      if (url.includes("/api/workbench/dingtalk/members")) {
        return jsonResponse({
          available: true,
          errorCode: null,
          members: [
            { openDingTalkId: "dt-1", name: "张三" },
            { openDingTalkId: "dt-2", name: "李四" },
          ],
        });
      }
      if (url.includes("/api/workbench/dingtalk/send")) {
        return jsonResponse({ ok: true, openTaskId: "task-1", errorCode: null });
      }
      if (url.includes("/api/workbench/dingtalk/dispatch/score")) {
        return jsonResponse({
          failed: false,
          errorCode: null,
          suggestedAgentId: "order-helper",
          candidates: [
            {
              agentId: "order-helper",
              name: "order-helper",
              description: "排查订单和发货超时",
              ready: true,
              score: 0.88,
              alreadyDispatched: false,
            },
          ],
        });
      }
      return jsonResponse({ error: { code: "not_found", message: url } }, 404);
    });

    await using _screen = await render(
      <ToastProvider>
        <DingTalkPage />
      </ToastProvider>,
    );
    await vi.waitFor(() => expect(document.body.textContent).toContain("普通群"));

    const convButton = [...document.querySelectorAll("button")].find((btn) =>
      btn.textContent?.includes("普通群"),
    );
    expect(convButton).toBeDefined();
    await act(async () => {
      convButton!.click();
    });
    await vi.waitFor(() => expect(document.body.textContent).toContain("帮我查一下发货超时"));
    await vi.waitFor(() =>
      expect(
        env.fetchMock.mock.calls.some(([input]) =>
          String(
            typeof input === "string" ? input : input instanceof URL ? input : input.url,
          ).includes("/api/workbench/dingtalk/mark-read"),
        ),
      ).toBe(true),
    );

    const dispatchButtons = [...document.querySelectorAll("button")].filter((btn) =>
      btn.textContent?.includes("派发智能体"),
    );
    expect(dispatchButtons.length).toBeGreaterThanOrEqual(2);
    const groupedDispatch = dispatchButtons[1]!;
    const groupedBubble = groupedDispatch.parentElement!;
    await userEvent.hover(groupedBubble);
    expect(groupedDispatch.textContent).toContain("派发智能体");

    const replyBox = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="回复消息"]');
    expect(replyBox).not.toBeNull();
    await userEvent.click(replyBox!);
    await userEvent.type(replyBox!, "@张");
    await vi.waitFor(() => expect(document.querySelector('[role="listbox"]')).not.toBeNull());

    const option = document.querySelector<HTMLButtonElement>('[role="option"]');
    expect(option?.textContent).toContain("张三");
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(replyBox!.value).toBe("@张三 "));
    await userEvent.type(replyBox!, "收到");

    const sendButton = [...document.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "发送",
    );
    expect(sendButton).toBeDefined();
    await act(async () => {
      sendButton!.click();
    });
    await vi.waitFor(() =>
      expect(
        env.fetchMock.mock.calls.some(([input]) =>
          String(
            typeof input === "string" ? input : input instanceof URL ? input : input.url,
          ).includes("/api/workbench/dingtalk/send"),
        ),
      ).toBe(true),
    );

    const dispatchButton = dispatchButtons[0]!;
    await act(async () => {
      dispatchButton.click();
    });
    await vi.waitFor(() => expect(document.body.textContent).toContain("匹配度 88%"));
    expect(document.body.textContent).toContain("临时补充指令（可选）");
    expect(document.body.textContent).toContain("使用智能体");
    expect(document.body.textContent).toContain("直接派发");

    const directTab = [...document.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "直接派发",
    );
    expect(directTab).toBeDefined();
    await act(async () => {
      directTab!.click();
    });
    await vi.waitFor(() => expect(document.body.textContent).toContain("模型与推理强度"));
    expect(document.body.textContent).toContain("回复范围");
    expect(document.body.textContent).toContain("临时指令（可选）");
  });

  it("supports auto mark-read on open and SSE new message, manual mark-read, and mark-all-read", async () => {
    using env = stubFetch("env-local");
    const markReadPayloads: Array<Record<string, unknown>> = [];
    let markAllCalls = 0;
    let currentMessages = [
      {
        messageId: "m-10",
        conversationId: "cid-1",
        senderName: "张三",
        senderId: "dt-1",
        createdAt: 1760000100000,
        text: "初始未读消息",
        unsupported: false,
        mine: false,
      },
    ];
    let currentConversations = [
      {
        conversationId: "cid-1",
        title: "研发讨论群",
        singleChat: false,
        unreadCount: 2,
        lastMessageAt: 1760000100000,
        muted: false,
        preview: "张三：初始未读消息",
      },
      {
        conversationId: "cid-2",
        title: "值班告警群",
        singleChat: false,
        unreadCount: 3,
        lastMessageAt: 1760000090000,
        muted: false,
        preview: "告警：CPU 飙升",
      },
      {
        conversationId: "cid-3",
        title: "测试通知群",
        singleChat: false,
        unreadCount: 1,
        lastMessageAt: 1760000080000,
        muted: false,
        preview: "构建完成",
      },
    ];

    const sseListeners = new Set<(event: Event) => void>();
    class FakeEventSource {
      addEventListener(type: string, listener: EventListenerOrEventListenerObject) {
        if (type === "update" && typeof listener === "function") {
          sseListeners.add(listener);
        }
      }
      removeEventListener(type: string, listener: EventListenerOrEventListenerObject) {
        if (type === "update" && typeof listener === "function") {
          sseListeners.delete(listener);
        }
      }
      close() {
        sseListeners.clear();
      }
    }
    vi.stubGlobal("EventSource", FakeEventSource);

    env.fetchMock.mockImplementation(async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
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
          conversations: currentConversations,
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
            title: "研发讨论群",
            singleChat: false,
            unreadCount: 0,
            lastMessageAt: currentMessages[0]?.createdAt ?? 1760000100000,
            muted: false,
          },
          messages: currentMessages,
        });
      }
      if (url.includes("/api/workbench/dingtalk/mark-viewed")) {
        return jsonResponse({});
      }
      if (url.includes("/api/workbench/dingtalk/members")) {
        return jsonResponse({ available: true, errorCode: null, members: [] });
      }
      if (url.includes("/api/workbench/dingtalk/prefetch")) {
        return jsonResponse({ started: 0 });
      }
      if (url.includes("/api/workbench/dingtalk/mark-read")) {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        markReadPayloads.push(parsed);
        const cid = String(parsed.conversationId ?? "");
        const mid = typeof parsed.messageId === "string" ? parsed.messageId : null;
        if (cid !== "cid-1") {
          currentConversations = currentConversations.filter((c) => c.conversationId !== cid);
        }
        return jsonResponse({
          ok: true,
          conversationId: cid,
          messageId: mid,
          mode: mid ? "mark-read" : "clear-red-point",
          deduplicated: false,
          unreadCount: 0,
          viewedAt: 1760000200000,
          errorCode: null,
        });
      }
      if (url.includes("/api/workbench/dingtalk/mark-all-read")) {
        markAllCalls += 1;
        currentConversations = currentConversations
          .filter((c) => c.conversationId === "cid-1")
          .map((c) => ({ ...c, unreadCount: 0 }));
        return jsonResponse({ ok: true, clearedCount: 2, errorCode: null });
      }
      return jsonResponse({ error: { code: "not_found", message: url } }, 404);
    });

    await using _screen = await render(
      <ToastProvider>
        <DingTalkPage />
      </ToastProvider>,
    );
    await vi.waitFor(() => expect(document.body.textContent).toContain("研发讨论群"));
    expect(document.body.textContent).toContain("值班告警群");

    // 1. Open unread conversation -> auto-syncs mark-read with latest real messageId m-10
    const convButton = [...document.querySelectorAll("button")].find((btn) =>
      btn.textContent?.includes("研发讨论群"),
    );
    expect(convButton).toBeDefined();
    await act(async () => {
      convButton!.click();
    });
    await vi.waitFor(() => expect(markReadPayloads.length).toBe(1));
    expect(markReadPayloads[0]).toMatchObject({
      conversationId: "cid-1",
      messageId: "m-10",
    });

    // 2. Receive new SSE message while staying in cid-1 -> auto-syncs new messageId m-11
    currentMessages = [
      {
        messageId: "m-11",
        conversationId: "cid-1",
        senderName: "李四",
        senderId: "dt-2",
        createdAt: 1760000200000,
        text: "收到新消息",
        unsupported: false,
        mine: false,
      },
      ...currentMessages,
    ];
    await act(async () => {
      const event = new MessageEvent("update", {
        data: JSON.stringify({ type: "message", conversationId: "cid-1", at: 1760000200000 }),
      });
      for (const listener of sseListeners) listener(event);
    });
    await vi.waitFor(() => expect(markReadPayloads.length).toBe(2));
    expect(markReadPayloads[1]).toMatchObject({
      conversationId: "cid-1",
      messageId: "m-11",
    });

    // 3. Re-emitting SSE with no newer message does NOT re-trigger auto mark-read
    await act(async () => {
      const event = new MessageEvent("update", {
        data: JSON.stringify({ type: "message", conversationId: "cid-1", at: 1760000200001 }),
      });
      for (const listener of sseListeners) listener(event);
    });
    await vi.waitFor(() => expect(document.body.textContent).toContain("收到新消息"));
    expect(markReadPayloads.length).toBe(2);

    // 4. Manual "标记已读" button in conversation header -> forces mark-read with m-11
    const manualMarkReadBtn = [...document.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "标记已读",
    );
    expect(manualMarkReadBtn).toBeDefined();
    await act(async () => {
      manualMarkReadBtn!.click();
    });
    await vi.waitFor(() => expect(markReadPayloads.length).toBe(3));
    expect(markReadPayloads[2]).toMatchObject({
      conversationId: "cid-1",
      messageId: "m-11",
      force: true,
    });
    await vi.waitFor(() => expect(document.body.textContent).toContain("已同步标记该会话为已读。"));

    // 4b. Quick-action "标记已读" on non-selected unread row -> falls back to clear-red-point
    const rowQuickBtn = document.querySelector<HTMLButtonElement>(
      'button[aria-label="标记「测试通知群」已读"]',
    );
    expect(rowQuickBtn).not.toBeNull();
    await act(async () => {
      rowQuickBtn!.click();
    });
    await vi.waitFor(() => expect(markReadPayloads.length).toBe(4));
    expect(markReadPayloads[3]).toMatchObject({
      conversationId: "cid-3",
      force: true,
    });
    expect(markReadPayloads[3]?.messageId).toBeUndefined();
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain("已同步清除该会话未读红点。"),
    );
    await vi.waitFor(() => expect(document.body.textContent).not.toContain("测试通知群"));

    // 5. Manual "全部已读" in sidebar header (two-step inline confirmation)
    const markAllBtn = [...document.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "全部已读",
    );
    expect(markAllBtn).toBeDefined();
    expect((markAllBtn as HTMLButtonElement).disabled).toBe(false);
    await act(async () => {
      markAllBtn!.click();
    });
    const confirmAllBtn = [...document.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "确认已读",
    );
    expect(confirmAllBtn).toBeDefined();
    const toastAddSpy = vi.spyOn(toastManager, "add");
    try {
      await act(async () => {
        confirmAllBtn!.click();
      });
      await vi.waitFor(() => expect(markAllCalls).toBe(1));
      await vi.waitFor(() =>
        expect(document.body.textContent).toContain("已将全部未读会话（2 个）同步标记为已读。"),
      );
      expect(toastAddSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "success",
          title: "已将全部未读会话（2 个）同步标记为已读。",
          timeout: 3_000,
        }),
      );
      expect(document.body.textContent).not.toContain("值班告警群");
    } finally {
      toastAddSpy.mockRestore();
    }
  });

  it("shows opt-in link-content checkbox unchecked by default in dispatch modal and passes includeLinkContent only when checked", async () => {
    using env = stubFetch("env-local");
    const preparePayloads: Array<Record<string, unknown>> = [];
    const scrapeCalls: string[] = [];

    env.fetchMock.mockImplementation(async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/workbench/webpage/scrape")) {
        scrapeCalls.push(url);
        return jsonResponse(
          { error: { code: "unexpected", message: "should not auto scrape" } },
          500,
        );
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
              conversationId: "cid-link",
              title: "文档分享群",
              singleChat: false,
              unreadCount: 0,
              lastMessageAt: 1760000000000,
              muted: false,
              preview: "[分享] API 规范",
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
            conversationId: "cid-link",
            title: "文档分享群",
            singleChat: false,
            unreadCount: 0,
            lastMessageAt: 1760000000000,
            muted: false,
          },
          messages: [
            {
              messageId: "m-link-doc",
              conversationId: "cid-link",
              senderName: "张三",
              senderId: "dt-1",
              createdAt: 1760000000000,
              text: "请参考这篇规范",
              cardTitle: "[分享] API 规范",
              card: {
                kind: "link",
                label: "分享",
                title: "API 规范",
                url: "https://docs.example.com/api-spec",
                host: "docs.example.com",
              },
              unsupported: false,
              mine: false,
            },
          ],
        });
      }
      if (url.includes("/api/workbench/dingtalk/mark-viewed")) return jsonResponse({});
      if (url.includes("/api/workbench/dingtalk/mark-read")) {
        return jsonResponse({
          ok: true,
          conversationId: "cid-link",
          messageId: "m-link-doc",
          mode: "mark-read",
          deduplicated: false,
          unreadCount: 0,
          viewedAt: 1760000000000,
          errorCode: null,
        });
      }
      if (url.includes("/api/workbench/dingtalk/members")) {
        return jsonResponse({ available: true, errorCode: null, members: [] });
      }
      if (url.includes("/api/workbench/dingtalk/prefetch")) {
        return jsonResponse({ started: 0 });
      }
      if (url.includes("/api/workbench/dingtalk/dispatch/score")) {
        return jsonResponse({
          failed: false,
          errorCode: null,
          suggestedAgentId: "doc-helper",
          candidates: [
            {
              agentId: "doc-helper",
              name: "doc-helper",
              description: "阅读文档并给出结论",
              ready: true,
              score: 0.92,
              alreadyDispatched: false,
            },
          ],
        });
      }
      if (url.includes("/api/workbench/dingtalk/dispatch/prepare")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        preparePayloads.push(body);
        return jsonResponse({
          items: [{ agentId: "doc-helper", name: "doc-helper", ok: false, error: "测试拦截" }],
        });
      }
      return jsonResponse({ error: { code: "not_found", message: url } }, 404);
    });

    await using _screen = await render(
      <ToastProvider>
        <DingTalkPage />
      </ToastProvider>,
    );
    await vi.waitFor(() => expect(document.body.textContent).toContain("文档分享群"));

    const convButton = [...document.querySelectorAll("button")].find((btn) =>
      btn.textContent?.includes("文档分享群"),
    );
    await act(async () => {
      convButton!.click();
    });
    await vi.waitFor(() => expect(document.body.textContent).toContain("API 规范"));

    const openDispatch = async () => {
      const dispatchBtn = [...document.querySelectorAll("button")].find(
        (btn) => btn.getAttribute("aria-label") === "派发智能体",
      );
      expect(dispatchBtn).toBeDefined();
      await act(async () => {
        dispatchBtn!.click();
      });
      await vi.waitFor(() =>
        expect(document.body.textContent).toContain("顺带抓取链接网页正文注入上下文"),
      );
      await vi.waitFor(() => expect(document.body.textContent).toContain("doc-helper"));
    };

    const findOptInCheckbox = (): HTMLInputElement => {
      const label = [...document.querySelectorAll("label")].find((el) =>
        el.textContent?.includes("顺带抓取链接网页正文注入上下文"),
      );
      const checkbox = label?.querySelector<HTMLInputElement>('input[type="checkbox"]');
      expect(checkbox).not.toBeNull();
      return checkbox!;
    };

    // 1. Default open: checkbox is unchecked; submitting omits includeLinkContent
    await openDispatch();
    const checkbox1 = findOptInCheckbox();
    expect(checkbox1.checked).toBe(false);

    const confirmBtn1 = [...document.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "确认派发",
    );
    await act(async () => {
      confirmBtn1!.click();
    });
    await vi.waitFor(() => expect(preparePayloads).toHaveLength(1));
    expect(preparePayloads[0]?.includeLinkContent).toBeUndefined();

    // 2. Re-open: checkbox starts unchecked again; after checking it, prepare receives includeLinkContent: true
    await openDispatch();
    const checkbox2 = findOptInCheckbox();
    expect(checkbox2.checked).toBe(false);
    await act(async () => {
      checkbox2.click();
    });
    expect(checkbox2.checked).toBe(true);

    const confirmBtn2 = [...document.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "确认派发",
    );
    await act(async () => {
      confirmBtn2!.click();
    });
    await vi.waitFor(() => expect(preparePayloads).toHaveLength(2));
    expect(preparePayloads[1]?.includeLinkContent).toBe(true);

    // Zero automatic /webpage/scrape calls throughout!
    expect(scrapeCalls).toHaveLength(0);
  });
});
