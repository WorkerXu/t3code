/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only 5-field UTC cron parser, descriptor, and next-run preview */

const MONTH_NAMES: Readonly<Record<string, number>> = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12,
};

const DOW_NAMES: Readonly<Record<string, number>> = {
  sun: 0,
  mon: 1,
  tue: 2,
  wed: 3,
  thu: 4,
  fri: 5,
  sat: 6,
};

const DOW_LABELS_ZH: readonly string[] = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

interface ParsedCronSchedule {
  readonly minutes: ReadonlySet<number>;
  readonly hours: ReadonlySet<number>;
  readonly doms: ReadonlySet<number>;
  readonly months: ReadonlySet<number>;
  readonly dows: ReadonlySet<number>;
  readonly domWildcard: boolean;
  readonly dowWildcard: boolean;
  readonly parts: readonly [string, string, string, string, string];
}

function parseAtom(
  raw: string,
  min: number,
  max: number,
  names?: Readonly<Record<string, number>>,
): number | null {
  const lower = raw.toLowerCase();
  if (names && lower in names) {
    return names[lower] ?? null;
  }
  if (!/^\d+$/u.test(raw)) return null;
  const num = Number.parseInt(raw, 10);
  if (!Number.isInteger(num) || num < min || num > max) return null;
  return num;
}

function parseFieldSet(
  field: string,
  min: number,
  max: number,
  names?: Readonly<Record<string, number>>,
  normalizeSevenToZero = false,
): Set<number> | null {
  if (!field) return null;
  const out = new Set<number>();
  for (const segment of field.split(",")) {
    if (!segment) return null;
    const slashParts = segment.split("/");
    if (slashParts.length > 2) return null;
    const base = slashParts[0] ?? "";
    const stepStr = slashParts[1];
    let step = 1;
    if (stepStr !== undefined) {
      if (!/^[1-9]\d*$/u.test(stepStr)) return null;
      step = Number.parseInt(stepStr, 10);
      if (!Number.isInteger(step) || step <= 0 || step > max - min + 1) return null;
    }

    let rangeStart: number;
    let rangeEnd: number;
    if (base === "*") {
      rangeStart = min;
      rangeEnd = max;
    } else {
      const dashParts = base.split("-");
      if (dashParts.length === 1) {
        const val = parseAtom(base, min, max, names);
        if (val === null) return null;
        rangeStart = val;
        rangeEnd = stepStr !== undefined ? max : val;
      } else if (dashParts.length === 2) {
        const start = parseAtom(dashParts[0] ?? "", min, max, names);
        const end = parseAtom(dashParts[1] ?? "", min, max, names);
        if (start === null || end === null || start > end) return null;
        rangeStart = start;
        rangeEnd = end;
      } else {
        return null;
      }
    }

    for (let v = rangeStart; v <= rangeEnd; v += step) {
      out.add(normalizeSevenToZero && v === 7 ? 0 : v);
    }
  }
  return out.size > 0 ? out : null;
}

