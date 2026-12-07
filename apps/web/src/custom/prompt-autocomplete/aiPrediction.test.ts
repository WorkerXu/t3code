import { describe, expect, it } from "vite-plus/test";

import {
  formatInlineAutocompleteDisplay,
  lookupClientPredictionCache,
  shouldAutoTriggerAiPrediction,
  shouldContinueAfterAccept,
  sliceBoundedPredictWirePayload,
  storeClientPredictionCache,
  takeNextCompletionChunk,
  type ClientPredictionCacheEntry,
} from "./aiPrediction";
import {
  LEGACY_PROMPT_AUTOCOMPLETE_AI_ENABLED_KEY,
  LEGACY_PROMPT_AUTOCOMPLETE_ENABLED_KEY,
  PROMPT_AUTOCOMPLETE_ENABLED_STORAGE_KEY,
  readInitialPromptAutocompleteEnabled,
} from "./promptAutocompleteStore";

function makeMemoryStorage(initial: Record<string, string>): Storage {
  const map = new Map(Object.entries(initial));
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (key: string) => map.get(key) ?? null,
    key: (index: number) => [...map.keys()][index] ?? null,
    removeItem: (key: string) => {
      map.delete(key);
    },
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
  };
}

describe("promptAutocompleteStore v1->v2 migration", () => {
  it("preserves explicit opt-out from either legacy toggle across all 4 combinations", () => {
    const cases: Array<{
      readonly master?: string;
      readonly ai?: string;
      readonly expected: boolean;
    }> = [
      { master: "true", ai: "true", expected: true },
      { master: "true", ai: "false", expected: false },
      { master: "false", ai: "true", expected: false },
      { master: "false", ai: "false", expected: false },
    ];
    for (const tc of cases) {
      const storage = makeMemoryStorage({
        ...(tc.master !== undefined ? { [LEGACY_PROMPT_AUTOCOMPLETE_ENABLED_KEY]: tc.master } : {}),
        ...(tc.ai !== undefined ? { [LEGACY_PROMPT_AUTOCOMPLETE_AI_ENABLED_KEY]: tc.ai } : {}),
      });
      expect(readInitialPromptAutocompleteEnabled(storage)).toBe(tc.expected);
      expect(storage.getItem(PROMPT_AUTOCOMPLETE_ENABLED_STORAGE_KEY)).toBe(
        tc.expected ? "true" : "false",
      );
    }
  });
});

