import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";

import { LocalEnvironmentResolver, SessionAuthenticator, type FetchLike } from "../src/auth.ts";
import type { SidecarConfig } from "../src/config.ts";
import { LibraryStorage } from "../src/library/storage.ts";
import { createServer } from "../src/server.ts";
import { Logger } from "../src/shared/logger.ts";
import { MENTION_MAX_ITEM_CHARS } from "../src/shared/mentions.ts";
import { SecretStore } from "../src/shared/secrets.ts";
import type { Installer } from "../src/skills/installer.ts";
import type { SkillsShService } from "../src/skills/skills-sh.ts";
import {
  SLACK_MAX_FILE_BYTES,
  SlackClient,
  extractTextFromSlackBlocks,
  formatSlackMessageText,
  validateSlackPrivateFileUrl,
} from "../src/slack/client.ts";
import { SlackConfigStore } from "../src/slack/configStore.ts";
import { SLACK_CREATE_APP_URL, SLACK_USER_TOKEN_SCOPES } from "../src/slack/manifest.ts";
import {
  SlackMentionService,
  decodeSlackMentionItemId,
  encodeSlackMentionItemId,
} from "../src/slack/mentions.ts";
import {
  OpenCliSlackSender,
  extractFirstJsonObject,
  resolveControlSocketTarget,
  type SlackBrowserSendInput,
} from "../src/slack/opencliSender.ts";
import { SlackService } from "../src/slack/service.ts";
import type { ThreadLaunchRelationReader } from "../src/state/ThreadLaunchRelations.ts";
import { jsonResponse } from "./helpers.ts";

const VALID_TOKEN = "xoxp-1234567890-9876543210-abcdefghijklmnop";
const ALT_VALID_TOKEN = "xoxp-2222222222-3333333333-zyxwvutsrqponmlk";
const ENV_ID = "env-local-test";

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
    fetchTimeoutMs: 5_000,
    ...overrides,
  };
}

interface MockSlackFileRecord {
  readonly id: string;
  readonly name: string;
  readonly mimetype: string;
  readonly size: number;
  readonly url_private: string;
  readonly bytes?: Buffer;
  readonly redirectTo?: string;
}

interface MockSlackCall {
  readonly method: string;
  readonly query: Record<string, string>;
  readonly body: Record<string, unknown> | null;
  readonly authorization: string | null;
}

interface MockSlackState {
  validTokens: Set<string>;
  authError: string | null;
  apiErrorByMethod: Map<
    string,
    { readonly error: string; readonly needed?: string; readonly retryAfter?: number }
  >;
  usersPages: Array<Array<Record<string, unknown>>>;
  conversations: Array<Record<string, unknown>>;
  historyByChannel: Map<string, Array<Record<string, unknown>>>;
  repliesByKey: Map<string, Array<Record<string, unknown>>>;
  filesById: Map<string, MockSlackFileRecord>;
  calls: MockSlackCall[];
  postedMessages: Array<{
    readonly channel: string;
    readonly text: string;
    readonly thread_ts?: string;
    readonly ts: string;
  }>;
  markCalls: Array<{ readonly channel: string; readonly ts: string }>;
  markShouldFail: boolean;
  fileDownloadRequests: string[];
  nextTsCounter: number;
}

async function readRequestJson(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
  }
  if (chunks.length === 0) return null;
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

