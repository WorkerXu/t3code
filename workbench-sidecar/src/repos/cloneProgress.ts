import type { RepositoryCloneProgress, RepositoryCloneStage } from "./types.ts";

export const CLONE_STAGE_LABELS: Readonly<Record<RepositoryCloneStage, string>> = {
  connecting: "连接仓库",
  counting: "统计对象",
  compressing: "压缩对象",
  receiving: "下载对象",
  resolving: "解析增量",
  updating: "检出文件",
  done: "克隆完成",
};

const STAGE_ORDER: Readonly<Record<RepositoryCloneStage, number>> = {
  connecting: 0,
  counting: 1,
  compressing: 2,
  receiving: 3,
  resolving: 4,
  updating: 5,
  done: 6,
};

const MAX_PENDING_BUFFER_CHARS = 4096;

export interface ParsedGitProgressLine {
  readonly stage: Exclude<RepositoryCloneStage, "connecting" | "done">;
  readonly stagePercent: number | null;
  readonly overallPercent: number;
  readonly transferred: string | null;
  readonly speed: string | null;
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}

function normalizeUnitText(raw: string | undefined): string | null {
  if (!raw) return null;
  const normalized = raw.replace(/\s+/gu, " ").trim();
  return normalized.length > 0 ? normalized : null;
}

export function createInitialCloneProgress(elapsedMs = 0): RepositoryCloneProgress {
  return {
    stage: "connecting",
    stageLabel: CLONE_STAGE_LABELS.connecting,
    stagePercent: null,
    overallPercent: 0,
    transferred: null,
    speed: null,
    elapsedMs: Math.max(0, Math.round(elapsedMs)),
  };
}

export function markCloneProgressDone(
  prev: RepositoryCloneProgress,
  elapsedMs: number,
): RepositoryCloneProgress {
  return {
    stage: "done",
    stageLabel: CLONE_STAGE_LABELS.done,
    stagePercent: 100,
    overallPercent: 100,
    transferred: prev.transferred,
    speed: null,
    elapsedMs: Math.max(0, Math.round(elapsedMs)),
  };
}

export function parseGitProgressLine(rawLine: string): ParsedGitProgressLine | null {
  const line = rawLine
    .trim()
    .replace(/^(?:remote:\s*)+/iu, "")
    .trim();
  if (!line) return null;

  const countingMatch = /^(Enumerating|Counting)\s+objects:\s*(.*)$/iu.exec(line);
  if (countingMatch) {
    const kind = (countingMatch[1] ?? "").toLowerCase();
    const rest = countingMatch[2] ?? "";
    const pctMatch = /(\d{1,3})%/u.exec(rest);
    if (pctMatch) {
      const stagePercent = clampPercent(Number(pctMatch[1]));
      return {
        stage: "counting",
        stagePercent,
        overallPercent: 5 + Math.round((stagePercent / 100) * 5),
        transferred: null,
        speed: null,
      };
    }
    if (/,\s*done\.?$/iu.test(rest)) {
      return {
        stage: "counting",
        stagePercent: 100,
        overallPercent: 10,
        transferred: null,
        speed: null,
      };
    }
    return {
      stage: "counting",
      stagePercent: null,
      overallPercent: kind === "counting" ? 7 : 5,
      transferred: null,
      speed: null,
    };
  }

  const compressingMatch = /^Compressing\s+objects:\s*(\d{1,3})%/iu.exec(line);
  if (compressingMatch) {
    const stagePercent = clampPercent(Number(compressingMatch[1]));
    return {
      stage: "compressing",
      stagePercent,
      overallPercent: 10 + Math.round((stagePercent / 100) * 10),
      transferred: null,
      speed: null,
    };
  }

  const receivingMatch = /^Receiving\s+objects:\s*(\d{1,3})%(.*)$/iu.exec(line);
  if (receivingMatch) {
    const stagePercent = clampPercent(Number(receivingMatch[1]));
    const rest = receivingMatch[2] ?? "";
    const statsMatch =
      /,\s*([0-9]+(?:\.[0-9]+)?\s*(?:bytes|[KMGT]i?B))(?:\s*\|\s*([0-9]+(?:\.[0-9]+)?\s*(?:bytes|[KMGT]i?B)\/s))?/iu.exec(
        rest,
      );
    return {
      stage: "receiving",
      stagePercent,
      overallPercent: 20 + Math.round((stagePercent / 100) * 65),
      transferred: normalizeUnitText(statsMatch?.[1]),
      speed: normalizeUnitText(statsMatch?.[2]),
    };
  }

  const resolvingMatch = /^Resolving\s+deltas:\s*(\d{1,3})%/iu.exec(line);
  if (resolvingMatch) {
    const stagePercent = clampPercent(Number(resolvingMatch[1]));
    return {
      stage: "resolving",
      stagePercent,
      overallPercent: 85 + Math.round((stagePercent / 100) * 10),
      transferred: null,
      speed: null,
    };
  }

  const updatingMatch = /^(?:Updating|Checking out)\s+files:\s*(\d{1,3})%/iu.exec(line);
  if (updatingMatch) {
    const stagePercent = clampPercent(Number(updatingMatch[1]));
    return {
      stage: "updating",
      stagePercent,
      overallPercent: 95 + Math.round((stagePercent / 100) * 4),
      transferred: null,
      speed: null,
    };
  }

  return null;
}

