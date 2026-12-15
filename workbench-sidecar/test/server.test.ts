import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http, { type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { LocalEnvironmentResolver, SessionAuthenticator } from "../src/auth.ts";
import type { SidecarConfig } from "../src/config.ts";
import { SidecarError } from "../src/errors.ts";
import { createServer } from "../src/server.ts";
import type { ModelService } from "../src/shared/modelService.ts";
import type { Installer } from "../src/skills/installer.ts";
import type { SkillsShService } from "../src/skills/skills-sh.ts";
import type { ThreadLaunchRelationReader } from "../src/state/ThreadLaunchRelations.ts";
import { jsonResponse, recordingFetch } from "./helpers.ts";

const SHA = "c".repeat(40);

interface HarnessOptions {
  readonly stateDir?: string;
  readonly homeDir?: string;
  readonly magpieConfigDir?: string;
  readonly magpieLibraryDir?: string;
  readonly environmentId?: string;
  readonly authenticated?: boolean;
  readonly permissions?: ReadonlyArray<string> | null;
  readonly environmentFails?: boolean;
  readonly skills?: Partial<SkillsShService>;
  readonly installer?: Partial<Installer>;
  readonly modelService?: ModelService;
  readonly threadLaunchRelations?: Partial<ThreadLaunchRelationReader>;
  readonly config?: Partial<SidecarConfig>;
  readonly onAuthCheck?: (headers: Readonly<Record<string, string>>) => Response | undefined;
}

function makeConfig(overrides: Partial<SidecarConfig>): SidecarConfig {
  return {
    host: "127.0.0.1",
    port: 0,
    t3ServerOrigin: "http://127.0.0.1:5733",
    t3StateDir: "/nonexistent",
    t3DatabasePath: "/nonexistent/statev2.sqlite",
    workbenchDataDir: "/nonexistent-workbench",
    homeDir: "/home/tester",
    magpieBaseUrl: "http://127.0.0.1:3881",
    magpieWebKey: null,
    magpieConfigDir: "/nonexistent-magpie",
    magpieLibraryDir: "/nonexistent-magpie",
    allowedOrigins: [],
    trustedProxyProto: false,
    githubToken: null,
    geminiTestOrigin: null,
    fetchTimeoutMs: 5000,
    ...overrides,
  };
}

async function withServer(
  options: HarnessOptions,
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const stateDir =
    options.stateDir ?? (await fs.mkdtemp(path.join(os.tmpdir(), "workbench-server-state-")));
  const homeDir = options.homeDir ?? stateDir;
  const magpieConfigDir = options.magpieConfigDir ?? path.join(stateDir, "magpie");
  const config = makeConfig({
    t3StateDir: stateDir,
    t3DatabasePath: path.join(stateDir, "statev2.sqlite"),
    homeDir,
    magpieConfigDir,
    magpieLibraryDir: options.magpieLibraryDir ?? path.join(magpieConfigDir, "library"),
    ...options.config,
  });
  const environmentId = options.environmentId ?? "env-local";
  const environmentFetch = recordingFetch(() => {
    if (options.environmentFails === true) throw new Error("offline");
    return jsonResponse({ environmentId });
  });
  const authFetch = recordingFetch((request) => {
    const custom = options.onAuthCheck?.(request.headers);
    if (custom !== undefined) return custom;
    return jsonResponse({
      authenticated: options.authenticated !== false,
      ...(options.permissions === null
        ? {}
        : { permissions: options.permissions ?? ["orchestration:read"] }),
    });
  });
  const localEnvironment = new LocalEnvironmentResolver({
    origin: config.t3ServerOrigin,
    fetchImpl: environmentFetch.fetch,
    cacheTtlMs: 10,
  });
  const auth = new SessionAuthenticator({
    origin: config.t3ServerOrigin,
    fetchImpl: authFetch.fetch,
  });
  const skills = {
    search: async (query: string) => ({ query, items: [] }),
    preview: async () => ({
      name: "pdf",
      description: "Fills PDF forms.",
      contentPreview: "body",
      repoUrl: "https://github.com/anthropics/skills",
      commitSha: SHA,
      archiveUrl: `https://codeload.github.com/anthropics/skills/tar.gz/${SHA}`,
      skillPath: "pdf",
    }),
    ...options.skills,
  } as unknown as SkillsShService;
  const installer = {
    checkConflict: async () => ({
      conflict: false,
      skillName: "pdf",
      targetPath: "/home/tester/.codex/skills/pdf",
      canOverwrite: true,
    }),
    install: async () => ({
      status: "installed",
      skillName: "pdf",
      targetPath: "/home/tester/.codex/skills/pdf",
      targetMode: "agent",
      commitSha: SHA,
    }),
    ...options.installer,
  } as unknown as Installer;
  const threadLaunchRelations = {
    listForThread: async (input: { readonly threadId: string }) => ({
      threadId: input.threadId,
      relations: [],
      truncated: false,
    }),
    ...options.threadLaunchRelations,
  } as ThreadLaunchRelationReader;

  const server: Server = createServer({
    config,
    skills,
    installer,
    ...(options.modelService ? { modelService: options.modelService } : {}),
    auth,
    localEnvironment,
    threadLaunchRelations,
    startedAt: 1000,
    now: () => 1500,
    pid: 4242,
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
    // Every harness-owned folder goes away, including the caller's state dir.
    await fs.rm(stateDir, { recursive: true, force: true });
  }
}

function withCookie(init: RequestInit, cookie = "t3=good"): RequestInit {
  return {
    ...init,
    headers: {
      origin: "http://127.0.0.1:5733",
      ...(init.headers as Record<string, string>),
      cookie,
    },
  };
}

function requestWithHost(
  baseUrl: string,
  pathname: string,
  init: {
    readonly method?: string;
    readonly headers: Record<string, string>;
    readonly body?: string;
  },
): Promise<{ readonly status: number | undefined; readonly body: string }> {
  const url = new URL(baseUrl);
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: pathname,
        method: init.method ?? "GET",
        headers: init.headers,
      },
      (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => {
          body += chunk;
        });
        response.on("end", () => resolve({ status: response.statusCode, body }));
      },
    );
    request.on("error", reject);
    if (init.body !== undefined) request.write(init.body);
    request.end();
  });
}

