import { create } from "zustand";

import type { ThreadPinnedPagesResponseData } from "./api";

export interface ThreadPinnedPagesEntry {
  readonly requestKey: string;
  readonly data: ThreadPinnedPagesResponseData | null;
  readonly error: string | null;
}

interface ThreadPinnedPagesStoreState {
  readonly entries: Readonly<Record<string, ThreadPinnedPagesEntry>>;
  readonly revisionByThread: Readonly<Record<string, number>>;
  readonly bankRevision: number;
  readonly autoSearchEnabledByDraft: Readonly<Record<string, boolean>>;
  readonly autoSearchRevisionByDraft: Readonly<Record<string, number>>;
  setEntry: (threadKey: string, entry: ThreadPinnedPagesEntry) => void;
  applyInjected: (threadKey: string, lastInjectedAt: string) => void;
  notifyBankChanged: () => void;
  toggleAutoSearch: (draftKey: string) => void;
  clearAutoSearch: (draftKey: string, expectedRevision?: number) => void;
}

export function threadPinnedPagesKey(environmentId: string, threadId: string): string {
  return `${environmentId}\0${threadId}`;
}

export const useThreadPinnedPagesStore = create<ThreadPinnedPagesStoreState>((set) => ({
  entries: {},
  revisionByThread: {},
  bankRevision: 0,
  autoSearchEnabledByDraft: {},
  autoSearchRevisionByDraft: {},

  setEntry: (threadKey, entry) => {
    set((state) => ({
      entries: {
        ...state.entries,
        [threadKey]: entry,
      },
    }));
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
              usingProjectDefaults: false,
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

  notifyBankChanged: () => {
    set((state) => ({ bankRevision: state.bankRevision + 1 }));
  },

  toggleAutoSearch: (draftKey) => {
    set((state) => {
      const next = !state.autoSearchEnabledByDraft[draftKey];
      const nextRev = (state.autoSearchRevisionByDraft[draftKey] ?? 0) + 1;
      if (!next) {
        const { [draftKey]: _removed, ...rest } = state.autoSearchEnabledByDraft;
        return {
          autoSearchEnabledByDraft: rest,
          autoSearchRevisionByDraft: {
            ...state.autoSearchRevisionByDraft,
            [draftKey]: nextRev,
          },
        };
      }
      return {
        autoSearchEnabledByDraft: {
          ...state.autoSearchEnabledByDraft,
          [draftKey]: true,
        },
        autoSearchRevisionByDraft: {
          ...state.autoSearchRevisionByDraft,
          [draftKey]: nextRev,
        },
      };
    });
  },

  clearAutoSearch: (draftKey, expectedRevision) => {
    set((state) => {
      if (!state.autoSearchEnabledByDraft[draftKey]) {
        return state;
      }
      if (
        expectedRevision !== undefined &&
        (state.autoSearchRevisionByDraft[draftKey] ?? 0) !== expectedRevision
      ) {
        return state;
      }
      const { [draftKey]: _removed, ...rest } = state.autoSearchEnabledByDraft;
      return { autoSearchEnabledByDraft: rest };
    });
  },
}));
