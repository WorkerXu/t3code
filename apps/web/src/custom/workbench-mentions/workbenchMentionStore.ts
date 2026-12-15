import { create } from "zustand";

export const MAX_WORKBENCH_MENTIONS_PER_DRAFT = 4;

interface InlineWebpageClipPayload {
  readonly filename: string;
  readonly title: string;
  readonly host?: string | undefined;
  readonly sourceUrl?: string | null | undefined;
  readonly markdown: string;
}

interface InlineMcpToolPayload {
  readonly serverName: string;
  readonly toolName: string;
  readonly description?: string | undefined;
  readonly sourceLabel?: string | undefined;
}

export interface WorkbenchMentionChip {
  readonly sourceId: "dingtalk" | "jarvis" | "webpage" | "library" | "mcp-tool";
  readonly itemId: string;
  readonly label: string;
  readonly sublabel?: string;
  readonly inlineWebpageClip?: InlineWebpageClipPayload | undefined;
  readonly inlineMcpTool?: InlineMcpToolPayload | undefined;
}

interface WorkbenchMentionState {
  readonly byDraftKey: Readonly<Record<string, readonly WorkbenchMentionChip[]>>;
  addMention: (draftKey: string, chip: WorkbenchMentionChip) => { added: boolean; reason?: string };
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
