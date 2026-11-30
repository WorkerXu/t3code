import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, symlink } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { deferred } from "./helpers.ts";
import { LocalEnvironmentResolver, SessionAuthenticator } from "../src/auth.ts";
import { readConfig } from "../src/config.ts";
import { createServer } from "../src/server.ts";
import { AsyncJobs } from "../src/shared/asyncJobs.ts";
import { GeminiClient } from "../src/shared/geminiClient.ts";
import { Logger } from "../src/shared/logger.ts";
import { ModelService } from "../src/shared/modelService.ts";
import { SecretStore } from "../src/shared/secrets.ts";
import {
  DEFAULT_DWS_VERSION,
  DEFAULT_GEMINI_MODEL,
  DEFAULT_GEMINI_TIMEOUT_MS,
  DEFAULT_JARVIS_VERSION,
  WorkbenchSettingsStore,
} from "../src/shared/settingsStore.ts";
import { ManagedProcess } from "../src/shared/subprocess.ts";

async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wb-foundation-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function listenServer(
  handler: http.RequestListener,
): Promise<{ readonly origin: string; readonly close: () => Promise<void> }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${String(port)}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test("SecretStore saves 0600 secrets, masks them, rejects symlinks, and clears cleanly", async () => {
  await withTempDir(async (dir) => {
    const store = new SecretStore(dir);
    assert.deepEqual(await store.status("gemini.api-key"), { configured: false, masked: null });

    const saved = await store.set("gemini.api-key", "AIzaSyntheticTestKey9876");
    assert.deepEqual(saved, { configured: true, masked: "••••9876" });
    assert.equal(await store.read("gemini.api-key"), "AIzaSyntheticTestKey9876");

    const filePath = path.join(dir, "secrets", "gemini.api-key.secret");
    const info = await stat(filePath);
    assert.equal(info.mode & 0o777, 0o600);

    await assert.rejects(() => store.set("gemini.api-key", "has space"), /invalid/i);
    await assert.rejects(() => store.set("../escape", "SyntheticSecret1234"), /invalid/i);

    await store.clear("gemini.api-key");
    assert.deepEqual(await store.status("gemini.api-key"), { configured: false, masked: null });

    const target = path.join(dir, "outside.txt");
    await mkdir(path.join(dir, "secrets"), { recursive: true });
    await symlink(target, filePath);
    await assert.rejects(() => store.read("gemini.api-key"), /regular file/i);
  });
});

test("WorkbenchSettingsStore returns defaults, persists valid patches, and rejects invalid inputs", async () => {
  await withTempDir(async (dir) => {
    const store = new WorkbenchSettingsStore(dir);
    const initial = await store.read();
    assert.equal(initial.geminiModel, DEFAULT_GEMINI_MODEL);
    assert.equal(initial.geminiTimeoutMs, DEFAULT_GEMINI_TIMEOUT_MS);
    assert.equal(initial.jarvisVersion, DEFAULT_JARVIS_VERSION);
    assert.equal(initial.dingtalkDwsVersion, DEFAULT_DWS_VERSION);
    assert.equal(initial.webPublicUrl, null);

    const updated = await store.update({
      geminiModel: "gemini-3.5-flash",
      geminiTimeoutMs: 30_000,
      webPublicUrl: "https://t3.example.com/",
      jarvisExecutable: "/usr/local/bin/jarvis",
    });
    assert.equal(updated.geminiModel, "gemini-3.5-flash");
    assert.equal(updated.geminiTimeoutMs, 30_000);
    assert.equal(updated.webPublicUrl, "https://t3.example.com");
    assert.equal(updated.jarvisExecutable, "/usr/local/bin/jarvis");

    const reset = await store.update({ webPublicUrl: "", jarvisExecutable: null });
    assert.equal(reset.webPublicUrl, null);
    assert.equal(reset.jarvisExecutable, null);

    await assert.rejects(() => store.update({ unknownKey: "x" }), /Unknown setting/);
    await assert.rejects(() => store.update({ geminiTimeoutMs: 500 }), /geminiTimeoutMs/);
    await assert.rejects(
      () => store.update({ webPublicUrl: "https://user:pass@example.com" }),
      /webPublicUrl/,
    );
    await assert.rejects(
      () => store.update({ jarvisExecutable: "relative/path" }),
      /absolute path/,
    );
    await assert.rejects(() => store.update({ dingtalkDwsSha256: "not-hex" }), /SHA-256/);
  });
});

test("Logger redacts registered secrets, sensitive keys, and home paths", async () => {
  await withTempDir(async (dir) => {
    const logger = new Logger(dir);
    logger.registerSecret("SyntheticApiSecretValue42");
    await logger.info("test_event", {
      note: "key=SyntheticApiSecretValue42 at /home/ubuntu/secret.txt",
      apiKey: "should-hide",
      token: "Bearer abcdefgh12345678",
    });
    await logger.close();

    const content = await readFile(path.join(dir, "logs", "workbench.log"), "utf8");
    assert.equal(content.includes("SyntheticApiSecretValue42"), false);
    assert.equal(content.includes("should-hide"), false);
    assert.equal(content.includes("abcdefgh12345678"), false);
    assert.equal(content.includes("/home/ubuntu/secret.txt"), false);
    assert.ok(content.includes("[redacted]"));
    assert.ok(content.includes("[path]"));
  });
});

