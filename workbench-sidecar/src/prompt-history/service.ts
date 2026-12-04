import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

import { isRecord } from "../util.ts";
import {
  cleanPromptText,
  extractHumanMessageText,
  extractPromptEntries,
  normalizePromptHistoryKey,
} from "./cleaner.ts";
import type {
  PromptHistoryEntry,
  PromptHistoryEntryKind,
  PromptHistoryIndexData,
  PromptHistoryServiceLike,
} from "./types.ts";

export interface PromptHistoryServiceOptions {
  readonly databasePath: string;
  readonly maxFullEntries?: number;
  readonly maxSuffixEntries?: number;
  readonly maxClauseEntries?: number;
  readonly maxStoredEntries?: number;
  readonly pruneTargetEntries?: number;
  readonly maxProjectIdsPerEntry?: number;
  readonly scanChunkSize?: number;
  readonly now?: () => number;
}

interface DatabaseIdentity {
  readonly path: string;
  readonly dev: bigint;
  readonly ino: bigint;
  readonly birthtimeMs: bigint;
}

interface MutableEntry {
  text: string;
  kind: PromptHistoryEntryKind;
  count: number;
  lastUsedAt: string;
  lastUsedMs: number;
  projectIds: string[];
}

interface MessageRow {
  readonly rowid: number;
  readonly message_id: string | null;
  readonly created_at: string | null;
  readonly payload_json: string;
  readonly project_id: string | null;
}

const DEFAULT_MAX_FULL_ENTRIES = 2_000;
const DEFAULT_MAX_SUFFIX_ENTRIES = 1_500;
const DEFAULT_MAX_CLAUSE_ENTRIES = 3_000;
const MIN_SUFFIX_COUNT = 2;
const DEFAULT_MAX_STORED_ENTRIES = 40_000;
const DEFAULT_PRUNE_TARGET_ENTRIES = 30_000;
const DEFAULT_MAX_PROJECT_IDS = 10;
const DEFAULT_SCAN_CHUNK_SIZE = 5_000;
const FRECENCY_HALF_LIFE_MS = 14 * 24 * 60 * 60 * 1000;

function readIdentity(databasePath: string): DatabaseIdentity | null {
  try {
    const stat = fs.statSync(databasePath, { bigint: true });
    if (!stat.isFile()) return null;
    return {
      path: databasePath,
      dev: stat.dev,
      ino: stat.ino,
      birthtimeMs: stat.birthtimeMs,
    };
  } catch {
    return null;
  }
}

function sameIdentity(left: DatabaseIdentity, right: DatabaseIdentity): boolean {
  return (
    left.path === right.path &&
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.birthtimeMs === right.birthtimeMs
  );
}

function openReadOnly(databasePath: string): DatabaseSync {
  const url = pathToFileURL(databasePath);
  url.searchParams.set("mode", "ro");
  const db = new DatabaseSync(url.href, {
    readOnly: true,
    timeout: 500,
  });
  try {
    db.exec("PRAGMA query_only = ON");
    db.exec("PRAGMA busy_timeout = 500");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function readFiniteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function parseMessageRow(value: unknown): MessageRow | null {
  if (!isRecord(value)) return null;
  const rowid = readFiniteNumber(value.rowid);
  const payloadJson = typeof value.payload_json === "string" ? value.payload_json : null;
  if (rowid === null || payloadJson === null) return null;
  return {
    rowid: Math.trunc(rowid),
    message_id: typeof value.message_id === "string" ? value.message_id : null,
    created_at: typeof value.created_at === "string" ? value.created_at : null,
    payload_json: payloadJson,
    project_id:
      typeof value.project_id === "string" && value.project_id.length > 0 ? value.project_id : null,
  };
}

function parseTimestampMs(raw: string | null, fallbackMs: number): { iso: string; ms: number } {
  if (raw) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) {
      return { iso: raw, ms: parsed };
    }
  }
  return { iso: new Date(fallbackMs).toISOString(), ms: fallbackMs };
}

function computeFrecency(count: number, lastUsedMs: number, nowMs: number): number {
  const ageMs = Math.max(0, nowMs - lastUsedMs);
  const decay = 0.25 + 0.75 * Math.pow(0.5, ageMs / FRECENCY_HALF_LIFE_MS);
  const frequency = 1 + Math.log2(Math.max(1, count));
  return frequency * decay;
}