async function startMockSlackServer(): Promise<{
  readonly baseUrl: string;
  readonly state: MockSlackState;
  readonly fetchForSlack: FetchLike;
  readonly close: () => Promise<void>;
}> {
  const state: MockSlackState = {
    validTokens: new Set([VALID_TOKEN, ALT_VALID_TOKEN]),
    authError: null,
    apiErrorByMethod: new Map(),
    usersPages: [
      [
        {
          id: "U_ME",
          name: "alice",
          real_name: "Alice Wang",
          is_bot: false,
          profile: { display_name: "Alice", real_name: "Alice Wang" },
        },
        {
          id: "U_MUSE",
          name: "muse",
          real_name: "Muse Bot",
          is_bot: true,
          profile: { display_name: "Muse", real_name: "Muse Bot", bot_id: "B_MUSE" },
        },
      ],
      [
        {
          id: "U_DOT",
          name: "dot",
          real_name: "Dot Assistant",
          is_bot: true,
          profile: { display_name: "Dot", real_name: "Dot Assistant", bot_id: "B_DOT" },
        },
        {
          id: "U_BOB",
          name: "bob",
          real_name: "Bob Chen",
          is_bot: false,
          profile: { display_name: "Bob", real_name: "Bob Chen" },
        },
      ],
    ],
    conversations: [
      {
        id: "D_MUSE",
        is_im: true,
        is_private: true,
        user: "U_MUSE",
      },
      {
        id: "C_ENG",
        name: "eng-dot",
        name_normalized: "eng-dot",
        is_channel: true,
        is_private: false,
      },
      {
        id: "C_RANDOM",
        name: "random",
        name_normalized: "random",
        is_channel: true,
        is_private: false,
      },
      {
        id: "G_PRIVATE",
        name: "ops-private",
        name_normalized: "ops-private",
        is_group: true,
        is_private: true,
      },
    ],
    historyByChannel: new Map([
      [
        "D_MUSE",
        [
          {
            ts: "1700000002.000200",
            user: "U_MUSE",
            bot_id: "B_MUSE",
            text: "Hi <@U_ME>, check <https://example.com/spec|设计文档> &amp; <https://plain.dev>!",
            files: [
              {
                id: "F_IMG1",
                name: "diagram.png",
                mimetype: "image/png",
                size: 16,
                url_private: "https://files.slack.com/files-pri/T1-F_IMG1/diagram.png",
              },
            ],
          },
          {
            ts: "1700000001.000100",
            user: "U_ME",
            text: "Hey <@U_MUSE>, can you review this?",
          },
        ],
      ],
      [
        "C_ENG",
        [
          {
            ts: "1700000102.000200",
            user: "U_DOT",
            bot_id: "B_DOT",
            thread_ts: "1700000100.000100",
            text: "Finished analysis for <#C_ENG|eng-dot> <!here>",
            reply_count: 2,
            latest_reply: "1700000105.000500",
          },
          {
            ts: "1700000100.000100",
            user: "U_BOB",
            thread_ts: "1700000100.000100",
            text: "Root discussion about <@U_DOT|dot> rollout",
            reply_count: 2,
            latest_reply: "1700000105.000500",
          },
        ],
      ],
      [
        "C_RANDOM",
        [
          {
            ts: "1700000200.000100",
            user: "U_BOB",
            text: "Lunch time",
          },
        ],
      ],
    ]),
    repliesByKey: new Map([
      [
        "C_ENG:1700000100.000100",
        [
          {
            ts: "1700000100.000100",
            thread_ts: "1700000100.000100",
            user: "U_BOB",
            text: "Root discussion about <@U_DOT> rollout",
            reply_count: 2,
            latest_reply: "1700000105.000500",
          },
          {
            ts: "1700000103.000300",
            thread_ts: "1700000100.000100",
            user: "U_ME",
            text: "Looks good to me, let's verify latency.",
          },
          {
            ts: "1700000105.000500",
            thread_ts: "1700000100.000100",
            user: "U_DOT",
            bot_id: "B_DOT",
            text: "Latency p99 is 42ms. Details at <https://metrics.example.com/p99|P99 Dashboard>.",
          },
        ],
      ],
    ]),
    filesById: new Map([
      [
        "F_IMG1",
        {
          id: "F_IMG1",
          name: "diagram.png",
          mimetype: "image/png",
          size: 16,
          url_private: "https://files.slack.com/files-pri/T1-F_IMG1/diagram.png",
          bytes: Buffer.from([
            0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5, 6, 7, 8,
          ]),
        },
      ],
      [
        "F_SUBDOMAIN",
        {
          id: "F_SUBDOMAIN",
          name: "notes.txt",
          mimetype: "text/plain",
          size: 11,
          url_private: "https://files-origin.slack.com/files-pri/T1-F_SUBDOMAIN/notes.txt",
          bytes: Buffer.from("hello slack", "utf8"),
        },
      ],
      [
        "F_SVG",
        {
          id: "F_SVG",
          name: "xss.svg",
          mimetype: "image/svg+xml",
          size: 28,
          url_private: "https://files.slack.com/files-pri/T1-F_SVG/xss.svg",
          bytes: Buffer.from("<svg><script>alert(1)</script></svg>", "utf8"),
        },
      ],
      [
        "F_SSRF_EVIL",
        {
          id: "F_SSRF_EVIL",
          name: "evil.png",
          mimetype: "image/png",
          size: 8,
          url_private: "https://evil.example.com/secret.png",
        },
      ],
      [
        "F_SSRF_HTTP",
        {
          id: "F_SSRF_HTTP",
          name: "plain.png",
          mimetype: "image/png",
          size: 8,
          url_private: "http://files.slack.com/files-pri/T1-F_SSRF_HTTP/plain.png",
        },
      ],
      [
        "F_SSRF_REDIRECT",
        {
          id: "F_SSRF_REDIRECT",
          name: "redir.png",
          mimetype: "image/png",
          size: 8,
          url_private: "https://files.slack.com/files-pri/T1-F_SSRF_REDIRECT/redir.png",
          redirectTo: "http://169.254.169.254/latest/meta-data/",
        },
      ],
      [
        "F_TOO_BIG",
        {
          id: "F_TOO_BIG",
          name: "huge.bin",
          mimetype: "application/octet-stream",
          size: SLACK_MAX_FILE_BYTES + 1,
          url_private: "https://files.slack.com/files-pri/T1-F_TOO_BIG/huge.bin",
        },
      ],
    ]),
    calls: [],
    postedMessages: [],
    markCalls: [],
    markShouldFail: false,
    fileDownloadRequests: [],
    nextTsCounter: 1700001000,
  };

  const server = http.createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const methodName = url.pathname.replace(/^\/api\//u, "");
      const query: Record<string, string> = {};
      for (const [k, v] of url.searchParams.entries()) query[k] = v;
      const body = req.method === "POST" ? await readRequestJson(req) : null;
      const authHeader =
        typeof req.headers.authorization === "string" ? req.headers.authorization : null;
      state.calls.push({ method: methodName, query, body, authorization: authHeader });

      const send = (
        status: number,
        payload: unknown,
        extraHeaders: Record<string, string> = {},
      ) => {
        res.statusCode = status;
        res.setHeader("content-type", "application/json; charset=utf-8");
        for (const [k, v] of Object.entries(extraHeaders)) res.setHeader(k, v);
        res.end(JSON.stringify(payload));
      };

      const token = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : null;
      if (!token || !state.validTokens.has(token)) {
        send(200, { ok: false, error: state.authError ?? "invalid_auth" });
        return;
      }

      const forced = state.apiErrorByMethod.get(methodName);
      if (forced) {
        if (forced.error === "ratelimited") {
          send(
            429,
            { ok: false, error: "ratelimited" },
            forced.retryAfter !== undefined ? { "retry-after": String(forced.retryAfter) } : {},
          );
          return;
        }
        send(200, {
          ok: false,
          error: forced.error,
          ...(forced.needed ? { needed: forced.needed } : {}),
        });
        return;
      }

      switch (methodName) {
        case "auth.test":
          send(200, {
            ok: true,
            team_id: "T_WORK",
            team: "Acme Workspace",
            user_id: "U_ME",
            user: "alice",
          });
          return;

        case "users.list": {
          const cursor = query.cursor;
          const pageIndex = cursor ? Number(cursor.replace("page-", "")) : 0;
          const members = state.usersPages[pageIndex] ?? [];
          const nextCursor =
            pageIndex + 1 < state.usersPages.length ? `page-${String(pageIndex + 1)}` : "";
          send(200, {
            ok: true,
            members,
            response_metadata: { next_cursor: nextCursor },
          });
          return;
        }

        case "conversations.list":
          send(200, {
            ok: true,
            channels: state.conversations,
            response_metadata: { next_cursor: "" },
          });
          return;

        case "conversations.info": {
          const channelId = query.channel ?? "";
          const found = state.conversations.find((c) => c.id === channelId);
          if (!found) {
            send(200, { ok: false, error: "channel_not_found" });
            return;
          }
          send(200, { ok: true, channel: found });
          return;
        }

        case "conversations.history": {
          const channelId = query.channel ?? "";
          const history = state.historyByChannel.get(channelId);
          if (!history) {
            send(200, { ok: false, error: "channel_not_found" });
            return;
          }
          const limit = Math.max(1, Number(query.limit ?? "50"));
          let filtered = [...history];
          if (query.latest && query.oldest && query.latest === query.oldest) {
            const exact = filtered.filter((m) => m.ts === query.latest);
            filtered = exact;
          }
          send(200, {
            ok: true,
            messages: filtered.slice(0, limit),
            has_more: filtered.length > limit,
            response_metadata: { next_cursor: "" },
          });
          return;
        }

        case "conversations.replies": {
          const channelId = query.channel ?? "";
          const ts = query.ts ?? "";
          const replies = state.repliesByKey.get(`${channelId}:${ts}`);
          if (!replies) {
            send(200, { ok: false, error: "thread_not_found" });
            return;
          }
          const limit = Math.max(1, Number(query.limit ?? "50"));
          send(200, {
            ok: true,
            messages: replies.slice(0, limit),
            has_more: replies.length > limit,
            response_metadata: { next_cursor: "" },
          });
          return;
        }

        case "chat.postMessage": {
          const channel = String(body?.channel ?? "");
          const text = String(body?.text ?? "");
          const threadTs = typeof body?.thread_ts === "string" ? body.thread_ts : undefined;
          state.nextTsCounter += 1;
          const ts = `${String(state.nextTsCounter)}.000100`;
          state.postedMessages.push({
            channel,
            text,
            ...(threadTs ? { thread_ts: threadTs } : {}),
            ts,
          });
          const msgObj: Record<string, unknown> = {
            ts,
            user: "U_ME",
            text,
            ...(threadTs ? { thread_ts: threadTs } : {}),
          };
          const existing = state.historyByChannel.get(channel) ?? [];
          state.historyByChannel.set(channel, [msgObj, ...existing]);
          send(200, { ok: true, channel, ts, message: msgObj });
          return;
        }

        case "conversations.mark": {
          const channel = String(body?.channel ?? "");
          const ts = String(body?.ts ?? "");
          state.markCalls.push({ channel, ts });
          if (state.markShouldFail) {
            send(200, { ok: false, error: "not_in_channel" });
            return;
          }
          send(200, { ok: true });
          return;
        }

        case "files.info": {
          const fileId = query.file ?? "";
          const file = state.filesById.get(fileId);
          if (!file) {
            send(200, { ok: false, error: "file_not_found" });
            return;
          }
          send(200, {
            ok: true,
            file: {
              id: file.id,
              name: file.name,
              title: file.name,
              mimetype: file.mimetype,
              size: file.size,
              url_private: file.url_private,
            },
          });
          return;
        }

        default:
          send(404, { ok: false, error: "unknown_method" });
      }
    })();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const baseUrl = `http://127.0.0.1:${String(address.port)}/api`;

  const fetchForSlack: FetchLike = async (input, init) => {
    const rawUrl =
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const parsed = new URL(rawUrl);
    if (
      parsed.protocol === "https:" &&
      (parsed.hostname === "files.slack.com" || parsed.hostname.endsWith(".slack.com"))
    ) {
      state.fileDownloadRequests.push(rawUrl);
      const authHeader =
        init?.headers && !Array.isArray(init.headers) && typeof init.headers === "object"
          ? ((init.headers as Record<string, string>).authorization ??
            (init.headers as Record<string, string>).Authorization)
          : undefined;
      const bearer = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : null;
      if (!bearer || !state.validTokens.has(bearer)) {
        return new Response("unauthorized", { status: 401 });
      }
      const match = [...state.filesById.values()].find((f) => f.url_private === rawUrl);
      if (!match) return new Response("not found", { status: 404 });
      if (match.redirectTo) {
        return new Response(null, {
          status: 302,
          headers: { location: match.redirectTo },
        });
      }
      return new Response(new Uint8Array(match.bytes ?? Buffer.alloc(0)), {
        status: 200,
        headers: {
          "content-type": match.mimetype,
          "content-length": String(match.bytes?.byteLength ?? 0),
        },
      });
    }
    return globalThis.fetch(input, init);
  };

  return {
    baseUrl,
    state,
    fetchForSlack,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  };
}

interface TestHarness {
  readonly baseUrl: string;
  readonly origin: string;
  readonly dataDir: string;
  readonly libraryDir: string;
  readonly mockSlack: Awaited<ReturnType<typeof startMockSlackServer>>;
  readonly setClock: (ms: number) => void;
  readonly setSession: (next: { authenticated: boolean; scopes?: readonly string[] }) => void;
  readonly indexTriggerCount: () => number;
  readonly close: () => Promise<void>;
}

