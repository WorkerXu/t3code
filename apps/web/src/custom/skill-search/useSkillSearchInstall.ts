import { isProviderSkillUserInvocable } from "@t3tools/client-runtime/providerSkills";
import type { EnvironmentId, ProviderInstanceId, ServerProviderSkill } from "@t3tools/contracts";
import { msg } from "gt-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { m } from "../../i18n/messages";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { fetchWorkbenchHealth, getCachedWorkbenchHealth, type WorkbenchInstallResult } from "./api";

const SKILL_REFRESH_TIMEOUT_MS = 12_000;

export interface SkillSearchRequest {
  readonly rangeStart: number;
  readonly rangeEnd: number;
  readonly expectedText: string;
}

export type SkillInstallStatus =
  | { readonly kind: "idle" }
  | { readonly kind: "waiting" }
  | { readonly kind: "failed"; readonly message: string; readonly retryable: boolean };

interface PendingInstall {
  readonly skillName: string;
  readonly request: SkillSearchRequest;
  readonly context: {
    readonly environmentId: EnvironmentId;
    readonly instanceId: ProviderInstanceId | null;
    readonly cwd: string | null;
  };
  readonly generation: number;
  readonly refreshDone: boolean;
  /** Fixed for this generation; finishing the refresh must not extend the wait. */
  readonly deadlineAt: number;
  /** A timed-out or failed wait never inserts; only an explicit retry re-arms it. */
  readonly expired: boolean;
}

/**
 * The pinned `$` entry only exists on the machine that hosts the sidecar.
 * Unknown (still probing) or unreachable both mean hidden, so a remote browser
 * never sees an entry it cannot use.
 */