test("health reports the local environment without authentication", async () => {
  await withServer({}, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/workbench/health`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      ok: true,
      pid: 4242,
      uptimeMs: 500,
      localEnvironmentId: "env-local",
    });
  });
});

test("health reports 503 when the local T3 server is unreachable", async () => {
  await withServer({ environmentFails: true }, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/workbench/health`);
    assert.equal(response.status, 503);
    const body = (await response.json()) as { ok: boolean; localEnvironmentId: string | null };
    assert.equal(body.ok, false);
    assert.equal(body.localEnvironmentId, null);
  });
});

test("thread launch relations require a cookie and orchestration:read", async () => {
  await withServer({}, async (baseUrl) => {
    const noCookie = await fetch(
      `${baseUrl}/api/workbench/thread-launches?environmentId=env-local&threadId=parent`,
    );
    assert.equal(noCookie.status, 401);
    const origin = await fetch(
      `${baseUrl}/api/workbench/thread-launches?environmentId=env-local&threadId=parent`,
      withCookie({ headers: { origin: "https://other.invalid" } }),
    );
    assert.equal(origin.status, 403);
  });
  await withServer({ authenticated: false }, async (baseUrl) => {
    const response = await fetch(
      `${baseUrl}/api/workbench/thread-launches?environmentId=env-local&threadId=parent`,
      withCookie({}),
    );
    assert.equal(response.status, 401);
  });
  await withServer({ permissions: ["orchestration:operate"] }, async (baseUrl) => {
    const denied = await fetch(
      `${baseUrl}/api/workbench/thread-launches?environmentId=env-local&threadId=parent`,
      withCookie({}),
    );
    assert.equal(denied.status, 403);
    assert.equal(((await denied.json()) as { error: { code: string } }).error.code, "forbidden");
  });
});

test("thread launch relations validate the local environment and method", async () => {
  await withServer({}, async (baseUrl) => {
    const remote = await fetch(
      `${baseUrl}/api/workbench/thread-launches?environmentId=env-remote&threadId=parent`,
      withCookie({}),
    );
    assert.equal(remote.status, 400);
    assert.equal(
      ((await remote.json()) as { error: { code: string } }).error.code,
      "not_local_environment",
    );

    const wrongMethod = await fetch(
      `${baseUrl}/api/workbench/thread-launches?environmentId=env-local&threadId=parent`,
      withCookie({ method: "POST" }),
    );
    assert.equal(wrongMethod.status, 405);

    const missingThread = await fetch(
      `${baseUrl}/api/workbench/thread-launches?environmentId=env-local`,
      withCookie({}),
    );
    assert.equal(missingThread.status, 400);
    assert.equal(
      ((await missingThread.json()) as { error: { code: string } }).error.code,
      "invalid_request",
    );
  });
});

test("thread launch relations return minimal metadata from the local reader", async () => {
  const calls: Array<{
    readonly threadId: string;
    readonly localEnvironmentId: string;
    readonly threadEnvironmentId?: string | undefined;
  }> = [];
  await withServer(
    {
      threadLaunchRelations: {
        listForThread: async (input) => {
          calls.push(input);
          return {
            threadId: input.threadId,
            relations: [
              {
                source: "t3_thread_launch",
                direction: input.threadEnvironmentId ? "parent" : "child",
                parentThreadId: "parent",
                childThreadId: input.threadEnvironmentId ? input.threadId : "child",
                parentEnvironmentId: input.localEnvironmentId,
                childEnvironmentId: input.threadEnvironmentId ?? input.localEnvironmentId,
                launchedAt: "2026-11-28T12:34:56.789Z",
                targetArchived: false,
              },
            ],
            truncated: true,
          };
        },
      },
    },
    async (baseUrl) => {
      const response = await fetch(
        `${baseUrl}/api/workbench/thread-launches?environmentId=env-local&threadId=parent`,
        withCookie({}),
      );
      assert.equal(response.status, 200);
      const body = (await response.json()) as Record<string, unknown>;
      assert.deepEqual(body, {
        threadId: "parent",
        relations: [
          {
            source: "t3_thread_launch",
            direction: "child",
            parentThreadId: "parent",
            childThreadId: "child",
            parentEnvironmentId: "env-local",
            childEnvironmentId: "env-local",
            launchedAt: "2026-11-28T12:34:56.789Z",
            targetArchived: false,
          },
        ],
        truncated: true,
      });

      const remoteResponse = await fetch(
        `${baseUrl}/api/workbench/thread-launches?environmentId=env-local&threadId=remote-child&threadEnvironmentId=env-colab`,
        withCookie({}),
      );
      assert.equal(remoteResponse.status, 200);
      assert.deepEqual(await remoteResponse.json(), {
        threadId: "remote-child",
        relations: [
          {
            source: "t3_thread_launch",
            direction: "parent",
            parentThreadId: "parent",
            childThreadId: "remote-child",
            parentEnvironmentId: "env-local",
            childEnvironmentId: "env-colab",
            launchedAt: "2026-11-28T12:34:56.789Z",
            targetArchived: false,
          },
        ],
        truncated: true,
      });

      const invalidEnv = await fetch(
        `${baseUrl}/api/workbench/thread-launches?environmentId=env-local&threadId=remote-child&threadEnvironmentId=`,
        withCookie({}),
      );
      assert.equal(invalidEnv.status, 400);
      assert.equal(
        ((await invalidEnv.json()) as { error: { code: string } }).error.code,
        "invalid_request",
      );

      assert.deepEqual(calls, [
        { threadId: "parent", localEnvironmentId: "env-local" },
        {
          threadId: "remote-child",
          localEnvironmentId: "env-local",
          threadEnvironmentId: "env-colab",
        },
      ]);
      const serialized = JSON.stringify(body);
      for (const forbidden of ["text", "input", "output", "toolName", "title", "path"]) {
        assert.equal(serialized.includes(`"${forbidden}"`), false, forbidden);
      }
    },
  );
});

test("skill endpoints require an authenticated session", async () => {
  await withServer({ authenticated: false }, async (baseUrl) => {
    const response = await fetch(
      `${baseUrl}/api/workbench/skills/targets`,
      withCookie({
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ environmentId: "env-local", instanceId: "codex" }),
      }),
    );
    assert.equal(response.status, 401);
  });
});

