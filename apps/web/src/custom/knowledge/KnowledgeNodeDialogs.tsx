/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom workbench knowledge page and folder dialogs */
import type { EnvironmentId } from "@t3tools/contracts";
import { AlertCircleIcon, ChevronDownIcon, ChevronRightIcon } from "lucide-react";
import { useState, type FormEvent } from "react";

import { Button } from "../../components/ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../../components/ui/dialog";
import { Input } from "../../components/ui/input";
import { Spinner } from "../../components/ui/spinner";
import { Switch } from "../../components/ui/switch";
import { stackedThreadToast, toastManager } from "../../components/ui/toast";
import { cn } from "../../lib/utils";
import {
  SearchableMultiSelect,
  type SearchableMultiSelectOption,
} from "../memory-assist/SearchableMultiSelect";
import { useMemoryBankOptions } from "../memory-assist/useMemoryBankOptions";
import type { HindsightBudget, HindsightFactType, HindsightTagsMatch } from "../workbench/api";
import {
  createKnowledgeFolder,
  createKnowledgePage,
  deleteKnowledgeFolder,
  updateKnowledgeFolder,
  updateKnowledgePage,
  type HindsightPageTriggerData,
  type HindsightPageTriggerMode,
  type HindsightTagGroupData,
  type KnowledgeCustomPageSummary,
  type KnowledgeFolderNode,
  type KnowledgePageDetail,
  type KnowledgeTreeNode,
} from "./api";
import { inspectUtcCron } from "./cronUtils";

const DEFAULT_FULL_REFRESH_CRON = "0 3 * * 0";

const SCHEDULE_CRON_PRESETS = [
  { label: "每小时", cron: "0 * * * *" },
  { label: "每天 03:00", cron: "0 3 * * *" },
  { label: "每周一 03:00", cron: "0 3 * * 1" },
] as const;

const FULL_REFRESH_CRON_PRESETS = [
  { label: "每周日 03:00", cron: DEFAULT_FULL_REFRESH_CRON },
  { label: "每月 1 日 03:00", cron: "0 3 1 * *" },
] as const;

const FACT_TYPE_OPTIONS: ReadonlyArray<{
  readonly value: HindsightFactType;
  readonly label: string;
}> = [
  { value: "world", label: "世界事实 (world)" },
  { value: "experience", label: "经历记忆 (experience)" },
  { value: "observation", label: "归纳观察 (observation)" },
];

const TAGS_MATCH_VALUES: readonly HindsightTagsMatch[] = [
  "any",
  "all",
  "any_strict",
  "all_strict",
  "exact",
];

type ScheduleMode = "consolidation" | "cron" | "manual";

interface FolderOption {
  readonly id: string;
  readonly label: string;
}

export function flattenFolderOptions(
  nodes: readonly KnowledgeTreeNode[],
  excludeSubtreeId?: string,
  out: FolderOption[] = [],
): FolderOption[] {
  for (const node of nodes) {
    if (node.kind !== "folder") continue;
    if (excludeSubtreeId && node.id === excludeSubtreeId) continue;
    out.push({ id: node.id, label: node.folderPath });
    flattenFolderOptions(node.children, excludeSubtreeId, out);
  }
  return out;
}

