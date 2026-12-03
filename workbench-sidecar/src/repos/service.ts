import { randomUUID } from "node:crypto";

import { SidecarError } from "../errors.ts";
import type { Logger } from "../shared/logger.ts";
import type { SecretStatus } from "../shared/secrets.ts";
import type { WorkbenchSettingsStore } from "../shared/settingsStore.ts";
import { createInitialCloneProgress, markCloneProgressDone } from "./cloneProgress.ts";
import { rankRepositories } from "./fuzzy.ts";
import type { GitHubRepositoryFetcher } from "./github.ts";
import { extractGitLabHost, type GitLabRepositoryProvider } from "./gitlab.ts";
import type {
  GitLabConfigStatus,
  GitLabConnectionTestResult,
  GitLabMintTokenResult,
  RepositoryCloneJobError,
  RepositoryCloneJobSnapshot,
  RepositoryCloneJobState,
  RepositoryCloneProgress,
  RepositoryCloneResult,
  RepositoryEntry,
  RepositorySearchResult,
  RepositorySourceFilter,
  RepositorySourceStatus,
} from "./types.ts";

interface CachedSourceData {
  readonly items: readonly RepositoryEntry[];
  readonly account: string | null;
  readonly fetchedAtMs: number;
}

interface RemoteQueryCacheEntry {
  readonly items: readonly RepositoryEntry[];
  readonly fetchedAtMs: number;
}

export interface RepositoryServiceOptions {
  readonly github: GitHubRepositoryFetcher;
  readonly gitlab: GitLabRepositoryProvider;
  readonly settingsStore: WorkbenchSettingsStore;
  readonly logger: Logger;
  readonly cacheTtlMs?: number;
  readonly queryCacheTtlMs?: number;
  readonly now?: () => number;
}

const DEFAULT_CACHE_TTL_MS = 5 * 60_000;
const DEFAULT_QUERY_CACHE_TTL_MS = 60_000;
const MAX_REMOTE_QUERY_CACHE = 40;
const MAX_DISCOVERED_REMOTE_REPOS = 200;
const CLONE_JOB_RETENTION_MS = 30 * 60_000;
const MAX_CLONE_JOBS = 32;
const CANCEL_SETTLE_WAIT_MS = 3_000;

interface CloneJobRecord {
  readonly jobId: string;
  readonly destinationPath: string;
  readonly startedAtMs: number;
  readonly controller: AbortController;
  state: RepositoryCloneJobState;
  progress: RepositoryCloneProgress;
  result?: RepositoryCloneResult;
  error?: RepositoryCloneJobError;
  finishedAtMs: number | null;
  settledPromise: Promise<void>;
}

export class RepositoryService {
  readonly #github: GitHubRepositoryFetcher;
  readonly #gitlab: GitLabRepositoryProvider;
  readonly #settingsStore: WorkbenchSettingsStore;
  readonly #logger: Logger;
  readonly #cacheTtlMs: number;
  readonly #queryCacheTtlMs: number;
  readonly #now: () => number;

  #githubCache: CachedSourceData | null = null;
  #githubInFlight: Promise<CachedSourceData> | null = null;
  #githubGeneration = 0;
  #gitlabCache: CachedSourceData | null = null;
  #gitlabInFlight: Promise<CachedSourceData> | null = null;
  #gitlabGeneration = 0;
  readonly #gitlabQueryCache = new Map<string, RemoteQueryCacheEntry>();
  readonly #gitlabDiscoveredRepos = new Map<string, RepositoryEntry>();
  readonly #cloneJobs = new Map<string, CloneJobRecord>();

  constructor(options: RepositoryServiceOptions) {
    this.#github = options.github;
    this.#gitlab = options.gitlab;
    this.#settingsStore = options.settingsStore;
    this.#logger = options.logger;
    this.#cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.#queryCacheTtlMs = options.queryCacheTtlMs ?? DEFAULT_QUERY_CACHE_TTL_MS;
    this.#now = options.now ?? (() => Date.now());
  }

  invalidateGitLabCache(): void {
    this.#gitlabGeneration += 1;
    this.#gitlabCache = null;
    this.#gitlabInFlight = null;
    this.#gitlabQueryCache.clear();
    this.#gitlabDiscoveredRepos.clear();
  }

  invalidateAllCaches(): void {
    this.#githubGeneration += 1;
    this.#githubCache = null;
    this.#githubInFlight = null;
    this.invalidateGitLabCache();
  }

