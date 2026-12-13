import { EnvironmentId } from "@t3tools/contracts";
import { ArrowUpCircleIcon, ChartNoAxesColumnIcon, SettingsIcon } from "lucide-react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../../test/render";
import { SidebarChromeFooter } from "../../components/sidebar/SidebarChrome";
import { SharedTooltipProvider } from "../../components/ui/shared-tooltip";
import {
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
} from "../../components/ui/sidebar";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { resetWorkbenchHealthCache } from "../skill-search/api";
import { SidebarWorkbenchLauncher } from "../workbench/SidebarWorkbenchLauncher";
import {
  resetDingTalkAtMeBadgeStoreForTests,
  syncDingTalkAtMeFromConversations,
} from "./useDingTalkAtMeBadge";

const LOCAL_ENV_ID = EnvironmentId.make("env-local");

const footerMocks = vi.hoisted(() => ({
  localEnvId: "env-local" as string | null,
  pullRequestsSupported: true,
  issuesSupported: true,
  showUpdatePill: true,
}));

vi.mock("@effect/atom-react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@effect/atom-react")>();
  return {
    ...actual,
    useAtomValue: (atom: unknown) =>
      atom === localEnvironmentIdAtom
        ? (footerMocks.localEnvId as never)
        : actual.useAtomValue(atom as never),
  };
});

vi.mock("../../state/environments", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../state/environments")>();
  return {
    ...actual,
    usePullRequestsSupported: () => footerMocks.pullRequestsSupported,
    useIssuesSupported: () => footerMocks.issuesSupported,
  };
});

vi.mock("../../components/sidebar/SidebarHostPressureWarning", () => ({
  SidebarHostPressureWarning: () => null,
}));

vi.mock("../../components/sidebar/SidebarProviderUpdatePill", () => ({
  SidebarProviderUpdatePill: () => null,
}));

vi.mock("../../components/sidebar/SidebarThreadUndoNotice", () => ({
  SidebarThreadUndoNotice: () => null,
}));

vi.mock("../../components/sidebar/SidebarUpdatePill", () => ({
  SidebarUpdateArchitectureWarning: () => null,
  SidebarUpdatePill: () =>
    footerMocks.showUpdatePill ? (
      <SidebarMenuItem className="ml-auto shrink-0">
        <button
          aria-label="Check for updates"
          className="inline-flex size-8 items-center justify-center rounded-full"
          type="button"
        >
          <ArrowUpCircleIcon className="size-4" />
        </button>
      </SidebarMenuItem>
    ) : null,
}));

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
  readonly onNavigate?: () => void;
  readonly router?: string;
}) {
  const environmentId = options.environmentId ?? "env-local";
  return render(
    <SharedTooltipProvider>
      <SidebarProvider>
        <div className="bg-sidebar p-2">
          <SidebarMenu className="min-w-0 flex-row flex-wrap items-center">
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
            <SidebarWorkbenchLauncher
              environmentId={environmentId}
              {...(options.onNavigate ? { onNavigate: options.onNavigate } : {})}
            />
          </SidebarMenu>
        </div>
      </SidebarProvider>
    </SharedTooltipProvider>,
    { router: options.router ?? "/" },
  );
}

