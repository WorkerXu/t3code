import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

import { SidecarError } from "../errors.ts";
import type { Logger } from "../shared/logger.ts";
import { isRecord } from "../util.ts";
import type { HindsightClient } from "./hindsightClient.ts";
import {
  isScratchWorkspace,
  normalizeAbsoluteWorkspaceRoot,
  readConfigObject,
  resolveWorkspaceBankId,
  validateBankId,
} from "./projectMemoryConfig.ts";
import type {
  HindsightRepoEntityLabelGroup,
  HindsightRepoEntityLabelValue,
  RepoEntityLabelsSyncError,
  RepoEntityLabelsSyncResult,
} from "./types.ts";

const REPO_LABEL_GROUP_KEY = "repo";
const WORKSPACE_ROOT_LABEL_DESCRIPTION =
  "Workspace root (global rules, cross-repo conventions, shared tooling, host environment, or general fallback when no specific repository applies)";
const DEFAULT_INITIAL_DELAY_MS = 2_000;
const DEFAULT_POLL_INTERVAL_MS = 30_000;

const ALLOWED_REPO_GROUP_KEYS: ReadonlySet<string> = new Set([
  "key",
  "type",
  "tag",
  "optional",
  "description",
  "values",
  "fields",
]);

export interface ActiveMultiRepoProject {
  readonly workspaceRoot: string;
  readonly repoNames: readonly string[];
}

export interface RepoEntityLabelsSyncerOptions {
  readonly configPath?: string;
  readonly homeDir?: string;
  readonly t3StateDir?: string;
  readonly databasePath?: string;
  readonly hindsight: HindsightClient;
  readonly logger?: Logger;
  readonly initialDelayMs?: number;
  readonly pollIntervalMs?: number;
}

export interface RepoEntityLabelsSyncOnceOptions {
  readonly workspaceRoot?: string | null;
  readonly bankId?: string | null;
  readonly signal?: AbortSignal;
}

function openReadOnlySqlite(databasePath: string): DatabaseSync {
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

function listTableNames(db: DatabaseSync): ReadonlySet<string> {
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
    readonly name?: unknown;
  }>;
  const names = new Set<string>();
  for (const row of rows) {
    if (typeof row.name === "string") names.add(row.name);
  }
  return names;
}

function listColumnNames(db: DatabaseSync, tableName: string): ReadonlySet<string> {
  const rows = db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{
    readonly name?: unknown;
  }>;
  const names = new Set<string>();
  for (const row of rows) {
    if (typeof row.name === "string") names.add(row.name);
  }
  return names;
}

export function extractPathBasename(rawPath: string): string {
  const cleaned = rawPath.trim().replaceAll("\\", "/").replace(/\/+$/u, "");
  if (cleaned.length === 0) return "";
  const base = path.posix.basename(cleaned).trim();
  if (base.length === 0 || base === "." || base === ".." || base === "/") {
    return "";
  }
  return base;
}

export function parseTrackedFoldersJson(rawJson: unknown): readonly string[] {
  if (typeof rawJson !== "string" || rawJson.trim().length === 0) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed) || parsed.length === 0) return [];
  const names: string[] = [];
  for (const entry of parsed) {
    if (!isRecord(entry)) continue;
    const explicit = typeof entry.name === "string" ? entry.name.trim() : "";
    if (explicit.length > 0 && explicit !== "." && explicit !== "..") {
      names.push(explicit);
      continue;
    }
    if (typeof entry.path === "string") {
      const base = extractPathBasename(entry.path);
      if (base.length > 0) {
        names.push(base);
      }
    }
  }
  return names;
}

