import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { LocalEnvironmentResolver, SessionAuthenticator } from "../src/auth.ts";
import type { SidecarConfig } from "../src/config.ts";
import { JarvisCli } from "../src/jarvis/cli.ts";
import { fetchJarvisRelease, installJarvisRelease } from "../src/jarvis/install.ts";
import { extractAuthUrl, validateLoopbackCallbackUrl } from "../src/jarvis/login.ts";
import { JarvisMentionService, decodeJarvisBug, encodeJarvisBug } from "../src/jarvis/mentions.ts";
import { JarvisPickerStore } from "../src/jarvis/pickerStore.ts";
import { JarvisQueryError, parseJarvisBugQuery, type JarvisBugQuery } from "../src/jarvis/query.ts";
import { JarvisSearchService } from "../src/jarvis/search.ts";
import { JarvisService } from "../src/jarvis/service.ts";
import { createServer } from "../src/server.ts";
import { Logger } from "../src/shared/logger.ts";
import { ModelService } from "../src/shared/modelService.ts";
import { SecretStore } from "../src/shared/secrets.ts";
import { WorkbenchSettingsStore } from "../src/shared/settingsStore.ts";
import type { Installer } from "../src/skills/installer.ts";
import type { SkillsShService } from "../src/skills/skills-sh.ts";

async function makeTempDir() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "jarvis-test-"));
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
  const server = http.createServer(handler);
  return listen(server);
}

async function writeFakeJarvisCli(dir: string): Promise<string> {
  const scriptPath = path.join(dir, "fake-jarvis.mjs");
  const script = `#!/usr/bin/env node
const args = process.argv.slice(2);
const out = (payload) => process.stdout.write(JSON.stringify(payload));
if (args[0] === "version") {
  out({ ok: true, data: { version: "0.26.0", platform: "linux-arm64" } });
} else if (args[0] === "auth" && args[1] === "status") {
  out({ ok: true, data: { authenticated: true, user: { id: 42, name: "测试同学" } } });
} else if (args[0] === "project" && args[1] === "list") {
  const nameIdx = args.indexOf("--name");
  const filter = nameIdx >= 0 ? (args[nameIdx + 1] ?? "") : "";
  const all = [
    { id: 101, name: "安心买" },
    { id: 102, name: "结算中心" },
  ].filter((p) => !filter || p.name.includes(filter));
  out({ ok: true, data: { list: all, total: all.length } });
} else if (args[0] === "bug" && args[1] === "list") {
  const createdByMe = args.includes("--created-by-me");
  const list = createdByMe
    ? [{ id: 202, projectId: 101, bugTitle: "我创建的退款异常", status: 2, priority: 1, severity: 2, updateTime: "2026-10-02 10:00:00" }]
    : [
        { id: 201, projectId: 101, bugTitle: "发货超时", status: 1, priority: 1, severity: 2, updateTime: "2026-10-03 10:00:00" },
        { id: 203, projectId: 101, bugTitle: "已关闭单据", status: 3, priority: 3, severity: 4, updateTime: "2026-10-01 10:00:00" },
      ];
  out({ ok: true, data: { list, total: list.length } });
} else if (args[0] === "bug" && args[1] === "detail") {
  const bugId = Number(args[args.indexOf("--bug-id") + 1] ?? "0");
  if (bugId === 999) {
    out({ ok: false, error: { code: "not_found", message: "missing" } });
  } else {
    out({
      ok: true,
      data: {
        id: bugId,
        projectId: 101,
        bugTitle: "发货超时详情",
        bugDescription: "复现步骤：提交发货单超时",
        status: 1,
        priority: 1,
        severity: 2,
        logs: { list: [{ id: 1, userName: "测试同学", log: "创建 Bug" }], complete: true },
      },
    });
  }
} else {
  out({ ok: false, error: { code: "unknown_command", message: args.join(" ") } });
}
`;
  await writeFile(scriptPath, script, { mode: 0o755 });
  await chmod(scriptPath, 0o755);
  return scriptPath;
}

