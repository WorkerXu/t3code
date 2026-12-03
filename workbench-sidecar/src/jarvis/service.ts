import { SidecarError } from "../errors.ts";
import type { Logger } from "../shared/logger.ts";
import type { ModelService } from "../shared/modelService.ts";
import type { WorkbenchSettings } from "../shared/settingsStore.ts";
import { isRecord } from "../util.ts";
import { JarvisCli } from "./cli.ts";
import { fetchJarvisRelease, installJarvisRelease } from "./install.ts";
import { JarvisLoginManager } from "./login.ts";
import { createJarvisQueryInterpreter, type JarvisQueryInterpreter } from "./query.ts";
import { JarvisSearchService, type JarvisProjectBugSearchInput } from "./search.ts";
import type {
  JarvisBugDetail,
  JarvisBugDetailResult,
  JarvisBugLog,
  JarvisInstallJob,
  JarvisLoginSession,
  JarvisProjectListResult,
  JarvisSearchJob,
  JarvisSearchResult,
  JarvisStatus,
} from "./types.ts";

interface SearchEntry {
  readonly controller: AbortController;
  state: "running" | "done";
  result: JarvisSearchResult | null;
  readonly createdAt: number;
}

export interface JarvisServiceOptions {
  readonly dataDir: string;
  readonly getSettings: () => Promise<WorkbenchSettings>;
  readonly modelService: Pick<ModelService, "generateContent">;
  readonly logger?: Logger;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
  readonly cli?: JarvisCli;
  readonly interpreter?: JarvisQueryInterpreter;
  readonly search?: JarvisSearchService;
  readonly login?: JarvisLoginManager;
}

