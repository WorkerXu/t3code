import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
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
    await using _screen = await render(<DingTalkPage />);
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

    await using _screen = await render(<DingTalkPage />);
    await vi.waitFor(() => expect(document.body.textContent).toContain("普通群"));

    const convButton = [...document.querySelectorAll("button")].find((btn) =>
      btn.textContent?.includes("普通群"),
    );
    expect(convButton).toBeDefined();
    await act(async () => {
      convButton!.click();
    });
    await vi.waitFor(() => expect(document.body.textContent).toContain("帮我查一下发货超时"));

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
});
