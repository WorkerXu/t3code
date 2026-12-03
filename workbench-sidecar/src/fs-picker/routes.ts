import type { IncomingMessage, ServerResponse } from "node:http";

import { SidecarError } from "../errors.ts";
import { readJsonBody, readString, sendJson } from "../util.ts";
import type { FsPickerService } from "./service.ts";
import type { FsPickerSearchMode, FsPickerSortField, FsPickerSortOrder } from "./types.ts";

export interface FsPickerRouteHelpers {
  readonly requireSessionScope: (
    scope: "orchestration:read" | "orchestration:operate",
  ) => Promise<string | null>;
  readonly requireLocalEnv: (environmentId: string) => Promise<void>;
  readonly requireJsonContentType: (request: IncomingMessage) => void;
}

function requireEnvironmentQuery(url: URL): string {
  const environmentId = url.searchParams.get("environmentId")?.trim();
  if (!environmentId || /[\u0000-\u001f\u007f]/u.test(environmentId)) {
    throw new SidecarError("invalid_request", '"environmentId" is required.', 400);
  }
  return environmentId;
}

function parseSortField(raw: string | null): FsPickerSortField {
  if (raw === "mtime" || raw === "size") return raw;
  return "name";
}

function parseSortOrder(raw: string | null): FsPickerSortOrder {
  return raw === "desc" ? "desc" : "asc";
}

function parseSearchMode(raw: unknown): FsPickerSearchMode {
  if (raw === "directory" || raw === "file" || raw === "both") return raw;
  return "both";
}

export async function handleFsPickerRoute(
  action: string,
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  service: FsPickerService,
  helpers: FsPickerRouteHelpers,
): Promise<void> {
  if (action === "roots") {
    if (request.method !== "GET") {
      throw new SidecarError("method_not_allowed", "Use GET for roots.", 405);
    }
    await helpers.requireSessionScope("orchestration:read");
    const environmentId = requireEnvironmentQuery(url);
    await helpers.requireLocalEnv(environmentId);
    const projectCwd = url.searchParams.get("projectCwd") ?? undefined;
    const result = await service.roots(projectCwd);
    sendJson(response, 200, result);
    return;
  }

  if (action === "list") {
    if (request.method !== "GET") {
      throw new SidecarError("method_not_allowed", "Use GET for list.", 405);
    }
    await helpers.requireSessionScope("orchestration:read");
    const environmentId = requireEnvironmentQuery(url);
    await helpers.requireLocalEnv(environmentId);
    const dir = url.searchParams.get("dir") ?? undefined;
    const rawHidden = url.searchParams.get("showHidden");
    const showHidden = rawHidden === "1" || rawHidden === "true";
    const sort = parseSortField(url.searchParams.get("sort"));
    const order = parseSortOrder(url.searchParams.get("order"));
    const result = await service.list({
      ...(dir !== undefined ? { dir } : {}),
      showHidden,
      sort,
      order,
    });
    sendJson(response, 200, result);
    return;
  }

  if (action === "preview") {
    if (request.method !== "GET") {
      throw new SidecarError("method_not_allowed", "Use GET for preview.", 405);
    }
    await helpers.requireSessionScope("orchestration:read");
    const environmentId = requireEnvironmentQuery(url);
    await helpers.requireLocalEnv(environmentId);
    const targetPath = url.searchParams.get("path");
    if (!targetPath) {
      throw new SidecarError("invalid_request", '"path" is required.', 400);
    }
    const result = await service.preview(targetPath);
    sendJson(response, 200, result);
    return;
  }

  if (action === "search") {
    if (request.method !== "POST") {
      throw new SidecarError("method_not_allowed", "Use POST for search.", 405);
    }
    await helpers.requireSessionScope("orchestration:read");
    helpers.requireJsonContentType(request);
    const body = await readJsonBody(request);
    const environmentId = readString(body, "environmentId");
    if (!environmentId) {
      throw new SidecarError("invalid_request", '"environmentId" is required.', 400);
    }
    await helpers.requireLocalEnv(environmentId);
    const rootDir = readString(body, "rootDir");
    if (!rootDir) {
      throw new SidecarError("invalid_request", '"rootDir" is required.', 400);
    }
    const query = typeof body.query === "string" ? body.query : "";
    const mode = parseSearchMode(body.mode);
    const semantic = body.semantic === true;
    const includeHidden = body.includeHidden === true;
    const limit = typeof body.limit === "number" ? body.limit : undefined;

    const controller = new AbortController();
    const onClose = () => {
      if (!response.writableEnded) controller.abort();
    };
    response.once("close", onClose);
    try {
      const result = await service.search({
        rootDir,
        query,
        mode,
        semantic,
        includeHidden,
        ...(limit !== undefined ? { limit } : {}),
        signal: controller.signal,
      });
      if (!controller.signal.aborted && !response.writableEnded) {
        sendJson(response, 200, result);
      }
    } catch (error) {
      if (controller.signal.aborted && (response.destroyed || response.writableEnded)) {
        return;
      }
      throw error;
    } finally {
      response.off("close", onClose);
    }
    return;
  }

  if (action === "mkdir") {
    if (request.method !== "POST") {
      throw new SidecarError("method_not_allowed", "Use POST for mkdir.", 405);
    }
    await helpers.requireSessionScope("orchestration:operate");
    helpers.requireJsonContentType(request);
    const body = await readJsonBody(request);
    const environmentId = readString(body, "environmentId");
    if (!environmentId) {
      throw new SidecarError("invalid_request", '"environmentId" is required.', 400);
    }
    await helpers.requireLocalEnv(environmentId);
    const parentDir = readString(body, "parentDir");
    const name = typeof body.name === "string" ? body.name : "";
    if (!parentDir) {
      throw new SidecarError("invalid_request", '"parentDir" is required.', 400);
    }
    const result = await service.mkdir({ parentDir, name });
    sendJson(response, 200, result);
    return;
  }

  if (action === "rmdir") {
    if (request.method !== "POST") {
      throw new SidecarError("method_not_allowed", "Use POST for rmdir.", 405);
    }
    await helpers.requireSessionScope("orchestration:operate");
    helpers.requireJsonContentType(request);
    const body = await readJsonBody(request);
    const environmentId = readString(body, "environmentId");
    if (!environmentId) {
      throw new SidecarError("invalid_request", '"environmentId" is required.', 400);
    }
    await helpers.requireLocalEnv(environmentId);
    if (body.confirm !== true) {
      throw new SidecarError("confirmation_required", "删除文件夹需要明确确认", 400);
    }
    const targetPath = readString(body, "path");
    if (!targetPath) {
      throw new SidecarError("invalid_request", '"path" is required.', 400);
    }
    const projectCwd = readString(body, "projectCwd") ?? undefined;
    const result = await service.deleteDirectory({
      path: targetPath,
      ...(projectCwd ? { projectCwd } : {}),
    });
    sendJson(response, 200, result);
    return;
  }

  throw new SidecarError("not_found", "Unknown fs-picker route.", 404);
}
