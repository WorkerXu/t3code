/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom project Hindsight memory settings */
import type { ProjectMemorySeedRange } from "./api";

const MAX_SEED_DAYS = 3650;
const MAX_SEED_COMMITS = 5000;

export const DEFAULT_CUSTOM_SEED_DAYS = "180";

export type SeedRangePresetId =
  | "default"
  | "days:90"
  | "days:180"
  | "days:365"
  | "commits:500"
  | "commits:1000"
  | "all"
  | "custom";

interface SeedRangeOption {
  readonly id: SeedRangePresetId;
  readonly label: string;
}

export const SEED_RANGE_OPTIONS: readonly SeedRangeOption[] = [
  { id: "default", label: "默认（增量）" },
  { id: "days:90", label: "近 3 个月" },
  { id: "days:180", label: "近 6 个月" },
  { id: "days:365", label: "近 1 年" },
  { id: "commits:500", label: "最近 500 条" },
  { id: "commits:1000", label: "最近 1000 条" },
  { id: "all", label: "全部提交" },
  { id: "custom", label: "自定义…" },
];

const SEED_RANGE_PRESET_IDS = new Set<string>(SEED_RANGE_OPTIONS.map((option) => option.id));

export function isSeedRangePresetId(value: unknown): value is SeedRangePresetId {
  return typeof value === "string" && SEED_RANGE_PRESET_IDS.has(value);
}

interface SeedRangeSelection {
  readonly preset: SeedRangePresetId;
  readonly customDays: string;
  readonly customCommits: string;
}

type ResolvedSeedRangeResult =
  | {
      readonly ok: true;
      readonly range: ProjectMemorySeedRange;
      readonly isCustom: boolean;
    }
  | {
      readonly ok: false;
      readonly error: string;
      readonly isCustom: true;
    };

function parsePositiveIntInRange(raw: string, max: number): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/u.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > max) return null;
  return parsed;
}

const CUSTOM_RANGE_ERROR = "请填 1–3650 天或 1–5000 条";

export function resolveSeedRangePayload(selection: SeedRangeSelection): ResolvedSeedRangeResult {
  switch (selection.preset) {
    case "default":
      return { ok: true, range: {}, isCustom: false };
    case "days:90":
      return { ok: true, range: { sinceDays: 90 }, isCustom: true };
    case "days:180":
      return { ok: true, range: { sinceDays: 180 }, isCustom: true };
    case "days:365":
      return { ok: true, range: { sinceDays: 365 }, isCustom: true };
    case "commits:500":
      return { ok: true, range: { maxCommits: 500 }, isCustom: true };
    case "commits:1000":
      return { ok: true, range: { maxCommits: 1000 }, isCustom: true };
    case "all":
      return { ok: true, range: { allCommits: true }, isCustom: true };
    case "custom": {
      const daysRaw = selection.customDays.trim();
      const commitsRaw = selection.customCommits.trim();
      if (daysRaw.length === 0 && commitsRaw.length === 0) {
        return { ok: false, error: CUSTOM_RANGE_ERROR, isCustom: true };
      }

      let sinceDays: number | undefined;
      if (daysRaw.length > 0) {
        const parsed = parsePositiveIntInRange(daysRaw, MAX_SEED_DAYS);
        if (parsed === null) {
          return { ok: false, error: CUSTOM_RANGE_ERROR, isCustom: true };
        }
        sinceDays = parsed;
      }

      let maxCommits: number | undefined;
      if (commitsRaw.length > 0) {
        const parsed = parsePositiveIntInRange(commitsRaw, MAX_SEED_COMMITS);
        if (parsed === null) {
          return { ok: false, error: CUSTOM_RANGE_ERROR, isCustom: true };
        }
        maxCommits = parsed;
      }

      return {
        ok: true,
        range: {
          ...(sinceDays !== undefined ? { sinceDays } : {}),
          ...(maxCommits !== undefined ? { maxCommits } : {}),
        },
        isCustom: true,
      };
    }
  }
}
