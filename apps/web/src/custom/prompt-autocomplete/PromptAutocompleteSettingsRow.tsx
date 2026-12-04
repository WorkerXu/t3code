/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom prompt autocomplete settings row */
import { SettingsRow } from "../../components/settings/settingsLayout";
import { Switch } from "../../components/ui/switch";
import { usePromptAutocompleteStore } from "./promptAutocompleteStore";

export function PromptAutocompleteSettingsRow() {
  const enabled = usePromptAutocompleteStore((state) => state.enabled);
  const pagesEnabled = usePromptAutocompleteStore((state) => state.pagesEnabled);
  const setEnabled = usePromptAutocompleteStore((state) => state.setEnabled);
  const setPagesEnabled = usePromptAutocompleteStore((state) => state.setPagesEnabled);

  return (
    <SettingsRow
      id="prompt-autocomplete"
      title="提示词补全"
      description="双空格 / Ctrl+Space"
      devicePreference
      control={
        <Switch
          checked={enabled}
          onCheckedChange={(checked) => setEnabled(Boolean(checked))}
          aria-label="提示词补全"
        />
      }
    >
      {enabled ? (
        <div className="mt-2.5 ml-3 flex flex-col gap-2.5 border-l border-border/60 pl-3.5 pb-1.5">
          <div className="flex items-center justify-between gap-4">
            <span className="text-xs font-medium text-foreground/90">知识页</span>
            <Switch
              checked={pagesEnabled}
              onCheckedChange={(checked) => setPagesEnabled(Boolean(checked))}
              aria-label="知识页"
            />
          </div>
        </div>
      ) : null}
    </SettingsRow>
  );
}
