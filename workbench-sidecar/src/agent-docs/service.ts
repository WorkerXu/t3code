import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rmdir,
  stat,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import { SidecarError } from "../errors.ts";
import type { MagpieClient, SerialQueue } from "../magpie.ts";
import type { Logger } from "../shared/logger.ts";
import { isRecord } from "../util.ts";
import type {
  AgentDocFileDeleteResponse,
  AgentDocFileDetail,
  AgentDocFileSummary,
  AgentDocFileWriteResponse,
  AgentDocFrontmatter,
  AgentDocsCheckIssue,
  AgentDocsCheckResult,
  AgentDocsDoctorCheck,
  AgentDocsDoctorResult,
  AgentDocsFixSymlinksItem,
  AgentDocsFixSymlinksResponse,
  AgentDocsGitCommit,
  AgentDocsGitCommitResponse,
  AgentDocsGitDirtyFile,
  AgentDocsGitStatusResponse,
  AgentDocsOverviewResponse,
  AgentDocsTranslateResponse,
  MagpieAgentInfo,
  MagpieSkillItem,
  MagpieSkillsOverview,
  SetMagpieSkillAgentsResult,
} from "./types.ts";

const execFileAsync = promisify(execFile);

const MAX_PATH_LENGTH = 4096;
const MAX_FILE_BYTES = 512 * 1024;
const MTIME_TOLERANCE_MS = 1;
const MAX_DOCS_DEPTH = 8;
const MAX_DOCS_FILES = 500;
const SCRIPT_TIMEOUT_MS = 10_000;
const SCRIPT_MAX_BUFFER = 2 * 1024 * 1024;
const GIT_TIMEOUT_MS = 15_000;
const GIT_PUSH_TIMEOUT_MS = 25_000;
const GIT_MAX_BUFFER = 4 * 1024 * 1024;
const MAX_DIFF_PREVIEW_CHARS = 48_000;
const MAX_COMMIT_MESSAGE_CHARS = 500;
const SKILL_FILENAME = "SKILL.md";

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/u;
const AGENT_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/u;

const PRIMARY_MAGPIE_AGENTS: readonly MagpieAgentInfo[] = [
  { id: "agy", name: "Antigravity", primary: true },
  { id: "codex", name: "Codex", primary: true },
  { id: "claude", name: "Claude", primary: true },
];
const STANDARD_MAGPIE_AGENTS = ["agy", "codex", "claude"] as const;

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

export interface AgentDocsServiceOptions {
  readonly agentDocsDir: string;
  readonly homeDir: string;
  readonly magpie?: Pick<MagpieClient, "get" | "call"> | null;
  readonly magpieWrites?: Pick<SerialQueue, "run"> | null;
  readonly translateMarkdown?: (input: {
    readonly content: string;
    readonly signal?: AbortSignal;
  }) => Promise<AgentDocsTranslateResponse>;
  readonly logger?: Pick<Logger, "info" | "warn">;
  readonly now?: () => number;
}

export class AgentDocsCheckFailedError extends SidecarError {
  readonly checkResult: AgentDocsCheckResult;

  constructor(checkResult: AgentDocsCheckResult) {
    super("check_failed", "硬校验未通过，已拒绝提交。", 400);
    this.name = "AgentDocsCheckFailedError";
    this.checkResult = checkResult;
  }
}

function isErrno(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === code
  );
}

function isSameOrWithin(ancestor: string, target: string): boolean {
  if (ancestor === target) return true;
  const prefix = ancestor === path.sep ? path.sep : `${ancestor}${path.sep}`;
  return target.startsWith(prefix);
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

function normalizeAbsolutePath(rawPath: string, homeDir: string): string {
  if (typeof rawPath !== "string" || rawPath.length === 0 || rawPath.length > MAX_PATH_LENGTH) {
    throw new SidecarError("invalid_path", "仓库目录路径无效。", 400);
  }
  if (CONTROL_CHARS_RE.test(rawPath)) {
    throw new SidecarError("invalid_path", "仓库目录路径包含非法字符。", 400);
  }
  const trimmed = rawPath.trim();
  if (!trimmed) {
    throw new SidecarError("invalid_path", "仓库目录路径不能为空。", 400);
  }
  if (trimmed.includes("\\")) {
    throw new SidecarError("invalid_path", "仓库目录路径不允许包含反斜杠。", 400);
  }
  const rawSegments = trimmed.split("/");
  if (rawSegments.includes("..")) {
    throw new SidecarError("invalid_path", "仓库目录路径不允许包含路径穿越片段。", 400);
  }
  const expanded =
    trimmed === "~"
      ? homeDir
      : trimmed.startsWith("~/")
        ? path.join(homeDir, trimmed.slice(2))
        : trimmed;
  if (!path.isAbsolute(expanded)) {
    throw new SidecarError("invalid_path", "仓库目录路径必须为绝对路径。", 400);
  }
  return path.resolve(expanded);
}

function normalizeRelativeDocPath(
  rawPath: string,
  mode: "read" | "write" | "create" | "delete",
): string {
  if (typeof rawPath !== "string" || rawPath.length === 0 || rawPath.length > 512) {
    throw new SidecarError("invalid_path", "文档路径无效。", 400);
  }
  if (CONTROL_CHARS_RE.test(rawPath)) {
    throw new SidecarError("invalid_path", "文档路径包含非法字符。", 400);
  }
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.startsWith("/") || trimmed.endsWith("/") || trimmed.includes("\\")) {
    throw new SidecarError("invalid_path", "文档路径必须为仓内相对路径。", 400);
  }
  const segments = trimmed.split("/");
  for (const segment of segments) {
    if (!segment || segment === "." || segment === ".." || segment.startsWith(".")) {
      throw new SidecarError("invalid_path", "文档路径包含非法或越界目录片段。", 400);
    }
  }
  const normalized = segments.join("/");

  if (normalized === "INDEX.md") {
    if (mode === "read") return normalized;
    if (mode === "write") {
      throw new SidecarError("read_only_file", "INDEX.md 由校验脚本自动生成，不可直接编辑。", 400);
    }
    throw new SidecarError("forbidden_path", "不允许创建或删除 INDEX.md。", 400);
  }

  if (normalized === "AGENTS.md") {
    if (mode === "read" || mode === "write") return normalized;
    throw new SidecarError("forbidden_path", "不允许通过此接口创建或删除 AGENTS.md。", 400);
  }

  if (
    segments[0] === "docs" &&
    segments.length >= 2 &&
    normalized.endsWith(".md") &&
    segments[segments.length - 1] !== ".md"
  ) {
    return normalized;
  }

  if (mode === "delete") {
    throw new SidecarError("forbidden_delete", "仅允许删除 docs/ 目录下的 Markdown 文档。", 400);
  }
  if (mode === "create") {
    throw new SidecarError("invalid_path", "仅允许在 docs/ 目录下新建 .md 文档。", 400);
  }
  throw new SidecarError(
    "invalid_path",
    "仅允许访问 AGENTS.md、INDEX.md 或 docs/ 下的 .md 文档。",
    400,
  );
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function parseInlineYamlArray(raw: string): string[] {
  const inner = raw.slice(1, -1).trim();
  if (!inner) return [];
  const items: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]!;
    if (quote !== null) {
      if (ch === quote && inner[i - 1] !== "\\") {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === ",") {
      const value = unquoteYamlScalar(current);
      if (value) items.push(value);
      current = "";
      continue;
    }
    current += ch;
  }
  const last = unquoteYamlScalar(current);
  if (last) items.push(last);
  return items;
}

