/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom prompt autocomplete settings row */
import { SettingsRow } from "../../components/settings/settingsLayout";
import { Switch } from "../../components/ui/switch";
import { usePromptAutocompleteStore } from "./promptAutocompleteStore";

export function PromptAutocompleteSettingsRow() {
  const enabled = usePromptAutocompleteStore((state) => state.enabled);
  const knowledgeEnabled = usePromptAutocompleteStore((state) => state.knowledgeEnabled);
  const recallEnabled = usePromptAutocompleteStore((state) => state.recallEnabled);
  const rewriteEnabled = usePromptAutocompleteStore((state) => state.rewriteEnabled);
  const setEnabled = usePromptAutocompleteStore((state) => state.setEnabled);
  const setKnowledgeEnabled = usePromptAutocompleteStore((state) => state.setKnowledgeEnabled);
  const setRecallEnabled = usePromptAutocompleteStore((state) => state.setRecallEnabled);
  const setRewriteEnabled = usePromptAutocompleteStore((state) => state.setRewriteEnabled);

  return (
    <SettingsRow
      id="prompt-autocomplete"
      title="提示词补全"
      description="三空格或 Ctrl+Space 呼出分类补全"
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
            <span className="text-xs font-medium text-foreground/90">技能与知识补全</span>
            <Switch
              checked={knowledgeEnabled}
              onCheckedChange={(checked) => setKnowledgeEnabled(Boolean(checked))}
              aria-label="技能与知识补全"
            />
          </div>
          <div className="flex items-center justify-between gap-4">
            <span className="text-xs font-medium text-foreground/90">记忆召回补全</span>
            <Switch
              checked={recallEnabled}
              onCheckedChange={(checked) => setRecallEnabled(Boolean(checked))}
              aria-label="记忆召回补全"
            />
          </div>
          <div className="flex items-center justify-between gap-4">
            <span className="text-xs font-medium text-foreground/90">智能改写</span>
            <Switch
              checked={rewriteEnabled}
              onCheckedChange={(checked) => setRewriteEnabled(Boolean(checked))}
              aria-label="智能改写"
            />
          </div>
        </div>
      ) : null}
    </SettingsRow>
  );
}
