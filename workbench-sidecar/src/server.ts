import http, { type IncomingMessage, type ServerResponse } from "node:http";

import type { SidecarConfig } from "./config.ts";
import {
  LocalEnvironmentResolver,
  SessionAuthenticator,
  requireLocalEnvironment,
  type SessionCheckOptions,
} from "./auth.ts";
import { SidecarError, unauthorized } from "./errors.ts";
import type { Installer, InstallResolution, TargetMode } from "./skills/installer.ts";
import type { SkillsShService } from "./skills/skills-sh.ts";
import { requireCommitSha } from "./skills/skills-sh.ts";
import { describeTargets, type TargetDescription } from "./skills/targets.ts";
import { handleArchifyRoute, type ArchifyRouteDeps } from "./archify/routes.ts";
import { ArchifyWorkspaceRootsResolver } from "./archify/workspaceRoots.ts";
import type { DingTalkRouteDeps } from "./dingtalk/routes.ts";
import { handleDingTalkRoute } from "./dingtalk/routes.ts";
import { FirecrawlService } from "./firecrawl/service.ts";
import { handleFsPickerRoute } from "./fs-picker/routes.ts";
import type { FsPickerService } from "./fs-picker/service.ts";
import { HostDiskService, type HostDiskServiceLike } from "./host-disk/service.ts";
import { handleInstructionFilesRoute } from "./instruction-files/routes.ts";
import { InstructionFilesService } from "./instruction-files/service.ts";
import type { JarvisRouteDeps } from "./jarvis/routes.ts";
import { handleJarvisRoute } from "./jarvis/routes.ts";
import { LibraryClipService } from "./library/clipService.ts";
import { LibraryClipTokenStore } from "./library/clipToken.ts";
import {
  handleLibraryExternalRoute,
  handleLibraryRoute,
  type LibraryRouteDeps,
} from "./library/routes.ts";
import { handleMemoryRoute } from "./memory/routes.ts";
import type { ProjectMemoryService } from "./memory/projectMemory.ts";
import { handleProjectMemoryRoute } from "./memory/projectMemoryRoutes.ts";
import type { MemoryService } from "./memory/service.ts";
import type {
  PromptPredictFeedbackEvent,
  PromptPredictServiceLike,
} from "./prompt-history/types.ts";
import { ProjectFolderDeleteService } from "./repos/folderDelete.ts";
import { handleReposRoute } from "./repos/routes.ts";
import type { RepositoryService } from "./repos/service.ts";
import { extractGeminiText } from "./shared/geminiClient.ts";
import { matchesBearerToken } from "./shared/localApiToken.ts";
import { MentionExpandController, handleMentionRoute } from "./shared/mentionRoutes.ts";
import {
  normalizeModelProvider,
  type ModelService,
  type ModelServiceConfigPatch,
} from "./shared/modelService.ts";
import { SecretStore } from "./shared/secrets.ts";
import type { WorkbenchSettingsStore } from "./shared/settingsStore.ts";
import { handleOpenCliRoute, type OpenCliRouteDeps } from "./opencli/routes.ts";
import { handleSlackRoute, type SlackRouteDeps } from "./slack/routes.ts";
import { ProjectWorkspacesReader } from "./state/ProjectWorkspacesReader.ts";
import type { ThreadLaunchRelationReader } from "./state/ThreadLaunchRelations.ts";
import { isRecord, readCookieHeader, readJsonBody, readString, sendJson } from "./util.ts";
import { AntigravitySkillsSyncService } from "./tools/antigravitySkillsSync.ts";
import { McpSchemaService } from "./tools/mcpSchemas.ts";
import { handleToolsRoute, type ToolsRouteDeps } from "./tools/routes.ts";
import { ToolSearchService } from "./tools/search.ts";
import {
  LocalSkillDetailService,
  isPredominantlyChinese,
  sanitizeFrontmatterEntries,
  selectTranslatableFrontmatter,
  translateFrontmatterEntries,
} from "./tools/skillDetails.ts";
import type { WorktreeAddBranchService } from "./worktree/addBranch.ts";
import { handleWorktreeRoute } from "./worktree/routes.ts";
import { WorktreeSafetyService } from "./worktree/safetyService.ts";
import type { WorktreeRemovalService } from "./worktree/service.ts";

export interface ServerDependencies {
  readonly config: SidecarConfig;
  readonly skills: SkillsShService;
  readonly installer: Installer;
  readonly auth: SessionAuthenticator;
  readonly localEnvironment: LocalEnvironmentResolver;
  readonly threadLaunchRelations: ThreadLaunchRelationReader;
  readonly settingsStore?: WorkbenchSettingsStore;
  readonly modelService?: ModelService;
  readonly localApiToken?: string;
  readonly jarvis?: JarvisRouteDeps;
  readonly dingtalk?: DingTalkRouteDeps;
  readonly memory?: MemoryService;
  readonly projectMemory?: ProjectMemoryService;
  readonly repos?: RepositoryService;
  readonly projectFolderDelete?: ProjectFolderDeleteService;
  readonly worktree?: WorktreeRemovalService;
  readonly worktreeAddBranch?: WorktreeAddBranchService;
  readonly worktreeSafety?: WorktreeSafetyService;
  readonly fsPicker?: FsPickerService;
  readonly instructionFiles?: InstructionFilesService;
  readonly firecrawl?: FirecrawlService;
  readonly library?: LibraryRouteDeps;
  readonly archify?: ArchifyRouteDeps;
  readonly slack?: SlackRouteDeps;
  readonly opencli?: OpenCliRouteDeps;
  readonly hostDisk?: HostDiskServiceLike;
  readonly promptPredict?: PromptPredictServiceLike;
  readonly tools?: ToolsRouteDeps;
  /** Shared with the installer so both see the same live Magpie state. */
  readonly resolveTargets?: (
    environmentId: string,
    instanceId: string,
  ) => Promise<TargetDescription>;
  readonly now?: () => number;
  readonly startedAt?: number;
  readonly pid?: number;
}

const HEALTH_PATH = "/api/workbench/health";
const INTERNAL_MODEL_SERVICE_STATUS_PATH = "/internal/model-service/status";
const INTERNAL_MODEL_SERVICE_GENERATE_PATH = "/internal/model-service/generate";
const INTERNAL_GENERATE_MAX_BODY_BYTES = 256 * 1024;
const INTERNAL_GENERATE_MAX_PROMPT_CHARS = 128 * 1024;
const INTERNAL_GENERATE_MAX_SYSTEM_CHARS = 16 * 1024;
const LOOPBACK_REMOTE_ADDRESSES: ReadonlySet<string> = new Set([
  "127.0.0.1",
  "::1",
  "::ffff:127.0.0.1",
]);
const FORBIDDEN_LOCAL_API_HEADERS = [
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "forwarded",
  "cf-connecting-ip",
  "origin",
  "sec-fetch-site",
] as const;
const HOST_DISK_PATH = "/api/workbench/host-disk";
const THREAD_LAUNCHES_PATH = "/api/workbench/thread-launches";
const PROMPT_HISTORY_PREDICT_PATH = "/api/workbench/prompt-history/predict";
const PROMPT_HISTORY_FEEDBACK_PATH = "/api/workbench/prompt-history/feedback";
const PROMPT_HISTORY_STATS_PATH = "/api/workbench/prompt-history/stats";
const VALID_PROMPT_FEEDBACK_EVENTS: ReadonlySet<PromptPredictFeedbackEvent> = new Set([
  "shown",
  "accepted_full",
  "accepted_chunk",
  "dismissed",
  "client_timeout",
]);
const SETTINGS_PATH = "/api/workbench/settings";
const MODEL_SERVICE_PREFIX = "/api/workbench/model-service/";
const JARVIS_PREFIX = "/api/workbench/jarvis/";
const DINGTALK_PREFIX = "/api/workbench/dingtalk/";
const MEMORY_PREFIX = "/api/workbench/memory/";
const HINDSIGHT_PREFIX = "/api/workbench/hindsight/";
const REPOS_PREFIX = "/api/workbench/repos/";
const WORKTREE_PREFIX = "/api/workbench/worktree/";
const FS_PICKER_PREFIX = "/api/workbench/fs-picker/";
const INSTRUCTION_FILES_PREFIX = "/api/workbench/instruction-files/";
const LIBRARY_PREFIX = "/api/workbench/library/";
const LIBRARY_EXT_PREFIX = "/api/workbench/library/ext/";
const ARCHIFY_PREFIX = "/api/workbench/archify/";
const SLACK_PREFIX = "/api/workbench/slack/";
const OPENCLI_PREFIX = "/api/workbench/opencli/";
const WEBPAGE_SCRAPE_PATH = "/api/workbench/webpage/scrape";
const MENTIONS_PREFIX = "/api/workbench/mentions/";
const TOOLS_PREFIX = "/api/workbench/tools/";
const SKILLS_PREFIX = "/api/workbench/skills/";
const SAFE_DETAIL_KEYS: ReadonlySet<string> = new Set([
  "conflict",
  "skillName",
  "targetPath",
  "sourceMatches",
  "canOverwrite",
  "agents",
  "httpStatus",
  "upstreamCode",
  "neededScope",
  "retryAfterSeconds",
  "backupPath",
  "backupRetained",
  "failedThreadIds",
  "deletedThreadIds",
  "dirtyCount",
  "dirtyFiles",
  "sharedThreadCount",
  "sharedThreadIds",
  "blockers",
  "conflictFiles",
  "currentBranch",
  "defaultBranch",
]);

