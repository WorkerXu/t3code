import { describe, expect, it } from "vite-plus/test";

import {
  notifyProjectPagesChanged,
  type ProjectCustomPageSummaryData,
} from "../hindsight-project/api";
import type { PromptHistoryEntryData } from "../workbench/api";
import { matchCustomPageCandidates, matchPromptAutocomplete } from "./matcher";
import {
  PROMPT_AUTOCOMPLETE_ENABLED_STORAGE_KEY,
  PROMPT_AUTOCOMPLETE_PAGES_ENABLED_STORAGE_KEY,
  makePagesScopeKey,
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

function makeCustomPage(
  overrides: Partial<ProjectCustomPageSummaryData> &
    Pick<ProjectCustomPageSummaryData, "id" | "name">,
): ProjectCustomPageSummaryData {
  return {
    mentalModelId: `mm-${overrides.id}`,
    parentId: null,
    folderPath: "",
    sourceQuery: "",
    consultScenario: "",
    tags: [],
    isStale: false,
    lastRefreshedAt: "2026-12-04T10:00:00.000Z",
    lastRefreshFailedAt: null,
    refreshCron: "12 * * * *",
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

    expect(matchPromptAutocomplete({ prompt: "", cursor: 0, entries, nowMs: NOW })).toEqual([]);
    expect(matchPromptAutocomplete({ prompt: "实", cursor: 1, entries, nowMs: NOW })).toEqual([]);
    expect(matchPromptAutocomplete({ prompt: "/mod", cursor: 4, entries, nowMs: NOW })).toEqual([]);
    expect(
      matchPromptAutocomplete({
        prompt: "实现时",
        cursor: 2,
        selectionEnd: 3,
        entries,
        nowMs: NOW,
      }),
    ).toEqual([]);
    expect(
      matchPromptAutocomplete({
        prompt: "实现时不要改代码",
        cursor: 3,
        entries,
        nowMs: NOW,
      }),
    ).toEqual([]);

    const firstLineEnd = matchPromptAutocomplete({
      prompt: "实现时\n第二行",
      cursor: 3,
      entries,
      nowMs: NOW,
    });
    expect(firstLineEnd[0]?.text).toBe("实现时注意说明书问题");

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

describe("matchCustomPageCandidates", () => {
  const pages: readonly ProjectCustomPageSummaryData[] = [
    makeCustomPage({
      id: "kp-1",
      name: "页面与交互实现规范",
      consultScenario: "涉及前端页面、弹窗或样式改动",
      sourceQuery: "总结前端 UI 与文案约定",
    }),
    makeCustomPage({
      id: "kp-2",
      name: "T3 工作台开发与上线约定",
      consultScenario: "涉及 t3code / workbench-sidecar 二开",
      sourceQuery: "总结 T3 二开与构建流程",
    }),
    makeCustomPage({
      id: "kp-3",
      name: "弹窗焦点管理",
      parentId: "kf-ui",
      folderPath: "前端规范/弹窗",
      consultScenario: "涉及弹窗叠层 Esc 处理",
    }),
  ];

  it("lists all custom pages on empty query, filters by keyword/folder/scenario, falls back to all on unmatched draft, and flags attached pages", () => {
    const all = matchCustomPageCandidates({
      prompt: "",
      cursor: 0,
      bankId: "主工作区",
      pages,
      attachedKeys: new Set(["page:主工作区:kp-3"]),
    });
    expect(all.map((c) => c.text)).toEqual([
      "页面与交互实现规范",
      "T3 工作台开发与上线约定",
      "弹窗焦点管理",
    ]);
    expect(all[2]?.folderPath).toBe("前端规范/弹窗");
    expect(all[2]?.attached).toBe(true);
    expect(all[0]?.attached).toBe(false);
    expect(all.every((c) => c.ghostSuffix === null)).toBe(true);

    const byName = matchCustomPageCandidates({
      prompt: "T3",
      cursor: 2,
      bankId: "主工作区",
      pages,
      attachedKeys: new Set(),
    });
    expect(byName.map((c) => c.text)).toEqual(["T3 工作台开发与上线约定"]);
    expect(byName[0]?.matchStart).toBe(0);
    expect(byName[0]?.matchLength).toBe(2);

    const byFolder = matchCustomPageCandidates({
      prompt: "前端规范",
      cursor: 4,
      bankId: "主工作区",
      pages,
      attachedKeys: new Set(),
    });
    expect(byFolder.map((c) => c.text)).toEqual(["弹窗焦点管理"]);

    const fallbackAll = matchCustomPageCandidates({
      prompt: "帮我修一下登录接口",
      cursor: "帮我修一下登录接口".length,
      bankId: "主工作区",
      pages,
      attachedKeys: new Set(),
    });
    expect(fallbackAll.length).toBe(3);
  });
});

describe("usePromptAutocompleteStore local recording, pages cache invalidation & toggles", () => {
  it("records newly sent prompts and invalidates pages cache on project page notifications", () => {
    const scopeKey = makePagesScopeKey("env-local", "/work/agent");
    usePromptAutocompleteStore.setState({
      enabled: true,
      pagesEnabled: true,
      entries: [],
      localRecorded: [],
      loadedEnvironmentId: null,
      lastFetchedAt: null,
      revision: 0,
      status: "idle",
      pagesByScope: {
        [scopeKey]: {
          bankId: "主工作区",
          pages: [makeCustomPage({ id: "kp-1", name: "测试页" })],
          lastFetchedAt: NOW,
        },
      },
      pagesVersion: 0,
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

    expect(PROMPT_AUTOCOMPLETE_ENABLED_STORAGE_KEY).toBe(
      "t3code:workbench:prompt-autocomplete-enabled-v1",
    );
    expect(PROMPT_AUTOCOMPLETE_PAGES_ENABLED_STORAGE_KEY).toBe(
      "t3code:workbench:prompt-autocomplete-pages-enabled-v1",
    );

    notifyProjectPagesChanged({ bankId: "主工作区" });
    expect(usePromptAutocompleteStore.getState().pagesByScope).toEqual({});
    expect(usePromptAutocompleteStore.getState().pagesVersion).toBe(1);
  });
});
