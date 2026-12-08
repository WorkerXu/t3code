import type { IncomingMessage, ServerResponse } from "node:http";

import { SidecarError } from "../errors.ts";
import { readJsonBody, readString, sendJson } from "../util.ts";
import type { ProjectFolderDeleteService } from "./folderDelete.ts";
import type { RepositoryService } from "./service.ts";

export interface ReposRouteHelpers {
  readonly requireSessionScope: (
    scope: "orchestration:read" | "orchestration:operate",
  ) => Promise<string | null>;
  readonly requireLocalEnv: (environmentId: string) => Promise<void>;
  readonly requireJsonContentType: (request: IncomingMessage) => void;
}

function requireEnvironmentQuery(url: URL): string {
  const environmentId = url.searchParams.get("environmentId")?.trim();
  if (!environmentId) {
    throw new SidecarError("invalid_request", '"environmentId" is required.', 400);
  }
  return environmentId;
}

function sanitizeGitHubCreateErrorDetails(
  details: Readonly<Record<string, unknown>> | undefined,
): Readonly<Record<string, string>> | undefined {
  if (!details) return undefined;
  const safe: Record<string, string> = {};
  for (const key of ["fullName", "webUrl", "cloneUrl"] as const) {
    const value = details[key];
    if (typeof value === "string" && value.length > 0) {
      safe[key] = value.replace(/[\u0000-\u001f\u007f]/gu, " ").slice(0, 512);
    }
  }
  return Object.keys(safe).length > 0 ? safe : undefined;
}

