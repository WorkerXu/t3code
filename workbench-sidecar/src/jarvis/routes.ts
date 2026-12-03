import type { IncomingMessage, ServerResponse } from "node:http";

import { SidecarError } from "../errors.ts";
import { isRecord, readJsonBody, readString, sendJson } from "../util.ts";
import type { JarvisMentionService } from "./mentions.ts";
import type { JarvisPickerStore } from "./pickerStore.ts";
import type { JarvisService } from "./service.ts";

export interface JarvisRouteDeps {
  readonly service: JarvisService;
  readonly mentions: JarvisMentionService;
  readonly pickerStore: JarvisPickerStore;
}

export interface JarvisRouteHelpers {
  readonly requireSessionScope: (
    scope: "orchestration:read" | "orchestration:operate",
  ) => Promise<string | null>;
  readonly requireLocalEnv: (environmentId: string) => Promise<void>;
  readonly requireJsonContentType: (request: IncomingMessage) => void;
}

function requireQueryString(url: URL, key: string): string {
  const value = url.searchParams.get(key) ?? "";
  if (value.trim() === "" || value.length > 512 || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new SidecarError("invalid_request", `"${key}" is required.`, 400);
  }
  return value;
}

function requireBodyString(
  source: Readonly<Record<string, unknown>>,
  key: string,
  maxLength = 4_096,
): string {
  const value = readString(source, key);
  if (value === null || value.length > maxLength) {
    throw new SidecarError("invalid_request", `"${key}" is required.`, 400);
  }
  return value;
}

function requirePositiveInt(value: unknown, label: string): number {
  const num =
    typeof value === "number"
      ? value
      : typeof value === "string" && /^[1-9][0-9]*$/u.test(value)
        ? Number(value)
        : NaN;
  if (!Number.isSafeInteger(num) || num <= 0) {
    throw new SidecarError("invalid_request", `"${label}" must be a positive integer.`, 400);
  }
  return num;
}

function parseOmit(value: unknown): readonly string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 24) {
    throw new SidecarError("invalid_request", '"omit" must be an array of up to 24 strings.', 400);
  }
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || item.trim().length === 0 || item.length > 64) {
      throw new SidecarError(
        "invalid_request",
        'Each item in "omit" must be a non-empty string.',
        400,
      );
    }
    out.push(item);
  }
  return out;
}

