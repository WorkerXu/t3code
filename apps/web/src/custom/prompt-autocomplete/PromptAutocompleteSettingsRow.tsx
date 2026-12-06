/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom prompt autocomplete settings row */
import { SettingsRow } from "../../components/settings/settingsLayout";
import { Switch } from "../../components/ui/switch";
import { usePromptAutocompleteStore } from "./promptAutocompleteStore";

export function PromptAutocompleteSettingsRow() {
  const enabled = usePromptAutocompleteStore((state) => state.enabled);
  const setEnabled = usePromptAutocompleteStore((state) => state.setEnabled);

  return (
    <SettingsRow
      id="prompt-autocomplete"
      title="提示词补全"
      description="灰字续写 · Tab / 点击采纳 · Ctrl+→ 逐段"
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
