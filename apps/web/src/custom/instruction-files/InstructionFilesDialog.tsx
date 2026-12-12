/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom workbench instruction files viewer and editor dialog */
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import {
  AlertTriangleIcon,
  ArrowLeftIcon,
  CheckIcon,
  EyeIcon,
  FilePlus2Icon,
  FolderGit2Icon,
  FolderInputIcon,
  FolderRootIcon,
  GlobeIcon,
  Link2Icon,
  PencilIcon,
  RefreshCwIcon,
  SaveIcon,
  ScrollTextIcon,
  SearchIcon,
  UnlinkIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Checkbox } from "../../components/ui/checkbox";
import { Dialog, DialogPopup, DialogTitle } from "../../components/ui/dialog";
import { Input } from "../../components/ui/input";
import { Spinner } from "../../components/ui/spinner";
import { cn } from "../../lib/utils";
import {
  useProject,
  useProjects,
  useQuietThreadShell,
  useQuietThreadShells,
} from "../../state/entities";
import { filesystemEnvironment } from "../../state/filesystem";
import { useEnvironmentQuery } from "../../state/query";
import { SkillMarkdownView } from "../skill-search/SkillMarkdownView";
import { WorkbenchApiError } from "../workbench/api";
import {
  INSTRUCTION_FILE_NAMES,
  inspectInstructionFiles,
  isAbortError,
  scanInstructionFiles,
  symlinkInstructionFileToAgents,
  unlinkInstructionFileSymlink,
  writeInstructionFile,
  type InstructionFileEntryData,
  type InstructionFileName,
  type InstructionFilesInspectData,
  type InstructionScannedFileData,
} from "./api";
import {
  buildInstructionScopeTargets,
  buildOtherConversationOptions,
  formatComposerLinkPath,
  formatPathForDisplay,
  type InstructionScopeTarget,
  type OtherConversationImportOption,
} from "./scopeTargets";

interface SelectedInstructionLink {
  readonly path: string;
  readonly targetId: string;
  readonly targetLabel: string;
  readonly fileName: InstructionFileName;
  readonly linkPath: string;
}

type PendingGuardAction =
  | { readonly kind: "switch_target"; readonly targetId: string }
  | { readonly kind: "switch_file"; readonly file: InstructionFileName }
  | { readonly kind: "refresh" }
  | { readonly kind: "close" }
  | { readonly kind: "insert_links"; readonly paths: readonly string[] };

interface InspectState {
  readonly requestKey: string | null;
  readonly data: InstructionFilesInspectData | null;
  readonly error: string | null;
}

interface ScanState {
  readonly requestKey: string | null;
  readonly dirExists: boolean;
  readonly files: readonly InstructionScannedFileData[];
  readonly error: string | null;
}

function getEffectiveMtimeMs(entry: InstructionFileEntryData | null): number | null {
  if (!entry || entry.kind === "missing") return null;
  if (entry.kind === "symlink") return entry.targetMtimeMs;
  return entry.mtimeMs;
}

function isLinkableEntry(entry: InstructionFileEntryData | null): boolean {
  if (!entry) return false;
  return (entry.kind === "file" || entry.kind === "symlink") && entry.error === null;
}

