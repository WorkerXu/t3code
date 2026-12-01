/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom workbench remember-memory dialog */
import { BookmarkPlusIcon, CheckIcon, Wand2Icon, XIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Spinner } from "../../components/ui/spinner";
import {
  WorkbenchApiError,
  draftMemoryFromConversation,
  fetchMemoryList,
  saveMemoryToMagpie,
  type MagpieMemoryItemData,
  type MagpieMemoryKind,
  type MagpieMemoryProjectData,
  type MemoryDraftResponseData,
  type MemoryDraftTurnInput,
} from "../workbench/api";
import {
  MEMORY_KIND_LABELS,
  MEMORY_KIND_OPTIONS,
  formatMemorySummary,
  useMemoryAssistStore,
} from "./memoryAssistStore";

export interface RememberMemoryDialogProps {
  readonly environmentId: string;
  readonly projectCwd: string | null;
  readonly targetText: string;
  readonly turns: readonly MemoryDraftTurnInput[];
  readonly onClose: () => void;
}

export function RememberMemoryDialog({
  environmentId,
  projectCwd,
  targetText,
  turns,
  onClose,
}: RememberMemoryDialogProps) {
  const bumpRevision = useMemoryAssistStore((state) => state.bumpRevision);
  const [mode, setMode] = useState<"conversation" | "single">("conversation");
  const [draftState, setDraftState] = useState<{
    readonly mode: "conversation" | "single" | null;
    readonly notice: string | null;
    readonly pending: MemoryDraftResponseData | null;
  }>({ mode: null, notice: null, pending: null });

  const [projects, setProjects] = useState<readonly MagpieMemoryProjectData[]>([]);
  const [currentProjectKey, setCurrentProjectKey] = useState<string | null>(null);
  const [similarMemories, setSimilarMemories] = useState<readonly MagpieMemoryItemData[]>([]);
  const [overwriteId, setOverwriteId] = useState<string | null>(null);

  const [text, setText] = useState("");
  const [kind, setKind] = useState<MagpieMemoryKind>("procedure");
  const [scope, setScope] = useState("global");
  const [why, setWhy] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);

  const userEditedRef = useRef(false);
  const drafting = draftState.mode !== mode;
  const draftNotice = draftState.mode === mode ? draftState.notice : null;
  const pendingDraft = draftState.mode === mode ? draftState.pending : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads Magpie project scopes for the scope selector on open
  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    void fetchMemoryList(environmentId, { projectCwd }, controller.signal)
      .then((res) => {
        if (!active) return;
        setProjects(res.projects);
        setCurrentProjectKey(res.currentProjectKey);
      })
      .catch(() => undefined);
    return () => {
      active = false;
      controller.abort();
    };
  }, [environmentId, projectCwd]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- requests a structured memory draft from the sidecar when opened or when extraction mode switches
  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    void draftMemoryFromConversation(
      environmentId,
      { targetText, turns, mode, projectCwd },
      controller.signal,
    )
      .then((draft) => {
        if (!active) return;
        setSimilarMemories(draft.similarMemories);
        const notice = draft.fallback && draft.error ? draft.error : null;
        if (userEditedRef.current) {
          setDraftState({ mode, notice, pending: draft });
        } else {
          setText(draft.text);
          setKind(draft.kind);
          setScope(draft.scope);
          setWhy(draft.why);
          setDraftState({ mode, notice, pending: null });
        }
      })
      .catch((error: unknown) => {
        if (!active || controller.signal.aborted) return;
        const notice =
          error instanceof WorkbenchApiError
            ? error.message
            : "提炼失败，已填入原文，可手动修改后保存。";
        if (!userEditedRef.current) {
          setText(targetText.trim().slice(0, 600));
        }
        setDraftState({ mode, notice, pending: null });
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [environmentId, projectCwd, targetText, turns, mode]);

  const handleSave = async () => {
    if (saving || !text.trim()) return;
    setSaving(true);
    setSaveError(null);
    try {
      const res = await saveMemoryToMagpie(environmentId, {
        id: overwriteId,
        text: text.trim(),
        kind,
        scope,
        why: why.trim(),
      });
      bumpRevision();
      setSavedNotice(res.updated ? "已更新 Magpie 中的该条记忆" : "已保存到 Magpie 记忆库");
      window.setTimeout(() => onClose(), 550);
    } catch (error) {
      setSaveError(
        error instanceof WorkbenchApiError ? error.message : "保存到 Magpie 失败，请重试。",
      );
      setSaving(false);
    }
  };

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !saving) onClose();
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !saving) {
          event.preventDefault();
          onClose();
          return;
        }
        if ((event.metaKey || event.ctrlKey) && (event.key === "Enter" || event.key === "s")) {
          event.preventDefault();
          void handleSave();
        }
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="记住到 Magpie"
        className="flex max-h-[86vh] w-full max-w-xl flex-col overflow-hidden rounded-xl border border-border bg-card text-card-foreground shadow-xl"
      >
        <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-3">
          <div className="flex items-center gap-2">
            <BookmarkPlusIcon className="size-4 text-primary" />
            <h2 className="text-sm font-semibold">记住到 Magpie</h2>
          </div>
          <div className="flex items-center gap-2">
            <div className="flex items-center gap-0.5 rounded-lg border border-border bg-secondary/40 p-0.5 text-2xs">
              <button
                type="button"
                onClick={() => setMode("conversation")}
                className={
                  mode === "conversation"
                    ? "rounded-md bg-background px-2 py-0.5 font-medium text-foreground shadow-2xs"
                    : "rounded-md px-2 py-0.5 text-muted-foreground hover:text-foreground"
                }
              >
                提炼整段做法
              </button>
              <button
                type="button"
                onClick={() => setMode("single")}
                className={
                  mode === "single"
                    ? "rounded-md bg-background px-2 py-0.5 font-medium text-foreground shadow-2xs"
                    : "rounded-md px-2 py-0.5 text-muted-foreground hover:text-foreground"
                }
              >
                仅取本条
              </button>
            </div>
            <Button type="button" size="xs" variant="ghost" onClick={onClose} aria-label="关闭">
              <XIcon className="size-4" />
            </Button>
          </div>
        </div>

        <div className="flex-1 space-y-3 overflow-y-auto px-4 py-3.5 text-xs">
          {drafting ? (
            <div className="flex items-center gap-2 rounded-lg border border-border/70 bg-secondary/45 px-3 py-2 text-muted-foreground">
              <Spinner className="size-3.5" />
              <span>
                正在按 Magpie 规范提炼可复用记忆…（你也可以直接开始编辑，不会覆盖你的输入）
              </span>
            </div>
          ) : null}

          {pendingDraft ? (
            <div className="flex items-center justify-between gap-2 rounded-lg border border-primary/35 bg-primary/10 px-3 py-2 text-foreground">
              <div className="flex items-center gap-1.5">
                <Wand2Icon className="size-3.5 shrink-0 text-primary" />
                <span>已生成提炼草案（未覆盖你手动编辑的内容）</span>
              </div>
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() => {
                  userEditedRef.current = false;
                  setText(pendingDraft.text);
                  setKind(pendingDraft.kind);
                  setScope(pendingDraft.scope);
                  setWhy(pendingDraft.why);
                  setDraftState((prev) => ({ ...prev, pending: null }));
                }}
              >
                填入草案
              </Button>
            </div>
          ) : null}

          {draftNotice ? (
            <div className="rounded-lg border border-warning/35 bg-warning-surface px-3 py-2 text-warning-foreground">
              {draftNotice}
            </div>
          ) : null}

          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <label htmlFor="memory-draft-text" className="font-medium text-foreground">
                记忆正文
              </label>
              <span className="text-2xs text-muted-foreground">
                建议保留常用关键词（如 cron、进度、名字、署名），方便下次输入召回
              </span>
            </div>
            <textarea
              id="memory-draft-text"
              autoFocus
              value={text}
              onChange={(event) => {
                userEditedRef.current = true;
                setText(event.target.value);
              }}
              rows={5}
              placeholder="写下要长期记住的做法、规则或个人信息…"
              className="w-full resize-y rounded-lg border border-input bg-background px-3 py-2 text-xs leading-relaxed text-foreground outline-none focus:border-ring focus:ring-2 focus:ring-inset focus:ring-ring/30"
            />
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <label htmlFor="memory-draft-kind" className="font-medium text-foreground">
                类型
              </label>
              <select
                id="memory-draft-kind"
                value={kind}
                onChange={(event) => {
                  userEditedRef.current = true;
                  setKind(event.target.value as MagpieMemoryKind);
                }}
                className="h-8 w-full rounded-md border border-input bg-background px-2.5 text-xs text-foreground outline-none focus:border-ring focus:ring-2 focus:ring-inset focus:ring-ring/30"
              >
                {MEMORY_KIND_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}：{option.hint}
                  </option>
                ))}
              </select>
            </div>

            <div className="space-y-1.5">
              <label htmlFor="memory-draft-scope" className="font-medium text-foreground">
                适用范围
              </label>
              <select
                id="memory-draft-scope"
                value={scope}
                onChange={(event) => {
                  userEditedRef.current = true;
                  setScope(event.target.value);
                }}
                className="h-8 w-full rounded-md border border-input bg-background px-2.5 text-xs text-foreground outline-none focus:border-ring focus:ring-2 focus:ring-inset focus:ring-ring/30"
              >
                <option value="global">全局（所有项目生效）</option>
                {currentProjectKey ? (
                  <option value={`project:${currentProjectKey}`}>
                    当前项目（
                    {projects.find((p) => p.key === currentProjectKey)?.name ?? currentProjectKey}）
                  </option>
                ) : null}
                {projects
                  .filter((project) => project.key !== currentProjectKey)
                  .map((project) => (
                    <option key={project.key} value={`project:${project.key}`}>
                      项目 · {project.name}
                    </option>
                  ))}
              </select>
            </div>
          </div>

          <div className="space-y-1.5">
            <label htmlFor="memory-draft-why" className="font-medium text-foreground">
              原因（可选）
            </label>
            <Input
              id="memory-draft-why"
              value={why}
              onChange={(event) => {
                userEditedRef.current = true;
                setWhy(event.target.value);
              }}
              placeholder="为什么要记住这条（可选）"
            />
          </div>

          {similarMemories.length > 0 ? (
            <div className="space-y-1.5 rounded-lg border border-border/80 bg-secondary/35 p-2.5">
              <div className="flex items-center justify-between gap-2 text-2xs">
                <span className="font-medium text-foreground">
                  发现相近的已有记忆（点击可改为覆盖更新，避免重复）
                </span>
                {overwriteId ? (
                  <button
                    type="button"
                    onClick={() => setOverwriteId(null)}
                    className="text-primary hover:underline"
                  >
                    改为新增一条
                  </button>
                ) : null}
              </div>
              <div className="space-y-1">
                {similarMemories.map((memory) => {
                  const active = overwriteId === memory.id;
                  return (
                    <button
                      key={memory.id}
                      type="button"
                      onClick={() => {
                        if (active) {
                          setOverwriteId(null);
                        } else {
                          setOverwriteId(memory.id);
                          setKind(memory.kind);
                          setScope(memory.scope);
                        }
                      }}
                      className={`flex w-full items-start gap-2 rounded-md border px-2 py-1.5 text-left transition-colors ${
                        active
                          ? "border-primary/50 bg-primary/10 text-foreground"
                          : "border-border/60 bg-background/70 text-muted-foreground hover:bg-accent/50 hover:text-foreground"
                      }`}
                    >
                      <span className="mt-0.5 flex size-3.5 shrink-0 items-center justify-center rounded border border-current">
                        {active ? <CheckIcon className="size-2.5" /> : null}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="mr-1.5 rounded bg-secondary px-1 text-3xs text-foreground">
                          {MEMORY_KIND_LABELS[memory.kind]} · {memory.scopeLabel}
                        </span>
                        <span className="break-words">{formatMemorySummary(memory.text, 76)}</span>
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          ) : null}

          {saveError ? (
            <div className="rounded-lg border border-destructive/35 bg-destructive/10 px-3 py-2 text-destructive">
              {saveError}
            </div>
          ) : null}

          {savedNotice ? (
            <div className="flex items-center gap-1.5 rounded-lg border border-success/35 bg-success/10 px-3 py-2 text-success-foreground">
              <CheckIcon className="size-3.5" />
              <span>{savedNotice}</span>
            </div>
          ) : null}
        </div>

        <div className="flex items-center justify-between gap-2 border-t border-border px-4 py-3 text-xs">
          <span className="text-2xs text-muted-foreground">
            {overwriteId ? "保存将覆盖更新选中的已有记忆" : "保存将直接写入 Magpie 记忆库"}
            （Ctrl+S）
          </span>
          <div className="flex items-center gap-2">
            <Button type="button" size="xs" variant="outline" disabled={saving} onClick={onClose}>
              取消
            </Button>
            <Button
              type="button"
              size="xs"
              disabled={saving || !text.trim() || savedNotice !== null}
              onClick={() => void handleSave()}
            >
              {saving ? <Spinner className="size-3.5" /> : null}
              <span>{overwriteId ? "更新记忆" : "保存到 Magpie"}</span>
            </Button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
