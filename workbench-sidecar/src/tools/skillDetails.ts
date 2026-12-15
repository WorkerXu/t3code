import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { SidecarError } from "../errors.ts";
import { extractGeminiText } from "../shared/geminiClient.ts";
import type { Logger } from "../shared/logger.ts";
import type { ModelService } from "../shared/modelService.ts";
import {
  parseSkillMdDisableModelInvocation,
  parseYamlBoolean,
  readSkillManualPolicy,
} from "../skills/manualConfig.ts";
import { parseSkillMarkdown, type SkillFrontmatterEntry } from "../skills/skills-sh.ts";
import { isRecord } from "../util.ts";
import type {
  AntigravityBuiltInSkillEntry,
  AntigravityBuiltInSkillsResponse,
  LocalSkillDetailResponse,
  LocalSkillManualPolicy,
  LocalSkillPoliciesResponse,
  LocalSkillTranslateResponse,
  ToolDescriptionTranslateItem,
  ToolDescriptionTranslateResponse,
} from "./types.ts";

const MAX_LOCAL_SKILL_BYTES = 128 * 1024;
const MAX_SKILL_POLICY_PATHS = 256;
const MAX_TRANSLATE_MARKDOWN_CHARS = 128 * 1024;
const TRANSLATE_MARKDOWN_CHUNK_CHARS = 8_000;
const MAX_FRONTMATTER_ENTRIES = 24;
const MAX_FRONTMATTER_VALUE_CHARS = 2048;
const MAX_BATCH_DESCRIPTION_ITEMS = 128;
const MAX_DESCRIPTION_CHARS = 1000;
const BATCH_CHUNK_SIZE = 28;
const MAX_DETAIL_TRANSLATION_CACHE = 120;
const MAX_DESCRIPTION_TRANSLATION_CACHE = 1000;

const DETAIL_CACHE_FILE = "skill-detail-translations.json";
const DESCRIPTION_CACHE_FILE = "tool-description-translations.json";

const NON_TRANSLATABLE_FRONTMATTER_KEYS: ReadonlySet<string> = new Set([
  "name",
  "id",
  "slug",
  "version",
  "license",
  "author",
  "authors",
  "homepage",
  "repository",
  "repo",
  "source",
  "url",
  "model",
  "context",
  "agent",
  "hooks",
  "allowed-tools",
  "allowed_tools",
  "disable-model-invocation",
  "disable_model_invocation",
  "user-invocable",
  "user_invocable",
  "compatibility",
  "argument-hint",
  "argument_hint",
  "tags",
  "category",
  "icon",
  "color",
]);

const ALWAYS_TRANSLATABLE_FRONTMATTER_KEYS: ReadonlySet<string> = new Set([
  "description",
  "short-description",
  "short_description",
  "summary",
  "when-to-use",
  "when_to_use",
  "usage",
  "trigger",
  "triggers",
  "hint",
  "note",
  "notes",
  "title",
  "subtitle",
]);

const SKILL_MARKDOWN_TRANSLATION_SYSTEM_PROMPT =
  "你是一位专业的技术文档翻译助手。请将用户提供的 Markdown / SKILL.md 文档完整翻译为自然流畅的简体中文。严格保留所有 Markdown 结构（标题、列表、表格、链接、引用）、代码块（围栏代码块内的代码不要翻译）、行内代码、CLI 命令、文件路径、环境变量和 YAML 键名。只输出翻译后的 Markdown 内容，不要添加额外说明或外层代码围栏。";

const FRONTMATTER_TRANSLATION_SYSTEM_PROMPT =
  '你是专业的技术文档翻译助手。请把输入 JSON 数组中每条 Skill 元数据的 value 翻译为自然、简洁、准确的简体中文。保留产品名、工具名、CLI 命令、文件路径和专有标识符。严格返回 JSON 对象 {"items":[{"key":"...","value":"..."}]}，保持原有 key 不变。';

const DESCRIPTION_BATCH_SYSTEM_PROMPT =
  '你是专业的技术文档翻译助手。请把输入 JSON 数组中每条工具/Skill 英文简介翻译为自然、简洁、准确的简体中文（适合在工具选择列表和悬停卡片里快速阅读）。保留工具名、产品名、命令、扩展名等专有名词，不要加多余前缀或解释。严格返回 JSON 对象 {"items":[{"hash":"...","translated":"..."}]}，保持每个 hash 原样对应。';

type DetailCacheEntry = {
  readonly translatedMarkdown: string;
  readonly translatedFrontmatter: Readonly<Record<string, string>>;
  readonly updatedAt: string;
};

type DescriptionCacheEntry = {
  readonly translated: string;
  readonly updatedAt: string;
};

interface StoredDetailTranslationCache {
  readonly version: 1;
  readonly entries: Record<string, DetailCacheEntry>;
}

interface StoredDescriptionTranslationCache {
  readonly version: 1;
  readonly entries: Record<string, DescriptionCacheEntry>;
}

export interface LocalSkillDetailServiceOptions {
  readonly homeDir: string;
  readonly t3StateDir: string;
  readonly workbenchDataDir: string;
  readonly modelService?: ModelService;
  readonly allowedRoots?: readonly string[];
  readonly logger?: Pick<Logger, "info" | "warn">;
  readonly now?: () => number;
}

function sha256Short(text: string): string {
  return crypto.createHash("sha256").update(text).digest("hex").slice(0, 24);
}

