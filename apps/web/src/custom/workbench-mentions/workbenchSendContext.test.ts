import { EnvironmentId } from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { useThreadPinnedPagesStore } from "../hindsight-project/threadPinnedPagesStore";
import { useMemoryAssistStore, type SelectedMemoryItem } from "../memory-assist/memoryAssistStore";
import { useWorkbenchMentionStore, type WorkbenchMentionChip } from "./workbenchMentionStore";
import {
  applyWorkbenchContextToMessage,
  commitWorkbenchSendPostEffects,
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

afterEach(() => {
  useWorkbenchMentionStore.setState({ byDraftKey: {} });
  useMemoryAssistStore.setState({ selectedByDraft: {}, reflectByDraft: {} });
  useThreadPinnedPagesStore.setState({
    entries: {},
    revisionByThread: {},
    bankRevision: 0,
    autoSearchEnabledByDraft: {},
    autoSearchRevisionByDraft: {},
  });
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

  it("assembles memories + pinned pages + auto-search and respects commitPinnedPages=false for side chat", async () => {
    const draftKey = "draft:assemble";
    useMemoryAssistStore.getState().setItems(draftKey, [makeMemory("mem1")]);
    useThreadPinnedPagesStore.getState().toggleAutoSearch(draftKey);
    const snapshot = snapshotWorkbenchExtras(draftKey);

    vi.spyOn(appAtomRegistry, "get").mockImplementation((atom) =>
      atom === localEnvironmentIdAtom ? ENV_ID : undefined,
    );

    const markCalls: Array<Record<string, unknown>> = [];
    const requestedUrls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      requestedUrls.push(url);
      if (url.includes("/api/workbench/mentions/expand")) {
        return new Response(
          JSON.stringify({
            blocks: [
              {
                sourceId: "memory",
                filename: "memory.txt",
                text: "<hindsight_memory>\n关键架构记忆\n</hindsight_memory>",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/workbench/hindsight/thread/pinned-pages/prepare-send")) {
        return new Response(
          JSON.stringify({
            shouldInject: true,
            reason: "first_turn",
            pinnedCount: 1,
            autoMatchedCount: 1,
            block: { filename: "thread-knowledge-guide.txt", text: "常驻知识页指南内容" },
            commitState: {
              bankId: "bank-1",
              signature: "sig-1",
              compactionId: null,
              reason: "first_turn",
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/workbench/hindsight/thread/pinned-pages/mark-injected")) {
        markCalls.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return new Response(JSON.stringify({ ok: true, lastInjectedAt: "2026-12-07T00:00:00Z" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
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
    expect(prepared.contextRecords).toHaveLength(2);

    const applied = applyWorkbenchContextToMessage({
      text: "帮我排查登录问题",
      context: undefined,
      contextRecords: prepared.contextRecords,
    });
    expect(applied.context?.records).toHaveLength(2);
    expect(applied.text).toContain("帮我排查登录问题");

    // Side chat commits auto-search clear ONLY without overwriting parent thread's pinned injection state
    commitWorkbenchSendPostEffects({
      environmentId: ENV_ID,
      threadId: "t-parent",
      draftKey,
      pinnedPrepared: prepared.pinnedPrepared,
      commitPinnedPages: false,
    });
    expect(useThreadPinnedPagesStore.getState().autoSearchEnabledByDraft[draftKey]).toBeUndefined();
    expect(markCalls).toHaveLength(0);
    expect(requestedUrls.some((url) => url.includes("/pinned-skills"))).toBe(false);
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
});
