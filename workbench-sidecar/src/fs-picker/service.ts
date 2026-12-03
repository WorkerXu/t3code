import type { Dirent, Stats } from "node:fs";
import { access, lstat, mkdir, open, opendir, readdir, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";

import { SidecarError } from "../errors.ts";
import type { Logger } from "../shared/logger.ts";
import {
  expandSearchIntent,
  isBinaryExtension,
  isSensitiveFileName,
  rerankSemanticCandidates,
  scorePathMatch,
  searchFileContentsBounded,
  type ContentCandidateFile,
  type SemanticModelClient,
} from "./semanticSearch.ts";
import type {
  FsEntryKind,
  FsEntryTargetKind,
  FsPickerDeleteDirResponse,
  FsPickerEntry,
  FsPickerListResponse,
  FsPickerMkdirResponse,
  FsPickerPreviewKind,
  FsPickerPreviewResponse,
  FsPickerRoot,
  FsPickerRootsResponse,
  FsPickerSearchInput,
  FsPickerSearchItem,
  FsPickerSearchMode,
  FsPickerSearchResponse,
  FsPickerSortField,
  FsPickerSortOrder,
} from "./types.ts";

const MAX_PATH_LENGTH = 4096;
const MAX_LIST_ENTRIES = 500;
const LARGE_DIR_STAT_CAP = 1000;
const LARGE_DIR_THRESHOLD = 2000;
const LIST_STAT_CONCURRENCY = 32;
const PREVIEW_MAX_BYTES = 16 * 1024;
const PREVIEW_BINARY_CHECK_BYTES = 4 * 1024;
const PREVIEW_CHILD_COUNT_CAP = 200;

const MAX_SEARCH_DEPTH = 7;
const MAX_SEARCH_DIRS = 4000;
const SEARCH_TIME_BUDGET_MS = 2500;
const DEFAULT_SEARCH_LIMIT = 40;
const MAX_SEARCH_LIMIT = 100;
const SEMANTIC_CANDIDATE_LIMIT = 28;
const README_SNIPPET_DIR_CAP = 30;
const README_SNIPPET_READ_BYTES = 4 * 1024;

const DEFAULT_SKIPPED_DIRS: readonly string[] = [
  ".git",
  "node_modules",
  "dist",
  "build",
  ".next",
  ".turbo",
  "target",
  "__pycache__",
  ".venv",
  ".cache",
];

const README_CANDIDATES = ["README.md", "readme.md", "Readme.md", "README.MD"];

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

function isSameOrAncestorPath(candidate: string, descendant: string): boolean {
  if (candidate === descendant) return true;
  const prefix = candidate === path.sep ? path.sep : `${candidate}${path.sep}`;
  return descendant.startsWith(prefix);
}

const NAME_COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

export interface FsPickerServiceOptions {
  readonly homeDir: string;
  readonly modelService?: SemanticModelClient;
  readonly logger?: Logger;
}

export function normalizeUserPath(rawPath: string, homeDir: string): string {
  if (typeof rawPath !== "string" || rawPath.length === 0 || rawPath.length > MAX_PATH_LENGTH) {
    throw new SidecarError("invalid_path", "路径无效", 400);
  }
  if (/[\u0000-\u001f\u007f]/u.test(rawPath)) {
    throw new SidecarError("invalid_path", "路径包含非法字符", 400);
  }
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) {
    throw new SidecarError("invalid_path", "路径不能为空", 400);
  }
  const normalizedHome = path.resolve(homeDir);
  if (trimmed === "~") return normalizedHome;
  if (trimmed.startsWith("~/")) {
    return path.resolve(normalizedHome, trimmed.slice(2));
  }
  if (!path.isAbsolute(trimmed)) {
    throw new SidecarError("invalid_path", "请输入绝对路径", 400);
  }
  return path.resolve(trimmed);
}

function mapFsError(error: unknown, fallbackMessage: string): SidecarError {
  if (error instanceof SidecarError) return error;
  const code = (error as { code?: string } | null)?.code;
  switch (code) {
    case "ENOENT":
      return new SidecarError("not_found", "路径不存在", 404);
    case "EACCES":
    case "EPERM":
      return new SidecarError("permission_denied", "无权限访问该路径", 403);
    case "ENOTDIR":
      return new SidecarError("not_directory", "目标不是目录", 400);
    case "EEXIST":
      return new SidecarError("already_exists", "同名文件或文件夹已存在", 409);
    case "ELOOP":
      return new SidecarError("symlink_loop", "符号链接存在循环引用", 400);
    case "ENAMETOOLONG":
      return new SidecarError("invalid_path", "路径名称过长", 400);
    default:
      return new SidecarError("fs_error", fallbackMessage, 500);
  }
}

function isSpecialFile(info: Stats): boolean {
  return info.isFIFO() || info.isSocket() || info.isCharacterDevice() || info.isBlockDevice();
}

function isEffectiveDirectory(entry: {
  readonly kind: FsEntryKind;
  readonly targetKind: FsEntryTargetKind;
}): boolean {
  return entry.kind === "directory" || entry.targetKind === "directory";
}

function isEffectiveFile(entry: {
  readonly kind: FsEntryKind;
  readonly targetKind: FsEntryTargetKind;
}): boolean {
  return entry.kind === "file" || entry.targetKind === "file";
}

function matchesSearchMode(
  entry: { readonly kind: FsEntryKind; readonly targetKind: FsEntryTargetKind },
  mode: FsPickerSearchMode,
): boolean {
  if (mode === "directory") return isEffectiveDirectory(entry);
  if (mode === "file") return isEffectiveFile(entry);
  return isEffectiveDirectory(entry) || isEffectiveFile(entry);
}