  async search(input: {
    readonly query?: string;
    readonly source?: RepositorySourceFilter;
    readonly refresh?: boolean;
    readonly includeRemote?: boolean;
    readonly limit?: number;
  }): Promise<RepositorySearchResult> {
    const query = (input.query ?? "").trim();
    const sourceFilter: RepositorySourceFilter =
      input.source === "github" || input.source === "gitlab" ? input.source : "all";
    const refresh = input.refresh === true;
    const includeRemote = input.includeRemote === true;
    const limit = input.limit ?? 500;
    const settings = await this.#settingsStore.read();
    const gitlabHost = extractGitLabHost(settings.gitlabBaseUrl);

    if (refresh) {
      if (sourceFilter === "all" || sourceFilter === "github") {
        this.#githubGeneration += 1;
        this.#githubCache = null;
        this.#githubInFlight = null;
      }
      if (sourceFilter === "all" || sourceFilter === "gitlab") {
        this.invalidateGitLabCache();
      }
    }

    const [githubOutcome, gitlabOutcome] = await Promise.all([
      this.#loadGitHub(sourceFilter === "all" || sourceFilter === "github", refresh),
      this.#loadGitLab(sourceFilter === "all" || sourceFilter === "gitlab", gitlabHost, refresh),
    ]);

    let extraGitLabItems: readonly RepositoryEntry[] = [];
    if (
      includeRemote &&
      query.length >= 2 &&
      (sourceFilter === "all" || sourceFilter === "gitlab") &&
      gitlabOutcome.status.status === "ready"
    ) {
      extraGitLabItems = await this.#searchGitLabRemote(query);
    }

    const combined: RepositoryEntry[] = [];
    const seen = new Set<string>();
    const append = (entries: readonly RepositoryEntry[]) => {
      for (const entry of entries) {
        if (seen.has(entry.id)) continue;
        seen.add(entry.id);
        combined.push(entry);
      }
    };

    if (sourceFilter === "all" || sourceFilter === "github") {
      append(githubOutcome.items);
    }
    if (sourceFilter === "all" || sourceFilter === "gitlab") {
      append(gitlabOutcome.items);
      if (gitlabOutcome.status.status === "ready") {
        append(extraGitLabItems);
        append([...this.#gitlabDiscoveredRepos.values()]);
      }
    }

    const ranked = rankRepositories(combined, query, limit);
    return {
      items: ranked.items,
      totalMatched: ranked.totalMatched,
      sources: {
        github: githubOutcome.status,
        gitlab: gitlabOutcome.status,
      },
      fetchedAt: new Date(this.#now()).toISOString(),
    };
  }

  async getGitLabStatus(): Promise<GitLabConfigStatus> {
    return await this.#gitlab.getStatus();
  }

  async saveGitLabConfig(patch: {
    readonly baseUrl?: string;
    readonly sshHost?: string;
  }): Promise<GitLabConfigStatus> {
    const update: Record<string, unknown> = {};
    if (patch.baseUrl !== undefined) update.gitlabBaseUrl = patch.baseUrl;
    if (patch.sshHost !== undefined) update.gitlabSshHost = patch.sshHost;
    await this.#settingsStore.update(update);
    this.invalidateGitLabCache();
    return await this.#gitlab.getStatus();
  }

  async saveGitLabToken(
    token: string,
  ): Promise<{ readonly token: SecretStatus; readonly username: string | null }> {
    const result = await this.#gitlab.saveToken(token);
    this.invalidateGitLabCache();
    return result;
  }

  async clearGitLabToken(): Promise<SecretStatus> {
    const result = await this.#gitlab.clearToken();
    this.invalidateGitLabCache();
    return result;
  }

  async mintGitLabTokenViaSsh(): Promise<GitLabMintTokenResult> {
    const result = await this.#gitlab.mintTokenViaSsh();
    this.invalidateGitLabCache();
    return result;
  }

  async testGitLabConnection(): Promise<GitLabConnectionTestResult> {
    return await this.#gitlab.testConnection();
  }

  async clone(input: {
    readonly source: string;
    readonly sshUrl: string;
    readonly destinationPath: string;
  }): Promise<RepositoryCloneResult> {
    if (input.source !== "gitlab") {
      throw new SidecarError(
        "unsupported_clone_source",
        "Sidecar 仅负责内网 GitLab 的 Mac SSH 克隆；GitHub 仓库请直接使用 T3 原生克隆。",
        400,
      );
    }
    return await this.#gitlab.cloneRepository({
      sshUrl: input.sshUrl,
      destinationPath: input.destinationPath,
    });
  }

  async startCloneJob(input: {
    readonly source: string;
    readonly sshUrl: string;
    readonly destinationPath: string;
  }): Promise<RepositoryCloneJobSnapshot> {
    if (input.source !== "gitlab") {
      throw new SidecarError(
        "unsupported_clone_source",
        "Sidecar 仅负责内网 GitLab 的 Mac SSH 克隆；GitHub 仓库请直接使用 T3 原生克隆。",
        400,
      );
    }

    this.#pruneCloneJobs();

    const prepared = await this.#gitlab.prepareCloneTarget({
      sshUrl: input.sshUrl,
      destinationPath: input.destinationPath,
    });

