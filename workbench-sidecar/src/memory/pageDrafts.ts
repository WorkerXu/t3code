import { randomBytes } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import { SidecarError } from "../errors.ts";
import { isRecord } from "../util.ts";
import { parseTagGroupsLenient } from "./tagGroups.ts";
import type {
  ProjectCustomPageCapacityLevel,
  ProjectCustomPagePreviewOverlap,
  ProjectCustomPagePreviewResponse,
  ProjectCustomTreeNode,
  ProjectMemoryService,
} from "./projectMemory.ts";
import {
  HINDSIGHT_BUDGETS,
  HINDSIGHT_FACT_TYPES,
  HINDSIGHT_PAGE_TRIGGER_MODES,
  HINDSIGHT_TAGS_MATCHES,
  type HindsightBudget,
  type HindsightFactType,
  type HindsightPageTrigger,
  type HindsightPageTriggerMode,
  type HindsightTagsMatch,
} from "./types.ts";

const DRAFT_DIR_NAME = "hindsight-page-drafts";
const DRAFT_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{3,79}$/u;
const MAX_DRAFT_FILE_BYTES = 1024 * 1024;
const DEFAULT_DRAFT_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const LAZY_SWEEP_INTERVAL_MS = 5 * 60 * 1000;
const PAGE_MIN_TOKENS = 256;
const PAGE_MAX_TOKENS = 8192;
const DEFAULT_PAGE_MAX_TOKENS = 4096;

export interface HindsightPageDraft {
  readonly id: string;
  readonly mode: "create" | "edit";
  readonly bankId: string | null;
  readonly workspaceRoot: string | null;
  readonly pageId: string | null;
  readonly mentalModelId: string | null;
  readonly name: string;
  readonly parentId: string | null;
  readonly newFolderName: string | null;
  readonly sourceQuery: string;
  readonly consultScenario: string;
  readonly globalConsult: boolean | null;
  readonly tags: readonly string[];
  readonly maxTokens: number | null;
  readonly trigger: HindsightPageTrigger | null;
  readonly preview: ProjectCustomPagePreviewResponse | null;
  readonly createdAt: string | null;
  readonly appliedAt: string | null;
  readonly appliedPageId: string | null;
  readonly summary: string | null;
}

export interface HindsightPageDraftWriteInput {
  readonly id: string;
  readonly mode?: "create" | "edit";
  readonly bankId?: string | null;
  readonly workspaceRoot?: string | null;
  readonly pageId?: string | null;
  readonly mentalModelId?: string | null;
  readonly name?: string;
  readonly parentId?: string | null;
  readonly newFolderName?: string | null;
  readonly sourceQuery?: string;
  readonly consultScenario?: string;
  readonly globalConsult?: boolean | null;
  readonly tags?: readonly string[];
  readonly maxTokens?: number | null;
  readonly trigger?: Readonly<Record<string, unknown>> | null;
  readonly preview?: Readonly<Record<string, unknown>> | null;
  readonly createdAt?: string | null;
  readonly appliedAt?: string | null;
  readonly appliedPageId?: string | null;
  readonly summary?: string | null;
}

export interface HindsightPageDraftFolderOption {
  readonly id: string;
  readonly label: string;
}

export interface HindsightPageDraftCurrentPage {
  readonly id: string;
  readonly mentalModelId: string | null;
  readonly name: string;
  readonly parentId: string | null;
  readonly folderPath: string;
  readonly sourceQuery: string;
  readonly consultScenario: string;
  readonly globalConsult?: boolean;
  readonly tags: readonly string[];
  readonly maxTokens: number | null;
  readonly trigger: HindsightPageTrigger | null;
  readonly lastRefreshedAt: string | null;
}

export interface ProjectPageDraftPayload {
  readonly draft: HindsightPageDraft;
  readonly bankId: string | null;
  readonly workspaceRoot: string | null;
  readonly folderOptions: readonly HindsightPageDraftFolderOption[];
  readonly currentPage: HindsightPageDraftCurrentPage | null;
  readonly currentPageWarning?: string;
}

export interface HindsightPageDraftStoreOptions {
  readonly dataDir: string;
  readonly ttlMs?: number;
  readonly now?: () => number;
}

function validateDraftId(raw: string): string {
  const trimmed = raw.trim();
  if (!DRAFT_ID_RE.test(trimmed)) {
    throw new SidecarError("invalid_request", "草稿 ID 格式无效。", 400);
  }
  return trimmed;
}

