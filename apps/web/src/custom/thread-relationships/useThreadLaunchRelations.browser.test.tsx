import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { act, fakeTimers, render } from "../../../test/render";

const state = vi.hoisted(() => ({
  localEnvironmentId: "local-env" as string | null,
  healthCalls: 0,
  relationCalls: 0,
  relationInputs: [] as Array<{
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly threadEnvironmentId?: EnvironmentId | undefined;
    readonly signal: AbortSignal;
  }>,
  health: {
    ok: true,
    pid: 1,
    uptimeMs: 1,
    localEnvironmentId: "local-env" as string | null,
  } as {
    readonly ok: true;
    readonly pid: number;
    readonly uptimeMs: number;
    readonly localEnvironmentId: string | null;
  } | null,
  result: null as {
    readonly threadId: ThreadId;
    readonly relations: ReadonlyArray<{
      readonly direction: "parent" | "child";
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly launchedAt: string;
      readonly targetArchived: boolean;
    }>;
    readonly truncated: boolean;
  } | null,
  reject: false,
  nextRequest: null as ((input: { signal: AbortSignal }) => Promise<unknown>) | null,
}));

vi.mock(import("@effect/atom-react"), () => ({
  useAtomValue: (() => state.localEnvironmentId) as never,
}));
vi.mock(import("./api"), () => ({
  fetchWorkbenchHealth: (async () => {
    state.healthCalls += 1;
    return state.health;
  }) as never,
  fetchThreadLaunchRelations: (async (input: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly threadEnvironmentId?: EnvironmentId | undefined;
    readonly signal: AbortSignal;
  }) => {
    state.relationCalls += 1;
    state.relationInputs.push(input);
    if (state.nextRequest) return state.nextRequest(input);
    if (state.reject) throw new Error("offline");
    return state.result;
  }) as never,
}));

import { useThreadLaunchRelations } from "./useThreadLaunchRelations";

const localEnvironmentId = EnvironmentId.make("local-env");
const remoteEnvironmentId = EnvironmentId.make("remote-env");
const threadId = ThreadId.make("thread");

function Probe(props: {
  envId?: EnvironmentId;
  id?: ThreadId;
  revision?: string;
  enabled?: boolean;
}) {
  const result = useThreadLaunchRelations({
    environmentId: props.envId ?? localEnvironmentId,
    threadId: props.id ?? threadId,
    showLineage: props.enabled ?? true,
    revisionKey: props.revision ?? "1",
  });
  return <div data-testid="relation-count">{result.relations.length}</div>;
}

function setup() {
  state.localEnvironmentId = "local-env";
  state.healthCalls = 0;
  state.relationCalls = 0;
  state.relationInputs = [];
  state.health = {
    ok: true,
    pid: 1,
    uptimeMs: 1,
    localEnvironmentId: "local-env",
  };
  state.result = {
    threadId,
    relations: [
      {
        direction: "child",
        environmentId: localEnvironmentId,
        threadId: ThreadId.make("child"),
        launchedAt: "2026-11-28T12:00:00.000Z",
        targetArchived: false,
      },
    ],
    truncated: false,
  };
  state.reject = false;
  state.nextRequest = null;
}

it("ignores a late response after navigation and coalesces revision changes", async () => {
  setup();
  const delayed = Promise.withResolvers<unknown>();
  const requests: AbortSignal[] = [];
  state.nextRequest = async ({ signal }) => {
    requests.push(signal);
    return requests.length === 1
      ? delayed.promise
      : { threadId: "second", relations: [], truncated: false };
  };
  await using screen = await render(<Probe enabled={false} />);
  expect(state.healthCalls).toBe(0);
  await screen.rerender(<Probe />);
  await vi.waitFor(() => expect(requests).toHaveLength(1));
  const second = ThreadId.make("second");
  await screen.rerender(<Probe id={second} />);
  await vi.waitFor(() => expect(requests).toHaveLength(2));
  expect(requests[0]?.aborted).toBe(true);
  await act(async () => delayed.resolve(state.result));
  expect(screen.getByTestId("relation-count")).toHaveTextContent("0");
  using _clock = fakeTimers();
  await screen.rerender(<Probe id={second} revision="2" />);
  await vi.advanceTimersByTimeAsync(100);
  await screen.rerender(<Probe id={second} revision="3" />);
  await vi.advanceTimersByTimeAsync(149);
  expect(requests).toHaveLength(2);
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(requests).toHaveLength(3);
  await screen.rerender(<Probe id={second} revision="4" />);
  await screen.rerender(<Probe enabled={false} />);
  await vi.advanceTimersByTimeAsync(150);
  expect(requests).toHaveLength(3);
});

it("does not call the sidecar when no local environment is available", async () => {
  setup();
  state.localEnvironmentId = null;
  await using screen = await render(<Probe />);
  await vi.waitFor(() => expect(screen.getByTestId("relation-count")).toHaveTextContent("0"));
  expect(state.healthCalls).toBe(0);
  expect(state.relationCalls).toBe(0);
});

it("queries the local sidecar with threadEnvironmentId when viewing a remote thread", async () => {
  setup();
  const remoteChildId = ThreadId.make("remote-child");
  state.result = {
    threadId: remoteChildId,
    relations: [
      {
        direction: "parent",
        environmentId: localEnvironmentId,
        threadId: ThreadId.make("local-parent"),
        launchedAt: "2026-11-28T12:00:00.000Z",
        targetArchived: false,
      },
    ],
    truncated: false,
  };
  await using screen = await render(<Probe envId={remoteEnvironmentId} id={remoteChildId} />);
  await vi.waitFor(() => expect(screen.getByTestId("relation-count")).toHaveTextContent("1"));
  expect(state.healthCalls).toBe(1);
  expect(state.relationCalls).toBe(1);
  expect(state.relationInputs[0]).toMatchObject({
    environmentId: localEnvironmentId,
    threadId: remoteChildId,
    threadEnvironmentId: remoteEnvironmentId,
  });
});

it("does not request relations when sidecar health is unavailable", async () => {
  setup();
  state.health = null;
  await using screen = await render(<Probe />);
  await vi.waitFor(() => expect(state.healthCalls).toBe(1));
  expect(screen.getByTestId("relation-count")).toHaveTextContent("0");
  expect(state.relationCalls).toBe(0);
});

it("does not request relations when sidecar health names another environment", async () => {
  setup();
  state.health = {
    ok: true,
    pid: 1,
    uptimeMs: 1,
    localEnvironmentId: "other-env",
  };
  await using screen = await render(<Probe />);
  await vi.waitFor(() => expect(state.healthCalls).toBe(1));
  expect(screen.getByTestId("relation-count")).toHaveTextContent("0");
  expect(state.relationCalls).toBe(0);
});

it("renders relations after a matching local health answer", async () => {
  setup();
  await using screen = await render(<Probe />);
  await vi.waitFor(() => expect(screen.getByTestId("relation-count")).toHaveTextContent("1"));
  expect(state.healthCalls).toBe(1);
  expect(state.relationCalls).toBe(1);
  expect(state.relationInputs[0]?.threadEnvironmentId).toBeUndefined();
});

it("fails silently when the relation request fails", async () => {
  setup();
  state.reject = true;
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  await using screen = await render(<Probe />);
  await vi.waitFor(() => expect(state.relationCalls).toBe(1));
  expect(screen.getByTestId("relation-count")).toHaveTextContent("0");
  expect(error).not.toHaveBeenCalled();
  error.mockRestore();
});