function requireString(source: Readonly<Record<string, unknown>>, key: string): string {
  const value = readString(source, key);
  if (value === null) {
    throw new SidecarError("invalid_request", `"${key}" is required.`, 400);
  }
  return value;
}

function requireQueryString(url: URL, key: string): string {
  const value = url.searchParams.get(key) ?? "";
  if (value.trim() === "" || value.length > 512 || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new SidecarError("invalid_request", `"${key}" is required.`, 400);
  }
  return value;
}

function decodeKeyId(raw: string): string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    throw new SidecarError("invalid_request", "Invalid key id.", 400);
  }
  if (decoded.trim() === "" || decoded.length > 128 || /[\u0000-\u001f\u007f/\\]/u.test(decoded)) {
    throw new SidecarError("invalid_request", "Invalid key id.", 400);
  }
  return decoded;
}

function readTargetMode(source: Readonly<Record<string, unknown>>): TargetMode {
  return source.targetMode === "magpie" ? "magpie" : "agent";
}

function readResolution(source: Readonly<Record<string, unknown>>): InstallResolution {
  const value = source.resolution;
  if (value === "ask" || value === "reuse" || value === "overwrite") return value;
  throw new SidecarError("invalid_request", "resolution must be ask, reuse, or overwrite.", 400);
}

function normalizeOriginUrl(raw: string): URL | null {
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url;
  } catch {
    return null;
  }
}

function normalizeOrigin(raw: string): string | null {
  return normalizeOriginUrl(raw)?.origin ?? null;
}

interface CanonicalHost {
  readonly hostname: string;
  /** Hostname plus a non-default port: two equal keys are the same HTTP(S) host. */
  readonly key: string;
}

const DEFAULT_PORTS = new Set(["", "80", "443"]);

/**
 * One canonicalization for a URL and a raw Host header: `:80` and `:443` are
 * defaults on one of http/https, so neither may make one hostname look like two.
 */
function canonicalHost(url: URL): CanonicalHost {
  const port = DEFAULT_PORTS.has(url.port) ? "" : url.port;
  return {
    hostname: url.hostname.toLowerCase(),
    key: port === "" ? url.hostname.toLowerCase() : `${url.hostname.toLowerCase()}:${port}`,
  };
}

function requestHost(rawHost: string): CanonicalHost | null {
  const host = rawHost.trim();
  if (host.length === 0) return null;
  try {
    const url = new URL(`http://${host}`);
    if (
      url.username !== "" ||
      url.password !== "" ||
      url.pathname !== "/" ||
      url.search !== "" ||
      url.hash !== "" ||
      url.hostname === ""
    ) {
      return null;
    }
    return canonicalHost(url);
  } catch {
    return null;
  }
}

function trustedOriginsFor(request: IncomingMessage, config: SidecarConfig): ReadonlySet<string> {
  const origins = new Set<string>();
  const configuredUrl = normalizeOriginUrl(config.t3ServerOrigin);
  const configured = configuredUrl?.origin ?? null;
  const configuredHost = configuredUrl === null ? null : canonicalHost(configuredUrl);
  for (const extra of config.allowedOrigins) {
    const normalized = normalizeOrigin(extra);
    if (normalized !== null) origins.add(normalized);
  }
  // The dev web server proxies `/api/workbench` while keeping its own Host, and
  // a same-origin deployment shares the sidecar's Host. Both forms are trusted.
  const host = request.headers.host;
  const parsedHost = typeof host === "string" ? requestHost(host) : null;
  if (typeof host === "string" && isTrustworthyHost(parsedHost, configuredHost)) {
    // One request has one scheme. Accepting both lets a page on https://<host>
    // pass an Origin check meant for plain http (and the other way around).
    const origin = normalizeOrigin(
      `${requestScheme(request, config, host, configuredUrl)}://${host}`,
    );
    if (origin !== null) origins.add(origin);
  }
  // `T3_SERVER_ORIGIN` may name another host (for a reverse proxy or the dev
  // server). When it names this request's Host, the request itself decides the
  // scheme; adding the configured one would mint a second, wrong-scheme origin.
  if (configured !== null && !configuredOriginMatchesHost(configuredUrl, host)) {
    origins.add(configured);
  }
  return origins;
}

function configuredOriginMatchesHost(configuredUrl: URL | null, host: string | undefined): boolean {
  if (configuredUrl === null || host === undefined) return false;
  return requestHost(host)?.key === canonicalHost(configuredUrl).key;
}

function requestScheme(
  request: IncomingMessage,
  config: SidecarConfig,
  host: string,
  configuredUrl: URL | null,
): "http" | "https" {
  if ((request.socket as { readonly encrypted?: boolean }).encrypted === true) return "https";
  if (config.trustedProxyProto) {
    const forwarded = request.headers["x-forwarded-proto"];
    const first =
      typeof forwarded === "string" ? forwarded.split(",")[0]?.trim().toLowerCase() : "";
    if (first === "http" || first === "https") return first;
  }
  // A deployment that terminates TLS in front of the sidecar configures its
  // public origin as T3_SERVER_ORIGIN; the request Host matches it, so the
  // configured scheme is the only trustworthy one.
  if (configuredUrl !== null && configuredOriginMatchesHost(configuredUrl, host)) {
    return configuredUrl.protocol === "https:" ? "https" : "http";
  }
  return "http";
}

/**
 * A proxy or same-origin deployment keeps the browser's Host. Only loopback
 * names and the configured T3 host are trusted, so a DNS-rebound attacker
 * domain cannot mint itself an Origin exception.
 */
function isTrustworthyHost(
  host: CanonicalHost | null,
  configuredHost: CanonicalHost | null,
): boolean {
  if (host === null) return false;
  const loopback = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
  if (loopback.has(host.hostname)) return true;
  return configuredHost !== null && configuredHost.hostname === host.hostname;
}

/**
 * A `Sec-Fetch-Site: same-site` request from another port or subdomain is a
 * different origin and must be refused, so only a strict Origin match passes.
 */
function requireSameOrigin(request: IncomingMessage, config: SidecarConfig): string | null {
  const site = request.headers["sec-fetch-site"];
  if (typeof site === "string") {
    const value = site.toLowerCase();
    if (value !== "same-origin" && value !== "none") {
      throw new SidecarError("cross_site_refused", "Cross-site requests are not allowed.", 403);
    }
  }
  const header = request.headers.origin;
  const method = request.method ?? "GET";
  if (header === undefined) {
    // Browsers omit Origin on same-origin GETs, but never on a POST.
    if (method === "GET" || method === "HEAD") return null;
    throw new SidecarError(
      "origin_required",
      "This request must come from the workbench page.",
      403,
    );
  }
  if (typeof header !== "string") {
    throw new SidecarError("origin_refused", "This request has an unusable Origin.", 403);
  }
  const origin = normalizeOrigin(header);
  if (origin === null || !trustedOriginsFor(request, config).has(origin)) {
    throw new SidecarError("origin_refused", "This request comes from an untrusted origin.", 403);
  }
  return origin;
}

