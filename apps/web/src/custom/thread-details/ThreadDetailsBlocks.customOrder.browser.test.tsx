import "~/index.css";

import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import type { ReactNode } from "react";

import { render } from "../../../test/render";
import { ThreadDetailsBlocks } from "../../components/chat/ThreadDetailsBlocks";
import { ThreadDetailsItemsMenuItems } from "../../components/chat/ThreadDetailsItemsMenu";
import {
  RESET_THREAD_DETAILS_ITEMS,
  resolveThreadDetailsOrder,
  resolveThreadDetailsVisibility,
  type ThreadDetailsBlockId,
} from "../../components/chat/threadDetailsItems";
import { Menu, MenuPopup, MenuTrigger } from "../../components/ui/menu";
import { updateClientSettings, useClientSettings } from "../../hooks/useSettings";

function setupThreadDetailsSettings(): Disposable {
  updateClientSettings(RESET_THREAD_DETAILS_ITEMS);
  return {
    [Symbol.dispose]() {
      updateClientSettings(RESET_THREAD_DETAILS_ITEMS);
    },
  };
}

const box = (text: string) => (
  <div data-testid={`block-${text}`} style={{ height: 48, display: "flex", alignItems: "center" }}>
    {text}
  </div>
);

function Harness(props: { readonly hideRepositories?: boolean; readonly hideAll?: boolean }) {
  const order = useClientSettings(resolveThreadDetailsOrder);
  const visibility = useClientSettings(resolveThreadDetailsVisibility);

  const blocks: Record<ThreadDetailsBlockId, ReactNode> = {
    environment: !props.hideAll && visibility.environment ? box("Environment") : null,
    openIn: null,
    scripts: null,
    branch: null,
    git: null,
    repositories:
      !props.hideAll && !props.hideRepositories && visibility.gitActions
        ? box("Repositories")
        : null,
    "custom:pinnedPages":
      !props.hideAll && visibility["custom:pinnedPages"] ? box("常驻知识页内容") : null,
    "custom:rulebooks":
      !props.hideAll && visibility["custom:rulebooks"] ? box("生效规范内容") : null,
    "custom:mcpTools": !props.hideAll && visibility["custom:mcpTools"] ? box("MCP 工具内容") : null,
    servers: null,
    automations: null,
    relationships: !props.hideAll && visibility.lineage ? box("Lineage内容") : null,
    sideChats: !props.hideAll && visibility.sideChats ? box("SideChats内容") : null,
    tasks: null,
    usage: null,
    context: null,
    machineLoad: null,
  };

  return (
    <div className="w-[300px] p-3">
      <Menu>
        <MenuTrigger render={<button type="button">Open menu</button>} />
        <MenuPopup>
          <ThreadDetailsItemsMenuItems />
        </MenuPopup>
      </Menu>
      <div className="group/details-items mt-2 rounded-xl border border-border">
        <ThreadDetailsBlocks order={order} blocks={blocks} density="full" />
        <div
          data-testid="empty-fallback"
          className="p-2 group-has-[[data-thread-details-block]:not(:empty)]/details-items:hidden"
        >
          Choose what to show
        </div>
      </div>
    </div>
  );
}

function visibleBlockIds(): string[] {
  return [...document.querySelectorAll<HTMLElement>("[data-thread-details-block-id]")]
    .filter((el) => el.getClientRects().length > 0)
    .map((el) => el.dataset.threadDetailsBlockId!);
}

async function pointerDrag(source: Element, target: Element) {
  const from = source.getBoundingClientRect();
  const to = target.getBoundingClientRect();
  const startX = from.left + from.width / 2;
  const startY = from.top + from.height / 2;
  const endX = to.left + to.width / 2;
  const endY = to.top + to.height / 2;

  source.dispatchEvent(
    new PointerEvent("pointerdown", {
      bubbles: true,
      cancelable: true,
      pointerId: 1,
      button: 0,
      buttons: 1,
      isPrimary: true,
      clientX: startX,
      clientY: startY,
    }),
  );
  // Exceed PointerSensor's 4px activation distance, await drag activation, then move onto target.
  const activationY = startY + (endY >= startY ? 8 : -8);
  document.dispatchEvent(
    new PointerEvent("pointermove", {
      bubbles: true,
      cancelable: true,
      pointerId: 1,
      buttons: 1,
      isPrimary: true,
      clientX: startX,
      clientY: activationY,
    }),
  );
  await vi.waitFor(() => expect(source.getAttribute("data-dragging")).toBe("true"));
  document.dispatchEvent(
    new PointerEvent("pointermove", {
      bubbles: true,
      cancelable: true,
      pointerId: 1,
      buttons: 1,
      isPrimary: true,
      clientX: endX,
      clientY: endY,
    }),
  );
  await vi.waitFor(() =>
    expect(document.querySelector("[data-thread-details-drop-line]")).not.toBeNull(),
  );
  document.dispatchEvent(
    new PointerEvent("pointerup", {
      bubbles: true,
      cancelable: true,
      pointerId: 1,
      button: 0,
      buttons: 0,
      isPrimary: true,
      clientX: endX,
      clientY: endY,
    }),
  );
}

