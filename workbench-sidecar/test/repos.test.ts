import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { LocalEnvironmentResolver, SessionAuthenticator } from "../src/auth.ts";
import type { SidecarConfig } from "../src/config.ts";
import { SidecarError } from "../src/errors.ts";
import {
  GitCloneProgressTracker,
  createInitialCloneProgress,
  parseGitProgressLine,
} from "../src/repos/cloneProgress.ts";
import {
  runCommand,
  type ExecCommandInput,
  type ExecCommandOutput,
  type ExecCommandRunner,
} from "../src/repos/exec.ts";
import { rankRepositories, scoreRepositoryMatch } from "../src/repos/fuzzy.ts";
import { GitHubRepositoryFetcher } from "../src/repos/github.ts";
import {
  GitLabRepositoryProvider,
  buildCurlConfigStdin,
  buildMacSshWrapperScript,
  mapGitLabRepository,
  parseGitLabWelcomeUser,
  parseMintedPersonalAccessToken,
  resolveCloneDestination,
  resolveSshControlSocketPath,
  validateGitLabSshUrl,
} from "../src/repos/gitlab.ts";
import { RepositoryService } from "../src/repos/service.ts";
import type { RepositoryEntry } from "../src/repos/types.ts";
import { createServer } from "../src/server.ts";
import { Logger } from "../src/shared/logger.ts";
import { SecretStore } from "../src/shared/secrets.ts";
import { WorkbenchSettingsStore } from "../src/shared/settingsStore.ts";
import type { Installer } from "../src/skills/installer.ts";
import type { SkillsShService } from "../src/skills/skills-sh.ts";

async function makeTempDir(): Promise<{ path: string; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wb-repos-test-"));
  return {
    path: dir,
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}

function listen(server: http.Server): Promise<{ origin: string; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("Unexpected address"));
        return;
      }
      resolve({
        origin: `http://127.0.0.1:${address.port}`,
        close: () =>
          new Promise<void>((res, rej) => server.close((err) => (err ? rej(err) : res()))),
      });
    });
  });
}

function makeRepo(
  overrides: Partial<RepositoryEntry> & { id: string; fullName: string; name: string },
): RepositoryEntry {
  const source = overrides.source ?? "github";
  const host = overrides.host ?? (source === "github" ? "github.com" : "gitlab.example.internal");
  return {
    source,
    host,
    owner: overrides.fullName.split("/").slice(0, -1).join("/"),
    description: "",
    visibility: "private",
    archived: false,
    defaultBranch: "main",
    webUrl: `https://${host}/${overrides.fullName}`,
    cloneUrl:
      source === "github"
        ? `https://${host}/${overrides.fullName}.git`
        : `git@${host}:${overrides.fullName}.git`,
    sshUrl: `git@${host}:${overrides.fullName}.git`,
    httpUrl: `https://${host}/${overrides.fullName}.git`,
    updatedAt: "2026-11-30T10:00:00Z",
    cloneTransport: source === "github" ? "native" : "mac-ssh",
    ...overrides,
  };
}

function okExec(stdout: string, stderr = ""): ExecCommandOutput {
  return { exitCode: 0, signal: null, stdout, stderr, timedOut: false };
}

describe("repos fuzzy search", () => {
  const sample: RepositoryEntry[] = [
    makeRepo({
      id: "gitlab:1",
      source: "gitlab",
      fullName: "SaaS/service.pay",
      name: "service.pay",
      description: "支付核心服务",
      updatedAt: "2026-11-29T10:00:00Z",
    }),
    makeRepo({
      id: "gitlab:2",
      source: "gitlab",
      fullName: "airent-web/saas-bff",
      name: "saas-bff",
      description: "租机前端网关 BFF",
      updatedAt: "2026-12-01T08:00:00Z",
    }),
    makeRepo({
      id: "github:t3code",
      source: "github",
      fullName: "WorkerXu/t3code",
      name: "t3code",
      description: "T3 Code GUI",
      updatedAt: "2026-11-30T12:00:00Z",
    }),
    makeRepo({
      id: "gitlab:3",
      source: "gitlab",
      fullName: "SaaS/service.wallet.java",
      name: "service.wallet.java",
      description: "钱包服务",
      archived: true,
      updatedAt: "2026-12-01T09:00:00Z",
    }),
  ];

  it("sorts empty query by active first then updatedAt desc", () => {
    const ranked = rankRepositories(sample, "");
    assert.deepEqual(
      ranked.items.map((item) => item.name),
      ["saas-bff", "t3code", "service.pay", "service.wallet.java"],
    );
  });

  it("matches segment prefixes, acronyms, descriptions, and multi-token queries", () => {
    assert.equal(rankRepositories(sample, "pay").items[0]?.name, "service.pay");
    assert.equal(rankRepositories(sample, "sb").items[0]?.name, "saas-bff");
    assert.equal(rankRepositories(sample, "svcpay").items[0]?.name, "service.pay");
    assert.equal(rankRepositories(sample, "saas java").items[0]?.name, "service.wallet.java");
    assert.equal(rankRepositories(sample, "网关").items[0]?.name, "saas-bff");
    assert.equal(scoreRepositoryMatch(sample[0]!, "nonexistent-xyz"), null);
  });

  it("matches Chinese displayName on GitLab repos on par with name", () => {
    const androidRepo = makeRepo({
      id: "gitlab:android-1",
      source: "gitlab",
      fullName: "mobile/android-client",
      name: "android-client",
      displayName: "安卓主工程",
      description: "移动端 App",
      updatedAt: "2026-12-01T10:00:00Z",
    });
    const ranked = rankRepositories([...sample, androidRepo], "安卓");
    assert.equal(ranked.items.length, 1);
    assert.equal(ranked.items[0]?.id, "gitlab:android-1");

    const multiToken = rankRepositories([...sample, androidRepo], "mobile 安卓");
    assert.equal(multiToken.items.length, 1);
    assert.equal(multiToken.items[0]?.id, "gitlab:android-1");
  });
});

describe("gitlab safety & parsing helpers", () => {
  it("builds safe curl -K stdin and rejects control characters", () => {
    const stdin = buildCurlConfigStdin(
      "https://gitlab.example.internal/api/v4/user",
      "tok_test_12345678",
    );
    assert.equal(
      stdin,
      'url = "https://gitlab.example.internal/api/v4/user"\nheader = "PRIVATE-TOKEN: tok_test_12345678"\n',
    );
    assert.throws(() => buildCurlConfigStdin("https://gitlab.example.internal/\ninjected", null));
    assert.throws(() => buildCurlConfigStdin("https://gitlab.example.internal/api", "bad\ntok"));
  });

  it("validates GitLab SSH URLs strictly against expected host and safe paths", () => {
    assert.equal(
      validateGitLabSshUrl(
        "git@gitlab.xianghuanji.com:SaaS/service.pay.git",
        "gitlab.xianghuanji.com",
      ),
      "git@gitlab.xianghuanji.com:SaaS/service.pay.git",
    );
    assert.equal(
      validateGitLabSshUrl(
        "ssh://git@gitlab.xianghuanji.com/group/sub/repo.git",
        "gitlab.xianghuanji.com",
      ),
      "ssh://git@gitlab.xianghuanji.com/group/sub/repo.git",
    );
    assert.throws(() =>
      validateGitLabSshUrl("git@evil.example:SaaS/service.pay.git", "gitlab.xianghuanji.com"),
    );
    assert.throws(() =>
      validateGitLabSshUrl(
        "git@gitlab.xianghuanji.com:../escape/repo.git",
        "gitlab.xianghuanji.com",
      ),
    );
    assert.throws(() => validateGitLabSshUrl("-oProxyCommand=bad", "gitlab.xianghuanji.com"));
  });

  it("resolves destination paths safely and rejects home/root directly", () => {
    assert.equal(
      resolveCloneDestination("~/projects/pay", "/home/tester"),
      "/home/tester/projects/pay",
    );
    assert.throws(() => resolveCloneDestination("/", "/home/tester"));
    assert.throws(() => resolveCloneDestination("~", "/home/tester"));
    assert.throws(() => resolveCloneDestination("/home/tester", "/home/tester"));
    assert.throws(() => resolveCloneDestination("relative/path", "/home/tester"));
  });

  it("parses GitLab SSH welcome and minted personal access tokens", () => {
    assert.equal(parseGitLabWelcomeUser("Welcome to GitLab, @tao.xu!\n"), "tao.xu");
    assert.equal(parseGitLabWelcomeUser("Permission denied"), null);
    assert.equal(
      parseMintedPersonalAccessToken("Token:   glpat-syntheticTestToken123\nScopes:  read_api\n"),
      "glpat-syntheticTestToken123",
    );
    assert.equal(parseMintedPersonalAccessToken("error: denied"), null);
  });

  it("builds POSIX single-quoting SSH wrapper script and executes cleanly under /bin/sh", async () => {
    const script = buildMacSshWrapperScript();
    assert.ok(script.startsWith("#!/bin/sh\n"));
    assert.ok(script.includes('exec ssh -o BatchMode=yes -T -- "$MAC_HOST"'));
    assert.ok(script.includes("*[!A-Za-z0-9._-]*"));

    const tmp = await makeTempDir();
    try {
      const binDir = path.join(tmp.path, "bin");
      await mkdir(binDir, { recursive: true });
      const wrapperPath = path.join(binDir, "mac-gitlab-ssh.sh");
      await writeFile(wrapperPath, script, { mode: 0o700 });
      const fakeSshPath = path.join(binDir, "ssh");
      await writeFile(fakeSshPath, '#!/bin/sh\nfor a in "$@"; do printf "%s\\n" "$a"; done\n', {
        mode: 0o700,
      });

      const { runCommand } = await import("../src/repos/exec.ts");
      const okOut = await runCommand({
        command: "/bin/sh",
        args: [
          wrapperPath,
          "mac",
          "-o",
          "SendEnv=GIT_PROTOCOL",
          "git@gitlab.xianghuanji.com",
          "git-upload-pack 'SaaS/service.stock.java.git'",
        ],
        env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}` },
      });
      assert.equal(okOut.exitCode, 0, okOut.stderr);
      const lines = okOut.stdout.trim().split("\n");
      assert.equal(lines[4], "mac");
      assert.ok(
        lines[5]?.includes("git-upload-pack '\\''SaaS/service.stock.java.git'\\''"),
        lines[5],
      );

      for (const badHost of ["", "-oProxyCommand=id", "mac;id", "mac host"]) {
        const badOut = await runCommand({
          command: "/bin/sh",
          args: [wrapperPath, badHost, "git@gitlab.xianghuanji.com"],
          env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}` },
        });
        assert.equal(badOut.exitCode, 2, `expected exit 2 for ${JSON.stringify(badHost)}`);
        assert.match(badOut.stderr, /Invalid Mac SSH host alias/u);
      }
    } finally {
      await tmp.cleanup();
    }
  });
});

