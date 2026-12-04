import { describe, expect, it } from "vite-plus/test";

import type { KnowledgeAutocompleteCardData, PromptHistoryEntryData } from "../workbench/api";
import {
  buildRecallCandidates,
  buildRewriteCandidates,
  matchKnowledgeCards,
  mergeAutocompleteCandidates,
} from "./knowledgeMatcher";
import { matchPromptAutocomplete, type PromptAutocompleteCandidate } from "./matcher";

const NOW = Date.parse("2026-12-03T12:00:00.000Z");

const SAMPLE_CARDS: readonly KnowledgeAutocompleteCardData[] = [
  {
    id: "learn-doc:hindsight-deploy#1",
    docKey: "learn-doc:hindsight-deploy",
    sourceKind: "learn-doc",
    sourceLabel: "经验 · hindsight-deploy",
    sourceRef: "learn-doc/references/hindsight-deploy.md",
    bankId: null,
    triggers: ["更新 hindsight", "升级 hindsight", "hindsight", "补丁", "hooks.json"],
    checklist: [
      "从 ~/.gemini/config 同步 Antigravity 的 hooks.json 与 mcp_config.json",
      "重跑 strip-t3-instructions.sh 与 skip-t3-child-retain.sh",
    ],
    templatePrompt:
      "更新 hindsight 插件，完成后从 ~/.gemini/config 同步 Antigravity 的 hooks.json 和 mcp_config.json，并重跑 strip-t3-instructions.sh 与 skip-t3-child-retain.sh",
    updatedAt: "2026-12-03T11:00:00.000Z",
  },
  {
    id: "learn-doc:t3code-dev#1",
    docKey: "learn-doc:t3code-dev",
    sourceKind: "learn-doc",
    sourceLabel: "经验 · t3code-dev",
    sourceRef: "learn-doc/references/t3code-dev.md",
    bankId: null,
    triggers: ["部署 t3", "t3code", "deploy", "workbench-sidecar"],
    checklist: ["只改 apps/web/src/custom 与 workbench-sidecar", "提交前跑完整检查"],
    templatePrompt: "在 t3code 隔离 worktree 中开发部署，保持 apps/web/src/custom 边界并跑完整检查",
    updatedAt: "2026-12-03T10:30:00.000Z",
  },
  {
    id: "skill:video-extract#1",
    docKey: "skill:video-extract",
    sourceKind: "skill",
    sourceLabel: "技能 · video-extract",
    sourceRef: "skills/video-extract/SKILL.md",
    bankId: null,
    triggers: ["视频提取", "video-extract", "whisper", "抽帧"],
    checklist: ["下载视频并用 Whisper 转写", "输出到 /home/ubuntu/ydt"],
    templatePrompt: "按 video-extract 流程下载视频并用 Whisper 转写字幕整理到 /home/ubuntu/ydt",
    updatedAt: "2026-12-03T10:00:00.000Z",
  },
  {
    id: "learn-doc:ui-copy-review#1",
    docKey: "learn-doc:ui-copy-review",
    sourceKind: "learn-doc",
    sourceLabel: "经验 · ui-copy-review",
    sourceRef: "learn-doc/references/ui-copy-review.md",
    bankId: null,
    triggers: ["前端文案审查", "去说明书化", "ui-copy-review"],
    checklist: ["消除说明书式冗长文案", "避免裸露底层术语"],
    templatePrompt: "按 ui-copy-review 规范审查前端文案，消除说明书味并输出对照清单",
    updatedAt: "2026-12-03T09:30:00.000Z",
  },
  {
    id: "hindsight-page:coding-agent::t3code:conventions#1",
    docKey: "hindsight-page:coding-agent::t3code:conventions",
    sourceKind: "hindsight-page",
    sourceLabel: "知识页 · Conventions",
    sourceRef: "Conventions",
    bankId: "coding-agent::t3code",
    triggers: ["conventions", "项目规范", "react compiler"],
    checklist: ["不要手写 useMemo 或 useCallback", "跑 vp fmt --check 与 vp lint"],
    templatePrompt: "按项目 Conventions 规范检查 React Compiler 覆盖并跑 vp fmt 与 vp lint",
    updatedAt: "2026-12-03T11:30:00.000Z",
  },
];

