/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only reusable searchable multi-select for Hindsight tags and mental models */
import { CheckIcon, PlusIcon, XIcon } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";

import { Spinner } from "../../components/ui/spinner";
import { cn } from "~/lib/utils";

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

export function SearchableMultiSelect({
  id,
  ariaLabel,
  values,
  options,
  onChange,
  allowCustom = false,
  disabled = false,
  loading = false,
  placeholder = "搜索并选择…",
  emptyText = "无匹配项",
  dataTestId,
}: SearchableMultiSelectProps) {
  const autoId = useId();
  const inputId = id ?? autoId;
  const containerRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes the dropdown when clicking outside the multi-select container
  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: MouseEvent) => {
      if (!containerRef.current?.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", handlePointerDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
    };
  }, [open]);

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
    if (event.key === "Escape") {
      if (open) {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
      }
      return;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (!open) {
        setOpen(true);
        setActiveIndex(0);
      } else if (rows.length > 0) {
        setActiveIndex((prev) => (prev + 1) % rows.length);
      }
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      if (!open) {
        setOpen(true);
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
        toggleValue(trimmedQuery);
      }
      return;
    }
    if (event.key === "Backspace" && query.length === 0 && values.length > 0) {
      event.preventDefault();
      onChange(values.slice(0, -1));
    }
  };

  return (
    <div
      ref={containerRef}
      data-searchable-multi-select={dataTestId ?? "true"}
      className="relative"
    >
      <div
        onClick={() => {
          if (!disabled) {
            inputRef.current?.focus();
            setOpen(true);
          }
        }}
        className={cn(
          "flex min-h-9 w-full flex-wrap items-center gap-1.5 rounded-md border border-border bg-background px-2 py-1.5 text-sm transition-colors",
          disabled
            ? "cursor-not-allowed opacity-55"
            : "cursor-text focus-within:border-primary focus-within:ring-1 focus-within:ring-inset focus-within:ring-primary/25",
        )}
      >
        {values.map((value) => {
          const opt = optionByValue.get(value);
          const chipLabel = opt?.label ?? value;
          return (
            <span
              key={value}
              data-multi-select-chip={value}
              className="inline-flex max-w-52 items-center gap-1 rounded-md border border-primary/30 bg-primary/10 px-2 py-0.5 text-sm leading-snug text-foreground"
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
                className="shrink-0 rounded p-0.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:pointer-events-none"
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
            if (!disabled) setOpen(true);
          }}
          onChange={(event) => {
            setQuery(event.currentTarget.value);
            setActiveIndex(0);
            if (!open) setOpen(true);
          }}
          onKeyDown={handleKeyDown}
          className="min-w-24 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-muted-foreground disabled:cursor-not-allowed"
        />

        {loading ? <Spinner className="size-3.5 shrink-0" /> : null}
      </div>

      {!disabled && open ? (
        <div
          role="listbox"
          aria-label={`${ariaLabel} 选项`}
          className="absolute left-0 right-0 top-full z-40 mt-1 max-h-56 overflow-y-auto rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg"
        >
          {loading && rows.length === 0 ? (
            <div className="flex items-center justify-center gap-2 px-3 py-3 text-sm text-muted-foreground">
              <Spinner className="size-3.5" />
              <span>加载中…</span>
            </div>
          ) : rows.length === 0 ? (
            <div className="px-3 py-2.5 text-sm text-muted-foreground">{emptyText}</div>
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
                  onMouseDown={(event) => {
                    // Prevent input blur before click registers.
                    event.preventDefault();
                  }}
                  onMouseEnter={() => setActiveIndex(idx)}
                  onClick={() => toggleValue(row.value)}
                  className={cn(
                    "flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-sm transition-colors",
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
                          "flex size-4 shrink-0 items-center justify-center rounded border",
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
                        <span className="shrink-0 rounded bg-secondary px-1.5 py-0.5 text-xs text-muted-foreground">
                          {row.badge}
                        </span>
                      ) : null}
                      {row.count !== undefined ? (
                        <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground">
                          {row.count}
                        </span>
                      ) : row.sublabel ? (
                        <span className="max-w-32 shrink-0 truncate font-mono text-xs text-muted-foreground">
                          {row.sublabel}
                        </span>
                      ) : null}
                    </>
                  )}
                </button>
              );
            })
          )}
        </div>
      ) : null}
    </div>
  );
}
