/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom rulebook evidence and handoff UI */
import { useEffect, useRef, useState } from "react";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Badge } from "../../components/ui/badge";
import { Spinner } from "../../components/ui/spinner";
import { Textarea } from "../../components/ui/textarea";
import { parseScopedProjectKey } from "@t3tools/client-runtime/environment";
import { readLastUsedProjectKey } from "../../hooks/useHandleNewThread";
import { readProject } from "../../state/entities";
import { useOpenLocalWorkspace } from "../../hooks/useOpenLocalWorkspace";
import type { RulebooksOverviewResponse } from "./api";
import { RepoChips } from "./RulebookCaptureDialog";
import { isValidRulebookSlug, suggestRulebookSlug } from "./rulebooksHelpers";
import {
  harvestEvidence,
  listBanks,
  prepareHandoff,
  type Banks,
  type Evidence,
  type Handoff,
} from "./rulebooksPhase2Api";

const selectClass = "w-full rounded-md border border-input bg-background p-1.5";
export function RulebookEvidencePanel({
  environmentId,
  overview,
  inboxIds,
}: {
  environmentId: string;
  overview: RulebooksOverviewResponse;
  inboxIds: string[];
}) {
  const { openLocalDraft } = useOpenLocalWorkspace();
  const [banks, setBanks] = useState<Banks | null>(null);
  const [bankRetry, setBankRetry] = useState(0);
  const [chosenBank, setChosenBank] = useState("");
  const [repos, setRepos] = useState<string[]>([]);
  const [packId, setPackId] = useState(overview.packs[0]?.id ?? "");
  const [title, setTitle] = useState("");
  const [slug, setSlug] = useState("");
  const [query, setQuery] = useState("");
  const [budget, setBudget] = useState("mid");
  const [result, setResult] = useState<{ key: string; evidence: Evidence } | null>(null);
  const [handoff, setHandoff] = useState<Handoff | null>(null);
  const [busy, setBusy] = useState<"harvest" | "handoff" | null>(null);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  const pending = useRef<AbortController | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- release external network operations when the local view closes
  useEffect(() => () => pending.current?.abort(), []);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- read the bank catalog on mount and explicit retry
  useEffect(() => {
    const abort = new AbortController();
    const projectKey = readLastUsedProjectKey();
    const projectRef = projectKey ? parseScopedProjectKey(projectKey) : null;
    const workspace =
      projectRef?.environmentId === environmentId
        ? readProject(projectRef)?.workspaceRoot
        : undefined;
    void listBanks(environmentId, abort.signal, workspace)
      .then((value) => {
        if (!abort.signal.aborted) setBanks(value);
      })
      .catch((e: Error) => {
        if (!abort.signal.aborted)
          setBanks({ available: false, banks: [], reason: e.message, suggestedBankId: null });
      });
    return () => abort.abort();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- explicit retry reloads the same bank catalog
  }, [environmentId, bankRetry]);
  const bankId = chosenBank || banks?.suggestedBankId || "";
  const effectiveSlug = slug || suggestRulebookSlug(title);
  const targetReady = !!packId || (!!title.trim() && isValidRulebookSlug(effectiveSlug));
  const evidenceKey = JSON.stringify([bankId, query, budget, repos, packId, packId ? "" : title]);
  const evidence = result?.key === evidenceKey ? result.evidence : null;
  async function harvest() {
    if (pending.current) return;
    const abort = new AbortController();
    pending.current = abort;
    setError("");
    setBusy("harvest");
    setResult(null);
    try {
      const data = await harvestEvidence(
        {
          environmentId,
          bankId,
          query: !packId && title ? `${title}\n${query}` : query,
          repoNames: repos,
          targetPackId: packId || null,
          budget,
        },
        abort.signal,
      );
      if (!abort.signal.aborted) setResult({ key: evidenceKey, evidence: data });
    } catch (cause) {
      if (!abort.signal.aborted)
        setError(cause instanceof Error ? cause.message : "捞取失败，请重试。");
    }
    pending.current = null;
    setBusy(null);
  }
  async function copy(prompt: string) {
    try {
      await navigator.clipboard.writeText(prompt);
      setCopied(true);
    } catch {
      setError("剪贴板不可用，请选中下方提示词复制。");
    }
  }
  async function prepare(open: boolean) {
    if (pending.current) return;
    const abort = new AbortController();
    pending.current = abort;
    setError("");
    setBusy("handoff");
    setCopied(false);
    try {
      const data = await prepareHandoff(
        {
          environmentId,
          targetPackId: packId || null,
          ...(!packId ? { newPackTitle: title, newPackId: effectiveSlug } : {}),
          repoNames: repos,
          inboxIds,
          evidence,
        },
        abort.signal,
      );
      if (abort.signal.aborted) return;
      setHandoff(data);
      if (open) {
        const draft = await openLocalDraft(data.repoDir, data.prompt);
        if (!draft?.ok) setError(draft?.message ?? "本机项目尚未就绪，可复制提示词开始维护。");
      } else {
        await copy(data.prompt);
      }
    } catch (cause) {
      if (!abort.signal.aborted)
        setError(cause instanceof Error ? cause.message : "交接失败，请重试。");
    }
    pending.current = null;
    setBusy(null);
  }
  return (
    <section className="min-w-0 space-y-5 p-4 text-sm">
      <fieldset disabled={busy !== null} className="grid min-w-0 gap-3">
        <legend className="mb-3 font-semibold">Hindsight 记忆证据</legend>
        <label className="grid gap-1 text-xs">
          记忆库
          <select
            className={selectClass}
            value={bankId}
            onChange={(e) => setChosenBank(e.target.value)}
            disabled={!banks?.banks.length}
          >
            <option value="">{banks === null ? "正在读取…" : "请选择记忆库"}</option>
            {banks?.banks.map((bank) => (
              <option key={bank.id} value={bank.id}>
                {bank.name}
              </option>
            ))}
          </select>
        </label>
        {banks !== null && (!banks.available || !banks.banks.length) && (
          <p className="text-xs text-muted-foreground">
            {banks.reason || "暂无可用记忆库。"} 可只用收件箱交接。{" "}
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={() => {
                setBanks(null);
                setBankRetry((n) => n + 1);
              }}
            >
              重试
            </Button>
          </p>
        )}
        <fieldset>
          <legend className="mb-1 text-xs">关联子仓库</legend>
          <RepoChips
            names={overview.availableRepos.map((repo) => repo.name)}
            selected={repos}
            onChange={setRepos}
          />
        </fieldset>
        <label className="grid gap-1 text-xs">
          目标规范包
          <select
            className={selectClass}
            value={packId}
            onChange={(e) => setPackId(e.target.value)}
          >
            <option value="">新建规范包</option>
            {overview.packs.map((pack) => (
              <option value={pack.id} key={pack.id}>
                {pack.title}
              </option>
            ))}
          </select>
        </label>
        {!packId && (
          <div className="grid gap-2 sm:grid-cols-2">
            <label className="grid gap-1 text-xs">
              新规范包标题
              <Input size="sm" value={title} onChange={(e) => setTitle(e.target.value)} />
            </label>
            <label className="grid gap-1 text-xs">
              规范包 ID
              <Input
                size="sm"
                value={slug}
                placeholder={effectiveSlug}
                onChange={(e) => setSlug(e.target.value)}
              />
            </label>
          </div>
        )}
        <label className="grid gap-1 text-xs">
          主题关键词
          <Input size="sm" value={query} onChange={(e) => setQuery(e.target.value)} />
        </label>
        <div className="flex flex-wrap items-end gap-2">
          <label className="grid gap-1 text-xs">
            反思预算
            <select
              className={selectClass}
              value={budget}
              onChange={(e) => setBudget(e.target.value)}
            >
              <option value="low">低</option>
              <option value="mid">中</option>
              <option value="high">高</option>
            </select>
          </label>
          <Button
            size="sm"
            variant="outline"
            disabled={!banks?.available || !bankId}
            onClick={() => void harvest()}
          >
            {busy === "harvest" && <Spinner size="sm" />}
            {busy === "harvest" ? "正在捞取证据…" : "捞取 Hindsight 证据"}
          </Button>
        </div>
      </fieldset>
      {evidence && (
        <div className="grid gap-2">
          <p className="whitespace-pre-wrap break-words">{evidence.synthesis}</p>
          {!evidence.memories.length && (
            <p className="text-xs text-muted-foreground">此次反思未返回记忆出处。</p>
          )}
          {evidence.memories.map((memory) => (
            <article key={memory.id} className="space-y-1 rounded-lg border border-border p-2.5">
              <div className="flex flex-wrap items-center gap-1">
                {[...new Set([...memory.matchedTargetRepos, ...memory.resolvedRepos])].map(
                  (repo) => (
                    <Badge
                      key={repo}
                      variant={memory.matchedTargetRepos.includes(repo) ? "default" : "outline"}
                    >
                      {repo}
                    </Badge>
                  ),
                )}
                <span className="break-all text-xs text-muted-foreground">
                  {memory.occurredStart?.slice(0, 10) ||
                    memory.mentionedAt?.slice(0, 10) ||
                    "日期未知"}{" "}
                  · {memory.documentId || memory.id}
                </span>
              </div>
              <p className="whitespace-pre-wrap break-words text-xs">{memory.text}</p>
              {memory.context && (
                <details className="text-xs text-muted-foreground">
                  <summary>出处上下文</summary>
                  <p className="whitespace-pre-wrap">{memory.context}</p>
                </details>
              )}
            </article>
          ))}
        </div>
      )}
      <section className="space-y-2 border-t border-border pt-4">
        <h2 className="font-semibold">交接高级模型维护</h2>
        <p className="text-xs text-muted-foreground">
          已选 {inboxIds.length} 条收件箱线索 · {evidence?.memories.length ?? 0} 条记忆证据
        </p>
        <div className="flex flex-wrap gap-2">
          <Button
            size="sm"
            disabled={busy !== null || !targetReady || (!inboxIds.length && !evidence)}
            onClick={() => void prepare(true)}
          >
            生成交接单并新开维护对话
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={busy !== null || !targetReady || (!inboxIds.length && !evidence)}
            onClick={() => void prepare(false)}
          >
            仅生成并复制维护提示词
          </Button>
          {busy === "handoff" && <Spinner size="sm" />}
        </div>
      </section>
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
      {handoff && (
        <section className="grid min-w-0 gap-2">
          <h3 className="font-medium">维护提示词</h3>
          <p className="break-all font-mono text-xs text-muted-foreground">
            {handoff.handoffFilePath}
          </p>
          <Textarea aria-label="维护提示词" readOnly rows={5} value={handoff.prompt} />
          <div>
            <Button size="sm" onClick={() => void copy(handoff.prompt)}>
              {copied ? "已复制维护提示词" : "复制维护提示词"}
            </Button>
          </div>
        </section>
      )}
    </section>
  );
}
