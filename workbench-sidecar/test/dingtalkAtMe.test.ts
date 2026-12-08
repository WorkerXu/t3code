import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { LocalEnvironmentResolver, SessionAuthenticator } from "../src/auth.ts";
import type { SidecarConfig } from "../src/config.ts";
import type { DingTalkAgentCatalog, DingTalkAgentSettingsStore } from "../src/dingtalk/agents.ts";
import type { DingTalkDispatcher } from "../src/dingtalk/dispatch.ts";
import type { DingTalkDwsClient } from "../src/dingtalk/dws/client.ts";
import type { DingTalkDwsInstaller } from "../src/dingtalk/dws/install.ts";
import type { DingTalkMentionService } from "../src/dingtalk/mentions.ts";
import { DingTalkService, type DingTalkStreamEvent } from "../src/dingtalk/service.ts";
import type {
  DingTalkAtMeSummary,
  DingTalkAuthStatus,
  DingTalkConversation,
  DingTalkDwsStatus,
  DwsEventRecord,
} from "../src/dingtalk/types.ts";
import { createServer } from "../src/server.ts";
import { Logger } from "../src/shared/logger.ts";
import type { Installer } from "../src/skills/installer.ts";
import type { SkillsShService } from "../src/skills/skills-sh.ts";

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface MockDwsHarness {
  readonly client: DingTalkDwsClient;
  readonly installer: DingTalkDwsInstaller;
  readonly emitEvent: (record: DwsEventRecord) => void;
  readonly counts: {
    unread: number;
    atMeHits: number;
    markRead: number;
    clearAllRedPoints: number;
  };
  setAuth: (auth: DingTalkAuthStatus) => void;
  setUnreadHandler: (
    handler: (count: number) => Promise<{
      conversations: DingTalkConversation[];
      errorCode: string | null;
    }>,
  ) => void;
  setAtMeHitsHandler: (
    handler: (
      days: number,
      limit: number,
    ) => Promise<{
      hits: { conversationId: string; createdAt: number | null }[];
      errorCode: string | null;
    }>,
  ) => void;
}

function createMockDwsHarness(initialAuth?: Partial<DingTalkAuthStatus>): MockDwsHarness {
  let auth: DingTalkAuthStatus = {
    installed: true,
    authenticated: true,
    userId: "u-self",
    userName: "测试用户",
    corpName: "测试企业",
    errorCode: null,
    ...initialAuth,
  };
  let onRecord: ((record: DwsEventRecord) => void) | null = null;
  const counts = {
    unread: 0,
    atMeHits: 0,
    markRead: 0,
    clearAllRedPoints: 0,
  };

  let unreadHandler: (count: number) => Promise<{
    conversations: DingTalkConversation[];
    errorCode: string | null;
  }> = async () => ({ conversations: [], errorCode: null });

  let atMeHitsHandler: (
    days: number,
    limit: number,
  ) => Promise<{
    hits: { conversationId: string; createdAt: number | null }[];
    errorCode: string | null;
  }> = async () => ({ hits: [], errorCode: null });

  const dwsStatus: DingTalkDwsStatus = {
    installed: true,
    managed: true,
    version: "v1.0.68",
    expectedVersion: "v1.0.68",
    executable: "/usr/local/bin/dws",
    installing: false,
    installError: null,
    downloadedBytes: 0,
    totalBytes: null,
  };

  const installer = {
    status: async () => dwsStatus,
    resolveExecutable: async () => dwsStatus.executable,
  } as unknown as DingTalkDwsInstaller;

  const client = {
    authStatus: async () => auth,
    loginState: () => ({
      state: "idle" as const,
      userCode: null,
      verificationUri: null,
      expiresAt: null,
      errorCode: null,
    }),
    eventsStatus: () => ({ running: onRecord !== null, pid: onRecord ? 1234 : null, restarts: 0 }),
    startEvents: async (cb: (record: DwsEventRecord) => void) => {
      onRecord = cb;
      return true;
    },
    stopEvents: async () => {
      onRecord = null;
    },
    unreadConversations: async (count: number) => {
      counts.unread += 1;
      return unreadHandler(count);
    },
    atMeHits: async (days: number, limit: number) => {
      counts.atMeHits += 1;
      return atMeHitsHandler(days, limit);
    },
    messages: async () => ({
      messages: [],
      hasMore: false,
      nextCursor: null,
      errorCode: null,
    }),
    conversationInfo: async () => null,
    markRead: async () => {
      counts.markRead += 1;
      return { ok: true, errorCode: null };
    },
    clearRedPoint: async () => ({ ok: true, errorCode: null }),
    clearAllRedPoints: async () => {
      counts.clearAllRedPoints += 1;
      return { ok: true, errorCode: null };
    },
  } as unknown as DingTalkDwsClient;

  return {
    client,
    installer,
    emitEvent: (record) => {
      if (!onRecord) throw new Error("events stream not started");
      onRecord(record);
    },
    counts,
    setAuth: (next) => {
      auth = next;
    },
    setUnreadHandler: (handler) => {
      unreadHandler = handler;
    },
    setAtMeHitsHandler: (handler) => {
      atMeHitsHandler = handler;
    },
  };
}