export function readActiveMultiRepoProjectsFromSqlite(
  databasePath: string,
): readonly ActiveMultiRepoProject[] {
  if (!existsSync(databasePath)) return [];
  let db: DatabaseSync | null = null;
  try {
    db = openReadOnlySqlite(databasePath);
    const tables = listTableNames(db);
    if (!tables.has("projection_projects")) return [];
    const columns = listColumnNames(db, "projection_projects");
    if (!columns.has("workspace_root") || !columns.has("tracked_folders_json")) {
      return [];
    }
    const whereClause = columns.has("deleted_at") ? "WHERE deleted_at IS NULL" : "";
    const rows = db
      .prepare(
        `SELECT workspace_root, tracked_folders_json FROM projection_projects ${whereClause}`,
      )
      .all() as Array<{
      readonly workspace_root?: unknown;
      readonly tracked_folders_json?: unknown;
    }>;

    const projects: ActiveMultiRepoProject[] = [];
    for (const row of rows) {
      const workspaceRoot = typeof row.workspace_root === "string" ? row.workspace_root.trim() : "";
      if (workspaceRoot.length === 0) continue;
      const repoNames = parseTrackedFoldersJson(row.tracked_folders_json);
      if (repoNames.length === 0) continue;
      projects.push({ workspaceRoot, repoNames });
    }
    return projects;
  } finally {
    db?.close();
  }
}