describe("aiPrediction helpers", () => {
  it("gates auto-trigger by cursor end, slash commands, model chips, pure punctuation, and minimum prose length", () => {
    // 2+ substantive CJK chars auto-trigger cleanly while standalone 2-char acknowledgements stay quiet
    expect(shouldAutoTriggerAiPrediction("派发", 2)).toBe(true);
    expect(shouldAutoTriggerAiPrediction("继续", 2)).toBe(true);
    expect(shouldAutoTriggerAiPrediction("排两个", 3)).toBe(true);
    expect(shouldAutoTriggerAiPrediction("项目设置里的文件夹多了", 11)).toBe(true);
    expect(shouldAutoTriggerAiPrediction("项目设置里的文件夹多了", 5)).toBe(false);
    expect(shouldAutoTriggerAiPrediction("好的", 2)).toBe(false);
    expect(shouldAutoTriggerAiPrediction("收到", 2)).toBe(false);
    expect(shouldAutoTriggerAiPrediction("check ", 6)).toBe(false);
    expect(shouldAutoTriggerAiPrediction("check a", 7)).toBe(true);
    expect(shouldAutoTriggerAiPrediction("hi", 2)).toBe(false);
    expect(shouldAutoTriggerAiPrediction("........", 8)).toBe(false);
    expect(shouldAutoTriggerAiPrediction("/compact now", 12)).toBe(false);
    expect(shouldAutoTriggerAiPrediction("项目设置\n", 5)).toBe(false);

    // Model chips alone must NOT trigger prediction until substantive prose is typed
    const chipsOnly = "model:codex/eshetang/gpt-6.2-astra model:antigravity/claude-opus-5-5 ";
    expect(shouldAutoTriggerAiPrediction(chipsOnly, chipsOnly.length)).toBe(false);
    const chipsSingleChar = `${chipsOnly}帮`;
    expect(shouldAutoTriggerAiPrediction(chipsSingleChar, chipsSingleChar.length)).toBe(false);
    const chipsTwoChars = `${chipsOnly}帮我`;
    expect(shouldAutoTriggerAiPrediction(chipsTwoChars, chipsTwoChars.length)).toBe(true);
    const chipsEnough = `${chipsOnly}排两个`;
    expect(shouldAutoTriggerAiPrediction(chipsEnough, chipsEnough.length)).toBe(true);
  });

  it("chains Tab continuation only when accepted completion is not a finished sentence", () => {
    expect(shouldContinueAfterAccept("把提示词补全的问题修一下，", "的问题修一下，")).toBe(true);
    expect(shouldContinueAfterAccept("把上面的改动跑一下测试", "跑一下测试")).toBe(true);
    expect(shouldContinueAfterAccept("项目设置默认折叠吧", "默认折叠吧")).toBe(false);
    expect(shouldContinueAfterAccept("可以也默认折叠吗", "可以也默认折叠吗")).toBe(false);
    expect(shouldContinueAfterAccept("Fix the tests.", "the tests.")).toBe(false);
  });

  it("slices long drafts safely without splitting model chips or surrogate pairs", () => {
    const longPrefix = `${"测试内容".repeat(400)} model:codex/eshetang/gpt-6.2-astra 派发两个`;
    const longSuffix = `model:antigravity/claude-opus-5-5 ${"后缀内容".repeat(100)}`;
    const prompt = longPrefix + longSuffix;
    const bounded = sliceBoundedPredictWirePayload(prompt, longPrefix.length);
    expect(bounded.prefix.length).toBeLessThanOrEqual(1_200);
    expect(bounded.prefix.endsWith("model:codex/eshetang/gpt-6.2-astra 派发两个")).toBe(true);
    expect(bounded.suffix.length).toBeLessThanOrEqual(240);
    expect(bounded.suffix.startsWith("model:antigravity/claude-opus-5-5")).toBe(true);
  });

  it("formats raw model mentions into readable short labels for inline ghost display", () => {
    const raw =
      "派发两个子任务审查你的方案，模型用 model:codex/eshetang/gpt-6.2-astra 和 model:antigravity/claude-opus-5-5";
    const formatted = formatInlineAutocompleteDisplay(raw, (instanceId, model) =>
      instanceId === "codex" && model === "eshetang/gpt-6.2-astra" ? "GPT-6.2 Astra" : null,
    );
    expect(formatted).toBe("派发两个子任务审查你的方案，模型用 @GPT-6.2 Astra 和 @Claude Opus 5.5");
  });

  it("splits partial accept chunks cleanly by Chinese word boundary, model chip atomically, clause punctuation, or ASCII word", () => {
    expect(takeNextCompletionChunk("也不好看，默认折叠吧")).toBe("也不好看，");
    expect(takeNextCompletionChunk("默认折叠吧")).toBe("默认折叠吧");
    expect(takeNextCompletionChunk(" api boundary cases")).toBe(" api ");
    // Uses Chinese word segmentation instead of slicing "右侧" into "右"
    expect(takeNextCompletionChunk("可以像右侧常驻知识页那样默认折叠")).toBe("可以像右侧");
    // Grapheme-safe on ZWJ emoji sequences
    expect(takeNextCompletionChunk("甲乙丙👩‍💻测试一下")).toBe("甲乙丙👩‍💻");
    // Atomic model chip chunk
    expect(
      takeNextCompletionChunk(
        " model:codex/eshetang/gpt-6.2-astra 和 model:antigravity/claude-opus-5-5",
      ),
    ).toBe(" model:codex/eshetang/gpt-6.2-astra ");
  });

  it("supports exact hit, longest-prefix-first continuation hits, skips empty cache entries, and replaceChars exact lookup", () => {
    const cache = new Map<string, ClientPredictionCacheEntry>();
    const scope = "env\0t-1\0p-1\0v1\0\0";
    storeClientPredictionCache(cache, scope, "空结果前缀", "", 0, 1_000);
    expect(lookupClientPredictionCache(cache, scope, "空结果前缀", 1_500)).toBeNull();

    storeClientPredictionCache(cache, scope, "项目设置", "里的文件夹多了旧预测", 0, 1_000);
    storeClientPredictionCache(
      cache,
      scope,
      "项目设置里的文件夹多了",
      "也不好看，默认折叠吧",
      0,
      1_500,
    );
    storeClientPredictionCache(cache, scope, "排两个", "派发两个子任务审查你的方案", 3, 1_600);

    expect(lookupClientPredictionCache(cache, scope, "项目设置里的文件夹多了", 2_000)).toEqual({
      completion: "也不好看，默认折叠吧",
      replaceChars: 0,
    });
    // Longer more specific prefix wins over shorter prefix
    expect(lookupClientPredictionCache(cache, scope, "项目设置里的文件夹多了也不", 2_500)).toEqual({
      completion: "好看，默认折叠吧",
      replaceChars: 0,
    });
    // Replacement entry matches exact prefix only
    expect(lookupClientPredictionCache(cache, scope, "排两个", 2_500)).toEqual({
      completion: "派发两个子任务审查你的方案",
      replaceChars: 3,
    });
    expect(lookupClientPredictionCache(cache, scope, "排两个派", 2_500)).toBeNull();
    expect(lookupClientPredictionCache(cache, scope, "项目设置里的文件夹多了", 70_000)).toBeNull();
  });
});
