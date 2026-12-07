/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom worktree quick Git action runner */
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, GitRunStackedActionResult, ThreadId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";

import { m } from "../../i18n/messages";
import { randomUUID } from "../../lib/utils";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { vcsActionManager, vcsEnvironment } from "../../state/vcs";

export type WorktreeNativeGitActionKind = "commit" | "commit_push" | "push";

export type WorktreeNativeGitActionOutcome =
  | { readonly ok: true; readonly result: GitRunStackedActionResult }
  | { readonly ok: false; readonly message: string };

export async function refreshWorktreeVcsStatus(input: {
  readonly environmentId: EnvironmentId;
  readonly worktreePath: string;
  readonly repositoryPath: string;
}): Promise<void> {
  const uniquePaths = [
    ...new Set([input.worktreePath, input.repositoryPath].filter((value) => value.length > 0)),
  ];
  await Promise.all(
    uniquePaths.map((cwd) =>
      runAtomCommand(
        appAtomRegistry,
        vcsEnvironment.refreshStatus,
        { environmentId: input.environmentId, input: { cwd } },
        { reportFailure: false },
      ).catch(() => undefined),
    ),
  );
}

export async function runNativeWorktreeGitAction(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly worktreePath: string;
  readonly repositoryPath: string;
  readonly action: WorktreeNativeGitActionKind;
  readonly expectedBranch?: string | null;
}): Promise<WorktreeNativeGitActionOutcome> {
  const command = vcsActionManager.runStackedAction({
    environmentId: input.environmentId,
    cwd: input.worktreePath,
  });

  const result = await runAtomCommand(
    appAtomRegistry,
    command,
    {
      actionId: randomUUID(),
      action: input.action,
      featureBranch: false,
      ...(input.expectedBranch ? { expectedBranch: input.expectedBranch } : {}),
      threadId: input.threadId,
    },
    { reportFailure: false },
  );

  if (AsyncResult.isFailure(result)) {
    if (isAtomCommandInterrupted(result)) {
      return { ok: false, message: "操作已取消。" };
    }
    const error = squashAtomCommandFailure(result);
    return {
      ok: false,
      message: thrownErrorMessage(error, m) ?? "执行 Git 操作失败。",
    };
  }

  await refreshWorktreeVcsStatus({
    environmentId: input.environmentId,
    worktreePath: input.worktreePath,
    repositoryPath: input.repositoryPath,
  });

  return { ok: true, result: result.value };
}