export async function handleJarvisRoute(
  action: string,
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  deps: JarvisRouteDeps,
  helpers: JarvisRouteHelpers,
): Promise<void> {
  switch (action) {
    case "status": {
      if (request.method !== "GET") {
        throw new SidecarError("method_not_allowed", "Use GET for jarvis status.", 405);
      }
      await helpers.requireSessionScope("orchestration:read");
      await helpers.requireLocalEnv(requireQueryString(url, "environmentId"));
      sendJson(response, 200, await deps.service.status());
      return;
    }
    case "install/start": {
      if (request.method !== "POST") {
        throw new SidecarError("method_not_allowed", "Use POST for jarvis install/start.", 405);
      }
      await helpers.requireSessionScope("orchestration:operate");
      helpers.requireJsonContentType(request);
      const body = await readJsonBody(request);
      await helpers.requireLocalEnv(requireBodyString(body, "environmentId", 512));
      sendJson(response, 200, await deps.service.startInstall());
      return;
    }
    case "install/status": {
      if (request.method !== "GET") {
        throw new SidecarError("method_not_allowed", "Use GET for jarvis install/status.", 405);
      }
      await helpers.requireSessionScope("orchestration:read");
      await helpers.requireLocalEnv(requireQueryString(url, "environmentId"));
      sendJson(response, 200, deps.service.installStatus());
      return;
    }
    case "login/start": {
      if (request.method !== "POST") {
        throw new SidecarError("method_not_allowed", "Use POST for jarvis login/start.", 405);
      }
      await helpers.requireSessionScope("orchestration:operate");
      helpers.requireJsonContentType(request);
      const body = await readJsonBody(request);
      await helpers.requireLocalEnv(requireBodyString(body, "environmentId", 512));
      sendJson(response, 200, await deps.service.startLogin());
      return;
    }
    case "login/session": {
      if (request.method !== "GET") {
        throw new SidecarError("method_not_allowed", "Use GET for jarvis login/session.", 405);
      }
      await helpers.requireSessionScope("orchestration:read");
      await helpers.requireLocalEnv(requireQueryString(url, "environmentId"));
      sendJson(response, 200, { session: deps.service.loginSession() });
      return;
    }
    case "login/complete": {
      if (request.method !== "POST") {
        throw new SidecarError("method_not_allowed", "Use POST for jarvis login/complete.", 405);
      }
      await helpers.requireSessionScope("orchestration:operate");
      helpers.requireJsonContentType(request);
      const body = await readJsonBody(request);
      await helpers.requireLocalEnv(requireBodyString(body, "environmentId", 512));
      const callbackUrl = requireBodyString(body, "callbackUrl", 4_096);
      sendJson(response, 200, await deps.service.completeLogin(callbackUrl));
      return;
    }
    case "login/cancel": {
      if (request.method !== "POST") {
        throw new SidecarError("method_not_allowed", "Use POST for jarvis login/cancel.", 405);
      }
      await helpers.requireSessionScope("orchestration:operate");
      helpers.requireJsonContentType(request);
      const body = await readJsonBody(request);
      await helpers.requireLocalEnv(requireBodyString(body, "environmentId", 512));
      deps.service.cancelLogin();
      sendJson(response, 200, { cancelled: true });
      return;
    }
    case "projects": {
      if (request.method !== "GET") {
        throw new SidecarError("method_not_allowed", "Use GET for jarvis projects.", 405);
      }
      await helpers.requireSessionScope("orchestration:read");
      await helpers.requireLocalEnv(requireQueryString(url, "environmentId"));
      const rawQuery = url.searchParams.get("query") ?? "";
      if (rawQuery.length > 56) {
        throw new SidecarError("invalid_request", '"query" must be at most 56 characters.', 400);
      }
      const refresh = url.searchParams.get("refresh") === "1";
      sendJson(
        response,
        200,
        await deps.service.listProjects(rawQuery.trim() || undefined, { refresh }),
      );
      return;
    }
    case "last-project": {
      if (request.method !== "GET") {
        throw new SidecarError("method_not_allowed", "Use GET for jarvis last-project.", 405);
      }
      await helpers.requireSessionScope("orchestration:read");
      await helpers.requireLocalEnv(requireQueryString(url, "environmentId"));
      const userId = requirePositiveInt(url.searchParams.get("userId"), "userId");
      sendJson(response, 200, { project: await deps.pickerStore.get(userId) });
      return;
    }
    case "remember-project": {
      if (request.method !== "POST") {
        throw new SidecarError("method_not_allowed", "Use POST for jarvis remember-project.", 405);
      }
      await helpers.requireSessionScope("orchestration:operate");
      helpers.requireJsonContentType(request);
      const body = await readJsonBody(request);
      await helpers.requireLocalEnv(requireBodyString(body, "environmentId", 512));
      const userId = requirePositiveInt(body.userId, "userId");
      if (!isRecord(body.project)) {
        throw new SidecarError("invalid_request", '"project" must be an object.', 400);
      }
      const projectId = requirePositiveInt(body.project.id, "project.id");
      const projectName = requireBodyString(body.project, "name", 256);
      await deps.pickerStore.set(userId, { id: projectId, name: projectName });
      sendJson(response, 200, { saved: true });
      return;
    }
    case "bug-preview": {
      if (request.method !== "POST") {
        throw new SidecarError("method_not_allowed", "Use POST for jarvis bug-preview.", 405);
      }
      await helpers.requireSessionScope("orchestration:read");
      helpers.requireJsonContentType(request);
      const body = await readJsonBody(request);
      await helpers.requireLocalEnv(requireBodyString(body, "environmentId", 512));
      const projectId = requirePositiveInt(body.projectId, "projectId");
      const title = typeof body.title === "string" ? body.title.trim().slice(0, 200) : "";
      sendJson(response, 200, await deps.service.previewTitle(projectId, title));
      return;
    }
    case "bug-search/start": {
      if (request.method !== "POST") {
        throw new SidecarError("method_not_allowed", "Use POST for jarvis bug-search/start.", 405);
      }
      await helpers.requireSessionScope("orchestration:read");
      helpers.requireJsonContentType(request);
      const body = await readJsonBody(request);
      await helpers.requireLocalEnv(requireBodyString(body, "environmentId", 512));
      const projectId = requirePositiveInt(body.projectId, "projectId");
      const query = requireBodyString(body, "query", 200);
      const requestId = requireBodyString(body, "requestId", 128);
      const omit = parseOmit(body.omit);
      sendJson(
        response,
        200,
        deps.service.startBugSearch({
          projectId,
          query,
          requestId,
          ...(omit === undefined ? {} : { omit }),
        }),
      );
      return;
    }
    case "bug-search/status": {
      if (request.method !== "GET") {
        throw new SidecarError("method_not_allowed", "Use GET for jarvis bug-search/status.", 405);
      }
      await helpers.requireSessionScope("orchestration:read");
      await helpers.requireLocalEnv(requireQueryString(url, "environmentId"));
      const requestId = requireQueryString(url, "requestId");
      sendJson(response, 200, deps.service.bugSearchStatus(requestId));
      return;
    }
    case "bug-search/cancel": {
      if (request.method !== "POST") {
        throw new SidecarError("method_not_allowed", "Use POST for jarvis bug-search/cancel.", 405);
      }
      await helpers.requireSessionScope("orchestration:read");
      helpers.requireJsonContentType(request);
      const body = await readJsonBody(request);
      await helpers.requireLocalEnv(requireBodyString(body, "environmentId", 512));
      const requestId = requireBodyString(body, "requestId", 128);
      deps.service.cancelBugSearch(requestId);
      sendJson(response, 200, { cancelled: true });
      return;
    }
    case "prime-detail": {
      if (request.method !== "POST") {
        throw new SidecarError("method_not_allowed", "Use POST for jarvis prime-detail.", 405);
      }
      await helpers.requireSessionScope("orchestration:read");
      helpers.requireJsonContentType(request);
      const body = await readJsonBody(request);
      await helpers.requireLocalEnv(requireBodyString(body, "environmentId", 512));
      const projectId = requirePositiveInt(body.projectId, "projectId");
      const bugId = requirePositiveInt(body.bugId, "bugId");
      const result = await deps.mentions.primeDetail(projectId, bugId);
      sendJson(response, 200, {
        available: result.data !== null && result.errorCode === null,
        errorCode: result.errorCode,
      });
      return;
    }
    case "bug-detail": {
      if (request.method !== "GET") {
        throw new SidecarError("method_not_allowed", "Use GET for jarvis bug-detail.", 405);
      }
      await helpers.requireSessionScope("orchestration:read");
      await helpers.requireLocalEnv(requireQueryString(url, "environmentId"));
      const projectId = requirePositiveInt(url.searchParams.get("projectId"), "projectId");
      const bugId = requirePositiveInt(url.searchParams.get("bugId"), "bugId");
      sendJson(response, 200, await deps.service.bugDetail(projectId, bugId));
      return;
    }
    default:
      throw new SidecarError("not_found", "Unknown jarvis route.", 404);
  }
}