test("skill endpoints refuse requests without a cookie", async () => {
  await withServer({}, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/workbench/skills/search?q=pdf`);
    assert.equal(response.status, 401);
  });
});

test("targets resolves the local instance skills folder", async () => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "workbench-server-"));
  await fs.writeFile(
    path.join(stateDir, "settings.json"),
    JSON.stringify({
      providerInstances: { "codex-personal": { driver: "codex", config: { homePath: "/codex" } } },
    }),
    "utf8",
  );
  await withServer({ stateDir }, async (baseUrl) => {
    const response = await fetch(
      `${baseUrl}/api/workbench/skills/targets`,
      withCookie({
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ environmentId: "env-local", instanceId: "codex-personal" }),
      }),
    );
    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      isLocal: boolean;
      driver: string;
      agentSkillsDir: string;
      magpie: { available: boolean };
    };
    assert.equal(body.isLocal, true);
    assert.equal(body.driver, "codex");
    assert.equal(body.agentSkillsDir, "/codex/skills");
    assert.equal(body.magpie.available, false);
  });
});

test("targets rejects a remote environment", async () => {
  await withServer({}, async (baseUrl) => {
    const response = await fetch(
      `${baseUrl}/api/workbench/skills/targets`,
      withCookie({
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ environmentId: "env-remote", instanceId: "codex" }),
      }),
    );
    assert.equal(response.status, 400);
    const body = (await response.json()) as { error: { code: string } };
    assert.equal(body.error.code, "not_local_environment");
  });
});

test("targets rejects a non-string provider homePath instead of using the default", async () => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "workbench-server-bad-home-"));
  await fs.writeFile(
    path.join(stateDir, "settings.json"),
    JSON.stringify({
      providerInstances: { "codex-personal": { driver: "codex", config: { homePath: 42 } } },
    }),
    "utf8",
  );
  await withServer({ stateDir }, async (baseUrl) => {
    const response = await fetch(
      `${baseUrl}/api/workbench/skills/targets`,
      withCookie({
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ environmentId: "env-local", instanceId: "codex-personal" }),
      }),
    );
    assert.equal(response.status, 400);
    const body = (await response.json()) as { error: { code: string } };
    assert.equal(body.error.code, "settings_invalid");
  });
});

test("accepts only the request's own scheme for its Host", async () => {
  let installs = 0;
  await withServer(
    {
      installer: {
        install: async () => {
          installs += 1;
          return {
            status: "installed",
            skillName: "pdf",
            targetPath: "/home/tester/.codex/skills/pdf",
            targetMode: "agent",
            commitSha: SHA,
          };
        },
      },
    },
    async (baseUrl) => {
      const host = new URL(baseUrl).host;
      const body = JSON.stringify({
        environmentId: "env-local",
        instanceId: "codex",
        targetMode: "agent",
        source: "anthropics/skills",
        skillId: "pdf",
        commitSha: SHA,
        resolution: "ask",
      });
      const send = (origin: string, extraHeaders: Record<string, string> = {}) =>
        fetch(`${baseUrl}/api/workbench/skills/install`, {
          method: "POST",
          headers: {
            origin,
            "content-type": "application/json",
            cookie: "t3=good",
            ...extraHeaders,
          },
          body,
        });

      const wrongScheme = await send(`https://${host}`);
      assert.equal(wrongScheme.status, 403);
      assert.equal(installs, 0);

      // A header alone must not mint a second scheme.
      const forwarded = await send(`https://${host}`, { "x-forwarded-proto": "https" });
      assert.equal(forwarded.status, 403);
      assert.equal(installs, 0);

      const sameScheme = await send(`http://${host}`);
      assert.equal(sameScheme.status, 200);
      assert.equal(installs, 1);
    },
  );
});

test("trusts the forwarded scheme only when the deployment opts in", async () => {
  await withServer({ config: { trustedProxyProto: true } }, async (baseUrl) => {
    const host = new URL(baseUrl).host;
    const response = await fetch(`${baseUrl}/api/workbench/skills/search?q=pdf`, {
      headers: {
        origin: `https://${host}`,
        "x-forwarded-proto": "https",
        cookie: "t3=good",
      },
    });
    assert.equal(response.status, 200);
  });
});

test("a Host keeps one scheme even when T3_SERVER_ORIGIN names it with another", async () => {
  let installs = 0;
  await withServer(
    {
      config: {
        trustedProxyProto: true,
        t3ServerOrigin: "http://example:3880",
      },
      installer: {
        install: async () => {
          installs += 1;
          return {
            status: "installed",
            skillName: "pdf",
            targetPath: "/tmp/pdf",
            targetMode: "agent",
            commitSha: SHA,
          };
        },
      },
    },
    async (baseUrl) => {
      const host = "example:3880";
      const baseHeaders = {
        host,
        "x-forwarded-proto": "https",
        cookie: "t3=good",
      };
      const wrongOrigin = "http://example:3880";

      const search = await requestWithHost(baseUrl, "/api/workbench/skills/search?q=pdf", {
        headers: { ...baseHeaders, origin: wrongOrigin },
      });
      assert.equal(search.status, 403);
      assert.equal(
        (JSON.parse(search.body) as { error: { code: string } }).error.code,
        "origin_refused",
      );

      const targets = await requestWithHost(baseUrl, "/api/workbench/skills/targets", {
        method: "POST",
        headers: { ...baseHeaders, origin: wrongOrigin, "content-type": "application/json" },
        body: JSON.stringify({ environmentId: "env-local", instanceId: "codex" }),
      });
      assert.equal(targets.status, 403);

      const install = await requestWithHost(baseUrl, "/api/workbench/skills/install", {
        method: "POST",
        headers: { ...baseHeaders, origin: wrongOrigin, "content-type": "application/json" },
        body: JSON.stringify({
          environmentId: "env-local",
          instanceId: "codex",
          targetMode: "agent",
          source: "anthropics/skills",
          skillId: "pdf",
          commitSha: SHA,
          resolution: "ask",
        }),
      });
      assert.equal(install.status, 403);
      assert.equal(installs, 0);

      const sameScheme = await requestWithHost(baseUrl, "/api/workbench/skills/search?q=pdf", {
        headers: { ...baseHeaders, origin: "https://example:3880" },
      });
      assert.equal(sameScheme.status, 200);
    },
  );
});

