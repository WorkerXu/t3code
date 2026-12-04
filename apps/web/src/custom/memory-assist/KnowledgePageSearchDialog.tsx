/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom workbench Hindsight native knowledge page search dialog */
import {
  AlertCircleIcon,
  BookOpenIcon,
  CheckIcon,
  DatabaseIcon,
  FileTextIcon,
  RefreshCwIcon,
  SearchIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Spinner } from "../../components/ui/spinner";
import { Switch } from "../../components/ui/switch";
import {
  WorkbenchApiError,
  searchMemoryPages,
  type MemoryPageSearchItemData,
  type MemoryPagesResponseData,
} from "../workbench/api";
import {
  MemoryDetailDialog,
  detailFromSelectedItem,
  type MemoryDetailRecord,
} from "./MemoryDetailDialog";
import {
  formatMemoryTimestamp,
  selectItemFromMemoryPage,
  useDraftSelectedMemories,
  useMemoryAssistStore,
  useMemoryBanks,
  useMemoryPrefs,
} from "./memoryAssistStore";

const SEARCH_DEBOUNCE_MS = 250;

function nonCustomPageBadge(item: MemoryPageSearchItemData): string | null {
  if (item.isCustom) return null;
  if (item.folderPath.toLowerCase().startsWith("initiatives")) {
    return "特性";
  }
  return "内置";
}

export interface KnowledgePageSearchDialogProps {
  readonly draftKey: string;
  readonly environmentId: string;
  readonly projectCwd: string | null;
  readonly onClose: () => void;
}

