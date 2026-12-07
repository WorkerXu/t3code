import { create } from "zustand";

import type { ThreadPinnedSkillsData } from "./toolsApi";

export interface ThreadPinnedSkillsStoreEntry {
  readonly requestKey: string;
  readonly data: ThreadPinnedSkillsData | null;
  readonly error: string | null;
}

interface ThreadPinnedSkillsStoreState {
  readonly entries: Readonly<Record<string, ThreadPinnedSkillsStoreEntry>>;
  readonly setEntry: (key: string, entry: ThreadPinnedSkillsStoreEntry) => void;
  readonly applyInjected: (key: string, lastInjectedAt: string) => void;
}

export function threadPinnedSkillsKey(
  environmentId: string,
  threadId: string,
  providerInstanceId: string,
): string {
  return `${environmentId}\0${threadId}\0${providerInstanceId}`;
}

export const useThreadPinnedSkillsStore = create<ThreadPinnedSkillsStoreState>((set) => ({
  entries: {},
  setEntry: (key, entry) =>
    set((state) => ({
      entries: {
        ...state.entries,
        [key]: entry,
      },
    })),
  applyInjected: (key, lastInjectedAt) =>
    set((state) => {
      const existing = state.entries[key];
      if (!existing?.data) return state;
      return {
        entries: {
          ...state.entries,
          [key]: {
            ...existing,
            data: {
              ...existing.data,
              pendingInjection: false,
              lastInjectedAt,
            },
          },
        },
      };
    }),
}));
