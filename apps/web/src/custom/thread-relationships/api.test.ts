import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { fetchThreadLaunchRelations } from "./api";

const environmentId = EnvironmentId.make("environment");
const remoteEnvironmentId = EnvironmentId.make("colab");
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

it("accepts and dedupes adjacent launch relations with fallback environments", async () => {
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
      environmentId,
      threadId: ThreadId.make("child"),
      launchedAt: "2026-11-28T12:00:00.000Z",
      targetArchived: false,
    },
  ]);
});

it("parses cross-environment child and parent relations and forwards threadEnvironmentId", async () => {
  const fetchMock = vi.fn(async (url: string) => {
    const parsed = new URL(url, "http://127.0.0.1");
    if (parsed.searchParams.get("threadEnvironmentId") === remoteEnvironmentId) {
      return response({
        threadId: "remote-child",
        relations: [
          {
            source: "t3_thread_launch",
            direction: "parent",
            parentThreadId: threadId,
            childThreadId: "remote-child",
            parentEnvironmentId: environmentId,
            childEnvironmentId: remoteEnvironmentId,
            launchedAt: "2026-11-28T12:00:00.000Z",
            targetArchived: false,
          },
        ],
        truncated: false,
      });
    }
    return response({
      threadId,
      relations: [
        {
          source: "t3_thread_launch",
          direction: "child",
          parentThreadId: threadId,
          childThreadId: "remote-child",
          parentEnvironmentId: environmentId,
          childEnvironmentId: remoteEnvironmentId,
          launchedAt: "2026-11-28T12:00:00.000Z",
          targetArchived: false,
        },
      ],
      truncated: false,
    });
  });
  vi.stubGlobal("fetch", fetchMock);

  const fromLocal = await fetchThreadLaunchRelations({ environmentId, threadId });
  expect(fromLocal.relations).toEqual([
    {
      direction: "child",
      environmentId: remoteEnvironmentId,
      threadId: ThreadId.make("remote-child"),
      launchedAt: "2026-11-28T12:00:00.000Z",
      targetArchived: false,
    },
  ]);

  const fromRemote = await fetchThreadLaunchRelations({
    environmentId,
    threadId: ThreadId.make("remote-child"),
    threadEnvironmentId: remoteEnvironmentId,
  });
  expect(fromRemote.relations).toEqual([
    {
      direction: "parent",
      environmentId,
      threadId,
      launchedAt: "2026-11-28T12:00:00.000Z",
      targetArchived: false,
    },
  ]);
  expect(fetchMock.mock.calls[0]?.[0]).toBe(
    "/api/workbench/thread-launches?environmentId=environment&threadId=thread",
  );
  expect(fetchMock.mock.calls[1]?.[0]).toBe(
    "/api/workbench/thread-launches?environmentId=environment&threadId=remote-child&threadEnvironmentId=colab",
  );
});

it("rejects a relation that is not adjacent to the requested thread or environment", async () => {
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
            parentEnvironmentId: environmentId,
            childEnvironmentId: environmentId,
            launchedAt: "2026-11-28T12:00:00.000Z",
            targetArchived: false,
          },
          {
            source: "t3_thread_launch",
            direction: "parent",
            parentThreadId: "parent",
            childThreadId: threadId,
            parentEnvironmentId: environmentId,
            childEnvironmentId: remoteEnvironmentId,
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
    vi.fn(async () =>
      response({
        threadId,
        relations: [
          {
            source: "t3_thread_launch",
            direction: "child",
            parentThreadId: threadId,
            childThreadId: "child",
            parentEnvironmentId: environmentId,
            childEnvironmentId: "bad\nenv",
            launchedAt: "2026-11-28T12:00:00.000Z",
            targetArchived: false,
          },
        ],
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
