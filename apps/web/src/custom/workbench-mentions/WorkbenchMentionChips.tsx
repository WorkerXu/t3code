/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom workbench mention chips */
import {
  BotIcon,
  BugIcon,
  GitCompareArrowsIcon,
  GlobeIcon,
  HashIcon,
  LibraryBigIcon,
  MessageSquareDotIcon,
  MessagesSquareIcon,
  NetworkIcon,
  PlugIcon,
  TerminalIcon,
  XIcon,
} from "lucide-react";

import { useDraftWorkbenchMentions, useWorkbenchMentionStore } from "./workbenchMentionStore";

export function WorkbenchMentionChips({ draftKey }: { readonly draftKey: string }) {
  const chips = useDraftWorkbenchMentions(draftKey);
  const removeMention = useWorkbenchMentionStore((state) => state.removeMention);

  if (chips.length === 0) return null;

  return (
    <div
      data-workbench-mention-chips="true"
      className="flex flex-wrap items-center gap-1.5 px-3 pt-2"
    >
      {chips.map((chip) => (
        <span
          key={`${chip.sourceId}:${chip.itemId}`}
          className="inline-flex max-w-64 items-center gap-1 rounded-md border border-border bg-secondary/70 px-2 py-0.5 text-xs text-foreground"
        >
          {chip.sourceId === "archify-node" ? (
            <NetworkIcon className="size-3 shrink-0 text-primary" />
          ) : chip.sourceId === "archify-diff" ? (
            <GitCompareArrowsIcon className="size-3 shrink-0 text-primary" />
          ) : chip.sourceId === "dingtalk" ? (
            <MessageSquareDotIcon className="size-3 shrink-0 text-primary" />
          ) : chip.sourceId === "camoucat" ? (
            <GlobeIcon className="size-3 shrink-0 text-primary" />
          ) : chip.sourceId === "opencli" ? (
            <TerminalIcon className="size-3 shrink-0 text-primary" />
          ) : chip.sourceId === "chatgpt" ? (
            <MessagesSquareIcon className="size-3 shrink-0 text-primary" />
          ) : chip.sourceId === "gemini" ? (
            <BotIcon className="size-3 shrink-0 text-primary" />
          ) : chip.sourceId === "slack" ? (
            <HashIcon className="size-3 shrink-0 text-primary" />
          ) : chip.sourceId === "library" ? (
            <LibraryBigIcon className="size-3 shrink-0 text-primary" />
          ) : chip.sourceId === "mcp-tool" ? (
            <PlugIcon className="size-3 shrink-0 text-primary" />
          ) : (
            <BugIcon className="size-3 shrink-0 text-primary" />
          )}
          <span className="truncate">{chip.label}</span>
          <button
            type="button"
            aria-label={`移除引用 ${chip.label}`}
            className="ml-0.5 shrink-0 rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
            onClick={() => removeMention(draftKey, chip.sourceId, chip.itemId)}
          >
            <XIcon className="size-3" />
          </button>
        </span>
      ))}
    </div>
  );
}