export function KnowledgePageSearchDialog({
  draftKey,
  environmentId,
  projectCwd,
  onClose,
}: KnowledgePageSearchDialogProps) {
  const prefs = useMemoryPrefs();
  const { banks, status: banksStatus, error: banksError } = useMemoryBanks();
  const selectedItems = useDraftSelectedMemories(draftKey);
  const setBankId = useMemoryAssistStore((state) => state.setBankId);
  const ensureBanks = useMemoryAssistStore((state) => state.ensureBanks);
  const toggleItem = useMemoryAssistStore((state) => state.toggleItem);
  const clearPagesFromDraft = useMemoryAssistStore((state) => state.clearPagesFromDraft);

  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [customOnly, setCustomOnly] = useState(false);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [detailTarget, setDetailTarget] = useState<MemoryDetailRecord | null>(null);

  const [responseState, setResponseState] = useState<{
    readonly key: string;
    readonly data: MemoryPagesResponseData | null;
    readonly error: string | null;
  } | null>(null);

  const debounceTimerRef = useRef<number | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- ensures available Hindsight banks are loaded and defaults to current project bank
  useEffect(() => {
    void ensureBanks(environmentId, { projectCwd });
  }, [environmentId, projectCwd, ensureBanks]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- debounces non-empty search query changes by 250ms before querying Hindsight hybrid page search
  useEffect(() => {
    const trimmed = query.trim();
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    if (trimmed.length === 0 || trimmed === debouncedQuery) return;
    debounceTimerRef.current = window.setTimeout(() => {
      debounceTimerRef.current = null;
      setDebouncedQuery(trimmed);
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
    };
  }, [query, debouncedQuery]);

  const effectiveBankId = prefs.bankId;
  const canQuery = Boolean(effectiveBankId || projectCwd);
  const requestKey = canQuery
    ? `${environmentId}\0${effectiveBankId ?? ""}\0${projectCwd ?? ""}\0${debouncedQuery}\0${String(customOnly)}\0${String(reloadNonce)}`
    : "";

  const loading = Boolean(requestKey) && responseState?.key !== requestKey;
  const responseData = responseState?.key === requestKey ? responseState.data : null;
  const error = responseState?.key === requestKey ? responseState.error : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches custom page list or native Hindsight hybrid search results with request cancellation
  useEffect(() => {
    if (!requestKey) return;
    const controller = new AbortController();
    void searchMemoryPages(
      environmentId,
      {
        ...(effectiveBankId ? { bankId: effectiveBankId } : {}),
        ...(projectCwd ? { projectCwd } : {}),
        q: debouncedQuery,
        customOnly,
      },
      controller.signal,
    )
      .then((loaded) => {
        if (controller.signal.aborted) return;
        setResponseState({ key: requestKey, data: loaded, error: null });
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        if (err instanceof DOMException && err.name === "AbortError") return;
        const message = err instanceof WorkbenchApiError ? err.message : "搜索知识页失败，请重试。";
        setResponseState({ key: requestKey, data: null, error: message });
      });
    return () => {
      controller.abort();
    };
  }, [requestKey, environmentId, effectiveBankId, projectCwd, debouncedQuery, customOnly]);

  const handleImmediateSearch = () => {
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    const trimmed = query.trim();
    if (trimmed === debouncedQuery) {
      setReloadNonce((n) => n + 1);
    } else {
      setDebouncedQuery(trimmed);
    }
  };

  const selectedPageCount = selectedItems.filter((item) => item.ref.kind === "page").length;
  const selectedKeys = new Set(selectedItems.map((item) => item.key));
  const resolvedBankId = responseData?.bankId ?? effectiveBankId ?? "";
  const items = responseData?.items ?? [];

  return createPortal(
    <div
      data-knowledge-page-search-dialog="true"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4"
      onMouseDown={(event) => {
        if (detailTarget !== null) return;
        if (event.target === event.currentTarget) onClose();
      }}
      onKeyDown={(event) => {
        if (detailTarget !== null) return;
        if (event.key === "Escape") {
          event.preventDefault();
          onClose();
          return;
        }
        if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
          event.preventDefault();
          onClose();
        }
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="搜索知识页"
        className="flex h-[min(86dvh,760px)] w-full max-w-3xl animate-step-in flex-col overflow-hidden rounded-xl border border-border bg-card text-card-foreground shadow-xl"
      >
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-4 py-3">
          <div className="flex items-center gap-2">
            <BookOpenIcon className="size-4 text-primary" />
            <h2 className="text-base font-semibold">搜索知识页</h2>
          </div>
          <Button type="button" size="icon-xs" variant="ghost" onClick={onClose} aria-label="关闭">
            <XIcon className="size-4" />
          </Button>
        </div>

        <div className="shrink-0 space-y-2.5 border-b border-border/70 px-4 py-3">
          <div className="flex items-center gap-2">
            {loading ? (
              <Spinner className="size-4 shrink-0" />
            ) : (
              <SearchIcon className="size-4 shrink-0 text-muted-foreground" />
            )}
            <Input
              autoFocus
              aria-label="搜索知识页关键词"
              value={query}
              onChange={(event) => {
                const next = event.currentTarget.value;
                setQuery(next);
                if (next.trim().length === 0) {
                  setDebouncedQuery("");
                }
              }}
              onKeyDown={(event) => {
                if (
                  event.key === "Enter" &&
                  !event.metaKey &&
                  !event.ctrlKey &&
                  !event.nativeEvent.isComposing
                ) {
                  event.preventDefault();
                  event.stopPropagation();
                  handleImmediateSearch();
                }
              }}
              placeholder="输入关键词搜索知识页标题或正文…"
              className="min-w-0 flex-1"
            />
            {query.length > 0 ? (
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-label="清空搜索"
                onClick={() => {
                  setQuery("");
                  setDebouncedQuery("");
                }}
              >
                <XIcon className="size-3.5" />
              </Button>
            ) : null}
            <Button type="button" size="xs" variant="outline" onClick={handleImmediateSearch}>
              搜索
            </Button>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
            <div className="flex min-w-0 flex-1 items-center gap-1.5">
              <DatabaseIcon className="size-3.5 shrink-0 text-muted-foreground" />
              <select
                aria-label="选择记忆库"
                value={prefs.bankId ?? ""}
                onChange={(event) => setBankId(event.target.value || null)}
                className="h-8 min-w-36 max-w-60 flex-1 rounded-md border border-border bg-background px-2.5 text-sm text-foreground outline-none focus:border-primary"
              >
                {banks.length === 0 ? (
                  <option value="">
                    {banksStatus === "loading" ? "加载记忆库…" : "暂无记忆库"}
                  </option>
                ) : null}
                {banks.map((bank) => (
                  <option key={bank.bankId} value={bank.bankId}>
                    {bank.bankId}（{bank.factCount}）
                  </option>
                ))}
              </select>
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                disabled={banksStatus === "loading" || loading}
                onClick={() => {
                  void ensureBanks(environmentId, { projectCwd, force: true });
                  setReloadNonce((n) => n + 1);
                }}
                aria-label="刷新知识页列表"
              >
                {banksStatus === "loading" ? (
                  <Spinner className="size-3.5" />
                ) : (
                  <RefreshCwIcon className="size-3.5" />
                )}
              </Button>
            </div>

            <div className="flex shrink-0 items-center gap-2">
              <span className="text-sm text-muted-foreground">仅自定义页</span>
              <Switch
                checked={customOnly}
                aria-label="仅自定义页"
                onCheckedChange={(checked) => setCustomOnly(Boolean(checked))}
              />
            </div>
          </div>

          {banksError ? (
            <div className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">
              {banksError}
            </div>
          ) : null}

          {error ? (
            <div
              role="alert"
              className="flex items-center justify-between gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive"
            >
              <div className="flex min-w-0 items-center gap-2">
                <AlertCircleIcon className="size-4 shrink-0" />
                <span className="truncate">{error}</span>
              </div>
              <button
                type="button"
                onClick={() => setReloadNonce((n) => n + 1)}
                className="shrink-0 font-medium hover:underline"
              >
                重试
              </button>
            </div>
          ) : null}
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3.5">
          {!canQuery ? (
            <div className="py-16 text-center text-sm text-muted-foreground">
              请先选择一个记忆库
            </div>
          ) : loading && items.length === 0 ? (
            <div className="flex items-center justify-center py-16">
              <Spinner className="size-5" />
            </div>
          ) : items.length === 0 ? (
            <div
              data-page-search-empty="true"
              className="py-16 text-center text-sm text-muted-foreground"
            >
              {debouncedQuery.length > 0 ? "未找到匹配的知识页" : "当前记忆库暂无自定义知识页"}
            </div>
          ) : (
            <div className="space-y-2">
              <div className="flex items-center justify-between text-xs text-muted-foreground">
                <span>
                  {responseData?.mode === "search"
                    ? `共命中 ${String(items.length)} 个知识页`
                    : `自定义知识页（${String(items.length)}）`}
                </span>
              </div>
              {items.map((item) => {
                const selectedItem = selectItemFromMemoryPage(resolvedBankId, item);
                const checked = selectedKeys.has(selectedItem.key);
                const badge = nonCustomPageBadge(item);
                const updated = formatMemoryTimestamp(item.updatedAt);

                return (
                  <div
                    key={item.pageId}
                    data-page-search-item={item.pageId}
                    className={`rounded-lg border px-3.5 py-2.5 transition-colors ${
                      checked
                        ? "border-primary/45 bg-primary/8"
                        : "border-border/70 bg-background/60 hover:bg-accent/30"
                    }`}
                  >
                    <div className="flex items-start gap-2.5">
                      <button
                        type="button"
                        aria-label={checked ? `取消选择 ${item.name}` : `选择 ${item.name}`}
                        onClick={() => toggleItem(draftKey, selectedItem)}
                        className={`mt-0.5 flex size-4 shrink-0 items-center justify-center rounded border transition-colors ${
                          checked
                            ? "border-primary bg-primary text-primary-foreground"
                            : "border-border bg-background hover:border-primary/60"
                        }`}
                      >
                        {checked ? <CheckIcon className="size-3" /> : null}
                      </button>
                      <button
                        type="button"
                        onClick={() => setDetailTarget(detailFromSelectedItem(selectedItem))}
                        className="min-w-0 flex-1 text-left"
                      >
                        <div className="flex flex-wrap items-center gap-1.5 text-sm font-medium text-foreground">
                          <FileTextIcon className="size-3.5 shrink-0 text-primary" />
                          <span className="truncate">{item.name}</span>
                          {item.folderPath ? (
                            <span className="shrink-0 rounded bg-secondary px-1.5 py-0.5 text-xs font-normal text-muted-foreground">
                              {item.folderPath}
                            </span>
                          ) : null}
                          {badge ? (
                            <span
                              data-page-search-kind-badge={badge}
                              className="shrink-0 rounded bg-secondary px-1.5 py-0.5 text-xs font-normal text-foreground/80"
                            >
                              {badge}
                            </span>
                          ) : null}
                          {item.score !== null ? (
                            <span className="ml-auto shrink-0 font-mono text-xs tabular-nums text-muted-foreground">
                              相关度 {Math.round(item.score * 100)}%
                            </span>
                          ) : null}
                          {updated ? (
                            <span
                              className={`${item.score === null ? "ml-auto" : ""} shrink-0 text-xs tabular-nums text-muted-foreground`}
                            >
                              {updated}
                            </span>
                          ) : null}
                        </div>
                        {item.snippet ? (
                          <p
                            data-page-search-snippet={item.pageId}
                            className="mt-1.5 line-clamp-3 whitespace-pre-wrap break-words text-sm leading-relaxed text-muted-foreground"
                          >
                            {item.snippet}
                          </p>
                        ) : null}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-border px-4 py-3 text-sm">
          <span className="tabular-nums text-muted-foreground">
            已选 <strong className="text-foreground">{selectedPageCount}</strong> 个知识页
          </span>
          <div className="flex items-center gap-2">
            {selectedPageCount > 0 ? (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={() => clearPagesFromDraft(draftKey)}
              >
                清空已选知识页
              </Button>
            ) : null}
            <Button type="button" size="xs" onClick={onClose}>
              完成
            </Button>
          </div>
        </div>
      </div>

      {detailTarget ? (
        <MemoryDetailDialog
          key={detailTarget.selectedItem.key}
          draftKey={draftKey}
          environmentId={environmentId}
          detail={detailTarget}
          onClose={() => setDetailTarget(null)}
        />
      ) : null}
    </div>,
    document.body,
  );
}
