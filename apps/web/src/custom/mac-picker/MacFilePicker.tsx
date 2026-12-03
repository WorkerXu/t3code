/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom macOS-style Finder file/folder picker */
import {
  ArrowDownIcon,
  ArrowUpIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  ClockIcon,
  Columns3Icon,
  DownloadIcon,
  EyeIcon,
  EyeOffIcon,
  FileCode2Icon,
  FileIcon,
  FileTextIcon,
  FolderGit2Icon,
  FolderIcon,
  FolderOpenIcon,
  FolderPlusIcon,
  GitBranchIcon,
  HomeIcon,
  Link2Icon,
  ListIcon,
  MonitorIcon,
  PencilIcon,
  ScanSearchIcon,
  SearchIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState, type KeyboardEvent } from "react";

import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../../components/ui/alert-dialog";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { Spinner } from "../../components/ui/spinner";
import {
  createFsPickerDirectory,
  deleteFsPickerDirectory,
  fetchFsPickerList,
  fetchFsPickerPreview,
  fetchFsPickerRoots,
  searchFsPicker,
  type FsPickerEntryData,
  type FsPickerListData,
  type FsPickerMode,
  type FsPickerPreviewData,
  type FsPickerRootData,
  type FsPickerRootsData,
  type FsPickerSearchData,
  type FsPickerSearchItemData,
  type FsPickerSortField,
  type FsPickerSortOrder,
} from "./api";
import {
  buildBreadcrumbs,
  buildInitialColumnPaths,
  canDeleteDirectoryPath,
  directoryEntryFromPath,
  formatByteSize,
  formatEntryKindLabel,
  formatMtimeShort,
  isDirectoryLike,
  isEntrySelectable,
  isSameOrDescendantPath,
  nextSortState,
  normalizeDisplayPath,
  pathBasename,
  pathParent,
  readRecentPaths,
  recordRecentPath,
  removeRecentPathsUnder,
  selectionFromEntry,
  type PickerSelectionEntry,
} from "./macPicker.logic";

type ViewMode = "columns" | "list";

interface DirCacheState {
  readonly status: "loading" | "ready" | "error";
  readonly data?: FsPickerListData;
  readonly error?: string;
}

interface PreviewState {
  readonly path: string | null;
  readonly status: "idle" | "loading" | "ready" | "error";
  readonly data: FsPickerPreviewData | null;
  readonly error: string | null;
}

interface SearchState {
  readonly status: "idle" | "loading" | "ready" | "error";
  readonly data: FsPickerSearchData | null;
  readonly error: string | null;
}

export interface MacFilePickerProps {
  readonly environmentId: string;
  readonly mode: FsPickerMode;
  readonly initialDir?: string | null;
  readonly projectCwd?: string | null;
  readonly confirmLabel?: string;
  readonly busy?: boolean;
  readonly embedded?: boolean;
  readonly onSelect: (entry: PickerSelectionEntry) => void;
  readonly onCancel: () => void;
}

const CODE_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".json",
  ".py",
  ".rs",
  ".go",
  ".java",
  ".c",
  ".cpp",
  ".h",
  ".sh",
  ".css",
  ".html",
  ".yml",
  ".yaml",
  ".toml",
  ".sql",
]);

function EntryIcon(props: {
  readonly kind: "directory" | "file" | "symlink";
  readonly targetKind: "directory" | "file" | "unknown";
  readonly isGitRepo: boolean;
  readonly name: string;
  readonly className?: string;
}) {
  const cls = props.className ?? "size-4 shrink-0";
  if (isDirectoryLike(props)) {
    if (props.isGitRepo) {
      return <FolderGit2Icon className={`${cls} text-primary`} />;
    }
    return <FolderIcon className={`${cls} text-info-foreground`} />;
  }
  if (props.kind === "symlink" && props.targetKind === "unknown") {
    return <Link2Icon className={`${cls} text-muted-foreground`} />;
  }
  const dotIdx = props.name.lastIndexOf(".");
  const ext = dotIdx > 0 ? props.name.slice(dotIdx).toLowerCase() : "";
  if (ext === ".md" || ext === ".txt" || ext === ".log") {
    return <FileTextIcon className={`${cls} text-muted-foreground`} />;
  }
  if (CODE_EXTENSIONS.has(ext)) {
    return <FileCode2Icon className={`${cls} text-muted-foreground`} />;
  }
  return <FileIcon className={`${cls} text-muted-foreground`} />;
}

function RootIcon(props: { readonly id: FsPickerRootData["id"] }) {
  switch (props.id) {
    case "project":
      return <FolderGit2Icon className="size-3.5 shrink-0 text-primary" />;
    case "home":
      return <HomeIcon className="size-3.5 shrink-0 text-muted-foreground" />;
    case "desktop":
      return <MonitorIcon className="size-3.5 shrink-0 text-muted-foreground" />;
    case "downloads":
      return <DownloadIcon className="size-3.5 shrink-0 text-muted-foreground" />;
    case "documents":
      return <FileTextIcon className="size-3.5 shrink-0 text-muted-foreground" />;
  }
}

