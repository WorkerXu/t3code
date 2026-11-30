import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { fetchThreadLaunchRelations } from "./api";

const environmentId = EnvironmentId.make("environment");
const threadId = ThreadId.make("thread");

afterEach(() => {
  vi.unstubAllGlobals();
});

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

it("accepts and dedupes adjacent launch relations", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      response({
        threadId,
        relations: [
          {
            source: "t3_thread_launch",
            direction: "child",
            parentThreadId: threadId,
            childThreadId: "child",
            launchedAt: "2026-11-28T12:00:00.000Z",
            targetArchived: false,
          },
          {
            source: "t3_thread_launch",
            direction: "child",
            parentThreadId: threadId,
            childThreadId: "child",
            launchedAt: "2026-11-28T11:00:00.000Z",
            targetArchived: true,
          },
        ],
        truncated: false,
      }),
    ),
  );
  const result = await fetchThreadLaunchRelations({ environmentId, threadId });
  expect(result.relations).toEqual([
    {
      direction: "child",
      threadId: ThreadId.make("child"),
      launchedAt: "2026-11-28T12:00:00.000Z",
      targetArchived: false,
    },
  ]);
});

it("rejects a relation that is not adjacent to the requested thread", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      response({
        threadId,
        relations: [
          {
            source: "t3_thread_launch",
            direction: "child",
            parentThreadId: "other",
            childThreadId: "child",
            launchedAt: "2026-11-28T12:00:00.000Z",
            targetArchived: false,
          },
        ],
        truncated: false,
      }),
    ),
  );
  await expect(fetchThreadLaunchRelations({ environmentId, threadId })).resolves.toEqual({
    threadId,
    relations: [],
    truncated: false,
  });
});

it("rejects a mismatched or malformed response", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      response({
        threadId: "other",
        relations: [],
        truncated: false,
      }),
    ),
  );
  await expect(fetchThreadLaunchRelations({ environmentId, threadId })).rejects.toThrow();

  vi.stubGlobal(
    "fetch",
    vi.fn(async () => response({ error: "no" }, 503)),
  );
  await expect(fetchThreadLaunchRelations({ environmentId, threadId })).rejects.toThrow();
});
