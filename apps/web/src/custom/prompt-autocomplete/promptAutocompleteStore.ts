import { create } from "zustand";

export const PROMPT_AUTOCOMPLETE_ENABLED_STORAGE_KEY =
  "t3code:workbench:prompt-autocomplete-enabled-v1";

function readStoredBoolean(storageKey: string): boolean {
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (raw === null) return true;
    return raw !== "false" && raw !== "0";
  } catch {
    return true;
  }
}

function writeStoredBoolean(storageKey: string, enabled: boolean): void {
  try {
    window.localStorage.setItem(storageKey, enabled ? "true" : "false");
  } catch {
    // Ignore storage failures in restricted environments.
  }
}

interface PromptAutocompleteState {
  readonly enabled: boolean;
  setEnabled: (enabled: boolean) => void;
}

export const usePromptAutocompleteStore = create<PromptAutocompleteState>((set) => ({
  enabled: readStoredBoolean(PROMPT_AUTOCOMPLETE_ENABLED_STORAGE_KEY),

  setEnabled: (enabled) => {
    writeStoredBoolean(PROMPT_AUTOCOMPLETE_ENABLED_STORAGE_KEY, enabled);
    set({ enabled });
  },
}));
