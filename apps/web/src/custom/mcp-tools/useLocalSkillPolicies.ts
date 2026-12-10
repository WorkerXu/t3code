import { useEffect, useState } from "react";

import { fetchLocalSkillPolicies } from "./toolsApi";

const MAX_POLICY_BATCH_SIZE = 256;
const EMPTY_POLICY_PATH_SET: ReadonlySet<string> = new Set();

export function useLocalSkillPolicies(input: {
  readonly environmentId: string;
  readonly enabled: boolean;
  readonly skillPaths: ReadonlyArray<string>;
  readonly refreshKey?: string | undefined;
  readonly mode?: "codex" | "antigravity" | undefined;
}): ReadonlySet<string> {
  const { environmentId, enabled, skillPaths, refreshKey = "", mode = "codex" } = input;
  const [policyState, setPolicyState] = useState<{
    readonly environmentId: string;
    readonly key: string;
    readonly manualOnlyPaths: ReadonlySet<string>;
  } | null>(null);

  const uniquePaths = new Set<string>();
  for (const rawPath of skillPaths) {
    if (typeof rawPath !== "string") continue;
    if (rawPath.trim().length === 0) continue;
    uniquePaths.add(rawPath);
  }
  const sortedPaths = [...uniquePaths].sort((left, right) => left.localeCompare(right));
  const pathsPayload = enabled && sortedPaths.length > 0 ? JSON.stringify(sortedPaths) : "";
  const requestKey = pathsPayload
    ? `${environmentId}\0${mode}\0${refreshKey}\0${pathsPayload}`
    : "";

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads Codex local skill manual-only policies from Sidecar when local skills or provider snapshots change
  useEffect(() => {
    if (!enabled || !requestKey || !pathsPayload) return;

    let paths: string[];
    try {
      paths = JSON.parse(pathsPayload) as string[];
    } catch {
      return;
    }
    if (paths.length === 0) return;

    const controller = new AbortController();
    const chunks: string[][] = [];
    for (let offset = 0; offset < paths.length; offset += MAX_POLICY_BATCH_SIZE) {
      chunks.push(paths.slice(offset, offset + MAX_POLICY_BATCH_SIZE));
    }

    void Promise.all(
      chunks.map((chunk) =>
        fetchLocalSkillPolicies({
          environmentId,
          skillPaths: chunk,
          signal: controller.signal,
        }),
      ),
    )
      .then((responses) => {
        if (controller.signal.aborted) return;
        const nextManualPaths = new Set<string>();
        let validResponse = false;
        for (const res of responses) {
          const map = res?.policiesByPath;
          if (!map || typeof map !== "object") continue;
          validResponse = true;
          for (const [skillPath, policy] of Object.entries(map)) {
            const isManualOnly =
              mode === "antigravity"
                ? policy && typeof policy === "object" && policy.disableModelInvocation === true
                : policy && typeof policy === "object" && policy.codexManualOnly === true;
            if (isManualOnly) {
              nextManualPaths.add(skillPath);
            }
          }
        }
        if (!validResponse) return;
        setPolicyState({
          environmentId,
          key: requestKey,
          manualOnlyPaths: nextManualPaths,
        });
      })
      .catch(() => {
        // Degrade silently on remote environments, offline Sidecar, or request errors.
      });

    return () => {
      controller.abort();
    };
  }, [enabled, environmentId, mode, pathsPayload, requestKey]);

  if (!enabled || sortedPaths.length === 0) {
    return EMPTY_POLICY_PATH_SET;
  }
  if (policyState !== null && policyState.environmentId === environmentId) {
    return policyState.manualOnlyPaths;
  }
  return EMPTY_POLICY_PATH_SET;
}
