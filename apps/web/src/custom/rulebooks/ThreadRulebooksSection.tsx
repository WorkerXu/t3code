/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom workbench rulebooks UI */
import { useAtomValue } from "@effect/atom-react";
import { useLocation } from "@tanstack/react-router";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ProjectId,
  type TaskFolder,
  type ThreadId,
} from "@t3tools/contracts";
import {
  BookCheckIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  EyeOffIcon,
  PlusIcon,
  RotateCcwIcon,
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
  isRulebooksAbortError,
  resolveThreadRulebooks,
  updateThreadRulebookOverrides,
  type ResolvedThreadRulebookItem,
} from "./api";
import { collectThreadRulebooksScope, isLinkedReadOnlyPathname } from "./rulebooksSend";
import { threadRulebooksKey, useRulebooksStore } from "./rulebooksStore";
import { ThreadRulebooksPickerDialog } from "./ThreadRulebooksPickerDialog";

const RULEBOOKS_DEFAULT_VISIBLE = 3;

interface ThreadRulebooksSectionProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly workspaceRoot: string | null;
  readonly taskFolder?: TaskFolder | null;
  readonly latestCompactionId?: string | null;
  readonly providerInstanceId?: string | null;
}

function formatSourceTag(item: ResolvedThreadRulebookItem): string {
  if (item.source === "repo") {
    const first = item.matchedRepos[0];
    if (!first) return "仓库";
    if (item.matchedRepos.length > 1) {
      return `仓库 · ${first} +${String(item.matchedRepos.length - 1)}`;
    }
    return `仓库 · ${first}`;
  }
  if (item.source === "project") {
    return "项目";
  }
  return "手动";
}

