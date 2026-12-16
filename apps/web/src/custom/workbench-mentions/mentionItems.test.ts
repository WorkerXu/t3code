import { describe, expect, it } from "vite-plus/test";

import {
  decodeMcpToolMentionItemId,
  encodeDingTalkConversationItemId,
  encodeDingTalkMessagesItemId,
  encodeJarvisBugItemId,
  encodeLibraryFileMentionItemId,
  encodeLibraryPassageMentionItemId,
  encodeLibrarySnippetMentionItemId,
  encodeMcpToolMentionItemId,
  encodeSlackChannelMentionItemId,
  encodeSlackMessageMentionItemId,
  encodeSlackThreadMentionItemId,
  matchWorkbenchMentionMenuItems,
  resolveMcpToolInitialQuery,
} from "./mentionItems";
import {
  MAX_WORKBENCH_MENTIONS_PER_DRAFT,
  useWorkbenchMentionStore,
} from "./workbenchMentionStore";

describe("workbench mention items & store", () => {
  it("encodes DingTalk and Jarvis itemIds with expected prefixes", () => {
    const convId = encodeDingTalkConversationItemId("cid-123");
    expect(convId.startsWith("dt:")).toBe(true);

    const msgsId = encodeDingTalkMessagesItemId("cid-123", ["m-1", "m-2", "m-1"]);
    expect(msgsId.startsWith("dt:")).toBe(true);

    const bugId = encodeJarvisBugItemId(101, 202);
    expect(bugId.startsWith("jv:")).toBe(true);

    const libraryFileId = encodeLibraryFileMentionItemId("guides/auth.md");
    expect(libraryFileId.startsWith("lib:")).toBe(true);

    const librarySnippetId = encodeLibrarySnippetMentionItemId({
      path: "guides/auth.md",
      startLine: 3,
      endLine: 8,
      heading: "鉴权说明",
    });
    expect(librarySnippetId.startsWith("lib:")).toBe(true);

    const libraryPassageId = encodeLibraryPassageMentionItemId({
      path: "docs/report.pdf",
      mediaType: "document",
      documentId: "lib-abc123",
      passageIndex: 2,
      page: 3,
      snippet: "架构总览",
    });
    expect(libraryPassageId.startsWith("lib:")).toBe(true);

    const mcpToolId = encodeMcpToolMentionItemId("hindsight", "hindsight_recall");
    expect(mcpToolId.startsWith("mcp:")).toBe(true);
    expect(decodeMcpToolMentionItemId(mcpToolId)).toEqual({
      serverName: "hindsight",
      toolName: "hindsight_recall",
    });

    const slackThreadId = encodeSlackThreadMentionItemId({
      channelId: "C01",
      threadTs: "1760000100.000100",
      title: "#eng Thread",
    });
    expect(slackThreadId.startsWith("sl:")).toBe(true);
    const slackMessageId = encodeSlackMessageMentionItemId({
      channelId: "D02",
      messageTs: "1760000200.000200",
      title: "Muse",
    });
    expect(slackMessageId.startsWith("sl:")).toBe(true);
    const slackChannelId = encodeSlackChannelMentionItemId({
      channelId: "C03",
      title: "#ops",
      limit: 25,
    });
    expect(slackChannelId.startsWith("sl:")).toBe(true);

    const unicodeMcpToolId = encodeMcpToolMentionItemId("本地MCP", "检索_知识");
    expect(decodeMcpToolMentionItemId(unicodeMcpToolId)).toEqual({
      serverName: "本地MCP",
      toolName: "检索_知识",
    });

    expect(decodeMcpToolMentionItemId("dt:invalid")).toBeNull();
    expect(decodeMcpToolMentionItemId("mcp:%%%")).toBeNull();
    expect(decodeMcpToolMentionItemId("mcp:")).toBeNull();
  });

  it("matches @ menu items by Chinese and English keywords and excludes removed webpage entry", () => {
    const defaultItems = matchWorkbenchMentionMenuItems("");
    expect(defaultItems.map((i) => i.source)).toEqual([
      "memory",
      "dingtalk",
      "slack",
      "jarvis",
      "library",
      "mcp-tool",
      "chatgpt",
      "gemini",
      "opencli",
      "camoucat",
    ]);
    expect(defaultItems.some((i) => i.label.includes("抓取网页内容"))).toBe(false);
    expect(matchWorkbenchMentionMenuItems("记忆").map((i) => i.source)).toEqual(["memory"]);
    expect(matchWorkbenchMentionMenuItems("钉钉").map((i) => i.source)).toEqual(["dingtalk"]);
    expect(matchWorkbenchMentionMenuItems("slack").map((i) => i.source)).toEqual(["slack"]);
    expect(matchWorkbenchMentionMenuItems("muse").map((i) => i.source)).toEqual(["slack"]);
    expect(matchWorkbenchMentionMenuItems("dot").map((i) => i.source)).toEqual(["slack"]);
    expect(matchWorkbenchMentionMenuItems("线程").map((i) => i.source)).toEqual(["slack"]);
    expect(matchWorkbenchMentionMenuItems("频道").map((i) => i.source)).toEqual(["slack"]);
    expect(matchWorkbenchMentionMenuItems("jarvis").map((i) => i.source)).toEqual(["jarvis"]);
    expect(matchWorkbenchMentionMenuItems("网页")).toEqual([]);
    expect(matchWorkbenchMentionMenuItems("抓取网页内容")).toEqual([]);
    expect(matchWorkbenchMentionMenuItems("剪藏")).toEqual([]);
    expect(matchWorkbenchMentionMenuItems("粘贴")).toEqual([]);
    expect(matchWorkbenchMentionMenuItems("url")).toEqual([]);
    expect(matchWorkbenchMentionMenuItems("https://docs.example.com/guide")).toEqual([]);
    expect(matchWorkbenchMentionMenuItems("http://example.com")).toEqual([]);
    expect(matchWorkbenchMentionMenuItems("firecrawl").map((i) => i.source)).toEqual(["mcp-tool"]);
    expect(matchWorkbenchMentionMenuItems("本地资料").map((i) => i.source)).toEqual(["library"]);
    expect(matchWorkbenchMentionMenuItems("资料库").map((i) => i.source)).toEqual(["library"]);
    expect(matchWorkbenchMentionMenuItems("library").map((i) => i.source)).toEqual(["library"]);
    expect(matchWorkbenchMentionMenuItems("pdf").map((i) => i.source)).toEqual(["library"]);
    expect(matchWorkbenchMentionMenuItems("多模态").map((i) => i.source)).toEqual(["library"]);
    expect(matchWorkbenchMentionMenuItems("zvec")).toEqual([]);
    expect(matchWorkbenchMentionMenuItems("mcp").map((i) => i.source)).toEqual(["mcp-tool"]);
    expect(matchWorkbenchMentionMenuItems("工具").map((i) => i.source)).toEqual(["mcp-tool"]);
    expect(matchWorkbenchMentionMenuItems("插件").map((i) => i.source)).toEqual(["mcp-tool"]);
    expect(matchWorkbenchMentionMenuItems("magpie").map((i) => i.source)).toEqual(["mcp-tool"]);
    expect(matchWorkbenchMentionMenuItems("zhihu").map((i) => i.source)).toEqual(["mcp-tool"]);
    expect(matchWorkbenchMentionMenuItems("exa").map((i) => i.source)).toEqual(["mcp-tool"]);
    expect(matchWorkbenchMentionMenuItems("hindsight").map((i) => i.source)).toEqual([
      "memory",
      "mcp-tool",
    ]);
    expect(matchWorkbenchMentionMenuItems("chatgpt").map((i) => i.source)).toEqual(["chatgpt"]);
    expect(matchWorkbenchMentionMenuItems("gpt").map((i) => i.source)).toEqual(["chatgpt"]);
    expect(matchWorkbenchMentionMenuItems("gemini").map((i) => i.source)).toEqual(["gemini"]);
    expect(matchWorkbenchMentionMenuItems("opencli").map((i) => i.source)).toEqual(["opencli"]);
    expect(matchWorkbenchMentionMenuItems("chrome").map((i) => i.source)).toEqual(["opencli"]);
    expect(matchWorkbenchMentionMenuItems("camoucat").map((i) => i.source)).toEqual(["camoucat"]);
    expect(matchWorkbenchMentionMenuItems("camoufox").map((i) => i.source)).toEqual(["camoucat"]);
    expect(matchWorkbenchMentionMenuItems("browser").map((i) => i.source)).toEqual([
      "opencli",
      "camoucat",
    ]);
    expect(matchWorkbenchMentionMenuItems("浏览器").map((i) => i.source)).toEqual([
      "opencli",
      "camoucat",
    ]);
    expect(matchWorkbenchMentionMenuItems("unrelated-xyz")).toEqual([]);
  });

  it("filters generic MCP trigger words out of initialQuery while preserving specific queries", () => {
    expect(resolveMcpToolInitialQuery("")).toBeUndefined();
    expect(resolveMcpToolInitialQuery("mcp")).toBeUndefined();
    expect(resolveMcpToolInitialQuery("MCP")).toBeUndefined();
    expect(resolveMcpToolInitialQuery("mc")).toBeUndefined();
    expect(resolveMcpToolInitialQuery("tool")).toBeUndefined();
    expect(resolveMcpToolInitialQuery("tools")).toBeUndefined();
    expect(resolveMcpToolInitialQuery("工具")).toBeUndefined();
    expect(resolveMcpToolInitialQuery("插件")).toBeUndefined();
    expect(resolveMcpToolInitialQuery("服务器")).toBeUndefined();
    expect(resolveMcpToolInitialQuery("hindsight")).toBe("hindsight");
    expect(resolveMcpToolInitialQuery("magpie")).toBe("magpie");
    expect(resolveMcpToolInitialQuery("zhihu")).toBe("zhihu");
    expect(resolveMcpToolInitialQuery("exa")).toBe("exa");
    expect(resolveMcpToolInitialQuery("hindsight_recall")).toBe("hindsight_recall");
  });

  it("deduplicates and enforces max 4 mentions per draft", () => {
    const store = useWorkbenchMentionStore.getState();
    const key = "test-draft-key";
    store.clearMentions(key);

    for (let i = 1; i <= MAX_WORKBENCH_MENTIONS_PER_DRAFT; i += 1) {
      expect(
        store.addMention(key, { sourceId: "jarvis", itemId: `jv:${i}`, label: `Bug ${i}` }),
      ).toEqual({ added: true });
    }
    expect(store.addMention(key, { sourceId: "jarvis", itemId: "jv:1", label: "Bug 1" })).toEqual({
      added: false,
      reason: "duplicate",
    });
    expect(store.addMention(key, { sourceId: "jarvis", itemId: "jv:5", label: "Bug 5" })).toEqual({
      added: false,
      reason: "limit",
    });

    store.removeMention(key, "jarvis", "jv:2");
    expect(store.getMentions(key).length).toBe(3);

    store.clearMentions(key);
    expect(store.getMentions(key).length).toBe(0);
  });
});
