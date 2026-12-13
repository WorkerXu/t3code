import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

import { SidecarError } from "../errors.ts";
import type { ProjectWorkspacesReaderLike } from "../state/ProjectWorkspacesReader.ts";
import { isRecord } from "../util.ts";

const execFileAsync = promisify(execFile);

const GIT_TIMEOUT_MS = 5_000;
const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_SKILL_HEADER_BYTES = 8 * 1024;
const STATE_FILENAME = "antigravity-skill-excludes.json";
const MAX_SKILL_NAME_LENGTH = 160;

interface SyncStateFile {
  readonly version: 1;
  readonly byDirectory: Record<string, readonly string[]>;
}

export interface AntigravitySkillsSyncFailure {
  readonly directory: string;
  readonly error: string;
}

export interface AntigravitySkillsSyncResult {
  readonly projectId: string;
  readonly excludedSkills: readonly string[];
  readonly syncedDirectories: readonly string[];
  readonly unchangedDirectories: readonly string[];
  readonly skippedTracked: readonly string[];
  readonly failedDirectories: readonly AntigravitySkillsSyncFailure[];
}

export interface AntigravitySkillsSyncServiceOptions {
  readonly t3StateDir: string;
  readonly workbenchDataDir: string;
  readonly homeDir: string;
  readonly projectWorkspaces: ProjectWorkspacesReaderLike;
  readonly logger?: (message: string) => void;
}

function lstatSyncOrNull(targetPath: string): fs.Stats | null {
  try {
    return fs.lstatSync(targetPath);
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return null;
    throw error;
  }
}

function writeFileAtomicSync(filePath: string, content: string, mode?: number): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${String(process.pid)}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tempPath, content, {
      encoding: "utf8",
      ...(mode !== undefined ? { mode } : {}),
    });
    fs.renameSync(tempPath, filePath);
  } catch (error) {
    try {
      fs.unlinkSync(tempPath);
    } catch {
      // Best-effort temp cleanup
    }
    throw error;
  }
}

function isSafeAntigravitySkillName(raw: string): boolean {
  const name = raw.trim();
  if (!name || name.length > MAX_SKILL_NAME_LENGTH) return false;
  if (name.includes(":")) return false;
  if (name.includes("/") || name.includes("\\") || name.includes("..")) return false;
  if (/[\u0000-\u001f\u007f]/u.test(name)) return false;
  return true;
}

function dedupeCaseInsensitive(names: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of names) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const lower = trimmed.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    result.push(trimmed);
  }
  return result;
}

function parseFrontmatterName(header: string): string | null {
  const body = header.startsWith("\uFEFF") ? header.slice(1) : header;
  const lines = body.split(/\r?\n/u);
  if (lines.length < 2 || !/^---[ \t]*$/u.test(lines[0] ?? "")) return null;
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (/^(?:---|\.\.\.)[ \t]*$/u.test(line)) return null;
    const match = /^name[ \t]*:(.*)$/iu.exec(line);
    if (!match) continue;
    let raw = (match[1] ?? "").trim();
    if (
      (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) ||
      (raw.startsWith("'") && raw.endsWith("'") && raw.length >= 2)
    ) {
      raw = raw.slice(1, -1).trim();
    } else {
      const commentIdx = raw.search(/[ \t]+#/u);
      if (commentIdx !== -1) raw = raw.slice(0, commentIdx).trim();
    }
    return raw || null;
  }
  return null;
}

/**
 * Scans `~/.gemini/config/skills` one level deep to map SKILL.md frontmatter names
 * to their directory basenames (which Antigravity's `skills.json` `exclude` matches).
 */
function buildAntigravitySkillFolderMap(homeDir: string): Map<string, string> {
  const skillsDir = path.join(homeDir, ".gemini", "config", "skills");
  const map = new Map<string, string>();
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(skillsDir, { withFileTypes: true });
  } catch {
    return map;
  }

  for (const entry of entries) {
    const entryName = entry.name;
    if (!isSafeAntigravitySkillName(entryName)) continue;
    const entryPath = path.join(skillsDir, entryName);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(entryPath);
    } catch {
      continue;
    }
    if (!stat.isDirectory()) continue;

    map.set(entryName.toLowerCase(), entryName);

    const skillMdPath = path.join(entryPath, "SKILL.md");
    try {
      const mdStat = fs.statSync(skillMdPath);
      if (!mdStat.isFile()) continue;
      const fd = fs.openSync(skillMdPath, "r");
      try {
        const buf = Buffer.alloc(Math.min(mdStat.size, MAX_SKILL_HEADER_BYTES));
        const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
        const frontmatterName = parseFrontmatterName(buf.toString("utf8", 0, bytesRead));
        if (frontmatterName && !map.has(frontmatterName.toLowerCase())) {
          map.set(frontmatterName.toLowerCase(), entryName);
        }
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      // Ignore unreadable SKILL.md; folder basename mapping still applies.
    }
  }
  return map;
}

