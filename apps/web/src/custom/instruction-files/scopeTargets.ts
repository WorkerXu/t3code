/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom workbench instruction file scope helpers */
import type { ProjectTrackedFolder, TaskFolder } from "@t3tools/contracts";

import type { InstructionFilesScope } from "./api";

type InstructionScopeGroup = "root" | "subrepo" | "other";

export interface InstructionScopeTarget {
  readonly id: string;
  readonly group: InstructionScopeGroup;
  readonly scope: InstructionFilesScope;
  readonly dir: string | null;
  readonly label: string;
  readonly badge: string | null;
  readonly pathHint: string;
}

function trimTrailingSlashes(value: string): string {
  if (value === "/") return value;
  return value.replace(/\/+$/u, "");
}

function basenameOf(targetPath: string): string {
  const normalized = trimTrailingSlashes(targetPath);
  const slash = normalized.lastIndexOf("/");
  return slash >= 0 ? normalized.slice(slash + 1) || normalized : normalized;
}

export function formatPathForDisplay(rawPath: string): string {
  const match = /^\/home\/[^/]+(\/.*)?$/u.exec(rawPath);
  if (match) {
    return `~${match[1] ?? ""}`;
  }
  return rawPath;
}

export function buildInstructionScopeTargets(input: {
  readonly currentRoot: string | null;
  readonly projectRoot: string | null;
  readonly isWorktree: boolean;
  readonly taskFolder: TaskFolder | null;
  readonly trackedFolders: ReadonlyArray<ProjectTrackedFolder>;
}): readonly InstructionScopeTarget[] {
  const targets: InstructionScopeTarget[] = [];
  const seenDirs = new Set<string>();

  const currentRoot = input.currentRoot ? trimTrailingSlashes(input.currentRoot) : null;
  const projectRoot = input.projectRoot ? trimTrailingSlashes(input.projectRoot) : null;

  if (currentRoot) {
    seenDirs.add(currentRoot);
    targets.push({
      id: `dir:${currentRoot}`,
      group: "root",
      scope: "directory",
      dir: currentRoot,
      label: "当前目录根",
      badge: input.isWorktree ? "worktree" : null,
      pathHint: formatPathForDisplay(currentRoot),
    });
  }

  const subrepos: Array<{ readonly name: string; readonly dir: string }> = [];
  if (input.taskFolder !== null) {
    for (const repo of input.taskFolder.repositories) {
      const dir = trimTrailingSlashes(repo.worktreePath);
      if (seenDirs.has(dir)) continue;
      seenDirs.add(dir);
      subrepos.push({ name: repo.name || basenameOf(dir), dir });
    }
  } else {
    for (const folder of input.trackedFolders) {
      const dir = trimTrailingSlashes(folder.path);
      if (seenDirs.has(dir)) continue;
      seenDirs.add(dir);
      subrepos.push({ name: folder.name || basenameOf(dir), dir });
    }
  }

  for (const repo of subrepos) {
    targets.push({
      id: `dir:${repo.dir}`,
      group: "subrepo",
      scope: "directory",
      dir: repo.dir,
      label: repo.name,
      badge: null,
      pathHint: formatPathForDisplay(repo.dir),
    });
  }

  const effectiveProjectRoot = input.taskFolder
    ? trimTrailingSlashes(input.taskFolder.projectRoot)
    : projectRoot;
  if (effectiveProjectRoot && !seenDirs.has(effectiveProjectRoot)) {
    seenDirs.add(effectiveProjectRoot);
    targets.push({
      id: `dir:${effectiveProjectRoot}`,
      group: "other",
      scope: "directory",
      dir: effectiveProjectRoot,
      label: "项目根目录",
      badge: "主目录",
      pathHint: formatPathForDisplay(effectiveProjectRoot),
    });
  }

  targets.push({
    id: "global",
    group: "other",
    scope: "global",
    dir: null,
    label: "全局三端",
    badge: null,
    pathHint: "~/.codex · ~/.claude · ~/.gemini",
  });

  return targets;
}
