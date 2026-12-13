import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { SidecarError } from "../errors.ts";
import type { MagpieClient, SerialQueue } from "../magpie.ts";
import type { HindsightClient } from "../memory/hindsightClient.ts";
import type { Logger } from "../shared/logger.ts";
import { isRecord } from "../util.ts";
import type {
  DeleteRulebookPackResult,
  ImportHindsightPageInput,
  ImportHindsightPageResult,
  MagpieAgentInfo,
  MagpieSkillItem,
  MagpieSkillsOverview,
  MarkRulebooksInjectedInput,
  PrepareThreadRulebooksSendInput,
  ResolvedThreadRulebookItem,
  RollbackRulebooksResult,
  RulebookAvailableRepo,
  RulebookCommitDiff,
  RulebookCommitEntry,
  RulebookGroup,
  RulebookMarkInjectedResponse,
  RulebookPackDetail,
  RulebookPackSummary,
  RulebookPrepareReason,
  RulebookPrepareSendResponse,
  RulebookThreadResolveResponse,
  RulebookThreadSource,
  RulebookThreadState,
  RulebookTranslateResponse,
  RulebooksOverviewResponse,
  SaveGroupsResult,
  SaveRulebookPackInput,
  SaveRulebookPackResult,
  SetMagpieSkillAgentsResult,
  SetPackBindingsInput,
  SetThreadRulebookOverridesInput,
  ThreadRulebooksContextInput,
  UpdateBindingsInput,
  UpdateBindingsResult,
} from "./types.ts";

const execFileAsync = promisify(execFile);

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/u;
const SHA_RE = /^[0-9a-f]{7,40}$/iu;
const AGENT_ID_RE = /^[A-Za-z0-9._-]{1,64}$/u;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/u;

const BINDINGS_FILENAME = "bindings.json";
const GITIGNORE_FILENAME = ".gitignore";
const PACKS_DIRNAME = "packs";
const SKILL_FILENAME = "SKILL.md";
const THREAD_STATE_FILENAME = "rulebooks-thread-state.json";
const THREAD_GUIDE_FILENAME = "thread-rulebooks-guide.txt" as const;

const DEFAULT_GROUP_ID = "engineering";
const MAX_SUMMARY_LINES = 10;
const MAX_SUMMARY_LINE_CHARS = 300;
const MAX_TITLE_CHARS = 160;
const MAX_DESCRIPTION_CHARS = 400;
const MAX_BODY_BYTES = 512 * 1024;
const MAX_GUIDE_BLOCK_CHARS = 48_000;
const MAX_DIFF_CHARS = 256 * 1024;
const MAX_HISTORY_LIMIT = 100;
const MAX_AVAILABLE_REPOS = 200;
const MAX_SCRIPT_FILES = 100;
const MAX_SCRIPT_DEPTH = 3;
const MAX_GROUPS = 64;
const MAX_BINDING_KEYS = 500;
const MAX_THREAD_OVERRIDE_IDS = 200;
const GIT_TIMEOUT_MS = 15_000;
const GIT_MAX_BUFFER = 8 * 1024 * 1024;

const PRIMARY_MAGPIE_AGENTS: readonly MagpieAgentInfo[] = [
  { id: "agy", name: "Antigravity", primary: true },
  { id: "codex", name: "Codex", primary: true },
  { id: "claude", name: "Claude", primary: true },
];
const STANDARD_MAGPIE_AGENTS = ["agy", "codex", "claude"] as const;

const THREAD_GUIDE_HEADER =
  "以下为当前仓库/对话生效的正式工程规范（硬约束，非历史参考，必须遵守；涉及对应场景动手前必先通过 read_file 读取完整规范全文）：";
const THREAD_GUIDE_CLEARED_TEXT = "本对话生效规范已清空，后续不再套用此前注入的对话级规范约束。";

const DEFAULT_GITIGNORE_CONTENT = ".DS_Store\n*.tmp\n*.swp\n";

export const DEFAULT_RULEBOOK_GROUPS: readonly RulebookGroup[] = [
  {
    id: "engineering",
    label: "工程规范",
    description: "编码、构建、测试与发布硬约束",
    order: 10,
  },
  {
    id: "workflow",
    label: "通用流程",
    description: "跨仓库协作与执行流程规范",
    order: 20,
  },
  {
    id: "project",
    label: "项目专属",
    description: "特定项目或业务域的专属规则",
    order: 30,
  },
];

const PREPARE_REASONS: ReadonlySet<string> = new Set<RulebookPrepareReason>([
  "first_turn",
  "fresh_session",
  "compaction",
  "provider_changed",
  "changed",
  "cleared",
]);

interface BindingsFileData {
  readonly version: 1;
  readonly groups: readonly RulebookGroup[];
  readonly repoBindings: Record<string, string[]>;
  readonly projectBindings: Record<string, string[]>;
}

interface ThreadStateFileData {
  readonly version: 1;
  readonly threads: Record<string, RulebookThreadState>;
}

interface ParsedSkillFrontmatter {
  readonly name: string | null;
  readonly title: string | null;
  readonly description: string | null;
  readonly group: string | null;
  readonly summaryLines: readonly string[];
}

export interface RulebooksServiceOptions {
  readonly rulebooksDir?: string;
  readonly workbenchDataDir: string;
  readonly homeDir?: string;
  readonly t3StateDir?: string;
  readonly reposScanDir?: string;
  readonly hindsightClient?: Pick<HindsightClient, "getPage"> | null;
  readonly magpie?: Pick<MagpieClient, "get" | "call"> | null;
  readonly magpieWrites?: Pick<SerialQueue, "run"> | null;
  readonly translateMarkdown?: (input: {
    readonly content: string;
    readonly signal?: AbortSignal;
  }) => Promise<RulebookTranslateResponse>;
  readonly logger?: Pick<Logger, "info" | "warn">;
  readonly now?: () => number;
}

function defaultBindingsData(): BindingsFileData {
  return {
    version: 1,
    groups: DEFAULT_RULEBOOK_GROUPS.map((group) => ({ ...group })),
    repoBindings: {},
    projectBindings: {},
  };
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function writeFileAtomicSync(filePath: string, content: string, mode = 0o644): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const nonce = randomBytes(4).toString("hex");
  const tempPath = `${filePath}.${String(process.pid)}.${nonce}.tmp`;
  try {
    fs.writeFileSync(tempPath, content, { encoding: "utf8", mode });
    fs.renameSync(tempPath, filePath);
  } catch (error) {
    try {
      fs.unlinkSync(tempPath);
    } catch {
      // Best-effort temp cleanup.
    }
    throw error;
  }
}

function isSameOrWithin(ancestor: string, target: string): boolean {
  if (ancestor === target) return true;
  const prefix = ancestor === path.sep ? path.sep : `${ancestor}${path.sep}`;
  return target.startsWith(prefix);
}

export function validateRulebookSlug(raw: string, label = "id"): string {
  const trimmed = raw.trim();
  if (!SLUG_RE.test(trimmed)) {
    throw new SidecarError(
      "invalid_pack_id",
      `"${label}" 必须是 1-64 位小写字母、数字或连字符（不能以连字符开头）。`,
      400,
    );
  }
  return trimmed;
}

function validateSha(raw: string): string {
  const trimmed = raw.trim();
  if (!SHA_RE.test(trimmed)) {
    throw new SidecarError("invalid_sha", "提交 SHA 格式无效。", 400);
  }
  return trimmed;
}

function validateThreadId(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 256 || CONTROL_CHARS_RE.test(trimmed)) {
    throw new SidecarError("invalid_request", '"threadId" is required.', 400);
  }
  return trimmed;
}

function normalizePathLike(raw: string, homeDir: string): string {
  const trimmed = raw.trim();
  const expanded =
    trimmed === "~"
      ? homeDir
      : trimmed.startsWith("~/")
        ? path.join(homeDir, trimmed.slice(2))
        : trimmed;
  const resolved = path.resolve(expanded);
  return resolved === path.sep ? resolved : resolved.replace(/\/+$/u, "");
}

function isPathLikeKey(value: string): boolean {
  return value.startsWith("/") || value === "~" || value.startsWith("~/");
}

function normalizeBindingKey(raw: string, homeDir: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512 || CONTROL_CHARS_RE.test(trimmed)) return null;
  if (isPathLikeKey(trimmed)) {
    return normalizePathLike(trimmed, homeDir);
  }
  return trimmed;
}

function normalizeSummaryLines(raw: readonly string[] | undefined): string[] {
  if (!raw) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const cleaned = item.replace(/\r?\n/gu, " ").replace(/\s+/gu, " ").trim();
    if (!cleaned) continue;
    out.push(cleaned.slice(0, MAX_SUMMARY_LINE_CHARS));
    if (out.length >= MAX_SUMMARY_LINES) break;
  }
  return out;
}

function formatYamlScalar(raw: string): string {
  const singleLine = raw.replace(/\r?\n/gu, " ").trim();
  if (singleLine.length === 0) return '""';
  if (
    /^[A-Za-z0-9_.\u4e00-\u9fff][A-Za-z0-9_.\-/\u4e00-\u9fff ]*$/u.test(singleLine) &&
    !/^(?:true|false|yes|no|on|off|null|~)$/iu.test(singleLine) &&
    !/^[+-]?(?:\d+\.?\d*|\.\d+)$/u.test(singleLine)
  ) {
    return singleLine;
  }
  return JSON.stringify(singleLine);
}

function parseYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === "string") return parsed;
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/''/gu, "'");
  }
  const commentIdx = trimmed.search(/[ \t]+#/u);
  return (commentIdx === -1 ? trimmed : trimmed.slice(0, commentIdx)).trim();
}

