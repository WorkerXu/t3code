/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom thread pinned knowledge pages section in right details panel */
import { useAtomValue } from "@effect/atom-react";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts";
import {
  BookOpenIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  FolderIcon,
  PlusIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useId, useState } from "react";

import { ThreadDetailsControl } from "../../components/chat/ThreadDetailsControl";
import { Badge } from "../../components/ui/badge";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../components/ui/tooltip";
import { cn } from "../../lib/utils";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { useEnvironmentScope } from "../../state/session";
import {
  fetchProjectCustomPages,
  fetchThreadPinnedPages,
  updateThreadPinnedPages,
  type HydratedThreadPinnedKnowledgeItemData,
  type ProjectCustomTreeNodeData,
  type ThreadPinnedKnowledgeItemRefData,
} from "./api";
import { ProjectCustomPageViewDialog, type FolderOption } from "./ProjectCustomPageDialog";
import { ThreadPinnedPagesPickerDialog } from "./ThreadPinnedPagesPickerDialog";
import { threadPinnedPagesKey, useThreadPinnedPagesStore } from "./threadPinnedPagesStore";

const PINNED_PAGES_DEFAULT_VISIBLE = 3;

function collectFolderOptions(
  nodes: readonly ProjectCustomTreeNodeData[],
  out: FolderOption[] = [],
): FolderOption[] {
  for (const node of nodes) {
    if (node.kind !== "folder") continue;
    out.push({ id: node.id, label: node.folderPath });
    collectFolderOptions(node.children, out);
  }
  return out;
}

function toItemRef(item: HydratedThreadPinnedKnowledgeItemData): ThreadPinnedKnowledgeItemRefData {
  return {
    kind: item.kind,
    id: item.id,
    lastKnownName: item.name,
    ...(item.folderPath ? { lastKnownFolderPath: item.folderPath } : {}),
  };
}

interface ThreadPinnedPagesSectionProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly workspaceRoot: string | null;
  readonly latestCompactionId?: string | null;
  readonly providerInstanceId?: string | null;
}

