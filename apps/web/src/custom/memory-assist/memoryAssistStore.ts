/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom workbench memory assist labels */
import { create } from "zustand";

import type { MagpieMemoryItemData, MagpieMemoryKind, MagpieMemoryOrigin } from "../workbench/api";

export const MAX_SELECTED_MEMORIES_PER_DRAFT = 6;

export const MEMORY_KIND_OPTIONS: ReadonlyArray<{
  readonly value: MagpieMemoryKind;
  readonly label: string;
  readonly hint: string;
}> = [
  { value: "procedure", label: "做法", hint: "可复用的工作流或排查步骤" },
  { value: "profile", label: "关于你", hint: "姓名、署名、角色等个人信息" },
  { value: "preference", label: "偏好", hint: "表达与做事习惯" },
  { value: "rule", label: "规则", hint: "纠偏得出的明确约束" },
  { value: "fact", label: "事实", hint: "代码里看不出来的环境或主机信息" },
  { value: "reference", label: "参考", hint: "文档、看板或目录位置" },
  { value: "episode", label: "决定", hint: "已拍板的方案与原因" },
];

export const MEMORY_KIND_LABELS: Readonly<Record<MagpieMemoryKind, string>> = {
  profile: "关于你",
  preference: "偏好",
  rule: "规则",
  fact: "事实",
  reference: "参考",
  procedure: "做法",
  episode: "决定",
};

export const MEMORY_ORIGIN_LABELS: Readonly<Record<MagpieMemoryOrigin, string>> = {
  user: "手动记录",
  agent: "Agent 写入",
  inferred: "自动学习",
};

export interface MemoryPromptUndoState {
  readonly originalPrompt: string;
  readonly optimizedPrompt: string;
  readonly restoredMemories: readonly MagpieMemoryItemData[];
  readonly notes: string | null;
}

interface MemoryAssistState {
  readonly selectedByDraft: Readonly<Record<string, readonly MagpieMemoryItemData[]>>;
  readonly undoByDraft: Readonly<Record<string, MemoryPromptUndoState>>;
  readonly revision: number;
  toggleMemory: (draftKey: string, memory: MagpieMemoryItemData) => void;
  setMemories: (draftKey: string, memories: readonly MagpieMemoryItemData[]) => void;
  removeMemory: (draftKey: string, memoryId: string) => void;
  clearDraft: (draftKey: string) => void;
  getSelectedMemories: (draftKey: string) => readonly MagpieMemoryItemData[];
  setUndo: (draftKey: string, undo: MemoryPromptUndoState | null) => void;
  bumpRevision: () => void;
}

const EMPTY_MEMORIES: readonly MagpieMemoryItemData[] = [];

function toBase64Url(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "");
}

export function encodeMemoryMentionItemId(memoryIds: readonly string[]): string {
  const unique = [...new Set(memoryIds.map((id) => id.trim()).filter(Boolean))];
  return `mm:${toBase64Url(JSON.stringify({ kind: "memories", memoryIds: unique }))}`;
}

export function formatMemorySummary(text: string, maxChars = 42): string {
  const firstLine = text.split(/\r?\n/u)[0]?.trim() ?? text.trim();
  if (firstLine.length <= maxChars) return firstLine;
  return `${firstLine.slice(0, maxChars - 1)}…`;
}

export function formatMemoryUpdatedTime(iso: string): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export const useMemoryAssistStore = create<MemoryAssistState>((set, get) => ({
  selectedByDraft: {},
  undoByDraft: {},
  revision: 0,
  toggleMemory: (draftKey, memory) => {
    const current = get().selectedByDraft[draftKey] ?? EMPTY_MEMORIES;
    const exists = current.some((entry) => entry.id === memory.id);
    const next = exists
      ? current.filter((entry) => entry.id !== memory.id)
      : current.length >= MAX_SELECTED_MEMORIES_PER_DRAFT
        ? current
        : [...current, memory];
    set((state) => {
      if (next.length === 0) {
        const rest = { ...state.selectedByDraft };
        delete rest[draftKey];
        return { selectedByDraft: rest };
      }
      return {
        selectedByDraft: {
          ...state.selectedByDraft,
          [draftKey]: next,
        },
      };
    });
  },
  setMemories: (draftKey, memories) => {
    const deduped: MagpieMemoryItemData[] = [];
    const seen = new Set<string>();
    for (const memory of memories) {
      if (seen.has(memory.id)) continue;
      seen.add(memory.id);
      deduped.push(memory);
      if (deduped.length >= MAX_SELECTED_MEMORIES_PER_DRAFT) break;
    }
    set((state) => {
      if (deduped.length === 0) {
        const rest = { ...state.selectedByDraft };
        delete rest[draftKey];
        return { selectedByDraft: rest };
      }
      return {
        selectedByDraft: {
          ...state.selectedByDraft,
          [draftKey]: deduped,
        },
      };
    });
  },
  removeMemory: (draftKey, memoryId) => {
    set((state) => {
      const current = state.selectedByDraft[draftKey];
      if (!current) return state;
      const next = current.filter((entry) => entry.id !== memoryId);
      if (next.length === 0) {
        const rest = { ...state.selectedByDraft };
        delete rest[draftKey];
        return { selectedByDraft: rest };
      }
      return {
        selectedByDraft: {
          ...state.selectedByDraft,
          [draftKey]: next,
        },
      };
    });
  },
  clearDraft: (draftKey) => {
    set((state) => {
      const nextSelected = { ...state.selectedByDraft };
      const nextUndo = { ...state.undoByDraft };
      delete nextSelected[draftKey];
      delete nextUndo[draftKey];
      return { selectedByDraft: nextSelected, undoByDraft: nextUndo };
    });
  },
  getSelectedMemories: (draftKey) => get().selectedByDraft[draftKey] ?? EMPTY_MEMORIES,
  setUndo: (draftKey, undo) => {
    set((state) => {
      if (undo === null) {
        if (!(draftKey in state.undoByDraft)) return state;
        const rest = { ...state.undoByDraft };
        delete rest[draftKey];
        return { undoByDraft: rest };
      }
      return {
        undoByDraft: {
          ...state.undoByDraft,
          [draftKey]: undo,
        },
      };
    });
  },
  bumpRevision: () => set((state) => ({ revision: state.revision + 1 })),
}));

export function useDraftSelectedMemories(draftKey: string): readonly MagpieMemoryItemData[] {
  return useMemoryAssistStore((state) => state.selectedByDraft[draftKey] ?? EMPTY_MEMORIES);
}

export function useDraftMemoryUndo(draftKey: string): MemoryPromptUndoState | null {
  return useMemoryAssistStore((state) => state.undoByDraft[draftKey] ?? null);
}
