import { create } from "zustand";

export const PROMPT_AUTOCOMPLETE_ENABLED_STORAGE_KEY =
  "t3code:workbench:prompt-autocomplete-enabled-v2";
export const LEGACY_PROMPT_AUTOCOMPLETE_ENABLED_KEY =
  "t3code:workbench:prompt-autocomplete-enabled-v1";
export const LEGACY_PROMPT_AUTOCOMPLETE_AI_ENABLED_KEY =
  "t3code:workbench:prompt-autocomplete-ai-enabled-v1";

function parseStoredBoolean(raw: string | null): boolean | null {
  if (raw === null) return null;
  return raw !== "false" && raw !== "0";
}

function writeStoredBoolean(storageKey: string, enabled: boolean): void {
  try {
    window.localStorage.setItem(storageKey, enabled ? "true" : "false");
  } catch {
    // Ignore storage failures in restricted environments.
  }
}

export function readInitialPromptAutocompleteEnabled(storage?: Storage): boolean {
  try {
    const target = storage ?? window.localStorage;
    const current = parseStoredBoolean(target.getItem(PROMPT_AUTOCOMPLETE_ENABLED_STORAGE_KEY));
    if (current !== null) return current;

    // Migrate from v1 where users could keep autocomplete on while explicitly disabling AI prediction.
    const legacyMaster = parseStoredBoolean(target.getItem(LEGACY_PROMPT_AUTOCOMPLETE_ENABLED_KEY));
    const legacyAi = parseStoredBoolean(target.getItem(LEGACY_PROMPT_AUTOCOMPLETE_AI_ENABLED_KEY));
    const migrated = (legacyMaster ?? true) && (legacyAi ?? true);
    try {
      target.setItem(PROMPT_AUTOCOMPLETE_ENABLED_STORAGE_KEY, migrated ? "true" : "false");
    } catch {
      // Ignore storage write failures.
    }
    return migrated;
  } catch {
    return true;
  }
}

interface PromptAutocompleteState {
  readonly enabled: boolean;
  setEnabled: (enabled: boolean) => void;
}

export const usePromptAutocompleteStore = create<PromptAutocompleteState>((set) => ({
  enabled: readInitialPromptAutocompleteEnabled(),

  setEnabled: (enabled) => {
    writeStoredBoolean(PROMPT_AUTOCOMPLETE_ENABLED_STORAGE_KEY, enabled);
    set({ enabled });
  },
}));
