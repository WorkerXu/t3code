/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom workbench page */
import {
  CheckIcon,
  CopyIcon,
  ExternalLinkIcon,
  FileSearchIcon,
  FileTextIcon,
  Link2Icon,
  ListChecksIcon,
} from "lucide-react";
import { Fragment, type ReactNode } from "react";

import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { stackedThreadToast, toastManager } from "../../components/ui/toast";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import type { DingTalkMessageCardData } from "../workbench/api";

export interface DingTalkScrapeLinkTarget {
  readonly url: string;
  readonly title: string;
  readonly host?: string;
}

const DUPLICATE_MENTION_PATTERN = /@([^\s@，。！？,.:;；：()（）]{1,24})[（(]\1[）)]/gu;
const MENTION_SPLIT_PATTERN = /(@[^\s@，。！？,.:;；：()（）]{1,24})/gu;
const ATTACHED_MENTION_IN_URL =
  /@(?:[\u3400-\u9fff]|([^\s@，。！？,.:;；：()（）]{1,24})[（(]\1[）)])/u;
const URL_STOP_CHAR = /[\s\u3400-\u9fff，。！？；：（）【】《》「」『』、""''<>`"]/u;
const SCHEME_PREFIX = /^[a-zA-Z][a-zA-Z0-9+.-]*:/u;
const LEGACY_UNSUPPORTED_CARD_TITLES = new Set(["[卡片] 在手机上查看", "[卡片] 在钉钉中查看"]);

export function normalizeDuplicateMentions(text: string): string {
  return text.replace(DUPLICATE_MENTION_PATTERN, "@$1");
}

function decodeBasicHtmlEntities(value: string): string {
  return value
    .replace(/&nbsp;/giu, " ")
    .replace(/&lt;/giu, "<")
    .replace(/&gt;/giu, ">")
    .replace(/&quot;/giu, '"')
    .replace(/&#39;/giu, "'")
    .replace(/&amp;/giu, "&");
}

function resolveSafeExternalUrl(rawHref: string): string | null {
  let candidate = decodeBasicHtmlEntities(rawHref).trim();
  if (!candidate) return null;
  if (/^dingtalk:\/\//iu.test(candidate)) {
    try {
      const parsed = new URL(candidate);
      const isPageLink =
        parsed.hostname.toLowerCase() === "dingtalkclient" &&
        parsed.pathname.toLowerCase().replace(/\/+$/u, "") === "/page/link";
      const embedded = parsed.searchParams.get("url");
      if (!isPageLink || !embedded) return null;
      candidate = embedded.trim();
      if (/^https?%3a%2f%2f/iu.test(candidate)) {
        try {
          candidate = decodeURIComponent(candidate).trim();
        } catch {
          // Keep single-decoded value.
        }
      }
    } catch {
      return null;
    }
  }
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (!parsed.hostname) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function countChar(value: string, char: string): number {
  let total = 0;
  for (let i = 0; i < value.length; i += 1) {
    if (value[i] === char) total += 1;
  }
  return total;
}

function trimBareUrl(rawToken: string): string {
  let token = rawToken;
  const mentionMatch = ATTACHED_MENTION_IN_URL.exec(token);
  if (mentionMatch && mentionMatch.index > 0) {
    token = token.slice(0, mentionMatch.index);
  }
  const stopMatch = URL_STOP_CHAR.exec(token);
  if (stopMatch) {
    token = token.slice(0, stopMatch.index);
  }
  while (token.length > 0) {
    const last = token[token.length - 1] ?? "";
    if (last === ")" && countChar(token, ")") > countChar(token, "(")) {
      token = token.slice(0, -1);
      continue;
    }
    if (last === "]" && countChar(token, "]") > countChar(token, "[")) {
      token = token.slice(0, -1);
      continue;
    }
    if (last === "}" && countChar(token, "}") > countChar(token, "{")) {
      token = token.slice(0, -1);
      continue;
    }
    if (/[.,;:!?']/u.test(last)) {
      token = token.slice(0, -1);
      continue;
    }
    break;
  }
  return token;
}

function renderMentions(text: string, keyPrefix: string): ReactNode[] {
  if (!text) return [];
  const normalized = normalizeDuplicateMentions(text);
  const parts = normalized.split(MENTION_SPLIT_PATTERN);
  let offset = 0;
  return parts.map((part) => {
    const start = offset;
    offset += part.length;
    if (part.startsWith("@") && part.length > 1) {
      return (
        <span key={`${keyPrefix}-m-${start}`} className="font-medium text-primary">
          {part}
        </span>
      );
    }
    return part;
  });
}

type InlineTokenMatch =
  | { readonly kind: "code"; readonly start: number; readonly end: number; readonly value: string }
  | {
      readonly kind: "md-link";
      readonly start: number;
      readonly end: number;
      readonly label: string;
      readonly safeUrl: string | null;
    }
  | { readonly kind: "bold"; readonly start: number; readonly end: number; readonly value: string }
  | {
      readonly kind: "bare-url";
      readonly start: number;
      readonly end: number;
      readonly display: string;
      readonly safeUrl: string;
    };

function findCodeMatch(text: string, from: number): InlineTokenMatch | null {
  const re = /`([^`\n]+)`/gu;
  re.lastIndex = from;
  const match = re.exec(text);
  if (!match) return null;
  return {
    kind: "code",
    start: match.index,
    end: match.index + match[0].length,
    value: match[1] ?? "",
  };
}

function findBoldMatch(text: string, from: number): InlineTokenMatch | null {
  const re = /\*\*([^*\n]+)\*\*/gu;
  re.lastIndex = from;
  const match = re.exec(text);
  if (!match) return null;
  return {
    kind: "bold",
    start: match.index,
    end: match.index + match[0].length,
    value: match[1] ?? "",
  };
}

function findMarkdownLinkMatch(text: string, from: number): InlineTokenMatch | null {
  const re = /\[([^\]\n]+)\]\(((?:[^()\n]+|\([^()\n]*\))+)\)/gu;
  re.lastIndex = from;
  for (;;) {
    const match = re.exec(text);
    if (!match) return null;
    const label = match[1] ?? "";
    const rawHref = (match[2] ?? "").trim();
    if (!SCHEME_PREFIX.test(rawHref)) {
      re.lastIndex = match.index + 1;
      continue;
    }
    return {
      kind: "md-link",
      start: match.index,
      end: match.index + match[0].length,
      label,
      safeUrl: resolveSafeExternalUrl(rawHref),
    };
  }
}

function findBareUrlMatch(text: string, from: number): InlineTokenMatch | null {
  const re = /(?:https?|dingtalk):\/\/[^\s]+/giu;
  re.lastIndex = from;
  for (;;) {
    const match = re.exec(text);
    if (!match) return null;
    const trimmed = trimBareUrl(match[0]);
    const safeUrl = trimmed ? resolveSafeExternalUrl(trimmed) : null;
    if (!safeUrl) {
      re.lastIndex = match.index + Math.max(1, trimmed.length);
      continue;
    }
    const display = /^dingtalk:\/\//iu.test(trimmed) ? safeUrl : trimmed;
    return {
      kind: "bare-url",
      start: match.index,
      end: match.index + trimmed.length,
      display,
      safeUrl,
    };
  }
}

function findEarliestInlineMatch(
  text: string,
  from: number,
  options: {
    readonly markdown: boolean;
    readonly allowBold: boolean;
    readonly allowLinks: boolean;
  },
): InlineTokenMatch | null {
  const candidates: InlineTokenMatch[] = [];
  if (options.markdown) {
    const code = findCodeMatch(text, from);
    if (code) candidates.push(code);
    if (options.allowBold) {
      const bold = findBoldMatch(text, from);
      if (bold) candidates.push(bold);
    }
  }
  if (options.allowLinks) {
    const mdLink = findMarkdownLinkMatch(text, from);
    if (mdLink) candidates.push(mdLink);
    const bareUrl = findBareUrlMatch(text, from);
    if (bareUrl) candidates.push(bareUrl);
  }
  if (candidates.length === 0) return null;
  candidates.sort((left, right) => left.start - right.start);
  return candidates[0] ?? null;
}

function renderInline(
  text: string,
  keyPrefix: string,
  options: {
    readonly markdown: boolean;
    readonly allowBold?: boolean;
    readonly allowLinks?: boolean;
  },
): ReactNode[] {
  const allowBold = options.allowBold !== false;
  const allowLinks = options.allowLinks !== false;
  const nodes: ReactNode[] = [];
  let cursor = 0;
  let tokenIndex = 0;

  while (cursor < text.length) {
    const match = findEarliestInlineMatch(text, cursor, {
      markdown: options.markdown,
      allowBold,
      allowLinks,
    });
    if (!match) {
      nodes.push(...renderMentions(text.slice(cursor), `${keyPrefix}-t-${tokenIndex}`));
      break;
    }
    if (match.start > cursor) {
      nodes.push(
        ...renderMentions(text.slice(cursor, match.start), `${keyPrefix}-p-${tokenIndex}`),
      );
    }
    const tokenKey = `${keyPrefix}-k-${tokenIndex}`;
    tokenIndex += 1;

    if (match.kind === "code") {
      nodes.push(
        <code key={tokenKey} className="rounded bg-muted px-1 py-0.5 font-mono text-xs">
          {match.value}
        </code>,
      );
    } else if (match.kind === "bold") {
      nodes.push(
        <strong key={tokenKey} className="font-semibold text-foreground">
          {renderInline(match.value, tokenKey, {
            markdown: true,
            allowBold: false,
            allowLinks,
          })}
        </strong>,
      );
    } else if (match.kind === "md-link") {
      const labelNodes = renderInline(match.label, `${tokenKey}-l`, {
        markdown: options.markdown,
        allowBold,
        allowLinks: false,
      });
      if (match.safeUrl) {
        nodes.push(
          <a
            key={tokenKey}
            href={match.safeUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="break-all text-primary underline decoration-primary/40 underline-offset-2 hover:decoration-primary"
          >
            {labelNodes}
          </a>,
        );
      } else {
        nodes.push(<Fragment key={tokenKey}>{labelNodes}</Fragment>);
      }
    } else {
      nodes.push(
        <a
          key={tokenKey}
          href={match.safeUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="break-all text-primary underline decoration-primary/40 underline-offset-2 hover:decoration-primary"
        >
          {match.display}
        </a>,
      );
    }

    cursor = match.end;
  }

  return nodes;
}

interface NumberedLine {
  readonly lineNo: number;
  readonly text: string;
}

type MarkdownBlock =
  | { readonly kind: "hr"; readonly startLine: number }
  | { readonly kind: "heading"; readonly startLine: number; readonly text: string }
  | { readonly kind: "quote"; readonly startLine: number; readonly lines: readonly NumberedLine[] }
  | { readonly kind: "ul"; readonly startLine: number; readonly items: readonly NumberedLine[] }
  | { readonly kind: "ol"; readonly startLine: number; readonly items: readonly NumberedLine[] }
  | {
      readonly kind: "paragraph";
      readonly startLine: number;
      readonly lines: readonly NumberedLine[];
    };

const HR_LINE = /^\s*(?:---+|___+|\*\*\*+)\s*$/u;
const HEADING_LINE = /^\s*#{1,6}\s+(.+)$/u;
const QUOTE_LINE = /^\s*>\s?(.*)$/u;
const UL_LINE = /^\s*[-*]\s+(.+)$/u;
const OL_LINE = /^\s*\d+\.\s+(.+)$/u;

function parseMarkdownBlocks(text: string): MarkdownBlock[] {
  const lines = text.replace(/\r\n?/gu, "\n").split("\n");
  const blocks: MarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] ?? "";
    if (!line.trim()) {
      i += 1;
      continue;
    }
    if (HR_LINE.test(line)) {
      blocks.push({ kind: "hr", startLine: i });
      i += 1;
      continue;
    }
    const heading = HEADING_LINE.exec(line);
    if (heading) {
      blocks.push({ kind: "heading", startLine: i, text: (heading[1] ?? "").trim() });
      i += 1;
      continue;
    }
    if (QUOTE_LINE.test(line)) {
      const startLine = i;
      const quoteLines: NumberedLine[] = [];
      while (i < lines.length) {
        const match = QUOTE_LINE.exec(lines[i] ?? "");
        if (!match) break;
        quoteLines.push({ lineNo: i, text: match[1] ?? "" });
        i += 1;
      }
      blocks.push({ kind: "quote", startLine, lines: quoteLines });
      continue;
    }
    if (UL_LINE.test(line)) {
      const startLine = i;
      const items: NumberedLine[] = [];
      while (i < lines.length) {
        const match = UL_LINE.exec(lines[i] ?? "");
        if (!match) break;
        items.push({ lineNo: i, text: match[1] ?? "" });
        i += 1;
      }
      blocks.push({ kind: "ul", startLine, items });
      continue;
    }
    if (OL_LINE.test(line)) {
      const startLine = i;
      const items: NumberedLine[] = [];
      while (i < lines.length) {
        const match = OL_LINE.exec(lines[i] ?? "");
        if (!match) break;
        items.push({ lineNo: i, text: match[1] ?? "" });
        i += 1;
      }
      blocks.push({ kind: "ol", startLine, items });
      continue;
    }

    const startLine = i;
    const paragraphLines: NumberedLine[] = [];
    while (i < lines.length) {
      const current = lines[i] ?? "";
      if (
        !current.trim() ||
        HR_LINE.test(current) ||
        HEADING_LINE.test(current) ||
        QUOTE_LINE.test(current) ||
        UL_LINE.test(current) ||
        OL_LINE.test(current)
      ) {
        break;
      }
      paragraphLines.push({ lineNo: i, text: current });
      i += 1;
    }
    blocks.push({ kind: "paragraph", startLine, lines: paragraphLines });
  }

  return blocks;
}

function RichTextBody(props: {
  readonly text: string;
  readonly format: "text" | "markdown";
  readonly keyPrefix: string;
}) {
  if (props.format !== "markdown") {
    return (
      <div className="whitespace-pre-wrap break-words">
        {renderInline(props.text, props.keyPrefix, { markdown: false })}
      </div>
    );
  }

  const blocks = parseMarkdownBlocks(props.text);
  return (
    <div className="space-y-1.5 break-words">
      {blocks.map((block) => {
        const blockKey = `${props.keyPrefix}-b-${block.startLine}`;
        if (block.kind === "hr") {
          return <hr key={blockKey} className="my-2 border-border/60" />;
        }
        if (block.kind === "heading") {
          return (
            <div key={blockKey} className="font-semibold text-foreground">
              {renderInline(block.text, blockKey, { markdown: true })}
            </div>
          );
        }
        if (block.kind === "quote") {
          return (
            <blockquote
              key={blockKey}
              className="space-y-1 border-l-2 border-primary/40 pl-2.5 text-muted-foreground"
            >
              {block.lines.map((quoteLine) => {
                const lineKey = `${blockKey}-q-${quoteLine.lineNo}`;
                const trimmed = quoteLine.text.trim();
                if (!trimmed) return null;
                const bullet = UL_LINE.exec(trimmed);
                if (bullet) {
                  return (
                    <div key={lineKey} className="flex items-start gap-1.5">
                      <span
                        className="mt-2 size-1 shrink-0 rounded-full bg-muted-foreground/70"
                        aria-hidden="true"
                      />
                      <span className="min-w-0 flex-1 break-words">
                        {renderInline(bullet[1] ?? "", lineKey, { markdown: true })}
                      </span>
                    </div>
                  );
                }
                return (
                  <div key={lineKey} className="min-w-0 break-words">
                    {renderInline(trimmed, lineKey, { markdown: true })}
                  </div>
                );
              })}
            </blockquote>
          );
        }
        if (block.kind === "ul") {
          return (
            <ul key={blockKey} className="list-disc space-y-1 pl-4">
              {block.items.map((item) => (
                <li key={`${blockKey}-u-${item.lineNo}`} className="break-words">
                  {renderInline(item.text, `${blockKey}-u-${item.lineNo}`, { markdown: true })}
                </li>
              ))}
            </ul>
          );
        }
        if (block.kind === "ol") {
          return (
            <ol key={blockKey} className="list-decimal space-y-1 pl-4">
              {block.items.map((item) => (
                <li key={`${blockKey}-o-${item.lineNo}`} className="break-words">
                  {renderInline(item.text, `${blockKey}-o-${item.lineNo}`, { markdown: true })}
                </li>
              ))}
            </ol>
          );
        }
        return (
          <div key={blockKey} className="whitespace-pre-wrap break-words">
            {block.lines.map((paragraphLine) => (
              <Fragment key={`${blockKey}-p-${paragraphLine.lineNo}`}>
                {paragraphLine.lineNo > block.startLine ? <br /> : null}
                {renderInline(paragraphLine.text, `${blockKey}-p-${paragraphLine.lineNo}`, {
                  markdown: true,
                })}
              </Fragment>
            ))}
          </div>
        );
      })}
    </div>
  );
}

function UnsupportedCardNotice() {
  return (
    <div className="inline-flex items-center gap-1.5 rounded-lg border border-border/60 bg-muted/35 px-2.5 py-1.5 text-xs text-muted-foreground">
      <span>卡片 · 暂不支持预览，请在钉钉中查看</span>
    </div>
  );
}

function CardKindIcon(props: { readonly kind: DingTalkMessageCardData["kind"] }) {
  if (props.kind === "link") {
    return <Link2Icon className="size-3.5 shrink-0" aria-hidden="true" />;
  }
  if (props.kind === "chain") {
    return <ListChecksIcon className="size-3.5 shrink-0" aria-hidden="true" />;
  }
  return <FileTextIcon className="size-3.5 shrink-0" aria-hidden="true" />;
}

function hostOfSafeUrl(url: string, fallbackHost?: string): string {
  if (fallbackHost?.trim()) return fallbackHost.trim();
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

export function extractPrimaryDingTalkMessageLink(message: {
  readonly card?: DingTalkMessageCardData | null | undefined;
  readonly text: string;
}): { readonly url: string; readonly host: string } | null {
  if (message.card && message.card.kind !== "unsupported" && message.card.url) {
    const safeCardUrl = resolveSafeExternalUrl(message.card.url);
    if (safeCardUrl) {
      return { url: safeCardUrl, host: hostOfSafeUrl(safeCardUrl, message.card.host) };
    }
  }
  const text = message.text;
  if (!text) return null;
  let cursor = 0;
  while (cursor < text.length) {
    const mdLink = findMarkdownLinkMatch(text, cursor);
    const bareUrl = findBareUrlMatch(text, cursor);
    const next =
      mdLink && bareUrl ? (mdLink.start <= bareUrl.start ? mdLink : bareUrl) : (mdLink ?? bareUrl);
    if (!next) return null;
    if (next.kind === "md-link") {
      if (next.safeUrl) {
        return { url: next.safeUrl, host: hostOfSafeUrl(next.safeUrl) };
      }
      cursor = next.end;
      continue;
    }
    if (next.kind === "bare-url") {
      return { url: next.safeUrl, host: hostOfSafeUrl(next.safeUrl) };
    }
    cursor = next.end;
  }
  return null;
}

export function extractCopyableDingTalkMessageText(message: {
  readonly card?: DingTalkMessageCardData | null | undefined;
  readonly cardTitle?: string | null | undefined;
  readonly text: string;
}): string | null {
  const parts: string[] = [];
  const trimmedText = message.text.trim();
  const card = message.card;

  if (card) {
    if (card.kind !== "unsupported") {
      const title = card.title.trim();
      const description = card.description?.trim() ?? "";
      const safeUrl = card.url ? resolveSafeExternalUrl(card.url) : null;
      if (title) parts.push(title);
      if (description && description !== title) parts.push(description);
      if (safeUrl && safeUrl !== title && !description.includes(safeUrl)) {
        parts.push(safeUrl);
      }
    }
  } else {
    const title = message.cardTitle?.trim() ?? "";
    const isLegacyUnsupported =
      !trimmedText && Boolean(title && LEGACY_UNSUPPORTED_CARD_TITLES.has(title));
    if (title && !isLegacyUnsupported && !trimmedText.startsWith(title)) {
      parts.push(title);
    }
  }

  if (trimmedText) {
    const body = parts.length > 0 ? trimmedText : message.text.replace(/^\r?\n+|\r?\n+$/gu, "");
    if (body) parts.push(body);
  }

  return parts.length > 0 ? parts.join("\n") : null;
}

export function DingTalkMessageCopyButton(props: { readonly text: string }) {
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    onCopy: () => {
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: "已复制消息内容。",
          timeout: 2_500,
        }),
      );
    },
    onError: () => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "复制消息失败，请手动复制。",
          timeout: 5_000,
        }),
      );
    },
  });
  const label = isCopied ? "已复制" : "复制消息";

  return (
    <SharedTooltipTrigger
      render={
        <button
          type="button"
          aria-label={label}
          onClick={() => copyToClipboard(props.text, undefined)}
          className={`mb-1.5 inline-flex size-7 shrink-0 items-center justify-center rounded-md transition-all focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset ${
            isCopied
              ? "bg-primary/10 text-primary opacity-100"
              : "text-muted-foreground/70 opacity-55 hover:bg-accent hover:text-foreground hover:opacity-100 group-hover:opacity-100 group-focus-within:opacity-100"
          }`}
        />
      }
      label={label}
    >
      {isCopied ? (
        <CheckIcon className="size-3.5" aria-hidden="true" />
      ) : (
        <CopyIcon className="size-3.5" aria-hidden="true" />
      )}
    </SharedTooltipTrigger>
  );
}

