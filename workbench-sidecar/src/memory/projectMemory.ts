import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

import { SidecarError } from "../errors.ts";
import { isRecord } from "../util.ts";
import type { HindsightClient } from "./hindsightClient.ts";
import { validateResponseSchema, validateTagGroups } from "./tagGroups.ts";
import {
  buildClearedPinnedPagesGuideBlock,
  computePinnedPagesSignature,
  formatAutoMatchedPagesBlock,
  formatPinnedPagesGuideBlock,
  normalizePinnedItemRefs,
  validateThreadId,
  type BankPinnedKnowledgeData,
  type HydratedThreadPinnedKnowledgeItem,
  type ThreadPinnedKnowledgeItemRef,
  type ThreadPinnedPagesPrepareReason,
  type ThreadPinnedPagesPrepareResponse,
  type ThreadPinnedPagesResponse,
  type ThreadPinnedPagesStore,
} from "./threadPinnedPages.ts";
import {
  HINDSIGHT_BUDGETS,
  HINDSIGHT_FACT_TYPES,
  HINDSIGHT_PAGE_TRIGGER_MODES,
  HINDSIGHT_TAGS_MATCHES,
  type HindsightBudget,
  type HindsightFactType,
  type HindsightMentalModelDetail,
  type HindsightPageNode,
  type HindsightPageTrigger,
  type HindsightPageTriggerMode,
  type HindsightPageTriggerWirePayload,
  type HindsightTagsMatch,
} from "./types.ts";

const PROJECT_RETAIN_TAG = "project:{gitProject}";
const BANK_ID_MAX_LEN = 128;
const PAGE_NAME_MAX_LEN = 120;
const PAGE_QUERY_MAX_LEN = 4000;
const PAGE_SCENARIO_MAX_LEN = 300;
const PAGE_MIN_TOKENS = 256;
const PAGE_MAX_TOKENS = 8192;
const DEFAULT_PAGE_MAX_TOKENS = 4096;
export const DEFAULT_FULL_REFRESH_CRON = "0 3 * * 0";
const DEFAULT_TOOL_GUIDE_HEADER =
  "命中以下场景时在动手前先调 hindsight_search_pages / hindsight_read_page 查阅对应页面：";

const DEFAULT_PAGE_NAMES_LOWER: ReadonlySet<string> = new Set([
  "component map",
  "core concepts",
  "conventions and patterns",
  "key decisions and rationale",
  "initiatives and enhancements",
]);
const INITIATIVES_FOLDER_NAME_LOWER = "initiatives";
const ROUTE_LINE_RE = /^\s*-\s+(.+?)\s*(?:→|->)\s*先读「([^」]+)」\s*$/u;
const FOLDER_ROUTE_LINE_RE = /^\s*-\s+(.+?)\s*(?:→|->)\s*先查「([^」]+)」目录下的知识页\s*$/u;

export interface ProjectMemoryStatusResponse {
  readonly workspaceRoot: string;
  readonly isScratch: boolean;
  readonly bound: boolean;
  readonly bankId: string | null;
  readonly defaultBankId: string;
  readonly worktreePath: string;
  readonly worktreeMapped: boolean;
  readonly retainTags: readonly string[];
  readonly hasExternalFolders: boolean;
  readonly externalFolderPaths: readonly string[];
}

export interface ProjectMemoryBindInput {
  readonly workspaceRoot: string;
  readonly bankId?: string | null;
  readonly ensureMode?: boolean;
  readonly repoPaths?: readonly string[];
}

export interface ProjectMemoryBindResponse {
  readonly changed: boolean;
  readonly skippedReason: "scratch" | "already_mapped" | null;
  readonly status: ProjectMemoryStatusResponse;
}

export interface ProjectMemoryUnbindResponse {
  readonly changed: boolean;
  readonly removedBankId: string | null;
  readonly status: ProjectMemoryStatusResponse;
}

export type ProjectCustomPageCapacityLevel = "normal" | "warning" | "critical";

export interface ProjectCustomPageSummary {
  readonly id: string;
  readonly mentalModelId: string | null;
  readonly name: string;
  readonly parentId: string | null;
  readonly folderPath: string;
  readonly sourceQuery: string;
  readonly consultScenario: string;
  readonly globalConsult: boolean;
  readonly defaultPinned: boolean;
  readonly tags: readonly string[];
  readonly isStale: boolean;
  readonly lastRefreshedAt: string | null;
  readonly lastRefreshFailedAt: string | null;
  readonly refreshCron: string | null;
  readonly trigger: HindsightPageTrigger | null;
  readonly documentTokens: number | null;
  readonly maxTokens: number | null;
  readonly capacityRatio: number | null;
  readonly capacityLevel: ProjectCustomPageCapacityLevel;
  readonly deltaOperationsSkippedCount: number;
}

export interface ProjectCustomFolderNode {
  readonly kind: "folder";
  readonly id: string;
  readonly name: string;
  readonly parentId: string | null;
  readonly folderPath: string;
  readonly consultScenario: string;
  readonly globalConsult: boolean;
  readonly defaultPinned: boolean;
  readonly timestamp: string | null;
  readonly children: readonly ProjectCustomTreeNode[];
}

export interface ProjectCustomPageTreeNode extends ProjectCustomPageSummary {
  readonly kind: "page";
}

export type ProjectCustomTreeNode = ProjectCustomFolderNode | ProjectCustomPageTreeNode;

export interface ProjectCustomPagesResponse {
  readonly bankId: string | null;
  readonly tree: readonly ProjectCustomTreeNode[];
  readonly pages: readonly ProjectCustomPageSummary[];
}

export interface ProjectCustomPageDetail extends ProjectCustomPageSummary {
  readonly bankId: string;
  readonly body: string;
  readonly markdown: string;
  readonly createdAt: string | null;
  readonly lastFullRefreshedAt: string | null;
}

export type ProjectCustomPageTriggerInput = HindsightPageTrigger;

export interface ProjectCustomPageCreateInput {
  readonly bankId?: string | null;
  readonly workspaceRoot?: string | null;
  readonly name: string;
  readonly sourceQuery: string;
  readonly parentId?: string | null;
  readonly consultScenario?: string;
  readonly globalConsult?: boolean;
  readonly tags?: readonly string[];
  readonly maxTokens?: number;
  readonly trigger?: ProjectCustomPageTriggerInput | null;
}

export interface ProjectCustomPageUpdateInput {
  readonly bankId?: string | null;
  readonly workspaceRoot?: string | null;
  readonly pageId: string;
  readonly previousName?: string;
  readonly name?: string;
  readonly parentId?: string | null;
  readonly sourceQuery?: string;
  readonly consultScenario?: string;
  readonly globalConsult?: boolean;
  readonly tags?: readonly string[];
  readonly maxTokens?: number;
  readonly trigger?: ProjectCustomPageTriggerInput | null;
}

export interface ProjectCustomPageDeleteInput {
  readonly bankId?: string | null;
  readonly workspaceRoot?: string | null;
  readonly pageId: string;
  readonly name?: string;
}

export interface ProjectCustomPageRefreshInput {
  readonly bankId?: string | null;
  readonly workspaceRoot?: string | null;
  readonly pageId?: string;
  readonly mentalModelId?: string;
  readonly mode?: "full" | "default" | null;
}

export interface ProjectCustomFolderCreateInput {
  readonly bankId?: string | null;
  readonly workspaceRoot?: string | null;
  readonly name: string;
  readonly parentId?: string | null;
  readonly consultScenario?: string;
  readonly globalConsult?: boolean;
}

export interface ProjectCustomFolderUpdateInput {
  readonly bankId?: string | null;
  readonly workspaceRoot?: string | null;
  readonly folderId: string;
  readonly name?: string;
  readonly parentId?: string | null;
  readonly consultScenario?: string;
  readonly globalConsult?: boolean;
}

export interface ProjectCustomFolderDeleteInput {
  readonly bankId?: string | null;
  readonly workspaceRoot?: string | null;
  readonly folderId: string;
}

export interface ProjectCustomPageSearchHit {
  readonly pageId: string;
  readonly name: string;
  readonly folderPath: string;
  readonly score: number;
  readonly rank: number;
  readonly snippet: string;
  readonly updatedAt: string | null;
}

export interface ProjectCustomPageSearchResponse {
  readonly bankId: string | null;
  readonly query: string;
  readonly hits: readonly ProjectCustomPageSearchHit[];
}

export interface ProjectCustomPagePreviewInput {
  readonly bankId?: string | null;
  readonly workspaceRoot?: string | null;
  readonly pageId?: string | null;
  readonly mentalModelId?: string | null;
  readonly name?: string;
  readonly sourceQuery?: string;
  readonly tags?: readonly string[];
  readonly maxTokens?: number;
  readonly dryRunOnly?: boolean;
  readonly trigger?: ProjectCustomPageTriggerInput | null;
}

export interface ProjectCustomPagePreviewOverlap {
  readonly pageId: string;
  readonly name: string;
  readonly folderPath: string;
  readonly score: number;
}

export type ProjectCustomPagePreviewResponse =
  | {
      readonly mode: "edit-diff";
      readonly bankId: string;
      readonly currentContent: string;
      readonly candidateContent: string;
      readonly diff: string;
      readonly basedOnCount: number | null;
      readonly documentTokens: number | null;
      readonly maxTokens: number;
      readonly capacityRatio: number | null;
      readonly capacityLevel: ProjectCustomPageCapacityLevel;
      readonly warnings: readonly string[];
    }
  | {
      readonly mode: "create-preview";
      readonly bankId: string;
      readonly candidateContent: string;
      readonly basedOnCount: number;
      readonly documentTokens: number | null;
      readonly maxTokens: number;
      readonly capacityRatio: number | null;
      readonly capacityLevel: ProjectCustomPageCapacityLevel;
      readonly overlappingPages: readonly ProjectCustomPagePreviewOverlap[];
      readonly warnings: readonly string[];
    };

export interface ProjectMemoryServiceOptions {
  readonly configPath?: string;
  readonly homeDir?: string;
  readonly t3StateDir?: string;
  readonly hindsight?: HindsightClient;
  readonly threadPinnedPagesStore?: ThreadPinnedPagesStore;
}

function expandHomeDir(inputPath: string, homeDir: string): string {
  const expanded =
    inputPath === "~" || inputPath.startsWith("~/")
      ? path.join(homeDir, inputPath.slice(1))
      : inputPath;
  const resolved = path.resolve(expanded);
  return resolved === path.sep ? resolved : resolved.replace(/\/+$/u, "");
}

function isWithinDir(target: string, base: string): boolean {
  return target === base || target.startsWith(base + path.sep);
}

function normalizeAbsoluteWorkspaceRoot(raw: string, homeDir: string): string {
  const trimmed = raw.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/u.test(trimmed)) {
    throw new SidecarError("invalid_request", '"workspaceRoot" must be a valid path.', 400);
  }
  const expanded =
    trimmed === "~" || trimmed.startsWith("~/") ? path.join(homeDir, trimmed.slice(1)) : trimmed;
  if (!path.isAbsolute(expanded)) {
    throw new SidecarError("invalid_request", '"workspaceRoot" must be an absolute path.', 400);
  }
  const normalized = path.resolve(expanded).replace(/\/+$/u, "") || path.sep;
  if (normalized === path.sep || normalized === homeDir) {
    throw new SidecarError(
      "invalid_request",
      '"workspaceRoot" cannot be the filesystem root or home directory.',
      400,
    );
  }
  return normalized;
}

export function defaultBankIdForWorkspace(workspaceRoot: string): string {
  const rawName = path.basename(workspaceRoot).trim();
  const sanitized = rawName
    .replace(/[\s/\\?#%]+/gu, "-")
    .replace(/[\u0000-\u001f\u007f]/gu, "")
    .replace(/^-+|-+$/gu, "");
  const suffix = (sanitized || "project").slice(0, 96);
  return `coding-agent::${suffix}`;
}

export function validateBankId(raw: string): string {
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > BANK_ID_MAX_LEN ||
    /[\u0000-\u001f\u007f\s/\\?#%]/u.test(trimmed)
  ) {
    throw new SidecarError(
      "invalid_request",
      "记忆库名称无效：不能为空、不能包含空白字符或 / \\ ? # %，长度不超过 128。",
      400,
    );
  }
  return trimmed;
}

export function isReservedCustomPageName(name: string): boolean {
  const lower = name.trim().toLowerCase();
  return DEFAULT_PAGE_NAMES_LOWER.has(lower) || lower === INITIATIVES_FOLDER_NAME_LOWER;
}

function validateCustomPageName(raw: string): string {
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > PAGE_NAME_MAX_LEN ||
    /[\u0000-\u001f\u007f]/u.test(trimmed)
  ) {
    throw new SidecarError("invalid_request", "页面名称不能为空且长度不能超过 120 个字符。", 400);
  }
  if (isReservedCustomPageName(trimmed)) {
    throw new SidecarError(
      "invalid_request",
      `页面名称不能与默认知识页或 Initiatives 重名：${trimmed}`,
      400,
    );
  }
  return trimmed;
}

function validateCustomFolderName(raw: string): string {
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > PAGE_NAME_MAX_LEN ||
    /[\u0000-\u001f\u007f/\\]/u.test(trimmed)
  ) {
    throw new SidecarError(
      "invalid_request",
      "文件夹名称不能为空、不能包含斜杠，且长度不能超过 120 个字符。",
      400,
    );
  }
  if (trimmed.toLowerCase() === INITIATIVES_FOLDER_NAME_LOWER) {
    throw new SidecarError("invalid_request", "文件夹名称不能使用保留名 Initiatives。", 400);
  }
  return trimmed;
}

function validateSourceQuery(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > PAGE_QUERY_MAX_LEN) {
    throw new SidecarError("invalid_request", "源查询不能为空且长度不能超过 4000 个字符。", 400);
  }
  return trimmed;
}

function validateConsultScenario(raw: string | undefined): string {
  if (raw === undefined) return "";
  const trimmed = raw.trim().replace(/\r?\n/gu, " ");
  if (trimmed.length > PAGE_SCENARIO_MAX_LEN) {
    throw new SidecarError("invalid_request", "自动查阅场景长度不能超过 300 个字符。", 400);
  }
  return trimmed;
}

function validatePageMaxTokens(raw: number | undefined): number {
  if (raw === undefined) return DEFAULT_PAGE_MAX_TOKENS;
  if (!Number.isInteger(raw) || raw < PAGE_MIN_TOKENS || raw > PAGE_MAX_TOKENS) {
    throw new SidecarError(
      "invalid_request",
      `maxTokens 必须是 ${PAGE_MIN_TOKENS} 到 ${PAGE_MAX_TOKENS} 之间的整数。`,
      400,
    );
  }
  return raw;
}

