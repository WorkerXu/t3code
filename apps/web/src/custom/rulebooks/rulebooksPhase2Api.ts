import { requestRulebooksJson } from "./api";
import { useRulebooksStore } from "./rulebooksStore";

export type InboxStatus = "open" | "processed" | "archived";
export interface InboxItem {
  id: string;
  status: InboxStatus;
  quote: string;
  note: string;
  sourceRole: "manual" | "user" | "assistant";
  createdAt: string;
  updatedAt: string;
  sourceThreadId: string | null;
  sourceThreadTitle: string | null;
  sourceMessageId: string | null;
  repoNames: string[];
  targetPackId: string | null;
  filePath: string;
}
export interface InboxListing {
  items: InboxItem[];
  openCount: number;
  processedCount: number;
  archivedCount: number;
}
export interface Banks {
  available: boolean;
  reason: string | null;
  banks: { id: string; name: string }[];
  suggestedBankId: string | null;
}
export interface Evidence {
  bankId: string;
  query: string;
  synthesis: string;
  generatedAt: string;
  resolvedWorktreeCount: number;
  memories: {
    id: string;
    text: string;
    context: string | null;
    occurredStart: string | null;
    mentionedAt: string | null;
    documentId: string | null;
    resolvedRepos: string[];
    matchedTargetRepos: string[];
    relevance: "repo_matched" | "untagged_or_general";
  }[];
  mentalModels: { id: string; name: string; text: string }[];
}
export interface Handoff {
  repoDir: string;
  prompt: string;
  handoffFilePath: string | null;
  targetSkillPath: string;
  bindingsPath: string;
  selectedInboxCount: number;
  evidenceCount: number;
}

export function listInbox(environmentId: string, signal: AbortSignal, countsOnly = false) {
  return requestRulebooksJson<InboxListing>(
    `/inbox?${new URLSearchParams({ environmentId, status: countsOnly ? "open" : "all", countsOnly: String(countsOnly) })}`,
    { signal },
  );
}
export function listBanks(environmentId: string, signal: AbortSignal, workspaceRoot?: string) {
  const params = new URLSearchParams({ environmentId });
  if (workspaceRoot) params.set("workspaceRoot", workspaceRoot);
  return requestRulebooksJson<Banks>(`/hindsight-banks?${params}`, {
    signal,
  });
}
export async function saveCapture(
  environmentId: string,
  input: Pick<InboxItem, "quote" | "note" | "sourceRole" | "targetPackId"> &
    Partial<Pick<InboxItem, "sourceThreadId" | "sourceThreadTitle" | "sourceMessageId">> & {
      repoNames: readonly string[];
    },
) {
  await requestRulebooksJson("/inbox", {
    method: "POST",
    body: JSON.stringify({ environmentId, ...input }),
  });
  useRulebooksStore.getState().notifyInboxChanged();
}
export async function changeInboxStatus(
  environmentId: string,
  id: string,
  status: InboxStatus | "delete",
) {
  const remove = status === "delete";
  await requestRulebooksJson(remove ? "/inbox/delete" : "/inbox/item", {
    method: remove ? "POST" : "PATCH",
    body: JSON.stringify({ environmentId, id, status }),
  });
  useRulebooksStore.getState().notifyInboxChanged();
}
export function harvestEvidence(
  input: {
    environmentId: string;
    bankId: string;
    query: string;
    repoNames: string[];
    targetPackId: string | null;
    budget: string;
  },
  signal: AbortSignal,
) {
  return requestRulebooksJson<Evidence>("/harvest-evidence", {
    method: "POST",
    body: JSON.stringify(input),
    signal,
  });
}
export function prepareHandoff(
  input: {
    environmentId: string;
    targetPackId: string | null;
    newPackTitle?: string;
    newPackId?: string;
    repoNames: string[];
    inboxIds: string[];
    evidence: Evidence | null;
  },
  signal: AbortSignal,
) {
  return requestRulebooksJson<Handoff>("/prepare-handoff", {
    method: "POST",
    body: JSON.stringify(input),
    signal,
  });
}
