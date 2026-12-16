/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom Archify file preview enhancement controls */
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { CheckIcon, LibraryBigIcon, NetworkIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { Button } from "../../components/ui/button";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { Spinner } from "../../components/ui/spinner";
import { stackedThreadToast, toastManager } from "../../components/ui/toast";
import { composerTargetKey, type DraftId } from "../../composerDraftStore";
import { useWorkbenchLocalEnvironment } from "../skill-search/useSkillSearchInstall";
import { WorkbenchApiError, saveArchifyToLibrary, type ArchifyProbeItem } from "../workbench/api";
import { ArchifyViewer } from "./ArchifyViewer";
import { probeArchifyFile } from "./probeBatcher";

const HTML_FILE_RE = /\.html?$/iu;

export interface FilePreviewArchifyState {
  readonly isArchify: boolean;
  readonly probeItem: ArchifyProbeItem | null;
  readonly enhancedMode: boolean;
  readonly setEnhancedMode: (next: boolean) => void;
}

export function useFilePreviewArchifyState(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: string;
  readonly filePath: string | null;
  readonly enabled: boolean;
  readonly revisionKey: string;
}): FilePreviewArchifyState {
  const isLocalWorkbenchEnv = useWorkbenchLocalEnvironment(input.environmentId);
  const candidatePath =
    input.enabled && isLocalWorkbenchEnv && input.filePath && HTML_FILE_RE.test(input.filePath)
      ? input.filePath
      : null;

  const [probeState, setProbeState] = useState<{
    readonly path: string;
    readonly item: ArchifyProbeItem | null;
  } | null>(null);
  const [nativeOverrideForPath, setNativeOverrideForPath] = useState<string | null>(null);
  const prevRevisionRef = useRef<{ readonly path: string; readonly revision: string } | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- probes local HTML files via batched Sidecar endpoint to detect Archify diagrams
  useEffect(() => {
    if (!candidatePath) return;
    let active = true;
    const prev = prevRevisionRef.current;
    const forceRefresh =
      prev !== null && prev.path === candidatePath && prev.revision !== input.revisionKey;
    prevRevisionRef.current = { path: candidatePath, revision: input.revisionKey };

    void probeArchifyFile({
      environmentId: input.environmentId,
      threadId: input.threadId,
      path: candidatePath,
      forceRefresh,
    })
      .then((item) => {
        if (!active) return;
        setProbeState({ path: candidatePath, item });
      })
      .catch(() => {
        if (!active) return;
        setProbeState({ path: candidatePath, item: null });
      });

    return () => {
      active = false;
    };
  }, [candidatePath, input.environmentId, input.revisionKey, input.threadId]);

  const probeItem = candidatePath && probeState?.path === candidatePath ? probeState.item : null;
  const isArchify = probeItem?.isArchify === true;
  const enhancedMode =
    isArchify && candidatePath !== null && nativeOverrideForPath !== candidatePath;

  return {
    isArchify,
    probeItem,
    enhancedMode,
    setEnhancedMode: (next: boolean) => {
      if (!candidatePath) return;
      setNativeOverrideForPath(next ? null : candidatePath);
    },
  };
}

export function FilePreviewArchifyToolbarActions({
  environmentId,
  threadId,
  filePath,
  probeItem,
  enhancedMode,
  onToggleEnhanced,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: string;
  readonly filePath: string | null;
  readonly probeItem: ArchifyProbeItem | null;
  readonly enhancedMode: boolean;
  readonly onToggleEnhanced: (next: boolean) => void;
}) {
  const [saveState, setSaveState] = useState<{
    readonly path: string;
    readonly status: "saving" | "saved";
  } | null>(null);

  if (!filePath || !probeItem?.isArchify) {
    return null;
  }

  const currentSaveStatus = saveState?.path === filePath ? saveState.status : "idle";

  const handleSave = async () => {
    if (currentSaveStatus === "saving") return;
    setSaveState({ path: filePath, status: "saving" });
    try {
      const result = await saveArchifyToLibrary(environmentId, {
        threadId,
        htmlPath: filePath,
        ...(probeItem.blueprintPath ? { blueprintPath: probeItem.blueprintPath } : {}),
      });
      setSaveState({ path: filePath, status: "saved" });
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: result.hasBlueprint ? "已存入本地资料库（含 JSON 蓝图）" : "已存入本地资料库",
          description: result.entry.path,
          timeout: 3_500,
        }),
      );
    } catch (error) {
      setSaveState(null);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "存入本地资料库失败",
          description: error instanceof WorkbenchApiError ? error.message : "请稍后重试。",
          timeout: 4_500,
        }),
      );
    }
  };

  return (
    <div className="flex shrink-0 items-center gap-1" data-archify-file-preview-controls="true">
      <SharedTooltipTrigger
        render={
          <Button
            type="button"
            size="xs"
            variant={enhancedMode ? "secondary" : "outline"}
            aria-pressed={enhancedMode}
            onClick={() => onToggleEnhanced(!enhancedMode)}
          >
            <NetworkIcon className="size-3.5 text-primary" aria-hidden="true" />
            <span>交互增强</span>
          </Button>
        }
        label={
          enhancedMode
            ? "退出交互增强，恢复原生预览"
            : "启用 Archify 交互增强（支持点图跳源码与引用节点提问）"
        }
      />
      <SharedTooltipTrigger
        render={
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={currentSaveStatus === "saving"}
            onClick={() => void handleSave()}
          >
            {currentSaveStatus === "saving" ? (
              <Spinner size="xs" aria-hidden="true" />
            ) : currentSaveStatus === "saved" ? (
              <CheckIcon className="size-3.5 text-success" aria-hidden="true" />
            ) : (
              <LibraryBigIcon className="size-3.5" aria-hidden="true" />
            )}
            <span>{currentSaveStatus === "saved" ? "已存资料库" : "存入资料库"}</span>
          </Button>
        }
        label="保存当前 Archify 架构图与配对蓝图到本地资料库"
      />
    </div>
  );
}

export function FilePreviewArchifySurface({
  environmentId,
  filePath,
  threadRef,
  composerDraftTarget,
  cwd,
  revisionKey,
}: {
  readonly environmentId: EnvironmentId;
  readonly filePath: string;
  readonly threadRef: ScopedThreadRef;
  readonly composerDraftTarget: ScopedThreadRef | DraftId;
  readonly cwd: string;
  readonly revisionKey: string;
}) {
  const draftKey = composerTargetKey(composerDraftTarget);
  return (
    <ArchifyViewer
      environmentId={environmentId}
      source="workspace"
      path={filePath}
      threadRef={threadRef}
      draftKey={draftKey}
      threadCwd={cwd}
      embed={false}
      revisionKey={revisionKey}
      className="min-h-0 flex-1"
    />
  );
}
