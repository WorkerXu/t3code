import type { RepositoryEntryData } from "./api";

export function getDistinctRepoDisplayName(repo: RepositoryEntryData): string | null {
  const displayName = repo.displayName?.trim() ?? "";
  if (displayName.length === 0) return null;
  const lower = displayName.toLowerCase();
  if (lower === repo.name.toLowerCase() || lower === repo.fullName.toLowerCase()) {
    return null;
  }
  return displayName;
}

function isBoundary(text: string, index: number): boolean {
  if (index <= 0) return true;
  const prev = text[index - 1] ?? "";
  const curr = text[index] ?? "";
  if (prev === "/" || prev === "-" || prev === "_" || prev === "." || prev === " ") return true;
  return prev >= "a" && prev <= "z" && curr >= "A" && curr <= "Z";
}

function splitSegments(text: string): string[] {
  return text
    .replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
    .toLowerCase()
    .split(/[/._\-\s]+/u)
    .filter((segment) => segment.length > 0);
}

function scoreSubsequence(rawText: string, token: string): number | null {
  if (token.length === 0) return 0;
  const lower = rawText.toLowerCase();
  let ti = 0;
  let score = 0;
  let lastMatch = -2;
  let firstMatch = -1;

  for (let i = 0; i < lower.length && ti < token.length; i += 1) {
    if (lower[i] !== token[ti]) continue;
    if (firstMatch === -1) firstMatch = i;
    if (i === lastMatch + 1) {
      score += 18;
    } else if (isBoundary(rawText, i)) {
      score += 14;
    } else {
      score += 4;
    }
    lastMatch = i;
    ti += 1;
  }

  if (ti < token.length) return null;
  const spanPenalty = Math.max(0, lastMatch - firstMatch + 1 - token.length);
  return Math.max(10, score - Math.min(40, spanPenalty));
}

function scoreTokenAgainstRepo(repo: RepositoryEntryData, token: string): number | null {
  const nameLower = repo.name.toLowerCase();
  const displayNameRaw = repo.displayName?.trim() ?? "";
  const displayNameLower = displayNameRaw.toLowerCase();
  const fullNameLower = repo.fullName.toLowerCase();
  const ownerLower = repo.owner.toLowerCase();
  const descLower = repo.description.toLowerCase();
  const hostLower = repo.host.toLowerCase();

  let best: number | null = null;
  const consider = (value: number) => {
    if (best === null || value > best) best = value;
  };

  if (nameLower === token) consider(1000);
  if (displayNameLower.length > 0 && displayNameLower === token) consider(1000);
  if (fullNameLower === token) consider(950);
  if (nameLower.startsWith(token)) consider(680 - Math.min(80, nameLower.length - token.length));
  if (displayNameLower.length > 0 && displayNameLower.startsWith(token)) {
    consider(680 - Math.min(80, displayNameLower.length - token.length));
  }
  if (fullNameLower.startsWith(token)) {
    consider(540 - Math.min(80, fullNameLower.length - token.length));
  }

  const nameSegments = splitSegments(repo.name);
  if (nameSegments.some((segment) => segment === token)) consider(600);
  else if (nameSegments.some((segment) => segment.startsWith(token))) consider(520);

  if (displayNameRaw.length > 0) {
    const displaySegments = splitSegments(displayNameRaw);
    if (displaySegments.some((segment) => segment === token)) consider(600);
    else if (displaySegments.some((segment) => segment.startsWith(token))) consider(520);
  }

  const fullSegments = splitSegments(repo.fullName);
  if (fullSegments.some((segment) => segment === token)) consider(480);
  else if (fullSegments.some((segment) => segment.startsWith(token))) consider(430);

  const nameIdx = nameLower.indexOf(token);
  if (nameIdx !== -1) consider(360 - Math.min(60, nameIdx * 2));

  if (displayNameLower.length > 0) {
    const displayIdx = displayNameLower.indexOf(token);
    if (displayIdx !== -1) consider(360 - Math.min(60, displayIdx * 2));
  }

  const fullIdx = fullNameLower.indexOf(token);
  if (fullIdx !== -1) consider(300 - Math.min(60, fullIdx));

  const ownerIdx = ownerLower.indexOf(token);
  if (ownerIdx !== -1) consider(230 - Math.min(40, ownerIdx));

  const nameSubseq = scoreSubsequence(repo.name, token);
  if (nameSubseq !== null) consider(160 + nameSubseq);

  if (displayNameRaw.length > 0) {
    const displaySubseq = scoreSubsequence(displayNameRaw, token);
    if (displaySubseq !== null) consider(160 + displaySubseq);
  }

  const fullSubseq = scoreSubsequence(repo.fullName, token);
  if (fullSubseq !== null) consider(120 + fullSubseq);

  if (descLower.includes(token)) consider(95);
  if (repo.source === token || hostLower.includes(token)) consider(70);

  return best;
}

function scoreRepositoryMatch(repo: RepositoryEntryData, rawQuery: string): number | null {
  const trimmed = rawQuery.trim().toLowerCase();
  if (trimmed.length === 0) return 0;
  const tokens = trimmed.split(/\s+/u).filter((token) => token.length > 0);
  if (tokens.length === 0) return 0;

  let total = 0;
  for (const token of tokens) {
    const tokenScore = scoreTokenAgainstRepo(repo, token);
    if (tokenScore === null) return null;
    total += tokenScore;
  }

  const fullNameLower = repo.fullName.toLowerCase();
  const nameLower = repo.name.toLowerCase();
  const displayNameLower = (repo.displayName ?? "").trim().toLowerCase();
  if (tokens.length > 1) {
    if (
      nameLower.includes(trimmed) ||
      (displayNameLower.length > 0 && displayNameLower.includes(trimmed))
    ) {
      total += 150;
    } else if (fullNameLower.includes(trimmed)) {
      total += 110;
    }
  }
  if (repo.archived) total -= 40;
  return total;
}

function updatedTimestamp(iso: string | null): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

export function rankRepositoriesLocal(
  repos: readonly RepositoryEntryData[],
  rawQuery: string,
  limit = 1000,
): { readonly items: readonly RepositoryEntryData[]; readonly totalMatched: number } {
  const trimmed = rawQuery.trim();
  const scored: Array<{ readonly repo: RepositoryEntryData; readonly score: number }> = [];

  for (const repo of repos) {
    const score = scoreRepositoryMatch(repo, trimmed);
    if (score === null) continue;
    scored.push({ repo, score });
  }

  scored.sort((left, right) => {
    if (trimmed.length > 0 && right.score !== left.score) {
      return right.score - left.score;
    }
    if (left.repo.archived !== right.repo.archived) {
      return left.repo.archived ? 1 : -1;
    }
    const timeDiff = updatedTimestamp(right.repo.updatedAt) - updatedTimestamp(left.repo.updatedAt);
    if (timeDiff !== 0) return timeDiff;
    return left.repo.fullName.localeCompare(right.repo.fullName);
  });

  const capped = Math.max(1, Math.min(limit, 1000));
  return {
    items: scored.slice(0, capped).map((entry) => entry.repo),
    totalMatched: scored.length,
  };
}