describe("jarvis install & login helpers", () => {
  it("verifies SHA-256 and size on install and rejects mismatched checksum", async () => {
    const tmp = await makeTempDir();
    try {
      const payload = Buffer.from("#!/bin/sh\necho ok\n", "utf8");
      const sha256 = createHash("sha256").update(payload).digest("hex");
      const seenRequests: Array<{ url: string; body: unknown }> = [];
      const releaseServer = await startFakeServer((req, res) => {
        if (req.url === "/releases") {
          let raw = "";
          req.setEncoding("utf8");
          req.on("data", (chunk) => {
            raw += chunk;
          });
          req.on("end", () => {
            seenRequests.push({ url: req.url ?? "", body: JSON.parse(raw) });
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                list: [
                  {
                    id: 243,
                    channel: "stable",
                    platform: "linux-arm64",
                    versionName: "0.26.0",
                    buildNumber: 26,
                    downloadUrl:
                      "https://gitlab.xianghuanji.com/api/v4/projects/jarvis2%2Fjarvis-cli/packages/generic/jarvis-cli/0.26.0/jarvis-linux-arm64",
                    published: true,
                    appId: "jarvis-cli",
                    sha256,
                    artifactSize: String(payload.byteLength),
                  },
                ],
              }),
            );
          });
          return;
        }
        if (req.url === "/bin/243/download?appId=jarvis-cli") {
          seenRequests.push({ url: req.url, body: null });
          res.writeHead(200, { "content-type": "application/octet-stream" });
          res.end(payload);
          return;
        }
        res.writeHead(404).end();
      });
      try {
        const release = await fetchJarvisRelease({
          version: "0.26.0",
          releaseApiUrl: `${releaseServer.origin}/releases`,
          downloadBaseUrl: `${releaseServer.origin}/bin`,
        });
        assert.deepEqual(seenRequests[0], {
          url: "/releases",
          body: { appId: "jarvis-cli", platform: "linux-arm64", channel: "stable" },
        });
        assert.equal(
          release.downloadUrl,
          `${releaseServer.origin}/bin/243/download?appId=jarvis-cli`,
        );
        const installedPath = await installJarvisRelease({ dataDir: tmp.path, release });
        assert.equal(seenRequests[1]?.url, "/bin/243/download?appId=jarvis-cli");
        const content = await readFile(installedPath);
        assert.deepEqual(content, payload);
        const info = await stat(installedPath);
        assert.equal(info.mode & 0o777, 0o700);

        await assert.rejects(
          () =>
            installJarvisRelease({
              dataDir: tmp.path,
              release: { ...release, sha256: "0".repeat(64) },
            }),
          /checksum_mismatch|SHA-256/u,
        );
      } finally {
        await releaseServer.close();
      }
    } finally {
      await tmp.cleanup();
    }
  });

  it("extracts auth URL and strictly validates loopback callback URL", () => {
    const extracted = extractAuthUrl(
      "Open https://jarvis.eshetang.com/auth?redirect_uri=http%3A%2F%2F127.0.0.1%3A43210%2Fcb to sign in",
    );
    assert.deepEqual(extracted, {
      authUrl: "https://jarvis.eshetang.com/auth?redirect_uri=http%3A%2F%2F127.0.0.1%3A43210%2Fcb",
      callbackPort: 43210,
    });

    const withLogPrefix = extractAuthUrl(
      '{"api_environment":"https://jarvis.eshetang.com","event":"login.start"}\n' +
        "https://oauth2.eshetang.com/public/login/authorize?app_id=jarvis-cli&callback_url=http%3A%2F%2F127.0.0.1%3A51234%2Fcallback\n",
    );
    assert.deepEqual(withLogPrefix, {
      authUrl:
        "https://oauth2.eshetang.com/public/login/authorize?app_id=jarvis-cli&callback_url=http%3A%2F%2F127.0.0.1%3A51234%2Fcallback",
      callbackPort: 51234,
    });

    const valid = validateLoopbackCallbackUrl("http://localhost:43210/cb?code=abc", 43210);
    assert.equal(valid.toString(), "http://127.0.0.1:43210/cb?code=abc");

    assert.throws(() => validateLoopbackCallbackUrl("http://127.0.0.1:9999/cb?code=abc", 43210));
    assert.throws(() => validateLoopbackCallbackUrl("https://evil.example:43210/cb", 43210));
  });

  it("parses real multi-line jarvis CLI JSON output with snake_case user_id and preserves user HOME", async () => {
    const tmp = await makeTempDir();
    try {
      const scriptPath = path.join(tmp.path, "real-shape-jarvis.mjs");
      await writeFile(
        scriptPath,
        `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "auth" && args[1] === "status") {
  process.stderr.write(JSON.stringify({ event: "auth.status", level: "INFO" }) + "\\n");
  process.stdout.write(JSON.stringify({
    ok: true,
    data: { authenticated: true, user: { user_id: 10058, name: "许涛" } },
  }) + "\\n");
} else if (args[0] === "version") {
  process.stdout.write(JSON.stringify({
    ok: true,
    data: { app_id: "jarvis-cli", version: "0.26.0", platform: "linux-arm64" },
  }) + "\\n");
}
`,
        { mode: 0o755 },
      );
      await chmod(scriptPath, 0o755);
      const cli = new JarvisCli(tmp.path, {
        executable: scriptPath,
        env: { HOME: "/home/example-user", PATH: process.env.PATH },
      });
      assert.equal(cli.environment.HOME, "/home/example-user");
      const auth = await cli.auth();
      assert.deepEqual(auth, { user: { id: 10058, name: "许涛" }, errorCode: null });
    } finally {
      await tmp.cleanup();
    }
  });
});