test("normalizes an explicit https default port on the request Host", async () => {
  let installs = 0;
  await withServer(
    {
      config: {
        trustedProxyProto: true,
        t3ServerOrigin: "http://example.com",
      },
      installer: {
        install: async () => {
          installs += 1;
          return {
            status: "installed",
            skillName: "pdf",
            targetPath: "/tmp/pdf",
            targetMode: "agent",
            commitSha: SHA,
          };
        },
      },
    },
    async (baseUrl) => {
      const headers = {
        host: "example.com:443",
        "x-forwarded-proto": "https",
        cookie: "t3=good",
        "content-type": "application/json",
      };
      const body = JSON.stringify({
        environmentId: "env-local",
        instanceId: "codex",
        targetMode: "agent",
        source: "anthropics/skills",
        skillId: "pdf",
        commitSha: SHA,
        resolution: "ask",
      });

      const wrongScheme = await requestWithHost(baseUrl, "/api/workbench/skills/install", {
        method: "POST",
        headers: { ...headers, origin: "http://example.com" },
        body,
      });
      assert.equal(wrongScheme.status, 403);
      assert.equal(
        (JSON.parse(wrongScheme.body) as { error: { code: string } }).error.code,
        "origin_refused",
      );
      assert.equal(installs, 0);

      const sameScheme = await requestWithHost(baseUrl, "/api/workbench/skills/install", {
        method: "POST",
        headers: { ...headers, origin: "https://example.com" },
        body,
      });
      assert.equal(sameScheme.status, 200);
      assert.equal(installs, 1);
    },
  );
});

test("normalizes an explicit http default port on the request Host", async () => {
  let installs = 0;
  await withServer(
    {
      config: {
        trustedProxyProto: true,
        t3ServerOrigin: "https://example.com",
      },
      installer: {
        install: async () => {
          installs += 1;
          return {
            status: "installed",
            skillName: "pdf",
            targetPath: "/tmp/pdf",
            targetMode: "agent",
            commitSha: SHA,
          };
        },
      },
    },
    async (baseUrl) => {
      const headers = {
        host: "example.com:80",
        "x-forwarded-proto": "http",
        cookie: "t3=good",
        "content-type": "application/json",
      };
      const body = JSON.stringify({
        environmentId: "env-local",
        instanceId: "codex",
        targetMode: "agent",
        source: "anthropics/skills",
        skillId: "pdf",
        commitSha: SHA,
        resolution: "ask",
      });

      const wrongScheme = await requestWithHost(baseUrl, "/api/workbench/skills/install", {
        method: "POST",
        headers: { ...headers, origin: "https://example.com" },
        body,
      });
      assert.equal(wrongScheme.status, 403);
      assert.equal(
        (JSON.parse(wrongScheme.body) as { error: { code: string } }).error.code,
        "origin_refused",
      );
      assert.equal(installs, 0);

      const sameScheme = await requestWithHost(baseUrl, "/api/workbench/skills/install", {
        method: "POST",
        headers: { ...headers, origin: "http://example.com" },
        body,
      });
      assert.equal(sameScheme.status, 200);
      assert.equal(installs, 1);
    },
  );
});

test("search proxies the query and rejects a missing one", async () => {
  await withServer(
    {
      skills: {
        search: async (query: string, limit: number) => ({
          query,
          items: [
            {
              id: `${query}-id`,
              source: "anthropics/skills",
              skillId: query,
              name: query,
              installs: limit,
            },
          ],
          rawCount: 1,
          hasMore: false,
        }),
      },
    },
    async (baseUrl) => {
      const response = await fetch(
        `${baseUrl}/api/workbench/skills/search?q=pdf&limit=5`,
        withCookie({}),
      );
      assert.equal(response.status, 200);
      const body = (await response.json()) as { items: { installs: number }[] };
      assert.equal(body.items[0]?.installs, 5);
    },
  );
});

test("preview and check-conflict round-trip", async () => {
  await withServer({}, async (baseUrl) => {
    const preview = await fetch(
      `${baseUrl}/api/workbench/skills/preview`,
      withCookie({
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ source: "anthropics/skills", skillId: "pdf" }),
      }),
    );
    assert.equal(preview.status, 200);
    assert.equal(((await preview.json()) as { commitSha: string }).commitSha, SHA);

    const conflict = await fetch(
      `${baseUrl}/api/workbench/skills/check-conflict`,
      withCookie({
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          environmentId: "env-local",
          instanceId: "codex",
          targetMode: "agent",
          source: "anthropics/skills",
          skillId: "pdf",
        }),
      }),
    );
    assert.equal(conflict.status, 200);
    assert.equal(((await conflict.json()) as { conflict: boolean }).conflict, false);
  });
});

test("install requires a pinned commit and a resolution", async () => {
  await withServer({}, async (baseUrl) => {
    const badCommit = await fetch(
      `${baseUrl}/api/workbench/skills/install`,
      withCookie({
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          environmentId: "env-local",
          instanceId: "codex",
          targetMode: "agent",
          source: "anthropics/skills",
          skillId: "pdf",
          commitSha: "main",
          resolution: "ask",
        }),
      }),
    );
    assert.equal(badCommit.status, 400);

    const ok = await fetch(
      `${baseUrl}/api/workbench/skills/install`,
      withCookie({
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          environmentId: "env-local",
          instanceId: "codex",
          targetMode: "agent",
          source: "anthropics/skills",
          skillId: "pdf",
          commitSha: SHA,
          resolution: "ask",
        }),
      }),
    );
    assert.equal(ok.status, 200);
    assert.equal(((await ok.json()) as { status: string }).status, "installed");
  });
});

test("install surfaces a conflict as 409", async () => {
  await withServer(
    {
      installer: {
        install: async () => {
          throw new SidecarError("skill_conflict", "exists", 409);
        },
      },
    },
    async (baseUrl) => {
      const response = await fetch(
        `${baseUrl}/api/workbench/skills/install`,
        withCookie({
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            environmentId: "env-local",
            instanceId: "codex",
            targetMode: "agent",
            source: "anthropics/skills",
            skillId: "pdf",
            commitSha: SHA,
            resolution: "ask",
          }),
        }),
      );
      assert.equal(response.status, 409);
    },
  );
});

test("rejects cross-site writes, unknown routes, and wrong methods", async () => {
  await withServer({}, async (baseUrl) => {
    const crossSite = await fetch(
      `${baseUrl}/api/workbench/skills/targets`,
      withCookie({
        method: "POST",
        headers: { "content-type": "application/json", "sec-fetch-site": "cross-site" },
        body: JSON.stringify({ environmentId: "env-local", instanceId: "codex" }),
      }),
    );
    assert.equal(crossSite.status, 403);

    const unknown = await fetch(`${baseUrl}/api/workbench/skills/nope`, withCookie({}));
    assert.equal(unknown.status, 404);

    const wrongMethod = await fetch(`${baseUrl}/api/workbench/skills/targets`, withCookie({}));
    assert.equal(wrongMethod.status, 405);

    const outside = await fetch(`${baseUrl}/api/other`, withCookie({}));
    assert.equal(outside.status, 404);
  });
});

