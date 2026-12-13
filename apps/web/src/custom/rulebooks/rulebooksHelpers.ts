import type { MagpieAgentInfo, MagpieSkillItem, MagpieSkillsOverview } from "./api";

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/u;
const PRIMARY_MAGPIE_AGENT_IDS = new Set(["agy", "codex", "claude"]);

export function isValidRulebookSlug(raw: string): boolean {
  return SLUG_RE.test(raw.trim());
}

export function suggestRulebookSlug(name: string, fallbackId?: string): string {
  const ascii = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 48);
  if (ascii.length >= 2 && SLUG_RE.test(ascii)) {
    return ascii;
  }
  const fallbackSuffix = (fallbackId ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(-16)
    .replace(/^-+|-+$/gu, "");
  if (fallbackSuffix.length > 0) {
    const candidate = `rulebook-${fallbackSuffix}`.slice(0, 64).replace(/-+$/u, "");
    if (SLUG_RE.test(candidate)) return candidate;
  }
  return "rulebook-pack";
}

export function formatRulebookPathForDisplay(rawPath: string): string {
  const trimmed = rawPath.trim();
  const match = /^\/home\/[^/]+(\/.*)?$/u.exec(trimmed);
  if (match) {
    return `~${match[1] ?? ""}`;
  }
  return trimmed;
}

export function formatRulebookShortTime(iso: string | null): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return null;
  try {
    return date.toLocaleString("zh-CN", {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return null;
  }
}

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
