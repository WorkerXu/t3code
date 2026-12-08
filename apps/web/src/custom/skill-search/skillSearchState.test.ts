import { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  freezeInstallPayload,
  installPayloadMatchesContext,
  PreviewRequests,
} from "./skillSearchState";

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
