export interface TaskFolderRepositoryRecord {
  readonly repositoryPath: string;
  readonly worktreePath: string;
  readonly name: string;
}

export interface TaskFolderRowRecord {
  readonly root: string;
  readonly realRoot: string;
  readonly projectId: string;
  readonly projectRoot: string;
  readonly anchor: string;
  readonly projectPath: string;
  readonly projectIsWorktree: boolean;
  readonly repositories: ReadonlyArray<TaskFolderRepositoryRecord>;
  readonly rawRepositoriesJson: string;
  readonly createdAt: string;
}

export interface WorktreeRemovalBlocker {
  readonly code: string;
  readonly message: string;
}

export interface WorktreeDirtyFile {
  readonly status: string;
  readonly path: string;
}

export interface WorktreeIgnoredEntry {
  readonly path: string;
  readonly sensitive: boolean;
}

export interface WorktreeSharedThread {
  readonly threadId: string;
  readonly title: string;
  readonly archived: boolean;
}

export interface WorktreeProcessOccupant {
  readonly pid: number;
  readonly command: string;
  readonly cwd: string;
}

export interface WorktreeCommitPreview {
  readonly sha: string;
  readonly shortSha: string;
  readonly subject: string;
}

export type WorktreeInProgressOperation = "rebase" | "merge" | "cherry-pick" | "revert" | "bisect";

export interface WorktreeRepoGitSafetyReport {
  readonly repositoryName: string;
  readonly repositoryPath: string;
  readonly worktreePath: string;
  readonly isProjectRoot: boolean;
  readonly branch: string | null;
  readonly headSha: string | null;
  readonly inProgressOperation: WorktreeInProgressOperation | null;
  readonly dirtyCount: number;
  readonly dirtyFiles: ReadonlyArray<WorktreeDirtyFile>;
  readonly remoteName: string | null;
  readonly hasRemote: boolean;
  readonly upstreamRef: string | null;
  readonly noUpstreamBranch: boolean;
  readonly unpushedCommitCount: number;
  readonly unpushedCommits: ReadonlyArray<WorktreeCommitPreview>;
  readonly defaultBranch: string | null;
  readonly defaultBranchRef: string | null;
  readonly isOnDefaultBranch: boolean;
  readonly isMergedIntoDefaultBranch: boolean | null;
  readonly unmergedCommitCount: number;
  readonly unmergedCommits: ReadonlyArray<WorktreeCommitPreview>;
  readonly fetchError: string | null;
  readonly hasWarnings: boolean;
  readonly canMergeToDefault: boolean;
  readonly mergeBlockedReason: string | null;
}

export interface WorktreeRemoveRepositoryPreflightInput {
  readonly threadId: string;
  readonly worktreePath: string;
  readonly repositoryPath: string;
  readonly fetchRemote?: boolean;
}

export interface WorktreeRemoveRepositoryExecuteInput extends WorktreeRemoveRepositoryPreflightInput {
  readonly force?: boolean;
  readonly allowShared?: boolean;
}

export interface WorktreeRemoveRepositoryPreflightResult {
  readonly canRemove: boolean;
  readonly blockers: ReadonlyArray<WorktreeRemovalBlocker>;
  readonly dirtyFiles: ReadonlyArray<WorktreeDirtyFile>;
  readonly dirtyCount: number;
  readonly ignoredEntries: ReadonlyArray<WorktreeIgnoredEntry>;
  readonly ignoredCount: number;
  readonly sharedThreads: ReadonlyArray<WorktreeSharedThread>;
  readonly isOutsideProjectCwd: boolean;
  readonly requiresForce: boolean;
  readonly requiresSharedConfirm: boolean;
  readonly repositoryName: string;
  readonly repositoryPath: string;
  readonly worktreePath: string;
  readonly branch: string | null;
  readonly gitSafety: WorktreeRepoGitSafetyReport | null;
}

export interface WorktreeInspectThreadInput {
  readonly threadId: string;
  readonly worktreePath: string;
  readonly fetchRemote?: boolean;
}

export interface WorktreeInspectThreadResult {
  readonly threadId: string;
  readonly worktreePath: string;
  readonly fetchedRemote: boolean;
  readonly hasWarnings: boolean;
  readonly repositories: ReadonlyArray<WorktreeRepoGitSafetyReport>;
}

export interface WorktreeMergeToDefaultInput {
  readonly threadId: string;
  readonly worktreePath: string;
  readonly repositoryPath: string;
  readonly push?: boolean;
}

export interface WorktreeMergeToDefaultResult {
  readonly repositoryName: string;
  readonly branch: string;
  readonly defaultBranch: string;
  readonly remoteName: string | null;
  readonly merged: boolean;
  readonly alreadyMerged: boolean;
  readonly fastForward: boolean;
  readonly pushed: boolean;
  readonly pushError: string | null;
  readonly commitSha: string;
}

export interface WorktreeRemoveRepositoryExecuteResult {
  readonly removed: true;
  readonly resurrected: boolean;
  readonly repositoryName: string;
  readonly repositoryPath: string;
  readonly worktreePath: string;
  readonly branchPreserved: string | null;
  readonly remainingRepositories: ReadonlyArray<TaskFolderRepositoryRecord>;
}

export interface WorktreeInspectAddBranchInput {
  readonly threadId: string;
  readonly worktreePath: string;
  readonly repositoryPath: string;
}

export interface WorktreeInspectAddBranchResult {
  readonly threadBranch: string;
  readonly threadBranchAlreadyExists: boolean;
  readonly defaultBranch: string | null;
}

export interface WorktreePrepareAddBranchInput {
  readonly threadId: string;
  readonly worktreePath: string;
  readonly repositoryPath: string;
  readonly baseRef: string;
  readonly isRemote?: boolean;
}

export interface WorktreePrepareAddBranchResult {
  readonly prepared: boolean;
  readonly alreadyExists: boolean;
  readonly threadBranch: string;
  readonly baseRef: string | null;
  readonly commitSha: string | null;
}

export interface WorktreeCleanupAddBranchInput {
  readonly repositoryPath: string;
  readonly threadBranch: string;
  readonly commitSha: string;
}

export interface WorktreeCleanupAddBranchResult {
  readonly cleaned: boolean;
}
