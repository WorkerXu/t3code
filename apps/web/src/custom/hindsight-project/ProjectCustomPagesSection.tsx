/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom project knowledge pages and folders manager */
import {
  AlertCircleIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  DownloadIcon,
  EyeIcon,
  FilePlus2Icon,
  FileTextIcon,
  FolderIcon,
  FolderPlusIcon,
  PencilIcon,
  PinIcon,
  PlusIcon,
  RefreshCwIcon,
  SearchIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Spinner } from "../../components/ui/spinner";
import { Switch } from "../../components/ui/switch";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../components/ui/tooltip";
import {
  createProjectCustomFolder,
  deleteProjectCustomFolder,
  deleteProjectCustomPage,
  fetchProjectCustomPage,
  fetchProjectCustomPages,
  searchProjectCustomPages,
  updateProjectCustomFolder,
  updateProjectDefaultPinnedPages,
  type ProjectCustomFolderNodeData,
  type ProjectCustomPageSearchHitData,
  type ProjectCustomPageSummaryData,
  type ProjectCustomTreeNodeData,
  type ThreadPinnedKnowledgeItemRefData,
} from "./api";
import {
  ProjectCustomPageFormDialog,
  ProjectCustomPageViewDialog,
  downloadMarkdownFile,
  formatShortTimestamp,
  type FolderOption,
} from "./ProjectCustomPageDialog";
import { useThreadPinnedPagesStore } from "./threadPinnedPagesStore";

function collectFolderOptions(
  nodes: readonly ProjectCustomTreeNodeData[],
  excludeFolderId?: string,
  out: FolderOption[] = [],
): FolderOption[] {
  for (const node of nodes) {
    if (node.kind !== "folder") continue;
    if (excludeFolderId && node.id === excludeFolderId) continue;
    out.push({ id: node.id, label: node.folderPath });
    collectFolderOptions(node.children, excludeFolderId, out);
  }
  return out;
}

function countSubtreeItems(folder: ProjectCustomFolderNodeData): number {
  let count = 0;
  for (const child of folder.children) {
    count += 1;
    if (child.kind === "folder") {
      count += countSubtreeItems(child);
    }
  }
  return count;
}

function collectDefaultPinnedRefs(
  nodes: readonly ProjectCustomTreeNodeData[],
  out: ThreadPinnedKnowledgeItemRefData[] = [],
): ThreadPinnedKnowledgeItemRefData[] {
  for (const node of nodes) {
    if (node.defaultPinned) {
      out.push({
        kind: node.kind,
        id: node.id,
        lastKnownName: node.name,
        ...(node.folderPath ? { lastKnownFolderPath: node.folderPath } : {}),
      });
    }
    if (node.kind === "folder") {
      collectDefaultPinnedRefs(node.children, out);
    }
  }
  return out;
}

function collectFolderAncestorPath(
  nodes: readonly ProjectCustomTreeNodeData[],
  targetFolderId: string,
): string[] {
  for (const node of nodes) {
    if (node.kind !== "folder") continue;
    if (node.id === targetFolderId) return [node.id];
    const nested = collectFolderAncestorPath(node.children, targetFolderId);
    if (nested.length > 0) return [node.id, ...nested];
  }
  return [];
}

interface FolderModalState {
  readonly mode: "create" | "edit";
  readonly folderId?: string;
  readonly name: string;
  readonly parentId: string | null;
  readonly consultScenario: string;
  readonly globalConsult: boolean;
}

interface ProjectCustomPagesSectionProps {
  readonly environmentId: string;
  readonly bankId: string;
  readonly workspaceRoot: string;
  readonly canOperate: boolean;
}

