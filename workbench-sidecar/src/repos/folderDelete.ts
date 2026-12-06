import fs from "node:fs";
import { lstat, rm } from "node:fs/promises";
import path from "node:path";

import { SidecarError } from "../errors.ts";
import { cleanGitEnv, MAX_PREVIEW_FILES, parsePorcelainZ } from "../worktree/git.ts";
import { findProcessesUsingDirectory } from "../worktree/service.ts";
import { runCommand } from "./exec.ts";

const GIT_INSPECT_TIMEOUT_MS = 20_000;
const GIT_MAX_OUTPUT_BYTES = 32 * 1024 * 1024;

const PROTECTED_SYSTEM_DIRS: ReadonlySet<string> = new Set([
  "/",
  "/bin",
  "/boot",
  "/dev",
  "/etc",
  "/home",
  "/lib",
  "/lib64",
  "/opt",
  "/proc",
  "/root",
  "/run",
  "/sbin",
  "/srv",
  "/sys",
  "/tmp",
  "/usr",
  "/var",
]);

const PROTECTED_HOME_SUBDIRS: readonly string[] = [
  ".t3",
  ".ssh",
  ".gnupg",
  ".config",
  ".hindsight",
  ".gemini",
  ".codex",
  ".claude",
];

export type ProjectFolderDeleteBlockerCode =
  | "outside_workspace"
  | "workspace_root_self"
  | "protected_path"
  | "symlink_not_supported"
  | "not_directory"
  | "missing"
  | "linked_worktrees"
  | "process_occupied";

export interface ProjectFolderDeleteBlocker {
  readonly code: ProjectFolderDeleteBlockerCode;
  readonly message: string;
  readonly details?: readonly string[];
}

export interface ProjectFolderDirtyFile {
  readonly xy: string;
  readonly path: string;
}

export interface ProjectFolderUnpushedBranch {
  readonly branch: string;
  readonly ahead: number;
  readonly upstream: string;
}

export interface ProjectFolderLinkedWorktree {
  readonly path: string;
  readonly branch: string | null;
}

export interface ProjectFolderDeletePreflightResult {
  readonly canDelete: boolean;
  readonly requiresForce: boolean;
  readonly folderPath: string;
  readonly folderName: string;
  readonly workspaceRoot: string;
  readonly isGitRepo: boolean;
  readonly hasRemote: boolean;
  readonly branch: string | null;
  readonly entryCount: number;
  readonly dirtyFiles: readonly ProjectFolderDirtyFile[];
  readonly dirtyFileCount: number;
  readonly unpushedBranches: readonly ProjectFolderUnpushedBranch[];
  readonly localOnlyBranches: readonly string[];
  readonly linkedWorktrees: readonly ProjectFolderLinkedWorktree[];
  readonly occupyingPids: readonly number[];
  readonly blockers: readonly ProjectFolderDeleteBlocker[];
}

export interface ProjectFolderDeleteExecuteResult {
  readonly deleted: true;
  readonly deletedPath: string;
  readonly folderName: string;
}

export interface ProjectFolderDeleteServiceOptions {
  readonly homeDir: string;
  /** Override `/proc` root in tests. */
  readonly procRoot?: string;
}

function expandAbsolutePath(rawPath: string, homeDir: string, label: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    throw new SidecarError("invalid_request", `${label}不能为空。`, 400);
  }
  if (/[\0\r\n]/u.test(trimmed)) {
    throw new SidecarError("invalid_request", `${label}包含非法字符。`, 400);
  }
  let expanded = trimmed;
  if (expanded === "~") {
    expanded = homeDir;
  } else if (expanded.startsWith("~/")) {
    expanded = path.join(homeDir, expanded.slice(2));
  }
  if (!path.isAbsolute(expanded)) {
    throw new SidecarError("invalid_request", `${label}必须是绝对路径。`, 400);
  }
  return path.resolve(expanded);
}

