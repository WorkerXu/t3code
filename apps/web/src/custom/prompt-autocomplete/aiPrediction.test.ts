import { describe, expect, it } from "vite-plus/test";

import {
  lookupClientPredictionCache,
  shouldAutoTriggerAiPrediction,
  storeClientPredictionCache,
  takeNextCompletionChunk,
  type ClientPredictionCacheEntry,
} from "./aiPrediction";

describe("aiPrediction helpers", () => {
  it("gates auto-trigger by cursor end, slash commands, model chips, and minimum meaningful prose length", () => {
    expect(shouldAutoTriggerAiPrediction("项目设置", 4)).toBe(true);
    expect(shouldAutoTriggerAiPrediction("项目设置里的文件夹多了", 11)).toBe(true);
    expect(shouldAutoTriggerAiPrediction("项目设置里的文件夹多了", 5)).toBe(false);
    expect(shouldAutoTriggerAiPrediction("好的", 2)).toBe(false);
    expect(shouldAutoTriggerAiPrediction("check api", 9)).toBe(true);
    expect(shouldAutoTriggerAiPrediction("hi", 2)).toBe(false);
    expect(shouldAutoTriggerAiPrediction("/compact now", 12)).toBe(false);
    expect(shouldAutoTriggerAiPrediction("项目设置\n", 5)).toBe(false);

    // Model chips alone must NOT trigger prediction until enough actual prose is typed.
    const chipsOnly = "model:codex/eshetang/gpt-6.2-astra model:antigravity/claude-opus-5-5 ";
    expect(shouldAutoTriggerAiPrediction(chipsOnly, chipsOnly.length)).toBe(false);
    const chipsShort = `${chipsOnly}帮我`;
    expect(shouldAutoTriggerAiPrediction(chipsShort, chipsShort.length)).toBe(false);
    const chipsEnough = `${chipsOnly}派发两个子任务`;
    expect(shouldAutoTriggerAiPrediction(chipsEnough, chipsEnough.length)).toBe(true);
  });

  it("splits partial accept chunks cleanly at clause punctuation, ASCII words, or 4-char CJK boundaries", () => {
    expect(takeNextCompletionChunk("也不好看，默认折叠吧")).toBe("也不好看，");
    expect(takeNextCompletionChunk("默认折叠吧")).toBe("默认折叠吧");
    expect(takeNextCompletionChunk(" api boundary cases")).toBe(" api ");
    expect(takeNextCompletionChunk("可以像右侧常驻知识页那样默认折叠")).toBe("可以像右");
  });

  it("supports exact hit and 0ms prefix-continuation cache hits", () => {
    const cache = new Map<string, ClientPredictionCacheEntry>();
    const scope = "env\0t-1\0p-1\0\0";
    storeClientPredictionCache(
      cache,
      scope,
      "项目设置里的文件夹多了",
      "也不好看，默认折叠吧",
      1_000,
    );

    expect(lookupClientPredictionCache(cache, scope, "项目设置里的文件夹多了", 2_000)).toBe(
      "也不好看，默认折叠吧",
    );
    expect(lookupClientPredictionCache(cache, scope, "项目设置里的文件夹多了也不", 2_500)).toBe(
      "好看，默认折叠吧",
    );
    expect(lookupClientPredictionCache(cache, scope, "项目设置里的文件夹多了加搜索", 2_500)).toBe(
      null,
    );
    expect(lookupClientPredictionCache(cache, scope, "项目设置里的文件夹多了", 70_000)).toBe(null);
  });
});
