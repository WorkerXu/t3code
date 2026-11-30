import assert from "node:assert/strict";
import { test } from "node:test";

import {
  LocalEnvironmentResolver,
  SessionAuthenticator,
  requireLocalEnvironment,
} from "../src/auth.ts";
import { SidecarError } from "../src/errors.ts";
import { jsonResponse, recordingFetch } from "./helpers.ts";

test("session auth rejects HTTP 200 with authenticated:false", async () => {
  const { fetch } = recordingFetch(() => jsonResponse({ authenticated: false }));
  const auth = new SessionAuthenticator({ origin: "http://127.0.0.1:5733", fetchImpl: fetch });
  assert.equal(await auth.isAuthenticated("t3=abc"), false);
});

test("session auth accepts authenticated:true and forwards the cookie", async () => {
  const { fetch, requests } = recordingFetch(() => jsonResponse({ authenticated: true }));
  const auth = new SessionAuthenticator({ origin: "http://127.0.0.1:5733", fetchImpl: fetch });
  assert.equal(await auth.isAuthenticated("t3=abc"), true);
  assert.equal(requests[0]?.url, "http://127.0.0.1:5733/api/auth/session");
  assert.equal(requests[0]?.headers.cookie, "t3=abc");
});

test("session auth forwards the browser origin and forwarded host/proto to T3's own check", async () => {
  const { fetch, requests } = recordingFetch(() => jsonResponse({ authenticated: true }));
  const auth = new SessionAuthenticator({ origin: "http://127.0.0.1:5733", fetchImpl: fetch });
  assert.equal(
    await auth.isAuthenticated("t3=abc", {
      origin: "https://t3.example.com",
      forwardedHost: "t3.example.com",
      forwardedProto: "https",
    }),
    true,
  );
  assert.equal(requests[0]?.headers.origin, "https://t3.example.com");
  assert.equal(requests[0]?.headers["x-forwarded-host"], "t3.example.com");
  assert.equal(requests[0]?.headers["x-forwarded-proto"], "https");
});

test("session auth omits Origin when the caller has none", async () => {
  const { fetch, requests } = recordingFetch(() => jsonResponse({ authenticated: true }));
  const auth = new SessionAuthenticator({ origin: "http://127.0.0.1:5733", fetchImpl: fetch });
  await auth.isAuthenticated("t3=abc", { origin: null });
  assert.equal(requests[0]?.headers.origin, undefined);
});

test("session auth only accepts the boolean true", async () => {
  for (const body of [{ authenticated: "true" }, { authenticated: 1 }, { ok: true }, null, []]) {
    const { fetch } = recordingFetch(() => jsonResponse(body));
    const auth = new SessionAuthenticator({ origin: "http://127.0.0.1:5733", fetchImpl: fetch });
    assert.equal(await auth.isAuthenticated("t3=abc"), false, JSON.stringify(body));
  }
});

test("session auth treats non-200 responses as unauthenticated", async () => {
  const { fetch } = recordingFetch(() => jsonResponse({ authenticated: true }, 500));
  const auth = new SessionAuthenticator({ origin: "http://127.0.0.1:5733", fetchImpl: fetch });
  assert.equal(await auth.isAuthenticated("t3=abc"), false);
});

test("session auth refuses to call the server without a cookie", async () => {
  const { fetch, requests } = recordingFetch(() => jsonResponse({ authenticated: true }));
  const auth = new SessionAuthenticator({ origin: "http://127.0.0.1:5733", fetchImpl: fetch });
  assert.equal(await auth.isAuthenticated(null), false);
  assert.equal(requests.length, 0);
});

test("session permission checks prefer permissions and require orchestration:read", async () => {
  const withPermissions = recordingFetch(() =>
    jsonResponse({
      authenticated: true,
      permissions: ["orchestration:read", "orchestration:operate"],
      scopes: [],
    }),
  );
  const allowed = new SessionAuthenticator({
    origin: "http://127.0.0.1:5733",
    fetchImpl: withPermissions.fetch,
  });
  assert.equal(await allowed.hasPermission("t3=abc", "orchestration:read"), true);

  const withoutRead = recordingFetch(() =>
    jsonResponse({
      authenticated: true,
      permissions: ["orchestration:operate"],
      scopes: ["orchestration:read"],
    }),
  );
  const denied = new SessionAuthenticator({
    origin: "http://127.0.0.1:5733",
    fetchImpl: withoutRead.fetch,
  });
  assert.equal(await denied.hasPermission("t3=abc", "orchestration:read"), false);
});

