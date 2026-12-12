import { createHash, randomBytes } from "node:crypto";
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  stat,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";

import { SidecarError } from "../errors.ts";
import { extractGeminiText } from "../shared/geminiClient.ts";
import type { Logger } from "../shared/logger.ts";
import type { ModelService } from "../shared/modelService.ts";
import { isPredominantlyChinese } from "../tools/skillDetails.ts";
import { isRecord } from "../util.ts";
import {
  INSTRUCTION_FILE_NAMES,
  type InstructionFileEntry,
  type InstructionFileName,
  type InstructionFilesInspectResponse,
  type InstructionFilesScanResponse,
  type InstructionFilesSymlinkInput,
  type InstructionFilesTarget,
  type InstructionFilesUnlinkInput,
  type InstructionFilesWriteInput,
  type InstructionFileTranslateInput,
  type InstructionFileTranslateResponse,
  type InstructionMarkdownCandidate,
  type InstructionMarkdownListResponse,
  type InstructionScannedFile,
} from "./types.ts";

const MAX_PATH_LENGTH = 4096;
const MAX_FILE_BYTES = 512 * 1024;
const MTIME_TOLERANCE_MS = 1;
const MAX_SCAN_SUBDIRS = 64;
const MAX_MD_DEPTH = 4;
const MAX_MD_DIRS = 400;
const MAX_MD_FILES = 200;
const MAX_TRANSLATE_MARKDOWN_CHARS = 64 * 1024;
const MAX_TRANSLATION_CACHE = 120;
const TRANSLATION_CACHE_FILE = "instruction-file-translations.json";
const INSTRUCTION_TRANSLATION_SYSTEM_PROMPT =
  "你是一位专业的技术文档翻译助手。请将用户提供的 AGENTS.md / CLAUDE.md / GEMINI.md 规则文档完整翻译为自然流畅的简体中文。严格保留所有 Markdown 结构（标题、列表、表格、链接、引用）、@文件引用（如 @AGENTS.md）、代码块（围栏代码块内的代码不要翻译）、行内代码、CLI 命令、文件路径、环境变量和专有标识符。只输出翻译后的 Markdown 内容，不要添加额外说明或外层代码围栏。";
const MARKDOWN_EXT_PATTERN = /\.(?:md|markdown)$/iu;
const SCAN_SKIP_DIRS: ReadonlySet<string> = new Set([
  "node_modules",
  "dist",
  "build",
  "target",
  "__pycache__",
  ".venv",
  ".cache",
  ".next",
  ".turbo",
  "coverage",
  "vendor",
  "Pods",
]);

const ALLOWED_NAME_SET: ReadonlySet<string> = new Set(INSTRUCTION_FILE_NAMES);

const PROTECTED_SYSTEM_DIRS: ReadonlySet<string> = new Set([
  "/",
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

const SENSITIVE_HOME_SUBDIRS: readonly string[] = [
  ".ssh",
  ".gnupg",
  ".hindsight",
  ".local",
  ".config",
  ".cache",
  ".npm",
  ".pnpm-store",
  path.join(".t3", "userdata"),
  path.join(".t3", "runtime"),
  path.join(".t3", "bin"),
];

interface TranslationCacheEntry {
  readonly translated: string;
  readonly updatedAt: string;
}

interface StoredTranslationCache {
  readonly version: 1;
  readonly entries: Record<string, TranslationCacheEntry>;
}

export interface InstructionFilesServiceOptions {
  readonly homeDir: string;
  readonly workbenchDataDir?: string;
  readonly modelService?: Pick<ModelService, "generateContent">;
  readonly logger?: Pick<Logger, "info" | "warn">;
  readonly now?: () => number;
}

function sha256Short(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 24);
}

function isSameOrWithin(ancestor: string, target: string): boolean {
  if (ancestor === target) return true;
  const prefix = ancestor === path.sep ? path.sep : `${ancestor}${path.sep}`;
  return target.startsWith(prefix);
}

function normalizeAbsolutePath(rawPath: string, homeDir: string): string {
  if (typeof rawPath !== "string" || rawPath.length === 0 || rawPath.length > MAX_PATH_LENGTH) {
    throw new SidecarError("invalid_path", "目录路径无效。", 400);
  }
  if (/[\u0000-\u001f\u007f]/u.test(rawPath)) {
    throw new SidecarError("invalid_path", "目录路径包含非法字符。", 400);
  }
  const trimmed = rawPath.trim();
  if (!trimmed) {
    throw new SidecarError("invalid_path", "目录路径不能为空。", 400);
  }
  const expanded =
    trimmed === "~"
      ? homeDir
      : trimmed.startsWith("~/")
        ? path.join(homeDir, trimmed.slice(2))
        : trimmed;
  if (!path.isAbsolute(expanded)) {
    throw new SidecarError("invalid_path", "目录路径必须为绝对路径。", 400);
  }
  return path.resolve(expanded);
}

function isProtectedOrSensitiveDir(resolvedDir: string, realHomeDir: string): boolean {
  if (PROTECTED_SYSTEM_DIRS.has(resolvedDir)) {
    return true;
  }
  if (!isSameOrWithin(realHomeDir, resolvedDir)) {
    return true;
  }
  for (const rel of SENSITIVE_HOME_SUBDIRS) {
    const blocked = path.join(realHomeDir, rel);
    if (isSameOrWithin(blocked, resolvedDir)) {
      return true;
    }
  }
  return false;
}

function isErrno(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === code
  );
}

