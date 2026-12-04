import { EnvironmentId, type HostResourcesSnapshot } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { resetWorkbenchHostDiskCache } from "../../custom/host-disk/useWorkbenchHostDisk";
import { resetWorkbenchHealthCache } from "../../custom/skill-search/api";
import { ThreadDetailsMachineLoad } from "./ThreadDetailsMachineLoad";

const environmentId = EnvironmentId.make("studio");
const state = vi.hoisted(() => ({
  phase: "connected",
  sample: null as unknown,
  presentationsAtom: Symbol("presentationsAtom"),
  resourcesAtom: Symbol("resourcesAtom"),
}));
vi.mock("../../state/presentation", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../state/presentation")>();
  return {
    ...actual,
    environmentPresentations: {
      ...actual.environmentPresentations,
      presentationsAtom: state.presentationsAtom,
    },
  };
});
vi.mock("../../state/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../state/server")>();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      liveHostResources: () => state.resourcesAtom,
    },
  };
});
vi.mock("../../state/entities", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/entities")>()),
  useServerConfigs: () => new Map(),
}));
vi.mock("@effect/atom-react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@effect/atom-react")>();
  return {
    ...actual,
    useAtomValue: (atom: unknown, select?: (value: unknown) => unknown) => {
      if (atom === state.resourcesAtom) {
        return state.sample === null
          ? { _tag: "Initial", waiting: true }
          : { _tag: "Success", value: state.sample, waiting: false };
      }
      if (atom === state.presentationsAtom) {
        const presentations = new Map([[environmentId, { connection: { phase: state.phase } }]]);
        return select ? select(presentations) : presentations;
      }
      return (actual.useAtomValue as (...args: ReadonlyArray<unknown>) => unknown)(atom, select);
    },
  };
});

const GiB = 1024 ** 3;
const sample = (
  cpuUtilization: number,
  extra?: Partial<Pick<HostResourcesSnapshot, "diskFreeBytes" | "diskTotalBytes">>,
) =>
  ({
    sampledAt: 1,
    cpuUtilization,
    cpuCount: 8,
    totalMemoryBytes: 16 * GiB,
    availableMemoryBytes: 8 * GiB,
    ...extra,
  }) as HostResourcesSnapshot;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function requestUrl(input: string | URL | Request): string {
  return typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
}

function stubWorkbenchFetch(impl: typeof fetch) {
  resetWorkbenchHealthCache();
  resetWorkbenchHostDiskCache();
  const fetchMock = vi.fn<typeof fetch>(impl);
  vi.stubGlobal("fetch", fetchMock);
  return {
    fetchMock,
    [Symbol.dispose]() {
      vi.unstubAllGlobals();
      resetWorkbenchHealthCache();
      resetWorkbenchHostDiskCache();
    },
  };
}

describe("ThreadDetailsMachineLoad", () => {
  it("hides the sample held across a reconnect until a fresh one arrives", async () => {
    resetWorkbenchHealthCache();
    resetWorkbenchHostDiskCache();
    state.phase = "connected";
    state.sample = sample(0.42);
    await using screen = await render(<ThreadDetailsMachineLoad environmentId={environmentId} />);
    expect(screen.container.textContent).toContain("42%");

    state.phase = "backoff";
    await screen.rerender(<ThreadDetailsMachineLoad environmentId={environmentId} />);
    expect(screen.container.textContent).toBe("");

    // Reconnected, but the refresh has not answered yet: the query still holds the old sample.
    state.phase = "connected";
    await screen.rerender(<ThreadDetailsMachineLoad environmentId={environmentId} />);
    expect(screen.container.textContent).toBe("");

    state.sample = sample(0.17);
    await screen.rerender(<ThreadDetailsMachineLoad environmentId={environmentId} />);
    expect(screen.container.textContent).toContain("17%");
  });

  it("falls back to local sidecar host-disk when server snapshot omits disk fields", async () => {
    using stub = stubWorkbenchFetch(async (input) => {
      const url = requestUrl(input);
      if (url === "/api/workbench/health") {
        return jsonResponse({
          ok: true,
          pid: 1234,
          uptimeMs: 5000,
          localEnvironmentId: environmentId,
        });
      }
      if (url === `/api/workbench/host-disk?environmentId=${environmentId}`) {
        return jsonResponse({
          ok: true,
          data: {
            freeBytes: 40 * GiB,
            totalBytes: 200 * GiB,
            sampledAt: 1000,
          },
        });
      }
      return new Response(null, { status: 404 });
    });

    state.phase = "connected";
    state.sample = sample(0.25);
    await using screen = await render(<ThreadDetailsMachineLoad environmentId={environmentId} />);

    await vi.waitFor(() => {
      expect(screen.container.textContent).toContain("Disk");
      expect(screen.container.textContent).toContain("160 GB / 200 GB");
    });
    expect(
      stub.fetchMock.mock.calls.some(([input]) =>
        requestUrl(input).includes("/api/workbench/host-disk"),
      ),
    ).toBe(true);
  });

  it("prefers server disk fields and skips requesting sidecar host-disk", async () => {
    using stub = stubWorkbenchFetch(async () => {
      return jsonResponse({
        ok: true,
        pid: 1234,
        uptimeMs: 5000,
        localEnvironmentId: environmentId,
      });
    });

    state.phase = "connected";
    state.sample = sample(0.3, {
      diskFreeBytes: 120 * GiB,
      diskTotalBytes: 500 * GiB,
    });
    await using screen = await render(<ThreadDetailsMachineLoad environmentId={environmentId} />);

    expect(screen.container.textContent).toContain("Disk");
    expect(screen.container.textContent).toContain("380 GB / 500 GB");
    await Promise.resolve();
    expect(
      stub.fetchMock.mock.calls.some(([input]) =>
        requestUrl(input).includes("/api/workbench/host-disk"),
      ),
    ).toBe(false);
  });

  it("does not display local sidecar disk for a remote environment", async () => {
    using stub = stubWorkbenchFetch(async (input) => {
      const url = requestUrl(input);
      if (url === "/api/workbench/health") {
        return jsonResponse({
          ok: true,
          pid: 1234,
          uptimeMs: 5000,
          localEnvironmentId: "other-local-machine",
        });
      }
      return jsonResponse({
        ok: true,
        data: {
          freeBytes: 40 * GiB,
          totalBytes: 200 * GiB,
          sampledAt: 1000,
        },
      });
    });

    state.phase = "connected";
    state.sample = sample(0.5);
    await using screen = await render(<ThreadDetailsMachineLoad environmentId={environmentId} />);

    await vi.waitFor(() => {
      expect(
        stub.fetchMock.mock.calls.some(([input]) => requestUrl(input) === "/api/workbench/health"),
      ).toBe(true);
    });
    await Promise.resolve();
    expect(screen.container.textContent).not.toContain("Disk");
    expect(
      stub.fetchMock.mock.calls.some(([input]) =>
        requestUrl(input).includes("/api/workbench/host-disk"),
      ),
    ).toBe(false);
  });
});