function parseUtcCron(expr: string): ParsedCronSchedule | null {
  const parts = expr.trim().split(/\s+/u);
  if (parts.length !== 5) return null;
  const [mPart, hPart, domPart, monPart, dowPart] = parts as [
    string,
    string,
    string,
    string,
    string,
  ];
  const minutes = parseFieldSet(mPart, 0, 59);
  const hours = parseFieldSet(hPart, 0, 23);
  const doms = parseFieldSet(domPart, 1, 31);
  const months = parseFieldSet(monPart, 1, 12, MONTH_NAMES);
  const dows = parseFieldSet(dowPart, 0, 7, DOW_NAMES, true);
  if (!minutes || !hours || !doms || !months || !dows) return null;
  return {
    minutes,
    hours,
    doms,
    months,
    dows,
    domWildcard: domPart === "*",
    dowWildcard: dowPart === "*",
    parts: [mPart, hPart, domPart, monPart, dowPart],
  };
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function describeSchedule(parsed: ParsedCronSchedule): string {
  const [mPart, hPart, domPart, monPart, dowPart] = parsed.parts;
  const singleMin = parsed.minutes.size === 1 ? [...parsed.minutes][0]! : null;
  const singleHour = parsed.hours.size === 1 ? [...parsed.hours][0]! : null;

  if (hPart === "*" && domPart === "*" && monPart === "*" && dowPart === "*") {
    if (mPart === "*") return "每分钟（UTC）";
    const stepMatch = /^\*\/(\d+)$/u.exec(mPart);
    if (stepMatch?.[1]) return `每 ${stepMatch[1]} 分钟（UTC）`;
    if (singleMin !== null) {
      return singleMin === 0 ? "每小时整点（UTC）" : `每小时第 ${String(singleMin)} 分（UTC）`;
    }
  }

  if (
    singleMin !== null &&
    domPart === "*" &&
    monPart === "*" &&
    dowPart === "*" &&
    /^\*\/(\d+)$/u.test(hPart)
  ) {
    const step = /^\*\/(\d+)$/u.exec(hPart)?.[1] ?? "";
    return `每 ${step} 小时（:${pad2(singleMin)} UTC）`;
  }

  if (singleMin !== null && singleHour !== null && monPart === "*") {
    const timeStr = `${pad2(singleHour)}:${pad2(singleMin)}`;
    if (domPart === "*" && dowPart === "*") {
      return `每天 ${timeStr}（UTC）`;
    }
    if (domPart === "*" && parsed.dows.size === 1) {
      const dow = [...parsed.dows][0]!;
      return `每${DOW_LABELS_ZH[dow] ?? `周${String(dow)}`} ${timeStr}（UTC）`;
    }
    if (dowPart === "*" && parsed.doms.size === 1) {
      const dom = [...parsed.doms][0]!;
      return `每月 ${String(dom)} 日 ${timeStr}（UTC）`;
    }
  }

  return "自定义 UTC 计划";
}

function matchesDay(parsed: ParsedCronSchedule, dom: number, dow: number): boolean {
  const domMatch = parsed.doms.has(dom);
  const dowMatch = parsed.dows.has(dow);
  if (parsed.domWildcard && parsed.dowWildcard) return true;
  if (parsed.domWildcard) return dowMatch;
  if (parsed.dowWildcard) return domMatch;
  return domMatch || dowMatch;
}

export function computeNextUtcCronRun(expr: string, fromDate: Date = new Date()): Date | null {
  const parsed = parseUtcCron(expr);
  if (!parsed) return null;

  const cursor = new Date(
    Date.UTC(
      fromDate.getUTCFullYear(),
      fromDate.getUTCMonth(),
      fromDate.getUTCDate(),
      fromDate.getUTCHours(),
      fromDate.getUTCMinutes() + 1,
      0,
      0,
    ),
  );

  const maxYear = fromDate.getUTCFullYear() + 5;
  let guard = 0;
  while (cursor.getUTCFullYear() <= maxYear && guard < 100_000) {
    guard += 1;
    const month = cursor.getUTCMonth() + 1;
    if (!parsed.months.has(month)) {
      cursor.setUTCMonth(cursor.getUTCMonth() + 1, 1);
      cursor.setUTCHours(0, 0, 0, 0);
      continue;
    }
    const dom = cursor.getUTCDate();
    const dow = cursor.getUTCDay();
    if (!matchesDay(parsed, dom, dow)) {
      cursor.setUTCDate(dom + 1);
      cursor.setUTCHours(0, 0, 0, 0);
      continue;
    }
    const hour = cursor.getUTCHours();
    if (!parsed.hours.has(hour)) {
      cursor.setUTCHours(hour + 1, 0, 0, 0);
      continue;
    }
    const minute = cursor.getUTCMinutes();
    if (!parsed.minutes.has(minute)) {
      cursor.setUTCMinutes(minute + 1, 0, 0);
      continue;
    }
    return cursor;
  }

  return null;
}

export function formatUtcTimestamp(date: Date): string {
  return `${String(date.getUTCFullYear())}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())} ${pad2(date.getUTCHours())}:${pad2(date.getUTCMinutes())} UTC`;
}

export type UtcCronPreview =
  | {
      readonly valid: true;
      readonly normalized: string;
      readonly description: string;
      readonly nextRunText: string | null;
    }
  | {
      readonly valid: false;
      readonly error: string;
    };

export function inspectUtcCron(expr: string, fromDate?: Date): UtcCronPreview {
  const trimmed = expr.trim();
  if (!trimmed) {
    return { valid: false, error: "请输入 5 段 Cron 表达式（分 时 日 月 周）" };
  }
  const parsed = parseUtcCron(trimmed);
  if (!parsed) {
    return { valid: false, error: "Cron 表达式无效，需为 5 段格式（如 0 3 * * *）" };
  }
  const nextRun = computeNextUtcCronRun(trimmed, fromDate);
  return {
    valid: true,
    normalized: parsed.parts.join(" "),
    description: describeSchedule(parsed),
    nextRunText: nextRun ? formatUtcTimestamp(nextRun) : null,
  };
}
