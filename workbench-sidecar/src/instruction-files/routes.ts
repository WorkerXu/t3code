import type { IncomingMessage, ServerResponse } from "node:http";

import { SidecarError } from "../errors.ts";
import { readJsonBody, readString, sendJson } from "../util.ts";
import { parseInstructionFileName, type InstructionFilesService } from "./service.ts";
import type { InstructionFilesScope } from "./types.ts";

export interface InstructionFilesRouteHelpers {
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

function requireEnvironmentBody(body: Readonly<Record<string, unknown>>): string {
  const environmentId = readString(body, "environmentId");
  if (!environmentId) {
    throw new SidecarError("invalid_request", '"environmentId" is required.', 400);
  }
  return environmentId;
}

function parseScope(raw: unknown): InstructionFilesScope {
  if (raw === "directory" || raw === "global") {
    return raw;
  }
  throw new SidecarError("invalid_request", '"scope" must be "directory" or "global".', 400);
}

function parseOptionalExpectedMtimeMs(raw: unknown): number | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) {
    return raw;
  }
  throw new SidecarError(
    "invalid_request",
    '"expectedMtimeMs" must be a finite number or null.',
    400,
  );
}

function watchDisconnect(response: ServerResponse): {
  readonly signal: AbortSignal;
  readonly cleanup: () => void;
} {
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
  return {
    signal: controller.signal,
    cleanup: () => response.off("close", onClose),
  };
}

export async function handleInstructionFilesRoute(
  action: string,
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  service: InstructionFilesService,
  helpers: InstructionFilesRouteHelpers,
): Promise<void> {
  if (action === "inspect") {
    if (request.method !== "GET") {
      throw new SidecarError("method_not_allowed", "Use GET for inspect.", 405);
    }
    await helpers.requireSessionScope("orchestration:read");
    const environmentId = requireEnvironmentQuery(url);
    await helpers.requireLocalEnv(environmentId);
    const scope = parseScope(url.searchParams.get("scope"));
    const dir = url.searchParams.get("dir") ?? undefined;
    const result = await service.inspect({
      scope,
      ...(dir !== undefined ? { dir } : {}),
    });
    sendJson(response, 200, result);
    return;
  }

  if (action === "scan") {
    if (request.method !== "GET") {
      throw new SidecarError("method_not_allowed", "Use GET for scan.", 405);
    }
    await helpers.requireSessionScope("orchestration:read");
    const environmentId = requireEnvironmentQuery(url);
    await helpers.requireLocalEnv(environmentId);
    const dir = url.searchParams.get("dir");
    if (!dir) {
      throw new SidecarError("invalid_request", '"dir" is required.', 400);
    }
    const result = await service.scanDirectory(dir);
    sendJson(response, 200, result);
    return;
  }

  if (action === "markdown-files") {
    if (request.method !== "GET") {
      throw new SidecarError("method_not_allowed", "Use GET for markdown-files.", 405);
    }
    await helpers.requireSessionScope("orchestration:read");
    const environmentId = requireEnvironmentQuery(url);
    await helpers.requireLocalEnv(environmentId);
    const scope = parseScope(url.searchParams.get("scope"));
    const dir = url.searchParams.get("dir") ?? undefined;
    const result = await service.listMarkdownFiles({
      scope,
      ...(dir !== undefined ? { dir } : {}),
    });
    sendJson(response, 200, result);
    return;
  }

  if (action === "write") {
    if (request.method !== "PUT") {
      throw new SidecarError("method_not_allowed", "Use PUT for write.", 405);
    }
    await helpers.requireSessionScope("orchestration:operate");
    helpers.requireJsonContentType(request);
    const body = await readJsonBody(request, 1024 * 1024);
    const environmentId = requireEnvironmentBody(body);
    await helpers.requireLocalEnv(environmentId);
    const scope = parseScope(body.scope);
    const dir = readString(body, "dir") ?? undefined;
    const file = parseInstructionFileName(body.file);
    if (typeof body.content !== "string") {
      throw new SidecarError("invalid_request", '"content" must be a string.', 400);
    }
    const expectedMtimeMs = parseOptionalExpectedMtimeMs(body.expectedMtimeMs);
    const force = body.force === true;
    const result = await service.write({
      scope,
      ...(dir !== undefined ? { dir } : {}),
      file,
      content: body.content,
      ...(expectedMtimeMs !== undefined ? { expectedMtimeMs } : {}),
      force,
    });
    sendJson(response, 200, result);
    return;
  }

  if (action === "symlink") {
    if (request.method !== "POST") {
      throw new SidecarError("method_not_allowed", "Use POST for symlink.", 405);
    }
    await helpers.requireSessionScope("orchestration:operate");
    helpers.requireJsonContentType(request);
    const body = await readJsonBody(request);
    const environmentId = requireEnvironmentBody(body);
    await helpers.requireLocalEnv(environmentId);
    const scope = parseScope(body.scope);
    const dir = readString(body, "dir") ?? undefined;
    const file = parseInstructionFileName(body.file);
    const overwrite = body.overwrite === true;
    const expectedMtimeMs = parseOptionalExpectedMtimeMs(body.expectedMtimeMs);
    const result = await service.symlinkToAgents({
      scope,
      ...(dir !== undefined ? { dir } : {}),
      file,
      overwrite,
      ...(expectedMtimeMs !== undefined ? { expectedMtimeMs } : {}),
    });
    sendJson(response, 200, result);
    return;
  }

  if (action === "unlink") {
    if (request.method !== "POST") {
      throw new SidecarError("method_not_allowed", "Use POST for unlink.", 405);
    }
    await helpers.requireSessionScope("orchestration:operate");
    helpers.requireJsonContentType(request);
    const body = await readJsonBody(request);
    const environmentId = requireEnvironmentBody(body);
    await helpers.requireLocalEnv(environmentId);
    const scope = parseScope(body.scope);
    const dir = readString(body, "dir") ?? undefined;
    const file = parseInstructionFileName(body.file);
    const copyContent = body.copyContent !== false;
    const result = await service.unlinkSymlink({
      scope,
      ...(dir !== undefined ? { dir } : {}),
      file,
      copyContent,
    });
    sendJson(response, 200, result);
    return;
  }

  if (action === "translate") {
    if (request.method !== "POST") {
      throw new SidecarError("method_not_allowed", "Use POST for translate.", 405);
    }
    await helpers.requireSessionScope("orchestration:read");
    helpers.requireJsonContentType(request);
    const body = await readJsonBody(request, 256 * 1024);
    const environmentId = requireEnvironmentBody(body);
    await helpers.requireLocalEnv(environmentId);
    if (typeof body.content !== "string") {
      throw new SidecarError("invalid_request", '"content" must be a string.', 400);
    }
    const disconnect = watchDisconnect(response);
    try {
      const result = await service.translateMarkdown({
        content: body.content,
        signal: disconnect.signal,
      });
      if (!response.writableEnded && !response.destroyed) {
        sendJson(response, 200, result);
      }
    } finally {
      disconnect.cleanup();
    }
    return;
  }

  throw new SidecarError("not_found", "Unknown instruction-files endpoint.", 404);
}
