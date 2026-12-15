import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import "../../index.css";

import ChatMarkdown from "../../components/ChatMarkdown";
import { ToastProvider } from "../../components/ui/toast";
import { composerTargetKey } from "../../composerDraftStore";
import { setAppearanceMode } from "../../hooks/useTheme";
import { useRightPanelStore } from "../../rightPanelStore";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { resetWorkbenchHealthCache } from "../skill-search/api";
import type { ArchifyProbeItem } from "../workbench/api";
import { useWorkbenchMentionStore } from "../workbench-mentions/workbenchMentionStore";
import { ArchifyMessageCards, collectArchifyHtmlPaths } from "./ArchifyMessageCards";
import { invalidateArchifyProbeCache } from "./probeBatcher";

const LOCAL_ENV_ID = EnvironmentId.make("env-local");
const ARCHIFY_STAGE0_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src blob:; connect-src 'none'; object-src 'none'; base-uri 'none';";

const testState = vi.hoisted(() => ({
  localEnvironmentId: "env-local" as string | null,
}));

vi.mock(import("@effect/atom-react"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    useAtomValue: (atom: unknown) =>
      atom === localEnvironmentIdAtom
        ? (testState.localEnvironmentId as never)
        : actual.useAtomValue(atom as never),
  };
});

vi.mock(import("../../state/session"), async (importOriginal) => {
  const { AuthStandardClientScopes } = await import("@t3tools/contracts");
  const granted = new Set<string>(AuthStandardClientScopes);
  const hasScope = (environmentId: unknown, scope: string) =>
    environmentId !== null && granted.has(scope);
  return {
    ...(await originalWithFallback(importOriginal)),
    useEnvironmentScope: hasScope as never,
    readEnvironmentScope: hasScope as never,
  };
});