function readProjectDisabledSkillsFromSettings(t3StateDir: string, projectId: string): string[] {
  const settingsPath = path.join(t3StateDir, "settings.json");
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
  } catch {
    return [];
  }
  if (!isRecord(parsed)) return [];

  const result: string[] = [];
  if (Array.isArray(parsed.disabledSkills)) {
    for (const item of parsed.disabledSkills) {
      if (typeof item === "string" && item.trim()) {
        result.push(item.trim());
      }
    }
  }

  const projectOverrides = isRecord(parsed.projectSettingsOverrides)
    ? parsed.projectSettingsOverrides[projectId]
    : undefined;
  const disabledOverrides =
    isRecord(projectOverrides) && isRecord(projectOverrides.disabledSkills)
      ? projectOverrides.disabledSkills
      : undefined;

  if (disabledOverrides) {
    for (const [rawName, disabled] of Object.entries(disabledOverrides)) {
      const name = rawName.trim();
      if (!name || typeof disabled !== "boolean") continue;
      const lower = name.toLowerCase();
      for (let i = result.length - 1; i >= 0; i -= 1) {
        if (result[i]!.toLowerCase() === lower) {
          result.splice(i, 1);
        }
      }
      if (disabled) {
        result.push(name);
      }
    }
  }

  return dedupeCaseInsensitive(result);
}

function mergeThreadSkillOverrides(
  baseDisabled: readonly string[],
  skillOverrides: Readonly<Record<string, boolean>> | null | undefined,
): string[] {
  const result = dedupeCaseInsensitive(baseDisabled);
  if (!skillOverrides) return result;
  for (const [rawName, enabled] of Object.entries(skillOverrides)) {
    const name = rawName.trim();
    if (!name || typeof enabled !== "boolean") continue;
    const lower = name.toLowerCase();
    for (let i = result.length - 1; i >= 0; i -= 1) {
      if (result[i]!.toLowerCase() === lower) {
        result.splice(i, 1);
      }
    }
    if (!enabled) {
      result.push(name);
    }
  }
  return dedupeCaseInsensitive(result);
}

function mapExcludedSkillNames(
  rawDisabled: readonly string[],
  folderMap: ReadonlyMap<string, string>,
): string[] {
  const mappedNames: string[] = [];
  for (const raw of rawDisabled) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!isSafeAntigravitySkillName(trimmed)) continue;
    const resolved = folderMap.get(trimmed.toLowerCase()) ?? trimmed;
    mappedNames.push(resolved);
  }
  return dedupeCaseInsensitive(mappedNames).sort((a, b) => a.localeCompare(b));
}

