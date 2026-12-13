/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom rulebook capture UI */
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Button } from "../../components/ui/button";
import {
  Dialog,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../../components/ui/dialog";
import { Input } from "../../components/ui/input";
import { Textarea } from "../../components/ui/textarea";
import { stackedThreadToast, toastManager } from "../../components/ui/toast";
import { readThreadShell } from "../../state/entities";
import { fetchRulebooksOverview, type RulebooksOverviewResponse } from "./api";
import { saveCapture, type InboxItem } from "./rulebooksPhase2Api";
import { readCachedTaskFolder, collectThreadRulebooksScope } from "./rulebooksSend";

export function RepoChips({
  names,
  selected,
  onChange,
}: {
  names: readonly string[];
  selected: string[];
  onChange: (names: string[]) => void;
}) {
  return (
    <div className="flex flex-wrap gap-1">
      {[...new Set([...names, ...selected])].map((name) => (
        <Button
          key={name}
          type="button"
          size="xs"
          variant={selected.includes(name) ? "secondary" : "outline"}
          aria-pressed={selected.includes(name)}
          onClick={() =>
            onChange(
              selected.includes(name)
                ? selected.filter((item) => item !== name)
                : [...selected, name],
            )
          }
        >
          {name}
        </Button>
      ))}
    </div>
  );
}

export function CaptureForm({
  environmentId,
  overview,
  sourceRole,
  sourceThreadId = null,
  sourceThreadTitle = null,
  sourceMessageId = null,
  initialQuote = "",
  initialRepos = [],
  onSaved,
}: {
  environmentId: string;
  overview: RulebooksOverviewResponse | null;
  sourceRole: InboxItem["sourceRole"];
  sourceThreadId?: string | null;
  sourceThreadTitle?: string | null;
  sourceMessageId?: string | null;
  initialQuote?: string;
  initialRepos?: string[];
  onSaved: () => void;
}) {
  const [quote, setQuote] = useState(initialQuote);
  const [note, setNote] = useState("");
  const [repos, setRepos] = useState(initialRepos);
  const [newRepo, setNewRepo] = useState("");
  const [target, setTarget] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const addRepo = () => {
    if (newRepo.trim()) setRepos([...new Set([...repos, newRepo.trim()])]);
    setNewRepo("");
  };
  async function save() {
    setSaving(true);
    setError("");
    try {
      await saveCapture(environmentId, {
        quote,
        note,
        repoNames: repos,
        targetPackId: target || null,
        sourceRole,
        sourceThreadTitle,
        sourceThreadId,
        sourceMessageId,
      });
      toastManager.add(stackedThreadToast({ type: "success", title: "已收入规范收件箱" }));
      onSaved();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "保存失败，请重试。");
    }
    setSaving(false);
  }
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (!saving) void save();
      }}
    >
      <fieldset disabled={saving} className="grid gap-3 text-xs">
        <label className="grid gap-1">
          引用正文
          <Textarea rows={4} value={quote} required onChange={(e) => setQuote(e.target.value)} />
        </label>
        <label className="grid gap-1">
          规范要点 / 备注
          <Input size="sm" value={note} onChange={(e) => setNote(e.target.value)} />
        </label>
        <fieldset className="grid gap-1.5">
          <legend>关联子仓库</legend>
          <RepoChips
            names={overview?.availableRepos.map((repo) => repo.name) ?? []}
            selected={repos}
            onChange={setRepos}
          />
          <div className="flex items-center gap-2">
            <Input
              size="sm"
              aria-label="其他子仓库"
              value={newRepo}
              onChange={(e) => setNewRepo(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  addRepo();
                }
              }}
            />
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={!newRepo.trim()}
              onClick={addRepo}
            >
              添加
            </Button>
          </div>
        </fieldset>
        <label className="grid gap-1">
          目标规范包
          <select
            className="rounded-md border border-input bg-background p-1.5"
            value={target}
            onChange={(e) => setTarget(e.target.value)}
          >
            <option value="">待定</option>
            {overview?.packs.map((pack) => (
              <option key={pack.id} value={pack.id}>
                {pack.title}
              </option>
            ))}
          </select>
        </label>
        {error && (
          <p role="alert" className="text-destructive">
            {error}
          </p>
        )}
        <div>
          <Button type="submit" size="sm" disabled={!quote.trim() || saving}>
            {saving ? "正在保存…" : "收入规范收件箱"}
          </Button>
        </div>
      </fieldset>
    </form>
  );
}

export function RulebookCaptureDialog({
  threadRef,
  messageId,
  role,
  text,
  onClose,
}: {
  threadRef: ScopedThreadRef;
  messageId: string;
  role: "user" | "assistant";
  text: string;
  onClose: () => void;
}) {
  const [overview, setOverview] = useState<RulebooksOverviewResponse | null>(null);
  const [error, setError] = useState("");
  const { environmentId, threadId } = threadRef;
  const thread = readThreadShell(threadRef);
  const folder = readCachedTaskFolder(environmentId, threadId, thread?.worktreePath);
  const scope = collectThreadRulebooksScope({ taskFolder: folder });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads local catalog choices only while a capture dialog is open
  useEffect(() => {
    const abort = new AbortController();
    void fetchRulebooksOverview(environmentId, abort.signal)
      .then((result) => {
        if (!abort.signal.aborted) setOverview(result);
      })
      .catch((cause: Error) => {
        if (!abort.signal.aborted) setError(cause.message);
      });
    return () => abort.abort();
  }, [environmentId]);
  return createPortal(
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>沉淀为规范</DialogTitle>
        </DialogHeader>
        <DialogPanel>
          {error && <p role="alert">{error}</p>}
          <CaptureForm
            environmentId={environmentId}
            overview={overview}
            sourceRole={role}
            sourceThreadId={threadId}
            sourceThreadTitle={thread?.title ?? null}
            sourceMessageId={messageId}
            initialQuote={text}
            initialRepos={[...(scope.repoNames ?? [])]}
            onSaved={onClose}
          />
        </DialogPanel>
      </DialogPopup>
    </Dialog>,
    document.body,
  );
}
