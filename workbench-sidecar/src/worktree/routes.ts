import type { IncomingMessage, ServerResponse } from "node:http";

import { SidecarError } from "../errors.ts";
import { readJsonBody, readString, sendJson } from "../util.ts";
import type { WorktreeAddBranchService } from "./addBranch.ts";
import type { WorktreeSafetyService } from "./safetyService.ts";
import type { WorktreeRemovalService } from "./service.ts";

export interface WorktreeRouteServices {
  readonly removal?: WorktreeRemovalService;
  readonly addBranch?: WorktreeAddBranchService;
  readonly safety?: WorktreeSafetyService;
}

export interface WorktreeRouteHelpers {
  readonly requireSessionScope: (
    scope: "orchestration:read" | "orchestration:operate" | "source-control:write",
  ) => Promise<string | null>;
  readonly requireLocalEnv: (environmentId: string) => Promise<void>;
  readonly requireJsonContentType: (request: IncomingMessage) => void;
}

function requireField(body: Readonly<Record<string, unknown>>, key: string): string {
  const value = readString(body, key);
  if (value === null) {
    throw new SidecarError("invalid_request", `"${key}" is required.`, 400);
  }
  return value;
}

function requireRawStringField(body: Readonly<Record<string, unknown>>, key: string): string {
  const value = body[key];
  if (typeof value !== "string") {
    throw new SidecarError("invalid_request", `"${key}" is required.`, 400);
  }
  return value;
}

function readOptionalBoolean(
  body: Readonly<Record<string, unknown>>,
  key: string,
): boolean | undefined {
  const value = body[key];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw new SidecarError("invalid_request", `"${key}" must be a boolean.`, 400);
  }
  return value;
}

