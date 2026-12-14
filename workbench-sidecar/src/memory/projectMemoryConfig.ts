import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { SidecarError } from "../errors.ts";
import { isRecord } from "../util.ts";
import type { HindsightClient } from "./hindsightClient.ts";

const BANK_ID_MAX_LEN = 128;

export function expandHomeDir(inputPath: string, homeDir: string): string {
  const expanded =
    inputPath === "~" || inputPath.startsWith("~/")
      ? path.join(homeDir, inputPath.slice(1))
      : inputPath;
  const resolved = path.resolve(expanded);
  return resolved === path.sep ? resolved : resolved.replace(/\/+$/u, "");
}

export function isWithinDir(target: string, base: string): boolean {
  return target === base || target.startsWith(base + path.sep);
}

export function normalizeAbsoluteWorkspaceRoot(raw: string, homeDir: string): string {
  const trimmed = raw.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/u.test(trimmed)) {
    throw new SidecarError("invalid_request", '"workspaceRoot" must be a valid path.', 400);
  }
  const expanded =
    trimmed === "~" || trimmed.startsWith("~/") ? path.join(homeDir, trimmed.slice(1)) : trimmed;
  if (!path.isAbsolute(expanded)) {
    throw new SidecarError("invalid_request", '"workspaceRoot" must be an absolute path.', 400);
  }
  const normalized = path.resolve(expanded).replace(/\/+$/u, "") || path.sep;
  if (normalized === path.sep || normalized === homeDir) {
    throw new SidecarError(
      "invalid_request",
      '"workspaceRoot" cannot be the filesystem root or home directory.',
      400,
    );
  }
  return normalized;
}

export function validateBankId(raw: string): string {
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > BANK_ID_MAX_LEN ||
    /[\u0000-\u001f\u007f\s/\\?#%]/u.test(trimmed)
  ) {
    throw new SidecarError(
      "invalid_request",
      "记忆库名称无效：不能为空、不能包含空白字符或 / \\ ? # %，长度不超过 128。",
      400,
    );
  }
  return trimmed;
}

export function isScratchWorkspace(
  workspaceRoot: string,
  homeDir: string,
  t3StateDir: string,
): boolean {
  const scratchRoots = [
    path.resolve(homeDir, ".t3", "scratch"),
    path.resolve(t3StateDir, "scratch"),
  ];
  return scratchRoots.some((root) => isWithinDir(workspaceRoot, root));
}

export function readConfigObject(configPath: string): Record<string, unknown> {
  if (!existsSync(configPath)) return {};
  let rawText: string;
  try {
    rawText = readFileSync(configPath, "utf8");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new SidecarError("hindsight_config_error", `无法读取 Hindsight 配置：${message}`, 500);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new SidecarError(
      "hindsight_config_error",
      "~/.hindsight/coding-agent.json 不是合法的 JSON，请先修复该文件。",
      500,
    );
  }
  if (!isRecord(parsed)) {
    throw new SidecarError(
      "hindsight_config_error",
      "~/.hindsight/coding-agent.json 顶层必须是 JSON 对象。",
      500,
    );
  }
  return { ...parsed };
}

export function readStringMap(raw: unknown): Record<string, string> {
  const result: Record<string, string> = {};
  if (!isRecord(raw)) return result;
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === "string" && v.trim().length > 0) {
      result[k] = v.trim();
    }
  }
  return result;
}

export function findMappedEntry(
  mapPathToBank: Record<string, string>,
  targetPath: string,
  homeDir: string,
): { readonly key: string; readonly bankId: string } | null {
  for (const [key, value] of Object.entries(mapPathToBank)) {
    if (expandHomeDir(key, homeDir) === targetPath) {
      return { key, bankId: value };
    }
  }
  return null;
}

export function findLongestPrefixMappedBank(
  mapPathToBank: Record<string, string>,
  targetPath: string,
  homeDir: string,
): string | null {
  let best: { readonly len: number; readonly bankId: string } | null = null;
  for (const [key, value] of Object.entries(mapPathToBank)) {
    const base = expandHomeDir(key, homeDir);
    if (isWithinDir(targetPath, base) && (!best || base.length > best.len)) {
      best = { len: base.length, bankId: value };
    }
  }
  return best?.bankId ?? null;
}

export function resolveWorkspaceBankId(options: {
  readonly workspaceRoot: string;
  readonly rawConfig: Record<string, unknown>;
  readonly homeDir: string;
  readonly hindsight?: HindsightClient | null;
}): string | null {
  const normalizedRoot = normalizeAbsoluteWorkspaceRoot(options.workspaceRoot, options.homeDir);
  const mapPathToBank = readStringMap(options.rawConfig.mapPathToBank);
  const mapped = findLongestPrefixMappedBank(mapPathToBank, normalizedRoot, options.homeDir);
  if (mapped) return mapped;
  return options.hindsight?.resolveBankForCwd(normalizedRoot) ?? null;
}
