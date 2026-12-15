/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom MCP tool @ mention picker */
import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type {
  EnvironmentId,
  ProjectId,
  ServerSettings,
  ThreadId,
  ThreadToolOverrides,
} from "@t3tools/contracts";
import {
  AlertCircleIcon,
  CheckIcon,
  PlugIcon,
  RefreshCwIcon,
  SearchIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Spinner } from "../../components/ui/spinner";
import { useStableCallback } from "../../hooks/useStableCallback";
import { useQuietThreadProjection } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { deriveGlobalMcpRows, deriveThreadMcpRows } from "../mcp-tools/mcpOverrides";
import {
  fetchToolsMetadata,
  syncMcpTools,
  type McpServerMetadataData,
  type McpToolDefinitionData,
  type NativeMcpServerData,
} from "../mcp-tools/toolsApi";
import {
  useToolDescriptionTranslations,
  type TranslatableDescriptionItem,
} from "../mcp-tools/useToolDescriptionTranslations";
import { WorkbenchApiError } from "../workbench/api";
import { encodeMcpToolMentionItemId } from "./mentionItems";
import {
  MAX_WORKBENCH_MENTIONS_PER_DRAFT,
  type WorkbenchMentionChip,
} from "./workbenchMentionStore";

const RESERVED_MCP_NAMES: ReadonlySet<string> = new Set(["t3-code", "t3-code-direct"]);
const MAX_TRANSLATABLE_TOOLS = 128;

export interface McpToolMentionPickerProps {
  readonly environmentId: string;
  readonly projectId?: string | null | undefined;
  readonly threadId?: string | null | undefined;
  readonly driver?: string | null | undefined;
  readonly cwd?: string | null | undefined;
  readonly initialQuery?: string | undefined;
  readonly onSelect: (chips: readonly WorkbenchMentionChip[]) => void;
  readonly onClose: () => void;
}

interface PickerMcpServerEntry {
  readonly name: string;
  readonly nativeReadOnly: boolean;
  readonly sourceLabel?: string | undefined;
  readonly tools: readonly McpToolDefinitionData[];
  readonly probing: boolean;
}

interface PickerMcpToolItem {
  readonly key: string;
  readonly itemId: string;
  readonly serverName: string;
  readonly toolName: string;
  readonly description: string;
  readonly nativeReadOnly: boolean;
  readonly sourceLabel?: string | undefined;
}

function buildEnabledServerEntries(input: {
  readonly settings: ServerSettings | null;
  readonly projectId: string | null;
  readonly threadToolOverrides?: ThreadToolOverrides | undefined;
  readonly serversMap: Readonly<Record<string, McpServerMetadataData>>;
  readonly nativeServers: readonly NativeMcpServerData[];
  readonly probingMcpNames: readonly string[];
}): readonly PickerMcpServerEntry[] {
  const probingSet = new Set(input.probingMcpNames);
  if (input.settings !== null) {
    const managedRows = deriveGlobalMcpRows({
      settings: input.settings,
      projectId: input.projectId ? (input.projectId as ProjectId) : null,
      threadToolOverrides: input.threadToolOverrides,
    });
    const mergedRows = deriveThreadMcpRows({
      mcpRows: managedRows,
      nativeServers: input.nativeServers,
    });
    return mergedRows
      .filter((row) => row.threadEffectiveEnabled)
      .map((row) => {
        const meta = input.serversMap[row.name];
        return {
          name: row.name,
          nativeReadOnly: row.nativeReadOnly,
          sourceLabel: row.sourceLabel,
          tools: meta?.tools ?? [],
          probing: Boolean(meta?.probing) || probingSet.has(row.name),
        };
      });
  }

  const nativeByName = new Map<string, NativeMcpServerData>();
  for (const native of input.nativeServers) {
    const name = native.name.trim();
    if (!name || RESERVED_MCP_NAMES.has(name)) continue;
    nativeByName.set(name, native);
  }

  const allNames = new Set<string>();
  for (const rawName of Object.keys(input.serversMap)) {
    const name = rawName.trim();
    if (!name || RESERVED_MCP_NAMES.has(name)) continue;
    allNames.add(name);
  }
  for (const name of nativeByName.keys()) {
    allNames.add(name);
  }

  const managedEntries: PickerMcpServerEntry[] = [];
  const nativeEntries: PickerMcpServerEntry[] = [];
  for (const name of [...allNames].sort((left, right) => left.localeCompare(right))) {
    const native = nativeByName.get(name);
    const meta = input.serversMap[name];
    const isNative = native !== undefined && native.managedByT3 !== true;
    const entry: PickerMcpServerEntry = {
      name,
      nativeReadOnly: isNative,
      sourceLabel: isNative ? native.sourceLabel : undefined,
      tools: meta?.tools ?? [],
      probing: Boolean(meta?.probing) || probingSet.has(name),
    };
    if (isNative) {
      nativeEntries.push(entry);
    } else {
      managedEntries.push(entry);
    }
  }
  return [...managedEntries, ...nativeEntries];
}

