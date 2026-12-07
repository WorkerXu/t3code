import fs from "node:fs";
import path from "node:path";

import { runCommand, type ExecCommandOutput } from "../repos/exec.ts";
import type { WorktreeDirtyFile, WorktreeIgnoredEntry, WorktreeRemovalBlocker } from "./types.ts";

const GIT_CHECK_TIMEOUT_MS = 30_000;
const GIT_REMOVE_TIMEOUT_MS = 120_000;
const GIT_MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
export const MAX_PREVIEW_FILES = 30;

const INHERITED_GIT_ENV_KEYS: ReadonlySet<string> = new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_PREFIX",
  "GIT_SUPER_PREFIX",
  "GIT_SHALLOW_FILE",
  "GIT_NAMESPACE",
  "GIT_CONFIG",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
]);

export function cleanGitEnv(
  extra: Readonly<Record<string, string | undefined>> = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (INHERITED_GIT_ENV_KEYS.has(key)) continue;
    env[key] = value;
  }
  env.LANGUAGE = "C";
  env.GIT_TERMINAL_PROMPT = "0";
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) {
      delete env[key];
    } else {
      env[key] = value;
    }
  }
  return env;
}

export async function execGit(input: {
  readonly cwd: string;
  readonly args: readonly string[];
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly timeoutMs?: number;
}): Promise<ExecCommandOutput> {
  return runCommand({
    command: "git",
    args: input.args,
    cwd: input.cwd,
    env: cleanGitEnv(input.env),
    timeoutMs: input.timeoutMs ?? GIT_CHECK_TIMEOUT_MS,
    maxOutputBytes: GIT_MAX_OUTPUT_BYTES,
  });
}

export function sameFileIdentity(left: string, right: string): boolean {
  try {
    const leftStat = fs.statSync(left, { bigint: true });
    const rightStat = fs.statSync(right, { bigint: true });
    return leftStat.dev === rightStat.dev && leftStat.ino === rightStat.ino;
  } catch {
    return false;
  }
}

function pathPresence(target: string): "present" | "missing" | "unreadable" {
  try {
    fs.lstatSync(target);
    return "present";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === "ENOENT" || code === "ENOTDIR" ? "missing" : "unreadable";
  }
}

function isSensitiveIgnoredPath(entryPath: string): boolean {
  const normalized = entryPath.replace(/\/+$/u, "");
  const segments = normalized.split("/");
  const base = (segments.at(-1) ?? "").toLowerCase();
  if (
    base === ".env" ||
    base.startsWith(".env.") ||
    base.endsWith(".env") ||
    base.endsWith(".local") ||
    base.endsWith(".pem") ||
    base.endsWith(".key") ||
    base.endsWith(".p12") ||
    base.endsWith(".pfx") ||
    base.includes("secret") ||
    base.includes("credential")
  ) {
    return true;
  }
  return segments.some((segment) => {
    const lower = segment.toLowerCase();
    return lower === ".env" || lower.startsWith(".env.");
  });
}

export function parsePorcelainZ(stdout: string): ReadonlyArray<{
  readonly xy: string;
  readonly path: string;
}> {
  if (stdout.length === 0) return [];
  const tokens = stdout.split("\0");
  const entries: Array<{ readonly xy: string; readonly path: string }> = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === undefined || token.length < 4) continue;
    const xy = token.slice(0, 2);
    const entryPath = token.slice(3);
    entries.push({ xy, path: entryPath });
    // Rename/copy records in -z output emit a second NUL-terminated original path token.
    if (xy[0] === "R" || xy[0] === "C" || xy[1] === "R" || xy[1] === "C") {
      index += 1;
    }
  }
  return entries;
}

export interface VerifiedWorktree {
  readonly ok: true;
  readonly realWorktreePath: string;
  readonly gitFile: string;
  readonly adminDir: string;
  readonly commonDir: string;
  readonly branch: string | null;
}

export interface FailedWorktreeVerification {
  readonly ok: false;
  readonly blocker: WorktreeRemovalBlocker;
}

export type WorktreeVerificationResult = VerifiedWorktree | FailedWorktreeVerification;

/**
 * Mirrors `TaskFolders.ts` & `worktreeRemoval.ts`: confirms `worktreePath` is a
 * real, unlocked, non-annex, submodule-free linked Git worktree bidirectionally
 * registered with `repositoryPath`.
 */
