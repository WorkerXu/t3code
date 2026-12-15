import { EnvironmentId } from "@t3tools/contracts";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { fetchArchifyDiffContext } from "../workbench/api";
import {
  MAX_ARCHIFY_CONTEXT_PAYLOAD_CHARS,
  WORKBENCH_ARCHIFY_DIFF_CONTEXT_KIND,
  WORKBENCH_ARCHIFY_NODE_CONTEXT_KIND,
  buildArchifyContextRecords,
  parseArchifyContextRecord,
  stripArchifyTagForDisplay,
} from "./archifyContextRecords";
import { expandWorkbenchMentionsForSend } from "./expandWorkbenchMentionsForSend";
import {
  MAX_ARCHIFY_NODES_PER_CHIP,
  MAX_WORKBENCH_MENTIONS_PER_DRAFT,
  useWorkbenchMentionStore,
  type InlineArchifyNodeEntry,
  type WorkbenchMentionChip,
} from "./workbenchMentionStore";

function makeNode(
  id: string,
  label = `Node ${id}`,
  explanation = `Explains ${id}`,
): InlineArchifyNodeEntry {
  return {
    nodeId: id,
    nodeLabel: label,
    explanation,
    sources: [{ path: `src/${id}.ts`, line: 10, endLine: 24 }],
    incoming: ["Gateway"],
    outgoing: ["Database"],
  };
}

