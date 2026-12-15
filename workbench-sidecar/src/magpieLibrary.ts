import { SidecarError } from "./errors.ts";
import { isRecord } from "./util.ts";
import type { MagpieLibrarySnapshot } from "./skills/targets.ts";

function isLocalSource(source: string): boolean {
  const trimmed = source.trim();
  return trimmed.startsWith("/") || trimmed.startsWith("~") || /^[A-Za-z]:/u.test(trimmed);
}

function liveSkillRepo(entry: Readonly<Record<string, unknown>>): string | null {
  if (typeof entry.repo === "string" && entry.repo.trim().length > 0) return entry.repo;
  const source = entry.source;
  if (typeof source !== "string" || source.trim().length === 0 || isLocalSource(source)) {
    return null;
  }
  if (typeof entry.kind === "string" && entry.kind !== "github" && entry.kind !== "repo") {
    return null;
  }
  return source;
}

/**
 * Live rows stay authoritative; the disk manifest only supplies the
 * case-sensitive `{ kind, repo, path }` source metadata by skill name.
 */
export function mergeMagpieLibrary(
  live: Readonly<Record<string, unknown>>,
  disk: Readonly<Record<string, unknown>> | null,
): Readonly<Record<string, unknown>> {
  if (disk === null) return live;
  const liveSkills = Array.isArray(live.skills) ? live.skills : null;
  if (liveSkills === null) return live;
  const diskSkills = Array.isArray(disk.skills) ? disk.skills.filter(isRecord) : [];
  return {
    ...live,
    ...(live.instructions === undefined && isRecord(disk.instructions)
      ? { instructions: disk.instructions }
      : {}),
    skills: liveSkills.map((liveSkill) => {
      if (!isRecord(liveSkill) || typeof liveSkill.name !== "string") return liveSkill;
      if (isRecord(liveSkill.source)) return liveSkill;
      const repo = liveSkillRepo(liveSkill);
      if (repo === null) return liveSkill;
      const diskSkill = diskSkills.find((candidate) => candidate.name === liveSkill.name);
      if (diskSkill === undefined || !isRecord(diskSkill.source)) return liveSkill;
      return { ...liveSkill, source: { ...diskSkill.source, repo } };
    }),
  };
}

/**
 * Write authorization cannot use a stale disk copy. Magpie must answer
 * `GET /api/library` cleanly; only then may the manifest enrich the live rows.
 */
export async function readStrictMagpieLibrarySnapshot(input: {
  readonly readLive: () => Promise<unknown>;
  readonly readDisk: () => Promise<MagpieLibrarySnapshot>;
}): Promise<MagpieLibrarySnapshot> {
  let live: unknown;
  try {
    live = await input.readLive();
  } catch (error) {
    if (error instanceof SidecarError) throw error;
    throw new SidecarError(
      "magpie_unreachable",
      "Could not reach Magpie to verify its skill library.",
      502,
    );
  }
  if (!isRecord(live)) {
    throw new SidecarError(
      "magpie_invalid_response",
      "Magpie did not return a usable skill library.",
      502,
    );
  }
  // Write authorization needs to know both the existing skills and whether the
  // library is shared. A partial 200 (`{}`) must never read as "no skills".
  if (!Array.isArray(live.skills) || typeof live.sharedSkills !== "boolean") {
    throw new SidecarError(
      "magpie_invalid_response",
      "Magpie's skill library response is incomplete.",
      502,
    );
  }
  const disk = await input.readDisk();
  if (disk.kind === "invalid") return disk;
  return {
    kind: "ok",
    library: mergeMagpieLibrary(live, disk.kind === "ok" ? disk.library : null),
  };
}
