/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom rulebook inbox UI */
import { useEffect, useState } from "react";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Spinner } from "../../components/ui/spinner";
import type { RulebooksOverviewResponse } from "./api";
import { CaptureForm } from "./RulebookCaptureDialog";
import { RulebookEvidencePanel } from "./RulebookEvidencePanel";
import { formatRulebookShortTime } from "./rulebooksHelpers";
import {
  changeInboxStatus,
  listInbox,
  type InboxListing,
  type InboxStatus,
} from "./rulebooksPhase2Api";
import { useRulebooksStore } from "./rulebooksStore";

const roles = { user: "用户纠错", assistant: "助手结论", manual: "手动" };
const statuses = { open: "待处理", processed: "已处理", archived: "已归档", all: "全部" };

export function InboxCount({ environmentId }: { environmentId: string }) {
  const [count, setCount] = useState<number | null>(null);
  const revision = useRulebooksStore((s) => s.inboxRevision);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refresh the tab count when a capture changes the local inbox
  useEffect(() => {
    const abort = new AbortController();
    void listInbox(environmentId, abort.signal, true)
      .then((list) => {
        if (!abort.signal.aborted) setCount(list.openCount);
      })
      .catch(() => {
        if (!abort.signal.aborted) setCount(null);
      });
    return () => abort.abort();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- completed mutations invalidate the same inbox URL
  }, [environmentId, revision]);
  return count != null ? <Badge variant="secondary">{count}</Badge> : null;
}