export class JarvisService {
  readonly #options: JarvisServiceOptions;
  readonly #cli: JarvisCli;
  readonly #search: JarvisSearchService;
  readonly #login: JarvisLoginManager;
  readonly #searches = new Map<string, SearchEntry>();
  readonly #lifetime = new AbortController();
  #installJob: JarvisInstallJob = {
    state: "idle",
    version: null,
    received: 0,
    total: null,
    errorCode: null,
    errorMessage: null,
  };

  constructor(options: JarvisServiceOptions) {
    this.#options = options;
    this.#cli =
      options.cli ??
      new JarvisCli(options.dataDir, {
        resolveExecutable: async () => (await options.getSettings()).jarvisExecutable,
      });
    this.#search =
      options.search ??
      new JarvisSearchService({
        cli: this.#cli,
        interpreter:
          options.interpreter ??
          createJarvisQueryInterpreter({
            modelService: options.modelService,
          }),
        ...(options.now ? { now: options.now } : {}),
      });
    this.#login =
      options.login ??
      new JarvisLoginManager({
        resolveExecutable: () => this.#cli.resolveExecutable(),
        environment: this.#cli.environment,
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
        ...(options.now ? { now: options.now } : {}),
      });
  }

  get cli(): JarvisCli {
    return this.#cli;
  }

  async status(): Promise<JarvisStatus> {
    const settings = await this.#options.getSettings();
    const [version, auth] = await Promise.all([this.#cli.version(), this.#cli.auth()]);
    const installed = version.errorCode !== "not_installed";
    if (!installed) {
      return {
        installed: false,
        version: null,
        platform: null,
        configuredVersion: settings.jarvisVersion,
        configuredPlatform: "linux-arm64",
        authenticated: false,
        userName: null,
        userId: null,
        errorCode: version.errorCode ?? "not_installed",
      };
    }
    return {
      installed: true,
      version: version.version,
      platform: version.platform,
      configuredVersion: settings.jarvisVersion,
      configuredPlatform: "linux-arm64",
      authenticated: auth.user !== null,
      userName: auth.user?.name ?? null,
      userId: auth.user?.id ?? null,
      errorCode: auth.errorCode ?? version.errorCode,
    };
  }

  async startInstall(): Promise<JarvisInstallJob> {
    const settings = await this.#options.getSettings();
    if (this.#installJob.state === "running") return { ...this.#installJob };
    this.#installJob = {
      state: "running",
      version: settings.jarvisVersion,
      received: 0,
      total: null,
      errorCode: null,
      errorMessage: null,
    };
    void this.#runInstall(settings);
    return { ...this.#installJob };
  }

  installStatus(): JarvisInstallJob {
    return { ...this.#installJob };
  }

  async #runInstall(settings: WorkbenchSettings): Promise<void> {
    try {
      const release = await fetchJarvisRelease({
        version: settings.jarvisVersion,
        releaseApiUrl: settings.jarvisReleaseApiUrl,
        downloadBaseUrl: settings.jarvisDownloadBaseUrl,
        signal: this.#lifetime.signal,
        ...(this.#options.fetchImpl ? { fetchImpl: this.#options.fetchImpl } : {}),
      });
      this.#installJob.total = release.size;
      this.#installJob.version = release.version;
      await installJarvisRelease({
        dataDir: this.#options.dataDir,
        release,
        signal: this.#lifetime.signal,
        ...(this.#options.fetchImpl ? { fetchImpl: this.#options.fetchImpl } : {}),
        onProgress: (received) => {
          this.#installJob.received = received;
        },
      });
      this.#installJob.received = release.size;
      this.#installJob.state = "installed";
      this.#installJob.errorCode = null;
      this.#installJob.errorMessage = null;
      await this.#options.logger?.info("jarvis_install", {
        version: release.version,
        platform: release.platform,
        bytes: release.size,
      });
    } catch (error) {
      this.#installJob.state = "failed";
      this.#installJob.errorCode = error instanceof SidecarError ? error.code : "install_failed";
      this.#installJob.errorMessage =
        error instanceof SidecarError
          ? error.message
          : error instanceof Error && error.message.trim()
            ? error.message.trim().slice(0, 300)
            : "安装 Jarvis CLI 失败。";
      await this.#options.logger?.warn("jarvis_install_failed", {
        errorCode: this.#installJob.errorCode,
      });
    }
  }

  async startLogin(): Promise<JarvisLoginSession> {
    const session = await this.#login.start();
    await this.#options.logger?.info("jarvis_login_started", {
      expiresAt: session.expiresAt,
    });
    return session;
  }

  async completeLogin(callbackUrl: string): Promise<{ ok: true }> {
    await this.#login.complete(callbackUrl);
    await this.#options.logger?.info("jarvis_login_callback_delivered");
    return { ok: true };
  }

  cancelLogin(): void {
    this.#login.cancel();
  }

  loginSession(): JarvisLoginSession | null {
    return this.#login.session();
  }

  async listProjects(query?: string, signal?: AbortSignal): Promise<JarvisProjectListResult> {
    const [auth, result] = await Promise.all([
      this.#cli.auth(signal),
      this.#cli.projectList(query, signal),
    ]);
    if (!auth.user) {
      return {
        available: false,
        errorCode: auth.errorCode ?? "not_logged_in",
        projects: [],
        complete: false,
        userId: null,
      };
    }
    if (result.errorCode) {
      return {
        available: false,
        errorCode: result.errorCode,
        projects: [],
        complete: false,
        userId: auth.user.id,
      };
    }
    const projects = result.projects.slice(0, 100);
    await this.#options.logger?.info("jarvis_projects", {
      count: projects.length,
      filtered: Boolean(query?.trim()),
    });
    return {
      available: true,
      errorCode: null,
      projects,
      complete: result.complete && result.projects.length <= projects.length,
      userId: auth.user.id,
    };
  }

  async previewTitle(
    projectId: number,
    title: string,
    signal?: AbortSignal,
  ): Promise<JarvisSearchResult> {
    return await this.#search.previewTitle(projectId, title, signal);
  }

  startBugSearch(input: JarvisProjectBugSearchInput & { requestId: string }): JarvisSearchJob {
    this.#pruneSearches();
    const existing = this.#searches.get(input.requestId);
    if (existing?.state === "running") {
      throw new SidecarError("search_in_progress", "这次 Jarvis 搜索正在进行。", 409);
    }
    const controller = new AbortController();
    const entry: SearchEntry = {
      controller,
      state: "running",
      result: null,
      createdAt: this.#options.now?.() ?? Date.now(),
    };
    this.#searches.set(input.requestId, entry);
    void this.#runSearch(input, entry);
    return { state: "running" };
  }

  bugSearchStatus(requestId: string): JarvisSearchJob {
    this.#pruneSearches();
    const entry = this.#searches.get(requestId);
    if (!entry) return { state: "unknown" };
    if (entry.state === "running") return { state: "running" };
    return {
      state: "done",
      ...(entry.result ? { result: entry.result } : {}),
    };
  }

  async #runSearch(
    input: JarvisProjectBugSearchInput & { requestId: string },
    entry: SearchEntry,
  ): Promise<void> {
    try {
      const result = await this.#search.searchProjectBugs(input, entry.controller.signal);
      entry.result = result;
      entry.state = "done";
      await this.#options.logger?.info("jarvis_bug_search", {
        count: result.bugs.length,
        errorCode: result.errorCode,
        conditions: result.conditions.length,
      });
    } catch {
      entry.result = {
        available: false,
        errorCode: "jarvis_failed",
        conditions: [],
        bugs: [],
        total: 0,
        capped: false,
      };
      entry.state = "done";
    }
  }

  cancelBugSearch(requestId: string): void {
    this.#searches.get(requestId)?.controller.abort();
    this.#searches.delete(requestId);
  }

  #pruneSearches(): void {
    const now = this.#options.now?.() ?? Date.now();
    for (const [requestId, entry] of this.#searches) {
      if (entry.state === "done" && now - entry.createdAt > 2 * 60_000) {
        this.#searches.delete(requestId);
      }
    }
  }

  async bugDetail(projectId: number, bugId: number): Promise<JarvisBugDetailResult> {
    const result = await this.#cli.bugDetail(projectId, bugId);
    if (result.errorCode || !result.data) {
      return {
        available: false,
        errorCode: result.errorCode ?? "invalid_response",
        detail: null,
      };
    }
    return {
      available: true,
      errorCode: null,
      detail: normalizeDetail(result.data, projectId, bugId),
    };
  }

  dispose(): void {
    this.#lifetime.abort();
    for (const entry of this.#searches.values()) entry.controller.abort();
    this.#searches.clear();
    this.#login.cancel();
  }
}

