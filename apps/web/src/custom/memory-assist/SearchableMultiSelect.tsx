/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only reusable searchable multi-select for Hindsight tags and mental models */
import { CheckIcon, ChevronDownIcon, ChevronUpIcon, PlusIcon, XIcon } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { Spinner } from "../../components/ui/spinner";
import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";

const VIEWPORT_MARGIN_PX = 8;
const DROPDOWN_GAP_PX = 4;
const PREFERRED_DROPDOWN_HEIGHT_PX = 224;
const PREFERRED_GROUPED_DROPDOWN_HEIGHT_PX = 320;
const MIN_DROPDOWN_HEIGHT_PX = 96;
const FLIP_THRESHOLD_PX = 160;
const UNGROUPED_FALLBACK_ID = "__ungrouped__";

export interface SearchableMultiSelectOption {
  readonly value: string;
  readonly label: string;
  readonly chipLabel?: string;
  readonly sublabel?: string;
  readonly badge?: string;
  readonly count?: number;
  readonly groupId?: string;
  readonly groupLabel?: string;
  readonly searchText?: string;
  readonly hiddenByDefault?: boolean;
}

export interface SearchableMultiSelectProps {
  readonly id?: string;
  readonly ariaLabel: string;
  readonly values: readonly string[];
  readonly options: readonly SearchableMultiSelectOption[];
  readonly onChange: (nextValues: string[]) => void;
  readonly allowCustom?: boolean;
  readonly disabled?: boolean;
  readonly loading?: boolean;
  readonly size?: "sm" | "default";
  readonly placeholder?: string;
  readonly emptyText?: string;
  readonly dataTestId?: string;
}

interface DropdownRow {
  readonly kind: "option" | "custom";
  readonly value: string;
  readonly label: string;
  readonly sublabel?: string;
  readonly badge?: string;
  readonly count?: number;
}

interface GroupTabSummary {
  readonly groupId: string;
  readonly groupLabel: string;
  readonly count: number;
}

interface GroupedSection {
  readonly groupId: string;
  readonly groupLabel: string;
  readonly isHiddenGroup: boolean;
  readonly items: readonly { readonly row: DropdownRow; readonly index: number }[];
}

interface DropdownPosition {
  readonly left: number;
  readonly width: number;
  readonly top?: number;
  readonly bottom?: number;
  readonly availableHeight: number;
}

function computeDropdownPosition(anchor: HTMLElement): DropdownPosition {
  const rect = anchor.getBoundingClientRect();
  const viewportWidth = window.innerWidth;
  const viewportHeight = window.innerHeight;
  const width = Math.min(rect.width, Math.max(0, viewportWidth - VIEWPORT_MARGIN_PX * 2));
  const left = Math.max(
    VIEWPORT_MARGIN_PX,
    Math.min(rect.left, viewportWidth - width - VIEWPORT_MARGIN_PX),
  );
  const spaceBelow = viewportHeight - rect.bottom - DROPDOWN_GAP_PX - VIEWPORT_MARGIN_PX;
  const spaceAbove = rect.top - DROPDOWN_GAP_PX - VIEWPORT_MARGIN_PX;
  const placeAbove = spaceBelow < FLIP_THRESHOLD_PX && spaceAbove > spaceBelow;
  const availableHeight = placeAbove ? spaceAbove : spaceBelow;
  if (placeAbove) {
    return {
      left,
      width,
      bottom: Math.max(VIEWPORT_MARGIN_PX, viewportHeight - rect.top + DROPDOWN_GAP_PX),
      availableHeight,
    };
  }
  return {
    left,
    width,
    top: Math.max(VIEWPORT_MARGIN_PX, rect.bottom + DROPDOWN_GAP_PX),
    availableHeight,
  };
}

function matchesSearchQuery(
  opt: SearchableMultiSelectOption,
  queryTokens: readonly string[],
): boolean {
  if (queryTokens.length === 0) return true;
  const haystack =
    `${opt.label}\u0000${opt.value}\u0000${opt.sublabel ?? ""}\u0000${opt.searchText ?? ""}`.toLowerCase();
  return queryTokens.every((token) => haystack.includes(token));
}

function toOptionRow(opt: SearchableMultiSelectOption): DropdownRow {
  return {
    kind: "option",
    value: opt.value,
    label: opt.label,
    ...(opt.sublabel ? { sublabel: opt.sublabel } : {}),
    ...(opt.badge ? { badge: opt.badge } : {}),
    ...(opt.count !== undefined ? { count: opt.count } : {}),
  };
}