export function parseAgentDocFrontmatter(content: string): AgentDocFrontmatter {
  const text = content.startsWith("\uFEFF") ? content.slice(1) : content;
  const lines = text.split(/\r?\n/u);
  if (lines.length < 3 || !/^---[ \t]*$/u.test(lines[0] ?? "")) {
    return { title: null, description: null, triggers: [], scope: null };
  }

  let endIndex = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (/^(?:---|\.\.\.)[ \t]*$/u.test(lines[i] ?? "")) {
      endIndex = i;
      break;
    }
  }
  if (endIndex === -1) {
    return { title: null, description: null, triggers: [], scope: null };
  }

  let title: string | null = null;
  let description: string | null = null;
  let scope: string | null = null;
  const triggers: string[] = [];
  let inTriggersList = false;

  for (let i = 1; i < endIndex; i += 1) {
    const line = lines[i] ?? "";
    if (!line.trim() || /^\s*#/u.test(line)) continue;

    if (inTriggersList) {
      const listMatch = /^[ \t]+-[ \t]+(.+)$/u.exec(line);
      if (listMatch) {
        const value = unquoteYamlScalar(listMatch[1] ?? "");
        if (value) triggers.push(value);
        continue;
      }
      if (!/^[ \t]/u.test(line)) {
        inTriggersList = false;
      } else {
        continue;
      }
    }

    const kvMatch = /^([a-zA-Z0-9_-]+)[ \t]*:(.*)$/u.exec(line);
    if (!kvMatch) continue;
    const key = (kvMatch[1] ?? "").toLowerCase();
    const rawValue = (kvMatch[2] ?? "").trim();

    if (key === "title") {
      title = unquoteYamlScalar(rawValue) || null;
    } else if (key === "description") {
      description = unquoteYamlScalar(rawValue) || null;
    } else if (key === "scope") {
      scope = unquoteYamlScalar(rawValue) || null;
    } else if (key === "triggers") {
      if (!rawValue) {
        inTriggersList = true;
      } else if (rawValue.startsWith("[") && rawValue.endsWith("]")) {
        triggers.push(...parseInlineYamlArray(rawValue));
      } else {
        const single = unquoteYamlScalar(rawValue);
        if (single) triggers.push(single);
      }
    }
  }

  return { title, description, triggers, scope };
}

function escapeYamlDoubleQuoted(value: string): string {
  return value.replace(/\\/gu, "\\\\").replace(/"/gu, '\\"').replace(/\r?\n/gu, " ").trim();
}

function buildNewDocContent(input: {
  readonly relPath: string;
  readonly content?: string;
  readonly title?: string;
  readonly description?: string;
  readonly scope?: string;
  readonly triggers?: readonly string[];
}): string {
  const rawContent = typeof input.content === "string" ? input.content : "";
  if (/^(?:\uFEFF)?---[ \t]*\r?\n/u.test(rawContent)) {
    return rawContent.endsWith("\n") ? rawContent : `${rawContent}\n`;
  }
  const fallbackTitle = path.basename(input.relPath, ".md");
  const title = (input.title?.trim() || fallbackTitle).slice(0, 160);
  const description = (input.description?.trim() || `${title}文档`).slice(0, 300);
  const scope = (input.scope?.trim() || "general").slice(0, 80);
  const triggers = (input.triggers ?? [])
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  const effectiveTriggers = triggers.length > 0 ? triggers : [fallbackTitle];

  const frontmatterLines = [
    "---",
    `title: "${escapeYamlDoubleQuoted(title)}"`,
    `description: "${escapeYamlDoubleQuoted(description)}"`,
    `scope: "${escapeYamlDoubleQuoted(scope)}"`,
    "triggers:",
    ...effectiveTriggers.map((trigger) => `  - "${escapeYamlDoubleQuoted(trigger)}"`),
    "---",
    "",
  ];
  const body = rawContent.trim().length > 0 ? rawContent : `# ${title}\n`;
  const combined = `${frontmatterLines.join("\n")}${body}`;
  return combined.endsWith("\n") ? combined : `${combined}\n`;
}

function parseCheckIssues(raw: unknown): AgentDocsCheckIssue[] {
  if (!Array.isArray(raw)) return [];
  const out: AgentDocsCheckIssue[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const file = typeof item.file === "string" ? item.file : "";
    const rule = typeof item.rule === "string" ? item.rule : "unknown";
    const message = typeof item.message === "string" ? item.message : "";
    if (!message) continue;
    out.push({ file, rule, message });
  }
  return out;
}

function normalizeCheckResult(raw: unknown): AgentDocsCheckResult | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.ok !== "boolean") return null;
  return {
    ok: raw.ok,
    checkedFiles:
      typeof raw.checkedFiles === "number" && Number.isFinite(raw.checkedFiles)
        ? raw.checkedFiles
        : 0,
    indexUpdated: raw.indexUpdated === true,
    errors: parseCheckIssues(raw.errors),
    warnings: parseCheckIssues(raw.warnings),
  };
}

function normalizeDoctorResult(
  raw: unknown,
  fallbackRepoDir: string,
): AgentDocsDoctorResult | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.ok !== "boolean") return null;
  const checks: AgentDocsDoctorCheck[] = [];
  if (Array.isArray(raw.checks)) {
    for (const item of raw.checks) {
      if (!isRecord(item)) continue;
      const id = typeof item.id === "string" ? item.id : "";
      const label = typeof item.label === "string" ? item.label : id;
      const status =
        item.status === "ok" || item.status === "warn" || item.status === "error"
          ? item.status
          : "error";
      const detail = typeof item.detail === "string" ? item.detail : "";
      const target =
        typeof item.target === "string" && item.target.trim() ? item.target : undefined;
      if (!id && !label) continue;
      checks.push({
        id: id || label,
        label: label || id,
        status,
        detail,
        ...(target ? { target } : {}),
      });
    }
  }
  return {
    ok: raw.ok,
    repoDir: typeof raw.repoDir === "string" && raw.repoDir ? raw.repoDir : fallbackRepoDir,
    agentsPath:
      typeof raw.agentsPath === "string" && raw.agentsPath
        ? raw.agentsPath
        : path.join(fallbackRepoDir, "AGENTS.md"),
    checks,
  };
}

function parseJsonFromStdout(stdout: string): unknown {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    const firstBrace = trimmed.indexOf("{");
    const lastBrace = trimmed.lastIndexOf("}");
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      try {
        return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

function formatBackupTimestamp(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${String(d.getUTCFullYear())}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
}

function parseHttpUrl(value: unknown): URL | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed;
    }
  } catch {
    return null;
  }
  return null;
}

function isPathLikeKey(value: string): boolean {
  return value.startsWith("/") || value.startsWith("~/") || value === "~";
}

function extractMagpieSourceUrl(entry: Readonly<Record<string, unknown>>): string | null {
  const fromSource = parseHttpUrl(entry.source);
  if (fromSource) return fromSource.href;
  const fromUrl = parseHttpUrl(entry.url);
  if (fromUrl) return fromUrl.href;
  if (isRecord(entry.source)) {
    const nestedUrl = parseHttpUrl(entry.source.url);
    if (nestedUrl) return nestedUrl.href;
  }
  return null;
}

function shortenMagpieSourceLabel(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed = parseHttpUrl(trimmed);
  if (parsed) {
    const host = parsed.hostname.toLowerCase();
    const segments = parsed.pathname.replace(/\/+$/u, "").split("/").filter(Boolean);
    if (
      (host === "github.com" ||
        host === "www.github.com" ||
        host === "gitlab.com" ||
        host === "www.gitlab.com") &&
      segments.length >= 2
    ) {
      return `${segments[0]}/${segments[1]!.replace(/\.git$/iu, "")}`;
    }
    const cleanPath = parsed.pathname.replace(/\/+$/u, "");
    return cleanPath && cleanPath !== "/" ? `${parsed.host}${cleanPath}` : parsed.host;
  }
  return trimmed;
}

