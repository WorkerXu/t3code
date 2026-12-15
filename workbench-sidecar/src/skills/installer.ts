import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import { SidecarError } from "../errors.ts";
import type { MagpieClient, SerialQueue } from "../magpie.ts";
import { isRecord } from "../util.ts";
import { ensureSkillManualOnlyConfig } from "./manualConfig.ts";
import type { SkillPreview, SkillsShService } from "./skills-sh.ts";
import {
  DEFAULT_TAR_LIMITS,
  parseTarGz,
  selectSubtree,
  stripCommonRoot,
  writeTarEntries,
  type TarLimits,
} from "./tar.ts";
import {
  readMagpieEnabledAgents,
  type MagpieLibrarySnapshot,
  type MagpieStatus,
  type TargetDescription,
} from "./targets.ts";

export type TargetMode = "agent" | "magpie";
export type InstallResolution = "ask" | "reuse" | "overwrite";

export interface InstallInput {
  readonly environmentId: string;
  readonly instanceId: string;
  readonly targetMode: TargetMode;
  readonly source: string;
  readonly skillId: string;
  readonly commitSha: string;
  readonly resolution: InstallResolution;
  readonly manualOnly?: boolean | undefined;
}

export interface ConflictInput {
  readonly environmentId: string;
  readonly instanceId: string;
  readonly targetMode: TargetMode;
  readonly source: string;
  readonly skillId: string;
  readonly commitSha?: string | undefined;
}

export interface ExistingSkillInfo {
  readonly name: string;
  readonly agents: readonly string[];
  readonly source: string | null;
}

export interface ConflictResult {
  readonly conflict: boolean;
  readonly skillName: string;
  readonly targetPath: string;
  readonly sourceMatches?: boolean;
  readonly canOverwrite: boolean;
  readonly overwriteBlockedReason?: string;
  readonly existing?: ExistingSkillInfo;
}

export interface InstallResult {
  readonly status: "installed" | "overwritten" | "reused";
  readonly skillName: string;
  readonly targetPath: string;
  readonly targetMode: TargetMode;
  /** Null when the target (Magpie) installs from the repository's HEAD. */
  readonly commitSha: string | null;
  readonly manualOnly?: boolean | undefined;
}

export type ResolveTarget = (
  environmentId: string,
  instanceId: string,
) => Promise<TargetDescription>;

const SKILL_DIR_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const MAGPIE_INSTALL_TIMEOUT_MS = 60_000;

interface MagpieProbeCandidate {
  readonly path: string;
  readonly name: string;
}

function pickMagpieProbeCandidate(
  probeResponse: unknown,
  skillName: string,
  skillId: string,
): MagpieProbeCandidate | null {
  if (!isRecord(probeResponse) || !Array.isArray(probeResponse.candidates)) return null;
  const candidates: MagpieProbeCandidate[] = probeResponse.candidates
    .filter(isRecord)
    .map((entry) => ({
      path: typeof entry.path === "string" ? entry.path.trim() : null,
      name: typeof entry.name === "string" ? entry.name.trim() : "",
    }))
    .filter((entry): entry is MagpieProbeCandidate => entry.path !== null);
  if (candidates.length === 0) return null;

  const exactCaseName = candidates.find((entry) => entry.name === skillName.trim());
  if (exactCaseName !== undefined) return exactCaseName;

  const targetName = skillName.trim().toLowerCase();
  const targetSkillId = (skillId.split("/").pop() ?? skillId).trim().toLowerCase();

  const exactName = candidates.find((entry) => entry.name.toLowerCase() === targetName);
  if (exactName !== undefined) return exactName;

  const skillIdName = candidates.find((entry) => entry.name.toLowerCase() === targetSkillId);
  if (skillIdName !== undefined) return skillIdName;

  const pathMatches = candidates.filter((entry) => {
    if (entry.path.length === 0) return false;
    const base = (entry.path.split("/").pop() ?? entry.path).toLowerCase();
    return base === targetName || base === targetSkillId;
  });
  if (pathMatches.length === 1) return pathMatches[0]!;
  return null;
}

