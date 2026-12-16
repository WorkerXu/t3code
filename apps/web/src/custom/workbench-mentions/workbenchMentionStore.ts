import { create } from "zustand";

export const MAX_WORKBENCH_MENTIONS_PER_DRAFT = 4;
export const MAX_ARCHIFY_NODES_PER_CHIP = 8;

interface InlineMcpToolPayload {
  readonly serverName: string;
  readonly toolName: string;
  readonly description?: string | undefined;
  readonly sourceLabel?: string | undefined;
}

export interface InlineOpenCliConversationPayload {
  readonly provider: "chatgpt" | "gemini";
  readonly conversationId: string;
  readonly title: string;
  readonly url: string;
  readonly updatedAt?: string | null;
}

export interface InlineArchifyNodeSource {
  readonly path: string;
  readonly line?: number;
  readonly endLine?: number;
  readonly label?: string;
}

export interface InlineArchifyNodeEntry {
  readonly nodeId: string;
  readonly nodeLabel: string;
  readonly explanation?: string;
  readonly sources: readonly InlineArchifyNodeSource[];
  readonly incoming: readonly string[];
  readonly outgoing: readonly string[];
}

export type InlineArchifyPayload =
  | {
      readonly kind: "nodes";
      readonly diagramKey: string;
      readonly diagramTitle: string;
      readonly diagramPath: string;
      readonly blueprintPath?: string | null;
      readonly repoRoot?: string | null;
      readonly nodes: readonly InlineArchifyNodeEntry[];
    }
  | {
      readonly kind: "diff";
      readonly repoPath: string;
      readonly repoName: string;
      readonly diffKind: "branch" | "unstaged" | "commit" | "turn";
      readonly branchName: string | null;
      readonly headSha: string | null;
      readonly baseRef: string | null;
      readonly mergeBaseSha: string | null;
      readonly hasOriginRemote: boolean;
      readonly recommendedSkill: "archify-pr" | "archify-compare";
      readonly totalChangedFiles: number;
      readonly totalAdditions: number;
      readonly totalDeletions: number;
      readonly files: readonly {
        readonly path: string;
        readonly status: string;
        readonly additions: number;
        readonly deletions: number;
      }[];
      readonly moduleSummary: readonly {
        readonly module: string;
        readonly fileCount: number;
      }[];
    };

export interface UpsertArchifyNodeMentionInput {
  readonly diagramKey: string;
  readonly diagramTitle: string;
  readonly diagramPath: string;
  readonly blueprintPath?: string | null;
  readonly repoRoot?: string | null;
  readonly node: InlineArchifyNodeEntry;
}

export type UpsertArchifyNodeMentionResult =
  | {
      readonly added: true;
      readonly status: "added" | "merged";
      readonly nodeCount: number;
      readonly chip: WorkbenchMentionChip;
    }
  | {
      readonly added: false;
      readonly status: "updated";
      readonly reason: "duplicate";
      readonly nodeCount: number;
      readonly chip: WorkbenchMentionChip;
    }
  | {
      readonly added: false;
      readonly status: "node-limit" | "mention-limit";
      readonly reason: "node-limit" | "limit";
      readonly nodeCount: number;
    };

export type WorkbenchMentionSourceId =
  | "archify-node"
  | "archify-diff"
  | "camoucat"
  | "chatgpt"
  | "dingtalk"
  | "gemini"
  | "jarvis"
  | "library"
  | "mcp-tool"
  | "opencli"
  | "slack";

export interface WorkbenchMentionChip {
  readonly sourceId: WorkbenchMentionSourceId;
  readonly itemId: string;
  readonly label: string;
  readonly sublabel?: string;
  readonly inlineMcpTool?: InlineMcpToolPayload | undefined;
  readonly inlineArchify?: InlineArchifyPayload | undefined;
  readonly inlineOpenCliConversation?: InlineOpenCliConversationPayload | undefined;
}

