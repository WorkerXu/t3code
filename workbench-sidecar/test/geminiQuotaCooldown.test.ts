import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { SidecarError } from "../src/errors.ts";
import { GeminiClient, GeminiRequestError } from "../src/shared/geminiClient.ts";
import { Logger } from "../src/shared/logger.ts";
import { ModelService } from "../src/shared/modelService.ts";
import { SecretStore } from "../src/shared/secrets.ts";
import { WorkbenchSettingsStore } from "../src/shared/settingsStore.ts";

async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wb-gemini-quota-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function makeDailyQuota429Body(retryDelay?: string, messageOverride?: string): unknown {
  const details: Record<string, unknown>[] = [
    {
      "@type": "type.googleapis.com/google.rpc.QuotaFailure",
      violations: [
        {
          description:
            "Generate content requests per day limit exceeded on Free Tier. See https://aistudio.google.com/docs/rate-limits.",
          quotaMetric: "generativelanguage.googleapis.com/generate_content_free_tier_requests",
          quotaId: "GenerateRequestsPerDayPerProjectPerModel-FreeTier",
          quotaDimensions: { location: "global", model: "gemini-3.5-flash-lite" },
          quotaValue: "500",
        },
      ],
    },
  ];
  if (retryDelay !== undefined) {
    details.push({
      "@type": "type.googleapis.com/google.rpc.RetryInfo",
      retryDelay,
    });
  }
  return {
    error: {
      code: 429,
      message:
        messageOverride ??
        "Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 500, model: gemini-3.5-flash-lite, description: Generate content requests per day limit exceeded on Free Tier.\nPlease retry in 27m16.238499402s.",
      status: "RESOURCE_EXHAUSTED",
      details,
    },
  };
}

function makeMinuteQuota429Body(retryDelay = "45.5s"): unknown {
  return {
    error: {
      code: 429,
      message: "Quota exceeded per minute. Please retry in 45.5s.",
      status: "RESOURCE_EXHAUSTED",
      details: [
        {
          "@type": "type.googleapis.com/google.rpc.QuotaFailure",
          violations: [
            {
              description: "Generate content requests per minute limit exceeded.",
              quotaMetric: "generativelanguage.googleapis.com/generate_content_free_tier_requests",
              quotaId: "GenerateRequestsPerMinutePerProjectPerModel-FreeTier",
              quotaValue: "15",
            },
          ],
        },
        {
          "@type": "type.googleapis.com/google.rpc.RetryInfo",
          retryDelay,
        },
      ],
    },
  };
}

