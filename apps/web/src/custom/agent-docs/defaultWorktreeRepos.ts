import type { WorktreeRepositoryChoice } from "@t3tools/client-runtime/state/thread-repositories";

export function applyDefaultAgentDocsRepository(input: {
  readonly choices: ReadonlyArray<WorktreeRepositoryChoice> | null;
  readonly drafted: ReadonlyArray<string> | undefined;
  readonly remembered: ReadonlyArray<string> | null | undefined;
}): ReadonlyArray<string> | undefined {
  if (input.drafted !== undefined) {
    return input.drafted;
  }
  const normalizedRemembered = input.remembered ?? undefined;
  if (!input.choices || input.choices.length === 0) {
    return normalizedRemembered;
  }
  const agentDocsChoice = input.choices.find((choice) => choice.name === "agent-docs");
  if (!agentDocsChoice) {
    return normalizedRemembered;
  }
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const repoPath of normalizedRemembered ?? []) {
    if (seen.has(repoPath)) continue;
    seen.add(repoPath);
    merged.push(repoPath);
  }
  if (!seen.has(agentDocsChoice.repositoryPath)) {
    merged.push(agentDocsChoice.repositoryPath);
  }
  return merged;
}
