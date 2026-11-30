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

  it("shows Jarvis settings link when CLI is not logged in", async () => {
    using env = stubFetch();
    env.fetchMock.mockImplementation(async (input) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/workbench/jarvis/status")) {
        return jsonResponse({
          installed: true,
          version: "0.26.0",
          platform: "linux-arm64",
          configuredVersion: "0.26.0",
          configuredPlatform: "linux-arm64",
          authenticated: false,
          userName: null,
          userId: null,
          errorCode: "not_logged_in",
        });
      }
      return jsonResponse({ error: { code: "not_found", message: url } }, 404);
    });

    await using _screen = await render(
      <WorkbenchMentionPicker
        source="jarvis"
        environmentId="env-local"
        onSelect={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    await vi.waitFor(() => expect(document.body.textContent).toContain("前往 Jarvis 设置"));
  });
});
