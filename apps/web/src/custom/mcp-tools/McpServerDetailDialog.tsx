/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom MCP server detail dialog */
import {
  AlertCircleIcon,
  CheckIcon,
  CopyIcon,
  LanguagesIcon,
  PencilIcon,
  PlugIcon,
  RefreshCwIcon,
  SearchIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Spinner } from "../../components/ui/spinner";
import { SkillMarkdownView } from "../skill-search/SkillMarkdownView";
import {
  saveMcpNote,
  syncMcpTools,
  type McpServerMetadataData,
  type NativeMcpServerData,
} from "./toolsApi";
import {
  useToolDescriptionTranslations,
  type TranslatableDescriptionItem,
} from "./useToolDescriptionTranslations";

const SEARCH_SHOW_THRESHOLD = 6;

export interface McpServerDetailTarget {
  readonly name: string;
  readonly transportType: "stdio" | "http";
  readonly summary: string;
  readonly sourceLabel?: string | undefined;
  readonly nativeReadOnly?: boolean | undefined;
  readonly readOnlyReason?: string | undefined;
}

export interface McpServerDetailDialogProps {
  readonly environmentId: string;
  readonly projectId: string | null;
  readonly driver?: string | null | undefined;
  readonly cwd?: string | null | undefined;
  readonly isLocalWorkbench: boolean;
  readonly server: McpServerDetailTarget;
  readonly metadata: McpServerMetadataData | undefined;
  readonly onMetadataUpdated: (update: {
    readonly servers: Readonly<Record<string, McpServerMetadataData>>;
    readonly nativeServers?: readonly NativeMcpServerData[] | undefined;
  }) => void;
  readonly onNoteSaved: (serverName: string, note: string) => void;
  readonly onClose: () => void;
}

function sourceStatusLabel(metadata: McpServerMetadataData | undefined): string {
  if (!metadata) return "未同步";
  if (metadata.source === "antigravity_cache") return "Antigravity 缓存";
  if (metadata.source === "probed") return "已探测";
  return "未同步";
}

