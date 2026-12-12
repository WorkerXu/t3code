/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom workbench instruction file scope helpers */
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import {
  isListedThreadLineage,
  type EnvironmentId,
  type ProjectTrackedFolder,
  type TaskFolder,
  type ThreadId,
} from "@t3tools/contracts";

import type { InstructionFilesScope } from "./api";

export type InstructionScopeGroup = "root" | "subrepo" | "other";

export interface InstructionScopeTarget {
  readonly id: string;
  readonly group: InstructionScopeGroup;
  readonly scope: InstructionFilesScope;
  readonly dir: string | null;
  readonly label: string;
  readonly badge: string | null;
  readonly pathHint: string;
}

export interface OtherConversationImportOption {
  readonly threadId: ThreadId;
  readonly title: string;
  readonly projectTitle: string;
  readonly branch: string | null;
  readonly isWorktree: boolean;
  readonly dir: string;
  readonly updatedAt: string;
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

export function formatComposerLinkPath(filePath: string, gitCwd: string | null): string {
  const normalizedFile = trimTrailingSlashes(filePath);
  if (gitCwd) {
    const normalizedRoot = trimTrailingSlashes(gitCwd);
    const prefix = normalizedRoot === "/" ? "/" : `${normalizedRoot}/`;
    if (normalizedFile.startsWith(prefix)) {
      const relative = normalizedFile.slice(prefix.length);
      if (relative.length > 0) {
        return relative;
      }
    }
  }
  return normalizedFile;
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

  // 1. 当前目录根永远排最前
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

  // 2. 当前对话子仓库紧随其后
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

  // 3. 其他作用域（项目根目录 + 全局规则）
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
    label: "全局规则",
    badge: null,
    pathHint: "~/.codex · ~/.claude · ~/.gemini",
  });

  return targets;
}

function isImportableConversationThread(thread: EnvironmentThreadShell): boolean {
  if (thread.archivedAt !== null) return false;
  if (thread.id.startsWith("thread:subagent:") || thread.id.startsWith("thread:delegated-task:")) {
    return false;
  }
  return isListedThreadLineage(thread.lineage);
}

export function buildOtherConversationOptions(input: {
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly environmentId: EnvironmentId;
  readonly activeThreadId: ThreadId | null;
}): readonly OtherConversationImportOption[] {
  const projectById = new Map<string, EnvironmentProject>();
  for (const project of input.projects) {
    if (project.environmentId === input.environmentId) {
      projectById.set(project.id, project);
    }
  }

  const options: OtherConversationImportOption[] = [];
  for (const thread of input.threads) {
    if (thread.environmentId !== input.environmentId) continue;
    if (input.activeThreadId !== null && thread.id === input.activeThreadId) continue;
    if (!isImportableConversationThread(thread)) continue;
    const project = projectById.get(thread.projectId);
    const rawDir = thread.worktreePath ?? project?.workspaceRoot ?? null;
    if (!rawDir) continue;
    const dir = trimTrailingSlashes(rawDir);
    options.push({
      threadId: thread.id,
      title: thread.title.trim() || "未命名对话",
      projectTitle: project?.title.trim() || basenameOf(dir),
      branch: thread.branch,
      isWorktree: thread.worktreePath !== null,
      dir,
      updatedAt: thread.updatedAt,
    });
  }

  return options.toSorted((left, right) => right.updatedAt.localeCompare(left.updatedAt));
}
