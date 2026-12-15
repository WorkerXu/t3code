/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom Archify interactive viewer */
import type { ScopedThreadRef } from "@t3tools/contracts";
import { RefreshCwIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { Button } from "../../components/ui/button";
import { Spinner } from "../../components/ui/spinner";
import { stackedThreadToast, toastManager } from "../../components/ui/toast";
import { useStableCallback } from "../../hooks/useStableCallback";
import { useRenderedAppearance } from "../../hooks/useTheme";
import { cn, randomUUID } from "../../lib/utils";
import { requestWorkspaceFocus } from "../../lib/workspaceFocus";
import { readLocalApi } from "../../localApi";
import { useRightPanelStore } from "../../rightPanelStore";
import {
  WorkbenchApiError,
  fetchArchifyView,
  type ArchifyViewResponse,
  type ArchifyViewSource,
} from "../workbench/api";
import { useWorkbenchMentionStore } from "../workbench-mentions/workbenchMentionStore";
import {
  createArchifyBridgeRateLimiter,
  parseArchifyBridgeMessage,
  parseSafeArchifyExternalUrl,
  resolveArchifySourceOpenPath,
  type ArchifyAskNodeMessage,
  type ArchifySetThemeMessage,
} from "./bridgeProtocol";

const MAX_AUTO_NAVIGATION_REMOUNTS = 2;

export interface ArchifyViewerProps {
  readonly environmentId: string;
  readonly source: ArchifyViewSource;
  readonly path: string;
  readonly threadRef?: ScopedThreadRef;
  readonly draftKey?: string;
  readonly threadCwd?: string;
  readonly embed?: boolean;
  readonly revisionKey?: string | number;
  readonly onOpenSourceHandled?: () => void;
  readonly onAskNodeHandled?: () => void;
  readonly onViewLoaded?: (view: ArchifyViewResponse) => void;
  readonly className?: string;
}

interface LoadedViewState {
  readonly view: ArchifyViewResponse;
  readonly bridgeToken: string;
  readonly loadId: number;
}

function createBridgeToken(): string {
  return randomUUID();
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) {
    return false;
  }
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

function openSafeExternalUrl(rawHref: string): boolean {
  const safeHref = parseSafeArchifyExternalUrl(rawHref);
  if (!safeHref) return false;
  const localApi = readLocalApi();
  if (localApi?.shell?.openExternal) {
    void localApi.shell.openExternal(safeHref).catch(() => {
      window.open(safeHref, "_blank", "noopener,noreferrer");
    });
    return true;
  }
  window.open(safeHref, "_blank", "noopener,noreferrer");
  return true;
}

function formatArchifyNodeClipboardMarkdown(
  message: ArchifyAskNodeMessage,
  diagramTitle: string,
  diagramPath: string,
): string {
  const lines = [
    `### 架构节点：${message.nodeLabel}（${message.nodeId}）`,
    `- 图表：${diagramTitle || diagramPath}`,
    `- 路径：${diagramPath}`,
  ];
  if (message.explanation) {
    lines.push(`- 说明：${message.explanation}`);
  }
  if (message.sources.length > 0) {
    lines.push("- 关联源码：");
    for (const src of message.sources) {
      const linePart = src.line
        ? src.endLine && src.endLine >= src.line
          ? `:${src.line}-${src.endLine}`
          : `:${src.line}`
        : "";
      lines.push(`  - ${src.path}${linePart}${src.label ? ` (${src.label})` : ""}`);
    }
  }
  if (message.incoming.length > 0) {
    lines.push(`- 上游依赖：${message.incoming.join("；")}`);
  }
  if (message.outgoing.length > 0) {
    lines.push(`- 下游调用：${message.outgoing.join("；")}`);
  }
  return lines.join("\n");
}

export function ArchifyViewer({
  environmentId,
  source,
  path,
  threadRef,
  draftKey,
  threadCwd,
  embed = false,
  revisionKey,
  onOpenSourceHandled,
  onAskNodeHandled,
  onViewLoaded,
  className,
}: ArchifyViewerProps) {
  const appearance = useRenderedAppearance();
  const threadId = threadRef?.threadId;
  const [reloadNonce, setReloadNonce] = useState(0);
  const requestKey = `${environmentId}\0${source}\0${path}\0${threadId ?? ""}\0${String(embed)}\0${String(revisionKey ?? "")}\0${String(reloadNonce)}`;
  const paramError =
    !environmentId || !path
      ? "缺少 Archify 视图参数。"
      : source === "workspace" && !threadId
        ? "缺少工作区线程上下文，无法加载 Archify 视图。"
        : null;

  const [fetchResult, setFetchResult] = useState<{
    readonly key: string;
    readonly loaded: LoadedViewState | null;
    readonly error: string | null;
  } | null>(null);
  const [guardState, setGuardState] = useState<{
    readonly key: string;
    readonly remountCount: number;
    readonly blocked: boolean;
  }>({ key: "", remountCount: 0, blocked: false });

  const loading = paramError === null && fetchResult?.key !== requestKey;
  const error = paramError ?? (fetchResult?.key === requestKey ? fetchResult.error : null);
  const loaded = paramError === null && fetchResult?.key === requestKey ? fetchResult.loaded : null;
  const guardRemountCount = guardState.key === requestKey ? guardState.remountCount : 0;
  const navigationBlocked = guardState.key === requestKey ? guardState.blocked : false;

  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const loadSeqRef = useRef(0);
  const loadCountRef = useRef(0);
  const iframeLoadedRef = useRef(false);
  const rateLimiterRef = useRef(createArchifyBridgeRateLimiter());

  const handleViewLoaded = useStableCallback((view: ArchifyViewResponse) => {
    onViewLoaded?.(view);
  });
  const handleOpenSourceHandled = useStableCallback(() => {
    onOpenSourceHandled?.();
  });
  const handleAskNodeHandled = useStableCallback(() => {
    onAskNodeHandled?.();
  });

  const postThemeToIframe = useStableCallback((theme: "light" | "dark") => {
    const frameWindow = frameRef.current?.contentWindow;
    if (!frameWindow || !loaded) return;
    const message: ArchifySetThemeMessage = {
      type: "t3-archify:set-theme",
      token: loaded.bridgeToken,
      theme,
    };
    try {
      frameWindow.postMessage(message, "*");
    } catch {
      // Ignore detached iframe windows.
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads bridged Archify HTML from Sidecar whenever source/path/revision changes
  useEffect(() => {
    if (paramError !== null) return;

    const controller = new AbortController();
    const bridgeToken = createBridgeToken();
    const loadId = loadSeqRef.current + 1;
    loadSeqRef.current = loadId;
    loadCountRef.current = 0;
    iframeLoadedRef.current = false;
    rateLimiterRef.current.reset();

    void fetchArchifyView(
      environmentId,
      {
        source,
        path,
        ...(source === "workspace" && threadId ? { threadId } : {}),
        bridgeToken,
        embed,
      },
      controller.signal,
    )
      .then((view) => {
        if (controller.signal.aborted || loadSeqRef.current !== loadId) return;
        setFetchResult({
          key: requestKey,
          loaded: { view, bridgeToken, loadId },
          error: null,
        });
        handleViewLoaded(view);
      })
      .catch((cause: unknown) => {
        if (controller.signal.aborted || loadSeqRef.current !== loadId) return;
        setFetchResult({
          key: requestKey,
          loaded: null,
          error:
            cause instanceof WorkbenchApiError
              ? cause.message
              : "加载 Archify 交互视图失败，请确认本机 Sidecar 正常运行后重试。",
        });
      });

    return () => {
      controller.abort();
    };
  }, [embed, environmentId, handleViewLoaded, paramError, path, requestKey, source, threadId]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- forwards live T3 light/dark theme updates into the sandboxed Archify iframe
  useEffect(() => {
    if (!loaded || !iframeLoadedRef.current) return;
    postThemeToIframe(appearance);
  }, [appearance, loaded, postThemeToIframe]);

  const handleBridgeMessage = useStableCallback((event: MessageEvent) => {
    const frameWindow = frameRef.current?.contentWindow;
    if (!frameWindow || !loaded || event.source !== frameWindow) return;

    const message = parseArchifyBridgeMessage(event.data, loaded.bridgeToken);
    if (!message) return;

    if (message.type === "t3-archify:ready") {
      postThemeToIframe(appearance);
      return;
    }

    if (!rateLimiterRef.current.allow()) return;

    const { view } = loaded;

    switch (message.type) {
      case "t3-archify:open-source": {
        const targetPath =
          threadRef && view.repoMatched
            ? resolveArchifySourceOpenPath({
                sourcePath: message.path,
                repoRoot: view.repoRoot,
                threadCwd,
              })
            : null;
        if (threadRef && view.repoMatched && targetPath) {
          useRightPanelStore.getState().openFile(threadRef, targetPath, message.line);
          handleOpenSourceHandled();
          if (view.revisionDrift) {
            toastManager.add(
              stackedThreadToast({
                type: "info",
                title: "当前代码与出图版本有差异，行号可能已偏移",
                description: message.line ? `${targetPath}:${message.line}` : targetPath,
                timeout: 4_000,
              }),
            );
          }
          return;
        }

        const locationText = message.line ? `${message.path}:${message.line}` : message.path;
        void copyTextToClipboard(locationText).then((copied) => {
          toastManager.add(
            stackedThreadToast({
              type: copied ? "info" : "warning",
              title: copied ? "已复制源码路径" : "无法定位工作区源码",
              description: locationText,
              timeout: 4_500,
              ...(message.href
                ? {
                    actionProps: {
                      children: "打开外链",
                      onClick: () => {
                        openSafeExternalUrl(message.href!);
                      },
                    },
                  }
                : {}),
            }),
          );
        });
        return;
      }

      case "t3-archify:ask-node": {
        const diagramTitle = message.diagramTitle || view.title || path;
        if (draftKey) {
          const result = useWorkbenchMentionStore.getState().upsertArchifyNodeMention(draftKey, {
            diagramKey: `${source}:${path}`,
            diagramTitle,
            diagramPath: path,
            blueprintPath: view.blueprintPath,
            repoRoot: view.repoRoot,
            node: {
              nodeId: message.nodeId,
              nodeLabel: message.nodeLabel,
              ...(message.explanation ? { explanation: message.explanation } : {}),
              sources: message.sources,
              incoming: message.incoming,
              outgoing: message.outgoing,
            },
          });
          if (
            result.status === "added" ||
            result.status === "merged" ||
            result.status === "updated"
          ) {
            handleAskNodeHandled();
            requestWorkspaceFocus({ area: "composer" });
            toastManager.add(
              stackedThreadToast({
                type: "success",
                title:
                  result.status === "merged"
                    ? `已合并节点到对话输入框（共 ${result.nodeCount} 个）`
                    : result.status === "updated"
                      ? "已更新对话输入框中的节点引用"
                      : "已将节点加入对话输入框",
                description: message.nodeLabel,
                timeout: 3_000,
              }),
            );
            return;
          }
          if (result.status === "node-limit") {
            toastManager.add(
              stackedThreadToast({
                type: "warning",
                title: "单张架构图最多引用 8 个节点",
                description: "请先发送或移除当前架构图引用后再继续添加。",
                timeout: 4_000,
              }),
            );
            return;
          }
          toastManager.add(
            stackedThreadToast({
              type: "warning",
              title: "引用数量已达上限（最多 4 项）",
              description: "请先在对话输入框中移除部分引用后再添加。",
              timeout: 4_000,
            }),
          );
          return;
        }

        const markdown = formatArchifyNodeClipboardMarkdown(message, diagramTitle, path);
        void copyTextToClipboard(markdown).then((copied) => {
          toastManager.add(
            stackedThreadToast({
              type: copied ? "success" : "warning",
              title: copied
                ? "已复制节点上下文，可直接粘贴到对话提问"
                : "复制节点上下文失败，请手动复制",
              description: message.nodeLabel,
              timeout: 4_000,
            }),
          );
        });
        return;
      }

      case "t3-archify:open-external": {
        openSafeExternalUrl(message.href);
        return;
      }

      case "t3-archify:export-fallback": {
        toastManager.add(
          stackedThreadToast({
            type: "info",
            title: `当前沙箱暂不支持直接导出 ${message.format.toUpperCase()}`,
            description: message.reason
              ? `请点击下载原始 HTML 后在独立浏览器中导出（${message.reason}）。`
              : "请点击下载原始 HTML 后在独立浏览器中导出。",
            timeout: 5_000,
          }),
        );
        return;
      }
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes window message channel to handle validated Archify iframe bridge events
  useEffect(() => {
    window.addEventListener("message", handleBridgeMessage);
    return () => {
      window.removeEventListener("message", handleBridgeMessage);
    };
  }, [handleBridgeMessage]);

  const handleIframeLoad = () => {
    loadCountRef.current += 1;
    if (loadCountRef.current === 1) {
      iframeLoadedRef.current = true;
      postThemeToIframe(appearance);
      return;
    }

    // Unexpected 2nd load means the iframe attempted self-navigation.
    loadCountRef.current = 0;
    iframeLoadedRef.current = false;
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: "已拦截架构图异常页面跳转",
        description: "视图尝试执行自我导航，已自动重置内容以保护当前会话。",
        timeout: 5_000,
      }),
    );
    if (guardRemountCount >= MAX_AUTO_NAVIGATION_REMOUNTS) {
      setGuardState({ key: requestKey, remountCount: guardRemountCount, blocked: true });
      return;
    }
    setGuardState({ key: requestKey, remountCount: guardRemountCount + 1, blocked: false });
  };

  if (loading) {
    return (
      <div
        data-archify-viewer-state="loading"
        className={cn(
          "flex h-full min-h-40 w-full flex-1 items-center justify-center gap-2 bg-background text-xs text-muted-foreground",
          className,
        )}
      >
        <Spinner size="xs" aria-hidden="true" />
        <span>正在加载 Archify 交互视图…</span>
      </div>
    );
  }

  if (error || !loaded) {
    return (
      <div
        role="alert"
        data-archify-viewer-state="error"
        className={cn(
          "flex h-full min-h-40 w-full flex-1 flex-col items-center justify-center gap-2.5 bg-background px-6 py-8 text-center text-xs text-destructive",
          className,
        )}
      >
        <span>{error ?? "未能加载 Archify 交互视图。"}</span>
        <Button size="xs" variant="outline" onClick={() => setReloadNonce((n) => n + 1)}>
          <RefreshCwIcon className="size-3.5" aria-hidden="true" />
          重试
        </Button>
      </div>
    );
  }

  if (navigationBlocked) {
    return (
      <div
        role="alert"
        data-archify-viewer-state="navigation-blocked"
        className={cn(
          "flex h-full min-h-40 w-full flex-1 flex-col items-center justify-center gap-2.5 bg-background px-6 py-8 text-center text-xs text-destructive",
          className,
        )}
      >
        <span>该页面多次尝试执行非预期跳转，已停止加载。</span>
        <Button size="xs" variant="outline" onClick={() => setReloadNonce((n) => n + 1)}>
          <RefreshCwIcon className="size-3.5" aria-hidden="true" />
          重新加载
        </Button>
      </div>
    );
  }

  return (
    <div
      data-archify-viewer-state="ready"
      data-archify-viewer-remount={String(guardRemountCount)}
      className={cn("relative flex h-full min-h-0 w-full flex-1 overflow-hidden", className)}
    >
      <iframe
        key={`${loaded.loadId}:${guardRemountCount}`}
        ref={frameRef}
        srcDoc={loaded.view.html}
        title={loaded.view.title || path}
        sandbox="allow-scripts allow-downloads allow-modals"
        allow="clipboard-write"
        style={{ colorScheme: appearance }}
        onLoad={handleIframeLoad}
        className="h-full w-full flex-1 border-0 bg-transparent"
      />
    </div>
  );
}
