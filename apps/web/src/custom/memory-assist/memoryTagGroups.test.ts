import { describe, expect, it } from "vite-plus/test";

import {
  buildGroupedMemoryTagOptions,
  classifyMemoryTag,
  isTechnicalMemoryTag,
} from "./memoryTagGroups";

describe("memoryTagGroups", () => {
  it("classifies all 5 semantic groups and unifies technical tag detection", () => {
    expect(classifyMemoryTag("repo:t3code")).toMatchObject({
      groupId: "repo",
      groupLabel: "仓库",
      order: 0,
      hiddenByDefault: false,
    });
    expect(classifyMemoryTag("knowledge:convention")).toMatchObject({
      groupId: "knowledge",
      groupLabel: "知识分类",
      order: 1,
      hiddenByDefault: false,
    });
    expect(classifyMemoryTag("deploy")).toMatchObject({
      groupId: "custom",
      groupLabel: "其他",
      order: 2,
      hiddenByDefault: false,
    });
    expect(classifyMemoryTag("project:demo-api")).toMatchObject({
      groupId: "custom",
      groupLabel: "其他",
      hiddenByDefault: false,
    });
    expect(classifyMemoryTag("source:git")).toMatchObject({
      groupId: "source",
      groupLabel: "来源与端",
      order: 3,
      hiddenByDefault: false,
    });
    expect(classifyMemoryTag("harness:antigravity")).toMatchObject({
      groupId: "source",
      groupLabel: "来源与端",
      order: 3,
      hiddenByDefault: false,
    });

    const internalSamples = [
      "gitlog-head:abcdef123456",
      "survey-state:main",
      "session:sess-1",
      "originator:codex",
      "commit:9f8e7d6c",
      "0123456789abcdef",
      "a1b2c3d4e5f6071892a3b4c5d6e7f80912345678",
    ];
    for (const tag of internalSamples) {
      expect(classifyMemoryTag(tag)).toMatchObject({
        groupId: "internal",
        groupLabel: "系统游标",
        order: 4,
        hiddenByDefault: true,
      });
      expect(isTechnicalMemoryTag(tag)).toBe(true);
    }

    // 15-char hex and non-hex 16-char strings stay in custom
    expect(classifyMemoryTag("0123456789abcde").groupId).toBe("custom");
    expect(classifyMemoryTag("0123456789abcdefg").groupId).toBe("custom");

    expect(isTechnicalMemoryTag("source:git")).toBe(true);
    expect(isTechnicalMemoryTag("harness:codex")).toBe(true);
    expect(isTechnicalMemoryTag("repo:t3code")).toBe(false);
    expect(isTechnicalMemoryTag("knowledge:decision")).toBe(false);
    expect(isTechnicalMemoryTag("project:demo-api")).toBe(false);
  });

  it("orders groups by priority, pins repo:agent first, and sorts peers by count desc then alpha asc", () => {
    const options = buildGroupedMemoryTagOptions([
      { tag: "gitlog-head:1111222233334444", count: 999 },
      { tag: "source:git", count: 500 },
      { tag: "deploy", count: 40 },
      { tag: "alpha-custom", count: 40 },
      { tag: "knowledge:decision", count: 5 },
      { tag: "knowledge:component", count: 12 },
      { tag: "repo:zeta", count: 10 },
      { tag: "repo:beta", count: 10 },
      { tag: "repo:t3code", count: 80 },
      { tag: "repo:agent", count: 0 },
      { tag: "harness:codex", count: 120 },
      { tag: "survey-state:v1", count: 1 },
    ]);

    expect(options.map((opt) => opt.value)).toEqual([
      // 1. repo (repo:agent pinned even at count=0, then count desc, alpha asc)
      "repo:agent",
      "repo:t3code",
      "repo:beta",
      "repo:zeta",
      // 2. knowledge
      "knowledge:component",
      "knowledge:decision",
      // 3. custom
      "alpha-custom",
      "deploy",
      // 4. source
      "source:git",
      "harness:codex",
      // 5. internal
      "gitlog-head:1111222233334444",
      "survey-state:v1",
    ]);

    expect(options.map((opt) => opt.groupId)).toEqual([
      "repo",
      "repo",
      "repo",
      "repo",
      "knowledge",
      "knowledge",
      "custom",
      "custom",
      "source",
      "source",
      "internal",
      "internal",
    ]);
  });

  it("sets short labels, Chinese sublabels, bilingual searchText, hiddenByDefault, and zero-count badges", () => {
    const options = buildGroupedMemoryTagOptions([
      { tag: "repo:agent", count: 3 },
      { tag: "repo:t3code", count: 0 },
      { tag: "knowledge:component", count: 4 },
      { tag: "knowledge:convention", count: 0 },
      { tag: "knowledge:decision", count: 2 },
      { tag: "knowledge:concept", count: 1 },
      { tag: "knowledge:feature-work", count: 7 },
      { tag: "knowledge:misc", count: 1 },
      { tag: "gitlog-head:deadbeef12345678", count: 0 },
      { tag: "  ", count: 5 },
    ]);

    const byValue = new Map(options.map((opt) => [opt.value, opt]));

    expect(byValue.get("repo:agent")).toMatchObject({
      value: "repo:agent",
      label: "agent",
      chipLabel: "repo:agent",
      sublabel: "全局 / 工作区根",
      count: 3,
      groupId: "repo",
      groupLabel: "仓库",
    });
    expect(byValue.get("repo:agent")?.badge).toBeUndefined();
    expect(byValue.get("repo:agent")?.hiddenByDefault).toBeUndefined();
    expect(byValue.get("repo:agent")?.searchText).toContain("repo:agent");
    expect(byValue.get("repo:agent")?.searchText).toContain("agent");
    expect(byValue.get("repo:agent")?.searchText).toContain("全局 / 工作区根");

    expect(byValue.get("repo:t3code")).toMatchObject({
      value: "repo:t3code",
      label: "t3code",
      chipLabel: "repo:t3code",
      badge: "已配置",
      groupId: "repo",
      groupLabel: "仓库",
    });
    expect(byValue.get("repo:t3code")?.count).toBeUndefined();
    expect(byValue.get("repo:t3code")?.searchText).toContain("repo:t3code");
    expect(byValue.get("repo:t3code")?.searchText).toContain("t3code");

    const expectedKnowledgeSublabels: ReadonlyArray<readonly [string, string, string]> = [
      ["knowledge:component", "component", "组件地图"],
      ["knowledge:convention", "convention", "开发约定"],
      ["knowledge:decision", "decision", "关键决策"],
      ["knowledge:concept", "concept", "核心概念"],
      ["knowledge:feature-work", "feature-work", "重点需求"],
    ];
    for (const [value, shortName, zhSublabel] of expectedKnowledgeSublabels) {
      const opt = byValue.get(value);
      expect(opt).toMatchObject({
        value,
        label: shortName,
        chipLabel: value,
        sublabel: zhSublabel,
        groupId: "knowledge",
        groupLabel: "知识分类",
      });
      expect(opt?.searchText).toContain(value);
      expect(opt?.searchText).toContain(shortName);
      expect(opt?.searchText).toContain(zhSublabel);
    }

    expect(byValue.get("knowledge:convention")?.badge).toBe("已配置");
    expect(byValue.get("knowledge:convention")?.count).toBeUndefined();
    expect(byValue.get("knowledge:misc")?.sublabel).toBeUndefined();

    expect(byValue.get("gitlog-head:deadbeef12345678")).toMatchObject({
      value: "gitlog-head:deadbeef12345678",
      label: "gitlog-head:deadbeef12345678",
      badge: "已配置",
      groupId: "internal",
      groupLabel: "系统游标",
      hiddenByDefault: true,
    });

    // Blank tag ignored
    expect(byValue.size).toBe(9);
  });

  it("deduplicates repeated tags keeping the highest count", () => {
    const options = buildGroupedMemoryTagOptions([
      { tag: "repo:t3code", count: 2 },
      { tag: "repo:t3code", count: 11 },
      { tag: "repo:t3code", count: 0 },
    ]);

    expect(options).toHaveLength(1);
    expect(options[0]).toMatchObject({
      value: "repo:t3code",
      count: 11,
    });
  });
});
