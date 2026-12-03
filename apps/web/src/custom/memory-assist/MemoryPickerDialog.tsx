/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom workbench Hindsight memory picker */
import { BrainIcon, CheckIcon, LightbulbIcon, SearchIcon, WrenchIcon, XIcon } from "lucide-react";
import { useState } from "react";
import { createPortal } from "react-dom";

import ChatMarkdown from "../../components/ChatMarkdown";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Spinner } from "../../components/ui/spinner";
import {
  MemoryDetailDialog,
  detailFromDirective,
  detailFromMentalModel,
  detailFromRecallMemory,
  detailFromReflectAnswer,
  detailFromReflectMemory,
  type MemoryDetailRecord,
} from "./MemoryDetailDialog";
import { MemoryParamsForm } from "./MemoryParamsPanel";
import {
  HINDSIGHT_FACT_TYPE_LABELS,
  MIN_RECALL_TRIGGER_CHARS,
  formatMemoryTimestamp,
  parseMemoryText,
  resolveTemporalWindow,
  selectItemFromDirective,
  selectItemFromMentalModel,
  selectItemFromRecallMemory,
  selectItemFromReflectAnswer,
  selectItemFromReflectMemory,
  splitMemoryTags,
  type HindsightMatchMode,
  type SelectedMemoryItem,
  useDraftMemoryMatch,
  useDraftSelectedMemories,
  useMemoryAssistStore,
  useMemoryPrefs,
} from "./memoryAssistStore";
import { useElapsedSeconds } from "./useElapsedSeconds";

type RecallTypeFilter = "all" | "observation" | "world" | "experience";

type BasedOnFilter =
  | "all"
  | "observation"
  | "world"
  | "experience"
  | "mental_models"
  | "directives";

type ReflectViewTab = "answer" | "trace";

export interface MemoryPickerDialogProps {
  readonly draftKey: string;
  readonly environmentId: string;
  readonly projectCwd: string | null;
  readonly composerPrompt?: string;
  readonly onClose: () => void;
}

