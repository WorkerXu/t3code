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
import { SidecarError } from "../src/errors.ts";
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

    // JSON secret API: 0600 permissions, size cap, and symlink rejection
    await store.writeJson("gemini.api-keys", {
      version: 1,
      keys: [{ id: "k1", key: "SyntheticKey1" }],
    });
    const jsonFilePath = path.join(dir, "secrets", "gemini.api-keys.secret");
    const jsonInfo = await stat(jsonFilePath);
    assert.equal(jsonInfo.mode & 0o777, 0o600);
    const loadedJson = await store.readJson<{ version: number; keys: Array<{ id: string }> }>(
      "gemini.api-keys",
    );
    assert.equal(loadedJson?.version, 1);
    assert.equal(loadedJson?.keys[0]?.id, "k1");

    await assert.rejects(
      () => store.writeJson("gemini.api-keys", { blob: "x".repeat(70 * 1024) }),
      /size limit/i,
    );
    await assert.rejects(() => store.writeJson("../bad", { ok: true }), /invalid/i);

    await store.clear("gemini.api-keys");
    await symlink(target, jsonFilePath);
    await assert.rejects(() => store.readJson("gemini.api-keys"), /regular file/i);
    await assert.rejects(() => store.writeJson("gemini.api-keys", { ok: true }), /regular file/i);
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
      const delBody = (await delRes.json()) as {
        gemini: { configured: boolean; masked: null };
        keys: unknown[];
      };
      assert.deepEqual(delBody.gemini, { configured: false, masked: null });
      assert.deepEqual(delBody.keys, []);

      // Multi-key HTTP routes: add, duplicate 409, promote, test, delete, missing 404, auth & content-type checks
      const noJsonAdd = await fetch(`${base}/api/workbench/model-service/keys`, {
        method: "POST",
        headers: { origin: base, cookie: "t3_session=valid", "content-type": "text/plain" },
        body: JSON.stringify({ environmentId: "env-local", key: "SyntheticMultiKey0001" }),
      });
      assert.equal(noJsonAdd.status, 415);

      sessionPermissions = ["orchestration:read"];
      const readOnlyAdd = await fetch(`${base}/api/workbench/model-service/keys`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ environmentId: "env-local", key: "SyntheticMultiKey0001" }),
      });
      assert.equal(readOnlyAdd.status, 403);

      sessionPermissions = ["orchestration:read", "orchestration:operate"];
      const remoteAdd = await fetch(`${base}/api/workbench/model-service/keys`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ environmentId: "env-remote", key: "SyntheticMultiKey0001" }),
      });
      assert.equal(remoteAdd.status, 400);

      const add1Res = await fetch(`${base}/api/workbench/model-service/keys`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          key: "SyntheticMultiKey0001",
          label: " 主号 ",
        }),
      });
      assert.equal(add1Res.status, 200);
      const add1Body = (await add1Res.json()) as {
        keys: Array<{ id: string; label: string; masked: string; isPrimary: boolean }>;
      };
      assert.equal(add1Body.keys.length, 1);
      assert.equal(add1Body.keys[0]?.label, "主号");
      assert.equal(add1Body.keys[0]?.masked, "••••0001");
      assert.equal(add1Body.keys[0]?.isPrimary, true);
      const key1Id = add1Body.keys[0]!.id;

      // Duplicate key -> 409
      const dupRes = await fetch(`${base}/api/workbench/model-service/keys`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ environmentId: "env-local", key: "SyntheticMultiKey0001" }),
      });
      assert.equal(dupRes.status, 409);
      const dupBody = (await dupRes.json()) as { error: { code: string } };
      assert.equal(dupBody.error.code, "duplicate_key");

      // Add second key
      const add2Res = await fetch(`${base}/api/workbench/model-service/keys`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          key: "SyntheticMultiKey0002",
          label: "备用",
        }),
      });
      assert.equal(add2Res.status, 200);
      const add2Body = (await add2Res.json()) as {
        keys: Array<{ id: string; label: string; masked: string; isPrimary: boolean }>;
      };
      assert.equal(add2Body.keys.length, 2);
      const key2Id = add2Body.keys[1]!.id;

      // Promote second key to primary
      const promoteRes = await fetch(
        `${base}/api/workbench/model-service/keys/${encodeURIComponent(key2Id)}/promote`,
        {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ environmentId: "env-local" }),
        },
      );
      assert.equal(promoteRes.status, 200);
      const promoteBody = (await promoteRes.json()) as {
        gemini: { configured: boolean; masked: string };
        keys: Array<{ id: string; isPrimary: boolean }>;
      };
      assert.equal(promoteBody.keys[0]?.id, key2Id);
      assert.equal(promoteBody.keys[0]?.isPrimary, true);
      assert.equal(promoteBody.gemini.masked, "••••0002");

      // Test single key via POST /keys/:id/test
      const testKeyRes = await fetch(
        `${base}/api/workbench/model-service/keys/${encodeURIComponent(key1Id)}/test`,
        {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ environmentId: "env-local" }),
        },
      );
      assert.equal(testKeyRes.status, 200);
      const testKeyBody = (await testKeyRes.json()) as {
        keyId: string;
        result: { ok: boolean; latencyMs: number; errorCode: string | null };
        status: { keys: Array<{ id: string; lastTest: { ok: boolean } | null }> };
      };
      assert.equal(testKeyBody.keyId, key1Id);
      assert.equal(testKeyBody.result.ok, true);
      assert.equal(typeof testKeyBody.result.latencyMs, "number");
      assert.equal(
        testKeyBody.status.keys.find((entry) => entry.id === key1Id)?.lastTest?.ok,
        true,
      );

      // Delete missing key -> 404
      const missingDel = await fetch(
        `${base}/api/workbench/model-service/keys/non-existent?environmentId=env-local`,
        {
          method: "DELETE",
          headers: { origin: base, cookie: "t3_session=valid" },
        },
      );
      assert.equal(missingDel.status, 404);

      // Delete first key
      const delete1Res = await fetch(
        `${base}/api/workbench/model-service/keys/${encodeURIComponent(key1Id)}?environmentId=env-local`,
        {
          method: "DELETE",
          headers: { origin: base, cookie: "t3_session=valid" },
        },
      );
      assert.equal(delete1Res.status, 200);
      const delete1Body = (await delete1Res.json()) as { keys: Array<{ id: string }> };
      assert.deepEqual(
        delete1Body.keys.map((entry) => entry.id),
        [key2Id],
      );

      // Response never leaks plaintext keys
      assert.equal(JSON.stringify(delete1Body).includes("SyntheticMultiKey"), false);
    } finally {
      await new Promise<void>((resolve) => sidecar.close(() => resolve()));
      await Promise.all([mockT3.close(), mockGemini.close(), logger.close()]);
    }
  });
});

