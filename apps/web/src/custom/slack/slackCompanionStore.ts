import { create } from "zustand";

import type { SlackPersonaKey, SlackSummaryResponse } from "../workbench/api";

export type SlackCompanionMode = "float" | "dock";
export type SlackCompanionTab = SlackPersonaKey | "channel";

export interface SlackActiveComposerTarget {
  readonly environmentId: string;
  readonly draftKey: string;
}

export interface SlackCompanionFloatPos {
  readonly x: number;
  readonly y: number;
}

export const SLACK_COMPANION_MIN_WIDTH = 360;
export const SLACK_COMPANION_MAX_WIDTH = 640;
export const SLACK_COMPANION_MIN_HEIGHT = 400;
export const SLACK_COMPANION_TOPBAR_CLEARANCE = 56;
const SLACK_COMPANION_DEFAULT_WIDTH = 420;
const SLACK_COMPANION_VIEWPORT_MARGIN = 8;

const PREFS_STORAGE_KEY = "t3code:slack-companion-prefs-v1";

interface PersistedSlackCompanionPrefs {
  readonly mode: SlackCompanionMode;
  readonly width: number;
  readonly floatPos: SlackCompanionFloatPos | null;
  readonly floatHeight: number | null;
}

function clampSlackCompanionWidth(width: number): number {
  if (!Number.isFinite(width)) return SLACK_COMPANION_DEFAULT_WIDTH;
  return Math.max(
    SLACK_COMPANION_MIN_WIDTH,
    Math.min(SLACK_COMPANION_MAX_WIDTH, Math.round(width)),
  );
}

export function clampSlackFloatHeight(height: number, topY?: number): number {
  if (!Number.isFinite(height)) return SLACK_COMPANION_MIN_HEIGHT;
  const viewportHeight = typeof window !== "undefined" ? window.innerHeight : 900;
  const effectiveTop =
    typeof topY === "number" && Number.isFinite(topY) ? topY : SLACK_COMPANION_TOPBAR_CLEARANCE;
  const maxHeight = Math.max(
    SLACK_COMPANION_MIN_HEIGHT,
    Math.round(viewportHeight - effectiveTop - SLACK_COMPANION_VIEWPORT_MARGIN),
  );
  return Math.max(SLACK_COMPANION_MIN_HEIGHT, Math.min(maxHeight, Math.round(height)));
}

export function clampSlackFloatPos(
  pos: SlackCompanionFloatPos,
  width: number,
): SlackCompanionFloatPos {
  const viewportWidth = typeof window !== "undefined" ? window.innerWidth : 1280;
  const viewportHeight = typeof window !== "undefined" ? window.innerHeight : 800;
  const maxX = Math.max(
    SLACK_COMPANION_VIEWPORT_MARGIN,
    Math.round(viewportWidth - width - SLACK_COMPANION_VIEWPORT_MARGIN),
  );
  const maxY = Math.max(SLACK_COMPANION_TOPBAR_CLEARANCE, Math.round(viewportHeight - 140));
  const x = Number.isFinite(pos.x)
    ? Math.max(SLACK_COMPANION_VIEWPORT_MARGIN, Math.min(maxX, Math.round(pos.x)))
    : maxX;
  const y = Number.isFinite(pos.y)
    ? Math.max(SLACK_COMPANION_TOPBAR_CLEARANCE, Math.min(maxY, Math.round(pos.y)))
    : SLACK_COMPANION_TOPBAR_CLEARANCE;
  return { x, y };
}

function parsePersistedFloatPos(raw: unknown, width: number): SlackCompanionFloatPos | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as { x?: unknown; y?: unknown };
  if (typeof rec.x !== "number" || typeof rec.y !== "number") return null;
  if (!Number.isFinite(rec.x) || !Number.isFinite(rec.y)) return null;
  return clampSlackFloatPos({ x: rec.x, y: rec.y }, width);
}

