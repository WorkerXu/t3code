export interface JarvisStatus {
  readonly installed: boolean;
  readonly version: string | null;
  readonly platform: string | null;
  readonly configuredVersion: string;
  readonly configuredPlatform: "linux-arm64";
  readonly authenticated: boolean;
  readonly userName: string | null;
  readonly userId: number | null;
  readonly errorCode: string | null;
}

export interface JarvisInstallJob {
  state: "idle" | "running" | "installed" | "failed";
  version: string | null;
  received: number;
  total: number | null;
  errorCode: string | null;
  errorMessage: string | null;
}

export interface JarvisProject {
  readonly id: number;
  readonly name: string;
}

export interface JarvisProjectListResult {
  readonly available: boolean;
  readonly errorCode: string | null;
  readonly projects: readonly JarvisProject[];
  readonly complete: boolean;
  readonly userId: number | null;
}

export interface JarvisCondition {
  readonly key: string;
  readonly kind: "scope" | "status" | "priority" | "severity" | "order" | "time" | "title";
  readonly label: string;
}

export interface JarvisBug {
  readonly id: number;
  readonly projectId: number;
  readonly projectName?: string;
  readonly title: string;
  readonly status?: number;
  readonly priority?: number;
  readonly severity?: number;
  readonly creatorId?: number;
  readonly assigneeId?: number;
  readonly createdAt?: string;
  readonly updatedAt?: string;
}

export interface JarvisSearchResult {
  readonly available: boolean;
  readonly errorCode: string | null;
  readonly conditions: readonly JarvisCondition[];
  readonly bugs: readonly JarvisBug[];
  readonly total: number;
  readonly capped: boolean;
}

export interface JarvisSearchJob {
  readonly state: "running" | "done" | "unknown";
  readonly result?: JarvisSearchResult;
}

export interface JarvisBugLog {
  readonly id: number | null;
  readonly time: string | null;
  readonly operator: string | null;
  readonly message: string;
  readonly before: string | null;
  readonly after: string | null;
}

export interface JarvisBugDetail {
  readonly id: number;
  readonly projectId: number;
  readonly title: string;
  readonly description: string;
  readonly status: number | null;
  readonly priority: number | null;
  readonly severity: number | null;
  readonly creatorId: number | null;
  readonly assigneeId: number | null;
  readonly appVersionId: number | null;
  readonly taskId: number | null;
  readonly createdAt: string | null;
  readonly updatedAt: string | null;
  readonly logs: readonly JarvisBugLog[];
  readonly logsComplete: boolean;
}

export interface JarvisBugDetailResult {
  readonly available: boolean;
  readonly errorCode: string | null;
  readonly detail: JarvisBugDetail | null;
}

export interface JarvisLoginSession {
  readonly state: "running";
  readonly authUrl: string;
  readonly callbackPort: number;
  readonly expiresAt: string;
}

export interface JarvisRefreshJob<T> {
  readonly state: "running" | "done";
  readonly result?: T;
  readonly errorCode?: string;
  readonly startedAt: number;
}
