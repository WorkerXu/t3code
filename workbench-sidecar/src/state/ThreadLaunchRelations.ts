import fs from "node:fs";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

import { SidecarError } from "../errors.ts";
import { isRecord } from "../util.ts";

export type ThreadLaunchDirection = "parent" | "child";

export interface ThreadLaunchRelation {
  readonly source: "t3_thread_launch";
  readonly direction: ThreadLaunchDirection;
  readonly parentThreadId: string;
  readonly childThreadId: string;
  readonly parentEnvironmentId: string;
  readonly childEnvironmentId: string;
  readonly launchedAt: string;
  readonly targetArchived: boolean;
}

export interface ThreadLaunchRelationsResult {
  readonly threadId: string;
  readonly relations: ReadonlyArray<ThreadLaunchRelation>;
  readonly truncated: boolean;
}

export interface ThreadLaunchRelationReader {
  listForThread(input: {
    readonly threadId: string;
    readonly localEnvironmentId: string;
    readonly threadEnvironmentId?: string | undefined;
  }): Promise<ThreadLaunchRelationsResult>;
}

export interface ThreadLaunchRelationsOptions {
  readonly databasePath: string;
  readonly chunkSize?: number;
  readonly maxRelations?: number;
  readonly maxPending?: number;
  readonly pendingTtlMs?: number;
  readonly now?: () => number;
  /** A test seam for the yield between rowid windows. */
  readonly yieldBetweenChunks?: () => Promise<void>;
}

interface DatabaseIdentity {
  readonly path: string;
  readonly dev: bigint;
  readonly ino: bigint;
  readonly birthtimeMs: bigint;
}

interface TurnItemRow {
  readonly rowid: number;
  readonly turn_item_id: string;
  readonly thread_id: string;
  readonly status: string;
  readonly updated_at: string;
  readonly payload_json: string;
}

interface LaunchEdge {
  readonly rowid: number;
  readonly version: number;
  readonly parentThreadId: string;
  readonly childThreadId: string;
  readonly childEnvironmentId: string;
  readonly launchedAt: string;
}

interface ThreadStateRow {
  readonly thread_id: string;
  readonly archived_at: string | null;
  readonly deleted_at: string | null;
  readonly topLevel: boolean;
}

interface ScanBudget {
  nodes: number;
  stringBytes: number;
}

const T3_MCP_SERVER_ALIASES: ReadonlySet<string> = new Set([
  "t3-code",
  "t3_code",
  "t3code",
  "t3-code-direct",
  "t3_code_direct",
]);
const LAUNCH_TOOL_NAME = "t3_thread_launch";
const ACTIVE_TOOL_STATUSES: ReadonlySet<string> = new Set(["pending", "running", "waiting"]);
const FAILED_TOOL_STATUSES: ReadonlySet<string> = new Set(["failed", "cancelled"]);
const MAX_TOOL_NAME_LENGTH = 512;
const MAX_THREAD_ID_LENGTH = 512;
const MAX_ENVIRONMENT_ID_LENGTH = 256;
const MAX_STRING_CHARS = 64 * 1024;
const MAX_SCAN_NODES = 10_000;
const MAX_SCAN_DEPTH = 6;
const DEFAULT_CHUNK_SIZE = 20_000;
const DEFAULT_MAX_RELATIONS = 100;
const DEFAULT_MAX_PENDING = 4096;
const DEFAULT_PENDING_TTL_MS = 10 * 60 * 1000;

const TURN_ITEM_COLUMNS = [
  "turn_item_id",
  "thread_id",
  "status",
  "updated_at",
  "type",
  "payload_json",
] as const;
const THREAD_COLUMNS = ["thread_id", "archived_at", "deleted_at", "payload_json"] as const;

function stateUnavailable(): SidecarError {
  return new SidecarError("state_unavailable", "The local T3 Code database is unavailable.", 503);
}

function schemaUnavailable(): SidecarError {
  return new SidecarError(
    "schema_unavailable",
    "The local T3 Code database does not have the expected schema.",
    503,
  );
}

function stateBusy(): SidecarError {
  return new SidecarError("state_busy", "The local T3 Code database is busy.", 503);
}

function sqliteErrorCode(error: unknown): number | null {
  if (!isRecord(error)) return null;
  const code = error.errcode;
  return typeof code === "number" && Number.isInteger(code) ? code : null;
}