test("GeminiClient parses RetryInfo.retryDelay, message fallback, Retry-After header, and QuotaFailure scope", async () => {
  const fixedNow = Date.parse("2026-10-21T07:25:00.000Z");
  let nextResponse: () => Response = () => new Response("{}", { status: 200 });

  const client = new GeminiClient({
    getApiKey: async () => "SyntheticGeminiKey123456",
    fetchImpl: async () => nextResponse(),
    now: () => fixedNow,
  });

  // 1. Real Google daily quota 429 with RetryInfo "1636s"
  nextResponse = () =>
    new Response(JSON.stringify(makeDailyQuota429Body("1636s")), {
      status: 429,
      headers: { "content-type": "application/json" },
    });
  await assert.rejects(
    () => client.generateContent({ model: "gemini-3.5-flash-lite", prompt: "hi" }),
    (error: unknown) => {
      assert.ok(error instanceof SidecarError);
      assert.ok(error instanceof GeminiRequestError);
      assert.equal(error.code, "quota_exhausted");
      assert.equal(error.quotaScope, "day");
      assert.equal(error.retryAfterMs, 1_636_000);
      return true;
    },
  );

  // 2. Fractional RetryInfo "1636.238499402s" rounds up to nearest second
  nextResponse = () =>
    new Response(JSON.stringify(makeDailyQuota429Body("1636.238499402s")), {
      status: 429,
      headers: { "content-type": "application/json" },
    });
  await assert.rejects(
    () => client.generateContent({ model: "gemini-3.5-flash-lite", prompt: "hi" }),
    (error: unknown) =>
      error instanceof GeminiRequestError &&
      error.code === "quota_exhausted" &&
      error.quotaScope === "day" &&
      error.retryAfterMs === 1_637_000,
  );

  // 3. Per-minute QuotaFailure with "45.5s" -> rate_limited, quotaScope: "minute", rounded up to 46_000ms
  nextResponse = () =>
    new Response(JSON.stringify(makeMinuteQuota429Body("45.5s")), {
      status: 429,
      headers: { "content-type": "application/json" },
    });
  await assert.rejects(
    () => client.generateContent({ model: "gemini-3.5-flash-lite", prompt: "hi" }),
    (error: unknown) =>
      error instanceof GeminiRequestError &&
      error.code === "rate_limited" &&
      error.quotaScope === "minute" &&
      error.retryAfterMs === 46_000,
  );

  // 4. Message fallback when RetryInfo is missing ("Please retry in 27m16.2s.")
  nextResponse = () =>
    new Response(
      JSON.stringify(
        makeDailyQuota429Body(undefined, "Requests per day exceeded. Please retry in 27m16.2s."),
      ),
      {
        status: 429,
        headers: { "content-type": "application/json" },
      },
    );
  await assert.rejects(
    () => client.generateContent({ model: "gemini-3.5-flash-lite", prompt: "hi" }),
    (error: unknown) =>
      error instanceof GeminiRequestError &&
      error.code === "quota_exhausted" &&
      error.quotaScope === "day" &&
      error.retryAfterMs === 1_637_000,
  );

  // 5. Message fallback with hours ("Please retry in 1h2m3.5s.")
  nextResponse = () =>
    new Response(
      JSON.stringify({
        error: { code: 429, message: "Rate limit hit. Please retry in 1h2m3.5s." },
      }),
      { status: 429, headers: { "content-type": "application/json" } },
    );
  await assert.rejects(
    () => client.generateContent({ model: "gemini-3.5-flash-lite", prompt: "hi" }),
    (error: unknown) =>
      error instanceof GeminiRequestError &&
      error.code === "rate_limited" &&
      error.quotaScope === null &&
      error.retryAfterMs === 3_724_000,
  );

  // 6. Retry-After header numeric seconds fallback
  nextResponse = () =>
    new Response(JSON.stringify({ error: { code: 429, message: "Too many requests" } }), {
      status: 429,
      headers: { "content-type": "application/json", "retry-after": "120" },
    });
  await assert.rejects(
    () => client.generateContent({ model: "gemini-3.5-flash-lite", prompt: "hi" }),
    (error: unknown) =>
      error instanceof GeminiRequestError &&
      error.code === "rate_limited" &&
      error.quotaScope === null &&
      error.retryAfterMs === 120_000,
  );

  // 7. Retry-After header HTTP-date fallback (future date = 3 minutes ahead)
  nextResponse = () =>
    new Response("not-json", {
      status: 429,
      headers: { "retry-after": "Wed, 21 Oct 2026 07:28:00 GMT" },
    });
  await assert.rejects(
    () => client.generateContent({ model: "gemini-3.5-flash-lite", prompt: "hi" }),
    (error: unknown) =>
      error instanceof GeminiRequestError &&
      error.code === "rate_limited" &&
      error.quotaScope === null &&
      error.retryAfterMs === 180_000,
  );

  // 8. Retry-After HTTP-date in the past yields null retryAfterMs
  nextResponse = () =>
    new Response("{}", {
      status: 429,
      headers: { "retry-after": "Wed, 21 Oct 2026 07:20:00 GMT" },
    });
  await assert.rejects(
    () => client.generateContent({ model: "gemini-3.5-flash-lite", prompt: "hi" }),
    (error: unknown) =>
      error instanceof GeminiRequestError &&
      error.code === "rate_limited" &&
      error.retryAfterMs === null,
  );

  // 9. Zero quota (quotaValue: "0") classifies as quota_exhausted with quotaScope null
  nextResponse = () =>
    new Response(
      JSON.stringify({
        error: {
          code: 429,
          message: "Quota exceeded for metric: free_tier, limit: 0",
          details: [
            {
              "@type": "type.googleapis.com/google.rpc.QuotaFailure",
              violations: [
                {
                  quotaId: "GenerateRequestsPerMinutePerProjectPerModel-FreeTier",
                  quotaValue: "0",
                },
              ],
            },
          ],
        },
      }),
      { status: 429, headers: { "content-type": "application/json" } },
    );
  await assert.rejects(
    () => client.generateContent({ model: "gemini-3.5-flash-lite", prompt: "hi" }),
    (error: unknown) =>
      error instanceof GeminiRequestError &&
      error.code === "quota_exhausted" &&
      error.quotaScope === null,
  );

  // 10. Clamping: huge retryDelay clamps to 25h, tiny sub-second clamps to 1s
  nextResponse = () =>
    new Response(JSON.stringify(makeDailyQuota429Body("100000s")), {
      status: 429,
      headers: { "content-type": "application/json" },
    });
  await assert.rejects(
    () => client.generateContent({ model: "gemini-3.5-flash-lite", prompt: "hi" }),
    (error: unknown) =>
      error instanceof GeminiRequestError && error.retryAfterMs === 25 * 60 * 60_000,
  );

  nextResponse = () =>
    new Response(JSON.stringify(makeMinuteQuota429Body("0.2s")), {
      status: 429,
      headers: { "content-type": "application/json" },
    });
  await assert.rejects(
    () => client.generateContent({ model: "gemini-3.5-flash-lite", prompt: "hi" }),
    (error: unknown) => error instanceof GeminiRequestError && error.retryAfterMs === 1_000,
  );

  // 11. HTTP 503 with Retry-After preserves provider_failed and retryAfterMs
  nextResponse = () =>
    new Response("unavailable", {
      status: 503,
      headers: { "retry-after": "30" },
    });
  await assert.rejects(
    () => client.generateContent({ model: "gemini-3.5-flash-lite", prompt: "hi" }),
    (error: unknown) =>
      error instanceof GeminiRequestError &&
      error.code === "provider_failed" &&
      error.retryAfterMs === 30_000 &&
      error.quotaScope === null,
  );
});