export function mergeGitCloneProgress(
  prev: RepositoryCloneProgress,
  parsed: ParsedGitProgressLine,
  elapsedMs: number,
): RepositoryCloneProgress {
  const safeElapsed = Math.max(0, Math.round(elapsedMs));
  const prevRank = STAGE_ORDER[prev.stage];
  const nextRank = STAGE_ORDER[parsed.stage];

  if (nextRank < prevRank) {
    return { ...prev, elapsedMs: safeElapsed };
  }

  const overallPercent = Math.min(99, Math.max(prev.overallPercent, parsed.overallPercent));

  if (nextRank === prevRank) {
    const stagePercent =
      parsed.stagePercent !== null && prev.stagePercent !== null
        ? Math.max(prev.stagePercent, parsed.stagePercent)
        : (parsed.stagePercent ?? prev.stagePercent);
    return {
      stage: prev.stage,
      stageLabel: prev.stageLabel,
      stagePercent,
      overallPercent,
      transferred: parsed.transferred ?? prev.transferred,
      speed: parsed.stage === "receiving" ? (parsed.speed ?? prev.speed) : null,
      elapsedMs: safeElapsed,
    };
  }

  return {
    stage: parsed.stage,
    stageLabel: CLONE_STAGE_LABELS[parsed.stage],
    stagePercent: parsed.stagePercent,
    overallPercent,
    transferred: parsed.transferred ?? prev.transferred,
    speed: parsed.stage === "receiving" ? parsed.speed : null,
    elapsedMs: safeElapsed,
  };
}

export class GitCloneProgressTracker {
  #current: RepositoryCloneProgress;
  #pending = "";

  constructor(initialElapsedMs = 0) {
    this.#current = createInitialCloneProgress(initialElapsedMs);
  }

  snapshot(elapsedMs: number): RepositoryCloneProgress {
    return {
      ...this.#current,
      elapsedMs: Math.max(0, Math.round(elapsedMs)),
    };
  }

  feed(chunk: string, elapsedMs: number): RepositoryCloneProgress {
    const combined = this.#pending + chunk;
    const segments = combined.split(/[\r\n]/u);
    const tail = segments.pop() ?? "";
    this.#pending =
      tail.length > MAX_PENDING_BUFFER_CHARS ? tail.slice(-MAX_PENDING_BUFFER_CHARS) : tail;

    for (const segment of segments) {
      const parsed = parseGitProgressLine(segment);
      if (parsed) {
        this.#current = mergeGitCloneProgress(this.#current, parsed, elapsedMs);
      }
    }

    if (this.#pending.length > 0) {
      const tentative = parseGitProgressLine(this.#pending);
      if (tentative) {
        this.#current = mergeGitCloneProgress(this.#current, tentative, elapsedMs);
      }
    } else {
      this.#current = { ...this.#current, elapsedMs: Math.max(0, Math.round(elapsedMs)) };
    }

    return this.#current;
  }

  markDone(elapsedMs: number): RepositoryCloneProgress {
    this.#current = markCloneProgressDone(this.#current, elapsedMs);
    this.#pending = "";
    return this.#current;
  }
}
