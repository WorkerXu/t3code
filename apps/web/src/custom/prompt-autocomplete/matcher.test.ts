import { describe, expect, it } from "vite-plus/test";

import type { PromptHistoryEntryData } from "../workbench/api";
import { matchPromptAutocomplete } from "./matcher";
import {
  PROMPT_AUTOCOMPLETE_ENABLED_STORAGE_KEY,
  PROMPT_AUTOCOMPLETE_RECALL_ENABLED_STORAGE_KEY,
  REWRITE_CACHE_TTL_MS,
  usePromptAutocompleteStore,
} from "./promptAutocompleteStore";

const NOW = Date.parse("2026-12-03T12:00:00.000Z");

function makeEntry(
  overrides: Partial<PromptHistoryEntryData> & Pick<PromptHistoryEntryData, "text">,
): PromptHistoryEntryData {
  return {
    kind: "full",
    count: 1,
    lastUsedAt: "2026-12-03T11:00:00.000Z",
    projectIds: [],
    ...overrides,
  };
}

describe("matchPromptAutocomplete", () => {
  it("matches full-prefix entries with exact ghostSuffix and case-insensitive Latin", () => {
    const entries: PromptHistoryEntryData[] = [
      makeEntry({ text: "帮我检查一下构建报错", kind: "full", count: 3 }),
      makeEntry({ text: "Run Full Build Check", kind: "full", count: 2 }),
      makeEntry({ text: "帮我检查一下构建报错的根因", kind: "clause", count: 5 }),
    ];

    const cn = matchPromptAutocomplete({
      prompt: "帮我检查",
      cursor: 4,
      entries,
      nowMs: NOW,
    });
    expect(cn.length).toBe(2);
    // full-prefix outranks clause-prefix even when clause has higher count
    expect(cn[0]).toMatchObject({
      text: "帮我检查一下构建报错",
      tier: "full-prefix",
      replaceStart: 0,
      replaceEnd: 4,
      ghostSuffix: "一下构建报错",
      matchStart: 0,
      matchLength: 4,
    });
    expect(cn[1]).toMatchObject({
      text: "帮我检查一下构建报错的根因",
      tier: "clause-prefix",
      replaceStart: 0,
      replaceEnd: 4,
      ghostSuffix: "一下构建报错的根因",
    });

    const en = matchPromptAutocomplete({
      prompt: "run full",
      cursor: 8,
      entries,
      nowMs: NOW,
    });
    expect(en[0]).toMatchObject({
      text: "Run Full Build Check",
      tier: "full-prefix",
      replaceStart: 0,
      replaceEnd: 8,
      ghostSuffix: " Build Check",
    });
  });

  it("matches clause-prefix after Chinese punctuation, English punctuation, and newlines without breaking filenames or decimals", () => {
    const entries: PromptHistoryEntryData[] = [
      makeEntry({ text: "实现时注意说明书问题", kind: "clause", count: 4 }),
      makeEntry({ text: "检查 api.ts 的边界情况", kind: "full", count: 3 }),
      makeEntry({ text: "升级到 0.1.13 之后再验证", kind: "full", count: 3 }),
      makeEntry({ text: "run unit tests first", kind: "clause", count: 2 }),
    ];

    // After Chinese comma
    const afterComma = matchPromptAutocomplete({
      prompt: "先修这个 bug，实现时",
      cursor: "先修这个 bug，实现时".length,
      entries,
      nowMs: NOW,
    });
    expect(afterComma[0]).toMatchObject({
      text: "实现时注意说明书问题",
      tier: "clause-prefix",
      replaceStart: "先修这个 bug，".length,
      replaceEnd: "先修这个 bug，实现时".length,
      ghostSuffix: "注意说明书问题",
    });

    const afterNewline = matchPromptAutocomplete({
      prompt: "第一行需求说明\n实现时",
      cursor: "第一行需求说明\n实现时".length,
      entries,
      nowMs: NOW,
    });
    expect(afterNewline[0]).toMatchObject({
      text: "实现时注意说明书问题",
      tier: "clause-prefix",
      replaceStart: "第一行需求说明\n".length,
      replaceEnd: "第一行需求说明\n实现时".length,
      ghostSuffix: "注意说明书问题",
    });

    // After English sentence period + space
    const afterDotSpace = matchPromptAutocomplete({
      prompt: "Check logs. run unit",
      cursor: "Check logs. run unit".length,
      entries,
      nowMs: NOW,
    });
    expect(afterDotSpace[0]).toMatchObject({
      text: "run unit tests first",
      tier: "clause-prefix",
      replaceStart: "Check logs. ".length,
      replaceEnd: "Check logs. run unit".length,
      ghostSuffix: " tests first",
    });

    // Filenames like api.ts and versions like 0.1.13 must NOT trigger a clause break at '.'
    const withFilename = matchPromptAutocomplete({
      prompt: "检查 api.ts",
      cursor: "检查 api.ts".length,
      entries,
      nowMs: NOW,
    });
    expect(withFilename[0]).toMatchObject({
      text: "检查 api.ts 的边界情况",
      tier: "full-prefix",
      replaceStart: 0,
      ghostSuffix: " 的边界情况",
    });

    const withDecimal = matchPromptAutocomplete({
      prompt: "升级到 0.1.13",
      cursor: "升级到 0.1.13".length,
      entries,
      nowMs: NOW,
    });
    expect(withDecimal[0]).toMatchObject({
      text: "升级到 0.1.13 之后再验证",
      tier: "full-prefix",
      replaceStart: 0,
      ghostSuffix: " 之后再验证",
    });
  });

  it("falls back to substring keyword matching with null ghostSuffix and exact highlight offsets", () => {
    const entries: PromptHistoryEntryData[] = [
      makeEntry({ text: "实现时注意说明书问题", kind: "clause", count: 5 }),
      makeEntry({ text: "说明书风格要避免", kind: "full", count: 1 }),
    ];

    const matches = matchPromptAutocomplete({
      prompt: "不要写，说明书",
      cursor: "不要写，说明书".length,
      entries,
      nowMs: NOW,
    });
    expect(matches.length).toBe(2);
    // Prefix tier still outranks substring tier
    expect(matches[0]).toMatchObject({
      text: "说明书风格要避免",
      tier: "clause-prefix",
      ghostSuffix: "风格要避免",
      matchStart: 0,
      matchLength: 3,
    });
    expect(matches[1]).toMatchObject({
      text: "实现时注意说明书问题",
      tier: "substring",
      replaceStart: "不要写，".length,
      replaceEnd: "不要写，说明书".length,
      ghostSuffix: null,
      matchStart: 5,
      matchLength: 3,
    });
  });

  it("ranks within tier by frecency with a mild current-project boost while keeping all projects eligible", () => {
    const entries: PromptHistoryEntryData[] = [
      makeEntry({
        text: "帮我检查旧项目构建",
        count: 1,
        lastUsedAt: "2026-10-01T12:00:00.000Z",
        projectIds: ["proj-other"],
      }),
      makeEntry({
        text: "帮我检查当前项目构建",
        count: 2,
        lastUsedAt: "2026-12-03T11:00:00.000Z",
        projectIds: ["proj-current"],
      }),
      makeEntry({
        text: "帮我检查跨项目高频构建",
        count: 15,
        lastUsedAt: "2026-12-03T11:30:00.000Z",
        projectIds: ["proj-other"],
      }),
      makeEntry({
        text: "帮我检查同频跨项目构建",
        count: 2,
        lastUsedAt: "2026-12-03T11:00:00.000Z",
        projectIds: ["proj-other"],
      }),
    ];

    const matches = matchPromptAutocomplete({
      prompt: "帮我检查",
      cursor: 4,
      entries,
      currentProjectId: "proj-current",
      nowMs: NOW,
    });

    expect(matches.map((m) => m.text)).toEqual([
      "帮我检查跨项目高频构建",
      "帮我检查当前项目构建",
      "帮我检查同频跨项目构建",
      "帮我检查旧项目构建",
    ]);
  });

  it("enforces all guards and avoids duplicate or identical outputs", () => {
    const entries: PromptHistoryEntryData[] = [
      makeEntry({ text: "实现时注意说明书问题", kind: "full", count: 5 }),
      makeEntry({ text: "实现时注意说明书问题", kind: "clause", count: 3 }),
      makeEntry({ text: "先修这个，实现时注意说明书问题", kind: "full", count: 2 }),
      makeEntry({ text: "/model gpt-5", kind: "full", count: 10 }),
    ];

    // Empty prompt
    expect(matchPromptAutocomplete({ prompt: "", cursor: 0, entries, nowMs: NOW })).toEqual([]);
    // Min 2 chars
    expect(matchPromptAutocomplete({ prompt: "实", cursor: 1, entries, nowMs: NOW })).toEqual([]);
    // Slash command
    expect(matchPromptAutocomplete({ prompt: "/mod", cursor: 4, entries, nowMs: NOW })).toEqual([]);
    // Non-collapsed selection
    expect(
      matchPromptAutocomplete({
        prompt: "实现时",
        cursor: 2,
        selectionEnd: 3,
        entries,
        nowMs: NOW,
      }),
    ).toEqual([]);
    // Caret in the middle of a line (non-whitespace after caret)
    expect(
      matchPromptAutocomplete({
        prompt: "实现时不要改代码",
        cursor: 3,
        entries,
        nowMs: NOW,
      }),
    ).toEqual([]);
    // Caret at end of first line in multiline prompt IS allowed
    const firstLineEnd = matchPromptAutocomplete({
      prompt: "实现时\n第二行",
      cursor: 3,
      entries,
      nowMs: NOW,
    });
    expect(firstLineEnd[0]?.text).toBe("实现时注意说明书问题");
    // Never returns text identical to what is already typed
    const alreadyTypedMatches = matchPromptAutocomplete({
      prompt: "实现时注意说明书问题",
      cursor: "实现时注意说明书问题".length,
      entries,
      nowMs: NOW,
    });
    expect(alreadyTypedMatches.some((candidate) => candidate.text === "实现时注意说明书问题")).toBe(
      false,
    );
    expect(
      matchPromptAutocomplete({
        prompt: "先修这个，实现时注意说明书问题",
        cursor: "先修这个，实现时注意说明书问题".length,
        entries,
        nowMs: NOW,
      }),
    ).toEqual([]);
    // Deduplicates candidates that yield the exact same resulting prompt
    const deduped = matchPromptAutocomplete({
      prompt: "先修这个，实现时",
      cursor: "先修这个，实现时".length,
      entries,
      nowMs: NOW,
    });
    expect(deduped.length).toBe(1);
    expect(deduped[0]?.tier).toBe("full-prefix");
  });
});

