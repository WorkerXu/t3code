/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom workbench rulebooks UI */
import { useLocation } from "@tanstack/react-router";
import { useAtomValue } from "@effect/atom-react";
import {
  AlertCircleIcon,
  BookCheckIcon,
  CheckIcon,
  DatabaseIcon,
  FileCodeIcon,
  FolderIcon,
  FolderPlusIcon,
  PanelLeftIcon,
  PencilIcon,
  PlusIcon,
  RefreshCwIcon,
  SearchIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { SidebarInset } from "../../components/ui/sidebar";
import { Spinner } from "../../components/ui/spinner";
import { stackedThreadToast, toastManager } from "../../components/ui/toast";
import { cn } from "../../lib/utils";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { WorkbenchApiError } from "../workbench/api";
import {
  fetchRulebooksOverview,
  isRulebooksAbortError,
  saveRulebookGroups,
  type ImportHindsightPageResult,
  type RulebookGroup,
  type RulebookPackDetail,
  type RulebooksOverviewResponse,
} from "./api";
import { MagpieSkillsView } from "./MagpieSkillsView";
import { RulebookHindsightImportDialog } from "./RulebookHindsightImportDialog";
import { RulebookPackEditorPanel } from "./RulebookPackEditorPanel";
import {
  formatRulebookPathForDisplay,
  isValidRulebookSlug,
  suggestRulebookSlug,
} from "./rulebooksHelpers";
import { useRulebooksStore } from "./rulebooksStore";

import { InboxCount, RulebookInboxView } from "./RulebookInboxView";
import { isLinkedReadOnlyPathname } from "./rulebooksSend";

type RulebooksViewMode = "own" | "magpie" | "inbox";

type PendingSwitchAction =
  | { readonly kind: "select_pack"; readonly packId: string }
  | { readonly kind: "create_pack" }
  | { readonly kind: "switch_view"; readonly view: RulebooksViewMode };

interface OverviewLoadState {
  readonly key: string;
  readonly overview: RulebooksOverviewResponse | null;
  readonly error: string | null;
  readonly notLocal: boolean;
}

export function RulebooksPage() {
  const local = useAtomValue(localEnvironmentIdAtom);
  const linked = useLocation({ select: (location) => isLinkedReadOnlyPathname(location.pathname) });
  const localEnvironmentId = linked ? null : local;
  return (
    <RulebooksPageInner
      key={localEnvironmentId ?? "no-local-env"}
      localEnvironmentId={localEnvironmentId}
    />
  );
}

function RulebooksPageInner({
  localEnvironmentId,
}: {
  readonly localEnvironmentId: string | null;
}) {
  const [viewMode, setViewMode] = useState<RulebooksViewMode>("own");
  const [reloadNonce, setReloadNonce] = useState(0);
  const [overviewState, setOverviewState] = useState<OverviewLoadState | null>(null);

  const [selectedGroupId, setSelectedGroupId] = useState<string>("all");
  const [packSearch, setPackSearch] = useState("");
  const [selectedPackId, setSelectedPackId] = useState<string | null>(null);
  const [creatingPack, setCreatingPack] = useState(false);
  const [narrowSidebarOpen, setNarrowSidebarOpen] = useState(false);
  const [importDialogOpen, setImportDialogOpen] = useState(false);

  // Virtual group inline management
  const [addingGroup, setAddingGroup] = useState(false);
  const [newGroupLabel, setNewGroupLabel] = useState("");
  const [newGroupId, setNewGroupId] = useState("");
  const [editingGroupId, setEditingGroupId] = useState<string | null>(null);
  const [editingGroupLabel, setEditingGroupLabel] = useState("");
  const [groupBusy, setGroupBusy] = useState(false);

  // Unsaved guard when switching packs / views
  const editorDirtyRef = useRef(false);
  const [pendingSwitch, setPendingSwitch] = useState<PendingSwitchAction | null>(null);

  const overviewKey = localEnvironmentId ? `${localEnvironmentId}\0${String(reloadNonce)}` : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches rulebooks overview from local Sidecar when on local workbench environment
  useEffect(() => {
    if (!localEnvironmentId || !overviewKey) return;
    const controller = new AbortController();
    void fetchRulebooksOverview(localEnvironmentId, controller.signal)
      .then((overview) => {
        if (controller.signal.aborted) return;
        setOverviewState({ key: overviewKey, overview, error: null, notLocal: false });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted || isRulebooksAbortError(error)) return;
        const notLocal =
          error instanceof WorkbenchApiError && error.code === "not_local_environment";
        setOverviewState({
          key: overviewKey,
          overview: null,
          error:
            error instanceof WorkbenchApiError ? error.message : "加载规范库失败，请稍后重试。",
          notLocal,
        });
      });
    return () => {
      controller.abort();
    };
  }, [localEnvironmentId, overviewKey]);

  const handleDirtyRefChange = (dirty: boolean) => {
    editorDirtyRef.current = dirty;
  };

  if (localEnvironmentId === null || overviewState?.notLocal) {
    return (
      <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
        <div
          data-rulebooks-non-local="true"
          className="flex flex-1 flex-col items-center justify-center gap-2 bg-background p-6 text-center text-foreground"
        >
          <BookCheckIcon className="size-7 text-muted-foreground/60" aria-hidden="true" />
          <h1 className="text-sm font-semibold">规范与技能</h1>
          <p className="text-xs text-muted-foreground">规范与技能中心仅支持在本机工作台环境管理</p>
        </div>
      </SidebarInset>
    );
  }

  const overview = overviewState?.overview ?? null;
  const loading =
    overview === null && (overviewState === null || overviewState.key !== overviewKey);
  const loadError = overviewState?.key === overviewKey ? overviewState.error : null;

  const groups = overview?.groups ?? [];
  const packs = overview?.packs ?? [];

  const lowerSearch = packSearch.trim().toLowerCase();
  const filteredPacks = packs.filter((pack) => {
    if (selectedGroupId !== "all" && pack.group !== selectedGroupId) return false;
    if (!lowerSearch) return true;
    return (
      pack.title.toLowerCase().includes(lowerSearch) ||
      pack.id.toLowerCase().includes(lowerSearch) ||
      pack.description.toLowerCase().includes(lowerSearch)
    );
  });

  const effectiveSelectedPackId = creatingPack
    ? null
    : selectedPackId !== null && packs.some((pack) => pack.id === selectedPackId)
      ? selectedPackId
      : (filteredPacks[0]?.id ?? packs[0]?.id ?? null);

  const defaultGroupId =
    selectedGroupId !== "all" && groups.some((group) => group.id === selectedGroupId)
      ? selectedGroupId
      : (groups[0]?.id ?? "engineering");

  const executeSwitch = (action: PendingSwitchAction) => {
    setPendingSwitch(null);
    editorDirtyRef.current = false;
    if (action.kind === "select_pack") {
      setCreatingPack(false);
      setSelectedPackId(action.packId);
      setNarrowSidebarOpen(false);
      return;
    }
    if (action.kind === "create_pack") {
      setViewMode("own");
      setCreatingPack(true);
      setNarrowSidebarOpen(false);
      return;
    }
    setViewMode(action.view);
  };

  const requestSwitch = (action: PendingSwitchAction) => {
    if (editorDirtyRef.current) {
      setPendingSwitch(action);
      return;
    }
    executeSwitch(action);
  };

  const handleAddGroup = async () => {
    if (!overview || groupBusy) return;
    const label = newGroupLabel.trim();
    if (!label) return;
    const rawId =
      newGroupId.trim() || suggestRulebookSlug(label, `group-${String(groups.length + 1)}`);
    if (!isValidRulebookSlug(rawId)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "分组 ID 格式无效",
          description: "仅限小写字母、数字与连字符，不能以连字符开头。",
        }),
      );
      return;
    }
    if (groups.some((group) => group.id === rawId)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "分组 ID 已存在",
          description: rawId,
        }),
      );
      return;
    }
    const maxOrder = groups.reduce((max, group) => Math.max(max, group.order), 0);
    const nextGroups: RulebookGroup[] = [...groups, { id: rawId, label, order: maxOrder + 10 }];
    setGroupBusy(true);
    try {
      const result = await saveRulebookGroups({
        environmentId: localEnvironmentId,
        groups: nextGroups,
      });
      setGroupBusy(false);
      setAddingGroup(false);
      setNewGroupLabel("");
      setNewGroupId("");
      setOverviewState((prev) =>
        prev && prev.overview
          ? { ...prev, overview: { ...prev.overview, groups: result.groups } }
          : prev,
      );
      useRulebooksStore.getState().notifyCatalogChanged();
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: "分组已新建",
          description: label,
        }),
      );
    } catch (error: unknown) {
      setGroupBusy(false);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "新建分组失败",
          description: error instanceof Error ? error.message : "请稍后重试。",
        }),
      );
    }
  };

  const handleRenameGroup = async (groupId: string) => {
    if (!overview || groupBusy) return;
    const label = editingGroupLabel.trim();
    if (!label) return;
    const nextGroups = groups.map((group) => (group.id === groupId ? { ...group, label } : group));
    setGroupBusy(true);
    try {
      const result = await saveRulebookGroups({
        environmentId: localEnvironmentId,
        groups: nextGroups,
      });
      setGroupBusy(false);
      setEditingGroupId(null);
      setEditingGroupLabel("");
      setOverviewState((prev) =>
        prev && prev.overview
          ? { ...prev, overview: { ...prev.overview, groups: result.groups } }
          : prev,
      );
      useRulebooksStore.getState().notifyCatalogChanged();
    } catch (error: unknown) {
      setGroupBusy(false);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "重命名分组失败",
          description: error instanceof Error ? error.message : "请稍后重试。",
        }),
      );
    }
  };

  const handleDeleteGroup = async (groupId: string) => {
    if (!overview || groupBusy || groups.length <= 1) return;
    const nextGroups = groups.filter((group) => group.id !== groupId);
    setGroupBusy(true);
    try {
      const result = await saveRulebookGroups({
        environmentId: localEnvironmentId,
        groups: nextGroups,
      });
      setGroupBusy(false);
      if (selectedGroupId === groupId) {
        setSelectedGroupId("all");
      }
      setOverviewState((prev) =>
        prev && prev.overview
          ? { ...prev, overview: { ...prev.overview, groups: result.groups } }
          : prev,
      );
      useRulebooksStore.getState().notifyCatalogChanged();
    } catch (error: unknown) {
      setGroupBusy(false);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "删除分组失败",
          description: error instanceof Error ? error.message : "请稍后重试。",
        }),
      );
    }
  };

  const handlePackSaved = (savedPack: RulebookPackDetail) => {
    const { body: _body, rawMarkdown: _raw, ...summary } = savedPack;
    setOverviewState((prev) => {
      if (!prev?.overview) return prev;
      const exists = prev.overview.packs.some((pack) => pack.id === summary.id);
      const nextPacks = exists
        ? prev.overview.packs.map((pack) => (pack.id === summary.id ? summary : pack))
        : [...prev.overview.packs, summary];
      return {
        ...prev,
        overview: {
          ...prev.overview,
          packs: nextPacks,
        },
      };
    });
    setCreatingPack(false);
    setSelectedPackId(savedPack.id);
    setReloadNonce((n) => n + 1);
    useRulebooksStore.getState().notifyCatalogChanged();
  };

  const handlePackDeleted = (deletedId: string) => {
    if (selectedPackId === deletedId) {
      setSelectedPackId(null);
    }
    setReloadNonce((n) => n + 1);
    useRulebooksStore.getState().notifyCatalogChanged();
  };

  const handleHindsightImported = (result: ImportHindsightPageResult) => {
    setImportDialogOpen(false);
    setViewMode("own");
    setCreatingPack(false);
    setSelectedGroupId("all");
    setSelectedPackId(result.pack.id);
    setReloadNonce((n) => n + 1);
    useRulebooksStore.getState().notifyCatalogChanged();
    toastManager.add(
      stackedThreadToast({
        type: "success",
        title: "已迁入规范库",
        description: `${result.pack.title} (${result.pack.id})`,
      }),
    );
  };

  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <div
        data-rulebooks-page="true"
        className="flex min-h-0 min-w-0 flex-1 flex-col bg-background text-foreground"
      >
        {/* Top header */}
        <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-card/40 px-4 py-2.5">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            {viewMode === "own" ? (
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-label="切换规范目录栏"
                className="md:hidden"
                onClick={() => setNarrowSidebarOpen((prev) => !prev)}
              >
                <PanelLeftIcon className="size-4" />
              </Button>
            ) : null}
            <BookCheckIcon className="size-4 shrink-0 text-primary" aria-hidden="true" />
            <h1 className="truncate text-sm font-semibold text-foreground">规范与技能</h1>

            <div className="ml-2 flex items-center gap-1 rounded-lg bg-muted/50 p-0.5">
              <button
                type="button"
                data-rulebooks-view-tab="own"
                onClick={() => requestSwitch({ kind: "switch_view", view: "own" })}
                className={cn(
                  "rounded-md px-2.5 py-1 text-xs transition-colors",
                  viewMode === "own"
                    ? "bg-background font-medium text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                自有规范库
              </button>
              <button
                type="button"
                data-rulebooks-view-tab="magpie"
                onClick={() => requestSwitch({ kind: "switch_view", view: "magpie" })}
                className={cn(
                  "rounded-md px-2.5 py-1 text-xs transition-colors",
                  viewMode === "magpie"
                    ? "bg-background font-medium text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                Magpie 第三方技能
              </button>
              <button
                type="button"
                data-rulebooks-view-tab="inbox"
                onClick={() => requestSwitch({ kind: "switch_view", view: "inbox" })}
                className={cn(
                  "inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs transition-colors",
                  viewMode === "inbox"
                    ? "bg-background font-medium text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                沉淀与提炼 {overview && <InboxCount environmentId={localEnvironmentId} />}
              </button>
            </div>
          </div>

          {viewMode === "own" ? (
            <div className="flex flex-wrap items-center gap-1.5">
              {overview ? (
                <span
                  data-rulebooks-repo-dir="true"
                  className="inline-flex max-w-44 truncate rounded-md bg-muted/60 px-2 py-0.5 font-mono text-2xs text-muted-foreground"
                >
                  {formatRulebookPathForDisplay(overview.repoDir)}
                </span>
              ) : null}
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={!overview}
                onClick={() => setImportDialogOpen(true)}
              >
                <DatabaseIcon className="size-3.5" />
                从 Hindsight 导入
              </Button>
              <Button
                type="button"
                size="xs"
                disabled={!overview}
                onClick={() => requestSwitch({ kind: "create_pack" })}
              >
                <PlusIcon className="size-3.5" />
                新建规范包
              </Button>
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-label="刷新规范库"
                onClick={() => setReloadNonce((n) => n + 1)}
              >
                <RefreshCwIcon className="size-3.5" />
              </Button>
            </div>
          ) : null}
        </header>

        {/* Unsaved switch guard bar */}
        {pendingSwitch ? (
          <div
            role="alert"
            className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-warning/30 bg-warning/10 px-4 py-2 text-xs"
          >
            <span className="font-medium text-foreground">
              当前规范包有未保存修改，确定放弃并切换？
            </span>
            <div className="flex items-center gap-1.5">
              <Button
                type="button"
                size="xs"
                variant="destructive"
                onClick={() => executeSwitch(pendingSwitch)}
              >
                放弃修改
              </Button>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={() => setPendingSwitch(null)}
              >
                继续编辑
              </Button>
            </div>
          </div>
        ) : null}

        {viewMode === "magpie" ? (
          <MagpieSkillsView environmentId={localEnvironmentId} />
        ) : loading ? (
          <div className="flex flex-1 items-center justify-center gap-2 text-sm text-muted-foreground">
            <Spinner size="sm" aria-hidden="true" />
            <span>正在加载规范库…</span>
          </div>
        ) : loadError || !overview ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-sm">
            <div role="alert" className="flex items-center gap-2 text-destructive">
              <AlertCircleIcon className="size-4 shrink-0" aria-hidden="true" />
              <span>{loadError ?? "加载规范库失败。"}</span>
            </div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => setReloadNonce((n) => n + 1)}
            >
              重试
            </Button>
          </div>
        ) : viewMode === "inbox" ? (
          <RulebookInboxView environmentId={localEnvironmentId} overview={overview} />
        ) : (
          <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
            {/* Left rail: Virtual group tree + pack list */}
            <aside
              className={cn(
                narrowSidebarOpen ? "flex" : "hidden md:flex",
                "w-64 shrink-0 flex-col border-r border-border/80 bg-card/30 lg:w-72",
              )}
            >
              {/* Virtual groups */}
              <div className="shrink-0 border-b border-border/70 p-2.5">
                <div className="mb-1.5 flex items-center justify-between px-1.5">
                  <span className="text-2xs font-medium text-muted-foreground">虚拟分组</span>
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost"
                    aria-label="新建虚拟分组"
                    disabled={groupBusy}
                    onClick={() => {
                      setAddingGroup((prev) => !prev);
                      setNewGroupLabel("");
                      setNewGroupId("");
                    }}
                  >
                    <FolderPlusIcon className="size-3.5" />
                  </Button>
                </div>

                {addingGroup ? (
                  <div className="mb-2 space-y-1.5 rounded-lg border border-border/70 bg-background p-2">
                    <Input
                      size="sm"
                      aria-label="新分组名称"
                      value={newGroupLabel}
                      disabled={groupBusy}
                      onChange={(event) => setNewGroupLabel(event.currentTarget.value)}
                      placeholder="分组名称，例如：发布运维"
                    />
                    <Input
                      size="sm"
                      aria-label="新分组 ID（可选）"
                      value={newGroupId}
                      disabled={groupBusy}
                      onChange={(event) => setNewGroupId(event.currentTarget.value)}
                      placeholder="ID（留空自动生成）"
                    />
                    <div className="flex justify-end gap-1">
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        disabled={groupBusy}
                        onClick={() => setAddingGroup(false)}
                      >
                        取消
                      </Button>
                      <Button
                        type="button"
                        size="xs"
                        disabled={groupBusy || !newGroupLabel.trim()}
                        onClick={() => void handleAddGroup()}
                      >
                        添加
                      </Button>
                    </div>
                  </div>
                ) : null}

                <div className="flex flex-col gap-0.5">
                  <button
                    type="button"
                    data-rulebook-group-id="all"
                    onClick={() => setSelectedGroupId("all")}
                    className={cn(
                      "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors",
                      selectedGroupId === "all"
                        ? "bg-accent font-medium text-accent-foreground"
                        : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
                    )}
                  >
                    <FolderIcon className="size-3.5 shrink-0" aria-hidden="true" />
                    <span className="min-w-0 flex-1 truncate">全部</span>
                    <span
                      data-rulebook-group-count="all"
                      className="shrink-0 text-2xs tabular-nums"
                    >
                      {packs.length}
                    </span>
                  </button>

                  {groups.map((group) => {
                    const count = packs.filter((pack) => pack.group === group.id).length;
                    const active = selectedGroupId === group.id;
                    const isEditing = editingGroupId === group.id;

                    if (isEditing) {
                      return (
                        <div key={group.id} className="flex items-center gap-1 px-1 py-0.5">
                          <div className="min-w-0 flex-1">
                            <Input
                              size="sm"
                              aria-label={`重命名分组 ${group.label}`}
                              value={editingGroupLabel}
                              disabled={groupBusy}
                              onChange={(event) => setEditingGroupLabel(event.currentTarget.value)}
                              onKeyDown={(event) => {
                                if (event.key === "Enter") {
                                  event.preventDefault();
                                  void handleRenameGroup(group.id);
                                } else if (event.key === "Escape") {
                                  setEditingGroupId(null);
                                }
                              }}
                            />
                          </div>
                          <Button
                            type="button"
                            size="icon-xs"
                            variant="ghost"
                            aria-label="保存分组名"
                            disabled={groupBusy || !editingGroupLabel.trim()}
                            onClick={() => void handleRenameGroup(group.id)}
                          >
                            <CheckIcon className="size-3.5" />
                          </Button>
                          <Button
                            type="button"
                            size="icon-xs"
                            variant="ghost"
                            aria-label="取消重命名"
                            onClick={() => setEditingGroupId(null)}
                          >
                            <XIcon className="size-3.5" />
                          </Button>
                        </div>
                      );
                    }

                    return (
                      <div
                        key={group.id}
                        className={cn(
                          "group/rb-group relative flex items-center rounded-md transition-colors",
                          active
                            ? "bg-accent text-accent-foreground"
                            : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
                        )}
                      >
                        <button
                          type="button"
                          data-rulebook-group-id={group.id}
                          onClick={() => setSelectedGroupId(group.id)}
                          className={cn(
                            "flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs group-hover/rb-group:pr-14",
                            active && "font-medium",
                          )}
                        >
                          <FolderIcon className="size-3.5 shrink-0" aria-hidden="true" />
                          <span className="min-w-0 flex-1 truncate">{group.label}</span>
                          <span
                            data-rulebook-group-count={group.id}
                            className="shrink-0 text-2xs tabular-nums transition-opacity group-hover/rb-group:opacity-0"
                          >
                            {count}
                          </span>
                        </button>
                        <div className="pointer-events-none absolute inset-y-0 right-1 flex items-center rounded-md opacity-0 transition-opacity focus-within:pointer-events-auto focus-within:bg-card focus-within:opacity-100 group-hover/rb-group:pointer-events-auto group-hover/rb-group:opacity-100">
                          <Button
                            type="button"
                            size="icon-xs"
                            variant="ghost"
                            aria-label={`重命名 ${group.label}`}
                            disabled={groupBusy}
                            onClick={() => {
                              setEditingGroupId(group.id);
                              setEditingGroupLabel(group.label);
                            }}
                          >
                            <PencilIcon className="size-3" />
                          </Button>
                          {groups.length > 1 ? (
                            <Button
                              type="button"
                              size="icon-xs"
                              variant="ghost-destructive"
                              aria-label={`删除分组 ${group.label}`}
                              disabled={groupBusy}
                              onClick={() => void handleDeleteGroup(group.id)}
                            >
                              <Trash2Icon className="size-3" />
                            </Button>
                          ) : null}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>

              {/* Search + pack list */}
              <div className="flex shrink-0 items-center gap-1.5 border-b border-border/60 px-2.5 py-2">
                <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                <div className="min-w-0 flex-1">
                  <Input
                    size="sm"
                    aria-label="搜索规范包"
                    value={packSearch}
                    onChange={(event) => setPackSearch(event.currentTarget.value)}
                    placeholder="搜索标题或 ID…"
                  />
                </div>
              </div>

              <div className="min-h-0 flex-1 overflow-y-auto p-2">
                {filteredPacks.length === 0 ? (
                  <div className="py-10 text-center text-xs text-muted-foreground">
                    {packs.length === 0 ? "暂无规范包" : "无匹配规范包"}
                  </div>
                ) : (
                  <div className="flex flex-col gap-1">
                    {filteredPacks.map((pack) => {
                      const active = !creatingPack && pack.id === effectiveSelectedPackId;
                      return (
                        <button
                          key={pack.id}
                          type="button"
                          data-rulebook-pack-id={pack.id}
                          onClick={() => {
                            if (pack.id !== effectiveSelectedPackId || creatingPack) {
                              requestSwitch({ kind: "select_pack", packId: pack.id });
                            }
                          }}
                          className={cn(
                            "flex w-full flex-col gap-1 rounded-lg px-2.5 py-2 text-left transition-colors",
                            active
                              ? "bg-background text-foreground shadow-xs ring-1 ring-border/70"
                              : "hover:bg-muted/60",
                          )}
                        >
                          <div className="flex items-center gap-1.5">
                            <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
                              {pack.title}
                            </span>
                            {pack.hasScripts ? (
                              <FileCodeIcon
                                className="size-3 shrink-0 text-muted-foreground"
                                aria-hidden="true"
                              />
                            ) : null}
                          </div>
                          <div className="flex items-center justify-between gap-1.5 text-2xs text-muted-foreground">
                            <span className="truncate font-mono">{pack.id}</span>
                            <Badge variant="secondary" size="sm">
                              {pack.boundRepos.length > 0
                                ? `已绑 ${String(pack.boundRepos.length)} 仓`
                                : "未绑仓"}
                            </Badge>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            </aside>

            {/* Right pane: Editor / Bindings / History */}
            <main className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
              {creatingPack ? (
                <RulebookPackEditorPanel
                  key={`create:${defaultGroupId}`}
                  environmentId={localEnvironmentId}
                  mode="create"
                  packId={null}
                  overview={overview}
                  defaultGroupId={defaultGroupId}
                  onSaved={handlePackSaved}
                  onDeleted={handlePackDeleted}
                  onBindingsUpdated={() => setReloadNonce((n) => n + 1)}
                  onRolledBack={() => setReloadNonce((n) => n + 1)}
                  onCancelCreate={() => {
                    editorDirtyRef.current = false;
                    setCreatingPack(false);
                  }}
                  onDirtyRefChange={handleDirtyRefChange}
                />
              ) : effectiveSelectedPackId ? (
                <RulebookPackEditorPanel
                  key={`edit:${effectiveSelectedPackId}`}
                  environmentId={localEnvironmentId}
                  mode="edit"
                  packId={effectiveSelectedPackId}
                  overview={overview}
                  defaultGroupId={defaultGroupId}
                  onSaved={handlePackSaved}
                  onDeleted={handlePackDeleted}
                  onBindingsUpdated={() => {
                    setReloadNonce((n) => n + 1);
                    useRulebooksStore.getState().notifyCatalogChanged();
                  }}
                  onRolledBack={() => {
                    setReloadNonce((n) => n + 1);
                    useRulebooksStore.getState().notifyCatalogChanged();
                  }}
                  onCancelCreate={() => setCreatingPack(false)}
                  onDirtyRefChange={handleDirtyRefChange}
                />
              ) : (
                <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
                  <BookCheckIcon className="size-7 text-muted-foreground/50" aria-hidden="true" />
                  <p className="text-xs text-muted-foreground">
                    尚未创建规范包，可新建或从 Hindsight 知识页迁入
                  </p>
                  <div className="flex items-center gap-2">
                    <Button
                      type="button"
                      size="xs"
                      onClick={() => requestSwitch({ kind: "create_pack" })}
                    >
                      <PlusIcon className="size-3.5" />
                      新建规范包
                    </Button>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      onClick={() => setImportDialogOpen(true)}
                    >
                      <DatabaseIcon className="size-3.5" />
                      从 Hindsight 导入
                    </Button>
                  </div>
                </div>
              )}
            </main>
          </div>
        )}

        {importDialogOpen && overview ? (
          <RulebookHindsightImportDialog
            environmentId={localEnvironmentId}
            groups={overview.groups}
            availableRepos={overview.availableRepos}
            onClose={() => setImportDialogOpen(false)}
            onImported={handleHindsightImported}
          />
        ) : null}
      </div>
    </SidebarInset>
  );
}
