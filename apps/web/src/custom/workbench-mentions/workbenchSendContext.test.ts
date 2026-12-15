import { EnvironmentId } from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type { ComposerFileAttachment } from "../../composerDraftStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { useMemoryAssistStore, type SelectedMemoryItem } from "../memory-assist/memoryAssistStore";
import {
  encodeLibraryFileMentionItemId,
  encodeLibrarySnippetMentionItemId,
  encodeMcpToolMentionItemId,
  encodeWebpageClipMentionItemId,
  encodeWebpageMentionItemId,
} from "./mentionItems";
import { parseMcpToolContextRecord, stripMcpToolTagForDisplay } from "./mcpToolContextRecords";
import { useWorkbenchMentionStore, type WorkbenchMentionChip } from "./workbenchMentionStore";

const uploadMocks = vi.hoisted(() => ({
  started: [] as ComposerFileAttachment[],
  released: [] as string[],
}));

vi.mock(import("../../lib/attachmentUploadQueue"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    startAttachmentUpload: ((input: { image: ComposerFileAttachment }) => {
      uploadMocks.started.push(input.image);
    }) as never,
    awaitAttachmentUploads: (async () => undefined) as never,
    getUploadedAttachments: ((input: { images: readonly ComposerFileAttachment[] }) =>
      input.images.map((image, idx) => ({
        type: "file" as const,
        id: `uploaded-${String(idx)}`,
        name: image.name,
        mimeType: image.mimeType,
        sizeBytes: image.sizeBytes,
      }))) as never,
    releaseAttachmentUpload: ((id: string) => {
      uploadMocks.released.push(id);
    }) as never,
  };
});
import {
  applyWorkbenchContextToMessage,
  consumeSentWorkbenchExtras,
  prepareWorkbenchSendContext,
  restoreWorkbenchExtrasIfEmpty,
  snapshotWorkbenchExtras,
  workbenchExtrasChanged,
} from "./workbenchSendContext";

const ENV_ID = EnvironmentId.make("env-local");

function makeMention(id: string): WorkbenchMentionChip {
  return {
    sourceId: "dingtalk",
    itemId: id,
    label: `钉钉消息 ${id}`,
  };
}

function makeMemory(id: string): SelectedMemoryItem {
  return {
    key: `memory:bank-1:${id}`,
    ref: { kind: "memory", bankId: "bank-1", id },
    badge: "记忆",
    bankId: "bank-1",
    title: `记忆 ${id}`,
    text: `内容 ${id}`,
    context: null,
  };
}

function makePage(id: string, title = `知识页 ${id}`): SelectedMemoryItem {
  return {
    key: `page:bank-1:${id}`,
    ref: { kind: "page", bankId: "bank-1", id },
    badge: "知识页",
    bankId: "bank-1",
    title,
    text: "",
    context: null,
  };
}

function makeReflect(id: string, title = `反思 ${id}`): SelectedMemoryItem {
  return {
    key: `reflect:bank-1:${id}`,
    ref: { kind: "reflect", bankId: "bank-1", id },
    badge: "反思",
    bankId: "bank-1",
    title,
    text: `结论 ${id}`,
    context: title,
  };
}

afterEach(() => {
  useWorkbenchMentionStore.setState({ byDraftKey: {} });
  useMemoryAssistStore.setState({ selectedByDraft: {}, reflectByDraft: {} });
  uploadMocks.started.length = 0;
  uploadMocks.released.length = 0;
  vi.restoreAllMocks();
});