function sameNormalizedMagpieRepo(stored: string | null, sourceRepo: string): boolean {
  if (stored === null) return false;
  const hashIndex = stored.indexOf("#");
  if (hashIndex <= 0) return false;
  const normalizedRequested = normalizeMagpieSource({
    repo: sourceRepo,
    skillPath: "",
    fallbackName: "",
  });
  if (normalizedRequested === null) return false;
  const requestedRepo = normalizedRequested.slice(0, normalizedRequested.indexOf("#"));
  return stored.slice(0, hashIndex) === requestedRepo;
}

export function safeSkillDirName(name: string, fallback: string): string {
  const candidate = name.trim();
  if (SKILL_DIR_NAME.test(candidate)) return candidate;
  const base = fallback.split("/").filter(Boolean).pop() ?? "";
  const sanitized = base.replace(/[^A-Za-z0-9._-]/gu, "-").replace(/^[^A-Za-z0-9]+/u, "");
  if (sanitized.length > 0 && sanitized.length <= 64) return sanitized;
  throw new SidecarError("invalid_skill_name", "The skill has no usable folder name.", 400);
}

export class PathLock {
  readonly #locks = new Map<string, Promise<unknown>>();

  run<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.#locks.get(key) ?? Promise.resolve();
    const next = previous.then(task, task);
    const settled = next.then(
      () => undefined,
      () => undefined,
    );
    this.#locks.set(key, settled);
    return next.finally(() => {
      if (this.#locks.get(key) === settled) this.#locks.delete(key);
    });
  }
}

/**
 * Two strings for the same folder must share one lock. Symlinked parents (and
 * case-insensitive filesystems) otherwise let two installs race on one path.
 * Folding case everywhere is conservative: at worst two differently-cased
 * folders wait for each other.
 */
export async function resolvePathLockKey(targetPath: string): Promise<string> {
  const parent = path.dirname(targetPath);
  await fs.mkdir(parent, { recursive: true });
  const realParent = await fs.realpath(parent).catch(() => path.resolve(parent));
  return path.join(realParent, path.basename(targetPath)).toLowerCase();
}

async function lstatOrNull(target: string) {
  try {
    return await fs.lstat(target);
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return null;
    throw error;
  }
}

/**
 * A backup that is a symlink must only lose the link: the target is somebody
 * else's directory (a Magpie library skill), never ours to delete.
 */
export async function removeBackup(backup: string): Promise<void> {
  const stats = await lstatOrNull(backup);
  if (stats === null) return;
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    await fs.unlink(backup);
    return;
  }
  await fs.rm(backup, { recursive: true, force: true });
}

export async function atomicReplaceDirectory(
  targetPath: string,
  populate: (staged: string) => Promise<void>,
  options: { readonly rename?: (from: string, to: string) => Promise<void> } = {},
): Promise<void> {
  const rename = options.rename ?? fs.rename;
  const parent = path.dirname(targetPath);
  await fs.mkdir(parent, { recursive: true });
  const stageRoot = await fs.mkdtemp(path.join(parent, ".workbench-stage-"));
  const staged = path.join(stageRoot, "payload");
  try {
    await populate(staged);
    const existing = await lstatOrNull(targetPath);
    const backup =
      existing === null ? null : path.join(parent, `.workbench-backup-${randomUUID()}`);
    if (backup !== null) {
      await rename(targetPath, backup);
    }
    try {
      await rename(staged, targetPath);
    } catch (error) {
      const stageMessage = error instanceof Error ? error.message : "unknown error";
      if (backup !== null) {
        try {
          await rename(backup, targetPath);
        } catch (rollbackError) {
          const rollbackMessage =
            rollbackError instanceof Error ? rollbackError.message : "unknown error";
          throw new SidecarError(
            "install_rollback_failed",
            `Could not install the skill (${stageMessage}), and the previous copy could not be restored (${rollbackMessage}). The previous copy is preserved at ${backup}.`,
            500,
            { backupPath: backup, backupRetained: true },
          );
        }
        throw new SidecarError(
          "install_failed",
          "Could not move the staged skill into place; the previous copy was restored.",
          500,
        );
      }
      throw new SidecarError(
        "install_failed",
        `Could not move the staged skill into place (${stageMessage}).`,
        500,
      );
    }
    if (backup !== null) await removeBackup(backup).catch(() => undefined);
  } finally {
    await fs.rm(stageRoot, { recursive: true, force: true }).catch(() => undefined);
  }
}

