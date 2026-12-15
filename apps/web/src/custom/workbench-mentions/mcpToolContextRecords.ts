import type { ComposerContextRecord, UnknownContextRecord } from "@t3tools/contracts";
import {
  sanitizeComposerContextLabel,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";

import { decodeMcpToolMentionItemId } from "./mentionItems";
import type { WorkbenchMentionChip } from "./workbenchMentionStore";

const WORKBENCH_MCP_TOOL_CONTEXT_KIND = "workbench-mcp-tool";
const MAX_DESCRIPTION_CHARS = 320;
const CLOSING_TAG_RE = /<\/workbench_mcp_tool\b/giu;
const ESCAPED_CLOSING_TAG_RE = /<\\\/workbench_mcp_tool\b/giu;

export interface McpToolContextPayload {
  readonly v: 1;
  readonly serverName: string;
  readonly toolName: string;
  readonly sourceLabel?: string;
  readonly description?: string;
  readonly title: string;
  readonly subtitle?: string;
  readonly content: string;
}

function sanitizeTagBody(text: string): string {
  return text.replace(CLOSING_TAG_RE, "<\\/workbench_mcp_tool");
}

function truncateDescription(raw: string | undefined): string | undefined {
  const cleaned = raw?.replace(/\s+/gu, " ").trim();
  if (!cleaned) return undefined;
  if (cleaned.length <= MAX_DESCRIPTION_CHARS) return cleaned;
  return `${cleaned.slice(0, MAX_DESCRIPTION_CHARS).trimEnd()}…`;
}

function resolveMcpToolChipMeta(chip: WorkbenchMentionChip): {
  readonly serverName: string;
  readonly toolName: string;
  readonly description?: string;
  readonly sourceLabel?: string;
} | null {
  const inline = chip.inlineMcpTool;
  if (inline) {
    const serverName = inline.serverName.trim();
    const toolName = inline.toolName.trim();
    if (serverName && toolName) {
      const description = truncateDescription(inline.description);
      const sourceLabel = inline.sourceLabel?.trim() || chip.sublabel?.trim() || undefined;
      return {
        serverName,
        toolName,
        ...(description ? { description } : {}),
        ...(sourceLabel ? { sourceLabel } : {}),
      };
    }
  }
  const decoded = decodeMcpToolMentionItemId(chip.itemId);
  if (!decoded) return null;
  const sourceLabel = chip.sublabel?.trim() || undefined;
  return {
    serverName: decoded.serverName,
    toolName: decoded.toolName,
    ...(sourceLabel ? { sourceLabel } : {}),
  };
}

export function buildMcpToolContextRecords(input: {
  readonly requestId: string;
  readonly chips: readonly WorkbenchMentionChip[];
}): readonly UnknownContextRecord[] {
  const records: UnknownContextRecord[] = [];
  for (const [index, chip] of input.chips.entries()) {
    const meta = resolveMcpToolChipMeta(chip);
    if (!meta) continue;
    const rawLabel = chip.label.trim() || `${meta.serverName} · ${meta.toolName}`;
    const label = sanitizeComposerContextLabel(rawLabel, WORKBENCH_MCP_TOOL_CONTEXT_KIND);
    const subtitle = meta.sourceLabel
      ? `${meta.serverName} · ${meta.sourceLabel}`
      : meta.serverName;
    const lines = [
      "用户在本轮显式指定调用以下 MCP 工具，请优先使用该工具完成当前任务：",
      `- MCP 服务器：${meta.serverName}${meta.sourceLabel ? `（${meta.sourceLabel}）` : ""}`,
      `- 工具名称：${meta.toolName}`,
    ];
    if (meta.description) {
      lines.push(`- 用途说明：${meta.description}`);
    }
    const content = `<workbench_mcp_tool>\n${sanitizeTagBody(lines.join("\n"))}\n</workbench_mcp_tool>`;
    const payload: McpToolContextPayload = {
      v: 1,
      serverName: meta.serverName,
      toolName: meta.toolName,
      ...(meta.sourceLabel ? { sourceLabel: meta.sourceLabel } : {}),
      ...(meta.description ? { description: meta.description } : {}),
      title: label,
      subtitle,
      content,
    };
    records.push({
      version: 1,
      kind: WORKBENCH_MCP_TOOL_CONTEXT_KIND,
      contextId: toKindScopedComposerContextId(
        WORKBENCH_MCP_TOOL_CONTEXT_KIND,
        `${input.requestId}-mcp-${String(index + 1)}`,
      ),
      label,
      payload,
    });
  }
  return records;
}

export function parseMcpToolContextRecord(
  record: ComposerContextRecord | undefined,
): { readonly label: string; readonly payload: McpToolContextPayload } | null {
  if (!record || record.kind !== WORKBENCH_MCP_TOOL_CONTEXT_KIND || !("payload" in record)) {
    return null;
  }
  const raw = record.payload;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (
    obj.v !== 1 ||
    typeof obj.serverName !== "string" ||
    typeof obj.toolName !== "string" ||
    typeof obj.content !== "string"
  ) {
    return null;
  }
  const serverName = obj.serverName.trim();
  const toolName = obj.toolName.trim();
  if (!serverName || !toolName) return null;
  const title =
    typeof obj.title === "string" && obj.title.trim().length > 0 ? obj.title.trim() : record.label;
  const subtitle =
    typeof obj.subtitle === "string" && obj.subtitle.trim().length > 0
      ? obj.subtitle.trim()
      : undefined;
  const sourceLabel =
    typeof obj.sourceLabel === "string" && obj.sourceLabel.trim().length > 0
      ? obj.sourceLabel.trim()
      : undefined;
  const description =
    typeof obj.description === "string" && obj.description.trim().length > 0
      ? obj.description.trim()
      : undefined;
  return {
    label: record.label,
    payload: {
      v: 1,
      serverName,
      toolName,
      ...(sourceLabel ? { sourceLabel } : {}),
      ...(description ? { description } : {}),
      title,
      ...(subtitle ? { subtitle } : {}),
      content: obj.content,
    },
  };
}

export function stripMcpToolTagForDisplay(content: string): string {
  const trimmed = content.trim();
  const openTag = "<workbench_mcp_tool>";
  const closeTag = "</workbench_mcp_tool>";
  const inner =
    trimmed.startsWith(openTag) && trimmed.endsWith(closeTag)
      ? trimmed.slice(openTag.length, trimmed.length - closeTag.length).trim()
      : trimmed;
  return inner.replace(ESCAPED_CLOSING_TAG_RE, "</workbench_mcp_tool");
}