export function McpServerDetailDialog({
  environmentId,
  projectId,
  driver = null,
  cwd = null,
  isLocalWorkbench,
  server,
  metadata,
  onMetadataUpdated,
  onNoteSaved,
  onClose,
}: McpServerDetailDialogProps) {
  const [filterQuery, setFilterQuery] = useState("");
  const [syncing, setSyncing] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [editingNote, setEditingNote] = useState(false);
  const [noteDraft, setNoteDraft] = useState("");
  const [savingNote, setSavingNote] = useState(false);
  const [copiedToolName, setCopiedToolName] = useState<string | null>(null);

  const copyTimerRef = useRef<number | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears the transient copy-feedback timer when the dialog unmounts
  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const tools = metadata?.tools ?? [];
  const currentNote = metadata?.note ?? "";

  const translatableItems: TranslatableDescriptionItem[] = [];
  for (const tool of tools.slice(0, 128)) {
    if (tool.description.trim().length > 0) {
      translatableItems.push({
        id: `mcp-tool:${server.name}:${tool.name}`,
        text: tool.description,
      });
    }
  }

  const descTranslations = useToolDescriptionTranslations({
    environmentId,
    enabled: isLocalWorkbench,
    items: translatableItems,
    defaultShowTranslated: false,
  });

  const normalizedFilter = filterQuery.trim().toLowerCase();
  const filteredTools =
    normalizedFilter.length === 0
      ? tools
      : tools.filter((tool) => {
          const itemId = `mcp-tool:${server.name}:${tool.name}`;
          const translated = descTranslations.resolveText(itemId, tool.description);
          return (
            tool.name.toLowerCase().includes(normalizedFilter) ||
            tool.description.toLowerCase().includes(normalizedFilter) ||
            translated.toLowerCase().includes(normalizedFilter)
          );
        });

  const handleSync = async () => {
    if (!isLocalWorkbench || syncing) return;
    setSyncing(true);
    setActionError(null);
    try {
      const res = await syncMcpTools({
        environmentId,
        projectId,
        ...(driver ? { driver } : {}),
        ...(cwd ? { cwd } : {}),
        serverNames: [server.name],
      });
      onMetadataUpdated({
        servers: res.servers,
        ...(res.nativeServers !== undefined ? { nativeServers: res.nativeServers } : {}),
      });
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "同步 MCP 工具定义失败");
    }
    setSyncing(false);
  };

  const handleSaveNote = async () => {
    if (!isLocalWorkbench || savingNote) return;
    setSavingNote(true);
    setActionError(null);
    try {
      const saved = await saveMcpNote({
        environmentId,
        name: server.name,
        note: noteDraft,
      });
      onNoteSaved(saved.name, saved.note);
      setEditingNote(false);
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "保存备注失败");
    }
    setSavingNote(false);
  };

  const handleCopyToolName = (toolName: string) => {
    try {
      void navigator.clipboard?.writeText(toolName)?.catch(() => undefined);
    } catch {
      // Ignore clipboard failures in restricted environments.
    }
    setCopiedToolName(toolName);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      copyTimerRef.current = null;
      setCopiedToolName(null);
    }, 1500);
  };

  if (typeof document === "undefined") return null;

  const isProbing = syncing || Boolean(metadata?.probing);

  return createPortal(
    <div
      data-mcp-server-detail-dialog="true"
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/55 p-4"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          event.stopPropagation();
          onClose();
        }
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          if (editingNote) {
            setEditingNote(false);
          } else {
            onClose();
          }
        }
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`MCP 详情：${server.name}`}
        className="flex max-h-[82vh] w-full max-w-2xl animate-step-in flex-col overflow-hidden rounded-xl border border-border bg-card text-card-foreground shadow-xl"
      >
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/30 px-4 py-2.5">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <PlugIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            <h2 className="truncate text-sm font-semibold text-foreground">{server.name}</h2>
            {server.nativeReadOnly ? (
              <>
                <Badge
                  variant="outline"
                  size="sm"
                  data-mcp-detail-native="true"
                  className="shrink-0"
                >
                  原生
                </Badge>
                <Badge
                  variant="outline"
                  size="sm"
                  data-mcp-detail-readonly="true"
                  className="shrink-0"
                >
                  只读
                </Badge>
              </>
            ) : null}
            <Badge
              variant="outline"
              size="sm"
              data-mcp-detail-transport="true"
              className="shrink-0"
            >
              <span className="font-mono">{server.transportType}</span>
            </Badge>
            <Badge
              variant="outline"
              size="sm"
              data-mcp-detail-tool-count="true"
              className="shrink-0"
            >
              <span className="tabular-nums">{`${String(tools.length)} 个工具`}</span>
            </Badge>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {isLocalWorkbench && descTranslations.hasTranslatableItems ? (
              <Button
                type="button"
                size="xs"
                variant={descTranslations.showTranslated ? "secondary" : "outline"}
                disabled={descTranslations.translating}
                data-mcp-detail-translate-btn="true"
                onClick={() => descTranslations.setShowTranslated((current) => !current)}
              >
                {descTranslations.translating ? (
                  <Spinner className="size-3" />
                ) : (
                  <LanguagesIcon className="size-3.5" aria-hidden />
                )}
                {descTranslations.translating
                  ? "翻译中…"
                  : descTranslations.showTranslated
                    ? "查看原文"
                    : "译为中文"}
              </Button>
            ) : null}
            {isLocalWorkbench ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={isProbing}
                data-mcp-detail-sync-btn="true"
                onClick={() => void handleSync()}
              >
                {isProbing ? (
                  <Spinner className="size-3" />
                ) : (
                  <RefreshCwIcon className="size-3.5" aria-hidden />
                )}
                {isProbing ? "同步中…" : "同步工具定义"}
              </Button>
            ) : null}
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              aria-label="关闭 MCP 详情"
              onClick={onClose}
            >
              <XIcon className="size-4" />
            </Button>
          </div>
        </div>

        {actionError ? (
          <div
            role="alert"
            className="flex items-center gap-2 border-b border-border bg-destructive/10 px-4 py-2 text-xs text-destructive"
          >
            <AlertCircleIcon className="size-3.5 shrink-0" />
            <span className="min-w-0 flex-1 break-words">{actionError}</span>
          </div>
        ) : null}

        <div className="min-h-40 flex-1 overflow-y-auto p-4">
          <div className="space-y-4">
            <div className="space-y-2 border-b border-border pb-3 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="min-w-0 break-all font-mono text-muted-foreground">
                  {server.summary || (server.transportType === "http" ? "HTTP MCP" : "stdio MCP")}
                </span>
                {server.sourceLabel ? (
                  <span className="shrink-0 text-2xs text-muted-foreground">
                    {server.sourceLabel}
                  </span>
                ) : null}
              </div>

              {server.nativeReadOnly && server.readOnlyReason ? (
                <p className="text-2xs text-muted-foreground">{server.readOnlyReason}</p>
              ) : null}

              {editingNote ? (
                <div className="flex items-center gap-1.5 pt-0.5">
                  <Input
                    size="sm"
                    autoFocus
                    aria-label={`${server.name} 用途备注`}
                    value={noteDraft}
                    disabled={savingNote}
                    placeholder="输入简短用途备注…"
                    onChange={(event) => setNoteDraft(event.currentTarget.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                        event.preventDefault();
                        event.stopPropagation();
                        void handleSaveNote();
                      } else if (event.key === "Escape") {
                        event.preventDefault();
                        event.stopPropagation();
                        setEditingNote(false);
                      }
                    }}
                    className="min-w-0 flex-1"
                  />
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost"
                    disabled={savingNote}
                    aria-label="保存备注"
                    data-mcp-detail-save-note="true"
                    onClick={() => void handleSaveNote()}
                  >
                    {savingNote ? (
                      <Spinner className="size-3" />
                    ) : (
                      <CheckIcon className="size-3.5" />
                    )}
                  </Button>
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost"
                    disabled={savingNote}
                    aria-label="取消编辑备注"
                    onClick={() => setEditingNote(false)}
                  >
                    <XIcon className="size-3.5" />
                  </Button>
                </div>
              ) : (
                <div className="flex items-center justify-between gap-2 pt-0.5">
                  <span
                    data-mcp-detail-note="true"
                    className={
                      currentNote
                        ? "min-w-0 flex-1 break-words text-foreground"
                        : "min-w-0 flex-1 text-muted-foreground"
                    }
                  >
                    {currentNote || "暂无用途备注"}
                  </span>
                  {isLocalWorkbench ? (
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      data-mcp-detail-edit-note="true"
                      onClick={() => {
                        setNoteDraft(currentNote);
                        setEditingNote(true);
                      }}
                    >
                      <PencilIcon className="size-3" aria-hidden />
                      {currentNote ? "编辑备注" : "添加备注"}
                    </Button>
                  ) : null}
                </div>
              )}
            </div>

            {metadata?.instructions ? (
              <section
                data-mcp-detail-instructions="true"
                className="space-y-1.5 rounded-lg border border-border/80 bg-muted/20 p-3"
              >
                <h3 className="text-2xs font-medium text-muted-foreground">服务说明</h3>
                <SkillMarkdownView markdown={metadata.instructions} />
              </section>
            ) : null}

            <section className="space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-xs font-medium text-muted-foreground">
                  {normalizedFilter
                    ? `工具列表（${String(filteredTools.length)} / ${String(tools.length)}）`
                    : `工具列表（${String(tools.length)}）`}
                </h3>
                {tools.length >= SEARCH_SHOW_THRESHOLD ? (
                  <div className="flex w-56 max-w-full items-center gap-1.5">
                    <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                    <Input
                      size="sm"
                      aria-label="筛选 MCP 工具"
                      data-mcp-detail-search="true"
                      value={filterQuery}
                      placeholder="筛选工具名或描述…"
                      onChange={(event) => setFilterQuery(event.currentTarget.value)}
                      className="min-w-0 flex-1"
                    />
                    {filterQuery.length > 0 ? (
                      <Button
                        type="button"
                        size="icon-xs"
                        variant="ghost"
                        aria-label="清空工具筛选"
                        onClick={() => setFilterQuery("")}
                      >
                        <XIcon className="size-3" />
                      </Button>
                    ) : null}
                  </div>
                ) : null}
              </div>

              {tools.length === 0 ? (
                isProbing ? (
                  <div className="flex items-center justify-center gap-2 py-8 text-xs text-muted-foreground">
                    <Spinner className="size-4" />
                    <span>正在同步工具定义…</span>
                  </div>
                ) : metadata?.lastError ? (
                  <div
                    role="alert"
                    data-mcp-detail-probe-error="true"
                    className="flex items-center justify-between gap-3 rounded-lg border border-border bg-muted/30 px-3 py-2.5 text-xs text-muted-foreground"
                  >
                    <span className="flex min-w-0 items-center gap-1.5">
                      <AlertCircleIcon className="size-3.5 shrink-0 text-muted-foreground" />
                      <span className="break-words">{metadata.lastError}</span>
                    </span>
                    {isLocalWorkbench ? (
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        disabled={isProbing}
                        onClick={() => void handleSync()}
                      >
                        重新同步
                      </Button>
                    ) : null}
                  </div>
                ) : !isLocalWorkbench ? (
                  <p className="py-6 text-center text-xs text-muted-foreground">
                    远程环境暂不支持读取本地 MCP 工具定义。
                  </p>
                ) : (
                  <div className="flex flex-col items-center justify-center gap-2 py-6 text-center text-xs text-muted-foreground">
                    <span>暂未获取到工具定义。</span>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={isProbing}
                      onClick={() => void handleSync()}
                    >
                      <RefreshCwIcon className="size-3" aria-hidden />
                      同步工具定义
                    </Button>
                  </div>
                )
              ) : filteredTools.length === 0 ? (
                <p
                  data-mcp-detail-filter-empty="true"
                  className="py-6 text-center text-xs text-muted-foreground"
                >
                  无匹配工具
                </p>
              ) : (
                <ul
                  data-mcp-detail-tool-list="true"
                  className="divide-y divide-border rounded-lg border border-border"
                >
                  {filteredTools.map((tool) => {
                    const itemId = `mcp-tool:${server.name}:${tool.name}`;
                    const description = tool.description
                      ? descTranslations.resolveText(itemId, tool.description)
                      : "";
                    const copied = copiedToolName === tool.name;
                    return (
                      <li
                        key={tool.name}
                        data-mcp-detail-tool={tool.name}
                        className="px-3 py-2 transition-colors hover:bg-muted/25"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <code className="min-w-0 break-all font-mono text-xs font-medium text-foreground">
                            {tool.name}
                          </code>
                          <Button
                            type="button"
                            size="icon-xs"
                            variant="ghost"
                            aria-label={`复制 ${tool.name}`}
                            data-mcp-detail-copy-tool={tool.name}
                            onClick={() => handleCopyToolName(tool.name)}
                            className="shrink-0"
                          >
                            {copied ? (
                              <CheckIcon className="size-3.5 text-primary" aria-hidden />
                            ) : (
                              <CopyIcon className="size-3 text-muted-foreground" aria-hidden />
                            )}
                          </Button>
                        </div>
                        {description ? (
                          <p className="mt-0.5 whitespace-pre-wrap break-words text-xs leading-5 text-muted-foreground">
                            {description}
                          </p>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>
          </div>
        </div>

        <div className="flex items-center justify-between gap-2 border-t border-border px-4 py-2">
          <span className="min-w-0 truncate text-2xs text-muted-foreground">
            {`来源：${sourceStatusLabel(metadata)}`}
          </span>
          <Button type="button" size="xs" variant="ghost" onClick={onClose}>
            关闭
          </Button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
