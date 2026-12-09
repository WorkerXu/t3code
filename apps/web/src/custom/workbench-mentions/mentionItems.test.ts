import { describe, expect, it } from "vite-plus/test";

import {
  encodeDingTalkConversationItemId,
  encodeDingTalkMessagesItemId,
  encodeJarvisBugItemId,
  encodeLibraryFileMentionItemId,
  encodeLibrarySnippetMentionItemId,
  encodeWebpageClipMentionItemId,
  encodeWebpageMentionItemId,
  matchWorkbenchMentionMenuItems,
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

    const webpageId = encodeWebpageMentionItemId("https://example.com/article");
    expect(webpageId.startsWith("wp:")).toBe(true);

    const webpageClipId = encodeWebpageClipMentionItemId("cap-123");
    expect(webpageClipId).toBe("wpclip:cap-123");

    const libraryFileId = encodeLibraryFileMentionItemId("guides/auth.md");
    expect(libraryFileId.startsWith("lib:")).toBe(true);

    const librarySnippetId = encodeLibrarySnippetMentionItemId({
      path: "guides/auth.md",
      startLine: 3,
      endLine: 8,
      heading: "鉴权说明",
    });
    expect(librarySnippetId.startsWith("lib:")).toBe(true);
  });

  it("matches @ menu items by Chinese, English, and URL keywords", () => {
    expect(matchWorkbenchMentionMenuItems("").map((i) => i.source)).toEqual([
      "memory",
      "dingtalk",
      "jarvis",
      "webpage",
      "library",
    ]);
    expect(matchWorkbenchMentionMenuItems("记忆").map((i) => i.source)).toEqual(["memory"]);
    expect(matchWorkbenchMentionMenuItems("钉钉").map((i) => i.source)).toEqual(["dingtalk"]);
    expect(matchWorkbenchMentionMenuItems("jarvis").map((i) => i.source)).toEqual(["jarvis"]);
    expect(matchWorkbenchMentionMenuItems("网页").map((i) => i.source)).toEqual(["webpage"]);
    expect(matchWorkbenchMentionMenuItems("剪藏").map((i) => i.source)).toEqual(["webpage"]);
    expect(matchWorkbenchMentionMenuItems("粘贴").map((i) => i.source)).toEqual(["webpage"]);
    expect(matchWorkbenchMentionMenuItems("firecrawl").map((i) => i.source)).toEqual(["webpage"]);
    expect(
      matchWorkbenchMentionMenuItems("https://docs.example.com/guide").map((i) => i.source),
    ).toEqual(["webpage"]);
    expect(matchWorkbenchMentionMenuItems("本地资料").map((i) => i.source)).toEqual(["library"]);
    expect(matchWorkbenchMentionMenuItems("资料库").map((i) => i.source)).toEqual(["library"]);
    expect(matchWorkbenchMentionMenuItems("library").map((i) => i.source)).toEqual(["library"]);
    expect(matchWorkbenchMentionMenuItems("zvec").map((i) => i.source)).toEqual(["library"]);
    expect(matchWorkbenchMentionMenuItems("unrelated-xyz")).toEqual([]);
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
