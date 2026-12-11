/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom project knowledge page view and editor dialogs */
import {
  AlertCircleIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  DownloadIcon,
  EyeIcon,
  FileDownIcon,
  FileTextIcon,
  FlaskConicalIcon,
  PencilIcon,
  RefreshCwIcon,
  SquareIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Spinner } from "../../components/ui/spinner";
import { Switch } from "../../components/ui/switch";
import { Textarea } from "../../components/ui/textarea";
import {
  SearchableMultiSelect,
  type SearchableMultiSelectOption,
} from "../memory-assist/SearchableMultiSelect";
import { useMemoryBankOptions } from "../memory-assist/useMemoryBankOptions";
import { SkillMarkdownView } from "../skill-search/SkillMarkdownView";
import type {
  HindsightBudget,
  HindsightFactType,
  HindsightPageTriggerData,
  HindsightPageTriggerMode,
  HindsightTagGroupData,
  HindsightTagsMatch,
} from "../workbench/api";
import {
  createProjectCustomFolder,
  createProjectCustomPage,
  deleteProjectCustomPage,
  fetchProjectCustomPage,
  previewProjectCustomPage,
  refreshProjectCustomPage,
  updateProjectCustomPage,
  type ProjectCustomPageDetailData,
  type ProjectCustomPagePreviewResponseData,
} from "./api";
import { inspectUtcCron } from "./cronUtils";
import { exportPageAsPdf } from "./pagePrintExport";
import { useThreadPinnedPagesStore } from "./threadPinnedPagesStore";

export interface FolderOption {
  readonly id: string;
  readonly label: string;
}

const TOKEN_PRESETS = [1024, 2048, 4096, 8192] as const;
const FACT_TYPES: readonly HindsightFactType[] = ["world", "experience", "observation"];
const FACT_TYPE_LABELS: Readonly<Record<HindsightFactType, string>> = {
  world: "世界",
  experience: "经历",
  observation: "观察",
};
const SCHEDULE_CRON_PRESETS = [
  { label: "每小时", cron: "0 * * * *" },
  { label: "每天 03:00", cron: "0 3 * * *" },
  { label: "每周一 03:00", cron: "0 3 * * 1" },
] as const;
const DEFAULT_FULL_REFRESH_CRON = "0 3 * * 0";
const FULL_REFRESH_CRON_PRESETS = [
  { label: "每周日 03:00", cron: DEFAULT_FULL_REFRESH_CRON },
  { label: "每月 1 日 03:00", cron: "0 3 1 * *" },
] as const;

type ScheduleMode = "consolidation" | "cron" | "manual";
type TriBoolChoice = "default" | "true" | "false";

export function downloadMarkdownFile(filename: string, content: string): void {
  const safeName = filename.replace(/[/\\:*?"<>|]/gu, "_").trim() || "page";
  const blob = new Blob([content], { type: "text/markdown;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = safeName.endsWith(".md") ? safeName : `${safeName}.md`;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function formatShortTimestamp(iso: string | null | undefined): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function triBoolFromNullable(value: boolean | null | undefined): TriBoolChoice {
  if (value === true) return "true";
  if (value === false) return "false";
  return "default";
}

function nullableFromTriBool(choice: TriBoolChoice): boolean | null {
  if (choice === "true") return true;
  if (choice === "false") return false;
  return null;
}

function parseOptionalIntInput(
  raw: string,
  label: string,
  min: number,
  max: number,
):
  | { readonly ok: true; readonly value: number | null }
  | { readonly ok: false; readonly error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: null };
  if (!/^\d+$/u.test(trimmed)) {
    return { ok: false, error: `${label} 必须是整数` };
  }
  const num = Number.parseInt(trimmed, 10);
  if (!Number.isInteger(num) || num < min || num > max) {
    return { ok: false, error: `${label} 需在 ${String(min)} 到 ${String(max)} 之间` };
  }
  return { ok: true, value: num };
}

const TAGS_MATCH_VALUES: readonly HindsightTagsMatch[] = [
  "any",
  "all",
  "any_strict",
  "all_strict",
  "exact",
];

function validateTagGroupNode(
  value: unknown,
  path: string,
  depth: number,
):
  | { readonly ok: true; readonly node: HindsightTagGroupData }
  | { readonly ok: false; readonly error: string } {
  if (depth > 16) {
    return { ok: false, error: `${path} 嵌套层数不能超过 16 层` };
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { ok: false, error: `${path} 必须是对象` };
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length === 0) {
    return { ok: false, error: `${path} 不能为空对象` };
  }
  if ("and" in record || "or" in record) {
    const op = "and" in record ? "and" : "or";
    if (keys.length !== 1) {
      return { ok: false, error: `${path} 使用 ${op} 时不能混用其他字段` };
    }
    const list = record[op];
    if (!Array.isArray(list) || list.length === 0) {
      return { ok: false, error: `${path}.${op} 必须是非空数组` };
    }
    const children: HindsightTagGroupData[] = [];
    for (let idx = 0; idx < list.length; idx += 1) {
      const checked = validateTagGroupNode(list[idx], `${path}.${op}[${String(idx)}]`, depth + 1);
      if (!checked.ok) return checked;
      children.push(checked.node);
    }
    return {
      ok: true,
      node: op === "and" ? { and: children } : { or: children },
    };
  }
  if ("not" in record) {
    if (keys.length !== 1) {
      return { ok: false, error: `${path} 使用 not 时不能混用其他字段` };
    }
    const checked = validateTagGroupNode(record.not, `${path}.not`, depth + 1);
    if (!checked.ok) return checked;
    return { ok: true, node: { not: checked.node } };
  }
  if ("tags" in record) {
    for (const key of keys) {
      if (key !== "tags" && key !== "match" && key !== "resolve") {
        return { ok: false, error: `${path} 包含不支持的字段 ${key}` };
      }
    }
    if (!Array.isArray(record.tags)) {
      return { ok: false, error: `${path}.tags 必须是字符串数组` };
    }
    const tags: string[] = [];
    for (const item of record.tags) {
      if (typeof item !== "string") {
        return { ok: false, error: `${path}.tags 只能包含字符串` };
      }
      const trimmed = item.trim();
      if (trimmed && !tags.includes(trimmed)) tags.push(trimmed);
    }
    if (tags.length === 0) {
      return { ok: false, error: `${path}.tags 至少需要一个非空标签` };
    }
    let match: HindsightTagsMatch | undefined;
    if (record.match !== undefined) {
      if (
        typeof record.match !== "string" ||
        !(TAGS_MATCH_VALUES as readonly string[]).includes(record.match)
      ) {
        return { ok: false, error: `${path}.match 取值无效` };
      }
      match = record.match as HindsightTagsMatch;
    }
    let resolve: "exact" | "fuzzy" | undefined;
    if (record.resolve !== undefined) {
      if (record.resolve !== "exact" && record.resolve !== "fuzzy") {
        return { ok: false, error: `${path}.resolve 必须是 exact 或 fuzzy` };
      }
      resolve = record.resolve;
    }
    return {
      ok: true,
      node: {
        tags,
        ...(match !== undefined ? { match } : {}),
        ...(resolve !== undefined ? { resolve } : {}),
      },
    };
  }
  return {
    ok: false,
    error: `${path} 需为 { tags, match?, resolve? } 或 { and } / { or } / { not }`,
  };
}

function parseOptionalTagGroupsInput(
  raw: string,
):
  | { readonly ok: true; readonly value: readonly HindsightTagGroupData[] | null }
  | { readonly ok: false; readonly error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: null };
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { ok: false, error: "标签组合过滤必须是合法 JSON 数组" };
  }
  if (!Array.isArray(parsed)) {
    return { ok: false, error: "标签组合过滤必须是 JSON 数组" };
  }
  if (parsed.length === 0) return { ok: true, value: null };
  const groups: HindsightTagGroupData[] = [];
  for (let idx = 0; idx < parsed.length; idx += 1) {
    const checked = validateTagGroupNode(parsed[idx], `标签组合过滤[${String(idx)}]`, 0);
    if (!checked.ok) return checked;
    groups.push(checked.node);
  }
  return { ok: true, value: groups };
}

function parseOptionalResponseSchemaInput(
  raw: string,
):
  | { readonly ok: true; readonly value: Readonly<Record<string, unknown>> | null }
  | { readonly ok: false; readonly error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: null };
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { ok: false, error: "结构化输出 Schema 必须是合法 JSON 对象" };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { ok: false, error: "结构化输出 Schema 必须是 JSON 对象" };
  }
  return { ok: true, value: parsed as Readonly<Record<string, unknown>> };
}

function UnifiedDiffView({ diff }: { readonly diff: string }) {
  const lines = diff.split("\n");
  return (
    <div
      data-custom-page-preview-diff="true"
      className="max-h-72 overflow-auto rounded-md border border-border/60 bg-background font-mono text-sm leading-6"
    >
      {lines.map((line, index) => {
        const key = `${String(index)}:${line.slice(0, 24)}`;
        if (line.startsWith("@@")) {
          return (
            <div
              key={key}
              className="select-none bg-secondary/60 px-3 py-0.5 text-muted-foreground"
            >
              {line}
            </div>
          );
        }
        if (line.startsWith("+")) {
          return (
            <div
              key={key}
              className="whitespace-pre-wrap break-words bg-diff-addition/15 px-3 py-0.5 text-diff-addition-foreground"
            >
              {line}
            </div>
          );
        }
        if (line.startsWith("-")) {
          return (
            <div
              key={key}
              className="whitespace-pre-wrap break-words bg-diff-deletion/15 px-3 py-0.5 text-diff-deletion-foreground"
            >
              {line}
            </div>
          );
        }
        return (
          <div key={key} className="whitespace-pre-wrap break-words px-3 py-0.5 text-foreground/85">
            {line}
          </div>
        );
      })}
    </div>
  );
}

interface ProjectCustomPageViewDialogProps {
  readonly environmentId: string;
  readonly bankId: string;
  readonly workspaceRoot: string;
  readonly pageId: string;
  readonly initialName: string;
  readonly canOperate: boolean;
  readonly folderOptions: readonly FolderOption[];
  readonly onClose: () => void;
  readonly onMutated: () => void;
}