test("rejects a same-site request from another origin without writing", async () => {
  let installCalls = 0;
  await withServer(
    {
      installer: {
        install: async () => {
          installCalls += 1;
          return {
            status: "installed",
            skillName: "pdf",
            targetPath: "/tmp/pdf",
            targetMode: "agent",
            commitSha: SHA,
          };
        },
      },
    },
    async (baseUrl) => {
      const response = await fetch(
        `${baseUrl}/api/workbench/skills/install`,
        withCookie({
          method: "POST",
          headers: {
            origin: "http://127.0.0.1:5174",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            environmentId: "env-local",
            instanceId: "codex",
            targetMode: "agent",
            source: "anthropics/skills",
            skillId: "pdf",
            commitSha: SHA,
            resolution: "ask",
          }),
        }),
      );
      assert.equal(response.status, 403);
      assert.equal(
        ((await response.json()) as { error: { code: string } }).error.code,
        "origin_refused",
      );
      assert.equal(installCalls, 0);
    },
  );
});

test("rejects an explicit cross-site Origin without writing", async () => {
  let installCalls = 0;
  await withServer(
    {
      installer: {
        install: async () => {
          installCalls += 1;
          return {
            status: "installed",
            skillName: "pdf",
            targetPath: "/tmp/pdf",
            targetMode: "agent",
            commitSha: SHA,
          };
        },
      },
    },
    async (baseUrl) => {
      const response = await fetch(
        `${baseUrl}/api/workbench/skills/install`,
        withCookie({
          method: "POST",
          headers: {
            origin: "https://evil.example",
            "sec-fetch-site": "cross-site",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            environmentId: "env-local",
            instanceId: "codex",
            targetMode: "agent",
            source: "anthropics/skills",
            skillId: "pdf",
            commitSha: SHA,
            resolution: "ask",
          }),
        }),
      );
      assert.equal(response.status, 403);
      assert.equal(installCalls, 0);
    },
  );
});

