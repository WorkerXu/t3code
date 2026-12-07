import "~/index.css";

import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { ThreadDetailsBlocks } from "../../components/chat/ThreadDetailsBlocks";

const row = (name: string) => <div style={{ height: 40 }}>{name}</div>;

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