function isEditableEntry(entry: InstructionFileEntryData | null): boolean {
  if (!entry) return false;
  if (entry.tooLarge || entry.error !== null) return false;
  return entry.kind === "missing" || entry.kind === "file" || entry.kind === "symlink";
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function formatShortTime(value: number | string | null): string | null {
  if (value === null) return null;
  const date = typeof value === "number" ? new Date(value) : new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  try {
    return date.toLocaleString("zh-CN", {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return null;
  }
}

function ScopeIcon({ group }: { readonly group: InstructionScopeTarget["group"] }) {
  if (group === "root") return <FolderRootIcon className="size-3.5 shrink-0" />;
  if (group === "subrepo") return <FolderGit2Icon className="size-3.5 shrink-0" />;
  return <GlobeIcon className="size-3.5 shrink-0" />;
}

export interface InstructionFilesDialogContentProps {
  readonly environmentId: EnvironmentId;
  readonly gitCwd: string | null;
  readonly targets: readonly InstructionScopeTarget[];
  readonly otherConversations: readonly OtherConversationImportOption[];
  readonly onInsertLinks: (paths: readonly string[]) => boolean;
  readonly onClose: () => void;
}

export function InstructionFilesDialogContent({
  environmentId,
  gitCwd,
  targets,
  otherConversations,
  onInsertLinks,
  onClose,
}: InstructionFilesDialogContentProps) {
  const [selectedTargetId, setSelectedTargetId] = useState<string>(
    () => targets[0]?.id ?? "global",
  );
  const [activeFile, setActiveFile] = useState<InstructionFileName>("AGENTS.md");
  const [viewMode, setViewMode] = useState<"edit" | "preview">("edit");
  const [reloadNonce, setReloadNonce] = useState(0);

  const [inspectState, setInspectState] = useState<InspectState>({
    requestKey: null,
    data: null,
    error: null,
  });

  const [draftText, setDraftText] = useState("");
  const [saving, setSaving] = useState(false);
  const [mutatingLink, setMutatingLink] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [saveConflict, setSaveConflict] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [pendingAction, setPendingAction] = useState<PendingGuardAction | null>(null);
  const [pendingSymlinkOverwrite, setPendingSymlinkOverwrite] = useState(false);
  const [selectedLinks, setSelectedLinks] = useState<readonly SelectedInstructionLink[]>([]);

  // Import from other conversations state
  const [importOpen, setImportOpen] = useState(false);
  const [importSearch, setImportSearch] = useState("");
  const [selectedImportThreadId, setSelectedImportThreadId] = useState<ThreadId | null>(null);
  const [scanState, setScanState] = useState<ScanState>({
    requestKey: null,
    dirExists: true,
    files: [],
    error: null,
  });
  const [selectedScannedPath, setSelectedScannedPath] = useState<string | null>(null);

  const inspectSeqRef = useRef(0);
  const scanSeqRef = useRef(0);

  const effectiveTarget: InstructionScopeTarget = targets.find(
    (target) => target.id === selectedTargetId,
  ) ??
    targets[0] ?? {
      id: "global",
      group: "other",
      scope: "global",
      dir: null,
      label: "全局规则",
      badge: null,
      pathHint: "~/.codex · ~/.claude · ~/.gemini",
    };

  const inspectRequestKey = `${environmentId}\0${effectiveTarget.id}\0${String(reloadNonce)}`;
  const inspectLoading = inspectState.requestKey !== inspectRequestKey;
  const inspectError = inspectLoading ? null : inspectState.error;
  const inspectReady = !inspectLoading && inspectState.error === null && inspectState.data !== null;

  const currentFiles = inspectReady && inspectState.data ? inspectState.data.files : [];
  const activeEntry = currentFiles.find((entry) => entry.name === activeFile) ?? null;
  const agentsEntry = currentFiles.find((entry) => entry.name === "AGENTS.md") ?? null;
  const agentsExists =
    agentsEntry !== null &&
    (agentsEntry.kind === "file" || (agentsEntry.kind === "symlink" && agentsEntry.error === null));

  const serverContent = activeEntry?.content ?? "";
  const canEditActive = inspectReady && isEditableEntry(activeEntry);
  const isDirty = canEditActive && draftText !== serverContent;
  const canLinkActive = inspectReady && isLinkableEntry(activeEntry);

  const currentOwnerKey = `${effectiveTarget.id}\0${activeFile}`;
  const latestStateRef = useRef<{
    activeFile: InstructionFileName;
    ownerKey: string;
    draftText: string;
  }>({
    activeFile,
    ownerKey: currentOwnerKey,
    draftText,
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps latest draft metadata in a ref so async inspect/save callbacks can check whether the user typed newer text without racing
  useEffect(() => {
    latestStateRef.current = {
      activeFile,
      ownerKey: currentOwnerKey,
      draftText,
    };
  }, [activeFile, currentOwnerKey, draftText]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads instruction files from local Sidecar for the active target directory with AbortController cancellation
  useEffect(() => {
    const seq = inspectSeqRef.current + 1;
    inspectSeqRef.current = seq;
    const controller = new AbortController();

    void inspectInstructionFiles(
      {
        environmentId,
        scope: effectiveTarget.scope,
        dir: effectiveTarget.dir,
      },
      controller.signal,
    ).then(
      (data) => {
        if (inspectSeqRef.current !== seq) return;
        setInspectState({
          requestKey: inspectRequestKey,
          data,
          error: null,
        });
        setActionError(null);
        setSaveConflict(false);
        setPendingSymlinkOverwrite(false);
        const matched = data.files.find((item) => item.name === latestStateRef.current.activeFile);
        const nextText = matched?.content ?? "";
        latestStateRef.current.draftText = nextText;
        setDraftText(nextText);
      },
      (error: unknown) => {
        if (isAbortError(error) || inspectSeqRef.current !== seq) return;
        setInspectState({
          requestKey: inspectRequestKey,
          data: null,
          error: error instanceof Error ? error.message : "读取规则文件失败。",
        });
      },
    );

    return () => {
      controller.abort();
    };
  }, [environmentId, effectiveTarget.scope, effectiveTarget.dir, inspectRequestKey]);

  const filteredConversations = (() => {
    const keyword = importSearch.trim().toLowerCase();
    if (!keyword) return otherConversations;
    return otherConversations.filter(
      (conv) =>
        conv.title.toLowerCase().includes(keyword) ||
        conv.projectTitle.toLowerCase().includes(keyword) ||
        (conv.branch?.toLowerCase().includes(keyword) ?? false),
    );
  })();

  const selectedImportConversation =
    filteredConversations.find((conv) => conv.threadId === selectedImportThreadId) ??
    filteredConversations[0] ??
    null;

  const scanRequestKey =
    importOpen && selectedImportConversation !== null
      ? `${environmentId}\0${selectedImportConversation.threadId}\0${selectedImportConversation.dir}`
      : null;
  const scanLoading = scanRequestKey !== null && scanState.requestKey !== scanRequestKey;
  const scanError = scanLoading ? null : scanState.error;
  const scanFiles = scanRequestKey !== null && !scanLoading ? scanState.files : [];
  const scanDirExists = scanRequestKey !== null && !scanLoading ? scanState.dirExists : true;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scans another conversation directory from local Sidecar when selected in import view, aborting stale scans on switch or close
  useEffect(() => {
    if (scanRequestKey === null || selectedImportConversation === null) {
      scanSeqRef.current += 1;
      return;
    }

    const seq = scanSeqRef.current + 1;
    scanSeqRef.current = seq;
    const controller = new AbortController();
    const conv = selectedImportConversation;

    void scanInstructionFiles({ environmentId, dir: conv.dir }, controller.signal).then(
      (result) => {
        if (scanSeqRef.current !== seq) return;
        const prioritized = [...result.files].toSorted((left, right) => {
          const leftMatch = left.name === latestStateRef.current.activeFile ? 0 : 1;
          const rightMatch = right.name === latestStateRef.current.activeFile ? 0 : 1;
          if (leftMatch !== rightMatch) return leftMatch - rightMatch;
          if (left.relativeDir !== right.relativeDir) {
            return left.relativeDir.localeCompare(right.relativeDir);
          }
          return left.name.localeCompare(right.name);
        });
        setScanState({
          requestKey: scanRequestKey,
          dirExists: result.dirExists,
          files: prioritized,
          error: null,
        });
        setSelectedScannedPath(prioritized[0]?.path ?? null);
      },
      (error: unknown) => {
        if (isAbortError(error) || scanSeqRef.current !== seq) return;
        setScanState({
          requestKey: scanRequestKey,
          dirExists: true,
          files: [],
          error: error instanceof Error ? error.message : "扫描对话规则文件失败。",
        });
      },
    );

    return () => {
      controller.abort();
    };
  }, [environmentId, scanRequestKey, selectedImportConversation]);

  const applyInspectUpdate = (
    data: InstructionFilesInspectData,
    requestKey: string,
    preserveUserDraftIfChanged?: { readonly ownerKey: string; readonly submittedText: string },
  ) => {
    setInspectState({
      requestKey,
      data,
      error: null,
    });
    const refreshedEntry = data.files.find(
      (item) => item.name === latestStateRef.current.activeFile,
    );
    const serverText = refreshedEntry?.content ?? "";
    const keepNewerUserInput =
      preserveUserDraftIfChanged !== undefined &&
      latestStateRef.current.ownerKey === preserveUserDraftIfChanged.ownerKey &&
      latestStateRef.current.draftText !== preserveUserDraftIfChanged.submittedText;
    if (!keepNewerUserInput) {
      latestStateRef.current.draftText = serverText;
      setDraftText(serverText);
    }
  };

  const executeGuardAction = (action: PendingGuardAction) => {
    setPendingAction(null);
    setPendingSymlinkOverwrite(false);
    setActionError(null);
    setSaveConflict(false);
    setNotice(null);

    if (action.kind === "close") {
      onClose();
      return;
    }
    if (action.kind === "insert_links") {
      const inserted = onInsertLinks(action.paths);
      if (!inserted) {
        setActionError("对话框正忙，暂时无法带入链接，请稍后再试。");
        return;
      }
      onClose();
      return;
    }
    if (action.kind === "refresh") {
      setReloadNonce((prev) => prev + 1);
      return;
    }
    if (action.kind === "switch_target") {
      setImportOpen(false);
      setSelectedTargetId(action.targetId);
      return;
    }
    if (action.kind === "switch_file") {
      latestStateRef.current.activeFile = action.file;
      setActiveFile(action.file);
      const nextEntry = currentFiles.find((item) => item.name === action.file);
      const nextText = nextEntry?.content ?? "";
      latestStateRef.current.draftText = nextText;
      setDraftText(nextText);
    }
  };

  const requestGuardedAction = (action: PendingGuardAction) => {
    if (saving || mutatingLink) return;
    if (isDirty) {
      setPendingAction(action);
      return;
    }
    executeGuardAction(action);
  };

  const handleSave = async (options?: {
    readonly force?: boolean;
    readonly afterSuccess?: PendingGuardAction;
  }): Promise<boolean> => {
    if (!inspectReady || !canEditActive || saving || mutatingLink) return false;
    const targetId = effectiveTarget.id;
    const requestKey = inspectRequestKey;
    const ownerKey = `${targetId}\0${activeFile}`;
    const submittedText = draftText;
    const expectedMtimeMs = getEffectiveMtimeMs(activeEntry);

    setSaving(true);
    setActionError(null);
    setSaveConflict(false);
    setNotice(null);

    try {
      const fresh = await writeInstructionFile({
        environmentId,
        scope: effectiveTarget.scope,
        dir: effectiveTarget.dir,
        file: activeFile,
        content: submittedText,
        expectedMtimeMs,
        force: options?.force === true,
      });
      if (effectiveTarget.id === targetId) {
        applyInspectUpdate(fresh, requestKey, { ownerKey, submittedText });
      }
      setNotice(
        activeEntry?.kind === "symlink" && activeEntry.symlinkTarget
          ? `已保存并同步至 ${activeEntry.symlinkTarget}`
          : `已保存 ${activeFile}`,
      );
      setSaving(false);
      if (options?.afterSuccess) {
        const nextAction = options.afterSuccess;
        if (nextAction.kind === "insert_links" && nextAction.paths.length === 0) {
          const freshEntry = fresh.files.find((item) => item.name === activeFile);
          if (freshEntry) {
            executeGuardAction({
              kind: "insert_links",
              paths: [formatComposerLinkPath(freshEntry.path, gitCwd)],
            });
          }
        } else {
          executeGuardAction(nextAction);
        }
      }
      return true;
    } catch (error: unknown) {
      setSaving(false);
      if (error instanceof WorkbenchApiError && error.code === "file_conflict") {
        setSaveConflict(true);
        setActionError(error.message);
        return false;
      }
      setActionError(error instanceof Error ? error.message : "保存失败，请重试。");
      return false;
    }
  };

  const handleSymlinkToAgents = async (overwrite: boolean) => {
    if (!inspectReady || !activeEntry || activeFile === "AGENTS.md" || saving || mutatingLink) {
      return;
    }
    const needsConfirm =
      !overwrite &&
      (isDirty ||
        (activeEntry.kind === "file" && activeEntry.sizeBytes > 0) ||
        (activeEntry.kind === "symlink" && !activeEntry.symlinksToAgents));
    if (needsConfirm) {
      setPendingSymlinkOverwrite(true);
      return;
    }

    const targetId = effectiveTarget.id;
    const requestKey = inspectRequestKey;
    setMutatingLink(true);
    setPendingSymlinkOverwrite(false);
    setActionError(null);
    setSaveConflict(false);
    setNotice(null);

    try {
      const fresh = await symlinkInstructionFileToAgents({
        environmentId,
        scope: effectiveTarget.scope,
        dir: effectiveTarget.dir,
        file: activeFile,
        overwrite,
        expectedMtimeMs: getEffectiveMtimeMs(activeEntry),
      });
      if (effectiveTarget.id === targetId) {
        applyInspectUpdate(fresh, requestKey);
      }
      setNotice(`已将 ${activeFile} 软链到 AGENTS.md`);
      setMutatingLink(false);
    } catch (error: unknown) {
      setMutatingLink(false);
      if (error instanceof WorkbenchApiError && error.code === "overwrite_required") {
        setPendingSymlinkOverwrite(true);
      } else {
        setActionError(error instanceof Error ? error.message : "创建软链失败。");
      }
    }
  };

  const handleUnlinkSymlink = async (copyContent: boolean) => {
    if (!inspectReady || !activeEntry || saving || mutatingLink) return;
    const targetId = effectiveTarget.id;
    const requestKey = inspectRequestKey;
    setMutatingLink(true);
    setActionError(null);
    setSaveConflict(false);
    setNotice(null);

    try {
      const fresh = await unlinkInstructionFileSymlink({
        environmentId,
        scope: effectiveTarget.scope,
        dir: effectiveTarget.dir,
        file: activeFile,
        copyContent,
      });
      if (effectiveTarget.id === targetId) {
        applyInspectUpdate(fresh, requestKey);
      }
      setNotice(copyContent ? "已解除软链并保留为独立文件" : "已移除软链");
      setMutatingLink(false);
    } catch (error: unknown) {
      setMutatingLink(false);
      setActionError(error instanceof Error ? error.message : "解除软链失败。");
    }
  };

  const activeIsSelectedForLink =
    activeEntry !== null && selectedLinks.some((item) => item.path === activeEntry.path);

  const toggleSelectActiveForLink = (checked: boolean) => {
    if (!activeEntry || !canLinkActive) return;
    setSelectedLinks((prev) => {
      if (!checked) {
        return prev.filter((item) => item.path !== activeEntry.path);
      }
      if (prev.some((item) => item.path === activeEntry.path)) {
        return prev;
      }
      return [
        ...prev,
        {
          path: activeEntry.path,
          targetId: effectiveTarget.id,
          targetLabel: effectiveTarget.label,
          fileName: activeEntry.name,
          linkPath: formatComposerLinkPath(activeEntry.path, gitCwd),
        },
      ];
    });
  };

  const removeSelectedLink = (filePath: string) => {
    setSelectedLinks((prev) => prev.filter((item) => item.path !== filePath));
  };

  const handleInsertAction = () => {
    if (selectedLinks.length > 0) {
      requestGuardedAction({
        kind: "insert_links",
        paths: selectedLinks.map((item) => item.linkPath),
      });
      return;
    }
    if (!activeEntry) return;
    if (canLinkActive) {
      requestGuardedAction({
        kind: "insert_links",
        paths: [formatComposerLinkPath(activeEntry.path, gitCwd)],
      });
      return;
    }
    if (isDirty) {
      setPendingAction({ kind: "insert_links", paths: [] });
    }
  };

  const handleApplyImport = (file: InstructionScannedFileData, mode: "replace" | "append") => {
    if (!canEditActive) {
      setActionError(`当前 ${activeFile} 不可编辑，无法导入。`);
      return;
    }
    const nextText =
      mode === "append" && draftText.trim().length > 0
        ? `${draftText.trimEnd()}\n\n${file.content}`
        : file.content;
    latestStateRef.current.draftText = nextText;
    setDraftText(nextText);
    setImportOpen(false);
    setViewMode("edit");
    setActionError(null);
    const sourceTitle = selectedImportConversation?.title ?? "其他对话";
    const sourceLoc = file.relativeDir ? `${file.relativeDir}/${file.name}` : file.name;
    setNotice(
      mode === "append"
        ? `已从「${sourceTitle}」(${sourceLoc}) 追加，请保存生效`
        : `已从「${sourceTitle}」(${sourceLoc}) 导入，请保存生效`,
    );
  };

  const selectedScannedFile =
    scanFiles.find((item) => item.path === selectedScannedPath) ?? scanFiles[0] ?? null;

  const rootTargets = targets.filter((target) => target.group === "root");
  const subrepoTargets = targets.filter((target) => target.group === "subrepo");
  const otherTargets = targets.filter((target) => target.group === "other");

  const countSelectedInTarget = (targetId: string): number =>
    selectedLinks.filter((item) => item.targetId === targetId).length;

  const renderScopeButton = (target: InstructionScopeTarget) => {
    const active = target.id === effectiveTarget.id;
    const selectedCount = countSelectedInTarget(target.id);
    return (
      <button
        key={target.id}
        type="button"
        onClick={() => {
          if (target.id !== effectiveTarget.id) {
            requestGuardedAction({ kind: "switch_target", targetId: target.id });
          }
        }}
        className={cn(
          "flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs transition-all",
          active
            ? "bg-background font-medium text-foreground shadow-xs ring-1 ring-border/70"
            : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
        )}
      >
        <ScopeIcon group={target.group} />
        <span className="min-w-0 flex-1 truncate">{target.label}</span>
        {target.badge ? (
          <span className="shrink-0 text-2xs text-muted-foreground">{target.badge}</span>
        ) : null}
        {selectedCount > 0 ? (
          <span className="flex min-w-4 shrink-0 items-center justify-center rounded-full bg-primary px-1 text-2xs font-medium text-primary-foreground">
            {selectedCount}
          </span>
        ) : null}
      </button>
    );
  };

  const handleOpenChange = (open: boolean) => {
    if (open) return;
    if (importOpen) {
      setImportOpen(false);
      return;
    }
    requestGuardedAction({ kind: "close" });
  };

  const mtimeLabel = formatShortTime(getEffectiveMtimeMs(activeEntry));
  const insertDisabled =
    saving ||
    mutatingLink ||
    (selectedLinks.length === 0 && !canLinkActive && !(isDirty && canEditActive));

  const activeDisplayPath = activeEntry
    ? formatPathForDisplay(activeEntry.path)
    : effectiveTarget.pathHint;

  const statusMeta = (() => {
    if (notice && !actionError) return notice;
    if (isDirty) return "未保存修改";
    if (!inspectReady || !activeEntry) return null;
    if (activeEntry.kind === "missing") return "尚未创建";
    const parts: string[] = [formatByteSize(activeEntry.sizeBytes)];
    if (mtimeLabel) parts.push(`更新 ${mtimeLabel}`);
    return parts.join(" · ");
  })();

  return (
    <Dialog open onOpenChange={handleOpenChange}>
      <DialogPopup
        showCloseButton={false}
        className="overflow-hidden sm:max-w-5xl"
        onKeyDown={(event) => {
          if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
            event.preventDefault();
            if (!importOpen && isDirty && canEditActive && !saving && !mutatingLink) {
              void handleSave();
            }
          }
        }}
      >
        <DialogTitle className="sr-only">规则文件</DialogTitle>

        {importOpen ? (
          /* Dedicated full-width 2-column import workspace */
          <div className="flex h-144 max-h-dvh flex-col overflow-hidden bg-background sm:h-168">
            <div className="flex shrink-0 items-center justify-between gap-3 border-b border-border/60 px-5 py-3">
              <div className="flex min-w-0 items-center gap-2.5">
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  onClick={() => setImportOpen(false)}
                >
                  <ArrowLeftIcon className="size-3.5" />
                  返回
                </Button>
                <span className="text-sm font-semibold tracking-tight text-foreground">
                  从其他对话导入
                </span>
                <span className="hidden truncate rounded-md bg-muted/60 px-2 py-0.5 text-2xs text-muted-foreground sm:inline">
                  目标：{effectiveTarget.label} / {activeFile}
                </span>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label="关闭"
                onClick={() => requestGuardedAction({ kind: "close" })}
              >
                <XIcon className="size-4" />
              </Button>
            </div>

            <div className="grid min-h-0 flex-1 grid-cols-1 divide-y divide-border/60 overflow-hidden sm:grid-cols-12 sm:divide-x sm:divide-y-0">
              {/* Left: searchable conversation list */}
              <div className="flex min-h-0 flex-col overflow-hidden bg-muted/20 sm:col-span-5">
                <div className="flex items-center gap-2 border-b border-border/50 px-3 py-2.5">
                  <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" />
                  <Input
                    size="sm"
                    value={importSearch}
                    onChange={(event) => setImportSearch(event.target.value)}
                    placeholder="搜索对话标题、项目或分支…"
                  />
                </div>
                <div className="min-h-0 flex-1 overflow-y-auto p-2">
                  {filteredConversations.length === 0 ? (
                    <div className="flex h-full min-h-40 items-center justify-center px-4 text-center text-xs text-muted-foreground">
                      没有可导入的其他本机对话
                    </div>
                  ) : (
                    <div className="flex flex-col gap-1">
                      {filteredConversations.map((conv) => {
                        const selected = conv.threadId === selectedImportConversation?.threadId;
                        const updatedLabel = formatShortTime(conv.updatedAt);
                        return (
                          <button
                            key={conv.threadId}
                            type="button"
                            onClick={() => setSelectedImportThreadId(conv.threadId)}
                            className={cn(
                              "flex w-full flex-col gap-1 rounded-lg px-3 py-2.5 text-left transition-all",
                              selected
                                ? "bg-background text-foreground shadow-xs ring-1 ring-border/70"
                                : "text-foreground/90 hover:bg-muted/60",
                            )}
                          >
                            <div className="flex items-center gap-1.5">
                              <span className="min-w-0 flex-1 truncate text-xs font-medium">
                                {conv.title}
                              </span>
                              {conv.isWorktree ? (
                                <Badge variant="outline" size="sm">
                                  worktree
                                </Badge>
                              ) : null}
                            </div>
                            <div className="flex items-center gap-1.5 text-2xs text-muted-foreground">
                              <span className="truncate">{conv.projectTitle}</span>
                              {conv.branch ? (
                                <>
                                  <span>·</span>
                                  <span className="truncate font-mono">{conv.branch}</span>
                                </>
                              ) : null}
                              {updatedLabel ? (
                                <span className="ml-auto shrink-0">{updatedLabel}</span>
                              ) : null}
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              </div>

              {/* Right: discovered files + preview + import action */}
              <div className="flex min-h-0 flex-col overflow-hidden bg-background sm:col-span-7">
                {selectedImportConversation === null ? (
                  <div className="flex flex-1 items-center justify-center p-6 text-xs text-muted-foreground">
                    选择左侧对话查看规则文件
                  </div>
                ) : scanLoading ? (
                  <div className="flex flex-1 items-center justify-center gap-2 p-6 text-xs text-muted-foreground">
                    <Spinner />
                    <span>正在扫描规则文件…</span>
                  </div>
                ) : scanError ? (
                  <div className="flex flex-1 items-center justify-center p-6 text-xs text-destructive">
                    {scanError}
                  </div>
                ) : !scanDirExists ? (
                  <div className="flex flex-1 items-center justify-center p-6 text-xs text-muted-foreground">
                    该对话的工作目录已不存在
                  </div>
                ) : scanFiles.length === 0 ? (
                  <div className="flex flex-1 items-center justify-center p-6 text-xs text-muted-foreground">
                    该对话下暂无 AGENTS.md、CLAUDE.md 或 GEMINI.md
                  </div>
                ) : (
                  <>
                    <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-border/50 px-4 py-2.5">
                      {scanFiles.map((file) => {
                        const picked = selectedScannedFile?.path === file.path;
                        const locLabel = file.relativeDir || "根目录";
                        return (
                          <button
                            key={file.path}
                            type="button"
                            onClick={() => setSelectedScannedPath(file.path)}
                            className={cn(
                              "inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs transition-all",
                              picked
                                ? "bg-accent font-medium text-accent-foreground ring-1 ring-border/70"
                                : "bg-muted/40 text-muted-foreground hover:bg-muted/80 hover:text-foreground",
                            )}
                          >
                            <span className="font-mono">{file.name}</span>
                            <span className="text-2xs opacity-75">{locLabel}</span>
                            {file.kind === "symlink" ? (
                              <Link2Icon className="size-3 text-primary" />
                            ) : null}
                          </button>
                        );
                      })}
                    </div>

                    {selectedScannedFile ? (
                      <>
                        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
                          <pre className="whitespace-pre-wrap break-words font-mono text-xs leading-6 text-foreground">
                            {selectedScannedFile.content || "（空文件）"}
                          </pre>
                        </div>
                        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-border/60 px-5 py-3">
                          <span className="min-w-0 truncate font-mono text-2xs text-muted-foreground">
                            {formatPathForDisplay(selectedScannedFile.path)} ·{" "}
                            {formatByteSize(selectedScannedFile.sizeBytes)}
                          </span>
                          <div className="flex shrink-0 items-center gap-2">
                            {draftText.trim().length > 0 ? (
                              <>
                                <Button
                                  type="button"
                                  variant="outline"
                                  size="sm"
                                  disabled={!canEditActive}
                                  onClick={() => handleApplyImport(selectedScannedFile, "append")}
                                >
                                  追加到末尾
                                </Button>
                                <Button
                                  type="button"
                                  variant="default"
                                  size="sm"
                                  disabled={!canEditActive}
                                  onClick={() => handleApplyImport(selectedScannedFile, "replace")}
                                >
                                  替换当前内容
                                </Button>
                              </>
                            ) : (
                              <Button
                                type="button"
                                variant="default"
                                size="sm"
                                disabled={!canEditActive}
                                onClick={() => handleApplyImport(selectedScannedFile, "replace")}
                              >
                                导入到 {activeFile}
                              </Button>
                            )}
                          </div>
                        </div>
                      </>
                    ) : null}
                  </>
                )}
              </div>
            </div>
          </div>
        ) : (
          /* Main calm 2-column studio sheet */
          <div className="flex h-144 max-h-dvh flex-col overflow-hidden bg-background sm:h-168 sm:flex-row">
            {/* Mobile top bar + scope picker */}
            <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/60 px-4 py-2.5 sm:hidden">
              <div className="flex min-w-0 flex-1 items-center gap-2">
                <ScrollTextIcon className="size-4 shrink-0 text-muted-foreground" />
                <select
                  aria-label="切换目录范围"
                  value={effectiveTarget.id}
                  onChange={(event) => {
                    const nextId = event.target.value;
                    if (nextId !== effectiveTarget.id) {
                      requestGuardedAction({ kind: "switch_target", targetId: nextId });
                    }
                  }}
                  className="min-w-0 flex-1 rounded-md border border-input bg-background px-2 py-1 text-xs font-medium text-foreground outline-none focus-visible:border-ring"
                >
                  {targets.map((target) => (
                    <option key={target.id} value={target.id}>
                      {target.badge ? `${target.label}（${target.badge}）` : target.label}
                    </option>
                  ))}
                </select>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label="从其他对话导入"
                  onClick={() => setImportOpen(true)}
                >
                  <FolderInputIcon className="size-3.5" />
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label="关闭"
                  onClick={() => requestGuardedAction({ kind: "close" })}
                >
                  <XIcon className="size-4" />
                </Button>
              </div>
            </div>

            {/* Desktop left navigation rail */}
            <aside
              aria-label="目录范围"
              className="hidden w-56 shrink-0 flex-col border-r border-border/60 bg-muted/30 sm:flex"
            >
              <div className="flex items-center gap-2 px-4 pt-4 pb-3">
                <ScrollTextIcon className="size-4 shrink-0 text-muted-foreground" />
                <span className="text-sm font-semibold tracking-tight text-foreground">
                  规则文件
                </span>
              </div>

              <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-2.5 pb-3">
                {rootTargets.length > 0 ? (
                  <div className="flex flex-col gap-1">
                    {rootTargets.map((target) => renderScopeButton(target))}
                  </div>
                ) : null}

                {subrepoTargets.length > 0 ? (
                  <div className="flex flex-col gap-1">
                    <div className="px-2.5 pb-0.5 text-2xs font-medium text-muted-foreground/80">
                      子仓库（{subrepoTargets.length}）
                    </div>
                    {subrepoTargets.map((target) => renderScopeButton(target))}
                  </div>
                ) : null}

                {otherTargets.length > 0 ? (
                  <div className="mt-auto flex flex-col gap-1 border-t border-border/50 pt-3">
                    <div className="px-2.5 pb-0.5 text-2xs font-medium text-muted-foreground/80">
                      其他范围
                    </div>
                    {otherTargets.map((target) => renderScopeButton(target))}
                  </div>
                ) : null}
              </div>

              <div className="border-t border-border/50 p-2.5">
                <button
                  type="button"
                  onClick={() => setImportOpen(true)}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs text-muted-foreground transition-colors hover:bg-muted/70 hover:text-foreground"
                >
                  <FolderInputIcon className="size-3.5 shrink-0" />
                  <span className="min-w-0 flex-1 truncate">从其他对话导入</span>
                  {otherConversations.length > 0 ? (
                    <span className="shrink-0 text-2xs text-muted-foreground/70">
                      {otherConversations.length}
                    </span>
                  ) : null}
                </button>
              </div>
            </aside>

            {/* Right document workspace */}
            <div className="flex min-w-0 flex-1 flex-col overflow-hidden bg-background">
              {/* Unified top chrome: segmented file tabs + view toggle + refresh/close */}
              <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border/60 px-5 py-2.5">
                <div
                  role="tablist"
                  aria-label="规则文件列表"
                  className="inline-flex items-center gap-0.5 rounded-lg bg-muted/50 p-0.5"
                >
                  {INSTRUCTION_FILE_NAMES.map((fileName) => {
                    const entry = currentFiles.find((item) => item.name === fileName) ?? null;
                    const active = fileName === activeFile;
                    const isMissing = inspectReady && entry?.kind === "missing";
                    const isSymlink = inspectReady && entry?.kind === "symlink";
                    const isBroken = inspectReady && entry?.kind === "broken_symlink";
                    const isChecked =
                      entry !== null && selectedLinks.some((item) => item.path === entry.path);
                    return (
                      <button
                        key={fileName}
                        type="button"
                        role="tab"
                        aria-selected={active}
                        onClick={() => {
                          if (fileName !== activeFile) {
                            requestGuardedAction({ kind: "switch_file", file: fileName });
                          }
                        }}
                        className={cn(
                          "inline-flex items-center gap-1.5 rounded-md px-3 py-1 text-xs transition-all",
                          active
                            ? "bg-background font-medium text-foreground shadow-xs"
                            : isMissing
                              ? "text-muted-foreground/65 hover:text-foreground"
                              : "text-muted-foreground hover:text-foreground",
                        )}
                      >
                        <span>{fileName}</span>
                        {isSymlink ? <Link2Icon className="size-3 text-primary" /> : null}
                        {isBroken ? (
                          <AlertTriangleIcon className="size-3 text-destructive" />
                        ) : null}
                        {active && isDirty ? (
                          <span aria-label="未保存" className="size-1.5 rounded-full bg-primary" />
                        ) : null}
                        {isChecked ? <CheckIcon className="size-3 text-primary" /> : null}
                      </button>
                    );
                  })}
                </div>

                <div className="flex items-center gap-1.5">
                  <div className="inline-flex items-center gap-0.5 rounded-lg bg-muted/50 p-0.5">
                    <button
                      type="button"
                      onClick={() => setViewMode("edit")}
                      className={cn(
                        "inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs transition-all",
                        viewMode === "edit"
                          ? "bg-background font-medium text-foreground shadow-xs"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      <PencilIcon className="size-3" />
                      编辑
                    </button>
                    <button
                      type="button"
                      onClick={() => setViewMode("preview")}
                      className={cn(
                        "inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs transition-all",
                        viewMode === "preview"
                          ? "bg-background font-medium text-foreground shadow-xs"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      <EyeIcon className="size-3" />
                      预览
                    </button>
                  </div>

                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label="刷新"
                    disabled={inspectLoading || saving || mutatingLink}
                    onClick={() => requestGuardedAction({ kind: "refresh" })}
                  >
                    <RefreshCwIcon className={cn("size-3.5", inspectLoading && "animate-spin")} />
                  </Button>

                  <span className="hidden sm:inline-flex">
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      aria-label="关闭"
                      onClick={() => requestGuardedAction({ kind: "close" })}
                    >
                      <XIcon className="size-4" />
                    </Button>
                  </span>
                </div>
              </div>

              {/* Quiet document context strip (path + contextual symlink actions, no heavy chrome) */}
              {!inspectLoading && !inspectError ? (
                <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 px-5 pt-3 pb-1.5 text-xs">
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <span className="max-w-md truncate font-mono text-2xs text-muted-foreground">
                      {activeDisplayPath}
                    </span>
                    {activeEntry?.kind === "missing" ? (
                      <Badge variant="outline" size="sm">
                        未创建
                      </Badge>
                    ) : null}
                    {activeEntry?.kind === "file" && activeEntry.includesAgentsDirective ? (
                      <Badge variant="secondary" size="sm">
                        引用 AGENTS.md
                      </Badge>
                    ) : null}
                    {activeEntry?.kind === "symlink" ? (
                      <Badge
                        variant="secondary"
                        size="sm"
                        title={
                          activeEntry.resolvedPath
                            ? `真实目标：${activeEntry.resolvedPath}`
                            : undefined
                        }
                      >
                        软链 → {formatPathForDisplay(activeEntry.symlinkTarget ?? "")}
                      </Badge>
                    ) : null}
                    {activeEntry?.kind === "broken_symlink" ? (
                      <Badge variant="destructive" size="sm">
                        悬空软链
                      </Badge>
                    ) : null}
                  </div>

                  <div className="flex shrink-0 items-center gap-1">
                    {activeEntry?.kind === "symlink" && activeEntry.symlinksToAgents ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        onClick={() =>
                          requestGuardedAction({ kind: "switch_file", file: "AGENTS.md" })
                        }
                      >
                        查看 AGENTS.md
                      </Button>
                    ) : null}
                    {activeEntry?.kind === "symlink" && activeEntry.error === null ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        disabled={saving || mutatingLink}
                        onClick={() => void handleUnlinkSymlink(true)}
                      >
                        <UnlinkIcon className="size-3" />
                        解除软链
                      </Button>
                    ) : null}
                    {activeEntry?.kind === "broken_symlink" ||
                    (activeEntry?.kind === "symlink" && activeEntry.error !== null) ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        disabled={saving || mutatingLink}
                        onClick={() => void handleUnlinkSymlink(false)}
                      >
                        <UnlinkIcon className="size-3" />
                        移除软链
                      </Button>
                    ) : null}
                    {activeFile !== "AGENTS.md" &&
                    activeEntry !== null &&
                    !activeEntry.symlinksToAgents &&
                    activeEntry.kind !== "other" ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        disabled={!agentsExists || saving || mutatingLink}
                        title={agentsExists ? undefined : "请先创建 AGENTS.md"}
                        onClick={() => void handleSymlinkToAgents(false)}
                      >
                        <Link2Icon className="size-3" />
                        软链到 AGENTS.md
                      </Button>
                    ) : null}
                  </div>
                </div>
              ) : null}

              {/* Contextual inset inline alerts (0 height when idle) */}
              {actionError ? (
                <div
                  role="alert"
                  className="mx-5 my-1.5 flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
                >
                  <span className="min-w-0 flex-1">{actionError}</span>
                  {saveConflict ? (
                    <div className="flex shrink-0 items-center gap-1.5">
                      <Button
                        type="button"
                        variant="outline"
                        size="xs"
                        disabled={saving}
                        onClick={() => {
                          setSaveConflict(false);
                          setActionError(null);
                          setReloadNonce((prev) => prev + 1);
                        }}
                      >
                        重新加载
                      </Button>
                      <Button
                        type="button"
                        variant="destructive"
                        size="xs"
                        disabled={saving}
                        onClick={() => void handleSave({ force: true })}
                      >
                        强制覆盖保存
                      </Button>
                    </div>
                  ) : null}
                </div>
              ) : null}

              {pendingAction ? (
                <div
                  role="alert"
                  className="mx-5 my-1.5 flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/60 px-3 py-2 text-xs text-foreground"
                >
                  <span>当前 {activeFile} 有未保存修改，切换或关闭前是否保存？</span>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <Button
                      type="button"
                      variant="default"
                      size="xs"
                      disabled={saving}
                      onClick={() => void handleSave({ afterSuccess: pendingAction })}
                    >
                      保存并继续
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      disabled={saving}
                      onClick={() => {
                        if (
                          pendingAction.kind === "insert_links" &&
                          pendingAction.paths.length === 0
                        ) {
                          setPendingAction(null);
                          return;
                        }
                        latestStateRef.current.draftText = serverContent;
                        setDraftText(serverContent);
                        executeGuardAction(pendingAction);
                      }}
                    >
                      放弃修改
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      disabled={saving}
                      onClick={() => setPendingAction(null)}
                    >
                      取消
                    </Button>
                  </div>
                </div>
              ) : null}

              {pendingSymlinkOverwrite ? (
                <div
                  role="alert"
                  className="mx-5 my-1.5 flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/60 px-3 py-2 text-xs text-foreground"
                >
                  <span>确认将 {activeFile} 替换为指向 AGENTS.md 的软链？原有内容将被覆盖。</span>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <Button
                      type="button"
                      variant="destructive"
                      size="xs"
                      disabled={mutatingLink}
                      onClick={() => void handleSymlinkToAgents(true)}
                    >
                      确认覆盖并软链
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      disabled={mutatingLink}
                      onClick={() => setPendingSymlinkOverwrite(false)}
                    >
                      取消
                    </Button>
                  </div>
                </div>
              ) : null}

              {/* Document hero canvas */}
              {inspectLoading ? (
                <div className="flex flex-1 items-center justify-center gap-2 text-xs text-muted-foreground">
                  <Spinner />
                  <span>正在读取规则文件…</span>
                </div>
              ) : inspectError ? (
                <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
                  <p className="text-xs text-destructive">{inspectError}</p>
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    onClick={() => setReloadNonce((prev) => prev + 1)}
                  >
                    重试
                  </Button>
                </div>
              ) : activeEntry?.error ? (
                <div className="flex flex-1 items-center justify-center p-6 text-xs text-destructive">
                  {activeEntry.error}
                </div>
              ) : viewMode === "preview" ? (
                <div className="min-h-0 flex-1 overflow-y-auto px-6 py-4">
                  {draftText.trim().length > 0 ? (
                    <SkillMarkdownView markdown={draftText} />
                  ) : (
                    <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
                      暂无内容
                    </div>
                  )}
                </div>
              ) : (
                <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                  <textarea
                    aria-label={`${activeFile} 内容编辑器`}
                    value={draftText}
                    disabled={!canEditActive || saving || mutatingLink}
                    onChange={(event) => {
                      latestStateRef.current.draftText = event.target.value;
                      setDraftText(event.target.value);
                    }}
                    placeholder={`输入 ${activeFile} 规则内容…`}
                    spellCheck={false}
                    className="min-h-0 flex-1 w-full resize-none bg-transparent px-5 py-3 font-mono text-sm leading-6 text-foreground outline-none placeholder:text-muted-foreground/60 disabled:opacity-60"
                  />
                </div>
              )}

              {/* Single calm bottom action bar */}
              <div className="shrink-0 border-t border-border/60 px-5 py-3">
                {selectedLinks.length > 0 ? (
                  <div className="mb-2.5 flex flex-wrap items-center gap-1.5">
                    <span className="text-2xs text-muted-foreground">已选：</span>
                    {selectedLinks.map((item) => (
                      <span
                        key={item.path}
                        className="inline-flex items-center gap-1 rounded-md border border-border/70 bg-muted/40 px-2 py-0.5 text-2xs text-foreground"
                      >
                        <span className="max-w-44 truncate font-mono">
                          {item.targetLabel}/{item.fileName}
                        </span>
                        <button
                          type="button"
                          aria-label={`移除 ${item.fileName}`}
                          onClick={() => removeSelectedLink(item.path)}
                          className="text-muted-foreground hover:text-foreground"
                        >
                          <XIcon className="size-3" />
                        </button>
                      </span>
                    ))}
                    <button
                      type="button"
                      onClick={() => setSelectedLinks([])}
                      className="ml-auto text-2xs text-muted-foreground hover:text-foreground"
                    >
                      清空
                    </button>
                  </div>
                ) : null}

                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex min-w-0 items-center gap-3">
                    <label className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 text-xs text-foreground">
                      <Checkbox
                        aria-label={`选中 ${activeFile} 带入对话框`}
                        checked={activeIsSelectedForLink}
                        disabled={!canLinkActive}
                        onCheckedChange={(checked) => toggleSelectActiveForLink(checked === true)}
                      />
                      <span className={cn(!canLinkActive && "text-muted-foreground")}>
                        选中带入
                      </span>
                    </label>
                    {statusMeta ? (
                      <span className="truncate text-2xs text-muted-foreground">{statusMeta}</span>
                    ) : null}
                  </div>

                  <div className="flex shrink-0 items-center gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={insertDisabled}
                      onClick={handleInsertAction}
                    >
                      <Link2Icon className="size-3.5" />
                      {selectedLinks.length > 0
                        ? `带入对话框 (${String(selectedLinks.length)})`
                        : "带入当前链接"}
                    </Button>
                    <Button
                      type="button"
                      variant="default"
                      size="sm"
                      disabled={!canEditActive || !isDirty || saving || mutatingLink}
                      onClick={() => void handleSave()}
                    >
                      {saving ? (
                        <Spinner />
                      ) : activeEntry?.kind === "missing" ? (
                        <FilePlus2Icon className="size-3.5" />
                      ) : (
                        <SaveIcon className="size-3.5" />
                      )}
                      {activeEntry?.kind === "missing" ? "创建并保存" : "保存"}
                    </Button>
                  </div>
                </div>
              </div>
            </div>
          </div>
        )}
      </DialogPopup>
    </Dialog>
  );
}

export interface InstructionFilesDialogProps {
  readonly environmentId: EnvironmentId;
  readonly activeThreadId: ThreadId | null;
  readonly activeProjectId: ProjectId | null;
  readonly gitCwd: string | null;
  readonly onInsertLinks: (paths: readonly string[]) => boolean;
  readonly onClose: () => void;
}

export function InstructionFilesDialog({
  environmentId,
  activeThreadId,
  activeProjectId,
  gitCwd,
  onInsertLinks,
  onClose,
}: InstructionFilesDialogProps) {
  const threadShell = useQuietThreadShell(
    activeThreadId !== null ? scopeThreadRef(environmentId, activeThreadId) : null,
  );
  const project = useProject(
    activeProjectId !== null ? scopeProjectRef(environmentId, activeProjectId) : null,
  );
  const allProjects = useProjects();
  const allThreads = useQuietThreadShells();

  const worktreePath = threadShell?.worktreePath ?? null;
  const taskFolderQuery = useEnvironmentQuery(
    activeThreadId !== null && worktreePath !== null
      ? filesystemEnvironment.taskFolder({
          environmentId,
          input: { worktreePath },
        })
      : null,
  );
  const taskFolder = taskFolderQuery.data?.taskFolder ?? null;

  const currentRoot = gitCwd ?? worktreePath ?? project?.workspaceRoot ?? null;
  const targets = buildInstructionScopeTargets({
    currentRoot,
    projectRoot: project?.workspaceRoot ?? null,
    isWorktree: worktreePath !== null,
    taskFolder,
    trackedFolders: project?.trackedFolders ?? [],
  });

  const otherConversations = buildOtherConversationOptions({
    threads: allThreads,
    projects: allProjects,
    environmentId,
    activeThreadId,
  });

  return (
    <InstructionFilesDialogContent
      environmentId={environmentId}
      gitCwd={currentRoot}
      targets={targets}
      otherConversations={otherConversations}
      onInsertLinks={onInsertLinks}
      onClose={onClose}
    />
  );
}
