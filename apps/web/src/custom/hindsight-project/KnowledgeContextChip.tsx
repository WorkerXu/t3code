import type { ComposerContextRecord } from "@t3tools/contracts";
import {
  BookCheckIcon,
  BookOpenIcon,
  BotIcon,
  BrainIcon,
  ExternalLinkIcon,
  GitCompareArrowsIcon,
  GlobeIcon,
  MessagesSquareIcon,
  NetworkIcon,
  PlugIcon,
  ScanSearchIcon,
  TerminalIcon,
  ZapIcon,
} from "lucide-react";
import type { ReactNode } from "react";

import type { ChatMarkdownContextReference } from "../../components/ChatMarkdown";
import { ContextChipPopover } from "../../components/contextChipParts";
import {
  parseThreadSkillsContextRecord,
  stripThreadSkillsTagForDisplay,
} from "../mcp-tools/threadSkillContextRecords";
import {
  parseArchifyContextRecord,
  stripArchifyTagForDisplay,
} from "../workbench-mentions/archifyContextRecords";
import { parseCamoucatContextRecord } from "../workbench-mentions/camoucatContextRecords";
import {
  parseOpenCliContextRecord,
  parseOpenCliConversationContextRecord,
} from "../workbench-mentions/opencliContextRecords";
import {
  parseMcpToolContextRecord,
  stripMcpToolTagForDisplay,
} from "../workbench-mentions/mcpToolContextRecords";
import {
  parseWebpageContextRecord,
  stripWebpageTagForDisplay,
} from "../workbench-mentions/webpageContextRecords";
import {
  parseHindsightKnowledgeContextRecord,
  stripHindsightTagForDisplay,
  type HindsightKnowledgeContextCategory,
} from "./knowledgeContextRecords";

const LEGACY_RULEBOOKS_KIND = "t3-thread-rulebooks";
const LEGACY_RULEBOOKS_ESCAPED_CLOSE_RE = /<\\\/t3_thread_rulebooks\b/giu;

function parseLegacyRulebooksContextRecord(record: ComposerContextRecord | undefined): {
  readonly title: string;
  readonly subtitle?: string;
  readonly content: string;
} | null {
  if (!record || record.kind !== LEGACY_RULEBOOKS_KIND || !("payload" in record)) return null;
  const raw = record.payload;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.v !== 1 || typeof obj.content !== "string") return null;
  if (obj.category !== "active" && obj.category !== "cleared") return null;
  const title =
    typeof obj.title === "string" && obj.title.trim().length > 0 ? obj.title.trim() : record.label;
  const subtitle =
    typeof obj.subtitle === "string" && obj.subtitle.trim().length > 0
      ? obj.subtitle.trim()
      : undefined;
  return { title, ...(subtitle ? { subtitle } : {}), content: obj.content };
}

function stripLegacyRulebooksTagForDisplay(content: string): string {
  const trimmed = content.trim();
  const openTag = "<t3_thread_rulebooks>";
  const closeTag = "</t3_thread_rulebooks>";
  const inner =
    trimmed.startsWith(openTag) && trimmed.endsWith(closeTag)
      ? trimmed.slice(openTag.length, trimmed.length - closeTag.length).trim()
      : trimmed;
  return inner.replace(LEGACY_RULEBOOKS_ESCAPED_CLOSE_RE, "</t3_thread_rulebooks");
}

function toSafeHttpUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function categoryIcon(category: HindsightKnowledgeContextCategory): ReactNode {
  switch (category) {
    case "auto-search":
      return <ScanSearchIcon aria-hidden="true" />;
    case "memory":
      return <BrainIcon aria-hidden="true" />;
    default:
      return <BookOpenIcon aria-hidden="true" />;
  }
}