async function runGit(
  cwd: string,
  args: readonly string[],
): Promise<{
  readonly ok: boolean;
  readonly stdout: string;
}> {
  try {
    const { stdout } = await execFileAsync("git", ["-C", cwd, ...args], {
      encoding: "utf8",
      timeout: GIT_TIMEOUT_MS,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    return { ok: true, stdout: stdout.trim() };
  } catch {
    return { ok: false, stdout: "" };
  }
}

async function inspectGitContext(
  realDir: string,
  manifestPath: string,
): Promise<{
  readonly topLevel: string;
  readonly repoRelPosix: string;
  readonly tracked: boolean;
} | null> {
  const top = await runGit(realDir, ["rev-parse", "--show-toplevel"]);
  if (!top.ok || !top.stdout) return null;

  let realTop: string;
  try {
    realTop = fs.realpathSync(top.stdout);
  } catch {
    realTop = path.resolve(top.stdout);
  }
  const rel = path.relative(realTop, manifestPath);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
  const repoRelPosix = rel.split(path.sep).join("/");
  const lsFiles = await runGit(realTop, ["ls-files", "--error-unmatch", "--", repoRelPosix]);
  return {
    topLevel: realTop,
    repoRelPosix,
    tracked: lsFiles.ok,
  };
}

async function ensureGitInfoExcludeEntry(topLevel: string, repoRelPosix: string): Promise<void> {
  const excludeRes = await runGit(topLevel, ["rev-parse", "--git-path", "info/exclude"]);
  if (!excludeRes.ok || !excludeRes.stdout) return;

  const excludePath = path.isAbsolute(excludeRes.stdout)
    ? excludeRes.stdout
    : path.resolve(topLevel, excludeRes.stdout);

  const anchoredPattern = `/${repoRelPosix}`;
  let existing = "";
  let existingMode: number | undefined;
  try {
    const stat = fs.statSync(excludePath);
    if (!stat.isFile()) return;
    existingMode = stat.mode & 0o777;
    existing = fs.readFileSync(excludePath, "utf8");
  } catch (error) {
    if ((error as { code?: string }).code !== "ENOENT") return;
  }

  const lines = existing.split(/\r?\n/u);
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (trimmed === anchoredPattern || trimmed === repoRelPosix) {
      return;
    }
  }

  const eol = existing.includes("\r\n") ? "\r\n" : "\n";
  const prefix =
    existing.length === 0 ? "" : existing.endsWith("\n") ? existing : `${existing}${eol}`;
  writeFileAtomicSync(excludePath, `${prefix}${anchoredPattern}${eol}`, existingMode);
}

function loadSyncState(statePath: string): {
  readonly byDirectory: Record<string, readonly string[]>;
} {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(statePath, "utf8"));
    if (!isRecord(parsed) || !isRecord(parsed.byDirectory)) {
      return { byDirectory: {} };
    }
    const byDirectory: Record<string, readonly string[]> = {};
    for (const [dir, rawList] of Object.entries(parsed.byDirectory)) {
      if (!Array.isArray(rawList)) continue;
      const items = dedupeCaseInsensitive(
        rawList.filter((item): item is string => typeof item === "string"),
      );
      if (items.length > 0) {
        byDirectory[dir] = items;
      }
    }
    return { byDirectory };
  } catch {
    return { byDirectory: {} };
  }
}

function saveSyncState(
  statePath: string,
  byDirectory: Readonly<Record<string, readonly string[]>>,
): void {
  const payload: SyncStateFile = {
    version: 1,
    byDirectory: { ...byDirectory },
  };
  writeFileAtomicSync(statePath, `${JSON.stringify(payload, null, 2)}\n`, 0o600);
}