function summarizeNonHiddenGroups(
  options: readonly SearchableMultiSelectOption[],
): readonly GroupTabSummary[] {
  const groupCounts = new Map<string, { groupLabel: string; count: number }>();
  for (const opt of options) {
    const groupId = opt.groupId ?? UNGROUPED_FALLBACK_ID;
    const groupLabel = opt.groupLabel ?? opt.groupId ?? "其他";
    const existing = groupCounts.get(groupId);
    if (existing) {
      existing.count += 1;
    } else {
      groupCounts.set(groupId, { groupLabel, count: 1 });
    }
  }
  return [...groupCounts.entries()].map(([groupId, meta]) => ({
    groupId,
    groupLabel: meta.groupLabel,
    count: meta.count,
  }));
}

function buildDropdownModel(input: {
  readonly options: readonly SearchableMultiSelectOption[];
  readonly selectedSet: ReadonlySet<string>;
  readonly trimmedQuery: string;
  readonly hasGroups: boolean;
  readonly activeGroupId: string | null;
  readonly showHidden: boolean;
  readonly allowCustom: boolean;
}) {
  const { options, selectedSet, trimmedQuery, hasGroups, activeGroupId, showHidden, allowCustom } =
    input;

  const queryLower = trimmedQuery.toLowerCase();
  const queryTokens = queryLower ? queryLower.split(/\s+/u).filter(Boolean) : [];
  const hasQuery = queryTokens.length > 0;

  const nonHiddenOptions = hasGroups ? options.filter((opt) => !opt.hiddenByDefault) : options;
  const hiddenOptions = hasGroups ? options.filter((opt) => opt.hiddenByDefault === true) : [];
  const hiddenGroupLabel = hiddenOptions[0]?.groupLabel ?? "系统游标";
  const nonHiddenGroups = hasGroups ? summarizeNonHiddenGroups(nonHiddenOptions) : [];

  const effectiveGroupId =
    hasGroups &&
    activeGroupId !== null &&
    nonHiddenGroups.some((group) => group.groupId === activeGroupId)
      ? activeGroupId
      : null;

  const allQueryMatches = hasQuery
    ? options.filter((opt) => matchesSearchQuery(opt, queryTokens))
    : options;

  let visibleOptions: readonly SearchableMultiSelectOption[];
  if (!hasGroups) {
    visibleOptions = allQueryMatches;
  } else if (hasQuery) {
    visibleOptions =
      effectiveGroupId !== null
        ? allQueryMatches.filter(
            (opt) => (opt.groupId ?? UNGROUPED_FALLBACK_ID) === effectiveGroupId,
          )
        : allQueryMatches;
  } else if (effectiveGroupId !== null) {
    visibleOptions = nonHiddenOptions.filter(
      (opt) => (opt.groupId ?? UNGROUPED_FALLBACK_ID) === effectiveGroupId,
    );
  } else if (showHidden) {
    visibleOptions = options;
  } else {
    visibleOptions = nonHiddenOptions;
  }

  const exactMatchExists =
    trimmedQuery.length > 0 &&
    (selectedSet.has(trimmedQuery) ||
      options.some((opt) =>
        hasGroups
          ? opt.value.toLowerCase() === queryLower
          : opt.value.toLowerCase() === queryLower || opt.label.toLowerCase() === queryLower,
      ));

  const rows: DropdownRow[] = [];
  const groupedSections: GroupedSection[] = [];

  if (hasGroups) {
    const orderedBuckets: Array<{
      readonly groupId: string;
      readonly groupLabel: string;
      readonly isHiddenGroup: boolean;
      readonly options: SearchableMultiSelectOption[];
    }> = [];
    const bucketByGroupId = new Map<string, (typeof orderedBuckets)[number]>();

    for (const opt of visibleOptions) {
      const groupId = opt.groupId ?? UNGROUPED_FALLBACK_ID;
      const groupLabel = opt.groupLabel ?? opt.groupId ?? "其他";
      let bucket = bucketByGroupId.get(groupId);
      if (!bucket) {
        bucket = {
          groupId,
          groupLabel,
          isHiddenGroup: opt.hiddenByDefault === true,
          options: [],
        };
        bucketByGroupId.set(groupId, bucket);
        orderedBuckets.push(bucket);
      }
      bucket.options.push(opt);
    }

    for (const bucket of orderedBuckets) {
      const items: Array<{ readonly row: DropdownRow; readonly index: number }> = [];
      for (const opt of bucket.options) {
        const row = toOptionRow(opt);
        const index = rows.length;
        rows.push(row);
        items.push({ row, index });
      }
      groupedSections.push({
        groupId: bucket.groupId,
        groupLabel: bucket.groupLabel,
        isHiddenGroup: bucket.isHiddenGroup,
        items,
      });
    }
  } else {
    for (const opt of visibleOptions) {
      rows.push(toOptionRow(opt));
    }
  }

  let customRowEntry: { readonly row: DropdownRow; readonly index: number } | null = null;
  if (allowCustom && trimmedQuery.length > 0 && !exactMatchExists) {
    const customRow: DropdownRow = {
      kind: "custom",
      value: trimmedQuery,
      label: trimmedQuery,
    };
    const index = rows.length;
    rows.push(customRow);
    customRowEntry = { row: customRow, index };
  }

  return {
    hasQuery,
    nonHiddenOptions,
    hiddenOptions,
    hiddenGroupLabel,
    nonHiddenGroups,
    effectiveGroupId,
    allQueryMatches,
    rows,
    groupedSections,
    customRowEntry,
  };
}

