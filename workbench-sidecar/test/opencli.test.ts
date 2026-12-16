import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { LocalEnvironmentResolver, SessionAuthenticator, type FetchLike } from "../src/auth.ts";
import type { SidecarConfig } from "../src/config.ts";
import { OpenCliConversationService } from "../src/opencli/conversations.ts";
import { createServer } from "../src/server.ts";
import type { Installer } from "../src/skills/installer.ts";
import type { SkillsShService } from "../src/skills/skills-sh.ts";
import type { ThreadLaunchRelationReader } from "../src/state/ThreadLaunchRelations.ts";
import { jsonResponse } from "./helpers.ts";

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

describe("OpenCLI conversations module", () => {
  test("fetches ChatGPT and Gemini conversations via daemon HTTP fast path, caches 60s, filters by query, and recovers stale pages", async () => {
    let nowMs = 1_700_000_000_000;
    const calls: Array<{
      readonly session: string;
      readonly action: string;
      readonly page?: string;
    }> = [];
    let failStaleOnce = false;

    const fetchImpl: FetchLike = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        session: string;
        action: string;
        page?: string;
      };
      calls.push({
        session: body.session,
        action: body.action,
        ...(body.page ? { page: body.page } : {}),
      });

      if (body.action === "tabs") {
        if (body.session === "t3-chatgpt-list") {
          return jsonResponse({
            ok: true,
            data: [{ page: "PAGE_CG_1", url: "https://chatgpt.com/" }],
          });
        }
        return jsonResponse({ ok: true, data: [] });
      }
      if (body.action === "navigate") {
        return jsonResponse({
          ok: true,
          page: body.session === "t3-chatgpt-list" ? "PAGE_CG_2" : "PAGE_GM_1",
        });
      }
      if (body.action === "exec") {
        if (failStaleOnce) {
          failStaleOnce = false;
          return jsonResponse({ ok: false, error: "Page not found: PAGE_CG_1" });
        }
        if (body.session === "t3-chatgpt-list") {
          return jsonResponse({
            ok: true,
            page: body.page ?? "PAGE_CG_1",
            data: {
              ok: true,
              items: [
                {
                  id: "cg-1",
                  title: "Archify 功能介绍",
                  url: "https://chatgpt.com/c/cg-1",
                  updatedAt: "2026-12-16T01:46:47Z",
                },
                {
                  id: "cg-2",
                  title: "Scrapling 和 Firecrawl 对比",
                  url: "https://chatgpt.com/c/cg-2",
                  updatedAt: "2026-12-16T04:18:31Z",
                },
              ],
            },
          });
        }
        return jsonResponse({
          ok: true,
          page: body.page ?? "PAGE_GM_1",
          data: {
            ok: true,
            items: [
              {
                id: "gm-1",
                title: "OpenViking 与 Hindsight 对比",
                url: "https://gemini.google.com/app/gm-1",
                updatedAt: null,
              },
            ],
          },
        });
      }
      return jsonResponse({ ok: false, error: "unexpected" }, 500);
    };

    const service = new OpenCliConversationService({
      daemonUrl: "http://127.0.0.1:19825",
      sshHost: "baozhu-mac",
      fetchImpl,
      now: () => nowMs,
    });

    // 1. Initial ChatGPT fetch discovers existing tab and caches items
    const cgFirst = await service.listConversations({ provider: "chatgpt", limit: 15 });
    assert.equal(cgFirst.cached, false);
    assert.equal(cgFirst.items.length, 2);
    assert.equal(cgFirst.items[0]?.id, "cg-1");
    assert.deepEqual(
      calls.map((c) => `${c.session}:${c.action}:${c.page ?? ""}`),
      ["t3-chatgpt-list:tabs:", "t3-chatgpt-list:exec:PAGE_CG_1"],
    );

    // 2. Subsequent search within 60s uses cache (0 daemon calls)
    calls.length = 0;
    const cgFiltered = await service.listConversations({
      provider: "chatgpt",
      query: "firecrawl",
      limit: 15,
    });
    assert.equal(cgFiltered.cached, true);
    assert.equal(cgFiltered.items.length, 1);
    assert.equal(cgFiltered.items[0]?.id, "cg-2");
    assert.equal(calls.length, 0);

    // 3. Explicit refresh after stale page recovers cleanly
    failStaleOnce = true;
    nowMs += 10_000;
    const cgRefreshed = await service.listConversations({
      provider: "chatgpt",
      refresh: true,
    });
    assert.equal(cgRefreshed.cached, false);
    assert.equal(cgRefreshed.items.length, 2);
    assert.deepEqual(
      calls.map((c) => `${c.action}:${c.page ?? ""}`),
      ["exec:PAGE_CG_1", "tabs:", "exec:PAGE_CG_1"],
    );

    // 4. Gemini navigates when tabs list is empty and returns sidebar conversations
    calls.length = 0;
    const gmRes = await service.listConversations({ provider: "gemini", limit: 15 });
    assert.equal(gmRes.items.length, 1);
    assert.equal(gmRes.items[0]?.url, "https://gemini.google.com/app/gm-1");
    assert.deepEqual(
      calls.map((c) => `${c.action}:${c.page ?? ""}`),
      ["tabs:", "navigate:", "exec:PAGE_GM_1"],
    );
  });

  test("falls back to SSH CLI when daemon tunnel is unreachable and translates auth_required without SSH fallback", async () => {
    let sshCalls = 0;
    const fallbackService = new OpenCliConversationService({
      daemonUrl: "http://127.0.0.1:19825",
      sshHost: "baozhu-mac",
      fetchImpl: async () => {
        throw Object.assign(new TypeError("fetch failed"), {
          cause: { code: "ECONNREFUSED" },
        });
      },
      execFileImpl: async () => {
        sshCalls += 1;
        return {
          stdout: JSON.stringify({
            ok: true,
            data: [
              {
                Index: 1,
                Id: "cg-ssh-1",
                Title: "SSH Fallback Chat",
                Url: "https://chatgpt.com/c/cg-ssh-1",
              },
            ],
          }),
          stderr: "",
        };
      },
    });
    const res = await fallbackService.listConversations({ provider: "chatgpt" });
    assert.equal(sshCalls, 1);
    assert.equal(res.items.length, 1);
    assert.equal(res.items[0]?.id, "cg-ssh-1");

    let sshShouldNotRun = 0;
    const authFailService = new OpenCliConversationService({
      daemonUrl: "http://127.0.0.1:19825",
      sshHost: "baozhu-mac",
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as { action: string };
        if (body.action === "tabs") {
          return jsonResponse({ ok: true, data: [{ page: "P1", url: "https://chatgpt.com/" }] });
        }
        return jsonResponse({
          ok: true,
          page: "P1",
          data: { ok: false, preCheck: false, errorCode: "auth_required", error: "not logged in" },
        });
      },
      execFileImpl: async () => {
        sshShouldNotRun += 1;
        return { stdout: "", stderr: "" };
      },
    });
    await assert.rejects(
      () => authFailService.listConversations({ provider: "chatgpt" }),
      (err: unknown) =>
        err instanceof Error &&
        "code" in err &&
        (err as { code: string }).code === "opencli_auth_required",
    );
    assert.equal(sshShouldNotRun, 0);
  });

  test("HTTP route /api/workbench/opencli/conversations enforces auth, local env, and provider validation", async () => {
    const authFetch: FetchLike = async (input) => {
      const rawUrl =
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (rawUrl.endsWith("/.well-known/t3/environment")) {
        return jsonResponse({ environmentId: ENV_ID });
      }
      if (rawUrl.endsWith("/api/auth/session")) {
        return jsonResponse({ authenticated: true, scopes: ["orchestration:read"] });
      }
      return jsonResponse({}, 404);
    };

    const conversations = new OpenCliConversationService({
      daemonUrl: "http://127.0.0.1:19825",
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as { action: string };
        if (body.action === "tabs") {
          return jsonResponse({
            ok: true,
            data: [{ page: "P_GM", url: "https://gemini.google.com/app" }],
          });
        }
        return jsonResponse({
          ok: true,
          page: "P_GM",
          data: {
            ok: true,
            items: [
              {
                id: "gm-abc",
                title: "Gemini 测试对话",
                url: "https://gemini.google.com/app/gm-abc",
                updatedAt: null,
              },
            ],
          },
        });
      },
    });

    const server = createServer({
      config: makeConfig(),
      skills: {} as SkillsShService,
      installer: {} as Installer,
      auth: new SessionAuthenticator({ origin: "http://127.0.0.1:5733", fetchImpl: authFetch }),
      localEnvironment: new LocalEnvironmentResolver({
        origin: "http://127.0.0.1:5733",
        fetchImpl: authFetch,
      }),
      threadLaunchRelations: {} as ThreadLaunchRelationReader,
      opencli: { conversations },
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const baseUrl = `http://127.0.0.1:${String(address.port)}`;

    try {
      // Unauthenticated -> 401
      const noCookie = await globalThis.fetch(
        `${baseUrl}/api/workbench/opencli/conversations?environmentId=${ENV_ID}&provider=gemini`,
      );
      assert.equal(noCookie.status, 401);

      // Invalid provider -> 400
      const badProvider = await globalThis.fetch(
        `${baseUrl}/api/workbench/opencli/conversations?environmentId=${ENV_ID}&provider=unknown`,
        { headers: { cookie: "t3=session" } },
      );
      assert.equal(badProvider.status, 400);

      // Valid request -> 200
      const okRes = await globalThis.fetch(
        `${baseUrl}/api/workbench/opencli/conversations?environmentId=${ENV_ID}&provider=gemini&limit=15`,
        { headers: { cookie: "t3=session" } },
      );
      assert.equal(okRes.status, 200);
      const body = (await okRes.json()) as {
        provider: string;
        items: Array<{ id: string; title: string; url: string }>;
      };
      assert.equal(body.provider, "gemini");
      assert.equal(body.items.length, 1);
      assert.equal(body.items[0]?.id, "gm-abc");
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    }
  });
});
