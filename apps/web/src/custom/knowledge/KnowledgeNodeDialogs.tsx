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
  type KnowledgeCustomPageSummary,
  type KnowledgeFolderNode,
  type KnowledgePageDetail,
  type KnowledgeTreeNode,
} from "./api";
import { inspectUtcCron } from "./cronUtils";

const DEFAULT_FULL_REFRESH_CRON = "0 3 * * 0";
const FACT_TYPE_OPTIONS: ReadonlyArray<{
  readonly value: HindsightFactType;
  readonly label: string;
}> = [
  { value: "world", label: "世界事实 (world)" },
  { value: "experience", label: "经历记忆 (experience)" },
  { value: "observation", label: "归纳观察 (observation)" },
];

export interface FolderOption {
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

function parseTagList(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[,，\n]/u)) {
    const trimmed = part.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function countFolderDescendantPages(folder: KnowledgeFolderNode): number {
  let count = 0;
  for (const child of folder.children) {
    if (child.kind === "page") count += 1;
    else count += countFolderDescendantPages(child);
  }
  return count;
}

export function KnowledgeFolderDialog({
  open,
  mode,
  environmentId,
  bankId,
  folderOptions,
  initialFolder,
  onSaved,
  onClose,
}: {
  readonly open: boolean;
  readonly mode: "create" | "edit";
  readonly environmentId: EnvironmentId;
  readonly bankId: string;
  readonly folderOptions: readonly FolderOption[];
  readonly initialFolder?: KnowledgeFolderNode | null;
  readonly onSaved: (folder: KnowledgeFolderNode) => void;
  readonly onClose: () => void;
}) {
  const [name, setName] = useState(initialFolder?.name ?? "");
  const [parentId, setParentId] = useState<string>(initialFolder?.parentId ?? "");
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
  const descendantPages = countFolderDescendantPages(folder);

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
              确认删除目录「{folder.folderPath}」？
              {descendantPages > 0
                ? `该目录下的 ${String(descendantPages)} 个自定义知识页也会一并删除，操作不可撤销。`
                : "操作不可撤销。"}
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

export function KnowledgePageDialog({
  open,
  mode,
  environmentId,
  bankId,
  folderOptions,
  initialPage,
  onSaved,
  onClose,
}: {
  readonly open: boolean;
  readonly mode: "create" | "edit";
  readonly environmentId: EnvironmentId;
  readonly bankId: string;
  readonly folderOptions: readonly FolderOption[];
  readonly initialPage?: KnowledgePageDetail | null;
  readonly onSaved: (page: KnowledgeCustomPageSummary) => void;
  readonly onClose: () => void;
}) {
  const existingTrigger = initialPage?.trigger ?? null;
  const bankOptions = useMemoryBankOptions(environmentId, bankId, open);

  const [name, setName] = useState(initialPage?.name ?? "");
  const [parentId, setParentId] = useState(initialPage?.parentId ?? "");
  const [sourceQuery, setSourceQuery] = useState(initialPage?.sourceQuery ?? "");
  const [consultScenario, setConsultScenario] = useState(initialPage?.consultScenario ?? "");
  const [globalConsult, setGlobalConsult] = useState(initialPage?.globalConsult ?? false);

  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [tagsText, setTagsText] = useState((initialPage?.tags ?? []).join(", "));
  const [tagsMatch, setTagsMatch] = useState<HindsightTagsMatch>(
    existingTrigger?.tagsMatch ?? "all",
  );
  const [maxTokensText, setMaxTokensText] = useState(String(initialPage?.maxTokens ?? 4096));
  const [triggerMode, setTriggerMode] = useState<HindsightPageTriggerMode>(
    existingTrigger?.mode ?? "delta",
  );
  const [refreshAfterConsolidation, setRefreshAfterConsolidation] = useState(
    existingTrigger?.refreshAfterConsolidation === true,
  );
  const [refreshCron, setRefreshCron] = useState(existingTrigger?.refreshCron ?? "");
  const [fullRefreshCron, setFullRefreshCron] = useState(
    mode === "create" ? DEFAULT_FULL_REFRESH_CRON : (existingTrigger?.fullRefreshCron ?? ""),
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

  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refreshCronPreview =
    !refreshAfterConsolidation && refreshCron.trim().length > 0
      ? inspectUtcCron(refreshCron)
      : null;
  const fullCronPreview =
    fullRefreshCron.trim().length > 0 ? inspectUtcCron(fullRefreshCron) : null;

  const toggleFactType = (value: HindsightFactType) => {
    setFactTypes((prev) =>
      prev.includes(value) ? prev.filter((item) => item !== value) : [...prev, value],
    );
  };

  const appendSuggestedTag = (tag: string) => {
    const existing = parseTagList(tagsText);
    if (existing.includes(tag)) return;
    setTagsText([...existing, tag].join(", "));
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
      setError("容量上限需为 256 到 8192 之间的整数。");
      return;
    }
    if (factTypes.length === 0) {
      setError("请至少保留一种事实类型。");
      return;
    }
    if (refreshCronPreview && !refreshCronPreview.valid) {
      setError(`定时刷新 Cron 无效：${refreshCronPreview.error}`);
      return;
    }
    if (fullCronPreview && !fullCronPreview.valid) {
      setError(`全量刷新 Cron 无效：${fullCronPreview.error}`);
      return;
    }

    let minRefreshIntervalSeconds: number | null | undefined;
    if (minRefreshIntervalText.trim().length > 0) {
      const parsedInterval = Number.parseInt(minRefreshIntervalText.trim(), 10);
      if (!Number.isInteger(parsedInterval) || parsedInterval < 0) {
        setError("最小刷新间隔需为非负整数。");
        return;
      }
      minRefreshIntervalSeconds = parsedInterval;
    } else if (existingTrigger?.minRefreshIntervalSeconds != null) {
      minRefreshIntervalSeconds = null;
    }

    // Preserve untouched advanced trigger fields when editing an existing page.
    const nextTrigger: HindsightPageTriggerData = {
      ...(existingTrigger?.tagGroups !== undefined ? { tagGroups: existingTrigger.tagGroups } : {}),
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
      ...(existingTrigger?.responseSchema !== undefined
        ? { responseSchema: existingTrigger.responseSchema }
        : {}),
      mode: triggerMode,
      ...(refreshAfterConsolidation
        ? { refreshAfterConsolidation: true, refreshCron: null }
        : refreshCron.trim().length > 0
          ? { refreshAfterConsolidation: false, refreshCron: refreshCron.trim() }
          : mode === "edit"
            ? { refreshAfterConsolidation: false, refreshCron: null }
            : {}),
      fullRefreshCron: fullRefreshCron.trim().length > 0 ? fullRefreshCron.trim() : null,
      ...(minRefreshIntervalSeconds !== undefined ? { minRefreshIntervalSeconds } : {}),
      factTypes,
      tagsMatch,
      ...(budget ? { budget } : existingTrigger?.budget ? { budget: null } : {}),
      excludeMentalModels,
      includeChunks,
      keepTrace,
    };

    setSaving(true);
    setError(null);
    try {
      const tags = parseTagList(tagsText);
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
              tags,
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
              tags,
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

  const suggestedTags = (bankOptions.data?.tags ?? []).slice(0, 8);

  return (
    <Dialog open={open} onOpenChange={(nextOpen) => (!nextOpen ? onClose() : undefined)}>
      <DialogPopup className="max-w-lg" data-knowledge-page-dialog="true">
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
                  <span className="text-2xs">标签、容量与刷新计划</span>
                </button>

                {advancedOpen ? (
                  <div
                    data-knowledge-advanced-panel="true"
                    className="space-y-3 border-t border-border/60 p-3"
                  >
                    <div className="space-y-1">
                      <label
                        htmlFor="knowledge-page-tags"
                        className="text-xs font-medium text-foreground"
                      >
                        标签（逗号分隔）
                      </label>
                      <Input
                        id="knowledge-page-tags"
                        size="sm"
                        value={tagsText}
                        onChange={(event) => setTagsText(event.currentTarget.value)}
                        placeholder="例如：deploy, ops"
                      />
                      {suggestedTags.length > 0 ? (
                        <div className="flex flex-wrap gap-1 pt-1">
                          {suggestedTags.map((item) => (
                            <button
                              key={item.tag}
                              type="button"
                              onClick={() => appendSuggestedTag(item.tag)}
                              className="cursor-pointer rounded border border-border bg-background px-1.5 py-0.5 text-2xs text-muted-foreground hover:bg-accent hover:text-foreground"
                            >
                              + {item.tag}
                            </button>
                          ))}
                        </div>
                      ) : null}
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

                    <div className="flex items-center justify-between gap-2">
                      <label
                        htmlFor="knowledge-page-consolidation"
                        className="text-xs font-medium text-foreground"
                      >
                        记忆整合后自动刷新
                      </label>
                      <Switch
                        id="knowledge-page-consolidation"
                        checked={refreshAfterConsolidation}
                        onCheckedChange={setRefreshAfterConsolidation}
                      />
                    </div>

                    {!refreshAfterConsolidation ? (
                      <div className="space-y-1">
                        <label
                          htmlFor="knowledge-page-cron"
                          className="text-xs font-medium text-foreground"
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
                            mode === "create" ? "留空则按每小时错峰默认计划" : "留空则仅手动刷新"
                          }
                        />
                        {refreshCronPreview ? (
                          <p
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
                        ) : null}
                      </div>
                    ) : null}

                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <div className="space-y-1">
                        <label
                          htmlFor="knowledge-page-full-cron"
                          className="text-xs font-medium text-foreground"
                        >
                          全量刷新 Cron (UTC)
                        </label>
                        <Input
                          id="knowledge-page-full-cron"
                          size="sm"
                          font="mono"
                          value={fullRefreshCron}
                          onChange={(event) => setFullRefreshCron(event.currentTarget.value)}
                          placeholder="0 3 * * 0"
                        />
                        {fullCronPreview ? (
                          <p
                            className={
                              fullCronPreview.valid
                                ? "text-2xs text-muted-foreground"
                                : "text-2xs text-destructive"
                            }
                          >
                            {fullCronPreview.valid
                              ? fullCronPreview.description
                              : fullCronPreview.error}
                          </p>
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