test("AsyncJobs tracks pending/done/error and aborts signal on cancel", async () => {
  const jobs = new AsyncJobs();
  let aborted = false;
  jobs.start("job-1", (signal) => {
    return new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => {
        aborted = true;
        reject(signal.reason);
      });
    });
  });
  assert.deepEqual(jobs.result("job-1"), { state: "pending" });
  assert.equal(jobs.cancel("job-1"), true);
  assert.equal(aborted, true);
  assert.deepEqual(jobs.result("job-1"), { state: "missing" });

  const done = deferred<void>();
  jobs.start("job-2", async () => {
    queueMicrotask(() => done.resolve());
    return { ok: true };
  });
  await done.promise;
  await Promise.resolve();
  assert.deepEqual(jobs.result("job-2"), { state: "done", value: { ok: true } });
});

test("ManagedProcess emits stdout lines and stops cleanly", async () => {
  await withTempDir(async (dir) => {
    const lines: string[] = [];
    const received = deferred<void>();
    const proc = new ManagedProcess({
      dataDir: dir,
      name: "echo-test",
      command: process.execPath,
      args: ["-e", "console.log('hello-line'); setInterval(() => {}, 1000);"],
      logStdout: false,
      onStdoutLine: (line) => {
        lines.push(line);
        received.resolve();
      },
    });
    proc.start();
    await received.promise;
    assert.deepEqual(lines, ["hello-line"]);
    assert.equal(proc.status().running, true);
    await proc.stop();
    assert.equal(proc.status().running, false);
  });
});

test("GeminiClient and ModelService handle key lifecycle, test polling, and HTTP error mapping", async () => {
  await withTempDir(async (dir) => {
    let nextStatus = 200;
    let lastHeaderKey: string | undefined;
    let lastPath: string | undefined;
    const mockGemini = await listenServer((req, res) => {
      lastHeaderKey =
        typeof req.headers["x-goog-api-key"] === "string"
          ? req.headers["x-goog-api-key"]
          : undefined;
      lastPath = req.url;
      res.statusCode = nextStatus;
      res.setHeader("content-type", "application/json");
      if (nextStatus === 200) {
        res.end(JSON.stringify({ answers: { mentions_project: { value: true } } }));
      } else {
        res.end(JSON.stringify({ error: { message: "failed" } }));
      }
    });

    try {
      const secrets = new SecretStore(dir);
      const logger = new Logger(dir);
      const settingsStore = new WorkbenchSettingsStore(dir);
      const service = new ModelService({
        secrets,
        logger,
        getSettings: () => settingsStore.read(),
        getTestOrigin: async () => mockGemini.origin,
      });

      const noKeyTest = await service.test();
      assert.equal(noKeyTest.ok, false);
      assert.equal(noKeyTest.errorCode, "missing_key");

      const statusAfterSet = await service.setKey("SyntheticGeminiKey123456");
      assert.deepEqual(statusAfterSet.gemini, { configured: true, masked: "••••3456" });

      const startJob = service.testStart();
      assert.equal(startJob.state, "running");
      const polled = await service.waitForTest();
      assert.equal(polled.state, "done");
      assert.equal(polled.result?.ok, true);
      assert.equal(lastHeaderKey, "SyntheticGeminiKey123456");
      assert.equal(lastPath, `/v1beta/models/${DEFAULT_GEMINI_MODEL}:generateContent`);

      const genResult = await service.generateContent({ prompt: "hello" });
      assert.ok(genResult);
      assert.equal(lastPath, `/v1beta/models/${DEFAULT_GEMINI_MODEL}:generateContent`);

      nextStatus = 401;
      const unauthorizedTest = await service.test();
      assert.equal(unauthorizedTest.ok, false);
      assert.equal(unauthorizedTest.errorCode, "unauthorized");

      nextStatus = 429;
      const rateLimitTest = await service.test();
      assert.equal(rateLimitTest.ok, false);
      assert.equal(rateLimitTest.errorCode, "rate_limited");

      const client = new GeminiClient({
        getApiKey: async () => "SyntheticGeminiKey123456",
        getTestOrigin: async () => mockGemini.origin,
      });
      nextStatus = 302;
      await assert.rejects(() => client.decisions({ input: "hi", questions: {} }), /redirect/i);

      await logger.close();
    } finally {
      await mockGemini.close();
    }
  });
});

