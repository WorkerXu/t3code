import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { LocalEnvironmentResolver, SessionAuthenticator } from "../src/auth.ts";
import type { SidecarConfig } from "../src/config.ts";
import type { DingTalkAgentCatalog, DingTalkAgentSettingsStore } from "../src/dingtalk/agents.ts";
import { DingTalkDispatcher } from "../src/dingtalk/dispatch.ts";
import type { DingTalkDwsClient } from "../src/dingtalk/dws/client.ts";
import type { DingTalkService } from "../src/dingtalk/service.ts";
import type { DingTalkConversation, DingTalkMessage } from "../src/dingtalk/types.ts";
import { SidecarError } from "../src/errors.ts";
import {
  FirecrawlService,
  decodeWebpageMentionItemId,
  encodeWebpageMentionItemId,
  validatePublicWebpageUrl,
  type FirecrawlCliOutput,
  type FirecrawlScrapeRunInput,
} from "../src/firecrawl/service.ts";
import { createServer } from "../src/server.ts";
import { Logger } from "../src/shared/logger.ts";
import type { ModelService } from "../src/shared/modelService.ts";
import type { Installer } from "../src/skills/installer.ts";
import type { SkillsShService } from "../src/skills/skills-sh.ts";
import type { ThreadLaunchRelationReader } from "../src/state/ThreadLaunchRelations.ts";
import type { ThreadProgressReaderLike } from "../src/state/ThreadProgressReader.ts";
import { deferred, jsonResponse, recordingFetch } from "./helpers.ts";

function makeCliSuccess(
  url: string,
  markdown: string,
  overrides: {
    readonly title?: string;
    readonly description?: string;
    readonly finalUrl?: string;
    readonly engine?: string;
  } = {},
): FirecrawlCliOutput {
  return {
    stdout: JSON.stringify({
      success: true,
      data: {
        markdown,
        metadata: {
          title: overrides.title ?? "Example Domain",
          ...(overrides.description !== undefined ? { description: overrides.description } : {}),
          sourceURL: url,
          url: overrides.finalUrl ?? url,
          statusCode: 200,
          contentType: "text/html; charset=utf-8",
          engine: overrides.engine ?? "local-fetch",
        },
      },
      source: "local",
    }),
    stderr: "",
    exitCode: 0,
    signal: null,
    timedOut: false,
  };
}