function normalizeMagpieSourceLabel(entry: Readonly<Record<string, unknown>>): string | null {
  if (typeof entry.repo === "string" && entry.repo.trim()) {
    return shortenMagpieSourceLabel(entry.repo);
  }
  if (isRecord(entry.source) && typeof entry.source.repo === "string" && entry.source.repo.trim()) {
    return shortenMagpieSourceLabel(entry.source.repo);
  }
  if (typeof entry.from === "string" && entry.from.trim()) {
    return shortenMagpieSourceLabel(entry.from);
  }
  if (typeof entry.source === "string" && entry.source.trim()) {
    return shortenMagpieSourceLabel(entry.source);
  }
  if (isRecord(entry.source)) {
    for (const key of ["url", "dir", "path"] as const) {
      const value = entry.source[key];
      if (typeof value === "string" && value.trim()) {
        return shortenMagpieSourceLabel(value);
      }
    }
  }
  if (typeof entry.url === "string" && entry.url.trim()) {
    return shortenMagpieSourceLabel(entry.url);
  }
  return null;
}

function expandMagpiePath(rawPath: string, homeDir: string): string {
  const trimmed = rawPath.trim();
  const expanded =
    trimmed === "~"
      ? homeDir
      : trimmed.startsWith("~/")
        ? path.join(homeDir, trimmed.slice(2))
        : trimmed;
  return expanded === path.sep ? expanded : expanded.replace(/\/+$/u, "");
}

function normalizeMagpieSkillPath(
  entry: Readonly<Record<string, unknown>>,
  libraryDir: string | null,
  name: string,
  homeDir: string,
): string | null {
  if (typeof entry.path === "string" && isPathLikeKey(entry.path.trim())) {
    return expandMagpiePath(entry.path, homeDir);
  }
  if (libraryDir) {
    return path.join(expandMagpiePath(libraryDir, homeDir), "skills", name);
  }
  if (
    isRecord(entry.home) &&
    typeof entry.home.dir === "string" &&
    isPathLikeKey(entry.home.dir.trim())
  ) {
    return expandMagpiePath(entry.home.dir, homeDir);
  }
  return null;
}

function normalizeMagpieSkillMdPath(skillPath: string | null): string | null {
  if (!skillPath) return null;
  const trimmed = skillPath.trim().replace(/\/+$/u, "");
  if (!trimmed) return null;
  if (/\/skill\.md$/iu.test(trimmed)) return trimmed;
  return path.join(trimmed, SKILL_FILENAME);
}

function extractMagpieGroupInfo(library: Readonly<Record<string, unknown>>): {
  readonly orderedGroups: readonly string[];
  readonly groupBySkillName: ReadonlyMap<string, string>;
} {
  const seen = new Set<string>();
  const orderedGroups: string[] = [];
  const groupBySkillName = new Map<string, string>();

  const addGroup = (value: unknown): string | null => {
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      orderedGroups.push(trimmed);
    }
    return trimmed;
  };

  const assignSkillMembers = (rawMembers: unknown, groupName: string) => {
    if (!Array.isArray(rawMembers)) return;
    for (const member of rawMembers) {
      if (typeof member !== "string") continue;
      const skillName = member.trim();
      if (!skillName || groupBySkillName.has(skillName)) continue;
      groupBySkillName.set(skillName, groupName);
    }
  };

  const readCollection = (collection: unknown) => {
    if (Array.isArray(collection)) {
      for (const entry of collection) {
        if (typeof entry === "string") {
          addGroup(entry);
        } else if (isRecord(entry)) {
          const groupName = addGroup(entry.name ?? entry.label ?? entry.title ?? entry.id);
          if (groupName) {
            assignSkillMembers(entry.skills ?? entry.members ?? entry.items, groupName);
          }
        }
      }
      return;
    }
    if (isRecord(collection)) {
      for (const [key, value] of Object.entries(collection)) {
        if (Array.isArray(value)) {
          const groupName = addGroup(key);
          if (groupName) assignSkillMembers(value, groupName);
        } else if (typeof value === "string") {
          const groupName = addGroup(value);
          const skillName = key.trim();
          if (groupName && skillName && !groupBySkillName.has(skillName)) {
            groupBySkillName.set(skillName, groupName);
          }
        } else if (isRecord(value)) {
          const groupName = addGroup(value.name ?? value.label ?? value.title ?? value.id ?? key);
          if (groupName) {
            assignSkillMembers(value.skills ?? value.members ?? value.items, groupName);
          }
        }
      }
    }
  };

  readCollection(library.skillGroups);
  readCollection(library.groups);

  return { orderedGroups, groupBySkillName };
}

function extractMagpieGroups(
  library: Readonly<Record<string, unknown>>,
  skills: readonly MagpieSkillItem[],
  groupInfo = extractMagpieGroupInfo(library),
): string[] {
  const seen = new Set<string>(groupInfo.orderedGroups);
  const groups = [...groupInfo.orderedGroups];
  for (const skill of skills) {
    if (!skill.group) continue;
    const trimmed = skill.group.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    groups.push(trimmed);
  }
  return groups;
}

function extractMagpieKnownAgentItems(
  library: Readonly<Record<string, unknown>>,
  skills: readonly MagpieSkillItem[],
): MagpieAgentInfo[] {
  const seen = new Set<string>(PRIMARY_MAGPIE_AGENTS.map((agent) => agent.id));
  const out: MagpieAgentInfo[] = PRIMARY_MAGPIE_AGENTS.map((agent) => ({ ...agent }));

  const addSecondary = (rawId: unknown, rawName?: unknown) => {
    if (typeof rawId !== "string") return;
    const id = rawId.trim();
    if (!id || seen.has(id)) return;
    const name = typeof rawName === "string" && rawName.trim() ? rawName.trim() : id;
    seen.add(id);
    out.push({ id, name, primary: false });
  };

  if (Array.isArray(library.agents)) {
    for (const entry of library.agents) {
      if (typeof entry === "string") {
        addSecondary(entry);
      } else if (isRecord(entry)) {
        addSecondary(entry.id ?? entry.name, entry.name);
      }
    }
  } else if (isRecord(library.agents)) {
    for (const [key, value] of Object.entries(library.agents)) {
      if (typeof value === "string") {
        addSecondary(key, value);
      } else if (isRecord(value)) {
        addSecondary(value.id ?? key, value.name ?? value.label);
      } else {
        addSecondary(key);
      }
    }
  }

  for (const skill of skills) {
    for (const agent of skill.agents) {
      addSecondary(agent);
    }
  }

  return out;
}

async function writeFileAtomic(targetPath: string, content: string): Promise<void> {
  const dir = path.dirname(targetPath);
  await mkdir(dir, { recursive: true });
  const tempPath = path.join(
    dir,
    `.${path.basename(targetPath)}.${String(process.pid)}.${randomBytes(6).toString("hex")}.tmp`,
  );
  try {
    await writeFile(tempPath, content, "utf8");
    await rename(tempPath, targetPath);
  } catch (error) {
    await unlink(tempPath).catch(() => undefined);
    throw error;
  }
}

export class AgentDocsService {
  readonly #defaultRepoDir: string;
  readonly #homeDir: string;
  readonly #magpie: Pick<MagpieClient, "get" | "call"> | null;
  readonly #magpieWrites: Pick<SerialQueue, "run"> | null;
  readonly #translateMarkdown:
    | ((input: {
        readonly content: string;
        readonly signal?: AbortSignal;
      }) => Promise<AgentDocsTranslateResponse>)
    | null;
  readonly #logger: Pick<Logger, "info" | "warn"> | null;
  readonly #now: () => number;

