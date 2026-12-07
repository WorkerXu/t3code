/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom prompt autocomplete settings row */
import { SettingsRow } from "../../components/settings/settingsLayout";
import { Switch } from "../../components/ui/switch";
import { usePromptAutocompleteStore } from "./promptAutocompleteStore";

function isApplePlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  return /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
}

function formatStatusSuffix(
  status: string,
  model: string | null,
  latencyMs: number | null,
  manualError: string | null,
): string | null {
  if (manualError) return manualError;
  if (status === "missing_key") return "未配置模型密钥";
  if (status === "rate_limited") return "触发频率受限";
  if (status === "timeout") return "最近一次超时";
  if (status === "provider_failed") return "服务暂时不可用";
  if (model) {
    return latencyMs !== null ? `${model} · ${String(latencyMs)}ms` : model;
  }
  return null;
}

export function PromptAutocompleteSettingsRow() {
  const enabled = usePromptAutocompleteStore((state) => state.enabled);
  const runtimeStatus = usePromptAutocompleteStore((state) => state.runtimeStatus);
  const setEnabled = usePromptAutocompleteStore((state) => state.setEnabled);
  const apple = isApplePlatform();
  const chunkShortcut = apple ? "⌥→" : "Ctrl+→";
  const manualShortcut = apple ? "⌥\\" : "Alt+\\";
  const baseDescription = `Tab 采纳 · ${chunkShortcut} 逐段 · ${manualShortcut} 手动`;
  const statusSuffix = enabled
    ? formatStatusSuffix(
        runtimeStatus.status,
        runtimeStatus.model,
        runtimeStatus.latencyMs,
        runtimeStatus.manualError,
      )
    : null;
  const description = statusSuffix ? `${baseDescription} · ${statusSuffix}` : baseDescription;

  return (
    <SettingsRow
      id="prompt-autocomplete"
      title="提示词补全"
      description={description}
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
