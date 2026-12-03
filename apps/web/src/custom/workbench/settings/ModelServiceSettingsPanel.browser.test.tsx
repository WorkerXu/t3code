import { describe, expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../../test/render";
import { localEnvironmentIdAtom } from "../../../state/primaryEnvironment";
import { resetWorkbenchHealthCache } from "../../skill-search/api";
import type { GeminiKeySummaryData } from "../api";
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

function findButton(label: string, root: ParentNode = document): HTMLButtonElement {
  const button = [...root.querySelectorAll("button")].find(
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

  it("manages multiple Gemini keys, promote, inline/all tests, deletion, and omits removed sections", async () => {
    using env = stubFetch("env-local");
    interface MockKey extends GeminiKeySummaryData {
      raw: string;
    }
    let keys: MockKey[] = [];
    let nextId = 1;
    const testedKeyIds: string[] = [];

    const buildStatus = () => ({
      provider: "gemini" as const,
      modelName: "gemini-3.5-flash-lite",
      timeoutMs: 20000,
      gemini: {
        configured: keys.length > 0,
        masked: keys[0]?.masked ?? null,
      },
      keys: keys.map(({ raw: _raw, ...summary }, index) => ({
        ...summary,
        isPrimary: index === 0,
      })),
    });

    env.fetchMock.mockImplementation(async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      if (url.includes("/api/workbench/health")) {
        return jsonResponse({ ok: true, pid: 123, uptimeMs: 500, localEnvironmentId: "env-local" });
      }
      if (url.includes("/api/workbench/model-service/status") && method === "GET") {
        return jsonResponse(buildStatus());
      }
      if (url.endsWith("/api/workbench/model-service/keys") && method === "POST") {
        const payload = JSON.parse(String(init?.body ?? "{}")) as {
          key: string;
          label?: string;
        };
        if (keys.some((entry) => entry.raw === payload.key)) {
          return jsonResponse({ error: { code: "duplicate_key", message: "Duplicate" } }, 409);
        }
        const id = `key-${nextId++}`;
        keys.push({
          id,
          raw: payload.key,
          label: (payload.label ?? "").trim(),
          masked: `••••${payload.key.slice(-4)}`,
          isPrimary: keys.length === 0,
          cooldownUntil: null,
          lastErrorCode: null,
          lastTest: null,
        });
        return jsonResponse(buildStatus());
      }

      const promoteMatch = /\/api\/workbench\/model-service\/keys\/([^/?]+)\/promote$/.exec(url);
      if (promoteMatch && method === "POST") {
        const targetId = decodeURIComponent(promoteMatch[1]!);
        const index = keys.findIndex((entry) => entry.id === targetId);
        if (index > 0) {
          const [picked] = keys.splice(index, 1);
          keys.unshift(picked!);
        }
        return jsonResponse(buildStatus());
      }

      const testMatch = /\/api\/workbench\/model-service\/keys\/([^/?]+)\/test$/.exec(url);
      if (testMatch && method === "POST") {
        const targetId = decodeURIComponent(testMatch[1]!);
        testedKeyIds.push(targetId);
        const targetIndex = keys.findIndex((entry) => entry.id === targetId);
        const target = keys[targetIndex]!;
        const ok = target.masked !== "••••2222";
        const result = ok
          ? { ok: true, latencyMs: 142, errorCode: null }
          : { ok: false, latencyMs: 88, errorCode: "unauthorized" };
        keys[targetIndex] = {
          ...target,
          cooldownUntil: null,
          lastErrorCode: result.errorCode,
          lastTest: {
            ...result,
            testedAt: "2026-12-03T07:00:00.000Z",
          },
        };
        return jsonResponse({ keyId: targetId, result, status: buildStatus() });
      }

      const deleteMatch = /\/api\/workbench\/model-service\/keys\/([^/?]+)/.exec(url);
      if (deleteMatch && method === "DELETE") {
        const targetId = decodeURIComponent(deleteMatch[1]!);
        keys = keys.filter((entry) => entry.id !== targetId);
        return jsonResponse(buildStatus());
      }

      return jsonResponse({ error: { code: "not_found" } }, 404);
    });

    await using _screen = await render(<ModelServiceSettingsPanel />);
    await vi.waitFor(() => expect(document.body.textContent).toContain("暂无密钥"));

    // Removed sections and tutorial copy must not exist
    expect(document.body.textContent).not.toContain("供钉钉智能体打分");
    expect(document.body.textContent).not.toContain("模型与地址配置");
    expect(document.body.textContent).not.toContain("T3 Web 公开地址");
    expect(document.body.textContent).not.toContain("连接测试");

    const labelInput = document.querySelector<HTMLInputElement>(
      'input[placeholder="备注（可选）"]',
    );
    const keyInput = document.querySelector<HTMLInputElement>(
      'input[placeholder="输入 Gemini API Key"]',
    );
    expect(labelInput).not.toBeNull();
    expect(keyInput).not.toBeNull();

    // Add first key
    await act(async () => {
      setInputValue(labelInput!, "主力");
      setInputValue(keyInput!, "SyntheticKey00001111");
    });
    await act(async () => findButton("添加").click());
    await vi.waitFor(() => expect(document.body.textContent).toContain("••••1111"));
    expect(document.body.textContent).toContain("主力");

    // Duplicate key shows short red error
    await act(async () => {
      setInputValue(keyInput!, "SyntheticKey00001111");
    });
    await act(async () => findButton("添加").click());
    await vi.waitFor(() => expect(document.body.textContent).toContain("该密钥已存在"));

    // Add second key -> "主" badge and "全部测试" button appear
    await act(async () => {
      setInputValue(labelInput!, "备用");
      setInputValue(keyInput!, "SyntheticKey00002222");
    });
    await act(async () => findButton("添加").click());
    await vi.waitFor(() => expect(document.body.textContent).toContain("••••2222"));
    expect(document.body.textContent).toContain("全部测试");

    const row1 = document.querySelector<HTMLElement>('[data-key-id="key-1"]')!;
    const row2 = document.querySelector<HTMLElement>('[data-key-id="key-2"]')!;
    expect(row1.textContent).toContain("主");
    expect(row2.textContent).toContain("设为主用");

    // Single-key inline test (success -> 142ms)
    await act(async () => findButton("测试", row1).click());
    await vi.waitFor(() => expect(row1.textContent).toContain("142ms"));

    // Single-key inline test (unauthorized -> 密钥无效)
    await act(async () => findButton("测试", row2).click());
    await vi.waitFor(() => expect(row2.textContent).toContain("密钥无效"));

    // Promote second key to primary
    await act(async () => findButton("设为主用", row2).click());
    await vi.waitFor(() => {
      const firstRow = document.querySelector<HTMLElement>("[data-key-id]");
      expect(firstRow?.getAttribute("data-key-id")).toBe("key-2");
    });

    // Test all triggers tests for every configured key
    testedKeyIds.length = 0;
    await act(async () => findButton("全部测试").click());
    await vi.waitFor(() => expect(testedKeyIds.sort()).toEqual(["key-1", "key-2"]));

    // Delete key-2
    const updatedRow2 = document.querySelector<HTMLElement>('[data-key-id="key-2"]')!;
    const deleteBtn = updatedRow2.querySelector<HTMLButtonElement>('button[aria-label="删除密钥"]');
    expect(deleteBtn).not.toBeNull();
    await act(async () => deleteBtn!.click());
    await vi.waitFor(() => expect(document.body.textContent).not.toContain("••••2222"));
    expect(document.body.textContent).toContain("••••1111");
  });
});