  constructor(options: AgentDocsServiceOptions) {
    this.#defaultRepoDir = path.resolve(options.agentDocsDir);
    this.#homeDir = path.resolve(options.homeDir);
    this.#magpie = options.magpie ?? null;
    this.#magpieWrites = options.magpieWrites ?? null;
    this.#translateMarkdown = options.translateMarkdown ?? null;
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

  async #realDefaultRepoDir(): Promise<string> {
    try {
      return await realpath(this.#defaultRepoDir);
    } catch {
      return this.#defaultRepoDir;
    }
  }

  async #resolveRepoDir(
    rawRepoDir: string | undefined,
    options: { readonly allowMissingDefault?: boolean } = {},
  ): Promise<{
    readonly repoDir: string;
    readonly realRepoDir: string | null;
    readonly exists: boolean;
    readonly isWorktree: boolean;
  }> {
    if (!rawRepoDir || !rawRepoDir.trim()) {
      return this.#inspectDefaultRepoDir(options.allowMissingDefault === true);
    }

    const normalized = normalizeAbsolutePath(rawRepoDir, this.#homeDir);
    const defaultReal = await this.#realDefaultRepoDir();
    if (normalized === this.#defaultRepoDir || normalized === defaultReal) {
      return this.#inspectDefaultRepoDir(options.allowMissingDefault === true);
    }

    if (path.basename(normalized) !== "agent-docs") {
      throw new SidecarError("invalid_path", "repoDir 目录名必须为 agent-docs。", 400);
    }

    const realHome = await this.#realHomeDir();
    let realDir: string;
    try {
      realDir = await realpath(normalized);
    } catch (error) {
      if (isErrno(error, "ENOENT")) {
        throw new SidecarError("repo_not_found", "指定的 agent-docs 目录不存在。", 404);
      }
      throw new SidecarError("invalid_path", "无法访问指定的 agent-docs 目录。", 400);
    }

    if (realDir === defaultReal) {
      return this.#inspectDefaultRepoDir(options.allowMissingDefault === true);
    }

    if (isProtectedOrSensitiveDir(realDir, realHome)) {
      throw new SidecarError(
        "forbidden_path",
        "repoDir 必须位于用户安全目录下，禁止访问系统或敏感目录。",
        403,
      );
    }

    if (path.basename(realDir) !== "agent-docs") {
      throw new SidecarError("invalid_path", "repoDir 解析后的目录名必须为 agent-docs。", 400);
    }

    let dirStat;
    try {
      dirStat = await stat(realDir);
    } catch {
      throw new SidecarError("repo_not_found", "指定的 agent-docs 目录不可访问。", 404);
    }
    if (!dirStat.isDirectory()) {
      throw new SidecarError("invalid_path", "repoDir 必须是一个目录。", 400);
    }

    const gitInfo = await this.#inspectGitMarker(realDir);
    if (!gitInfo.hasGit) {
      throw new SidecarError("invalid_repo", "指定的 agent-docs 目录缺少 .git 仓库标识。", 400);
    }

    return {
      repoDir: realDir,
      realRepoDir: realDir,
      exists: true,
      isWorktree: gitInfo.isWorktree,
    };
  }

  async #inspectDefaultRepoDir(allowMissing: boolean): Promise<{
    readonly repoDir: string;
    readonly realRepoDir: string | null;
    readonly exists: boolean;
    readonly isWorktree: boolean;
  }> {
    let realDir: string;
    try {
      realDir = await realpath(this.#defaultRepoDir);
    } catch (error) {
      if (isErrno(error, "ENOENT") && allowMissing) {
        return {
          repoDir: this.#defaultRepoDir,
          realRepoDir: null,
          exists: false,
          isWorktree: false,
        };
      }
      throw new SidecarError("repo_not_found", "默认统一文档库目录尚未初始化。", 404);
    }

    let dirStat;
    try {
      dirStat = await stat(realDir);
    } catch {
      if (allowMissing) {
        return {
          repoDir: this.#defaultRepoDir,
          realRepoDir: null,
          exists: false,
          isWorktree: false,
        };
      }
      throw new SidecarError("repo_not_found", "默认统一文档库目录不可访问。", 404);
    }
    if (!dirStat.isDirectory()) {
      throw new SidecarError("invalid_path", "默认统一文档库路径不是目录。", 400);
    }
    const gitInfo = await this.#inspectGitMarker(realDir);
    return {
      repoDir: realDir,
      realRepoDir: realDir,
      exists: true,
      isWorktree: gitInfo.isWorktree,
    };
  }

  async #inspectGitMarker(repoDir: string): Promise<{
    readonly hasGit: boolean;
    readonly isWorktree: boolean;
  }> {
    try {
      const gitStat = await lstat(path.join(repoDir, ".git"));
      if (gitStat.isSymbolicLink()) {
        return { hasGit: false, isWorktree: false };
      }
      if (gitStat.isDirectory()) {
        return { hasGit: true, isWorktree: false };
      }
      if (gitStat.isFile()) {
        return { hasGit: true, isWorktree: true };
      }
      return { hasGit: false, isWorktree: false };
    } catch {
      return { hasGit: false, isWorktree: false };
    }
  }

  async #assertSafeInsideRepo(realRepoDir: string, relPath: string): Promise<string> {
    const absPath = path.resolve(realRepoDir, relPath);
    if (!isSameOrWithin(realRepoDir, absPath) || absPath === realRepoDir) {
      throw new SidecarError("forbidden_path", "文档路径越界。", 403);
    }

    // Verify existing ancestor directories are not symlinks escaping realRepoDir.
    const segments = relPath.split("/");
    let cursor = realRepoDir;
    for (let i = 0; i < segments.length - 1; i += 1) {
      cursor = path.join(cursor, segments[i]!);
      try {
        const entryStat = await lstat(cursor);
        if (entryStat.isSymbolicLink()) {
          const resolved = await realpath(cursor);
          if (!isSameOrWithin(realRepoDir, resolved)) {
            throw new SidecarError("forbidden_path", "目录软链指向仓库外部，已拒绝访问。", 403);
          }
        }
      } catch (error) {
        if (isErrno(error, "ENOENT")) break;
        if (error instanceof SidecarError) throw error;
        throw new SidecarError("invalid_path", "无法访问文档目录。", 400);
      }
    }

    try {
      const targetStat = await lstat(absPath);
      if (targetStat.isSymbolicLink()) {
        const resolvedTarget = await realpath(absPath);
        if (!isSameOrWithin(realRepoDir, resolvedTarget)) {
          throw new SidecarError("forbidden_path", "文件软链指向仓库外部，已拒绝访问。", 403);
        }
      }
    } catch (error) {
      if (!isErrno(error, "ENOENT")) {
        if (error instanceof SidecarError) throw error;
        throw new SidecarError("invalid_path", "无法访问目标文档。", 400);
      }
    }

