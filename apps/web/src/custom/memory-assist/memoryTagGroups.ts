/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only Hindsight memory tag semantic grouping metadata */
import type { SearchableMultiSelectOption } from "./SearchableMultiSelect";

export type MemoryTagGroupId = "repo" | "knowledge" | "custom" | "source" | "internal";

export interface MemoryTagInput {
  readonly tag: string;
  readonly count: number;
}

export interface MemoryTagClassification {
  readonly groupId: MemoryTagGroupId;
  readonly groupLabel: string;
  readonly order: number;
  readonly hiddenByDefault: boolean;
}

const GROUP_META: Readonly<Record<MemoryTagGroupId, MemoryTagClassification>> = {
  repo: {
    groupId: "repo",
    groupLabel: "仓库",
    order: 0,
    hiddenByDefault: false,
  },
  knowledge: {
    groupId: "knowledge",
    groupLabel: "知识分类",
    order: 1,
    hiddenByDefault: false,
  },
  custom: {
    groupId: "custom",
    groupLabel: "其他",
    order: 2,
    hiddenByDefault: false,
  },
  source: {
    groupId: "source",
    groupLabel: "来源与端",
    order: 3,
    hiddenByDefault: false,
  },
  internal: {
    groupId: "internal",
    groupLabel: "系统游标",
    order: 4,
    hiddenByDefault: true,
  },
};

const KNOWLEDGE_SUBLABELS: Readonly<Record<string, string>> = {
  component: "组件地图",
  convention: "开发约定",
  decision: "关键决策",
  concept: "核心概念",
  "feature-work": "重点需求",
};

const REPO_AGENT_SUBLABEL = "全局 / 工作区根";

const REPO_TAG_RE = /^repo:/iu;
const KNOWLEDGE_TAG_RE = /^knowledge:/iu;
const SOURCE_TAG_RE = /^(?:source:|harness:)/iu;
const INTERNAL_TAG_RE =
  /^(?:gitlog-head:|survey-state:|session:|originator:|commit:|[0-9a-f]{16,}$)/iu;

export function classifyMemoryTag(tag: string): MemoryTagClassification {
  const trimmed = tag.trim();
  if (REPO_TAG_RE.test(trimmed)) return GROUP_META.repo;
  if (KNOWLEDGE_TAG_RE.test(trimmed)) return GROUP_META.knowledge;
  if (SOURCE_TAG_RE.test(trimmed)) return GROUP_META.source;
  if (INTERNAL_TAG_RE.test(trimmed)) return GROUP_META.internal;
  return GROUP_META.custom;
}

export function isTechnicalMemoryTag(tag: string): boolean {
  const { groupId } = classifyMemoryTag(tag);
  return groupId === "source" || groupId === "internal";
}

function isPinnedRepoAgent(tag: string): boolean {
  return tag.trim().toLowerCase() === "repo:agent";
}

function stripPrefix(tag: string, prefixRe: RegExp): string {
  const stripped = tag.replace(prefixRe, "").trim();
  return stripped.length > 0 ? stripped : tag;
}

function compareTagAlpha(a: string, b: string): number {
  const aLower = a.toLowerCase();
  const bLower = b.toLowerCase();
  if (aLower !== bLower) {
    return aLower < bLower ? -1 : 1;
  }
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

export function buildGroupedMemoryTagOptions(
  tags: readonly MemoryTagInput[],
): SearchableMultiSelectOption[] {
  const deduped = new Map<string, number>();
  for (const item of tags) {
    const tag = item.tag.trim();
    if (!tag) continue;
    const count = Number.isFinite(item.count) ? Math.max(0, item.count) : 0;
    const prev = deduped.get(tag);
    if (prev === undefined || count > prev) {
      deduped.set(tag, count);
    }
  }

  const enriched = [...deduped.entries()].map(([tag, count]) => ({
    tag,
    count,
    classification: classifyMemoryTag(tag),
  }));

  enriched.sort((a, b) => {
    if (a.classification.order !== b.classification.order) {
      return a.classification.order - b.classification.order;
    }
    if (a.classification.groupId === "repo") {
      const aPinned = isPinnedRepoAgent(a.tag);
      const bPinned = isPinnedRepoAgent(b.tag);
      if (aPinned !== bPinned) return aPinned ? -1 : 1;
    }
    if (a.count !== b.count) {
      return b.count - a.count;
    }
    return compareTagAlpha(a.tag, b.tag);
  });

  return enriched.map(({ tag, count, classification }) => {
    let label = tag;
    let sublabel: string | undefined;
    const searchTokens = new Set<string>([tag, classification.groupLabel]);

    if (classification.groupId === "repo") {
      const shortName = stripPrefix(tag, REPO_TAG_RE);
      label = shortName;
      searchTokens.add(shortName);
      if (isPinnedRepoAgent(tag)) {
        sublabel = REPO_AGENT_SUBLABEL;
        searchTokens.add(REPO_AGENT_SUBLABEL);
      }
    } else if (classification.groupId === "knowledge") {
      const shortName = stripPrefix(tag, KNOWLEDGE_TAG_RE);
      label = shortName;
      searchTokens.add(shortName);
      const knownSublabel = KNOWLEDGE_SUBLABELS[shortName.toLowerCase()];
      if (knownSublabel) {
        sublabel = knownSublabel;
        searchTokens.add(knownSublabel);
      }
    } else if (classification.groupId === "source") {
      const shortName = stripPrefix(tag, SOURCE_TAG_RE);
      searchTokens.add(shortName);
    }

    return {
      value: tag,
      label,
      chipLabel: tag,
      ...(sublabel ? { sublabel } : {}),
      ...(count > 0 ? { count } : { badge: "已配置" }),
      groupId: classification.groupId,
      groupLabel: classification.groupLabel,
      searchText: [...searchTokens].join(" "),
      ...(classification.hiddenByDefault ? { hiddenByDefault: true } : {}),
    };
  });
}
