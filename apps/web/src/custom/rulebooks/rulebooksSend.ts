/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom thread rulebooks send-time injection helper */
import type { ComposerContextRecord, EnvironmentId, TaskFolder } from "@t3tools/contracts";
import * as Option from "effect/Option";

import { stackedThreadToast, toastManager } from "../../components/ui/toast";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { filesystemEnvironment } from "../../state/filesystem";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { WorkbenchApiError } from "../workbench/api";
import {
  markThreadRulebooksInjected,
  prepareThreadRulebooksForSend,
  type RulebookPrepareSendCommitState,
} from "./api";
import { buildRulebooksGuideContextRecord } from "./rulebookContextRecords";
import { threadRulebooksKey, useRulebooksStore } from "./rulebooksStore";

let rulebookContextSeq = 0;

export interface PreparedThreadRulebooksSend {
  readonly contextRecords: readonly ComposerContextRecord[];
  readonly commitState: RulebookPrepareSendCommitState | null;
}

export interface ThreadRulebooksScopeInput {
  readonly projectId?: string | null | undefined;
  readonly workspaceRoot?: string | null | undefined;
  readonly taskFolder?: TaskFolder | null | undefined;
  readonly worktreeRepositories?: ReadonlyArray<{ readonly path: string }> | undefined;
  readonly repoNames?: readonly string[] | undefined;
  readonly repoPaths?: readonly string[] | undefined;
}

export interface CollectedThreadRulebooksScope {
  readonly projectId: string | null;
  readonly workspaceRoot: string | null;
  readonly repoNames: readonly string[] | undefined;
  readonly repoPaths: readonly string[] | undefined;
}

function trimTrailingSlashes(raw: string): string {
  if (raw === "/") return raw;
  return raw.replace(/\/+$/u, "");
}

function basenameOf(rawPath: string): string {
  const normalized = trimTrailingSlashes(rawPath);
  const slash = normalized.lastIndexOf("/");
  return slash >= 0 ? normalized.slice(slash + 1) : normalized;
}

function isAbsoluteOrHomePath(raw: string): boolean {
  return raw.startsWith("/") || raw === "~" || raw.startsWith("~/");
}