function resolveTrustedClipperOrigin(
  request: IncomingMessage,
  config: SidecarConfig,
  sessionOrigin: string | null,
  requestedOrigin: string | undefined,
): string {
  const trusted = trustedOriginsFor(request, config);
  if (requestedOrigin !== undefined) {
    const normalized = normalizeOrigin(requestedOrigin);
    if (normalized === null || !trusted.has(normalized)) {
      throw new SidecarError("origin_refused", "This request comes from an untrusted origin.", 403);
    }
    return normalized;
  }
  if (sessionOrigin !== null) {
    return sessionOrigin;
  }
  const configuredUrl = normalizeOriginUrl(config.t3ServerOrigin);
  if (config.trustedProxyProto) {
    const rawForwardedHost = request.headers["x-forwarded-host"];
    const firstForwardedHost =
      typeof rawForwardedHost === "string" ? rawForwardedHost.split(",")[0]?.trim() : "";
    if (firstForwardedHost && requestHost(firstForwardedHost) !== null) {
      const candidate = normalizeOrigin(
        `${requestScheme(request, config, firstForwardedHost, configuredUrl)}://${firstForwardedHost}`,
      );
      if (candidate !== null && trusted.has(candidate)) {
        return candidate;
      }
    }
  }
  const rawHost = request.headers.host;
  if (typeof rawHost === "string" && requestHost(rawHost) !== null) {
    const candidate = normalizeOrigin(
      `${requestScheme(request, config, rawHost, configuredUrl)}://${rawHost}`,
    );
    if (candidate !== null && trusted.has(candidate)) {
      return candidate;
    }
  }
  const configuredFallback = normalizeOrigin(config.t3ServerOrigin);
  if (configuredFallback !== null) {
    return configuredFallback;
  }
  throw new SidecarError("origin_refused", "Could not determine a trusted origin.", 403);
}

function forwardedRequestOptions(origin: string | null): SessionCheckOptions {
  if (origin === null) return { origin: null };
  const parsed = normalizeOriginUrl(origin);
  if (parsed === null) return { origin };
  return {
    origin,
    forwardedHost: parsed.host,
    forwardedProto: parsed.protocol === "https:" ? "https" : "http",
  };
}

function requireJsonContentType(request: IncomingMessage): void {
  const header = request.headers["content-type"];
  const value = typeof header === "string" ? header.split(";")[0]?.trim().toLowerCase() : "";
  if (value !== "application/json") {
    throw new SidecarError(
      "unsupported_media_type",
      "Write requests must be JSON with content-type: application/json.",
      415,
    );
  }
}

function requireLocalApiAccess(request: IncomingMessage, localApiToken: string | undefined): void {
  if (!localApiToken) {
    throw new SidecarError("service_unavailable", "Local API access is not configured.", 503);
  }
  const remoteAddress = request.socket?.remoteAddress?.toLowerCase();
  if (!remoteAddress || !LOOPBACK_REMOTE_ADDRESSES.has(remoteAddress)) {
    throw new SidecarError(
      "local_only_refused",
      "Internal endpoints are only accessible from loopback.",
      403,
    );
  }
  for (const header of FORBIDDEN_LOCAL_API_HEADERS) {
    if (request.headers[header] !== undefined) {
      throw new SidecarError(
        "local_only_refused",
        "Proxy and browser headers are not permitted on internal endpoints.",
        403,
      );
    }
  }
  if (!matchesBearerToken(request.headers.authorization, localApiToken)) {
    throw new SidecarError("unauthorized", "A valid local API bearer token is required.", 401);
  }
}

interface InternalGenerateRequest {
  readonly prompt: string;
  readonly systemInstruction?: string;
  readonly responseSchema?: Readonly<Record<string, unknown>>;
  readonly temperature?: number;
  readonly maxOutputTokens?: number;
  readonly thinkingLevel?: "minimal" | "low";
  readonly timeoutMs?: number;
}

function parseInternalGenerateBody(
  body: Readonly<Record<string, unknown>>,
): InternalGenerateRequest {
  if (typeof body.prompt !== "string" || body.prompt.trim().length === 0) {
    throw new SidecarError("invalid_request", '"prompt" must be a non-empty string.', 400);
  }
  if (body.prompt.length > INTERNAL_GENERATE_MAX_PROMPT_CHARS) {
    throw new SidecarError(
      "invalid_request",
      `"prompt" must be at most ${String(INTERNAL_GENERATE_MAX_PROMPT_CHARS)} characters.`,
      400,
    );
  }
  let systemInstruction: string | undefined;
  if (body.systemInstruction !== undefined) {
    if (
      typeof body.systemInstruction !== "string" ||
      body.systemInstruction.length > INTERNAL_GENERATE_MAX_SYSTEM_CHARS
    ) {
      throw new SidecarError(
        "invalid_request",
        `"systemInstruction" must be a string of at most ${String(INTERNAL_GENERATE_MAX_SYSTEM_CHARS)} characters.`,
        400,
      );
    }
    if (body.systemInstruction.length > 0) {
      systemInstruction = body.systemInstruction;
    }
  }
  let responseSchema: Readonly<Record<string, unknown>> | undefined;
  if (body.responseSchema !== undefined) {
    if (!isRecord(body.responseSchema)) {
      throw new SidecarError("invalid_request", '"responseSchema" must be a JSON object.', 400);
    }
    responseSchema = body.responseSchema;
  }
  let temperature: number | undefined;
  if (body.temperature !== undefined) {
    if (
      typeof body.temperature !== "number" ||
      !Number.isFinite(body.temperature) ||
      body.temperature < 0 ||
      body.temperature > 2
    ) {
      throw new SidecarError(
        "invalid_request",
        '"temperature" must be a finite number between 0 and 2.',
        400,
      );
    }
    temperature = body.temperature;
  }
  let maxOutputTokens: number | undefined;
  if (body.maxOutputTokens !== undefined) {
    if (
      typeof body.maxOutputTokens !== "number" ||
      !Number.isInteger(body.maxOutputTokens) ||
      body.maxOutputTokens < 1 ||
      body.maxOutputTokens > 16_384
    ) {
      throw new SidecarError(
        "invalid_request",
        '"maxOutputTokens" must be an integer between 1 and 16384.',
        400,
      );
    }
    maxOutputTokens = body.maxOutputTokens;
  }
  let thinkingLevel: "minimal" | "low" | undefined;
  if (body.thinkingLevel !== undefined) {
    if (body.thinkingLevel !== "minimal" && body.thinkingLevel !== "low") {
      throw new SidecarError("invalid_request", '"thinkingLevel" must be "minimal" or "low".', 400);
    }
    thinkingLevel = body.thinkingLevel;
  }
  let timeoutMs: number | undefined;
  if (body.timeoutMs !== undefined) {
    if (
      typeof body.timeoutMs !== "number" ||
      !Number.isInteger(body.timeoutMs) ||
      body.timeoutMs < 1_000 ||
      body.timeoutMs > 120_000
    ) {
      throw new SidecarError(
        "invalid_request",
        '"timeoutMs" must be an integer between 1000 and 120000.',
        400,
      );
    }
    timeoutMs = body.timeoutMs;
  }
  return {
    prompt: body.prompt,
    ...(systemInstruction !== undefined ? { systemInstruction } : {}),
    ...(responseSchema !== undefined ? { responseSchema } : {}),
    ...(temperature !== undefined ? { temperature } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  };
}

function parseOptionalSchemaJson(text: string): unknown {
  if (text.length === 0) return null;
  try {
    return JSON.parse(text);
  } catch {
    const fenced = /^```(?:json\b)?\s*([\s\S]*?)\s*```$/iu.exec(text.trim());
    const inner = fenced?.[1];
    if (!inner) return null;
    try {
      return JSON.parse(inner);
    } catch {
      return null;
    }
  }
}

function sanitizeDetails(
  details: Readonly<Record<string, unknown>> | undefined,
): Readonly<Record<string, unknown>> | undefined {
  if (details === undefined) return undefined;
  const safe: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(details)) {
    if (!SAFE_DETAIL_KEYS.has(key)) continue;
    if (typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) {
      safe[key] = value;
      continue;
    }
    if (typeof value === "string") {
      safe[key] = value.replace(/[\u0000-\u001f\u007f]/gu, " ").slice(0, 512);
      continue;
    }
    if (Array.isArray(value) && value.every((entry) => typeof entry === "string")) {
      safe[key] = value.slice(0, 64).map((entry) => (entry as string).slice(0, 128));
    }
  }
  return safe;
}

