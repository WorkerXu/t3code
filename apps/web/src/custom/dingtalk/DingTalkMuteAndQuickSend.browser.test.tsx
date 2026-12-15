import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../../test/render";
import { SharedTooltipProvider } from "../../components/ui/shared-tooltip";
import { SidebarMenu, SidebarProvider } from "../../components/ui/sidebar";
import { ToastProvider } from "../../components/ui/toast";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { resetWorkbenchHealthCache } from "../skill-search/api";
import { resetSlackCompanionStoreForTests } from "../slack/slackCompanionStore";
import { SidebarWorkbenchLauncher } from "../workbench/SidebarWorkbenchLauncher";
import { DingTalkPage } from "./DingTalkPage";
import { resetDingTalkAtMeBadgeStoreForTests } from "./useDingTalkAtMeBadge";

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

class FakeEventSource {
  readonly url: string;
  constructor(url: string | URL) {
    this.url = typeof url === "string" ? url : url.toString();
  }
  addEventListener() {}
  removeEventListener() {}
  close() {}
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function authenticatedStatus() {
  return {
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
  };
}

function setupHarness(localEnvId: string | null) {
  mockLocalEnvironmentId = localEnvId;
  resetWorkbenchHealthCache();
  resetDingTalkAtMeBadgeStoreForTests();
  resetSlackCompanionStoreForTests();
  const fetchMock = vi.fn<typeof fetch>();
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("fetch", fetchMock);
  return {
    fetchMock,
    [Symbol.dispose]() {
      resetWorkbenchHealthCache();
      resetDingTalkAtMeBadgeStoreForTests();
      resetSlackCompanionStoreForTests();
      vi.unstubAllGlobals();
    },
  };
}

describe("DingTalk native mute collapse, recents, and quick-send", () => {
  it("collapses muted groups by default, keeps muted @me visible, toggles mute natively, and shows recents with instant local filter", async () => {
    using env = setupHarness("env-local");
    const muteCalls: Array<{ conversationId: string; muted: boolean }> = [];
    let searchCalls = 0;

    env.fetchMock.mockImplementation(async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/workbench/health")) {
        return jsonResponse({ ok: true, pid: 100, uptimeMs: 100, localEnvironmentId: "env-local" });
      }
      if (url.includes("/api/workbench/slack/summary")) {
        return jsonResponse({
          configured: false,
          hasUnread: false,
          unreadCount: 0,
          muse: { key: "muse", bound: false, channelId: null, hasUnread: false, unreadCount: 0 },
          dot: { key: "dot", bound: false, channelId: null, hasUnread: false, unreadCount: 0 },
        });
      }
      if (url.includes("/api/workbench/dingtalk/status")) {
        return jsonResponse(authenticatedStatus());
      }
      if (url.includes("/api/workbench/dingtalk/conversations")) {
        return jsonResponse({
          available: true,
          pending: false,
          errorCode: null,
          conversations: [
            {
              conversationId: "cid-alert",
              title: "爱回收奢侈品报警【dev】",
              singleChat: false,
              unreadCount: 4,
              lastMessageAt: 1760000030000,
              muted: true,
            },
            {
              conversationId: "cid-dev",
              title: "研发讨论群",
              singleChat: false,
              unreadCount: 2,
              lastMessageAt: 1760000020000,
              muted: false,
            },
            {
              conversationId: "cid-muted-atme",
              title: "值班告警群",
              singleChat: false,
              unreadCount: 1,
              lastMessageAt: 1760000015000,
              muted: true,
              atMe: true,
            },
          ],
        });
      }
      if (url.includes("/api/workbench/dingtalk/recents")) {
        return jsonResponse({
          available: true,
          pending: false,
          refreshing: false,
          cachedAt: 1760000030000,
          errorCode: null,
          conversations: [
            {
              conversationId: "cid-dm-1",
              title: "董铭泽",
              singleChat: true,
              unreadCount: 0,
              lastMessageAt: 1760000025000,
              lastSentAt: 1760000025000,
              muted: false,
              pinned: false,
            },
            {
              conversationId: "cid-pinned",
              title: "线上系统问题反馈群",
              singleChat: false,
              unreadCount: 0,
              lastMessageAt: 1760000010000,
              lastSentAt: null,
              muted: false,
              pinned: true,
            },
          ],
        });
      }
      if (url.includes("/api/workbench/dingtalk/mute")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          conversationId: string;
          muted: boolean;
        };
        muteCalls.push({ conversationId: body.conversationId, muted: body.muted });
        return jsonResponse({
          ok: true,
          conversationId: body.conversationId,
          muted: body.muted,
          errorCode: null,
        });
      }
      if (url.includes("/api/workbench/dingtalk/search")) {
        searchCalls += 1;
        return jsonResponse({
          pending: false,
          available: true,
          conversations: [],
          messages: [],
          errorCode: null,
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
            conversationId: "cid-dev",
            title: "研发讨论群",
            singleChat: false,
            unreadCount: 0,
            lastMessageAt: 1760000020000,
            muted: false,
          },
          messages: [],
        });
      }
      if (url.includes("/api/workbench/dingtalk/members")) {
        return jsonResponse({ available: true, members: [], errorCode: null });
      }
      if (
        url.includes("/api/workbench/dingtalk/mark-viewed") ||
        url.includes("/api/workbench/dingtalk/prefetch")
      ) {
        return jsonResponse({});
      }
      return jsonResponse({ error: { code: "not_found", message: url } }, 404);
    });

