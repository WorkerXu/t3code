import "~/index.css";

import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const saved = vi.hoisted(() => ({ order: [] as unknown }));
vi.mock(import("../../hooks/useSettings"), async (importOriginal) => ({
  ...(await importOriginal()),
  updateClientSettings: (async (patch: { threadDetailsOrder: unknown }) => {
    saved.order = patch.threadDetailsOrder;
  }) as never,
}));

import { render } from "../../../test/render";
import { ThreadDetailsBlocks } from "./ThreadDetailsBlocks";

const row = (name: string) => <div style={{ height: 40 }}>{name}</div>;
const blocks = { environment: row("Environment"), scripts: row("Scripts") };
const card = (open: boolean, order = ["environment", "openIn", "scripts"]) => (
  <ThreadDetailsBlocks
    order={order as never}
    density="full"
    blocks={{ ...blocks, openIn: open && row("Open") } as never}
  />
);
const lineOn = () =>
  document.querySelector<HTMLElement>("[data-thread-details-drop-line]")?.parentElement?.dataset
    .threadDetailsBlockId;

it("marks the drop past a block that empties mid-drag, and keeps the section mounted", async () => {
  await using screen = await render(card(true));
  const scripts = page.getByText("Scripts").element();
  page.getByRole("button", { name: "Move Environment and worktree" }).element().focus();
  await userEvent.keyboard(" ");
  await screen.rerender(card(false));
  await userEvent.keyboard("{ArrowDown}");
  await expect.poll(lineOn).toBe("scripts");
  await userEvent.keyboard("{ArrowLeft}");
  expect(lineOn()).toBe("scripts");
  await userEvent.keyboard(" ");
  expect(saved.order).toEqual(["openIn", "scripts", "environment"]);
  await screen.rerender(card(false, ["scripts", "environment", "openIn"]));
  expect(scripts.isConnected).toBe(true);
});

it("renders afterBlock immediately after its anchored block run and falls back after workspace when absent", async () => {
  const order = ["environment", "repositories", "relationships"] as const;
  const pinnedSlot = <div data-thread-pinned-pages-section="true">Pinned</div>;
  await using screen = await render(
    <ThreadDetailsBlocks
      order={order}
      density="full"
      blocks={
        {
          environment: row("Environment"),
          repositories: row("Repositories"),
          relationships: row("Relationships"),
        } as never
      }
      afterBlock={{ afterBlockId: "repositories", content: pinnedSlot }}
    />,
  );

  const repoEl = page.getByText("Repositories").element();
  const pinnedEl = page.getByText("Pinned").element();
  const relEl = page.getByText("Relationships").element();
  expect(Boolean(repoEl.compareDocumentPosition(pinnedEl) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(
    true,
  );
  expect(Boolean(pinnedEl.compareDocumentPosition(relEl) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(
    true,
  );

  await screen.rerender(
    <ThreadDetailsBlocks
      order={order}
      density="full"
      blocks={
        {
          environment: row("Environment"),
          repositories: null,
          relationships: row("Relationships"),
        } as never
      }
      afterBlock={{ afterBlockId: "repositories", content: pinnedSlot }}
    />,
  );
  const envEl = page.getByText("Environment").element();
  const pinnedFallback = page.getByText("Pinned").element();
  const relFallback = page.getByText("Relationships").element();
  expect(
    Boolean(envEl.compareDocumentPosition(pinnedFallback) & Node.DOCUMENT_POSITION_FOLLOWING),
  ).toBe(true);
  expect(
    Boolean(pinnedFallback.compareDocumentPosition(relFallback) & Node.DOCUMENT_POSITION_FOLLOWING),
  ).toBe(true);
});
