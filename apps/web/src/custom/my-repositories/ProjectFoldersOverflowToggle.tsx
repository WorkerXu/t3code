/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom project folders collapse toggle */
import { ChevronDownIcon, ChevronUpIcon } from "lucide-react";

export const PROJECT_FOLDERS_DEFAULT_VISIBLE = 3;

export function ProjectFoldersOverflowToggle(props: {
  readonly expanded: boolean;
  readonly hiddenCount: number;
  readonly controlsId: string;
  readonly onToggle: () => void;
}) {
  return (
    <button
      type="button"
      aria-expanded={props.expanded}
      aria-controls={props.controlsId}
      data-project-folders-toggle="true"
      onClick={props.onToggle}
      className="flex w-full cursor-pointer items-center gap-1.5 px-3 py-2 text-left text-xs font-medium text-muted-foreground transition-colors outline-none hover:bg-accent/50 hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring last:rounded-b-xl sm:px-4"
    >
      {props.expanded ? (
        <ChevronUpIcon className="size-3.5 shrink-0" aria-hidden />
      ) : (
        <ChevronDownIcon className="size-3.5 shrink-0" aria-hidden />
      )}
      <span>{props.expanded ? "收起" : `展开其余 ${String(props.hiddenCount)} 项`}</span>
    </button>
  );
}
