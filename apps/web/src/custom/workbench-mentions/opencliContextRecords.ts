import type { ComposerContextRecord, UnknownContextRecord } from "@t3tools/contracts";
import {
  sanitizeComposerContextLabel,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";

import type {
  InlineOpenCliConversationPayload,
  WorkbenchMentionChip,
} from "./workbenchMentionStore";

const WORKBENCH_OPENCLI_CONTEXT_KIND = "workbench-opencli";
const WORKBENCH_CHATGPT_CONTEXT_KIND = "workbench-chatgpt";
const WORKBENCH_GEMINI_CONTEXT_KIND = "workbench-gemini";

const OPENCLI_BIN_PATH = "/home/ubuntu/.local/bin/opencli";
const OPENCLI_USAGE_SKILL_PATH = "/home/ubuntu/.agent/skills/opencli-usage/SKILL.md";
const OPENCLI_BROWSER_SKILL_PATH = "/home/ubuntu/.agent/skills/opencli-browser/SKILL.md";

const OPENCLI_CONTEXT = [
  "使用 OpenCLI 操控用户日常 Chrome 浏览器完成当前任务（复用真实登录态，严禁导出或打印 Cookie/Token）。",
  `本机命令入口：${OPENCLI_BIN_PATH}（已加入 PATH，可直接执行 opencli list <关键词>、opencli browser ... 等命令，自动转发到 Mac 真实 Chrome）。`,
  "标签页清理要求：任务结束后务必执行 opencli browser close --session <会话名> 关闭本次新开的临时标签页；不要改动用户主窗口的标签页，也不要关闭 Slack、ChatGPT、Gemini 的常驻站点标签页。",
  "操作前请按需先读取技能文档：",
  `- ${OPENCLI_USAGE_SKILL_PATH}`,
  `- ${OPENCLI_BROWSER_SKILL_PATH}`,
].join("\n");

export interface OpenCliContextPayload {
  readonly v: 1;
  readonly title: string;
  readonly content: string;
}

export interface OpenCliConversationContextPayload {
  readonly v: 1;
  readonly provider: "chatgpt" | "gemini";
  readonly conversationId: string;
  readonly title: string;
  readonly url: string;
  readonly content: string;
}

function buildConversationReadInstruction(payload: InlineOpenCliConversationPayload): string {
  const safeId = payload.conversationId.trim();
  const safeTitle = payload.title.trim() || "未命名对话";
  const safeUrl = payload.url.trim();
  if (payload.provider === "chatgpt") {
    return [
      "用户引用了 ChatGPT 历史对话，请先通过本机 OpenCLI 读取对话内容再回答：",
      `- 标题：${safeTitle}`,
      `- 对话 ID：${safeId}`,
      `- 链接：${safeUrl}`,
      `- 读取命令：opencli chatgpt detail ${safeId} --markdown -f json`,
      `（若包含 Deep Research 报告，可补充执行 opencli chatgpt deep-research-result ${safeId} -f json；直接用上述命令复用常驻标签页，不要另开新标签页或关闭常驻页）`,
    ].join("\n");
  }
  return [
    "用户引用了 Gemini 历史对话，请先通过本机 OpenCLI 读取对话内容再回答：",
    `- 标题：${safeTitle}`,
    `- 对话 ID：${safeId}`,
    `- 链接：${safeUrl}`,
    `- 读取命令：opencli gemini detail ${safeId} -f json`,
    `（若包含 Deep Research 报告，可补充执行 opencli gemini deep-research-result ${safeId} -f json；直接用上述命令复用常驻标签页，不要另开新标签页或关闭常驻页）`,
  ].join("\n");
}

export function buildOpenCliContextRecords(input: {
  readonly requestId: string;
  readonly chips: readonly WorkbenchMentionChip[];
}): readonly UnknownContextRecord[] {
  return input.chips.map((chip, index) => {
    const title = chip.label.trim() || "OpenCLI 浏览器";
    const label = sanitizeComposerContextLabel(title, WORKBENCH_OPENCLI_CONTEXT_KIND);
    const payload: OpenCliContextPayload = {
      v: 1,
      title,
      content: OPENCLI_CONTEXT,
    };
    return {
      version: 1,
      kind: WORKBENCH_OPENCLI_CONTEXT_KIND,
      contextId: toKindScopedComposerContextId(
        WORKBENCH_OPENCLI_CONTEXT_KIND,
        `${input.requestId}-opencli-${String(index + 1)}`,
      ),
      label,
      payload,
    };
  });
}

export function buildOpenCliConversationContextRecords(input: {
  readonly requestId: string;
  readonly chips: readonly WorkbenchMentionChip[];
}): readonly UnknownContextRecord[] {
  const records: UnknownContextRecord[] = [];
  for (const [index, chip] of input.chips.entries()) {
    const conv = chip.inlineOpenCliConversation;
    if (!conv || !conv.conversationId.trim()) continue;
    const provider = conv.provider;
    const kind =
      provider === "chatgpt" ? WORKBENCH_CHATGPT_CONTEXT_KIND : WORKBENCH_GEMINI_CONTEXT_KIND;
    const providerLabel = provider === "chatgpt" ? "ChatGPT" : "Gemini";
    const cleanTitle = conv.title.trim() || "未命名对话";
    const chipTitle = `${providerLabel} · ${cleanTitle}`;
    const label = sanitizeComposerContextLabel(chipTitle, kind);
    const payload: OpenCliConversationContextPayload = {
      v: 1,
      provider,
      conversationId: conv.conversationId.trim(),
      title: chipTitle,
      url: conv.url.trim(),
      content: buildConversationReadInstruction(conv),
    };
    records.push({
      version: 1,
      kind,
      contextId: toKindScopedComposerContextId(
        kind,
        `${input.requestId}-${provider}-${String(index + 1)}`,
      ),
      label,
      payload,
    });
  }
  return records;
}

export function parseOpenCliContextRecord(
  record: ComposerContextRecord | undefined,
): { readonly label: string; readonly payload: OpenCliContextPayload } | null {
  if (!record || record.kind !== WORKBENCH_OPENCLI_CONTEXT_KIND || !("payload" in record)) {
    return null;
  }
  const raw = record.payload;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.v !== 1 || typeof obj.content !== "string" || obj.content.trim().length === 0) {
    return null;
  }
  const title =
    typeof obj.title === "string" && obj.title.trim().length > 0 ? obj.title.trim() : record.label;
  return {
    label: record.label,
    payload: {
      v: 1,
      title,
      content: obj.content,
    },
  };
}

export function parseOpenCliConversationContextRecord(
  record: ComposerContextRecord | undefined,
): { readonly label: string; readonly payload: OpenCliConversationContextPayload } | null {
  if (
    !record ||
    (record.kind !== WORKBENCH_CHATGPT_CONTEXT_KIND &&
      record.kind !== WORKBENCH_GEMINI_CONTEXT_KIND) ||
    !("payload" in record)
  ) {
    return null;
  }
  const raw = record.payload;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (
    obj.v !== 1 ||
    (obj.provider !== "chatgpt" && obj.provider !== "gemini") ||
    typeof obj.conversationId !== "string" ||
    obj.conversationId.trim().length === 0 ||
    typeof obj.content !== "string" ||
    obj.content.trim().length === 0
  ) {
    return null;
  }
  const title =
    typeof obj.title === "string" && obj.title.trim().length > 0 ? obj.title.trim() : record.label;
  const url = typeof obj.url === "string" ? obj.url.trim() : "";
  return {
    label: record.label,
    payload: {
      v: 1,
      provider: obj.provider,
      conversationId: obj.conversationId.trim(),
      title,
      url,
      content: obj.content,
    },
  };
}