function parseFlowStringArray(raw: string): string[] | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      return parsed.filter((entry): entry is string => typeof entry === "string");
    }
  } catch {
    // Fallback for unquoted YAML flow sequences like [a, b].
  }
  const inner = trimmed.slice(1, -1).trim();
  if (!inner) return [];
  return inner
    .split(",")
    .map((entry) => parseYamlScalar(entry))
    .filter((entry) => entry.length > 0);
}

function parseSkillMarkdown(rawMarkdown: string): {
  readonly frontmatter: ParsedSkillFrontmatter;
  readonly body: string;
} {
  const normalized = rawMarkdown.startsWith("\uFEFF") ? rawMarkdown.slice(1) : rawMarkdown;
  const lines = normalized.replace(/\r\n/gu, "\n").split("\n");
  if (lines.length < 2 || !/^---[ \t]*$/u.test(lines[0] ?? "")) {
    return {
      frontmatter: {
        name: null,
        title: null,
        description: null,
        group: null,
        summaryLines: [],
      },
      body: normalized.replace(/\r\n/gu, "\n").trim(),
    };
  }

  let endIndex = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (/^(?:---|\.\.\.)[ \t]*$/u.test(lines[i] ?? "")) {
      endIndex = i;
      break;
    }
  }

  if (endIndex === -1) {
    return {
      frontmatter: {
        name: null,
        title: null,
        description: null,
        group: null,
        summaryLines: [],
      },
      body: normalized.replace(/\r\n/gu, "\n").trim(),
    };
  }

  let name: string | null = null;
  let title: string | null = null;
  let description: string | null = null;
  let group: string | null = null;
  let summaryLinesField: string[] | null = null;
  let summaryFallbackField: string[] | null = null;

  let i = 1;
  while (i < endIndex) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      i += 1;
      continue;
    }
    const keyMatch = /^([A-Za-z_][A-Za-z0-9_-]*)[ \t]*:(.*)$/u.exec(line);
    if (!keyMatch) {
      i += 1;
      continue;
    }
    const key = keyMatch[1]!;
    const rawValue = (keyMatch[2] ?? "").trim();

    if (key === "summaryLines" || key === "summary") {
      let collected: string[] = [];
      if (
        rawValue === "" ||
        rawValue === "|" ||
        rawValue === "|-" ||
        rawValue === ">" ||
        rawValue === ">-"
      ) {
        const isBlockScalar = rawValue.startsWith("|") || rawValue.startsWith(">");
        let j = i + 1;
        while (j < endIndex) {
          const subLine = lines[j] ?? "";
          if (subLine.trim() === "") {
            j += 1;
            continue;
          }
          if (!/^[ \t]+/u.test(subLine)) break;
          if (isBlockScalar) {
            const text = subLine.trim().replace(/^[-*]\s+/u, "");
            if (text) collected.push(text);
          } else {
            const itemMatch = /^[ \t]+-[ \t]+(.*)$/u.exec(subLine);
            if (itemMatch) {
              const value = parseYamlScalar(itemMatch[1] ?? "");
              if (value) collected.push(value);
            }
          }
          j += 1;
        }
        i = j;
      } else {
        const flow = parseFlowStringArray(rawValue);
        if (flow !== null) {
          collected = flow;
        } else {
          const scalar = parseYamlScalar(rawValue);
          if (scalar) {
            collected = scalar
              .split(/\r?\n/u)
              .map((entry) => entry.replace(/^[-*]\s+/u, "").trim())
              .filter(Boolean);
          }
        }
        i += 1;
      }
      if (key === "summaryLines") {
        summaryLinesField = collected;
      } else {
        summaryFallbackField = collected;
      }
      continue;
    }

    if (rawValue === "|" || rawValue === "|-" || rawValue === ">" || rawValue === ">-") {
      const blockLines: string[] = [];
      let j = i + 1;
      while (j < endIndex) {
        const subLine = lines[j] ?? "";
        if (subLine.trim() === "") {
          blockLines.push("");
          j += 1;
          continue;
        }
        if (!/^[ \t]+/u.test(subLine)) break;
        blockLines.push(subLine.trim());
        j += 1;
      }
      const joined = blockLines.join(" ").replace(/\s+/gu, " ").trim();
      if (key === "description" && joined) description = joined;
      else if (key === "title" && joined) title = joined;
      i = j;
      continue;
    }

    const scalar = parseYamlScalar(rawValue);
    if (key === "name" && scalar) name = scalar;
    else if (key === "title" && scalar) title = scalar;
    else if (key === "description") description = scalar;
    else if (key === "group" && scalar) group = scalar;
    i += 1;
  }

  const body = lines
    .slice(endIndex + 1)
    .join("\n")
    .replace(/^\n+/u, "")
    .trimEnd();
  const effectiveSummary = normalizeSummaryLines(
    summaryLinesField && summaryLinesField.length > 0
      ? summaryLinesField
      : (summaryFallbackField ?? []),
  );

  return {
    frontmatter: {
      name,
      title,
      description,
      group,
      summaryLines: effectiveSummary,
    },
    body,
  };
}

function serializeSkillMarkdown(input: {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly group: string;
  readonly summaryLines: readonly string[];
  readonly body: string;
}): string {
  const fmLines: string[] = [
    "---",
    `name: ${input.id}`,
    `title: ${formatYamlScalar(input.title)}`,
    `description: ${formatYamlScalar(input.description)}`,
    `group: ${input.group}`,
  ];
  const summaryLines = normalizeSummaryLines(input.summaryLines);
  if (summaryLines.length === 0) {
    fmLines.push("summaryLines: []");
  } else {
    fmLines.push("summaryLines:");
    for (const line of summaryLines) {
      fmLines.push(`  - ${formatYamlScalar(line)}`);
    }
  }
  fmLines.push("---");

  const cleanBody = input.body.replace(/\r\n/gu, "\n").trim();
  if (!cleanBody) {
    return `${fmLines.join("\n")}\n`;
  }
  return `${fmLines.join("\n")}\n\n${cleanBody}\n`;
}

function extractFirstHeading(markdown: string): string | null {
  const match = /^\s*#\s+(.+?)\s*$/mu.exec(markdown);
  const heading = match?.[1]?.trim();
  return heading ? heading.slice(0, MAX_TITLE_CHARS) : null;
}

function extractInitialSummaryLines(markdown: string): string[] {
  const clean = markdown.replace(/\r\n/gu, "\n");
  const lines = clean.split("\n");
  const bullets: string[] = [];
  const headingsAndParas: string[] = [];
  let inCodeFence = false;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed.startsWith("```")) {
      inCodeFence = !inCodeFence;
      continue;
    }
    if (inCodeFence || !trimmed) continue;

    const bulletMatch = /^(?:[-*+]|\d+\.)\s+(.+)$/u.exec(trimmed);
    if (bulletMatch?.[1]) {
      const cleaned = bulletMatch[1]
        .replace(/\*\*([^*]+)\*\*/gu, "$1")
        .replace(/`([^`]+)`/gu, "$1")
        .trim();
      if (cleaned.length >= 4) {
        bullets.push(cleaned.slice(0, MAX_SUMMARY_LINE_CHARS));
      }
      continue;
    }

    if (trimmed.startsWith("#")) {
      const heading = trimmed.replace(/^#+\s+/u, "").trim();
      if (heading.length >= 2) {
        headingsAndParas.push(heading.slice(0, MAX_SUMMARY_LINE_CHARS));
      }
      continue;
    }

    if (!trimmed.startsWith(">") && !trimmed.startsWith("|")) {
      const plain = trimmed
        .replace(/\*\*([^*]+)\*\*/gu, "$1")
        .replace(/`([^`]+)`/gu, "$1")
        .trim();
      if (plain.length >= 6) {
        headingsAndParas.push(plain.slice(0, MAX_SUMMARY_LINE_CHARS));
      }
    }
  }

  const chosen = bullets.length > 0 ? bullets : headingsAndParas;
  return normalizeSummaryLines(chosen.slice(0, 6));
}

function parseGroups(raw: unknown, strict: boolean): RulebookGroup[] {
  if (!Array.isArray(raw)) {
    if (strict) {
      throw new SidecarError("invalid_request", '"groups" 必须是数组。', 400);
    }
    return DEFAULT_RULEBOOK_GROUPS.map((group) => ({ ...group }));
  }
  if (strict && raw.length === 0) {
    throw new SidecarError("invalid_request", "至少保留一个分组。", 400);
  }
  if (strict && raw.length > MAX_GROUPS) {
    throw new SidecarError("invalid_request", `最多支持 ${String(MAX_GROUPS)} 个分组。`, 400);
  }
  const seen = new Set<string>();
  const out: RulebookGroup[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const entry = raw[i];
    if (!isRecord(entry)) {
      if (strict) {
        throw new SidecarError("invalid_request", "每个分组项必须是 JSON 对象。", 400);
      }
      continue;
    }
    const rawId = typeof entry.id === "string" ? entry.id.trim() : "";
    if (!SLUG_RE.test(rawId)) {
      if (strict) {
        throw new SidecarError(
          "invalid_request",
          `分组 ID "${rawId}" 无效，必须为小写字母、数字或连字符。`,
          400,
        );
      }
      continue;
    }
    if (seen.has(rawId)) {
      if (strict) {
        throw new SidecarError("invalid_request", `分组 ID "${rawId}" 重复。`, 400);
      }
      continue;
    }
    const label =
      typeof entry.label === "string"
        ? entry.label.replace(/\r?\n/gu, " ").trim().slice(0, 64)
        : "";
    if (!label) {
      if (strict) {
        throw new SidecarError("invalid_request", `分组 "${rawId}" 缺少展示名称 label。`, 400);
      }
      continue;
    }
    const description =
      typeof entry.description === "string" && entry.description.trim()
        ? entry.description.replace(/\r?\n/gu, " ").trim().slice(0, 200)
        : undefined;
    const rawOrder = entry.order;
    const order =
      typeof rawOrder === "number" && Number.isFinite(rawOrder)
        ? Math.round(rawOrder)
        : (i + 1) * 10;
    seen.add(rawId);
    out.push({
      id: rawId,
      label,
      ...(description !== undefined ? { description } : {}),
      order,
    });
  }
  if (out.length === 0) {
    return DEFAULT_RULEBOOK_GROUPS.map((group) => ({ ...group }));
  }
  return out.toSorted((left, right) =>
    left.order !== right.order ? left.order - right.order : left.id.localeCompare(right.id),
  );
}