test("ModelService applies server retryAfterMs, records cooldown on testKey/test, and short-circuits when all keys are in server cooldown", async () => {
  await withTempDir(async (dir) => {
    let nowMs = Date.parse("2026-12-08T07:30:00.000Z");
    const fetchCalls: string[] = [];
    const responsesByKey = new Map<string, () => Response>();

    const fetchImpl: typeof fetch = async (_input, init) => {
      const headers = new Headers(init?.headers);
      const apiKey = headers.get("x-goog-api-key") ?? "";
      fetchCalls.push(apiKey);
      const factory = responsesByKey.get(apiKey);
      if (factory) return factory();
      return new Response(
        JSON.stringify({ candidates: [{ content: { parts: [{ text: "OK" }] } }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const secrets = new SecretStore(dir);
    const logger = new Logger(dir);
    const settingsStore = new WorkbenchSettingsStore(dir);
    const gemini = new GeminiClient({
      getApiKey: async () => null,
      fetchImpl,
      logger,
      now: () => nowMs,
    });
    const service = new ModelService({
      secrets,
      logger,
      getSettings: () => settingsStore.read(),
      gemini,
      now: () => nowMs,
      random: () => 0.99,
    });

    const added1 = await service.addKey("SyntheticQuotaKey1111", "主号");
    const added2 = await service.addKey("SyntheticQuotaKey2222", "备用");
    const key1Id = added1.keys[0]!.id;
    const key2Id = added2.keys[1]!.id;

    // 1. Failover uses exact server retryAfterMs (1636s) instead of hardcoded 60s
    responsesByKey.set(
      "SyntheticQuotaKey1111",
      () =>
        new Response(JSON.stringify(makeDailyQuota429Body("1636s")), {
          status: 429,
          headers: { "content-type": "application/json" },
        }),
    );
    responsesByKey.set(
      "SyntheticQuotaKey2222",
      () =>
        new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: "ok-2" }] } }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );

    fetchCalls.length = 0;
    const failoverRes = await service.generateContent({ prompt: "hello" });
    assert.ok(failoverRes);
    assert.deepEqual(fetchCalls, ["SyntheticQuotaKey1111", "SyntheticQuotaKey2222"]);

    const statusAfterFailover = await service.status();
    const k1 = statusAfterFailover.keys.find((entry) => entry.id === key1Id)!;
    assert.equal(k1.cooldownUntil, nowMs + 1_636_000);
    assert.equal(k1.cooldownSource, "server");
    assert.equal(k1.quotaScope, "day");
    assert.equal(k1.lastErrorCode, "quota_exhausted");

    // 2. Key 2 hits per-minute 429 with retryDelay "45s" -> now ALL keys are in explicit server cooldown
    responsesByKey.set(
      "SyntheticQuotaKey2222",
      () =>
        new Response(JSON.stringify(makeMinuteQuota429Body("45s")), {
          status: 429,
          headers: { "content-type": "application/json" },
        }),
    );

    fetchCalls.length = 0;
    await assert.rejects(
      () => service.generateContent({ prompt: "second" }),
      (error: unknown) =>
        error instanceof GeminiRequestError &&
        error.code === "rate_limited" &&
        error.quotaScope === "minute" &&
        error.retryAfterMs === 45_000,
    );
    // Only key 2 was tried because key 1 was already cooling
    assert.deepEqual(fetchCalls, ["SyntheticQuotaKey2222"]);

    // 3. Subsequent generateContent short-circuits with ZERO upstream fetch calls
    nowMs += 10_000;
    fetchCalls.length = 0;
    await assert.rejects(
      () => service.generateContent({ prompt: "should-short-circuit" }),
      (error: unknown) => {
        assert.ok(error instanceof SidecarError);
        assert.ok(error instanceof GeminiRequestError);
        assert.equal(error.code, "rate_limited");
        assert.equal(error.retryAfterMs, 35_000);
        return true;
      },
    );
    assert.deepEqual(fetchCalls, []);

    // 4. Advancing clock to key 2's cooldown expiry resumes using key 2 automatically (still skips key 1)
    nowMs += 35_000;
    responsesByKey.set(
      "SyntheticQuotaKey2222",
      () =>
        new Response(
          JSON.stringify({ candidates: [{ content: { parts: [{ text: "recovered" }] } }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );
    fetchCalls.length = 0;
    const resumed = await service.generateContent({ prompt: "resumed" });
    assert.ok(resumed);
    assert.deepEqual(fetchCalls, ["SyntheticQuotaKey2222"]);

    // 5. testKey records cooldownUntil, cooldownSource, quotaScope on 429, and clears them on success
    responsesByKey.set(
      "SyntheticQuotaKey2222",
      () =>
        new Response(JSON.stringify(makeDailyQuota429Body("1800s")), {
          status: 429,
          headers: { "content-type": "application/json" },
        }),
    );
    const failedTest = await service.testKey(key2Id);
    assert.equal(failedTest.result.ok, false);
    assert.equal(failedTest.result.errorCode, "quota_exhausted");
    assert.equal(failedTest.result.retryAfterMs, 1_800_000);
    assert.equal(failedTest.result.quotaScope, "day");
    const k2AfterTest = failedTest.status.keys.find((entry) => entry.id === key2Id)!;
    assert.equal(k2AfterTest.cooldownUntil, nowMs + 1_800_000);
    assert.equal(k2AfterTest.cooldownSource, "server");
    assert.equal(k2AfterTest.quotaScope, "day");
    assert.equal(k2AfterTest.lastTest?.retryAfterMs, 1_800_000);
    assert.equal(k2AfterTest.lastTest?.quotaScope, "day");

    // Now BOTH keys are daily quota_exhausted -> short-circuit throws quota_exhausted with quotaScope "day"
    fetchCalls.length = 0;
    await assert.rejects(
      () => service.generateContent({ prompt: "both-daily-exhausted" }),
      (error: unknown) =>
        error instanceof GeminiRequestError &&
        error.code === "quota_exhausted" &&
        error.quotaScope === "day" &&
        error.retryAfterMs === 1_636_000 - 45_000,
    );
    assert.deepEqual(fetchCalls, []);

    // Manual testKey succeeding clears cooldown, cooldownSource, quotaScope, and lastErrorCode
    responsesByKey.set(
      "SyntheticQuotaKey2222",
      () =>
        new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: "OK" }] } }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    const passedTest = await service.testKey(key2Id);
    assert.equal(passedTest.result.ok, true);
    const k2Cleared = passedTest.status.keys.find((entry) => entry.id === key2Id)!;
    assert.equal(k2Cleared.cooldownUntil, null);
    assert.equal(k2Cleared.cooldownSource, null);
    assert.equal(k2Cleared.quotaScope, null);
    assert.equal(k2Cleared.lastErrorCode, null);

    // 6. Legacy test() also updates primary key cooldown on 429
    responsesByKey.set(
      "SyntheticQuotaKey1111",
      () =>
        new Response(JSON.stringify(makeMinuteQuota429Body("90s")), {
          status: 429,
          headers: { "content-type": "application/json" },
        }),
    );
    const primaryTest = await service.test();
    assert.equal(primaryTest.ok, false);
    assert.equal(primaryTest.errorCode, "rate_limited");
    assert.equal(primaryTest.retryAfterMs, 90_000);
    assert.equal(primaryTest.quotaScope, "minute");
    const statusAfterPrimaryTest = await service.status();
    assert.equal(statusAfterPrimaryTest.keys[0]?.cooldownUntil, nowMs + 90_000);
    assert.equal(statusAfterPrimaryTest.keys[0]?.cooldownSource, "server");
    assert.equal(statusAfterPrimaryTest.keys[0]?.quotaScope, "minute");

    // 7. Logs include retryAfterMs & quotaScope and never leak API keys
    await logger.close();
    const logContent = await readFile(path.join(dir, "logs", "workbench.log"), "utf8");
    assert.equal(logContent.includes("SyntheticQuotaKey1111"), false);
    assert.equal(logContent.includes("SyntheticQuotaKey2222"), false);
    assert.ok(logContent.includes('"event":"gemini_key_failover"'));
    assert.ok(logContent.includes('"retryAfterMs":1636000'));
    assert.ok(logContent.includes('"quotaScope":"day"'));
    assert.ok(logContent.includes('"event":"gemini_test_failed"'));
    assert.ok(logContent.includes('"retryAfterMs":1800000'));
  });
});
