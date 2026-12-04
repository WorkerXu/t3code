import type { IncomingMessage, ServerResponse } from "node:http";

import { SidecarError } from "../errors.ts";
import { readJsonBody, readString, sendJson } from "../util.ts";
import { isValidBudget, isValidFactType, type MemoryService } from "./service.ts";
import type { HindsightFactType } from "./types.ts";

export interface MemoryRouteHelpers {
  readonly requireSessionScope: (
    scope: "orchestration:read" | "orchestration:operate",
  ) => Promise<string | null>;
  readonly requireLocalEnv: (environmentId: string) => Promise<void>;
  readonly requireJsonContentType: (request: IncomingMessage) => void;
}

function readFactTypes(
  body: Record<string, unknown>,
  key: string,
): HindsightFactType[] | undefined {
  const value = body[key];
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) {
    throw new SidecarError("invalid_request", `"${key}" must be an array.`, 400);
  }
  const parsed: HindsightFactType[] = [];
  for (const item of value) {
    if (!isValidFactType(item)) {
      throw new SidecarError("invalid_request", `Unsupported fact type "${String(item)}".`, 400);
    }
    if (!parsed.includes(item)) parsed.push(item);
  }
  return parsed;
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

export async function handleMemoryRoute(
  action: string,
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  memoryService: MemoryService,
  helpers: MemoryRouteHelpers,
): Promise<void> {
  if (action === "banks" || action === "bank-config") {
    if (request.method !== "GET") {
      throw new SidecarError("method_not_allowed", `Use GET for memory ${action}.`, 405);
    }
    await helpers.requireSessionScope("orchestration:read");
    const environmentId = url.searchParams.get("environmentId")?.trim();
    if (!environmentId) {
      throw new SidecarError("invalid_request", '"environmentId" is required.', 400);
    }
    await helpers.requireLocalEnv(environmentId);

    const disconnect = watchDisconnect(response);
    try {
      if (action === "banks") {
        const projectCwd = url.searchParams.get("projectCwd")?.trim() || null;
        const result = await memoryService.listBanks({
          projectCwd,
          signal: disconnect.signal,
        });
        sendJson(response, 200, result);
        return;
      }
      const bankId = url.searchParams.get("bankId")?.trim();
      if (!bankId) {
        throw new SidecarError("invalid_request", '"bankId" is required.', 400);
      }
      const result = await memoryService.getBankConfig(bankId, disconnect.signal);
      sendJson(response, 200, result);
      return;
    } finally {
      disconnect.cleanup();
    }
  }

  if (action !== "reflect") {
    throw new SidecarError("not_found", "Unknown memory route.", 404);
  }

  if (request.method !== "POST") {
    throw new SidecarError("method_not_allowed", "Use POST for memory reflect.", 405);
  }
  await helpers.requireSessionScope("orchestration:read");
  helpers.requireJsonContentType(request);
  const body = await readJsonBody(request);
  const environmentId = readString(body, "environmentId");
  if (!environmentId) {
    throw new SidecarError("invalid_request", '"environmentId" is required.', 400);
  }
  await helpers.requireLocalEnv(environmentId);

  const bankId = readString(body, "bankId") ?? "";
  const query = readString(body, "query") ?? "";
  const rawBudget = body.budget;
  if (rawBudget !== undefined && !isValidBudget(rawBudget)) {
    throw new SidecarError("invalid_request", 'Invalid "budget".', 400);
  }
  const factTypes = readFactTypes(body, "factTypes");

  const disconnect = watchDisconnect(response);
  try {
    const result = await memoryService.reflect(
      {
        bankId,
        query,
        ...(rawBudget !== undefined ? { budget: rawBudget } : {}),
        ...(factTypes !== undefined ? { factTypes } : {}),
      },
      disconnect.signal,
    );
    sendJson(response, 200, result);
  } finally {
    disconnect.cleanup();
  }
}