function parseBindingsRecord(
  raw: unknown,
  homeDir: string,
  strict: boolean,
  fieldName: string,
): Record<string, string[]> {
  if (!isRecord(raw)) {
    if (strict) {
      throw new SidecarError("invalid_request", `"${fieldName}" 必须是 JSON 对象。`, 400);
    }
    return {};
  }
  const entries = Object.entries(raw);
  if (strict && entries.length > MAX_BINDING_KEYS) {
    throw new SidecarError(
      "invalid_request",
      `"${fieldName}" 最多包含 ${String(MAX_BINDING_KEYS)} 个绑定项。`,
      400,
    );
  }
  const out: Record<string, string[]> = {};
  for (const [rawKey, rawPackIds] of entries) {
    const key = normalizeBindingKey(rawKey, homeDir);
    if (!key) {
      if (strict) {
        throw new SidecarError(
          "invalid_request",
          `"${fieldName}" 包含无效的绑定键 "${rawKey}"。`,
          400,
        );
      }
      continue;
    }
    if (!Array.isArray(rawPackIds)) {
      if (strict) {
        throw new SidecarError(
          "invalid_request",
          `"${fieldName}.${key}" 必须是规范包 ID 数组。`,
          400,
        );
      }
      continue;
    }
    const packIds: string[] = [];
    const seen = new Set<string>();
    for (const rawId of rawPackIds) {
      if (typeof rawId !== "string") {
        if (strict) {
          throw new SidecarError("invalid_request", "规范包 ID 必须是字符串。", 400);
        }
        continue;
      }
      const id = rawId.trim();
      if (!SLUG_RE.test(id)) {
        if (strict) {
          throw new SidecarError("invalid_pack_id", `无效的规范包 ID："${id}"。`, 400);
        }
        continue;
      }
      if (seen.has(id)) continue;
      seen.add(id);
      packIds.push(id);
    }
    if (packIds.length > 0) {
      out[key] = packIds;
    }
  }
  return out;
}

function readBindingsFile(filePath: string, homeDir: string): BindingsFileData {
  if (!fs.existsSync(filePath)) {
    return defaultBindingsData();
  }
  let rawText: string;
  try {
    rawText = fs.readFileSync(filePath, "utf8");
  } catch {
    return defaultBindingsData();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return defaultBindingsData();
  }
  if (!isRecord(parsed)) {
    return defaultBindingsData();
  }
  return {
    version: 1,
    groups: parseGroups(parsed.groups, false),
    repoBindings: parseBindingsRecord(parsed.repoBindings, homeDir, false, "repoBindings"),
    projectBindings: parseBindingsRecord(parsed.projectBindings, homeDir, false, "projectBindings"),
  };
}

function writeBindingsFile(filePath: string, data: BindingsFileData): void {
  const payload = {
    version: 1 as const,
    groups: data.groups,
    repoBindings: data.repoBindings,
    projectBindings: data.projectBindings,
  };
  writeFileAtomicSync(filePath, `${JSON.stringify(payload, null, 2)}\n`, 0o644);
}

function parseOptionalNullableString(raw: unknown): string | null {
  return typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : null;
}

function parseOptionalReason(raw: unknown): RulebookPrepareReason | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return PREPARE_REASONS.has(trimmed) ? (trimmed as RulebookPrepareReason) : null;
}

function normalizePackIdArray(raw: unknown, strict: boolean, fieldName: string): string[] {
  if (!Array.isArray(raw)) {
    if (strict) {
      throw new SidecarError("invalid_request", `"${fieldName}" 必须是数组。`, 400);
    }
    return [];
  }
  if (strict && raw.length > MAX_THREAD_OVERRIDE_IDS) {
    throw new SidecarError(
      "invalid_request",
      `"${fieldName}" 最多包含 ${String(MAX_THREAD_OVERRIDE_IDS)} 项。`,
      400,
    );
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") {
      if (strict) {
        throw new SidecarError(
          "invalid_request",
          `"${fieldName}" 必须仅包含规范包 ID 字符串。`,
          400,
        );
      }
      continue;
    }
    const trimmed = item.trim();
    if (!SLUG_RE.test(trimmed)) {
      if (strict) {
        throw new SidecarError("invalid_pack_id", `无效的规范包 ID："${trimmed}"。`, 400);
      }
      continue;
    }
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function parseThreadState(raw: unknown): RulebookThreadState | null {
  if (!isRecord(raw)) return null;
  const pinnedPackIds = normalizePackIdArray(raw.pinnedPackIds, false, "pinnedPackIds");
  const suppressedPackIds = normalizePackIdArray(raw.suppressedPackIds, false, "suppressedPackIds");
  const lastInjectedSignature =
    typeof raw.lastInjectedSignature === "string" ? raw.lastInjectedSignature : null;
  const lastInjectedCompactionId = parseOptionalNullableString(raw.lastInjectedCompactionId);
  const lastInjectedProviderInstanceId = parseOptionalNullableString(
    raw.lastInjectedProviderInstanceId,
  );
  const lastInjectedMessageId = parseOptionalNullableString(raw.lastInjectedMessageId);
  const lastInjectedReason = parseOptionalReason(raw.lastInjectedReason);
  const lastInjectedAt = parseOptionalNullableString(raw.lastInjectedAt);
  const updatedAt =
    typeof raw.updatedAt === "string" && raw.updatedAt.trim()
      ? raw.updatedAt.trim()
      : new Date(0).toISOString();
  return {
    pinnedPackIds,
    suppressedPackIds,
    lastInjectedSignature,
    lastInjectedCompactionId,
    lastInjectedProviderInstanceId,
    lastInjectedMessageId,
    lastInjectedReason,
    lastInjectedAt,
    updatedAt,
  };
}

function readThreadStateFile(filePath: string): ThreadStateFileData {
  if (!fs.existsSync(filePath)) {
    return { version: 1, threads: {} };
  }
  let rawText: string;
  try {
    rawText = fs.readFileSync(filePath, "utf8");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new SidecarError("rulebooks_state_error", `无法读取规范包对话状态：${message}`, 500);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { version: 1, threads: {} };
  }
  if (!isRecord(parsed) || !isRecord(parsed.threads)) {
    return { version: 1, threads: {} };
  }
  const threads: Record<string, RulebookThreadState> = {};
  for (const [threadId, entry] of Object.entries(parsed.threads)) {
    const trimmed = threadId.trim();
    if (!trimmed) continue;
    const state = parseThreadState(entry);
    if (state) threads[trimmed] = state;
  }
  return { version: 1, threads };
}

function writeThreadStateFileAtomic(filePath: string, data: ThreadStateFileData): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const nonce = randomBytes(4).toString("hex");
  const tempPath = `${filePath}.${String(process.pid)}.${nonce}.tmp`;
  const serialized = `${JSON.stringify(data, null, 2)}\n`;
  try {
    fs.writeFileSync(tempPath, serialized, { encoding: "utf8", mode: 0o600 });
    fs.chmodSync(tempPath, 0o600);
    fs.renameSync(tempPath, filePath);
    fs.chmodSync(filePath, 0o600);
  } catch (error) {
    try {
      fs.unlinkSync(tempPath);
    } catch {
      // Best-effort temp cleanup.
    }
    const message = error instanceof Error ? error.message : String(error);
    throw new SidecarError("rulebooks_state_error", `写入规范包对话状态失败：${message}`, 500);
  }
}

function wasInjectedMessageUndelivered(
  t3StateDir: string | null,
  threadId: string,
  messageId: string | null,
): boolean {
  if (!t3StateDir || !messageId) return false;
  const dbPath = path.join(t3StateDir, "statev2.sqlite");
  if (!fs.existsSync(dbPath)) return false;
  let db: DatabaseSync | null = null;
  try {
    const url = pathToFileURL(dbPath);
    url.searchParams.set("mode", "ro");
    db = new DatabaseSync(url.href, { readOnly: true, timeout: 250 });
    db.exec("PRAGMA query_only = ON");
    db.exec("PRAGMA busy_timeout = 250");
    const row = db
      .prepare(
        `SELECT status
         FROM orchestration_v2_projection_runs
         WHERE thread_id = ?
           AND json_extract(payload_json, '$.userMessageId') = ?
         ORDER BY ordinal DESC
         LIMIT 1`,
      )
      .get(threadId, messageId) as { status?: unknown } | undefined;
    const status = typeof row?.status === "string" ? row.status : null;
    return status === "cancelled" || status === "failed" || status === "rolled_back";
  } catch {
    return false;
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // Ignore close failures on read-only handles.
      }
    }
  }
}

