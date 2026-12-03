/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom skill-distill dialog */
import type {
  OrchestrationV2Run,
  ProviderInstanceId,
  RuntimeMode,
  ScopedThreadRef,
} from "@t3tools/contracts";
import {
  ChevronDownIcon,
  ChevronUpIcon,
  GraduationCapIcon,
  RotateCcwIcon,
  XIcon,
} from "lucide-react";
import { useState } from "react";
import { createPortal } from "react-dom";

import { Button } from "../../components/ui/button";
import { Spinner } from "../../components/ui/spinner";
import type { AppModelOption } from "../../modelSelection";
import type { ProviderInstanceEntry } from "../../providerInstances";
import {
  SKILL_DISTILL_TARGET_OPTIONS,
  type SkillDistillTargetMode,
  buildAntigravityModelSelection,
  buildSkillDistillPayload,
  listAntigravityDistillModels,
  pickInitialAntigravityModel,
  readSavedSkillDistillFocus,
  readSavedSkillDistillPreference,
  resolveLatestStableRun,
  writeSavedSkillDistillFocus,
  writeSavedSkillDistillPreference,
} from "./skillDistillPrompt";
import { useSkillDistillSideChat } from "./useSkillDistillSideChat";

export interface SkillDistillDialogProps {
  readonly sourceThreadRef: ScopedThreadRef;
  readonly sourceThreadTitle: string;
  readonly sourceThreadRuns: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "ordinal" | "status">>;
  readonly runtimeMode: RuntimeMode;
  readonly providerInstanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  readonly modelOptionsByInstance: ReadonlyMap<ProviderInstanceId, ReadonlyArray<AppModelOption>>;
  readonly onClose: () => void;
}