function DingTalkCardView(props: {
  readonly card: DingTalkMessageCardData;
  readonly onScrapeLink?: ((target: DingTalkScrapeLinkTarget) => void) | undefined;
}) {
  const { card, onScrapeLink } = props;
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    onError: () => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "复制链接失败，请手动复制。",
          timeout: 5_000,
        }),
      );
    },
  });
  if (card.kind === "unsupported") {
    return <UnsupportedCardNotice />;
  }

  const label =
    card.label || (card.kind === "link" ? "链接" : card.kind === "chain" ? "群接龙" : "卡片");
  const safeUrl = card.url ? resolveSafeExternalUrl(card.url) : null;

  if (safeUrl) {
    const linkContent = (
      <>
        <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
          <span className="inline-flex min-w-0 items-center gap-1.5 font-medium text-primary">
            <CardKindIcon kind={card.kind} />
            <span className="truncate">{label}</span>
          </span>
          <ExternalLinkIcon className="size-3.5 shrink-0 opacity-70" aria-hidden="true" />
        </div>
        <div className="mt-1 line-clamp-2 break-words text-sm font-semibold text-foreground">
          {card.title}
        </div>
        {card.description ? (
          <div className="mt-1 line-clamp-2 break-words text-xs leading-5 text-muted-foreground">
            {card.description}
          </div>
        ) : null}
        <div className="mt-1.5 truncate text-xs text-muted-foreground/80">
          {card.host || safeUrl}
        </div>
      </>
    );

    return (
      <div className="min-w-0 max-w-full overflow-hidden rounded-lg border border-border/70 bg-muted/35 text-left transition-colors hover:border-primary/40">
        <a
          href={safeUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="block px-3 py-2.5 transition-colors hover:bg-muted/60"
        >
          {linkContent}
        </a>
        <div className="flex items-center justify-end gap-1 border-t border-border/50 bg-muted/20 px-2.5 py-1">
          <button
            type="button"
            onClick={() => copyToClipboard(safeUrl, undefined)}
            className="inline-flex items-center gap-1 whitespace-nowrap rounded px-1.5 py-0.5 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            {isCopied ? (
              <>
                <CheckIcon className="size-3 shrink-0 text-primary" aria-hidden="true" />
                <span className="text-primary">已复制</span>
              </>
            ) : (
              <>
                <CopyIcon className="size-3 shrink-0" aria-hidden="true" />
                <span>复制链接</span>
              </>
            )}
          </button>
          {onScrapeLink ? (
            <button
              type="button"
              onClick={() =>
                onScrapeLink({
                  url: safeUrl,
                  title: card.title,
                  ...(card.host ? { host: card.host } : {}),
                })
              }
              className="inline-flex items-center gap-1 whitespace-nowrap rounded px-1.5 py-0.5 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              <FileSearchIcon className="size-3 shrink-0" aria-hidden="true" />
              <span>抓正文</span>
            </button>
          ) : null}
        </div>
      </div>
    );
  }

  return (
    <div className="min-w-0 max-w-full rounded-lg border border-border/70 bg-muted/35 px-3 py-2.5 text-left">
      <div className="flex items-center gap-1.5 text-xs">
        <span className="inline-flex items-center gap-1 rounded bg-primary/10 px-1.5 py-0.5 font-medium text-primary">
          <CardKindIcon kind={card.kind} />
          <span>{label}</span>
        </span>
      </div>
      <div className="mt-1.5 break-words text-sm font-semibold text-foreground">{card.title}</div>
      {card.description ? (
        <div className="mt-1.5 text-xs leading-5 text-muted-foreground">
          <RichTextBody text={card.description} format="markdown" keyPrefix="card-desc" />
        </div>
      ) : null}
    </div>
  );
}

export function DingTalkMessageBody(props: {
  readonly card?: DingTalkMessageCardData | null | undefined;
  readonly cardTitle?: string | null | undefined;
  readonly text: string;
  readonly format?: "text" | "markdown" | undefined;
  readonly onScrapeLink?: ((target: DingTalkScrapeLinkTarget) => void) | undefined;
}) {
  const { card, cardTitle, text, format, onScrapeLink } = props;
  const hasCard = Boolean(card);
  const legacyUnsupported =
    !hasCard && !text && Boolean(cardTitle && LEGACY_UNSUPPORTED_CARD_TITLES.has(cardTitle.trim()));

  return (
    <>
      {card ? <DingTalkCardView card={card} onScrapeLink={onScrapeLink} /> : null}
      {!hasCard && legacyUnsupported ? <UnsupportedCardNotice /> : null}
      {!hasCard && !legacyUnsupported && cardTitle ? (
        <div className="mb-1 break-words text-xs font-semibold text-primary">{cardTitle}</div>
      ) : null}
      {text ? (
        <div className={card ? "mt-2" : undefined}>
          <RichTextBody
            text={text}
            format={format === "markdown" ? "markdown" : "text"}
            keyPrefix="msg"
          />
        </div>
      ) : null}
    </>
  );
}
