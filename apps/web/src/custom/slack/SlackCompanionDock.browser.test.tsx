import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../../test/render";
import { SharedTooltipProvider } from "../../components/ui/shared-tooltip";
import { SidebarMenu, SidebarProvider } from "../../components/ui/sidebar";
import { ToastProvider } from "../../components/ui/toast";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { resetDingTalkAtMeBadgeStoreForTests } from "../dingtalk/useDingTalkAtMeBadge";
import { resetWorkbenchHealthCache } from "../skill-search/api";
import { SidebarWorkbenchLauncher } from "../workbench/SidebarWorkbenchLauncher";
import { useWorkbenchMentionStore } from "../workbench-mentions/workbenchMentionStore";
import { SlackCompanionDock } from "./SlackCompanionDock";
import { resetSlackCompanionStoreForTests, useSlackCompanionStore } from "./slackCompanionStore";

const LOCAL_ENV_ID = EnvironmentId.make("env-local");

vi.mock("@effect/atom-react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@effect/atom-react")>();
  return {
    ...actual,
    useAtomValue: (atom: unknown) =>
      atom === localEnvironmentIdAtom
        ? (LOCAL_ENV_ID as never)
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

function decodeSlackItemId(itemId: string): Record<string, unknown> {
  expect(itemId.startsWith("sl:")).toBe(true);
  const encoded = itemId.slice(3).replace(/-/gu, "+").replace(/_/gu, "/");
  const padded = `${encoded}${"=".repeat((4 - (encoded.length % 4)) % 4)}`;
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
}

function setupSlackTestEnv(fetchImpl: typeof fetch) {
  resetWorkbenchHealthCache();
  resetDingTalkAtMeBadgeStoreForTests();
  resetSlackCompanionStoreForTests();
  useWorkbenchMentionStore.setState({ byDraftKey: {} });
  const fetchMock = vi.fn<typeof fetch>(fetchImpl);
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("fetch", fetchMock);
  return {
    fetchMock,
    [Symbol.dispose]() {
      resetWorkbenchHealthCache();
      resetDingTalkAtMeBadgeStoreForTests();
      resetSlackCompanionStoreForTests();
      useWorkbenchMentionStore.setState({ byDraftKey: {} });
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    },
  };
}

describe("SlackCompanionDock browser workflow", () => {
  it("guides unconfigured setup: copies Manifest, validates xoxp- token, and binds Muse/Dot", async () => {
    await page.viewport(1280, 800);
    let configured = false;
    let savedToken = "";
    const savedPersonaPayloads: Array<Record<string, unknown>> = [];
    const copiedTexts: string[] = [];

    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          copiedTexts.push(text);
        },
      },
    });

    using _env = setupSlackTestEnv(async (input, init) => {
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
      if (url.includes("/api/workbench/slack/manifest")) {
        return jsonResponse({
          yaml: "display_information:\n  name: T3 Slack Companion\n",
          json: {
            display_information: { name: "T3 Slack Companion" },
          },
          appCreateUrl: "https://api.slack.com/apps?new_app=1",
        });
      }
      if (url.includes("/api/workbench/slack/token") && init?.method === "POST") {
        const body = JSON.parse(String(init.body ?? "{}")) as { userToken: string };
        savedToken = body.userToken;
        configured = true;
        return jsonResponse({
          configured: true,
          maskedToken: "xoxp-****-9999",
          teamId: "T01",
          teamName: "Acme Workspace",
          userId: "U_ME",
          userName: "alice",
          personas: {
            muse: {
              channelId: null,
              channelName: null,
              channelType: null,
              botUserId: null,
              botDisplayName: null,
              autoMentionInChannel: true,
            },
            dot: {
              channelId: null,
              channelName: null,
              channelType: null,
              botUserId: null,
              botDisplayName: null,
              autoMentionInChannel: true,
            },
          },
          errorCode: null,
        });
      }
      if (url.includes("/api/workbench/slack/personas") && init?.method === "POST") {
        const body = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
        savedPersonaPayloads.push(body);
        return jsonResponse({
          configured: true,
          maskedToken: "xoxp-****-9999",
          teamId: "T01",
          teamName: "Acme Workspace",
          userId: "U_ME",
          userName: "alice",
          personas: {
            muse: {
              channelId: "D_MUSE",
              channelName: "Muse",
              channelType: "im",
              botUserId: null,
              botDisplayName: null,
              autoMentionInChannel: true,
            },
            dot: {
              channelId: "C_ENG",
              channelName: "eng-ai",
              channelType: "public_channel",
              botUserId: "U_DOT_BOT",
              botDisplayName: "Dot",
              autoMentionInChannel: true,
            },
          },
          errorCode: null,
        });
      }
      if (url.includes("/api/workbench/slack/status")) {
        return jsonResponse({
          configured,
          maskedToken: configured ? "xoxp-****-9999" : null,
          teamId: configured ? "T01" : null,
          teamName: configured ? "Acme Workspace" : null,
          userId: configured ? "U_ME" : null,
          userName: configured ? "alice" : null,
          personas: {
            muse: {
              channelId: null,
              channelName: null,
              channelType: null,
              botUserId: null,
              botDisplayName: null,
              autoMentionInChannel: true,
            },
            dot: {
              channelId: null,
              channelName: null,
              channelType: null,
              botUserId: null,
              botDisplayName: null,
              autoMentionInChannel: true,
            },
          },
          errorCode: null,
        });
      }
      if (url.includes("/api/workbench/slack/conversations")) {
        return jsonResponse({
          configured,
          conversations: [
            {
              id: "D_MUSE",
              name: "muse-dm",
              displayName: "Muse",
              type: "im",
              isPrivate: true,
              isMember: true,
              isBot: true,
            },
            {
              id: "C_ENG",
              name: "eng-ai",
              displayName: "eng-ai",
              type: "public_channel",
              isPrivate: false,
              isMember: true,
              isBot: false,
            },
          ],
          users: [
            {
              id: "U_DOT_BOT",
              name: "dot",
              displayName: "Dot",
              realName: "Dot Assistant",
              isBot: true,
            },
          ],
        });
      }
      if (url.includes("/api/workbench/slack/summary")) {
        return jsonResponse({
          configured,
          hasUnread: false,
          unreadCount: 0,
          muse: { key: "muse", bound: false, channelId: null, hasUnread: false, unreadCount: 0 },
          dot: { key: "dot", bound: false, channelId: null, hasUnread: false, unreadCount: 0 },
        });
      }
      return jsonResponse({ error: { code: "not_found", message: url } }, 404);
    });

    const leftClicked = vi.fn();
    await using _screen = await render(
      <ToastProvider>
        <SharedTooltipProvider>
          <SidebarProvider>
            <div className="flex h-dvh w-full">
              <div className="flex-1 p-4">
                <button type="button" onClick={leftClicked}>
                  左侧 T3 对话操作
                </button>
                <SidebarMenu className="flex-row">
                  <SidebarWorkbenchLauncher environmentId="env-local" />
                </SidebarMenu>
              </div>
              <SlackCompanionDock environmentId={LOCAL_ENV_ID} />
            </div>
          </SidebarProvider>
        </SharedTooltipProvider>
      </ToastProvider>,
      { router: "/" },
    );

    const slackTrigger = document.querySelector<HTMLButtonElement>(
      "button[data-slack-companion-trigger]",
    )!;
    await userEvent.click(slackTrigger);

    // Float mode opens with zero backdrop so left T3 chat stays directly clickable
    await expect.element(page.getByText("30 秒极简接入 Slack")).toBeVisible();
    const dockEl = document.querySelector<HTMLElement>("[data-slack-companion-dock]");
    expect(dockEl?.getAttribute("data-slack-mode")).toBe("float");
    await userEvent.click(page.getByRole("button", { name: "左侧 T3 对话操作" }));
    expect(leftClicked).toHaveBeenCalledTimes(1);

    // Copy manifest (JSON by default to match Slack's default JSON editor tab)
    await userEvent.click(
      document.querySelector<HTMLButtonElement>("button[data-slack-copy-manifest]")!,
    );
    await vi.waitFor(() => expect(copiedTexts).toHaveLength(1));
    expect(JSON.parse(copiedTexts[0]!)).toEqual({
      display_information: { name: "T3 Slack Companion" },
    });
    // Float dock must clear the 52px workspace topbar so T3 top-right controls never overlap dock actions
    expect(dockEl!.getBoundingClientRect().top).toBeGreaterThanOrEqual(52);

    // Paste token and save
    const tokenInput = document.querySelector<HTMLInputElement>("input[data-slack-token-input]")!;
    await userEvent.type(tokenInput, "xoxp-test-token-123456");
    await userEvent.click(
      document.querySelector<HTMLButtonElement>("button[data-slack-save-token]")!,
    );

    await expect.element(page.getByText("Acme Workspace")).toBeVisible();
    expect(savedToken).toBe("xoxp-test-token-123456");

    // Bind Muse to DM and Dot to #eng-ai with Dot bot auto-mention
    await vi.waitFor(() => {
      const museSelect = document.querySelector<HTMLSelectElement>(
        'select[aria-label="Muse 绑定会话"]',
      );
      expect(museSelect?.options.length).toBeGreaterThan(1);
    });
    const museSelect = document.querySelector<HTMLSelectElement>(
      'select[aria-label="Muse 绑定会话"]',
    )!;
    await userEvent.selectOptions(museSelect, "D_MUSE");

    const dotSelect = document.querySelector<HTMLSelectElement>(
      'select[aria-label="Dot 绑定会话"]',
    )!;
    await userEvent.selectOptions(dotSelect, "C_ENG");

    const dotBotSelect = document.querySelector<HTMLSelectElement>(
      'select[aria-label="Dot 机器人成员"]',
    )!;
    await userEvent.selectOptions(dotBotSelect, "U_DOT_BOT");

    await userEvent.click(
      document.querySelector<HTMLButtonElement>("button[data-slack-save-personas]")!,
    );
    await vi.waitFor(() => expect(savedPersonaPayloads).toHaveLength(1));
    expect(savedPersonaPayloads[0]).toMatchObject({
      environmentId: "env-local",
      muse: { channelId: "D_MUSE" },
      dot: { channelId: "C_ENG", botUserId: "U_DOT_BOT", autoMentionInChannel: true },
    });
  });

  it("supports Muse/Dot switching, channel dropdown search, messaging, Thread drawer, float/dock toggle, draft preservation, background unread dot, cite-to-T3, and save-to-library", async () => {
    await page.viewport(1280, 800);
    const sentMessages: Array<Record<string, unknown>> = [];
    const saveLibraryPayloads: Array<Record<string, unknown>> = [];
    const markedReadPayloads: Array<Record<string, unknown>> = [];
    let summaryUnread = true;

    const messagesByChannel: Record<string, Array<Record<string, unknown>>> = {
      D_MUSE: [
        {
          ts: "1760000100.000100",
          channelId: "D_MUSE",
          senderName: "Muse",
          isBot: true,
          isMine: false,
          text: "这是关于方案二的分析结论",
          createdAtMs: 1760000100000,
          replyCount: 2,
          files: [],
        },
      ],
      C_DOT: [
        {
          ts: "1760000200.000100",
          channelId: "C_DOT",
          senderName: "Dot",
          isBot: true,
          isMine: false,
          text: "已完成灰度检查",
          createdAtMs: 1760000200000,
          replyCount: 0,
          files: [],
        },
      ],
      C_OPS: [
        {
          ts: "1760000300.000100",
          channelId: "C_OPS",
          senderName: "运维小王",
          isBot: false,
          isMine: false,
          text: "生产集群延迟正常",
          createdAtMs: 1760000300000,
          replyCount: 0,
          files: [],
        },
      ],
    };

    const threadReplies: Array<Record<string, unknown>> = [
      messagesByChannel.D_MUSE![0]!,
      {
        ts: "1760000110.000200",
        threadTs: "1760000100.000100",
        channelId: "D_MUSE",
        senderName: "Muse",
        isBot: true,
        isMine: false,
        text: "补充一条性能基准数据",
        createdAtMs: 1760000110000,
        replyCount: 0,
        files: [],
      },
    ];

    using _env = setupSlackTestEnv(async (input, init) => {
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
          hasUnread: summaryUnread,
          unreadCount: summaryUnread ? 1 : 0,
          muse: {
            key: "muse",
            bound: true,
            channelId: "D_MUSE",
            channelName: "Muse",
            hasUnread: summaryUnread,
            unreadCount: summaryUnread ? 1 : 0,
          },
          dot: {
            key: "dot",
            bound: true,
            channelId: "C_DOT",
            channelName: "dot-room",
            hasUnread: false,
            unreadCount: 0,
          },
        });
      }
      if (url.includes("/api/workbench/slack/status")) {
        return jsonResponse({
          configured: true,
          maskedToken: "xoxp-****-1234",
          teamId: "T01",
          teamName: "Acme",
          userId: "U_ME",
          userName: "alice",
          personas: {
            muse: {
              channelId: "D_MUSE",
              channelName: "Muse",
              channelType: "im",
              botUserId: null,
              botDisplayName: null,
              autoMentionInChannel: true,
            },
            dot: {
              channelId: "C_DOT",
              channelName: "dot-room",
              channelType: "public_channel",
              botUserId: "U_DOT",
              botDisplayName: "Dot",
              autoMentionInChannel: true,
            },
          },
          errorCode: null,
        });
      }
      if (url.includes("/api/workbench/slack/conversations")) {
        return jsonResponse({
          configured: true,
          conversations: [
            {
              id: "D_MUSE",
              name: "muse",
              displayName: "Muse",
              type: "im",
              isPrivate: true,
              isMember: true,
              isBot: true,
            },
            {
              id: "C_DOT",
              name: "dot-room",
              displayName: "dot-room",
              type: "public_channel",
              isPrivate: false,
              isMember: true,
              isBot: false,
            },
            {
              id: "C_OPS",
              name: "ops-alerts",
              displayName: "ops-alerts",
              type: "public_channel",
              isPrivate: false,
              isMember: true,
              isBot: false,
            },
          ],
          users: [],
        });
      }
      if (url.includes("/api/workbench/slack/messages")) {
        const parsed = new URL(url, window.location.origin);
        const channelId = parsed.searchParams.get("channelId") ?? "D_MUSE";
        return jsonResponse({
          channelId,
          channelName: channelId,
          messages: messagesByChannel[channelId] ?? [],
          hasMore: false,
          nextCursor: null,
        });
      }
      if (url.includes("/api/workbench/slack/thread")) {
        return jsonResponse({
          channelId: "D_MUSE",
          threadTs: "1760000100.000100",
          parent: threadReplies[0],
          messages: threadReplies,
          hasMore: false,
          nextCursor: null,
        });
      }
      if (url.includes("/api/workbench/slack/send") && init?.method === "POST") {
        const body = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
        sentMessages.push(body);
        const created = {
          ts: `1760000999.${String(sentMessages.length).padStart(6, "0")}`,
          threadTs: (body.threadTs as string | undefined) ?? null,
          channelId: String(body.channelId),
          senderName: "alice",
          isBot: false,
          isMine: true,
          text: String(body.text),
          createdAtMs: 1760000999000,
          replyCount: 0,
          files: [],
        };
        if (body.threadTs) {
          threadReplies.push(created);
        } else {
          messagesByChannel[String(body.channelId)]?.push(created);
        }
        return jsonResponse({
          ok: true,
          channelId: body.channelId,
          ts: created.ts,
          threadTs: created.threadTs,
          message: created,
        });
      }
      if (url.includes("/api/workbench/slack/mark-read") && init?.method === "POST") {
        const body = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
        markedReadPayloads.push(body);
        summaryUnread = false;
        return jsonResponse({ ok: true });
      }
      if (url.includes("/api/workbench/slack/save-to-library") && init?.method === "POST") {
        const body = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
        saveLibraryPayloads.push(body);
        return jsonResponse({
          ok: true,
          path: "slack/muse-thread.md",
          title: "Muse Thread",
          indexTriggered: true,
        });
      }
      return jsonResponse({ error: { code: "not_found", message: url } }, 404);
    });

    // Register an active T3 composer draft target
    useSlackCompanionStore.getState().setActiveComposerTarget({
      environmentId: "env-local",
      draftKey: "thread:env-local:t-1",
    });

    await using screen = await render(
      <ToastProvider>
        <SharedTooltipProvider>
          <SidebarProvider>
            <div className="flex h-dvh w-full">
              <div className="flex-1 p-4">
                <SidebarMenu className="flex-row">
                  <SidebarWorkbenchLauncher environmentId="env-local" />
                </SidebarMenu>
              </div>
              <SlackCompanionDock environmentId={LOCAL_ENV_ID} />
            </div>
          </SidebarProvider>
        </SharedTooltipProvider>
      </ToastProvider>,
      { router: "/" },
    );

    // 1. Collapsed state polls /summary and renders unread pulsing dot on Slack footer trigger
    await vi.waitFor(() => {
      expect(document.querySelector("[data-slack-unread-dot]")).not.toBeNull();
    });

    // 2. Clicking Slack footer icon opens float dock WITHOUT changing route and loads Muse
    await userEvent.click(
      document.querySelector<HTMLButtonElement>("button[data-slack-companion-trigger]")!,
    );
    expect(screen.router?.state.location.pathname).toBe("/");
    await expect.element(page.getByText("这是关于方案二的分析结论")).toBeVisible();
    await vi.waitFor(() => {
      expect(markedReadPayloads).toHaveLength(1);
      expect(document.querySelector("[data-slack-unread-dot]")).toBeNull();
    });

    // 3. Cite single message to active T3 draft -> injects sourceId:"slack" chip and shows toast
    await userEvent.click(
      document.querySelector<HTMLButtonElement>(
        'button[data-slack-cite-message="1760000100.000100"]',
      )!,
    );
    await expect.element(page.getByText("已引用到当前 T3 对话")).toBeVisible();
    await act(async () => {
      for (const closeBtn of document.querySelectorAll<HTMLButtonElement>(
        'button[data-slot="toast-close"]',
      )) {
        closeBtn.click();
      }
    });
    const afterMsgCite = useWorkbenchMentionStore.getState().getMentions("thread:env-local:t-1");
    expect(afterMsgCite).toHaveLength(1);
    expect(afterMsgCite[0]?.sourceId).toBe("slack");
    expect(decodeSlackItemId(afterMsgCite[0]!.itemId)).toMatchObject({
      kind: "message",
      channelId: "D_MUSE",
      messageTs: "1760000100.000100",
    });

    // 4. Open Thread drawer, cite entire Thread, save Thread to library, and reply in Thread
    await userEvent.click(
      document.querySelector<HTMLButtonElement>(
        'button[data-slack-open-thread="1760000100.000100"]',
      )!,
    );
    await expect.element(page.getByText("补充一条性能基准数据")).toBeVisible();

    await userEvent.click(
      document.querySelector<HTMLButtonElement>(
        'button[data-slack-cite-thread="1760000100.000100"]',
      )!,
    );
    const afterThreadCite = useWorkbenchMentionStore.getState().getMentions("thread:env-local:t-1");
    expect(afterThreadCite).toHaveLength(2);
    expect(decodeSlackItemId(afterThreadCite[1]!.itemId)).toMatchObject({
      kind: "thread",
      channelId: "D_MUSE",
      threadTs: "1760000100.000100",
    });

    // Dismiss top-right toast so the adjacent Thread header button is unobstructed
    await act(async () => {
      for (const closeBtn of document.querySelectorAll<HTMLButtonElement>(
        'button[data-slot="toast-close"]',
      )) {
        closeBtn.click();
      }
    });
    await vi.waitFor(() =>
      expect(document.querySelectorAll('button[data-slot="toast-close"]').length).toBe(0),
    );

    await userEvent.click(
      document.querySelector<HTMLButtonElement>("button[data-slack-save-thread-library]")!,
    );
    await vi.waitFor(() => expect(saveLibraryPayloads).toHaveLength(1));
    await expect.element(page.getByText("slack/muse-thread.md")).toBeVisible();
    await act(async () => {
      for (const closeBtn of document.querySelectorAll<HTMLButtonElement>(
        'button[data-slot="toast-close"]',
      )) {
        closeBtn.click();
      }
    });
    await vi.waitFor(() =>
      expect(document.querySelectorAll('button[data-slot="toast-close"]').length).toBe(0),
    );
    expect(saveLibraryPayloads[0]).toMatchObject({
      environmentId: "env-local",
      channelId: "D_MUSE",
      threadTs: "1760000100.000100",
    });

    const threadInput = document.querySelector<HTMLTextAreaElement>(
      "textarea[data-slack-composer-input]",
    )!;
    await userEvent.type(threadInput, "收到，继续验证{Enter}");
    await vi.waitFor(() => expect(sentMessages).toHaveLength(1));
    expect(sentMessages[0]).toMatchObject({
      channelId: "D_MUSE",
      text: "收到，继续验证",
      threadTs: "1760000100.000100",
      personaKey: "muse",
    });

    // Return to main view
    await userEvent.click(
      document.querySelector<HTMLButtonElement>("button[data-slack-thread-back]")!,
    );

    // 5. Switch to Dot capsule -> shows auto-@Dot hint in channel & sends with personaKey:"dot"
    await userEvent.click(
      document.querySelector<HTMLButtonElement>('button[data-slack-tab="dot"]')!,
    );
    await expect.element(page.getByText("已完成灰度检查")).toBeVisible();
    await expect.element(page.getByText("将自动 @Dot 发送")).toBeVisible();

    // Type an unsent draft in Dot, toggle dock split-screen mode, collapse via button, reopen -> draft & mode preserved!
    const dotInput = document.querySelector<HTMLTextAreaElement>(
      "textarea[data-slack-composer-input]",
    )!;
    await userEvent.type(dotInput, "未发送的草稿内容");

    await userEvent.click(
      document.querySelector<HTMLButtonElement>("button[data-slack-mode-toggle]")!,
    );
    expect(
      document
        .querySelector<HTMLElement>("[data-slack-companion-dock]")
        ?.getAttribute("data-slack-mode"),
    ).toBe("dock");

    // Drag left-edge resize handle to widen dock and verify clamped width update
    const resizeHandle = document.querySelector<HTMLElement>("[data-slack-resize-handle]")!;
    await act(async () => {
      resizeHandle.dispatchEvent(
        new MouseEvent("mousedown", { bubbles: true, cancelable: true, clientX: 860 }),
      );
      window.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 760 }));
      window.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    });
    expect(useSlackCompanionStore.getState().width).toBe(520);

    await userEvent.click(
      document.querySelector<HTMLButtonElement>("button[data-slack-close-button]")!,
    );
    expect(document.querySelector("[data-slack-companion-dock]")).toBeNull();

    // Reopen via Alt+Shift+S shortcut -> restores Dot conversation, dock mode, and unsent draft
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "S",
          code: "KeyS",
          altKey: true,
          shiftKey: true,
          cancelable: true,
        }),
      );
    });
    await expect.element(page.getByText("已完成灰度检查")).toBeVisible();
    expect(
      document
        .querySelector<HTMLElement>("[data-slack-companion-dock]")
        ?.getAttribute("data-slack-mode"),
    ).toBe("dock");
    expect(
      document.querySelector<HTMLTextAreaElement>("textarea[data-slack-composer-input]")?.value,
    ).toBe("未发送的草稿内容");

    // 6. Switch via channel dropdown search to #ops-alerts
    await userEvent.click(
      document.querySelector<HTMLButtonElement>("button[data-slack-channel-dropdown-trigger]")!,
    );
    const channelSearch = document.querySelector<HTMLInputElement>(
      "input[data-slack-channel-search]",
    )!;
    await userEvent.type(channelSearch, "ops");
    await userEvent.click(
      document.querySelector<HTMLButtonElement>('button[data-slack-channel-option="C_OPS"]')!,
    );
    await expect.element(page.getByText("生产集群延迟正常")).toBeVisible();
  });

  it("supports freely dragging the floating dock, clamping within viewport, bottom resize, and double-click header reset", async () => {
    await page.viewport(1280, 800);
    using _env = setupSlackTestEnv(async (input) => {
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
      if (url.includes("/api/workbench/slack/status")) {
        return jsonResponse({
          configured: false,
          maskedToken: null,
          teamId: null,
          teamName: null,
          userId: null,
          userName: null,
          personas: { muse: null, dot: null },
          error: null,
        });
      }
      if (url.includes("/api/workbench/slack/summary")) {
        return jsonResponse({
          configured: false,
          totalUnread: 0,
          museUnread: 0,
          dotUnread: 0,
          hasNewReply: false,
          checkedAt: 1_700_000_000_000,
        });
      }
      return jsonResponse({});
    });

    await using _screen = await render(
      <ToastProvider>
        <SharedTooltipProvider>
          <SidebarProvider>
            <div className="flex h-dvh w-full">
              <div className="flex-1 p-4">
                <SidebarMenu className="flex-row">
                  <SidebarWorkbenchLauncher environmentId="env-local" />
                </SidebarMenu>
              </div>
              <SlackCompanionDock environmentId={LOCAL_ENV_ID} />
            </div>
          </SidebarProvider>
        </SharedTooltipProvider>
      </ToastProvider>,
      { router: "/" },
    );

    await userEvent.click(
      document.querySelector<HTMLButtonElement>("button[data-slack-companion-trigger]")!,
    );
    await expect.element(page.getByText("30 秒极简接入 Slack")).toBeVisible();

    const dockEl = document.querySelector<HTMLElement>("[data-slack-companion-dock]")!;
    const headerEl = document.querySelector<HTMLElement>("[data-slack-drag-header]")!;
    expect(dockEl.getAttribute("data-slack-floating-custom")).toBe("false");

    const initialRect = dockEl.getBoundingClientRect();

    // Drag header left by 260px and down by 80px
    await act(async () => {
      headerEl.dispatchEvent(
        new MouseEvent("mousedown", {
          bubbles: true,
          button: 0,
          clientX: initialRect.left + 140,
          clientY: initialRect.top + 16,
        }),
      );
      window.dispatchEvent(
        new MouseEvent("mousemove", {
          bubbles: true,
          clientX: initialRect.left - 120,
          clientY: initialRect.top + 96,
        }),
      );
      window.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    });

    expect(dockEl.getAttribute("data-slack-floating-custom")).toBe("true");
    const movedRect = dockEl.getBoundingClientRect();
    expect(Math.round(movedRect.left)).toBeLessThan(Math.round(initialRect.left) - 200);
    expect(Math.round(movedRect.top)).toBeGreaterThanOrEqual(Math.round(initialRect.top) + 60);

    // Dragging above the topbar clamps top >= 56
    await act(async () => {
      headerEl.dispatchEvent(
        new MouseEvent("mousedown", {
          bubbles: true,
          button: 0,
          clientX: movedRect.left + 140,
          clientY: movedRect.top + 16,
        }),
      );
      window.dispatchEvent(
        new MouseEvent("mousemove", {
          bubbles: true,
          clientX: movedRect.left + 140,
          clientY: -200,
        }),
      );
      window.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    });
    expect(dockEl.getBoundingClientRect().top).toBeGreaterThanOrEqual(56);

    // Bottom edge resize shrinks height cleanly and respects minimum height
    const bottomHandle = document.querySelector<HTMLElement>("[data-slack-resize-bottom]")!;
    const beforeResizeHeight = dockEl.getBoundingClientRect().height;
    await act(async () => {
      bottomHandle.dispatchEvent(
        new MouseEvent("mousedown", {
          bubbles: true,
          button: 0,
          clientX: 400,
          clientY: 700,
        }),
      );
      window.dispatchEvent(
        new MouseEvent("mousemove", {
          bubbles: true,
          clientX: 400,
          clientY: 560,
        }),
      );
      window.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    });
    const afterResizeHeight = dockEl.getBoundingClientRect().height;
    expect(afterResizeHeight).toBeLessThan(beforeResizeHeight - 80);
    expect(afterResizeHeight).toBeGreaterThanOrEqual(400);

    // Double-clicking header snaps back to default right-edge position
    await act(async () => {
      headerEl.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    });
    expect(dockEl.getAttribute("data-slack-floating-custom")).toBe("false");
  });

  it("auto-scrolls to newest messages on initial load and polling when near bottom, and shows jump pill when scrolled up", async () => {
    const channelMessages = Array.from({ length: 24 }, (_, idx) => ({
      ts: `1760000${String(100 + idx).padStart(3, "0")}.000100`,
      threadTs: null,
      channelId: "D_MUSE",
      userId: idx % 2 === 0 ? "U_MUSE" : "U_ME",
      botId: idx % 2 === 0 ? "B_MUSE" : null,
      senderName: idx % 2 === 0 ? "Muse" : "alice",
      senderAvatarUrl: null,
      isBot: idx % 2 === 0,
      isMine: idx % 2 === 1,
      text: `历史消息第 ${idx + 1} 条：用于撑开滚动容器高度的多行内容测试。`,
      rawText: `历史消息第 ${idx + 1} 条`,
      createdAtMs: 1_760_000_100_000 + idx * 600_000,
      replyCount: 0,
      replyUsersCount: 0,
      latestReplyTs: null,
      editedTs: null,
      files: [],
    }));
    let pollCount = 0;

    using _env = setupSlackTestEnv(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/workbench/health")) {
        return jsonResponse({
          ok: true,
          pid: 100,
          uptimeMs: 100,
          localEnvironmentId: "env-local",
        });
      }
      if (url.includes("/api/workbench/slack/status")) {
        return jsonResponse({
          configured: true,
          teamId: "T_ACME",
          teamName: "Acme Workspace",
          userId: "U_ME",
          userName: "alice",
          maskedToken: "xoxp-****-1234",
          personas: {
            muse: {
              channelId: "D_MUSE",
              channelName: "Muse",
              channelType: "im",
              botUserId: "U_MUSE",
              botDisplayName: "Muse",
              autoMentionInChannel: true,
            },
            dot: {
              channelId: null,
              channelName: null,
              channelType: null,
              botUserId: null,
              botDisplayName: null,
              autoMentionInChannel: true,
            },
          },
        });
      }
      if (url.includes("/api/workbench/slack/conversations")) {
        return jsonResponse({
          conversations: [
            {
              id: "D_MUSE",
              name: "Muse",
              displayName: "Muse",
              type: "im",
              isPrivate: true,
              isMember: true,
              userId: "U_MUSE",
              isBot: true,
              topic: null,
              unreadCount: 0,
              lastReadTs: null,
              latestTs: channelMessages.at(-1)?.ts ?? null,
            },
          ],
          users: [],
        });
      }
      if (url.includes("/api/workbench/slack/summary")) {
        return jsonResponse({
          configured: true,
          hasAnyUnread: false,
          muse: { channelId: "D_MUSE", hasUnread: false, latestTs: null, lastReadTs: null },
          dot: { channelId: null, hasUnread: false, latestTs: null, lastReadTs: null },
        });
      }
      if (url.includes("/api/workbench/slack/messages")) {
        pollCount += 1;
        return jsonResponse({
          channelId: "D_MUSE",
          channelName: "Muse",
          messages: [...channelMessages],
          hasMore: false,
          nextCursor: null,
        });
      }
      if (url.includes("/api/workbench/slack/mark-read")) {
        return jsonResponse({ ok: true });
      }
      return jsonResponse({ error: { code: "not_found", message: url } }, 404);
    });

    await using _screen = await render(
      <ToastProvider>
        <SharedTooltipProvider>
          <SidebarProvider>
            <div className="flex h-dvh w-full">
              <div className="flex-1 p-4">
                <SidebarMenu className="flex-row">
                  <SidebarWorkbenchLauncher environmentId="env-local" />
                </SidebarMenu>
              </div>
              <SlackCompanionDock environmentId={LOCAL_ENV_ID} />
            </div>
          </SidebarProvider>
        </SharedTooltipProvider>
      </ToastProvider>,
      { router: "/" },
    );

    await userEvent.click(
      document.querySelector<HTMLButtonElement>("button[data-slack-companion-trigger]")!,
    );
    await expect.element(page.getByText("历史消息第 24 条", { exact: false })).toBeVisible();

    const listEl = document.querySelector<HTMLElement>("[data-slack-message-list]")!;
    expect(listEl.scrollHeight).toBeGreaterThan(listEl.clientHeight);
    await vi.waitFor(() => {
      expect(listEl.scrollHeight - listEl.scrollTop - listEl.clientHeight).toBeLessThanOrEqual(4);
    });

    // Next poll delivers a new message while user is at the bottom -> auto-scrolls to the new bottom
    const prevPolls = pollCount;
    channelMessages.push({
      ts: "1760000900.000100",
      threadTs: null,
      channelId: "D_MUSE",
      userId: "U_MUSE",
      botId: "B_MUSE",
      senderName: "Muse",
      senderAvatarUrl: null,
      isBot: true,
      isMine: false,
      text: "轮询到达的新回复 1",
      rawText: "轮询到达的新回复 1",
      createdAtMs: 1_760_020_000_000,
      replyCount: 0,
      replyUsersCount: 0,
      latestReplyTs: null,
      editedTs: null,
      files: [],
    });

    await vi.waitFor(
      () => {
        expect(pollCount).toBeGreaterThan(prevPolls);
        expect(listEl.textContent).toContain("轮询到达的新回复 1");
        expect(listEl.scrollHeight - listEl.scrollTop - listEl.clientHeight).toBeLessThanOrEqual(4);
      },
      { timeout: 6_000 },
    );

    // User scrolls up to read older messages; another polled message should NOT yank scroll, and shows jump pill
    await act(async () => {
      listEl.scrollTop = 0;
      listEl.dispatchEvent(new Event("scroll", { bubbles: false }));
    });
    const pollsBeforeSecond = pollCount;
    channelMessages.push({
      ts: "1760000950.000100",
      threadTs: null,
      channelId: "D_MUSE",
      userId: "U_MUSE",
      botId: "B_MUSE",
      senderName: "Muse",
      senderAvatarUrl: null,
      isBot: true,
      isMine: false,
      text: "轮询到达的新回复 2",
      rawText: "轮询到达的新回复 2",
      createdAtMs: 1_760_021_000_000,
      replyCount: 0,
      replyUsersCount: 0,
      latestReplyTs: null,
      editedTs: null,
      files: [],
    });

    await vi.waitFor(
      () => {
        expect(pollCount).toBeGreaterThan(pollsBeforeSecond);
        expect(listEl.textContent).toContain("轮询到达的新回复 2");
        expect(document.querySelector("button[data-slack-jump-latest]")).not.toBeNull();
      },
      { timeout: 6_000 },
    );
    expect(listEl.scrollTop).toBe(0);

    await userEvent.click(
      document.querySelector<HTMLButtonElement>("button[data-slack-jump-latest]")!,
    );
    await vi.waitFor(() => {
      expect(document.querySelector("button[data-slack-jump-latest]")).toBeNull();
      expect(listEl.scrollHeight - listEl.scrollTop - listEl.clientHeight).toBeLessThanOrEqual(8);
    });
  });

  it("renders rich Slack blocks (markdown links, paragraphs, ordered/bullet lists, inline styles) and supports optimistic sending with inline retry and draft restore", async () => {
    await page.viewport(1280, 800);

    const richMessageText = [
      "[HyperFrames](https://github.com/heygen-com/hyperframes) (107,020 ★) 是 **HeyGen** 开源的框架，支持 _斜体_ 与 ~~旧方案~~ 和 `pnpm build`。",
      "它和 ComfyUI 分工不同：前者负责排片。",
      "### 下一步选项",
      "1. 查四站，重点看教学视频\n2. 跳过，看下一个",
      "- **重点项目**\n  - 子项说明",
      "---",
    ].join("\n\n");

    const channelMessages: Array<Record<string, unknown>> = [
      {
        ts: "1797394023.382619",
        threadTs: null,
        channelId: "D_MUSE",
        userId: "U_MUSE",
        botId: "B_MUSE",
        senderName: "Muse",
        senderAvatarUrl: null,
        isBot: true,
        isMine: false,
        text: richMessageText,
        rawText: richMessageText,
        createdAtMs: 1_797_394_023_000,
        replyCount: 0,
        replyUsersCount: 0,
        latestReplyTs: null,
        editedTs: null,
        files: [],
      },
    ];

    let sendAttempt = 0;
    let resolveFirstSend: ((res: Response) => void) | null = null;
    let shouldFailNextSend = false;

    using _env = setupSlackTestEnv(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/workbench/health")) {
        return jsonResponse({
          ok: true,
          pid: 100,
          uptimeMs: 100,
          localEnvironmentId: "env-local",
        });
      }
      if (url.includes("/api/workbench/slack/status")) {
        return jsonResponse({
          configured: true,
          teamId: "T_ACME",
          teamName: "Acme Workspace",
          userId: "U_ME",
          userName: "alice",
          maskedToken: "xoxp-****-1234",
          personas: {
            muse: {
              channelId: "D_MUSE",
              channelName: "Muse",
              channelType: "im",
              botUserId: "U_MUSE",
              botDisplayName: "Muse",
              autoMentionInChannel: true,
            },
            dot: {
              channelId: null,
              channelName: null,
              channelType: null,
              botUserId: null,
              botDisplayName: null,
              autoMentionInChannel: true,
            },
          },
        });
      }
      if (url.includes("/api/workbench/slack/conversations")) {
        return jsonResponse({
          conversations: [
            {
              id: "D_MUSE",
              name: "Muse",
              displayName: "Muse",
              type: "im",
              isPrivate: true,
              isMember: true,
              userId: "U_MUSE",
              isBot: true,
              topic: null,
              unreadCount: 0,
              lastReadTs: null,
              latestTs: "1797394023.382619",
            },
          ],
          users: [
            {
              id: "U_ME",
              name: "alice",
              displayName: "Alice",
              realName: "Alice",
              isBot: false,
            },
          ],
        });
      }
      if (url.includes("/api/workbench/slack/summary")) {
        return jsonResponse({
          configured: true,
          hasAnyUnread: false,
          muse: { channelId: "D_MUSE", hasUnread: false, latestTs: null, lastReadTs: null },
          dot: { channelId: null, hasUnread: false, latestTs: null, lastReadTs: null },
        });
      }
      if (url.includes("/api/workbench/slack/messages")) {
        return jsonResponse({
          channelId: "D_MUSE",
          channelName: "Muse",
          messages: [...channelMessages],
          hasMore: false,
          nextCursor: null,
        });
      }
      if (url.includes("/api/workbench/slack/mark-read")) {
        return jsonResponse({ ok: true });
      }
      if (url.includes("/api/workbench/slack/send") && init?.method === "POST") {
        const body = JSON.parse(String(init.body ?? "{}")) as { text: string; channelId: string };
        sendAttempt += 1;
        if (sendAttempt === 1) {
          return await new Promise<Response>((resolve) => {
            resolveFirstSend = resolve;
          });
        }
        if (shouldFailNextSend) {
          shouldFailNextSend = false;
          return jsonResponse(
            {
              error: {
                code: "slack_browser_bridge_offline",
                message: "Chrome OpenCLI 扩展未连接",
              },
            },
            503,
          );
        }
        const created = {
          ts: `179739500${sendAttempt}.000100`,
          threadTs: null,
          channelId: body.channelId,
          userId: "U_ME",
          botId: null,
          senderName: "Alice",
          senderAvatarUrl: null,
          isBot: false,
          isMine: true,
          text: body.text,
          rawText: body.text,
          createdAtMs: 1_797_395_000_000 + sendAttempt * 1000,
          replyCount: 0,
          replyUsersCount: 0,
          latestReplyTs: null,
          editedTs: null,
          files: [],
        };
        channelMessages.push(created);
        return jsonResponse({
          ok: true,
          channelId: body.channelId,
          ts: created.ts,
          threadTs: null,
          message: created,
        });
      }
      return jsonResponse({ error: { code: "not_found", message: url } }, 404);
    });

    await using _screen = await render(
      <ToastProvider>
        <SharedTooltipProvider>
          <SidebarProvider>
            <div className="flex h-dvh w-full">
              <div className="flex-1 p-4">
                <SidebarMenu className="flex-row">
                  <SidebarWorkbenchLauncher environmentId="env-local" />
                </SidebarMenu>
              </div>
              <SlackCompanionDock environmentId={LOCAL_ENV_ID} />
            </div>
          </SidebarProvider>
        </SharedTooltipProvider>
      </ToastProvider>,
      { router: "/" },
    );

    await userEvent.click(
      document.querySelector<HTMLButtonElement>("button[data-slack-companion-trigger]")!,
    );
    await expect.element(page.getByText("HyperFrames")).toBeVisible();

    // 1. Verify rich text rendering: clickable markdown link (no raw brackets), paragraphs, lists, styles
    const msgRow = document.querySelector<HTMLElement>(
      '[data-slack-message-ts="1797394023.382619"]',
    )!;
    const linkEl = msgRow.querySelector<HTMLAnchorElement>(
      'a[href="https://github.com/heygen-com/hyperframes"]',
    );
    expect(linkEl).not.toBeNull();
    expect(linkEl?.textContent).toBe("HyperFrames");
    expect(msgRow.textContent).not.toContain("[HyperFrames](");
    expect(msgRow.querySelectorAll("[data-slack-paragraph]").length).toBe(2);
    expect(msgRow.querySelectorAll('[data-slack-list="ordered"] li').length).toBe(2);
    expect(msgRow.querySelectorAll('[data-slack-list="bullet"] li').length).toBe(2);
    expect(msgRow.querySelector("strong")?.textContent).toBe("HeyGen");
    expect(msgRow.querySelector("em")?.textContent).toBe("斜体");
    expect(msgRow.querySelector("del")?.textContent).toBe("旧方案");
    expect(msgRow.querySelector("code")?.textContent).toBe("pnpm build");
    expect(msgRow.querySelector("hr")).not.toBeNull();

    // 2. Optimistic sending: pressing Enter clears composer and shows "sending" immediately before HTTP resolves
    const composer = document.querySelector<HTMLTextAreaElement>(
      "textarea[data-slack-composer-input]",
    )!;
    await userEvent.type(composer, "先发一条乐观消息{Enter}");
    expect(composer.value).toBe("");
    const pendingSendingRow = document.querySelector<HTMLElement>(
      '[data-slack-pending-status="sending"]',
    );
    expect(pendingSendingRow).not.toBeNull();
    expect(pendingSendingRow?.textContent).toContain("先发一条乐观消息");
    expect(pendingSendingRow?.textContent).toContain("发送中");
    expect(composer.disabled).toBe(false);

    // Resolving send swaps optimistic row cleanly for confirmed server message
    const confirmedMsg = {
      ts: "1797395001.000100",
      threadTs: null,
      channelId: "D_MUSE",
      userId: "U_ME",
      botId: null,
      senderName: "Alice",
      senderAvatarUrl: null,
      isBot: false,
      isMine: true,
      text: "先发一条乐观消息",
      rawText: "先发一条乐观消息",
      createdAtMs: 1_797_395_001_000,
      replyCount: 0,
      replyUsersCount: 0,
      latestReplyTs: null,
      editedTs: null,
      files: [],
    };
    channelMessages.push(confirmedMsg);
    resolveFirstSend!(
      jsonResponse({
        ok: true,
        channelId: "D_MUSE",
        ts: confirmedMsg.ts,
        threadTs: null,
        message: confirmedMsg,
      }),
    );

    await vi.waitFor(() => {
      expect(document.querySelector('[data-slack-pending-status="sending"]')).toBeNull();
      expect(document.querySelector('[data-slack-message-ts="1797395001.000100"]')).not.toBeNull();
    });

    // 3. Failed send shows inline Retry + Restore to composer actions
    shouldFailNextSend = true;
    await userEvent.type(composer, "会失败后重试的消息{Enter}");
    await vi.waitFor(() => {
      const failedRow = document.querySelector<HTMLElement>('[data-slack-pending-status="failed"]');
      expect(failedRow).not.toBeNull();
      expect(failedRow?.textContent).toContain("Chrome OpenCLI 扩展未连接");
    });

    // Click Retry -> succeeds and replaces failed row with real message
    await userEvent.click(
      document.querySelector<HTMLButtonElement>("button[data-slack-retry-message]")!,
    );
    await vi.waitFor(() => {
      expect(document.querySelector('[data-slack-pending-status="failed"]')).toBeNull();
      expect(document.querySelector('[data-slack-message-ts="1797395003.000100"]')).not.toBeNull();
    });

    // 4. Another failed send -> click "放回输入框" restores text into composer and removes failed row
    shouldFailNextSend = true;
    await userEvent.type(composer, "放回草稿重试{Enter}");
    await vi.waitFor(() => {
      expect(document.querySelector('[data-slack-pending-status="failed"]')).not.toBeNull();
    });
    await userEvent.click(
      document.querySelector<HTMLButtonElement>("button[data-slack-restore-draft]")!,
    );
    expect(document.querySelector('[data-slack-pending-status="failed"]')).toBeNull();
    expect(composer.value).toBe("放回草稿重试");
  });
});
