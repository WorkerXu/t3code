import type { WorkbenchTargetMode } from "./api";
import type { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";

export interface SkillInstallPayload {
  /** The exact target context; a later active-instance switch must not retarget it. */
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly driver: string | null;
  readonly cwd: string | null;
  readonly source: string;
  readonly skillId: string;
  readonly name: string;
  readonly commitSha: string;
  readonly targetMode: WorkbenchTargetMode;
  readonly manualOnly: boolean;
}

export type FrozenInstallRequest = SkillInstallPayload;

/**
 * The install click freezes everything the request needs. Nothing read from
 * mutable dialog state after this point can mix a new selection with an old
 * preview.
 */
export function freezeInstallPayload(input: SkillInstallPayload): Readonly<SkillInstallPayload> {
  return Object.freeze({
    environmentId: input.environmentId,
    instanceId: input.instanceId,
    driver: input.driver,
    cwd: input.cwd,
    source: input.source,
    skillId: input.skillId,
    name: input.name,
    commitSha: input.commitSha,
    targetMode: input.targetMode,
    manualOnly: input.manualOnly,
  });
}

export function installPayloadMatchesContext(
  payload: Readonly<SkillInstallPayload>,
  context: {
    readonly environmentId: EnvironmentId;
    readonly instanceId: ProviderInstanceId | null;
    readonly cwd: string | null;
  },
): boolean {
  return (
    context.instanceId !== null &&
    payload.environmentId === context.environmentId &&
    payload.instanceId === context.instanceId &&
    payload.cwd === context.cwd
  );
}

export interface PreviewRequestToken {
  readonly sequence: number;
  readonly signal: AbortSignal;
}

/**
 * One preview at a time: starting a new one aborts the old request, and only
 * the newest sequence may write to the dialog.
 */
export class PreviewRequests {
  #next = 0;
  #controller: AbortController | null = null;

  begin(): PreviewRequestToken {
    this.#controller?.abort();
    const controller = new AbortController();
    this.#controller = controller;
    this.#next += 1;
    return { sequence: this.#next, signal: controller.signal };
  }

  isCurrent(sequence: number): boolean {
    return sequence === this.#next && this.#controller !== null && !this.#controller.signal.aborted;
  }

  cancel(): void {
    this.#controller?.abort();
    this.#next += 1;
  }
}