describe("jarvis query parser & search service", () => {
  it("validates strict bug query schema and rejects malformed payloads", () => {
    const parsed = parseJarvisBugQuery({
      scope: "assigned",
      statuses: [1],
      priorities: [1, 2],
      severities: [],
      order: "newest",
      timeWindow: { since: 1_000, until: 2_000, field: "update" },
      titleKeywords: ["发货"],
      projectNames: [],
      unrecognized: null,
    });
    assert.equal(parsed.scope, "assigned");
    assert.throws(() =>
      parseJarvisBugQuery({
        scope: "assigned",
        statuses: [1],
        priorities: [],
        severities: [],
        order: "newest",
        timeWindow: { since: 2_000, until: 1_000, field: "update" },
        titleKeywords: [],
        projectNames: [],
        unrecognized: null,
      }),
    );
    assert.throws(() =>
      parseJarvisBugQuery({
        scope: "assigned",
        statuses: [],
        priorities: [],
        severities: [],
        order: "newest",
        timeWindow: null,
        titleKeywords: [],
        projectNames: [],
        unrecognized: null,
        extra: true,
      }),
    );
  });

  it("supports omit recalculation and never falls back to title search on interpreter error", async () => {
    const tmp = await makeTempDir();
    try {
      const cliPath = await writeFakeJarvisCli(tmp.path);
      const cli = new JarvisCli(tmp.path, { executable: cliPath });
      const baseQuery: JarvisBugQuery = {
        scope: "assigned",
        statuses: [1],
        priorities: [],
        severities: [],
        order: "newest",
        timeWindow: null,
        titleKeywords: ["发货"],
        projectNames: [],
        unrecognized: null,
      };
      const service = new JarvisSearchService({
        cli,
        interpreter: {
          interpret: async () => baseQuery,
        },
        now: () => 1_760_000_000_000,
      });

      const filtered = await service.searchProjectBugs({ projectId: 101, query: "未解决的发货" });
      assert.equal(filtered.available, true);
      assert.deepEqual(
        filtered.bugs.map((b) => b.id),
        [201],
      );

      const omitted = await service.searchProjectBugs({
        projectId: 101,
        query: "未解决的发货",
        omit: ["scope:assigned", "status:1", "title"],
      });
      assert.equal(omitted.available, true);
      assert.deepEqual(
        omitted.bugs.map((b) => b.id),
        [201, 202, 203],
      );

      const failing = new JarvisSearchService({
        cli,
        interpreter: {
          interpret: async () => {
            throw new JarvisQueryError("timeout");
          },
        },
      });
      const failed = await failing.searchProjectBugs({ projectId: 101, query: "超时测试" });
      assert.equal(failed.available, false);
      assert.equal(failed.errorCode, "timeout");
      assert.deepEqual(failed.bugs, []);
    } finally {
      await tmp.cleanup();
    }
  });
});

