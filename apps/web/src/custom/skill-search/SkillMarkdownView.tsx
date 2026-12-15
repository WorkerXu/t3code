import type { ReactNode } from "react";

type TableAlignment = "left" | "center" | "right" | null;

interface BlockItem {
  readonly id: string;
  readonly text: string;
}

interface Block {
  readonly id: string;
  readonly kind: "heading" | "paragraph" | "code" | "ul" | "ol" | "quote" | "hr" | "table";
  readonly level?: number;
  readonly text?: string;
  readonly language?: string;
  readonly items?: ReadonlyArray<BlockItem>;
  readonly headers?: ReadonlyArray<string>;
  readonly alignments?: ReadonlyArray<TableAlignment>;
  readonly rows?: ReadonlyArray<ReadonlyArray<string>>;
}

function parseTableRow(line: string): {
  readonly cells: string[];
  readonly pipeCount: number;
} {
  const trimmed = line.trim();
  if (!trimmed) return { cells: [], pipeCount: 0 };
  const rawCells: string[] = [];
  let current = "";
  let pipeCount = 0;
  let firstPipeAtStart = false;
  let lastPipeAtEnd = false;

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (ch === "\\" && i + 1 < trimmed.length && trimmed[i + 1] === "|") {
      current += "|";
      i += 1;
      continue;
    }
    if (ch === "|") {
      if (i === 0) firstPipeAtStart = true;
      if (i === trimmed.length - 1) lastPipeAtEnd = true;
      pipeCount += 1;
      rawCells.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  rawCells.push(current);

  if (pipeCount === 0) {
    return { cells: [], pipeCount: 0 };
  }
  const startIdx = firstPipeAtStart ? 1 : 0;
  const endIdx = Math.max(startIdx, lastPipeAtEnd ? rawCells.length - 1 : rawCells.length);
  return {
    cells: rawCells.slice(startIdx, endIdx).map((cell) => cell.trim()),
    pipeCount,
  };
}

function parseTableAlignments(line: string, expectedCols: number): TableAlignment[] | null {
  if (expectedCols <= 0) return null;
  const parsed = parseTableRow(line);
  if (parsed.pipeCount === 0 || parsed.cells.length !== expectedCols) return null;
  const alignments: TableAlignment[] = [];
  for (const cell of parsed.cells) {
    if (!/^:?-+:?$/u.test(cell)) return null;
    const startsColon = cell.startsWith(":");
    const endsColon = cell.endsWith(":");
    if (startsColon && endsColon) {
      alignments.push("center");
    } else if (endsColon) {
      alignments.push("right");
    } else if (startsColon) {
      alignments.push("left");
    } else {
      alignments.push(null);
    }
  }
  return alignments;
}

function isNonTableBlockStart(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return true;
  if (/^```/u.test(line)) return true;
  if (/^(#{1,6})\s+/u.test(line)) return true;
  if (/^([-*_])\1{2,}$/u.test(trimmed)) return true;
  if (/^>/u.test(line)) return true;
  if (/^\s*[-*+]\s+/u.test(line)) return true;
  if (/^\s*\d+[.)]\s+/u.test(line)) return true;
  return false;
}

function normalizeTableRowCells(cells: readonly string[], columnCount: number): string[] {
  const normalized: string[] = [];
  for (let col = 0; col < columnCount; col += 1) {
    normalized.push(cells[col] ?? "");
  }
  return normalized;
}

function parseInline(text: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const pattern =
    /(`[^`\n]+`|\*\*[^*\n]+\*\*|__[^_\n]+__|\[[^\]\n]+\]\((https?:\/\/[^\s)]+)\)|\*[^*\n]+\*)/gu;
  let lastIndex = 0;
  let key = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }
    const token = match[0];
    key += 1;
    if (token.startsWith("`") && token.endsWith("`")) {
      nodes.push(
        <code key={key} className="rounded bg-muted px-1 py-0.5 font-mono text-xs text-foreground">
          {token.slice(1, -1)}
        </code>,
      );
    } else if (
      (token.startsWith("**") && token.endsWith("**")) ||
      (token.startsWith("__") && token.endsWith("__"))
    ) {
      nodes.push(
        <strong key={key} className="font-semibold text-foreground">
          {token.slice(2, -2)}
        </strong>,
      );
    } else if (token.startsWith("[") && match[2]) {
      const labelEnd = token.indexOf("](");
      const label = labelEnd > 1 ? token.slice(1, labelEnd) : match[2];
      nodes.push(
        <a
          key={key}
          href={match[2]}
          target="_blank"
          rel="noreferrer"
          className="text-primary underline underline-offset-2 hover:opacity-80"
        >
          {label}
        </a>,
      );
    } else if (token.startsWith("*") && token.endsWith("*")) {
      nodes.push(<em key={key}>{token.slice(1, -1)}</em>);
    } else {
      nodes.push(token);
    }
    lastIndex = pattern.lastIndex;
  }
  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }
  return nodes;
}