export function MacFilePicker(props: MacFilePickerProps) {
  const { environmentId, mode, initialDir, projectCwd, onSelect, onCancel } = props;

  const [rootsData, setRootsData] = useState<FsPickerRootsData | null>(null);
  const [recentPaths, setRecentPaths] = useState<readonly string[]>(() => readRecentPaths());
  const [viewMode, setViewMode] = useState<ViewMode>("columns");
  const [showHidden, setShowHidden] = useState(false);
  const [sortField, setSortField] = useState<FsPickerSortField>("name");
  const [sortOrder, setSortOrder] = useState<FsPickerSortOrder>("asc");

  const [columnPaths, setColumnPaths] = useState<readonly string[]>([]);
  const [activeDir, setActiveDir] = useState<string>("");
  const [focusedColumnIndex, setFocusedColumnIndex] = useState(0);
  const [selectedEntry, setSelectedEntry] = useState<PickerSelectionEntry | null>(null);

  const [history, setHistory] = useState<readonly string[]>([]);
  const [historyIndex, setHistoryIndex] = useState(-1);

  const [dirCache, setDirCache] = useState<Readonly<Record<string, DirCacheState>>>({});
  const [cacheEpoch, setCacheEpoch] = useState(0);
  const loadedDirsRef = useRef<Set<string>>(new Set());
  const dirControllersRef = useRef<Map<string, AbortController>>(new Map());

  const [previewState, setPreviewState] = useState<PreviewState>({
    path: null,
    status: "idle",
    data: null,
    error: null,
  });

  const [searchQuery, setSearchQuery] = useState("");
  const [semanticEnabled, setSemanticEnabled] = useState(false);
  const [immediateSearchTick, setImmediateSearchTick] = useState(0);
  const lastImmediateTickRef = useRef(0);
  const [searchState, setSearchState] = useState<SearchState>({
    status: "idle",
    data: null,
    error: null,
  });

  const [creatingFolder, setCreatingFolder] = useState(false);
  const [newFolderName, setNewFolderName] = useState("");
  const [mkdirPending, setMkdirPending] = useState(false);
  const [mkdirError, setMkdirError] = useState<string | null>(null);

  const [deleteTarget, setDeleteTarget] = useState<PickerSelectionEntry | null>(null);
  const [deletePending, setDeletePending] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const [editingPath, setEditingPath] = useState(false);
  const [pathDraft, setPathDraft] = useState("");
  const [pathEditError, setPathEditError] = useState<string | null>(null);

  const columnsScrollRef = useRef<HTMLDivElement | null>(null);
  const browseAreaRef = useRef<HTMLDivElement | null>(null);
  const newFolderInputRef = useRef<HTMLInputElement | null>(null);
  const pathInputRef = useRef<HTMLInputElement | null>(null);

  const homeDir = rootsData?.homeDir ?? "";
  const trimmedSearch = searchQuery.trim();
  const isSearching = trimmedSearch.length > 0;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads standard filesystem roots from local sidecar on mount
  useEffect(() => {
    const controller = new AbortController();
    void fetchFsPickerRoots({
      environmentId,
      ...(projectCwd ? { projectCwd } : {}),
      signal: controller.signal,
    })
      .then((data) => {
        if (controller.signal.aborted) return;
        setRootsData(data);
        const startDir = normalizeDisplayPath(
          initialDir && initialDir.trim().length > 0
            ? initialDir
            : (data.roots[0]?.path ?? data.homeDir),
        );
        const chain = buildInitialColumnPaths(startDir, data.homeDir);
        setColumnPaths(chain);
        setActiveDir(startDir);
        setFocusedColumnIndex(Math.max(0, chain.length - 1));
        setSelectedEntry(mode === "file" ? null : directoryEntryFromPath(startDir));
        setHistory([startDir]);
        setHistoryIndex(0);
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        const fallbackDir = normalizeDisplayPath(initialDir ?? projectCwd ?? "");
        if (fallbackDir) {
          setColumnPaths([fallbackDir]);
          setActiveDir(fallbackDir);
          setHistory([fallbackDir]);
          setHistoryIndex(0);
        }
      });
    return () => {
      controller.abort();
    };
  }, [environmentId, initialDir, mode, projectCwd]);

  const dirsToDisplay = viewMode === "columns" ? columnPaths : activeDir ? [activeDir] : [];
  const dirsKey = dirsToDisplay.join("\0");

  const makeDirKey = (dir: string) =>
    `${environmentId}:${String(showHidden)}:${sortField}:${sortOrder}:${String(cacheEpoch)}:${dir}`;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- aborts any in-flight directory listing requests on unmount
  useEffect(() => {
    const controllers = dirControllersRef.current;
    const loaded = loadedDirsRef.current;
    return () => {
      for (const controller of controllers.values()) {
        controller.abort();
      }
      controllers.clear();
      loaded.clear();
    };
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches uncached directory listings from local sidecar
  useEffect(() => {
    if (!dirsKey) return;
    const dirs = dirsKey.split("\0").filter(Boolean);
    const keyPrefix = `${environmentId}:${String(showHidden)}:${sortField}:${sortOrder}:${String(cacheEpoch)}:`;
    const missing = dirs.filter((dir) => !loadedDirsRef.current.has(`${keyPrefix}${dir}`));
    if (missing.length === 0) return;

    for (const dir of missing) {
      loadedDirsRef.current.add(`${keyPrefix}${dir}`);
    }
    setDirCache((prev) => {
      const next = { ...prev };
      for (const dir of missing) {
        if (next[dir] === undefined) {
          next[dir] = { status: "loading" };
        }
      }
      return next;
    });

    for (const dir of missing) {
      const key = `${keyPrefix}${dir}`;
      const controller = new AbortController();
      dirControllersRef.current.set(key, controller);
      void fetchFsPickerList({
        environmentId,
        dir,
        showHidden,
        sort: sortField,
        order: sortOrder,
        signal: controller.signal,
      })
        .then((data) => {
          dirControllersRef.current.delete(key);
          if (controller.signal.aborted) return;
          setDirCache((prev) => ({
            ...prev,
            [dir]: { status: "ready", data },
          }));
        })
        .catch((error: unknown) => {
          dirControllersRef.current.delete(key);
          if (controller.signal.aborted) return;
          const message = error instanceof Error ? error.message : "读取目录失败";
          setDirCache((prev) => ({
            ...prev,
            [dir]: { status: "error", error: message },
          }));
        });
    }
  }, [cacheEpoch, dirsKey, environmentId, showHidden, sortField, sortOrder]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls newly opened Miller column into view
  useEffect(() => {
    if (viewMode !== "columns" || isSearching || columnPaths.length === 0) return;
    const container = columnsScrollRef.current;
    if (!container) return;
    container.scrollTo({ left: container.scrollWidth, behavior: "smooth" });
  }, [columnPaths.length, isSearching, viewMode]);

  const previewTargetPath = selectedEntry?.path ?? (activeDir || null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads right-pane file/folder preview from local sidecar
  useEffect(() => {
    if (!previewTargetPath) return;
    const controller = new AbortController();
    // oxlint-disable-next-line react/set-state-in-effect -- syncs loading state for external preview fetch
    setPreviewState((prev) => ({
      path: previewTargetPath,
      status: "loading",
      data: prev.path === previewTargetPath ? prev.data : null,
      error: null,
    }));

    void fetchFsPickerPreview({
      environmentId,
      path: previewTargetPath,
      signal: controller.signal,
    })
      .then((data) => {
        if (controller.signal.aborted) return;
        setPreviewState({
          path: previewTargetPath,
          status: "ready",
          data,
          error: null,
        });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setPreviewState({
          path: previewTargetPath,
          status: "error",
          data: null,
          error: error instanceof Error ? error.message : "无法读取预览",
        });
      });

    return () => {
      controller.abort();
    };
  }, [environmentId, previewTargetPath]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- debounced search request against local sidecar with abort cleanup
  useEffect(() => {
    if (!isSearching || !activeDir) {
      // oxlint-disable-next-line react/set-state-in-effect -- clears search results when query is cleared
      setSearchState({ status: "idle", data: null, error: null });
      return;
    }

    const controller = new AbortController();
    const isImmediate = immediateSearchTick !== lastImmediateTickRef.current;
    lastImmediateTickRef.current = immediateSearchTick;
    const delayMs = isImmediate ? 0 : semanticEnabled ? 550 : 180;

    setSearchState((prev) => ({
      status: "loading",
      data: prev.data,
      error: null,
    }));

    const timer = window.setTimeout(() => {
      void searchFsPicker({
        environmentId,
        rootDir: activeDir,
        query: trimmedSearch,
        mode,
        semantic: semanticEnabled,
        includeHidden: showHidden,
        limit: 40,
        signal: controller.signal,
      })
        .then((data) => {
          if (controller.signal.aborted) return;
          setSearchState({ status: "ready", data, error: null });
        })
        .catch((error: unknown) => {
          if (controller.signal.aborted) return;
          setSearchState({
            status: "error",
            data: null,
            error: error instanceof Error ? error.message : "搜索失败",
          });
        });
    }, delayMs);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [
    activeDir,
    environmentId,
    immediateSearchTick,
    isSearching,
    mode,
    semanticEnabled,
    showHidden,
    trimmedSearch,
  ]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- focuses new folder input when revealed
  useEffect(() => {
    if (creatingFolder) {
      newFolderInputRef.current?.focus();
    }
  }, [creatingFolder]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- focuses manual path input when revealed
  useEffect(() => {
    if (editingPath) {
      pathInputRef.current?.focus();
      pathInputRef.current?.select();
    }
  }, [editingPath]);

  const invalidateCache = () => {
    for (const controller of dirControllersRef.current.values()) {
      controller.abort();
    }
    dirControllersRef.current.clear();
    loadedDirsRef.current.clear();
    setDirCache({});
    setCacheEpoch((prev) => prev + 1);
  };

  const pushHistory = (nextDir: string) => {
    setHistory((prev) => {
      const sliced = prev.slice(0, historyIndex + 1);
      if (sliced[sliced.length - 1] === nextDir) return sliced;
      return [...sliced, nextDir];
    });
    setHistoryIndex((prev) => {
      const current = history[prev];
      return current === nextDir ? prev : prev + 1;
    });
  };

  const navigateToDir = (
    rawDir: string,
    options: { readonly resetColumns?: boolean; readonly recordHistory?: boolean } = {},
  ) => {
    const targetDir = normalizeDisplayPath(rawDir);
    if (!targetDir) return;
    setSearchQuery("");
    setCreatingFolder(false);
    setMkdirError(null);
    setEditingPath(false);
    setPathEditError(null);

    if (options.resetColumns) {
      setColumnPaths([targetDir]);
      setFocusedColumnIndex(0);
    } else {
      const chain = buildInitialColumnPaths(targetDir, homeDir);
      setColumnPaths(chain);
      setFocusedColumnIndex(Math.max(0, chain.length - 1));
    }
    setActiveDir(targetDir);
    setSelectedEntry(mode === "file" ? null : directoryEntryFromPath(targetDir));
    if (options.recordHistory !== false) {
      pushHistory(targetDir);
    }
  };

  const canGoBack = historyIndex > 0;
  const canGoForward = historyIndex >= 0 && historyIndex < history.length - 1;

  const handleGoBack = () => {
    if (!canGoBack) return;
    const nextIdx = historyIndex - 1;
    const target = history[nextIdx];
    if (!target) return;
    setHistoryIndex(nextIdx);
    navigateToDir(target, { recordHistory: false });
  };

  const handleGoForward = () => {
    if (!canGoForward) return;
    const nextIdx = historyIndex + 1;
    const target = history[nextIdx];
    if (!target) return;
    setHistoryIndex(nextIdx);
    navigateToDir(target, { recordHistory: false });
  };

  const handleToggleShowHidden = () => {
    setShowHidden((prev) => !prev);
    invalidateCache();
  };

  const handleSortClick = (field: FsPickerSortField) => {
    const next = nextSortState(sortField, sortOrder, field);
    setSortField(next.sort);
    setSortOrder(next.order);
    invalidateCache();
  };

  const confirmSelection = (target: PickerSelectionEntry) => {
    const dirToRemember = isDirectoryLike(target)
      ? target.path
      : (pathParent(target.path) ?? activeDir);
    if (dirToRemember) {
      setRecentPaths(recordRecentPath(dirToRemember));
    }
    onSelect(target);
  };

  const handleColumnEntryClick = (colIndex: number, entry: FsPickerEntryData) => {
    const isDir = isDirectoryLike(entry);
    if (!isDir && !isEntrySelectable(entry, mode)) return;

    setFocusedColumnIndex(colIndex);
    setCreatingFolder(false);
    setMkdirError(null);

    if (isDir) {
      const nextCols = [...columnPaths.slice(0, colIndex + 1), entry.path];
      setColumnPaths(nextCols);
      setActiveDir(entry.path);
      setSelectedEntry(selectionFromEntry(entry));
      pushHistory(entry.path);
      return;
    }

    const nextCols = columnPaths.slice(0, colIndex + 1);
    setColumnPaths(nextCols);
    const parentCol = nextCols[colIndex];
    if (parentCol) setActiveDir(parentCol);
    setSelectedEntry(selectionFromEntry(entry));
  };

  const handleColumnEntryDoubleClick = (entry: FsPickerEntryData) => {
    if (isEntrySelectable(entry, mode)) {
      confirmSelection(selectionFromEntry(entry));
    }
  };

  const handleListEntryClick = (entry: FsPickerEntryData) => {
    const isDir = isDirectoryLike(entry);
    if (!isDir && !isEntrySelectable(entry, mode)) return;
    setSelectedEntry(selectionFromEntry(entry));
  };

  const handleListEntryDoubleClick = (entry: FsPickerEntryData) => {
    if (isDirectoryLike(entry)) {
      navigateToDir(entry.path);
      return;
    }
    if (isEntrySelectable(entry, mode)) {
      confirmSelection(selectionFromEntry(entry));
    }
  };

  const handleSearchItemClick = (item: FsPickerSearchItemData) => {
    setSelectedEntry(selectionFromEntry(item));
  };

  const handleSearchItemDoubleClick = (item: FsPickerSearchItemData) => {
    if (isEntrySelectable(item, mode)) {
      confirmSelection(selectionFromEntry(item));
      return;
    }
    if (isDirectoryLike(item)) {
      navigateToDir(item.path);
    }
  };

  const handleCreateFolderSubmit = () => {
    const trimmed = newFolderName.trim();
    if (!trimmed || !activeDir || mkdirPending) return;
    setMkdirPending(true);
    setMkdirError(null);
    void createFsPickerDirectory({
      environmentId,
      parentDir: activeDir,
      name: trimmed,
    })
      .then(({ entry }) => {
        setMkdirPending(false);
        setCreatingFolder(false);
        setNewFolderName("");
        loadedDirsRef.current.add(makeDirKey(entry.path));
        setDirCache((prev) => {
          const parentState = prev[activeDir];
          const nextEntries = parentState?.data
            ? [...parentState.data.entries.filter((e) => e.path !== entry.path), entry]
            : [entry];
          return {
            ...prev,
            ...(parentState?.data
              ? {
                  [activeDir]: {
                    status: "ready",
                    data: {
                      ...parentState.data,
                      entries: nextEntries,
                      totalCount: parentState.data.totalCount + 1,
                    },
                  },
                }
              : {}),
            [entry.path]: {
              status: "ready",
              data: {
                dir: entry.path,
                parentDir: activeDir,
                entries: [],
                totalCount: 0,
                truncated: false,
              },
            },
          };
        });
        const newSelection = selectionFromEntry(entry);
        setSelectedEntry(newSelection);
        if (viewMode === "columns") {
          const parentIdx = columnPaths.indexOf(activeDir);
          if (parentIdx >= 0) {
            setColumnPaths([...columnPaths.slice(0, parentIdx + 1), entry.path]);
            setFocusedColumnIndex(parentIdx + 1);
          } else {
            setColumnPaths([...columnPaths, entry.path]);
            setFocusedColumnIndex(columnPaths.length);
          }
        }
        setActiveDir(entry.path);
        pushHistory(entry.path);
      })
      .catch((error: unknown) => {
        setMkdirPending(false);
        setMkdirError(error instanceof Error ? error.message : "创建失败");
      });
  };

  const handlePathEditSubmit = () => {
    const raw = pathDraft.trim();
    if (!raw) return;
    setPathEditError(null);
    void fetchFsPickerList({
      environmentId,
      dir: raw,
      showHidden,
      sort: sortField,
      order: sortOrder,
    })
      .then((data) => {
        loadedDirsRef.current.add(makeDirKey(data.dir));
        setDirCache((prev) => ({
          ...prev,
          [data.dir]: { status: "ready", data },
        }));
        navigateToDir(data.dir);
      })
      .catch((error: unknown) => {
        setPathEditError(error instanceof Error ? error.message : "路径不可访问");
      });
  };

  const handleDeleteConfirm = () => {
    if (!deleteTarget || deletePending) return;
    const targetToDelete = deleteTarget;
    setDeletePending(true);
    setDeleteError(null);
    void deleteFsPickerDirectory({
      environmentId,
      path: targetToDelete.path,
      ...(projectCwd ? { projectCwd } : {}),
    })
      .then(({ deletedPath, parentDir }) => {
        const keyPrefix = `${environmentId}:${String(showHidden)}:${sortField}:${sortOrder}:${String(cacheEpoch)}:`;
        for (const [key, controller] of dirControllersRef.current.entries()) {
          const dirPart = key.startsWith(keyPrefix) ? key.slice(keyPrefix.length) : null;
          if (dirPart && isSameOrDescendantPath(dirPart, deletedPath)) {
            controller.abort();
            dirControllersRef.current.delete(key);
          }
        }
        for (const key of loadedDirsRef.current) {
          const dirPart = key.startsWith(keyPrefix) ? key.slice(keyPrefix.length) : null;
          if (dirPart && isSameOrDescendantPath(dirPart, deletedPath)) {
            loadedDirsRef.current.delete(key);
          }
        }

        setDirCache((prev) => {
          const next: Record<string, DirCacheState> = {};
          for (const [dir, state] of Object.entries(prev)) {
            if (isSameOrDescendantPath(dir, deletedPath)) continue;
            if (dir === parentDir && state.status === "ready" && state.data) {
              const filteredEntries = state.data.entries.filter((e) => e.path !== deletedPath);
              const removedCount = state.data.entries.length - filteredEntries.length;
              next[dir] = {
                status: "ready",
                data: {
                  ...state.data,
                  entries: filteredEntries,
                  totalCount: Math.max(0, state.data.totalCount - removedCount),
                },
              };
            } else {
              next[dir] = state;
            }
          }
          return next;
        });

        setSearchState((prev) => {
          if (!prev.data) return prev;
          return {
            ...prev,
            data: {
              ...prev.data,
              items: prev.data.items.filter(
                (item) => !isSameOrDescendantPath(item.path, deletedPath),
              ),
            },
          };
        });

        setRootsData((prev) => {
          if (!prev) return prev;
          const filteredRoots = prev.roots.filter(
            (root) => !isSameOrDescendantPath(root.path, deletedPath),
          );
          if (filteredRoots.length === prev.roots.length) return prev;
          return { ...prev, roots: filteredRoots };
        });

        setRecentPaths(removeRecentPathsUnder(deletedPath));

        const filteredHistory = history.filter((p) => !isSameOrDescendantPath(p, deletedPath));
        const nextHistory =
          filteredHistory.length === 0
            ? [parentDir]
            : filteredHistory[filteredHistory.length - 1] === parentDir
              ? filteredHistory
              : [...filteredHistory, parentDir];
        setHistory(nextHistory);
        setHistoryIndex(nextHistory.length - 1);

        if (isSameOrDescendantPath(activeDir, deletedPath)) {
          setActiveDir(parentDir);
        }
        if (viewMode === "columns") {
          const survivingCols = columnPaths.filter(
            (colDir) => !isSameOrDescendantPath(colDir, deletedPath),
          );
          const nextCols =
            survivingCols.length > 0 && survivingCols[survivingCols.length - 1] === parentDir
              ? survivingCols
              : buildInitialColumnPaths(parentDir, homeDir);
          setColumnPaths(nextCols);
          setFocusedColumnIndex(Math.max(0, nextCols.length - 1));
        } else {
          const nextCols = buildInitialColumnPaths(parentDir, homeDir);
          setColumnPaths(nextCols);
          setFocusedColumnIndex(Math.max(0, nextCols.length - 1));
        }

        if (selectedEntry && isSameOrDescendantPath(selectedEntry.path, deletedPath)) {
          const parentEntry = mode === "file" ? null : directoryEntryFromPath(parentDir);
          setSelectedEntry(parentEntry);
        }

        setDeletePending(false);
        setDeleteError(null);
        setDeleteTarget(null);
      })
      .catch((error: unknown) => {
        setDeletePending(false);
        setDeleteError(error instanceof Error ? error.message : "删除失败");
      });
  };

  const confirmTarget: PickerSelectionEntry | null =
    selectedEntry !== null && isEntrySelectable(selectedEntry, mode)
      ? selectedEntry
      : (mode === "directory" || mode === "both") && activeDir.length > 0
        ? directoryEntryFromPath(activeDir)
        : null;

  const deletableTarget: PickerSelectionEntry | null =
    selectedEntry !== null &&
    selectedEntry.kind === "directory" &&
    canDeleteDirectoryPath(selectedEntry.path, { homeDir, projectCwd })
      ? selectedEntry
      : null;

  const deletePreview =
    deleteTarget !== null && previewState.path === deleteTarget.path ? previewState.data : null;

  const handleBrowseKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (deleteTarget !== null) return;
    if (event.nativeEvent.isComposing) return;
    const target = event.target;
    if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) return;
    if (isSearching) {
      const items = searchState.data?.items ?? [];
      if (items.length === 0) return;
      const currentIdx = selectedEntry
        ? items.findIndex((item) => item.path === selectedEntry.path)
        : -1;
      if (event.key === "ArrowDown") {
        event.preventDefault();
        const nextItem = items[Math.min(items.length - 1, currentIdx + 1)];
        if (nextItem) setSelectedEntry(selectionFromEntry(nextItem));
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        const nextItem = items[Math.max(0, currentIdx <= 0 ? 0 : currentIdx - 1)];
        if (nextItem) setSelectedEntry(selectionFromEntry(nextItem));
      } else if (event.key === "Enter" && confirmTarget !== null) {
        event.preventDefault();
        confirmSelection(confirmTarget);
      }
      return;
    }

    if (viewMode === "list") {
      const entries = (dirCache[activeDir]?.data?.entries ?? []).filter(
        (entry) => isDirectoryLike(entry) || isEntrySelectable(entry, mode),
      );
      if (entries.length === 0) return;
      const currentIdx = selectedEntry
        ? entries.findIndex((entry) => entry.path === selectedEntry.path)
        : -1;
      if (event.key === "ArrowDown") {
        event.preventDefault();
        const next = entries[Math.min(entries.length - 1, currentIdx + 1)];
        if (next) setSelectedEntry(selectionFromEntry(next));
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        const next = entries[Math.max(0, currentIdx <= 0 ? 0 : currentIdx - 1)];
        if (next) setSelectedEntry(selectionFromEntry(next));
      } else if (event.key === "ArrowLeft") {
        event.preventDefault();
        const parent = pathParent(activeDir);
        if (parent) navigateToDir(parent);
      } else if (event.key === "ArrowRight") {
        const current = currentIdx >= 0 ? entries[currentIdx] : undefined;
        if (current && isDirectoryLike(current)) {
          event.preventDefault();
          navigateToDir(current.path);
        }
      } else if (event.key === "Enter") {
        const current = currentIdx >= 0 ? entries[currentIdx] : undefined;
        if (current && isDirectoryLike(current) && mode === "file") {
          event.preventDefault();
          navigateToDir(current.path);
          return;
        }
        if (confirmTarget !== null) {
          event.preventDefault();
          confirmSelection(confirmTarget);
        }
      }
      return;
    }

    // Miller Columns keyboard navigation
    const colIdx = Math.max(0, Math.min(focusedColumnIndex, columnPaths.length - 1));
    const colDir = columnPaths[colIdx];
    if (!colDir) return;
    const entries = (dirCache[colDir]?.data?.entries ?? []).filter(
      (entry) => isDirectoryLike(entry) || isEntrySelectable(entry, mode),
    );
    const activeChildDir = columnPaths[colIdx + 1];
    const currentIdx = entries.findIndex(
      (entry) => entry.path === selectedEntry?.path || entry.path === activeChildDir,
    );

    if (event.key === "ArrowDown") {
      if (entries.length === 0) return;
      event.preventDefault();
      const next = entries[Math.min(entries.length - 1, currentIdx + 1)];
      if (next) handleColumnEntryClick(colIdx, next);
    } else if (event.key === "ArrowUp") {
      if (entries.length === 0) return;
      event.preventDefault();
      const next = entries[Math.max(0, currentIdx <= 0 ? 0 : currentIdx - 1)];
      if (next) handleColumnEntryClick(colIdx, next);
    } else if (event.key === "ArrowRight") {
      const nextColIdx = colIdx + 1;
      const nextColDir = columnPaths[nextColIdx];
      if (!nextColDir) return;
      const nextEntries = (dirCache[nextColDir]?.data?.entries ?? []).filter(
        (entry) => isDirectoryLike(entry) || isEntrySelectable(entry, mode),
      );
      event.preventDefault();
      setFocusedColumnIndex(nextColIdx);
      const first = nextEntries[0];
      if (first) {
        handleColumnEntryClick(nextColIdx, first);
      }
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      if (colIdx > 0) {
        const prevColIdx = colIdx - 1;
        const prevColDir = columnPaths[prevColIdx];
        const thisDir = columnPaths[colIdx];
        setFocusedColumnIndex(prevColIdx);
        setColumnPaths(columnPaths.slice(0, colIdx + 1));
        if (thisDir) {
          setActiveDir(thisDir);
          const matched = dirCache[prevColDir ?? ""]?.data?.entries.find((e) => e.path === thisDir);
          setSelectedEntry(matched ? selectionFromEntry(matched) : directoryEntryFromPath(thisDir));
        }
      } else {
        const parent = pathParent(colDir);
        if (parent) navigateToDir(parent);
      }
    } else if (event.key === "Enter" && confirmTarget !== null) {
      event.preventDefault();
      confirmSelection(confirmTarget);
    }
  };

  const breadcrumbs = buildBreadcrumbs(selectedEntry?.path ?? activeDir, homeDir);
  const currentListState = activeDir ? dirCache[activeDir] : undefined;
  const confirmButtonLabel = props.confirmLabel ?? "选择";

  return (
    <div
      className={
        props.embedded
          ? "flex h-112 min-h-80 w-full flex-col overflow-hidden rounded-lg border border-border bg-background text-foreground"
          : "flex h-128 min-h-96 w-full flex-col overflow-hidden bg-background text-foreground"
      }
      data-testid="mac-file-picker"
    >
      {/* Top compact Finder toolbar */}
      <div className="flex flex-wrap items-center gap-2 border-b border-border bg-muted/30 px-2.5 py-2">
        <div className="flex items-center gap-0.5">
          <SharedTooltipTrigger
            label="后退"
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                disabled={!canGoBack}
                aria-label="后退"
                onClick={handleGoBack}
              />
            }
          >
            <ChevronLeftIcon />
          </SharedTooltipTrigger>
          <SharedTooltipTrigger
            label="前进"
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                disabled={!canGoForward}
                aria-label="前进"
                onClick={handleGoForward}
              />
            }
          >
            <ChevronRightIcon />
          </SharedTooltipTrigger>
        </div>

        <div
          className="inline-flex items-center rounded-md border border-border bg-muted/60 p-0.5"
          role="group"
          aria-label="视图切换"
        >
          <button
            type="button"
            aria-pressed={viewMode === "columns"}
            onClick={() => setViewMode("columns")}
            className={
              viewMode === "columns"
                ? "inline-flex h-6 cursor-pointer items-center gap-1 rounded-sm bg-background px-2 text-xs font-medium text-foreground shadow-xs"
                : "inline-flex h-6 cursor-pointer items-center gap-1 rounded-sm px-2 text-xs text-muted-foreground hover:text-foreground"
            }
          >
            <Columns3Icon className="size-3.5 shrink-0" />
            <span>分栏</span>
          </button>
          <button
            type="button"
            aria-pressed={viewMode === "list"}
            onClick={() => setViewMode("list")}
            className={
              viewMode === "list"
                ? "inline-flex h-6 cursor-pointer items-center gap-1 rounded-sm bg-background px-2 text-xs font-medium text-foreground shadow-xs"
                : "inline-flex h-6 cursor-pointer items-center gap-1 rounded-sm px-2 text-xs text-muted-foreground hover:text-foreground"
            }
          >
            <ListIcon className="size-3.5 shrink-0" />
            <span>列表</span>
          </button>
        </div>

        <SharedTooltipTrigger
          label={showHidden ? "隐藏点文件" : "显示隐藏文件"}
          render={
            <Button
              type="button"
              variant={showHidden ? "secondary" : "ghost"}
              size="icon-xs"
              aria-label={showHidden ? "隐藏点文件" : "显示隐藏文件"}
              aria-pressed={showHidden}
              onClick={handleToggleShowHidden}
            />
          }
        >
          {showHidden ? <EyeIcon /> : <EyeOffIcon />}
        </SharedTooltipTrigger>

        <SharedTooltipTrigger
          label="新建文件夹"
          render={
            <Button
              type="button"
              variant={creatingFolder ? "secondary" : "ghost"}
              size="icon-xs"
              disabled={!activeDir || isSearching}
              aria-label="新建文件夹"
              onClick={() => {
                setCreatingFolder((prev) => !prev);
                setNewFolderName("");
                setMkdirError(null);
              }}
            />
          }
        >
          <FolderPlusIcon />
        </SharedTooltipTrigger>

        <SharedTooltipTrigger
          label="删除文件夹"
          render={
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              disabled={deletableTarget === null || deletePending || props.busy}
              aria-label="删除文件夹"
              onClick={() => {
                if (!deletableTarget) return;
                setCreatingFolder(false);
                setMkdirError(null);
                setDeleteError(null);
                setDeleteTarget(deletableTarget);
              }}
            />
          }
        >
          <Trash2Icon />
        </SharedTooltipTrigger>

        <div className="ml-auto flex min-w-44 flex-1 items-center justify-end">
          <div className="flex h-7 w-full max-w-72 items-center gap-1.5 rounded-md border border-input bg-background px-2 focus-within:border-ring focus-within:ring-1 focus-within:ring-inset focus-within:ring-ring">
            <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" />
            <input
              type="text"
              aria-label="搜索"
              autoComplete="off"
              spellCheck={false}
              placeholder={semanticEnabled ? "描述想找的文件或目录" : "搜索名称"}
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.currentTarget.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.nativeEvent.isComposing && searchQuery.trim()) {
                  event.preventDefault();
                  setImmediateSearchTick((prev) => prev + 1);
                } else if (event.key === "Escape" && searchQuery.length > 0) {
                  event.preventDefault();
                  event.stopPropagation();
                  setSearchQuery("");
                }
              }}
              className="min-w-0 flex-1 bg-transparent text-xs text-foreground outline-none placeholder:text-placeholder"
            />
            {searchQuery.length > 0 ? (
              <button
                type="button"
                aria-label="清空搜索"
                onClick={() => setSearchQuery("")}
                className="inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-sm text-muted-foreground hover:text-foreground"
              >
                <XIcon className="size-3" />
              </button>
            ) : null}
            <button
              type="button"
              aria-pressed={semanticEnabled}
              onClick={() => setSemanticEnabled((prev) => !prev)}
              className={
                semanticEnabled
                  ? "inline-flex h-5 shrink-0 cursor-pointer items-center gap-1 rounded-full bg-primary/15 px-2 text-xs font-medium text-primary transition-colors"
                  : "inline-flex h-5 shrink-0 cursor-pointer items-center gap-1 rounded-full px-2 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
              }
            >
              <ScanSearchIcon className="size-3 shrink-0" />
              <span>语义</span>
            </button>
          </div>
        </div>
      </div>

      {/* Three-pane Finder body */}
      <div className="flex min-h-0 flex-1 divide-x divide-border">
        {/* Left sidebar */}
        <aside className="flex w-44 shrink-0 flex-col gap-3 overflow-y-auto bg-muted/20 p-2">
          <div>
            <div className="px-2 pb-1 text-xs font-medium text-muted-foreground">常用位置</div>
            <div className="flex flex-col gap-0.5">
              {(rootsData?.roots ?? []).map((root) => {
                const isActive = activeDir === root.path;
                return (
                  <button
                    key={root.id}
                    type="button"
                    onClick={() => navigateToDir(root.path, { resetColumns: true })}
                    className={
                      isActive
                        ? "flex w-full cursor-pointer items-center gap-2 rounded-md bg-accent px-2 py-1 text-left text-xs font-medium text-foreground"
                        : "flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-left text-xs text-foreground/85 hover:bg-accent/60"
                    }
                  >
                    <RootIcon id={root.id} />
                    <span className="min-w-0 truncate">{root.label}</span>
                  </button>
                );
              })}
            </div>
          </div>

          {recentPaths.length > 0 ? (
            <div>
              <div className="px-2 pb-1 text-xs font-medium text-muted-foreground">最近</div>
              <div className="flex flex-col gap-0.5">
                {recentPaths.map((recentPath) => {
                  const isActive = activeDir === recentPath;
                  return (
                    <button
                      key={recentPath}
                      type="button"
                      onClick={() => navigateToDir(recentPath, { resetColumns: true })}
                      className={
                        isActive
                          ? "flex w-full cursor-pointer items-center gap-2 rounded-md bg-accent px-2 py-1 text-left text-xs font-medium text-foreground"
                          : "flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-left text-xs text-foreground/85 hover:bg-accent/60"
                      }
                    >
                      <ClockIcon className="size-3.5 shrink-0 text-muted-foreground" />
                      <span className="min-w-0 truncate">{pathBasename(recentPath)}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          ) : null}
        </aside>

        {/* Center main browser / search results */}
        <div
          ref={browseAreaRef}
          tabIndex={0}
          onKeyDown={handleBrowseKeyDown}
          data-testid="mac-picker-main"
          className="flex min-w-0 flex-1 flex-col overflow-hidden bg-background outline-none"
        >
          {creatingFolder ? (
            <div className="flex flex-wrap items-center gap-1.5 border-b border-border bg-muted/25 px-2.5 py-1.5">
              <FolderPlusIcon className="size-3.5 shrink-0 text-primary" />
              <input
                ref={newFolderInputRef}
                type="text"
                aria-label="新文件夹名称"
                placeholder="文件夹名称"
                value={newFolderName}
                disabled={mkdirPending}
                onChange={(event) => {
                  setNewFolderName(event.currentTarget.value);
                  setMkdirError(null);
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    event.stopPropagation();
                    handleCreateFolderSubmit();
                  } else if (event.key === "Escape") {
                    event.preventDefault();
                    event.stopPropagation();
                    setCreatingFolder(false);
                    setMkdirError(null);
                  }
                }}
                className="h-6 min-w-36 flex-1 rounded-sm border border-input bg-background px-2 text-xs text-foreground outline-none focus:border-ring"
              />
              <Button
                type="button"
                size="xs"
                disabled={newFolderName.trim().length === 0 || mkdirPending}
                onClick={handleCreateFolderSubmit}
              >
                {mkdirPending ? <Spinner className="size-3" /> : null}
                创建
              </Button>
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-label="取消新建"
                onClick={() => {
                  setCreatingFolder(false);
                  setMkdirError(null);
                }}
              >
                <XIcon />
              </Button>
              {mkdirError ? (
                <span role="alert" className="w-full text-xs text-destructive">
                  {mkdirError}
                </span>
              ) : null}
            </div>
          ) : null}

          {isSearching ? (
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
              <div className="flex items-center justify-between gap-2 border-b border-border/70 bg-muted/20 px-3 py-1.5 text-xs text-muted-foreground">
                <div className="flex min-w-0 items-center gap-1.5">
                  <span className="truncate">{pathBasename(activeDir)}</span>
                  {searchState.status === "loading" ? (
                    <span className="inline-flex items-center gap-1 text-foreground">
                      <Spinner className="size-3" />
                      <span>搜索中…</span>
                    </span>
                  ) : null}
                  {searchState.data?.degraded ? (
                    <Badge size="sm" variant="secondary">
                      {searchState.data.degradedReason ?? "按名称匹配"}
                    </Badge>
                  ) : null}
                </div>
                {searchState.data && searchState.status !== "loading" ? (
                  <span className="shrink-0">
                    {String(searchState.data.items.length)} 项
                    {searchState.data.truncated ? "+" : ""}
                  </span>
                ) : null}
              </div>

              <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
                {searchState.error ? (
                  <p role="alert" className="px-2 py-4 text-center text-xs text-destructive">
                    {searchState.error}
                  </p>
                ) : searchState.status === "loading" && !searchState.data ? (
                  <div className="flex items-center justify-center gap-2 py-10 text-xs text-muted-foreground">
                    <Spinner className="size-3.5" />
                    <span>搜索中…</span>
                  </div>
                ) : (searchState.data?.items.length ?? 0) === 0 ? (
                  <p className="py-10 text-center text-xs text-muted-foreground">无匹配结果</p>
                ) : (
                  <div className="flex flex-col gap-0.5">
                    {(searchState.data?.items ?? []).map((item) => {
                      const isSelected = selectedEntry?.path === item.path;
                      const isDir = isDirectoryLike(item);
                      return (
                        <div
                          key={item.path}
                          className={
                            isSelected
                              ? "flex items-center gap-1.5 rounded-md bg-primary/12 px-2 py-1.5 text-foreground"
                              : "flex items-center gap-1.5 rounded-md px-2 py-1.5 text-foreground hover:bg-muted/60"
                          }
                        >
                          <button
                            type="button"
                            onClick={() => handleSearchItemClick(item)}
                            onDoubleClick={() => handleSearchItemDoubleClick(item)}
                            className="flex min-w-0 flex-1 cursor-pointer items-start gap-2 text-left"
                          >
                            <EntryIcon
                              kind={item.kind}
                              targetKind={item.targetKind}
                              isGitRepo={item.isGitRepo}
                              name={item.name}
                              className="mt-0.5 size-4 shrink-0"
                            />
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-1.5">
                                <span className="truncate text-xs font-medium">{item.name}</span>
                                {item.isGitRepo ? (
                                  <Badge size="sm" variant="outline">
                                    Git
                                  </Badge>
                                ) : null}
                                {item.reason ? (
                                  <Badge size="sm" variant="info">
                                    {item.reason}
                                  </Badge>
                                ) : null}
                              </div>
                              <div className="truncate font-mono text-xs text-muted-foreground">
                                {item.relativePath}
                              </div>
                              {item.snippet ? (
                                <div className="mt-0.5 truncate font-mono text-xs text-muted-foreground/85">
                                  {item.snippet}
                                </div>
                              ) : null}
                            </div>
                          </button>
                          {isDir ? (
                            <SharedTooltipTrigger
                              label="打开目录"
                              render={
                                <Button
                                  type="button"
                                  size="icon-xs"
                                  variant="ghost"
                                  aria-label="在目录中打开"
                                  onClick={() => navigateToDir(item.path)}
                                />
                              }
                            >
                              <FolderOpenIcon />
                            </SharedTooltipTrigger>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          ) : viewMode === "columns" ? (
            <div
              ref={columnsScrollRef}
              data-testid="mac-picker-columns"
              className="flex min-h-0 flex-1 overflow-x-auto divide-x divide-border"
            >
              {columnPaths.map((colDir, colIndex) => {
                const state = dirCache[colDir];
                const nextColDir = columnPaths[colIndex + 1];
                return (
                  <div
                    key={colDir}
                    data-column-index={colIndex}
                    data-column-dir={colDir}
                    className="flex w-52 shrink-0 flex-col overflow-y-auto p-1"
                  >
                    {!state || state.status === "loading" ? (
                      <div className="flex items-center justify-center py-8 text-muted-foreground">
                        <Spinner className="size-3.5" />
                      </div>
                    ) : state.status === "error" ? (
                      <p role="alert" className="px-2 py-4 text-xs text-destructive">
                        {state.error}
                      </p>
                    ) : (state.data?.entries.length ?? 0) === 0 ? (
                      <p className="px-2 py-6 text-center text-xs text-muted-foreground">
                        空文件夹
                      </p>
                    ) : (
                      <>
                        {(state.data?.entries ?? []).map((entry) => {
                          const isDir = isDirectoryLike(entry);
                          const disabled = !isDir && !isEntrySelectable(entry, mode);
                          const isSelected = selectedEntry?.path === entry.path;
                          const isInChain = nextColDir === entry.path;
                          return (
                            <button
                              key={entry.path}
                              type="button"
                              disabled={disabled}
                              aria-disabled={disabled ? "true" : undefined}
                              aria-selected={isSelected || isInChain}
                              onClick={() => handleColumnEntryClick(colIndex, entry)}
                              onDoubleClick={() => handleColumnEntryDoubleClick(entry)}
                              className={
                                disabled
                                  ? "flex w-full cursor-default items-center gap-1.5 rounded-md px-2 py-1 text-left text-xs text-muted-foreground/50"
                                  : isSelected
                                    ? "flex w-full cursor-pointer items-center gap-1.5 rounded-md bg-primary/15 px-2 py-1 text-left text-xs font-medium text-foreground"
                                    : isInChain
                                      ? "flex w-full cursor-pointer items-center gap-1.5 rounded-md bg-accent px-2 py-1 text-left text-xs font-medium text-foreground"
                                      : "flex w-full cursor-pointer items-center gap-1.5 rounded-md px-2 py-1 text-left text-xs text-foreground hover:bg-muted/60"
                              }
                            >
                              <EntryIcon
                                kind={entry.kind}
                                targetKind={entry.targetKind}
                                isGitRepo={entry.isGitRepo}
                                name={entry.name}
                                className="size-3.5 shrink-0"
                              />
                              <span className="min-w-0 flex-1 truncate">{entry.name}</span>
                              {isDir ? (
                                <ChevronRightIcon className="size-3 shrink-0 text-muted-foreground/70" />
                              ) : null}
                            </button>
                          );
                        })}
                        {state.data?.truncated ? (
                          <div className="px-2 py-1.5 text-center text-xs text-muted-foreground">
                            仅显示前 {String(state.data.entries.length)} 项
                          </div>
                        ) : null}
                      </>
                    )}
                  </div>
                );
              })}
            </div>
          ) : (
            <div
              data-testid="mac-picker-list"
              className="flex min-h-0 flex-1 flex-col overflow-hidden"
            >
              <div className="grid grid-cols-[minmax(0,1fr)_8.5rem_4.5rem] items-center gap-2 border-b border-border bg-muted/25 px-3 py-1.5 text-xs font-medium text-muted-foreground">
                <button
                  type="button"
                  onClick={() => handleSortClick("name")}
                  className="inline-flex cursor-pointer items-center gap-1 text-left hover:text-foreground"
                >
                  <span>名称</span>
                  {sortField === "name" ? (
                    sortOrder === "asc" ? (
                      <ArrowUpIcon className="size-3" />
                    ) : (
                      <ArrowDownIcon className="size-3" />
                    )
                  ) : null}
                </button>
                <button
                  type="button"
                  onClick={() => handleSortClick("mtime")}
                  className="inline-flex cursor-pointer items-center gap-1 text-left hover:text-foreground"
                >
                  <span>修改时间</span>
                  {sortField === "mtime" ? (
                    sortOrder === "asc" ? (
                      <ArrowUpIcon className="size-3" />
                    ) : (
                      <ArrowDownIcon className="size-3" />
                    )
                  ) : null}
                </button>
                <button
                  type="button"
                  onClick={() => handleSortClick("size")}
                  className="inline-flex cursor-pointer items-center justify-end gap-1 text-right hover:text-foreground"
                >
                  <span>大小</span>
                  {sortField === "size" ? (
                    sortOrder === "asc" ? (
                      <ArrowUpIcon className="size-3" />
                    ) : (
                      <ArrowDownIcon className="size-3" />
                    )
                  ) : null}
                </button>
              </div>

              <div className="min-h-0 flex-1 overflow-y-auto p-1">
                {!currentListState || currentListState.status === "loading" ? (
                  <div className="flex items-center justify-center py-10 text-muted-foreground">
                    <Spinner className="size-4" />
                  </div>
                ) : currentListState.status === "error" ? (
                  <p role="alert" className="px-3 py-6 text-center text-xs text-destructive">
                    {currentListState.error}
                  </p>
                ) : (currentListState.data?.entries.length ?? 0) === 0 ? (
                  <p className="py-10 text-center text-xs text-muted-foreground">空文件夹</p>
                ) : (
                  <div className="flex flex-col gap-0.5">
                    {(currentListState.data?.entries ?? []).map((entry) => {
                      const isDir = isDirectoryLike(entry);
                      const disabled = !isDir && !isEntrySelectable(entry, mode);
                      const isSelected = selectedEntry?.path === entry.path;
                      return (
                        <button
                          key={entry.path}
                          type="button"
                          disabled={disabled}
                          aria-disabled={disabled ? "true" : undefined}
                          aria-selected={isSelected}
                          onClick={() => handleListEntryClick(entry)}
                          onDoubleClick={() => handleListEntryDoubleClick(entry)}
                          className={
                            disabled
                              ? "grid w-full cursor-default grid-cols-[minmax(0,1fr)_8.5rem_4.5rem] items-center gap-2 rounded-md px-2 py-1 text-left text-xs text-muted-foreground/50"
                              : isSelected
                                ? "grid w-full cursor-pointer grid-cols-[minmax(0,1fr)_8.5rem_4.5rem] items-center gap-2 rounded-md bg-primary/15 px-2 py-1 text-left text-xs font-medium text-foreground"
                                : "grid w-full cursor-pointer grid-cols-[minmax(0,1fr)_8.5rem_4.5rem] items-center gap-2 rounded-md px-2 py-1 text-left text-xs text-foreground hover:bg-muted/60"
                          }
                        >
                          <span className="flex min-w-0 items-center gap-1.5">
                            <EntryIcon
                              kind={entry.kind}
                              targetKind={entry.targetKind}
                              isGitRepo={entry.isGitRepo}
                              name={entry.name}
                              className="size-3.5 shrink-0"
                            />
                            <span className="min-w-0 truncate">{entry.name}</span>
                            {entry.isGitRepo ? (
                              <Badge size="sm" variant="outline">
                                Git
                              </Badge>
                            ) : null}
                          </span>
                          <span className="truncate font-mono text-xs text-muted-foreground">
                            {formatMtimeShort(entry.mtimeMs)}
                          </span>
                          <span className="truncate text-right font-mono text-xs text-muted-foreground">
                            {isDir ? "--" : formatByteSize(entry.size)}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>

        {/* Right Finder preview pane */}
        <aside
          data-testid="mac-picker-preview"
          className="hidden w-56 shrink-0 flex-col gap-3 overflow-y-auto bg-muted/15 p-3 md:flex"
        >
          {previewState.status === "loading" && !previewState.data ? (
            <div className="flex flex-1 items-center justify-center text-muted-foreground">
              <Spinner className="size-4" />
            </div>
          ) : previewState.data ? (
            <>
              <div className="flex flex-col items-center gap-1.5 pt-1 text-center">
                <div className="flex size-12 items-center justify-center rounded-xl border border-border/80 bg-muted/40">
                  <EntryIcon
                    kind={previewState.data.kind}
                    targetKind={previewState.data.targetKind}
                    isGitRepo={previewState.data.isGitRepo}
                    name={previewState.data.name}
                    className="size-6"
                  />
                </div>
                <div className="w-full break-all text-xs font-medium text-foreground">
                  {previewState.data.name}
                </div>
                <div className="text-xs text-muted-foreground">
                  {formatEntryKindLabel(previewState.data)}
                </div>
              </div>

              <div className="flex flex-col gap-1.5 border-t border-border/70 pt-2.5 text-xs">
                {previewState.data.gitBranch ? (
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-muted-foreground">分支</span>
                    <span className="inline-flex min-w-0 items-center gap-1 truncate font-mono text-foreground">
                      <GitBranchIcon className="size-3 shrink-0 text-primary" />
                      <span className="truncate">{previewState.data.gitBranch}</span>
                    </span>
                  </div>
                ) : null}
                {previewState.data.childCount !== null ? (
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-muted-foreground">包含</span>
                    <span className="font-mono text-foreground">
                      {String(previewState.data.childCount)}
                      {previewState.data.childCountMore ? "+" : ""} 项
                    </span>
                  </div>
                ) : null}
                {!isDirectoryLike(previewState.data) ? (
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-muted-foreground">大小</span>
                    <span className="font-mono text-foreground">
                      {formatByteSize(previewState.data.size)}
                    </span>
                  </div>
                ) : null}
                <div className="flex items-center justify-between gap-2">
                  <span className="text-muted-foreground">修改</span>
                  <span className="font-mono text-foreground">
                    {formatMtimeShort(previewState.data.mtimeMs)}
                  </span>
                </div>
              </div>

              {previewState.data.previewText !== null ? (
                <pre className="max-h-52 overflow-auto rounded-md border border-border/70 bg-background p-2 font-mono text-xs leading-relaxed whitespace-pre-wrap break-words text-foreground/90">
                  {previewState.data.previewText}
                </pre>
              ) : previewState.data.previewKind === "binary" ? (
                <div className="rounded-md border border-border/60 bg-muted/30 px-2.5 py-2 text-center text-xs text-muted-foreground">
                  二进制文件
                </div>
              ) : previewState.data.previewKind === "unreadable" ? (
                <div className="rounded-md border border-border/60 bg-muted/30 px-2.5 py-2 text-center text-xs text-muted-foreground">
                  无法读取
                </div>
              ) : null}
            </>
          ) : previewState.error ? (
            <p className="py-6 text-center text-xs text-muted-foreground">{previewState.error}</p>
          ) : null}
        </aside>
      </div>

      {/* Bottom path breadcrumb & actions bar */}
      <div className="flex items-center justify-between gap-3 border-t border-border bg-muted/30 px-3 py-2">
        <div className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden">
          {editingPath ? (
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <div className="flex items-center gap-1.5">
                <input
                  ref={pathInputRef}
                  type="text"
                  aria-label="路径输入"
                  autoComplete="off"
                  spellCheck={false}
                  value={pathDraft}
                  onChange={(event) => {
                    setPathDraft(event.currentTarget.value);
                    setPathEditError(null);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                      event.preventDefault();
                      event.stopPropagation();
                      handlePathEditSubmit();
                    } else if (event.key === "Escape") {
                      event.preventDefault();
                      event.stopPropagation();
                      setEditingPath(false);
                      setPathEditError(null);
                    }
                  }}
                  className="h-6 min-w-0 flex-1 rounded-sm border border-input bg-background px-2 font-mono text-xs text-foreground outline-none focus:border-ring"
                />
                <Button type="button" size="xs" variant="outline" onClick={handlePathEditSubmit}>
                  前往
                </Button>
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  aria-label="取消输入路径"
                  onClick={() => {
                    setEditingPath(false);
                    setPathEditError(null);
                  }}
                >
                  <XIcon />
                </Button>
              </div>
              {pathEditError ? (
                <span role="alert" className="text-xs text-destructive">
                  {pathEditError}
                </span>
              ) : null}
            </div>
          ) : (
            <div
              className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto"
              onDoubleClick={() => {
                setPathDraft(activeDir);
                setPathEditError(null);
                setEditingPath(true);
              }}
            >
              <nav aria-label="当前路径" className="flex min-w-0 items-center gap-0.5 text-xs">
                {breadcrumbs.map((segment, index) => {
                  const isLast = index === breadcrumbs.length - 1;
                  const isFileSegment =
                    isLast && selectedEntry !== null && !isDirectoryLike(selectedEntry);
                  return (
                    <span key={segment.path} className="inline-flex shrink-0 items-center gap-0.5">
                      {index > 0 ? (
                        <ChevronRightIcon className="size-3 text-muted-foreground/60" />
                      ) : null}
                      {isFileSegment ? (
                        <span className="max-w-36 truncate px-1 font-medium text-foreground">
                          {segment.label}
                        </span>
                      ) : (
                        <button
                          type="button"
                          onClick={() => navigateToDir(segment.path)}
                          className={
                            isLast
                              ? "max-w-36 cursor-pointer truncate rounded-sm px-1 py-0.5 font-medium text-foreground hover:bg-accent"
                              : "max-w-28 cursor-pointer truncate rounded-sm px-1 py-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
                          }
                        >
                          {segment.label}
                        </button>
                      )}
                    </span>
                  );
                })}
              </nav>
              <SharedTooltipTrigger
                label="输入路径"
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label="输入路径"
                    onClick={() => {
                      setPathDraft(activeDir);
                      setPathEditError(null);
                      setEditingPath(true);
                    }}
                  />
                }
              >
                <PencilIcon />
              </SharedTooltipTrigger>
            </div>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={props.busy}
            onClick={onCancel}
          >
            取消
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={confirmTarget === null || props.busy}
            onClick={() => {
              if (confirmTarget !== null) {
                confirmSelection(confirmTarget);
              }
            }}
          >
            {props.busy ? <Spinner className="size-3.5" /> : null}
            {confirmButtonLabel}
          </Button>
        </div>
      </div>

      <AlertDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open && !deletePending) {
            setDeleteTarget(null);
            setDeleteError(null);
          }
        }}
      >
        <AlertDialogPopup>
          {deleteTarget ? (
            <>
              <AlertDialogHeader>
                <AlertDialogTitle>删除文件夹</AlertDialogTitle>
                <AlertDialogDescription>
                  确定永久删除「{deleteTarget.name}」吗？此操作无法撤销。
                </AlertDialogDescription>
              </AlertDialogHeader>
              <div className="flex flex-col gap-2 px-6 pb-4">
                <div className="break-all rounded-md border border-border bg-muted/40 px-2.5 py-1.5 font-mono text-xs text-foreground">
                  {deleteTarget.path}
                </div>
                {deleteTarget.isGitRepo ||
                deletePreview?.isGitRepo ||
                (deletePreview !== null &&
                  deletePreview.childCount !== null &&
                  deletePreview.childCount > 0) ? (
                  <div className="flex flex-wrap items-center gap-1.5">
                    {deleteTarget.isGitRepo || deletePreview?.isGitRepo ? (
                      <Badge size="sm" variant="warning">
                        Git 仓库
                      </Badge>
                    ) : null}
                    {deletePreview !== null &&
                    deletePreview.childCount !== null &&
                    deletePreview.childCount > 0 ? (
                      <Badge size="sm" variant="secondary">
                        包含 {String(deletePreview.childCount)}
                        {deletePreview.childCountMore ? "+" : ""} 项
                      </Badge>
                    ) : null}
                  </div>
                ) : null}
                {deleteError ? (
                  <p role="alert" className="text-xs text-destructive">
                    {deleteError}
                  </p>
                ) : null}
              </div>
              <AlertDialogFooter>
                <AlertDialogClose
                  render={
                    <Button type="button" variant="outline" size="sm" disabled={deletePending} />
                  }
                >
                  取消
                </AlertDialogClose>
                <Button
                  type="button"
                  variant="destructive"
                  size="sm"
                  disabled={deletePending}
                  onClick={handleDeleteConfirm}
                >
                  {deletePending ? <Spinner className="size-3.5" /> : null}
                  确认删除
                </Button>
              </AlertDialogFooter>
            </>
          ) : null}
        </AlertDialogPopup>
      </AlertDialog>
    </div>
  );
}