export function ProjectCustomPageViewDialog({
  environmentId,
  bankId,
  workspaceRoot,
  pageId,
  initialName,
  canOperate,
  folderOptions,
  onClose,
  onMutated,
}: ProjectCustomPageViewDialogProps) {
  const [reloadNonce, setReloadNonce] = useState(0);
  const requestKey = `${environmentId}\0${bankId}\0${workspaceRoot}\0${pageId}\0${String(reloadNonce)}`;
  const [loadState, setLoadState] = useState<{
    readonly key: string;
    readonly detail: ProjectCustomPageDetailData | null;
    readonly error: string | null;
  } | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [metaOpen, setMetaOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshNotice, setRefreshNotice] = useState<string | null>(null);
  const [openMenu, setOpenMenu] = useState<"none" | "refresh" | "download">("none");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [editMode, setEditMode] = useState<"none" | "default" | "capacity">("none");

  const [dryRunning, setDryRunning] = useState(false);
  const [dryRunElapsedSec, setDryRunElapsedSec] = useState(0);
  const [dryRunResult, setDryRunResult] = useState<ProjectCustomPagePreviewResponseData | null>(
    null,
  );
  const [dryRunError, setDryRunError] = useState<string | null>(null);
  const dryRunAbortRef = useRef<AbortController | null>(null);
  const menuContainerRef = useRef<HTMLDivElement | null>(null);

  const loading = loadState === null || loadState.key !== requestKey;
  const detail = loadState?.key === requestKey ? loadState.detail : null;
  const error = actionError ?? (loadState?.key === requestKey ? loadState.error : null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads full custom page markdown and metadata from sidecar when dialog opens or reloads
  useEffect(() => {
    const controller = new AbortController();
    void fetchProjectCustomPage({
      environmentId,
      bankId,
      workspaceRoot,
      pageId,
      signal: controller.signal,
    })
      .then((loaded) => {
        if (controller.signal.aborted) return;
        setLoadState({
          key: requestKey,
          detail: loaded,
          error: null,
        });
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        if (err instanceof DOMException && err.name === "AbortError") return;
        setLoadState({
          key: requestKey,
          detail: null,
          error: err instanceof Error ? err.message : "读取页面详情失败。",
        });
      });
    return () => {
      controller.abort();
    };
  }, [environmentId, bankId, workspaceRoot, pageId, requestKey]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes open refresh/download action menu when clicking outside
  useEffect(() => {
    if (openMenu === "none") return;
    const handleClickOutside = (event: MouseEvent) => {
      if (!menuContainerRef.current?.contains(event.target as Node)) {
        setOpenMenu("none");
      }
    };
    document.addEventListener("mousedown", handleClickOutside);
    return () => {
      document.removeEventListener("mousedown", handleClickOutside);
    };
  }, [openMenu]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- updates live elapsed timer while dry-run refresh preview is running
  useEffect(() => {
    if (!dryRunning) return;
    const startedAt = Date.now();
    const timer = window.setInterval(() => {
      setDryRunElapsedSec(Math.max(1, Math.floor((Date.now() - startedAt) / 1000)));
    }, 500);
    return () => {
      window.clearInterval(timer);
    };
  }, [dryRunning]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- aborts any in-flight dry-run preview request when the view dialog unmounts
  useEffect(
    () => () => {
      dryRunAbortRef.current?.abort();
      dryRunAbortRef.current = null;
    },
    [],
  );

  const handleStopDryRun = () => {
    dryRunAbortRef.current?.abort();
    dryRunAbortRef.current = null;
    setDryRunning(false);
  };

  if (editMode !== "none" && detail) {
    return (
      <ProjectCustomPageFormDialog
        mode="edit"
        environmentId={environmentId}
        bankId={bankId}
        workspaceRoot={workspaceRoot}
        folderOptions={folderOptions}
        initial={{
          pageId: detail.id,
          mentalModelId: detail.mentalModelId,
          name: detail.name,
          parentId: detail.parentId,
          sourceQuery: detail.sourceQuery,
          consultScenario: detail.consultScenario,
          ...(detail.globalConsult !== undefined ? { globalConsult: detail.globalConsult } : {}),
          tags: detail.tags,
          ...(detail.maxTokens !== null ? { maxTokens: detail.maxTokens } : {}),
          ...(detail.trigger ? { trigger: detail.trigger } : {}),
        }}
        initialFocusMaxTokens={editMode === "capacity"}
        onClose={() => setEditMode("none")}
        onSaved={() => {
          setEditMode("none");
          setActionError(null);
          setReloadNonce((n) => n + 1);
          onMutated();
        }}
      />
    );
  }

  const handleRefresh = async (mode: "full" | null) => {
    if (!canOperate || refreshing || !detail) return;
    setOpenMenu("none");
    setRefreshing(true);
    setActionError(null);
    setRefreshNotice(null);
    try {
      await refreshProjectCustomPage({
        environmentId,
        bankId,
        workspaceRoot,
        pageId: detail.id,
        ...(detail.mentalModelId ? { mentalModelId: detail.mentalModelId } : {}),
        mode,
      });
      setRefreshNotice(
        mode === "full"
          ? "已提交立即完整刷新，稍后可刷新查看最新正文"
          : "已提交手动刷新，稍后可刷新查看最新正文",
      );
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "提交刷新失败。");
    }
    setRefreshing(false);
  };

  const handleDryRun = async () => {
    if (dryRunning || !detail) return;
    setOpenMenu("none");
    dryRunAbortRef.current?.abort();
    const controller = new AbortController();
    dryRunAbortRef.current = controller;
    setDryRunning(true);
    setDryRunElapsedSec(0);
    setDryRunError(null);
    try {
      const result = await previewProjectCustomPage({
        environmentId,
        bankId,
        workspaceRoot,
        pageId: detail.id,
        ...(detail.mentalModelId ? { mentalModelId: detail.mentalModelId } : {}),
        name: detail.name,
        sourceQuery: detail.sourceQuery,
        ...(detail.maxTokens !== null ? { maxTokens: detail.maxTokens } : {}),
        dryRunOnly: true,
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      setDryRunResult(result);
      setDryRunning(false);
    } catch (err) {
      if (controller.signal.aborted) return;
      if (err instanceof DOMException && err.name === "AbortError") return;
      setDryRunError(err instanceof Error ? err.message : "试运行演练失败。");
      setDryRunning(false);
    }
  };

  const handleDelete = async () => {
    if (!canOperate || deleting || !detail) return;
    setDeleting(true);
    setActionError(null);
    try {
      await deleteProjectCustomPage({
        environmentId,
        bankId,
        workspaceRoot,
        pageId: detail.id,
        name: detail.name,
      });
      onMutated();
      onClose();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "删除页面失败。");
      setDeleting(false);
    }
  };

  const title = detail?.name ?? initialName;
  const updatedText = detail?.lastRefreshedAt
    ? `更新于 ${formatShortTimestamp(detail.lastRefreshedAt)}`
    : "尚未生成";
  const dryRunCapacityPercent =
    dryRunResult &&
    typeof dryRunResult.capacityRatio === "number" &&
    Number.isFinite(dryRunResult.capacityRatio)
      ? Math.round(dryRunResult.capacityRatio * 100)
      : null;

  return createPortal(
    <div
      data-custom-page-dialog="view"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          handleStopDryRun();
          onClose();
        }
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          if (openMenu !== "none") {
            setOpenMenu("none");
            return;
          }
          handleStopDryRun();
          onClose();
        }
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className="flex h-[min(88dvh,800px)] w-full max-w-3xl animate-step-in flex-col overflow-hidden rounded-xl border border-border bg-card text-card-foreground shadow-xl"
      >
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <h2 className="truncate text-base font-semibold text-foreground">{title}</h2>
            {detail?.folderPath ? (
              <span className="shrink-0 rounded bg-secondary px-2 py-0.5 text-xs text-muted-foreground">
                {detail.folderPath}
              </span>
            ) : null}
          </div>
          <div ref={menuContainerRef} className="flex shrink-0 items-center gap-1">
            {detail ? (
              <>
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  disabled={dryRunning}
                  onClick={() => void handleDryRun()}
                >
                  {dryRunning ? (
                    <Spinner className="size-3.5" />
                  ) : (
                    <FlaskConicalIcon className="size-3.5" />
                  )}
                  试运行演练
                </Button>

                <div className="relative">
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    aria-haspopup="menu"
                    aria-expanded={openMenu === "download"}
                    onClick={() =>
                      setOpenMenu((prev) => (prev === "download" ? "none" : "download"))
                    }
                  >
                    <DownloadIcon className="size-3.5" />
                    下载
                    <ChevronDownIcon className="size-3" />
                  </Button>
                  {openMenu === "download" ? (
                    <div
                      role="menu"
                      aria-label="下载格式"
                      className="absolute right-0 top-full z-30 mt-1 min-w-40 rounded-lg border border-border bg-popover p-1 text-sm text-popover-foreground shadow-lg"
                    >
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setOpenMenu("none");
                          downloadMarkdownFile(detail.name, detail.markdown || detail.body);
                        }}
                        className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left hover:bg-accent"
                      >
                        <FileTextIcon className="size-3.5 text-muted-foreground" />
                        下载 Markdown
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setOpenMenu("none");
                          exportPageAsPdf({
                            title: detail.name,
                            updatedAt: formatShortTimestamp(detail.lastRefreshedAt) || null,
                            markdown: detail.body || detail.markdown,
                          });
                        }}
                        className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left hover:bg-accent"
                      >
                        <FileDownIcon className="size-3.5 text-muted-foreground" />
                        下载 PDF
                      </button>
                    </div>
                  ) : null}
                </div>

                <div className="relative">
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    disabled={!canOperate || refreshing}
                    aria-haspopup="menu"
                    aria-expanded={openMenu === "refresh"}
                    onClick={() => setOpenMenu((prev) => (prev === "refresh" ? "none" : "refresh"))}
                  >
                    {refreshing ? (
                      <Spinner className="size-3.5" />
                    ) : (
                      <RefreshCwIcon className="size-3.5" />
                    )}
                    刷新
                    <ChevronDownIcon className="size-3" />
                  </Button>
                  {openMenu === "refresh" ? (
                    <div
                      role="menu"
                      aria-label="刷新方式"
                      className="absolute right-0 top-full z-30 mt-1 min-w-44 rounded-lg border border-border bg-popover p-1 text-sm text-popover-foreground shadow-lg"
                    >
                      <button
                        type="button"
                        role="menuitem"
                        disabled={!canOperate || refreshing}
                        onClick={() => void handleRefresh(null)}
                        className="flex w-full flex-col rounded-md px-2.5 py-1.5 text-left hover:bg-accent"
                      >
                        <span className="font-medium text-foreground">手动刷新</span>
                        <span className="text-xs text-muted-foreground">按页面配置刷新</span>
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        disabled={!canOperate || refreshing}
                        onClick={() => void handleRefresh("full")}
                        className="flex w-full flex-col rounded-md px-2.5 py-1.5 text-left hover:bg-accent"
                      >
                        <span className="font-medium text-foreground">立即完整刷新</span>
                        <span className="text-xs text-muted-foreground">忽略增量从头重写</span>
                      </button>
                    </div>
                  ) : null}
                </div>

                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  disabled={!canOperate}
                  onClick={() => {
                    setOpenMenu("none");
                    setEditMode("default");
                  }}
                >
                  <PencilIcon className="size-3.5" />
                  编辑
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  disabled={!canOperate || deleting}
                  onClick={() => {
                    setOpenMenu("none");
                    setConfirmDelete(true);
                  }}
                >
                  <Trash2Icon className="size-3.5 text-destructive" />
                  删除
                </Button>
              </>
            ) : null}
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              onClick={() => {
                handleStopDryRun();
                onClose();
              }}
              aria-label="关闭"
            >
              <XIcon className="size-4" />
            </Button>
          </div>
        </div>

        {confirmDelete && detail ? (
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-destructive/30 bg-destructive/10 px-4 py-2.5 text-sm">
            <span className="text-destructive">确认删除「{detail.name}」？此操作不可撤销。</span>
            <div className="flex shrink-0 items-center gap-1.5">
              <Button
                type="button"
                size="xs"
                variant="ghost"
                disabled={deleting}
                onClick={() => setConfirmDelete(false)}
              >
                取消
              </Button>
              <Button
                type="button"
                size="xs"
                variant="destructive"
                disabled={deleting}
                onClick={() => void handleDelete()}
              >
                {deleting ? <Spinner className="size-3" /> : null}
                确认删除
              </Button>
            </div>
          </div>
        ) : null}

        {refreshNotice ? (
          <div
            role="status"
            className="flex shrink-0 items-center justify-between gap-2 border-b border-border/60 bg-secondary/40 px-4 py-2 text-sm text-foreground/85"
          >
            <span>{refreshNotice}</span>
            <button
              type="button"
              onClick={() => setReloadNonce((n) => n + 1)}
              className="font-medium text-primary hover:underline"
            >
              重新加载
            </button>
          </div>
        ) : null}

        {error ? (
          <div
            role="alert"
            className="mx-4 mt-3 flex items-center justify-between gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive"
          >
            <div className="flex min-w-0 items-center gap-2">
              <AlertCircleIcon className="size-4 shrink-0" />
              <span className="truncate">{error}</span>
            </div>
            <button
              type="button"
              onClick={() => setReloadNonce((n) => n + 1)}
              className="shrink-0 font-medium hover:underline"
            >
              重试
            </button>
          </div>
        ) : null}

        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
          {loading ? (
            <div className="flex items-center justify-center py-16">
              <Spinner className="size-5" />
            </div>
          ) : detail ? (
            <div className="space-y-3.5">
              <div className="flex flex-wrap items-center gap-2.5 text-sm text-muted-foreground">
                <span className="tabular-nums text-foreground/85">{updatedText}</span>
                {detail.isStale ? (
                  <span className="rounded bg-warning/15 px-2 py-0.5 text-xs font-medium text-warning-foreground">
                    已过期
                  </span>
                ) : (
                  <span className="rounded bg-secondary px-2 py-0.5 text-xs text-foreground/80">
                    最新
                  </span>
                )}
                {detail.lastRefreshFailedAt ? (
                  <span className="rounded bg-destructive/15 px-2 py-0.5 text-xs text-destructive">
                    上次刷新失败
                  </span>
                ) : null}
                {detail.trigger?.refreshAfterConsolidation ? (
                  <span className="rounded bg-secondary px-2 py-0.5 text-xs text-foreground/80">
                    有新记忆时刷新
                  </span>
                ) : detail.refreshCron ? (
                  <span className="font-mono text-xs tabular-nums text-foreground/80">
                    周期 {detail.refreshCron}
                  </span>
                ) : (
                  <span className="rounded bg-secondary px-2 py-0.5 text-xs text-muted-foreground">
                    仅手动刷新
                  </span>
                )}
                {typeof detail.documentTokens === "number" &&
                typeof detail.maxTokens === "number" &&
                detail.maxTokens > 0 ? (
                  <span
                    data-page-token-usage="true"
                    className="font-mono text-xs tabular-nums text-foreground/85"
                  >
                    {detail.documentTokens.toLocaleString("en-US")} /{" "}
                    {detail.maxTokens.toLocaleString("en-US")} tokens
                  </span>
                ) : null}
              </div>

              {detail.capacityLevel === "warning" || detail.capacityLevel === "critical" ? (
                <div
                  role="status"
                  data-page-capacity-alert={detail.capacityLevel}
                  className={
                    detail.capacityLevel === "critical"
                      ? "flex items-center justify-between gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-3.5 py-2 text-sm text-destructive"
                      : "flex items-center justify-between gap-2 rounded-md border border-warning/40 bg-warning/15 px-3.5 py-2 text-sm text-warning-foreground"
                  }
                >
                  <span className="min-w-0 leading-relaxed">
                    {detail.deltaOperationsSkippedCount && detail.deltaOperationsSkippedCount > 0
                      ? `接近容量上限（已跳过 ${String(detail.deltaOperationsSkippedCount)} 条增量更新），建议调高最大令牌数或拆分页面`
                      : "接近容量上限，建议调高最大令牌数或拆分页面"}
                  </span>
                  {canOperate ? (
                    <button
                      type="button"
                      onClick={() => setEditMode("capacity")}
                      className="shrink-0 font-medium underline-offset-2 hover:underline"
                    >
                      编辑
                    </button>
                  ) : null}
                </div>
              ) : null}

              {dryRunning || dryRunError || dryRunResult ? (
                <div
                  data-custom-page-dry-run="true"
                  className="space-y-2.5 rounded-lg border border-border/80 bg-secondary/20 p-3.5"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-semibold text-foreground">试运行演练</span>
                      {dryRunning ? (
                        <span className="inline-flex items-center gap-1.5 text-xs tabular-nums text-muted-foreground">
                          <Spinner className="size-3.5" />
                          演练中 {dryRunElapsedSec}s
                        </span>
                      ) : dryRunResult ? (
                        <>
                          {dryRunResult.basedOnCount !== null ? (
                            <span
                              data-dry-run-badge="based-on"
                              className="rounded bg-secondary px-2 py-0.5 text-xs tabular-nums text-foreground/85"
                            >
                              支撑 {dryRunResult.basedOnCount} 条记忆
                            </span>
                          ) : null}
                          {dryRunCapacityPercent !== null ? (
                            <span
                              data-dry-run-badge="capacity"
                              className={
                                dryRunResult.capacityLevel === "critical"
                                  ? "rounded bg-destructive/15 px-2 py-0.5 text-xs font-medium tabular-nums text-destructive"
                                  : dryRunResult.capacityLevel === "warning"
                                    ? "rounded bg-warning/15 px-2 py-0.5 text-xs font-medium tabular-nums text-warning-foreground"
                                    : "rounded bg-secondary px-2 py-0.5 text-xs tabular-nums text-foreground/85"
                              }
                            >
                              候选容量 {dryRunCapacityPercent}%
                            </span>
                          ) : null}
                        </>
                      ) : null}
                    </div>
                    <div className="flex items-center gap-1.5">
                      {dryRunning ? (
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          onClick={handleStopDryRun}
                        >
                          <SquareIcon className="size-3" />
                          停止
                        </Button>
                      ) : (
                        <button
                          type="button"
                          aria-label="收起演练结果"
                          onClick={() => {
                            setDryRunResult(null);
                            setDryRunError(null);
                          }}
                          className="rounded p-0.5 text-muted-foreground hover:text-foreground"
                        >
                          <XIcon className="size-4" />
                        </button>
                      )}
                    </div>
                  </div>

                  {dryRunError ? (
                    <div
                      role="alert"
                      className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive"
                    >
                      {dryRunError}
                    </div>
                  ) : null}

                  {dryRunResult && !dryRunning ? (
                    <div className="space-y-2">
                      {dryRunResult.warnings.length > 0 ? (
                        <div className="space-y-1">
                          {dryRunResult.warnings.map((warning) => (
                            <div
                              key={warning}
                              className="rounded bg-warning/15 px-3 py-1.5 text-sm text-warning-foreground"
                            >
                              {warning}
                            </div>
                          ))}
                        </div>
                      ) : null}
                      {dryRunResult.mode === "edit-diff" && dryRunResult.diff.trim().length > 0 ? (
                        <UnifiedDiffView diff={dryRunResult.diff} />
                      ) : (
                        <div className="rounded-md border border-border/50 bg-background px-3 py-2 text-sm text-muted-foreground">
                          正文无变化
                        </div>
                      )}
                    </div>
                  ) : null}
                </div>
              ) : null}

              <div className="rounded-lg border border-border/70 bg-secondary/20 px-3.5 py-2.5">
                <button
                  type="button"
                  aria-expanded={metaOpen}
                  onClick={() => setMetaOpen((prev) => !prev)}
                  className="inline-flex items-center gap-1.5 text-sm font-medium text-foreground/85 hover:text-foreground"
                >
                  {metaOpen ? (
                    <ChevronUpIcon className="size-4" />
                  ) : (
                    <ChevronDownIcon className="size-4" />
                  )}
                  源查询与查阅场景
                </button>
                {metaOpen ? (
                  <div className="mt-2.5 space-y-3 border-t border-border/50 pt-2.5 text-sm leading-relaxed">
                    <div>
                      <div className="mb-1 text-xs font-medium text-foreground/75">源查询</div>
                      <p className="whitespace-pre-wrap break-words text-foreground">
                        {detail.sourceQuery || "未配置"}
                      </p>
                    </div>
                    {detail.consultScenario ? (
                      <div>
                        <div className="mb-1 text-xs font-medium text-foreground/75">
                          自动查阅场景
                        </div>
                        <p className="text-foreground">{detail.consultScenario}</p>
                      </div>
                    ) : null}
                    {detail.tags.length > 0 ? (
                      <div>
                        <div className="mb-1 text-xs font-medium text-foreground/75">标签</div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          {detail.tags.map((tag) => (
                            <span
                              key={tag}
                              className="rounded bg-secondary px-2 py-0.5 text-xs text-foreground/85"
                            >
                              #{tag}
                            </span>
                          ))}
                        </div>
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </div>

              {detail.body.trim().length > 0 ? (
                <div className="pt-1">
                  <SkillMarkdownView markdown={detail.body} />
                </div>
              ) : (
                <div className="flex flex-col items-center justify-center gap-2.5 py-12 text-sm text-muted-foreground">
                  <span>尚未生成正文</span>
                  {canOperate ? (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={refreshing}
                      onClick={() => void handleRefresh("full")}
                    >
                      {refreshing ? <Spinner className="size-3" /> : null}
                      立即完整刷新
                    </Button>
                  ) : null}
                </div>
              )}
            </div>
          ) : null}
        </div>
      </div>
    </div>,
    document.body,
  );
}

const CREATE_NEW_FOLDER_SENTINEL = "__create_folder__";

interface ProjectCustomPageFormDialogProps {
  readonly mode: "create" | "edit";
  readonly environmentId: string;
  readonly bankId: string;
  readonly workspaceRoot: string;
  readonly folderOptions: readonly FolderOption[];
  readonly initial?: {
    readonly pageId?: string;
    readonly mentalModelId?: string | null;
    readonly name?: string;
    readonly parentId?: string | null;
    readonly sourceQuery?: string;
    readonly consultScenario?: string;
    readonly globalConsult?: boolean;
    readonly tags?: readonly string[];
    readonly maxTokens?: number;
    readonly trigger?: HindsightPageTriggerData | null;
  };
  readonly initialFocusMaxTokens?: boolean;
  readonly initialTriggerDirty?: boolean;
  readonly initialPreviewResult?: ProjectCustomPagePreviewResponseData | null;
  readonly initialNewFolderName?: string | null;
  readonly onClose: () => void;
  readonly onSaved?: (result?: {
    readonly pageId?: string;
    readonly name?: string;
    readonly parentId?: string | null;
  }) => void | Promise<void>;
}

function initialScheduleMode(
  mode: "create" | "edit",
  trigger?: HindsightPageTriggerData | null,
): ScheduleMode {
  if (trigger?.refreshAfterConsolidation === true) return "consolidation";
  if (trigger?.refreshCron) return "cron";
  if (mode === "create") return "cron";
  return "manual";
}

export function ProjectCustomPageFormDialog({
  mode,
  environmentId,
  bankId,
  workspaceRoot,
  folderOptions,
  initial,
  initialFocusMaxTokens = false,
  initialTriggerDirty = false,
  initialPreviewResult = null,
  initialNewFolderName = null,
  onClose,
  onSaved,
}: ProjectCustomPageFormDialogProps) {
  const trimmedNewFolderName =
    !initial?.parentId && initialNewFolderName?.trim() ? initialNewFolderName.trim() : null;
  const initialTrigger = initial?.trigger ?? null;
  const maxTokensInputRef = useRef<HTMLInputElement | null>(null);

  const [activeTab, setActiveTab] = useState<"overview" | "options">("overview");
  const [name, setName] = useState(initial?.name ?? "");
  const [parentId, setParentId] = useState(
    initial?.parentId ?? (trimmedNewFolderName ? CREATE_NEW_FOLDER_SENTINEL : ""),
  );
  const [sourceQuery, setSourceQuery] = useState(initial?.sourceQuery ?? "");
  const [consultScenario, setConsultScenario] = useState(initial?.consultScenario ?? "");
  const [globalConsult, setGlobalConsult] = useState(initial?.globalConsult === true);
  const [maxTokensText, setMaxTokensText] = useState(String(initial?.maxTokens ?? 4096));

  // Trigger / Options state
  const [triggerDirty, setTriggerDirty] = useState(initialTriggerDirty);
  const [scheduleMode, setScheduleMode] = useState<ScheduleMode>(() =>
    initialScheduleMode(mode, initialTrigger),
  );
  const [refreshCron, setRefreshCron] = useState(initialTrigger?.refreshCron ?? "");
  const [minRefreshIntervalText, setMinRefreshIntervalText] = useState(
    initialTrigger?.minRefreshIntervalSeconds != null
      ? String(initialTrigger.minRefreshIntervalSeconds)
      : "",
  );
  const [rewriteMode, setRewriteMode] = useState<HindsightPageTriggerMode>(
    initialTrigger?.mode === "full" ? "full" : "delta",
  );
  const [fullRefreshEnabled, setFullRefreshEnabled] = useState(
    mode === "create"
      ? initialTrigger?.fullRefreshCron !== null && initialTrigger?.fullRefreshCron !== ""
      : Boolean(initialTrigger?.fullRefreshCron),
  );
  const [fullRefreshCron, setFullRefreshCron] = useState(
    initialTrigger?.fullRefreshCron && initialTrigger.fullRefreshCron.trim().length > 0
      ? initialTrigger.fullRefreshCron
      : DEFAULT_FULL_REFRESH_CRON,
  );
  const [tags, setTags] = useState<string[]>(() => [...(initial?.tags ?? [])]);
  const [factTypes, setFactTypes] = useState<HindsightFactType[]>(() =>
    initialTrigger?.factTypes && initialTrigger.factTypes.length > 0
      ? [...initialTrigger.factTypes]
      : [...FACT_TYPES],
  );
  const [excludeMentalModels, setExcludeMentalModels] = useState(
    initialTrigger?.excludeMentalModels === true,
  );
  const [tagsMatch, setTagsMatch] = useState<HindsightTagsMatch | "">(
    initialTrigger?.tagsMatch ?? (mode === "create" ? "all" : ""),
  );

  // Advanced trigger options (collapsed by default)
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [excludeMentalModelIds, setExcludeMentalModelIds] = useState<string[]>(() => [
    ...(initialTrigger?.excludeMentalModelIds ?? []),
  ]);
  const [includeChunks, setIncludeChunks] = useState<TriBoolChoice>(() =>
    triBoolFromNullable(initialTrigger?.includeChunks),
  );
  const [budget, setBudget] = useState<HindsightBudget | "">(initialTrigger?.budget ?? "");
  const [recallMaxTokensText, setRecallMaxTokensText] = useState(
    initialTrigger?.recallMaxTokens != null ? String(initialTrigger.recallMaxTokens) : "",
  );
  const [recallChunksMaxTokensText, setRecallChunksMaxTokensText] = useState(
    initialTrigger?.recallChunksMaxTokens != null
      ? String(initialTrigger.recallChunksMaxTokens)
      : "",
  );
  const [observationsMaxTokensText, setObservationsMaxTokensText] = useState(
    initialTrigger?.reflectSearchObservationsMaxTokens != null
      ? String(initialTrigger.reflectSearchObservationsMaxTokens)
      : "",
  );
  const [observationsIncludeEntities, setObservationsIncludeEntities] = useState<TriBoolChoice>(
    () => triBoolFromNullable(initialTrigger?.reflectSearchObservationsIncludeEntities),
  );
  const [tagGroupsText, setTagGroupsText] = useState(() =>
    initialTrigger?.tagGroups && initialTrigger.tagGroups.length > 0
      ? JSON.stringify(initialTrigger.tagGroups, null, 2)
      : "",
  );
  const [responseSchemaText, setResponseSchemaText] = useState(() =>
    initialTrigger?.responseSchema ? JSON.stringify(initialTrigger.responseSchema, null, 2) : "",
  );
  const [keepTrace, setKeepTrace] = useState(initialTrigger?.keepTrace === true);

  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [previewing, setPreviewing] = useState(false);
  const [previewElapsedSec, setPreviewElapsedSec] = useState(0);
  const [previewResult, setPreviewResult] = useState<ProjectCustomPagePreviewResponseData | null>(
    initialPreviewResult,
  );
  const [previewError, setPreviewError] = useState<string | null>(null);
  const previewAbortRef = useRef<AbortController | null>(null);

  const { data: bankOptions, loading: bankOptionsLoading } = useMemoryBankOptions(
    environmentId,
    bankId,
    activeTab === "options",
  );

  const tagSelectOptions: SearchableMultiSelectOption[] = (bankOptions?.tags ?? []).map((item) => ({
    value: item.tag,
    label: item.tag,
    count: item.count,
  }));

  const currentMentalModelId = initial?.mentalModelId ?? null;
  const mentalModelSelectOptions: SearchableMultiSelectOption[] = (bankOptions?.mentalModels ?? [])
    .filter((model) => !currentMentalModelId || model.id !== currentMentalModelId)
    .map((model) => ({
      value: model.id,
      label: model.name,
      sublabel: model.id,
      badge: model.isPage ? "页面" : "心智模型",
    }));

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- focuses max tokens input when opened from a capacity alert
  useEffect(() => {
    if (!initialFocusMaxTokens) return;
    maxTokensInputRef.current?.focus();
    maxTokensInputRef.current?.select();
  }, [initialFocusMaxTokens]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- updates live elapsed timer while preview request is running
  useEffect(() => {
    if (!previewing) return;
    const startedAt = Date.now();
    const timer = window.setInterval(() => {
      setPreviewElapsedSec(Math.max(1, Math.floor((Date.now() - startedAt) / 1000)));
    }, 500);
    return () => {
      window.clearInterval(timer);
    };
  }, [previewing]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- aborts any in-flight preview request when the dialog unmounts
  useEffect(
    () => () => {
      previewAbortRef.current?.abort();
      previewAbortRef.current = null;
    },
    [],
  );

  const handleStopPreview = () => {
    previewAbortRef.current?.abort();
    previewAbortRef.current = null;
    setPreviewing(false);
  };

  const handleClose = () => {
    if (saving) return;
    handleStopPreview();
    onClose();
  };

  const toggleFactType = (ft: HindsightFactType) => {
    setTriggerDirty(true);
    setFactTypes((prev) => {
      if (prev.includes(ft)) {
        if (prev.length <= 1) return prev;
        return prev.filter((item) => item !== ft);
      }
      return [...prev, ft];
    });
  };

  const validateAndBuildPreviewTrigger = ():
    | { readonly ok: true; readonly trigger: HindsightPageTriggerData }
    | { readonly ok: false; readonly error: string } => {
    const obsMaxParsed = parseOptionalIntInput(
      observationsMaxTokensText,
      "观察检索最大 token 数",
      1,
      1_000_000,
    );
    if (!obsMaxParsed.ok) return obsMaxParsed;

    const tagGroupsParsed = parseOptionalTagGroupsInput(tagGroupsText);
    if (!tagGroupsParsed.ok) return tagGroupsParsed;

    const responseSchemaParsed = parseOptionalResponseSchemaInput(responseSchemaText);
    if (!responseSchemaParsed.ok) return responseSchemaParsed;

    return {
      ok: true,
      trigger: {
        factTypes,
        tagsMatch: tagsMatch || null,
        tagGroups: tagGroupsParsed.value,
        excludeMentalModels,
        excludeMentalModelIds: excludeMentalModels
          ? []
          : excludeMentalModelIds.length > 0
            ? excludeMentalModelIds
            : null,
        reflectSearchObservationsMaxTokens: obsMaxParsed.value,
        reflectSearchObservationsIncludeEntities: nullableFromTriBool(observationsIncludeEntities),
        budget: budget || null,
        responseSchema: responseSchemaParsed.value,
      },
    };
  };

  const validateAndBuildSubmitTrigger = ():
    | { readonly ok: true; readonly trigger: HindsightPageTriggerData | undefined }
    | { readonly ok: false; readonly error: string; readonly advanced?: boolean } => {
    if (!triggerDirty) {
      return { ok: true, trigger: undefined };
    }

    let resolvedRefreshAfterConsolidation = false;
    let resolvedRefreshCron: string | null | undefined;
    if (scheduleMode === "consolidation") {
      resolvedRefreshAfterConsolidation = true;
      resolvedRefreshCron = null;
    } else if (scheduleMode === "cron") {
      const trimmedCron = refreshCron.trim();
      if (trimmedCron.length > 0) {
        const checked = inspectUtcCron(trimmedCron);
        if (!checked.valid) {
          return { ok: false, error: `定时计划无效：${checked.error}` };
        }
        resolvedRefreshCron = checked.normalized;
      } else if (mode === "edit") {
        return { ok: false, error: "按计划刷新时请填写 5 段 Cron 表达式" };
      } else {
        // Create mode with empty cron lets Sidecar generate default hourly hashed cron.
        resolvedRefreshCron = undefined;
      }
    } else {
      resolvedRefreshAfterConsolidation = false;
      resolvedRefreshCron = null;
    }

    let resolvedFullRefreshCron: string | null = null;
    if (fullRefreshEnabled) {
      const checkedFull = inspectUtcCron(fullRefreshCron);
      if (!checkedFull.valid) {
        return { ok: false, error: `定时完整刷新 Cron 无效：${checkedFull.error}` };
      }
      resolvedFullRefreshCron = checkedFull.normalized;
    }

    const minIntervalParsed = parseOptionalIntInput(
      minRefreshIntervalText,
      "最小刷新间隔",
      0,
      31_536_000,
    );
    if (!minIntervalParsed.ok) return minIntervalParsed;

    const recallMaxParsed = parseOptionalIntInput(
      recallMaxTokensText,
      "召回最大 token 数",
      1,
      1_000_000,
    );
    if (!recallMaxParsed.ok) return { ...recallMaxParsed, advanced: true };

    const recallChunksParsed = parseOptionalIntInput(
      recallChunksMaxTokensText,
      "召回分块最大 token 数",
      1,
      1_000_000,
    );
    if (!recallChunksParsed.ok) return { ...recallChunksParsed, advanced: true };

    const obsMaxParsed = parseOptionalIntInput(
      observationsMaxTokensText,
      "观察检索最大 token 数",
      1,
      1_000_000,
    );
    if (!obsMaxParsed.ok) return { ...obsMaxParsed, advanced: true };

    const tagGroupsParsed = parseOptionalTagGroupsInput(tagGroupsText);
    if (!tagGroupsParsed.ok) return { ...tagGroupsParsed, advanced: true };

    const responseSchemaParsed = parseOptionalResponseSchemaInput(responseSchemaText);
    if (!responseSchemaParsed.ok) return { ...responseSchemaParsed, advanced: true };

    if (factTypes.length === 0) {
      return { ok: false, error: "请至少选择一种事实类型" };
    }

    const trigger: HindsightPageTriggerData = {
      mode: rewriteMode,
      ...(resolvedRefreshCron !== undefined
        ? {
            refreshAfterConsolidation: resolvedRefreshAfterConsolidation,
            refreshCron: resolvedRefreshCron,
          }
        : {}),
      fullRefreshCron: resolvedFullRefreshCron,
      minRefreshIntervalSeconds: minIntervalParsed.value,
      factTypes,
      tagsMatch: tagsMatch || null,
      tagGroups: tagGroupsParsed.value,
      excludeMentalModels,
      excludeMentalModelIds:
        !excludeMentalModels && excludeMentalModelIds.length > 0 ? excludeMentalModelIds : null,
      includeChunks: nullableFromTriBool(includeChunks),
      budget: budget || null,
      recallMaxTokens: recallMaxParsed.value,
      recallChunksMaxTokens: recallChunksParsed.value,
      reflectSearchObservationsMaxTokens: obsMaxParsed.value,
      reflectSearchObservationsIncludeEntities: nullableFromTriBool(observationsIncludeEntities),
      responseSchema: responseSchemaParsed.value,
      keepTrace,
    };

    return { ok: true, trigger };
  };

  const handlePreview = async () => {
    if (saving || previewing) return;
    const trimmedQuery = sourceQuery.trim();
    if (!trimmedQuery) {
      setPreviewError("请输入源查询后再预览");
      return;
    }
    const parsedMaxTokens = Number.parseInt(maxTokensText.trim(), 10);
    if (!Number.isInteger(parsedMaxTokens) || parsedMaxTokens < 256 || parsedMaxTokens > 8192) {
      setPreviewError("最大令牌数需在 256 到 8192 之间");
      return;
    }
    let previewTrigger: HindsightPageTriggerData | undefined;
    if (triggerDirty) {
      const previewTriggerCheck = validateAndBuildPreviewTrigger();
      if (!previewTriggerCheck.ok) {
        setPreviewError(previewTriggerCheck.error);
        return;
      }
      previewTrigger = previewTriggerCheck.trigger;
    }

    previewAbortRef.current?.abort();
    const controller = new AbortController();
    previewAbortRef.current = controller;
    setPreviewing(true);
    setPreviewElapsedSec(0);
    setPreviewError(null);
    setError(null);
    try {
      const result = await previewProjectCustomPage({
        environmentId,
        bankId,
        workspaceRoot,
        ...(mode === "edit" && initial?.pageId ? { pageId: initial.pageId } : {}),
        ...(mode === "edit" && initial?.mentalModelId
          ? { mentalModelId: initial.mentalModelId }
          : {}),
        name: name.trim(),
        sourceQuery: trimmedQuery,
        tags,
        maxTokens: parsedMaxTokens,
        ...(previewTrigger ? { trigger: previewTrigger } : {}),
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      setPreviewResult(result);
      setPreviewing(false);
    } catch (err) {
      if (controller.signal.aborted) return;
      if (err instanceof DOMException && err.name === "AbortError") return;
      setPreviewError(err instanceof Error ? err.message : "预览失败。");
      setPreviewing(false);
    }
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (saving) return;
    const trimmedName = name.trim();
    const trimmedQuery = sourceQuery.trim();
    if (!trimmedName) {
      setActiveTab("overview");
      setError("请输入页面名称");
      return;
    }
    if (!trimmedQuery) {
      setActiveTab("overview");
      setError("请输入源查询");
      return;
    }
    const parsedMaxTokens = Number.parseInt(maxTokensText.trim(), 10);
    if (!Number.isInteger(parsedMaxTokens) || parsedMaxTokens < 256 || parsedMaxTokens > 8192) {
      setActiveTab("overview");
      setError("最大令牌数需在 256 到 8192 之间");
      return;
    }

    const triggerCheck = validateAndBuildSubmitTrigger();
    if (!triggerCheck.ok) {
      setActiveTab("options");
      if (triggerCheck.advanced) setAdvancedOpen(true);
      setError(triggerCheck.error);
      return;
    }

    setSaving(true);
    setError(null);

    try {
      let normalizedParentId: string | null;
      if (parentId === CREATE_NEW_FOLDER_SENTINEL && trimmedNewFolderName) {
        const createdFolder = await createProjectCustomFolder({
          environmentId,
          bankId,
          workspaceRoot,
          name: trimmedNewFolderName,
          parentId: null,
        });
        normalizedParentId = createdFolder.folder.id;
      } else {
        normalizedParentId = parentId.trim().length > 0 ? parentId.trim() : null;
      }

      let savedPageId: string | undefined = initial?.pageId;
      let savedName: string | undefined = trimmedName;
      const trimmedScenario = consultScenario.trim();
      const effectiveGlobalConsult = trimmedScenario.length > 0 ? globalConsult : false;
      if (mode === "create") {
        const created = await createProjectCustomPage({
          environmentId,
          bankId,
          workspaceRoot,
          name: trimmedName,
          sourceQuery: trimmedQuery,
          parentId: normalizedParentId,
          consultScenario: trimmedScenario,
          globalConsult: effectiveGlobalConsult,
          tags,
          maxTokens: parsedMaxTokens,
          ...(triggerCheck.trigger ? { trigger: triggerCheck.trigger } : {}),
        });
        savedPageId = created.page.id;
        savedName = created.page.name;
      } else if (initial?.pageId) {
        const updated = await updateProjectCustomPage({
          environmentId,
          bankId,
          workspaceRoot,
          pageId: initial.pageId,
          ...(initial.name ? { previousName: initial.name } : {}),
          name: trimmedName,
          parentId: normalizedParentId,
          sourceQuery: trimmedQuery,
          consultScenario: trimmedScenario,
          globalConsult: effectiveGlobalConsult,
          tags,
          maxTokens: parsedMaxTokens,
          ...(triggerCheck.trigger ? { trigger: triggerCheck.trigger } : {}),
        });
        savedPageId = updated.page.id;
        savedName = updated.page.name;
      }
      useThreadPinnedPagesStore.getState().notifyBankChanged();
      await onSaved?.({
        ...(savedPageId ? { pageId: savedPageId } : {}),
        ...(savedName ? { name: savedName } : {}),
        parentId: normalizedParentId,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "保存页面失败。");
      setSaving(false);
    }
  };

  const previewCapacityPercent =
    previewResult &&
    typeof previewResult.capacityRatio === "number" &&
    Number.isFinite(previewResult.capacityRatio)
      ? Math.round(previewResult.capacityRatio * 100)
      : null;

  const scheduleCronInspection =
    scheduleMode === "cron" && refreshCron.trim().length > 0 ? inspectUtcCron(refreshCron) : null;
  const fullRefreshCronInspection = fullRefreshEnabled ? inspectUtcCron(fullRefreshCron) : null;

  return createPortal(
    <div
      data-custom-page-dialog={mode}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !saving) handleClose();
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !saving) {
          event.preventDefault();
          handleClose();
        }
      }}
    >
      <form
        role="dialog"
        aria-modal="true"
        aria-label={mode === "create" ? "新建自定义知识页" : "编辑自定义知识页"}
        onSubmit={(event) => void handleSubmit(event)}
        className="flex max-h-[min(90dvh,820px)] w-full max-w-3xl animate-step-in flex-col overflow-hidden rounded-xl border border-border bg-card text-card-foreground shadow-xl"
      >
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-4 py-3">
          <div className="flex items-center gap-3">
            <h2 className="text-base font-semibold">
              {mode === "create" ? "新建页面" : "编辑页面"}
            </h2>
            <div
              role="tablist"
              aria-label="页面配置标签页"
              className="inline-flex items-center gap-1 rounded-lg border border-border bg-secondary/40 p-0.5"
            >
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "overview"}
                data-page-form-tab="overview"
                onClick={() => setActiveTab("overview")}
                className={
                  activeTab === "overview"
                    ? "rounded-md bg-background px-3 py-1 text-sm font-medium text-foreground shadow-2xs"
                    : "rounded-md px-3 py-1 text-sm text-muted-foreground hover:text-foreground"
                }
              >
                概览
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "options"}
                data-page-form-tab="options"
                onClick={() => setActiveTab("options")}
                className={
                  activeTab === "options"
                    ? "rounded-md bg-background px-3 py-1 text-sm font-medium text-foreground shadow-2xs"
                    : "rounded-md px-3 py-1 text-sm text-muted-foreground hover:text-foreground"
                }
              >
                选项
              </button>
            </div>
          </div>
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            disabled={saving}
            onClick={handleClose}
            aria-label="关闭"
          >
            <XIcon className="size-4" />
          </Button>
        </div>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4 text-sm">
          {activeTab === "overview" ? (
            <div className="space-y-4">
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <label
                    htmlFor="custom-page-name"
                    className="block text-sm font-medium text-foreground"
                  >
                    页面名称
                  </label>
                  <Input
                    id="custom-page-name"
                    autoFocus={!initialFocusMaxTokens}
                    value={name}
                    disabled={saving}
                    onChange={(event) => setName(event.currentTarget.value)}
                    placeholder="如：接口与发布规范"
                  />
                </div>

                <div className="space-y-1.5">
                  <label
                    htmlFor="custom-page-folder"
                    className="block text-sm font-medium text-foreground"
                  >
                    所属目录
                  </label>
                  <select
                    id="custom-page-folder"
                    aria-label="所属目录"
                    value={parentId}
                    disabled={saving}
                    onChange={(event) => setParentId(event.currentTarget.value)}
                    className="h-9 w-full rounded-md border border-border bg-background px-3 text-sm text-foreground outline-none focus:border-primary"
                  >
                    <option value="">根目录</option>
                    {trimmedNewFolderName ? (
                      <option value={CREATE_NEW_FOLDER_SENTINEL}>
                        新建文件夹：{trimmedNewFolderName}
                      </option>
                    ) : null}
                    {folderOptions.map((opt) => (
                      <option key={opt.id} value={opt.id}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="custom-page-query"
                  className="block text-sm font-medium text-foreground"
                >
                  源查询
                </label>
                <Textarea
                  id="custom-page-query"
                  rows={4}
                  value={sourceQuery}
                  disabled={saving}
                  onChange={(event) => setSourceQuery(event.currentTarget.value)}
                  placeholder="描述需要自动整理的内容范围与要点…"
                />
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="custom-page-scenario"
                  className="block text-sm font-medium text-foreground"
                >
                  自动查阅场景（选填）
                </label>
                <Input
                  id="custom-page-scenario"
                  value={consultScenario}
                  disabled={saving}
                  onChange={(event) => setConsultScenario(event.currentTarget.value)}
                  placeholder="如：涉及前端页面、弹窗或样式改动"
                />
                {consultScenario.trim().length > 0 ? (
                  <div
                    data-page-global-consult-row="true"
                    className="flex items-center justify-between gap-2 pt-1"
                  >
                    <label
                      htmlFor="custom-page-global-consult"
                      className="cursor-pointer text-xs text-muted-foreground select-none"
                    >
                      同步到全局
                    </label>
                    <Switch
                      id="custom-page-global-consult"
                      size="sm"
                      aria-label="同步到全局"
                      checked={globalConsult}
                      disabled={saving}
                      onCheckedChange={setGlobalConsult}
                    />
                  </div>
                ) : null}
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="custom-page-max-tokens"
                  className="block text-sm font-medium text-foreground"
                >
                  最大令牌数
                </label>
                <div className="flex flex-wrap items-center gap-2">
                  <div className="w-36">
                    <Input
                      ref={maxTokensInputRef}
                      id="custom-page-max-tokens"
                      type="number"
                      min={256}
                      max={8192}
                      value={maxTokensText}
                      disabled={saving}
                      onChange={(event) => setMaxTokensText(event.currentTarget.value)}
                    />
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {TOKEN_PRESETS.map((preset) => {
                      const active = maxTokensText.trim() === String(preset);
                      return (
                        <button
                          key={preset}
                          type="button"
                          disabled={saving}
                          onClick={() => setMaxTokensText(String(preset))}
                          className={
                            active
                              ? "rounded-md border border-primary/50 bg-primary/12 px-2.5 py-1 font-mono text-xs font-medium text-primary"
                              : "rounded-md border border-border bg-secondary/40 px-2.5 py-1 font-mono text-xs text-muted-foreground hover:text-foreground"
                          }
                        >
                          {preset}
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>
            </div>
          ) : (
            <div className="space-y-5">
              {/* 何时刷新 */}
              <section className="space-y-2.5">
                <h3 className="text-sm font-semibold text-foreground">何时刷新</h3>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                  {(
                    [
                      {
                        id: "consolidation" as const,
                        title: "有新记忆时",
                        desc: "记忆整合完成后自动刷新",
                      },
                      {
                        id: "cron" as const,
                        title: "按计划",
                        desc: "按 UTC Cron 定时刷新",
                      },
                      {
                        id: "manual" as const,
                        title: "仅手动",
                        desc: "仅在手动点击刷新时更新",
                      },
                    ] as const
                  ).map((item) => {
                    const active = scheduleMode === item.id;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        data-schedule-mode={item.id}
                        aria-pressed={active}
                        disabled={saving}
                        onClick={() => {
                          setTriggerDirty(true);
                          setScheduleMode(item.id);
                          if (item.id === "cron" && !refreshCron.trim() && mode === "edit") {
                            setRefreshCron("0 3 * * *");
                          }
                        }}
                        className={
                          active
                            ? "flex flex-col rounded-lg border border-primary/60 bg-primary/10 px-3 py-2.5 text-left"
                            : "flex flex-col rounded-lg border border-border bg-background px-3 py-2.5 text-left hover:bg-accent/40"
                        }
                      >
                        <span className="text-sm font-medium text-foreground">{item.title}</span>
                        <span className="mt-0.5 text-xs text-muted-foreground">{item.desc}</span>
                      </button>
                    );
                  })}
                </div>

                {scheduleMode === "cron" ? (
                  <div className="space-y-2 rounded-lg border border-border/70 bg-secondary/20 p-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <Input
                        id="custom-page-refresh-cron"
                        aria-label="定时刷新 Cron 表达式"
                        font="mono"
                        value={refreshCron}
                        disabled={saving}
                        onChange={(event) => {
                          setTriggerDirty(true);
                          setRefreshCron(event.currentTarget.value);
                        }}
                        placeholder={
                          mode === "create" ? "留空则每小时错峰刷新，如 0 3 * * *" : "如 0 3 * * *"
                        }
                        className="min-w-44 flex-1"
                      />
                      <div className="flex flex-wrap items-center gap-1.5">
                        {SCHEDULE_CRON_PRESETS.map((preset) => (
                          <button
                            key={preset.cron}
                            type="button"
                            disabled={saving}
                            onClick={() => {
                              setTriggerDirty(true);
                              setRefreshCron(preset.cron);
                            }}
                            className="rounded-md border border-border bg-background px-2.5 py-1 text-xs text-foreground/85 hover:bg-accent"
                          >
                            {preset.label}
                          </button>
                        ))}
                      </div>
                    </div>
                    {scheduleCronInspection ? (
                      scheduleCronInspection.valid ? (
                        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                          <span className="font-medium text-foreground/85">
                            {scheduleCronInspection.description}
                          </span>
                          {scheduleCronInspection.nextRunText ? (
                            <span className="font-mono tabular-nums">
                              下次：{scheduleCronInspection.nextRunText}
                            </span>
                          ) : null}
                        </div>
                      ) : (
                        <div className="text-xs text-destructive">
                          {scheduleCronInspection.error}
                        </div>
                      )
                    ) : null}
                  </div>
                ) : null}

                <div className="flex flex-wrap items-center gap-2.5 pt-1">
                  <label
                    htmlFor="custom-page-min-interval"
                    className="text-sm font-medium text-foreground"
                  >
                    最小刷新间隔
                  </label>
                  <div className="w-32">
                    <Input
                      id="custom-page-min-interval"
                      type="number"
                      min={0}
                      value={minRefreshIntervalText}
                      disabled={saving}
                      placeholder="继承默认"
                      onChange={(event) => {
                        setTriggerDirty(true);
                        setMinRefreshIntervalText(event.currentTarget.value);
                      }}
                    />
                  </div>
                  <span className="text-sm text-muted-foreground">秒</span>
                </div>
              </section>

              {/* 如何重写 */}
              <section className="space-y-2.5 border-t border-border/60 pt-4">
                <h3 className="text-sm font-semibold text-foreground">如何重写</h3>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  {(
                    [
                      { id: "delta" as const, title: "增量", desc: "只编辑变化部分，保留已有结构" },
                      { id: "full" as const, title: "完全重写", desc: "每次刷新从头重新生成" },
                    ] as const
                  ).map((item) => {
                    const active = rewriteMode === item.id;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        data-rewrite-mode={item.id}
                        aria-pressed={active}
                        disabled={saving}
                        onClick={() => {
                          setTriggerDirty(true);
                          setRewriteMode(item.id);
                        }}
                        className={
                          active
                            ? "flex flex-col rounded-lg border border-primary/60 bg-primary/10 px-3 py-2.5 text-left"
                            : "flex flex-col rounded-lg border border-border bg-background px-3 py-2.5 text-left hover:bg-accent/40"
                        }
                      >
                        <span className="text-sm font-medium text-foreground">{item.title}</span>
                        <span className="mt-0.5 text-xs text-muted-foreground">{item.desc}</span>
                      </button>
                    );
                  })}
                </div>

                <div className="space-y-2 pt-1">
                  <div className="flex items-center justify-between gap-3">
                    <span className="text-sm font-medium text-foreground">定时完整刷新</span>
                    <Switch
                      checked={fullRefreshEnabled}
                      disabled={saving}
                      aria-label="定时完整刷新"
                      onCheckedChange={(checked) => {
                        setTriggerDirty(true);
                        setFullRefreshEnabled(Boolean(checked));
                      }}
                    />
                  </div>
                  {fullRefreshEnabled ? (
                    <div className="space-y-2 rounded-lg border border-border/70 bg-secondary/20 p-3">
                      <div className="flex flex-wrap items-center gap-2">
                        <Input
                          id="custom-page-full-refresh-cron"
                          aria-label="定时完整刷新 Cron 表达式"
                          font="mono"
                          value={fullRefreshCron}
                          disabled={saving}
                          onChange={(event) => {
                            setTriggerDirty(true);
                            setFullRefreshCron(event.currentTarget.value);
                          }}
                          placeholder="如 0 3 * * 0"
                          className="min-w-44 flex-1"
                        />
                        <div className="flex flex-wrap items-center gap-1.5">
                          {FULL_REFRESH_CRON_PRESETS.map((preset) => (
                            <button
                              key={preset.cron}
                              type="button"
                              disabled={saving}
                              onClick={() => {
                                setTriggerDirty(true);
                                setFullRefreshCron(preset.cron);
                              }}
                              className="rounded-md border border-border bg-background px-2.5 py-1 text-xs text-foreground/85 hover:bg-accent"
                            >
                              {preset.label}
                            </button>
                          ))}
                        </div>
                      </div>
                      {fullRefreshCronInspection ? (
                        fullRefreshCronInspection.valid ? (
                          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                            <span className="font-medium text-foreground/85">
                              {fullRefreshCronInspection.description}
                            </span>
                            {fullRefreshCronInspection.nextRunText ? (
                              <span className="font-mono tabular-nums">
                                下次：{fullRefreshCronInspection.nextRunText}
                              </span>
                            ) : null}
                          </div>
                        ) : (
                          <div className="text-xs text-destructive">
                            {fullRefreshCronInspection.error}
                          </div>
                        )
                      ) : null}
                    </div>
                  ) : null}
                </div>
              </section>

              {/* 读取什么 */}
              <section className="space-y-3 border-t border-border/60 pt-4">
                <h3 className="text-sm font-semibold text-foreground">读取什么</h3>

                <div className="space-y-1.5">
                  <label
                    htmlFor="custom-page-tags-select"
                    className="block text-sm font-medium text-foreground"
                  >
                    标签
                  </label>
                  <SearchableMultiSelect
                    id="custom-page-tags-select"
                    ariaLabel="页面标签"
                    dataTestId="page-tags"
                    values={tags}
                    options={tagSelectOptions}
                    allowCustom
                    disabled={saving}
                    loading={bankOptionsLoading}
                    placeholder="搜索或输入新标签…"
                    emptyText="暂无已有标签，可直接输入添加"
                    onChange={(next) => {
                      setTags(next);
                    }}
                  />
                </div>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <span className="block text-sm font-medium text-foreground">事实类型</span>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {FACT_TYPES.map((ft) => {
                        const active = factTypes.includes(ft);
                        return (
                          <button
                            key={ft}
                            type="button"
                            aria-pressed={active}
                            disabled={saving}
                            onClick={() => toggleFactType(ft)}
                            className={
                              active
                                ? "rounded-full border border-primary/50 bg-primary/12 px-3 py-1 text-sm font-medium text-primary"
                                : "rounded-full border border-border bg-secondary/40 px-3 py-1 text-sm text-muted-foreground hover:text-foreground"
                            }
                          >
                            {FACT_TYPE_LABELS[ft]}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="space-y-1.5">
                    <label
                      htmlFor="custom-page-tags-match"
                      className="block text-sm font-medium text-foreground"
                    >
                      标签匹配
                    </label>
                    <select
                      id="custom-page-tags-match"
                      aria-label="标签匹配"
                      value={tagsMatch}
                      disabled={saving}
                      onChange={(event) => {
                        setTriggerDirty(true);
                        setTagsMatch(event.currentTarget.value as HindsightTagsMatch | "");
                      }}
                      className="h-9 w-full rounded-md border border-border bg-background px-2.5 text-sm text-foreground outline-none focus:border-primary"
                    >
                      <option value="">默认</option>
                      <option value="any">any（OR 匹配，含无标签）</option>
                      <option value="all">all（AND 匹配，含无标签）</option>
                      <option value="any_strict">any_strict（OR 匹配，不含无标签）</option>
                      <option value="all_strict">all_strict（AND 匹配，不含无标签）</option>
                      <option value="exact">exact（精确集合匹配）</option>
                    </select>
                  </div>
                </div>

                <div className="flex items-center justify-between gap-3 pt-1">
                  <span className="text-sm font-medium text-foreground">排除所有心智模型</span>
                  <Switch
                    checked={excludeMentalModels}
                    disabled={saving}
                    aria-label="排除所有心智模型"
                    onCheckedChange={(checked) => {
                      setTriggerDirty(true);
                      setExcludeMentalModels(Boolean(checked));
                    }}
                  />
                </div>
              </section>

              {/* 高级折叠区 */}
              <section className="border-t border-border/60 pt-3">
                <button
                  type="button"
                  aria-expanded={advancedOpen}
                  onClick={() => setAdvancedOpen((prev) => !prev)}
                  className="inline-flex items-center gap-1.5 text-sm font-medium text-foreground/85 hover:text-foreground"
                >
                  {advancedOpen ? (
                    <ChevronUpIcon className="size-4" />
                  ) : (
                    <ChevronDownIcon className="size-4" />
                  )}
                  高级选项
                </button>

                {advancedOpen ? (
                  <div className="mt-3 space-y-3.5 rounded-lg border border-border/70 bg-secondary/15 p-3.5">
                    <div className="space-y-1.5">
                      <label
                        htmlFor="custom-page-exclude-models"
                        className="block text-sm font-medium text-foreground"
                      >
                        排除心智模型
                      </label>
                      <SearchableMultiSelect
                        id="custom-page-exclude-models"
                        ariaLabel="排除心智模型"
                        dataTestId="page-exclude-models"
                        values={excludeMentalModelIds}
                        options={mentalModelSelectOptions}
                        allowCustom={false}
                        disabled={saving || excludeMentalModels}
                        loading={bankOptionsLoading}
                        placeholder={
                          excludeMentalModels
                            ? "已启用排除所有心智模型"
                            : "按名称搜索要排除的心智模型…"
                        }
                        emptyText="无可选心智模型"
                        onChange={(next) => {
                          setTriggerDirty(true);
                          setExcludeMentalModelIds(next);
                        }}
                      />
                    </div>

                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <div className="space-y-1.5">
                        <label
                          htmlFor="custom-page-include-chunks"
                          className="block text-sm font-medium text-foreground"
                        >
                          包含分块
                        </label>
                        <select
                          id="custom-page-include-chunks"
                          value={includeChunks}
                          disabled={saving}
                          onChange={(event) => {
                            setTriggerDirty(true);
                            setIncludeChunks(event.currentTarget.value as TriBoolChoice);
                          }}
                          className="h-9 w-full rounded-md border border-border bg-background px-2.5 text-sm text-foreground outline-none focus:border-primary"
                        >
                          <option value="default">默认继承</option>
                          <option value="true">是（包含原文分块）</option>
                          <option value="false">否（跳过分块）</option>
                        </select>
                      </div>

                      <div className="space-y-1.5">
                        <label
                          htmlFor="custom-page-budget"
                          className="block text-sm font-medium text-foreground"
                        >
                          刷新预算
                        </label>
                        <select
                          id="custom-page-budget"
                          value={budget}
                          disabled={saving}
                          onChange={(event) => {
                            setTriggerDirty(true);
                            setBudget(event.currentTarget.value as HindsightBudget | "");
                          }}
                          className="h-9 w-full rounded-md border border-border bg-background px-2.5 text-sm text-foreground outline-none focus:border-primary"
                        >
                          <option value="">默认中</option>
                          <option value="low">低</option>
                          <option value="mid">中</option>
                          <option value="high">高</option>
                        </select>
                      </div>

                      <div className="space-y-1.5">
                        <label
                          htmlFor="custom-page-recall-max-tokens"
                          className="block text-sm font-medium text-foreground"
                        >
                          召回最大 token 数
                        </label>
                        <Input
                          id="custom-page-recall-max-tokens"
                          type="number"
                          min={1}
                          value={recallMaxTokensText}
                          disabled={saving}
                          placeholder="留空继承"
                          onChange={(event) => {
                            setTriggerDirty(true);
                            setRecallMaxTokensText(event.currentTarget.value);
                          }}
                        />
                      </div>

                      <div className="space-y-1.5">
                        <label
                          htmlFor="custom-page-recall-chunks-max-tokens"
                          className="block text-sm font-medium text-foreground"
                        >
                          召回分块最大 token 数
                        </label>
                        <Input
                          id="custom-page-recall-chunks-max-tokens"
                          type="number"
                          min={1}
                          value={recallChunksMaxTokensText}
                          disabled={saving}
                          placeholder="留空继承"
                          onChange={(event) => {
                            setTriggerDirty(true);
                            setRecallChunksMaxTokensText(event.currentTarget.value);
                          }}
                        />
                      </div>

                      <div className="space-y-1.5">
                        <label
                          htmlFor="custom-page-obs-max-tokens"
                          className="block text-sm font-medium text-foreground"
                        >
                          观察检索最大 token 数
                        </label>
                        <Input
                          id="custom-page-obs-max-tokens"
                          type="number"
                          min={1}
                          value={observationsMaxTokensText}
                          disabled={saving}
                          placeholder="留空继承"
                          onChange={(event) => {
                            setTriggerDirty(true);
                            setObservationsMaxTokensText(event.currentTarget.value);
                          }}
                        />
                      </div>

                      <div className="space-y-1.5">
                        <label
                          htmlFor="custom-page-obs-entities"
                          className="block text-sm font-medium text-foreground"
                        >
                          观察包含实体名
                        </label>
                        <select
                          id="custom-page-obs-entities"
                          value={observationsIncludeEntities}
                          disabled={saving}
                          onChange={(event) => {
                            setTriggerDirty(true);
                            setObservationsIncludeEntities(
                              event.currentTarget.value as TriBoolChoice,
                            );
                          }}
                          className="h-9 w-full rounded-md border border-border bg-background px-2.5 text-sm text-foreground outline-none focus:border-primary"
                        >
                          <option value="default">默认继承</option>
                          <option value="true">包含实体名</option>
                          <option value="false">跳过实体名</option>
                        </select>
                      </div>
                    </div>

                    <div className="space-y-1.5">
                      <label
                        htmlFor="custom-page-tag-groups"
                        className="block text-sm font-medium text-foreground"
                      >
                        标签组合过滤（JSON）
                      </label>
                      <Textarea
                        id="custom-page-tag-groups"
                        rows={3}
                        value={tagGroupsText}
                        disabled={saving}
                        placeholder='留空按上方标签匹配，如 [{"and":[{"tags":["ops"],"match":"all_strict"}]}]'
                        onChange={(event) => {
                          setTriggerDirty(true);
                          setTagGroupsText(event.currentTarget.value);
                        }}
                      />
                    </div>

                    <div className="space-y-1.5">
                      <label
                        htmlFor="custom-page-response-schema"
                        className="block text-sm font-medium text-foreground"
                      >
                        结构化输出 Schema（JSON）
                      </label>
                      <Textarea
                        id="custom-page-response-schema"
                        rows={3}
                        value={responseSchemaText}
                        disabled={saving}
                        placeholder='留空不启用，如 {"type":"object","properties":{"summary":{"type":"string"}}}'
                        onChange={(event) => {
                          setTriggerDirty(true);
                          setResponseSchemaText(event.currentTarget.value);
                        }}
                      />
                    </div>

                    <div className="flex items-center justify-between gap-3 pt-1">
                      <span className="text-sm font-medium text-foreground">保留刷新轨迹</span>
                      <Switch
                        checked={keepTrace}
                        disabled={saving}
                        aria-label="保留刷新轨迹"
                        onCheckedChange={(checked) => {
                          setTriggerDirty(true);
                          setKeepTrace(Boolean(checked));
                        }}
                      />
                    </div>
                  </div>
                ) : null}
              </section>
            </div>
          )}

          {previewError ? (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive"
            >
              <AlertCircleIcon className="mt-0.5 size-4 shrink-0" />
              <span className="min-w-0 flex-1 break-words">{previewError}</span>
            </div>
          ) : null}

          {previewResult ? (
            <div
              data-custom-page-preview={previewResult.mode}
              className="space-y-2.5 rounded-lg border border-border/70 bg-secondary/20 p-3.5"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div
                  data-preview-health-badges="true"
                  className="flex flex-wrap items-center gap-2"
                >
                  <span className="text-sm font-semibold text-foreground">
                    {previewResult.mode === "edit-diff" ? "改动预览" : "首版预览"}
                  </span>
                  {previewResult.basedOnCount !== null ? (
                    <span
                      data-preview-badge="based-on"
                      className={
                        previewResult.basedOnCount <= 2
                          ? "rounded bg-warning/15 px-2 py-0.5 text-xs font-medium tabular-nums text-warning-foreground"
                          : "rounded bg-secondary px-2 py-0.5 text-xs tabular-nums text-foreground/80"
                      }
                    >
                      支撑 {previewResult.basedOnCount} 条记忆
                    </span>
                  ) : null}
                  {previewCapacityPercent !== null ? (
                    <span
                      data-preview-badge="capacity"
                      className={
                        previewResult.capacityLevel === "critical"
                          ? "rounded bg-destructive/15 px-2 py-0.5 text-xs font-medium tabular-nums text-destructive"
                          : previewResult.capacityLevel === "warning"
                            ? "rounded bg-warning/15 px-2 py-0.5 text-xs font-medium tabular-nums text-warning-foreground"
                            : "rounded bg-secondary px-2 py-0.5 text-xs tabular-nums text-foreground/80"
                      }
                    >
                      {previewResult.mode === "edit-diff" ? "候选容量" : "首版容量"}{" "}
                      {previewCapacityPercent}%
                    </span>
                  ) : null}
                  {previewResult.mode === "create-preview" ? (
                    previewResult.overlappingPages.length > 0 ? (
                      <span
                        data-preview-badge="overlap"
                        className="rounded bg-warning/15 px-2 py-0.5 text-xs font-medium text-warning-foreground"
                      >
                        与「{previewResult.overlappingPages.map((p) => p.name).join("」「")}」重叠
                      </span>
                    ) : (
                      <span
                        data-preview-badge="overlap"
                        className="rounded bg-secondary px-2 py-0.5 text-xs text-muted-foreground"
                      >
                        无主题重叠
                      </span>
                    )
                  ) : null}
                </div>
                <button
                  type="button"
                  aria-label="收起预览"
                  onClick={() => setPreviewResult(null)}
                  className="text-muted-foreground hover:text-foreground"
                >
                  <XIcon className="size-4" />
                </button>
              </div>

              {previewResult.mode === "edit-diff" && previewResult.warnings.length > 0 ? (
                <div className="space-y-1">
                  {previewResult.warnings.map((warning) => (
                    <div
                      key={warning}
                      className="rounded bg-warning/15 px-3 py-1.5 text-sm text-warning-foreground"
                    >
                      {warning}
                    </div>
                  ))}
                </div>
              ) : null}

              {previewResult.mode === "edit-diff" ? (
                previewResult.diff.trim().length > 0 ? (
                  <UnifiedDiffView diff={previewResult.diff} />
                ) : (
                  <div className="rounded-md border border-border/50 bg-background px-3 py-2 text-sm text-muted-foreground">
                    正文无变化
                  </div>
                )
              ) : previewResult.candidateContent.trim().length > 0 ? (
                <div
                  data-custom-page-preview-markdown="true"
                  className="max-h-72 overflow-y-auto rounded-md border border-border/60 bg-background px-3.5 py-3"
                >
                  <SkillMarkdownView markdown={previewResult.candidateContent} />
                </div>
              ) : (
                <div className="rounded-md border border-border/50 bg-background px-3 py-2 text-sm text-muted-foreground">
                  未生成正文内容
                </div>
              )}
            </div>
          ) : null}

          {error ? (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive"
            >
              <AlertCircleIcon className="mt-0.5 size-4 shrink-0" />
              <span className="min-w-0 flex-1 break-words">{error}</span>
            </div>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center justify-between gap-2 border-t border-border px-4 py-3">
          <div className="flex items-center gap-2">
            {previewing ? (
              <>
                <span className="inline-flex items-center gap-1.5 text-xs tabular-nums text-muted-foreground">
                  <Spinner className="size-3.5" />
                  预览中 {previewElapsedSec}s
                </span>
                <Button type="button" size="xs" variant="outline" onClick={handleStopPreview}>
                  <SquareIcon className="size-3" />
                  停止
                </Button>
              </>
            ) : (
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={saving || sourceQuery.trim().length === 0}
                onClick={() => void handlePreview()}
              >
                <EyeIcon className="size-3.5" />
                预览
              </Button>
            )}
          </div>
          <div className="flex items-center gap-2">
            <Button type="button" size="xs" variant="ghost" disabled={saving} onClick={handleClose}>
              取消
            </Button>
            <Button type="submit" size="xs" disabled={saving}>
              {saving ? <Spinner className="size-3" /> : null}
              {mode === "create" ? "创建" : "保存"}
            </Button>
          </div>
        </div>
      </form>
    </div>,
    document.body,
  );
}