export function renderCustomUserMessageContextChip(input: {
  readonly reference: ChatMarkdownContextReference;
  readonly record: ComposerContextRecord | undefined;
  readonly copyMarkdown: string;
}): ReactNode | null {
  const legacyRulebooks = parseLegacyRulebooksContextRecord(input.record);
  if (legacyRulebooks) {
    const displayBody = stripLegacyRulebooksTagForDisplay(legacyRulebooks.content);
    const chipLabel = input.reference.label || legacyRulebooks.title;
    return (
      <ContextChipPopover
        kind="citation"
        icon={<BookCheckIcon aria-hidden="true" />}
        label={chipLabel}
        accessibleLabel={
          legacyRulebooks.subtitle
            ? `${legacyRulebooks.title}，${legacyRulebooks.subtitle}`
            : legacyRulebooks.title
        }
        copyMarkdown={input.copyMarkdown}
      >
        <div className="max-w-full overflow-hidden">
          <div className="flex items-center justify-between gap-2 border-b border-border/60 px-2 py-1.5">
            <div className="min-w-0 truncate text-xs font-medium text-popover-foreground">
              {legacyRulebooks.title}
            </div>
            {legacyRulebooks.subtitle ? (
              <span className="shrink-0 text-2xs text-muted-foreground">
                {legacyRulebooks.subtitle}
              </span>
            ) : null}
          </div>
          <div className="max-h-64 overflow-y-auto px-2 py-2">
            <pre className="whitespace-pre-wrap break-words font-sans text-xs leading-relaxed text-popover-foreground">
              {displayBody}
            </pre>
          </div>
        </div>
      </ContextChipPopover>
    );
  }

  const parsedSkills = parseThreadSkillsContextRecord(input.record);
  if (parsedSkills) {
    const { payload } = parsedSkills;
    const displayBody = stripThreadSkillsTagForDisplay(payload.content);
    const chipLabel = input.reference.label || payload.title;
    return (
      <ContextChipPopover
        kind="citation"
        icon={<ZapIcon aria-hidden="true" />}
        label={chipLabel}
        accessibleLabel={payload.subtitle ? `${payload.title}，${payload.subtitle}` : payload.title}
        copyMarkdown={input.copyMarkdown}
      >
        <div className="max-w-full overflow-hidden">
          <div className="flex items-center justify-between gap-2 border-b border-border/60 px-2 py-1.5">
            <div className="min-w-0 truncate text-xs font-medium text-popover-foreground">
              {payload.title}
            </div>
            {payload.subtitle ? (
              <span className="shrink-0 text-2xs text-muted-foreground">{payload.subtitle}</span>
            ) : null}
          </div>
          <div className="max-h-64 overflow-y-auto px-2 py-2">
            <pre className="whitespace-pre-wrap break-words font-sans text-xs leading-relaxed text-popover-foreground">
              {displayBody}
            </pre>
          </div>
        </div>
      </ContextChipPopover>
    );
  }

  const parsedWebpage = parseWebpageContextRecord(input.record);
  if (parsedWebpage) {
    const { payload } = parsedWebpage;
    const displayBody = stripWebpageTagForDisplay(payload.content);
    const chipLabel = input.reference.label || payload.title || payload.host;
    const safeUrl = toSafeHttpUrl(payload.url);
    return (
      <ContextChipPopover
        kind="mention"
        icon={<GlobeIcon aria-hidden="true" />}
        label={chipLabel}
        accessibleLabel={payload.host ? `${payload.title}，${payload.host}` : payload.title}
        copyMarkdown={input.copyMarkdown}
      >
        <div className="max-w-full overflow-hidden">
          <div className="flex items-center justify-between gap-2 border-b border-border/60 px-2 py-1.5">
            <div className="min-w-0 truncate text-xs font-medium text-popover-foreground">
              {payload.title}
            </div>
            {safeUrl ? (
              <a
                href={safeUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex shrink-0 items-center gap-1 text-2xs text-primary hover:underline"
              >
                <span className="max-w-40 truncate">{payload.host || safeUrl}</span>
                <ExternalLinkIcon className="size-3 shrink-0" aria-hidden="true" />
              </a>
            ) : payload.host ? (
              <span className="shrink-0 text-2xs text-muted-foreground">{payload.host}</span>
            ) : null}
          </div>
          <div className="max-h-64 overflow-y-auto px-2 py-2">
            <pre className="whitespace-pre-wrap break-words font-sans text-xs leading-relaxed text-popover-foreground">
              {displayBody}
            </pre>
          </div>
        </div>
      </ContextChipPopover>
    );
  }

  const parsedMcpTool = parseMcpToolContextRecord(input.record);
  if (parsedMcpTool) {
    const { payload } = parsedMcpTool;
    const displayBody = stripMcpToolTagForDisplay(payload.content);
    const chipLabel = input.reference.label || payload.title;
    return (
      <ContextChipPopover
        kind="mention"
        icon={<PlugIcon aria-hidden="true" />}
        label={chipLabel}
        accessibleLabel={payload.subtitle ? `${payload.title}，${payload.subtitle}` : payload.title}
        copyMarkdown={input.copyMarkdown}
      >
        <div className="max-w-full overflow-hidden">
          <div className="flex items-center justify-between gap-2 border-b border-border/60 px-2 py-1.5">
            <div className="min-w-0 truncate text-xs font-medium text-popover-foreground">
              {payload.title}
            </div>
            {payload.subtitle ? (
              <span className="shrink-0 text-2xs text-muted-foreground">{payload.subtitle}</span>
            ) : null}
          </div>
          <div className="max-h-64 overflow-y-auto px-2 py-2">
            <pre className="whitespace-pre-wrap break-words font-sans text-xs leading-relaxed text-popover-foreground">
              {displayBody}
            </pre>
          </div>
        </div>
      </ContextChipPopover>
    );
  }

  const parsedArchify = parseArchifyContextRecord(input.record);
  if (parsedArchify) {
    const { payload } = parsedArchify;
    const displayBody = stripArchifyTagForDisplay(payload.content);
    const chipLabel = input.reference.label || payload.title;
    return (
      <ContextChipPopover
        kind="mention"
        icon={
          parsedArchify.kind === "node" ? (
            <NetworkIcon aria-hidden="true" />
          ) : (
            <GitCompareArrowsIcon aria-hidden="true" />
          )
        }
        label={chipLabel}
        accessibleLabel={payload.subtitle ? `${payload.title}，${payload.subtitle}` : payload.title}
        copyMarkdown={input.copyMarkdown}
      >
        <div className="max-w-full overflow-hidden">
          <div className="flex items-center justify-between gap-2 border-b border-border/60 px-2 py-1.5">
            <div className="min-w-0 truncate text-xs font-medium text-popover-foreground">
              {payload.title}
            </div>
            {payload.subtitle ? (
              <span className="shrink-0 text-2xs text-muted-foreground">{payload.subtitle}</span>
            ) : null}
          </div>
          <div className="max-h-64 overflow-y-auto px-2 py-2">
            <pre className="whitespace-pre-wrap break-words font-sans text-xs leading-relaxed text-popover-foreground">
              {displayBody}
            </pre>
          </div>
        </div>
      </ContextChipPopover>
    );
  }

  const parsedCamoucat = parseCamoucatContextRecord(input.record);
  if (parsedCamoucat) {
    const { payload } = parsedCamoucat;
    const chipLabel = input.reference.label || payload.title;
    return (
      <ContextChipPopover
        kind="mention"
        icon={<GlobeIcon aria-hidden="true" />}
        label={chipLabel}
        accessibleLabel={payload.title}
        copyMarkdown={input.copyMarkdown}
      >
        <div className="max-w-full overflow-hidden">
          <div className="flex items-center justify-between gap-2 border-b border-border/60 px-2 py-1.5">
            <div className="min-w-0 truncate text-xs font-medium text-popover-foreground">
              {payload.title}
            </div>
          </div>
          <div className="max-h-64 overflow-y-auto px-2 py-2">
            <pre className="whitespace-pre-wrap break-words font-sans text-xs leading-relaxed text-popover-foreground">
              {payload.content}
            </pre>
          </div>
        </div>
      </ContextChipPopover>
    );
  }

  const parsedOpenCli = parseOpenCliContextRecord(input.record);
  if (parsedOpenCli) {
    const { payload } = parsedOpenCli;
    const chipLabel = input.reference.label || payload.title;
    return (
      <ContextChipPopover
        kind="mention"
        icon={<TerminalIcon aria-hidden="true" />}
        label={chipLabel}
        accessibleLabel={payload.title}
        copyMarkdown={input.copyMarkdown}
      >
        <div className="max-w-full overflow-hidden">
          <div className="flex items-center justify-between gap-2 border-b border-border/60 px-2 py-1.5">
            <div className="min-w-0 truncate text-xs font-medium text-popover-foreground">
              {payload.title}
            </div>
          </div>
          <div className="max-h-64 overflow-y-auto px-2 py-2">
            <pre className="whitespace-pre-wrap break-words font-sans text-xs leading-relaxed text-popover-foreground">
              {payload.content}
            </pre>
          </div>
        </div>
      </ContextChipPopover>
    );
  }

  const parsedOpenCliConv = parseOpenCliConversationContextRecord(input.record);
  if (parsedOpenCliConv) {
    const { payload } = parsedOpenCliConv;
    const chipLabel = input.reference.label || payload.title;
    const safeUrl = toSafeHttpUrl(payload.url);
    return (
      <ContextChipPopover
        kind="mention"
        icon={
          payload.provider === "chatgpt" ? (
            <MessagesSquareIcon aria-hidden="true" />
          ) : (
            <BotIcon aria-hidden="true" />
          )
        }
        label={chipLabel}
        accessibleLabel={payload.title}
        copyMarkdown={input.copyMarkdown}
      >
        <div className="max-w-full overflow-hidden">
          <div className="flex items-center justify-between gap-2 border-b border-border/60 px-2 py-1.5">
            <div className="min-w-0 truncate text-xs font-medium text-popover-foreground">
              {payload.title}
            </div>
            {safeUrl ? (
              <a
                href={safeUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex shrink-0 items-center gap-1 text-2xs text-primary hover:underline"
              >
                <span className="max-w-40 truncate">
                  {payload.provider === "chatgpt" ? "chatgpt.com" : "gemini.google.com"}
                </span>
                <ExternalLinkIcon className="size-3 shrink-0" aria-hidden="true" />
              </a>
            ) : null}
          </div>
          <div className="max-h-64 overflow-y-auto px-2 py-2">
            <pre className="whitespace-pre-wrap break-words font-sans text-xs leading-relaxed text-popover-foreground">
              {payload.content}
            </pre>
          </div>
        </div>
      </ContextChipPopover>
    );
  }

  const parsed = parseHindsightKnowledgeContextRecord(input.record);
  if (!parsed) return null;

  const { payload } = parsed;
  const displayBody = stripHindsightTagForDisplay(payload.content);
  const chipLabel = input.reference.label || payload.title;

  return (
    <ContextChipPopover
      kind={payload.category === "memory" ? "mention" : "citation"}
      icon={categoryIcon(payload.category)}
      label={chipLabel}
      accessibleLabel={payload.subtitle ? `${payload.title}，${payload.subtitle}` : payload.title}
      copyMarkdown={input.copyMarkdown}
    >
      <div className="max-w-full overflow-hidden">
        <div className="flex items-center justify-between gap-2 border-b border-border/60 px-2 py-1.5">
          <div className="min-w-0 truncate text-xs font-medium text-popover-foreground">
            {payload.title}
          </div>
          {payload.subtitle ? (
            <span className="shrink-0 text-2xs text-muted-foreground">{payload.subtitle}</span>
          ) : null}
        </div>
        <div className="max-h-64 overflow-y-auto px-2 py-2">
          <pre className="whitespace-pre-wrap break-words font-sans text-xs leading-relaxed text-popover-foreground">
            {displayBody}
          </pre>
        </div>
      </div>
    </ContextChipPopover>
  );
}