describe("usePromptAutocompleteStore local recording & toggle", () => {
  it("records newly sent prompts and clauses immediately in memory", () => {
    usePromptAutocompleteStore.setState({
      enabled: true,
      entries: [],
      localRecorded: [],
      loadedEnvironmentId: null,
      lastFetchedAt: null,
      revision: 0,
      status: "idle",
    });

    usePromptAutocompleteStore
      .getState()
      .recordSentPrompt(
        "Ultrathink:\n先核对类型定义，实现时注意说明书问题",
        "proj-1",
        "2026-12-03T11:58:00.000Z",
      );

    const { entries } = usePromptAutocompleteStore.getState();
    expect(
      entries.some((e) => e.kind === "full" && e.text === "先核对类型定义，实现时注意说明书问题"),
    ).toBe(true);
    expect(entries.some((e) => e.kind === "clause" && e.text === "实现时注意说明书问题")).toBe(
      true,
    );

    // Slash commands, short strings, and pasted chat-log lines are ignored
    usePromptAutocompleteStore.getState().recordSentPrompt("/clear", "proj-1");
    usePromptAutocompleteStore.getState().recordSentPrompt("好的", "proj-1");
    usePromptAutocompleteStore
      .getState()
      .recordSentPrompt("- 2026-11-18 18:06 徐涛：@许涛 帮我看看发布脚本", "proj-1");
    expect(usePromptAutocompleteStore.getState().entries.length).toBe(entries.length);

    // Normal question mentioning a date is still recorded
    usePromptAutocompleteStore
      .getState()
      .recordSentPrompt("帮我查一下 2026-11-18 的部署日志", "proj-1", "2026-12-03T11:59:00.000Z");
    expect(
      usePromptAutocompleteStore
        .getState()
        .entries.some((e) => e.text === "帮我查一下 2026-11-18 的部署日志"),
    ).toBe(true);

    expect(PROMPT_AUTOCOMPLETE_ENABLED_STORAGE_KEY).toBe(
      "t3code:workbench:prompt-autocomplete-enabled-v1",
    );
    expect(PROMPT_AUTOCOMPLETE_RECALL_ENABLED_STORAGE_KEY).toBe(
      "t3code:workbench:prompt-autocomplete-recall-enabled-v1",
    );

    // LRU cap (32 entries) and 5-minute TTL eviction on rewriteCache
    usePromptAutocompleteStore.setState({ rewriteCache: {} });
    const baseMs = Date.parse("2026-12-04T00:00:00.000Z");
    usePromptAutocompleteStore
      .getState()
      .cacheRewriteSuggestions("expired-key", [{ text: "旧记忆建议", cardId: "recall" }], baseMs);
    for (let i = 0; i < 34; i += 1) {
      usePromptAutocompleteStore
        .getState()
        .cacheRewriteSuggestions(
          `key-${String(i)}`,
          [{ text: `建议 ${String(i)}`, cardId: "recall" }],
          baseMs + REWRITE_CACHE_TTL_MS + 1000 + i,
        );
    }
    const cacheKeys = Object.keys(usePromptAutocompleteStore.getState().rewriteCache);
    expect(cacheKeys.length).toBe(32);
    expect(cacheKeys.includes("expired-key")).toBe(false);
    expect(cacheKeys.includes("key-0")).toBe(false);
    expect(cacheKeys.includes("key-33")).toBe(true);
  });
});