async function makeTempDir() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "dingtalk-atme-test-"));
  return {
    path: dir,
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}

async function listen(
  server: http.Server,
): Promise<{ origin: string; close: () => Promise<void> }> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${String(address.port)}`,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  };
}

async function startFakeServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ origin: string; close: () => Promise<void> }> {
  return listen(http.createServer(handler));
}

describe("DingTalk @me reconciliation, summary & SSE", () => {
  it("merges unreadConversations with atMeHits on warmUp, respects viewedAt, caps hints at 10, and protects concurrent @me events", async () => {
    const tmp = await makeTempDir();
    let now = 1_760_000_000_000;
    const logger = new Logger(tmp.path);
    const mock = createMockDwsHarness();
    const service = new DingTalkService({
      logger,
      client: mock.client,
      installer: mock.installer,
      now: () => now,
    });

    try {
      let seenAtMeArgs: [number, number] | null = null;
      mock.setUnreadHandler(async () => ({
        conversations: [
          {
            conversationId: "cid-at-1",
            title: "研发群",
            singleChat: false,
            unreadCount: 2,
            lastMessageAt: now - 1_000,
            muted: false,
          },
          {
            conversationId: "cid-at-null",
            title: "产品讨论",
            singleChat: false,
            unreadCount: 1,
            lastMessageAt: now - 5_000,
            muted: false,
          },
          {
            conversationId: "cid-normal",
            title: "普通通知群",
            singleChat: false,
            unreadCount: 4,
            lastMessageAt: now - 500,
            muted: false,
          },
          {
            conversationId: "cid-zero",
            title: "已读群",
            singleChat: false,
            unreadCount: 0,
            lastMessageAt: now - 2_000,
            muted: false,
          },
        ],
        errorCode: null,
      }));
      mock.setAtMeHitsHandler(async (days, limit) => {
        seenAtMeArgs = [days, limit];
        return {
          hits: [
            { conversationId: "cid-at-1", createdAt: now - 1_000 },
            { conversationId: "cid-at-null", createdAt: null },
            { conversationId: "cid-zero", createdAt: now - 2_000 },
          ],
          errorCode: null,
        };
      });

      await service.warmUp();
      assert.deepEqual(seenAtMeArgs, [2, 50]);

      const summary = service.atMeSummary();
      assert.equal(summary.authenticated, true);
      assert.equal(summary.count, 2);
      assert.deepEqual(
        summary.conversations.map((c) => ({
          conversationId: c.conversationId,
          title: c.title,
          unreadCount: c.unreadCount,
        })),
        [
          { conversationId: "cid-at-1", title: "研发群", unreadCount: 2 },
          { conversationId: "cid-at-null", title: "产品讨论", unreadCount: 1 },
        ],
      );

      // Mark cid-at-1 viewed; an old atMeHit <= viewedAt must not resurrect atMe even if a normal message arrives.
      await service.markViewed("cid-at-1", now - 1_000, false);
      assert.equal(service.atMeSummary().count, 1);

      now += 150_000;
      const oldHitTime = now - 151_000;
      mock.setUnreadHandler(async () => ({
        conversations: [
          {
            conversationId: "cid-at-1",
            title: "研发群",
            singleChat: false,
            unreadCount: 3,
            lastMessageAt: now - 500,
            muted: false,
          },
        ],
        errorCode: null,
      }));
      mock.setAtMeHitsHandler(async () => ({
        hits: [{ conversationId: "cid-at-1", createdAt: oldHitTime }],
        errorCode: null,
      }));
      await service.refreshAtMeSummary({ force: true });
      assert.equal(service.atMeSummary().count, 0);

      // Concurrent real-time @me arriving AFTER eventMark must not be overwritten by a stale reconcile snapshot.
      const unreadDeferred = createDeferred<{
        conversations: DingTalkConversation[];
        errorCode: string | null;
      }>();
      const atMeDeferred = createDeferred<{
        hits: { conversationId: string; createdAt: number | null }[];
        errorCode: string | null;
      }>();
      mock.setUnreadHandler(() => unreadDeferred.promise);
      mock.setAtMeHitsHandler(() => atMeDeferred.promise);

      const inflight = service.refreshAtMeSummary({ force: true });
      await Promise.resolve();

      now += 1_000;
      mock.emitEvent({
        messageId: "m-live-1",
        conversationId: "cid-live",
        conversationTitle: "紧急线上群",
        senderName: "张三",
        text: "@测试用户 帮忙看下告警",
        createdAt: now,
        kind: "group",
        atMe: true,
        atAll: false,
      });
      mock.emitEvent({
        messageId: "m-live-2",
        conversationId: "cid-at-1",
        conversationTitle: "研发群",
        senderName: "李四",
        text: "请确认发布",
        createdAt: now + 10,
        kind: "group",
        atMe: true,
        atAll: false,
      });

      // Stale snapshot omits cid-live and reports cid-at-1 with unreadCount: 0.
      unreadDeferred.resolve({
        conversations: [
          {
            conversationId: "cid-at-1",
            title: "研发群",
            singleChat: false,
            unreadCount: 0,
            lastMessageAt: now - 500,
            muted: false,
          },
        ],
        errorCode: null,
      });
      atMeDeferred.resolve({ hits: [], errorCode: null });

      const afterRace = await inflight;
      assert.equal(afterRace.count, 2);
      assert.deepEqual(
        afterRace.conversations.map((c) => c.conversationId),
        ["cid-at-1", "cid-live"],
      );

      // Summary keeps full count while capping conversations list at top 10 ordered by lastMessageAt desc.
      now += 150_000;
      const twelveRows: DingTalkConversation[] = Array.from({ length: 12 }, (_, idx) => ({
        conversationId: `cid-bulk-${idx + 1}`,
        title: `群 ${idx + 1}`,
        singleChat: false,
        unreadCount: 1,
        lastMessageAt: now - (12 - idx) * 1_000,
        muted: false,
      }));
      mock.setUnreadHandler(async () => ({ conversations: twelveRows, errorCode: null }));
      mock.setAtMeHitsHandler(async () => ({
        hits: twelveRows.map((row) => ({
          conversationId: row.conversationId,
          createdAt: row.lastMessageAt,
        })),
        errorCode: null,
      }));
      const bulkSummary = await service.refreshAtMeSummary({ force: true });
      assert.equal(bulkSummary.count, 12);
      assert.equal(bulkSummary.conversations.length, 10);
      assert.equal(bulkSummary.conversations[0]?.conversationId, "cid-bulk-12");
      assert.equal(bulkSummary.conversations[9]?.conversationId, "cid-bulk-3");
    } finally {
      await service.dispose();
      await logger.close();
      await tmp.cleanup();
    }
  });

  it("degrades gracefully when atMeHits fails without blocking unread conversations", async () => {
    const tmp = await makeTempDir();
    const now = 1_760_000_000_000;
    const logger = new Logger(tmp.path);
    const mock = createMockDwsHarness();
    const service = new DingTalkService({
      logger,
      client: mock.client,
      installer: mock.installer,
      now: () => now,
    });

    try {
      mock.setUnreadHandler(async () => ({
        conversations: [
          {
            conversationId: "cid-1",
            title: "项目群",
            singleChat: false,
            unreadCount: 3,
            lastMessageAt: now - 1_000,
            muted: false,
          },
        ],
        errorCode: null,
      }));
      mock.setAtMeHitsHandler(async () => ({
        hits: [],
        errorCode: "timeout",
      }));

      await service.warmUp();
      const list = await service.conversations();
      assert.equal(list.available, true);
      assert.equal(list.conversations.length, 1);
      assert.equal(list.conversations[0]?.conversationId, "cid-1");
      assert.equal(service.atMeSummary().count, 0);

      // Even if atMeHits rejects, existing real-time atMe on an unread conversation stays intact.
      mock.emitEvent({
        messageId: "m-at-1",
        conversationId: "cid-1",
        conversationTitle: "项目群",
        senderName: "王五",
        text: "请看这个",
        createdAt: now,
        kind: "group",
        atMe: true,
        atAll: false,
      });
      assert.equal(service.atMeSummary().count, 1);

      mock.setAtMeHitsHandler(async () => {
        throw new Error("spawn failed");
      });
      const summaryAfterFailure = await service.refreshAtMeSummary({ force: true });
      assert.equal(summaryAfterFailure.count, 1);
      assert.equal(summaryAfterFailure.conversations[0]?.conversationId, "cid-1");
    } finally {
      await service.dispose();
      await logger.close();
      await tmp.cleanup();
    }
  });

  it("emits at-me only on summary changes and clears immediately on markViewed, markRead, markAllRead, and logout", async () => {
    const tmp = await makeTempDir();
    let now = 1_760_000_000_000;
    const logger = new Logger(tmp.path);
    const mock = createMockDwsHarness();
    const service = new DingTalkService({
      logger,
      client: mock.client,
      installer: mock.installer,
      now: () => now,
    });

    try {
      await service.warmUp();

      const events: DingTalkStreamEvent[] = [];
      const atMeEvents = () =>
        events.filter(
          (ev): ev is Extract<DingTalkStreamEvent, { type: "at-me" }> => ev.type === "at-me",
        );
      const unsub = service.subscribe((ev) => events.push(ev));

      // Unrelated normal group message must NOT emit at-me.
      now += 1_000;
      mock.emitEvent({
        messageId: "m-norm-1",
        conversationId: "cid-normal",
        conversationTitle: "闲聊群",
        senderName: "张三",
        text: "大家午饭吃什么",
        createdAt: now,
        kind: "group",
        atMe: false,
        atAll: false,
      });
      assert.equal(atMeEvents().length, 0);

      // Group @me message emits at-me with count = 1.
      now += 1_000;
      mock.emitEvent({
        messageId: "m-at-1",
        conversationId: "cid-dev",
        conversationTitle: "研发群",
        senderName: "李四",
        text: "帮忙看一下 PR",
        createdAt: now,
        kind: "group",
        atMe: true,
        atAll: false,
      });
      assert.equal(atMeEvents().length, 1);
      assert.equal(atMeEvents()[0]?.summary.count, 1);
      assert.equal(atMeEvents()[0]?.summary.conversations[0]?.title, "研发群");

      // Another unrelated normal message in another group must NOT re-emit at-me.
      now += 1_000;
      mock.emitEvent({
        messageId: "m-norm-2",
        conversationId: "cid-normal",
        conversationTitle: "闲聊群",
        senderName: "王五",
        text: "楼下新开了家面馆",
        createdAt: now,
        kind: "group",
        atMe: false,
        atAll: false,
      });
      assert.equal(atMeEvents().length, 1);

      // Second @me conversation via text @selfName regex emits count = 2.
      now += 1_000;
      mock.emitEvent({
        messageId: "m-at-2",
        conversationId: "cid-prod",
        conversationTitle: "产品讨论",
        senderName: "赵六",
        text: "@测试用户 需求评审开始啦",
        createdAt: now,
        kind: "group",
        atMe: false,
        atAll: false,
      });
      assert.equal(atMeEvents().length, 2);
      assert.equal(atMeEvents()[1]?.summary.count, 2);

      // markViewed clears cid-dev immediately and emits count = 1.
      now += 1_000;
      await service.markViewed("cid-dev", now, true);
      assert.equal(atMeEvents().length, 3);
      assert.equal(atMeEvents()[2]?.summary.count, 1);
      assert.equal(atMeEvents()[2]?.summary.conversations[0]?.conversationId, "cid-prod");

      // markRead clears cid-prod immediately and emits count = 0.
      now += 1_000;
      const readRes = await service.markRead({
        conversationId: "cid-prod",
        messageId: "m-at-2",
        lastMessageAt: now,
      });
      assert.equal(readRes.ok, true);
      assert.equal(atMeEvents().length, 4);
      assert.equal(atMeEvents()[3]?.summary.count, 0);

      // New @me events cleared together by markAllRead.
      now += 1_000;
      mock.emitEvent({
        messageId: "m-at-3",
        conversationId: "cid-ops",
        conversationTitle: "运维告警",
        senderName: "值班员",
        text: "线上延迟升高",
        createdAt: now,
        kind: "group",
        atMe: true,
        atAll: false,
      });
      assert.equal(atMeEvents().length, 5);
      assert.equal(atMeEvents()[4]?.summary.count, 1);

      now += 1_000;
      const allRes = await service.markAllRead();
      assert.equal(allRes.ok, true);
      assert.equal(atMeEvents().length, 6);
      assert.equal(atMeEvents()[5]?.summary.count, 0);

      // Auth change to logged out emits authenticated: false.
      now += 1_000;
      mock.setAuth({
        installed: true,
        authenticated: false,
        userId: null,
        userName: null,
        corpName: null,
        errorCode: "not_logged_in",
      });
      await service.status(true);
      assert.equal(atMeEvents().length, 7);
      assert.deepEqual(atMeEvents()[6]?.summary, {
        authenticated: false,
        count: 0,
        conversations: [],
      });

      unsub();
    } finally {
      await service.dispose();
      await logger.close();
      await tmp.cleanup();
    }
  });

  it("throttles GET /api/workbench/dingtalk/at-me-summary and streams ready + at-me SSE frames", async () => {
    const tmp = await makeTempDir();
    let now = 1_760_000_000_000;
    const logger = new Logger(tmp.path);
    const mock = createMockDwsHarness({ authenticated: false, errorCode: "not_logged_in" });
    const service = new DingTalkService({
      logger,
      client: mock.client,
      installer: mock.installer,
      now: () => now,
    });

    const fakeT3 = await startFakeServer((req, res) => {
      if (req.url === "/api/auth/session") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            authenticated: true,
            permissions: ["orchestration:read", "orchestration:operate"],
          }),
        );
        return;
      }
      if (req.url === "/.well-known/t3/environment") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ environmentId: "env-local" }));
        return;
      }
      res.writeHead(404).end();
    });

    const config: SidecarConfig = {
      host: "127.0.0.1",
      port: 0,
      t3ServerOrigin: fakeT3.origin,
      allowedOrigins: [],
      trustedProxyProto: false,
      t3StateDir: tmp.path,
      t3DatabasePath: path.join(tmp.path, "statev2.sqlite"),
      homeDir: tmp.path,
      magpieBaseUrl: "http://127.0.0.1:1",
      magpieWebKey: null,
      magpieConfigDir: path.join(tmp.path, "mc"),
      magpieLibraryDir: path.join(tmp.path, "ml"),
      workbenchDataDir: tmp.path,
      githubToken: null,
      geminiTestOrigin: null,
      fetchTimeoutMs: 5_000,
    };

    const server = createServer({
      config,
      skills: {} as SkillsShService,
      installer: {} as Installer,
      auth: new SessionAuthenticator({ origin: fakeT3.origin, timeoutMs: 5_000 }),
      localEnvironment: new LocalEnvironmentResolver({ origin: fakeT3.origin, timeoutMs: 5_000 }),
      threadLaunchRelations: {
        listForThread: async ({ threadId }) => ({ threadId, relations: [], truncated: false }),
      },
      dingtalk: {
        installer: mock.installer,
        client: mock.client,
        service,
        agentSettings: {} as DingTalkAgentSettingsStore,
        agentCatalog: {} as DingTalkAgentCatalog,
        dispatcher: {} as DingTalkDispatcher,
        mentions: {} as DingTalkMentionService,
      },
    });
    const bound = await listen(server);
    const headers = { origin: bound.origin, cookie: "sid=ok" };

    try {
      // 1. Method guard
      const postRes = await fetch(
        `${bound.origin}/api/workbench/dingtalk/at-me-summary?environmentId=env-local`,
        { method: "POST", headers },
      );
      assert.equal(postRes.status, 405);

      // 2. Unauthenticated reconcile=1 returns authenticated: false without invoking unreadConversations
      const unauthRes = await fetch(
        `${bound.origin}/api/workbench/dingtalk/at-me-summary?environmentId=env-local&reconcile=1`,
        { headers },
      );
      assert.equal(unauthRes.status, 200);
      assert.deepEqual(await unauthRes.json(), {
        authenticated: false,
        count: 0,
        conversations: [],
      });
      assert.equal(mock.counts.unread, 0);

      // 3. Log in and seed unread @me conversation on cold start
      mock.setAuth({
        installed: true,
        authenticated: true,
        userId: "u-self",
        userName: "测试用户",
        corpName: "测试企业",
        errorCode: null,
      });
      let remoteUnread: DingTalkConversation[] = [
        {
          conversationId: "cid-1",
          title: "研发群",
          singleChat: false,
          unreadCount: 2,
          lastMessageAt: now - 1_000,
          muted: false,
        },
      ];
      mock.setUnreadHandler(async () => ({ conversations: remoteUnread, errorCode: null }));
      mock.setAtMeHitsHandler(async () => ({
        hits: [{ conversationId: "cid-1", createdAt: now - 1_000 }],
        errorCode: null,
      }));
      await service.warmUp();
      assert.equal(mock.counts.unread, 1);

      // 4. reconcile=0 reads pure memory with zero extra dws calls
      const cachedRes = await fetch(
        `${bound.origin}/api/workbench/dingtalk/at-me-summary?environmentId=env-local&reconcile=0`,
        { headers },
      );
      assert.equal(cachedRes.status, 200);
      const cachedBody = (await cachedRes.json()) as DingTalkAtMeSummary;
      assert.equal(cachedBody.authenticated, true);
      assert.equal(cachedBody.count, 1);
      assert.equal(mock.counts.unread, 1);

      // 5. reconcile=1 within 120s cooldown is throttled (no extra dws calls)
      now += 60_000;
      remoteUnread = [];
      const throttledRes = await fetch(
        `${bound.origin}/api/workbench/dingtalk/at-me-summary?environmentId=env-local&reconcile=1`,
        { headers },
      );
      assert.equal(throttledRes.status, 200);
      const throttledBody = (await throttledRes.json()) as DingTalkAtMeSummary;
      assert.equal(throttledBody.count, 1);
      assert.equal(mock.counts.unread, 1);

      // 6. After 120s cooldown, concurrent reconcile=1 requests deduplicate to ONE dws reconcile and clear cross-device read
      now += 65_000;
      const [recA, recB] = await Promise.all([
        fetch(
          `${bound.origin}/api/workbench/dingtalk/at-me-summary?environmentId=env-local&reconcile=1`,
          { headers },
        ),
        fetch(
          `${bound.origin}/api/workbench/dingtalk/at-me-summary?environmentId=env-local&reconcile=1`,
          { headers },
        ),
      ]);
      assert.equal(recA.status, 200);
      assert.equal(recB.status, 200);
      const recBodyA = (await recA.json()) as DingTalkAtMeSummary;
      const recBodyB = (await recB.json()) as DingTalkAtMeSummary;
      assert.equal(recBodyA.count, 0);
      assert.equal(recBodyB.count, 0);
      assert.equal(mock.counts.unread, 2);

      // 7. When no unread conversations exist after list was already fetched, reconcile=1 skips dws even after 120s
      now += 200_000;
      const idleRes = await fetch(
        `${bound.origin}/api/workbench/dingtalk/at-me-summary?environmentId=env-local&reconcile=1`,
        { headers },
      );
      assert.equal(idleRes.status, 200);
      assert.equal(mock.counts.unread, 2);

      // 8. SSE /api/workbench/dingtalk/stream sends ready{atMe} and emits event: at-me alongside event: update
      const abort = new AbortController();
      const streamRes = await fetch(
        `${bound.origin}/api/workbench/dingtalk/stream?environmentId=env-local`,
        { headers, signal: abort.signal },
      );
      assert.equal(streamRes.status, 200);
      const reader = streamRes.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      const queue: { event: string; data: unknown }[] = [];

      const nextFrame = async (): Promise<{ event: string; data: unknown }> => {
        if (queue.length > 0) return queue.shift()!;
        for (let step = 0; step < 32; step += 1) {
          const chunk = await reader.read();
          if (chunk.done) {
            throw new Error("SSE stream closed before expected frame arrived");
          }
          buffer += decoder.decode(chunk.value, { stream: true });
          const parts = buffer.split("\n\n");
          buffer = parts.pop() ?? "";
          for (const part of parts) {
            if (!part.trim() || part.startsWith(":")) continue;
            let eventName = "";
            let dataLine = "";
            for (const line of part.split("\n")) {
              if (line.startsWith("event:")) eventName = line.slice(6).trim();
              if (line.startsWith("data:")) dataLine += line.slice(5).trim();
            }
            if (eventName && dataLine) {
              queue.push({ event: eventName, data: JSON.parse(dataLine) as unknown });
            }
          }
          if (queue.length > 0) return queue.shift()!;
        }
        throw new Error("SSE stream did not produce a complete frame");
      };

      const readyFrame = await nextFrame();
      assert.deepEqual(readyFrame, {
        event: "ready",
        data: { atMe: { authenticated: true, count: 0, conversations: [] } },
      });

      // Normal message emits update only (no at-me).
      now += 1_000;
      mock.emitEvent({
        messageId: "sse-norm-1",
        conversationId: "cid-norm",
        conversationTitle: "普通群",
        senderName: "张三",
        text: "同步一下进度",
        createdAt: now,
        kind: "group",
        atMe: false,
        atAll: false,
      });
      const normFrame = await nextFrame();
      assert.equal(normFrame.event, "update");

      // @me message emits both update and at-me (and no stray at-me arrived from the normal message).
      now += 1_000;
      mock.emitEvent({
        messageId: "sse-at-1",
        conversationId: "cid-alert",
        conversationTitle: "核心研发群",
        senderName: "李四",
        text: "线上报警请查看",
        createdAt: now,
        kind: "group",
        atMe: true,
        atAll: false,
      });
      const atUpdateFrame = await nextFrame();
      assert.equal(atUpdateFrame.event, "update");
      const firstAtMeFrame = await nextFrame();
      assert.equal(firstAtMeFrame.event, "at-me");
      const firstAtMe = firstAtMeFrame.data as DingTalkAtMeSummary;
      assert.equal(firstAtMe.authenticated, true);
      assert.equal(firstAtMe.count, 1);
      assert.equal(firstAtMe.conversations[0]?.title, "核心研发群");

      // markRead emits update and at-me with count = 0.
      now += 1_000;
      await service.markRead({ conversationId: "cid-alert", messageId: "sse-at-1" });
      const readUpdateFrame = await nextFrame();
      assert.equal(readUpdateFrame.event, "update");
      const secondAtMeFrame = await nextFrame();
      assert.equal(secondAtMeFrame.event, "at-me");
      const secondAtMe = secondAtMeFrame.data as DingTalkAtMeSummary;
      assert.equal(secondAtMe.count, 0);

      abort.abort();
      await reader.cancel().catch(() => undefined);
    } finally {
      await service.dispose();
      await logger.close();
      await bound.close();
      await fakeT3.close();
      await tmp.cleanup();
    }
  });

  it("counts each unread direct chat as +1 alongside group @me, ignores own messages, and clears on markViewed/markRead", async () => {
    const tmp = await makeTempDir();
    let now = 1_760_000_000_000;
    const logger = new Logger(tmp.path);
    const mock = createMockDwsHarness();
    const service = new DingTalkService({
      logger,
      client: mock.client,
      installer: mock.installer,
      now: () => now,
    });

    try {
      // Warm up with 2 unread direct chats (one with 5 unread messages, one with 1),
      // 1 unread group @me, 1 normal unread group, and 1 read direct chat.
      mock.setUnreadHandler(async () => ({
        conversations: [
          {
            conversationId: "cid-dm-1",
            title: "张三",
            singleChat: true,
            unreadCount: 5,
            lastMessageAt: now - 1_000,
            muted: false,
          },
          {
            conversationId: "cid-dm-2",
            title: "李四",
            singleChat: true,
            unreadCount: 1,
            lastMessageAt: now - 3_000,
            muted: false,
          },
          {
            conversationId: "cid-dm-read",
            title: "王五",
            singleChat: true,
            unreadCount: 0,
            lastMessageAt: now - 4_000,
            muted: false,
          },
          {
            conversationId: "cid-group-at",
            title: "研发群",
            singleChat: false,
            unreadCount: 2,
            lastMessageAt: now - 2_000,
            muted: false,
          },
          {
            conversationId: "cid-group-normal",
            title: "闲聊群",
            singleChat: false,
            unreadCount: 10,
            lastMessageAt: now - 500,
            muted: false,
          },
        ],
        errorCode: null,
      }));
      mock.setAtMeHitsHandler(async () => ({
        hits: [
          { conversationId: "cid-group-at", createdAt: now - 2_000 },
          // Even if a direct chat also appears in atMeHits, it must still only count once (+1).
          { conversationId: "cid-dm-1", createdAt: now - 1_000 },
        ],
        errorCode: null,
      }));

      await service.warmUp();
      const initial = service.atMeSummary();
      assert.equal(initial.authenticated, true);
      assert.equal(initial.count, 3);
      assert.equal(initial.directCount, 2);
      assert.equal(initial.atMeCount, 1);
      assert.deepEqual(
        initial.conversations.map((c) => ({
          conversationId: c.conversationId,
          singleChat: c.singleChat,
        })),
        [
          { conversationId: "cid-dm-1", singleChat: true },
          { conversationId: "cid-group-at", singleChat: false },
          { conversationId: "cid-dm-2", singleChat: true },
        ],
      );

      const events: DingTalkStreamEvent[] = [];
      const atMeEvents = () =>
        events.filter(
          (ev): ev is Extract<DingTalkStreamEvent, { type: "at-me" }> => ev.type === "at-me",
        );
      const unsub = service.subscribe((ev) => events.push(ev));

      // Real-time direct message from a brand-new peer increments count by +1 (3 -> 4).
      now += 1_000;
      mock.emitEvent({
        messageId: "m-dm-new-1",
        conversationId: "cid-dm-3",
        senderName: "赵六",
        text: "在吗，帮看个问题",
        createdAt: now,
        kind: "direct",
        atMe: false,
        atAll: false,
      });
      assert.equal(atMeEvents().length, 1);
      assert.equal(atMeEvents()[0]?.summary.count, 4);
      assert.equal(atMeEvents()[0]?.summary.directCount, 3);
      assert.equal(atMeEvents()[0]?.summary.atMeCount, 1);

      // Second message in the same direct chat keeps conversation count at 4 (not 5).
      now += 1_000;
      mock.emitEvent({
        messageId: "m-dm-new-2",
        conversationId: "cid-dm-3",
        senderName: "赵六",
        text: "发你链接了",
        createdAt: now,
        kind: "direct",
        atMe: false,
        atAll: false,
      });
      assert.equal(service.atMeSummary().count, 4);
      assert.equal(service.atMeSummary().directCount, 3);

      // Own outgoing message in a new direct chat does NOT increment count.
      now += 1_000;
      mock.emitEvent({
        messageId: "m-dm-self-1",
        conversationId: "cid-dm-self",
        senderName: "测试用户",
        senderId: "u-self",
        text: "我发给别人",
        createdAt: now,
        kind: "direct",
        atMe: false,
        atAll: false,
        mine: true,
      });
      assert.equal(service.atMeSummary().count, 4);

      // markViewed on cid-dm-1 decrements count by 1 (4 -> 3).
      now += 1_000;
      await service.markViewed("cid-dm-1", now, true);
      assert.equal(service.atMeSummary().count, 3);
      assert.equal(service.atMeSummary().directCount, 2);

      // markRead on cid-dm-3 decrements count by 1 (3 -> 2).
      now += 1_000;
      await service.markRead({ conversationId: "cid-dm-3", messageId: "m-dm-new-2" });
      assert.equal(service.atMeSummary().count, 2);
      assert.equal(service.atMeSummary().directCount, 1);

      // markAllRead clears all remaining direct + @me counts to 0.
      now += 1_000;
      await service.markAllRead();
      assert.equal(service.atMeSummary().count, 0);

      unsub();
    } finally {
      await service.dispose();
      await logger.close();
      await tmp.cleanup();
    }
  });
});