describe("jarvis mentions, picker store & HTTP routes", () => {
  it("caches primeDetail, enforces fail-closed expand, and persists last project", async () => {
    const tmp = await makeTempDir();
    try {
      const cliPath = await writeFakeJarvisCli(tmp.path);
      let detailCalls = 0;
      const realCli = new JarvisCli(tmp.path, { executable: cliPath });
      const countingCli = {
        bugDetail: async (projectId: number, bugId: number, signal?: AbortSignal) => {
          detailCalls += 1;
          return realCli.bugDetail(projectId, bugId, signal);
        },
      };
      const service = new JarvisService({
        dataDir: tmp.path,
        cli: realCli,
        getSettings: async () => new WorkbenchSettingsStore(tmp.path).read(),
        modelService: { generateContent: async () => ({}) },
      });
      const mentions = new JarvisMentionService({
        cli: countingCli,
        service,
        now: () => 1_760_000_000_000,
      });

      const encoded = encodeJarvisBug(101, 201);
      assert.deepEqual(decodeJarvisBug(encoded), { kind: "bug", projectId: 101, bugId: 201 });

      const primed = await mentions.primeDetail(101, 201);
      assert.equal(primed.errorCode, null);
      const expanded = await mentions.expand([
        { sourceId: "jarvis", itemId: encoded, label: "#201 发货超时" },
      ]);
      assert.equal(detailCalls, 1);
      const block = [...expanded.values()][0] ?? "";
      assert.ok(block.includes("[codexhost Jarvis]"));
      assert.ok(block.includes("发货超时详情"));

      // Fail-closed when one item errors
      await assert.rejects(
        () =>
          mentions.expand([
            { sourceId: "jarvis", itemId: encoded, label: "#201" },
            { sourceId: "jarvis", itemId: encodeJarvisBug(101, 999), label: "#999" },
          ]),
        /详情读取失败/u,
      );

      // Picker store
      const store = new JarvisPickerStore(tmp.path);
      assert.equal(await store.get(42), null);
      await store.set(42, { id: 101, name: "安心买" });
      assert.deepEqual(await store.get(42), { id: 101, name: "安心买" });

      mentions.dispose();
      service.dispose();
    } finally {
      await tmp.cleanup();
    }
  });

  it("enforces session scope and local environment on /api/workbench/jarvis/*", async () => {
    const tmp = await makeTempDir();
    try {
      const cliPath = await writeFakeJarvisCli(tmp.path);
      const fakeT3 = await startFakeServer((req, res) => {
        if (req.url === "/api/auth/session") {
          const cookie = req.headers.cookie ?? "";
          if (cookie.includes("readonly=1")) {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ authenticated: true, permissions: ["orchestration:read"] }));
            return;
          }
          if (cookie.includes("full=1")) {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                authenticated: true,
                permissions: ["orchestration:read", "orchestration:operate"],
              }),
            );
            return;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ authenticated: false }));
          return;
        }
        if (req.url === "/.well-known/t3/environment") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ environmentId: "env-local" }));
          return;
        }
        res.writeHead(404).end();
      });

      const logger = new Logger(tmp.path);
      const settingsStore = new WorkbenchSettingsStore(tmp.path);
      await settingsStore.update({ jarvisExecutable: cliPath });
      const modelService = new ModelService({
        secrets: new SecretStore(tmp.path),
        logger,
        getSettings: () => settingsStore.read(),
      });
      const jarvisService = new JarvisService({
        dataDir: tmp.path,
        logger,
        getSettings: () => settingsStore.read(),
        modelService,
      });
      const jarvisMentions = new JarvisMentionService({
        cli: jarvisService.cli,
        service: jarvisService,
      });
      const jarvisPickerStore = new JarvisPickerStore(tmp.path);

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
        magpieConfigDir: path.join(tmp.path, "magpie-config"),
        magpieLibraryDir: path.join(tmp.path, "magpie-library"),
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
          listForThread: async ({ threadId }) => ({
            threadId,
            relations: [],
            truncated: false,
          }),
        },
        settingsStore,
        modelService,
        jarvis: {
          service: jarvisService,
          mentions: jarvisMentions,
          pickerStore: jarvisPickerStore,
        },
      });
      const bound = await listen(server);
      try {
        // Read-only session can read status
        const statusRes = await fetch(
          `${bound.origin}/api/workbench/jarvis/status?environmentId=env-local`,
          {
            headers: { cookie: "readonly=1" },
          },
        );
        assert.equal(statusRes.status, 200);
        const statusBody = (await statusRes.json()) as {
          installed: boolean;
          authenticated: boolean;
          userName: string;
        };
        assert.equal(statusBody.installed, true);
        assert.equal(statusBody.authenticated, true);
        assert.equal(statusBody.userName, "测试同学");

        // Read-only session cannot call remember-project (operate)
        const forbidden = await fetch(`${bound.origin}/api/workbench/jarvis/remember-project`, {
          method: "POST",
          headers: {
            origin: bound.origin,
            cookie: "readonly=1",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            environmentId: "env-local",
            userId: 42,
            project: { id: 101, name: "安心买" },
          }),
        });
        assert.equal(forbidden.status, 403);

        // Full session can remember-project and read it back
        const saved = await fetch(`${bound.origin}/api/workbench/jarvis/remember-project`, {
          method: "POST",
          headers: {
            origin: bound.origin,
            cookie: "full=1",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            environmentId: "env-local",
            userId: 42,
            project: { id: 101, name: "安心买" },
          }),
        });
        assert.equal(saved.status, 200);

        const lastRes = await fetch(
          `${bound.origin}/api/workbench/jarvis/last-project?environmentId=env-local&userId=42`,
          { headers: { cookie: "readonly=1" } },
        );
        assert.equal(lastRes.status, 200);
        assert.deepEqual(await lastRes.json(), { project: { id: 101, name: "安心买" } });

        // Remote environment rejected
        const remote = await fetch(
          `${bound.origin}/api/workbench/jarvis/status?environmentId=env-remote`,
          {
            headers: { cookie: "full=1" },
          },
        );
        assert.equal(remote.status, 400);

        // /projects supports optional refresh=1 query parameter
        const projectsInitial = await fetch(
          `${bound.origin}/api/workbench/jarvis/projects?environmentId=env-local`,
          { headers: { cookie: "readonly=1" } },
        );
        assert.equal(projectsInitial.status, 200);
        const projectsRefresh = await fetch(
          `${bound.origin}/api/workbench/jarvis/projects?environmentId=env-local&refresh=1`,
          { headers: { cookie: "readonly=1" } },
        );
        assert.equal(projectsRefresh.status, 200);
        const projectsBody = (await projectsRefresh.json()) as {
          available: boolean;
          projects: Array<{ id: number; name: string }>;
        };
        assert.equal(projectsBody.available, true);
        assert.equal(projectsBody.projects.length, 2);
      } finally {
        jarvisMentions.dispose();
        jarvisService.dispose();
        await bound.close();
        await fakeT3.close();
      }
    } finally {
      await tmp.cleanup();
    }
  });
});

