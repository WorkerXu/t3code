import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { ToastProvider } from "../../components/ui/toast";
import { setAppearanceMode } from "../../hooks/useTheme";
import { useRightPanelStore } from "../../rightPanelStore";
import { resetWorkbenchHealthCache } from "../skill-search/api";
import { renderCustomUserMessageContextChip } from "../hindsight-project/KnowledgeContextChip";
import { buildArchifyContextRecords } from "../workbench-mentions/archifyContextRecords";
import { WorkbenchMentionChips } from "../workbench-mentions/WorkbenchMentionChips";
import { useWorkbenchMentionStore } from "../workbench-mentions/workbenchMentionStore";
import { ArchifyViewer } from "./ArchifyViewer";
import { ArchifyViewerDialog } from "./ArchifyViewerDialog";
import {
  FilePreviewArchifySurface,
  FilePreviewArchifyToolbarActions,
  useFilePreviewArchifyState,
} from "./FilePreviewArchifyControls";
import { invalidateArchifyProbeCache } from "./probeBatcher";

const ARCHIFY_STAGE0_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src blob:; connect-src 'none'; object-src 'none'; base-uri 'none';";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function buildBridgedMockHtml(bridgeToken: string, title = "System Architecture"): string {
  const safeToken = JSON.stringify(bridgeToken)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026");
  const safeTitle = JSON.stringify(title)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026");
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
      window.addEventListener("message", function (event) {
        const msg = event.data;
        if (!msg || typeof msg !== "object") return;
        if (msg.type === "t3-archify:set-theme" && msg.token === TOKEN) {
          document.documentElement.setAttribute("data-theme", msg.theme);
          window.parent.postMessage({ type: "test-echo:theme", theme: msg.theme, token: msg.token }, "*");
          return;
        }
        if (msg.type === "test-cmd:post") {
          window.parent.postMessage(Object.assign({}, msg.payload, { token: msg.overrideToken ?? TOKEN }), "*");
          return;
        }
        if (msg.type === "test-cmd:self-navigate") {
          window.location.href = "about:blank";
        }
      });
      window.parent.postMessage({
        type: "t3-archify:ready",
        token: TOKEN,
        kind: "diagram",
        title: TITLE,
        nodeCount: 3,
        hasSourceEvidence: true,
      }, "*");
      window.parent.postMessage({ type: "test-echo:ready", title: TITLE }, "*");
    })();
  </script>
