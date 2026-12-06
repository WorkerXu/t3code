/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom prompt autocomplete settings row */
import { SettingsRow } from "../../components/settings/settingsLayout";
import { Switch } from "../../components/ui/switch";
import { usePromptAutocompleteStore } from "./promptAutocompleteStore";

function isApplePlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  return /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
}

export function PromptAutocompleteSettingsRow() {
  const enabled = usePromptAutocompleteStore((state) => state.enabled);
  const setEnabled = usePromptAutocompleteStore((state) => state.setEnabled);
  const chunkShortcut = isApplePlatform() ? "⌥→" : "Ctrl+→";

  return (
    <SettingsRow
      id="prompt-autocomplete"
      title="提示词补全"
      description={`灰字续写与纠偏 · Tab / 点按采纳 · ${chunkShortcut} 逐段`}
      devicePreference
      control={
        <Switch
          checked={enabled}
          onCheckedChange={(checked) => setEnabled(Boolean(checked))}
          aria-label="提示词补全"
        />
      }
    />
  );
}