function arraysEqual(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

export class AntigravitySkillsSyncService {
  readonly #t3StateDir: string;
  readonly #statePath: string;
  readonly #homeDir: string;
  readonly #projectWorkspaces: ProjectWorkspacesReaderLike;
  readonly #logger: ((message: string) => void) | undefined;
  #queue: Promise<void> = Promise.resolve();

  constructor(options: AntigravitySkillsSyncServiceOptions) {
    this.#t3StateDir = options.t3StateDir;
    this.#statePath = path.join(options.workbenchDataDir, STATE_FILENAME);
    this.#homeDir = options.homeDir;
    this.#projectWorkspaces = options.projectWorkspaces;
    this.#logger = options.logger;
  }

  syncProject(input: {
    readonly projectId: string;
    readonly disabledSkills?: readonly string[];
  }): Promise<AntigravitySkillsSyncResult> {
    const run = this.#queue.then(() => this.#syncProjectUnlocked(input));
    this.#queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  syncThreadWorktree(input: {
    readonly projectId: string;
    readonly threadId: string;
    readonly disabledSkills?: readonly string[];
  }): Promise<AntigravitySkillsSyncResult> {
    const run = this.#queue.then(() => this.#syncThreadWorktreeUnlocked(input));
    this.#queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async #syncProjectUnlocked(input: {
    readonly projectId: string;
    readonly disabledSkills?: readonly string[];
  }): Promise<AntigravitySkillsSyncResult> {
    const projectId = input.projectId.trim();
    if (!projectId) {
      throw new SidecarError("invalid_request", '"projectId" is required.', 400);
    }

    const workspaces = await this.#projectWorkspaces.readProjectWorkspaces({ projectId });
    if (!workspaces.workspaceRoot) {
      throw new SidecarError("not_found", "未找到对应的本地项目。", 404);
    }

    const rawDisabled =
      input.disabledSkills !== undefined
        ? [...input.disabledSkills]
        : readProjectDisabledSkillsFromSettings(this.#t3StateDir, projectId);

    const folderMap = buildAntigravitySkillFolderMap(this.#homeDir);
    const projectExcludedSkills = mapExcludedSkillNames(rawDisabled, folderMap);

    let realWorkspaceRoot: string | null = null;
    try {
      const resolved = fs.realpathSync(workspaces.workspaceRoot);
      if (fs.statSync(resolved).isDirectory()) {
        realWorkspaceRoot = resolved;
      }
    } catch {
      realWorkspaceRoot = null;
    }

    const overridesByRealDir = new Map<string, Readonly<Record<string, boolean>>>();
    for (const [wtPath, overrides] of Object.entries(workspaces.worktreeSkillOverrides ?? {})) {
      try {
        const realWt = fs.realpathSync(wtPath);
        if (realWt !== realWorkspaceRoot && !overridesByRealDir.has(realWt)) {
          overridesByRealDir.set(realWt, overrides);
        }
      } catch {
        // Skip deleted worktrees
      }
    }

    const targetRealDirs: string[] = [];
    const seenRealDirs = new Set<string>();
    for (const candidate of [workspaces.workspaceRoot, ...workspaces.worktreePaths]) {
      try {
        const realDir = fs.realpathSync(candidate);
        if (!fs.statSync(realDir).isDirectory()) continue;
        if (seenRealDirs.has(realDir)) continue;
        seenRealDirs.add(realDir);
        targetRealDirs.push(realDir);
      } catch {
        // Skip deleted or inaccessible worktrees silently.
      }
    }

    const state = loadSyncState(this.#statePath);
    let stateChanged = false;

    const syncedDirectories: string[] = [];
    const unchangedDirectories: string[] = [];
    const skippedTracked: string[] = [];
    const failedDirectories: AntigravitySkillsSyncFailure[] = [];

    for (const realDir of targetRealDirs) {
      const worktreeOverrides =
        realDir !== realWorkspaceRoot ? overridesByRealDir.get(realDir) : undefined;
      const dirExcludedSkills = worktreeOverrides
        ? mapExcludedSkillNames(
            mergeThreadSkillOverrides(rawDisabled, worktreeOverrides),
            folderMap,
          )
        : projectExcludedSkills;

      const outcome = await this.#syncSingleDirectory(
        realDir,
        dirExcludedSkills,
        state.byDirectory[realDir] ?? [],
        realWorkspaceRoot,
      );
      if (outcome.status === "skipped_tracked") {
        skippedTracked.push(realDir);
        continue;
      }
      if (outcome.status === "failed") {
        failedDirectories.push({ directory: realDir, error: outcome.error });
        continue;
      }
      if (outcome.status === "synced") {
        syncedDirectories.push(realDir);
      } else {
        unchangedDirectories.push(realDir);
      }

      const prevTracked = state.byDirectory[realDir] ?? [];
      if (dirExcludedSkills.length === 0) {
        if (prevTracked.length > 0) {
          delete state.byDirectory[realDir];
          stateChanged = true;
        }
      } else if (!arraysEqual(prevTracked, dirExcludedSkills)) {
        state.byDirectory[realDir] = dirExcludedSkills;
        stateChanged = true;
      }
    }

    if (stateChanged) {
      try {
        saveSyncState(this.#statePath, state.byDirectory);
      } catch (error) {
        this.#logger?.(
          `Failed to save Antigravity skill sync state: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    return {
      projectId,
      excludedSkills: projectExcludedSkills,
      syncedDirectories,
      unchangedDirectories,
      skippedTracked,
      failedDirectories,
    };
  }

  async #syncThreadWorktreeUnlocked(input: {
    readonly projectId: string;
    readonly threadId: string;
    readonly disabledSkills?: readonly string[];
  }): Promise<AntigravitySkillsSyncResult> {
    const projectId = input.projectId.trim();
    const threadId = input.threadId.trim();
    if (!projectId || !threadId) {
      throw new SidecarError("invalid_request", '"projectId" and "threadId" are required.', 400);
    }
    if (!this.#projectWorkspaces.readThreadWorktree) {
      throw new SidecarError("unavailable", "当前环境不支持按会话读取 worktree 信息。", 503);
    }

    const threadWs = await this.#projectWorkspaces.readThreadWorktree({ projectId, threadId });
    if (!threadWs.workspaceRoot) {
      throw new SidecarError("not_found", "未找到对应的本地项目。", 404);
    }
    if (!threadWs.worktreePath) {
      throw new SidecarError(
        "worktree_required",
        "Antigravity 会话级 Skill 覆盖仅支持 worktree 会话。",
        400,
      );
    }

    let realWorktreeDir: string;
    try {
      realWorktreeDir = fs.realpathSync(threadWs.worktreePath);
      if (!fs.statSync(realWorktreeDir).isDirectory()) {
        throw new Error("not a directory");
      }
    } catch {
      throw new SidecarError("not_found", "当前会话对应的 worktree 目录不存在。", 404);
    }

    let realWorkspaceRoot: string | null = null;
    try {
      realWorkspaceRoot = fs.realpathSync(threadWs.workspaceRoot);
    } catch {
      realWorkspaceRoot = null;
    }
    if (realWorkspaceRoot !== null && realWorktreeDir === realWorkspaceRoot) {
      throw new SidecarError(
        "worktree_required",
        "Antigravity 会话级 Skill 覆盖仅支持独立 worktree 会话。",
        400,
      );
    }

    const rawDisabled =
      input.disabledSkills !== undefined
        ? [...input.disabledSkills]
        : mergeThreadSkillOverrides(
            readProjectDisabledSkillsFromSettings(this.#t3StateDir, projectId),
            threadWs.skillOverrides,
          );

    const folderMap = buildAntigravitySkillFolderMap(this.#homeDir);
    const excludedSkills = mapExcludedSkillNames(rawDisabled, folderMap);

    const state = loadSyncState(this.#statePath);
    const outcome = await this.#syncSingleDirectory(
      realWorktreeDir,
      excludedSkills,
      state.byDirectory[realWorktreeDir] ?? [],
      realWorkspaceRoot,
    );

    const syncedDirectories: string[] = [];
    const unchangedDirectories: string[] = [];
    const skippedTracked: string[] = [];
    const failedDirectories: AntigravitySkillsSyncFailure[] = [];

    if (outcome.status === "skipped_tracked") {
      skippedTracked.push(realWorktreeDir);
    } else if (outcome.status === "failed") {
      failedDirectories.push({ directory: realWorktreeDir, error: outcome.error });
    } else {
      if (outcome.status === "synced") {
        syncedDirectories.push(realWorktreeDir);
      } else {
        unchangedDirectories.push(realWorktreeDir);
      }
      const prevTracked = state.byDirectory[realWorktreeDir] ?? [];
      let stateChanged = false;
      if (excludedSkills.length === 0) {
        if (prevTracked.length > 0) {
          delete state.byDirectory[realWorktreeDir];
          stateChanged = true;
        }
      } else if (!arraysEqual(prevTracked, excludedSkills)) {
        state.byDirectory[realWorktreeDir] = excludedSkills;
        stateChanged = true;
      }
      if (stateChanged) {
        try {
          saveSyncState(this.#statePath, state.byDirectory);
        } catch (error) {
          this.#logger?.(
            `Failed to save Antigravity skill sync state: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    }

    return {
      projectId,
      excludedSkills,
      syncedDirectories,
      unchangedDirectories,
      skippedTracked,
      failedDirectories,
    };
  }

  async #syncSingleDirectory(
    realDir: string,
    nextManaged: readonly string[],
    prevManaged: readonly string[],
    realWorkspaceRoot: string | null = null,
  ): Promise<
    | { readonly status: "synced" | "unchanged" | "skipped_tracked" }
    | { readonly status: "failed"; readonly error: string }
  > {
    const agentDir = path.join(realDir, ".agent");
    const manifestPath = path.join(agentDir, "skills.json");
    const isWorktree = realWorkspaceRoot !== null && realDir !== realWorkspaceRoot;
    let detachedSharedAgentSymlink = false;

    try {
      const agentLstat = lstatSyncOrNull(agentDir);
      if (agentLstat !== null) {
        if (agentLstat.isSymbolicLink()) {
          // Multi-repo TaskFolders symlink <worktree>/.agent -> <workspaceRoot>/.agent;
          // detach only when it resolves strictly to the same project root's real .agent dir.
          let isProjectRootAgentSymlink = false;
          if (isWorktree && realWorkspaceRoot !== null) {
            const expectedRootAgentDir = path.join(realWorkspaceRoot, ".agent");
            try {
              const resolvedTarget = fs.realpathSync(agentDir);
              isProjectRootAgentSymlink =
                resolvedTarget === expectedRootAgentDir &&
                fs.statSync(resolvedTarget).isDirectory();
            } catch {
              isProjectRootAgentSymlink = false;
            }
          }
          if (!isProjectRootAgentSymlink) {
            return { status: "failed", error: ".agent 目录为软链接，已跳过以防越界写入。" };
          }
          const agentGitContext = await inspectGitContext(realDir, agentDir);
          if (agentGitContext?.tracked) {
            return { status: "skipped_tracked" };
          }
          fs.unlinkSync(agentDir);
          detachedSharedAgentSymlink = true;
        } else if (!agentLstat.isDirectory()) {
          return { status: "failed", error: ".agent 已存在且不是目录，无法写入 skills.json。" };
        }
      }

      const manifestLstat = lstatSyncOrNull(manifestPath);
      if (manifestLstat !== null) {
        if (manifestLstat.isSymbolicLink()) {
          return { status: "failed", error: ".agent/skills.json 为软链接，已跳过。" };
        }
        if (!manifestLstat.isFile()) {
          return { status: "failed", error: ".agent/skills.json 不是普通文件，已跳过。" };
        }
        if (manifestLstat.size > MAX_MANIFEST_BYTES) {
          return { status: "failed", error: ".agent/skills.json 体积超过 1 MiB，已跳过。" };
        }
      }

      const gitContext = await inspectGitContext(realDir, manifestPath);
      if (gitContext?.tracked) {
        return { status: "skipped_tracked" };
      }

      const prevManagedLower = new Set(prevManaged.map((item) => item.trim().toLowerCase()));
      let existingRaw: string | null = null;
      let existingMode: number | undefined;
      const existingRest: Record<string, unknown> = {};
      const userPreservedExclude: string[] = [];

      if (manifestLstat !== null) {
        existingMode = manifestLstat.mode & 0o777;
        existingRaw = fs.readFileSync(manifestPath, "utf8");
        let parsed: unknown;
        try {
          parsed = JSON.parse(existingRaw);
        } catch {
          return {
            status: "failed",
            error: ".agent/skills.json 不是合法 JSON，已跳过以避免覆盖。",
          };
        }
        if (!isRecord(parsed)) {
          return { status: "failed", error: ".agent/skills.json 顶层必须为 JSON 对象，已跳过。" };
        }
        if (parsed.exclude !== undefined && !Array.isArray(parsed.exclude)) {
          return {
            status: "failed",
            error: ".agent/skills.json 的 exclude 字段不是数组，已跳过。",
          };
        }
        if (Array.isArray(parsed.exclude)) {
          for (const item of parsed.exclude) {
            if (typeof item !== "string") continue;
            const trimmed = item.trim();
            if (!trimmed) continue;
            if (!prevManagedLower.has(trimmed.toLowerCase())) {
              userPreservedExclude.push(trimmed);
            }
          }
        }
        for (const [key, value] of Object.entries(parsed)) {
          if (key === "exclude") continue;
          existingRest[key] = value;
        }
      }

      const finalExclude = dedupeCaseInsensitive([...userPreservedExclude, ...nextManaged]);

      if (finalExclude.length > 0) {
        const nextObj: Record<string, unknown> = {
          ...existingRest,
          exclude: finalExclude,
        };
        const nextContent = `${JSON.stringify(nextObj, null, 2)}\n`;
        const changed = existingRaw !== nextContent;
        if (changed) {
          fs.mkdirSync(agentDir, { recursive: true });
          writeFileAtomicSync(manifestPath, nextContent, existingMode);
        }
        if (gitContext) {
          await ensureGitInfoExcludeEntry(gitContext.topLevel, gitContext.repoRelPosix);
        }
        return { status: changed ? "synced" : "unchanged" };
      }

      // finalExclude is empty: clean up managed exclude cleanly.
      if (Object.keys(existingRest).length > 0) {
        const nextContent = `${JSON.stringify(existingRest, null, 2)}\n`;
        const changed = existingRaw !== nextContent;
        if (changed) {
          writeFileAtomicSync(manifestPath, nextContent, existingMode);
        }
        return { status: changed ? "synced" : "unchanged" };
      }

      if (manifestLstat !== null) {
        fs.unlinkSync(manifestPath);
        try {
          fs.rmdirSync(agentDir);
        } catch {
          // Keep .agent if other files exist inside it.
        }
        return { status: "synced" };
      }

      return { status: detachedSharedAgentSymlink ? "synced" : "unchanged" };
    } catch (error) {
      return {
        status: "failed",
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
}