function formatArchifyNodeChipLabel(nodes: readonly InlineArchifyNodeEntry[]): string {
  const firstLabel = nodes[0]?.nodeLabel.trim() || nodes[0]?.nodeId.trim() || "节点";
  if (nodes.length <= 1) {
    return `架构节点 · ${firstLabel}`;
  }
  return `架构节点 · ${firstLabel} (${nodes.length}个)`;
}

interface WorkbenchMentionState {
  readonly byDraftKey: Readonly<Record<string, readonly WorkbenchMentionChip[]>>;
  addMention: (draftKey: string, chip: WorkbenchMentionChip) => { added: boolean; reason?: string };
  upsertArchifyNodeMention: (
    draftKey: string,
    input: UpsertArchifyNodeMentionInput,
  ) => UpsertArchifyNodeMentionResult;
  removeMention: (draftKey: string, sourceId: string, itemId: string) => void;
  clearMentions: (draftKey: string) => void;
  setMentions: (draftKey: string, chips: readonly WorkbenchMentionChip[]) => void;
  getMentions: (draftKey: string) => readonly WorkbenchMentionChip[];
}

const EMPTY_CHIPS: readonly WorkbenchMentionChip[] = [];

export const useWorkbenchMentionStore = create<WorkbenchMentionState>((set, get) => ({
  byDraftKey: {},
  addMention: (draftKey, chip) => {
    const current = get().byDraftKey[draftKey] ?? EMPTY_CHIPS;
    if (current.some((entry) => entry.sourceId === chip.sourceId && entry.itemId === chip.itemId)) {
      return { added: false, reason: "duplicate" };
    }
    if (current.length >= MAX_WORKBENCH_MENTIONS_PER_DRAFT) {
      return { added: false, reason: "limit" };
    }
    set((state) => ({
      byDraftKey: {
        ...state.byDraftKey,
        [draftKey]: [...current, chip],
      },
    }));
    return { added: true };
  },
  upsertArchifyNodeMention: (draftKey, input) => {
    const diagramKey = input.diagramKey.trim() || input.diagramPath.trim() || "archify";
    const diagramTitle = input.diagramTitle.trim() || input.diagramPath.trim() || "架构图";
    const normalizedNode: InlineArchifyNodeEntry = {
      ...input.node,
      nodeId: input.node.nodeId.trim(),
      nodeLabel: input.node.nodeLabel.trim() || input.node.nodeId.trim(),
    };
    const current = get().byDraftKey[draftKey] ?? EMPTY_CHIPS;
    const existingIndex = current.findIndex(
      (entry) =>
        entry.sourceId === "archify-node" &&
        entry.inlineArchify?.kind === "nodes" &&
        entry.inlineArchify.diagramKey === diagramKey,
    );

    if (existingIndex >= 0) {
      const existing = current[existingIndex]!;
      const existingPayload = existing.inlineArchify;
      if (!existingPayload || existingPayload.kind !== "nodes") {
        return { added: false, status: "mention-limit", reason: "limit", nodeCount: 0 };
      }
      const existingNodeIndex = existingPayload.nodes.findIndex(
        (item) => item.nodeId === normalizedNode.nodeId,
      );
      if (existingNodeIndex >= 0) {
        const nextNodes = existingPayload.nodes.map((item, idx) =>
          idx === existingNodeIndex ? normalizedNode : item,
        );
        const nextChip: WorkbenchMentionChip = {
          ...existing,
          label: formatArchifyNodeChipLabel(nextNodes),
          sublabel: diagramTitle,
          inlineArchify: {
            ...existingPayload,
            diagramTitle,
            diagramPath: input.diagramPath || existingPayload.diagramPath,
            ...(input.blueprintPath !== undefined ? { blueprintPath: input.blueprintPath } : {}),
            ...(input.repoRoot !== undefined ? { repoRoot: input.repoRoot } : {}),
            nodes: nextNodes,
          },
        };
        set((state) => {
          const list = state.byDraftKey[draftKey] ?? EMPTY_CHIPS;
          const next = list.map((entry, idx) => (idx === existingIndex ? nextChip : entry));
          return { byDraftKey: { ...state.byDraftKey, [draftKey]: next } };
        });
        return {
          added: false,
          status: "updated",
          reason: "duplicate",
          nodeCount: nextNodes.length,
          chip: nextChip,
        };
      }
      if (existingPayload.nodes.length >= MAX_ARCHIFY_NODES_PER_CHIP) {
        return {
          added: false,
          status: "node-limit",
          reason: "node-limit",
          nodeCount: existingPayload.nodes.length,
        };
      }
      const nextNodes = [...existingPayload.nodes, normalizedNode];
      const nextChip: WorkbenchMentionChip = {
        ...existing,
        label: formatArchifyNodeChipLabel(nextNodes),
        sublabel: diagramTitle,
        inlineArchify: {
          ...existingPayload,
          diagramTitle,
          diagramPath: input.diagramPath || existingPayload.diagramPath,
          ...(input.blueprintPath !== undefined ? { blueprintPath: input.blueprintPath } : {}),
          ...(input.repoRoot !== undefined ? { repoRoot: input.repoRoot } : {}),
          nodes: nextNodes,
        },
      };
      set((state) => {
        const list = state.byDraftKey[draftKey] ?? EMPTY_CHIPS;
        const next = list.map((entry, idx) => (idx === existingIndex ? nextChip : entry));
        return { byDraftKey: { ...state.byDraftKey, [draftKey]: next } };
      });
      return {
        added: true,
        status: "merged",
        nodeCount: nextNodes.length,
        chip: nextChip,
      };
    }

    if (current.length >= MAX_WORKBENCH_MENTIONS_PER_DRAFT) {
      return { added: false, status: "mention-limit", reason: "limit", nodeCount: 0 };
    }

    const nextNodes = [normalizedNode];
    const nextChip: WorkbenchMentionChip = {
      sourceId: "archify-node",
      itemId: `archify-node:${diagramKey}`,
      label: formatArchifyNodeChipLabel(nextNodes),
      sublabel: diagramTitle,
      inlineArchify: {
        kind: "nodes",
        diagramKey,
        diagramTitle,
        diagramPath: input.diagramPath,
        ...(input.blueprintPath !== undefined ? { blueprintPath: input.blueprintPath } : {}),
        ...(input.repoRoot !== undefined ? { repoRoot: input.repoRoot } : {}),
        nodes: nextNodes,
      },
    };
    set((state) => ({
      byDraftKey: {
        ...state.byDraftKey,
        [draftKey]: [...(state.byDraftKey[draftKey] ?? EMPTY_CHIPS), nextChip],
      },
    }));
    return {
      added: true,
      status: "added",
      nodeCount: 1,
      chip: nextChip,
    };
  },
  removeMention: (draftKey, sourceId, itemId) => {
    set((state) => {
      const current = state.byDraftKey[draftKey];
      if (!current) return state;
      const next = current.filter(
        (entry) => !(entry.sourceId === sourceId && entry.itemId === itemId),
      );
      if (next.length === 0) {
        const rest = { ...state.byDraftKey };
        delete rest[draftKey];
        return { byDraftKey: rest };
      }
      return { byDraftKey: { ...state.byDraftKey, [draftKey]: next } };
    });
  },
  clearMentions: (draftKey) => {
    set((state) => {
      if (!(draftKey in state.byDraftKey)) return state;
      const rest = { ...state.byDraftKey };
      delete rest[draftKey];
      return { byDraftKey: rest };
    });
  },
  setMentions: (draftKey, chips) => {
    set((state) => {
      if (chips.length === 0) {
        const rest = { ...state.byDraftKey };
        delete rest[draftKey];
        return { byDraftKey: rest };
      }
      return {
        byDraftKey: {
          ...state.byDraftKey,
          [draftKey]: chips.slice(0, MAX_WORKBENCH_MENTIONS_PER_DRAFT),
        },
      };
    });
  },
  getMentions: (draftKey) => get().byDraftKey[draftKey] ?? EMPTY_CHIPS,
}));

export function useDraftWorkbenchMentions(draftKey: string): readonly WorkbenchMentionChip[] {
  return useWorkbenchMentionStore((state) => state.byDraftKey[draftKey] ?? EMPTY_CHIPS);
}
