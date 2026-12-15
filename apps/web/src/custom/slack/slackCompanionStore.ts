import { create } from "zustand";

import type { SlackPersonaKey, SlackSummaryResponse } from "../workbench/api";

export type SlackCompanionMode = "float" | "dock";
export type SlackCompanionTab = SlackPersonaKey | "channel";

export interface SlackActiveComposerTarget {
  readonly environmentId: string;
  readonly draftKey: string;
}

export const SLACK_COMPANION_MIN_WIDTH = 360;
export const SLACK_COMPANION_MAX_WIDTH = 640;
const SLACK_COMPANION_DEFAULT_WIDTH = 420;

const PREFS_STORAGE_KEY = "t3code:slack-companion-prefs-v1";

interface PersistedSlackCompanionPrefs {
  readonly mode: SlackCompanionMode;
  readonly width: number;
}

function clampSlackCompanionWidth(width: number): number {
  if (!Number.isFinite(width)) return SLACK_COMPANION_DEFAULT_WIDTH;
  return Math.max(
    SLACK_COMPANION_MIN_WIDTH,
    Math.min(SLACK_COMPANION_MAX_WIDTH, Math.round(width)),
  );
}

function readPersistedPrefs(): PersistedSlackCompanionPrefs {
  if (typeof window === "undefined") {
    return { mode: "float", width: SLACK_COMPANION_DEFAULT_WIDTH };
  }
  try {
    const raw = window.localStorage.getItem(PREFS_STORAGE_KEY);
    if (!raw) {
      return { mode: "float", width: SLACK_COMPANION_DEFAULT_WIDTH };
    }
    const parsed = JSON.parse(raw) as { mode?: unknown; width?: unknown } | null;
    const mode: SlackCompanionMode = parsed?.mode === "dock" ? "dock" : "float";
    const width =
      typeof parsed?.width === "number"
        ? clampSlackCompanionWidth(parsed.width)
        : SLACK_COMPANION_DEFAULT_WIDTH;
    return { mode, width };
  } catch {
    return { mode: "float", width: SLACK_COMPANION_DEFAULT_WIDTH };
  }
}

function writePersistedPrefs(prefs: PersistedSlackCompanionPrefs): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota or privacy-mode failures.
  }
}

export function formatSlackCompanionShortcut(): string {
  const isMac =
    typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/i.test(navigator.platform ?? "");
  return isMac ? "⌥⇧S" : "Alt+Shift+S";
}

interface SlackCompanionState {
  readonly mode: SlackCompanionMode;
  readonly width: number;
  readonly open: boolean;
  readonly activeTab: SlackCompanionTab;
  readonly selectedChannelId: string | null;
  readonly activeThreadTs: string | null;
  readonly settingsOpen: boolean;
  readonly draftsByKey: Readonly<Record<string, string>>;
  readonly summary: SlackSummaryResponse | null;
  readonly activeComposerTarget: SlackActiveComposerTarget | null;

  setOpen: (open: boolean) => void;
  toggleOpen: () => void;
  openSettings: () => void;
  setMode: (mode: SlackCompanionMode) => void;
  toggleMode: () => void;
  setWidth: (width: number) => void;
  setActiveTab: (tab: SlackCompanionTab) => void;
  setSelectedChannelId: (channelId: string | null) => void;
  setActiveThreadTs: (threadTs: string | null) => void;
  setSettingsOpen: (open: boolean) => void;
  setDraft: (draftKey: string, text: string) => void;
  clearDraft: (draftKey: string) => void;
  setSummary: (summary: SlackSummaryResponse | null) => void;
  markChannelReadLocally: (channelId: string) => void;
  setActiveComposerTarget: (target: SlackActiveComposerTarget | null) => void;
  clearActiveComposerTargetIfMatches: (draftKey: string) => void;
}

const initialPrefs = readPersistedPrefs();

export const useSlackCompanionStore = create<SlackCompanionState>((set, get) => ({
  mode: initialPrefs.mode,
  width: initialPrefs.width,
  open: false,
  activeTab: "muse",
  selectedChannelId: null,
  activeThreadTs: null,
  settingsOpen: false,
  draftsByKey: {},
  summary: null,
  activeComposerTarget: null,

  setOpen: (open) => set({ open }),
  toggleOpen: () => set((state) => ({ open: !state.open })),
  openSettings: () => set({ open: true, settingsOpen: true }),
  setMode: (mode) => {
    const width = get().width;
    writePersistedPrefs({ mode, width });
    set({ mode });
  },
  toggleMode: () => {
    const nextMode: SlackCompanionMode = get().mode === "float" ? "dock" : "float";
    const width = get().width;
    writePersistedPrefs({ mode: nextMode, width });
    set({ mode: nextMode });
  },
  setWidth: (rawWidth) => {
    const width = clampSlackCompanionWidth(rawWidth);
    writePersistedPrefs({ mode: get().mode, width });
    set({ width });
  },
  setActiveTab: (activeTab) => set({ activeTab, activeThreadTs: null }),
  setSelectedChannelId: (selectedChannelId) => set({ selectedChannelId, activeThreadTs: null }),
  setActiveThreadTs: (activeThreadTs) => set({ activeThreadTs }),
  setSettingsOpen: (settingsOpen) => set({ settingsOpen }),
  setDraft: (draftKey, text) =>
    set((state) => {
      if (text.length === 0) {
        if (!(draftKey in state.draftsByKey)) return state;
        const rest = { ...state.draftsByKey };
        delete rest[draftKey];
        return { draftsByKey: rest };
      }
      return {
        draftsByKey: {
          ...state.draftsByKey,
          [draftKey]: text,
        },
      };
    }),
  clearDraft: (draftKey) =>
    set((state) => {
      if (!(draftKey in state.draftsByKey)) return state;
      const rest = { ...state.draftsByKey };
      delete rest[draftKey];
      return { draftsByKey: rest };
    }),
  setSummary: (summary) => set({ summary }),
  markChannelReadLocally: (channelId) =>
    set((state) => {
      const current = state.summary;
      if (!current || !channelId) return state;
      const nextMuse =
        current.muse.channelId === channelId
          ? { ...current.muse, hasUnread: false, unreadCount: 0 }
          : current.muse;
      const nextDot =
        current.dot.channelId === channelId
          ? { ...current.dot, hasUnread: false, unreadCount: 0 }
          : current.dot;
      if (nextMuse === current.muse && nextDot === current.dot) return state;
      const unreadCount = nextMuse.unreadCount + nextDot.unreadCount;
      return {
        summary: {
          ...current,
          muse: nextMuse,
          dot: nextDot,
          unreadCount,
          hasUnread: nextMuse.hasUnread || nextDot.hasUnread || unreadCount > 0,
        },
      };
    }),
  setActiveComposerTarget: (activeComposerTarget) => set({ activeComposerTarget }),
  clearActiveComposerTargetIfMatches: (draftKey) =>
    set((state) =>
      state.activeComposerTarget?.draftKey === draftKey ? { activeComposerTarget: null } : state,
    ),
}));

export function resetSlackCompanionStoreForTests(): void {
  if (typeof window !== "undefined") {
    try {
      window.localStorage.removeItem(PREFS_STORAGE_KEY);
    } catch {
      // Ignore storage failures in test cleanup.
    }
  }
  useSlackCompanionStore.setState({
    mode: "float",
    width: SLACK_COMPANION_DEFAULT_WIDTH,
    open: false,
    activeTab: "muse",
    selectedChannelId: null,
    activeThreadTs: null,
    settingsOpen: false,
    draftsByKey: {},
    summary: null,
    activeComposerTarget: null,
  });
}
