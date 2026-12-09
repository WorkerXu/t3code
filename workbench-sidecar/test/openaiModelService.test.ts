import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { LocalEnvironmentResolver, SessionAuthenticator } from "../src/auth.ts";
import { readConfig } from "../src/config.ts";
import { SidecarError } from "../src/errors.ts";
import { createServer } from "../src/server.ts";
import {
  GeminiClient,
  extractGeminiRawText,
  extractGeminiText,
} from "../src/shared/geminiClient.ts";
import { Logger } from "../src/shared/logger.ts";
import { ModelService } from "../src/shared/modelService.ts";
import {
  OpenAIClient,
  OpenAIRequestError,
  convertGeminiSchemaToJsonSchema,
} from "../src/shared/openaiClient.ts";
import { assertOpenAIModelName } from "../src/shared/sanitize.ts";
import { SecretStore } from "../src/shared/secrets.ts";
import {
  DEFAULT_OPENAI_BASE_URL,
  DEFAULT_OPENAI_MODEL,
  WorkbenchSettingsStore,
  normalizeOpenAIBaseUrl,
} from "../src/shared/settingsStore.ts";

async function startMockServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void | Promise<void>,
): Promise<{ readonly origin: string; readonly close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    void Promise.resolve(handler(req, res)).catch(() => {
      if (!res.headersSent) {
        res.statusCode = 500;
        res.end();
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${String(port)}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wb-openai-model-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("normalizeOpenAIBaseUrl and assertOpenAIModelName validate and normalize inputs", () => {
  assert.equal(normalizeOpenAIBaseUrl(undefined), DEFAULT_OPENAI_BASE_URL);
  assert.equal(normalizeOpenAIBaseUrl(""), DEFAULT_OPENAI_BASE_URL);
  assert.equal(normalizeOpenAIBaseUrl("https://api.openai.com"), "https://api.openai.com/v1");
  assert.equal(normalizeOpenAIBaseUrl("https://api.openai.com/"), "https://api.openai.com/v1");
  assert.equal(
    normalizeOpenAIBaseUrl("https://relay.example.com/v1/chat/completions"),
    "https://relay.example.com/v1",
  );
  assert.equal(normalizeOpenAIBaseUrl("http://127.0.0.1:11434/v1/"), "http://127.0.0.1:11434/v1");
  assert.throws(() => normalizeOpenAIBaseUrl("ftp://relay.example.com/v1"), SidecarError);
  assert.throws(
    () => normalizeOpenAIBaseUrl("https://user:pass@relay.example.com/v1"),
    SidecarError,
  );
  assert.throws(() => normalizeOpenAIBaseUrl("https://relay.example.com/v1?x=1"), SidecarError);

  assert.equal(assertOpenAIModelName("", DEFAULT_OPENAI_MODEL), DEFAULT_OPENAI_MODEL);
  assert.equal(
    assertOpenAIModelName("openai/gpt-4.1-mini", DEFAULT_OPENAI_MODEL),
    "openai/gpt-4.1-mini",
  );
  assert.equal(assertOpenAIModelName("qwen2.5:7b", DEFAULT_OPENAI_MODEL), "qwen2.5:7b");
  assert.throws(() => assertOpenAIModelName("../evil", DEFAULT_OPENAI_MODEL), SidecarError);
  assert.throws(() => assertOpenAIModelName("bad model", DEFAULT_OPENAI_MODEL), SidecarError);
  assert.throws(() => assertOpenAIModelName("openai/", DEFAULT_OPENAI_MODEL), SidecarError);
});

test("OpenAIClient converts Gemini schemas, handles standard & reasoning models, parses 429 metadata, and normalizes responses", async () => {
  const converted = convertGeminiSchemaToJsonSchema({
    type: "OBJECT",
    properties: {
      items: {
        type: "ARRAY",
        items: {
          type: "OBJECT",
          properties: {
            id: { type: "STRING" },
            score: { type: "INTEGER", nullable: true },
          },
          required: ["id"],
        },
      },
    },
    required: ["items"],
  });
  assert.deepEqual(converted, {
    type: "object",
    properties: {
      items: {
        type: "array",
        items: {
          type: "object",
          properties: {
            id: { type: "string" },
            score: { type: ["integer", "null"] },
          },
          required: ["id"],
        },
      },
    },
    required: ["items"],
  });

  const capturedBodies: Array<{ url: string; auth: string | null; body: Record<string, unknown> }> =
    [];
  let nextResponse: () => Response = () => new Response("{}", { status: 200 });

  const client = new OpenAIClient({
    getApiKey: async () => "sk-synthetic-openai-key-1111",
    fetchImpl: async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const headers = new Headers(init?.headers);
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      capturedBodies.push({ url, auth: headers.get("authorization"), body });
      return nextResponse();
    },
    now: () => 1_760_000_000_000,
  });

  // 1. Standard model with responseSchema
  nextResponse = () =>
    new Response(
      JSON.stringify({
        choices: [
          {
            finish_reason: "stop",
            message: { role: "assistant", content: '{"items":[{"id":"a","score":9}]}' },
          },
        ],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );

  const canonical = await client.generateContent({
    baseUrl: "https://relay.example.com/v1/",
    model: "gpt-4o-mini",
    systemInstruction: "Score items.",
    prompt: "rate a",
    temperature: 0,
    maxOutputTokens: 128,
    stopSequences: ["\n"],
    responseSchema: {
      type: "OBJECT",
      properties: { items: { type: "ARRAY", items: { type: "OBJECT" } } },
      required: ["items"],
    },
  });

  assert.equal(capturedBodies[0]?.url, "https://relay.example.com/v1/chat/completions");
  assert.equal(capturedBodies[0]?.auth, "Bearer sk-synthetic-openai-key-1111");
  assert.equal(capturedBodies[0]?.body.model, "gpt-4o-mini");
  assert.equal(capturedBodies[0]?.body.temperature, 0);
  assert.equal(capturedBodies[0]?.body.max_tokens, 128);
  assert.deepEqual(capturedBodies[0]?.body.stop, ["\n"]);
  assert.deepEqual(capturedBodies[0]?.body.response_format, { type: "json_object" });
  const sysMsg = (capturedBodies[0]!.body.messages as Array<{ role: string; content: string }>)[0]!;
  assert.equal(sysMsg.role, "system");
  assert.match(sysMsg.content, /JSON Schema/u);

  assert.equal(extractGeminiText(canonical), '{"items":[{"id":"a","score":9}]}');
  assert.equal(extractGeminiRawText(canonical), '{"items":[{"id":"a","score":9}]}');

  // 2. Reasoning / GPT-5 model uses max_completion_tokens and omits temperature/stop
  nextResponse = () =>
    new Response(
      JSON.stringify({
        choices: [{ finish_reason: "stop", message: { content: "OK" } }],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  await client.generateContent({
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-5-nano",
    prompt: "Reply OK.",
    temperature: 0,
    maxOutputTokens: 8,
    stopSequences: ["\n"],
  });
  assert.equal(capturedBodies[1]?.body.max_completion_tokens, 256);
  assert.equal("max_tokens" in capturedBodies[1]!.body, false);
  assert.equal("temperature" in capturedBodies[1]!.body, false);
  assert.equal("stop" in capturedBodies[1]!.body, false);

  // 3. 429 rate limit with x-ratelimit-reset-requests
  nextResponse = () =>
    new Response(
      JSON.stringify({
        error: {
          message: "Rate limit reached for requests per minute (RPM).",
          type: "requests",
          code: "rate_limit_exceeded",
        },
      }),
      {
        status: 429,
        headers: {
          "content-type": "application/json",
          "x-ratelimit-reset-requests": "35s",
        },
      },
    );
  await assert.rejects(
    () =>
      client.generateContent({
        baseUrl: "https://api.openai.com/v1",
        model: "gpt-4o-mini",
        prompt: "hi",
      }),
    (error: unknown) => {
      assert.ok(error instanceof OpenAIRequestError);
      assert.equal(error.code, "rate_limited");
      assert.equal(error.retryAfterMs, 35_000);
      assert.equal(error.quotaScope, "minute");
      return true;
    },
  );

  // 4. 429 insufficient_quota -> quota_exhausted
  nextResponse = () =>
    new Response(
      JSON.stringify({
        error: {
          message: "You exceeded your current quota, please check your plan and billing details.",
          type: "insufficient_quota",
          code: "insufficient_quota",
        },
      }),
      { status: 429, headers: { "content-type": "application/json" } },
    );
  await assert.rejects(
    () =>
      client.generateContent({
        baseUrl: "https://api.openai.com/v1",
        model: "gpt-4o-mini",
        prompt: "hi",
      }),
    (error: unknown) => {
      assert.ok(error instanceof OpenAIRequestError);
      assert.equal(error.code, "quota_exhausted");
      return true;
    },
  );

  // 5. Embeddings normalize vectors and replace gemini-* model with text-embedding-3-small
  nextResponse = () =>
    new Response(
      JSON.stringify({
        data: [{ index: 0, embedding: [3, 4] }],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  const vector = await client.embedContent({
    baseUrl: "https://relay.example.com/v1",
    model: "gemini-embedding-001",
    text: "hello",
    outputDimensionality: 2,
  });
  assert.equal(capturedBodies[4]?.url, "https://relay.example.com/v1/embeddings");
  assert.equal(capturedBodies[4]?.body.model, "text-embedding-3-small");
  assert.equal(capturedBodies[4]?.body.dimensions, 2);
  assert.ok(Math.abs(vector[0]! - 0.6) < 1e-6);
  assert.ok(Math.abs(vector[1]! - 0.8) < 1e-6);
});

test("ModelService manually switches between Gemini and OpenAI without cross-provider fallback and isolates pools", async () => {
  await withTempDir(async (dir) => {
    const logger = new Logger(dir);
    const secrets = new SecretStore(dir);
    const settingsStore = new WorkbenchSettingsStore(dir);

    let geminiCalls = 0;
    const openaiCalls: Array<{ key: string; url: string; model: string }> = [];
    let openaiFailKey: string | null = null;

    const gemini = new GeminiClient({
      getApiKey: async () => null,
      fetchImpl: async () => {
        geminiCalls += 1;
        return new Response(
          JSON.stringify({
            candidates: [{ finishReason: "STOP", content: { parts: [{ text: "from-gemini" }] } }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
      logger,
    });

    const openai = new OpenAIClient({
      getApiKey: async () => null,
      fetchImpl: async (input, init) => {
        const headers = new Headers(init?.headers);
        const key = (headers.get("authorization") ?? "").replace(/^Bearer\s+/u, "");
        const body = JSON.parse(String(init?.body ?? "{}")) as { model?: string };
        openaiCalls.push({
          key,
          url: typeof input === "string" ? input : input.toString(),
          model: body.model ?? "",
        });
        if (openaiFailKey === "*" || openaiFailKey === key) {
          return new Response(
            JSON.stringify({
              error: { code: "rate_limit_exceeded", message: "Rate limit per minute" },
            }),
            {
              status: 429,
              headers: { "content-type": "application/json", "retry-after": "30" },
            },
          );
        }
        return new Response(
          JSON.stringify({
            choices: [
              { finish_reason: "stop", message: { content: `from-openai:${key.slice(-4)}` } },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
      logger,
    });

    const service = new ModelService({
      secrets,
      logger,
      getSettings: () => settingsStore.read(),
      updateSettings: (patch) => settingsStore.update(patch),
      gemini,
      openai,
      random: () => 0.99,
    });

    // Add both Gemini and OpenAI keys
    await service.addKey("AIzaSyntheticGeminiKey0001", "g1", "gemini");
    await service.addKey("sk-synthetic-openai-key-1111", "o1", "openai");
    const statusAfterAdd = await service.addKey("sk-synthetic-openai-key-2222", "o2", "openai");

    assert.equal(statusAfterAdd.provider, "gemini");
    assert.equal(statusAfterAdd.keys.length, 1);
    assert.equal(statusAfterAdd.openai.keys.length, 2);
    assert.equal(statusAfterAdd.openai.baseUrl, DEFAULT_OPENAI_BASE_URL);
    assert.equal(statusAfterAdd.openai.modelName, DEFAULT_OPENAI_MODEL);

    // Default provider is Gemini -> only Gemini is called
    const geminiRes = await service.generateContent({ prompt: "hello" });
    assert.equal(extractGeminiText(geminiRes), "from-gemini");
    assert.equal(geminiCalls, 1);
    assert.equal(openaiCalls.length, 0);

    // Manually switch to OpenAI + custom Base URL + custom model
    const switched = await service.updateConfig({
      provider: "openai",
      openaiBaseUrl: "https://proxy.example.com/v1/",
      openaiModel: "gpt-4.1-mini",
    });
    assert.equal(switched.provider, "openai");
    assert.equal(switched.modelName, "gpt-4.1-mini");
    assert.equal(switched.configured, true);
    assert.equal(switched.openai.baseUrl, "https://proxy.example.com/v1");

    // OpenAI key1 hits 429 -> fails over to OpenAI key2 (within OpenAI pool), never touches Gemini
    openaiFailKey = "sk-synthetic-openai-key-1111";
    const openaiRes = await service.generateContent({ prompt: "hello" });
    assert.equal(extractGeminiText(openaiRes), "from-openai:2222");
    assert.equal(geminiCalls, 1);
    assert.equal(openaiCalls.length, 2);
    assert.equal(openaiCalls[0]?.url, "https://proxy.example.com/v1/chat/completions");
    assert.equal(openaiCalls[0]?.model, "gpt-4.1-mini");

    // If ALL OpenAI keys fail, it MUST throw instead of falling back to Gemini
    openaiFailKey = "*";
    await assert.rejects(
      () => service.generateContent({ prompt: "hello" }),
      (error: unknown) => error instanceof SidecarError && error.code === "rate_limited",
    );
    assert.equal(geminiCalls, 1);

    // Updating OpenAI baseUrl clears stale OpenAI key cooldowns
    const cooledStatus = await service.status();
    assert.ok(cooledStatus.openai.keys.some((k) => k.cooldownUntil !== null));
    const resetStatus = await service.updateConfig({
      openaiBaseUrl: "https://proxy2.example.com/v1",
    });
    assert.ok(resetStatus.openai.keys.every((k) => k.cooldownUntil === null));
  });
});

test("Sidecar HTTP routes support model-service config switching and OpenAI key CRUD + test", async () => {
  await withTempDir(async (dir) => {
    let sessionPermissions = ["orchestration:read", "orchestration:operate"];
    const mockT3 = await startMockServer((req, res) => {
      if (req.url === "/.well-known/t3/environment") {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ environmentId: "env-local" }));
        return;
      }
      if (req.url === "/api/auth/session") {
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            authenticated: true,
            permissions: sessionPermissions,
            scopes: sessionPermissions,
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end();
    });

    const mockOpenAI = await startMockServer(async (req, res) => {
      const auth = req.headers.authorization;
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { model?: string };
      res.setHeader("content-type", "application/json");
      if (auth === "Bearer sk-invalid-key-9999") {
        res.statusCode = 401;
        res.end(JSON.stringify({ error: { message: "Invalid key" } }));
        return;
      }
      res.end(
        JSON.stringify({
          choices: [{ finish_reason: "stop", message: { content: `OK:${body.model ?? ""}` } }],
        }),
      );
    });

    const config = readConfig({
      HOME: dir,
      T3_SERVER_ORIGIN: mockT3.origin,
      T3_STATE_DIR: path.join(dir, "t3"),
      WORKBENCH_DATA_DIR: path.join(dir, "wb"),
    });
    const logger = new Logger(config.workbenchDataDir);
    const secrets = new SecretStore(config.workbenchDataDir);
    const settingsStore = new WorkbenchSettingsStore(config.workbenchDataDir);
    const modelService = new ModelService({
      secrets,
      logger,
      getSettings: () => settingsStore.read(),
      updateSettings: (patch) => settingsStore.update(patch),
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
      // Read-only session cannot update config
      sessionPermissions = ["orchestration:read"];
      const forbiddenConfig = await fetch(`${base}/api/workbench/model-service/config`, {
        method: "PUT",
        headers: authHeaders,
        body: JSON.stringify({ environmentId: "env-local", provider: "openai" }),
      });
      assert.equal(forbiddenConfig.status, 403);

      sessionPermissions = ["orchestration:read", "orchestration:operate"];

      // Save OpenAI baseUrl, model, and switch active provider
      const configRes = await fetch(`${base}/api/workbench/model-service/config`, {
        method: "PUT",
        headers: authHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          provider: "openai",
          openaiBaseUrl: `${mockOpenAI.origin}/v1`,
          openaiModel: "gpt-4.1-nano",
        }),
      });
      assert.equal(configRes.status, 200);
      const configBody = (await configRes.json()) as {
        provider: string;
        modelName: string;
        openai: { baseUrl: string; modelName: string; keys: Array<{ id: string }> };
      };
      assert.equal(configBody.provider, "openai");
      assert.equal(configBody.modelName, "gpt-4.1-nano");
      assert.equal(configBody.openai.baseUrl, `${mockOpenAI.origin}/v1`);

      // Add 2 OpenAI keys
      const add1 = await fetch(`${base}/api/workbench/model-service/keys`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          provider: "openai",
          key: "sk-valid-openai-1111",
          label: "主力",
        }),
      });
      assert.equal(add1.status, 200);
      const add1Body = (await add1.json()) as { openai: { keys: Array<{ id: string }> } };
      const key1Id = add1Body.openai.keys[0]!.id;

      const add2 = await fetch(`${base}/api/workbench/model-service/keys`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          provider: "openai",
          key: "sk-invalid-key-9999",
          label: "备用",
        }),
      });
      assert.equal(add2.status, 200);
      const add2Body = (await add2.json()) as { openai: { keys: Array<{ id: string }> } };
      const key2Id = add2Body.openai.keys[1]!.id;

      // Test valid key1 -> ok
      const test1 = await fetch(
        `${base}/api/workbench/model-service/keys/${encodeURIComponent(key1Id)}/test`,
        {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ environmentId: "env-local", provider: "openai" }),
        },
      );
      assert.equal(test1.status, 200);
      const test1Body = (await test1.json()) as { provider: string; result: { ok: boolean } };
      assert.equal(test1Body.provider, "openai");
      assert.equal(test1Body.result.ok, true);

      // Test invalid key2 -> unauthorized
      const test2 = await fetch(
        `${base}/api/workbench/model-service/keys/${encodeURIComponent(key2Id)}/test`,
        {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ environmentId: "env-local", provider: "openai" }),
        },
      );
      assert.equal(test2.status, 200);
      const test2Body = (await test2.json()) as {
        result: { ok: boolean; errorCode: string | null };
      };
      assert.equal(test2Body.result.ok, false);
      assert.equal(test2Body.result.errorCode, "unauthorized");

      // Promote key2
      const promoteRes = await fetch(
        `${base}/api/workbench/model-service/keys/${encodeURIComponent(key2Id)}/promote`,
        {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ environmentId: "env-local", provider: "openai" }),
        },
      );
      assert.equal(promoteRes.status, 200);
      const promoteBody = (await promoteRes.json()) as { openai: { keys: Array<{ id: string }> } };
      assert.equal(promoteBody.openai.keys[0]!.id, key2Id);

      // Delete key2
      const deleteRes = await fetch(
        `${base}/api/workbench/model-service/keys/${encodeURIComponent(key2Id)}?environmentId=env-local&provider=openai`,
        {
          method: "DELETE",
          headers: { origin: base, cookie: "t3_session=valid" },
        },
      );
      assert.equal(deleteRes.status, 200);
      const deleteBody = (await deleteRes.json()) as { openai: { keys: Array<{ id: string }> } };
      assert.deepEqual(
        deleteBody.openai.keys.map((k) => k.id),
        [key1Id],
      );
    } finally {
      await new Promise<void>((resolve) => sidecar.close(() => resolve()));
      await mockOpenAI.close();
      await mockT3.close();
    }
  });
});