interface MultiSelectOptionRowProps {
  readonly row: DropdownRow;
  readonly index: number;
  readonly selected: boolean;
  readonly highlighted: boolean;
  readonly compact: boolean;
  readonly grouped: boolean;
  readonly onHover: (index: number) => void;
  readonly onSelect: (value: string) => void;
}

function MultiSelectOptionRow({
  row,
  index,
  selected,
  highlighted,
  compact,
  grouped,
  onHover,
  onSelect,
}: MultiSelectOptionRowProps) {
  return (
    <button
      type="button"
      role="option"
      aria-selected={selected}
      data-multi-select-option={row.value}
      data-multi-select-index={index}
      onMouseDown={(event) => {
        // Prevent input blur before click registers.
        event.preventDefault();
      }}
      onMouseEnter={() => onHover(index)}
      onClick={() => onSelect(row.value)}
      className={cn(
        "flex w-full cursor-pointer items-center gap-2 rounded-md text-left transition-colors",
        grouped ? "scroll-mt-7" : "",
        compact ? "px-2 py-1.5 text-xs" : "px-2.5 py-1.5 text-sm",
        highlighted ? "bg-accent text-accent-foreground" : "hover:bg-accent/50",
      )}
    >
      {row.kind === "custom" ? (
        <>
          <PlusIcon className="size-3.5 shrink-0 text-primary" />
          <span className="min-w-0 flex-1 truncate text-foreground">添加 "{row.label}"</span>
        </>
      ) : grouped ? (
        <>
          <span
            className={cn(
              "flex shrink-0 items-center justify-center rounded border",
              compact ? "size-3.5" : "size-4",
              selected
                ? "border-primary bg-primary text-primary-foreground"
                : "border-border bg-background",
            )}
          >
            {selected ? <CheckIcon className="size-3" /> : null}
          </span>
          <span className="min-w-0 flex-1">
            <span className="flex min-w-0 items-baseline gap-1.5">
              <span className="truncate font-medium text-foreground">{row.label}</span>
              {row.sublabel ? (
                <span
                  className={cn("truncate text-muted-foreground", compact ? "text-2xs" : "text-xs")}
                >
                  {row.sublabel}
                </span>
              ) : null}
            </span>
            {row.value !== row.label ? (
              <span
                className={cn(
                  "block truncate font-mono text-muted-foreground/75",
                  compact ? "text-3xs leading-tight" : "text-2xs leading-tight",
                )}
              >
                {row.value}
              </span>
            ) : null}
          </span>
          {row.badge ? (
            <span
              className={cn(
                "shrink-0 rounded bg-secondary px-1.5 py-0.5 text-muted-foreground",
                compact ? "text-2xs" : "text-xs",
              )}
            >
              {row.badge}
            </span>
          ) : null}
          {row.count !== undefined ? (
            <span
              className={cn(
                "shrink-0 font-mono tabular-nums text-muted-foreground",
                compact ? "text-2xs" : "text-xs",
              )}
            >
              {row.count}
            </span>
          ) : null}
        </>
      ) : (
        <>
          <span
            className={cn(
              "flex shrink-0 items-center justify-center rounded border",
              compact ? "size-3.5" : "size-4",
              selected
                ? "border-primary bg-primary text-primary-foreground"
                : "border-border bg-background",
            )}
          >
            {selected ? <CheckIcon className="size-3" /> : null}
          </span>
          <span className="min-w-0 flex-1 truncate font-medium text-foreground">{row.label}</span>
          {row.badge ? (
            <span
              className={cn(
                "shrink-0 rounded bg-secondary px-1.5 py-0.5 text-muted-foreground",
                compact ? "text-2xs" : "text-xs",
              )}
            >
              {row.badge}
            </span>
          ) : null}
          {row.count !== undefined ? (
            <span
              className={cn(
                "shrink-0 font-mono tabular-nums text-muted-foreground",
                compact ? "text-2xs" : "text-xs",
              )}
            >
              {row.count}
            </span>
          ) : row.sublabel ? (
            <span
              className={cn(
                "max-w-32 shrink-0 truncate font-mono text-muted-foreground",
                compact ? "text-2xs" : "text-xs",
              )}
            >
              {row.sublabel}
            </span>
          ) : null}
        </>
      )}
    </button>
  );
}