function normalizeDetail(
  data: Record<string, unknown>,
  projectId: number,
  bugId: number,
): JarvisBugDetail {
  const numeric = (value: unknown): number | null =>
    typeof value === "number" && Number.isSafeInteger(value) ? value : null;
  const text = (value: unknown, max = 4_096): string | null =>
    typeof value === "string" ? value.trim().slice(0, max) || null : null;
  const logsRecord = isRecord(data.logs) ? data.logs : null;
  const logRows = Array.isArray(logsRecord?.list) ? logsRecord.list.filter(isRecord) : [];
  const logs: JarvisBugLog[] = [];
  for (const row of logRows.slice(0, 100)) {
    const message =
      text(row.log, 2_000) ?? text(row.item, 2_000) ?? text(row.bizSn, 2_000) ?? "变更记录";
    logs.push({
      id: numeric(row.id),
      time: text(row.createTime, 64),
      operator: text(row.userName, 256) ?? numberLabel(row.operatorId),
      message,
      before: text(row.old, 4_000),
      after: text(row.new, 4_000),
    });
  }
  return {
    id: numeric(data.id) ?? bugId,
    projectId: numeric(data.projectId) ?? projectId,
    title: text(data.bugTitle, 4_096) ?? `Bug #${bugId}`,
    description: text(data.bugDescription, 100_000) ?? "",
    status: numeric(data.status),
    priority: numeric(data.priority),
    severity: numeric(data.severity),
    creatorId: numeric(data.creatorId),
    assigneeId: numeric(data.assigneeId),
    appVersionId: numeric(data.appVersionId),
    taskId: numeric(data.taskId),
    createdAt: text(data.createTime, 64),
    updatedAt: text(data.updateTime, 64),
    logs,
    logsComplete: logsRecord?.complete !== false && logRows.length <= 100,
  };
}

function numberLabel(value: unknown): string | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? `#${value}` : null;
}