    return absPath;
  }

  async #runGit(
    repoDir: string,
    args: readonly string[],
    options: { readonly timeoutMs?: number; readonly allowFailure?: boolean } = {},
  ): Promise<{ readonly ok: boolean; readonly stdout: string; readonly stderr: string }> {
    try {
      const { stdout, stderr } = await execFileAsync("git", [...args], {
        cwd: repoDir,
        timeout: options.timeoutMs ?? GIT_TIMEOUT_MS,
        maxBuffer: GIT_MAX_BUFFER,
        encoding: "utf8",
      });
      return { ok: true, stdout, stderr };
    } catch (error) {
      const execError = error as {
        readonly stdout?: string;
        readonly stderr?: string;
        readonly message?: string;
      };
      if (options.allowFailure) {
        return {
          ok: false,
          stdout: typeof execError.stdout === "string" ? execError.stdout : "",
          stderr: typeof execError.stderr === "string" ? execError.stderr : "",
        };
      }
      const detail =
        (typeof execError.stderr === "string" && execError.stderr.trim()) ||
        (typeof execError.stdout === "string" && execError.stdout.trim()) ||
        execError.message ||
        "Git 命令执行失败。";
      throw new SidecarError("git_error", detail.slice(0, 600), 500);
    }
  }

  async #readGitSummary(repoDir: string): Promise<{
    readonly branch: string | null;
    readonly dirty: boolean;
    readonly dirtyCount: number;
    readonly remoteUrl: string | null;
    readonly dirtyFiles: readonly AgentDocsGitDirtyFile[];
  }> {
    const gitMarker = await this.#inspectGitMarker(repoDir);
    if (!gitMarker.hasGit) {
      return { branch: null, dirty: false, dirtyCount: 0, remoteUrl: null, dirtyFiles: [] };
    }
    const [branchRes, statusRes, remoteRes] = await Promise.all([
      this.#runGit(repoDir, ["rev-parse", "--abbrev-ref", "HEAD"], { allowFailure: true }),
      this.#runGit(repoDir, ["-c", "core.quotepath=false", "status", "--porcelain=v1", "-uall"], {
        allowFailure: true,
      }),
      this.#runGit(repoDir, ["remote", "get-url", "origin"], { allowFailure: true }),
    ]);
    let branch: string | null = branchRes.ok ? branchRes.stdout.trim() || null : null;
    if (!branch) {
      const symRes = await this.#runGit(repoDir, ["symbolic-ref", "--short", "HEAD"], {
        allowFailure: true,
      });
      branch = symRes.ok ? symRes.stdout.trim() || null : null;
    }
    const dirtyFiles: AgentDocsGitDirtyFile[] = [];
    if (statusRes.ok && statusRes.stdout) {
      for (const rawLine of statusRes.stdout.split(/\r?\n/u)) {
        if (rawLine.length < 4) continue;
        const status = rawLine.slice(0, 2).trim() || rawLine.slice(0, 2);
        const filePath = rawLine.slice(3).trim();
        if (!filePath) continue;
        dirtyFiles.push({ status, path: filePath });
      }
    }
    const remoteUrl = remoteRes.ok ? remoteRes.stdout.trim() || null : null;
    return {
      branch,
      dirty: dirtyFiles.length > 0,
      dirtyCount: dirtyFiles.length,
      remoteUrl,
      dirtyFiles,
    };
  }

  async #summarizeDocFile(
    realRepoDir: string,
    relPath: string,
  ): Promise<AgentDocFileSummary | null> {
    const absPath = path.resolve(realRepoDir, relPath);
    let fileStat;
    try {
      const linkStat = await lstat(absPath);
      if (linkStat.isSymbolicLink()) {
        const resolved = await realpath(absPath);
        if (!isSameOrWithin(realRepoDir, resolved)) return null;
      }
      fileStat = await stat(absPath);
    } catch {
      return null;
    }
    if (!fileStat.isFile()) return null;

    let frontmatter: AgentDocFrontmatter = {
      title: null,
      description: null,
      triggers: [],
      scope: null,
    };
    if (fileStat.size <= MAX_FILE_BYTES) {
      try {
        const content = await readFile(absPath, "utf8");
        frontmatter = parseAgentDocFrontmatter(content);
      } catch {
        // Ignore unreadable file metadata
      }
    }
    return {
      path: relPath,
      readOnly: relPath === "INDEX.md",
      sizeBytes: fileStat.size,
      mtimeMs: fileStat.mtimeMs,
      title: frontmatter.title,
      description: frontmatter.description,
      triggers: frontmatter.triggers,
      scope: frontmatter.scope,
    };
  }

  async #collectDocsFiles(realRepoDir: string): Promise<AgentDocFileSummary[]> {
    const docsRoot = path.join(realRepoDir, "docs");
    let rootStat;
    try {
      rootStat = await stat(docsRoot);
    } catch {
      return [];
    }
    if (!rootStat.isDirectory()) return [];

    const relPaths: string[] = [];
    const walk = async (dir: string, relDir: string, depth: number): Promise<void> => {
      if (depth > MAX_DOCS_DEPTH || relPaths.length >= MAX_DOCS_FILES) return;
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (relPaths.length >= MAX_DOCS_FILES) break;
        if (entry.name.startsWith(".")) continue;
        const fullPath = path.join(dir, entry.name);
        const relPath = `${relDir}/${entry.name}`;
        if (entry.isSymbolicLink()) {
          try {
            const resolved = await realpath(fullPath);
            if (!isSameOrWithin(realRepoDir, resolved)) continue;
            const resolvedStat = await stat(resolved);
            if (resolvedStat.isDirectory()) {
              await walk(fullPath, relPath, depth + 1);
            } else if (resolvedStat.isFile() && entry.name.endsWith(".md")) {
              relPaths.push(relPath);
            }
          } catch {
            continue;
          }
        } else if (entry.isDirectory()) {
          await walk(fullPath, relPath, depth + 1);
        } else if (entry.isFile() && entry.name.endsWith(".md")) {
          relPaths.push(relPath);
        }
      }
    };

    await walk(docsRoot, "docs", 0);
    relPaths.sort((a, b) => a.localeCompare(b));
    const summaries: AgentDocFileSummary[] = [];
    for (const relPath of relPaths) {
      const summary = await this.#summarizeDocFile(realRepoDir, relPath);
      if (summary) summaries.push(summary);
    }
    return summaries;
  }

  async #runCheckIfPresent(
    realRepoDir: string,
    write: boolean,
  ): Promise<AgentDocsCheckResult | null> {
    const scriptPath = path.join(realRepoDir, "scripts", "check.mjs");
    try {
      const scriptStat = await stat(scriptPath);
      if (!scriptStat.isFile()) return null;
    } catch {
      return null;
    }
    return this.#executeCheckScript(realRepoDir, scriptPath, write);
  }

  async #executeCheckScript(
    realRepoDir: string,
    scriptPath: string,
    write: boolean,
  ): Promise<AgentDocsCheckResult> {
    const args = [scriptPath, ...(write ? ["--write"] : []), "--json"];
    let stdout = "";
    let stderr = "";
    let failed = false;
    try {
      const result = await execFileAsync(process.execPath, args, {
        cwd: realRepoDir,
        timeout: SCRIPT_TIMEOUT_MS,
        maxBuffer: SCRIPT_MAX_BUFFER,
        encoding: "utf8",
        env: { ...process.env, HOME: this.#homeDir },
      });
      stdout = result.stdout;
      stderr = result.stderr;
    } catch (error) {
      failed = true;
      const execError = error as {
        readonly stdout?: string;
        readonly stderr?: string;
        readonly message?: string;
      };
      stdout = typeof execError.stdout === "string" ? execError.stdout : "";
      stderr =
        (typeof execError.stderr === "string" && execError.stderr) ||
        execError.message ||
        "check.mjs 执行失败。";
    }

    const parsed = normalizeCheckResult(parseJsonFromStdout(stdout));
    if (parsed) {
      return parsed;
    }
    return {
      ok: false,
      checkedFiles: 0,
      indexUpdated: false,
      errors: [
        {
          file: "scripts/check.mjs",
          rule: failed ? "script_failed" : "invalid_output",
          message: stderr.trim() || "scripts/check.mjs 未返回有效的 JSON 校验结果。",
        },
      ],
      warnings: [],
    };
  }

  async getOverview(input: { readonly repoDir?: string } = {}): Promise<AgentDocsOverviewResponse> {
    const resolved = await this.#resolveRepoDir(input.repoDir, { allowMissingDefault: true });
    if (!resolved.exists || !resolved.realRepoDir) {
      return {
        repoDir: resolved.repoDir,
        defaultRepoDir: this.#defaultRepoDir,
        exists: false,
        isWorktree: false,
        branch: null,
        dirty: false,
        dirtyCount: 0,
        remoteUrl: null,
        files: [],
      };
    }

    const [gitSummary, agentsSummary, indexSummary, docSummaries] = await Promise.all([
      this.#readGitSummary(resolved.realRepoDir),
      this.#summarizeDocFile(resolved.realRepoDir, "AGENTS.md"),
      this.#summarizeDocFile(resolved.realRepoDir, "INDEX.md"),
      this.#collectDocsFiles(resolved.realRepoDir),
    ]);

    const files: AgentDocFileSummary[] = [];
    if (agentsSummary) files.push(agentsSummary);
    if (indexSummary) files.push(indexSummary);
    files.push(...docSummaries);

    return {
      repoDir: resolved.realRepoDir,
      defaultRepoDir: this.#defaultRepoDir,
      exists: true,
      isWorktree: resolved.isWorktree,
      branch: gitSummary.branch,
      dirty: gitSummary.dirty,
      dirtyCount: gitSummary.dirtyCount,
      remoteUrl: gitSummary.remoteUrl,
      files,
    };
  }

  async readDocFile(input: {
    readonly path: string;
    readonly repoDir?: string;
  }): Promise<AgentDocFileDetail> {
    const resolved = await this.#resolveRepoDir(input.repoDir);
    if (!resolved.realRepoDir) {
      throw new SidecarError("repo_not_found", "统一文档库不存在。", 404);
    }
    const relPath = normalizeRelativeDocPath(input.path, "read");
    const absPath = await this.#assertSafeInsideRepo(resolved.realRepoDir, relPath);

    let fileStat;
    try {
      fileStat = await stat(absPath);
    } catch (error) {
      if (isErrno(error, "ENOENT")) {
        throw new SidecarError("file_not_found", `文档不存在：${relPath}`, 404);
      }
      throw new SidecarError("io_error", "无法读取目标文档。", 500);
    }
    if (!fileStat.isFile()) {
      throw new SidecarError("invalid_path", "目标路径不是普通文件。", 400);
    }
    if (fileStat.size > MAX_FILE_BYTES) {
      throw new SidecarError("file_too_large", "文档超过 512 KB 上限，无法加载。", 413);
    }

    const content = await readFile(absPath, "utf8");
    return {
      path: relPath,
      content,
      sizeBytes: fileStat.size,
      mtimeMs: fileStat.mtimeMs,
      readOnly: relPath === "INDEX.md",
      frontmatter: parseAgentDocFrontmatter(content),
    };
  }

  async writeDocFile(input: {
    readonly path: string;
    readonly content: string;
    readonly repoDir?: string;
    readonly expectedMtimeMs?: number | null;
    readonly force?: boolean;
  }): Promise<AgentDocFileWriteResponse> {
    const resolved = await this.#resolveRepoDir(input.repoDir);
    if (!resolved.realRepoDir) {
      throw new SidecarError("repo_not_found", "统一文档库不存在。", 404);
    }
    const relPath = normalizeRelativeDocPath(input.path, "write");
    const absPath = await this.#assertSafeInsideRepo(resolved.realRepoDir, relPath);

    const byteLength = Buffer.byteLength(input.content, "utf8");
    if (byteLength > MAX_FILE_BYTES) {
      throw new SidecarError("file_too_large", "文档内容超过 512 KB 上限，无法保存。", 413);
    }

    if (!input.force && input.expectedMtimeMs !== undefined) {
      let currentMtimeMs: number | null = null;
      try {
        const currentStat = await stat(absPath);
        if (currentStat.isFile()) {
          currentMtimeMs = currentStat.mtimeMs;
        }
      } catch (error) {
        if (!isErrno(error, "ENOENT")) {
          throw new SidecarError("io_error", "无法检查文档修改时间。", 500);
        }
      }
      if (input.expectedMtimeMs === null) {
        if (currentMtimeMs !== null) {
          throw new SidecarError(
            "mtime_conflict",
            "目标文档已存在或被其他进程创建，请重新加载或强制覆盖。",
            409,
          );
        }
      } else if (
        currentMtimeMs === null ||
        Math.abs(currentMtimeMs - input.expectedMtimeMs) > MTIME_TOLERANCE_MS
      ) {
        throw new SidecarError(
          "mtime_conflict",
          "文档已被其他进程修改，请重新加载或选择强制覆盖。",
          409,
        );
      }
    }

    await writeFileAtomic(absPath, input.content);
    const checkResult = await this.#runCheckIfPresent(resolved.realRepoDir, true);
    const file = await this.readDocFile({ path: relPath, repoDir: resolved.realRepoDir });
    return { file, checkResult };
  }

  async createDocFile(input: {
    readonly path: string;
    readonly content?: string;
    readonly title?: string;
    readonly description?: string;
    readonly scope?: string;
    readonly triggers?: readonly string[];
    readonly repoDir?: string;
  }): Promise<AgentDocFileWriteResponse> {
    const resolved = await this.#resolveRepoDir(input.repoDir);
    if (!resolved.realRepoDir) {
      throw new SidecarError("repo_not_found", "统一文档库不存在。", 404);
    }
    const relPath = normalizeRelativeDocPath(input.path, "create");
    const absPath = await this.#assertSafeInsideRepo(resolved.realRepoDir, relPath);

    try {
      await lstat(absPath);
      throw new SidecarError("file_exists", `文档已存在：${relPath}`, 409);
    } catch (error) {
      if (error instanceof SidecarError) throw error;
      if (!isErrno(error, "ENOENT")) {
        throw new SidecarError("io_error", "无法检查文档路径状态。", 500);
      }
    }

    const finalContent = buildNewDocContent({
      relPath,
      ...(input.content !== undefined ? { content: input.content } : {}),
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(input.scope !== undefined ? { scope: input.scope } : {}),
      ...(input.triggers !== undefined ? { triggers: input.triggers } : {}),
    });

    if (Buffer.byteLength(finalContent, "utf8") > MAX_FILE_BYTES) {
      throw new SidecarError("file_too_large", "文档内容超过 512 KB 上限。", 413);
    }

    await writeFileAtomic(absPath, finalContent);
    const checkResult = await this.#runCheckIfPresent(resolved.realRepoDir, true);
    const file = await this.readDocFile({ path: relPath, repoDir: resolved.realRepoDir });
    return { file, checkResult };
  }

  async deleteDocFile(input: {
    readonly path: string;
    readonly repoDir?: string;
  }): Promise<AgentDocFileDeleteResponse> {
    const resolved = await this.#resolveRepoDir(input.repoDir);
    if (!resolved.realRepoDir) {
      throw new SidecarError("repo_not_found", "统一文档库不存在。", 404);
    }
    const relPath = normalizeRelativeDocPath(input.path, "delete");
    const absPath = await this.#assertSafeInsideRepo(resolved.realRepoDir, relPath);

    try {
      const targetStat = await lstat(absPath);
      if (!targetStat.isFile() && !targetStat.isSymbolicLink()) {
        throw new SidecarError("invalid_path", "目标路径不是可删除的文件。", 400);
      }
      await unlink(absPath);
    } catch (error) {
      if (error instanceof SidecarError) throw error;
      if (isErrno(error, "ENOENT")) {
        throw new SidecarError("file_not_found", `文档不存在：${relPath}`, 404);
      }
      throw new SidecarError("io_error", "删除文档失败。", 500);
    }

    // Best-effort cleanup of empty nested folders inside docs/
    const docsRoot = path.join(resolved.realRepoDir, "docs");
    let parent = path.dirname(absPath);
    while (parent !== docsRoot && isSameOrWithin(docsRoot, parent)) {
      try {
        await rmdir(parent);
        parent = path.dirname(parent);
      } catch {
        break;
      }
    }

    const checkResult = await this.#runCheckIfPresent(resolved.realRepoDir, true);
    return { deleted: true, path: relPath, checkResult };
  }

  async runCheck(input: {
    readonly repoDir?: string;
    readonly write?: boolean;
  }): Promise<AgentDocsCheckResult> {
    const resolved = await this.#resolveRepoDir(input.repoDir);
    if (!resolved.realRepoDir) {
      throw new SidecarError("repo_not_found", "统一文档库不存在。", 404);
    }
    const scriptPath = path.join(resolved.realRepoDir, "scripts", "check.mjs");
    try {
      const scriptStat = await stat(scriptPath);
      if (!scriptStat.isFile()) {
        return {
          ok: false,
          checkedFiles: 0,
          indexUpdated: false,
          errors: [
            {
              file: "scripts/check.mjs",
              rule: "missing_script",
              message: "scripts/check.mjs 不是有效文件。",
            },
          ],
          warnings: [],
        };
      }
    } catch {
      return {
        ok: false,
        checkedFiles: 0,
        indexUpdated: false,
        errors: [
          {
            file: "scripts/check.mjs",
            rule: "missing_script",
            message: "未找到 scripts/check.mjs 校验脚本。",
          },
        ],
        warnings: [],
      };
    }
    return this.#executeCheckScript(resolved.realRepoDir, scriptPath, input.write === true);
  }

  async runDoctor(): Promise<AgentDocsDoctorResult> {
    const resolved = await this.#inspectDefaultRepoDir(true);
    const repoDir = resolved.realRepoDir ?? this.#defaultRepoDir;
    const agentsPath = path.join(repoDir, "AGENTS.md");
    if (!resolved.exists || !resolved.realRepoDir) {
      return {
        ok: false,
        repoDir,
        agentsPath,
        checks: [
          {
            id: "repo",
            label: "主文档库目录",
            status: "error",
            detail: "主文档库目录尚未初始化。",
            target: repoDir,
          },
        ],
      };
    }

    const scriptPath = path.join(resolved.realRepoDir, "scripts", "doctor.mjs");
    try {
      const scriptStat = await stat(scriptPath);
      if (!scriptStat.isFile()) {
        return {
          ok: false,
          repoDir,
          agentsPath,
          checks: [
            {
              id: "doctor-script",
              label: "体检脚本",
              status: "error",
              detail: "未找到 scripts/doctor.mjs 体检脚本。",
              target: scriptPath,
            },
          ],
        };
      }
    } catch {
      return {
        ok: false,
        repoDir,
        agentsPath,
        checks: [
          {
            id: "doctor-script",
            label: "体检脚本",
            status: "error",
            detail: "未找到 scripts/doctor.mjs 体检脚本。",
            target: scriptPath,
          },
        ],
      };
    }

    let stdout = "";
    let stderr = "";
    try {
      const result = await execFileAsync(process.execPath, [scriptPath, "--json"], {
        cwd: resolved.realRepoDir,
        timeout: SCRIPT_TIMEOUT_MS,
        maxBuffer: SCRIPT_MAX_BUFFER,
        encoding: "utf8",
        env: { ...process.env, HOME: this.#homeDir },
      });
      stdout = result.stdout;
      stderr = result.stderr;
    } catch (error) {
      const execError = error as {
        readonly stdout?: string;
        readonly stderr?: string;
        readonly message?: string;
      };
      stdout = typeof execError.stdout === "string" ? execError.stdout : "";
      stderr =
        (typeof execError.stderr === "string" && execError.stderr) ||
        execError.message ||
        "doctor.mjs 执行失败。";
    }

    const parsed = normalizeDoctorResult(parseJsonFromStdout(stdout), repoDir);
    if (parsed) {
      return parsed;
    }
    return {
      ok: false,
      repoDir,
      agentsPath,
      checks: [
        {
          id: "doctor-output",
          label: "体检输出解析",
          status: "error",
          detail: stderr.trim() || "scripts/doctor.mjs 未返回有效的 JSON 结果。",
        },
      ],
    };
  }

  async fixSymlinks(): Promise<AgentDocsFixSymlinksResponse> {
    const resolved = await this.#inspectDefaultRepoDir(false);
    const repoDir = resolved.realRepoDir!;
    const canonicalAgentsPath = path.join(repoDir, "AGENTS.md");
    try {
      const agentsStat = await stat(canonicalAgentsPath);
      if (!agentsStat.isFile()) {
        throw new SidecarError(
          "missing_agents_md",
          "主文档库中的 AGENTS.md 不是普通文件，无法修复三端软链。",
          400,
        );
      }
    } catch (error) {
      if (error instanceof SidecarError) throw error;
      throw new SidecarError(
        "missing_agents_md",
        "主文档库中缺少 AGENTS.md，无法修复三端软链。",
        400,
      );
    }

    const realCanonical = await realpath(canonicalAgentsPath);
    // Explicitly limited to the three global CLI config targets; never touches ~/.t3/userdata/*
    const targets = [
      path.join(this.#homeDir, ".codex", "AGENTS.md"),
      path.join(this.#homeDir, ".claude", "CLAUDE.md"),
      path.join(this.#homeDir, ".gemini", "GEMINI.md"),
    ];

    const timestamp = formatBackupTimestamp(this.#now());
    const fixed: AgentDocsFixSymlinksItem[] = [];

    for (const target of targets) {
      await mkdir(path.dirname(target), { recursive: true });
      let existingStat;
      try {
        existingStat = await lstat(target);
      } catch (error) {
        if (isErrno(error, "ENOENT")) {
          await symlink(canonicalAgentsPath, target);
          fixed.push({ target, action: "created" });
          continue;
        }
        throw new SidecarError("io_error", `无法检查软链目标：${target}`, 500);
      }

      if (existingStat.isSymbolicLink()) {
        let alreadyMatches = false;
        try {
          const linkRaw = await readlink(target);
          const resolvedLink = path.resolve(path.dirname(target), linkRaw);
          if (resolvedLink === canonicalAgentsPath || resolvedLink === realCanonical) {
            alreadyMatches = true;
          } else {
            const realTarget = await realpath(target);
            if (realTarget === realCanonical) {
              alreadyMatches = true;
            }
          }
        } catch {
          alreadyMatches = false;
        }
        if (alreadyMatches) {
          fixed.push({ target, action: "already_ok" });
          continue;
        }
        await unlink(target);
        await symlink(canonicalAgentsPath, target);
        fixed.push({ target, action: "updated" });
        continue;
      }

      if (existingStat.isFile()) {
        let backupPath = `${target}.bak.${timestamp}`;
        let suffix = 1;
        while (true) {
          try {
            await lstat(backupPath);
            backupPath = `${target}.bak.${timestamp}.${String(suffix)}`;
            suffix += 1;
          } catch {
            break;
          }
        }
        await rename(target, backupPath);
        await symlink(canonicalAgentsPath, target);
        fixed.push({ target, action: "backed_up_and_linked", backupPath });
        continue;
      }

      throw new SidecarError(
        "invalid_symlink_target",
        `目标路径不是普通文件或软链，无法自动覆盖：${target}`,
        409,
      );
    }

    const doctor = await this.runDoctor();
    return { fixed, doctor };
  }

  async getGitStatus(
    input: { readonly repoDir?: string } = {},
  ): Promise<AgentDocsGitStatusResponse> {
    const resolved = await this.#resolveRepoDir(input.repoDir);
    if (!resolved.realRepoDir) {
      throw new SidecarError("repo_not_found", "统一文档库不存在。", 404);
    }
    const repoDir = resolved.realRepoDir;
    const gitMarker = await this.#inspectGitMarker(repoDir);
    if (!gitMarker.hasGit) {
      throw new SidecarError("not_git_repo", "该目录不是 Git 仓库。", 400);
    }

    const [summary, headCheck] = await Promise.all([
      this.#readGitSummary(repoDir),
      this.#runGit(repoDir, ["rev-parse", "--verify", "HEAD"], { allowFailure: true }),
    ]);
    const hasHead = headCheck.ok;

    const [statRes, diffRes, logRes] = await Promise.all([
      this.#runGit(repoDir, hasHead ? ["diff", "HEAD", "--stat"] : ["diff", "--cached", "--stat"], {
        allowFailure: true,
      }),
      this.#runGit(repoDir, hasHead ? ["diff", "HEAD"] : ["diff", "--cached"], {
        allowFailure: true,
      }),
      hasHead
        ? this.#runGit(repoDir, ["log", "-n", "20", "--format=%H%x1f%h%x1f%s%x1f%cI%x1f%an"], {
            allowFailure: true,
          })
        : Promise.resolve({ ok: true, stdout: "", stderr: "" }),
    ]);

    const rawDiff = diffRes.ok ? diffRes.stdout : "";
    const diffPreview =
      rawDiff.length > MAX_DIFF_PREVIEW_CHARS
        ? `${rawDiff.slice(0, MAX_DIFF_PREVIEW_CHARS).trimEnd()}\n…（Diff 已按 48 KB 上限截断）`
        : rawDiff;

    const commits: AgentDocsGitCommit[] = [];
    if (logRes.ok && logRes.stdout) {
      for (const line of logRes.stdout.split(/\r?\n/u)) {
        if (!line.trim()) continue;
        const [sha = "", shortSha = "", subject = "", date = "", author = ""] =
          line.split("\u001f");
        if (!sha) continue;
        commits.push({ sha, shortSha, subject, date, author });
      }
    }

    return {
      branch: summary.branch,
      isWorktree: resolved.isWorktree,
      dirtyFiles: summary.dirtyFiles,
      diffStat: statRes.ok ? statRes.stdout.trim() : "",
      diffPreview,
      commits,
    };
  }

  async commitGit(input: {
    readonly repoDir?: string;
    readonly message: string;
    readonly push?: boolean;
  }): Promise<AgentDocsGitCommitResponse> {
    const resolved = await this.#resolveRepoDir(input.repoDir);
    if (!resolved.realRepoDir) {
      throw new SidecarError("repo_not_found", "统一文档库不存在。", 404);
    }
    const repoDir = resolved.realRepoDir;
    const message = input.message.trim();
    if (!message) {
      throw new SidecarError("invalid_request", "提交说明不能为空。", 400);
    }
    if (message.length > MAX_COMMIT_MESSAGE_CHARS || message.includes("\u0000")) {
      throw new SidecarError("invalid_request", "提交说明过长或包含非法字符。", 400);
    }

    const gitMarker = await this.#inspectGitMarker(repoDir);
    if (!gitMarker.hasGit) {
      throw new SidecarError("not_git_repo", "该目录不是 Git 仓库。", 400);
    }

    const checkResult = await this.#runCheckIfPresent(repoDir, true);
    if (checkResult && !checkResult.ok) {
      throw new AgentDocsCheckFailedError(checkResult);
    }

    const statusBefore = await this.#readGitSummary(repoDir);
    if (!statusBefore.dirty) {
      return {
        committed: false,
        sha: null,
        shortSha: null,
        pushed: false,
        checkResult,
      };
    }

    await this.#runGit(repoDir, ["add", "-A"]);
    await this.#runGit(repoDir, ["commit", "-m", message]);
    const [shaRes, shortShaRes] = await Promise.all([
      this.#runGit(repoDir, ["rev-parse", "HEAD"]),
      this.#runGit(repoDir, ["rev-parse", "--short", "HEAD"]),
    ]);
    const sha = shaRes.stdout.trim() || null;
    const shortSha = shortShaRes.stdout.trim() || null;

    let pushed = false;
    if (input.push === true) {
      await this.#runGit(repoDir, ["push"], { timeoutMs: GIT_PUSH_TIMEOUT_MS });
      pushed = true;
    }

    return {
      committed: true,
      sha,
      shortSha,
      pushed,
      checkResult,
    };
  }

  async translateContent(input: {
    readonly content: string;
    readonly signal?: AbortSignal;
  }): Promise<AgentDocsTranslateResponse> {
    if (!this.#translateMarkdown) {
      throw new SidecarError("unavailable", "翻译服务未配置。", 503);
    }
    if (!input.content.trim()) {
      throw new SidecarError("invalid_request", "缺少需要翻译的文档正文。", 400);
    }
    return this.#translateMarkdown({
      content: input.content,
      ...(input.signal ? { signal: input.signal } : {}),
    });
  }

  async listMagpieSkills(): Promise<MagpieSkillsOverview> {
    if (!this.#magpie) {
      return {
        available: false,
        reason: "Magpie 客户端未配置。",
        sharedSkills: false,
        skillRouter: false,
        knownAgents: [...STANDARD_MAGPIE_AGENTS],
        knownAgentItems: PRIMARY_MAGPIE_AGENTS.map((agent) => ({ ...agent })),
        groups: [],
        skills: [],
      };
    }
    try {
      const raw = await this.#magpie.get("/api/library");
      if (!isRecord(raw)) {
        return {
          available: false,
          reason: "Magpie 返回的技能库格式无效。",
          sharedSkills: false,
          skillRouter: false,
          knownAgents: [...STANDARD_MAGPIE_AGENTS],
          knownAgentItems: PRIMARY_MAGPIE_AGENTS.map((agent) => ({ ...agent })),
          groups: [],
          skills: [],
        };
      }
      const libraryDir =
        typeof raw.dir === "string" && raw.dir.trim() ? raw.dir.trim().replace(/\/+$/u, "") : null;
      const groupInfo = extractMagpieGroupInfo(raw);
      const rawSkills = Array.isArray(raw.skills) ? raw.skills : [];
      const skills: MagpieSkillItem[] = [];
      for (const entry of rawSkills) {
        if (!isRecord(entry)) continue;
        const name = typeof entry.name === "string" ? entry.name.trim() : "";
        if (!name) continue;
        const description = typeof entry.description === "string" ? entry.description.trim() : "";
        const explicitGroup =
          typeof entry.group === "string" && entry.group.trim() ? entry.group.trim() : null;
        const group = explicitGroup ?? groupInfo.groupBySkillName.get(name) ?? null;
        const agents = Array.isArray(entry.agents)
          ? [
              ...new Set(
                entry.agents
                  .filter((agent): agent is string => typeof agent === "string")
                  .map((agent) => agent.trim())
                  .filter(Boolean),
              ),
            ]
          : [];
        const skillPath = normalizeMagpieSkillPath(entry, libraryDir, name, this.#homeDir);
        const kind = typeof entry.kind === "string" && entry.kind.trim() ? entry.kind.trim() : null;
        skills.push({
          name,
          description,
          group,
          source: normalizeMagpieSourceLabel(entry),
          sourceUrl: extractMagpieSourceUrl(entry),
          manual: entry.manual === true,
          kind,
          agents,
          path: skillPath,
          skillMdPath: normalizeMagpieSkillMdPath(skillPath),
        });
      }
      skills.sort((a, b) => a.name.localeCompare(b.name));
      const knownAgentItems = extractMagpieKnownAgentItems(raw, skills);
      return {
        available: true,
        reason: null,
        sharedSkills: raw.sharedSkills === true,
        skillRouter: raw.skillRouter === true,
        knownAgents: knownAgentItems.map((agent) => agent.id),
        knownAgentItems,
        groups: extractMagpieGroups(raw, skills, groupInfo),
        skills,
      };
    } catch (error) {
      const reason = error instanceof Error ? error.message : "Magpie 服务不可用。";
      void this.#logger?.warn("agent_docs.magpie_list_failed", { reason });
      return {
        available: false,
        reason,
        sharedSkills: false,
        skillRouter: false,
        knownAgents: [...STANDARD_MAGPIE_AGENTS],
        knownAgentItems: PRIMARY_MAGPIE_AGENTS.map((agent) => ({ ...agent })),
        groups: [],
        skills: [],
      };
    }
  }

  async setMagpieSkillAgents(input: {
    readonly name: string;
    readonly agents: readonly string[];
  }): Promise<SetMagpieSkillAgentsResult> {
    if (!this.#magpie || !this.#magpieWrites) {
      throw new SidecarError("magpie_unavailable", "Magpie 客户端未配置。", 503);
    }
    const name = input.name.trim();
    if (
      !name ||
      name.length > 128 ||
      name.includes("/") ||
      name.includes("\\") ||
      name.includes("..") ||
      CONTROL_CHARS_RE.test(name)
    ) {
      throw new SidecarError("invalid_request", '"name" 必须是合法的 Skill 名称。', 400);
    }
    const dedupedAgents: string[] = [];
    const seen = new Set<string>();
    for (const rawAgent of input.agents) {
      if (typeof rawAgent !== "string") {
        throw new SidecarError("invalid_request", '"agents" 必须为字符串数组。', 400);
      }
      const agent = rawAgent.trim();
      if (!AGENT_ID_RE.test(agent)) {
        throw new SidecarError("invalid_request", `无效的 Agent 标识："${agent}"。`, 400);
      }
      if (seen.has(agent)) continue;
      seen.add(agent);
      dedupedAgents.push(agent);
    }

    return this.#magpieWrites.run(async () => {
      await this.#magpie!.call("/api/library/skills/agents", {
        name,
        agents: dedupedAgents,
      });
      const overview = await this.listMagpieSkills();
      const skill = overview.skills.find((item) => item.name === name) ?? null;
      return {
        name,
        agents: skill?.agents ?? dedupedAgents,
        skill,
        overview,
      };
    });
  }
}
