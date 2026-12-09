import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import http, { type IncomingMessage, type Server, type ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";

import { LocalEnvironmentResolver, SessionAuthenticator } from "../src/auth.ts";
import type { SidecarConfig } from "../src/config.ts";
import { createServer } from "../src/server.ts";
import { GeminiClient } from "../src/shared/geminiClient.ts";
import { ensureLocalApiToken, matchesBearerToken } from "../src/shared/localApiToken.ts";
import { Logger } from "../src/shared/logger.ts";
import { ModelService } from "../src/shared/modelService.ts";
import { SecretStore } from "../src/shared/secrets.ts";
import { WorkbenchSettingsStore } from "../src/shared/settingsStore.ts";
import type { Installer } from "../src/skills/installer.ts";
import type { SkillsShService } from "../src/skills/skills-sh.ts";
import type { ThreadLaunchRelationReader } from "../src/state/ThreadLaunchRelations.ts";
import { deferred, jsonResponse, recordingFetch } from "./helpers.ts";

const TEST_TOKEN = "a".repeat(64);

function makeConfig(dataDir: string): SidecarConfig {
  return {
    host: "127.0.0.1",
    port: 0,
    t3ServerOrigin: "http://127.0.0.1:5733",
    t3StateDir: path.join(dataDir, "state"),
    t3DatabasePath: path.join(dataDir, "state", "statev2.sqlite"),
    workbenchDataDir: dataDir,
    homeDir: dataDir,
    magpieBaseUrl: "http://127.0.0.1:3881",
    magpieWebKey: null,
    magpieConfigDir: path.join(dataDir, "magpie"),
    magpieLibraryDir: path.join(dataDir, "magpie", "library"),
    allowedOrigins: [],
    trustedProxyProto: false,
    githubToken: null,
    geminiTestOrigin: null,
    fetchTimeoutMs: 5000,
  };
}

function makeStubServer(options: {
  readonly dataDir: string;
  readonly localApiToken?: string;
  readonly modelService?: ModelService;
  readonly settingsStore?: WorkbenchSettingsStore;
}): Server {
  const config = makeConfig(options.dataDir);
  const envFetch = recordingFetch(() => jsonResponse({ environmentId: "env-local" }));
  const authFetch = recordingFetch(() =>
    jsonResponse({ authenticated: false, permissions: [] }),
  );
  return createServer({
    config,
    skills: {} as SkillsShService,
    installer: {} as Installer,
    auth: new SessionAuthenticator({
      origin: config.t3ServerOrigin,
      fetchImpl: authFetch.fetch,
    }),
    localEnvironment: new LocalEnvironmentResolver({
      origin: config.t3ServerOrigin,
      fetchImpl: envFetch.fetch,
    }),
    threadLaunchRelations: {
      listForThread: async () => ({ threadId: "", relations: [], truncated: false }),
    } as ThreadLaunchRelationReader,
    ...(options.settingsStore ? { settingsStore: options.settingsStore } : {}),
    ...(options.modelService ? { modelService: options.modelService } : {}),
    ...(options.localApiToken !== undefined ? { localApiToken: options.localApiToken } : {}),
  });
}

async function withLocalServer(
  options: {
    readonly localApiToken?: string;
    readonly modelService?: ModelService;
    readonly settingsStore?: WorkbenchSettingsStore;
  },
  run: (ctx: {
    readonly baseUrl: string;
    readonly server: Server;
    readonly dataDir: string;
  }) => Promise<void>,
): Promise<void> {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "wb-local-proxy-"));
  const server = makeStubServer({
    dataDir,
    ...(options.localApiToken !== undefined ? { localApiToken: options.localApiToken } : {}),
    ...(options.modelService ? { modelService: options.modelService } : {}),
    ...(options.settingsStore ? { settingsStore: options.settingsStore } : {}),
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  try {
    await run({ baseUrl: `http://127.0.0.1:${String(port)}`, server, dataDir });
  } finally {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    await fs.rm(dataDir, { recursive: true, force: true });
  }
}

function rawRequest(
  baseUrl: string,
  pathname: string,
  init: {
    readonly method?: string;
    readonly headers?: Readonly<Record<string, string>>;
    readonly body?: string;
  } = {},
): Promise<{
  readonly status: number;
  readonly text: string;
  readonly json: unknown;
}> {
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
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json: unknown = null;
          try {
            json = JSON.parse(text);
          } catch {
            json = null;
          }
          resolve({ status: response.statusCode ?? 0, text, json });
        });
      },
    );
    request.on("error", reject);
    if (init.body !== undefined) request.write(init.body);
    request.end();
  });
}

