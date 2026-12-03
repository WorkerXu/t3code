/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom macOS-style file picker helpers */
import type {
  FsPickerEntryData,
  FsPickerMode,
  FsPickerSearchItemData,
  FsPickerSortField,
  FsPickerSortOrder,
} from "./api";

const RECENT_STORAGE_KEY = "t3code.macPicker.recentPaths.v1";
const MAX_RECENT_PATHS = 5;

const PROTECTED_SYSTEM_DIRS = new Set([
  "/bin",
  "/boot",
  "/dev",
  "/etc",
  "/home",
  "/lib",
  "/lib64",
  "/mnt",
  "/opt",
  "/proc",
  "/root",
  "/run",
  "/sbin",
  "/srv",
  "/sys",
  "/tmp",
  "/usr",
  "/var",
]);

const PROTECTED_HOME_SUBDIRS = new Set([
  ".t3",
  ".ssh",
  ".gnupg",
  ".config",
  ".hindsight",
  ".local",
]);

export interface PickerSelectionEntry {
  readonly name: string;
  readonly path: string;
  readonly kind: "directory" | "file" | "symlink";
  readonly targetKind: "directory" | "file" | "unknown";
  readonly isGitRepo: boolean;
}

export interface BreadcrumbSegment {
  readonly label: string;
  readonly path: string;
}

export function isDirectoryLike(entry: {
  readonly kind: "directory" | "file" | "symlink";
  readonly targetKind: "directory" | "file" | "unknown";
}): boolean {
  return entry.kind === "directory" || entry.targetKind === "directory";
}

function isFileLike(entry: {
  readonly kind: "directory" | "file" | "symlink";
  readonly targetKind: "directory" | "file" | "unknown";
}): boolean {
  return entry.kind === "file" || entry.targetKind === "file";
}

export function isEntrySelectable(
  entry: {
    readonly kind: "directory" | "file" | "symlink";
    readonly targetKind: "directory" | "file" | "unknown";
  },
  mode: FsPickerMode,
): boolean {
  if (mode === "directory") return isDirectoryLike(entry);
  if (mode === "file") return isFileLike(entry);
  return isDirectoryLike(entry) || isFileLike(entry);
}

export function normalizeDisplayPath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed === "/") return trimmed;
  return trimmed.replace(/\/+$/u, "");
}