function GroupedDropdownContent({
  ariaLabel,
  compact,
  loading,
  emptyText,
  hasQuery,
  nonHiddenOptionsCount,
  nonHiddenGroups,
  effectiveGroupId,
  allQueryMatchesCount,
  rows,
  groupedSections,
  customRowEntry,
  selectedSet,
  safeActiveIndex,
  hiddenOptionsCount,
  hiddenGroupLabel,
  showHidden,
  onSelectGroup,
  onHoverRow,
  onSelectRow,
  onToggleShowHidden,
  onFocusInput,
}: {
  readonly ariaLabel: string;
  readonly compact: boolean;
  readonly loading: boolean;
  readonly emptyText: string;
  readonly hasQuery: boolean;
  readonly nonHiddenOptionsCount: number;
  readonly nonHiddenGroups: readonly GroupTabSummary[];
  readonly effectiveGroupId: string | null;
  readonly allQueryMatchesCount: number;
  readonly rows: readonly DropdownRow[];
  readonly groupedSections: readonly GroupedSection[];
  readonly customRowEntry: { readonly row: DropdownRow; readonly index: number } | null;
  readonly selectedSet: ReadonlySet<string>;
  readonly safeActiveIndex: number;
  readonly hiddenOptionsCount: number;
  readonly hiddenGroupLabel: string;
  readonly showHidden: boolean;
  readonly onSelectGroup: (groupId: string | null) => void;
  readonly onHoverRow: (index: number) => void;
  readonly onSelectRow: (value: string) => void;
  readonly onToggleShowHidden: (nextShow: boolean) => void;
  readonly onFocusInput: () => void;
}) {
  const listRef = useRef<HTMLDivElement | null>(null);
  const showHiddenToggleFooter = !hasQuery && hiddenOptionsCount > 0;

  return (
    <>
      {nonHiddenGroups.length > 0 ? (
        <div
          data-multi-select-group-tabs="true"
          className="flex flex-none items-center gap-1 overflow-x-auto border-b border-border/60 px-1.5 py-1.5"
        >
          <button
            type="button"
            aria-pressed={effectiveGroupId === null}
            data-multi-select-group-tab="all"
            onMouseDown={(event) => {
              event.preventDefault();
            }}
            onClick={() => {
              onSelectGroup(null);
              listRef.current?.scrollTo({ top: 0 });
              onFocusInput();
            }}
            className={cn(
              "inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-full px-2 py-0.5 whitespace-nowrap transition-colors",
              compact ? "text-2xs" : "text-xs",
              effectiveGroupId === null
                ? "bg-primary font-medium text-primary-foreground"
                : "bg-secondary/70 text-muted-foreground hover:bg-accent hover:text-foreground",
            )}
          >
            <span>全部</span>
            <span className="font-mono tabular-nums opacity-80">{nonHiddenOptionsCount}</span>
          </button>
          {nonHiddenGroups.map((group) => {
            const active = effectiveGroupId === group.groupId;
            return (
              <button
                key={group.groupId}
                type="button"
                aria-pressed={active}
                data-multi-select-group-tab={group.groupId}
                onMouseDown={(event) => {
                  event.preventDefault();
                }}
                onClick={() => {
                  onSelectGroup(group.groupId);
                  listRef.current?.scrollTo({ top: 0 });
                  onFocusInput();
                }}
                className={cn(
                  "inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-full px-2 py-0.5 whitespace-nowrap transition-colors",
                  compact ? "text-2xs" : "text-xs",
                  active
                    ? "bg-primary font-medium text-primary-foreground"
                    : "bg-secondary/70 text-muted-foreground hover:bg-accent hover:text-foreground",
                )}
              >
                <span>{group.groupLabel}</span>
                <span className="font-mono tabular-nums opacity-80">{group.count}</span>
              </button>
            );
          })}
        </div>
      ) : null}

      <div
        ref={listRef}
        role="listbox"
        aria-label={`${ariaLabel} 选项`}
        className="min-h-0 flex-1 overflow-y-auto p-1"
      >
        {loading && rows.length === 0 ? (
          <div
            className={cn(
              "flex items-center justify-center gap-2 px-3 py-3 text-muted-foreground",
              compact ? "text-xs" : "text-sm",
            )}
          >
            <Spinner className="size-3.5" />
            <span>加载中…</span>
          </div>
        ) : rows.length === 0 ? (
          <div
            className={cn(
              "space-y-1.5 px-3 py-2.5 text-muted-foreground",
              compact ? "text-xs" : "text-sm",
            )}
          >
            <div>
              {!hasQuery && hiddenOptionsCount > 0 && !showHidden
                ? "暂无常用标签，可展开下方系统游标查看"
                : emptyText}
            </div>
            {hasQuery && effectiveGroupId !== null && allQueryMatchesCount > 0 ? (
              <button
                type="button"
                onMouseDown={(event) => {
                  event.preventDefault();
                }}
                onClick={() => {
                  onSelectGroup(null);
                  onFocusInput();
                }}
                className="cursor-pointer text-xs font-medium text-primary hover:underline"
              >
                在全部分组中查看 ({allQueryMatchesCount})
              </button>
            ) : null}
          </div>
        ) : (
          <>
            {groupedSections.map((section, sectionIdx) => (
              <div key={section.groupId} className={sectionIdx > 0 ? "mt-1" : undefined}>
                <div
                  role="presentation"
                  data-multi-select-group-header={section.groupId}
                  data-multi-select-hidden-group={section.isHiddenGroup ? "true" : undefined}
                  className={cn(
                    "sticky top-0 z-10 flex items-center justify-between bg-popover/95 px-2 py-1 font-medium text-muted-foreground backdrop-blur-xs",
                    compact ? "text-2xs" : "text-xs",
                    sectionIdx > 0 ? "border-t border-border/40 pt-1.5" : "",
                  )}
                >
                  <span>{section.groupLabel}</span>
                  <span className="font-mono tabular-nums opacity-75">{section.items.length}</span>
                </div>
                {section.items.map(({ row, index }) => (
                  <MultiSelectOptionRow
                    key={`${row.kind}:${row.value}`}
                    row={row}
                    index={index}
                    selected={selectedSet.has(row.value)}
                    highlighted={index === safeActiveIndex}
                    compact={compact}
                    grouped
                    onHover={onHoverRow}
                    onSelect={onSelectRow}
                  />
                ))}
              </div>
            ))}
            {customRowEntry !== null ? (
              <div
                className={groupedSections.length > 0 ? "mt-1 border-t border-border/40 pt-1" : ""}
              >
                <MultiSelectOptionRow
                  row={customRowEntry.row}
                  index={customRowEntry.index}
                  selected={selectedSet.has(customRowEntry.row.value)}
                  highlighted={customRowEntry.index === safeActiveIndex}
                  compact={compact}
                  grouped
                  onHover={onHoverRow}
                  onSelect={onSelectRow}
                />
              </div>
            ) : null}
          </>
        )}
      </div>

      {showHiddenToggleFooter ? (
        <div className="flex-none border-t border-border/60 p-1">
          <button
            type="button"
            data-multi-select-toggle-hidden="true"
            aria-expanded={showHidden}
            onMouseDown={(event) => {
              event.preventDefault();
            }}
            onClick={() => {
              const nextShow = !showHidden;
              onToggleShowHidden(nextShow);
              if (nextShow) {
                window.requestAnimationFrame(() => {
                  const listEl = listRef.current;
                  if (!listEl) return;
                  const hiddenHeader = listEl.querySelector<HTMLElement>(
                    '[data-multi-select-hidden-group="true"]',
                  );
                  if (hiddenHeader) {
                    hiddenHeader.scrollIntoView({ block: "start" });
                  } else {
                    listEl.scrollTo({ top: listEl.scrollHeight });
                  }
                });
              }
              onFocusInput();
            }}
            className={cn(
              "flex w-full cursor-pointer items-center justify-between rounded-md px-2 py-1 text-left text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground",
              compact ? "text-2xs" : "text-xs",
            )}
          >
            <span>
              {showHidden
                ? `收起${hiddenGroupLabel} (${String(hiddenOptionsCount)})`
                : `显示${hiddenGroupLabel} (${String(hiddenOptionsCount)})`}
            </span>
            {showHidden ? (
              <ChevronUpIcon className="size-3.5 shrink-0 opacity-75" aria-hidden="true" />
            ) : (
              <ChevronDownIcon className="size-3.5 shrink-0 opacity-75" aria-hidden="true" />
            )}
          </button>
        </div>
      ) : null}
    </>
  );
}