export function normalizeMagpieSource(input: {
  readonly repo: string | null;
  readonly skillPath: string | null;
  readonly fallbackName: string;
}): string | null {
  if (input.repo === null) return null;
  const repo = input.repo
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//u, "")
    .replace(/^ssh:\/\//u, "")
    .replace(/^git@github\.com:/u, "")
    .replace(/^git@/u, "")
    .replace(/^github\.com\//u, "")
    .replace(/\.git$/u, "")
    .replace(/\/+$/u, "");
  if (repo.length === 0) return null;
  // GitHub owner/repo names are case-insensitive; a skill path inside the
  // repository is not, and collapsing its case would merge distinct skills.
  const skillPath = (input.skillPath ?? input.fallbackName)
    .trim()
    .replace(/^\/+/u, "")
    .replace(/\/+$/u, "");
  return `${repo}#${skillPath}`;
}

function readLibrarySkills(
  library: Readonly<Record<string, unknown>> | null,
): readonly Readonly<Record<string, unknown>>[] {
  if (library === null) return [];
  const skills = library.skills;
  if (!Array.isArray(skills)) {
    throw new SidecarError(
      "magpie_invalid_response",
      "Magpie's skill library response is incomplete.",
      502,
    );
  }
  return skills.filter(isRecord);
}

function readAgents(entry: Readonly<Record<string, unknown>>): string[] {
  const agents = entry.agents;
  if (!Array.isArray(agents)) return [];
  return agents.filter((agent): agent is string => typeof agent === "string");
}

export function resolveMagpieTargetAgents(input: {
  readonly existingAgents?: readonly string[];
  readonly agentId: string;
  readonly library: Readonly<Record<string, unknown>>;
}): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  const add = (id: string) => {
    if (id.length === 0 || seen.has(id)) return;
    seen.add(id);
    result.push(id);
  };
  for (const existing of input.existingAgents ?? []) {
    add(existing);
  }
  const desired = new Set<string>([input.agentId, ...readMagpieEnabledAgents(input.library)]);
  for (const id of [...desired].sort()) {
    add(id);
  }
  return result;
}

function readMagpieSource(entry: Readonly<Record<string, unknown>>): string | null {
  const source = entry.source;
  const fallbackName = typeof entry.name === "string" ? entry.name : "";
  if (isRecord(source)) {
    const repo =
      typeof source.repo === "string"
        ? source.repo
        : typeof source.dir === "string"
          ? source.dir
          : typeof source.url === "string"
            ? source.url
            : null;
    return normalizeMagpieSource({
      repo,
      skillPath:
        typeof source.path === "string"
          ? source.path
          : typeof entry.path === "string"
            ? entry.path
            : null,
      fallbackName,
    });
  }
  if (typeof source === "string") {
    const trimmed = source.trim();
    // Magpie also lists local/link installs; an absolute path can never be
    // the GitHub source a skills.sh install pinned.
    if (
      trimmed.length === 0 ||
      trimmed.startsWith("/") ||
      trimmed.startsWith("~") ||
      /^[A-Za-z]:/u.test(trimmed)
    ) {
      return null;
    }
    if (typeof entry.kind === "string" && entry.kind !== "github" && entry.kind !== "repo") {
      return null;
    }
    return normalizeMagpieSource({
      repo: trimmed,
      skillPath: typeof entry.path === "string" ? entry.path : null,
      fallbackName,
    });
  }
  if (typeof entry.repo === "string") {
    return normalizeMagpieSource({
      repo: entry.repo,
      skillPath: typeof entry.path === "string" ? entry.path : null,
      fallbackName,
    });
  }
  return null;
}

export interface InstallerOptions {
  readonly skills: SkillsShService;
  readonly magpie: MagpieClient;
  readonly resolveTarget: ResolveTarget;
  /**
   * Fresh Magpie state. It is re-read inside the serial write queue so a
   * shared-mode switch or a broken library file aborts before any write.
   */
  readonly readLibrary: () => Promise<MagpieLibrarySnapshot>;
  readonly lock?: PathLock;
  readonly magpieWrites: SerialQueue;
  readonly tarLimits?: TarLimits;
  readonly homeDir?: string;
}

export class Installer {
  readonly #skills: SkillsShService;
  readonly #magpie: MagpieClient;
  readonly #resolveTarget: ResolveTarget;
  readonly #readLibrary: () => Promise<MagpieLibrarySnapshot>;
  readonly #lock: PathLock;
  readonly #magpieWrites: SerialQueue;
  readonly #tarLimits: TarLimits;
  readonly #homeDir: string | undefined;

  constructor(options: InstallerOptions) {
    this.#skills = options.skills;
    this.#magpie = options.magpie;
    this.#resolveTarget = options.resolveTarget;
    this.#readLibrary = options.readLibrary;
    this.#lock = options.lock ?? new PathLock();
    this.#magpieWrites = options.magpieWrites;
    this.#tarLimits = options.tarLimits ?? DEFAULT_TAR_LIMITS;
    this.#homeDir = options.homeDir ? path.resolve(options.homeDir) : undefined;
  }

  async checkConflict(input: ConflictInput): Promise<ConflictResult> {
    const target = await this.#targetsFor(input);
    const preview = await this.#previewFor(input.source, input.skillId, input.commitSha);
    const skillName = safeSkillDirName(preview.name, input.skillId);

    if (input.targetMode === "magpie") {
      const snapshot = await this.#requireLibrarySnapshot();
      return this.#checkMagpieConflict({
        target,
        snapshot,
        skillName,
        skillId: input.skillId,
        source: input.source,
        skillPath: preview.skillPath,
      });
    }

    const targetPath = path.join(target.agentSkillsDir, skillName);
    const existing = await lstatOrNull(targetPath);
    return {
      conflict: existing !== null,
      skillName,
      targetPath,
      canOverwrite: true,
    };
  }

  async install(input: InstallInput): Promise<InstallResult> {
    const target = await this.#targetsFor(input);
    const preview = await this.#previewFor(input.source, input.skillId, input.commitSha);
    const skillName = safeSkillDirName(preview.name, input.skillId);

    if (input.targetMode === "magpie") {
      return this.#magpieWrites.run(() =>
        this.#installToMagpie({ input, target, preview, skillName }),
      );
    }

    const manualOnly = input.manualOnly === true;
    const targetPath = path.join(target.agentSkillsDir, skillName);
    const lockKey = await resolvePathLockKey(targetPath);
    return this.#lock.run(lockKey, async () => {
      const existing = await lstatOrNull(targetPath);
      if (existing !== null && input.resolution === "ask") {
        throw new SidecarError(
          "skill_conflict",
          "A skill with this name already exists in the target folder.",
          409,
          { conflict: true, skillName, targetPath },
        );
      }
      if (existing !== null && input.resolution === "reuse") {
        if (manualOnly) {
          await this.#applyManualOnlyToExistingDir(targetPath, [
            target.agentSkillsDir,
            ...(target.magpie.libraryDir ? [target.magpie.libraryDir] : []),
            ...(this.#homeDir ? [this.#homeDir] : []),
          ]);
        }
        return {
          status: "reused",
          skillName,
          targetPath,
          targetMode: "agent",
          commitSha: input.commitSha,
          manualOnly,
        };
      }
      const archive = await this.#skills.downloadArchive(input.source, input.commitSha);
      const allEntries = stripCommonRoot(parseTarGz(archive, this.#tarLimits));
      const entries = selectSubtree(allEntries, preview.skillPath);
      await atomicReplaceDirectory(targetPath, async (staged) => {
        await writeTarEntries(entries, staged);
        // A symlinked or directory `SKILL.md` would make the provider load
        // something other than the file the repository pinned.
        const manifest = await lstatOrNull(path.join(staged, "SKILL.md"));
        if (manifest === null || !manifest.isFile()) {
          throw new SidecarError(
            "skill_manifest_invalid",
            "The staged skill has no regular SKILL.md file.",
            400,
          );
        }
        if (manualOnly) {
          ensureSkillManualOnlyConfig(staged);
        }
      });
      return {
        status: existing === null ? "installed" : "overwritten",
        skillName,
        targetPath,
        targetMode: "agent",
        commitSha: input.commitSha,
        manualOnly,
      };
    });
  }

  async #targetsFor(input: {
    readonly environmentId: string;
    readonly instanceId: string;
    readonly targetMode: TargetMode;
  }): Promise<TargetDescription> {
    const target = await this.#resolveTarget(input.environmentId, input.instanceId);
    if (input.targetMode === "magpie") {
      if (!target.magpie.available) {
        throw new SidecarError(
          "magpie_unavailable",
          target.magpie.disabledReason ?? "Magpie's skill library is not available.",
          400,
        );
      }
      if (target.magpie.sharedMode === true) {
        throw new SidecarError(
          "magpie_shared_mode",
          "Magpie shares one skill folder across agents, so per-agent installs are disabled.",
          400,
        );
      }
    }
    return target;
  }

  async #previewFor(
    source: string,
    skillId: string,
    commitSha: string | undefined,
  ): Promise<SkillPreview> {
    const preview = await this.#skills.preview({ source, skillId });
    if (commitSha !== undefined && preview.commitSha !== commitSha) {
      throw new SidecarError(
        "commit_mismatch",
        "The repository moved; preview it again before installing.",
        409,
      );
    }
    return preview;
  }

  async #checkMagpieConflict(input: {
    readonly target: TargetDescription;
    readonly snapshot: MagpieLibrarySnapshot & { readonly kind: "ok" };
    readonly skillName: string;
    readonly skillId: string;
    readonly source: string;
    readonly skillPath: string;
  }): Promise<ConflictResult> {
    const library = input.snapshot.library;
    const existing = readLibrarySkills(library).find((entry) => entry.name === input.skillName);
    const libraryDir = this.#libraryDirFrom(library, input.target.magpie);
    const targetPath = path.join(libraryDir, "skills", input.skillName);
    if (existing === undefined) {
      return { conflict: false, skillName: input.skillName, targetPath, canOverwrite: true };
    }
    const stored = readMagpieSource(existing);
    const sourceMatches = await this.#magpieSourceMatches({
      stored,
      source: input.source,
      skillPath: input.skillPath,
      skillName: input.skillName,
      skillId: input.skillId,
    });
    return {
      conflict: true,
      skillName: input.skillName,
      targetPath,
      sourceMatches,
      canOverwrite: sourceMatches,
      ...(sourceMatches
        ? {}
        : {
            overwriteBlockedReason:
              "This skill in Magpie's library came from another source, so it cannot be overwritten here.",
          }),
      existing: {
        name: input.skillName,
        agents: readAgents(existing),
        source: stored,
      },
    };
  }

  async #magpieSourceMatches(input: {
    readonly stored: string | null;
    readonly source: string;
    readonly skillPath: string;
    readonly skillName: string;
    readonly skillId: string;
  }): Promise<boolean> {
    if (input.stored === null) return false;
    const requested = normalizeMagpieSource({
      repo: input.source,
      skillPath: input.skillPath,
      fallbackName: input.skillName,
    });
    if (requested !== null && requested === input.stored) return true;
    // Subpaths inside a repository are case-sensitive; a case-only difference
    // is a distinct path, never a multi-target alias to probe around.
    if (requested !== null && requested.toLowerCase() === input.stored.toLowerCase()) return false;
    if (!sameNormalizedMagpieRepo(input.stored, input.source)) return false;
    const probed = await this.#magpie
      .call(
        "/api/library/skills/probe",
        { source: input.source },
        { timeoutMs: MAGPIE_INSTALL_TIMEOUT_MS },
      )
      .catch(() => null);
    const candidate = pickMagpieProbeCandidate(probed, input.skillName, input.skillId);
    if (candidate === null) return false;
    const authoritative = normalizeMagpieSource({
      repo: input.source,
      skillPath: candidate.path,
      fallbackName: candidate.name || input.skillName,
    });
    return authoritative !== null && authoritative === input.stored;
  }

  #magpieLibraryDirOf(magpie: MagpieStatus): string {
    if (magpie.libraryDir === undefined) {
      throw new SidecarError("magpie_unavailable", "Magpie's library folder is unknown.", 400);
    }
    return magpie.libraryDir;
  }

  #libraryDirFrom(library: Readonly<Record<string, unknown>>, magpie: MagpieStatus): string {
    if (typeof library.dir === "string" && library.dir.trim().length > 0) {
      return library.dir.trim().replace(/\/+$/u, "");
    }
    return this.#magpieLibraryDirOf(magpie);
  }

  async #requireLibrarySnapshot(): Promise<MagpieLibrarySnapshot & { readonly kind: "ok" }> {
    const snapshot = await this.#readLibrary();
    if (snapshot.kind === "missing") {
      throw new SidecarError(
        "magpie_library_unavailable",
        "Magpie's skill library is missing or no longer configured.",
        400,
      );
    }
    if (snapshot.kind === "invalid") {
      throw new SidecarError("magpie_library_unreadable", snapshot.message, 400);
    }
    return snapshot;
  }

  async #installToMagpie(input: {
    readonly input: InstallInput;
    readonly target: TargetDescription;
    readonly preview: SkillPreview;
    readonly skillName: string;
  }): Promise<InstallResult> {
    // The snapshot is read inside the serial queue, right before the first
    // write, so a shared-mode switch after `targets` cannot slip through.
    const snapshot = await this.#requireLibrarySnapshot();
    const library = snapshot.library;
    if (library.sharedSkills === true) {
      throw new SidecarError(
        "magpie_shared_mode",
        "Magpie shares one skill folder across agents, so per-agent installs are disabled.",
        400,
      );
    }
    const agentId = input.target.magpie.agentId;
    if (agentId === undefined) {
      throw new SidecarError(
        "magpie_unavailable",
        "Magpie has no agent id for this provider.",
        400,
      );
    }
    const manualOnly = input.input.manualOnly === true;
    const routerEnabled = library.skillRouter === true;
    const existing = readLibrarySkills(library).find((entry) => entry.name === input.skillName);
    const libraryDir = this.#libraryDirFrom(library, input.target.magpie);
    const targetPath = path.join(libraryDir, "skills", input.skillName);
    const allowedRoots = [
      libraryDir,
      input.target.agentSkillsDir,
      ...(this.#homeDir ? [this.#homeDir] : []),
    ];

    if (existing !== undefined) {
      if (input.input.resolution === "ask") {
        throw new SidecarError(
          "skill_conflict",
          "A skill with this name already exists in Magpie's library.",
          409,
          { conflict: true, skillName: input.skillName, targetPath },
        );
      }
      const stored = readMagpieSource(existing);
      const targetAgents = resolveMagpieTargetAgents({
        existingAgents: readAgents(existing),
        agentId,
        library,
      });
      if (input.input.resolution === "reuse") {
        await this.#magpie.call("/api/library/skills/agents", {
          name: input.skillName,
          agents: targetAgents,
        });
        await this.#ensureRouterTurnedOn(routerEnabled, input.skillName);
        if (manualOnly) {
          await this.#applyManualOnlyToExistingDir(targetPath, allowedRoots);
        }
        return {
          status: "reused",
          skillName: input.skillName,
          targetPath,
          targetMode: "magpie",
          // Magpie installs from the repository's HEAD, not our pinned commit.
          commitSha: null,
          manualOnly,
        };
      }
      const sourceMatches = await this.#magpieSourceMatches({
        stored,
        source: input.input.source,
        skillPath: input.preview.skillPath,
        skillName: input.skillName,
        skillId: input.input.skillId,
      });
      if (!sourceMatches) {
        throw new SidecarError(
          "overwrite_blocked",
          "This skill in Magpie's library came from another source, so it cannot be overwritten here.",
          409,
          { sourceMatches: false },
        );
      }
      await this.#magpie.call(
        "/api/library/skills/update",
        {
          name: input.skillName,
          replace: true,
        },
        { timeoutMs: MAGPIE_INSTALL_TIMEOUT_MS },
      );
      await this.#magpie.call("/api/library/skills/agents", {
        name: input.skillName,
        agents: targetAgents,
      });
      await this.#ensureRouterTurnedOn(routerEnabled, input.skillName);
      if (manualOnly) {
        await this.#applyManualOnlyToExistingDir(targetPath, allowedRoots);
      }
      return {
        status: "overwritten",
        skillName: input.skillName,
        targetPath,
        targetMode: "magpie",
        commitSha: null,
        manualOnly,
      };
    }

    const targetAgents = resolveMagpieTargetAgents({ agentId, library });
    const installedName = await this.#installNewToMagpie({
      source: input.input.source,
      skillId: input.input.skillId,
      skillName: input.skillName,
      agents: targetAgents,
      library,
      libraryDir,
    });
    const installedPath = path.join(libraryDir, "skills", installedName);
    await this.#ensureRouterTurnedOn(routerEnabled, installedName);
    if (manualOnly) {
      await this.#applyManualOnlyToExistingDir(installedPath, allowedRoots);
    }
    return {
      status: "installed",
      skillName: installedName,
      targetPath: installedPath,
      targetMode: "magpie",
      commitSha: null,
      manualOnly,
    };
  }

  async #installNewToMagpie(input: {
    readonly source: string;
    readonly skillId: string;
    readonly skillName: string;
    readonly agents: readonly string[];
    readonly library: Readonly<Record<string, unknown>>;
    readonly libraryDir: string;
  }): Promise<string> {
    // Magpie's own probe is the source of truth for which repository path and
    // skill name Magpie accepts; calling it first also warms Magpie's download
    // cache so the subsequent install reuses the same archive.
    const probed = await this.#magpie.call(
      "/api/library/skills/probe",
      { source: input.source },
      { timeoutMs: MAGPIE_INSTALL_TIMEOUT_MS },
    );
    const candidate = pickMagpieProbeCandidate(probed, input.skillName, input.skillId);
    if (candidate === null) {
      throw new SidecarError(
        "magpie_skill_not_found",
        `Magpie could not find skill "${input.skillName}" in ${input.source}.`,
        422,
      );
    }
    const installedName =
      candidate.name.length > 0
        ? safeSkillDirName(candidate.name, input.skillName)
        : input.skillName;
    if (
      installedName !== input.skillName &&
      readLibrarySkills(input.library).some((entry) => entry.name === installedName)
    ) {
      throw new SidecarError(
        "skill_conflict",
        "A skill with this name already exists in Magpie's library.",
        409,
        {
          conflict: true,
          skillName: installedName,
          targetPath: path.join(input.libraryDir, "skills", installedName),
        },
      );
    }
    await this.#magpie.call(
      "/api/library/skills/install",
      {
        source: input.source,
        paths: [candidate.path],
        agents: [...input.agents],
      },
      { timeoutMs: MAGPIE_INSTALL_TIMEOUT_MS },
    );
    return installedName;
  }

  async #applyManualOnlyToExistingDir(
    targetPath: string,
    allowedRoots: readonly string[],
  ): Promise<void> {
    let realSkillDir: string;
    try {
      realSkillDir = await fs.realpath(targetPath);
    } catch {
      throw new SidecarError(
        "skill_manifest_invalid",
        "The target skill folder could not be resolved.",
        400,
      );
    }
    const resolvedRoots: string[] = [];
    for (const root of allowedRoots) {
      const normalized = path.resolve(root);
      resolvedRoots.push(normalized);
      const realRoot = await fs.realpath(normalized).catch(() => null);
      if (realRoot !== null && realRoot !== normalized) {
        resolvedRoots.push(realRoot);
      }
    }
    const insideAllowed = resolvedRoots.some(
      (root) => realSkillDir === root || realSkillDir.startsWith(`${root}${path.sep}`),
    );
    if (!insideAllowed) {
      throw new SidecarError(
        "forbidden_path",
        "Resolved skill directory is outside allowed skill folders.",
        403,
      );
    }
    const manifest = await lstatOrNull(path.join(realSkillDir, "SKILL.md"));
    if (manifest === null || !manifest.isFile()) {
      throw new SidecarError(
        "skill_manifest_invalid",
        "The target skill folder has no regular SKILL.md file.",
        400,
      );
    }
    ensureSkillManualOnlyConfig(realSkillDir);
  }

  async #ensureRouterTurnedOn(routerEnabled: boolean, skillName: string): Promise<void> {
    if (!routerEnabled) return;
    await this.#magpie.call("/api/library/skills/router-direct", { name: skillName, on: true });
  }
}
