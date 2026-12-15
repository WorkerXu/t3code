/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom workbench mention menu items */
import type { ComposerCommandItem } from "../../components/chat/ComposerCommandMenu";
import type { LibraryMediaType } from "../workbench/api";

function toBase64Url(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "");
}

function fromBase64Url(encoded: string): string | null {
  if (!encoded) return null;
  try {
    const normalized = encoded.replace(/-/gu, "+").replace(/_/gu, "/");
    const padLength = (4 - (normalized.length % 4)) % 4;
    const binary = atob(`${normalized}${"=".repeat(padLength)}`);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new TextDecoder().decode(bytes);
  } catch {
    return null;
  }
}

export function encodeDingTalkConversationItemId(conversationId: string): string {
  return `dt:${toBase64Url(JSON.stringify({ kind: "conversation", conversationId }))}`;
}

export function encodeDingTalkMessagesItemId(
  conversationId: string,
  messageIds: readonly string[],
): string {
  return `dt:${toBase64Url(
    JSON.stringify({ kind: "messages", conversationId, messageIds: [...new Set(messageIds)] }),
  )}`;
}

export function encodeJarvisBugItemId(projectId: number, bugId: number): string {
  return `jv:${toBase64Url(JSON.stringify({ kind: "bug", projectId, bugId }))}`;
}

export function encodeWebpageMentionItemId(url: string): string {
  return `wp:${toBase64Url(JSON.stringify({ url }))}`;
}

export function encodeWebpageClipMentionItemId(captureId: string): string {
  return `wpclip:${captureId}`;
}

export function encodeLibraryFileMentionItemId(path: string): string {
  return `lib:${toBase64Url(JSON.stringify({ kind: "file", path }))}`;
}

export function encodeLibrarySnippetMentionItemId(input: {
  readonly path: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly heading?: string | null;
}): string {
  return `lib:${toBase64Url(
    JSON.stringify({
      kind: "snippet",
      path: input.path,
      startLine: input.startLine,
      endLine: input.endLine,
      ...(input.heading ? { heading: input.heading } : {}),
    }),
  )}`;
}

export function encodeLibraryPassageMentionItemId(input: {
  readonly path: string;
  readonly mediaType?: LibraryMediaType;
  readonly documentId?: string;
  readonly passageIndex?: number;
  readonly page?: number | null;
  readonly startMs?: number | null;
  readonly endMs?: number | null;
  readonly snippet?: string | null;
}): string {
  const snippet =
    typeof input.snippet === "string" && input.snippet.trim().length > 0
      ? input.snippet.trim().slice(0, 400)
      : undefined;
  return `lib:${toBase64Url(
    JSON.stringify({
      kind: "passage",
      path: input.path,
      ...(input.mediaType ? { mediaType: input.mediaType } : {}),
      ...(input.documentId ? { documentId: input.documentId } : {}),
      ...(typeof input.passageIndex === "number" ? { passageIndex: input.passageIndex } : {}),
      ...(typeof input.page === "number" ? { page: input.page } : {}),
      ...(typeof input.startMs === "number" ? { startMs: input.startMs } : {}),
      ...(typeof input.endMs === "number" ? { endMs: input.endMs } : {}),
      ...(snippet ? { snippet } : {}),
    }),
  )}`;
}

export function encodeMcpToolMentionItemId(serverName: string, toolName: string): string {
  return `mcp:${toBase64Url(JSON.stringify({ serverName, toolName }))}`;
}

export function decodeMcpToolMentionItemId(
  itemId: string,
): { readonly serverName: string; readonly toolName: string } | null {
  if (!itemId.startsWith("mcp:")) return null;
  const raw = fromBase64Url(itemId.slice(4));
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const obj = parsed as { serverName?: unknown; toolName?: unknown };
    if (typeof obj.serverName !== "string" || typeof obj.toolName !== "string") return null;
    const serverName = obj.serverName.trim();
    const toolName = obj.toolName.trim();
    if (!serverName || !toolName) return null;
    return { serverName, toolName };
  } catch {
    return null;
  }
}

export type WorkbenchMentionCommandItem = Extract<
  ComposerCommandItem,
  { type: "workbench-mention" }
>;

