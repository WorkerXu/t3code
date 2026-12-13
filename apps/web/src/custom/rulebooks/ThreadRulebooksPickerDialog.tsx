/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom workbench rulebooks UI */
import { useNavigate } from "@tanstack/react-router";
import { AlertCircleIcon, BookCheckIcon, ExternalLinkIcon, SearchIcon, XIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";

import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { CheckboxMark } from "../../components/ui/checkbox";
import { Input } from "../../components/ui/input";
import { Spinner } from "../../components/ui/spinner";
import { cn } from "../../lib/utils";
import {
  fetchRulebooksOverview,
  isRulebooksAbortError,
  type ResolvedThreadRulebookItem,
  type RulebooksOverviewResponse,
} from "./api";

interface ThreadRulebooksPickerDialogProps {
  readonly environmentId: string;
  readonly resolvedItems: readonly ResolvedThreadRulebookItem[];
  readonly initialPinnedPackIds: readonly string[];
  readonly initialSuppressedPackIds: readonly string[];
  readonly saving: boolean;
  readonly saveError: string | null;
  readonly onClose: () => void;
  readonly onSave: (overrides: {
    readonly pinnedPackIds: readonly string[];
    readonly suppressedPackIds: readonly string[];
  }) => Promise<void>;
}

interface OverviewLoadState {
  readonly key: string;
  readonly overview: RulebooksOverviewResponse | null;
  readonly error: string | null;
}

function inheritedLabel(item: ResolvedThreadRulebookItem): string {
  if (item.source === "repo") {
    const first = item.matchedRepos[0];
    return first ? `仓库 · ${first}` : "仓库";
  }
  return "项目";
}

export function ThreadRulebooksPickerDialog({
  environmentId,
  resolvedItems,
  initialPinnedPackIds,
  initialSuppressedPackIds,
  saving,
  saveError,
  onClose,
  onSave,
}: ThreadRulebooksPickerDialogProps) {
  const navigate = useNavigate();
  const [reloadNonce, setReloadNonce] = useState(0);
  const [loadState, setLoadState] = useState<OverviewLoadState | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedGroup, setSelectedGroup] = useState("all");

  const [pinnedIds, setPinnedIds] = useState<readonly string[]>(() => [...initialPinnedPackIds]);
  const [suppressedIds, setSuppressedIds] = useState<readonly string[]>(() => [
    ...initialSuppressedPackIds,
  ]);

  const requestKey = `${environmentId}\0${String(reloadNonce)}`;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads local rulebook catalog when the thread rulebooks picker opens
  useEffect(() => {
    const controller = new AbortController();
    void fetchRulebooksOverview(environmentId, controller.signal)
      .then((overview) => {
        if (controller.signal.aborted) return;
        setLoadState({ key: requestKey, overview, error: null });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted || isRulebooksAbortError(error)) return;
        setLoadState({
          key: requestKey,
          overview: null,
          error: error instanceof Error ? error.message : "读取规范库目录失败。",
        });
      });
    return () => {
      controller.abort();
    };
  }, [environmentId, requestKey]);

  const loading = loadState === null || loadState.key !== requestKey;
  const loadError = loadState?.key === requestKey ? loadState.error : null;
  const overview = loadState?.key === requestKey ? loadState.overview : null;

  const inheritedByPackId = new Map<string, ResolvedThreadRulebookItem>();
  for (const item of resolvedItems) {
    if (item.source === "repo" || item.source === "project") {
      inheritedByPackId.set(item.pack.id, item);
    }
  }

  const packs = overview?.packs ?? [];
  const groups = overview?.groups ?? [];
  const lowerQuery = searchQuery.trim().toLowerCase();
  const visiblePacks = packs.filter((pack) => {
    if (selectedGroup !== "all" && pack.group !== selectedGroup) return false;
    if (!lowerQuery) return true;
    return (
      pack.title.toLowerCase().includes(lowerQuery) ||
      pack.id.toLowerCase().includes(lowerQuery) ||
      pack.description.toLowerCase().includes(lowerQuery)
    );
  });

  const isPackActive = (packId: string): boolean => {
    if (inheritedByPackId.has(packId)) {
      return !suppressedIds.includes(packId);
    }
    return pinnedIds.includes(packId);
  };

  const togglePack = (packId: string) => {
    if (saving) return;
    if (inheritedByPackId.has(packId)) {
      setSuppressedIds((prev) =>
        prev.includes(packId) ? prev.filter((id) => id !== packId) : [...prev, packId],
      );
      return;
    }
    setPinnedIds((prev) =>
      prev.includes(packId) ? prev.filter((id) => id !== packId) : [...prev, packId],
    );
  };

  const activeTotalCount = packs.filter((pack) => isPackActive(pack.id)).length;

  const handleOpenRulebooksCenter = () => {
    onClose();
    void navigate({ to: "/rulebooks" });
  };

  return createPortal(
    <div
      data-thread-rulebooks-picker-dialog="true"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !saving) {
          onClose();
        }
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !saving) {
          event.preventDefault();
          onClose();
        }
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="管理本对话生效规范"
        className="flex max-h-[82vh] w-full max-w-lg flex-col overflow-hidden rounded-xl border border-border bg-card text-card-foreground shadow-xl"
      >
        <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-2.5">
          <div className="flex min-w-0 items-center gap-2">
            <BookCheckIcon className="size-4 shrink-0 text-primary" aria-hidden="true" />
            <h2 className="truncate text-sm font-semibold">临时加挂或屏蔽规范包</h2>
          </div>
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            disabled={saving}
            aria-label="关闭"
            onClick={onClose}
          >
            <XIcon className="size-4" />
          </Button>
        </div>

        <div className="space-y-2 border-b border-border/70 px-4 py-2.5">
          <div className="flex items-center gap-2">
            <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            <div className="min-w-0 flex-1">
              <Input
                size="sm"
                autoFocus
                aria-label="搜索规范包"
                value={searchQuery}
                disabled={saving}
                onChange={(event) => setSearchQuery(event.currentTarget.value)}
                placeholder="搜索规范标题、ID 或适用场景…"
              />
            </div>
            {searchQuery.length > 0 ? (
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-label="清空搜索"
                onClick={() => setSearchQuery("")}
              >
                <XIcon className="size-3.5" />
              </Button>
            ) : null}
          </div>

          {groups.length > 0 ? (
            <div className="flex flex-wrap items-center gap-1">
              <button
                type="button"
                onClick={() => setSelectedGroup("all")}
                className={cn(
                  "rounded-md px-2 py-0.5 text-2xs transition-colors",
                  selectedGroup === "all"
                    ? "bg-accent font-medium text-accent-foreground"
                    : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
                )}
              >
                全部
              </button>
              {groups.map((group) => (
                <button
                  key={group.id}
                  type="button"
                  onClick={() => setSelectedGroup(group.id)}
                  className={cn(
                    "rounded-md px-2 py-0.5 text-2xs transition-colors",
                    selectedGroup === group.id
                      ? "bg-accent font-medium text-accent-foreground"
                      : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
                  )}
                >
                  {group.label}
                </button>
              ))}
            </div>
          ) : null}
        </div>

        <div className="min-h-48 flex-1 overflow-y-auto px-2 py-2">
          {loading ? (
            <div className="flex items-center justify-center py-10">
              <Spinner size="sm" aria-hidden="true" />
            </div>
          ) : loadError ? (
            <div
              role="alert"
              className="mx-2 flex items-center justify-between gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
            >
              <div className="flex min-w-0 items-center gap-2">
                <AlertCircleIcon className="size-3.5 shrink-0" aria-hidden="true" />
                <span className="truncate">{loadError}</span>
              </div>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={() => setReloadNonce((n) => n + 1)}
              >
                重试
              </Button>
            </div>
          ) : packs.length === 0 ? (
            <div className="py-10 text-center text-xs text-muted-foreground">
              规范库中暂无规范包，可前往规范与技能中心创建
            </div>
          ) : visiblePacks.length === 0 ? (
            <div className="py-10 text-center text-xs text-muted-foreground">无匹配规范包</div>
          ) : (
            <div className="space-y-0.5">
              {visiblePacks.map((pack) => {
                const inherited = inheritedByPackId.get(pack.id);
                const checked = isPackActive(pack.id);
                return (
                  <button
                    key={pack.id}
                    type="button"
                    role="checkbox"
                    aria-checked={checked}
                    data-rulebooks-picker-pack-id={pack.id}
                    disabled={saving}
                    onClick={() => togglePack(pack.id)}
                    className="flex w-full items-start gap-2 rounded-md px-2.5 py-2 text-left transition-colors hover:bg-accent/50 disabled:opacity-60"
                  >
                    <span className="mt-0.5 shrink-0">
                      <CheckboxMark checked={checked} />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-1.5">
                        <span className="min-w-0 truncate text-xs font-medium text-foreground">
                          {pack.title}
                        </span>
                        <span className="shrink-0 font-mono text-2xs text-muted-foreground">
                          {pack.id}
                        </span>
                      </span>
                      {pack.description ? (
                        <span className="mt-0.5 block truncate text-2xs text-muted-foreground">
                          {pack.description}
                        </span>
                      ) : null}
                    </span>
                    {inherited ? (
                      <Badge variant={checked ? "secondary" : "outline"} size="sm">
                        {checked ? inheritedLabel(inherited) : "已屏蔽"}
                      </Badge>
                    ) : checked ? (
                      <Badge variant="info" size="sm">
                        手动
                      </Badge>
                    ) : null}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {saveError ? (
          <div
            role="alert"
            className="mx-4 mb-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
          >
            {saveError}
          </div>
        ) : null}

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border px-4 py-2.5">
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={saving}
            data-rulebooks-picker-manage="true"
            onClick={handleOpenRulebooksCenter}
          >
            <ExternalLinkIcon className="size-3.5" />
            管理规范库
          </Button>
          <div className="flex items-center gap-2">
            <span
              data-rulebooks-picker-count="true"
              className="text-xs tabular-nums text-muted-foreground"
            >
              生效 {activeTotalCount} 项
            </span>
            <Button type="button" size="xs" variant="ghost" disabled={saving} onClick={onClose}>
              取消
            </Button>
            <Button
              type="button"
              size="xs"
              disabled={saving || loading}
              onClick={() =>
                void onSave({
                  pinnedPackIds: pinnedIds,
                  suppressedPackIds: suppressedIds,
                })
              }
            >
              {saving ? <Spinner size="xs" aria-hidden="true" /> : null}
              保存
            </Button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