test("session permission checks fall back to legacy scopes", async () => {
  const { fetch } = recordingFetch(() =>
    jsonResponse({ authenticated: true, scopes: ["orchestration:read"] }),
  );
  const auth = new SessionAuthenticator({
    origin: "http://127.0.0.1:5733",
    fetchImpl: fetch,
  });
  assert.equal(await auth.hasPermission("t3=abc", "orchestration:read"), true);
  assert.equal(await auth.hasPermission("t3=abc", "orchestration:operate"), false);
});

test("session permission checks allow authenticated sessions from servers with no scope fields", async () => {
  const { fetch } = recordingFetch(() => jsonResponse({ authenticated: true }));
  const auth = new SessionAuthenticator({
    origin: "http://127.0.0.1:5733",
    fetchImpl: fetch,
  });
  assert.equal(await auth.hasPermission("t3=abc", "orchestration:read"), true);
  assert.equal(await auth.hasPermission("t3=abc", "orchestration:operate"), true);
});

test("malformed present scope fields never select legacy access", async () => {
  for (const lists of [
    { permissions: null },
    { scopes: false },
    { permissions: {}, scopes: ["orchestration:read"] },
  ]) {
    const { fetch } = recordingFetch(() => jsonResponse({ authenticated: true, ...lists }));
    const auth = new SessionAuthenticator({ origin: "http://127.0.0.1:5733", fetchImpl: fetch });
    assert.equal(await auth.hasPermission("synthetic", "orchestration:read"), false);
  }
});

test("session permission checks reject unauthenticated and cookieless requests", async () => {
  const unauthenticated = recordingFetch(() =>
    jsonResponse({ authenticated: false, permissions: ["orchestration:read"] }),
  );
  const auth = new SessionAuthenticator({
    origin: "http://127.0.0.1:5733",
    fetchImpl: unauthenticated.fetch,
  });
  assert.equal(await auth.hasPermission("t3=abc", "orchestration:read"), false);
  assert.equal(await auth.hasPermission(null, "orchestration:read"), false);
  assert.equal(unauthenticated.requests.length, 1);
});

test("local environment resolver reads, caches, and invalidates", async () => {
  let clock = 1000;
  let calls = 0;
  const { fetch } = recordingFetch(() => {
    calls += 1;
    return jsonResponse({ environmentId: "env-local" });
  });
  const resolver = new LocalEnvironmentResolver({
    origin: "http://127.0.0.1:5733",
    fetchImpl: fetch,
    now: () => clock,
    cacheTtlMs: 100,
  });
  assert.equal(await resolver.get(), "env-local");
  assert.equal(await resolver.get(), "env-local");
  assert.equal(calls, 1);
  clock += 500;
  assert.equal(await resolver.get(), "env-local");
  assert.equal(calls, 2);
  resolver.invalidate();
  assert.equal(await resolver.get(), "env-local");
  assert.equal(calls, 3);
});

test("local environment resolver rejects unusable payloads", async () => {
  const { fetch } = recordingFetch(() => jsonResponse({ environmentId: "" }));
  const resolver = new LocalEnvironmentResolver({
    origin: "http://127.0.0.1:5733",
    fetchImpl: fetch,
  });
  await assert.rejects(
    () => resolver.get(),
    (error: unknown) => error instanceof SidecarError && error.code === "environment_unavailable",
  );
});

test("requireLocalEnvironment rejects other machines", () => {
  assert.equal(requireLocalEnvironment("env-local", "env-local"), "env-local");
  assert.throws(
    () => requireLocalEnvironment("env-remote", "env-local"),
    (error: unknown) => error instanceof SidecarError && error.status === 400,
  );
  assert.throws(
    () => requireLocalEnvironment(undefined, "env-local"),
    (error: unknown) => error instanceof SidecarError && error.status === 400,
  );
});
