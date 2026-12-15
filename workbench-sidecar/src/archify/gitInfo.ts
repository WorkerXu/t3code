import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";

import type { ArchifySourceEvidenceRepository } from "./types.ts";

const execFileAsync = promisify(execFile);

export const VIEW_GIT_TIMEOUT_MS = 3_000;
const MAX_GIT_BUFFER_BYTES = 2 * 1024 * 1024;

export type ArchifyGitExecutor = (
  args: readonly string[],
  options: { readonly timeoutMs: number; readonly maxBuffer?: number },
) => Promise<{ readonly stdout: string; readonly stderr: string }>;

export const defaultArchifyGitExecutor: ArchifyGitExecutor = async (args, options) => {
  const result = await execFileAsync("git", [...args], {
    timeout: options.timeoutMs,
    maxBuffer: options.maxBuffer ?? MAX_GIT_BUFFER_BYTES,
    encoding: "utf8",
    windowsHide: true,
  });
  return {
    stdout: typeof result.stdout === "string" ? result.stdout : String(result.stdout ?? ""),
    stderr: typeof result.stderr === "string" ? result.stderr : String(result.stderr ?? ""),
  };
};

export function normalizeGitRemoteUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  // SCP-style SSH URL: git@github.com:owner/repo.git
  const scpMatch = /^(?:[^@\s]+@)?([A-Za-z0-9.-]+):([^/\s].*)$/u.exec(trimmed);
  if (scpMatch && !trimmed.includes("://")) {
    const host = scpMatch[1]!.toLowerCase();
    const repoPath = scpMatch[2]!.replace(/^\/+|\/+$/gu, "").replace(/\.git$/iu, "").toLowerCase();
    return `${host}/${repoPath}`;
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "file:") {
      return `file:${path.resolve(decodeURIComponent(parsed.pathname)).replace(/\.git$/iu, "")}`;
    }
    const host = parsed.hostname.toLowerCase();
    const port =
      parsed.port && parsed.port !== "80" && parsed.port !== "443" && parsed.port !== "22"
        ? `:${parsed.port}`
        : "";
    const repoPath = parsed.pathname.replace(/^\/+|\/+$/gu, "").replace(/\.git$/iu, "").toLowerCase();
    return `${host}${port}/${repoPath}`;
  } catch {
    // Local filesystem path fallback
    if (path.isAbsolute(trimmed)) {
      return `file:${path.resolve(trimmed).replace(/\.git$/iu, "")}`;
    }
    return trimmed.replace(/\/+$/gu, "").replace(/\.git$/iu, "").toLowerCase();
  }
}

export interface WorkspaceGitRepoInfo {
  readonly repoRoot: string | null;
  readonly repoMatched: boolean;
  readonly revisionDrift: boolean;
  readonly headSha: string | null;
  readonly evidenceRevision: string | null;
}

export async function inspectWorkspaceGitRepo(
  dirPath: string,
  evidenceRepository: ArchifySourceEvidenceRepository | null | undefined,
  options: {
    readonly execGit?: ArchifyGitExecutor;
    readonly timeoutMs?: number;
  } = {},
): Promise<WorkspaceGitRepoInfo> {
  const execGit = options.execGit ?? defaultArchifyGitExecutor;
  const timeoutMs = options.timeoutMs ?? VIEW_GIT_TIMEOUT_MS;
  const evidenceRevision = evidenceRepository?.revision?.trim() || null;

  let repoRoot: string | null = null;
  try {
    const { stdout } = await execGit(["-C", dirPath, "rev-parse", "--show-toplevel"], {
      timeoutMs,
    });
    const trimmed = stdout.trim();
    repoRoot = trimmed ? path.resolve(trimmed) : null;
  } catch {
    return {
      repoRoot: null,
      repoMatched: false,
      revisionDrift: false,
      headSha: null,
      evidenceRevision,
    };
  }

  if (!repoRoot) {
    return {
      repoRoot: null,
      repoMatched: false,
      revisionDrift: false,
      headSha: null,
      evidenceRevision,
    };
  }

  const [originUrl, headSha] = await Promise.all([
    execGit(["-C", repoRoot, "remote", "get-url", "origin"], { timeoutMs })
      .then((res) => res.stdout.trim() || null)
      .catch(() => null),
    execGit(["-C", repoRoot, "rev-parse", "HEAD"], { timeoutMs })
      .then((res) => res.stdout.trim() || null)
      .catch(() => null),
  ]);

  let repoMatched = false;
  if (evidenceRepository?.url) {
    const normalizedEvidence = normalizeGitRemoteUrl(evidenceRepository.url);
    if (normalizedEvidence) {
      if (originUrl) {
        const normalizedOrigin = normalizeGitRemoteUrl(originUrl);
        if (normalizedOrigin !== null && normalizedOrigin === normalizedEvidence) {
          repoMatched = true;
        }
      }
      if (!repoMatched && normalizedEvidence.startsWith("file:")) {
        if (normalizedEvidence === `file:${path.resolve(repoRoot)}`) {
          repoMatched = true;
        }
      }
    }
  }

  let revisionDrift = false;
  if (headSha && evidenceRevision) {
    const headLower = headSha.toLowerCase();
    const evLower = evidenceRevision.toLowerCase();
    const matches =
      headLower === evLower ||
      (evLower.length >= 7 && headLower.startsWith(evLower)) ||
      (headLower.length >= 7 && evLower.startsWith(headLower));
    revisionDrift = !matches;
  }

  return {
    repoRoot,
    repoMatched,
    revisionDrift,
    headSha,
    evidenceRevision,
  };
}
