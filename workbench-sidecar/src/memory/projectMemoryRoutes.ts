import type { IncomingMessage, ServerResponse } from "node:http";

import { SidecarError } from "../errors.ts";
import { readJsonBody, readString, sendJson } from "../util.ts";
import { parseSeedRangeInput, type ProjectMemoryService } from "./projectMemory.ts";

export interface ProjectMemoryRouteHelpers {
  readonly requireSessionScope: (
    scope: "orchestration:read" | "orchestration:operate",
  ) => Promise<string | null>;
  readonly requireLocalEnv: (environmentId: string) => Promise<void>;
  readonly requireJsonContentType: (request: IncomingMessage) => void;
}

function readOptionalStringArray(body: Record<string, unknown>, key: string): string[] | undefined {
  const value = body[key];
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) {
    throw new SidecarError("invalid_request", `"${key}" must be an array of strings.`, 400);
  }
  return value
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function watchDisconnect(response: ServerResponse): {
  readonly signal: AbortSignal;
  readonly cleanup: () => void;
} {
  const controller = new AbortController();
  const onClose = () => {
    if (!response.writableEnded) {
      controller.abort();
    }
  };
  response.on("close", onClose);
  return {
    signal: controller.signal,
    cleanup: () => response.off("close", onClose),
  };
}

export async function handleProjectMemoryRoute(
  action: string,
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  projectMemory: ProjectMemoryService,
  helpers: ProjectMemoryRouteHelpers,
): Promise<void> {
  if (action === "project") {
    if (request.method !== "GET") {
      throw new SidecarError("method_not_allowed", "Use GET for hindsight project status.", 405);
    }
    await helpers.requireSessionScope("orchestration:read");
    const environmentId = url.searchParams.get("environmentId")?.trim();
    if (!environmentId) {
      throw new SidecarError("invalid_request", '"environmentId" is required.', 400);
    }
    await helpers.requireLocalEnv(environmentId);
    const workspaceRoot = url.searchParams.get("workspaceRoot")?.trim();
    if (!workspaceRoot) {
      throw new SidecarError("invalid_request", '"workspaceRoot" is required.', 400);
    }
    const repoPaths = url.searchParams
      .getAll("repoPath")
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
    const disconnect = watchDisconnect(response);
    try {
      const status = await projectMemory.getProjectStatus({
        workspaceRoot,
        repoPaths,
        signal: disconnect.signal,
      });
      sendJson(response, 200, status);
      return;
    } finally {
      disconnect.cleanup();
    }
  }

  if (request.method !== "POST") {
    throw new SidecarError("method_not_allowed", `Use POST for hindsight ${action}.`, 405);
  }
  await helpers.requireSessionScope("orchestration:operate");
  helpers.requireJsonContentType(request);
  const body = await readJsonBody(request);
  const environmentId = readString(body, "environmentId");
  if (!environmentId) {
    throw new SidecarError("invalid_request", '"environmentId" is required.', 400);
  }
  await helpers.requireLocalEnv(environmentId);
  const workspaceRoot = readString(body, "workspaceRoot");
  if (!workspaceRoot) {
    throw new SidecarError("invalid_request", '"workspaceRoot" is required.', 400);
  }

  const disconnect = watchDisconnect(response);
  try {
    switch (action) {
      case "project/bind": {
        const bankId = readString(body, "bankId");
        const ensureMode = body.ensureMode === true;
        const repoPaths = readOptionalStringArray(body, "repoPaths");
        const result = await projectMemory.bindProject(
          {
            workspaceRoot,
            ...(bankId !== null ? { bankId } : {}),
            ensureMode,
            ...(repoPaths !== undefined ? { repoPaths } : {}),
          },
          disconnect.signal,
        );
        sendJson(response, 200, result);
        return;
      }
      case "project/unbind": {
        const repoPaths = readOptionalStringArray(body, "repoPaths");
        const result = await projectMemory.unbindProject(
          {
            workspaceRoot,
            ...(repoPaths !== undefined ? { repoPaths } : {}),
          },
          disconnect.signal,
        );
        sendJson(response, 200, result);
        return;
      }
      case "project/seed": {
        const repoPaths = readOptionalStringArray(body, "repoPaths");
        const extraRepoPaths = readOptionalStringArray(body, "extraRepoPaths");
        const bankId = readString(body, "bankId");
        const force = body.force === true;
        const range = parseSeedRangeInput({
          maxCommits: body.maxCommits,
          sinceDays: body.sinceDays,
          sinceDate: body.sinceDate,
          allCommits: body.allCommits,
        });
        const result = await projectMemory.triggerSeed(
          {
            workspaceRoot,
            ...(repoPaths !== undefined ? { repoPaths } : {}),
            ...(extraRepoPaths !== undefined ? { extraRepoPaths } : {}),
            ...(bankId !== null ? { bankId } : {}),
            force,
            ...(range !== null ? range : undefined),
          },
          disconnect.signal,
        );
        sendJson(response, 200, result);
        return;
      }
      default:
        throw new SidecarError("not_found", "Unknown hindsight route.", 404);
    }
  } finally {
    disconnect.cleanup();
  }
}
