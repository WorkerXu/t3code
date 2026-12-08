import type { SecretStatus } from "../shared/secrets.ts";

export type RepositorySource = "github" | "gitlab";

export type RepositorySourceFilter = "all" | RepositorySource;

export type RepositoryVisibility = "private" | "internal" | "public";

export type RepositoryCloneTransport = "native" | "mac-ssh";

export interface RepositoryEntry {
  readonly id: string;
  readonly source: RepositorySource;
  readonly host: string;
  readonly fullName: string;
  readonly name: string;
  readonly displayName?: string;
  readonly owner: string;
  readonly description: string;
  readonly visibility: RepositoryVisibility;
  readonly archived: boolean;
  readonly defaultBranch: string | null;
  readonly webUrl: string;
  readonly cloneUrl: string;
  readonly sshUrl: string;
  readonly httpUrl: string;
  readonly updatedAt: string | null;
  readonly cloneTransport: RepositoryCloneTransport;
}

export interface RepositorySourceStatus {
  readonly source: RepositorySource;
  readonly host: string;
  readonly status: "ready" | "unconfigured" | "error";
  readonly account: string | null;
  readonly totalCached: number;
  readonly errorCode: string | null;
  readonly errorMessage: string | null;
  readonly needsToken?: boolean;
}

export interface RepositorySearchResult {
  readonly items: readonly RepositoryEntry[];
  readonly totalMatched: number;
  readonly sources: {
    readonly github: RepositorySourceStatus;
    readonly gitlab: RepositorySourceStatus;
  };
  readonly fetchedAt: string;
}

export interface GitLabConfigStatus {
  readonly baseUrl: string;
  readonly host: string;
  readonly sshHost: string;
  readonly token: SecretStatus;
}

export interface GitLabConnectionTestResult {
  readonly ok: boolean;
  readonly sshOk: boolean;
  readonly apiOk: boolean;
  readonly username: string | null;
  readonly message: string;
}

export interface GitLabMintTokenResult {
  readonly token: SecretStatus;
  readonly username: string | null;
  readonly expiresNote: string;
}

export interface RepositoryCloneResult {
  readonly path: string;
  readonly remoteUrl: string;
  readonly source: RepositorySource;
  readonly sshHost: string;
}

export type RepositoryCloneStage =
  | "connecting"
  | "counting"
  | "compressing"
  | "receiving"
  | "resolving"
  | "updating"
  | "done";

export interface RepositoryCloneProgress {
  readonly stage: RepositoryCloneStage;
  readonly stageLabel: string;
  readonly stagePercent: number | null;
  readonly overallPercent: number;
  readonly transferred: string | null;
  readonly speed: string | null;
  readonly elapsedMs: number;
}

export type RepositoryCloneJobState = "running" | "done" | "error" | "cancelled";

export interface RepositoryCloneJobError {
  readonly code: string;
  readonly message: string;
}

export interface RepositoryCloneJobSnapshot {
  readonly jobId: string;
  readonly state: RepositoryCloneJobState;
  readonly destinationPath: string;
  readonly progress: RepositoryCloneProgress;
  readonly result?: RepositoryCloneResult;
  readonly error?: RepositoryCloneJobError;
}

export type GitHubCreateVisibility = "private" | "public";

export interface CreateGitHubRepositoryInput {
  readonly name: string;
  readonly visibility: GitHubCreateVisibility;
  readonly description?: string;
  readonly addReadme?: boolean;
  readonly destinationPath: string;
}

export interface CreateGitHubRepositoryResult {
  readonly repository: RepositoryEntry;
  readonly path: string;
  readonly remoteUrl: string;
}