function parseBlocks(markdown: string): Block[] {
  const lines = markdown.replace(/\r\n?/gu, "\n").split("\n");
  const blocks: Block[] = [];
  let blockSeq = 0;
  let itemSeq = 0;
  let paragraph: string[] = [];
  let quoteLines: string[] = [];
  let listKind: "ul" | "ol" | null = null;
  let listItems: BlockItem[] = [];
  let codeLines: string[] | null = null;
  let codeLanguage = "";

  const nextBlockId = () => {
    blockSeq += 1;
    return `b-${blockSeq}`;
  };

  const flushParagraph = () => {
    if (paragraph.length === 0) return;
    blocks.push({ id: nextBlockId(), kind: "paragraph", text: paragraph.join(" ") });
    paragraph = [];
  };
  const flushQuote = () => {
    if (quoteLines.length === 0) return;
    blocks.push({ id: nextBlockId(), kind: "quote", text: quoteLines.join("\n") });
    quoteLines = [];
  };
  const flushList = () => {
    if (listKind === null || listItems.length === 0) return;
    blocks.push({ id: nextBlockId(), kind: listKind, items: listItems });
    listKind = null;
    listItems = [];
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (codeLines !== null) {
      if (/^```/u.test(line.trim())) {
        blocks.push({
          id: nextBlockId(),
          kind: "code",
          text: codeLines.join("\n"),
          language: codeLanguage,
        });
        codeLines = null;
        codeLanguage = "";
      } else {
        codeLines.push(line);
      }
      continue;
    }

    const fence = /^```\s*(.*)$/u.exec(line);
    if (fence) {
      flushParagraph();
      flushQuote();
      flushList();
      codeLines = [];
      codeLanguage = fence[1]?.trim() ?? "";
      continue;
    }

    if (!line.trim()) {
      flushParagraph();
      flushQuote();
      flushList();
      continue;
    }

    const heading = /^(#{1,4})\s+(.+)$/u.exec(line);
    if (heading?.[1] && heading[2]) {
      flushParagraph();
      flushQuote();
      flushList();
      blocks.push({
        id: nextBlockId(),
        kind: "heading",
        level: Math.min(4, heading[1].length),
        text: heading[2].trim(),
      });
      continue;
    }

    if (/^([-*_])\1{2,}$/u.test(line.trim())) {
      flushParagraph();
      flushQuote();
      flushList();
      blocks.push({ id: nextBlockId(), kind: "hr" });
      continue;
    }

    const quote = /^>\s?(.*)$/u.exec(line);
    if (quote) {
      flushParagraph();
      flushList();
      quoteLines.push(quote[1] ?? "");
      continue;
    }

    const bullet = /^\s*[-*+]\s+(.+)$/u.exec(line);
    if (bullet?.[1]) {
      flushParagraph();
      flushQuote();
      if (listKind !== "ul") {
        flushList();
        listKind = "ul";
      }
      itemSeq += 1;
      listItems.push({ id: `li-${itemSeq}`, text: bullet[1] });
      continue;
    }

    const ordered = /^\s*\d+[.)]\s+(.+)$/u.exec(line);
    if (ordered?.[1]) {
      flushParagraph();
      flushQuote();
      if (listKind !== "ol") {
        flushList();
        listKind = "ol";
      }
      itemSeq += 1;
      listItems.push({ id: `li-${itemSeq}`, text: ordered[1] });
      continue;
    }

    if (i + 1 < lines.length) {
      const headerRow = parseTableRow(line);
      if (headerRow.pipeCount > 0 && headerRow.cells.length > 0) {
        const alignments = parseTableAlignments(lines[i + 1]!, headerRow.cells.length);
        if (alignments !== null) {
          flushParagraph();
          flushQuote();
          flushList();
          const rows: string[][] = [];
          i += 1;
          while (i + 1 < lines.length) {
            const candidateLine = lines[i + 1]!;
            if (isNonTableBlockStart(candidateLine)) break;
            const parsedRow = parseTableRow(candidateLine);
            if (parsedRow.pipeCount === 0) break;
            rows.push(normalizeTableRowCells(parsedRow.cells, headerRow.cells.length));
            i += 1;
          }
          blocks.push({
            id: nextBlockId(),
            kind: "table",
            headers: headerRow.cells,
            alignments,
            rows,
          });
          continue;
        }
      }
    }

    flushQuote();
    flushList();
    paragraph.push(line.trim());
  }

  if (codeLines !== null) {
    blocks.push({
      id: nextBlockId(),
      kind: "code",
      text: codeLines.join("\n"),
      language: codeLanguage,
    });
  }
  flushParagraph();
  flushQuote();
  flushList();
  return blocks;
}

export function SkillMarkdownView(props: { readonly markdown: string }) {
  const blocks = parseBlocks(props.markdown);
  return (
    <div className="space-y-3 text-sm leading-relaxed text-foreground">
      {blocks.map((block) => {
        if (block.kind === "heading") {
          const text = parseInline(block.text ?? "");
          if (block.level === 1) {
            return (
              <h1
                key={block.id}
                className="pt-1 text-base font-semibold tracking-tight text-foreground"
              >
                {text}
              </h1>
            );
          }
          if (block.level === 2) {
            return (
              <h2 key={block.id} className="pt-1 text-sm font-semibold text-foreground">
                {text}
              </h2>
            );
          }
          return (
            <h3 key={block.id} className="pt-0.5 text-sm font-medium text-foreground">
              {text}
            </h3>
          );
        }
        if (block.kind === "paragraph") {
          return (
            <p key={block.id} className="text-sm leading-6 text-foreground/90">
              {parseInline(block.text ?? "")}
            </p>
          );
        }
        if (block.kind === "code") {
          return (
            <pre
              key={block.id}
              className="overflow-x-auto rounded-lg border border-border bg-muted/60 p-3 font-mono text-xs leading-5 text-foreground"
            >
              <code>{block.text}</code>
            </pre>
          );
        }
        if (block.kind === "ul") {
          return (
            <ul
              key={block.id}
              className="list-disc space-y-1 pl-5 text-sm leading-6 text-foreground/90"
            >
              {(block.items ?? []).map((item) => (
                <li key={item.id}>{parseInline(item.text)}</li>
              ))}
            </ul>
          );
        }
        if (block.kind === "ol") {
          return (
            <ol
              key={block.id}
              className="list-decimal space-y-1 pl-5 text-sm leading-6 text-foreground/90"
            >
              {(block.items ?? []).map((item) => (
                <li key={item.id}>{parseInline(item.text)}</li>
              ))}
            </ol>
          );
        }
        if (block.kind === "quote") {
          return (
            <blockquote
              key={block.id}
              className="border-l-2 border-border pl-3 text-sm text-muted-foreground"
            >
              {parseInline(block.text ?? "")}
            </blockquote>
          );
        }
        if (block.kind === "table") {
          const headers = block.headers ?? [];
          const alignments = block.alignments ?? [];
          const rows = block.rows ?? [];
          const alignClass = (alignment: TableAlignment | undefined): string => {
            if (alignment === "center") return "text-center";
            if (alignment === "right") return "text-right";
            return "text-left";
          };
          return (
            <div
              key={block.id}
              className="max-w-full overflow-x-auto rounded-lg border border-border"
            >
              <table className="w-full border-collapse text-xs leading-5">
                <thead className="bg-muted/50">
                  <tr className="border-b border-border">
                    {headers.map((header, colIdx) => (
                      <th
                        key={`${block.id}-h-${String(colIdx)}`}
                        className={`border-r border-border/70 px-2.5 py-1.5 font-semibold text-foreground last:border-r-0 ${alignClass(alignments[colIdx])}`}
                      >
                        {parseInline(header)}
                      </th>
                    ))}
                  </tr>
                </thead>
                {rows.length > 0 ? (
                  <tbody>
                    {rows.map((row, rowIdx) => (
                      <tr
                        key={`${block.id}-r-${String(rowIdx)}`}
                        className="border-b border-border/70 last:border-b-0 odd:bg-background even:bg-muted/20"
                      >
                        {headers.map((_, colIdx) => (
                          <td
                            key={`${block.id}-r-${String(rowIdx)}-c-${String(colIdx)}`}
                            className={`border-r border-border/60 px-2.5 py-1.5 align-top text-foreground/90 last:border-r-0 ${alignClass(alignments[colIdx])}`}
                          >
                            {parseInline(row[colIdx] ?? "")}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                ) : null}
              </table>
            </div>
          );
        }
        return <hr key={block.id} className="border-border" />;
      })}
    </div>
  );
}
