/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom workbench mention menu items */
import type { ComposerCommandItem } from "../../components/chat/ComposerCommandMenu";

function toBase64Url(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "");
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

export type WorkbenchMentionCommandItem = Extract<
  ComposerCommandItem,
  { type: "workbench-mention" }
>;

const DINGTALK_KEYWORDS = ["钉钉", "dingtalk", "dt", "群", "消息"];
const JARVIS_KEYWORDS = ["jarvis", "bug", "jv", "缺陷", "问题"];
const MEMORY_KEYWORDS = ["记忆", "memory", "hindsight", "hs", "recall", "reflect", "做法", "经验"];

export function matchWorkbenchMentionMenuItems(query: string): WorkbenchMentionCommandItem[] {
  const needle = query.trim().toLocaleLowerCase();
  const items: WorkbenchMentionCommandItem[] = [];
  if (
    needle.length === 0 ||
    MEMORY_KEYWORDS.some((kw) => kw.includes(needle) || needle.includes(kw))
  ) {
    items.push({
      id: "workbench-mention:memory",
      type: "workbench-mention",
      source: "memory",
      label: "Hindsight 记忆",
      description: "检索并选择 Hindsight 记忆附带发送",
    });
  }
  if (
    needle.length === 0 ||
    DINGTALK_KEYWORDS.some((kw) => kw.includes(needle) || needle.includes(kw))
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
    needle.length === 0 ||
    JARVIS_KEYWORDS.some((kw) => kw.includes(needle) || needle.includes(kw))
  ) {
    items.push({
      id: "workbench-mention:jarvis",
      type: "workbench-mention",
      source: "jarvis",
      label: "Jarvis Bug",
      description: "按项目和自然语言条件检索并引用 Jarvis Bug",
    });
  }
  return items;
}