function isSameOrAncestorPath(candidate: string, descendant: string): boolean {
  const rel = path.relative(candidate, descendant);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function isStrictlyInside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel.length > 0 && rel !== "." && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function tryRealPath(target: string): string | null {
  try {
    return fs.realpathSync(target);
  } catch {
    return null;
  }
}

async function execGit(
  cwd: string,
  args: readonly string[],
): Promise<{
  readonly ok: boolean;
  readonly stdout: string;
}> {
  const out = await runCommand({
    command: "git",
    args,
    cwd,
    env: cleanGitEnv(),
    timeoutMs: GIT_INSPECT_TIMEOUT_MS,
    maxOutputBytes: GIT_MAX_OUTPUT_BYTES,
  });
  return {
    ok: out.exitCode === 0 && !out.timedOut,
    stdout: out.stdout,
  };
}

function parseLinkedWorktrees(
  stdout: string,
  realRepoPath: string,
): readonly ProjectFolderLinkedWorktree[] {
  const blocks = stdout.split(/\n\n+/u);
  const linked: ProjectFolderLinkedWorktree[] = [];
  for (const block of blocks) {
    const lines = block
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    if (lines.length === 0) continue;
    let wtPath: string | null = null;
    let branch: string | null = null;
    for (const line of lines) {
      if (line.startsWith("worktree ")) {
        wtPath = line.slice("worktree ".length).trim();
      } else if (line.startsWith("branch ")) {
        const ref = line.slice("branch ".length).trim();
        branch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
      }
    }
    if (!wtPath) continue;
    const realWt = tryRealPath(wtPath);
    if (realWt === realRepoPath) continue;
    // Ignore stale entries whose directory no longer exists on disk.
    if (realWt === null && !fs.existsSync(wtPath)) continue;
    linked.push({
      path: realWt ?? path.resolve(wtPath),
      branch,
    });
  }
  return linked;
}

export class ProjectFolderDeleteService {
  readonly #homeDir: string;
  readonly #procRoot: string;

  constructor(options: ProjectFolderDeleteServiceOptions) {
    this.#homeDir = path.resolve(options.homeDir);
    this.#procRoot = options.procRoot ?? "/proc";
  }

  async preflight(input: {
    readonly workspaceRoot: string;
    readonly folderPath: string;
  }): Promise<ProjectFolderDeletePreflightResult> {
    const resolvedWorkspaceRoot = expandAbsolutePath(
      input.workspaceRoot,
      this.#homeDir,
      "workspaceRoot",
    );
    const resolvedFolderPath = expandAbsolutePath(input.folderPath, this.#homeDir, "folderPath");
    const folderName = path.basename(resolvedFolderPath);

    const realWorkspaceRoot = tryRealPath(resolvedWorkspaceRoot);
    if (realWorkspaceRoot === null || !fs.statSync(realWorkspaceRoot).isDirectory()) {
      throw new SidecarError("invalid_request", "项目根目录不存在或不可访问。", 400);
    }

    const baseResult = (
      blockers: readonly ProjectFolderDeleteBlocker[],
      targetPath = resolvedFolderPath,
    ): ProjectFolderDeletePreflightResult => ({
      canDelete: false,
      requiresForce: false,
      folderPath: targetPath,
      folderName: path.basename(targetPath),
      workspaceRoot: realWorkspaceRoot,
      isGitRepo: false,
      hasRemote: false,
      branch: null,
      entryCount: 0,
      dirtyFiles: [],
      dirtyFileCount: 0,
      unpushedBranches: [],
      localOnlyBranches: [],
      linkedWorktrees: [],
      occupyingPids: [],
      blockers,
    });

    let linkStat: fs.Stats;
    try {
      linkStat = await lstat(resolvedFolderPath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        return baseResult([{ code: "missing", message: "目标文件夹不存在或已被删除。" }]);
      }
      throw new SidecarError("fs_error", "无法读取目标文件夹信息。", 500);
    }

    if (linkStat.isSymbolicLink()) {
      return baseResult([
        { code: "symlink_not_supported", message: "暂不支持直接删除符号链接，请手动处理。" },
      ]);
    }
    if (!linkStat.isDirectory()) {
      return baseResult([{ code: "not_directory", message: "仅支持删除文件夹。" }]);
    }

    const realFolderPath = tryRealPath(resolvedFolderPath);
    if (realFolderPath === null) {
      return baseResult([{ code: "missing", message: "目标文件夹不存在或已被删除。" }]);
    }

    if (realFolderPath === realWorkspaceRoot) {
      return baseResult(
        [{ code: "workspace_root_self", message: "不能删除项目根目录本身。" }],
        realFolderPath,
      );
    }

    if (!isStrictlyInside(realWorkspaceRoot, realFolderPath)) {
      return baseResult(
        [
          {
            code: "outside_workspace",
            message: "仅允许删除项目根目录内的子文件夹，外部目录请使用「移除」。",
          },
        ],
        realFolderPath,
      );
    }

    const realHome = tryRealPath(this.#homeDir) ?? this.#homeDir;
    const isProtected =
      PROTECTED_SYSTEM_DIRS.has(realFolderPath) ||
      isSameOrAncestorPath(realFolderPath, realHome) ||
      PROTECTED_HOME_SUBDIRS.some((sub) => {
        const protectedPath = path.join(realHome, sub);
        return (
          isSameOrAncestorPath(realFolderPath, protectedPath) ||
          isSameOrAncestorPath(protectedPath, realFolderPath)
        );
      });
    if (isProtected) {
      return baseResult(
        [{ code: "protected_path", message: "不能删除受保护的系统或配置目录。" }],
        realFolderPath,
      );
    }

    const blockers: ProjectFolderDeleteBlocker[] = [];

    const occupants = findProcessesUsingDirectory(realFolderPath, this.#procRoot).filter(
      (entry) => entry.pid !== process.pid,
    );
    const occupyingPids = occupants.map((entry) => entry.pid);
    if (occupants.length > 0) {
      blockers.push({
        code: "process_occupied",
        message: "有运行中的进程正在占用此文件夹，请先关闭相关终端或任务。",
        details: occupants
          .slice(0, 8)
          .map((entry) =>
            entry.command
              ? `PID ${String(entry.pid)} (${entry.command})`
              : `PID ${String(entry.pid)}`,
          ),
      });
    }

    let entryCount = 0;
    try {
      entryCount = fs.readdirSync(realFolderPath).length;
    } catch {
      entryCount = 0;
    }

    const dotGitPath = path.join(realFolderPath, ".git");
    const isGitRepo = fs.existsSync(dotGitPath);

    let branch: string | null = null;
    let hasRemote = false;
    let dirtyFiles: readonly ProjectFolderDirtyFile[] = [];
    let dirtyFileCount = 0;
    const unpushedBranches: ProjectFolderUnpushedBranch[] = [];
    const localOnlyBranches: string[] = [];
    let linkedWorktrees: readonly ProjectFolderLinkedWorktree[] = [];

    if (isGitRepo) {
      const [wtRes, branchRes, statusRes, remoteRes, refsRes] = await Promise.all([
        execGit(realFolderPath, ["worktree", "list", "--porcelain"]),
        execGit(realFolderPath, ["rev-parse", "--abbrev-ref", "HEAD"]),
        execGit(realFolderPath, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]),
        execGit(realFolderPath, ["remote"]),
        execGit(realFolderPath, [
          "for-each-ref",
          "--format=%(refname:short)\t%(upstream:short)\t%(upstream:track)",
          "refs/heads",
        ]),
      ]);

      if (wtRes.ok) {
        linkedWorktrees = parseLinkedWorktrees(wtRes.stdout, realFolderPath);
        if (linkedWorktrees.length > 0) {
          blockers.push({
            code: "linked_worktrees",
            message: `此仓库仍关联 ${String(linkedWorktrees.length)} 个活跃 Git 工作树，直接删除会破坏这些工作树，请先移除相关工作树。`,
            details: linkedWorktrees
              .slice(0, 8)
              .map((wt) => (wt.branch ? `${wt.path} (${wt.branch})` : wt.path)),
          });
        }
      }

      if (branchRes.ok) {
        const trimmedBranch = branchRes.stdout.trim();
        branch = trimmedBranch && trimmedBranch !== "HEAD" ? trimmedBranch : null;
      }

      if (statusRes.ok) {
        const parsed = parsePorcelainZ(statusRes.stdout);
        dirtyFileCount = parsed.length;
        dirtyFiles = parsed.slice(0, MAX_PREVIEW_FILES);
      }

      if (remoteRes.ok) {
        hasRemote = remoteRes.stdout.trim().length > 0;
      }

      if (refsRes.ok) {
        for (const rawLine of refsRes.stdout.split(/\r?\n/u)) {
          if (!rawLine.trim()) continue;
          const [refBranch = "", upstream = "", track = ""] = rawLine.split("\t");
          if (!refBranch) continue;
          const aheadMatch = /ahead (\d+)/u.exec(track);
          if (aheadMatch?.[1]) {
            unpushedBranches.push({
              branch: refBranch,
              ahead: Number(aheadMatch[1]),
              upstream,
            });
          } else if (!upstream && hasRemote) {
            localOnlyBranches.push(refBranch);
          }
        }
      }
    }

    const requiresForce =
      dirtyFileCount > 0 ||
      unpushedBranches.length > 0 ||
      localOnlyBranches.length > 0 ||
      (isGitRepo && !hasRemote) ||
      (!isGitRepo && entryCount > 0);

    return {
      canDelete: blockers.length === 0,
      requiresForce,
      folderPath: realFolderPath,
      folderName: path.basename(realFolderPath) || folderName,
      workspaceRoot: realWorkspaceRoot,
      isGitRepo,
      hasRemote,
      branch,
      entryCount,
      dirtyFiles,
      dirtyFileCount,
      unpushedBranches,
      localOnlyBranches,
      linkedWorktrees,
      occupyingPids,
      blockers,
    };
  }

  async deleteFolder(input: {
    readonly workspaceRoot: string;
    readonly folderPath: string;
    readonly confirmName: string;
    readonly force?: boolean;
  }): Promise<ProjectFolderDeleteExecuteResult> {
    const check = await this.preflight({
      workspaceRoot: input.workspaceRoot,
      folderPath: input.folderPath,
    });

    if (!check.canDelete) {
      throw new SidecarError(
        "folder_delete_blocked",
        check.blockers[0]?.message ?? "当前无法删除该文件夹。",
        409,
      );
    }

    if (input.confirmName.trim() !== check.folderName) {
      throw new SidecarError("invalid_request", "确认删除的文件夹名称不匹配。", 400);
    }

    if (check.requiresForce && input.force !== true) {
      throw new SidecarError(
        "folder_delete_requires_force",
        "该文件夹包含未提交改动、未推送提交或本地文件，请先勾选确认后再删除。",
        409,
      );
    }

    // Re-check symlink right before rm to minimize TOCTOU window.
    const latestStat = await lstat(check.folderPath);
    if (latestStat.isSymbolicLink() || !latestStat.isDirectory()) {
      throw new SidecarError("folder_delete_blocked", "目标已变化且不再是可删除的文件夹。", 409);
    }

    await rm(check.folderPath, { recursive: true, force: false });

    return {
      deleted: true,
      deletedPath: check.folderPath,
      folderName: check.folderName,
    };
  }
}
