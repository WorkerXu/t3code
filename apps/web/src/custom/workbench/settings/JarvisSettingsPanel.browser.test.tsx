import { describe, expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../../test/render";
import { localEnvironmentIdAtom } from "../../../state/primaryEnvironment";
import { resetWorkbenchHealthCache } from "../../skill-search/api";
import { JarvisSettingsPanel } from "./JarvisSettingsPanel";

let mockLocalEnvironmentId: string | null = "env-local";

vi.mock(import("@effect/atom-react"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    useAtomValue: (atom: unknown) =>
      atom === localEnvironmentIdAtom
        ? (mockLocalEnvironmentId as never)
        : actual.useAtomValue(atom as never),
  };
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function findButton(label: string): HTMLButtonElement {
  const button = [...document.querySelectorAll("button")].find(
    (entry) => entry.textContent?.trim() === label,
  );
  if (!button) throw new Error(`Button "${label}" not found`);
  return button;
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function stubFetch(localEnvironmentId: string | null) {
  mockLocalEnvironmentId = localEnvironmentId;
  resetWorkbenchHealthCache();
  const fetchMock = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", fetchMock);
  return {
    fetchMock,
    [Symbol.dispose]() {
      vi.unstubAllGlobals();
    },
  };
}

describe("JarvisSettingsPanel", () => {
  it("shows local-only notice when local environment is unavailable", async () => {
    using env = stubFetch(null);
    await using _screen = await render(<JarvisSettingsPanel />);
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain(
        "Jarvis 配置仅在运行工作台 Sidecar 的本机环境可用",
      ),
    );
    expect(env.fetchMock).not.toHaveBeenCalled();
  });

  it("loads status and completes loopback callback login", async () => {
    using env = stubFetch("env-local");
    let authenticated = false;

    env.fetchMock.mockImplementation(async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      if (url.includes("/api/workbench/health")) {
        return jsonResponse({ ok: true, pid: 123, uptimeMs: 500, localEnvironmentId: "env-local" });
      }
      if (url.includes("/api/workbench/jarvis/status")) {
        return jsonResponse({
          installed: true,
          version: "0.26.0",
          platform: "linux-arm64",
          configuredVersion: "0.26.0",
          configuredPlatform: "linux-arm64",
          authenticated,
          userName: authenticated ? "测试同学" : null,
          userId: authenticated ? 42 : null,
          errorCode: authenticated ? null : "not_logged_in",
        });
      }
      if (url.includes("/api/workbench/jarvis/install/status")) {
        return jsonResponse({
          state: "idle",
          version: null,
          received: 0,
          total: null,
          errorCode: null,
        });
      }
      if (url.includes("/api/workbench/jarvis/login/session")) {
        return jsonResponse({ session: null });
      }
      if (url.includes("/api/workbench/jarvis/login/start") && method === "POST") {
        return jsonResponse({
          state: "running",
          authUrl:
            "https://jarvis.eshetang.com/auth?redirect_uri=http%3A%2F%2F127.0.0.1%3A43210%2Fcb",
          callbackPort: 43210,
          expiresAt: "2026-11-30T04:00:00.000Z",
        });
      }
      if (url.includes("/api/workbench/jarvis/login/complete") && method === "POST") {
        authenticated = true;
        return jsonResponse({ ok: true });
      }
      if (url.includes("/api/workbench/settings") && method === "GET") {
        return jsonResponse({
          settings: {
            geminiModel: "gemini-3.5-flash-lite",
            geminiTimeoutMs: 20000,
            webPublicUrl: null,
            jarvisVersion: "0.26.0",
            jarvisReleaseApiUrl: "https://jarvis.eshetang.com/releases",
            jarvisDownloadBaseUrl: "https://jarvis.eshetang.com/dl",
            jarvisExecutable: null,
            dingtalkDwsVersion: "v1.0.68",
            dingtalkDwsDownloadUrl: "https://github.com/d/{version}",
            dingtalkDwsSha256: "0".repeat(64),
            dingtalkDwsChecksumsUrl: "https://github.com/c/{version}",
            dingtalkDwsExecutable: null,
            dingtalkHome: null,
            dingtalkCodexHome: null,
          },
        });
      }
      return jsonResponse({ error: { code: "not_found", message: url } }, 404);
    });

    await using _screen = await render(<JarvisSettingsPanel />);
    await vi.waitFor(() => expect(document.body.textContent).toContain("未登录 Jarvis"));

    await act(async () => {
      findButton("发起登录").click();
    });
    await vi.waitFor(() => expect(document.body.textContent).toContain("打开 Jarvis 登录页"));

    const callbackInput = document.querySelector<HTMLInputElement>('input[placeholder*="43210"]');
    expect(callbackInput).not.toBeNull();
    await act(async () => {
      setInputValue(callbackInput!, "http://127.0.0.1:43210/cb?code=ok");
    });
    await act(async () => {
      findButton("完成登录").click();
    });

    await vi.waitFor(() => expect(document.body.textContent).toContain("已登录：测试同学"));
  });
});