function makeHistoryEntry(
  text: string,
  overrides: Partial<PromptHistoryEntryData> = {},
): PromptHistoryEntryData {
  return {
    text,
    kind: "full",
    count: 3,
    lastUsedAt: "2026-12-03T11:00:00.000Z",
    projectIds: ["proj-1"],
    ...overrides,
  };
}

describe("matchKnowledgeCards", () => {
  it("matches typos with Damerau-Levenshtein (hidesight -> hindsight, hindsigth -> hindsight, deplpy -> deploy)", () => {
    const hidesight = matchKnowledgeCards({
      prompt: "更新 hidesight",
      cursor: "更新 hidesight".length,
      cards: SAMPLE_CARDS,
    });
    expect(hidesight.length).toBeGreaterThan(0);
    expect(hidesight[0]?.card.id).toBe("learn-doc:hindsight-deploy#1");
    expect(hidesight[0]?.candidate.ghostSuffix).toBeNull();
    expect(hidesight[0]?.candidate.replaceStart).toBe(0);
    expect(hidesight[0]?.candidate.replaceEnd).toBe("更新 hidesight".length);

    const transposed = matchKnowledgeCards({
      prompt: "升级 hindsigth 插件",
      cursor: "升级 hindsigth 插件".length,
      cards: SAMPLE_CARDS,
    });
    expect(transposed[0]?.card.id).toBe("learn-doc:hindsight-deploy#1");

    const deployTypo = matchKnowledgeCards({
      prompt: "deplpy t3",
      cursor: "deplpy t3".length,
      cards: SAMPLE_CARDS,
    });
    expect(deployTypo[0]?.card.id).toBe("learn-doc:t3code-dev#1");
  });

  it("recalls mixed Chinese/English queries and reversed CJK bigram phrases accurately", () => {
    const deployT3 = matchKnowledgeCards({
      prompt: "部署 t3",
      cursor: "部署 t3".length,
      cards: SAMPLE_CARDS,
    });
    expect(deployT3[0]?.card.id).toBe("learn-doc:t3code-dev#1");

    // Reversed Chinese phrase: "提取视频" matches trigger "视频提取"
    const video = matchKnowledgeCards({
      prompt: "提取视频",
      cursor: "提取视频".length,
      cards: SAMPLE_CARDS,
    });
    expect(video[0]?.card.id).toBe("skill:video-extract#1");

    const copyReview = matchKnowledgeCards({
      prompt: "文案审查",
      cursor: "文案审查".length,
      cards: SAMPLE_CARDS,
    });
    expect(copyReview[0]?.card.id).toBe("learn-doc:ui-copy-review#1");

    const projectPage = matchKnowledgeCards({
      prompt: "检查 react compiler 规范",
      cursor: "检查 react compiler 规范".length,
      cards: SAMPLE_CARDS,
    });
    expect(projectPage[0]?.card.id).toBe("hindsight-page:coding-agent::t3code:conventions#1");
  });

  it("suppresses single chars, generic stopwords, slash commands, non-collapsed selections, and mid-line carets", () => {
    const noisyInputs = [
      "更",
      "h",
      "更新",
      "帮我检查一下",
      "修改这个代码文件",
      "你好",
      "check this file",
      "help make code",
      "/model gpt-5",
    ];
    for (const text of noisyInputs) {
      expect(
        matchKnowledgeCards({
          prompt: text,
          cursor: text.length,
          cards: SAMPLE_CARDS,
        }),
        `expected no match for "${text}"`,
      ).toEqual([]);
    }

    // Non-collapsed selection
    expect(
      matchKnowledgeCards({
        prompt: "更新 hidesight",
        cursor: 6,
        selectionEnd: 10,
        cards: SAMPLE_CARDS,
      }),
    ).toEqual([]);

    // Mid-line caret
    expect(
      matchKnowledgeCards({
        prompt: "更新 hidesight 顺便检查",
        cursor: 10,
        cards: SAMPLE_CARDS,
      }),
    ).toEqual([]);
  });

  it("prevents generic compound sub-token pollution (agent-browser must not pull in hindsight-coding-agent) and prunes weak score tails", () => {
    const cards: readonly KnowledgeAutocompleteCardData[] = [
      {
        id: "skill:agent-browser#1",
        docKey: "skill:agent-browser",
        sourceKind: "skill",
        sourceLabel: "技能 · agent-browser",
        sourceRef: "skills/agent-browser/SKILL.md",
        bankId: null,
        triggers: ["agent-browser", "浏览器自动化", "网页截图"],
        checklist: ["先 open 再 snapshot 拿 ref 再操作"],
        templatePrompt: "用 agent-browser 打开页面并先 snapshot 获取元素引用再交互",
        updatedAt: "2026-12-03T11:00:00.000Z",
      },
      {
        id: "skill:hindsight-coding-agent#1",
        docKey: "skill:hindsight-coding-agent",
        sourceKind: "skill",
        sourceLabel: "技能 · hindsight-coding-agent",
        sourceRef: "skills/hindsight-coding-agent/SKILL.md",
        bankId: null,
        triggers: ["hindsight-coding-agent", "coding-agent", "agent", "hindsight", "记忆"],
        checklist: ["用 hindsight_search_pages 检索项目记忆页"],
        templatePrompt: "检索 hindsight 项目记忆页并核对约定",
        updatedAt: "2026-12-03T11:00:00.000Z",
      },
      {
        id: "skill:hindsight-coding-agent-setup#1",
        docKey: "skill:hindsight-coding-agent-setup",
        sourceKind: "skill",
        sourceLabel: "技能 · hindsight-coding-agent-setup",
        sourceRef: "skills/hindsight-coding-agent-setup/SKILL.md",
        bankId: null,
        triggers: [
          "hindsight-coding-agent-setup",
          "setup",
          "config",
          "agent",
          "hindsight",
          "记忆库配置",
        ],
        checklist: ["检查 coding-agent.json 与 daemon 状态"],
        templatePrompt: "排查 hindsight 记忆库配置与 daemon 同步状态",
        updatedAt: "2026-12-03T11:00:00.000Z",
      },
      {
        id: "skill:playwright-browser#1",
        docKey: "skill:playwright-browser",
        sourceKind: "skill",
        sourceLabel: "技能 · playwright-browser",
        sourceRef: "skills/playwright-browser/SKILL.md",
        bankId: null,
        triggers: ["playwright", "browser", "端到端测试"],
        checklist: ["运行 playwright 浏览器测试"],
        templatePrompt: "用 playwright 跑浏览器回归测试",
        updatedAt: "2026-12-03T10:00:00.000Z",
      },
    ];

    // Exact compound query matches agent-browser cleanly, never pulls in hindsight-coding-agent,
    // and prunes the weak sub-token-only playwright-browser tail via relative top-score cutoff.
    const exact = matchKnowledgeCards({
      prompt: "agent-browser",
      cursor: "agent-browser".length,
      cards,
    });
    expect(exact.map((m) => m.card.id)).toEqual(["skill:agent-browser#1"]);

    // Incremental compound prefix also avoids pulling in hindsight-coding-agent via "agent".
    const prefix = matchKnowledgeCards({
      prompt: "agent-b",
      cursor: "agent-b".length,
      cards,
    });
    expect(prefix.map((m) => m.card.id)).toEqual(["skill:agent-browser#1"]);

    // Standalone "browser" still finds browser skills when no exact compound dominates.
    const browserOnly = matchKnowledgeCards({
      prompt: "browser",
      cursor: "browser".length,
      cards,
    });
    expect(browserOnly.some((m) => m.card.id === "skill:playwright-browser#1")).toBe(true);
    expect(browserOnly.some((m) => m.card.id === "skill:agent-browser#1")).toBe(true);
    expect(browserOnly.some((m) => m.card.id === "skill:hindsight-coding-agent#1")).toBe(false);

    // Mixed Chinese+English queries keep all genuinely relevant hindsight cards without unrelated tails.
    const hsConfig = matchKnowledgeCards({
      prompt: "hindsight记忆库怎么配置",
      cursor: "hindsight记忆库怎么配置".length,
      cards: [...cards, SAMPLE_CARDS[0]!],
    });
    const hsConfigIds = hsConfig.map((m) => m.card.id);
    expect(hsConfigIds[0]).toBe("skill:hindsight-coding-agent-setup#1");
    expect(hsConfigIds).toContain("skill:hindsight-coding-agent#1");
    expect(hsConfigIds).toContain("learn-doc:hindsight-deploy#1");
    expect(hsConfigIds).not.toContain("skill:agent-browser#1");

    const hsUpgrade = matchKnowledgeCards({
      prompt: "升级hindsight",
      cursor: "升级hindsight".length,
      cards: [...cards, SAMPLE_CARDS[0]!],
    });
    expect(hsUpgrade.map((m) => m.card.id)).toContain("learn-doc:hindsight-deploy#1");
    expect(hsUpgrade.map((m) => m.card.id)).not.toContain("skill:agent-browser#1");
  });

  it("caps results per docKey at 3 and deduplicates near-identical templatePrompts within the same docKey", () => {
    const sameDocCards: readonly KnowledgeAutocompleteCardData[] = [
      {
        id: "skill:agent-browser#1",
        docKey: "skill:agent-browser",
        sourceKind: "skill",
        sourceLabel: "技能 · agent-browser",
        sourceRef: "skills/agent-browser/SKILL.md",
        bankId: null,
        triggers: ["agent-browser"],
        checklist: ["open -> snapshot -> click"],
        templatePrompt:
          "按 agent-browser 技能打开目标网页，先 snapshot 获取元素引用再执行点击和表单交互",
        updatedAt: "2026-12-03T11:50:00.000Z",
      },
      {
        id: "skill:agent-browser#2",
        docKey: "skill:agent-browser",
        sourceKind: "skill",
        sourceLabel: "技能 · agent-browser",
        sourceRef: "skills/agent-browser/SKILL.md",
        bankId: null,
        triggers: ["agent-browser"],
        checklist: ["open -> snapshot -> click"],
        templatePrompt: "用 agent-browser 技能打开目标网页，先 snapshot 获取元素引用再执行点击交互",
        updatedAt: "2026-12-03T11:45:00.000Z",
      },
      {
        id: "skill:agent-browser#3",
        docKey: "skill:agent-browser",
        sourceKind: "skill",
        sourceLabel: "技能 · agent-browser",
        sourceRef: "skills/agent-browser/SKILL.md",
        bankId: null,
        triggers: ["agent-browser"],
        checklist: ["截取页面截图"],
        templatePrompt: "用 agent-browser 截取当前页面整页 PNG 并检查布局错位",
        updatedAt: "2026-12-03T11:40:00.000Z",
      },
      {
        id: "skill:agent-browser#4",
        docKey: "skill:agent-browser",
        sourceKind: "skill",
        sourceLabel: "技能 · agent-browser",
        sourceRef: "skills/agent-browser/SKILL.md",
        bankId: null,
        triggers: ["agent-browser"],
        checklist: ["检查控制台报错"],
        templatePrompt: "用 agent-browser 抓取 console 日志和失败网络请求定位前端异常",
        updatedAt: "2026-12-03T11:35:00.000Z",
      },
      {
        id: "skill:agent-browser#5",
        docKey: "skill:agent-browser",
        sourceKind: "skill",
        sourceLabel: "技能 · agent-browser",
        sourceRef: "skills/agent-browser/SKILL.md",
        bankId: null,
        triggers: ["agent-browser"],
        checklist: ["复用登录态"],
        templatePrompt: "用 agent-browser 导出并复用登录态 storage state 验证鉴权流程",
        updatedAt: "2026-12-03T11:30:00.000Z",
      },
    ];

    const matched = matchKnowledgeCards({
      prompt: "agent-browser",
      cursor: "agent-browser".length,
      cards: sameDocCards,
    });
    expect(matched.length).toBe(3);
    // #2 is a near-duplicate of #1 and must be skipped, while #3 and #4 are kept and #5 exceeds per-doc cap 3.
    expect(matched.map((m) => m.card.id)).toEqual([
      "skill:agent-browser#1",
      "skill:agent-browser#3",
      "skill:agent-browser#4",
    ]);
  });

  it("matches partial 2-char Chinese domain prefix/suffix triggers (部署上线 -> 部署升级/本机部署) without false positives on generic phrases", () => {
    const deployCards: readonly KnowledgeAutocompleteCardData[] = [
      {
        id: "learn-doc:deploy-upgrade#1",
        docKey: "learn-doc:deploy-upgrade",
        sourceKind: "learn-doc",
        sourceLabel: "经验 · deploy-upgrade",
        sourceRef: "learn-doc/references/deploy-upgrade.md",
        bankId: null,
        triggers: ["部署升级", "发布流程"],
        checklist: ["先跑完整构建与单测再替换静态资源"],
        templatePrompt: "按部署升级清单先跑构建与单测，确认通过后再替换静态资源",
        updatedAt: "2026-12-03T11:00:00.000Z",
      },
      {
        id: "learn-doc:local-deploy#1",
        docKey: "learn-doc:local-deploy",
        sourceKind: "learn-doc",
        sourceLabel: "经验 · local-deploy",
        sourceRef: "learn-doc/references/local-deploy.md",
        bankId: null,
        triggers: ["本机部署", "静态资源发布"],
        checklist: ["核对服务端口与反向代理配置"],
        templatePrompt: "执行本机部署前先核对端口与反向代理配置",
        updatedAt: "2026-12-03T10:30:00.000Z",
      },
      {
        id: "skill:doc-organizer#1",
        docKey: "skill:doc-organizer",
        sourceKind: "skill",
        sourceLabel: "技能 · doc-organizer",
        sourceRef: "skills/doc-organizer/SKILL.md",
        bankId: null,
        triggers: ["整理文档", "文档归档"],
        checklist: ["按主题分类整理文档"],
        templatePrompt: "按主题整理文档并归档到对应目录",
        updatedAt: "2026-12-03T10:00:00.000Z",
      },
    ];

    const deployOnline = matchKnowledgeCards({
      prompt: "部署上线",
      cursor: "部署上线".length,
      cards: deployCards,
    });
    expect(deployOnline.map((m) => m.card.id)).toEqual([
      "learn-doc:deploy-upgrade#1",
      "learn-doc:local-deploy#1",
    ]);

    for (const generic of ["帮我整理一份", "帮我整理一下", "帮我看看", "今天天气不错"]) {
      expect(
        matchKnowledgeCards({
          prompt: generic,
          cursor: generic.length,
          cards: deployCards,
        }),
        `expected no match for "${generic}"`,
      ).toEqual([]);
    }
  });

  it("strips URLs before matching so URL path segments like /status/ do not falsely match stats or auth-status cards", () => {
    const urlRegressionCards: KnowledgeAutocompleteCardData[] = [
      {
        id: "learn-doc:video-extract#1",
        docKey: "learn-doc:video-extract",
        sourceKind: "learn-doc",
        sourceLabel: "经验 · video-extract",
        sourceRef: "learn-doc/references/video-extract.md",
        bankId: null,
        triggers: ["视频提取", "video-extract", "ydt", "下载视频"],
        checklist: ["使用 /home/ubuntu/ydt/bin/ydt 离线链路"],
        templatePrompt: "用 /home/ubuntu/ydt/bin/ydt 下载视频并完成抽帧与本地转写",
        updatedAt: "2026-12-03T12:00:00.000Z",
      },
      {
        id: "skill:hindsight-coding-agent-setup#1",
        docKey: "skill:hindsight-coding-agent-setup",
        sourceKind: "skill",
        sourceLabel: "技能 · hindsight-coding-agent-setup",
        sourceRef: "skills/hindsight-coding-agent-setup/SKILL.md",
        bankId: null,
        triggers: ["install", "update", "uninstall", "stats", "hindsight-coding-agent-setup"],
        checklist: ["npx @vectorize-io/hindsight-coding-agents install all"],
        templatePrompt: "安装或更新 Hindsight 插件",
        updatedAt: "2026-12-03T11:50:00.000Z",
      },
      {
        id: "hindsight-page:main:decisions#1",
        docKey: "hindsight-page:main:decisions",
        sourceKind: "hindsight-page",
        sourceLabel: "知识页 · Key decisions",
        sourceRef: "Key decisions",
        bankId: "主工作区",
        triggers: ["Jarvis", "auth-status", "缓存优化"],
        checklist: ["保留 60 秒 auth-status TTL"],
        templatePrompt: "修改 Jarvis 项目页缓存时保留 60 秒 auth-status TTL",
        updatedAt: "2026-12-03T11:40:00.000Z",
      },
    ];

    const withUrl = "提取视频https://x.com/Zen_with_AI/status/2128555459162603988.";
    const matched = matchKnowledgeCards({
      prompt: withUrl,
      cursor: withUrl.length,
      cards: urlRegressionCards,
    });
    expect(matched.map((m) => m.card.id)).toEqual(["learn-doc:video-extract#1"]);
    expect(matched[0]?.candidate.replaceEnd).toBe(withUrl.length);

    const pureUrl = "https://x.com/Zen_with_AI/status/2128555459162603988";
    expect(
      matchKnowledgeCards({
        prompt: pureUrl,
        cursor: pureUrl.length,
        cards: urlRegressionCards,
      }),
    ).toEqual([]);
  });
});

