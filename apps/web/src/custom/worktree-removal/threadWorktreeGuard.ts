import type { EnvironmentId, ThreadId } from "@t3tools/contracts";

import { fetchWorkbenchHealth } from "../skill-search/api";
import { inspectThreadWorktreeSafety, type WorktreeInspectThreadData } from "./api";

export type ThreadWorktreeGuardAction = "archive" | "delete";

export interface ThreadWorktreeGuardRequest {
  readonly action: ThreadWorktreeGuardAction;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly threadTitle: string;
  readonly worktreePath: string;
}

export type ThreadWorktreeGuardDialogState =
  | { readonly status: "idle" }
  | {
      readonly status: "confirming";
      readonly request: ThreadWorktreeGuardRequest;
      readonly initialReport: WorktreeInspectThreadData;
    }
  | {
      readonly status: "closing";
      readonly request: ThreadWorktreeGuardRequest;
      readonly initialReport: WorktreeInspectThreadData;
    };

interface PendingGuardConfirmation {
  readonly request: ThreadWorktreeGuardRequest;
  readonly initialReport: WorktreeInspectThreadData;
  readonly resolve: (confirmed: boolean) => void;
}

const idleState: ThreadWorktreeGuardDialogState = { status: "idle" };
let state: ThreadWorktreeGuardDialogState = idleState;
let activeConfirmation: PendingGuardConfirmation | null = null;
let queuedConfirmations: PendingGuardConfirmation[] = [];
const listeners = new Set<() => void>();

function publish(next: ThreadWorktreeGuardDialogState): void {
  state = next;
  for (const listener of listeners) {
    listener();
  }
}

function resolvePendingConfirmations(confirmed: boolean): void {
  activeConfirmation?.resolve(confirmed);
  for (const confirmation of queuedConfirmations) {
    confirmation.resolve(confirmed);
  }
  activeConfirmation = null;
  queuedConfirmations = [];
}

export function readThreadWorktreeGuardState(): ThreadWorktreeGuardDialogState {
  return state;
}

/**
 * Only mounted dialog hosts subscribe. When the last host unmounts, any pending
 * guard confirmation resolves as cancelled.
 */
export function subscribeThreadWorktreeGuardHost(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    if (!listeners.delete(listener) || listeners.size > 0) return;
    resolvePendingConfirmations(false);
    publish(idleState);
  };
}

export function respondToThreadWorktreeGuard(confirmed: boolean): void {
  if (state.status !== "confirming" || !activeConfirmation) return;

  const confirmation = activeConfirmation;
  activeConfirmation = null;
  confirmation.resolve(confirmed);
  publish({
    status: "closing",
    request: state.request,
    initialReport: state.initialReport,
  });
}

export function completeThreadWorktreeGuardClose(): void {
  if (state.status !== "closing") return;

  const next = queuedConfirmations.shift();
  if (!next) {
    publish(idleState);
    return;
  }

  activeConfirmation = next;
  publish({
    status: "confirming",
    request: next.request,
    initialReport: next.initialReport,
  });
}

/**
 * Fail-open safety pre-check before archiving or deleting a worktree thread.
 * Silently returns `true` when no host is mounted, when not targeting the local
 * workbench environment, when Sidecar is unreachable, or when all repositories are clean.
 */
export async function confirmThreadWorktreeGuard(
  request: ThreadWorktreeGuardRequest,
): Promise<boolean> {
  if (listeners.size === 0) return true;

  let health: Awaited<ReturnType<typeof fetchWorkbenchHealth>>;
  try {
    health = await fetchWorkbenchHealth();
  } catch {
    return true;
  }
  if (!health || health.localEnvironmentId !== request.environmentId) {
    return true;
  }

  let report: WorktreeInspectThreadData;
  try {
    report = await inspectThreadWorktreeSafety({
      environmentId: request.environmentId,
      threadId: request.threadId,
      worktreePath: request.worktreePath,
      fetchRemote: false,
    });
  } catch {
    return true;
  }

  if (!report.hasWarnings || report.repositories.length === 0) {
    return true;
  }

  if (listeners.size === 0) return true;

  return new Promise<boolean>((resolve) => {
    const pending: PendingGuardConfirmation = {
      request,
      initialReport: report,
      resolve,
    };
    if (activeConfirmation || state.status === "closing") {
      queuedConfirmations.push(pending);
      return;
    }
    activeConfirmation = pending;
    publish({
      status: "confirming",
      request,
      initialReport: report,
    });
  });
}

export function resetThreadWorktreeGuardForTests(): void {
  listeners.clear();
  resolvePendingConfirmations(false);
  publish(idleState);
}
