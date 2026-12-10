import assert from "node:assert/strict";
import { test } from "node:test";

import {
  MagpieClient,
  SerialQueue,
  parseSystemdEnvironment,
  readMagpieWebKey,
} from "../src/magpie.ts";
import { SidecarError } from "../src/errors.ts";
import { deferred, jsonResponse, recordingFetch } from "./helpers.ts";

const KEY = "0123456789abcdef0123456789abcdef";

test("parses MAGPIE_WEB_KEY out of a systemd Environment line", () => {
  assert.equal(
    parseSystemdEnvironment(`Environment=MAGPIE_PORT=3881 MAGPIE_WEB_KEY=${KEY}\n`),
    KEY,
  );
  assert.equal(parseSystemdEnvironment(`Environment="MAGPIE_WEB_KEY=${KEY}"\n`), KEY);
  assert.equal(parseSystemdEnvironment("Environment=OTHER=1\n"), null);
  assert.equal(parseSystemdEnvironment(""), null);
});

test("reads the Magpie key from the environment before systemd", async () => {
  let systemctlCalls = 0;
  const key = await readMagpieWebKey({
    processEnv: { MAGPIE_WEB_KEY: KEY },
    run: async () => {
      systemctlCalls += 1;
      return { stdout: "", code: 0 };
    },
  });
  assert.equal(key, KEY);
  assert.equal(systemctlCalls, 0);
});

test("falls back to the systemd user unit", async () => {
  const key = await readMagpieWebKey({
    processEnv: {},
    run: async (command, args) => {
      assert.equal(command, "/usr/bin/systemctl");
      assert.deepEqual(args, ["--user", "show", "-p", "Environment", "magpie.service"]);
      return { stdout: `Environment=MAGPIE_WEB_KEY=${KEY}\n`, code: 0 };
    },
  });
  assert.equal(key, KEY);
});

test("reports when no Magpie key is available", async () => {
  await assert.rejects(
    () => readMagpieWebKey({ processEnv: {}, run: async () => ({ stdout: "", code: 1 }) }),
    (error: unknown) => error instanceof SidecarError && error.code === "magpie_key_unavailable",
  );
});

test("logs in with the web key and then sends the session cookie", async () => {
  const { fetch, requests } = recordingFetch((request) => {
    if (request.url.includes("?k=")) {
      return new Response("ok", {
        status: 303,
        headers: {
          location: "/",
          "set-cookie": "magpie_web_3881=session-value; Path=/; HttpOnly",
        },
      });
    }
    return jsonResponse({ result: { installed: ["pdf"] } });
  });
  const client = new MagpieClient({
    baseUrl: "http://127.0.0.1:3881",
    getWebKey: async () => KEY,
    fetchImpl: fetch,
  });
  const result = await client.call("/api/library/skills/install", { source: "anthropics/skills" });
  assert.deepEqual(result, { result: { installed: ["pdf"] } });
  assert.equal(requests.length, 2);
  assert.equal(requests[0]?.url, `http://127.0.0.1:3881/?k=${KEY}`);
  assert.equal(requests[0]?.method, "GET");
  // Following the 303 would discard the Set-Cookie from the login response.
  assert.equal(requests[0]?.redirect, "manual");
  assert.equal(requests[1]?.method, "POST");
  assert.equal(requests[1]?.headers.cookie, "magpie_web_3881=session-value");
  assert.equal(requests[1]?.redirect, "manual");
});

test("re-authenticates once after a 401", async () => {
  let posts = 0;
  let logins = 0;
  const { fetch } = recordingFetch((request) => {
    if (request.url.includes("?k=")) {
      logins += 1;
      return new Response("ok", {
        status: 303,
        headers: { location: "/", "set-cookie": `magpie_web_3881=s${logins}; Path=/` },
      });
    }
    posts += 1;
    if (posts === 1) return jsonResponse({ error: "expired" }, 401);
    return jsonResponse({ result: null });
  });
  const client = new MagpieClient({
    baseUrl: "http://127.0.0.1:3881",
    getWebKey: async () => KEY,
    fetchImpl: fetch,
  });
  assert.deepEqual(await client.call("/api/library/skills/update", { name: "pdf" }), {
    result: null,
  });
  assert.equal(posts, 2);
  assert.equal(logins, 2);
});

