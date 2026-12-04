import assert from "node:assert/strict";
import fs from "node:fs/promises";
import type { Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { LocalEnvironmentResolver, SessionAuthenticator } from "../src/auth.ts";
import type { SidecarConfig } from "../src/config.ts";
import {
  HostDiskService,
  type HostDiskServiceLike,
  type StatFsLike,
} from "../src/host-disk/service.ts";
import { createServer } from "../src/server.ts";
import type { Installer } from "../src/skills/installer.ts";
import type { SkillsShService } from "../src/skills/skills-sh.ts";
import type { ThreadLaunchRelationReader } from "../src/state/ThreadLaunchRelations.ts";
import { deferred, jsonResponse, recordingFetch } from "./helpers.ts";

const GiB = 1024 ** 3;

function makeStats(freeGiB: number, totalGiB: number, blockSize = 4096): StatFsLike {
  return {
    bsize: blockSize,
    bavail: Math.round((freeGiB * GiB) / blockSize),
    blocks: Math.round((totalGiB * GiB) / blockSize),
  };
}

function makeConfig(overrides: Partial<SidecarConfig> = {}): SidecarConfig {
  return {
    host: "127.0.0.1",
    port: 0,
    t3ServerOrigin: "http://127.0.0.1:5733",
    t3StateDir: "/tmp/t3/userdata",
    t3DatabasePath: "/tmp/t3/userdata/statev2.sqlite",
    workbenchDataDir: "/tmp/workbench",
    homeDir: "/tmp/home",
    magpieBaseUrl: "http://127.0.0.1:3881",
    magpieWebKey: null,
    magpieConfigDir: "/tmp/magpie",
    magpieLibraryDir: "/tmp/magpie/library",
    allowedOrigins: [],
    trustedProxyProto: false,
    githubToken: null,
    geminiTestOrigin: null,
    fetchTimeoutMs: 5000,
    ...overrides,
  };
}

async function withHostDiskServer(
  options: {
    readonly environmentId?: string;
    readonly authenticated?: boolean;
    readonly permissions?: ReadonlyArray<string> | null;
    readonly hostDisk?: HostDiskServiceLike;
    readonly config?: Partial<SidecarConfig>;
  },
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "workbench-host-disk-"));
  const stateDir = path.join(tempDir, "userdata");
  await fs.mkdir(stateDir, { recursive: true });
  const config = makeConfig({
    t3StateDir: stateDir,
    t3DatabasePath: path.join(stateDir, "statev2.sqlite"),
    homeDir: tempDir,
    ...options.config,
  });
  const environmentId = options.environmentId ?? "env-local";
  const environmentFetch = recordingFetch(() => jsonResponse({ environmentId }));
  const authFetch = recordingFetch(() =>
    jsonResponse({
      authenticated: options.authenticated !== false,
      ...(options.permissions === null
        ? {}
        : { permissions: options.permissions ?? ["orchestration:read"] }),
    }),
  );
  const server: Server = createServer({
    config,
    skills: {} as SkillsShService,
    installer: {} as Installer,
    auth: new SessionAuthenticator({
      origin: config.t3ServerOrigin,
      fetchImpl: authFetch.fetch,
    }),
    localEnvironment: new LocalEnvironmentResolver({
      origin: config.t3ServerOrigin,
      fetchImpl: environmentFetch.fetch,
      cacheTtlMs: 10,
    }),
    threadLaunchRelations: {} as ThreadLaunchRelationReader,
    ...(options.hostDisk === undefined ? {} : { hostDisk: options.hostDisk }),
    now: () => 5000,
    startedAt: 1000,
    pid: 1234,
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  try {
    await run(`http://127.0.0.1:${String(port)}`);
  } finally {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    await fs.rm(tempDir, { recursive: true, force: true });
  }
}

describe("HostDiskService", () => {
  it("computes freeBytes and totalBytes from statfs and picks the lowest free-ratio volume", async () => {
    const calls: string[] = [];
    const service = new HostDiskService({
      t3StateDir: "/srv/.t3/userdata",
      homeDir: "/srv",
      now: () => 10_000,
      statfs: async (targetPath) => {
        calls.push(targetPath);
        if (targetPath === "/srv/.t3/userdata") {
          // 50% free (50 GiB / 100 GiB)
          return makeStats(50, 100);
        }
        if (targetPath === "/srv/.t3/worktrees") {
          // 10% free (40 GiB / 400 GiB) — lower free ratio even though absolute free is close
          return makeStats(40, 400);
        }
        throw new Error(`unexpected path: ${targetPath}`);
      },
    });

    const result = await service.getDisk();
    assert.deepEqual(calls.toSorted(), ["/srv/.t3/userdata", "/srv/.t3/worktrees"]);
    assert.deepEqual(result, {
      freeBytes: 40 * GiB,
      totalBytes: 400 * GiB,
      sampledAt: 10_000,
    });
  });

  it("skips missing primary directories and falls back to homeDir or / when both are absent", async () => {
    const calls: string[] = [];
    const service = new HostDiskService({
      t3StateDir: "/missing/.t3/userdata",
      homeDir: "/missing/home",
      now: () => 20_000,
      statfs: async (targetPath) => {
        calls.push(targetPath);
        if (targetPath === "/") {
          return { bsize: 4096n, bavail: 1000n, blocks: 4000n };
        }
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      },
    });

    const result = await service.getDisk();
    assert.deepEqual(calls, [
      "/missing/.t3/userdata",
      "/missing/.t3/worktrees",
      "/missing/home",
      "/",
    ]);
    assert.deepEqual(result, {
      freeBytes: 4096 * 1000,
      totalBytes: 4096 * 4000,
      sampledAt: 20_000,
    });
  });

  it("filters non-positive or invalid statfs values and degrades to null on total failure", async () => {
    const service = new HostDiskService({
      t3StateDir: "/bad/.t3/userdata",
      homeDir: "/bad/home",
      now: () => 30_000,
      statfs: async (targetPath) => {
        if (targetPath === "/bad/.t3/userdata") {
          return { bsize: 0, bavail: 10, blocks: 100 };
        }
        if (targetPath === "/bad/.t3/worktrees") {
          return { bsize: 4096, bavail: -5, blocks: 100 };
        }
        if (targetPath === "/bad/home") {
          return { bsize: Number.NaN, bavail: 10, blocks: 100 };
        }
        throw new Error("EACCES");
      },
    });

    const result = await service.getDisk();
    assert.deepEqual(result, {
      freeBytes: null,
      totalBytes: null,
      sampledAt: 30_000,
    });
  });

  it("caches results for 10s, deduplicates concurrent calls, and refreshes after TTL expires", async () => {
    let clock = 1_000;
    let statCalls = 0;
    let gate = deferred<StatFsLike>();

    const service = new HostDiskService({
      t3StateDir: "/cache/.t3/userdata",
      homeDir: "/cache",
      ttlMs: 10_000,
      now: () => clock,
      statfs: async (targetPath) => {
        if (targetPath === "/cache/.t3/worktrees") {
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        }
        statCalls += 1;
        return gate.promise;
      },
    });

    const first = service.getDisk();
    const second = service.getDisk();
    assert.equal(statCalls, 1);

    gate.resolve(makeStats(20, 100));
    const [r1, r2] = await Promise.all([first, second]);
    assert.deepEqual(r1, { freeBytes: 20 * GiB, totalBytes: 100 * GiB, sampledAt: 1_000 });
    assert.deepEqual(r2, r1);

    // Within 10s TTL: cache hit, no extra statfs calls
    clock = 10_999;
    const cached = await service.getDisk();
    assert.equal(statCalls, 1);
    assert.deepEqual(cached, r1);

    // At 10s boundary: expired, triggers fresh statfs
    clock = 11_000;
    gate = deferred<StatFsLike>();
    const refreshedPromise = service.getDisk();
    assert.equal(statCalls, 2);
    gate.resolve(makeStats(15, 100));
    const refreshed = await refreshedPromise;
    assert.deepEqual(refreshed, { freeBytes: 15 * GiB, totalBytes: 100 * GiB, sampledAt: 11_000 });
  });
});

describe("GET /api/workbench/host-disk route", () => {
  it("rejects non-GET with 405", async () => {
    await withHostDiskServer({}, async (baseUrl) => {
      const response = await fetch(`${baseUrl}/api/workbench/host-disk?environmentId=env-local`, {
        method: "POST",
        headers: {
          cookie: "t3_session=ok",
          origin: baseUrl,
        },
      });
      assert.equal(response.status, 405);
    });
  });

  it("requires authenticated session with orchestration:read scope", async () => {
    await withHostDiskServer({ authenticated: false }, async (baseUrl) => {
      const response = await fetch(`${baseUrl}/api/workbench/host-disk?environmentId=env-local`, {
        headers: { cookie: "t3_session=bad" },
      });
      assert.equal(response.status, 401);
    });

    await withHostDiskServer({ permissions: ["source-control:write"] }, async (baseUrl) => {
      const response = await fetch(`${baseUrl}/api/workbench/host-disk?environmentId=env-local`, {
        headers: { cookie: "t3_session=limited" },
      });
      assert.equal(response.status, 403);
    });
  });

  it("requires environmentId and refuses remote environments", async () => {
    await withHostDiskServer({ environmentId: "env-local" }, async (baseUrl) => {
      const missing = await fetch(`${baseUrl}/api/workbench/host-disk`, {
        headers: { cookie: "t3_session=ok" },
      });
      assert.equal(missing.status, 400);

      const remote = await fetch(`${baseUrl}/api/workbench/host-disk?environmentId=env-remote`, {
        headers: { cookie: "t3_session=ok" },
      });
      assert.equal(remote.status, 400);
      const body = (await remote.json()) as { error?: { code?: string } };
      assert.equal(body.error?.code, "not_local_environment");
    });
  });

  it("returns 200 with disk snapshot for local environment and works with default config service", async () => {
    await withHostDiskServer(
      {
        environmentId: "env-local",
        hostDisk: {
          getDisk: async () => ({
            freeBytes: 12 * GiB,
            totalBytes: 80 * GiB,
            sampledAt: 5000,
          }),
        },
      },
      async (baseUrl) => {
        const response = await fetch(`${baseUrl}/api/workbench/host-disk?environmentId=env-local`, {
          headers: { cookie: "t3_session=ok" },
        });
        assert.equal(response.status, 200);
        const body = await response.json();
        assert.deepEqual(body, {
          ok: true,
          data: {
            freeBytes: 12 * GiB,
            totalBytes: 80 * GiB,
            sampledAt: 5000,
          },
        });
      },
    );

    // Default HostDiskService constructed from config when not explicitly injected
    await withHostDiskServer({ environmentId: "env-local" }, async (baseUrl) => {
      const response = await fetch(`${baseUrl}/api/workbench/host-disk?environmentId=env-local`, {
        headers: { cookie: "t3_session=ok" },
      });
      assert.equal(response.status, 200);
      const body = (await response.json()) as {
        ok: boolean;
        data: { freeBytes: number | null; totalBytes: number | null; sampledAt: number };
      };
      assert.equal(body.ok, true);
      assert.equal(typeof body.data.sampledAt, "number");
      assert.ok(body.data.totalBytes === null || body.data.totalBytes > 0);
    });
  });
});
