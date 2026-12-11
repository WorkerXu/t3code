import { StrictMode } from "react";
import { EnvironmentId, ThreadId, type ScopedThreadRef } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { act, render } from "../../../test/render";
import { useRightPanelStore } from "../../rightPanelStore";
import { PopoverCreateHandle } from "../ui/popover";
import { ChatCanvasContext } from "./ChatCanvasContext";
import { resolveChatCanvasLayout } from "./chatCanvasLayout";
import { ThreadDetailsCard } from "./ThreadDetailsCard";

vi.mock(import("~/state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: () => ({ data: null, error: null }) as never,
}));
const threadB: ScopedThreadRef = {
  environmentId: EnvironmentId.make("environment"),
  threadId: ThreadId.make("thread-b"),
};
const container = { width: 1200, height: 800 };
const placement = { x: 908, y: 0, right: 12, width: 280, height: 400 } as const;

function setup() {
  useRightPanelStore.setState({ threadPanelVisibilityByThreadKey: {} });
  const anchor = document.createElement("div");
  document.body.append(anchor);
  return {
    anchor: { current: anchor },
    handle: PopoverCreateHandle(),
    [Symbol.dispose]: () => anchor.remove(),
  };
}

function Card({
  threadRef,
  inline,
  fixture,
  rows = 1,
  automationRows = 0,
  serverOverflowRows = 0,
  issueListRows = 0,
}: {
  threadRef: ScopedThreadRef;
  inline: boolean;
  fixture: ReturnType<typeof setup>;
  /** Rows of 100px shown at full density. Compact always takes 50px. */
  rows?: number;
  /** Rows of 100px in an automations list shown at full density. */
  automationRows?: number;
  /** Rows of 100px that expanded server lists add, which density ignores. */
  serverOverflowRows?: number;
  /** Rows of 100px that expanded linked issues add, which density ignores. */
  issueListRows?: number;
}) {
  return (
    // The web root renders in StrictMode, which re-runs ref callbacks on every mount.
    <StrictMode>
      <ChatCanvasContext
        value={{
          container,
          lane: { padding: 48, minChatWidth: 640 },
          layout: resolveChatCanvasLayout({ container, preview: null }),
          previewKey: null,
          measureDetailsCard: () => {},
          detailsCardTopInset: 0,
          preferredDetailsCard: placement,
          detailsCardPlacement: inline ? placement : null,
        }}
      >
        <ThreadDetailsCard
          threadRef={threadRef}
          anchor={fixture.anchor}
          handle={fixture.handle}
          contentKey={String(rows)}
        >
          {(density) => (
            <>
              <p style={{ height: density === "full" ? rows * 100 : 50 }}>
                Details for {threadRef.threadId}
              </p>
              <button type="button" aria-roledescription="sortable" aria-pressed="false">
                Grip
              </button>
              {density === "full" && automationRows > 0 ? (
                <section data-thread-automations-panel style={{ height: automationRows * 100 }} />
              ) : null}
              {density === "full" && serverOverflowRows > 0 ? (
                <div
                  data-thread-details-server-overflow
                  style={{ height: serverOverflowRows * 100 }}
                />
              ) : null}
              {issueListRows > 0 ? (
                <div data-thread-details-issue-list style={{ height: issueListRows * 100 }} />
              ) : null}
            </>
          )}
        </ThreadDetailsCard>
      </ChatCanvasContext>
    </StrictMode>
  );
}

it("reopens after a normal close", async () => {
  using fixture = setup();
  await using _screen = await render(<Card threadRef={threadB} inline={false} fixture={fixture} />);
  const setOpen = (open: boolean) =>
    act(() => useRightPanelStore.getState().setThreadPanelOpen(threadB, "popover", open));
  await setOpen(true);
  await expect.element(page.getByText("Details for thread-b")).toBeVisible();
  await setOpen(false);
  await expect.element(page.getByText("Details for thread-b")).not.toBeInTheDocument();
  await setOpen(true);
  await expect.element(page.getByText("Details for thread-b")).toBeVisible();
});

