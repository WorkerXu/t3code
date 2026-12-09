import { describe, expect, it, vi } from "vite-plus/test";

import { act, fakeTimers, render } from "../../../../test/render";
import { localEnvironmentIdAtom } from "../../../state/primaryEnvironment";
import { resetWorkbenchHealthCache } from "../../skill-search/api";
import type { GeminiKeyLastTestData, GeminiKeySummaryData, ModelTestResultData } from "../api";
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

  it("displays daily quota reset time, minute rate-limit recovery countdown, test-triggered 429 update, and clears expired cooldown automatically", async () => {
    using _timers = fakeTimers();
    const baseNow = Date.parse("2026-12-08T07:30:00.000Z");
    vi.setSystemTime(baseNow);

    using env = stubFetch("env-local");
    const dailyCooldownUntil = baseNow + 1_636_000;
    const minuteCooldownUntil = baseNow + 45_000;
    const nextDayCooldownUntil = baseNow + 23 * 60 * 60_000 + 15 * 60_000;

    const formatExpectedClock = (targetMs: number, referenceMs: number) => {
      const target = new Date(targetMs);
      const hhmm = `${String(target.getHours()).padStart(2, "0")}:${String(target.getMinutes()).padStart(2, "0")}`;
      const startDay = (ms: number) => {
        const d = new Date(ms);
        return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
      };
      const diff = Math.round((startDay(targetMs) - startDay(referenceMs)) / 86_400_000);
      if (diff === 0) return hhmm;
      if (diff === 1) return `明日 ${hhmm}`;
      return `${String(target.getMonth() + 1).padStart(2, "0")}-${String(target.getDate()).padStart(2, "0")} ${hhmm}`;
    };

    const dailyLastTest: GeminiKeyLastTestData = {
      ok: false,
      latencyMs: 95,
      errorCode: "quota_exhausted",
      testedAt: new Date(baseNow).toISOString(),
      retryAfterMs: 1_636_000,
      quotaScope: "day",
    };

    let keys: GeminiKeySummaryData[] = [
      {
        id: "key-daily",
        label: "主力",
        masked: "••••1111",
        isPrimary: true,
        cooldownUntil: dailyCooldownUntil,
        cooldownSource: "server",
        quotaScope: "day",
        lastErrorCode: "quota_exhausted",
        lastTest: dailyLastTest,
      },
      {
        id: "key-minute",
        label: "备用",
        masked: "••••2222",
        isPrimary: false,
        cooldownUntil: minuteCooldownUntil,
        cooldownSource: "server",
        quotaScope: "minute",
        lastErrorCode: "rate_limited",
        lastTest: null,
      },
      {
        id: "key-tomorrow",
        label: "次日",
        masked: "••••3333",
        isPrimary: false,
        cooldownUntil: nextDayCooldownUntil,
        cooldownSource: "server",
        quotaScope: "day",
        lastErrorCode: "quota_exhausted",
        lastTest: null,
      },
      {
        id: "key-clickable",
        label: "待测",
        masked: "••••4444",
        isPrimary: false,
        cooldownUntil: null,
        cooldownSource: null,
        quotaScope: null,
        lastErrorCode: null,
        lastTest: null,
      },
    ];

    const buildStatus = () => ({
      provider: "gemini" as const,
      modelName: "gemini-3.5-flash-lite",
      timeoutMs: 20_000,
      gemini: { configured: true, masked: "••••1111" },
      keys,
    });

    env.fetchMock.mockImplementation(async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      if (url.includes("/api/workbench/health")) {
        return jsonResponse({
          ok: true,
          pid: 123,
          uptimeMs: 500,
          localEnvironmentId: "env-local",
        });
      }
      if (url.includes("/api/workbench/model-service/status") && method === "GET") {
        return jsonResponse(buildStatus());
      }
      if (
        url.endsWith("/api/workbench/model-service/keys/key-clickable/test") &&
        method === "POST"
      ) {
        const retryAfterMs = 1_800_000;
        const result: ModelTestResultData = {
          ok: false,
          latencyMs: 110,
          errorCode: "quota_exhausted",
          retryAfterMs,
          quotaScope: "day",
        };
        keys = keys.map((entry) =>
          entry.id === "key-clickable"
            ? {
                ...entry,
                cooldownUntil: baseNow + retryAfterMs,
                cooldownSource: "server",
                quotaScope: "day",
                lastErrorCode: "quota_exhausted",
                lastTest: {
                  ...result,
                  testedAt: new Date(baseNow).toISOString(),
                },
              }
            : entry,
        );
        return jsonResponse({ keyId: "key-clickable", result, status: buildStatus() });
      }
      return jsonResponse({ error: { code: "not_found" } }, 404);
    });

    await using _screen = await render(<ModelServiceSettingsPanel />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // 1. Daily quota exhausted shows remaining minutes and local HH:mm reset time even with failed lastTest
    const dailyRow = document.querySelector<HTMLElement>('[data-key-id="key-daily"]')!;
    const dailyExpectedClock = formatExpectedClock(dailyCooldownUntil, baseNow);
    expect(dailyRow.textContent).toContain("日配额已用尽");
    expect(dailyRow.textContent).toContain("约 27 分钟后重置");
    expect(dailyRow.textContent).toContain(`（${dailyExpectedClock}）`);

    // 2. Per-minute rate_limited shows recovery countdown in seconds and local HH:mm
    const minuteRow = document.querySelector<HTMLElement>('[data-key-id="key-minute"]')!;
    const minuteExpectedClock = formatExpectedClock(minuteCooldownUntil, baseNow);
    expect(minuteRow.textContent).toContain("限流 · 约 45 秒后恢复");
    expect(minuteRow.textContent).toContain(`（${minuteExpectedClock}）`);

    // 2b. Cross-day cooldown formats hours + minutes and "明日 HH:mm"
    const tomorrowRow = document.querySelector<HTMLElement>('[data-key-id="key-tomorrow"]')!;
    const tomorrowExpectedClock = formatExpectedClock(nextDayCooldownUntil, baseNow);
    expect(tomorrowRow.textContent).toContain("日配额已用尽 · 约 23 小时 15 分钟后重置");
    expect(tomorrowRow.textContent).toContain(`（${tomorrowExpectedClock}）`);

    // 3. Clicking "测试" and getting 429 with retryAfterMs updates reset time immediately
    const clickableRow = document.querySelector<HTMLElement>('[data-key-id="key-clickable"]')!;
    await act(async () => {
      findButton("测试", clickableRow).click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(clickableRow.textContent).toContain("日配额已用尽 · 约 30 分钟后重置");

    // 4. Advancing time past the 45s cooldown automatically clears the recovery countdown without manual refresh
    await act(async () => {
      await vi.advanceTimersByTimeAsync(46_000);
    });
    expect(minuteRow.textContent).not.toContain("限流");
    expect(minuteRow.textContent).not.toContain("后恢复");
    // Daily quota key is still cooling down
    expect(dailyRow.textContent).toContain("日配额已用尽");
  });

  it("switches active provider manually, saves OpenAI base URL and model, and manages OpenAI keys independently", async () => {
    using env = stubFetch("env-local");
    interface MockKey extends GeminiKeySummaryData {
      raw: string;
    }
    let activeProvider: "gemini" | "openai" = "gemini";
    let openaiBaseUrl = "https://api.openai.com/v1";
    let openaiModel = "gpt-4o-mini";
    const geminiKeys: MockKey[] = [
      {
        id: "g-1",
        raw: "AIzaSyntheticGeminiKey0001",
        label: "G主力",
        masked: "••••0001",
        isPrimary: true,
        cooldownUntil: null,
        lastErrorCode: null,
        lastTest: null,
      },
    ];
    let openaiKeys: MockKey[] = [];
    let nextOpenAIId = 1;
    const testedOpenAIIds: string[] = [];

    const stripRaw = (items: MockKey[]) =>
      items.map(({ raw: _raw, ...summary }, index) => ({
        ...summary,
        isPrimary: index === 0,
      }));

    const buildStatus = () => {
      const gList = stripRaw(geminiKeys);
      const oList = stripRaw(openaiKeys);
      return {
        provider: activeProvider,
        modelName: activeProvider === "openai" ? openaiModel : "gemini-3.5-flash-lite",
        timeoutMs: 20_000,
        configured: activeProvider === "openai" ? oList.length > 0 : gList.length > 0,
        gemini: {
          configured: gList.length > 0,
          masked: gList[0]?.masked ?? null,
          modelName: "gemini-3.5-flash-lite",
          keys: gList,
        },
        openai: {
          configured: oList.length > 0,
          masked: oList[0]?.masked ?? null,
          baseUrl: openaiBaseUrl,
          modelName: openaiModel,
          keys: oList,
        },
        keys: gList,
      };
    };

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
      if (url.endsWith("/api/workbench/model-service/config") && method === "PUT") {
        const payload = JSON.parse(String(init?.body ?? "{}")) as {
          provider?: "gemini" | "openai";
          openaiBaseUrl?: string;
          openaiModel?: string;
        };
        if (payload.provider) activeProvider = payload.provider;
        if (payload.openaiBaseUrl !== undefined) {
          openaiBaseUrl = payload.openaiBaseUrl.replace(/\/+$/u, "") || "https://api.openai.com/v1";
        }
        if (payload.openaiModel !== undefined) {
          openaiModel = payload.openaiModel || "gpt-4o-mini";
        }
        return jsonResponse(buildStatus());
      }
      if (url.endsWith("/api/workbench/model-service/keys") && method === "POST") {
        const payload = JSON.parse(String(init?.body ?? "{}")) as {
          provider?: "gemini" | "openai";
          key: string;
          label?: string;
        };
        if (payload.provider === "openai") {
          openaiKeys.push({
            id: `o-${nextOpenAIId++}`,
            raw: payload.key,
            label: (payload.label ?? "").trim(),
            masked: `••••${payload.key.slice(-4)}`,
            isPrimary: openaiKeys.length === 0,
            cooldownUntil: null,
            lastErrorCode: null,
            lastTest: null,
          });
        }
        return jsonResponse(buildStatus());
      }
      const promoteMatch = /\/api\/workbench\/model-service\/keys\/([^/?]+)\/promote$/.exec(url);
      if (promoteMatch && method === "POST") {
        const payload = JSON.parse(String(init?.body ?? "{}")) as { provider?: string };
        const targetId = decodeURIComponent(promoteMatch[1]!);
        if (payload.provider === "openai") {
          const idx = openaiKeys.findIndex((entry) => entry.id === targetId);
          if (idx > 0) {
            const [picked] = openaiKeys.splice(idx, 1);
            openaiKeys.unshift(picked!);
          }
        }
        return jsonResponse(buildStatus());
      }
      const testMatch = /\/api\/workbench\/model-service\/keys\/([^/?]+)\/test$/.exec(url);
      if (testMatch && method === "POST") {
        const payload = JSON.parse(String(init?.body ?? "{}")) as { provider?: string };
        const targetId = decodeURIComponent(testMatch[1]!);
        if (payload.provider === "openai") {
          testedOpenAIIds.push(targetId);
          const idx = openaiKeys.findIndex((entry) => entry.id === targetId);
          const target = openaiKeys[idx]!;
          const result: ModelTestResultData =
            target.masked === "••••9999"
              ? { ok: false, latencyMs: 75, errorCode: "unauthorized" }
              : { ok: true, latencyMs: 128, errorCode: null };
          openaiKeys[idx] = {
            ...target,
            lastErrorCode: result.errorCode,
            lastTest: { ...result, testedAt: "2026-12-09T03:00:00.000Z" },
          };
          return jsonResponse({
            provider: "openai",
            keyId: targetId,
            result,
            status: buildStatus(),
          });
        }
      }
      const deleteMatch = /\/api\/workbench\/model-service\/keys\/([^/?]+)/.exec(url);
      if (deleteMatch && method === "DELETE") {
        const targetId = decodeURIComponent(deleteMatch[1]!);
        if (url.includes("provider=openai")) {
          openaiKeys = openaiKeys.filter((entry) => entry.id !== targetId);
        }
        return jsonResponse(buildStatus());
      }
      return jsonResponse({ error: { code: "not_found" } }, 404);
    });

    await using _screen = await render(<ModelServiceSettingsPanel />);
    await vi.waitFor(() => expect(document.body.textContent).toContain("OpenAI API 密钥"));

    // 1. Switch provider manually to OpenAI
    const openAIProviderBtn = findButton("OpenAI");
    await act(async () => openAIProviderBtn.click());
    await vi.waitFor(() => expect(openAIProviderBtn.getAttribute("aria-pressed")).toBe("true"));
    expect(document.body.textContent).toContain("当前所选提供方尚未配置密钥");

    // 2. Edit and save custom OpenAI Base URL & model name
    const baseUrlInput = document.querySelector<HTMLInputElement>("#openai-base-url")!;
    const modelInput = document.querySelector<HTMLInputElement>("#openai-model-name")!;
    const saveBtn = findButton("保存");
    expect(saveBtn.disabled).toBe(true);

    await act(async () => {
      setInputValue(baseUrlInput, "https://relay.example.com/v1/");
      setInputValue(modelInput, "gpt-4.1-mini");
    });
    expect(saveBtn.disabled).toBe(false);
    await act(async () => saveBtn.click());
    await vi.waitFor(() => expect(document.body.textContent).toContain("已保存接口地址与模型"));
    expect(baseUrlInput.value).toBe("https://relay.example.com/v1");
    expect(modelInput.value).toBe("gpt-4.1-mini");

    // 3. Add two OpenAI keys, test, promote, and delete without affecting Gemini key
    const openAIKeyInput = document.querySelector<HTMLInputElement>(
      'input[placeholder="输入 OpenAI API Key"]',
    )!;
    const openAISection =
      openAIKeyInput.closest("section") ??
      openAIKeyInput.parentElement!.parentElement!.parentElement!;
    const openAILabelInput = openAISection.querySelector<HTMLInputElement>(
      'input[placeholder="备注（可选）"]',
    )!;

    await act(async () => {
      setInputValue(openAILabelInput, "中转主力");
      setInputValue(openAIKeyInput, "sk-relay-key-1111");
    });
    await act(async () => findButton("添加", openAISection).click());
    await vi.waitFor(() => expect(document.body.textContent).toContain("••••1111"));
    expect(document.body.textContent).toContain("OpenAI · gpt-4.1-mini");

    await act(async () => {
      setInputValue(openAILabelInput, "备用");
      setInputValue(openAIKeyInput, "sk-relay-key-9999");
    });
    await act(async () => findButton("添加", openAISection).click());
    await vi.waitFor(() => expect(document.body.textContent).toContain("••••9999"));

    const oRow1 = document.querySelector<HTMLElement>('[data-key-id="o-1"]')!;
    const oRow2 = document.querySelector<HTMLElement>('[data-key-id="o-2"]')!;
    await act(async () => findButton("测试", oRow1).click());
    await vi.waitFor(() => expect(oRow1.textContent).toContain("128ms"));
    await act(async () => findButton("测试", oRow2).click());
    await vi.waitFor(() => expect(oRow2.textContent).toContain("密钥无效"));

    // Promote o-2 and verify test-all tests both OpenAI keys
    await act(async () => findButton("设为主用", oRow2).click());
    await vi.waitFor(() => {
      const firstOpenAIRow = document.querySelector<HTMLElement>('[data-key-provider="openai"]');
      expect(firstOpenAIRow?.getAttribute("data-key-id")).toBe("o-2");
    });

    testedOpenAIIds.length = 0;
    await act(async () => findButton("全部测试", openAISection).click());
    await vi.waitFor(() => expect(testedOpenAIIds.sort()).toEqual(["o-1", "o-2"]));

    // Delete o-2 -> Gemini key g-1 remains untouched
    const deleteBtn = document
      .querySelector<HTMLElement>('[data-key-id="o-2"]')!
      .querySelector<HTMLButtonElement>('button[aria-label="删除密钥"]')!;
    await act(async () => deleteBtn.click());
    await vi.waitFor(() => expect(document.querySelector('[data-key-id="o-2"]')).toBeNull());
    expect(document.querySelector('[data-key-id="g-1"]')).not.toBeNull();
  });
});