export async function verifyLinkedWorktree(input: {
  readonly repositoryPath: string;
  readonly worktreePath: string;
}): Promise<WorktreeVerificationResult> {
  const { repositoryPath, worktreePath } = input;

  let worktreeStat: fs.Stats;
  try {
    worktreeStat = fs.lstatSync(worktreePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return {
        ok: false,
        blocker: {
          code: "worktree_missing",
          message: `子仓库工作树目录不存在：${worktreePath}`,
        },
      };
    }
    return {
      ok: false,
      blocker: {
        code: "worktree_unreadable",
        message: `无法访问子仓库工作树目录：${worktreePath}`,
      },
    };
  }

  if (worktreeStat.isSymbolicLink() || !worktreeStat.isDirectory()) {
    return {
      ok: false,
      blocker: {
        code: "invalid_worktree",
        message: `目标路径不是有效的独立工作树目录：${worktreePath}`,
      },
    };
  }

  let realWorktreePath: string;
  try {
    realWorktreePath = fs.realpathSync(worktreePath);
  } catch {
    return {
      ok: false,
      blocker: {
        code: "worktree_unreadable",
        message: `无法解析子仓库工作树真实路径：${worktreePath}`,
      },
    };
  }

  const gitFile = path.join(realWorktreePath, ".git");
  let gitStat: fs.Stats;
  try {
    gitStat = fs.lstatSync(gitFile);
  } catch {
    return {
      ok: false,
      blocker: {
        code: "invalid_worktree",
        message: `目标目录缺少 .git 指针文件，不是合法 Git worktree：${worktreePath}`,
      },
    };
  }

  if (gitStat.isSymbolicLink()) {
    // git-annex replaces a linked worktree's `.git` file with a symlink to its admin directory.
    let targetIsAnnex = false;
    try {
      const linkTarget = path.resolve(realWorktreePath, fs.readlinkSync(gitFile));
      if (
        pathPresence(path.join(linkTarget, "annex")) !== "missing" ||
        pathPresence(path.join(path.dirname(path.dirname(linkTarget)), "annex")) !== "missing" ||
        pathPresence(path.join(linkTarget, "gitdir")) === "present"
      ) {
        targetIsAnnex = true;
      }
    } catch {
      targetIsAnnex = false;
    }
    return {
      ok: false,
      blocker: {
        code: targetIsAnnex ? "git_annex_unsupported" : "invalid_worktree",
        message: targetIsAnnex
          ? "检测到 git-annex 工作树（.git 为符号链接），不支持原地移除。"
          : "目标目录的 .git 是符号链接，不是标准 Git worktree。",
      },
    };
  }

  if (!gitStat.isFile()) {
    return {
      ok: false,
      blocker: {
        code: "invalid_worktree",
        message: "目标目录的 .git 不是关联工作树文件（可能是主仓库），已拒绝移除。",
      },
    };
  }

  let gitFileContent: string;
  try {
    gitFileContent = fs.readFileSync(gitFile, "utf8");
  } catch {
    return {
      ok: false,
      blocker: {
        code: "invalid_worktree",
        message: "无法读取目标工作树的 .git 文件。",
      },
    };
  }

  const prefix = "gitdir: ";
  const rawPointer = gitFileContent.startsWith(prefix)
    ? gitFileContent.slice(prefix.length).replace(/[\r\n]+$/u, "")
    : "";
  if (rawPointer.length === 0) {
    return {
      ok: false,
      blocker: {
        code: "invalid_worktree",
        message: "目标工作树的 .git 文件未指向有效的 Git 管理目录。",
      },
    };
  }
  const pointedAdminDir = path.resolve(realWorktreePath, rawPointer);

  const adminDirResult = await execGit({
    cwd: realWorktreePath,
    args: ["rev-parse", "--absolute-git-dir"],
  });
  if (adminDirResult.timedOut || adminDirResult.exitCode !== 0) {
    return {
      ok: false,
      blocker: {
        code: "invalid_worktree",
        message: "Git 无法识别目标目录为合法工作树。",
      },
    };
  }
  const adminDir = path.resolve(realWorktreePath, adminDirResult.stdout.replace(/[\r\n]+$/u, ""));
  if (!sameFileIdentity(adminDir, pointedAdminDir)) {
    return {
      ok: false,
      blocker: {
        code: "invalid_worktree",
        message: "目标工作树的 .git 指针与 Git 解析的管理目录不一致。",
      },
    };
  }

  if (pathPresence(repositoryPath) !== "present") {
    return {
      ok: false,
      blocker: {
        code: "source_repository_missing",
        message: `源仓库目录不存在或不可访问：${repositoryPath}`,
      },
    };
  }

  const commonDirResult = await execGit({
    cwd: repositoryPath,
    args: ["rev-parse", "--git-common-dir"],
  });
  if (commonDirResult.timedOut || commonDirResult.exitCode !== 0) {
    return {
      ok: false,
      blocker: {
        code: "invalid_worktree",
        message: `源仓库不是有效的 Git 仓库：${repositoryPath}`,
      },
    };
  }
  const commonDir = path.resolve(repositoryPath, commonDirResult.stdout.replace(/[\r\n]+$/u, ""));

  if (!sameFileIdentity(path.dirname(adminDir), path.join(commonDir, "worktrees"))) {
    return {
      ok: false,
      blocker: {
        code: "invalid_worktree",
        message: "目标工作树不属于源仓库的已注册 worktree 列表。",
      },
    };
  }

  // Bidirectional registration check: `<adminDir>/gitdir` must point back to `<worktreePath>/.git`.
  let backlinkRaw: string;
  try {
    backlinkRaw = fs.readFileSync(path.join(adminDir, "gitdir"), "utf8").trim();
  } catch {
    return {
      ok: false,
      blocker: {
        code: "invalid_worktree",
        message: "工作树管理目录缺少反向 gitdir 注册文件。",
      },
    };
  }
  const backlink = path.resolve(adminDir, backlinkRaw);
  if (
    path.basename(backlink) !== ".git" ||
    !sameFileIdentity(path.dirname(backlink), realWorktreePath)
  ) {
    return {
      ok: false,
      blocker: {
        code: "invalid_worktree",
        message: "目标工作树未与源仓库形成合法的双向注册关系。",
      },
    };
  }

  // Reject git-annex repositories.
  if (
    pathPresence(path.join(adminDir, "annex")) !== "missing" ||
    pathPresence(path.join(commonDir, "annex")) !== "missing"
  ) {
    return {
      ok: false,
      blocker: {
        code: "git_annex_unsupported",
        message: "检测到 git-annex 仓库，不支持原地移除子仓库工作树。",
      },
    };
  }

  // Reject locked worktrees (and unreadable lock states).
  const lockFile = path.join(adminDir, "locked");
  const lockPresence = pathPresence(lockFile);
  if (lockPresence === "unreadable") {
    return {
      ok: false,
      blocker: {
        code: "worktree_locked",
        message: "无法检查该工作树的锁定状态，已安全拒绝移除。",
      },
    };
  }
  if (lockPresence === "present") {
    let reason = "";
    try {
      reason = fs.readFileSync(lockFile, "utf8").trim();
    } catch {
      reason = "";
    }
    return {
      ok: false,
      blocker: {
        code: "worktree_locked",
        message:
          reason.length > 0
            ? `该工作树已被 Git 锁定（原因：${reason}），请先手动 unlock 后再移除。`
            : "该工作树已被 Git 锁定，请先手动 unlock 后再移除。",
      },
    };
  }

  // Reject worktrees with initialized submodules (`<adminDir>/modules` or 160000 index entries with `.git`).
  if (pathPresence(path.join(adminDir, "modules")) !== "missing") {
    return {
      ok: false,
      blocker: {
        code: "worktree_has_submodules",
        message: "该工作树包含已初始化的子模块，Git 不支持直接移除。",
      },
    };
  }

  const boundEnv = { GIT_DIR: gitFile, GIT_WORK_TREE: realWorktreePath };
  const lsFilesResult = await execGit({
    cwd: realWorktreePath,
    args: ["ls-files", "--stage", "-z"],
    env: boundEnv,
  });
  if (lsFilesResult.timedOut || lsFilesResult.exitCode !== 0) {
    return {
      ok: false,
      blocker: {
        code: "worktree_inspect_failed",
        message: "无法检查该工作树的 Git 索引（子模块检测失败）。",
      },
    };
  }
  for (const entry of lsFilesResult.stdout.split("\0")) {
    if (!entry.startsWith("160000 ")) continue;
    const tabIndex = entry.indexOf("\t");
    if (tabIndex < 0) continue;
    const submodulePath = entry.slice(tabIndex + 1);
    if (submodulePath.length === 0) continue;
    if (pathPresence(path.join(realWorktreePath, submodulePath, ".git")) !== "missing") {
      return {
        ok: false,
        blocker: {
          code: "worktree_has_submodules",
          message: `该工作树包含已初始化的子模块（${submodulePath}），不支持直接移除。`,
        },
      };
    }
  }

  const branchResult = await execGit({
    cwd: realWorktreePath,
    args: ["symbolic-ref", "--quiet", "--short", "HEAD"],
    env: boundEnv,
  });
  const branch =
    !branchResult.timedOut && branchResult.exitCode === 0
      ? branchResult.stdout.trim() || null
      : null;

  return {
    ok: true,
    realWorktreePath,
    gitFile,
    adminDir,
    commonDir,
    branch,
  };
}

