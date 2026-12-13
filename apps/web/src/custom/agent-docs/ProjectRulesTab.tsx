/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom workbench project instruction files tab */
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import {
  AlertCircleIcon,
  EyeIcon,
  FolderGit2Icon,
  FolderRootIcon,
  GlobeIcon,
  LanguagesIcon,
  Link2Icon,
  PanelLeftIcon,
  PencilIcon,
  RefreshCwIcon,
  SaveIcon,
  TriangleAlertIcon,
  UnlinkIcon,
} from "lucide-react";
import { useEffect, useState } from "react";

import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Spinner } from "../../components/ui/spinner";
import { stackedThreadToast, toastManager } from "../../components/ui/toast";
import { cn } from "../../lib/utils";
import { useProject, useProjects, useQuietThreadShell } from "../../state/entities";
import { filesystemEnvironment } from "../../state/filesystem";
import { useEnvironmentQuery } from "../../state/query";
import {
  INSTRUCTION_FILE_NAMES,
  inspectInstructionFiles,
  isAbortError,
  symlinkInstructionFileToAgents,
  translateInstructionFile,
  unlinkInstructionFileSymlink,
  writeInstructionFile,
  type InstructionFileEntryData,
  type InstructionFileName,
  type InstructionFilesInspectData,
} from "../instruction-files/api";
import {
  buildInstructionScopeTargets,
  formatPathForDisplay,
  type InstructionScopeTarget,
} from "../instruction-files/scopeTargets";
import { SkillMarkdownView } from "../skill-search/SkillMarkdownView";
import { WorkbenchApiError } from "../workbench/api";

interface InspectLoadState {
  readonly key: string;
  readonly data: InstructionFilesInspectData | null;
  readonly error: string | null;
}

interface TranslateState {
  readonly key: string;
  readonly show: boolean;
  readonly loading: boolean;
  readonly translated: string | null;
  readonly error: string | null;
}

type PendingGuard =
  | { readonly kind: "target"; readonly id: string }
  | { readonly kind: "file"; readonly file: InstructionFileName };

function getEffectiveMtimeMs(entry: InstructionFileEntryData | null): number | null {
  if (!entry || entry.kind === "missing") return null;
  if (entry.kind === "symlink") return entry.targetMtimeMs;
  return entry.mtimeMs;
}

