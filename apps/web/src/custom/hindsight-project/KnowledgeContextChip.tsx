import type { ComposerContextRecord } from "@t3tools/contracts";
import { BookOpenIcon, BrainIcon, ScanSearchIcon, ZapIcon } from "lucide-react";
import type { ReactNode } from "react";

import type { ChatMarkdownContextReference } from "../../components/ChatMarkdown";
import { ContextChipPopover } from "../../components/contextChipParts";
import {
  parseThreadSkillsContextRecord,
  stripThreadSkillsTagForDisplay,
} from "../mcp-tools/threadSkillContextRecords";
import {
  parseHindsightKnowledgeContextRecord,
  stripHindsightTagForDisplay,
  type HindsightKnowledgeContextCategory,
} from "./knowledgeContextRecords";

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