function makeConfig(overrides: Partial<SidecarConfig> = {}): SidecarConfig {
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

async function withSidecarServer(
  options: {
    readonly firecrawl: FirecrawlService;
    readonly authenticated?: boolean;
    readonly localEnvironmentId?: string;
  },
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "workbench-firecrawl-test-"));
  const config = makeConfig({
    t3StateDir: dir,
    t3DatabasePath: path.join(dir, "statev2.sqlite"),
    workbenchDataDir: path.join(dir, "wb"),
    homeDir: dir,
  });
  const localEnvId = options.localEnvironmentId ?? "env-local";
  const localEnvironment = new LocalEnvironmentResolver({
    origin: config.t3ServerOrigin,
    fetchImpl: recordingFetch(() => jsonResponse({ environmentId: localEnvId })).fetch,
    cacheTtlMs: 10,
  });
  const auth = new SessionAuthenticator({
    origin: config.t3ServerOrigin,
    fetchImpl: recordingFetch(() =>
      jsonResponse({
        authenticated: options.authenticated !== false,
        permissions: ["orchestration:read", "orchestration:operate"],
      }),
    ).fetch,
  });
  const server = createServer({
    config,
    skills: { search: async () => ({ query: "", items: [] }) } as unknown as SkillsShService,
    installer: {} as unknown as Installer,
    auth,
    localEnvironment,
    threadLaunchRelations: {
      listForThread: async () => ({ launched: [], launchedBy: null }),
    } as unknown as ThreadLaunchRelationReader,
    firecrawl: options.firecrawl,
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const baseUrl = `http://127.0.0.1:${address.port}`;
  try {
    await run(baseUrl);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test("validatePublicWebpageUrl blocks private/loopback/local targets, non-http schemes, and credentials; allows public URLs", () => {
  const blockedTargets = [
    "http://localhost/admin",
    "http://sub.localhost:3000/api",
    "http://printer.local/status",
    "http://metadata.google.internal/computeMetadata/v1/",
    "http://127.0.0.1:8080/",
    "http://0.0.0.0/",
    "http://10.0.0.1/internal",
    "http://100.64.0.1/",
    "http://172.16.0.5/secret",
    "http://172.31.255.254/",
    "http://192.168.1.1/router",
    "http://169.254.169.254/latest/meta-data/",
    "http://[::1]:3880/api/workbench/health",
    "http://[::]/",
    "http://[fc00::1]/",
    "http://[fd12:3456::1]/",
    "http://[fe80::1]/",
    "http://[::ffff:127.0.0.1]/",
    "http://[::ffff:192.168.0.10]/",
    "http://2130706433/",
  ];

  for (const target of blockedTargets) {
    assert.throws(
      () => validatePublicWebpageUrl(target),
      (error: unknown) =>
        error instanceof SidecarError && error.code === "blocked_target" && error.status === 400,
      `Expected blocked_target for ${target}`,
    );
  }

  const invalidUrls = [
    "file:///etc/passwd",
    "javascript:alert(1)",
    "ftp://example.com/file.txt",
    "https://user:pass@example.com/private",
    "https://onlyuser@example.com/",
    "not-a-url",
    "",
  ];
  for (const target of invalidUrls) {
    assert.throws(
      () => validatePublicWebpageUrl(target),
      (error: unknown) =>
        error instanceof SidecarError && error.code === "invalid_url" && error.status === 400,
      `Expected invalid_url for ${target}`,
    );
  }

  assert.equal(
    validatePublicWebpageUrl("https://example.com/docs/intro?tab=1").toString(),
    "https://example.com/docs/intro?tab=1",
  );
  assert.equal(validatePublicWebpageUrl("http://8.8.8.8/path").hostname, "8.8.8.8");
  assert.equal(validatePublicWebpageUrl("http://172.32.0.1/ok").hostname, "172.32.0.1");
  assert.equal(
    validatePublicWebpageUrl("https://[2606:4700:4700::1111]/").hostname,
    "[2606:4700:4700::1111]",
  );
});

test("FirecrawlService passes --public-only, handles local-fetch & local-browser, BLOCKED_TARGET, empty markdown, and truncation", async () => {
  const seenCalls: FirecrawlScrapeRunInput[] = [];
  const service = new FirecrawlService({
    executable: "/usr/local/bin/firecrawl-local",
    runScrape: async (input) => {
      seenCalls.push(input);
      const url = input.args[1] ?? "";
      if (url.includes("browser.example.com")) {
        return makeCliSuccess(url, "# SPA Page\n\nRendered via Chrome", {
          title: "SPA Docs",
          engine: "local-browser",
        });
      }
      if (url.includes("blocked.example.com")) {
        return {
          stdout: JSON.stringify({
            success: false,
            url,
            code: "BLOCKED_TARGET",
            error: "resolved to private IP",
          }),
          stderr: "",
          exitCode: 1,
          signal: null,
          timedOut: false,
        };
      }
      if (url.includes("empty.example.com")) {
        return makeCliSuccess(url, "   \n  ", { title: "Blank" });
      }
      if (url.includes("huge.example.com")) {
        return makeCliSuccess(url, "A".repeat(60_000), { title: "Huge Doc" });
      }
      return makeCliSuccess(url, "# Example\n\nHello world.", {
        title: "Example Page",
        description: "Short summary",
        engine: "local-fetch",
      });
    },
  });

  const fetched = await service.scrape("https://example.com/post");
  assert.equal(fetched.title, "Example Page");
  assert.equal(fetched.description, "Short summary");
  assert.equal(fetched.engine, "local-fetch");
  assert.equal(fetched.truncated, false);
  assert.equal(fetched.cached, false);
  assert.deepEqual(seenCalls[0]?.args, [
    "scrape",
    "https://example.com/post",
    "--public-only",
    "--format",
    "markdown",
    "--timeout",
    "25000",
  ]);

  const browserResult = await service.scrape("https://browser.example.com/app", {
    timeoutMs: 1000,
  });
  assert.equal(browserResult.engine, "local-browser");
  // Timeout clamped to minimum 3000ms
  assert.equal(seenCalls[1]?.args[6], "3000");

  await assert.rejects(
    () => service.scrape("https://blocked.example.com/redirect"),
    (error: unknown) =>
      error instanceof SidecarError && error.code === "blocked_target" && error.status === 400,
  );

  await assert.rejects(
    () => service.scrape("https://empty.example.com/"),
    (error: unknown) =>
      error instanceof SidecarError && error.code === "empty_webpage" && error.status === 422,
  );

  const huge = await service.scrape("https://huge.example.com/book");
  assert.equal(huge.truncated, true);
  assert.equal(huge.markdown.length, 48_000);
});

test("FirecrawlService returns 503 firecrawl_not_installed when binary is missing", async () => {
  const service = new FirecrawlService({
    executable: "/nonexistent/path/to/firecrawl-local-missing",
  });
  await assert.rejects(
    () => service.scrape("https://example.com/"),
    (error: unknown) =>
      error instanceof SidecarError &&
      error.code === "firecrawl_not_installed" &&
      error.status === 503,
  );
});

test("FirecrawlService caches for 5 minutes, supports refresh bypass, deduplicates in-flight requests, and does not cache failures", async () => {
  let currentNow = 1_000_000;
  let calls = 0;
  const dedupStarted = deferred<void>();
  const gate = deferred<FirecrawlCliOutput>();

  const service = new FirecrawlService({
    executable: "/usr/local/bin/firecrawl-local",
    now: () => currentNow,
    runScrape: async (input) => {
      calls += 1;
      const url = input.args[1] ?? "";
      if (url.includes("flaky.example.com") && calls === 1) {
        return {
          stdout: JSON.stringify({ success: false, url, code: "FETCH_ERROR", error: "502" }),
          stderr: "",
          exitCode: 1,
          signal: null,
          timedOut: false,
        };
      }
      if (url.includes("dedup.example.com")) {
        dedupStarted.resolve();
        return gate.promise;
      }
      return makeCliSuccess(url, `Body v${calls}`, { title: `Title v${calls}` });
    },
  });

  // Failure is not cached
  await assert.rejects(
    () => service.scrape("https://flaky.example.com/"),
    (err: unknown) => err instanceof SidecarError && err.code === "scrape_failed",
  );
  const recovered = await service.scrape("https://flaky.example.com/");
  assert.equal(recovered.markdown, "Body v2");
  assert.equal(recovered.cached, false);
  assert.equal(calls, 2);

  // Within 5-minute TTL -> cache hit without another CLI call
  currentNow += 4 * 60_000;
  const cachedHit = await service.scrape("https://flaky.example.com/");
  assert.equal(cachedHit.cached, true);
  assert.equal(cachedHit.markdown, "Body v2");
  assert.equal(calls, 2);

  // refresh: true bypasses cache
  const refreshed = await service.scrape("https://flaky.example.com/", { refresh: true });
  assert.equal(refreshed.cached, false);
  assert.equal(refreshed.markdown, "Body v3");
  assert.equal(calls, 3);

  // After 5-minute TTL -> cache expires
  currentNow += 5 * 60_000 + 1;
  const expired = await service.scrape("https://flaky.example.com/");
  assert.equal(expired.cached, false);
  assert.equal(expired.markdown, "Body v4");
  assert.equal(calls, 4);

  // In-flight dedup: two concurrent calls trigger only 1 CLI call
  const p1 = service.scrape("https://dedup.example.com/doc");
  const p2 = service.scrape("https://dedup.example.com/doc");
  await dedupStarted.promise;
  assert.equal(calls, 5);
  gate.resolve(makeCliSuccess("https://dedup.example.com/doc", "Dedup body", { title: "Dedup" }));
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.markdown, "Dedup body");
  assert.equal(r2.markdown, "Dedup body");
  assert.equal(calls, 5);
});

test("POST /api/workbench/webpage/scrape enforces auth and local environment, and /mentions/expand expands webpage items", async () => {
  const scrapedUrls: string[] = [];
  const firecrawl = new FirecrawlService({
    executable: "/usr/local/bin/firecrawl-local",
    runScrape: async (input) => {
      const url = input.args[1] ?? "";
      scrapedUrls.push(url);
      return makeCliSuccess(url, "# Guide\n\nDetailed documentation body.", {
        title: "Firecrawl Guide",
        engine: "local-fetch",
      });
    },
  });

  await withSidecarServer({ firecrawl }, async (baseUrl) => {
    // Missing cookie -> 401
    const unauth = await fetch(`${baseUrl}/api/workbench/webpage/scrape`, {
      method: "POST",
      headers: {
        origin: baseUrl,
        "content-type": "application/json",
      },
      body: JSON.stringify({ environmentId: "env-local", url: "https://example.com/" }),
    });
    assert.equal(unauth.status, 401);

    // Remote environment -> 400 not_local_environment
    const remote = await fetch(`${baseUrl}/api/workbench/webpage/scrape`, {
      method: "POST",
      headers: {
        origin: baseUrl,
        cookie: "t3_session=ok",
        "content-type": "application/json",
      },
      body: JSON.stringify({ environmentId: "env-remote", url: "https://example.com/" }),
    });
    assert.equal(remote.status, 400);
    const remoteBody = (await remote.json()) as { error?: { code?: string } };
    assert.equal(remoteBody.error?.code, "not_local_environment");

    // Local scrape -> 200
    const ok = await fetch(`${baseUrl}/api/workbench/webpage/scrape`, {
      method: "POST",
      headers: {
        origin: baseUrl,
        cookie: "t3_session=ok",
        "content-type": "application/json",
      },
      body: JSON.stringify({ environmentId: "env-local", url: "https://docs.example.com/guide" }),
    });
    assert.equal(ok.status, 200);
    const okBody = (await ok.json()) as {
      webpage: { title: string; host: string; markdown: string };
    };
    assert.equal(okBody.webpage.title, "Firecrawl Guide");
    assert.equal(okBody.webpage.host, "docs.example.com");
    assert.match(okBody.webpage.markdown, /Detailed documentation body/);

    // Mention expand reuses cached webpage cleanly and returns title/url/host metadata
    const itemId = encodeWebpageMentionItemId("https://docs.example.com/guide");
    assert.equal(decodeWebpageMentionItemId(itemId).url, "https://docs.example.com/guide");

    const expand = await fetch(`${baseUrl}/api/workbench/mentions/expand`, {
      method: "POST",
      headers: {
        origin: baseUrl,
        cookie: "t3_session=ok",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        environmentId: "env-local",
        requestId: "req-wp-1",
        mentions: [{ sourceId: "webpage", itemId, label: "Firecrawl Guide" }],
      }),
    });
    assert.equal(expand.status, 200);
    const expandBody = (await expand.json()) as {
      blocks: Array<{
        sourceId: string;
        filename: string;
        title?: string;
        url?: string;
        host?: string;
        text: string;
      }>;
    };
    assert.equal(expandBody.blocks.length, 1);
    assert.equal(expandBody.blocks[0]?.sourceId, "webpage");
    assert.equal(expandBody.blocks[0]?.filename, "webpage-context.md");
    assert.equal(expandBody.blocks[0]?.title, "Firecrawl Guide");
    assert.equal(expandBody.blocks[0]?.url, "https://docs.example.com/guide");
    assert.equal(expandBody.blocks[0]?.host, "docs.example.com");
    assert.match(expandBody.blocks[0]?.text ?? "", /# Firecrawl Guide/);
    assert.match(expandBody.blocks[0]?.text ?? "", /Detailed documentation body/);
    // Cache hit from earlier /webpage/scrape call -> only 1 CLI call total
    assert.equal(scrapedUrls.length, 1);

    // 5 webpage mentions exceed MENTION_MAX_ITEMS (4)
    const tooMany = await fetch(`${baseUrl}/api/workbench/mentions/expand`, {
      method: "POST",
      headers: {
        origin: baseUrl,
        cookie: "t3_session=ok",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        environmentId: "env-local",
        mentions: [1, 2, 3, 4, 5].map((n) => ({
          sourceId: "webpage",
          itemId: encodeWebpageMentionItemId(`https://example.com/${n}`),
        })),
      }),
    });
    assert.equal(tooMany.status, 400);
    const tooManyBody = (await tooMany.json()) as { error?: { code?: string; message?: string } };
    assert.equal(tooManyBody.error?.code, "mention_limit_exceeded");
    assert.match(tooManyBody.error?.message ?? "", /网页/);
  });
});

test("DingTalkDispatcher.prepare scrapes primary link ONLY when includeLinkContent is true", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "workbench-dt-firecrawl-"));
  const projectDir = path.join(dir, "proj");
  await fs.mkdir(projectDir, { recursive: true });
  const logger = new Logger(dir);

  const conversation: DingTalkConversation = {
    conversationId: "cid-link-1",
    title: "技术讨论群",
    singleChat: false,
    unreadCount: 0,
    lastMessageAt: 1_760_000_000_000,
    muted: false,
  };
  const message: DingTalkMessage = {
    messageId: "m-link-1",
    conversationId: "cid-link-1",
    senderName: "张三",
    senderId: "dt-user-1",
    createdAt: 1_760_000_000_000,
    text: "麻烦看下这篇文章里的新特性",
    cardTitle: "[分享] 发布说明",
    card: {
      kind: "link",
      label: "分享",
      title: "发布说明",
      url: "https://docs.example.com/release-notes",
      host: "docs.example.com",
    },
    unsupported: false,
    mine: false,
  };

  const scrapeCalls: string[] = [];
  let shouldFailScrape = false;
  const firecrawl = new FirecrawlService({
    executable: "/usr/local/bin/firecrawl-local",
    runScrape: async (input) => {
      const url = input.args[1] ?? "";
      scrapeCalls.push(url);
      if (shouldFailScrape) {
        return {
          stdout: JSON.stringify({ success: false, url, code: "FETCH_ERROR", error: "status 403" }),
          stderr: "",
          exitCode: 1,
          signal: null,
          timedOut: false,
        };
      }
      return makeCliSuccess(url, "## Release 2.0\n\nAdded streaming markdown parser.", {
        title: "Release 2.0 Notes",
      });
    },
  });

  const dispatcher = new DingTalkDispatcher({
    service: {
      message: async () => message,
      conversation: async () => conversation,
      resolveDirectPeerId: async () => null,
      recordDispatch: () => undefined,
      restoreDispatchMarks: () => undefined,
    } as unknown as DingTalkService,
    settings: {
      read: async () => ({
        "doc-agent": {
          enabled: true,
          replyScope: "group",
          projectId: "proj-1",
          projectName: "Demo",
          projectPath: projectDir,
        },
      }),
    } as unknown as DingTalkAgentSettingsStore,
    agents: {
      listWithSettings: async () => ({
        agents: [
          {
            id: "doc-agent",
            name: "doc-agent",
            description: "分析技术文档",
            instructions: "整理要点",
            source: "codex",
            ready: true,
            enabled: true,
            replyScope: "group",
            projectId: "proj-1",
            projectName: "Demo",
            projectPath: projectDir,
            model: "gpt-5.4",
            reasoningEffort: null,
          },
        ],
      }),
    } as unknown as DingTalkAgentCatalog,
    model: { generateContent: async () => null } as unknown as ModelService,
    client: {
      testSendMode: async () => false,
      executable: async () => null,
      environment: async () => null,
      assertCanSend: async () => undefined,
      messages: async () => ({ messages: [], errorCode: null }),
    } as unknown as DingTalkDwsClient,
    progressReader: {
      readThreadProgress: async () => ({ status: "unknown", runId: null }),
    } as unknown as ThreadProgressReaderLike,
    firecrawl,
    logger,
    dataDir: dir,
  });

  try {
    // 1. Default / includeLinkContent: false -> ZERO scrape calls
    const withoutLink = await dispatcher.prepare("cid-link-1", "m-link-1", ["doc-agent"], {
      environmentId: "env-local",
      includeLinkContent: false,
    });
    assert.equal(withoutLink.items[0]?.ok, true);
    assert.equal(scrapeCalls.length, 0);
    assert.doesNotMatch(withoutLink.items[0]?.prompt ?? "", /【附带抓取的链接网页正文】/);

    // 2. Agent dispatch with includeLinkContent: true -> scrapes and injects section
    const withLinkAgent = await dispatcher.prepare("cid-link-1", "m-link-1", ["doc-agent"], {
      environmentId: "env-local",
      includeLinkContent: true,
    });
    assert.equal(withLinkAgent.items[0]?.ok, true);
    assert.equal(scrapeCalls.length, 1);
    assert.equal(scrapeCalls[0], "https://docs.example.com/release-notes");
    assert.match(withLinkAgent.items[0]?.prompt ?? "", /【附带抓取的链接网页正文】/);
    assert.match(withLinkAgent.items[0]?.prompt ?? "", /Release 2\.0 Notes/);
    assert.match(withLinkAgent.items[0]?.prompt ?? "", /Added streaming markdown parser/);

    // 3. Direct dispatch with includeLinkContent: true -> injects section too (cache hit)
    const withLinkDirect = await dispatcher.prepare("cid-link-1", "m-link-1", [], {
      environmentId: "env-local",
      includeLinkContent: true,
      directDispatch: {
        projectId: "proj-1",
        projectName: "Demo",
        replyScope: "group",
      },
    });
    assert.equal(withLinkDirect.items[0]?.ok, true);
    assert.match(withLinkDirect.items[0]?.prompt ?? "", /【附带抓取的链接网页正文】/);
    assert.match(withLinkDirect.items[0]?.prompt ?? "", /Added streaming markdown parser/);

    // 4. Scrape failure when includeLinkContent: true -> throws clear SidecarError instead of silently dispatching
    firecrawl.clearCache();
    shouldFailScrape = true;
    await assert.rejects(
      () =>
        dispatcher.prepare("cid-link-1", "m-link-1", ["doc-agent"], {
          environmentId: "env-local",
          includeLinkContent: true,
        }),
      (error: unknown) => error instanceof SidecarError && error.code === "scrape_failed",
    );
  } finally {
    dispatcher.dispose();
    await logger.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
