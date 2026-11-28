export interface CascadeThreadRefLike {
  readonly environmentId: string;
  readonly threadId: string;
}

export function threadRefKey(ref: CascadeThreadRefLike): string {
  return `${ref.environmentId}\u0000${ref.threadId}`;
}

/** One confirmation must not act on the same thread twice. */
export function dedupeThreadRefs<T extends CascadeThreadRefLike>(refs: ReadonlyArray<T>): T[] {
  const seen = new Set<string>();
  const deduped: T[] = [];
  for (const ref of refs) {
    const key = threadRefKey(ref);
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(ref);
  }
  return deduped;
}

export type CascadeDeleteOne<TRef> = (ref: TRef) => Promise<"success" | "failure">;

export interface CascadeDeleteOutcome<TRef> {
  readonly parentDeleted: boolean;
  readonly deletedForks: ReadonlyArray<TRef>;
  readonly failedForks: ReadonlyArray<TRef>;
}

/**
 * Deletes the parent first and then exactly the forks that were confirmed.
 * A failed parent stops the cascade; a failed fork is reported rather than
 * silently ignored.
 */
export async function runCascadeDelete<TRef extends CascadeThreadRefLike>(input: {
  readonly parent: TRef;
  readonly confirmedForks: ReadonlyArray<TRef>;
  readonly deleteOne: CascadeDeleteOne<TRef>;
}): Promise<CascadeDeleteOutcome<TRef>> {
  const parentResult = await input.deleteOne(input.parent);
  if (parentResult === "failure") {
    return { parentDeleted: false, deletedForks: [], failedForks: [...input.confirmedForks] };
  }
  const deletedForks: TRef[] = [];
  const failedForks: TRef[] = [];
  for (const fork of dedupeThreadRefs(input.confirmedForks)) {
    const result = await input.deleteOne(fork);
    if (result === "success") {
      deletedForks.push(fork);
    } else {
      failedForks.push(fork);
    }
  }
  return { parentDeleted: true, deletedForks, failedForks };
}

/**
 * A force-removed worktree is shared state, so it may only go away when every
 * confirmed deletion (parent and forks) really happened.
 */
export function cascadeAllowsWorktreeRemoval<TRef>(outcome: CascadeDeleteOutcome<TRef>): boolean {
  return outcome.parentDeleted && outcome.failedForks.length === 0;
}

export interface CascadeUndoOutcome<TRef> {
  readonly restored: ReadonlyArray<TRef>;
  readonly failed: ReadonlyArray<TRef>;
}

export async function runCascadeUndo<TRef extends CascadeThreadRefLike>(input: {
  readonly refs: ReadonlyArray<TRef>;
  readonly unarchiveOne: (ref: TRef) => Promise<"success" | "failure">;
}): Promise<CascadeUndoOutcome<TRef>> {
  const restored: TRef[] = [];
  const failed: TRef[] = [];
  for (const ref of dedupeThreadRefs(input.refs)) {
    const result = await input.unarchiveOne(ref);
    if (result === "success") {
      restored.push(ref);
    } else {
      failed.push(ref);
    }
  }
  return { restored, failed };
}
