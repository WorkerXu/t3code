import type { IncomingMessage, ServerResponse } from "node:http";

import { SidecarError } from "../errors.ts";
import { readJsonBody, readString, sendJson } from "../util.ts";
import type { KnowledgeAutocompleteServiceLike, PromptAutocompleteRewriteMode } from "./types.ts";

export interface PromptAutocompleteRouteHelpers {
  readonly requireSessionScope: (
    scope: "orchestration:read" | "orchestration:operate",
  ) => Promise<string | null>;
  readonly requireLocalEnv: (environmentId: string) => Promise<void>;
  readonly requireJsonContentType: (request: IncomingMessage) => void;
}

const MIN_PROMPT_LENGTH = 2;
const MAX_PROMPT_LENGTH = 400;
const MIN_MATCHED_CARDS = 1;
const MAX_MATCHED_CARDS = 3;
const MAX_CARD_ID_LENGTH = 256;
const MAX_CWD_LENGTH = 1024;

function readRewriteMode(raw: unknown): PromptAutocompleteRewriteMode {
  if (raw === undefined || raw === null) return "cards";
  if (raw === "cards" || raw === "recall") return raw;
  throw new SidecarError("invalid_request", '"mode" must be "cards" or "recall".', 400);
}

function readOptionalBoolean(raw: unknown, fieldName: string): boolean {
  if (raw === undefined || raw === null) return false;
  if (typeof raw !== "boolean") {
    throw new SidecarError("invalid_request", `"${fieldName}" must be a boolean.`, 400);
  }
  return raw;
}

function readOptionalProjectCwd(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") {
    throw new SidecarError("invalid_request", '"projectCwd" must be a string.', 400);
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > MAX_CWD_LENGTH || /[\u0000-\u001f\u007f]/u.test(trimmed)) {
    throw new SidecarError("invalid_request", '"projectCwd" is invalid.', 400);
  }
  return trimmed;
}

function readMatchedCardIds(
  body: Readonly<Record<string, unknown>>,
  mode: PromptAutocompleteRewriteMode,
): readonly string[] {
  const raw = body.matchedCardIds;
  if (mode === "recall" && (raw === undefined || raw === null)) {
    return [];
  }
  const minCards = mode === "recall" ? 0 : MIN_MATCHED_CARDS;
  if (!Array.isArray(raw) || raw.length < minCards || raw.length > MAX_MATCHED_CARDS) {
    throw new SidecarError(
      "invalid_request",
      `"matchedCardIds" must be an array of ${String(minCards)} to ${String(MAX_MATCHED_CARDS)} card IDs.`,
      400,
    );
  }
  const ids: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string") {
      throw new SidecarError("invalid_request", '"matchedCardIds" entries must be strings.', 400);
    }
    const trimmed = entry.trim();
    if (
      trimmed.length === 0 ||
      trimmed.length > MAX_CARD_ID_LENGTH ||
      /[\u0000-\u001f\u007f]/u.test(trimmed)
    ) {
      throw new SidecarError(
        "invalid_request",
        'Each entry in "matchedCardIds" must be valid.',
        400,
      );
    }
    ids.push(trimmed);
  }
  return ids;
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

export async function handlePromptAutocompleteRoute(
  action: string,
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  service: KnowledgeAutocompleteServiceLike,
  helpers: PromptAutocompleteRouteHelpers,
): Promise<void> {
  if (action === "knowledge") {
    if (request.method !== "GET") {
      throw new SidecarError(
        "method_not_allowed",
        "Use GET for prompt autocomplete knowledge.",
        405,
      );
    }
    await helpers.requireSessionScope("orchestration:read");
    const environmentId = url.searchParams.get("environmentId")?.trim() ?? "";
    if (
      environmentId.length === 0 ||
      environmentId.length > 512 ||
      /[\u0000-\u001f\u007f]/u.test(environmentId)
    ) {
      throw new SidecarError("invalid_request", '"environmentId" is required.', 400);
    }
    await helpers.requireLocalEnv(environmentId);
    const projectCwd = readOptionalProjectCwd(url.searchParams.get("projectCwd"));
    const data = await service.getKnowledge({ projectCwd });
    sendJson(response, 200, { ok: true, data });
    return;
  }

  if (action === "rewrite") {
    if (request.method !== "POST") {
      throw new SidecarError(
        "method_not_allowed",
        "Use POST for prompt autocomplete rewrite.",
        405,
      );
    }
    await helpers.requireSessionScope("orchestration:read");
    helpers.requireJsonContentType(request);
    const body = await readJsonBody(request);
    const environmentId = readString(body, "environmentId");
    if (!environmentId) {
      throw new SidecarError("invalid_request", '"environmentId" is required.', 400);
    }
    await helpers.requireLocalEnv(environmentId);

    const rawPrompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
    if (
      rawPrompt.length < MIN_PROMPT_LENGTH ||
      rawPrompt.length > MAX_PROMPT_LENGTH ||
      rawPrompt.includes("\u0000")
    ) {
      throw new SidecarError(
        "invalid_request",
        `"prompt" must be ${String(MIN_PROMPT_LENGTH)} to ${String(MAX_PROMPT_LENGTH)} characters.`,
        400,
      );
    }
    const mode = readRewriteMode(body.mode);
    const matchedCardIds = readMatchedCardIds(body, mode);
    const projectCwd = readOptionalProjectCwd(body.projectCwd);
    const noProject = readOptionalBoolean(body.noProject, "noProject");

    const disconnect = watchDisconnect(response);
    try {
      const data = await service.rewritePrompt(
        { prompt: rawPrompt, mode, matchedCardIds, projectCwd, noProject },
        disconnect.signal,
      );
      if (!response.writableEnded && !disconnect.signal.aborted) {
        sendJson(response, 200, { ok: true, data });
      }
      return;
    } finally {
      disconnect.cleanup();
    }
  }

  throw new SidecarError("not_found", "Unknown prompt autocomplete route.", 404);
}