export function createServer(dependencies: ServerDependencies): http.Server {
  const { config, skills, installer, auth, localEnvironment, threadLaunchRelations, modelService } =
    dependencies;
  const now = dependencies.now ?? Date.now;
  const startedAt = dependencies.startedAt ?? now();
  const pid = dependencies.pid ?? process.pid;
  const hostDisk =
    dependencies.hostDisk ??
    new HostDiskService({
      t3StateDir: config.t3StateDir,
      homeDir: config.homeDir,
      now,
    });
  const instructionFiles =
    dependencies.instructionFiles ??
    new InstructionFilesService({
      homeDir: config.homeDir,
      workbenchDataDir: config.workbenchDataDir,
      ...(modelService ? { modelService } : {}),
      now,
    });
  const firecrawl =
    dependencies.firecrawl ??
    new FirecrawlService({
      homeDir: config.homeDir,
      now,
    });
  const archifyWorkspaceRoots =
    dependencies.archify?.workspaceRoots ??
    dependencies.library?.archifyWorkspaceRoots ??
    new ArchifyWorkspaceRootsResolver({
      projectWorkspaces: new ProjectWorkspacesReader(config.t3DatabasePath),
    });
  const archifyDeps: ArchifyRouteDeps = dependencies.archify
    ? {
        ...dependencies.archify,
        ...(dependencies.archify.libraryStorage
          ? {}
          : dependencies.library?.storage
            ? { libraryStorage: dependencies.library.storage }
            : {}),
      }
    : {
        workspaceRoots: archifyWorkspaceRoots,
        ...(dependencies.library?.storage ? { libraryStorage: dependencies.library.storage } : {}),
      };
  const libraryDeps: LibraryRouteDeps | undefined = dependencies.library
    ? {
        ...dependencies.library,
        archifyWorkspaceRoots:
          dependencies.library.archifyWorkspaceRoots ?? archifyDeps.workspaceRoots,
        clip:
          dependencies.library.clip ??
          new LibraryClipService({
            storage: dependencies.library.storage,
            runner: dependencies.library.runner,
            firecrawl,
            now,
          }),
        clipToken:
          dependencies.library.clipToken ??
          new LibraryClipTokenStore({
            secrets: new SecretStore(config.workbenchDataDir),
          }),
      }
    : undefined;
  const mentionController = new MentionExpandController();
  const projectFolderDelete =
    dependencies.projectFolderDelete ?? new ProjectFolderDeleteService({ homeDir: config.homeDir });
  const worktreeSafety =
    dependencies.worktreeSafety ??
    (dependencies.worktree
      ? new WorktreeSafetyService({ databasePath: config.t3DatabasePath })
      : undefined);
  const toolsDeps: ToolsRouteDeps =
    dependencies.tools ??
    (() => {
      const mcpSchemas = new McpSchemaService({
        homeDir: config.homeDir,
        t3StateDir: config.t3StateDir,
        workbenchDataDir: config.workbenchDataDir,
        now,
      });
      const search = new ToolSearchService({
        workbenchDataDir: config.workbenchDataDir,
        mcpSchemas,
        ...(modelService ? { modelService } : {}),
        now,
      });
      const skillDetails = new LocalSkillDetailService({
        homeDir: config.homeDir,
        t3StateDir: config.t3StateDir,
        workbenchDataDir: config.workbenchDataDir,
        ...(modelService ? { modelService } : {}),
        now,
      });
      const antigravitySkillsSync = new AntigravitySkillsSyncService({
        t3StateDir: config.t3StateDir,
        workbenchDataDir: config.workbenchDataDir,
        homeDir: config.homeDir,
        projectWorkspaces: new ProjectWorkspacesReader(config.t3DatabasePath),
      });
      return { mcpSchemas, search, skillDetails, antigravitySkillsSync };
    })();
  const skillTranslations = new Map<
    string,
    {
      readonly translated: string;
      readonly translatedFrontmatter?: Readonly<Record<string, string>>;
    }
  >();
  const MAX_TRANSLATION_CACHE = 64;
  const MAX_TRANSLATE_CHARS = 64 * 1024;

  const targetsFor = async (environmentId: string, instanceId: string) => {
    const localEnvironmentId = await localEnvironment.get();
    requireLocalEnvironment(environmentId, localEnvironmentId);
    if (dependencies.resolveTargets !== undefined) {
      return dependencies.resolveTargets(environmentId, instanceId);
    }
    return describeTargets({
      environmentId,
      instanceId,
      localEnvironmentId,
      stateDir: config.t3StateDir,
      homeDir: config.homeDir,
      magpieConfigDir: config.magpieConfigDir,
      magpieLibraryDir: config.magpieLibraryDir,
      allowMagpie: true,
    });
  };

  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const pathname = url.pathname;

    if (pathname === HEALTH_PATH) {
      if (request.method !== "GET") {
        throw new SidecarError("method_not_allowed", "Use GET for health.", 405);
      }
      let localEnvironmentId: string;
      try {
        localEnvironmentId = await localEnvironment.get();
      } catch (error) {
        const message =
          error instanceof SidecarError
            ? error.message
            : "The local T3 Code server is unreachable.";
        sendJson(response, 503, {
          ok: false,
          pid,
          uptimeMs: Math.max(0, now() - startedAt),
          localEnvironmentId: null,
          error: { code: "environment_unavailable", message },
        });
        return;
      }
      sendJson(response, 200, {
        ok: true,
        pid,
        uptimeMs: Math.max(0, now() - startedAt),
        localEnvironmentId,
      });
      return;
    }

    if (pathname === INTERNAL_MODEL_SERVICE_STATUS_PATH) {
      requireLocalApiAccess(request, dependencies.localApiToken);
      if (request.method !== "GET") {
        throw new SidecarError(
          "method_not_allowed",
          "Use GET for internal model service status.",
          405,
        );
      }
      if (!dependencies.modelService) {
        throw new SidecarError("service_unavailable", "Model service is not configured.", 503);
      }
      const st = await dependencies.modelService.status();
      sendJson(response, 200, {
        ok: true,
        provider: st.provider,
        modelName: st.modelName,
        timeoutMs: st.timeoutMs,
        configured: st.configured,
        keyCount: st.keys.length,
      });
      return;
    }

    if (pathname === INTERNAL_MODEL_SERVICE_GENERATE_PATH) {
      requireLocalApiAccess(request, dependencies.localApiToken);
      if (request.method !== "POST") {
        throw new SidecarError(
          "method_not_allowed",
          "Use POST for internal model service generate.",
          405,
        );
      }
      if (!dependencies.modelService) {
        throw new SidecarError("service_unavailable", "Model service is not configured.", 503);
      }
      const controller = new AbortController();
      const onClose = () => {
        if (!response.writableFinished) {
          controller.abort();
        }
      };
      if (response.destroyed || response.writableEnded) {
        controller.abort();
      } else {
        response.once("close", onClose);
      }
      try {
        requireJsonContentType(request);
        const body = await readJsonBody(request, INTERNAL_GENERATE_MAX_BODY_BYTES);
        const input = parseInternalGenerateBody(body);
        if (controller.signal.aborted) {
          return;
        }
        const st = await dependencies.modelService.status();
        if (controller.signal.aborted) {
          return;
        }
        const raw = await dependencies.modelService.generateContent({
          ...input,
          signal: controller.signal,
        });
        const text = extractGeminiText(raw) ?? "";
        const parsedJson =
          input.responseSchema !== undefined ? parseOptionalSchemaJson(text) : null;
        if (!response.writableEnded && !response.destroyed) {
          sendJson(response, 200, {
            ok: true,
            provider: st.provider,
            model: st.modelName,
            text,
            json: parsedJson,
          });
        }
      } finally {
        response.off("close", onClose);
      }
      return;
    }

    if (pathname.startsWith(LIBRARY_EXT_PREFIX)) {
      if (!libraryDeps) {
        throw new SidecarError("service_unavailable", "Library module is not configured.", 503);
      }
      await handleLibraryExternalRoute(
        pathname.slice(LIBRARY_EXT_PREFIX.length),
        request,
        response,
        libraryDeps,
        {
          requireJsonContentType,
        },
      );
      return;
    }

    const requireSessionScope = async (
      scope: "orchestration:read" | "orchestration:operate" | "source-control:write",
    ) => {
      const origin = requireSameOrigin(request, config);
      const cookie = readCookieHeader(request);
      if (cookie === null) throw unauthorized();
      const session = await auth.readSessionAccess(cookie, forwardedRequestOptions(origin));
      if (!session?.authenticated) throw unauthorized();
      if (session.permissions !== null && !session.permissions.has(scope)) {
        throw new SidecarError(
          "forbidden",
          `This session lacks the required ${scope} permission.`,
          403,
        );
      }
      return origin;
    };

    if (pathname === HOST_DISK_PATH) {
      if (request.method !== "GET") {
        throw new SidecarError("method_not_allowed", "Use GET for host disk.", 405);
      }
      await requireSessionScope("orchestration:read");
      const environmentId = requireQueryString(url, "environmentId");
      requireLocalEnvironment(environmentId, await localEnvironment.get());
      sendJson(response, 200, {
        ok: true,
        data: await hostDisk.getDisk(),
      });
      return;
    }

    if (pathname === THREAD_LAUNCHES_PATH) {
      if (request.method !== "GET") {
        throw new SidecarError("method_not_allowed", "Use GET for thread launches.", 405);
      }
      await requireSessionScope("orchestration:read");
      const environmentId = requireQueryString(url, "environmentId");
      const threadId = requireQueryString(url, "threadId");
      const rawThreadEnvironmentId = url.searchParams.get("threadEnvironmentId");
      let threadEnvironmentId: string | undefined;
      if (rawThreadEnvironmentId !== null) {
        const trimmed = rawThreadEnvironmentId.trim();
        if (
          trimmed === "" ||
          rawThreadEnvironmentId.length > 256 ||
          /[\u0000-\u001f\u007f]/u.test(rawThreadEnvironmentId)
        ) {
          throw new SidecarError("invalid_request", '"threadEnvironmentId" is invalid.', 400);
        }
        threadEnvironmentId = trimmed;
      }
      const localEnvironmentId = await localEnvironment.get();
      requireLocalEnvironment(environmentId, localEnvironmentId);
      sendJson(
        response,
        200,
        await threadLaunchRelations.listForThread({
          threadId,
          localEnvironmentId,
          ...(threadEnvironmentId !== undefined ? { threadEnvironmentId } : {}),
        }),
      );
      return;
    }

    if (pathname === PROMPT_HISTORY_PREDICT_PATH) {
      if (!dependencies.promptPredict) {
        throw new SidecarError(
          "service_unavailable",
          "Prompt prediction module is not configured.",
          503,
        );
      }
      if (request.method !== "POST") {
        throw new SidecarError("method_not_allowed", "Use POST for prompt prediction.", 405);
      }
      const controller = new AbortController();
      const onClose = () => {
        if (!response.writableFinished) {
          controller.abort();
        }
      };
      if (response.destroyed || response.writableEnded) {
        controller.abort();
      } else {
        response.once("close", onClose);
      }
      try {
        await requireSessionScope("orchestration:operate");
        requireJsonContentType(request);
        const body = await readJsonBody(request);
        const environmentId = requireString(body, "environmentId");
        requireLocalEnvironment(environmentId, await localEnvironment.get());
        const prefix = typeof body.prefix === "string" ? body.prefix : "";
        if (prefix.length > 4_000) {
          throw new SidecarError("invalid_request", '"prefix" is too long.', 400);
        }
        const suffix = typeof body.suffix === "string" ? body.suffix.slice(0, 500) : "";
        const threadId = readString(body, "threadId");
        const projectId = readString(body, "projectId");
        const freshSession = body.freshSession === true;
        const manual = body.manual === true;

        if (controller.signal.aborted) {
          return;
        }
        const data = await dependencies.promptPredict.predict({
          prefix,
          suffix,
          threadId,
          projectId,
          freshSession,
          manual,
          signal: controller.signal,
        });
        if (!response.writableEnded && !response.destroyed) {
          sendJson(response, 200, { ok: true, data });
        }
      } finally {
        response.off("close", onClose);
      }
      return;
    }

    if (pathname === PROMPT_HISTORY_FEEDBACK_PATH) {
      if (!dependencies.promptPredict) {
        throw new SidecarError(
          "service_unavailable",
          "Prompt prediction module is not configured.",
          503,
        );
      }
      if (request.method !== "POST") {
        throw new SidecarError("method_not_allowed", "Use POST for prompt feedback.", 405);
      }
      await requireSessionScope("orchestration:operate");
      requireJsonContentType(request);
      const body = await readJsonBody(request);
      const environmentId = requireString(body, "environmentId");
      requireLocalEnvironment(environmentId, await localEnvironment.get());
      const rawEvent = readString(body, "event");
      if (
        rawEvent === null ||
        !VALID_PROMPT_FEEDBACK_EVENTS.has(rawEvent as PromptPredictFeedbackEvent)
      ) {
        throw new SidecarError("invalid_request", '"event" is invalid.', 400);
      }
      const latencyMs =
        typeof body.latencyMs === "number" &&
        Number.isFinite(body.latencyMs) &&
        body.latencyMs >= 0 &&
        body.latencyMs <= 60_000
          ? body.latencyMs
          : undefined;
      dependencies.promptPredict.recordFeedback?.({
        event: rawEvent as PromptPredictFeedbackEvent,
        ...(latencyMs !== undefined ? { latencyMs } : {}),
      });
      sendJson(response, 200, { ok: true });
      return;
    }

    if (pathname === PROMPT_HISTORY_STATS_PATH) {
      if (!dependencies.promptPredict) {
        throw new SidecarError(
          "service_unavailable",
          "Prompt prediction module is not configured.",
          503,
        );
      }
      if (request.method !== "GET") {
        throw new SidecarError("method_not_allowed", "Use GET for prompt stats.", 405);
      }
      await requireSessionScope("orchestration:read");
      const environmentId = requireQueryString(url, "environmentId");
      requireLocalEnvironment(environmentId, await localEnvironment.get());
      sendJson(response, 200, {
        ok: true,
        data: dependencies.promptPredict.getStats?.() ?? null,
      });
      return;
    }

    if (pathname === SETTINGS_PATH) {
      if (!dependencies.settingsStore) {
        throw new SidecarError(
          "service_unavailable",
          "Workbench settings are not configured.",
          503,
        );
      }
      if (request.method === "GET") {
        await requireSessionScope("orchestration:read");
        const environmentId = requireQueryString(url, "environmentId");
        requireLocalEnvironment(environmentId, await localEnvironment.get());
        sendJson(response, 200, { settings: await dependencies.settingsStore.read() });
        return;
      }
      if (request.method === "PUT") {
        await requireSessionScope("orchestration:operate");
        requireJsonContentType(request);
        const body = await readJsonBody(request);
        const environmentId = requireString(body, "environmentId");
        requireLocalEnvironment(environmentId, await localEnvironment.get());
        if (!isRecord(body.settings)) {
          throw new SidecarError("invalid_request", '"settings" must be a JSON object.', 400);
        }
        sendJson(response, 200, {
          settings: await dependencies.settingsStore.update(body.settings),
        });
        return;
      }
      throw new SidecarError("method_not_allowed", "Use GET or PUT for workbench settings.", 405);
    }

    if (pathname.startsWith(MODEL_SERVICE_PREFIX)) {
      if (!dependencies.modelService) {
        throw new SidecarError("service_unavailable", "Model service is not configured.", 503);
      }
      const action = pathname.slice(MODEL_SERVICE_PREFIX.length);
      switch (action) {
        case "status": {
          if (request.method !== "GET") {
            throw new SidecarError("method_not_allowed", "Use GET for model service status.", 405);
          }
          await requireSessionScope("orchestration:read");
          const environmentId = requireQueryString(url, "environmentId");
          requireLocalEnvironment(environmentId, await localEnvironment.get());
          sendJson(response, 200, await dependencies.modelService.status());
          return;
        }
        case "config": {
          if (request.method !== "PUT") {
            throw new SidecarError("method_not_allowed", "Use PUT for model service config.", 405);
          }
          await requireSessionScope("orchestration:operate");
          requireJsonContentType(request);
          const body = await readJsonBody(request);
          const environmentId = requireString(body, "environmentId");
          requireLocalEnvironment(environmentId, await localEnvironment.get());
          const patch: ModelServiceConfigPatch = {
            ...(body.provider !== undefined
              ? { provider: normalizeModelProvider(body.provider) }
              : {}),
            ...(typeof body.geminiModel === "string" ? { geminiModel: body.geminiModel } : {}),
            ...(typeof body.openaiBaseUrl === "string"
              ? { openaiBaseUrl: body.openaiBaseUrl }
              : {}),
            ...(typeof body.openaiModel === "string" ? { openaiModel: body.openaiModel } : {}),
          };
          if (body.geminiModel !== undefined && typeof body.geminiModel !== "string") {
            throw new SidecarError("invalid_setting", "geminiModel must be a string.", 400);
          }
          if (body.openaiBaseUrl !== undefined && typeof body.openaiBaseUrl !== "string") {
            throw new SidecarError("invalid_setting", "openaiBaseUrl must be a string.", 400);
          }
          if (body.openaiModel !== undefined && typeof body.openaiModel !== "string") {
            throw new SidecarError("invalid_setting", "openaiModel must be a string.", 400);
          }
          sendJson(response, 200, await dependencies.modelService.updateConfig(patch));
          return;
        }
        case "key": {
          if (request.method === "POST") {
            await requireSessionScope("orchestration:operate");
            requireJsonContentType(request);
            const body = await readJsonBody(request);
            const environmentId = requireString(body, "environmentId");
            requireLocalEnvironment(environmentId, await localEnvironment.get());
            const provider = normalizeModelProvider(body.provider);
            sendJson(response, 200, await dependencies.modelService.setKey(body.key, provider));
            return;
          }
          if (request.method === "DELETE") {
            await requireSessionScope("orchestration:operate");
            const environmentId = requireQueryString(url, "environmentId");
            requireLocalEnvironment(environmentId, await localEnvironment.get());
            const provider = normalizeModelProvider(url.searchParams.get("provider"));
            sendJson(response, 200, await dependencies.modelService.clearKey(provider));
            return;
          }
          throw new SidecarError(
            "method_not_allowed",
            "Use POST or DELETE for model service key.",
            405,
          );
        }
        case "keys": {
          if (request.method !== "POST") {
            throw new SidecarError("method_not_allowed", "Use POST for model service keys.", 405);
          }
          await requireSessionScope("orchestration:operate");
          requireJsonContentType(request);
          const body = await readJsonBody(request);
          const environmentId = requireString(body, "environmentId");
          requireLocalEnvironment(environmentId, await localEnvironment.get());
          const provider = normalizeModelProvider(body.provider);
          sendJson(
            response,
            200,
            await dependencies.modelService.addKey(body.key, body.label, provider),
          );
          return;
        }
        case "test/start": {
          if (request.method !== "POST") {
            throw new SidecarError(
              "method_not_allowed",
              "Use POST for model service test/start.",
              405,
            );
          }
          await requireSessionScope("orchestration:operate");
          requireJsonContentType(request);
          const body = await readJsonBody(request);
          const environmentId = requireString(body, "environmentId");
          requireLocalEnvironment(environmentId, await localEnvironment.get());
          sendJson(response, 200, dependencies.modelService.testStart());
          return;
        }
        case "test/status": {
          if (request.method !== "GET") {
            throw new SidecarError(
              "method_not_allowed",
              "Use GET for model service test/status.",
              405,
            );
          }
          await requireSessionScope("orchestration:read");
          const environmentId = requireQueryString(url, "environmentId");
          requireLocalEnvironment(environmentId, await localEnvironment.get());
          sendJson(response, 200, dependencies.modelService.testStatus());
          return;
        }
        default: {
          const keyMatch = /^keys\/([^/]+)(?:\/(promote|test))?$/u.exec(action);
          if (keyMatch) {
            const keyId = decodeKeyId(keyMatch[1]!);
            const subAction = keyMatch[2];
            if (!subAction) {
              if (request.method !== "DELETE") {
                throw new SidecarError(
                  "method_not_allowed",
                  "Use DELETE to remove a model service key.",
                  405,
                );
              }
              await requireSessionScope("orchestration:operate");
              const environmentId = requireQueryString(url, "environmentId");
              requireLocalEnvironment(environmentId, await localEnvironment.get());
              const provider = normalizeModelProvider(url.searchParams.get("provider"));
              sendJson(response, 200, await dependencies.modelService.deleteKey(keyId, provider));
              return;
            }
            if (request.method !== "POST") {
              throw new SidecarError(
                "method_not_allowed",
                `Use POST for model service key ${subAction}.`,
                405,
              );
            }
            await requireSessionScope("orchestration:operate");
            requireJsonContentType(request);
            const body = await readJsonBody(request);
            const environmentId = requireString(body, "environmentId");
            requireLocalEnvironment(environmentId, await localEnvironment.get());
            const provider = normalizeModelProvider(body.provider);
            if (subAction === "promote") {
              sendJson(response, 200, await dependencies.modelService.promoteKey(keyId, provider));
              return;
            }
            sendJson(response, 200, await dependencies.modelService.testKey(keyId, provider));
            return;
          }
          throw new SidecarError("not_found", "Unknown model service route.", 404);
        }
      }
    }

    if (pathname.startsWith(JARVIS_PREFIX)) {
      if (!dependencies.jarvis) {
        throw new SidecarError("service_unavailable", "Jarvis module is not configured.", 503);
      }
      await handleJarvisRoute(
        pathname.slice(JARVIS_PREFIX.length),
        request,
        response,
        url,
        dependencies.jarvis,
        {
          requireSessionScope,
          requireLocalEnv: async (environmentId) => {
            requireLocalEnvironment(environmentId, await localEnvironment.get());
          },
          requireJsonContentType,
        },
      );
      return;
    }

    if (pathname.startsWith(DINGTALK_PREFIX)) {
      if (!dependencies.dingtalk) {
        throw new SidecarError("service_unavailable", "DingTalk module is not configured.", 503);
      }
      await handleDingTalkRoute(
        pathname.slice(DINGTALK_PREFIX.length),
        request,
        response,
        url,
        dependencies.dingtalk,
        {
          requireSessionScope,
          requireLocalEnv: async (environmentId) => {
            requireLocalEnvironment(environmentId, await localEnvironment.get());
          },
          requireJsonContentType,
        },
      );
      return;
    }

    if (pathname.startsWith(MEMORY_PREFIX)) {
      if (!dependencies.memory) {
        throw new SidecarError("service_unavailable", "Memory module is not configured.", 503);
      }
      await handleMemoryRoute(
        pathname.slice(MEMORY_PREFIX.length),
        request,
        response,
        url,
        dependencies.memory,
        {
          requireSessionScope,
          requireLocalEnv: async (environmentId) => {
            requireLocalEnvironment(environmentId, await localEnvironment.get());
          },
          requireJsonContentType,
        },
      );
      return;
    }

    if (pathname.startsWith(HINDSIGHT_PREFIX)) {
      if (!dependencies.projectMemory) {
        throw new SidecarError(
          "service_unavailable",
          "Hindsight project memory module is not configured.",
          503,
        );
      }
      await handleProjectMemoryRoute(
        pathname.slice(HINDSIGHT_PREFIX.length),
        request,
        response,
        url,
        dependencies.projectMemory,
        {
          requireSessionScope,
          requireLocalEnv: async (environmentId) => {
            requireLocalEnvironment(environmentId, await localEnvironment.get());
          },
          requireJsonContentType,
        },
      );
      return;
    }

    if (pathname.startsWith(REPOS_PREFIX)) {
      await handleReposRoute(
        pathname.slice(REPOS_PREFIX.length),
        request,
        response,
        url,
        dependencies.repos,
        {
          requireSessionScope,
          requireLocalEnv: async (environmentId) => {
            requireLocalEnvironment(environmentId, await localEnvironment.get());
          },
          requireJsonContentType,
        },
        projectFolderDelete,
      );
      return;
    }

    if (pathname.startsWith(WORKTREE_PREFIX)) {
      if (!dependencies.worktree && !dependencies.worktreeAddBranch && !worktreeSafety) {
        throw new SidecarError("service_unavailable", "Worktree module is not configured.", 503);
      }
      await handleWorktreeRoute(
        pathname.slice(WORKTREE_PREFIX.length),
        request,
        response,
        {
          ...(dependencies.worktree ? { removal: dependencies.worktree } : {}),
          ...(dependencies.worktreeAddBranch ? { addBranch: dependencies.worktreeAddBranch } : {}),
          ...(worktreeSafety ? { safety: worktreeSafety } : {}),
        },
        {
          requireSessionScope,
          requireLocalEnv: async (environmentId) => {
            requireLocalEnvironment(environmentId, await localEnvironment.get());
          },
          requireJsonContentType,
        },
      );
      return;
    }

    if (pathname.startsWith(FS_PICKER_PREFIX)) {
      if (!dependencies.fsPicker) {
        throw new SidecarError("service_unavailable", "FS picker module is not configured.", 503);
      }
      await handleFsPickerRoute(
        pathname.slice(FS_PICKER_PREFIX.length),
        request,
        response,
        url,
        dependencies.fsPicker,
        {
          requireSessionScope,
          requireLocalEnv: async (environmentId) => {
            requireLocalEnvironment(environmentId, await localEnvironment.get());
          },
          requireJsonContentType,
        },
      );
      return;
    }

    if (pathname.startsWith(INSTRUCTION_FILES_PREFIX)) {
      await handleInstructionFilesRoute(
        pathname.slice(INSTRUCTION_FILES_PREFIX.length),
        request,
        response,
        url,
        instructionFiles,
        {
          requireSessionScope,
          requireLocalEnv: async (environmentId) => {
            requireLocalEnvironment(environmentId, await localEnvironment.get());
          },
          requireJsonContentType,
        },
      );
      return;
    }

    if (pathname.startsWith(LIBRARY_PREFIX)) {
      if (!dependencies.library) {
        throw new SidecarError("service_unavailable", "Library module is not configured.", 503);
      }
      await handleLibraryRoute(
        pathname.slice(LIBRARY_PREFIX.length),
        request,
        response,
        url,
        libraryDeps ?? dependencies.library,
        {
          requireSessionScope,
          requireLocalEnv: async (environmentId) => {
            requireLocalEnvironment(environmentId, await localEnvironment.get());
          },
          requireJsonContentType,
          resolveTrustedOrigin: ({ sessionOrigin, requestedOrigin }) =>
            resolveTrustedClipperOrigin(request, config, sessionOrigin, requestedOrigin),
        },
      );
      return;
    }

    if (pathname.startsWith(ARCHIFY_PREFIX)) {
      await handleArchifyRoute(
        pathname.slice(ARCHIFY_PREFIX.length),
        request,
        response,
        archifyDeps,
        {
          requireSessionScope,
          requireLocalEnv: async (environmentId) => {
            requireLocalEnvironment(environmentId, await localEnvironment.get());
          },
          requireJsonContentType,
        },
      );
      return;
    }

    if (pathname.startsWith(OPENCLI_PREFIX)) {
      if (!dependencies.opencli) {
        throw new SidecarError("service_unavailable", "OpenCLI module is not configured.", 503);
      }
      await handleOpenCliRoute(
        pathname.slice(OPENCLI_PREFIX.length),
        request,
        response,
        url,
        dependencies.opencli,
        {
          requireSessionScope,
          requireLocalEnv: async (environmentId) => {
            requireLocalEnvironment(environmentId, await localEnvironment.get());
          },
        },
      );
      return;
    }

    if (pathname.startsWith(SLACK_PREFIX)) {
      if (!dependencies.slack) {
        throw new SidecarError("service_unavailable", "Slack module is not configured.", 503);
      }
      await handleSlackRoute(
        pathname.slice(SLACK_PREFIX.length),
        request,
        response,
        url,
        dependencies.slack,
        {
          requireSessionScope,
          requireLocalEnv: async (environmentId) => {
            requireLocalEnvironment(environmentId, await localEnvironment.get());
          },
          requireJsonContentType,
        },
      );
      return;
    }

    if (pathname.startsWith(TOOLS_PREFIX)) {
      await handleToolsRoute(
        pathname.slice(TOOLS_PREFIX.length),
        request,
        response,
        url,
        toolsDeps,
        {
          requireSessionScope,
          requireLocalEnv: async (environmentId) => {
            requireLocalEnvironment(environmentId, await localEnvironment.get());
          },
          requireJsonContentType,
        },
      );
      return;
    }

    if (pathname === WEBPAGE_SCRAPE_PATH) {
      if (request.method !== "POST") {
        throw new SidecarError("method_not_allowed", "Use POST for webpage scrape.", 405);
      }
      const controller = new AbortController();
      const onClose = () => {
        if (!response.writableFinished) {
          controller.abort();
        }
      };
      if (response.destroyed || response.writableEnded) {
        controller.abort();
      } else {
        response.once("close", onClose);
      }
      try {
        await requireSessionScope("orchestration:read");
        requireJsonContentType(request);
        const body = await readJsonBody(request);
        const environmentId = requireString(body, "environmentId");
        requireLocalEnvironment(environmentId, await localEnvironment.get());
        const targetUrl = requireString(body, "url");
        if (body.refresh !== undefined && typeof body.refresh !== "boolean") {
          throw new SidecarError("invalid_request", '"refresh" must be a boolean.', 400);
        }
        const refresh = body.refresh === true;
        let timeoutMs: number | undefined;
        if (body.timeoutMs !== undefined) {
          if (typeof body.timeoutMs !== "number" || !Number.isFinite(body.timeoutMs)) {
            throw new SidecarError("invalid_request", '"timeoutMs" must be a finite number.', 400);
          }
          timeoutMs = body.timeoutMs;
        }
        if (controller.signal.aborted) return;
        const webpage = await firecrawl.scrape(targetUrl, {
          refresh,
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          signal: controller.signal,
        });
        if (!response.writableEnded && !response.destroyed) {
          sendJson(response, 200, { webpage });
        }
      } finally {
        response.off("close", onClose);
      }
      return;
    }

    if (pathname.startsWith(MENTIONS_PREFIX)) {
      await handleMentionRoute(
        pathname.slice(MENTIONS_PREFIX.length),
        request,
        response,
        {
          ...(dependencies.dingtalk ? { dingtalk: dependencies.dingtalk.mentions } : {}),
          ...(dependencies.jarvis ? { jarvis: dependencies.jarvis.mentions } : {}),
          ...(dependencies.memory ? { memory: dependencies.memory } : {}),
          ...(dependencies.library ? { library: dependencies.library.mentions } : {}),
          ...(dependencies.slack ? { slack: dependencies.slack.mentions } : {}),
          firecrawl,
        },
        mentionController,
        {
          requireSessionScope,
          requireLocalEnv: async (environmentId) => {
            requireLocalEnvironment(environmentId, await localEnvironment.get());
          },
          requireJsonContentType,
        },
      );
      return;
    }

    if (!pathname.startsWith(SKILLS_PREFIX)) {
      throw new SidecarError("not_found", "Unknown workbench sidecar route.", 404);
    }

    // Every skill route — including the read-only search — is only for the
    // workbench page itself.
    const origin = requireSameOrigin(request, config);
    if (request.method === "POST") requireJsonContentType(request);
    const authenticated = await auth.isAuthenticated(
      readCookieHeader(request),
      forwardedRequestOptions(origin),
    );
    if (!authenticated) throw unauthorized();

    const action = pathname.slice(SKILLS_PREFIX.length);
    switch (action) {
      case "targets": {
        if (request.method !== "POST") {
          throw new SidecarError("method_not_allowed", "Use POST for targets.", 405);
        }
        const body = await readJsonBody(request);
        const environmentId = requireString(body, "environmentId");
        const instanceId = requireString(body, "instanceId");
        const target = await targetsFor(environmentId, instanceId);
        sendJson(response, 200, target);
        return;
      }
      case "search": {
        if (request.method !== "GET") {
          throw new SidecarError("method_not_allowed", "Use GET for search.", 405);
        }
        const query = url.searchParams.get("q") ?? "";
        const rawLimit = url.searchParams.get("limit");
        const limit = rawLimit === null ? 20 : Number(rawLimit);
        if (rawLimit !== null && (!Number.isFinite(limit) || limit <= 0)) {
          throw new SidecarError("invalid_request", "limit must be a positive number.", 400);
        }
        sendJson(response, 200, await skills.search(query, limit));
        return;
      }
      case "preview": {
        if (request.method !== "POST") {
          throw new SidecarError("method_not_allowed", "Use POST for preview.", 405);
        }
        const body = await readJsonBody(request);
        sendJson(
          response,
          200,
          await skills.preview({
            source: requireString(body, "source"),
            skillId: requireString(body, "skillId"),
          }),
        );
        return;
      }
      case "file": {
        if (request.method !== "POST") {
          throw new SidecarError("method_not_allowed", "Use POST for file.", 405);
        }
        const body = await readJsonBody(request);
        sendJson(
          response,
          200,
          await skills.readSkillFile({
            source: requireString(body, "source"),
            commitSha: requireCommitSha(body.commitSha),
            skillPath: typeof body.skillPath === "string" ? body.skillPath : "",
            filePath: requireString(body, "filePath"),
          }),
        );
        return;
      }
      case "translate": {
        if (request.method !== "POST") {
          throw new SidecarError("method_not_allowed", "Use POST for translate.", 405);
        }
        const body = await readJsonBody(request);
        const environmentId = requireString(body, "environmentId");
        const localEnvironmentId = await localEnvironment.get();
        requireLocalEnvironment(environmentId, localEnvironmentId);
        if (!modelService) {
          throw new SidecarError(
            "unavailable",
            "Gemini translation service is not configured.",
            503,
          );
        }
        const source = requireString(body, "source");
        const commitSha = requireCommitSha(body.commitSha);
        const skillPath = typeof body.skillPath === "string" ? body.skillPath : "";
        const filePath = requireString(body, "filePath");
        const rawContent = typeof body.content === "string" ? body.content.trim() : "";
        const rawFrontmatter = sanitizeFrontmatterEntries(body.frontmatter);
        const rawDescription = readString(body, "description") ?? "";
        const effectiveFrontmatter =
          rawFrontmatter.length > 0
            ? rawFrontmatter
            : rawDescription
              ? [{ key: "description", value: rawDescription }]
              : [];
        const translatableFm = selectTranslatableFrontmatter(effectiveFrontmatter);
        if (
          (rawContent.length === 0 && translatableFm.length === 0) ||
          rawContent.length > MAX_TRANSLATE_CHARS
        ) {
          throw new SidecarError(
            "invalid_request",
            "content must be between 1 and 65536 characters.",
            400,
          );
        }
        const cacheKey = `${source}@${commitSha}:${skillPath}/${filePath}`;
        const cached = skillTranslations.get(cacheKey);
        const cachedHasRequiredFrontmatter =
          translatableFm.length === 0 ||
          (cached?.translatedFrontmatter !== undefined &&
            translatableFm.every((entry) => entry.key in cached.translatedFrontmatter!));
        if (cached !== undefined && cachedHasRequiredFrontmatter) {
          skillTranslations.delete(cacheKey);
          skillTranslations.set(cacheKey, cached);
          sendJson(response, 200, {
            translated: cached.translated,
            ...(cached.translatedFrontmatter && Object.keys(cached.translatedFrontmatter).length > 0
              ? { translatedFrontmatter: cached.translatedFrontmatter }
              : {}),
            cached: true,
          });
          return;
        }
        const needsBody =
          rawContent.length > 0 && cached === undefined && !isPredominantlyChinese(rawContent);
        const [translated, translatedFrontmatter] = await Promise.all([
          cached !== undefined
            ? Promise.resolve(cached.translated)
            : needsBody
              ? modelService
                  .generateContent({
                    systemInstruction:
                      "你是一位专业的技术文档翻译助手。请将用户提供的 Markdown / SKILL.md 文档完整翻译为自然流畅的简体中文。严格保留所有 Markdown 结构（标题、列表、表格、链接、引用）、代码块（围栏代码块内的代码不要翻译）、行内代码、CLI 命令、文件路径、环境变量和 YAML 键名。只输出翻译后的 Markdown 内容，不要添加额外说明或外层代码围栏。",
                    prompt: rawContent,
                    temperature: 0.1,
                    maxOutputTokens: 8192,
                    timeoutMs: 45_000,
                  })
                  .then((rawResponse) => {
                    const text = extractGeminiText(rawResponse);
                    if (!text) {
                      throw new SidecarError(
                        "provider_failed",
                        "Gemini returned an empty translation.",
                        502,
                      );
                    }
                    return text;
                  })
              : Promise.resolve(rawContent),
          translatableFm.length > 0
            ? translateFrontmatterEntries(modelService, translatableFm).catch((error) => {
                if (!needsBody && cached === undefined && rawContent.length === 0) throw error;
                return cached?.translatedFrontmatter ?? {};
              })
            : Promise.resolve(cached?.translatedFrontmatter ?? {}),
        ]);
        const mergedFrontmatter = {
          ...cached?.translatedFrontmatter,
          ...translatedFrontmatter,
        };
        skillTranslations.set(cacheKey, {
          translated,
          ...(Object.keys(mergedFrontmatter).length > 0
            ? { translatedFrontmatter: mergedFrontmatter }
            : {}),
        });
        if (skillTranslations.size > MAX_TRANSLATION_CACHE) {
          const oldest = skillTranslations.keys().next().value;
          if (oldest !== undefined) skillTranslations.delete(oldest);
        }
        sendJson(response, 200, {
          translated,
          ...(Object.keys(mergedFrontmatter).length > 0
            ? { translatedFrontmatter: mergedFrontmatter }
            : {}),
          cached: false,
        });
        return;
      }
      case "check-conflict": {
        if (request.method !== "POST") {
          throw new SidecarError("method_not_allowed", "Use POST for check-conflict.", 405);
        }
        const body = await readJsonBody(request);
        const environmentId = requireString(body, "environmentId");
        const instanceId = requireString(body, "instanceId");
        const localEnvironmentId = await localEnvironment.get();
        requireLocalEnvironment(environmentId, localEnvironmentId);
        sendJson(
          response,
          200,
          await installer.checkConflict({
            environmentId,
            instanceId,
            targetMode: readTargetMode(body),
            source: requireString(body, "source"),
            skillId: requireString(body, "skillId"),
            commitSha: readString(body, "commitSha") ?? undefined,
          }),
        );
        return;
      }
      case "install": {
        if (request.method !== "POST") {
          throw new SidecarError("method_not_allowed", "Use POST for install.", 405);
        }
        const body = await readJsonBody(request);
        const environmentId = requireString(body, "environmentId");
        const instanceId = requireString(body, "instanceId");
        const localEnvironmentId = await localEnvironment.get();
        requireLocalEnvironment(environmentId, localEnvironmentId);
        const commitSha = requireCommitSha(body.commitSha);
        let manualOnly = false;
        if (body.manualOnly !== undefined) {
          if (typeof body.manualOnly !== "boolean") {
            throw new SidecarError("invalid_request", '"manualOnly" must be a boolean.', 400);
          }
          manualOnly = body.manualOnly;
        }
        sendJson(
          response,
          200,
          await installer.install({
            environmentId,
            instanceId,
            targetMode: readTargetMode(body),
            source: requireString(body, "source"),
            skillId: requireString(body, "skillId"),
            commitSha,
            resolution: readResolution(body),
            manualOnly,
          }),
        );
        return;
      }
      default:
        throw new SidecarError("not_found", "Unknown workbench sidecar route.", 404);
    }
  };

  const server = http.createServer((request, response) => {
    response.setHeader("x-content-type-options", "nosniff");
    response.setHeader("referrer-policy", "no-referrer");
    handle(request, response).catch((error: unknown) => {
      if (response.headersSent) {
        response.end();
        return;
      }
      if (error instanceof SidecarError) {
        const details = sanitizeDetails(error.details);
        sendJson(response, error.status, {
          error: {
            code: error.code,
            message: error.message,
            ...(details === undefined ? {} : { details }),
          },
        });
        return;
      }
      sendJson(response, 500, {
        error: {
          code: "internal_error",
          message: "The workbench sidecar hit an unexpected error.",
        },
      });
    });
  });

  server.headersTimeout = 15_000;
  server.requestTimeout = 150_000;
  return server;
}

export function readHealthBody(value: unknown): {
  readonly ok: boolean;
  readonly pid: number;
  readonly uptimeMs: number;
  readonly localEnvironmentId: string | null;
} | null {
  if (!isRecord(value)) return null;
  const localEnvironmentId =
    typeof value.localEnvironmentId === "string" ? value.localEnvironmentId : null;
  if (typeof value.pid !== "number" || typeof value.uptimeMs !== "number") return null;
  return {
    ok: value.ok === true,
    pid: value.pid,
    uptimeMs: value.uptimeMs,
    localEnvironmentId,
  };
}