function mergeEntryKind(
  existing: PromptHistoryEntryKind,
  incoming: PromptHistoryEntryKind,
): PromptHistoryEntryKind {
  if (existing === "full" || incoming === "full") return "full";
  if (existing === "suffix" || incoming === "suffix") return "suffix";
  return "clause";
}

export class PromptHistoryService implements PromptHistoryServiceLike {
  readonly #databasePath: string;
  readonly #maxFullEntries: number;
  readonly #maxSuffixEntries: number;
  readonly #maxClauseEntries: number;
  readonly #maxStoredEntries: number;
  readonly #pruneTargetEntries: number;
  readonly #maxProjectIds: number;
  readonly #scanChunkSize: number;
  readonly #now: () => number;

  #identity: DatabaseIdentity | null = null;
  #lastRowId = 0;
  #initialized = false;
  #revision = 0;
  #updatedAt: string;
  #entriesByKey = new Map<string, MutableEntry>();
  #cachedSnapshot: PromptHistoryIndexData | null = null;
  #refreshInflight: Promise<PromptHistoryIndexData> | null = null;

  constructor(options: PromptHistoryServiceOptions) {
    this.#databasePath = options.databasePath;
    this.#maxFullEntries = Math.max(
      1,
      Math.trunc(options.maxFullEntries ?? DEFAULT_MAX_FULL_ENTRIES),
    );
    this.#maxSuffixEntries = Math.max(
      1,
      Math.trunc(options.maxSuffixEntries ?? DEFAULT_MAX_SUFFIX_ENTRIES),
    );
    this.#maxClauseEntries = Math.max(
      1,
      Math.trunc(options.maxClauseEntries ?? DEFAULT_MAX_CLAUSE_ENTRIES),
    );
    this.#maxStoredEntries = Math.max(
      2,
      Math.trunc(options.maxStoredEntries ?? DEFAULT_MAX_STORED_ENTRIES),
    );
    const defaultPruneTarget = Math.min(
      DEFAULT_PRUNE_TARGET_ENTRIES,
      Math.floor(this.#maxStoredEntries * 0.75),
    );
    const requestedPruneTarget = Math.trunc(options.pruneTargetEntries ?? defaultPruneTarget);
    this.#pruneTargetEntries = Math.max(
      1,
      Math.min(this.#maxStoredEntries - 1, requestedPruneTarget),
    );
    this.#maxProjectIds = Math.max(
      1,
      Math.trunc(options.maxProjectIdsPerEntry ?? DEFAULT_MAX_PROJECT_IDS),
    );
    this.#scanChunkSize = Math.max(1, Math.trunc(options.scanChunkSize ?? DEFAULT_SCAN_CHUNK_SIZE));
    this.#now = options.now ?? Date.now;
    this.#updatedAt = new Date(this.#now()).toISOString();
  }

  async getIndex(): Promise<PromptHistoryIndexData> {
    if (this.#refreshInflight !== null) {
      return this.#refreshInflight;
    }
    const pending = Promise.resolve()
      .then(() => this.#refreshSync())
      .finally(() => {
        this.#refreshInflight = null;
      });
    this.#refreshInflight = pending;
    return pending;
  }

  get storedEntryCount(): number {
    return this.#entriesByKey.size;
  }

  close(): void {
    this.#resetState();
  }

  #resetState(): void {
    this.#identity = null;
    this.#lastRowId = 0;
    this.#initialized = false;
    this.#entriesByKey.clear();
    this.#cachedSnapshot = null;
  }

  #emptySnapshot(): PromptHistoryIndexData {
    if (this.#cachedSnapshot !== null && this.#cachedSnapshot.entries.length === 0) {
      return this.#cachedSnapshot;
    }
    this.#revision += 1;
    this.#updatedAt = new Date(this.#now()).toISOString();
    const empty: PromptHistoryIndexData = {
      entries: [],
      updatedAt: this.#updatedAt,
      revision: this.#revision,
    };
    this.#cachedSnapshot = empty;
    return empty;
  }

  #refreshSync(): PromptHistoryIndexData {
    const identity = readIdentity(this.#databasePath);
    if (identity === null) {
      if (this.#initialized || this.#entriesByKey.size > 0) {
        this.#resetState();
      }
      return this.#emptySnapshot();
    }

    if (this.#identity !== null && !sameIdentity(this.#identity, identity)) {
      this.#resetState();
    }

    let db: DatabaseSync;
    try {
      db = openReadOnly(this.#databasePath);
    } catch {
      return this.#cachedSnapshot ?? this.#emptySnapshot();
    }

    try {
      const tableRows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
      const tableNames = new Set<string>();
      for (const row of tableRows) {
        if (isRecord(row) && typeof row.name === "string") {
          tableNames.add(row.name);
        }
      }
      if (!tableNames.has("orchestration_v2_projection_messages")) {
        if (this.#initialized || this.#entriesByKey.size > 0) {
          this.#resetState();
        }
        return this.#emptySnapshot();
      }
      const hasThreadsTable = tableNames.has("orchestration_v2_projection_threads");

      const maxRowRecord = db
        .prepare("SELECT MAX(rowid) AS max_rowid FROM orchestration_v2_projection_messages")
        .get();
      const maxRowId = Math.max(
        0,
        Math.trunc((isRecord(maxRowRecord) ? readFiniteNumber(maxRowRecord.max_rowid) : null) ?? 0),
      );

      let stateMutated = false;
      if (this.#initialized && maxRowId < this.#lastRowId) {
        // Database was truncated or vacuumed in place.
        this.#entriesByKey.clear();
        this.#lastRowId = 0;
        stateMutated = true;
      }

      if (!this.#initialized) {
        stateMutated = true;
      }

      if (maxRowId > this.#lastRowId) {
        const sql = hasThreadsTable
          ? `SELECT
               m.rowid AS rowid,
               m.message_id AS message_id,
               m.created_at AS created_at,
               m.payload_json AS payload_json,
               t.project_id AS project_id
             FROM orchestration_v2_projection_messages AS m
             LEFT JOIN orchestration_v2_projection_threads AS t
               ON t.thread_id = m.thread_id
             WHERE m.rowid > ?
               AND m.rowid <= ?
               AND m.role = 'user'
             ORDER BY m.rowid ASC`
          : `SELECT
               m.rowid AS rowid,
               m.message_id AS message_id,
               m.created_at AS created_at,
               m.payload_json AS payload_json,
               NULL AS project_id
             FROM orchestration_v2_projection_messages AS m
             WHERE m.rowid > ?
               AND m.rowid <= ?
               AND m.role = 'user'
             ORDER BY m.rowid ASC`;
        const statement = db.prepare(sql);
        const nowMs = this.#now();

        let cursor = this.#lastRowId;
        while (cursor < maxRowId) {
          const chunkEnd = Math.min(cursor + this.#scanChunkSize, maxRowId);
          const rows = statement.all(cursor, chunkEnd);
          for (const rawRow of rows) {
            if (this.#consumeRow(rawRow, nowMs)) {
              stateMutated = true;
            }
          }
          cursor = chunkEnd;
        }
        this.#lastRowId = maxRowId;
      }

      this.#identity = identity;
      this.#initialized = true;

      if (stateMutated || this.#cachedSnapshot === null) {
        this.#cachedSnapshot = this.#buildSnapshot();
      }
      return this.#cachedSnapshot;
    } catch {
      return this.#cachedSnapshot ?? this.#emptySnapshot();
    } finally {
      try {
        db.close();
      } catch {
        // Best-effort close on read-only handle.
      }
    }
  }

  #consumeRow(rawRow: unknown, fallbackMs: number): boolean {
    const row = parseMessageRow(rawRow);
    if (row === null) return false;

    let parsedPayload: unknown;
    try {
      parsedPayload = JSON.parse(row.payload_json);
    } catch {
      return false;
    }

    const rawText = extractHumanMessageText({
      role: "user",
      messageId: row.message_id,
      payload: parsedPayload,
    });
    if (rawText === null) return false;

    const cleaned = cleanPromptText(rawText);
    if (cleaned.length === 0) return false;

    const extracted = extractPromptEntries(cleaned);
    if (
      extracted.full === null &&
      extracted.clauses.length === 0 &&
      extracted.suffixes.length === 0
    ) {
      return false;
    }

    const timestamp = parseTimestampMs(row.created_at, fallbackMs);
    let mutated = false;

    if (extracted.full !== null) {
      this.#upsertEntry(
        extracted.full,
        "full",
        timestamp.iso,
        timestamp.ms,
        row.project_id,
        fallbackMs,
      );
      mutated = true;
    }
    for (const clause of extracted.clauses) {
      this.#upsertEntry(clause, "clause", timestamp.iso, timestamp.ms, row.project_id, fallbackMs);
      mutated = true;
    }
    for (const suffix of extracted.suffixes) {
      this.#upsertEntry(suffix, "suffix", timestamp.iso, timestamp.ms, row.project_id, fallbackMs);
      mutated = true;
    }

    return mutated;
  }

  #upsertEntry(
    text: string,
    kind: PromptHistoryEntryKind,
    timestampIso: string,
    timestampMs: number,
    projectId: string | null,
    nowMs: number,
  ): void {
    const key = normalizePromptHistoryKey(text);
    if (key.length === 0) return;
    const existing = this.#entriesByKey.get(key);
    if (existing) {
      existing.count += 1;
      existing.kind = mergeEntryKind(existing.kind, kind);
      if (timestampMs >= existing.lastUsedMs) {
        existing.text = text;
        existing.lastUsedAt = timestampIso;
        existing.lastUsedMs = timestampMs;
      }
      if (projectId !== null) {
        const idx = existing.projectIds.indexOf(projectId);
        if (idx >= 0) {
          existing.projectIds.splice(idx, 1);
        }
        existing.projectIds.unshift(projectId);
        if (existing.projectIds.length > this.#maxProjectIds) {
          existing.projectIds.length = this.#maxProjectIds;
        }
      }
      return;
    }

    this.#entriesByKey.set(key, {
      text,
      kind,
      count: 1,
      lastUsedAt: timestampIso,
      lastUsedMs: timestampMs,
      projectIds: projectId !== null ? [projectId] : [],
    });

    if (this.#entriesByKey.size > this.#maxStoredEntries) {
      this.#pruneEntries(nowMs);
    }
  }

  #pruneEntries(nowMs: number): void {
    const ranked: Array<{
      readonly key: string;
      readonly entry: MutableEntry;
      readonly score: number;
    }> = [];
    for (const [key, entry] of this.#entriesByKey.entries()) {
      ranked.push({
        key,
        entry,
        score: computeFrecency(entry.count, entry.lastUsedMs, nowMs),
      });
    }
    ranked.sort(
      (left, right) =>
        right.score - left.score ||
        right.entry.lastUsedMs - left.entry.lastUsedMs ||
        left.entry.text.localeCompare(right.entry.text),
    );
    for (let i = this.#pruneTargetEntries; i < ranked.length; i += 1) {
      this.#entriesByKey.delete(ranked[i]!.key);
    }
  }

  #buildSnapshot(): PromptHistoryIndexData {
    const nowMs = this.#now();
    const fullEntries: Array<{ readonly entry: MutableEntry; readonly score: number }> = [];
    const suffixEntries: Array<{ readonly entry: MutableEntry; readonly score: number }> = [];
    const clauseEntries: Array<{ readonly entry: MutableEntry; readonly score: number }> = [];

    for (const entry of this.#entriesByKey.values()) {
      if (entry.kind === "suffix" && entry.count < MIN_SUFFIX_COUNT) {
        continue;
      }
      const score = computeFrecency(entry.count, entry.lastUsedMs, nowMs);
      if (entry.kind === "full") {
        fullEntries.push({ entry, score });
      } else if (entry.kind === "suffix") {
        suffixEntries.push({ entry, score });
      } else {
        clauseEntries.push({ entry, score });
      }
    }

    const compareRanked = (
      left: { readonly entry: MutableEntry; readonly score: number },
      right: { readonly entry: MutableEntry; readonly score: number },
    ) =>
      right.score - left.score ||
      right.entry.lastUsedMs - left.entry.lastUsedMs ||
      left.entry.text.localeCompare(right.entry.text);

    fullEntries.sort(compareRanked);
    suffixEntries.sort(compareRanked);
    clauseEntries.sort(compareRanked);

    const bounded: PromptHistoryEntry[] = [
      ...fullEntries.slice(0, this.#maxFullEntries).map(({ entry }) => ({
        text: entry.text,
        kind: entry.kind,
        count: entry.count,
        lastUsedAt: entry.lastUsedAt,
        projectIds: [...entry.projectIds],
      })),
      ...suffixEntries.slice(0, this.#maxSuffixEntries).map(({ entry }) => ({
        text: entry.text,
        kind: entry.kind,
        count: entry.count,
        lastUsedAt: entry.lastUsedAt,
        projectIds: [...entry.projectIds],
      })),
      ...clauseEntries.slice(0, this.#maxClauseEntries).map(({ entry }) => ({
        text: entry.text,
        kind: entry.kind,
        count: entry.count,
        lastUsedAt: entry.lastUsedAt,
        projectIds: [...entry.projectIds],
      })),
    ];

    this.#revision += 1;
    this.#updatedAt = new Date(nowMs).toISOString();
    return {
      entries: bounded,
      updatedAt: this.#updatedAt,
      revision: this.#revision,
    };
  }
}