describe("ThreadDetailsBlocks custom and split draggable blocks", () => {
  it("renders custom:pinnedPages, custom:mcpTools, relationships, and sideChats in default order and keeps custom blocks when repositories is hidden", async () => {
    using _reset = setupThreadDetailsSettings();
    await using screen = await render(<Harness />);
    expect(visibleBlockIds()).toEqual([
      "environment",
      "repositories",
      "custom:pinnedPages",
      "custom:rulebooks",
      "custom:mcpTools",
      "relationships",
      "sideChats",
    ]);

    await screen.rerender(<Harness hideRepositories />);
    expect(visibleBlockIds()).toEqual([
      "environment",
      "custom:pinnedPages",
      "custom:rulebooks",
      "custom:mcpTools",
      "relationships",
      "sideChats",
    ]);
  });

  it("reorders custom:pinnedPages, custom:mcpTools, relationships, and sideChats independently via keyboard (Space/Arrow/Escape) and pointer drag", async () => {
    using _reset = setupThreadDetailsSettings();
    await using _screen = await render(<Harness />);

    // Keyboard drag: pick up 工具 with Space, move up above 生效规范, drop with Space.
    const mcpGrip = page.getByRole("button", { name: "Move 工具" });
    (mcpGrip.element() as HTMLElement).focus();
    await userEvent.keyboard(" ");
    await userEvent.keyboard("{ArrowUp}");
    await userEvent.keyboard(" ");

    await expect
      .poll(() => visibleBlockIds())
      .toEqual([
        "environment",
        "repositories",
        "custom:pinnedPages",
        "custom:mcpTools",
        "custom:rulebooks",
        "relationships",
        "sideChats",
      ]);

    // Keyboard Escape cancels drag without changing order.
    const sideChatsGrip = page.getByRole("button", { name: "Move Side chats" });
    (sideChatsGrip.element() as HTMLElement).focus();
    await userEvent.keyboard(" ");
    await userEvent.keyboard("{ArrowUp}");
    await userEvent.keyboard("{Escape}");

    await expect
      .poll(() => visibleBlockIds())
      .toEqual([
        "environment",
        "repositories",
        "custom:pinnedPages",
        "custom:mcpTools",
        "custom:rulebooks",
        "relationships",
        "sideChats",
      ]);

    // Pointer drag: drag Side chats up onto Lineage (relationships) so Side chats precedes Lineage.
    const lineageBlock = document.querySelector('[data-thread-details-block-id="relationships"]')!;
    await pointerDrag(sideChatsGrip.element(), lineageBlock);

    await expect
      .poll(() => visibleBlockIds())
      .toEqual([
        "environment",
        "repositories",
        "custom:pinnedPages",
        "custom:mcpTools",
        "custom:rulebooks",
        "sideChats",
        "relationships",
      ]);

    // Pointer drag: drag 常驻知识页 below Lineage independently.
    const pinnedGrip = page.getByRole("button", { name: "Move 常驻知识页" });
    const lineageAfter = document.querySelector('[data-thread-details-block-id="relationships"]')!;
    await pointerDrag(pinnedGrip.element(), lineageAfter);

    await expect
      .poll(() => visibleBlockIds())
      .toEqual([
        "environment",
        "repositories",
        "custom:mcpTools",
        "custom:rulebooks",
        "sideChats",
        "relationships",
        "custom:pinnedPages",
      ]);

    // Reset to default via menu restores default order.
    await page.getByRole("button", { name: "Open menu" }).click();
    await expect.element(page.getByRole("menuitemcheckbox", { name: "常驻知识页" })).toBeVisible();
    await expect.element(page.getByRole("menuitemcheckbox", { name: "生效规范" })).toBeVisible();
    await expect.element(page.getByRole("menuitemcheckbox", { name: "工具" })).toBeVisible();
    await page.getByRole("menuitem", { name: "Reset to default" }).click();

    await expect
      .poll(() => visibleBlockIds())
      .toEqual([
        "environment",
        "repositories",
        "custom:pinnedPages",
        "custom:rulebooks",
        "custom:mcpTools",
        "relationships",
        "sideChats",
      ]);
  });

  it("shows empty-card fallback when all items including custom blocks are hidden", async () => {
    using _reset = setupThreadDetailsSettings();
    await using screen = await render(<Harness />);
    await expect.element(page.getByTestId("empty-fallback")).not.toBeVisible();

    await screen.rerender(<Harness hideAll />);
    await expect.element(page.getByTestId("empty-fallback")).toBeVisible();
  });
});
