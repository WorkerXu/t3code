import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useEffect, useRef, useState } from "react";

import { useStableCallback } from "../../hooks/useStableCallback";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { fetchThreadLaunchRelations, fetchWorkbenchHealth, type ThreadLaunchRelation } from "./api";

const EMPTY_RELATIONS: ReadonlyArray<ThreadLaunchRelation> = Object.freeze([]);
const REVISION_DEBOUNCE_MS = 150;

interface LaunchRelationsState {
  readonly key: string;
  readonly relations: ReadonlyArray<ThreadLaunchRelation>;
  readonly truncated: boolean;
}

export function useThreadLaunchRelations(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly showLineage: boolean;
  readonly revisionKey: string;
}): {
  readonly relations: ReadonlyArray<ThreadLaunchRelation>;
  readonly truncated: boolean;
  readonly refresh: () => void;
} {
  const localEnvironmentId = useAtomValue(localEnvironmentIdAtom);
  const enabled = input.showLineage && localEnvironmentId !== null;
  const key = `${localEnvironmentId ?? ""}\u0000${input.environmentId}\u0000${input.threadId}`;
  const [state, setState] = useState<LaunchRelationsState | null>(null);
  const [refreshToken, setRefreshToken] = useState(0);
  const previousThreadKeyRef = useRef<string | null>(null);
  const previousRefreshTokenRef = useRef(refreshToken);
  const previousRevisionKeyRef = useRef(input.revisionKey);

  const refresh = useStableCallback(() => {
    setRefreshToken((value) => value + 1);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches sidecar metadata after a thread gains launch entries
  useEffect(() => {
    if (!enabled || localEnvironmentId === null) return;
    const controller = new AbortController();
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const load = async () => {
      const health = await fetchWorkbenchHealth();
      if (
        cancelled ||
        controller.signal.aborted ||
        health === null ||
        health.localEnvironmentId !== localEnvironmentId
      ) {
        if (!cancelled && !controller.signal.aborted) {
          setState({ key, relations: EMPTY_RELATIONS, truncated: false });
        }
        return;
      }
      try {
        const result = await fetchThreadLaunchRelations({
          environmentId: localEnvironmentId,
          threadId: input.threadId,
          ...(input.environmentId !== localEnvironmentId
            ? { threadEnvironmentId: input.environmentId }
            : {}),
          signal: controller.signal,
        });
        if (!cancelled && !controller.signal.aborted) {
          setState({ key, relations: result.relations, truncated: result.truncated });
        }
      } catch {
        if (!cancelled && !controller.signal.aborted) {
          setState({ key, relations: EMPTY_RELATIONS, truncated: false });
        }
      }
    };

    const threadChanged = previousThreadKeyRef.current !== key;
    const refreshRequested = previousRefreshTokenRef.current !== refreshToken;
    const revisionChanged = previousRevisionKeyRef.current !== input.revisionKey;
    previousThreadKeyRef.current = key;
    previousRefreshTokenRef.current = refreshToken;
    previousRevisionKeyRef.current = input.revisionKey;
    if (threadChanged || refreshRequested) {
      void load();
    } else {
      timer = setTimeout(() => void load(), revisionChanged ? REVISION_DEBOUNCE_MS : 0);
    }

    return () => {
      cancelled = true;
      controller.abort();
      if (timer !== null) clearTimeout(timer);
    };
  }, [
    enabled,
    input.environmentId,
    input.threadId,
    input.revisionKey,
    key,
    localEnvironmentId,
    refreshToken,
  ]);

  const current = enabled && state?.key === key ? state : null;
  return {
    relations: current?.relations ?? EMPTY_RELATIONS,
    truncated: current?.truncated ?? false,
    refresh,
  };
}
