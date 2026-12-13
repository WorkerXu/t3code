import type { IncomingMessage, ServerResponse } from "node:http";
import { SidecarError } from "../errors.ts";
import { readJsonBody, sendJson } from "../util.ts";
import type { RulebooksRouteHelpers } from "./routes.ts";
import type { RulebooksService } from "./service.ts";

const methods = new Map<string, string[]>([
  ["inbox", ["GET", "POST"]],
  ["inbox/item", ["PATCH", "DELETE"]],
  ["inbox/delete", ["POST"]],
  ["hindsight-banks", ["GET"]],
  ["harvest-evidence", ["POST"]],
  ["prepare-handoff", ["POST"]],
]);
export async function handleInboxRoute(
  action: string,
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  service: RulebooksService,
  helpers: RulebooksRouteHelpers & {
    requireEnvironmentQuery: (url: URL) => string;
    requireEnvironmentBody: (body: Readonly<Record<string, unknown>>) => string;
    watchDisconnect: (response: ServerResponse) => { signal: AbortSignal; cleanup(): void };
  },
): Promise<boolean> {
  const expected = methods.get(action);
  if (!expected) return false;
  const method = request.method;
  if (!expected.includes(method ?? ""))
    throw new SidecarError(
      "method_not_allowed",
      `Use ${expected.join(" or ")} for ${action}.`,
      405,
    );
  await helpers.requireSessionScope(
    method === "GET" || action === "harvest-evidence"
      ? "orchestration:read"
      : "orchestration:operate",
  );
  if (method === "GET" || method === "DELETE") {
    await helpers.requireLocalEnv(helpers.requireEnvironmentQuery(url));
    if (action === "hindsight-banks")
      sendJson(response, 200, await service.evidence.banks(url.searchParams.get("workspaceRoot")));
    else if (method === "DELETE")
      sendJson(response, 200, await service.inbox.delete(url.searchParams.get("id")));
    else {
      const list = await service.inbox.list(url.searchParams.get("status") ?? "open");
      sendJson(
        response,
        200,
        url.searchParams.get("countsOnly") === "true" ? { ...list, items: [] } : list,
      );
    }
    return true;
  }
  helpers.requireJsonContentType(request);
  const body = await readJsonBody(
    request,
    action === "prepare-handoff" ? 8 * 1024 * 1024 : 256 * 1024,
  );
  await helpers.requireLocalEnv(helpers.requireEnvironmentBody(body));
  if (action === "harvest-evidence") {
    const disconnect = helpers.watchDisconnect(response);
    try {
      const result = await service.evidence.harvest(body, disconnect.signal);
      if (!disconnect.signal.aborted) sendJson(response, 200, result);
    } finally {
      disconnect.cleanup();
    }
  } else if (action === "prepare-handoff")
    sendJson(response, 200, await service.evidence.handoff(body));
  else if (action === "inbox/delete") sendJson(response, 200, await service.inbox.delete(body.id));
  else sendJson(response, 200, await service.inbox.save(body, method === "PATCH"));
  return true;
}