function readPersistedPrefs(): PersistedSlackCompanionPrefs {
  if (typeof window === "undefined") {
    return {
      mode: "float",
      width: SLACK_COMPANION_DEFAULT_WIDTH,
      floatPos: null,
      floatHeight: null,
    };
  }
  try {
    const raw = window.localStorage.getItem(PREFS_STORAGE_KEY);
    if (!raw) {
      return {
        mode: "float",
        width: SLACK_COMPANION_DEFAULT_WIDTH,
        floatPos: null,
        floatHeight: null,
      };
    }
    const parsed = JSON.parse(raw) as {
      mode?: unknown;
      width?: unknown;
      floatPos?: unknown;
      floatHeight?: unknown;
    } | null;
    const mode: SlackCompanionMode = parsed?.mode === "dock" ? "dock" : "float";
    const width =
      typeof parsed?.width === "number"
        ? clampSlackCompanionWidth(parsed.width)
        : SLACK_COMPANION_DEFAULT_WIDTH;
    const floatPos = parsePersistedFloatPos(parsed?.floatPos, width);
    const floatHeight =
      typeof parsed?.floatHeight === "number" && Number.isFinite(parsed.floatHeight)
        ? clampSlackFloatHeight(parsed.floatHeight, floatPos?.y)
        : null;
    return { mode, width, floatPos, floatHeight };
  } catch {
    return {
      mode: "float",
      width: SLACK_COMPANION_DEFAULT_WIDTH,
      floatPos: null,
      floatHeight: null,
    };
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
  readonly floatPos: SlackCompanionFloatPos | null;
  readonly floatHeight: number | null;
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
  setFloatPos: (pos: SlackCompanionFloatPos | null) => void;
  setFloatHeight: (height: number | null) => void;
  setFloatBounds: (bounds: {
    readonly width?: number;
    readonly floatPos?: SlackCompanionFloatPos | null;
    readonly floatHeight?: number | null;
  }) => void;
  resetFloatBounds: () => void;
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
  floatPos: initialPrefs.floatPos,
  floatHeight: initialPrefs.floatHeight,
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
    const { width, floatPos, floatHeight } = get();
    writePersistedPrefs({ mode, width, floatPos, floatHeight });
    set({ mode });
  },
  toggleMode: () => {
    const nextMode: SlackCompanionMode = get().mode === "float" ? "dock" : "float";
    const { width, floatPos, floatHeight } = get();
    writePersistedPrefs({ mode: nextMode, width, floatPos, floatHeight });
    set({ mode: nextMode });
  },
  setWidth: (rawWidth) => {
    const width = clampSlackCompanionWidth(rawWidth);
    const current = get();
    const floatPos = current.floatPos ? clampSlackFloatPos(current.floatPos, width) : null;
    writePersistedPrefs({
      mode: current.mode,
      width,
      floatPos,
      floatHeight: current.floatHeight,
    });
    set({ width, floatPos });
  },
  setFloatPos: (rawPos) => {
    const current = get();
    const floatPos = rawPos ? clampSlackFloatPos(rawPos, current.width) : null;
    const floatHeight =
      current.floatHeight !== null ? clampSlackFloatHeight(current.floatHeight, floatPos?.y) : null;
    writePersistedPrefs({
      mode: current.mode,
      width: current.width,
      floatPos,
      floatHeight,
    });
    set({ floatPos, floatHeight });
  },
  setFloatHeight: (rawHeight) => {
    const current = get();
    const floatHeight =
      rawHeight !== null ? clampSlackFloatHeight(rawHeight, current.floatPos?.y) : null;
    writePersistedPrefs({
      mode: current.mode,
      width: current.width,
      floatPos: current.floatPos,
      floatHeight,
    });
    set({ floatHeight });
  },
  setFloatBounds: (bounds) => {
    const current = get();
    const width =
      bounds.width !== undefined ? clampSlackCompanionWidth(bounds.width) : current.width;
    const rawPos = bounds.floatPos !== undefined ? bounds.floatPos : current.floatPos;
    const floatPos = rawPos ? clampSlackFloatPos(rawPos, width) : null;
    const rawHeight = bounds.floatHeight !== undefined ? bounds.floatHeight : current.floatHeight;
    const floatHeight = rawHeight !== null ? clampSlackFloatHeight(rawHeight, floatPos?.y) : null;
    writePersistedPrefs({
      mode: current.mode,
      width,
      floatPos,
      floatHeight,
    });
    set({ width, floatPos, floatHeight });
  },
  resetFloatBounds: () => {
    const current = get();
    writePersistedPrefs({
      mode: current.mode,
      width: current.width,
      floatPos: null,
      floatHeight: null,
    });
    set({ floatPos: null, floatHeight: null });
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
    floatPos: null,
    floatHeight: null,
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
