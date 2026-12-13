/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom workbench rulebooks UI */
import {
  AlertCircleIcon,
  FileCodeIcon,
  FolderGit2Icon,
  GitBranchIcon,
  LanguagesIcon,
  PlusIcon,
  SaveIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { CheckboxMark } from "../../components/ui/checkbox";
import { Input } from "../../components/ui/input";
import { Spinner } from "../../components/ui/spinner";
import { stackedThreadToast, toastManager } from "../../components/ui/toast";
import { cn } from "../../lib/utils";
import { useProjects } from "../../state/entities";
import { SkillMarkdownView } from "../skill-search/SkillMarkdownView";
import { WorkbenchApiError } from "../workbench/api";
import {
  deleteRulebookPack,
  fetchRulebookPack,
  isRulebooksAbortError,
  saveRulebookPack,
  setRulebookPackBindings,
  translateRulebookContent,
  type RulebookPackDetail,
  type RulebooksOverviewResponse,
} from "./api";
import { RulebookHistoryPanel } from "./RulebookHistoryPanel";
import {
  formatRulebookPathForDisplay,
  formatRulebookShortTime,
  isValidRulebookSlug,
} from "./rulebooksHelpers";

const MAX_SUMMARY_LINES = 10;

type EditorTab = "edit" | "bindings" | "history";

interface TranslateState {
  readonly key: string;
  readonly show: boolean;
  readonly translating: boolean;
  readonly translated: string | null;
}

interface RulebookPackEditorPanelProps {
  readonly environmentId: string;
  readonly mode: "create" | "edit";
  readonly packId: string | null;
  readonly overview: RulebooksOverviewResponse;
  readonly defaultGroupId: string;
  readonly onSaved: (pack: RulebookPackDetail) => void;
  readonly onDeleted: (packId: string) => void;
  readonly onBindingsUpdated: (next: {
    readonly repoBindings: Readonly<Record<string, readonly string[]>>;
    readonly projectBindings: Readonly<Record<string, readonly string[]>>;
  }) => void;
  readonly onRolledBack: () => void;
  readonly onCancelCreate: () => void;
  readonly onDirtyRefChange: (dirty: boolean) => void;
}

interface SummaryDraftRow {
  readonly key: string;
  readonly text: string;
}

function toSummaryDraftRows(lines: readonly string[]): SummaryDraftRow[] {
  return lines.map((text, idx) => ({ key: `init-${String(idx)}`, text }));
}

function normalizeSummaryDraft(rows: readonly SummaryDraftRow[]): string[] {
  return rows
    .map((row) => row.text.replace(/\r?\n/gu, " ").replace(/\s+/gu, " ").trim())
    .filter((line) => line.length > 0)
    .slice(0, MAX_SUMMARY_LINES);
}

function stringArraysEqual(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

export function RulebookPackEditorPanel({
  environmentId,
  mode,
  packId,
  overview,
  defaultGroupId,
  onSaved,
  onDeleted,
  onBindingsUpdated,
  onRolledBack,
  onCancelCreate,
  onDirtyRefChange,
}: RulebookPackEditorPanelProps) {
  const allProjects = useProjects();
  const localProjects = allProjects.filter((project) => project.environmentId === environmentId);

  const [activeTab, setActiveTab] = useState<EditorTab>("edit");
  const [reloadNonce, setReloadNonce] = useState(0);

  const [loadState, setLoadState] = useState<{
    readonly key: string;
    readonly pack: RulebookPackDetail | null;
    readonly error: string | null;
  } | null>(null);

  const [draftId, setDraftId] = useState(mode === "edit" && packId ? packId : "");
  const [draftTitle, setDraftTitle] = useState("");
  const [draftGroup, setDraftGroup] = useState(defaultGroupId);
  const [draftDescription, setDraftDescription] = useState("");
  const [draftSummaryLines, setDraftSummaryLines] = useState<readonly SummaryDraftRow[]>([]);
  const nextSummaryRowKeyRef = useRef(0);
  const [draftBody, setDraftBody] = useState("");

  const [selectedRepos, setSelectedRepos] = useState<readonly string[]>([]);
  const [customRepoInput, setCustomRepoInput] = useState("");
  const [selectedProjects, setSelectedProjects] = useState<readonly string[]>([]);
  const [customProjectInput, setCustomProjectInput] = useState("");

  const [saving, setSaving] = useState(false);
  const [savingBindings, setSavingBindings] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [translateState, setTranslateState] = useState<TranslateState | null>(null);
  const translateAbortRef = useRef<AbortController | null>(null);

  const loadKey =
    mode === "edit" && packId ? `${environmentId}\0${packId}\0${String(reloadNonce)}` : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches full SKILL.md pack detail and initializes editable draft fields
  useEffect(() => {
    if (mode !== "edit" || !packId || !loadKey) return;
    const controller = new AbortController();
    void fetchRulebookPack({ environmentId, id: packId }, controller.signal)
      .then((pack) => {
        if (controller.signal.aborted) return;
        setLoadState({ key: loadKey, pack, error: null });
        setDraftId(pack.id);
        setDraftTitle(pack.title);
        setDraftGroup(pack.group);
        setDraftDescription(pack.description);
        setDraftSummaryLines(toSummaryDraftRows(pack.summaryLines));
        setDraftBody(pack.body);
        setSelectedRepos(pack.boundRepos);
        setSelectedProjects(pack.boundProjects);
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted || isRulebooksAbortError(error)) return;
        setLoadState({
          key: loadKey,
          pack: null,
          error: error instanceof WorkbenchApiError ? error.message : "读取规范包内容失败。",
        });
      });
    return () => {
      controller.abort();
    };
  }, [environmentId, mode, packId, loadKey]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- aborts any in-flight translation request when unmounting
  useEffect(() => {
    return () => {
      translateAbortRef.current?.abort();
    };
  }, []);

  const detailLoading = loadKey !== null && (loadState === null || loadState.key !== loadKey);
  const detailError = loadKey !== null && loadState?.key === loadKey ? loadState.error : null;
  const loadedPack = loadKey !== null && loadState?.key === loadKey ? loadState.pack : null;

  const trimmedId = draftId.trim();
  const idValid = mode === "edit" || (trimmedId.length > 0 && isValidRulebookSlug(trimmedId));

  const editDirty =
    mode === "create"
      ? trimmedId.length > 0 ||
        draftTitle.trim().length > 0 ||
        draftDescription.trim().length > 0 ||
        draftBody.trim().length > 0 ||
        draftSummaryLines.some((row) => row.text.trim().length > 0)
      : loadedPack !== null &&
        (draftTitle.trim() !== loadedPack.title ||
          draftGroup !== loadedPack.group ||
          draftDescription.trim() !== loadedPack.description ||
          draftBody !== loadedPack.body ||
          !stringArraysEqual(normalizeSummaryDraft(draftSummaryLines), loadedPack.summaryLines));

  const bindingsDirty =
    mode === "edit" &&
    loadedPack !== null &&
    (!stringArraysEqual(
      [...selectedRepos].toSorted((a, b) => a.localeCompare(b)),
      [...loadedPack.boundRepos].toSorted((a, b) => a.localeCompare(b)),
    ) ||
      !stringArraysEqual(
        [...selectedProjects].toSorted((a, b) => a.localeCompare(b)),
        [...loadedPack.boundProjects].toSorted((a, b) => a.localeCompare(b)),
      ));

  const isDirty = editDirty || bindingsDirty;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors dirty flag into parent ref for unsaved switch guard
  useEffect(() => {
    onDirtyRefChange(isDirty);
    return () => {
      onDirtyRefChange(false);
    };
  }, [isDirty, onDirtyRefChange]);

  const translateKey = `${packId ?? "create"}\0${draftBody}`;
  const showTranslated = translateState?.key === translateKey && translateState.show;
  const translatedContent = translateState?.key === translateKey ? translateState.translated : null;
  const translating = translateState?.key === translateKey && translateState.translating;

  const handleToggleTranslate = async () => {
    if (translating || !draftBody.trim()) return;
    setActionError(null);
    setNotice(null);

    if (showTranslated) {
      setTranslateState((prev) =>
        prev && prev.key === translateKey ? { ...prev, show: false } : prev,
      );
      return;
    }
    if (translatedContent !== null) {
      setTranslateState((prev) =>
        prev && prev.key === translateKey ? { ...prev, show: true } : prev,
      );
      return;
    }

    translateAbortRef.current?.abort();
    const controller = new AbortController();
    translateAbortRef.current = controller;
    const reqKey = translateKey;
    setTranslateState({
      key: reqKey,
      show: false,
      translating: true,
      translated: null,
    });

    try {
      const result = await translateRulebookContent(
        {
          environmentId,
          content: draftBody,
          ...(mode === "edit" && packId ? { packId } : {}),
        },
        controller.signal,
      );
      if (controller.signal.aborted) return;
      if (result.alreadyChinese) {
        setTranslateState(null);
        setNotice("当前正文已为中文");
        return;
      }
      setTranslateState({
        key: reqKey,
        show: true,
        translating: false,
        translated: result.translated,
      });
    } catch (error: unknown) {
      if (controller.signal.aborted || isRulebooksAbortError(error)) return;
      setTranslateState(null);
      setActionError(error instanceof Error ? error.message : "翻译失败，请稍后重试。");
    }
  };

  const handleSavePack = async () => {
    if (saving || !idValid || !trimmedId) return;
    setSaving(true);
    setActionError(null);
    setNotice(null);
    try {
      const result = await saveRulebookPack({
        environmentId,
        id: trimmedId,
        title: draftTitle.trim() || trimmedId,
        description: draftDescription.trim(),
        group: draftGroup || defaultGroupId,
        summaryLines: normalizeSummaryDraft(draftSummaryLines),
        body: draftBody,
      });
      setSaving(false);
      if (loadKey) {
        setLoadState({ key: loadKey, pack: result.pack, error: null });
      }
      setDraftTitle(result.pack.title);
      setDraftDescription(result.pack.description);
      setDraftGroup(result.pack.group);
      setDraftSummaryLines(toSummaryDraftRows(result.pack.summaryLines));
      setDraftBody(result.pack.body);
      setSelectedRepos(result.pack.boundRepos);
      setSelectedProjects(result.pack.boundProjects);
      setNotice(
        result.commitSha
          ? `已保存并提交 (${result.commitSha.slice(0, 7)})`
          : "已保存（内容无变化）",
      );
      onSaved(result.pack);
    } catch (error: unknown) {
      setSaving(false);
      setActionError(error instanceof Error ? error.message : "保存规范包失败，请重试。");
    }
  };

  const handleDeletePack = async () => {
    if (mode !== "edit" || !packId || deleting) return;
    setDeleting(true);
    setActionError(null);
    try {
      await deleteRulebookPack({ environmentId, id: packId });
      setDeleting(false);
      setConfirmDelete(false);
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: "规范包已删除",
          description: packId,
        }),
      );
      onDeleted(packId);
    } catch (error: unknown) {
      setDeleting(false);
      setActionError(error instanceof Error ? error.message : "删除规范包失败。");
    }
  };

  const handleSaveBindings = async () => {
    if (mode !== "edit" || !packId || savingBindings) return;
    setSavingBindings(true);
    setActionError(null);
    setNotice(null);
    try {
      const result = await setRulebookPackBindings({
        environmentId,
        packId,
        repos: selectedRepos,
        projects: selectedProjects,
      });
      setSavingBindings(false);
      if (loadKey && loadedPack) {
        setLoadState({
          key: loadKey,
          pack: {
            ...loadedPack,
            boundRepos: [...selectedRepos].toSorted((a, b) => a.localeCompare(b)),
            boundProjects: [...selectedProjects].toSorted((a, b) => a.localeCompare(b)),
          },
          error: null,
        });
      }
      setNotice(
        result.commitSha ? `绑定已保存并提交 (${result.commitSha.slice(0, 7)})` : "绑定无变化",
      );
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: "跨仓绑定已更新",
          ...(result.commitSha ? { description: `提交 ${result.commitSha.slice(0, 7)}` } : {}),
        }),
      );
      onBindingsUpdated({
        repoBindings: result.repoBindings,
        projectBindings: result.projectBindings,
      });
    } catch (error: unknown) {
      setSavingBindings(false);
      setActionError(error instanceof Error ? error.message : "保存跨仓绑定失败。");
    }
  };

  const toggleRepoSelection = (repoKey: string) => {
    setSelectedRepos((prev) =>
      prev.includes(repoKey) ? prev.filter((item) => item !== repoKey) : [...prev, repoKey],
    );
  };

  const handleAddCustomRepo = () => {
    const trimmed = customRepoInput.trim();
    if (!trimmed) return;
    if (!selectedRepos.includes(trimmed)) {
      setSelectedRepos((prev) => [...prev, trimmed]);
    }
    setCustomRepoInput("");
  };

  const toggleProjectSelection = (projectKey: string) => {
    setSelectedProjects((prev) =>
      prev.includes(projectKey)
        ? prev.filter((item) => item !== projectKey)
        : [...prev, projectKey],
    );
  };

  const handleAddCustomProject = () => {
    const trimmed = customProjectInput.trim();
    if (!trimmed) return;
    if (!selectedProjects.includes(trimmed)) {
      setSelectedProjects((prev) => [...prev, trimmed]);
    }
    setCustomProjectInput("");
  };

  const availableRepoNames = new Set(overview.availableRepos.map((repo) => repo.name));
  const customBoundRepos = selectedRepos.filter((repo) => !availableRepoNames.has(repo));
  const knownProjectIds = new Set<string>(localProjects.map((project) => project.id));
  const customBoundProjects = selectedProjects.filter((proj) => !knownProjectIds.has(proj));

  const updatedLabel = formatRulebookShortTime(loadedPack?.updatedAt ?? null);

  if (detailLoading) {
    return (
      <div className="flex flex-1 items-center justify-center gap-2 text-xs text-muted-foreground">
        <Spinner size="sm" aria-hidden="true" />
        <span>正在读取规范包…</span>
      </div>
    );
  }

  if (detailError) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
        <p role="alert" className="text-xs text-destructive">
          {detailError}
        </p>
        <Button
          type="button"
          size="xs"
          variant="outline"
          onClick={() => setReloadNonce((n) => n + 1)}
        >
          重试
        </Button>
      </div>
    );
  }

  return (
    <div
      data-rulebook-editor-panel="true"
      className="flex min-h-0 flex-1 flex-col overflow-hidden bg-background"
      onKeyDown={(event) => {
        if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
          event.preventDefault();
          if (activeTab === "edit" && idValid && trimmedId && !saving) {
            void handleSavePack();
          } else if (activeTab === "bindings" && mode === "edit" && !savingBindings) {
            void handleSaveBindings();
          }
        }
      }}
    >
      {/* Top tab & metadata strip */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border/70 px-5 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <h2 className="truncate text-sm font-semibold text-foreground">
            {mode === "create" ? "新建规范包" : loadedPack?.title || packId}
          </h2>
          {mode === "edit" && packId ? (
            <span className="rounded bg-muted/60 px-1.5 py-0.5 font-mono text-2xs text-muted-foreground">
              {packId}
            </span>
          ) : null}
          {isDirty ? (
            <Badge variant="warning" size="sm">
              未保存
            </Badge>
          ) : null}
        </div>

        {mode === "edit" ? (
          <div className="flex items-center gap-1 rounded-lg bg-muted/50 p-0.5">
            <button
              type="button"
              data-rulebook-subtab="edit"
              onClick={() => setActiveTab("edit")}
              className={cn(
                "rounded-md px-2.5 py-1 text-xs transition-colors",
                activeTab === "edit"
                  ? "bg-background font-medium text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              编辑
            </button>
            <button
              type="button"
              data-rulebook-subtab="bindings"
              onClick={() => setActiveTab("bindings")}
              className={cn(
                "rounded-md px-2.5 py-1 text-xs transition-colors",
                activeTab === "bindings"
                  ? "bg-background font-medium text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              跨仓绑定
              {selectedRepos.length + selectedProjects.length > 0
                ? ` (${String(selectedRepos.length + selectedProjects.length)})`
                : ""}
            </button>
            <button
              type="button"
              data-rulebook-subtab="history"
              onClick={() => setActiveTab("history")}
              className={cn(
                "rounded-md px-2.5 py-1 text-xs transition-colors",
                activeTab === "history"
                  ? "bg-background font-medium text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              Git 历史与回滚
            </button>
          </div>
        ) : null}
      </div>

      {actionError ? (
        <div
          role="alert"
          className="mx-5 mt-3 flex shrink-0 items-center gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
        >
          <AlertCircleIcon className="size-3.5 shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1">{actionError}</span>
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label="关闭错误提示"
            onClick={() => setActionError(null)}
          >
            <XIcon className="size-3.5" />
          </Button>
        </div>
      ) : null}

      {activeTab === "history" && mode === "edit" && packId ? (
        <RulebookHistoryPanel
          environmentId={environmentId}
          packId={packId}
          onRolledBack={() => {
            setReloadNonce((n) => n + 1);
            onRolledBack();
          }}
        />
      ) : activeTab === "bindings" && mode === "edit" && packId ? (
        <>
          <div
            data-rulebook-bindings-panel="true"
            className="min-h-0 flex-1 overflow-y-auto px-5 py-4 scrollbar-gutter-both"
          >
            <div className="mx-auto flex max-w-3xl flex-col gap-5">
              {/* Repo bindings */}
              <section className="space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5">
                    <FolderGit2Icon className="size-4 text-muted-foreground" aria-hidden="true" />
                    <h3 className="text-xs font-semibold text-foreground">绑定仓库</h3>
                  </div>
                  <span className="text-2xs tabular-nums text-muted-foreground">
                    已选 {selectedRepos.length} 项
                  </span>
                </div>

                {overview.availableRepos.length > 0 ? (
                  <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                    {overview.availableRepos.map((repo) => {
                      const checked = selectedRepos.includes(repo.name);
                      return (
                        <button
                          key={repo.id}
                          type="button"
                          role="checkbox"
                          aria-checked={checked}
                          data-binding-repo={repo.name}
                          disabled={savingBindings}
                          onClick={() => toggleRepoSelection(repo.name)}
                          className={cn(
                            "flex items-center gap-2 rounded-lg border px-3 py-2 text-left transition-colors",
                            checked
                              ? "border-primary/40 bg-primary/5"
                              : "border-border/70 hover:bg-muted/40",
                          )}
                        >
                          <CheckboxMark checked={checked} />
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-xs font-medium text-foreground">
                              {repo.name}
                            </span>
                            <span className="block truncate font-mono text-2xs text-muted-foreground">
                              {formatRulebookPathForDisplay(repo.path)}
                            </span>
                          </span>
                        </button>
                      );
                    })}
                  </div>
                ) : (
                  <p className="text-xs text-muted-foreground">
                    未扫描到本机仓库，可下方手动添加仓库名或绝对路径。
                  </p>
                )}

                {customBoundRepos.length > 0 ? (
                  <div className="flex flex-wrap items-center gap-1.5">
                    {customBoundRepos.map((repo) => (
                      <span
                        key={repo}
                        className="inline-flex items-center gap-1 rounded-md border border-border bg-muted/40 px-2 py-0.5 font-mono text-xs text-foreground"
                      >
                        <span>{repo}</span>
                        <button
                          type="button"
                          aria-label={`移除仓库 ${repo}`}
                          disabled={savingBindings}
                          onClick={() => toggleRepoSelection(repo)}
                          className="text-muted-foreground hover:text-foreground"
                        >
                          <XIcon className="size-3" />
                        </button>
                      </span>
                    ))}
                  </div>
                ) : null}

                <div className="flex items-center gap-2">
                  <div className="min-w-0 flex-1">
                    <Input
                      size="sm"
                      aria-label="添加自定义仓库名或路径"
                      value={customRepoInput}
                      disabled={savingBindings}
                      onChange={(event) => setCustomRepoInput(event.currentTarget.value)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") {
                          event.preventDefault();
                          handleAddCustomRepo();
                        }
                      }}
                      placeholder="输入自定义仓库名或路径，例如 my-repo 或 ~/code/app"
                    />
                  </div>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={savingBindings || !customRepoInput.trim()}
                    onClick={handleAddCustomRepo}
                  >
                    <PlusIcon className="size-3.5" />
                    添加
                  </Button>
                </div>
              </section>

              {/* Project bindings */}
              <section className="space-y-2.5 border-t border-border/60 pt-4">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5">
                    <GitBranchIcon className="size-4 text-muted-foreground" aria-hidden="true" />
                    <h3 className="text-xs font-semibold text-foreground">绑定项目</h3>
                  </div>
                  <span className="text-2xs tabular-nums text-muted-foreground">
                    已选 {selectedProjects.length} 项
                  </span>
                </div>

                {localProjects.length > 0 ? (
                  <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                    {localProjects.map((project) => {
                      const checked = selectedProjects.includes(project.id);
                      return (
                        <button
                          key={project.id}
                          type="button"
                          role="checkbox"
                          aria-checked={checked}
                          data-binding-project={project.id}
                          disabled={savingBindings}
                          onClick={() => toggleProjectSelection(project.id)}
                          className={cn(
                            "flex items-center gap-2 rounded-lg border px-3 py-2 text-left transition-colors",
                            checked
                              ? "border-primary/40 bg-primary/5"
                              : "border-border/70 hover:bg-muted/40",
                          )}
                        >
                          <CheckboxMark checked={checked} />
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-xs font-medium text-foreground">
                              {project.title}
                            </span>
                            <span className="block truncate font-mono text-2xs text-muted-foreground">
                              {formatRulebookPathForDisplay(project.workspaceRoot)}
                            </span>
                          </span>
                        </button>
                      );
                    })}
                  </div>
                ) : null}

                {customBoundProjects.length > 0 ? (
                  <div className="flex flex-wrap items-center gap-1.5">
                    {customBoundProjects.map((proj) => (
                      <span
                        key={proj}
                        className="inline-flex items-center gap-1 rounded-md border border-border bg-muted/40 px-2 py-0.5 font-mono text-xs text-foreground"
                      >
                        <span>{proj}</span>
                        <button
                          type="button"
                          aria-label={`移除项目 ${proj}`}
                          disabled={savingBindings}
                          onClick={() => toggleProjectSelection(proj)}
                          className="text-muted-foreground hover:text-foreground"
                        >
                          <XIcon className="size-3" />
                        </button>
                      </span>
                    ))}
                  </div>
                ) : null}

                <div className="flex items-center gap-2">
                  <div className="min-w-0 flex-1">
                    <Input
                      size="sm"
                      aria-label="添加自定义项目 ID 或目录路径"
                      value={customProjectInput}
                      disabled={savingBindings}
                      onChange={(event) => setCustomProjectInput(event.currentTarget.value)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") {
                          event.preventDefault();
                          handleAddCustomProject();
                        }
                      }}
                      placeholder="输入项目 ID 或项目目录路径…"
                    />
                  </div>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={savingBindings || !customProjectInput.trim()}
                    onClick={handleAddCustomProject}
                  >
                    <PlusIcon className="size-3.5" />
                    添加
                  </Button>
                </div>
              </section>
            </div>
          </div>

          <div className="flex shrink-0 items-center justify-between gap-2 border-t border-border/70 px-5 py-2.5">
            <span className="truncate text-xs text-muted-foreground">
              {notice || "保存后将自动提交至本地规范仓，关联仓库下轮对话即生效"}
            </span>
            <Button
              type="button"
              size="xs"
              disabled={savingBindings}
              onClick={() => void handleSaveBindings()}
            >
              {savingBindings ? (
                <Spinner size="xs" aria-hidden="true" />
              ) : (
                <SaveIcon className="size-3.5" />
              )}
              保存绑定
            </Button>
          </div>
        </>
      ) : (
        <>
          <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-5 py-4">
            {/* Metadata fields */}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-12">
              <div className="space-y-1 sm:col-span-5">
                <label
                  htmlFor="rulebook-title-input"
                  className="block text-xs font-medium text-foreground"
                >
                  标题
                </label>
                <Input
                  id="rulebook-title-input"
                  size="sm"
                  aria-label="规范标题"
                  value={draftTitle}
                  disabled={saving}
                  onChange={(event) => setDraftTitle(event.currentTarget.value)}
                  placeholder="例如：T3 前端工程规范"
                />
              </div>

              <div className="space-y-1 sm:col-span-4">
                <label
                  htmlFor="rulebook-id-input"
                  className="block text-xs font-medium text-foreground"
                >
                  规范 ID（slug）
                </label>
                {mode === "create" ? (
                  <>
                    <Input
                      id="rulebook-id-input"
                      size="sm"
                      aria-label="规范 ID"
                      value={draftId}
                      disabled={saving}
                      onChange={(event) => setDraftId(event.currentTarget.value)}
                      placeholder="例如：t3-web-rules"
                    />
                    {trimmedId.length > 0 && !idValid ? (
                      <p className="text-2xs text-destructive">
                        仅限小写字母、数字和连字符，不能以连字符开头
                      </p>
                    ) : null}
                  </>
                ) : (
                  <div className="flex h-7 items-center rounded-md border border-border/60 bg-muted/40 px-2.5 font-mono text-xs text-muted-foreground">
                    {draftId}
                  </div>
                )}
              </div>

              <div className="space-y-1 sm:col-span-3">
                <label
                  htmlFor="rulebook-group-select"
                  className="block text-xs font-medium text-foreground"
                >
                  虚拟分组
                </label>
                <select
                  id="rulebook-group-select"
                  aria-label="虚拟分组"
                  value={draftGroup}
                  disabled={saving}
                  onChange={(event) => setDraftGroup(event.target.value)}
                  className="h-7 w-full rounded-md border border-input bg-background px-2 text-xs text-foreground outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/30 disabled:opacity-60"
                >
                  {overview.groups.map((group) => (
                    <option key={group.id} value={group.id}>
                      {group.label}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="space-y-1">
              <label
                htmlFor="rulebook-description-input"
                className="block text-xs font-medium text-foreground"
              >
                触发场景
              </label>
              <Input
                id="rulebook-description-input"
                size="sm"
                aria-label="触发场景"
                value={draftDescription}
                disabled={saving}
                onChange={(event) => setDraftDescription(event.currentTarget.value)}
                placeholder="一句话说明适用场景，例如：修改前端页面、组件或提交校验前必须查阅"
              />
            </div>

            {/* Hard-constraint summary lines (max 10) */}
            <div className="space-y-2 rounded-xl border border-border/70 bg-muted/15 p-3">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="text-xs font-medium text-foreground">硬约束红线摘要</span>
                  <span className="text-2xs tabular-nums text-muted-foreground">
                    {draftSummaryLines.length}/{MAX_SUMMARY_LINES}
                  </span>
                </div>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={saving || draftSummaryLines.length >= MAX_SUMMARY_LINES}
                  onClick={() => {
                    nextSummaryRowKeyRef.current += 1;
                    const nextKey = `row-${String(nextSummaryRowKeyRef.current)}`;
                    setDraftSummaryLines((prev) => [...prev, { key: nextKey, text: "" }]);
                  }}
                >
                  <PlusIcon className="size-3.5" />
                  添加红线
                </Button>
              </div>

              {draftSummaryLines.length === 0 ? (
                <p className="text-2xs text-muted-foreground">
                  每条摘要会在发送前注入的规范索引卡片中单行展示，最多 10 条。
                </p>
              ) : (
                <div className="flex flex-col gap-1.5">
                  {draftSummaryLines.map((row, index) => (
                    <div key={row.key} className="flex items-center gap-1.5">
                      <span className="w-5 shrink-0 text-right font-mono text-2xs text-muted-foreground">
                        {index + 1}.
                      </span>
                      <div className="min-w-0 flex-1">
                        <Input
                          size="sm"
                          aria-label={`红线摘要 ${String(index + 1)}`}
                          value={row.text}
                          disabled={saving}
                          onChange={(event) => {
                            const nextValue = event.currentTarget.value;
                            setDraftSummaryLines((prev) =>
                              prev.map((item) =>
                                item.key === row.key ? { ...item, text: nextValue } : item,
                              ),
                            );
                          }}
                          placeholder="输入一条不可违反的红线底线…"
                        />
                      </div>
                      <Button
                        type="button"
                        size="icon-xs"
                        variant="ghost"
                        aria-label={`删除红线摘要 ${String(index + 1)}`}
                        disabled={saving}
                        onClick={() =>
                          setDraftSummaryLines((prev) =>
                            prev.filter((item) => item.key !== row.key),
                          )
                        }
                      >
                        <XIcon className="size-3.5" />
                      </Button>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Attached scripts strip */}
            {loadedPack && loadedPack.scriptFiles.length > 0 ? (
              <div
                data-rulebook-scripts-strip="true"
                className="flex flex-wrap items-center gap-1.5 rounded-lg border border-border/60 bg-muted/20 px-3 py-2 text-xs"
              >
                <FileCodeIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                <span className="text-muted-foreground">附带脚本：</span>
                {loadedPack.scriptFiles.map((file) => (
                  <Badge key={file} variant="secondary" size="sm">
                    {file}
                  </Badge>
                ))}
              </div>
            ) : null}

            {/* SKILL.md markdown body + translate toggle */}
            <div className="flex min-h-64 flex-1 flex-col gap-1.5">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <label
                    htmlFor="rulebook-body-textarea"
                    className="text-xs font-medium text-foreground"
                  >
                    SKILL.md 正文
                  </label>
                  {showTranslated ? (
                    <Badge variant="info" size="sm">
                      中文译文（只读）
                    </Badge>
                  ) : null}
                </div>

                <Button
                  type="button"
                  size="xs"
                  variant={showTranslated ? "secondary" : "outline"}
                  disabled={translating || !draftBody.trim()}
                  data-rulebook-translate-btn="true"
                  onClick={() => void handleToggleTranslate()}
                >
                  {translating ? (
                    <Spinner size="xs" aria-hidden="true" />
                  ) : (
                    <LanguagesIcon className="size-3.5" />
                  )}
                  {translating ? "翻译中…" : showTranslated ? "查看原文" : "译为中文"}
                </Button>
              </div>

              {showTranslated && translatedContent !== null ? (
                <div
                  aria-label="规范正文中文译文"
                  data-rulebook-translated-view="true"
                  className="min-h-64 flex-1 overflow-y-auto rounded-lg border border-border bg-muted/20 px-4 py-3"
                >
                  <SkillMarkdownView markdown={translatedContent} />
                </div>
              ) : (
                <textarea
                  id="rulebook-body-textarea"
                  aria-label="SKILL.md 正文编辑器"
                  value={draftBody}
                  disabled={saving}
                  onChange={(event) => {
                    translateAbortRef.current?.abort();
                    translateAbortRef.current = null;
                    setDraftBody(event.target.value);
                  }}
                  placeholder="编写 Markdown 规范正文（支持标题、列表、代码块与核查清单）…"
                  spellCheck={false}
                  className="min-h-64 flex-1 w-full resize-y rounded-lg border border-input bg-background px-3.5 py-3 font-mono text-xs leading-6 text-foreground outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/30 disabled:opacity-60"
                />
              )}
            </div>
          </div>

          {/* Bottom action bar */}
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-border/70 px-5 py-2.5">
            <div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
              {notice ? (
                <span className="truncate text-foreground">{notice}</span>
              ) : updatedLabel ? (
                <span className="truncate">更新于 {updatedLabel}</span>
              ) : (
                <span className="truncate">保存时自动创建 Git 提交</span>
              )}
            </div>

            <div className="flex shrink-0 items-center gap-2">
              {mode === "create" ? (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  disabled={saving}
                  onClick={onCancelCreate}
                >
                  取消
                </Button>
              ) : confirmDelete ? (
                <div className="flex items-center gap-1.5">
                  <Button
                    type="button"
                    size="xs"
                    variant="destructive"
                    disabled={deleting}
                    onClick={() => void handleDeletePack()}
                  >
                    {deleting ? <Spinner size="xs" aria-hidden="true" /> : null}
                    确认删除
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    disabled={deleting}
                    onClick={() => setConfirmDelete(false)}
                  >
                    取消
                  </Button>
                </div>
              ) : (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost-destructive"
                  disabled={saving || deleting}
                  onClick={() => setConfirmDelete(true)}
                >
                  <Trash2Icon className="size-3.5" />
                  删除
                </Button>
              )}

              <Button
                type="button"
                size="xs"
                disabled={saving || deleting || !trimmedId || !idValid}
                onClick={() => void handleSavePack()}
              >
                {saving ? (
                  <Spinner size="xs" aria-hidden="true" />
                ) : (
                  <SaveIcon className="size-3.5" />
                )}
                保存
              </Button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