function createDeferred<T>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe("JarvisService caching, SWR, invalidation, and warmUpProjects", () => {
  it("caches auth & unfiltered projects, supports SWR and refresh bypass, and invalidates on auth/login/install changes", async () => {
    const tmp = await makeTempDir();
    try {
      let nowMs = 1_000_000;
      let onSwrCacheWrite: (() => void) | null = null;
      let authCalls = 0;
      let projectListCalls = 0;
      let currentProjects = [{ id: 101, name: "安心买" }];
      let authState: { user: { id: number; name: string } | null; errorCode: string | null } = {
        user: { id: 42, name: "测试同学" },
        errorCode: null,
      };
      let deferredProjectList: {
        readonly promise: Promise<{
          projects: Array<{ id: number; name: string }>;
          complete: boolean;
          errorCode: string | null;
        }>;
        readonly resolve: (value: {
          projects: Array<{ id: number; name: string }>;
          complete: boolean;
          errorCode: string | null;
        }) => void;
      } | null = null;
      let lastAbortedSignal: AbortSignal | undefined;

      const fakeCli = {
        environment: process.env,
        resolveExecutable: async () => "/bin/true",
        version: async () => ({ version: "0.26.0", platform: "linux-arm64", errorCode: null }),
        auth: async () => {
          authCalls += 1;
          return authState;
        },
        projectList: async (_query?: string, signal?: AbortSignal) => {
          projectListCalls += 1;
          lastAbortedSignal = signal;
          if (deferredProjectList) {
            return await deferredProjectList.promise;
          }
          return { projects: currentProjects, complete: true, errorCode: null };
        },
        bugDetail: async () => ({ data: null, errorCode: "not_logged_in" }),
      } as unknown as JarvisCli;

      let completeCalls = 0;
      let cancelCalls = 0;
      const fakeLogin = {
        start: async () => {
          throw new Error("unused");
        },
        complete: async () => {
          completeCalls += 1;
        },
        cancel: () => {
          cancelCalls += 1;
        },
        session: () => null,
      };

      const service = new JarvisService({
        dataDir: tmp.path,
        cli: fakeCli,
        login: fakeLogin as never,
        getSettings: async () => new WorkbenchSettingsStore(tmp.path).read(),
        modelService: { generateContent: async () => ({}) },
        now: () => {
          if (onSwrCacheWrite && projectListCalls === 2 && deferredProjectList === null) {
            const notify = onSwrCacheWrite;
            onSwrCacheWrite = null;
            notify();
          }
          return nowMs;
        },
      });

      try {
        // Warmup deduplicates concurrent calls and shares in-flight promise with listProjects
        deferredProjectList = createDeferred();
        service.warmUpProjects();
        service.warmUpProjects();
        const joinedPromise = service.listProjects();
        assert.equal(projectListCalls, 1);
        assert.equal(authCalls, 1);
        deferredProjectList.resolve({
          projects: currentProjects,
          complete: true,
          errorCode: null,
        });
        deferredProjectList = null;

        const first = await joinedPromise;
        assert.equal(first.available, true);
        assert.deepEqual(first.projects, [{ id: 101, name: "安心买" }]);

        // Within fresh TTL (5 min): served directly from memory without spawning CLI
        nowMs += 30_000;
        const fresh = await service.listProjects();
        assert.equal(projectListCalls, 1);
        assert.equal(authCalls, 1);
        assert.deepEqual(fresh.projects, [{ id: 101, name: "安心买" }]);

        // Within stale-while-revalidate window (5 min .. 60 min): returns cached immediately, refreshes in background
        nowMs += 6 * 60_000;
        currentProjects = [
          { id: 101, name: "安心买" },
          { id: 102, name: "结算中心" },
        ];
        deferredProjectList = createDeferred();
        const swrCacheWritten = createDeferred<void>();
        onSwrCacheWrite = () => swrCacheWritten.resolve();
        const stale = await service.listProjects();
        assert.deepEqual(stale.projects, [{ id: 101, name: "安心买" }]);
        assert.equal(projectListCalls, 2);
        const resolveBg = deferredProjectList.resolve;
        deferredProjectList = null;
        resolveBg({
          projects: currentProjects,
          complete: true,
          errorCode: null,
        });
        await swrCacheWritten.promise;
        await Promise.resolve();

        const afterSwr = await service.listProjects();
        assert.equal(projectListCalls, 2);
        assert.deepEqual(afterSwr.projects, [
          { id: 101, name: "安心买" },
          { id: 102, name: "结算中心" },
        ]);

        // Explicit refresh=true bypasses fresh cache and awaits new result
        currentProjects = [{ id: 103, name: "风控中心" }];
        const refreshed = await service.listProjects(undefined, { refresh: true });
        assert.equal(projectListCalls, 3);
        assert.equal(authCalls, 3);
        assert.deepEqual(refreshed.projects, [{ id: 103, name: "风控中心" }]);

        // completeLogin invalidates caches
        await service.completeLogin("http://127.0.0.1:43210/cb?code=1");
        assert.equal(completeCalls, 1);
        await service.listProjects();
        assert.equal(projectListCalls, 4);

        // cancelLogin invalidates caches
        service.cancelLogin();
        assert.equal(cancelCalls, 1);
        await service.listProjects();
        assert.equal(projectListCalls, 5);

        // Any CLI call reporting not_logged_in invalidates caches
        const detailErr = await service.bugDetail(101, 201);
        assert.equal(detailErr.available, false);
        assert.equal(detailErr.errorCode, "not_logged_in");
        authState = { user: null, errorCode: "not_logged_in" };
        const unauthList = await service.listProjects();
        assert.equal(unauthList.available, false);
        assert.equal(unauthList.errorCode, "not_logged_in");
        assert.equal(projectListCalls, 6);

        // dispose aborts lifetime signal for in-flight warmUpProjects
        authState = { user: { id: 42, name: "测试同学" }, errorCode: null };
        deferredProjectList = createDeferred();
        service.warmUpProjects();
        assert.equal(lastAbortedSignal?.aborted, false);
        service.dispose();
        assert.equal(lastAbortedSignal?.aborted, true);
        deferredProjectList.resolve({ projects: [], complete: true, errorCode: "cancelled" });
      } finally {
        service.dispose();
      }
    } finally {
      await tmp.cleanup();
    }
  });
});