function normalizeForHash(text: string): string {
  return text.replace(/\r\n/gu, "\n").trim();
}

function stripNonProseForLangCheck(text: string): string {
  return text
    .replace(/```[\s\S]*?```/gu, " ")
    .replace(/`[^`]+`/gu, " ")
    .replace(/https?:\/\/\S+/gu, " ");
}

function countProseChars(text: string): {
  readonly cjkCount: number;
  readonly latinWordCount: number;
} {
  const cleaned = stripNonProseForLangCheck(text).trim();
  if (!cleaned) return { cjkCount: 0, latinWordCount: 0 };
  const cjkMatches = cleaned.match(/[\u4e00-\u9fff]/gu);
  const latinWords = cleaned.match(/[A-Za-z]{3,}/gu);
  return {
    cjkCount: cjkMatches ? cjkMatches.length : 0,
    latinWordCount: latinWords ? latinWords.length : 0,
  };
}

/**
 * Returns true when text already reads primarily in Chinese or contains no
 * meaningful English prose worth sending to an LLM for translation.
 */
export function isPredominantlyChinese(text: string): boolean {
  const { cjkCount, latinWordCount } = countProseChars(text);
  if (latinWordCount === 0) return true;
  if (cjkCount >= 4 && cjkCount >= latinWordCount * 2) return true;
  return false;
}

function isLikelyUntranslatedEcho(sourceChunk: string, translatedChunk: string): boolean {
  const sourceStats = countProseChars(sourceChunk);
  if (sourceStats.latinWordCount < 8) return false;
  if (isPredominantlyChinese(translatedChunk)) return false;
  const outStats = countProseChars(translatedChunk);
  if (outStats.cjkCount < 4) return true;
  if (
    outStats.latinWordCount >= Math.ceil(sourceStats.latinWordCount * 0.65) &&
    outStats.cjkCount < outStats.latinWordCount * 0.4
  ) {
    return true;
  }
  return false;
}

interface MarkdownAtomicBlock {
  readonly text: string;
  readonly fenced: boolean;
}

function splitSectionIntoAtomicBlocks(section: string): MarkdownAtomicBlock[] {
  const lines = section.split("\n");
  const blocks: MarkdownAtomicBlock[] = [];
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;
  let buffer: string[] = [];

  const flushNonFence = () => {
    const text = buffer.join("\n").trim();
    if (text) {
      blocks.push({ text, fenced: false });
    }
    buffer = [];
  };

  for (const line of lines) {
    if (fenceChar !== null) {
      buffer.push(line);
      const closePattern = new RegExp(`^\\s{0,3}${fenceChar}{${String(fenceLen)},}\\s*$`, "u");
      if (closePattern.test(line)) {
        const text = buffer.join("\n").trim();
        if (text) {
          blocks.push({ text, fenced: true });
        }
        buffer = [];
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }

    const openMatch = /^\s{0,3}(`{3,}|~{3,})/u.exec(line);
    if (openMatch?.[1]) {
      flushNonFence();
      fenceChar = openMatch[1][0] as "`" | "~";
      fenceLen = openMatch[1].length;
      buffer.push(line);
      continue;
    }

    if (!line.trim()) {
      flushNonFence();
      continue;
    }

    buffer.push(line);
  }

  if (buffer.length > 0) {
    const text = buffer.join("\n").trim();
    if (text) {
      blocks.push({ text, fenced: fenceChar !== null });
    }
  }

  return blocks;
}

function splitOversizedNonFenceBlock(block: string, maxChunkChars: number): string[] {
  if (block.length <= maxChunkChars) return [block];
  const lines = block.split("\n");
  const out: string[] = [];
  let current = "";
  for (const line of lines) {
    if (!current) {
      current = line;
      continue;
    }
    if (current.length + 1 + line.length > maxChunkChars) {
      out.push(current);
      current = line;
    } else {
      current = `${current}\n${line}`;
    }
  }
  if (current) out.push(current);
  return out;
}

/**
 * Splits long Markdown documents into translation chunks of at most `maxChunkChars`
 * along Markdown headings and blank-line paragraph boundaries, never splitting
 * inside fenced code blocks (``` or ~~~).
 */
