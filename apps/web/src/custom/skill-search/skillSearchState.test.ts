import { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { fetchFsPickerRoots } from "../mac-picker/api";
import { translateWorkbenchSkillFile } from "./api";
import {
  freezeInstallPayload,
  installPayloadMatchesContext,
  PreviewRequests,
} from "./skillSearchState";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("PreviewRequests", () => {
  it("aborts an older preview and ignores its response", () => {
    const requests = new PreviewRequests();
    const first = requests.begin();
    const second = requests.begin();
    expect(first.signal.aborted).toBe(true);
    expect(second.signal.aborted).toBe(false);
    expect(requests.isCurrent(first.sequence)).toBe(false);
    expect(requests.isCurrent(second.sequence)).toBe(true);
  });

  it("cancels the live preview on close", () => {
    const requests = new PreviewRequests();
    const live = requests.begin();
    requests.cancel();
    expect(live.signal.aborted).toBe(true);
    expect(requests.isCurrent(live.sequence)).toBe(false);
  });
});

describe("freezeInstallPayload", () => {
  it("keeps the exact source, skill, commit, and target chosen at click time", () => {
    const payload = freezeInstallPayload({
      environmentId: EnvironmentId.make("env-local"),
      instanceId: ProviderInstanceId.make("codex"),
      driver: "codex",
      cwd: "/repo",
      source: "anthropics/skills",
      skillId: "pdf",
      name: "pdf",
      commitSha: "a".repeat(40),
      targetMode: "agent",
      manualOnly: true,
    });
    expect(payload).toEqual({
      environmentId: "env-local",
      instanceId: "codex",
      driver: "codex",
      cwd: "/repo",
      source: "anthropics/skills",
      skillId: "pdf",
      name: "pdf",
      commitSha: "a".repeat(40),
      targetMode: "agent",
      manualOnly: true,
    });
    expect(Object.isFrozen(payload)).toBe(true);
    expect(() => {
      (payload as { skillId: string }).skillId = "other";
    }).toThrow();
  });

  it("rejects a payload once the active instance or environment moved on", () => {
    const payload = freezeInstallPayload({
      environmentId: EnvironmentId.make("env-local"),
      instanceId: ProviderInstanceId.make("codex"),
      driver: "codex",
      cwd: "/repo",
      source: "anthropics/skills",
      skillId: "pdf",
      name: "pdf",
      commitSha: "a".repeat(40),
      targetMode: "agent",
      manualOnly: false,
    });
    expect(
      installPayloadMatchesContext(payload, {
        environmentId: EnvironmentId.make("env-local"),
        instanceId: ProviderInstanceId.make("codex"),
        cwd: "/repo",
      }),
    ).toBe(true);
    expect(
      installPayloadMatchesContext(payload, {
        environmentId: EnvironmentId.make("env-local"),
        instanceId: ProviderInstanceId.make("claudeAgent"),
        cwd: "/repo",
      }),
    ).toBe(false);
    expect(
      installPayloadMatchesContext(payload, {
        environmentId: EnvironmentId.make("env-remote"),
        instanceId: ProviderInstanceId.make("codex"),
        cwd: "/repo",
      }),
    ).toBe(false);
    expect(
      installPayloadMatchesContext(payload, {
        environmentId: EnvironmentId.make("env-local"),
        instanceId: ProviderInstanceId.make("codex"),
        cwd: "/other",
      }),
    ).toBe(false);
  });
});

describe("not_local_environment Chinese error mapping", () => {
  it("maps not_local_environment to Chinese in skill-search and mac-picker API clients", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            error: {
              code: "not_local_environment",
              message: "This action only runs against the machine hosting the sidecar.",
            },
          }),
          { status: 400, headers: { "content-type": "application/json" } },
        ),
    );

    await expect(
      translateWorkbenchSkillFile({
        environmentId: EnvironmentId.make("env-remote"),
        source: "anthropics/skills",
        commitSha: "a".repeat(40),
        skillPath: "pdf",
        filePath: "SKILL.md",
        content: "# PDF",
      }),
    ).rejects.toThrow("此配置仅在运行工作台 Sidecar 的本机环境可用。");

    await expect(
      fetchFsPickerRoots({ environmentId: EnvironmentId.make("env-remote") }),
    ).rejects.toThrow("此配置仅在运行工作台 Sidecar 的本机环境可用。");
  });
});
