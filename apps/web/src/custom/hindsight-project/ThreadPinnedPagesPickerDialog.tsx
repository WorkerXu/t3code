/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom thread pinned knowledge pages picker dialog */
import { AlertCircleIcon, BookOpenIcon, FolderIcon, SearchIcon, XIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";

import { Button } from "../../components/ui/button";
import { CheckboxMark } from "../../components/ui/checkbox";
import { Input } from "../../components/ui/input";
import { Spinner } from "../../components/ui/spinner";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../components/ui/tooltip";
import {
  fetchProjectCustomPages,
  type ProjectCustomTreeNodeData,
  type ThreadPinnedKnowledgeItemRefData,
} from "./api";

function selectionKey(kind: "page" | "folder", id: string): string {
  return `${kind}\0${id}`;
}

function nodeMatchesQuery(node: ProjectCustomTreeNodeData, lowerQuery: string): boolean {
  if (!lowerQuery) return true;
  if (node.name.toLowerCase().includes(lowerQuery)) return true;
  if (node.folderPath.toLowerCase().includes(lowerQuery)) return true;
  if ((node.consultScenario ?? "").toLowerCase().includes(lowerQuery)) return true;
  return false;
}

function filterTreeNodes(
  nodes: readonly ProjectCustomTreeNodeData[],
  lowerQuery: string,
): ProjectCustomTreeNodeData[] {
  if (!lowerQuery) return [...nodes];
  const out: ProjectCustomTreeNodeData[] = [];
  for (const node of nodes) {
    if (node.kind === "page") {
      if (nodeMatchesQuery(node, lowerQuery)) out.push(node);
      continue;
    }
    const filteredChildren = filterTreeNodes(node.children, lowerQuery);
    if (nodeMatchesQuery(node, lowerQuery) || filteredChildren.length > 0) {
      out.push({
        ...node,
        children: filteredChildren,
      });
    }
  }
  return out;
}

function indexTreeNodes(
  nodes: readonly ProjectCustomTreeNodeData[],
  out = new Map<string, { readonly name: string; readonly folderPath: string }>(),
): Map<string, { readonly name: string; readonly folderPath: string }> {
  for (const node of nodes) {
    out.set(selectionKey(node.kind, node.id), {
      name: node.name,
      folderPath: node.folderPath,
    });
    if (node.kind === "folder") {
      indexTreeNodes(node.children, out);
    }
  }
  return out;
}

interface ThreadPinnedPagesPickerDialogProps {
  readonly environmentId: string;
  readonly bankId: string;
  readonly workspaceRoot: string;
  readonly initialItems: readonly ThreadPinnedKnowledgeItemRefData[];
  readonly saving: boolean;
  readonly saveError: string | null;
  readonly onClose: () => void;
  readonly onSave: (items: readonly ThreadPinnedKnowledgeItemRefData[]) => Promise<void>;
}

export function ThreadPinnedPagesPickerDialog({
  environmentId,
  bankId,
  workspaceRoot,
  initialItems,
  saving,
  saveError,
  onClose,
  onSave,
}: ThreadPinnedPagesPickerDialogProps) {
  const [reloadNonce, setReloadNonce] = useState(0);
  const requestKey = `${environmentId}\0${bankId}\0${workspaceRoot}\0${String(reloadNonce)}`;
  const [loadState, setLoadState] = useState<{
    readonly key: string;
    readonly tree: readonly ProjectCustomTreeNodeData[];
    readonly error: string | null;
  } | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedMap, setSelectedMap] = useState<
    ReadonlyMap<string, ThreadPinnedKnowledgeItemRefData>
  >(() => {
    const map = new Map<string, ThreadPinnedKnowledgeItemRefData>();
    for (const item of initialItems) {
      map.set(selectionKey(item.kind, item.id), item);
    }
    return map;
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches the project custom knowledge page tree when the picker opens or reloads
  useEffect(() => {
    const controller = new AbortController();
    void fetchProjectCustomPages({
      environmentId,
      bankId,
      workspaceRoot,
      signal: controller.signal,
    })
      .then((res) => {
        if (controller.signal.aborted) return;
        setLoadState({
          key: requestKey,
          tree: res.tree,
          error: null,
        });
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        if (err instanceof DOMException && err.name === "AbortError") return;
        setLoadState({
          key: requestKey,
          tree: [],
          error: err instanceof Error ? err.message : "读取知识页目录失败。",
        });
      });
    return () => {
      controller.abort();
    };
  }, [environmentId, bankId, workspaceRoot, requestKey]);

  const loading = loadState === null || loadState.key !== requestKey;
  const loadError = loadState?.key === requestKey ? loadState.error : null;
  const tree = loadState?.tree ?? [];
  const lowerQuery = searchQuery.trim().toLowerCase();
  const visibleTree = filterTreeNodes(tree, lowerQuery);
  const nodeMetaIndex = indexTreeNodes(tree);

  const toggleNode = (node: ProjectCustomTreeNodeData) => {
    if (saving) return;
    const key = selectionKey(node.kind, node.id);
    setSelectedMap((prev) => {
      const next = new Map(prev);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.set(key, {
          kind: node.kind,
          id: node.id,
          lastKnownName: node.name,
          ...(node.folderPath ? { lastKnownFolderPath: node.folderPath } : {}),
        });
      }
      return next;
    });
  };

  const handleSave = () => {
    if (saving) return;
    const items: ThreadPinnedKnowledgeItemRefData[] = [];
    for (const [key, ref] of selectedMap.entries()) {
      const meta = nodeMetaIndex.get(key);
      if (meta) {
        items.push({
          kind: ref.kind,
          id: ref.id,
          lastKnownName: meta.name,
          ...(meta.folderPath ? { lastKnownFolderPath: meta.folderPath } : {}),
        });
      } else {
        items.push(ref);
      }
    }
    void onSave(items);
  };

  const renderNodes = (nodes: readonly ProjectCustomTreeNodeData[], depth: number) =>
    nodes.map((node) => {
      const key = selectionKey(node.kind, node.id);
      const checked = selectedMap.has(key);
      const scenario = node.consultScenario?.trim() ?? "";
      const paddingLeft = depth * 18 + 10;

      return (
        <div key={key}>
          <button
            type="button"
            role="checkbox"
            aria-checked={checked}
            data-picker-item-kind={node.kind}
            data-picker-item-id={node.id}
            disabled={saving}
            onClick={() => toggleNode(node)}
            style={{ paddingLeft: `${String(paddingLeft)}px` }}
            className="flex w-full items-center gap-2 rounded-md py-1.5 pr-2.5 text-left transition-colors hover:bg-accent/50 disabled:opacity-60"
          >
            <CheckboxMark checked={checked} />
            {node.kind === "folder" ? (
              <FolderIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
            ) : (
              <BookOpenIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
            )}
            <span className="min-w-0 flex-1 truncate text-sm text-foreground">{node.name}</span>
            {scenario ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <span className="max-w-44 shrink-0 truncate rounded bg-secondary/80 px-1.5 py-0.5 text-xs text-muted-foreground">
                      {scenario}
                    </span>
                  }
                />
                <TooltipPopup side="top">{scenario}</TooltipPopup>
              </Tooltip>
            ) : null}
          </button>
          {node.kind === "folder" && node.children.length > 0 ? (
            <div>{renderNodes(node.children, depth + 1)}</div>
          ) : null}
        </div>
      );
    });

  return createPortal(
    <div
      data-thread-pinned-picker-dialog="true"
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
        aria-label="添加常驻知识页"
        className="flex max-h-[80vh] w-full max-w-lg animate-step-in flex-col overflow-hidden rounded-xl border border-border bg-card text-card-foreground shadow-xl"
      >
        <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-2.5">
          <h2 className="text-sm font-semibold">添加常驻知识页</h2>
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            disabled={saving}
            onClick={onClose}
            aria-label="关闭"
          >
            <XIcon className="size-4" />
          </Button>
        </div>

        <div className="border-b border-border/70 px-4 py-2.5">
          <div className="flex items-center gap-2">
            <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
            <div className="min-w-0 flex-1">
              <Input
                size="sm"
                autoFocus
                aria-label="搜索知识页或目录"
                value={searchQuery}
                disabled={saving}
                onChange={(event) => setSearchQuery(event.currentTarget.value)}
                placeholder="搜索页面、目录或查阅场景…"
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
        </div>

        <div className="min-h-48 flex-1 overflow-y-auto px-2 py-2">
          {loading ? (
            <div className="flex items-center justify-center py-10">
              <Spinner className="size-4" />
            </div>
          ) : loadError ? (
            <div
              role="alert"
              className="mx-2 flex items-center justify-between gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
            >
              <div className="flex min-w-0 items-center gap-2">
                <AlertCircleIcon className="size-3.5 shrink-0" />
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
          ) : tree.length === 0 ? (
            <div className="py-10 text-center text-xs text-muted-foreground">暂无自定义知识页</div>
          ) : visibleTree.length === 0 ? (
            <div className="py-10 text-center text-xs text-muted-foreground">无匹配项</div>
          ) : (
            <div className="space-y-0.5">{renderNodes(visibleTree, 0)}</div>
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

        <div className="flex items-center justify-between gap-2 border-t border-border px-4 py-2.5">
          <span
            data-picker-selected-count="true"
            className="text-xs tabular-nums text-muted-foreground"
          >
            已选 {selectedMap.size} 项
          </span>
          <div className="flex items-center gap-2">
            <Button type="button" size="xs" variant="ghost" disabled={saving} onClick={onClose}>
              取消
            </Button>
            <Button type="button" size="xs" disabled={saving || loading} onClick={handleSave}>
              {saving ? <Spinner className="size-3" /> : null}
              保存
            </Button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