it("keeps repositories visible when expanding a visible repository body or showing custom blocks", async () => {
  using fixture = setup();
  const threadRepo: ScopedThreadRef = {
    environmentId: EnvironmentId.make("environment"),
    threadId: ThreadId.make("thread-repo-expand"),
  };

  function RepoExpandCard({ expanded }: { readonly expanded: boolean }) {
    return (
      <StrictMode>
        <ChatCanvasContext
          value={{
            container,
            lane: { padding: 48, minChatWidth: 640 },
            layout: resolveChatCanvasLayout({ container, preview: null }),
            previewKey: null,
            measureDetailsCard: () => {},
            detailsCardTopInset: 0,
            preferredDetailsCard: placement,
            detailsCardPlacement: placement,
          }}
        >
          <ThreadDetailsCard
            threadRef={threadRepo}
            anchor={fixture.anchor}
            handle={fixture.handle}
            contentKey="repo-expand"
          >
            {(density) => (
              <>
                <div style={{ height: density === "full" ? 450 : 350 }}>Core rows</div>
                {density !== "essential" ? (
                  <div data-testid="repositories-block">
                    <div role="group" aria-label="Repository colab">
                      <div style={{ height: 32 }}>colab</div>
                      {expanded ? (
                        <div data-thread-details-repository-body style={{ height: 120 }}>
                          Expanded colab actions
                        </div>
                      ) : null}
                    </div>
                  </div>
                ) : null}
                <div data-thread-details-block-id="custom:pinnedPages" style={{ height: 80 }}>
                  <div data-thread-details-pinned-list="true" style={{ height: 40 }} />
                </div>
                <div data-thread-details-block-id="custom:mcpTools" style={{ height: 80 }} />
              </>
            )}
          </ThreadDetailsCard>
        </ChatCanvasContext>
      </StrictMode>
    );
  }

  await using screen = await render(<RepoExpandCard expanded={false} />);
  await expect.element(page.getByTestId("repositories-block")).toBeVisible();

  await screen.rerender(<RepoExpandCard expanded={true} />);
  await expect.element(page.getByTestId("repositories-block")).toBeVisible();
  await expect.element(page.getByText("Expanded colab actions")).toBeVisible();
});

it("stays at full density when multi-repo, telemetry, server, and task blocks exceed card height", async () => {
  using fixture = setup();
  const threadTallOptional: ScopedThreadRef = {
    environmentId: EnvironmentId.make("environment"),
    threadId: ThreadId.make("thread-tall-optional"),
  };

  await using _screen = await render(
    <StrictMode>
      <ChatCanvasContext
        value={{
          container,
          lane: { padding: 48, minChatWidth: 640 },
          layout: resolveChatCanvasLayout({ container, preview: null }),
          previewKey: null,
          measureDetailsCard: () => {},
          detailsCardTopInset: 0,
          preferredDetailsCard: placement,
          detailsCardPlacement: placement,
        }}
      >
        <ThreadDetailsCard
          threadRef={threadTallOptional}
          anchor={fixture.anchor}
          handle={fixture.handle}
          contentKey="tall-optional"
        >
          {(density) => (
            <>
              <div style={{ height: 220 }}>Core workspace rows</div>
              <div data-thread-details-block-id="repositories" style={{ height: 220 }}>
                Multi-repo list
              </div>
              <div data-thread-details-block-id="custom:pinnedPages" style={{ height: 100 }} />
              <div data-thread-details-block-id="custom:mcpTools" style={{ height: 240 }} />
              <div data-thread-details-block-id="servers" style={{ height: 140 }} />
              <div data-thread-details-block-id="tasks" style={{ height: 80 }} />
              <div data-thread-details-block-id="context" style={{ height: 48 }} />
              <div data-thread-details-block-id="machineLoad" style={{ height: 96 }} />
              <div data-thread-details-block-id="usage" style={{ height: 120 }} />
              {density === "full" ? (
                <>
                  <div data-thread-details-block-id="relationships" style={{ height: 120 }}>
                    Lineage agents
                  </div>
                  <div data-thread-details-block-id="sideChats" style={{ height: 120 }}>
                    Side chats list
                  </div>
                </>
              ) : null}
            </>
          )}
        </ThreadDetailsCard>
      </ChatCanvasContext>
    </StrictMode>,
  );

  await expect.element(page.getByText("Lineage agents")).toBeVisible();
  await expect.element(page.getByText("Side chats list")).toBeVisible();
  expect(
    document.querySelector('[data-thread-details-panel="inline"]')?.getAttribute("data-density"),
  ).toBe("full");
});