export function SearchableMultiSelect({
  id,
  ariaLabel,
  values,
  options,
  onChange,
  allowCustom = false,
  disabled = false,
  loading = false,
  size = "default",
  placeholder = "搜索并选择…",
  emptyText = "无匹配项",
  dataTestId,
}: SearchableMultiSelectProps) {
  const autoId = useId();
  const inputId = id ?? autoId;
  const containerRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLDivElement | null>(null);
  const dropdownRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const [activeGroupId, setActiveGroupId] = useState<string | null>(null);
  const [showHidden, setShowHidden] = useState(false);
  const [dropdownPosition, setDropdownPosition] = useState<DropdownPosition | null>(null);

  const hasGroups = options.some((opt) => opt.groupId !== undefined);
  const preferredDropdownHeightPx = hasGroups
    ? PREFERRED_GROUPED_DROPDOWN_HEIGHT_PX
    : PREFERRED_DROPDOWN_HEIGHT_PX;

  const openDropdown = () => {
    if (disabled) return;
    const anchor = triggerRef.current;
    if (anchor) {
      setDropdownPosition(computeDropdownPosition(anchor));
    }
    setOpen(true);
  };

  const closeDropdown = () => {
    setOpen(false);
    setActiveGroupId(null);
    setShowHidden(false);
    setActiveIndex(0);
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- manages outside-click, Escape dismissal, and viewport repositioning for the portaled dropdown
  useEffect(() => {
    if (!open || disabled) return;
    const updatePosition = () => {
      const anchor = triggerRef.current;
      if (!anchor) return;
      setDropdownPosition(computeDropdownPosition(anchor));
    };
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (
        target &&
        (containerRef.current?.contains(target) || dropdownRef.current?.contains(target))
      ) {
        return;
      }
      setOpen(false);
      setActiveGroupId(null);
      setShowHidden(false);
      setActiveIndex(0);
    };
    const handleDocumentKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.isComposing) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        setOpen(false);
        setActiveGroupId(null);
        setShowHidden(false);
        setActiveIndex(0);
        inputRef.current?.focus();
      }
    };
    const handleWindowScroll = (event: Event) => {
      if (event.target instanceof Node && dropdownRef.current?.contains(event.target)) {
        return;
      }
      updatePosition();
    };
    const handleWindowResize = () => {
      updatePosition();
    };

    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleDocumentKeyDown, true);
    window.addEventListener("scroll", handleWindowScroll, true);
    window.addEventListener("resize", handleWindowResize);
    const stopObserveResize = triggerRef.current
      ? observeResize(triggerRef.current, updatePosition)
      : () => {};

    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleDocumentKeyDown, true);
      window.removeEventListener("scroll", handleWindowScroll, true);
      window.removeEventListener("resize", handleWindowResize);
      stopObserveResize();
    };
  }, [disabled, open]);

  const optionByValue = new Map<string, SearchableMultiSelectOption>();
  for (const opt of options) {
    optionByValue.set(opt.value, opt);
  }

  const selectedSet = new Set(values);
  const trimmedQuery = query.trim();

  const {
    hasQuery,
    nonHiddenOptions,
    hiddenOptions,
    hiddenGroupLabel,
    nonHiddenGroups,
    effectiveGroupId,
    allQueryMatches,
    rows,
    groupedSections,
    customRowEntry,
  } = buildDropdownModel({
    options,
    selectedSet,
    trimmedQuery,
    hasGroups,
    activeGroupId,
    showHidden,
    allowCustom,
  });

  const safeActiveIndex = rows.length > 0 ? Math.min(activeIndex, rows.length - 1) : 0;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the keyboard-highlighted option scrolled into view inside the portaled listbox
  useEffect(() => {
    if (!open || disabled) return;
    const activeRow = dropdownRef.current?.querySelector<HTMLElement>(
      `[data-multi-select-index="${String(safeActiveIndex)}"]`,
    );
    activeRow?.scrollIntoView?.({ block: "nearest" });
  }, [disabled, open, safeActiveIndex]);

  const toggleValue = (value: string) => {
    if (disabled) return;
    const trimmed = value.trim();
    if (!trimmed) return;
    if (selectedSet.has(trimmed)) {
      onChange(values.filter((entry) => entry !== trimmed));
    } else {
      onChange([...values, trimmed]);
    }
    setQuery("");
    setActiveIndex(0);
    inputRef.current?.focus();
  };

  const removeValue = (value: string) => {
    if (disabled) return;
    onChange(values.filter((entry) => entry !== value));
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (disabled) return;
    if (event.key === "Tab") {
      if (open) closeDropdown();
      return;
    }
    if (event.key === "Escape") {
      if (open) {
        event.preventDefault();
        event.stopPropagation();
        event.nativeEvent.stopImmediatePropagation();
        closeDropdown();
      }
      return;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (!open) {
        openDropdown();
        setActiveIndex(0);
      } else if (rows.length > 0) {
        setActiveIndex((prev) => (prev + 1) % rows.length);
      }
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      if (!open) {
        openDropdown();
        setActiveIndex(Math.max(0, rows.length - 1));
      } else if (rows.length > 0) {
        setActiveIndex((prev) => (prev - 1 + rows.length) % rows.length);
      }
      return;
    }
    if (event.key === "Enter" && !event.nativeEvent.isComposing) {
      if (open && rows.length > 0) {
        event.preventDefault();
        event.stopPropagation();
        const row = rows[safeActiveIndex];
        if (row) toggleValue(row.value);
      } else if (allowCustom && trimmedQuery.length > 0) {
        event.preventDefault();
        event.stopPropagation();
        if (!selectedSet.has(trimmedQuery)) {
          toggleValue(trimmedQuery);
        } else {
          setQuery("");
        }
      }
      return;
    }
    if (event.key === "Backspace" && query.length === 0 && values.length > 0) {
      event.preventDefault();
      onChange(values.slice(0, -1));
    }
  };

  const compact = size === "sm";

  const dropdownMaxHeight =
    dropdownPosition !== null
      ? Math.max(
          MIN_DROPDOWN_HEIGHT_PX,
          Math.min(preferredDropdownHeightPx, dropdownPosition.availableHeight),
        )
      : preferredDropdownHeightPx;

  const dropdownStyle =
    dropdownPosition !== null
      ? {
          left: `${String(dropdownPosition.left)}px`,
          width: `${String(dropdownPosition.width)}px`,
          maxHeight: `${String(dropdownMaxHeight)}px`,
          ...(dropdownPosition.top !== undefined
            ? { top: `${String(dropdownPosition.top)}px` }
            : {}),
          ...(dropdownPosition.bottom !== undefined
            ? { bottom: `${String(dropdownPosition.bottom)}px` }
            : {}),
        }
      : undefined;

  const dropdownPortal =
    !disabled && open && dropdownPosition !== null && typeof document !== "undefined"
      ? createPortal(
          <div
            ref={dropdownRef}
            role={hasGroups ? undefined : "listbox"}
            aria-label={hasGroups ? undefined : `${ariaLabel} 选项`}
            data-multi-select-portal={dataTestId ?? "true"}
            style={dropdownStyle}
            className={cn(
              "fixed z-[130] rounded-lg border border-border bg-popover text-popover-foreground shadow-lg",
              hasGroups ? "flex flex-col overflow-hidden" : "overflow-y-auto p-1",
            )}
          >
            {hasGroups ? (
              <GroupedDropdownContent
                ariaLabel={ariaLabel}
                compact={compact}
                loading={loading}
                emptyText={emptyText}
                hasQuery={hasQuery}
                nonHiddenOptionsCount={nonHiddenOptions.length}
                nonHiddenGroups={nonHiddenGroups}
                effectiveGroupId={effectiveGroupId}
                allQueryMatchesCount={allQueryMatches.length}
                rows={rows}
                groupedSections={groupedSections}
                customRowEntry={customRowEntry}
                selectedSet={selectedSet}
                safeActiveIndex={safeActiveIndex}
                hiddenOptionsCount={hiddenOptions.length}
                hiddenGroupLabel={hiddenGroupLabel}
                showHidden={showHidden}
                onSelectGroup={(groupId) => {
                  setActiveGroupId(groupId);
                  setActiveIndex(0);
                }}
                onHoverRow={setActiveIndex}
                onSelectRow={toggleValue}
                onToggleShowHidden={(nextShow) => {
                  setShowHidden(nextShow);
                  if (nextShow && effectiveGroupId !== null) {
                    setActiveGroupId(null);
                  }
                }}
                onFocusInput={() => {
                  inputRef.current?.focus();
                }}
              />
            ) : loading && rows.length === 0 ? (
              <div
                className={cn(
                  "flex items-center justify-center gap-2 px-3 py-3 text-muted-foreground",
                  compact ? "text-xs" : "text-sm",
                )}
              >
                <Spinner className="size-3.5" />
                <span>加载中…</span>
              </div>
            ) : rows.length === 0 ? (
              <div
                className={cn("px-3 py-2.5 text-muted-foreground", compact ? "text-xs" : "text-sm")}
              >
                {emptyText}
              </div>
            ) : (
              rows.map((row, idx) => (
                <MultiSelectOptionRow
                  key={`${row.kind}:${row.value}`}
                  row={row}
                  index={idx}
                  selected={selectedSet.has(row.value)}
                  highlighted={idx === safeActiveIndex}
                  compact={compact}
                  grouped={false}
                  onHover={setActiveIndex}
                  onSelect={toggleValue}
                />
              ))
            )}
          </div>,
          document.body,
        )
      : null;

  return (
    <div
      ref={containerRef}
      data-searchable-multi-select={dataTestId ?? "true"}
      className="relative"
    >
      <div
        ref={triggerRef}
        onClick={() => {
          if (!disabled) {
            inputRef.current?.focus();
            openDropdown();
          }
        }}
        className={cn(
          "flex w-full flex-wrap items-center border bg-background transition-colors",
          compact
            ? "min-h-8 gap-1 rounded-lg border-input px-2 py-1 text-xs"
            : "min-h-9 gap-1.5 rounded-md border-border px-2 py-1.5 text-sm",
          disabled
            ? "cursor-not-allowed opacity-55"
            : "cursor-text focus-within:border-ring focus-within:ring-2 focus-within:ring-inset focus-within:ring-ring/25",
        )}
      >
        {values.map((value) => {
          const opt = optionByValue.get(value);
          const chipLabel = opt?.chipLabel ?? opt?.label ?? value;
          return (
            <span
              key={value}
              data-multi-select-chip={value}
              className={cn(
                "inline-flex max-w-52 items-center gap-1 rounded-md border border-primary/30 bg-primary/10 leading-snug text-foreground",
                compact ? "px-1.5 py-0.5 text-xs" : "px-2 py-0.5 text-sm",
              )}
            >
              <span className="truncate">{chipLabel}</span>
              <button
                type="button"
                disabled={disabled}
                aria-label={`移除 ${chipLabel}`}
                onClick={(event) => {
                  event.stopPropagation();
                  removeValue(value);
                }}
                className="shrink-0 cursor-pointer rounded p-0.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:pointer-events-none"
              >
                <XIcon className="size-3" />
              </button>
            </span>
          );
        })}

        <input
          ref={inputRef}
          id={inputId}
          type="text"
          role="combobox"
          aria-label={ariaLabel}
          aria-expanded={!disabled && open}
          aria-autocomplete="list"
          disabled={disabled}
          value={query}
          placeholder={values.length === 0 ? placeholder : "继续搜索…"}
          onFocus={() => {
            openDropdown();
          }}
          onChange={(event) => {
            setQuery(event.currentTarget.value);
            setActiveIndex(0);
            if (!open) openDropdown();
          }}
          onKeyDown={handleKeyDown}
          className={cn(
            "min-w-24 flex-1 bg-transparent text-foreground outline-none placeholder:text-muted-foreground disabled:cursor-not-allowed",
            compact ? "text-xs" : "text-sm",
          )}
        />

        {loading ? <Spinner className="size-3.5 shrink-0" /> : null}
      </div>

      {dropdownPortal}
    </div>
  );
}