function normalizePageTags(tags: readonly string[] | undefined): string[] {
  if (!tags) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const tag of tags) {
    const trimmed = tag.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function resolveHourlyHashedCron(bankId: string, pageName: string): string {
  const digest = createHash("sha256").update(`${bankId}\u0000${pageName}\u00000`).digest();
  const minute = digest.readUInt32BE(0) % 60;
  return `${String(minute)} * * * *`;
}

const CRON_MONTH_NAMES: Readonly<Record<string, number>> = {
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

const CRON_DOW_NAMES: Readonly<Record<string, number>> = {
  sun: 0,
  mon: 1,
  tue: 2,
  wed: 3,
  thu: 4,
  fri: 5,
  sat: 6,
};

function parseCronAtom(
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

function isValidCronField(
  field: string,
  min: number,
  max: number,
  names?: Readonly<Record<string, number>>,
): boolean {
  if (!field) return false;
  const segments = field.split(",");
  for (const segment of segments) {
    if (!segment) return false;
    const slashParts = segment.split("/");
    if (slashParts.length > 2) return false;
    const base = slashParts[0] ?? "";
    const stepStr = slashParts[1];
    if (stepStr !== undefined) {
      if (!/^[1-9]\d*$/u.test(stepStr)) return false;
      const step = Number.parseInt(stepStr, 10);
      if (!Number.isInteger(step) || step <= 0 || step > max - min + 1) return false;
    }
    if (base === "*") continue;
    const dashParts = base.split("-");
    if (dashParts.length === 1) {
      if (parseCronAtom(base, min, max, names) === null) return false;
      continue;
    }
    if (dashParts.length === 2) {
      const start = parseCronAtom(dashParts[0] ?? "", min, max, names);
      const end = parseCronAtom(dashParts[1] ?? "", min, max, names);
      if (start === null || end === null || start > end) return false;
      continue;
    }
    return false;
  }
  return true;
}

export function validateCronExpression(raw: string, fieldName = "cron"): string {
  const trimmed = raw.trim();
  const parts = trimmed.split(/\s+/u);
  if (parts.length !== 5) {
    throw new SidecarError(
      "invalid_request",
      `${fieldName} 必须是 5 段 Cron 表达式（分 时 日 月 周）。`,
      400,
    );
  }
  const [minute, hour, dom, month, dow] = parts;
  const valid =
    isValidCronField(minute ?? "", 0, 59) &&
    isValidCronField(hour ?? "", 0, 23) &&
    isValidCronField(dom ?? "", 1, 31) &&
    isValidCronField(month ?? "", 1, 12, CRON_MONTH_NAMES) &&
    isValidCronField(dow ?? "", 0, 7, CRON_DOW_NAMES);
  if (!valid) {
    throw new SidecarError("invalid_request", `${fieldName} 不是有效的 5 段 Cron 表达式。`, 400);
  }
  return parts.join(" ");
}

function isValidFactTypeValue(value: unknown): value is HindsightFactType {
  return typeof value === "string" && (HINDSIGHT_FACT_TYPES as readonly string[]).includes(value);
}

function isValidBudgetValue(value: unknown): value is HindsightBudget {
  return typeof value === "string" && (HINDSIGHT_BUDGETS as readonly string[]).includes(value);
}

function isValidTagsMatchValue(value: unknown): value is HindsightTagsMatch {
  return typeof value === "string" && (HINDSIGHT_TAGS_MATCHES as readonly string[]).includes(value);
}

function isValidTriggerModeValue(value: unknown): value is HindsightPageTriggerMode {
  return (
    typeof value === "string" && (HINDSIGHT_PAGE_TRIGGER_MODES as readonly string[]).includes(value)
  );
}

function normalizeUniqueIdList(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of values) {
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function validateNonNegOrPosInt(
  value: unknown,
  fieldName: string,
  min: number,
  max = 1_000_000,
): number | null {
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new SidecarError(
      "invalid_request",
      `${fieldName} 必须是 ${String(min)} 到 ${String(max)} 之间的整数或 null。`,
      400,
    );
  }
  return value;
}

function buildValidatedTrigger(
  input: ProjectCustomPageTriggerInput | null | undefined,
  options:
    | { readonly kind: "create"; readonly bankId: string; readonly name: string }
    | { readonly kind: "update" },
): {
  readonly wire: HindsightPageTriggerWirePayload;
  readonly normalized: HindsightPageTrigger;
} {
  const wire: Record<string, unknown> = {};
  const normalized: Record<string, unknown> = {};
  const src = input ?? {};

  const hasScheduleField =
    src.refreshAfterConsolidation !== undefined || src.refreshCron !== undefined;
  if (hasScheduleField) {
    if (src.refreshAfterConsolidation === true) {
      wire.refresh_after_consolidation = true;
      wire.refresh_cron = null;
      normalized.refreshAfterConsolidation = true;
      normalized.refreshCron = null;
    } else if (typeof src.refreshCron === "string" && src.refreshCron.trim().length > 0) {
      const cron = validateCronExpression(src.refreshCron, "refreshCron");
      wire.refresh_after_consolidation = false;
      wire.refresh_cron = cron;
      normalized.refreshAfterConsolidation = false;
      normalized.refreshCron = cron;
    } else {
      wire.refresh_after_consolidation = false;
      wire.refresh_cron = null;
      normalized.refreshAfterConsolidation = false;
      normalized.refreshCron = null;
    }
  } else if (options.kind === "create") {
    const defaultCron = resolveHourlyHashedCron(options.bankId, options.name);
    wire.refresh_after_consolidation = false;
    wire.refresh_cron = defaultCron;
    normalized.refreshAfterConsolidation = false;
    normalized.refreshCron = defaultCron;
  }

  if (src.mode !== undefined) {
    if (src.mode === null) {
      wire.mode = null;
      normalized.mode = null;
    } else if (isValidTriggerModeValue(src.mode)) {
      wire.mode = src.mode;
      normalized.mode = src.mode;
    } else {
      throw new SidecarError("invalid_request", 'trigger.mode 必须是 "delta" 或 "full"。', 400);
    }
  }

  if (src.fullRefreshCron !== undefined) {
    if (src.fullRefreshCron === null || src.fullRefreshCron.trim().length === 0) {
      wire.full_refresh_cron = null;
      normalized.fullRefreshCron = null;
    } else {
      const cron = validateCronExpression(src.fullRefreshCron, "fullRefreshCron");
      wire.full_refresh_cron = cron;
      normalized.fullRefreshCron = cron;
    }
  } else if (options.kind === "create") {
    wire.full_refresh_cron = DEFAULT_FULL_REFRESH_CRON;
    normalized.fullRefreshCron = DEFAULT_FULL_REFRESH_CRON;
  }

  if (src.minRefreshIntervalSeconds !== undefined) {
    const val = validateNonNegOrPosInt(
      src.minRefreshIntervalSeconds,
      "minRefreshIntervalSeconds",
      0,
      31_536_000,
    );
    wire.min_refresh_interval_seconds = val;
    normalized.minRefreshIntervalSeconds = val;
  }

  if (src.factTypes !== undefined) {
    if (src.factTypes === null) {
      wire.fact_types = null;
      normalized.factTypes = null;
    } else {
      const parsed: HindsightFactType[] = [];
      for (const ft of src.factTypes) {
        if (!isValidFactTypeValue(ft)) {
          throw new SidecarError("invalid_request", `不支持的事实类型：${String(ft)}`, 400);
        }
        if (!parsed.includes(ft)) parsed.push(ft);
      }
      if (parsed.length === 0) {
        throw new SidecarError("invalid_request", "请至少选择一种事实类型。", 400);
      }
      wire.fact_types = parsed;
      normalized.factTypes = parsed;
    }
  } else if (options.kind === "create") {
    wire.fact_types = [...HINDSIGHT_FACT_TYPES];
    normalized.factTypes = [...HINDSIGHT_FACT_TYPES];
  }

  if (src.tagsMatch !== undefined) {
    if (src.tagsMatch === null) {
      wire.tags_match = null;
      normalized.tagsMatch = null;
    } else if (isValidTagsMatchValue(src.tagsMatch)) {
      wire.tags_match = src.tagsMatch;
      normalized.tagsMatch = src.tagsMatch;
    } else {
      throw new SidecarError(
        "invalid_request",
        `不支持的标签匹配模式：${String(src.tagsMatch)}`,
        400,
      );
    }
  } else if (options.kind === "create") {
    wire.tags_match = "all";
    normalized.tagsMatch = "all";
  }

  if (src.tagGroups !== undefined) {
    const val = validateTagGroups(src.tagGroups, "tagGroups");
    wire.tag_groups = val;
    normalized.tagGroups = val;
  }

  if (src.excludeMentalModels !== undefined) {
    const val = src.excludeMentalModels === true;
    wire.exclude_mental_models = val;
    normalized.excludeMentalModels = val;
  }

  if (src.excludeMentalModelIds !== undefined) {
    if (src.excludeMentalModelIds === null) {
      wire.exclude_mental_model_ids = null;
      normalized.excludeMentalModelIds = null;
    } else {
      const ids = normalizeUniqueIdList(src.excludeMentalModelIds);
      wire.exclude_mental_model_ids = ids.length > 0 ? ids : null;
      normalized.excludeMentalModelIds = ids.length > 0 ? ids : null;
    }
  }

  if (src.includeChunks !== undefined) {
    if (src.includeChunks !== null && typeof src.includeChunks !== "boolean") {
      throw new SidecarError("invalid_request", "includeChunks 必须是布尔值或 null。", 400);
    }
    wire.include_chunks = src.includeChunks;
    normalized.includeChunks = src.includeChunks;
  }

  if (src.recallMaxTokens !== undefined) {
    const val = validateNonNegOrPosInt(src.recallMaxTokens, "recallMaxTokens", 1);
    wire.recall_max_tokens = val;
    normalized.recallMaxTokens = val;
  }

  if (src.recallChunksMaxTokens !== undefined) {
    const val = validateNonNegOrPosInt(src.recallChunksMaxTokens, "recallChunksMaxTokens", 1);
    wire.recall_chunks_max_tokens = val;
    normalized.recallChunksMaxTokens = val;
  }

  if (src.reflectSearchObservationsMaxTokens !== undefined) {
    const val = validateNonNegOrPosInt(
      src.reflectSearchObservationsMaxTokens,
      "reflectSearchObservationsMaxTokens",
      1,
    );
    wire.reflect_search_observations_max_tokens = val;
    normalized.reflectSearchObservationsMaxTokens = val;
  }

  if (src.reflectSearchObservationsIncludeEntities !== undefined) {
    if (
      src.reflectSearchObservationsIncludeEntities !== null &&
      typeof src.reflectSearchObservationsIncludeEntities !== "boolean"
    ) {
      throw new SidecarError(
        "invalid_request",
        "reflectSearchObservationsIncludeEntities 必须是布尔值或 null。",
        400,
      );
    }
    wire.reflect_search_observations_include_entities =
      src.reflectSearchObservationsIncludeEntities;
    normalized.reflectSearchObservationsIncludeEntities =
      src.reflectSearchObservationsIncludeEntities;
  }

  if (src.budget !== undefined) {
    if (src.budget === null) {
      wire.budget = null;
      normalized.budget = null;
    } else if (isValidBudgetValue(src.budget)) {
      wire.budget = src.budget;
      normalized.budget = src.budget;
    } else {
      throw new SidecarError("invalid_request", `不支持的刷新预算：${String(src.budget)}`, 400);
    }
  }

  if (src.responseSchema !== undefined) {
    const val = validateResponseSchema(src.responseSchema, "responseSchema");
    wire.response_schema = val;
    normalized.responseSchema = val;
  }

  if (src.keepTrace !== undefined) {
    const val = src.keepTrace === true;
    wire.keep_trace = val;
    normalized.keepTrace = val;
  }

  return {
    wire: wire as HindsightPageTriggerWirePayload,
    normalized: normalized as HindsightPageTrigger,
  };
}

function mergePageTrigger(
  base: HindsightPageTrigger | null | undefined,
  patch: HindsightPageTrigger | null | undefined,
): HindsightPageTrigger {
  const result: Record<string, unknown> = { ...base };
  if (patch) {
    for (const [key, value] of Object.entries(patch)) {
      if (value !== undefined) {
        result[key] = value;
      }
    }
  }
  return result as HindsightPageTrigger;
}

export function isPluginDefaultTrigger(
  trigger: HindsightPageTrigger | null | undefined,
  bankId: string,
  pageName: string,
): boolean {
  if (!trigger) return false;
  if (trigger.refreshAfterConsolidation === true) return false;
  const expectedCron = resolveHourlyHashedCron(bankId, pageName);
  if ((trigger.refreshCron ?? null) !== expectedCron) return false;
  const tagsMatch = trigger.tagsMatch ?? "all";
  if (tagsMatch !== "all") return false;
  const factTypes = trigger.factTypes;
  if (Array.isArray(factTypes)) {
    if (!HINDSIGHT_FACT_TYPES.every((ft) => factTypes.includes(ft))) {
      return false;
    }
  }
  if (trigger.tagGroups && trigger.tagGroups.length > 0) return false;
  if (trigger.responseSchema) return false;
  return true;
}

function sameStringSet(left: readonly string[], right: readonly string[]): boolean {
  const a = [...new Set(left)].toSorted();
  const b = [...new Set(right)].toSorted();
  return a.length === b.length && a.every((value, idx) => value === b[idx]);
}

function isInitiativesFolder(node: HindsightPageNode): boolean {
  return node.kind === "folder" && node.name.trim().toLowerCase() === INITIATIVES_FOLDER_NAME_LOWER;
}

interface FilteredCustomNodeEntry {
  readonly node: HindsightPageNode;
  readonly folderPath: string;
}

function filterCustomRawTree(
  nodes: readonly HindsightPageNode[],
  depth = 0,
): readonly HindsightPageNode[] {
  const result: HindsightPageNode[] = [];
  for (const node of nodes) {
    if (isInitiativesFolder(node)) continue;
    if (node.kind === "page") {
      if (depth === 0 && isReservedCustomPageName(node.name)) continue;
      if (node.name.trim().toLowerCase() === INITIATIVES_FOLDER_NAME_LOWER) continue;
      result.push(node);
      continue;
    }
    result.push({
      ...node,
      children: filterCustomRawTree(node.children, depth + 1),
    });
  }
  return result;
}

function findCustomNodeById(
  nodes: readonly HindsightPageNode[],
  targetId: string,
  expectedKind?: "folder" | "page",
  parentFolderPath = "",
): FilteredCustomNodeEntry | null {
  for (const node of nodes) {
    const currentFolderPath =
      node.kind === "folder"
        ? parentFolderPath
          ? `${parentFolderPath}/${node.name}`
          : node.name
        : parentFolderPath;
    if (node.id === targetId && (!expectedKind || node.kind === expectedKind)) {
      return { node, folderPath: currentFolderPath };
    }
    if (node.kind === "folder" && node.children.length > 0) {
      const found = findCustomNodeById(node.children, targetId, expectedKind, currentFolderPath);
      if (found) return found;
    }
  }
  return null;
}

function collectSubtreeNodeIds(
  node: HindsightPageNode,
  pageIds: Set<string>,
  folderIds: Set<string>,
): void {
  if (node.kind === "page") {
    pageIds.add(node.id);
    return;
  }
  folderIds.add(node.id);
  for (const child of node.children) {
    collectSubtreeNodeIds(child, pageIds, folderIds);
  }
}

function collectSubtreePageNames(node: HindsightPageNode, out: Set<string>): void {
  if (node.kind === "page") {
    out.add(node.name);
    return;
  }
  for (const child of node.children) {
    collectSubtreePageNames(child, out);
  }
}

function collectSurvivingPageNames(
  nodes: readonly HindsightPageNode[],
  excludedNodeId: string,
  out: Set<string>,
): void {
  for (const node of nodes) {
    if (node.id === excludedNodeId) continue;
    if (node.kind === "page") {
      out.add(node.name.trim().toLowerCase());
      continue;
    }
    collectSurvivingPageNames(node.children, excludedNodeId, out);
  }
}

function collectSubtreeFolderPaths(
  folderNode: HindsightPageNode,
  currentFolderPath: string,
  out: Set<string>,
): void {
  out.add(currentFolderPath);
  for (const child of folderNode.children) {
    if (child.kind !== "folder") continue;
    const childPath = currentFolderPath ? `${currentFolderPath}/${child.name}` : child.name;
    collectSubtreeFolderPaths(child, childPath, out);
  }
}

function collectSurvivingFolderPaths(
  nodes: readonly HindsightPageNode[],
  excludedNodeId: string,
  out: Set<string>,
  parentFolderPath = "",
): void {
  for (const node of nodes) {
    if (node.id === excludedNodeId || node.kind !== "folder") continue;
    const folderPath = parentFolderPath ? `${parentFolderPath}/${node.name}` : node.name;
    out.add(folderPath.trim().toLowerCase());
    collectSurvivingFolderPaths(node.children, excludedNodeId, out, folderPath);
  }
}

function collectDescendantFolderPathMappings(
  folderNode: HindsightPageNode,
  oldPrefix: string,
  newPrefix: string,
  out: Array<{ readonly oldPath: string; readonly newPath: string }> = [],
): Array<{ readonly oldPath: string; readonly newPath: string }> {
  for (const child of folderNode.children) {
    if (child.kind !== "folder") continue;
    const oldChildPath = `${oldPrefix}/${child.name}`;
    const newChildPath = `${newPrefix}/${child.name}`;
    out.push({ oldPath: oldChildPath, newPath: newChildPath });
    collectDescendantFolderPathMappings(child, oldChildPath, newChildPath, out);
  }
  return out;
}

function subtreeContainsNodeId(node: HindsightPageNode, targetId: string): boolean {
  if (node.id === targetId) return true;
  for (const child of node.children) {
    if (subtreeContainsNodeId(child, targetId)) return true;
  }
  return false;
}

function resolveConfiguredPageScope(rawConfig: Record<string, unknown>, bankId: string): string {
  const bankEntry =
    isRecord(rawConfig.banks) && isRecord(rawConfig.banks[bankId]) ? rawConfig.banks[bankId] : null;
  if (bankEntry && typeof bankEntry.pageScope === "string") {
    const trimmed = bankEntry.pageScope.trim();
    return trimmed ? ` ${trimmed}` : "";
  }
  if (typeof rawConfig.pageScope === "string") {
    const trimmed = rawConfig.pageScope.trim();
    return trimmed ? ` ${trimmed}` : "";
  }
  return "";
}

function stripPageScopeSuffix(description: string | null, scopeSuffix: string): string {
  if (!description) return "";
  const trimmed = description.trim();
  const trimmedScope = scopeSuffix.trim();
  if (!trimmedScope) return trimmed;
  if (trimmed.endsWith(trimmedScope)) {
    return trimmed.slice(0, trimmed.length - trimmedScope.length).trim();
  }
  return trimmed;
}

function readBankEntry(
  rawConfig: Record<string, unknown>,
  bankId: string,
): Record<string, unknown> | null {
  if (!isRecord(rawConfig.banks)) return null;
  const entry = rawConfig.banks[bankId];
  return isRecord(entry) ? entry : null;
}

function findCustomPageConfigEntry(
  bankEntry: Record<string, unknown> | null,
  pageName: string,
): { readonly key: string; readonly value: Record<string, unknown> } | null {
  if (!bankEntry || !isRecord(bankEntry.customPages)) return null;
  const exact = bankEntry.customPages[pageName];
  if (isRecord(exact)) return { key: pageName, value: exact };
  const targetLower = pageName.trim().toLowerCase();
  for (const [k, v] of Object.entries(bankEntry.customPages)) {
    if (k.trim().toLowerCase() === targetLower && isRecord(v)) {
      return { key: k, value: v };
    }
  }
  return null;
}

export function extractConsultScenarioFromToolGuide(
  toolGuideExtra: string | null | undefined,
  pageName: string,
): string {
  if (!toolGuideExtra) return "";
  const targetLower = pageName.trim().toLowerCase();
  for (const line of toolGuideExtra.split(/\r?\n/u)) {
    const match = ROUTE_LINE_RE.exec(line);
    if (match?.[1] && match[2] && match[2].trim().toLowerCase() === targetLower) {
      return match[1].trim();
    }
  }
  return "";
}

export function updateToolGuideExtraRouting(
  existing: string | null | undefined,
  options: {
    readonly oldName?: string | null;
    readonly newName?: string | null;
    readonly scenario: string;
  },
): string | undefined {
  const oldLower = options.oldName?.trim().toLowerCase() || null;
  const newName = options.newName?.trim() || "";
  const newLower = newName.toLowerCase() || null;
  const scenario = options.scenario.trim();

  const matchesTarget = (pageName: string): boolean => {
    const lower = pageName.trim().toLowerCase();
    return (oldLower !== null && lower === oldLower) || (newLower !== null && lower === newLower);
  };

  const lines = existing ? existing.replace(/\r\n?/gu, "\n").split("\n") : [];
  const formattedLine = scenario && newName ? `- ${scenario} → 先读「${newName}」` : null;

  let replaced = false;
  let lastRouteLineIndex = -1;
  const nextLines: string[] = [];

  for (const line of lines) {
    const match = ROUTE_LINE_RE.exec(line);
    if (match?.[2] && matchesTarget(match[2])) {
      if (formattedLine && !replaced) {
        nextLines.push(formattedLine);
        lastRouteLineIndex = nextLines.length - 1;
        replaced = true;
      }
      continue;
    }
    nextLines.push(line);
    if (match || FOLDER_ROUTE_LINE_RE.test(line)) {
      lastRouteLineIndex = nextLines.length - 1;
    }
  }

  if (formattedLine && !replaced) {
    const hasMeaningfulContent = nextLines.some((line) => line.trim().length > 0);
    if (!hasMeaningfulContent) {
      nextLines.length = 0;
      nextLines.push(DEFAULT_TOOL_GUIDE_HEADER, formattedLine);
    } else if (lastRouteLineIndex >= 0) {
      nextLines.splice(lastRouteLineIndex + 1, 0, formattedLine);
    } else {
      nextLines.push(formattedLine);
    }
  }

  while (nextLines.length > 0 && nextLines[nextLines.length - 1]?.trim() === "") {
    nextLines.pop();
  }
  const nonEmpty = nextLines.filter((line) => line.trim().length > 0);
  if (
    nonEmpty.length === 0 ||
    (nonEmpty.length === 1 && nonEmpty[0]?.trim() === DEFAULT_TOOL_GUIDE_HEADER)
  ) {
    return undefined;
  }
  return nextLines.join("\n");
}

export function extractFolderConsultScenarioFromToolGuide(
  toolGuideExtra: string | null | undefined,
  folderPath: string,
): string {
  if (!toolGuideExtra) return "";
  const targetLower = folderPath.trim().toLowerCase();
  if (!targetLower) return "";
  for (const line of toolGuideExtra.split(/\r?\n/u)) {
    const match = FOLDER_ROUTE_LINE_RE.exec(line);
    if (match?.[1] && match[2] && match[2].trim().toLowerCase() === targetLower) {
      return match[1].trim();
    }
  }
  return "";
}

export function updateFolderToolGuideExtraRouting(
  existing: string | null | undefined,
  options: {
    readonly oldPath?: string | null;
    readonly newPath?: string | null;
    readonly scenario: string;
  },
): string | undefined {
  const oldLower = options.oldPath?.trim().toLowerCase() || null;
  const newPath = options.newPath?.trim() || "";
  const newLower = newPath.toLowerCase() || null;
  const scenario = options.scenario.trim();

  const matchesTarget = (folderPath: string): boolean => {
    const lower = folderPath.trim().toLowerCase();
    return (oldLower !== null && lower === oldLower) || (newLower !== null && lower === newLower);
  };

  const lines = existing ? existing.replace(/\r\n?/gu, "\n").split("\n") : [];
  const formattedLine =
    scenario && newPath ? `- ${scenario} → 先查「${newPath}」目录下的知识页` : null;

  let replaced = false;
  let lastRouteLineIndex = -1;
  const nextLines: string[] = [];

  for (const line of lines) {
    const match = FOLDER_ROUTE_LINE_RE.exec(line);
    if (match?.[2] && matchesTarget(match[2])) {
      if (formattedLine && !replaced) {
        nextLines.push(formattedLine);
        lastRouteLineIndex = nextLines.length - 1;
        replaced = true;
      }
      continue;
    }
    nextLines.push(line);
    if (match || ROUTE_LINE_RE.test(line)) {
      lastRouteLineIndex = nextLines.length - 1;
    }
  }

  if (formattedLine && !replaced) {
    const hasMeaningfulContent = nextLines.some((line) => line.trim().length > 0);
    if (!hasMeaningfulContent) {
      nextLines.length = 0;
      nextLines.push(DEFAULT_TOOL_GUIDE_HEADER, formattedLine);
    } else if (lastRouteLineIndex >= 0) {
      nextLines.splice(lastRouteLineIndex + 1, 0, formattedLine);
    } else {
      nextLines.push(formattedLine);
    }
  }

  while (nextLines.length > 0 && nextLines[nextLines.length - 1]?.trim() === "") {
    nextLines.pop();
  }
  const nonEmpty = nextLines.filter((line) => line.trim().length > 0);
  if (
    nonEmpty.length === 0 ||
    (nonEmpty.length === 1 && nonEmpty[0]?.trim() === DEFAULT_TOOL_GUIDE_HEADER)
  ) {
    return undefined;
  }
  return nextLines.join("\n");
}

function isScratchWorkspace(workspaceRoot: string, homeDir: string, t3StateDir: string): boolean {
  const scratchRoots = [
    path.resolve(homeDir, ".t3", "scratch"),
    path.resolve(t3StateDir, "scratch"),
  ];
  return scratchRoots.some((root) => isWithinDir(workspaceRoot, root));
}

function resolveT3WorktreesRoot(homeDir: string, t3StateDir: string): string {
  const defaultRoot = path.resolve(homeDir, ".t3", "worktrees");
  try {
    const rawText = readFileSync(path.join(t3StateDir, "settings.json"), "utf8");
    const parsed: unknown = JSON.parse(rawText);
    if (isRecord(parsed) && typeof parsed.worktreesDirectory === "string") {
      const configured = parsed.worktreesDirectory.trim();
      if (configured.length > 0) {
        const expanded =
          configured === "~" || configured.startsWith("~/")
            ? path.join(homeDir, configured.slice(1))
            : configured;
        if (path.isAbsolute(expanded)) {
          const resolved = path.resolve(expanded);
          if (path.dirname(resolved) !== resolved) {
            return resolved;
          }
        }
      }
    }
  } catch {
    // Fall back to default T3 worktrees directory when settings.json is absent or unreadable.
  }
  return defaultRoot;
}

function findExternalFolderPaths(
  workspaceRoot: string,
  repoPaths: readonly string[],
  homeDir: string,
): readonly string[] {
  const externalSet = new Set<string>();
  for (const rawPath of repoPaths) {
    const trimmed = rawPath.trim();
    if (!trimmed || /[\u0000-\u001f\u007f]/u.test(trimmed)) continue;
    const expanded = expandHomeDir(trimmed, homeDir);
    if (!path.isAbsolute(expanded)) continue;
    if (!isWithinDir(expanded, workspaceRoot)) {
      externalSet.add(expanded);
    }
  }
  return [...externalSet].toSorted();
}

function readConfigObject(configPath: string): Record<string, unknown> {
  if (!existsSync(configPath)) return {};
  let rawText: string;
  try {
    rawText = readFileSync(configPath, "utf8");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new SidecarError("hindsight_config_error", `无法读取 Hindsight 配置：${message}`, 500);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new SidecarError(
      "hindsight_config_error",
      "~/.hindsight/coding-agent.json 不是合法的 JSON，请先修复该文件。",
      500,
    );
  }
  if (!isRecord(parsed)) {
    throw new SidecarError(
      "hindsight_config_error",
      "~/.hindsight/coding-agent.json 顶层必须是 JSON 对象。",
      500,
    );
  }
  return { ...parsed };
}

function writeConfigObjectAtomic(configPath: string, data: Record<string, unknown>): void {
  const dir = path.dirname(configPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tempPath = `${configPath}.tmp.${String(process.pid)}.${String(Date.now())}`;
  const serialized = `${JSON.stringify(data, null, 2)}\n`;
  try {
    writeFileSync(tempPath, serialized, { encoding: "utf8", mode: 0o600 });
    renameSync(tempPath, configPath);
    chmodSync(configPath, 0o600);
  } catch (error) {
    try {
      unlinkSync(tempPath);
    } catch {
      // Ignore cleanup errors.
    }
    const message = error instanceof Error ? error.message : String(error);
    throw new SidecarError("hindsight_config_error", `写入 Hindsight 配置失败：${message}`, 500);
  }
}

function findMappedEntry(
  mapPathToBank: Record<string, string>,
  targetPath: string,
  homeDir: string,
): { readonly key: string; readonly bankId: string } | null {
  for (const [key, value] of Object.entries(mapPathToBank)) {
    if (expandHomeDir(key, homeDir) === targetPath) {
      return { key, bankId: value };
    }
  }
  return null;
}

function findLongestPrefixMappedBank(
  mapPathToBank: Record<string, string>,
  targetPath: string,
  homeDir: string,
): string | null {
  let best: { readonly len: number; readonly bankId: string } | null = null;
  for (const [key, value] of Object.entries(mapPathToBank)) {
    const base = expandHomeDir(key, homeDir);
    if (isWithinDir(targetPath, base) && (!best || base.length > best.len)) {
      best = { len: base.length, bankId: value };
    }
  }
  return best?.bankId ?? null;
}

function readStringMap(raw: unknown): Record<string, string> {
  const result: Record<string, string> = {};
  if (!isRecord(raw)) return result;
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === "string" && v.trim().length > 0) {
      result[k] = v.trim();
    }
  }
  return result;
}

function readBankRetainTags(rawConfig: Record<string, unknown>, bankId: string): string[] {
  if (!isRecord(rawConfig.banks)) return [];
  const entry = rawConfig.banks[bankId];
  if (!isRecord(entry) || !Array.isArray(entry.retainTags)) return [];
  return entry.retainTags.filter(
    (tag): tag is string => typeof tag === "string" && tag.trim().length > 0,
  );
}

function ensureBankRetainTag(rawConfig: Record<string, unknown>, bankId: string): void {
  const banks: Record<string, unknown> = isRecord(rawConfig.banks) ? { ...rawConfig.banks } : {};
  const existing = isRecord(banks[bankId]) ? { ...banks[bankId] } : {};
  const currentTags = Array.isArray(existing.retainTags)
    ? existing.retainTags.filter(
        (tag): tag is string => typeof tag === "string" && tag.trim().length > 0,
      )
    : [];
  if (!currentTags.includes(PROJECT_RETAIN_TAG)) {
    currentTags.push(PROJECT_RETAIN_TAG);
  }
  existing.retainTags = currentTags;
  banks[bankId] = existing;
  rawConfig.banks = banks;
}

function cleanupDefaultBankEntryIfUnused(
  rawConfig: Record<string, unknown>,
  mapPathToBank: Record<string, string>,
  bankId: string,
): void {
  const stillReferenced = Object.values(mapPathToBank).some((value) => value === bankId);
  if (stillReferenced) return;
  if (!isRecord(rawConfig.banks)) return;
  const entry = rawConfig.banks[bankId];
  if (!isRecord(entry)) return;
  const keys = Object.keys(entry);
  if (
    keys.length === 1 &&
    keys[0] === "retainTags" &&
    Array.isArray(entry.retainTags) &&
    entry.retainTags.length === 1 &&
    entry.retainTags[0] === PROJECT_RETAIN_TAG
  ) {
    const banks: Record<string, unknown> = { ...rawConfig.banks };
    delete banks[bankId];
    if (Object.keys(banks).length === 0) {
      delete rawConfig.banks;
    } else {
      rawConfig.banks = banks;
    }
  }
}

const MENTAL_MODEL_FETCH_CONCURRENCY = 6;
const PAGE_SEARCH_QUERY_MAX_LEN = 500;
const OVERLAP_SCORE_THRESHOLD = 0.7;

function splitDiffLines(text: string): string[] {
  const normalized = text.replace(/\r\n/gu, "\n");
  if (normalized.length === 0) return [];
  const lines = normalized.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

function computeUnifiedDiff(oldText: string, newText: string, contextLines = 3): string {
  const oldLines = splitDiffLines(oldText);
  const newLines = splitDiffLines(newText);
  if (
    oldLines.length === newLines.length &&
    oldLines.every((line, idx) => line === newLines[idx])
  ) {
    return "";
  }

  let prefix = 0;
  while (
    prefix < oldLines.length &&
    prefix < newLines.length &&
    oldLines[prefix] === newLines[prefix]
  ) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const oldMid = oldLines.slice(prefix, oldLines.length - suffix);
  const newMid = newLines.slice(prefix, newLines.length - suffix);

  type DiffOp = { readonly kind: "equal" | "del" | "add"; readonly text: string };
  const ops: DiffOp[] = [];
  for (let i = 0; i < prefix; i += 1) {
    ops.push({ kind: "equal", text: oldLines[i] ?? "" });
  }

  const m = oldMid.length;
  const n = newMid.length;
  if (m * n <= 400_000) {
    const dp = new Int32Array((m + 1) * (n + 1));
    const stride = n + 1;
    for (let i = m - 1; i >= 0; i -= 1) {
      for (let j = n - 1; j >= 0; j -= 1) {
        if (oldMid[i] === newMid[j]) {
          dp[i * stride + j] = (dp[(i + 1) * stride + (j + 1)] ?? 0) + 1;
        } else {
          const down = dp[(i + 1) * stride + j] ?? 0;
          const right = dp[i * stride + (j + 1)] ?? 0;
          dp[i * stride + j] = down >= right ? down : right;
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (oldMid[i] === newMid[j]) {
        ops.push({ kind: "equal", text: oldMid[i] ?? "" });
        i += 1;
        j += 1;
      } else if ((dp[(i + 1) * stride + j] ?? 0) >= (dp[i * stride + (j + 1)] ?? 0)) {
        ops.push({ kind: "del", text: oldMid[i] ?? "" });
        i += 1;
      } else {
        ops.push({ kind: "add", text: newMid[j] ?? "" });
        j += 1;
      }
    }
    while (i < m) {
      ops.push({ kind: "del", text: oldMid[i] ?? "" });
      i += 1;
    }
    while (j < n) {
      ops.push({ kind: "add", text: newMid[j] ?? "" });
      j += 1;
    }
  } else {
    for (const line of oldMid) ops.push({ kind: "del", text: line });
    for (const line of newMid) ops.push({ kind: "add", text: line });
  }

  for (let i = oldLines.length - suffix; i < oldLines.length; i += 1) {
    ops.push({ kind: "equal", text: oldLines[i] ?? "" });
  }

  const changedIndices: number[] = [];
  for (let idx = 0; idx < ops.length; idx += 1) {
    if (ops[idx]?.kind !== "equal") changedIndices.push(idx);
  }
  if (changedIndices.length === 0) return "";

  const hunks: Array<{ start: number; end: number }> = [];
  for (const idx of changedIndices) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(ops.length - 1, idx + contextLines);
    const last = hunks[hunks.length - 1];
    if (last && start <= last.end + 1) {
      last.end = Math.max(last.end, end);
    } else {
      hunks.push({ start, end });
    }
  }

  const out: string[] = [];
  for (const hunk of hunks) {
    let oldStart = 1;
    let newStart = 1;
    for (let i = 0; i < hunk.start; i += 1) {
      const kind = ops[i]?.kind;
      if (kind !== "add") oldStart += 1;
      if (kind !== "del") newStart += 1;
    }
    let oldCount = 0;
    let newCount = 0;
    const bodyLines: string[] = [];
    for (let i = hunk.start; i <= hunk.end; i += 1) {
      const op = ops[i];
      if (!op) continue;
      if (op.kind === "equal") {
        oldCount += 1;
        newCount += 1;
        bodyLines.push(` ${op.text}`);
      } else if (op.kind === "del") {
        oldCount += 1;
        bodyLines.push(`-${op.text}`);
      } else {
        newCount += 1;
        bodyLines.push(`+${op.text}`);
      }
    }
    out.push(
      `@@ -${String(oldStart)},${String(oldCount)} +${String(newStart)},${String(newCount)} @@`,
    );
    out.push(...bodyLines);
  }
  return out.join("\n");
}

function collectAllowedCustomPagesMap(
  filteredNodes: readonly HindsightPageNode[],
  parentFolderPath = "",
  out = new Map<
    string,
    { readonly id: string; readonly name: string; readonly folderPath: string }
  >(),
): Map<string, { readonly id: string; readonly name: string; readonly folderPath: string }> {
  for (const node of filteredNodes) {
    if (node.kind === "folder") {
      const folderPath = parentFolderPath ? `${parentFolderPath}/${node.name}` : node.name;
      collectAllowedCustomPagesMap(node.children, folderPath, out);
      continue;
    }
    out.set(node.id, {
      id: node.id,
      name: node.name,
      folderPath: parentFolderPath,
    });
  }
  return out;
}

function capacityLevelFromRatio(ratio: number | null): ProjectCustomPageCapacityLevel {
  if (ratio === null || ratio < 0.8) return "normal";
  if (ratio < 0.95) return "warning";
  return "critical";
}

function estimateTokensFromText(body: string): number {
  let nonAscii = 0;
  let ascii = 0;
  for (let i = 0; i < body.length; i += 1) {
    if (body.charCodeAt(i) > 0x7f) {
      nonAscii += 1;
    } else {
      ascii += 1;
    }
  }
  return Math.max(1, Math.ceil(nonAscii * 0.95 + ascii * 0.28));
}

function computePageCapacity(input: {
  readonly mentalModel?: HindsightMentalModelDetail | null;
  readonly fallbackBody?: string | null;
  readonly fallbackMaxTokens?: number | null;
}): {
  readonly documentTokens: number | null;
  readonly maxTokens: number | null;
  readonly capacityRatio: number | null;
  readonly capacityLevel: ProjectCustomPageCapacityLevel;
  readonly deltaOperationsSkippedCount: number;
} {
  const mentalModel = input.mentalModel ?? null;
  const maxTokens =
    mentalModel?.documentBudget ?? mentalModel?.maxTokens ?? input.fallbackMaxTokens ?? null;
  const bodyText =
    typeof input.fallbackBody === "string" && input.fallbackBody.trim().length > 0
      ? input.fallbackBody
      : (mentalModel?.content ?? "");
  const documentTokens =
    mentalModel?.documentTokens !== null && mentalModel?.documentTokens !== undefined
      ? mentalModel.documentTokens
      : bodyText.trim().length > 0
        ? estimateTokensFromText(bodyText)
        : null;
  const capacityRatio =
    documentTokens !== null && maxTokens !== null && maxTokens > 0
      ? documentTokens / maxTokens
      : null;
  const capacityLevel: ProjectCustomPageCapacityLevel =
    capacityRatio === null || capacityRatio < 0.8
      ? "normal"
      : capacityRatio < 0.95
        ? "warning"
        : "critical";
  return {
    documentTokens,
    maxTokens,
    capacityRatio,
    capacityLevel,
    deltaOperationsSkippedCount: mentalModel?.deltaOperationsSkippedCount ?? 0,
  };
}

function collectMentalModelIds(nodes: readonly HindsightPageNode[], out: Set<string>): void {
  for (const node of nodes) {
    if (node.kind === "folder") {
      collectMentalModelIds(node.children, out);
      continue;
    }
    if (node.mentalModelId) {
      out.add(node.mentalModelId);
    }
  }
}

async function fetchMentalModelsMap(
  hindsight: HindsightClient,
  bankId: string,
  nodes: readonly HindsightPageNode[],
  signal?: AbortSignal,
): Promise<ReadonlyMap<string, HindsightMentalModelDetail>> {
  const idSet = new Set<string>();
  collectMentalModelIds(nodes, idSet);
  const ids = [...idSet];
  const map = new Map<string, HindsightMentalModelDetail>();
  if (ids.length === 0) return map;

  let cursor = 0;
  const workerCount = Math.min(MENTAL_MODEL_FETCH_CONCURRENCY, ids.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (cursor < ids.length) {
      if (signal?.aborted) return;
      const id = ids[cursor];
      cursor += 1;
      if (!id) continue;
      try {
        const model = await hindsight.getMentalModel(bankId, id, signal);
        if (model) map.set(id, model);
      } catch {
        // Degrade gracefully when individual mental-model metadata cannot be loaded.
      }
    }
  });
  await Promise.all(workers);
  return map;
}

function resolvePageConsultScenario(
  toolGuideExtra: string | null | undefined,
  pageName: string,
  pageId: string,
  bankPinnedData: BankPinnedKnowledgeData | null,
): { readonly consultScenario: string; readonly globalConsult: boolean } {
  const globalScenario = extractConsultScenarioFromToolGuide(toolGuideExtra, pageName);
  if (globalScenario.length > 0) {
    return { consultScenario: globalScenario, globalConsult: true };
  }
  const localScenario = bankPinnedData?.pageScenarios?.[pageId] ?? "";
  return { consultScenario: localScenario, globalConsult: false };
}

function resolveFolderConsultScenario(
  toolGuideExtra: string | null | undefined,
  folderPath: string,
  folderId: string,
  bankPinnedData: BankPinnedKnowledgeData | null,
): { readonly consultScenario: string; readonly globalConsult: boolean } {
  const globalScenario = extractFolderConsultScenarioFromToolGuide(toolGuideExtra, folderPath);
  if (globalScenario.length > 0) {
    return { consultScenario: globalScenario, globalConsult: true };
  }
  const localScenario = bankPinnedData?.folderScenarios?.[folderId] ?? "";
  return { consultScenario: localScenario, globalConsult: false };
}

function buildDefaultPinnedSets(bankPinnedData: BankPinnedKnowledgeData | null): {
  readonly pageIds: ReadonlySet<string>;
  readonly folderIds: ReadonlySet<string>;
} {
  const pageIds = new Set<string>();
  const folderIds = new Set<string>();
  for (const item of bankPinnedData?.defaultPinnedItems ?? []) {
    if (item.kind === "page") pageIds.add(item.id);
    else folderIds.add(item.id);
  }
  return { pageIds, folderIds };
}

interface IndexedPinnedPage {
  readonly id: string;
  readonly mentalModelId: string | null;
  readonly name: string;
  readonly folderPath: string;
  readonly consultScenario: string;
  readonly globalConsult: boolean;
}

interface IndexedPinnedFolder {
  readonly id: string;
  readonly name: string;
  readonly folderPath: string;
  readonly consultScenario: string;
  readonly globalConsult: boolean;
}

function indexFilteredTreeForPinned(
  filteredNodes: readonly HindsightPageNode[],
  toolGuideExtra: string | null | undefined,
  bankPinnedData: BankPinnedKnowledgeData | null,
  parentFolderPath = "",
  out: {
    readonly pagesById: Map<string, IndexedPinnedPage>;
    readonly foldersById: Map<string, IndexedPinnedFolder>;
  } = {
    pagesById: new Map<string, IndexedPinnedPage>(),
    foldersById: new Map<string, IndexedPinnedFolder>(),
  },
): {
  readonly pagesById: ReadonlyMap<string, IndexedPinnedPage>;
  readonly foldersById: ReadonlyMap<string, IndexedPinnedFolder>;
} {
  for (const node of filteredNodes) {
    if (node.kind === "folder") {
      const folderPath = parentFolderPath ? `${parentFolderPath}/${node.name}` : node.name;
      const scenario = resolveFolderConsultScenario(
        toolGuideExtra,
        folderPath,
        node.id,
        bankPinnedData,
      );
      out.foldersById.set(node.id, {
        id: node.id,
        name: node.name,
        folderPath,
        consultScenario: scenario.consultScenario,
        globalConsult: scenario.globalConsult,
      });
      indexFilteredTreeForPinned(node.children, toolGuideExtra, bankPinnedData, folderPath, out);
      continue;
    }
    const scenario = resolvePageConsultScenario(toolGuideExtra, node.name, node.id, bankPinnedData);
    out.pagesById.set(node.id, {
      id: node.id,
      mentalModelId: node.mentalModelId,
      name: node.name,
      folderPath: parentFolderPath,
      consultScenario: scenario.consultScenario,
      globalConsult: scenario.globalConsult,
    });
  }
  return out;
}

function hydratePinnedItems(
  refs: readonly ThreadPinnedKnowledgeItemRef[],
  indexed: {
    readonly pagesById: ReadonlyMap<string, IndexedPinnedPage>;
    readonly foldersById: ReadonlyMap<string, IndexedPinnedFolder>;
  },
): HydratedThreadPinnedKnowledgeItem[] {
  return refs.map((ref) => {
    if (ref.kind === "page") {
      const live = indexed.pagesById.get(ref.id);
      if (live) {
        return {
          kind: "page",
          id: live.id,
          name: live.name,
          folderPath: live.folderPath,
          consultScenario: live.consultScenario,
          globalConsult: live.globalConsult,
          exists: true,
        };
      }
      return {
        kind: "page",
        id: ref.id,
        name: ref.lastKnownName || ref.id,
        folderPath: ref.lastKnownFolderPath || "",
        consultScenario: "",
        globalConsult: false,
        exists: false,
      };
    }
    const live = indexed.foldersById.get(ref.id);
    if (live) {
      return {
        kind: "folder",
        id: live.id,
        name: live.name,
        folderPath: live.folderPath,
        consultScenario: live.consultScenario,
        globalConsult: live.globalConsult,
        exists: true,
      };
    }
    return {
      kind: "folder",
      id: ref.id,
      name: ref.lastKnownName || ref.id,
      folderPath: ref.lastKnownFolderPath || "",
      consultScenario: "",
      globalConsult: false,
      exists: false,
    };
  });
}

function summarizeCustomPageNode(
  node: HindsightPageNode,
  rawConfig: Record<string, unknown>,
  bankId: string,
  folderPath: string,
  mentalModel?: HindsightMentalModelDetail | null,
  fallbackMaxTokens?: number | null,
  bankPinnedData: BankPinnedKnowledgeData | null = null,
): ProjectCustomPageSummary {
  const bankEntry = readBankEntry(rawConfig, bankId);
  // Only root-level pages are stored in coding-agent.json customPages.
  const cfgPage = node.parentId === null ? findCustomPageConfigEntry(bankEntry, node.name) : null;
  const scopeSuffix = resolveConfiguredPageScope(rawConfig, bankId);
  const configuredSourceQuery =
    cfgPage && typeof cfgPage.value.source_query === "string"
      ? cfgPage.value.source_query.trim()
      : "";
  const sourceQuery = configuredSourceQuery || stripPageScopeSuffix(node.description, scopeSuffix);
  const toolGuideExtra =
    bankEntry && typeof bankEntry.toolGuideExtra === "string" ? bankEntry.toolGuideExtra : null;
  const { consultScenario, globalConsult } = resolvePageConsultScenario(
    toolGuideExtra,
    node.name,
    node.id,
    bankPinnedData,
  );
  const { pageIds: defaultPinnedPageIds } = buildDefaultPinnedSets(bankPinnedData);
  const capacity = computePageCapacity({
    mentalModel: mentalModel ?? null,
    fallbackMaxTokens: fallbackMaxTokens ?? null,
  });

  const trigger = mentalModel?.trigger ?? node.trigger ?? null;

  return {
    id: node.id,
    mentalModelId: node.mentalModelId,
    name: node.name,
    parentId: node.parentId,
    folderPath,
    sourceQuery,
    consultScenario,
    globalConsult,
    defaultPinned: defaultPinnedPageIds.has(node.id),
    tags: node.tags,
    isStale: node.isStale,
    lastRefreshedAt: node.timestamp,
    lastRefreshFailedAt: node.lastRefreshFailedAt,
    refreshCron: trigger?.refreshCron ?? null,
    trigger,
    ...capacity,
  };
}

function buildCustomTreeAndFlatPages(
  filteredNodes: readonly HindsightPageNode[],
  rawConfig: Record<string, unknown>,
  bankId: string,
  mentalModelsById: ReadonlyMap<string, HindsightMentalModelDetail>,
  bankPinnedData: BankPinnedKnowledgeData | null = null,
  parentFolderPath = "",
  flatOut: ProjectCustomPageSummary[] = [],
): {
  readonly tree: readonly ProjectCustomTreeNode[];
  readonly pages: readonly ProjectCustomPageSummary[];
} {
  const bankEntry = readBankEntry(rawConfig, bankId);
  const toolGuideExtra =
    bankEntry && typeof bankEntry.toolGuideExtra === "string" ? bankEntry.toolGuideExtra : null;
  const { folderIds: defaultPinnedFolderIds } = buildDefaultPinnedSets(bankPinnedData);
  const tree: ProjectCustomTreeNode[] = [];
  for (const node of filteredNodes) {
    if (node.kind === "folder") {
      const folderPath = parentFolderPath ? `${parentFolderPath}/${node.name}` : node.name;
      const nested = buildCustomTreeAndFlatPages(
        node.children,
        rawConfig,
        bankId,
        mentalModelsById,
        bankPinnedData,
        folderPath,
        flatOut,
      );
      const { consultScenario, globalConsult } = resolveFolderConsultScenario(
        toolGuideExtra,
        folderPath,
        node.id,
        bankPinnedData,
      );
      tree.push({
        kind: "folder",
        id: node.id,
        name: node.name,
        parentId: node.parentId,
        folderPath,
        consultScenario,
        globalConsult,
        defaultPinned: defaultPinnedFolderIds.has(node.id),
        timestamp: node.timestamp,
        children: nested.tree,
      });
      continue;
    }
    const mentalModel = node.mentalModelId
      ? (mentalModelsById.get(node.mentalModelId) ?? null)
      : null;
    const summary = summarizeCustomPageNode(
      node,
      rawConfig,
      bankId,
      parentFolderPath,
      mentalModel,
      null,
      bankPinnedData,
    );
    flatOut.push(summary);
    tree.push({
      kind: "page",
      ...summary,
    });
  }
  return { tree, pages: flatOut };
}

function isHindsightFirstTurnPagesAutoInjectActive(
  rawConfig: Record<string, unknown>,
  bankId: string,
): boolean {
  if (rawConfig.disabled === true) return false;
  const bankEntry = readBankEntry(rawConfig, bankId);
  if (bankEntry?.disabled === true) return false;
  const effectiveAutoInject =
    bankEntry && "autoInject" in bankEntry ? bankEntry.autoInject : rawConfig.autoInject;
  return effectiveAutoInject === "pages";
}

function wasInjectedMessageUndelivered(
  t3StateDir: string,
  threadId: string,
  messageId: string | null,
): boolean {
  if (!t3StateDir || !messageId) return false;
  const dbPath = path.join(t3StateDir, "statev2.sqlite");
  if (!existsSync(dbPath)) return false;
  let db: DatabaseSync | null = null;
  try {
    const url = pathToFileURL(dbPath);
    url.searchParams.set("mode", "ro");
    db = new DatabaseSync(url.href, { readOnly: true, timeout: 250 });
    db.exec("PRAGMA query_only = ON");
    db.exec("PRAGMA busy_timeout = 250");
    const row = db
      .prepare(
        `SELECT status
         FROM orchestration_v2_projection_runs
         WHERE thread_id = ?
           AND json_extract(payload_json, '$.userMessageId') = ?
         ORDER BY ordinal DESC
         LIMIT 1`,
      )
      .get(threadId, messageId) as { status?: unknown } | undefined;
    const status = typeof row?.status === "string" ? row.status : null;
    return status === "cancelled" || status === "failed" || status === "rolled_back";
  } catch {
    return false;
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // ignore
      }
    }
  }
}

export class ProjectMemoryService {
  readonly #configPath: string;
  readonly #homeDir: string;
  readonly #t3StateDir: string;
  readonly #hindsight: HindsightClient | null;
  #threadPinnedPagesStore: ThreadPinnedPagesStore | null;
  #configLock: Promise<unknown> = Promise.resolve();

  constructor(options: ProjectMemoryServiceOptions = {}) {
    this.#homeDir = (options.homeDir ?? os.homedir()).replace(/\/+$/u, "");
    this.#configPath =
      options.configPath ?? path.join(this.#homeDir, ".hindsight", "coding-agent.json");
    this.#t3StateDir = options.t3StateDir ?? path.join(this.#homeDir, ".t3", "userdata");
    this.#hindsight = options.hindsight ?? null;
    this.#threadPinnedPagesStore = options.threadPinnedPagesStore ?? null;
  }

  get threadPinnedPagesStore(): ThreadPinnedPagesStore | null {
    return this.#threadPinnedPagesStore;
  }

  setThreadPinnedPagesStore(store: ThreadPinnedPagesStore): void {
    this.#threadPinnedPagesStore = store;
  }

  #requirePinnedPagesStore(): ThreadPinnedPagesStore {
    if (!this.#threadPinnedPagesStore) {
      throw new SidecarError("service_unavailable", "常驻知识页存储未配置。", 503);
    }
    return this.#threadPinnedPagesStore;
  }

  #requireHindsight(): HindsightClient {
    if (!this.#hindsight) {
      throw new SidecarError("service_unavailable", "Hindsight 客户端未配置。", 503);
    }
    return this.#hindsight;
  }

  #withConfigLock<T>(operation: () => Promise<T> | T): Promise<T> {
    const next = this.#configLock.then(operation, operation);
    this.#configLock = next.catch(() => {});
    return next;
  }

  resolveMappedBankForWorkspace(workspaceRoot: string): string | null {
    const trimmed = workspaceRoot.trim();
    if (trimmed.length === 0) return null;
    try {
      const normalizedRoot = normalizeAbsoluteWorkspaceRoot(trimmed, this.#homeDir);
      if (isScratchWorkspace(normalizedRoot, this.#homeDir, this.#t3StateDir)) {
        return null;
      }
      const rawConfig = readConfigObject(this.#configPath);
      const mapPathToBank = readStringMap(rawConfig.mapPathToBank);
      return findLongestPrefixMappedBank(mapPathToBank, normalizedRoot, this.#homeDir);
    } catch {
      return null;
    }
  }

  #resolveWorkspaceBankId(
    workspaceRoot: string,
    rawConfig: Record<string, unknown>,
    options: { readonly strictMapOnly?: boolean } = {},
  ): string | null {
    const normalizedRoot = normalizeAbsoluteWorkspaceRoot(workspaceRoot, this.#homeDir);
    if (
      options.strictMapOnly &&
      isScratchWorkspace(normalizedRoot, this.#homeDir, this.#t3StateDir)
    ) {
      return null;
    }
    const mapPathToBank = readStringMap(rawConfig.mapPathToBank);
    const mapped = findLongestPrefixMappedBank(mapPathToBank, normalizedRoot, this.#homeDir);
    if (mapped) return mapped;
    if (!options.strictMapOnly) {
      const resolved = this.#hindsight?.resolveBankForCwd(normalizedRoot) ?? null;
      if (resolved) return resolved;
    }
    return null;
  }

  #resolveBankId(
    input: { readonly bankId?: string | null; readonly workspaceRoot?: string | null },
    rawConfig: Record<string, unknown>,
    options: { readonly allowUnbound?: boolean; readonly strictMapOnly?: boolean } = {},
  ): string | null {
    const explicitBankId =
      input.bankId && input.bankId.trim().length > 0 ? validateBankId(input.bankId) : null;
    const hasWorkspaceRoot = Boolean(input.workspaceRoot && input.workspaceRoot.trim().length > 0);

    if (hasWorkspaceRoot && input.workspaceRoot) {
      const workspaceBankId = this.#resolveWorkspaceBankId(input.workspaceRoot, rawConfig, options);
      if (explicitBankId !== null) {
        if (workspaceBankId === null) {
          throw new SidecarError(
            "invalid_request",
            "当前项目尚未绑定记忆库，所传 bankId 与当前工作区不一致，请刷新后重试。",
            400,
          );
        }
        if (workspaceBankId !== explicitBankId) {
          throw new SidecarError(
            "invalid_request",
            "所传 bankId 与当前项目工作区绑定的记忆库不一致，请刷新后重试。",
            400,
          );
        }
        return workspaceBankId;
      }
      if (workspaceBankId !== null) return workspaceBankId;
      if (options.allowUnbound) return null;
      throw new SidecarError(
        "invalid_request",
        "该项目尚未绑定记忆库，请先启用统一项目记忆库。",
        400,
      );
    }

    if (explicitBankId !== null) {
      return explicitBankId;
    }
    if (options.allowUnbound) return null;
    throw new SidecarError("invalid_request", '"bankId" or "workspaceRoot" is required.', 400);
  }

  async getProjectStatus(input: {
    readonly workspaceRoot: string;
    readonly repoPaths?: readonly string[];
  }): Promise<ProjectMemoryStatusResponse> {
    const normalizedRoot = normalizeAbsoluteWorkspaceRoot(input.workspaceRoot, this.#homeDir);
    const isScratch = isScratchWorkspace(normalizedRoot, this.#homeDir, this.#t3StateDir);
    const worktreesRoot = resolveT3WorktreesRoot(this.#homeDir, this.#t3StateDir);
    const worktreePath = path.join(worktreesRoot, path.basename(normalizedRoot));
    const defaultBankId = defaultBankIdForWorkspace(normalizedRoot);

    const rawConfig = readConfigObject(this.#configPath);
    const mapPathToBank = readStringMap(rawConfig.mapPathToBank);
    const rootEntry = findMappedEntry(mapPathToBank, normalizedRoot, this.#homeDir);
    const worktreeEntry = findMappedEntry(mapPathToBank, worktreePath, this.#homeDir);

    const bound = !isScratch && rootEntry !== null;
    const bankId = bound ? rootEntry.bankId : null;
    const worktreeMapped =
      bankId !== null && worktreeEntry !== null && worktreeEntry.bankId === bankId;
    const retainTags = bankId !== null ? readBankRetainTags(rawConfig, bankId) : [];
    const externalFolderPaths = findExternalFolderPaths(
      normalizedRoot,
      input.repoPaths ?? [],
      this.#homeDir,
    );

    return {
      workspaceRoot: normalizedRoot,
      isScratch,
      bound,
      bankId,
      defaultBankId,
      worktreePath,
      worktreeMapped,
      retainTags,
      hasExternalFolders: externalFolderPaths.length > 0,
      externalFolderPaths,
    };
  }

  async bindProject(input: ProjectMemoryBindInput): Promise<ProjectMemoryBindResponse> {
    const normalizedRoot = normalizeAbsoluteWorkspaceRoot(input.workspaceRoot, this.#homeDir);
    const isScratch = isScratchWorkspace(normalizedRoot, this.#homeDir, this.#t3StateDir);
    if (isScratch) {
      const status = await this.getProjectStatus({
        workspaceRoot: normalizedRoot,
        ...(input.repoPaths ? { repoPaths: input.repoPaths } : {}),
      });
      return { changed: false, skippedReason: "scratch", status };
    }

    const worktreesRoot = resolveT3WorktreesRoot(this.#homeDir, this.#t3StateDir);
    const worktreePath = path.join(worktreesRoot, path.basename(normalizedRoot));
    const requestedBankId =
      input.bankId && input.bankId.trim().length > 0
        ? validateBankId(input.bankId)
        : defaultBankIdForWorkspace(normalizedRoot);

    const writeOutcome = await this.#withConfigLock(() => {
      const rawConfig = readConfigObject(this.#configPath);
      const mapPathToBank = readStringMap(rawConfig.mapPathToBank);
      const existingRoot = findMappedEntry(mapPathToBank, normalizedRoot, this.#homeDir);
      const existingWorktree = findMappedEntry(mapPathToBank, worktreePath, this.#homeDir);

      if (input.ensureMode === true && existingRoot !== null) {
        return { changed: false, skippedReason: "already_mapped" as const };
      }

      const previousBankId = existingRoot?.bankId ?? null;
      if (existingRoot && existingRoot.key !== normalizedRoot) {
        delete mapPathToBank[existingRoot.key];
      }
      mapPathToBank[normalizedRoot] = requestedBankId;

      const worktreeBelongsToAnotherBank =
        existingWorktree !== null &&
        existingWorktree.bankId !== requestedBankId &&
        existingWorktree.bankId !== previousBankId;

      if (!(input.ensureMode === true && worktreeBelongsToAnotherBank)) {
        if (existingWorktree && existingWorktree.key !== worktreePath) {
          delete mapPathToBank[existingWorktree.key];
        }
        mapPathToBank[worktreePath] = requestedBankId;
      }

      rawConfig.mapPathToBank = mapPathToBank;
      ensureBankRetainTag(rawConfig, requestedBankId);

      if (previousBankId && previousBankId !== requestedBankId) {
        cleanupDefaultBankEntryIfUnused(rawConfig, mapPathToBank, previousBankId);
      }

      writeConfigObjectAtomic(this.#configPath, rawConfig);
      return { changed: true, skippedReason: null };
    });

    const status = await this.getProjectStatus({
      workspaceRoot: normalizedRoot,
      ...(input.repoPaths ? { repoPaths: input.repoPaths } : {}),
    });
    return {
      changed: writeOutcome.changed,
      skippedReason: writeOutcome.skippedReason,
      status,
    };
  }

  async unbindProject(input: {
    readonly workspaceRoot: string;
    readonly repoPaths?: readonly string[];
  }): Promise<ProjectMemoryUnbindResponse> {
    const normalizedRoot = normalizeAbsoluteWorkspaceRoot(input.workspaceRoot, this.#homeDir);
    const worktreesRoot = resolveT3WorktreesRoot(this.#homeDir, this.#t3StateDir);
    const worktreePath = path.join(worktreesRoot, path.basename(normalizedRoot));

    const writeOutcome = await this.#withConfigLock(() => {
      const rawConfig = readConfigObject(this.#configPath);
      const mapPathToBank = readStringMap(rawConfig.mapPathToBank);
      const existingRoot = findMappedEntry(mapPathToBank, normalizedRoot, this.#homeDir);
      if (existingRoot === null) {
        return { changed: false, removedBankId: null };
      }
      const removedBankId = existingRoot.bankId;
      delete mapPathToBank[existingRoot.key];

      const existingWorktree = findMappedEntry(mapPathToBank, worktreePath, this.#homeDir);
      if (existingWorktree && existingWorktree.bankId === removedBankId) {
        delete mapPathToBank[existingWorktree.key];
      }

      if (Object.keys(mapPathToBank).length === 0) {
        delete rawConfig.mapPathToBank;
      } else {
        rawConfig.mapPathToBank = mapPathToBank;
      }
      cleanupDefaultBankEntryIfUnused(rawConfig, mapPathToBank, removedBankId);
      writeConfigObjectAtomic(this.#configPath, rawConfig);
      return { changed: true, removedBankId };
    });

    const status = await this.getProjectStatus({
      workspaceRoot: normalizedRoot,
      ...(input.repoPaths ? { repoPaths: input.repoPaths } : {}),
    });
    return {
      changed: writeOutcome.changed,
      removedBankId: writeOutcome.removedBankId,
      status,
    };
  }

  async listCustomPages(input: {
    readonly bankId?: string | null;
    readonly workspaceRoot?: string | null;
    readonly signal?: AbortSignal;
  }): Promise<ProjectCustomPagesResponse> {
    const hindsight = this.#requireHindsight();
    const rawConfig = readConfigObject(this.#configPath);
    const bankId = this.#resolveBankId(input, rawConfig, { allowUnbound: true });
    if (!bankId) {
      return { bankId: null, tree: [], pages: [] };
    }
    const roots = await hindsight.getPageTree(bankId, input.signal);
    const filtered = filterCustomRawTree(roots);
    const mentalModelsById = await fetchMentalModelsMap(hindsight, bankId, filtered, input.signal);
    const bankPinnedData = this.#threadPinnedPagesStore?.getBankData(bankId) ?? null;
    const { tree, pages } = buildCustomTreeAndFlatPages(
      filtered,
      rawConfig,
      bankId,
      mentalModelsById,
      bankPinnedData,
    );
    return { bankId, tree, pages };
  }

  async getCustomPage(input: {
    readonly bankId?: string | null;
    readonly workspaceRoot?: string | null;
    readonly pageId: string;
    readonly signal?: AbortSignal;
  }): Promise<ProjectCustomPageDetail> {
    const hindsight = this.#requireHindsight();
    const pageId = input.pageId.trim();
    if (!pageId) {
      throw new SidecarError("invalid_request", '"pageId" is required.', 400);
    }
    const rawConfig = readConfigObject(this.#configPath);
    const bankId = this.#resolveBankId(input, rawConfig);
    if (!bankId) {
      throw new SidecarError("invalid_request", '"bankId" is required.', 400);
    }

    const [page, roots] = await Promise.all([
      hindsight.getPage(bankId, pageId, input.signal),
      hindsight.getPageTree(bankId, input.signal),
    ]);
    if (!page) {
      throw new SidecarError("hindsight_not_found", "自定义知识页不存在。", 404);
    }
    const filtered = filterCustomRawTree(roots);
    const found = findCustomNodeById(filtered, page.id, "page");
    const treeNode = found?.node ?? null;
    const folderPath = found?.folderPath ?? "";
    const parentId = treeNode?.parentId ?? null;
    const mentalModel = treeNode?.mentalModelId
      ? await hindsight.getMentalModel(bankId, treeNode.mentalModelId, input.signal)
      : null;

    const bankEntry = readBankEntry(rawConfig, bankId);
    const cfgPage = parentId === null ? findCustomPageConfigEntry(bankEntry, page.name) : null;
    const scopeSuffix = resolveConfiguredPageScope(rawConfig, bankId);
    const configuredSourceQuery =
      cfgPage && typeof cfgPage.value.source_query === "string"
        ? cfgPage.value.source_query.trim()
        : "";
    const sourceQuery =
      configuredSourceQuery ||
      stripPageScopeSuffix(mentalModel?.sourceQuery ?? page.description, scopeSuffix);
    const toolGuideExtra =
      bankEntry && typeof bankEntry.toolGuideExtra === "string" ? bankEntry.toolGuideExtra : null;
    const bankPinnedData = this.#threadPinnedPagesStore?.getBankData(bankId) ?? null;
    const { consultScenario, globalConsult } = resolvePageConsultScenario(
      toolGuideExtra,
      page.name,
      page.id,
      bankPinnedData,
    );
    const { pageIds: defaultPinnedPageIds } = buildDefaultPinnedSets(bankPinnedData);

    const capacity = computePageCapacity({
      mentalModel,
      fallbackBody: page.body,
    });
    const trigger = mentalModel?.trigger ?? treeNode?.trigger ?? null;

    return {
      bankId,
      id: page.id,
      mentalModelId: treeNode?.mentalModelId ?? mentalModel?.id ?? null,
      name: page.name,
      parentId,
      folderPath,
      sourceQuery,
      consultScenario,
      globalConsult,
      defaultPinned: defaultPinnedPageIds.has(page.id),
      tags: mentalModel?.tags ?? treeNode?.tags ?? page.tags,
      isStale: mentalModel?.isStale ?? treeNode?.isStale ?? false,
      lastRefreshedAt: mentalModel?.lastRefreshedAt ?? treeNode?.timestamp ?? page.timestamp,
      lastRefreshFailedAt:
        mentalModel?.lastRefreshFailedAt ?? treeNode?.lastRefreshFailedAt ?? null,
      refreshCron: trigger?.refreshCron ?? null,
      trigger,
      ...capacity,
      body: page.body,
      markdown: page.markdown,
      createdAt: mentalModel?.createdAt ?? null,
      lastFullRefreshedAt: mentalModel?.lastFullRefreshedAt ?? null,
    };
  }

  async createCustomPage(
    input: ProjectCustomPageCreateInput,
    signal?: AbortSignal,
  ): Promise<{
    readonly page: ProjectCustomPageSummary;
    readonly operationId: string | null;
  }> {
    const hindsight = this.#requireHindsight();
    const name = validateCustomPageName(input.name);
    const sourceQuery = validateSourceQuery(input.sourceQuery);
    const consultScenario = validateConsultScenario(input.consultScenario);
    const tags = normalizePageTags(input.tags);
    const maxTokens = validatePageMaxTokens(input.maxTokens);
    const parentId =
      typeof input.parentId === "string" && input.parentId.trim().length > 0
        ? input.parentId.trim()
        : null;

    const previewConfig = readConfigObject(this.#configPath);
    const bankId = this.#resolveBankId(input, previewConfig);
    if (!bankId) {
      throw new SidecarError("invalid_request", '"bankId" is required.', 400);
    }

    let folderPath = "";
    if (parentId !== null) {
      const roots = await hindsight.getPageTree(bankId, signal);
      const filtered = filterCustomRawTree(roots);
      const targetFolder = findCustomNodeById(filtered, parentId, "folder");
      if (!targetFolder) {
        throw new SidecarError("invalid_request", "目标文件夹不存在或不可用。", 400);
      }
      folderPath = targetFolder.folderPath;
    }

    const scopeSuffix = resolveConfiguredPageScope(previewConfig, bankId);
    const scopedSourceQuery = `${sourceQuery}${scopeSuffix}`;
    const builtTrigger = buildValidatedTrigger(input.trigger, {
      kind: "create",
      bankId,
      name,
    });

    const created = await hindsight.createPage(
      bankId,
      {
        name,
        source_query: scopedSourceQuery,
        ...(parentId !== null ? { parent_id: parentId } : {}),
        tags,
        max_tokens: maxTokens,
        trigger: builtTrigger.wire,
      },
      signal,
    );

    const writeCustomPages =
      parentId === null && isPluginDefaultTrigger(builtTrigger.normalized, bankId, name);
    const shouldCheckConfigCleanup = parentId === null && !writeCustomPages;
    const wantGlobalConsult = input.globalConsult === true;
    const writeGlobalScenario = wantGlobalConsult && consultScenario.length > 0;
    if (writeCustomPages || shouldCheckConfigCleanup || writeGlobalScenario) {
      await this.#withConfigLock(() => {
        const rawConfig = readConfigObject(this.#configPath);
        const banks: Record<string, unknown> = isRecord(rawConfig.banks)
          ? { ...rawConfig.banks }
          : {};
        const bankEntry: Record<string, unknown> = isRecord(banks[bankId])
          ? { ...banks[bankId] }
          : {};

        let configDirty = false;

        // Only root-level custom pages with plugin-default trigger belong in coding-agent.json customPages;
        // deepen.js seedPages only inspects root nodes and would overwrite custom refresh_cron/refresh_after_consolidation/tags_match.
        if (writeCustomPages) {
          const customPages: Record<string, unknown> = isRecord(bankEntry.customPages)
            ? { ...bankEntry.customPages }
            : {};
          const existingCfg = findCustomPageConfigEntry(bankEntry, name);
          if (existingCfg && existingCfg.key !== name) {
            delete customPages[existingCfg.key];
          }
          customPages[name] = {
            source_query: sourceQuery,
            ...(tags.length > 0 ? { tags } : {}),
          };
          bankEntry.customPages = customPages;
          configDirty = true;
        } else if (shouldCheckConfigCleanup && isRecord(bankEntry.customPages)) {
          const existingCfg = findCustomPageConfigEntry(bankEntry, name);
          if (existingCfg) {
            const customPages: Record<string, unknown> = { ...bankEntry.customPages };
            delete customPages[existingCfg.key];
            if (Object.keys(customPages).length === 0) {
              delete bankEntry.customPages;
            } else {
              bankEntry.customPages = customPages;
            }
            configDirty = true;
          }
        }

        if (writeGlobalScenario) {
          const existingGuide =
            typeof bankEntry.toolGuideExtra === "string" ? bankEntry.toolGuideExtra : null;
          const nextGuide = updateToolGuideExtraRouting(existingGuide, {
            newName: name,
            scenario: consultScenario,
          });
          if (nextGuide !== undefined) {
            bankEntry.toolGuideExtra = nextGuide;
            configDirty = true;
          }
        }

        if (configDirty) {
          banks[bankId] = bankEntry;
          rawConfig.banks = banks;
          writeConfigObjectAtomic(this.#configPath, rawConfig);
        }
      });
    }

    if (this.#threadPinnedPagesStore) {
      if (writeGlobalScenario || consultScenario.length === 0) {
        await this.#threadPinnedPagesStore.setPageScenario(bankId, created.pageId, "");
      } else {
        await this.#threadPinnedPagesStore.setPageScenario(bankId, created.pageId, consultScenario);
      }
    }

    return {
      page: {
        id: created.pageId,
        mentalModelId: created.mentalModelId,
        name,
        parentId,
        folderPath,
        sourceQuery,
        consultScenario,
        globalConsult: writeGlobalScenario,
        defaultPinned: false,
        tags,
        isStale: false,
        lastRefreshedAt: null,
        lastRefreshFailedAt: null,
        refreshCron: builtTrigger.normalized.refreshCron ?? null,
        trigger: builtTrigger.normalized,
        documentTokens: null,
        maxTokens,
        capacityRatio: null,
        capacityLevel: "normal",
        deltaOperationsSkippedCount: 0,
      },
      operationId: created.operationId,
    };
  }

  async updateCustomPage(
    input: ProjectCustomPageUpdateInput,
    signal?: AbortSignal,
  ): Promise<{ readonly page: ProjectCustomPageSummary }> {
    const hindsight = this.#requireHindsight();
    const pageId = input.pageId.trim();
    if (!pageId) {
      throw new SidecarError("invalid_request", '"pageId" is required.', 400);
    }

    const previewConfig = readConfigObject(this.#configPath);
    const bankId = this.#resolveBankId(input, previewConfig);
    if (!bankId) {
      throw new SidecarError("invalid_request", '"bankId" is required.', 400);
    }

    const roots = await hindsight.getPageTree(bankId, signal);
    const filtered = filterCustomRawTree(roots);
    const foundCurrent = findCustomNodeById(filtered, pageId, "page");
    if (!foundCurrent) {
      throw new SidecarError("hindsight_not_found", "自定义知识页不存在或不可编辑。", 404);
    }
    const currentNode = foundCurrent.node;

    const oldName = currentNode.name;
    const wasAtRoot = currentNode.parentId === null;
    const requestedParentId =
      input.parentId === undefined
        ? currentNode.parentId
        : typeof input.parentId === "string" && input.parentId.trim().length > 0
          ? input.parentId.trim()
          : null;

    let nextFolderPath = foundCurrent.folderPath;
    if (input.parentId !== undefined) {
      if (requestedParentId === null) {
        nextFolderPath = "";
      } else {
        const targetFolder = findCustomNodeById(filtered, requestedParentId, "folder");
        if (!targetFolder) {
          throw new SidecarError("invalid_request", "目标文件夹不存在或不可用。", 400);
        }
        nextFolderPath = targetFolder.folderPath;
      }
    }

    const bankEntryPreview = readBankEntry(previewConfig, bankId);
    const existingCfgPreview = wasAtRoot
      ? findCustomPageConfigEntry(bankEntryPreview, oldName)
      : null;
    const scopeSuffix = resolveConfiguredPageScope(previewConfig, bankId);
    const existingCleanQuery =
      (existingCfgPreview && typeof existingCfgPreview.value.source_query === "string"
        ? existingCfgPreview.value.source_query.trim()
        : "") || stripPageScopeSuffix(currentNode.description, scopeSuffix);
    const existingGuidePreview =
      bankEntryPreview && typeof bankEntryPreview.toolGuideExtra === "string"
        ? bankEntryPreview.toolGuideExtra
        : null;
    const existingGlobalScenario = extractConsultScenarioFromToolGuide(
      existingGuidePreview,
      oldName,
    );
    const wasGlobal = existingGlobalScenario.length > 0;
    const existingLocalScenario =
      this.#threadPinnedPagesStore?.getPageScenario(bankId, pageId) ?? "";
    const existingScenario = wasGlobal ? existingGlobalScenario : existingLocalScenario;

    const nextName = input.name !== undefined ? validateCustomPageName(input.name) : oldName;
    const nextSourceQuery =
      input.sourceQuery !== undefined
        ? validateSourceQuery(input.sourceQuery)
        : validateSourceQuery(existingCleanQuery);
    const nextScenario =
      input.consultScenario !== undefined
        ? validateConsultScenario(input.consultScenario)
        : existingScenario;
    const targetGlobal = input.globalConsult !== undefined ? input.globalConsult : wasGlobal;
    const shouldWriteGlobal = targetGlobal && nextScenario.length > 0;
    const nextTags =
      input.tags !== undefined ? normalizePageTags(input.tags) : [...currentNode.tags];
    const nextMaxTokens =
      input.maxTokens !== undefined ? validatePageMaxTokens(input.maxTokens) : undefined;

    const existingMentalModel = currentNode.mentalModelId
      ? await hindsight.getMentalModel(bankId, currentNode.mentalModelId, signal).catch(() => null)
      : null;
    const existingTrigger = existingMentalModel?.trigger ?? currentNode.trigger ?? null;

    const scopedSourceQuery = `${nextSourceQuery}${scopeSuffix}`;
    const renamed = nextName !== oldName;

    let triggerWire: HindsightPageTriggerWirePayload | undefined;
    let triggerPatch: HindsightPageTrigger | undefined;
    if (input.trigger !== undefined && input.trigger !== null) {
      const built = buildValidatedTrigger(input.trigger, { kind: "update" });
      if (Object.keys(built.wire).length > 0) {
        triggerWire = built.wire;
        triggerPatch = built.normalized;
      }
    } else if (renamed) {
      const oldDefaultCron = resolveHourlyHashedCron(bankId, oldName);
      const usesOldDefaultCron =
        existingTrigger?.refreshAfterConsolidation !== true &&
        (existingTrigger?.refreshCron ?? null) === oldDefaultCron;
      if (usesOldDefaultCron) {
        const nextDefaultCron = resolveHourlyHashedCron(bankId, nextName);
        triggerWire = { refresh_cron: nextDefaultCron };
        triggerPatch = { refreshCron: nextDefaultCron };
      }
    }

    const isNowAtRoot = requestedParentId === null;

    const updatedNode = await hindsight.updatePageNode(
      bankId,
      pageId,
      {
        name: nextName,
        source_query: scopedSourceQuery,
        tags: nextTags,
        ...(input.parentId !== undefined ? { parent_id: requestedParentId } : {}),
        ...(nextMaxTokens !== undefined ? { max_tokens: nextMaxTokens } : {}),
        ...(triggerWire !== undefined ? { trigger: triggerWire } : {}),
      },
      signal,
    );

    let updatedMentalModel: HindsightMentalModelDetail | null = null;
    if (updatedNode.mentalModelId) {
      try {
        updatedMentalModel = await hindsight.getMentalModel(
          bankId,
          updatedNode.mentalModelId,
          signal,
        );
      } catch {
        // Ignore non-critical metadata refresh errors.
      }
    }

    const effectiveTrigger = mergePageTrigger(
      existingTrigger,
      mergePageTrigger(updatedMentalModel?.trigger ?? updatedNode.trigger, triggerPatch),
    );
    const keepInCustomPages =
      isNowAtRoot && isPluginDefaultTrigger(effectiveTrigger, bankId, nextName);

    const finalConfig = await this.#withConfigLock(() => {
      const rawConfig = readConfigObject(this.#configPath);
      const banks: Record<string, unknown> = isRecord(rawConfig.banks)
        ? { ...rawConfig.banks }
        : {};
      const bankEntry: Record<string, unknown> = isRecord(banks[bankId])
        ? { ...banks[bankId] }
        : {};

      let configDirty = false;

      // Maintain coding-agent.json customPages strictly for root-level pages whose trigger matches plugin defaults.
      // Custom trigger schedules/match modes are removed from customPages so deepen.js won't reset them on session start.
      if (keepInCustomPages) {
        const customPages: Record<string, unknown> = isRecord(bankEntry.customPages)
          ? { ...bankEntry.customPages }
          : {};
        const existingOldCfg = wasAtRoot ? findCustomPageConfigEntry(bankEntry, oldName) : null;
        const existingPrevCfg =
          wasAtRoot && input.previousName
            ? findCustomPageConfigEntry(bankEntry, input.previousName)
            : null;
        const existingNewCfg = findCustomPageConfigEntry(bankEntry, nextName);
        const baseEntry: Record<string, unknown> = {
          ...(existingOldCfg?.value ?? existingPrevCfg?.value ?? existingNewCfg?.value),
        };
        if (existingOldCfg) delete customPages[existingOldCfg.key];
        if (existingPrevCfg) delete customPages[existingPrevCfg.key];
        if (existingNewCfg && existingNewCfg.key !== nextName) {
          delete customPages[existingNewCfg.key];
        }
        baseEntry.source_query = nextSourceQuery;
        if (nextTags.length > 0) {
          baseEntry.tags = nextTags;
        } else {
          delete baseEntry.tags;
        }
        customPages[nextName] = baseEntry;
        bankEntry.customPages = customPages;
        configDirty = true;
      } else if (isRecord(bankEntry.customPages)) {
        const customPages: Record<string, unknown> = { ...bankEntry.customPages };
        const existingOldCfg = findCustomPageConfigEntry(bankEntry, oldName);
        if (existingOldCfg) {
          delete customPages[existingOldCfg.key];
          configDirty = true;
        }
        if (input.previousName) {
          const existingPrevCfg = findCustomPageConfigEntry(bankEntry, input.previousName);
          if (existingPrevCfg) {
            delete customPages[existingPrevCfg.key];
            configDirty = true;
          }
        }
        const existingNewCfg = findCustomPageConfigEntry(bankEntry, nextName);
        if (existingNewCfg) {
          delete customPages[existingNewCfg.key];
          configDirty = true;
        }
        if (Object.keys(customPages).length === 0) {
          delete bankEntry.customPages;
        } else {
          bankEntry.customPages = customPages;
        }
      }

      const existingGuide =
        typeof bankEntry.toolGuideExtra === "string" ? bankEntry.toolGuideExtra : null;
      let nextGuide: string | undefined = existingGuide ?? undefined;
      if (shouldWriteGlobal) {
        nextGuide = updateToolGuideExtraRouting(existingGuide, {
          oldName,
          newName: nextName,
          scenario: nextScenario,
        });
      } else if (
        wasGlobal ||
        input.globalConsult === false ||
        (input.consultScenario !== undefined && nextScenario.length === 0)
      ) {
        nextGuide = updateToolGuideExtraRouting(existingGuide, {
          oldName,
          newName: nextName,
          scenario: "",
        });
      }
      if (nextGuide !== (existingGuide ?? undefined)) {
        if (nextGuide !== undefined) {
          bankEntry.toolGuideExtra = nextGuide;
        } else {
          delete bankEntry.toolGuideExtra;
        }
        configDirty = true;
      }

      if (configDirty) {
        banks[bankId] = bankEntry;
        rawConfig.banks = banks;
        writeConfigObjectAtomic(this.#configPath, rawConfig);
      }
      return rawConfig;
    });

    if (this.#threadPinnedPagesStore) {
      if (shouldWriteGlobal || nextScenario.length === 0) {
        await this.#threadPinnedPagesStore.setPageScenario(bankId, pageId, "");
      } else {
        await this.#threadPinnedPagesStore.setPageScenario(bankId, pageId, nextScenario);
      }
    }

    const mergedUpdatedModel = updatedMentalModel
      ? { ...updatedMentalModel, trigger: effectiveTrigger }
      : null;
    const bankPinnedData = this.#threadPinnedPagesStore?.getBankData(bankId) ?? null;

    return {
      page: summarizeCustomPageNode(
        {
          ...updatedNode,
          parentId: requestedParentId,
          trigger: effectiveTrigger,
        },
        finalConfig,
        bankId,
        nextFolderPath,
        mergedUpdatedModel,
        nextMaxTokens ?? null,
        bankPinnedData,
      ),
    };
  }

  async deleteCustomPage(
    input: ProjectCustomPageDeleteInput,
    signal?: AbortSignal,
  ): Promise<{
    readonly deleted: true;
    readonly pageId: string;
    readonly name: string | null;
  }> {
    const hindsight = this.#requireHindsight();
    const pageId = input.pageId.trim();
    if (!pageId) {
      throw new SidecarError("invalid_request", '"pageId" is required.', 400);
    }

    const previewConfig = readConfigObject(this.#configPath);
    const bankId = this.#resolveBankId(input, previewConfig);
    if (!bankId) {
      throw new SidecarError("invalid_request", '"bankId" is required.', 400);
    }

    const roots = await hindsight.getPageTree(bankId, signal);
    const filtered = filterCustomRawTree(roots);
    const found = findCustomNodeById(filtered, pageId, "page");
    if (!found) {
      throw new SidecarError("hindsight_not_found", "自定义知识页不存在或不可删除。", 404);
    }
    const currentNode = found.node;
    const targetName = currentNode.name;
    const wasAtRoot = currentNode.parentId === null;
    const survivingNames = new Set<string>();
    collectSurvivingPageNames(filtered, pageId, survivingNames);

    await hindsight.deletePageNode(bankId, pageId, signal);

    await this.#withConfigLock(() => {
      const rawConfig = readConfigObject(this.#configPath);
      if (!isRecord(rawConfig.banks) || !isRecord(rawConfig.banks[bankId])) {
        return;
      }
      const banks: Record<string, unknown> = { ...rawConfig.banks };
      const existingBankEntry = banks[bankId];
      if (!isRecord(existingBankEntry)) return;
      const bankEntry: Record<string, unknown> = { ...existingBankEntry };

      if (wasAtRoot && isRecord(bankEntry.customPages)) {
        const customPages: Record<string, unknown> = { ...bankEntry.customPages };
        const matched = findCustomPageConfigEntry(bankEntry, targetName);
        if (matched) delete customPages[matched.key];
        if (input.name) {
          const matchedArg = findCustomPageConfigEntry(bankEntry, input.name);
          if (matchedArg) delete customPages[matchedArg.key];
        }
        if (Object.keys(customPages).length === 0) {
          delete bankEntry.customPages;
        } else {
          bankEntry.customPages = customPages;
        }
      }

      if (
        typeof bankEntry.toolGuideExtra === "string" &&
        !survivingNames.has(targetName.trim().toLowerCase())
      ) {
        const nextGuide = updateToolGuideExtraRouting(bankEntry.toolGuideExtra, {
          oldName: targetName,
          newName: input.name ?? targetName,
          scenario: "",
        });
        if (nextGuide !== undefined) {
          bankEntry.toolGuideExtra = nextGuide;
        } else {
          delete bankEntry.toolGuideExtra;
        }
      }

      banks[bankId] = bankEntry;
      rawConfig.banks = banks;
      writeConfigObjectAtomic(this.#configPath, rawConfig);
    });

    await this.#threadPinnedPagesStore?.removeDeletedNodes(bankId, { pageIds: [pageId] });

    return { deleted: true, pageId, name: targetName };
  }

  async refreshCustomPage(
    input: ProjectCustomPageRefreshInput,
    signal?: AbortSignal,
  ): Promise<{
    readonly operationId: string;
    readonly status: string;
    readonly mentalModelId: string;
  }> {
    const hindsight = this.#requireHindsight();
    const rawConfig = readConfigObject(this.#configPath);
    const bankId = this.#resolveBankId(input, rawConfig);
    if (!bankId) {
      throw new SidecarError("invalid_request", '"bankId" is required.', 400);
    }
    let mentalModelId = input.mentalModelId?.trim() || "";
    if (!mentalModelId) {
      const pageId = input.pageId?.trim() || "";
      if (!pageId) {
        throw new SidecarError("invalid_request", '"pageId" or "mentalModelId" is required.', 400);
      }
      const roots = await hindsight.getPageTree(bankId, signal);
      const filtered = filterCustomRawTree(roots);
      const found = findCustomNodeById(filtered, pageId, "page");
      if (!found?.node.mentalModelId) {
        throw new SidecarError(
          "hindsight_not_found",
          "自定义知识页不存在或缺少底层心智模型。",
          404,
        );
      }
      mentalModelId = found.node.mentalModelId;
    }

    const mode: "full" | null = input.mode === "full" ? "full" : null;
    const result = await hindsight.refreshMentalModel(bankId, mentalModelId, mode, signal);
    return {
      operationId: result.operationId,
      status: result.status,
      mentalModelId,
    };
  }

  async createCustomFolder(
    input: ProjectCustomFolderCreateInput,
    signal?: AbortSignal,
  ): Promise<{ readonly folder: ProjectCustomFolderNode }> {
    const hindsight = this.#requireHindsight();
    const name = validateCustomFolderName(input.name);
    const consultScenario = validateConsultScenario(input.consultScenario);
    const parentId =
      typeof input.parentId === "string" && input.parentId.trim().length > 0
        ? input.parentId.trim()
        : null;

    const previewConfig = readConfigObject(this.#configPath);
    const bankId = this.#resolveBankId(input, previewConfig);
    if (!bankId) {
      throw new SidecarError("invalid_request", '"bankId" is required.', 400);
    }

    let parentPath = "";
    if (parentId !== null) {
      const roots = await hindsight.getPageTree(bankId, signal);
      const filtered = filterCustomRawTree(roots);
      const parentFolder = findCustomNodeById(filtered, parentId, "folder");
      if (!parentFolder) {
        throw new SidecarError("invalid_request", "目标父文件夹不存在或不可用。", 400);
      }
      parentPath = parentFolder.folderPath;
    }

    const created = await hindsight.createFolder(
      bankId,
      {
        name,
        ...(parentId !== null ? { parentId } : {}),
      },
      signal,
    );

    const folderPath = parentPath ? `${parentPath}/${created.name}` : created.name;
    const wantGlobalConsult = input.globalConsult === true;
    const writeGlobalScenario = wantGlobalConsult && consultScenario.length > 0;
    if (writeGlobalScenario) {
      await this.#withConfigLock(() => {
        const rawConfig = readConfigObject(this.#configPath);
        const banks: Record<string, unknown> = isRecord(rawConfig.banks)
          ? { ...rawConfig.banks }
          : {};
        const bankEntry: Record<string, unknown> = isRecord(banks[bankId])
          ? { ...banks[bankId] }
          : {};
        const existingGuide =
          typeof bankEntry.toolGuideExtra === "string" ? bankEntry.toolGuideExtra : null;
        const nextGuide = updateFolderToolGuideExtraRouting(existingGuide, {
          newPath: folderPath,
          scenario: consultScenario,
        });
        if (nextGuide !== undefined) {
          bankEntry.toolGuideExtra = nextGuide;
        }
        banks[bankId] = bankEntry;
        rawConfig.banks = banks;
        writeConfigObjectAtomic(this.#configPath, rawConfig);
      });
    }

    if (this.#threadPinnedPagesStore) {
      if (writeGlobalScenario || consultScenario.length === 0) {
        await this.#threadPinnedPagesStore.setFolderScenario(bankId, created.id, "");
      } else {
        await this.#threadPinnedPagesStore.setFolderScenario(bankId, created.id, consultScenario);
      }
    }

    return {
      folder: {
        kind: "folder",
        id: created.id,
        name: created.name,
        parentId: created.parentId ?? parentId,
        folderPath,
        consultScenario,
        globalConsult: writeGlobalScenario,
        defaultPinned: false,
        timestamp: created.timestamp,
        children: [],
      },
    };
  }

  async updateCustomFolder(
    input: ProjectCustomFolderUpdateInput,
    signal?: AbortSignal,
  ): Promise<{ readonly folder: ProjectCustomFolderNode }> {
    const hindsight = this.#requireHindsight();
    const folderId = input.folderId.trim();
    if (!folderId) {
      throw new SidecarError("invalid_request", '"folderId" is required.', 400);
    }
    const requestedScenario =
      input.consultScenario !== undefined
        ? validateConsultScenario(input.consultScenario)
        : undefined;

    const previewConfig = readConfigObject(this.#configPath);
    const bankId = this.#resolveBankId(input, previewConfig);
    if (!bankId) {
      throw new SidecarError("invalid_request", '"bankId" is required.', 400);
    }

    const roots = await hindsight.getPageTree(bankId, signal);
    const filtered = filterCustomRawTree(roots);
    const found = findCustomNodeById(filtered, folderId, "folder");
    if (!found) {
      throw new SidecarError("hindsight_not_found", "文件夹不存在或不可编辑。", 404);
    }

    const oldFolderPath = found.folderPath;
    const nextName =
      input.name !== undefined ? validateCustomFolderName(input.name) : found.node.name;
    const requestedParentId =
      input.parentId === undefined
        ? found.node.parentId
        : typeof input.parentId === "string" && input.parentId.trim().length > 0
          ? input.parentId.trim()
          : null;

    let parentPath = "";
    if (requestedParentId !== null) {
      if (subtreeContainsNodeId(found.node, requestedParentId)) {
        throw new SidecarError("invalid_request", "不能将文件夹移动到自身或其子文件夹下。", 400);
      }
      const targetParent = findCustomNodeById(filtered, requestedParentId, "folder");
      if (!targetParent) {
        throw new SidecarError("invalid_request", "目标父文件夹不存在或不可用。", 400);
      }
      parentPath = targetParent.folderPath;
    }

    const updated = await hindsight.updatePageNode(
      bankId,
      folderId,
      {
        name: nextName,
        ...(input.parentId !== undefined ? { parent_id: requestedParentId } : {}),
      },
      signal,
    );

    const folderPath = parentPath ? `${parentPath}/${updated.name}` : updated.name;
    const pathChanged = oldFolderPath !== folderPath;
    const descendantMappings = pathChanged
      ? collectDescendantFolderPathMappings(found.node, oldFolderPath, folderPath)
      : [];

    const existingLocalScenario =
      this.#threadPinnedPagesStore?.getFolderScenario(bankId, folderId) ?? "";

    const scenarioOutcome = await this.#withConfigLock(() => {
      const rawConfig = readConfigObject(this.#configPath);
      const banks: Record<string, unknown> = isRecord(rawConfig.banks)
        ? { ...rawConfig.banks }
        : {};
      const bankEntry: Record<string, unknown> = isRecord(banks[bankId])
        ? { ...banks[bankId] }
        : {};
      const existingGuide =
        typeof bankEntry.toolGuideExtra === "string" ? bankEntry.toolGuideExtra : null;
      const existingGlobalScenario = extractFolderConsultScenarioFromToolGuide(
        existingGuide,
        oldFolderPath,
      );
      const wasGlobal = existingGlobalScenario.length > 0;
      const existingSelfScenario = wasGlobal ? existingGlobalScenario : existingLocalScenario;
      const nextSelfScenario =
        requestedScenario !== undefined ? requestedScenario : existingSelfScenario;
      const targetGlobal = input.globalConsult !== undefined ? input.globalConsult : wasGlobal;
      const shouldWriteGlobal = targetGlobal && nextSelfScenario.length > 0;
      const descendantUpdates = descendantMappings.map((mapping) => ({
        ...mapping,
        scenario: extractFolderConsultScenarioFromToolGuide(existingGuide, mapping.oldPath),
      }));

      let nextGuide: string | undefined = existingGuide ?? undefined;
      if (shouldWriteGlobal) {
        nextGuide = updateFolderToolGuideExtraRouting(nextGuide, {
          oldPath: oldFolderPath,
          newPath: folderPath,
          scenario: nextSelfScenario,
        });
      } else if (
        wasGlobal ||
        input.globalConsult === false ||
        (requestedScenario !== undefined && nextSelfScenario.length === 0)
      ) {
        nextGuide = updateFolderToolGuideExtraRouting(nextGuide, {
          oldPath: oldFolderPath,
          newPath: folderPath,
          scenario: "",
        });
      }
      for (const descendant of descendantUpdates) {
        if (descendant.scenario.length === 0) continue;
        nextGuide = updateFolderToolGuideExtraRouting(nextGuide, {
          oldPath: descendant.oldPath,
          newPath: descendant.newPath,
          scenario: descendant.scenario,
        });
      }

      if (nextGuide !== (existingGuide ?? undefined)) {
        if (nextGuide !== undefined) {
          bankEntry.toolGuideExtra = nextGuide;
        } else {
          delete bankEntry.toolGuideExtra;
        }
        banks[bankId] = bankEntry;
        rawConfig.banks = banks;
        writeConfigObjectAtomic(this.#configPath, rawConfig);
      }

      return {
        scenario: nextSelfScenario,
        globalConsult: shouldWriteGlobal,
      };
    });

    if (this.#threadPinnedPagesStore) {
      if (scenarioOutcome.globalConsult || scenarioOutcome.scenario.length === 0) {
        await this.#threadPinnedPagesStore.setFolderScenario(bankId, folderId, "");
      } else {
        await this.#threadPinnedPagesStore.setFolderScenario(
          bankId,
          folderId,
          scenarioOutcome.scenario,
        );
      }
    }

    const bankPinnedData = this.#threadPinnedPagesStore?.getBankData(bankId) ?? null;
    const { folderIds: defaultPinnedFolderIds } = buildDefaultPinnedSets(bankPinnedData);

    return {
      folder: {
        kind: "folder",
        id: updated.id,
        name: updated.name,
        parentId: requestedParentId,
        folderPath,
        consultScenario: scenarioOutcome.scenario,
        globalConsult: scenarioOutcome.globalConsult,
        defaultPinned: defaultPinnedFolderIds.has(updated.id),
        timestamp: updated.timestamp,
        children: [],
      },
    };
  }

  async deleteCustomFolder(
    input: ProjectCustomFolderDeleteInput,
    signal?: AbortSignal,
  ): Promise<{
    readonly deleted: true;
    readonly folderId: string;
    readonly name: string;
    readonly deletedPageCount: number;
  }> {
    const hindsight = this.#requireHindsight();
    const folderId = input.folderId.trim();
    if (!folderId) {
      throw new SidecarError("invalid_request", '"folderId" is required.', 400);
    }

    const previewConfig = readConfigObject(this.#configPath);
    const bankId = this.#resolveBankId(input, previewConfig);
    if (!bankId) {
      throw new SidecarError("invalid_request", '"bankId" is required.', 400);
    }

    const roots = await hindsight.getPageTree(bankId, signal);
    const filtered = filterCustomRawTree(roots);
    const found = findCustomNodeById(filtered, folderId, "folder");
    if (!found) {
      throw new SidecarError("hindsight_not_found", "文件夹不存在或不可删除。", 404);
    }

    const deletedPageIds = new Set<string>();
    const deletedFolderIds = new Set<string>();
    collectSubtreeNodeIds(found.node, deletedPageIds, deletedFolderIds);

    const deletedPageNames = new Set<string>();
    collectSubtreePageNames(found.node, deletedPageNames);
    const survivingNames = new Set<string>();
    collectSurvivingPageNames(filtered, folderId, survivingNames);

    const deletedFolderPaths = new Set<string>();
    collectSubtreeFolderPaths(found.node, found.folderPath, deletedFolderPaths);
    const survivingFolderPaths = new Set<string>();
    collectSurvivingFolderPaths(filtered, folderId, survivingFolderPaths);

    await hindsight.deletePageNode(bankId, folderId, signal);

    await this.#withConfigLock(() => {
      const rawConfig = readConfigObject(this.#configPath);
      if (!isRecord(rawConfig.banks) || !isRecord(rawConfig.banks[bankId])) {
        return;
      }
      const banks: Record<string, unknown> = { ...rawConfig.banks };
      const existingBankEntry = banks[bankId];
      if (!isRecord(existingBankEntry)) return;
      const bankEntry: Record<string, unknown> = { ...existingBankEntry };
      if (typeof bankEntry.toolGuideExtra !== "string") {
        return;
      }
      const existingGuide = bankEntry.toolGuideExtra;
      let nextGuide: string | undefined = existingGuide;
      for (const pageName of deletedPageNames) {
        if (survivingNames.has(pageName.trim().toLowerCase())) continue;
        nextGuide = updateToolGuideExtraRouting(nextGuide, {
          oldName: pageName,
          newName: pageName,
          scenario: "",
        });
      }
      for (const folderPath of deletedFolderPaths) {
        if (survivingFolderPaths.has(folderPath.trim().toLowerCase())) continue;
        nextGuide = updateFolderToolGuideExtraRouting(nextGuide, {
          oldPath: folderPath,
          newPath: folderPath,
          scenario: "",
        });
      }
      if (nextGuide !== existingGuide) {
        if (nextGuide !== undefined) {
          bankEntry.toolGuideExtra = nextGuide;
        } else {
          delete bankEntry.toolGuideExtra;
        }
        banks[bankId] = bankEntry;
        rawConfig.banks = banks;
        writeConfigObjectAtomic(this.#configPath, rawConfig);
      }
    });

    await this.#threadPinnedPagesStore?.removeDeletedNodes(bankId, {
      pageIds: [...deletedPageIds],
      folderIds: [...deletedFolderIds],
    });

    return {
      deleted: true,
      folderId,
      name: found.node.name,
      deletedPageCount: deletedPageNames.size,
    };
  }

  async searchCustomPages(input: {
    readonly bankId?: string | null;
    readonly workspaceRoot?: string | null;
    readonly q: string;
    readonly signal?: AbortSignal;
  }): Promise<ProjectCustomPageSearchResponse> {
    const hindsight = this.#requireHindsight();
    const query = input.q.trim();
    if (!query) {
      throw new SidecarError("invalid_request", '"q" is required.', 400);
    }
    if (query.length > PAGE_SEARCH_QUERY_MAX_LEN) {
      throw new SidecarError(
        "invalid_request",
        `测试查询长度不能超过 ${String(PAGE_SEARCH_QUERY_MAX_LEN)} 个字符。`,
        400,
      );
    }
    const rawConfig = readConfigObject(this.#configPath);
    const bankId = this.#resolveBankId(input, rawConfig, { allowUnbound: true });
    if (!bankId) {
      return { bankId: null, query, hits: [] };
    }
    const [rawHits, roots] = await Promise.all([
      hindsight.searchPages(bankId, query, 10, input.signal),
      hindsight.getPageTree(bankId, input.signal),
    ]);
    const filtered = filterCustomRawTree(roots);
    const allowedMap = collectAllowedCustomPagesMap(filtered);

    const hits: ProjectCustomPageSearchHit[] = [];
    for (const hit of rawHits) {
      const meta = allowedMap.get(hit.id);
      if (!meta) continue;
      hits.push({
        pageId: meta.id,
        name: meta.name,
        folderPath: meta.folderPath,
        score: hit.score,
        rank: hits.length + 1,
        snippet: hit.snippet,
        updatedAt: hit.updatedAt,
      });
    }
    return { bankId, query, hits };
  }

  async previewCustomPage(
    input: ProjectCustomPagePreviewInput,
    signal?: AbortSignal,
  ): Promise<ProjectCustomPagePreviewResponse> {
    const hindsight = this.#requireHindsight();
    const rawConfig = readConfigObject(this.#configPath);
    const bankId = this.#resolveBankId(input, rawConfig);
    if (!bankId) {
      throw new SidecarError("invalid_request", '"bankId" is required.', 400);
    }
    const scopeSuffix = resolveConfiguredPageScope(rawConfig, bankId);
    const pageId = input.pageId?.trim() || null;

    if (input.dryRunOnly === true) {
      let resolvedMentalModelId = input.mentalModelId?.trim() || null;
      let pageBody = "";
      let resolvedMaxTokens =
        input.maxTokens !== undefined ? validatePageMaxTokens(input.maxTokens) : null;

      if (pageId) {
        const [page, roots] = await Promise.all([
          hindsight.getPage(bankId, pageId, signal).catch(() => null),
          hindsight.getPageTree(bankId, signal).catch(() => []),
        ]);
        pageBody = page?.body ?? "";
        const foundNode = findCustomNodeById(filterCustomRawTree(roots), pageId, "page");
        if (!resolvedMentalModelId) {
          resolvedMentalModelId = foundNode?.node.mentalModelId ?? null;
        }
      }
      if (!resolvedMentalModelId) {
        throw new SidecarError(
          "hindsight_not_found",
          "自定义知识页不存在或缺少底层心智模型。",
          404,
        );
      }
      if (resolvedMaxTokens === null) {
        const existingModel = await hindsight
          .getMentalModel(bankId, resolvedMentalModelId, signal)
          .catch(() => null);
        resolvedMaxTokens =
          existingModel?.documentBudget ?? existingModel?.maxTokens ?? DEFAULT_PAGE_MAX_TOKENS;
      }

      const dryRun = await hindsight.dryRunRefreshMentalModel(
        bankId,
        resolvedMentalModelId,
        signal,
      );
      const currentContent = dryRun.currentContent || pageBody;
      const candidateContent = dryRun.previewContent || dryRun.candidateContent;
      const diff = dryRun.diff || computeUnifiedDiff(currentContent, candidateContent);
      const documentTokens =
        dryRun.documentTokens ??
        (candidateContent.trim().length > 0 ? estimateTokensFromText(candidateContent) : 0);
      const capacityRatio = resolvedMaxTokens > 0 ? documentTokens / resolvedMaxTokens : null;
      return {
        mode: "edit-diff",
        bankId,
        currentContent,
        candidateContent,
        diff,
        basedOnCount: dryRun.basedOnCount,
        documentTokens,
        maxTokens: resolvedMaxTokens,
        capacityRatio,
        capacityLevel: capacityLevelFromRatio(capacityRatio),
        warnings: dryRun.warnings,
      };
    }

    const sourceQuery = validateSourceQuery(input.sourceQuery ?? "");
    const name = (input.name ?? "").trim();
    const tags = normalizePageTags(input.tags);
    const maxTokens = validatePageMaxTokens(input.maxTokens);
    const validatedPreviewTrigger =
      input.trigger !== undefined && input.trigger !== null
        ? buildValidatedTrigger(input.trigger, { kind: "update" }).normalized
        : null;

    if (pageId) {
      const [page, roots] = await Promise.all([
        hindsight.getPage(bankId, pageId, signal),
        hindsight.getPageTree(bankId, signal),
      ]);
      const filtered = filterCustomRawTree(roots);
      const foundNode = findCustomNodeById(filtered, pageId, "page");
      const resolvedMentalModelId =
        input.mentalModelId?.trim() || foundNode?.node.mentalModelId || null;

      const existingModel = resolvedMentalModelId
        ? await hindsight.getMentalModel(bankId, resolvedMentalModelId, signal).catch(() => null)
        : null;

      const bankEntry = readBankEntry(rawConfig, bankId);
      const cfgPage =
        foundNode && foundNode.node.parentId === null
          ? findCustomPageConfigEntry(bankEntry, foundNode.node.name)
          : null;
      const existingCleanQuery =
        (cfgPage && typeof cfgPage.value.source_query === "string"
          ? cfgPage.value.source_query.trim()
          : "") ||
        stripPageScopeSuffix(
          existingModel?.sourceQuery ?? foundNode?.node.description ?? page?.description ?? null,
          scopeSuffix,
        );

      const savedTags = normalizePageTags(existingModel?.tags ?? foundNode?.node.tags);
      const savedMaxTokens = existingModel?.maxTokens ?? DEFAULT_PAGE_MAX_TOKENS;
      const savedTrigger = existingModel?.trigger ?? foundNode?.node.trigger ?? null;

      const sourceQueryUnchanged =
        existingCleanQuery.length > 0 && sourceQuery.trim() === existingCleanQuery.trim();
      const tagsUnchanged = input.tags === undefined || sameStringSet(tags, savedTags);
      const maxTokensUnchanged = input.maxTokens === undefined || maxTokens === savedMaxTokens;

      let triggerReadUnchanged = true;
      if (validatedPreviewTrigger) {
        if (validatedPreviewTrigger.tagsMatch !== undefined) {
          const nextTagsMatch = validatedPreviewTrigger.tagsMatch ?? "all";
          const savedTagsMatch = savedTrigger?.tagsMatch ?? "all";
          if (nextTagsMatch !== savedTagsMatch) triggerReadUnchanged = false;
        }
        if (validatedPreviewTrigger.factTypes !== undefined) {
          const nextFacts = validatedPreviewTrigger.factTypes ?? [...HINDSIGHT_FACT_TYPES];
          const savedFacts =
            savedTrigger?.factTypes && savedTrigger.factTypes.length > 0
              ? savedTrigger.factTypes
              : [...HINDSIGHT_FACT_TYPES];
          if (!sameStringSet(nextFacts, savedFacts)) triggerReadUnchanged = false;
        }
        if (validatedPreviewTrigger.excludeMentalModels !== undefined) {
          if (
            Boolean(validatedPreviewTrigger.excludeMentalModels) !==
            Boolean(savedTrigger?.excludeMentalModels)
          ) {
            triggerReadUnchanged = false;
          }
        }
        if (validatedPreviewTrigger.excludeMentalModelIds !== undefined) {
          const nextIds = validatedPreviewTrigger.excludeMentalModelIds ?? [];
          const savedIds = savedTrigger?.excludeMentalModelIds ?? [];
          if (!sameStringSet(nextIds, savedIds)) triggerReadUnchanged = false;
        }
        if (validatedPreviewTrigger.budget !== undefined) {
          const nextBudget = validatedPreviewTrigger.budget ?? "mid";
          const savedBudget = savedTrigger?.budget ?? "mid";
          if (nextBudget !== savedBudget) triggerReadUnchanged = false;
        }
        if (validatedPreviewTrigger.tagGroups !== undefined) {
          const nextGroups = validatedPreviewTrigger.tagGroups ?? null;
          const savedGroups =
            savedTrigger?.tagGroups && savedTrigger.tagGroups.length > 0
              ? savedTrigger.tagGroups
              : null;
          if (JSON.stringify(nextGroups) !== JSON.stringify(savedGroups)) {
            triggerReadUnchanged = false;
          }
        }
        if (validatedPreviewTrigger.reflectSearchObservationsMaxTokens !== undefined) {
          if (
            (validatedPreviewTrigger.reflectSearchObservationsMaxTokens ?? null) !==
            (savedTrigger?.reflectSearchObservationsMaxTokens ?? null)
          ) {
            triggerReadUnchanged = false;
          }
        }
        if (validatedPreviewTrigger.reflectSearchObservationsIncludeEntities !== undefined) {
          if (
            (validatedPreviewTrigger.reflectSearchObservationsIncludeEntities ?? null) !==
            (savedTrigger?.reflectSearchObservationsIncludeEntities ?? null)
          ) {
            triggerReadUnchanged = false;
          }
        }
        if (validatedPreviewTrigger.responseSchema !== undefined) {
          if (
            JSON.stringify(validatedPreviewTrigger.responseSchema ?? null) !==
            JSON.stringify(savedTrigger?.responseSchema ?? null)
          ) {
            triggerReadUnchanged = false;
          }
        }
      }

      if (
        sourceQueryUnchanged &&
        tagsUnchanged &&
        maxTokensUnchanged &&
        triggerReadUnchanged &&
        resolvedMentalModelId
      ) {
        const dryRun = await hindsight.dryRunRefreshMentalModel(
          bankId,
          resolvedMentalModelId,
          signal,
        );
        const currentContent = dryRun.currentContent || (page?.body ?? "");
        const candidateContent = dryRun.previewContent || dryRun.candidateContent;
        const diff = dryRun.diff || computeUnifiedDiff(currentContent, candidateContent);
        const documentTokens =
          dryRun.documentTokens ??
          (candidateContent.trim().length > 0 ? estimateTokensFromText(candidateContent) : 0);
        const capacityRatio = maxTokens > 0 ? documentTokens / maxTokens : null;
        return {
          mode: "edit-diff",
          bankId,
          currentContent,
          candidateContent,
          diff,
          basedOnCount: dryRun.basedOnCount,
          documentTokens,
          maxTokens,
          capacityRatio,
          capacityLevel: capacityLevelFromRatio(capacityRatio),
          warnings: dryRun.warnings,
        };
      }

      const effectiveFactTypes =
        validatedPreviewTrigger?.factTypes && validatedPreviewTrigger.factTypes.length > 0
          ? validatedPreviewTrigger.factTypes
          : savedTrigger?.factTypes && savedTrigger.factTypes.length > 0
            ? savedTrigger.factTypes
            : [...HINDSIGHT_FACT_TYPES];
      const effectiveTagsMatch =
        validatedPreviewTrigger?.tagsMatch ?? savedTrigger?.tagsMatch ?? "all";
      const effectiveExcludeAll =
        validatedPreviewTrigger?.excludeMentalModels !== undefined
          ? Boolean(validatedPreviewTrigger.excludeMentalModels)
          : savedTrigger?.excludeMentalModels !== undefined &&
              savedTrigger.excludeMentalModels !== null
            ? savedTrigger.excludeMentalModels
            : true;
      const effectiveExcludeIds =
        validatedPreviewTrigger?.excludeMentalModelIds !== undefined
          ? (validatedPreviewTrigger.excludeMentalModelIds ?? [])
          : (savedTrigger?.excludeMentalModelIds ?? []);
      const effectiveBudget = validatedPreviewTrigger?.budget ?? savedTrigger?.budget ?? "mid";
      const effectiveTagGroups =
        validatedPreviewTrigger?.tagGroups !== undefined
          ? (validatedPreviewTrigger.tagGroups ?? [])
          : (savedTrigger?.tagGroups ?? []);
      const effectiveObsMaxTokens =
        validatedPreviewTrigger?.reflectSearchObservationsMaxTokens !== undefined
          ? validatedPreviewTrigger.reflectSearchObservationsMaxTokens
          : (savedTrigger?.reflectSearchObservationsMaxTokens ?? null);
      const effectiveObsIncludeEntities =
        validatedPreviewTrigger?.reflectSearchObservationsIncludeEntities !== undefined
          ? validatedPreviewTrigger.reflectSearchObservationsIncludeEntities
          : (savedTrigger?.reflectSearchObservationsIncludeEntities ?? null);
      const effectiveResponseSchema =
        validatedPreviewTrigger?.responseSchema !== undefined
          ? validatedPreviewTrigger.responseSchema
          : (savedTrigger?.responseSchema ?? null);

      const currentContent = page?.body ?? "";
      const reflected = await hindsight.reflect(
        {
          bankId,
          query: `${sourceQuery}${scopeSuffix}`,
          budget: effectiveBudget,
          factTypes: effectiveFactTypes,
          maxTokens,
          ...(effectiveTagGroups.length > 0
            ? { tagGroups: effectiveTagGroups }
            : tags.length > 0
              ? { tags, tagsMatch: effectiveTagsMatch }
              : {}),
          excludeMentalModels: effectiveExcludeAll,
          ...(!effectiveExcludeAll && effectiveExcludeIds.length > 0
            ? { excludeMentalModelIds: effectiveExcludeIds }
            : {}),
          ...(effectiveObsMaxTokens !== null
            ? { reflectSearchObservationsMaxTokens: effectiveObsMaxTokens }
            : {}),
          ...(effectiveObsIncludeEntities !== null
            ? { reflectSearchObservationsIncludeEntities: effectiveObsIncludeEntities }
            : {}),
          ...(effectiveResponseSchema !== null ? { responseSchema: effectiveResponseSchema } : {}),
          includeFacts: true,
          includeToolCalls: false,
        },
        signal,
      );
      const candidateContent = reflected.text;
      const diff = computeUnifiedDiff(currentContent, candidateContent);
      const basedOnCount = reflected.basedOn.memories.length;
      const documentTokens =
        candidateContent.trim().length > 0 ? estimateTokensFromText(candidateContent) : 0;
      const capacityRatio = maxTokens > 0 ? documentTokens / maxTokens : null;
      const capacityLevel = capacityLevelFromRatio(capacityRatio);
      const warnings: string[] = [];
      if (basedOnCount <= 2) {
        warnings.push(`支撑记忆仅 ${String(basedOnCount)} 条，生成内容可能偏薄`);
      }
      if (capacityLevel !== "normal") {
        warnings.push("候选正文接近容量上限");
      }
      return {
        mode: "edit-diff",
        bankId,
        currentContent,
        candidateContent,
        diff,
        basedOnCount,
        documentTokens,
        maxTokens,
        capacityRatio,
        capacityLevel,
        warnings,
      };
    }

    // Create mode: run read-only reflect & overlap search concurrently.
    const overlapQuery = [name, sourceQuery]
      .filter((part) => part.length > 0)
      .join(" ")
      .slice(0, 300);

    const createFactTypes =
      validatedPreviewTrigger?.factTypes && validatedPreviewTrigger.factTypes.length > 0
        ? validatedPreviewTrigger.factTypes
        : [...HINDSIGHT_FACT_TYPES];
    const createTagsMatch = validatedPreviewTrigger?.tagsMatch ?? "all";
    const createExcludeAll =
      validatedPreviewTrigger?.excludeMentalModels !== undefined
        ? Boolean(validatedPreviewTrigger.excludeMentalModels)
        : true;
    const createExcludeIds = validatedPreviewTrigger?.excludeMentalModelIds ?? [];
    const createBudget = validatedPreviewTrigger?.budget ?? "mid";
    const createTagGroups = validatedPreviewTrigger?.tagGroups ?? [];
    const createObsMaxTokens = validatedPreviewTrigger?.reflectSearchObservationsMaxTokens ?? null;
    const createObsIncludeEntities =
      validatedPreviewTrigger?.reflectSearchObservationsIncludeEntities ?? null;
    const createResponseSchema = validatedPreviewTrigger?.responseSchema ?? null;

    const [reflected, overlapBundle] = await Promise.all([
      hindsight.reflect(
        {
          bankId,
          query: `${sourceQuery}${scopeSuffix}`,
          budget: createBudget,
          factTypes: createFactTypes,
          maxTokens,
          ...(createTagGroups.length > 0
            ? { tagGroups: createTagGroups }
            : tags.length > 0
              ? { tags, tagsMatch: createTagsMatch }
              : {}),
          excludeMentalModels: createExcludeAll,
          ...(!createExcludeAll && createExcludeIds.length > 0
            ? { excludeMentalModelIds: createExcludeIds }
            : {}),
          ...(createObsMaxTokens !== null
            ? { reflectSearchObservationsMaxTokens: createObsMaxTokens }
            : {}),
          ...(createObsIncludeEntities !== null
            ? { reflectSearchObservationsIncludeEntities: createObsIncludeEntities }
            : {}),
          ...(createResponseSchema !== null ? { responseSchema: createResponseSchema } : {}),
          includeFacts: true,
          includeToolCalls: false,
        },
        signal,
      ),
      Promise.all([
        hindsight.searchPages(bankId, overlapQuery, 6, signal),
        hindsight.getPageTree(bankId, signal),
      ]).catch(() => [[], []] as const),
    ]);

    const [rawHits, roots] = overlapBundle;
    const allowedMap = collectAllowedCustomPagesMap(filterCustomRawTree(roots));
    const overlappingPages: ProjectCustomPagePreviewOverlap[] = [];
    for (const hit of rawHits) {
      if (hit.score < OVERLAP_SCORE_THRESHOLD) continue;
      const meta = allowedMap.get(hit.id);
      if (!meta) continue;
      overlappingPages.push({
        pageId: meta.id,
        name: meta.name,
        folderPath: meta.folderPath,
        score: hit.score,
      });
      if (overlappingPages.length >= 3) break;
    }

    const candidateContent = reflected.text;
    const basedOnCount = reflected.basedOn.memories.length;
    const documentTokens =
      candidateContent.trim().length > 0 ? estimateTokensFromText(candidateContent) : 0;
    const capacityRatio = maxTokens > 0 ? documentTokens / maxTokens : null;
    const capacityLevel = capacityLevelFromRatio(capacityRatio);
    const warnings: string[] = [];
    if (basedOnCount <= 2) {
      warnings.push(`支撑记忆仅 ${String(basedOnCount)} 条，首版正文可能偏薄`);
    }
    if (overlappingPages.length > 0) {
      warnings.push(
        `与现有页「${overlappingPages.map((entry) => entry.name).join("」「")}」存在重叠`,
      );
    }
    if (capacityLevel !== "normal") {
      warnings.push("首版正文接近容量上限");
    }

    return {
      mode: "create-preview",
      bankId,
      candidateContent,
      basedOnCount,
      documentTokens,
      maxTokens,
      capacityRatio,
      capacityLevel,
      overlappingPages,
      warnings,
    };
  }

  async #loadIndexedPinnedTree(
    bankId: string,
    rawConfig: Record<string, unknown>,
    signal?: AbortSignal,
  ) {
    const hindsight = this.#requireHindsight();
    const roots = await hindsight.getPageTree(bankId, signal);
    const filtered = filterCustomRawTree(roots);
    const bankEntry = readBankEntry(rawConfig, bankId);
    const toolGuideExtra =
      bankEntry && typeof bankEntry.toolGuideExtra === "string" ? bankEntry.toolGuideExtra : null;
    const bankPinnedData = this.#threadPinnedPagesStore?.getBankData(bankId) ?? null;
    return indexFilteredTreeForPinned(filtered, toolGuideExtra, bankPinnedData);
  }

  #buildThreadPinnedPagesResponse(input: {
    readonly bankId: string;
    readonly threadId: string;
    readonly indexed: {
      readonly pagesById: ReadonlyMap<string, IndexedPinnedPage>;
      readonly foldersById: ReadonlyMap<string, IndexedPinnedFolder>;
    };
    readonly latestCompactionId?: string | null;
    readonly providerInstanceId?: string | null;
  }): ThreadPinnedPagesResponse {
    const store = this.#requirePinnedPagesStore();
    const threadState = store.getThreadState(input.threadId);
    const hasThreadRecord = threadState !== null && threadState.bankId === input.bankId;
    const effectiveRefs = hasThreadRecord
      ? threadState.items
      : store.getDefaultPinnedItems(input.bankId);
    const items = hydratePinnedItems(effectiveRefs, input.indexed);
    const currentSignature = computePinnedPagesSignature(items);
    const rawLastInjectedSignature = hasThreadRecord ? threadState.lastInjectedSignature : null;
    const lastInjectedCompactionId = hasThreadRecord ? threadState.lastInjectedCompactionId : null;
    const lastInjectedProviderInstanceId = hasThreadRecord
      ? threadState.lastInjectedProviderInstanceId
      : null;
    const lastInjectedMessageId = hasThreadRecord ? threadState.lastInjectedMessageId : null;
    const lastInjectedReason = hasThreadRecord ? threadState.lastInjectedReason : null;
    const lastInjectedAt = hasThreadRecord ? threadState.lastInjectedAt : null;
    const undelivered =
      rawLastInjectedSignature !== null &&
      wasInjectedMessageUndelivered(this.#t3StateDir, input.threadId, lastInjectedMessageId);
    const lastInjectedSignature = undelivered ? null : rawLastInjectedSignature;
    const trimmedCompactionId = input.latestCompactionId?.trim() || null;
    const trimmedProviderInstanceId = input.providerInstanceId?.trim() || null;
    const compactionChanged =
      trimmedCompactionId !== null &&
      trimmedCompactionId !== lastInjectedCompactionId &&
      currentSignature !== "";
    const providerChanged =
      trimmedProviderInstanceId !== null &&
      lastInjectedProviderInstanceId !== null &&
      trimmedProviderInstanceId !== lastInjectedProviderInstanceId &&
      currentSignature !== "";
    const pendingInjection =
      lastInjectedSignature === null
        ? currentSignature !== ""
        : currentSignature !== lastInjectedSignature || compactionChanged || providerChanged;

    return {
      bound: true,
      bankId: input.bankId,
      items,
      usingProjectDefaults: !hasThreadRecord,
      pendingInjection,
      lastInjectedAt: undelivered ? null : lastInjectedAt,
      ...(!undelivered && lastInjectedReason ? { lastInjectedReason } : {}),
    };
  }

  async getThreadPinnedPages(input: {
    readonly threadId: string;
    readonly bankId?: string | null;
    readonly workspaceRoot?: string | null;
    readonly latestCompactionId?: string | null;
    readonly providerInstanceId?: string | null;
    readonly signal?: AbortSignal;
  }): Promise<ThreadPinnedPagesResponse> {
    const threadId = validateThreadId(input.threadId);
    this.#requirePinnedPagesStore();
    const rawConfig = readConfigObject(this.#configPath);
    const bankId = this.#resolveBankId(input, rawConfig, {
      allowUnbound: true,
      strictMapOnly: true,
    });
    if (!bankId) {
      return {
        bound: false,
        bankId: null,
        items: [],
        usingProjectDefaults: false,
        pendingInjection: false,
        lastInjectedAt: null,
      };
    }
    const indexed = await this.#loadIndexedPinnedTree(bankId, rawConfig, input.signal);
    return this.#buildThreadPinnedPagesResponse({
      bankId,
      threadId,
      indexed,
      ...(input.latestCompactionId !== undefined
        ? { latestCompactionId: input.latestCompactionId }
        : {}),
      ...(input.providerInstanceId !== undefined
        ? { providerInstanceId: input.providerInstanceId }
        : {}),
    });
  }

  async setThreadPinnedPages(input: {
    readonly threadId: string;
    readonly bankId?: string | null;
    readonly workspaceRoot?: string | null;
    readonly items: unknown;
    readonly latestCompactionId?: string | null;
    readonly providerInstanceId?: string | null;
    readonly signal?: AbortSignal;
  }): Promise<ThreadPinnedPagesResponse> {
    const threadId = validateThreadId(input.threadId);
    const normalizedItems = normalizePinnedItemRefs(input.items, { strict: true });
    const store = this.#requirePinnedPagesStore();
    const rawConfig = readConfigObject(this.#configPath);
    const bankId = this.#resolveBankId(input, rawConfig, { strictMapOnly: true });
    if (!bankId) {
      throw new SidecarError("invalid_request", '"bankId" is required.', 400);
    }
    const indexed = await this.#loadIndexedPinnedTree(bankId, rawConfig, input.signal);
    const enrichedItems: ThreadPinnedKnowledgeItemRef[] = normalizedItems.map((ref) => {
      if (ref.kind === "page") {
        const live = indexed.pagesById.get(ref.id);
        if (!live) return ref;
        return {
          kind: "page",
          id: live.id,
          lastKnownName: live.name,
          ...(live.folderPath ? { lastKnownFolderPath: live.folderPath } : {}),
        };
      }
      const live = indexed.foldersById.get(ref.id);
      if (!live) return ref;
      return {
        kind: "folder",
        id: live.id,
        lastKnownName: live.name,
        ...(live.folderPath ? { lastKnownFolderPath: live.folderPath } : {}),
      };
    });
    await store.setThreadPinnedItems({
      threadId,
      bankId,
      items: enrichedItems,
    });
    return this.#buildThreadPinnedPagesResponse({
      bankId,
      threadId,
      indexed,
      ...(input.latestCompactionId !== undefined
        ? { latestCompactionId: input.latestCompactionId }
        : {}),
      ...(input.providerInstanceId !== undefined
        ? { providerInstanceId: input.providerInstanceId }
        : {}),
    });
  }

  async setProjectDefaultPinnedPages(input: {
    readonly bankId?: string | null;
    readonly workspaceRoot?: string | null;
    readonly items: unknown;
  }): Promise<{
    readonly bankId: string;
    readonly items: readonly ThreadPinnedKnowledgeItemRef[];
  }> {
    const store = this.#requirePinnedPagesStore();
    const normalizedItems = normalizePinnedItemRefs(input.items, { strict: true });
    const rawConfig = readConfigObject(this.#configPath);
    const bankId = this.#resolveBankId(input, rawConfig, { strictMapOnly: true });
    if (!bankId) {
      throw new SidecarError("invalid_request", '"bankId" is required.', 400);
    }
    const saved = await store.setDefaultPinnedItems(bankId, normalizedItems);
    return { bankId, items: saved };
  }

  async prepareThreadPinnedPagesSend(input: {
    readonly threadId: string;
    readonly bankId?: string | null;
    readonly workspaceRoot?: string | null;
    readonly latestCompactionId?: string | null;
    readonly providerInstanceId?: string | null;
    readonly freshSession?: boolean;
    readonly forceCompaction?: boolean;
    readonly isFirstTurn?: boolean;
    readonly excludePageIds?: readonly string[];
    readonly autoSearchQuery?: string | null;
    readonly autoSearchLimit?: number;
    readonly signal?: AbortSignal;
  }): Promise<ThreadPinnedPagesPrepareResponse> {
    const threadId = validateThreadId(input.threadId);
    const store = this.#requirePinnedPagesStore();
    const rawConfig = readConfigObject(this.#configPath);
    const bankId = this.#resolveBankId(input, rawConfig, {
      allowUnbound: true,
      strictMapOnly: true,
    });
    if (!bankId) {
      return { shouldInject: false };
    }
    const indexed = await this.#loadIndexedPinnedTree(bankId, rawConfig, input.signal);
    const threadState = store.getThreadState(threadId);
    const hasThreadRecord = threadState !== null && threadState.bankId === bankId;
    const effectiveRefs = hasThreadRecord ? threadState.items : store.getDefaultPinnedItems(bankId);
    const hydrated = hydratePinnedItems(effectiveRefs, indexed);
    const validItems = hydrated.filter((item) => item.exists);
    const currentSignature = computePinnedPagesSignature(validItems);

    const rawLastInjectedSignature = hasThreadRecord ? threadState.lastInjectedSignature : null;
    const lastInjectedCompactionId = hasThreadRecord ? threadState.lastInjectedCompactionId : null;
    const lastInjectedProviderInstanceId = hasThreadRecord
      ? threadState.lastInjectedProviderInstanceId
      : null;
    const lastInjectedMessageId = hasThreadRecord ? threadState.lastInjectedMessageId : null;
    const undelivered =
      rawLastInjectedSignature !== null &&
      wasInjectedMessageUndelivered(this.#t3StateDir, threadId, lastInjectedMessageId);
    const lastInjectedSignature = undelivered ? null : rawLastInjectedSignature;
    const latestCompactionId = input.latestCompactionId?.trim() || null;
    const providerInstanceId = input.providerInstanceId?.trim() || null;

    const excludeSet = new Set(
      (input.excludePageIds ?? []).map((id) => id.trim()).filter((id) => id.length > 0),
    );

    let pinnedReason: Exclude<ThreadPinnedPagesPrepareReason, "auto_search"> | null = null;
    let pinnedBlock: { readonly filename: string; readonly text: string } | null = null;
    let pinnedCount = 0;
    let pinnedCommitState: ThreadPinnedPagesPrepareResponse["commitState"];

    if (!(lastInjectedSignature === null && currentSignature === "")) {
      if (lastInjectedSignature === null && currentSignature !== "") {
        pinnedReason = "first_turn";
      } else if (input.freshSession === true && currentSignature !== "") {
        pinnedReason = "fresh_session";
      } else if (input.forceCompaction === true && currentSignature !== "") {
        pinnedReason = "compaction";
      } else if (
        latestCompactionId !== null &&
        latestCompactionId !== lastInjectedCompactionId &&
        currentSignature !== ""
      ) {
        pinnedReason = "compaction";
      } else if (
        providerInstanceId !== null &&
        lastInjectedProviderInstanceId !== null &&
        providerInstanceId !== lastInjectedProviderInstanceId &&
        currentSignature !== ""
      ) {
        pinnedReason = "provider_changed";
      } else if (currentSignature !== lastInjectedSignature) {
        if (currentSignature !== "") {
          pinnedReason = "changed";
        } else if (lastInjectedSignature !== "") {
          pinnedReason = "cleared";
        }
      }

      if (pinnedReason === "cleared") {
        pinnedBlock = buildClearedPinnedPagesGuideBlock();
        pinnedCount = 0;
        pinnedCommitState = {
          bankId,
          signature: "",
          compactionId: latestCompactionId,
          providerInstanceId,
          reason: pinnedReason,
        };
      } else if (pinnedReason !== null) {
        const renderItems =
          excludeSet.size > 0
            ? validItems.filter((item) => {
                if (item.kind !== "page") return true;
                if (excludeSet.has(item.id)) return false;
                const livePage = indexed.pagesById.get(item.id);
                if (livePage?.mentalModelId && excludeSet.has(livePage.mentalModelId)) {
                  return false;
                }
                return true;
              })
            : validItems;

        if (renderItems.length > 0) {
          pinnedBlock = formatPinnedPagesGuideBlock(renderItems);
          pinnedCount = renderItems.length;
          pinnedCommitState = {
            bankId,
            signature: currentSignature,
            compactionId: latestCompactionId,
            providerInstanceId,
            reason: pinnedReason,
          };
        } else {
          pinnedReason = null;
        }
      }
    }

    let autoBlock: { readonly filename: string; readonly text: string } | null = null;
    let autoMatchedCount = 0;
    let autoSearchSkippedReason: "first_turn_hook_active" | undefined;
    const rawAutoQuery = input.autoSearchQuery?.trim() ?? "";
    const skipFirstTurnAutoSearch =
      rawAutoQuery.length > 0 &&
      input.isFirstTurn === true &&
      isHindsightFirstTurnPagesAutoInjectActive(rawConfig, bankId);
    if (skipFirstTurnAutoSearch) {
      autoSearchSkippedReason = "first_turn_hook_active";
    } else if (rawAutoQuery.length > 0) {
      const bankEntry = readBankEntry(rawConfig, bankId);
      const configuredLimit =
        typeof bankEntry?.pageSearchLimit === "number" && Number.isFinite(bankEntry.pageSearchLimit)
          ? bankEntry.pageSearchLimit
          : typeof rawConfig.pageSearchLimit === "number" &&
              Number.isFinite(rawConfig.pageSearchLimit)
            ? rawConfig.pageSearchLimit
            : 10;
      const targetLimit = Math.max(
        1,
        Math.min(10, Math.round(input.autoSearchLimit ?? configuredLimit)),
      );
      const skipIds = new Set<string>(excludeSet);
      let pinnedPageCount = 0;
      for (const item of validItems) {
        if (item.kind !== "page") continue;
        pinnedPageCount += 1;
        skipIds.add(item.id);
        const livePage = indexed.pagesById.get(item.id);
        if (livePage?.mentalModelId) {
          skipIds.add(livePage.mentalModelId);
        }
      }
      const fetchLimit = Math.min(20, targetLimit + pinnedPageCount + excludeSet.size);
      try {
        const hindsight = this.#requireHindsight();
        const searchHits = await hindsight.searchPages(
          bankId,
          rawAutoQuery.slice(0, 500),
          fetchLimit,
          input.signal,
        );
        const matched = searchHits
          .filter((hit) => {
            if (skipIds.has(hit.id)) return false;
            if (hit.mentalModelId && skipIds.has(hit.mentalModelId)) return false;
            return true;
          })
          .slice(0, targetLimit);
        if (matched.length > 0) {
          autoMatchedCount = matched.length;
          autoBlock = formatAutoMatchedPagesBlock(matched);
        }
      } catch {
        // Degrade gracefully when live search fails so send is never blocked.
      }
    }

    if (pinnedBlock && pinnedReason && autoBlock) {
      return {
        shouldInject: true,
        reason: pinnedReason,
        pinnedCount,
        autoMatchedCount,
        block: {
          filename: pinnedBlock.filename,
          text: `${pinnedBlock.text}\n\n${autoBlock.text}`,
        },
        ...(pinnedCommitState ? { commitState: pinnedCommitState } : {}),
      };
    }

    if (pinnedBlock && pinnedReason) {
      return {
        shouldInject: true,
        reason: pinnedReason,
        pinnedCount,
        ...(autoSearchSkippedReason ? { autoSearchSkippedReason } : {}),
        block: pinnedBlock,
        ...(pinnedCommitState ? { commitState: pinnedCommitState } : {}),
      };
    }

    if (autoBlock) {
      return {
        shouldInject: true,
        reason: "auto_search",
        autoMatchedCount,
        block: autoBlock,
      };
    }

    return {
      shouldInject: false,
      ...(autoSearchSkippedReason ? { autoSearchSkippedReason } : {}),
    };
  }

  async markThreadPinnedPagesInjected(input: {
    readonly threadId: string;
    readonly bankId: string;
    readonly signature: string;
    readonly compactionId?: string | null;
    readonly providerInstanceId?: string | null;
    readonly messageId?: string | null;
    readonly reason?: ThreadPinnedPagesPrepareReason | null;
  }): Promise<{
    readonly ok: true;
    readonly threadId: string;
    readonly bankId: string;
    readonly lastInjectedSignature: string;
    readonly lastInjectedCompactionId: string | null;
    readonly lastInjectedProviderInstanceId: string | null;
    readonly lastInjectedMessageId: string | null;
    readonly lastInjectedReason: ThreadPinnedPagesPrepareReason | null;
    readonly lastInjectedAt: string;
  }> {
    const threadId = validateThreadId(input.threadId);
    const bankId = validateBankId(input.bankId);
    const store = this.#requirePinnedPagesStore();
    const state = await store.markThreadInjected({
      threadId,
      bankId,
      signature: input.signature,
      compactionId: input.compactionId ?? null,
      ...(input.providerInstanceId !== undefined
        ? { providerInstanceId: input.providerInstanceId }
        : {}),
      ...(input.messageId !== undefined ? { messageId: input.messageId } : {}),
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
    });
    return {
      ok: true,
      threadId,
      bankId,
      lastInjectedSignature: state.lastInjectedSignature ?? "",
      lastInjectedCompactionId: state.lastInjectedCompactionId,
      lastInjectedProviderInstanceId: state.lastInjectedProviderInstanceId,
      lastInjectedMessageId: state.lastInjectedMessageId,
      lastInjectedReason: state.lastInjectedReason,
      lastInjectedAt: state.lastInjectedAt ?? state.updatedAt,
    };
  }
}