test("rejects a 200 write response with an empty body", async () => {
  const { fetch } = recordingFetch((request) =>
    request.url.includes("?k=")
      ? new Response("ok", {
          status: 303,
          headers: { location: "/", "set-cookie": "magpie_web=session; Path=/" },
        })
      : new Response(null, { status: 200 }),
  );
  const client = new MagpieClient({
    baseUrl: "http://127.0.0.1:3881",
    getWebKey: async () => KEY,
    fetchImpl: fetch,
  });
  await assert.rejects(
    () => client.call("/api/library/skills/update", { name: "pdf" }),
    (error: unknown) =>
      error instanceof SidecarError &&
      error.code === "magpie_invalid_response" &&
      error.status === 502,
  );
});

test("surfaces Magpie HTTP failures", async () => {
  const { fetch } = recordingFetch((request) => {
    if (request.url.includes("?k=")) {
      return new Response("ok", { status: 200, headers: { "set-cookie": "a=b" } });
    }
    return jsonResponse({ error: "no such skill" }, 400);
  });
  const client = new MagpieClient({
    baseUrl: "http://127.0.0.1:3881",
    getWebKey: async () => KEY,
    fetchImpl: fetch,
  });
  await assert.rejects(
    () => client.call("/api/library/skills/update", {}),
    (error: unknown) => error instanceof SidecarError && error.code === "magpie_http_error",
  );
});

test("reads the live library over GET", async () => {
  const { fetch, requests } = recordingFetch((request) => {
    if (request.url.includes("?k=")) {
      return new Response("ok", {
        status: 303,
        headers: { location: "/", "set-cookie": "magpie_web_3881=s; Path=/" },
      });
    }
    return jsonResponse({ dir: "/home/tester/.config/magpie/library", sharedSkills: false });
  });
  const client = new MagpieClient({
    baseUrl: "http://127.0.0.1:3881",
    getWebKey: async () => KEY,
    fetchImpl: fetch,
  });
  assert.deepEqual(await client.get("/api/library"), {
    dir: "/home/tester/.config/magpie/library",
    sharedSkills: false,
  });
  assert.equal(requests[1]?.method, "GET");
  assert.equal(requests[1]?.body, null);
});

test("refuses an unexpected redirect on an API call", async () => {
  const { fetch, requests } = recordingFetch((request) => {
    if (request.url.includes("?k=")) {
      return new Response("ok", {
        status: 303,
        headers: { location: "/", "set-cookie": "magpie_web_3881=s; Path=/" },
      });
    }
    return new Response("", { status: 302, headers: { location: "/login" } });
  });
  const client = new MagpieClient({
    baseUrl: "http://127.0.0.1:3881",
    getWebKey: async () => KEY,
    fetchImpl: fetch,
  });
  await assert.rejects(
    () => client.call("/api/library/skills/install", { source: "anthropics/skills" }),
    (error: unknown) => error instanceof SidecarError && error.code === "magpie_redirect_refused",
  );
  assert.equal(requests.filter((request) => request.method === "POST").length, 1);
});

test("caps a streamed response even without content-length", async () => {
  const oversized = new Uint8Array(4 * 1024 * 1024 + 1);
  const { fetch } = recordingFetch((request) => {
    if (request.url.includes("?k=")) {
      return new Response("ok", {
        status: 303,
        headers: { location: "/", "set-cookie": "magpie_web_3881=s; Path=/" },
      });
    }
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(oversized);
          controller.close();
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  });
  const client = new MagpieClient({
    baseUrl: "http://127.0.0.1:3881",
    getWebKey: async () => KEY,
    fetchImpl: fetch,
  });
  await assert.rejects(
    () => client.call("/api/library/skills/update", { name: "pdf" }),
    (error: unknown) => error instanceof SidecarError && error.code === "magpie_response_too_large",
  );
});