export interface WorktreeStatusInspection {
  readonly dirtyFiles: ReadonlyArray<WorktreeDirtyFile>;
  readonly dirtyCount: number;
  readonly ignoredEntries: ReadonlyArray<WorktreeIgnoredEntry>;
  readonly ignoredCount: number;
}

export async function inspectWorktreeStatus(input: {
  readonly realWorktreePath: string;
  readonly gitFile: string;
}): Promise<WorktreeStatusInspection> {
  const boundEnv = { GIT_DIR: input.gitFile, GIT_WORK_TREE: input.realWorktreePath };

  const dirtyResult = await execGit({
    cwd: input.realWorktreePath,
    args: [
      "-c",
      "status.showUntrackedFiles=all",
      "status",
      "--porcelain",
      "--untracked-files=all",
      "--ignore-submodules=none",
      "-z",
    ],
    env: boundEnv,
  });
  if (dirtyResult.timedOut || dirtyResult.exitCode !== 0) {
    throw new Error(dirtyResult.stderr.trim() || "git status 检查未提交改动失败。");
  }
  const allDirty = parsePorcelainZ(dirtyResult.stdout)
    .filter((entry) => entry.xy !== "!!")
    .map((entry) => ({
      status: entry.xy.trim() || "?",
      path: entry.path,
    }));

  const ignoredResult = await execGit({
    cwd: input.realWorktreePath,
    args: [
      "-c",
      "status.showUntrackedFiles=normal",
      "status",
      "--porcelain",
      "--ignored=matching",
      "--ignore-submodules=none",
      "-z",
    ],
    env: boundEnv,
  });
  if (ignoredResult.timedOut || ignoredResult.exitCode !== 0) {
    throw new Error(ignoredResult.stderr.trim() || "git status 检查被忽略文件失败。");
  }
  const allIgnored = parsePorcelainZ(ignoredResult.stdout)
    .filter((entry) => entry.xy === "!!")
    .map((entry) => ({
      path: entry.path,
      sensitive: isSensitiveIgnoredPath(entry.path),
    }))
    .sort((left, right) => {
      if (left.sensitive !== right.sensitive) return left.sensitive ? -1 : 1;
      return left.path.localeCompare(right.path);
    });

  return {
    dirtyFiles: allDirty.slice(0, MAX_PREVIEW_FILES),
    dirtyCount: allDirty.length,
    ignoredEntries: allIgnored.slice(0, MAX_PREVIEW_FILES),
    ignoredCount: allIgnored.length,
  };
}

/**
 * Runs `git worktree remove` from the source repository.
 * Passes at most a single `--force` (never `-f -f`), so locked worktrees are always refused,
 * and never deletes any local branch.
 */
export async function runGitWorktreeRemove(input: {
  readonly repositoryPath: string;
  readonly realWorktreePath: string;
  readonly force: boolean;
}): Promise<ExecCommandOutput> {
  const args = [
    "-c",
    "status.showUntrackedFiles=normal",
    "worktree",
    "remove",
    ...(input.force ? ["--force"] : []),
    "--",
    input.realWorktreePath,
  ];
  return execGit({
    cwd: input.repositoryPath,
    args,
    timeoutMs: GIT_REMOVE_TIMEOUT_MS,
  });
}
