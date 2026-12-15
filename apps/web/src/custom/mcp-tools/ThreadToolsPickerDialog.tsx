/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom thread tools (MCP + Skill) picker dialog with vector hybrid search */
import {
  AlertCircleIcon,
  CheckIcon,
  FileTextIcon,
  LanguagesIcon,
  PencilIcon,
  PlugIcon,
  RefreshCwIcon,
  SearchIcon,
  XIcon,
  ZapIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { CheckboxMark } from "../../components/ui/checkbox";
import { Input } from "../../components/ui/input";
import { Spinner } from "../../components/ui/spinner";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../components/ui/tooltip";
import { LocalSkillDetailDialog, type LocalSkillDetailTarget } from "./LocalSkillDetailDialog";
import { McpServerDetailDialog, type McpServerDetailTarget } from "./McpServerDetailDialog";
import {
  NATIVE_MCP_READONLY_REASON,
  searchToolsLocalLexical,
  type EffectiveSkillRow,
  type EffectiveThreadMcpRow,
  type LocalToolSearchCandidate,
} from "./mcpOverrides";
import {
  saveMcpNote,
  searchWorkbenchTools,
  syncMcpTools,
  type McpServerMetadataData,
  type NativeMcpServerData,
  type ToolSearchCandidatePayload,
  type ToolSearchResultItemData,
} from "./toolsApi";
import {
  useToolDescriptionTranslations,
  type TranslatableDescriptionItem,
} from "./useToolDescriptionTranslations";

const SEARCH_DEBOUNCE_MS = 250;

type KindFilter = "all" | "mcp" | "skill" | "builtin";

export interface ThreadToolsPickerSavePayload {
  readonly selectedMcpNames: ReadonlySet<string>;
  readonly selectedSkillNames: ReadonlySet<string>;
}

interface ThreadToolsPickerDialogProps {
  readonly environmentId: string;
  readonly projectId: string | null;
  readonly cwd: string | null;
  readonly driver?: string | null | undefined;
  readonly providerInstanceId: string | null;
  readonly isLocalWorkbench: boolean;
  readonly skillsScanning: boolean;
  readonly mcpRows: ReadonlyArray<EffectiveThreadMcpRow>;
  readonly skillRows: ReadonlyArray<EffectiveSkillRow>;
  readonly mcpMetadata: Readonly<Record<string, McpServerMetadataData>>;
  readonly initialSelectedMcpNames: ReadonlySet<string>;
  readonly initialSelectedSkillNames: ReadonlySet<string>;
  readonly saving: boolean;
  readonly saveError: string | null;
  readonly onMetadataUpdated: (update: {
    readonly servers: Readonly<Record<string, McpServerMetadataData>>;
    readonly nativeServers?: readonly NativeMcpServerData[] | undefined;
  }) => void;
  readonly onNoteSaved: (serverName: string, note: string) => void;
  readonly onClose: () => void;
  readonly onSave: (payload: ThreadToolsPickerSavePayload) => Promise<void>;
}

function mcpRowSummary(
  row: EffectiveThreadMcpRow,
  meta: McpServerMetadataData | undefined,
): string {
  if (meta?.note) return meta.note;
  if (meta && meta.tools.length > 0) {
    const first = meta.tools[0]!;
    if (first.description) return `${first.name} · ${first.description}`;
    return meta.tools
      .slice(0, 3)
      .map((t) => t.name)
      .join("、");
  }
  return row.transportType === "http" ? "HTTP MCP" : "stdio MCP";
}

function mcpTooltipBody(
  row: EffectiveThreadMcpRow,
  meta: McpServerMetadataData | undefined,
): string {
  const parts: string[] = [];
  if (row.readOnlyReason) parts.push(row.readOnlyReason);
  if (meta?.note) parts.push(`备注：${meta.note}`);
  if (meta && meta.tools.length > 0) {
    const preview = meta.tools
      .slice(0, 6)
      .map((t) => (t.description ? `${t.name}：${t.description.slice(0, 60)}` : t.name))
      .join("\n");
    const extra = meta.tools.length > 6 ? `\n… 共 ${String(meta.tools.length)} 个工具` : "";
    parts.push(`${preview}${extra}`);
  } else {
    parts.push(row.summary);
  }
  return parts.join("\n");
}

function matchKindBadge(hit: ToolSearchResultItemData): string {
  switch (hit.matchKind) {
    case "exact":
      return "精确";
    case "hybrid":
      return hit.similarity !== null ? `相关 ${String(Math.round(hit.similarity * 100))}%` : "混合";
    case "semantic":
      return hit.similarity !== null ? `语义 ${String(Math.round(hit.similarity * 100))}%` : "语义";
    default:
      return "匹配";
  }
}

export function ThreadToolsPickerDialog({
  environmentId,
  projectId,
  cwd,
  driver = null,
  providerInstanceId,
  isLocalWorkbench,
  skillsScanning,
  mcpRows,
  skillRows,
  mcpMetadata,
  initialSelectedMcpNames,
  initialSelectedSkillNames,
  saving,
  saveError,
  onMetadataUpdated,
  onNoteSaved,
  onClose,
  onSave,
}: ThreadToolsPickerDialogProps) {
  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [kindFilter, setKindFilter] = useState<KindFilter>("all");
  const [searchNonce, setSearchNonce] = useState(0);
  const [syncingMcp, setSyncingMcp] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [editingNoteServer, setEditingNoteServer] = useState<string | null>(null);
  const [noteDraft, setNoteDraft] = useState("");
  const [savingNote, setSavingNote] = useState(false);
  const [detailSkill, setDetailSkill] = useState<LocalSkillDetailTarget | null>(null);
  const [detailMcp, setDetailMcp] = useState<McpServerDetailTarget | null>(null);

  const [selectedMcpNames, setSelectedMcpNames] = useState<ReadonlySet<string>>(
    () => new Set(initialSelectedMcpNames),
  );
  const [selectedSkillNames, setSelectedSkillNames] = useState<ReadonlySet<string>>(
    () => new Set(initialSelectedSkillNames),
  );

  const [searchState, setSearchState] = useState<{
    readonly key: string;
    readonly items: readonly ToolSearchResultItemData[] | null;
    readonly mode: "hybrid" | "lexical";
    readonly degraded: boolean;
  } | null>(null);

  const debounceTimerRef = useRef<number | null>(null);

  const translatableItems: TranslatableDescriptionItem[] = [];
  for (const row of skillRows) {
    if (row.description) {
      translatableItems.push({ id: `skill:${row.name}`, text: row.description });
    }
  }
  for (const row of mcpRows) {
    const meta = mcpMetadata[row.name];
    const summary = mcpRowSummary(row, meta);
    if (summary && !meta?.note) {
      translatableItems.push({ id: `mcp:${row.name}`, text: summary });
    }
  }
  const descTranslations = useToolDescriptionTranslations({
    environmentId,
    enabled: isLocalWorkbench,
    items: translatableItems,
  });

  const userSkillRows = skillRows.filter((row) => !row.builtIn);
  const builtInSkillRows = skillRows.filter((row) => row.builtIn);

  const filterTabs: Array<{ readonly id: KindFilter; readonly label: string }> = [
    { id: "all", label: "全部" },
  ];
  if (mcpRows.length > 0) filterTabs.push({ id: "mcp", label: "MCP" });
  if (userSkillRows.length > 0) filterTabs.push({ id: "skill", label: "Skill" });
  if (builtInSkillRows.length > 0) filterTabs.push({ id: "builtin", label: "内置" });
  const effectiveFilter: KindFilter = filterTabs.some((tab) => tab.id === kindFilter)
    ? kindFilter
    : "all";

  const apiKindFilter: "all" | "mcp" | "skill" =
    effectiveFilter === "all" ? "all" : effectiveFilter === "mcp" ? "mcp" : "skill";
  const visibleMcpGroup = effectiveFilter === "all" || effectiveFilter === "mcp" ? mcpRows : [];
  const visibleSkillGroup =
    effectiveFilter === "all" || effectiveFilter === "skill" ? userSkillRows : [];
  const visibleBuiltInSkillGroup =
    effectiveFilter === "all" || effectiveFilter === "builtin" ? builtInSkillRows : [];
  const scopedSkillRows =
    effectiveFilter === "all"
      ? skillRows
      : effectiveFilter === "skill"
        ? userSkillRows
        : effectiveFilter === "builtin"
          ? builtInSkillRows
          : [];

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- debounces non-empty tool search queries by 250ms to match knowledge page search without pre-filter list jumping
  useEffect(() => {
    const trimmed = query.trim();
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    if (trimmed.length === 0) {
      return;
    }
    if (trimmed === debouncedQuery) return;
    debounceTimerRef.current = window.setTimeout(() => {
      debounceTimerRef.current = null;
      setDebouncedQuery(trimmed);
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
    };
  }, [query, debouncedQuery]);

  const catalogSignature = [
    ...visibleMcpGroup.map((row) => {
      const meta = mcpMetadata[row.name];
      return `m:${row.name}:${meta?.note ?? ""}:${String(meta?.tools.length ?? 0)}:${meta?.updatedAt ?? ""}`;
    }),
    ...scopedSkillRows.map((row) => `s:${row.name}:${row.description.length}`),
  ].join("|");

  const activeQuery = debouncedQuery.trim();
  const isSearchActive = activeQuery.length > 0;
  const remoteCandidatesPayload =
    isLocalWorkbench && isSearchActive
      ? JSON.stringify([
          ...visibleMcpGroup.map((row): ToolSearchCandidatePayload => ({
            id: `mcp:${row.name}`,
            kind: "mcp",
            name: row.name,
            transportType: row.transportType,
          })),
          ...scopedSkillRows.map((row): ToolSearchCandidatePayload => ({
            id: `skill:${row.name}`,
            kind: "skill",
            name: row.name,
            ...(row.displayName !== row.name ? { displayName: row.displayName } : {}),
            ...(row.description ? { description: row.description } : {}),
            ...(row.shortDescription ? { shortDescription: row.shortDescription } : {}),
            sourceLabel: row.builtIn ? "内置" : row.sourceLabel,
          })),
        ])
      : "";

  const searchRequestKey = isSearchActive
    ? `${environmentId}\0${projectId ?? ""}\0${cwd ?? ""}\0${providerInstanceId ?? ""}\0${effectiveFilter}\0${activeQuery}\0${catalogSignature}\0${remoteCandidatesPayload}\0${String(searchNonce)}`
    : "";

  const currentRemoteState =
    isLocalWorkbench && Boolean(searchRequestKey) && searchState?.key === searchRequestKey
      ? searchState
      : null;
  const searchLoading =
    isLocalWorkbench && Boolean(searchRequestKey) && currentRemoteState === null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- executes a single debounced backend vector+BM25 search on local workbench and degrades cleanly to client lexical search on failure
  useEffect(() => {
    if (!isLocalWorkbench || !searchRequestKey || !activeQuery || !remoteCandidatesPayload) return;

    let candidates: ToolSearchCandidatePayload[];
    try {
      candidates = JSON.parse(remoteCandidatesPayload) as ToolSearchCandidatePayload[];
    } catch {
      return;
    }

    const controller = new AbortController();
    void searchWorkbenchTools({
      environmentId,
      projectId,
      ...(driver ? { driver } : {}),
      ...(cwd ? { cwd } : {}),
      query: activeQuery,
      kindFilter: apiKindFilter,
      candidates,
      signal: controller.signal,
    })
      .then((res) => {
        if (controller.signal.aborted) return;
        setSearchState({
          key: searchRequestKey,
          items: Array.isArray(res?.items) ? res.items : null,
          mode: res?.mode === "hybrid" ? "hybrid" : "lexical",
          degraded: res?.degraded ?? !Array.isArray(res?.items),
        });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        if (error instanceof DOMException && error.name === "AbortError") return;
        setSearchState({
          key: searchRequestKey,
          items: null,
          mode: "lexical",
          degraded: true,
        });
      });

    return () => {
      controller.abort();
    };
  }, [
    isLocalWorkbench,
    searchRequestKey,
    activeQuery,
    remoteCandidatesPayload,
    environmentId,
    projectId,
    driver,
    cwd,
    apiKindFilter,
  ]);

  const triggerImmediateSearch = () => {
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    const trimmed = query.trim();
    if (trimmed === debouncedQuery) {
      if (trimmed.length > 0) setSearchNonce((n) => n + 1);
    } else {
      setDebouncedQuery(trimmed);
    }
  };

  const toggleMcp = (row: EffectiveThreadMcpRow) => {
    if (saving || row.nativeReadOnly) return;
    setSelectedMcpNames((prev) => {
      const next = new Set(prev);
      if (next.has(row.name)) next.delete(row.name);
      else next.add(row.name);
      return next;
    });
  };

  const toggleSkill = (row: EffectiveSkillRow) => {
    if (saving || row.pluginManaged || row.readOnly) return;
    setSelectedSkillNames((prev) => {
      const next = new Set(prev);
      const existing = [...next].find((entry) => entry.toLowerCase() === row.name.toLowerCase());
      if (existing !== undefined) {
        next.delete(existing);
      } else {
        next.add(row.name);
      }
      return next;
    });
  };

  const isSkillChecked = (name: string): boolean => {
    const lower = name.toLowerCase();
    for (const selected of selectedSkillNames) {
      if (selected.toLowerCase() === lower) return true;
    }
    return false;
  };

  const handleSyncMcp = async () => {
    if (!isLocalWorkbench || syncingMcp) return;
    setSyncingMcp(true);
    setSyncError(null);
    try {
      const res = await syncMcpTools({
        environmentId,
        projectId,
        ...(driver ? { driver } : {}),
        ...(cwd ? { cwd } : {}),
      });
      onMetadataUpdated({
        servers: res.servers,
        ...(res.nativeServers !== undefined ? { nativeServers: res.nativeServers } : {}),
      });
      if (activeQuery.length > 0) {
        setSearchNonce((n) => n + 1);
      }
    } catch (error) {
      setSyncError(error instanceof Error ? error.message : "同步 MCP 工具定义失败");
    }
    setSyncingMcp(false);
  };

  const handleSaveNote = async (serverName: string) => {
    if (!isLocalWorkbench || savingNote) return;
    setSavingNote(true);
    setSyncError(null);
    try {
      const saved = await saveMcpNote({
        environmentId,
        name: serverName,
        note: noteDraft,
      });
      onNoteSaved(saved.name, saved.note);
      setEditingNoteServer(null);
      if (activeQuery.length > 0) {
        setSearchNonce((n) => n + 1);
      }
    } catch (error) {
      setSyncError(error instanceof Error ? error.message : "保存备注失败");
    }
    setSavingNote(false);
  };

  const useLocalFallback =
    isSearchActive &&
    (!isLocalWorkbench || (currentRemoteState !== null && currentRemoteState.items === null));

  const buildLocalSearchResults = (): readonly ToolSearchResultItemData[] => {
    const filtered: LocalToolSearchCandidate[] = [];
    for (const row of visibleMcpGroup) {
      const meta = mcpMetadata[row.name];
      const rawSummary = mcpRowSummary(row, meta);
      const translatedSummary = descTranslations.resolveText(`mcp:${row.name}`, rawSummary);
      filtered.push({
        id: `mcp:${row.name}`,
        kind: "mcp",
        name: row.name,
        description: rawSummary,
        extraText: [
          meta?.note ?? "",
          meta?.instructions ?? "",
          ...(translatedSummary && translatedSummary !== rawSummary ? [translatedSummary] : []),
          ...(meta?.tools.map((t) => `${t.name} ${t.description}`) ?? []),
        ].join(" "),
      });
    }
    for (const row of scopedSkillRows) {
      const translated = descTranslations.resolveText(`skill:${row.name}`, row.description);
      const sourceLabel = row.builtIn ? "内置" : row.sourceLabel;
      const extraParts = [
        sourceLabel,
        ...(row.shortDescription ? [row.shortDescription] : []),
        ...(translated && translated !== row.description ? [translated] : []),
      ];
      filtered.push({
        id: `skill:${row.name}`,
        kind: "skill",
        name: row.name,
        displayName: row.displayName,
        description: row.description,
        extraText: extraParts.join(" "),
      });
    }
    return searchToolsLocalLexical(filtered, activeQuery);
  };

  const searchResults: readonly ToolSearchResultItemData[] = useLocalFallback
    ? buildLocalSearchResults()
    : (currentRemoteState?.items ?? []);

  const mcpByName = new Map<string, EffectiveThreadMcpRow>(
    visibleMcpGroup.map((row) => [row.name, row]),
  );
  const skillByLowerName = new Map<string, EffectiveSkillRow>(
    scopedSkillRows.map((row) => [row.name.toLowerCase(), row]),
  );

  const renderedSearchEntries: Array<
    | {
        readonly kind: "mcp";
        readonly row: EffectiveThreadMcpRow;
        readonly hit: ToolSearchResultItemData;
      }
    | {
        readonly kind: "skill";
        readonly row: EffectiveSkillRow;
        readonly hit: ToolSearchResultItemData;
      }
  > = [];
  if (isSearchActive && !searchLoading) {
    const seenMcp = new Set<string>();
    const seenSkill = new Set<string>();
    for (const hit of searchResults) {
      if (hit.kind === "mcp") {
        const row = mcpByName.get(hit.name);
        if (row && !seenMcp.has(row.name)) {
          seenMcp.add(row.name);
          renderedSearchEntries.push({ kind: "mcp", row, hit });
        }
      } else {
        const lowerName = hit.name.toLowerCase();
        const row = skillByLowerName.get(lowerName);
        if (row && !seenSkill.has(lowerName)) {
          seenSkill.add(lowerName);
          renderedSearchEntries.push({ kind: "skill", row, hit });
        }
      }
    }
  }

  const toggleableBuiltInRows = visibleBuiltInSkillGroup.filter(
    (row) => !row.pluginManaged && !row.readOnly,
  );
  const anyBuiltInSelected = toggleableBuiltInRows.some((row) => isSkillChecked(row.name));
  const toggleAllBuiltInSkills = () => {
    if (saving || toggleableBuiltInRows.length === 0) return;
    const builtInLowerSet = new Set(toggleableBuiltInRows.map((row) => row.name.toLowerCase()));
    setSelectedSkillNames((prev) => {
      const next = new Set(prev);
      if (anyBuiltInSelected) {
        for (const entry of prev) {
          if (builtInLowerSet.has(entry.toLowerCase())) {
            next.delete(entry);
          }
        }
      } else {
        for (const row of toggleableBuiltInRows) {
          const already = [...next].some((entry) => entry.toLowerCase() === row.name.toLowerCase());
          if (!already) {
            next.add(row.name);
          }
        }
      }
      return next;
    });
  };

  const totalCandidates = mcpRows.length + skillRows.length;
  const toggleableMcpCount = mcpRows.filter((row) => !row.nativeReadOnly).length;
  const toggleableSkillCount = skillRows.filter(
    (row) => !row.pluginManaged && !row.readOnly,
  ).length;
  const hasToggleableTools = toggleableMcpCount > 0 || toggleableSkillCount > 0;
  const readOnlyEnabledMcpCount = mcpRows.filter(
    (row) => row.nativeReadOnly && row.threadEffectiveEnabled,
  ).length;
  const readOnlyEnabledSkillCount = skillRows.filter(
    (row) => (row.pluginManaged || row.readOnly) && row.threadEffectiveEnabled,
  ).length;
  const readOnlyEnabledCount = readOnlyEnabledMcpCount + readOnlyEnabledSkillCount;
  const totalSelected = selectedMcpNames.size + selectedSkillNames.size;
  const anyProbing = Object.values(mcpMetadata).some((meta) => meta.probing);

  const renderMcpRow = (row: EffectiveThreadMcpRow, searchHit?: ToolSearchResultItemData) => {
    const isReadOnly = row.nativeReadOnly;
    const checked = isReadOnly ? row.threadEffectiveEnabled : selectedMcpNames.has(row.name);
    const meta = mcpMetadata[row.name];
    const rawSummary = mcpRowSummary(row, meta);
    const translatedSummary = descTranslations.resolveText(`mcp:${row.name}`, rawSummary);
    const summaryText =
      searchHit?.snippet && searchHit.snippet !== rawSummary
        ? searchHit.snippet
        : translatedSummary;
    const isEditingNote = editingNoteServer === row.name;

    return (
      <div
        key={`mcp:${row.name}`}
        data-tools-picker-item={`mcp:${row.name}`}
        data-tools-picker-item-readonly={isReadOnly ? "true" : undefined}
      >
        <div className="group/picker-row flex items-center gap-1 rounded-md pr-1.5 transition-colors hover:bg-accent/50">
          <button
            type="button"
            role="checkbox"
            aria-checked={checked}
            data-tools-picker-checkbox={`mcp:${row.name}`}
            disabled={saving || isReadOnly}
            onClick={() => toggleMcp(row)}
            className="flex min-w-0 flex-1 items-center gap-2 py-1.5 pl-2.5 pr-1 text-left disabled:opacity-60"
          >
            <CheckboxMark checked={checked} />
            <PlugIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
            <span className="min-w-0 flex-1 truncate text-sm text-foreground">{row.name}</span>
            {row.nativeReadOnly ? (
              <Badge
                variant="outline"
                size="sm"
                data-tools-picker-mcp-native="true"
                className="shrink-0"
              >
                原生
              </Badge>
            ) : null}
            {searchHit ? (
              <Badge variant="outline" size="sm" className="shrink-0">
                <span className="tabular-nums">{matchKindBadge(searchHit)}</span>
              </Badge>
            ) : null}
            {summaryText ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <span className="max-w-44 shrink-0 truncate rounded bg-secondary/80 px-1.5 py-0.5 text-xs text-muted-foreground">
                      {summaryText}
                    </span>
                  }
                />
                <TooltipPopup side="top">
                  <span className="block whitespace-pre-wrap">{mcpTooltipBody(row, meta)}</span>
                </TooltipPopup>
              </Tooltip>
            ) : null}
          </button>
          {row.nativeReadOnly ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Badge
                    variant="outline"
                    size="sm"
                    data-tools-picker-mcp-readonly="true"
                    className="shrink-0 cursor-default"
                  >
                    只读
                  </Badge>
                }
              />
              <TooltipPopup side="top">
                {row.readOnlyReason ?? NATIVE_MCP_READONLY_REASON}
              </TooltipPopup>
            </Tooltip>
          ) : null}
          {isLocalWorkbench ? (
            <span className="inline-flex shrink-0 opacity-40 transition-opacity group-hover/picker-row:opacity-100 group-focus-within/picker-row:opacity-100 pointer-coarse:opacity-100 [@media(hover:none)]:opacity-100">
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost"
                      aria-label={`编辑 ${row.name} 备注`}
                      data-tools-picker-edit-note={row.name}
                      disabled={saving}
                      onClick={() => {
                        if (isEditingNote) {
                          setEditingNoteServer(null);
                        } else {
                          setEditingNoteServer(row.name);
                          setNoteDraft(meta?.note ?? "");
                        }
                      }}
                    >
                      <PencilIcon className="size-3 text-muted-foreground" aria-hidden />
                    </Button>
                  }
                />
                <TooltipPopup side="top">编辑用途备注</TooltipPopup>
              </Tooltip>
            </span>
          ) : null}
          <span className="inline-flex shrink-0 opacity-40 transition-opacity group-hover/picker-row:opacity-100 group-focus-within/picker-row:opacity-100 pointer-coarse:opacity-100 [@media(hover:none)]:opacity-100">
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost"
                    aria-label={`查看 ${row.name} 详情`}
                    data-tools-picker-mcp-detail={row.name}
                    disabled={saving}
                    onClick={() =>
                      setDetailMcp({
                        name: row.name,
                        transportType: row.transportType,
                        summary: row.summary,
                        sourceLabel: row.sourceLabel,
                        nativeReadOnly: row.nativeReadOnly,
                        readOnlyReason: row.readOnlyReason,
                      })
                    }
                  >
                    <FileTextIcon className="size-3 text-muted-foreground" aria-hidden />
                  </Button>
                }
              />
              <TooltipPopup side="top">查看工具清单与备注</TooltipPopup>
            </Tooltip>
          </span>
        </div>
        {isEditingNote ? (
          <div className="mx-2.5 mb-1.5 flex items-center gap-1.5 rounded-md border border-border bg-background/80 px-2 py-1.5">
            <Input
              size="sm"
              autoFocus
              aria-label={`${row.name} 用途备注`}
              value={noteDraft}
              disabled={savingNote}
              placeholder="输入简短用途说明，例如知乎站内搜索"
              onChange={(event) => setNoteDraft(event.currentTarget.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  event.stopPropagation();
                  void handleSaveNote(row.name);
                } else if (event.key === "Escape") {
                  event.preventDefault();
                  event.stopPropagation();
                  setEditingNoteServer(null);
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
              onClick={() => void handleSaveNote(row.name)}
            >
              {savingNote ? <Spinner className="size-3" /> : <CheckIcon className="size-3.5" />}
            </Button>
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              disabled={savingNote}
              aria-label="取消编辑备注"
              onClick={() => setEditingNoteServer(null)}
            >
              <XIcon className="size-3.5" />
            </Button>
          </div>
        ) : null}
      </div>
    );
  };

  const renderSkillRow = (row: EffectiveSkillRow, searchHit?: ToolSearchResultItemData) => {
    const isReadOnly = Boolean(row.pluginManaged || row.readOnly);
    const checked = isReadOnly ? row.threadEffectiveEnabled : isSkillChecked(row.name);
    const translatedDesc = descTranslations.resolveText(`skill:${row.name}`, row.description);
    const descText =
      searchHit?.snippet && searchHit.snippet !== row.description
        ? searchHit.snippet
        : translatedDesc;

    return (
      <div
        key={`skill:${row.name}`}
        data-tools-picker-item={`skill:${row.name}`}
        data-tools-picker-item-readonly={isReadOnly ? "true" : undefined}
      >
        <div className="group/picker-row flex items-center gap-1 rounded-md pr-1.5 transition-colors hover:bg-accent/50">
          <button
            type="button"
            role="checkbox"
            aria-checked={checked}
            data-tools-picker-checkbox={`skill:${row.name}`}
            disabled={saving || isReadOnly}
            onClick={() => toggleSkill(row)}
            className="flex min-w-0 flex-1 items-center gap-2 py-1.5 pl-2.5 pr-1 text-left disabled:opacity-60"
          >
            <CheckboxMark checked={checked} />
            <ZapIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
            <span className="min-w-0 flex-1 truncate text-sm text-foreground">
              {row.displayName}
            </span>
            {row.pluginManaged ? (
              <Badge variant="outline" size="sm" className="shrink-0">
                由插件管理
              </Badge>
            ) : null}
            {searchHit && row.builtIn ? (
              <Badge
                variant="outline"
                size="sm"
                data-tools-picker-skill-builtin="true"
                className="shrink-0"
              >
                内置
              </Badge>
            ) : null}
            {row.userInvocationOnly ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Badge
                      variant="outline"
                      size="sm"
                      data-tools-picker-skill-manual-only="true"
                      className="shrink-0"
                    >
                      仅手动
                    </Badge>
                  }
                />
                <TooltipPopup side="top">
                  不会自动注入模型上下文，仅在手动输入 / 或 $ 技能名时触发
                </TooltipPopup>
              </Tooltip>
            ) : null}
            {row.syncedAliasCollision ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Badge
                      variant="outline"
                      size="sm"
                      data-tools-picker-skill-alias-collision="true"
                      className="shrink-0"
                    >
                      含同名联动
                    </Badge>
                  }
                />
                <TooltipPopup side="top">
                  {`关闭同名 ${row.name} 会同时关闭 Claude 的 anthropic-skills:${row.name}`}
                </TooltipPopup>
              </Tooltip>
            ) : null}
            {searchHit ? (
              <Badge variant="outline" size="sm" className="shrink-0">
                <span className="tabular-nums">{matchKindBadge(searchHit)}</span>
              </Badge>
            ) : null}
            {descText ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <span className="max-w-44 shrink-0 truncate rounded bg-secondary/80 px-1.5 py-0.5 text-xs text-muted-foreground">
                      {descText}
                    </span>
                  }
                />
                <TooltipPopup side="top">
                  <span className="block font-medium">{row.name}</span>
                  <span className="block whitespace-pre-wrap text-muted-foreground">
                    {translatedDesc || descText}
                  </span>
                </TooltipPopup>
              </Tooltip>
            ) : null}
          </button>
          {row.readOnly && !row.pluginManaged ? (
            row.readOnlyReason ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Badge
                      variant="outline"
                      size="sm"
                      data-tools-picker-skill-readonly="true"
                      className="shrink-0 cursor-default"
                    >
                      只读
                    </Badge>
                  }
                />
                <TooltipPopup side="top">{row.readOnlyReason}</TooltipPopup>
              </Tooltip>
            ) : (
              <Badge
                variant="outline"
                size="sm"
                data-tools-picker-skill-readonly="true"
                className="shrink-0"
              >
                只读
              </Badge>
            )
          ) : null}
          <span className="inline-flex shrink-0 opacity-40 transition-opacity group-hover/picker-row:opacity-100 group-focus-within/picker-row:opacity-100 pointer-coarse:opacity-100 [@media(hover:none)]:opacity-100">
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost"
                    aria-label={`查看 ${row.displayName} 详情`}
                    data-tools-picker-skill-detail={row.name}
                    disabled={saving}
                    onClick={() =>
                      setDetailSkill({
                        name: row.name,
                        displayName: row.displayName,
                        path: row.path || undefined,
                        description: row.description,
                        sourceLabel: row.sourceLabel,
                      })
                    }
                  >
                    <FileTextIcon className="size-3 text-muted-foreground" aria-hidden />
                  </Button>
                }
              />
              <TooltipPopup side="top">查看详情与翻译</TooltipPopup>
            </Tooltip>
          </span>
        </div>
      </div>
    );
  };

  return createPortal(
    <div
      data-thread-tools-picker-dialog="true"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4"
      onMouseDown={(event) => {
        if (
          event.target === event.currentTarget &&
          !saving &&
          detailSkill === null &&
          detailMcp === null
        ) {
          onClose();
        }
      }}
      onKeyDown={(event) => {
        if (
          event.key === "Escape" &&
          !saving &&
          editingNoteServer === null &&
          detailSkill === null &&
          detailMcp === null
        ) {
          event.preventDefault();
          onClose();
        }
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="添加工具"
        className="flex max-h-[80vh] w-full max-w-lg animate-step-in flex-col overflow-hidden rounded-xl border border-border bg-card text-card-foreground shadow-xl"
      >
        <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-2.5">
          <h2 className="text-sm font-semibold">添加工具</h2>
          <div className="flex items-center gap-1">
            {isLocalWorkbench && descTranslations.hasTranslatableItems ? (
              <Button
                type="button"
                size="xs"
                variant={descTranslations.showTranslated ? "secondary" : "ghost"}
                disabled={saving}
                data-tools-picker-translate-toggle="true"
                aria-label={descTranslations.showTranslated ? "切换英文原描述" : "译为中文描述"}
                onClick={() => descTranslations.setShowTranslated((current) => !current)}
              >
                {descTranslations.translating ? (
                  <Spinner className="size-3" />
                ) : (
                  <LanguagesIcon className="size-3.5" aria-hidden />
                )}
                <span>{descTranslations.showTranslated ? "中文" : "原文"}</span>
              </Button>
            ) : null}
            {isLocalWorkbench && mcpRows.length > 0 ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost"
                      disabled={saving || syncingMcp}
                      aria-label="同步 MCP 工具定义"
                      data-tools-picker-sync-mcp="true"
                      onClick={() => void handleSyncMcp()}
                    >
                      {syncingMcp || anyProbing ? (
                        <Spinner className="size-3.5" />
                      ) : (
                        <RefreshCwIcon className="size-3.5" />
                      )}
                    </Button>
                  }
                />
                <TooltipPopup side="top">同步 MCP 工具定义</TooltipPopup>
              </Tooltip>
            ) : null}
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              disabled={saving}
              onClick={onClose}
              aria-label="关闭"
            >
              <XIcon className="size-4" />
            </Button>
          </div>
        </div>

        <div className="space-y-2 border-b border-border/70 px-4 py-2.5">
          <div className="flex items-center gap-2">
            {searchLoading ? (
              <Spinner className="size-3.5 shrink-0" />
            ) : (
              <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
            )}
            <div className="min-w-0 flex-1">
              <Input
                size="sm"
                autoFocus
                aria-label={skillRows.length > 0 ? "搜索 MCP 或 Skill" : "搜索 MCP"}
                value={query}
                disabled={saving}
                onChange={(event) => {
                  const next = event.currentTarget.value;
                  setQuery(next);
                  if (next.trim().length === 0) {
                    setDebouncedQuery("");
                  }
                }}
                onKeyDown={(event) => {
                  if (
                    event.key === "Enter" &&
                    !event.metaKey &&
                    !event.ctrlKey &&
                    !event.nativeEvent.isComposing
                  ) {
                    event.preventDefault();
                    event.stopPropagation();
                    triggerImmediateSearch();
                  }
                }}
                placeholder={
                  skillRows.length > 0
                    ? "搜索工具名称、功能或使用场景…"
                    : "搜索 MCP 名称、功能或使用场景…"
                }
              />
            </div>
            {query.length > 0 ? (
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-label="清空搜索"
                onClick={() => {
                  setQuery("");
                  setDebouncedQuery("");
                }}
              >
                <XIcon className="size-3.5" />
              </Button>
            ) : null}
          </div>

          {filterTabs.length > 2 ? (
            <div className="flex items-center gap-1" role="tablist" aria-label="工具类型筛选">
              {filterTabs.map((tab) => {
                const active = effectiveFilter === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    data-tools-picker-filter={tab.id}
                    onClick={() => setKindFilter(tab.id)}
                    className={
                      active
                        ? "rounded-md bg-secondary px-2 py-0.5 text-xs font-medium text-foreground"
                        : "rounded-md px-2 py-0.5 text-xs text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground"
                    }
                  >
                    {tab.label}
                  </button>
                );
              })}
            </div>
          ) : null}

          {syncError ? (
            <div
              role="alert"
              className="flex items-center gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive"
            >
              <AlertCircleIcon className="size-3.5 shrink-0" />
              <span className="min-w-0 flex-1 truncate">{syncError}</span>
            </div>
          ) : null}
        </div>

        <div className="min-h-48 flex-1 overflow-y-auto px-2 py-2">
          {isSearchActive ? (
            searchLoading ? (
              <div className="flex items-center justify-center py-10">
                <Spinner className="size-4" />
              </div>
            ) : renderedSearchEntries.length === 0 ? (
              <div
                data-tools-picker-empty="true"
                className="py-10 text-center text-xs text-muted-foreground"
              >
                无匹配工具
              </div>
            ) : (
              <div className="space-y-0.5" data-tools-picker-search-results="true">
                {renderedSearchEntries.map((entry) =>
                  entry.kind === "mcp"
                    ? renderMcpRow(entry.row, entry.hit)
                    : renderSkillRow(entry.row, entry.hit),
                )}
              </div>
            )
          ) : totalCandidates === 0 ? (
            <div
              data-tools-picker-empty="true"
              className="flex items-center justify-center gap-2 py-10 text-xs text-muted-foreground"
            >
              {skillsScanning ? (
                <>
                  <Spinner className="size-3.5" />
                  <span>正在扫描工具…</span>
                </>
              ) : (
                <span>暂无可管理工具</span>
              )}
            </div>
          ) : visibleMcpGroup.length === 0 &&
            visibleSkillGroup.length === 0 &&
            visibleBuiltInSkillGroup.length === 0 ? (
            <div
              data-tools-picker-empty="true"
              className="py-10 text-center text-xs text-muted-foreground"
            >
              暂无该类型工具
            </div>
          ) : (
            <div className="space-y-2">
              {visibleMcpGroup.length > 0 ? (
                <div data-tools-picker-group="mcp">
                  <div className="flex items-center justify-between px-2.5 py-1 text-2xs font-medium text-muted-foreground select-none">
                    <span>MCP</span>
                    <span className="tabular-nums">{visibleMcpGroup.length}</span>
                  </div>
                  <div className="space-y-0.5">
                    {visibleMcpGroup.map((row) => renderMcpRow(row))}
                  </div>
                </div>
              ) : null}

              {visibleSkillGroup.length > 0 ? (
                <div data-tools-picker-group="skill">
                  <div className="flex items-center justify-between px-2.5 py-1 text-2xs font-medium text-muted-foreground select-none">
                    <span>Skill</span>
                    <span className="tabular-nums">{visibleSkillGroup.length}</span>
                  </div>
                  <div className="space-y-0.5">
                    {visibleSkillGroup.map((row) => renderSkillRow(row))}
                  </div>
                </div>
              ) : null}

              {visibleBuiltInSkillGroup.length > 0 ? (
                <div data-tools-picker-group="builtin">
                  <div className="flex items-center justify-between gap-2 px-2.5 py-1 text-2xs font-medium text-muted-foreground select-none">
                    <span>内置 Skill</span>
                    <div className="flex items-center gap-1.5">
                      {toggleableBuiltInRows.length > 0 ? (
                        <Button
                          type="button"
                          size="micro"
                          variant="ghost"
                          disabled={saving}
                          data-tools-picker-builtin-toggle-all={anyBuiltInSelected ? "off" : "on"}
                          aria-label={
                            anyBuiltInSelected ? "全部关闭内置 Skill" : "全部开启内置 Skill"
                          }
                          onClick={toggleAllBuiltInSkills}
                        >
                          {anyBuiltInSelected ? "全部关闭" : "全部开启"}
                        </Button>
                      ) : null}
                      <span className="tabular-nums">{visibleBuiltInSkillGroup.length}</span>
                    </div>
                  </div>
                  <div className="space-y-0.5">
                    {visibleBuiltInSkillGroup.map((row) => renderSkillRow(row))}
                  </div>
                </div>
              ) : null}
            </div>
          )}
        </div>

        {saveError ? (
          <div
            role="alert"
            className="mx-4 mb-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
          >
            {saveError}
          </div>
        ) : null}

        <div className="flex items-center justify-between gap-2 border-t border-border px-4 py-2.5">
          <span
            data-tools-picker-selected-count="true"
            className="text-xs tabular-nums text-muted-foreground"
          >
            {hasToggleableTools
              ? readOnlyEnabledCount > 0
                ? `已选 ${String(totalSelected)} 项 · ${String(readOnlyEnabledCount)} 项只读`
                : `已选 ${String(totalSelected)} 项`
              : readOnlyEnabledCount > 0
                ? `仅只读 · ${String(readOnlyEnabledCount)} 项生效`
                : "已选 0 项"}
          </span>
          <div className="flex items-center gap-2">
            <Button type="button" size="xs" variant="ghost" disabled={saving} onClick={onClose}>
              取消
            </Button>
            <Button
              type="button"
              size="xs"
              disabled={saving || !hasToggleableTools}
              data-tools-picker-save="true"
              onClick={() => void onSave({ selectedMcpNames, selectedSkillNames })}
            >
              {saving ? <Spinner className="size-3" /> : null}
              保存
            </Button>
          </div>
        </div>
      </div>
      {detailSkill ? (
        <LocalSkillDetailDialog
          environmentId={environmentId}
          isLocalWorkbench={isLocalWorkbench}
          skill={detailSkill}
          onClose={() => setDetailSkill(null)}
        />
      ) : null}
      {detailMcp ? (
        <McpServerDetailDialog
          key={detailMcp.name}
          environmentId={environmentId}
          projectId={projectId}
          driver={driver}
          cwd={cwd}
          isLocalWorkbench={isLocalWorkbench}
          server={detailMcp}
          metadata={mcpMetadata[detailMcp.name]}
          onMetadataUpdated={onMetadataUpdated}
          onNoteSaved={(serverName, note) => {
            onNoteSaved(serverName, note);
            if (activeQuery.length > 0) {
              setSearchNonce((n) => n + 1);
            }
          }}
          onClose={() => setDetailMcp(null)}
        />
      ) : null}
    </div>,
    document.body,
  );
}