function hasAgentsIncludeDirective(name: InstructionFileName, content: string): boolean {
  if (name === "AGENTS.md") return false;
  return /^\s*@(?:\.\/)?AGENTS\.md\s*$/mu.test(content);
}

function effectiveMtimeMs(entry: InstructionFileEntry): number | null {
  if (entry.kind === "missing") return null;
  if (entry.kind === "symlink") return entry.targetMtimeMs;
  return entry.mtimeMs;
}

export function parseInstructionFileName(raw: unknown): InstructionFileName {
  if (typeof raw === "string" && ALLOWED_NAME_SET.has(raw)) {
    return raw as InstructionFileName;
  }
  throw new SidecarError("invalid_file", "仅支持操作 AGENTS.md、CLAUDE.md 或 GEMINI.md。", 400);
}

export class InstructionFilesService {
  readonly #homeDir: string;
  readonly #workbenchDataDir: string | null;
  readonly #modelService: Pick<ModelService, "generateContent"> | null;
  readonly #logger: Pick<Logger, "info" | "warn"> | null;
  readonly #now: () => number;
  #translationCache: Record<string, TranslationCacheEntry> = {};
  #translationCacheLoaded = false;

  constructor(options: InstructionFilesServiceOptions) {
    this.#homeDir = path.resolve(options.homeDir);
    this.#workbenchDataDir = options.workbenchDataDir
      ? path.resolve(options.workbenchDataDir)
      : null;
    this.#modelService = options.modelService ?? null;
    this.#logger = options.logger ?? null;
    this.#now = options.now ?? Date.now;
  }

  async #realHomeDir(): Promise<string> {
    try {
      return await realpath(this.#homeDir);
    } catch {
      return this.#homeDir;
    }
  }