export function McpToolMentionPicker({
  environmentId,
  projectId = null,
  threadId = null,
  driver = null,
  cwd = null,
  initialQuery,
  onSelect,
  onClose,
}: McpToolMentionPickerProps) {
  const settings = useAtomValue(
    serverEnvironment.settingsValueAtom(environmentId as EnvironmentId),
  );
  const detailRef = threadId
    ? scopeThreadRef(environmentId as EnvironmentId, threadId as ThreadId)
    : null;
  const threadToolOverrides = useQuietThreadProjection(detailRef)?.projection?.thread.toolOverrides;

  const [query, setQuery] = useState(initialQuery ?? "");
  const [selectedServer, setSelectedServer] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [serversMap, setServersMap] = useState<Readonly<Record<string, McpServerMetadataData>>>({});
  const [nativeServers, setNativeServers] = useState<readonly NativeMcpServerData[]>([]);
  const [probingMcpNames, setProbingMcpNames] = useState<readonly string[]>([]);
  const [pickedTools, setPickedTools] = useState<readonly PickerMcpToolItem[]>([]);

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const syncAbortRef = useRef<AbortController | null>(null);

  const handleClose = useStableCallback(() => {
    syncAbortRef.current?.abort();
    syncAbortRef.current = null;
    onClose();
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- captures Escape globally so the portaled picker closes even if focus has not entered the dialog
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      handleClose();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [handleClose]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- moves keyboard focus into the portaled search input on mount
  useEffect(() => {
    const focusTarget = (force: boolean) => {
      const target = searchInputRef.current ?? dialogRef.current;
      if (!target) return;
      if (!force && dialogRef.current?.contains(document.activeElement)) return;
      if (document.activeElement === target) return;
      target.focus({ preventScroll: true });
      if (target instanceof HTMLInputElement && target.value.length > 0) {
        target.setSelectionRange(target.value.length, target.value.length);
      }
    };
    focusTarget(true);
    const rafId = window.requestAnimationFrame(() => {
      focusTarget(false);
    });
    return () => {
      window.cancelAnimationFrame(rafId);
    };
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches cached + auto-probed MCP tool metadata from the local sidecar when the picker opens
  useEffect(() => {
    const controller = new AbortController();
    void fetchToolsMetadata({
      environmentId,
      projectId,
      ...(driver ? { driver } : {}),
      ...(cwd ? { cwd } : {}),
      autoProbe: true,
      signal: controller.signal,
    })
      .then((res) => {
        if (controller.signal.aborted) return;
        setServersMap(res.servers ?? {});
        setNativeServers(Array.isArray(res.nativeServers) ? res.nativeServers : []);
        setProbingMcpNames(Array.isArray(res.probingMcpNames) ? res.probingMcpNames : []);
        setError(null);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        setError(
          err instanceof WorkbenchApiError ? err.message : "加载 MCP 工具定义失败，请重试。",
        );
        setLoading(false);
      });
    return () => {
      controller.abort();
      syncAbortRef.current?.abort();
      syncAbortRef.current = null;
    };
  }, [environmentId, projectId, driver, cwd]);

  const enabledServers = buildEnabledServerEntries({
    settings,
    projectId,
    threadToolOverrides,
    serversMap,
    nativeServers,
    probingMcpNames,
  });
  const serversWithTools = enabledServers.filter((server) => server.tools.length > 0);
  const anyProbing = syncing || enabledServers.some((server) => server.probing);

  const allTools: PickerMcpToolItem[] = [];
  const toolByItemId = new Map<string, PickerMcpToolItem>();
  for (const server of serversWithTools) {
    for (const tool of server.tools) {
      const toolName = tool.name.trim();
      if (!toolName) continue;
      const itemId = encodeMcpToolMentionItemId(server.name, toolName);
      const item: PickerMcpToolItem = {
        key: `${server.name}\0${toolName}`,
        itemId,
        serverName: server.name,
        toolName,
        description: tool.description?.trim() ?? "",
        nativeReadOnly: server.nativeReadOnly,
        sourceLabel: server.sourceLabel,
      };
      allTools.push(item);
      toolByItemId.set(itemId, item);
    }
  }

  const translatableItems: TranslatableDescriptionItem[] = [];
  for (const tool of allTools.slice(0, MAX_TRANSLATABLE_TOOLS)) {
    if (tool.description.length > 0) {
      translatableItems.push({
        id: `mcp-tool:${tool.serverName}:${tool.toolName}`,
        text: tool.description,
      });
    }
  }

  const descTranslations = useToolDescriptionTranslations({
    environmentId,
    enabled: !loading && translatableItems.length > 0,
    items: translatableItems,
    defaultShowTranslated: true,
  });

  const effectiveServerFilter =
    selectedServer !== null && serversWithTools.some((server) => server.name === selectedServer)
      ? selectedServer
      : null;

  const queryTokens = query
    .trim()
    .toLocaleLowerCase()
    .split(/\s+/u)
    .filter((token) => token.length > 0);

  const filteredTools = allTools.filter((tool) => {
    if (effectiveServerFilter !== null && tool.serverName !== effectiveServerFilter) {
      return false;
    }
    if (queryTokens.length === 0) return true;
    const translated = tool.description
      ? descTranslations.resolveText(
          `mcp-tool:${tool.serverName}:${tool.toolName}`,
          tool.description,
        )
      : "";
    const haystack = [
      tool.serverName,
      tool.toolName,
      tool.description,
      translated,
      tool.sourceLabel ?? "",
    ]
      .join("\n")
      .toLocaleLowerCase();
    return queryTokens.every((token) => haystack.includes(token));
  });

  const handleSync = async () => {
    if (syncing) return;
    syncAbortRef.current?.abort();
    const controller = new AbortController();
    syncAbortRef.current = controller;
    setSyncing(true);
    setError(null);
    try {
      const res = await syncMcpTools({
        environmentId,
        projectId,
        ...(driver ? { driver } : {}),
        ...(cwd ? { cwd } : {}),
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      setServersMap(res.servers ?? {});
      if (Array.isArray(res.nativeServers)) {
        setNativeServers(res.nativeServers);
      }
      setProbingMcpNames(Array.isArray(res.probingMcpNames) ? res.probingMcpNames : []);
    } catch (err) {
      if (controller.signal.aborted) return;
      setError(err instanceof WorkbenchApiError ? err.message : "同步 MCP 工具定义失败，请重试。");
    }
    if (syncAbortRef.current === controller) {
      syncAbortRef.current = null;
      setSyncing(false);
    }
  };

  const pickedIdSet = new Set(pickedTools.map((tool) => tool.itemId));
  const limitReached = pickedTools.length >= MAX_WORKBENCH_MENTIONS_PER_DRAFT;

  const toggleTool = (tool: PickerMcpToolItem) => {
    setPickedTools((prev) => {
      if (prev.some((entry) => entry.itemId === tool.itemId)) {
        return prev.filter((entry) => entry.itemId !== tool.itemId);
      }
      if (prev.length >= MAX_WORKBENCH_MENTIONS_PER_DRAFT) {
        return prev;
      }
      return [...prev, tool];
    });
  };

  const handleConfirm = () => {
    if (pickedTools.length === 0) return;
    const chips: WorkbenchMentionChip[] = pickedTools.map((stored) => {
      const latest = toolByItemId.get(stored.itemId) ?? stored;
      const description = latest.description.trim();
      return {
        sourceId: "mcp-tool",
        itemId: latest.itemId,
        label: `${latest.serverName} · ${latest.toolName}`,
        ...(latest.sourceLabel ? { sublabel: latest.sourceLabel } : {}),
        inlineMcpTool: {
          serverName: latest.serverName,
          toolName: latest.toolName,
          ...(description ? { description } : {}),
          ...(latest.sourceLabel ? { sourceLabel: latest.sourceLabel } : {}),
        },
      };
    });
    onSelect(chips);
    handleClose();
  };

  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-label="选择 MCP 工具"
      data-mcp-tool-mention-picker="true"
      tabIndex={-1}
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          handleClose();
        }
      }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-background/70 p-4 backdrop-blur-xs"
    >
      <div className="flex max-h-[82vh] w-full max-w-2xl flex-col overflow-hidden rounded-xl border border-border bg-card shadow-xl">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-2.5">
          <div className="flex items-center gap-2">
            <PlugIcon className="size-4 shrink-0 text-primary" aria-hidden="true" />
            <span className="text-sm font-semibold text-foreground">MCP 工具</span>
          </div>
          <div className="flex items-center gap-1.5">
            {descTranslations.hasTranslatableItems ? (
              <div
                role="group"
                aria-label="描述语言"
                className="flex items-center rounded-md border border-border bg-muted/40 p-0.5 text-2xs"
              >
                <button
                  type="button"
                  aria-pressed={descTranslations.showTranslated}
                  data-mcp-picker-lang="zh"
                  onClick={() => descTranslations.setShowTranslated(true)}
                  className={`rounded px-1.5 py-0.5 transition-colors ${
                    descTranslations.showTranslated
                      ? "bg-background font-medium text-foreground shadow-xs"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  {descTranslations.translating && descTranslations.showTranslated
                    ? "翻译中…"
                    : "中文"}
                </button>
                <button
                  type="button"
                  aria-pressed={!descTranslations.showTranslated}
                  data-mcp-picker-lang="raw"
                  onClick={() => descTranslations.setShowTranslated(false)}
                  className={`rounded px-1.5 py-0.5 transition-colors ${
                    !descTranslations.showTranslated
                      ? "bg-background font-medium text-foreground shadow-xs"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  原文
                </button>
              </div>
            ) : null}
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={syncing || loading}
              data-mcp-picker-sync-btn="true"
              onClick={() => void handleSync()}
            >
              {syncing ? (
                <Spinner className="size-3" />
              ) : (
                <RefreshCwIcon className="size-3" aria-hidden="true" />
              )}
              {syncing ? "同步中…" : "同步工具定义"}
            </Button>
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              aria-label="关闭"
              onClick={handleClose}
            >
              <XIcon className="size-4" />
            </Button>
          </div>
        </div>

        <div className="space-y-2 border-b border-border px-4 py-2.5">
          <div className="flex items-center gap-1.5">
            <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            <Input
              ref={searchInputRef}
              size="sm"
              aria-label="搜索 MCP 工具"
              data-mcp-picker-search="true"
              value={query}
              placeholder="搜索服务器名、工具名或用途…"
              onChange={(event) => setQuery(event.currentTarget.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                }
              }}
              className="min-w-0 flex-1"
            />
            {query.length > 0 ? (
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-label="清空搜索"
                onClick={() => setQuery("")}
              >
                <XIcon className="size-3" />
              </Button>
            ) : null}
          </div>

          {serversWithTools.length > 0 ? (
            <div
              role="group"
              aria-label="按服务器筛选"
              className="flex items-center gap-1.5 overflow-x-auto pb-0.5"
            >
              <button
                type="button"
                aria-pressed={effectiveServerFilter === null}
                data-mcp-picker-server-pill="all"
                onClick={() => setSelectedServer(null)}
                className={`inline-flex shrink-0 items-center gap-1 rounded-full border px-2.5 py-0.5 text-2xs transition-colors ${
                  effectiveServerFilter === null
                    ? "border-primary/40 bg-primary/10 font-medium text-foreground"
                    : "border-border bg-background text-muted-foreground hover:text-foreground"
                }`}
              >
                <span>全部</span>
                <span className="tabular-nums opacity-75">{allTools.length}</span>
              </button>
              {serversWithTools.map((server) => {
                const active = effectiveServerFilter === server.name;
                return (
                  <button
                    key={server.name}
                    type="button"
                    aria-pressed={active}
                    data-mcp-picker-server-pill={server.name}
                    onClick={() => setSelectedServer(active ? null : server.name)}
                    className={`inline-flex shrink-0 items-center gap-1 rounded-full border px-2.5 py-0.5 text-2xs transition-colors ${
                      active
                        ? "border-primary/40 bg-primary/10 font-medium text-foreground"
                        : "border-border bg-background text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    <span>{server.name}</span>
                    {server.nativeReadOnly ? (
                      <span className="rounded bg-muted px-1 py-px text-3xs text-muted-foreground">
                        原生
                      </span>
                    ) : null}
                    <span className="tabular-nums opacity-75">{server.tools.length}</span>
                  </button>
                );
              })}
            </div>
          ) : null}
        </div>

        {error ? (
          <div
            role="alert"
            className="flex items-center gap-2 border-b border-border bg-destructive/10 px-4 py-2 text-xs text-destructive"
          >
            <AlertCircleIcon className="size-3.5 shrink-0" aria-hidden="true" />
            <span className="min-w-0 flex-1 break-words">{error}</span>
          </div>
        ) : null}

        {anyProbing && allTools.length > 0 ? (
          <div
            data-mcp-picker-probing="true"
            className="flex items-center gap-1.5 border-b border-border bg-muted/30 px-4 py-1.5 text-2xs text-muted-foreground"
          >
            <Spinner className="size-3" />
            <span>正在探测部分 MCP 工具定义…</span>
          </div>
        ) : null}

        <div className="min-h-56 flex-1 overflow-y-auto p-2">
          {loading ? (
            <div className="flex items-center justify-center gap-2 py-12 text-xs text-muted-foreground">
              <Spinner className="size-4" />
              <span>正在加载 MCP 工具…</span>
            </div>
          ) : allTools.length === 0 ? (
            anyProbing ? (
              <div
                data-mcp-picker-probing="true"
                className="flex items-center justify-center gap-2 py-12 text-xs text-muted-foreground"
              >
                <Spinner className="size-4" />
                <span>正在探测 MCP 工具定义…</span>
              </div>
            ) : (
              <div
                data-mcp-picker-empty="true"
                className="flex flex-col items-center justify-center gap-2.5 py-12 text-center text-xs text-muted-foreground"
              >
                <span>暂无可用 MCP 工具</span>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={syncing}
                  onClick={() => void handleSync()}
                >
                  <RefreshCwIcon className="size-3" aria-hidden="true" />
                  同步工具定义
                </Button>
              </div>
            )
          ) : filteredTools.length === 0 ? (
            <div
              data-mcp-picker-filter-empty="true"
              className="py-12 text-center text-xs text-muted-foreground"
            >
              无匹配工具
            </div>
          ) : (
            <div className="space-y-1">
              {filteredTools.map((tool) => {
                const checked = pickedIdSet.has(tool.itemId);
                const disabled = !checked && limitReached;
                const displayDescription = tool.description
                  ? descTranslations.resolveText(
                      `mcp-tool:${tool.serverName}:${tool.toolName}`,
                      tool.description,
                    )
                  : "";
                return (
                  <button
                    key={tool.key}
                    type="button"
                    aria-pressed={checked}
                    disabled={disabled}
                    data-mcp-picker-tool={`${tool.serverName}:${tool.toolName}`}
                    onClick={() => toggleTool(tool)}
                    className={`flex w-full items-start gap-2.5 rounded-lg px-3 py-2 text-left text-xs transition-colors ${
                      checked
                        ? "bg-accent text-accent-foreground"
                        : disabled
                          ? "cursor-not-allowed opacity-50"
                          : "hover:bg-accent/50"
                    }`}
                  >
                    <span
                      className={`mt-0.5 flex size-4 shrink-0 items-center justify-center rounded border ${
                        checked
                          ? "border-primary bg-primary text-primary-foreground"
                          : "border-border bg-background"
                      }`}
                    >
                      {checked ? <CheckIcon className="size-3" /> : null}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="break-all font-mono font-medium text-foreground">
                          {tool.toolName}
                        </span>
                        <Badge variant="outline" size="sm" className="shrink-0">
                          {tool.serverName}
                        </Badge>
                        {tool.nativeReadOnly ? (
                          <Badge variant="secondary" size="sm" className="shrink-0">
                            原生
                          </Badge>
                        ) : null}
                      </div>
                      {displayDescription ? (
                        <p className="mt-0.5 line-clamp-2 break-words text-2xs leading-relaxed text-muted-foreground">
                          {displayDescription}
                        </p>
                      ) : null}
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        <div className="flex items-center justify-between gap-2 border-t border-border px-4 py-2.5 text-xs">
          <div className="flex items-center gap-2 text-muted-foreground">
            <span className="tabular-nums">
              {`已选 ${String(pickedTools.length)} / ${String(MAX_WORKBENCH_MENTIONS_PER_DRAFT)} 项`}
            </span>
            {pickedTools.length > 0 ? (
              <button
                type="button"
                onClick={() => setPickedTools([])}
                className="text-2xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
              >
                清空
              </button>
            ) : null}
          </div>
          <div className="flex items-center gap-2">
            <Button type="button" size="xs" variant="ghost" onClick={handleClose}>
              取消
            </Button>
            <Button
              type="button"
              size="xs"
              disabled={pickedTools.length === 0}
              data-mcp-picker-confirm="true"
              onClick={handleConfirm}
            >
              确认引用
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
