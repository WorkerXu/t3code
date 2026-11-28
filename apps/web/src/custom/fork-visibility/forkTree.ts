export interface ForkLineageLike {
  readonly parentThreadId: string | null;
  readonly relationshipToParent: "fork" | "subagent" | null;
  readonly sideChat?: boolean | undefined;
  readonly workflowStep?: boolean | undefined;
}

export interface ForkThreadLike {
  readonly environmentId: string;
  readonly id: string;
  readonly title?: string | undefined;
  readonly archivedAt: string | null;
  readonly lineage: ForkLineageLike;
}

export interface ThreadRefLike {
  readonly environmentId: string;
  readonly threadId: string;
}

export function forkThreadKey(environmentId: string, threadId: string): string {
  return `${environmentId}\u0000${threadId}`;
}

export function isForkThread(thread: { readonly lineage: ForkLineageLike }): boolean {
  return thread.lineage.relationshipToParent === "fork";
}

/** Subagents, side chats, and workflow steps never get their own list row. */
export function isListedSidebarThread(thread: { readonly lineage: ForkLineageLike }): boolean {
  return (
    thread.lineage.relationshipToParent !== "subagent" &&
    thread.lineage.sideChat !== true &&
    thread.lineage.workflowStep !== true
  );
}

/**
 * Forks stay out of the sidebar while the thread they branched from still has
 * a row. A fork whose parent is gone or archived has nowhere else to live, so
 * it falls back into the list instead of becoming unreachable.
 */
export function hiddenForkThreadKeys(threads: ReadonlyArray<ForkThreadLike>): ReadonlySet<string> {
  const byKey = new Map<string, ForkThreadLike>();
  for (const thread of threads) {
    byKey.set(forkThreadKey(thread.environmentId, thread.id), thread);
  }

  const hidden = new Set<string>();
  const decided = new Map<string, boolean>();
  const isHiddenFork = (thread: ForkThreadLike): boolean => {
    const key = forkThreadKey(thread.environmentId, thread.id);
    const cached = decided.get(key);
    if (cached !== undefined) return cached;
    // A broken lineage cycle must not hang the sidebar.
    decided.set(key, false);
    if (!isForkThread(thread) || thread.lineage.parentThreadId === null) return false;
    const visited = new Set<string>([key]);
    let parentId: string | null = thread.lineage.parentThreadId;
    let sawForkParent = false;
    let cycled = false;
    while (parentId !== null) {
      const parentKey = forkThreadKey(thread.environmentId, parentId);
      if (visited.has(parentKey)) {
        cycled = true;
        break;
      }
      visited.add(parentKey);
      const parent = byKey.get(parentKey);
      // The parent fell out of this scope or was archived: the fork is the
      // highest visible row and must be shown.
      if (parent === undefined) break;
      if (parent.archivedAt !== null) break;
      if (isForkThread(parent)) {
        // Whether the parent fork is itself hidden or a visible orphan, its
        // child's nearest visible row is the same one, so the child hides too
        // once the chain is shown to be sound.
        sawForkParent = true;
        parentId = parent.lineage.parentThreadId;
        continue;
      }
      if (isListedSidebarThread(parent)) {
        decided.set(key, true);
        return true;
      }
      // Subagents, side chats, and workflow steps have no row of their own.
      parentId = parent.lineage.parentThreadId;
    }
    const result = sawForkParent && !cycled;
    decided.set(key, result);
    return result;
  };

  for (const thread of threads) {
    if (isHiddenFork(thread)) hidden.add(forkThreadKey(thread.environmentId, thread.id));
  }
  return hidden;
}

/**
 * Every live fork below `target`, breadth first, so multi-level forks are
 * archived or deleted with the thread they came from. Traversal continues
 * through archived forks: an archived middle fork can still have a live child
 * that must not be left behind.
 */