describe("RepositoryService & HTTP routes", () => {
  it("merges GitHub + GitLab repos, isolates partial failures, and caches remote searches", async () => {
    const tmp = await makeTempDir();
    try {
      const logger = new Logger(tmp.path);
      const secrets = new SecretStore(tmp.path);
      const settingsStore = new WorkbenchSettingsStore(tmp.path);
      const calls: ExecCommandInput[] = [];

      const runner: ExecCommandRunner = async (input) => {
        calls.push(input);
        if (input.command === "gh") {
          if (input.args[1] === "user") return okExec("WorkerXu\n");
          return okExec(
            JSON.stringify([
              {
                full_name: "WorkerXu/t3code",
                name: "t3code",
                owner: { login: "WorkerXu" },
                description: "Custom T3 Code",
                visibility: "private",
                archived: false,
                default_branch: "main",
                html_url: "https://github.com/WorkerXu/t3code",
                clone_url: "https://github.com/WorkerXu/t3code.git",
                ssh_url: "git@github.com:WorkerXu/t3code.git",
                pushed_at: "2026-12-01T08:00:00Z",
              },
            ]),
          );
        }

        if (input.command === "ssh") {
          const stdin = input.stdin ?? "";
          if (stdin.includes("/api/v4/user")) {
            return okExec(`${JSON.stringify({ username: "tao.xu" })}\n200\n`);
          }
          if (stdin.includes("search=wallet")) {
            return okExec(
              `${JSON.stringify([
                {
                  id: 99,
                  path_with_namespace: "SaaS/service.wallet.java",
                  path: "service.wallet.java",
                  namespace: { full_path: "SaaS" },
                  description: "钱包核心服务",
                  visibility: "internal",
                  archived: false,
                  default_branch: "master",
                  web_url: "https://gitlab.xianghuanji.com/SaaS/service.wallet.java",
                  ssh_url_to_repo: "git@gitlab.xianghuanji.com:SaaS/service.wallet.java.git",
                  http_url_to_repo: "https://gitlab.xianghuanji.com/SaaS/service.wallet.java.git",
                  last_activity_at: "2026-12-01T07:00:00Z",
                },
              ])}\n200\n`,
            );
          }
          if (stdin.includes("membership=true")) {
            return okExec(
              `${JSON.stringify([
                {
                  id: 10,
                  path_with_namespace: "airent-web/saas-bff",
                  path: "saas-bff",
                  namespace: { full_path: "airent-web" },
                  description: "BFF 网关",
                  visibility: "private",
                  archived: false,
                  default_branch: "master",
                  web_url: "https://gitlab.xianghuanji.com/airent-web/saas-bff",
                  ssh_url_to_repo: "git@gitlab.xianghuanji.com:airent-web/saas-bff.git",
                  http_url_to_repo: "https://gitlab.xianghuanji.com/airent-web/saas-bff.git",
                  last_activity_at: "2026-12-01T09:00:00Z",
                },
              ])}\n200\n`,
            );
          }
          return okExec("[]\n200\n");
        }

        throw new Error(`Unexpected command: ${input.command}`);
      };

      const github = new GitHubRepositoryFetcher({ runner });
      const gitlab = new GitLabRepositoryProvider({
        dataDir: tmp.path,
        homeDir: tmp.path,
        secrets,
        logger,
        getSettings: async () => {
          const s = await settingsStore.read();
          return { baseUrl: s.gitlabBaseUrl, sshHost: s.gitlabSshHost };
        },
        runner,
      });
      const service = new RepositoryService({ github, gitlab, settingsStore, logger });

      // Before GitLab token is configured: GitHub still works cleanly, GitLab reports needsToken.
      const beforeToken = await service.search({});
      assert.equal(beforeToken.items.length, 1);
      assert.equal(beforeToken.items[0]?.fullName, "WorkerXu/t3code");
      assert.equal(beforeToken.sources.github.status, "ready");
      assert.equal(beforeToken.sources.gitlab.status, "unconfigured");
      assert.equal(beforeToken.sources.gitlab.needsToken, true);

      // Save synthetic token (verified via mocked /api/v4/user over curl -K stdin).
      const saved = await service.saveGitLabToken("glpat-synthetic-test-token-001");
      assert.equal(saved.token.configured, true);
      assert.equal(saved.username, "tao.xu");
      // Verify token never appeared in ssh argv.
      for (const call of calls) {
        assert.ok(!call.args.join(" ").includes("glpat-synthetic-test-token-001"));
      }

      // Default search does NOT block on remote GitLab SSH search when catalog is cached.
      const localOnlyWallet = await service.search({ query: "wallet" });
      assert.equal(localOnlyWallet.items.length, 0);
      assert.equal(
        calls.some(
          (call) => call.command === "ssh" && (call.stdin ?? "").includes("search=wallet"),
        ),
        false,
      );

      // Explicit includeRemote=true runs GitLab remote search and merges results!
      const walletSearch = await service.search({ query: "wallet", includeRemote: true });
      assert.equal(walletSearch.items.length, 1);
      assert.equal(walletSearch.items[0]?.fullName, "SaaS/service.wallet.java");
      assert.equal(walletSearch.items[0]?.cloneTransport, "mac-ssh");
      assert.equal(walletSearch.sources.gitlab.status, "ready");
      assert.equal(walletSearch.sources.gitlab.account, "tao.xu");
      assert.equal(
        calls.some(
          (call) => call.command === "ssh" && (call.stdin ?? "").includes("search=wallet"),
        ),
        true,
      );

      // Verify SSH API calls use ControlMaster multiplexing with short ControlPath (< 90 bytes).
      const sshApiCall = calls.find(
        (call) => call.command === "ssh" && (call.stdin ?? "").includes("/api/v4/"),
      );
      assert.ok(sshApiCall);
      assert.ok(sshApiCall.args.includes("ControlMaster=auto"));
      assert.ok(sshApiCall.args.includes("ControlPersist=300"));
      const controlPathArg = sshApiCall.args.find((arg) => arg.startsWith("ControlPath="));
      assert.ok(controlPathArg);
      const socketPath = controlPathArg.slice("ControlPath=".length);
      assert.ok(socketPath.length < 90, `ControlPath too long: ${socketPath}`);
      assert.equal(socketPath, resolveSshControlSocketPath("mac").socketPath);

      await logger.close();
    } finally {
      await tmp.cleanup();
    }
  });

  it("handles clone via core.sshCommand, rejects existing non-empty dir, and cleans up failed clone", async () => {
    const tmp = await makeTempDir();
    try {
      const logger = new Logger(tmp.path);
      const secrets = new SecretStore(tmp.path);
      const settingsStore = new WorkbenchSettingsStore(tmp.path);
      const gitCalls: ExecCommandInput[] = [];
      let failNextClone = false;

      const runner: ExecCommandRunner = async (input) => {
        gitCalls.push(input);
        if (input.command === "git" && input.args[0] === "clone") {
          const dest = input.args.at(-1)!;
          await mkdir(dest, { recursive: true });
          if (failNextClone) {
            return {
              exitCode: 128,
              signal: null,
              stdout: "",
              stderr: "fatal: mock ssh dropped",
              timedOut: false,
            };
          }
          await mkdir(path.join(dest, ".git"), { recursive: true });
          return okExec("");
        }
        return okExec("");
      };

      const gitlab = new GitLabRepositoryProvider({
        dataDir: tmp.path,
        homeDir: tmp.path,
        secrets,
        logger,
        getSettings: async () => {
          const s = await settingsStore.read();
          return { baseUrl: s.gitlabBaseUrl, sshHost: s.gitlabSshHost };
        },
        runner,
      });

      const destOk = path.join(tmp.path, "projects", "saas-bff");
      const cloned = await gitlab.cloneRepository({
        sshUrl: "git@gitlab.xianghuanji.com:airent-web/saas-bff.git",
        destinationPath: destOk,
      });
      assert.equal(cloned.path, destOk);
      assert.equal(cloned.sshHost, "mac");
      const cloneArgs = gitCalls[0]!.args;
      assert.equal(cloneArgs[0], "clone");
      assert.equal(cloneArgs[1], "--progress");
      assert.equal(cloneArgs[2], "-c");
      assert.ok(cloneArgs[3]?.startsWith("core.sshCommand='"));
      assert.ok(cloneArgs[3]?.endsWith("mac-gitlab-ssh.sh' mac"));
      assert.equal(gitCalls[0]!.env?.LANGUAGE, "C");
      assert.equal(gitCalls[0]!.env?.LC_ALL, "C");

      const wrapperScript = await readFile(path.join(tmp.path, "bin", "mac-gitlab-ssh.sh"), "utf8");
      assert.ok(wrapperScript.includes('exec ssh -o BatchMode=yes -T -- "$MAC_HOST"'));

      // Non-empty existing directory must be rejected.
      await writeFile(path.join(destOk, "README.md"), "existing");
      await assert.rejects(
        () =>
          gitlab.cloneRepository({
            sshUrl: "git@gitlab.xianghuanji.com:airent-web/saas-bff.git",
            destinationPath: destOk,
          }),
        /目标目录已存在且非空/u,
      );

      // Failed clone cleans up newly created partial directory.
      failNextClone = true;
      const destFail = path.join(tmp.path, "projects", "broken-repo");
      await assert.rejects(
        () =>
          gitlab.cloneRepository({
            sshUrl: "git@gitlab.xianghuanji.com:airent-web/saas-bff.git",
            destinationPath: destFail,
          }),
        /mock ssh dropped/u,
      );
      await assert.rejects(() => stat(destFail));

      await logger.close();
    } finally {
      await tmp.cleanup();
    }
  });

  it("enforces auth, local env, ssh-mint, test, and clone HTTP routes", async () => {
    const tmp = await makeTempDir();
    const t3Server = http.createServer((req, res) => {
      if (req.url === "/.well-known/t3/environment") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ environmentId: "env-local" }));
        return;
      }
      if (req.url === "/api/auth/session") {
        const cookie = req.headers.cookie ?? "";
        res.writeHead(200, { "content-type": "application/json" });
        if (cookie.includes("op=1")) {
          res.end(
            JSON.stringify({
              authenticated: true,
              permissions: ["orchestration:read", "orchestration:operate"],
            }),
          );
          return;
        }
        if (cookie.includes("ro=1")) {
          res.end(JSON.stringify({ authenticated: true, permissions: ["orchestration:read"] }));
          return;
        }
        res.end(JSON.stringify({ authenticated: false }));
        return;
      }
      res.writeHead(404).end();
    });
    const t3 = await listen(t3Server);

    try {
      const logger = new Logger(tmp.path);
      const secrets = new SecretStore(tmp.path);
      const settingsStore = new WorkbenchSettingsStore(tmp.path);

      const runner: ExecCommandRunner = async (input) => {
        if (input.command === "gh") {
          return okExec(input.args[1] === "user" ? "WorkerXu\n" : "[]");
        }
        if (input.command === "ssh") {
          const remoteCmd = input.args.at(-1) ?? "";
          if (remoteCmd.includes("personal_access_token")) {
            return okExec("Token:   glpat-mintedSyntheticToken999\nScopes:  read_api\n");
          }
          if (remoteCmd.includes("git@gitlab.xianghuanji.com") && !remoteCmd.includes("curl")) {
            return okExec("Welcome to GitLab, @tao.xu!\n");
          }
          if ((input.stdin ?? "").includes("/api/v4/user")) {
            return okExec(`${JSON.stringify({ username: "tao.xu" })}\n200\n`);
          }
          return okExec("[]\n200\n");
        }
        return okExec("");
      };

      const github = new GitHubRepositoryFetcher({ runner });
      const gitlab = new GitLabRepositoryProvider({
        dataDir: tmp.path,
        homeDir: tmp.path,
        secrets,
        logger,
        getSettings: async () => {
          const s = await settingsStore.read();
          return { baseUrl: s.gitlabBaseUrl, sshHost: s.gitlabSshHost };
        },
        runner,
      });
      const repos = new RepositoryService({ github, gitlab, settingsStore, logger });

      const config: SidecarConfig = {
        host: "127.0.0.1",
        port: 0,
        t3ServerOrigin: t3.origin,
        t3StateDir: tmp.path,
        t3DatabasePath: path.join(tmp.path, "statev2.sqlite"),
        workbenchDataDir: tmp.path,
        homeDir: tmp.path,
        magpieBaseUrl: "http://127.0.0.1:3430",
        magpieWebKey: null,
        magpieConfigDir: tmp.path,
        magpieLibraryDir: tmp.path,
        allowedOrigins: [],
        trustedProxyProto: false,
        githubToken: null,
        geminiTestOrigin: null,
        fetchTimeoutMs: 5_000,
      };

      const server = createServer({
        config,
        skills: {} as SkillsShService,
        installer: {} as Installer,
        auth: new SessionAuthenticator({ origin: t3.origin, timeoutMs: 5_000 }),
        localEnvironment: new LocalEnvironmentResolver({ origin: t3.origin, timeoutMs: 5_000 }),
        threadLaunchRelations: {
          listForThread: async ({ threadId }) => ({ threadId, relations: [], truncated: false }),
        },
        settingsStore,
        repos,
      });
      const sidecar = await listen(server);
      try {
        const headers = (cookie: string, json = false): Record<string, string> => ({
          origin: t3.origin,
          cookie,
          ...(json ? { "content-type": "application/json" } : {}),
        });

        // Unauthenticated search -> 401
        const unauth = await fetch(
          `${sidecar.origin}/api/workbench/repos/search?environmentId=env-local`,
          {
            headers: { origin: t3.origin },
          },
        );
        assert.equal(unauth.status, 401);

        // Remote environmentId -> 400 not_local_environment
        const remote = await fetch(
          `${sidecar.origin}/api/workbench/repos/search?environmentId=env-remote`,
          {
            headers: headers("ro=1"),
          },
        );
        assert.equal(remote.status, 400);

        // Read-only session can search, cannot ssh-mint
        const searchOk = await fetch(
          `${sidecar.origin}/api/workbench/repos/search?environmentId=env-local`,
          { headers: headers("ro=1") },
        );
        assert.equal(searchOk.status, 200);

        const mintDenied = await fetch(
          `${sidecar.origin}/api/workbench/repos/gitlab/token/ssh-mint`,
          {
            method: "POST",
            headers: headers("ro=1", true),
            body: JSON.stringify({ environmentId: "env-local" }),
          },
        );
        assert.equal(mintDenied.status, 403);

        // Operate session can mint via SSH; response never includes raw token
        const mintOk = await fetch(`${sidecar.origin}/api/workbench/repos/gitlab/token/ssh-mint`, {
          method: "POST",
          headers: headers("op=1", true),
          body: JSON.stringify({ environmentId: "env-local" }),
        });
        assert.equal(mintOk.status, 200);
        const mintBody = await mintOk.text();
        assert.ok(!mintBody.includes("glpat-mintedSyntheticToken999"));
        const mintJson = JSON.parse(mintBody) as {
          token: { configured: boolean };
          username: string;
        };
        assert.equal(mintJson.token.configured, true);
        assert.equal(mintJson.username, "tao.xu");

        // Test connection succeeds for both SSH and API
        const testRes = await fetch(`${sidecar.origin}/api/workbench/repos/gitlab/test`, {
          method: "POST",
          headers: headers("op=1", true),
          body: JSON.stringify({ environmentId: "env-local" }),
        });
        assert.equal(testRes.status, 200);
        const testJson = (await testRes.json()) as { ok: boolean; sshOk: boolean; apiOk: boolean };
        assert.equal(testJson.ok, true);
        assert.equal(testJson.sshOk, true);
        assert.equal(testJson.apiOk, true);
      } finally {
        await sidecar.close();
      }
      await logger.close();
    } finally {
      await t3.close();
      await tmp.cleanup();
    }
  });

  it("parses git --progress stderr chunks across stages monotonically", () => {
    const tracker = new GitCloneProgressTracker(0);
    assert.deepEqual(tracker.snapshot(100), {
      ...createInitialCloneProgress(100),
      stage: "connecting",
      stageLabel: "连接仓库",
      overallPercent: 0,
    });

    const p1 = tracker.feed(
      "Cloning into '/tmp/repo'...\nremote: Enumerating objects: 420, done.\n",
      500,
    );
    assert.equal(p1.stage, "counting");
    assert.equal(p1.stageLabel, "统计对象");
    assert.equal(p1.overallPercent, 10);

    const p2 = tracker.feed("remote: Compressing objects:  50% (100/200)\r", 1_000);
    assert.equal(p2.stage, "compressing");
    assert.equal(p2.stageLabel, "压缩对象");
    assert.equal(p2.stagePercent, 50);
    assert.equal(p2.overallPercent, 15);

    // Split chunk + carriage return overwrites during Receiving objects
    tracker.feed("Receiving objects:  40% (400/1000), 80.5", 2_000);
    const p3 = tracker.feed(
      "0 MiB | 1.60 MiB/s\rReceiving objects:  75% (750/1000), 153.20 MiB | 1.85 MiB/s\r",
      3_000,
    );
    assert.equal(p3.stage, "receiving");
    assert.equal(p3.stageLabel, "下载对象");
    assert.equal(p3.stagePercent, 75);
    assert.equal(p3.overallPercent, 69);
    assert.equal(p3.transferred, "153.20 MiB");
    assert.equal(p3.speed, "1.85 MiB/s");

    // Out-of-order earlier stage line must never regress stage or overallPercent
    const pRegress = tracker.feed("remote: Counting objects: 10% (1/10)\r", 3_100);
    assert.equal(pRegress.stage, "receiving");
    assert.equal(pRegress.overallPercent, 69);
    assert.equal(pRegress.stagePercent, 75);

    const p4 = tracker.feed("Resolving deltas:  50% (50/100)\r", 4_000);
    assert.equal(p4.stage, "resolving");
    assert.equal(p4.stageLabel, "解析增量");
    assert.equal(p4.stagePercent, 50);
    assert.equal(p4.overallPercent, 90);
    assert.equal(p4.transferred, "153.20 MiB");
    assert.equal(p4.speed, null);

    const p5 = tracker.feed("Updating files:  75% (30/40)\r", 4_500);
    assert.equal(p5.stage, "updating");
    assert.equal(p5.stageLabel, "检出文件");
    assert.equal(p5.stagePercent, 75);
    assert.equal(p5.overallPercent, 98);

    const done = tracker.markDone(5_000);
    assert.equal(done.stage, "done");
    assert.equal(done.stageLabel, "克隆完成");
    assert.equal(done.overallPercent, 100);
    assert.equal(done.stagePercent, 100);
    assert.equal(done.transferred, "153.20 MiB");
    assert.equal(done.speed, null);

    assert.equal(parseGitProgressLine("fatal: remote error"), null);
  });

  it("streams stderr chunks and terminates process group cleanly on AbortSignal", async () => {
    const controller = new AbortController();
    const chunks: string[] = [];
    const output = await runCommand({
      command: "/bin/sh",
      args: ["-c", 'printf "step-1\\r" >&2; sleep 5; printf "never" >&2'],
      timeoutMs: 10_000,
      signal: controller.signal,
      onStderrChunk: (chunk) => {
        chunks.push(chunk);
        if (chunks.join("").includes("step-1")) {
          controller.abort();
        }
      },
    });
    assert.equal(output.cancelled, true);
    assert.equal(output.timedOut, false);
    assert.ok(chunks.join("").includes("step-1"));
  });

  it("manages async clone jobs with progress polling, concurrency lock, preflight checks, and cancellation cleanup", async () => {
    const tmp = await makeTempDir();
    try {
      const logger = new Logger(tmp.path);
      const secrets = new SecretStore(tmp.path);
      const settingsStore = new WorkbenchSettingsStore(tmp.path);
      let nowMs = 10_000;

      interface DeferredClone {
        readonly dest: string;
        readonly input: ExecCommandInput;
        readonly resolve: (out: ExecCommandOutput) => void;
      }
      const pendingClones: DeferredClone[] = [];
      let cloneWaiters: Array<() => void> = [];
      const waitForCloneCount = async (count: number) => {
        while (pendingClones.length < count) {
          await new Promise<void>((resolve) => {
            cloneWaiters.push(resolve);
          });
        }
      };

      const runner: ExecCommandRunner = (input) => {
        if (input.command === "git" && input.args[0] === "clone") {
          const dest = input.args.at(-1)!;
          return new Promise<ExecCommandOutput>((resolve) => {
            void mkdir(dest, { recursive: true }).then(() => {
              if (input.signal?.aborted) {
                resolve({
                  exitCode: null,
                  signal: "SIGTERM",
                  stdout: "",
                  stderr: "",
                  timedOut: false,
                  cancelled: true,
                });
                return;
              }
              input.signal?.addEventListener(
                "abort",
                () => {
                  resolve({
                    exitCode: null,
                    signal: "SIGTERM",
                    stdout: "",
                    stderr: "",
                    timedOut: false,
                    cancelled: true,
                  });
                },
                { once: true },
              );
              pendingClones.push({ dest, input, resolve });
              const waiters = cloneWaiters;
              cloneWaiters = [];
              for (const wake of waiters) wake();
            });
          });
        }
        return Promise.resolve(okExec(""));
      };

      const github = new GitHubRepositoryFetcher({ runner });
      const gitlab = new GitLabRepositoryProvider({
        dataDir: tmp.path,
        homeDir: tmp.path,
        secrets,
        logger,
        getSettings: async () => {
          const s = await settingsStore.read();
          return { baseUrl: s.gitlabBaseUrl, sshHost: s.gitlabSshHost };
        },
        runner,
      });
      const service = new RepositoryService({
        github,
        gitlab,
        settingsStore,
        logger,
        now: () => nowMs,
      });

      // Preflight validation failures reject synchronously without starting a job.
      await assert.rejects(
        () =>
          service.startCloneJob({
            source: "github",
            sshUrl: "git@gitlab.xianghuanji.com:SaaS/pay.git",
            destinationPath: path.join(tmp.path, "projects", "pay"),
          }),
        (err: unknown) => err instanceof SidecarError && err.status === 400,
      );
      await assert.rejects(
        () =>
          service.startCloneJob({
            source: "gitlab",
            sshUrl: "git@evil.example:SaaS/pay.git",
            destinationPath: path.join(tmp.path, "projects", "pay"),
          }),
        (err: unknown) => err instanceof SidecarError && err.status === 400,
      );

      const nonEmptyDir = path.join(tmp.path, "projects", "existing-non-empty");
      await mkdir(nonEmptyDir, { recursive: true });
      await writeFile(path.join(nonEmptyDir, "README.md"), "hello");
      await assert.rejects(
        () =>
          service.startCloneJob({
            source: "gitlab",
            sshUrl: "git@gitlab.xianghuanji.com:SaaS/pay.git",
            destinationPath: nonEmptyDir,
          }),
        (err: unknown) =>
          err instanceof SidecarError && err.status === 409 && err.code === "destination_exists",
      );

      // Unknown jobId -> 404.
      assert.throws(
        () => service.getCloneJob("missing-job"),
        (err: unknown) => err instanceof SidecarError && err.status === 404,
      );

      // Start job 1 and poll live progress until done.
      const dest1 = path.join(tmp.path, "projects", "service.stock.java");
      const started = await service.startCloneJob({
        source: "gitlab",
        sshUrl: "git@gitlab.xianghuanji.com:SaaS/service.stock.java.git",
        destinationPath: dest1,
      });
      assert.equal(started.state, "running");
      assert.equal(started.destinationPath, dest1);
      assert.equal(started.progress.stage, "connecting");
      assert.equal(started.progress.overallPercent, 0);

      // Concurrent clone to the same destination must fail with 409 clone_in_progress.
      await assert.rejects(
        () =>
          service.startCloneJob({
            source: "gitlab",
            sshUrl: "git@gitlab.xianghuanji.com:SaaS/service.stock.java.git",
            destinationPath: dest1,
          }),
        (err: unknown) =>
          err instanceof SidecarError && err.status === 409 && err.code === "clone_in_progress",
      );

      // Wait until background runner registers the clone invocation.
      await waitForCloneCount(1);
      assert.equal(pendingClones.length, 1);

      nowMs += 2_500;
      pendingClones[0]!.input.onStderrChunk?.(
        "remote: Counting objects: 100% (100/100), done.\nReceiving objects:  60% (60/100), 120.50 MiB | 2.10 MiB/s\r",
      );
      const mid = service.getCloneJob(started.jobId);
      assert.equal(mid.state, "running");
      assert.equal(mid.progress.stage, "receiving");
      assert.equal(mid.progress.stageLabel, "下载对象");
      assert.equal(mid.progress.overallPercent, 59);
      assert.equal(mid.progress.transferred, "120.50 MiB");
      assert.equal(mid.progress.speed, "2.10 MiB/s");
      assert.equal(mid.progress.elapsedMs, 2_500);

      nowMs += 1_500;
      pendingClones[0]!.resolve(okExec(""));
      // Flush runner -> executePreparedClone -> RepositoryService.then microtasks.
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      const done = service.getCloneJob(started.jobId);
      assert.equal(done.state, "done");
      assert.equal(done.progress.stage, "done");
      assert.equal(done.progress.overallPercent, 100);
      assert.equal(done.result?.path, dest1);

      // Start job 2 and cancel it; partial directory must be removed.
      const dest2 = path.join(tmp.path, "projects", "cancelled-repo");
      const started2 = await service.startCloneJob({
        source: "gitlab",
        sshUrl: "git@gitlab.xianghuanji.com:SaaS/cancelled-repo.git",
        destinationPath: dest2,
      });
      await waitForCloneCount(2);
      await writeFile(path.join(dest2, "partial.tmp"), "partial");
      const cancelled = await service.cancelCloneJob(started2.jobId);
      assert.equal(cancelled.state, "cancelled");
      await assert.rejects(() => stat(dest2));

      service.dispose();
      await logger.close();
    } finally {
      await tmp.cleanup();
    }
  });

  it("exposes /clone/start, /clone/status, and /clone/cancel HTTP routes with scope enforcement", async () => {
    const tmp = await makeTempDir();
    const t3Server = http.createServer((req, res) => {
      if (req.url === "/.well-known/t3/environment") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ environmentId: "env-local" }));
        return;
      }
      if (req.url === "/api/auth/session") {
        const cookie = req.headers.cookie ?? "";
        res.writeHead(200, { "content-type": "application/json" });
        if (cookie.includes("op=1")) {
          res.end(
            JSON.stringify({
              authenticated: true,
              permissions: ["orchestration:read", "orchestration:operate"],
            }),
          );
          return;
        }
        if (cookie.includes("ro=1")) {
          res.end(JSON.stringify({ authenticated: true, permissions: ["orchestration:read"] }));
          return;
        }
        res.end(JSON.stringify({ authenticated: false }));
        return;
      }
      res.writeHead(404).end();
    });
    const t3 = await listen(t3Server);

    try {
      const logger = new Logger(tmp.path);
      const secrets = new SecretStore(tmp.path);
      const settingsStore = new WorkbenchSettingsStore(tmp.path);
      let markCloneStarted!: () => void;
      const cloneStarted = new Promise<void>((resolve) => {
        markCloneStarted = resolve;
      });

      const runner: ExecCommandRunner = (input) => {
        if (input.command === "git" && input.args[0] === "clone") {
          const dest = input.args.at(-1)!;
          return new Promise<ExecCommandOutput>((resolve) => {
            void mkdir(dest, { recursive: true }).then(() => {
              input.onStderrChunk?.("Receiving objects:  50% (50/100), 64.00 MiB | 1.50 MiB/s\r");
              input.signal?.addEventListener(
                "abort",
                () => {
                  resolve({
                    exitCode: null,
                    signal: "SIGTERM",
                    stdout: "",
                    stderr: "",
                    timedOut: false,
                    cancelled: true,
                  });
                },
                { once: true },
              );
              markCloneStarted();
            });
          });
        }
        return Promise.resolve(okExec(""));
      };

      const github = new GitHubRepositoryFetcher({ runner });
      const gitlab = new GitLabRepositoryProvider({
        dataDir: tmp.path,
        homeDir: tmp.path,
        secrets,
        logger,
        getSettings: async () => {
          const s = await settingsStore.read();
          return { baseUrl: s.gitlabBaseUrl, sshHost: s.gitlabSshHost };
        },
        runner,
      });
      const repos = new RepositoryService({ github, gitlab, settingsStore, logger });

      const config: SidecarConfig = {
        host: "127.0.0.1",
        port: 0,
        t3ServerOrigin: t3.origin,
        t3StateDir: tmp.path,
        t3DatabasePath: path.join(tmp.path, "statev2.sqlite"),
        workbenchDataDir: tmp.path,
        homeDir: tmp.path,
        magpieBaseUrl: "http://127.0.0.1:3430",
        magpieWebKey: null,
        magpieConfigDir: tmp.path,
        magpieLibraryDir: tmp.path,
        allowedOrigins: [],
        trustedProxyProto: false,
        githubToken: null,
        geminiTestOrigin: null,
        fetchTimeoutMs: 5_000,
      };

      const server = createServer({
        config,
        skills: {} as SkillsShService,
        installer: {} as Installer,
        auth: new SessionAuthenticator({ origin: t3.origin, timeoutMs: 5_000 }),
        localEnvironment: new LocalEnvironmentResolver({ origin: t3.origin, timeoutMs: 5_000 }),
        threadLaunchRelations: {
          listForThread: async ({ threadId }) => ({ threadId, relations: [], truncated: false }),
        },
        settingsStore,
        repos,
      });
      const sidecar = await listen(server);
      try {
        const headers = (cookie: string, json = false): Record<string, string> => ({
          origin: t3.origin,
          cookie,
          ...(json ? { "content-type": "application/json" } : {}),
        });

        const dest = path.join(tmp.path, "projects", "http-clone");

        // Read-only session cannot start clone
        const startDenied = await fetch(`${sidecar.origin}/api/workbench/repos/clone/start`, {
          method: "POST",
          headers: headers("ro=1", true),
          body: JSON.stringify({
            environmentId: "env-local",
            source: "gitlab",
            sshUrl: "git@gitlab.xianghuanji.com:SaaS/http-clone.git",
            destinationPath: dest,
          }),
        });
        assert.equal(startDenied.status, 403);

        // Operate session starts clone -> 202
        const startOk = await fetch(`${sidecar.origin}/api/workbench/repos/clone/start`, {
          method: "POST",
          headers: headers("op=1", true),
          body: JSON.stringify({
            environmentId: "env-local",
            source: "gitlab",
            sshUrl: "git@gitlab.xianghuanji.com:SaaS/http-clone.git",
            destinationPath: dest,
          }),
        });
        assert.equal(startOk.status, 202);
        const startBody = (await startOk.json()) as { jobId: string; state: string };
        assert.equal(startBody.state, "running");
        assert.ok(startBody.jobId.length > 0);

        await cloneStarted;

        // Read-only session can poll status -> 200
        const statusRes = await fetch(
          `${sidecar.origin}/api/workbench/repos/clone/status?environmentId=env-local&jobId=${encodeURIComponent(startBody.jobId)}`,
          { headers: headers("ro=1") },
        );
        assert.equal(statusRes.status, 200);
        const statusBody = (await statusRes.json()) as {
          state: string;
          progress: { stage: string; transferred: string | null; speed: string | null };
        };
        assert.equal(statusBody.state, "running");
        assert.equal(statusBody.progress.stage, "receiving");
        assert.equal(statusBody.progress.transferred, "64.00 MiB");
        assert.equal(statusBody.progress.speed, "1.50 MiB/s");

        // Read-only session cannot cancel -> 403
        const cancelDenied = await fetch(`${sidecar.origin}/api/workbench/repos/clone/cancel`, {
          method: "POST",
          headers: headers("ro=1", true),
          body: JSON.stringify({ environmentId: "env-local", jobId: startBody.jobId }),
        });
        assert.equal(cancelDenied.status, 403);

        // Operate session can cancel -> 200
        const cancelOk = await fetch(`${sidecar.origin}/api/workbench/repos/clone/cancel`, {
          method: "POST",
          headers: headers("op=1", true),
          body: JSON.stringify({ environmentId: "env-local", jobId: startBody.jobId }),
        });
        assert.equal(cancelOk.status, 200);
        const cancelBody = (await cancelOk.json()) as { state: string };
        assert.equal(cancelBody.state, "cancelled");
        await assert.rejects(() => stat(dest));
      } finally {
        repos.dispose();
        await sidecar.close();
      }
      await logger.close();
    } finally {
      await t3.close();
      await tmp.cleanup();
    }
  });

  it("maps GitLab Chinese displayName, supports SWR without blocking after TTL expiry, and wires remote=1 over HTTP", async () => {
    // Unit-check mapGitLabRepository displayName preservation
    const withChineseName = mapGitLabRepository(
      {
        id: 501,
        path_with_namespace: "mobile/android-client",
        path: "android-client",
        name: "安卓客户端",
        name_with_namespace: "移动端 / 安卓客户端",
        namespace: { full_path: "mobile" },
        visibility: "private",
      },
      "gitlab.xianghuanji.com",
      "https://gitlab.xianghuanji.com",
    );
    assert.equal(withChineseName?.name, "android-client");
    assert.equal(withChineseName?.displayName, "安卓客户端");

    const sameAsPath = mapGitLabRepository(
      {
        id: 502,
        path_with_namespace: "SaaS/service.pay",
        path: "service.pay",
        name: "service.pay",
        name_with_namespace: "SaaS / service.pay",
        namespace: { full_path: "SaaS" },
        visibility: "private",
      },
      "gitlab.xianghuanji.com",
      "https://gitlab.xianghuanji.com",
    );
    assert.equal(sameAsPath?.displayName, undefined);

    const tmp = await makeTempDir();
    try {
      let nowMs = 10_000;
      const logger = new Logger(tmp.path);
      const secrets = new SecretStore(tmp.path);
      const settingsStore = new WorkbenchSettingsStore(tmp.path);
      let gitlabListCalls = 0;
      let deferredRefresh: {
        readonly promise: Promise<ExecCommandOutput>;
        readonly resolve: (value: ExecCommandOutput) => void;
      } | null = null;
      let onSecondListStart: (() => void) | null = null;
      let onSecondCacheWrite: (() => void) | null = null;
      const createDeferredOutput = () => {
        let resolve!: (value: ExecCommandOutput) => void;
        const promise = new Promise<ExecCommandOutput>((res) => {
          resolve = res;
        });
        return { promise, resolve };
      };

      const runner: ExecCommandRunner = async (input) => {
        if (input.command === "gh") {
          if (input.args[1] === "user") return okExec("WorkerXu\n");
          return okExec("[]");
        }
        if (input.command === "ssh") {
          const stdin = input.stdin ?? "";
          if (stdin.includes("/api/v4/user")) {
            return okExec(`${JSON.stringify({ username: "tao.xu" })}\n200\n`);
          }
          if (stdin.includes("membership=true&simple=true") && stdin.includes("page=1")) {
            gitlabListCalls += 1;
            if (gitlabListCalls === 2) {
              onSecondListStart?.();
            }
            if (deferredRefresh) {
              return await deferredRefresh.promise;
            }
            return okExec(
              `${JSON.stringify([
                {
                  id: 701,
                  path_with_namespace: "mobile/android-app",
                  path: "android-app",
                  name: "安卓应用",
                  namespace: { full_path: "mobile" },
                  visibility: "private",
                  last_activity_at: "2026-12-01T10:00:00Z",
                },
              ])}\n200\n`,
            );
          }
          if (stdin.includes("search=%E5%AE%89%E5%8D%93")) {
            return okExec(
              `${JSON.stringify([
                {
                  id: 702,
                  path_with_namespace: "mobile/android-sdk",
                  path: "android-sdk",
                  name: "安卓基础库",
                  namespace: { full_path: "mobile" },
                  visibility: "internal",
                  last_activity_at: "2026-12-02T10:00:00Z",
                },
              ])}\n200\n`,
            );
          }
          return okExec("[]\n200\n");
        }
        throw new Error(`Unexpected command: ${input.command}`);
      };

      const github = new GitHubRepositoryFetcher({ runner });
      const gitlab = new GitLabRepositoryProvider({
        dataDir: tmp.path,
        homeDir: tmp.path,
        secrets,
        logger,
        getSettings: async () => {
          const s = await settingsStore.read();
          return { baseUrl: s.gitlabBaseUrl, sshHost: s.gitlabSshHost };
        },
        runner,
      });
      const service = new RepositoryService({
        github,
        gitlab,
        settingsStore,
        logger,
        cacheTtlMs: 60_000,
        now: () => {
          if (onSecondCacheWrite && gitlabListCalls === 2 && deferredRefresh === null) {
            const notify = onSecondCacheWrite;
            onSecondCacheWrite = null;
            notify();
          }
          return nowMs;
        },
      });

      await service.saveGitLabToken("glpat-synthetic-swr-token");

      // Cold load caches initial Chinese displayName repo
      const initial = await service.search({ query: "安卓" });
      assert.equal(initial.items.length, 1);
      assert.equal(initial.items[0]?.displayName, "安卓应用");
      assert.equal(gitlabListCalls, 1);

      // Advance past TTL: default search returns stale cache immediately while background refresh runs!
      nowMs += 120_000;
      deferredRefresh = createDeferredOutput();
      const secondListStarted = new Promise<void>((resolve) => {
        onSecondListStart = resolve;
      });
      const secondCacheWritten = new Promise<void>((resolve) => {
        onSecondCacheWrite = resolve;
      });
      const stale = await service.search({ query: "安卓" });
      assert.equal(stale.items.length, 1);
      assert.equal(stale.items[0]?.id, "gitlab:701");

      await secondListStarted;
      assert.equal(gitlabListCalls, 2);

      // Resolve background refresh with updated list
      const resolveBg = deferredRefresh.resolve;
      deferredRefresh = null;
      resolveBg(
        okExec(
          `${JSON.stringify([
            {
              id: 701,
              path_with_namespace: "mobile/android-app",
              path: "android-app",
              name: "安卓主应用",
              namespace: { full_path: "mobile" },
              visibility: "private",
              last_activity_at: "2026-12-01T10:00:00Z",
            },
          ])}\n200\n`,
        ),
      );
      await secondCacheWritten;
      await Promise.resolve();

      // Next search sees refreshed background data without another fetch
      const afterSwr = await service.search({ query: "主应用" });
      assert.equal(afterSwr.items.length, 1);
      assert.equal(afterSwr.items[0]?.displayName, "安卓主应用");
      assert.equal(gitlabListCalls, 2);

      // Explicit includeRemote=true discovers extra Chinese repo from remote GitLab search
      const withRemote = await service.search({ query: "安卓", includeRemote: true });
      assert.equal(withRemote.items.length, 2);
      assert.ok(withRemote.items.some((repo) => repo.displayName === "安卓基础库"));

      await logger.close();
    } finally {
      await tmp.cleanup();
    }
  });

  it("creates private and public GitHub repos via gh --input -, clones locally, retries once, and invalidates GitHub cache", async () => {
    const tmp = await makeTempDir();
    try {
      const logger = new Logger(tmp.path);
      const secrets = new SecretStore(tmp.path);
      const settingsStore = new WorkbenchSettingsStore(tmp.path);
      const calls: ExecCommandInput[] = [];
      const createdRepos: Array<Record<string, unknown>> = [];
      let failFirstClone = true;

      const runner: ExecCommandRunner = async (input) => {
        calls.push(input);
        if (input.command === "gh") {
          if (input.args[1] === "user") return okExec("WorkerXu\n");
          if (input.args.includes("--method") && input.args.includes("POST")) {
            const payload = JSON.parse(input.stdin ?? "{}") as {
              name: string;
              private: boolean;
              description?: string;
              auto_init: boolean;
            };
            const record = {
              full_name: `WorkerXu/${payload.name}`,
              name: payload.name,
              owner: { login: "WorkerXu" },
              description: payload.description ?? "",
              visibility: payload.private ? "private" : "public",
              private: payload.private,
              archived: false,
              default_branch: payload.auto_init ? "main" : null,
              html_url: `https://github.com/WorkerXu/${payload.name}`,
              clone_url: `https://github.com/WorkerXu/${payload.name}.git`,
              ssh_url: `git@github.com:WorkerXu/${payload.name}.git`,
              pushed_at: "2026-12-08T10:00:00Z",
            };
            createdRepos.push(record);
            return okExec(JSON.stringify(record));
          }
          return okExec(JSON.stringify(createdRepos));
        }
        if (input.command === "git" && input.args[0] === "clone") {
          const dest = input.args.at(-1)!;
          await mkdir(dest, { recursive: true });
          if (failFirstClone) {
            failFirstClone = false;
            return {
              exitCode: 128,
              signal: null,
              stdout: "",
              stderr: "remote: Repository not found.",
              timedOut: false,
            };
          }
          await mkdir(path.join(dest, ".git"), { recursive: true });
          return okExec("");
        }
        throw new Error(`Unexpected command: ${input.command}`);
      };

      const github = new GitHubRepositoryFetcher({ runner });
      const gitlab = new GitLabRepositoryProvider({
        dataDir: tmp.path,
        homeDir: tmp.path,
        secrets,
        logger,
        getSettings: async () => {
          const s = await settingsStore.read();
          return { baseUrl: s.gitlabBaseUrl, sshHost: s.gitlabSshHost };
        },
        runner,
      });
      const service = new RepositoryService({
        github,
        gitlab,
        settingsStore,
        logger,
        runner,
        githubCloneRetryDelayMs: 0,
      });

      // Populate initial empty GitHub cache.
      const before = await service.search({ source: "github" });
      assert.equal(before.items.length, 0);

      // 1. Create private repository with README (first clone transiently fails, retry succeeds).
      const privateDest = path.join(tmp.path, "projects", "my-private-app");
      const privateResult = await service.createGitHubRepository({
        name: "my-private-app",
        visibility: "private",
        description: "  内部工具项目  ",
        addReadme: true,
        destinationPath: privateDest,
      });
      assert.equal(privateResult.path, privateDest);
      assert.equal(privateResult.remoteUrl, "https://github.com/WorkerXu/my-private-app.git");
      assert.equal(privateResult.repository.fullName, "WorkerXu/my-private-app");
      assert.equal(privateResult.repository.visibility, "private");
      assert.equal(privateResult.repository.description, "内部工具项目");

      const ghCreateCall = calls.find(
        (c) => c.command === "gh" && c.args.includes("POST") && c.args.includes("user/repos"),
      );
      assert.ok(ghCreateCall);
      assert.deepEqual(ghCreateCall.args, [
        "api",
        "--method",
        "POST",
        "user/repos",
        "--input",
        "-",
      ]);
      assert.deepEqual(JSON.parse(ghCreateCall.stdin ?? "{}"), {
        name: "my-private-app",
        private: true,
        description: "内部工具项目",
        auto_init: true,
      });

      const gitCloneCalls = calls.filter((c) => c.command === "git" && c.args[0] === "clone");
      assert.equal(gitCloneCalls.length, 2);
      assert.deepEqual(gitCloneCalls[0]!.args, [
        "clone",
        "--",
        "https://github.com/WorkerXu/my-private-app.git",
        privateDest,
      ]);
      assert.equal(gitCloneCalls[0]!.env?.GIT_TERMINAL_PROMPT, "0");

      // GitHub cache was invalidated so next search immediately sees the new repo without refresh=1.
      const afterPrivate = await service.search({ source: "github" });
      assert.equal(afterPrivate.items.length, 1);
      assert.equal(afterPrivate.items[0]?.fullName, "WorkerXu/my-private-app");

      // 2. Create public repository without README and without description.
      const publicDest = path.join(tmp.path, "projects", "open-sdk");
      const publicResult = await service.createGitHubRepository({
        name: "open-sdk",
        visibility: "public",
        addReadme: false,
        destinationPath: publicDest,
      });
      assert.equal(publicResult.repository.visibility, "public");
      const secondGhCreate = calls.filter(
        (c) => c.command === "gh" && c.args.includes("POST") && c.args.includes("user/repos"),
      )[1];
      assert.ok(secondGhCreate);
      assert.deepEqual(JSON.parse(secondGhCreate.stdin ?? "{}"), {
        name: "open-sdk",
        private: false,
        auto_init: false,
      });

      const afterPublic = await service.search({ source: "github" });
      assert.equal(afterPublic.items.length, 2);

      await logger.close();
    } finally {
      await tmp.cleanup();
    }
  });

  it("blocks invalid names, visibility, sensitive paths, and existing local destinations BEFORE calling GitHub API", async () => {
    const tmp = await makeTempDir();
    try {
      const logger = new Logger(tmp.path);
      const secrets = new SecretStore(tmp.path);
      const settingsStore = new WorkbenchSettingsStore(tmp.path);
      let ghCallCount = 0;

      const runner: ExecCommandRunner = async (input) => {
        if (input.command === "gh") ghCallCount += 1;
        return okExec("{}");
      };

      const github = new GitHubRepositoryFetcher({ runner });
      const gitlab = new GitLabRepositoryProvider({
        dataDir: tmp.path,
        homeDir: tmp.path,
        secrets,
        logger,
        getSettings: async () => {
          const s = await settingsStore.read();
          return { baseUrl: s.gitlabBaseUrl, sshHost: s.gitlabSshHost };
        },
        runner,
      });
      const service = new RepositoryService({
        github,
        gitlab,
        settingsStore,
        logger,
        runner,
        githubCloneRetryDelayMs: 0,
      });

      const validDest = path.join(tmp.path, "projects", "fresh-dir");

      for (const badName of [
        "",
        "   ",
        ".",
        "..",
        "owner/repo",
        "bad\\name",
        "has space",
        "repo.git",
        "a".repeat(101),
      ]) {
        await assert.rejects(
          () =>
            service.createGitHubRepository({
              name: badName,
              visibility: "private",
              destinationPath: validDest,
            }),
          (err: unknown) => err instanceof SidecarError && err.status === 400,
          `expected 400 for name ${JSON.stringify(badName)}`,
        );
      }

      await assert.rejects(
        () =>
          service.createGitHubRepository({
            name: "valid-repo",
            visibility: "internal" as "private",
            destinationPath: validDest,
          }),
        (err: unknown) => err instanceof SidecarError && err.status === 400,
      );

      await assert.rejects(
        () =>
          service.createGitHubRepository({
            name: "valid-repo",
            visibility: "private",
            description: "x".repeat(351),
            destinationPath: validDest,
          }),
        (err: unknown) => err instanceof SidecarError && err.status === 400,
      );

      // Sensitive system directories rejected with 400 before calling gh.
      for (const badDest of ["/etc/evil-repo", "/usr/local/evil-repo", "/proc/evil"]) {
        await assert.rejects(
          () =>
            service.createGitHubRepository({
              name: "valid-repo",
              visibility: "private",
              destinationPath: badDest,
            }),
          (err: unknown) => err instanceof SidecarError && err.status === 400,
          `expected 400 for sensitive path ${badDest}`,
        );
      }

      // Existing file at destination -> 409 destination_exists before calling gh.
      const existingFile = path.join(tmp.path, "projects", "existing-file");
      await mkdir(path.dirname(existingFile), { recursive: true });
      await writeFile(existingFile, "occupied");
      await assert.rejects(
        () =>
          service.createGitHubRepository({
            name: "existing-file",
            visibility: "private",
            destinationPath: existingFile,
          }),
        (err: unknown) =>
          err instanceof SidecarError &&
          err.status === 409 &&
          err.code === "destination_exists" &&
          /同名文件/u.test(err.message),
      );

      // Existing non-empty directory -> 409 destination_exists before calling gh.
      const nonEmptyDir = path.join(tmp.path, "projects", "non-empty");
      await mkdir(nonEmptyDir, { recursive: true });
      await writeFile(path.join(nonEmptyDir, "README.md"), "hello");
      await assert.rejects(
        () =>
          service.createGitHubRepository({
            name: "non-empty",
            visibility: "private",
            destinationPath: nonEmptyDir,
          }),
        (err: unknown) =>
          err instanceof SidecarError &&
          err.status === 409 &&
          err.code === "destination_exists" &&
          /非空/u.test(err.message),
      );

      assert.equal(ghCallCount, 0);
      await logger.close();
    } finally {
      await tmp.cleanup();
    }
  });

  it("maps GitHub create errors (422 duplicate, 401 unauth, 403 forbidden, 503 missing gh, 504 timeout) and supports token fallback", async () => {
    const runWithMock = (
      runner: ExecCommandRunner,
      githubToken?: string,
      fetchImpl?: typeof fetch,
    ) =>
      new GitHubRepositoryFetcher({
        runner,
        ...(githubToken ? { githubToken } : {}),
        ...(fetchImpl ? { fetchImpl } : {}),
      });

    // 422 name already exists -> 409 github_repo_exists
    await assert.rejects(
      () =>
        runWithMock(async () => ({
          exitCode: 1,
          signal: null,
          stdout: JSON.stringify({
            message: "Repository creation failed.",
            errors: [
              {
                resource: "Repository",
                code: "custom",
                field: "name",
                message: "name already exists on this account",
              },
            ],
            status: "422",
          }),
          stderr: "gh: Repository creation failed. (HTTP 422)\n",
          timedOut: false,
        })).createRepository({ name: "dup-repo", visibility: "private" }),
      (err: unknown) =>
        err instanceof SidecarError &&
        err.status === 409 &&
        err.code === "github_repo_exists" &&
        /已存在同名仓库/u.test(err.message),
    );

    // 401 unauthenticated -> 401 github_unauthenticated
    await assert.rejects(
      () =>
        runWithMock(async () => ({
          exitCode: 1,
          signal: null,
          stdout: "",
          stderr: "To get started with GitHub CLI, please run:  gh auth login",
          timedOut: false,
        })).createRepository({ name: "new-repo", visibility: "private" }),
      (err: unknown) =>
        err instanceof SidecarError &&
        err.status === 401 &&
        err.code === "github_unauthenticated" &&
        /gh auth login/u.test(err.message),
    );

    // 403 forbidden -> 403 github_forbidden
    await assert.rejects(
      () =>
        runWithMock(async () => ({
          exitCode: 1,
          signal: null,
          stdout: JSON.stringify({
            message: "Resource not accessible by personal access token",
            status: "403",
          }),
          stderr: "gh: Resource not accessible by personal access token (HTTP 403)",
          timedOut: false,
        })).createRepository({ name: "new-repo", visibility: "private" }),
      (err: unknown) =>
        err instanceof SidecarError &&
        err.status === 403 &&
        err.code === "github_forbidden" &&
        /repo/u.test(err.message),
    );

    // Timeout -> 504 github_timeout
    await assert.rejects(
      () =>
        runWithMock(async () => ({
          exitCode: null,
          signal: "SIGTERM",
          stdout: "",
          stderr: "",
          timedOut: true,
        })).createRepository({ name: "new-repo", visibility: "private" }),
      (err: unknown) =>
        err instanceof SidecarError && err.status === 504 && err.code === "github_timeout",
    );

    // Missing gh without token -> 503 gh_unavailable
    const missingErr = Object.assign(new Error("spawn gh ENOENT"), { code: "ENOENT" });
    await assert.rejects(
      () =>
        runWithMock(async () => {
          throw missingErr;
        }).createRepository({ name: "new-repo", visibility: "private" }),
      (err: unknown) =>
        err instanceof SidecarError && err.status === 503 && err.code === "gh_unavailable",
    );

    // Missing gh WITH token -> falls back to direct POST https://api.github.com/user/repos
    let fetchBody: string | null = null;
    const fallbackRepo = await runWithMock(
      async () => {
        throw missingErr;
      },
      "ghp_synthetic_fallback_token",
      (async (_url, init) => {
        fetchBody = typeof init?.body === "string" ? init.body : null;
        return new Response(
          JSON.stringify({
            full_name: "WorkerXu/fallback-repo",
            name: "fallback-repo",
            owner: { login: "WorkerXu" },
            private: true,
            visibility: "private",
            html_url: "https://github.com/WorkerXu/fallback-repo",
            clone_url: "https://github.com/WorkerXu/fallback-repo.git",
            ssh_url: "git@github.com:WorkerXu/fallback-repo.git",
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch,
    ).createRepository({ name: "fallback-repo", visibility: "private", addReadme: true });
    assert.equal(fallbackRepo.fullName, "WorkerXu/fallback-repo");
    assert.deepEqual(JSON.parse(fetchBody ?? "{}"), {
      name: "fallback-repo",
      private: true,
      auto_init: true,
    });
  });

  it("exposes POST /api/workbench/repos/github/create with auth, validation, success, and 502 clone-failure details", async () => {
    const tmp = await makeTempDir();
    const t3Server = http.createServer((req, res) => {
      if (req.url === "/.well-known/t3/environment") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ environmentId: "env-local" }));
        return;
      }
      if (req.url === "/api/auth/session") {
        const cookie = req.headers.cookie ?? "";
        res.writeHead(200, { "content-type": "application/json" });
        if (cookie.includes("op=1")) {
          res.end(
            JSON.stringify({
              authenticated: true,
              permissions: ["orchestration:read", "orchestration:operate"],
            }),
          );
          return;
        }
        if (cookie.includes("ro=1")) {
          res.end(JSON.stringify({ authenticated: true, permissions: ["orchestration:read"] }));
          return;
        }
        res.end(JSON.stringify({ authenticated: false }));
        return;
      }
      res.writeHead(404).end();
    });
    const t3 = await listen(t3Server);

    try {
      const logger = new Logger(tmp.path);
      const secrets = new SecretStore(tmp.path);
      const settingsStore = new WorkbenchSettingsStore(tmp.path);
      let failClone = false;

      const runner: ExecCommandRunner = async (input) => {
        if (input.command === "gh" && input.args.includes("POST")) {
          const payload = JSON.parse(input.stdin ?? "{}") as {
            name: string;
            private: boolean;
            description?: string;
            auto_init: boolean;
          };
          return okExec(
            JSON.stringify({
              full_name: `WorkerXu/${payload.name}`,
              name: payload.name,
              owner: { login: "WorkerXu" },
              description: payload.description ?? "",
              visibility: payload.private ? "private" : "public",
              private: payload.private,
              archived: false,
              default_branch: payload.auto_init ? "main" : null,
              html_url: `https://github.com/WorkerXu/${payload.name}`,
              clone_url: `https://github.com/WorkerXu/${payload.name}.git`,
              ssh_url: `git@github.com:WorkerXu/${payload.name}.git`,
            }),
          );
        }
        if (input.command === "git" && input.args[0] === "clone") {
          const dest = input.args.at(-1)!;
          await mkdir(dest, { recursive: true });
          if (failClone) {
            return {
              exitCode: 128,
              signal: null,
              stdout: "",
              stderr: "fatal: unable to access https://github.com/: network error",
              timedOut: false,
            };
          }
          await mkdir(path.join(dest, ".git"), { recursive: true });
          return okExec("");
        }
        return okExec("[]");
      };

      const github = new GitHubRepositoryFetcher({ runner });
      const gitlab = new GitLabRepositoryProvider({
        dataDir: tmp.path,
        homeDir: tmp.path,
        secrets,
        logger,
        getSettings: async () => {
          const s = await settingsStore.read();
          return { baseUrl: s.gitlabBaseUrl, sshHost: s.gitlabSshHost };
        },
        runner,
      });
      const repos = new RepositoryService({
        github,
        gitlab,
        settingsStore,
        logger,
        runner,
        githubCloneRetryDelayMs: 0,
      });

      const config: SidecarConfig = {
        host: "127.0.0.1",
        port: 0,
        t3ServerOrigin: t3.origin,
        t3StateDir: tmp.path,
        t3DatabasePath: path.join(tmp.path, "statev2.sqlite"),
        workbenchDataDir: tmp.path,
        homeDir: tmp.path,
        magpieBaseUrl: "http://127.0.0.1:3430",
        magpieWebKey: null,
        magpieConfigDir: tmp.path,
        magpieLibraryDir: tmp.path,
        allowedOrigins: [],
        trustedProxyProto: false,
        githubToken: null,
        geminiTestOrigin: null,
        fetchTimeoutMs: 5_000,
      };

      const server = createServer({
        config,
        skills: {} as SkillsShService,
        installer: {} as Installer,
        auth: new SessionAuthenticator({ origin: t3.origin, timeoutMs: 5_000 }),
        localEnvironment: new LocalEnvironmentResolver({ origin: t3.origin, timeoutMs: 5_000 }),
        threadLaunchRelations: {
          listForThread: async ({ threadId }) => ({ threadId, relations: [], truncated: false }),
        },
        settingsStore,
        repos,
      });
      const sidecar = await listen(server);
      try {
        const headers = (cookie: string): Record<string, string> => ({
          origin: t3.origin,
          cookie,
          "content-type": "application/json",
        });

        // Read-only session denied -> 403
        const roRes = await fetch(`${sidecar.origin}/api/workbench/repos/github/create`, {
          method: "POST",
          headers: headers("ro=1"),
          body: JSON.stringify({
            environmentId: "env-local",
            name: "demo-repo",
            visibility: "private",
            destinationPath: path.join(tmp.path, "projects", "demo-repo"),
          }),
        });
        assert.equal(roRes.status, 403);

        // Invalid visibility -> 400
        const badVis = await fetch(`${sidecar.origin}/api/workbench/repos/github/create`, {
          method: "POST",
          headers: headers("op=1"),
          body: JSON.stringify({
            environmentId: "env-local",
            name: "demo-repo",
            visibility: "internal",
            destinationPath: path.join(tmp.path, "projects", "demo-repo"),
          }),
        });
        assert.equal(badVis.status, 400);

        // Success -> 200 { repository, path, remoteUrl }
        const okDest = path.join(tmp.path, "projects", "demo-repo");
        const okRes = await fetch(`${sidecar.origin}/api/workbench/repos/github/create`, {
          method: "POST",
          headers: headers("op=1"),
          body: JSON.stringify({
            environmentId: "env-local",
            name: "demo-repo",
            visibility: "public",
            description: "Demo repo",
            addReadme: true,
            destinationPath: okDest,
          }),
        });
        assert.equal(okRes.status, 200);
        const okJson = (await okRes.json()) as {
          repository: { fullName: string; visibility: string };
          path: string;
          remoteUrl: string;
        };
        assert.equal(okJson.repository.fullName, "WorkerXu/demo-repo");
        assert.equal(okJson.repository.visibility, "public");
        assert.equal(okJson.path, okDest);
        assert.equal(okJson.remoteUrl, "https://github.com/WorkerXu/demo-repo.git");

        // Remote created, local clone failed -> 502 github_created_clone_failed with details.webUrl and partial dir cleaned up
        failClone = true;
        const failDest = path.join(tmp.path, "projects", "created-then-failed");
        const failRes = await fetch(`${sidecar.origin}/api/workbench/repos/github/create`, {
          method: "POST",
          headers: headers("op=1"),
          body: JSON.stringify({
            environmentId: "env-local",
            name: "created-then-failed",
            visibility: "private",
            destinationPath: failDest,
          }),
        });
        assert.equal(failRes.status, 502);
        const failJson = (await failRes.json()) as {
          error: {
            code: string;
            message: string;
            details?: { fullName?: string; webUrl?: string; cloneUrl?: string };
          };
        };
        assert.equal(failJson.error.code, "github_created_clone_failed");
        assert.match(failJson.error.message, /WorkerXu\/created-then-failed/u);
        assert.match(failJson.error.message, /我的仓库/u);
        assert.equal(failJson.error.details?.fullName, "WorkerXu/created-then-failed");
        assert.equal(
          failJson.error.details?.webUrl,
          "https://github.com/WorkerXu/created-then-failed",
        );
        assert.equal(
          failJson.error.details?.cloneUrl,
          "https://github.com/WorkerXu/created-then-failed.git",
        );
        // Partial clone directory was cleaned up!
        await assert.rejects(() => stat(failDest));
      } finally {
        await sidecar.close();
      }
      await logger.close();
    } finally {
      await t3.close();
      await tmp.cleanup();
    }
  });
});
