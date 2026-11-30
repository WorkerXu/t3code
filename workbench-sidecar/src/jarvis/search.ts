import type { JarvisBugListOptions, JarvisBugPage, JarvisCli } from "./cli.ts";
import { JarvisQueryError, type JarvisBugQuery, type JarvisQueryInterpreter } from "./query.ts";
import type { JarvisBug, JarvisCondition, JarvisSearchResult } from "./types.ts";

export const JARVIS_PAGE_SIZE = 100;
export const JARVIS_MAX_SEARCH_BUGS = 200;
const MAX_PAGES_PER_QUERY = 2;

interface SearchPlan {
  readonly scope: JarvisBugQuery["scope"];
  readonly statuses: number[] | null;
  readonly priorities: number[] | null;
  readonly severities: number[] | null;
  readonly order: JarvisBugQuery["order"];
  readonly timeField: "create" | "update";
  readonly since: number | null;
  readonly until: number | null;
  readonly timeLabel: string | null;
  readonly titles: string[];
  readonly scopeOmitted: boolean;
  readonly orderOmitted: boolean;
}

interface FetchOutcome {
  readonly rows: Record<string, unknown>[];
  readonly total: number;
  readonly capped: boolean;
  readonly failed: boolean;
  readonly errorCode: string | null;
}

export interface JarvisProjectBugSearchInput {
  readonly projectId: number;
  readonly query: string;
  readonly omit?: readonly string[] | undefined;
}

