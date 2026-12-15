import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { SettingsSidebarNav } from "../../components/settings/SettingsSidebarNav";
import { SidebarChromeFooter } from "../../components/sidebar/SidebarChrome";
import { SidebarProvider } from "../../components/ui/sidebar";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { fetchFsPickerRoots } from "../mac-picker/api";
import { WorkbenchApiError } from "../workbench/api";
import { fetchWorkbenchHealth, resetWorkbenchHealthCache } from "./api";

const LOCAL_ENV_ID = EnvironmentId.make("env-local");

const mocks = vi.hoisted(() => ({
  localEnvId: "env-local" as string | null,
}));

vi.mock("@effect/atom-react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@effect/atom-react")>();
  return {
    ...actual,
    useAtomValue: (atom: unknown) =>
      atom === localEnvironmentIdAtom
        ? (mocks.localEnvId as never)
        : actual.useAtomValue(atom as never),
  };
});

vi.mock("../../components/settings/useAvailableSettingsSearchItems", () => ({
  useAvailableSettingsSearchItems: () => [],
  useHasSecretProvidersEnvironment: () => false,
  useHasMcpGatewayEnvironment: () => false,
}));

vi.mock("../../components/chat/GlobalVoiceInputIndicator", () => ({
  GlobalVoiceInputIndicator: () => null,
}));

vi.mock("../../components/sidebar/SidebarHostPressureWarning", () => ({
  SidebarHostPressureWarning: () => null,
}));

vi.mock("../../components/sidebar/SidebarProviderUpdatePill", () => ({
  SidebarProviderUpdatePill: () => null,
}));

vi.mock("../../components/sidebar/SidebarThreadUndoNotice", () => ({
  SidebarThreadUndoNotice: () => null,
}));

vi.mock("../../components/sidebar/SidebarUpdatePill", () => ({
  SidebarUpdateArchitectureWarning: () => null,
  SidebarUpdatePill: () => null,
}));

vi.mock("../workbench/SidebarWorkbenchLauncher", () => ({
  SidebarWorkbenchLauncher: () => <div data-testid="workbench-launcher-item">工作台</div>,
}));

function htmlFallbackResponse(): Response {
  return new Response("<!doctype html><html><body>T3 Code SPA</body></html>", {
    status: 200,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

function healthyJsonResponse(localEnvironmentId: string): Response {
  return new Response(JSON.stringify({ ok: true, pid: 4321, uptimeMs: 1200, localEnvironmentId }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function createHealthScope(): Disposable {
  return {
    [Symbol.dispose]() {
      mocks.localEnvId = LOCAL_ENV_ID;
      resetWorkbenchHealthCache();
      vi.restoreAllMocks();
    },
  };
}

describe("workbench health probe and direct-T3 graceful degradation", () => {
  it("rejects HTTP 200 HTML fallback in health probe and fs-picker API", async () => {
    using _scope = createHealthScope();
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => htmlFallbackResponse());

    const health = await fetchWorkbenchHealth();
    expect(health).toBeNull();

    await expect(fetchFsPickerRoots({ environmentId: LOCAL_ENV_ID })).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof WorkbenchApiError && error.code === "workbench_unreachable",
    );

    resetWorkbenchHealthCache();
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => healthyJsonResponse(LOCAL_ENV_ID));
    const valid = await fetchWorkbenchHealth();
    expect(valid).toEqual({
      ok: true,
      pid: 4321,
      uptimeMs: 1200,
      localEnvironmentId: LOCAL_ENV_ID,
    });
  });

  it("hides workbench settings nav and workbench sidebar launcher on HTML 200 fallback, and shows them when Sidecar JSON health matches", async () => {
    using _scope = createHealthScope();
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => htmlFallbackResponse());

    await using navDirect = await render(
      <SidebarProvider defaultOpen>
        <SettingsSidebarNav pathname="/settings/general" />
      </SidebarProvider>,
      { router: "/settings/general" },
    );
    await vi.waitFor(() => {
      expect(
        document.querySelector('[data-settings-section="/settings/model-service"]'),
      ).toBeNull();
      expect(document.querySelector('[data-settings-section="/settings/jarvis"]')).toBeNull();
    });
    await navDirect.unmount();

    await using sidebarDirect = await render(
      <SidebarProvider defaultOpen>
        <SidebarChromeFooter />
      </SidebarProvider>,
      { router: "/" },
    );
    await vi.waitFor(() => {
      expect(document.querySelector('[data-testid="workbench-launcher-item"]')).toBeNull();
      // Fallback keeps standalone Usage entry accessible when Sidecar is unreachable
      expect(document.querySelector('button[aria-label="Usage"]')).not.toBeNull();
    });
    await sidebarDirect.unmount();

    // Now simulate normal Nginx proxy returning valid JSON health matching localEnvironmentId
    resetWorkbenchHealthCache();
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => healthyJsonResponse(LOCAL_ENV_ID));

    await using navProxy = await render(
      <SidebarProvider defaultOpen>
        <SettingsSidebarNav pathname="/settings/general" />
      </SidebarProvider>,
      { router: "/settings/general" },
    );
    await expect.element(page.getByText("模型服务")).toBeVisible();
    await expect.element(page.getByText("Jarvis")).toBeVisible();
    await navProxy.unmount();

    await using sidebarProxy = await render(
      <SidebarProvider defaultOpen>
        <SidebarChromeFooter />
      </SidebarProvider>,
      { router: "/" },
    );
    await expect.element(page.getByTestId("workbench-launcher-item")).toBeVisible();
    expect(document.querySelector('button[aria-label="Usage"]')).toBeNull();
    await sidebarProxy.unmount();
  });
});