function listScriptFiles(packDir: string): string[] {
  const scriptsRoot = path.join(packDir, "scripts");
  if (!fs.existsSync(scriptsRoot)) return [];
  let realPackDir: string;
  try {
    realPackDir = fs.realpathSync(packDir);
  } catch {
    return [];
  }
  const files: string[] = [];
  const walk = (absDir: string, relPrefix: string, depth: number) => {
    if (depth > MAX_SCRIPT_DEPTH || files.length >= MAX_SCRIPT_FILES) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    const sorted = [...entries].toSorted((a, b) => a.name.localeCompare(b.name));
    for (const entry of sorted) {
      if (files.length >= MAX_SCRIPT_FILES) break;
      if (entry.name.startsWith(".")) continue;
      const fullPath = path.join(absDir, entry.name);
      let realEntry: string;
      let stats: fs.Stats;
      try {
        realEntry = fs.realpathSync(fullPath);
        stats = fs.statSync(realEntry);
      } catch {
        continue;
      }
      if (!isSameOrWithin(realPackDir, realEntry)) continue;
      const relPosix = `${relPrefix}/${entry.name}`;
      if (stats.isFile()) {
        files.push(relPosix);
      } else if (stats.isDirectory()) {
        walk(fullPath, relPosix, depth + 1);
      }
    }
  };
  walk(scriptsRoot, "scripts", 0);
  return files;
}

function truncateGuideText(text: string, maxChars = MAX_GUIDE_BLOCK_CHARS): string {
  if (text.length <= maxChars) return text;
  const suffix = "\n…（规范索引已按单轮上限截断，请直接通过上方路径读取完整规范）";
  const keep = Math.max(0, maxChars - suffix.length);
  return `${text.slice(0, keep).trimEnd()}${suffix}`;
}

function formatRulebooksGuideBlock(packs: readonly RulebookPackDetail[]): {
  readonly filename: "thread-rulebooks-guide.txt";
  readonly text: string;
} {
  const sections: string[] = [THREAD_GUIDE_HEADER];
  for (const pack of packs) {
    const lines: string[] = [`### ${pack.title} (${pack.id})`];
    if (pack.description.trim()) {
      lines.push(`- 触发场景：${pack.description.trim()}`);
    }
    if (pack.summaryLines.length > 0) {
      lines.push("- 硬约束摘要：");
      for (const summaryLine of pack.summaryLines.slice(0, MAX_SUMMARY_LINES)) {
        lines.push(`  - ${summaryLine}`);
      }
    }
    lines.push(`- 完整规范路径：${pack.skillPath}（涉及对应场景动手前必读全文）`);
    if (pack.scriptFiles.length > 0) {
      const packDir = path.dirname(pack.skillPath);
      const absScripts = pack.scriptFiles.map((rel) => path.join(packDir, rel));
      lines.push(`- 可用脚本：${absScripts.join("、")}`);
    }
    sections.push(lines.join("\n"));
  }
  return {
    filename: THREAD_GUIDE_FILENAME,
    text: truncateGuideText(sections.join("\n\n")),
  };
}

function buildClearedRulebooksGuideBlock(): {
  readonly filename: "thread-rulebooks-guide.txt";
  readonly text: string;
} {
  return {
    filename: THREAD_GUIDE_FILENAME,
    text: THREAD_GUIDE_CLEARED_TEXT,
  };
}

function computeRulebooksSignature(packs: readonly RulebookPackDetail[]): string {
  if (packs.length === 0) return "";
  const canonical = packs.map((pack) => ({
    id: pack.id,
    title: pack.title,
    description: pack.description,
    group: pack.group,
    summaryLines: pack.summaryLines,
    skillPath: pack.skillPath,
    scriptFiles: pack.scriptFiles,
    contentHash: sha256Hex(pack.rawMarkdown),
  }));
  return sha256Hex(JSON.stringify(canonical));
}

function parseHttpUrl(raw: unknown): URL | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || CONTROL_CHARS_RE.test(trimmed)) return null;
  if (!/^https?:\/\//iu.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed;
  } catch {
    return null;
  }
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

export class RulebooksService {
  readonly #rulebooksDir: string;
  readonly #packsDir: string;
  readonly #bindingsPath: string;
  readonly #gitignorePath: string;
  readonly #threadStatePath: string;
  readonly #homeDir: string;
  readonly #reposScanDir: string;
  readonly #t3StateDir: string | null;
  readonly #hindsightClient: Pick<HindsightClient, "getPage"> | null;
  readonly #magpie: Pick<MagpieClient, "get" | "call"> | null;
  readonly #magpieWrites: Pick<SerialQueue, "run"> | null;
  readonly #translateMarkdown:
    | ((input: {
        readonly content: string;
        readonly signal?: AbortSignal;
      }) => Promise<RulebookTranslateResponse>)
    | null;
  readonly #logger: Pick<Logger, "info" | "warn"> | null;
  readonly #now: () => number;

  #repoLock: Promise<unknown> = Promise.resolve();
  #threadStateLock: Promise<unknown> = Promise.resolve();