export function MemoryPickerDialog({
  draftKey,
  environmentId,
  projectCwd,
  composerPrompt = "",
  onClose,
}: MemoryPickerDialogProps) {
  const prefs = useMemoryPrefs();
  const draftMatch = useDraftMemoryMatch(draftKey);
  const selectedItems = useDraftSelectedMemories(draftKey);
  const setMode = useMemoryAssistStore((state) => state.setMode);
  const toggleItem = useMemoryAssistStore((state) => state.toggleItem);
  const selectAllItems = useMemoryAssistStore((state) => state.selectAllItems);
  const setItems = useMemoryAssistStore((state) => state.setItems);
  const triggerMatch = useMemoryAssistStore((state) => state.triggerMatch);
  const cancelMatch = useMemoryAssistStore((state) => state.cancelMatch);

  const trimmedComposerPrompt = composerPrompt.trim();
  const hasComposerPrompt =
    trimmedComposerPrompt.length >= MIN_RECALL_TRIGGER_CHARS &&
    !trimmedComposerPrompt.startsWith("/");

  const [query, setQuery] = useState(
    () => draftMatch.query || (hasComposerPrompt ? trimmedComposerPrompt : ""),
  );
  const [detailTarget, setDetailTarget] = useState<MemoryDetailRecord | null>(null);
  const [recallTypeFilter, setRecallTypeFilter] = useState<RecallTypeFilter>("all");
  const [recallFilterQuery, setRecallFilterQuery] = useState("");
  const [basedOnFilter, setBasedOnFilter] = useState<BasedOnFilter>("all");
  const [reflectTab, setReflectTab] = useState<ReflectViewTab>("answer");

  const running = draftMatch.status === "loading";
  const runError = draftMatch.status === "error" ? draftMatch.error : null;
  const elapsedSeconds = useElapsedSeconds(running ? draftMatch.startedAt : null);

  const recallResult = draftMatch.recallResult;
  const reflectResult = draftMatch.reflectResult;
  const selectedKeys = new Set(selectedItems.map((item) => item.key));

  const runQuery = async (overrideQuery?: string) => {
    const effectiveQuery = (overrideQuery ?? query).trim();
    if (!effectiveQuery) return;
    setRecallTypeFilter("all");
    setRecallFilterQuery("");
    setBasedOnFilter("all");
    setReflectTab("answer");
    await triggerMatch(draftKey, {
      environmentId,
      prompt: effectiveQuery,
      projectCwd,
      allowShortQuery: true,
    });
  };

  const allRecallSelectable = recallResult
    ? recallResult.results.map((raw) => ({
        raw,
        item: selectItemFromRecallMemory(raw),
        parsed: parseMemoryText(raw.text),
      }))
    : [];

  const recallCountByType = {
    observation: allRecallSelectable.filter((e) => e.raw.type === "observation").length,
    world: allRecallSelectable.filter((e) => e.raw.type === "world").length,
    experience: allRecallSelectable.filter((e) => e.raw.type === "experience").length,
  };
  const recallTypeTabs: Array<{ readonly id: RecallTypeFilter; readonly label: string }> = [
    ...(recallCountByType.observation > 0
      ? [{ id: "observation" as const, label: `观察 ${recallCountByType.observation}` }]
      : []),
    ...(recallCountByType.world > 0
      ? [{ id: "world" as const, label: `世界 ${recallCountByType.world}` }]
      : []),
    ...(recallCountByType.experience > 0
      ? [{ id: "experience" as const, label: `经历 ${recallCountByType.experience}` }]
      : []),
  ];

  const normalizedFilterNeedle = recallFilterQuery.trim().toLocaleLowerCase();
  const visibleRecallEntries = allRecallSelectable.filter((entry) => {
    if (recallTypeFilter !== "all" && entry.raw.type !== recallTypeFilter) return false;
    if (!normalizedFilterNeedle) return true;
    return (
      entry.parsed.body.toLocaleLowerCase().includes(normalizedFilterNeedle) ||
      entry.raw.entities.some((entity) =>
        entity.toLocaleLowerCase().includes(normalizedFilterNeedle),
      ) ||
      entry.raw.tags.some((tag) => tag.toLocaleLowerCase().includes(normalizedFilterNeedle))
    );
  });

  const reflectAnswerItem = reflectResult ? selectItemFromReflectAnswer(reflectResult) : null;
  const reflectMemoryEntries = reflectResult
    ? reflectResult.basedOn.memories.map((raw) => ({
        raw,
        item: selectItemFromReflectMemory(raw),
        parsed: parseMemoryText(raw.text),
      }))
    : [];
  const reflectModelEntries = reflectResult
    ? reflectResult.basedOn.mentalModels.map((raw) => ({
        raw,
        item: selectItemFromMentalModel(raw),
      }))
    : [];
  const reflectDirectiveEntries = reflectResult
    ? reflectResult.basedOn.directives.map((raw) => ({
        raw,
        item: selectItemFromDirective(raw),
      }))
    : [];

  const countByType = {
    observation: reflectMemoryEntries.filter((e) => e.raw.type === "observation").length,
    world: reflectMemoryEntries.filter((e) => e.raw.type === "world").length,
    experience: reflectMemoryEntries.filter((e) => e.raw.type === "experience").length,
    mental_models: reflectModelEntries.length,
    directives: reflectDirectiveEntries.length,
  };
  const basedOnTypeTabs: Array<{ readonly id: BasedOnFilter; readonly label: string }> = [
    ...(countByType.observation > 0
      ? [{ id: "observation" as const, label: `观察 ${countByType.observation}` }]
      : []),
    ...(countByType.world > 0
      ? [{ id: "world" as const, label: `世界 ${countByType.world}` }]
      : []),
    ...(countByType.experience > 0
      ? [{ id: "experience" as const, label: `经历 ${countByType.experience}` }]
      : []),
    ...(countByType.mental_models > 0
      ? [{ id: "mental_models" as const, label: `心智模型 ${countByType.mental_models}` }]
      : []),
    ...(countByType.directives > 0
      ? [{ id: "directives" as const, label: `指令 ${countByType.directives}` }]
      : []),
  ];

  interface BasedOnDisplayEntry {
    readonly key: string;
    readonly item: SelectedMemoryItem;
    readonly detail: MemoryDetailRecord;
    readonly kind: "memory" | "mental_model" | "directive";
    readonly title: string | null;
    readonly body: string;
    readonly timestamp: string;
    readonly displayTags: readonly string[];
  }

  const visibleBasedOnEntries: BasedOnDisplayEntry[] = [
    ...reflectMemoryEntries
      .filter((entry) => basedOnFilter === "all" || basedOnFilter === entry.raw.type)
      .map((entry) => ({
        key: entry.item.key,
        item: entry.item,
        detail: detailFromReflectMemory(entry.raw),
        kind: "memory" as const,
        title: null,
        body: entry.parsed.body,
        timestamp: formatMemoryTimestamp(entry.raw.mentionedAt || entry.raw.occurredStart),
        displayTags: splitMemoryTags(entry.raw.tags).displayTags,
      })),
    ...(basedOnFilter === "all" || basedOnFilter === "mental_models"
      ? reflectModelEntries.map((entry) => ({
          key: entry.item.key,
          item: entry.item,
          detail: detailFromMentalModel(entry.raw),
          kind: "mental_model" as const,
          title: entry.raw.context?.trim() || null,
          body: entry.item.text,
          timestamp: "",
          displayTags: [] as readonly string[],
        }))
      : []),
    ...(basedOnFilter === "all" || basedOnFilter === "directives"
      ? reflectDirectiveEntries.map((entry) => ({
          key: entry.item.key,
          item: entry.item,
          detail: detailFromDirective(entry.raw),
          kind: "directive" as const,
          title: entry.raw.name.trim() || null,
          body: parseMemoryText(entry.raw.content).body,
          timestamp: "",
          displayTags: [] as readonly string[],
        }))
      : []),
  ];

  const temporal = resolveTemporalWindow(prefs.recall.windowStart, prefs.recall.windowEnd);
  const submitDisabled =
    running ||
    !query.trim() ||
    (prefs.mode === "recall" && (temporal.reversed || prefs.recall.types.length === 0));

  const synthesisLong =
    (reflectResult?.text.length ?? 0) > 180 || (reflectResult?.text.split("\n").length ?? 0) > 4;

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4"
      onMouseDown={(event) => {
        if (detailTarget !== null) return;
        if (event.target === event.currentTarget) onClose();
      }}
      onKeyDown={(event) => {
        if (detailTarget !== null) return;
        if (event.key === "Escape") {
          event.preventDefault();
          onClose();
          return;
        }
        if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
          event.preventDefault();
          onClose();
        }
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="记忆面板"
        className="flex h-[min(84dvh,740px)] w-full max-w-3xl animate-step-in flex-col overflow-hidden rounded-xl border border-border bg-card text-card-foreground shadow-xl"
      >
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-4 py-2.5">
          <div className="flex items-center gap-2.5">
            <div className="flex items-center gap-1.5">
              <BrainIcon className="size-4 text-primary" />
              <h2 className="text-sm font-semibold">记忆</h2>
            </div>
            <div
              role="tablist"
              aria-label="记忆模式"
              className="flex items-center gap-0.5 rounded-lg border border-border bg-secondary/40 p-0.5"
            >
              {(
                [
                  { id: "recall" as const, label: "召回", icon: SearchIcon },
                  { id: "reflect" as const, label: "反思", icon: LightbulbIcon },
                ] satisfies ReadonlyArray<{
                  readonly id: HindsightMatchMode;
                  readonly label: string;
                  readonly icon: typeof SearchIcon;
                }>
              ).map((tab) => {
                const Icon = tab.icon;
                const active = prefs.mode === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => setMode(tab.id)}
                    className={`inline-flex items-center gap-1 rounded-md px-2.5 py-0.5 text-xs transition-colors ${
                      active
                        ? "bg-background font-medium text-foreground shadow-2xs"
                        : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    <Icon className="size-3" />
                    {tab.label}
                  </button>
                );
              })}
            </div>
          </div>
          <Button type="button" size="icon-xs" variant="ghost" onClick={onClose} aria-label="关闭">
            <XIcon className="size-4" />
          </Button>
        </div>

        <div className="shrink-0 space-y-2 border-b border-border/70 px-4 py-2.5">
          <div className="flex items-center gap-1.5">
            {running ? (
              <Spinner className="size-3.5 shrink-0" />
            ) : prefs.mode === "reflect" ? (
              <LightbulbIcon className="size-3.5 shrink-0 text-primary" />
            ) : (
              <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" />
            )}
            <Input
              autoFocus
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (
                  event.key === "Enter" &&
                  !event.metaKey &&
                  !event.ctrlKey &&
                  !event.nativeEvent.isComposing
                ) {
                  event.preventDefault();
                  event.stopPropagation();
                  if (!submitDisabled) void runQuery();
                }
              }}
              placeholder={prefs.mode === "reflect" ? "输入问题反思…" : "输入关键词召回…"}
              className="min-w-0 flex-1"
            />
            {query.length > 0 && !running ? (
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-label="清空输入"
                onClick={() => setQuery("")}
              >
                <XIcon className="size-3.5" />
              </Button>
            ) : null}
            {hasComposerPrompt && query.trim() !== trimmedComposerPrompt && !running ? (
              <button
                type="button"
                onClick={() => {
                  setQuery(trimmedComposerPrompt);
                  void runQuery(trimmedComposerPrompt);
                }}
                className="shrink-0 rounded-md px-2 py-1 text-2xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              >
                用当前输入
              </button>
            ) : null}
            {running ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() => cancelMatch(draftKey)}
              >
                停止
              </Button>
            ) : (
              <Button
                type="button"
                size="xs"
                disabled={submitDisabled}
                onClick={() => void runQuery()}
              >
                {prefs.mode === "reflect" ? "反思" : "召回"}
              </Button>
            )}
          </div>

          <MemoryParamsForm
            environmentId={environmentId}
            projectCwd={projectCwd}
            showModeSwitch={false}
            defaultOptionsOpen={false}
          />

          {runError ? (
            <div className="flex items-center justify-between gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-2.5 py-1.5 text-2xs text-destructive">
              <span className="truncate">{runError}</span>
              <button
                type="button"
                onClick={() => void runQuery()}
                className="shrink-0 font-medium underline-offset-2 hover:underline"
              >
                重试
              </button>
            </div>
          ) : null}
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-3">
          {running ? (
            <div className="flex flex-col items-center justify-center gap-2 py-16 text-xs text-muted-foreground">
              <div className="inline-flex items-center gap-2 tabular-nums text-foreground">
                <Spinner className="size-4" />
                <span>
                  {draftMatch.mode === "reflect" ? "反思中" : "召回中"} {String(elapsedSeconds)}s
                </span>
                {elapsedSeconds >= 25 ? (
                  <span className="text-2xs text-warning-foreground">较慢</span>
                ) : null}
              </div>
              {elapsedSeconds >= 25 ? (
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={() => cancelMatch(draftKey)}
                >
                  停止
                </Button>
              ) : null}
            </div>
          ) : prefs.mode === "recall" ? (
            !recallResult ? (
              <div className="py-16 text-center text-xs text-muted-foreground">
                输入内容开始召回
              </div>
            ) : allRecallSelectable.length === 0 ? (
              <div className="py-16 text-center text-xs text-muted-foreground">未找到相关记忆</div>
            ) : (
              <div className="space-y-2">
                <div className="sticky top-0 z-10 -mx-4 flex flex-wrap items-center justify-between gap-2 border-b border-border/60 bg-card/95 px-4 py-2 backdrop-blur-xs">
                  <div className="flex flex-wrap items-center gap-1.5 text-2xs">
                    <span className="tabular-nums text-muted-foreground">
                      {visibleRecallEntries.length !== allRecallSelectable.length
                        ? `${String(visibleRecallEntries.length)} / ${String(allRecallSelectable.length)} 条`
                        : `${String(allRecallSelectable.length)} 条`}
                    </span>
                    {recallTypeTabs.length > 1 ? (
                      <div className="flex flex-wrap items-center gap-1">
                        {(
                          [
                            { id: "all" as const, label: "全部" },
                            ...recallTypeTabs,
                          ] satisfies ReadonlyArray<{
                            readonly id: RecallTypeFilter;
                            readonly label: string;
                          }>
                        ).map((tab) => (
                          <button
                            key={tab.id}
                            type="button"
                            onClick={() => setRecallTypeFilter(tab.id)}
                            className={`rounded-md px-2 py-0.5 transition-colors ${
                              recallTypeFilter === tab.id
                                ? "bg-primary/12 font-medium text-primary ring-1 ring-primary/35"
                                : "bg-secondary/40 text-muted-foreground hover:text-foreground"
                            }`}
                          >
                            {tab.label}
                          </button>
                        ))}
                      </div>
                    ) : null}
                  </div>
                  <div className="flex items-center gap-2">
                    <div className="w-36 sm:w-44">
                      <Input
                        size="sm"
                        value={recallFilterQuery}
                        onChange={(event) => setRecallFilterQuery(event.target.value)}
                        placeholder="筛选结果…"
                      />
                    </div>
                    {visibleRecallEntries.length > 0 ? (
                      <button
                        type="button"
                        onClick={() =>
                          selectAllItems(
                            draftKey,
                            visibleRecallEntries.map((entry) => entry.item),
                          )
                        }
                        className="shrink-0 text-2xs font-medium text-primary hover:underline"
                      >
                        全选
                      </button>
                    ) : null}
                  </div>
                </div>

                {visibleRecallEntries.length === 0 ? (
                  <div className="py-10 text-center text-xs text-muted-foreground">
                    未找到相关记忆
                  </div>
                ) : (
                  visibleRecallEntries.map(({ raw, item, parsed }) => {
                    const checked = selectedKeys.has(item.key);
                    const when = formatMemoryTimestamp(raw.mentionedAt || raw.occurredStart);
                    const { displayTags } = splitMemoryTags(raw.tags);
                    const metaPills = [
                      ...raw.entities.map((entity) => ({ key: `e:${entity}`, label: entity })),
                      ...displayTags.map((tag) => ({ key: `t:${tag}`, label: `#${tag}` })),
                    ].slice(0, 3);

                    return (
                      <div
                        key={item.key}
                        className={`rounded-lg border px-3 py-2.5 transition-colors ${
                          checked
                            ? "border-primary/45 bg-primary/8"
                            : "border-border/70 bg-background/60 hover:bg-accent/30"
                        }`}
                      >
                        <div className="flex items-start gap-2.5">
                          <button
                            type="button"
                            aria-label={checked ? "取消选择该记忆" : "选择该记忆"}
                            onClick={() => toggleItem(draftKey, item)}
                            className={`mt-0.5 flex size-4 shrink-0 items-center justify-center rounded border transition-colors ${
                              checked
                                ? "border-primary bg-primary text-primary-foreground"
                                : "border-border bg-background hover:border-primary/60"
                            }`}
                          >
                            {checked ? <CheckIcon className="size-3" /> : null}
                          </button>

                          <button
                            type="button"
                            onClick={() => setDetailTarget(detailFromRecallMemory(raw))}
                            className="min-w-0 flex-1 text-left"
                          >
                            <p className="line-clamp-3 whitespace-pre-wrap break-words text-sm leading-relaxed text-foreground">
                              {parsed.body}
                            </p>
                            <div className="mt-1.5 flex items-center gap-1.5 text-2xs">
                              <span className="shrink-0 rounded bg-secondary px-1.5 py-0.5 font-medium text-foreground">
                                {HINDSIGHT_FACT_TYPE_LABELS[raw.type] ?? raw.type}
                              </span>
                              {metaPills.map((pill) => (
                                <span
                                  key={pill.key}
                                  className="truncate rounded bg-secondary/60 px-1.5 py-0.5 text-muted-foreground"
                                >
                                  {pill.label}
                                </span>
                              ))}
                              {when ? (
                                <span className="ml-auto shrink-0 tabular-nums text-muted-foreground">
                                  {when}
                                </span>
                              ) : null}
                            </div>
                          </button>
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            )
          ) : !reflectResult ? (
            <div className="py-16 text-center text-xs text-muted-foreground">输入问题开始反思</div>
          ) : (
            <div className="space-y-2.5 pt-2.5">
              {reflectAnswerItem ? (
                <div
                  className={`rounded-lg border p-3 transition-colors ${
                    selectedKeys.has(reflectAnswerItem.key)
                      ? "border-primary/45 bg-primary/8"
                      : "border-border bg-secondary/25 hover:bg-accent/30"
                  }`}
                >
                  <div className="flex items-start gap-2.5">
                    <button
                      type="button"
                      aria-label={
                        selectedKeys.has(reflectAnswerItem.key)
                          ? "取消选择反思结论"
                          : "选择反思结论"
                      }
                      onClick={() => toggleItem(draftKey, reflectAnswerItem)}
                      className={`mt-0.5 flex size-4 shrink-0 items-center justify-center rounded border transition-colors ${
                        selectedKeys.has(reflectAnswerItem.key)
                          ? "border-primary bg-primary text-primary-foreground"
                          : "border-border bg-background hover:border-primary/60"
                      }`}
                    >
                      {selectedKeys.has(reflectAnswerItem.key) ? (
                        <CheckIcon className="size-3" />
                      ) : null}
                    </button>

                    <div
                      role="button"
                      tabIndex={0}
                      aria-label="查看反思结论详情"
                      onClick={() => setDetailTarget(detailFromReflectAnswer(reflectResult))}
                      onKeyDown={(event) => {
                        if (event.key === "Enter" || event.key === " ") {
                          event.preventDefault();
                          setDetailTarget(detailFromReflectAnswer(reflectResult));
                        }
                      }}
                      className="min-w-0 flex-1 cursor-pointer text-left"
                    >
                      <div className="mb-1 flex items-center gap-1.5">
                        <LightbulbIcon className="size-3.5 text-primary" />
                        <span className="text-xs font-semibold text-foreground">反思结论</span>
                      </div>
                      <div className="relative max-h-24 overflow-hidden text-sm leading-relaxed text-foreground">
                        <ChatMarkdown
                          text={reflectResult.text || "暂无结论正文"}
                          cwd={projectCwd ?? undefined}
                          className="text-sm leading-relaxed"
                        />
                        {synthesisLong ? (
                          <div
                            aria-hidden="true"
                            className="pointer-events-none absolute inset-x-0 bottom-0 h-6 bg-gradient-to-t from-secondary/95 to-transparent"
                          />
                        ) : null}
                      </div>
                    </div>
                  </div>
                </div>
              ) : null}

              <div className="space-y-2">
                <div className="sticky top-0 z-10 -mx-4 flex flex-wrap items-center justify-between gap-2 border-b border-border/60 bg-card/95 px-4 py-2 backdrop-blur-xs">
                  <div className="flex flex-wrap items-center gap-1.5 text-2xs">
                    <span className="tabular-nums text-muted-foreground">
                      {reflectTab === "trace"
                        ? `${String(reflectResult.toolCalls.length)} 条`
                        : `${String(visibleBasedOnEntries.length)} 条`}
                    </span>
                    {reflectTab === "answer" && basedOnTypeTabs.length > 1 ? (
                      <div className="flex flex-wrap items-center gap-1">
                        {(
                          [
                            { id: "all" as const, label: "全部" },
                            ...basedOnTypeTabs,
                          ] satisfies ReadonlyArray<{
                            readonly id: BasedOnFilter;
                            readonly label: string;
                          }>
                        ).map((tab) => (
                          <button
                            key={tab.id}
                            type="button"
                            onClick={() => setBasedOnFilter(tab.id)}
                            className={`rounded-md px-2 py-0.5 transition-colors ${
                              basedOnFilter === tab.id
                                ? "bg-primary/12 font-medium text-primary ring-1 ring-primary/35"
                                : "bg-secondary/40 text-muted-foreground hover:text-foreground"
                            }`}
                          >
                            {tab.label}
                          </button>
                        ))}
                      </div>
                    ) : null}
                  </div>
                  <div className="flex items-center gap-2 text-2xs">
                    {reflectResult.toolCalls.length > 0 ? (
                      <button
                        type="button"
                        aria-pressed={reflectTab === "trace"}
                        onClick={() =>
                          setReflectTab((prev) => (prev === "trace" ? "answer" : "trace"))
                        }
                        className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 transition-colors ${
                          reflectTab === "trace"
                            ? "bg-primary/12 font-medium text-primary ring-1 ring-primary/35"
                            : "bg-secondary/40 text-muted-foreground hover:text-foreground"
                        }`}
                      >
                        <WrenchIcon className="size-3" />
                        工具轨迹 {reflectResult.toolCalls.length}
                      </button>
                    ) : null}
                    {reflectTab === "answer" && visibleBasedOnEntries.length > 0 ? (
                      <button
                        type="button"
                        onClick={() =>
                          selectAllItems(
                            draftKey,
                            visibleBasedOnEntries.map((entry) => entry.item),
                          )
                        }
                        className="font-medium text-primary hover:underline"
                      >
                        全选
                      </button>
                    ) : null}
                  </div>
                </div>

                {reflectTab === "trace" ? (
                  <div className="space-y-2">
                    {reflectResult.toolCalls.map((tc, index) => (
                      <div
                        key={`${tc.tool}:${tc.iteration}:${tc.durationMs}:${JSON.stringify(tc.input)}`}
                        className="rounded-lg border border-border/70 bg-secondary/20 p-2.5 text-xs"
                      >
                        <div className="mb-1.5 flex items-center justify-between gap-2 text-2xs">
                          <span className="font-mono font-medium text-foreground">
                            #{tc.iteration || index + 1} {tc.tool}
                          </span>
                          <span className="tabular-nums text-muted-foreground">
                            {tc.durationMs} ms
                          </span>
                        </div>
                        <pre className="max-h-36 overflow-auto whitespace-pre-wrap rounded bg-background/80 p-2 font-mono text-2xs text-muted-foreground">
                          {JSON.stringify(tc.input, null, 2)}
                        </pre>
                        {tc.output !== undefined ? (
                          <pre className="mt-1.5 max-h-44 overflow-auto whitespace-pre-wrap rounded bg-background/60 p-2 font-mono text-2xs text-muted-foreground">
                            {JSON.stringify(tc.output, null, 2)}
                          </pre>
                        ) : null}
                      </div>
                    ))}
                  </div>
                ) : visibleBasedOnEntries.length === 0 ? (
                  <div className="py-8 text-center text-2xs text-muted-foreground">
                    {prefs.reflect.includeFacts ? "未找到相关记忆" : "未开启包含来源"}
                  </div>
                ) : (
                  visibleBasedOnEntries.map((entry) => {
                    const checked = selectedKeys.has(entry.key);
                    const metaTags = entry.displayTags.slice(0, 3);

                    return (
                      <div
                        key={entry.key}
                        className={`rounded-lg border px-3 py-2.5 transition-colors ${
                          checked
                            ? "border-primary/45 bg-primary/8"
                            : "border-border/70 bg-background/60 hover:bg-accent/30"
                        }`}
                      >
                        <div className="flex items-start gap-2.5">
                          <button
                            type="button"
                            aria-label={checked ? "取消选择该来源" : "选择该来源"}
                            onClick={() => toggleItem(draftKey, entry.item)}
                            className={`mt-0.5 flex size-4 shrink-0 items-center justify-center rounded border transition-colors ${
                              checked
                                ? "border-primary bg-primary text-primary-foreground"
                                : "border-border bg-background hover:border-primary/60"
                            }`}
                          >
                            {checked ? <CheckIcon className="size-3" /> : null}
                          </button>

                          {entry.kind === "mental_model" ? (
                            <div
                              role="button"
                              tabIndex={0}
                              onClick={() => setDetailTarget(entry.detail)}
                              onKeyDown={(event) => {
                                if (event.key === "Enter" || event.key === " ") {
                                  event.preventDefault();
                                  setDetailTarget(entry.detail);
                                }
                              }}
                              className="min-w-0 flex-1 cursor-pointer text-left"
                            >
                              <div className="max-h-20 overflow-hidden text-sm leading-relaxed text-foreground">
                                <ChatMarkdown
                                  text={entry.body}
                                  cwd={projectCwd ?? undefined}
                                  className="text-sm leading-relaxed"
                                />
                              </div>
                              <div className="mt-1.5 flex items-center gap-1.5 text-2xs">
                                <span className="shrink-0 rounded bg-secondary px-1.5 py-0.5 font-medium text-foreground">
                                  {entry.item.badge}
                                </span>
                                {entry.title ? (
                                  <span className="truncate rounded bg-secondary/60 px-1.5 py-0.5 text-muted-foreground">
                                    {entry.title}
                                  </span>
                                ) : null}
                              </div>
                            </div>
                          ) : (
                            <button
                              type="button"
                              onClick={() => setDetailTarget(entry.detail)}
                              className="min-w-0 flex-1 text-left"
                            >
                              {entry.title ? (
                                <div className="mb-0.5 truncate text-xs font-medium text-foreground">
                                  {entry.title}
                                </div>
                              ) : null}
                              <p className="line-clamp-3 whitespace-pre-wrap break-words text-sm leading-relaxed text-foreground">
                                {entry.body}
                              </p>
                              <div className="mt-1.5 flex items-center gap-1.5 text-2xs">
                                <span className="shrink-0 rounded bg-secondary px-1.5 py-0.5 font-medium text-foreground">
                                  {entry.item.badge}
                                </span>
                                {metaTags.map((tag) => (
                                  <span
                                    key={tag}
                                    className="truncate rounded bg-secondary/60 px-1.5 py-0.5 text-muted-foreground"
                                  >
                                    #{tag}
                                  </span>
                                ))}
                                {entry.timestamp ? (
                                  <span className="ml-auto shrink-0 tabular-nums text-muted-foreground">
                                    {entry.timestamp}
                                  </span>
                                ) : null}
                              </div>
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          )}
        </div>

        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-border px-4 py-2.5 text-xs">
          <span className="tabular-nums text-muted-foreground">
            已选 <strong className="text-foreground">{selectedItems.length}</strong> 项
          </span>
          <div className="flex items-center gap-2">
            {selectedItems.length > 0 ? (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={() => setItems(draftKey, [])}
              >
                清空
              </Button>
            ) : null}
            <Button type="button" size="xs" onClick={onClose}>
              完成
            </Button>
          </div>
        </div>
      </div>

      {detailTarget ? (
        <MemoryDetailDialog
          key={detailTarget.selectedItem.key}
          draftKey={draftKey}
          detail={detailTarget}
          projectCwd={projectCwd}
          onClose={() => setDetailTarget(null)}
        />
      ) : null}
    </div>,
    document.body,
  );
}
