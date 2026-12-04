/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom workbench Hindsight memory detail card */
import { CheckIcon, ChevronDownIcon, ChevronUpIcon, CopyIcon, XIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { Button } from "../../components/ui/button";
import { Spinner } from "../../components/ui/spinner";
import { fetchProjectCustomPage } from "../hindsight-project/api";
import { SkillMarkdownView } from "../skill-search/SkillMarkdownView";
import type {
  HindsightReflectMemoryItemData,
  HindsightReflectMentalModelItemData,
} from "../workbench/api";
import {
  HINDSIGHT_FACT_TYPE_LABELS,
  formatMemoryTimestamp,
  isNoisyMemoryContext,
  parseMemoryText,
  selectItemFromReflectMemory,
  selectItemFromReflectMentalModel,
  splitMemoryTags,
  type MemoryDraftReflectState,
  type SelectedMemoryItem,
  useDraftSelectedMemories,
  useMemoryAssistStore,
} from "./memoryAssistStore";

export interface MemoryDetailRecord {
  readonly selectedItem: SelectedMemoryItem;
  readonly badge: string;
  readonly title?: string;
  readonly isMarkdown: boolean;
  readonly body: string;
  readonly timestamp: string;
  readonly context: string | null;
  readonly noisyContext: string | null;
  readonly displayTags: readonly string[];
  readonly technicalTags: readonly string[];
  readonly refId: string | null;
  readonly metadata: readonly string[];
  readonly bankId: string;
  readonly itemId: string | null;
  readonly documentId: string | null;
  readonly chunkId: string | null;
}

export function detailFromReflectMemory(raw: HindsightReflectMemoryItemData): MemoryDetailRecord {
  const parsed = parseMemoryText(raw.text);
  const { displayTags, technicalTags } = splitMemoryTags(raw.tags);
  const noisy = isNoisyMemoryContext(raw.context);
  const typeLabel = HINDSIGHT_FACT_TYPE_LABELS[raw.type] ?? raw.type;
  return {
    selectedItem: selectItemFromReflectMemory(raw),
    badge: `记忆 · ${typeLabel}`,
    isMarkdown: false,
    body: parsed.body,
    timestamp: formatMemoryTimestamp(raw.mentionedAt || raw.occurredStart),
    context: !noisy && raw.context?.trim() ? raw.context.trim() : null,
    noisyContext: noisy && raw.context?.trim() ? raw.context.trim() : null,
    displayTags,
    technicalTags,
    refId: parsed.refId,
    metadata: parsed.metadata,
    bankId: raw.bankId,
    itemId: raw.id,
    documentId: raw.documentId,
    chunkId: raw.chunkId,
  };
}

export function detailFromReflectMentalModel(
  raw: HindsightReflectMentalModelItemData,
): MemoryDetailRecord {
  return {
    selectedItem: selectItemFromReflectMentalModel(raw),
    badge: "知识页",
    title: raw.name,
    isMarkdown: true,
    body: raw.text,
    timestamp: "",
    context: raw.context,
    noisyContext: null,
    displayTags: [],
    technicalTags: [],
    refId: null,
    metadata: [],
    bankId: raw.bankId,
    itemId: raw.id,
    documentId: null,
    chunkId: null,
  };
}

export function detailFromSelectedItem(
  item: SelectedMemoryItem,
  reflectState?: MemoryDraftReflectState | null,
): MemoryDetailRecord {
  if (reflectState?.result && item.ref.kind === "memory") {
    const match = reflectState.result.basedOn.memories.find(
      (raw) => selectItemFromReflectMemory(raw).key === item.key,
    );
    if (match) return detailFromReflectMemory(match);
  }
  if (reflectState?.result && item.ref.kind === "page") {
    const match = reflectState.result.basedOn.mentalModels.find(
      (raw) => selectItemFromReflectMentalModel(raw).key === item.key,
    );
    if (match) return detailFromReflectMentalModel(match);
  }

  const isMarkdown = item.ref.kind === "reflect" || item.ref.kind === "page";
  const parsed = isMarkdown
    ? { body: item.text, refId: null, metadata: [] as readonly string[] }
    : parseMemoryText(item.text);
  const noisy = !isMarkdown && isNoisyMemoryContext(item.context);
  const cleanContext = !noisy && item.context?.trim() ? item.context.trim() : null;
  const noisyContext = noisy && item.context?.trim() ? item.context.trim() : null;
  const typeLabel =
    item.ref.kind === "memory" && item.factType
      ? `记忆 · ${HINDSIGHT_FACT_TYPE_LABELS[item.factType] ?? item.factType}`
      : item.badge;

  return {
    selectedItem: item,
    badge: typeLabel,
    ...(item.ref.kind === "page" || item.ref.kind === "reflect" ? { title: item.title } : {}),
    isMarkdown,
    body: parsed.body,
    timestamp: "",
    context: cleanContext,
    noisyContext,
    displayTags: [],
    technicalTags: [],
    refId: parsed.refId,
    metadata: parsed.metadata,
    bankId: item.bankId,
    itemId: item.ref.id,
    documentId: null,
    chunkId: null,
  };
}

export interface MemoryDetailDialogProps {
  readonly draftKey: string;
  readonly environmentId?: string;
  readonly detail: MemoryDetailRecord;
  readonly onClose: () => void;
}

export function MemoryDetailDialog({
  draftKey,
  environmentId,
  detail,
  onClose,
}: MemoryDetailDialogProps) {
  const selectedItems = useDraftSelectedMemories(draftKey);
  const toggleItem = useMemoryAssistStore((state) => state.toggleItem);
  const [rawOpen, setRawOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [remoteState, setRemoteState] = useState<{
    readonly key: string;
    readonly body: string | null;
    readonly error: string | null;
  } | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);

  const shouldFetchPageBody =
    detail.selectedItem.ref.kind === "page" &&
    detail.selectedItem.needsRemoteBody === true &&
    !detail.body.trim() &&
    Boolean(environmentId);
  const fetchKey = shouldFetchPageBody
    ? `${environmentId ?? ""}\0${detail.bankId}\0${detail.selectedItem.ref.id}`
    : null;
  const remoteLoading = fetchKey !== null && remoteState?.key !== fetchKey;
  const remoteBody = fetchKey !== null && remoteState?.key === fetchKey ? remoteState.body : null;
  const remoteError = fetchKey !== null && remoteState?.key === fetchKey ? remoteState.error : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads full markdown body on demand when previewing a knowledge page chip attached from autocomplete
  useEffect(() => {
    if (!fetchKey || !environmentId) return;
    const controller = new AbortController();
    void fetchProjectCustomPage({
      environmentId,
      bankId: detail.bankId,
      pageId: detail.selectedItem.ref.id,
      signal: controller.signal,
    })
      .then((loaded) => {
        if (controller.signal.aborted) return;
        setRemoteState({
          key: fetchKey,
          body: loaded.body || loaded.markdown,
          error: null,
        });
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        if (err instanceof DOMException && err.name === "AbortError") return;
        setRemoteState({
          key: fetchKey,
          body: null,
          error: err instanceof Error ? err.message : "读取知识页内容失败。",
        });
      });
    return () => {
      controller.abort();
    };
  }, [fetchKey, environmentId, detail.bankId, detail.selectedItem.ref.id]);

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

  const effectiveBody = remoteBody ?? detail.body;
  const isSelected = selectedItems.some((entry) => entry.key === detail.selectedItem.key);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(effectiveBody);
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

  const hasRawInfo =
    Boolean(detail.bankId) ||
    Boolean(detail.itemId) ||
    Boolean(detail.documentId) ||
    Boolean(detail.chunkId) ||
    Boolean(detail.refId) ||
    detail.metadata.length > 0 ||
    Boolean(detail.noisyContext) ||
    detail.technicalTags.length > 0;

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
            {detail.title ? (
              <span className="truncate text-xs font-medium text-foreground">{detail.title}</span>
            ) : null}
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
          {remoteLoading ? (
            <div className="flex items-center justify-center py-10">
              <Spinner className="size-4" />
            </div>
          ) : remoteError ? (
            <p className="text-xs text-destructive">{remoteError}</p>
          ) : effectiveBody.trim().length > 0 ? (
            detail.isMarkdown ? (
              <SkillMarkdownView markdown={effectiveBody} />
            ) : (
              <p className="whitespace-pre-wrap break-words text-sm leading-relaxed text-foreground">
                {effectiveBody}
              </p>
            )
          ) : (
            <p className="text-xs text-muted-foreground">暂无正文内容</p>
          )}

          {detail.context ? (
            <p className="text-xs text-muted-foreground">
              {detail.selectedItem.ref.kind === "reflect"
                ? `问题：${detail.context}`
                : detail.selectedItem.ref.kind === "page"
                  ? `目录：${detail.context}`
                  : `上下文：${detail.context}`}
            </p>
          ) : null}

          {detail.displayTags.length > 0 ? (
            <div className="flex flex-wrap items-center gap-1.5 pt-0.5 text-2xs">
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
                  {detail.metadata.map((line) => (
                    <div key={line}>{line}</div>
                  ))}
                  {detail.noisyContext ? <div>上下文：{detail.noisyContext}</div> : null}
                  {detail.technicalTags.length > 0 ? (
                    <div className="font-mono break-all">
                      标签：{detail.technicalTags.map((tag) => `#${tag}`).join(" ")}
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
