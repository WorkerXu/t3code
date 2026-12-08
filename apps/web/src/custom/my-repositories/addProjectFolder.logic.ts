import {
  getCloneDestinationPath,
  getCloneDirectoryName,
  normalizePastedCloneUrl,
} from "@t3tools/client-runtime/operations/projects";
import {
  ensureBrowseDirectoryPath,
  getBrowseParentPath,
} from "@t3tools/client-runtime/state/projects";
import {
  normalizeProjectPathForComparison,
  normalizeProjectPathForDispatch,
  workspaceRelativeFilePath,
} from "@t3tools/shared/path";

/**
 * Computes the smart default clone destination directory for adding a folder
 * to an existing T3 project:
 * - Plain container workspace root -> `<workspaceRoot>/<repoName>` (T3 auto-discovers it)
 * - Git repository workspace root  -> `<parentOfWorkspaceRoot>/<repoName>` (avoids nested git repo)
 */
export function defaultProjectFolderCloneDestination(input: {
  readonly workspaceRoot: string;
  readonly workspaceRootIsGit: boolean;
  readonly repositoryOrRemoteUrl: string;
}): string {
  const baseDir = input.workspaceRootIsGit
    ? (getBrowseParentPath(input.workspaceRoot) ?? ensureBrowseDirectoryPath(input.workspaceRoot))
    : ensureBrowseDirectoryPath(input.workspaceRoot);
  const dirName = getCloneDirectoryName(input.repositoryOrRemoteUrl);
  return getCloneDestinationPath(baseDir, dirName);
}

/**
 * Matches T3's WorkspaceFolders auto-discovery rule: a git repository placed
 * 1 or 2 non-hidden directory levels strictly inside `workspaceRoot` is
 * automatically discovered without needing a `trackedFolders` entry.
 */
export function isAutoDiscoveredProjectSubrepo(clonedPath: string, workspaceRoot: string): boolean {
  const relative = workspaceRelativeFilePath(
    normalizeProjectPathForDispatch(clonedPath),
    normalizeProjectPathForDispatch(workspaceRoot),
  );
  if (relative === null || relative === "." || relative.length === 0) return false;
  const segments = relative.split("/").filter(Boolean);
  if (segments.length < 1 || segments.length > 2) return false;
  return segments.every((segment) => !segment.startsWith(".") && segment !== "node_modules");
}

export function isPathInsideWorkspaceRoot(candidatePath: string, workspaceRoot: string): boolean {
  const normalizedCandidate = normalizeProjectPathForComparison(candidatePath);
  const normalizedRoot = normalizeProjectPathForComparison(workspaceRoot);
  if (!normalizedCandidate || !normalizedRoot) return false;
  const relative = workspaceRelativeFilePath(
    normalizeProjectPathForDispatch(candidatePath),
    normalizeProjectPathForDispatch(workspaceRoot),
  );
  return relative !== null && relative !== ".";
}

export function serverFoldersContainPath(
  folders: ReadonlyArray<{ readonly path: string }>,
  targetPath: string,
): boolean {
  const normalizedTarget = normalizeProjectPathForComparison(targetPath);
  if (!normalizedTarget) return false;
  return folders.some(
    (folder) => normalizeProjectPathForComparison(folder.path) === normalizedTarget,
  );
}

/**
 * Verifies a freshly cloned folder against the live server folder list before
 * trusting the client auto-discovery heuristic. If the server did not discover
 * the folder (for example, it was ignored by t3.json or nested under an existing
 * Git repository), falls back to explicitly tracking the folder.
 */
export async function finalizeClonedProjectFolder(input: {
  readonly cloned: {
    readonly path: string;
    readonly name: string;
    readonly autoDiscovered: boolean;
  };
  readonly canReadFiles: boolean;
  readonly refreshServerFolders: () => Promise<
    | { readonly ok: true; readonly folders: ReadonlyArray<{ readonly path: string }> }
    | { readonly ok: false }
  >;
  readonly trackFolder: (folder: {
    readonly path: string;
    readonly name: string;
  }) => Promise<boolean>;
}): Promise<
  | { readonly status: "auto-discovered"; readonly folderCount: number }
  | { readonly status: "tracked" }
  | { readonly status: "failed" }
> {
  if (input.cloned.autoDiscovered && input.canReadFiles) {
    const refreshed = await input.refreshServerFolders();
    if (refreshed.ok && serverFoldersContainPath(refreshed.folders, input.cloned.path)) {
      return { status: "auto-discovered", folderCount: refreshed.folders.length };
    }
  }
  const tracked = await input.trackFolder({
    path: input.cloned.path,
    name: input.cloned.name,
  });
  return tracked ? { status: "tracked" } : { status: "failed" };
}

/**
 * If a pasted Git URL targets the configured intranet GitLab host, returns its
 * normalized `git@<host>:<path>.git` SSH URL so cloning goes through Mac SSH.
 */
export function matchIntranetGitLabSshUrl(
  rawInput: string,
  gitlabHost: string | null | undefined,
): string | null {
  const host = gitlabHost?.trim().toLowerCase();
  if (!host) return null;
  const normalized = normalizePastedCloneUrl(rawInput).trim();
  if (!normalized) return null;

  // SCP-style: git@gitlab.example.com:group/repo(.git)
  const scpMatch = /^git@([^/:]+):(.+)$/iu.exec(normalized);
  if (scpMatch?.[1] && scpMatch[2]) {
    if (scpMatch[1].toLowerCase() !== host) return null;
    const repoPath = scpMatch[2].replace(/^\/+/u, "").replace(/\/+$/u, "");
    if (!repoPath.includes("/")) return null;
    return `git@${host}:${repoPath.endsWith(".git") ? repoPath : `${repoPath}.git`}`;
  }

  // URL-style: https://gitlab.example.com/group/repo(.git) or ssh://git@gitlab.example.com/group/repo.git
  try {
    const parsed = new URL(normalized);
    if (parsed.hostname.toLowerCase() !== host) return null;
    const repoPath = parsed.pathname
      .replace(/^\/+/u, "")
      .replace(/\/+$/u, "")
      .replace(/\/-\/.*$/u, "");
    if (!repoPath.includes("/")) return null;
    return `git@${host}:${repoPath.endsWith(".git") ? repoPath : `${repoPath}.git`}`;
  } catch {
    return null;
  }
}

const NEW_GITHUB_REPO_NAME_PATTERN = /^[A-Za-z0-9._-]+$/u;

export function validateNewGitHubRepoName(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return "请输入仓库名称";
  }
  if (trimmed.length > 100) {
    return "仓库名称不能超过 100 个字符";
  }
  if (trimmed === "." || trimmed === "..") {
    return "仓库名称不能为 . 或 ..";
  }
  if (/\.git$/iu.test(trimmed)) {
    return "仓库名称不能以 .git 结尾";
  }
  if (!NEW_GITHUB_REPO_NAME_PATTERN.test(trimmed)) {
    return "仅支持字母、数字、点（.）、下划线（_）和短横线（-），不能包含空格或路径分隔符";
  }
  return null;
}