async function checkIsGitRepo(dirPath: string): Promise<boolean> {
  try {
    await access(path.join(dirPath, ".git"));
    return true;
  } catch {
    return false;
  }
}

async function readGitBranchFast(dirPath: string): Promise<string | null> {
  const dotGitPath = path.join(dirPath, ".git");
  let gitDir = dotGitPath;
  try {
    const dotGitStat = await stat(dotGitPath);
    if (dotGitStat.isFile()) {
      const pointer = (await readFile(dotGitPath, "utf8")).trim();
      const match = /^gitdir:\s*(.+)$/imu.exec(pointer);
      if (!match?.[1]) return null;
      const rawTarget = match[1].trim();
      gitDir = path.isAbsolute(rawTarget) ? rawTarget : path.resolve(dirPath, rawTarget);
    } else if (!dotGitStat.isDirectory()) {
      return null;
    }

    const headRaw = (await readFile(path.join(gitDir, "HEAD"), "utf8")).trim();
    if (!headRaw) return null;
    const refMatch = /^ref:\s*(.+)$/iu.exec(headRaw);
    if (refMatch?.[1]) {
      const ref = refMatch[1].trim();
      if (ref.startsWith("refs/heads/")) return ref.slice("refs/heads/".length);
      if (ref.startsWith("refs/tags/")) return ref.slice("refs/tags/".length);
      if (ref.startsWith("refs/")) return ref.slice("refs/".length);
      return ref;
    }
    if (/^[0-9a-f]{7,64}$/iu.test(headRaw)) {
      return headRaw.slice(0, 7);
    }
    return null;
  } catch {
    return null;
  }
}