async function syntheticRequest(
  server: Server,
  input: {
    readonly method: string;
    readonly url: string;
    readonly remoteAddress?: string;
    readonly headers?: Readonly<Record<string, string>>;
    readonly body?: string;
  },
): Promise<{ readonly status: number; readonly json: unknown }> {
  const stream = Readable.from(input.body ? [Buffer.from(input.body, "utf8")] : []);
  const req = Object.assign(stream, {
    method: input.method,
    url: input.url,
    headers: { ...(input.headers ?? {}) },
    socket: { remoteAddress: input.remoteAddress },
  }) as unknown as IncomingMessage;

  const done = deferred<{ readonly status: number; readonly json: unknown }>();
  const emitter = new EventEmitter();
  const headers = new Map<string, string>();
  const res = Object.assign(emitter, {
    statusCode: 200,
    headersSent: false,
    writableEnded: false,
    writableFinished: false,
    destroyed: false,
    setHeader(name: string, value: string) {
      headers.set(name.toLowerCase(), String(value));
    },
    end(chunk?: string | Buffer) {
      this.headersSent = true;
      this.writableEnded = true;
      this.writableFinished = true;
      const text = chunk === undefined ? "" : Buffer.isBuffer(chunk) ? chunk.toString("utf8") : chunk;
      let json: unknown = null;
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
      done.resolve({ status: this.statusCode, json });
      return this;
    },
  }) as unknown as ServerResponse;

  server.emit("request", req, res);
  return done.promise;
}

function geminiTextResponse(text: string): Response {
  return jsonResponse({
    candidates: [
      {
        finishReason: "STOP",
        content: {
          parts: [{ text }],
        },
      },
    ],
  });
}

