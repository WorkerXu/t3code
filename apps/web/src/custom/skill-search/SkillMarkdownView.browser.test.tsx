import "~/index.css";

import { describe, expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { SkillMarkdownView } from "./SkillMarkdownView";

describe("SkillMarkdownView GFM table rendering", () => {
  it("renders standard GFM pipe tables with alignments, escaped pipes, and inline formatting", async () => {
    const markdown = [
      "# Tool Matrix",
      "",
      "| Tool | Alignment | Notes |",
      "|:---|:---:|---:|",
      "| `hindsight_recall` | **center** | Supports `a \\| b` and [docs](https://example.com) |",
      "| *search* | plain | 42 |",
      "",
      "After table paragraph.",
    ].join("\n");

    await using screen = await render(
      <div className="w-[320px]">
        <SkillMarkdownView markdown={markdown} />
      </div>,
    );

    const table = screen.container.querySelector("table");
    expect(table).not.toBeNull();
    expect(table?.parentElement?.className).toContain("overflow-x-auto");

    const headers = [...screen.container.querySelectorAll("thead th")];
    expect(headers.map((th) => th.textContent?.trim())).toEqual(["Tool", "Alignment", "Notes"]);
    expect(headers[0]?.className).toContain("text-left");
    expect(headers[1]?.className).toContain("text-center");
    expect(headers[2]?.className).toContain("text-right");

    const bodyRows = [...screen.container.querySelectorAll("tbody tr")];
    expect(bodyRows).toHaveLength(2);

    const firstRowCells = [...bodyRows[0]!.querySelectorAll("td")];
    expect(firstRowCells[0]?.querySelector("code")?.textContent).toBe("hindsight_recall");
    expect(firstRowCells[1]?.querySelector("strong")?.textContent).toBe("center");
    expect(firstRowCells[1]?.className).toContain("text-center");
    expect(firstRowCells[2]?.className).toContain("text-right");
    expect(firstRowCells[2]?.querySelector("code")?.textContent).toBe("a | b");
    const link = firstRowCells[2]?.querySelector("a");
    expect(link?.getAttribute("href")).toBe("https://example.com");
    expect(link?.textContent).toBe("docs");

    const secondRowCells = [...bodyRows[1]!.querySelectorAll("td")];
    expect(secondRowCells[0]?.querySelector("em")?.textContent).toBe("search");
    expect(secondRowCells[2]?.textContent?.trim()).toBe("42");

    const paragraphs = [...screen.container.querySelectorAll("p")];
    expect(paragraphs.map((p) => p.textContent?.trim())).toEqual(["After table paragraph."]);
  });

  it("supports GFM tables without outer pipes and keeps non-table pipe text as paragraphs", async () => {
    const markdown = [
      "Key | Value",
      "--- | ---:",
      "alpha | 1",
      "beta \\| gamma | 2",
      "",
      "foo | bar without separator row",
      "still plain | paragraph text",
    ].join("\n");

    await using screen = await render(<SkillMarkdownView markdown={markdown} />);

    const tables = screen.container.querySelectorAll("table");
    expect(tables).toHaveLength(1);
    const headers = [...tables[0]!.querySelectorAll("thead th")].map((el) =>
      el.textContent?.trim(),
    );
    expect(headers).toEqual(["Key", "Value"]);

    const cells = [...tables[0]!.querySelectorAll("tbody td")].map((el) => el.textContent?.trim());
    expect(cells).toEqual(["alpha", "1", "beta | gamma", "2"]);

    const paragraphs = [...screen.container.querySelectorAll("p")];
    expect(paragraphs).toHaveLength(1);
    expect(paragraphs[0]?.textContent).toContain("foo | bar without separator row");
    expect(paragraphs[0]?.textContent).toContain("still plain | paragraph text");
  });
});
