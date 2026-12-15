/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom Archify fullscreen viewer dialog */
import type { ScopedThreadRef } from "@t3tools/contracts";
import { CheckIcon, LibraryBigIcon, NetworkIcon, XIcon } from "lucide-react";
import { useRef, useState } from "react";
import { createPortal } from "react-dom";

import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Spinner } from "../../components/ui/spinner";
import { stackedThreadToast, toastManager } from "../../components/ui/toast";
import { useFocusLibraryDialogInput, useLibraryDialogEscape } from "../library/libraryHelpers";
import {
  WorkbenchApiError,
  saveArchifyToLibrary,
  type ArchifyViewResponse,
  type ArchifyViewSource,
} from "../workbench/api";
import { ArchifyViewer } from "./ArchifyViewer";

export interface ArchifyViewerDialogProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly environmentId: string;
  readonly source: ArchifyViewSource;
  readonly path: string;
  readonly title?: string;
  readonly threadRef?: ScopedThreadRef;
  readonly draftKey?: string;
  readonly threadCwd?: string;
  readonly revisionKey?: string | number;
}

export function ArchifyViewerDialog({
  open,
  onClose,
  environmentId,
  source,
  path,
  title,
  threadRef,
  draftKey,
  threadCwd,
  revisionKey,
}: ArchifyViewerDialogProps) {
  const viewKey = `${source}:${path}`;
  const [loadedViewEntry, setLoadedViewEntry] = useState<{
    readonly key: string;
    readonly view: ArchifyViewResponse;
  } | null>(null);
  const [saveEntry, setSaveEntry] = useState<{
    readonly key: string;
    readonly status: "saving" | "saved";
  } | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);

  useFocusLibraryDialogInput(open, dialogRef, closeButtonRef, open ? viewKey : "");
  useLibraryDialogEscape(open, onClose);

  if (!open) return null;

  const loadedView = loadedViewEntry?.key === viewKey ? loadedViewEntry.view : null;
  const saveState = saveEntry?.key === viewKey ? saveEntry.status : "idle";
  const displayTitle = loadedView?.title || title || path.split("/").at(-1) || path;
  const canSaveToLibrary = source === "workspace" && threadRef !== undefined;

  const handleSaveToLibrary = async () => {
    if (!canSaveToLibrary || !threadRef || saveState === "saving") return;
    setSaveEntry({ key: viewKey, status: "saving" });
    try {
      const result = await saveArchifyToLibrary(environmentId, {
        threadId: threadRef.threadId,
        htmlPath: path,
        ...(loadedView?.blueprintPath ? { blueprintPath: loadedView.blueprintPath } : {}),
      });
      setSaveEntry({ key: viewKey, status: "saved" });
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: result.hasBlueprint ? "已存入本地资料库（含 JSON 蓝图）" : "已存入本地资料库",
          description: result.entry.path,
          timeout: 3_500,
        }),
      );
    } catch (error) {
      setSaveEntry((prev) => (prev?.key === viewKey ? null : prev));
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

  const dialog = (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-label={`全屏查看架构图：${displayTitle}`}
      tabIndex={-1}
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-background/80 p-2 backdrop-blur-xs sm:p-4"
    >
      <div className="flex h-[88vh] max-h-full w-[min(94vw,1440px)] max-w-none flex-col overflow-hidden rounded-xl border border-border bg-card shadow-xl">
        <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-2.5">
          <div className="flex min-w-0 items-center gap-2">
            <NetworkIcon className="size-4 shrink-0 text-primary" aria-hidden="true" />
            <h2 className="min-w-0 truncate text-sm font-semibold text-foreground">
              {displayTitle}
            </h2>
            {loadedView ? (
              <Badge variant="secondary" size="sm">
                {loadedView.kind === "explainer" ? "说明页" : "架构图"}
              </Badge>
            ) : null}
            {loadedView?.hasBlueprint ? (
              <Badge variant="info" size="sm">
                含蓝图
              </Badge>
            ) : null}
            {loadedView?.revisionDrift ? (
              <Badge variant="warning" size="sm">
                版本有差异
              </Badge>
            ) : null}
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {canSaveToLibrary ? (
              <Button
                size="xs"
                variant="outline"
                disabled={saveState === "saving"}
                onClick={() => void handleSaveToLibrary()}
              >
                {saveState === "saving" ? (
                  <>
                    <Spinner size="xs" aria-hidden="true" />
                    正在存入…
                  </>
                ) : saveState === "saved" ? (
                  <>
                    <CheckIcon className="size-3.5 text-success" aria-hidden="true" />
                    已存入资料库
                  </>
                ) : (
                  <>
                    <LibraryBigIcon className="size-3.5" aria-hidden="true" />
                    存入资料库
                  </>
                )}
              </Button>
            ) : null}
            <Button
              ref={closeButtonRef}
              size="icon-xs"
              variant="ghost"
              aria-label="关闭全屏架构图"
              onClick={onClose}
            >
              <XIcon className="size-4" />
            </Button>
          </div>
        </div>

        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <ArchifyViewer
            environmentId={environmentId}
            source={source}
            path={path}
            {...(threadRef ? { threadRef } : {})}
            {...(draftKey ? { draftKey } : {})}
            {...(threadCwd ? { threadCwd } : {})}
            embed={false}
            {...(revisionKey !== undefined ? { revisionKey } : {})}
            onViewLoaded={(view) => setLoadedViewEntry({ key: viewKey, view })}
            onOpenSourceHandled={onClose}
            onAskNodeHandled={onClose}
          />
        </div>
      </div>
    </div>
  );

  return typeof document !== "undefined" ? createPortal(dialog, document.body) : dialog;
}
