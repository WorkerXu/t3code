/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom workbench library web clip dialog */
import {
  AlertTriangleIcon,
  BookmarkIcon,
  CheckIcon,
  ClipboardPasteIcon,
  CopyIcon,
  RefreshCwIcon,
  ScissorsIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState, type ClipboardEvent } from "react";
import { createPortal } from "react-dom";

import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Spinner } from "../../components/ui/spinner";
import { useStableCallback } from "../../hooks/useStableCallback";
import {
  WorkbenchApiError,
  captureLibraryClip,
  commitLibraryClip,
  type LibraryClipCaptureResponse,
  type LibraryClipCommitResponse,
  type LibraryClipConflictStrategy,
  type LibraryClipMode,
  type LibraryFolderEntry,
} from "../workbench/api";
import { buildLibraryClipBookmarklet, type LibraryBookmarkletPayload } from "./clipBookmarklet";
import {
  normalizeLibraryFolderPath,
  useFocusLibraryDialogInput,
  useLibraryDialogEscape,
} from "./libraryHelpers";

type ClipDialogTab = "paste" | "bookmarklet";

interface RawClipDraft {
  readonly source: "paste" | "bookmarklet";
  readonly html?: string | undefined;
  readonly text?: string | undefined;
  readonly url?: string | undefined;
  readonly title?: string | undefined;
  readonly selectionOnly?: boolean | undefined;
  readonly postsCaptured?: number | undefined;
}

interface LibraryClipDialogProps {
  readonly open: boolean;
  readonly environmentId: string;
  readonly folders: readonly LibraryFolderEntry[];
  readonly defaultFolder: string;
  readonly incomingStatus?: "idle" | "waiting" | "timeout";
  readonly incomingPayload?: LibraryBookmarkletPayload | null;
  readonly incomingVersion?: number;
  readonly onCommitted: (result: LibraryClipCommitResponse) => void;
  readonly onClose: () => void;
}

export function LibraryClipDialog({
  open,
  environmentId,
  folders,
  defaultFolder,
  incomingStatus = "idle",
  incomingPayload = null,
  incomingVersion = 0,
  onCommitted,
  onClose,
}: LibraryClipDialogProps) {
  if (!open) return null;
  return (
    <LibraryClipDialogInner
      key={`${environmentId}:${defaultFolder}:${String(incomingVersion)}`}
      environmentId={environmentId}
      folders={folders}
      defaultFolder={defaultFolder}
      incomingStatus={incomingStatus}
      incomingPayload={incomingPayload}
      onCommitted={onCommitted}
      onClose={onClose}
    />
  );
}

function makeBookmarkletDraft(payload: LibraryBookmarkletPayload | null): RawClipDraft | null {
  if (!payload) return null;
  return {
    source: "bookmarklet",
    ...(payload.html !== undefined ? { html: payload.html } : {}),
    ...(payload.text !== undefined ? { text: payload.text } : {}),
    ...(payload.url !== undefined ? { url: payload.url } : {}),
    ...(payload.title !== undefined ? { title: payload.title } : {}),
    ...(payload.selectionOnly !== undefined ? { selectionOnly: payload.selectionOnly } : {}),
    ...(payload.postsCaptured !== undefined ? { postsCaptured: payload.postsCaptured } : {}),
  };
}