async function originalWithFallback<T>(importOriginal: () => Promise<T>): Promise<T> {
  return importOriginal();
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function buildBridgedMockHtml(
  bridgeToken: string,
  title = "System Architecture",
  kind: "diagram" | "explainer" = "diagram",
): string {
  const safeToken = JSON.stringify(bridgeToken)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026");
  const safeTitle = JSON.stringify(title)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026");
  const safeKind = JSON.stringify(kind);
  return `<!doctype html>
<html lang="en" data-theme="dark">
<head>
  <meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="${ARCHIFY_STAGE0_CSP}">
  <meta name="archify-reader-contract" content="declared-wide-v1">
  <title>${title}</title>
</head>
<body>
  <main id="root"><h1>${title}</h1></main>
  <script>
    (function () {
      const TOKEN = ${safeToken};
      const TITLE = ${safeTitle};
      const KIND = ${safeKind};
      window.addEventListener("message", function (event) {
        const msg = event.data;
        if (!msg || typeof msg !== "object") return;
        if (msg.type === "test-cmd:post") {
          window.parent.postMessage(Object.assign({}, msg.payload, { token: TOKEN }), "*");
        }
      });
      window.parent.postMessage({
        type: "t3-archify:ready",
        token: TOKEN,
        kind: KIND,
        title: TITLE,
        nodeCount: 2,
        hasSourceEvidence: true,
      }, "*");
      window.parent.postMessage({ type: "test-echo:ready", title: TITLE }, "*");
    })();
  </script>
</body>
</html>`;
}

function setupTestEnv(localEnvId: string | null = LOCAL_ENV_ID) {
  testState.localEnvironmentId = localEnvId;
  resetWorkbenchHealthCache();
  invalidateArchifyProbeCache();
  useRightPanelStore.setState(useRightPanelStore.getInitialState());
  useWorkbenchMentionStore.setState({ byDraftKey: {} });
  setAppearanceMode("dark");
  return {
    [Symbol.dispose]() {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      resetWorkbenchHealthCache();
      invalidateArchifyProbeCache();
      useRightPanelStore.setState(useRightPanelStore.getInitialState());
      useWorkbenchMentionStore.setState({ byDraftKey: {} });
    },
  };
}

describe("collectArchifyHtmlPaths", () => {
  it("deduplicates local .html and .htm paths while preserving reading order", () => {
    const links = new Map([
      ["docs/flow.htm", { filePath: "/ws/docs/flow.htm" }],
      ["docs/readme.md", { filePath: "/ws/docs/readme.md" }],
      ["docs/arch.html", { filePath: "/ws/docs/arch.html" }],
    ]);
    const spans = new Map([
      ["docs/arch.html", { filePath: "/ws/docs/arch.html" }],
      ["docs/first.HTML", { filePath: "/ws/docs/first.HTML" }],
    ]);
    const text =
      "先看 `docs/first.HTML`，再看 [流程图](docs/flow.htm) 和 [架构图](docs/arch.html)。";

    expect(collectArchifyHtmlPaths(links, spans, text)).toEqual([
      "/ws/docs/first.HTML",
      "/ws/docs/flow.htm",
      "/ws/docs/arch.html",
    ]);
  });
});

describe("ArchifyMessageCards in ChatMarkdown", () => {
  it("does not probe or mount iframes while streaming, then sends 1 batched probe after streaming ends, enforces DOM legality outside <p>/<a>, and handles multi-card collapse", async () => {
    using _env = setupTestEnv();
    const threadRef = scopeThreadRef(LOCAL_ENV_ID, ThreadId.make("thread-stream-1"));
    const probeRequests: Array<{ threadId: string; paths: string[] }> = [];
    const viewRequests: Array<{ path: string; embed?: boolean | undefined }> = [];

    const probeCatalog: Record<string, ArchifyProbeItem> = {
      "/ws/multi/t3code/.archify/system.html": {
        path: "/ws/multi/t3code/.archify/system.html",
        resolvedPath: "/ws/multi/t3code/.archify/system.html",
        isArchify: true,
        kind: "diagram",
        title: "核心服务拓扑",
        diagramType: "architecture",
        hasBlueprint: true,
        blueprintPath: "/ws/multi/t3code/.archify/system.json",
        blueprintPairing: "verified",
        hasSourceEvidence: true,
      },
      "/ws/multi/docs/plain.html": {
        path: "/ws/multi/docs/plain.html",
        isArchify: false,
      },
      "/ws/multi/t3code/.archify/deploy.htm": {
        path: "/ws/multi/t3code/.archify/deploy.htm",
        resolvedPath: "/ws/multi/t3code/.archify/deploy.htm",
        isArchify: true,
        kind: "diagram",
        title: "发布流水线",
        diagramType: "workflow",
        hasBlueprint: true,
        blueprintPath: "/ws/multi/t3code/.archify/candidate.json",
        blueprintPairing: "weak",
        hasSourceEvidence: false,
      },
    };

    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/workbench/health")) {
        return jsonResponse({
          ok: true,
          pid: 100,
          uptimeMs: 100,
          localEnvironmentId: LOCAL_ENV_ID,
        });
      }
      if (url.includes("/api/workbench/archify/probe")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          threadId: string;
          paths: string[];
        };
        probeRequests.push(body);
        return jsonResponse({
          items: body.paths.map(
            (reqPath) => probeCatalog[reqPath] ?? { path: reqPath, isArchify: false },
          ),
        });
      }
      if (url.includes("/api/workbench/archify/view")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          path: string;
          bridgeToken: string;
          embed?: boolean;
        };
        viewRequests.push({ path: body.path, embed: body.embed });
        const meta = probeCatalog[body.path];
        return jsonResponse({
          html: buildBridgedMockHtml(body.bridgeToken, meta?.title ?? "Archify"),
          kind: meta?.kind ?? "diagram",
          title: meta?.title ?? "Archify",
          diagramType: meta?.diagramType ?? "architecture",
          hasSourceEvidence: meta?.hasSourceEvidence ?? false,
          hasBlueprint: meta?.hasBlueprint ?? false,
          blueprintPath: meta?.blueprintPath ?? null,
          blueprintPairing: meta?.blueprintPairing ?? null,
          repoRoot: "/ws/multi/t3code",
          repoMatched: true,
          revisionDrift: false,
          headSha: "abc1234",
          evidenceRevision: "abc1234",
          sizeBytes: 1024,
          mtimeMs: 1_760_000_000_000,
        });
      }
      return jsonResponse({ error: { code: "not_found", message: url } }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    const markdownText = [
      "已生成图表：",
      "- 系统架构：[查看架构图](t3code/.archify/system.html) 与 `t3code/.archify/system.html`",
      "- 普通页面：[静态报告](docs/plain.html)",
      "- 外链页面：[线上文档](https://example.com/guide.html)",
      "- 流程图：[部署流水线](t3code/.archify/deploy.htm)",
    ].join("\n");

    await using screen = await render(
      <ToastProvider>
        <ChatMarkdown
          cwd="/ws/multi"
          threadRef={threadRef}
          text={markdownText}
          isStreaming={true}
        />
      </ToastProvider>,
    );

    // Wait for /api/workbench/health to resolve while still streaming.
    await vi.waitFor(() => {
      expect(
        fetchMock.mock.calls.some(([input]) => String(input).includes("/api/workbench/health")),
      ).toBe(true);
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // Streaming protection: zero probe requests and zero iframes while streaming!
    expect(probeRequests).toHaveLength(0);
    expect(screen.container.querySelectorAll("iframe")).toHaveLength(0);
    expect(screen.container.querySelector("[data-archify-message-cards='true']")).toBeNull();

    // Streaming ends -> triggers exactly ONE batched probe request for all deduplicated local HTML paths.
    await screen.rerender(
      <ToastProvider>
        <ChatMarkdown
          cwd="/ws/multi"
          threadRef={threadRef}
          text={markdownText}
          isStreaming={false}
        />
      </ToastProvider>,
    );

    await vi.waitFor(() => {
      expect(probeRequests).toHaveLength(1);
    });
    expect(probeRequests[0]).toEqual({
      environmentId: LOCAL_ENV_ID,
      threadId: threadRef.threadId,
      paths: [
        "/ws/multi/t3code/.archify/system.html",
        "/ws/multi/docs/plain.html",
        "/ws/multi/t3code/.archify/deploy.htm",
      ],
    });

    // Only the 2 Archify cards render; plain.html produces zero UI.
    const cards = await vi.waitFor(() => {
      const found = [
        ...screen.container.querySelectorAll<HTMLElement>("[data-archify-message-card='true']"),
      ];
      expect(found).toHaveLength(2);
      return found;
    });

    // DOM legality: cards container is outside .chat-markdown and never inside <p>, <a>, <li>, or <span>.
    const markdownRoot = screen.container.querySelector<HTMLElement>(".chat-markdown");
    const cardsContainer = screen.container.querySelector<HTMLElement>(
      "[data-archify-message-cards='true']",
    );
    expect(markdownRoot).not.toBeNull();
    expect(cardsContainer).not.toBeNull();
    expect(markdownRoot!.contains(cardsContainer!)).toBe(false);
    expect(markdownRoot!.nextElementSibling).toBe(cardsContainer);
    expect(cardsContainer!.closest("p, a, li, span, .chat-markdown")).toBeNull();
    for (const card of cards) {
      expect(card.closest("p, a, li, span, .chat-markdown")).toBeNull();
    }

    // Card 1 auto-expanded (default height 540px, embed: true); Card 2 collapsed by default.
    const firstCard = cards[0]!;
    const secondCard = cards[1]!;
    expect(firstCard.getAttribute("data-archify-card-expanded")).toBe("true");
    expect(secondCard.getAttribute("data-archify-card-expanded")).toBe("false");
    expect(firstCard.textContent).toContain("核心服务拓扑");
    expect(firstCard.textContent).toContain("架构图");
    expect(firstCard.textContent).toContain("含蓝图");
    expect(secondCard.textContent).toContain("发布流水线");
    expect(secondCard.textContent).toContain("流程图");
    expect(secondCard.textContent).toContain("弱配对蓝图");

    const firstBody = firstCard.querySelector<HTMLElement>("[data-archify-card-body='true']");
    expect(firstBody?.style.height).toBe("540px");

    await vi.waitFor(() => {
      const iframes = firstCard.querySelectorAll<HTMLIFrameElement>("iframe");
      expect(iframes).toHaveLength(1);
      expect(iframes[0]!.getAttribute("sandbox")).toBe(
        "allow-scripts allow-downloads allow-modals",
      );
      expect(iframes[0]!.getAttribute("sandbox")).not.toContain("allow-same-origin");
    });
    expect(secondCard.querySelectorAll("iframe")).toHaveLength(0);
    expect(viewRequests).toEqual([{ path: "/ws/multi/t3code/.archify/system.html", embed: true }]);

    // Click "展开" on card 2 -> mounts its iframe on demand.
    const expandButton = [...secondCard.querySelectorAll("button")].find((btn) =>
      btn.textContent?.includes("展开"),
    );
    expect(expandButton).toBeDefined();
    await act(async () => {
      expandButton!.click();
    });
    await vi.waitFor(() => {
      expect(secondCard.getAttribute("data-archify-card-expanded")).toBe("true");
      expect(secondCard.querySelectorAll("iframe")).toHaveLength(1);
    });
    expect(viewRequests).toEqual([
      { path: "/ws/multi/t3code/.archify/system.html", embed: true },
      { path: "/ws/multi/t3code/.archify/deploy.htm", embed: true },
    ]);
  });

  it("renders zero cards for plain non-Archify HTML links", async () => {
    using _env = setupTestEnv();
    const threadRef = scopeThreadRef(LOCAL_ENV_ID, ThreadId.make("thread-plain-html"));
    let probeCount = 0;

    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/workbench/health")) {
        return jsonResponse({
          ok: true,
          pid: 100,
          uptimeMs: 100,
          localEnvironmentId: LOCAL_ENV_ID,
        });
      }
      if (url.includes("/api/workbench/archify/probe")) {
        probeCount += 1;
        const body = JSON.parse(String(init?.body ?? "{}")) as { paths: string[] };
        return jsonResponse({
          items: body.paths.map((p) => ({ path: p, isArchify: false })),
        });
      }
      return jsonResponse({ error: { code: "not_found", message: url } }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    await using screen = await render(
      <ToastProvider>
        <ChatMarkdown
          cwd="/ws/repo"
          threadRef={threadRef}
          text="普通网页产物：[Coverage Report](coverage/index.html)"
          isStreaming={false}
        />
      </ToastProvider>,
    );

    await vi.waitFor(() => expect(probeCount).toBe(1));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.container.querySelector("[data-archify-message-cards='true']")).toBeNull();
    expect(screen.container.querySelectorAll("iframe")).toHaveLength(0);
  });

  it("supports toolbar actions (fullscreen dialog open/close with embed=false, saveArchifyToLibrary, openFile in right panel), height resizing, and inline bridge events", async () => {
    using _env = setupTestEnv();
    const threadRef = scopeThreadRef(LOCAL_ENV_ID, ThreadId.make("thread-actions-1"));
    const draftKey = composerTargetKey(threadRef);
    const savePayloads: Array<Record<string, unknown>> = [];
    const viewRequests: Array<{ path: string; embed?: boolean | undefined }> = [];
    let readyCount = 0;

    const onWindowMessage = (event: MessageEvent) => {
      const data = event.data as Record<string, unknown> | null;
      if (data && typeof data === "object" && data.type === "test-echo:ready") {
        readyCount += 1;
      }
    };
    window.addEventListener("message", onWindowMessage);

    const openFileSpy = vi.spyOn(useRightPanelStore.getState(), "openFile");

    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/workbench/health")) {
        return jsonResponse({
          ok: true,
          pid: 100,
          uptimeMs: 100,
          localEnvironmentId: LOCAL_ENV_ID,
        });
      }
      if (url.includes("/api/workbench/archify/probe")) {
        return jsonResponse({
          items: [
            {
              path: "/ws/multi/t3code/.archify/explainer.html",
              resolvedPath: "/ws/multi/t3code/.archify/explainer.html",
              isArchify: true,
              kind: "explainer",
              title: "网关改造说明页",
              diagramType: "explainer",
              hasBlueprint: true,
              blueprintPath: "/ws/multi/t3code/.archify/explainer.archify.md",
              blueprintPairing: "verified",
              hasSourceEvidence: true,
            },
          ],
        });
      }
      if (url.includes("/api/workbench/archify/view")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          path: string;
          bridgeToken: string;
          embed?: boolean;
        };
        viewRequests.push({ path: body.path, embed: body.embed });
        return jsonResponse({
          html: buildBridgedMockHtml(body.bridgeToken, "网关改造说明页", "explainer"),
          kind: "explainer",
          title: "网关改造说明页",
          diagramType: "explainer",
          hasSourceEvidence: true,
          hasBlueprint: true,
          blueprintPath: "/ws/multi/t3code/.archify/explainer.archify.md",
          blueprintPairing: "verified",
          repoRoot: "/ws/multi/t3code",
          repoMatched: true,
          revisionDrift: false,
          headSha: "111",
          evidenceRevision: "111",
          sizeBytes: 2048,
          mtimeMs: 1_760_000_000_000,
        });
      }
      if (url.includes("/api/workbench/library/archify/save")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        savePayloads.push(body);
        return jsonResponse({
          entry: {
            path: "架构图/网关改造说明页.archify.html",
            name: "网关改造说明页.archify.html",
            folder: "架构图",
            extension: ".html",
            mediaType: "text",
            mimeType: "text/html",
            sizeBytes: 2048,
            updatedAt: 1_760_000_000_000,
            archify: { isArchify: true, kind: "explainer", hasBlueprint: true },
          },
          hasBlueprint: true,
          blueprintPairing: "verified",
        });
      }
      return jsonResponse({ error: { code: "not_found", message: url } }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    try {
      await using screen = await render(
        <ToastProvider>
          <ChatMarkdown
            cwd="/ws/multi"
            threadRef={threadRef}
            text="请审阅说明页：[网关说明](t3code/.archify/explainer.html)"
            isStreaming={false}
          />
        </ToastProvider>,
      );

      const card = await vi.waitFor(() => {
        const el = screen.container.querySelector<HTMLElement>(
          "[data-archify-message-card='true']",
        );
        expect(el).not.toBeNull();
        return el!;
      });
      expect(card.textContent).toContain("说明页");
      expect(card.textContent).toContain("含蓝图");

      const iframe = await vi.waitFor(() => {
        const el = card.querySelector<HTMLIFrameElement>("iframe");
        expect(el).not.toBeNull();
        expect(readyCount).toBeGreaterThanOrEqual(1);
        return el!;
      });

      // 1) Inline bridge: open-source jumps to right panel with multi-repo relative path; ask-node writes draft chip.
      iframe.contentWindow!.postMessage(
        {
          type: "test-cmd:post",
          payload: {
            type: "t3-archify:open-source",
            path: "apps/web/src/App.tsx",
            line: 18,
          },
        },
        "*",
      );
      await vi.waitFor(() => {
        expect(openFileSpy).toHaveBeenCalledWith(threadRef, "t3code/apps/web/src/App.tsx", 18);
      });

      iframe.contentWindow!.postMessage(
        {
          type: "test-cmd:post",
          payload: {
            type: "t3-archify:ask-node",
            nodeId: "gateway",
            nodeLabel: "API 网关",
            explanation: "统一流量入口",
            sources: [{ path: "apps/web/src/App.tsx", line: 18 }],
            incoming: ["Browser"],
            outgoing: ["Sidecar"],
            diagramTitle: "网关改造说明页",
          },
        },
        "*",
      );
      await vi.waitFor(() => {
        const chips = useWorkbenchMentionStore.getState().getMentions(draftKey);
        expect(chips).toHaveLength(1);
        expect(chips[0]?.sourceId).toBe("archify-node");
        expect(chips[0]?.label).toContain("API 网关");
      });

      // 2) Right panel open button calls openFile with workspace-relative HTML path.
      openFileSpy.mockClear();
      const openPanelBtn = [...card.querySelectorAll("button")].find((btn) =>
        btn.textContent?.includes("右侧打开"),
      );
      expect(openPanelBtn).toBeDefined();
      await act(async () => {
        openPanelBtn!.click();
      });
      expect(openFileSpy).toHaveBeenCalledTimes(1);
      expect(openFileSpy).toHaveBeenCalledWith(threadRef, "t3code/.archify/explainer.html");
      const panelState = useRightPanelStore.getState().byThreadKey[scopedThreadKey(threadRef)];
      expect(
        panelState?.surfaces.some(
          (s) => s.kind === "file" && s.relativePath === "t3code/.archify/explainer.html",
        ),
      ).toBe(true);

      // 3) Save to library calls saveArchifyToLibrary with resolvedPath, blueprintPath, and name, switches to "已存入", and toasts.
      const saveBtn = [...card.querySelectorAll("button")].find((btn) =>
        btn.textContent?.includes("存入资料库"),
      );
      expect(saveBtn).toBeDefined();
      await act(async () => {
        saveBtn!.click();
      });
      await vi.waitFor(() => {
        expect(savePayloads).toHaveLength(1);
        expect(saveBtn!.textContent).toContain("已存入");
        expect(document.body.textContent).toContain("已存入本地资料库（含 JSON 蓝图）");
      });
      expect(savePayloads[0]).toEqual({
        environmentId: LOCAL_ENV_ID,
        threadId: threadRef.threadId,
        htmlPath: "/ws/multi/t3code/.archify/explainer.html",
        blueprintPath: "/ws/multi/t3code/.archify/explainer.archify.md",
        name: "网关改造说明页",
      });

      // 4) Fullscreen button opens ArchifyViewerDialog (embed: false) and closes via Escape.
      const fullscreenBtn = [...card.querySelectorAll("button")].find((btn) =>
        btn.textContent?.includes("全屏查看"),
      );
      expect(fullscreenBtn).toBeDefined();
      await act(async () => {
        fullscreenBtn!.click();
      });
      await vi.waitFor(() => {
        expect(
          document.body.querySelector('div[role="dialog"][aria-label*="网关改造说明页"]'),
        ).not.toBeNull();
        expect(
          viewRequests.some(
            (req) => req.path === "/ws/multi/t3code/.archify/explainer.html" && req.embed === false,
          ),
        ).toBe(true);
      });

      await userEvent.keyboard("{Escape}");
      await vi.waitFor(() => {
        expect(
          document.body.querySelector('div[role="dialog"][aria-label*="网关改造说明页"]'),
        ).toBeNull();
      });

      // Re-open fullscreen and close via explicit close button.
      await act(async () => {
        fullscreenBtn!.click();
      });
      const closeBtn = await vi.waitFor(() => {
        const el = document.body.querySelector<HTMLButtonElement>(
          'button[aria-label="关闭全屏架构图"]',
        );
        expect(el).not.toBeNull();
        return el!;
      });
      await act(async () => {
        closeBtn.click();
      });
      await vi.waitFor(() => {
        expect(
          document.body.querySelector('div[role="dialog"][aria-label*="网关改造说明页"]'),
        ).toBeNull();
      });

      // 5) Resize handle adjusts card height via pointer drag and keyboard within [320, 900].
      const resizeHandle = card.querySelector<HTMLElement>(
        "[data-archify-card-resize-handle='true']",
      );
      const cardBody = card.querySelector<HTMLElement>("[data-archify-card-body='true']");
      expect(resizeHandle).not.toBeNull();
      expect(cardBody?.style.height).toBe("540px");

      await act(async () => {
        resizeHandle!.dispatchEvent(
          new PointerEvent("pointerdown", { button: 0, clientY: 500, pointerId: 1, bubbles: true }),
        );
        window.dispatchEvent(new PointerEvent("pointermove", { clientY: 620, pointerId: 1 }));
        window.dispatchEvent(new PointerEvent("pointerup", { clientY: 620, pointerId: 1 }));
      });
      expect(cardBody?.style.height).toBe("660px");

      await act(async () => {
        resizeHandle!.focus();
        resizeHandle!.dispatchEvent(
          new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
        );
      });
      expect(cardBody?.style.height).toBe("700px");

      await act(async () => {
        resizeHandle!.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
      });
      expect(cardBody?.style.height).toBe("320px");

      await act(async () => {
        resizeHandle!.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
      });
      expect(cardBody?.style.height).toBe("900px");
    } finally {
      window.removeEventListener("message", onWindowMessage);
    }
  });

  it("defers ArchifyViewer mounting until IntersectionObserver reports intersecting, and falls back immediately when IntersectionObserver is unavailable", async () => {
    using _env = setupTestEnv();
    const threadRef = scopeThreadRef(LOCAL_ENV_ID, ThreadId.make("thread-lazy-1"));
    let viewFetchCount = 0;

    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/workbench/archify/probe")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { paths: string[] };
        return jsonResponse({
          items: body.paths.map((p) => ({
            path: p,
            resolvedPath: p,
            isArchify: true,
            kind: "diagram",
            title: "延迟挂载架构图",
            diagramType: "architecture",
          })),
        });
      }
      if (url.includes("/api/workbench/archify/view")) {
        viewFetchCount += 1;
        const body = JSON.parse(String(init?.body ?? "{}")) as { bridgeToken: string };
        return jsonResponse({
          html: buildBridgedMockHtml(body.bridgeToken, "延迟挂载架构图"),
          kind: "diagram",
          title: "延迟挂载架构图",
          diagramType: "architecture",
          hasSourceEvidence: false,
          hasBlueprint: false,
          blueprintPath: null,
          blueprintPairing: null,
          repoRoot: null,
          repoMatched: false,
          revisionDrift: false,
          headSha: null,
          evidenceRevision: null,
          sizeBytes: 1024,
          mtimeMs: 1_760_000_000_000,
        });
      }
      return jsonResponse({ error: { code: "not_found", message: url } }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    // Part A: IntersectionObserver initially not intersecting -> placeholder shown, no iframe/view fetch.
    let triggerIntersect: ((isIntersecting: boolean) => void) | null = null;
    let observedRootMargin: string | undefined;
    class MockIntersectionObserver implements IntersectionObserver {
      readonly root = null;
      readonly rootMargin: string;
      readonly scrollMargin = "0px";
      readonly thresholds = [0];
      private readonly callback: IntersectionObserverCallback;
      private target: Element | null = null;

      constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
        this.callback = callback;
        this.rootMargin = options?.rootMargin ?? "0px";
        observedRootMargin = this.rootMargin;
      }

      observe(target: Element) {
        this.target = target;
        triggerIntersect = (isIntersecting: boolean) => {
          this.callback(
            [
              {
                boundingClientRect: target.getBoundingClientRect(),
                intersectionRatio: isIntersecting ? 1 : 0,
                intersectionRect: target.getBoundingClientRect(),
                isIntersecting,
                rootBounds: null,
                target,
                time: 1_760_000_000_000,
              },
            ],
            this,
          );
        };
      }

      unobserve() {}
      disconnect() {
        this.target = null;
      }
      takeRecords(): IntersectionObserverEntry[] {
        return this.target ? [] : [];
      }
    }
    vi.stubGlobal("IntersectionObserver", MockIntersectionObserver);

    {
      await using screen = await render(
        <ToastProvider>
          <ArchifyMessageCards
            environmentId={LOCAL_ENV_ID}
            threadRef={threadRef}
            cwd="/ws/repo"
            paths={["/ws/repo/.archify/lazy.html"]}
          />
        </ToastProvider>,
      );

      await vi.waitFor(() => {
        expect(
          screen.container.querySelector("[data-archify-card-lazy-placeholder='true']"),
        ).not.toBeNull();
      });
      expect(observedRootMargin).toBe("200px");
      expect(viewFetchCount).toBe(0);
      expect(screen.container.querySelectorAll("iframe")).toHaveLength(0);

      await act(async () => {
        triggerIntersect?.(true);
      });

      await vi.waitFor(() => {
        expect(viewFetchCount).toBe(1);
        expect(screen.container.querySelectorAll("iframe")).toHaveLength(1);
      });
    }

    // Part B: When IntersectionObserver is unavailable, falls back immediately without waiting.
    vi.stubGlobal("IntersectionObserver", undefined);
    viewFetchCount = 0;

    await using fallbackScreen = await render(
      <ToastProvider>
        <ArchifyMessageCards
          environmentId={LOCAL_ENV_ID}
          threadRef={threadRef}
          cwd="/ws/repo"
          paths={["/ws/repo/.archify/fallback.html"]}
        />
      </ToastProvider>,
    );

    await vi.waitFor(() => {
      expect(viewFetchCount).toBe(1);
      expect(fallbackScreen.container.querySelectorAll("iframe")).toHaveLength(1);
    });
  });
});