function compareLabelNames(a: string, b: string): number {
  const lowerA = a.toLowerCase();
  const lowerB = b.toLowerCase();
  if (lowerA !== lowerB) {
    return lowerA < lowerB ? -1 : 1;
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

export function buildRepoEntityLabelGroup(input: {
  readonly rootNames: Iterable<string>;
  readonly repoNames: Iterable<string>;
}): HindsightRepoEntityLabelGroup {
  const rootSet = new Set<string>();
  for (const raw of input.rootNames) {
    const trimmed = raw.trim();
    if (trimmed.length > 0) rootSet.add(trimmed);
  }
  const sortedRoots = [...rootSet].toSorted(compareLabelNames);

  const repoSet = new Set<string>();
  for (const raw of input.repoNames) {
    const trimmed = raw.trim();
    if (trimmed.length > 0 && !rootSet.has(trimmed)) {
      repoSet.add(trimmed);
    }
  }
  const sortedRepos = [...repoSet].toSorted(compareLabelNames);

  const values: HindsightRepoEntityLabelValue[] = [
    ...sortedRoots.map((value) => ({
      value,
      description: WORKSPACE_ROOT_LABEL_DESCRIPTION,
    })),
    ...sortedRepos.map((value) => ({
      value,
      description: `Repository ${value}`,
    })),
  ];

  const rootNamesText = sortedRoots.join(", ");
  const hasRootFallback = rootNamesText.length > 0;
  const description = hasRootFallback
    ? `Required repository or workspace root scope for every fact. Select one or more specific repository names whenever the fact belongs to specific repositories; for cross-repo conventions, global rules, shared tooling, host deployment/environment, or anything not tied to a specific repository, always select the workspace root name (${rootNamesText}). Never leave empty.`
    : "Repository or workspace root scope for this fact. Select one or more repository names when the fact belongs to specific repositories; leave empty if none applies.";

  return {
    key: REPO_LABEL_GROUP_KEY,
    type: "multi-values",
    tag: true,
    optional: !hasRootFallback,
    description,
    values,
  };
}

export function isSameRepoEntityLabelGroup(
  existing: Readonly<Record<string, unknown>>,
  target: HindsightRepoEntityLabelGroup,
): boolean {
  for (const key of Object.keys(existing)) {
    if (!ALLOWED_REPO_GROUP_KEYS.has(key)) return false;
  }
  if (existing.key !== target.key) return false;
  const existingType = existing.type === undefined ? "value" : existing.type;
  if (existingType !== target.type) return false;
  const existingTag = existing.tag === undefined ? false : existing.tag;
  if (existingTag !== target.tag) return false;
  const existingOptional = existing.optional === undefined ? true : existing.optional;
  if (existingOptional !== target.optional) return false;
  const existingDescription =
    existing.description === undefined
      ? ""
      : typeof existing.description === "string"
        ? existing.description
        : null;
  if (existingDescription !== target.description) return false;
  if (existing.fields !== undefined) {
    if (!isRecord(existing.fields) || Object.keys(existing.fields).length > 0) {
      return false;
    }
  }
  if (!Array.isArray(existing.values) || existing.values.length !== target.values.length) {
    return false;
  }
  for (let i = 0; i < target.values.length; i += 1) {
    const existingItem = existing.values[i];
    const targetItem = target.values[i]!;
    if (!isRecord(existingItem)) return false;
    for (const itemKey of Object.keys(existingItem)) {
      if (itemKey !== "value" && itemKey !== "description") return false;
    }
    if (existingItem.value !== targetItem.value) return false;
    const itemDescription =
      existingItem.description === undefined
        ? ""
        : typeof existingItem.description === "string"
          ? existingItem.description
          : null;
    if (itemDescription !== targetItem.description) return false;
  }
  return true;
}

export function mergeRepoEntityLabelGroup(
  existingLabels: readonly Readonly<Record<string, unknown>>[],
  target: HindsightRepoEntityLabelGroup,
): {
  readonly changed: boolean;
  readonly nextLabels: readonly Readonly<Record<string, unknown>>[];
} {
  const repoIndices: number[] = [];
  for (let i = 0; i < existingLabels.length; i += 1) {
    if (existingLabels[i]?.key === REPO_LABEL_GROUP_KEY) {
      repoIndices.push(i);
    }
  }

  if (repoIndices.length === 1) {
    const existingRepo = existingLabels[repoIndices[0]!]!;
    if (isSameRepoEntityLabelGroup(existingRepo, target)) {
      return { changed: false, nextLabels: existingLabels };
    }
  }

  const targetRecord: Readonly<Record<string, unknown>> = {
    key: target.key,
    type: target.type,
    tag: target.tag,
    optional: target.optional,
    description: target.description,
    values: target.values.map((entry) => ({
      value: entry.value,
      description: entry.description,
    })),
  };

  if (repoIndices.length === 0) {
    return {
      changed: true,
      nextLabels: [...existingLabels, targetRecord],
    };
  }

  const firstIndex = repoIndices[0]!;
  const nextLabels: Readonly<Record<string, unknown>>[] = [];
  for (let i = 0; i < existingLabels.length; i += 1) {
    const entry = existingLabels[i]!;
    if (i === firstIndex) {
      nextLabels.push(targetRecord);
    } else if (entry.key !== REPO_LABEL_GROUP_KEY) {
      nextLabels.push(entry);
    }
  }
  return { changed: true, nextLabels };
}

export class RepoEntityLabelsSyncer {
  readonly #configPath: string;
  readonly #homeDir: string;
  readonly #t3StateDir: string;
  readonly #databasePath: string;
  readonly #hindsight: HindsightClient;
  readonly #logger: Logger | null;
  readonly #initialDelayMs: number;
  readonly #pollIntervalMs: number;

  readonly #bankLocks = new Map<string, Promise<unknown>>();
  readonly #syncedFingerprints = new Map<string, string>();
  readonly #lastErrorKeyByBank = new Map<string, string>();
  #started = false;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #backgroundAbort: AbortController | null = null;

  constructor(options: RepoEntityLabelsSyncerOptions) {
    this.#homeDir = (options.homeDir ?? os.homedir()).replace(/\/+$/u, "");
    this.#configPath =
      options.configPath ?? path.join(this.#homeDir, ".hindsight", "coding-agent.json");
    this.#t3StateDir = (options.t3StateDir ?? path.join(this.#homeDir, ".t3", "userdata")).replace(
      /\/+$/u,
      "",
    );
    this.#databasePath = options.databasePath ?? path.join(this.#t3StateDir, "statev2.sqlite");
    this.#hindsight = options.hindsight;
    this.#logger = options.logger ?? null;
    this.#initialDelayMs = Math.max(0, options.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS);
    this.#pollIntervalMs = Math.max(0, options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
  }

  start(): void {
    if (this.#started) return;
    this.#started = true;
    this.#backgroundAbort = new AbortController();
    this.#scheduleNextTick(this.#initialDelayMs);
  }

  stop(): void {
    this.#started = false;
    if (this.#timer !== null) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
    if (this.#backgroundAbort !== null) {
      this.#backgroundAbort.abort();
      this.#backgroundAbort = null;
    }
  }

  #scheduleNextTick(delayMs: number): void {
    if (!this.#started) return;
    if (this.#timer !== null) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
    this.#timer = setTimeout(() => {
      this.#timer = null;
      void this.#runBackgroundTick();
    }, delayMs);
    this.#timer.unref();
  }

  async #runBackgroundTick(): Promise<void> {
    if (!this.#started) return;
    const signal = this.#backgroundAbort?.signal;
    try {
      await this.syncOnce(signal ? { signal } : {});
    } catch (error) {
      if (!signal?.aborted) {
        const message = error instanceof Error ? error.message : String(error);
        void this.#logger?.warn("hindsight.repo_labels_sync.tick_failed", { message });
      }
    } finally {
      if (this.#started && this.#pollIntervalMs > 0) {
        this.#scheduleNextTick(this.#pollIntervalMs);
      }
    }
  }

  #withBankLock<T>(bankId: string, operation: (wasQueued: boolean) => Promise<T>): Promise<T> {
    const previous = this.#bankLocks.get(bankId);
    const wasQueued = previous !== undefined;
    const base = previous ?? Promise.resolve();
    const current = base.then(
      () => operation(wasQueued),
      () => operation(wasQueued),
    );
    const tail = current.catch(() => undefined);
    this.#bankLocks.set(bankId, tail);
    void tail.finally(() => {
      if (this.#bankLocks.get(bankId) === tail) {
        this.#bankLocks.delete(bankId);
      }
    });
    return current;
  }

  #collectDesiredBanks(
    rawConfig: Record<string, unknown>,
  ): Map<string, { readonly rootNames: Set<string>; readonly repoNames: Set<string> }> {
    const projects = readActiveMultiRepoProjectsFromSqlite(this.#databasePath);
    const byBank = new Map<
      string,
      { readonly rootNames: Set<string>; readonly repoNames: Set<string> }
    >();

    for (const project of projects) {
      let normalizedRoot: string;
      try {
        normalizedRoot = normalizeAbsoluteWorkspaceRoot(project.workspaceRoot, this.#homeDir);
      } catch {
        continue;
      }
      if (isScratchWorkspace(normalizedRoot, this.#homeDir, this.#t3StateDir)) {
        continue;
      }

      const bankId = resolveWorkspaceBankId({
        workspaceRoot: normalizedRoot,
        rawConfig,
        homeDir: this.#homeDir,
        hindsight: this.#hindsight,
      });
      if (!bankId) continue;

      let entry = byBank.get(bankId);
      if (!entry) {
        entry = { rootNames: new Set<string>(), repoNames: new Set<string>() };
        byBank.set(bankId, entry);
      }

      const rootName = extractPathBasename(normalizedRoot);
      if (rootName.length > 0) {
        entry.rootNames.add(rootName);
      }
      for (const repoName of project.repoNames) {
        entry.repoNames.add(repoName);
      }
    }

    return byBank;
  }

  async #syncSingleBankLocked(
    bankId: string,
    targetGroup: HindsightRepoEntityLabelGroup,
    signal?: AbortSignal,
  ): Promise<"synced" | "skipped"> {
    if (targetGroup.values.length === 0) {
      return "skipped";
    }
    const fingerprint = JSON.stringify(targetGroup);
    if (this.#syncedFingerprints.get(bankId) === fingerprint) {
      return "skipped";
    }

    const existingLabels = await this.#hindsight.getBankEntityLabels(bankId, signal);
    const merged = mergeRepoEntityLabelGroup(existingLabels, targetGroup);
    if (!merged.changed) {
      this.#syncedFingerprints.set(bankId, fingerprint);
      this.#lastErrorKeyByBank.delete(bankId);
      return "skipped";
    }

    await this.#hindsight.updateBankEntityLabels(bankId, merged.nextLabels, signal);
    this.#syncedFingerprints.set(bankId, fingerprint);
    this.#lastErrorKeyByBank.delete(bankId);
    return "synced";
  }

  async syncOnce(
    options: RepoEntityLabelsSyncOnceOptions = {},
  ): Promise<RepoEntityLabelsSyncResult> {
    const rawConfig = readConfigObject(this.#configPath);
    const explicitBankId =
      options.bankId && options.bankId.trim().length > 0 ? validateBankId(options.bankId) : null;
    const explicitWorkspaceRoot =
      options.workspaceRoot && options.workspaceRoot.trim().length > 0
        ? normalizeAbsoluteWorkspaceRoot(options.workspaceRoot, this.#homeDir)
        : null;

    const isTargeted = explicitBankId !== null || explicitWorkspaceRoot !== null;
    let targetBankId: string | null = explicitBankId;

    if (targetBankId === null && explicitWorkspaceRoot !== null) {
      if (isScratchWorkspace(explicitWorkspaceRoot, this.#homeDir, this.#t3StateDir)) {
        return { ok: true, syncedBanks: [], skippedBanks: [], errors: [] };
      }
      targetBankId = resolveWorkspaceBankId({
        workspaceRoot: explicitWorkspaceRoot,
        rawConfig,
        homeDir: this.#homeDir,
        hindsight: this.#hindsight,
      });
      if (targetBankId === null) {
        return { ok: true, syncedBanks: [], skippedBanks: [], errors: [] };
      }
    }

    let desiredByBank: Map<
      string,
      { readonly rootNames: Set<string>; readonly repoNames: Set<string> }
    >;
    try {
      desiredByBank = this.#collectDesiredBanks(rawConfig);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const code = error instanceof SidecarError ? error.code : "state_unavailable";
      void this.#logger?.warn("hindsight.repo_labels_sync.read_state_failed", { code, message });
      return {
        ok: false,
        syncedBanks: [],
        skippedBanks: [],
        errors: [{ bankId: targetBankId ?? "*", code, message }],
      };
    }

    if (!isTargeted) {
      for (const cachedBankId of this.#syncedFingerprints.keys()) {
        if (!desiredByBank.has(cachedBankId)) {
          this.#syncedFingerprints.delete(cachedBankId);
          this.#lastErrorKeyByBank.delete(cachedBankId);
        }
      }
    }

    const syncedBanks: string[] = [];
    const skippedBanks: string[] = [];
    const errors: RepoEntityLabelsSyncError[] = [];

    const bankIdsToProcess: string[] = [];
    if (isTargeted) {
      if (targetBankId !== null) {
        if (!desiredByBank.has(targetBankId)) {
          skippedBanks.push(targetBankId);
          return { ok: true, syncedBanks, skippedBanks, errors };
        }
        bankIdsToProcess.push(targetBankId);
      }
    } else {
      bankIdsToProcess.push(...[...desiredByBank.keys()].toSorted());
    }

    for (const bankId of bankIdsToProcess) {
      const scoped = desiredByBank.get(bankId);
      if (!scoped) continue;
      const initialTargetGroup = buildRepoEntityLabelGroup(scoped);
      try {
        const outcome = await this.#withBankLock(bankId, (wasQueued) => {
          let targetGroup: HindsightRepoEntityLabelGroup | null = initialTargetGroup;
          if (wasQueued) {
            const latestConfig = readConfigObject(this.#configPath);
            const latestScoped = this.#collectDesiredBanks(latestConfig).get(bankId);
            targetGroup = latestScoped ? buildRepoEntityLabelGroup(latestScoped) : null;
          }
          if (!targetGroup) {
            return Promise.resolve("skipped" as const);
          }
          return this.#syncSingleBankLocked(bankId, targetGroup, options.signal);
        });
        if (outcome === "synced") {
          syncedBanks.push(bankId);
        } else {
          skippedBanks.push(bankId);
        }
      } catch (error) {
        if (options.signal?.aborted) {
          throw error;
        }
        const code = error instanceof SidecarError ? error.code : "hindsight_sync_failed";
        const message = error instanceof Error ? error.message : String(error);
        errors.push({ bankId, code, message });
        const errorKey = `${code}:${message}`;
        if (this.#lastErrorKeyByBank.get(bankId) !== errorKey) {
          this.#lastErrorKeyByBank.set(bankId, errorKey);
          void this.#logger?.warn("hindsight.repo_labels_sync.failed", {
            bankId,
            code,
            message,
          });
        }
      }
    }

    return {
      ok: errors.length === 0,
      syncedBanks,
      skippedBanks,
      errors,
    };
  }
}