test("ModelService migrates legacy single key, redacts logs, and enforces sequential failover with cooldowns", async () => {
  await withTempDir(async (dir) => {
    let nowMs = 1_700_000_000_000;
    const keyStatusMap = new Map<string, number>();
    const requestKeys: string[] = [];

    const mockGemini = await listenServer((req, res) => {
      const key =
        typeof req.headers["x-goog-api-key"] === "string" ? req.headers["x-goog-api-key"] : "";
      requestKeys.push(key);
      const statusCode = keyStatusMap.get(key) ?? 200;
      res.statusCode = statusCode;
      res.setHeader("content-type", "application/json");
      if (statusCode === 200) {
        res.end(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: `ok:${key.slice(-4)}` }] } }],
            answers: { ok: true },
          }),
        );
      } else {
        res.end(JSON.stringify({ error: { message: "upstream error" } }));
      }
    });

    try {
      const secrets = new SecretStore(dir);
      const logger = new Logger(dir);
      const settingsStore = new WorkbenchSettingsStore(dir);

      // 1. Legacy single-key compatibility before migration
      await secrets.set("gemini.api-key", "SyntheticLegacyKey1111");
      const service = new ModelService({
        secrets,
        logger,
        getSettings: () => settingsStore.read(),
        getTestOrigin: async () => mockGemini.origin,
        now: () => nowMs,
        random: () => 0.99,
      });

      const legacyStatus = await service.status();
      assert.equal(legacyStatus.gemini.configured, true);
      assert.equal(legacyStatus.gemini.masked, "••••1111");
      assert.equal(legacyStatus.keys.length, 1);
      assert.equal(legacyStatus.keys[0]?.id, "legacy-default");
      assert.equal(legacyStatus.keys[0]?.label, "");
      assert.equal(legacyStatus.keys[0]?.isPrimary, true);

      // 2. Adding a second key migrates to gemini.api-keys and deletes legacy file
      const afterAdd = await service.addKey("SyntheticBackupKey2222", "备用");
      assert.equal(afterAdd.keys.length, 2);
      assert.equal(await secrets.read("gemini.api-key"), null);
      const key1Id = afterAdd.keys[0]!.id;
      const key2Id = afterAdd.keys[1]!.id;

      // Duplicate key rejected with 409
      await assert.rejects(
        () => service.addKey("SyntheticLegacyKey1111"),
        (error: unknown) =>
          error instanceof Error &&
          "code" in error &&
          (error as { code?: unknown }).code === "duplicate_key" &&
          (error as { status?: unknown }).status === 409,
      );

      // 3. Primary hits 429 -> cools down 60s, immediately fails over to backup
      keyStatusMap.set("SyntheticLegacyKey1111", 429);
      keyStatusMap.set("SyntheticBackupKey2222", 200);
      requestKeys.length = 0;

      const res1 = await service.generateContent({ prompt: "hello" });
      assert.ok(res1);
      assert.deepEqual(requestKeys, ["SyntheticLegacyKey1111", "SyntheticBackupKey2222"]);

      const coolingStatus = await service.status();
      assert.equal(coolingStatus.keys[0]?.cooldownUntil, nowMs + 60_000);
      assert.equal(coolingStatus.keys[0]?.lastErrorCode, "rate_limited");
      assert.equal(coolingStatus.keys[1]?.cooldownUntil, null);

      // 4. Next request skips cooling primary and goes straight to backup
      requestKeys.length = 0;
      nowMs += 30_000;
      await service.generateContent({ prompt: "second" });
      assert.deepEqual(requestKeys, ["SyntheticBackupKey2222"]);

      // 5. After cooldown expires (> 60s), primary is tried first again and succeeds
      nowMs += 31_000;
      keyStatusMap.set("SyntheticLegacyKey1111", 200);
      requestKeys.length = 0;
      await service.generateContent({ prompt: "after-cooldown" });
      assert.deepEqual(requestKeys, ["SyntheticLegacyKey1111"]);
      const recoveredStatus = await service.status();
      assert.equal(recoveredStatus.keys[0]?.cooldownUntil, null);
      assert.equal(recoveredStatus.keys[0]?.lastErrorCode, null);

      // 6. Test 401 (5m), 402 (5m), 500 (15s) failover + single-key test clears cooldown
      keyStatusMap.set("SyntheticLegacyKey1111", 401);
      requestKeys.length = 0;
      await service.decisions({ input: "score", questions: {} });
      assert.deepEqual(requestKeys, ["SyntheticLegacyKey1111", "SyntheticBackupKey2222"]);
      assert.equal((await service.status()).keys[0]?.cooldownUntil, nowMs + 5 * 60_000);

      // Single-key test passing clears cooldown immediately
      keyStatusMap.set("SyntheticLegacyKey1111", 200);
      const tested = await service.testKey(key1Id);
      assert.equal(tested.result.ok, true);
      assert.equal(tested.status.keys[0]?.cooldownUntil, null);
      assert.equal(tested.status.keys[0]?.lastErrorCode, null);
      assert.equal(tested.status.keys[0]?.lastTest?.ok, true);

      // 402 quota_exhausted cools primary for 5m; 500 provider_failed cools backup for 15s
      keyStatusMap.set("SyntheticLegacyKey1111", 402);
      keyStatusMap.set("SyntheticBackupKey2222", 500);
      requestKeys.length = 0;
      await assert.rejects(
        () => service.generateContent({ prompt: "all-fail" }),
        (error: unknown) =>
          error instanceof Error &&
          "code" in error &&
          (error as { code?: unknown }).code === "provider_failed",
      );
      assert.deepEqual(requestKeys, ["SyntheticLegacyKey1111", "SyntheticBackupKey2222"]);
      const bothCooling = await service.status();
      assert.equal(bothCooling.keys[0]?.cooldownUntil, nowMs + 5 * 60_000);
      assert.equal(bothCooling.keys[1]?.cooldownUntil, nowMs + 15_000);

      // When ALL keys are cooling, tries earliest-expiring cooldown first (backup 15s < primary 5m)
      keyStatusMap.set("SyntheticBackupKey2222", 200);
      requestKeys.length = 0;
      await service.generateContent({ prompt: "earliest-cooldown" });
      assert.deepEqual(requestKeys, ["SyntheticBackupKey2222"]);

      // Reset cooldowns by advancing 6 minutes
      nowMs += 6 * 60_000;

      // 7. HTTP 400 (invalid_params) does NOT fail over to backup key
      keyStatusMap.set("SyntheticLegacyKey1111", 400);
      keyStatusMap.set("SyntheticBackupKey2222", 200);
      requestKeys.length = 0;
      await assert.rejects(
        () => service.generateContent({ prompt: "bad-request" }),
        (error: unknown) =>
          error instanceof Error &&
          "code" in error &&
          (error as { code?: unknown }).code === "invalid_params",
      );
      assert.deepEqual(requestKeys, ["SyntheticLegacyKey1111"]);

      // 8. Aborted signal does NOT fail over or call upstream
      const abortController = new AbortController();
      abortController.abort();
      requestKeys.length = 0;
      await assert.rejects(() =>
        service.generateContent({ prompt: "aborted", signal: abortController.signal }),
      );
      assert.deepEqual(requestKeys, []);

      // 9. Deleting all keys does NOT resurrect legacy file; generateContent throws missing_key
      await service.deleteKey(key1Id);
      await service.deleteKey(key2Id);
      const emptyStatus = await service.status();
      assert.equal(emptyStatus.keys.length, 0);
      assert.equal(emptyStatus.gemini.configured, false);
      await assert.rejects(
        () => service.generateContent({ prompt: "empty" }),
        (error: unknown) =>
          error instanceof Error &&
          "code" in error &&
          (error as { code?: unknown }).code === "missing_key",
      );

      // 10. Log file never contains plaintext keys
      await logger.close();
      const logContent = await readFile(path.join(dir, "logs", "workbench.log"), "utf8");
      assert.equal(logContent.includes("SyntheticLegacyKey1111"), false);
      assert.equal(logContent.includes("SyntheticBackupKey2222"), false);
    } finally {
      await mockGemini.close();
    }
  });
});