function dedupeNonEmpty(items: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function isLinkedReadOnlyPathname(pathname?: string | null): boolean {
  const target =
    pathname !== undefined
      ? pathname
      : typeof window !== "undefined"
        ? window.location.pathname
        : null;
  return typeof target === "string" && target.startsWith("/linked/");
}

export function collectThreadRulebooksScope(
  input: ThreadRulebooksScopeInput,
): CollectedThreadRulebooksScope {
  const projectId = input.projectId?.trim() || null;
  const workspaceRoot = input.workspaceRoot?.trim() || null;

  if (input.repoNames !== undefined || input.repoPaths !== undefined) {
    return {
      projectId,
      workspaceRoot,
      repoNames: input.repoNames !== undefined ? dedupeNonEmpty(input.repoNames) : undefined,
      repoPaths: input.repoPaths !== undefined ? dedupeNonEmpty(input.repoPaths) : undefined,
    };
  }

  if (input.taskFolder) {
    const names: string[] = [];
    const paths: string[] = [];
    for (const repo of input.taskFolder.repositories) {
      if (repo.name.trim()) names.push(repo.name.trim());
      if (repo.repositoryPath.trim()) {
        paths.push(repo.repositoryPath.trim());
        const base = basenameOf(repo.repositoryPath.trim());
        if (base) names.push(base);
      }
      if (repo.worktreePath.trim()) {
        paths.push(repo.worktreePath.trim());
      }
    }
    if (input.taskFolder.projectIsWorktree && input.taskFolder.projectRoot.trim()) {
      const root = input.taskFolder.projectRoot.trim();
      paths.push(root);
      const base = basenameOf(root);
      if (base) names.push(base);
    }
    return {
      projectId: projectId ?? input.taskFolder.projectId,
      workspaceRoot: workspaceRoot ?? input.taskFolder.projectRoot,
      repoNames: dedupeNonEmpty(names),
      repoPaths: dedupeNonEmpty(paths),
    };
  }

  if (input.worktreeRepositories !== undefined) {
    const names: string[] = [];
    const paths: string[] = [];
    const cleanRoot = workspaceRoot ? trimTrailingSlashes(workspaceRoot) : null;
    for (const entry of input.worktreeRepositories) {
      const rawPath = entry.path.trim();
      if (!rawPath) continue;
      if (isAbsoluteOrHomePath(rawPath)) {
        paths.push(rawPath);
        const base = basenameOf(rawPath);
        if (base) names.push(base);
      } else {
        if (cleanRoot) {
          paths.push(`${cleanRoot}/${rawPath.replace(/^\/+/u, "")}`);
        }
        const base = basenameOf(rawPath);
        if (base) names.push(base);
      }
    }
    return {
      projectId,
      workspaceRoot,
      repoNames: dedupeNonEmpty(names),
      repoPaths: dedupeNonEmpty(paths),
    };
  }

  return {
    projectId,
    workspaceRoot,
    repoNames: undefined,
    repoPaths: undefined,
  };
}

export function readCachedTaskFolder(
  environmentId: EnvironmentId,
  threadId: string,
  worktreePath: string | null | undefined,
): TaskFolder | null {
  const threadKey = threadRulebooksKey(environmentId, threadId);
  const fromStore = useRulebooksStore.getState().taskFoldersByThread[threadKey];
  if (fromStore !== undefined) {
    return fromStore;
  }
  const trimmedWorktreePath = worktreePath?.trim();
  if (!trimmedWorktreePath) return null;
  try {
    const atom = filesystemEnvironment.taskFolder({
      environmentId,
      input: { worktreePath: trimmedWorktreePath },
    });
    const result = appAtomRegistry.get(atom);
    if (result._tag === "Success") {
      return result.value.taskFolder ?? null;
    }
    if (result._tag === "Failure") {
      return Option.getOrNull(result.previousSuccess)?.value.taskFolder ?? null;
    }
  } catch {
    // Non-blocking: fall back to workspaceRoot / worktreeRepositories.
  }
  return null;
}

export async function prepareThreadRulebooksContextForSend(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: string;
  readonly promptText?: string | undefined;
  readonly projectId?: string | null | undefined;
  readonly workspaceRoot?: string | null | undefined;
  readonly worktreePath?: string | null | undefined;
  readonly taskFolder?: TaskFolder | null | undefined;
  readonly worktreeRepositories?: ReadonlyArray<{ readonly path: string }> | undefined;
  readonly repoNames?: readonly string[] | undefined;
  readonly repoPaths?: readonly string[] | undefined;
  readonly latestCompactionId?: string | null | undefined;
  readonly providerInstanceId?: string | null | undefined;
  readonly freshSession?: boolean | undefined;
  readonly forceCompaction?: boolean | undefined;
  readonly isFirstTurn?: boolean | undefined;
  readonly pathname?: string | null | undefined;
}): Promise<PreparedThreadRulebooksSend> {
  const trimmedPrompt = input.promptText?.trim() ?? "";
  if (trimmedPrompt.startsWith("/")) {
    return { contextRecords: [], commitState: null };
  }

  if (isLinkedReadOnlyPathname(input.pathname)) {
    return { contextRecords: [], commitState: null };
  }

  const localEnvironmentId = appAtomRegistry.get(localEnvironmentIdAtom);
  if (localEnvironmentId === null || localEnvironmentId !== input.environmentId) {
    return { contextRecords: [], commitState: null };
  }

  const resolvedTaskFolder =
    input.taskFolder !== undefined
      ? input.taskFolder
      : readCachedTaskFolder(input.environmentId, input.threadId, input.worktreePath);

  const scope = collectThreadRulebooksScope({
    projectId: input.projectId,
    workspaceRoot: input.workspaceRoot,
    taskFolder: resolvedTaskFolder,
    worktreeRepositories: input.worktreeRepositories,
    repoNames: input.repoNames,
    repoPaths: input.repoPaths,
  });

  if (
    !scope.projectId &&
    !scope.workspaceRoot &&
    (scope.repoNames === undefined || scope.repoNames.length === 0) &&
    (scope.repoPaths === undefined || scope.repoPaths.length === 0)
  ) {
    return { contextRecords: [], commitState: null };
  }

  let prepared;
  try {
    prepared = await prepareThreadRulebooksForSend({
      environmentId: input.environmentId,
      threadId: input.threadId,
      projectId: scope.projectId,
      workspaceRoot: scope.workspaceRoot,
      ...(scope.repoNames !== undefined ? { repoNames: scope.repoNames } : {}),
      ...(scope.repoPaths !== undefined ? { repoPaths: scope.repoPaths } : {}),
      ...(input.latestCompactionId !== undefined
        ? { latestCompactionId: input.latestCompactionId }
        : {}),
      ...(input.providerInstanceId !== undefined
        ? { providerInstanceId: input.providerInstanceId }
        : {}),
      ...(input.freshSession !== undefined ? { freshSession: input.freshSession } : {}),
      ...(input.forceCompaction === true ? { forceCompaction: true } : {}),
      ...(input.isFirstTurn === true ? { isFirstTurn: true } : {}),
    });
  } catch (error) {
    if (
      error instanceof WorkbenchApiError &&
      error.code !== "workbench_unreachable" &&
      error.status >= 400
    ) {
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: "生效规范准备失败，已继续发送",
          description: error.message,
        }),
      );
    }
    return { contextRecords: [], commitState: null };
  }

  if (!prepared.shouldInject || !prepared.block) {
    return { contextRecords: [], commitState: null };
  }

  rulebookContextSeq += 1;
  const record = buildRulebooksGuideContextRecord({
    producerId: `rb-${String(Date.now())}-${String(rulebookContextSeq)}`,
    reason: prepared.reason,
    activeCount: prepared.activeCount,
    text: prepared.block.text,
  });

  return {
    contextRecords: [record],
    commitState: prepared.commitState ?? null,
  };
}

export async function commitThreadRulebooksInjection(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: string;
  readonly commitState: RulebookPrepareSendCommitState;
  readonly messageId?: string | null;
  readonly providerInstanceId?: string | null;
}): Promise<void> {
  try {
    const providerInstanceId =
      input.providerInstanceId !== undefined
        ? input.providerInstanceId
        : input.commitState.providerInstanceId;
    const res = await markThreadRulebooksInjected({
      environmentId: input.environmentId,
      threadId: input.threadId,
      signature: input.commitState.signature,
      compactionId: input.commitState.compactionId,
      ...(providerInstanceId !== undefined ? { providerInstanceId } : {}),
      ...(input.messageId !== undefined ? { messageId: input.messageId } : {}),
      reason: input.commitState.reason,
    });
    useRulebooksStore
      .getState()
      .applyInjected(threadRulebooksKey(input.environmentId, input.threadId), res.lastInjectedAt);
  } catch {
    // Non-blocking: message already dispatched; next turn will reconcile state.
  }
}
