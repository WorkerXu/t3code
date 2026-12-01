/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom workbench memory picker */
import {
  BrainIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  PinIcon,
  RefreshCwIcon,
  SearchIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";

import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Spinner } from "../../components/ui/spinner";
import { WorkbenchApiError, fetchMemoryList, type MagpieMemoryItemData } from "../workbench/api";
import {
  MAX_SELECTED_MEMORIES_PER_DRAFT,
  MEMORY_KIND_LABELS,
  MEMORY_ORIGIN_LABELS,
  formatMemoryUpdatedTime,
} from "./memoryAssistStore";

type ScopeFilter = "all" | "current" | "global";

export interface MemoryPickerDialogProps {
  readonly environmentId: string;
  readonly projectCwd: string | null;
  readonly initialSelected: readonly MagpieMemoryItemData[];
  readonly onConfirm: (memories: readonly MagpieMemoryItemData[]) => void;
  readonly onClose: () => void;
}

export function MemoryPickerDialog({
  environmentId,
  projectCwd,
  initialSelected,
  onConfirm,
  onClose,
}: MemoryPickerDialogProps) {
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [memories, setMemories] = useState<readonly MagpieMemoryItemData[]>([]);
  const [currentProjectKey, setCurrentProjectKey] = useState<string | null>(null);
  const [semanticEnabled, setSemanticEnabled] = useState(false);
  const [query, setQuery] = useState("");
  const [scopeFilter, setScopeFilter] = useState<ScopeFilter>("all");
  const [selectedIds, setSelectedIds] = useState<readonly string[]>(() =>
    initialSelected.map((entry) => entry.id),
  );
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [activeIndex, setActiveIndex] = useState(0);

  const loadMemories = async (refresh = false) => {
    if (refresh) setRefreshing(true);
    else setLoading(true);
    setError(null);
    try {
      const res = await fetchMemoryList(environmentId, { projectCwd, refresh });
      setMemories(res.memories);
      setCurrentProjectKey(res.currentProjectKey);
      setSemanticEnabled(res.semanticEnabled);
    } catch (err) {
      setError(err instanceof WorkbenchApiError ? err.message : "读取 Magpie 记忆失败。");
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads active Magpie memories when the picker dialog opens
  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    void fetchMemoryList(environmentId, { projectCwd }, controller.signal)
      .then((res) => {
        if (!active) return;
        setMemories(res.memories);
        setCurrentProjectKey(res.currentProjectKey);
        setSemanticEnabled(res.semanticEnabled);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (!active || controller.signal.aborted) return;
        setError(err instanceof WorkbenchApiError ? err.message : "读取 Magpie 记忆失败。");
        setLoading(false);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [environmentId, projectCwd]);

  const terms = query.trim().toLocaleLowerCase().split(/\s+/u).filter(Boolean);
  const filtered = memories.filter((memory) => {
    if (scopeFilter === "global" && memory.scope !== "global") return false;
    if (
      scopeFilter === "current" &&
      (!currentProjectKey || memory.scope !== `project:${currentProjectKey}`)
    ) {
      return false;
    }
    if (terms.length === 0) return true;
    const hay =
      `${memory.text}\n${memory.why}\n${MEMORY_KIND_LABELS[memory.kind]}\n${memory.scopeLabel}`.toLocaleLowerCase();
    return terms.every((term) => hay.includes(term));
  });

  const byId = new Map<string, MagpieMemoryItemData>();
  for (const memory of initialSelected) byId.set(memory.id, memory);
  for (const memory of memories) byId.set(memory.id, memory);

  const selectedSet = new Set(selectedIds);
  const clampedActiveIndex = filtered.length === 0 ? 0 : Math.min(activeIndex, filtered.length - 1);

  const toggleId = (id: string) => {
    setSelectedIds((prev) => {
      if (prev.includes(id)) return prev.filter((item) => item !== id);
      if (prev.length >= MAX_SELECTED_MEMORIES_PER_DRAFT) return prev;
      return [...prev, id];
    });
  };

  const toggleExpand = (id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleConfirm = () => {
    const picked = selectedIds
      .map((id) => byId.get(id))
      .filter((entry): entry is MagpieMemoryItemData => entry !== undefined);
    onConfirm(picked);
    onClose();
  };

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          onClose();
          return;
        }
        if (event.key === "ArrowDown" && filtered.length > 0) {
          event.preventDefault();
          setActiveIndex((prev) => (prev + 1) % filtered.length);
          return;
        }
        if (event.key === "ArrowUp" && filtered.length > 0) {
          event.preventDefault();
          setActiveIndex((prev) => (prev - 1 + filtered.length) % filtered.length);
          return;
        }
        const target = event.target as HTMLElement | null;
        const inInput = target?.tagName === "INPUT" || target?.tagName === "TEXTAREA";
        if (event.key === " " && !inInput && filtered[clampedActiveIndex]) {
          event.preventDefault();
          toggleId(filtered[clampedActiveIndex]!.id);
          return;
        }
        if (event.key === "Enter" && (event.metaKey || event.ctrlKey || !inInput)) {
          event.preventDefault();
          handleConfirm();
        }
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="选择 Magpie 记忆"
        className="flex max-h-[82vh] w-full max-w-2xl flex-col overflow-hidden rounded-xl border border-border bg-card text-card-foreground shadow-xl"
      >
        <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-3">
          <div className="flex items-center gap-2">
            <BrainIcon className="size-4 text-primary" />
            <h2 className="text-sm font-semibold">选择 Magpie 记忆</h2>
            <span className="rounded bg-secondary px-1.5 py-0.5 text-2xs text-muted-foreground">
              {memories.length} 条使用中
            </span>
            {semanticEnabled ? (
              <span className="rounded bg-primary/10 px-1.5 py-0.5 text-2xs text-primary">
                本地语义已就绪
              </span>
            ) : null}
          </div>
          <div className="flex items-center gap-1">
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={refreshing}
              onClick={() => void loadMemories(true)}
              aria-label="刷新记忆列表"
            >
              <RefreshCwIcon className={refreshing ? "size-3.5 animate-spin" : "size-3.5"} />
            </Button>
            <Button type="button" size="xs" variant="ghost" onClick={onClose} aria-label="关闭">
              <XIcon className="size-4" />
            </Button>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 border-b border-border/70 px-4 py-2.5">
          <div className="flex min-w-48 flex-1 items-center gap-2">
            <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" />
            <Input
              autoFocus
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                setActiveIndex(0);
              }}
              placeholder="搜索记忆正文、原因、类型或项目（空格分隔多关键词）"
            />
          </div>
          <div className="flex items-center gap-1 rounded-lg border border-border bg-secondary/40 p-0.5 text-xs">
            {(
              [
                { id: "all" as const, label: "全部项目" },
                ...(currentProjectKey ? [{ id: "current" as const, label: "当前项目" }] : []),
                { id: "global" as const, label: "全局" },
              ] satisfies ReadonlyArray<{ readonly id: ScopeFilter; readonly label: string }>
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => {
                  setScopeFilter(tab.id);
                  setActiveIndex(0);
                }}
                className={
                  scopeFilter === tab.id
                    ? "rounded-md bg-background px-2.5 py-1 font-medium text-foreground shadow-2xs"
                    : "rounded-md px-2.5 py-1 text-muted-foreground hover:text-foreground"
                }
              >
                {tab.label}
              </button>
            ))}
          </div>
        </div>

        <div className="min-h-60 flex-1 overflow-y-auto px-3 py-2">
          {loading ? (
            <div className="flex items-center justify-center gap-2 py-12 text-xs text-muted-foreground">
              <Spinner className="size-4" />
              正在读取 Magpie 记忆…
            </div>
          ) : error ? (
            <div className="flex flex-col items-center justify-center gap-2 py-12 text-xs text-destructive">
              <p>{error}</p>
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() => void loadMemories(true)}
              >
                重试
              </Button>
            </div>
          ) : filtered.length === 0 ? (
            <div className="py-12 text-center text-xs text-muted-foreground">
              {query.trim()
                ? "没有匹配的记忆，试试换个关键词或切换到「全部项目」。"
                : "当前范围下没有使用中的记忆。"}
            </div>
          ) : (
            <div className="space-y-1.5">
              {filtered.map((memory, index) => {
                const checked = selectedSet.has(memory.id);
                const expanded = expandedIds.has(memory.id);
                const isCurrentProject =
                  currentProjectKey !== null && memory.scope === `project:${currentProjectKey}`;
                const longText = memory.text.length > 90 || memory.text.includes("\n");
                const updatedLabel = formatMemoryUpdatedTime(memory.updated || memory.created);
                const disabled = !checked && selectedIds.length >= MAX_SELECTED_MEMORIES_PER_DRAFT;

                return (
                  <div
                    key={memory.id}
                    onMouseEnter={() => setActiveIndex(index)}
                    className={`rounded-lg border px-3 py-2 transition-colors ${
                      checked
                        ? "border-primary/45 bg-primary/8"
                        : index === clampedActiveIndex
                          ? "border-border bg-accent/45"
                          : "border-border/70 bg-background/60 hover:bg-accent/30"
                    }`}
                  >
                    <div className="flex items-start gap-2.5">
                      <button
                        type="button"
                        disabled={disabled}
                        aria-label={checked ? "取消选择该记忆" : "选择该记忆"}
                        onClick={() => toggleId(memory.id)}
                        className={`mt-0.5 flex size-4 shrink-0 items-center justify-center rounded border transition-colors ${
                          checked
                            ? "border-primary bg-primary text-primary-foreground"
                            : "border-border bg-background hover:border-primary/60"
                        } disabled:cursor-not-allowed disabled:opacity-40`}
                      >
                        {checked ? <CheckIcon className="size-3" /> : null}
                      </button>

                      <div className="min-w-0 flex-1">
                        <div className="mb-1 flex flex-wrap items-center gap-1.5 text-2xs">
                          <span className="rounded bg-secondary px-1.5 py-0.5 font-medium text-foreground">
                            {MEMORY_KIND_LABELS[memory.kind]}
                          </span>
                          <span
                            className={`rounded px-1.5 py-0.5 ${
                              isCurrentProject
                                ? "bg-primary/15 font-medium text-primary"
                                : memory.scope === "global"
                                  ? "bg-secondary/80 text-foreground"
                                  : "bg-muted text-muted-foreground"
                            }`}
                          >
                            {isCurrentProject
                              ? `当前项目 · ${memory.scopeLabel}`
                              : memory.scopeLabel}
                          </span>
                          {memory.pinned ? (
                            <span className="inline-flex items-center gap-0.5 rounded bg-warning-surface px-1.5 py-0.5 text-warning-foreground">
                              <PinIcon className="size-2.5" />
                              已置顶
                            </span>
                          ) : null}
                          <span className="text-muted-foreground">
                            {MEMORY_ORIGIN_LABELS[memory.origin]}
                          </span>
                          {updatedLabel ? (
                            <span className="ml-auto tabular-nums text-muted-foreground">
                              {updatedLabel}
                            </span>
                          ) : null}
                        </div>

                        <button
                          type="button"
                          disabled={disabled}
                          onClick={() => toggleId(memory.id)}
                          className="block w-full text-left text-xs leading-relaxed text-foreground disabled:cursor-not-allowed"
                        >
                          <p
                            className={
                              expanded
                                ? "whitespace-pre-wrap break-words"
                                : "line-clamp-2 whitespace-pre-wrap break-words"
                            }
                          >
                            {memory.text}
                          </p>
                        </button>

                        {memory.why && (expanded || memory.why.length <= 70) ? (
                          <p className="mt-1 text-2xs text-muted-foreground">原因：{memory.why}</p>
                        ) : null}

                        {longText || (memory.why && memory.why.length > 70) ? (
                          <button
                            type="button"
                            onClick={() => toggleExpand(memory.id)}
                            className="mt-1 inline-flex items-center gap-0.5 text-2xs text-primary hover:underline"
                          >
                            {expanded ? (
                              <>
                                收起
                                <ChevronUpIcon className="size-3" />
                              </>
                            ) : (
                              <>
                                展开全文
                                <ChevronDownIcon className="size-3" />
                              </>
                            )}
                          </button>
                        ) : null}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <div className="flex items-center justify-between gap-2 border-t border-border px-4 py-3 text-xs">
          <div className="text-muted-foreground">
            已选 <span className="font-medium text-foreground">{selectedIds.length}</span> /{" "}
            {MAX_SELECTED_MEMORIES_PER_DRAFT}{" "}
            条（默认附原文发送，发送前也可点「优化提示词」融合改写）
          </div>
          <div className="flex items-center gap-2">
            {selectedIds.length > 0 ? (
              <Button type="button" size="xs" variant="ghost" onClick={() => setSelectedIds([])}>
                清空
              </Button>
            ) : null}
            <Button type="button" size="xs" variant="outline" onClick={onClose}>
              取消
            </Button>
            <Button type="button" size="xs" onClick={handleConfirm}>
              确定
            </Button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
