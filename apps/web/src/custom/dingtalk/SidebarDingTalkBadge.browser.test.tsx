import { EnvironmentId } from "@t3tools/contracts";
import { ArrowUpCircleIcon, SettingsIcon } from "lucide-react";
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
import {
  resetSlackCompanionStoreForTests,
  useSlackCompanionStore,
} from "../slack/slackCompanionStore";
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

function defaultSlackSummary() {
  return {
    configured: false,
    hasUnread: false,
    unreadCount: 0,
    muse: { key: "muse", bound: false, channelId: null, hasUnread: false, unreadCount: 0 },
    dot: { key: "dot", bound: false, channelId: null, hasUnread: false, unreadCount: 0 },
  };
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
  resetSlackCompanionStoreForTests();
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
      resetSlackCompanionStoreForTests();
      resetWorkbenchHealthCache();
      vi.unstubAllGlobals();
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        value: "visible",
      });
    },
  };
}

describe("SidebarWorkbenchLauncher & DingTalk/Slack footer buttons", () => {
  it("renders standalone DingTalk footer icon with live SSE red badge (including 9+ and tooltip) and clears on count 0", async () => {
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
      if (url.includes("/api/workbench/slack/summary")) {
        return jsonResponse(defaultSlackSummary());
      }
      return jsonResponse({ error: { code: "not_found", message: url } }, 404);
    });

    await using _screen = await renderUtilityBar({});

    await vi.waitFor(() => expect(FakeEventSource.instances.length).toBe(1));
    const source = FakeEventSource.instances[0]!;
    expect(source.url).toContain("/api/workbench/dingtalk/stream?environmentId=env-local");

    // 1. Initial count === 0: clean DingTalk icon outside in footer, no badge
    await act(async () => {
      source.emit("ready", {
        atMe: { authenticated: true, count: 0, conversations: [] },
      });
    });

    const dingtalkButton = document.querySelector<HTMLButtonElement>(
      'button[data-dingtalk-footer-trigger][aria-label="钉钉"]',
    );
    const slackButton = document.querySelector<HTMLButtonElement>(
      "button[data-slack-companion-trigger]",
    );
    const launcherButton = document.querySelector<HTMLButtonElement>(
      'button[data-workbench-launcher-trigger][aria-label="工作台"]',
    );
    expect(dingtalkButton).not.toBeNull();
    expect(slackButton).not.toBeNull();
    expect(launcherButton).not.toBeNull();
    expect(document.querySelector("[data-dingtalk-at-me-badge]")).toBeNull();

    // Pixel alignment matches adjacent Settings button
    const settingsButton = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Settings"]',
    )!;
    const settingsRect = settingsButton.getBoundingClientRect();
    const dingtalkRect = dingtalkButton!.getBoundingClientRect();
    const slackRect = slackButton!.getBoundingClientRect();
    const launcherRect = launcherButton!.getBoundingClientRect();
    expect(dingtalkRect.width).toBe(settingsRect.width);
    expect(dingtalkRect.height).toBe(settingsRect.height);
    expect(Math.abs(dingtalkRect.top - settingsRect.top)).toBeLessThanOrEqual(1);
    expect(Math.abs(slackRect.top - settingsRect.top)).toBeLessThanOrEqual(1);
    expect(Math.abs(launcherRect.top - settingsRect.top)).toBeLessThanOrEqual(1);

    // 2. SSE pushes 2 unread @me conversations -> red badge "2" on standalone DingTalk icon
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
    expect(dingtalkButton?.contains(badge!)).toBe(true);
    expect(badge?.textContent).toBe("2");
    expect(badge?.getAttribute("data-dingtalk-at-me-badge")).toBe("2");
    expect(badge?.getAttribute("aria-label")).toBe("2 个会话 @了你");
    expect(dingtalkButton?.getAttribute("aria-label")).toBe(
      "钉钉 · 2 个会话 @了你：研发群、产品讨论",
    );

    // Keyboard focus reveals shared tooltip with exact DingTalk summary
    await userEvent.tab();
    await userEvent.tab();
    await expect.element(page.getByText("钉钉 · 2 个会话 @了你：研发群、产品讨论")).toBeVisible();

    // 3. SSE pushes 12 unread @me conversations -> badge displays "9+"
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

  it("navigates via outside DingTalk icon, toggles Slack companion without route change, and groups workbench + dev apps inside the 4-grid popover", async () => {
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
      if (url.includes("/api/workbench/slack/summary")) {
        return jsonResponse({
          configured: true,
          hasUnread: true,
          unreadCount: 1,
          muse: { key: "muse", bound: true, channelId: "D1", hasUnread: true, unreadCount: 1 },
          dot: { key: "dot", bound: true, channelId: "C1", hasUnread: false, unreadCount: 0 },
        });
      }
      return jsonResponse({ error: { code: "not_found", message: url } }, 404);
    });

    const onNavigate = vi.fn();
    await using screen = await renderUtilityBar({ onNavigate, router: "/" });

    // Slack unread dot appears while collapsed, and clicking Slack toggles dock WITHOUT changing route
    await vi.waitFor(() => {
      expect(document.querySelector("[data-slack-unread-dot]")).not.toBeNull();
    });
    const slackTrigger = document.querySelector<HTMLButtonElement>(
      "button[data-slack-companion-trigger]",
    )!;
    await userEvent.click(slackTrigger);
    expect(useSlackCompanionStore.getState().open).toBe(true);
    expect(screen.router?.state.location.pathname).toBe("/");
    expect(onNavigate).not.toHaveBeenCalled();

    // Open 4-grid workbench popover -> shows both 工作台 and 研发 groups
    const trigger = document.querySelector<HTMLButtonElement>(
      "button[data-workbench-launcher-trigger]",
    )!;
    await userEvent.click(trigger);
    await expect.element(page.getByText("本地资料库")).toBeVisible();
    await expect.element(page.getByText("知识库")).toBeVisible();
    await expect.element(page.getByText("快捷发钉钉")).toBeVisible();
    await expect.element(page.getByText("Pull Requests")).toBeVisible();
    await expect.element(page.getByText("Issues")).toBeVisible();
    await expect.element(page.getByText("用量统计")).toBeVisible();

    const libraryItem = document.querySelector<HTMLButtonElement>(
      'button[data-workbench-app-id="library"]',
    );
    const knowledgeItem = document.querySelector<HTMLButtonElement>(
      'button[data-workbench-app-id="knowledge"]',
    );
    const prItem = document.querySelector<HTMLButtonElement>(
      'button[data-workbench-dev-id="pull-requests"]',
    );
    const issuesItem = document.querySelector<HTMLButtonElement>(
      'button[data-workbench-dev-id="issues"]',
    );
    const usageItem = document.querySelector<HTMLButtonElement>(
      'button[data-workbench-dev-id="usage"]',
    );
    expect(libraryItem).not.toBeNull();
    expect(knowledgeItem).not.toBeNull();
    expect(prItem).not.toBeNull();
    expect(issuesItem).not.toBeNull();
    expect(usageItem).not.toBeNull();
    expect(knowledgeItem?.textContent).not.toContain("Magpie");

    // Escape closes the popover
    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() =>
      expect(document.querySelector("[data-workbench-launcher-popover]")).toBeNull(),
    );

    // Reopen popover and navigate to /library
    await userEvent.click(trigger);
    await vi.waitFor(() =>
      expect(document.querySelector('button[data-workbench-app-id="library"]')).not.toBeNull(),
    );
    await userEvent.click(
      document.querySelector<HTMLButtonElement>('button[data-workbench-app-id="library"]')!,
    );
    expect(onNavigate).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe("/library"));
    expect(trigger.getAttribute("data-active")).toBe("true");

    // Reopen popover and navigate to /usage
    await userEvent.click(trigger);
    await vi.waitFor(() =>
      expect(document.querySelector('button[data-workbench-dev-id="usage"]')).not.toBeNull(),
    );
    await userEvent.click(
      document.querySelector<HTMLButtonElement>('button[data-workbench-dev-id="usage"]')!,
    );
    expect(onNavigate).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe("/usage"));

    // Clicking standalone DingTalk icon navigates directly to /dingtalk
    const dingtalkButton = document.querySelector<HTMLButtonElement>(
      "button[data-dingtalk-footer-trigger]",
    )!;
    await userEvent.click(dingtalkButton);
    expect(onNavigate).toHaveBeenCalledTimes(3);
    await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe("/dingtalk"));
    expect(dingtalkButton.getAttribute("data-active")).toBe("true");
  });

  it("renders reorganized 4-icon (+ update pill) SidebarChromeFooter inside a 210px narrow sidebar with zero horizontal overflow", async () => {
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
      if (url.includes("/api/workbench/slack/summary")) {
        return jsonResponse(defaultSlackSummary());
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

    // Wait for health probe: Settings + DingTalk + Slack + Workbench + UpdatePill = 5 buttons (PR/Issues/Usage moved inside popover)
    await vi.waitFor(() => {
      const container = document.querySelector<HTMLElement>('[data-testid="narrow-sidebar"]')!;
      expect(container.querySelector("button[data-dingtalk-footer-trigger]")).not.toBeNull();
      expect(container.querySelector("button[data-slack-companion-trigger]")).not.toBeNull();
      expect(container.querySelector("button[data-workbench-launcher-trigger]")).not.toBeNull();
      expect(container.querySelector('button[aria-label="Pull requests"]')).toBeNull();
      expect(container.querySelector('button[aria-label="Issues"]')).toBeNull();
      expect(container.querySelector('button[aria-label="Usage"]')).toBeNull();
    });

    const container = document.querySelector<HTMLElement>('[data-testid="narrow-sidebar"]')!;
    const menu = container.querySelector<HTMLElement>('[data-slot="sidebar-menu"]')!;
    expect(container.scrollWidth).toBeLessThanOrEqual(container.clientWidth);
    expect(menu.scrollWidth).toBeLessThanOrEqual(menu.clientWidth);

    const containerRect = container.getBoundingClientRect();
    const buttons = [...container.querySelectorAll<HTMLButtonElement>("button")];
    expect(buttons.length).toBe(5);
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
      if (url.includes("/api/workbench/slack/summary")) {
        return jsonResponse(defaultSlackSummary());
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

    await act(async () => {
      setVisibilityState("hidden");
    });
    expect(firstSource.closed).toBe(true);

    await act(async () => {
      setVisibilityState("visible");
    });
    await vi.waitFor(() => expect(FakeEventSource.instances.length).toBe(2));
    expect(reconcileCalls.length).toBe(0);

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
      if (url.includes("/api/workbench/slack/summary")) {
        return jsonResponse(defaultSlackSummary());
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

    await act(async () => {
      source.emit("ready", {
        atMe: { authenticated: false, count: 0, conversations: [] },
      });
      source.emit("error");
    });
    expect(source.closed).toBe(true);
    expect(FakeEventSource.instances.length).toBe(1);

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
      if (url.includes("/api/workbench/slack/summary")) {
        return jsonResponse(defaultSlackSummary());
      }
      return jsonResponse({ error: { code: "not_found", message: url } }, 404);
    });

    await using _screen = await renderUtilityBar({});
    await vi.waitFor(() => expect(FakeEventSource.instances.length).toBe(1));
    const source = FakeEventSource.instances[0]!;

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
      'button[data-dingtalk-footer-trigger][aria-label="钉钉 · 2 个未读单聊：张三、李四"]',
    );
    expect(button).not.toBeNull();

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