export function splitMarkdownForTranslation(
  markdown: string,
  maxChunkChars = TRANSLATE_MARKDOWN_CHUNK_CHARS,
): string[] {
  const normalized = markdown.replace(/\r\n?/gu, "\n").trim();
  if (!normalized) return [];
  const limit = Math.max(1000, maxChunkChars);
  if (normalized.length <= limit) return [normalized];

  // Phase 1: split on Markdown headings outside fenced code blocks.
  const lines = normalized.split("\n");
  const sections: string[] = [];
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;
  let currentLines: string[] = [];

  for (const line of lines) {
    if (fenceChar !== null) {
      currentLines.push(line);
      const closePattern = new RegExp(`^\\s{0,3}${fenceChar}{${String(fenceLen)},}\\s*$`, "u");
      if (closePattern.test(line)) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }

    const openMatch = /^\s{0,3}(`{3,}|~{3,})/u.exec(line);
    if (openMatch?.[1]) {
      fenceChar = openMatch[1][0] as "`" | "~";
      fenceLen = openMatch[1].length;
      currentLines.push(line);
      continue;
    }

    if (/^\s{0,3}#{1,6}\s+\S/u.test(line) && currentLines.length > 0) {
      const sectionText = currentLines.join("\n").trim();
      if (sectionText) sections.push(sectionText);
      currentLines = [line];
      continue;
    }

    currentLines.push(line);
  }
  if (currentLines.length > 0) {
    const sectionText = currentLines.join("\n").trim();
    if (sectionText) sections.push(sectionText);
  }

  // Phase 2: expand oversized sections on blank-line boundaries while keeping fences atomic.
  const units: string[] = [];
  for (const section of sections) {
    if (section.length <= limit) {
      units.push(section);
      continue;
    }
    const blocks = splitSectionIntoAtomicBlocks(section);
    for (const block of blocks) {
      if (block.fenced || block.text.length <= limit) {
        units.push(block.text);
      } else {
        units.push(...splitOversizedNonFenceBlock(block.text, limit));
      }
    }
  }

  // Phase 3: greedily pack consecutive units into chunks up to `limit`.
  const chunks: string[] = [];
  let current = "";
  for (const unit of units) {
    if (!current) {
      current = unit;
      continue;
    }
    if (current.length + 2 + unit.length > limit) {
      chunks.push(current);
      current = unit;
    } else {
      current = `${current}\n\n${unit}`;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

export function sanitizeFrontmatterEntries(raw: unknown): SkillFrontmatterEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: SkillFrontmatterEntry[] = [];
  for (const item of raw) {
    if (out.length >= MAX_FRONTMATTER_ENTRIES) break;
    if (!isRecord(item)) continue;
    const key = typeof item.key === "string" ? item.key.trim().slice(0, 80) : "";
    const value =
      typeof item.value === "string"
        ? item.value.replace(/\r\n/gu, "\n").trim().slice(0, MAX_FRONTMATTER_VALUE_CHARS)
        : "";
    if (!key || !value) continue;
    out.push({ key, value });
  }
  return out;
}

export function selectTranslatableFrontmatter(
  entries: ReadonlyArray<SkillFrontmatterEntry>,
): SkillFrontmatterEntry[] {
  const out: SkillFrontmatterEntry[] = [];
  for (const entry of entries) {
    const keyLower = entry.key.trim().toLowerCase();
    const value = entry.value.trim();
    if (!keyLower || !value) continue;
    if (NON_TRANSLATABLE_FRONTMATTER_KEYS.has(keyLower)) continue;
    if (isPredominantlyChinese(value)) continue;
    if (ALWAYS_TRANSLATABLE_FRONTMATTER_KEYS.has(keyLower)) {
      out.push({ key: entry.key, value });
      continue;
    }
    if (value.length < 12) continue;
    if (/^(?:https?:\/\/|\/|~\/|\.{1,2}\/|true$|false$|-?\d+(?:\.\d+)?$)/iu.test(value)) {
      continue;
    }
    if (!/\s/u.test(value)) continue;
    out.push({ key: entry.key, value });
  }
  return out;
}

function parseJsonObjectLoose(rawText: string): Record<string, unknown> | null {
  let trimmed = rawText.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("```")) {
    trimmed = trimmed
      .replace(/^```(?:json)?\s*/iu, "")
      .replace(/\s*```$/u, "")
      .trim();
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return isRecord(parsed) ? parsed : null;
  } catch {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        const parsed: unknown = JSON.parse(trimmed.slice(start, end + 1));
        return isRecord(parsed) ? parsed : null;
      } catch {
        return null;
      }
    }
    return null;
  }
}

export async function translateFrontmatterEntries(
  modelService: ModelService,
  entries: ReadonlyArray<SkillFrontmatterEntry>,
  signal?: AbortSignal,
): Promise<Readonly<Record<string, string>>> {
  const candidates = selectTranslatableFrontmatter(entries);
  if (candidates.length === 0) return {};

  const rawResponse = await modelService.generateContent({
    systemInstruction: FRONTMATTER_TRANSLATION_SYSTEM_PROMPT,
    prompt: JSON.stringify({ items: candidates }),
    responseSchema: {
      type: "OBJECT",
      properties: {
        items: {
          type: "ARRAY",
          items: {
            type: "OBJECT",
            properties: {
              key: { type: "STRING" },
              value: { type: "STRING" },
            },
            required: ["key", "value"],
          },
        },
      },
      required: ["items"],
    },
    temperature: 0.1,
    maxOutputTokens: 2048,
    timeoutMs: 25_000,
    ...(signal ? { signal } : {}),
  });

  const text = extractGeminiText(rawResponse) ?? "";
  const parsed = parseJsonObjectLoose(text);
  if (!parsed || !Array.isArray(parsed.items)) return {};
  const allowedKeys = new Set(candidates.map((item) => item.key));
  const result: Record<string, string> = {};
  for (const item of parsed.items) {
    if (!isRecord(item)) continue;
    const key = typeof item.key === "string" ? item.key.trim() : "";
    const value = typeof item.value === "string" ? item.value.trim() : "";
    if (!key || !value || !allowedKeys.has(key)) continue;
    result[key] = value;
  }
  return result;
}

function isInsideRoot(target: string, root: string): boolean {
  const normalizedTarget = path.resolve(target);
  const normalizedRoot = path.resolve(root);
  return (
    normalizedTarget === normalizedRoot ||
    normalizedTarget.startsWith(`${normalizedRoot}${path.sep}`)
  );
}