export function SkillDistillDialog({
  sourceThreadRef,
  sourceThreadTitle,
  sourceThreadRuns,
  runtimeMode,
  providerInstanceEntries,
  modelOptionsByInstance,
  onClose,
}: SkillDistillDialogProps) {
  const { options: modelOptions, unavailableReason } = listAntigravityDistillModels({
    providerInstanceEntries,
    modelOptionsByInstance,
  });
  const initialPick = pickInitialAntigravityModel(modelOptions, readSavedSkillDistillPreference());

  const [focus, setFocus] = useState(() => readSavedSkillDistillFocus(sourceThreadRef));
  const [targetMode, setTargetMode] = useState<SkillDistillTargetMode>("auto");
  const [selectedModelKey, setSelectedModelKey] = useState<string>(initialPick.option?.key ?? "");
  const [reasoningValue, setReasoningValue] = useState<string>(initialPick.reasoningValue ?? "");
  const [previewOpen, setPreviewOpen] = useState(false);
  const [customPrompt, setCustomPrompt] = useState<string | null>(null);

  const { dispatching, error, clearError, launch } = useSkillDistillSideChat();

  const selectedModel =
    modelOptions.find((candidate) => candidate.key === selectedModelKey) ??
    initialPick.option ??
    null;

  const effectiveReasoningValue = (() => {
    if (!selectedModel?.reasoning) return null;
    const valid = selectedModel.reasoning.choices.some((choice) => choice.id === reasoningValue);
    return valid ? reasoningValue : selectedModel.reasoning.defaultValue;
  })();

  const cutoffRun = resolveLatestStableRun(sourceThreadRuns);
  const payload = buildSkillDistillPayload({
    sourceThreadRef,
    sourceThreadTitle,
    focus,
    targetMode,
    cutoffRun,
  });
  const effectivePrompt = customPrompt ?? payload.defaultPrompt;
  const multipleInstances = new Set(modelOptions.map((item) => item.instanceId)).size > 1;
  const canSubmit = !dispatching && selectedModel !== null && effectivePrompt.trim().length > 0;

  const handleModelChange = (nextKey: string) => {
    setSelectedModelKey(nextKey);
    const nextModel = modelOptions.find((candidate) => candidate.key === nextKey);
    setReasoningValue(nextModel?.reasoning?.defaultValue ?? "");
    clearError();
  };

  const handleFocusChange = (nextFocus: string) => {
    setFocus(nextFocus);
    writeSavedSkillDistillFocus(sourceThreadRef, nextFocus);
  };

  const handleSubmit = () => {
    if (!canSubmit || selectedModel === null) return;
    writeSavedSkillDistillFocus(sourceThreadRef, focus);
    writeSavedSkillDistillPreference({
      instanceId: selectedModel.instanceId,
      modelSlug: selectedModel.modelSlug,
      reasoningValue: effectiveReasoningValue,
    });
    const modelSelection = buildAntigravityModelSelection(selectedModel, effectiveReasoningValue);
    void launch({
      sourceThreadRef,
      runtimeMode,
      modelSelection,
      title: payload.title,
      titleSeed: payload.titleSeed,
      text: effectivePrompt.trim(),
      context: payload.context,
    }).then((opened) => {
      if (opened) onClose();
    });
  };

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !dispatching) onClose();
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !dispatching) {
          event.preventDefault();
          onClose();
          return;
        }
        if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
          event.preventDefault();
          handleSubmit();
        }
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="沉淀技能"
        className="flex max-h-[88vh] w-full max-w-2xl animate-step-in flex-col overflow-hidden rounded-xl border border-border bg-card text-card-foreground shadow-xl"
      >
        <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-3">
          <div className="flex min-w-0 items-center gap-2">
            <GraduationCapIcon className="size-4 shrink-0 text-primary" />
            <h2 className="shrink-0 text-base font-semibold">沉淀技能</h2>
            <span className="truncate rounded bg-secondary px-2 py-0.5 text-xs text-muted-foreground">
              {sourceThreadTitle.trim() || "当前对话"}
              {cutoffRun ? ` · 截至第 ${cutoffRun.ordinal} 轮` : ""}
            </span>
          </div>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={dispatching}
            onClick={onClose}
            aria-label="关闭"
          >
            <XIcon className="size-4" />
          </Button>
        </div>

        <div className="flex-1 space-y-4 overflow-y-auto px-4 py-4 text-sm">
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <label htmlFor="skill-distill-focus" className="block font-medium text-foreground">
                提取重点
              </label>
              {focus.length > 0 ? (
                <button
                  type="button"
                  onClick={() => handleFocusChange("")}
                  className="text-xs text-muted-foreground transition-colors hover:text-foreground"
                >
                  清空
                </button>
              ) : null}
            </div>
            <textarea
              id="skill-distill-focus"
              autoFocus
              rows={3}
              value={focus}
              onChange={(event) => handleFocusChange(event.target.value)}
              placeholder="留空自动提炼，或输入关注方向"
              className="w-full resize-y rounded-lg border border-input bg-background px-3 py-2 text-sm leading-relaxed text-foreground outline-none focus:border-ring focus:ring-2 focus:ring-inset focus:ring-ring/30"
            />
          </div>

          {unavailableReason !== null ? (
            <div className="rounded-lg border border-destructive/35 bg-destructive/10 px-3 py-2.5 text-xs leading-relaxed text-destructive">
              {unavailableReason}
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <label htmlFor="skill-distill-model" className="block font-medium text-foreground">
                  模型
                </label>
                <select
                  id="skill-distill-model"
                  value={selectedModel?.key ?? ""}
                  onChange={(event) => handleModelChange(event.target.value)}
                  className="h-9 w-full rounded-md border border-input bg-background px-2.5 text-sm text-foreground outline-none focus:border-ring focus:ring-2 focus:ring-inset focus:ring-ring/30"
                >
                  {modelOptions.map((option) => (
                    <option key={option.key} value={option.key}>
                      {multipleInstances
                        ? `${option.instanceName} · ${option.modelName}`
                        : option.modelName}
                    </option>
                  ))}
                </select>
              </div>

              {selectedModel?.reasoning ? (
                <div className="space-y-1.5">
                  <label
                    htmlFor="skill-distill-reasoning"
                    className="block font-medium text-foreground"
                  >
                    思考深度
                  </label>
                  <select
                    id="skill-distill-reasoning"
                    value={effectiveReasoningValue ?? ""}
                    onChange={(event) => setReasoningValue(event.target.value)}
                    className="h-9 w-full rounded-md border border-input bg-background px-2.5 text-sm text-foreground outline-none focus:border-ring focus:ring-2 focus:ring-inset focus:ring-ring/30"
                  >
                    {selectedModel.reasoning.choices.map((choice) => (
                      <option key={choice.id} value={choice.id}>
                        {choice.label}
                      </option>
                    ))}
                  </select>
                </div>
              ) : null}
            </div>
          )}

          <div className="space-y-1.5">
            <span className="block font-medium text-foreground">落点偏好</span>
            <div className="inline-flex flex-wrap items-center gap-1 rounded-lg border border-border bg-secondary/40 p-1 text-xs">
              {SKILL_DISTILL_TARGET_OPTIONS.map((option) => (
                <button
                  key={option.value}
                  type="button"
                  aria-pressed={targetMode === option.value}
                  onClick={() => setTargetMode(option.value)}
                  className={
                    targetMode === option.value
                      ? "rounded-md bg-background px-3 py-1 font-medium text-foreground shadow-2xs transition-colors"
                      : "rounded-md px-3 py-1 text-muted-foreground transition-colors hover:text-foreground"
                  }
                >
                  {option.label}
                </button>
              ))}
            </div>
          </div>

          <div className="rounded-lg border border-border/80 bg-secondary/30">
            <div className="flex items-center justify-between gap-2 px-3 py-2">
              <button
                type="button"
                onClick={() => setPreviewOpen((prev) => !prev)}
                className="inline-flex items-center gap-1.5 text-xs font-medium text-foreground hover:text-primary"
              >
                {previewOpen ? (
                  <ChevronUpIcon className="size-3.5" />
                ) : (
                  <ChevronDownIcon className="size-3.5" />
                )}
                <span>提示词</span>
                {customPrompt !== null ? (
                  <span className="rounded bg-primary/15 px-1.5 py-0.5 text-2xs text-primary">
                    已修改
                  </span>
                ) : null}
              </button>
              {customPrompt !== null ? (
                <button
                  type="button"
                  onClick={() => setCustomPrompt(null)}
                  className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
                >
                  <RotateCcwIcon className="size-3" />
                  恢复默认
                </button>
              ) : null}
            </div>
            {previewOpen ? (
              <div className="border-t border-border/70 p-3">
                <textarea
                  aria-label="沉淀提示词"
                  rows={9}
                  value={effectivePrompt}
                  onChange={(event) => setCustomPrompt(event.target.value)}
                  className="w-full resize-y rounded-lg border border-input bg-background px-3 py-2 font-mono text-xs leading-relaxed text-foreground outline-none focus:border-ring focus:ring-2 focus:ring-inset focus:ring-ring/30"
                />
              </div>
            ) : null}
          </div>

          {error ? (
            <div className="rounded-lg border border-destructive/35 bg-destructive/10 px-3 py-2 text-xs text-destructive">
              {error}
            </div>
          ) : null}
        </div>

        <div className="flex items-center justify-between gap-2 border-t border-border px-4 py-3 text-xs">
          <span className="text-muted-foreground">⌘Enter</span>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={dispatching}
              onClick={onClose}
            >
              取消
            </Button>
            <Button type="button" size="xs" disabled={!canSubmit} onClick={handleSubmit}>
              {dispatching ? <Spinner className="size-3.5" /> : null}
              <span>{dispatching ? "正在派发…" : "开始沉淀"}</span>
            </Button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