    for (const existing of this.#cloneJobs.values()) {
      if (existing.state === "running" && existing.destinationPath === prepared.resolvedDest) {
        throw new SidecarError("clone_in_progress", "该目标目录已有克隆任务正在执行。", 409);
      }
    }

    const jobId = randomUUID();
    const startedAtMs = this.#now();
    const controller = new AbortController();
    const job: CloneJobRecord = {
      jobId,
      destinationPath: prepared.resolvedDest,
      startedAtMs,
      controller,
      state: "running",
      progress: createInitialCloneProgress(0),
      finishedAtMs: null,
      settledPromise: Promise.resolve(),
    };

    this.#cloneJobs.set(jobId, job);
    this.#pruneCloneJobs();

    job.settledPromise = this.#gitlab
      .executePreparedClone(prepared, {
        signal: controller.signal,
        now: this.#now,
        onProgress: (progress) => {
          if (job.state === "running") {
            job.progress = progress;
          }
        },
      })
      .then((result) => {
        const elapsedMs = Math.max(0, this.#now() - job.startedAtMs);
        if (job.state === "running" && !controller.signal.aborted) {
          job.state = "done";
          job.result = result;
          job.progress = markCloneProgressDone(job.progress, elapsedMs);
          job.finishedAtMs = this.#now();
        }
      })
      .catch((error: unknown) => {
        const elapsedMs = Math.max(0, this.#now() - job.startedAtMs);
        job.progress = { ...job.progress, elapsedMs };
        if (
          controller.signal.aborted ||
          job.state === "cancelled" ||
          (error instanceof SidecarError && error.code === "clone_cancelled")
        ) {
          job.state = "cancelled";
          job.finishedAtMs = job.finishedAtMs ?? this.#now();
          return;
        }
        job.state = "error";
        job.error = {
          code: error instanceof SidecarError ? error.code : "clone_failed",
          message: error instanceof Error ? error.message : "克隆内网 GitLab 仓库失败。",
        };
        job.finishedAtMs = this.#now();
      });

    return this.#snapshotCloneJob(job);
  }

  getCloneJob(jobId: string): RepositoryCloneJobSnapshot {
    this.#pruneCloneJobs();
    const job = this.#cloneJobs.get(jobId);
    if (!job) {
      throw new SidecarError("clone_job_not_found", "克隆任务不存在或已过期。", 404);
    }
    return this.#snapshotCloneJob(job);
  }

  async cancelCloneJob(jobId: string): Promise<RepositoryCloneJobSnapshot> {
    this.#pruneCloneJobs();
    const job = this.#cloneJobs.get(jobId);
    if (!job) {
      throw new SidecarError("clone_job_not_found", "克隆任务不存在或已过期。", 404);
    }
    if (job.state === "running") {
      job.state = "cancelled";
      job.finishedAtMs = this.#now();
      job.progress = {
        ...job.progress,
        elapsedMs: Math.max(0, this.#now() - job.startedAtMs),
      };
      job.controller.abort();
      await Promise.race([
        job.settledPromise,
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, CANCEL_SETTLE_WAIT_MS);
          timer.unref();
        }),
      ]);
    }
    return this.#snapshotCloneJob(job);
  }

  dispose(): void {
    for (const job of this.#cloneJobs.values()) {
      if (job.state === "running") {
        job.state = "cancelled";
        job.finishedAtMs = this.#now();
        job.controller.abort();
      }
    }
  }

  #snapshotCloneJob(job: CloneJobRecord): RepositoryCloneJobSnapshot {
    const progress =
      job.state === "running"
        ? {
            ...job.progress,
            elapsedMs: Math.max(0, Math.round(this.#now() - job.startedAtMs)),
          }
        : job.progress;
    return {
      jobId: job.jobId,
      state: job.state,
      destinationPath: job.destinationPath,
      progress,
      ...(job.result ? { result: job.result } : {}),
      ...(job.error ? { error: job.error } : {}),
    };
  }

  #pruneCloneJobs(): void {
    const now = this.#now();
    for (const [id, job] of this.#cloneJobs) {
      if (job.finishedAtMs !== null && now - job.finishedAtMs > CLONE_JOB_RETENTION_MS) {
        this.#cloneJobs.delete(id);
      }
    }
    if (this.#cloneJobs.size <= MAX_CLONE_JOBS) return;
    const finished = [...this.#cloneJobs.values()]
      .filter((job) => job.finishedAtMs !== null)
      .sort((a, b) => (a.finishedAtMs ?? 0) - (b.finishedAtMs ?? 0));
    for (const job of finished) {
      if (this.#cloneJobs.size <= MAX_CLONE_JOBS) break;
      this.#cloneJobs.delete(job.jobId);
    }
  }

  async #loadGitHub(
    shouldFetch: boolean,
    refresh: boolean,
  ): Promise<{
    readonly items: readonly RepositoryEntry[];
    readonly status: RepositorySourceStatus;
  }> {
    const now = this.#now();
    if (this.#githubCache !== null && !refresh) {
      const isStale = now - this.#githubCache.fetchedAtMs >= this.#cacheTtlMs;
      if (isStale && shouldFetch) {
        void this.#fetchGitHubDeduped().catch((error: unknown) => {
          const code = error instanceof SidecarError ? error.code : "github_fetch_failed";
          const message = error instanceof Error ? error.message : "拉取 GitHub 仓库失败。";
          void this.#logger.warn("github_repo_list_failed", { code, message });
        });
      }
      return {
        items: this.#githubCache.items,
        status: {
          source: "github",
          host: "github.com",
          status: "ready",
          account: this.#githubCache.account,
          totalCached: this.#githubCache.items.length,
          errorCode: null,
          errorMessage: null,
        },
      };
    }

    if (!shouldFetch) {
      return {
        items: this.#githubCache?.items ?? [],
        status: {
          source: "github",
          host: "github.com",
          status: this.#githubCache ? "ready" : "unconfigured",
          account: this.#githubCache?.account ?? null,
          totalCached: this.#githubCache?.items.length ?? 0,
          errorCode: null,
          errorMessage: null,
        },
      };
    }

    try {
      const data = await this.#fetchGitHubDeduped();
      return {
        items: data.items,
        status: {
          source: "github",
          host: "github.com",
          status: "ready",
          account: data.account,
          totalCached: data.items.length,
          errorCode: null,
          errorMessage: null,
        },
      };
    } catch (error) {
      const code = error instanceof SidecarError ? error.code : "github_fetch_failed";
      const message = error instanceof Error ? error.message : "拉取 GitHub 仓库失败。";
      void this.#logger.warn("github_repo_list_failed", { code, message });
      return {
        items: this.#githubCache?.items ?? [],
        status: {
          source: "github",
          host: "github.com",
          status: code === "github_unauthenticated" ? "unconfigured" : "error",
          account: this.#githubCache?.account ?? null,
          totalCached: this.#githubCache?.items.length ?? 0,
          errorCode: code,
          errorMessage: message,
        },
      };
    }
  }

  async #fetchGitHubDeduped(): Promise<CachedSourceData> {
    if (this.#githubInFlight) return await this.#githubInFlight;
    const generation = this.#githubGeneration;
    const promise = this.#github
      .listRepositories()
      .then((result) => {
        const entry: CachedSourceData = {
          items: result.items,
          account: result.account,
          fetchedAtMs: this.#now(),
        };
        if (generation === this.#githubGeneration) {
          this.#githubCache = entry;
        }
        return entry;
      })
      .finally(() => {
        if (this.#githubInFlight === promise) {
          this.#githubInFlight = null;
        }
      });
    this.#githubInFlight = promise;
    return await promise;
  }

  async #loadGitLab(
    shouldFetch: boolean,
    host: string,
    refresh: boolean,
  ): Promise<{
    readonly items: readonly RepositoryEntry[];
    readonly status: RepositorySourceStatus;
  }> {
    const now = this.#now();
    if (this.#gitlabCache !== null && !refresh) {
      const isStale = now - this.#gitlabCache.fetchedAtMs >= this.#cacheTtlMs;
      if (isStale && shouldFetch) {
        void this.#fetchGitLabDeduped().catch((error: unknown) => {
          const code = error instanceof SidecarError ? error.code : "gitlab_fetch_failed";
          const message = error instanceof Error ? error.message : "拉取内网 GitLab 仓库失败。";
          const needsToken = code === "gitlab_token_missing" || code === "gitlab_unauthorized";
          if (!needsToken) {
            void this.#logger.warn("gitlab_repo_list_failed", { code, message });
          }
        });
      }
      return {
        items: this.#gitlabCache.items,
        status: {
          source: "gitlab",
          host,
          status: "ready",
          account: this.#gitlabCache.account,
          totalCached: this.#gitlabCache.items.length,
          errorCode: null,
          errorMessage: null,
          needsToken: false,
        },
      };
    }

    if (!shouldFetch) {
      const cfg = await this.#gitlab.getStatus().catch(() => null);
      return {
        items: this.#gitlabCache?.items ?? [],
        status: {
          source: "gitlab",
          host,
          status: this.#gitlabCache ? "ready" : cfg?.token.configured ? "ready" : "unconfigured",
          account: this.#gitlabCache?.account ?? null,
          totalCached: this.#gitlabCache?.items.length ?? 0,
          errorCode: cfg?.token.configured ? null : "gitlab_token_missing",
          errorMessage: cfg?.token.configured
            ? null
            : "尚未配置内网 GitLab 只读 Token（read_api）。",
          needsToken: !(cfg?.token.configured ?? false),
        },
      };
    }

    try {
      const data = await this.#fetchGitLabDeduped();
      return {
        items: data.items,
        status: {
          source: "gitlab",
          host,
          status: "ready",
          account: data.account,
          totalCached: data.items.length,
          errorCode: null,
          errorMessage: null,
          needsToken: false,
        },
      };
    } catch (error) {
      const code = error instanceof SidecarError ? error.code : "gitlab_fetch_failed";
      const message = error instanceof Error ? error.message : "拉取内网 GitLab 仓库失败。";
      const needsToken = code === "gitlab_token_missing" || code === "gitlab_unauthorized";
      if (!needsToken) {
        void this.#logger.warn("gitlab_repo_list_failed", { code, message });
      }
      return {
        items: this.#gitlabCache?.items ?? [],
        status: {
          source: "gitlab",
          host,
          status: code === "gitlab_token_missing" ? "unconfigured" : "error",
          account: this.#gitlabCache?.account ?? null,
          totalCached: this.#gitlabCache?.items.length ?? 0,
          errorCode: code,
          errorMessage: message,
          needsToken,
        },
      };
    }
  }

  async #fetchGitLabDeduped(): Promise<CachedSourceData> {
    if (this.#gitlabInFlight) return await this.#gitlabInFlight;
    const generation = this.#gitlabGeneration;
    const promise = this.#gitlab
      .listBaseRepositories()
      .then((result) => {
        const entry: CachedSourceData = {
          items: result.items,
          account: result.account,
          fetchedAtMs: this.#now(),
        };
        if (generation === this.#gitlabGeneration) {
          this.#gitlabCache = entry;
        }
        return entry;
      })
      .finally(() => {
        if (this.#gitlabInFlight === promise) {
          this.#gitlabInFlight = null;
        }
      });
    this.#gitlabInFlight = promise;
    return await promise;
  }

  async #searchGitLabRemote(query: string): Promise<readonly RepositoryEntry[]> {
    const key = query.toLowerCase();
    const now = this.#now();
    const cached = this.#gitlabQueryCache.get(key);
    if (cached && now - cached.fetchedAtMs < this.#queryCacheTtlMs) {
      return cached.items;
    }
    const generation = this.#gitlabGeneration;
    try {
      const items = await this.#gitlab.searchRemoteRepositories(query);
      if (generation !== this.#gitlabGeneration) {
        return [];
      }
      if (this.#gitlabQueryCache.size >= MAX_REMOTE_QUERY_CACHE) {
        const oldestKey = this.#gitlabQueryCache.keys().next().value;
        if (oldestKey !== undefined) this.#gitlabQueryCache.delete(oldestKey);
      }
      this.#gitlabQueryCache.set(key, { items, fetchedAtMs: this.#now() });
      for (const item of items) {
        if (this.#gitlabDiscoveredRepos.size >= MAX_DISCOVERED_REMOTE_REPOS) {
          const oldestId = this.#gitlabDiscoveredRepos.keys().next().value;
          if (oldestId !== undefined) this.#gitlabDiscoveredRepos.delete(oldestId);
        }
        this.#gitlabDiscoveredRepos.set(item.id, item);
      }
      return items;
    } catch {
      return [];
    }
  }
}