function isLogicalSkillPath(resolvedRequestPath: string, roots: readonly string[]): boolean {
  if (!roots.some((root) => isInsideRoot(resolvedRequestPath, root))) {
    return false;
  }
  const normalized = resolvedRequestPath.replace(/\\/gu, "/").toLowerCase();
  if (!normalized.endsWith("/skill.md")) return false;
  return (
    normalized.includes("/.claude/skills/") ||
    normalized.includes("/.claude/plugins/") ||
    normalized.includes("/.codex/skills/") ||
    normalized.includes("/.codex/plugins/") ||
    normalized.includes("/.agents/skills/") ||
    normalized.includes("/.agents/plugins/") ||
    normalized.includes("/.gemini/skills/") ||
    normalized.includes("/.gemini/config/skills/") ||
    normalized.includes("/.grok/skills/") ||
    normalized.includes("/.config/magpie/") ||
    normalized.includes("/providers/antigravity/") ||
    normalized.includes("/skills/")
  );
}

function writeAtomicJson(filePath: string, payload: unknown): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tempPath = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(tempPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tempPath, filePath);
}

export class LocalSkillDetailService {
  readonly #homeDir: string;
  readonly #t3StateDir: string;
  readonly #workbenchDataDir: string;
  readonly #modelService: ModelService | undefined;
  readonly #allowedRoots: readonly string[];
  readonly #logger: Pick<Logger, "info" | "warn"> | undefined;
  readonly #now: () => number;

  #detailCacheLoaded = false;
  #detailCache: Record<string, DetailCacheEntry> = {};

  #descriptionCacheLoaded = false;
  #descriptionCache: Record<string, DescriptionCacheEntry> = {};

  readonly #inflightDescriptions = new Map<string, Promise<string | null>>();

  constructor(options: LocalSkillDetailServiceOptions) {
    this.#homeDir = path.resolve(options.homeDir);
    this.#t3StateDir = path.resolve(options.t3StateDir);
    this.#workbenchDataDir = path.resolve(options.workbenchDataDir);
    this.#modelService = options.modelService;
    this.#allowedRoots = (options.allowedRoots ?? []).map((root) => path.resolve(root));
    this.#logger = options.logger;
    this.#now = options.now ?? (() => Date.now());
  }

  #effectiveRoots(): string[] {
    const roots = [this.#homeDir, this.#t3StateDir, ...this.#allowedRoots];
    const resolved: string[] = [];
    for (const root of roots) {
      resolved.push(root);
      try {
        const real = fs.realpathSync(root);
        if (real !== root) resolved.push(real);
      } catch {
        // Ignore non-existent root
      }
    }
    return [...new Set(resolved)];
  }

  readDetail(input: {
    readonly skillPath: string;
    readonly fallbackName?: string;
    readonly fallbackDescription?: string;
  }): LocalSkillDetailResponse {
    const rawPath = input.skillPath.trim();
    if (!rawPath || rawPath.includes("\0") || !path.isAbsolute(rawPath)) {
      throw new SidecarError("invalid_request", "skillPath must be an absolute path.", 400);
    }
    const resolvedRequest = path.resolve(rawPath);
    const roots = this.#effectiveRoots();
    if (!isLogicalSkillPath(resolvedRequest, roots)) {
      throw new SidecarError(
        "forbidden_path",
        "Only SKILL.md files inside recognized skill directories can be read.",
        403,
      );
    }

    let realPath: string;
    try {
      realPath = fs.realpathSync(resolvedRequest);
    } catch {
      throw new SidecarError("not_found", "Skill file does not exist.", 404);
    }

    if (
      path.basename(realPath).toLowerCase() !== "skill.md" ||
      !roots.some((root) => isInsideRoot(realPath, root))
    ) {
      throw new SidecarError(
        "forbidden_path",
        "Resolved skill file path is outside allowed skill directories.",
        403,
      );
    }

    let stat: fs.Stats;
    try {
      stat = fs.statSync(realPath);
    } catch {
      throw new SidecarError("not_found", "Skill file could not be inspected.", 404);
    }
    if (!stat.isFile()) {
      throw new SidecarError("invalid_request", "Skill path is not a regular file.", 400);
    }
    if (stat.size > MAX_LOCAL_SKILL_BYTES) {
      throw new SidecarError(
        "file_too_large",
        `SKILL.md exceeds the ${String(MAX_LOCAL_SKILL_BYTES / 1024)} KB preview limit.`,
        413,
      );
    }

    let rawText: string;
    try {
      rawText = fs.readFileSync(realPath, "utf8");
    } catch {
      throw new SidecarError("read_failed", "Failed to read SKILL.md.", 500);
    }

    const parsed = parseSkillMarkdown(rawText);
    const name =
      parsed.name?.trim() ||
      input.fallbackName?.trim() ||
      path.basename(path.dirname(resolvedRequest));
    const description = parsed.description?.trim() || input.fallbackDescription?.trim() || "";
    const frontmatter: SkillFrontmatterEntry[] =
      parsed.frontmatter.length > 0
        ? [...parsed.frontmatter]
        : [
            ...(name ? [{ key: "name", value: name }] : []),
            ...(description ? [{ key: "description", value: description }] : []),
          ];

    return {
      name,
      description,
      frontmatter,
      markdown: parsed.body,
      contentHash: sha256Short(rawText),
    };
  }