  async #resolveDirectoryScope(rawDir: string | undefined): Promise<{
    readonly dir: string;
    readonly resolvedDir: string;
  }> {
    if (!rawDir) {
      throw new SidecarError("invalid_request", "缺少目标目录参数 dir。", 400);
    }
    const normalized = normalizeAbsolutePath(rawDir, this.#homeDir);
    const realHome = await this.#realHomeDir();

    let realDir: string;
    try {
      realDir = await realpath(normalized);
    } catch (error) {
      if (isErrno(error, "ENOENT")) {
        throw new SidecarError("dir_not_found", "目标目录不存在。", 404);
      }
      throw new SidecarError("invalid_path", "无法访问目标目录。", 400);
    }

    let dirStats;
    try {
      dirStats = await stat(realDir);
    } catch {
      throw new SidecarError("dir_not_found", "目标目录不存在。", 404);
    }
    if (!dirStats.isDirectory()) {
      throw new SidecarError("invalid_path", "目标路径不是目录。", 400);
    }
    if (isProtectedOrSensitiveDir(realDir, realHome)) {
      throw new SidecarError("forbidden_path", "目标目录不在允许的规则文件范围内。", 403);
    }

    return { dir: normalized, resolvedDir: realDir };
  }

  #globalFilePath(name: InstructionFileName): string {
    switch (name) {
      case "AGENTS.md":
        return path.join(this.#homeDir, ".codex", "AGENTS.md");
      case "CLAUDE.md":
        return path.join(this.#homeDir, ".claude", "CLAUDE.md");
      case "GEMINI.md":
        return path.join(this.#homeDir, ".gemini", "GEMINI.md");
    }
  }

  async #resolveTargetPaths(target: InstructionFilesTarget): Promise<{
    readonly dir: string | null;
    readonly resolvedDir: string | null;
    readonly realHome: string;
    readonly paths: Readonly<Record<InstructionFileName, string>>;
  }> {
    const realHome = await this.#realHomeDir();
    if (target.scope === "global") {
      return {
        dir: null,
        resolvedDir: null,
        realHome,
        paths: {
          "AGENTS.md": this.#globalFilePath("AGENTS.md"),
          "CLAUDE.md": this.#globalFilePath("CLAUDE.md"),
          "GEMINI.md": this.#globalFilePath("GEMINI.md"),
        },
      };
    }

    const { dir, resolvedDir } = await this.#resolveDirectoryScope(target.dir);
    return {
      dir,
      resolvedDir,
      realHome,
      paths: {
        "AGENTS.md": path.join(dir, "AGENTS.md"),
        "CLAUDE.md": path.join(dir, "CLAUDE.md"),
        "GEMINI.md": path.join(dir, "GEMINI.md"),
      },
    };
  }

  #isAllowedSymlinkTarget(realTarget: string, realHome: string): boolean {
    const base = path.basename(realTarget);
    if (!ALLOWED_NAME_SET.has(base)) {
      return false;
    }
    const parent = path.dirname(realTarget);
    return !isProtectedOrSensitiveDir(parent, realHome);
  }

  async #inspectSingleFile(
    name: InstructionFileName,
    filePath: string,
    realHome: string,
    agentsResolvedPath: string | null,
  ): Promise<InstructionFileEntry> {
    let lstats;
    try {
      lstats = await lstat(filePath);
    } catch (error) {
      if (isErrno(error, "ENOENT") || isErrno(error, "ENOTDIR")) {
        return {
          name,
          path: filePath,
          exists: false,
          kind: "missing",
          symlinkTarget: null,
          resolvedPath: null,
          symlinksToAgents: false,
          includesAgentsDirective: false,
          content: "",
          sizeBytes: 0,
          mtimeMs: null,
          targetMtimeMs: null,
          tooLarge: false,
          error: null,
        };
      }
      throw new SidecarError("read_failed", `读取 ${name} 信息失败。`, 500);
    }

    if (lstats.isSymbolicLink()) {
      const symlinkTarget = await readlink(filePath);
      let realTarget: string;
      let targetStats;
      try {
        realTarget = await realpath(filePath);
        targetStats = await stat(realTarget);
      } catch (error) {
        if (isErrno(error, "ENOENT") || isErrno(error, "ELOOP") || isErrno(error, "ENOTDIR")) {
          return {
            name,
            path: filePath,
            exists: true,
            kind: "broken_symlink",
            symlinkTarget,
            resolvedPath: null,
            symlinksToAgents: false,
            includesAgentsDirective: false,
            content: "",
            sizeBytes: 0,
            mtimeMs: lstats.mtimeMs,
            targetMtimeMs: null,
            tooLarge: false,
            error: "软链目标不存在（悬空软链）。",
          };
        }
        throw new SidecarError("read_failed", `读取 ${name} 软链目标失败。`, 500);
      }

      if (!targetStats.isFile()) {
        return {
          name,
          path: filePath,
          exists: true,
          kind: "other",
          symlinkTarget,
          resolvedPath: realTarget,
          symlinksToAgents: false,
          includesAgentsDirective: false,
          content: "",
          sizeBytes: 0,
          mtimeMs: lstats.mtimeMs,
          targetMtimeMs: targetStats.mtimeMs,
          tooLarge: false,
          error: "软链目标不是普通文件。",
        };
      }

      if (!this.#isAllowedSymlinkTarget(realTarget, realHome)) {
        return {
          name,
          path: filePath,
          exists: true,
          kind: "symlink",
          symlinkTarget,
          resolvedPath: realTarget,
          symlinksToAgents: false,
          includesAgentsDirective: false,
          content: "",
          sizeBytes: targetStats.size,
          mtimeMs: lstats.mtimeMs,
          targetMtimeMs: targetStats.mtimeMs,
          tooLarge: false,
          error: "软链目标不在允许的规则文件范围内，已禁止读写。",
        };
      }

      const symlinksToAgents =
        name !== "AGENTS.md" && agentsResolvedPath !== null && realTarget === agentsResolvedPath;

      if (targetStats.size > MAX_FILE_BYTES) {
        return {
          name,
          path: filePath,
          exists: true,
          kind: "symlink",
          symlinkTarget,
          resolvedPath: realTarget,
          symlinksToAgents,
          includesAgentsDirective: false,
          content: "",
          sizeBytes: targetStats.size,
          mtimeMs: lstats.mtimeMs,
          targetMtimeMs: targetStats.mtimeMs,
          tooLarge: true,
          error: "文件超过 512 KB，暂不支持在此编辑。",
        };
      }

      const content = await readFile(realTarget, "utf8");
      return {
        name,
        path: filePath,
        exists: true,
        kind: "symlink",
        symlinkTarget,
        resolvedPath: realTarget,
        symlinksToAgents,
        includesAgentsDirective: hasAgentsIncludeDirective(name, content),
        content,
        sizeBytes: targetStats.size,
        mtimeMs: lstats.mtimeMs,
        targetMtimeMs: targetStats.mtimeMs,
        tooLarge: false,
        error: null,
      };
    }

    if (!lstats.isFile()) {
      return {
        name,
        path: filePath,
        exists: true,
        kind: "other",
        symlinkTarget: null,
        resolvedPath: null,
        symlinksToAgents: false,
        includesAgentsDirective: false,
        content: "",
        sizeBytes: 0,
        mtimeMs: lstats.mtimeMs,
        targetMtimeMs: null,
        tooLarge: false,
        error: "目标路径不是普通文件。",
      };
    }

    let canonicalFilePath = filePath;
    try {
      canonicalFilePath = await realpath(filePath);
    } catch {
      // Keep original path if realpath fails unexpectedly.
    }

    if (lstats.size > MAX_FILE_BYTES) {
      return {
        name,
        path: filePath,
        exists: true,
        kind: "file",
        symlinkTarget: null,
        resolvedPath: canonicalFilePath,
        symlinksToAgents: false,
        includesAgentsDirective: false,
        content: "",
        sizeBytes: lstats.size,
        mtimeMs: lstats.mtimeMs,
        targetMtimeMs: lstats.mtimeMs,
        tooLarge: true,
        error: "文件超过 512 KB，暂不支持在此编辑。",
      };
    }

    const content = await readFile(filePath, "utf8");
    return {
      name,
      path: filePath,
      exists: true,
      kind: "file",
      symlinkTarget: null,
      resolvedPath: canonicalFilePath,
      symlinksToAgents: false,
      includesAgentsDirective: hasAgentsIncludeDirective(name, content),
      content,
      sizeBytes: lstats.size,
      mtimeMs: lstats.mtimeMs,
      targetMtimeMs: lstats.mtimeMs,
      tooLarge: false,
      error: null,
    };
  }

  async inspect(target: InstructionFilesTarget): Promise<InstructionFilesInspectResponse> {
    const resolved = await this.#resolveTargetPaths(target);
    // Inspect AGENTS.md first so CLAUDE.md and GEMINI.md can accurately detect symlinks to it.
    const agentsEntry = await this.#inspectSingleFile(
      "AGENTS.md",
      resolved.paths["AGENTS.md"],
      resolved.realHome,
      null,
    );
    const agentsCanonicalPath =
      agentsEntry.kind === "file" || (agentsEntry.kind === "symlink" && agentsEntry.error === null)
        ? agentsEntry.resolvedPath
        : null;

    const [claudeEntry, geminiEntry] = await Promise.all([
      this.#inspectSingleFile(
        "CLAUDE.md",
        resolved.paths["CLAUDE.md"],
        resolved.realHome,
        agentsCanonicalPath,
      ),
      this.#inspectSingleFile(
        "GEMINI.md",
        resolved.paths["GEMINI.md"],
        resolved.realHome,
        agentsCanonicalPath,
      ),
    ]);

    return {
      scope: target.scope,
      dir: resolved.dir,
      resolvedDir: resolved.resolvedDir,
      files: [agentsEntry, claudeEntry, geminiEntry],
    };
  }

  async write(input: InstructionFilesWriteInput): Promise<InstructionFilesInspectResponse> {
    const fileName = parseInstructionFileName(input.file);
    if (typeof input.content !== "string") {
      throw new SidecarError("invalid_request", '"content" must be a string.', 400);
    }
    const byteLength = Buffer.byteLength(input.content, "utf8");
    if (byteLength > MAX_FILE_BYTES) {
      throw new SidecarError("content_too_large", "内容超过 512 KB 上限，无法保存。", 413);
    }

    const snapshot = await this.inspect({
      scope: input.scope,
      ...(input.dir !== undefined ? { dir: input.dir } : {}),
    });
    const entry = snapshot.files.find((item) => item.name === fileName);
    if (!entry) {
      throw new SidecarError("invalid_file", "无法定位目标规则文件。", 400);
    }

    if (entry.kind === "other") {
      throw new SidecarError("not_a_file", `${fileName} 不是普通文件，无法写入。`, 409);
    }
    if (entry.kind === "broken_symlink") {
      throw new SidecarError(
        "broken_symlink",
        `${fileName} 是悬空软链，请先解除软链或重新软链到 AGENTS.md。`,
        409,
      );
    }
    if (entry.kind === "symlink" && (entry.error !== null || entry.resolvedPath === null)) {
      throw new SidecarError(
        "disallowed_symlink_target",
        entry.error ?? "软链目标不允许写入。",
        403,
      );
    }

    if (input.force !== true && input.expectedMtimeMs !== undefined) {
      const currentMtime = effectiveMtimeMs(entry);
      const conflict =
        input.expectedMtimeMs === null
          ? currentMtime !== null
          : currentMtime === null ||
            Math.abs(currentMtime - input.expectedMtimeMs) > MTIME_TOLERANCE_MS;
      if (conflict) {
        throw new SidecarError(
          "file_conflict",
          `${fileName} 已被外部修改，请重新加载后再保存，或确认覆盖。`,
          409,
          { conflict: true },
        );
      }
    }

    if (entry.kind === "symlink" && entry.resolvedPath !== null) {
      await writeFile(entry.resolvedPath, input.content, "utf8");
    } else {
      const parentDir = path.dirname(entry.path);
      if (input.scope === "global") {
        await mkdir(parentDir, { recursive: true });
      }
      const tempPath = path.join(
        parentDir,
        `.${fileName}.workbench-tmp-${randomBytes(6).toString("hex")}`,
      );
      try {
        await writeFile(tempPath, input.content, "utf8");
        await rename(tempPath, entry.path);
      } catch (error) {
        await unlink(tempPath).catch(() => {});
        throw error;
      }
    }

    return await this.inspect({
      scope: input.scope,
      ...(input.dir !== undefined ? { dir: input.dir } : {}),
    });
  }

  async symlinkToAgents(
    input: InstructionFilesSymlinkInput,
  ): Promise<InstructionFilesInspectResponse> {
    const fileName = parseInstructionFileName(input.file);
    if (fileName === "AGENTS.md") {
      throw new SidecarError("invalid_request", "不能将 AGENTS.md 软链到自身。", 400);
    }

    const snapshot = await this.inspect({
      scope: input.scope,
      ...(input.dir !== undefined ? { dir: input.dir } : {}),
    });
    const agentsEntry = snapshot.files.find((item) => item.name === "AGENTS.md");
    const targetEntry = snapshot.files.find((item) => item.name === fileName);
    if (!agentsEntry || !targetEntry) {
      throw new SidecarError("invalid_file", "无法定位规则文件。", 400);
    }

    if (
      agentsEntry.kind !== "file" &&
      !(agentsEntry.kind === "symlink" && agentsEntry.error === null)
    ) {
      throw new SidecarError("agents_missing", "请先创建 AGENTS.md，再建立软链。", 409);
    }

    if (targetEntry.symlinksToAgents) {
      return snapshot;
    }

    if (targetEntry.kind === "other") {
      throw new SidecarError("not_a_file", `${fileName} 不是文件，无法替换为软链。`, 409);
    }

    const hasExistingContentOrLink =
      (targetEntry.kind === "file" && targetEntry.sizeBytes > 0) || targetEntry.kind === "symlink";

    if (hasExistingContentOrLink && input.overwrite !== true) {
      throw new SidecarError(
        "overwrite_required",
        `${fileName} 已存在内容，确认覆盖后将替换为指向 AGENTS.md 的软链。`,
        409,
        { conflict: true, canOverwrite: true },
      );
    }

    if (
      input.overwrite !== true &&
      input.expectedMtimeMs !== undefined &&
      targetEntry.kind === "file"
    ) {
      const currentMtime = effectiveMtimeMs(targetEntry);
      if (
        input.expectedMtimeMs === null
          ? currentMtime !== null
          : currentMtime === null ||
            Math.abs(currentMtime - input.expectedMtimeMs) > MTIME_TOLERANCE_MS
      ) {
        throw new SidecarError("file_conflict", `${fileName} 已被外部修改，请刷新后重试。`, 409, {
          conflict: true,
        });
      }
    }

    if (input.scope === "global") {
      await mkdir(path.dirname(targetEntry.path), { recursive: true });
    }

    if (targetEntry.exists) {
      await unlink(targetEntry.path);
    }

    const linkTarget = input.scope === "directory" ? "AGENTS.md" : agentsEntry.path;
    await symlink(linkTarget, targetEntry.path);

    return await this.inspect({
      scope: input.scope,
      ...(input.dir !== undefined ? { dir: input.dir } : {}),
    });
  }

  async unlinkSymlink(
    input: InstructionFilesUnlinkInput,
  ): Promise<InstructionFilesInspectResponse> {
    const fileName = parseInstructionFileName(input.file);
    const snapshot = await this.inspect({
      scope: input.scope,
      ...(input.dir !== undefined ? { dir: input.dir } : {}),
    });
    const entry = snapshot.files.find((item) => item.name === fileName);
    if (!entry) {
      throw new SidecarError("invalid_file", "无法定位目标规则文件。", 400);
    }

    if (entry.kind !== "symlink" && entry.kind !== "broken_symlink") {
      throw new SidecarError("not_a_symlink", `${fileName} 当前不是软链。`, 409);
    }

    const shouldCopy = input.copyContent !== false && entry.kind === "symlink";
    if (shouldCopy) {
      if (entry.error !== null) {
        throw new SidecarError(
          "disallowed_symlink_target",
          "软链目标不可读取，请先移除软链再新建文件。",
          403,
        );
      }
      const copiedContent = entry.content;
      await unlink(entry.path);
      await writeFile(entry.path, copiedContent, "utf8");
    } else {
      await unlink(entry.path);
    }

    return await this.inspect({
      scope: input.scope,
      ...(input.dir !== undefined ? { dir: input.dir } : {}),
    });
  }

  async scanDirectory(rawDir: string): Promise<InstructionFilesScanResponse> {
    const normalized = normalizeAbsolutePath(rawDir, this.#homeDir);
    const realHome = await this.#realHomeDir();

    let realDir: string;
    try {
      realDir = await realpath(normalized);
    } catch (error) {
      if (isErrno(error, "ENOENT")) {
        return { dir: normalized, dirExists: false, files: [] };
      }
      throw new SidecarError("invalid_path", "无法访问目标目录。", 400);
    }

    let dirStats;
    try {
      dirStats = await stat(realDir);
    } catch (error) {
      if (isErrno(error, "ENOENT")) {
        return { dir: normalized, dirExists: false, files: [] };
      }
      throw new SidecarError("invalid_path", "无法访问目标目录。", 400);
    }
    if (!dirStats.isDirectory()) {
      throw new SidecarError("invalid_path", "目标路径不是目录。", 400);
    }
    if (isProtectedOrSensitiveDir(realDir, realHome)) {
      throw new SidecarError("forbidden_path", "目标目录不在允许的规则文件范围内。", 403);
    }

    const candidates: Array<{ readonly relativeDir: string; readonly dir: string }> = [
      { relativeDir: "", dir: normalized },
    ];

    try {
      const entries = await readdir(normalized, { withFileTypes: true });
      const childNames = entries
        .filter((entry) => {
          if (entry.name.startsWith(".") || SCAN_SKIP_DIRS.has(entry.name)) return false;
          return entry.isDirectory() || entry.isSymbolicLink();
        })
        .map((entry) => entry.name)
        .toSorted((a, b) => a.localeCompare(b));

      for (const name of childNames) {
        if (candidates.length - 1 >= MAX_SCAN_SUBDIRS) break;
        const childPath = path.join(normalized, name);
        try {
          const childReal = await realpath(childPath);
          const childStats = await stat(childReal);
          if (!childStats.isDirectory()) continue;
          if (isProtectedOrSensitiveDir(childReal, realHome)) continue;
          candidates.push({ relativeDir: name, dir: childPath });
        } catch {
          // Skip unreadable or broken child entries.
        }
      }
    } catch {
      // If reading children fails, still return root directory matches.
    }

    const scanned: InstructionScannedFile[] = [];
    for (const candidate of candidates) {
      try {
        const inspected = await this.inspect({ scope: "directory", dir: candidate.dir });
        for (const entry of inspected.files) {
          if (
            (entry.kind !== "file" && entry.kind !== "symlink") ||
            entry.error !== null ||
            entry.tooLarge
          ) {
            continue;
          }
          scanned.push({
            relativeDir: candidate.relativeDir,
            dir: candidate.dir,
            name: entry.name,
            path: entry.path,
            kind: entry.kind,
            symlinkTarget: entry.symlinkTarget,
            symlinksToAgents: entry.symlinksToAgents,
            includesAgentsDirective: entry.includesAgentsDirective,
            content: entry.content,
            sizeBytes: entry.sizeBytes,
            mtimeMs: effectiveMtimeMs(entry),
          });
        }
      } catch {
        // Ignore individual child directories that become inaccessible during scan.
      }
    }

    return {
      dir: normalized,
      dirExists: true,
      files: scanned,
    };
  }

  async listMarkdownFiles(
    target: InstructionFilesTarget,
  ): Promise<InstructionMarkdownListResponse> {
    const realHome = await this.#realHomeDir();
    const candidates: InstructionMarkdownCandidate[] = [];
    const seenPaths = new Set<string>();

    const formatTilde = (absPath: string): string => {
      if (absPath === this.#homeDir) return "~";
      const prefix = `${this.#homeDir}${path.sep}`;
      if (absPath.startsWith(prefix)) {
        return `~/${absPath.slice(prefix.length).split(path.sep).join("/")}`;
      }
      return absPath;
    };

    if (target.scope === "global") {
      const globalDirs = [
        path.join(this.#homeDir, ".codex"),
        path.join(this.#homeDir, ".claude"),
        path.join(this.#homeDir, ".gemini"),
      ];
      for (const dirPath of globalDirs) {
        let entries;
        try {
          entries = await readdir(dirPath, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const entry of entries) {
          if (!MARKDOWN_EXT_PATTERN.test(entry.name)) continue;
          const fullPath = path.join(dirPath, entry.name);
          if (seenPaths.has(fullPath)) continue;
          try {
            const realTarget = await realpath(fullPath);
            const st = await stat(realTarget);
            if (!st.isFile()) continue;
            if (isProtectedOrSensitiveDir(path.dirname(realTarget), realHome)) continue;
          } catch {
            continue;
          }
          seenPaths.add(fullPath);
          candidates.push({
            insertText: formatTilde(fullPath),
            name: entry.name,
            relativeDir: formatTilde(dirPath),
            path: fullPath,
            isInstructionFile: ALLOWED_NAME_SET.has(entry.name),
          });
        }
      }

      const instructionOrder = new Map<string, number>(
        INSTRUCTION_FILE_NAMES.map((name, idx) => [name, idx]),
      );
      candidates.sort((left, right) => {
        const leftOrder = left.isInstructionFile ? (instructionOrder.get(left.name) ?? 99) : 100;
        const rightOrder = right.isInstructionFile ? (instructionOrder.get(right.name) ?? 99) : 100;
        if (leftOrder !== rightOrder) return leftOrder - rightOrder;
        return left.insertText.localeCompare(right.insertText);
      });

      return {
        scope: "global",
        dir: null,
        files: candidates,
      };
    }

    const { dir } = await this.#resolveDirectoryScope(target.dir);
    const queue: Array<{
      readonly absDir: string;
      readonly relDir: string;
      readonly depth: number;
    }> = [{ absDir: dir, relDir: "", depth: 0 }];
    const visitedDirs = new Set<string>();
    let visitedCount = 0;

    while (queue.length > 0 && visitedCount < MAX_MD_DIRS && candidates.length < MAX_MD_FILES) {
      const current = queue.shift()!;
      let currentRealDir: string;
      try {
        currentRealDir = await realpath(current.absDir);
      } catch {
        continue;
      }
      if (visitedDirs.has(currentRealDir)) continue;
      if (isProtectedOrSensitiveDir(currentRealDir, realHome)) continue;
      visitedDirs.add(currentRealDir);
      visitedCount += 1;

      let entries;
      try {
        entries = await readdir(current.absDir, { withFileTypes: true });
      } catch {
        continue;
      }

      const sortedEntries = [...entries].toSorted((a, b) => a.name.localeCompare(b.name));
      for (const entry of sortedEntries) {
        if (candidates.length >= MAX_MD_FILES) break;
        const fullPath = path.join(current.absDir, entry.name);
        const relPosix = current.relDir ? `${current.relDir}/${entry.name}` : entry.name;

        if (entry.isFile() || entry.isSymbolicLink()) {
          if (MARKDOWN_EXT_PATTERN.test(entry.name)) {
            if (!seenPaths.has(fullPath)) {
              try {
                const realFile = await realpath(fullPath);
                const st = await stat(realFile);
                if (st.isFile() && !isProtectedOrSensitiveDir(path.dirname(realFile), realHome)) {
                  seenPaths.add(fullPath);
                  candidates.push({
                    insertText: relPosix,
                    name: entry.name,
                    relativeDir: current.relDir,
                    path: fullPath,
                    isInstructionFile: ALLOWED_NAME_SET.has(entry.name),
                  });
                }
              } catch {
                // Skip broken symlinks or unreadable entries.
              }
            }
            continue;
          }
        }

        if (
          current.depth < MAX_MD_DEPTH &&
          !entry.name.startsWith(".") &&
          !SCAN_SKIP_DIRS.has(entry.name) &&
          (entry.isDirectory() || entry.isSymbolicLink())
        ) {
          try {
            const childReal = await realpath(fullPath);
            const childStat = await stat(childReal);
            if (childStat.isDirectory() && !isProtectedOrSensitiveDir(childReal, realHome)) {
              queue.push({
                absDir: fullPath,
                relDir: relPosix,
                depth: current.depth + 1,
              });
            }
          } catch {
            // Skip unreadable child entries.
          }
        }
      }
    }

    const instructionOrder = new Map<string, number>(
      INSTRUCTION_FILE_NAMES.map((name, idx) => [name, idx]),
    );
    const rankOf = (item: InstructionMarkdownCandidate): number => {
      if (item.relativeDir === "" && item.isInstructionFile) {
        return instructionOrder.get(item.name) ?? 3;
      }
      if (item.relativeDir === "") return 10;
      if (item.isInstructionFile) return 20 + (instructionOrder.get(item.name) ?? 3);
      return 30;
    };

    candidates.sort((left, right) => {
      const rankDiff = rankOf(left) - rankOf(right);
      if (rankDiff !== 0) return rankDiff;
      const leftDepth = left.relativeDir ? left.relativeDir.split("/").length : 0;
      const rightDepth = right.relativeDir ? right.relativeDir.split("/").length : 0;
      if (leftDepth !== rightDepth) return leftDepth - rightDepth;
      return left.insertText.localeCompare(right.insertText);
    });

    return {
      scope: "directory",
      dir,
      files: candidates,
    };
  }

  #translationCachePath(): string | null {
    if (!this.#workbenchDataDir) return null;
    return path.join(this.#workbenchDataDir, TRANSLATION_CACHE_FILE);
  }

  async #loadTranslationCache(): Promise<void> {
    if (this.#translationCacheLoaded) return;
    this.#translationCacheLoaded = true;
    const cachePath = this.#translationCachePath();
    if (!cachePath) return;
    try {
      const raw = await readFile(cachePath, "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (isRecord(parsed) && isRecord(parsed.entries)) {
        const next: Record<string, TranslationCacheEntry> = {};
        for (const [key, val] of Object.entries(parsed.entries)) {
          if (!isRecord(val) || typeof val.translated !== "string") continue;
          next[key] = {
            translated: val.translated,
            updatedAt: typeof val.updatedAt === "string" ? val.updatedAt : "",
          };
        }
        this.#translationCache = next;
      }
    } catch {
      this.#translationCache = {};
    }
  }

  async #saveTranslationCache(): Promise<void> {
    const entries = Object.entries(this.#translationCache);
    if (entries.length > MAX_TRANSLATION_CACHE) {
      entries.sort((a, b) => a[1].updatedAt.localeCompare(b[1].updatedAt));
      const trimmed = entries.slice(entries.length - MAX_TRANSLATION_CACHE);
      this.#translationCache = Object.fromEntries(trimmed);
    }
    const cachePath = this.#translationCachePath();
    if (!cachePath) return;
    const payload: StoredTranslationCache = {
      version: 1,
      entries: this.#translationCache,
    };
    const parentDir = path.dirname(cachePath);
    const tempPath = `${cachePath}.tmp-${randomBytes(6).toString("hex")}`;
    try {
      await mkdir(parentDir, { recursive: true });
      await writeFile(tempPath, JSON.stringify(payload), { encoding: "utf8", mode: 0o600 });
      await rename(tempPath, cachePath);
    } catch (error) {
      await unlink(tempPath).catch(() => {});
      void this.#logger?.warn("Failed to persist instruction file translation cache", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async translateMarkdown(
    input: InstructionFileTranslateInput,
  ): Promise<InstructionFileTranslateResponse> {
    if (typeof input.content !== "string") {
      throw new SidecarError("invalid_request", '"content" must be a string.', 400);
    }
    const normalized = input.content.replace(/\r\n/gu, "\n").trim();
    if (!normalized) {
      throw new SidecarError("invalid_request", "没有可翻译的内容。", 400);
    }
    if (normalized.length > MAX_TRANSLATE_MARKDOWN_CHARS) {
      throw new SidecarError(
        "invalid_request",
        `内容超过 ${String(MAX_TRANSLATE_MARKDOWN_CHARS)} 字符上限，暂不支持整篇翻译。`,
        400,
      );
    }
    if (isPredominantlyChinese(normalized)) {
      return {
        translated: normalized,
        cached: true,
        alreadyChinese: true,
      };
    }

    const cacheKey = sha256Short(normalized);
    await this.#loadTranslationCache();
    const cached = this.#translationCache[cacheKey];
    if (cached !== undefined) {
      return {
        translated: cached.translated,
        cached: true,
        alreadyChinese: false,
      };
    }

    if (!this.#modelService) {
      throw new SidecarError("unavailable", "Gemini 翻译服务未配置。", 503);
    }

    const raw = await this.#modelService.generateContent({
      systemInstruction: INSTRUCTION_TRANSLATION_SYSTEM_PROMPT,
      prompt: normalized,
      temperature: 0.1,
      maxOutputTokens: 16_384,
      timeoutMs: 60_000,
      ...(input.signal ? { signal: input.signal } : {}),
    });
    const translated = extractGeminiText(raw);
    if (!translated) {
      throw new SidecarError("provider_failed", "Gemini 返回了空的翻译结果。", 502);
    }

    this.#translationCache[cacheKey] = {
      translated,
      updatedAt: new Date(this.#now()).toISOString(),
    };
    await this.#saveTranslationCache();

    return {
      translated,
      cached: false,
      alreadyChinese: false,
    };
  }
}
