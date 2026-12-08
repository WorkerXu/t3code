import { ChartNoAxesColumnIcon, SettingsIcon } from "lucide-react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../../test/render";
import { SharedTooltipProvider } from "../../components/ui/shared-tooltip";
import {
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
} from "../../components/ui/sidebar";
import { resetWorkbenchHealthCache } from "../skill-search/api";
import { SidebarDingTalkUtilityItem } from "./SidebarDingTalkUtilityItem";
import {
  resetDingTalkAtMeBadgeStoreForTests,
  syncDingTalkAtMeFromConversations,
} from "./useDingTalkAtMeBadge";

class FakeEventSource {
  static instances: FakeEventSource[] = [];

  readonly url: string;
  closed = false;
  readonly #listeners = new Map<string, Set<EventListener>>();

  constructor(url: string | URL) {
    this.url = typeof url === "string" ? url : url.toString();
    FakeEventSource.instances.push(this);
  }

  addEventListener(type: string, listener: EventListenerOrEventListenerObject) {
    if (typeof listener !== "function") return;
    let set = this.#listeners.get(type);
    if (!set) {
      set = new Set();
      this.#listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: EventListenerOrEventListenerObject) {
    if (typeof listener !== "function") return;
    this.#listeners.get(type)?.delete(listener);
  }

  emit(type: string, payload?: unknown) {
    const listeners = [...(this.#listeners.get(type) ?? [])];
    const event =
      payload === undefined
        ? new Event(type)
        : new MessageEvent(type, { data: JSON.stringify(payload) });
    for (const listener of listeners) {
      listener(event);
    }
  }

  close() {
    this.closed = true;
    this.#listeners.clear();
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function setVisibilityState(state: "visible" | "hidden") {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: state,
  });
  document.dispatchEvent(new Event("visibilitychange"));
}

function renderUtilityBar(options: {
  readonly environmentId?: string;
  readonly onClick?: () => void;
}) {
  const environmentId = options.environmentId ?? "env-local";
  const onClick = options.onClick ?? (() => undefined);
  return render(
    <SharedTooltipProvider>
      <SidebarProvider>
        <div className="bg-sidebar p-2">
          <SidebarMenu className="flex-row items-center">
            <SidebarMenuItem className="shrink-0">
              <SidebarMenuButton aria-label="Settings" size="icon">
                <SettingsIcon />
              </SidebarMenuButton>
            </SidebarMenuItem>
            <SidebarMenuItem className="shrink-0">
              <SidebarMenuButton aria-label="Usage" size="icon">
                <ChartNoAxesColumnIcon />
              </SidebarMenuButton>
            </SidebarMenuItem>
            <SidebarDingTalkUtilityItem environmentId={environmentId} onClick={onClick} />
          </SidebarMenu>
        </div>
      </SidebarProvider>
    </SharedTooltipProvider>,
  );
}

function setupBrowserHarness(fetchImpl: typeof fetch) {
  FakeEventSource.instances = [];
  resetDingTalkAtMeBadgeStoreForTests();
  resetWorkbenchHealthCache();
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: "visible",
  });
  const fetchMock = vi.fn<typeof fetch>(fetchImpl);
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("fetch", fetchMock);
  return {
    fetchMock,
    [Symbol.dispose]() {
      resetDingTalkAtMeBadgeStoreForTests();
      resetWorkbenchHealthCache();
      vi.unstubAllGlobals();
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        value: "visible",
      });
    },
  };
}

