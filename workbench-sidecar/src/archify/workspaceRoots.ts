import type { Stats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

import { SidecarError } from "../errors.ts";
import type { ProjectWorkspacesReaderLike } from "../state/ProjectWorkspacesReader.ts";

const MAX_THREAD_ID_LENGTH = 256;
const MAX_REQUEST_PATH_LENGTH = 4_096;

export interface ResolvedAllowedRoot {
  readonly rawRoot: string;
  readonly realRoot: string;
}

export interface ThreadWorkspaceRoots {
  readonly threadId: string;
  readonly effectiveCwd: string;
  readonly roots: readonly ResolvedAllowedRoot[];
}

export interface ResolvedWorkspaceTarget {
  readonly requestedPath: string;
  readonly resolvedPath: string;
  readonly realPath: string;
  readonly matchedRoot: ResolvedAllowedRoot;
  readonly stat: Stats;
}

export function isWithinRoot(candidate: string, root: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

function validateThreadId(rawThreadId: string): string {
  if (
    typeof rawThreadId !== "string" ||
    rawThreadId.trim().length === 0 ||
    rawThreadId.length > MAX_THREAD_ID_LENGTH ||
    /[\u0000-\u001f\u007f]/u.test(rawThreadId)
  ) {
    throw new SidecarError("invalid_request", '"threadId" is required.', 400);
  }
  return rawThreadId.trim();
}

function validateWorkspaceRequestPath(rawPath: string): string {
  if (
    typeof rawPath !== "string" ||
    rawPath.trim().length === 0 ||
    rawPath.length > MAX_REQUEST_PATH_LENGTH ||
    /[\u0000-\u001f\u007f]/u.test(rawPath)
  ) {
    throw new SidecarError("invalid_path", "文件路径无效。", 400);
  }
  return rawPath.trim();
}

async function resolveExistingRoot(candidate: string): Promise<ResolvedAllowedRoot | null> {
  const trimmed = candidate.trim();
  if (!trimmed || !path.isAbsolute(trimmed)) return null;
  const rawRoot = path.resolve(trimmed);
  try {
    const realRoot = await fs.realpath(rawRoot);
    const stat = await fs.stat(realRoot);
    if (!stat.isDirectory()) return null;
    return { rawRoot, realRoot };
  } catch {
    return null;
  }
}

export class ArchifyWorkspaceRootsResolver {
  readonly #projectWorkspaces: ProjectWorkspacesReaderLike;

  constructor(options: { readonly projectWorkspaces: ProjectWorkspacesReaderLike }) {
    this.#projectWorkspaces = options.projectWorkspaces;
  }

  async resolveForThread(rawThreadId: string): Promise<ThreadWorkspaceRoots> {
    const threadId = validateThreadId(rawThreadId);
    if (typeof this.#projectWorkspaces.readThreadWorkspaceByThreadId !== "function") {
      throw new SidecarError("service_unavailable", "会话工作区解析器未配置。", 503);
    }

    const snapshot = await this.#projectWorkspaces.readThreadWorkspaceByThreadId({ threadId });
    if (!snapshot.found) {
      throw new SidecarError("thread_not_found", "未找到对应的会话工作区记录。", 404);
    }

    const candidates: string[] = [];
    if (snapshot.worktreePath) candidates.push(snapshot.worktreePath);
    if (snapshot.workspaceRoot) candidates.push(snapshot.workspaceRoot);
    for (const subRepo of snapshot.subRepoPaths) {
      candidates.push(subRepo);
    }

    const roots: ResolvedAllowedRoot[] = [];
    const seenKeys = new Set<string>();
    let worktreeRealRoot: string | null = null;
    let workspaceRealRoot: string | null = null;

    for (let i = 0; i < candidates.length; i += 1) {
      const candidate = candidates[i]!;
      const resolved = await resolveExistingRoot(candidate);
      if (!resolved) continue;
      if (snapshot.worktreePath && candidate === snapshot.worktreePath && !worktreeRealRoot) {
        worktreeRealRoot = resolved.realRoot;
      }
      if (snapshot.workspaceRoot && candidate === snapshot.workspaceRoot && !workspaceRealRoot) {
        workspaceRealRoot = resolved.realRoot;
      }
      const dedupeKey = `${resolved.rawRoot}\0${resolved.realRoot}`;
      if (seenKeys.has(dedupeKey)) continue;
      seenKeys.add(dedupeKey);
      roots.push(resolved);
    }

    if (roots.length === 0) {
      throw new SidecarError("workspace_unavailable", "当前会话没有可用的本地工作区目录。", 403);
    }

    const effectiveCwd = worktreeRealRoot ?? workspaceRealRoot ?? roots[0]!.realRoot;
    return {
      threadId,
      effectiveCwd,
      roots,
    };
  }
}

/**
 * Resolves `rawPath` within `workspace.roots` (relative paths are resolved against `effectiveCwd`),
 * walking every segment strictly below the matched allowed root with `fs.lstat` to reject any
 * symbolic link, followed by a secondary `fs.realpath` containment check.
 */
export async function resolveWorkspacePath(
  workspace: ThreadWorkspaceRoots,
  rawPath: string,
  options: { readonly expect?: "file" | "directory" | "any" } = {},
): Promise<ResolvedWorkspaceTarget> {
  const requestedPath = validateWorkspaceRequestPath(rawPath);
  const candidateAbs = path.isAbsolute(requestedPath)
    ? path.resolve(requestedPath)
    : path.resolve(workspace.effectiveCwd, requestedPath);

  let bestMatch: { readonly root: ResolvedAllowedRoot; readonly base: string } | null = null;
  for (const root of workspace.roots) {
    let base: string | null = null;
    if (isWithinRoot(candidateAbs, root.realRoot)) {
      base = root.realRoot;
    } else if (isWithinRoot(candidateAbs, root.rawRoot)) {
      base = root.rawRoot;
    }
    if (base !== null && (bestMatch === null || base.length > bestMatch.base.length)) {
      bestMatch = { root, base };
    }
  }

  if (bestMatch === null) {
    throw new SidecarError(
      "path_outside_workspace",
      "目标路径不在当前会话允许的工作区范围内。",
      403,
    );
  }

  const relFromBase = path.relative(bestMatch.base, candidateAbs);
  let targetStat: Stats | null = null;
  if (relFromBase !== "") {
    const segments = relFromBase.split(path.sep).filter((segment) => segment.length > 0);
    let current = bestMatch.base;
    for (const segment of segments) {
      current = path.join(current, segment);
      let segmentStat: Stats;
      try {
        segmentStat = await fs.lstat(current);
      } catch (error) {
        const errno = error as NodeJS.ErrnoException;
        if (errno.code === "ENOENT" || errno.code === "ENOTDIR") {
          throw new SidecarError("not_found", "目标路径不存在。", 404);
        }
        throw error;
      }
      if (segmentStat.isSymbolicLink()) {
        throw new SidecarError("symlink_not_allowed", "安全策略禁止访问符号链接路径。", 403);
      }
      targetStat = segmentStat;
    }
  }

  if (targetStat === null) {
    try {
      targetStat = await fs.stat(candidateAbs);
    } catch (error) {
      const errno = error as NodeJS.ErrnoException;
      if (errno.code === "ENOENT" || errno.code === "ENOTDIR") {
        throw new SidecarError("not_found", "目标路径不存在。", 404);
      }
      throw error;
    }
  }

  let realPath: string;
  try {
    realPath = await fs.realpath(candidateAbs);
  } catch (error) {
    const errno = error as NodeJS.ErrnoException;
    if (errno.code === "ENOENT" || errno.code === "ENOTDIR") {
      throw new SidecarError("not_found", "目标路径不存在。", 404);
    }
    throw error;
  }

  if (
    !isWithinRoot(realPath, bestMatch.root.realRoot) ||
    !workspace.roots.some((root) => isWithinRoot(realPath, root.realRoot))
  ) {
    throw new SidecarError(
      "path_outside_workspace",
      "目标真实路径超出当前会话允许的工作区范围。",
      403,
    );
  }

  const expect = options.expect ?? "any";
  if (expect === "file" && !targetStat.isFile()) {
    throw new SidecarError("invalid_path", "目标路径不是普通文件。", 400);
  }
  if (expect === "directory" && !targetStat.isDirectory()) {
    throw new SidecarError("invalid_path", "目标路径不是目录。", 400);
  }

  return {
    requestedPath,
    resolvedPath: realPath,
    realPath,
    matchedRoot: bestMatch.root,
    stat: targetStat,
  };
}