    await using _screen = await render(
      <ToastProvider>
        <DingTalkPage />
      </ToastProvider>,
    );

    // Non-muted unread + muted @me + recents are visible; plain muted group is collapsed by default
    await expect.element(page.getByText("研发讨论群")).toBeVisible();
    await expect.element(page.getByText("值班告警群")).toBeVisible();
    await expect.element(page.getByText("董铭泽")).toBeVisible();
    await expect.element(page.getByText("线上系统问题反馈群")).toBeVisible();

    const mutedToggle = document.querySelector<HTMLButtonElement>(
      "button[data-dingtalk-muted-toggle]",
    );
    expect(mutedToggle).not.toBeNull();
    expect(mutedToggle?.getAttribute("aria-expanded")).toBe("false");
    expect(document.body.textContent).not.toContain("爱回收奢侈品报警【dev】");

    // Expand muted groups drawer -> muted group appears
    await userEvent.click(mutedToggle!);
    expect(mutedToggle?.getAttribute("aria-expanded")).toBe("true");
    await expect.element(page.getByText("爱回收奢侈品报警【dev】")).toBeVisible();

    // Unmute the collapsed group -> syncs natively via POST /dingtalk/mute and removes muted section
    const unmuteBtn = document.querySelector<HTMLButtonElement>(
      'button[aria-label="取消「爱回收奢侈品报警【dev】」免打扰"]',
    );
    expect(unmuteBtn).not.toBeNull();
    await userEvent.click(unmuteBtn!);

    await vi.waitFor(() => {
      expect(muteCalls).toEqual([{ conversationId: "cid-alert", muted: false }]);
      expect(document.querySelector("button[data-dingtalk-muted-toggle]")).toBeNull();
    });

    // Open a group and mute it from the right chat header -> folds into muted section
    await userEvent.click(page.getByText("研发讨论群"));
    const headerMuteBtn = document.querySelector<HTMLButtonElement>(
      "button[data-dingtalk-header-mute]",
    );
    expect(headerMuteBtn).not.toBeNull();
    expect(headerMuteBtn?.textContent).toContain("免打扰");
    await userEvent.click(headerMuteBtn!);

    await vi.waitFor(() => {
      expect(muteCalls).toContainEqual({ conversationId: "cid-dev", muted: true });
      expect(headerMuteBtn?.textContent).toContain("取消免打扰");
    });