describe("workbenchSendContext", () => {
  it("detects mention/memory changes and consumes only sent entries without wiping newly added ones", () => {
    const draftKey = "draft:item-8";
    useWorkbenchMentionStore.getState().setMentions(draftKey, [makeMention("m1")]);
    useMemoryAssistStore.getState().setItems(draftKey, [makeMemory("mem1")]);

    const snapshot = snapshotWorkbenchExtras(draftKey);
    expect(workbenchExtrasChanged(snapshot, draftKey)).toBe(false);

    // User adds another mention & memory while Sidecar prep is running
    useWorkbenchMentionStore.getState().addMention(draftKey, makeMention("m2"));
    useMemoryAssistStore.getState().toggleItem(draftKey, makeMemory("mem2"));
    expect(workbenchExtrasChanged(snapshot, draftKey)).toBe(true);

    // Selective consumption removes ONLY m1 and mem1, preserving m2 and mem2
    consumeSentWorkbenchExtras(draftKey, snapshot);
    expect(
      useWorkbenchMentionStore
        .getState()
        .getMentions(draftKey)
        .map((c) => c.itemId),
    ).toEqual(["m2"]);
    expect(
      useMemoryAssistStore
        .getState()
        .getSelectedItems(draftKey)
        .map((m) => m.key),
    ).toEqual(["memory:bank-1:mem2"]);
  });

  it("restores sent mentions and memories only when user has not entered replacements", () => {
    const draftKey = "draft:restore";
    useWorkbenchMentionStore.getState().setMentions(draftKey, [makeMention("m1")]);
    useMemoryAssistStore.getState().setItems(draftKey, [makeMemory("mem1")]);
    const snapshot = snapshotWorkbenchExtras(draftKey);

    consumeSentWorkbenchExtras(draftKey, snapshot);
    expect(useWorkbenchMentionStore.getState().getMentions(draftKey)).toEqual([]);
    expect(useMemoryAssistStore.getState().getSelectedItems(draftKey)).toEqual([]);

    restoreWorkbenchExtrasIfEmpty(draftKey, snapshot);
    expect(
      useWorkbenchMentionStore
        .getState()
        .getMentions(draftKey)
        .map((c) => c.itemId),
    ).toEqual(["m1"]);
    expect(
      useMemoryAssistStore
        .getState()
        .getSelectedItems(draftKey)
        .map((m) => m.key),
    ).toEqual(["memory:bank-1:mem1"]);

    // If user already added a replacement, restore must not overwrite it
    useWorkbenchMentionStore.getState().setMentions(draftKey, [makeMention("m-new")]);
    restoreWorkbenchExtrasIfEmpty(draftKey, snapshot);
    expect(
      useWorkbenchMentionStore
        .getState()
        .getMentions(draftKey)
        .map((c) => c.itemId),
    ).toEqual(["m-new"]);
  });

  it("assembles page index inline + memory/reflect markdown attachments without calling removed pinned-pages or rulebooks endpoints", async () => {
    const draftKey = "draft:assemble";
    useMemoryAssistStore
      .getState()
      .setItems(draftKey, [
        makePage("kp-arch", "架构约定"),
        makeMemory("mem1"),
        makeReflect("ref-1", "如何排查登录问题"),
      ]);
    const snapshot = snapshotWorkbenchExtras(draftKey);

    vi.spyOn(appAtomRegistry, "get").mockImplementation((atom) =>
      atom === localEnvironmentIdAtom ? ENV_ID : undefined,
    );

    const requestedUrls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      requestedUrls.push(url);
      if (url.includes("/api/workbench/mentions/expand")) {
        return new Response(
          JSON.stringify({
            blocks: [
              {
                sourceId: "memory",
                delivery: "inline",
                filename: "hindsight-page-index.txt",
                text: "<hindsight_memory>\n1. [知识页 · 架构约定 · bank-1]\npage_id: kp-arch\n</hindsight_memory>",
              },
              {
                sourceId: "memory",
                delivery: "attachment",
                filename: "hindsight-reflect.md",
                text: "# Hindsight 反思结论\n\n- 记忆库：bank-1\n- 问题：如何排查登录问题\n\n先检查会话鉴权。",
              },
              {
                sourceId: "memory",
                delivery: "attachment",
                filename: "hindsight-memories.md",
                text: "# 引用记忆\n\n## 1. 世界 · bank-1\n\n关键架构记忆",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    });

    const prepared = await prepareWorkbenchSendContext({
      environmentId: ENV_ID,
      threadId: "t-parent",
      draftKey,
      promptText: "帮我排查登录问题",
      workspaceRoot: "/work/proj",
      latestCompactionId: null,
      providerInstanceId: "codex",
      freshSession: true,
      isFirstTurn: false,
      usesAttachmentUploads: true,
      extrasSnapshot: snapshot,
    });
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    expect(prepared.contextRecords).toHaveLength(1);
    expect(prepared.contextRecords[0]?.label).toBe("知识页 · 架构约定");
    expect(prepared.attachments.map((item) => item.name)).toEqual([
      "hindsight-reflect.md",
      "hindsight-memories.md",
    ]);
    expect(prepared.attachments.every((item) => item.mimeType === "text/markdown")).toBe(true);
    expect(await prepared.attachments[0]?.file?.text()).toContain("# Hindsight 反思结论");
    expect(await prepared.attachments[1]?.file?.text()).toContain("# 引用记忆");
    expect(uploadMocks.started).toHaveLength(2);

    const applied = applyWorkbenchContextToMessage({
      text: "帮我排查登录问题",
      context: undefined,
      contextRecords: prepared.contextRecords,
    });
    expect(applied.context?.records).toHaveLength(1);
    expect(applied.text).toContain("帮我排查登录问题");
    expect(requestedUrls.some((url) => url.includes("/pinned-pages"))).toBe(false);
    expect(requestedUrls.some((url) => url.includes("/rulebooks"))).toBe(false);
  });

  it("keeps pure kind='page' selections inline without attachment uploads, gates memory/reflect on usesAttachmentUploads, and counts only page items in inline labels", async () => {
    vi.spyOn(appAtomRegistry, "get").mockImplementation((atom) =>
      atom === localEnvironmentIdAtom ? ENV_ID : undefined,
    );

    let expandBlocks: Array<{
      sourceId: "memory";
      delivery?: "inline" | "attachment";
      filename: string;
      text: string;
    }> = [];

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/workbench/mentions/expand")) {
        return new Response(JSON.stringify({ blocks: expandBlocks }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/api/workbench/hindsight/thread/pinned-pages/prepare-send")) {
        return new Response(JSON.stringify({ shouldInject: false }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    });

    // 1. Pure kind="page" (single + multiple) stays inline even when usesAttachmentUploads=false
    expandBlocks = [
      {
        sourceId: "memory",
        delivery: "inline",
        filename: "hindsight-page-index.txt",
        text: "<hindsight_memory>\n1. [知识页 · 架构约定 · bank-1]\npage_id: kp-1\n</hindsight_memory>",
      },
    ];
    const singlePageDraft = "draft:pure-page-1";
    useMemoryAssistStore.getState().setItems(singlePageDraft, [makePage("kp-1", "架构约定")]);
    const singlePagePrepared = await prepareWorkbenchSendContext({
      environmentId: ENV_ID,
      threadId: "t-page-1",
      draftKey: singlePageDraft,
      promptText: "参考架构约定",
      workspaceRoot: "/work/proj",
      latestCompactionId: null,
      providerInstanceId: "codex",
      freshSession: true,
      isFirstTurn: true,
      usesAttachmentUploads: false,
      extrasSnapshot: snapshotWorkbenchExtras(singlePageDraft, ENV_ID),
    });
    expect(singlePagePrepared.ok).toBe(true);
    if (!singlePagePrepared.ok) return;
    expect(singlePagePrepared.attachments).toEqual([]);
    expect(singlePagePrepared.contextRecords).toHaveLength(1);
    expect(singlePagePrepared.contextRecords[0]?.label).toBe("知识页 · 架构约定");
    expect(uploadMocks.started).toHaveLength(0);

    // 2. Pure kind="memory" fails closed BEFORE fetch when usesAttachmentUploads=false
    fetchSpy.mockClear();
    const memoryOnlyDraft = "draft:pure-memory";
    useMemoryAssistStore
      .getState()
      .setItems(memoryOnlyDraft, [makeMemory("mem-a"), makeMemory("mem-b")]);
    const memoryRejected = await prepareWorkbenchSendContext({
      environmentId: ENV_ID,
      threadId: "t-mem",
      draftKey: memoryOnlyDraft,
      promptText: "结合这两条记忆",
      workspaceRoot: "/work/proj",
      latestCompactionId: null,
      providerInstanceId: "codex",
      freshSession: true,
      isFirstTurn: true,
      usesAttachmentUploads: false,
      extrasSnapshot: snapshotWorkbenchExtras(memoryOnlyDraft, ENV_ID),
    });
    expect(memoryRejected).toEqual({
      ok: false,
      message: "当前连接不支持文件附件上传，无法发送工作台引用上下文。",
    });
    expect(fetchSpy).not.toHaveBeenCalled();

    // And uploads as 1 text/markdown attachment when usesAttachmentUploads=true
    expandBlocks = [
      {
        sourceId: "memory",
        delivery: "attachment",
        filename: "hindsight-memories.md",
        text: "# 引用记忆\n\n## 1. 世界 · bank-1\n\n记忆 A\n\n## 2. 观察 · bank-1\n\n记忆 B",
      },
    ];
    const memoryPrepared = await prepareWorkbenchSendContext({
      environmentId: ENV_ID,
      threadId: "t-mem",
      draftKey: memoryOnlyDraft,
      promptText: "结合这两条记忆",
      workspaceRoot: "/work/proj",
      latestCompactionId: null,
      providerInstanceId: "codex",
      freshSession: true,
      isFirstTurn: true,
      usesAttachmentUploads: true,
      extrasSnapshot: snapshotWorkbenchExtras(memoryOnlyDraft, ENV_ID),
    });
    expect(memoryPrepared.ok).toBe(true);
    if (!memoryPrepared.ok) return;
    expect(memoryPrepared.contextRecords).toEqual([]);
    expect(memoryPrepared.attachments).toHaveLength(1);
    expect(memoryPrepared.attachments[0]?.name).toBe("hindsight-memories.md");
    expect(memoryPrepared.attachments[0]?.mimeType).toBe("text/markdown");
    expect(await memoryPrepared.attachments[0]?.file?.text()).toContain("记忆 A");

    // 3. Pure kind="reflect" fails closed when usesAttachmentUploads=false, uploads hindsight-reflect.md when true
    fetchSpy.mockClear();
    const reflectOnlyDraft = "draft:pure-reflect";
    useMemoryAssistStore
      .getState()
      .setItems(reflectOnlyDraft, [makeReflect("ref-1", "部署约定是什么")]);
    const reflectRejected = await prepareWorkbenchSendContext({
      environmentId: ENV_ID,
      threadId: "t-ref",
      draftKey: reflectOnlyDraft,
      promptText: "按反思结论执行",
      workspaceRoot: "/work/proj",
      latestCompactionId: null,
      providerInstanceId: "codex",
      freshSession: true,
      isFirstTurn: true,
      usesAttachmentUploads: false,
      extrasSnapshot: snapshotWorkbenchExtras(reflectOnlyDraft, ENV_ID),
    });
    expect(reflectRejected).toEqual({
      ok: false,
      message: "当前连接不支持文件附件上传，无法发送工作台引用上下文。",
    });
    expect(fetchSpy).not.toHaveBeenCalled();

    expandBlocks = [
      {
        sourceId: "memory",
        delivery: "attachment",
        filename: "hindsight-reflect.md",
        text: "# Hindsight 反思结论\n\n- 记忆库：bank-1\n- 问题：部署约定是什么\n\n仅重启 Sidecar。",
      },
    ];
    const reflectPrepared = await prepareWorkbenchSendContext({
      environmentId: ENV_ID,
      threadId: "t-ref",
      draftKey: reflectOnlyDraft,
      promptText: "按反思结论执行",
      workspaceRoot: "/work/proj",
      latestCompactionId: null,
      providerInstanceId: "codex",
      freshSession: true,
      isFirstTurn: true,
      usesAttachmentUploads: true,
      extrasSnapshot: snapshotWorkbenchExtras(reflectOnlyDraft, ENV_ID),
    });
    expect(reflectPrepared.ok).toBe(true);
    if (!reflectPrepared.ok) return;
    expect(reflectPrepared.contextRecords).toEqual([]);
    expect(reflectPrepared.attachments).toHaveLength(1);
    expect(reflectPrepared.attachments[0]?.name).toBe("hindsight-reflect.md");
    expect(reflectPrepared.attachments[0]?.mimeType).toBe("text/markdown");

    // 4. Rare orphaned mm-* page fallback returned as delivery="attachment" fails closed without uploads, uploads as .md with uploads
    expandBlocks = [
      {
        sourceId: "memory",
        delivery: "attachment",
        filename: "hindsight-mental-model.md",
        text: "# 知识页正文\n\n## 1. 知识页 · 独立心智模型 · bank-1\n\n独立心智模型正文",
      },
    ];
    const orphanDraft = "draft:orphan-mm";
    useMemoryAssistStore
      .getState()
      .setItems(orphanDraft, [makePage("mm-standalone-1", "独立心智模型")]);
    const orphanRejected = await prepareWorkbenchSendContext({
      environmentId: ENV_ID,
      threadId: "t-orphan",
      draftKey: orphanDraft,
      promptText: "查看独立心智模型",
      workspaceRoot: "/work/proj",
      latestCompactionId: null,
      providerInstanceId: "codex",
      freshSession: true,
      isFirstTurn: true,
      usesAttachmentUploads: false,
      extrasSnapshot: snapshotWorkbenchExtras(orphanDraft, ENV_ID),
    });
    expect(orphanRejected).toEqual({
      ok: false,
      message: "当前连接不支持文件附件上传，无法发送工作台引用上下文。",
    });
    const orphanPrepared = await prepareWorkbenchSendContext({
      environmentId: ENV_ID,
      threadId: "t-orphan",
      draftKey: orphanDraft,
      promptText: "查看独立心智模型",
      workspaceRoot: "/work/proj",
      latestCompactionId: null,
      providerInstanceId: "codex",
      freshSession: true,
      isFirstTurn: true,
      usesAttachmentUploads: true,
      extrasSnapshot: snapshotWorkbenchExtras(orphanDraft, ENV_ID),
    });
    expect(orphanPrepared.ok).toBe(true);
    if (!orphanPrepared.ok) return;
    expect(orphanPrepared.contextRecords).toEqual([]);
    expect(orphanPrepared.attachments.map((item) => item.name)).toEqual([
      "hindsight-mental-model.md",
    ]);

    // 5. Mixed 2 pages + 2 memories + 1 reflect: inline label counts strictly the 2 pages ("2 项知识页")
    expandBlocks = [
      {
        sourceId: "memory",
        delivery: "inline",
        filename: "hindsight-page-index.txt",
        text: "<hindsight_memory>\n1. [知识页 · 架构约定 · bank-1]\npage_id: kp-1\n\n2. [知识页 · 上线约定 · bank-1]\npage_id: kp-2\n</hindsight_memory>",
      },
      {
        sourceId: "memory",
        delivery: "attachment",
        filename: "hindsight-reflect.md",
        text: "# Hindsight 反思结论\n\n反思结论",
      },
      {
        sourceId: "memory",
        delivery: "attachment",
        filename: "hindsight-memories.md",
        text: "# 引用记忆\n\n记忆正文",
      },
    ];
    const mixedDraft = "draft:mixed-pages-memories-reflect";
    useMemoryAssistStore
      .getState()
      .setItems(mixedDraft, [
        makePage("kp-1", "架构约定"),
        makePage("kp-2", "上线约定"),
        makeMemory("mem-1"),
        makeMemory("mem-2"),
        makeReflect("ref-1", "反思问题"),
      ]);
    const mixedPrepared = await prepareWorkbenchSendContext({
      environmentId: ENV_ID,
      threadId: "t-mixed",
      draftKey: mixedDraft,
      promptText: "综合全部上下文",
      workspaceRoot: "/work/proj",
      latestCompactionId: null,
      providerInstanceId: "codex",
      freshSession: true,
      isFirstTurn: true,
      usesAttachmentUploads: true,
      extrasSnapshot: snapshotWorkbenchExtras(mixedDraft, ENV_ID),
    });
    expect(mixedPrepared.ok).toBe(true);
    if (!mixedPrepared.ok) return;
    expect(mixedPrepared.contextRecords).toHaveLength(1);
    expect(mixedPrepared.contextRecords[0]?.label).toBe("2 项知识页");
    expect(mixedPrepared.attachments.map((item) => item.name)).toEqual([
      "hindsight-reflect.md",
      "hindsight-memories.md",
    ]);
    expect(mixedPrepared.attachments.every((item) => item.mimeType === "text/markdown")).toBe(true);
  });

  it("ignores stale local mentions and selected memories when sending on a remote environment", async () => {
    const draftKey = "draft:local-then-remote";
    const remoteEnvId = EnvironmentId.make("env-remote");
    useWorkbenchMentionStore.getState().setMentions(draftKey, [makeMention("m-local")]);
    useMemoryAssistStore.getState().setItems(draftKey, [makeMemory("mem-local")]);

    vi.spyOn(appAtomRegistry, "get").mockImplementation((atom) =>
      atom === localEnvironmentIdAtom ? ENV_ID : undefined,
    );
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    const remoteSnapshot = snapshotWorkbenchExtras(draftKey, remoteEnvId);
    expect(remoteSnapshot.mentions).toEqual([]);
    expect(remoteSnapshot.memoryItems).toEqual([]);
    expect(workbenchExtrasChanged(remoteSnapshot, draftKey, remoteEnvId)).toBe(false);

    // Even if a caller passes a pre-switch local snapshot after retargeting to a remote env,
    // prepareWorkbenchSendContext must not hit Sidecar /mentions/expand and deadlock sending.
    const staleLocalSnapshot = snapshotWorkbenchExtras(draftKey);
    expect(staleLocalSnapshot.mentions).toHaveLength(1);
    expect(staleLocalSnapshot.memoryItems).toHaveLength(1);

    const prepared = await prepareWorkbenchSendContext({
      environmentId: remoteEnvId,
      threadId: "t-remote",
      draftKey,
      promptText: "在远程环境继续执行",
      workspaceRoot: "/root/.t3/scratch/demo",
      latestCompactionId: null,
      providerInstanceId: "codex",
      freshSession: true,
      isFirstTurn: true,
      usesAttachmentUploads: true,
      extrasSnapshot: staleLocalSnapshot,
    });
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    expect(prepared.attachments).toEqual([]);
    expect(prepared.contextRecords).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();

    // Local extras stay preserved if the user switches the draft back to the local host.
    expect(useWorkbenchMentionStore.getState().getMentions(draftKey)).toHaveLength(1);
    expect(useMemoryAssistStore.getState().getSelectedItems(draftKey)).toHaveLength(1);
  });

  it("uploads webpage mentions as markdown file attachments (with deduplicated filenames), requires attachment uploads, and skips remote threads", async () => {
    const draftKey = "draft:webpage-attachment";
    const firstChip: WorkbenchMentionChip = {
      sourceId: "webpage",
      itemId: encodeWebpageMentionItemId("https://docs.example.com/guide"),
      label: "Firecrawl Guide",
      sublabel: "docs.example.com",
    };
    const secondChip: WorkbenchMentionChip = {
      sourceId: "webpage",
      itemId: encodeWebpageMentionItemId("https://docs.example.com/guide-v2"),
      label: "Firecrawl Guide",
      sublabel: "docs.example.com",
    };
    useWorkbenchMentionStore.getState().setMentions(draftKey, [firstChip, secondChip]);
    vi.spyOn(appAtomRegistry, "get").mockImplementation((atom) =>
      atom === localEnvironmentIdAtom ? ENV_ID : undefined,
    );

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/workbench/mentions/expand")) {
        return new Response(
          JSON.stringify({
            blocks: [
              {
                sourceId: "webpage",
                filename: "webpage-context.md",
                title: "Firecrawl Guide",
                url: "https://docs.example.com/guide",
                host: "docs.example.com",
                text: "# Firecrawl Guide\n来源：https://docs.example.com/guide\n\nBody one.",
              },
              {
                sourceId: "webpage",
                filename: "webpage-context.md",
                title: "Firecrawl Guide",
                url: "https://docs.example.com/guide-v2",
                host: "docs.example.com",
                text: "# Firecrawl Guide\n来源：https://docs.example.com/guide-v2\n\nBody two.",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/workbench/hindsight/thread/pinned-pages/prepare-send")) {
        return new Response(JSON.stringify({ shouldInject: false }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    });

    const localSnapshot = snapshotWorkbenchExtras(draftKey, ENV_ID);
    expect(localSnapshot.mentions).toHaveLength(2);

    // Fails closed when the connection does not support file attachment uploads
    const rejected = await prepareWorkbenchSendContext({
      environmentId: ENV_ID,
      threadId: "t-webpage",
      draftKey,
      promptText: "总结这两篇文章",
      workspaceRoot: "/work/proj",
      latestCompactionId: null,
      providerInstanceId: "codex",
      freshSession: true,
      isFirstTurn: true,
      usesAttachmentUploads: false,
      extrasSnapshot: localSnapshot,
    });
    expect(rejected).toEqual({
      ok: false,
      message: "当前连接不支持文件附件上传，无法发送工作台引用上下文。",
    });
    expect(fetchSpy).not.toHaveBeenCalled();

    // Uploads as native text/markdown file attachments with deduplicated filenames
    const prepared = await prepareWorkbenchSendContext({
      environmentId: ENV_ID,
      threadId: "t-webpage",
      draftKey,
      promptText: "总结这两篇文章",
      workspaceRoot: "/work/proj",
      latestCompactionId: null,
      providerInstanceId: "codex",
      freshSession: true,
      isFirstTurn: true,
      usesAttachmentUploads: true,
      extrasSnapshot: localSnapshot,
    });
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    expect(prepared.contextRecords).toEqual([]);
    expect(prepared.attachments).toHaveLength(2);
    expect(prepared.attachments.map((item) => item.name)).toEqual([
      "webpage-Firecrawl-Guide.md",
      "webpage-Firecrawl-Guide-2.md",
    ]);
    expect(prepared.attachments.every((item) => item.mimeType === "text/markdown")).toBe(true);
    expect(await prepared.attachments[0]?.file?.text()).toContain("Body one.");
    expect(await prepared.attachments[1]?.file?.text()).toContain("Body two.");
    expect(uploadMocks.started).toHaveLength(2);

    // Remote environment must completely bypass webpage mention expansion without calling fetch
    fetchSpy.mockClear();
    const remoteEnvId = EnvironmentId.make("env-remote");
    expect(snapshotWorkbenchExtras(draftKey, remoteEnvId).mentions).toEqual([]);
    const remotePrepared = await prepareWorkbenchSendContext({
      environmentId: remoteEnvId,
      threadId: "t-remote-wp",
      draftKey,
      promptText: "远程提问",
      workspaceRoot: "/remote/proj",
      latestCompactionId: null,
      providerInstanceId: "codex",
      freshSession: true,
      isFirstTurn: true,
      usesAttachmentUploads: true,
      extrasSnapshot: localSnapshot,
    });
    expect(remotePrepared.ok).toBe(true);
    if (!remotePrepared.ok) return;
    expect(remotePrepared.attachments).toEqual([]);
    expect(remotePrepared.contextRecords).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("uploads library mentions as deduplicated markdown file attachments and fails closed without attachment uploads", async () => {
    const draftKey = "draft:library-attachment";
    const snippetChip: WorkbenchMentionChip = {
      sourceId: "library",
      itemId: encodeLibrarySnippetMentionItemId({
        path: "specs/auth.md",
        startLine: 3,
        endLine: 8,
        heading: "鉴权说明",
      }),
      label: "auth.md L3-L8",
      sublabel: "鉴权说明",
    };
    const fileChip: WorkbenchMentionChip = {
      sourceId: "library",
      itemId: encodeLibraryFileMentionItemId("specs/auth.md"),
      label: "auth.md",
      sublabel: "specs/auth.md",
    };
    useWorkbenchMentionStore.getState().setMentions(draftKey, [snippetChip, fileChip]);
    vi.spyOn(appAtomRegistry, "get").mockImplementation((atom) =>
      atom === localEnvironmentIdAtom ? ENV_ID : undefined,
    );

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/workbench/mentions/expand")) {
        return new Response(
          JSON.stringify({
            blocks: [
              {
                sourceId: "library",
                filename: "auth.md",
                title: "Auth Guide",
                text: "# Auth Guide (L3-L8)\n\nSnippet body.",
              },
              {
                sourceId: "library",
                filename: "auth.md",
                title: "Auth Guide",
                text: "# Auth Guide\n\nFull document body.",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/workbench/hindsight/thread/pinned-pages/prepare-send")) {
        return new Response(JSON.stringify({ shouldInject: false }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    });

    const localSnapshot = snapshotWorkbenchExtras(draftKey, ENV_ID);
    const rejected = await prepareWorkbenchSendContext({
      environmentId: ENV_ID,
      threadId: "t-lib",
      draftKey,
      promptText: "结合本地资料回答",
      workspaceRoot: "/work/proj",
      latestCompactionId: null,
      providerInstanceId: "codex",
      freshSession: true,
      isFirstTurn: true,
      usesAttachmentUploads: false,
      extrasSnapshot: localSnapshot,
    });
    expect(rejected).toEqual({
      ok: false,
      message: "当前连接不支持文件附件上传，无法发送工作台引用上下文。",
    });
    expect(fetchSpy).not.toHaveBeenCalled();

    const prepared = await prepareWorkbenchSendContext({
      environmentId: ENV_ID,
      threadId: "t-lib",
      draftKey,
      promptText: "结合本地资料回答",
      workspaceRoot: "/work/proj",
      latestCompactionId: null,
      providerInstanceId: "codex",
      freshSession: true,
      isFirstTurn: true,
      usesAttachmentUploads: true,
      extrasSnapshot: localSnapshot,
    });
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    expect(prepared.contextRecords).toEqual([]);
    expect(prepared.attachments.map((item) => item.name)).toEqual([
      "library-Auth-Guide.md",
      "library-Auth-Guide-2.md",
    ]);
    expect(prepared.attachments.every((item) => item.mimeType === "text/markdown")).toBe(true);
    expect(await prepared.attachments[0]?.file?.text()).toContain("Snippet body.");
    expect(await prepared.attachments[1]?.file?.text()).toContain("Full document body.");
    expect(uploadMocks.started).toHaveLength(2);
  });

  it("uploads inline pasted webpage clip mentions directly as markdown attachments without calling /mentions/expand", async () => {
    const draftKey = "draft:webpage-inline-clip";
    const clipA: WorkbenchMentionChip = {
      sourceId: "webpage",
      itemId: encodeWebpageClipMentionItemId("cap-a"),
      label: "Linux.do 讨论帖",
      sublabel: "linux.do",
      inlineWebpageClip: {
        filename: "linux-do-topic.md",
        title: "Linux.do 讨论帖",
        host: "linux.do",
        sourceUrl: "https://linux.do/t/topic/12345",
        markdown: "## 1楼\n\n这是粘贴剪藏的正文内容。",
      },
    };
    const clipB: WorkbenchMentionChip = {
      sourceId: "webpage",
      itemId: encodeWebpageClipMentionItemId("cap-b"),
      label: "Linux.do 讨论帖",
      sublabel: "linux.do",
      inlineWebpageClip: {
        filename: "linux-do-topic.md",
        title: "Linux.do 讨论帖",
        host: "linux.do",
        sourceUrl: null,
        markdown: "第二份剪藏正文。",
      },
    };
    useWorkbenchMentionStore.getState().setMentions(draftKey, [clipA, clipB]);
    vi.spyOn(appAtomRegistry, "get").mockImplementation((atom) =>
      atom === localEnvironmentIdAtom ? ENV_ID : undefined,
    );

    const requestedUrls: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      requestedUrls.push(url);
      if (url.includes("/api/workbench/hindsight/thread/pinned-pages/prepare-send")) {
        return new Response(JSON.stringify({ shouldInject: false }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    });

    const localSnapshot = snapshotWorkbenchExtras(draftKey, ENV_ID);

    // Fails closed without calling fetch when attachment uploads are disabled
    const rejected = await prepareWorkbenchSendContext({
      environmentId: ENV_ID,
      threadId: "t-clip",
      draftKey,
      promptText: "总结这两段剪藏",
      workspaceRoot: "/work/proj",
      latestCompactionId: null,
      providerInstanceId: "codex",
      freshSession: true,
      isFirstTurn: true,
      usesAttachmentUploads: false,
      extrasSnapshot: localSnapshot,
    });
    expect(rejected).toEqual({
      ok: false,
      message: "当前连接不支持文件附件上传，无法发送工作台引用上下文。",
    });
    expect(fetchSpy).not.toHaveBeenCalled();

    // Uploads inline clips as deduplicated .md files and skips /api/workbench/mentions/expand
    const prepared = await prepareWorkbenchSendContext({
      environmentId: ENV_ID,
      threadId: "t-clip",
      draftKey,
      promptText: "总结这两段剪藏",
      workspaceRoot: "/work/proj",
      latestCompactionId: null,
      providerInstanceId: "codex",
      freshSession: true,
      isFirstTurn: true,
      usesAttachmentUploads: true,
      extrasSnapshot: localSnapshot,
    });
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    expect(requestedUrls.some((url) => url.includes("/api/workbench/mentions/expand"))).toBe(false);
    expect(prepared.contextRecords).toEqual([]);
    expect(prepared.attachments).toHaveLength(2);
    expect(prepared.attachments.map((item) => item.name)).toEqual([
      "webpage-Linux.do-讨论帖.md",
      "webpage-Linux.do-讨论帖-2.md",
    ]);
    expect(prepared.attachments.every((item) => item.mimeType === "text/markdown")).toBe(true);
    const firstText = await prepared.attachments[0]?.file?.text();
    expect(firstText).toContain("# Linux.do 讨论帖");
    expect(firstText).toContain("来源：https://linux.do/t/topic/12345");
    expect(firstText).toContain("这是粘贴剪藏的正文内容。");
    const secondText = await prepared.attachments[1]?.file?.text();
    expect(secondText).toContain("# Linux.do 讨论帖");
    expect(secondText).not.toContain("来源：");
    expect(secondText).toContain("第二份剪藏正文。");
    expect(uploadMocks.started).toHaveLength(2);
  });

  it("expands mcp-tool mentions directly into lightweight inline context records without /mentions/expand or file attachments", async () => {
    const draftKey = "draft:mcp-tool-only";
    const chipWithPayload: WorkbenchMentionChip = {
      sourceId: "mcp-tool",
      itemId: encodeMcpToolMentionItemId("hindsight", "hindsight_recall"),
      label: "hindsight · hindsight_recall",
      sublabel: "Antigravity 原生",
      inlineMcpTool: {
        serverName: "hindsight",
        toolName: "hindsight_recall",
        description: "Recall long-term project memories",
        sourceLabel: "Antigravity 原生",
      },
    };
    const chipIdFallback: WorkbenchMentionChip = {
      sourceId: "mcp-tool",
      itemId: encodeMcpToolMentionItemId("exa", "web_search_exa"),
      label: "exa · web_search_exa",
    };
    useWorkbenchMentionStore.getState().setMentions(draftKey, [chipWithPayload, chipIdFallback]);
    vi.spyOn(appAtomRegistry, "get").mockImplementation((atom) =>
      atom === localEnvironmentIdAtom ? ENV_ID : undefined,
    );

    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const snapshot = snapshotWorkbenchExtras(draftKey, ENV_ID);

    // Succeeds even when file attachment uploads are disabled, and never calls fetch
    const prepared = await prepareWorkbenchSendContext({
      environmentId: ENV_ID,
      threadId: "t-mcp-only",
      draftKey,
      promptText: "帮我查一下鉴权相关的历史经验",
      workspaceRoot: "/work/proj",
      latestCompactionId: null,
      providerInstanceId: "codex",
      freshSession: true,
      isFirstTurn: true,
      usesAttachmentUploads: false,
      extrasSnapshot: snapshot,
    });
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(prepared.attachments).toEqual([]);
    expect(uploadMocks.started).toEqual([]);
    expect(prepared.contextRecords).toHaveLength(2);

    const firstParsed = parseMcpToolContextRecord(prepared.contextRecords[0]);
    expect(firstParsed).not.toBeNull();
    expect(firstParsed?.label).toBe("hindsight · hindsight_recall");
    expect(firstParsed?.payload).toMatchObject({
      v: 1,
      serverName: "hindsight",
      toolName: "hindsight_recall",
      sourceLabel: "Antigravity 原生",
      description: "Recall long-term project memories",
    });
    const firstDisplay = stripMcpToolTagForDisplay(firstParsed!.payload.content);
    expect(firstDisplay).toContain("hindsight");
    expect(firstDisplay).toContain("hindsight_recall");
    expect(firstDisplay).toContain("Recall long-term project memories");

    const secondParsed = parseMcpToolContextRecord(prepared.contextRecords[1]);
    expect(secondParsed?.payload).toMatchObject({
      serverName: "exa",
      toolName: "web_search_exa",
    });

    const applied = applyWorkbenchContextToMessage({
      text: "帮我查一下鉴权相关的历史经验",
      context: undefined,
      contextRecords: prepared.contextRecords,
    });
    expect(applied.text).toContain("帮我查一下鉴权相关的历史经验");
    expect(applied.text).toContain("t3-context://v1/workbench-mcp-tool/");
    expect(applied.text).not.toContain("<workbench_mcp_tool>");
    expect(applied.context?.records).toHaveLength(2);
  });

  it("merges mcp-tool inline context records with external mentions and memory items, and aborts cleanly on expand failure", async () => {
    const draftKey = "draft:mcp-mixed";
    const mcpChip: WorkbenchMentionChip = {
      sourceId: "mcp-tool",
      itemId: encodeMcpToolMentionItemId("magpie", "magpie_search"),
      label: "magpie · magpie_search",
      inlineMcpTool: {
        serverName: "magpie",
        toolName: "magpie_search",
        description: "Semantic code search",
      },
    };
    useWorkbenchMentionStore.getState().setMentions(draftKey, [makeMention("dt-1"), mcpChip]);
    useMemoryAssistStore.getState().setItems(draftKey, [makePage("kp-1", "架构约定")]);
    vi.spyOn(appAtomRegistry, "get").mockImplementation((atom) =>
      atom === localEnvironmentIdAtom ? ENV_ID : undefined,
    );

    const expandBodies: Array<{ mentions?: Array<{ sourceId: string; itemId: string }> }> = [];
    let shouldFailExpand = false;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/workbench/mentions/expand")) {
        expandBodies.push(
          JSON.parse(String(init?.body ?? "{}")) as {
            mentions?: Array<{ sourceId: string; itemId: string }>;
          },
        );
        if (shouldFailExpand) {
          return new Response(
            JSON.stringify({ error: { code: "expand_failed", message: "钉钉展开失败" } }),
            { status: 502, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            blocks: [
              {
                sourceId: "dingtalk",
                filename: "dingtalk-chat.txt",
                text: "张三：线上接口报错了",
              },
              {
                sourceId: "memory",
                delivery: "inline",
                filename: "hindsight-page-index.txt",
                text: "<hindsight_memory>\n1. [知识页 · 架构约定]\n</hindsight_memory>",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    });

    const snapshot = snapshotWorkbenchExtras(draftKey, ENV_ID);
    const prepared = await prepareWorkbenchSendContext({
      environmentId: ENV_ID,
      threadId: "t-mixed",
      draftKey,
      promptText: "结合钉钉消息并用 magpie 查一下代码",
      workspaceRoot: "/work/proj",
      latestCompactionId: null,
      providerInstanceId: "codex",
      freshSession: true,
      isFirstTurn: false,
      usesAttachmentUploads: true,
      extrasSnapshot: snapshot,
    });
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    // Only dingtalk and memory are sent to /mentions/expand; mcp-tool stays client-inline
    expect(expandBodies).toHaveLength(1);
    expect(expandBodies[0]?.mentions?.map((m) => m.sourceId)).toEqual(["dingtalk", "memory"]);
    expect(prepared.attachments.map((file) => file.name)).toEqual(["dingtalk-chat.txt"]);
    expect(prepared.contextRecords.map((record) => record.kind)).toEqual([
      "hindsight-knowledge",
      "workbench-mcp-tool",
    ]);

    // When /mentions/expand fails, preparation aborts and preserves all chips (including mcp-tool)
    shouldFailExpand = true;
    const failed = await prepareWorkbenchSendContext({
      environmentId: ENV_ID,
      threadId: "t-mixed",
      draftKey,
      promptText: "重试",
      workspaceRoot: "/work/proj",
      latestCompactionId: null,
      providerInstanceId: "codex",
      freshSession: true,
      isFirstTurn: false,
      usesAttachmentUploads: true,
      extrasSnapshot: snapshot,
    });
    expect(failed.ok).toBe(false);
    expect(
      useWorkbenchMentionStore
        .getState()
        .getMentions(draftKey)
        .map((c) => c.sourceId),
    ).toEqual(["dingtalk", "mcp-tool"]);
  });
});
