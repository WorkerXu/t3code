import { createFileRoute } from "@tanstack/react-router";
import { ProjectId, ThreadId } from "@t3tools/contracts";

import { AgentDocsPage, type AgentDocsSearchParams } from "../custom/agent-docs/AgentDocsPage";

function parseOptionalString(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export const Route = createFileRoute("/_chat/agent-docs")({
  validateSearch: (search: Record<string, unknown>): AgentDocsSearchParams => {
    const cwd = parseOptionalString(search.cwd);
    const rawThreadId = parseOptionalString(search.threadId);
    const rawProjectId = parseOptionalString(search.projectId);
    const returnTo = parseOptionalString(search.returnTo);
    return {
      ...(cwd !== undefined ? { cwd } : {}),
      ...(rawThreadId !== undefined ? { threadId: ThreadId.make(rawThreadId) } : {}),
      ...(rawProjectId !== undefined ? { projectId: ProjectId.make(rawProjectId) } : {}),
      ...(returnTo !== undefined ? { returnTo } : {}),
    };
  },
  component: AgentDocsRoutePage,
});

function AgentDocsRoutePage() {
  const search = Route.useSearch();
  return <AgentDocsPage search={search} />;
}
