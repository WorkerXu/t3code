import type { MagpieAgentInfo, MagpieSkillItem, MagpieSkillsOverview } from "./api";

const PRIMARY_MAGPIE_AGENT_IDS = new Set(["agy", "codex", "claude"]);

function formatMagpieAgentLabel(
  agentId: string,
  knownAgentItems?: readonly MagpieAgentInfo[],
): string {
  switch (agentId) {
    case "agy":
      return "Antigravity";
    case "codex":
      return "Codex";
    case "claude":
      return "Claude";
    default: {
      const matched = knownAgentItems?.find((item) => item.id === agentId);
      if (matched && matched.name.trim()) {
        return matched.name.trim();
      }
      return agentId;
    }
  }
}

export function resolveMagpieAgentItems(
  overview: Pick<MagpieSkillsOverview, "knownAgents" | "knownAgentItems">,
): readonly MagpieAgentInfo[] {
  const rawItems: readonly MagpieAgentInfo[] =
    overview.knownAgentItems && overview.knownAgentItems.length > 0
      ? overview.knownAgentItems
      : overview.knownAgents.map((id) => ({
          id,
          name: formatMagpieAgentLabel(id),
          primary: PRIMARY_MAGPIE_AGENT_IDS.has(id),
        }));
  const primary: MagpieAgentInfo[] = [];
  const secondary: MagpieAgentInfo[] = [];
  const seen = new Set<string>();
  for (const item of rawItems) {
    const id = item.id.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const normalized: MagpieAgentInfo = {
      id,
      name: formatMagpieAgentLabel(id, rawItems),
      primary: item.primary || PRIMARY_MAGPIE_AGENT_IDS.has(id),
    };
    if (normalized.primary) {
      primary.push(normalized);
    } else {
      secondary.push(normalized);
    }
  }
  return [...primary, ...secondary];
}

export function resolveMagpieSkillMdPath(
  skill: Pick<MagpieSkillItem, "path" | "skillMdPath">,
): string | undefined {
  const raw = skill.skillMdPath?.trim() || skill.path?.trim();
  if (!raw) return undefined;
  const clean = raw.replace(/\/+$/u, "");
  if (!clean) return undefined;
  if (/\/skill\.md$/iu.test(clean)) return clean;
  return `${clean}/SKILL.md`;
}