test("Sidecar settings and model-service HTTP routes enforce auth scopes and local environment", async () => {
  await withTempDir(async (dir) => {
    let sessionPermissions: readonly string[] = ["orchestration:read", "orchestration:operate"];
    const mockT3 = await listenServer((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/.well-known/t3/environment") {
        res.end(JSON.stringify({ environmentId: "env-local" }));
        return;
      }
      if (req.url === "/api/auth/session") {
        const authenticated = req.headers.cookie === "t3_session=valid";
        res.end(
          JSON.stringify(
            authenticated
              ? { authenticated: true, permissions: sessionPermissions, scopes: sessionPermissions }
              : { authenticated: false },
          ),
        );
        return;
      }
      res.statusCode = 404;
      res.end("{}");
    });

    const mockGemini = await listenServer((_req, res) => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ answers: {} }));
    });

    const config = readConfig({
      HOME: dir,
      T3_SERVER_ORIGIN: mockT3.origin,
      T3_STATE_DIR: path.join(dir, "t3"),
      WORKBENCH_DATA_DIR: path.join(dir, "wb"),
      WORKBENCH_TEST_ENDPOINTS: "1",
      WORKBENCH_GEMINI_TEST_ORIGIN: mockGemini.origin,
    });
    const logger = new Logger(config.workbenchDataDir);
    const secrets = new SecretStore(config.workbenchDataDir);
    const settingsStore = new WorkbenchSettingsStore(config.workbenchDataDir);
    const modelService = new ModelService({
      secrets,
      logger,
      getSettings: () => settingsStore.read(),
      getTestOrigin: async () => config.geminiTestOrigin,
    });

    const sidecar = createServer({
      config,
      skills: {} as never,
      installer: {} as never,
      auth: new SessionAuthenticator({ origin: mockT3.origin }),
      localEnvironment: new LocalEnvironmentResolver({ origin: mockT3.origin }),
      threadLaunchRelations: {
        listForThread: async () => ({ threadId: "t1", relations: [], truncated: false }),
      },
      settingsStore,
      modelService,
    });
    await new Promise<void>((resolve) => sidecar.listen(0, "127.0.0.1", () => resolve()));
    const { port } = sidecar.address() as AddressInfo;
    const base = `http://127.0.0.1:${String(port)}`;
    const authHeaders = {
      origin: base,
      cookie: "t3_session=valid",
      "content-type": "application/json",
    };

    try {
      // Unauthenticated -> 401
      const unauth = await fetch(`${base}/api/workbench/settings?environmentId=env-local`, {
        headers: { origin: base },
      });
      assert.equal(unauth.status, 401);

      // Non-local environment -> 400
      const remote = await fetch(`${base}/api/workbench/settings?environmentId=env-remote`, {
        headers: { origin: base, cookie: "t3_session=valid" },
      });
      assert.equal(remote.status, 400);

      // Read-only session can GET but cannot PUT or set key -> 403
      sessionPermissions = ["orchestration:read"];
      const readSettings = await fetch(`${base}/api/workbench/settings?environmentId=env-local`, {
        headers: { origin: base, cookie: "t3_session=valid" },
      });
      assert.equal(readSettings.status, 200);
      const readOnlyPut = await fetch(`${base}/api/workbench/settings`, {
        method: "PUT",
        headers: authHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          settings: { geminiModel: "gemini-3.5-pro" },
        }),
      });
      assert.equal(readOnlyPut.status, 403);

      // Full session can PUT settings, save key, run test, and clear key
      sessionPermissions = ["orchestration:read", "orchestration:operate"];
      const putRes = await fetch(`${base}/api/workbench/settings`, {
        method: "PUT",
        headers: authHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          settings: { geminiModel: "gemini-3.5-pro", webPublicUrl: "https://t3.example.com" },
        }),
      });
      assert.equal(putRes.status, 200);
      const putBody = (await putRes.json()) as {
        settings: { geminiModel: string; webPublicUrl: string };
      };
      assert.equal(putBody.settings.geminiModel, "gemini-3.5-pro");
      assert.equal(putBody.settings.webPublicUrl, "https://t3.example.com");

      const keyRes = await fetch(`${base}/api/workbench/model-service/key`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ environmentId: "env-local", key: "SyntheticHttpKey9999" }),
      });
      assert.equal(keyRes.status, 200);
      const keyBody = (await keyRes.json()) as { gemini: { configured: boolean; masked: string } };
      assert.deepEqual(keyBody.gemini, { configured: true, masked: "••••9999" });

      const startRes = await fetch(`${base}/api/workbench/model-service/test/start`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ environmentId: "env-local" }),
      });
      assert.equal(startRes.status, 200);
      await modelService.waitForTest();

      const pollRes = await fetch(
        `${base}/api/workbench/model-service/test/status?environmentId=env-local`,
        { headers: { origin: base, cookie: "t3_session=valid" } },
      );
      const pollBody = (await pollRes.json()) as { state: string; result?: { ok: boolean } };
      assert.equal(pollBody.state, "done");
      assert.equal(pollBody.result?.ok, true);

      const delRes = await fetch(
        `${base}/api/workbench/model-service/key?environmentId=env-local`,
        {
          method: "DELETE",
          headers: { origin: base, cookie: "t3_session=valid" },
        },
      );
      assert.equal(delRes.status, 200);
      const delBody = (await delRes.json()) as { gemini: { configured: boolean; masked: null } };
      assert.deepEqual(delBody.gemini, { configured: false, masked: null });
    } finally {
      await new Promise<void>((resolve) => sidecar.close(() => resolve()));
      await Promise.all([mockT3.close(), mockGemini.close(), logger.close()]);
    }
  });
});