    // Typing in search box filters recents locally without hitting remote search endpoint
    const searchInput = page.getByPlaceholder("搜索群聊或联系人");
    await userEvent.type(searchInput, "董铭");
    await expect.element(page.getByText("本地匹配（1）")).toBeVisible();
    await expect.element(page.getByText("董铭泽")).toBeVisible();
    expect(searchCalls).toBe(0);
  });

  it("opens global quick-send modal via Alt+Shift+D, sends to a recent contact, and navigates via 去钉钉查看", async () => {
    using env = setupHarness("env-local");
    const sentPayloads: Array<{ conversationId: string; text: string }> = [];

    env.fetchMock.mockImplementation(async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/workbench/health")) {
        return jsonResponse({ ok: true, pid: 100, uptimeMs: 100, localEnvironmentId: "env-local" });
      }
      if (url.includes("/api/workbench/slack/summary")) {
        return jsonResponse({
          configured: false,
          hasUnread: false,
          unreadCount: 0,
          muse: { key: "muse", bound: false, channelId: null, hasUnread: false, unreadCount: 0 },
          dot: { key: "dot", bound: false, channelId: null, hasUnread: false, unreadCount: 0 },
        });
      }
      if (url.includes("/api/workbench/dingtalk/status")) {
        return jsonResponse(authenticatedStatus());
      }
      if (url.includes("/api/workbench/dingtalk/recents")) {
        return jsonResponse({
          available: true,
          pending: false,
          refreshing: false,
          cachedAt: 1760000030000,
          errorCode: null,
          conversations: [
            {
              conversationId: "cid-dm-1",
              title: "董铭泽",
              singleChat: true,
              unreadCount: 0,
              lastMessageAt: 1760000025000,
              lastSentAt: 1760000025000,
              muted: false,
              pinned: false,
            },
            {
              conversationId: "cid-ops",
              title: "运营中心-查码",
              singleChat: false,
              unreadCount: 0,
              lastMessageAt: 1760000020000,
              lastSentAt: 1760000020000,
              muted: true,
              pinned: false,
            },
          ],
        });
      }
      if (url.includes("/api/workbench/dingtalk/conversations")) {
        return jsonResponse({
          available: true,
          pending: false,
          errorCode: null,
          conversations: [],
        });
      }
      if (url.includes("/api/workbench/dingtalk/send")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          conversationId: string;
          text: string;
        };
        sentPayloads.push({ conversationId: body.conversationId, text: body.text });
        return jsonResponse({
          ok: true,
          openTaskId: "task-1",
          errorCode: null,
          textSent: true,
          sentImageUploadIds: [],
          sentFileUploadIds: [],
          failedItems: [],
        });
      }
      return jsonResponse({ error: { code: "not_found", message: url } }, 404);
    });

    await using screen = await render(
      <ToastProvider>
        <SharedTooltipProvider>
          <SidebarProvider>
            <SidebarMenu>
              <SidebarWorkbenchLauncher environmentId="env-local" />
            </SidebarMenu>
          </SidebarProvider>
        </SharedTooltipProvider>
      </ToastProvider>,
      { router: "/" },
    );

    // Press Alt+Shift+D to open quick-send modal in document.body
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "D",
          code: "KeyD",
          altKey: true,
          shiftKey: true,
          cancelable: true,
        }),
      );
    });

    await expect.element(page.getByRole("dialog", { name: "快捷发钉钉" })).toBeVisible();
    await expect.element(page.getByRole("button", { name: /董铭泽/u })).toBeVisible();
    await expect.element(page.getByRole("button", { name: /运营中心-查码/u })).toBeVisible();

    // Select second target, type message, and click 发送
    await userEvent.click(
      document.querySelector<HTMLButtonElement>('button[data-quick-send-target="cid-ops"]')!,
    );
    const textarea = page.getByPlaceholder("输入钉钉消息…");
    await userEvent.type(textarea, "帮我看下这个码");
    await userEvent.click(page.getByRole("button", { name: "发送" }));

    await vi.waitFor(() => {
      expect(sentPayloads).toEqual([{ conversationId: "cid-ops", text: "帮我看下这个码" }]);
      expect(document.querySelector("[data-dingtalk-quick-send-dialog]")).toBeNull();
    });

    // Open via popover's 快发 trigger and jump to DingTalk page with conversationId search param
    await userEvent.click(
      document.querySelector<HTMLButtonElement>("button[data-workbench-launcher-trigger]")!,
    );
    await userEvent.click(
      document.querySelector<HTMLButtonElement>("button[data-dingtalk-quick-send-trigger]")!,
    );
    await expect.element(page.getByRole("dialog", { name: "快捷发钉钉" })).toBeVisible();

    await userEvent.click(page.getByRole("button", { name: "去钉钉查看" }));
    await vi.waitFor(() => {
      expect(document.querySelector("[data-dingtalk-quick-send-dialog]")).toBeNull();
      expect(screen.router?.state.location.pathname).toBe("/dingtalk");
      expect(
        (screen.router?.state.location.search as { conversationId?: string })?.conversationId,
      ).toBe("cid-ops");
    });
  });

  it("shows local-only notice in quick-send dialog on remote environment without calling DingTalk APIs", async () => {
    using env = setupHarness(null);
    env.fetchMock.mockImplementation(async () => jsonResponse({ ok: false }, 404));

    await using _screen = await render(
      <ToastProvider>
        <SharedTooltipProvider>
          <SidebarProvider>
            <SidebarMenu>
              <SidebarWorkbenchLauncher environmentId="env-remote" />
            </SidebarMenu>
          </SidebarProvider>
        </SharedTooltipProvider>
      </ToastProvider>,
      { router: "/" },
    );

    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "D",
          code: "KeyD",
          altKey: true,
          shiftKey: true,
          cancelable: true,
        }),
      );
    });

    await expect
      .element(page.getByText("快捷发钉钉仅在运行 Sidecar 的本机环境可用。"))
      .toBeVisible();
    const calledDingTalk = env.fetchMock.mock.calls.some((call) =>
      String(call[0]).includes("/dingtalk/"),
    );
    expect(calledDingTalk).toBe(false);
  });
});
