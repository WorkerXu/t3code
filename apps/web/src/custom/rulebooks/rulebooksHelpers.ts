const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/u;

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

export function formatMagpieAgentLabel(agentId: string): string {
  switch (agentId) {
    case "agy":
      return "Antigravity";
    case "codex":
      return "Codex";
    case "claude":
      return "Claude";
    default:
      return agentId;
  }
}