export function RulebookInboxView({
  environmentId,
  overview,
}: {
  environmentId: string;
  overview: RulebooksOverviewResponse;
}) {
  const revision = useRulebooksStore((s) => s.inboxRevision);
  const [list, setList] = useState<InboxListing | null>(null);
  const [status, setStatus] = useState<InboxStatus | "all">("open");
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [manual, setManual] = useState(false);
  const [removing, setRemoving] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribe the listing to completed inbox mutations and discard stale responses
  useEffect(() => {
    const abort = new AbortController();
    void listInbox(environmentId, abort.signal)
      .then((value) => {
        if (!abort.signal.aborted) {
          setList(value);
          setError("");
        }
      })
      .catch((cause: Error) => {
        if (!abort.signal.aborted) setError(cause.message);
      });
    return () => abort.abort();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- completed mutations invalidate the same inbox URL
  }, [environmentId, revision]);
  const ids = selected.filter((id) => list?.items.some((item) => item.id === id));
  const search = query.trim().toLowerCase();
  const items = list?.items.filter(
    (item) =>
      (status === "all" || item.status === status) &&
      [item.quote, item.note, item.targetPackId, item.sourceThreadTitle, ...item.repoNames]
        .join("\n")
        .toLowerCase()
        .includes(search),
  );
  async function update(id: string, next: InboxStatus | "delete") {
    setBusy(true);
    setError("");
    try {
      await changeInboxStatus(environmentId, id, next);
      setRemoving(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "更新失败。");
    }
    setBusy(false);
  }
  return (
    <div className="grid min-h-0 flex-1 overflow-y-auto lg:grid-cols-2 lg:overflow-hidden">
      <section className="min-w-0 space-y-3 border-b border-border p-4 lg:overflow-y-auto lg:border-r lg:border-b-0">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-sm font-semibold">规范收件箱</h2>
          <Button
            size="xs"
            variant="outline"
            aria-expanded={manual}
            onClick={() => setManual(!manual)}
          >
            {manual ? "收起录入" : "手动记一条"}
          </Button>
        </div>
        {manual && (
          <CaptureForm
            environmentId={environmentId}
            overview={overview}
            sourceRole="manual"
            onSaved={() => setManual(false)}
          />
        )}
        <div className="flex flex-wrap gap-1">
          {(Object.keys(statuses) as (keyof typeof statuses)[]).map((key) => (
            <Button
              size="xs"
              key={key}
              aria-pressed={status === key}
              variant={status === key ? "secondary" : "ghost"}
              onClick={() => setStatus(key)}
            >
              {statuses[key]}
            </Button>
          ))}
        </div>
        <Input
          size="sm"
          aria-label="搜索收件箱"
          placeholder="搜索引用、备注或子仓库"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        {error && (
          <div role="alert" className="text-xs text-destructive">
            {error}{" "}
            <Button
              size="xs"
              variant="ghost"
              onClick={() => useRulebooksStore.getState().notifyInboxChanged()}
            >
              刷新
            </Button>
          </div>
        )}
        {!list && !error && <Spinner size="sm" />}
        {items?.length === 0 && (
          <p className="py-4 text-center text-xs text-muted-foreground">
            没有符合条件的收件箱条目。
          </p>
        )}
        {items?.map((item) => (
          <article
            key={item.id}
            className="space-y-2 rounded-lg border border-border bg-card p-3 text-xs"
          >
            <div className="flex flex-wrap items-center gap-2">
              <input
                type="checkbox"
                aria-label={`选择 ${item.note || item.quote.slice(0, 32)}`}
                checked={ids.includes(item.id)}
                onChange={(e) =>
                  setSelected(
                    e.target.checked ? [...ids, item.id] : ids.filter((id) => id !== item.id),
                  )
                }
              />
              <Badge variant="secondary">{roles[item.sourceRole]}</Badge>
              <time dateTime={item.createdAt} className="text-muted-foreground">
                {formatRulebookShortTime(item.createdAt)}
              </time>
              {status === "all" && <span>{statuses[item.status]}</span>}
            </div>
            {item.note && (
              <p className="whitespace-pre-wrap break-words font-medium">{item.note}</p>
            )}
            <details>
              <summary className="cursor-pointer break-words">
                {item.quote.length > 120 ? `${item.quote.slice(0, 120)}…` : item.quote}
              </summary>
              <p className="mt-1 whitespace-pre-wrap break-words text-muted-foreground">
                {item.quote}
              </p>
              {item.sourceThreadTitle && <p>{item.sourceThreadTitle}</p>}
            </details>
            <div className="flex flex-wrap gap-1">
              {item.repoNames.map((name) => (
                <Badge key={name} variant="outline">
                  {name}
                </Badge>
              ))}
              {item.targetPackId && (
                <Badge variant="secondary">
                  {overview.packs.find((pack) => pack.id === item.targetPackId)?.title ??
                    item.targetPackId}
                </Badge>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-1">
              {item.status !== "open" && (
                <Button
                  size="xs"
                  disabled={busy}
                  variant="ghost"
                  onClick={() => void update(item.id, "open")}
                >
                  重新打开
                </Button>
              )}
              {item.status !== "processed" && (
                <Button
                  size="xs"
                  disabled={busy}
                  variant="ghost"
                  onClick={() => void update(item.id, "processed")}
                >
                  标记已处理
                </Button>
              )}
              {item.status !== "archived" && (
                <Button
                  size="xs"
                  disabled={busy}
                  variant="ghost"
                  onClick={() => void update(item.id, "archived")}
                >
                  归档
                </Button>
              )}
              {removing === item.id ? (
                <>
                  <Button
                    size="xs"
                    disabled={busy}
                    variant="destructive"
                    onClick={() => void update(item.id, "delete")}
                  >
                    确认删除
                  </Button>
                  <Button size="xs" variant="ghost" onClick={() => setRemoving(null)}>
                    取消
                  </Button>
                </>
              ) : (
                <Button size="xs" variant="ghost" onClick={() => setRemoving(item.id)}>
                  删除
                </Button>
              )}
            </div>
          </article>
        ))}
      </section>
      <div className="min-w-0 lg:overflow-y-auto">
        <RulebookEvidencePanel environmentId={environmentId} overview={overview} inboxIds={ids} />
      </div>
    </div>
  );
}