</body>
</html>`;
}

function FilePreviewEnhancementHarness({
  environmentId,
  threadId,
  filePath,
  cwd,
  revisionKey,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly filePath: string;
  readonly cwd: string;
  readonly revisionKey: string;
}) {
  const threadRef = scopeThreadRef(environmentId, threadId);
  const archify = useFilePreviewArchifyState({
    environmentId,
    threadId,
    filePath,
    enabled: true,
    revisionKey,
  });

  return (
    <div className="flex h-[560px] flex-col">
      <div className="flex items-center gap-2 border-b p-2">
        <FilePreviewArchifyToolbarActions
          environmentId={environmentId}
          threadId={threadId}
          filePath={filePath}
          probeItem={archify.probeItem}
          enhancedMode={archify.enhancedMode}
          onToggleEnhanced={archify.setEnhancedMode}
        />
      </div>
      <div className="flex min-h-0 flex-1 flex-col">
        {archify.enhancedMode ? (
          <FilePreviewArchifySurface
            environmentId={environmentId}
            filePath={filePath}
            threadRef={threadRef}
            composerDraftTarget={threadRef}
            cwd={cwd}
            revisionKey={revisionKey}
          />
        ) : (
          <div data-native-preview="true">Native Preview</div>
        )}
      </div>
    </div>
  );
}

function setupArchifyTestEnv() {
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

describe("ArchifyViewer", () => {
  it("handles open-source with multi-repo path mapping, ask-node merging, theme sync, and https-only open-external inside a real sandboxed srcDoc iframe", async () => {
    using _env = setupArchifyTestEnv();
    const environmentId = EnvironmentId.make("env-local");
    const threadId = ThreadId.make("thread-archify-1");
    const threadRef = scopeThreadRef(environmentId, threadId);
    const draftKey = scopedThreadKey(threadRef);
    const onOpenSourceHandled = vi.fn();
    const onAskNodeHandled = vi.fn();

    const receivedEchoThemes: string[] = [];
    let readyCount = 0;
    const onWindowMessage = (event: MessageEvent) => {
      const data = event.data as Record<string, unknown> | null;
      if (!data || typeof data !== "object") return;
      if (data.type === "test-echo:ready") readyCount += 1;
      if (data.type === "test-echo:theme" && typeof data.theme === "string") {
        receivedEchoThemes.push(data.theme);
      }
    };
    window.addEventListener("message", onWindowMessage);

    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/workbench/archify/view")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          bridgeToken: string;
          embed?: boolean;
        };
        return jsonResponse({
          html: buildBridgedMockHtml(body.bridgeToken, "Auth Service Topology"),
          kind: "diagram",
          title: "Auth Service Topology",
          diagramType: "architecture",
          hasSourceEvidence: true,
          hasBlueprint: true,
          blueprintPath: "/ws/multi/t3code/.archify/candidate.json",
          blueprintPairing: "verified",
          repoRoot: "/ws/multi/t3code",
          repoMatched: true,
          revisionDrift: true,
          headSha: "1111111",
          evidenceRevision: "0000000",
          sizeBytes: 2048,
          mtimeMs: 1760000000000,
        });
      }
      return jsonResponse({ error: { code: "not_found", message: url } }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    try {
      await using _screen = await render(
        <ToastProvider>
          <div className="h-[520px] w-[720px]">
            <ArchifyViewer
              environmentId={environmentId}
              source="workspace"
              path="/ws/multi/t3code/.archify/auth.html"
              threadRef={threadRef}
              draftKey={draftKey}
              threadCwd="/ws/multi"
              embed={false}
              onOpenSourceHandled={onOpenSourceHandled}
              onAskNodeHandled={onAskNodeHandled}
            />
          </div>
        </ToastProvider>,
      );

      const iframe = await vi.waitFor(() => {
        const el = document.querySelector<HTMLIFrameElement>("iframe");
        expect(el).not.toBeNull();
        expect(readyCount).toBeGreaterThanOrEqual(1);
        return el!;
      });

      // Strict sandbox verification: NEVER allow-same-origin
      expect(iframe.getAttribute("sandbox")).toBe("allow-scripts allow-downloads allow-modals");
      expect(iframe.getAttribute("sandbox")).not.toContain("allow-same-origin");
      expect(iframe.getAttribute("allow")).toBe("clipboard-write");
      expect(iframe.contentDocument).toBeNull();

      // Initial theme sync received by sandboxed iframe
      await vi.waitFor(() => expect(receivedEchoThemes).toContain("dark"));

      // Live theme toggle forwards t3-archify:set-theme to iframe
      await act(async () => {
        setAppearanceMode("light");
      });
      await vi.waitFor(() => expect(receivedEchoThemes).toContain("light"));

      // 1) open-source resolves multi-repo path relative to threadCwd and opens right panel + drift toast
      iframe.contentWindow!.postMessage(
        {
          type: "test-cmd:post",
          payload: {
            type: "t3-archify:open-source",
            path: "apps/web/src/App.tsx",
            line: 42,
            nodeId: "auth-gateway",
            nodeLabel: "Auth Gateway",
          },
        },
        "*",
      );

      await vi.waitFor(() => {
        expect(onOpenSourceHandled).toHaveBeenCalledTimes(1);
        const panel = useRightPanelStore.getState().byThreadKey[scopedThreadKey(threadRef)];
        const fileSurface = panel?.surfaces.find((s) => s.kind === "file");
        expect(fileSurface).toMatchObject({
          kind: "file",
          relativePath: "t3code/apps/web/src/App.tsx",
          revealLine: 42,
        });
      });
      await vi.waitFor(() =>
        expect(document.body.textContent).toContain("当前代码与出图版本有差异，行号可能已偏移"),
      );

      // 2) ask-node merges multiple nodes from same diagram into 1 chip and deduplicates nodeId
      iframe.contentWindow!.postMessage(
        {
          type: "test-cmd:post",
          payload: {
            type: "t3-archify:ask-node",
            nodeId: "auth-gateway",
            nodeLabel: "Auth Gateway",
            explanation: "Handles OAuth and session validation.",
            sources: [{ path: "apps/web/src/auth.ts", line: 12 }],
            incoming: ["Client"],
            outgoing: ["Token Store"],
            diagramTitle: "Auth Service Topology",
          },
        },
        "*",
      );
      await vi.waitFor(() =>
        expect(useWorkbenchMentionStore.getState().getMentions(draftKey)).toHaveLength(1),
      );

      iframe.contentWindow!.postMessage(
        {
          type: "test-cmd:post",
          payload: {
            type: "t3-archify:ask-node",
            nodeId: "token-store",
            nodeLabel: "Token Store",
            explanation: "Persists rotating refresh tokens.",
            sources: [{ path: "apps/server/src/tokens.ts", line: 88 }],
            incoming: ["Auth Gateway"],
            outgoing: ["SQLite"],
            diagramTitle: "Auth Service Topology",
          },
        },
        "*",
      );
      await vi.waitFor(() => {
        const chips = useWorkbenchMentionStore.getState().getMentions(draftKey);
        expect(chips).toHaveLength(1);
        expect(chips[0]?.label).toBe("架构节点 · Auth Gateway (2个)");
        expect(chips[0]?.inlineArchify?.kind).toBe("nodes");
        if (chips[0]?.inlineArchify?.kind === "nodes") {
          expect(chips[0].inlineArchify.nodes.map((n) => n.nodeId)).toEqual([
            "auth-gateway",
            "token-store",
          ]);
        }
      });
      expect(onAskNodeHandled).toHaveBeenCalledTimes(2);

      // 3) open-external blocks non-https URLs and wrong tokens, allows https://
      iframe.contentWindow!.postMessage(
        {
          type: "test-cmd:post",
          payload: { type: "t3-archify:open-external", href: "javascript:alert(1)" },
        },
        "*",
      );
      iframe.contentWindow!.postMessage(
        {
          type: "test-cmd:post",
          payload: { type: "t3-archify:open-external", href: "http://insecure.example.com" },
        },
        "*",
      );
      iframe.contentWindow!.postMessage(
        {
          type: "test-cmd:post",
          overrideToken: "00000000-0000-0000-0000-000000000000",
          payload: { type: "t3-archify:open-external", href: "https://evil.example.com" },
        },
        "*",
      );
      iframe.contentWindow!.postMessage(
        {
          type: "test-cmd:post",
          payload: { type: "t3-archify:open-external", href: "https://github.com/tt-a1i/archify" },
        },
        "*",
      );

      await vi.waitFor(() => expect(openSpy).toHaveBeenCalledTimes(1));
      expect(openSpy).toHaveBeenCalledWith(
        "https://github.com/tt-a1i/archify",
        "_blank",
        "noopener,noreferrer",
      );
    } finally {
      window.removeEventListener("message", onWindowMessage);
    }
  });

  it("remounts srcDoc and displays an error toast when the iframe attempts self-navigation", async () => {
    using _env = setupArchifyTestEnv();
    const environmentId = EnvironmentId.make("env-local");
    let readyCount = 0;
    const onWindowMessage = (event: MessageEvent) => {
      const data = event.data as Record<string, unknown> | null;
      if (data && typeof data === "object" && data.type === "test-echo:ready") {
        readyCount += 1;
      }
    };
    window.addEventListener("message", onWindowMessage);

    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/workbench/archify/view")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { bridgeToken: string };
        return jsonResponse({
          html: buildBridgedMockHtml(body.bridgeToken, "Guard Test Diagram"),
          kind: "diagram",
          title: "Guard Test Diagram",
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
          mtimeMs: 1760000000000,
        });
      }
      return jsonResponse({ error: { code: "not_found", message: url } }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    try {
      await using _screen = await render(
        <ToastProvider>
          <div className="h-[420px] w-[640px]">
            <ArchifyViewer
              environmentId={environmentId}
              source="library"
              path="架构图/guard-test.archify.html"
              embed={false}
            />
          </div>
        </ToastProvider>,
      );

      const initialIframe = await vi.waitFor(() => {
        const el = document.querySelector<HTMLIFrameElement>("iframe");
        expect(el).not.toBeNull();
        expect(readyCount).toBe(1);
        return el!;
      });

      // Trigger self-navigation inside the sandboxed srcDoc iframe
      initialIframe.contentWindow!.postMessage({ type: "test-cmd:self-navigate" }, "*");

      await vi.waitFor(() => {
        const wrapper = document.querySelector<HTMLElement>("[data-archify-viewer-state='ready']");
        expect(wrapper?.getAttribute("data-archify-viewer-remount")).toBe("1");
        expect(document.body.textContent).toContain("已拦截架构图异常页面跳转");
        expect(readyCount).toBeGreaterThanOrEqual(2);
      });
    } finally {
      window.removeEventListener("message", onWindowMessage);
    }
  });

  it("closes ArchifyViewerDialog on Escape and supports library save + interactive enhancement toggle in FilePreviewArchifyControls", async () => {
    using _env = setupArchifyTestEnv();
    const environmentId = EnvironmentId.make("env-local");
    const threadId = ThreadId.make("thread-preview-1");
    const savePayloads: Array<Record<string, unknown>> = [];

    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/workbench/health")) {
        return jsonResponse({ ok: true, pid: 100, uptimeMs: 100, localEnvironmentId: "env-local" });
      }
      if (url.includes("/api/workbench/archify/probe")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { paths: string[] };
        return jsonResponse({
          items: body.paths.map((p) => ({
            path: p,
            resolvedPath: p,
            isArchify: true,
            kind: "diagram",
            title: "Preview Archify",
            hasBlueprint: true,
            blueprintPath: "/ws/repo/.archify/candidate.json",
            blueprintPairing: "verified",
          })),
        });
      }
      if (url.includes("/api/workbench/archify/view")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { bridgeToken: string };
        return jsonResponse({
          html: buildBridgedMockHtml(body.bridgeToken, "Preview Archify"),
          kind: "diagram",
          title: "Preview Archify",
          diagramType: "architecture",
          hasSourceEvidence: true,
          hasBlueprint: true,
          blueprintPath: "/ws/repo/.archify/candidate.json",
          blueprintPairing: "verified",
          repoRoot: "/ws/repo",
          repoMatched: true,
          revisionDrift: false,
          headSha: "aaa",
          evidenceRevision: "aaa",
          sizeBytes: 1024,
          mtimeMs: 1760000000000,
        });
      }
      if (url.includes("/api/workbench/library/archify/save")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        savePayloads.push(body);
        return jsonResponse({
          entry: {
            path: "架构图/preview.archify.html",
            name: "preview.archify.html",
            folder: "架构图",
            extension: ".html",
            mediaType: "text",
            mimeType: "text/html",
            sizeBytes: 1024,
            updatedAt: 1760000000000,
            archify: { isArchify: true, kind: "diagram", hasBlueprint: true },
          },
          hasBlueprint: true,
          blueprintPairing: "verified",
        });
      }
      return jsonResponse({ error: { code: "not_found", message: url } }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    // Part A: FilePreviewArchifyControls defaults to interactive ArchifyViewer for verified Archify HTML,
    // allows toggling back to native preview, and saves to library
    await using _previewScreen = await render(
      <ToastProvider>
        <FilePreviewEnhancementHarness
          environmentId={environmentId}
          threadId={threadId}
          filePath="/ws/repo/docs/arch.html"
          cwd="/ws/repo"
          revisionKey="rev-1"
        />
      </ToastProvider>,
    );

    const enhanceButton = await vi.waitFor(() => {
      const btn = [...document.querySelectorAll("button")].find((candidate) =>
        candidate.textContent?.includes("交互增强"),
      );
      expect(btn).toBeDefined();
      return btn!;
    });
    await vi.waitFor(() => {
      expect(
        document.querySelector("iframe[sandbox='allow-scripts allow-downloads allow-modals']"),
      ).not.toBeNull();
    });

    await act(async () => {
      enhanceButton.click();
    });
    await vi.waitFor(() => {
      expect(document.querySelector("[data-native-preview='true']")).not.toBeNull();
    });

    await act(async () => {
      enhanceButton.click();
    });
    await vi.waitFor(() => {
      expect(
        document.querySelector("iframe[sandbox='allow-scripts allow-downloads allow-modals']"),
      ).not.toBeNull();
    });

    const saveButton = [...document.querySelectorAll("button")].find((candidate) =>
      candidate.textContent?.includes("存入资料库"),
    );
    expect(saveButton).toBeDefined();
    await act(async () => {
      saveButton!.click();
    });
    await vi.waitFor(() => {
      expect(savePayloads).toHaveLength(1);
      expect(document.body.textContent).toContain("已存入本地资料库（含 JSON 蓝图）");
    });

    // Part B: ArchifyViewerDialog closes cleanly on Escape
    const onClose = vi.fn();
    await using _dialogScreen = await render(
      <ToastProvider>
        <ArchifyViewerDialog
          open
          onClose={onClose}
          environmentId={environmentId}
          source="library"
          path="架构图/preview.archify.html"
          title="Fullscreen Archify"
        />
      </ToastProvider>,
    );
    await vi.waitFor(() =>
      expect(
        document.body.querySelector('div[role="dialog"][aria-label*="Preview Archify"]'),
      ).not.toBeNull(),
    );
    await userEvent.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("falls back to clipboard copy + external link toast action for open-source and copies node markdown for ask-node in library mode", async () => {
    using _env = setupArchifyTestEnv();
    const environmentId = EnvironmentId.make("env-local");
    let readyCount = 0;
    const onWindowMessage = (event: MessageEvent) => {
      const data = event.data as Record<string, unknown> | null;
      if (data && typeof data === "object" && data.type === "test-echo:ready") {
        readyCount += 1;
      }
    };
    window.addEventListener("message", onWindowMessage);

    const copiedTexts: string[] = [];
    const writeTextMock = vi.fn(async (text: string) => {
      copiedTexts.push(text);
    });
    vi.stubGlobal("navigator", {
      ...navigator,
      clipboard: { writeText: writeTextMock },
    });
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);

    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/workbench/archify/view")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { bridgeToken: string };
        return jsonResponse({
          html: buildBridgedMockHtml(body.bridgeToken, "Library Diagram"),
          kind: "diagram",
          title: "Library Diagram",
          diagramType: "architecture",
          hasSourceEvidence: true,
          hasBlueprint: true,
          blueprintPath: null,
          blueprintPairing: null,
          repoRoot: null,
          repoMatched: false,
          revisionDrift: false,
          headSha: null,
          evidenceRevision: null,
          sizeBytes: 1024,
          mtimeMs: 1760000000000,
        });
      }
      return jsonResponse({ error: { code: "not_found", message: url } }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    try {
      await using _screen = await render(
        <ToastProvider>
          <div className="h-[420px] w-[640px]">
            <ArchifyViewer
              environmentId={environmentId}
              source="library"
              path="架构图/lib.archify.html"
              embed={false}
            />
          </div>
        </ToastProvider>,
      );

      const iframe = await vi.waitFor(() => {
        const el = document.querySelector<HTMLIFrameElement>("iframe");
        expect(el).not.toBeNull();
        expect(readyCount).toBe(1);
        return el!;
      });

      iframe.contentWindow!.postMessage(
        {
          type: "test-cmd:post",
          payload: {
            type: "t3-archify:open-source",
            path: "src/server.ts",
            line: 77,
            href: "https://github.com/org/repo/blob/main/src/server.ts#L77",
          },
        },
        "*",
      );

      await vi.waitFor(() => {
        expect(copiedTexts).toContain("src/server.ts:77");
        expect(document.body.textContent).toContain("已复制源码路径");
      });
      const openLinkAction = [...document.querySelectorAll("button")].find((btn) =>
        btn.textContent?.includes("打开外链"),
      );
      expect(openLinkAction).toBeDefined();
      await act(async () => {
        openLinkAction!.click();
      });
      expect(openSpy).toHaveBeenCalledWith(
        "https://github.com/org/repo/blob/main/src/server.ts#L77",
        "_blank",
        "noopener,noreferrer",
      );

      iframe.contentWindow!.postMessage(
        {
          type: "test-cmd:post",
          payload: {
            type: "t3-archify:ask-node",
            nodeId: "worker",
            nodeLabel: "Sync Worker",
            explanation: "Runs background sync jobs.",
            sources: [{ path: "src/worker.ts", line: 10 }],
            incoming: ["Queue"],
            outgoing: ["DB"],
            diagramTitle: "Library Diagram",
          },
        },
        "*",
      );

      await vi.waitFor(() => {
        expect(document.body.textContent).toContain("已复制节点上下文，可直接粘贴到对话提问");
        expect(
          copiedTexts.some(
            (text) => text.includes("Sync Worker") && text.includes("src/worker.ts:10"),
          ),
        ).toBe(true);
      });
    } finally {
      window.removeEventListener("message", onWindowMessage);
    }
  });

  it("renders archify-node and archify-diff chips in composer and opens detail popovers on message bubbles", async () => {
    using _env = setupArchifyTestEnv();
    const draftKey = "draft:archify-chips-ui";

    useWorkbenchMentionStore.getState().upsertArchifyNodeMention(draftKey, {
      diagramKey: "workspace:/repo/arch.html",
      diagramTitle: "Core Pipeline",
      diagramPath: "/repo/arch.html",
      node: {
        nodeId: "router",
        nodeLabel: "HTTP Router",
        explanation: "Dispatches requests to handlers.",
        sources: [{ path: "apps/server/src/http.ts", line: 84 }],
        incoming: ["Client"],
        outgoing: ["Handler"],
      },
    });
    useWorkbenchMentionStore.getState().addMention(draftKey, {
      sourceId: "archify-diff",
      itemId: "archify-diff:t3code:branch",
      label: "架构 Diff · t3code",
      inlineArchify: {
        kind: "diff",
        repoPath: "/repo/t3code",
        repoName: "t3code",
        diffKind: "branch",
        branchName: "feat/archify",
        headSha: "abc1234",
        baseRef: "main",
        mergeBaseSha: "def5678",
        hasOriginRemote: true,
        recommendedSkill: "archify-pr",
        totalChangedFiles: 4,
        totalAdditions: 180,
        totalDeletions: 22,
        files: [
          {
            path: "apps/web/src/custom/archify/ArchifyViewer.tsx",
            status: "A",
            additions: 180,
            deletions: 0,
          },
        ],
        moduleSummary: [{ module: "apps/web/src/custom/archify", fileCount: 4 }],
      },
    });

    const chips = useWorkbenchMentionStore.getState().getMentions(draftKey);
    const records = buildArchifyContextRecords({ requestId: "req-ui-1", chips });
    expect(records).toHaveLength(2);

    await using _screen = await render(
      <ToastProvider>
        <div>
          <WorkbenchMentionChips draftKey={draftKey} />
          <div data-message-chips="true">
            {records.map((record) => (
              <span key={record.contextId}>
                {renderCustomUserMessageContextChip({
                  reference: {
                    kind: record.kind,
                    contextId: record.contextId,
                    label: record.label,
                  },
                  record,
                  copyMarkdown: `@[${record.label}]`,
                })}
              </span>
            ))}
          </div>
        </div>
      </ToastProvider>,
    );

    expect(document.querySelector('[data-workbench-mention-chips="true"]')?.textContent).toContain(
      "架构节点 · HTTP Router",
    );
    expect(document.querySelector('[data-workbench-mention-chips="true"]')?.textContent).toContain(
      "架构 Diff · t3code",
    );

    const messageChipsContainer = document.querySelector('[data-message-chips="true"]')!;
    const nodeChipTrigger = [...messageChipsContainer.querySelectorAll("button")].find((btn) =>
      btn.textContent?.includes("架构节点 · HTTP Router"),
    );
    expect(nodeChipTrigger).toBeDefined();
    await act(async () => {
      nodeChipTrigger!.click();
    });
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("apps/server/src/http.ts:84");
      expect(document.body.textContent).toContain("Core Pipeline");
    });

    const diffChipTrigger = [...messageChipsContainer.querySelectorAll("button")].find((btn) =>
      btn.textContent?.includes("架构 Diff · t3code"),
    );
    expect(diffChipTrigger).toBeDefined();
    await act(async () => {
      diffChipTrigger!.click();
    });
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("apps/web/src/custom/archify/ArchifyViewer.tsx");
      expect(document.body.textContent).toContain("archify-pr");
    });
  });
});