test("ModelService shuffles available keys randomly, preserves full timeout per attempt, and stops immediately on timeout", async () => {
  await withTempDir(async (dir) => {
    const nowMs = 1_700_000_000_000;
    const secrets = new SecretStore(dir);
    const logger = new Logger(dir);
    const settingsStore = new WorkbenchSettingsStore(dir);

    let randomQueue: number[] = [];
    const observedCalls: Array<{
      readonly apiKey: string | undefined;
      readonly timeoutMs: number | undefined;
    }> = [];
    let nextBehavior: (apiKey: string | undefined) => Promise<unknown> = async () => ({
      candidates: [{ content: { parts: [{ text: "ok" }] } }],
    });

    const fakeGemini = {
      generateContent: async (input: { readonly apiKey?: string; readonly timeoutMs?: number }) => {
        observedCalls.push({ apiKey: input.apiKey, timeoutMs: input.timeoutMs });
        return await nextBehavior(input.apiKey);
      },
      decisions: async (request: { readonly apiKey?: string }, timeoutMs?: number) => {
        observedCalls.push({ apiKey: request.apiKey, timeoutMs });
        return await nextBehavior(request.apiKey);
      },
      test: async () => ({ ok: true, latencyMs: 1, errorCode: null }),
    } as unknown as GeminiClient;

    const service = new ModelService({
      secrets,
      logger,
      getSettings: () => settingsStore.read(),
      gemini: fakeGemini,
      now: () => nowMs,
      random: () => randomQueue.shift() ?? 0.99,
    });

    await service.addKey("SyntheticRandomKey0001", "k1");
    await service.addKey("SyntheticRandomKey0002", "k2");
    await service.addKey("SyntheticRandomKey0003", "k3");

    // 1. Deterministic Fisher-Yates shuffle distributes across all 3 available keys
    // Initial order: [k1, k2, k3]
    // i=2, r=0.99 -> j=2 ([k1, k2, k3]); i=1, r=0.99 -> j=1 ([k1, k2, k3]) => picks k1
    randomQueue = [0.99, 0.99];
    observedCalls.length = 0;
    await service.generateContent({ prompt: "pick-1", timeoutMs: 9_000 });
    assert.equal(observedCalls.length, 1);
    assert.equal(observedCalls[0]?.apiKey, "SyntheticRandomKey0001");
    // Full timeoutMs passed without dividing by 3 keys
    assert.equal(observedCalls[0]?.timeoutMs, 9_000);

    // i=2, r=0.99 -> j=2 ([k1, k2, k3]); i=1, r=0.0 -> j=0 ([k2, k1, k3]) => picks k2
    randomQueue = [0.99, 0.0];
    observedCalls.length = 0;
    await service.generateContent({ prompt: "pick-2", timeoutMs: 8_000 });
    assert.equal(observedCalls.length, 1);
    assert.equal(observedCalls[0]?.apiKey, "SyntheticRandomKey0002");
    assert.equal(observedCalls[0]?.timeoutMs, 8_000);

    // i=2, r=0.0 -> j=0 ([k3, k2, k1]); i=1, r=0.99 -> j=1 ([k3, k2, k1]) => picks k3
    randomQueue = [0.0, 0.99];
    observedCalls.length = 0;
    await service.decisions({ input: "pick-3", questions: {} }, 12_000);
    assert.equal(observedCalls.length, 1);
    assert.equal(observedCalls[0]?.apiKey, "SyntheticRandomKey0003");
    assert.equal(observedCalls[0]?.timeoutMs, 12_000);

    // 2. Timeout throws immediately and NEVER calls a second key
    randomQueue = [0.99, 0.99];
    observedCalls.length = 0;
    nextBehavior = async () => {
      throw new SidecarError("timeout", "The Gemini request timed out.", 502);
    };
    await assert.rejects(
      () => service.generateContent({ prompt: "slow", timeoutMs: 8_000 }),
      (error: unknown) => error instanceof SidecarError && error.code === "timeout",
    );
    assert.equal(observedCalls.length, 1);
    assert.equal(observedCalls[0]?.apiKey, "SyntheticRandomKey0001");
    assert.equal(observedCalls[0]?.timeoutMs, 8_000);
    const afterTimeoutStatus = await service.status();
    assert.equal(afterTimeoutStatus.keys[0]?.cooldownUntil, null);

    // 3. Non-timeout fast failures (429 / 401 / 402 / 500) still cool down and fail over to next key
    randomQueue = [0.99, 0.99];
    observedCalls.length = 0;
    nextBehavior = async (apiKey) => {
      if (apiKey === "SyntheticRandomKey0001") {
        throw new SidecarError("rate_limited", "429", 502);
      }
      if (apiKey === "SyntheticRandomKey0002") {
        throw new SidecarError("provider_failed", "500", 502);
      }
      return { candidates: [{ content: { parts: [{ text: "ok-k3" }] } }] };
    };
    const failoverResult = await service.generateContent({ prompt: "failover", timeoutMs: 8_000 });
    assert.ok(failoverResult);
    assert.deepEqual(
      observedCalls.map((call) => call.apiKey),
      ["SyntheticRandomKey0001", "SyntheticRandomKey0002", "SyntheticRandomKey0003"],
    );
    assert.deepEqual(
      observedCalls.map((call) => call.timeoutMs),
      [8_000, 8_000, 8_000],
    );
    const afterFailoverStatus = await service.status();
    assert.equal(afterFailoverStatus.keys[0]?.cooldownUntil, nowMs + 60_000);
    assert.equal(afterFailoverStatus.keys[1]?.cooldownUntil, nowMs + 15_000);
    assert.equal(afterFailoverStatus.keys[2]?.cooldownUntil, null);

    await logger.close();
  });
});
