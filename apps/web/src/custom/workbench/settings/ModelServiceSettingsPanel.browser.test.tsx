import { describe, expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../../test/render";
import { localEnvironmentIdAtom } from "../../../state/primaryEnvironment";
import { resetWorkbenchHealthCache } from "../../skill-search/api";
import { ModelServiceSettingsPanel } from "./ModelServiceSettingsPanel";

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

describe("ModelServiceSettingsPanel", () => {
  it("shows unavailable state when local environment is missing", async () => {
    using env = stubFetch(null);
    await using _screen = await render(<ModelServiceSettingsPanel />);
    await vi.waitFor(() => expect(document.body.textContent).toContain("本机工作台未就绪"));
    expect(env.fetchMock).not.toHaveBeenCalled();
  });

  it("loads status, saves Gemini key, and runs connection test polling", async () => {
    using env = stubFetch("env-local");
    let keyConfigured = false;
    let maskedKey: string | null = null;
    const geminiModel = "gemini-3.5-flash-lite";
    let testPollCount = 0;

    env.fetchMock.mockImplementation(async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      if (url.includes("/api/workbench/health")) {
        return jsonResponse({ ok: true, pid: 123, uptimeMs: 500, localEnvironmentId: "env-local" });
      }
      if (url.includes("/api/workbench/model-service/status")) {
        return jsonResponse({
          provider: "gemini",
          modelName: geminiModel,
          timeoutMs: 20000,
          gemini: { configured: keyConfigured, masked: maskedKey },
        });
      }
      if (url.includes("/api/workbench/settings") && method === "GET") {
        return jsonResponse({
          settings: {
            geminiModel,
            geminiTimeoutMs: 20000,
            webPublicUrl: null,
            jarvisVersion: "0.26.0",
            jarvisReleaseApiUrl: "https://jarvis.eshetang.com/list",
            jarvisDownloadBaseUrl: "https://jarvis.eshetang.com/dl",
            jarvisExecutable: null,
            dingtalkDwsVersion: "v1.0.68",
            dingtalkDwsDownloadUrl: "https://example.com/{version}",
            dingtalkDwsSha256: "",
            dingtalkDwsChecksumsUrl: "https://example.com/{version}/checksums.txt",
            dingtalkDwsExecutable: null,
            dingtalkHome: null,
            dingtalkCodexHome: null,
          },
        });
      }
      if (url.includes("/api/workbench/model-service/key") && method === "POST") {
        keyConfigured = true;
        maskedKey = "••••9999";
        return jsonResponse({
          provider: "gemini",
          modelName: geminiModel,
          timeoutMs: 20000,
          gemini: { configured: true, masked: "••••9999" },
        });
      }
      if (url.includes("/api/workbench/model-service/test/start") && method === "POST") {
        return jsonResponse({ state: "running" });
      }
      if (url.includes("/api/workbench/model-service/test/status") && method === "GET") {
        testPollCount += 1;
        return jsonResponse({
          state: "done",
          result: { ok: true, latencyMs: 142, errorCode: null },
        });
      }
      return jsonResponse({ error: { code: "not_found" } }, 404);
    });

    await using _screen = await render(<ModelServiceSettingsPanel />);
    await vi.waitFor(() => expect(document.body.textContent).toContain("尚未配置密钥"));

    const keyInput = document.querySelector<HTMLInputElement>(
      'input[placeholder="输入 Gemini API Key"]',
    );
    expect(keyInput).not.toBeNull();
    await act(async () => setInputValue(keyInput!, "SyntheticKey12349999"));
    await act(async () => findButton("保存密钥").click());
    await vi.waitFor(() => expect(document.body.textContent).toContain("已保存密钥：••••9999"));

    await act(async () => findButton("测试连接").click());
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain("连接正常（耗时 142 毫秒）"),
    );
    expect(testPollCount).toBeGreaterThanOrEqual(1);
  });
});