export class JarvisSearchService {
  readonly #options: {
    readonly cli: Pick<JarvisCli, "bugList">;
    readonly interpreter: JarvisQueryInterpreter;
    readonly now?: () => number;
    readonly concurrency?: number;
  };

  constructor(options: {
    readonly cli: Pick<JarvisCli, "bugList">;
    readonly interpreter: JarvisQueryInterpreter;
    readonly now?: () => number;
    readonly concurrency?: number;
  }) {
    this.#options = options;
  }

  async previewTitle(
    projectId: number,
    title: string,
    signal?: AbortSignal,
  ): Promise<JarvisSearchResult> {
    if (signal?.aborted) return failedSearch("cancelled");
    const plan = this.emptyPlan();
    const outcome = await this.fetch(projectId, false, plan, title.trim() || null, signal, 1);
    if (outcome.failed) return failedSearch(outcome.errorCode ?? "cli_failed");
    const bugs = this.filterAndSort([outcome], new Map(), plan);
    return {
      available: true,
      errorCode: outcome.errorCode,
      conditions: [],
      bugs: bugs.slice(0, JARVIS_MAX_SEARCH_BUGS),
      total: Math.max(outcome.total, bugs.length),
      capped: outcome.capped || bugs.length > JARVIS_MAX_SEARCH_BUGS,
    };
  }

  /**
   * Two-step search: project is already fixed by UI; model projectNames are ignored.
   * A parse failure never degrades to title search.
   */
  async searchProjectBugs(
    input: JarvisProjectBugSearchInput,
    signal?: AbortSignal,
  ): Promise<JarvisSearchResult> {
    if (signal?.aborted) return failedSearch("cancelled");
    const prefetch = this.prefetchAssigned(input.projectId, signal);
    let query: JarvisBugQuery;
    try {
      signal?.throwIfAborted();
      query = await this.#options.interpreter.interpret(
        input.query,
        this.#options.now?.() ?? Date.now(),
        signal,
      );
      signal?.throwIfAborted();
    } catch (error) {
      if (signal?.aborted || (error instanceof JarvisQueryError && error.code === "cancelled")) {
        return failedSearch("cancelled");
      }
      const code = error instanceof JarvisQueryError ? error.code : "provider_failed";
      return failedSearch(code === "network" ? "model_network" : code);
    }
    if (query.unrecognized !== null) return failedSearch("unrecognized_query");
    const omit = new Set(input.omit ?? []);
    const plan = this.plan(query, omit);
    const prefetched = await prefetch;
    const scopes = plan.scope === "both" ? [false, true] : [plan.scope === "created"];
    const titles = plan.titles.length > 0 ? plan.titles : [null];
    const tasks = scopes.flatMap((createdByMe) =>
      titles.map(
        (title) => () =>
          signal?.aborted
            ? Promise.resolve(failedOutcome("cancelled"))
            : this.fetch(input.projectId, createdByMe, plan, title, signal),
      ),
    );
    let outcomes: FetchOutcome[];
    if (
      scopes.length === 1 &&
      titles.length === 1 &&
      titles[0] === null &&
      this.reusesPrefetch(prefetched, plan)
    ) {
      outcomes = [prefetched];
    } else {
      outcomes = await mapWithConcurrency(tasks, this.#options.concurrency ?? 4, (task) => task());
    }
    const failures = outcomes.filter((outcome) => outcome.failed);
    if (failures.length === outcomes.length) {
      return failedSearch(failures[0]?.errorCode ?? "cli_failed");
    }
    const bugs = this.filterAndSort(outcomes, new Map(), plan);
    const capped =
      outcomes.some((outcome) => outcome.capped) || bugs.length > JARVIS_MAX_SEARCH_BUGS;
    return {
      available: true,
      errorCode: outcomes.find((outcome) => outcome.errorCode)?.errorCode ?? null,
      conditions: this.conditions(plan, omit),
      bugs: bugs.slice(0, JARVIS_MAX_SEARCH_BUGS),
      total: bugs.length,
      capped,
    };
  }

  private emptyPlan(): SearchPlan {
    return {
      scope: "assigned",
      statuses: null,
      priorities: null,
      severities: null,
      order: "newest",
      timeField: "update",
      since: null,
      until: null,
      timeLabel: null,
      titles: [],
      scopeOmitted: true,
      orderOmitted: true,
    };
  }

  private plan(query: JarvisBugQuery, omit: Set<string>): SearchPlan {
    const scopeOmitted = omit.has(`scope:${query.scope}`);
    const statuses = omit.has("status:any")
      ? []
      : query.statuses.filter((value) => !omit.has(`status:${value}`));
    const priorities = query.priorities.filter((value) => !omit.has(`priority:${value}`));
    const severities = query.severities.filter((value) => !omit.has(`severity:${value}`));
    const window = omit.has("time") ? null : query.timeWindow;
    return {
      scope: scopeOmitted ? "both" : query.scope,
      statuses: statuses.length ? statuses : null,
      priorities: priorities.length ? priorities : null,
      severities: severities.length ? severities : null,
      order: omit.has(`order:${query.order}`) ? "newest" : query.order,
      timeField: query.timeWindow?.field ?? (query.order === "oldest" ? "create" : "update"),
      since: window?.since ?? null,
      until: window?.until ?? null,
      timeLabel: window ? formatTimeWindow(window) : null,
      titles: omit.has("title") ? [] : [...new Set(query.titleKeywords)],
      scopeOmitted,
      orderOmitted: omit.has(`order:${query.order}`),
    };
  }

  private async prefetchAssigned(
    projectId: number,
    signal: AbortSignal | undefined,
  ): Promise<FetchOutcome | null> {
    if (signal?.aborted) return null;
    try {
      const result = await this.#options.cli.bugList(
        projectId,
        { page: 1, pageSize: JARVIS_PAGE_SIZE },
        signal,
      );
      if (signal?.aborted || result.errorCode) return null;
      return {
        rows: result.list,
        total: result.total,
        capped: result.total > result.list.length,
        failed: false,
        errorCode: null,
      };
    } catch {
      return null;
    }
  }

  private reusesPrefetch(outcome: FetchOutcome | null, plan: SearchPlan): outcome is FetchOutcome {
    return (
      outcome !== null &&
      !outcome.failed &&
      outcome.errorCode === null &&
      outcome.total <= outcome.rows.length &&
      plan.scope === "assigned"
    );
  }

  private async fetch(
    projectId: number,
    createdByMe: boolean,
    plan: SearchPlan,
    title: string | null,
    signal?: AbortSignal,
    maxPages = MAX_PAGES_PER_QUERY,
  ): Promise<FetchOutcome> {
    const rows: Record<string, unknown>[] = [];
    let total = 0;
    let errorCode: string | null = null;
    for (let page = 1; page <= maxPages; page += 1) {
      if (signal?.aborted) return failedOutcome("cancelled");
      let result: JarvisBugPage;
      try {
        const options: JarvisBugListOptions = {
          createdByMe,
          page,
          pageSize: JARVIS_PAGE_SIZE,
          ...(plan.statuses ? { statuses: plan.statuses } : {}),
          ...(plan.priorities ? { priorities: plan.priorities } : {}),
          ...(title ? { title } : {}),
        };
        result = await this.#options.cli.bugList(projectId, options, signal);
      } catch {
        errorCode = signal?.aborted ? "cancelled" : "cli_failed";
        break;
      }
      if (result.errorCode) {
        errorCode = result.errorCode;
        break;
      }
      rows.push(...result.list);
      total = result.total;
      if (result.list.length < JARVIS_PAGE_SIZE || page * JARVIS_PAGE_SIZE >= result.total) break;
    }
    const failed = rows.length === 0 && errorCode !== null;
    return {
      rows,
      total,
      capped: total > rows.length,
      failed,
      errorCode,
    };
  }

  private filterAndSort(
    outcomes: readonly FetchOutcome[],
    projectNames: ReadonlyMap<number, string>,
    plan: SearchPlan,
  ): JarvisBug[] {
    const seen = new Set<string>();
    const bugs: JarvisBug[] = [];
    for (const outcome of outcomes) {
      for (const row of outcome.rows) {
        const bug = bugFromRow(row, projectNames);
        if (!bug) continue;
        const key = `${bug.projectId}:${bug.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        if (plan.statuses && !plan.statuses.includes(bug.status ?? -1)) continue;
        if (plan.priorities && !plan.priorities.includes(bug.priority ?? -1)) continue;
        if (plan.severities && !plan.severities.includes(bug.severity ?? -1)) continue;
        if (
          plan.titles.length > 0 &&
          !plan.titles.some((title) =>
            bug.title.toLocaleLowerCase().includes(title.toLocaleLowerCase()),
          )
        ) {
          continue;
        }
        if (plan.since !== null || plan.until !== null) {
          const value = plan.timeField === "create" ? bug.createdAt : bug.updatedAt;
          const at = timestamp(value);
          if (
            at === 0 ||
            (plan.since !== null && at < plan.since) ||
            (plan.until !== null && at >= plan.until)
          ) {
            continue;
          }
        }
        bugs.push(bug);
      }
    }
    bugs.sort((left, right) => {
      const leftTime = timestamp(plan.timeField === "create" ? left.createdAt : left.updatedAt);
      const rightTime = timestamp(plan.timeField === "create" ? right.createdAt : right.updatedAt);
      if (leftTime !== rightTime) {
        return plan.order === "oldest" ? leftTime - rightTime : rightTime - leftTime;
      }
      return plan.order === "oldest" ? left.id - right.id : right.id - left.id;
    });
    return bugs;
  }

  private conditions(plan: SearchPlan, omit: Set<string>): JarvisCondition[] {
    const conditions: JarvisCondition[] = [];
    const push = (condition: JarvisCondition) => {
      if (omit.has(condition.key)) return;
      if (conditions.some((existing) => existing.key === condition.key)) return;
      conditions.push(condition);
    };
    if (!plan.scopeOmitted) {
      push({
        key: `scope:${plan.scope}`,
        kind: "scope",
        label:
          plan.scope === "created" ? "我创建的" : plan.scope === "both" ? "指派或创建" : "指派给我",
      });
    }
    if (plan.statuses) {
      if (plan.statuses.length >= 3) {
        push({ key: "status:any", kind: "status", label: "全部状态" });
      } else {
        for (const status of plan.statuses) {
          push({
            key: `status:${status}`,
            kind: "status",
            label: labelNumber(status, { 1: "未解决", 2: "已解决", 3: "已关闭" }),
          });
        }
      }
    }
    if (plan.priorities) {
      for (const priority of plan.priorities) {
        push({
          key: `priority:${priority}`,
          kind: "priority",
          label: labelNumber(priority, {
            1: "高优先级",
            2: "中优先级",
            3: "低优先级",
          }),
        });
      }
    }
    if (plan.severities) {
      for (const severity of plan.severities) {
        push({
          key: `severity:${severity}`,
          kind: "severity",
          label: labelNumber(severity, { 1: "致命", 2: "严重", 3: "一般", 4: "低" }),
        });
      }
    }
    if (!plan.orderOmitted) {
      push({
        key: `order:${plan.order}`,
        kind: "order",
        label: plan.order === "oldest" ? "最早" : "最新",
      });
    }
    if (plan.timeLabel) {
      push({
        key: "time",
        kind: "time",
        label: plan.timeLabel,
      });
    }
    if (plan.titles.length > 0) {
      push({
        key: "title",
        kind: "title",
        label: `标题含「${truncate(plan.titles.join(" / "), 16)}」`,
      });
    }
    return conditions.slice(0, 24);
  }
}

export function bugFromRow(
  row: Record<string, unknown>,
  projectNames: ReadonlyMap<number, string> = new Map(),
): JarvisBug | null {
  const number = (value: unknown): number | undefined =>
    typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
  const string = (value: unknown): string | undefined =>
    typeof value === "string" && value.trim() ? value.trim() : undefined;
  const projectId = number(row.projectId);
  const id = number(row.id);
  const title = string(row.bugTitle);
  if (!projectId || !id || !title || row.isDelete === 1) return null;
  const projectName = projectNames.get(projectId);
  const creatorId = number(row.creatorId);
  const assigneeId = number(row.assigneeId);
  const createdAt = string(row.createTime);
  const updatedAt = string(row.updateTime);
  return {
    id,
    projectId,
    ...(projectName ? { projectName } : {}),
    title,
    ...(typeof row.status === "number" ? { status: row.status } : {}),
    ...(typeof row.priority === "number" ? { priority: row.priority } : {}),
    ...(typeof row.severity === "number" ? { severity: row.severity } : {}),
    ...(creatorId ? { creatorId } : {}),
    ...(assigneeId ? { assigneeId } : {}),
    ...(createdAt ? { createdAt } : {}),
    ...(updatedAt ? { updatedAt } : {}),
  };
}

function failedSearch(errorCode: string): JarvisSearchResult {
  return {
    available: false,
    errorCode,
    conditions: [],
    bugs: [],
    total: 0,
    capped: false,
  };
}

function failedOutcome(errorCode: string): FetchOutcome {
  return { rows: [], total: 0, capped: false, failed: true, errorCode };
}

function formatTimeWindow(window: NonNullable<JarvisBugQuery["timeWindow"]>): string {
  const format = (value: number) =>
    new Intl.DateTimeFormat("zh-CN", {
      timeZone: "Asia/Shanghai",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).format(value);
  const since = window.since === null ? null : format(window.since);
  const until = window.until === null ? null : format(window.until);
  const range =
    since === null ? `早于 ${until}` : until === null ? `${since} 起` : `${since} 至 ${until}`;
  return `${window.field === "create" ? "创建" : "更新"} ${range}`;
}

function labelNumber(value: number, labels: Readonly<Record<number, string>>): string {
  return labels[value] ?? String(value);
}

function timestamp(value: string | undefined): number {
  if (!value) return 0;
  const normalized = value.replace(" ", "T");
  const parsed = Date.parse(
    /(?:Z|[+-]\d{2}:?\d{2})$/iu.test(normalized) ? normalized : `${normalized}+08:00`,
  );
  return Number.isFinite(parsed) ? parsed : 0;
}

function truncate(value: string, limit: number): string {
  return value.length > limit ? `${value.slice(0, Math.max(1, limit - 1))}…` : value;
}

async function mapWithConcurrency<T, R>(
  values: readonly T[],
  limit: number,
  operation: (value: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(values.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, values.length)) }, async () => {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= values.length) return;
      const value = values[index];
      if (value !== undefined) results[index] = await operation(value);
    }
  });
  await Promise.all(workers);
  return results;
}
