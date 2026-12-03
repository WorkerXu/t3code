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
});
