import { EnvironmentId, ProviderInstanceId, type ServerProviderSkill } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { useEffect } from "react";

import { act, fakeTimers, render } from "../../../test/render";
import {
  useSkillSearchInstall,
  type SkillSearchRequest,
  type SkillInstallStatus,
} from "./useSkillSearchInstall";
import type { WorkbenchInstallResult } from "./api";

const refreshProviders = vi.hoisted(() => vi.fn());

vi.mock(import("../../state/use-atom-command"), async () => ({
  useAtomCommand: () => refreshProviders,
}));
vi.mock(import("../../state/server"), async (original) => ({
  ...(await original()),
  serverEnvironment: { refreshProviders: "refreshProviders" } as never,
}));

const environmentId = EnvironmentId.make("env-local");
const codex = ProviderInstanceId.make("codex");
const claude = ProviderInstanceId.make("claude");
const request: SkillSearchRequest = {
  rangeStart: 0,
  rangeEnd: 4,
  expectedText: "$pdf",
};
const installed: WorkbenchInstallResult = {
  status: "installed",
  skillName: "pdf",
  targetPath: "/home/tester/.codex/skills/pdf",
  targetMode: "agent",
  commitSha: "a".repeat(40),
};
const staleCatalog: ServerProviderSkill[] = [
  { name: "pdf", path: "/home/tester/.codex/skills/pdf", enabled: true },
];

interface Controls {
  beginInstall: (result: WorkbenchInstallResult, request: SkillSearchRequest) => Promise<void>;
  status: SkillInstallStatus;
}

const controlsRef = vi.hoisted(() => ({ current: null as Controls | null }));

function Harness(props: {
  readonly instanceId: ProviderInstanceId;
  readonly skills?: ServerProviderSkill[];
  readonly onInsert: (skillName: string, request: SkillSearchRequest) => boolean;
}) {
  const hook = useSkillSearchInstall({
    environmentId,
    instanceId: props.instanceId,
    cwd: "/repo",
    skills: props.skills ?? staleCatalog,
    onInsert: props.onInsert,
  });
  const { beginInstall, status } = hook;
  useEffect(() => {
    controlsRef.current = { beginInstall, status };
  }, [beginInstall, status]);
  return null;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

it("does not insert from the stale catalog while the fresh refresh is pending", async () => {
  const refresh = deferred<{ readonly _tag: "Success"; readonly value: undefined }>();
  refreshProviders.mockReset().mockReturnValue(refresh.promise);
  const onInsert = vi.fn(() => true);
  await using _screen = await render(<Harness instanceId={codex} onInsert={onInsert} />);

  void controlsRef.current!.beginInstall(installed, request);
  await vi.waitFor(() => expect(refreshProviders).toHaveBeenCalledOnce());
  expect(refreshProviders).toHaveBeenCalledWith({
    environmentId,
    input: { instanceId: codex, cwd: "/repo", fresh: true },
  });
  // The catalog already lists `pdf`, but it is the pre-refresh snapshot.
  expect(onInsert).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(controlsRef.current!.status.kind).toBe("waiting"));

  await act(async () => refresh.resolve({ _tag: "Success", value: undefined }));
  await vi.waitFor(() => expect(onInsert).toHaveBeenCalledExactlyOnceWith("pdf", request));
});

it("never inserts after the session instance changes mid-refresh", async () => {
  const refresh = deferred<{ readonly _tag: "Success"; readonly value: undefined }>();
  refreshProviders.mockReset().mockReturnValue(refresh.promise);
  const onInsert = vi.fn(() => true);
  await using screen = await render(<Harness instanceId={codex} onInsert={onInsert} />);

  void controlsRef.current!.beginInstall(installed, request);
  await vi.waitFor(() => expect(refreshProviders).toHaveBeenCalledOnce());
  await screen.rerender(<Harness instanceId={claude} onInsert={onInsert} />);
  expect(controlsRef.current!.status.kind).toBe("failed");

  await act(async () => refresh.resolve({ _tag: "Success", value: undefined }));
  await act(async () => {});
  expect(onInsert).not.toHaveBeenCalled();
});

it("does not insert after the refresh fails even if the old catalog matches", async () => {
  refreshProviders.mockReset().mockResolvedValue({ _tag: "Failure", cause: "offline" });
  const onInsert = vi.fn(() => true);
  await using _screen = await render(<Harness instanceId={codex} onInsert={onInsert} />);

  void controlsRef.current!.beginInstall(installed, request);
  await vi.waitFor(() => expect(controlsRef.current!.status.kind).toBe("failed"));
  expect(onInsert).not.toHaveBeenCalled();
});

it("keeps one 12s deadline when the refresh finishes early", async () => {
  using _timers = fakeTimers({ now: 0 });
  const refresh = deferred<{ readonly _tag: "Success"; readonly value: undefined }>();
  refreshProviders.mockReset().mockReturnValue(refresh.promise);
  const onInsert = vi.fn(() => true);
  await using screen = await render(<Harness instanceId={codex} skills={[]} onInsert={onInsert} />);

  await act(async () => {
    void controlsRef.current!.beginInstall(installed, request);
  });
  expect(refreshProviders).toHaveBeenCalledOnce();

  await act(async () => {
    vi.advanceTimersByTime(11_000);
    refresh.resolve({ _tag: "Success", value: undefined });
  });
  expect(controlsRef.current!.status.kind).toBe("waiting");

  // The fixed deadline fires one second later, not 12s after the refresh.
  await act(async () => {
    vi.advanceTimersByTime(1_000);
  });
  expect(controlsRef.current!.status.kind).toBe("failed");

  // The skill appears after the total budget, so it must not auto-insert.
  await screen.rerender(<Harness instanceId={codex} skills={staleCatalog} onInsert={onInsert} />);
  await act(async () => {
    vi.advanceTimersByTime(5_000);
  });
  expect(onInsert).not.toHaveBeenCalled();
});

it("does not insert when the catalog arrives past the deadline before its timer runs", async () => {
  using _timers = fakeTimers({ now: 0 });
  const refresh = deferred<{ readonly _tag: "Success"; readonly value: undefined }>();
  refreshProviders.mockReset().mockReturnValue(refresh.promise);
  const onInsert = vi.fn(() => true);
  await using screen = await render(<Harness instanceId={codex} skills={[]} onInsert={onInsert} />);

  await act(async () => {
    void controlsRef.current!.beginInstall(installed, request);
  });
  await act(async () => {
    vi.advanceTimersByTime(11_000);
    refresh.resolve({ _tag: "Success", value: undefined });
  });
  expect(controlsRef.current!.status.kind).toBe("waiting");

  // Move the wall clock past the 12s deadline without flushing its timer.
  await act(async () => {
    vi.setSystemTime(13_000);
  });
  await screen.rerender(<Harness instanceId={codex} skills={staleCatalog} onInsert={onInsert} />);

  expect(onInsert).not.toHaveBeenCalled();
  expect(controlsRef.current!.status.kind).toBe("failed");
  await act(async () => {
    vi.advanceTimersByTime(2_000);
  });
  expect(onInsert).not.toHaveBeenCalled();
});