describe("SidebarDingTalkUtilityItem", () => {
  it("renders no badge when count is 0, updates live on SSE at-me events (including 9+ and tooltip), and clears on count 0", async () => {
    using _env = setupBrowserHarness(async (input) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/workbench/health")) {
        return jsonResponse({
          ok: true,
          pid: 100,
          uptimeMs: 100,
          localEnvironmentId: "env-local",
        });
      }
      return jsonResponse({ error: { code: "not_found", message: url } }, 404);
    });

    const onClick = vi.fn();
    await using _screen = await renderUtilityBar({ onClick });

    await vi.waitFor(() => expect(FakeEventSource.instances.length).toBe(1));
    const source = FakeEventSource.instances[0]!;
    expect(source.url).toContain("/api/workbench/dingtalk/stream?environmentId=env-local");

    // 1. Initial count === 0: clean icon, no badge, tooltip is "钉钉"
    await act(async () => {
      source.emit("ready", {
        atMe: { authenticated: true, count: 0, conversations: [] },
      });
    });

    const dingtalkButton = document.querySelector<HTMLButtonElement>('button[aria-label="钉钉"]');
    expect(dingtalkButton).not.toBeNull();
    expect(document.querySelector("[data-dingtalk-at-me-badge]")).toBeNull();

    // Pixel alignment matches adjacent Settings and Usage buttons
    const settingsButton = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Settings"]',
    )!;
    const usageButton = document.querySelector<HTMLButtonElement>('button[aria-label="Usage"]')!;
    const settingsRect = settingsButton.getBoundingClientRect();
    const usageRect = usageButton.getBoundingClientRect();
    const dingtalkRect = dingtalkButton!.getBoundingClientRect();
    expect(dingtalkRect.width).toBe(settingsRect.width);
    expect(dingtalkRect.height).toBe(settingsRect.height);
    expect(Math.abs(dingtalkRect.top - usageRect.top)).toBeLessThanOrEqual(1);

    // 2. SSE pushes 2 unread @me conversations -> red badge "2" and tooltip with titles
    await act(async () => {
      source.emit("at-me", {
        authenticated: true,
        count: 2,
        conversations: [
          {
            conversationId: "cid-1",
            title: "研发群",
            unreadCount: 2,
            lastMessageAt: 1_760_000_002_000,
          },
          {
            conversationId: "cid-2",
            title: "产品讨论",
            unreadCount: 1,
            lastMessageAt: 1_760_000_001_000,
          },
        ],
      });
    });

    const badge = document.querySelector<HTMLElement>("[data-dingtalk-at-me-badge]");
    expect(badge).not.toBeNull();
    expect(badge?.textContent).toBe("2");
    expect(badge?.getAttribute("data-dingtalk-at-me-badge")).toBe("2");
    expect(badge?.getAttribute("aria-label")).toBe("2 个会话 @了你");
    expect(dingtalkButton?.getAttribute("aria-label")).toBe(
      "钉钉 · 2 个会话 @了你：研发群、产品讨论",
    );

    // Keyboard focus reveals shared tooltip with exact conversation titles
    await userEvent.tab();
    await userEvent.tab();
    await userEvent.tab();
    await expect.element(page.getByText("钉钉 · 2 个会话 @了你：研发群、产品讨论")).toBeVisible();

    // 3. SSE pushes 12 unread @me conversations -> badge displays "9+" and tooltip lists top 3 + "等 12 个会话"
    await act(async () => {
      source.emit("at-me", {
        authenticated: true,
        count: 12,
        conversations: [
          { conversationId: "c1", title: "研发群", unreadCount: 3, lastMessageAt: 12_000 },
          { conversationId: "c2", title: "产品讨论", unreadCount: 2, lastMessageAt: 11_000 },
          { conversationId: "c3", title: "运维告警", unreadCount: 1, lastMessageAt: 10_000 },
          { conversationId: "c4", title: "值班群", unreadCount: 1, lastMessageAt: 9_000 },
        ],
      });
    });
    expect(badge?.textContent).toBe("9+");
    expect(badge?.getAttribute("data-dingtalk-at-me-badge")).toBe("12");
    expect(dingtalkButton?.getAttribute("aria-label")).toBe(
      "钉钉 · 12 个会话 @了你：研发群、产品讨论、运维告警 等 12 个会话",
    );

    // Clicking button triggers navigation callback
    await userEvent.click(dingtalkButton!);
    expect(onClick).toHaveBeenCalledTimes(1);

    // 4. SSE pushes count === 0 -> badge disappears immediately
    await act(async () => {
      source.emit("at-me", {
        authenticated: true,
        count: 0,
        conversations: [],
      });
    });
    expect(document.querySelector("[data-dingtalk-at-me-badge]")).toBeNull();
    expect(dingtalkButton?.getAttribute("aria-label")).toBe("钉钉");
  });

  it("closes SSE on hidden, reconnects on visible, and triggers throttled reconcile=1 only when count > 0", async () => {
    const reconcileCalls: string[] = [];
    using _env = setupBrowserHarness(async (input) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/workbench/health")) {
        return jsonResponse({
          ok: true,
          pid: 100,
          uptimeMs: 100,
          localEnvironmentId: "env-local",
        });
      }
      if (url.includes("/api/workbench/dingtalk/at-me-summary")) {
        reconcileCalls.push(url);
        return jsonResponse({
          authenticated: true,
          count: 0,
          conversations: [],
        });
      }
      return jsonResponse({ error: { code: "not_found", message: url } }, 404);
    });

    await using _screen = await renderUtilityBar({});
    await vi.waitFor(() => expect(FakeEventSource.instances.length).toBe(1));
    const firstSource = FakeEventSource.instances[0]!;

    await act(async () => {
      firstSource.emit("ready", {
        atMe: { authenticated: true, count: 0, conversations: [] },
      });
    });

    // Hidden closes SSE; visible with count === 0 reconnects WITHOUT reconcile=1
    await act(async () => {
      setVisibilityState("hidden");
    });
    expect(firstSource.closed).toBe(true);

    await act(async () => {
      setVisibilityState("visible");
    });
    await vi.waitFor(() => expect(FakeEventSource.instances.length).toBe(2));
    expect(reconcileCalls.length).toBe(0);

    // Push count = 2, switch hidden -> visible -> triggers reconcile=1 and clears stale badge
    const secondSource = FakeEventSource.instances[1]!;
    await act(async () => {
      secondSource.emit("at-me", {
        authenticated: true,
        count: 2,
        conversations: [
          { conversationId: "cid-1", title: "研发群", unreadCount: 1, lastMessageAt: 2_000 },
          { conversationId: "cid-2", title: "测试群", unreadCount: 1, lastMessageAt: 1_000 },
        ],
      });
    });
    expect(document.querySelector("[data-dingtalk-at-me-badge]")?.textContent).toBe("2");

    await act(async () => {
      setVisibilityState("hidden");
    });
    expect(secondSource.closed).toBe(true);

    await act(async () => {
      setVisibilityState("visible");
    });
    await vi.waitFor(() => expect(FakeEventSource.instances.length).toBe(3));
    await vi.waitFor(() => expect(reconcileCalls.length).toBe(1));
    expect(reconcileCalls[0]).toContain("reconcile=1");
    await vi.waitFor(() =>
      expect(document.querySelector("[data-dingtalk-at-me-badge]")).toBeNull(),
    );

    // Immediate second visibility return within 2 minutes is throttled (no duplicate reconcile=1)
    const thirdSource = FakeEventSource.instances[2]!;
    await act(async () => {
      thirdSource.emit("at-me", {
        authenticated: true,
        count: 1,
        conversations: [
          { conversationId: "cid-3", title: "发布群", unreadCount: 1, lastMessageAt: 3_000 },
        ],
      });
    });
    expect(document.querySelector("[data-dingtalk-at-me-badge]")?.textContent).toBe("1");

    await act(async () => {
      setVisibilityState("hidden");
      setVisibilityState("visible");
    });
    await vi.waitFor(() => expect(FakeEventSource.instances.length).toBe(4));
    expect(reconcileCalls.length).toBe(1);
  });

  it("shares a single SSE across mounts, syncs immediately from DingTalkPage conversations, and pauses retries when unauthenticated", async () => {
    using _env = setupBrowserHarness(async (input) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/workbench/health")) {
        return jsonResponse({
          ok: true,
          pid: 100,
          uptimeMs: 100,
          localEnvironmentId: "env-local",
        });
      }
      return jsonResponse({ error: { code: "not_found", message: url } }, 404);
    });

    await using _screen = await render(
      <SharedTooltipProvider>
        <SidebarProvider>
          <SidebarMenu className="flex-row items-center">
            <SidebarDingTalkUtilityItem environmentId="env-local" onClick={() => undefined} />
            <SidebarDingTalkUtilityItem environmentId="env-local" onClick={() => undefined} />
          </SidebarMenu>
        </SidebarProvider>
      </SharedTooltipProvider>,
    );

    await vi.waitFor(() => expect(FakeEventSource.instances.length).toBe(1));
    const source = FakeEventSource.instances[0]!;

    // Unauthenticated SSE error pauses retries instead of spinning
    await act(async () => {
      source.emit("ready", {
        atMe: { authenticated: false, count: 0, conversations: [] },
      });
      source.emit("error");
    });
    expect(source.closed).toBe(true);
    expect(FakeEventSource.instances.length).toBe(1);

    // Entering DingTalkPage & syncing conversations immediately updates badge and resumes SSE
    await act(async () => {
      syncDingTalkAtMeFromConversations(
        [
          {
            conversationId: "cid-sync",
            title: "核心群",
            singleChat: false,
            unreadCount: 2,
            lastMessageAt: 5_000,
            muted: false,
            atMe: true,
          },
        ],
        "env-local",
      );
    });
    const badges = document.querySelectorAll("[data-dingtalk-at-me-badge]");
    expect(badges.length).toBe(2);
    expect(badges[0]?.textContent).toBe("1");
    await vi.waitFor(() => expect(FakeEventSource.instances.length).toBe(2));

    // Marking read in DingTalkPage immediately zeroes both badges with zero network wait
    await act(async () => {
      syncDingTalkAtMeFromConversations(
        [
          {
            conversationId: "cid-sync",
            title: "核心群",
            singleChat: false,
            unreadCount: 0,
            lastMessageAt: 5_000,
            muted: false,
            atMe: false,
          },
        ],
        "env-local",
      );
    });
    expect(document.querySelectorAll("[data-dingtalk-at-me-badge]").length).toBe(0);
  });

  it("counts each unread direct chat as +1 in both SSE summaries and DingTalkPage sync with accurate tooltips", async () => {
    using _env = setupBrowserHarness(async (input) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/workbench/health")) {
        return jsonResponse({
          ok: true,
          pid: 100,
          uptimeMs: 100,
          localEnvironmentId: "env-local",
        });
      }
      return jsonResponse({ error: { code: "not_found", message: url } }, 404);
    });

    await using _screen = await renderUtilityBar({});
    await vi.waitFor(() => expect(FakeEventSource.instances.length).toBe(1));
    const source = FakeEventSource.instances[0]!;

    // 1. Direct-chat-only SSE update -> shows count "2" and direct-chat tooltip
    await act(async () => {
      source.emit("at-me", {
        authenticated: true,
        count: 2,
        directCount: 2,
        atMeCount: 0,
        conversations: [
          {
            conversationId: "cid-dm-1",
            title: "张三",
            unreadCount: 4,
            lastMessageAt: 20_000,
            singleChat: true,
          },
          {
            conversationId: "cid-dm-2",
            title: "李四",
            unreadCount: 1,
            lastMessageAt: 19_000,
            singleChat: true,
          },
        ],
      });
    });

    const badge = document.querySelector<HTMLElement>("[data-dingtalk-at-me-badge]");
    expect(badge?.textContent).toBe("2");
    expect(badge?.getAttribute("aria-label")).toBe("2 个未读单聊");
    const button = document.querySelector<HTMLButtonElement>(
      'button[aria-label="钉钉 · 2 个未读单聊：张三、李四"]',
    );
    expect(button).not.toBeNull();

    // 2. Syncing from DingTalkPage with 2 unread direct chats (multiple messages each),
    // 1 unread @me group, 1 normal unread group, and 1 read direct chat -> count === 3.
    await act(async () => {
      syncDingTalkAtMeFromConversations(
        [
          {
            conversationId: "cid-dm-1",
            title: "张三",
            singleChat: true,
            unreadCount: 6,
            lastMessageAt: 30_000,
            muted: false,
          },
          {
            conversationId: "cid-group-at",
            title: "研发群",
            singleChat: false,
            unreadCount: 2,
            lastMessageAt: 29_000,
            muted: false,
            atMe: true,
          },
          {
            conversationId: "cid-dm-2",
            title: "李四",
            singleChat: true,
            unreadCount: 1,
            lastMessageAt: 28_000,
            muted: false,
          },
          {
            conversationId: "cid-group-normal",
            title: "闲聊群",
            singleChat: false,
            unreadCount: 9,
            lastMessageAt: 31_000,
            muted: false,
          },
          {
            conversationId: "cid-dm-read",
            title: "王五",
            singleChat: true,
            unreadCount: 0,
            lastMessageAt: 27_000,
            muted: false,
          },
        ],
        "env-local",
      );
    });
    expect(badge?.textContent).toBe("3");
    expect(badge?.getAttribute("aria-label")).toBe("2 个单聊、1 个 @了你");
    expect(button?.getAttribute("aria-label")).toBe(
      "钉钉 · 2 个单聊、1 个 @了你：张三、研发群、李四",
    );

    // 3. Reading the direct chats leaves only the 1 @me group
    await act(async () => {
      syncDingTalkAtMeFromConversations(
        [
          {
            conversationId: "cid-dm-1",
            title: "张三",
            singleChat: true,
            unreadCount: 0,
            lastMessageAt: 30_000,
            muted: false,
          },
          {
            conversationId: "cid-group-at",
            title: "研发群",
            singleChat: false,
            unreadCount: 2,
            lastMessageAt: 29_000,
            muted: false,
            atMe: true,
          },
          {
            conversationId: "cid-dm-2",
            title: "李四",
            singleChat: true,
            unreadCount: 0,
            lastMessageAt: 28_000,
            muted: false,
          },
        ],
        "env-local",
      );
    });
    expect(badge?.textContent).toBe("1");
    expect(badge?.getAttribute("aria-label")).toBe("1 个会话 @了你");
    expect(button?.getAttribute("aria-label")).toBe("钉钉 · 1 个会话 @了你：研发群");
  });
});
