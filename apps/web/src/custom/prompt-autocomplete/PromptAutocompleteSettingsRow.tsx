/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom prompt autocomplete settings row */
import { SettingsRow } from "../../components/settings/settingsLayout";
import { Switch } from "../../components/ui/switch";
import { usePromptAutocompleteStore } from "./promptAutocompleteStore";

export function PromptAutocompleteSettingsRow() {
  const enabled = usePromptAutocompleteStore((state) => state.enabled);
  const aiEnabled = usePromptAutocompleteStore((state) => state.aiEnabled);
  const setEnabled = usePromptAutocompleteStore((state) => state.setEnabled);
  const setAiEnabled = usePromptAutocompleteStore((state) => state.setAiEnabled);

  return (
    <>
      <SettingsRow
        id="prompt-autocomplete"
        title="提示词补全"
        description="输入自动触发 · Ctrl+Space"
        devicePreference
        control={
          <Switch
            checked={enabled}
            onCheckedChange={(checked) => setEnabled(Boolean(checked))}
            aria-label="提示词补全"
          />
        }
      />
      {enabled ? (
        <SettingsRow
          id="prompt-autocomplete-ai"
          title="上下文智能预测"
          description="灰字续写 · Tab 采纳 · Ctrl+→ 逐段"
          devicePreference
          control={
            <Switch
              checked={aiEnabled}
              onCheckedChange={(checked) => setAiEnabled(Boolean(checked))}
              aria-label="上下文智能预测"
            />
          }
        />
      ) : null}
    </>
  );
}