describe("mergeAutocompleteCandidates (10-item cap & confirmed 3-layer ranking)", () => {
  it("places top 2 historical strong prefixes first, then rewrite + knowledge inside top 5, then remaining prefixes and weak substrings up to 10", () => {
    const prompt = "更新 hindsight";
    const historyEntries: PromptHistoryEntryData[] = [
      // 4 strong full-prefix entries
      makeHistoryEntry("更新 hindsight 备份配置并检查状态", { count: 12 }),
      makeHistoryEntry("更新 hindsight 到最新版本并测试", { count: 10 }),
      makeHistoryEntry("更新 hindsight 顺便查看容器日志", { count: 8 }),
      makeHistoryEntry("更新 hindsight 前先核对 compose 版本", { count: 6 }),
      // 7 weak substring entries (do not start with "更新 hindsight")
      makeHistoryEntry("本周计划：更新 hindsight 节点一", { count: 5 }),
      makeHistoryEntry("本周计划：更新 hindsight 节点二", { count: 4 }),
      makeHistoryEntry("本周计划：更新 hindsight 节点三", { count: 3 }),
      makeHistoryEntry("本周计划：更新 hindsight 节点四", { count: 2 }),
      makeHistoryEntry("本周计划：更新 hindsight 节点五", { count: 2 }),
      makeHistoryEntry("本周计划：更新 hindsight 节点六", { count: 1 }),
      makeHistoryEntry("本周计划：更新 hindsight 节点七", { count: 1 }),
    ];

    const historyCandidates = matchPromptAutocomplete({
      prompt,
      cursor: prompt.length,
      entries: historyEntries,
      maxResults: 10,
      nowMs: NOW,
    });
    expect(historyCandidates.length).toBe(10);

    const extraKnowledgeCards: KnowledgeAutocompleteCardData[] = [
      SAMPLE_CARDS[0]!,
      {
        ...SAMPLE_CARDS[0]!,
        id: "learn-doc:hindsight-deploy#2",
        templatePrompt: "验证 hindsight 本地补丁单测 test-t3-child-filter.mjs 并核对 diag.jsonl",
      },
      {
        ...SAMPLE_CARDS[0]!,
        id: "learn-doc:hindsight-deploy#3",
        templatePrompt: "检查 hindsight coding-agent.json 中 autoUpdate 是否保持 false",
      },
    ];

    const matchedKnowledge = matchKnowledgeCards({
      prompt,
      cursor: prompt.length,
      cards: extraKnowledgeCards,
    });
    const rewriteCandidates = buildRewriteCandidates({
      prompt,
      cursor: prompt.length,
      suggestions: [
        {
          text: "更新 hindsight 插件并同步 hooks.json 与 mcp_config.json，完成后重跑补丁和单测",
          cardId: "learn-doc:hindsight-deploy#1",
        },
      ],
      matchedCards: matchedKnowledge,
    });

    const merged = mergeAutocompleteCandidates({
      prompt,
      historyCandidates,
      rewriteCandidates,
      knowledgeCandidates: matchedKnowledge.map((m) => m.candidate),
      maxResults: 10,
    });

    expect(merged.length).toBe(10);

    // Layer 1 (slots 0..1): top 2 strong prefixes
    expect(merged[0]?.tier).toBe("full-prefix");
    expect(merged[1]?.tier).toBe("full-prefix");

    // Layer 2 (slots 2..4): rewrite first, then 0ms knowledge cards — all inside top 5 fold!
    expect(merged[2]?.tier).toBe("rewrite");
    expect(merged[3]?.tier).toBe("knowledge");
    expect(merged[4]?.tier).toBe("knowledge");

    // Layer 3 (slots 5..9): remaining strong prefixes (3rd & 4th) BEFORE weak substrings
    expect(merged[5]?.tier).toBe("full-prefix");
    expect(merged[6]?.tier).toBe("full-prefix");
    expect(merged[7]?.tier).toBe("substring");
    expect(merged[8]?.tier).toBe("substring");
    expect(merged[9]?.tier).toBe("substring");
  });

  it("places rewrite and knowledge cards at the very top when there are only many historical substrings", () => {
    const prompt = "hindsight";
    const historyEntries = Array.from({ length: 10 }, (_, idx) =>
      makeHistoryEntry(`先检查本机 hindsight 服务状态 #${String(idx + 1)}`, { count: 10 - idx }),
    );
    const historyCandidates = matchPromptAutocomplete({
      prompt,
      cursor: prompt.length,
      entries: historyEntries,
      maxResults: 10,
      nowMs: NOW,
    });
    const matchedKnowledge = matchKnowledgeCards({
      prompt,
      cursor: prompt.length,
      cards: [SAMPLE_CARDS[0]!],
    });
    const rewriteCandidates = buildRewriteCandidates({
      prompt,
      cursor: prompt.length,
      suggestions: [
        {
          text: "维护 hindsight 插件并同步 Antigravity 配置与本地补丁",
          cardId: SAMPLE_CARDS[0]!.id,
        },
      ],
      matchedCards: matchedKnowledge,
    });

    const merged = mergeAutocompleteCandidates({
      prompt,
      historyCandidates,
      rewriteCandidates,
      knowledgeCandidates: matchedKnowledge.map((m) => m.candidate),
      maxResults: 10,
    });

    expect(merged.length).toBe(10);
    expect(merged[0]?.tier).toBe("rewrite");
    expect(merged[1]?.tier).toBe("knowledge");
    expect(merged[2]?.tier).toBe("substring");
  });

  it("keeps original historical priority up to 10 items when no knowledge matches and deduplicates identical texts", () => {
    const prompt = "实现时";
    const historyEntries = Array.from({ length: 12 }, (_, idx) =>
      makeHistoryEntry(`实现时注意规则编号 ${String(idx + 1)}`, { count: 12 - idx }),
    );
    const historyCandidates = matchPromptAutocomplete({
      prompt,
      cursor: prompt.length,
      entries: historyEntries,
      nowMs: NOW,
    });
    // Default maxResults in matcher.ts is now 10
    expect(historyCandidates.length).toBe(10);

    const dupKnowledge: PromptAutocompleteCandidate = {
      id: "knowledge:dup",
      text: "实现时注意规则编号 1",
      entryKind: "full",
      tier: "knowledge",
      replaceStart: 0,
      replaceEnd: prompt.length,
      ghostSuffix: null,
      matchStart: 0,
      matchLength: 0,
      score: 90,
      count: 1,
      lastUsedAt: "2026-12-03T11:00:00.000Z",
      sourceKind: "learn-doc",
      sourceLabel: "经验 · dup",
      cardId: "dup",
    };

    const merged = mergeAutocompleteCandidates({
      prompt,
      historyCandidates,
      rewriteCandidates: [],
      knowledgeCandidates: [dupKnowledge],
      maxResults: 10,
    });
    const texts = merged.map((item) => item.text);
    expect(new Set(texts).size).toBe(texts.length);
    expect(merged.length).toBe(10);
  });
});

