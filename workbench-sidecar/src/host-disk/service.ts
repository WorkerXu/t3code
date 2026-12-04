import fs from "node:fs/promises";
import path from "node:path";

export interface HostDiskSnapshot {
  readonly freeBytes: number | null;
  readonly totalBytes: number | null;
  readonly sampledAt: number;
}

export interface StatFsLike {
  readonly bavail: number | bigint;
  readonly blocks: number | bigint;
  readonly bsize: number | bigint;
}

export type StatFsFn = (targetPath: string) => Promise<StatFsLike>;

export interface HostDiskServiceOptions {
  readonly t3StateDir: string;
  readonly homeDir?: string;
  readonly ttlMs?: number;
  readonly now?: () => number;
  readonly statfs?: StatFsFn;
}

export interface HostDiskServiceLike {
  getDisk(): Promise<HostDiskSnapshot>;
}

interface VolumeReading {
  readonly freeBytes: number;
  readonly totalBytes: number;
}

const DEFAULT_TTL_MS = 10_000;

function normalizePath(raw: string | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  const stripped = trimmed.replace(/\/+$/u, "");
  return stripped.length === 0 ? "/" : stripped;
}

function dedupePaths(
  candidates: readonly (string | null)[],
  excluded?: ReadonlySet<string>,
): string[] {
  const seen = new Set<string>(excluded);
  const result: string[] = [];
  for (const candidate of candidates) {
    if (candidate === null || seen.has(candidate)) continue;
    seen.add(candidate);
    result.push(candidate);
  }
  return result;
}

function toVolumeReading(stats: StatFsLike | null): VolumeReading | null {
  if (stats === null) return null;
  const bsize = Number(stats.bsize);
  const bavail = Number(stats.bavail);
  const blocks = Number(stats.blocks);
  if (
    !Number.isFinite(bsize) ||
    !Number.isFinite(bavail) ||
    !Number.isFinite(blocks) ||
    bsize <= 0 ||
    blocks <= 0 ||
    bavail < 0
  ) {
    return null;
  }
  const totalBytes = blocks * bsize;
  const freeBytes = bavail * bsize;
  if (
    !Number.isFinite(totalBytes) ||
    !Number.isFinite(freeBytes) ||
    totalBytes <= 0 ||
    freeBytes < 0
  ) {
    return null;
  }
  return {
    freeBytes: Math.min(freeBytes, totalBytes),
    totalBytes,
  };
}

function pickMostPressuredVolume(volumes: readonly (VolumeReading | null)[]): VolumeReading | null {
  let chosen: VolumeReading | null = null;
  for (const volume of volumes) {
    if (volume === null) continue;
    if (chosen === null) {
      chosen = volume;
      continue;
    }
    const candidateRatio = volume.freeBytes / volume.totalBytes;
    const chosenRatio = chosen.freeBytes / chosen.totalBytes;
    if (
      candidateRatio < chosenRatio ||
      (candidateRatio === chosenRatio && volume.freeBytes < chosen.freeBytes)
    ) {
      chosen = volume;
    }
  }
  return chosen;
}

export class HostDiskService implements HostDiskServiceLike {
  readonly #primaryDirs: readonly string[];
  readonly #fallbackDirs: readonly string[];
  readonly #ttlMs: number;
  readonly #now: () => number;
  readonly #statfs: StatFsFn;
  #cached: { readonly snapshot: HostDiskSnapshot; readonly expiresAt: number } | null = null;
  #inflight: Promise<HostDiskSnapshot> | null = null;

  constructor(options: HostDiskServiceOptions) {
    const stateDir = normalizePath(options.t3StateDir);
    const worktreesDir =
      stateDir === null ? null : normalizePath(path.join(path.dirname(stateDir), "worktrees"));
    this.#primaryDirs = dedupePaths([stateDir, worktreesDir]);
    this.#fallbackDirs = dedupePaths(
      [normalizePath(options.homeDir), "/"],
      new Set(this.#primaryDirs),
    );
    this.#ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.#now = options.now ?? Date.now;
    this.#statfs = options.statfs ?? ((targetPath) => fs.statfs(targetPath));
  }

  async getDisk(): Promise<HostDiskSnapshot> {
    const currentNow = this.#now();
    if (this.#cached !== null && currentNow < this.#cached.expiresAt) {
      return this.#cached.snapshot;
    }
    if (this.#inflight !== null) {
      return this.#inflight;
    }
    const pending = this.#sample()
      .then((snapshot) => {
        this.#cached = {
          snapshot,
          expiresAt: this.#now() + this.#ttlMs,
        };
        return snapshot;
      })
      .finally(() => {
        if (this.#inflight === pending) {
          this.#inflight = null;
        }
      });
    this.#inflight = pending;
    return pending;
  }

  async #readPath(targetPath: string): Promise<VolumeReading | null> {
    try {
      const stats = await this.#statfs(targetPath);
      return toVolumeReading(stats);
    } catch {
      return null;
    }
  }

  async #sample(): Promise<HostDiskSnapshot> {
    const primaryReadings = await Promise.all(this.#primaryDirs.map((dir) => this.#readPath(dir)));
    let chosen = pickMostPressuredVolume(primaryReadings);
    if (chosen === null) {
      for (const fallbackDir of this.#fallbackDirs) {
        const reading = await this.#readPath(fallbackDir);
        if (reading !== null) {
          chosen = reading;
          break;
        }
      }
    }
    return {
      freeBytes: chosen?.freeBytes ?? null,
      totalBytes: chosen?.totalBytes ?? null,
      sampledAt: this.#now(),
    };
  }
}