export function collectForkDescendants<T extends ForkThreadLike>(
  threads: ReadonlyArray<T>,
  target: ThreadRefLike,
  options: { readonly action?: "archive" | "delete" } = {},
): T[] {
  const action = options.action ?? "delete";
  const childrenByParent = new Map<string, T[]>();
  for (const thread of threads) {
    // Side chats are deleted with their parent by the server, so they are not
    // a cascade target of their own.
    if (
      !isForkThread(thread) ||
      thread.lineage.parentThreadId === null ||
      thread.lineage.sideChat === true
    ) {
      continue;
    }
    const parentKey = forkThreadKey(thread.environmentId, thread.lineage.parentThreadId);
    const bucket = childrenByParent.get(parentKey);
    if (bucket === undefined) {
      childrenByParent.set(parentKey, [thread]);
    } else {
      bucket.push(thread);
    }
  }

  const collected: T[] = [];
  const seen = new Set<string>([forkThreadKey(target.environmentId, target.threadId)]);
  const queue: string[] = [forkThreadKey(target.environmentId, target.threadId)];
  while (queue.length > 0) {
    const key = queue.shift();
    if (key === undefined) break;
    for (const child of childrenByParent.get(key) ?? []) {
      const childKey = forkThreadKey(child.environmentId, child.id);
      if (seen.has(childKey)) continue;
      seen.add(childKey);
      // Archived forks are walked through so live grandchildren are reachable.
      if (action === "delete" || child.archivedAt === null) {
        collected.push(child);
      }
      queue.push(childKey);
    }
  }
  return collected;
}

/**
 * The row a hidden fork should stand in for: its nearest ancestor that still
 * has a sidebar row. Returns null when nothing above it is visible.
 */
export function resolveVisibleAncestorRef<T extends ForkThreadLike, TRef extends ThreadRefLike>(
  ref: TRef,
  threads: ReadonlyArray<T>,
  isVisible: (thread: T) => boolean,
): TRef | null {
  const byKey = new Map<string, T>();
  for (const thread of threads) {
    byKey.set(forkThreadKey(thread.environmentId, thread.id), thread);
  }
  const visited = new Set<string>();
  let current: TRef | null = ref;
  while (current !== null) {
    const key = forkThreadKey(current.environmentId, current.threadId);
    if (visited.has(key)) return null;
    visited.add(key);
    const thread = byKey.get(key);
    if (thread === undefined) return null;
    if (isVisible(thread)) return current;
    if (thread.lineage.parentThreadId === null) return null;
    current = {
      environmentId: thread.environmentId,
      threadId: thread.lineage.parentThreadId,
    } as TRef;
  }
  return null;
}

const FORK_CASCADE_TITLE_LIMIT = 5;

export interface ForkCascadeMessageInput {
  readonly action: "archive" | "delete";
  readonly title: string | null;
  readonly forks: ReadonlyArray<{ readonly title?: string | undefined }>;
  readonly maxTitles?: number | undefined;
  /** Set when several threads were selected; the copy then names the batch, not one thread. */
  readonly bulkCount?: number | undefined;
}

/**
 * The confirmation copy is deliberately Chinese: this build's operators read
 * Chinese, and the strings must not start drifting into a half-translated mix.
 */
export function buildForkCascadeMessage(input: ForkCascadeMessageInput): string {
  const limit = input.maxTitles ?? FORK_CASCADE_TITLE_LIMIT;
  const parent =
    input.bulkCount !== undefined && input.bulkCount > 1
      ? `选中的 ${input.bulkCount} 个对话`
      : input.title === null
        ? "这个主会话"
        : `「${input.title}」`;
  const count = input.forks.length;
  const verb = input.action === "archive" ? "归档" : "删除";
  const list = input.forks.slice(0, limit).map((fork, index) => {
    return `${index + 1}. ${fork.title?.trim() || "未命名对话"}`;
  });
  if (count > limit) list.push(`…另有 ${count - limit} 个未列出`);
  const consequence =
    input.action === "archive"
      ? "它们会一起归档；撤销时会一并恢复。"
      : "它们会一起被永久删除，且无法恢复。";
  return [`${verb}${parent}？`, `它下面还有 ${count} 个 fork 对话，${consequence}`, ...list].join(
    "\n",
  );
}