  readPolicies(input: { readonly skillPaths: ReadonlyArray<string> }): LocalSkillPoliciesResponse {
    const roots = this.#effectiveRoots();
    const policiesByPath: Record<string, LocalSkillManualPolicy> = {};
    const limit = Math.min(input.skillPaths.length, MAX_SKILL_POLICY_PATHS);

    for (let index = 0; index < limit; index += 1) {
      const requestedPath = input.skillPaths[index];
      if (typeof requestedPath !== "string") continue;
      if (Object.hasOwn(policiesByPath, requestedPath)) continue;
      const trimmed = requestedPath.trim();
      if (!trimmed || trimmed.includes("\0") || !path.isAbsolute(trimmed)) continue;

      const resolvedRequest = path.resolve(trimmed);
      if (!isLogicalSkillPath(resolvedRequest, roots)) continue;

      let realPath: string;
      try {
        realPath = fs.realpathSync(resolvedRequest);
      } catch {
        continue;
      }

      if (
        path.basename(realPath).toLowerCase() !== "skill.md" ||
        !roots.some((root) => isInsideRoot(realPath, root))
      ) {
        continue;
      }

      try {
        policiesByPath[requestedPath] = readSkillManualPolicy(realPath);
      } catch {
        // Safely skip unreadable, oversized, or non-regular files without failing the batch.
      }
    }

    return { policiesByPath };
  }

  /**
   * Discovers Antigravity built-in skills under
   * `<t3StateDir>/providers/antigravity/<profile>/antigravity-acp/builtin/skills/<skill>/SKILL.md`.
   * Upstream T3 server does not scan the `antigravity-acp/builtin/skills` directory, so Sidecar
   * surfaces them read-only for the thread tools panel.
   */
  listAntigravityBuiltInSkills(): AntigravityBuiltInSkillsResponse {
    const agyRoot = path.join(this.#t3StateDir, "providers", "antigravity");
    let profileEntries: string[];
    try {
      profileEntries = fs.readdirSync(agyRoot).sort((left, right) => left.localeCompare(right));
    } catch {
      return { skills: [] };
    }

    const byLowerName = new Map<
      string,
      { readonly entry: AntigravityBuiltInSkillEntry; readonly mtimeMs: number }
    >();

    for (const profile of profileEntries) {
      if (!profile || profile.startsWith(".")) continue;
      const profileDir = path.join(agyRoot, profile);
      let profileStat: fs.Stats;
      try {
        profileStat = fs.lstatSync(profileDir);
      } catch {
        continue;
      }
      if (!profileStat.isDirectory() || profileStat.isSymbolicLink()) continue;

      const builtinSkillsDir = path.join(profileDir, "antigravity-acp", "builtin", "skills");
      let builtinStat: fs.Stats;
      try {
        builtinStat = fs.lstatSync(builtinSkillsDir);
      } catch {
        continue;
      }
      if (!builtinStat.isDirectory() || builtinStat.isSymbolicLink()) continue;

      let realBuiltinDir: string;
      let skillDirs: string[];
      try {
        realBuiltinDir = fs.realpathSync(builtinSkillsDir);
        skillDirs = fs
          .readdirSync(builtinSkillsDir)
          .sort((left, right) => left.localeCompare(right));
      } catch {
        continue;
      }

      for (const skillDirName of skillDirs) {
        if (!skillDirName || skillDirName.startsWith(".")) continue;
        const skillDir = path.join(builtinSkillsDir, skillDirName);
        let dirStat: fs.Stats;
        try {
          dirStat = fs.lstatSync(skillDir);
        } catch {
          continue;
        }
        if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) continue;

        const skillMdPath = path.join(skillDir, "SKILL.md");
        let fileStat: fs.Stats;
        try {
          fileStat = fs.lstatSync(skillMdPath);
        } catch {
          continue;
        }
        if (
          !fileStat.isFile() ||
          fileStat.isSymbolicLink() ||
          fileStat.size <= 0 ||
          fileStat.size > MAX_LOCAL_SKILL_BYTES
        ) {
          continue;
        }

        let realFilePath: string;
        let rawText: string;
        try {
          realFilePath = fs.realpathSync(skillMdPath);
          if (!isInsideRoot(realFilePath, realBuiltinDir)) continue;
          rawText = fs.readFileSync(realFilePath, "utf8");
        } catch {
          continue;
        }

        const parsed = parseSkillMarkdown(rawText);
        let userInvocable = true;
        let frontmatterDisableModel = false;
        for (const fm of parsed.frontmatter) {
          const keyLower = fm.key.trim().toLowerCase();
          if (keyLower === "user-invocable" || keyLower === "user_invocable") {
            if (parseYamlBoolean(fm.value) === false) {
              userInvocable = false;
            }
          } else if (
            keyLower === "disable-model-invocation" ||
            keyLower === "disable_model_invocation"
          ) {
            if (parseYamlBoolean(fm.value) === true) {
              frontmatterDisableModel = true;
            }
          }
        }
        if (!userInvocable) continue;

        const name = (parsed.name?.trim() || skillDirName).slice(0, 160);
        const lowerName = name.toLowerCase();
        if (!lowerName) continue;

        const entry: AntigravityBuiltInSkillEntry = {
          name,
          description: (parsed.description?.trim() || "").slice(0, MAX_DESCRIPTION_CHARS),
          path: skillMdPath,
          userInvocationOnly:
            frontmatterDisableModel || parseSkillMdDisableModelInvocation(rawText),
        };
        const existing = byLowerName.get(lowerName);
        if (!existing || fileStat.mtimeMs > existing.mtimeMs) {
          byLowerName.set(lowerName, { entry, mtimeMs: fileStat.mtimeMs });
        }
      }
    }

    const skills = [...byLowerName.values()]
      .map((item) => item.entry)
      .sort((left, right) => left.name.localeCompare(right.name));
    return { skills };
  }