export function pathBasename(targetPath: string): string {
  const normalized = normalizeDisplayPath(targetPath);
  if (!normalized || normalized === "/") return "/";
  const idx = normalized.lastIndexOf("/");
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

export function pathParent(targetPath: string): string | null {
  const normalized = normalizeDisplayPath(targetPath);
  if (!normalized || normalized === "/") return null;
  const idx = normalized.lastIndexOf("/");
  if (idx <= 0) return "/";
  return normalized.slice(0, idx);
}

export function isSameOrDescendantPath(candidate: string, ancestor: string): boolean {
  const normCandidate = normalizeDisplayPath(candidate);
  const normAncestor = normalizeDisplayPath(ancestor);
  if (!normCandidate || !normAncestor) return false;
  if (normCandidate === normAncestor) return true;
  if (normAncestor === "/") return normCandidate.startsWith("/");
  return normCandidate.startsWith(`${normAncestor}/`);
}

export function canDeleteDirectoryPath(
  targetPath: string,
  options: {
    readonly homeDir?: string | undefined;
    readonly projectCwd?: string | null | undefined;
  },
): boolean {
  const normalized = normalizeDisplayPath(targetPath);
  if (!normalized || normalized === "/") return false;
  if (PROTECTED_SYSTEM_DIRS.has(normalized)) return false;

  const normalizedHome = options.homeDir ? normalizeDisplayPath(options.homeDir) : "";
  if (normalizedHome) {
    if (isSameOrDescendantPath(normalizedHome, normalized)) return false;
    for (const sub of PROTECTED_HOME_SUBDIRS) {
      if (normalized === `${normalizedHome}/${sub}`) return false;
    }
    const t3Userdata = `${normalizedHome}/.t3/userdata`;
    if (
      isSameOrDescendantPath(normalized, t3Userdata) ||
      isSameOrDescendantPath(t3Userdata, normalized)
    ) {
      return false;
    }
  }

  const normalizedProject = options.projectCwd ? normalizeDisplayPath(options.projectCwd) : "";
  if (normalizedProject && isSameOrDescendantPath(normalizedProject, normalized)) {
    return false;
  }

  return true;
}

export function buildBreadcrumbs(targetPath: string, homeDir: string): BreadcrumbSegment[] {
  const normalized = normalizeDisplayPath(targetPath);
  if (!normalized) return [];
  if (normalized === "/") {
    return [{ label: "/", path: "/" }];
  }

  const normalizedHome = normalizeDisplayPath(homeDir);
  if (
    normalizedHome.length > 1 &&
    (normalized === normalizedHome || normalized.startsWith(`${normalizedHome}/`))
  ) {
    const rest = normalized.slice(normalizedHome.length).replace(/^\/+/u, "");
    const segments: BreadcrumbSegment[] = [{ label: "~", path: normalizedHome }];
    if (rest.length > 0) {
      let acc = normalizedHome;
      for (const part of rest.split("/")) {
        if (!part) continue;
        acc = `${acc}/${part}`;
        segments.push({ label: part, path: acc });
      }
    }
    return segments;
  }

  const parts = normalized.split("/").filter(Boolean);
  const segments: BreadcrumbSegment[] = [{ label: "/", path: "/" }];
  let acc = "";
  for (const part of parts) {
    acc = `${acc}/${part}`;
    segments.push({ label: part, path: acc });
  }
  return segments;
}

export function buildInitialColumnPaths(targetDir: string, homeDir: string): string[] {
  const normalized = normalizeDisplayPath(targetDir);
  if (!normalized) return [];
  const normalizedHome = normalizeDisplayPath(homeDir);
  if (normalized === normalizedHome || normalized === "/") {
    return [normalized];
  }
  if (normalizedHome.length > 1 && normalized.startsWith(`${normalizedHome}/`)) {
    const rel = normalized
      .slice(normalizedHome.length + 1)
      .split("/")
      .filter(Boolean);
    const chain = [normalizedHome];
    let acc = normalizedHome;
    for (const part of rel) {
      acc = `${acc}/${part}`;
      chain.push(acc);
    }
    return chain.length > 4 ? chain.slice(chain.length - 4) : chain;
  }
  const parent = pathParent(normalized);
  return parent && parent !== normalized ? [parent, normalized] : [normalized];
}

export function directoryEntryFromPath(dirPath: string): PickerSelectionEntry {
  return {
    name: pathBasename(dirPath),
    path: dirPath,
    kind: "directory",
    targetKind: "directory",
    isGitRepo: false,
  };
}

export function selectionFromEntry(
  entry: FsPickerEntryData | FsPickerSearchItemData,
): PickerSelectionEntry {
  return {
    name: entry.name,
    path: entry.path,
    kind: entry.kind,
    targetKind: entry.targetKind,
    isGitRepo: entry.isGitRepo,
  };
}

export function readRecentPaths(): string[] {
  try {
    const raw = window.localStorage.getItem(RECENT_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: string[] = [];
    const seen = new Set<string>();
    for (const item of parsed) {
      if (typeof item !== "string") continue;
      const normalized = normalizeDisplayPath(item);
      if (!normalized || seen.has(normalized)) continue;
      seen.add(normalized);
      out.push(normalized);
      if (out.length >= MAX_RECENT_PATHS) break;
    }
    return out;
  } catch {
    return [];
  }
}

export function recordRecentPath(targetPath: string): string[] {
  const normalized = normalizeDisplayPath(targetPath);
  if (!normalized) return readRecentPaths();
  const next = [normalized, ...readRecentPaths().filter((p) => p !== normalized)].slice(
    0,
    MAX_RECENT_PATHS,
  );
  try {
    window.localStorage.setItem(RECENT_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage quota or private mode failures.
  }
  return next;
}

export function removeRecentPathsUnder(deletedPath: string): string[] {
  const normalized = normalizeDisplayPath(deletedPath);
  if (!normalized) return readRecentPaths();
  const next = readRecentPaths().filter((p) => !isSameOrDescendantPath(p, normalized));
  try {
    window.localStorage.setItem(RECENT_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage quota or private mode failures.
  }
  return next;
}

export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "--";
  if (bytes < 1024) return `${String(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb < 10 ? kb.toFixed(1) : String(Math.round(kb))} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb < 10 ? mb.toFixed(1) : String(Math.round(mb))} MB`;
  const gb = mb / 1024;
  return `${gb.toFixed(1)} GB`;
}

export function formatMtimeShort(mtimeMs: number): string {
  if (!Number.isFinite(mtimeMs) || mtimeMs <= 0) return "--";
  const date = new Date(mtimeMs);
  const year = String(date.getFullYear());
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  return `${year}-${month}-${day} ${hours}:${minutes}`;
}

export function formatEntryKindLabel(input: {
  readonly kind: "directory" | "file" | "symlink";
  readonly targetKind: "directory" | "file" | "unknown";
  readonly isGitRepo: boolean;
  readonly name: string;
}): string {
  if (isDirectoryLike(input)) {
    return input.isGitRepo ? "Git 仓库" : "文件夹";
  }
  if (input.kind === "symlink" && input.targetKind === "unknown") {
    return "失效链接";
  }
  const dotIdx = input.name.lastIndexOf(".");
  if (dotIdx > 0 && dotIdx < input.name.length - 1) {
    return `${input.name.slice(dotIdx + 1).toUpperCase()} 文件`;
  }
  return "文件";
}

export function nextSortState(
  currentField: FsPickerSortField,
  currentOrder: FsPickerSortOrder,
  clickedField: FsPickerSortField,
): { readonly sort: FsPickerSortField; readonly order: FsPickerSortOrder } {
  if (currentField === clickedField) {
    return { sort: clickedField, order: currentOrder === "asc" ? "desc" : "asc" };
  }
  return {
    sort: clickedField,
    order: clickedField === "name" ? "asc" : "desc",
  };
}
