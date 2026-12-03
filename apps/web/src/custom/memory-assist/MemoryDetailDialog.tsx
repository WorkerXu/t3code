/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom workbench Hindsight memory detail card */
import { CheckIcon, ChevronDownIcon, ChevronUpIcon, CopyIcon, XIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import ChatMarkdown from "../../components/ChatMarkdown";
import { Button } from "../../components/ui/button";
import type {
  HindsightBudget,
  HindsightRecallItemData,
  HindsightReflectBasedOnDirectiveData,
  HindsightReflectBasedOnMemoryData,
  HindsightReflectBasedOnMentalModelData,
  HindsightReflectResponseData,
  HindsightReflectUsageData,
} from "../workbench/api";
import {
  HINDSIGHT_BUDGET_LABELS,
  HINDSIGHT_FACT_TYPE_LABELS,
  formatMemoryTimestamp,
  isNoisyMemoryContext,
  parseMemoryText,
  selectItemFromDirective,
  selectItemFromMentalModel,
  selectItemFromRecallMemory,
  selectItemFromReflectAnswer,
  selectItemFromReflectMemory,
  splitMemoryTags,
  type MemoryDraftMatchState,
  type SelectedMemoryItem,
  useDraftSelectedMemories,
  useMemoryAssistStore,
} from "./memoryAssistStore";

export interface MemoryDetailReflectMeta {
  readonly query: string;
  readonly budget: HindsightBudget;
  readonly usedPluginPrompt: boolean;
  readonly usage: HindsightReflectUsageData | null;
}

export interface MemoryDetailRecord {
  readonly selectedItem: SelectedMemoryItem;
  readonly badge: string;
  readonly title: string | null;
  readonly body: string;
  readonly renderMarkdown: boolean;
  readonly timestamp: string;
  readonly context: string | null;
  readonly noisyContext: string | null;
  readonly entities: readonly string[];
  readonly displayTags: readonly string[];
  readonly technicalTags: readonly string[];
  readonly refId: string | null;
  readonly metadata: readonly string[];
  readonly bankId: string;
  readonly itemId: string | null;
  readonly documentId: string | null;
  readonly chunkId: string | null;
  readonly chunkText: string | null;
  readonly reflectMeta: MemoryDetailReflectMeta | null;
}

export function detailFromRecallMemory(raw: HindsightRecallItemData): MemoryDetailRecord {
  const parsed = parseMemoryText(raw.text);
  const { displayTags, technicalTags } = splitMemoryTags(raw.tags);
  const noisy = isNoisyMemoryContext(raw.context);
  return {
    selectedItem: selectItemFromRecallMemory(raw),
    badge: HINDSIGHT_FACT_TYPE_LABELS[raw.type] ?? raw.type,
    title: null,
    body: parsed.body,
    renderMarkdown: false,
    timestamp: formatMemoryTimestamp(raw.mentionedAt || raw.occurredStart),
    context: !noisy && raw.context?.trim() ? raw.context.trim() : null,
    noisyContext: noisy && raw.context?.trim() ? raw.context.trim() : null,
    entities: raw.entities,
    displayTags,
    technicalTags,
    refId: parsed.refId,
    metadata: parsed.metadata,
    bankId: raw.bankId,
    itemId: raw.id,
    documentId: raw.documentId,
    chunkId: raw.chunkId,
    chunkText: raw.chunkText,
    reflectMeta: null,
  };
}

export function detailFromReflectAnswer(res: HindsightReflectResponseData): MemoryDetailRecord {
  return {
    selectedItem: selectItemFromReflectAnswer(res),
    badge: "反思结论",
    title: null,
    body: res.text,
    renderMarkdown: true,
    timestamp: "",
    context: null,
    noisyContext: null,
    entities: [],
    displayTags: [],
    technicalTags: [],
    refId: null,
    metadata: [],
    bankId: res.bankId,
    itemId: res.reflectId,
    documentId: null,
    chunkId: null,
    chunkText: null,
    reflectMeta: {
      query: res.query,
      budget: res.budget,
      usedPluginPrompt: res.usedPluginPrompt,
      usage: res.usage,
    },
  };
}

export function detailFromReflectMemory(
  raw: HindsightReflectBasedOnMemoryData,
): MemoryDetailRecord {
  const parsed = parseMemoryText(raw.text);
  const { displayTags, technicalTags } = splitMemoryTags(raw.tags);
  const noisy = isNoisyMemoryContext(raw.context);
  return {
    selectedItem: selectItemFromReflectMemory(raw),
    badge: HINDSIGHT_FACT_TYPE_LABELS[raw.type] ?? raw.type,
    title: null,
    body: parsed.body,
    renderMarkdown: false,
    timestamp: formatMemoryTimestamp(raw.mentionedAt || raw.occurredStart),
    context: !noisy && raw.context?.trim() ? raw.context.trim() : null,
    noisyContext: noisy && raw.context?.trim() ? raw.context.trim() : null,
    entities: [],
    displayTags,
    technicalTags,
    refId: parsed.refId,
    metadata: parsed.metadata,
    bankId: raw.bankId,
    itemId: raw.id,
    documentId: null,
    chunkId: null,
    chunkText: null,
    reflectMeta: null,
  };
}

export function detailFromMentalModel(
  raw: HindsightReflectBasedOnMentalModelData,
): MemoryDetailRecord {
  const noisy = isNoisyMemoryContext(raw.context);
  return {
    selectedItem: selectItemFromMentalModel(raw),
    badge: "心智模型",
    title: !noisy && raw.context?.trim() ? raw.context.trim() : null,
    body: raw.text,
    renderMarkdown: true,
    timestamp: "",
    context: null,
    noisyContext: noisy && raw.context?.trim() ? raw.context.trim() : null,
    entities: [],
    displayTags: [],
    technicalTags: [],
    refId: null,
    metadata: [],
    bankId: raw.bankId,
    itemId: raw.id,
    documentId: null,
    chunkId: null,
    chunkText: null,
    reflectMeta: null,
  };
}

export function detailFromDirective(raw: HindsightReflectBasedOnDirectiveData): MemoryDetailRecord {
  const parsed = parseMemoryText(raw.content);
  return {
    selectedItem: selectItemFromDirective(raw),
    badge: "指令",
    title: raw.name.trim() || null,
    body: parsed.body,
    renderMarkdown: false,
    timestamp: "",
    context: null,
    noisyContext: null,
    entities: [],
    displayTags: [],
    technicalTags: [],
    refId: parsed.refId,
    metadata: parsed.metadata,
    bankId: raw.bankId,
    itemId: raw.id,
    documentId: null,
    chunkId: null,
    chunkText: null,
    reflectMeta: null,
  };
}

export function detailFromSelectedItem(
  item: SelectedMemoryItem,
  matchState?: MemoryDraftMatchState | null,
): MemoryDetailRecord {
  if (matchState?.recallResult) {
    const recallMatch = matchState.recallResult.results.find(
      (raw) => selectItemFromRecallMemory(raw).key === item.key,
    );
    if (recallMatch) return detailFromRecallMemory(recallMatch);
  }
  if (matchState?.reflectResult) {
    const reflectRes = matchState.reflectResult;
    if (selectItemFromReflectAnswer(reflectRes).key === item.key) {
      return detailFromReflectAnswer(reflectRes);
    }
    const reflectMem = reflectRes.basedOn.memories.find(
      (raw) => selectItemFromReflectMemory(raw).key === item.key,
    );
    if (reflectMem) return detailFromReflectMemory(reflectMem);
    const mentalModel = reflectRes.basedOn.mentalModels.find(
      (raw) => selectItemFromMentalModel(raw).key === item.key,
    );
    if (mentalModel) return detailFromMentalModel(mentalModel);
    const directive = reflectRes.basedOn.directives.find(
      (raw) => selectItemFromDirective(raw).key === item.key,
    );
    if (directive) return detailFromDirective(directive);
  }

  const isMarkdown = item.ref.kind === "reflect" || item.ref.kind === "mental_model";
  const parsed = isMarkdown
    ? { body: item.text, refId: null, metadata: [] as readonly string[] }
    : parseMemoryText(item.text);
  const noisy = isNoisyMemoryContext(item.context);
  const cleanContext = !noisy && item.context?.trim() ? item.context.trim() : null;
  const noisyContext = noisy && item.context?.trim() ? item.context.trim() : null;
  const title =
    item.ref.kind === "directive" || item.ref.kind === "mental_model" ? cleanContext : null;

  return {
    selectedItem: item,
    badge: item.ref.kind === "reflect" ? "反思结论" : item.badge,
    title,
    body: parsed.body,
    renderMarkdown: isMarkdown,
    timestamp: "",
    context: item.ref.kind === "memory" ? cleanContext : null,
    noisyContext,
    entities: [],
    displayTags: [],
    technicalTags: [],
    refId: parsed.refId,
    metadata: parsed.metadata,
    bankId: item.bankId,
    itemId: item.ref.kind === "reflect" ? item.ref.reflectId : item.ref.id,
    documentId: null,
    chunkId: null,
    chunkText: null,
    reflectMeta: null,
  };
}

export interface MemoryDetailDialogProps {
  readonly draftKey: string;
  readonly detail: MemoryDetailRecord;
  readonly projectCwd: string | null;
  readonly onClose: () => void;
}

export function MemoryDetailDialog({
  draftKey,
  detail,
  projectCwd,
  onClose,
}: MemoryDetailDialogProps) {
  const selectedItems = useDraftSelectedMemories(draftKey);
  const toggleItem = useMemoryAssistStore((state) => state.toggleItem);
  const [rawOpen, setRawOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- focuses the detail dialog on mount and cleans up the copy feedback timer on unmount
  useEffect(() => {
    dialogRef.current?.focus();
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- captures Escape globally above stacked dialogs so closing detail never closes the underlying picker
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      onClose();
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [onClose]);

  const isSelected = selectedItems.some((entry) => entry.key === detail.selectedItem.key);

  const handleCopy = async () => {
    const textToCopy = detail.title ? `${detail.title}\n\n${detail.body}` : detail.body;
    try {
      await navigator.clipboard.writeText(textToCopy);
      setCopied(true);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        setCopied(false);
        copyTimerRef.current = null;
      }, 1500);
    } catch {
      // Ignore clipboard permission failures in restricted environments.
    }
  };

  const hasPills =
    detail.entities.length > 0 || detail.displayTags.length > 0 || detail.reflectMeta !== null;

  const hasRawInfo =
    Boolean(detail.bankId) ||
    Boolean(detail.itemId) ||
    Boolean(detail.documentId) ||
    Boolean(detail.chunkId) ||
    Boolean(detail.refId) ||
    detail.metadata.length > 0 ||
    Boolean(detail.noisyContext) ||
    detail.technicalTags.length > 0 ||
    Boolean(detail.chunkText) ||
    detail.reflectMeta !== null;

  return createPortal(
    <div
      data-memory-detail-backdrop="true"
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/55 p-4"
      onMouseDown={(event) => {
        event.stopPropagation();
        if (event.target === event.currentTarget) onClose();
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          onClose();
        }
      }}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label="记忆详情"
        className="flex max-h-[min(78dvh,640px)] w-full max-w-xl animate-step-in flex-col overflow-hidden rounded-xl border border-border bg-card text-card-foreground shadow-2xl outline-none"
      >
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-4 py-2.5">
          <div className="flex min-w-0 items-center gap-2">
            <span className="shrink-0 rounded bg-secondary px-1.5 py-0.5 text-2xs font-medium text-foreground">
              {detail.badge}
            </span>
            {detail.timestamp ? (
              <span className="truncate text-2xs tabular-nums text-muted-foreground">
                {detail.timestamp}
              </span>
            ) : null}
          </div>
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            onClick={onClose}
            aria-label="关闭详情"
          >
            <XIcon className="size-4" />
          </Button>
        </div>

        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-3.5">
          {detail.title ? (
            <h3 className="text-sm font-semibold text-foreground">{detail.title}</h3>
          ) : null}

          {detail.body ? (
            detail.renderMarkdown ? (
              <div className="text-sm leading-relaxed text-foreground">
                <ChatMarkdown
                  text={detail.body}
                  cwd={projectCwd ?? undefined}
                  className="text-sm leading-relaxed"
                />
              </div>
            ) : (
              <p className="whitespace-pre-wrap break-words text-sm leading-relaxed text-foreground">
                {detail.body}
              </p>
            )
          ) : (
            <p className="text-xs text-muted-foreground">暂无正文内容</p>
          )}

          {detail.context ? (
            <p className="text-xs text-muted-foreground">上下文：{detail.context}</p>
          ) : null}

          {hasPills ? (
            <div className="flex flex-wrap items-center gap-1.5 pt-0.5 text-2xs">
              {detail.reflectMeta ? (
                <>
                  <span className="rounded bg-secondary/70 px-1.5 py-0.5 text-muted-foreground">
                    {detail.bankId}
                  </span>
                  <span className="rounded bg-secondary/70 px-1.5 py-0.5 text-muted-foreground">
                    预算 {HINDSIGHT_BUDGET_LABELS[detail.reflectMeta.budget]}
                  </span>
                  {detail.reflectMeta.usage ? (
                    <span className="rounded bg-secondary/70 px-1.5 py-0.5 tabular-nums text-muted-foreground">
                      {detail.reflectMeta.usage.totalTokens} tokens
                    </span>
                  ) : null}
                </>
              ) : null}
              {detail.entities.map((entity) => (
                <span
                  key={entity}
                  className="rounded bg-secondary/70 px-1.5 py-0.5 text-muted-foreground"
                >
                  {entity}
                </span>
              ))}
              {detail.displayTags.map((tag) => (
                <span
                  key={tag}
                  className="rounded border border-border/60 px-1.5 py-0.5 text-muted-foreground"
                >
                  #{tag}
                </span>
              ))}
            </div>
          ) : null}

          {hasRawInfo ? (
            <div className="border-t border-border/60 pt-2.5">
              <button
                type="button"
                aria-expanded={rawOpen}
                onClick={() => setRawOpen((prev) => !prev)}
                className="inline-flex items-center gap-1 text-2xs text-muted-foreground transition-colors hover:text-foreground"
              >
                {rawOpen ? (
                  <ChevronUpIcon className="size-3.5" />
                ) : (
                  <ChevronDownIcon className="size-3.5" />
                )}
                原始信息
              </button>

              {rawOpen ? (
                <div className="mt-2 space-y-1.5 rounded-lg border border-border/60 bg-secondary/25 px-3 py-2 text-2xs text-muted-foreground">
                  {detail.bankId ? (
                    <div>
                      记忆库：<span className="font-mono text-foreground/85">{detail.bankId}</span>
                    </div>
                  ) : null}
                  {detail.itemId ? (
                    <div>
                      ID：<span className="font-mono text-foreground/85">{detail.itemId}</span>
                    </div>
                  ) : null}
                  {detail.documentId ? (
                    <div>
                      文档 ID：
                      <span className="font-mono text-foreground/85">{detail.documentId}</span>
                    </div>
                  ) : null}
                  {detail.chunkId ? (
                    <div>
                      分块 ID：
                      <span className="font-mono text-foreground/85">{detail.chunkId}</span>
                    </div>
                  ) : null}
                  {detail.refId ? <div className="font-mono">REF-ID: {detail.refId}</div> : null}
                  {detail.reflectMeta ? (
                    <>
                      <div>查询：{detail.reflectMeta.query}</div>
                      {detail.reflectMeta.usedPluginPrompt ? <div>模板：插件首轮模板</div> : null}
                      {detail.reflectMeta.usage ? (
                        <div className="tabular-nums">
                          Token：输入 {detail.reflectMeta.usage.inputTokens} / 输出{" "}
                          {detail.reflectMeta.usage.outputTokens} / 共{" "}
                          {detail.reflectMeta.usage.totalTokens}
                        </div>
                      ) : null}
                    </>
                  ) : null}
                  {detail.metadata.map((line) => (
                    <div key={line}>{line}</div>
                  ))}
                  {detail.noisyContext ? <div>上下文：{detail.noisyContext}</div> : null}
                  {detail.technicalTags.length > 0 ? (
                    <div className="font-mono break-all">
                      标签：{detail.technicalTags.map((tag) => `#${tag}`).join(" ")}
                    </div>
                  ) : null}
                  {detail.chunkText ? (
                    <div className="pt-1">
                      <div className="mb-1 text-3xs text-muted-foreground">原始分块</div>
                      <pre className="max-h-48 overflow-auto whitespace-pre-wrap rounded-md border border-border/70 bg-background/70 p-2 font-mono text-2xs text-foreground/85">
                        {detail.chunkText}
                      </pre>
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center justify-between gap-2 border-t border-border px-4 py-2.5">
          <Button type="button" size="xs" variant="ghost" onClick={() => void handleCopy()}>
            {copied ? (
              <>
                <CheckIcon className="size-3.5 text-primary" />
                已复制
              </>
            ) : (
              <>
                <CopyIcon className="size-3.5" />
                复制
              </>
            )}
          </Button>

          <Button
            type="button"
            size="xs"
            variant={isSelected ? "outline" : "default"}
            onClick={() => {
              const willSelect = !isSelected;
              toggleItem(draftKey, detail.selectedItem);
              if (willSelect) onClose();
            }}
          >
            {isSelected ? "取消选用" : "选用"}
          </Button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