function isEditableEntry(entry: InstructionFileEntryData | null): boolean {
  if (!entry || entry.tooLarge || entry.error !== null) return false;
  return entry.kind === "missing" || entry.kind === "file" || entry.kind === "symlink";
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

export function ProjectRulesTab({
  environmentId,
  cwd,
  threadId,
  projectId,
  onDirtyChange,
}: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string | null;
  readonly threadId: ThreadId | null;
  readonly projectId: ProjectId | null;
  readonly onDirtyChange: (dirty: boolean) => void;
}) {
  const thread = useQuietThreadShell(threadId ? scopeThreadRef(environmentId, threadId) : null);
  const resolvedProjectId = projectId ?? thread?.projectId ?? null;
  const project = useProject(
    resolvedProjectId ? scopeProjectRef(environmentId, resolvedProjectId) : null,
  );
  const allProjects = useProjects();
  const currentRoot = cwd ?? thread?.worktreePath ?? project?.workspaceRoot ?? null;

  const taskFolderQuery = useEnvironmentQuery(
    currentRoot
      ? filesystemEnvironment.taskFolder({
          environmentId,
          input: { worktreePath: currentRoot },
        })
      : null,
  );

  const baseTargets = buildInstructionScopeTargets({
    currentRoot,
    projectRoot: project?.workspaceRoot ?? null,
    isWorktree: Boolean(thread?.worktreePath),
    taskFolder: taskFolderQuery.data?.taskFolder ?? null,
    trackedFolders: project?.trackedFolders ?? [],
  });

  const seenDirs = new Set<string>(
    baseTargets.map((target) => target.dir).filter((dir): dir is string => dir !== null),
  );
  const extraProjectTargets: InstructionScopeTarget[] = [];
  for (const item of allProjects) {
    if (item.environmentId !== environmentId) continue;
    const normalizedRoot = item.workspaceRoot.replace(/\/+$/u, "");
    if (!normalizedRoot || seenDirs.has(normalizedRoot)) continue;
    seenDirs.add(normalizedRoot);
    extraProjectTargets.push({
      id: `dir:${normalizedRoot}`,
      group: "other",
      scope: "directory",
      dir: normalizedRoot,
      label: item.title || normalizedRoot,
      badge: null,
      pathHint: formatPathForDisplay(normalizedRoot),
    });
  }

  const targets: readonly InstructionScopeTarget[] = [...baseTargets, ...extraProjectTargets];
  const [selectedTargetId, setSelectedTargetId] = useState<string | null>(null);
  const [selectedFileName, setSelectedFileName] = useState<InstructionFileName>("AGENTS.md");
  const [reloadNonce, setReloadNonce] = useState(0);
  const [inspectState, setInspectState] = useState<InspectLoadState | null>(null);
  const [draftState, setDraftState] = useState<{
    readonly key: string;
    readonly value: string;
  } | null>(null);
  const [viewMode, setViewMode] = useState<"edit" | "preview">("edit");
  const [translateState, setTranslateState] = useState<TranslateState | null>(null);
  const [saving, setSaving] = useState(false);
  const [symlinkBusy, setSymlinkBusy] = useState(false);
  const [conflictActive, setConflictActive] = useState(false);
  const [narrowSidebarOpen, setNarrowSidebarOpen] = useState(false);
  const [pendingGuard, setPendingGuard] = useState<PendingGuard | null>(null);

  const activeTarget = targets.find((item) => item.id === selectedTargetId) ?? targets[0] ?? null;

  const activeTargetScope = activeTarget?.scope ?? null;
  const activeTargetDir = activeTarget?.dir ?? null;
  const inspectKey = activeTargetScope
    ? `${environmentId}\0${activeTargetScope}\0${activeTargetDir ?? ""}\0${String(reloadNonce)}`
    : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads AGENTS/CLAUDE/GEMINI files for the selected scope target
  useEffect(() => {
    if (!inspectKey || !activeTargetScope) return;
    const controller = new AbortController();
    void inspectInstructionFiles(
      {
        environmentId,
        scope: activeTargetScope,
        dir: activeTargetDir,
      },
      controller.signal,
    )
      .then((data) => {
        if (controller.signal.aborted) return;
        setInspectState({ key: inspectKey, data, error: null });
        setConflictActive(false);
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted || isAbortError(error)) return;
        setInspectState({
          key: inspectKey,
          data: null,
          error: error instanceof WorkbenchApiError ? error.message : "读取规则文件失败。",
        });
      });
    return () => {
      controller.abort();
    };
  }, [environmentId, inspectKey, activeTargetScope, activeTargetDir]);

  const loading = inspectKey !== null && (inspectState === null || inspectState.key !== inspectKey);
  const loadError =
    inspectKey !== null && inspectState?.key === inspectKey ? inspectState.error : null;
  const inspectData =
    inspectKey !== null && inspectState?.key === inspectKey ? inspectState.data : null;

  const activeEntry =
    inspectData?.files.find((item) => item.name === selectedFileName) ??
    inspectData?.files[0] ??
    null;

  const draftKey =
    inspectKey && activeEntry
      ? `${inspectKey}\0${activeEntry.name}\0${String(getEffectiveMtimeMs(activeEntry) ?? "null")}`
      : null;

  const draftContent =
    activeEntry === null
      ? ""
      : draftState !== null && draftState.key === draftKey
        ? draftState.value
        : activeEntry.content;
  const isDirty =
    activeEntry !== null && isEditableEntry(activeEntry) && draftContent !== activeEntry.content;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- informs parent page when project rules draft has unsaved edits
  useEffect(() => {
    onDirtyChange(isDirty);
    return () => {
      onDirtyChange(false);
    };
  }, [isDirty, onDirtyChange]);

  const currentTranslateKey =
    draftKey !== null ? `${draftKey}\0${String(draftContent.length)}` : "";
  const isTranslationVisible =
    translateState !== null && translateState.key === currentTranslateKey && translateState.show;

  const executeGuard = (action: PendingGuard) => {
    setPendingGuard(null);
    setDraftState(null);
    setTranslateState(null);
    setConflictActive(false);
    if (action.kind === "target") {
      setSelectedTargetId(action.id);
      setNarrowSidebarOpen(false);
      return;
    }
    setSelectedFileName(action.file);
  };

  const requestGuard = (action: PendingGuard) => {
    if (isDirty) {
      setPendingGuard(action);
      return;
    }
    executeGuard(action);
  };

  const handleSave = async (force = false) => {
    if (!activeTarget || !activeEntry || saving) return;
    setSaving(true);
    setConflictActive(false);
    try {
      const updated = await writeInstructionFile({
        environmentId,
        scope: activeTarget.scope,
        dir: activeTarget.dir,
        file: activeEntry.name,
        content: draftContent,
        expectedMtimeMs: getEffectiveMtimeMs(activeEntry),
        force,
      });
      setSaving(false);
      if (inspectKey) {
        setInspectState({ key: inspectKey, data: updated, error: null });
      }
      setDraftState(null);
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: `${activeEntry.name} 已保存`,
        }),
      );
    } catch (error: unknown) {
      setSaving(false);
      if (error instanceof WorkbenchApiError && error.status === 409) {
        setConflictActive(true);
        return;
      }
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "保存规则文件失败",
          description: error instanceof Error ? error.message : "请稍后重试。",
        }),
      );
    }
  };

  const handleSymlinkToAgents = async () => {
    if (!activeTarget || !activeEntry || activeEntry.name === "AGENTS.md" || symlinkBusy) return;
    setSymlinkBusy(true);
    try {
      const updated = await symlinkInstructionFileToAgents({
        environmentId,
        scope: activeTarget.scope,
        dir: activeTarget.dir,
        file: activeEntry.name,
        overwrite: activeEntry.exists,
        expectedMtimeMs: getEffectiveMtimeMs(activeEntry),
      });
      setSymlinkBusy(false);
      if (inspectKey) {
        setInspectState({ key: inspectKey, data: updated, error: null });
      }
      setDraftState(null);
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: `${activeEntry.name} 已软链到 AGENTS.md`,
        }),
      );
    } catch (error: unknown) {
      setSymlinkBusy(false);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "建立软链失败",
          description: error instanceof Error ? error.message : "请稍后重试。",
        }),
      );
    }
  };

  const handleUnlinkSymlink = async () => {
    if (!activeTarget || !activeEntry || symlinkBusy) return;
    setSymlinkBusy(true);
    try {
      const updated = await unlinkInstructionFileSymlink({
        environmentId,
        scope: activeTarget.scope,
        dir: activeTarget.dir,
        file: activeEntry.name,
        copyContent: true,
      });
      setSymlinkBusy(false);
      if (inspectKey) {
        setInspectState({ key: inspectKey, data: updated, error: null });
      }
      setDraftState(null);
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: `已解除 ${activeEntry.name} 软链`,
        }),
      );
    } catch (error: unknown) {
      setSymlinkBusy(false);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "解除软链失败",
          description: error instanceof Error ? error.message : "请稍后重试。",
        }),
      );
    }
  };

  const handleToggleTranslate = async () => {
    if (!activeEntry || !draftKey) return;
    if (isTranslationVisible) {
      setTranslateState((prev) => (prev ? { ...prev, show: false } : null));
      return;
    }
    if (
      translateState &&
      translateState.key === currentTranslateKey &&
      translateState.translated !== null
    ) {
      setTranslateState({ ...translateState, show: true });
      return;
    }
    if (!draftContent.trim()) return;
    setTranslateState({
      key: currentTranslateKey,
      show: true,
      loading: true,
      translated: null,
      error: null,
    });
    try {
      const res = await translateInstructionFile({
        environmentId,
        content: draftContent,
      });
      setTranslateState((prev) =>
        prev && prev.key === currentTranslateKey
          ? {
              key: currentTranslateKey,
              show: true,
              loading: false,
              translated: res.translated,
              error: null,
            }
          : prev,
      );
    } catch (error: unknown) {
      if (isAbortError(error)) return;
      setTranslateState((prev) =>
        prev && prev.key === currentTranslateKey
          ? {
              key: currentTranslateKey,
              show: true,
              loading: false,
              translated: null,
              error: error instanceof Error ? error.message : "翻译失败。",
            }
          : prev,
      );
    }
  };

  const sidebarContent = (
    <div className="min-h-0 flex-1 space-y-1.5 overflow-y-auto p-3 scrollbar-gutter-both">
      <div className="px-2 pb-1 text-2xs font-medium text-muted-foreground">作用域目录</div>
      {targets.map((target) => {
        const isSelected = activeTarget?.id === target.id;
        return (
          <button
            key={target.id}
            type="button"
            data-project-rules-target={target.id}
            onClick={() => requestGuard({ kind: "target", id: target.id })}
            className={cn(
              "flex w-full cursor-pointer flex-col gap-0.5 rounded-md px-2.5 py-2 text-left transition-colors",
              isSelected ? "bg-accent text-accent-foreground" : "text-foreground hover:bg-muted/60",
            )}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="flex min-w-0 items-center gap-1.5 text-xs font-medium">
                {target.scope === "global" ? (
                  <GlobeIcon
                    className="size-3.5 shrink-0 text-muted-foreground"
                    aria-hidden="true"
                  />
                ) : target.group === "subrepo" ? (
                  <FolderGit2Icon
                    className="size-3.5 shrink-0 text-muted-foreground"
                    aria-hidden="true"
                  />
                ) : (
                  <FolderRootIcon
                    className="size-3.5 shrink-0 text-muted-foreground"
                    aria-hidden="true"
                  />
                )}
                <span className="truncate">{target.label}</span>
              </span>
              {target.badge ? (
                <Badge variant="secondary" size="sm">
                  {target.badge}
                </Badge>
              ) : null}
            </div>
            <span className="truncate font-mono text-2xs text-muted-foreground">
              {target.pathHint}
            </span>
          </button>
        );
      })}
    </div>
  );

  return (
    <div data-project-rules-tab="true" className="relative flex min-h-0 flex-1 overflow-hidden">
      <aside className="hidden w-72 shrink-0 flex-col border-r border-border/70 bg-muted/10 md:flex">
        {sidebarContent}
      </aside>

      {narrowSidebarOpen ? (
        <div className="absolute inset-0 z-20 flex bg-background/80 backdrop-blur-xs md:hidden">
          <aside className="flex w-72 max-w-full flex-col border-r border-border bg-background shadow-lg">
            {sidebarContent}
          </aside>
          <button
            type="button"
            aria-label="关闭目录列表"
            className="flex-1"
            onClick={() => setNarrowSidebarOpen(false)}
          />
        </div>
      ) : null}

      <main className="flex min-w-0 flex-1 flex-col overflow-hidden bg-background">
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border/70 bg-muted/20 px-4 py-2">
          <div className="flex min-w-0 items-center gap-2">
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              className="md:hidden"
              aria-label="切换目录"
              onClick={() => setNarrowSidebarOpen((prev) => !prev)}
            >
              <PanelLeftIcon className="size-4" />
            </Button>
            <div className="flex items-center gap-1">
              {INSTRUCTION_FILE_NAMES.map((fileName) => {
                const entry = inspectData?.files.find((item) => item.name === fileName);
                const selected = activeEntry?.name === fileName;
                return (
                  <button
                    key={fileName}
                    type="button"
                    data-project-rules-file-tab={fileName}
                    onClick={() => requestGuard({ kind: "file", file: fileName })}
                    className={cn(
                      "flex cursor-pointer items-center gap-1.5 rounded-md px-2.5 py-1 font-mono text-xs transition-colors",
                      selected
                        ? "bg-accent font-medium text-accent-foreground"
                        : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
                    )}
                  >
                    <span>{fileName}</span>
                    {entry?.kind === "symlink" ? (
                      <Link2Icon className="size-3 text-muted-foreground" aria-hidden="true" />
                    ) : entry?.kind === "missing" ? (
                      <span className="text-2xs opacity-60">未建</span>
                    ) : null}
                  </button>
                );
              })}
            </div>
          </div>

          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label="刷新规则文件"
            onClick={() => setReloadNonce((n) => n + 1)}
          >
            <RefreshCwIcon className="size-3.5" />
          </Button>
        </div>

        {pendingGuard ? (
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-warning/40 bg-warning/10 px-4 py-2 text-xs text-warning-foreground">
            <span>当前规则文件有未保存修改，切换将丢弃草稿。</span>
            <div className="flex items-center gap-1.5">
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() => setPendingGuard(null)}
              >
                继续编辑
              </Button>
              <Button
                type="button"
                size="xs"
                variant="destructive"
                onClick={() => executeGuard(pendingGuard)}
              >
                放弃修改并切换
              </Button>
            </div>
          </div>
        ) : null}

        {conflictActive ? (
          <div
            role="alert"
            className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-destructive/40 bg-destructive/10 px-4 py-2 text-xs text-destructive"
          >
            <span className="flex items-center gap-1.5">
              <TriangleAlertIcon className="size-3.5 shrink-0" aria-hidden="true" />
              <span>文件已被外部修改。</span>
            </span>
            <div className="flex items-center gap-1.5">
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() => {
                  setConflictActive(false);
                  setDraftState(null);
                  setReloadNonce((n) => n + 1);
                }}
              >
                重新加载
              </Button>
              <Button
                type="button"
                size="xs"
                variant="destructive"
                onClick={() => void handleSave(true)}
              >
                强制覆盖
              </Button>
            </div>
          </div>
        ) : null}

        {loading ? (
          <div className="flex flex-1 items-center justify-center gap-2 p-8 text-xs text-muted-foreground">
            <Spinner size="sm" aria-hidden="true" />
            <span>正在读取规则文件…</span>
          </div>
        ) : loadError ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
            <div role="alert" className="flex items-center gap-2 text-xs text-destructive">
              <AlertCircleIcon className="size-4 shrink-0" aria-hidden="true" />
              <span>{loadError}</span>
            </div>
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={() => setReloadNonce((n) => n + 1)}
            >
              重试
            </Button>
          </div>
        ) : activeEntry ? (
          <>
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border/70 px-4 py-2.5">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <span className="truncate font-mono text-xs text-foreground">
                  {formatPathForDisplay(activeEntry.path)}
                </span>
                {activeEntry.kind === "symlink" ? (
                  <Badge variant="info" size="sm">
                    {activeEntry.symlinksToAgents
                      ? "软链到 AGENTS.md"
                      : `软链 → ${formatPathForDisplay(activeEntry.symlinkTarget ?? "")}`}
                  </Badge>
                ) : activeEntry.kind === "broken_symlink" ? (
                  <Badge variant="error" size="sm">
                    悬空软链
                  </Badge>
                ) : activeEntry.kind === "missing" ? (
                  <Badge variant="outline" size="sm">
                    尚未创建
                  </Badge>
                ) : activeEntry.includesAgentsDirective ? (
                  <Badge variant="secondary" size="sm">
                    引用 @AGENTS.md
                  </Badge>
                ) : null}
                {activeEntry.exists ? (
                  <span className="text-2xs tabular-nums text-muted-foreground">
                    {formatByteSize(activeEntry.sizeBytes)}
                  </span>
                ) : null}
                {isDirty ? (
                  <Badge variant="warning" size="sm">
                    未保存
                  </Badge>
                ) : null}
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                {activeEntry.name !== "AGENTS.md" && !activeEntry.symlinksToAgents ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={symlinkBusy}
                    data-project-rules-symlink-btn="true"
                    onClick={() => void handleSymlinkToAgents()}
                  >
                    <Link2Icon className="size-3.5" aria-hidden="true" />
                    <span>软链到 AGENTS.md</span>
                  </Button>
                ) : null}
                {activeEntry.kind === "symlink" || activeEntry.kind === "broken_symlink" ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={symlinkBusy}
                    data-project-rules-unlink-btn="true"
                    onClick={() => void handleUnlinkSymlink()}
                  >
                    <UnlinkIcon className="size-3.5" aria-hidden="true" />
                    <span>解除软链</span>
                  </Button>
                ) : null}

                {draftContent.trim().length > 0 ? (
                  <Button
                    type="button"
                    size="xs"
                    variant={isTranslationVisible ? "secondary" : "outline"}
                    data-project-rules-translate-btn="true"
                    aria-pressed={isTranslationVisible}
                    onClick={() => void handleToggleTranslate()}
                  >
                    <LanguagesIcon className="size-3.5" aria-hidden="true" />
                    <span>{isTranslationVisible ? "查看原文" : "中文翻译"}</span>
                  </Button>
                ) : null}

                {isEditableEntry(activeEntry) ? (
                  <>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      onClick={() => {
                        if (isTranslationVisible) {
                          setTranslateState((prev) => (prev ? { ...prev, show: false } : null));
                        }
                        setViewMode((mode) => (mode === "edit" ? "preview" : "edit"));
                      }}
                    >
                      {viewMode === "edit" && !isTranslationVisible ? (
                        <>
                          <EyeIcon className="size-3.5" aria-hidden="true" />
                          <span>预览</span>
                        </>
                      ) : (
                        <>
                          <PencilIcon className="size-3.5" aria-hidden="true" />
                          <span>编辑</span>
                        </>
                      )}
                    </Button>
                    <Button
                      type="button"
                      size="xs"
                      disabled={!isDirty || saving}
                      data-project-rules-save-btn="true"
                      onClick={() => void handleSave(false)}
                    >
                      {saving ? (
                        <Spinner size="xs" aria-hidden="true" />
                      ) : (
                        <SaveIcon className="size-3.5" aria-hidden="true" />
                      )}
                      <span>保存</span>
                    </Button>
                  </>
                ) : null}
              </div>
            </div>

            {activeEntry.error ? (
              <div className="p-5">
                <div role="alert" className="flex items-center gap-2 text-xs text-destructive">
                  <AlertCircleIcon className="size-4 shrink-0" aria-hidden="true" />
                  <span>{activeEntry.error}</span>
                </div>
              </div>
            ) : isTranslationVisible ? (
              <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/60 bg-info/10 px-4 py-1.5 text-xs text-info-foreground">
                  <span>中文翻译只读视图（未保存草稿已保留）</span>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    onClick={() =>
                      setTranslateState((prev) => (prev ? { ...prev, show: false } : null))
                    }
                  >
                    返回原文
                  </Button>
                </div>
                <div className="min-h-0 flex-1 overflow-y-auto p-5 scrollbar-gutter-both">
                  {translateState?.loading ? (
                    <div className="flex items-center gap-2 text-xs text-muted-foreground">
                      <Spinner size="sm" aria-hidden="true" />
                      <span>正在翻译…</span>
                    </div>
                  ) : translateState?.error ? (
                    <div role="alert" className="text-xs text-destructive">
                      {translateState.error}
                    </div>
                  ) : (
                    <div className="mx-auto max-w-4xl">
                      <SkillMarkdownView markdown={translateState?.translated ?? ""} />
                    </div>
                  )}
                </div>
              </div>
            ) : viewMode === "preview" ? (
              <div className="min-h-0 flex-1 overflow-y-auto p-5 scrollbar-gutter-both">
                <div className="mx-auto max-w-4xl">
                  <SkillMarkdownView markdown={draftContent} />
                </div>
              </div>
            ) : (
              <div className="flex min-h-0 flex-1 flex-col p-4">
                <textarea
                  aria-label="规则文件内容"
                  data-project-rules-editor="true"
                  value={draftContent}
                  onChange={(event) => {
                    if (!draftKey) return;
                    setDraftState({
                      key: draftKey,
                      value: event.currentTarget.value,
                    });
                  }}
                  placeholder={
                    activeEntry.kind === "missing" ? "文件尚未创建，输入内容后点击保存即可创建" : ""
                  }
                  spellCheck={false}
                  className="min-h-0 w-full flex-1 resize-none rounded-lg border border-border bg-card p-3.5 font-mono text-xs leading-relaxed text-foreground outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                />
              </div>
            )}
          </>
        ) : null}
      </main>
    </div>
  );
}