test("ensureLocalApiToken creates a 0600 file on first run, reuses it, and registers with logger", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wb-local-token-"));
  try {
    const secrets = new SecretStore(dir);
    const logger = new Logger(dir);

    const first = await ensureLocalApiToken(secrets, logger);
    assert.match(first, /^[a-f0-9]{64}$/u);

    const tokenFile = path.join(dir, "secrets", "local-api.token.secret");
    const dirStat = await fs.stat(path.join(dir, "secrets"));
    const fileStat = await fs.stat(tokenFile);
    assert.equal(dirStat.mode & 0o777, 0o700);
    assert.equal(fileStat.mode & 0o777, 0o600);
    assert.equal((await fs.readFile(tokenFile, "utf8")).trim(), first);

    const second = await ensureLocalApiToken(secrets, logger);
    assert.equal(second, first);

    await logger.info("token_check", { message: `leaked=${first}` });
    await logger.close();
    const logContent = await fs.readFile(path.join(dir, "logs", "workbench.log"), "utf8");
    assert.equal(logContent.includes(first), false);
    assert.ok(logContent.includes("[redacted]"));

    // Invalid short token gets replaced automatically
    await secrets.set("local-api.token", "too-short");
    const regenerated = await ensureLocalApiToken(secrets);
    assert.match(regenerated, /^[a-f0-9]{64}$/u);
    assert.notEqual(regenerated, "too-short");
    assert.equal(await ensureLocalApiToken(secrets), regenerated);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("matchesBearerToken validates bearer tokens in constant time", () => {
  assert.equal(matchesBearerToken(`Bearer ${TEST_TOKEN}`, TEST_TOKEN), true);
  assert.equal(matchesBearerToken(`bearer ${TEST_TOKEN}`, TEST_TOKEN), true);
  assert.equal(matchesBearerToken(`  Bearer   ${TEST_TOKEN}  `, TEST_TOKEN), true);
  assert.equal(matchesBearerToken(undefined, TEST_TOKEN), false);
  assert.equal(matchesBearerToken("", TEST_TOKEN), false);
  assert.equal(matchesBearerToken(`Basic ${TEST_TOKEN}`, TEST_TOKEN), false);
  assert.equal(matchesBearerToken(`Bearer ${"b".repeat(64)}`, TEST_TOKEN), false);
  assert.equal(matchesBearerToken("Bearer short", TEST_TOKEN), false);
  assert.equal(matchesBearerToken(`Bearer ${TEST_TOKEN} extra`, TEST_TOKEN), false);
  assert.equal(matchesBearerToken(`Bearer ${TEST_TOKEN}`, ""), false);
});

test("internal model-service routes enforce all 4 security layers", async () => {
  const mockModelService = {
    status: async () => ({
      provider: "gemini" as const,
      modelName: "gemini-3.5-flash-lite",
      timeoutMs: 20_000,
      gemini: { configured: true, masked: "••••1234" },
      keys: [],
    }),
    generateContent: async () => ({
      candidates: [{ content: { parts: [{ text: "ok" }] } }],
    }),
  } as unknown as ModelService;

  // Layer 1: unconfigured token -> 503
  await withLocalServer({ modelService: mockModelService }, async ({ baseUrl }) => {
    const res = await rawRequest(baseUrl, "/internal/model-service/status", {
      headers: { authorization: `Bearer ${TEST_TOKEN}` },
    });
    assert.equal(res.status, 503);
    assert.equal((res.json as { error: { code: string } }).error.code, "service_unavailable");
  });

  await withLocalServer(
    { localApiToken: TEST_TOKEN, modelService: mockModelService },
    async ({ baseUrl, server }) => {
      // Layer 2: non-loopback socket remoteAddress -> 403 even with valid token
      for (const remoteAddress of ["203.0.113.10", "10.0.0.5", undefined]) {
        const refused = await syntheticRequest(server, {
          method: "GET",
          url: "/internal/model-service/status",
          ...(remoteAddress !== undefined ? { remoteAddress } : {}),
          headers: { authorization: `Bearer ${TEST_TOKEN}` },
        });
        assert.equal(refused.status, 403);
        assert.equal((refused.json as { error: { code: string } }).error.code, "local_only_refused");
      }

      // Layer 2 accepts IPv6 loopback and IPv4-mapped IPv6 loopback
      for (const loopback of ["::1", "::ffff:127.0.0.1"]) {
        const ok = await syntheticRequest(server, {
          method: "GET",
          url: "/internal/model-service/status",
          remoteAddress: loopback,
          headers: { authorization: `Bearer ${TEST_TOKEN}` },
        });
        assert.equal(ok.status, 200);
      }

      // Layer 3: proxy & browser headers -> 403 even with valid token
      const forbiddenHeaders: ReadonlyArray<readonly [string, string]> = [
        ["x-forwarded-for", "127.0.0.1"],
        ["x-forwarded-host", "t3.example.com"],
        ["x-forwarded-proto", "https"],
        ["forwarded", "for=127.0.0.1"],
        ["cf-connecting-ip", "203.0.113.1"],
        ["origin", "http://127.0.0.1:3880"],
        ["sec-fetch-site", "same-origin"],
      ];
      for (const [headerName, headerValue] of forbiddenHeaders) {
        const statusRes = await rawRequest(baseUrl, "/internal/model-service/status", {
          headers: {
            authorization: `Bearer ${TEST_TOKEN}`,
            [headerName]: headerValue,
          },
        });
        assert.equal(statusRes.status, 403, `status should reject ${headerName}`);
        assert.equal(
          (statusRes.json as { error: { code: string } }).error.code,
          "local_only_refused",
        );

        const genRes = await rawRequest(baseUrl, "/internal/model-service/generate", {
          method: "POST",
          headers: {
            authorization: `Bearer ${TEST_TOKEN}`,
            "content-type": "application/json",
            [headerName]: headerValue,
          },
          body: JSON.stringify({ prompt: "hello" }),
        });
        assert.equal(genRes.status, 403, `generate should reject ${headerName}`);
        assert.equal(
          (genRes.json as { error: { code: string } }).error.code,
          "local_only_refused",
        );
      }

      // Layer 4: missing/invalid bearer token -> 401
      for (const authHeader of [undefined, "Basic dXNlcjpwYXNz", `Bearer ${"0".repeat(64)}`]) {
        const headers: Record<string, string> = authHeader ? { authorization: authHeader } : {};
        const statusRes = await rawRequest(baseUrl, "/internal/model-service/status", { headers });
        assert.equal(statusRes.status, 401);
        assert.equal((statusRes.json as { error: { code: string } }).error.code, "unauthorized");

        const genRes = await rawRequest(baseUrl, "/internal/model-service/generate", {
          method: "POST",
          headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify({ prompt: "hello" }),
        });
        assert.equal(genRes.status, 401);
        assert.equal((genRes.json as { error: { code: string } }).error.code, "unauthorized");
      }

      // Wrong HTTP methods -> 405
      const wrongStatusMethod = await rawRequest(baseUrl, "/internal/model-service/status", {
        method: "POST",
        headers: { authorization: `Bearer ${TEST_TOKEN}` },
      });
      assert.equal(wrongStatusMethod.status, 405);

      const wrongGenMethod = await rawRequest(baseUrl, "/internal/model-service/generate", {
        method: "GET",
        headers: { authorization: `Bearer ${TEST_TOKEN}` },
      });
      assert.equal(wrongGenMethod.status, 405);
    },
  );

  // Missing modelService -> 503
  await withLocalServer({ localApiToken: TEST_TOKEN }, async ({ baseUrl }) => {
    const statusRes = await rawRequest(baseUrl, "/internal/model-service/status", {
      headers: { authorization: `Bearer ${TEST_TOKEN}` },
    });
    assert.equal(statusRes.status, 503);
    assert.equal((statusRes.json as { error: { code: string } }).error.code, "service_unavailable");

    const genRes = await rawRequest(baseUrl, "/internal/model-service/generate", {
      method: "POST",
      headers: {
        authorization: `Bearer ${TEST_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ prompt: "hello" }),
    });
    assert.equal(genRes.status, 503);
    assert.equal((genRes.json as { error: { code: string } }).error.code, "service_unavailable");
  });
});

test("GET /internal/model-service/status returns metadata without leaking keys, masks, or key IDs", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wb-local-status-"));
  try {
    const secrets = new SecretStore(dir);
    const logger = new Logger(dir);
    const settingsStore = new WorkbenchSettingsStore(dir);
    await settingsStore.update({ geminiModel: "gemini-2.5-flash", geminiTimeoutMs: 25_000 });
    const modelService = new ModelService({
      secrets,
      logger,
      getSettings: () => settingsStore.read(),
    });

    await withLocalServer({ localApiToken: TEST_TOKEN, modelService, settingsStore }, async ({ baseUrl }) => {
      // Unconfigured state (0 keys)
      const emptyRes = await rawRequest(baseUrl, "/internal/model-service/status", {
        headers: { authorization: `Bearer ${TEST_TOKEN}` },
      });
      assert.equal(emptyRes.status, 200);
      assert.deepEqual(emptyRes.json, {
        ok: true,
        provider: "gemini",
        modelName: "gemini-2.5-flash",
        timeoutMs: 25_000,
        configured: false,
        keyCount: 0,
      });

      // Add 2 keys and confirm zero secret/mask/id leakage
      const rawKey1 = "AIzaSyntheticPrimaryKey1111";
      const rawKey2 = "AIzaSyntheticBackupKey2222";
      const fullStatus = await modelService.addKey(rawKey1, "primary-secret-label");
      const fullStatus2 = await modelService.addKey(rawKey2, "backup-secret-label");
      const keyIds = fullStatus2.keys.map((entry) => entry.id);
      assert.equal(fullStatus.keys.length, 1);
      assert.equal(keyIds.length, 2);

      const res = await rawRequest(baseUrl, "/internal/model-service/status", {
        headers: { authorization: `Bearer ${TEST_TOKEN}` },
      });
      assert.equal(res.status, 200);
      assert.deepEqual(res.json, {
        ok: true,
        provider: "gemini",
        modelName: "gemini-2.5-flash",
        timeoutMs: 25_000,
        configured: true,
        keyCount: 2,
      });
      assert.equal(res.text.includes(rawKey1), false);
      assert.equal(res.text.includes(rawKey2), false);
      assert.equal(res.text.includes("1111"), false);
      assert.equal(res.text.includes("2222"), false);
      assert.equal(res.text.includes("••••"), false);
      assert.equal(res.text.includes("primary-secret-label"), false);
      assert.equal(res.text.includes("backup-secret-label"), false);
      for (const id of keyIds) {
        assert.equal(res.text.includes(id), false);
      }
    });
    await logger.close();
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("POST /internal/model-service/generate proxies Gemini with failover, schema parsing, and validation", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wb-local-generate-"));
  try {
    const secrets = new SecretStore(dir);
    const logger = new Logger(dir);
    const settingsStore = new WorkbenchSettingsStore(dir);
    await settingsStore.update({ geminiModel: "gemini-2.5-flash" });

    let nextHandler: (requestBody: Record<string, unknown>, apiKey: string) => Response = () =>
      geminiTextResponse("default");

    const recorded = recordingFetch((request) => {
      const parsedBody = request.body ? (JSON.parse(request.body) as Record<string, unknown>) : {};
      return nextHandler(parsedBody, request.headers["x-goog-api-key"] ?? "");
    });

    const gemini = new GeminiClient({
      getApiKey: async () => null,
      fetchImpl: recorded.fetch,
      logger,
    });
    const modelService = new ModelService({
      secrets,
      logger,
      getSettings: () => settingsStore.read(),
      gemini,
      random: () => 0.99,
    });
    await modelService.addKey("AIzaSyntheticKeyAlpha1111", "alpha");
    await modelService.addKey("AIzaSyntheticKeyBeta2222", "beta");

    await withLocalServer(
      { localApiToken: TEST_TOKEN, modelService, settingsStore },
      async ({ baseUrl }) => {
        // 1. Plain text generation + failover from first key (429) to second key (200)
        let attempts = 0;
        nextHandler = (_body, _apiKey) => {
          attempts += 1;
          if (attempts === 1) {
            return jsonResponse({ error: { message: "rate limited" } }, 429);
          }
          return geminiTextResponse("Hello from failover key");
        };
        const plainRes = await rawRequest(baseUrl, "/internal/model-service/generate", {
          method: "POST",
          headers: {
            authorization: `Bearer ${TEST_TOKEN}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            prompt: "Say hello",
            systemInstruction: "Be brief.",
            temperature: 0.2,
            maxOutputTokens: 256,
            thinkingLevel: "minimal",
            timeoutMs: 15_000,
          }),
        });
        assert.equal(plainRes.status, 200);
        assert.equal(attempts, 2);
        assert.deepEqual(plainRes.json, {
          ok: true,
          provider: "gemini",
          model: "gemini-2.5-flash",
          text: "Hello from failover key",
          json: null,
        });
        const lastUpstream = recorded.requests.at(-1);
        assert.ok(lastUpstream?.url.includes("/v1beta/models/gemini-2.5-flash:generateContent"));
        const upstreamBody = JSON.parse(lastUpstream?.body ?? "{}") as {
          systemInstruction?: { parts: Array<{ text: string }> };
          generationConfig?: {
            temperature?: number;
            maxOutputTokens?: number;
            thinkingConfig?: { thinkingLevel: string };
          };
        };
        assert.equal(upstreamBody.systemInstruction?.parts[0]?.text, "Be brief.");
        assert.equal(upstreamBody.generationConfig?.temperature, 0.2);
        assert.equal(upstreamBody.generationConfig?.maxOutputTokens, 256);
        assert.equal(upstreamBody.generationConfig?.thinkingConfig?.thinkingLevel, "minimal");

        // 2. Structured JSON responseSchema (raw JSON)
        nextHandler = () => geminiTextResponse('{"summary":"all good","count":3}');
        const schemaRes = await rawRequest(baseUrl, "/internal/model-service/generate", {
          method: "POST",
          headers: {
            authorization: `Bearer ${TEST_TOKEN}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            prompt: "Summarize",
            responseSchema: {
              type: "OBJECT",
              properties: {
                summary: { type: "STRING" },
                count: { type: "INTEGER" },
              },
              required: ["summary", "count"],
            },
            thinkingLevel: "low",
          }),
        });
        assert.equal(schemaRes.status, 200);
        assert.deepEqual(schemaRes.json, {
          ok: true,
          provider: "gemini",
          model: "gemini-2.5-flash",
          text: '{"summary":"all good","count":3}',
          json: { summary: "all good", count: 3 },
        });

        // 3. Structured JSON wrapped in markdown code fences
        nextHandler = () => geminiTextResponse('```json\n{"ok":true,"items":["a","b"]}\n```');
        const fencedRes = await rawRequest(baseUrl, "/internal/model-service/generate", {
          method: "POST",
          headers: {
            authorization: `Bearer ${TEST_TOKEN}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            prompt: "Return fenced JSON",
            responseSchema: { type: "OBJECT" },
          }),
        });
        assert.equal(fencedRes.status, 200);
        assert.deepEqual(fencedRes.json, {
          ok: true,
          provider: "gemini",
          model: "gemini-2.5-flash",
          text: '```json\n{"ok":true,"items":["a","b"]}\n```',
          json: { ok: true, items: ["a", "b"] },
        });

        // 4. Structured JSON request with invalid JSON text -> json: null
        nextHandler = () => geminiTextResponse("not valid json at all");
        const invalidJsonTextRes = await rawRequest(baseUrl, "/internal/model-service/generate", {
          method: "POST",
          headers: {
            authorization: `Bearer ${TEST_TOKEN}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            prompt: "Return invalid JSON",
            responseSchema: { type: "OBJECT" },
          }),
        });
        assert.equal(invalidJsonTextRes.status, 200);
        assert.deepEqual(invalidJsonTextRes.json, {
          ok: true,
          provider: "gemini",
          model: "gemini-2.5-flash",
          text: "not valid json at all",
          json: null,
        });

        // 5. Large prompt (~100 KB, above default 64 KB cap and within 128 KB limit)
        nextHandler = () => geminiTextResponse("large ok");
        const largePromptRes = await rawRequest(baseUrl, "/internal/model-service/generate", {
          method: "POST",
          headers: {
            authorization: `Bearer ${TEST_TOKEN}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ prompt: "x".repeat(100 * 1024) }),
        });
        assert.equal(largePromptRes.status, 200);
        assert.equal((largePromptRes.json as { text: string }).text, "large ok");

        // 6. Body larger than 256 KB -> 413
        const hugeRes = await rawRequest(baseUrl, "/internal/model-service/generate", {
          method: "POST",
          headers: {
            authorization: `Bearer ${TEST_TOKEN}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ prompt: "x".repeat(260 * 1024) }),
        });
        assert.equal(hugeRes.status, 413);
        assert.equal((hugeRes.json as { error: { code: string } }).error.code, "body_too_large");

        // 7. Non-JSON content-type -> 415
        const badMedia = await rawRequest(baseUrl, "/internal/model-service/generate", {
          method: "POST",
          headers: {
            authorization: `Bearer ${TEST_TOKEN}`,
            "content-type": "text/plain",
          },
          body: "prompt=hello",
        });
        assert.equal(badMedia.status, 415);
        assert.equal(
          (badMedia.json as { error: { code: string } }).error.code,
          "unsupported_media_type",
        );

        // 8. Validation errors -> 400
        const invalidPayloads: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
          ["missing prompt", {}],
          ["empty prompt", { prompt: "" }],
          ["whitespace prompt", { prompt: "   " }],
          ["too-long prompt", { prompt: "a".repeat(128 * 1024 + 1) }],
          ["non-string systemInstruction", { prompt: "hi", systemInstruction: 123 }],
          ["too-long systemInstruction", { prompt: "hi", systemInstruction: "s".repeat(16 * 1024 + 1) }],
          ["array responseSchema", { prompt: "hi", responseSchema: [] }],
          ["null responseSchema", { prompt: "hi", responseSchema: null }],
          ["negative temperature", { prompt: "hi", temperature: -0.1 }],
          ["too-high temperature", { prompt: "hi", temperature: 2.1 }],
          ["string temperature", { prompt: "hi", temperature: "0.5" }],
          ["zero maxOutputTokens", { prompt: "hi", maxOutputTokens: 0 }],
          ["too-high maxOutputTokens", { prompt: "hi", maxOutputTokens: 16_385 }],
          ["float maxOutputTokens", { prompt: "hi", maxOutputTokens: 12.5 }],
          ["invalid thinkingLevel", { prompt: "hi", thinkingLevel: "high" }],
          ["too-low timeoutMs", { prompt: "hi", timeoutMs: 999 }],
          ["too-high timeoutMs", { prompt: "hi", timeoutMs: 120_001 }],
          ["float timeoutMs", { prompt: "hi", timeoutMs: 1500.5 }],
        ];
        for (const [label, payload] of invalidPayloads) {
          const res = await rawRequest(baseUrl, "/internal/model-service/generate", {
            method: "POST",
            headers: {
              authorization: `Bearer ${TEST_TOKEN}`,
              "content-type": "application/json",
            },
            body: JSON.stringify(payload),
          });
          assert.equal(res.status, 400, `expected 400 for ${label}`);
          assert.equal((res.json as { error: { code: string } }).error.code, "invalid_request");
        }
      },
    );
    await logger.close();
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("POST /internal/model-service/generate aborts in-flight Gemini call on client disconnect", async () => {
  const started = deferred<void>();
  const aborted = deferred<void>();

  const mockModelService = {
    status: async () => ({
      provider: "gemini" as const,
      modelName: "gemini-3.5-flash-lite",
      timeoutMs: 20_000,
      gemini: { configured: true, masked: "••••9999" },
      keys: [],
    }),
    generateContent: async (input: { readonly signal?: AbortSignal }) => {
      started.resolve();
      return await new Promise((_resolve, reject) => {
        if (input.signal?.aborted) {
          aborted.resolve();
          reject(new Error("aborted"));
          return;
        }
        input.signal?.addEventListener(
          "abort",
          () => {
            aborted.resolve();
            reject(new Error("aborted"));
          },
          { once: true },
        );
      });
    },
  } as unknown as ModelService;

  await withLocalServer(
    { localApiToken: TEST_TOKEN, modelService: mockModelService },
    async ({ baseUrl }) => {
      const url = new URL(baseUrl);
      const req = http.request({
        hostname: url.hostname,
        port: url.port,
        path: "/internal/model-service/generate",
        method: "POST",
        headers: {
          authorization: `Bearer ${TEST_TOKEN}`,
          "content-type": "application/json",
        },
      });
      req.on("error", () => undefined);
      req.end(JSON.stringify({ prompt: "hang until aborted" }));

      await started.promise;
      req.destroy();
      await aborted.promise;
    },
  );
});
