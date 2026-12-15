import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  ARCHIFY_BRIDGE_MAX_EXPLANATION_CHARS,
  ARCHIFY_BRIDGE_MAX_SOURCES,
  createArchifyBridgeRateLimiter,
  isSafeArchifySourcePath,
  parseArchifyBridgeMessage,
  parseSafeArchifyExternalUrl,
  resolveArchifySourceOpenPath,
} from "./bridgeProtocol";
import {
  getCachedArchifyProbe,
  invalidateArchifyProbeCache,
  probeArchifyFile,
  probeArchifyFileBatch,
} from "./probeBatcher";

describe("bridgeProtocol", () => {
  describe("isSafeArchifySourcePath", () => {
    it("accepts normal relative, nested, and catch-all route file paths", () => {
      expect(isSafeArchifySourcePath("apps/web/src/App.tsx")).toBe(true);
      expect(isSafeArchifySourcePath("./src/routes/[...slug].tsx")).toBe(true);
      expect(isSafeArchifySourcePath("/ws/repo/src/index.ts")).toBe(true);
    });

    it("rejects traversal segments, null bytes, control chars, and oversized paths", () => {
      expect(isSafeArchifySourcePath("")).toBe(false);
      expect(isSafeArchifySourcePath("..")).toBe(false);
      expect(isSafeArchifySourcePath("../etc/passwd")).toBe(false);
      expect(isSafeArchifySourcePath("src/../../secret.env")).toBe(false);
      expect(isSafeArchifySourcePath("src\\..\\secret.env")).toBe(false);
      expect(isSafeArchifySourcePath("src/app.ts\0.png")).toBe(false);
      expect(isSafeArchifySourcePath("src/app.ts\nrm -rf /")).toBe(false);
      expect(isSafeArchifySourcePath(`src/${"a".repeat(600)}.ts`)).toBe(false);
    });
  });

  describe("resolveArchifySourceOpenPath", () => {
    it("resolves single-repo relative paths against threadCwd", () => {
      expect(
        resolveArchifySourceOpenPath({
          sourcePath: "apps/web/src/App.tsx",
          repoRoot: "/home/ubuntu/workspace/t3code",
          threadCwd: "/home/ubuntu/workspace/t3code",
        }),
      ).toBe("apps/web/src/App.tsx");

      expect(
        resolveArchifySourceOpenPath({
          sourcePath: "./src/main.ts",
          repoRoot: null,
          threadCwd: "/home/ubuntu/workspace/t3code",
        }),
      ).toBe("src/main.ts");
    });

    it("resolves multi-repo worktree subdirectory paths relative to threadCwd", () => {
      expect(
        resolveArchifySourceOpenPath({
          sourcePath: "apps/web/src/custom/archify/ArchifyViewer.tsx",
          repoRoot: "/home/ubuntu/.t3/worktrees/agent/wt-1/t3code",
          threadCwd: "/home/ubuntu/.t3/worktrees/agent/wt-1",
        }),
      ).toBe("t3code/apps/web/src/custom/archify/ArchifyViewer.tsx");
    });

    it("resolves paths when threadCwd is nested inside a monorepo repoRoot", () => {
      expect(
        resolveArchifySourceOpenPath({
          sourcePath: "apps/web/src/index.ts",
          repoRoot: "/home/ubuntu/mono",
          threadCwd: "/home/ubuntu/mono/apps/web",
        }),
      ).toBe("src/index.ts");
    });

    it("rejects paths escaping threadCwd, sibling repos, prefix traps, and traversal", () => {
      expect(
        resolveArchifySourceOpenPath({
          sourcePath: "../secrets.env",
          repoRoot: "/home/ubuntu/workspace/t3code",
          threadCwd: "/home/ubuntu/workspace/t3code",
        }),
      ).toBeNull();

      expect(
        resolveArchifySourceOpenPath({
          sourcePath: "src/index.ts",
          repoRoot: "/home/ubuntu/other-repo",
          threadCwd: "/home/ubuntu/workspace",
        }),
      ).toBeNull();

      // Prefix trap: /ws/repo-2 must not match /ws/repo
      expect(
        resolveArchifySourceOpenPath({
          sourcePath: "src/index.ts",
          repoRoot: "/ws/repo-2",
          threadCwd: "/ws/repo",
        }),
      ).toBeNull();

      // Sibling package outside nested threadCwd
      expect(
        resolveArchifySourceOpenPath({
          sourcePath: "apps/server/src/main.ts",
          repoRoot: "/home/ubuntu/mono",
          threadCwd: "/home/ubuntu/mono/apps/web",
        }),
      ).toBeNull();

      // Absolute path escaping repoRoot
      expect(
        resolveArchifySourceOpenPath({
          sourcePath: "/home/ubuntu/workspace/other/file.ts",
          repoRoot: "/home/ubuntu/workspace/t3code",
          threadCwd: "/home/ubuntu/workspace",
        }),
      ).toBeNull();

      expect(
        resolveArchifySourceOpenPath({
          sourcePath: "src/a.ts",
          repoRoot: "/ws/repo",
          threadCwd: "",
        }),
      ).toBeNull();
    });
  });

  describe("parseSafeArchifyExternalUrl", () => {
    it("allows only https URLs", () => {
      expect(parseSafeArchifyExternalUrl("https://github.com/tt-a1i/archify#readme")).toBe(
        "https://github.com/tt-a1i/archify#readme",
      );
      expect(parseSafeArchifyExternalUrl("http://example.com")).toBeNull();
      expect(parseSafeArchifyExternalUrl("javascript:alert(1)")).toBeNull();
      expect(parseSafeArchifyExternalUrl("data:text/html,<script>alert(1)</script>")).toBeNull();
      expect(parseSafeArchifyExternalUrl("file:///etc/passwd")).toBeNull();
      expect(parseSafeArchifyExternalUrl("vbscript:msgbox(1)")).toBeNull();
      expect(parseSafeArchifyExternalUrl("not a url")).toBeNull();
    });
  });

  describe("parseArchifyBridgeMessage", () => {
    const token = "11111111-2222-4333-8444-555555555555";

    it("rejects mismatched tokens and unknown event types", () => {
      expect(
        parseArchifyBridgeMessage(
          { type: "t3-archify:open-external", token: "wrong", href: "https://example.com" },
          token,
        ),
      ).toBeNull();
      expect(
        parseArchifyBridgeMessage({ type: "t3-archify:exec", token, cmd: "rm -rf" }, token),
      ).toBeNull();
      expect(parseArchifyBridgeMessage(null, token)).toBeNull();
    });

    it("validates open-source messages and strips unsafe hrefs", () => {
      const valid = parseArchifyBridgeMessage(
        {
          type: "t3-archify:open-source",
          token,
          path: "src/auth.ts",
          line: 42.9,
          endLine: 55,
          href: "javascript:alert(1)",
        },
        token,
      );
      expect(valid).toEqual({
        type: "t3-archify:open-source",
        token,
        path: "src/auth.ts",
        line: 42,
        endLine: 55,
      });

      expect(
        parseArchifyBridgeMessage(
          {
            type: "t3-archify:open-source",
            token,
            path: "../../etc/passwd",
            line: 1,
          },
          token,
        ),
      ).toBeNull();
    });

    it("clamps oversized ask-node payload strings and drops unsafe source paths", () => {
      const parsed = parseArchifyBridgeMessage(
        {
          type: "t3-archify:ask-node",
          token,
          nodeId: "auth-gateway",
          nodeLabel: "Auth Gateway",
          explanation: "x".repeat(ARCHIFY_BRIDGE_MAX_EXPLANATION_CHARS + 500),
          sources: [
            { path: "../evil.ts", line: 1 },
            ...Array.from({ length: ARCHIFY_BRIDGE_MAX_SOURCES + 5 }, (_, idx) => ({
              path: `src/file-${idx}.ts`,
              line: idx + 1,
            })),
          ],
          incoming: ["Client"],
          outgoing: ["TokenService"],
          diagramTitle: "System Architecture",
        },
        token,
      );

      expect(parsed?.type).toBe("t3-archify:ask-node");
      if (parsed?.type !== "t3-archify:ask-node") return;
      expect(parsed.explanation?.length).toBeLessThanOrEqual(ARCHIFY_BRIDGE_MAX_EXPLANATION_CHARS);
      expect(parsed.sources).toHaveLength(ARCHIFY_BRIDGE_MAX_SOURCES);
      expect(parsed.sources.every((s) => !s.path.includes(".."))).toBe(true);
    });

    it("enforces https-only on open-external messages", () => {
      expect(
        parseArchifyBridgeMessage(
          { type: "t3-archify:open-external", token, href: "http://insecure.example.com" },
          token,
        ),
      ).toBeNull();
      expect(
        parseArchifyBridgeMessage(
          { type: "t3-archify:open-external", token, href: "https://secure.example.com/docs" },
          token,
        ),
      ).toEqual({
        type: "t3-archify:open-external",
        token,
        href: "https://secure.example.com/docs",
      });
    });
  });

  describe("createArchifyBridgeRateLimiter", () => {
    it("throttles bursts inside the window and resets once window elapses", () => {
      let currentTime = 1_000;
      const limiter = createArchifyBridgeRateLimiter({
        windowMs: 1_000,
        maxEvents: 3,
        now: () => currentTime,
      });

      expect(limiter.allow()).toBe(true);
      expect(limiter.allow()).toBe(true);
      expect(limiter.allow()).toBe(true);
      expect(limiter.allow()).toBe(false);

      currentTime = 2_050;
      expect(limiter.allow()).toBe(true);
    });
  });
});

