function escapeHtml(text: string): string {
  return text
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;");
}

function renderInlineMarkdownToHtml(raw: string): string {
  const escaped = escapeHtml(raw);
  const pattern =
    /(`[^`\n]+`|\*\*[^*\n]+\*\*|__[^_\n]+__|\[[^\]\n]+\]\((https?:\/\/[^\s)]+)\)|\*[^*\n]+\*)/gu;
  return escaped.replace(pattern, (token, _full, url: string | undefined) => {
    if (token.startsWith("`") && token.endsWith("`")) {
      return `<code>${token.slice(1, -1)}</code>`;
    }
    if (
      (token.startsWith("**") && token.endsWith("**")) ||
      (token.startsWith("__") && token.endsWith("__"))
    ) {
      return `<strong>${token.slice(2, -2)}</strong>`;
    }
    if (token.startsWith("[") && url) {
      const labelEnd = token.indexOf("](");
      const label = labelEnd > 1 ? token.slice(1, labelEnd) : url;
      return `<a href="${url}">${label}</a>`;
    }
    if (token.startsWith("*") && token.endsWith("*")) {
      return `<em>${token.slice(1, -1)}</em>`;
    }
    return token;
  });
}

function markdownToPrintableHtml(markdown: string): string {
  const lines = markdown.replace(/\r\n?/gu, "\n").split("\n");
  const out: string[] = [];
  let paragraph: string[] = [];
  let quoteLines: string[] = [];
  let listKind: "ul" | "ol" | null = null;
  let listItems: string[] = [];
  let codeLines: string[] | null = null;

  const flushParagraph = () => {
    if (paragraph.length === 0) return;
    out.push(`<p>${renderInlineMarkdownToHtml(paragraph.join(" "))}</p>`);
    paragraph = [];
  };
  const flushQuote = () => {
    if (quoteLines.length === 0) return;
    out.push(
      `<blockquote>${quoteLines.map((line) => renderInlineMarkdownToHtml(line)).join("<br/>")}</blockquote>`,
    );
    quoteLines = [];
  };
  const flushList = () => {
    if (!listKind || listItems.length === 0) return;
    out.push(
      `<${listKind}>${listItems.map((item) => `<li>${renderInlineMarkdownToHtml(item)}</li>`).join("")}</${listKind}>`,
    );
    listKind = null;
    listItems = [];
  };

  for (const line of lines) {
    if (codeLines !== null) {
      if (/^```/u.test(line.trim())) {
        out.push(`<pre><code>${escapeHtml(codeLines.join("\n"))}</code></pre>`);
        codeLines = null;
      } else {
        codeLines.push(line);
      }
      continue;
    }

    if (/^```/u.test(line)) {
      flushParagraph();
      flushQuote();
      flushList();
      codeLines = [];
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
      const level = Math.min(4, heading[1].length);
      out.push(
        `<h${String(level)}>${renderInlineMarkdownToHtml(heading[2].trim())}</h${String(level)}>`,
      );
      continue;
    }

    if (/^([-*_])\1{2,}$/u.test(line.trim())) {
      flushParagraph();
      flushQuote();
      flushList();
      out.push("<hr/>");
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
      listItems.push(bullet[1]);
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
      listItems.push(ordered[1]);
      continue;
    }

    flushQuote();
    flushList();
    paragraph.push(line.trim());
  }

  if (codeLines !== null) {
    out.push(`<pre><code>${escapeHtml(codeLines.join("\n"))}</code></pre>`);
  }
  flushParagraph();
  flushQuote();
  flushList();

  return out.join("\n");
}

export function downloadMarkdownFile(filename: string, content: string): void {
  const safeName = filename.replace(/[/\\:*?"<>|]/gu, "_").trim() || "page";
  const blob = new Blob([content], { type: "text/markdown;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = safeName.endsWith(".md") ? safeName : `${safeName}.md`;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function exportPageAsPdf(input: {
  readonly title: string;
  readonly updatedAt?: string | null;
  readonly markdown: string;
}): void {
  const htmlBody = markdownToPrintableHtml(input.markdown);
  const metaHtml = input.updatedAt
    ? `<div class="meta">更新于 ${escapeHtml(input.updatedAt)}</div>`
    : "";

  const docHtml = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>${escapeHtml(input.title)}</title>
<style>
  @page { margin: 16mm; }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    background: #ffffff !important;
    color: #111827 !important;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Noto Sans SC", sans-serif;
    font-size: 14px;
    line-height: 1.7;
    -webkit-print-color-adjust: exact;
    print-color-adjust: exact;
  }
  body { padding: 24px; max-width: 820px; margin: 0 auto; }
  .doc-header { border-bottom: 1px solid #e5e7eb; padding-bottom: 12px; margin-bottom: 20px; }
  .doc-title { margin: 0; font-size: 22px; font-weight: 700; color: #111827; }
  .meta { margin-top: 6px; font-size: 12px; color: #6b7280; }
  h1 { font-size: 20px; margin: 22px 0 10px; color: #111827; }
  h2 { font-size: 17px; margin: 18px 0 8px; color: #111827; }
  h3, h4 { font-size: 15px; margin: 14px 0 6px; color: #111827; }
  p { margin: 8px 0; color: #1f2937; }
  ul, ol { margin: 8px 0; padding-left: 22px; color: #1f2937; }
  li { margin: 4px 0; }
  code {
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 12.5px;
    background: #f3f4f6;
    color: #111827;
    padding: 1px 4px;
    border-radius: 4px;
  }
  pre {
    background: #f9fafb;
    border: 1px solid #e5e7eb;
    border-radius: 6px;
    padding: 12px;
    overflow-x: auto;
    white-space: pre-wrap;
    word-break: break-word;
  }
  pre code { background: transparent; padding: 0; }
  blockquote {
    margin: 10px 0;
    padding-left: 12px;
    border-left: 3px solid #d1d5db;
    color: #4b5563;
  }
  hr { border: 0; border-top: 1px solid #e5e7eb; margin: 16px 0; }
  a { color: #2563eb; text-decoration: underline; }
</style>
</head>
<body>
  <header class="doc-header">
    <h1 class="doc-title">${escapeHtml(input.title)}</h1>
    ${metaHtml}
  </header>
  <main>${htmlBody || "<p>暂无正文内容</p>"}</main>
</body>
</html>`;

  const iframe = document.createElement("iframe");
  iframe.setAttribute("data-page-pdf-export-frame", "true");
  iframe.style.position = "fixed";
  iframe.style.right = "0";
  iframe.style.bottom = "0";
  iframe.style.width = "0";
  iframe.style.height = "0";
  iframe.style.border = "0";
  iframe.style.visibility = "hidden";
  document.body.appendChild(iframe);

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    iframe.remove();
  };

  const frameWin = iframe.contentWindow;
  const frameDoc = frameWin?.document;
  if (!frameWin || !frameDoc) {
    cleanup();
    return;
  }

  frameDoc.open();
  frameDoc.write(docHtml);
  frameDoc.close();

  frameWin.addEventListener("afterprint", cleanup, { once: true });
  const fallbackTimer = window.setTimeout(cleanup, 15_000);
  try {
    frameWin.focus();
    frameWin.print();
  } catch {
    window.clearTimeout(fallbackTimer);
    cleanup();
  }
}