function setupBrowserHarness(fetchImpl: typeof fetch) {
  FakeEventSource.instances = [];
  footerMocks.localEnvId = LOCAL_ENV_ID;
  footerMocks.pullRequestsSupported = true;
  footerMocks.issuesSupported = true;
  footerMocks.showUpdatePill = true;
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

describe("SidebarWorkbenchLauncher & DingTalk badge", () => {
  it("renders aggregated DingTalk badge on workbench trigger, updates live on SSE (including 9+ and tooltip), and clears on count 0", async () => {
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
    expect(source.url).toContain("/api/workbench/dingtalk/stream?environmentId=env-local");

    // 1. Initial count === 0: clean icon, no badge, label is "工作台"
    await act(async () => {
      source.emit("ready", {
        atMe: { authenticated: true, count: 0, conversations: [] },
      });
    });

    const launcherButton = document.querySelector<HTMLButtonElement>(
      'button[data-workbench-launcher-trigger][aria-label="工作台"]',
    );
    expect(launcherButton).not.toBeNull();
    expect(document.querySelector("[data-workbench-badge]")).toBeNull();
    expect(document.querySelector("[data-dingtalk-at-me-badge]")).toBeNull();

    // Pixel alignment matches adjacent Settings and Usage buttons
    const settingsButton = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Settings"]',
    )!;
    const usageButton = document.querySelector<HTMLButtonElement>('button[aria-label="Usage"]')!;
    const settingsRect = settingsButton.getBoundingClientRect();
    const usageRect = usageButton.getBoundingClientRect();
    const launcherRect = launcherButton!.getBoundingClientRect();
    expect(launcherRect.width).toBe(settingsRect.width);
    expect(launcherRect.height).toBe(settingsRect.height);
    expect(Math.abs(launcherRect.top - usageRect.top)).toBeLessThanOrEqual(1);

    // 2. SSE pushes 2 unread @me conversations -> red badge "2" and tooltip with workbench + DingTalk titles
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
    expect(badge?.getAttribute("data-workbench-badge")).toBe("2");
    expect(badge?.getAttribute("data-dingtalk-at-me-badge")).toBe("2");
    expect(badge?.getAttribute("aria-label")).toBe("2 个会话 @了你");
    expect(launcherButton?.getAttribute("aria-label")).toBe(
      "工作台 · 钉钉 · 2 个会话 @了你：研发群、产品讨论",
    );

    // Keyboard focus reveals shared tooltip with exact aggregated summary
    await userEvent.tab();
    await userEvent.tab();
    await userEvent.tab();
    await expect
      .element(page.getByText("工作台 · 钉钉 · 2 个会话 @了你：研发群、产品讨论"))
      .toBeVisible();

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
    expect(badge?.getAttribute("data-workbench-badge")).toBe("12");
    expect(badge?.getAttribute("data-dingtalk-at-me-badge")).toBe("12");
    expect(launcherButton?.getAttribute("aria-label")).toBe(
      "工作台 · 钉钉 · 12 个会话 @了你：研发群、产品讨论、运维告警 等 12 个会话",
    );

    // 4. SSE pushes count === 0 -> badge disappears immediately
    await act(async () => {
      source.emit("at-me", {
        authenticated: true,
        count: 0,
        conversations: [],
      });
    });
    expect(document.querySelector("[data-workbench-badge]")).toBeNull();
    expect(document.querySelector("[data-dingtalk-at-me-badge]")).toBeNull();
    expect(launcherButton?.getAttribute("aria-label")).toBe("工作台");
  });

  it("opens workbench popover with DingTalk (including badge) and local library, navigates & closes on click, and closes on Escape", async () => {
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

    const onNavigate = vi.fn();
    await using screen = await renderUtilityBar({ onNavigate, router: "/" });

    await vi.waitFor(() => expect(FakeEventSource.instances.length).toBe(1));
    const source = FakeEventSource.instances[0]!;
    await act(async () => {
      source.emit("at-me", {
        authenticated: true,
        count: 3,
        conversations: [
          { conversationId: "cid-1", title: "研发群", unreadCount: 3, lastMessageAt: 10_000 },
        ],
      });
    });

    const trigger = document.querySelector<HTMLButtonElement>(
      "button[data-workbench-launcher-trigger]",
    )!;
    expect(trigger.getAttribute("data-active")).toBe("false");

    // Open popover by clicking trigger
    await userEvent.click(trigger);
    await expect.element(page.getByText("3 个应用")).toBeVisible();
    expect(trigger.getAttribute("data-active")).toBe("true");

    const dingtalkItem = document.querySelector<HTMLButtonElement>(
      'button[data-workbench-app-id="dingtalk"]',
    );
    const libraryItem = document.querySelector<HTMLButtonElement>(
      'button[data-workbench-app-id="library"]',
    );
    const knowledgeItem = document.querySelector<HTMLButtonElement>(
      'button[data-workbench-app-id="knowledge"]',
    );
    expect(dingtalkItem).not.toBeNull();
    expect(libraryItem).not.toBeNull();
    expect(knowledgeItem).not.toBeNull();
    expect(dingtalkItem?.textContent).toContain("钉钉");
    expect(dingtalkItem?.querySelector("[data-workbench-app-badge]")?.textContent).toBe("3");
    expect(libraryItem?.textContent).toContain("本地资料库");
    expect(knowledgeItem?.textContent).toContain("知识库");
    expect(knowledgeItem?.textContent).toContain("Hindsight 知识页与项目规则文件");
    expect(knowledgeItem?.textContent).not.toContain("Magpie");

    // Pressing Escape closes the popover
    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() =>
      expect(document.querySelector("[data-workbench-launcher-popover]")).toBeNull(),
    );
    expect(trigger.getAttribute("data-active")).toBe("false");

    // Reopen and navigate to local library
    await userEvent.click(trigger);
    await vi.waitFor(() =>
      expect(document.querySelector('button[data-workbench-app-id="library"]')).not.toBeNull(),
    );
    await userEvent.click(
      document.querySelector<HTMLButtonElement>('button[data-workbench-app-id="library"]')!,
    );

    expect(onNavigate).toHaveBeenCalledTimes(1);
    await vi.waitFor(() =>
      expect(document.querySelector("[data-workbench-launcher-popover]")).toBeNull(),
    );
    await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe("/library"));
    // Trigger remains highlighted while on a workbench subpage
    expect(trigger.getAttribute("data-active")).toBe("true");

    // Opening popover on /library marks 本地资料库 as current page and clicking 钉钉 navigates to /dingtalk
    await userEvent.click(trigger);
    await vi.waitFor(() =>
      expect(
        document
          .querySelector('button[data-workbench-app-id="library"]')
          ?.getAttribute("aria-current"),
      ).toBe("page"),
    );
    await userEvent.click(
      document.querySelector<HTMLButtonElement>('button[data-workbench-app-id="dingtalk"]')!,
    );
    expect(onNavigate).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe("/dingtalk"));
  });

  it("renders full 6-icon SidebarChromeFooter inside a 210px narrow sidebar container with zero horizontal overflow", async () => {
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
        <SidebarProvider defaultOpen>
          <div
            className="box-border overflow-hidden border-r bg-sidebar"
            data-testid="narrow-sidebar"
            style={{ width: "210px" }}
          >
            <SidebarChromeFooter />
          </div>
        </SidebarProvider>
      </SharedTooltipProvider>,
      { router: "/" },
    );

    // Wait for health probe so the workbench launcher mounts alongside all 5 other icons (6 total)
    await vi.waitFor(() => {
      const container = document.querySelector<HTMLElement>('[data-testid="narrow-sidebar"]')!;
      const buttons = container.querySelectorAll("button");
      expect(buttons.length).toBe(6);
    });

    const container = document.querySelector<HTMLElement>('[data-testid="narrow-sidebar"]')!;
    const menu = container.querySelector<HTMLElement>('[data-slot="sidebar-menu"]')!;
    expect(container.scrollWidth).toBeLessThanOrEqual(container.clientWidth);
    expect(menu.scrollWidth).toBeLessThanOrEqual(menu.clientWidth);

    const containerRect = container.getBoundingClientRect();
    const buttons = [...container.querySelectorAll<HTMLButtonElement>("button")];
    expect(buttons.length).toBe(6);
    for (const button of buttons) {
      const rect = button.getBoundingClientRect();
      expect(rect.left).toBeGreaterThanOrEqual(containerRect.left - 0.5);
      expect(rect.right).toBeLessThanOrEqual(containerRect.right + 0.5);
    }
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
          <SidebarMenu className="min-w-0 flex-row flex-wrap items-center">
            <SidebarWorkbenchLauncher environmentId="env-local" />
            <SidebarWorkbenchLauncher environmentId="env-local" />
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
      'button[aria-label="工作台 · 钉钉 · 2 个未读单聊：张三、李四"]',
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
      "工作台 · 钉钉 · 2 个单聊、1 个 @了你：张三、研发群、李四",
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
    expect(button?.getAttribute("aria-label")).toBe("工作台 · 钉钉 · 1 个会话 @了你：研发群");
  });
});
