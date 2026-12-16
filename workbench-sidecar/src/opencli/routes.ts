import type { IncomingMessage, ServerResponse } from "node:http";

import { SidecarError } from "../errors.ts";
import { sendJson } from "../util.ts";
import type { OpenCliConversationProvider, OpenCliConversationService } from "./conversations.ts";

export interface OpenCliRouteDeps {
  readonly conversations: OpenCliConversationService;
}

export interface OpenCliRouteHelpers {
  readonly requireSessionScope: (
    scope: "orchestration:read" | "orchestration:operate",
  ) => Promise<string | null>;
  readonly requireLocalEnv: (environmentId: string) => Promise<void>;
}

function requireQueryString(url: URL, key: string): string {
  const value = url.searchParams.get(key) ?? "";
  if (value.trim() === "" || value.length > 512 || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new SidecarError("invalid_request", `"${key}" is required.`, 400);
  }
  return value.trim();
}

function optionalQueryString(url: URL, key: string, maxLength = 256): string | undefined {
  const raw = url.searchParams.get(key);
  if (raw === null || raw.trim() === "") return undefined;
  if (raw.length > maxLength || /[\u0000-\u001f\u007f]/u.test(raw)) {
    throw new SidecarError("invalid_request", `"${key}" is invalid.`, 400);
  }
  return raw.trim();
}

function optionalPositiveIntQuery(url: URL, key: string, max: number): number | undefined {
  const raw = url.searchParams.get(key);
  if (raw === null || raw.trim() === "") return undefined;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed <= 0 || parsed > max) {
    throw new SidecarError(
      "invalid_request",
      `"${key}" must be an integer between 1 and ${String(max)}.`,
      400,
    );
  }
  return parsed;
}

function parseProvider(raw: string): OpenCliConversationProvider {
  if (raw === "chatgpt" || raw === "gemini") return raw;
  throw new SidecarError("invalid_request", 'provider must be "chatgpt" or "gemini".', 400);
}

function parseBoolQuery(url: URL, key: string): boolean {
  const value = url.searchParams.get(key);
  return value === "1" || value === "true";
}

function createResponseAbortController(response: ServerResponse): {
  readonly controller: AbortController;
  readonly cleanup: () => void;
} {
  const controller = new AbortController();
  const onClose = () => {
    if (!response.writableFinished) controller.abort();
  };
  if (response.destroyed || response.writableEnded) {
    controller.abort();
  } else {
    response.once("close", onClose);
  }
  return {
    controller,
    cleanup: () => {
      response.off("close", onClose);
    },
  };
}

export async function handleOpenCliRoute(
  action: string,
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  deps: OpenCliRouteDeps,
  helpers: OpenCliRouteHelpers,
): Promise<void> {
  if (action === "conversations") {
    if (request.method !== "GET") {
      throw new SidecarError("method_not_allowed", "Use GET for OpenCLI conversations.", 405);
    }
    const { controller, cleanup } = createResponseAbortController(response);
    try {
      await helpers.requireSessionScope("orchestration:read");
      await helpers.requireLocalEnv(requireQueryString(url, "environmentId"));
      const provider = parseProvider(requireQueryString(url, "provider"));
      const query = optionalQueryString(url, "query");
      const limit = optionalPositiveIntQuery(url, "limit", 50);
      const refresh = parseBoolQuery(url, "refresh");
      if (controller.signal.aborted) return;
      const result = await deps.conversations.listConversations({
        provider,
        ...(query !== undefined ? { query } : {}),
        ...(limit !== undefined ? { limit } : {}),
        refresh,
        signal: controller.signal,
      });
      if (!response.writableEnded && !response.destroyed) {
        sendJson(response, 200, result);
      }
    } finally {
      cleanup();
    }
    return;
  }

  throw new SidecarError("not_found", `Unknown OpenCLI route: ${action}`, 404);
}
