import type { IncomingMessage, ServerResponse } from "node:http";

import { SidecarError } from "../errors.ts";
import { readJsonBody, readString, sendJson } from "../util.ts";
import { AgentDocsCheckFailedError, type AgentDocsService } from "./service.ts";

export interface AgentDocsRouteHelpers {
  readonly requireSessionScope: (
    scope: "orchestration:read" | "orchestration:operate",
  ) => Promise<string | null>;
  readonly requireLocalEnv: (environmentId: string) => Promise<void>;
  readonly requireJsonContentType: (request: IncomingMessage) => void;
}

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/u;

function requireEnvironmentQuery(url: URL): string {
  const environmentId = url.searchParams.get("environmentId")?.trim();
  if (!environmentId || CONTROL_CHARS_RE.test(environmentId)) {
    throw new SidecarError("invalid_request", '"environmentId" is required.', 400);
  }
  return environmentId;
}

function requireEnvironmentBody(body: Readonly<Record<string, unknown>>): string {
  const environmentId = readString(body, "environmentId")?.trim();
  if (!environmentId || CONTROL_CHARS_RE.test(environmentId)) {
    throw new SidecarError("invalid_request", '"environmentId" is required.', 400);
  }
  return environmentId;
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

function readOptionalStringArray(
  body: Readonly<Record<string, unknown>>,
  key: string,
): string[] | undefined {
  const raw = body[key];
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    throw new SidecarError("invalid_request", `"${key}" must be an array of strings.`, 400);
  }
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") {
      throw new SidecarError("invalid_request", `"${key}" must contain only strings.`, 400);
    }
    const trimmed = item.trim();
    if (trimmed) out.push(trimmed);
  }
  return out;
}

function readRequiredStringArray(body: Readonly<Record<string, unknown>>, key: string): string[] {
  const raw = body[key];
  if (!Array.isArray(raw)) {
    throw new SidecarError("invalid_request", `"${key}" must be an array of strings.`, 400);
  }
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") {
      throw new SidecarError("invalid_request", `"${key}" must contain only strings.`, 400);
    }
    out.push(item);
  }
  return out;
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