async function readBoundedTextPreview(filePath: string): Promise<{
  readonly kind: "text" | "binary" | "unreadable";
  readonly text: string | null;
  readonly truncated: boolean;
}> {
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(filePath, "r");
    const info = await handle.stat();
    if (!info.isFile()) {
      return { kind: "unreadable", text: null, truncated: false };
    }
    const readSize = PREVIEW_MAX_BYTES + 1;
    const buffer = Buffer.allocUnsafe(readSize);
    const { bytesRead } = await handle.read(buffer, 0, readSize, 0);
    const checkLen = Math.min(bytesRead, PREVIEW_BINARY_CHECK_BYTES);
    for (let i = 0; i < checkLen; i += 1) {
      if (buffer[i] === 0) {
        return { kind: "binary", text: null, truncated: false };
      }
    }
    const truncated = bytesRead > PREVIEW_MAX_BYTES || info.size > PREVIEW_MAX_BYTES;
    const sliceLen = Math.min(bytesRead, PREVIEW_MAX_BYTES);
    const text = new TextDecoder("utf-8", { fatal: false }).decode(buffer.subarray(0, sliceLen));
    return { kind: "text", text, truncated };
  } catch {
    return { kind: "unreadable", text: null, truncated: false };
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function readReadmeSnippet(
  dirPath: string,
  terms: readonly string[],
): Promise<{ readonly snippet: string; readonly matchedTerms: number } | null> {
  const lowerTerms = terms.map((t) => t.toLowerCase()).filter((t) => t.length >= 2);
  for (const name of README_CANDIDATES) {
    const candidatePath = path.join(dirPath, name);
    let handle: Awaited<ReturnType<typeof open>> | null = null;
    try {
      handle = await open(candidatePath, "r");
      const info = await handle.stat();
      if (!info.isFile() || info.size <= 0) continue;
      const readLen = Math.min(info.size, README_SNIPPET_READ_BYTES);
      const buffer = Buffer.allocUnsafe(readLen);
      const { bytesRead } = await handle.read(buffer, 0, readLen, 0);
      let hasNul = false;
      for (let i = 0; i < bytesRead; i += 1) {
        if (buffer[i] === 0) {
          hasNul = true;
          break;
        }
      }
      if (hasNul) continue;
      const text = buffer.subarray(0, bytesRead).toString("utf8");
      const lines = text
        .split(/\r?\n/u)
        .map((line) => line.replace(/^#+\s*/u, "").trim())
        .filter((line) => line.length > 0 && !line.startsWith("![") && !line.startsWith("---"));
      if (lines.length === 0) return null;

      let bestLine = lines[0] ?? "";
      let bestHits = 0;
      for (const line of lines) {
        const lower = line.toLowerCase();
        let hits = 0;
        for (const term of lowerTerms) {
          if (lower.includes(term)) hits += 1;
        }
        if (hits > bestHits) {
          bestHits = hits;
          bestLine = line;
        }
      }
      const trimmed = bestLine.length > 140 ? `${bestLine.slice(0, 139)}…` : bestLine;
      return { snippet: trimmed, matchedTerms: bestHits };
    } catch {
      continue;
    } finally {
      await handle?.close().catch(() => undefined);
    }
  }
  return null;
}

function compareEntries(
  a: FsPickerEntry,
  b: FsPickerEntry,
  sort: FsPickerSortField,
  order: FsPickerSortOrder,
): number {
  const aDir = isEffectiveDirectory(a);
  const bDir = isEffectiveDirectory(b);
  if (aDir !== bDir) return aDir ? -1 : 1;

  let cmp = 0;
  if (sort === "mtime") {
    cmp = a.mtimeMs - b.mtimeMs;
  } else if (sort === "size") {
    cmp = a.size - b.size;
  } else {
    cmp = NAME_COLLATOR.compare(a.name, b.name);
    if (cmp === 0) cmp = a.name.localeCompare(b.name);
  }

  if (cmp === 0 && sort !== "name") {
    cmp = NAME_COLLATOR.compare(a.name, b.name);
    return cmp;
  }
  return order === "desc" ? -cmp : cmp;
}

async function statEntry(
  parentDir: string,
  name: string,
): Promise<Omit<FsPickerEntry, "isGitRepo"> | null> {
  const fullPath = path.join(parentDir, name);
  try {
    const linkInfo = await lstat(fullPath);
    let kind: FsEntryKind;
    let targetKind: FsEntryTargetKind;
    let size = linkInfo.size;
    let mtimeMs = linkInfo.mtimeMs;

    if (linkInfo.isSymbolicLink()) {
      kind = "symlink";
      try {
        const targetInfo = await stat(fullPath);
        if (targetInfo.isDirectory()) {
          targetKind = "directory";
          size = 0;
        } else if (targetInfo.isFile()) {
          targetKind = "file";
          size = targetInfo.size;
        } else {
          targetKind = "unknown";
        }
        mtimeMs = targetInfo.mtimeMs;
      } catch {
        targetKind = "unknown";
        size = 0;
      }
    } else if (linkInfo.isDirectory()) {
      kind = "directory";
      targetKind = "directory";
      size = 0;
    } else if (linkInfo.isFile()) {
      kind = "file";
      targetKind = "file";
    } else {
      kind = "file";
      targetKind = "unknown";
      size = 0;
    }

    const extension =
      kind === "directory" || targetKind === "directory" ? "" : path.extname(name).toLowerCase();

    return {
      name,
      path: fullPath,
      kind,
      targetKind,
      isHidden: name.startsWith("."),
      size,
      mtimeMs,
      extension,
    };
  } catch {
    return null;
  }
}

async function mapConcurrent<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let index = 0;
  const worker = async () => {
    while (index < items.length) {
      const current = index;
      index += 1;
      const item = items[current];
      if (item === undefined) return;
      results[current] = await fn(item);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(concurrency, Math.max(1, items.length)) }, () => worker()),
  );
  return results;
}

interface WalkedEntry {
  readonly path: string;
  readonly relativePath: string;
  readonly name: string;
  readonly kind: FsEntryKind;
  readonly targetKind: FsEntryTargetKind;
  readonly size: number;
  readonly mtimeMs: number;
  readonly extension: string;
  readonly depth: number;
}

interface WalkResult {
  readonly entries: readonly WalkedEntry[];
  readonly candidateFiles: readonly ContentCandidateFile[];
  readonly dirChildrenNames: ReadonlyMap<string, readonly string[]>;
  readonly truncated: boolean;
}

function buildSkipPolicy(resolvedRoot: string): {
  readonly skippedDirs: ReadonlySet<string>;
  readonly allowT3Worktrees: boolean;
} {
  const rootSegments = new Set(resolvedRoot.split(path.sep).filter(Boolean));
  const skippedDirs = new Set<string>();
  for (const dirName of DEFAULT_SKIPPED_DIRS) {
    if (!rootSegments.has(dirName)) {
      skippedDirs.add(dirName);
    }
  }
  const normalizedPosix = resolvedRoot.split(path.sep).join("/");
  const allowT3Worktrees =
    normalizedPosix.includes("/.t3/worktrees") || normalizedPosix.endsWith("/.t3");
  return { skippedDirs, allowT3Worktrees };
}

async function walkBounded(input: {
  readonly rootDir: string;
  readonly includeHidden: boolean;
  readonly skippedDirs: ReadonlySet<string>;
  readonly allowT3Worktrees: boolean;
  readonly deadlineAt: number;
  readonly signal?: AbortSignal;
}): Promise<WalkResult> {
  const entries: WalkedEntry[] = [];
  const candidateFiles: ContentCandidateFile[] = [];
  const dirChildrenNames = new Map<string, string[]>();
  let truncated = false;
  let dirsVisited = 0;

  interface QueueNode {
    readonly dirPath: string;
    readonly relPrefix: string;
    readonly depth: number;
    readonly parentName: string;
  }

  const queue: QueueNode[] = [
    {
      dirPath: input.rootDir,
      relPrefix: "",
      depth: 0,
      parentName: path.basename(input.rootDir),
    },
  ];
  let head = 0;

  while (head < queue.length) {
    if (input.signal?.aborted) {
      throw input.signal.reason ?? new DOMException("Aborted", "AbortError");
    }
    if (Date.now() >= input.deadlineAt || dirsVisited >= MAX_SEARCH_DIRS) {
      truncated = true;
      break;
    }

    const current = queue[head];
    head += 1;
    if (!current) break;
    dirsVisited += 1;

    let dirents: Dirent[];
    try {
      dirents = await readdir(current.dirPath, { withFileTypes: true });
    } catch {
      continue;
    }

    const childNames: string[] = [];

    for (const dirent of dirents) {
      if (input.signal?.aborted) {
        throw input.signal.reason ?? new DOMException("Aborted", "AbortError");
      }
      const name = dirent.name;
      if (!input.includeHidden && name.startsWith(".")) continue;

      const isDirLike = dirent.isDirectory();
      const isFileLike = dirent.isFile();
      const isSym = dirent.isSymbolicLink();
      if (!isDirLike && !isFileLike && !isSym) continue;

      if (isDirLike) {
        if (input.skippedDirs.has(name)) continue;
        if (!input.allowT3Worktrees && current.parentName === ".t3" && name === "worktrees") {
          continue;
        }
      }

      const fullPath = path.join(current.dirPath, name);
      const relativePath = current.relPrefix ? `${current.relPrefix}/${name}` : name;
      childNames.push(name);

      let kind: FsEntryKind = isDirLike ? "directory" : isSym ? "symlink" : "file";
      let targetKind: FsEntryTargetKind = isDirLike ? "directory" : isFileLike ? "file" : "unknown";
      let size = 0;
      let mtimeMs = 0;

      if (isSym) {
        try {
          const targetInfo = await stat(fullPath);
          if (targetInfo.isDirectory()) {
            targetKind = "directory";
          } else if (targetInfo.isFile()) {
            targetKind = "file";
            size = targetInfo.size;
          }
          mtimeMs = targetInfo.mtimeMs;
        } catch {
          targetKind = "unknown";
        }
      } else {
        try {
          const info = await lstat(fullPath);
          size = isDirLike ? 0 : info.size;
          mtimeMs = info.mtimeMs;
        } catch {
          continue;
        }
      }

      const extension =
        kind === "directory" || targetKind === "directory" ? "" : path.extname(name).toLowerCase();

      entries.push({
        path: fullPath,
        relativePath,
        name,
        kind,
        targetKind,
        size,
        mtimeMs,
        extension,
        depth: current.depth + 1,
      });

      if (kind === "file" && candidateFiles.length < 2000) {
        if (!isSensitiveFileName(name) && !isBinaryExtension(extension)) {
          candidateFiles.push({
            path: fullPath,
            relativePath,
            name,
            size,
            extension,
          });
        }
      }

      // Do not recurse into symlinks to avoid cycles.
      if (kind === "directory" && current.depth + 1 < MAX_SEARCH_DEPTH) {
        queue.push({
          dirPath: fullPath,
          relPrefix: relativePath,
          depth: current.depth + 1,
          parentName: name,
        });
      }
    }

    if (current.dirPath !== input.rootDir && childNames.length > 0) {
      dirChildrenNames.set(current.dirPath, childNames);
    }
  }

  return { entries, candidateFiles, dirChildrenNames, truncated };
}

export class FsPickerService {
  readonly #homeDir: string;
  readonly #modelService: SemanticModelClient | undefined;
  readonly #logger: Logger | undefined;

  constructor(options: FsPickerServiceOptions) {
    this.#homeDir = path.resolve(options.homeDir);
    this.#modelService = options.modelService;
    this.#logger = options.logger;
  }

  async roots(projectCwd?: string): Promise<FsPickerRootsResponse> {
    const candidates: Array<FsPickerRoot> = [];

    if (projectCwd && projectCwd.trim().length > 0) {
      try {
        const resolvedProject = normalizeUserPath(projectCwd, this.#homeDir);
        candidates.push({ id: "project", label: "当前项目", path: resolvedProject });
      } catch {
        // Ignore invalid optional projectCwd.
      }
    }

    candidates.push(
      { id: "home", label: "主目录", path: this.#homeDir },
      { id: "desktop", label: "桌面", path: path.join(this.#homeDir, "Desktop") },
      { id: "downloads", label: "下载", path: path.join(this.#homeDir, "Downloads") },
      { id: "documents", label: "文稿", path: path.join(this.#homeDir, "Documents") },
    );

    const roots: FsPickerRoot[] = [];
    const seenPaths = new Set<string>();
    for (const candidate of candidates) {
      if (seenPaths.has(candidate.path)) continue;
      try {
        const info = await stat(candidate.path);
        if (!info.isDirectory()) continue;
        seenPaths.add(candidate.path);
        roots.push(candidate);
      } catch {
        // Skip directories that do not exist or cannot be accessed.
      }
    }

    return {
      roots,
      homeDir: this.#homeDir,
      sep: path.sep,
    };
  }

  async list(input: {
    readonly dir?: string;
    readonly showHidden?: boolean;
    readonly sort?: FsPickerSortField;
    readonly order?: FsPickerSortOrder;
  }): Promise<FsPickerListResponse> {
    const resolvedDir =
      input.dir && input.dir.trim().length > 0
        ? normalizeUserPath(input.dir, this.#homeDir)
        : this.#homeDir;
    const showHidden = input.showHidden === true;
    const sort: FsPickerSortField =
      input.sort === "mtime" || input.sort === "size" ? input.sort : "name";
    const order: FsPickerSortOrder = input.order === "desc" ? "desc" : "asc";

    let dirStat: Stats;
    try {
      dirStat = await stat(resolvedDir);
    } catch (error) {
      throw mapFsError(error, "无法读取目录");
    }
    if (!dirStat.isDirectory()) {
      throw new SidecarError("not_directory", "目标不是目录", 400);
    }

    let dirents: Dirent[];
    try {
      dirents = await readdir(resolvedDir, { withFileTypes: true });
    } catch (error) {
      throw mapFsError(error, "无法读取目录内容");
    }

    const visibleDirents = showHidden
      ? dirents
      : dirents.filter((dirent) => !dirent.name.startsWith("."));

    const totalCount = visibleDirents.length;
    const truncated = totalCount > MAX_LIST_ENTRIES;

    let toStat = visibleDirents;
    if (visibleDirents.length > LARGE_DIR_THRESHOLD) {
      toStat = [...visibleDirents]
        .sort((a, b) => {
          const aDir = a.isDirectory() ? 0 : 1;
          const bDir = b.isDirectory() ? 0 : 1;
          if (aDir !== bDir) return aDir - bDir;
          return NAME_COLLATOR.compare(a.name, b.name);
        })
        .slice(0, LARGE_DIR_STAT_CAP);
    }

    const statted = (
      await mapConcurrent(toStat, LIST_STAT_CONCURRENCY, (dirent) =>
        statEntry(resolvedDir, dirent.name),
      )
    ).filter((entry): entry is Omit<FsPickerEntry, "isGitRepo"> => entry !== null);

    const provisional: FsPickerEntry[] = statted.map((entry) => ({
      ...entry,
      isGitRepo: false,
    }));
    provisional.sort((a, b) => compareEntries(a, b, sort, order));
    const sliced = provisional.slice(0, MAX_LIST_ENTRIES);

    const entries = await mapConcurrent(sliced, LIST_STAT_CONCURRENCY, async (entry) => {
      if (!isEffectiveDirectory(entry)) return entry;
      const isGitRepo = await checkIsGitRepo(entry.path);
      return isGitRepo ? { ...entry, isGitRepo: true } : entry;
    });

    const parentCandidate = path.dirname(resolvedDir);
    const parentDir = parentCandidate !== resolvedDir ? parentCandidate : null;

    return {
      dir: resolvedDir,
      parentDir,
      entries,
      totalCount,
      truncated,
    };
  }

  async preview(rawPath: string): Promise<FsPickerPreviewResponse> {
    const targetPath = normalizeUserPath(rawPath, this.#homeDir);
    const name = path.basename(targetPath) || targetPath;

    let linkInfo: Stats;
    try {
      linkInfo = await lstat(targetPath);
    } catch (error) {
      throw mapFsError(error, "无法读取预览信息");
    }

    let kind: FsEntryKind;
    let targetKind: FsEntryTargetKind;
    let size = linkInfo.size;
    let mtimeMs = linkInfo.mtimeMs;

    if (linkInfo.isSymbolicLink()) {
      kind = "symlink";
      try {
        const targetInfo = await stat(targetPath);
        if (isSpecialFile(targetInfo)) {
          return {
            path: targetPath,
            name,
            kind,
            targetKind: "unknown",
            size: 0,
            mtimeMs: targetInfo.mtimeMs,
            isGitRepo: false,
            gitBranch: null,
            childCount: null,
            childCountMore: false,
            previewKind: "unreadable",
            previewText: null,
            truncated: false,
          };
        }
        if (targetInfo.isDirectory()) {
          targetKind = "directory";
          size = 0;
        } else if (targetInfo.isFile()) {
          targetKind = "file";
          size = targetInfo.size;
        } else {
          targetKind = "unknown";
        }
        mtimeMs = targetInfo.mtimeMs;
      } catch {
        return {
          path: targetPath,
          name,
          kind,
          targetKind: "unknown",
          size: 0,
          mtimeMs,
          isGitRepo: false,
          gitBranch: null,
          childCount: null,
          childCountMore: false,
          previewKind: "unreadable",
          previewText: null,
          truncated: false,
        };
      }
    } else if (isSpecialFile(linkInfo)) {
      return {
        path: targetPath,
        name,
        kind: "file",
        targetKind: "unknown",
        size: 0,
        mtimeMs,
        isGitRepo: false,
        gitBranch: null,
        childCount: null,
        childCountMore: false,
        previewKind: "unreadable",
        previewText: null,
        truncated: false,
      };
    } else if (linkInfo.isDirectory()) {
      kind = "directory";
      targetKind = "directory";
      size = 0;
    } else if (linkInfo.isFile()) {
      kind = "file";
      targetKind = "file";
    } else {
      return {
        path: targetPath,
        name,
        kind: "file",
        targetKind: "unknown",
        size: 0,
        mtimeMs,
        isGitRepo: false,
        gitBranch: null,
        childCount: null,
        childCountMore: false,
        previewKind: "unreadable",
        previewText: null,
        truncated: false,
      };
    }

    if (targetKind === "directory") {
      const isGitRepo = await checkIsGitRepo(targetPath);
      const gitBranch = isGitRepo ? await readGitBranchFast(targetPath) : null;

      let childCount: number | null = 0;
      let childCountMore = false;
      let readmeName: string | null = null;
      try {
        const dirHandle = await opendir(targetPath);
        let count = 0;
        try {
          for await (const dirent of dirHandle) {
            if (readmeName === null && README_CANDIDATES.includes(dirent.name)) {
              readmeName = dirent.name;
            }
            count += 1;
            if (count > PREVIEW_CHILD_COUNT_CAP) {
              childCount = PREVIEW_CHILD_COUNT_CAP;
              childCountMore = true;
              break;
            }
          }
          if (!childCountMore) childCount = count;
        } finally {
          await dirHandle.close().catch(() => undefined);
        }
      } catch {
        childCount = null;
      }

      if (readmeName === null) {
        for (const candidate of README_CANDIDATES) {
          try {
            const candidateStat = await stat(path.join(targetPath, candidate));
            if (candidateStat.isFile()) {
              readmeName = candidate;
              break;
            }
          } catch {
            // Try next README candidate.
          }
        }
      }

      let previewKind: FsPickerPreviewKind = childCount === null ? "unreadable" : "directory";
      let previewText: string | null = null;
      let truncated = false;

      if (readmeName !== null) {
        const readmePreview = await readBoundedTextPreview(path.join(targetPath, readmeName));
        if (readmePreview.kind === "text") {
          previewKind = "readme";
          previewText = readmePreview.text;
          truncated = readmePreview.truncated;
        }
      }

      return {
        path: targetPath,
        name,
        kind,
        targetKind,
        size: 0,
        mtimeMs,
        isGitRepo,
        gitBranch,
        childCount,
        childCountMore,
        previewKind,
        previewText,
        truncated,
      };
    }

    const filePreview = await readBoundedTextPreview(targetPath);
    return {
      path: targetPath,
      name,
      kind,
      targetKind,
      size,
      mtimeMs,
      isGitRepo: false,
      gitBranch: null,
      childCount: null,
      childCountMore: false,
      previewKind: filePreview.kind,
      previewText: filePreview.text,
      truncated: filePreview.truncated,
    };
  }

  async search(input: FsPickerSearchInput): Promise<FsPickerSearchResponse> {
    const startedAt = Date.now();
    const resolvedRoot = normalizeUserPath(input.rootDir, this.#homeDir);
    if (resolvedRoot === path.parse(resolvedRoot).root) {
      throw new SidecarError("invalid_root", "请先进入具体目录再搜索", 400);
    }

    let rootStat: Stats;
    try {
      rootStat = await stat(resolvedRoot);
    } catch (error) {
      throw mapFsError(error, "无法访问搜索目录");
    }
    if (!rootStat.isDirectory()) {
      throw new SidecarError("not_directory", "搜索路径不是目录", 400);
    }

    const query = input.query.trim();
    const semantic = input.semantic === true;
    const includeHidden = input.includeHidden === true;
    const mode: FsPickerSearchMode =
      input.mode === "directory" || input.mode === "file" ? input.mode : "both";
    const limit = Math.max(
      1,
      Math.min(
        MAX_SEARCH_LIMIT,
        typeof input.limit === "number" && Number.isFinite(input.limit)
          ? Math.trunc(input.limit)
          : DEFAULT_SEARCH_LIMIT,
      ),
    );

    if (query.length === 0) {
      return {
        items: [],
        truncated: false,
        durationMs: 0,
        semantic,
        degraded: false,
      };
    }

    const { skippedDirs, allowT3Worktrees } = buildSkipPolicy(resolvedRoot);

    if (!semantic) {
      const deadlineAt = Date.now() + SEARCH_TIME_BUDGET_MS;
      const walked = await walkBounded({
        rootDir: resolvedRoot,
        includeHidden,
        skippedDirs,
        allowT3Worktrees,
        deadlineAt,
        ...(input.signal ? { signal: input.signal } : {}),
      });

      const scored: Array<{ readonly entry: WalkedEntry; readonly score: number }> = [];
      for (const entry of walked.entries) {
        if (!matchesSearchMode(entry, mode)) continue;
        const score = scorePathMatch(entry.name, entry.relativePath, query);
        if (score > 0) {
          scored.push({ entry, score });
        }
      }

      scored.sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        if (a.entry.depth !== b.entry.depth) return a.entry.depth - b.entry.depth;
        const aDir = isEffectiveDirectory(a.entry) ? 0 : 1;
        const bDir = isEffectiveDirectory(b.entry) ? 0 : 1;
        if (aDir !== bDir) return aDir - bDir;
        return NAME_COLLATOR.compare(a.entry.name, b.entry.name);
      });

      const truncated = walked.truncated || scored.length > limit;
      const top = scored.slice(0, limit);
      const items = await mapConcurrent(top, LIST_STAT_CONCURRENCY, async ({ entry, score }) => {
        const isGitRepo = isEffectiveDirectory(entry) ? await checkIsGitRepo(entry.path) : false;
        const item: FsPickerSearchItem = {
          path: entry.path,
          relativePath: entry.relativePath,
          name: entry.name,
          kind: entry.kind,
          targetKind: entry.targetKind,
          isGitRepo,
          size: entry.size,
          mtimeMs: entry.mtimeMs,
          score,
        };
        return item;
      });

      return {
        items,
        truncated,
        durationMs: Math.max(0, Date.now() - startedAt),
        semantic: false,
        degraded: false,
      };
    }

    // Tier-1 lightweight semantic search: Step A (intent expansion)
    const { expansion, degraded } = await expandSearchIntent({
      query,
      mode,
      ...(this.#modelService ? { model: this.#modelService } : {}),
      ...(this.#logger ? { logger: this.#logger } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
    });

    // Step B: bounded local recall
    const recallDeadlineAt = Date.now() + SEARCH_TIME_BUDGET_MS;
    const walked = await walkBounded({
      rootDir: resolvedRoot,
      includeHidden,
      skippedDirs,
      allowT3Worktrees,
      deadlineAt: recallDeadlineAt,
      ...(input.signal ? { signal: input.signal } : {}),
    });

    const entryByPath = new Map<string, WalkedEntry>();
    for (const entry of walked.entries) {
      entryByPath.set(entry.path, entry);
    }

    const extensionSet = new Set(expansion.extensions);
    const candidateMap = new Map<
      string,
      {
        readonly entry: WalkedEntry;
        score: number;
        snippet: string | null;
      }
    >();

    const upsertCandidate = (entry: WalkedEntry, deltaScore: number, snippet: string | null) => {
      const existing = candidateMap.get(entry.path);
      if (existing) {
        existing.score += deltaScore;
        if (!existing.snippet && snippet) existing.snippet = snippet;
      } else {
        candidateMap.set(entry.path, { entry, score: deltaScore, snippet });
      }
    };

    const allNameTerms = [query, ...expansion.nameTerms];
    const lowerNameTerms = expansion.nameTerms.map((t) => t.toLowerCase());

    for (const entry of walked.entries) {
      if (!matchesSearchMode(entry, mode)) continue;

      let bestScore = scorePathMatch(entry.name, entry.relativePath, query);
      let termHits = bestScore > 0 ? 1 : 0;

      for (const term of expansion.nameTerms) {
        const s = scorePathMatch(entry.name, entry.relativePath, term);
        if (s > 0) {
          termHits += 1;
          const weighted = Math.round(s * 0.88);
          if (weighted > bestScore) bestScore = weighted;
        }
      }

      let childBonus = 0;
      let childSnippet: string | null = null;
      if (isEffectiveDirectory(entry)) {
        const children = walked.dirChildrenNames.get(entry.path);
        if (children && children.length > 0) {
          const matchedChildren: string[] = [];
          for (const childName of children) {
            const lowerChild = childName.toLowerCase();
            if (
              lowerChild.includes(query.toLowerCase()) ||
              lowerNameTerms.some((term) => term.length >= 2 && lowerChild.includes(term))
            ) {
              matchedChildren.push(childName);
              if (matchedChildren.length >= 3) break;
            }
          }
          if (matchedChildren.length > 0) {
            childBonus = 220 + matchedChildren.length * 40;
            childSnippet = `含 ${matchedChildren.join("、")}`;
          }
        }
      }

      const extBonus =
        !isEffectiveDirectory(entry) && extensionSet.size > 0 && extensionSet.has(entry.extension)
          ? 70
          : 0;

      const totalScore =
        bestScore + (termHits > 1 ? Math.min(200, (termHits - 1) * 55) : 0) + childBonus + extBonus;
      if (totalScore > 0 && (bestScore > 0 || childBonus > 0)) {
        upsertCandidate(entry, totalScore, childSnippet);
      }
    }

    // Content recall (bounded git grep or direct FS scan)
    const contentTerms: string[] = [];
    const seenContentTerm = new Set<string>();
    for (const term of [...expansion.contentTerms, ...allNameTerms]) {
      const key = term.trim().toLowerCase();
      if (key.length < 2 || seenContentTerm.has(key)) continue;
      seenContentTerm.add(key);
      contentTerms.push(term.trim());
      if (contentTerms.length >= 12) break;
    }

    const contentHits = await searchFileContentsBounded({
      rootDir: resolvedRoot,
      terms: contentTerms,
      includeHidden,
      skippedDirs,
      allowT3Worktrees,
      candidateFiles: walked.candidateFiles,
      ...(input.signal ? { signal: input.signal } : {}),
      deadlineAt: recallDeadlineAt,
    });

    for (const [filePath, hit] of contentHits) {
      const fileEntry = entryByPath.get(filePath);
      const contentScore = 420 + Math.min(260, hit.matchedTerms * 95);
      if (fileEntry && matchesSearchMode(fileEntry, mode)) {
        const extBonus = extensionSet.size > 0 && extensionSet.has(fileEntry.extension) ? 60 : 0;
        upsertCandidate(fileEntry, contentScore + extBonus, hit.snippet);
      }
      if (mode === "directory" || mode === "both") {
        const parentDir = path.dirname(filePath);
        const dirEntry = entryByPath.get(parentDir);
        if (dirEntry && matchesSearchMode(dirEntry, mode)) {
          const fileName = path.basename(filePath);
          const dirBoost = mode === "directory" ? contentScore : Math.round(contentScore * 0.6);
          upsertCandidate(dirEntry, dirBoost, `${fileName}: ${hit.snippet}`);
        }
      }
    }

    // Check README first paragraph for top directory entries when searching directories
    if ((mode === "directory" || mode === "both") && Date.now() < recallDeadlineAt) {
      const dirsToCheck = walked.entries
        .filter((entry) => isEffectiveDirectory(entry) && entry.depth <= 3)
        .slice(0, README_SNIPPET_DIR_CAP);
      const readmeTerms = [...expansion.nameTerms, ...expansion.contentTerms, query];
      await mapConcurrent(dirsToCheck, 8, async (dirEntry) => {
        if (input.signal?.aborted || Date.now() >= recallDeadlineAt) return;
        const readmeHit = await readReadmeSnippet(dirEntry.path, readmeTerms);
        if (readmeHit && readmeHit.matchedTerms > 0) {
          upsertCandidate(
            dirEntry,
            340 + Math.min(220, readmeHit.matchedTerms * 80),
            readmeHit.snippet,
          );
        }
      });
    }

    const recalled = [...candidateMap.values()].sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (a.entry.depth !== b.entry.depth) return a.entry.depth - b.entry.depth;
      return NAME_COLLATOR.compare(a.entry.name, b.entry.name);
    });

    const shortlist = recalled.slice(0, SEMANTIC_CANDIDATE_LIMIT);

    // Step C: optional fast semantic rerank
    let orderedCandidates: Array<{
      readonly entry: WalkedEntry;
      readonly score: number;
      readonly snippet: string | null;
      readonly reason: string | null;
    }> = shortlist.map((item) => ({ ...item, reason: null }));

    if (!degraded && shortlist.length > 1 && this.#modelService && !input.signal?.aborted) {
      const reranked = await rerankSemanticCandidates({
        query,
        mode,
        candidates: shortlist.map((item) => ({
          relativePath: item.entry.relativePath,
          isDirectory: isEffectiveDirectory(item.entry),
          snippet: item.snippet,
        })),
        model: this.#modelService,
        ...(this.#logger ? { logger: this.#logger } : {}),
        ...(input.signal ? { signal: input.signal } : {}),
      });

      if (reranked !== null) {
        const promoted: typeof orderedCandidates = [];
        const rest: typeof orderedCandidates = [];
        const rankedPairs = [...reranked.entries()].sort((a, b) => a[1].rank - b[1].rank);
        for (const [idx, info] of rankedPairs) {
          const cand = shortlist[idx];
          if (!cand) continue;
          promoted.push({
            entry: cand.entry,
            score: 10_000 - info.rank * 100 + Math.min(99, Math.round(cand.score / 20)),
            snippet: cand.snippet,
            reason: info.reason || null,
          });
        }
        for (let i = 0; i < shortlist.length; i += 1) {
          if (reranked.has(i)) continue;
          const cand = shortlist[i];
          if (!cand) continue;
          rest.push({
            entry: cand.entry,
            score: cand.score,
            snippet: cand.snippet,
            reason: null,
          });
        }
        orderedCandidates = [...promoted, ...rest];
      }
    }

    const truncated = walked.truncated || recalled.length > limit;
    const top = orderedCandidates.slice(0, limit);
    const items = await mapConcurrent(top, LIST_STAT_CONCURRENCY, async (item) => {
      const isGitRepo = isEffectiveDirectory(item.entry)
        ? await checkIsGitRepo(item.entry.path)
        : false;
      const result: FsPickerSearchItem = {
        path: item.entry.path,
        relativePath: item.entry.relativePath,
        name: item.entry.name,
        kind: item.entry.kind,
        targetKind: item.entry.targetKind,
        isGitRepo,
        size: item.entry.size,
        mtimeMs: item.entry.mtimeMs,
        score: item.score,
        ...(item.snippet ? { snippet: item.snippet } : {}),
        ...(item.reason ? { reason: item.reason } : {}),
      };
      return result;
    });

    return {
      items,
      truncated,
      durationMs: Math.max(0, Date.now() - startedAt),
      semantic: true,
      degraded,
      ...(degraded ? { degradedReason: "按名称匹配" } : {}),
    };
  }

  async mkdir(input: {
    readonly parentDir: string;
    readonly name: string;
  }): Promise<FsPickerMkdirResponse> {
    const resolvedParent = normalizeUserPath(input.parentDir, this.#homeDir);
    let parentStat: Stats;
    try {
      parentStat = await stat(resolvedParent);
    } catch (error) {
      throw mapFsError(error, "父目录不存在");
    }
    if (!parentStat.isDirectory()) {
      throw new SidecarError("not_directory", "父路径不是目录", 400);
    }

    const rawName = input.name;
    if (
      typeof rawName !== "string" ||
      rawName.trim().length === 0 ||
      rawName.length > 255 ||
      rawName === "." ||
      rawName === ".." ||
      rawName.includes("/") ||
      rawName.includes("\\") ||
      /[\u0000-\u001f\u007f]/u.test(rawName)
    ) {
      throw new SidecarError("invalid_name", "文件夹名称不合法", 400);
    }

    const name = rawName.trim();
    if (name === "." || name === "..") {
      throw new SidecarError("invalid_name", "文件夹名称不合法", 400);
    }

    const targetPath = path.join(resolvedParent, name);
    if (path.dirname(targetPath) !== resolvedParent || path.basename(targetPath) !== name) {
      throw new SidecarError("invalid_name", "文件夹名称不合法", 400);
    }

    let exists = false;
    try {
      await lstat(targetPath);
      exists = true;
    } catch {
      exists = false;
    }
    if (exists) {
      throw new SidecarError("already_exists", "同名文件或文件夹已存在", 409);
    }

    try {
      await mkdir(targetPath);
    } catch (error) {
      throw mapFsError(error, "创建文件夹失败");
    }

    const created = await statEntry(resolvedParent, name);
    if (!created) {
      throw new SidecarError("fs_error", "创建文件夹失败", 500);
    }

    return {
      entry: {
        ...created,
        isGitRepo: false,
      },
    };
  }

  async deleteDirectory(input: {
    readonly path: string;
    readonly projectCwd?: string;
  }): Promise<FsPickerDeleteDirResponse> {
    const targetPath = normalizeUserPath(input.path, this.#homeDir);
    const rootPath = path.parse(targetPath).root;
    const parentDir = path.dirname(targetPath);

    if (
      targetPath === rootPath ||
      parentDir === targetPath ||
      isSameOrAncestorPath(targetPath, this.#homeDir) ||
      PROTECTED_SYSTEM_DIRS.has(targetPath)
    ) {
      throw new SidecarError("protected_path", "不能删除受保护的系统目录或主目录", 403);
    }

    for (const sub of PROTECTED_HOME_SUBDIRS) {
      if (targetPath === path.join(this.#homeDir, sub)) {
        throw new SidecarError("protected_path", "不能删除受保护的配置目录", 403);
      }
    }

    const t3UserdataDir = path.join(this.#homeDir, ".t3", "userdata");
    if (
      isSameOrAncestorPath(targetPath, t3UserdataDir) ||
      isSameOrAncestorPath(t3UserdataDir, targetPath)
    ) {
      throw new SidecarError("protected_path", "不能删除受保护的数据目录", 403);
    }

    if (input.projectCwd && input.projectCwd.trim().length > 0) {
      let resolvedProject: string | null = null;
      try {
        resolvedProject = normalizeUserPath(input.projectCwd, this.#homeDir);
      } catch {
        resolvedProject = null;
      }
      if (resolvedProject && isSameOrAncestorPath(targetPath, resolvedProject)) {
        throw new SidecarError("protected_path", "不能删除当前项目目录或其上级目录", 403);
      }
    }

    let linkInfo: Stats;
    try {
      linkInfo = await lstat(targetPath);
    } catch (error) {
      throw mapFsError(error, "目标目录不存在");
    }

    if (linkInfo.isSymbolicLink()) {
      throw new SidecarError("symlink_not_supported", "暂不支持删除符号链接", 400);
    }
    if (!linkInfo.isDirectory()) {
      throw new SidecarError("not_directory", "仅支持删除文件夹", 400);
    }

    try {
      await rm(targetPath, { recursive: true, force: false });
    } catch (error) {
      throw mapFsError(error, "删除文件夹失败");
    }

    return {
      deletedPath: targetPath,
      parentDir,
    };
  }
}
