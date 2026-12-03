import type { EnvironmentId } from "@t3tools/contracts";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { bindProjectMemory } from "./api";

function looksLikeScratchPath(workspaceRoot: string): boolean {
  const normalized = workspaceRoot.replaceAll("\\", "/").replace(/\/+$/u, "");
  return normalized.includes("/.t3/scratch/") || normalized.endsWith("/.t3/scratch");
}

/**
 * Automatically enables the unified Hindsight project bank when a new local
 * non-scratch project is created. Uses ensureMode so existing manual mappings
 * are never overwritten, and swallows sidecar errors so project creation never
 * fails when the sidecar is unavailable.
 */
export function autoBindNewLocalProjectHindsight(input: {
  readonly environmentId: EnvironmentId;
  readonly workspaceRoot: string;
}): void {
  const trimmedRoot = input.workspaceRoot.trim();
  if (trimmedRoot.length === 0 || looksLikeScratchPath(trimmedRoot)) return;
  const localEnvironmentId = appAtomRegistry.get(localEnvironmentIdAtom);
  if (localEnvironmentId === null || input.environmentId !== localEnvironmentId) return;

  void bindProjectMemory({
    environmentId: input.environmentId,
    workspaceRoot: trimmedRoot,
    ensureMode: true,
  }).catch(() => {
    // Non-fatal: users can always enable or inspect the binding in Project Settings.
  });
}