export async function handleAgentDocsRoute(
  action: string,
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  service: AgentDocsService,
  helpers: AgentDocsRouteHelpers,
): Promise<void> {
  if (action === "overview") {
    if (request.method !== "GET") {
      throw new SidecarError("method_not_allowed", "Use GET for agent-docs overview.", 405);
    }
    await helpers.requireSessionScope("orchestration:read");
    const environmentId = requireEnvironmentQuery(url);
    await helpers.requireLocalEnv(environmentId);
    const repoDir = url.searchParams.get("repoDir")?.trim() || undefined;
    const result = await service.getOverview(repoDir ? { repoDir } : {});
    sendJson(response, 200, result);
    return;
  }

  if (action === "file") {
    if (request.method === "GET") {
      await helpers.requireSessionScope("orchestration:read");
      const environmentId = requireEnvironmentQuery(url);
      await helpers.requireLocalEnv(environmentId);
      const filePath = url.searchParams.get("path")?.trim() ?? "";
      if (!filePath) {
        throw new SidecarError("invalid_request", '"path" is required.', 400);
      }
      const repoDir = url.searchParams.get("repoDir")?.trim() || undefined;
      const result = await service.readDocFile({
        path: filePath,
        ...(repoDir ? { repoDir } : {}),
      });
      sendJson(response, 200, result);
      return;
    }

    if (request.method === "PUT") {
      await helpers.requireSessionScope("orchestration:operate");
      helpers.requireJsonContentType(request);
      const body = await readJsonBody(request, 1024 * 1024);
      const environmentId = requireEnvironmentBody(body);
      await helpers.requireLocalEnv(environmentId);
      const filePath = readString(body, "path")?.trim() ?? "";
      if (!filePath) {
        throw new SidecarError("invalid_request", '"path" is required.', 400);
      }
      if (typeof body.content !== "string") {
        throw new SidecarError("invalid_request", '"content" must be a string.', 400);
      }
      const repoDir = readString(body, "repoDir")?.trim() || undefined;
      const expectedMtimeMs = parseOptionalExpectedMtimeMs(body.expectedMtimeMs);
      const force = body.force === true;
      const result = await service.writeDocFile({
        path: filePath,
        content: body.content,
        ...(repoDir ? { repoDir } : {}),
        ...(expectedMtimeMs !== undefined ? { expectedMtimeMs } : {}),
        force,
      });
      sendJson(response, 200, result);
      return;
    }

    if (request.method === "POST") {
      await helpers.requireSessionScope("orchestration:operate");
      helpers.requireJsonContentType(request);
      const body = await readJsonBody(request, 1024 * 1024);
      const environmentId = requireEnvironmentBody(body);
      await helpers.requireLocalEnv(environmentId);
      const filePath = readString(body, "path")?.trim() ?? "";
      if (!filePath) {
        throw new SidecarError("invalid_request", '"path" is required.', 400);
      }
      const repoDir = readString(body, "repoDir")?.trim() || undefined;
      const content = typeof body.content === "string" ? body.content : undefined;
      const title = readString(body, "title")?.trim() || undefined;
      const description = readString(body, "description")?.trim() || undefined;
      const scope = readString(body, "scope")?.trim() || undefined;
      const triggers = readOptionalStringArray(body, "triggers");
      const result = await service.createDocFile({
        path: filePath,
        ...(repoDir ? { repoDir } : {}),
        ...(content !== undefined ? { content } : {}),
        ...(title !== undefined ? { title } : {}),
        ...(description !== undefined ? { description } : {}),
        ...(scope !== undefined ? { scope } : {}),
        ...(triggers !== undefined ? { triggers } : {}),
      });
      sendJson(response, 201, result);
      return;
    }

    if (request.method === "DELETE") {
      await helpers.requireSessionScope("orchestration:operate");
      helpers.requireJsonContentType(request);
      const body = await readJsonBody(request);
      const environmentId = requireEnvironmentBody(body);
      await helpers.requireLocalEnv(environmentId);
      const filePath = readString(body, "path")?.trim() ?? "";
      if (!filePath) {
        throw new SidecarError("invalid_request", '"path" is required.', 400);
      }
      const repoDir = readString(body, "repoDir")?.trim() || undefined;
      const result = await service.deleteDocFile({
        path: filePath,
        ...(repoDir ? { repoDir } : {}),
      });
      sendJson(response, 200, result);
      return;
    }

    throw new SidecarError(
      "method_not_allowed",
      "Use GET, PUT, POST or DELETE for agent-docs file.",
      405,
    );
  }

  if (action === "check") {
    if (request.method !== "POST") {
      throw new SidecarError("method_not_allowed", "Use POST for agent-docs check.", 405);
    }
    await helpers.requireSessionScope("orchestration:operate");
    helpers.requireJsonContentType(request);
    const body = await readJsonBody(request);
    const environmentId = requireEnvironmentBody(body);
    await helpers.requireLocalEnv(environmentId);
    const repoDir = readString(body, "repoDir")?.trim() || undefined;
    const write = body.write === true;
    const result = await service.runCheck({
      ...(repoDir ? { repoDir } : {}),
      write,
    });
    sendJson(response, 200, result);
    return;
  }

  if (action === "doctor") {
    if (request.method !== "GET") {
      throw new SidecarError("method_not_allowed", "Use GET for agent-docs doctor.", 405);
    }
    await helpers.requireSessionScope("orchestration:read");
    const environmentId = requireEnvironmentQuery(url);
    await helpers.requireLocalEnv(environmentId);
    const result = await service.runDoctor();
    sendJson(response, 200, result);
    return;
  }

  if (action === "fix-symlinks") {
    if (request.method !== "POST") {
      throw new SidecarError("method_not_allowed", "Use POST for agent-docs fix-symlinks.", 405);
    }
    await helpers.requireSessionScope("orchestration:operate");
    helpers.requireJsonContentType(request);
    const body = await readJsonBody(request);
    const environmentId = requireEnvironmentBody(body);
    await helpers.requireLocalEnv(environmentId);
    const result = await service.fixSymlinks();
    sendJson(response, 200, result);
    return;
  }

  if (action === "git-status") {
    if (request.method !== "GET") {
      throw new SidecarError("method_not_allowed", "Use GET for agent-docs git-status.", 405);
    }
    await helpers.requireSessionScope("orchestration:read");
    const environmentId = requireEnvironmentQuery(url);
    await helpers.requireLocalEnv(environmentId);
    const repoDir = url.searchParams.get("repoDir")?.trim() || undefined;
    const result = await service.getGitStatus(repoDir ? { repoDir } : {});
    sendJson(response, 200, result);
    return;
  }

  if (action === "git-commit") {
    if (request.method !== "POST") {
      throw new SidecarError("method_not_allowed", "Use POST for agent-docs git-commit.", 405);
    }
    await helpers.requireSessionScope("orchestration:operate");
    helpers.requireJsonContentType(request);
    const body = await readJsonBody(request);
    const environmentId = requireEnvironmentBody(body);
    await helpers.requireLocalEnv(environmentId);
    const repoDir = readString(body, "repoDir")?.trim() || undefined;
    const message = readString(body, "message") ?? "";
    const push = body.push === true;
    try {
      const result = await service.commitGit({
        ...(repoDir ? { repoDir } : {}),
        message,
        push,
      });
      sendJson(response, 200, result);
    } catch (error) {
      if (error instanceof AgentDocsCheckFailedError) {
        sendJson(response, 400, {
          error: {
            code: error.code,
            message: error.message,
          },
          errors: error.checkResult.errors,
          checkResult: error.checkResult,
        });
        return;
      }
      throw error;
    }
    return;
  }

  if (action === "translate") {
    if (request.method !== "POST") {
      throw new SidecarError("method_not_allowed", "Use POST for agent-docs translate.", 405);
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
      const result = await service.translateContent({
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

  if (action === "magpie/overview") {
    if (request.method !== "GET") {
      throw new SidecarError("method_not_allowed", "Use GET for agent-docs magpie/overview.", 405);
    }
    await helpers.requireSessionScope("orchestration:read");
    const environmentId = requireEnvironmentQuery(url);
    await helpers.requireLocalEnv(environmentId);
    const result = await service.listMagpieSkills();
    sendJson(response, 200, result);
    return;
  }

  if (action === "magpie/skill-agents") {
    if (request.method !== "PUT") {
      throw new SidecarError(
        "method_not_allowed",
        "Use PUT for agent-docs magpie/skill-agents.",
        405,
      );
    }
    await helpers.requireSessionScope("orchestration:operate");
    helpers.requireJsonContentType(request);
    const body = await readJsonBody(request);
    const environmentId = requireEnvironmentBody(body);
    await helpers.requireLocalEnv(environmentId);
    const name = readString(body, "name") ?? "";
    if (!name) {
      throw new SidecarError("invalid_request", '"name" is required.', 400);
    }
    const agents = readRequiredStringArray(body, "agents");
    const result = await service.setMagpieSkillAgents({ name, agents });
    sendJson(response, 200, result);
    return;
  }

  throw new SidecarError("not_found", "Unknown agent-docs endpoint.", 404);
}