describe("probeBatcher", () => {
  afterEach(() => {
    invalidateArchifyProbeCache();
    vi.unstubAllGlobals();
  });

  it("batches same-tick probes into chunks of <= 20 and caches results across calls", async () => {
    const requestBodies: Array<{ threadId: string; paths: string[] }> = [];
    const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        environmentId: string;
        threadId: string;
        paths: string[];
      };
      requestBodies.push({ threadId: body.threadId, paths: body.paths });
      return new Response(
        JSON.stringify({
          items: body.paths.map((p) => ({
            path: p,
            isArchify: p.endsWith(".archify.html"),
            kind: "diagram",
          })),
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const paths = Array.from({ length: 23 }, (_, i) => `docs/diagram-${i}.archify.html`);
    const [batchMap, dupItem] = await Promise.all([
      probeArchifyFileBatch({
        environmentId: "env-local",
        threadId: "thread-1",
        paths,
      }),
      probeArchifyFile({
        environmentId: "env-local",
        threadId: "thread-1",
        path: "docs/diagram-0.archify.html",
      }),
    ]);

    // 23 unique paths should split into 2 POST requests: 20 + 3
    expect(requestBodies).toHaveLength(2);
    expect(requestBodies[0]?.paths).toHaveLength(20);
    expect(requestBodies[1]?.paths).toHaveLength(3);
    expect(batchMap.get("docs/diagram-0.archify.html")?.isArchify).toBe(true);
    expect(dupItem?.isArchify).toBe(true);

    // Subsequent call uses cache without extra fetch
    expect(
      getCachedArchifyProbe("env-local", "thread-1", "docs/diagram-5.archify.html")?.isArchify,
    ).toBe(true);
    const cached = await probeArchifyFile({
      environmentId: "env-local",
      threadId: "thread-1",
      path: "docs/diagram-5.archify.html",
    });
    expect(cached?.isArchify).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