  #detailCachePath(): string {
    return path.join(this.#workbenchDataDir, DETAIL_CACHE_FILE);
  }

  #descriptionCachePath(): string {
    return path.join(this.#workbenchDataDir, DESCRIPTION_CACHE_FILE);
  }

  #loadDetailCache(): void {
    if (this.#detailCacheLoaded) return;
    this.#detailCacheLoaded = true;
    try {
      const raw = fs.readFileSync(this.#detailCachePath(), "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (isRecord(parsed) && isRecord(parsed.entries)) {
        const next: Record<string, DetailCacheEntry> = {};
        for (const [key, val] of Object.entries(parsed.entries)) {
          if (!isRecord(val) || typeof val.translatedMarkdown !== "string") continue;
          const fm: Record<string, string> = {};
          if (isRecord(val.translatedFrontmatter)) {
            for (const [fk, fv] of Object.entries(val.translatedFrontmatter)) {
              if (typeof fv === "string") fm[fk] = fv;
            }
          }
          next[key] = {
            translatedMarkdown: val.translatedMarkdown,
            translatedFrontmatter: fm,
            updatedAt: typeof val.updatedAt === "string" ? val.updatedAt : "",
          };
        }
        this.#detailCache = next;
      }
    } catch {
      this.#detailCache = {};
    }
  }

