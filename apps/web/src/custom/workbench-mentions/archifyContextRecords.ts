import type { ComposerContextRecord, UnknownContextRecord } from "@t3tools/contracts";
import {
  sanitizeComposerContextLabel,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";

import {
  MAX_ARCHIFY_NODES_PER_CHIP,
  type InlineArchifyNodeEntry,
  type InlineArchifyPayload,
  type WorkbenchMentionChip,
} from "./workbenchMentionStore";

export const WORKBENCH_ARCHIFY_NODE_CONTEXT_KIND = "workbench-archify-node";
export const WORKBENCH_ARCHIFY_DIFF_CONTEXT_KIND = "workbench-archify-diff";
export const MAX_ARCHIFY_CONTEXT_PAYLOAD_CHARS = 48_000;

const MAX_SHORT_META_CHARS = 240;
const MAX_PATH_META_CHARS = 512;
const MAX_NODE_EXPLANATION_CHARS = 2_400;
const MAX_SOURCES_PER_NODE = 20;
const MAX_EDGES_PER_DIRECTION = 24;
const MAX_DIFF_FILES = 120;
const MAX_DIFF_MODULES = 40;

const NODE_CLOSING_TAG_RE = /<\/workbench_archify_node\b/giu;
const NODE_ESCAPED_CLOSE_RE = /<\\\/workbench_archify_node\b/giu;
const DIFF_CLOSING_TAG_RE = /<\/workbench_archify_diff\b/giu;
const DIFF_ESCAPED_CLOSE_RE = /<\\\/workbench_archify_diff\b/giu;

export interface ArchifyNodeContextPayload {
  readonly v: 1;
  readonly kind: "nodes";
  readonly diagramTitle: string;
  readonly diagramPath: string;
  readonly blueprintPath?: string;
  readonly repoRoot?: string;
  readonly nodeCount: number;
  readonly nodeLabels: readonly string[];
  readonly title: string;
  readonly subtitle?: string;
  readonly content: string;
}

export interface ArchifyDiffContextPayload {
  readonly v: 1;
  readonly kind: "diff";
  readonly repoName: string;
  readonly repoPath: string;
  readonly diffKind: "branch" | "unstaged" | "commit" | "turn";
  readonly branchName?: string;
  readonly baseRef?: string;
  readonly headSha?: string;
  readonly recommendedSkill: "archify-pr" | "archify-compare";
  readonly totalChangedFiles: number;
  readonly totalAdditions: number;
  readonly totalDeletions: number;
  readonly title: string;
  readonly subtitle?: string;
  readonly content: string;
}

export type ParsedArchifyContextRecord =
  | {
      readonly kind: "node";
      readonly label: string;
      readonly payload: ArchifyNodeContextPayload;
    }
  | {
      readonly kind: "diff";
      readonly label: string;
      readonly payload: ArchifyDiffContextPayload;
    };

function truncateText(raw: string | null | undefined, maxChars: number): string {
  const cleaned = (raw ?? "").trim();
  if (!cleaned) return "";
  if (cleaned.length <= maxChars) return cleaned;
  if (maxChars <= 1) return cleaned.slice(0, maxChars);
  return `${cleaned.slice(0, maxChars - 1).trimEnd()}…`;
}

function truncateSingleLine(raw: string | null | undefined, maxChars: number): string {
  return truncateText((raw ?? "").replace(/\s+/gu, " "), maxChars);
}

function sanitizeNodeTagBody(text: string): string {
  return text.replace(NODE_CLOSING_TAG_RE, "<\\/workbench_archify_node");
}

function sanitizeDiffTagBody(text: string): string {
  return text.replace(DIFF_CLOSING_TAG_RE, "<\\/workbench_archify_diff");
}

function wrapTaggedContent(tagName: string, body: string): string {
  return `<${tagName}>\n${body}\n</${tagName}>`;
}

function fitTaggedPayloadWithinLimit<T extends { readonly content: string }>(
  buildPayload: (content: string) => T,
  tagName: string,
  sanitizedBody: string,
  maxSerializedChars = MAX_ARCHIFY_CONTEXT_PAYLOAD_CHARS,
): T {
  const fullPayload = buildPayload(wrapTaggedContent(tagName, sanitizedBody));
  if (JSON.stringify(fullPayload).length <= maxSerializedChars) {
    return fullPayload;
  }

  const truncationSuffix = "\n…（上下文已截断以符合长度上限）";
  const emptyPayload = buildPayload(wrapTaggedContent(tagName, truncationSuffix.trim()));
  if (JSON.stringify(emptyPayload).length > maxSerializedChars) {
    return buildPayload(wrapTaggedContent(tagName, "…"));
  }

  let low = 0;
  let high = sanitizedBody.length;
  let best = emptyPayload;

  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const candidateBody = `${sanitizedBody.slice(0, mid).trimEnd()}${truncationSuffix}`;
    const candidate = buildPayload(wrapTaggedContent(tagName, candidateBody));
    if (JSON.stringify(candidate).length <= maxSerializedChars) {
      best = candidate;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return best;
}

function deduplicateNodes(
  nodes: readonly InlineArchifyNodeEntry[],
): readonly InlineArchifyNodeEntry[] {
  const seen = new Set<string>();
  const out: InlineArchifyNodeEntry[] = [];
  for (const node of nodes) {
    const id = node.nodeId.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(node);
    if (out.length >= MAX_ARCHIFY_NODES_PER_CHIP) break;
  }
  return out;
}

function formatSourceLocation(source: {
  readonly path: string;
  readonly line?: number;
  readonly endLine?: number;
  readonly label?: string;
}): string {
  const path = truncateSingleLine(source.path, MAX_PATH_META_CHARS);
  if (!path) return "";
  const linePart =
    typeof source.line === "number" && Number.isFinite(source.line) && source.line > 0
      ? typeof source.endLine === "number" &&
        Number.isFinite(source.endLine) &&
        source.endLine >= source.line
        ? `:${Math.floor(source.line)}-${Math.floor(source.endLine)}`
        : `:${Math.floor(source.line)}`
      : "";
  const labelPart = source.label ? ` (${truncateSingleLine(source.label, 80)})` : "";
  return `${path}${linePart}${labelPart}`;
}

function diffKindLabel(kind: "branch" | "unstaged" | "commit" | "turn"): string {
  switch (kind) {
    case "branch":
      return "分支对比";
    case "unstaged":
      return "未提交变更";
    case "commit":
      return "提交变更";
    case "turn":
      return "本轮变更";
  }
}

function buildArchifyNodeRecord(
  requestId: string,
  index: number,
  chip: WorkbenchMentionChip,
  inline: Extract<InlineArchifyPayload, { readonly kind: "nodes" }>,
): UnknownContextRecord | null {
  const nodes = deduplicateNodes(inline.nodes);
  if (nodes.length === 0) return null;

  const diagramTitle =
    truncateSingleLine(inline.diagramTitle, MAX_SHORT_META_CHARS) ||
    truncateSingleLine(inline.diagramPath, MAX_SHORT_META_CHARS) ||
    "Archify 架构图";
  const diagramPath = truncateSingleLine(inline.diagramPath, MAX_PATH_META_CHARS);
  const blueprintPath = inline.blueprintPath
    ? truncateSingleLine(inline.blueprintPath, MAX_PATH_META_CHARS)
    : undefined;
  const repoRoot = inline.repoRoot
    ? truncateSingleLine(inline.repoRoot, MAX_PATH_META_CHARS)
    : undefined;
  const nodeLabels = nodes.map(
    (node) => truncateSingleLine(node.nodeLabel || node.nodeId, 120) || node.nodeId,
  );

  const fallbackLabel =
    nodeLabels.length === 1
      ? `架构节点 · ${nodeLabels[0]}`
      : `架构节点 · ${nodeLabels[0]} (${nodeLabels.length}个)`;
  const rawLabel = truncateSingleLine(chip.label, MAX_SHORT_META_CHARS) || fallbackLabel;
  const label = sanitizeComposerContextLabel(rawLabel, WORKBENCH_ARCHIFY_NODE_CONTEXT_KIND);

  const lines: string[] = [
    "用户从 Archify 架构图中引用了以下节点上下文，请结合对应源码位置回答问题：",
    `- 图表标题：${diagramTitle}`,
  ];
  if (diagramPath) lines.push(`- 图表路径：${diagramPath}`);
  if (blueprintPath) lines.push(`- 蓝图路径：${blueprintPath}`);
  if (repoRoot) lines.push(`- 仓库根目录：${repoRoot}`);
  lines.push("");

  for (const [nodeIndex, node] of nodes.entries()) {
    const displayLabel = nodeLabels[nodeIndex] ?? node.nodeId;
    const nodeId = truncateSingleLine(node.nodeId, 120);
    lines.push(`### 节点 ${nodeIndex + 1}：${displayLabel}（${nodeId}）`);
    const explanation = truncateText(node.explanation, MAX_NODE_EXPLANATION_CHARS);
    if (explanation) {
      lines.push(`说明：${explanation}`);
    }
    const sources = node.sources
      .slice(0, MAX_SOURCES_PER_NODE)
      .map(formatSourceLocation)
      .filter((item) => item.length > 0);
    if (sources.length > 0) {
      lines.push("关联源码：");
      for (const source of sources) {
        lines.push(`- ${source}`);
      }
    }
    const incoming = node.incoming
      .slice(0, MAX_EDGES_PER_DIRECTION)
      .map((item) => truncateSingleLine(item, 180))
      .filter((item) => item.length > 0);
    if (incoming.length > 0) {
      lines.push(`上游依赖：${incoming.join("；")}`);
    }
    const outgoing = node.outgoing
      .slice(0, MAX_EDGES_PER_DIRECTION)
      .map((item) => truncateSingleLine(item, 180))
      .filter((item) => item.length > 0);
    if (outgoing.length > 0) {
      lines.push(`下游调用：${outgoing.join("；")}`);
    }
    lines.push("");
  }

  const sanitizedBody = sanitizeNodeTagBody(lines.join("\n").trim());
  const payload = fitTaggedPayloadWithinLimit<ArchifyNodeContextPayload>(
    (content) => ({
      v: 1,
      kind: "nodes",
      diagramTitle,
      diagramPath,
      ...(blueprintPath ? { blueprintPath } : {}),
      ...(repoRoot ? { repoRoot } : {}),
      nodeCount: nodes.length,
      nodeLabels,
      title: label,
      subtitle: diagramTitle,
      content,
    }),
    "workbench_archify_node",
    sanitizedBody,
  );

  return {
    version: 1,
    kind: WORKBENCH_ARCHIFY_NODE_CONTEXT_KIND,
    contextId: toKindScopedComposerContextId(
      WORKBENCH_ARCHIFY_NODE_CONTEXT_KIND,
      `${requestId}-archify-node-${String(index + 1)}`,
    ),
    label,
    payload,
  };
}

function buildArchifyDiffRecord(
  requestId: string,
  index: number,
  chip: WorkbenchMentionChip,
  inline: Extract<InlineArchifyPayload, { readonly kind: "diff" }>,
): UnknownContextRecord {
  const repoName = truncateSingleLine(inline.repoName, MAX_SHORT_META_CHARS) || "仓库";
  const repoPath = truncateSingleLine(inline.repoPath, MAX_PATH_META_CHARS);
  const branchName = inline.branchName
    ? truncateSingleLine(inline.branchName, MAX_SHORT_META_CHARS)
    : undefined;
  const baseRef = inline.baseRef
    ? truncateSingleLine(inline.baseRef, MAX_SHORT_META_CHARS)
    : undefined;
  const headSha = inline.headSha ? truncateSingleLine(inline.headSha, 64) : undefined;
  const mergeBaseSha = inline.mergeBaseSha
    ? truncateSingleLine(inline.mergeBaseSha, 64)
    : undefined;

  const kindText = diffKindLabel(inline.diffKind);
  const rawLabel =
    truncateSingleLine(chip.label, MAX_SHORT_META_CHARS) || `架构 Diff · ${repoName} (${kindText})`;
  const label = sanitizeComposerContextLabel(rawLabel, WORKBENCH_ARCHIFY_DIFF_CONTEXT_KIND);
  const subtitle = `${repoName} · ${inline.totalChangedFiles} 文件 (+${inline.totalAdditions}/-${inline.totalDeletions})`;

  const lines: string[] = [
    "用户请求基于以下 Git 变更范围生成本地交互式 Archify 架构 Diff 评审图：",
    `- 仓库：${repoName}${repoPath ? `（${repoPath}）` : ""}`,
    `- 变更范围：${kindText}（${inline.diffKind}）`,
  ];
  if (branchName) lines.push(`- 当前分支：${branchName}`);
  if (baseRef) lines.push(`- 基线引用：${baseRef}`);
  if (headSha) lines.push(`- HEAD：${headSha}`);
  if (mergeBaseSha) lines.push(`- Merge Base：${mergeBaseSha}`);
  lines.push(
    `- 统计：共 ${inline.totalChangedFiles} 个文件变更（+${inline.totalAdditions} / -${inline.totalDeletions}）`,
  );
  lines.push(`- 推荐技能：${inline.recommendedSkill}`);

  if (inline.recommendedSkill === "archify-pr") {
    lines.push(
      `- 生成建议：使用 archify-pr${baseRef ? `（--base ${baseRef}）` : ""} 在本地输出交互式 HTML 评审图，不要自动推送到远端。`,
    );
  } else {
    lines.push(
      "- 生成建议：未提交或本轮变更对 archify-pr 不可见，请使用 archify compare 基于修改前后架构结构生成本地交互式对比图。",
    );
  }

  if (inline.moduleSummary.length > 0) {
    lines.push("");
    lines.push("### 模块分布");
    for (const mod of inline.moduleSummary.slice(0, MAX_DIFF_MODULES)) {
      const name = truncateSingleLine(mod.module, 160);
      if (name) {
        lines.push(`- ${name}：${mod.fileCount} 个文件`);
      }
    }
  }

  if (inline.files.length > 0) {
    lines.push("");
    lines.push("### 变更文件清单");
    for (const file of inline.files.slice(0, MAX_DIFF_FILES)) {
      const filePath = truncateSingleLine(file.path, MAX_PATH_META_CHARS);
      const status = truncateSingleLine(file.status, 16) || "M";
      if (filePath) {
        lines.push(`- [${status}] ${filePath} (+${file.additions}/-${file.deletions})`);
      }
    }
  }

  const sanitizedBody = sanitizeDiffTagBody(lines.join("\n").trim());
  const payload = fitTaggedPayloadWithinLimit<ArchifyDiffContextPayload>(
    (content) => ({
      v: 1,
      kind: "diff",
      repoName,
      repoPath,
      diffKind: inline.diffKind,
      ...(branchName ? { branchName } : {}),
      ...(baseRef ? { baseRef } : {}),
      ...(headSha ? { headSha } : {}),
      recommendedSkill: inline.recommendedSkill,
      totalChangedFiles: inline.totalChangedFiles,
      totalAdditions: inline.totalAdditions,
      totalDeletions: inline.totalDeletions,
      title: label,
      subtitle,
      content,
    }),
    "workbench_archify_diff",
    sanitizedBody,
  );

  return {
    version: 1,
    kind: WORKBENCH_ARCHIFY_DIFF_CONTEXT_KIND,
    contextId: toKindScopedComposerContextId(
      WORKBENCH_ARCHIFY_DIFF_CONTEXT_KIND,
      `${requestId}-archify-diff-${String(index + 1)}`,
    ),
    label,
    payload,
  };
}

export function buildArchifyContextRecords(input: {
  readonly requestId: string;
  readonly chips: readonly WorkbenchMentionChip[];
}): readonly UnknownContextRecord[] {
  const records: UnknownContextRecord[] = [];
  for (const [index, chip] of input.chips.entries()) {
    const inline = chip.inlineArchify;
    if (!inline) continue;
    if (chip.sourceId === "archify-node" && inline.kind === "nodes") {
      const record = buildArchifyNodeRecord(input.requestId, index, chip, inline);
      if (record) records.push(record);
      continue;
    }
    if (chip.sourceId === "archify-diff" && inline.kind === "diff") {
      records.push(buildArchifyDiffRecord(input.requestId, index, chip, inline));
    }
  }
  return records;
}

export function parseArchifyContextRecord(
  record: ComposerContextRecord | undefined,
): ParsedArchifyContextRecord | null {
  if (!record || !("payload" in record)) return null;
  const raw = record.payload;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.v !== 1 || typeof obj.content !== "string" || obj.content.trim().length === 0) {
    return null;
  }

  if (record.kind === WORKBENCH_ARCHIFY_NODE_CONTEXT_KIND && obj.kind === "nodes") {
    const diagramTitle =
      typeof obj.diagramTitle === "string" && obj.diagramTitle.trim().length > 0
        ? obj.diagramTitle.trim()
        : record.label;
    const diagramPath = typeof obj.diagramPath === "string" ? obj.diagramPath.trim() : "";
    const blueprintPath =
      typeof obj.blueprintPath === "string" && obj.blueprintPath.trim().length > 0
        ? obj.blueprintPath.trim()
        : undefined;
    const repoRoot =
      typeof obj.repoRoot === "string" && obj.repoRoot.trim().length > 0
        ? obj.repoRoot.trim()
        : undefined;
    const nodeLabels = Array.isArray(obj.nodeLabels)
      ? obj.nodeLabels.filter(
          (item): item is string => typeof item === "string" && item.trim().length > 0,
        )
      : [];
    const nodeCount =
      typeof obj.nodeCount === "number" && Number.isFinite(obj.nodeCount) && obj.nodeCount > 0
        ? Math.floor(obj.nodeCount)
        : Math.max(1, nodeLabels.length);
    const title =
      typeof obj.title === "string" && obj.title.trim().length > 0
        ? obj.title.trim()
        : record.label;
    const subtitle =
      typeof obj.subtitle === "string" && obj.subtitle.trim().length > 0
        ? obj.subtitle.trim()
        : diagramTitle;
    return {
      kind: "node",
      label: record.label,
      payload: {
        v: 1,
        kind: "nodes",
        diagramTitle,
        diagramPath,
        ...(blueprintPath ? { blueprintPath } : {}),
        ...(repoRoot ? { repoRoot } : {}),
        nodeCount,
        nodeLabels,
        title,
        ...(subtitle ? { subtitle } : {}),
        content: obj.content,
      },
    };
  }

  if (record.kind === WORKBENCH_ARCHIFY_DIFF_CONTEXT_KIND && obj.kind === "diff") {
    const repoName =
      typeof obj.repoName === "string" && obj.repoName.trim().length > 0
        ? obj.repoName.trim()
        : record.label;
    const repoPath = typeof obj.repoPath === "string" ? obj.repoPath.trim() : "";
    const diffKind =
      obj.diffKind === "branch" ||
      obj.diffKind === "unstaged" ||
      obj.diffKind === "commit" ||
      obj.diffKind === "turn"
        ? obj.diffKind
        : "branch";
    const recommendedSkill =
      obj.recommendedSkill === "archify-pr" ? "archify-pr" : "archify-compare";
    const branchName =
      typeof obj.branchName === "string" && obj.branchName.trim().length > 0
        ? obj.branchName.trim()
        : undefined;
    const baseRef =
      typeof obj.baseRef === "string" && obj.baseRef.trim().length > 0
        ? obj.baseRef.trim()
        : undefined;
    const headSha =
      typeof obj.headSha === "string" && obj.headSha.trim().length > 0
        ? obj.headSha.trim()
        : undefined;
    const totalChangedFiles =
      typeof obj.totalChangedFiles === "number" && Number.isFinite(obj.totalChangedFiles)
        ? Math.max(0, Math.floor(obj.totalChangedFiles))
        : 0;
    const totalAdditions =
      typeof obj.totalAdditions === "number" && Number.isFinite(obj.totalAdditions)
        ? Math.max(0, Math.floor(obj.totalAdditions))
        : 0;
    const totalDeletions =
      typeof obj.totalDeletions === "number" && Number.isFinite(obj.totalDeletions)
        ? Math.max(0, Math.floor(obj.totalDeletions))
        : 0;
    const title =
      typeof obj.title === "string" && obj.title.trim().length > 0
        ? obj.title.trim()
        : record.label;
    const subtitle =
      typeof obj.subtitle === "string" && obj.subtitle.trim().length > 0
        ? obj.subtitle.trim()
        : undefined;
    return {
      kind: "diff",
      label: record.label,
      payload: {
        v: 1,
        kind: "diff",
        repoName,
        repoPath,
        diffKind,
        ...(branchName ? { branchName } : {}),
        ...(baseRef ? { baseRef } : {}),
        ...(headSha ? { headSha } : {}),
        recommendedSkill,
        totalChangedFiles,
        totalAdditions,
        totalDeletions,
        title,
        ...(subtitle ? { subtitle } : {}),
        content: obj.content,
      },
    };
  }

  return null;
}

export function stripArchifyTagForDisplay(content: string): string {
  const trimmed = content.trim();
  for (const [openTag, closeTag, escapedRe, replacement] of [
    [
      "<workbench_archify_node>",
      "</workbench_archify_node>",
      NODE_ESCAPED_CLOSE_RE,
      "</workbench_archify_node",
    ],
    [
      "<workbench_archify_diff>",
      "</workbench_archify_diff>",
      DIFF_ESCAPED_CLOSE_RE,
      "</workbench_archify_diff",
    ],
  ] as const) {
    if (trimmed.startsWith(openTag) && trimmed.endsWith(closeTag)) {
      return trimmed
        .slice(openTag.length, trimmed.length - closeTag.length)
        .trim()
        .replace(escapedRe, replacement);
    }
  }
  return trimmed
    .replace(NODE_ESCAPED_CLOSE_RE, "</workbench_archify_node")
    .replace(DIFF_ESCAPED_CLOSE_RE, "</workbench_archify_diff");
}
