import { createFileRoute } from "@tanstack/react-router";
import { ProjectId, ThreadId } from "@t3tools/contracts";

import { KnowledgePage, type KnowledgeSearchParams } from "../custom/knowledge/KnowledgePage";

function parseOptionalString(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export const Route = createFileRoute("/_chat/knowledge")({
  validateSearch: (search: Record<string, unknown>): KnowledgeSearchParams => {
    const cwd = parseOptionalString(search.cwd);
    const rawThreadId = parseOptionalString(search.threadId);
    const rawProjectId = parseOptionalString(search.projectId);
    const returnTo = parseOptionalString(search.returnTo);
    const bankId = parseOptionalString(search.bankId);
    const pageId = parseOptionalString(search.pageId);
    return {
      ...(cwd !== undefined ? { cwd } : {}),
      ...(rawThreadId !== undefined ? { threadId: ThreadId.make(rawThreadId) } : {}),
      ...(rawProjectId !== undefined ? { projectId: ProjectId.make(rawProjectId) } : {}),
      ...(returnTo !== undefined ? { returnTo } : {}),
      ...(bankId !== undefined ? { bankId } : {}),
      ...(pageId !== undefined ? { pageId } : {}),
    };
  },
  component: KnowledgeRoutePage,
});

function KnowledgeRoutePage() {
  const search = Route.useSearch();
  return <KnowledgePage search={search} />;
}