export function useWorkbenchLocalEnvironment(
  environmentId: EnvironmentId | null,
  probeToken?: unknown,
): boolean {
  const [localEnvironmentId, setLocalEnvironmentId] = useState<string | null | undefined>(() => {
    const cached = getCachedWorkbenchHealth();
    return cached === undefined ? undefined : (cached?.localEnvironmentId ?? null);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the sidecar health probe is an external system this page can only poll
  useEffect(() => {
    void probeToken;
    if (environmentId === null) return;
    let active = true;
    void fetchWorkbenchHealth().then((health) => {
      if (active) setLocalEnvironmentId(health?.ok === true ? health.localEnvironmentId : null);
    });
    return () => {
      active = false;
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- the token exists only to re-run this external probe
  }, [environmentId, probeToken]);
  return (
    environmentId !== null &&
    localEnvironmentId !== undefined &&
    localEnvironmentId === environmentId
  );
}

/**
 * Installs write to disk, so the catalog the composer filters comes from a
 * forced refresh. The chip is only inserted once the refreshed catalog holds
 * the skill and the provider says a user may invoke it.
 */
export function useSkillSearchInstall(options: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId | null;
  readonly cwd: string | null;
  readonly skills: ReadonlyArray<ServerProviderSkill>;
  readonly onInsert: (skillName: string, request: SkillSearchRequest) => boolean;
}) {
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });
  const [pending, setPending] = useState<PendingInstall | null>(null);
  const [status, setStatus] = useState<SkillInstallStatus>({ kind: "idle" });
  const generationRef = useRef(0);
  const insert = useEffectEvent(options.onInsert);

  const refresh = async (generation: number, context: PendingInstall["context"]) => {
    if (context.instanceId === null) {
      if (generationRef.current === generation) {
        setStatus({
          kind: "failed",
          message: m(msg("当前没有可刷新的本机智能体实例。")),
          retryable: false,
        });
      }
      return;
    }
    setStatus({ kind: "waiting" });
    const result = await refreshProviders({
      environmentId: context.environmentId,
      input: {
        instanceId: context.instanceId,
        ...(context.cwd === null ? {} : { cwd: context.cwd }),
        fresh: true,
      },
    });
    // A newer install, a context switch, or a timeout owns the state now.
    if (generationRef.current !== generation) return;
    if (result._tag === "Failure") {
      generationRef.current += 1;
      setPending((current) =>
        current !== null && current.generation === generation
          ? { ...current, expired: true }
          : current,
      );
      setStatus({
        kind: "failed",
        message: m(msg("技能已写入，但本机技能清单刷新失败。")),
        retryable: true,
      });
      return;
    }
    setPending((current) =>
      current !== null && current.generation === generation
        ? { ...current, refreshDone: true }
        : current,
    );
  };

  const beginInstall = async (installed: WorkbenchInstallResult, request: SkillSearchRequest) => {
    const generation = generationRef.current + 1;
    generationRef.current = generation;
    const context = {
      environmentId: options.environmentId,
      instanceId: options.instanceId,
      cwd: options.cwd,
    };
    setPending({
      skillName: installed.skillName,
      request,
      context,
      generation,
      refreshDone: false,
      deadlineAt: Date.now() + SKILL_REFRESH_TIMEOUT_MS,
      expired: false,
    });
    setStatus({ kind: "waiting" });
    await refresh(generation, context);
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a session or folder switch invalidates a wait on the old catalog
  useEffect(() => {
    if (pending === null) return;
    const matches =
      pending.context.environmentId === options.environmentId &&
      pending.context.instanceId === options.instanceId &&
      pending.context.cwd === options.cwd;
    if (matches) return;
    generationRef.current += 1;
    // oxlint-disable-next-line react/set-state-in-effect -- a prop change invalidates the pending install
    setPending(null);
    setStatus({
      kind: "failed",
      message: m(msg("会话已经切换，安装结果不会再插入原来的草稿。")),
      retryable: false,
    });
  }, [pending, options.environmentId, options.instanceId, options.cwd]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- waits on the server catalog the forced refresh is delivering
  useEffect(() => {
    // The stale pre-refresh catalog is never good enough: the forced refresh
    // must have resolved in this exact generation first.
    if (pending === null || !pending.refreshDone || pending.expired) return;
    if (generationRef.current !== pending.generation) return;
    if (
      pending.context.environmentId !== options.environmentId ||
      pending.context.instanceId !== options.instanceId ||
      pending.context.cwd !== options.cwd
    ) {
      return;
    }
    // A catalog update can arrive after the fixed deadline but before the
    // timeout callback runs. It must not revive an expired auto-insert.
    if (Date.now() >= pending.deadlineAt) {
      generationRef.current += 1;
      // oxlint-disable-next-line react/set-state-in-effect -- a late catalog update expires the pending auto-insert
      setPending((current) =>
        current !== null && current.generation === pending.generation
          ? { ...current, expired: true }
          : current,
      );
      setStatus({
        kind: "failed",
        message: m(
          msg`技能已安装，但刷新后清单里仍没有可调用的「${{ name: pending.skillName }}」。`,
        ),
        retryable: true,
      });
      return;
    }
    const skill = options.skills.find((candidate) => candidate.name === pending.skillName);
    if (skill === undefined || !isProviderSkillUserInvocable(skill)) return;
    const applied = insert(skill.name, pending.request);
    generationRef.current += 1;
    setPending(null);
    setStatus(
      applied
        ? { kind: "idle" }
        : {
            kind: "failed",
            message: m(msg`草稿内容已经改变，没能插入 Skill 芯片。`),
            retryable: false,
          },
    );
  }, [pending, options.skills, options.environmentId, options.instanceId, options.cwd]);

  const pendingGeneration = pending?.generation ?? null;
  const pendingDeadlineAt = pending?.deadlineAt ?? null;
  const pendingSkillName = pending?.skillName ?? null;
  const pendingExpired = pending?.expired ?? false;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps one fixed deadline timer in step with the server catalog wait
  useEffect(() => {
    if (pendingGeneration === null || pendingDeadlineAt === null || pendingExpired) return;
    if (generationRef.current !== pendingGeneration) return;
    const remaining = Math.max(0, pendingDeadlineAt - Date.now());
    const timer = window.setTimeout(() => {
      if (generationRef.current !== pendingGeneration) return;
      generationRef.current += 1;
      // Keep the install for an explicit retry, but never insert from it late.
      setPending((current) =>
        current !== null && current.generation === pendingGeneration
          ? { ...current, expired: true }
          : current,
      );
      setStatus({
        kind: "failed",
        message: m(
          msg`技能已安装，但刷新后清单里仍没有可调用的「${{ name: pendingSkillName ?? "" }}」。`,
        ),
        retryable: true,
      });
    }, remaining);
    return () => window.clearTimeout(timer);
  }, [pendingGeneration, pendingDeadlineAt, pendingSkillName, pendingExpired]);

  return {
    status,
    beginInstall,
    retryRefresh: () => {
      const current = pending;
      if (current === null) return;
      const generation = generationRef.current + 1;
      generationRef.current = generation;
      setPending({
        ...current,
        generation,
        refreshDone: false,
        deadlineAt: Date.now() + SKILL_REFRESH_TIMEOUT_MS,
        expired: false,
      });
      setStatus({ kind: "waiting" });
      void refresh(generation, current.context);
    },
    dismissStatus: () => {
      generationRef.current += 1;
      setPending(null);
      setStatus({ kind: "idle" });
    },
  };
}
