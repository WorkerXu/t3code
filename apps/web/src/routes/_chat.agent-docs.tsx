import { createFileRoute } from "@tanstack/react-router";
import { ProjectId, ThreadId } from "@t3tools/contracts";

import {
  AgentDocsPage,
  type AgentDocsSearchParams,
  type AgentDocsTabId,
} from "../custom/agent-docs/AgentDocsPage";

function parseTab(raw: unknown): AgentDocsTabId | undefined {
  if (raw === "docs" || raw === "rules" || raw === "magpie") {
    return raw;
  }
  return undefined;
}

function parseOptionalString(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export const Route = createFileRoute("/_chat/agent-docs")({
  validateSearch: (search: Record<string, unknown>): AgentDocsSearchParams => {
    const tab = parseTab(search.tab);
    const cwd = parseOptionalString(search.cwd);
    const rawThreadId = parseOptionalString(search.threadId);
    const rawProjectId = parseOptionalString(search.projectId);
    const returnTo = parseOptionalString(search.returnTo);
    return {
      ...(tab !== undefined ? { tab } : {}),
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