export async function handleWorktreeRoute(
  action: string,
  request: IncomingMessage,
  response: ServerResponse,
  services: WorktreeRouteServices,
  helpers: WorktreeRouteHelpers,
): Promise<void> {
  if (action === "remove-repository/preflight") {
    if (request.method !== "POST") {
      throw new SidecarError(
        "method_not_allowed",
        "Use POST for worktree remove-repository preflight.",
        405,
      );
    }
    if (!services.removal) {
      throw new SidecarError(
        "service_unavailable",
        "Worktree removal service is not configured.",
        503,
      );
    }
    await helpers.requireSessionScope("source-control:write");
    helpers.requireJsonContentType(request);
    const body = await readJsonBody(request);
    const environmentId = requireField(body, "environmentId");
    await helpers.requireLocalEnv(environmentId);
    const fetchRemote = readOptionalBoolean(body, "fetchRemote");
    const result = await services.removal.preflight({
      threadId: requireField(body, "threadId"),
      worktreePath: requireField(body, "worktreePath"),
      repositoryPath: requireField(body, "repositoryPath"),
      ...(fetchRemote === undefined ? {} : { fetchRemote }),
    });
    sendJson(response, 200, result);
    return;
  }

  if (action === "remove-repository") {
    if (request.method !== "POST") {
      throw new SidecarError("method_not_allowed", "Use POST for worktree remove-repository.", 405);
    }
    if (!services.removal) {
      throw new SidecarError(
        "service_unavailable",
        "Worktree removal service is not configured.",
        503,
      );
    }
    await helpers.requireSessionScope("source-control:write");
    helpers.requireJsonContentType(request);
    const body = await readJsonBody(request);
    const environmentId = requireField(body, "environmentId");
    await helpers.requireLocalEnv(environmentId);
    const force = readOptionalBoolean(body, "force");
    const allowShared = readOptionalBoolean(body, "allowShared");
    const result = await services.removal.removeRepository({
      threadId: requireField(body, "threadId"),
      worktreePath: requireField(body, "worktreePath"),
      repositoryPath: requireField(body, "repositoryPath"),
      ...(force === undefined ? {} : { force }),
      ...(allowShared === undefined ? {} : { allowShared }),
    });
    sendJson(response, 200, result);
    return;
  }

  if (action === "inspect-add-branch") {
    if (request.method !== "POST") {
      throw new SidecarError(
        "method_not_allowed",
        "Use POST for worktree inspect-add-branch.",
        405,
      );
    }
    if (!services.addBranch) {
      throw new SidecarError(
        "service_unavailable",
        "Worktree add-branch service is not configured.",
        503,
      );
    }
    await helpers.requireSessionScope("source-control:write");
    helpers.requireJsonContentType(request);
    const body = await readJsonBody(request);
    const environmentId = requireField(body, "environmentId");
    await helpers.requireLocalEnv(environmentId);
    const result = await services.addBranch.inspectAddBranch({
      threadId: requireField(body, "threadId"),
      worktreePath: requireField(body, "worktreePath"),
      repositoryPath: requireField(body, "repositoryPath"),
    });
    sendJson(response, 200, result);
    return;
  }

  if (action === "prepare-add-branch") {
    if (request.method !== "POST") {
      throw new SidecarError(
        "method_not_allowed",
        "Use POST for worktree prepare-add-branch.",
        405,
      );
    }
    if (!services.addBranch) {
      throw new SidecarError(
        "service_unavailable",
        "Worktree add-branch service is not configured.",
        503,
      );
    }
    await helpers.requireSessionScope("source-control:write");
    helpers.requireJsonContentType(request);
    const body = await readJsonBody(request);
    const environmentId = requireField(body, "environmentId");
    await helpers.requireLocalEnv(environmentId);
    const isRemote = readOptionalBoolean(body, "isRemote");
    const result = await services.addBranch.prepareAddBranch({
      threadId: requireField(body, "threadId"),
      worktreePath: requireField(body, "worktreePath"),
      repositoryPath: requireField(body, "repositoryPath"),
      baseRef: requireRawStringField(body, "baseRef"),
      ...(isRemote === undefined ? {} : { isRemote }),
    });
    sendJson(response, 200, result);
    return;
  }

  if (action === "cleanup-add-branch") {
    if (request.method !== "POST") {
      throw new SidecarError(
        "method_not_allowed",
        "Use POST for worktree cleanup-add-branch.",
        405,
      );
    }
    if (!services.addBranch) {
      throw new SidecarError(
        "service_unavailable",
        "Worktree add-branch service is not configured.",
        503,
      );
    }
    await helpers.requireSessionScope("source-control:write");
    helpers.requireJsonContentType(request);
    const body = await readJsonBody(request);
    const environmentId = requireField(body, "environmentId");
    await helpers.requireLocalEnv(environmentId);
    const result = await services.addBranch.cleanupAddBranch({
      repositoryPath: requireField(body, "repositoryPath"),
      threadBranch: requireField(body, "threadBranch"),
      commitSha: requireField(body, "commitSha"),
    });
    sendJson(response, 200, result);
    return;
  }

  if (action === "inspect-thread") {
    if (request.method !== "POST") {
      throw new SidecarError("method_not_allowed", "Use POST for worktree inspect-thread.", 405);
    }
    if (!services.safety) {
      throw new SidecarError(
        "service_unavailable",
        "Worktree safety service is not configured.",
        503,
      );
    }
    await helpers.requireSessionScope("orchestration:operate");
    helpers.requireJsonContentType(request);
    const body = await readJsonBody(request);
    const environmentId = requireField(body, "environmentId");
    await helpers.requireLocalEnv(environmentId);
    const fetchRemote = readOptionalBoolean(body, "fetchRemote");
    const result = await services.safety.inspectThread({
      threadId: requireField(body, "threadId"),
      worktreePath: requireField(body, "worktreePath"),
      ...(fetchRemote === undefined ? {} : { fetchRemote }),
    });
    sendJson(response, 200, result);
    return;
  }

  if (action === "merge-to-default") {
    if (request.method !== "POST") {
      throw new SidecarError("method_not_allowed", "Use POST for worktree merge-to-default.", 405);
    }
    if (!services.safety) {
      throw new SidecarError(
        "service_unavailable",
        "Worktree safety service is not configured.",
        503,
      );
    }
    await helpers.requireSessionScope("source-control:write");
    helpers.requireJsonContentType(request);
    const body = await readJsonBody(request);
    const environmentId = requireField(body, "environmentId");
    await helpers.requireLocalEnv(environmentId);
    const push = readOptionalBoolean(body, "push");
    const result = await services.safety.mergeToDefault({
      threadId: requireField(body, "threadId"),
      worktreePath: requireField(body, "worktreePath"),
      repositoryPath: requireField(body, "repositoryPath"),
      ...(push === undefined ? {} : { push }),
    });
    sendJson(response, 200, result);
    return;
  }

  throw new SidecarError("not_found", "Unknown worktree route.", 404);
}