async function createTestHarness(): Promise<TestHarness> {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "workbench-slack-test-"));
  const dataDir = path.join(tempRoot, "data");
  const libraryDir = path.join(tempRoot, "library");
  const mockSlack = await startMockSlackServer();

  let currentNow = 1_700_005_000_000;
  let sessionState: { authenticated: boolean; scopes?: readonly string[] } = {
    authenticated: true,
    scopes: ["orchestration:read", "orchestration:operate"],
  };
  let indexTriggers = 0;

  const authFetch: FetchLike = async (input) => {
    const rawUrl =
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (rawUrl.endsWith("/.well-known/t3/environment")) {
      return jsonResponse({ environmentId: ENV_ID });
    }
    if (rawUrl.endsWith("/api/auth/session")) {
      return jsonResponse({
        authenticated: sessionState.authenticated,
        ...(sessionState.scopes !== undefined ? { scopes: sessionState.scopes } : {}),
      });
    }
    return jsonResponse({}, 404);
  };

  const logger = new Logger(dataDir);
  const secrets = new SecretStore(dataDir);
  const configStore = new SlackConfigStore({ dataDir, secrets, logger });
  const slackClient = new SlackClient({
    baseUrl: mockSlack.baseUrl,
    fetchImpl: mockSlack.fetchForSlack,
    now: () => currentNow,
    logger,
  });
  const libraryStorage = new LibraryStorage({ libraryDir });
  const slackService = new SlackService({
    configStore,
    client: slackClient,
    libraryStorage,
    libraryEngine: {
      triggerIndex: async () => {
        indexTriggers += 1;
        return { started: true, waited: false };
      },
    },
    logger,
    now: () => currentNow,
  });
  const slackMentions = new SlackMentionService({ reader: slackService });

  const server = createServer({
    config: makeConfig({ workbenchDataDir: dataDir }),
    skills: {} as SkillsShService,
    installer: {} as Installer,
    auth: new SessionAuthenticator({ origin: "http://127.0.0.1:5733", fetchImpl: authFetch }),
    localEnvironment: new LocalEnvironmentResolver({
      origin: "http://127.0.0.1:5733",
      fetchImpl: authFetch,
    }),
    threadLaunchRelations: {} as ThreadLaunchRelationReader,
    slack: {
      service: slackService,
      mentions: slackMentions,
    },
    now: () => currentNow,
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const origin = `http://127.0.0.1:${String(address.port)}`;

  return {
    baseUrl: origin,
    origin,
    dataDir,
    libraryDir,
    mockSlack,
    setClock: (ms: number) => {
      currentNow = ms;
    },
    setSession: (next) => {
      sessionState = next;
    },
    indexTriggerCount: () => indexTriggers,
    close: async () => {
      await logger.close();
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
      await mockSlack.close();
      await fs.rm(tempRoot, { recursive: true, force: true });
    },
  };
}

async function sidecarFetch(
  harness: TestHarness,
  pathname: string,
  options: {
    readonly method?: string;
    readonly body?: unknown;
    readonly cookie?: string | null;
    readonly origin?: string | null;
  } = {},
): Promise<Response> {
  const method = options.method ?? "GET";
  const headers: Record<string, string> = {};
  if (options.cookie !== null) {
    headers.cookie = options.cookie ?? "t3=session";
  }
  if (method !== "GET" && method !== "HEAD") {
    if (options.origin !== null) {
      headers.origin = options.origin ?? harness.origin;
    }
    if (options.body !== undefined) {
      headers["content-type"] = "application/json";
    }
  }
  return globalThis.fetch(`${harness.baseUrl}${pathname}`, {
    method,
    headers,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
}

describe("Slack sidecar module", () => {
  test("validates token format, verifies via auth.test, stores 0600 secret, masks token, and never leaks plaintext", async () => {
    const harness = await createTestHarness();
    try {
      // Unconfigured status
      const initialRes = await sidecarFetch(
        harness,
        `/api/workbench/slack/status?environmentId=${ENV_ID}`,
      );
      assert.equal(initialRes.status, 200);
      const initial = (await initialRes.json()) as Record<string, unknown>;
      assert.equal(initial.configured, false);
      assert.equal(initial.connected, false);
      assert.equal(initial.maskedToken, null);
      assert.deepEqual(initial.personas, { muse: null, dot: null });

      // Format validation failures (no auth.test call, no file written)
      for (const badToken of [
        "xoxb-1234567890-9876543210-bot",
        "xoxp-short",
        "xoxp-1234567890 9876543210-space",
        "xoxp-1234567890\n9876543210-newline",
      ]) {
        const res = await sidecarFetch(harness, "/api/workbench/slack/token", {
          method: "POST",
          body: { environmentId: ENV_ID, userToken: badToken },
        });
        assert.equal(res.status, 400);
      }
      assert.equal(harness.mockSlack.state.calls.length, 0);

      // Token with valid format that fails auth.test -> 400 and NOT persisted
      const invalidAuthToken = "xoxp-9999999999-8888888888-invalidtoken";
      const badAuthRes = await sidecarFetch(harness, "/api/workbench/slack/token", {
        method: "POST",
        body: { environmentId: ENV_ID, userToken: invalidAuthToken },
      });
      assert.equal(badAuthRes.status, 400);
      const secretFile = path.join(harness.dataDir, "secrets", "slack-user-token.secret");
      await assert.rejects(() => fs.stat(secretFile), { code: "ENOENT" });

      // Valid token passes auth.test, persists 0600, masks token in HTTP response
      const saveRes = await sidecarFetch(harness, "/api/workbench/slack/token", {
        method: "POST",
        body: { environmentId: ENV_ID, userToken: VALID_TOKEN },
      });
      assert.equal(saveRes.status, 200);
      const saveText = await saveRes.text();
      assert.ok(
        !saveText.includes(VALID_TOKEN),
        "Plaintext token must never appear in HTTP response",
      );
      const savedStatus = JSON.parse(saveText) as Record<string, unknown>;
      assert.equal(savedStatus.configured, true);
      assert.equal(savedStatus.connected, true);
      assert.equal(savedStatus.maskedToken, `••••${VALID_TOKEN.slice(-4)}`);
      assert.equal(savedStatus.teamId, "T_WORK");
      assert.equal(savedStatus.teamName, "Acme Workspace");
      assert.equal(savedStatus.userId, "U_ME");
      assert.equal(savedStatus.userName, "alice");
      assert.equal(savedStatus.error, null);

      const stat = await fs.stat(secretFile);
      assert.equal(stat.mode & 0o777, 0o600);

      // Status caches auth.test for 30s
      const authCallsBefore = harness.mockSlack.state.calls.filter(
        (c) => c.method === "auth.test",
      ).length;
      const cachedStatusRes = await sidecarFetch(
        harness,
        `/api/workbench/slack/status?environmentId=${ENV_ID}`,
      );
      assert.equal(cachedStatusRes.status, 200);
      const authCallsAfter = harness.mockSlack.state.calls.filter(
        (c) => c.method === "auth.test",
      ).length;
      assert.equal(authCallsAfter, authCallsBefore);

      // Token later revoked -> GET /status with refresh=1 returns 200 connected:false (never 500)
      harness.mockSlack.state.validTokens.delete(VALID_TOKEN);
      harness.mockSlack.state.authError = "token_revoked";
      const revokedRes = await sidecarFetch(
        harness,
        `/api/workbench/slack/status?environmentId=${ENV_ID}&refresh=1`,
      );
      assert.equal(revokedRes.status, 200);
      const revokedText = await revokedRes.text();
      assert.ok(!revokedText.includes(VALID_TOKEN));
      const revoked = JSON.parse(revokedText) as Record<string, unknown>;
      assert.equal(revoked.configured, true);
      assert.equal(revoked.connected, false);
      assert.equal(typeof revoked.error, "string");
      assert.ok((revoked.error as string).length > 0);

      // Logger redacts token if logged
      const logPath = path.join(harness.dataDir, "logs", "workbench.log");
      const logContents = await fs.readFile(logPath, "utf8").catch(() => "");
      assert.ok(!logContents.includes(VALID_TOKEN));

      // DELETE /token clears secret and resets status
      const delRes = await sidecarFetch(
        harness,
        `/api/workbench/slack/token?environmentId=${ENV_ID}`,
        { method: "DELETE" },
      );
      assert.equal(delRes.status, 200);
      const cleared = (await delRes.json()) as Record<string, unknown>;
      assert.equal(cleared.configured, false);
      assert.equal(cleared.connected, false);
      assert.equal(cleared.maskedToken, null);
      await assert.rejects(() => fs.stat(secretFile), { code: "ENOENT" });
    } finally {
      await harness.close();
    }
  });

  test("returns Slack App Manifest with exact user scopes and createUrl", async () => {
    const harness = await createTestHarness();
    try {
      const res = await sidecarFetch(
        harness,
        `/api/workbench/slack/manifest?environmentId=${ENV_ID}`,
      );
      assert.equal(res.status, 200);
      const manifest = (await res.json()) as {
        yaml: string;
        json: { oauth_config: { scopes: { user: string[] } } };
        scopes: string[];
        createUrl: string;
      };
      assert.equal(manifest.createUrl, SLACK_CREATE_APP_URL);
      assert.deepEqual(manifest.scopes, [...SLACK_USER_TOKEN_SCOPES]);
      assert.deepEqual(manifest.json.oauth_config.scopes.user, [...SLACK_USER_TOKEN_SCOPES]);
      for (const scope of SLACK_USER_TOKEN_SCOPES) {
        assert.ok(manifest.yaml.includes(`- ${scope}`), `YAML missing scope ${scope}`);
      }
    } finally {
      await harness.close();
    }
  });

  test("binds personas, resolves conversations & cached users, handles DM direct send vs channel autoMention", async () => {
    const harness = await createTestHarness();
    try {
      await sidecarFetch(harness, "/api/workbench/slack/token", {
        method: "POST",
        body: { environmentId: ENV_ID, userToken: VALID_TOKEN },
      });

      // Bind Muse to IM DM and Dot to channel with autoMention
      const bindRes = await sidecarFetch(harness, "/api/workbench/slack/personas", {
        method: "POST",
        body: {
          environmentId: ENV_ID,
          personas: {
            muse: {
              channelId: "D_MUSE",
              channelName: "Muse",
              kind: "im",
              botUserId: "U_MUSE",
              botDisplayName: "Muse",
              autoMention: true,
            },
            dot: {
              channelId: "C_ENG",
              channelName: "eng-dot",
              kind: "channel",
              botUserId: "U_DOT",
              botDisplayName: "Dot",
              autoMention: true,
            },
          },
        },
      });
      assert.equal(bindRes.status, 200);
      const settingsPath = path.join(harness.dataDir, "slack-settings.json");
      const settingsStat = await fs.stat(settingsPath);
      assert.equal(settingsStat.mode & 0o777, 0o600);

      // Conversations list resolves IM peer displayName/peerIsBot, tags personaKey, and caches users.list for 5m
      const convRes1 = await sidecarFetch(
        harness,
        `/api/workbench/slack/conversations?environmentId=${ENV_ID}`,
      );
      assert.equal(convRes1.status, 200);
      const convData1 = (await convRes1.json()) as {
        conversations: Array<Record<string, unknown>>;
        users: Array<Record<string, unknown>>;
      };
      assert.equal(convData1.users.length, 4);
      const museConv = convData1.conversations.find((c) => c.id === "D_MUSE");
      assert.ok(museConv);
      assert.equal(museConv.kind, "im");
      assert.equal(museConv.name, "Muse");
      assert.equal(museConv.peerUserId, "U_MUSE");
      assert.equal(museConv.peerIsBot, true);
      assert.equal(museConv.personaKey, "muse");
      assert.equal(museConv.unreadCount, 1);

      const dotConv = convData1.conversations.find((c) => c.id === "C_ENG");
      assert.ok(dotConv);
      assert.equal(dotConv.kind, "channel");
      assert.equal(dotConv.personaKey, "dot");

      const usersCallsAfterFirst = harness.mockSlack.state.calls.filter(
        (c) => c.method === "users.list",
      ).length;
      assert.equal(usersCallsAfterFirst, 2); // 2 paginated pages

      // Second call without refresh reuses 5-min users cache
      const convRes2 = await sidecarFetch(
        harness,
        `/api/workbench/slack/conversations?environmentId=${ENV_ID}`,
      );
      assert.equal(convRes2.status, 200);
      const usersCallsAfterSecond = harness.mockSlack.state.calls.filter(
        (c) => c.method === "users.list",
      ).length;
      assert.equal(usersCallsAfterSecond, 2);

      // Call with refresh=1 refetches users.list
      const convRes3 = await sidecarFetch(
        harness,
        `/api/workbench/slack/conversations?environmentId=${ENV_ID}&refresh=1`,
      );
      assert.equal(convRes3.status, 200);
      const usersCallsAfterRefresh = harness.mockSlack.state.calls.filter(
        (c) => c.method === "users.list",
      ).length;
      assert.equal(usersCallsAfterRefresh, 4);

      // DM direct send (kind="im") must NOT prepend <@U_MUSE>
      const dmSendRes = await sidecarFetch(harness, "/api/workbench/slack/send", {
        method: "POST",
        body: {
          environmentId: ENV_ID,
          channelId: "D_MUSE",
          text: "总结一下今天的需求",
          personaKey: "muse",
        },
      });
      assert.equal(dmSendRes.status, 200);
      const dmSent = (await dmSendRes.json()) as { ok: boolean; message: Record<string, unknown> };
      assert.equal(dmSent.ok, true);
      assert.equal(dmSent.message.mine, true);
      assert.equal(dmSent.message.rawText, "总结一下今天的需求");
      assert.equal(harness.mockSlack.state.postedMessages.at(-1)?.text, "总结一下今天的需求");

      // Channel send with autoMention=true prepends <@U_DOT>
      const chSendRes = await sidecarFetch(harness, "/api/workbench/slack/send", {
        method: "POST",
        body: {
          environmentId: ENV_ID,
          channelId: "C_ENG",
          text: "帮我查一下发布日志",
          threadTs: "1700000100.000100",
          personaKey: "dot",
        },
      });
      assert.equal(chSendRes.status, 200);
      const chSent = (await chSendRes.json()) as { ok: boolean; message: Record<string, unknown> };
      assert.equal(chSent.message.rawText, "<@U_DOT> 帮我查一下发布日志");
      assert.equal(chSent.message.text, "@Dot 帮我查一下发布日志");
      assert.equal(chSent.message.threadTs, "1700000100.000100");
      assert.equal(
        harness.mockSlack.state.postedMessages.at(-1)?.text,
        "<@U_DOT> 帮我查一下发布日志",
      );
      assert.equal(harness.mockSlack.state.postedMessages.at(-1)?.thread_ts, "1700000100.000100");

      // Channel send when text ALREADY contains <@U_DOT> does NOT duplicate
      const chDupRes = await sidecarFetch(harness, "/api/workbench/slack/send", {
        method: "POST",
        body: {
          environmentId: ENV_ID,
          channelId: "C_ENG",
          text: "请 <@U_DOT> 看一下这个 PR",
          personaKey: "dot",
        },
      });
      assert.equal(chDupRes.status, 200);
      assert.equal(
        harness.mockSlack.state.postedMessages.at(-1)?.text,
        "请 <@U_DOT> 看一下这个 PR",
      );

      // Validation: empty or >8000 chars rejected with 400
      const emptySend = await sidecarFetch(harness, "/api/workbench/slack/send", {
        method: "POST",
        body: { environmentId: ENV_ID, channelId: "D_MUSE", text: "   " },
      });
      assert.equal(emptySend.status, 400);

      const longSend = await sidecarFetch(harness, "/api/workbench/slack/send", {
        method: "POST",
        body: { environmentId: ENV_ID, channelId: "D_MUSE", text: "a".repeat(8001) },
      });
      assert.equal(longSend.status, 400);
    } finally {
      await harness.close();
    }
  });

  test("fetches messages & threads in chronological order, formats Slack mrkdwn, and generates file-raw preview URLs", async () => {
    const harness = await createTestHarness();
    try {
      await sidecarFetch(harness, "/api/workbench/slack/token", {
        method: "POST",
        body: { environmentId: ENV_ID, userToken: VALID_TOKEN },
      });

      const msgRes = await sidecarFetch(
        harness,
        `/api/workbench/slack/messages?environmentId=${ENV_ID}&channelId=D_MUSE`,
      );
      assert.equal(msgRes.status, 200);
      const msgData = (await msgRes.json()) as {
        messages: Array<{
          ts: string;
          senderName: string;
          isBot: boolean;
          mine: boolean;
          text: string;
          rawText: string;
          files: Array<{ id: string; isImage: boolean; previewUrl: string | null }>;
        }>;
      };
      // Sorted chronologically ascending
      assert.equal(msgData.messages.length, 2);
      assert.equal(msgData.messages[0]!.ts, "1700000001.000100");
      assert.equal(msgData.messages[0]!.mine, true);
      assert.equal(msgData.messages[0]!.text, "Hey @Muse, can you review this?");

      assert.equal(msgData.messages[1]!.ts, "1700000002.000200");
      assert.equal(msgData.messages[1]!.senderName, "Muse");
      assert.equal(msgData.messages[1]!.isBot, true);
      assert.equal(msgData.messages[1]!.mine, false);
      assert.equal(
        msgData.messages[1]!.text,
        "Hi @Alice, check [设计文档](https://example.com/spec) & https://plain.dev!",
      );
      assert.equal(
        msgData.messages[1]!.rawText,
        "Hi <@U_ME>, check <https://example.com/spec|设计文档> &amp; <https://plain.dev>!",
      );
      assert.equal(msgData.messages[1]!.files.length, 1);
      assert.equal(msgData.messages[1]!.files[0]!.isImage, true);
      assert.equal(
        msgData.messages[1]!.files[0]!.previewUrl,
        `/api/workbench/slack/file-raw?environmentId=${ENV_ID}&fileId=F_IMG1`,
      );

      // Thread replies
      const threadRes = await sidecarFetch(
        harness,
        `/api/workbench/slack/thread?environmentId=${ENV_ID}&channelId=C_ENG&threadTs=1700000100.000100`,
      );
      assert.equal(threadRes.status, 200);
      const threadData = (await threadRes.json()) as {
        messages: Array<{ ts: string; senderName: string; text: string }>;
      };
      assert.equal(threadData.messages.length, 3);
      assert.deepEqual(
        threadData.messages.map((m) => m.ts),
        ["1700000100.000100", "1700000103.000300", "1700000105.000500"],
      );
      assert.equal(
        threadData.messages[2]!.text,
        "Latency p99 is 42ms. Details at [P99 Dashboard](https://metrics.example.com/p99).",
      );
    } finally {
      await harness.close();
    }
  });

  test("computes lightweight unread summary for bound personas only and updates on mark-read", async () => {
    const harness = await createTestHarness();
    try {
      // Unconfigured summary is fast and 0
      const unconfRes = await sidecarFetch(
        harness,
        `/api/workbench/slack/summary?environmentId=${ENV_ID}`,
      );
      assert.equal(unconfRes.status, 200);
      const unconf = (await unconfRes.json()) as Record<string, unknown>;
      assert.equal(unconf.configured, false);
      assert.equal(unconf.totalUnread, 0);
      assert.equal(unconf.hasNewReply, false);

      await sidecarFetch(harness, "/api/workbench/slack/token", {
        method: "POST",
        body: { environmentId: ENV_ID, userToken: VALID_TOKEN },
      });

      await sidecarFetch(harness, "/api/workbench/slack/personas", {
        method: "POST",
        body: {
          environmentId: ENV_ID,
          personas: {
            muse: {
              channelId: "D_MUSE",
              channelName: "Muse",
              kind: "im",
              botUserId: "U_MUSE",
              botDisplayName: "Muse",
              autoMention: false,
            },
            dot: {
              channelId: "C_ENG",
              channelName: "eng-dot",
              kind: "channel",
              botUserId: "U_DOT",
              botDisplayName: "Dot",
              autoMention: true,
            },
          },
        },
      });

      const callsBefore = harness.mockSlack.state.calls.length;
      const sumRes1 = await sidecarFetch(
        harness,
        `/api/workbench/slack/summary?environmentId=${ENV_ID}`,
      );
      assert.equal(sumRes1.status, 200);
      const sum1 = (await sumRes1.json()) as Record<string, unknown>;
      assert.equal(sum1.configured, true);
      assert.equal(sum1.museUnread, 1);
      assert.equal(sum1.dotUnread, 2);
      assert.equal(sum1.totalUnread, 3);
      assert.equal(sum1.hasNewReply, true);

      // Verify summary only queried bound channels (never C_RANDOM or G_PRIVATE)
      const historyQueriedChannels = harness.mockSlack.state.calls
        .slice(callsBefore)
        .filter((c) => c.method === "conversations.history")
        .map((c) => c.query.channel);
      assert.deepEqual(historyQueriedChannels.sort(), ["C_ENG", "D_MUSE"]);

      // Mark D_MUSE read (even if remote conversations.mark fails, local state persists!)
      harness.mockSlack.state.markShouldFail = true;
      const markMuseRes = await sidecarFetch(harness, "/api/workbench/slack/mark-read", {
        method: "POST",
        body: { environmentId: ENV_ID, channelId: "D_MUSE", ts: "1700000002.000200" },
      });
      assert.equal(markMuseRes.status, 200);
      assert.equal(harness.mockSlack.state.markCalls.length, 1);

      harness.mockSlack.state.markShouldFail = false;
      const markDotRes = await sidecarFetch(harness, "/api/workbench/slack/mark-read", {
        method: "POST",
        body: { environmentId: ENV_ID, channelId: "C_ENG", ts: "1700000105.000500" },
      });
      assert.equal(markDotRes.status, 200);

      const sumRes2 = await sidecarFetch(
        harness,
        `/api/workbench/slack/summary?environmentId=${ENV_ID}`,
      );
      const sum2 = (await sumRes2.json()) as Record<string, unknown>;
      assert.equal(sum2.museUnread, 0);
      assert.equal(sum2.dotUnread, 0);
      assert.equal(sum2.totalUnread, 0);
      assert.equal(sum2.hasNewReply, false);

      // New reply from Muse arrives
      const existingMuse = harness.mockSlack.state.historyByChannel.get("D_MUSE") ?? [];
      harness.mockSlack.state.historyByChannel.set("D_MUSE", [
        { ts: "1700000099.000100", user: "U_MUSE", bot_id: "B_MUSE", text: "New reply!" },
        ...existingMuse,
      ]);

      const sumRes3 = await sidecarFetch(
        harness,
        `/api/workbench/slack/summary?environmentId=${ENV_ID}`,
      );
      const sum3 = (await sumRes3.json()) as Record<string, unknown>;
      assert.equal(sum3.museUnread, 1);
      assert.equal(sum3.totalUnread, 1);
      assert.equal(sum3.hasNewReply, true);
    } finally {
      await harness.close();
    }
  });

  test("enforces SSRF host allowlist, size limit, and nosniff headers on file-raw proxy", async () => {
    const harness = await createTestHarness();
    try {
      await sidecarFetch(harness, "/api/workbench/slack/token", {
        method: "POST",
        body: { environmentId: ENV_ID, userToken: VALID_TOKEN },
      });

      // Unit-level URL validation checks
      assert.doesNotThrow(() =>
        validateSlackPrivateFileUrl("https://files.slack.com/files-pri/T1-F1/a.png"),
      );
      assert.doesNotThrow(() =>
        validateSlackPrivateFileUrl("https://files-origin.slack.com/files-pri/T1-F1/a.png"),
      );
      for (const badUrl of [
        "http://files.slack.com/a.png",
        "https://evil.com/a.png",
        "https://slack.com.evil.com/a.png",
        "https://not-slack.com/a.png",
        "https://user:pass@files.slack.com/a.png",
        "https://files.slack.com:8443/a.png",
        "https://127.0.0.1/a.png",
      ]) {
        assert.throws(() => validateSlackPrivateFileUrl(badUrl));
      }

      // Allowed files.slack.com image
      const imgRes = await sidecarFetch(
        harness,
        `/api/workbench/slack/file-raw?environmentId=${ENV_ID}&fileId=F_IMG1`,
      );
      assert.equal(imgRes.status, 200);
      assert.equal(imgRes.headers.get("x-content-type-options"), "nosniff");
      assert.equal(imgRes.headers.get("content-type"), "image/png");
      const imgBytes = Buffer.from(await imgRes.arrayBuffer());
      assert.equal(imgBytes.byteLength, 16);

      // Allowed *.slack.com subdomain
      const subRes = await sidecarFetch(
        harness,
        `/api/workbench/slack/file-raw?environmentId=${ENV_ID}&fileId=F_SUBDOMAIN`,
      );
      assert.equal(subRes.status, 200);
      assert.equal(await subRes.text(), "hello slack");

      // Active SVG forced to attachment + octet-stream + nosniff
      const svgRes = await sidecarFetch(
        harness,
        `/api/workbench/slack/file-raw?environmentId=${ENV_ID}&fileId=F_SVG`,
      );
      assert.equal(svgRes.status, 200);
      assert.equal(svgRes.headers.get("x-content-type-options"), "nosniff");
      assert.equal(svgRes.headers.get("content-type"), "application/octet-stream");
      assert.ok(svgRes.headers.get("content-disposition")?.startsWith("attachment;"));

      // SSRF blocked: evil host, plain http, and untrusted redirect
      const evilRes = await sidecarFetch(
        harness,
        `/api/workbench/slack/file-raw?environmentId=${ENV_ID}&fileId=F_SSRF_EVIL`,
      );
      assert.equal(evilRes.status, 403);

      const httpRes = await sidecarFetch(
        harness,
        `/api/workbench/slack/file-raw?environmentId=${ENV_ID}&fileId=F_SSRF_HTTP`,
      );
      assert.equal(httpRes.status, 403);

      const redirRes = await sidecarFetch(
        harness,
        `/api/workbench/slack/file-raw?environmentId=${ENV_ID}&fileId=F_SSRF_REDIRECT`,
      );
      assert.equal(redirRes.status, 403);
      assert.ok(
        !harness.mockSlack.state.fileDownloadRequests.some((u) => u.includes("169.254.169.254")),
      );

      // Oversized file (> 15 MiB) rejected with 413
      const bigRes = await sidecarFetch(
        harness,
        `/api/workbench/slack/file-raw?environmentId=${ENV_ID}&fileId=F_TOO_BIG`,
      );
      assert.equal(bigRes.status, 413);
    } finally {
      await harness.close();
    }
  });

  test("saves Slack thread and message to LibraryStorage without overwriting and triggers indexing", async () => {
    const harness = await createTestHarness();
    try {
      await sidecarFetch(harness, "/api/workbench/slack/token", {
        method: "POST",
        body: { environmentId: ENV_ID, userToken: VALID_TOKEN },
      });

      const save1Res = await sidecarFetch(harness, "/api/workbench/slack/save-to-library", {
        method: "POST",
        body: {
          environmentId: ENV_ID,
          channelId: "C_ENG",
          threadTs: "1700000100.000100",
          title: "Dot 延迟排查记录",
          folder: "slack/research",
        },
      });
      assert.equal(save1Res.status, 200);
      const save1 = (await save1Res.json()) as { ok: boolean; path: string; title: string };
      assert.equal(save1.ok, true);
      assert.equal(save1.title, "Dot 延迟排查记录");
      assert.equal(save1.path, "slack/research/Dot 延迟排查记录.md");

      const content1 = await fs.readFile(path.join(harness.libraryDir, save1.path), "utf8");
      assert.ok(content1.includes("# Dot 延迟排查记录"));
      assert.ok(content1.includes("eng-dot (C_ENG)"));
      assert.ok(content1.includes("Bob"));
      assert.ok(content1.includes("Dot [Bot]"));
      assert.ok(content1.includes("Latency p99 is 42ms"));
      assert.equal(harness.indexTriggerCount(), 1);

      // Saving again with same title avoids collision
      const save2Res = await sidecarFetch(harness, "/api/workbench/slack/save-to-library", {
        method: "POST",
        body: {
          environmentId: ENV_ID,
          channelId: "C_ENG",
          threadTs: "1700000100.000100",
          title: "Dot 延迟排查记录",
          folder: "slack/research",
        },
      });
      assert.equal(save2Res.status, 200);
      const save2 = (await save2Res.json()) as { ok: boolean; path: string; title: string };
      assert.equal(save2.path, "slack/research/Dot 延迟排查记录-2.md");
      assert.equal(harness.indexTriggerCount(), 2);

      // Save single message
      const saveMsgRes = await sidecarFetch(harness, "/api/workbench/slack/save-to-library", {
        method: "POST",
        body: {
          environmentId: ENV_ID,
          channelId: "D_MUSE",
          messageTs: "1700000002.000200",
        },
      });
      assert.equal(saveMsgRes.status, 200);
      const saveMsg = (await saveMsgRes.json()) as { ok: boolean; path: string; title: string };
      assert.ok(saveMsg.path.startsWith("slack/"));
      const msgContent = await fs.readFile(path.join(harness.libraryDir, saveMsg.path), "utf8");
      assert.ok(msgContent.includes("diagram.png"));
    } finally {
      await harness.close();
    }
  });

  test("expands Slack mentions (thread, message, channel) strictly read-only via /api/workbench/mentions/expand", async () => {
    const harness = await createTestHarness();
    try {
      await sidecarFetch(harness, "/api/workbench/slack/token", {
        method: "POST",
        body: { environmentId: ENV_ID, userToken: VALID_TOKEN },
      });

      const threadItemId = encodeSlackMentionItemId({
        kind: "thread",
        channelId: "C_ENG",
        threadTs: "1700000100.000100",
        channelName: "eng-dot",
      });
      const messageItemId = encodeSlackMentionItemId({
        kind: "message",
        channelId: "D_MUSE",
        messageTs: "1700000002.000200",
      });
      const channelItemId = encodeSlackMentionItemId({
        kind: "channel",
        channelId: "C_ENG",
        limit: 10,
      });

      assert.deepEqual(decodeSlackMentionItemId(threadItemId), {
        kind: "thread",
        channelId: "C_ENG",
        threadTs: "1700000100.000100",
        channelName: "eng-dot",
      });

      const postedBefore = harness.mockSlack.state.postedMessages.length;
      const markBefore = harness.mockSlack.state.markCalls.length;

      const expandRes = await sidecarFetch(harness, "/api/workbench/mentions/expand", {
        method: "POST",
        body: {
          environmentId: ENV_ID,
          mentions: [
            { sourceId: "slack", itemId: threadItemId, label: "Dot 线程" },
            { sourceId: "slack", itemId: messageItemId, label: "Muse 回复" },
            { sourceId: "slack", itemId: channelItemId, label: "eng-dot 近期" },
          ],
        },
      });
      assert.equal(expandRes.status, 200);
      const data = (await expandRes.json()) as {
        blocks: Array<{ sourceId: string; filename: string; title: string; text: string }>;
      };
      assert.equal(data.blocks.length, 3);
      for (const block of data.blocks) {
        assert.equal(block.sourceId, "slack");
        assert.ok(block.filename.startsWith("slack-") && block.filename.endsWith(".md"));
        assert.ok(block.text.length <= MENTION_MAX_ITEM_CHARS);
      }
      assert.ok(data.blocks[0]!.text.includes("Latency p99 is 42ms"));
      assert.ok(data.blocks[1]!.text.includes("设计文档"));
      assert.ok(data.blocks[2]!.text.includes("eng-dot"));

      // Strictly read-only: zero write calls during mention expansion
      assert.equal(harness.mockSlack.state.postedMessages.length, postedBefore);
      assert.equal(harness.mockSlack.state.markCalls.length, markBefore);

      // Truncation at MENTION_MAX_ITEM_CHARS
      harness.mockSlack.state.historyByChannel.set("C_RANDOM", [
        { ts: "1700000900.000100", user: "U_BOB", text: "X".repeat(MENTION_MAX_ITEM_CHARS + 5000) },
      ]);
      const longItemId = encodeSlackMentionItemId({ kind: "channel", channelId: "C_RANDOM" });
      const longRes = await sidecarFetch(harness, "/api/workbench/mentions/expand", {
        method: "POST",
        body: {
          environmentId: ENV_ID,
          mentions: [{ sourceId: "slack", itemId: longItemId }],
        },
      });
      assert.equal(longRes.status, 200);
      const longData = (await longRes.json()) as { blocks: Array<{ text: string }> };
      assert.ok(longData.blocks[0]!.text.length <= MENTION_MAX_ITEM_CHARS);
      assert.ok(longData.blocks[0]!.text.includes("已截断"));

      // Malformed sl: itemId rejected with 400
      const badMentionRes = await sidecarFetch(harness, "/api/workbench/mentions/expand", {
        method: "POST",
        body: {
          environmentId: ENV_ID,
          mentions: [{ sourceId: "slack", itemId: "sl:not_valid_json" }],
        },
      });
      assert.equal(badMentionRes.status, 400);
    } finally {
      await harness.close();
    }
  });

  test("enforces auth, session scopes, local environment check, and translates Slack API errors", async () => {
    const harness = await createTestHarness();
    try {
      // Unauthenticated -> 401
      const noCookie = await sidecarFetch(
        harness,
        `/api/workbench/slack/status?environmentId=${ENV_ID}`,
        { cookie: null },
      );
      assert.equal(noCookie.status, 401);

      // Wrong environmentId -> 400
      const wrongEnv = await sidecarFetch(
        harness,
        "/api/workbench/slack/status?environmentId=remote-env",
      );
      assert.equal(wrongEnv.status, 400);

      // Configure token with full permissions first
      await sidecarFetch(harness, "/api/workbench/slack/token", {
        method: "POST",
        body: { environmentId: ENV_ID, userToken: VALID_TOKEN },
      });

      // Read-only session can read status/manifest/mentions, cannot perform write actions
      harness.setSession({ authenticated: true, scopes: ["orchestration:read"] });

      const readStatus = await sidecarFetch(
        harness,
        `/api/workbench/slack/status?environmentId=${ENV_ID}`,
      );
      assert.equal(readStatus.status, 200);

      const writeDeniedChecks = await Promise.all([
        sidecarFetch(harness, "/api/workbench/slack/token", {
          method: "POST",
          body: { environmentId: ENV_ID, userToken: ALT_VALID_TOKEN },
        }),
        sidecarFetch(harness, `/api/workbench/slack/token?environmentId=${ENV_ID}`, {
          method: "DELETE",
        }),
        sidecarFetch(harness, "/api/workbench/slack/personas", {
          method: "POST",
          body: { environmentId: ENV_ID, personas: { muse: null } },
        }),
        sidecarFetch(harness, "/api/workbench/slack/send", {
          method: "POST",
          body: { environmentId: ENV_ID, channelId: "D_MUSE", text: "hi" },
        }),
        sidecarFetch(harness, "/api/workbench/slack/mark-read", {
          method: "POST",
          body: { environmentId: ENV_ID, channelId: "D_MUSE", ts: "1700000002.000200" },
        }),
        sidecarFetch(harness, "/api/workbench/slack/save-to-library", {
          method: "POST",
          body: { environmentId: ENV_ID, channelId: "C_ENG", threadTs: "1700000100.000100" },
        }),
      ]);
      for (const res of writeDeniedChecks) {
        assert.equal(res.status, 403);
      }

      // Restore full scopes to test Slack upstream error translations
      harness.setSession({
        authenticated: true,
        scopes: ["orchestration:read", "orchestration:operate"],
      });

      // missing_scope -> 403 with needed scope in message
      harness.mockSlack.state.apiErrorByMethod.set("conversations.history", {
        error: "missing_scope",
        needed: "im:history",
      });
      const scopeErrRes = await sidecarFetch(
        harness,
        `/api/workbench/slack/messages?environmentId=${ENV_ID}&channelId=D_MUSE`,
      );
      assert.equal(scopeErrRes.status, 403);
      const scopeErrBody = (await scopeErrRes.json()) as {
        error: { code: string; message: string };
      };
      assert.equal(scopeErrBody.error.code, "slack_missing_scope");
      assert.ok(scopeErrBody.error.message.includes("im:history"));

      // ratelimited -> 429 with retry-after seconds in message
      harness.mockSlack.state.apiErrorByMethod.set("conversations.history", {
        error: "ratelimited",
        retryAfter: 17,
      });
      const rateErrRes = await sidecarFetch(
        harness,
        `/api/workbench/slack/messages?environmentId=${ENV_ID}&channelId=D_MUSE`,
      );
      assert.equal(rateErrRes.status, 429);
      const rateErrBody = (await rateErrRes.json()) as { error: { code: string; message: string } };
      assert.equal(rateErrBody.error.code, "slack_rate_limited");
      assert.ok(rateErrBody.error.message.includes("17"));

      // invalid_auth -> 401
      harness.mockSlack.state.apiErrorByMethod.set("conversations.history", {
        error: "token_revoked",
      });
      const authErrRes = await sidecarFetch(
        harness,
        `/api/workbench/slack/messages?environmentId=${ENV_ID}&channelId=D_MUSE`,
      );
      assert.equal(authErrRes.status, 401);

      // Pure mrkdwn helper test
      const formatted = formatSlackMessageText(
        "Ping <@U1|fallback> &lt;raw&gt; <mailto:dev@example.com|dev@example.com>",
        new Map(),
      );
      assert.equal(formatted, "Ping @fallback <raw> dev@example.com");
    } finally {
      await harness.close();
    }
  });

  test("OpenCliSlackSender encodes text safely as base64 over SSH, parses envelopes, translates errors, and routes SlackService.sendMessage without OAuth fallback", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "t3-slack-opencli-test-"));
    try {
      const capturedCalls: Array<{ readonly file: string; readonly args: readonly string[] }> = [];
      const sender = new OpenCliSlackSender({
        sshHost: "baozhu-mac",
        opencliBin: "~/.local/bin/opencli",
        controlDir: path.join(tmpDir, "ssh-ctl"),
        execFileImpl: async (file, args) => {
          capturedCalls.push({ file, args });
          return {
            stdout:
              JSON.stringify({
                ok: true,
                data: {
                  ok: true,
                  channel: "C_DOT",
                  ts: "1797390500.123456",
                  threadTs: "1797390400.000001",
                  userId: "U_ME",
                  text: "<@U_DOT> 你好 $(whoami) `id`\n第二行",
                  message: {
                    ts: "1797390500.123456",
                    thread_ts: "1797390400.000001",
                    user: "U_ME",
                    text: "<@U_DOT> 你好 $(whoami) `id`\n第二行",
                    bot_id: null,
                  },
                },
              }) + "\n\n  Update available: v2.1.0 -> v2.2.0\n",
            stderr: "",
          };
        },
      });

      const specialText = "<@U_DOT> 你好 $(whoami) `id`\n第二行";
      const sent = await sender.sendMessage({
        channelId: "C_DOT",
        text: specialText,
        threadTs: "1797390400.000001",
        teamId: "T_TEAM",
      });
      assert.equal(sent.ts, "1797390500.123456");
      assert.equal(sent.channel, "C_DOT");
      assert.equal(sent.message?.botId, null);
      assert.equal(sent.message?.userId, "U_ME");
      assert.equal(capturedCalls.length, 1);
      assert.equal(capturedCalls[0]?.file, "ssh");
      const controlPathArg =
        capturedCalls[0]?.args.find((arg) => arg.startsWith("ControlPath=")) ?? "";
      assert.ok(controlPathArg.startsWith("ControlPath="));
      assert.ok(
        Buffer.byteLength(controlPathArg.slice("ControlPath=".length), "utf8") <= 84,
        `ControlPath must stay <= 84 bytes for Linux/macOS sun_path: ${controlPathArg}`,
      );
      const longControlTarget = resolveControlSocketTarget(
        "/very/long/directory/name/that/would/exceed/linux/unix/domain/socket/sun_path/limits/ssh-ctl",
        "baozhu-mac",
      );
      assert.ok(longControlTarget);
      assert.ok(Buffer.byteLength(longControlTarget.socketPath, "utf8") <= 84);
      const remoteCmd = capturedCalls[0]?.args.at(-1) ?? "";
      const expectedB64 = Buffer.from(specialText, "utf8").toString("base64");
      assert.ok(remoteCmd.includes(`--channel C_DOT --text-base64 ${expectedB64}`));
      assert.ok(remoteCmd.includes("--thread-ts 1797390400.000001"));
      assert.ok(remoteCmd.includes("--team T_TEAM"));
      assert.equal(remoteCmd.includes("$(whoami)"), false);

      assert.deepEqual(extractFirstJsonObject('{"ok":true,"data":{"ts":"1.2"}}\nUpdate notice'), {
        ok: true,
        data: { ts: "1.2" },
      });

      // Error translations: SSH unreachable & extension offline
      const unreachableSender = new OpenCliSlackSender({
        sshHost: "baozhu-mac",
        execFileImpl: async () => {
          throw Object.assign(new Error("ssh failed"), {
            stderr: "ssh: connect to host 127.0.0.1 port 2235: Connection refused",
          });
        },
      });
      await assert.rejects(
        () => unreachableSender.sendMessage({ channelId: "C_DOT", text: "hi" }),
        (err: unknown) =>
          err instanceof Error &&
          "code" in err &&
          (err as { code: string }).code === "slack_browser_unreachable",
      );

      const bridgeOfflineSender = new OpenCliSlackSender({
        sshHost: "baozhu-mac",
        execFileImpl: async () => ({
          stdout: JSON.stringify({
            ok: false,
            error: {
              code: "BRIDGE_ERROR",
              message: "Browser Bridge extension not connected",
            },
          }),
          stderr: "",
        }),
      });
      await assert.rejects(
        () => bridgeOfflineSender.sendMessage({ channelId: "C_DOT", text: "hi" }),
        (err: unknown) =>
          err instanceof Error &&
          "code" in err &&
          (err as { code: string }).code === "slack_browser_bridge_offline",
      );

      // SlackService routes sendMessage through browserSender (with autoMention, no OAuth postMessage)
      const secrets = new SecretStore(path.join(tmpDir, "secrets"));
      const configStore = new SlackConfigStore({ dataDir: tmpDir, secrets });
      await configStore.saveToken(VALID_TOKEN);
      await configStore.updatePersonas({
        dot: {
          channelId: "C_DOT",
          channelName: "dot",
          kind: "channel",
          botUserId: "U_DOT",
          botDisplayName: "Dot",
          autoMention: true,
        },
      });

      let oauthPostCalled = false;
      const client = new SlackClient({
        fetchImpl: (async (url) => {
          const u = String(url);
          if (u.includes("chat.postMessage")) {
            oauthPostCalled = true;
            return jsonResponse({ ok: false, error: "should_not_use_oauth_post" });
          }
          if (u.includes("auth.test")) {
            return jsonResponse({
              ok: true,
              team_id: "T_TEAM",
              team: "openclaude",
              user_id: "U_ME",
              user: "baozhu",
            });
          }
          if (u.includes("users.list")) {
            return jsonResponse({
              ok: true,
              members: [
                {
                  id: "U_ME",
                  name: "baozhu",
                  real_name: "Baozhu",
                  profile: { display_name: "Baozhu" },
                },
                { id: "U_DOT", name: "dot", is_bot: true, profile: { display_name: "Dot" } },
              ],
            });
          }
          return jsonResponse({ ok: true });
        }) as FetchLike,
      });

      const browserPayloads: SlackBrowserSendInput[] = [];
      const service = new SlackService({
        configStore,
        client,
        browserSender: {
          async sendMessage(sendInput) {
            browserPayloads.push(sendInput);
            return {
              ts: "1797390600.000100",
              channel: sendInput.channelId,
              message: {
                ts: "1797390600.000100",
                threadTs: sendInput.threadTs ?? null,
                userId: "U_ME",
                botId: null,
                username: null,
                botProfileName: null,
                subtype: null,
                text: sendInput.text,
                editedTs: null,
                replyCount: 0,
                latestReplyTs: null,
                files: [],
              },
            };
          },
        },
      });

      // Warm auth cache so cached teamId is forwarded
      await service.getStatus({ refresh: true });
      const msg = await service.sendMessage({
        channelId: "C_DOT",
        text: "请回复测试",
        personaKey: "dot",
      });
      assert.equal(oauthPostCalled, false);
      assert.equal(browserPayloads.length, 1);
      assert.equal(browserPayloads[0]?.text, "<@U_DOT> 请回复测试");
      assert.equal(browserPayloads[0]?.teamId, "T_TEAM");
      assert.equal(msg.botId, null);
      assert.equal(msg.mine, true);
      assert.equal(msg.ts, "1797390600.000100");
      assert.equal(msg.senderName, "Baozhu");
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("OpenCliSlackSender daemon HTTP fast path caches Slack tab, recovers pre-send, and falls back to SSH only when tunnel is unreachable", async () => {
    const daemonRequests: Array<{
      readonly action: string;
      readonly page?: string;
      readonly url?: string;
    }> = [];
    let execCount = 0;
    let shouldFailStaleOnce = false;
    let shouldFailWrongOriginOnce = false;

    const daemonFetch: FetchLike = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        action: string;
        page?: string;
        url?: string;
        code?: string;
      };
      daemonRequests.push({
        action: body.action,
        ...(body.page ? { page: body.page } : {}),
        ...(body.url ? { url: body.url } : {}),
      });

      if (body.action === "tabs") {
        if (execCount === 0) {
          return jsonResponse({
            ok: true,
            data: [
              { page: "PAGE_OTHER", url: "https://example.com" },
              { page: "PAGE_SLACK_1", url: "https://app.slack.com/client/T_TEAM/D_DOT" },
            ],
          });
        }
        return jsonResponse({ ok: true, data: [] });
      }
      if (body.action === "navigate") {
        return jsonResponse({ ok: true, page: "PAGE_SLACK_2" });
      }
      if (body.action === "exec") {
        execCount += 1;
        if (shouldFailStaleOnce) {
          shouldFailStaleOnce = false;
          return jsonResponse({ ok: false, error: "Page not found: PAGE_SLACK_1" });
        }
        if (shouldFailWrongOriginOnce) {
          shouldFailWrongOriginOnce = false;
          return jsonResponse({
            ok: true,
            page: body.page,
            data: {
              ok: false,
              preSend: true,
              errorCode: "wrong_origin",
              error: "Current tab is not on app.slack.com",
            },
          });
        }
        return jsonResponse({
          ok: true,
          page: body.page ?? "PAGE_SLACK_1",
          data: {
            ok: true,
            channel: "D_DOT",
            ts: `179739900${execCount}.000100`,
            userId: "U_ME",
            text: "ok",
            message: {
              ts: `179739900${execCount}.000100`,
              user: "U_ME",
              text: "ok",
              bot_id: null,
            },
          },
        });
      }
      return jsonResponse({ ok: false, error: "unexpected" }, 500);
    };

    let sshFallbackCalls = 0;
    const sender = new OpenCliSlackSender({
      daemonUrl: "http://127.0.0.1:19825",
      sshHost: "baozhu-mac",
      fetchImpl: daemonFetch,
      execFileImpl: async () => {
        sshFallbackCalls += 1;
        return {
          stdout: JSON.stringify({
            ok: true,
            data: {
              ok: true,
              channel: "D_DOT",
              ts: "1797399999.000100",
              userId: "U_ME",
              text: "ssh fallback",
              message: {
                ts: "1797399999.000100",
                user: "U_ME",
                text: "ssh fallback",
                bot_id: null,
              },
            },
          }),
          stderr: "",
        };
      },
    });

    // 1st send discovers existing Slack tab via `tabs` + calls `exec`
    const first = await sender.sendMessage({ channelId: "D_DOT", text: "first" });
    assert.equal(first.ts, "1797399001.000100");
    assert.deepEqual(
      daemonRequests.map((r) => `${r.action}:${r.page ?? ""}`),
      ["tabs:", "exec:PAGE_SLACK_1"],
    );

    // 2nd send uses cached page ID -> ONLY 1 `exec` call
    daemonRequests.length = 0;
    const second = await sender.sendMessage({ channelId: "D_DOT", text: "second" });
    assert.equal(second.ts, "1797399002.000100");
    assert.deepEqual(
      daemonRequests.map((r) => `${r.action}:${r.page ?? ""}`),
      ["exec:PAGE_SLACK_1"],
    );

    // Pre-send stale page recovery: re-lists tabs, navigates when empty, retries exec once
    daemonRequests.length = 0;
    shouldFailStaleOnce = true;
    const third = await sender.sendMessage({ channelId: "D_DOT", text: "third" });
    assert.equal(third.ts, "1797399004.000100");
    assert.deepEqual(
      daemonRequests.map((r) => `${r.action}:${r.page ?? ""}`),
      ["exec:PAGE_SLACK_1", "tabs:", "navigate:", "exec:PAGE_SLACK_2"],
    );

    // Pre-send wrong_origin recovery also retries once without falling back to SSH
    daemonRequests.length = 0;
    shouldFailWrongOriginOnce = true;
    const fourth = await sender.sendMessage({ channelId: "D_DOT", text: "fourth" });
    assert.equal(fourth.ts, "1797399006.000100");
    assert.equal(sshFallbackCalls, 0);

    // Transport unreachable (ECONNREFUSED) falls back cleanly to SSH CLI
    const fallbackSender = new OpenCliSlackSender({
      daemonUrl: "http://127.0.0.1:19825",
      sshHost: "baozhu-mac",
      fetchImpl: async () => {
        throw Object.assign(new TypeError("fetch failed"), {
          cause: { code: "ECONNREFUSED" },
        });
      },
      execFileImpl: async () => {
        sshFallbackCalls += 1;
        return {
          stdout: JSON.stringify({
            ok: true,
            data: {
              ok: true,
              channel: "D_DOT",
              ts: "1797399888.000100",
              userId: "U_ME",
              text: "fallback",
              message: {
                ts: "1797399888.000100",
                user: "U_ME",
                text: "fallback",
                bot_id: null,
              },
            },
          }),
          stderr: "",
        };
      },
    });
    const fallbackRes = await fallbackSender.sendMessage({ channelId: "D_DOT", text: "fallback" });
    assert.equal(fallbackRes.ts, "1797399888.000100");
    assert.equal(sshFallbackCalls, 1);

    // Extension disconnected does NOT fall back to SSH (same Chrome browser is offline)
    let sshShouldNotRun = 0;
    const offlineSender = new OpenCliSlackSender({
      daemonUrl: "http://127.0.0.1:19825",
      sshHost: "baozhu-mac",
      fetchImpl: async () =>
        jsonResponse({
          ok: false,
          errorCode: "extension_disconnected",
          error: "Browser Bridge extension not connected",
        }),
      execFileImpl: async () => {
        sshShouldNotRun += 1;
        return { stdout: "", stderr: "" };
      },
    });
    await assert.rejects(
      () => offlineSender.sendMessage({ channelId: "D_DOT", text: "offline" }),
      (err: unknown) =>
        err instanceof Error &&
        "code" in err &&
        (err as { code: string }).code === "slack_browser_bridge_offline",
    );
    assert.equal(sshShouldNotRun, 0);
  });

  test("extractTextFromSlackBlocks preserves rich_text paragraphs, links, ordered/bullet lists, inline styles, emoji, and block kit structures", async () => {
    const dotRichTextBlocks = [
      {
        type: "rich_text",
        elements: [
          {
            type: "rich_text_section",
            elements: [
              {
                type: "link",
                url: "https://github.com/heygen-com/hyperframes",
                text: "HyperFrames",
              },
              {
                type: "text",
                text: " (107,020 ★) 是 HeyGen 开源的框架。\n\n它和 ComfyUI 分工不同。\n\n要不要看看四站实战？\n\n",
              },
            ],
          },
          {
            type: "rich_text_list",
            style: "ordered",
            indent: 0,
            elements: [
              {
                type: "rich_text_section",
                elements: [{ type: "text", text: "查四站，重点看教学视频" }],
              },
              {
                type: "rich_text_section",
                elements: [{ type: "text", text: "跳过，看下一个" }],
              },
            ],
          },
          {
            type: "rich_text_list",
            style: "bullet",
            indent: 1,
            elements: [
              {
                type: "rich_text_section",
                elements: [
                  { type: "text", text: "重点", style: { bold: true } },
                  { type: "text", text: " 与 " },
                  { type: "text", text: "斜体", style: { italic: true } },
                  { type: "text", text: " 和 " },
                  { type: "text", text: "删除", style: { strike: true } },
                  { type: "text", text: " 以及 " },
                  { type: "text", text: "pnpm dev", style: { code: true } },
                  { type: "text", text: " " },
                  { type: "emoji", name: "wave", unicode: "1f44b" },
                ],
              },
            ],
          },
          {
            type: "rich_text_quote",
            elements: [{ type: "text", text: "引用第一行\n引用第二行" }],
          },
          {
            type: "rich_text_preformatted",
            elements: [{ type: "text", text: "const x = 1;\nconsole.log(x);" }],
          },
        ],
      },
      { type: "divider" },
      { type: "header", text: { type: "plain_text", text: "总结" } },
      {
        type: "section",
        text: { type: "mrkdwn", text: "主段落" },
        fields: [{ type: "mrkdwn", text: "*字段*：值" }],
      },
    ];

    const extracted = extractTextFromSlackBlocks(dotRichTextBlocks);
    assert.equal(
      extracted,
      [
        "[HyperFrames](https://github.com/heygen-com/hyperframes) (107,020 ★) 是 HeyGen 开源的框架。\n\n它和 ComfyUI 分工不同。\n\n要不要看看四站实战？",
        "1. 查四站，重点看教学视频\n2. 跳过，看下一个\n  - **重点** 与 _斜体_ 和 ~~删除~~ 以及 `pnpm dev` 👋",
        "> 引用第一行\n> 引用第二行",
        "```\nconst x = 1;\nconsole.log(x);\n```",
        "---",
        "### 总结",
        "主段落\n*字段*：值",
      ].join("\n\n"),
    );

    // SlackClient.getConversationHistory prefers structured blocks over flattened entry.text
    const client = new SlackClient({
      fetchImpl: (async () =>
        jsonResponse({
          ok: true,
          messages: [
            {
              ts: "1797394023.382619",
              user: "U_DOT",
              bot_id: "B_DOT",
              text: "flattened text 1. item 2. item",
              blocks: dotRichTextBlocks.slice(0, 1),
            },
          ],
          has_more: false,
        })) as FetchLike,
    });
    const history = await client.getConversationHistory(VALID_TOKEN, "D_DOT");
    assert.equal(history.messages.length, 1);
    assert.ok(
      history.messages[0]?.text.includes("\n\n1. 查四站，重点看教学视频\n2. 跳过，看下一个"),
    );
    assert.ok(
      history.messages[0]?.text.startsWith(
        "[HyperFrames](https://github.com/heygen-com/hyperframes)",
      ),
    );
  });
});
