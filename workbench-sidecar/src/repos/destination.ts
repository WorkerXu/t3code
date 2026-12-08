import { constants as fsConstants } from "node:fs";
import { access, lstat, readdir, stat } from "node:fs/promises";
import path from "node:path";

import { SidecarError } from "../errors.ts";

const PROTECTED_EXACT_DIRS: ReadonlySet<string> = new Set([
  "/",
  "/home",
  "/tmp",
  "/var",
  "/opt",
  "/srv",
]);

const PROTECTED_SYSTEM_PREFIXES: readonly string[] = [
  "/bin",
  "/boot",
  "/dev",
  "/etc",
  "/lib",
  "/lib64",
  "/proc",
  "/run",
  "/sbin",
  "/sys",
  "/usr",
];

function isSameOrInside(parent: string, candidate: string): boolean {
  if (candidate === parent) return true;
  const rel = path.relative(parent, candidate);
  return rel.length > 0 && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function isMissingError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

export function resolveCloneDestination(rawDestination: string, homeDir: string): string {
  const trimmed = rawDestination.trim();
  if (!trimmed || /[\0\r\n]/u.test(trimmed)) {
    throw new SidecarError("invalid_request", "目标目录路径无效。", 400);
  }
  const normalizedHome = path.resolve(homeDir);
  let expanded = trimmed;
  if (trimmed === "~") {
    expanded = normalizedHome;
  } else if (trimmed.startsWith("~/")) {
    expanded = path.join(normalizedHome, trimmed.slice(2));
  }
  if (!path.isAbsolute(expanded)) {
    throw new SidecarError("invalid_request", "克隆目标路径必须是绝对路径。", 400);
  }
  const resolved = path.resolve(expanded);
  if (resolved === "/" || resolved === normalizedHome) {
    throw new SidecarError(
      "invalid_request",
      "不能直接克隆到根目录或用户主目录，请指定子目录。",
      400,
    );
  }
  if (
    PROTECTED_EXACT_DIRS.has(resolved) ||
    PROTECTED_SYSTEM_PREFIXES.some((prefix) => isSameOrInside(prefix, resolved)) ||
    (normalizedHome !== "/root" && isSameOrInside("/root", resolved))
  ) {
    throw new SidecarError("invalid_request", "不能克隆到系统敏感目录，请更换路径。", 400);
  }
  return resolved;
}

export interface InspectedCloneDestination {
  readonly resolvedDest: string;
  readonly destExisted: boolean;
}

export async function inspectCloneDestination(
  rawDestination: string,
  homeDir: string,
): Promise<InspectedCloneDestination> {
  const resolvedDest = resolveCloneDestination(rawDestination, homeDir);

  let destExisted = false;
  try {
    const destStat = await lstat(resolvedDest);
    destExisted = true;
    if (!destStat.isDirectory()) {
      throw new SidecarError("destination_exists", "目标路径已存在同名文件，请更换路径。", 409);
    }
    const existingEntries = await readdir(resolvedDest);
    if (existingEntries.length > 0) {
      throw new SidecarError(
        "destination_exists",
        "目标目录已存在且非空，请更换目录名或直接通过「本地文件夹」添加。",
        409,
      );
    }
    try {
      await access(resolvedDest, fsConstants.W_OK | fsConstants.X_OK);
    } catch {
      throw new SidecarError("destination_not_writable", "目标目录不可写，请更换路径。", 400);
    }
  } catch (error) {
    if (error instanceof SidecarError) throw error;
    if (!isMissingError(error)) {
      throw new SidecarError("destination_error", "无法检查目标克隆目录。", 500);
    }
  }

  if (!destExisted) {
    let cursor = path.dirname(resolvedDest);
    for (;;) {
      try {
        const ancestorStat = await stat(cursor);
        if (!ancestorStat.isDirectory()) {
          throw new SidecarError(
            "destination_error",
            "目标路径的父路径不是目录，请更换路径。",
            400,
          );
        }
        try {
          await access(cursor, fsConstants.W_OK | fsConstants.X_OK);
        } catch {
          throw new SidecarError(
            "destination_not_writable",
            "目标目录的父目录不可写，请更换路径。",
            400,
          );
        }
        break;
      } catch (error) {
        if (error instanceof SidecarError) throw error;
        if (!isMissingError(error)) {
          throw new SidecarError("destination_error", "无法检查目标克隆目录。", 500);
        }
        const next = path.dirname(cursor);
        if (next === cursor) {
          throw new SidecarError("destination_error", "无法检查目标克隆目录。", 500);
        }
        cursor = next;
      }
    }
  }

  return { resolvedDest, destExisted };
}
