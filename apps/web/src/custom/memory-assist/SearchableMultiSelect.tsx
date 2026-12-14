/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only reusable searchable multi-select for Hindsight tags and mental models */
import { CheckIcon, PlusIcon, XIcon } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { Spinner } from "../../components/ui/spinner";
import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";

const VIEWPORT_MARGIN_PX = 8;
const DROPDOWN_GAP_PX = 4;
const PREFERRED_DROPDOWN_HEIGHT_PX = 224;
const MIN_DROPDOWN_HEIGHT_PX = 96;
const FLIP_THRESHOLD_PX = 160;

export interface SearchableMultiSelectOption {
  readonly value: string;
  readonly label: string;
  readonly sublabel?: string;
  readonly badge?: string;
  readonly count?: number;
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

interface DropdownPosition {
  readonly left: number;
  readonly width: number;
  readonly top?: number;
  readonly bottom?: number;
  readonly maxHeight: number;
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
  const maxHeight = Math.max(
    MIN_DROPDOWN_HEIGHT_PX,
    Math.min(PREFERRED_DROPDOWN_HEIGHT_PX, availableHeight),
  );
  if (placeAbove) {
    return {
      left,
      width,
      bottom: Math.max(VIEWPORT_MARGIN_PX, viewportHeight - rect.top + DROPDOWN_GAP_PX),
      maxHeight,
    };
  }
  return {
    left,
    width,
    top: Math.max(VIEWPORT_MARGIN_PX, rect.bottom + DROPDOWN_GAP_PX),
    maxHeight,
  };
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
  const [dropdownPosition, setDropdownPosition] = useState<DropdownPosition | null>(null);

  const openDropdown = () => {
    if (disabled) return;
    const anchor = triggerRef.current;
    if (anchor) {
      setDropdownPosition(computeDropdownPosition(anchor));
    }
    setOpen(true);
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
    };
    const handleDocumentKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.isComposing) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        setOpen(false);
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
  const queryLower = trimmedQuery.toLowerCase();

  const filteredOptions = queryLower
    ? options.filter(
        (opt) =>
          opt.label.toLowerCase().includes(queryLower) ||
          opt.value.toLowerCase().includes(queryLower) ||
          (opt.sublabel?.toLowerCase().includes(queryLower) ?? false),
      )
    : options;

  const exactMatchExists =
    trimmedQuery.length > 0 &&
    (selectedSet.has(trimmedQuery) ||
      options.some(
        (opt) => opt.value.toLowerCase() === queryLower || opt.label.toLowerCase() === queryLower,
      ));

  const rows: DropdownRow[] = filteredOptions.map((opt) => ({
    kind: "option",
    value: opt.value,
    label: opt.label,
    ...(opt.sublabel ? { sublabel: opt.sublabel } : {}),
    ...(opt.badge ? { badge: opt.badge } : {}),
    ...(opt.count !== undefined ? { count: opt.count } : {}),
  }));

  if (allowCustom && trimmedQuery.length > 0 && !exactMatchExists) {
    rows.push({
      kind: "custom",
      value: trimmedQuery,
      label: trimmedQuery,
    });
  }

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
      if (open) setOpen(false);
      return;
    }
    if (event.key === "Escape") {
      if (open) {
        event.preventDefault();
        event.stopPropagation();
        event.nativeEvent.stopImmediatePropagation();
        setOpen(false);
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

  const dropdownPortal =
    !disabled && open && dropdownPosition !== null && typeof document !== "undefined"
      ? createPortal(
          <div
            ref={dropdownRef}
            role="listbox"
            aria-label={`${ariaLabel} 选项`}
            data-multi-select-portal={dataTestId ?? "true"}
            style={{
              left: `${String(dropdownPosition.left)}px`,
              width: `${String(dropdownPosition.width)}px`,
              maxHeight: `${String(dropdownPosition.maxHeight)}px`,
              ...(dropdownPosition.top !== undefined
                ? { top: `${String(dropdownPosition.top)}px` }
                : {}),
              ...(dropdownPosition.bottom !== undefined
                ? { bottom: `${String(dropdownPosition.bottom)}px` }
                : {}),
            }}
            className="fixed z-[130] overflow-y-auto rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg"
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
                className={cn("px-3 py-2.5 text-muted-foreground", compact ? "text-xs" : "text-sm")}
              >
                {emptyText}
              </div>
            ) : (
              rows.map((row, idx) => {
                const selected = selectedSet.has(row.value);
                const highlighted = idx === safeActiveIndex;
                return (
                  <button
                    key={`${row.kind}:${row.value}`}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    data-multi-select-option={row.value}
                    data-multi-select-index={idx}
                    onMouseDown={(event) => {
                      // Prevent input blur before click registers.
                      event.preventDefault();
                    }}
                    onMouseEnter={() => setActiveIndex(idx)}
                    onClick={() => toggleValue(row.value)}
                    className={cn(
                      "flex w-full cursor-pointer items-center gap-2 rounded-md text-left transition-colors",
                      compact ? "px-2 py-1.5 text-xs" : "px-2.5 py-1.5 text-sm",
                      highlighted ? "bg-accent text-accent-foreground" : "hover:bg-accent/50",
                    )}
                  >
                    {row.kind === "custom" ? (
                      <>
                        <PlusIcon className="size-3.5 shrink-0 text-primary" />
                        <span className="min-w-0 flex-1 truncate text-foreground">
                          添加 "{row.label}"
                        </span>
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
                        <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                          {row.label}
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
              })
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
          const chipLabel = opt?.label ?? value;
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