describe("buildRecallCandidates", () => {
  it("maps recall suggestions with recall tier/sourceKind/sourceLabel, skips identical and duplicates, and caps at 2", () => {
    const prompt = "我这里的新闻";
    const candidates = buildRecallCandidates({
      prompt,
      cursor: prompt.length,
      suggestions: [
        { text: "我这里的新闻", cardId: "recall", sourceKind: "recall", sourceLabel: "记忆" },
        {
          text: "帮我查今天新加坡本地的最新新闻",
          cardId: "recall",
          sourceKind: "recall",
          sourceLabel: "记忆",
        },
        {
          text: "帮我查今天新加坡本地的最新新闻",
          cardId: "recall",
          sourceKind: "recall",
          sourceLabel: "记忆",
        },
        {
          text: "汇总今天新加坡科技与财经要闻",
          cardId: "recall",
        },
        {
          text: "第三条应被截断",
          cardId: "recall",
        },
      ],
    });
    expect(candidates.length).toBe(2);
    expect(candidates[0]).toMatchObject({
      tier: "recall",
      sourceKind: "recall",
      sourceLabel: "记忆",
      cardId: "recall",
      replaceStart: 0,
      replaceEnd: prompt.length,
      text: "帮我查今天新加坡本地的最新新闻",
    });
    expect(candidates[1]).toMatchObject({
      tier: "recall",
      sourceKind: "recall",
      sourceLabel: "记忆",
      text: "汇总今天新加坡科技与财经要闻",
    });
  });
});