  constructor(options: RulebooksServiceOptions) {
    this.#homeDir = path.resolve(options.homeDir ?? os.homedir());
    this.#rulebooksDir = path.resolve(
      options.rulebooksDir ?? path.join(this.#homeDir, "agent-rules"),
    );
    this.#packsDir = path.join(this.#rulebooksDir, PACKS_DIRNAME);
    this.#bindingsPath = path.join(this.#rulebooksDir, BINDINGS_FILENAME);
    this.#gitignorePath = path.join(this.#rulebooksDir, GITIGNORE_FILENAME);
    this.#threadStatePath = path.join(
      path.resolve(options.workbenchDataDir),
      THREAD_STATE_FILENAME,
    );
    this.#reposScanDir = path.resolve(options.reposScanDir ?? path.join(this.#homeDir, "agent"));
    this.#t3StateDir = options.t3StateDir ? path.resolve(options.t3StateDir) : null;
    this.#hindsightClient = options.hindsightClient ?? null;
    this.#magpie = options.magpie ?? null;
    this.#magpieWrites = options.magpieWrites ?? null;
    this.#translateMarkdown = options.translateMarkdown ?? null;
    this.#logger = options.logger ?? null;
    this.#now = options.now ?? Date.now;
  }

  get rulebooksDir(): string {
    return this.#rulebooksDir;
  }

  #withRepoLock<T>(operation: () => Promise<T> | T): Promise<T> {
    const next = this.#repoLock.then(operation, operation);
    this.#repoLock = next.catch(() => undefined);
    return next;
  }

  #withThreadStateLock<T>(operation: () => Promise<T> | T): Promise<T> {
    const next = this.#threadStateLock.then(operation, operation);
    this.#threadStateLock = next.catch(() => undefined);
    return next;
  }

  async #runGit(args: readonly string[]): Promise<string> {
    try {
      const { stdout } = await execFileAsync("git", [...args], {
        cwd: this.#rulebooksDir,
        encoding: "utf8",
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: GIT_MAX_BUFFER,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      });
      return stdout;
    } catch (error) {
      const stderr =
        typeof error === "object" &&
        error !== null &&
        "stderr" in error &&
        typeof error.stderr === "string"
          ? error.stderr.trim()
          : "";
      const detail = stderr || (error instanceof Error ? error.message : String(error));
      throw new SidecarError("rulebooks_git_error", `规范仓 Git 操作失败：${detail}`, 500);
    }
  }

  async #runGitAllowFail(args: readonly string[]): Promise<{
    readonly ok: boolean;
    readonly stdout: string;
  }> {
    try {
      const { stdout } = await execFileAsync("git", [...args], {
        cwd: this.#rulebooksDir,
        encoding: "utf8",
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: GIT_MAX_BUFFER,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      });
      return { ok: true, stdout };
    } catch {
      return { ok: false, stdout: "" };
    }
  }

  async #ensureGitIdentity(): Promise<void> {
    const name = await this.#runGitAllowFail(["config", "--get", "user.name"]);
    if (!name.ok || !name.stdout.trim()) {
      await this.#runGit(["config", "--local", "user.name", "T3 Workbench"]);
    }
    const email = await this.#runGitAllowFail(["config", "--get", "user.email"]);
    if (!email.ok || !email.stdout.trim()) {
      await this.#runGit(["config", "--local", "user.email", "workbench@t3.local"]);
    }
  }

  async #commitAllIfDirty(message: string): Promise<string | null> {
    await this.#runGit(["add", "-A"]);
    const status = await this.#runGit(["status", "--porcelain"]);
    if (!status.trim()) {
      return null;
    }
    await this.#ensureGitIdentity();
    await this.#runGit(["commit", "-m", message]);
    const head = await this.#runGit(["rev-parse", "HEAD"]);
    return head.trim();
  }

  async #ensureRepoInitializedUnlocked(): Promise<void> {
    fs.mkdirSync(this.#rulebooksDir, { recursive: true });
    fs.mkdirSync(this.#packsDir, { recursive: true });

    const gitDir = path.join(this.#rulebooksDir, ".git");
    if (!fs.existsSync(gitDir)) {
      const initRes = await this.#runGitAllowFail(["init", "-b", "main"]);
      if (!initRes.ok) {
        await this.#runGit(["init"]);
      }
      await this.#ensureGitIdentity();
      if (!fs.existsSync(this.#gitignorePath)) {
        writeFileAtomicSync(this.#gitignorePath, DEFAULT_GITIGNORE_CONTENT, 0o644);
      }
      if (!fs.existsSync(this.#bindingsPath)) {
        writeBindingsFile(this.#bindingsPath, defaultBindingsData());
      }
      await this.#commitAllIfDirty("初始化规范仓");
      return;
    }

    await this.#ensureGitIdentity();
    let createdDefaults = false;
    if (!fs.existsSync(this.#gitignorePath)) {
      writeFileAtomicSync(this.#gitignorePath, DEFAULT_GITIGNORE_CONTENT, 0o644);
      createdDefaults = true;
    }
    if (!fs.existsSync(this.#bindingsPath)) {
      writeBindingsFile(this.#bindingsPath, defaultBindingsData());
      createdDefaults = true;
    }
    if (createdDefaults) {
      await this.#commitAllIfDirty("补齐规范仓基础配置");
    }
  }

  async ensureRepoInitialized(): Promise<{ readonly repoDir: string; readonly initialized: true }> {
    await this.#withRepoLock(() => this.#ensureRepoInitializedUnlocked());
    return { repoDir: this.#rulebooksDir, initialized: true };
  }

  #resolvePackDir(id: string): string {
    const validId = validateRulebookSlug(id, "id");
    const packDir = path.resolve(this.#packsDir, validId);
    if (!isSameOrWithin(this.#packsDir, packDir) || packDir === this.#packsDir) {
      throw new SidecarError("invalid_pack_id", "规范包路径非法。", 400);
    }
    return packDir;
  }

  #bindingsForPack(
    packId: string,
    bindings: BindingsFileData,
  ): {
    readonly boundRepos: readonly string[];
    readonly boundProjects: readonly string[];
  } {
    const boundRepos = Object.entries(bindings.repoBindings)
      .filter(([, ids]) => ids.includes(packId))
      .map(([repo]) => repo)
      .toSorted((a, b) => a.localeCompare(b));
    const boundProjects = Object.entries(bindings.projectBindings)
      .filter(([, ids]) => ids.includes(packId))
      .map(([project]) => project)
      .toSorted((a, b) => a.localeCompare(b));
    return { boundRepos, boundProjects };
  }

  #readPackDetailFromDisk(packId: string, bindings: BindingsFileData): RulebookPackDetail | null {
    const packDir = this.#resolvePackDir(packId);
    const skillPath = path.join(packDir, SKILL_FILENAME);
    if (!fs.existsSync(skillPath)) return null;
    let stat: fs.Stats;
    let rawMarkdown: string;
    try {
      const lstat = fs.lstatSync(skillPath);
      if (!lstat.isFile()) return null;
      stat = lstat;
      rawMarkdown = fs.readFileSync(skillPath, "utf8");
    } catch {
      return null;
    }

    const { frontmatter, body } = parseSkillMarkdown(rawMarkdown);
    const title = frontmatter.title ?? extractFirstHeading(body) ?? packId;
    const description = frontmatter.description ?? "";
    const group =
      frontmatter.group && SLUG_RE.test(frontmatter.group) ? frontmatter.group : DEFAULT_GROUP_ID;
    const scriptFiles = listScriptFiles(packDir);
    const { boundRepos, boundProjects } = this.#bindingsForPack(packId, bindings);

    return {
      id: packId,
      title,
      description,
      group,
      summaryLines: frontmatter.summaryLines,
      body,
      rawMarkdown,
      skillPath,
      hasScripts: scriptFiles.length > 0,
      scriptFiles,
      boundRepos,
      boundProjects,
      updatedAt: stat.mtime.toISOString(),
    };
  }

  #toSummary(detail: RulebookPackDetail): RulebookPackSummary {
    return {
      id: detail.id,
      title: detail.title,
      description: detail.description,
      group: detail.group,
      summaryLines: detail.summaryLines,
      skillPath: detail.skillPath,
      hasScripts: detail.hasScripts,
      scriptFiles: detail.scriptFiles,
      boundRepos: detail.boundRepos,
      boundProjects: detail.boundProjects,
      updatedAt: detail.updatedAt,
    };
  }

  #loadAllPackDetails(bindings: BindingsFileData): RulebookPackDetail[] {
    if (!fs.existsSync(this.#packsDir)) return [];
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(this.#packsDir, { withFileTypes: true });
    } catch {
      return [];
    }
    const groupOrderMap = new Map<string, number>();
    for (const group of bindings.groups) {
      groupOrderMap.set(group.id, group.order);
    }
    const packs: RulebookPackDetail[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (!SLUG_RE.test(entry.name)) continue;
      const detail = this.#readPackDetailFromDisk(entry.name, bindings);
      if (detail) packs.push(detail);
    }
    return packs.toSorted((left, right) => {
      const leftOrder = groupOrderMap.get(left.group) ?? Number.MAX_SAFE_INTEGER;
      const rightOrder = groupOrderMap.get(right.group) ?? Number.MAX_SAFE_INTEGER;
      if (leftOrder !== rightOrder) return leftOrder - rightOrder;
      return left.id.localeCompare(right.id);
    });
  }

  #scanAvailableRepos(): RulebookAvailableRepo[] {
    if (!fs.existsSync(this.#reposScanDir)) return [];
    let realHome: string;
    try {
      realHome = fs.realpathSync(this.#homeDir);
    } catch {
      realHome = this.#homeDir;
    }
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(this.#reposScanDir, { withFileTypes: true });
    } catch {
      return [];
    }
    const repos: RulebookAvailableRepo[] = [];
    for (const entry of entries) {
      if (repos.length >= MAX_AVAILABLE_REPOS) break;
      if (entry.name.startsWith(".")) continue;
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const candidatePath = path.join(this.#reposScanDir, entry.name);
      let realCandidate: string;
      let stats: fs.Stats;
      try {
        realCandidate = fs.realpathSync(candidatePath);
        stats = fs.statSync(realCandidate);
      } catch {
        continue;
      }
      if (!stats.isDirectory()) continue;
      if (!isSameOrWithin(realHome, realCandidate)) continue;
      if (!fs.existsSync(path.join(realCandidate, ".git"))) continue;
      repos.push({
        id: entry.name,
        name: entry.name,
        path: candidatePath,
      });
    }
    return repos.toSorted((a, b) => a.name.localeCompare(b.name));
  }

  #applyPackBindings(
    bindings: BindingsFileData,
    packId: string,
    input: { readonly repos?: readonly string[]; readonly projects?: readonly string[] },
  ): BindingsFileData {
    const repoBindings: Record<string, string[]> = {};
    for (const [k, ids] of Object.entries(bindings.repoBindings)) {
      repoBindings[k] = [...ids];
    }
    const projectBindings: Record<string, string[]> = {};
    for (const [k, ids] of Object.entries(bindings.projectBindings)) {
      projectBindings[k] = [...ids];
    }

    if (input.repos !== undefined) {
      const targetRepos = new Set<string>();
      for (const rawRepo of input.repos) {
        const key = normalizeBindingKey(rawRepo, this.#homeDir);
        if (!key) {
          throw new SidecarError("invalid_request", `无效的仓库绑定标识："${rawRepo}"。`, 400);
        }
        targetRepos.add(key);
      }
      for (const [repoKey, ids] of Object.entries(repoBindings)) {
        const filtered = ids.filter((id) => id !== packId);
        if (filtered.length > 0) {
          repoBindings[repoKey] = filtered;
        } else {
          delete repoBindings[repoKey];
        }
      }
      for (const repoKey of targetRepos) {
        const existing = repoBindings[repoKey] ?? [];
        if (!existing.includes(packId)) {
          repoBindings[repoKey] = [...existing, packId];
        }
      }
    }

    if (input.projects !== undefined) {
      const targetProjects = new Set<string>();
      for (const rawProject of input.projects) {
        const key = normalizeBindingKey(rawProject, this.#homeDir);
        if (!key) {
          throw new SidecarError("invalid_request", `无效的项目绑定标识："${rawProject}"。`, 400);
        }
        targetProjects.add(key);
      }
      for (const [projKey, ids] of Object.entries(projectBindings)) {
        const filtered = ids.filter((id) => id !== packId);
        if (filtered.length > 0) {
          projectBindings[projKey] = filtered;
        } else {
          delete projectBindings[projKey];
        }
      }
      for (const projKey of targetProjects) {
        const existing = projectBindings[projKey] ?? [];
        if (!existing.includes(packId)) {
          projectBindings[projKey] = [...existing, packId];
        }
      }
    }

    return {
      version: 1,
      groups: bindings.groups,
      repoBindings,
      projectBindings,
    };
  }

  async listOverview(): Promise<RulebooksOverviewResponse> {
    await this.ensureRepoInitialized();
    const bindings = readBindingsFile(this.#bindingsPath, this.#homeDir);
    const details = this.#loadAllPackDetails(bindings);
    return {
      repoDir: this.#rulebooksDir,
      initialized: fs.existsSync(path.join(this.#rulebooksDir, ".git")),
      groups: bindings.groups,
      packs: details.map((detail) => this.#toSummary(detail)),
      repoBindings: bindings.repoBindings,
      projectBindings: bindings.projectBindings,
      availableRepos: this.#scanAvailableRepos(),
    };
  }

  async getPack(id: string): Promise<RulebookPackDetail> {
    const validId = validateRulebookSlug(id, "id");
    await this.ensureRepoInitialized();
    const bindings = readBindingsFile(this.#bindingsPath, this.#homeDir);
    const detail = this.#readPackDetailFromDisk(validId, bindings);
    if (!detail) {
      throw new SidecarError("pack_not_found", `未找到规范包 "${validId}"。`, 404);
    }
    return detail;
  }

  async savePack(input: SaveRulebookPackInput): Promise<SaveRulebookPackResult> {
    const id = validateRulebookSlug(input.id, "id");
    if (input.body !== undefined && Buffer.byteLength(input.body, "utf8") > MAX_BODY_BYTES) {
      throw new SidecarError("content_too_large", "规范包正文超过 512 KB 上限。", 413);
    }
    const group =
      input.group !== undefined && input.group.trim() !== ""
        ? validateRulebookSlug(input.group, "group")
        : undefined;

    return this.#withRepoLock(async () => {
      await this.#ensureRepoInitializedUnlocked();
      const packDir = this.#resolvePackDir(id);
      const skillPath = path.join(packDir, SKILL_FILENAME);
      const bindings = readBindingsFile(this.#bindingsPath, this.#homeDir);
      const existing = this.#readPackDetailFromDisk(id, bindings);

      const title = (input.title?.replace(/\r?\n/gu, " ").trim() || existing?.title || id).slice(
        0,
        MAX_TITLE_CHARS,
      );
      const description = (
        input.description !== undefined
          ? input.description.replace(/\r?\n/gu, " ").trim()
          : (existing?.description ?? "")
      ).slice(0, MAX_DESCRIPTION_CHARS);
      const effectiveGroup = group ?? existing?.group ?? DEFAULT_GROUP_ID;
      const summaryLines =
        input.summaryLines !== undefined
          ? normalizeSummaryLines(input.summaryLines)
          : (existing?.summaryLines ?? []);
      const body = input.body !== undefined ? input.body : (existing?.body ?? "");

      const markdown = serializeSkillMarkdown({
        id,
        title,
        description,
        group: effectiveGroup,
        summaryLines,
        body,
      });

      fs.mkdirSync(packDir, { recursive: true });
      writeFileAtomicSync(skillPath, markdown, 0o644);

      let nextBindings = bindings;
      if (input.boundRepos !== undefined || input.boundProjects !== undefined) {
        nextBindings = this.#applyPackBindings(bindings, id, {
          ...(input.boundRepos !== undefined ? { repos: input.boundRepos } : {}),
          ...(input.boundProjects !== undefined ? { projects: input.boundProjects } : {}),
        });
        writeBindingsFile(this.#bindingsPath, nextBindings);
      }

      const defaultMsg = existing ? `更新规范包：${title} (${id})` : `新建规范包：${title} (${id})`;
      const commitMessage =
        input.commitMessage?.replace(/\r?\n/gu, " ").trim().slice(0, 120) || defaultMsg;
      const commitSha = await this.#commitAllIfDirty(commitMessage);

      const saved = this.#readPackDetailFromDisk(id, nextBindings);
      if (!saved) {
        throw new SidecarError("rulebooks_write_error", `保存规范包 "${id}" 后读取失败。`, 500);
      }
      return { pack: saved, commitSha };
    });
  }

  async deletePack(id: string): Promise<DeleteRulebookPackResult> {
    const validId = validateRulebookSlug(id, "id");
    return this.#withRepoLock(async () => {
      await this.#ensureRepoInitializedUnlocked();
      const packDir = this.#resolvePackDir(validId);
      const bindings = readBindingsFile(this.#bindingsPath, this.#homeDir);
      const existing = this.#readPackDetailFromDisk(validId, bindings);
      if (!existing && !fs.existsSync(packDir)) {
        throw new SidecarError("pack_not_found", `未找到规范包 "${validId}"。`, 404);
      }
      fs.rmSync(packDir, { recursive: true, force: true });

      const nextBindings = this.#applyPackBindings(bindings, validId, {
        repos: [],
        projects: [],
      });
      writeBindingsFile(this.#bindingsPath, nextBindings);

      const label = existing?.title ?? validId;
      const commitSha = await this.#commitAllIfDirty(`删除规范包：${label} (${validId})`);
      return { deleted: true, id: validId, commitSha };
    });
  }

  async saveGroups(groups: unknown): Promise<SaveGroupsResult> {
    const normalized = parseGroups(groups, true);
    return this.#withRepoLock(async () => {
      await this.#ensureRepoInitializedUnlocked();
      const bindings = readBindingsFile(this.#bindingsPath, this.#homeDir);
      const next: BindingsFileData = {
        version: 1,
        groups: normalized,
        repoBindings: bindings.repoBindings,
        projectBindings: bindings.projectBindings,
      };
      writeBindingsFile(this.#bindingsPath, next);
      const commitSha = await this.#commitAllIfDirty("更新规范包虚拟分组");
      return { groups: next.groups, commitSha };
    });
  }

  async updateBindings(input: UpdateBindingsInput): Promise<UpdateBindingsResult> {
    if (input.repoBindings === undefined && input.projectBindings === undefined) {
      throw new SidecarError(
        "invalid_request",
        '至少需要提供 "repoBindings" 或 "projectBindings"。',
        400,
      );
    }
    const nextRepos =
      input.repoBindings !== undefined
        ? parseBindingsRecord(input.repoBindings, this.#homeDir, true, "repoBindings")
        : undefined;
    const nextProjects =
      input.projectBindings !== undefined
        ? parseBindingsRecord(input.projectBindings, this.#homeDir, true, "projectBindings")
        : undefined;

    return this.#withRepoLock(async () => {
      await this.#ensureRepoInitializedUnlocked();
      const bindings = readBindingsFile(this.#bindingsPath, this.#homeDir);
      const next: BindingsFileData = {
        version: 1,
        groups: bindings.groups,
        repoBindings: nextRepos ?? bindings.repoBindings,
        projectBindings: nextProjects ?? bindings.projectBindings,
      };
      writeBindingsFile(this.#bindingsPath, next);
      const commitSha = await this.#commitAllIfDirty("更新规范包绑定关系");
      return {
        repoBindings: next.repoBindings,
        projectBindings: next.projectBindings,
        commitSha,
      };
    });
  }

  async setPackBindings(
    packId: string,
    input: SetPackBindingsInput,
  ): Promise<UpdateBindingsResult> {
    const validId = validateRulebookSlug(packId, "packId");
    if (input.repos === undefined && input.projects === undefined) {
      throw new SidecarError("invalid_request", '至少需要提供 "repos" 或 "projects"。', 400);
    }
    return this.#withRepoLock(async () => {
      await this.#ensureRepoInitializedUnlocked();
      const bindings = readBindingsFile(this.#bindingsPath, this.#homeDir);
      const existing = this.#readPackDetailFromDisk(validId, bindings);
      if (!existing) {
        throw new SidecarError("pack_not_found", `未找到规范包 "${validId}"。`, 404);
      }
      const next = this.#applyPackBindings(bindings, validId, input);
      writeBindingsFile(this.#bindingsPath, next);
      const commitSha = await this.#commitAllIfDirty(`更新规范包绑定：${validId}`);
      return {
        repoBindings: next.repoBindings,
        projectBindings: next.projectBindings,
        commitSha,
      };
    });
  }

  async listHistory(options?: {
    readonly packId?: string;
    readonly limit?: number;
  }): Promise<readonly RulebookCommitEntry[]> {
    await this.ensureRepoInitialized();
    const limit = Math.max(1, Math.min(MAX_HISTORY_LIMIT, Math.round(options?.limit ?? 30)));
    const args: string[] = [
      "log",
      `-n`,
      String(limit),
      "--name-only",
      "--format=%x1e%H%x1f%h%x1f%s%x1f%an%x1f%aI",
    ];
    if (options?.packId) {
      const validId = validateRulebookSlug(options.packId, "packId");
      args.push("--", `${PACKS_DIRNAME}/${validId}`);
    }
    const result = await this.#runGitAllowFail(args);
    if (!result.ok || !result.stdout.trim()) {
      return [];
    }
    const commits: RulebookCommitEntry[] = [];
    for (const chunk of result.stdout.split("\x1e")) {
      const trimmed = chunk.trim();
      if (!trimmed) continue;
      const lines = trimmed.split(/\r?\n/u);
      const header = lines[0] ?? "";
      const parts = header.split("\x1f");
      if (parts.length < 5) continue;
      const files = lines
        .slice(1)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
      commits.push({
        sha: parts[0]!,
        shortSha: parts[1]!,
        message: parts[2]!,
        author: parts[3]!,
        date: parts[4]!,
        files,
      });
    }
    return commits;
  }

  async getCommitDiff(sha: string): Promise<RulebookCommitDiff> {
    const validSha = validateSha(sha);
    await this.ensureRepoInitialized();
    const verified = await this.#runGitAllowFail(["rev-parse", "--verify", `${validSha}^{commit}`]);
    if (!verified.ok || !verified.stdout.trim()) {
      throw new SidecarError("commit_not_found", `未找到提交 "${validSha}"。`, 404);
    }
    const fullSha = verified.stdout.trim();
    const metaOut = await this.#runGit([
      "show",
      "-s",
      "--format=%H%x1f%h%x1f%s%x1f%an%x1f%aI",
      fullSha,
    ]);
    const parts = metaOut.trim().split("\x1f");
    const statOut = await this.#runGit(["show", "--stat", "--format=", fullSha]);
    const diffOut = await this.#runGit(["show", "--patch", "--format=", fullSha]);

    const truncated = diffOut.length > MAX_DIFF_CHARS;
    const diff = truncated
      ? `${diffOut.slice(0, MAX_DIFF_CHARS)}\n…（Diff 超过上限，已截断）`
      : diffOut;

    return {
      sha: parts[0] ?? fullSha,
      shortSha: parts[1] ?? fullSha.slice(0, 7),
      message: parts[2] ?? "",
      author: parts[3] ?? "",
      date: parts[4] ?? "",
      stat: statOut.trim(),
      diff: diff.trimEnd(),
      truncated,
    };
  }

  async rollbackToCommit(sha: string, packId?: string): Promise<RollbackRulebooksResult> {
    const validSha = validateSha(sha);
    const validPackId =
      packId !== undefined && packId.trim() !== "" ? validateRulebookSlug(packId, "packId") : null;

    return this.#withRepoLock(async () => {
      await this.#ensureRepoInitializedUnlocked();
      const verified = await this.#runGitAllowFail([
        "rev-parse",
        "--verify",
        `${validSha}^{commit}`,
      ]);
      if (!verified.ok || !verified.stdout.trim()) {
        throw new SidecarError("commit_not_found", `未找到提交 "${validSha}"。`, 404);
      }
      const fullSha = verified.stdout.trim();
      const shortSha = fullSha.slice(0, 7);

      if (validPackId !== null) {
        const packRel = `${PACKS_DIRNAME}/${validPackId}`;
        const treeCheck = await this.#runGit([
          "ls-tree",
          "-r",
          "--name-only",
          fullSha,
          "--",
          packRel,
        ]);
        if (!treeCheck.trim()) {
          throw new SidecarError(
            "pack_not_in_commit",
            `提交 ${shortSha} 中不存在规范包 "${validPackId}"。`,
            404,
          );
        }
        const packDir = this.#resolvePackDir(validPackId);
        fs.rmSync(packDir, { recursive: true, force: true });
        await this.#runGit(["checkout", fullSha, "--", packRel]);
        const commitSha = await this.#commitAllIfDirty(`回滚规范包 ${validPackId} 至 ${shortSha}`);
        return {
          rolledBackToSha: fullSha,
          shortSha,
          packId: validPackId,
          commitSha,
          changed: commitSha !== null,
        };
      }

      const rootTree = await this.#runGit(["ls-tree", "--name-only", fullSha]);
      const rootEntries = new Set(
        rootTree
          .split(/\r?\n/u)
          .map((line) => line.trim())
          .filter(Boolean),
      );
      fs.rmSync(this.#packsDir, { recursive: true, force: true });
      fs.mkdirSync(this.#packsDir, { recursive: true });
      if (rootEntries.has(PACKS_DIRNAME)) {
        await this.#runGit(["checkout", fullSha, "--", PACKS_DIRNAME]);
      }
      if (rootEntries.has(BINDINGS_FILENAME)) {
        await this.#runGit(["checkout", fullSha, "--", BINDINGS_FILENAME]);
      } else {
        writeBindingsFile(this.#bindingsPath, defaultBindingsData());
      }
      const commitSha = await this.#commitAllIfDirty(`回滚规范仓至 ${shortSha}`);
      return {
        rolledBackToSha: fullSha,
        shortSha,
        packId: null,
        commitSha,
        changed: commitSha !== null,
      };
    });
  }

  async importFromHindsightPage(
    input: ImportHindsightPageInput,
  ): Promise<ImportHindsightPageResult> {
    if (!this.#hindsightClient) {
      throw new SidecarError(
        "hindsight_unavailable",
        "Hindsight 客户端未配置，无法导入知识页。",
        503,
      );
    }
    const bankId = input.bankId.trim();
    const pageId = input.pageId.trim();
    if (!bankId || !pageId || CONTROL_CHARS_RE.test(bankId) || CONTROL_CHARS_RE.test(pageId)) {
      throw new SidecarError("invalid_request", '"bankId" and "pageId" are required.', 400);
    }
    const packId = validateRulebookSlug(input.packId, "packId");
    const group =
      input.group !== undefined && input.group.trim() !== ""
        ? validateRulebookSlug(input.group, "group")
        : DEFAULT_GROUP_ID;

    const page = await this.#hindsightClient.getPage(bankId, pageId, input.signal);
    if (!page) {
      throw new SidecarError("hindsight_page_not_found", "未找到对应的 Hindsight 知识页。", 404);
    }

    const title = (page.name.trim() || packId).slice(0, MAX_TITLE_CHARS);
    const rawBody = (page.body || page.markdown || "").trim();
    const parsedBody = page.body ? rawBody : parseSkillMarkdown(rawBody).body;
    const description = (
      page.description?.trim() || `从 Hindsight 知识页「${title}」导入的工程规范`
    ).slice(0, MAX_DESCRIPTION_CHARS);
    const summaryLines = extractInitialSummaryLines(parsedBody);

    const saved = await this.savePack({
      id: packId,
      title,
      description,
      group,
      summaryLines,
      body: parsedBody,
      ...(input.repos !== undefined ? { boundRepos: input.repos } : {}),
      ...(input.projects !== undefined ? { boundProjects: input.projects } : {}),
      commitMessage: `从 Hindsight 导入规范包：${title} (${packId})`,
    });

    return {
      pack: saved.pack,
      commitSha: saved.commitSha,
      importedFrom: {
        bankId,
        pageId: page.id,
        pageName: page.name,
      },
    };
  }

  #resolveThreadPackEntries(
    input: ThreadRulebooksContextInput,
    threadState: RulebookThreadState | null,
  ): {
    readonly items: readonly ResolvedThreadRulebookItem[];
    readonly activeDetails: readonly RulebookPackDetail[];
    readonly pinnedPackIds: readonly string[];
    readonly suppressedPackIds: readonly string[];
  } {
    const pinnedPackIds = threadState?.pinnedPackIds ?? [];
    const suppressedPackIds = threadState?.suppressedPackIds ?? [];
    if (!fs.existsSync(this.#rulebooksDir)) {
      return {
        items: [],
        activeDetails: [],
        pinnedPackIds,
        suppressedPackIds,
      };
    }

    const bindings = readBindingsFile(this.#bindingsPath, this.#homeDir);
    const allDetails = this.#loadAllPackDetails(bindings);
    const detailsById = new Map<string, RulebookPackDetail>(
      allDetails.map((pack) => [pack.id, pack]),
    );

    const repoNameCandidates = new Set<string>();
    const repoPathCandidates = new Set<string>();
    const projectCandidates = new Set<string>();

    if (input.projectId?.trim()) {
      projectCandidates.add(input.projectId.trim());
    }
    const normalizedWorkspaceRoot =
      input.workspaceRoot && input.workspaceRoot.trim()
        ? normalizePathLike(input.workspaceRoot, this.#homeDir)
        : null;
    if (normalizedWorkspaceRoot) {
      projectCandidates.add(normalizedWorkspaceRoot);
    }

    const hasExplicitRepos = input.repoNames !== undefined || input.repoPaths !== undefined;
    for (const rawName of input.repoNames ?? []) {
      const trimmed = rawName.trim();
      if (trimmed) repoNameCandidates.add(trimmed);
    }
    for (const rawPath of input.repoPaths ?? []) {
      const trimmed = rawPath.trim();
      if (!trimmed) continue;
      const normalized = normalizePathLike(trimmed, this.#homeDir);
      repoPathCandidates.add(normalized);
      const base = path.basename(normalized);
      if (base) repoNameCandidates.add(base);
    }
    if (!hasExplicitRepos && normalizedWorkspaceRoot) {
      repoPathCandidates.add(normalizedWorkspaceRoot);
      const base = path.basename(normalizedWorkspaceRoot);
      if (base) repoNameCandidates.add(base);
    }

    const matchedReposByPack = new Map<string, Set<string>>();
    for (const [repoKey, packIds] of Object.entries(bindings.repoBindings)) {
      const matched = isPathLikeKey(repoKey)
        ? repoPathCandidates.has(normalizePathLike(repoKey, this.#homeDir))
        : repoNameCandidates.has(repoKey);
      if (!matched) continue;
      for (const packId of packIds) {
        if (!detailsById.has(packId)) continue;
        let set = matchedReposByPack.get(packId);
        if (!set) {
          set = new Set<string>();
          matchedReposByPack.set(packId, set);
        }
        set.add(repoKey);
      }
    }

    const projectMatchedPacks = new Set<string>();
    for (const [projKey, packIds] of Object.entries(bindings.projectBindings)) {
      const matched = isPathLikeKey(projKey)
        ? projectCandidates.has(normalizePathLike(projKey, this.#homeDir))
        : projectCandidates.has(projKey);
      if (!matched) continue;
      for (const packId of packIds) {
        if (detailsById.has(packId)) {
          projectMatchedPacks.add(packId);
        }
      }
    }

    const pinnedSet = new Set(pinnedPackIds.filter((id) => detailsById.has(id)));
    const suppressedSet = new Set(suppressedPackIds);

    const items: ResolvedThreadRulebookItem[] = [];
    const activeDetails: RulebookPackDetail[] = [];

    for (const detail of allDetails) {
      const repoMatches = matchedReposByPack.get(detail.id);
      const fromRepo = repoMatches !== undefined && repoMatches.size > 0;
      const fromProject = projectMatchedPacks.has(detail.id);
      const fromPinned = pinnedSet.has(detail.id);

      if (!fromRepo && !fromProject && !fromPinned) continue;

      let source: RulebookThreadSource;
      if (fromRepo) {
        source = "repo";
      } else if (fromProject) {
        source = "project";
      } else {
        source = "thread_pinned";
      }

      const suppressed = suppressedSet.has(detail.id);
      if (source === "thread_pinned" && suppressed) {
        continue;
      }

      items.push({
        pack: this.#toSummary(detail),
        source,
        matchedRepos: repoMatches ? [...repoMatches].toSorted((a, b) => a.localeCompare(b)) : [],
        suppressed,
      });
      if (!suppressed) {
        activeDetails.push(detail);
      }
    }

    return {
      items,
      activeDetails,
      pinnedPackIds,
      suppressedPackIds,
    };
  }

  #buildThreadResolveResponse(
    input: ThreadRulebooksContextInput,
    threadId: string,
    threadState: RulebookThreadState | null,
  ): RulebookThreadResolveResponse {
    const resolved = this.#resolveThreadPackEntries(input, threadState);
    const currentSignature = computeRulebooksSignature(resolved.activeDetails);
    const rawLastSignature = threadState?.lastInjectedSignature ?? null;
    const lastCompactionId = threadState?.lastInjectedCompactionId ?? null;
    const lastProviderInstanceId = threadState?.lastInjectedProviderInstanceId ?? null;
    const lastMessageId = threadState?.lastInjectedMessageId ?? null;
    const lastReason = threadState?.lastInjectedReason ?? null;
    const lastInjectedAt = threadState?.lastInjectedAt ?? null;

    const undelivered =
      rawLastSignature !== null &&
      wasInjectedMessageUndelivered(this.#t3StateDir, threadId, lastMessageId);
    const lastSignature = undelivered ? null : rawLastSignature;

    const latestCompactionId = input.latestCompactionId?.trim() || null;
    const providerInstanceId = input.providerInstanceId?.trim() || null;

    const compactionChanged =
      latestCompactionId !== null &&
      latestCompactionId !== lastCompactionId &&
      currentSignature !== "";
    const providerChanged =
      providerInstanceId !== null &&
      lastProviderInstanceId !== null &&
      providerInstanceId !== lastProviderInstanceId &&
      currentSignature !== "";

    const pendingInjection =
      lastSignature === null
        ? currentSignature !== ""
        : currentSignature !== lastSignature || compactionChanged || providerChanged;

    return {
      threadId,
      items: resolved.items,
      pinnedPackIds: resolved.pinnedPackIds,
      suppressedPackIds: resolved.suppressedPackIds,
      activeCount: resolved.activeDetails.length,
      pendingInjection,
      lastInjectedAt: undelivered ? null : lastInjectedAt,
      lastInjectedReason: undelivered ? null : lastReason,
    };
  }

  getThreadRulebooks(input: ThreadRulebooksContextInput): RulebookThreadResolveResponse {
    const threadId = validateThreadId(input.threadId);
    const storeData = readThreadStateFile(this.#threadStatePath);
    const threadState = storeData.threads[threadId] ?? null;
    return this.#buildThreadResolveResponse(input, threadId, threadState);
  }

  async setThreadOverrides(
    input: SetThreadRulebookOverridesInput,
  ): Promise<RulebookThreadResolveResponse> {
    const threadId = validateThreadId(input.threadId);
    const pinnedPackIds = normalizePackIdArray(input.pinnedPackIds, true, "pinnedPackIds");
    const suppressedPackIds = normalizePackIdArray(
      input.suppressedPackIds,
      true,
      "suppressedPackIds",
    );

    const savedState = await this.#withThreadStateLock(() => {
      const data = readThreadStateFile(this.#threadStatePath);
      const existing = data.threads[threadId];
      const nextState: RulebookThreadState = {
        pinnedPackIds,
        suppressedPackIds,
        lastInjectedSignature: existing?.lastInjectedSignature ?? null,
        lastInjectedCompactionId: existing?.lastInjectedCompactionId ?? null,
        lastInjectedProviderInstanceId: existing?.lastInjectedProviderInstanceId ?? null,
        lastInjectedMessageId: existing?.lastInjectedMessageId ?? null,
        lastInjectedReason: existing?.lastInjectedReason ?? null,
        lastInjectedAt: existing?.lastInjectedAt ?? null,
        updatedAt: new Date(this.#now()).toISOString(),
      };
      const threads: Record<string, RulebookThreadState> = {
        ...data.threads,
        [threadId]: nextState,
      };
      writeThreadStateFileAtomic(this.#threadStatePath, { version: 1, threads });
      return nextState;
    });

    return this.#buildThreadResolveResponse(input, threadId, savedState);
  }

  prepareSend(input: PrepareThreadRulebooksSendInput): RulebookPrepareSendResponse {
    const threadId = validateThreadId(input.threadId);
    const storeData = readThreadStateFile(this.#threadStatePath);
    const threadState = storeData.threads[threadId] ?? null;
    const resolved = this.#resolveThreadPackEntries(input, threadState);
    const activeDetails = resolved.activeDetails;
    const activePackIds = activeDetails.map((pack) => pack.id);
    const currentSignature = computeRulebooksSignature(activeDetails);

    const rawLastSignature = threadState?.lastInjectedSignature ?? null;
    const lastCompactionId = threadState?.lastInjectedCompactionId ?? null;
    const lastProviderInstanceId = threadState?.lastInjectedProviderInstanceId ?? null;
    const lastMessageId = threadState?.lastInjectedMessageId ?? null;

    const undelivered =
      rawLastSignature !== null &&
      wasInjectedMessageUndelivered(this.#t3StateDir, threadId, lastMessageId);
    const lastSignature = undelivered ? null : rawLastSignature;

    const latestCompactionId = input.latestCompactionId?.trim() || null;
    const providerInstanceId = input.providerInstanceId?.trim() || null;

    if (lastSignature === null && currentSignature === "") {
      return {
        shouldInject: false,
        activeCount: 0,
        activePackIds: [],
      };
    }

    let reason: RulebookPrepareReason | null = null;
    if (lastSignature === null && currentSignature !== "") {
      reason = "first_turn";
    } else if (input.freshSession === true && currentSignature !== "") {
      reason = "fresh_session";
    } else if (input.forceCompaction === true && currentSignature !== "") {
      reason = "compaction";
    } else if (
      latestCompactionId !== null &&
      latestCompactionId !== lastCompactionId &&
      currentSignature !== ""
    ) {
      reason = "compaction";
    } else if (
      providerInstanceId !== null &&
      lastProviderInstanceId !== null &&
      providerInstanceId !== lastProviderInstanceId &&
      currentSignature !== ""
    ) {
      reason = "provider_changed";
    } else if (currentSignature !== lastSignature) {
      if (currentSignature !== "") {
        reason = "changed";
      } else if (lastSignature !== "") {
        reason = "cleared";
      }
    }

    if (reason === null) {
      return {
        shouldInject: false,
        activeCount: activeDetails.length,
        activePackIds,
      };
    }

    if (reason === "cleared") {
      return {
        shouldInject: true,
        reason,
        activeCount: 0,
        activePackIds: [],
        block: buildClearedRulebooksGuideBlock(),
        commitState: {
          signature: "",
          compactionId: latestCompactionId,
          providerInstanceId,
          reason,
        },
      };
    }

    return {
      shouldInject: true,
      reason,
      activeCount: activeDetails.length,
      activePackIds,
      block: formatRulebooksGuideBlock(activeDetails),
      commitState: {
        signature: currentSignature,
        compactionId: latestCompactionId,
        providerInstanceId,
        reason,
      },
    };
  }

  async markInjected(input: MarkRulebooksInjectedInput): Promise<RulebookMarkInjectedResponse> {
    const threadId = validateThreadId(input.threadId);
    const compactionId = parseOptionalNullableString(input.compactionId);
    const providerInstanceId = parseOptionalNullableString(input.providerInstanceId);
    const messageId = parseOptionalNullableString(input.messageId);
    const reason = parseOptionalReason(input.reason);

    const saved = await this.#withThreadStateLock(() => {
      const data = readThreadStateFile(this.#threadStatePath);
      const existing = data.threads[threadId];
      const nowIso = new Date(this.#now()).toISOString();
      const nextState: RulebookThreadState = {
        pinnedPackIds: existing?.pinnedPackIds ?? [],
        suppressedPackIds: existing?.suppressedPackIds ?? [],
        lastInjectedSignature: input.signature,
        lastInjectedCompactionId: compactionId,
        lastInjectedProviderInstanceId:
          input.providerInstanceId !== undefined
            ? providerInstanceId
            : (existing?.lastInjectedProviderInstanceId ?? null),
        lastInjectedMessageId:
          input.messageId !== undefined ? messageId : (existing?.lastInjectedMessageId ?? null),
        lastInjectedReason:
          input.reason !== undefined ? reason : (existing?.lastInjectedReason ?? null),
        lastInjectedAt: nowIso,
        updatedAt: nowIso,
      };
      const threads: Record<string, RulebookThreadState> = {
        ...data.threads,
        [threadId]: nextState,
      };
      writeThreadStateFileAtomic(this.#threadStatePath, { version: 1, threads });
      return nextState;
    });

    return {
      ok: true,
      threadId,
      lastInjectedSignature: saved.lastInjectedSignature ?? "",
      lastInjectedCompactionId: saved.lastInjectedCompactionId,
      lastInjectedProviderInstanceId: saved.lastInjectedProviderInstanceId,
      lastInjectedMessageId: saved.lastInjectedMessageId,
      lastInjectedReason: saved.lastInjectedReason,
      lastInjectedAt: saved.lastInjectedAt ?? saved.updatedAt,
    };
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
      void this.#logger?.warn("rulebooks.magpie_list_failed", { reason });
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

  async translateContent(input: {
    readonly content?: string;
    readonly packId?: string;
    readonly signal?: AbortSignal;
  }): Promise<RulebookTranslateResponse> {
    if (!this.#translateMarkdown) {
      throw new SidecarError("unavailable", "翻译服务未配置。", 503);
    }
    let content = typeof input.content === "string" ? input.content : "";
    if (!content.trim() && input.packId) {
      const pack = await this.getPack(input.packId);
      content = pack.body || pack.rawMarkdown;
    }
    if (!content.trim()) {
      throw new SidecarError("invalid_request", "缺少需要翻译的规范正文。", 400);
    }
    return this.#translateMarkdown({
      content,
      ...(input.signal ? { signal: input.signal } : {}),
    });
  }
}