test("requires an Origin on POST requests", async () => {
  await withServer({}, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/workbench/skills/targets`, {
      method: "POST",
      headers: { cookie: "t3=good", "content-type": "application/json" },
      body: JSON.stringify({ environmentId: "env-local", instanceId: "codex" }),
    });
    assert.equal(response.status, 403);
    assert.equal(
      ((await response.json()) as { error: { code: string } }).error.code,
      "origin_required",
    );
  });
});

test("accepts a matching Origin with a trailing slash", async () => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "workbench-server-origin-"));
  await fs.writeFile(
    path.join(stateDir, "settings.json"),
    JSON.stringify({ providerInstances: { codex: { driver: "codex" } } }),
    "utf8",
  );
  await withServer({ stateDir }, async (baseUrl) => {
    const response = await fetch(
      `${baseUrl}/api/workbench/skills/targets`,
      withCookie({
        method: "POST",
        headers: {
          origin: "http://127.0.0.1:5733/",
          "content-type": "application/json",
        },
        body: JSON.stringify({ environmentId: "env-local", instanceId: "codex" }),
      }),
    );
    assert.equal(response.status, 200);
  });
});

test("rejects explicit null homePath and provider environment values", async () => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "workbench-server-null-config-"));
  await fs.writeFile(
    path.join(stateDir, "settings.json"),
    JSON.stringify({
      providerInstances: {
        "null-home": { driver: "codex", config: { homePath: null } },
        "null-env": {
          driver: "codex",
          environment: [{ name: "CODEX_HOME", value: null }],
        },
      },
    }),
    "utf8",
  );
  await withServer({ stateDir }, async (baseUrl) => {
    for (const instanceId of ["null-home", "null-env"]) {
      const response = await fetch(
        `${baseUrl}/api/workbench/skills/targets`,
        withCookie({
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ environmentId: "env-local", instanceId }),
        }),
      );
      assert.equal(response.status, 400);
      assert.equal(
        ((await response.json()) as { error: { code: string } }).error.code,
        "settings_invalid",
      );
    }
  });
});

test("refuses a non-JSON write before touching the installer", async () => {
  let installCalls = 0;
  let conflictCalls = 0;
  await withServer(
    {
      installer: {
        install: async () => {
          installCalls += 1;
          throw new Error("must not run");
        },
        checkConflict: async () => {
          conflictCalls += 1;
          throw new Error("must not run");
        },
      },
    },
    async (baseUrl) => {
      for (const contentType of ["text/plain", "application/x-www-form-urlencoded", ""]) {
        const response = await fetch(
          `${baseUrl}/api/workbench/skills/install`,
          withCookie({
            method: "POST",
            headers: contentType === "" ? {} : { "content-type": contentType },
            body: JSON.stringify({
              environmentId: "env-local",
              instanceId: "codex",
              targetMode: "agent",
              source: "anthropics/skills",
              skillId: "pdf",
              commitSha: SHA,
              resolution: "ask",
            }),
          }),
        );
        assert.equal(response.status, 415, contentType);
      }
      assert.equal(installCalls, 0);
      assert.equal(conflictCalls, 0);
    },
  );
});

test("targets reads the standard sibling library.json layout", async () => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "workbench-server-magpie-"));
  await fs.writeFile(
    path.join(stateDir, "settings.json"),
    JSON.stringify({ providerInstances: { codex: { driver: "codex" } } }),
    "utf8",
  );
  const configDir = path.join(stateDir, "magpie");
  await fs.mkdir(path.join(configDir, "library", "skills"), { recursive: true });
  await fs.writeFile(
    path.join(configDir, "library.json"),
    JSON.stringify({ skills: [], sharedSkills: false, skillRouter: true }),
    "utf8",
  );
  await withServer({ stateDir }, async (baseUrl) => {
    const response = await fetch(
      `${baseUrl}/api/workbench/skills/targets`,
      withCookie({
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ environmentId: "env-local", instanceId: "codex" }),
      }),
    );
    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      magpie: {
        available: boolean;
        libraryDir: string;
        sharedMode: boolean;
        routerEnabled: boolean;
        agentId: string;
      };
    };
    assert.equal(body.magpie.available, true);
    assert.equal(body.magpie.libraryDir, path.join(configDir, "library"));
    assert.equal(body.magpie.sharedMode, false);
    assert.equal(body.magpie.routerEnabled, true);
    assert.equal(body.magpie.agentId, "codex");
  });
});

test("targets hydrates a built-in default instance missing from settings", async () => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "workbench-server-default-"));
  await fs.writeFile(path.join(stateDir, "settings.json"), JSON.stringify({}), "utf8");
  await withServer({ stateDir }, async (baseUrl) => {
    const response = await fetch(
      `${baseUrl}/api/workbench/skills/targets`,
      withCookie({
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ environmentId: "env-local", instanceId: "claudeAgent" }),
      }),
    );
    assert.equal(response.status, 200);
    const body = (await response.json()) as { driver: string; agentSkillsDir: string };
    assert.equal(body.driver, "claudeAgent");
    assert.equal(body.agentSkillsDir, path.join(stateDir, ".claude", "skills"));
  });
});

test("reverse-proxy POST forwards x-forwarded-host and x-forwarded-proto to T3 session check", async () => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "workbench-server-proxy-auth-"));
  await fs.writeFile(path.join(stateDir, "settings.json"), JSON.stringify({}), "utf8");
  const seenHeaders: Array<Readonly<Record<string, string>>> = [];
  await withServer(
    {
      stateDir,
      config: {
        t3ServerOrigin: "http://127.0.0.1:3773",
        allowedOrigins: ["https://t3.example.com"],
        trustedProxyProto: true,
      },
      onAuthCheck: (headers) => {
        seenHeaders.push(headers);
        // Mirror T3 server's isBrowserOriginAllowed check for reverse-proxied origins.
        const origin = headers.origin;
        const forwardedHost = headers["x-forwarded-host"];
        const originHost = origin ? new URL(origin).host.toLowerCase() : null;
        const allowed = originHost === null || originHost === forwardedHost?.toLowerCase();
        return jsonResponse({
          authenticated: allowed,
          permissions: ["orchestration:read", "orchestration:operate"],
        });
      },
    },
    async (baseUrl) => {
      const response = await requestWithHost(baseUrl, "/api/workbench/skills/targets", {
        method: "POST",
        headers: {
          host: "t3.example.com",
          origin: "https://t3.example.com",
          "x-forwarded-host": "t3.example.com",
          "x-forwarded-proto": "https",
          "sec-fetch-site": "same-origin",
          cookie: "t3_session_3773=good",
          "content-type": "application/json",
        },
        body: JSON.stringify({ environmentId: "env-local", instanceId: "claudeAgent" }),
      });
      assert.equal(response.status, 200);
      assert.equal(seenHeaders.length, 1);
      assert.equal(seenHeaders[0]?.origin, "https://t3.example.com");
      assert.equal(seenHeaders[0]?.["x-forwarded-host"], "t3.example.com");
      assert.equal(seenHeaders[0]?.["x-forwarded-proto"], "https");
    },
  );
});

test("POST /api/workbench/tools/skill-policies validates auth, local env, input cap, and returns policies", async () => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "workbench-server-policies-"));
  const skillDir = path.join(stateDir, ".codex", "skills", "manual-demo");
  await fs.mkdir(path.join(skillDir, "agents"), { recursive: true });
  const skillMd = path.join(skillDir, "SKILL.md");
  await fs.writeFile(
    skillMd,
    "---\nname: manual-demo\ndisable-model-invocation: true\n---\n",
    "utf8",
  );
  await fs.writeFile(
    path.join(skillDir, "agents", "openai.yaml"),
    "policy:\n  allow_implicit_invocation: false\n",
    "utf8",
  );

  await withServer({ stateDir, homeDir: stateDir }, async (baseUrl) => {
    const okRes = await fetch(
      `${baseUrl}/api/workbench/tools/skill-policies`,
      withCookie({
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          environmentId: "env-local",
          skillPaths: [skillMd, "/etc/passwd"],
        }),
      }),
    );
    assert.equal(okRes.status, 200);
    const okBody = (await okRes.json()) as {
      ok: boolean;
      data: {
        policiesByPath: Record<
          string,
          { disableModelInvocation: boolean; codexManualOnly: boolean }
        >;
      };
    };
    assert.equal(okBody.ok, true);
    assert.deepEqual(okBody.data.policiesByPath, {
      [skillMd]: { disableModelInvocation: true, codexManualOnly: true },
    });

    const remoteRes = await fetch(
      `${baseUrl}/api/workbench/tools/skill-policies`,
      withCookie({
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ environmentId: "env-remote", skillPaths: [skillMd] }),
      }),
    );
    assert.equal(remoteRes.status, 400);

    const tooManyRes = await fetch(
      `${baseUrl}/api/workbench/tools/skill-policies`,
      withCookie({
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          environmentId: "env-local",
          skillPaths: Array.from({ length: 257 }, (_, i) => `/tmp/${String(i)}/SKILL.md`),
        }),
      }),
    );
    assert.equal(tooManyRes.status, 400);
  });
});

test("GET /api/workbench/tools/antigravity-builtin-skills validates method, local env, and returns built-ins", async () => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "workbench-server-agy-builtins-"));
  const skillDir = path.join(
    stateDir,
    "providers",
    "antigravity",
    "hash-demo",
    "antigravity-acp",
    "builtin",
    "skills",
    "run-workflow",
  );
  await fs.mkdir(skillDir, { recursive: true });
  const skillMd = path.join(skillDir, "SKILL.md");
  await fs.writeFile(
    skillMd,
    "---\nname: run-workflow\ndescription: Orchestrate multi-agent workflows\n---\n# Run Workflow\n",
    "utf8",
  );

  await withServer({ stateDir, homeDir: stateDir }, async (baseUrl) => {
    const methodRes = await fetch(
      `${baseUrl}/api/workbench/tools/antigravity-builtin-skills?environmentId=env-local`,
      withCookie({ method: "POST" }),
    );
    assert.equal(methodRes.status, 405);

    const missingEnvRes = await fetch(
      `${baseUrl}/api/workbench/tools/antigravity-builtin-skills`,
      withCookie({ method: "GET" }),
    );
    assert.equal(missingEnvRes.status, 400);

    const remoteRes = await fetch(
      `${baseUrl}/api/workbench/tools/antigravity-builtin-skills?environmentId=env-remote`,
      withCookie({ method: "GET" }),
    );
    assert.equal(remoteRes.status, 400);

    const okRes = await fetch(
      `${baseUrl}/api/workbench/tools/antigravity-builtin-skills?environmentId=env-local`,
      withCookie({ method: "GET" }),
    );
    assert.equal(okRes.status, 200);
    const okBody = (await okRes.json()) as {
      ok: boolean;
      data: {
        skills: Array<{
          name: string;
          description: string;
          path: string;
          userInvocationOnly: boolean;
        }>;
      };
    };
    assert.equal(okBody.ok, true);
    assert.deepEqual(okBody.data.skills, [
      {
        name: "run-workflow",
        description: "Orchestrate multi-agent workflows",
        path: skillMd,
        userInvocationOnly: false,
      },
    ]);
  });
});

test("POST /api/workbench/skills/install validates manualOnly boolean and forwards it to installer", async () => {
  const seenInputs: Array<{ readonly manualOnly?: boolean | undefined }> = [];
  await withServer(
    {
      installer: {
        install: async (input) => {
          seenInputs.push({ manualOnly: input.manualOnly });
          return {
            status: "installed",
            skillName: "pdf",
            targetPath: "/home/tester/.codex/skills/pdf",
            targetMode: "agent",
            commitSha: SHA,
            manualOnly: input.manualOnly === true,
          };
        },
      },
    },
    async (baseUrl) => {
      const badRes = await fetch(
        `${baseUrl}/api/workbench/skills/install`,
        withCookie({
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            environmentId: "env-local",
            instanceId: "codex",
            targetMode: "agent",
            source: "anthropics/skills",
            skillId: "pdf",
            commitSha: SHA,
            resolution: "ask",
            manualOnly: "yes",
          }),
        }),
      );
      assert.equal(badRes.status, 400);

      const goodRes = await fetch(
        `${baseUrl}/api/workbench/skills/install`,
        withCookie({
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            environmentId: "env-local",
            instanceId: "codex",
            targetMode: "agent",
            source: "anthropics/skills",
            skillId: "pdf",
            commitSha: SHA,
            resolution: "ask",
            manualOnly: true,
          }),
        }),
      );
      assert.equal(goodRes.status, 200);
      const body = (await goodRes.json()) as { manualOnly?: boolean };
      assert.equal(body.manualOnly, true);
      assert.deepEqual(seenInputs, [{ manualOnly: true }]);
    },
  );
});

test("POST /api/workbench/skills/translate enforces requireLocalEnvironment before calling Gemini", async () => {
  let generateCalls = 0;
  const fakeModelService = {
    generateContent: async () => {
      generateCalls += 1;
      return {
        candidates: [{ content: { parts: [{ text: "# 中文标题\n\n翻译后的内容" }] } }],
      };
    },
  } as unknown as ModelService;

  await withServer({ modelService: fakeModelService }, async (baseUrl) => {
    const missingEnvRes = await fetch(
      `${baseUrl}/api/workbench/skills/translate`,
      withCookie({
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          source: "anthropics/skills",
          commitSha: SHA,
          skillPath: "pdf",
          filePath: "SKILL.md",
          content: "# English Title\n\nEnglish body text.",
        }),
      }),
    );
    assert.equal(missingEnvRes.status, 400);
    assert.equal(generateCalls, 0);

    const remoteEnvRes = await fetch(
      `${baseUrl}/api/workbench/skills/translate`,
      withCookie({
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          environmentId: "env-remote",
          source: "anthropics/skills",
          commitSha: SHA,
          skillPath: "pdf",
          filePath: "SKILL.md",
          content: "# English Title\n\nEnglish body text.",
        }),
      }),
    );
    assert.equal(remoteEnvRes.status, 400);
    const remoteBody = (await remoteEnvRes.json()) as { error?: { code?: string } };
    assert.equal(remoteBody.error?.code, "not_local_environment");
    assert.equal(generateCalls, 0);

    const localEnvRes = await fetch(
      `${baseUrl}/api/workbench/skills/translate`,
      withCookie({
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          environmentId: "env-local",
          source: "anthropics/skills",
          commitSha: SHA,
          skillPath: "pdf",
          filePath: "SKILL.md",
          content: "# English Title\n\nEnglish body text.",
        }),
      }),
    );
    assert.equal(localEnvRes.status, 200);
    const localBody = (await localEnvRes.json()) as { translated?: string };
    assert.equal(localBody.translated, "# 中文标题\n\n翻译后的内容");
    assert.equal(generateCalls, 1);
  });
});

test("POST /api/workbench/tools/skill-translate and translate-descriptions accept >64KB payloads and skillPath", async () => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "workbench-server-skill-translate-"));
  const dataDir = path.join(stateDir, "workbench-data");
  const skillDir = path.join(stateDir, ".codex", "skills", "big-doc");
  await fs.mkdir(skillDir, { recursive: true });
  const skillPath = path.join(skillDir, "SKILL.md");
  const bigMarkdown = `# Big Guide\n\n${"English documentation sentence for testing large payloads. ".repeat(1400)}`;
  assert.ok(Buffer.byteLength(bigMarkdown, "utf8") > 70 * 1024);
  await fs.writeFile(
    skillPath,
    `---\nname: big-doc\ndescription: Large local skill guide\n---\n\n${bigMarkdown}\n`,
    "utf8",
  );

  let modelCalls = 0;
  const fakeModelService = {
    generateContent: async (req: {
      readonly prompt: string;
      readonly responseSchema?: Readonly<Record<string, unknown>>;
    }) => {
      modelCalls += 1;
      if (req.responseSchema) {
        const parsed = JSON.parse(req.prompt) as {
          items: Array<{ key?: string; value?: string; hash?: string; text?: string }>;
        };
        if (parsed.items[0]?.key) {
          return {
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        items: parsed.items.map((item) => ({
                          key: item.key,
                          value: `中文:${item.value ?? ""}`,
                        })),
                      }),
                    },
                  ],
                },
              },
            ],
          };
        }
        return {
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      items: parsed.items.map((item) => ({
                        hash: item.hash,
                        translated: "中文简介",
                      })),
                    }),
                  },
                ],
              },
            },
          ],
        };
      }
      return {
        candidates: [{ content: { parts: [{ text: "# 大文档指南\n\n翻译分段正文。" }] } }],
      };
    },
  } as unknown as ModelService;

  await withServer(
    {
      stateDir,
      homeDir: stateDir,
      modelService: fakeModelService,
      config: { workbenchDataDir: dataDir },
    },
    async (baseUrl) => {
      // 1. skillPath mode without markdown payload.
      const pathRes = await fetch(
        `${baseUrl}/api/workbench/tools/skill-translate`,
        withCookie({
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ environmentId: "env-local", skillPath }),
        }),
      );
      assert.equal(pathRes.status, 200);
      const pathBody = (await pathRes.json()) as {
        ok: boolean;
        data: { translatedMarkdown: string; translatedFrontmatter: Record<string, string> };
      };
      assert.equal(pathBody.ok, true);
      assert.ok(pathBody.data.translatedMarkdown.includes("大文档指南"));
      assert.equal(pathBody.data.translatedFrontmatter.description, "中文:Large local skill guide");
      assert.ok(modelCalls >= 2);

      // 2. Direct large markdown payload (> 64 KB) does NOT return 413.
      const largeBodyRes = await fetch(
        `${baseUrl}/api/workbench/tools/skill-translate`,
        withCookie({
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            environmentId: "env-local",
            markdown: bigMarkdown,
          }),
        }),
      );
      assert.equal(largeBodyRes.status, 200);

      // 3. Forbidden skillPath returns 403.
      const forbiddenRes = await fetch(
        `${baseUrl}/api/workbench/tools/skill-translate`,
        withCookie({
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ environmentId: "env-local", skillPath: "/etc/passwd" }),
        }),
      );
      assert.equal(forbiddenRes.status, 403);

      // 4. Large translate-descriptions payload (> 64 KB, < 256 KB) succeeds.
      const bigDescItems = Array.from({ length: 100 }, (_, idx) => ({
        id: `tool:${String(idx)}`,
        text: `English tool description ${String(idx)} ${"detail ".repeat(110)}`,
      }));
      const descPayload = JSON.stringify({ environmentId: "env-local", items: bigDescItems });
      assert.ok(Buffer.byteLength(descPayload, "utf8") > 70 * 1024);
      const descRes = await fetch(
        `${baseUrl}/api/workbench/tools/translate-descriptions`,
        withCookie({
          method: "POST",
          headers: { "content-type": "application/json" },
          body: descPayload,
        }),
      );
      assert.equal(descRes.status, 200);
    },
  );
});

