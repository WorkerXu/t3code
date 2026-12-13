import type { TaskFolder } from "@t3tools/contracts";
import { create } from "zustand";

import type { RulebookThreadResolveResponse } from "./api";

export interface ThreadRulebooksEntry {
  readonly requestKey: string;
  readonly data: RulebookThreadResolveResponse | null;
  readonly error: string | null;
}

interface RulebooksStoreState {
  readonly entries: Readonly<Record<string, ThreadRulebooksEntry>>;
  readonly revisionByThread: Readonly<Record<string, number>>;
  readonly taskFoldersByThread: Readonly<Record<string, TaskFolder | null>>;
  readonly catalogRevision: number;
  readonly inboxRevision: number;
  notifyInboxChanged: () => void;
  setEntry: (threadKey: string, entry: ThreadRulebooksEntry) => void;
  setThreadTaskFolder: (threadKey: string, taskFolder: TaskFolder | null) => void;
  applyInjected: (threadKey: string, lastInjectedAt: string) => void;
  notifyCatalogChanged: () => void;
}

export function threadRulebooksKey(environmentId: string, threadId: string): string {
  return `${environmentId}\0${threadId}`;
}

export const useRulebooksStore = create<RulebooksStoreState>((set) => ({
  entries: {},
  revisionByThread: {},
  taskFoldersByThread: {},
  catalogRevision: 0,
  inboxRevision: 0,
  notifyInboxChanged: () => set((state) => ({ inboxRevision: state.inboxRevision + 1 })),

  setEntry: (threadKey, entry) => {
    set((state) => ({
      entries: {
        ...state.entries,
        [threadKey]: entry,
      },
    }));
  },

  setThreadTaskFolder: (threadKey, taskFolder) => {
    set((state) => {
      if (state.taskFoldersByThread[threadKey] === taskFolder) {
        return state;
      }
      return {
        taskFoldersByThread: {
          ...state.taskFoldersByThread,
          [threadKey]: taskFolder,
        },
      };
    });
  },

  applyInjected: (threadKey, lastInjectedAt) => {
    set((state) => {
      const existing = state.entries[threadKey];
      const nextRev = (state.revisionByThread[threadKey] ?? 0) + 1;
      if (!existing?.data) {
        return {
          revisionByThread: {
            ...state.revisionByThread,
            [threadKey]: nextRev,
          },
        };
      }
      return {
        entries: {
          ...state.entries,
          [threadKey]: {
            ...existing,
            data: {
              ...existing.data,
              pendingInjection: false,
              lastInjectedAt,
            },
          },
        },
        revisionByThread: {
          ...state.revisionByThread,
          [threadKey]: nextRev,
        },
      };
    });
  },

  notifyCatalogChanged: () => {
    set((state) => ({ catalogRevision: state.catalogRevision + 1 }));
  },
}));