function mapDatabaseError(error: unknown): SidecarError {
  if (error instanceof SidecarError) return error;
  const code = sqliteErrorCode(error);
  // SQLITE_BUSY and SQLITE_LOCKED. A read-only WAL reader should rarely see these.
  if (code !== null && ((code & 255) === 5 || (code & 255) === 6)) return stateBusy();
  const message = error instanceof Error ? error.message : "";
  if (/database is locked|SQLITE_BUSY|SQLITE_LOCKED/iu.test(message)) return stateBusy();
  if (/no such table|no such column|malformed database schema/iu.test(message)) {
    return schemaUnavailable();
  }
  return stateUnavailable();
}

function readIdentity(databasePath: string): DatabaseIdentity {
  try {
    const stat = fs.statSync(databasePath, { bigint: true });
    if (!stat.isFile()) throw new Error("The T3 Code database path is not a file.");
    return {
      path: databasePath,
      dev: stat.dev,
      ino: stat.ino,
      birthtimeMs: stat.birthtimeMs,
    };
  } catch (error) {
    throw mapDatabaseError(error);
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

function isMissingSharedMemory(databasePath: string): boolean {
  return fs.existsSync(`${databasePath}-wal`) && !fs.existsSync(`${databasePath}-shm`);
}

function readString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function readFiniteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function normalizeToolLabel(value: string): string {
  return value.replace(/\s+(?:complete|completed)\s*$/iu, "").trim();
}

export function isT3ThreadLaunchToolName(raw: string | null | undefined): boolean {
  if (raw === null || raw === undefined) return false;
  const label = normalizeToolLabel(raw);
  if (label.length === 0 || label.length > MAX_TOOL_NAME_LENGTH) return false;
  const lower = label.toLowerCase();
  if (lower === LAUNCH_TOOL_NAME) return true;

  const mcpMatch = /^mcp__(?<server>.+?)__(?<tool>.+)$/iu.exec(label);
  if (mcpMatch?.groups) {
    const server = mcpMatch.groups.server?.toLowerCase();
    const tool = mcpMatch.groups.tool?.toLowerCase();
    return (
      server !== undefined &&
      tool !== undefined &&
      T3_MCP_SERVER_ALIASES.has(server) &&
      tool === LAUNCH_TOOL_NAME
    );
  }

  const namespaceMatch =
    /^(?<server>t3[-_]code[-_]direct|t3-code|t3_code|t3code)(?:[.:/]|\s*·\s*)(?<tool>.+)$/iu.exec(
      label,
    );
  if (namespaceMatch?.groups) {
    const server = namespaceMatch.groups.server?.toLowerCase();
    const tool = namespaceMatch.groups.tool?.trim().toLowerCase();
    return (
      server !== undefined &&
      tool !== undefined &&
      T3_MCP_SERVER_ALIASES.has(server) &&
      tool === LAUNCH_TOOL_NAME
    );
  }

  const prefixed = /^(?:mcp[-_]{1,2})?t3[-_ ]?code(?:__|[-_.:/ ])(?<tool>.+)$/iu.exec(label);
  if (prefixed?.groups?.tool?.trim().toLowerCase() === LAUNCH_TOOL_NAME) return true;

  // OpenCode 2 can prefix a known T3 tool with a thread-specific t3-code- segment.
  return /^t3-code-[a-z0-9_-]+_t3_thread_launch$/iu.test(label);
}

function isUsableThreadId(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  return (
    trimmed.length > 0 &&
    value.length <= MAX_THREAD_ID_LENGTH &&
    !/[\u0000-\u001f\u007f]/u.test(value)
  );
}

function isUsableEnvironmentId(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  return (
    trimmed.length > 0 &&
    value.length <= MAX_ENVIRONMENT_ID_LENGTH &&
    !/[\u0000-\u001f\u007f]/u.test(value)
  );
}

function readJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function parseMaybeJsonString(
  value: string,
  budget: ScanBudget,
): { readonly value: unknown; readonly exceeded: boolean } {
  if (value.length > MAX_STRING_CHARS) return { value: undefined, exceeded: true };
  const bytes = Buffer.byteLength(value, "utf8");
  if (budget.stringBytes + bytes > MAX_STRING_CHARS * 4) {
    return { value: undefined, exceeded: true };
  }
  budget.stringBytes += bytes;
  try {
    return { value: JSON.parse(value), exceeded: false };
  } catch {
    return { value: undefined, exceeded: false };
  }
}

function hasFailureEnvelope(
  value: unknown,
  budget: ScanBudget,
  depth = 0,
): { readonly failed: boolean; readonly exceeded: boolean } {
  if (budget.nodes <= 0) {
    return { failed: false, exceeded: true };
  }
  budget.nodes -= 1;

  if (typeof value === "string") {
    const parsed = parseMaybeJsonString(value, budget);
    if (parsed.exceeded) return { failed: false, exceeded: true };
    if (parsed.value !== undefined) {
      if (depth >= MAX_SCAN_DEPTH) return { failed: false, exceeded: true };
      return hasFailureEnvelope(parsed.value, budget, depth + 1);
    }
    return { failed: false, exceeded: false };
  }
  if (depth > MAX_SCAN_DEPTH && typeof value === "object" && value !== null)
    return { failed: false, exceeded: true };

  if (Array.isArray(value)) {
    for (const entry of value) {
      const result = hasFailureEnvelope(entry, budget, depth + 1);
      if (result.failed || result.exceeded) return result;
    }
    return { failed: false, exceeded: false };
  }

  if (!isRecord(value)) return { failed: false, exceeded: false };
  if (
    value.isError === true ||
    value.is_error === true ||
    value._tag === "OrchestratorMcpFailure" ||
    (value.error !== undefined && value.error !== null)
  ) {
    return { failed: true, exceeded: false };
  }

  for (const entry of Object.values(value)) {
    const result = hasFailureEnvelope(entry, budget, depth + 1);
    if (result.failed || result.exceeded) return result;
  }
  return { failed: false, exceeded: false };
}

function threadIdFromEnvelope(
  value: unknown,
  budget: ScanBudget,
  depth = 0,
): { readonly threadId: string | null; readonly exceeded: boolean } {
  if (depth > MAX_SCAN_DEPTH || budget.nodes <= 0) {
    return { threadId: null, exceeded: true };
  }
  budget.nodes -= 1;

  if (typeof value === "string") {
    const parsed = parseMaybeJsonString(value, budget);
    if (parsed.exceeded) return { threadId: null, exceeded: true };
    if (parsed.value === undefined) return { threadId: null, exceeded: false };
    return threadIdFromEnvelope(parsed.value, budget, depth + 1);
  }

  if (Array.isArray(value)) {
    for (const entry of value) {
      const result = threadIdFromEnvelope(entry, budget, depth + 1);
      if (result.threadId !== null || result.exceeded) return result;
    }
    return { threadId: null, exceeded: false };
  }

  if (!isRecord(value)) return { threadId: null, exceeded: false };
  if (isUsableThreadId(value.threadId)) {
    return { threadId: value.threadId.trim(), exceeded: false };
  }

  for (const key of ["result", "structuredContent", "content", "text"] as const) {
    if (!(key in value)) continue;
    const result = threadIdFromEnvelope(value[key], budget, depth + 1);
    if (result.threadId !== null || result.exceeded) return result;
  }
  return { threadId: null, exceeded: false };
}

function validTimestamp(value: unknown): string | null {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/iu.test(value)
  )
    return null;
  return Number.isFinite(Date.parse(value)) ? value : null;
}

function launchedAtFor(
  payload: Readonly<Record<string, unknown>>,
  rowUpdatedAt: string,
): string | null {
  return (
    validTimestamp(payload.completedAt) ??
    validTimestamp(payload.startedAt) ??
    validTimestamp(rowUpdatedAt)
  );
}

function sameThreadId(left: unknown, right: string): boolean {
  return typeof left === "string" && left.trim() === right;
}

function parseTurnItemRow(value: unknown): TurnItemRow | null {
  if (!isRecord(value)) return null;
  const rowid = readFiniteNumber(value.rowid);
  const turnItemId = readString(value.turn_item_id);
  const threadId = readString(value.thread_id);
  const status = readString(value.status);
  const updatedAt = readString(value.updated_at);
  const payloadJson = readString(value.payload_json);
  if (
    rowid === null ||
    turnItemId === null ||
    threadId === null ||
    status === null ||
    updatedAt === null ||
    payloadJson === null
  ) {
    return null;
  }
  return {
    rowid: Math.trunc(rowid),
    turn_item_id: turnItemId,
    thread_id: threadId,
    status,
    updated_at: updatedAt,
    payload_json: payloadJson,
  };
}

function parseThreadStateRow(value: unknown): ThreadStateRow | null {
  if (!isRecord(value)) return null;
  const threadId = readString(value.thread_id);
  if (threadId === null) return null;
  return {
    thread_id: threadId,
    archived_at: typeof value.archived_at === "string" ? value.archived_at : null,
    deleted_at: typeof value.deleted_at === "string" ? value.deleted_at : null,
    topLevel: value.top_level === 1,
  };
}

function scanBudget(): ScanBudget {
  return { nodes: MAX_SCAN_NODES, stringBytes: 0 };
}

export function inspectThreadLaunchOutput(output: unknown): {
  readonly threadId: string | null;
  readonly failed: boolean;
  readonly exceeded: boolean;
} {
  const failure = hasFailureEnvelope(output, scanBudget());
  if (failure.failed || failure.exceeded) {
    return { threadId: null, failed: failure.failed, exceeded: failure.exceeded };
  }
  const extracted = threadIdFromEnvelope(output, scanBudget());
  return {
    threadId: extracted.exceeded ? null : extracted.threadId,
    failed: false,
    exceeded: extracted.exceeded,
  };
}

export function extractThreadLaunchThreadId(output: unknown): string | null {
  return inspectThreadLaunchOutput(output).threadId;
}

export class ThreadLaunchRelations implements ThreadLaunchRelationReader {
  readonly #databasePath: string;
  readonly #chunkSize: number;
  readonly #maxRelations: number;
  readonly #maxPending: number;
  readonly #pendingTtlMs: number;
  readonly #now: () => number;
  readonly #yieldBetweenChunks: () => Promise<void>;

  #database: DatabaseSync | null = null;
  #identity: DatabaseIdentity | null = null;
  #edgesByParent = new Map<string, Set<LaunchEdge>>();
  #edgesByChild = new Map<string, Set<LaunchEdge>>();
  #edgesByRowId = new Map<number, LaunchEdge>();
  #pendingRowIds = new Map<number, number>();
  #localEnvironmentId: string | null = null;
  #maxRowId = 0;
  #lastDataVersion = -1;
  #initialized = false;
  #closed = false;
  #refreshInflight: Promise<void> | null = null;

  constructor(options: ThreadLaunchRelationsOptions) {
    this.#databasePath = options.databasePath;
    this.#chunkSize = Math.max(1, Math.trunc(options.chunkSize ?? DEFAULT_CHUNK_SIZE));
    this.#maxRelations = Math.max(1, Math.trunc(options.maxRelations ?? DEFAULT_MAX_RELATIONS));
    this.#maxPending = Math.max(1, Math.trunc(options.maxPending ?? DEFAULT_MAX_PENDING));
    this.#pendingTtlMs = Math.max(0, options.pendingTtlMs ?? DEFAULT_PENDING_TTL_MS);
    this.#now = options.now ?? Date.now;
    this.#yieldBetweenChunks = options.yieldBetweenChunks ?? (() => yieldToEventLoop());
  }

  async listForThread(input: {
    readonly threadId: string;
    readonly localEnvironmentId: string;
    readonly threadEnvironmentId?: string | undefined;
  }): Promise<ThreadLaunchRelationsResult> {
    if (this.#closed) throw stateUnavailable();
    try {
      if (
        this.#localEnvironmentId !== null &&
        this.#localEnvironmentId !== input.localEnvironmentId
      ) {
        if (this.#refreshInflight !== null) throw stateBusy();
        this.#resetIndex();
      }
      this.#localEnvironmentId = input.localEnvironmentId;
      await this.#refresh();
      const database = this.#database;
      if (database === null || this.#localEnvironmentId !== input.localEnvironmentId)
        throw stateUnavailable();
      const queriedEnvironmentId =
        input.threadEnvironmentId !== undefined && isUsableEnvironmentId(input.threadEnvironmentId)
          ? input.threadEnvironmentId.trim()
          : input.localEnvironmentId;
      return this.#readRelations(
        database,
        input.threadId,
        input.localEnvironmentId,
        queriedEnvironmentId,
      );
    } catch (error) {
      throw mapDatabaseError(error);
    }
  }

  close(): void {
    this.#closed = true;
    this.#closeDatabase();
    this.#resetIndex();
    this.#refreshInflight = null;
  }

  async #refresh(): Promise<void> {
    if (this.#refreshInflight !== null) return this.#refreshInflight;
    const pending = this.#refreshInner()
      .catch((error: unknown) => {
        this.#resetIndex();
        throw error;
      })
      .finally(() => {
        this.#refreshInflight = null;
      });
    this.#refreshInflight = pending;
    return pending;
  }

  async #refreshInner(): Promise<void> {
    if (this.#closed) throw stateUnavailable();
    this.#ensureDatabase();
    const database = this.#database;
    if (database === null) throw stateUnavailable();

    if (this.#initialized) {
      const version = this.#readDataVersion(database);
      const currentMax = this.#readMaxRowId(database);
      if (currentMax < this.#maxRowId || version < this.#lastDataVersion) {
        this.#resetIndex();
      } else if (version === this.#lastDataVersion && currentMax === this.#maxRowId) {
        return;
      } else {
        await this.#incrementalRefresh(database, currentMax, version);
        return;
      }
    }

    await this.#coldRefresh(database);
  }

  #ensureDatabase(): void {
    if (isMissingSharedMemory(this.#databasePath)) throw stateUnavailable();
    const identity = readIdentity(this.#databasePath);
    if (this.#database !== null && this.#identity !== null) {
      if (sameIdentity(this.#identity, identity)) return;
      this.#closeDatabase();
      this.#resetIndex();
    }

    let database: DatabaseSync | null = null;
    try {
      const uri = pathToFileURL(this.#databasePath);
      uri.searchParams.set("readonly_shm", "1");
      database = new DatabaseSync(uri.href, { readOnly: true });
      database.exec("PRAGMA busy_timeout = 500;");
      database.exec("PRAGMA query_only = ON;");
      this.#assertSchema(database);
    } catch (error) {
      try {
        database?.close();
      } catch {
        // The open failed; there is nothing useful to surface from close.
      }
      throw mapDatabaseError(error);
    }
    this.#database = database;
    this.#identity = identity;
  }

  #assertSchema(database: DatabaseSync): void {
    const tables = database
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .flatMap((row) => {
        if (!isRecord(row)) return [];
        const name = readString(row.name);
        return name === null ? [] : [name];
      });
    const tableNames = new Set(tables);
    for (const table of [
      "orchestration_v2_projection_turn_items",
      "orchestration_v2_projection_threads",
    ]) {
      if (!tableNames.has(table)) throw schemaUnavailable();
    }

    const hasColumns = (table: string, required: ReadonlyArray<string>) => {
      const columns = new Set(
        database
          .prepare(`PRAGMA table_info(${table})`)
          .all()
          .flatMap((row) => {
            if (!isRecord(row)) return [];
            const name = readString(row.name);
            return name === null ? [] : [name];
          }),
      );
      return required.every((column) => columns.has(column));
    };
    if (!hasColumns("orchestration_v2_projection_turn_items", TURN_ITEM_COLUMNS)) {
      throw schemaUnavailable();
    }
    if (!hasColumns("orchestration_v2_projection_threads", THREAD_COLUMNS)) {
      throw schemaUnavailable();
    }
  }

  async #coldRefresh(database: DatabaseSync): Promise<void> {
    const version = this.#readDataVersion(database);
    const snapshotMax = this.#readMaxRowId(database);
    this.#resetIndex();
    await this.#scanWindow(database, 0, snapshotMax, version);
    this.#maxRowId = snapshotMax;
    this.#lastDataVersion = version;
    this.#initialized = true;

    const latestVersion = this.#readDataVersion(database);
    const latestMax = this.#readMaxRowId(database);
    if (latestMax < this.#maxRowId) {
      // The file was truncated during the scan. Rebuild once; a later request
      // will retry if the database keeps changing.
      this.#resetIndex();
      throw stateBusy();
    }
    if (latestVersion !== this.#lastDataVersion || latestMax > this.#maxRowId) {
      await this.#incrementalRefresh(database, latestMax, latestVersion);
    }
    if (this.#identity === null || !sameIdentity(this.#identity, readIdentity(this.#databasePath)))
      throw stateUnavailable();
  }

  async #incrementalRefresh(
    database: DatabaseSync,
    currentMax: number,
    version: number,
  ): Promise<void> {
    if (currentMax > this.#maxRowId) {
      await this.#scanWindow(database, this.#maxRowId, currentMax, version);
      this.#maxRowId = currentMax;
    }
    this.#refreshRows(database, [...this.#pendingRowIds.keys()], version);
    this.#lastDataVersion = version;
  }

  async #scanWindow(
    database: DatabaseSync,
    fromExclusive: number,
    toInclusive: number,
    version: number,
  ): Promise<void> {
    let cursor = fromExclusive;
    while (cursor < toInclusive) {
      const chunkEnd = Math.min(cursor + this.#chunkSize, toInclusive);
      const rows = database
        .prepare(
          `SELECT rowid, turn_item_id, thread_id, status, updated_at, payload_json
           FROM orchestration_v2_projection_turn_items
           WHERE rowid > ?
             AND rowid <= ?
             AND type = 'dynamic_tool'
             AND json_valid(payload_json)
             AND payload_json LIKE '%t3_thread_launch%'
           ORDER BY rowid`,
        )
        .all(cursor, chunkEnd);
      for (const row of rows) this.#consumeRow(row, version);
      cursor = chunkEnd;
      if (cursor < toInclusive) await this.#yieldBetweenChunks();
    }
  }

  #refreshRows(database: DatabaseSync, ids: number[], version: number): void {
    if (ids.length === 0) return;
    const rows = database
      .prepare(
        `SELECT rowid, turn_item_id, thread_id, status, updated_at, payload_json
         FROM orchestration_v2_projection_turn_items
         WHERE rowid IN (SELECT value FROM json_each(?)) AND type = 'dynamic_tool'`,
      )
      .all(JSON.stringify(ids));
    const found = new Set<number>();
    for (const row of rows) {
      const parsed = parseTurnItemRow(row);
      if (parsed === null) continue;
      found.add(parsed.rowid);
      this.#consumeRow(parsed, version);
    }
    for (const rowid of ids) {
      if (!found.has(rowid)) {
        this.#pendingRowIds.delete(rowid);
        this.#removeEdge(rowid);
      }
    }
  }

  #consumeRow(rawRow: unknown, version: number): void {
    const row = parseTurnItemRow(rawRow);
    if (row === null) return;
    this.#removeEdge(row.rowid);
    if (!isUsableThreadId(row.thread_id)) {
      this.#pendingRowIds.delete(row.rowid);
      return;
    }
    const parsedPayload = readJson(row.payload_json);
    const payload = isRecord(parsedPayload) ? parsedPayload : null;
    if (!isRecord(payload)) {
      this.#pendingRowIds.delete(row.rowid);
      return;
    }
    if (
      payload.type !== "dynamic_tool" ||
      typeof payload.toolName !== "string" ||
      !isT3ThreadLaunchToolName(payload.toolName)
    ) {
      this.#pendingRowIds.delete(row.rowid);
      return;
    }
    const payloadStatus = readString(payload.status);
    if (
      FAILED_TOOL_STATUSES.has(row.status) ||
      (payloadStatus !== null && FAILED_TOOL_STATUSES.has(payloadStatus))
    ) {
      this.#pendingRowIds.delete(row.rowid);
      return;
    }

    const inspected = inspectThreadLaunchOutput(payload.output);
    if (inspected.failed || inspected.exceeded) {
      this.#pendingRowIds.delete(row.rowid);
      return;
    }
    const extractedThreadId = inspected.threadId;
    const launchedAt = launchedAtFor(payload, row.updated_at);
    if (launchedAt === null) {
      this.#pendingRowIds.delete(row.rowid);
      return;
    }

    if (extractedThreadId !== null) {
      const localEnvironmentId = this.#localEnvironmentId;
      if (localEnvironmentId === null) {
        this.#pendingRowIds.delete(row.rowid);
        return;
      }
      const input = isRecord(payload.input) ? payload.input : null;
      const targetEnvironment = input?.environmentId;
      let childEnvironmentId = localEnvironmentId;
      if (targetEnvironment !== undefined && targetEnvironment !== null) {
        if (!isUsableEnvironmentId(targetEnvironment)) {
          this.#pendingRowIds.delete(row.rowid);
          return;
        }
        const trimmedEnvironment = targetEnvironment.trim();
        childEnvironmentId =
          trimmedEnvironment === localEnvironmentId ? localEnvironmentId : trimmedEnvironment;
      }
      if (
        childEnvironmentId === localEnvironmentId &&
        sameThreadId(row.thread_id, extractedThreadId)
      ) {
        this.#pendingRowIds.delete(row.rowid);
        return;
      }
      this.#addEdge({
        parentThreadId: row.thread_id,
        childThreadId: extractedThreadId,
        childEnvironmentId,
        launchedAt,
        rowid: row.rowid,
        version,
      });
      this.#pendingRowIds.delete(row.rowid);
      return;
    }

    const firstSeen = this.#pendingRowIds.get(row.rowid);
    const now = this.#now();
    const active =
      ACTIVE_TOOL_STATUSES.has(row.status) ||
      (payloadStatus !== null && ACTIVE_TOOL_STATUSES.has(payloadStatus));
    const updatedAt = validTimestamp(row.updated_at);
    if (
      !active &&
      now - (updatedAt === null ? (firstSeen ?? now) : Date.parse(updatedAt)) > this.#pendingTtlMs
    ) {
      this.#pendingRowIds.delete(row.rowid);
      return;
    }
    if (firstSeen === undefined) {
      if (this.#pendingRowIds.size >= this.#maxPending) {
        const oldest = this.#pendingRowIds.keys().next();
        if (!oldest.done) this.#pendingRowIds.delete(oldest.value);
      }
      this.#pendingRowIds.set(row.rowid, now);
    }
  }

  #addEdge(edge: LaunchEdge): void {
    this.#edgesByRowId.set(edge.rowid, edge);
    for (const [index, id] of [
      [this.#edgesByParent, edge.parentThreadId],
      [this.#edgesByChild, edge.childThreadId],
    ] as const) {
      const edges = index.get(id);
      if (edges) edges.add(edge);
      else index.set(id, new Set([edge]));
    }
  }

  #removeEdge(rowid: number): void {
    const edge = this.#edgesByRowId.get(rowid);
    if (!edge) return;
    this.#edgesByRowId.delete(rowid);
    for (const [index, id] of [
      [this.#edgesByParent, edge.parentThreadId],
      [this.#edgesByChild, edge.childThreadId],
    ] as const) {
      const edges = index.get(id);
      edges?.delete(edge);
      if (edges?.size === 0) index.delete(id);
    }
  }

  #readRelations(
    database: DatabaseSync,
    threadId: string,
    localEnvironmentId: string,
    queriedEnvironmentId: string,
  ): ThreadLaunchRelationsResult {
    const isLocalQuery = queriedEnvironmentId === localEnvironmentId;
    const adjacent = () =>
      isLocalQuery
        ? [
            ...(this.#edgesByParent.get(threadId) ?? []),
            ...[...(this.#edgesByChild.get(threadId) ?? [])].filter(
              (edge) => edge.childEnvironmentId === localEnvironmentId,
            ),
          ]
        : [...(this.#edgesByChild.get(threadId) ?? [])].filter(
            (edge) => edge.childEnvironmentId === queriedEnvironmentId,
          );
    this.#refreshRows(
      database,
      adjacent()
        .filter((edge) => edge.version !== this.#lastDataVersion)
        .map((edge) => edge.rowid),
      this.#lastDataVersion,
    );
    const pairs = new Map<string, LaunchEdge>();
    for (const edge of adjacent()) {
      const key = `${edge.parentThreadId}\u0000${edge.childEnvironmentId}\u0000${edge.childThreadId}`;
      const previous = pairs.get(key);
      if (!previous || Date.parse(edge.launchedAt) < Date.parse(previous.launchedAt))
        pairs.set(key, edge);
    }
    const candidates: Array<{
      readonly edge: LaunchEdge;
      readonly direction: ThreadLaunchDirection;
      readonly neighborThreadId: string;
      readonly neighborEnvironmentId: string;
    }> = [];
    for (const edge of pairs.values()) {
      const child = isLocalQuery && edge.parentThreadId === threadId;
      candidates.push({
        edge,
        direction: child ? "child" : "parent",
        neighborThreadId: child ? edge.childThreadId : edge.parentThreadId,
        neighborEnvironmentId: child ? edge.childEnvironmentId : localEnvironmentId,
      });
    }
    candidates.sort(
      (left, right) =>
        Date.parse(right.edge.launchedAt) - Date.parse(left.edge.launchedAt) ||
        left.neighborThreadId.localeCompare(right.neighborThreadId) ||
        left.neighborEnvironmentId.localeCompare(right.neighborEnvironmentId),
    );

    const relations: ThreadLaunchRelation[] = [];
    for (let offset = 0; offset < candidates.length; offset += this.#maxRelations + 1) {
      const selected = candidates.slice(offset, offset + this.#maxRelations + 1);
      const ids = [
        ...new Set(
          selected.flatMap(({ edge }) =>
            edge.childEnvironmentId === localEnvironmentId
              ? [edge.parentThreadId, edge.childThreadId]
              : [edge.parentThreadId],
          ),
        ),
      ];
      const states = this.#readThreadStates(database, ids);
      for (const { edge, direction } of selected) {
        const parent = states.get(edge.parentThreadId);
        if (parent === undefined || parent.deleted_at !== null) {
          continue;
        }
        const isRemoteChild = edge.childEnvironmentId !== localEnvironmentId;
        let targetArchived: boolean;
        if (isRemoteChild) {
          targetArchived = direction === "parent" ? parent.archived_at !== null : false;
        } else {
          const child = states.get(edge.childThreadId);
          if (child === undefined || child.deleted_at !== null || !child.topLevel) {
            continue;
          }
          targetArchived =
            direction === "parent" ? parent.archived_at !== null : child.archived_at !== null;
        }
        if (relations.length === this.#maxRelations)
          return { threadId, relations, truncated: true };
        relations.push({
          source: "t3_thread_launch",
          direction,
          parentThreadId: edge.parentThreadId,
          childThreadId: edge.childThreadId,
          parentEnvironmentId: localEnvironmentId,
          childEnvironmentId: edge.childEnvironmentId,
          launchedAt: edge.launchedAt,
          targetArchived,
        });
      }
    }
    return {
      threadId,
      relations,
      truncated: false,
    };
  }

  #readThreadStates(
    database: DatabaseSync,
    threadIds: ReadonlyArray<string>,
  ): ReadonlyMap<string, ThreadStateRow> {
    if (threadIds.length === 0) return new Map();
    const rows = database
      .prepare(
        `SELECT thread_id, archived_at, deleted_at,
           CASE WHEN json_valid(payload_json) THEN
             json_type(payload_json, '$.lineage.parentThreadId') = 'null' AND
             json_type(payload_json, '$.lineage.relationshipToParent') = 'null' AND
             json_type(payload_json, '$.forkedFrom') = 'null' END AS top_level
         FROM orchestration_v2_projection_threads
         WHERE thread_id IN (SELECT value FROM json_each(?))
           AND json_valid(payload_json)`,
      )
      .all(JSON.stringify(threadIds));
    const states = new Map<string, ThreadStateRow>();
    for (const row of rows) {
      const parsed = parseThreadStateRow(row);
      if (parsed !== null) states.set(parsed.thread_id, parsed);
    }
    return states;
  }

  #readDataVersion(database: DatabaseSync): number {
    const row = database.prepare("PRAGMA data_version").get();
    return (isRecord(row) ? readFiniteNumber(row.data_version) : null) ?? 0;
  }

  #readMaxRowId(database: DatabaseSync): number {
    const row = database
      .prepare("SELECT MAX(rowid) AS max_rowid FROM orchestration_v2_projection_turn_items")
      .get();
    return Math.max(0, Math.trunc((isRecord(row) ? readFiniteNumber(row.max_rowid) : null) ?? 0));
  }

  #resetIndex(): void {
    this.#edgesByParent = new Map();
    this.#edgesByChild = new Map();
    this.#edgesByRowId = new Map();
    this.#pendingRowIds = new Map();
    this.#maxRowId = 0;
    this.#lastDataVersion = -1;
    this.#initialized = false;
  }

  #closeDatabase(): void {
    const database = this.#database;
    this.#database = null;
    this.#identity = null;
    if (database === null) return;
    try {
      database.close();
    } catch {
      // Closing a read-only handle is best effort during shutdown or replacement.
    }
  }
}