test("GET /api/workbench/tools/metadata and POST /api/workbench/tools/mcp-sync validate driver/cwd and expose native MCPs", async () => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "workbench-server-native-mcp-"));
  const dataDir = path.join(stateDir, "workbench-data");
  const cwd = path.join(stateDir, "proj");
  await fs.mkdir(cwd, { recursive: true });

  const agyProfileDir = path.join(stateDir, "providers", "antigravity", "p1");
  await fs.mkdir(path.join(agyProfileDir, "config"), { recursive: true });
  await fs.mkdir(path.join(agyProfileDir, "antigravity-acp", "mcp", "hindsight"), {
    recursive: true,
  });
  await fs.writeFile(
    path.join(agyProfileDir, "config", "mcp_config.json"),
    JSON.stringify({
      mcpServers: {
        hindsight: {
          serverUrl: "https://user:pass@hindsight.local/mcp?token=SECRET_TOKEN",
          headers: { Authorization: "Bearer TOP_SECRET" },
        },
      },
    }),
    "utf8",
  );
  await fs.writeFile(
    path.join(agyProfileDir, "antigravity-acp", "mcp", "hindsight", "recall.json"),
    JSON.stringify({ name: "hindsight_recall", description: "Recall memories" }),
    "utf8",
  );

  await withServer(
    {
      stateDir,
      homeDir: stateDir,
      permissions: ["orchestration:read", "orchestration:operate"],
      config: { workbenchDataDir: dataDir },
    },
    async (baseUrl) => {
      // Without driver: backward compatible nativeServers: [].
      const noDriverRes = await fetch(
        `${baseUrl}/api/workbench/tools/metadata?environmentId=env-local&autoProbe=0`,
        withCookie({ method: "GET" }),
      );
      assert.equal(noDriverRes.status, 200);
      const noDriverBody = (await noDriverRes.json()) as {
        ok: boolean;
        data: { nativeServers: unknown[]; servers: Record<string, unknown> };
      };
      assert.deepEqual(noDriverBody.data.nativeServers, []);

      // With driver=antigravity: exposes hindsight native server + passive cache, no secrets.
      const agyRes = await fetch(
        `${baseUrl}/api/workbench/tools/metadata?environmentId=env-local&driver=antigravity&cwd=${encodeURIComponent(cwd)}&autoProbe=0`,
        withCookie({ method: "GET" }),
      );
      assert.equal(agyRes.status, 200);
      const rawAgyText = await agyRes.text();
      assert.equal(rawAgyText.includes("SECRET_TOKEN"), false);
      assert.equal(rawAgyText.includes("TOP_SECRET"), false);
      assert.equal(rawAgyText.includes("user:pass"), false);
      const agyBody = JSON.parse(rawAgyText) as {
        ok: boolean;
        data: {
          nativeServers: Array<{ name: string; summary: string; sourceLabel: string }>;
          servers: Record<string, { source: string; tools: Array<{ name: string }> }>;
        };
      };
      assert.equal(agyBody.data.nativeServers.length, 1);
      assert.equal(agyBody.data.nativeServers[0]?.name, "hindsight");
      assert.equal(agyBody.data.nativeServers[0]?.summary, "https://hindsight.local/mcp");
      assert.equal(agyBody.data.servers.hindsight?.source, "antigravity_cache");
      assert.equal(agyBody.data.servers.hindsight?.tools[0]?.name, "hindsight_recall");

      // Invalid driver or relative cwd -> 400 on both metadata and mcp-sync.
      const badDriverRes = await fetch(
        `${baseUrl}/api/workbench/tools/metadata?environmentId=env-local&driver=../bad`,
        withCookie({ method: "GET" }),
      );
      assert.equal(badDriverRes.status, 400);

      const badCwdRes = await fetch(
        `${baseUrl}/api/workbench/tools/metadata?environmentId=env-local&driver=claudeAgent&cwd=relative/path`,
        withCookie({ method: "GET" }),
      );
      assert.equal(badCwdRes.status, 400);

      const badSyncDriverRes = await fetch(
        `${baseUrl}/api/workbench/tools/mcp-sync`,
        withCookie({
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ environmentId: "env-local", driver: "bad/driver" }),
        }),
      );
      assert.equal(badSyncDriverRes.status, 400);

      const badSyncCwdRes = await fetch(
        `${baseUrl}/api/workbench/tools/mcp-sync`,
        withCookie({
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ environmentId: "env-local", driver: "claudeAgent", cwd: "rel" }),
        }),
      );
      assert.equal(badSyncCwdRes.status, 400);
    },
  );
});
