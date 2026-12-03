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
      title="提示词自动补全"
      description="输入时按历史提示词行内补全"
      devicePreference
      control={
        <Switch
          checked={enabled}
          onCheckedChange={(checked) => setEnabled(Boolean(checked))}
          aria-label="提示词自动补全"
        />
      }
    />
  );
}