describe("archifyContextRecords & mention store merging", () => {
  beforeEach(() => {
    useWorkbenchMentionStore.setState({ byDraftKey: {} });
    vi.unstubAllGlobals();
  });

  it("merges multiple nodes from the same diagram into one chip, deduplicates by nodeId, and does not consume extra mention slots", () => {
    const draftKey = "draft:archify-merge";
    const store = useWorkbenchMentionStore.getState();

    // Pre-fill 3 other mentions so only 1 of 4 slots remains
    for (let i = 1; i <= MAX_WORKBENCH_MENTIONS_PER_DRAFT - 1; i += 1) {
      expect(
        store.addMention(draftKey, {
          sourceId: "jarvis",
          itemId: `bug-${i}`,
          label: `Bug ${i}`,
        }).added,
      ).toBe(true);
    }

    // 1st node uses the 4th slot
    const first = store.upsertArchifyNodeMention(draftKey, {
      diagramKey: "workspace:/repo/arch.html",
      diagramTitle: "Auth Architecture",
      diagramPath: "/repo/arch.html",
      blueprintPath: "/repo/candidate.json",
      repoRoot: "/repo",
      node: makeNode("auth", "Auth"),
    });
    expect(first.status).toBe("added");
    expect(useWorkbenchMentionStore.getState().getMentions(draftKey)).toHaveLength(4);

    // 2nd & 3rd nodes merge into the SAME chip without exceeding the 4-chip limit
    const second = store.upsertArchifyNodeMention(draftKey, {
      diagramKey: "workspace:/repo/arch.html",
      diagramTitle: "Auth Architecture",
      diagramPath: "/repo/arch.html",
      node: makeNode("token", "Token Service"),
    });
    expect(second.status).toBe("merged");

    const third = store.upsertArchifyNodeMention(draftKey, {
      diagramKey: "workspace:/repo/arch.html",
      diagramTitle: "Auth Architecture",
      diagramPath: "/repo/arch.html",
      node: makeNode("session", "Session Store"),
    });
    expect(third.status).toBe("merged");

    // Duplicate nodeId updates in-place instead of growing node count
    const duplicate = store.upsertArchifyNodeMention(draftKey, {
      diagramKey: "workspace:/repo/arch.html",
      diagramTitle: "Auth Architecture",
      diagramPath: "/repo/arch.html",
      node: makeNode("auth", "Auth", "Updated explanation"),
    });
    expect(duplicate.status).toBe("updated");

    const chips = useWorkbenchMentionStore.getState().getMentions(draftKey);
    expect(chips).toHaveLength(4);
    const archifyChip = chips.find((c) => c.sourceId === "archify-node");
    expect(archifyChip?.label).toBe("架构节点 · Auth (3个)");
    expect(archifyChip?.inlineArchify?.kind).toBe("nodes");
    if (archifyChip?.inlineArchify?.kind === "nodes") {
      expect(archifyChip.inlineArchify.nodes.map((n) => n.nodeId)).toEqual([
        "auth",
        "token",
        "session",
      ]);
      expect(archifyChip.inlineArchify.nodes[0]?.explanation).toBe("Updated explanation");
    }

    // A different diagram is rejected when all 4 draft slots are full
    const otherDiagram = store.upsertArchifyNodeMention(draftKey, {
      diagramKey: "workspace:/repo/other.html",
      diagramTitle: "Other",
      diagramPath: "/repo/other.html",
      node: makeNode("other-1", "Other 1"),
    });
    expect(otherDiagram.status).toBe("mention-limit");

    // Adding up to 8 unique nodes succeeds, 9th hits node-limit
    for (let i = 4; i <= MAX_ARCHIFY_NODES_PER_CHIP; i += 1) {
      const res = store.upsertArchifyNodeMention(draftKey, {
        diagramKey: "workspace:/repo/arch.html",
        diagramTitle: "Auth Architecture",
        diagramPath: "/repo/arch.html",
        node: makeNode(`n-${i}`, `Node ${i}`),
      });
      expect(res.status).toBe("merged");
    }
    const ninth = store.upsertArchifyNodeMention(draftKey, {
      diagramKey: "workspace:/repo/arch.html",
      diagramTitle: "Auth Architecture",
      diagramPath: "/repo/arch.html",
      node: makeNode("n-9", "Node 9"),
    });
    expect(ninth.status).toBe("node-limit");
  });

  it("truncates serialized payload strictly below 48,000 chars and escapes closing tags", () => {
    const hugeFiles = Array.from({ length: 120 }, (_, i) => ({
      path: `apps/web/src/very-long-directory-segment-for-truncation-testing-${i}/${"模块".repeat(40)}/file-${i}.ts`,
      status: "M",
      additions: 100 + i,
      deletions: 20 + i,
    }));
    const diffChip: WorkbenchMentionChip = {
      sourceId: "archify-diff",
      itemId: "archify-diff:repo:branch",
      label: "架构 Diff · t3code",
      inlineArchify: {
        kind: "diff",
        repoPath: "/ws/t3code",
        repoName: "t3code",
        diffKind: "branch",
        branchName: "feat/archify",
        headSha: "abc1234",
        baseRef: "main",
        mergeBaseSha: "def5678",
        hasOriginRemote: true,
        recommendedSkill: "archify-pr",
        totalChangedFiles: 120,
        totalAdditions: 5_000,
        totalDeletions: 1_200,
        files: hugeFiles,
        moduleSummary: Array.from({ length: 40 }, (_, i) => ({
          module: `module-${i}-${"架构".repeat(30)}`,
          fileCount: 3,
        })),
      },
    };

    const nodeChip: WorkbenchMentionChip = {
      sourceId: "archify-node",
      itemId: "archify-node:huge",
      label: "架构节点 · Core",
      inlineArchify: {
        kind: "nodes",
        diagramKey: "workspace:/ws/huge.html",
        diagramTitle: "Huge Diagram",
        diagramPath: "/ws/huge.html",
        nodes: Array.from({ length: 8 }, (_, i) => ({
          nodeId: `node-${i}`,
          nodeLabel: `Node ${i}`,
          explanation: `包含恶意关闭标签 </workbench_archify_node> ${'说明内容"换行\n'.repeat(400)}`,
          sources: Array.from({ length: 20 }, (_, j) => ({
            path: `src/module-${i}/file-${j}-${"路径".repeat(30)}.ts`,
            line: j + 1,
            label: "evidence",
          })),
          incoming: Array.from({ length: 24 }, (_, j) => `Upstream-${i}-${j}-${"调用".repeat(25)}`),
          outgoing: Array.from(
            { length: 24 },
            (_, j) => `Downstream-${i}-${j}-${"依赖".repeat(25)}`,
          ),
        })),
      },
    };

    const records = buildArchifyContextRecords({
      requestId: "req-1",
      chips: [nodeChip, diffChip],
    });
    expect(records).toHaveLength(2);

    for (const record of records) {
      const serializedLength = JSON.stringify(record.payload).length;
      expect(serializedLength).toBeLessThanOrEqual(MAX_ARCHIFY_CONTEXT_PAYLOAD_CHARS);
    }

    const parsedNode = parseArchifyContextRecord(records[0]);
    expect(parsedNode?.kind).toBe("node");
    expect(records[0]?.kind).toBe(WORKBENCH_ARCHIFY_NODE_CONTEXT_KIND);
    if (parsedNode?.kind === "node") {
      expect(parsedNode.payload.content).toContain("<\\/workbench_archify_node");
      expect(stripArchifyTagForDisplay(parsedNode.payload.content)).toContain("Huge Diagram");
    }

    const parsedDiff = parseArchifyContextRecord(records[1]);
    expect(parsedDiff?.kind).toBe("diff");
    expect(records[1]?.kind).toBe(WORKBENCH_ARCHIFY_DIFF_CONTEXT_KIND);
    if (parsedDiff?.kind === "diff") {
      expect(parsedDiff.payload.recommendedSkill).toBe("archify-pr");
      expect(stripArchifyTagForDisplay(parsedDiff.payload.content)).toContain("t3code");
    }
  });

  it("expands archify-node and archify-diff purely inline in expandWorkbenchMentionsForSend without calling Sidecar", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);

    const mentions: WorkbenchMentionChip[] = [
      {
        sourceId: "archify-node",
        itemId: "archify-node:ws:/repo/arch.html",
        label: "架构节点 · Auth",
        inlineArchify: {
          kind: "nodes",
          diagramKey: "workspace:/repo/arch.html",
          diagramTitle: "Auth Flow",
          diagramPath: "/repo/arch.html",
          nodes: [makeNode("auth", "Auth")],
        },
      },
      {
        sourceId: "archify-diff",
        itemId: "archify-diff:t3code:unstaged",
        label: "架构 Diff · t3code (未提交变更)",
        inlineArchify: {
          kind: "diff",
          repoPath: "/repo/t3code",
          repoName: "t3code",
          diffKind: "unstaged",
          branchName: "main",
          headSha: "1112223",
          baseRef: null,
          mergeBaseSha: null,
          hasOriginRemote: true,
          recommendedSkill: "archify-compare",
          totalChangedFiles: 2,
          totalAdditions: 40,
          totalDeletions: 12,
          files: [
            { path: "apps/web/src/App.tsx", status: "M", additions: 30, deletions: 10 },
            { path: "apps/web/src/main.tsx", status: "M", additions: 10, deletions: 2 },
          ],
          moduleSummary: [{ module: "apps/web/src", fileCount: 2 }],
        },
      },
    ];

    const result = await expandWorkbenchMentionsForSend({
      environmentId: EnvironmentId.make("env-local"),
      mentions,
      usesAttachmentUploads: false,
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.attachments).toHaveLength(0);
    expect(result.contextRecords).toHaveLength(2);
    expect(result.contextRecords.map((r) => r.kind)).toEqual([
      WORKBENCH_ARCHIFY_NODE_CONTEXT_KIND,
      WORKBENCH_ARCHIFY_DIFF_CONTEXT_KIND,
    ]);
  });

  it("fetches and normalizes Archify diff context from Sidecar API", async () => {
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      expect(url).toBe("/api/workbench/archify/diff-context");
      expect(init?.method).toBe("POST");
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      expect(body).toEqual({
        environmentId: "env-local",
        threadId: "thread-1",
        repoPath: "/ws/t3code",
        kind: "branch",
        baseRef: "main",
      });
      return new Response(
        JSON.stringify({
          repoPath: "/ws/t3code",
          repoName: "t3code",
          kind: "branch",
          branchName: "feat/archify",
          headSha: "1234567",
          baseRef: "main",
          mergeBaseSha: "7654321",
          hasOriginRemote: true,
          recommendedSkill: "archify-pr",
          totalChangedFiles: 1,
          totalAdditions: 50,
          totalDeletions: 5,
          truncated: false,
          files: [{ path: "apps/web/src/App.tsx", status: "M", additions: 50, deletions: 5 }],
          moduleSummary: [{ module: "apps/web/src", fileCount: 1 }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const diff = await fetchArchifyDiffContext("env-local", {
      threadId: "thread-1",
      repoPath: "/ws/t3code",
      kind: "branch",
      baseRef: "main",
    });

    expect(diff.recommendedSkill).toBe("archify-pr");
    expect(diff.files).toHaveLength(1);
    expect(diff.moduleSummary).toEqual([{ module: "apps/web/src", fileCount: 1 }]);
  });
});