test("rejects a non-JSON 2xx body instead of reporting success", async () => {
  const { fetch } = recordingFetch((request) => {
    if (request.url.includes("?k=")) {
      return new Response("ok", {
        status: 303,
        headers: { location: "/", "set-cookie": "magpie_web_3881=s; Path=/" },
      });
    }
    return new Response("<html>not json</html>", {
      status: 200,
      headers: { "content-type": "text/html" },
    });
  });
  const client = new MagpieClient({
    baseUrl: "http://127.0.0.1:3881",
    getWebKey: async () => KEY,
    fetchImpl: fetch,
  });
  await assert.rejects(
    () => client.call("/api/library/skills/install", { source: "anthropics/skills" }),
    (error: unknown) => error instanceof SidecarError && error.code === "magpie_invalid_response",
  );
});

test("redacts upstream error fields from a Magpie failure", async () => {
  const { fetch } = recordingFetch((request) => {
    if (request.url.includes("?k=")) {
      return new Response("ok", {
        status: 303,
        headers: { location: "/", "set-cookie": "magpie_web_3881=s; Path=/" },
      });
    }
    return jsonResponse(
      {
        error: "cannot open /home/tester/.config/magpie/secret",
        code: "library_locked",
        stack: "at /home/tester/private.ts:1",
      },
      500,
    );
  });
  const client = new MagpieClient({
    baseUrl: "http://127.0.0.1:3881",
    getWebKey: async () => KEY,
    fetchImpl: fetch,
  });
  await assert.rejects(
    () => client.call("/api/library/skills/update", { name: "pdf" }),
    (error: unknown) =>
      error instanceof SidecarError &&
      error.code === "magpie_http_error" &&
      error.details?.upstreamCode === "library_locked" &&
      !JSON.stringify(error.details).includes("secret") &&
      !JSON.stringify(error.details).includes("private"),
  );
});

test("SerialQueue runs writes one at a time in order", async () => {
  const queue = new SerialQueue();
  const events: string[] = [];
  const firstStarted = deferred<void>();
  const releaseFirst = deferred<void>();
  const first = queue.run(async () => {
    events.push("first:start");
    firstStarted.resolve();
    await releaseFirst.promise;
    events.push("first:end");
    return 1;
  });
  await firstStarted.promise;
  const second = queue.run(async () => {
    events.push("second:start");
    events.push("second:end");
    return 2;
  });
  releaseFirst.resolve();
  assert.deepEqual(await Promise.all([first, second]), [1, 2]);
  assert.deepEqual(events, ["first:start", "first:end", "second:start", "second:end"]);
});

test("supports per-call timeout override for long-running Magpie requests", async () => {
  const seenTimeouts: number[] = [];
  const originalTimeout = AbortSignal.timeout;
  AbortSignal.timeout = ((ms: number) => {
    seenTimeouts.push(ms);
    return originalTimeout.call(AbortSignal, ms);
  }) as typeof AbortSignal.timeout;
  try {
    const { fetch } = recordingFetch((request) => {
      if (request.url.includes("?k=")) {
        return new Response("ok", {
          status: 303,
          headers: { location: "/", "set-cookie": "magpie_web_3881=s; Path=/" },
        });
      }
      return jsonResponse({ ok: true });
    });
    const client = new MagpieClient({
      baseUrl: "http://127.0.0.1:3881",
      getWebKey: async () => KEY,
      fetchImpl: fetch,
      timeoutMs: 1500,
    });
    const result = await client.call(
      "/api/library/skills/install",
      { source: "pbakaus/impeccable" },
      { timeoutMs: 60_000 },
    );
    assert.deepEqual(result, { ok: true });
    assert.deepEqual(seenTimeouts, [1500, 60_000]);
  } finally {
    AbortSignal.timeout = originalTimeout;
  }
});