export function ThreadRulebooksSection({
  environmentId,
  threadId,
  projectId,
  workspaceRoot,
  taskFolder = null,
  latestCompactionId = null,
  providerInstanceId = null,
}: ThreadRulebooksSectionProps) {
  const headingId = useId();
  const listId = `${headingId}-list`;
  const pathname = useLocation({
    select: (location) => location.pathname,
  });
  const localEnvironmentId = useAtomValue(localEnvironmentIdAtom);
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);

  const isLocalWritableThread =
    localEnvironmentId !== null &&
    localEnvironmentId === environmentId &&
    !isLinkedReadOnlyPathname(pathname);

  const scope = collectThreadRulebooksScope({
    projectId,
    workspaceRoot,
    taskFolder,
  });

  const threadKey = threadRulebooksKey(environmentId, threadId);
  const entry = useRulebooksStore((state) => state.entries[threadKey]);
  const threadRevision = useRulebooksStore((state) => state.revisionByThread[threadKey] ?? 0);
  const catalogRevision = useRulebooksStore((state) => state.catalogRevision);

  const hasRepoNames = scope.repoNames !== undefined;
  const hasRepoPaths = scope.repoPaths !== undefined;
  const repoNamesKey = scope.repoNames ? scope.repoNames.join("\u001f") : "";
  const repoPathsKey = scope.repoPaths ? scope.repoPaths.join("\u001f") : "";

  const requestKey = isLocalWritableThread
    ? `${environmentId}\0${threadId}\0${scope.projectId ?? ""}\0${scope.workspaceRoot ?? ""}\0${hasRepoNames ? "1" : "0"}:${repoNamesKey}\0${hasRepoPaths ? "1" : "0"}:${repoPathsKey}\0${latestCompactionId ?? ""}\0${providerInstanceId ?? ""}\0${String(threadRevision)}\0${String(catalogRevision)}`
    : null;

  const [pickerRequestKey, setPickerRequestKey] = useState<string | null>(null);
  const [expandedThreadKey, setExpandedThreadKey] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const pickerOpen = requestKey !== null && pickerRequestKey === requestKey;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- caches the thread taskFolder in rulebooks store so send-time injection uses the exact mounted subrepos
  useEffect(() => {
    if (!isLocalWritableThread) return;
    useRulebooksStore.getState().setThreadTaskFolder(threadKey, taskFolder);
  }, [isLocalWritableThread, threadKey, taskFolder]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- resolves active rulebooks from local Sidecar whenever thread scope, subrepos, compaction, or catalog changes
  useEffect(() => {
    if (!isLocalWritableThread || !requestKey) return;
    const controller = new AbortController();
    const resolvedRepoNames = hasRepoNames
      ? repoNamesKey.length > 0
        ? repoNamesKey.split("\u001f")
        : []
      : undefined;
    const resolvedRepoPaths = hasRepoPaths
      ? repoPathsKey.length > 0
        ? repoPathsKey.split("\u001f")
        : []
      : undefined;
    void resolveThreadRulebooks(
      {
        environmentId,
        threadId,
        projectId: scope.projectId,
        workspaceRoot: scope.workspaceRoot,
        ...(resolvedRepoNames !== undefined ? { repoNames: resolvedRepoNames } : {}),
        ...(resolvedRepoPaths !== undefined ? { repoPaths: resolvedRepoPaths } : {}),
        latestCompactionId,
        providerInstanceId,
      },
      controller.signal,
    )
      .then((res) => {
        if (controller.signal.aborted) return;
        useRulebooksStore.getState().setEntry(threadKey, {
          requestKey,
          data: res,
          error: null,
        });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted || isRulebooksAbortError(error)) return;
        const prev = useRulebooksStore.getState().entries[threadKey];
        useRulebooksStore.getState().setEntry(threadKey, {
          requestKey,
          data: prev?.requestKey === requestKey ? prev.data : null,
          error: error instanceof Error ? error.message : "读取生效规范失败。",
        });
      });
    return () => {
      controller.abort();
    };
  }, [
    isLocalWritableThread,
    environmentId,
    threadId,
    scope.projectId,
    scope.workspaceRoot,
    hasRepoNames,
    hasRepoPaths,
    repoNamesKey,
    repoPathsKey,
    latestCompactionId,
    providerInstanceId,
    requestKey,
    threadKey,
  ]);

  if (!isLocalWritableThread || !requestKey) {
    return null;
  }

  const matchedEntry = entry?.requestKey === requestKey ? entry : null;
  const data = matchedEntry?.data ?? null;
  if (!data) {
    return null;
  }

  const items = data.items;
  const showAll = expandedThreadKey === threadKey;
  const hasOverflow = items.length > RULEBOOKS_DEFAULT_VISIBLE;
  const visibleItems = showAll ? items : items.slice(0, RULEBOOKS_DEFAULT_VISIBLE);
  const hiddenCount = items.length - visibleItems.length;

  const persistOverrides = async (
    overrides: {
      readonly pinnedPackIds: readonly string[];
      readonly suppressedPackIds: readonly string[];
    },
    options?: { readonly expandOnOverflow?: boolean },
  ) => {
    if (!canOperate || saving) return;
    const requestKeyAtSave = requestKey;
    setSaving(true);
    setSaveError(null);
    try {
      const updated = await updateThreadRulebookOverrides({
        environmentId,
        threadId,
        pinnedPackIds: overrides.pinnedPackIds,
        suppressedPackIds: overrides.suppressedPackIds,
        projectId: scope.projectId,
        workspaceRoot: scope.workspaceRoot,
        ...(scope.repoNames !== undefined ? { repoNames: scope.repoNames } : {}),
        ...(scope.repoPaths !== undefined ? { repoPaths: scope.repoPaths } : {}),
        latestCompactionId,
        providerInstanceId,
      });
      const currentEntry = useRulebooksStore.getState().entries[threadKey];
      if (!currentEntry || currentEntry.requestKey === requestKeyAtSave) {
        useRulebooksStore.getState().setEntry(threadKey, {
          requestKey: requestKeyAtSave,
          data: updated,
          error: null,
        });
      }
      if (updated.items.length <= RULEBOOKS_DEFAULT_VISIBLE) {
        setExpandedThreadKey((current) => (current === threadKey ? null : current));
      } else if (options?.expandOnOverflow) {
        setExpandedThreadKey(threadKey);
      }
      setPickerRequestKey((current) => (current === requestKeyAtSave ? null : current));
      setSaving(false);
    } catch (error: unknown) {
      setSaving(false);
      setSaveError(error instanceof Error ? error.message : "保存规范设置失败。");
    }
  };

  const handleToggleSuppress = async (item: ResolvedThreadRulebookItem) => {
    const nextSuppressed = item.suppressed
      ? data.suppressedPackIds.filter((id) => id !== item.pack.id)
      : data.suppressedPackIds.includes(item.pack.id)
        ? data.suppressedPackIds
        : [...data.suppressedPackIds, item.pack.id];
    await persistOverrides({
      pinnedPackIds: data.pinnedPackIds,
      suppressedPackIds: nextSuppressed,
    });
  };

  const handleRemovePinned = async (item: ResolvedThreadRulebookItem) => {
    const nextPinned = data.pinnedPackIds.filter((id) => id !== item.pack.id);
    await persistOverrides({
      pinnedPackIds: nextPinned,
      suppressedPackIds: data.suppressedPackIds,
    });
  };

  return (
    <div data-thread-rulebooks-section="true">
      <section aria-labelledby={headingId} className="px-2 pt-2 pb-2.5">
        <div className="mb-1 flex min-h-8 min-w-0 items-center justify-between gap-2 px-2.5">
          <h3
            id={headingId}
            className="flex min-w-0 items-center gap-1.5 text-2xs font-medium text-muted-foreground select-none"
          >
            <span className="truncate">生效规范</span>
            {data.activeCount > 0 ? (
              <span
                data-thread-rulebooks-count="true"
                className="shrink-0 tabular-nums text-muted-foreground/80"
              >
                {data.activeCount}
              </span>
            ) : null}
          </h3>
          <div className="flex shrink-0 items-center gap-1">
            {data.pendingInjection ? (
              <Badge data-thread-rulebooks-pending="true" variant="warning" size="sm">
                待注入
              </Badge>
            ) : null}
            <Tooltip>
              <TooltipTrigger
                render={
                  <ThreadDetailsControl
                    part="icon"
                    variant="ghost"
                    size="icon-xs"
                    aria-label="加挂规范包"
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
              <TooltipPopup side="top">加挂或管理生效规范</TooltipPopup>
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
          <div
            data-thread-rulebooks-empty="true"
            className="px-2.5 py-1 text-xs text-muted-foreground"
          >
            暂无生效规范
          </div>
        ) : (
          <>
            <div
              id={listId}
              data-thread-details-rulebooks-list="true"
              className="flex max-h-56 flex-col overflow-y-auto"
            >
              {visibleItems.map((item) => {
                const sourceTag = formatSourceTag(item);
                const desc = item.pack.description.trim();

                return (
                  <div
                    key={item.pack.id}
                    data-rulebook-item-id={item.pack.id}
                    data-rulebook-item-source={item.source}
                    data-rulebook-item-suppressed={item.suppressed ? "true" : "false"}
                    className="group/rb flex items-center gap-1.5 rounded-lg px-2 py-1.5 transition-colors hover:bg-black/[0.035] dark:hover:bg-white/[0.08]"
                  >
                    <BookCheckIcon
                      className={cn(
                        "mt-0.5 size-3.5 shrink-0 text-muted-foreground",
                        item.suppressed && "opacity-50",
                      )}
                      aria-hidden
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span
                          className={cn(
                            "min-w-0 truncate text-xs font-medium",
                            item.suppressed
                              ? "text-muted-foreground line-through"
                              : "text-foreground/85",
                          )}
                        >
                          {item.pack.title}
                        </span>
                        {item.suppressed ? (
                          <Badge variant="outline" size="sm">
                            已屏蔽
                          </Badge>
                        ) : null}
                      </div>
                      <div className="mt-0.5 flex min-w-0 items-center gap-1.5 text-2xs text-muted-foreground">
                        <span className="shrink-0">{sourceTag}</span>
                        {desc ? (
                          <Tooltip>
                            <TooltipTrigger
                              render={<span className="min-w-0 truncate opacity-80">· {desc}</span>}
                            />
                            <TooltipPopup side="left">{desc}</TooltipPopup>
                          </Tooltip>
                        ) : null}
                      </div>
                    </div>

                    {item.source === "thread_pinned" ? (
                      <Tooltip>
                        <TooltipTrigger
                          render={
                            <ThreadDetailsControl
                              part="icon"
                              variant="ghost"
                              size="icon-xs"
                              aria-label={`移除 ${item.pack.title}`}
                              disabled={!canOperate || saving}
                              onClick={() => void handleRemovePinned(item)}
                            >
                              <XIcon className="size-3.5 text-muted-foreground" aria-hidden />
                            </ThreadDetailsControl>
                          }
                        />
                        <TooltipPopup side="top">移除</TooltipPopup>
                      </Tooltip>
                    ) : item.suppressed ? (
                      <Tooltip>
                        <TooltipTrigger
                          render={
                            <ThreadDetailsControl
                              part="icon"
                              variant="ghost"
                              size="icon-xs"
                              aria-label={`恢复 ${item.pack.title}`}
                              disabled={!canOperate || saving}
                              onClick={() => void handleToggleSuppress(item)}
                            >
                              <RotateCcwIcon
                                className="size-3.5 text-muted-foreground"
                                aria-hidden
                              />
                            </ThreadDetailsControl>
                          }
                        />
                        <TooltipPopup side="top">恢复在本对话生效</TooltipPopup>
                      </Tooltip>
                    ) : (
                      <Tooltip>
                        <TooltipTrigger
                          render={
                            <ThreadDetailsControl
                              part="icon"
                              variant="ghost"
                              size="icon-xs"
                              aria-label={`在本对话暂时屏蔽 ${item.pack.title}`}
                              disabled={!canOperate || saving}
                              onClick={() => void handleToggleSuppress(item)}
                            >
                              <EyeOffIcon className="size-3.5 text-muted-foreground" aria-hidden />
                            </ThreadDetailsControl>
                          }
                        />
                        <TooltipPopup side="top">在本对话暂时屏蔽</TooltipPopup>
                      </Tooltip>
                    )}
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
                data-thread-rulebooks-toggle="true"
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
        <ThreadRulebooksPickerDialog
          environmentId={environmentId}
          resolvedItems={items}
          initialPinnedPackIds={data.pinnedPackIds}
          initialSuppressedPackIds={data.suppressedPackIds}
          saving={saving}
          saveError={saveError}
          onClose={() => setPickerRequestKey(null)}
          onSave={(overrides) => persistOverrides(overrides, { expandOnOverflow: true })}
        />
      ) : null}
    </div>
  );
}