export async function handleReposRoute(
  action: string,
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  service: RepositoryService | undefined,
  helpers: ReposRouteHelpers,
  folderDelete?: ProjectFolderDeleteService,
): Promise<void> {
  if (action === "folder-delete/preflight") {
    if (request.method !== "POST") {
      throw new SidecarError("method_not_allowed", "Use POST for folder delete preflight.", 405);
    }
    if (!folderDelete) {
      throw new SidecarError(
        "service_unavailable",
        "Project folder delete service is not configured.",
        503,
      );
    }
    await helpers.requireSessionScope("orchestration:operate");
    helpers.requireJsonContentType(request);
    const body = await readJsonBody(request);
    const environmentId = readString(body, "environmentId");
    const workspaceRoot = readString(body, "workspaceRoot");
    const folderPath = readString(body, "folderPath");
    if (!environmentId || !workspaceRoot || !folderPath) {
      throw new SidecarError(
        "invalid_request",
        '"environmentId", "workspaceRoot", and "folderPath" are required.',
        400,
      );
    }
    await helpers.requireLocalEnv(environmentId);
    const result = await folderDelete.preflight({ workspaceRoot, folderPath });
    sendJson(response, 200, result);
    return;
  }

  if (action === "folder-delete") {
    if (request.method !== "POST") {
      throw new SidecarError("method_not_allowed", "Use POST for folder delete.", 405);
    }
    if (!folderDelete) {
      throw new SidecarError(
        "service_unavailable",
        "Project folder delete service is not configured.",
        503,
      );
    }
    await helpers.requireSessionScope("orchestration:operate");
    helpers.requireJsonContentType(request);
    const body = await readJsonBody(request);
    const environmentId = readString(body, "environmentId");
    const workspaceRoot = readString(body, "workspaceRoot");
    const folderPath = readString(body, "folderPath");
    const confirmName = readString(body, "confirmName");
    if (!environmentId || !workspaceRoot || !folderPath || !confirmName) {
      throw new SidecarError(
        "invalid_request",
        '"environmentId", "workspaceRoot", "folderPath", and "confirmName" are required.',
        400,
      );
    }
    const force = body.force === true;
    await helpers.requireLocalEnv(environmentId);
    const result = await folderDelete.deleteFolder({
      workspaceRoot,
      folderPath,
      confirmName,
      force,
    });
    sendJson(response, 200, result);
    return;
  }

  if (!service) {
    throw new SidecarError("service_unavailable", "Repositories module is not configured.", 503);
  }

  if (action === "search") {
    if (request.method !== "GET") {
      throw new SidecarError("method_not_allowed", "Use GET for repository search.", 405);
    }
    await helpers.requireSessionScope("orchestration:read");
    const environmentId = requireEnvironmentQuery(url);
    await helpers.requireLocalEnv(environmentId);
    const query = url.searchParams.get("q") ?? "";
    const rawSource = url.searchParams.get("source")?.trim() ?? "all";
    const source = rawSource === "github" || rawSource === "gitlab" ? rawSource : "all";
    const refresh = url.searchParams.get("refresh") === "1";
    const includeRemote = url.searchParams.get("remote") === "1";
    const rawLimit = Number(url.searchParams.get("limit") ?? "500");
    const limit = Number.isInteger(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 1000) : 500;
    const result = await service.search({ query, source, refresh, includeRemote, limit });
    sendJson(response, 200, result);
    return;
  }

  if (action === "github/create") {
    if (request.method !== "POST") {
      throw new SidecarError("method_not_allowed", "Use POST for GitHub repository creation.", 405);
    }
    await helpers.requireSessionScope("orchestration:operate");
    helpers.requireJsonContentType(request);
    const body = await readJsonBody(request);
    const environmentId = readString(body, "environmentId");
    if (!environmentId) {
      throw new SidecarError("invalid_request", '"environmentId" is required.', 400);
    }
    await helpers.requireLocalEnv(environmentId);

    if (typeof body.name !== "string") {
      throw new SidecarError("invalid_request", "请输入仓库名称。", 400);
    }
    const rawVisibility = body.visibility;
    if (rawVisibility !== "private" && rawVisibility !== "public") {
      throw new SidecarError("invalid_request", '仓库可见性仅支持 "private" 或 "public"。', 400);
    }
    if (body.description !== undefined && typeof body.description !== "string") {
      throw new SidecarError("invalid_request", "仓库简介必须是字符串。", 400);
    }
    if (body.addReadme !== undefined && typeof body.addReadme !== "boolean") {
      throw new SidecarError("invalid_request", '"addReadme" 必须是布尔值。', 400);
    }
    if (typeof body.destinationPath !== "string" || body.destinationPath.trim().length === 0) {
      throw new SidecarError("invalid_request", "请指定本地目标路径。", 400);
    }

    try {
      const created = await service.createGitHubRepository({
        name: body.name,
        visibility: rawVisibility,
        ...(body.description !== undefined ? { description: body.description } : {}),
        ...(body.addReadme !== undefined ? { addReadme: body.addReadme } : {}),
        destinationPath: body.destinationPath,
      });
      sendJson(response, 200, created);
    } catch (error) {
      if (error instanceof SidecarError && error.code === "github_created_clone_failed") {
        const details = sanitizeGitHubCreateErrorDetails(error.details);
        sendJson(response, error.status, {
          error: {
            code: error.code,
            message: error.message,
            ...(details ? { details } : {}),
          },
        });
        return;
      }
      throw error;
    }
    return;
  }

  if (action === "gitlab/status") {
    if (request.method !== "GET") {
      throw new SidecarError("method_not_allowed", "Use GET for GitLab status.", 405);
    }
    await helpers.requireSessionScope("orchestration:read");
    const environmentId = requireEnvironmentQuery(url);
    await helpers.requireLocalEnv(environmentId);
    const status = await service.getGitLabStatus();
    sendJson(response, 200, status);
    return;
  }

  if (action === "gitlab/config") {
    if (request.method !== "PUT") {
      throw new SidecarError("method_not_allowed", "Use PUT for GitLab config.", 405);
    }
    await helpers.requireSessionScope("orchestration:operate");
    helpers.requireJsonContentType(request);
    const body = await readJsonBody(request);
    const environmentId = readString(body, "environmentId");
    if (!environmentId) {
      throw new SidecarError("invalid_request", '"environmentId" is required.', 400);
    }
    await helpers.requireLocalEnv(environmentId);
    const baseUrl = body.baseUrl !== undefined ? (readString(body, "baseUrl") ?? "") : undefined;
    const sshHost = body.sshHost !== undefined ? (readString(body, "sshHost") ?? "") : undefined;
    const status = await service.saveGitLabConfig({
      ...(baseUrl !== undefined ? { baseUrl } : {}),
      ...(sshHost !== undefined ? { sshHost } : {}),
    });
    sendJson(response, 200, status);
    return;
  }

  if (action === "gitlab/token") {
    if (request.method === "POST") {
      await helpers.requireSessionScope("orchestration:operate");
      helpers.requireJsonContentType(request);
      const body = await readJsonBody(request);
      const environmentId = readString(body, "environmentId");
      if (!environmentId) {
        throw new SidecarError("invalid_request", '"environmentId" is required.', 400);
      }
      await helpers.requireLocalEnv(environmentId);
      const token = readString(body, "token");
      if (!token) {
        throw new SidecarError("invalid_secret", "请输入 GitLab 只读 Token。", 400);
      }
      const saved = await service.saveGitLabToken(token);
      sendJson(response, 200, saved);
      return;
    }
    if (request.method === "DELETE") {
      await helpers.requireSessionScope("orchestration:operate");
      const environmentId = requireEnvironmentQuery(url);
      await helpers.requireLocalEnv(environmentId);
      const cleared = await service.clearGitLabToken();
      sendJson(response, 200, { token: cleared });
      return;
    }
    throw new SidecarError("method_not_allowed", "Use POST or DELETE for GitLab token.", 405);
  }

  if (action === "gitlab/token/ssh-mint") {
    if (request.method !== "POST") {
      throw new SidecarError("method_not_allowed", "Use POST for GitLab SSH token mint.", 405);
    }
    await helpers.requireSessionScope("orchestration:operate");
    helpers.requireJsonContentType(request);
    const body = await readJsonBody(request);
    const environmentId = readString(body, "environmentId");
    if (!environmentId) {
      throw new SidecarError("invalid_request", '"environmentId" is required.', 400);
    }
    await helpers.requireLocalEnv(environmentId);
    const minted = await service.mintGitLabTokenViaSsh();
    sendJson(response, 200, minted);
    return;
  }

  if (action === "gitlab/test") {
    if (request.method !== "POST") {
      throw new SidecarError("method_not_allowed", "Use POST for GitLab connection test.", 405);
    }
    await helpers.requireSessionScope("orchestration:operate");
    helpers.requireJsonContentType(request);
    const body = await readJsonBody(request);
    const environmentId = readString(body, "environmentId");
    if (!environmentId) {
      throw new SidecarError("invalid_request", '"environmentId" is required.', 400);
    }
    await helpers.requireLocalEnv(environmentId);
    const tested = await service.testGitLabConnection();
    sendJson(response, 200, tested);
    return;
  }

  if (action === "clone") {
    if (request.method !== "POST") {
      throw new SidecarError("method_not_allowed", "Use POST for repository clone.", 405);
    }
    await helpers.requireSessionScope("orchestration:operate");
    helpers.requireJsonContentType(request);
    const body = await readJsonBody(request);
    const environmentId = readString(body, "environmentId");
    if (!environmentId) {
      throw new SidecarError("invalid_request", '"environmentId" is required.', 400);
    }
    await helpers.requireLocalEnv(environmentId);
    const source = readString(body, "source") ?? "";
    const sshUrl = readString(body, "sshUrl") ?? readString(body, "remoteUrl") ?? "";
    const destinationPath = readString(body, "destinationPath") ?? "";
    if (!sshUrl || !destinationPath) {
      throw new SidecarError(
        "invalid_request",
        '"sshUrl" and "destinationPath" are required.',
        400,
      );
    }
    const cloned = await service.clone({ source, sshUrl, destinationPath });
    sendJson(response, 200, cloned);
    return;
  }

  if (action === "clone/start") {
    if (request.method !== "POST") {
      throw new SidecarError("method_not_allowed", "Use POST to start repository clone.", 405);
    }
    await helpers.requireSessionScope("orchestration:operate");
    helpers.requireJsonContentType(request);
    const body = await readJsonBody(request);
    const environmentId = readString(body, "environmentId");
    if (!environmentId) {
      throw new SidecarError("invalid_request", '"environmentId" is required.', 400);
    }
    await helpers.requireLocalEnv(environmentId);
    const source = readString(body, "source") ?? "";
    const sshUrl = readString(body, "sshUrl") ?? readString(body, "remoteUrl") ?? "";
    const destinationPath = readString(body, "destinationPath") ?? "";
    if (!sshUrl || !destinationPath) {
      throw new SidecarError(
        "invalid_request",
        '"sshUrl" and "destinationPath" are required.',
        400,
      );
    }
    const started = await service.startCloneJob({ source, sshUrl, destinationPath });
    sendJson(response, 202, started);
    return;
  }

  if (action === "clone/status") {
    if (request.method !== "GET") {
      throw new SidecarError("method_not_allowed", "Use GET for repository clone status.", 405);
    }
    await helpers.requireSessionScope("orchestration:read");
    const environmentId = requireEnvironmentQuery(url);
    await helpers.requireLocalEnv(environmentId);
    const jobId = url.searchParams.get("jobId")?.trim();
    if (!jobId) {
      throw new SidecarError("invalid_request", '"jobId" is required.', 400);
    }
    const status = service.getCloneJob(jobId);
    sendJson(response, 200, status);
    return;
  }

  if (action === "clone/cancel") {
    if (request.method !== "POST") {
      throw new SidecarError("method_not_allowed", "Use POST to cancel repository clone.", 405);
    }
    await helpers.requireSessionScope("orchestration:operate");
    helpers.requireJsonContentType(request);
    const body = await readJsonBody(request);
    const environmentId = readString(body, "environmentId");
    if (!environmentId) {
      throw new SidecarError("invalid_request", '"environmentId" is required.', 400);
    }
    await helpers.requireLocalEnv(environmentId);
    const jobId = readString(body, "jobId");
    if (!jobId) {
      throw new SidecarError("invalid_request", '"jobId" is required.', 400);
    }
    const cancelled = await service.cancelCloneJob(jobId);
    sendJson(response, 200, cancelled);
    return;
  }

  throw new SidecarError("not_found", "Unknown repository route.", 404);
}