  #saveDetailCache(): void {
    const entries = Object.entries(this.#detailCache);
    if (entries.length > MAX_DETAIL_TRANSLATION_CACHE) {
      entries.sort((a, b) => a[1].updatedAt.localeCompare(b[1].updatedAt));
      const trimmed = entries.slice(entries.length - MAX_DETAIL_TRANSLATION_CACHE);
      this.#detailCache = Object.fromEntries(trimmed);
    }
    const payload: StoredDetailTranslationCache = {
      version: 1,
      entries: this.#detailCache,
    };
    try {
      writeAtomicJson(this.#detailCachePath(), payload);
    } catch (error) {
      this.#logger?.warn("Failed to persist skill detail translation cache", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  #loadDescriptionCache(): void {
    if (this.#descriptionCacheLoaded) return;
    this.#descriptionCacheLoaded = true;
    try {
      const raw = fs.readFileSync(this.#descriptionCachePath(), "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (isRecord(parsed) && isRecord(parsed.entries)) {
        const next: Record<string, DescriptionCacheEntry> = {};
        for (const [key, val] of Object.entries(parsed.entries)) {
          if (!isRecord(val) || typeof val.translated !== "string") continue;
          next[key] = {
            translated: val.translated,
            updatedAt: typeof val.updatedAt === "string" ? val.updatedAt : "",
          };
        }
        this.#descriptionCache = next;
      }
    } catch {
      this.#descriptionCache = {};
    }
  }

  #saveDescriptionCache(): void {
    const entries = Object.entries(this.#descriptionCache);
    if (entries.length > MAX_DESCRIPTION_TRANSLATION_CACHE) {
      entries.sort((a, b) => a[1].updatedAt.localeCompare(b[1].updatedAt));
      const trimmed = entries.slice(entries.length - MAX_DESCRIPTION_TRANSLATION_CACHE);
      this.#descriptionCache = Object.fromEntries(trimmed);
    }
    const payload: StoredDescriptionTranslationCache = {
      version: 1,
      entries: this.#descriptionCache,
    };
    try {
      writeAtomicJson(this.#descriptionCachePath(), payload);
    } catch (error) {
      this.#logger?.warn("Failed to persist tool description translation cache", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Read-only lookup into the cached Chinese description translations without triggering any LLM calls.
   */
  getCachedDescriptionTranslation(rawText: string): string | null {
    const normalized = normalizeForHash(rawText).slice(0, MAX_DESCRIPTION_CHARS);
    if (!normalized || isPredominantlyChinese(normalized)) return null;
    this.#loadDescriptionCache();
    const hash = sha256Short(normalized);
    return this.#descriptionCache[hash]?.translated ?? null;
  }

  async translateDetail(input: {
    readonly skillPath?: string;
    readonly contentHash?: string;
    readonly markdown?: string;
    readonly frontmatter?: ReadonlyArray<SkillFrontmatterEntry>;
    readonly description?: string;
    readonly signal?: AbortSignal;
  }): Promise<LocalSkillTranslateResponse> {
    const rawSkillPath = input.skillPath?.trim() ?? "";
    const providedMarkdown =
      typeof input.markdown === "string" ? input.markdown.replace(/\r\n/gu, "\n").trim() : "";

    let localDetail: LocalSkillDetailResponse | null = null;
    if (rawSkillPath && !providedMarkdown) {
      localDetail = this.readDetail({ skillPath: rawSkillPath });
    }

    const markdown = localDetail
      ? localDetail.markdown.replace(/\r\n/gu, "\n").trim()
      : providedMarkdown;
    const passedFrontmatter = sanitizeFrontmatterEntries(input.frontmatter ?? []);
    const description = input.description?.trim() ?? "";
    const effectiveFrontmatter: SkillFrontmatterEntry[] =
      passedFrontmatter.length > 0
        ? passedFrontmatter
        : localDetail
          ? sanitizeFrontmatterEntries(localDetail.frontmatter)
          : description
            ? [{ key: "description", value: description }]
            : [];

    if (markdown.length > MAX_TRANSLATE_MARKDOWN_CHARS) {
      throw new SidecarError(
        "invalid_request",
        `markdown must be at most ${String(MAX_TRANSLATE_MARKDOWN_CHARS)} characters.`,
        400,
      );
    }
    if (!markdown && effectiveFrontmatter.length === 0) {
      throw new SidecarError("invalid_request", "Nothing to translate.", 400);
    }

    const cacheKey =
      localDetail?.contentHash ||
      input.contentHash?.trim() ||
      sha256Short(`${JSON.stringify(effectiveFrontmatter)}\n---\n${markdown}`);

    this.#loadDetailCache();
    const cached = this.#detailCache[cacheKey];
    if (cached !== undefined) {
      return {
        translatedMarkdown: cached.translatedMarkdown,
        translatedFrontmatter: cached.translatedFrontmatter,
        cached: true,
      };
    }

    const needsBody = markdown.length > 0 && !isPredominantlyChinese(markdown);
    const translatableFm = selectTranslatableFrontmatter(effectiveFrontmatter);
    if (!needsBody && translatableFm.length === 0) {
      return {
        translatedMarkdown: markdown,
        translatedFrontmatter: {},
        cached: true,
      };
    }

    if (!this.#modelService) {
      throw new SidecarError("unavailable", "Gemini translation service is not configured.", 503);
    }
    const modelService = this.#modelService;

    const translateMarkdownBody = async (): Promise<{
      readonly markdown: string;
      readonly complete: boolean;
    }> => {
      const chunks = splitMarkdownForTranslation(markdown);
      const translatedChunks: string[] = [];
      let complete = true;
      for (const chunk of chunks) {
        if (input.signal?.aborted) {
          throw new SidecarError("aborted", "Translation request was aborted.", 504);
        }
        if (isPredominantlyChinese(chunk)) {
          translatedChunks.push(chunk);
          continue;
        }
        const requestChunkTranslation = async (retry: boolean): Promise<string> => {
          const prefix = retry
            ? "注意：请务必将下方每一段英文标题和正文说明完整翻译为简体中文，禁止原样返回英文（仅保留代码块、CLI 命令和标识符原文），只输出翻译后的 Markdown：\n\n"
            : "请将以下 Markdown 技术文档完整翻译为简体中文（严禁原样返回英文，保留 Markdown 结构、代码块与命令/标识符原文）：\n\n";
          const raw = await modelService.generateContent({
            systemInstruction: SKILL_MARKDOWN_TRANSLATION_SYSTEM_PROMPT,
            prompt: `${prefix}${chunk}`,
            temperature: 0.1,
            maxOutputTokens: 8192,
            timeoutMs: 45_000,
            ...(input.signal ? { signal: input.signal } : {}),
          });
          const text = extractGeminiText(raw)?.trim();
          if (!text) {
            throw new SidecarError("provider_failed", "Gemini returned an empty translation.", 502);
          }
          return text;
        };

        let translated = await requestChunkTranslation(false);
        if (isLikelyUntranslatedEcho(chunk, translated)) {
          this.#logger?.warn("Skill markdown translation chunk returned untranslated, retrying", {
            chunkChars: chunk.length,
          });
          const retried = await requestChunkTranslation(true);
          if (!isLikelyUntranslatedEcho(chunk, retried)) {
            translated = retried;
          } else {
            complete = false;
            this.#logger?.warn(
              "Skill markdown translation chunk remained untranslated after retry",
              { chunkChars: chunk.length },
            );
          }
        }
        translatedChunks.push(translated);
      }
      return { markdown: translatedChunks.join("\n\n"), complete };
    };

    const [bodyOutcome, fmResult] = await Promise.all([
      needsBody ? translateMarkdownBody() : Promise.resolve({ markdown, complete: true }),
      translatableFm.length > 0
        ? translateFrontmatterEntries(modelService, translatableFm, input.signal).catch((error) => {
            if (!needsBody) throw error;
            this.#logger?.warn("Frontmatter translation failed while body succeeded", {
              error: error instanceof Error ? error.message : String(error),
            });
            return {} as Readonly<Record<string, string>>;
          })
        : Promise.resolve({} as Readonly<Record<string, string>>),
    ]);
    const bodyResult = bodyOutcome.markdown;

    if (bodyOutcome.complete) {
      const nowIso = new Date(this.#now()).toISOString();
      this.#detailCache[cacheKey] = {
        translatedMarkdown: bodyResult,
        translatedFrontmatter: fmResult,
        updatedAt: nowIso,
      };
      this.#saveDetailCache();
    }

    return {
      translatedMarkdown: bodyResult,
      translatedFrontmatter: fmResult,
      cached: false,
    };
  }

  async translateDescriptions(input: {
    readonly items: ReadonlyArray<ToolDescriptionTranslateItem>;
    readonly signal?: AbortSignal;
  }): Promise<ToolDescriptionTranslateResponse> {
    if (input.items.length > MAX_BATCH_DESCRIPTION_ITEMS) {
      throw new SidecarError(
        "invalid_request",
        `At most ${String(MAX_BATCH_DESCRIPTION_ITEMS)} items are allowed.`,
        400,
      );
    }

    this.#loadDescriptionCache();

    const translations: Record<string, string> = {};
    let cachedCount = 0;
    let translatedCount = 0;
    let degraded = false;

    const pendingByHash = new Map<string, { text: string; ids: string[] }>();

    for (const rawItem of input.items) {
      const id = rawItem.id.trim();
      const normalized = normalizeForHash(rawItem.text).slice(0, MAX_DESCRIPTION_CHARS);
      if (!id || !normalized) continue;

      if (isPredominantlyChinese(normalized)) {
        translations[id] = normalized;
        cachedCount += 1;
        continue;
      }

      const hash = sha256Short(normalized);
      const cached = this.#descriptionCache[hash];
      if (cached !== undefined) {
        translations[id] = cached.translated;
        cachedCount += 1;
        continue;
      }

      const existing = pendingByHash.get(hash);
      if (existing) {
        existing.ids.push(id);
      } else {
        pendingByHash.set(hash, { text: normalized, ids: [id] });
      }
    }

    if (pendingByHash.size === 0) {
      return { translations, degraded: false, cachedCount, translatedCount: 0 };
    }

    if (!this.#modelService) {
      return { translations, degraded: true, cachedCount, translatedCount: 0 };
    }
    const modelService = this.#modelService;

    // Separate hashes that already have an in-flight translation from fresh ones.
    const awaitingInflight: Array<{
      hash: string;
      ids: string[];
      promise: Promise<string | null>;
    }> = [];
    const freshToTranslate: Array<{ hash: string; text: string; ids: string[] }> = [];

    for (const [hash, entry] of pendingByHash) {
      const inflight = this.#inflightDescriptions.get(hash);
      if (inflight) {
        awaitingInflight.push({ hash, ids: entry.ids, promise: inflight });
      } else {
        freshToTranslate.push({ hash, text: entry.text, ids: entry.ids });
      }
    }

    // Batch fresh items in chunks.
    const chunkPromises: Array<Promise<void>> = [];
    for (let offset = 0; offset < freshToTranslate.length; offset += BATCH_CHUNK_SIZE) {
      const chunk = freshToTranslate.slice(offset, offset + BATCH_CHUNK_SIZE);
      const resolvers = new Map<string, (value: string | null) => void>();
      for (const item of chunk) {
        const promise = new Promise<string | null>((resolve) => {
          resolvers.set(item.hash, resolve);
        });
        this.#inflightDescriptions.set(item.hash, promise);
      }

      const task = (async () => {
        const resolvedMap = new Map<string, string>();
        try {
          const rawResponse = await modelService.generateContent({
            systemInstruction: DESCRIPTION_BATCH_SYSTEM_PROMPT,
            prompt: JSON.stringify({
              items: chunk.map((item) => ({ hash: item.hash, text: item.text })),
            }),
            responseSchema: {
              type: "OBJECT",
              properties: {
                items: {
                  type: "ARRAY",
                  items: {
                    type: "OBJECT",
                    properties: {
                      hash: { type: "STRING" },
                      translated: { type: "STRING" },
                    },
                    required: ["hash", "translated"],
                  },
                },
              },
              required: ["items"],
            },
            temperature: 0.1,
            maxOutputTokens: 4096,
            timeoutMs: 25_000,
            ...(input.signal ? { signal: input.signal } : {}),
          });
          const text = extractGeminiText(rawResponse) ?? "";
          const parsed = parseJsonObjectLoose(text);
          const allowedHashes = new Set(chunk.map((item) => item.hash));
          if (parsed && Array.isArray(parsed.items)) {
            const nowIso = new Date(this.#now()).toISOString();
            for (const row of parsed.items) {
              if (!isRecord(row)) continue;
              const hash = typeof row.hash === "string" ? row.hash.trim() : "";
              const translated = typeof row.translated === "string" ? row.translated.trim() : "";
              if (!hash || !translated || !allowedHashes.has(hash)) continue;
              resolvedMap.set(hash, translated);
              this.#descriptionCache[hash] = { translated, updatedAt: nowIso };
            }
          }
          if (resolvedMap.size > 0) {
            this.#saveDescriptionCache();
          } else {
            degraded = true;
          }
        } catch (error) {
          degraded = true;
          this.#logger?.warn("Tool description batch translation degraded", {
            error: error instanceof Error ? error.message : String(error),
          });
        } finally {
          for (const item of chunk) {
            const value = resolvedMap.get(item.hash) ?? null;
            resolvers.get(item.hash)?.(value);
            this.#inflightDescriptions.delete(item.hash);
            if (value !== null) {
              for (const id of item.ids) {
                translations[id] = value;
                translatedCount += 1;
              }
            }
          }
        }
      })();
      chunkPromises.push(task);
    }

    await Promise.all([
      ...chunkPromises,
      ...awaitingInflight.map(async (entry) => {
        const value = await entry.promise;
        if (value !== null) {
          for (const id of entry.ids) {
            translations[id] = value;
            cachedCount += 1;
          }
        } else {
          degraded = true;
        }
      }),
    ]);

    return {
      translations,
      degraded,
      cachedCount,
      translatedCount,
    };
  }
}