const DINGTALK_KEYWORDS = ["钉钉", "dingtalk", "dt", "群", "消息"];
const JARVIS_KEYWORDS = ["jarvis", "bug", "jv", "缺陷", "问题"];
const MEMORY_KEYWORDS = ["记忆", "memory", "hindsight", "hs", "reflect", "反思", "做法", "经验"];
const WEBPAGE_KEYWORDS = [
  "网页",
  "链接",
  "url",
  "web",
  "firecrawl",
  "抓取",
  "剪藏",
  "粘贴",
  "clip",
  "http",
  "https",
];
const LIBRARY_KEYWORDS = ["资料", "本地资料", "资料库", "library", "docs", "文档", "pdf", "多模态"];
const MCP_TOOL_KEYWORDS = [
  "mcp",
  "tool",
  "tools",
  "工具",
  "插件",
  "服务器",
  "server",
  "hindsight",
  "magpie",
  "zhihu",
  "exa",
  "firecrawl",
];

const MCP_TOOL_GENERIC_QUERIES = new Set([
  "mcp",
  "tool",
  "tools",
  "工具",
  "mcp工具",
  "mcp 工具",
  "插件",
  "服务器",
  "server",
]);

const MCP_TOOL_GENERIC_PREFIXES = ["mcp", "tool", "tools", "工具", "插件", "服务器", "server"];

export function resolveMcpToolInitialQuery(rawQuery: string): string | undefined {
  const trimmed = rawQuery.trim();
  if (!trimmed) return undefined;
  const normalized = trimmed.toLocaleLowerCase();
  if (MCP_TOOL_GENERIC_QUERIES.has(normalized)) return undefined;
  if (
    normalized.length <= 4 &&
    MCP_TOOL_GENERIC_PREFIXES.some((prefix) => prefix.startsWith(normalized))
  ) {
    return undefined;
  }
  return trimmed;
}

export function matchWorkbenchMentionMenuItems(query: string): WorkbenchMentionCommandItem[] {
  const needle = query.trim().toLocaleLowerCase();
  const isUrlQuery = needle.startsWith("http://") || needle.startsWith("https://");
  const items: WorkbenchMentionCommandItem[] = [];
  if (
    !isUrlQuery &&
    (needle.length === 0 ||
      MEMORY_KEYWORDS.some((kw) => kw.includes(needle) || needle.includes(kw)))
  ) {
    items.push({
      id: "workbench-mention:memory",
      type: "workbench-mention",
      source: "memory",
      label: "Hindsight 记忆",
      description: "在记忆库中反思并附带结果或依据记忆",
    });
  }
  if (
    !isUrlQuery &&
    (needle.length === 0 ||
      DINGTALK_KEYWORDS.some((kw) => kw.includes(needle) || needle.includes(kw)))
  ) {
    items.push({
      id: "workbench-mention:dingtalk",
      type: "workbench-mention",
      source: "dingtalk",
      label: "钉钉会话或消息",
      description: "从钉钉会话或具体消息中选取上下文",
    });
  }
  if (
    !isUrlQuery &&
    (needle.length === 0 ||
      JARVIS_KEYWORDS.some((kw) => kw.includes(needle) || needle.includes(kw)))
  ) {
    items.push({
      id: "workbench-mention:jarvis",
      type: "workbench-mention",
      source: "jarvis",
      label: "Jarvis Bug",
      description: "按项目和自然语言条件检索并引用 Jarvis Bug",
    });
  }
  if (
    needle.length === 0 ||
    isUrlQuery ||
    WEBPAGE_KEYWORDS.some((kw) => kw.includes(needle) || needle.includes(kw))
  ) {
    items.push({
      id: "workbench-mention:webpage",
      type: "workbench-mention",
      source: "webpage",
      label: "抓取网页内容",
      description: "抓取公开网页或粘贴已登录网页剪藏，作为附件添加到本轮",
    });
  }
  if (
    !isUrlQuery &&
    (needle.length === 0 ||
      LIBRARY_KEYWORDS.some((kw) => kw.includes(needle) || needle.includes(kw)))
  ) {
    items.push({
      id: "workbench-mention:library",
      type: "workbench-mention",
      source: "library",
      label: "本地资料库",
      description: "检索或选取本地资料库中的文档、图片与音视频片段",
    });
  }
  if (
    !isUrlQuery &&
    (needle.length === 0 ||
      MCP_TOOL_KEYWORDS.some((kw) => kw.includes(needle) || needle.includes(kw)))
  ) {
    items.push({
      id: "workbench-mention:mcp-tool",
      type: "workbench-mention",
      source: "mcp-tool",
      label: "MCP 工具",
      description: "搜索并指定本次对话调用的具体 MCP 工具",
    });
  }
  return items;
}