function normalizeInitialTags(values: readonly string[] | undefined): string[] {
  if (!values) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of values) {
    const trimmed = part.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function countFolderDescendants(folder: KnowledgeFolderNode): {
  readonly pageCount: number;
  readonly folderCount: number;
} {
  let pageCount = 0;
  let folderCount = 0;
  for (const child of folder.children) {
    if (child.kind === "page") {
      pageCount += 1;
    } else {
      folderCount += 1;
      const nested = countFolderDescendants(child);
      pageCount += nested.pageCount;
      folderCount += nested.folderCount;
    }
  }
  return { pageCount, folderCount };
}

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

export function KnowledgeFolderDialog({
  open,
  mode,
  environmentId,
  bankId,
  folderOptions,
  initialFolder,
  defaultParentId,
  onSaved,
  onClose,
}: {
  readonly open: boolean;
  readonly mode: "create" | "edit";
  readonly environmentId: EnvironmentId;
  readonly bankId: string;
  readonly folderOptions: readonly FolderOption[];
  readonly initialFolder?: KnowledgeFolderNode | null;
  readonly defaultParentId?: string | null;
  readonly onSaved: (folder: KnowledgeFolderNode) => void;
  readonly onClose: () => void;
}) {
  const [name, setName] = useState(initialFolder?.name ?? "");
  const [parentId, setParentId] = useState<string>(
    initialFolder?.parentId ?? defaultParentId ?? "",
  );
  const [consultScenario, setConsultScenario] = useState(initialFolder?.consultScenario ?? "");
  const [globalConsult, setGlobalConsult] = useState(initialFolder?.globalConsult ?? false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (saving) return;
    const trimmedName = name.trim();
    if (!trimmedName) {
      setError("请输入目录名称。");
      return;
    }
    if (/[/\\]/u.test(trimmedName)) {
      setError("目录名称不能包含斜杠。");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const targetParentId = parentId.trim() || null;
      const result =
        mode === "edit" && initialFolder
          ? await updateKnowledgeFolder({
              environmentId,
              bankId,
              folderId: initialFolder.id,
              name: trimmedName,
              parentId: targetParentId,
              consultScenario: consultScenario.trim(),
              globalConsult,
            })
          : await createKnowledgeFolder({
              environmentId,
              bankId,
              name: trimmedName,
              parentId: targetParentId,
              consultScenario: consultScenario.trim(),
              globalConsult,
            });
      setSaving(false);
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: mode === "edit" ? "目录已更新" : "目录已创建",
        }),
      );
      onSaved(result.folder);
      onClose();
    } catch (err: unknown) {
      setSaving(false);
      setError(err instanceof Error ? err.message : "保存目录失败。");
    }
  };

  return (
    <Dialog open={open} onOpenChange={(nextOpen) => (!nextOpen ? onClose() : undefined)}>
      <DialogPopup className="max-w-md" data-knowledge-folder-dialog="true">
        <DialogHeader>
          <DialogTitle>{mode === "edit" ? "编辑目录" : "新建目录"}</DialogTitle>
        </DialogHeader>
        <form onSubmit={(event) => void handleSubmit(event)} className="flex min-h-0 flex-col">
          <DialogPanel>
            <div className="space-y-3">
              {error ? (
                <div
                  role="alert"
                  className="flex items-start gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
                >
                  <AlertCircleIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                  <span>{error}</span>
                </div>
              ) : null}

              <div className="space-y-1">
                <label
                  htmlFor="knowledge-folder-name"
                  className="text-xs font-medium text-foreground"
                >
                  目录名称
                </label>
                <Input
                  id="knowledge-folder-name"
                  size="sm"
                  value={name}
                  onChange={(event) => setName(event.currentTarget.value)}
                  placeholder="例如：运维手册"
                  autoFocus
                />
              </div>

              <div className="space-y-1">
                <label
                  htmlFor="knowledge-folder-parent"
                  className="text-xs font-medium text-foreground"
                >
                  上级目录
                </label>
                <select
                  id="knowledge-folder-parent"
                  value={parentId}
                  onChange={(event) => setParentId(event.currentTarget.value)}
                  className="h-8 w-full rounded-lg border border-input bg-background px-2.5 text-xs text-foreground outline-hidden focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/25"
                >
                  <option value="">根目录</option>
                  {folderOptions.map((opt) => (
                    <option key={opt.id} value={opt.id}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>

              <div className="space-y-1">
                <label
                  htmlFor="knowledge-folder-scenario"
                  className="text-xs font-medium text-foreground"
                >
                  查阅场景（可选）
                </label>
                <Input
                  id="knowledge-folder-scenario"
                  size="sm"
                  value={consultScenario}
                  onChange={(event) => setConsultScenario(event.currentTarget.value)}
                  placeholder="例如：排查部署与环境问题时"
                />
              </div>

              <div className="flex items-center justify-between gap-2 pt-1">
                <label
                  htmlFor="knowledge-folder-global"
                  className="text-xs font-medium text-foreground"
                >
                  同步到全局提示
                </label>
                <Switch
                  id="knowledge-folder-global"
                  checked={globalConsult}
                  onCheckedChange={setGlobalConsult}
                />
              </div>
            </div>
          </DialogPanel>

          <DialogFooter>
            <Button type="button" size="sm" variant="outline" disabled={saving} onClick={onClose}>
              取消
            </Button>
            <Button type="submit" size="sm" disabled={saving} data-knowledge-folder-submit="true">
              {saving ? <Spinner size="xs" aria-hidden="true" /> : null}
              <span>{mode === "edit" ? "保存" : "创建"}</span>
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}

export function KnowledgeDeleteFolderDialog({
  open,
  environmentId,
  bankId,
  folder,
  onDeleted,
  onClose,
}: {
  readonly open: boolean;
  readonly environmentId: EnvironmentId;
  readonly bankId: string;
  readonly folder: KnowledgeFolderNode;
  readonly onDeleted: (folderId: string) => void;
  readonly onClose: () => void;
}) {
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { pageCount, folderCount } = countFolderDescendants(folder);

  const cascadeSummary =
    folderCount > 0 && pageCount > 0
      ? `该目录下的 ${String(folderCount)} 个子目录和 ${String(pageCount)} 个自定义知识页也会一并删除，操作不可撤销。`
      : pageCount > 0
        ? `该目录下的 ${String(pageCount)} 个自定义知识页也会一并删除，操作不可撤销。`
        : folderCount > 0
          ? `该目录下的 ${String(folderCount)} 个子目录也会一并删除，操作不可撤销。`
          : "操作不可撤销。";

  const handleConfirm = async () => {
    if (deleting) return;
    setDeleting(true);
    setError(null);
    try {
      await deleteKnowledgeFolder({
        environmentId,
        bankId,
        folderId: folder.id,
      });
      setDeleting(false);
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: `已删除目录「${folder.name}」`,
        }),
      );
      onDeleted(folder.id);
      onClose();
    } catch (err: unknown) {
      setDeleting(false);
      setError(err instanceof Error ? err.message : "删除目录失败。");
    }
  };

  return (
    <Dialog open={open} onOpenChange={(nextOpen) => (!nextOpen ? onClose() : undefined)}>
      <DialogPopup className="max-w-md" data-knowledge-delete-folder-dialog="true">
        <DialogHeader>
          <DialogTitle>删除目录</DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-2.5 text-xs text-foreground">
            {error ? (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-destructive"
              >
                <AlertCircleIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                <span>{error}</span>
              </div>
            ) : null}
            <p>
              确认删除目录「{folder.folderPath}」？{cascadeSummary}
            </p>
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button type="button" size="sm" variant="outline" disabled={deleting} onClick={onClose}>
            取消
          </Button>
          <Button
            type="button"
            size="sm"
            variant="destructive"
            disabled={deleting}
            data-knowledge-delete-folder-confirm="true"
            onClick={() => void handleConfirm()}
          >
            {deleting ? <Spinner size="xs" aria-hidden="true" /> : null}
            <span>确认删除</span>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function resolveInitialScheduleMode(
  mode: "create" | "edit",
  trigger: HindsightPageTriggerData | null,
): ScheduleMode {
  if (trigger?.refreshAfterConsolidation === true) return "consolidation";
  if (mode === "create") return "cron";
  if (trigger?.refreshCron && trigger.refreshCron.trim().length > 0) return "cron";
  return "manual";
}

export function KnowledgePageDialog({
  open,
  mode,
  environmentId,
  bankId,
  folderOptions,
  initialPage,
  defaultParentId,
  onSaved,
  onClose,
}: {
  readonly open: boolean;
  readonly mode: "create" | "edit";
  readonly environmentId: EnvironmentId;
  readonly bankId: string;
  readonly folderOptions: readonly FolderOption[];
  readonly initialPage?: KnowledgePageDetail | null;
  readonly defaultParentId?: string | null;
  readonly onSaved: (page: KnowledgeCustomPageSummary) => void;
  readonly onClose: () => void;
}) {
  const existingTrigger = initialPage?.trigger ?? null;
  const bankOptions = useMemoryBankOptions(environmentId, bankId, open, { staleTimeMs: 0 });

  const [name, setName] = useState(initialPage?.name ?? "");
  const [parentId, setParentId] = useState(initialPage?.parentId ?? defaultParentId ?? "");
  const [sourceQuery, setSourceQuery] = useState(initialPage?.sourceQuery ?? "");
  const [consultScenario, setConsultScenario] = useState(initialPage?.consultScenario ?? "");
  const [globalConsult, setGlobalConsult] = useState(initialPage?.globalConsult ?? false);

  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [tags, setTags] = useState<readonly string[]>(() =>
    normalizeInitialTags(initialPage?.tags),
  );
  const [tagsMatch, setTagsMatch] = useState<HindsightTagsMatch>(
    existingTrigger?.tagsMatch ?? "all",
  );
  const [maxTokensText, setMaxTokensText] = useState(String(initialPage?.maxTokens ?? 4096));
  const [triggerMode, setTriggerMode] = useState<HindsightPageTriggerMode>(
    existingTrigger?.mode ?? "delta",
  );
  const [scheduleMode, setScheduleMode] = useState<ScheduleMode>(() =>
    resolveInitialScheduleMode(mode, existingTrigger),
  );
  const [refreshCron, setRefreshCron] = useState(existingTrigger?.refreshCron ?? "");
  const [fullRefreshEnabled, setFullRefreshEnabled] = useState(
    mode === "create"
      ? true
      : Boolean(existingTrigger?.fullRefreshCron && existingTrigger.fullRefreshCron.trim()),
  );
  const [fullRefreshCron, setFullRefreshCron] = useState(
    mode === "create"
      ? DEFAULT_FULL_REFRESH_CRON
      : (existingTrigger?.fullRefreshCron ?? DEFAULT_FULL_REFRESH_CRON),
  );
  const [minRefreshIntervalText, setMinRefreshIntervalText] = useState(
    existingTrigger?.minRefreshIntervalSeconds != null
      ? String(existingTrigger.minRefreshIntervalSeconds)
      : "",
  );
  const [budget, setBudget] = useState<HindsightBudget | "">(existingTrigger?.budget ?? "");
  const [factTypes, setFactTypes] = useState<readonly HindsightFactType[]>(
    existingTrigger?.factTypes && existingTrigger.factTypes.length > 0
      ? existingTrigger.factTypes
      : ["world", "experience", "observation"],
  );
  const [excludeMentalModels, setExcludeMentalModels] = useState(
    existingTrigger?.excludeMentalModels === true,
  );
  const [includeChunks, setIncludeChunks] = useState(existingTrigger?.includeChunks === true);
  const [keepTrace, setKeepTrace] = useState(existingTrigger?.keepTrace === true);
  const [tagGroupsText, setTagGroupsText] = useState(() =>
    existingTrigger?.tagGroups && existingTrigger.tagGroups.length > 0
      ? JSON.stringify(existingTrigger.tagGroups, null, 2)
      : "",
  );
  const [responseSchemaText, setResponseSchemaText] = useState(() =>
    existingTrigger?.responseSchema ? JSON.stringify(existingTrigger.responseSchema, null, 2) : "",
  );

  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refreshCronPreview =
    scheduleMode === "cron" && refreshCron.trim().length > 0 ? inspectUtcCron(refreshCron) : null;
  const fullCronPreview =
    fullRefreshEnabled && fullRefreshCron.trim().length > 0
      ? inspectUtcCron(fullRefreshCron)
      : null;
  const tagGroupsPreview =
    tagGroupsText.trim().length > 0 ? parseOptionalTagGroupsInput(tagGroupsText) : null;
  const responseSchemaPreview =
    responseSchemaText.trim().length > 0
      ? parseOptionalResponseSchemaInput(responseSchemaText)
      : null;

  const toggleFactType = (value: HindsightFactType) => {
    setFactTypes((prev) =>
      prev.includes(value) ? prev.filter((item) => item !== value) : [...prev, value],
    );
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (saving) return;

    const trimmedName = name.trim();
    const trimmedQuery = sourceQuery.trim();
    if (!trimmedName) {
      setError("请输入页面标题。");
      return;
    }
    if (!trimmedQuery) {
      setError("请输入源查询（用于告诉记忆引擎如何归纳本页内容）。");
      return;
    }
    const parsedMaxTokens = Number.parseInt(maxTokensText.trim(), 10);
    if (!Number.isInteger(parsedMaxTokens) || parsedMaxTokens < 256 || parsedMaxTokens > 8192) {
      setAdvancedOpen(true);
      setError("容量上限需为 256 到 8192 之间的整数。");
      return;
    }
    if (factTypes.length === 0) {
      setAdvancedOpen(true);
      setError("请至少保留一种事实类型。");
      return;
    }
    if (scheduleMode === "cron") {
      if (refreshCron.trim().length === 0 && mode === "edit") {
        setAdvancedOpen(true);
        setError("请输入定时刷新 Cron 表达式，或切换为「仅手动刷新」。");
        return;
      }
      if (refreshCronPreview && !refreshCronPreview.valid) {
        setAdvancedOpen(true);
        setError(`定时刷新 Cron 无效：${refreshCronPreview.error}`);
        return;
      }
    }
    if (fullRefreshEnabled) {
      const checkedFull = inspectUtcCron(fullRefreshCron);
      if (!checkedFull.valid) {
        setAdvancedOpen(true);
        setError(`全量刷新 Cron 无效：${checkedFull.error}`);
        return;
      }
    }

    let minRefreshIntervalSeconds: number | null | undefined;
    if (minRefreshIntervalText.trim().length > 0) {
      const parsedInterval = Number.parseInt(minRefreshIntervalText.trim(), 10);
      if (!Number.isInteger(parsedInterval) || parsedInterval < 0) {
        setAdvancedOpen(true);
        setError("最小刷新间隔需为非负整数。");
        return;
      }
      minRefreshIntervalSeconds = parsedInterval;
    } else if (existingTrigger?.minRefreshIntervalSeconds != null) {
      minRefreshIntervalSeconds = null;
    }

    const parsedTagGroups = parseOptionalTagGroupsInput(tagGroupsText);
    if (!parsedTagGroups.ok) {
      setAdvancedOpen(true);
      setError(parsedTagGroups.error);
      return;
    }

    const parsedResponseSchema = parseOptionalResponseSchemaInput(responseSchemaText);
    if (!parsedResponseSchema.ok) {
      setAdvancedOpen(true);
      setError(parsedResponseSchema.error);
      return;
    }

    const scheduleTriggerPatch: Partial<HindsightPageTriggerData> =
      scheduleMode === "consolidation"
        ? { refreshAfterConsolidation: true, refreshCron: null }
        : scheduleMode === "manual"
          ? { refreshAfterConsolidation: false, refreshCron: null }
          : refreshCron.trim().length > 0
            ? { refreshAfterConsolidation: false, refreshCron: refreshCron.trim() }
            : {};

    const nextTrigger: HindsightPageTriggerData = {
      ...(existingTrigger?.excludeMentalModelIds !== undefined
        ? { excludeMentalModelIds: existingTrigger.excludeMentalModelIds }
        : {}),
      ...(existingTrigger?.recallMaxTokens !== undefined
        ? { recallMaxTokens: existingTrigger.recallMaxTokens }
        : {}),
      ...(existingTrigger?.recallChunksMaxTokens !== undefined
        ? { recallChunksMaxTokens: existingTrigger.recallChunksMaxTokens }
        : {}),
      ...(existingTrigger?.reflectSearchObservationsMaxTokens !== undefined
        ? {
            reflectSearchObservationsMaxTokens: existingTrigger.reflectSearchObservationsMaxTokens,
          }
        : {}),
      ...(existingTrigger?.reflectSearchObservationsIncludeEntities !== undefined
        ? {
            reflectSearchObservationsIncludeEntities:
              existingTrigger.reflectSearchObservationsIncludeEntities,
          }
        : {}),
      mode: triggerMode,
      ...scheduleTriggerPatch,
      fullRefreshCron:
        fullRefreshEnabled && fullRefreshCron.trim().length > 0 ? fullRefreshCron.trim() : null,
      ...(minRefreshIntervalSeconds !== undefined ? { minRefreshIntervalSeconds } : {}),
      factTypes,
      tagsMatch,
      ...(parsedTagGroups.value !== null
        ? { tagGroups: parsedTagGroups.value }
        : existingTrigger?.tagGroups
          ? { tagGroups: null }
          : {}),
      ...(parsedResponseSchema.value !== null
        ? { responseSchema: parsedResponseSchema.value }
        : existingTrigger?.responseSchema
          ? { responseSchema: null }
          : {}),
      ...(budget ? { budget } : existingTrigger?.budget ? { budget: null } : {}),
      excludeMentalModels,
      includeChunks,
      keepTrace,
    };

    setSaving(true);
    setError(null);
    try {
      const submittedTags = normalizeInitialTags(tags);
      const targetParentId = parentId.trim() || null;
      const result =
        mode === "edit" && initialPage
          ? await updateKnowledgePage({
              environmentId,
              bankId,
              pageId: initialPage.id,
              previousName: initialPage.name,
              name: trimmedName,
              parentId: targetParentId,
              sourceQuery: trimmedQuery,
              consultScenario: consultScenario.trim(),
              globalConsult,
              tags: submittedTags,
              maxTokens: parsedMaxTokens,
              trigger: nextTrigger,
            })
          : await createKnowledgePage({
              environmentId,
              bankId,
              name: trimmedName,
              parentId: targetParentId,
              sourceQuery: trimmedQuery,
              consultScenario: consultScenario.trim(),
              globalConsult,
              tags: submittedTags,
              maxTokens: parsedMaxTokens,
              trigger: nextTrigger,
            });
      setSaving(false);
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: mode === "edit" ? "知识页参数已保存" : "知识页已创建",
        }),
      );
      onSaved(result.page);
      onClose();
    } catch (err: unknown) {
      setSaving(false);
      setError(err instanceof Error ? err.message : "保存知识页失败。");
    }
  };

  const tagSelectOptions: SearchableMultiSelectOption[] = (bankOptions.data?.tags ?? []).map(
    (item) => ({
      value: item.tag,
      label: item.tag,
      ...(item.count > 0 ? { count: item.count } : { badge: "已配置" }),
    }),
  );

  return (
    <Dialog open={open} onOpenChange={(nextOpen) => (!nextOpen ? onClose() : undefined)}>
      <DialogPopup className="max-w-xl" data-knowledge-page-dialog="true">
        <DialogHeader>
          <DialogTitle>{mode === "edit" ? "配置知识页参数" : "新建知识页"}</DialogTitle>
        </DialogHeader>
        <form onSubmit={(event) => void handleSubmit(event)} className="flex min-h-0 flex-col">
          <DialogPanel>
            <div className="space-y-3">
              {error ? (
                <div
                  role="alert"
                  className="flex items-start gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
                >
                  <AlertCircleIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                  <span>{error}</span>
                </div>
              ) : null}

              <div className="space-y-1">
                <label
                  htmlFor="knowledge-page-name"
                  className="text-xs font-medium text-foreground"
                >
                  页面标题
                </label>
                <Input
                  id="knowledge-page-name"
                  size="sm"
                  value={name}
                  onChange={(event) => setName(event.currentTarget.value)}
                  placeholder="例如：部署与上线规范"
                  autoFocus
                />
              </div>

              <div className="space-y-1">
                <label
                  htmlFor="knowledge-page-parent"
                  className="text-xs font-medium text-foreground"
                >
                  所属目录
                </label>
                <select
                  id="knowledge-page-parent"
                  value={parentId}
                  onChange={(event) => setParentId(event.currentTarget.value)}
                  className="h-8 w-full rounded-lg border border-input bg-background px-2.5 text-xs text-foreground outline-hidden focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/25"
                >
                  <option value="">根目录</option>
                  {folderOptions.map((opt) => (
                    <option key={opt.id} value={opt.id}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>

              <div className="space-y-1">
                <label
                  htmlFor="knowledge-page-query"
                  className="text-xs font-medium text-foreground"
                >
                  源查询
                </label>
                <textarea
                  id="knowledge-page-query"
                  rows={4}
                  value={sourceQuery}
                  onChange={(event) => setSourceQuery(event.currentTarget.value)}
                  placeholder="描述本页应由记忆引擎归纳的主题、范围和结构"
                  className="w-full resize-y rounded-lg border border-input bg-background px-3 py-2 text-xs leading-relaxed text-foreground outline-hidden focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/25"
                />
              </div>

              <div className="space-y-1">
                <label
                  htmlFor="knowledge-page-scenario"
                  className="text-xs font-medium text-foreground"
                >
                  自动查阅场景（可选）
                </label>
                <Input
                  id="knowledge-page-scenario"
                  size="sm"
                  value={consultScenario}
                  onChange={(event) => setConsultScenario(event.currentTarget.value)}
                  placeholder="例如：涉及发布部署或排障时"
                />
              </div>

              <div className="flex items-center justify-between gap-2">
                <label
                  htmlFor="knowledge-page-global"
                  className="text-xs font-medium text-foreground"
                >
                  同步到全局提示
                </label>
                <Switch
                  id="knowledge-page-global"
                  checked={globalConsult}
                  onCheckedChange={setGlobalConsult}
                />
              </div>

              <div className="rounded-lg border border-border/70 bg-muted/15">
                <button
                  type="button"
                  data-knowledge-advanced-toggle="true"
                  aria-expanded={advancedOpen}
                  onClick={() => setAdvancedOpen((prev) => !prev)}
                  className="flex w-full cursor-pointer items-center justify-between gap-2 px-3 py-2 text-xs font-medium text-muted-foreground hover:text-foreground"
                >
                  <span className="flex items-center gap-1.5">
                    {advancedOpen ? (
                      <ChevronDownIcon className="size-3.5" aria-hidden="true" />
                    ) : (
                      <ChevronRightIcon className="size-3.5" aria-hidden="true" />
                    )}
                    <span>高级选项</span>
                  </span>
                  <span className="text-2xs">标签、刷新计划、复合过滤与 Schema</span>
                </button>

                {advancedOpen ? (
                  <div
                    data-knowledge-advanced-panel="true"
                    className="space-y-3.5 border-t border-border/60 p-3"
                  >
                    <div className="space-y-1">
                      <label
                        htmlFor="knowledge-page-tags"
                        className="text-xs font-medium text-foreground"
                      >
                        标签
                      </label>
                      <SearchableMultiSelect
                        id="knowledge-page-tags"
                        ariaLabel="标签"
                        dataTestId="knowledge-page-tags"
                        size="sm"
                        values={tags}
                        options={tagSelectOptions}
                        allowCustom
                        loading={bankOptions.loading}
                        placeholder="搜索或输入标签…"
                        emptyText="暂无已有标签，可直接输入添加"
                        onChange={setTags}
                      />
                    </div>

                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <div className="space-y-1">
                        <label
                          htmlFor="knowledge-page-tags-match"
                          className="text-xs font-medium text-foreground"
                        >
                          标签匹配
                        </label>
                        <select
                          id="knowledge-page-tags-match"
                          value={tagsMatch}
                          onChange={(event) =>
                            setTagsMatch(event.currentTarget.value as HindsightTagsMatch)
                          }
                          className="h-8 w-full rounded-lg border border-input bg-background px-2.5 text-xs text-foreground outline-hidden focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/25"
                        >
                          <option value="all">全部匹配 (all)</option>
                          <option value="any">任一匹配 (any)</option>
                          <option value="all_strict">严格全匹配 (all_strict)</option>
                          <option value="any_strict">严格任一 (any_strict)</option>
                          <option value="exact">精确集合 (exact)</option>
                        </select>
                      </div>

                      <div className="space-y-1">
                        <label
                          htmlFor="knowledge-page-max-tokens"
                          className="text-xs font-medium text-foreground"
                        >
                          容量上限 (maxTokens)
                        </label>
                        <Input
                          id="knowledge-page-max-tokens"
                          size="sm"
                          type="number"
                          min={256}
                          max={8192}
                          value={maxTokensText}
                          onChange={(event) => setMaxTokensText(event.currentTarget.value)}
                        />
                      </div>
                    </div>

                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <div className="space-y-1">
                        <label
                          htmlFor="knowledge-page-trigger-mode"
                          className="text-xs font-medium text-foreground"
                        >
                          刷新模式
                        </label>
                        <select
                          id="knowledge-page-trigger-mode"
                          value={triggerMode}
                          onChange={(event) =>
                            setTriggerMode(event.currentTarget.value as HindsightPageTriggerMode)
                          }
                          className="h-8 w-full rounded-lg border border-input bg-background px-2.5 text-xs text-foreground outline-hidden focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/25"
                        >
                          <option value="delta">增量更新 (delta)</option>
                          <option value="full">全量重写 (full)</option>
                        </select>
                      </div>

                      <div className="space-y-1">
                        <label
                          htmlFor="knowledge-page-budget"
                          className="text-xs font-medium text-foreground"
                        >
                          刷新预算
                        </label>
                        <select
                          id="knowledge-page-budget"
                          value={budget}
                          onChange={(event) =>
                            setBudget(event.currentTarget.value as HindsightBudget | "")
                          }
                          className="h-8 w-full rounded-lg border border-input bg-background px-2.5 text-xs text-foreground outline-hidden focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/25"
                        >
                          <option value="">默认</option>
                          <option value="low">低 (low)</option>
                          <option value="mid">中 (mid)</option>
                          <option value="high">高 (high)</option>
                        </select>
                      </div>
                    </div>

                    <div className="space-y-2 rounded-md border border-border/60 bg-background/70 p-2.5">
                      <span className="text-xs font-medium text-foreground">刷新触发方式</span>
                      <div className="grid grid-cols-3 gap-1 rounded-md bg-muted/60 p-0.5">
                        {(
                          [
                            { id: "consolidation", label: "记忆整合后自动刷新" },
                            { id: "cron", label: "按 Cron 定时" },
                            { id: "manual", label: "仅手动刷新" },
                          ] as const
                        ).map((option) => {
                          const active = scheduleMode === option.id;
                          return (
                            <button
                              key={option.id}
                              type="button"
                              data-knowledge-schedule-mode={option.id}
                              aria-pressed={active}
                              onClick={() => setScheduleMode(option.id)}
                              className={cn(
                                "cursor-pointer rounded px-2 py-1 text-center text-2xs font-medium transition-colors",
                                active
                                  ? "bg-background text-foreground shadow-xs"
                                  : "text-muted-foreground hover:text-foreground",
                              )}
                            >
                              {option.label}
                            </button>
                          );
                        })}
                      </div>

                      {scheduleMode === "cron" ? (
                        <div className="space-y-1.5 pt-1">
                          <label
                            htmlFor="knowledge-page-cron"
                            className="text-2xs font-medium text-muted-foreground"
                          >
                            定时刷新 Cron (UTC)
                          </label>
                          <Input
                            id="knowledge-page-cron"
                            size="sm"
                            font="mono"
                            value={refreshCron}
                            onChange={(event) => setRefreshCron(event.currentTarget.value)}
                            placeholder={
                              mode === "create"
                                ? "留空则按每小时错峰默认计划，如 0 3 * * *"
                                : "如 0 3 * * *"
                            }
                          />
                          <div className="flex flex-wrap items-center gap-1.5">
                            {SCHEDULE_CRON_PRESETS.map((preset) => (
                              <button
                                key={preset.cron}
                                type="button"
                                disabled={saving}
                                data-knowledge-cron-preset={preset.cron}
                                onClick={() => setRefreshCron(preset.cron)}
                                className={cn(
                                  "cursor-pointer rounded border px-2 py-0.5 text-2xs transition-colors",
                                  refreshCron.trim() === preset.cron
                                    ? "border-primary/60 bg-primary/10 font-medium text-foreground"
                                    : "border-border/70 bg-muted/40 text-muted-foreground hover:bg-muted hover:text-foreground",
                                )}
                              >
                                {preset.label}
                              </button>
                            ))}
                          </div>
                          {refreshCronPreview ? (
                            <p
                              data-knowledge-cron-preview="true"
                              className={
                                refreshCronPreview.valid
                                  ? "text-2xs text-muted-foreground"
                                  : "text-2xs text-destructive"
                              }
                            >
                              {refreshCronPreview.valid
                                ? `${refreshCronPreview.description}${refreshCronPreview.nextRunText ? ` · 下次 ${refreshCronPreview.nextRunText}` : ""}`
                                : refreshCronPreview.error}
                            </p>
                          ) : mode === "create" ? (
                            <p className="text-2xs text-muted-foreground">
                              留空将自动分配每小时错峰刷新计划。
                            </p>
                          ) : null}
                        </div>
                      ) : null}
                    </div>

                    <div className="space-y-2 rounded-md border border-border/60 bg-background/70 p-2.5">
                      <div className="flex items-center justify-between gap-2">
                        <label
                          htmlFor="knowledge-page-full-refresh-enabled"
                          className="text-xs font-medium text-foreground"
                        >
                          定期全量刷新 (fullRefreshCron)
                        </label>
                        <Switch
                          id="knowledge-page-full-refresh-enabled"
                          checked={fullRefreshEnabled}
                          onCheckedChange={(checked) => {
                            setFullRefreshEnabled(checked);
                            if (checked && !fullRefreshCron.trim()) {
                              setFullRefreshCron(DEFAULT_FULL_REFRESH_CRON);
                            }
                          }}
                        />
                      </div>

                      {fullRefreshEnabled ? (
                        <div className="space-y-1.5">
                          <Input
                            id="knowledge-page-full-cron"
                            aria-label="全量刷新 Cron (UTC)"
                            size="sm"
                            font="mono"
                            value={fullRefreshCron}
                            onChange={(event) => setFullRefreshCron(event.currentTarget.value)}
                            placeholder="0 3 * * 0"
                          />
                          <div className="flex flex-wrap items-center gap-1.5">
                            {FULL_REFRESH_CRON_PRESETS.map((preset) => (
                              <button
                                key={preset.cron}
                                type="button"
                                disabled={saving}
                                data-knowledge-full-cron-preset={preset.cron}
                                onClick={() => setFullRefreshCron(preset.cron)}
                                className={cn(
                                  "cursor-pointer rounded border px-2 py-0.5 text-2xs transition-colors",
                                  fullRefreshCron.trim() === preset.cron
                                    ? "border-primary/60 bg-primary/10 font-medium text-foreground"
                                    : "border-border/70 bg-muted/40 text-muted-foreground hover:bg-muted hover:text-foreground",
                                )}
                              >
                                {preset.label}
                              </button>
                            ))}
                          </div>
                          {fullCronPreview ? (
                            <p
                              className={
                                fullCronPreview.valid
                                  ? "text-2xs text-muted-foreground"
                                  : "text-2xs text-destructive"
                              }
                            >
                              {fullCronPreview.valid
                                ? `${fullCronPreview.description}${fullCronPreview.nextRunText ? ` · 下次 ${fullCronPreview.nextRunText}` : ""}`
                                : fullCronPreview.error}
                            </p>
                          ) : null}
                        </div>
                      ) : null}
                    </div>

                    <div className="space-y-1">
                      <label
                        htmlFor="knowledge-page-min-interval"
                        className="text-xs font-medium text-foreground"
                      >
                        最小刷新间隔（秒）
                      </label>
                      <Input
                        id="knowledge-page-min-interval"
                        size="sm"
                        type="number"
                        min={0}
                        value={minRefreshIntervalText}
                        onChange={(event) => setMinRefreshIntervalText(event.currentTarget.value)}
                        placeholder="留空不限"
                      />
                    </div>

                    <div className="space-y-1.5">
                      <span className="text-xs font-medium text-foreground">事实类型</span>
                      <div className="flex flex-wrap gap-2">
                        {FACT_TYPE_OPTIONS.map((opt) => {
                          const checked = factTypes.includes(opt.value);
                          return (
                            <label
                              key={opt.value}
                              className="flex cursor-pointer items-center gap-1.5 text-xs text-foreground"
                            >
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={() => toggleFactType(opt.value)}
                              />
                              <span>{opt.label}</span>
                            </label>
                          );
                        })}
                      </div>
                    </div>

                    <div className="space-y-1">
                      <label
                        htmlFor="knowledge-page-tag-groups"
                        className="text-xs font-medium text-foreground"
                      >
                        复合布尔标签过滤 (tagGroups JSON，可选)
                      </label>
                      <textarea
                        id="knowledge-page-tag-groups"
                        data-knowledge-tag-groups-input="true"
                        rows={3}
                        value={tagGroupsText}
                        onChange={(event) => setTagGroupsText(event.currentTarget.value)}
                        placeholder='例如：[{"and":[{"tags":["repo:t3code"]},{"not":{"tags":["deprecated"]}}]}]'
                        className="w-full resize-y rounded-lg border border-input bg-background px-3 py-2 font-mono text-2xs leading-relaxed text-foreground outline-hidden focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/25"
                      />
                      {tagGroupsPreview && !tagGroupsPreview.ok ? (
                        <p
                          data-knowledge-tag-groups-error="true"
                          className="text-2xs text-destructive"
                        >
                          {tagGroupsPreview.error}
                        </p>
                      ) : (
                        <p className="text-2xs text-muted-foreground">
                          支持 and / or / not 与叶子节点 &#123; tags, match?, resolve?
                          &#125;，配置后优先于普通标签列表。
                        </p>
                      )}
                    </div>

                    <div className="space-y-1">
                      <label
                        htmlFor="knowledge-page-response-schema"
                        className="text-xs font-medium text-foreground"
                      >
                        结构化输出 Schema (responseSchema JSON，可选)
                      </label>
                      <textarea
                        id="knowledge-page-response-schema"
                        data-knowledge-response-schema-input="true"
                        rows={3}
                        value={responseSchemaText}
                        onChange={(event) => setResponseSchemaText(event.currentTarget.value)}
                        placeholder='例如：{"type":"object","properties":{"summary":{"type":"string"}}}'
                        className="w-full resize-y rounded-lg border border-input bg-background px-3 py-2 font-mono text-2xs leading-relaxed text-foreground outline-hidden focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/25"
                      />
                      {responseSchemaPreview && !responseSchemaPreview.ok ? (
                        <p
                          data-knowledge-response-schema-error="true"
                          className="text-2xs text-destructive"
                        >
                          {responseSchemaPreview.error}
                        </p>
                      ) : null}
                    </div>

                    <div className="space-y-2 border-t border-border/50 pt-2">
                      <div className="flex items-center justify-between gap-2">
                        <label
                          htmlFor="knowledge-page-exclude-mm"
                          className="text-xs text-foreground"
                        >
                          排除已有心智模型
                        </label>
                        <Switch
                          id="knowledge-page-exclude-mm"
                          checked={excludeMentalModels}
                          onCheckedChange={setExcludeMentalModels}
                        />
                      </div>
                      <div className="flex items-center justify-between gap-2">
                        <label
                          htmlFor="knowledge-page-include-chunks"
                          className="text-xs text-foreground"
                        >
                          包含原文分块
                        </label>
                        <Switch
                          id="knowledge-page-include-chunks"
                          checked={includeChunks}
                          onCheckedChange={setIncludeChunks}
                        />
                      </div>
                      <div className="flex items-center justify-between gap-2">
                        <label
                          htmlFor="knowledge-page-keep-trace"
                          className="text-xs text-foreground"
                        >
                          保留追踪日志
                        </label>
                        <Switch
                          id="knowledge-page-keep-trace"
                          checked={keepTrace}
                          onCheckedChange={setKeepTrace}
                        />
                      </div>
                    </div>
                  </div>
                ) : null}
              </div>
            </div>
          </DialogPanel>

          <DialogFooter>
            <Button type="button" size="sm" variant="outline" disabled={saving} onClick={onClose}>
              取消
            </Button>
            <Button type="submit" size="sm" disabled={saving} data-knowledge-page-submit="true">
              {saving ? <Spinner size="xs" aria-hidden="true" /> : null}
              <span>{mode === "edit" ? "保存参数" : "创建知识页"}</span>
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