function LibraryClipDialogInner({
  environmentId,
  folders,
  defaultFolder,
  incomingStatus,
  incomingPayload,
  onCommitted,
  onClose,
}: Omit<LibraryClipDialogProps, "open" | "incomingVersion"> & {
  readonly incomingStatus: "idle" | "waiting" | "timeout";
  readonly incomingPayload: LibraryBookmarkletPayload | null;
}) {
  const initialDraft = makeBookmarkletDraft(incomingPayload);
  const [activeTab, setActiveTab] = useState<ClipDialogTab>("paste");
  const [pasteBoxText, setPasteBoxText] = useState("");
  const [urlInput, setUrlInput] = useState(incomingPayload?.url ?? "");
  const [titleInput, setTitleInput] = useState(incomingPayload?.title ?? "");
  const [folderInput, setFolderInput] = useState(defaultFolder);
  const [folderTouched, setFolderTouched] = useState(Boolean(defaultFolder));
  const [mode, setMode] = useState<LibraryClipMode>("main");
  const [rawDraft, setRawDraft] = useState<RawClipDraft | null>(initialDraft);

  const [capturing, setCapturing] = useState(Boolean(initialDraft));
  const [captureResult, setCaptureResult] = useState<LibraryClipCaptureResponse | null>(null);
  const [conflictStrategy, setConflictStrategy] =
    useState<LibraryClipConflictStrategy>("overwrite");
  const [saveDuplicateCopy, setSaveDuplicateCopy] = useState(false);

  const [committing, setCommitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedBookmarklet, setCopiedBookmarklet] = useState(false);

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const pasteAreaRef = useRef<HTMLTextAreaElement | null>(null);
  const captureAbortRef = useRef<AbortController | null>(null);
  const captureSeqRef = useRef(0);

  const origin = typeof window !== "undefined" ? window.location.origin : "";
  const bookmarkletHref = buildLibraryClipBookmarklet(origin);

  useFocusLibraryDialogInput(activeTab === "paste", dialogRef, pasteAreaRef, "clip");
  useLibraryDialogEscape(true, () => {
    if (!committing) onClose();
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- aborts any in-flight capture preview request on dialog unmount
  useEffect(() => {
    return () => {
      captureAbortRef.current?.abort();
    };
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- auto-captures incoming bookmarklet payload when mounted for a bookmarklet handoff
  useEffect(() => {
    if (!incomingPayload) return;
    const controller = new AbortController();
    captureAbortRef.current = controller;
    const seq = captureSeqRef.current + 1;
    captureSeqRef.current = seq;
    const initialFolder = normalizeLibraryFolderPath(defaultFolder);

    void captureLibraryClip(
      environmentId,
      {
        source: "bookmarklet",
        ...(incomingPayload.url ? { url: incomingPayload.url } : {}),
        ...(incomingPayload.title ? { title: incomingPayload.title } : {}),
        ...(incomingPayload.html !== undefined ? { html: incomingPayload.html } : {}),
        ...(incomingPayload.text !== undefined ? { text: incomingPayload.text } : {}),
        ...(initialFolder ? { folder: initialFolder } : {}),
        mode: "main",
        ...(incomingPayload.selectionOnly !== undefined
          ? { selectionOnly: incomingPayload.selectionOnly }
          : {}),
        ...(incomingPayload.postsCaptured !== undefined
          ? { postsCaptured: incomingPayload.postsCaptured }
          : {}),
      },
      controller.signal,
    )
      .then((result) => {
        if (captureSeqRef.current !== seq || controller.signal.aborted) return;
        setCaptureResult(result);
        setTitleInput(result.title);
        if (!initialFolder) {
          setFolderInput(result.folder);
        }
        if (result.capturedUrl && !incomingPayload.url) {
          setUrlInput(result.capturedUrl);
        }
        setConflictStrategy("overwrite");
        setSaveDuplicateCopy(false);
        setCapturing(false);
      })
      .catch((err: unknown) => {
        if (captureSeqRef.current !== seq || controller.signal.aborted) return;
        setCaptureResult(null);
        setError(
          err instanceof WorkbenchApiError ? err.message : "转换剪藏预览失败，请检查内容后重试。",
        );
        setCapturing(false);
      });

    return () => {
      controller.abort();
    };
  }, [defaultFolder, environmentId, incomingPayload]);

  const runCapture = useStableCallback(
    async (
      draft: RawClipDraft,
      targetMode: LibraryClipMode,
      options: {
        readonly overrideUrl?: string | undefined;
        readonly overrideFolder?: string | undefined;
        readonly preserveFolder?: boolean | undefined;
      } = {},
    ) => {
      captureAbortRef.current?.abort();
      const controller = new AbortController();
      captureAbortRef.current = controller;
      const seq = captureSeqRef.current + 1;
      captureSeqRef.current = seq;

      setCapturing(true);
      setError(null);

      const effectiveUrl =
        options.overrideUrl !== undefined
          ? options.overrideUrl.trim()
          : (draft.url ?? urlInput).trim();
      const requestedFolder =
        options.overrideFolder !== undefined
          ? normalizeLibraryFolderPath(options.overrideFolder)
          : options.preserveFolder
            ? normalizeLibraryFolderPath(folderInput)
            : "";

      try {
        const result = await captureLibraryClip(
          environmentId,
          {
            source: draft.source,
            ...(effectiveUrl ? { url: effectiveUrl } : {}),
            ...(draft.title ? { title: draft.title } : {}),
            ...(draft.html !== undefined ? { html: draft.html } : {}),
            ...(draft.text !== undefined ? { text: draft.text } : {}),
            ...(requestedFolder ? { folder: requestedFolder } : {}),
            mode: targetMode,
            ...(draft.selectionOnly !== undefined ? { selectionOnly: draft.selectionOnly } : {}),
            ...(draft.postsCaptured !== undefined ? { postsCaptured: draft.postsCaptured } : {}),
          },
          controller.signal,
        );
        if (captureSeqRef.current !== seq || controller.signal.aborted) return;

        setCaptureResult(result);
        setTitleInput(result.title);
        if (!options.preserveFolder || !requestedFolder) {
          setFolderInput(result.folder);
        }
        if (result.capturedUrl && !effectiveUrl) {
          setUrlInput(result.capturedUrl);
        }
        setConflictStrategy("overwrite");
        setSaveDuplicateCopy(false);
        setCapturing(false);
      } catch (err) {
        if (captureSeqRef.current !== seq || controller.signal.aborted) return;
        setCaptureResult(null);
        setError(
          err instanceof WorkbenchApiError ? err.message : "转换剪藏预览失败，请检查内容后重试。",
        );
        setCapturing(false);
      }
    },
  );

  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const html = event.clipboardData?.getData("text/html") ?? "";
    const text = event.clipboardData?.getData("text/plain") ?? "";
    if (!html && !text) return;
    event.preventDefault();
    const draft: RawClipDraft = {
      source: "paste",
      ...(html ? { html } : {}),
      ...(text ? { text } : {}),
      ...(urlInput.trim() ? { url: urlInput.trim() } : {}),
    };
    setRawDraft(draft);
    setPasteBoxText("");
    void runCapture(draft, mode, {
      overrideUrl: urlInput,
      preserveFolder: folderTouched,
    });
  };

  const handleConvertManualText = () => {
    const trimmed = pasteBoxText.trim();
    if (!trimmed) return;
    const draft: RawClipDraft = {
      source: "paste",
      text: trimmed,
      ...(urlInput.trim() ? { url: urlInput.trim() } : {}),
    };
    setRawDraft(draft);
    void runCapture(draft, mode, {
      overrideUrl: urlInput,
      preserveFolder: folderTouched,
    });
  };

  const handleModeChange = (nextMode: LibraryClipMode) => {
    if (nextMode === mode) return;
    setMode(nextMode);
    if (rawDraft) {
      void runCapture(rawDraft, nextMode, {
        overrideUrl: urlInput,
        preserveFolder: folderTouched,
      });
    }
  };

  const handleReconvert = () => {
    if (!rawDraft) return;
    void runCapture(rawDraft, mode, {
      overrideUrl: urlInput,
      overrideFolder: folderTouched ? folderInput : "",
      preserveFolder: folderTouched,
    });
  };

  const handleCopyBookmarklet = async () => {
    if (!bookmarkletHref) return;
    if (!navigator.clipboard?.writeText) {
      setError("当前浏览器不支持剪贴板写入，请直接拖拽上方按钮到书签栏。");
      return;
    }
    try {
      await navigator.clipboard.writeText(bookmarkletHref);
      setCopiedBookmarklet(true);
      setError(null);
      window.setTimeout(() => {
        setCopiedBookmarklet(false);
      }, 1_800);
    } catch {
      setError("复制书签代码失败，请检查剪贴板权限或直接拖拽按钮到书签栏。");
    }
  };

  const handleCommit = async () => {
    if (!captureResult || capturing || committing) return;
    setCommitting(true);
    setError(null);

    let onConflict: LibraryClipConflictStrategy | undefined;
    if (captureResult.conflict) {
      if (captureResult.conflict.sameContent) {
        onConflict = saveDuplicateCopy ? "save_as_new" : undefined;
      } else {
        onConflict = conflictStrategy;
      }
    }

    const folder = normalizeLibraryFolderPath(folderInput);
    const finalTitle = titleInput.trim() || captureResult.title;

    try {
      const result = await commitLibraryClip(environmentId, {
        captureId: captureResult.captureId,
        folder,
        title: finalTitle,
        ...(onConflict ? { onConflict } : {}),
      });
      onCommitted(result);
      onClose();
    } catch (err) {
      setError(err instanceof WorkbenchApiError ? err.message : "存入资料库失败，请稍后重试。");
      setCommitting(false);
    }
  };

  const content = (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-label="剪藏网页入库"
      tabIndex={-1}
      onClick={(event) => {
        if (event.target === event.currentTarget && !committing) {
          onClose();
        }
      }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-background/75 p-3 backdrop-blur-xs sm:p-4"
    >
      <div className="flex max-h-full w-full max-w-2xl flex-col overflow-hidden rounded-xl border border-border bg-card shadow-xl">
        {/* Fixed Header */}
        <div className="shrink-0 border-b border-border px-4 py-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <ScissorsIcon className="size-4 text-primary" aria-hidden="true" />
              <h2 className="text-sm font-semibold text-foreground">剪藏网页</h2>
            </div>
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label="关闭剪藏弹窗"
              disabled={committing}
              onClick={onClose}
            >
              <XIcon className="size-4" />
            </Button>
          </div>

          <div
            role="tablist"
            aria-label="剪藏方式"
            className="mt-2.5 grid grid-cols-2 gap-1 rounded-lg border border-border bg-muted/40 p-0.5"
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "paste"}
              onClick={() => {
                setActiveTab("paste");
                setError(null);
              }}
              className={`flex items-center justify-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40 ${
                activeTab === "paste"
                  ? "bg-background font-medium text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              <ClipboardPasteIcon className="size-3.5" aria-hidden="true" />
              <span>粘贴剪藏</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "bookmarklet"}
              onClick={() => {
                setActiveTab("bookmarklet");
                setError(null);
              }}
              className={`flex items-center justify-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40 ${
                activeTab === "bookmarklet"
                  ? "bg-background font-medium text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              <BookmarkIcon className="size-3.5" aria-hidden="true" />
              <span>浏览器书签</span>
            </button>
          </div>
        </div>

        {/* Scrollable Body */}
        <div className="min-h-0 flex-1 space-y-3.5 overflow-y-auto p-4">
          {activeTab === "paste" ? (
            <>
              {incomingStatus === "waiting" && !captureResult && !capturing ? (
                <div
                  role="status"
                  className="flex items-center gap-2 rounded-lg border border-info/40 bg-info/10 px-3 py-2 text-xs text-foreground"
                >
                  <Spinner size="xs" aria-hidden="true" />
                  <span>正在接收书签剪藏内容…</span>
                </div>
              ) : null}

              {incomingStatus === "timeout" && !captureResult && !capturing ? (
                <div
                  role="status"
                  className="rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-foreground"
                >
                  未收到书签直传数据，可直接在此粘贴已复制的正文。
                </div>
              ) : null}

              {/* Paste Zone */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <label
                    htmlFor="library-clip-paste"
                    className="text-xs font-medium text-foreground"
                  >
                    粘贴网页正文
                  </label>
                  {rawDraft ? (
                    <span className="text-2xs text-muted-foreground">
                      {rawDraft.source === "bookmarklet"
                        ? "已接收书签内容，可再次粘贴替换"
                        : "已捕获剪贴板内容，可再次粘贴替换"}
                    </span>
                  ) : null}
                </div>
                <textarea
                  id="library-clip-paste"
                  ref={pasteAreaRef}
                  rows={captureResult ? 2 : 4}
                  value={pasteBoxText}
                  disabled={committing}
                  onPaste={handlePaste}
                  onChange={(event) => {
                    setPasteBoxText(event.target.value);
                    setError(null);
                  }}
                  placeholder={
                    captureResult
                      ? "在此再次按 Ctrl/Cmd+V 粘贴即可替换当前剪藏内容"
                      : "复制网页正文后在此按 Ctrl/Cmd+V 粘贴（自动保留标题、引用与链接）"
                  }
                  className="w-full resize-y rounded-lg border border-dashed border-input bg-muted/20 px-3 py-2 text-xs text-foreground outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:bg-background focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/30 disabled:opacity-60"
                />
                {pasteBoxText.trim().length > 0 ? (
                  <div className="flex justify-end">
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={capturing || committing}
                      onClick={handleConvertManualText}
                    >
                      转为 Markdown 预览
                    </Button>
                  </div>
                ) : null}
              </div>

              {/* Metadata & Options */}
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <label
                      htmlFor="library-clip-url"
                      className="text-xs font-medium text-foreground"
                    >
                      来源网址（可选）
                    </label>
                    {rawDraft ? (
                      <button
                        type="button"
                        disabled={capturing || committing}
                        onClick={handleReconvert}
                        className="inline-flex items-center gap-1 rounded px-1 py-0.5 text-2xs text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40 disabled:opacity-50"
                      >
                        <RefreshCwIcon className="size-3" aria-hidden="true" />
                        重新解析
                      </button>
                    ) : null}
                  </div>
                  <Input
                    id="library-clip-url"
                    value={urlInput}
                    disabled={committing}
                    onChange={(event) => {
                      setUrlInput(event.target.value);
                      setError(null);
                    }}
                    placeholder="https://example.com/article"
                    size="sm"
                  />
                </div>

                <div className="space-y-1.5">
                  <label
                    htmlFor="library-clip-title"
                    className="text-xs font-medium text-foreground"
                  >
                    文档标题
                  </label>
                  <Input
                    id="library-clip-title"
                    value={titleInput}
                    disabled={committing}
                    onChange={(event) => setTitleInput(event.target.value)}
                    placeholder="粘贴后自动提取，可修改"
                    size="sm"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <label
                    htmlFor="library-clip-folder"
                    className="text-xs font-medium text-foreground"
                  >
                    目标合集
                  </label>
                  <Input
                    id="library-clip-folder"
                    value={folderInput}
                    disabled={committing}
                    onChange={(event) => {
                      setFolderInput(event.target.value);
                      setFolderTouched(true);
                    }}
                    placeholder="留空按站点归类，如 web/linux-do"
                    size="sm"
                  />
                  {folders.length > 0 ? (
                    <div className="flex flex-wrap gap-1 pt-0.5">
                      {folders.slice(0, 8).map((folder) => (
                        <button
                          key={folder.path}
                          type="button"
                          disabled={committing}
                          onClick={() => {
                            setFolderInput(folder.path);
                            setFolderTouched(true);
                          }}
                          className={`rounded border px-1.5 py-0.5 text-2xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40 ${
                            normalizeLibraryFolderPath(folderInput) === folder.path
                              ? "border-primary bg-primary/10 text-primary"
                              : "border-border bg-muted/50 text-muted-foreground hover:text-foreground"
                          }`}
                        >
                          {folder.path}
                        </button>
                      ))}
                    </div>
                  ) : null}
                </div>

                <div className="space-y-1.5">
                  <span className="text-xs font-medium text-foreground">提取模式</span>
                  <div
                    role="group"
                    aria-label="提取模式"
                    className="grid grid-cols-2 gap-1 rounded-lg border border-border bg-muted/40 p-0.5"
                  >
                    <button
                      type="button"
                      aria-pressed={mode === "main"}
                      disabled={capturing || committing}
                      onClick={() => handleModeChange("main")}
                      className={`rounded-md px-2 py-1 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40 ${
                        mode === "main"
                          ? "bg-background font-medium text-foreground shadow-xs"
                          : "text-muted-foreground hover:text-foreground"
                      }`}
                    >
                      正文提取
                    </button>
                    <button
                      type="button"
                      aria-pressed={mode === "full"}
                      disabled={capturing || committing}
                      onClick={() => handleModeChange("full")}
                      className={`rounded-md px-2 py-1 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40 ${
                        mode === "full"
                          ? "bg-background font-medium text-foreground shadow-xs"
                          : "text-muted-foreground hover:text-foreground"
                      }`}
                    >
                      保留全页
                    </button>
                  </div>
                </div>
              </div>

              {/* Warning & Conflict */}
              {captureResult?.warning ? (
                <div
                  role="status"
                  className="flex items-start gap-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-foreground"
                >
                  <AlertTriangleIcon
                    className="mt-0.5 size-3.5 shrink-0 text-warning-foreground"
                    aria-hidden="true"
                  />
                  <span>{captureResult.warning}</span>
                </div>
              ) : null}

              {captureResult?.conflict ? (
                <div
                  role="status"
                  data-clip-conflict="true"
                  className="space-y-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2.5 text-xs text-foreground"
                >
                  {captureResult.conflict.sameContent ? (
                    <>
                      <div className="font-medium">
                        资料库已有完全相同内容：{captureResult.conflict.existingPath}
                      </div>
                      <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-foreground">
                        <input
                          type="checkbox"
                          checked={saveDuplicateCopy}
                          disabled={committing}
                          onChange={(event) => setSaveDuplicateCopy(event.target.checked)}
                          className="size-3.5 rounded accent-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
                        />
                        <span>仍另存一份</span>
                      </label>
                    </>
                  ) : (
                    <>
                      <div className="font-medium">
                        已有同来源文档：{captureResult.conflict.existingPath}
                      </div>
                      <div
                        role="radiogroup"
                        aria-label="重复来源处理方式"
                        className="flex flex-wrap items-center gap-2"
                      >
                        <button
                          type="button"
                          role="radio"
                          aria-checked={conflictStrategy === "overwrite"}
                          disabled={committing}
                          onClick={() => setConflictStrategy("overwrite")}
                          className={`rounded-md border px-2.5 py-1 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40 ${
                            conflictStrategy === "overwrite"
                              ? "border-primary bg-primary/10 font-medium text-foreground"
                              : "border-border bg-background text-muted-foreground hover:text-foreground"
                          }`}
                        >
                          覆盖更新
                        </button>
                        <button
                          type="button"
                          role="radio"
                          aria-checked={conflictStrategy === "save_as_new"}
                          disabled={committing}
                          onClick={() => setConflictStrategy("save_as_new")}
                          className={`rounded-md border px-2.5 py-1 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40 ${
                            conflictStrategy === "save_as_new"
                              ? "border-primary bg-primary/10 font-medium text-foreground"
                              : "border-border bg-background text-muted-foreground hover:text-foreground"
                          }`}
                        >
                          另存为新文档
                        </button>
                      </div>
                    </>
                  )}
                </div>
              ) : null}

              {/* Preview Area */}
              {capturing ? (
                <div className="flex items-center justify-center gap-2 rounded-lg border border-border bg-muted/25 py-8 text-xs text-muted-foreground">
                  <Spinner size="xs" aria-hidden="true" />
                  <span>正在转换 Markdown 预览…</span>
                </div>
              ) : captureResult ? (
                <div className="space-y-1.5">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span className="font-medium text-foreground">Markdown 预览</span>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge variant="secondary" size="sm">
                        {captureResult.charCount.toLocaleString()} 字
                      </Badge>
                      <Badge variant="outline" size="sm">
                        {captureResult.fileName}
                      </Badge>
                      {captureResult.selectionOnly ? (
                        <Badge variant="info" size="sm">
                          仅选区
                        </Badge>
                      ) : null}
                      {captureResult.postsCaptured !== null && captureResult.postsCaptured > 0 ? (
                        <Badge variant="info" size="sm">
                          已捕获 {captureResult.postsCaptured} 楼
                        </Badge>
                      ) : null}
                    </div>
                  </div>
                  <pre
                    data-clip-preview="true"
                    className="max-h-72 overflow-y-auto whitespace-pre-wrap break-words rounded-lg border border-border bg-muted/35 p-3 font-mono text-xs leading-relaxed text-foreground"
                  >
                    {captureResult.markdown}
                  </pre>
                </div>
              ) : null}
            </>
          ) : (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center gap-3 rounded-xl border border-border bg-muted/25 p-4">
                <a
                  ref={(node) => {
                    if (!node) return;
                    if (bookmarkletHref) {
                      node.setAttribute("href", bookmarkletHref);
                    } else {
                      node.removeAttribute("href");
                    }
                  }}
                  draggable
                  data-clip-bookmarklet-link="true"
                  onClick={(event) => event.preventDefault()}
                  className="inline-flex cursor-grab items-center gap-1.5 rounded-lg border border-primary bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground shadow-xs transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40 active:cursor-grabbing"
                >
                  <BookmarkIcon className="size-3.5" aria-hidden="true" />
                  <span>存到 T3 资料库</span>
                </a>

                <Button
                  size="xs"
                  variant="outline"
                  disabled={!bookmarkletHref}
                  onClick={() => void handleCopyBookmarklet()}
                >
                  {copiedBookmarklet ? (
                    <>
                      <CheckIcon className="size-3.5 text-success" />
                      已复制
                    </>
                  ) : (
                    <>
                      <CopyIcon className="size-3.5" />
                      复制书签代码
                    </>
                  )}
                </Button>
              </div>

              <ol className="list-decimal space-y-1.5 pl-5 text-xs leading-relaxed text-muted-foreground">
                <li>电脑浏览器直接将「存到 T3 资料库」拖到书签栏。</li>
                <li>浏览需要登录的帖子或文档时直接点击书签，或先划选片段再点。</li>
                <li>iPad Safari 可点「复制书签代码」手动新建书签，或复制正文回来粘贴。</li>
              </ol>
            </div>
          )}
        </div>

        {/* Fixed Footer */}
        <div className="shrink-0 space-y-2 border-t border-border bg-card px-4 py-3">
          {error ? (
            <div
              role="alert"
              className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
            >
              {error}
            </div>
          ) : null}

          <div className="flex items-center justify-end gap-2">
            <Button size="xs" variant="ghost" disabled={committing} onClick={onClose}>
              {activeTab === "bookmarklet" ? "关闭" : "取消"}
            </Button>
            {activeTab === "paste" ? (
              <Button
                size="xs"
                disabled={!captureResult || capturing || committing}
                onClick={() => void handleCommit()}
              >
                {committing ? (
                  <>
                    <Spinner size="xs" aria-hidden="true" />
                    保存中…
                  </>
                ) : (
                  "存入资料库"
                )}
              </Button>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );

  return typeof document !== "undefined" ? createPortal(content, document.body) : content;
}