export function ThreadPinnedPagesSection({
  environmentId,
  threadId,
  workspaceRoot,
  latestCompactionId = null,
  providerInstanceId = null,
}: ThreadPinnedPagesSectionProps) {
  const headingId = useId();
  const listId = `${headingId}-list`;
  const localEnvironmentId = useAtomValue(localEnvironmentIdAtom);
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const trimmedRoot = workspaceRoot?.trim() || null;
  const isLocalWorkbench =
    localEnvironmentId !== null && localEnvironmentId === environmentId && trimmedRoot !== null;

  const threadKey = threadPinnedPagesKey(environmentId, threadId);
  const entry = useThreadPinnedPagesStore((state) => state.entries[threadKey]);
  const threadRevision = useThreadPinnedPagesStore(
    (state) => state.revisionByThread[threadKey] ?? 0,
  );
  const bankRevision = useThreadPinnedPagesStore((state) => state.bankRevision);

  const requestKey = isLocalWorkbench
    ? `${environmentId}\0${threadId}\0${trimmedRoot}\0${latestCompactionId ?? ""}\0${providerInstanceId ?? ""}\0${String(threadRevision)}\0${String(bankRevision)}`
    : null;

  const [pickerRequestKey, setPickerRequestKey] = useState<string | null>(null);
  const [expandedThreadKey, setExpandedThreadKey] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [viewingPage, setViewingPage] = useState<{
    readonly requestKey: string;
    readonly id: string;
    readonly name: string;
  } | null>(null);
  const [folderOptions, setFolderOptions] = useState<readonly FolderOption[]>([]);

  const pickerOpen = requestKey !== null && pickerRequestKey === requestKey;
  const activeViewingPage =
    requestKey !== null && viewingPage?.requestKey === requestKey ? viewingPage : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads thread pinned knowledge pages from sidecar whenever thread, workspace, compaction, or store revision changes
  useEffect(() => {
    if (!isLocalWorkbench || !trimmedRoot || !requestKey) return;
    const controller = new AbortController();
    void fetchThreadPinnedPages({
      environmentId,
      threadId,
      workspaceRoot: trimmedRoot,
      latestCompactionId,
      providerInstanceId,
      signal: controller.signal,
    })
      .then((res) => {
        if (controller.signal.aborted) return;
        useThreadPinnedPagesStore.getState().setEntry(threadKey, {
          requestKey,
          data: res,
          error: null,
        });
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        if (err instanceof DOMException && err.name === "AbortError") return;
        const prev = useThreadPinnedPagesStore.getState().entries[threadKey];
        useThreadPinnedPagesStore.getState().setEntry(threadKey, {
          requestKey,
          data: prev?.requestKey === requestKey ? prev.data : null,
          error: err instanceof Error ? err.message : "读取常驻知识页失败。",
        });
      });
    return () => {
      controller.abort();
    };
  }, [
    isLocalWorkbench,
    environmentId,
    threadId,
    trimmedRoot,
    latestCompactionId,
    providerInstanceId,
    requestKey,
    threadKey,
  ]);

  const matchedEntry = requestKey !== null && entry?.requestKey === requestKey ? entry : null;
  const data = matchedEntry?.data ?? null;
  const bankId = data?.bankId ?? null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads folder options when opening a pinned knowledge page viewer so inline edits have folder targets
  useEffect(() => {
    if (!activeViewingPage || !bankId || !trimmedRoot) return;
    const controller = new AbortController();
    void fetchProjectCustomPages({
      environmentId,
      bankId,
      workspaceRoot: trimmedRoot,
      signal: controller.signal,
    })
      .then((res) => {
        if (controller.signal.aborted) return;
        setFolderOptions(collectFolderOptions(res.tree));
      })
      .catch(() => {
        // Non-critical: viewer works without folder options.
      });
    return () => {
      controller.abort();
    };
  }, [activeViewingPage, environmentId, bankId, trimmedRoot]);

  if (!isLocalWorkbench || !trimmedRoot || !requestKey || !data?.bound || !data.bankId) {
    return null;
  }

  const activeBankId = data.bankId;
  const items = data.items;
  const showAll = expandedThreadKey === threadKey;
  const hasOverflow = items.length > PINNED_PAGES_DEFAULT_VISIBLE;
  const visibleItems = showAll ? items : items.slice(0, PINNED_PAGES_DEFAULT_VISIBLE);
  const hiddenCount = items.length - visibleItems.length;

  const persistItems = async (
    nextItems: readonly ThreadPinnedKnowledgeItemRefData[],
    options?: { readonly expandOnOverflow?: boolean },
  ) => {
    if (!canOperate || saving) return;
    const requestKeyAtSave = requestKey;
    const latestEntry = useThreadPinnedPagesStore.getState().entries[threadKey];
    if (
      !latestEntry ||
      latestEntry.requestKey !== requestKeyAtSave ||
      latestEntry.data?.bankId !== activeBankId
    ) {
      return;
    }
    setSaving(true);
    setSaveError(null);
    try {
      const updated = await updateThreadPinnedPages({
        environmentId,
        threadId,
        bankId: activeBankId,
        workspaceRoot: trimmedRoot,
        latestCompactionId,
        providerInstanceId,
        items: nextItems,
      });
      const currentEntry = useThreadPinnedPagesStore.getState().entries[threadKey];
      if (!currentEntry || currentEntry.requestKey === requestKeyAtSave) {
        useThreadPinnedPagesStore.getState().setEntry(threadKey, {
          requestKey: requestKeyAtSave,
          data: updated,
          error: null,
        });
      }
      if (updated.items.length <= PINNED_PAGES_DEFAULT_VISIBLE) {
        setExpandedThreadKey((current) => (current === threadKey ? null : current));
      } else if (options?.expandOnOverflow) {
        setExpandedThreadKey(threadKey);
      }
      setPickerRequestKey((current) => (current === requestKeyAtSave ? null : current));
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : "保存常驻知识页失败。");
    }
    setSaving(false);
  };

  const handleSaveFromPicker = (nextItems: readonly ThreadPinnedKnowledgeItemRefData[]) =>
    persistItems(nextItems, { expandOnOverflow: true });

  const handleRemoveItem = async (target: HydratedThreadPinnedKnowledgeItemData) => {
    const remaining = items
      .filter((item) => !(item.kind === target.kind && item.id === target.id))
      .map(toItemRef);
    await persistItems(remaining);
  };

  return (
    <div
      data-thread-pinned-pages-section="true"
      className="border-border/65 [[data-thread-details-unit]:has([data-thread-details-block]:not(:empty))~&]:border-t"
    >
      <section aria-labelledby={headingId} className="px-2 pt-2 pb-2.5">
        <div className="mb-1 flex min-h-8 min-w-0 items-center justify-between gap-2 px-2.5">
          <h3
            id={headingId}
            className="flex min-w-0 items-center gap-1.5 text-2xs font-medium text-muted-foreground select-none"
          >
            <span className="truncate">常驻知识页</span>
            {items.length > 0 ? (
              <span
                data-pinned-pages-count="true"
                className="shrink-0 tabular-nums text-muted-foreground/80"
              >
                {items.length}
              </span>
            ) : null}
          </h3>
          <div className="flex shrink-0 items-center gap-1">
            {data.pendingInjection ? (
              <Badge data-pinned-pages-pending="true" variant="warning" size="sm">
                下轮生效
              </Badge>
            ) : null}
            <Tooltip>
              <TooltipTrigger
                render={
                  <ThreadDetailsControl
                    part="icon"
                    variant="ghost"
                    size="icon-xs"
                    aria-label="添加常驻知识页"
                    disabled={!canOperate || saving}
                    onClick={() => {
                      setSaveError(null);
                      setPickerRequestKey(requestKey);
                    }}
                  >
                    <PlusIcon className="size-3.5 text-muted-foreground" aria-hidden />
                  </ThreadDetailsControl>
                }
              />
              <TooltipPopup side="top">添加常驻知识页</TooltipPopup>
            </Tooltip>
          </div>
        </div>

        {saveError && !pickerOpen ? (
          <div
            role="alert"
            className="mx-2 mb-1.5 rounded-md border border-destructive/30 bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive"
          >
            {saveError}
          </div>
        ) : null}

        {items.length === 0 ? (
          <div data-pinned-pages-empty="true" className="px-2.5 py-1 text-xs text-muted-foreground">
            暂无常驻页
          </div>
        ) : (
          <>
            <div
              id={listId}
              data-thread-details-pinned-list="true"
              className="flex max-h-56 flex-col overflow-y-auto"
            >
              {visibleItems.map((item) => {
                const displayName =
                  item.kind === "folder" ? item.folderPath || item.name : item.name;
                const canOpenPage = item.kind === "page" && item.exists;
                const scenario = item.exists ? item.consultScenario.trim() : "";

                const content = (
                  <>
                    {item.kind === "folder" ? (
                      <FolderIcon
                        className={cn(
                          "mt-0.5 size-3.5 shrink-0 text-muted-foreground",
                          !item.exists && "opacity-55",
                        )}
                        aria-hidden
                      />
                    ) : (
                      <BookOpenIcon
                        className={cn(
                          "mt-0.5 size-3.5 shrink-0 text-muted-foreground",
                          !item.exists && "opacity-55",
                        )}
                        aria-hidden
                      />
                    )}
                    <span className="min-w-0 flex-1">
                      <span className="flex min-w-0 items-center gap-1.5">
                        <span
                          className={cn(
                            "min-w-0 truncate text-xs font-medium",
                            item.exists
                              ? "text-foreground/85"
                              : "text-muted-foreground line-through",
                          )}
                        >
                          {displayName}
                        </span>
                        {!item.exists ? (
                          <Badge data-pinned-item-missing="true" variant="error" size="sm">
                            已失效
                          </Badge>
                        ) : null}
                      </span>
                      {scenario ? (
                        <Tooltip>
                          <TooltipTrigger
                            render={
                              <span
                                data-pinned-item-scenario="true"
                                className="mt-0.5 block truncate text-2xs text-muted-foreground"
                              >
                                {scenario}
                              </span>
                            }
                          />
                          <TooltipPopup side="left">{scenario}</TooltipPopup>
                        </Tooltip>
                      ) : null}
                    </span>
                  </>
                );

                return (
                  <div
                    key={`${item.kind}:${item.id}`}
                    data-pinned-item-kind={item.kind}
                    data-pinned-item-id={item.id}
                    data-pinned-item-exists={item.exists ? "true" : "false"}
                    className="group/pinned flex items-center gap-1 rounded-lg px-2 py-1.5 transition-colors hover:bg-black/[0.035] dark:hover:bg-white/[0.08]"
                  >
                    {canOpenPage ? (
                      <button
                        type="button"
                        onClick={() => setViewingPage({ requestKey, id: item.id, name: item.name })}
                        className="flex min-w-0 flex-1 cursor-pointer items-start gap-2 rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                      >
                        {content}
                      </button>
                    ) : (
                      <div className="flex min-w-0 flex-1 items-start gap-2">{content}</div>
                    )}
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <ThreadDetailsControl
                            part="icon"
                            variant="ghost"
                            size="icon-xs"
                            aria-label={`移除 ${displayName}`}
                            disabled={!canOperate || saving}
                            onClick={() => void handleRemoveItem(item)}
                          >
                            <XIcon className="size-3.5 text-muted-foreground" aria-hidden />
                          </ThreadDetailsControl>
                        }
                      />
                      <TooltipPopup side="top">移除</TooltipPopup>
                    </Tooltip>
                  </div>
                );
              })}
            </div>
            {hasOverflow ? (
              <ThreadDetailsControl
                size="sm"
                variant="ghost"
                part="row"
                tone="muted"
                aria-expanded={showAll}
                aria-controls={listId}
                data-pinned-pages-toggle="true"
                className="mt-0.5 active:scale-100"
                onClick={() => setExpandedThreadKey(showAll ? null : threadKey)}
              >
                {showAll ? (
                  <ChevronUpIcon className="size-3.5 shrink-0" aria-hidden />
                ) : (
                  <ChevronDownIcon className="size-3.5 shrink-0" aria-hidden />
                )}
                <span className="text-xs">
                  {showAll ? "收起" : `展开其余 ${String(hiddenCount)} 项`}
                </span>
              </ThreadDetailsControl>
            ) : null}
          </>
        )}
      </section>

      {pickerOpen ? (
        <ThreadPinnedPagesPickerDialog
          environmentId={environmentId}
          bankId={activeBankId}
          workspaceRoot={trimmedRoot}
          initialItems={items.map(toItemRef)}
          saving={saving}
          saveError={saveError}
          onClose={() => setPickerRequestKey(null)}
          onSave={handleSaveFromPicker}
        />
      ) : null}

      {activeViewingPage ? (
        <ProjectCustomPageViewDialog
          environmentId={environmentId}
          bankId={activeBankId}
          workspaceRoot={trimmedRoot}
          pageId={activeViewingPage.id}
          initialName={activeViewingPage.name}
          canOperate={canOperate}
          folderOptions={folderOptions}
          onClose={() => setViewingPage(null)}
          onMutated={() => useThreadPinnedPagesStore.getState().notifyBankChanged()}
        />
      ) : null}
    </div>
  );
}
