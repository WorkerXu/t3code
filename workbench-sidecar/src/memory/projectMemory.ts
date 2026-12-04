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

import { SidecarError } from "../errors.ts";
import { isRecord } from "../util.ts";

const PROJECT_RETAIN_TAG = "project:{gitProject}";
const BANK_ID_MAX_LEN = 128;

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

export interface ProjectMemoryServiceOptions {
  readonly configPath?: string;
  readonly homeDir?: string;
  readonly t3StateDir?: string;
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

export class ProjectMemoryService {
  readonly #configPath: string;
  readonly #homeDir: string;
  readonly #t3StateDir: string;
  #configLock: Promise<unknown> = Promise.resolve();

  constructor(options: ProjectMemoryServiceOptions = {}) {
    this.#homeDir = (options.homeDir ?? os.homedir()).replace(/\/+$/u, "");
    this.#configPath =
      options.configPath ?? path.join(this.#homeDir, ".hindsight", "coding-agent.json");
    this.#t3StateDir = options.t3StateDir ?? path.join(this.#homeDir, ".t3", "userdata");
  }

  #withConfigLock<T>(operation: () => Promise<T> | T): Promise<T> {
    const next = this.#configLock.then(operation, operation);
    this.#configLock = next.catch(() => {});
    return next;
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
}