function readOptionalTrimmedString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function readStringOrEmpty(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function readTags(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") continue;
    const trimmed = entry.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function readWarnings(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function readOptionalMaxTokens(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const rounded = Math.round(value);
  if (rounded < PAGE_MIN_TOKENS || rounded > PAGE_MAX_TOKENS) return null;
  return rounded;
}

function readOptionalNonNegativeInt(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return Math.floor(value);
}

function readOptionalNonNegativeNumber(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return value;
}

function readTriggerField(
  raw: Record<string, unknown>,
  camelKey: string,
  snakeKey?: string,
): { readonly present: boolean; readonly value: unknown } {
  if (camelKey in raw && raw[camelKey] !== undefined) {
    return { present: true, value: raw[camelKey] };
  }
  if (snakeKey && snakeKey in raw && raw[snakeKey] !== undefined) {
    return { present: true, value: raw[snakeKey] };
  }
  return { present: false, value: undefined };
}

function parseDraftTrigger(raw: unknown): HindsightPageTrigger | null {
  if (!isRecord(raw)) return null;
  const out: Record<string, unknown> = {};

  const mode = readTriggerField(raw, "mode");
  if (mode.present) {
    if (mode.value === null) {
      out.mode = null;
    } else if (
      typeof mode.value === "string" &&
      (HINDSIGHT_PAGE_TRIGGER_MODES as readonly string[]).includes(mode.value)
    ) {
      out.mode = mode.value as HindsightPageTriggerMode;
    }
  }

  for (const [camelKey, snakeKey] of [
    ["refreshAfterConsolidation", "refresh_after_consolidation"],
    ["excludeMentalModels", "exclude_mental_models"],
    ["includeChunks", "include_chunks"],
    ["reflectSearchObservationsIncludeEntities", "reflect_search_observations_include_entities"],
    ["keepTrace", "keep_trace"],
  ] as const) {
    const field = readTriggerField(raw, camelKey, snakeKey);
    if (field.present && (field.value === null || typeof field.value === "boolean")) {
      out[camelKey] = field.value;
    }
  }

  for (const [camelKey, snakeKey] of [
    ["refreshCron", "refresh_cron"],
    ["fullRefreshCron", "full_refresh_cron"],
  ] as const) {
    const field = readTriggerField(raw, camelKey, snakeKey);
    if (field.present) {
      if (field.value === null) {
        out[camelKey] = null;
      } else if (typeof field.value === "string") {
        const trimmed = field.value.trim();
        out[camelKey] = trimmed.length > 0 ? trimmed : null;
      }
    }
  }

  for (const [camelKey, snakeKey, minVal] of [
    ["minRefreshIntervalSeconds", "min_refresh_interval_seconds", 0],
    ["recallMaxTokens", "recall_max_tokens", 1],
    ["recallChunksMaxTokens", "recall_chunks_max_tokens", 1],
    ["reflectSearchObservationsMaxTokens", "reflect_search_observations_max_tokens", 1],
  ] as const) {
    const field = readTriggerField(raw, camelKey, snakeKey);
    if (field.present) {
      if (field.value === null) {
        out[camelKey] = null;
      } else if (typeof field.value === "number" && Number.isFinite(field.value)) {
        const rounded = Math.round(field.value);
        if (rounded >= minVal) {
          out[camelKey] = rounded;
        }
      }
    }
  }

  const factTypes = readTriggerField(raw, "factTypes", "fact_types");
  if (factTypes.present) {
    if (factTypes.value === null) {
      out.factTypes = null;
    } else if (Array.isArray(factTypes.value)) {
      const seen = new Set<HindsightFactType>();
      const valid: HindsightFactType[] = [];
      for (const entry of factTypes.value) {
        if (
          typeof entry === "string" &&
          (HINDSIGHT_FACT_TYPES as readonly string[]).includes(entry)
        ) {
          const ft = entry as HindsightFactType;
          if (!seen.has(ft)) {
            seen.add(ft);
            valid.push(ft);
          }
        }
      }
      if (valid.length > 0) {
        out.factTypes = valid;
      }
    }
  }

  const excludeIds = readTriggerField(raw, "excludeMentalModelIds", "exclude_mental_model_ids");
  if (excludeIds.present) {
    if (excludeIds.value === null) {
      out.excludeMentalModelIds = null;
    } else if (Array.isArray(excludeIds.value)) {
      out.excludeMentalModelIds = readTags(excludeIds.value);
    }
  }

  const tagsMatch = readTriggerField(raw, "tagsMatch", "tags_match");
  if (tagsMatch.present) {
    if (tagsMatch.value === null) {
      out.tagsMatch = null;
    } else if (
      typeof tagsMatch.value === "string" &&
      (HINDSIGHT_TAGS_MATCHES as readonly string[]).includes(tagsMatch.value)
    ) {
      out.tagsMatch = tagsMatch.value as HindsightTagsMatch;
    }
  }

  const budget = readTriggerField(raw, "budget");
  if (budget.present) {
    if (budget.value === null) {
      out.budget = null;
    } else if (
      typeof budget.value === "string" &&
      (HINDSIGHT_BUDGETS as readonly string[]).includes(budget.value)
    ) {
      out.budget = budget.value as HindsightBudget;
    }
  }

  const tagGroups = readTriggerField(raw, "tagGroups", "tag_groups");
  if (tagGroups.present) {
    if (tagGroups.value === null) {
      out.tagGroups = null;
    } else if (Array.isArray(tagGroups.value)) {
      if (tagGroups.value.length === 0) {
        out.tagGroups = null;
      } else {
        const parsed = parseTagGroupsLenient(tagGroups.value);
        if (parsed !== null) {
          out.tagGroups = parsed;
        }
      }
    }
  }

  const responseSchema = readTriggerField(raw, "responseSchema", "response_schema");
  if (responseSchema.present) {
    if (responseSchema.value === null) {
      out.responseSchema = null;
    } else if (isRecord(responseSchema.value)) {
      out.responseSchema = responseSchema.value;
    }
  }

  return Object.keys(out).length > 0 ? (out as HindsightPageTrigger) : null;
}

function capacityLevelFromRatio(ratio: number | null): ProjectCustomPageCapacityLevel {
  if (ratio === null || ratio < 0.8) return "normal";
  if (ratio < 0.95) return "warning";
  return "critical";
}

function readCapacityLevel(value: unknown, ratio: number | null): ProjectCustomPageCapacityLevel {
  if (value === "normal" || value === "warning" || value === "critical") return value;
  return capacityLevelFromRatio(ratio);
}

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

function parseOverlappingPages(value: unknown): ProjectCustomPagePreviewOverlap[] {
  if (!Array.isArray(value)) return [];
  const out: ProjectCustomPagePreviewOverlap[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    const pageId = readOptionalTrimmedString(item.pageId);
    const name = readOptionalTrimmedString(item.name);
    if (!pageId || !name) continue;
    const folderPath = typeof item.folderPath === "string" ? item.folderPath.trim() : "";
    const score = typeof item.score === "number" && Number.isFinite(item.score) ? item.score : 0;
    out.push({ pageId, name, folderPath, score });
  }
  return out;
}

function parsePreview(
  raw: unknown,
  fallbackBankId: string | null,
  fallbackMaxTokens: number | null,
): ProjectCustomPagePreviewResponse | null {
  if (!isRecord(raw)) return null;
  const mode = raw.mode;
  if (mode !== "edit-diff" && mode !== "create-preview") return null;

  const bankId = readOptionalTrimmedString(raw.bankId) ?? fallbackBankId ?? "";
  const maxTokens =
    readOptionalMaxTokens(raw.maxTokens) ?? fallbackMaxTokens ?? DEFAULT_PAGE_MAX_TOKENS;
  const documentTokens = readOptionalNonNegativeInt(raw.documentTokens);
  const rawCapacityRatio = readOptionalNonNegativeNumber(raw.capacityRatio);
  const capacityRatio =
    rawCapacityRatio !== null
      ? rawCapacityRatio
      : documentTokens !== null && maxTokens > 0
        ? documentTokens / maxTokens
        : null;
  const capacityLevel = readCapacityLevel(raw.capacityLevel, capacityRatio);
  const warnings = readWarnings(raw.warnings);

  if (mode === "edit-diff") {
    const currentContent = typeof raw.currentContent === "string" ? raw.currentContent : "";
    const candidateContent = typeof raw.candidateContent === "string" ? raw.candidateContent : "";
    const rawDiff = typeof raw.diff === "string" ? raw.diff : "";
    const diff =
      rawDiff.trim().length > 0
        ? rawDiff
        : currentContent.length > 0 || candidateContent.length > 0
          ? computeUnifiedDiff(currentContent, candidateContent)
          : "";
    const basedOnCount = readOptionalNonNegativeInt(raw.basedOnCount);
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

  const candidateContent = typeof raw.candidateContent === "string" ? raw.candidateContent : "";
  const basedOnCount = readOptionalNonNegativeInt(raw.basedOnCount) ?? 0;
  const overlappingPages = parseOverlappingPages(raw.overlappingPages);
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

function parseDraftObject(raw: unknown, fileDraftId: string): HindsightPageDraft {
  if (!isRecord(raw)) {
    throw new SidecarError("invalid_draft", "草稿 JSON 必须是对象。", 400);
  }
  const rawId = readOptionalTrimmedString(raw.id);
  if (rawId !== null && !DRAFT_ID_RE.test(rawId)) {
    throw new SidecarError("invalid_draft", "草稿 JSON 内的 id 格式无效。", 400);
  }
  const id = fileDraftId;
  const pageId = readOptionalTrimmedString(raw.pageId);
  let mode: "create" | "edit";
  if (raw.mode === "create" || raw.mode === "edit") {
    mode = raw.mode;
  } else if (raw.mode === undefined || raw.mode === null || raw.mode === "") {
    mode = pageId ? "edit" : "create";
  } else {
    throw new SidecarError("invalid_draft", '草稿 "mode" 必须是 "create" 或 "edit"。', 400);
  }

  const bankId = readOptionalTrimmedString(raw.bankId);
  const workspaceRoot = readOptionalTrimmedString(raw.workspaceRoot);
  const mentalModelId = readOptionalTrimmedString(raw.mentalModelId);
  const name = readStringOrEmpty(raw.name);
  const parentId = readOptionalTrimmedString(raw.parentId);
  const newFolderName = readOptionalTrimmedString(raw.newFolderName);
  const sourceQuery = readStringOrEmpty(raw.sourceQuery);
  const consultScenario = readStringOrEmpty(raw.consultScenario);
  const globalConsultField = readTriggerField(raw, "globalConsult", "global_consult");
  const globalConsult =
    globalConsultField.present && typeof globalConsultField.value === "boolean"
      ? globalConsultField.value
      : null;
  const tags = readTags(raw.tags);
  const maxTokens = readOptionalMaxTokens(raw.maxTokens);
  const trigger = parseDraftTrigger(raw.trigger);
  const preview = parsePreview(raw.preview, bankId, maxTokens);
  const createdAt = readOptionalTrimmedString(raw.createdAt);
  const appliedAt = readOptionalTrimmedString(raw.appliedAt);
  const appliedPageId = readOptionalTrimmedString(raw.appliedPageId);
  const summary = readOptionalTrimmedString(raw.summary);

  return {
    id,
    mode,
    bankId,
    workspaceRoot,
    pageId,
    mentalModelId,
    name,
    parentId,
    newFolderName,
    sourceQuery,
    consultScenario,
    globalConsult,
    tags,
    maxTokens,
    trigger,
    preview,
    createdAt,
    appliedAt,
    appliedPageId,
    summary,
  };
}

function writeJsonAtomic(filePath: string, payload: unknown): void {
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${String(process.pid)}.${randomBytes(6).toString("hex")}.tmp`;
  const text = `${JSON.stringify(payload, null, 2)}\n`;
  writeFileSync(tmpPath, text, { encoding: "utf8", mode: 0o600 });
  chmodSync(tmpPath, 0o600);
  renameSync(tmpPath, filePath);
  chmodSync(filePath, 0o600);
}

export class HindsightPageDraftStore {
  readonly #draftDir: string;
  readonly #ttlMs: number;
  readonly #now: () => number;
  #lastSweepAt = 0;

  constructor(options: HindsightPageDraftStoreOptions) {
    this.#draftDir = path.resolve(options.dataDir, DRAFT_DIR_NAME);
    this.#ttlMs = options.ttlMs ?? DEFAULT_DRAFT_TTL_MS;
    this.#now = options.now ?? Date.now;
  }

  get draftDir(): string {
    return this.#draftDir;
  }

  #resolveDraftPath(draftId: string): string {
    const validId = validateDraftId(draftId);
    const resolved = path.resolve(this.#draftDir, `${validId}.json`);
    if (path.dirname(resolved) !== this.#draftDir) {
      throw new SidecarError("invalid_request", "草稿 ID 格式无效。", 400);
    }
    return resolved;
  }

  #maybeLazySweep(): void {
    const now = this.#now();
    if (now - this.#lastSweepAt < LAZY_SWEEP_INTERVAL_MS) return;
    this.#lastSweepAt = now;
    try {
      this.pruneExpired();
    } catch {
      // Best-effort lazy cleanup must not break draft reads.
    }
  }

  pruneExpired(): number {
    const cutoff = this.#now() - this.#ttlMs;
    let entries: string[];
    try {
      entries = readdirSync(this.#draftDir);
    } catch {
      return 0;
    }
    let removed = 0;
    for (const entry of entries) {
      if (!entry.endsWith(".json")) continue;
      const fullPath = path.join(this.#draftDir, entry);
      try {
        const stat = lstatSync(fullPath);
        if (!stat.isFile()) continue;
        if (stat.mtimeMs < cutoff) {
          unlinkSync(fullPath);
          removed += 1;
        }
      } catch {
        // Ignore transient unlink/stat failures.
      }
    }
    return removed;
  }

  #readRawDraft(draftId: string): {
    readonly filePath: string;
    readonly validId: string;
    readonly raw: Record<string, unknown>;
  } {
    const validId = validateDraftId(draftId);
    const filePath = this.#resolveDraftPath(validId);
    this.#maybeLazySweep();

    let stat;
    try {
      stat = lstatSync(filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new SidecarError("hindsight_draft_not_found", "该知识页草稿不存在或已过期。", 404);
      }
      throw error;
    }

    if (!stat.isFile()) {
      throw new SidecarError("hindsight_draft_not_found", "该知识页草稿不存在或已过期。", 404);
    }

    if (this.#now() - stat.mtimeMs > this.#ttlMs) {
      try {
        unlinkSync(filePath);
      } catch {
        // Ignore cleanup failure.
      }
      throw new SidecarError("hindsight_draft_not_found", "该知识页草稿不存在或已过期。", 404);
    }

    if (stat.size > MAX_DRAFT_FILE_BYTES) {
      throw new SidecarError("invalid_draft", "该知识页草稿文件过大。", 400);
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(filePath, "utf8"));
    } catch {
      throw new SidecarError("invalid_draft", "该知识页草稿 JSON 格式无效。", 400);
    }

    if (!isRecord(parsed)) {
      throw new SidecarError("invalid_draft", "草稿 JSON 必须是对象。", 400);
    }

    return { filePath, validId, raw: { ...parsed } };
  }

  async getDraft(draftId: string): Promise<HindsightPageDraft> {
    const { validId, raw } = this.#readRawDraft(draftId);
    return parseDraftObject(raw, validId);
  }

  async saveDraft(input: HindsightPageDraftWriteInput): Promise<HindsightPageDraft> {
    const validId = validateDraftId(input.id);
    const filePath = this.#resolveDraftPath(validId);
    const nowIso = new Date(this.#now()).toISOString();
    const record: Record<string, unknown> = {
      ...input,
      id: validId,
      createdAt: input.createdAt ?? nowIso,
    };
    const normalized = parseDraftObject(record, validId);
    writeJsonAtomic(filePath, record);
    return normalized;
  }

  async markApplied(
    draftId: string,
    info: { readonly pageId?: string | null; readonly name?: string | null } = {},
  ): Promise<HindsightPageDraft> {
    const { filePath, validId, raw } = this.#readRawDraft(draftId);
    const current = parseDraftObject(raw, validId);
    const appliedAt = new Date(this.#now()).toISOString();
    const appliedPageId =
      readOptionalTrimmedString(info.pageId) ?? current.appliedPageId ?? current.pageId;
    const nextRaw: Record<string, unknown> = {
      ...raw,
      id: validId,
      appliedAt,
      appliedPageId,
      ...(readOptionalTrimmedString(info.name)
        ? { appliedName: readOptionalTrimmedString(info.name) }
        : {}),
    };
    writeJsonAtomic(filePath, nextRaw);
    return parseDraftObject(nextRaw, validId);
  }
}

function collectFolderOptions(
  nodes: readonly ProjectCustomTreeNode[],
  out: HindsightPageDraftFolderOption[] = [],
): HindsightPageDraftFolderOption[] {
  for (const node of nodes) {
    if (node.kind !== "folder") continue;
    out.push({ id: node.id, label: node.folderPath });
    collectFolderOptions(node.children, out);
  }
  return out;
}

export async function resolveProjectPageDraftPayload(input: {
  readonly draftId: string;
  readonly workspaceRoot?: string | null;
  readonly pageDrafts: HindsightPageDraftStore;
  readonly projectMemory: ProjectMemoryService;
  readonly signal?: AbortSignal;
}): Promise<ProjectPageDraftPayload> {
  const draft = await input.pageDrafts.getDraft(input.draftId);
  const requestedBankId = draft.bankId;
  const requestedWorkspaceRoot = draft.workspaceRoot ?? (input.workspaceRoot?.trim() || null);
  const canQueryProject = requestedBankId !== null || requestedWorkspaceRoot !== null;

  const listPromise = canQueryProject
    ? input.projectMemory.listCustomPages({
        bankId: requestedBankId,
        workspaceRoot: requestedWorkspaceRoot,
        ...(input.signal ? { signal: input.signal } : {}),
      })
    : Promise.resolve({ bankId: null, tree: [] as readonly ProjectCustomTreeNode[], pages: [] });

  const currentPagePromise: Promise<{
    readonly page: HindsightPageDraftCurrentPage | null;
    readonly bankId: string | null;
    readonly warning: string | null;
  }> =
    draft.mode === "edit" && draft.pageId && canQueryProject
      ? input.projectMemory
          .getCustomPage({
            bankId: requestedBankId,
            workspaceRoot: requestedWorkspaceRoot,
            pageId: draft.pageId,
            ...(input.signal ? { signal: input.signal } : {}),
          })
          .then((detail) => ({
            page: {
              id: detail.id,
              mentalModelId: detail.mentalModelId,
              name: detail.name,
              parentId: detail.parentId,
              folderPath: detail.folderPath,
              sourceQuery: detail.sourceQuery,
              consultScenario: detail.consultScenario,
              globalConsult: detail.globalConsult,
              tags: detail.tags,
              maxTokens: detail.maxTokens,
              trigger: detail.trigger,
              lastRefreshedAt: detail.lastRefreshedAt,
            },
            bankId: detail.bankId,
            warning: null,
          }))
          .catch((error: unknown) => {
            if (
              error instanceof SidecarError &&
              (error.status === 404 || error.code === "hindsight_not_found")
            ) {
              return {
                page: null,
                bankId: null,
                warning: "目标知识页不存在或已被删除，已回退显示草稿字段。",
              };
            }
            return {
              page: null,
              bankId: null,
              warning:
                error instanceof Error ? error.message : "读取现有知识页失败，已回退显示草稿字段。",
            };
          })
      : Promise.resolve({ page: null, bankId: null, warning: null });

  const [listResult, currentPageResult] = await Promise.all([listPromise, currentPagePromise]);
  const folderOptions = collectFolderOptions(listResult.tree);

  let resolvedDraft = draft;
  if (!draft.parentId && draft.newFolderName) {
    const target = draft.newFolderName.trim();
    const targetLower = target.toLowerCase();
    const rootFolders = listResult.tree.filter((node) => node.kind === "folder");
    const matchedRootFolder =
      rootFolders.find((folder) => folder.name.trim() === target) ??
      rootFolders.find((folder) => folder.name.trim().toLowerCase() === targetLower) ??
      null;
    if (matchedRootFolder) {
      resolvedDraft = {
        ...resolvedDraft,
        parentId: matchedRootFolder.id,
        newFolderName: null,
      };
    }
  }

  const resolvedBankId = listResult.bankId ?? draft.bankId ?? currentPageResult.bankId ?? null;
  if (resolvedDraft.preview && !resolvedDraft.preview.bankId && resolvedBankId) {
    resolvedDraft = {
      ...resolvedDraft,
      preview: {
        ...resolvedDraft.preview,
        bankId: resolvedBankId,
      },
    };
  }

  return {
    draft: resolvedDraft,
    bankId: resolvedBankId,
    workspaceRoot: requestedWorkspaceRoot,
    folderOptions,
    currentPage: currentPageResult.page,
    ...(currentPageResult.warning ? { currentPageWarning: currentPageResult.warning } : {}),
  };
}