export function ProjectCustomPagesSection({
  environmentId,
  bankId,
  workspaceRoot,
  canOperate,
}: ProjectCustomPagesSectionProps) {
  const [reloadNonce, setReloadNonce] = useState(0);
  const requestKey = `${environmentId}\0${bankId}\0${workspaceRoot}\0${String(reloadNonce)}`;
  const [loadState, setLoadState] = useState<{
    readonly key: string;
    readonly tree: readonly ProjectCustomTreeNodeData[];
    readonly pages: readonly ProjectCustomPageSummaryData[];
    readonly error: string | null;
  } | null>(null);
  const [expandedFolders, setExpandedFolders] = useState<Readonly<Record<string, boolean>>>({});

  const [viewingPage, setViewingPage] = useState<{
    readonly id: string;
    readonly name: string;
  } | null>(null);
  const [createPageParentId, setCreatePageParentId] = useState<string | null | undefined>(
    undefined,
  );
  const [folderModal, setFolderModal] = useState<FolderModalState | null>(null);
  const [folderModalSaving, setFolderModalSaving] = useState(false);
  const [folderModalError, setFolderModalError] = useState<string | null>(null);

  const [pendingDelete, setPendingDelete] = useState<
    | { readonly kind: "page"; readonly id: string; readonly name: string }
    | {
        readonly kind: "folder";
        readonly id: string;
        readonly name: string;
        readonly childCount: number;
      }
    | null
  >(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const [searchQuery, setSearchQuery] = useState("");
  const [searchLoading, setSearchLoading] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [searchResult, setSearchResult] = useState<{
    readonly query: string;
    readonly hits: readonly ProjectCustomPageSearchHitData[];
  } | null>(null);
  const searchAbortRef = useRef<AbortController | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- aborts any in-flight hit-test search on unmount or bank switch
  useEffect(() => {
    if (!bankId) return;
    return () => {
      searchAbortRef.current?.abort();
      searchAbortRef.current = null;
    };
  }, [bankId]);

  const loading = loadState === null || loadState.key !== requestKey;
  const error = loadState?.key === requestKey ? loadState.error : null;
  const tree = loadState?.tree ?? [];
  const pages = loadState?.pages ?? [];

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads custom knowledge page tree for the bound bank whenever bankId or reload trigger changes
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
          pages: res.pages,
          error: null,
        });
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        if (err instanceof DOMException && err.name === "AbortError") return;
        setLoadState((prev) => ({
          key: requestKey,
          tree: prev?.tree ?? [],
          pages: prev?.pages ?? [],
          error: err instanceof Error ? err.message : "读取自定义知识页失败。",
        }));
      });
    return () => {
      controller.abort();
    };
  }, [environmentId, bankId, workspaceRoot, requestKey]);

  const folderOptions = collectFolderOptions(tree);

  const handleClearSearch = () => {
    searchAbortRef.current?.abort();
    searchAbortRef.current = null;
    setSearchQuery("");
    setSearchLoading(false);
    setSearchError(null);
    setSearchResult(null);
  };

  const handleRunSearch = async (event: React.FormEvent) => {
    event.preventDefault();
    const trimmed = searchQuery.trim();
    if (!trimmed) {
      handleClearSearch();
      return;
    }
    searchAbortRef.current?.abort();
    const controller = new AbortController();
    searchAbortRef.current = controller;
    setSearchLoading(true);
    setSearchError(null);
    try {
      const res = await searchProjectCustomPages({
        environmentId,
        bankId,
        workspaceRoot,
        q: trimmed,
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      setSearchResult({ query: res.query, hits: res.hits });
      setSearchLoading(false);
    } catch (err) {
      if (controller.signal.aborted) return;
      if (err instanceof DOMException && err.name === "AbortError") return;
      setSearchError(err instanceof Error ? err.message : "测试命中失败。");
      setSearchResult(null);
      setSearchLoading(false);
    }
  };

  const toggleFolder = (folderId: string) => {
    setExpandedFolders((prev) => ({ ...prev, [folderId]: !prev[folderId] }));
  };

  const expandFolderPath = (folderId: string | null | undefined) => {
    if (!folderId) return;
    const ids = collectFolderAncestorPath(tree, folderId);
    const toExpand = ids.length > 0 ? ids : [folderId];
    setExpandedFolders((prev) => {
      const next = { ...prev };
      for (const id of toExpand) {
        next[id] = true;
      }
      return next;
    });
  };

  const handleDownloadPage = async (page: ProjectCustomPageSummaryData) => {
    if (busyId) return;
    setBusyId(`download:${page.id}`);
    setActionError(null);
    try {
      const detail = await fetchProjectCustomPage({
        environmentId,
        bankId,
        workspaceRoot,
        pageId: page.id,
      });
      downloadMarkdownFile(detail.name, detail.markdown || detail.body);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "下载页面失败。");
    }
    setBusyId(null);
  };

  const handleConfirmDelete = async () => {
    if (!pendingDelete || !canOperate || busyId) return;
    setBusyId(`delete:${pendingDelete.id}`);
    setActionError(null);
    try {
      if (pendingDelete.kind === "page") {
        await deleteProjectCustomPage({
          environmentId,
          bankId,
          workspaceRoot,
          pageId: pendingDelete.id,
          name: pendingDelete.name,
        });
      } else {
        await deleteProjectCustomFolder({
          environmentId,
          bankId,
          workspaceRoot,
          folderId: pendingDelete.id,
        });
      }
      setPendingDelete(null);
      setReloadNonce((n) => n + 1);
      useThreadPinnedPagesStore.getState().notifyBankChanged();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "删除失败。");
    }
    setBusyId(null);
  };

  const handleToggleDefaultPin = async (target: {
    readonly kind: "page" | "folder";
    readonly id: string;
    readonly name: string;
    readonly folderPath: string;
    readonly defaultPinned?: boolean;
  }) => {
    if (!canOperate || busyId) return;
    setBusyId(`pin:${target.kind}:${target.id}`);
    setActionError(null);
    const currentRefs = collectDefaultPinnedRefs(tree);
    const nextRefs = target.defaultPinned
      ? currentRefs.filter((item) => !(item.kind === target.kind && item.id === target.id))
      : [
          ...currentRefs,
          {
            kind: target.kind,
            id: target.id,
            lastKnownName: target.name,
            ...(target.folderPath ? { lastKnownFolderPath: target.folderPath } : {}),
          },
        ];
    try {
      await updateProjectDefaultPinnedPages({
        environmentId,
        bankId,
        workspaceRoot,
        items: nextRefs,
      });
      setReloadNonce((n) => n + 1);
      useThreadPinnedPagesStore.getState().notifyBankChanged();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "更新默认常驻失败。");
    }
    setBusyId(null);
  };

  const handleSubmitFolderModal = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!folderModal || folderModalSaving) return;
    const trimmedName = folderModal.name.trim();
    if (!trimmedName) {
      setFolderModalError("请输入文件夹名称");
      return;
    }
    setFolderModalSaving(true);
    setFolderModalError(null);
    const trimmedScenario = folderModal.consultScenario.trim();
    const effectiveGlobalConsult = trimmedScenario.length > 0 ? folderModal.globalConsult : false;
    try {
      if (folderModal.mode === "create") {
        await createProjectCustomFolder({
          environmentId,
          bankId,
          workspaceRoot,
          name: trimmedName,
          parentId: folderModal.parentId,
          consultScenario: trimmedScenario,
          globalConsult: effectiveGlobalConsult,
        });
      } else if (folderModal.folderId) {
        await updateProjectCustomFolder({
          environmentId,
          bankId,
          workspaceRoot,
          folderId: folderModal.folderId,
          name: trimmedName,
          parentId: folderModal.parentId,
          consultScenario: trimmedScenario,
          globalConsult: effectiveGlobalConsult,
        });
      }
      const createdParentId = folderModal.mode === "create" ? folderModal.parentId : null;
      setFolderModal(null);
      expandFolderPath(createdParentId);
      setReloadNonce((n) => n + 1);
      useThreadPinnedPagesStore.getState().notifyBankChanged();
    } catch (err) {
      setFolderModalError(err instanceof Error ? err.message : "保存文件夹失败。");
    }
    setFolderModalSaving(false);
  };

  const renderTreeNodes = (nodes: readonly ProjectCustomTreeNodeData[], depth: number) =>
    nodes.map((node) => {
      const paddingLeft = depth * 18 + 8;

      if (node.kind === "folder") {
        const isExpanded = expandedFolders[node.id] === true;
        const childCount = countSubtreeItems(node);
        const isDeletingThis = pendingDelete?.kind === "folder" && pendingDelete.id === node.id;
        const folderScenario = node.consultScenario?.trim() ?? "";

        return (
          <div key={node.id} data-custom-folder-id={node.id}>
            <div
              style={{ paddingLeft: `${String(paddingLeft)}px` }}
              className="group flex items-center justify-between gap-2 rounded-md py-1.5 pr-2 transition-colors hover:bg-accent/40"
            >
              <div className="flex min-w-0 flex-1 items-center gap-1.5">
                <button
                  type="button"
                  aria-expanded={isExpanded}
                  onClick={() => toggleFolder(node.id)}
                  className="flex min-w-0 items-center gap-1.5 text-left text-sm font-medium text-foreground"
                >
                  {isExpanded ? (
                    <ChevronDownIcon className="size-3.5 shrink-0 text-muted-foreground" />
                  ) : (
                    <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground" />
                  )}
                  <FolderIcon className="size-3.5 shrink-0 text-muted-foreground" />
                  <span className="truncate">{node.name}</span>
                  <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                    {childCount}
                  </span>
                </button>
                {folderScenario ? (
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <span
                          data-folder-consult-scenario="true"
                          className="min-w-0 max-w-48 truncate rounded bg-secondary/80 px-1.5 py-0.5 text-xs font-normal text-muted-foreground"
                        >
                          {folderScenario}
                        </span>
                      }
                    />
                    <TooltipPopup side="top">{folderScenario}</TooltipPopup>
                  </Tooltip>
                ) : null}
              </div>
              <div className="flex shrink-0 items-center gap-0.5">
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        type="button"
                        size="icon-xs"
                        variant="ghost"
                        disabled={!canOperate || busyId !== null}
                        aria-label={
                          node.defaultPinned ? "取消新对话默认常驻" : "设为新对话默认常驻"
                        }
                        aria-pressed={node.defaultPinned === true}
                        data-default-pin-active={node.defaultPinned ? "true" : "false"}
                        onClick={() =>
                          void handleToggleDefaultPin({
                            kind: "folder",
                            id: node.id,
                            name: node.name,
                            folderPath: node.folderPath,
                            ...(node.defaultPinned !== undefined
                              ? { defaultPinned: node.defaultPinned }
                              : {}),
                          })
                        }
                      >
                        <PinIcon
                          className={
                            node.defaultPinned
                              ? "size-3.5 fill-current text-primary"
                              : "size-3.5 text-muted-foreground"
                          }
                        />
                      </Button>
                    }
                  />
                  <TooltipPopup side="top">
                    {node.defaultPinned ? "取消新对话默认常驻" : "设为新对话默认常驻"}
                  </TooltipPopup>
                </Tooltip>
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  disabled={!canOperate}
                  aria-label={`在 ${node.name} 下新建页面`}
                  title="新建页面"
                  onClick={() => setCreatePageParentId(node.id)}
                >
                  <FilePlus2Icon className="size-3.5" />
                </Button>
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  disabled={!canOperate}
                  aria-label={`在 ${node.name} 下新建子文件夹`}
                  title="新建子文件夹"
                  onClick={() => {
                    setFolderModalError(null);
                    setFolderModal({
                      mode: "create",
                      name: "",
                      parentId: node.id,
                      consultScenario: "",
                      globalConsult: false,
                    });
                  }}
                >
                  <FolderPlusIcon className="size-3.5" />
                </Button>
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  disabled={!canOperate}
                  aria-label={`编辑文件夹 ${node.name}`}
                  title="编辑"
                  onClick={() => {
                    setFolderModalError(null);
                    setFolderModal({
                      mode: "edit",
                      folderId: node.id,
                      name: node.name,
                      parentId: node.parentId,
                      consultScenario: node.consultScenario ?? "",
                      globalConsult: node.globalConsult === true,
                    });
                  }}
                >
                  <PencilIcon className="size-3.5" />
                </Button>
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  disabled={!canOperate || busyId !== null}
                  aria-label={`删除文件夹 ${node.name}`}
                  title="删除"
                  onClick={() =>
                    setPendingDelete({
                      kind: "folder",
                      id: node.id,
                      name: node.name,
                      childCount,
                    })
                  }
                >
                  <Trash2Icon className="size-3.5 text-muted-foreground hover:text-destructive" />
                </Button>
              </div>
            </div>

            {isDeletingThis ? (
              <div
                style={{ marginLeft: `${String(paddingLeft + 16)}px` }}
                className="my-1 mr-2 flex items-center justify-between gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive"
              >
                <span>
                  {childCount > 0
                    ? `删除「${node.name}」将一并删除其中 ${String(childCount)} 个子项，确认继续？`
                    : `确认删除文件夹「${node.name}」？`}
                </span>
                <div className="flex shrink-0 items-center gap-1">
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    disabled={busyId !== null}
                    onClick={() => setPendingDelete(null)}
                  >
                    取消
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant="destructive"
                    disabled={busyId !== null}
                    onClick={() => void handleConfirmDelete()}
                  >
                    {busyId === `delete:${node.id}` ? <Spinner className="size-3" /> : null}
                    确认删除
                  </Button>
                </div>
              </div>
            ) : null}

            {isExpanded && node.children.length > 0 ? (
              <div>{renderTreeNodes(node.children, depth + 1)}</div>
            ) : null}
          </div>
        );
      }

      const updated = formatShortTimestamp(node.lastRefreshedAt);
      const isDeletingThis = pendingDelete?.kind === "page" && pendingDelete.id === node.id;
      const capacityLevel = node.capacityLevel ?? "normal";
      const capacityPercent =
        typeof node.capacityRatio === "number" && Number.isFinite(node.capacityRatio)
          ? Math.round(node.capacityRatio * 100)
          : null;

      return (
        <div key={node.id} data-custom-page-id={node.id}>
          <div
            style={{ paddingLeft: `${String(paddingLeft)}px` }}
            className="flex items-center justify-between gap-2 rounded-md py-1.5 pr-2 transition-colors hover:bg-accent/40"
          >
            <button
              type="button"
              onClick={() => setViewingPage({ id: node.id, name: node.name })}
              className="flex min-w-0 flex-1 items-center gap-2 text-left"
            >
              <FileTextIcon className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="truncate text-sm font-medium text-foreground">{node.name}</span>
              {capacityLevel === "critical" && capacityPercent !== null ? (
                <span
                  data-page-capacity-badge="critical"
                  className="shrink-0 rounded bg-destructive/15 px-1.5 py-0.5 text-xs font-medium tabular-nums text-destructive"
                >
                  接近上限 {capacityPercent}%
                </span>
              ) : capacityLevel === "warning" && capacityPercent !== null ? (
                <span
                  data-page-capacity-badge="warning"
                  className="shrink-0 rounded bg-warning/15 px-1.5 py-0.5 text-xs font-medium tabular-nums text-warning-foreground"
                >
                  容量 {capacityPercent}%
                </span>
              ) : null}
              {node.isStale ? (
                <span className="shrink-0 rounded bg-warning/15 px-1.5 py-0.5 text-xs font-medium text-warning-foreground">
                  已过期
                </span>
              ) : null}
              {updated ? (
                <span className="ml-auto hidden shrink-0 text-xs tabular-nums text-muted-foreground sm:inline">
                  {updated}
                </span>
              ) : null}
            </button>
            <div className="flex shrink-0 items-center gap-0.5">
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost"
                      disabled={!canOperate || busyId !== null}
                      aria-label={node.defaultPinned ? "取消新对话默认常驻" : "设为新对话默认常驻"}
                      aria-pressed={node.defaultPinned === true}
                      data-default-pin-active={node.defaultPinned ? "true" : "false"}
                      onClick={() =>
                        void handleToggleDefaultPin({
                          kind: "page",
                          id: node.id,
                          name: node.name,
                          folderPath: node.folderPath,
                          ...(node.defaultPinned !== undefined
                            ? { defaultPinned: node.defaultPinned }
                            : {}),
                        })
                      }
                    >
                      <PinIcon
                        className={
                          node.defaultPinned
                            ? "size-3.5 fill-current text-primary"
                            : "size-3.5 text-muted-foreground"
                        }
                      />
                    </Button>
                  }
                />
                <TooltipPopup side="top">
                  {node.defaultPinned ? "取消新对话默认常驻" : "设为新对话默认常驻"}
                </TooltipPopup>
              </Tooltip>
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-label={`查看 ${node.name}`}
                title="查看"
                onClick={() => setViewingPage({ id: node.id, name: node.name })}
              >
                <EyeIcon className="size-3.5" />
              </Button>
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                disabled={busyId !== null}
                aria-label={`下载 ${node.name}`}
                title="下载"
                onClick={() => void handleDownloadPage(node)}
              >
                {busyId === `download:${node.id}` ? (
                  <Spinner className="size-3" />
                ) : (
                  <DownloadIcon className="size-3.5" />
                )}
              </Button>
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                disabled={!canOperate || busyId !== null}
                aria-label={`删除 ${node.name}`}
                title="删除"
                onClick={() =>
                  setPendingDelete({
                    kind: "page",
                    id: node.id,
                    name: node.name,
                  })
                }
              >
                <Trash2Icon className="size-3.5 text-muted-foreground hover:text-destructive" />
              </Button>
            </div>
          </div>

          {isDeletingThis ? (
            <div
              style={{ marginLeft: `${String(paddingLeft + 16)}px` }}
              className="my-1 mr-2 flex items-center justify-between gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive"
            >
              <span>确认删除「{node.name}」？</span>
              <div className="flex shrink-0 items-center gap-1">
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  disabled={busyId !== null}
                  onClick={() => setPendingDelete(null)}
                >
                  取消
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="destructive"
                  disabled={busyId !== null}
                  onClick={() => void handleConfirmDelete()}
                >
                  {busyId === `delete:${node.id}` ? <Spinner className="size-3" /> : null}
                  确认删除
                </Button>
              </div>
            </div>
          ) : null}
        </div>
      );
    });

  return (
    <div data-project-custom-pages="true" className="border-t border-border/60 px-3 py-3 sm:px-4">
      <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="text-sm font-medium text-foreground">自定义知识页</span>
          <span
            data-custom-pages-count="true"
            className="rounded bg-secondary px-1.5 py-0.5 text-xs font-medium tabular-nums text-foreground/80"
          >
            {pages.length}
          </span>
        </div>
        <div className="flex items-center gap-1.5">
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={loading}
            onClick={() => setReloadNonce((n) => n + 1)}
            aria-label="刷新自定义知识页"
          >
            {loading ? <Spinner className="size-3.5" /> : <RefreshCwIcon className="size-3.5" />}
            刷新
          </Button>
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={!canOperate}
            onClick={() => {
              setFolderModalError(null);
              setFolderModal({
                mode: "create",
                name: "",
                parentId: null,
                consultScenario: "",
                globalConsult: false,
              });
            }}
          >
            <FolderPlusIcon className="size-3.5" />
            新建文件夹
          </Button>
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={!canOperate}
            onClick={() => setCreatePageParentId(null)}
          >
            <PlusIcon className="size-3.5" />
            新建页面
          </Button>
        </div>
      </div>

      {actionError ? (
        <div
          role="alert"
          className="mb-2 flex items-center justify-between gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive"
        >
          <span className="truncate">{actionError}</span>
          <button
            type="button"
            aria-label="关闭错误"
            onClick={() => setActionError(null)}
            className="shrink-0"
          >
            <XIcon className="size-3.5" />
          </button>
        </div>
      ) : null}

      <form
        onSubmit={(event) => void handleRunSearch(event)}
        className="mb-2 flex items-center gap-1.5"
      >
        <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" />
        <div className="min-w-0 flex-1">
          <Input
            size="sm"
            aria-label="测试命中查询"
            value={searchQuery}
            onChange={(event) => {
              const next = event.currentTarget.value;
              setSearchQuery(next);
              if (!next.trim()) {
                searchAbortRef.current?.abort();
                searchAbortRef.current = null;
                setSearchLoading(false);
                setSearchError(null);
                setSearchResult(null);
              }
            }}
            placeholder="输入任务描述测试命中…"
          />
        </div>
        {searchQuery.length > 0 ? (
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label="清空测试命中"
            onClick={handleClearSearch}
          >
            <XIcon className="size-3.5" />
          </Button>
        ) : null}
        <Button
          type="submit"
          size="xs"
          variant="outline"
          disabled={searchLoading || searchQuery.trim().length === 0}
        >
          {searchLoading ? <Spinner className="size-3" /> : null}
          测试
        </Button>
      </form>

      {searchError ? (
        <div
          role="alert"
          className="mb-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive"
        >
          {searchError}
        </div>
      ) : searchResult ? (
        <div
          data-custom-pages-search-results="true"
          className="mb-2 rounded-lg border border-border/60 bg-secondary/25 px-3 py-2.5"
        >
          {searchResult.hits.length === 0 ? (
            <div data-custom-pages-search-empty="true" className="text-sm text-muted-foreground">
              未命中任何自定义知识页
            </div>
          ) : (
            <div className="space-y-1">
              {searchResult.hits.map((hit) => (
                <button
                  key={hit.pageId}
                  type="button"
                  data-custom-page-hit-rank={hit.rank}
                  onClick={() => setViewingPage({ id: hit.pageId, name: hit.name })}
                  className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-sm transition-colors hover:bg-accent/50"
                >
                  <span className="shrink-0 font-mono text-xs font-medium tabular-nums text-primary">
                    #{hit.rank}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-foreground">{hit.name}</span>
                  {hit.folderPath ? (
                    <span className="shrink-0 rounded bg-secondary px-1.5 py-0.5 text-xs text-muted-foreground">
                      {hit.folderPath}
                    </span>
                  ) : null}
                </button>
              ))}
            </div>
          )}
        </div>
      ) : null}

      {loading && tree.length === 0 ? (
        <div className="flex items-center justify-center py-6">
          <Spinner className="size-4" />
        </div>
      ) : error ? (
        <div
          role="alert"
          className="flex items-center justify-between gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
        >
          <div className="flex min-w-0 items-center gap-2">
            <AlertCircleIcon className="size-3.5 shrink-0" />
            <span className="truncate">{error}</span>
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
        <div className="flex items-center justify-between gap-2 rounded-lg border border-dashed border-border/70 px-3 py-3 text-xs text-muted-foreground">
          <span>暂无自定义知识页</span>
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={!canOperate}
            onClick={() => setCreatePageParentId(null)}
          >
            新建页面
          </Button>
        </div>
      ) : (
        <div className="space-y-0.5 rounded-lg border border-border/60 bg-background/40 py-1">
          {renderTreeNodes(tree, 0)}
        </div>
      )}

      {viewingPage ? (
        <ProjectCustomPageViewDialog
          environmentId={environmentId}
          bankId={bankId}
          workspaceRoot={workspaceRoot}
          pageId={viewingPage.id}
          initialName={viewingPage.name}
          canOperate={canOperate}
          folderOptions={folderOptions}
          onClose={() => setViewingPage(null)}
          onMutated={() => setReloadNonce((n) => n + 1)}
        />
      ) : null}

      {createPageParentId !== undefined ? (
        <ProjectCustomPageFormDialog
          mode="create"
          environmentId={environmentId}
          bankId={bankId}
          workspaceRoot={workspaceRoot}
          folderOptions={folderOptions}
          initial={{ parentId: createPageParentId }}
          onClose={() => setCreatePageParentId(undefined)}
          onSaved={(saved) => {
            const targetParentId =
              saved && "parentId" in saved ? saved.parentId : createPageParentId;
            setCreatePageParentId(undefined);
            expandFolderPath(targetParentId);
            setReloadNonce((n) => n + 1);
          }}
        />
      ) : null}

      {folderModal
        ? createPortal(
            <div
              data-custom-folder-dialog={folderModal.mode}
              className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4"
              onMouseDown={(event) => {
                if (event.target === event.currentTarget && !folderModalSaving) {
                  setFolderModal(null);
                }
              }}
              onKeyDown={(event) => {
                if (event.key === "Escape" && !folderModalSaving) {
                  event.preventDefault();
                  setFolderModal(null);
                }
              }}
            >
              <form
                role="dialog"
                aria-modal="true"
                aria-label={folderModal.mode === "create" ? "新建文件夹" : "编辑文件夹"}
                onSubmit={(event) => void handleSubmitFolderModal(event)}
                className="w-full max-w-md animate-step-in overflow-hidden rounded-xl border border-border bg-card text-card-foreground shadow-xl"
              >
                <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-2.5">
                  <h2 className="text-sm font-semibold">
                    {folderModal.mode === "create" ? "新建文件夹" : "编辑文件夹"}
                  </h2>
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost"
                    disabled={folderModalSaving}
                    onClick={() => setFolderModal(null)}
                    aria-label="关闭"
                  >
                    <XIcon className="size-4" />
                  </Button>
                </div>

                <div className="space-y-3.5 px-4 py-4 text-sm">
                  <div className="space-y-1.5">
                    <label
                      htmlFor="custom-folder-name"
                      className="block text-sm font-medium text-foreground"
                    >
                      文件夹名称
                    </label>
                    <Input
                      id="custom-folder-name"
                      autoFocus
                      value={folderModal.name}
                      disabled={folderModalSaving}
                      onChange={(event) =>
                        setFolderModal({ ...folderModal, name: event.currentTarget.value })
                      }
                      placeholder="如：前端规范"
                    />
                  </div>

                  <div className="space-y-1.5">
                    <label
                      htmlFor="custom-folder-parent"
                      className="block text-sm font-medium text-foreground"
                    >
                      上级目录
                    </label>
                    <select
                      id="custom-folder-parent"
                      aria-label="上级目录"
                      value={folderModal.parentId ?? ""}
                      disabled={folderModalSaving}
                      onChange={(event) =>
                        setFolderModal({
                          ...folderModal,
                          parentId: event.currentTarget.value || null,
                        })
                      }
                      className="h-9 w-full rounded-md border border-border bg-background px-3 text-sm text-foreground outline-none focus:border-primary"
                    >
                      <option value="">根目录</option>
                      {collectFolderOptions(tree, folderModal.folderId).map((opt) => (
                        <option key={opt.id} value={opt.id}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="space-y-1.5">
                    <label
                      htmlFor="custom-folder-scenario"
                      className="block text-sm font-medium text-foreground"
                    >
                      自动查阅场景（选填）
                    </label>
                    <Input
                      id="custom-folder-scenario"
                      size="sm"
                      value={folderModal.consultScenario}
                      disabled={folderModalSaving}
                      onChange={(event) =>
                        setFolderModal({
                          ...folderModal,
                          consultScenario: event.currentTarget.value,
                        })
                      }
                      placeholder="如：涉及本机 CLI、视频或 MCP 工具"
                    />
                    {folderModal.consultScenario.trim().length > 0 ? (
                      <div
                        data-folder-global-consult-row="true"
                        className="flex items-center justify-between gap-2 pt-1"
                      >
                        <label
                          htmlFor="custom-folder-global-consult"
                          className="cursor-pointer text-xs text-muted-foreground select-none"
                        >
                          同步到全局
                        </label>
                        <Switch
                          id="custom-folder-global-consult"
                          size="sm"
                          aria-label="同步到全局"
                          checked={folderModal.globalConsult}
                          disabled={folderModalSaving}
                          onCheckedChange={(checked) =>
                            setFolderModal({
                              ...folderModal,
                              globalConsult: checked,
                            })
                          }
                        />
                      </div>
                    ) : null}
                  </div>

                  {folderModalError ? (
                    <div
                      role="alert"
                      className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive"
                    >
                      {folderModalError}
                    </div>
                  ) : null}
                </div>

                <div className="flex items-center justify-end gap-2 border-t border-border px-4 py-2.5">
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    disabled={folderModalSaving}
                    onClick={() => setFolderModal(null)}
                  >
                    取消
                  </Button>
                  <Button type="submit" size="xs" disabled={folderModalSaving}>
                    {folderModalSaving ? <Spinner className="size-3" /> : null}
                    {folderModal.mode === "create" ? "创建" : "保存"}
                  </Button>
                </div>
              </form>
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}
